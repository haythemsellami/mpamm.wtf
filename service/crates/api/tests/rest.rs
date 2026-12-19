//! Every REST route against FakeSource: status, headers and JSON, pinned to
//! what the TypeScript service this one replaced answered. The dashboard
//! reads these shapes, so a change to one is deliberate.

mod common;

use std::io::Read;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use common::*;
use mpamm_api::testing::{empty_curves, empty_leaderboard, sample_state, FakeSource};
use mpamm_api::EncodedSnapshot;
use mpamm_types::{
    CurveFlow, CurveRoute, DailyVolume, Fill, FillCategory, FillFilter, GasDay, GasResponse, LeaderboardResponse,
    MarkoutCurveCell, MarkoutCurvesResponse, QuoteStatsResponse, QuoteStatsRow, Side, TailStatus, VenueDaily,
    VenueGasDaily,
};
use serde_json::{json, Value};

const JSON: &str = "application/json; charset=utf-8";

fn day(utc_day: &str, partial: bool) -> DailyVolume {
    DailyVolume {
        utc_day: utc_day.into(),
        by_venue: [("poe".to_string(), VenueDaily { usd: 10.0, swaps: 2 })].into(),
        partial,
    }
}

// ── /api/health ────────────────────────────────────────────────────────────

#[tokio::test]
async fn health_reports_the_tail_and_the_newest_fill_beside_it() {
    let tail = TailStatus { block: 121_585_293, lag_blocks: 1_021_587, lag_ms: 306_476_100.0, held: true };
    let s = server(FakeSource::new(sample_state()));
    s.source.with(|d| {
        d.tail = Some(tail.clone());
        // the tape is not ordered by time: the newest is found, not assumed last
        d.fills = vec![fill("a", 1_794_481_000_000.0), fill("b", 1_794_481_517_000.0), fill("c", 1_794_480_000_000.0)];
    });
    let (status, body) = get_json(&s.router, "/api/health").await;
    assert_eq!(status, 200);
    assert_eq!(
        body["tail"],
        json!({ "block": 121_585_293, "lagBlocks": 1_021_587, "lagMs": 306_476_100.0, "held": true, "lastFillTs": 1_794_481_517_000.0 })
    );
    assert_eq!(body["ok"], true, "a held tail is reported, never failed: this is the deploy healthcheck");
}

#[tokio::test]
async fn health_answers_503_while_the_source_needs_a_human() {
    let s = server(FakeSource::new(sample_state()));
    s.source.with(|d| d.unhealthy = true);
    let (status, body) = get_json(&s.router, "/api/health").await;
    assert_eq!(status, 503, "a deploy's health gate fails on it");
    assert_eq!(body["source"], "sim", "the body still says why");
    s.source.with(|d| d.unhealthy = false);
    assert_eq!(get_json(&s.router, "/api/health").await.0, 200);
}

#[tokio::test]
async fn health_omits_the_newest_fill_and_the_tail_when_there_is_none() {
    let s = server(FakeSource::new(sample_state()));
    let (_, body) = get_json(&s.router, "/api/health").await;
    assert!(body.get("tail").is_none(), "no tail field for a source without one (sim)");
    assert!(body.get("quoteFrame").is_none(), "no quoteFrame before the first frame");
    assert!(body.get("realtime").is_none());
    assert_eq!(body["source"], "sim");
    s.source.with(|d| d.tail = Some(TailStatus { block: 100, lag_blocks: 5, lag_ms: 1500.0, held: false }));
    let (_, body) = get_json(&s.router, "/api/health").await;
    assert_eq!(body["tail"], json!({ "block": 100, "lagBlocks": 5, "lagMs": 1500.0, "held": false }));
}

#[tokio::test]
async fn health_serves_the_quote_pace_and_the_stream_counters() {
    let s = server(FakeSource::new(busy_state()));
    s.source
        .with(|d| d.quotes = QuoteSnapshot { block: 12_344, frame: Some(frame_telemetry()), ..quotes(12_344, vec![]) });
    let (_, body) = get_json(&s.router, "/api/health").await;
    assert_eq!(body["realtime"], serde_json::to_value(realtime()).unwrap());
    let mut want = serde_json::to_value(frame_telemetry()).unwrap();
    want.as_object_mut().unwrap().insert("block".into(), json!(12_344));
    assert_eq!(body["quoteFrame"], want);
    assert_eq!(
        body["stream"],
        json!({ "protocol": "v2", "connections": 0, "topics": 0, "encodes": 0, "rawBytes": 0, "encodedBytes": 0,
                "sentBytes": 0, "coalesced": 0, "slowClients": 0 })
    );
}

use mpamm_types::{QuoteRow, QuoteSnapshot};

// ── /api/bootstrap, /api/markets, /api/venues, /api/quotes ────────────────

#[tokio::test]
async fn bootstrap_waits_for_history_then_serves_state_without_notes() {
    let s = server(FakeSource::new(busy_state()));
    s.source.with(|d| {
        d.ready = false;
        d.volume = vec![day("2026-11-26", false), day("2026-11-27", true)];
    });
    let r = get(&s.router, "/api/bootstrap", &[]).await;
    assert_eq!(r.status, 503);
    assert_eq!(r.header("retry-after"), Some("1"));
    assert_eq!(r.json(), json!({ "error": "history warming" }));

    s.source.with(|d| d.ready = true);
    let r = get(&s.router, "/api/bootstrap", &[]).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.header("cache-control"), Some("no-store"));
    assert_eq!(r.header("content-type"), Some(JSON));
    let body = r.json();
    assert!(body["state"].get("notes").is_none(), "the notes buffer is not part of the bootstrap");
    assert_eq!(body["state"]["realtime"], serde_json::to_value(realtime()).unwrap());
    assert_eq!(body["state"]["venues"].as_array().unwrap().len(), 4);
    assert_eq!(body["quotes"], json!({ "block": 12_345, "monUsd": 0.024, "ts": NOW as f64, "rows": [] }));
    assert_eq!((body["fills"].clone(), body["volume"].clone()), (json!([]), json!([])));

    let (_, body) = get_json(&s.router, "/api/bootstrap?volume=1").await;
    assert_eq!(body["volume"].as_array().unwrap().len(), 2);
    let (_, body) = get_json(&s.router, "/api/bootstrap?volume=true").await;
    assert_eq!(body["volume"], json!([]));
}

