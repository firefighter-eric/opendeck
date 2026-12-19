//! The paired host user can select directories. Browsing only lists names,
//! and never registers a root for file, data or terminal requests.
use crate::{
    files::{self, Project},
    *,
};
use serde::Deserialize;
use std::{
    collections::VecDeque,
    fs,
    sync::{Mutex, RwLock},
};

const LIMIT: usize = 64;

pub fn restriction(root: &Path, state: &Path, manifest: Option<&Path>) -> Option<&'static str> {
    if root.starts_with(state) || state.starts_with(root) {
        Some("Keep --state-dir outside your project roots. Choose a different folder.")
    } else if manifest.is_some_and(|m| m.starts_with(root)) {
        Some("Keep --objects outside your project roots. Choose a different folder.")
    } else {
        None
    }
}

#[derive(Clone)]
struct Entry {
    root: PathBuf,
    project: Option<Arc<Project>>,
}

impl Entry {
    fn id(&self) -> String {
        files::project_id(&self.root)
    }
}
struct Cursor {
    key: String,
    path: PathBuf,
    entries: std::iter::Peekable<fs::ReadDir>,
}

pub struct Workspaces {
    entries: RwLock<Vec<Entry>>,
    writer: Mutex<()>,
    manifest: Option<PathBuf>,
    history: PathBuf,
    cursors: Mutex<VecDeque<Cursor>>,
    slots: Arc<tokio::sync::Semaphore>,
}

impl App {
    pub fn project(&self, id: &str) -> Api<Arc<Project>> {
        self.workspaces
            .entries
            .read()
            .unwrap()
            .iter()
            .filter_map(|e| e.project.as_ref())
            .find(|p| p.id == id)
            .cloned()
            .ok_or(Error(StatusCode::FORBIDDEN, "Unknown project".into()))
    }
}

impl Workspaces {
    pub fn new(projects: Vec<Project>, manifest: Option<PathBuf>, history: PathBuf) -> Self {
        // Never touch remembered mounts at startup. A history entry cannot
        // authorize a request until it has been opened and revalidated.
        let paths: Vec<PathBuf> = fs::read(&history)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let mut entries = Vec::new();
        for root in paths.into_iter().take(LIMIT) {
            if root.is_absolute() && !entries.iter().any(|e: &Entry| e.root == root) {
                entries.push(Entry {
                    root,
                    project: None,
                });
            }
        }
        for p in projects {
            if let Some(e) = entries.iter_mut().find(|e| e.root == p.path) {
                e.project = Some(Arc::new(p));
            } else {
                entries.push(Entry {
                    root: p.path.clone(),
                    project: Some(Arc::new(p)),
                });
            }
        }
        Self {
            entries: RwLock::new(entries),
            writer: Mutex::new(()),
            manifest,
            history,
            cursors: Mutex::default(),
            slots: Arc::new(tokio::sync::Semaphore::new(4)),
        }
    }

    pub fn is_manifest(&self, path: &Path) -> bool {
        self.manifest.as_deref() == Some(path)
    }

    pub fn list(&self) -> Value {
        let entries = self.entries.read().unwrap();
        describe(&entries)
    }

    // Serialize edits, but never hold the registry lock over host I/O.
    fn update(&self, change: Change, state: &Path) -> Api<Value> {
        let open = match &change {
            Change::Open { path } => Some(resolve(path, state)?),
            Change::Select { id } => {
                let root = self
                    .entries
                    .read()
                    .unwrap()
                    .iter()
                    .find(|e| e.id() == *id)
                    .map(|e| e.root.clone())
                    .ok_or_else(|| Error::bad("Workspace removed. Reopen the folder."))?;
                if root.canonicalize().map_err(folder_error)? != root {
                    return Err(Error::bad("Folder moved. Choose it again."));
                }
                Some(root)
            }
            Change::Remove { .. } => None,
        };
        let project = if let Some(root) = open {
            if let Some(reason) = restriction(&root, state, self.manifest.as_deref()) {
                return Err(Error::bad(reason));
            }
            fs::read_dir(&root).map_err(folder_error)?;
            let p = Project::new(&root).map_err(|_| Error::bad("Cannot open folder"))?;
            if p.path != root {
                return Err(Error::bad("Folder changed. Choose it again."));
            }
            Some(p)
        } else {
            None
        };

        let _guard = self.writer.lock().unwrap();
        let mut entries = self.entries.read().unwrap().clone();
        if let Change::Select { id } = &change
            && !entries.iter().any(|e| e.id() == *id)
        {
            return Err(Error::bad("Workspace removed. Reopen the folder."));
        }
        if let Some(p) = project {
            // Re-selecting a workspace in one window must not reset another
            // window's pagination cursors or replace its save lock.
            let existing = entries.iter().position(|e| e.root == p.path);
            if existing.is_none() && entries.len() >= LIMIT {
                return Err(Error::bad("Workspace list full. Remove a workspace first."));
            }
            let root = p.path.clone();
            let project = existing
                .and_then(|i| entries.remove(i).project)
                .filter(|old| old.same_directory(&p))
                .unwrap_or_else(|| Arc::new(p));
            entries.insert(
                0,
                Entry {
                    root,
                    project: Some(project),
                },
            );
        } else if let Change::Remove { id } = &change {
            entries.retain(|e| e.id() != *id);
        }

        let paths: Vec<_> = entries.iter().map(|e| &e.root).collect();
        let data = serde_json::to_vec(&paths).map_err(|_| Error::internal())?;
        let tmp = self.history.with_extension(id());
        if fs::write(&tmp, data)
            .and_then(|_| fs::rename(&tmp, &self.history))
            .is_err()
        {
            let _ = fs::remove_file(tmp);
            return Err(Error::internal());
        }
        let result = describe(&entries);
        *self.entries.write().unwrap() = entries;
        Ok(result)
    }

