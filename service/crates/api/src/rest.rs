//! The REST routes of today's server, with their query parameters, status
//! codes, cache headers and JSON. Bodies are `application/json;
//! charset=utf-8` as Express writes them.
//!
//! The aggregations a source keeps encoded go out as they were built
//! (`encoded`): the response the ETag and compression layers would have made
//! of their JSON, with nothing serialized, hashed or compressed per request.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path, RawQuery, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use axum::routing::get;
use mpamm_registry::Registry;
use mpamm_types::{FillCursor, FillFilter, MarketState, MarketsResponse, QuoteSnapshot, Side, LEADERBOARD_WINDOW_DAYS};
use serde::Serialize;
use serde_json::json;
use tower_http::compression::predicate::{NotForContentType, Predicate, SizeAbove};
use tower_http::compression::{CompressionLayer, CompressionLevel};
use tower_http::cors::{AllowHeaders, Any, CorsLayer, Vary};

use crate::encoded::EncodedSnapshot;
use crate::gateway::{pump, Gateway};
use crate::publications::Publications;
use crate::query::{js_number, Query};
use crate::topics::STREAM_PATH;
use crate::{etag, sse, ws, ApiConfig, ApiSource};

/// Responses below this many bytes go uncompressed (Express's default).
const COMPRESS_THRESHOLD: u16 = 1024;
/// Brotli quality 4, not 11: 11 spends far more CPU per request than the
/// bytes it saves. (tower-http applies the level to gzip too.)
pub(crate) const COMPRESS_LEVEL: i32 = 4;
/// `/api/fills` answers at most this many fills.
const MAX_FILLS: f64 = 50_000.0;
/// The widest window a filtered `/api/fills` page reads, in days.
const MAX_FILTERED_DAYS: f64 = 7.0;

#[derive(Clone)]
pub(crate) struct App {
    pub(crate) source: Arc<dyn ApiSource>,
    pub(crate) gateway: Gateway,
    pub(crate) config: ApiConfig,
    publications: Arc<Publications>,
}

impl App {
    fn now(&self) -> f64 {
        (self.config.clock)()
    }
}

pub(crate) fn router(source: Arc<dyn ApiSource>, config: ApiConfig) -> axum::Router {
    let gateway = Gateway::new(source.clone(), config.clock.clone());
    tokio::spawn(pump(gateway.clone(), source.messages()));
    let hsts = config.hsts;
    let app = App { source, gateway, config, publications: Arc::default() };
    let compress = SizeAbove::new(COMPRESS_THRESHOLD)
        .and(NotForContentType::GRPC)
        .and(NotForContentType::IMAGES)
        .and(NotForContentType::SSE);
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::HEAD, Method::PUT, Method::PATCH, Method::POST, Method::DELETE])
        .allow_headers(AllowHeaders::mirror_request())
        .vary(Vary::list([]));
    axum::Router::new()
        .route("/api/health", get(health))
        .route("/api/bootstrap", get(bootstrap))
        .route("/api/markets", get(markets))
        .route("/api/venues", get(venues))
        .route("/api/quotes", get(quotes))
        .route("/api/quotes/history", get(quote_history))
        .route("/api/quotes/stats", get(quote_stats))
        .route("/api/depth", get(depth))
        .route("/api/depth/stream", get(depth_stream))
        .route("/api/fills", get(fills))
        .route("/api/leaderboard/publication", get(publication))
        .route("/api/analytics/{file}", get(analytics))
        .route("/api/leaderboard", get(leaderboard))
        .route("/api/markout-curves", get(markout_curves))
        .route("/api/gas", get(gas))
        .route("/api/volume", get(volume))
        .route(STREAM_PATH, get(ws::upgrade))
        .layer(axum::middleware::from_fn(etag::layer))
        .layer(CompressionLayer::new().quality(CompressionLevel::Precise(COMPRESS_LEVEL)).compress_when(compress))
        .layer(axum::middleware::from_fn(move |req: Request, next: Next| hsts_layer(hsts, req, next)))
        .layer(cors)
        .with_state(app)
}

