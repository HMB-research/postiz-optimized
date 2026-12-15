mod standby;

use axum::{
    body::{Body, Bytes},
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use http_body::{Body as HttpBody, Frame, SizeHint};
use hyper_util::{
    client::legacy::{connect::HttpConnector, Client},
    rt::TokioExecutor,
};
use std::{
    env,
    net::SocketAddr,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::sync::watch;
use tower::ServiceExt;
use tower_http::{
    compression::CompressionLayer,
    limit::RequestBodyLimitLayer,
    services::{ServeDir, ServeFile},
};

type Upstream = Client<HttpConnector, Body>;

#[derive(Clone)]
struct AppState {
    client: Upstream,
    supervisor: Option<Arc<standby::Supervisor>>,
    api_port: u16,
    frontend_port: u16,
    public_dir: PathBuf,
    static_dir: PathBuf,
    upload_dir: PathBuf,
}

struct GuardedBody {
    inner: Body,
    _guard: Option<standby::RequestGuard>,
}

impl HttpBody for GuardedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        Pin::new(&mut self.inner).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

const PUBLIC_ASSETS: &[&str] = &[
    "/favicon.ico",
    "/favicon.png",
    "/logo-text.svg",
    "/logo.svg",
    "/magic.svg",
    "/no-channels-colors.svg",
    "/no-channels.svg",
    "/no-picture.jpg",
    "/no-video-youtube.png",
    "/peoplemarketplace.svg",
    "/postiz-fav.png",
    "/postiz-text.svg",
    "/postiz.svg",
    "/stripe.svg",
    "/success.svg",
    "/icons/generic-oauth.svg",
    "/icons/github.svg",
    "/icons/star-circle.svg",
    "/icons/trending.svg",
    "/icons/third-party/heygen.png",
    "/icons/third-party/hubspot.png",
    "/icons/third-party/nanoclaw.png",
    "/icons/third-party/reelfarm.png",
    "/icons/platforms/bluesky.png",
    "/icons/platforms/buffer.png",
    "/icons/platforms/devto.png",
    "/icons/platforms/discord.png",
    "/icons/platforms/dribbble.png",
    "/icons/platforms/facebook.png",
    "/icons/platforms/gmb.png",
    "/icons/platforms/hashnode.png",
    "/icons/platforms/instagram-standalone.png",
    "/icons/platforms/instagram.png",
    "/icons/platforms/kick.png",
    "/icons/platforms/lemmy.png",
    "/icons/platforms/linkedin-page.png",
    "/icons/platforms/linkedin.png",
    "/icons/platforms/listmonk.png",
    "/icons/platforms/mastodon-custom.png",
    "/icons/platforms/mastodon.png",
    "/icons/platforms/medium.png",
    "/icons/platforms/mewe.png",
    "/icons/platforms/moltbook.png",
    "/icons/platforms/nostr.png",
    "/icons/platforms/pinterest.png",
    "/icons/platforms/reddit.png",
    "/icons/platforms/skool.png",
    "/icons/platforms/slack.png",
    "/icons/platforms/telegram.png",
    "/icons/platforms/threads.png",
    "/icons/platforms/tiktok-business.png",
    "/icons/platforms/tiktok.png",
    "/icons/platforms/tumblr.png",
    "/icons/platforms/twitch.png",
    "/icons/platforms/vk.png",
    "/icons/platforms/whop.png",
    "/icons/platforms/wordpress.png",
    "/icons/platforms/wrapcast.png",
    "/icons/platforms/x.png",
    "/icons/platforms/youtube-black.svg",
    "/icons/platforms/youtube-white.svg",
    "/icons/platforms/youtube.png",
    "/icons/platforms/youtube.svg",
];

fn is_public_asset(req: &Request) -> bool {
    matches!(req.method().as_str(), "GET" | "HEAD") && PUBLIC_ASSETS.contains(&req.uri().path())
}

async fn serve_public_asset(req: Request, root: &Path) -> Response {
    if !is_public_asset(&req) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(root) = tokio::fs::canonicalize(root).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(file) = tokio::fs::canonicalize(root.join(&req.uri().path()[1..])).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !file.starts_with(&root) {
        return StatusCode::NOT_FOUND.into_response();
    }
    if !tokio::fs::metadata(&file)
        .await
        .is_ok_and(|metadata| metadata.is_file())
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let mut res = ServeFile::new(file)
        .oneshot(req)
        .await
        .unwrap()
        .map(Body::new);
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        "public, max-age=0, must-revalidate".parse().unwrap(),
    );
    res.headers_mut()
        .insert("x-content-type-options", "nosniff".parse().unwrap());
    res.headers_mut().insert(
        "content-security-policy",
        "frame-ancestors 'self'".parse().unwrap(),
    );
    res.headers_mut()
        .insert("x-frame-options", "SAMEORIGIN".parse().unwrap());
    res
}

fn strip_hop_headers(headers: &mut HeaderMap) {
    for name in headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|s| s.trim().to_owned())
        .collect::<Vec<_>>()
    {
        headers.remove(name);
    }
    for key in [
        "connection",
        "proxy-connection",
        "keep-alive",
        "transfer-encoding",
        "upgrade",
        "te",
        "trailer",
        "proxy-authorization",
        "proxy-authenticate",
    ] {
        headers.remove(key);
    }
}