/// A page asks for the quote history and statistics beside bootstrap and
/// keeps only those of the revision the head names, so the head carries the
/// newest frame's, 0 included. Still no rows, and no complete frame waited for.
#[tokio::test]
async fn the_quote_head_carries_the_newest_frames_revision() {
    let s = server(FakeSource::new(busy_state()));
    for revision in [1, 0] {
        s.source.with(|d| {
            d.quotes =
                QuoteSnapshot { revision: Some(revision), ..quotes(12_344, vec![row("poe", "MON/USDC", 1000.0)]) };
            d.full_quotes_unavailable = true;
        });
        let head = json!({ "revision": revision, "block": 12_345, "monUsd": 0.024, "ts": NOW as f64, "rows": [] });
        for path in ["/api/bootstrap", "/api/markets?quotes=0"] {
            let (status, body) = get_json(&s.router, path).await;
            assert_eq!((status.as_u16(), &body["quotes"]), (200, &head), "{path}");
        }
    }
}

#[tokio::test]
async fn markets_serves_the_full_snapshot_notes_and_frame_included() {
    let s = server(FakeSource::new(busy_state()));
    s.source.with(|d| {
        d.quotes =
            QuoteSnapshot { frame: Some(frame_telemetry()), ..quotes(12_345, vec![row("poe", "MON/USDC", 1000.0)]) };
        d.fills = vec![fill("a", 1.0)];
        d.volume = vec![day("2026-11-27", true)];
    });
    let (status, body) = get_json(&s.router, "/api/markets").await;
    assert_eq!(status, 200);
    assert_eq!(body["state"]["notes"].as_array().unwrap().len(), 60, "REST keeps the maintainer notes");
    assert!(body["quotes"].get("frame").is_some(), "REST keeps the frame telemetry");
    assert_eq!(body["quotes"]["rows"][0]["venueId"], "poe");
    assert_eq!(body["fills"][0]["id"], "a");
    assert_eq!(body["volume"][0]["utcDay"], "2026-11-27");

    s.source.with(|d| d.full_quotes_unavailable = true);
    for path in ["/api/markets", "/api/quotes"] {
        let (status, body) = get_json(&s.router, path).await;
        assert_eq!(
            (status, body),
            (axum::http::StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "quote snapshot unavailable" }))
        );
    }
}

/// A caller that wants part of the snapshot says so; bare, or with any
/// other value, it is the whole snapshot as before.
#[tokio::test]
async fn markets_leaves_out_the_parts_a_caller_turns_off() {
    let s = server(FakeSource::new(busy_state()));
    s.source.with(|d| {
        let rows =
            vec![row("poe", "MON/USDC", 1000.0), row("poe", "MON/USDC", 100.0), row("clober", "BTC/USDC", 1000.0)];
        d.quotes = QuoteSnapshot { frame: Some(frame_telemetry()), ..quotes(12_345, rows) };
        d.fills = vec![fill("a", 1.0)];
        d.volume = vec![day("2026-11-27", true)];
    });
    let (_, bare) = get_json(&s.router, "/api/markets").await;
    assert_eq!(bare["quotes"]["rows"].as_array().unwrap().len(), 3);
    for q in ["volume=1", "fills=false", "quotes=no", "notes=0&notes=0", "market=", "size=0", "size=junk"] {
        assert_eq!(get_json(&s.router, &format!("/api/markets?{q}")).await.1, bare, "{q}");
    }
    let without = |edit: &dyn Fn(&mut Value)| {
        let mut v = bare.clone();
        edit(&mut v);
        v
    };
    let (status, body) = get_json(&s.router, "/api/markets?volume=0").await;
    assert_eq!((status.as_u16(), body), (200, without(&|v| v["volume"] = json!([]))));
    let (_, body) = get_json(&s.router, "/api/markets?fills=0").await;
    assert_eq!(body, without(&|v| v["fills"] = json!([])));
    let (_, body) = get_json(&s.router, "/api/markets?notes=0").await;
    assert_eq!(body, without(&|v| _ = v["state"].as_object_mut().unwrap().remove("notes")));

    // The rows of one market and size, the frame telemetry still on.
    let selected = |b: &Value| -> Vec<(String, f64)> {
        b["quotes"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["market"].to_string(), r["sizeUsd"].as_f64().unwrap()))
            .collect()
    };
    let (_, body) = get_json(&s.router, "/api/markets?market=MON%2FUSDC&size=1000").await;
    assert_eq!(selected(&body), [("\"MON/USDC\"".into(), 1000.0)]);
    assert_eq!(body["quotes"]["frame"], bare["quotes"]["frame"]);
    assert_eq!((&body["fills"], &body["volume"], &body["state"]), (&bare["fills"], &bare["volume"], &bare["state"]));
    let (_, body) = get_json(&s.router, "/api/markets?market=MON%2FUSDC").await;
    assert_eq!(selected(&body), [("\"MON/USDC\"".into(), 1000.0), ("\"MON/USDC\"".into(), 100.0)]);
    let (_, body) = get_json(&s.router, "/api/markets?size=1000").await;
    assert_eq!(selected(&body), [("\"MON/USDC\"".into(), 1000.0), ("\"BTC/USDC\"".into(), 1000.0)]);
    let (_, body) = get_json(&s.router, "/api/markets?market=ETH%2FUSDC").await;
    assert_eq!(body["quotes"]["rows"], json!([]), "a market nobody quoted has no rows");

    // Without quotes: the head only, so no complete frame is waited for.
    s.source.with(|d| d.full_quotes_unavailable = true);
    assert_eq!(get_json(&s.router, "/api/markets").await.0, 503);
    let (status, body) = get_json(&s.router, "/api/markets?quotes=0&market=MON%2FUSDC").await;
    assert_eq!(status, 200);
    assert_eq!(body["quotes"], json!({ "block": 12_345, "monUsd": 0.024, "ts": NOW as f64, "rows": [] }));
    assert_eq!((&body["fills"], &body["volume"], &body["state"]), (&bare["fills"], &bare["volume"], &bare["state"]));
    let (_, body) = get_json(&s.router, "/api/markets?quotes=0&fills=0&volume=0&notes=0").await;
    assert_eq!((&body["fills"], &body["volume"]), (&json!([]), &json!([])));
    assert!(body["state"].get("notes").is_none());
    assert_eq!(body["state"]["venues"], bare["state"]["venues"]);
}

#[tokio::test]
async fn venues_and_quotes() {
    let s = server(FakeSource::new(sample_state()));
    let (status, body) = get_json(&s.router, "/api/venues").await;
    assert_eq!(status, 200);
    assert_eq!(
        body[3],
        json!({ "id": "bybit", "name": "Bybit", "color": { "light": "#111111", "dark": "#eeeeee" }, "kind": "cex", "role": "reference", "taker": true })
    );
    s.source.with(|d| d.quotes = QuoteSnapshot { frame: Some(frame_telemetry()), ..quotes(7, vec![]) });
    let (status, body) = get_json(&s.router, "/api/quotes").await;
    assert_eq!(status, 200);
    assert_eq!(body["block"], 7);
    assert_eq!(body["frame"]["durationMs"], 18.0);
}