/// HSTS in production only: once a browser has seen it over HTTPS it forces
/// HTTPS for a year, subdomains included. No `preload`: that is a separate,
/// hard-to-reverse opt-in.
async fn hsts_layer(enabled: bool, req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    if enabled {
        res.headers_mut()
            .insert(header::STRICT_TRANSPORT_SECURITY, HeaderValue::from_static("max-age=31536000; includeSubDomains"));
    }
    res
}

fn json_bytes(status: StatusCode, body: impl Into<Body>) -> Response {
    let mut res = Response::new(body.into());
    *res.status_mut() = status;
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    res
}

fn json_response<T: Serialize + ?Sized>(status: StatusCode, body: &T) -> Response {
    match serde_json::to_vec(body) {
        Ok(bytes) => json_bytes(status, bytes),
        Err(e) => {
            tracing::error!("response did not serialize: {e}");
            json_bytes(StatusCode::INTERNAL_SERVER_ERROR, br#"{"error":"serialization failed"}"#.to_vec())
        }
    }
}

fn ok<T: Serialize + ?Sized>(body: &T) -> Response {
    json_response(StatusCode::OK, body)
}

fn error(status: StatusCode, msg: &str) -> Response {
    json_response(status, &json!({ "error": msg }))
}

fn with_header(mut res: Response, name: header::HeaderName, value: &'static str) -> Response {
    res.headers_mut().insert(name, HeaderValue::from_static(value));
    res
}

/// The codings the compression layer sends, in its order of preference at
/// equal q.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Coding {
    Identity,
    Deflate,
    Gzip,
    Br,
}

impl Coding {
    /// What the compression layer would encode a body in for this request
    /// (tower-http's negotiation): the highest q above 0, then br over gzip
    /// over deflate over identity. A coding it doesn't send (`*` included)
    /// or a q it can't read names nothing; nothing named is identity.
    fn of(headers: &HeaderMap) -> Coding {
        headers
            .get_all(header::ACCEPT_ENCODING)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .filter_map(|part| {
                let mut fields = part.splitn(2, ';');
                let name = fields.next().unwrap_or("").trim();
                let coding = [("gzip", Coding::Gzip), ("x-gzip", Coding::Gzip), ("deflate", Coding::Deflate)]
                    .into_iter()
                    .chain([("br", Coding::Br), ("identity", Coding::Identity)])
                    .find_map(|(n, c)| name.eq_ignore_ascii_case(n).then_some(c))?;
                let q = match fields.next() {
                    Some(q) => q_value(q.trim())?,
                    None => 1000,
                };
                Some((q, coding))
            })
            .filter(|(q, _)| *q > 0)
            .max()
            .map_or(Coding::Identity, |(_, c)| c)
    }
}

/// tower-http's q-value, in thousandths: `q=` (or `Q=`), then 0 or 1,
/// optionally a point and at most three digits, at most 1.
fn q_value(s: &str) -> Option<u16> {
    let mut chars = s.strip_prefix("q=").or_else(|| s.strip_prefix("Q="))?.chars();
    let mut value = match chars.next()? {
        '0' => 0,
        '1' => 1000,
        _ => return None,
    };
    match chars.next() {
        None => return Some(value),
        Some('.') => {}
        Some(_) => return None,
    }
    let mut factor = 100;
    for c in chars {
        let digit = c.to_digit(10)? as u16;
        if factor == 0 {
            return None;
        }
        value += factor * digit;
        factor /= 10;
    }
    (value <= 1000).then_some(value)
}

/// A response the source keeps encoded, as the ETag and compression layers
/// would make it of its JSON: `304` for its tag, then brotli or gzip where
/// the compression layer would choose them (from 1 KB, with its `Vary`),
/// sent as built. Anything else is the JSON, for the compression layer to
/// treat as any body (identity, or deflate, which no snapshot holds). The
/// tag set here keeps the ETag layer from hashing the body again, and the
/// `Content-Encoding` keeps the compression layer from compressing it again.
fn encoded(snap: &EncodedSnapshot, headers: &HeaderMap) -> Response {
    let fresh = snap.etag.to_str().is_ok_and(|tag| etag::request_fresh(headers, tag));
    let mut res = if fresh {
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::NOT_MODIFIED;
        res
    } else {
        let coding =
            if snap.json.len() >= usize::from(COMPRESS_THRESHOLD) { Coding::of(headers) } else { Coding::Identity };
        let (body, encoding) = match coding {
            Coding::Br => (snap.br.clone(), Some("br")),
            Coding::Gzip => (snap.gzip.clone(), Some("gzip")),
            Coding::Deflate | Coding::Identity => (snap.json.clone(), None),
        };
        let mut res = json_bytes(StatusCode::OK, body);
        if let Some(encoding) = encoding {
            let h = res.headers_mut();
            h.insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
            h.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
        }
        res
    };
    res.headers_mut().insert(header::ETAG, snap.etag.clone());
    res
}

