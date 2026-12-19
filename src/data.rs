//! JSONL cursors are uncompressed byte offsets and 1-based physical line numbers.
//! Interactive reads are bounded. Indexing, sampling and filters require explicit jobs.
use crate::*;
use axum::extract::Query;
use rand::Rng;
use reqwest::{blocking::Client, header as rh};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
const CHUNK: usize = 64 * 1024;
const ROW: usize = 128 * 1024;
const BUDGET: usize = 8 * 1024 * 1024;
const RESULT_LIMIT: usize = 1024 * 1024;
const STRIDE: usize = 512;
const MAX_SAMPLE: usize = 32;
const MAX_PAGE_ANCHORS: usize = 32_768;

pub type Objects = BTreeMap<String, String>;
pub fn objects(path: Option<&Path>) -> Result<Objects> {
    let Some(p) = path else {
        return Ok(Objects::new());
    };
    let items: Objects =
        serde_json::from_reader(File::open(p)?).context("Invalid object manifest")?;
    for (k, v) in &items {
        let u = url::Url::parse(v).map_err(|_| anyhow::anyhow!("Invalid object URL"))?;
        ensure!(
            !k.is_empty()
                && !k.contains(['/', '\\'])
                && u.username().is_empty()
                && u.password().is_none(),
            "Invalid object alias or URL"
        );
        ensure!(
            u.scheme() == "https"
                || (u.scheme() == "http"
                    && matches!(u.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))),
            "Object URLs require HTTPS or loopback"
        );
    }
    Ok(items)
}

