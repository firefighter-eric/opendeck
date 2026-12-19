use crate::*;
use axum::{extract::Request, http::HeaderMap, middleware::Next};
use serde::Deserialize;
use std::{fs, sync::Mutex};
const SESSION: u64 = 12 * 60 * 60;
const PAIR: u64 = 180;

pub struct Auth {
    origin: Option<String>,
    scope: String,
    dir: PathBuf,
    rate: Mutex<(u64, u32)>,
}
fn digest(input: &str) -> String {
    blake3::hash(input.as_bytes()).to_hex().to_string()
}
fn valid(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn cookie<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .filter_map(|s| s.trim().split_once('='))
        .find(|x| x.0 == name)
        .map(|x| x.1)
}
fn fresh(p: &Path, ttl: u64) -> bool {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|d| d.as_secs() < ttl)
}

impl Auth {
    pub fn new(
        state: &Path,
        origin: Option<String>,
        projects: &[files::Project],
        objects: &data::Objects,
    ) -> Result<Self> {
        if let Some(s) = &origin {
            let url = url::Url::parse(s)?;
            ensure!(
                url.scheme() == "https" && url.origin().ascii_serialization() == *s,
                "--origin must be an exact HTTPS origin, no path or trailing slash"
            );
        }
        let scope = digest(&format!(
            "{:?}:{:?}:{:?}",
            origin,
            projects.iter().map(|p| &p.id).collect::<Vec<_>>(),
            objects
        ));
        let dir = private_dir(&state.join("auth"))?;
        for entry in fs::read_dir(&dir)?.flatten() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            let ttl = if s.starts_with("session-") {
                SESSION
            } else if s.starts_with("pair-") || s.starts_with("ok-") {
                PAIR
            } else {
                continue;
            };
            if !fresh(&entry.path(), ttl) {
                let _ = fs::remove_file(entry.path());
            }
        }
        Ok(Self {
            origin,
            scope,
            dir,
            rate: Mutex::new((0, 0)),
        })
    }
    fn name(&self) -> String {
        format!("od_{}", &self.scope[..16])
    }
    pub fn history_path(&self) -> PathBuf {
        self.dir.join(format!("workspaces-{}.json", self.scope))
    }
    fn file(&self, h: &HeaderMap) -> Option<PathBuf> {
        let token = cookie(h, &self.name())?;
        if !valid(token, 32) {
            return None;
        }
        Some(self.dir.join(format!(
            "session-{}",
            digest(&format!("{}{token}", self.scope))
        )))
    }
    pub fn deadline(&self, h: &HeaderMap) -> Option<u64> {
        let p = self.file(h)?;
        let expires = fs::metadata(p)
            .ok()?
            .modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_secs()
            + SESSION;
        (expires > now()).then_some(expires)
    }
    fn trusted(&self, h: &HeaderMap, require_origin: bool) -> bool {
        let Some(host) = h.get(header::HOST).and_then(|v| v.to_str().ok()) else {
            return false;
        };
        let expected = if let Some(public) = &self.origin {
            if public.strip_prefix("https://") != Some(host) {
                return false;
            }
            public.to_owned()
        } else {
            let Ok(a) = host.parse::<axum::http::uri::Authority>() else {
                return false;
            };
            if host.contains('@') || !matches!(a.host(), "127.0.0.1" | "localhost" | "[::1]") {
                return false;
            }
            format!("http://{host}")
        };
        match h.get(header::ORIGIN) {
            Some(o) => o == expected.as_str(),
            None => !require_origin,
        }
    }
    fn set(&self, val: &str, ttl: u64) -> String {
        format!(
            "{}={}; HttpOnly; SameSite=Strict; Path=/; Max-Age={}{}",
            self.name(),
            val,
            ttl,
            if self.origin.is_some() {
                "; Secure"
            } else {
                ""
            }
        )
    }
}