/// 503 with `Retry-After: 1` while persisted history is not available.
fn warming() -> Response {
    with_header(error(StatusCode::SERVICE_UNAVAILABLE, "history warming"), header::RETRY_AFTER, "1")
}

fn registered_market(q: &Query) -> Option<String> {
    q.first("market").filter(|m| Registry::get().pair_of(m).is_some()).map(str::to_string)
}

/// `?days=` as a leaderboard window (default 1), or `None` when invalid.
fn window(q: &Query) -> Option<u32> {
    let days = q.positive("days").unwrap_or(1.0);
    LEADERBOARD_WINDOW_DAYS.iter().copied().find(|w| f64::from(*w) == days)
}

async fn health(State(app): State<App>) -> Response {
    let mut body = app.source.health();
    if let Some(m) = body.as_object_mut() {
        let mut stream = serde_json::to_value(app.gateway.metrics()).expect("serializes");
        stream.as_object_mut().expect("an object").insert("protocol".into(), json!("v2"));
        m.insert("stream".into(), stream);
    }
    let status = if app.source.healthy() { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    json_response(status, &body)
}

/// The quote head without rows: what `/api/bootstrap` and
/// `/api/markets?quotes=0` carry in place of a quote frame. It carries the
/// newest frame's revision (none before the first frame): a client asks for
/// the quote history and statistics beside bootstrap and keeps only answers
/// of the revision it holds, so a head without it reads as revision 0 and
/// throws both away once a replacement has moved the service past 0.
fn quote_head(state: &MarketState, revision: Option<u64>, now: f64) -> QuoteSnapshot {
    QuoteSnapshot {
        block_hash: None,
        revision,
        proposal_ts: None,
        block: state.block,
        mon_usd: state.mon_usd,
        ts: now,
        rows: vec![],
        frame: None,
    }
}

async fn bootstrap(State(app): State<App>, RawQuery(raw): RawQuery) -> Response {
    if !app.source.ready() {
        return warming();
    }
    let q = Query::parse(raw.as_deref());
    // The Volume tab loads the series here, never from `/api/volume`.
    if q.single("volume") == Some("1") && !app.source.volume_ready() {
        return warming();
    }
    let mut state = app.source.state();
    state.notes = None;
    let quotes = quote_head(&state, app.source.quote_revision(), app.now());
    let volume = if q.single("volume") == Some("1") { app.source.volume() } else { vec![] };
    let body = MarketsResponse { state, quotes, fills: vec![], volume };
    with_header(ok(&body), header::CACHE_CONTROL, "no-store")
}

/// The whole snapshot. A caller that wants less says so: `?quotes=0`,
/// `?fills=0`, `?volume=0` and `?notes=0` each leave a part empty (`quotes=0`
/// answers the head only, and never waits for a complete frame), and
/// `?market=` and `?size=` keep only those quote rows.
async fn markets(State(app): State<App>, RawQuery(raw): RawQuery) -> Response {
    let q = Query::parse(raw.as_deref());
    let off = |key| q.single(key) == Some("0");
    let quotes = if off("quotes") {
        None
    } else {
        let Ok(mut quotes) = app.source.full_quotes().await else {
            return error(StatusCode::SERVICE_UNAVAILABLE, "quote snapshot unavailable");
        };
        let market = q.single("market").filter(|m| !m.is_empty());
        let size = q.positive("size");
        if market.is_some() || size.is_some() {
            quotes.rows.retain(|r| market.is_none_or(|m| r.market == m) && size.is_none_or(|s| r.size_usd == s));
        }
        Some(quotes)
    };
    let mut state = app.source.state();
    if off("notes") {
        state.notes = None;
    }
    let body = MarketsResponse {
        quotes: quotes.unwrap_or_else(|| quote_head(&state, app.source.quote_revision(), app.now())),
        state,
        fills: if off("fills") { vec![] } else { app.source.recent_fills() },
        volume: if off("volume") { vec![] } else { app.source.volume() },
    };
    ok(&body)
}

/// The venue registry, for external consumers (the app reads it from state).
async fn venues(State(app): State<App>) -> Response {
    ok(&app.source.venues())
}

async fn quotes(State(app): State<App>) -> Response {
    match app.source.full_quotes().await {
        Ok(quotes) => ok(&quotes),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "quote snapshot unavailable"),
    }
}

