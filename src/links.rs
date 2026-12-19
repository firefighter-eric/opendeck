//! A terminal shortcut can expose one external file, never its siblings
//! or a new shell root. Recheck the target on every activation.
use crate::{files::Project, *};
use serde::Deserialize;
use std::{collections::VecDeque, sync::Mutex};

struct Preview {
    owner: String,
    id: String,
    directory: Arc<Project>,
    name: String,
}

#[derive(Default)]
pub struct Previews(Mutex<VecDeque<Preview>>);

impl App {
    pub fn reader(&self, id: &str, path: &str) -> Api<Arc<Project>> {
        if !id.starts_with("preview-") {
            return self.project(id);
        }
        let previews = self.previews.0.lock().unwrap();
        let file = previews
            .iter()
            .find(|p| p.id == id && p.name == path)
            .ok_or_else(|| {
                Error(
                    StatusCode::FORBIDDEN,
                    "Preview unavailable. Open the file again.".into(),
                )
            })?;
        self.project(&file.owner)?;
        Ok(file.directory.clone())
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn process_dir(pid: u32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
}

#[cfg(target_os = "macos")]
pub(crate) fn process_dir(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut result = std::mem::MaybeUninit::<libc::proc_vnodepathinfo>::zeroed();
    let size = std::mem::size_of_val(&result) as i32;
    // SAFETY: proc_pidinfo writes at most size bytes to an aligned buffer.
    // Only consume the fixed-size, integer-only structure after a full write.
    let info = unsafe {
        if libc::proc_pidinfo(
            pid.try_into().ok()?,
            libc::PROC_PIDVNODEPATHINFO,
            0,
            result.as_mut_ptr().cast(),
            size,
        ) != size
        {
            return None;
        }
        result.assume_init()
    };
    let bytes: Vec<u8> = info
        .pvi_cdir
        .vip_path
        .into_iter()
        .flatten()
        .take_while(|b| *b != 0)
        .map(|b| b as u8)
        .collect();
    Some(std::ffi::OsString::from_vec(bytes).into())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn process_dir(_: u32) -> Option<PathBuf> {
    None
}

#[derive(Deserialize)]
pub struct Link {
    project: String,
    session: String,
    path: String,
    cwd: Option<PathBuf>,
    #[serde(default)]
    confirm: bool,
}

pub(crate) async fn shell_pid(state: &Path, project: &str, id: &str) -> Api<Option<u32>> {
    let Json(sessions) = ipc::rpc(state, json!({"op":"list","project":project})).await?;
    let session = sessions
        .as_array()
        .and_then(|list| list.iter().find(|s| s["id"] == id))
        .ok_or_else(|| Error::bad("Terminal session unavailable"))?;
    Ok(session["pid"]
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
        .filter(|_| session["exit"].is_null() && session["name"] == "Shell"))
}

pub async fn locate(State(app): State<Shared>, Json(q): Json<Link>) -> Api<Json<Value>> {
    let source = app.project(&q.project)?;
    let pid = shell_pid(&app.state, &q.project, &q.session).await?;
    blocking(move || resolve_link(&app, &source, q, pid).map(Json)).await
}

// Resolve dot components lexically as well as on disk. A symlink can make
// these two destinations differ even for a path ending in "..".
fn matches_target(candidate: &Path, actual: &Path) -> bool {
    let mut expected = PathBuf::new();
    for part in candidate.components() {
        if part == std::path::Component::ParentDir {
            expected.pop();
        } else {
            expected.push(part);
        }
    }
    #[cfg(target_os = "macos")]
    if ["/tmp", "/var", "/etc"]
        .iter()
        .any(|base| expected.starts_with(base))
        && let Ok(suffix) = expected.strip_prefix("/")
        && Path::new("/private").join(suffix) == actual
    {
        return true;
    }
    expected == actual
}

fn resolve_link(app: &App, source: &Project, q: Link, pid: Option<u32>) -> Api<Value> {
    if q.path.is_empty() || q.path.contains(['\0', '\r', '\n']) || q.path.len() > 16384 {
        return Err(Error::bad("Invalid file path"));
    }
    let input = Path::new(&q.path);
    let mut uncertain = false;
    let candidate = if input.is_absolute() {
        input.to_owned()
    } else if let Ok(rest) = input.strip_prefix("~") {
        dirs::home_dir()
            .ok_or_else(|| Error::bad("Home unavailable"))?
            .join(rest)
    } else if let Some(cwd) = q.cwd.filter(|p| p.is_absolute()) {
        cwd.join(input)
    } else {
        // The process cwd is a suggestion for the user, never evidence of
        // where a historical line was printed.
        uncertain = true;
        pid.and_then(process_dir)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| source.path.clone())
            .join(input)
    };
    let path = match candidate.canonicalize() {
        Ok(path) => path,
        Err(_) if uncertain => return Ok(json!({"confirm":candidate,"uncertain":true})),
        Err(_) => return Err(Error::bad("File unavailable. Check the host path.")),
    };
    if path.starts_with(&app.state) || app.workspaces.is_manifest(&path) {
        return Err(Error(StatusCode::FORBIDDEN, "Private OpenDeck file".into()));
    }
    if uncertain {
        return Ok(json!({"confirm":path,"uncertain":true}));
    }
    if !matches_target(&candidate, &path) {
        return Ok(json!({"confirm":path,"uncertain":false}));
    }
    let directory = path.is_dir();
    if !directory && !path.is_file() {
        return Err(Error::bad("Choose a regular file or folder"));
    }
    if let Ok(local) = path.strip_prefix(&source.path) {
        let name = local
            .iter()
            .map(|s| s.to_string_lossy())
            .collect::<Vec<_>>()
            .join("/");
        if directory {
            return Ok(json!({"directory":name,"external":false}));
        }
        source.open(&name)?;
        return Ok(json!({"path":name}));
    }
    if !q.confirm {
        return Ok(json!({"confirm":path,"uncertain":false}));
    }
    if directory {
        return Ok(json!({"directory":path,"external":true}));
    }
    let parent = path.parent().ok_or_else(Error::internal)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(Error::internal)?;
    let dir = Project::new(parent).map_err(|_| Error::bad("Folder unavailable"))?;
    if dir.path != parent {
        return Err(Error::bad("Folder changed. Locate the file again."));
    }
    dir.open(name)?;
    let mut previews = app.previews.0.lock().unwrap();
    let existing = previews
        .iter()
        .position(|p| p.owner == source.id && p.name == name && p.directory.same_directory(&dir));
    let preview = existing
        .and_then(|i| previews.remove(i))
        .unwrap_or_else(|| Preview {
            owner: source.id.clone(),
            id: format!("preview-{}", id()),
            directory: Arc::new(dir),
            name: name.to_owned(),
        });
    let result =
        json!({"path":name,"preview":{"id":preview.id,"root":parent,"name":name,"opened":true}});
    if previews.len() >= 64 {
        previews.pop_front();
    }
    previews.push_back(preview);
    Ok(result)
}