#[tokio::test]
async fn quote_history_needs_a_market_and_a_size() {
    let s = server(FakeSource::new(sample_state()));
    s.source.with(|d| {
        d.history =
            vec![quotes(1, vec![row("poe", "MON/USDC", 1000.0), row("poe", "BTC/USDC", 1000.0)]), quotes(2, vec![])];
    });
    for q in [
        "",
        "?market=MON%2FUSDC",
        "?size=1000",
        "?market=&size=1000",
        "?market=MON%2FUSDC&size=0",
        "?market=a&market=b&size=1000",
    ] {
        let (status, body) = get_json(&s.router, &format!("/api/quotes/history{q}")).await;
        assert_eq!(status, 400, "{q}");
        assert_eq!(body, json!({ "error": "market and size query params required" }));
    }
    let (status, body) = get_json(&s.router, "/api/quotes/history?market=MON%2FUSDC&size=1000").await;
    assert_eq!(status, 200);
    assert_eq!(body.as_array().unwrap().iter().map(|q| q["block"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 2]);
    assert_eq!(body[0]["rows"].as_array().unwrap().len(), 1);
}

/// A MON/USDC $1,000 row quoted `bid` and `ask` bps (None: unquoted) against
/// `mid`.
fn quoted(venue: &str, mid: f64, bid: Option<f64>, ask: Option<f64>) -> QuoteRow {
    let px = |bps: Option<f64>| bps.map_or(0.0, |bps| mid * (1.0 + bps / 1e4));
    QuoteRow {
        bid_bps: bid.unwrap_or(0.0),
        ask_bps: ask.unwrap_or(0.0),
        bid_px: px(bid),
        ask_px: px(ask),
        ..row(venue, "MON/USDC", 1000.0)
    }
}

#[tokio::test]
async fn compact_quote_history_carries_what_the_chart_draws() {
    // A power of two: the rows quoted against it recover it exactly.
    const MID: f64 = 0.015625;
    let s = server(FakeSource::new(sample_state()));
    s.source.with(|d| {
        d.history = vec![
            QuoteSnapshot {
                revision: Some(3),
                ts: 1000.5,
                ..quotes(
                    10,
                    vec![
                        quoted("poe", MID, Some(-23.3078), Some(6.1521)),
                        // one-sided, its ask exactly at the mid
                        quoted("hanji", MID, None, Some(0.0)),
                        // the same reference, two ulps away through its bps
                        quoted("bybit", f64::from_bits(MID.to_bits() + 2), Some(-1.5), Some(1.5)),
                        quoted("crystal", MID * 1.005, Some(-10.0), Some(10.0)),
                    ],
                )
            },
            QuoteSnapshot { ts: 1400.0, ..quotes(11, vec![]) },
            QuoteSnapshot {
                revision: Some(4),
                ts: 1800.0,
                ..quotes(12, vec![quoted("poe", MID, Some(-20.0), Some(5.0))])
            },
        ];
    });
    let (status, body) = get_json(&s.router, "/api/quotes/history?market=MON%2FUSDC&size=1000&format=compact").await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({ "frames": [
            { "block": 10, "ts": 1000.5, "revision": 3, "mid": MID, "rows": [
                ["poe", -233_078, 61_521], ["hanji", null, 0], ["bybit", -15_000, 15_000],
                ["crystal", 399_500, 600_500, 500_000],
            ] },
            { "block": 11, "ts": 1400.0, "mid": null, "rows": [] },
            { "block": 12, "ts": 1800.0, "revision": 4, "mid": MID, "rows": [["poe", -200_000, 50_000]] },
        ] })
    );
    // Any other format, or one asked twice, is the full frames.
    for format in ["", "&format=", "&format=full", "&format=COMPACT", "&format=compact&format=compact"] {
        let (status, body) =
            get_json(&s.router, &format!("/api/quotes/history?market=MON%2FUSDC&size=1000{format}")).await;
        assert_eq!(status, 200);
        let blocks: Vec<_> = body.as_array().expect(format).iter().map(|q| q["block"].clone()).collect();
        assert_eq!((blocks, body[0]["rows"][0]["bidPx"].is_number()), (vec![json!(10), json!(11), json!(12)], true));
    }
}

/// Brotli bytes the recorded Execution tab's minute of quote history may cost
/// compact: 2.9 KB, measured 2026-12-19, where the same 199 frames in full are
/// 34 KB before the telemetry the service keeps on each. The ceiling is ~12 KB,
/// what a fresh connection's first congestion window carries in one round
/// trip; the rest of it is room for more venues and busier minutes.
const COMPACT_HISTORY_BUDGET: usize = 4_000;

/// The recorded Execution tab's quote frames (`fixtures/execution-tab.json.gz`:
/// the shadow run with all 11 venues, MON/USDC at $1,000) served as a quote
/// history, compact: within its budget, every quoted side within 1e-8 of its
/// price, every unquoted one null, and no row off its frame's mid. A field
/// added to the compact form shows up here as bytes.
#[tokio::test]
async fn a_recorded_compact_quote_history_stays_within_its_byte_budget() {
    let mut text = String::new();
    flate2::read::GzDecoder::new(&include_bytes!("fixtures/execution-tab.json.gz")[..])
        .read_to_string(&mut text)
        .unwrap();
    let rec: Value = serde_json::from_str(&text).unwrap();
    let frames: Vec<QuoteSnapshot> = rec["frames"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| f["frame"]["message"]["ch"] == "quotes")
        .map(|f| serde_json::from_value(f["frame"]["message"]["data"].clone()).unwrap())
        .collect();
    let s = server(FakeSource::new(sample_state()));
    s.source.with(|d| d.history = frames.clone());
    let uri = "/api/quotes/history?market=MON%2FUSDC&size=1000&format=compact";
    let br = get(&s.router, uri, &[("accept-encoding", "br")]).await;
    assert_eq!(br.header("content-encoding"), Some("br"));
    assert!(br.body.len() <= COMPACT_HISTORY_BUDGET, "{} B over the {COMPACT_HISTORY_BUDGET} B budget", br.body.len());

    let (_, body) = get_json(&s.router, uri).await;
    let compact = body["frames"].as_array().unwrap();
    assert_eq!(compact.len(), frames.len());
    for (q, c) in frames.iter().zip(compact) {
        assert_eq!((&c["block"], &c["ts"]), (&json!(q.block), &json!(q.ts)));
        assert_eq!(c.get("revision").and_then(Value::as_u64), q.revision, "@{}", q.block);
        let mid = c["mid"].as_f64().unwrap();
        assert_eq!(c["rows"].as_array().unwrap().len(), q.rows.len());
        for (r, c) in q.rows.iter().zip(c["rows"].as_array().unwrap()) {
            assert_eq!(c.as_array().unwrap().len(), 3, "{} @{}: on its frame's mid", r.venue_id, q.block);
            for (px, offset) in [(r.bid_px, &c[1]), (r.ask_px, &c[2])] {
                match offset.as_i64() {
                    Some(n) => assert!((mid * (1.0 + n as f64 / 1e8) / px - 1.0).abs() <= 1e-8, "{px} @{}", q.block),
                    None => assert!(offset.is_null() && px <= 0.0, "{px} @{}", q.block),
                }
            }
        }
    }
}