/// The last ~60 s of quote frames for one market and size: seeds the
/// Execution chart so it never fabricates flat history. The full frames by
/// default, which open tabs of an older dashboard read; `?format=compact`
/// only what the chart draws (`CompactQuoteHistory`), a few KB.
async fn quote_history(State(app): State<App>, RawQuery(raw): RawQuery) -> Response {
    let q = Query::parse(raw.as_deref());
    let market = q.single("market").unwrap_or_default();
    let size = q.positive("size");
    let Some(size) = size.filter(|_| !market.is_empty()) else {
        return error(StatusCode::BAD_REQUEST, "market and size query params required");
    };
    if q.single("format") == Some("compact") {
        return ok(&app.source.compact_quote_history(market, size));
    }
    ok(&app.source.quote_history(market, size))
}

async fn quote_stats(State(app): State<App>, RawQuery(raw): RawQuery) -> Response {
    let q = Query::parse(raw.as_deref());
    let market = registered_market(&q);
    let size = q.positive("size").filter(|s| Registry::get().sizes_usd.contains(s));
    let (Some(market), Some(size)) = (market, size) else {
        return error(StatusCode::BAD_REQUEST, "registered market and size required");
    };
    with_header(ok(&app.source.quote_stats(&market, size)), header::CACHE_CONTROL, "no-store")
}

/// A cache read only: depth is computed elsewhere, never on a request.
async fn depth(State(app): State<App>, RawQuery(raw): RawQuery) -> Response {
    let Some(market) = registered_market(&Query::parse(raw.as_deref())) else {
        return error(StatusCode::BAD_REQUEST, "market must be registered");
    };
    let Some(json) = app.source.depth(&market) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "depth warming");
    };
    with_header(json_bytes(StatusCode::OK, json.as_bytes().to_vec()), header::CACHE_CONTROL, "no-store")
}

async fn depth_stream(State(app): State<App>, RawQuery(raw): RawQuery) -> Response {
    let Some(market) = registered_market(&Query::parse(raw.as_deref())) else {
        return error(StatusCode::BAD_REQUEST, "market must be registered");
    };
    sse::response(app.source.watch_depth(&market), app.config.depth_keepalive)
}

/// `?days=N` → the last N days; `?limit=` caps the count (default 1,000,
/// at most 50,000); `?before=<ts>:<block>:<id>` pages past that position
/// (newest-first keyset, `FillCursor`). `?venue=<id>`, `?side=buy|sell` and
/// `?minUsd=<usd>` keep only the matching fills, in the same order and with
/// the same cursor.
async fn fills(State(app): State<App>, RawQuery(raw): RawQuery) -> Response {
    if !app.source.ready() {
        return warming();
    }
    let q = Query::parse(raw.as_deref());
    let limit = q.positive("limit").unwrap_or(1000.0).floor().min(MAX_FILLS) as usize;
    // As today: a repeated `before` (an array) is a bad cursor too.
    let before = match q.first("before") {
        None => None,
        Some(_) => match q.single("before").and_then(FillCursor::parse) {
            Some(c) => Some(c),
            None => return error(StatusCode::BAD_REQUEST, "bad before cursor"),
        },
    };
    let filter = match fill_filter(&q) {
        Ok(filter) => filter,
        Err(msg) => return error(StatusCode::BAD_REQUEST, msg),
    };
    // A filter can match nothing for days, and walking every match ever
    // stored ties up a read the tape and the warmer share: a filtered page
    // reads a day unless asked, a week at most.
    let days = q.positive("days");
    let days = if filter.is_empty() { days } else { Some(days.map_or(1.0, |d| d.min(MAX_FILTERED_DAYS))) };
    let since_ms = days.map(|days| app.now() - days * 86_400_000.0);
    match app.source.fills(since_ms, limit, before, filter).await {
        Ok(fills) => ok(&fills),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "fills unavailable"),
    }
}

