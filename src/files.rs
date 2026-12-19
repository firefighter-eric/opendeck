use crate::*;
use axum::{extract::Query, http::HeaderMap};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde::Deserialize;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::Component,
    process::{Command, Stdio},
    sync::Mutex,
};
use tokio_util::io::ReaderStream;
const PAGE: u64 = 2 * 1024 * 1024;
pub const DIR_PAGE: usize = 200;

pub fn project_id(path: &Path) -> String {
    blake3::hash(path.as_os_str().as_encoded_bytes()).to_hex()[..24].to_owned()
}
struct Listing {
    key: String,
    path: String,
    entries: std::iter::Peekable<cap_std::fs::ReadDir>,
}

pub struct Project {
    pub id: String,
    pub path: PathBuf,
    #[cfg(unix)]
    identity: (u64, u64),
    root: Dir,
    save_lock: Mutex<()>,
    listings: Mutex<std::collections::VecDeque<Listing>>,
}
pub fn valid(path: &str) -> Api<()> {
    if path.contains('\0')
        || path.split('/').any(|p| p == ".." || p == ".")
        || Path::new(path)
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
        || cfg!(windows) && path.contains([':', '\\'])
    {
        return Err(Error::bad("Path must be inside this project"));
    }
    Ok(())
}
impl Project {
    pub fn new(path: &Path) -> Result<Self> {
        let path = path.canonicalize()?;
        let root = Dir::open_ambient_dir(&path, ambient_authority())?;
        #[cfg(unix)]
        let identity = {
            use cap_std::fs::MetadataExt;
            use std::os::unix::fs::MetadataExt as _;
            let opened = root.dir_metadata()?;
            let current = std::fs::symlink_metadata(&path)?;
            let identity = (opened.dev(), opened.ino());
            ensure!(
                current.is_dir()
                    && identity == (current.dev(), current.ino())
                    && path.canonicalize()? == path,
                "Folder changed during open"
            );
            identity
        };
        Ok(Self {
            id: project_id(&path),
            #[cfg(unix)]
            identity,
            root,
            path,
            save_lock: Mutex::new(()),
            listings: Mutex::default(),
        })
    }
    pub fn same_directory(&self, other: &Self) -> bool {
        #[cfg(unix)]
        return self.path == other.path && self.identity == other.identity;
        #[cfg(not(unix))]
        return self.path == other.path;
    }
    pub fn open(&self, path: &str) -> Api<File> {
        valid(path)?;
        if path.is_empty() || !self.root.symlink_metadata(path)?.is_file() {
            return Err(Error::bad("Expected a regular file"));
        }
        let mut opt = OpenOptions::new();
        opt.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            opt.custom_flags(libc::O_NONBLOCK);
        }
        let f = self.root.open_with(path, &opt)?.into_std();
        if !f.metadata()?.is_file() {
            return Err(Error::bad("Not a regular file"));
        }
        Ok(f)
    }
    fn listing(&self, q: &PathQuery) -> Api<Json<Value>> {
        valid(&q.path)?;
        // Retain the directory iterator, so page N never rescans pages 1..N-1.
        // Cursors are single-use and scoped to both the project and directory.
        let mut entries = if let Some(cursor) = &q.cursor {
            let mut listings = self.listings.lock().unwrap();
            let i = listings
                .iter()
                .position(|l| &l.key == cursor && l.path == q.path)
                .ok_or_else(|| Error::bad("Directory cursor expired. Reload the directory."))?;
            listings.remove(i).unwrap().entries
        } else {
            let dir = if q.path.is_empty() {
                self.root.try_clone()?
            } else {
                self.root.open_dir(&q.path)?
            };
            dir.entries()?.peekable()
        };
        let mut children = vec![];
        for entry in entries.by_ref().take(DIR_PAGE) {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let kind = entry.file_type()?;
            if !kind.is_dir() && !kind.is_file() {
                continue;
            }
            children.push(json!({"name":name,"dir":kind.is_dir()}));
        }
        let next = entries.peek().map(|_| id());
        if let Some(key) = next.as_ref() {
            let mut listings = self.listings.lock().unwrap();
            if listings.len() >= 32 {
                listings.pop_front();
            }
            listings.push_back(Listing {
                key: key.clone(),
                path: q.path.clone(),
                entries,
            });
        }
        Ok(Json(json!({"entries":children,"next":next})))
    }
    fn save(&self, q: Save) -> Api<Json<Value>> {
        if q.text.len() > PAGE as usize {
            return Err(Error::bad("Document exceeds editing limit"));
        }
        let _guard = self.save_lock.lock().unwrap();
        let source = self.open(&q.path)?;
        let meta = source.metadata()?;
        if meta.len() > PAGE || version(&source)? != q.version {
            return Err(Error::conflict());
        }
        if meta.permissions().readonly() {
            return Err(Error(StatusCode::FORBIDDEN, "Read only".into()));
        }
        let leaf = Path::new(&q.path)
            .file_name()
            .ok_or(Error::bad("Bad path"))?;
        let parent = match Path::new(&q.path)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
        {
            Some(p) => self.root.open_dir(p)?,
            None => self.root.try_clone()?,
        };
        let tmp = format!(".opendeck-{}.tmp", id());
        let mut opt = OpenOptions::new();
        opt.create_new(true).write(true);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            opt.mode(0o600);
        }
        let mut file = parent.open_with(&tmp, &opt)?.into_std();
        let result = (|| {
            file.write_all(q.text.as_bytes())?;
            file.set_permissions(meta.permissions())?;
            file.sync_all()?;
            if version(&self.open(&q.path)?)? != q.version
                || version(&parent.open(leaf)?.into_std())? != q.version
            {
                return Err(Error::conflict());
            }
            parent.rename(&tmp, &parent, leaf)?;
            Ok(Json(json!({"version":version(&file)?})))
        })();
        if result.is_err() {
            let _ = parent.remove_file(&tmp);
        }
        result
    }
}