#[tokio::test]
async fn quote_stats_validates_the_selection() {
    let s = server(FakeSource::new(sample_state()));
    for q in [
        "",
        "?market=unknown&size=1000",
        "?market=MON%2FUSDC&size=0",
        "?market=MON%2FUSDC&size=123",
        "?market=MON%2FUSDC&size=NaN",
    ] {
        let (status, body) = get_json(&s.router, &format!("/api/quotes/stats{q}")).await;
        assert_eq!(status, 400, "{q}");
        assert_eq!(body, json!({ "error": "registered market and size required" }));
    }
    let r = get(&s.router, "/api/quotes/stats?market=MON%2FUSDC&size=1000", &[]).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.header("cache-control"), Some("no-store"));
    let body = r.json();
    assert_eq!((body["rows"].clone(), body["windowMs"].clone()), (json!([]), json!(300_000.0)));
    let row = |venue: &str, lag_ms: Option<f64>| QuoteStatsRow {
        venue_id: venue.into(),
        p5: 1.0,
        p25: 2.0,
        p50: 3.0,
        p75: 4.0,
        p95: 5.0,
        avg: 3.0,
        sd: 1.0,
        n: 5,
        lag_ms,
    };
    let stats = QuoteStatsResponse {
        market: "MON/USDC".into(),
        size_usd: 1000.0,
        as_of: 5.0,
        window_ms: 300_000.0,
        revision: 0,
        rows: vec![row("poe", Some(850.0)), row("bybit", None)],
    };
    s.source.with(|d| d.stats = Some(stats));
    let (_, body) = get_json(&s.router, "/api/quotes/stats?market=MON%2FUSDC&size=1000").await;
    assert_eq!(
        body["rows"],
        json!([
            { "venueId": "poe", "p5": 1.0, "p25": 2.0, "p50": 3.0, "p75": 4.0, "p95": 5.0, "avg": 3.0, "sd": 1.0, "n": 5,
              "lagMs": 850.0 },
            { "venueId": "bybit", "p5": 1.0, "p25": 2.0, "p50": 3.0, "p75": 4.0, "p95": 5.0, "avg": 3.0, "sd": 1.0, "n": 5 }
        ]),
        "a row without a lag (the reference's) leaves lagMs out"
    );
    // the size passes as a number however the query spells it
    let (status, _) = get_json(&s.router, "/api/quotes/stats?market=MON%2FUSDC&size=1e3").await;
    assert_eq!(status, 200);
}

// ── depth ──────────────────────────────────────────────────────────────────

const DEPTH: &str = r#"{"market":"MON/USDC","asOfBlock":7,"refMid":0.024,"ts":100,"venues":[]}"#;

#[tokio::test]
async fn depth_is_a_cache_read() {
    let s = server(FakeSource::new(sample_state()));
    let (status, body) = get_json(&s.router, "/api/depth?market=DOGE%2FUSDC").await;
    assert_eq!((status.as_u16(), body), (400, json!({ "error": "market must be registered" })));
    let (status, body) = get_json(&s.router, "/api/depth?market=MON%2FUSDC").await;
    assert_eq!((status.as_u16(), body), (503, json!({ "error": "depth warming" })));
    s.source.publish_depth("MON/USDC", DEPTH);
    let r = get(&s.router, "/api/depth?market=MON%2FUSDC", &[]).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.header("cache-control"), Some("no-store"));
    assert_eq!(r.header("content-type"), Some(JSON));
    assert_eq!(&r.body[..], DEPTH.as_bytes(), "the publication's own bytes");
}

#[tokio::test]
async fn depth_stream_replays_the_last_curve_then_streams_and_releases_demand() {
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let s = server(FakeSource::new(sample_state()));
    let (status, _) = get_json(&s.router, "/api/depth/stream?market=nope").await;
    assert_eq!(status, 400);
    s.source.publish_depth("MON/USDC", DEPTH);
    let req = axum::http::Request::get("/api/depth/stream?market=MON%2FUSDC")
        .header("accept-encoding", "br, gzip")
        .body(axum::body::Body::empty())
        .unwrap();
    let res = s.router.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), 200);
    let h = res.headers();
    assert_eq!(h["content-type"], "text/event-stream");
    assert_eq!(h["cache-control"], "no-cache, no-transform");
    assert_eq!(h["x-accel-buffering"], "no");
    assert!(h.get("content-encoding").is_none(), "a compressor would buffer the events");
    assert_eq!(s.source.depth_watchers("MON/USDC"), 1, "the viewer is demand");
    let mut body = res.into_body();
    let mut text = String::new();
    let mut next =
        async || String::from_utf8(body.frame().await.unwrap().unwrap().into_data().unwrap().to_vec()).unwrap();
    while !text.contains("data: ") {
        text += &next().await;
    }
    assert_eq!(text, format!("retry: 1000\n\ndata: {DEPTH}\n\n"));
    let newer = DEPTH.replace("\"asOfBlock\":7", "\"asOfBlock\":8");
    s.source.publish_depth("MON/USDC", newer.as_str());
    assert_eq!(next().await, format!("data: {newer}\n\n"));
    drop(body);
    assert_eq!(s.source.depth_watchers("MON/USDC"), 0, "a closed viewer releases the market");
}

#[tokio::test]
async fn depth_stream_keeps_an_idle_connection_alive() {
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let s = server_with(FakeSource::new(sample_state()), |c| c.depth_keepalive = std::time::Duration::from_millis(30));
    let req = axum::http::Request::get("/api/depth/stream?market=MON%2FUSDC").body(axum::body::Body::empty()).unwrap();
    let mut body = s.router.clone().oneshot(req).await.unwrap().into_body();
    let mut chunks = vec![];
    for _ in 0..2 {
        chunks.push(String::from_utf8(body.frame().await.unwrap().unwrap().into_data().unwrap().to_vec()).unwrap());
    }
    assert_eq!(
        chunks,
        ["retry: 1000\n\n", ": keepalive\n\n"],
        "no curve yet: nothing but the retry hint and keep-alives"
    );
}

// ── fills ──────────────────────────────────────────────────────────────────