/// `/api/fills`' filter, or the message of its 400. An absent or blank
/// parameter filters nothing and `minUsd=0` keeps every size; a repeated one
/// is refused, as a repeated `before` is: a filter that names two values
/// would answer as if it named one.
fn fill_filter(q: &Query) -> Result<FillFilter, &'static str> {
    let param = |key, bad| match q.first(key) {
        None => Ok(None),
        Some(_) => q.single(key).map(|v| Some(v.trim()).filter(|v| !v.is_empty())).ok_or(bad),
    };
    let venue = param("venue", "bad venue")?.map(str::to_string);
    let side = match param("side", "bad side")? {
        None => None,
        Some(s) if s.eq_ignore_ascii_case("buy") => Some(Side::Buy),
        Some(s) if s.eq_ignore_ascii_case("sell") => Some(Side::Sell),
        Some(_) => return Err("bad side"),
    };
    let min_usd = match param("minUsd", "bad minUsd")?.map(js_number) {
        None => None,
        Some(Some(usd)) if usd.is_finite() && usd >= 0.0 => (usd > 0.0).then_some(usd),
        Some(_) => return Err("bad minUsd"),
    };
    Ok(FillFilter { venue, side, min_usd })
}

/// The current leaderboard artifact of a window, by URL: the artifact itself
/// is immutable and cacheable anywhere, and this small manifest is what
/// changes.
async fn publication(State(app): State<App>, RawQuery(raw): RawQuery) -> Response {
    let Some(days) = window(&Query::parse(raw.as_deref())) else {
        return error(StatusCode::BAD_REQUEST, "invalid window");
    };
    if !app.source.ready() {
        return warming();
    }
    let artifact = match app.source.leaderboard_encoded(days) {
        Some(snap) => Ok(app.publications.publish_encoded(days, snap)),
        None => match app.source.leaderboard(days).await {
            Ok(result) => app.publications.publish(result).await,
            Err(e) => Err(e),
        },
    };
    match artifact {
        Ok(a) => with_header(
            ok(&json!({ "url": format!("/api/analytics/{}.json", a.revision), "generatedAt": a.generated_at })),
            header::CACHE_CONTROL,
            "public, max-age=0, s-maxage=5, must-revalidate",
        ),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "aggregation unavailable"),
    }
}

/// gzip when the client accepts it (or names no encoding at all, as
/// Express's negotiation reads a missing header).
fn accepts_gzip(headers: &HeaderMap) -> bool {
    let Some(accept) = headers.get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()) else { return true };
    let mut gzip = None;
    let mut star = None;
    for part in accept.split(',') {
        let mut fields = part.split(';');
        let coding = fields.next().unwrap_or("").trim().to_ascii_lowercase();
        let q = fields
            .filter_map(|f| f.trim().strip_prefix("q=").or_else(|| f.trim().strip_prefix("Q=")))
            .find_map(|v| v.trim().parse::<f64>().ok())
            .unwrap_or(1.0);
        match coding.as_str() {
            "gzip" | "x-gzip" => gzip = Some(q),
            "*" => star = Some(q),
            _ => {}
        }
    }
    gzip.or(star).is_some_and(|q| q > 0.0)
}