#[derive(Clone, Deserialize, Default)]
struct Source {
    project: String,
    path: String,
    #[serde(default)]
    object: bool,
    version: Option<String>,
}
#[derive(Deserialize)]
struct Page {
    project: String,
    path: String,
    #[serde(default)]
    object: bool,
    version: Option<String>,
    offset: Option<u64>,
    line: Option<u64>,
    limit: Option<usize>,
    #[serde(default)]
    skip: bool,
}
#[derive(Deserialize)]
struct Scan {
    #[serde(flatten)]
    source: Source,
    #[serde(default)]
    search: String,
    #[serde(default)]
    field: String,
    #[serde(default)]
    equals: String,
    #[serde(default)]
    sample: bool,
    count: Option<usize>,
    #[serde(default)]
    filters: Vec<Condition>,
}
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Op {
    Eq,
    Ne,
    Contains,
    Lt,
    Lte,
    Gt,
    Gte,
}
#[derive(Deserialize)]
struct Condition {
    field: String,
    op: Op,
    value: String,
}
impl Condition {
    fn matches(&self, value: &Value) -> bool {
        let found = self.field.split('.').try_fold(value, |v, key| {
            if v.is_array() {
                v.get(key.parse::<usize>().ok()?)
            } else {
                v.get(key)
            }
        });
        let Some(v) = found else { return false };
        match self.op {
            Op::Eq | Op::Ne => {
                let same = v.as_str().map(|s| s == self.value).unwrap_or_else(|| {
                    serde_json::from_str::<Value>(&self.value).as_ref().ok() == Some(v)
                });
                same == matches!(self.op, Op::Eq)
            }
            Op::Contains => v.as_str().is_some_and(|s| s.contains(&self.value)),
            op => {
                let (Some(x), Ok(y)) = (v.as_f64(), self.value.parse::<f64>()) else {
                    return false;
                };
                match op {
                    Op::Lt => x < y,
                    Op::Lte => x <= y,
                    Op::Gt => x > y,
                    _ => x >= y,
                }
            }
        }
    }
}
impl Scan {
    fn filtered(&self) -> bool {
        !self.search.is_empty() || !self.filters.is_empty()
    }
    fn matches(&self, row: &Row) -> bool {
        if row.truncated && self.filtered() {
            return false;
        }
        if !self.search.is_empty() && !row.raw.to_lowercase().contains(&self.search) {
            return false;
        }
        self.filters.is_empty()
            || serde_json::from_str(&row.raw)
                .is_ok_and(|v| self.filters.iter().all(|c| c.matches(&v)))
    }
}
struct Input {
    reader: BufReader<Box<dyn Read + Send>>,
    version: String,
    size: Option<u64>,
    sequential: bool,
    original: Option<File>,
}
fn remote_error(_: reqwest::Error) -> Error {
    Error::bad("Object request failed. Check the manifest, network and URL expiry.")
}
fn open(a: &App, source: &Source, offset: u64, cancel: &AtomicBool) -> Api<Input> {
    let p = if source.object {
        a.project(&source.project)?
    } else {
        a.reader(&source.project, &source.path)?
    };
    let name = source.path.to_ascii_lowercase();
    let gz = name.ends_with(".gz");
    let zstd = name.ends_with(".zst") || name.ends_with(".zstd");
    let mut sequential = gz || zstd;
    let start = if sequential { 0 } else { offset };
    let mut original = None;
    let (mut reader, version, size): (Box<dyn Read + Send>, String, Option<u64>) = if source.object
    {
        let url = a
            .objects
            .get(&source.path)
            .ok_or(Error::bad("Object not registered"))?;
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(1800))
            .build()
            .map_err(remote_error)?;
        let result = client
            .get(url)
            .header(rh::RANGE, format!("bytes={start}-"))
            .send()
            .map_err(remote_error)?;
        let h = result.headers();
        let size = match result.status().as_u16() {
            206 => {
                let value = h
                    .get(rh::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.strip_prefix(&format!("bytes {start}-")))
                    .ok_or(Error::bad("Invalid object range"))?;
                value
                    .split_once('/')
                    .and_then(|(_, s)| s.parse::<u64>().ok())
            }
            200 => {
                sequential = true;
                result.content_length()
            }
            _ => return Err(Error::bad("Object unavailable or range rejected")),
        };
        let tag = h
            .get(rh::ETAG)
            .or_else(|| h.get(rh::LAST_MODIFIED))
            .ok_or(Error::bad("Object needs an ETag or Last-Modified header"))?;
        let version = blake3::hash(format!("{tag:?}{size:?}").as_bytes())
            .to_hex()
            .to_string();
        (Box::new(result), version, size)
    } else {
        let mut f = p.open(&source.path)?;
        let version = files::version(&f)?;
        if source.version.as_ref().is_some_and(|v| *v != version) {
            return Err(Error::conflict());
        }
        let size = f.metadata()?.len();
        if start > size {
            return Err(Error::bad("Offset exceeds file size"));
        }
        f.seek(SeekFrom::Start(start))?;
        original = Some(f.try_clone()?);
        (Box::new(f), version, Some(size))
    };
    if source.version.as_ref().is_some_and(|v| *v != version) {
        return Err(Error::conflict());
    }
    if gz {
        reader = Box::new(flate2::read::MultiGzDecoder::new(reader))
    }
    if zstd {
        let mut decoder = zstd::stream::read::Decoder::new(reader)?;
        decoder.window_log_max(27)?;
        reader = Box::new(decoder);
    }
    if sequential {
        let mut remaining = offset;
        let mut buf = [0; CHUNK];
        while remaining > 0 {
            check(cancel)?;
            let n = reader.read(&mut buf[..remaining.min(CHUNK as u64) as usize])?;
            if n == 0 {
                return Err(Error::bad("Offset exceeds stream length"));
            }
            remaining -= n as u64;
        }
    }
    Ok(Input {
        reader: BufReader::with_capacity(CHUNK, reader),
        version,
        size: if gz || zstd { None } else { size },
        sequential,
        original,
    })
}
fn unchanged(a: &App, s: &Source, input: &Input) -> Api<()> {
    if let Some(f) = &input.original
        && (files::version(f)? != input.version
            || files::version(&a.reader(&s.project, &s.path)?.open(&s.path)?)? != input.version)
    {
        return Err(Error::conflict());
    }
    Ok(())
}
fn check(cancel: &AtomicBool) -> Api<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err(Error::bad("Scan cancelled"));
    }
    Ok(())
}
#[derive(Clone, Serialize)]
struct Row {
    line: u64,
    offset: u64,
    raw: String,
    truncated: bool,
    invalid: bool,
}
struct Piece {
    row: Row,
    n: usize,
    partial: bool,
}
fn record(
    reader: &mut impl BufRead,
    offset: u64,
    line: u64,
    budget: usize,
    cancel: &AtomicBool,
) -> Api<Option<Piece>> {
    let mut bytes = Vec::new();
    let mut n = 0;
    let mut truncated = false;
    let mut partial = false;
    loop {
        check(cancel)?;
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            break;
        }
        if n == budget {
            partial = true;
            break;
        }
        let chunk = &chunk[..chunk.len().min(budget - n)];
        let newline = chunk.iter().position(|&b| b == b'\n');
        let used = newline.unwrap_or(chunk.len());
        let keep = (ROW - bytes.len()).min(used);
        bytes.extend_from_slice(&chunk[..keep]);
        truncated |= keep < used;
        let advance = used + usize::from(newline.is_some());
        reader.consume(advance);
        n += advance;
        if newline.is_some() {
            break;
        }
    }
    if n == 0 {
        return Ok(None);
    }
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    let invalid = !truncated && serde_json::from_slice::<Value>(&bytes).is_err();
    let raw = String::from_utf8_lossy(&bytes).into_owned();
    Ok(Some(Piece {
        row: Row {
            line,
            offset,
            raw,
            truncated,
            invalid,
        },
        n,
        partial,
    }))
}
type Anchors = Vec<(u64, u64)>;
const MAX_ANCHORS: usize = 1_000_000;