    fn folders(&self, q: Browse, state: &Path) -> Api<Value> {
        let path = resolve(&q.path, state)?;
        let mut entries = if let Some(key) = q.cursor {
            let mut cursors = self.cursors.lock().unwrap();
            let pos = cursors
                .iter()
                .position(|c| c.key == key && c.path == path)
                .ok_or_else(|| Error::bad("Folder listing expired. Refresh the folder."))?;
            cursors.remove(pos).unwrap().entries
        } else {
            fs::read_dir(&path).map_err(folder_error)?.peekable()
        };
        let mut folders = Vec::new();
        // Bound work by entries inspected, even in a folder of only files.
        for item in entries.by_ref().take(files::DIR_PAGE) {
            let item = item.map_err(folder_error)?;
            if !item.file_type()?.is_dir() || item.path() == state {
                continue;
            }
            if let Ok(name) = item.file_name().into_string() {
                folders.push(name);
            }
        }
        let next = entries.peek().map(|_| id());
        if let Some(key) = &next {
            let mut cursors = self.cursors.lock().unwrap();
            if cursors.len() >= 8 {
                cursors.pop_front();
            }
            cursors.push_back(Cursor {
                key: key.clone(),
                path: path.clone(),
                entries,
            });
        }
        let blocked = restriction(&path, state, self.manifest.as_deref());
        Ok(json!({
            "path": path, "parent": path.parent(), "folders": folders,
            "next": next, "blocked": blocked,
            "separator": std::path::MAIN_SEPARATOR_STR
        }))
    }
}

fn describe(entries: &[Entry]) -> Value {
    Value::Array(
        entries
            .iter()
            .map(|e| {
                let name = e
                    .root
                    .file_name()
                    .unwrap_or(e.root.as_os_str())
                    .to_string_lossy();
                json!({"id":e.id(),"name":name,"root":e.root,"opened":e.project.is_some()})
            })
            .collect(),
    )
}

fn folder_error(e: std::io::Error) -> Error {
    use std::io::ErrorKind::*;
    match e.kind() {
        NotFound => Error(
            StatusCode::NOT_FOUND,
            "Folder unavailable. Check the path or mount.".into(),
        ),
        NotADirectory => Error::bad("Choose a folder, not a file."),
        _ => e.into(),
    }
}

fn resolve(input: &str, state: &Path) -> Api<PathBuf> {
    let path = match Path::new(input).strip_prefix("~") {
        Ok(rest) => dirs::home_dir()
            .ok_or_else(|| Error::bad("Home unavailable"))?
            .join(rest),
        Err(_) => PathBuf::from(input),
    };
    if !path.is_absolute() || input.len() > 16384 || input.contains('\0') {
        return Err(Error::bad("Enter an absolute folder path or start with ~/"));
    }
    let path = path.canonicalize().map_err(folder_error)?;
    if path.starts_with(state) {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "Private OpenDeck folder".into(),
        ));
    }
    Ok(path)
}

#[derive(Deserialize)]
struct Browse {
    path: String,
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Change {
    Open { path: String },
    Select { id: String },
    Remove { id: String },
}

async fn run(
    app: Shared,
    task: impl FnOnce(&Workspaces, &Path) -> Api<Value> + Send + 'static,
) -> Api<Json<Value>> {
    let permit = app
        .workspaces
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            Error(
                StatusCode::TOO_MANY_REQUESTS,
                "Folder requests busy. Retry shortly.".into(),
            )
        })?;
    blocking(move || {
        let _permit = permit;
        task(&app.workspaces, &app.state).map(Json)
    })
    .await
}
async fn browse(State(app): State<Shared>, Json(q): Json<Browse>) -> Api<Json<Value>> {
    run(app, move |w, state| w.folders(q, state)).await
}
async fn change(State(app): State<Shared>, Json(q): Json<Change>) -> Api<Json<Value>> {
    run(app, move |w, state| w.update(q, state)).await
}
pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/api/folders", post(browse))
        .route("/api/workspaces", post(change))
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024))
}
