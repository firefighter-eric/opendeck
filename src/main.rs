mod auth;
mod data;
mod files;
mod ipc;
mod links;
mod terminal;
mod workspaces;

use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, post},
};
#[cfg(web_built)]
use axum::{body::Body, http::header};
use clap::{Parser, Subcommand};
#[cfg(web_built)]
use rust_embed::Embed;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Parser)]
#[command(
    version,
    about = "OpenDeck · browser workspace for data, files and interactive terminals"
)]
struct Cli {
    /// Private runtime directory shared by Web and session daemon
    #[arg(long, global = true, env = "OPENDECK_STATE")]
    state_dir: Option<PathBuf>,
    /// Listen only on loopback
    #[arg(long, global = true, default_value_t = 8080)]
    port: u16,
    /// Exact public HTTPS origin when behind a trusted reverse proxy
    #[arg(long, global = true)]
    origin: Option<String>,
    /// Local JSON manifest of named, read-only HTTP objects
    #[arg(long, global = true)]
    objects: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Action>,
}
#[derive(Subcommand)]
enum Action {
    /// Open these project directories (default is the current directory)
    Serve { projects: Vec<PathBuf> },
    /// Approve a pending browser login on this host
    Approve { code: String },
    /// Report live terminal count and daemon protocol
    Status,
    /// Retire an idle daemon. Refuses while sessions are running
    Retire,
    #[command(hide = true)]
    Agentd,
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
pub fn id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

struct App {
    state: PathBuf,
    workspaces: workspaces::Workspaces,
    previews: links::Previews,
    auth: auth::Auth,
    jobs: data::Jobs,
    objects: data::Objects,
}
type Shared = Arc<App>;

#[derive(Debug)]
struct Error(StatusCode, String);
type Api<T> = Result<T, Error>;
impl Error {
    fn bad(m: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, m.into())
    }
    fn conflict() -> Self {
        Self(
            StatusCode::CONFLICT,
            "File changed. Reload before continuing.".into(),
        )
    }
    fn internal() -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, "Operation failed".into())
    }
}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        use std::io::ErrorKind::*;
        match e.kind() {
            NotFound => Self(StatusCode::NOT_FOUND, "File unavailable".into()),
            PermissionDenied => Self(StatusCode::FORBIDDEN, "Access denied".into()),
            _ => Self::bad(format!("File operation failed ({})", e.kind())),
        }
    }
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Api<T> + Send + 'static) -> Api<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| Error::internal())?
}

#[cfg(web_built)]
#[derive(Embed)]
#[folder = "web/dist"]
struct Assets;
#[cfg(not(web_built))]
async fn asset(_: Uri) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        "Build the web assets first",
    )
        .into_response()
}
#[cfg(web_built)]
async fn asset(uri: Uri) -> Response {
    let key = match uri.path() {
        "/" => "index.html",
        p => p.trim_start_matches('/'),
    };
    if let Some(file) = Assets::get(key) {
        return (
            [(
                header::CONTENT_TYPE,
                mime_guess::from_path(key)
                    .first_or_octet_stream()
                    .to_string(),
            )],
            Body::from(file.data.into_owned()),
        )
            .into_response();
    }
    StatusCode::NOT_FOUND.into_response()
}

async fn info(State(app): State<Shared>) -> Json<Value> {
    Json(json!({
        "projects": app.workspaces.list(),
        "platform": std::env::consts::OS,
        "version": env!("CARGO_PKG_VERSION"),
        "objects": app.objects.keys().collect::<Vec<_>>()
    }))
}

fn router(app: Shared) -> Router {
    Router::new()
        .route("/api/info", get(info))
        .route("/api/pair", post(auth::pair))
        .route("/api/logout", post(auth::logout))
        .route("/api/locate", post(links::locate))
        .merge(workspaces::routes())
        .merge(terminal::routes())
        .merge(files::routes())
        .merge(data::routes())
        .fallback(get(asset))
        .layer(axum::extract::DefaultBodyLimit::max(5 * 1024 * 1024))
        .layer(axum::middleware::from_fn_with_state(
            app.clone(),
            auth::gate,
        ))
        .with_state(app)
}

fn private_dir(path: &Path) -> Result<PathBuf> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)?;
    let meta = std::fs::symlink_metadata(path)?;
    ensure!(meta.is_dir(), "State must be a private directory");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0,
            "State must be owned by you, mode 0700"
        );
    }
    Ok(path.canonicalize()?)
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let state = private_dir(
        &cli.state_dir.unwrap_or(
            dirs::home_dir()
                .context("No home directory")?
                .join(".opendeck"),
        ),
    )?;
    let roots = match cli.command.unwrap_or(Action::Serve { projects: vec![] }) {
        Action::Agentd => return terminal::run(&state).await,
        Action::Approve { code } => return auth::approve(&state, &code),
        Action::Retire => return ipc::management(&state, true).await,
        Action::Status => return ipc::management(&state, false).await,
        Action::Serve { projects } => projects,
    };
    let manifest = cli.objects.as_ref().map(|p| p.canonicalize()).transpose()?;
    // Starting from home (which normally contains the state directory) opens
    // the folder chooser without making the entire home directory a project.
    let roots = if roots.is_empty() {
        let cwd = std::env::current_dir()?.canonicalize()?;
        if workspaces::restriction(&cwd, &state, manifest.as_deref()).is_none() {
            vec![cwd]
        } else {
            Vec::new()
        }
    } else {
        roots
    };
    let mut projects = Vec::new();
    for root in roots {
        let p = files::Project::new(&root)
            .with_context(|| format!("Could not open {}", root.display()))?;
        if let Some(reason) = workspaces::restriction(&p.path, &state, manifest.as_deref()) {
            anyhow::bail!("{reason}");
        }
        ensure!(
            !projects.iter().any(|q: &files::Project| q.id == p.id),
            "Duplicate project"
        );
        projects.push(p);
    }
    let objects = data::objects(manifest.as_deref())?;
    let auth = auth::Auth::new(&state, cli.origin, &projects, &objects)?;
    let count = projects.len();
    let workspaces = workspaces::Workspaces::new(projects, manifest, auth.history_path());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", cli.port)).await?;
    let addr = listener.local_addr()?;
    ipc::ensure_daemon(&state).await?;
    let app = Arc::new(App {
        state,
        workspaces,
        auth,
        previews: links::Previews::default(),
        jobs: data::Jobs::default(),
        objects,
    });
    println!("OpenDeck  http://{addr}  ·  {count} project(s)");
    println!("Open this address and approve the displayed pairing code on this host.");
    axum::serve(listener, router(app)).await?;
    Ok(())
}