pub async fn gate(State(app): State<Shared>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let api = path.starts_with("/api/");
    // Top-level navigation from an external launcher can be cross-site.
    // Only the static application shell is public. Protect every data route.
    if api
        && req
            .headers()
            .get("sec-fetch-site")
            .is_some_and(|s| s != "same-origin" && s != "none")
        || !app.auth.trusted(
            req.headers(),
            req.method() != "GET" && req.method() != "HEAD"
                || req.headers().contains_key(header::UPGRADE)
                || path == "/api/attach",
        )
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if api && path != "/api/pair" && app.auth.deadline(req.headers()).is_none() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut out = next.run(req).await;
    let h = out.headers_mut();
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    h.insert("x-content-type-options", "nosniff".parse().unwrap());
    h.insert("referrer-policy", "no-referrer".parse().unwrap());
    h.insert(
        "cross-origin-resource-policy",
        "same-origin".parse().unwrap(),
    );
    h.entry("content-security-policy").or_insert(if api {
        "sandbox; default-src 'none'; frame-ancestors 'self'"
    }else{
        "default-src 'self'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    }.parse().unwrap());
    out
}

#[derive(Deserialize)]
pub struct Pair {
    nonce: String,
    code: Option<String>,
}
pub async fn pair(State(app): State<Shared>, Json(req): Json<Pair>) -> Api<Response> {
    let a = &app.auth;
    if !valid(&req.nonce, 32) {
        return Err(Error::bad("Invalid login request"));
    }
    let key = digest(&format!("{}{}", a.scope, req.nonce));
    if let Some(c) = req.code {
        if !valid(&c, 10) {
            return Err(Error::bad("Invalid code"));
        }
        let ok = a.dir.join(format!("ok-{c}"));
        if fresh(&ok, PAIR)
            && fs::read_to_string(&ok).ok().as_deref() == Some(&key)
            && fs::remove_file(&ok).is_ok()
        {
            let token = id();
            fs::write(
                a.dir.join(format!(
                    "session-{}",
                    digest(&format!("{}{token}", a.scope))
                )),
                b"",
            )?;
            return Ok((
                [(header::SET_COOKIE, a.set(&token, SESSION))],
                Json(json!({"ready":true})),
            )
                .into_response());
        }
        if !fresh(&a.dir.join(format!("pair-{c}")), PAIR) {
            return Err(Error::bad("Code expired. Request a new one."));
        }
        return Ok(Json(json!({"ready":false})).into_response());
    }
    let mut rate = a.rate.lock().unwrap();
    if now() > rate.0 + 60 {
        *rate = (now(), 0)
    }
    if rate.1 >= 20 {
        return Err(Error(
            StatusCode::TOO_MANY_REQUESTS,
            "Try again in one minute".into(),
        ));
    }
    rate.1 += 1;
    let code = id()[..10].to_string();
    fs::write(a.dir.join(format!("pair-{code}")), key)?;
    Ok(Json(json!({"code":code,"ttl":PAIR})).into_response())
}
pub fn approve(state: &Path, code: &str) -> Result<()> {
    ensure!(valid(code, 10), "Invalid code");
    let dir = state.join("auth");
    let src = dir.join(format!("pair-{code}"));
    ensure!(
        fresh(&src, PAIR),
        "No pending request or code expired. Check --state-dir."
    );
    fs::rename(src, dir.join(format!("ok-{code}")))?;
    println!("Approved browser request");
    Ok(())
}
pub async fn logout(State(app): State<Shared>, h: HeaderMap) -> Response {
    if let Some(file) = app.auth.file(&h) {
        let _ = fs::remove_file(file);
    }
    (
        [(header::SET_COOKIE, app.auth.set("", 0))],
        StatusCode::NO_CONTENT,
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checks_origin_and_host() {
        let d = tempfile::tempdir().unwrap();
        let a = Auth::new(d.path(), None, &[], &Default::default()).unwrap();
        let mut h = HeaderMap::new();
        h.insert(header::HOST, "localhost:7777".parse().unwrap());
        assert!(a.trusted(&h, false));
        assert!(!a.trusted(&h, true));
        h.insert(header::ORIGIN, "http://localhost:7777".parse().unwrap());
        assert!(a.trusted(&h, true));
        h.insert(header::ORIGIN, "http://localhost:9090".parse().unwrap());
        assert!(!a.trusted(&h, true));
        h.insert(header::HOST, "host.example".parse().unwrap());
        assert!(!a.trusted(&h, false));
    }
}