#[tokio::test]
async fn fills_window_and_cap() {
    let s = server(FakeSource::new(sample_state()));
    s.source.with(|d| d.ready = false);
    let r = get(&s.router, "/api/fills?days=1", &[]).await;
    assert_eq!((r.status.as_u16(), r.header("retry-after")), (503, Some("1")));
    s.source.with(|d| {
        d.ready = true;
        d.fills = vec![fill("old", NOW as f64 - 2.0 * 86_400_000.0), fill("new", NOW as f64 - 1000.0)];
    });
    let (status, body) = get_json(&s.router, "/api/fills?days=1&limit=10").await;
    assert_eq!(status, 200);
    assert_eq!(body.as_array().unwrap().iter().map(|f| f["id"].clone()).collect::<Vec<_>>(), [json!("new")]);
    assert_eq!(*s.source.calls.last_fills.lock(), Some((Some(NOW as f64 - 86_400_000.0), 10)));
    get(&s.router, "/api/fills", &[]).await;
    assert_eq!(*s.source.calls.last_fills.lock(), Some((None, 1000)), "no window, the default count");
    get(&s.router, "/api/fills?limit=1e9&days=junk", &[]).await;
    assert_eq!(*s.source.calls.last_fills.lock(), Some((None, 50_000)), "capped; a bad window is no window");
    get(&s.router, "/api/fills?limit=7.9", &[]).await;
    assert_eq!(s.source.calls.last_fills.lock().unwrap().1, 7);
    s.source.with(|d| d.fail = true);
    let (status, body) = get_json(&s.router, "/api/fills").await;
    assert_eq!((status.as_u16(), body), (500, json!({ "error": "fills unavailable" })));
}

/// `?before=<ts>:<block>:<id>` (main's #190): pages past a position; a
/// malformed or repeated cursor is a 400, as today.
#[tokio::test]
async fn fills_page_with_a_keyset_cursor() {
    let s = server(FakeSource::new(sample_state()));
    let t = NOW as f64 - 1000.0;
    let at = |id: &str, block: u64| {
        let mut f = fill(id, t);
        f.block_number = block;
        f
    };
    // One second, three blocks; ids run against chain order.
    s.source.with(|d| d.fills = vec![at("v-0xc-0", 7), at("v-0xa-2", 9), at("v-0xb-1", 8), at("v-0xd-5", 8)]);
    let ids = |b: &serde_json::Value| b.as_array().unwrap().iter().map(|f| f["id"].clone()).collect::<Vec<_>>();
    let (_, body) = get_json(&s.router, "/api/fills").await;
    assert_eq!(ids(&body), [json!("v-0xa-2"), json!("v-0xd-5"), json!("v-0xb-1"), json!("v-0xc-0")]);
    let cursor = format!("{t}:8:v-0xd-5");
    let (status, body) =
        get_json(&s.router, &format!("/api/fills?before={}&limit=1", cursor.replace(':', "%3A"))).await;
    assert_eq!((status.as_u16(), ids(&body)), (200, vec![json!("v-0xb-1")]));
    let seen = s.source.calls.last_before.lock().clone().unwrap();
    assert_eq!((seen.ts, seen.block_number, seen.id.as_str()), (t, 8, "v-0xd-5"));
    for bad in ["before=v-0xa-2", "before=1:x:id", "before=", "before=1:2:a&before=1:2:b"] {
        let (status, body) = get_json(&s.router, &format!("/api/fills?{bad}")).await;
        assert_eq!((status.as_u16(), body), (400, json!({ "error": "bad before cursor" })), "{bad}");
    }
}