pub fn version(f: &File) -> Api<String> {
    let m = f.metadata()?;
    #[cfg(unix)]
    let key = {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{}:{}:{}", m.dev(), m.ino(), m.ctime(), m.ctime_nsec())
    };
    #[cfg(not(unix))]
    let key = format!("{:?}", m.created());
    let v = format!("{key}:{}:{:?}", m.len(), m.modified()?);
    Ok(blake3::hash(v.as_bytes()).to_hex()[..32].to_owned())
}

#[derive(Deserialize)]
struct PathQuery {
    project: String,
    #[serde(default)]
    path: String,
    cursor: Option<String>,
    offset: Option<u64>,
    version: Option<String>,
}
#[derive(Deserialize)]
struct Save {
    project: String,
    path: String,
    text: String,
    version: String,
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/api/tree", get(list))
        .route("/api/text", get(text).post(save))
        .route("/api/raw", get(raw))
        .route("/api/stat", get(stat))
        .route("/api/diff", get(diff))
}

async fn list(State(a): State<Shared>, Query(q): Query<PathQuery>) -> Api<Json<Value>> {
    blocking(move || a.project(&q.project)?.listing(&q)).await
}
async fn save(State(a): State<Shared>, Json(q): Json<Save>) -> Api<Json<Value>> {
    blocking(move || a.project(&q.project)?.save(q)).await
}
fn opened(a: &App, q: &PathQuery) -> Api<(File, String, u64)> {
    let file = a.reader(&q.project, &q.path)?.open(&q.path)?;
    let v = version(&file)?;
    if q.version.as_ref().is_some_and(|s| s != &v) {
        return Err(Error::conflict());
    }
    let size = file.metadata()?.len();
    Ok((file, v, size))
}
async fn stat(State(a): State<Shared>, Query(q): Query<PathQuery>) -> Api<Json<Value>> {
    blocking(move || {
        let (_, v, size) = opened(&a, &q)?;
        Ok(Json(json!({"version":v,"size":size})))
    })
    .await
}

fn read_text(f: &mut File, offset: u64, size: u64) -> Api<String> {
    if offset > size {
        return Err(Error::bad("Offset outside file"));
    }
    f.seek(SeekFrom::Start(offset))?;
    let mut buf = Vec::new();
    f.take(PAGE).read_to_end(&mut buf)?;
    if buf.contains(&0) {
        return Err(Error::bad(
            "Binary file. Download to open in another application.",
        ));
    }
    if let Err(e) = std::str::from_utf8(&buf) {
        if e.error_len().is_none() && offset + (buf.len() as u64) < size {
            buf.truncate(e.valid_up_to())
        } else {
            return Err(Error::bad("Expected UTF-8 text"));
        }
    }
    Ok(String::from_utf8(buf).unwrap())
}
async fn text(State(a): State<Shared>, Query(q): Query<PathQuery>) -> Api<Json<Value>> {
    blocking(move||{
        let (mut f,v,size)=opened(&a,&q)?;
        let offset=q.offset.unwrap_or(0);
        let text=read_text(&mut f,offset,size)?;
        if version(&f)?!=v{return Err(Error::conflict())}
        let end=offset+text.len() as u64;
        Ok(Json(json!({"version":v,"text":text,"size":size,"start":offset,"end":end,"complete":size<=PAGE,"editable":size<=PAGE && !q.project.starts_with("preview-")})))
    }).await
}

