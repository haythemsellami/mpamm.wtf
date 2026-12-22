//! The built dashboard (`web/dist`), served for every path the API doesn't
//! own.
//!
//! Vite names what it builds into `/assets` by content, so a file there never
//! changes under its name: it is cached for a year (`immutable`, so not even a
//! reload revalidates it), by browsers and by any proxy or CDN on the way.
//! Any other path under `/assets` is a 404, never the app's page, which would
//! be cached as that script. Everything else keeps its name from build to
//! build (`index.html`, the icons, `og.png`, the tour's videos) and is
//! `no-cache`: revalidated on every use, a 304 from its `Last-Modified` while
//! it is unchanged. A path that names no file (a directory included) gets the
//! page, as one of the app's own routes.
//!
//! `bun run build` writes a Brotli 11 and a gzip 9 copy beside each text file
//! (`.br`, `.gz`), and a client that accepts one gets it as it is. A file
//! without them is compressed here at REST's quality 4, from 256 B: below
//! that, gzip's framing can outweigh the saving (`robots.txt`, 63 B, went out
//! as 93 B). Images, video and audio are compressed already and never are
//! here; compressing a video would also take its `Accept-Ranges` away.

use std::path::Path;

use axum::extract::Request;
use axum::http::{header, Extensions, HeaderMap, HeaderValue, StatusCode, Version};
use axum::middleware::{from_fn, map_response, Next};
use axum::response::Response;
use tower_http::compression::predicate::{Predicate, SizeAbove};
use tower_http::compression::{CompressionLayer, CompressionLevel};
use tower_http::services::{ServeDir, ServeFile};

use crate::rest::COMPRESS_LEVEL;

/// Files under this many bytes go out as they are.
const COMPRESS_FROM: u16 = 256;

/// The dashboard built into `dist`, for the API router's `fallback_service`.
pub fn dashboard(dist: &Path) -> axum::Router {
    // A directory is not a file: no index.html of its own, no redirect to `dir/`.
    let files =
        |dir: &Path| ServeDir::new(dir).append_index_html_on_directories(false).precompressed_br().precompressed_gzip();
    let page = ServeFile::new(dist.join("index.html")).precompressed_br().precompressed_gzip();
    let compress = CompressionLayer::new()
        .quality(CompressionLevel::Precise(COMPRESS_LEVEL))
        .compress_when(SizeAbove::new(COMPRESS_FROM).and(compressible));
    axum::Router::new()
        .nest_service("/assets", files(&dist.join("assets")))
        .route_layer(map_response(immutable))
        .fallback_service(files(dist).fallback(page))
        .layer(compress)
        .layer(from_fn(revalidated))
}

/// A hashed file found, or still fresh (304).
async fn immutable(mut res: Response) -> Response {
    if res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED {
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    }
    res
}

/// Whatever isn't immutable revalidates. Every answer for a file of a type
/// compressed here varies by `Accept-Encoding`, whatever its size. The
/// compression layer marks only what it compresses or could have, so not a
/// precompressed copy, a HEAD (no body to measure) or a 304, which has no
/// type either: its path gives it (with no extension, it is the page).
async fn revalidated(req: Request, next: Next) -> Response {
    let named = mime_guess::from_path(req.uri().path()).first_raw().unwrap_or("text/html");
    let mut res = next.run(req).await;
    let file = res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED;
    let h = res.headers_mut();
    h.entry(header::CACHE_CONTROL).or_insert(HeaderValue::from_static("no-cache"));
    let varies = h.contains_key(header::CONTENT_ENCODING) || (file && encodable(content_type(h).unwrap_or(named)));
    if varies && !h.contains_key(header::VARY) {
        h.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    res
}

/// The compression layer's predicate on type (its size comes first).
fn compressible(_: StatusCode, _: Version, h: &HeaderMap, _: &Extensions) -> bool {
    encodable(content_type(h).unwrap_or_default())
}

/// Not images (SVG is text), video or audio: they are compressed already.
fn encodable(content_type: &str) -> bool {
    let media = ["image/", "video/", "audio/"].iter().any(|m| content_type.starts_with(m));
    !media || content_type.starts_with("image/svg+xml")
}

fn content_type(h: &HeaderMap) -> Option<&str> {
    h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok())
}
