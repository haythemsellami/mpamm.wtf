//! The built dashboard's files: Vite's hashed bundles cached for a year and
//! everything else revalidated; the build's Brotli and gzip copies sent as
//! they are, never compressed again; a text file without them compressed
//! here, media and tiny files never; and the API's routes untouched beside it.

mod common;

use std::io::{Read, Write};
use std::path::PathBuf;

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderName, Method, Request, StatusCode};
use bytes::Bytes;
use http_body_util::BodyExt;
use mpamm_api::testing::FakeSource;
use tower::ServiceExt;

const IMMUTABLE: &str = "public, max-age=31536000, immutable";
const BUNDLE: &str = "/assets/index-Bw5kq2Zx.js";
/// The same bundle, with no `.br` or `.gz` beside it.
const BARE: &str = "/assets/bare-Q2m9xT7d.js";
const PAGE: &str = r#"<!doctype html><html><head><script type="module" src="/assets/index-Bw5kq2Zx.js"></script></head><body><div id="root"></div></body></html>"#;
/// web/public's, 63 B: neither copy is smaller, so the build writes none.
const ROBOTS: &str = "User-agent: *\nAllow: /\n\nSitemap: https://mpamm.wtf/sitemap.xml\n";
/// An image that is text, over the compression threshold.
const ICON: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0b0b10"/><path d="M6 22 L11 10 L16 18 L21 8 L26 22" fill="none" stroke="#8b5cf6" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="11" cy="10" r="1.6" fill="#8b5cf6"/><circle cx="21" cy="8" r="1.6" fill="#8b5cf6"/></svg>"##;

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: Bytes,
}

impl Reply {
    fn header(&self, name: HeaderName) -> Option<&str> {
        self.headers.get(name).map(|v| v.to_str().unwrap())
    }

    /// The `Vary`, which is never sent twice.
    fn vary(&self) -> Option<&str> {
        assert!(self.headers.get_all(header::VARY).iter().count() <= 1, "{:?}", self.headers);
        self.header(header::VARY)
    }
}

async fn send(app: &axum::Router, method: Method, uri: &str, headers: &[(HeaderName, &str)]) -> Reply {
    let mut req = Request::builder().method(method).uri(uri);
    for (k, v) in headers {
        req = req.header(k, *v);
    }
    let res = app.clone().oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
    let (parts, body) = res.into_parts();
    Reply { status: parts.status, headers: parts.headers, body: body.collect().await.unwrap().to_bytes() }
}

async fn get(app: &axum::Router, uri: &str, accept_encoding: &str) -> Reply {
    send(app, Method::GET, uri, &[(header::ACCEPT_ENCODING, accept_encoding)]).await
}

/// A GET as it would go again once `first` is in the cache.
async fn revalidate(app: &axum::Router, uri: &str, first: &Reply) -> Reply {
    let since = first.header(header::LAST_MODIFIED).unwrap();
    send(app, Method::GET, uri, &[(header::ACCEPT_ENCODING, "br"), (header::IF_MODIFIED_SINCE, since)]).await
}

/// A stand-in for Vite's bundle, varied enough that Brotli 11 beats quality 4.
fn bundle() -> Vec<u8> {
    let mut x = 0x9E37_79B9_7F4A_7C15_u64;
    let mut js = String::new();
    for i in 0..3000 {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        js += &format!("export const f{i}=(a,b)=>a*{}+b/{};\n", x % 9973, (x >> 32) % 89 + 1);
    }
    js.into_bytes()
}

fn brotli11(raw: &[u8]) -> Vec<u8> {
    let mut w = brotli::CompressorWriter::new(Vec::new(), 4096, 11, 22);
    w.write_all(raw).unwrap();
    w.into_inner()
}

fn gzip9(raw: &[u8]) -> Vec<u8> {
    let mut w = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    w.write_all(raw).unwrap();
    w.finish().unwrap()
}

fn unbrotli(body: &[u8]) -> Vec<u8> {
    let mut raw = Vec::new();
    brotli::Decompressor::new(body, 4096).read_to_end(&mut raw).unwrap();
    raw
}

fn gunzip(body: &[u8]) -> Vec<u8> {
    let mut raw = Vec::new();
    flate2::read::GzDecoder::new(body).read_to_end(&mut raw).unwrap();
    raw
}

