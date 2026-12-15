use std::{
    env, fs, io,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    process::{Child, Command},
    sync::{watch, Notify},
};

#[derive(Clone, Debug)]
pub struct StandbyConfig {
    pub idle_duration: Duration,
    pub timer_idle_duration: Duration,
    pub wake_lead_ms: u64,
    pub command: String,
    pub args: Vec<String>,
    pub workdir: Option<PathBuf>,
    pub compile_cache: Option<PathBuf>,
}

pub fn resolve_compile_cache() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("NODE_COMPILE_CACHE") {
        let trimmed = explicit.trim();
        return (!trimmed.is_empty()).then(|| PathBuf::from(trimmed));
    }
    let build_id = fs::read_to_string("/app/apps/frontend/.next/BUILD_ID")
        .ok()
        .map(|s| {
            s.trim()
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "default".into());
    let config_base = Path::new("/config/compile-cache");
    if Path::new("/config").is_dir() && fs::create_dir_all(config_base).is_ok() {
        let target = config_base.join(&build_id);
        if fs::create_dir_all(&target).is_ok() {
            // Remove stale compile caches from earlier image builds.
            if let Ok(entries) = fs::read_dir(config_base) {
                for entry in entries.flatten() {
                    if entry.file_name().to_string_lossy() != build_id {
                        let _ = fs::remove_dir_all(entry.path());
                    }
                }
            }
            return Some(target);
        }
    }
    let fallback = env::temp_dir().join("postiz-compile-cache");
    let _ = fs::create_dir_all(&fallback);
    Some(fallback)
}