/// `?venue=&side=&minUsd=` keep the matching fills, beside the window, the
/// limit and the cursor; a filter the route can't read is a 400.
#[tokio::test]
async fn fills_filter_by_venue_side_and_size() {
    let s = server(FakeSource::new(sample_state()));
    let t = NOW as f64 - 1000.0;
    let at = |id: &str, venue: &str, side: Side, usd: f64, block: u64| Fill {
        venue_id: venue.into(),
        side,
        usd,
        block_number: block,
        ..fill(id, t)
    };
    s.source.with(|d| {
        d.fills = vec![
            at("poe-0xa-0", "poe", Side::Buy, 250_000.0, 9),
            at("btr-0xb-0", "btr", Side::Sell, 600_000.0, 9),
            at("poe-0xc-0", "poe", Side::Sell, 10_000.0, 8),
            at("poe-0xd-0", "poe", Side::Buy, 9_999.0, 7),
            at("poe-0xe-0", "poe", Side::Buy, 120_000.0, 6),
        ]
    });
    let ids =
        |b: &Value| b.as_array().unwrap().iter().map(|f| f["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let filter =
        |venue: Option<&str>, side, min_usd| Some(FillFilter { venue: venue.map(str::to_string), side, min_usd });
    let cases = [
        ("", vec!["poe-0xa-0", "btr-0xb-0", "poe-0xc-0", "poe-0xd-0", "poe-0xe-0"], filter(None, None, None)),
        ("venue=%20btr%20", vec!["btr-0xb-0"], filter(Some("btr"), None, None)),
        ("side=SELL", vec!["btr-0xb-0", "poe-0xc-0"], filter(None, Some(Side::Sell), None)),
        ("minUsd=1e4", vec!["poe-0xa-0", "btr-0xb-0", "poe-0xc-0", "poe-0xe-0"], filter(None, None, Some(10_000.0))),
        (
            "venue=poe&side=buy&minUsd=100000",
            vec!["poe-0xa-0", "poe-0xe-0"],
            filter(Some("poe"), Some(Side::Buy), Some(100_000.0)),
        ),
        (
            "minUsd=0&side=&venue=",
            vec!["poe-0xa-0", "btr-0xb-0", "poe-0xc-0", "poe-0xd-0", "poe-0xe-0"],
            filter(None, None, None),
        ),
        ("venue=nope", vec![], filter(Some("nope"), None, None)),
    ];
    for (q, want, seen) in cases {
        let (status, body) = get_json(&s.router, &format!("/api/fills?{q}")).await;
        assert_eq!((status.as_u16(), ids(&body)), (200, want.iter().map(|s| s.to_string()).collect()), "{q}");
        assert_eq!(*s.source.calls.last_filter.lock(), seen, "{q}");
    }
    // Paging a filter: the cursor, window and limit apply as without one.
    let cursor = format!("{t}:9:poe-0xa-0").replace(':', "%3A");
    let (_, body) = get_json(&s.router, &format!("/api/fills?days=1&limit=1&before={cursor}&venue=poe&side=buy")).await;
    assert_eq!(ids(&body), ["poe-0xd-0"]);
    assert_eq!(*s.source.calls.last_fills.lock(), Some((Some(NOW as f64 - 86_400_000.0), 1)));
    assert_eq!(s.source.calls.last_before.lock().as_ref().map(|c| c.id.as_str()), Some("poe-0xa-0"));

    *s.source.calls.last_filter.lock() = None;
    for (bad, msg) in [
        ("side=short", "bad side"),
        ("side=buy&side=sell", "bad side"),
        ("side=buy&side=buy", "bad side"),
        ("minUsd=-1", "bad minUsd"),
        ("minUsd=abc", "bad minUsd"),
        ("minUsd=Infinity", "bad minUsd"),
        ("minUsd=NaN", "bad minUsd"),
        ("minUsd=1&minUsd=2", "bad minUsd"),
        ("venue=poe&venue=btr", "bad venue"),
    ] {
        let (status, body) = get_json(&s.router, &format!("/api/fills?days=1&{bad}")).await;
        assert_eq!((status.as_u16(), body), (400, json!({ "error": msg })), "{bad}");
    }
    assert_eq!(*s.source.calls.last_filter.lock(), None, "a bad filter never reaches the source");
}

/// A filter can match nothing for days, so a filtered page reads one window:
/// a day unless asked, a week at most. Unfiltered, the window stays the
/// caller's, or none.
#[tokio::test]
async fn a_filtered_fills_page_reads_a_day_unless_asked_and_a_week_at_most() {
    let s = server(FakeSource::new(sample_state()));
    let (now, day) = (NOW as f64, 86_400_000.0);
    for (q, since) in [
        ("minUsd=500000", Some(now - day)),
        ("venue=poe&before=1799999999000%3A9%3Apoe-0xa-0", Some(now - day)),
        ("side=sell&days=0.5", Some(now - day / 2.0)),
        ("venue=nope&minUsd=10000&days=7", Some(now - 7.0 * day)),
        ("minUsd=1e300&days=30", Some(now - 7.0 * day)),
        ("", None),
        ("days=30", Some(now - 30.0 * day)),
        ("venue=&side=&minUsd=0", None),
    ] {
        let (status, _) = get_json(&s.router, &format!("/api/fills?{q}")).await;
        assert_eq!(status, 200, "{q}");
        assert_eq!((*s.source.calls.last_fills.lock()).map(|(since, _)| since), Some(since), "{q}");
    }
}

// ── leaderboard, publication, analytics, curves ───────────────────────────

#[tokio::test]
async fn leaderboard_windows() {
    let s = server(FakeSource::new(sample_state()));
    for q in ["?days=2", "?days=1.5", "?days=31", "?days=7&days=abc"] {
        let (status, body) = get_json(&s.router, &format!("/api/leaderboard{q}")).await;
        if q == "?days=7&days=abc" {
            assert_eq!(body["days"], 7, "a repeated key reads its first value");
            continue;
        }
        assert_eq!((status.as_u16(), body), (400, json!({ "error": "days must be one of 1, 7, 30" })), "{q}");
    }
    // as today, a value that is not a positive number falls back to the default window
    for q in ["?days=0", "?days=abc", "?days="] {
        let (status, body) = get_json(&s.router, &format!("/api/leaderboard{q}")).await;
        assert_eq!((status.as_u16(), body["days"].clone()), (200, json!(1)), "{q}");
    }
    let (status, body) = get_json(&s.router, "/api/leaderboard").await;
    assert_eq!(status, 200);
    assert_eq!(body, serde_json::to_value(empty_leaderboard(1, 0.0)).unwrap());
    let (_, body) = get_json(&s.router, "/api/leaderboard?days=30").await;
    assert_eq!(body["days"], 30);
    s.source.with(|d| d.fail = true);
    let (status, body) = get_json(&s.router, "/api/leaderboard?days=7").await;
    assert_eq!((status.as_u16(), body), (500, json!({ "error": "aggregation failed" })));
}

#[tokio::test]
async fn never_computes_or_publishes_aggregates_before_history_is_ready() {
    let s = server(FakeSource::new(sample_state()));
    s.source.with(|d| d.ready = false);
    for days in [1, 7, 30] {
        for path in ["/api/leaderboard", "/api/leaderboard/publication", "/api/markout-curves"] {
            let r = get(&s.router, &format!("{path}?days={days}"), &[]).await;
            assert_eq!((r.status.as_u16(), r.header("retry-after")), (503, Some("1")), "{path}");
            assert_eq!(r.json(), json!({ "error": "history warming" }));
        }
    }
    assert_eq!(s.source.calls.leaderboard.load(Ordering::Relaxed), 0);
    s.source.with(|d| {
        d.ready = true;
        for days in [1, 7, 30] {
            d.leaderboards
                .insert(days, mpamm_types::LeaderboardResponse { total_fills: 42, ..empty_leaderboard(days, 123.0) });
        }
    });
    for days in [1, 7, 30] {
        let (_, direct) = get_json(&s.router, &format!("/api/leaderboard?days={days}")).await;
        assert_eq!((direct["days"].clone(), direct["totalFills"].clone()), (json!(days), json!(42)));
        let (_, manifest) = get_json(&s.router, &format!("/api/leaderboard/publication?days={days}")).await;
        let artifact = get(&s.router, manifest["url"].as_str().unwrap(), &[("accept-encoding", "identity")]).await;
        assert_eq!(artifact.json(), direct);
    }
}

#[tokio::test]
async fn serves_immutable_compressed_aggregates_and_rejects_missing_revisions() {
    let s = server(FakeSource::new(sample_state()));
    let r = get(&s.router, "/api/leaderboard/publication?days=1", &[]).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.header("cache-control"), Some("public, max-age=0, s-maxage=5, must-revalidate"));
    let manifest = r.json();
    let url = manifest["url"].as_str().unwrap().to_string();
    assert!(
        url.starts_with("/api/analytics/") && url.ends_with(".json") && url.len() == "/api/analytics/.json".len() + 64
    );
    assert_eq!(manifest["generatedAt"], 0.0);
    let (_, unchanged) = get_json(&s.router, "/api/leaderboard/publication?days=1").await;
    assert_eq!(unchanged, manifest, "an unchanged result keeps its URL");

    let r = get(&s.router, &url, &[("accept-encoding", "gzip, deflate")]).await;
    assert_eq!(r.status, 200);
    assert!(r.header("cache-control").unwrap().contains("immutable"));
    assert_eq!(r.header("content-encoding"), Some("gzip"));
    assert_eq!(r.header("vary"), Some("Accept-Encoding"));
    let mut text = String::new();
    flate2::read::GzDecoder::new(&r.body[..]).read_to_string(&mut text).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["days"], 1);
    let etag = r.header("etag").unwrap().to_string();
    assert_eq!(etag, format!("W/\"{}\"", &url["/api/analytics/".len()..url.len() - 5]));
    assert_eq!(get(&s.router, &url, &[("if-none-match", &etag)]).await.status, 304);
    let identity = get(&s.router, &url, &[("accept-encoding", "gzip;q=0, identity")]).await;
    assert_eq!(identity.header("content-encoding"), None);
    assert_eq!(identity.json()["days"], 1);

    let missing = get(&s.router, &format!("/api/analytics/{}.json", "0".repeat(64)), &[]).await;
    assert_eq!(missing.status, 404);
    assert_eq!(missing.header("cache-control"), Some("no-store"));
    assert_eq!(missing.json(), json!({ "error": "revision expired; refresh publication" }));
    assert_eq!(get(&s.router, "/api/analytics/NOT-A-REVISION.json", &[]).await.status, 404);

    let (status, body) = get_json(&s.router, "/api/leaderboard/publication?days=3").await;
    assert_eq!((status.as_u16(), body), (400, json!({ "error": "invalid window" })));
    s.source.with(|d| d.fail = true);
    let (status, body) = get_json(&s.router, "/api/leaderboard/publication?days=7").await;
    assert_eq!((status.as_u16(), body), (503, json!({ "error": "aggregation unavailable" })));
}