#[derive(Default)]
pub struct Jobs {
    active: Mutex<HashMap<String, Arc<Job>>>,
    indexes: Mutex<HashMap<String, Arc<Anchors>>>,
}
impl Source {
    fn key(&self, v: &str) -> String {
        format!("{}:{}:{}:{v}", self.project, self.object, self.path)
    }
}
fn page(a: &App, q: Page, cancel: &AtomicBool) -> Api<Json<Value>> {
    let s = &Source {
        project: q.project,
        path: q.path,
        object: q.object,
        version: q.version,
    };
    let target = q.line.unwrap_or(1).max(1);
    let mut line = target;
    let mut offset = q.offset.unwrap_or(0);
    if (offset != 0 || target > 1) && s.version.is_none() {
        return Err(Error::bad("Cursor requires a file version"));
    }
    if q.offset.is_none() && target > 1 {
        let key = s.key(s.version.as_deref().unwrap_or_default());
        let map = a.jobs.indexes.lock().unwrap();
        let anchor = map
            .get(&key)
            .and_then(|v| v[..v.partition_point(|&(n, _)| n <= target)].last())
            .ok_or(Error::bad(
                "Build the index first or check the requested line",
            ))?;
        (line, offset) = *anchor;
    }
    let mut input = open(a, s, offset, cancel)?;
    let mut rows = vec![];
    let mut output = 0;
    let mut skip = q.skip;
    let mut remaining = BUDGET;
    let limit = q.limit.unwrap_or(80).clamp(1, 200);
    // Defer the next row if an ordinary record could straddle the read budget.
    while rows.len() < limit && output < RESULT_LIMIT && remaining > ROW + 2 {
        let Some(piece) = record(&mut input.reader, offset, line, remaining, cancel)? else {
            break;
        };
        if !skip && line >= target {
            output += piece.row.raw.len();
            rows.push(piece.row)
        }
        remaining -= piece.n;
        offset += piece.n as u64;
        skip = piece.partial;
        if !skip {
            line = line.checked_add(1).ok_or(Error::bad("Invalid cursor"))?;
        }
    }
    let more = !input.reader.fill_buf()?.is_empty();
    unchanged(a, s, &input)?;
    Ok(Json(
        json!({"rows":rows,"version":input.version,"size":input.size,"sequential":input.sequential,"read":BUDGET-remaining,
        "next":more.then(||json!({"line":line,"offset":offset,"skip":skip})),"total":(!more).then_some(line-1)}),
    ))
}
#[derive(Default, Serialize, Clone)]
struct Progress {
    lines: u64,
    bytes: u64,
    matches: u64,
    bad: u64,
    truncated: u64,
    done: bool,
    cancelled: bool,
    error: Option<String>,
    size: Option<u64>,
    version: String,
    rows: Vec<Row>,
    indexed: bool,
    pages: usize,
}
struct Job {
    cancel: AtomicBool,
    status: Mutex<Progress>,
    query: Scan,
    results: std::sync::OnceLock<ResultIndex>,
}