async fn analytics(State(app): State<App>, Path(file): Path<String>, headers: HeaderMap) -> Response {
    let artifact = file
        .strip_suffix(".json")
        .filter(|r| r.len() == 64 && r.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
        .and_then(|r| app.publications.get(r));
    let Some(artifact) = artifact else {
        return with_header(
            error(StatusCode::NOT_FOUND, "revision expired; refresh publication"),
            header::CACHE_CONTROL,
            "no-store",
        );
    };
    let tag = format!("W/\"{}\"", artifact.revision);
    let mut res = if headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(tag.as_str()) {
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::NOT_MODIFIED;
        res
    } else {
        // brotli where the compression layer would choose it, else as
        // Express negotiated gzip.
        let (body, encoding) = if Coding::of(&headers) == Coding::Br {
            (artifact.br.clone(), Some("br"))
        } else if accepts_gzip(&headers) {
            (artifact.gzip.clone(), Some("gzip"))
        } else {
            (artifact.json.clone(), None)
        };
        let mut res = json_bytes(StatusCode::OK, body);
        if let Some(encoding) = encoding {
            res.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
        }
        res
    };
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    h.insert(header::ETAG, HeaderValue::from_str(&tag).expect("hex is a valid header"));
    h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    res
}

async fn leaderboard(State(app): State<App>, RawQuery(raw): RawQuery, headers: HeaderMap) -> Response {
    let Some(days) = window(&Query::parse(raw.as_deref())) else {
        return error(StatusCode::BAD_REQUEST, &days_error());
    };
    if !app.source.ready() {
        return warming();
    }
    if let Some(snap) = app.source.leaderboard_encoded(days) {
        return encoded(&snap, &headers);
    }
    match app.source.leaderboard(days).await {
        Ok(result) => ok(&result),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "aggregation failed"),
    }
}

fn days_error() -> String {
    let windows: Vec<String> = LEADERBOARD_WINDOW_DAYS.iter().map(u32::to_string).collect();
    format!("days must be one of {}", windows.join(", "))
}

/// Markout curves (−5 s → +15 s) per venue/flow/route/category cell.
async fn markout_curves(State(app): State<App>, RawQuery(raw): RawQuery, headers: HeaderMap) -> Response {
    let Some(days) = window(&Query::parse(raw.as_deref())) else {
        return error(StatusCode::BAD_REQUEST, &days_error());
    };
    if !app.source.ready() {
        return warming();
    }
    let res = match app.source.markout_curves_encoded(days) {
        Some(snap) => encoded(&snap, &headers),
        None => match app.source.markout_curves(days).await {
            Ok(result) => ok(&result),
            Err(_) => return error(StatusCode::INTERNAL_SERVER_ERROR, "aggregation failed"),
        },
    };
    with_header(res, header::CACHE_CONTROL, "public, max-age=0, s-maxage=30, must-revalidate")
}

/// From memory, once the source has read it: before that an empty series
/// would stand in for the history, held by the client until it reloads.
async fn gas(State(app): State<App>) -> Response {
    if !app.source.ready() || !app.source.gas_ready() {
        return warming();
    }
    ok(&app.source.gas())
}

/// `?from=&to=` (YYYY-MM-DD, compared as strings). `?scope` is accepted and
/// ignored: both Clober scope columns ride every row. Served once read, as
/// gas is.
async fn volume(State(app): State<App>, RawQuery(raw): RawQuery) -> Response {
    if !app.source.ready() || !app.source.volume_ready() {
        return warming();
    }
    let q = Query::parse(raw.as_deref());
    let (from, to) = (q.single("from"), q.single("to"));
    let days: Vec<_> = app
        .source
        .volume()
        .into_iter()
        .filter(|d| from.is_none_or(|f| d.utc_day.as_str() >= f) && to.is_none_or(|t| d.utc_day.as_str() <= t))
        .collect();
    ok(&days)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gzip_negotiation_matches_express() {
        let h = |v: Option<&str>| {
            let mut m = HeaderMap::new();
            if let Some(v) = v {
                m.insert(header::ACCEPT_ENCODING, HeaderValue::from_str(v).unwrap());
            }
            accepts_gzip(&m)
        };
        assert!(h(None));
        assert!(h(Some("gzip, deflate, br")));
        assert!(h(Some("*")));
        assert!(!h(Some("gzip;q=0, identity")));
        assert!(!h(Some("br")));
        assert!(!h(Some("identity")));
        assert_eq!(days_error(), "days must be one of 1, 7, 30");
    }
}
