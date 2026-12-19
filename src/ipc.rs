//! Private, versioned IPC. One RPC per connection, except long-lived attachments.
use crate::*;
use anyhow::{Context, bail};
use std::{
    fs::File,
    process::{Command, Stdio},
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::time::{sleep, timeout};

pub const PROTOCOL: u32 = 1;
pub trait Duplex: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Duplex for T {}
pub type Stream = Box<dyn Duplex>;

pub async fn send(out: &mut (impl AsyncWrite + Unpin), value: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(bytes.len() <= 4 * 1024 * 1024, "Frame too large");
    out.write_u32(bytes.len() as u32).await?;
    out.write_all(&bytes).await?;
    Ok(())
}
pub async fn receive(input: &mut (impl AsyncRead + Unpin)) -> Result<Value> {
    let n = input.read_u32().await? as usize;
    ensure!(n <= 4 * 1024 * 1024, "Frame too large");
    let mut buf = vec![0; n];
    input.read_exact(&mut buf).await?;
    Ok(serde_json::from_slice(&buf)?)
}

#[cfg(unix)]
mod platform {
    use super::*;
    use tokio::net::{UnixListener, UnixStream};
    pub struct Listener(UnixListener);
    fn checked(s: UnixStream) -> Result<Stream> {
        ensure!(
            s.peer_cred()?.uid() == unsafe { libc::geteuid() },
            "Wrong IPC peer"
        );
        Ok(Box::new(s))
    }
    impl Listener {
        pub fn bind(dir: &Path) -> Result<Self> {
            let p = dir.join("deck.sock");
            // Only the process that holds daemon.lock may remove stale sockets.
            if let Ok(meta) = p.symlink_metadata() {
                use std::os::unix::fs::FileTypeExt;
                ensure!(meta.file_type().is_socket(), "Invalid socket path");
                std::fs::remove_file(&p)?;
            }
            Ok(Self(UnixListener::bind(p)?))
        }
        pub async fn accept(&mut self) -> Result<Stream> {
            checked(self.0.accept().await?.0)
        }
    }
    pub async fn connect(dir: &Path) -> Result<Stream> {
        checked(UnixStream::connect(dir.join("deck.sock")).await?)
    }
    pub fn detach(c: &mut Command) {
        use std::os::unix::process::CommandExt;
        // setsid is async-signal-safe. Keep the daemon outside the launcher's terminal group.
        unsafe {
            c.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions};
    fn name(d: &Path) -> String {
        format!(
            r"\\.\pipe\opendeck-{}",
            blake3::hash(d.as_os_str().as_encoded_bytes())
        )
    }
    fn pipe(n: &str, first: bool) -> Result<NamedPipeServer> {
        use windows_sys::Win32::{
            Foundation::LocalFree,
            Security::{
                Authorization::{
                    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
                },
                SECURITY_ATTRIBUTES,
            },
        };
        let mut desc = std::ptr::null_mut();
        let sddl: Vec<u16> = "D:P(A;;GA;;;OW)\0".encode_utf16().collect();
        // The pipe's protected ACL grants access only to its owner.
        unsafe {
            ensure!(
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut desc,
                    std::ptr::null_mut()
                ) != 0,
                "Cannot secure pipe"
            );
            let mut attr = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: desc,
                bInheritHandle: 0,
            };
            let result = ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(
                    n,
                    (&mut attr as *mut SECURITY_ATTRIBUTES).cast(),
                );
            LocalFree(desc);
            Ok(result?)
        }
    }
    pub struct Listener(String, NamedPipeServer);
    impl Listener {
        pub fn bind(dir: &Path) -> Result<Self> {
            let n = name(dir);
            let s = pipe(&n, true)?;
            Ok(Self(n, s))
        }
        pub async fn accept(&mut self) -> Result<Stream> {
            self.1.connect().await?;
            let s = std::mem::replace(&mut self.1, pipe(&self.0, false)?);
            Ok(Box::new(s))
        }
    }
    pub async fn connect(d: &Path) -> Result<Stream> {
        for _ in 0..20 {
            match ClientOptions::new().open(name(d)) {
                Ok(s) => return Ok(Box::new(s)),
                Err(e) if e.raw_os_error() == Some(231) => sleep(Duration::from_millis(15)).await,
                Err(e) => return Err(e.into()),
            }
        }
        bail!("Session daemon busy")
    }
    pub fn detach(c: &mut Command) {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS};
        c.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
}
pub use platform::Listener;

