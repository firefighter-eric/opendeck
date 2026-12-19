use crate::*;
use anyhow::bail;
use axum::extract::{
    Query,
    ws::{Message, WebSocket, WebSocketUpgrade},
};
use axum::http::HeaderMap;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use futures_util::{SinkExt, StreamExt};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Deserialize;
use std::{
    collections::VecDeque,
    io::{Read, Write},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::{
    sync::{mpsc, watch},
    time::timeout,
};

const HISTORY: usize = 512 * 1024;
const MAX_SESSIONS: usize = 48;
#[derive(Default)]
struct Indicators {
    bell: bool,
    shell_state: Option<&'static str>,
}
impl vt100::Callbacks for Indicators {
    fn unhandled_osc(&mut self, _: &mut vt100::Screen, params: &[&[u8]]) {
        // OSC 133 shell integration is explicit evidence about the shell prompt only.
        if params.first() == Some(&b"133".as_slice()) {
            match params.get(1).copied() {
                Some(b"A" | b"B") => self.shell_state = Some("prompt"),
                Some(b"C") => self.shell_state = Some("running"),
                Some(b"D") => self.shell_state = None,
                _ => {}
            }
        }
    }
    fn audible_bell(&mut self, _: &mut vt100::Screen) {
        self.bell = true;
    }
    fn visual_bell(&mut self, _: &mut vt100::Screen) {
        self.bell = true;
    }
}

struct Screen {
    parser: vt100::Parser<Indicators>,
    seq: u64,
    chunks: VecDeque<(u64, Vec<u8>)>,
    bytes: usize,
    exit: Option<u32>,
    owner: Option<String>,
    bell: bool,
}
impl Screen {
    fn new() -> Self {
        Self {
            parser: vt100::Parser::new_with_callbacks(24, 80, 0, Indicators::default()),
            seq: 0,
            chunks: VecDeque::new(),
            bytes: 0,
            exit: None,
            owner: None,
            bell: false,
        }
    }
    fn push(&mut self, data: &[u8]) {
        self.parser.process(data);
        self.seq += 1;
        self.bytes += data.len();
        self.bell |= std::mem::take(&mut self.parser.callbacks_mut().bell);
        self.chunks.push_back((self.seq, data.to_owned()));
        while self.bytes > HISTORY || self.chunks.len() > 2048 {
            self.bytes -= self.chunks.pop_front().unwrap().1.len()
        }
    }
    fn packet(&self, after: Option<u64>, client: &str) -> Value {
        let missing = after.is_some_and(|n| self.chunks.front().is_some_and(|(s, _)| n + 1 < *s));
        let reset = after.is_none() || missing;
        let screen = self.parser.screen();
        let bytes = if reset {
            let mut b = Vec::new();
            if screen.alternate_screen() {
                b.extend_from_slice(b"\x1b[?1049h")
            }
            b.extend(screen.state_formatted());
            b
        } else {
            self.chunks
                .iter()
                .filter(|(n, _)| *n > after.unwrap_or_default())
                .flat_map(|(_, b)| b.iter().copied())
                .collect()
        };
        json!({"seq":self.seq,"reset":reset,"gap":missing,"data":BASE64.encode(bytes),
            "owner":self.owner.as_deref()==Some(client),"exit":self.exit,"size":screen.size()})
    }
}

struct Session {
    id: String,
    project: String,
    name: String,
    pid: Option<u32>,
    created: u64,
    screen: Arc<Mutex<Screen>>,
    signal: watch::Sender<u64>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    writer: mpsc::Sender<(String, Vec<u8>)>,
}
impl Session {
    fn spawn(path: &Path, project: &str, preset: &str) -> Result<Arc<Self>> {
        ensure!(
            files::project_id(path) == project && path.canonicalize()? == path,
            "Invalid project"
        );
        let (name, exe) = match preset {
            "shell" => (
                "Shell",
                std::env::var("SHELL").unwrap_or_else(|_| {
                    if cfg!(windows) {
                        "powershell.exe".into()
                    } else {
                        "/bin/sh".into()
                    }
                }),
            ),
            "herdr" => ("Herdr", "herdr".into()),
            "codex" => ("Codex", "codex".into()),
            "claude" => ("Claude Code", "claude".into()),
            "opencode" => ("OpenCode", "opencode".into()),
            _ => bail!("Unknown preset"),
        };
        let mut cmd = CommandBuilder::new(exe);
        cmd.cwd(path);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env_remove("COLUMNS");
        cmd.env_remove("LINES");
        let pty = native_pty_system().openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        let mut output = pty.master.try_clone_reader()?;
        let mut input = pty.master.take_writer()?;
        let mut child = pty.slave.spawn_command(cmd)?;
        drop(pty.slave);
        let screen = Arc::new(Mutex::new(Screen::new()));
        let (tx, mut rx) = mpsc::channel::<(String, Vec<u8>)>(32);
        let (notify, _) = watch::channel(0u64);
        let s = Arc::new(Self {
            id: id(),
            name: name.to_owned(),
            project: project.to_owned(),
            pid: child.process_id(),
            created: now(),
            screen: screen.clone(),
            signal: notify.clone(),
            master: Mutex::new(pty.master),
            killer: Mutex::new(child.clone_killer()),
            writer: tx,
        });
        let write_screen = screen.clone();
        std::thread::spawn(move || {
            while let Some((owner, bytes)) = rx.blocking_recv() {
                if write_screen.lock().unwrap().owner.as_ref() != Some(&owner) {
                    continue;
                }
                if input.write_all(&bytes).and_then(|_| input.flush()).is_err() {
                    break;
                }
            }
        });
        let reader = screen.clone();
        let pulse = notify.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 16384];
            loop {
                match output.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        reader.lock().unwrap().push(&buf[..n]);
                        pulse.send_modify(|x| *x += 1);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });
        std::thread::spawn(move || {
            let code = child.wait().map(|s| s.exit_code()).unwrap_or(1);
            screen.lock().unwrap().exit = Some(code);
            notify.send_modify(|x| *x += 1);
        });
        Ok(s)
    }
    fn info(&self) -> Value {
        let sc = self.screen.lock().unwrap();
        json!({"id":self.id,"name":self.name,"pid":self.pid,"created":self.created,
            "bell":sc.bell,"shellState":sc.parser.callbacks().shell_state,"exit":sc.exit,"attached":sc.owner.is_some(),"project":self.project})
    }
    fn update(&self, client: &str, op: Command) -> Result<()> {
        let mut sc = self.screen.lock().unwrap();
        if matches!(op, Command::Claim) {
            sc.owner = Some(client.into());
            sc.bell = false;
            drop(sc);
            self.signal.send_modify(|n| *n += 1);
            return Ok(());
        }
        if sc.owner.as_deref() != Some(client) || sc.exit.is_some() {
            return Ok(());
        }
        match op {
            Command::Resize { rows, cols } => {
                let (rows, cols) = (rows.clamp(2, 180), cols.clamp(5, 400));
                if sc.parser.screen().size() != (rows, cols) {
                    self.master.lock().unwrap().resize(PtySize {
                        rows,
                        cols,
                        pixel_width: 0,
                        pixel_height: 0,
                    })?;
                    sc.parser.screen_mut().set_size(rows, cols);
                    drop(sc);
                    self.signal.send_modify(|n| *n += 1);
                }
            }
            Command::Input { data } => {
                ensure!(data.len() <= 65536, "Input too long");
                sc.bell = false;
                self.writer
                    .try_send((client.into(), data.into_bytes()))
                    .map_err(|_| anyhow::anyhow!("PTY cannot keep up"))?;
            }
            Command::Claim => unreachable!(),
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Command {
    Claim,
    Resize { rows: u16, cols: u16 },
    Input { data: String },
}

struct Lease(Arc<Session>, String);
impl Drop for Lease {
    fn drop(&mut self) {
        let mut sc = self.0.screen.lock().unwrap();
        if sc.owner.as_ref() == Some(&self.1) {
            sc.owner = None;
            drop(sc);
            self.0.signal.send_modify(|n| *n += 1)
        }
    }
}
async fn attach(s: Arc<Session>, socket: ipc::Stream) -> Result<()> {
    let lease = Lease(s.clone(), id());
    let client = &lease.1;
    let mut signal = s.signal.subscribe();
    {
        let mut sc = s.screen.lock().unwrap();
        if sc.owner.is_none() {
            sc.owner = Some(client.clone());
            sc.bell = false
        }
    }
    let (mut reader, mut writer) = tokio::io::split(socket);
    // Keep frame reads in a separate future. A notification must never cancel a partial read.
    let input = async {
        loop {
            let op = serde_json::from_value(ipc::receive(&mut reader).await?)?;
            s.update(client, op)?;
        }
    };
    let output = async {
        let mut seq = None;
        loop {
            signal.borrow_and_update();
            let packet = s.screen.lock().unwrap().packet(seq, client);
            seq = packet["seq"].as_u64();
            timeout(Duration::from_secs(15), ipc::send(&mut writer, &packet)).await??;
            signal.changed().await?;
        }
    };
    tokio::select! {r=input=>r,r=output=>r}
}

#[derive(Default)]
struct Registry {
    sessions: Mutex<Vec<Arc<Session>>>,
    closing: AtomicBool,
}
impl Registry {
    fn handle(&self, q: &Value) -> Result<Value> {
        let mut all = self.sessions.lock().unwrap();
        ensure!(!self.closing.load(Ordering::Acquire), "Retiring");
        let project = q["project"].as_str().unwrap_or_default();
        Ok(match q["op"].as_str().unwrap_or_default() {
            "list" => Value::Array(
                all.iter()
                    .filter(|s| s.project == project)
                    .map(|s| s.info())
                    .collect(),
            ),
            "status" | "retire" => {
                let active = all
                    .iter()
                    .filter(|s| s.screen.lock().unwrap().exit.is_none())
                    .count();
                if q["op"] == "retire" {
                    if active != 0 {
                        return Ok(json!({"error":"Active sessions. Leave this daemon running."}));
                    }
                    self.closing.store(true, Ordering::Release);
                }
                json!({"pid":std::process::id(),"protocol":ipc::PROTOCOL,"active":active,"version":env!("CARGO_PKG_VERSION")})
            }
            "create" => {
                if all.len() >= MAX_SESSIONS {
                    all.retain(|s| s.screen.lock().unwrap().exit.is_none())
                }
                if all.len() >= MAX_SESSIONS {
                    return Ok(json!({"error":"Session limit reached"}));
                }
                let path = Path::new(q["path"].as_str().context("missing path")?);
                let s = Session::spawn(path, project, q["preset"].as_str().unwrap_or("shell"))?;
                let info = s.info();
                all.push(s);
                info
            }
            "end" => {
                if let Some(i) = all
                    .iter()
                    .position(|s| s.project == project && q["id"] == s.id)
                {
                    if all[i].screen.lock().unwrap().exit.is_none() {
                        all[i].killer.lock().unwrap().kill()?;
                    } else {
                        all.remove(i);
                    }
                }
                json!({"ok":true})
            }
            _ => bail!("Unsupported command"),
        })
    }
}

async fn serve(
    mut stream: ipc::Stream,
    reg: Arc<Registry>,
    stop: Arc<tokio::sync::Notify>,
) -> Result<()> {
    ipc::send(&mut stream, &json!({"protocol":ipc::PROTOCOL})).await?;
    let q = timeout(Duration::from_secs(8), ipc::receive(&mut stream)).await??;
    if q["op"] == "attach" {
        let s = reg
            .sessions
            .lock()
            .unwrap()
            .iter()
            .find(|s| q["project"] == s.project && q["id"] == s.id)
            .cloned()
            .context("Session unavailable")?;
        return attach(s, stream).await;
    }
    let retiring = q["op"] == "retire";
    let r = reg.clone();
    let result=tokio::task::spawn_blocking(move||r.handle(&q)).await?.unwrap_or_else(|_|json!({"error":"Session operation failed. Check the CLI installation and project."}));
    let sent = ipc::send(&mut stream, &result).await;
    if retiring && reg.closing.load(Ordering::Acquire) {
        stop.notify_one()
    }
    sent
}
pub async fn run(state: &Path) -> Result<()> {
    let _guard = ipc::lock(state)?;
    let mut listener = ipc::Listener::bind(state)?;
    let reg = Arc::new(Registry::default());
    let stop = Arc::new(tokio::sync::Notify::new());
    loop {
        tokio::select! {
            _=stop.notified()=>return Ok(()),
            incoming=listener.accept()=>match incoming{
                Ok(s)=>{tokio::spawn(serve(s,reg.clone(),stop.clone()));}
                Err(_)=>tokio::time::sleep(Duration::from_millis(25)).await,
            }
        }
    }
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/api/sessions", get(list).post(change))
        .route("/api/attach", get(ws))
}
#[derive(Deserialize)]
struct Target {
    project: String,
    id: Option<String>,
}
async fn list(State(a): State<Shared>, Query(q): Query<Target>) -> Api<Json<Value>> {
    a.project(&q.project)?;
    ipc::rpc(&a.state, json!({"op":"list","project":q.project})).await
}
#[derive(Deserialize)]
struct Change {
    project: String,
    op: String,
    preset: Option<String>,
    id: Option<String>,
}
async fn change(State(a): State<Shared>, Json(q): Json<Change>) -> Api<Json<Value>> {
    let p = a.project(&q.project)?;
    if !matches!(q.op.as_str(), "create" | "end") {
        return Err(Error::bad("Unsupported operation"));
    }
    ipc::rpc(
        &a.state,
        json!({"op":q.op,"path":p.path,"project":p.id,"preset":q.preset,"id":q.id}),
    )
    .await
}
async fn ws(
    State(a): State<Shared>,
    Query(q): Query<Target>,
    h: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Api<Response> {
    a.project(&q.project)?;
    // Obtain the shell PID from the daemon, never from the browser. A missing
    // cwd hint must not prevent attachment to an otherwise usable session.
    let shell = links::shell_pid(&a.state, &q.project, q.id.as_deref().unwrap_or_default())
        .await
        .ok()
        .flatten();
    let stream = ipc::open(
        &a.state,
        &json!({"op":"attach","project":q.project,"id":q.id}),
    )
    .await
    .map_err(|_| Error::bad("Terminal unavailable"))?;
    Ok(upgrade
        .max_message_size(128 * 1024)
        .on_upgrade(move |s| bridge(s, stream, a, h, shell)))
}
async fn bridge(ws: WebSocket, stream: ipc::Stream, a: Shared, h: HeaderMap, shell: Option<u32>) {
    let (mut writer, mut reader) = ws.split();
    let (mut rx, mut tx) = tokio::io::split(stream);
    let outgoing = async {
        let mut previous_dir = None;
        while let Ok(mut v) = ipc::receive(&mut rx).await {
            // Observe live output only. A restored screen can contain lines
            // from many directories, so it must never inherit today's cwd.
            if v["reset"] == true {
                previous_dir = None;
            } else if let Some(pid) = shell
                && v["exit"].is_null()
                && v["data"].as_str().is_some_and(|data| !data.is_empty())
            {
                let cwd =
                    links::process_dir(pid).and_then(|p| p.into_os_string().into_string().ok());
                if cwd != previous_dir {
                    v["cwd"] = json!(cwd);
                    previous_dir = cwd;
                }
            }
            if writer
                .send(Message::Text(v.to_string().into()))
                .await
                .is_err()
            {
                break;
            }
        }
    };
    let incoming = async {
        while let Some(Ok(msg)) = reader.next().await {
            match msg {
                Message::Text(s) => {
                    let Ok(v) = serde_json::from_str(&s) else {
                        break;
                    };
                    if a.auth.deadline(&h).is_none() || ipc::send(&mut tx, &v).await.is_err() {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
    };
    let expiry = async {
        while a.auth.deadline(&h).is_some() {
            tokio::time::sleep(Duration::from_secs(3)).await
        }
    };
    tokio::select! {_=incoming=>{},_=outgoing=>{},_=expiry=>{}}
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn title_terminator_does_not_raise_an_alert() {
        let mut s = Screen::new();
        s.push(b"\x1b]0;Title\x07");
        assert!(!s.bell);
        s.push(b"\x1b]133;A\x07");
        assert_eq!(s.parser.callbacks().shell_state, Some("prompt"));
        s.push(b"\x1b]133;C\x07");
        assert_eq!(s.parser.callbacks().shell_state, Some("running"));
        s.push(b"\x07");
        assert!(s.bell);
    }
    #[test]
    fn screen_and_delta() {
        let mut s = Screen::new();
        s.push(b"\x1b[?1049h\x1b[31mHello");
        let packet = s.packet(None, "a");
        let mut parser = vt100::Parser::new(24, 80, 0);
        parser.process(&BASE64.decode(packet["data"].as_str().unwrap()).unwrap());
        assert!(parser.screen().alternate_screen());
        assert_eq!(parser.screen().contents(), "Hello");
        s.push(b" again");
        assert_eq!(s.packet(Some(1), "a")["data"], BASE64.encode(" again"));
        for _ in 0..2050 {
            s.push(b"x")
        }
        assert_eq!(s.packet(Some(2), "a")["gap"], true);
    }
}