#[tokio::test]
async fn markout_curves() {
    let s = server(FakeSource::new(sample_state()));
    let r = get(&s.router, "/api/markout-curves?days=7", &[]).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.header("cache-control"), Some("public, max-age=0, s-maxage=30, must-revalidate"));
    let body = r.json();
    assert_eq!(body["days"], 7);
    assert_eq!(body["offsetsS"], json!([-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 7, 10, 15]));
    assert_eq!(
        (body["cells"].clone(), body["coverage"].clone(), body["quietMoveBps"].clone()),
        (json!([]), json!({}), json!(1.0))
    );
    let (status, body) = get_json(&s.router, "/api/markout-curves?days=5").await;
    assert_eq!((status.as_u16(), body), (400, json!({ "error": "days must be one of 1, 7, 30" })));
    s.source.with(|d| d.fail = true);
    let (status, body) = get_json(&s.router, "/api/markout-curves").await;
    assert_eq!((status.as_u16(), body), (500, json!({ "error": "aggregation failed" })));
}

/// What a source keeps encoded goes out as it was built: the struct path's
/// bytes and tag, in brotli, gzip or as JSON where the compression layer
/// would choose them, a 304 for its tag, and never compressed or hashed
/// again on the way out.
#[tokio::test]
async fn serves_encoded_aggregations_as_they_were_built() {
    let s = server(FakeSource::new(sample_state()));
    let board = LeaderboardResponse {
        total_fills: 20,
        outliers: (0..20).map(|i| fill(&format!("poe-0x{i:x}-0"), 1_794_481_000_000.0 + f64::from(i))).collect(),
        ..empty_leaderboard(7, 123.5)
    };
    let cell = |i: u32| MarkoutCurveCell {
        venue_id: format!("venue-{i}"),
        flow: CurveFlow::Quiet,
        route: CurveRoute::Single,
        category: FillCategory::Direct,
        fills: 3,
        usd: 1.5,
        usd_bps: vec![-2.2; 14],
    };
    let curves = MarkoutCurvesResponse { cells: (0..20).map(cell).collect(), ..empty_curves(7, 123.5) };
    s.source.with(|d| {
        d.leaderboards.insert(7, board.clone());
        d.curves.insert(7, curves.clone());
    });
    let lb_path = "/api/leaderboard?days=7";
    let cv_path = "/api/markout-curves?days=7";
    let want_lb = get(&s.router, lb_path, &[("accept-encoding", "identity")]).await;
    let want_cv = get(&s.router, cv_path, &[("accept-encoding", "identity")]).await;
    let (lb, cv) = (Arc::new(EncodedSnapshot::new(&board, 123.5)), Arc::new(EncodedSnapshot::new(&curves, 123.5)));
    s.source.with(|d| {
        d.leaderboards.clear();
        d.curves.clear();
        d.leaderboards_encoded.insert(7, lb.clone());
        d.curves_encoded.insert(7, cv.clone());
    });
    for (path, snap, want) in [(lb_path, &lb, &want_lb), (cv_path, &cv, &want_cv)] {
        assert!(snap.json.len() > 1024, "{path}: past the compression threshold");
        assert_eq!(&want.body[..], &snap.json[..], "{path}: the struct path's bytes");
        let tag = snap.etag.to_str().unwrap();
        assert_eq!(want.header("etag"), Some(tag), "{path}: the ETag layer's tag");
        for (accept, encoding, body) in [
            ("gzip, deflate, br, zstd", Some("br"), &snap.br),
            ("gzip", Some("gzip"), &snap.gzip),
            ("br;q=0.5, gzip", Some("gzip"), &snap.gzip),
            ("identity", None, &snap.json),
            ("*", None, &snap.json),
        ] {
            let r = get(&s.router, path, &[("accept-encoding", accept)]).await;
            assert_eq!((r.status.as_u16(), r.header("content-encoding")), (200, encoding), "{path} {accept}");
            assert_eq!(&r.body[..], &body[..], "{path} {accept}: as built, not compressed again");
            assert_eq!(r.header("etag"), Some(tag), "{path} {accept}");
            assert_eq!(r.header("cache-control"), want.header("cache-control"), "{path} {accept}");
            // Once, as the compression layer varies any body it could compress.
            let vary: Vec<_> = r.headers.get_all("vary").iter().collect();
            assert_eq!(vary, want.headers.get_all("vary").iter().collect::<Vec<_>>(), "{path} {accept}");
            assert_eq!(vary, ["accept-encoding"], "{path} {accept}");
        }
        // No snapshot holds deflate: the compression layer encodes the JSON.
        let r = get(&s.router, path, &[("accept-encoding", "deflate")]).await;
        assert_eq!((r.header("content-encoding"), r.header("etag")), (Some("deflate"), Some(tag)));
        let mut inflated = Vec::new();
        flate2::read::ZlibDecoder::new(&r.body[..]).read_to_end(&mut inflated).unwrap();
        assert_eq!(inflated, &snap.json[..]);
        let again = get(&s.router, path, &[("if-none-match", tag), ("accept-encoding", "br")]).await;
        assert_eq!((again.status.as_u16(), again.header("content-encoding")), (304, None), "{path}");
        assert!(again.body.is_empty());
        assert_eq!((again.header("etag"), again.header("cache-control")), (Some(tag), want.header("cache-control")));
        let bypass = get(&s.router, path, &[("if-none-match", tag), ("cache-control", "no-cache")]).await;
        assert_eq!(bypass.status, 200, "{path}: no-cache bypasses");
    }

    // The publication names the revision the struct path publishes, and the
    // artifact goes out in the snapshot's own encodings.
    let (_, manifest) = get_json(&s.router, "/api/leaderboard/publication?days=7").await;
    assert_eq!(
        (manifest["url"].clone(), manifest["generatedAt"].clone()),
        (json!(format!("/api/analytics/{}.json", lb.sha256)), json!(123.5))
    );
    let other = server(FakeSource::new(sample_state()));
    other.source.with(|d| d.leaderboards.insert(7, board.clone()));
    assert_eq!(get_json(&other.router, "/api/leaderboard/publication?days=7").await.1, manifest);
    let url = manifest["url"].as_str().unwrap();
    for (accept, encoding, body) in [
        ("gzip, deflate, br", Some("br"), &lb.br),
        ("gzip, deflate", Some("gzip"), &lb.gzip),
        ("identity", None, &lb.json),
    ] {
        let r = get(&s.router, url, &[("accept-encoding", accept)]).await;
        assert_eq!((r.header("content-encoding"), &r.body[..]), (encoding, &body[..]), "{accept}");
        assert_eq!(r.header("vary"), Some("Accept-Encoding"));
    }
    assert_eq!(s.source.calls.leaderboard.load(Ordering::Relaxed), 1, "only the struct path's request read it");

    // Below 1 KB a body goes as it is, as the compression layer leaves it.
    let small = Arc::new(EncodedSnapshot::new(&empty_leaderboard(1, 0.0), 0.0));
    s.source.with(|d| d.leaderboards_encoded.insert(1, small.clone()));
    let r = get(&s.router, "/api/leaderboard", &[("accept-encoding", "br, gzip")]).await;
    assert_eq!((r.header("content-encoding"), r.header("vary"), &r.body[..]), (None, None, &small.json[..]));
}