/// A dist as `bun run build` writes it: the page and the bundle with their
/// `.br` and `.gz` copies, the bundle again without them, and root files
/// that keep their names from build to build. The image and the video are
/// well over the compression threshold, so only their type keeps them as
/// they are.
fn dist(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("mpamm-dashboard-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::create_dir_all(dir.join("tour")).unwrap();
    let write = |path: &str, bytes: &[u8]| std::fs::write(dir.join(path.trim_start_matches('/')), bytes).unwrap();
    for (path, raw) in [("/index.html", PAGE.as_bytes().to_vec()), (BUNDLE, bundle())] {
        write(path, &raw);
        write(&format!("{path}.br"), &brotli11(&raw));
        write(&format!("{path}.gz"), &gzip9(&raw));
    }
    write(BARE, &bundle());
    write("/favicon.svg", ICON.as_bytes());
    write("/robots.txt", ROBOTS.as_bytes());
    write("/og.png", &[&b"\x89PNG\r\n\x1a\n"[..], &[7; 4096]].concat());
    write("/tour/clip.webm", &[&b"\x1a\x45\xdf\xa3"[..], &[7; 4096]].concat());
    dir
}

#[tokio::test]
async fn hashed_assets_are_immutable_and_everything_else_revalidates() {
    let dir = dist("cache");
    let app = mpamm_api::dashboard(&dir);

    let js = get(&app, BUNDLE, "br").await;
    assert_eq!(js.status, StatusCode::OK);
    assert_eq!(js.header(header::CACHE_CONTROL), Some(IMMUTABLE));
    let fresh = revalidate(&app, BUNDLE, &js).await;
    assert_eq!(fresh.status, StatusCode::NOT_MODIFIED);
    assert_eq!(fresh.header(header::CACHE_CONTROL), Some(IMMUTABLE), "a 304 renews the year");
    assert_eq!(fresh.vary(), Some("accept-encoding"), "as its 200");

    let paths = ["/", "/index.html", "/volume", "/tour", "/tour/", "/favicon.svg", "/og.png", "/robots.txt"];
    for path in paths.into_iter().chain(["/tour/clip.webm"]) {
        let r = get(&app, path, "br").await;
        assert_eq!(r.status, StatusCode::OK, "{path}");
        assert_eq!(r.header(header::CACHE_CONTROL), Some("no-cache"), "{path}");
        assert!(r.header(header::LAST_MODIFIED).is_some(), "{path} revalidates by its Last-Modified");
    }
    // The app's own routes get the page, and so does a directory, without a
    // redirect to `dir/`.
    for path in ["/volume", "/tour", "/tour/"] {
        assert_eq!(unbrotli(&get(&app, path, "br").await.body), PAGE.as_bytes(), "{path}");
    }
    let page = get(&app, "/", "br").await;
    let fresh = revalidate(&app, "/", &page).await;
    assert_eq!(fresh.status, StatusCode::NOT_MODIFIED);
    assert_eq!(fresh.header(header::CACHE_CONTROL), Some("no-cache"));
    assert_eq!(fresh.vary(), Some("accept-encoding"), "as its 200");

    // A path under /assets that names no file is not the page: HTML cached
    // for a year under a script's name would break that script until it
    // expired. An error varies by nothing.
    for path in ["/assets/index-Gone0000.js", "/assets", "/assets/"] {
        let r = get(&app, path, "br").await;
        assert_eq!(r.status, StatusCode::NOT_FOUND, "{path}");
        assert_eq!(r.header(header::CACHE_CONTROL), Some("no-cache"), "{path}");
        assert_eq!(r.vary(), None, "{path}");
        assert!(r.body.is_empty(), "{path}");
    }
    let r = send(&app, Method::POST, BUNDLE, &[(header::ACCEPT_ENCODING, "br")]).await;
    assert_eq!(
        (r.status, r.header(header::CACHE_CONTROL), r.vary()),
        (StatusCode::METHOD_NOT_ALLOWED, Some("no-cache"), None)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn the_builds_brotli_and_gzip_copies_go_out_as_they_are() {
    let dir = dist("copies");
    let app = mpamm_api::dashboard(&dir);
    let raw = bundle();
    let br = std::fs::read(dir.join("assets/index-Bw5kq2Zx.js.br")).unwrap();
    let gz = std::fs::read(dir.join("assets/index-Bw5kq2Zx.js.gz")).unwrap();

    // What Chrome sends: the Brotli copy, byte for byte, not compressed again.
    let r = get(&app, BUNDLE, "gzip, deflate, br, zstd").await;
    assert_eq!(r.header(header::CONTENT_ENCODING), Some("br"));
    assert_eq!(r.body, br);
    assert_eq!(r.header(header::CONTENT_LENGTH), Some(br.len().to_string().as_str()));
    assert_eq!(r.header(header::CONTENT_TYPE), Some("text/javascript"));
    assert_eq!(r.vary(), Some("accept-encoding"));
    assert_eq!(unbrotli(&r.body), raw);

    // A client that takes gzip, Brotli refused or not.
    for accept in ["gzip", "br;q=0, gzip"] {
        let r = get(&app, BUNDLE, accept).await;
        assert_eq!(r.header(header::CONTENT_ENCODING), Some("gzip"), "{accept}");
        assert_eq!(r.body, gz, "{accept}");
        assert_eq!(r.header(header::CONTENT_LENGTH), Some(gz.len().to_string().as_str()), "{accept}");
        assert_eq!(r.vary(), Some("accept-encoding"), "{accept}");
    }

    // A client that accepts neither (Brotli refused, or only zstd, which
    // isn't served), or says nothing, gets the file itself.
    let plain = [
        get(&app, BUNDLE, "identity").await,
        get(&app, BUNDLE, "br;q=0").await,
        get(&app, BUNDLE, "zstd").await,
        send(&app, Method::GET, BUNDLE, &[]).await,
    ];
    for r in plain {
        assert_eq!(r.header(header::CONTENT_ENCODING), None);
        assert_eq!(r.body, raw);
        assert_eq!(r.header(header::CONTENT_LENGTH), Some(raw.len().to_string().as_str()));
        assert_eq!(r.vary(), Some("accept-encoding"));
    }

    // HEAD answers with the headers GET would, and no body.
    for (accept, encoding, len) in
        [("br", Some("br"), br.len()), ("gzip", Some("gzip"), gz.len()), ("identity", None, raw.len())]
    {
        let r = send(&app, Method::HEAD, BUNDLE, &[(header::ACCEPT_ENCODING, accept)]).await;
        assert_eq!(r.status, StatusCode::OK, "{accept}");
        assert!(r.body.is_empty(), "{accept}");
        assert_eq!(r.header(header::CONTENT_ENCODING), encoding, "{accept}");
        assert_eq!(r.header(header::CONTENT_LENGTH), Some(len.to_string().as_str()), "{accept}");
        assert_eq!(r.vary(), Some("accept-encoding"), "{accept}");
        assert_eq!(r.header(header::CACHE_CONTROL), Some(IMMUTABLE), "{accept}");
    }

    // The page's copy answers `/` and the app's routes alike.
    let page = std::fs::read(dir.join("index.html.br")).unwrap();
    for path in ["/", "/index.html", "/volume"] {
        let r = get(&app, path, "br").await;
        assert_eq!(r.body, page, "{path}");
        assert_eq!(r.header(header::CONTENT_ENCODING), Some("br"), "{path}");
        assert_eq!(r.header(header::CONTENT_TYPE), Some("text/html"), "{path}");
        assert_eq!(r.vary(), Some("accept-encoding"), "{path}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_file_without_copies_is_compressed_here_at_quality_4() {
    let dir = dist("bare");
    let app = mpamm_api::dashboard(&dir);
    let raw = bundle();
    let copy = std::fs::read(dir.join("assets/index-Bw5kq2Zx.js.br")).unwrap();

    let r = get(&app, BARE, "br").await;
    assert_eq!(r.header(header::CONTENT_ENCODING), Some("br"));
    assert_eq!(r.header(header::CONTENT_LENGTH), None, "the raw file's length would be wrong");
    assert_eq!(r.vary(), Some("accept-encoding"));
    assert_eq!(r.header(header::CACHE_CONTROL), Some(IMMUTABLE));
    assert_eq!(unbrotli(&r.body), raw);
    assert!(
        copy.len() < r.body.len(),
        "the build's Brotli 11 copy ({} B) is smaller than quality 4 here ({} B)",
        copy.len(),
        r.body.len()
    );

    let r = get(&app, BARE, "gzip").await;
    assert_eq!(r.header(header::CONTENT_ENCODING), Some("gzip"));
    assert_eq!(gunzip(&r.body), raw);

    let r = get(&app, BARE, "identity").await;
    assert_eq!(r.header(header::CONTENT_ENCODING), None);
    assert_eq!(r.body, raw);

    // An SVG is text, compressed like the bundle.
    let r = get(&app, "/favicon.svg", "br").await;
    assert_eq!(r.header(header::CONTENT_ENCODING), Some("br"));
    assert_eq!(unbrotli(&r.body), ICON.as_bytes());
    assert_eq!(r.vary(), Some("accept-encoding"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn media_and_tiny_files_go_out_as_they_are() {
    let dir = dist("media");
    let app = mpamm_api::dashboard(&dir);

    // Images and video are compressed already, and a compressed body would
    // lose its byte ranges, which a player seeks with. Their answers, 304s
    // included, vary by nothing.
    for (path, kind) in [("/tour/clip.webm", "video/webm"), ("/og.png", "image/png")] {
        let len = std::fs::metadata(dir.join(&path[1..])).unwrap().len().to_string();
        let r = get(&app, path, "gzip, deflate, br, zstd").await;
        assert_eq!(r.status, StatusCode::OK, "{path}");
        assert_eq!(r.header(header::CONTENT_TYPE), Some(kind), "{path}");
        assert_eq!(r.header(header::CONTENT_ENCODING), None, "{path}");
        assert_eq!(r.header(header::ACCEPT_RANGES), Some("bytes"), "{path}");
        assert_eq!(r.header(header::CONTENT_LENGTH), Some(len.as_str()), "{path}");
        assert_eq!(r.vary(), None, "{path}");
        let fresh = revalidate(&app, path, &r).await;
        assert_eq!(fresh.status, StatusCode::NOT_MODIFIED, "{path}");
        assert_eq!(fresh.vary(), None, "{path}");
    }

    // Below 256 B a compressed body saves little or grows: gzip made 93 B of
    // these 63.
    for accept in ["gzip", "br"] {
        let r = get(&app, "/robots.txt", accept).await;
        assert_eq!(r.header(header::CONTENT_ENCODING), None, "{accept}");
        assert_eq!(r.body, ROBOTS.as_bytes(), "{accept}");
        assert_eq!(r.header(header::CONTENT_LENGTH), Some("63"), "{accept}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn the_apis_routes_answer_as_they_do_without_the_dashboard() {
    let dir = dist("api");
    let s = common::server(FakeSource::new(common::busy_state()));
    let app = s.router.clone().fallback_service(mpamm_api::dashboard(&dir));
    for (path, accept) in [
        ("/api/markets", "gzip, deflate, br, zstd"),
        ("/api/markets", "identity"),
        ("/api/gas", "br"),
        ("/stream", "br"),
    ] {
        let alone = get(&s.router, path, accept).await;
        let beside = get(&app, path, accept).await;
        assert_eq!(
            (beside.status, &beside.headers, &beside.body),
            (alone.status, &alone.headers, &alone.body),
            "{path} {accept}"
        );
    }
    // Compressed once, by the API.
    let r = get(&app, "/api/markets", "br").await;
    assert_eq!(r.header(header::CONTENT_ENCODING), Some("br"));
    assert_eq!(r.vary(), Some("accept-encoding"));
    assert_ne!(r.header(header::CACHE_CONTROL), Some("no-cache"));
    serde_json::from_slice::<serde_json::Value>(&unbrotli(&r.body)).unwrap();
    // The dashboard answers the rest, its copies not compressed again either.
    assert_eq!(get(&app, "/volume", "identity").await.body, PAGE.as_bytes());
    assert_eq!(get(&app, BUNDLE, "br").await.body, std::fs::read(dir.join("assets/index-Bw5kq2Zx.js.br")).unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}