fn range(input: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let (left, right) = input.strip_prefix("bytes=")?.split_once('-')?;
    let start = if left.is_empty() {
        total.saturating_sub(right.parse().ok()?)
    } else {
        left.parse().ok()?
    };
    let end = if left.is_empty() || right.is_empty() {
        total - 1
    } else {
        right.parse::<u64>().ok()?.min(total - 1)
    };
    (start <= end && start < total).then_some((start, end))
}

async fn raw(State(a): State<Shared>, Query(q): Query<PathQuery>, h: HeaderMap) -> Api<Response> {
    let mime = mime_guess::from_path(&q.path)
        .first_or_octet_stream()
        .to_string();
    let (file, v, total) = blocking(move || opened(&a, &q)).await?;
    let mut f = tokio::fs::File::from_std(file);
    let tag = format!("\"{v}\"");
    let mut builder = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, &tag);
    let mut len = total;
    if let Some(input) = h
        .get(header::RANGE)
        .filter(|_| h.get(header::IF_RANGE).is_none_or(|r| r == tag.as_str()))
    {
        let Some((start, end)) = input.to_str().ok().and_then(|s| range(s, total)) else {
            return Ok(builder
                .status(416)
                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                .body(Body::empty())
                .unwrap());
        };
        use tokio::io::AsyncSeekExt;
        f.seek(SeekFrom::Start(start)).await?;
        len = end - start + 1;
        builder = builder.status(206).header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}"),
        );
    }
    let inline = matches!(
        mime.as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/avif" | "application/pdf"
    ) || mime.starts_with("video/")
        || mime.starts_with("audio/");
    if !inline {
        builder = builder.header(header::CONTENT_DISPOSITION, "attachment")
    }
    use tokio::io::AsyncReadExt;
    Ok(builder
        .header(
            header::CONTENT_TYPE,
            if inline {
                &mime
            } else {
                "application/octet-stream"
            },
        )
        .header(header::CONTENT_LENGTH, len)
        .body(Body::from_stream(ReaderStream::new(f.take(len))))
        .unwrap())
}

async fn diff(State(a): State<Shared>, Query(q): Query<PathQuery>) -> Api<Json<Value>> {
    blocking(move || {
        let p = a.project(&q.project)?;
        let (mut f, v, size) = opened(&a, &q)?;
        if size > PAGE / 2 {
            return Err(Error::bad("Diff limited to 1 MiB"));
        }
        let current = read_text(&mut f, 0, size)?;
        let mut child = Command::new("git")
            .arg("-C")
            .arg(&p.path)
            .args(["--no-pager", "cat-file", "blob"])
            .arg(format!("HEAD:./{}", q.path))
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .unwrap()
            .take(PAGE + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > PAGE {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Error::bad("Previous version too large"));
        }
        if !child.wait()?.success() {
            return Err(Error::bad("No version in Git HEAD"));
        }
        let old = String::from_utf8(bytes).map_err(|_| Error::bad("Binary version"))?;
        let diff = similar::TextDiff::configure()
            .timeout(Duration::from_secs(1))
            .diff_lines(&old, &current)
            .unified_diff()
            .header("HEAD", "Working tree")
            .to_string();
        Ok(Json(json!({"diff":diff,"version":v})))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn media_ranges() {
        assert_eq!(range("bytes=3-30", 10), Some((3, 9)));
        assert_eq!(range("bytes=-2", 10), Some((8, 9)));
        assert_eq!(range("bytes=0-", 10), Some((0, 9)));
        for bad in [
            "bytes=-0",
            "bytes=9-0",
            "bytes=11-",
            "bytes=1-2,4-6",
            "items=1-",
        ] {
            assert_eq!(range(bad, 10), None)
        }
        assert_eq!(range("bytes=0-", 0), None);
    }
    #[test]
    fn guarded_save_and_conflict() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a.txt"), "old").unwrap();
        let p = Project::new(d.path()).unwrap();
        assert!(p.open("../a.txt").is_err());
        let v = version(&p.open("a.txt").unwrap()).unwrap();
        let req = || Save {
            project: p.id.clone(),
            path: "a.txt".into(),
            text: "new".into(),
            version: v.clone(),
        };
        let saved = p.save(req()).unwrap();
        assert_eq!(
            saved["version"],
            version(&p.open("a.txt").unwrap()).unwrap()
        );
        assert_eq!(p.save(req()).unwrap_err().0, StatusCode::CONFLICT);
    }
    #[cfg(unix)]
    #[test]
    fn reject_symlinks() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(d.path().join("other"), "outside").unwrap();
        std::os::unix::fs::symlink(d.path(), root.join("escape")).unwrap();
        std::os::unix::fs::symlink(d.path().join("other"), root.join("direct")).unwrap();
        let p = Project::new(&root).unwrap();
        assert!(p.open("escape/other").is_err());
        assert!(p.open("direct").is_err());
    }
}