impl StandbyConfig {
    pub fn from_env() -> Result<Option<Self>, String> {
        let raw = match env::var("POSTIZ_IDLE_SECONDS") {
            Ok(v) if !v.trim().is_empty() => v.trim().to_owned(),
            _ => return Ok(None),
        };
        let seconds: u64 = raw
            .parse()
            .map_err(|_| format!("Invalid POSTIZ_IDLE_SECONDS: {raw}"))?;
        if seconds == 0 {
            return Ok(None);
        }
        if seconds > 86_400 {
            return Err("POSTIZ_IDLE_SECONDS must be between 0 and 86400".into());
        }
        let timer_seconds: u64 = match env::var("POSTIZ_TIMER_IDLE_SECONDS") {
            Ok(v) if !v.trim().is_empty() => {
                let n: u64 = v
                    .trim()
                    .parse()
                    .map_err(|_| format!("Invalid POSTIZ_TIMER_IDLE_SECONDS: {v}"))?;
                if !(1..=86_400).contains(&n) {
                    return Err(
                        "POSTIZ_TIMER_IDLE_SECONDS must be between 1 and 86400".into(),
                    );
                }
                n.min(seconds)
            }
            _ => 15u64.min(seconds),
        };
        let lead_secs: u64 = match env::var("POSTIZ_WAKE_LEAD_SECONDS") {
            Ok(v) if !v.trim().is_empty() => {
                let n: u64 = v
                    .trim()
                    .parse()
                    .map_err(|_| format!("Invalid POSTIZ_WAKE_LEAD_SECONDS: {v}"))?;
                if !(1..=300).contains(&n) {
                    return Err("POSTIZ_WAKE_LEAD_SECONDS must be between 1 and 300".into());
                }
                n
            }
            _ => 20,
        };
        let (command, args, workdir, compile_cache) =
            if let Ok(script) = env::var("POSTIZ_BACKEND_TEST_SCRIPT") {
                (
                    env::var("POSTIZ_BACKEND_BIN").unwrap_or_else(|_| "node".into()),
                    vec![script],
                    None,
                    None,
                )
            } else {
                (
                    "node".into(),
                    vec![
                        "--optimize-for-size".into(),
                        "dist/apps/backend/src/main.js".into(),
                    ],
                    Some(PathBuf::from("/app/apps/backend")),
                    resolve_compile_cache(),
                )
            };
        Ok(Some(Self {
            idle_duration: Duration::from_secs(seconds),
            timer_idle_duration: Duration::from_secs(timer_seconds),
            wake_lead_ms: lead_secs * 1000,
            command,
            args,
            workdir,
            compile_cache,
        }))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Asleep { next_wake_epoch_ms: Option<u64> },
    Starting,
    Running,
    Stopping,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WakeReason {
    Http,
    Timer,
}

struct Inner {
    mode: Mode,
    in_flight: usize,
    last_activity: Instant,
    wake_requested: bool,
    wake_reason: WakeReason,
}

pub struct Supervisor {
    inner: Mutex<Inner>,
    state_tx: watch::Sender<Mode>,
    wake_notify: Notify,
}

pub struct RequestGuard {
    supervisor: Arc<Supervisor>,
}

impl Drop for RequestGuard {
    fn drop(&mut self) {
        let mut guard = self.supervisor.inner.lock().unwrap();
        guard.in_flight = guard.in_flight.saturating_sub(1);
        guard.last_activity = Instant::now();
    }
}

impl Supervisor {
    pub fn start(
        config: StandbyConfig,
        shutdown_rx: watch::Receiver<bool>,
    ) -> io::Result<(Arc<Self>, tokio::task::JoinHandle<Result<(), String>>)> {
        let dir = create_private_dir()?;
        let socket_path = dir.join("ctrl.sock");
        let (state_tx, _) = watch::channel(Mode::Starting);
        let sup = Arc::new(Self {
            inner: Mutex::new(Inner {
                mode: Mode::Starting,
                in_flight: 0,
                last_activity: Instant::now(),
                wake_requested: false,
                wake_reason: WakeReason::Http,
            }),
            state_tx,
            wake_notify: Notify::new(),
        });
        let handle = tokio::spawn(run_loop(
            Arc::clone(&sup),
            config,
            dir,
            socket_path,
            shutdown_rx,
        ));
        Ok((sup, handle))
    }

    pub async fn acquire(self: &Arc<Self>) -> Result<RequestGuard, ()> {
        let mut rx = self.state_tx.subscribe();
        loop {
            let mode = {
                let mut guard = self.inner.lock().unwrap();
                guard.wake_reason = WakeReason::Http;
                match guard.mode {
                    Mode::Running => {
                        guard.in_flight += 1;
                        guard.last_activity = Instant::now();
                        return Ok(RequestGuard {
                            supervisor: Arc::clone(self),
                        });
                    }
                    Mode::Asleep { .. } => {
                        guard.wake_requested = true;
                        self.wake_notify.notify_one();
                        guard.mode
                    }
                    Mode::Stopping => {
                        guard.wake_requested = true;
                        self.wake_notify.notify_one();
                        guard.mode
                    }
                    Mode::Starting => guard.mode,
                    Mode::Failed => return Err(()),
                }
            };
            if mode == Mode::Failed {
                return Err(());
            }
            if rx.changed().await.is_err() {
                return Err(());
            }
        }
    }

    fn set_mode(&self, mode: Mode) {
        {
            let mut guard = self.inner.lock().unwrap();
            guard.mode = mode;
            if mode == Mode::Running {
                guard.last_activity = Instant::now();
                guard.wake_requested = false;
            }
        }
        let _ = self.state_tx.send(mode);
    }
}

fn create_private_dir() -> io::Result<PathBuf> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = env::temp_dir().join(format!("postiz-lite-ctrl-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir)?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    Ok(dir)
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn spawn_and_wait_ready(
    config: &StandbyConfig,
    socket_path: &Path,
) -> Result<Child, String> {
    let _ = fs::remove_file(socket_path);
    let mut cmd = Command::new(&config.command);
    cmd.args(&config.args)
        .env("POSTIZ_LITE_CONTROL_SOCKET", socket_path)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    if let Some(dir) = &config.workdir {
        cmd.current_dir(dir);
    }
    if let Some(cache) = &config.compile_cache {
        cmd.env("NODE_COMPILE_CACHE", cache);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn backend: {e}"))?;

    let deadline = Instant::now() + Duration::from_secs(45);
    while Instant::now() < deadline {
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("Failed waiting for backend: {e}"))?
        {
            return Err(format!("Backend exited before ready ({status})"));
        }
        if UnixStream::connect(socket_path).await.is_ok() {
            return Ok(child);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let _ = child.kill().await;
    Err("Timed out waiting for backend control socket".into())
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct IdleResponse {
    pub(crate) idle: bool,
    pub(crate) next_wake_epoch_ms: Option<u64>,
}

pub(crate) fn parse_idle_json(body: &str) -> Option<IdleResponse> {
    let idle = if body.contains("\"idle\":true") || body.contains("\"idle\": true") {
        true
    } else if body.contains("\"idle\":false") || body.contains("\"idle\": false") {
        false
    } else {
        return None;
    };
    let next_wake_epoch_ms = body.find("\"nextWakeEpochMs\"").and_then(|idx| {
        let rest = body[idx + "\"nextWakeEpochMs\"".len()..].trim_start();
        let rest = rest.strip_prefix(':')?.trim_start();
        if rest.starts_with("null") {
            return None;
        }
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        digits.parse::<u64>().ok()
    });
    Some(IdleResponse {
        idle,
        next_wake_epoch_ms,
    })
}

async fn query_idle(socket_path: &Path, lead_ms: u64) -> Option<IdleResponse> {
    let fut = async {
        let mut stream = UnixStream::connect(socket_path).await.ok()?;
        let req = format!(
            "GET /idle?lead={lead_ms} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.ok()?;
        let mut buf = Vec::with_capacity(256);
        stream.read_to_end(&mut buf).await.ok()?;
        let text = String::from_utf8(buf).ok()?;
        let (head, body) = text.split_once("\r\n\r\n")?;
        if !head.starts_with("HTTP/1.1 200") && !head.starts_with("HTTP/1.0 200") {
            return None;
        }
        parse_idle_json(body)
    };
    tokio::time::timeout(Duration::from_secs(5), fut)
        .await
        .ok()
        .flatten()
}

async fn request_shutdown(socket_path: &Path, child: &mut Child) {
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        if let Ok(mut stream) = UnixStream::connect(socket_path).await {
            let _ = stream
                .write_all(
                    b"POST /shutdown HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            let mut drain = [0u8; 64];
            let _ = stream.read(&mut drain).await;
        }
    })
    .await;
    if tokio::time::timeout(Duration::from_secs(30), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    let _ = fs::remove_file(socket_path);
}

async fn run_loop(
    sup: Arc<Supervisor>,
    config: StandbyConfig,
    dir: PathBuf,
    socket_path: PathBuf,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<(), String> {
    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = Cleanup(dir);
    let check_interval = (config.timer_idle_duration.min(config.idle_duration) / 2)
        .clamp(Duration::from_millis(250), Duration::from_secs(2));

    loop {
        if *shutdown_rx.borrow() {
            return Ok(());
        }
        sup.set_mode(Mode::Starting);
        let mut child = match spawn_and_wait_ready(&config, &socket_path).await {
            Ok(child) => child,
            Err(err) => {
                sup.set_mode(Mode::Failed);
                return Err(err);
            }
        };
        sup.set_mode(Mode::Running);

        // Running phase: wait for idle, unexpected exit, or container shutdown.
        let next_wake_epoch_ms = loop {
            tokio::select! {
                status = child.wait() => {
                    let msg = match status {
                        Ok(s) => format!("Backend exited unexpectedly ({s})"),
                        Err(e) => format!("Backend wait failed: {e}"),
                    };
                    sup.set_mode(Mode::Failed);
                    return Err(msg);
                }
                _ = shutdown_rx.changed() => {
                    sup.set_mode(Mode::Stopping);
                    request_shutdown(&socket_path, &mut child).await;
                    return Ok(());
                }
                _ = tokio::time::sleep(check_interval) => {
                    let maybe_idle = {
                        let guard = sup.inner.lock().unwrap();
                        let required = match guard.wake_reason {
                            WakeReason::Http => config.idle_duration,
                            WakeReason::Timer => config.timer_idle_duration,
                        };
                        guard.in_flight == 0
                            && !guard.wake_requested
                            && guard.last_activity.elapsed() >= required
                    };
                    if !maybe_idle {
                        continue;
                    }
                    let Some(resp) = query_idle(&socket_path, config.wake_lead_ms).await else {
                        continue;
                    };
                    if !resp.idle {
                        continue;
                    }
                    let should_stop = {
                        let mut guard = sup.inner.lock().unwrap();
                        let required = match guard.wake_reason {
                            WakeReason::Http => config.idle_duration,
                            WakeReason::Timer => config.timer_idle_duration,
                        };
                        if guard.mode == Mode::Running
                            && guard.in_flight == 0
                            && !guard.wake_requested
                            && guard.last_activity.elapsed() >= required
                        {
                            guard.mode = Mode::Stopping;
                            true
                        } else {
                            false
                        }
                    };
                    if should_stop {
                        let _ = sup.state_tx.send(Mode::Stopping);
                        request_shutdown(&socket_path, &mut child).await;
                        break resp.next_wake_epoch_ms;
                    }
                }
            }
        };

        // Asleep phase: wake on HTTP request, next DBOS deadline, or shutdown.
        sup.set_mode(Mode::Asleep { next_wake_epoch_ms });
        println!(
            "Lite standby asleep (next_wake_epoch_ms={:?})",
            next_wake_epoch_ms
        );
        loop {
            if *shutdown_rx.borrow() {
                return Ok(());
            }
            let wake_now = {
                let mut guard = sup.inner.lock().unwrap();
                if guard.wake_requested {
                    guard.wake_requested = false;
                    guard.wake_reason = WakeReason::Http;
                    true
                } else {
                    false
                }
            };
            if wake_now {
                break;
            }
            let wait_for = match next_wake_epoch_ms {
                Some(ts) => {
                    let wake_at = ts.saturating_sub(config.wake_lead_ms);
                    let now = now_epoch_ms();
                    if now >= wake_at {
                        sup.inner.lock().unwrap().wake_reason = WakeReason::Timer;
                        break;
                    }
                    Duration::from_millis((wake_at - now).min(60_000))
                }
                None => Duration::from_secs(3600),
            };
            tokio::select! {
                _ = sup.wake_notify.notified() => {}
                _ = tokio::time::sleep(wait_for) => {}
                _ = shutdown_rx.changed() => {
                    return Ok(());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_idle_status_json() {
        assert_eq!(
            parse_idle_json(r#"{"idle":true,"nextWakeEpochMs":1797321504820}"#),
            Some(IdleResponse {
                idle: true,
                next_wake_epoch_ms: Some(1797321504820),
            })
        );
        assert_eq!(
            parse_idle_json(r#"{"idle": true, "nextWakeEpochMs": null}"#),
            Some(IdleResponse {
                idle: true,
                next_wake_epoch_ms: None,
            })
        );
        assert_eq!(
            parse_idle_json(r#"{"idle":false,"nextWakeEpochMs":null}"#),
            Some(IdleResponse {
                idle: false,
                next_wake_epoch_ms: None,
            })
        );
        assert_eq!(parse_idle_json("not json"), None);
    }
}