// Keep page boundaries rather than copies of every matching row. On exceptionally
// large scans thin the index and replay at most one stride on a page request.
#[derive(Default)]
struct ResultIndex {
    starts: Vec<(u64, u64, u64)>, // physical line, byte offset, match number
    shift: u32,
}
impl ResultIndex {
    fn push(&mut self, page: usize, row: &Row, ordinal: u64) {
        if self.starts.len() == MAX_PAGE_ANCHORS {
            let mut i = 0usize;
            self.starts.retain(|_| {
                i += 1;
                i % 2 == 1
            });
            self.shift += 1;
        }
        if page.is_multiple_of(1 << self.shift) {
            self.starts.push((row.line, row.offset, ordinal))
        }
    }
}
#[derive(Default)]
struct PageSize {
    rows: usize,
    bytes: usize,
}
impl PageSize {
    fn starts_page(&mut self, row: &Row) -> bool {
        if self.rows == 100 || self.bytes >= RESULT_LIMIT {
            *self = Self::default();
        }
        self.rows += 1;
        self.bytes += row.raw.len();
        self.rows == 1
    }
}
#[derive(Deserialize)]
struct MatchesQuery {
    id: String,
    page: usize,
}
fn match_page(a: &App, job: &Job, page: usize, cancel: &AtomicBool) -> Api<Json<Value>> {
    let q = &job.query;
    let (pages, matches) = {
        let p = job.status.lock().unwrap();
        if !p.done || p.cancelled || p.error.is_some() || page == 0 || page > p.pages {
            return Err(Error::bad("Unknown result page"));
        }
        (p.pages, p.matches)
    };
    let index = job.results.get().ok_or_else(Error::internal)?;
    let slot = (page - 1) >> index.shift;
    let (mut line, mut offset, mut ordinal) = index.starts[slot];
    let mut current = slot << index.shift;
    let mut input = open(a, &q.source, offset, cancel)?;
    let mut size = PageSize::default();
    let mut rows = vec![];
    let mut first = ordinal;
    while ordinal <= matches {
        let piece = record(&mut input.reader, offset, line, usize::MAX, cancel)?
            .ok_or_else(Error::conflict)?;
        line += 1;
        offset += piece.n as u64;
        let row = piece.row;
        if !q.matches(&row) {
            continue;
        }
        if size.starts_page(&row) {
            current += 1;
            first = ordinal;
        }
        if current == page {
            rows.push(row);
            if size.rows == 100 || size.bytes >= RESULT_LIMIT {
                break;
            }
        }
        ordinal += 1;
    }
    unchanged(a, &q.source, &input)?;
    Ok(Json(
        json!({"rows": rows, "first": first, "page": page, "pages": pages}),
    ))
}
fn scan(a: &App, q: &Scan, job: &Job) -> Api<()> {
    let mut input = open(a, &q.source, 0, &job.cancel)?;
    let mut index: Anchors = vec![];
    let mut complete_index = true;
    let mut p = Progress {
        version: input.version.clone(),
        size: input.size,
        ..Default::default()
    };
    let mut results = ResultIndex::default();
    let mut size = PageSize::default();
    let mut last = std::time::Instant::now();
    let mut rng = rand::rng();
    while let Some(piece) = record(
        &mut input.reader,
        p.bytes,
        p.lines + 1,
        usize::MAX,
        &job.cancel,
    )? {
        // Bound both line count and distance in bytes to the preceding anchor.
        // A single very long line must never exhaust the next jump's entire budget.
        if complete_index
            && (p.lines.is_multiple_of(STRIDE as u64)
                || index
                    .last()
                    .is_some_and(|&(_, bytes)| p.bytes - bytes >= (BUDGET / 2) as u64))
        {
            if index.len() < MAX_ANCHORS {
                index.push((p.lines + 1, p.bytes));
            } else {
                complete_index = false;
            }
        }
        p.bytes += piece.n as u64;
        p.lines += 1;
        let row = piece.row;
        p.bad += u64::from(row.invalid);
        p.truncated += u64::from(row.truncated);
        if q.matches(&row) {
            p.matches += 1;
            if q.sample {
                let count = q.count.unwrap_or(1);
                if p.rows.len() < count {
                    p.rows.push(row);
                } else {
                    let slot = rng.random_range(0..p.matches);
                    if slot < count as u64 {
                        p.rows[slot as usize] = row;
                    }
                }
            } else if q.filtered() {
                if size.starts_page(&row) {
                    results.push(p.pages, &row, p.matches);
                    p.pages += 1;
                }
                if p.pages == 1 {
                    p.rows.push(row);
                }
            }
        }
        if last.elapsed() > Duration::from_millis(200) {
            unchanged(a, &q.source, &input)?;
            // Pollers need counters only until the scan finishes.
            let rows = std::mem::take(&mut p.rows);
            *job.status.lock().unwrap() = p.clone();
            p.rows = rows;
            last = std::time::Instant::now();
        }
    }
    check(&job.cancel)?;
    unchanged(a, &q.source, &input)?;
    if complete_index {
        let mut map = a.jobs.indexes.lock().unwrap();
        if map.len() >= 8
            && let Some(k) = map.keys().next().cloned()
        {
            map.remove(&k);
        }
        map.insert(q.source.key(&p.version), Arc::new(index));
        p.indexed = true;
    }
    if q.sample {
        p.rows.sort_by_key(|r| r.line);
    }
    let _ = job.results.set(results);
    p.done = true;
    *job.status.lock().unwrap() = p;
    Ok(())
}
fn start(a: Shared, mut q: Scan) -> Api<Json<Value>> {
    a.reader(&q.source.project, &q.source.path)?;
    if !q.field.is_empty() {
        q.filters.push(Condition {
            field: std::mem::take(&mut q.field),
            op: Op::Eq,
            value: std::mem::take(&mut q.equals),
        });
    }
    q.search = q.search.to_lowercase();
    if q.source.version.is_none()
        || !(1..=MAX_SAMPLE).contains(&q.count.unwrap_or(1))
        || q.filters.len() > 8
        || q.search.len()
            + q.filters
                .iter()
                .map(|c| c.field.len() + c.value.len())
                .sum::<usize>()
            > 8192
        || q.filters.iter().any(|c| {
            c.field.trim().is_empty()
                || (matches!(c.op, Op::Lt | Op::Lte | Op::Gt | Op::Gte)
                    && !c.value.parse::<f64>().is_ok_and(f64::is_finite))
        })
    {
        return Err(Error::bad("Invalid scan"));
    }
    let key = id();
    let job = Arc::new(Job {
        query: q,
        status: Default::default(),
        cancel: Default::default(),
        results: Default::default(),
    });
    {
        let mut active = a.jobs.active.lock().unwrap();
        if active.len() >= 20 {
            active.retain(|_, j| !j.status.lock().unwrap().done)
        }
        if active
            .values()
            .filter(|j| !j.status.lock().unwrap().done)
            .count()
            >= 2
        {
            return Err(Error(
                StatusCode::TOO_MANY_REQUESTS,
                "Two scans already running".into(),
            ));
        }
        active.insert(key.clone(), job.clone());
    }
    tokio::task::spawn_blocking(move || {
        if let Err(e) = scan(&a, &job.query, &job) {
            let mut p = job.status.lock().unwrap();
            p.done = true;
            p.cancelled = job.cancel.load(Ordering::Relaxed);
            if !p.cancelled {
                p.error = Some(e.1)
            }
        }
    });
    Ok(Json(json!({"id":key})))
}
#[derive(Deserialize)]
struct JobQuery {
    id: String,
}
struct CancelOnDrop(Arc<AtomicBool>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed)
    }
}
async fn records(State(a): State<Shared>, Query(q): Query<Page>) -> Api<Json<Value>> {
    let cancel = CancelOnDrop(Arc::default());
    let flag = cancel.0.clone();
    blocking(move || page(&a, q, &flag)).await
}
async fn launch(State(a): State<Shared>, Json(q): Json<Scan>) -> Api<Json<Value>> {
    start(a, q)
}
async fn progress(State(a): State<Shared>, Query(q): Query<JobQuery>) -> Api<Json<Progress>> {
    let jobs = a.jobs.active.lock().unwrap();
    let j = jobs
        .get(&q.id)
        .ok_or(Error::bad("Scan expired. Run it again."))?;
    let p = j.status.lock().unwrap().clone();
    Ok(Json(p))
}
async fn result_page(State(a): State<Shared>, Query(q): Query<MatchesQuery>) -> Api<Json<Value>> {
    let job = a
        .jobs
        .active
        .lock()
        .unwrap()
        .get(&q.id)
        .cloned()
        .ok_or(Error::bad("Scan expired. Run it again."))?;
    static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = READS.try_acquire().map_err(|_| {
        Error(
            StatusCode::TOO_MANY_REQUESTS,
            "Two result reads already running".into(),
        )
    })?;
    let cancel = CancelOnDrop(Arc::default());
    let flag = cancel.0.clone();
    blocking(move || {
        let _permit = permit;
        match_page(&a, &job, q.page, &flag)
    })
    .await
}
async fn stop(State(a): State<Shared>, Query(q): Query<JobQuery>) -> StatusCode {
    if let Some(j) = a.jobs.active.lock().unwrap().get(&q.id) {
        j.cancel.store(true, Ordering::Relaxed);
    }
    StatusCode::NO_CONTENT
}
pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/api/records", get(records))
        .route("/api/matches", get(result_page))
        .route("/api/scan", post(launch).get(progress).delete(stop))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sparse_result_index_keeps_closest_preceding_page() {
        let mut index = ResultIndex::default();
        for i in 0..MAX_PAGE_ANCHORS * 3 {
            let row = Row {
                line: i as u64 + 1,
                offset: 0,
                raw: String::new(),
                invalid: false,
                truncated: false,
            };
            index.push(i, &row, i as u64 + 1);
        }
        assert_eq!(index.shift, 2);
        assert!(index.starts.len() <= MAX_PAGE_ANCHORS);
        for i in 0..MAX_PAGE_ANCHORS * 3 {
            assert_eq!(index.starts[i >> index.shift].0, (i / 4 * 4 + 1) as u64);
        }
    }
    #[test]
    fn versioned_pages_do_not_drop_rows_near_budget() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let mut bytes = vec![b'x'; BUDGET - 64];
        bytes.push(b'\n');
        bytes.extend_from_slice(format!("\"{}\"\n42", "测".repeat(60)).as_bytes());
        std::fs::write(root.join("rows.jsonl"), bytes).unwrap();
        let p = files::Project::new(&root).unwrap();
        let id = p.id.clone();
        let app = App {
            state: dir.path().to_owned(),
            auth: auth::Auth::new(dir.path(), None, &[], &Default::default()).unwrap(),
            workspaces: workspaces::Workspaces::new(vec![p], None, dir.path().join("history.json")),
            previews: links::Previews::default(),
            jobs: Jobs::default(),
            objects: Default::default(),
        };
        let make = |offset: Option<u64>, line: u64, version: Option<String>| Page {
            project: id.clone(),
            path: "rows.jsonl".into(),
            object: false,
            version,
            offset,
            line: Some(line),
            limit: None,
            skip: false,
        };
        let r = page(&app, make(None, 1, None), &AtomicBool::default()).unwrap();
        assert!(r["rows"][0]["truncated"].as_bool().unwrap());
        assert_eq!(r["next"]["line"], 2);
        let next = page(
            &app,
            make(
                r["next"]["offset"].as_u64(),
                2,
                Some(r["version"].as_str().unwrap().into()),
            ),
            &AtomicBool::default(),
        )
        .unwrap();
        assert_eq!(next["rows"][0]["invalid"], false);
        assert_eq!(next["rows"][1]["raw"], "42");
        assert_eq!(next["total"], 3);
    }
    #[test]
    fn rejects_cancelled_read_before_filling_buffer() {
        let mut reader = std::io::Cursor::new(b"{}\n");
        assert!(record(&mut reader, 0, 1, BUDGET, &AtomicBool::new(true)).is_err());
        assert_eq!(reader.position(), 0);
    }
}