async fn route(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut req: Request,
) -> Response {
    if is_public_asset(&req) {
        return serve_public_asset(req, &state.public_dir).await;
    }
    let path = req.uri().path();
    if path.starts_with("/api/uploads/") && matches!(req.method().as_str(), "GET" | "HEAD") {
        let target = &req.uri().path_and_query().unwrap().as_str()[4..];
        return axum::response::Redirect::permanent(target).into_response();
    }
    let media = path.starts_with("/uploads/");
    if media || path.starts_with("/_next/static/") {
        let (prefix, dir) = if media {
            ("/uploads", state.upload_dir.as_path())
        } else {
            ("/_next/static", state.static_dir.as_path())
        };
        let suffix = &path[prefix.len()..];
        if suffix.starts_with("//") || suffix.contains('\\') {
            return StatusCode::BAD_REQUEST.into_response();
        }
        let Ok(uri) = suffix.parse() else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        *req.uri_mut() = uri;
        let mut res = ServeDir::new(dir)
            .append_index_html_on_directories(false)
            .oneshot(req)
            .await
            .unwrap()
            .map(Body::new);
        let ok = res.status().is_success();
        let h = res.headers_mut();
        h.insert("x-content-type-options", "nosniff".parse().unwrap());
        if media {
            h.insert("content-security-policy", "default-src 'none'; img-src 'self'; media-src 'self'; frame-ancestors 'none'; sandbox".parse().unwrap());
            if !matches!(
                h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()),
                Some(
                    "image/jpeg"
                        | "image/png"
                        | "image/gif"
                        | "image/webp"
                        | "image/avif"
                        | "image/bmp"
                        | "image/tiff"
                        | "video/mp4"
                )
            ) {
                h.insert(
                    header::CONTENT_TYPE,
                    "application/octet-stream".parse().unwrap(),
                );
            }
        } else if ok {
            h.insert(
                header::CACHE_CONTROL,
                "public, max-age=31536000, immutable".parse().unwrap(),
            );
        }
        return res;
    }
    let guard = if let Some(sup) = &state.supervisor {
        match sup.acquire().await {
            Ok(g) => Some(g),
            Err(()) => return StatusCode::BAD_GATEWAY.into_response(),
        }
    } else {
        None
    };
    let raw = req.uri().path_and_query().map_or("/", |p| p.as_str());
    let (port, target) = if path.starts_with("/api/") {
        (state.api_port, &raw[4..])
    } else {
        (state.frontend_port, raw)
    };
    let Ok(uri) = format!("http://127.0.0.1:{port}{target}").parse() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    *req.uri_mut() = uri;
    let h = req.headers_mut();
    strip_hop_headers(h);
    h.remove("forwarded");
    h.remove("x-forwarded-host");
    h.remove("x-forwarded-port");
    let ip = peer.ip().to_string().parse().unwrap();
    h.insert("x-real-ip", ip);
    h.insert("x-forwarded-for", peer.ip().to_string().parse().unwrap());
    h.insert("x-forwarded-proto", "http".parse().unwrap());
    match state.client.request(req).await {
        Ok(mut res) => {
            strip_hop_headers(res.headers_mut());
            res.map(|body| {
                Body::new(GuardedBody {
                    inner: Body::new(body),
                    _guard: guard,
                })
            })
        }
        Err(_) => StatusCode::BAD_GATEWAY.into_response(),
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    // A short-lived header probe avoids reading large local images into V8.
    if let Some(path) = std::env::args_os().nth(1) {
        let path = std::fs::canonicalize(path)?;
        if path.starts_with("/uploads") && path.is_file() {
            if let Ok(size) = imagesize::size(path) {
                println!("{} {}", size.width, size.height);
                return Ok(());
            }
        }
        std::process::exit(1);
    }
    // Container entrypoint mode (distroless, no shell): run DB/schema bootstrap
    // before serving and supervise Node in either standby or always-on mode.
    let container_boot = env::var("POSTIZ_GATEWAY_LISTEN").is_err()
        && env::var("POSTIZ_GATEWAY_PROXY_ONLY").is_err();
    if container_boot {
        if env::var("POSTIZ_SCHEDULER").as_deref() != Ok("dbos") {
            eprintln!("POSTIZ_SCHEDULER must be set to dbos");
            std::process::exit(1);
        }
        let status = tokio::process::Command::new("node")
            .arg("/app/lite.cjs")
            .current_dir("/app")
            .status()
            .await?;
        if !status.success() {
            eprintln!("Lite startup check failed ({status})");
            std::process::exit(status.code().unwrap_or(1));
        }
    }
    let standby_cfg = match standby::StandbyConfig::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    };
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (supervisor, sup_handle) = if let Some(cfg) = standby_cfg {
        let (sup, handle) = standby::Supervisor::start(cfg, shutdown_rx)?;
        (Some(sup), Some(handle))
    } else {
        (None, None)
    };
    let mut always_on_child = if container_boot && supervisor.is_none() {
        let mut cmd = tokio::process::Command::new("node");
        cmd.args(["--optimize-for-size", "dist/apps/backend/src/main.js"])
            .current_dir("/app/apps/backend")
            .kill_on_drop(true);
        if let Some(cache) = standby::resolve_compile_cache() {
            cmd.env("NODE_COMPILE_CACHE", cache);
        }
        Some(cmd.spawn()?)
    } else {
        None
    };
    let client = Client::builder(TokioExecutor::new())
        .pool_idle_timeout(Duration::from_secs(5))
        .build_http::<Body>();
    let state = AppState {
        client,
        supervisor,
        api_port: env::var("POSTIZ_API_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(3000),
        frontend_port: env::var("POSTIZ_FRONTEND_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(4200),
        public_dir: env::var("POSTIZ_PUBLIC_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("/app/apps/frontend/public")),
        static_dir: env::var("POSTIZ_STATIC_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("/app/apps/frontend/.next/static")),
        upload_dir: env::var("POSTIZ_UPLOAD_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("/uploads")),
    };
    let app = Router::new()
        .fallback(route)
        .with_state(state)
        .layer(RequestBodyLimitLayer::new(2 * 1024 * 1024 * 1024))
        .layer(CompressionLayer::new());
    let listen_addr =
        env::var("POSTIZ_GATEWAY_LISTEN").unwrap_or_else(|_| "0.0.0.0:5000".into());
    let listener = tokio::net::TcpListener::bind(&listen_addr).await?;
    if env::var("POSTIZ_GATEWAY_LISTEN").is_ok() {
        println!("Gateway listening on {}", listener.local_addr()?);
    }

    if let Some(mut handle) = sup_handle {
        let (stop_server_tx, mut stop_server_rx) = watch::channel(false);
        let server = std::future::IntoFuture::into_future(
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(async move {
                let _ = stop_server_rx.changed().await;
            }),
        );
        tokio::pin!(server);
        let exit_err = tokio::select! {
            res = &mut server => {
                let _ = shutdown_tx.send(true);
                let _ = handle.await;
                res.err().map(|e| e.to_string())
            }
            sup_res = &mut handle => {
                let _ = stop_server_tx.send(true);
                let _ = server.await;
                match sup_res {
                    Ok(Ok(())) => None,
                    Ok(Err(e)) => Some(e),
                    Err(e) => Some(e.to_string()),
                }
            }
            _ = shutdown_signal() => {
                let _ = stop_server_tx.send(true);
                let _ = shutdown_tx.send(true);
                let _ = server.await;
                let _ = handle.await;
                None
            }
        };
        if let Some(err) = exit_err {
            eprintln!("{err}");
            std::process::exit(1);
        }
        return Ok(());
    }

    if let Some(mut child) = always_on_child.take() {
        let (stop_server_tx, mut stop_server_rx) = watch::channel(false);
        let server = std::future::IntoFuture::into_future(
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(async move {
                let _ = stop_server_rx.changed().await;
            }),
        );
        tokio::pin!(server);
        let exit_code = tokio::select! {
            res = &mut server => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                if res.is_ok() { 0 } else { 1 }
            }
            status = child.wait() => {
                let _ = stop_server_tx.send(true);
                let _ = server.await;
                eprintln!("Backend exited ({status:?})");
                1
            }
            _ = shutdown_signal() => {
                let _ = stop_server_tx.send(true);
                let _ = server.await;
                #[cfg(unix)]
                if let Some(pid) = child.id() {
                    // Forward SIGTERM so Nest/DBOS can shut down cleanly before SIGKILL.
                    unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
                }
                if tokio::time::timeout(Duration::from_secs(25), child.wait())
                    .await
                    .is_err()
                {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                }
                0
            }
        };
        if exit_code != 0 {
            std::process::exit(exit_code);
        }
        return Ok(());
    }

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use std::{fs, path::PathBuf, time::SystemTime};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let id = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path =
                std::env::temp_dir().join(format!("postiz-public-{}-{id}", std::process::id()));
            fs::create_dir_all(path.join("icons")).unwrap();
            fs::write(path.join("logo.svg"), b"<svg></svg>").unwrap();
            fs::write(path.join("icons/github.svg"), b"<svg>github</svg>").unwrap();
            Self(path)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn request(method: &str, path: &str) -> Request {
        Request::builder()
            .method(method)
            .uri(path)
            .body(Body::empty())
            .unwrap()
    }

    #[test]
    fn only_exact_public_get_and_head_requests_are_offloaded() {
        for path in PUBLIC_ASSETS {
            assert!(is_public_asset(&request("GET", path)), "{path}");
            assert!(is_public_asset(&request("HEAD", path)), "{path}");
            for method in ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] {
                assert!(!is_public_asset(&request(method, path)), "{method} {path}");
            }
        }
        assert!(is_public_asset(&request("GET", "/logo.svg?org=workspace")));
        for path in [
            "/",
            "/auth",
            "/auth/login",
            "/auth/logout",
            "/auth/register",
            "/auth/bg-login.png",
            "/auth/avatars/ali.jpg",
            "/form/checked.svg",
            "/analytics?org=workspace",
            "/api/auth/can-register",
            "/oauth/authorize",
            "/provider/github",
            "/integrations/social/github",
            "/modal/light/all",
            "/_next/image?url=%2Flogo.svg&w=64&q=75",
            "/icons/",
            "/icons/unknown.svg",
            "/unknown.png",
            "/.env",
            "/src/proxy.ts",
            "/logo.svg/",
            "//logo.svg",
            "/icons/../logo.svg",
            "/icons/%2e%2e/logo.svg",
            "/%6cogo.svg",
            "/logo.svg%00",
            "/logo.svg%",
            "/logo.svg%zz",
            "/icons%2fgithub.svg",
            "/icons/%252e%252e/logo.svg",
            "/icons/%5c../logo.svg",
            "/LOGO.svg",
        ] {
            assert!(!is_public_asset(&request("GET", path)), "{path}");
        }
    }

    #[test]
    fn allowlist_matches_existing_middleware_exempt_assets() {
        let public = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/frontend/public");
        for asset in PUBLIC_ASSETS {
            assert!(public.join(&asset[1..]).is_file(), "{asset}");
            assert!(
                asset.starts_with("/icons/") || !asset[1..].contains('/'),
                "{asset}"
            );
        }
    }

    #[tokio::test]
    async fn public_files_support_head_ranges_and_revalidation_without_next() {
        let fixture = Fixture::new();
        let res = serve_public_asset(request("GET", "/logo.svg?version=1"), &fixture.0).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "image/svg+xml");
        assert_eq!(res.headers()["x-content-type-options"], "nosniff");
        assert_eq!(res.headers()["x-frame-options"], "SAMEORIGIN");
        assert_eq!(
            res.headers()[header::CACHE_CONTROL],
            "public, max-age=0, must-revalidate"
        );
        let modified = res.headers()[header::LAST_MODIFIED].clone();
        assert_eq!(
            to_bytes(res.into_body(), 1024).await.unwrap().as_ref(),
            b"<svg></svg>"
        );

        let head = serve_public_asset(request("HEAD", "/logo.svg"), &fixture.0).await;
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(head.headers()[header::CONTENT_LENGTH], "11");
        assert!(to_bytes(head.into_body(), 1024).await.unwrap().is_empty());

        let mut req = request("GET", "/icons/github.svg");
        req.headers_mut()
            .insert(header::RANGE, "bytes=0-4".parse().unwrap());
        let range = serve_public_asset(req, &fixture.0).await;
        assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            to_bytes(range.into_body(), 1024).await.unwrap().as_ref(),
            b"<svg>"
        );

        let mut req = request("GET", "/logo.svg");
        req.headers_mut()
            .insert(header::IF_MODIFIED_SINCE, modified);
        let cached = serve_public_asset(req, &fixture.0).await;
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            cached.headers()[header::CACHE_CONTROL],
            "public, max-age=0, must-revalidate"
        );

        for path in [
            "/favicon.ico",
            "/icons/unknown.svg",
            "/icons/../logo.svg",
            "/%6cogo.svg",
        ] {
            assert_eq!(
                serve_public_asset(request("GET", path), &fixture.0)
                    .await
                    .status(),
                StatusCode::NOT_FOUND
            );
        }
        assert_eq!(
            serve_public_asset(request("POST", "/logo.svg"), &fixture.0)
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        fs::create_dir(fixture.0.join("favicon.ico")).unwrap();
        fs::write(fixture.0.join("favicon.ico/index.html"), b"private").unwrap();
        assert_eq!(
            serve_public_asset(request("GET", "/favicon.ico"), &fixture.0)
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn public_files_cannot_follow_symlinks_outside_the_public_root() {
        let fixture = Fixture::new();
        let outside = Fixture::new();
        std::os::unix::fs::symlink(outside.0.join("logo.svg"), fixture.0.join("favicon.ico"))
            .unwrap();
        assert_eq!(
            serve_public_asset(request("GET", "/favicon.ico"), &fixture.0)
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }
}