// ── gas, volume ────────────────────────────────────────────────────────────

/// An estimated day names its venues, an exact one leaves the list out, and
/// the series says where exact gas begins.
#[tokio::test]
async fn gas_series() {
    let s = server(FakeSource::new(sample_state()));
    let gas_day = |utc_day: &str, partial: bool, approx: &[&str]| GasDay {
        utc_day: utc_day.into(),
        by_venue: [("poe".to_string(), VenueGasDaily { mon: 1.5, txs: 12 })].into(),
        partial,
        approx: approx.iter().map(|v| v.to_string()).collect(),
    };
    s.source.with(|d| {
        d.gas = GasResponse::from_days(vec![gas_day("2026-11-27", false, &["poe"]), gas_day("2026-11-28", true, &[])])
    });
    let (status, body) = get_json(&s.router, "/api/gas").await;
    assert_eq!(status, 200);
    let poe = json!({ "poe": { "mon": 1.5, "txs": 12 } });
    assert_eq!(
        body,
        json!({
            "days": [
                { "utcDay": "2026-11-27", "byVenue": poe, "partial": false, "approx": ["poe"] },
                { "utcDay": "2026-11-28", "byVenue": poe, "partial": true }
            ],
            "approx": [],
            "exactFromUtc": "2026-11-28"
        })
    );
    // Until the source has read the series it answers as history does.
    s.source.with(|d| d.ready = false);
    let r = get(&s.router, "/api/gas", &[]).await;
    assert_eq!((r.status.as_u16(), r.header("retry-after")), (503, Some("1")));
}

#[tokio::test]
async fn volume_honours_from_and_to() {
    let s = server(FakeSource::new(sample_state()));
    s.source.with(|d| d.volume = ["2026-11-25", "2026-11-26", "2026-11-27"].iter().map(|u| day(u, false)).collect());
    let days = |body: Value| {
        body.as_array().unwrap().iter().map(|d| d["utcDay"].as_str().unwrap().to_string()).collect::<Vec<_>>()
    };
    assert_eq!(days(get_json(&s.router, "/api/volume").await.1).len(), 3);
    assert_eq!(days(get_json(&s.router, "/api/volume?from=2026-11-26").await.1), ["2026-11-26", "2026-11-27"]);
    assert_eq!(days(get_json(&s.router, "/api/volume?to=2026-11-25&scope=vault").await.1), ["2026-11-25"]);
    assert_eq!(days(get_json(&s.router, "/api/volume?from=2026-11-26&to=2026-11-26").await.1), ["2026-11-26"]);
    let (_, body) = get_json(&s.router, "/api/volume?from=2026-11-27").await;
    assert_eq!(
        body[0],
        json!({ "utcDay": "2026-11-27", "byVenue": { "poe": { "usd": 10.0, "swaps": 2 } }, "partial": false })
    );
}

// ── transport: compression, ETag, CORS, HSTS ──────────────────────────────

/// The proxy forwards responses byte for byte: the app compresses.
#[tokio::test]
async fn serves_json_brotli_or_gzip_and_byte_identical_once_decoded() {
    let s = server(FakeSource::new(busy_state()));
    let plain = get(&s.router, "/api/markets", &[("accept-encoding", "identity")]).await;
    let br = get(&s.router, "/api/markets", &[("accept-encoding", "br, gzip")]).await;
    let gz = get(&s.router, "/api/markets", &[("accept-encoding", "gzip")]).await;
    assert_eq!(plain.header("content-encoding"), None);
    assert_eq!(br.header("content-encoding"), Some("br"));
    assert_eq!(gz.header("content-encoding"), Some("gzip"));
    assert_eq!(br.header("vary"), Some("accept-encoding"));
    let mut unbr = Vec::new();
    brotli::Decompressor::new(&br.body[..], 4096).read_to_end(&mut unbr).unwrap();
    let mut ungz = Vec::new();
    flate2::read::GzDecoder::new(&gz.body[..]).read_to_end(&mut ungz).unwrap();
    assert_eq!(unbr, plain.body);
    assert_eq!(ungz, plain.body);
    assert!(br.body.len() < plain.body.len() / 4, "the notes buffer is very repetitive");
    // below the 1 KB threshold a body goes as it is
    let small = get(&s.router, "/api/gas", &[("accept-encoding", "br, gzip")]).await;
    assert_eq!(small.header("content-encoding"), None);
}

#[tokio::test]
async fn an_unchanged_body_revalidates_to_304() {
    let s = server(FakeSource::new(sample_state()));
    let first = get(&s.router, "/api/gas", &[]).await;
    let tag = first.header("etag").unwrap().to_string();
    assert!(tag.starts_with("W/\""));
    let again = get(&s.router, "/api/gas", &[("if-none-match", &tag)]).await;
    assert_eq!(again.status, 304);
    assert!(again.body.is_empty());
    let bypass = get(&s.router, "/api/gas", &[("if-none-match", &tag), ("cache-control", "no-cache")]).await;
    assert_eq!(bypass.status, 200);
    let errors = get(&s.router, "/api/depth?market=x", &[("if-none-match", "*")]).await;
    assert_eq!(errors.status, 400, "only a success revalidates");
}

#[tokio::test]
async fn cors_is_open_and_hsts_is_production_only() {
    let s = server(FakeSource::new(sample_state()));
    let r = get(&s.router, "/api/venues", &[("origin", "https://example.org")]).await;
    assert_eq!(r.header("access-control-allow-origin"), Some("*"));
    assert_eq!(r.header("strict-transport-security"), None);
    let s = server_with(FakeSource::new(sample_state()), |c| c.hsts = true);
    let r = get(&s.router, "/api/venues", &[]).await;
    assert_eq!(r.header("strict-transport-security"), Some("max-age=31536000; includeSubDomains"));
}
