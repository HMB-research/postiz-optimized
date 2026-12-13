use axum::{
    body::Body,
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use hyper_util::{
    client::legacy::{connect::HttpConnector, Client},
    rt::TokioExecutor,
};
use std::net::SocketAddr;
use tower::ServiceExt;
use tower_http::{compression::CompressionLayer, limit::RequestBodyLimitLayer, services::ServeDir};

type Upstream = Client<HttpConnector, Body>;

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
    State(client): State<Upstream>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut req: Request,
) -> Response {
    let path = req.uri().path();
    if path.starts_with("/api/uploads/") && matches!(req.method().as_str(), "GET" | "HEAD") {
        let target = &req.uri().path_and_query().unwrap().as_str()[4..];
        return axum::response::Redirect::permanent(target).into_response();
    }
    let media = path.starts_with("/uploads/");
    if media || path.starts_with("/_next/static/") {
        let (prefix, dir) = if media {
            ("/uploads", "/uploads")
        } else {
            ("/_next/static", "/app/apps/frontend/.next/static")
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
    let raw = req.uri().path_and_query().map_or("/", |p| p.as_str());
    let (port, target) = if path.starts_with("/api/") {
        (3000, &raw[4..])
    } else {
        (4200, raw)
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
    match client.request(req).await {
        Ok(mut res) => {
            strip_hop_headers(res.headers_mut());
            res.map(Body::new)
        }
        Err(_) => StatusCode::BAD_GATEWAY.into_response(),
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
    let client = Client::builder(TokioExecutor::new()).build_http::<Body>();
    let app = Router::new()
        .fallback(route)
        .with_state(client)
        .layer(RequestBodyLimitLayer::new(2 * 1024 * 1024 * 1024))
        .layer(CompressionLayer::new());
    let listener = tokio::net::TcpListener::bind("0.0.0.0:5000").await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
}