fn lock_file(dir: &Path, file: &str) -> Result<File> {
    Ok(File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .read(true)
        .open(dir.join(file))?)
}
pub fn lock(dir: &Path) -> Result<File> {
    let f = lock_file(dir, "daemon.lock")?;
    f.try_lock().context("Daemon lock is busy")?;
    Ok(f)
}
async fn handshake(dir: &Path) -> Result<Stream> {
    let mut stream = platform::connect(dir).await?;
    let hello = timeout(Duration::from_secs(3), receive(&mut stream)).await??;
    ensure!(
        hello["protocol"] == PROTOCOL,
        "Incompatible session daemon. Keep it running and use the previous Web version until idle."
    );
    Ok(stream)
}
pub async fn ensure_daemon(dir: &Path) -> Result<()> {
    let lock = lock_file(dir, "start.lock")?;
    let _guard = tokio::task::spawn_blocking(move || -> Result<File> {
        lock.lock()?;
        Ok(lock)
    })
    .await??;
    if let Err(err) = handshake(dir).await {
        match err.downcast_ref::<std::io::Error>().map(|e| e.kind()) {
            Some(std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused) => {}
            _ => return Err(err),
        }
        let mut cmd = Command::new(std::env::current_exe()?);
        cmd.arg("--state-dir")
            .arg(dir)
            .arg("agentd")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        platform::detach(&mut cmd);
        let mut child = cmd.spawn()?;
        for _ in 0..150 {
            if let Some(status) = child.try_wait()? {
                bail!(
                    "Session daemon exited ({status}). Check state directory and IPC path length."
                )
            }
            sleep(Duration::from_millis(30)).await;
            if handshake(dir).await.is_ok() {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(());
            }
        }
        bail!("Session daemon not ready. Existing terminals were left intact.")
    }
    Ok(())
}
pub async fn open(dir: &Path, request: &Value) -> Result<Stream> {
    let mut s = handshake(dir).await?;
    send(&mut s, request).await?;
    Ok(s)
}
async fn call(dir: &Path, request: Value) -> Result<Value> {
    let mut s = open(dir, &request).await?;
    timeout(Duration::from_secs(10), receive(&mut s)).await?
}
pub async fn rpc(dir: &Path, request: Value) -> Api<Json<Value>> {
    let v = call(dir, request).await.map_err(|_| {
        Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Cannot reach the session daemon".into(),
        )
    })?;
    if let Some(m) = v["error"].as_str() {
        return Err(Error::bad(m));
    }
    Ok(Json(v))
}
pub async fn management(dir: &Path, retire: bool) -> Result<()> {
    let v = call(dir, json!({"op":if retire{"retire"}else{"status"}})).await?;
    if let Some(err) = v["error"].as_str() {
        bail!("{err}")
    }
    println!("{v}");
    Ok(())
}
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[tokio::test]
    async fn incompatible_version_preserves_listener() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().to_owned();
        let mut listener = Listener::bind(&dir).unwrap();
        let peer = tokio::spawn(async move {
            for version in [PROTOCOL + 1, PROTOCOL] {
                let mut stream = listener.accept().await.unwrap();
                send(&mut stream, &json!({"protocol":version}))
                    .await
                    .unwrap();
            }
        });
        assert!(
            ensure_daemon(&dir)
                .await
                .unwrap_err()
                .to_string()
                .contains("Incompatible")
        );
        handshake(&dir).await.unwrap();
        peer.await.unwrap();
    }
}
