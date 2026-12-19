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
#[derive(Clone, Deserialize)]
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
}
#[derive(Default)]
struct Job {
    cancel: AtomicBool,
    status: Mutex<Progress>,
}
fn matches(row: &Row, q: &Scan) -> bool {
    if !q.search.is_empty() && !row.raw.to_lowercase().contains(&q.search.to_lowercase()) {
        return false;
    }
    if q.field.is_empty() {
        return true;
    }
    let Ok(value) = serde_json::from_str::<Value>(&row.raw) else {
        return false;
    };
    let found = q.field.split('.').try_fold(&value, |v, key| {
        if v.is_array() {
            v.get(key.parse::<usize>().ok()?)
        } else {
            v.get(key)
        }
    });
    found.is_some_and(|v| {
        v.as_str()
            .map(|x| x == q.equals)
            .unwrap_or_else(|| serde_json::from_str::<Value>(&q.equals).as_ref().ok() == Some(v))
    })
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
    let mut output = 0;
    let save_matches = !q.search.is_empty() || !q.field.is_empty();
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
        if (!row.truncated || !save_matches) && matches(&row, q) {
            p.matches += 1;
            if q.sample && rng.random_range(0..p.matches) == 0 {
                p.rows = vec![row]
            } else if !q.sample && save_matches && p.rows.len() < 100 && output < RESULT_LIMIT {
                output += row.raw.len();
                p.rows.push(row)
            }
        }
        if last.elapsed() > Duration::from_millis(200) {
            unchanged(a, &q.source, &input)?;
            *job.status.lock().unwrap() = p.clone();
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
    p.done = true;
    *job.status.lock().unwrap() = p;
    Ok(())
}
fn start(a: Shared, q: Scan) -> Api<Json<Value>> {
    a.reader(&q.source.project, &q.source.path)?;
    if q.source.version.is_none() || q.search.len() + q.field.len() + q.equals.len() > 8192 {
        return Err(Error::bad("Invalid scan"));
    }
    let key = id();
    let job = Arc::new(Job::default());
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
        if let Err(e) = scan(&a, &q, &job) {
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
async fn stop(State(a): State<Shared>, Query(q): Query<JobQuery>) -> StatusCode {
    if let Some(j) = a.jobs.active.lock().unwrap().get(&q.id) {
        j.cancel.store(true, Ordering::Relaxed);
    }
    StatusCode::NO_CONTENT
}
pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/api/records", get(records))
        .route("/api/scan", post(launch).get(progress).delete(stop))
}
#[cfg(test)]
mod tests {
    use super::*;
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
