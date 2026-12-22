//! The service's source behind the real router, end to end without a ring:
//! a store on disk, commits and quote answers fed the way the pipeline and
//! the engine feed them, every route read over HTTP.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use axum::{body::Body, http::Request};
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use mpamm_analytics::{compute_leaderboard, compute_markout_curves, CurveRow, LbRow};
use mpamm_chain::{Rpc, RpcExecutor};
use mpamm_pipeline::{Committed, Stats};
use mpamm_pricing::{Fees, Prices};
use mpamm_quotes::{depth::Depth, Engine, Outcome, Phase, RotationChange, VenueQuote};
use mpamm_ring::live::FollowStats;
use mpamm_store::{BlockCommit, GasAccrual, GasMethod};
use mpamm_types::{FillCategory, QuoteRow, Side, TimeSource, VenueDaily, VenueGasDaily};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue, Message};
use tower::ServiceExt;

use super::*;

fn fill(id: &str, ts: f64, usd: f64, block: u64) -> Fill {
    Fill {
        id: id.into(),
        venue_id: "poe".into(),
        market: "MON/USDC".into(),
        side: Side::Buy,
        category: FillCategory::Direct,
        usd,
        base_amount: usd * 90.0,
        exec_px: 1.0 / 90.0,
        px_approx: false,
        tx_hash: format!("0x{id}"),
        to: "0xabc…def".into(),
        router: None,
        pool: "MON/USDC".into(),
        block_number: block,
        ts,
        markouts_bps: vec![Some(1.0), None, None, None, None],
        time_source: Some(TimeSource::Proposal),
    }
}

fn row(venue: &str) -> QuoteRow {
    QuoteRow {
        venue_id: venue.into(),
        market: "MON/USDC".into(),
        size_usd: 1000.0,
        bid_bps: -2.0,
        ask_bps: 2.0,
        bid_px: 0.0111,
        ask_px: 0.0112,
        spread_bps: 4.0,
        filled_full: true,
        one_sided: None,
        fee_bps: 0.0,
        cex_ask_bps: None,
        cex_bid_bps: None,
        ts: 0.0,
    }
}

fn answer(venue: &str, block: u64, rows: Vec<QuoteRow>) -> Arc<VenueQuote> {
    let now = now_ms() as f64;
    Arc::new(VenueQuote {
        venue: venue.into(),
        block,
        block_ref: mpamm_core::BlockRef { number: block, id: [block as u8; 32], hash: [block as u8; 32] },
        phase: Phase::Watched,
        proposal_ms: now - 50.0,
        started_ms: now - 10.0,
        done_ms: now,
        rows,
        outcome: Outcome::Published,
    })
}

fn none() -> Arc<mpamm_core::Routes> {
    Arc::new(mpamm_core::Routes::new(Arc::new(RpcExecutor::new(Rpc::new(
        "none",
        "http://127.0.0.1:9",
        Duration::from_secs(1),
    )))))
}

fn health(prices: &Arc<Prices>, engine: &Arc<Engine>, depth: &Arc<Depth>) -> crate::health::Health {
    crate::health::Health {
        ring: Arc::new(FollowStats::default()),
        pipeline: Arc::new(Stats::default()),
        prices: prices.clone(),
        quotes: engine.clone(),
        depth: depth.clone(),
        started: Instant::now(),
        stall_ms: 5_000,
        history: None,
        fallback: None,
        replication: None,
        evm: None,
    }
}

async fn get(router: &axum::Router, uri: &str) -> (u16, Value) {
    let res = router.clone().oneshot(Request::get(uri).body(Body::empty()).unwrap()).await.unwrap();
    let status = res.status().as_u16();
    let body = res.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

/// A request's status, ETag and body as sent (not decompressed).
async fn raw(router: &axum::Router, uri: &str, accept: &str) -> (u16, String, axum::body::Bytes) {
    let req = Request::get(uri).header("accept-encoding", accept).body(Body::empty()).unwrap();
    let res = router.clone().oneshot(req).await.unwrap();
    let status = res.status().as_u16();
    let etag = res.headers().get("etag").map(|v| v.to_str().unwrap().to_string()).unwrap_or_default();
    (status, etag, res.into_body().collect().await.unwrap().to_bytes())
}

/// Waits up to 5 s for `done`.
async fn until(mut done: impl FnMut() -> bool, what: &str) {
    for _ in 0..500 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

/// The warmer looking every 10 ms and rebuilding a window as soon as
/// anything under it changes; the 30-day windows only after an hour or a
/// repair, so a test watches them serve a build the store has moved past.
fn eager() -> Warming {
    let now = Cadence { fresh: Duration::ZERO, roll: Duration::from_secs(3600) };
    let hourly = Cadence { fresh: Duration::from_secs(3600), roll: Duration::from_secs(3600) };
    Warming { tick: Duration::from_millis(10), leaderboard: [now, now, hourly], curves: [now, now, hourly] }
}

fn total_fills(s: &EncodedSnapshot) -> u64 {
    serde_json::from_slice::<Value>(&s.json).unwrap()["totalFills"].as_u64().unwrap()
}

async fn next(rx: &mut broadcast::Receiver<StreamMessage>, channel: &str) -> StreamMessage {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let m = rx.recv().await.unwrap();
            if m.channel() == channel && (channel != "state") {
                return m;
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("no {channel} message"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_dashboard_reads_the_service_through_every_route() {
    let dir = std::env::temp_dir().join(format!("mpamm-source-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("mpamm.db");
    let mut store = Store::open(&db).unwrap();
    let now = now_ms() as f64;
    let secs = (now / 1000.0) as u64;
    // Yesterday's gas migrated as an estimate: exact gas starts today.
    let yesterday = utc_day(now - 86_400_000.0);
    store.set_gas(&yesterday, "poe", VenueGasDaily { mon: 9.0, txs: 30 }, GasMethod::Estimate).unwrap();
    // A stored trade from before the start, with the block's gas.
    store
        .commit_block(&BlockCommit {
            number: 10,
            hash: format!("0x{:064x}", 10),
            timestamp: secs,
            trades: vec![fill("poe-0x0a-0", now - 60_000.0, 100.0, 10)],
            gas: vec![GasAccrual { venue_id: "poe".into(), mon: 1.5, txs: 3 }],
            state: vec![],
        })
        .unwrap();

    let registry = Registry::get();
    let prices = Prices::new(registry, Fees::default());
    let venues: Vec<Arc<dyn Venue>> = vec![Arc::new(mpamm_venues::poe::Poe::default())];
    let engine = Engine::new(venues.clone(), none(), none(), prices.clone(), registry, Duration::from_millis(150));
    let depth =
        Depth::new(venues.clone(), none(), prices.clone(), registry, Duration::from_millis(150), Duration::ZERO);
    let health = health(&prices, &engine, &depth);
    let notes = crate::notes::NoteBuffer::new();
    notes.note(1.0, mpamm_types::NoteLevel::Warn, "feeds.warn", None, "kraken: book checksum mismatch");
    let reads = Arc::new(crate::reads::Reads::new(db.clone(), super::READS));
    let mut source = ServiceSource::new(registry, venues, prices, depth, health, reads, notes);
    Arc::get_mut(&mut source).expect("not shared yet").warming = eager();
    let (committed, _) = broadcast::channel(16);
    let mut rx = source.messages();
    source.start(&engine, committed.subscribe());
    let router = mpamm_api::router(source.clone());
    for _ in 0..100 {
        if source.ready() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(source.ready());
    assert_eq!(source.recent_fills().len(), 1, "the tape starts from the store");

    // A commit: stored first, then announced (the pipeline's order).
    let t2 = fill("poe-0x0b-0", now - 1_000.0, 200.0, 11);
    store
        .commit_block(&BlockCommit {
            number: 11,
            hash: format!("0x{:064x}", 11),
            timestamp: secs,
            trades: vec![t2.clone()],
            gas: vec![],
            state: vec![],
        })
        .unwrap();
    committed
        .send(Committed {
            number: 11,
            time_ms: t2.ts,
            timestamp: secs,
            trades: Arc::new(vec![t2.clone()]),
            gas: Arc::new(vec![]),
        })
        .unwrap();
    match next(&mut rx, "fill").await {
        StreamMessage::Fill(f) => assert_eq!(f.id, t2.id),
        m => panic!("{m:?}"),
    }
    match next(&mut rx, "volume").await {
        StreamMessage::Volume(d) => assert_eq!((d.by_venue["poe"].swaps, d.by_venue["poe"].usd), (2, 300.0)),
        m => panic!("{m:?}"),
    }

    // A block's quote answers: the exchanges first, then every venue.
    engine.published.send(answer("bybit", 20, vec![row("bybit")])).unwrap();
    engine.published.send(answer("poe", 20, vec![row("poe")])).unwrap();
    match next(&mut rx, "quotes").await {
        StreamMessage::Quotes(q) => {
            assert_eq!(q.block, 20);
            assert_eq!(q.rows.iter().map(|r| r.venue_id.as_str()).collect::<Vec<_>>(), ["poe", "bybit"]);
        }
        m => panic!("{m:?}"),
    }

    // Markouts arriving for a trade on the tape are sent again.
    source.on_markouts(&[(t2.id.clone(), vec![Some(1.0), Some(2.0), None, None, None])]);
    match next(&mut rx, "fill").await {
        StreamMessage::Fill(f) => assert_eq!(f.markouts_bps[1], Some(2.0)),
        m => panic!("{m:?}"),
    }

    let (s, fills) = get(&router, "/api/fills?days=1").await;
    assert_eq!(s, 200);
    let ids: Vec<&str> = fills.as_array().unwrap().iter().map(|f| f["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["poe-0x0b-0", "poe-0x0a-0"], "newest first");
    // A filtered page is the store's, filtered in SQL.
    for (q, want) in [
        ("venue=poe&side=buy&minUsd=150", vec!["poe-0x0b-0"]),
        ("venue=poe&minUsd=10000", vec![]),
        ("side=sell", vec![]),
        ("venue=poe&side=BUY", vec!["poe-0x0b-0", "poe-0x0a-0"]),
    ] {
        let (s, fills) = get(&router, &format!("/api/fills?days=1&{q}")).await;
        assert_eq!(s, 200);
        let ids: Vec<&str> = fills.as_array().unwrap().iter().map(|f| f["id"].as_str().unwrap()).collect();
        assert_eq!(ids, want, "{q}");
    }

    let (s, markets) = get(&router, "/api/markets").await;
    assert_eq!(s, 200);
    let venues: Vec<&str> =
        markets["state"]["venues"].as_array().unwrap().iter().map(|v| v["id"].as_str().unwrap()).collect();
    assert_eq!(venues, ["poe", "bybit", "binance", "kraken"]);
    assert_eq!(markets["state"]["source"], "live");
    assert_eq!(markets["state"]["rpc"]["active"], "node", "the top bar's RPC chip");
    assert_eq!(markets["state"]["rpc"]["degraded"], false);
    assert_eq!(markets["state"]["notes"][0]["code"], "feeds.warn", "notes are served on REST");
    assert_eq!(markets["quotes"]["block"], 20);
    assert_eq!(markets["fills"].as_array().unwrap().len(), 2);
    assert_eq!(markets["fills"][0]["markoutsBps"][1], 2.0, "the tape holds the aged markouts");

    let (s, quotes) = get(&router, "/api/quotes").await;
    assert_eq!((s, &quotes["block"]), (200, &Value::from(20)));
    let (s, hist) = get(&router, "/api/quotes/history?market=MON%2FUSDC&size=1000").await;
    assert_eq!(s, 200);
    assert_eq!(hist.as_array().map(Vec::len), Some(1));
    let (s, stats) = get(&router, "/api/quotes/stats?market=MON%2FUSDC&size=1000").await;
    assert_eq!(s, 200);
    assert_eq!(stats["rows"].as_array().unwrap().len(), 2, "poe and bybit spreads");

    // A page asks for the history and statistics beside bootstrap and keeps
    // them only at the revision bootstrap's head names. A second proposal at
    // the framed height moves all three to revision 1 together.
    async fn revisions(router: &axum::Router) -> (Value, Vec<Value>, Value) {
        let (_, boot) = get(router, "/api/bootstrap").await;
        let (_, hist) = get(router, "/api/quotes/history?market=MON%2FUSDC&size=1000").await;
        let (_, stats) = get(router, "/api/quotes/stats?market=MON%2FUSDC&size=1000").await;
        assert_eq!(boot["quotes"]["rows"], json!([]), "the head, not a frame");
        let hist = hist.as_array().unwrap().iter().map(|q| q["revision"].clone()).collect();
        (boot["quotes"]["revision"].clone(), hist, stats["revision"].clone())
    }
    assert_eq!(revisions(&router).await, (json!(0), vec![json!(0)], json!(0)));
    for venue in ["bybit", "poe"] {
        let mut replacement = (*answer(venue, 20, vec![row(venue)])).clone();
        replacement.block_ref.hash = [0xee; 32];
        engine.published.send(Arc::new(replacement)).unwrap();
    }
    match next(&mut rx, "quotes").await {
        StreamMessage::Quotes(q) => assert_eq!((q.block, q.revision), (20, Some(1))),
        m => panic!("{m:?}"),
    }
    assert_eq!(revisions(&router).await, (json!(1), vec![json!(1)], json!(1)));

    let (s, volume) = get(&router, "/api/volume").await;
    assert_eq!(s, 200);
    assert_eq!(volume.as_array().unwrap().last().unwrap()["byVenue"]["poe"]["swaps"], 2);
    let (s, gas) = get(&router, "/api/gas").await;
    assert_eq!(s, 200);
    assert_eq!((&gas["days"][0]["utcDay"], &gas["days"][0]["approx"]), (&json!(yesterday), &json!(["poe"])));
    assert_eq!(gas["days"][1]["byVenue"]["poe"]["txs"], 3);
    assert!(gas["days"][1].get("approx").is_none(), "exact gas: {gas}");
    assert_eq!(gas["exactFromUtc"], utc_day(now));
    assert_eq!(gas["approx"], json!([]), "poe's latest day is exact");

    // Served from the last build: the one after the commit, once made.
    until(|| source.leaderboard_encoded(1).is_some_and(|s| total_fills(&s) == 2), "the board to take the commit").await;
    let (s, lb) = get(&router, "/api/leaderboard?days=1").await;
    assert_eq!(s, 200);
    assert_eq!(lb["totalFills"], 2);
    let (s, curves) = get(&router, "/api/markout-curves?days=7").await;
    assert_eq!(s, 200);
    assert_eq!(curves["days"], 7);

    // No ring here: the health says so, with 503 for a deploy's gate.
    let (s, health) = get(&router, "/api/health").await;
    assert_eq!(s, 503);
    assert_eq!(health["status"], "no_ring");
    assert_eq!(health["version"], crate::VERSION, "deploy.sh's gate waits for the release it installed");
    assert!(health["stream"].is_object(), "the router adds the stream's counters");

    // A history repair rewrote stored trades and closed days: the tape is
    // read again and clients are told, once, to reload both.
    store.mark_history("poe", "poe#x:2026-11-01", 1).unwrap();
    source.history_changed(true, true);
    assert!(matches!(next(&mut rx, "fill").await, StreamMessage::FillResync));
    let resync = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let m @ StreamMessage::VolumeResync = rx.recv().await.unwrap() {
                return m;
            }
        }
    })
    .await
    .expect("a volume resync");
    assert!(resync.is_resync());

    let _ = std::fs::remove_dir_all(&dir);
}

/// Stores a block, then announces what it inserted, as the pipeline does.
fn commit(store: &mut Store, committed: &broadcast::Sender<Committed>, b: BlockCommit) {
    let inserted = store.commit_block(&b).unwrap().inserted;
    let trades = b.trades.into_iter().filter(|f| inserted.contains(&f.id)).collect();
    let time_ms = b.timestamp as f64 * 1000.0;
    let c =
        Committed { number: b.number, time_ms, timestamp: b.timestamp, trades: Arc::new(trades), gas: Arc::new(b.gas) };
    committed.send(c).unwrap();
}

/// The source's messages through the first one `last` matches.
async fn through(
    rx: &mut broadcast::Receiver<StreamMessage>,
    last: impl Fn(&StreamMessage) -> bool,
) -> Vec<StreamMessage> {
    let mut seen = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let m = rx.recv().await.unwrap();
            let done = last(&m);
            seen.push(m);
            if done {
                return;
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("not there yet: {seen:?}"));
    seen
}

/// `/api/volume` and `/api/gas` serve what reading the store gives, to the
/// bit, as one task adds blocks in memory, reads again on a new day, takes
/// repairs in turn and recovers a commit stream it fell behind; the stream
/// says what moved. On one thread, so the test decides when the task runs.
#[tokio::test]
async fn volume_and_gas_stay_what_the_store_reads_through_days_repairs_and_lag() {
    let dir = std::env::temp_dir().join(format!("mpamm-source-daily-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("mpamm.db");
    let mut store = Store::open(&db).unwrap();
    // Days ahead of the wall clock: each block's day is today whenever this runs.
    const D1: u64 = 4_070_908_800; // 2099-01-01 00:00:00 UTC
    const D2: u64 = D1 + 86_400;
    let day = |ts: u64| utc_day(ts as f64 * 1000.0);
    let block = |n: u64, ts: u64, usd: &[f64]| BlockCommit {
        number: n,
        hash: format!("0x{n:064x}"),
        timestamp: ts,
        trades: usd
            .iter()
            .enumerate()
            .map(|(i, &u)| fill(&format!("poe-0x{n:x}-{i}"), ts as f64 * 1000.0, u, n))
            .collect(),
        gas: vec![GasAccrual { venue_id: "poe".into(), mon: 0.1, txs: 1 }],
        state: vec![],
    };
    // Estimates migrated before the cutover, and a block from before the start.
    store.set_gas(&day(D1 - 86_400), "poe", VenueGasDaily { mon: 9.0, txs: 30 }, GasMethod::Estimate).unwrap();
    store.commit_block(&block(1, D1, &[0.1])).unwrap();

    let registry = Registry::get();
    let prices = Prices::new(registry, Fees::default());
    let venues: Vec<Arc<dyn Venue>> = vec![Arc::new(mpamm_venues::poe::Poe::default())];
    let engine = Engine::new(venues.clone(), none(), none(), prices.clone(), registry, Duration::from_millis(150));
    let depth =
        Depth::new(venues.clone(), none(), prices.clone(), registry, Duration::from_millis(150), Duration::ZERO);
    let health = health(&prices, &engine, &depth);
    let reads = Arc::new(crate::reads::Reads::new(db.clone(), super::READS));
    let source = ServiceSource::new(registry, venues, prices, depth, health, reads, crate::notes::NoteBuffer::new());
    let router = mpamm_api::router(source.clone());
    assert_eq!(get(&router, "/api/gas").await.0, 503, "not read yet");
    // Four announcements kept: the test can make the task fall behind.
    let (committed, _) = broadcast::channel(4);
    source.start(&engine, committed.subscribe());
    for _ in 0..100 {
        if source.ready() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let mut rx = source.messages();
    let read = |store: &Store, today: &str| {
        (store.volume_days(today).unwrap(), GasResponse::from_days(store.gas_days(today).unwrap().0))
    };
    let served = || (source.volume(), source.gas());
    assert_eq!(served(), read(&store, &utc_day(now_ms() as f64)), "read at the start");
    let (_, gas) = get(&router, "/api/gas").await;
    assert_eq!(gas, serde_json::to_value(source.gas()).unwrap());

    // The first block of a new day reads both series again; the next adds.
    for (n, usd) in [(2, &[0.5][..]), (3, &[0.2, 0.3][..])] {
        commit(&mut store, &committed, block(n, D1, usd));
        let sent = through(&mut rx, |m| matches!(m, StreamMessage::Gas(_))).await;
        assert!(sent.iter().any(|m| matches!(m, StreamMessage::Volume(d) if d.utc_day == day(D1) && d.partial)));
        assert_eq!(served(), read(&store, &day(D1)), "block {n}");
    }
    // Midnight: yesterday's buckets close and today's open.
    commit(&mut store, &committed, block(4, D2, &[1.0]));
    through(&mut rx, |m| matches!(m, StreamMessage::Gas(_))).await;
    assert_eq!(served(), read(&store, &day(D2)));
    assert_eq!(source.volume().iter().map(|d| d.partial).collect::<Vec<_>>(), [false, true]);
    assert_eq!(source.gas().exact_from_utc, Some(day(D1)), "the day after the last estimate");

    // A gas revision re-costs the estimated day: read again per day, and
    // the series' resync once at the end.
    store.set_gas(&day(D1 - 86_400), "poe", VenueGasDaily { mon: 8.5, txs: 30 }, GasMethod::Exact).unwrap();
    source.gas_changed(false);
    source.gas_changed(true);
    let sent = through(&mut rx, StreamMessage::is_resync).await;
    assert!(matches!(sent.last(), Some(StreamMessage::GasResync)));
    assert_eq!(served(), read(&store, &day(D2)));
    assert_eq!(source.gas().exact_from_utc, None, "no estimate left");
    // A history repair rewrites a closed day's volume.
    store.set_volume(&day(D1), "poe", VenueDaily { usd: 7.0, swaps: 7 }).unwrap();
    source.volume_changed();
    source.history_changed(true, false);
    let sent = through(&mut rx, StreamMessage::is_resync).await;
    assert!(matches!(sent.last(), Some(StreamMessage::VolumeResync)));
    assert_eq!(served(), read(&store, &day(D2)));

    // Eight blocks while the task is away: it reads everything again, tells
    // clients to reload all three, and skips the blocks its reads hold.
    for n in 5..=12 {
        commit(&mut store, &committed, block(n, D2, &[0.1]));
    }
    let sent = through(&mut rx, |m| matches!(m, StreamMessage::GasResync)).await;
    let resyncs: Vec<&str> = sent.iter().filter(|m| m.is_resync()).map(StreamMessage::channel).collect();
    assert_eq!(resyncs, ["fill", "volume", "gas"]);
    commit(&mut store, &committed, block(13, D2, &[0.1]));
    through(&mut rx, |m| matches!(m, StreamMessage::Gas(_))).await;
    assert_eq!(served(), read(&store, &day(D2)));
    let tape: Vec<String> = source.recent_fills().into_iter().map(|f| f.id).collect();
    let stored: Vec<String> =
        store.trades_between(0.0, f64::MAX, TAPE, None).unwrap().into_iter().map(|f| f.id).collect();
    assert_eq!(tape, stored, "each trade once, newest first");

    let _ = std::fs::remove_dir_all(&dir);
}

/// A series the source could not read is never served as the history: a
/// client keeps what it loads, and an empty series would stand in for every
/// day. The next block reads it again.
#[tokio::test]
async fn volume_and_gas_the_source_could_not_read_are_not_served_as_ready() {
    let dir = std::env::temp_dir().join(format!("mpamm-source-unread-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("mpamm.db");
    let mut store = Store::open(&db).unwrap();
    // Any failed read at the start stands in for these.
    let rename = |store: &Store, from: &str, to: &str| {
        for table in ["daily_gas", "daily_volume"] {
            store.conn().execute_batch(&format!("ALTER TABLE {table}{from} RENAME TO {table}{to}")).unwrap();
        }
    };
    rename(&store, "", "_away");

    let registry = Registry::get();
    let prices = Prices::new(registry, Fees::default());
    let venues: Vec<Arc<dyn Venue>> = vec![Arc::new(mpamm_venues::poe::Poe::default())];
    let engine = Engine::new(venues.clone(), none(), none(), prices.clone(), registry, Duration::from_millis(150));
    let depth =
        Depth::new(venues.clone(), none(), prices.clone(), registry, Duration::from_millis(150), Duration::ZERO);
    let health = health(&prices, &engine, &depth);
    let reads = Arc::new(crate::reads::Reads::new(db.clone(), super::READS));
    let source = ServiceSource::new(registry, venues, prices, depth, health, reads, crate::notes::NoteBuffer::new());
    let router = mpamm_api::router(source.clone());
    let (committed, _) = broadcast::channel(4);
    source.start(&engine, committed.subscribe());
    for _ in 0..100 {
        if source.ready() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    for uri in ["/api/gas", "/api/volume", "/api/bootstrap?volume=1"] {
        let (status, body) = get(&router, uri).await;
        assert_eq!(status, 503, "{uri}: an unread series served as the history: {body}");
    }
    assert_eq!(get(&router, "/api/bootstrap").await.0, 200, "the rest is ready");

    // The tables are back: the next block reads both series.
    rename(&store, "_away", "");
    const D1: u64 = 4_070_908_800; // 2099-01-01 00:00:00 UTC: today whenever this runs
    let b = BlockCommit {
        number: 1,
        hash: format!("0x{:064x}", 1),
        timestamp: D1,
        trades: vec![fill("poe-0x1-0", D1 as f64 * 1000.0, 2.5, 1)],
        gas: vec![GasAccrual { venue_id: "poe".into(), mon: 0.25, txs: 1 }],
        state: vec![],
    };
    commit(&mut store, &committed, b);
    until(|| source.volume_ready() && source.gas_ready(), "the series read again").await;
    let today = utc_day(D1 as f64 * 1000.0);
    let volume = serde_json::to_value(store.volume_days(&today).unwrap()).unwrap();
    assert_eq!(get(&router, "/api/volume").await, (200, volume));
    let gas = serde_json::to_value(GasResponse::from_days(store.gas_days(&today).unwrap().0)).unwrap();
    assert_eq!(get(&router, "/api/gas").await, (200, gas));
    let _ = std::fs::remove_dir_all(&dir);
}

/// `n` trades over the last 40 days, of every kind the aggregations tell
/// apart: venues, markets, pools, takers and categories, missing and full
/// marks, approximate prices, and two-leg transactions sharing a timestamp.
fn history(now: f64, n: u64) -> Vec<Fill> {
    let span = 40.0 * 86_400_000.0;
    let categories = [FillCategory::Direct, FillCategory::Router, FillCategory::Agg, FillCategory::Mev];
    (0..n)
        .map(|i| {
            let (tx, venue) = (i / 2, ["poe", "btr", "metric"][(i % 3) as usize]);
            let ts = (now - span + tx as f64 * span * 2.0 / n as f64).floor();
            let mut f = fill(&format!("{venue}-0x{tx:x}-{}", i % 2), ts, 10.0 + (i * 37 % 1000) as f64 * 1.5, tx);
            f.venue_id = venue.into();
            f.tx_hash = format!("0x{tx:x}");
            f.market = ["MON/USDC", "MON/USDT0", "BTC/USDT0"][(i / 3 % 3) as usize].into();
            f.pool = format!("pool-{}", i % 5);
            f.to = format!("0x{:02x}…ff", i % 7);
            f.category = categories[(i % 4) as usize];
            f.side = if i / 4 % 2 == 0 { Side::Buy } else { Side::Sell };
            f.px_approx = i % 11 == 0;
            f.markouts_bps = (0..5)
                .map(|h| ((i + h) % 4 != 0).then(|| ((i * 7919 + h * 104_729) % 2000) as f64 / 37.0 - 27.0))
                .collect();
            f
        })
        .collect()
}

fn curve(i: usize) -> Vec<f64> {
    (0..14).map(|k| ((i + k) % 9) as f64 * 0.37 - 1.1).collect()
}

/// A window aggregated from its trades read in full (`trades_oldest_first`,
/// `trades_with_curves`) through the slice API. The builders are the same
/// either way, so this checks what the service's streamed reads feed them
/// (the narrow scans, and the shown swaps read by id in the same read);
/// the aggregations' own answers are `analytics/tests/parity.rs`'s.
fn read_in_full(store: &Store, agg: Agg, days: u32, now: f64) -> Vec<u8> {
    let since = now - f64::from(days) * 86_400_000.0;
    match agg {
        Agg::Leaderboard => {
            let fills = store.trades_oldest_first(since, f64::MAX).unwrap();
            let rows: Vec<LbRow> = fills.iter().filter(|f| !f.px_approx).map(LbRow::from).collect();
            let lb = compute_leaderboard(&rows, days, now, |ids| {
                fills.iter().filter(|f| ids.contains(&f.id)).cloned().collect()
            });
            serde_json::to_vec(&lb).unwrap()
        }
        Agg::Curves => {
            let rows: Vec<CurveRow> = store
                .trades_with_curves(since, f64::MAX)
                .unwrap()
                .into_iter()
                .map(|(f, c)| CurveRow::from_fill(&f, c))
                .collect();
            serde_json::to_vec(&compute_markout_curves(&rows, days, now)).unwrap()
        }
    }
}

/// The source over a store on disk, poe its only venue, its warmer timed by
/// `warming`.
fn source_on(db: &std::path::Path, warming: Warming) -> (Arc<ServiceSource>, Arc<Engine>) {
    let registry = Registry::get();
    let prices = Prices::new(registry, Fees::default());
    let venues: Vec<Arc<dyn Venue>> = vec![Arc::new(mpamm_venues::poe::Poe::default())];
    let engine = Engine::new(venues.clone(), none(), none(), prices.clone(), registry, Duration::from_millis(150));
    let depth =
        Depth::new(venues.clone(), none(), prices.clone(), registry, Duration::from_millis(150), Duration::ZERO);
    let health = health(&prices, &engine, &depth);
    let reads = Arc::new(crate::reads::Reads::new(db.to_path_buf(), super::READS));
    let mut source =
        ServiceSource::new(registry, venues, prices, depth, health, reads, crate::notes::NoteBuffer::new());
    Arc::get_mut(&mut source).expect("not shared yet").warming = warming;
    (source, engine)
}

/// A store on disk holding `history`, curves taken for two trades in three.
fn stored_history(name: &str, now: f64) -> (std::path::PathBuf, Store) {
    let dir = std::env::temp_dir().join(format!("mpamm-source-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut store = Store::open(&dir.join("mpamm.db")).unwrap();
    let trades = history(now, 600);
    store.insert_trades(&trades, |t| utc_day(t.ts)).unwrap();
    for (i, f) in trades.iter().enumerate().filter(|(i, _)| i % 3 != 0) {
        store.set_curve(&f.id, &curve(i)).unwrap();
    }
    (dir, store)
}

/// Every window's aggregations are served from their last build, never
/// computed on a request, and are bit for bit what reading every trade in
/// full computes. A window is rebuilt when what is under it changes
/// (trades both, marks the boards, curves the curves), not before its
/// cadence (the 30-day ones serve their build meanwhile), and every window
/// at once after a history repair.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_aggregations_stay_warm_and_follow_the_store() {
    let now = now_ms() as f64;
    let (dir, mut store) = stored_history("warm", now);
    let (source, engine) = source_on(&dir.join("mpamm.db"), eager());
    let (committed, _) = broadcast::channel(16);
    source.start(&engine, committed.subscribe());
    let router = mpamm_api::router(source.clone());
    let snap = |agg, w: usize| source.encoded(agg, LEADERBOARD_WINDOW_DAYS[w]).unwrap();
    let all = || WARM_ORDER.map(|(agg, w)| source.encoded(agg, LEADERBOARD_WINDOW_DAYS[w]));
    until(|| source.ready() && all().iter().all(Option::is_some), "every window warm").await;
    let same_as_read_in_full = |store: &Store| {
        for (agg, w) in WARM_ORDER {
            let s = snap(agg, w);
            let days = LEADERBOARD_WINDOW_DAYS[w];
            assert!(s.json[..] == read_in_full(store, agg, days, s.generated_at)[..], "{agg:?} over {days} day(s)");
        }
    };
    same_as_read_in_full(&store);
    let totals = [0, 1, 2].map(|w| total_fills(&snap(Agg::Leaderboard, w)));
    assert!(totals[0] > 0 && totals[0] < totals[1] && totals[1] < totals[2], "{totals:?}");

    // A request gets the build as it is: its encodings and tag, and the
    // window keeps that build (a request that computed would replace it).
    let lb30 = snap(Agg::Leaderboard, 2);
    for (accept, body) in [("identity", &lb30.json), ("br", &lb30.br), ("gzip", &lb30.gzip)] {
        let (status, etag, got) = raw(&router, "/api/leaderboard?days=30", accept).await;
        assert_eq!((status, etag.as_str(), &got), (200, lb30.etag.to_str().unwrap(), body), "{accept}");
    }
    let (_, manifest) = get(&router, "/api/leaderboard/publication?days=30").await;
    assert_eq!(manifest["url"], format!("/api/analytics/{}.json", lb30.sha256));
    let cv30 = snap(Agg::Curves, 2);
    let (_, etag, got) = raw(&router, "/api/markout-curves?days=30", "br").await;
    assert_eq!((etag.as_str(), &got), (cv30.etag.to_str().unwrap(), &cv30.br));
    assert!(Arc::ptr_eq(&snap(Agg::Leaderboard, 2), &lb30) && Arc::ptr_eq(&snap(Agg::Curves, 2), &cv30));

    // A committed trade: the 1- and 7-day windows take it; the 30-day ones
    // serve the build they have until their cadence.
    let before = [0, 1].map(|w| (snap(Agg::Leaderboard, w), snap(Agg::Curves, w)));
    let moved = |was: &[(Arc<EncodedSnapshot>, Arc<EncodedSnapshot>); 2], agg| {
        was.iter().enumerate().all(|(w, (lb, cv))| {
            let was = if agg == Agg::Leaderboard { lb } else { cv };
            !Arc::ptr_eq(&snap(agg, w), was)
        })
    };
    let t = fill("poe-0xfeed-0", now - 1_000.0, 250.0, 7);
    let block = BlockCommit {
        number: 7,
        hash: format!("0x{:064x}", 7),
        timestamp: (now / 1000.0) as u64,
        trades: vec![t.clone()],
        gas: vec![],
        state: vec![],
    };
    commit(&mut store, &committed, block);
    until(|| moved(&before, Agg::Leaderboard) && moved(&before, Agg::Curves), "the trade in the short windows").await;
    assert_eq!([0, 1].map(|w| total_fills(&snap(Agg::Leaderboard, w))), [totals[0] + 1, totals[1] + 1]);
    assert!(Arc::ptr_eq(&snap(Agg::Leaderboard, 2), &lb30) && Arc::ptr_eq(&snap(Agg::Curves, 2), &cv30));
    let (_, etag, _) = raw(&router, "/api/leaderboard?days=30", "br").await;
    assert_eq!(etag, lb30.etag.to_str().unwrap(), "stale while it revalidates");

    // Its marks age: the boards move, the curves don't (they are rebuilt
    // after the 1-day board in a pass, so they would have by now).
    let before = [0, 1].map(|w| (snap(Agg::Leaderboard, w), snap(Agg::Curves, w)));
    let marks = vec![Some(-40.25), Some(3.0), Some(-7.5), Some(12.0), None];
    store.set_markouts(&t.id, &marks).unwrap();
    source.on_markouts(&[(t.id.clone(), marks)]);
    until(|| moved(&before, Agg::Leaderboard), "the marks in the boards").await;
    assert!(before.iter().enumerate().all(|(w, (_, cv))| Arc::ptr_eq(&snap(Agg::Curves, w), cv)));

    // Its curve is taken: the curves move, the boards don't.
    let before = [0, 1].map(|w| (snap(Agg::Leaderboard, w), snap(Agg::Curves, w)));
    store.set_curve(&t.id, &curve(5)).unwrap();
    source.on_curves();
    until(|| moved(&before, Agg::Curves), "the curve in the curves").await;
    assert!(before.iter().enumerate().all(|(w, (lb, _))| Arc::ptr_eq(&snap(Agg::Leaderboard, w), lb)));
    let coverage =
        |w| serde_json::from_slice::<Value>(&snap(Agg::Curves, w).json).unwrap()["coverage"]["poe"]["fills"].clone();
    assert_ne!(coverage(1), Value::Null);

    // A repair rebuilds every window at once, the 30-day ones too.
    let before = WARM_ORDER.map(|(agg, w)| snap(agg, w));
    source.history_changed(true, true);
    until(
        || WARM_ORDER.iter().zip(&before).all(|(&(agg, w), was)| !Arc::ptr_eq(&snap(agg, w), was)),
        "every window rebuilt",
    )
    .await;
    assert_eq!(total_fills(&snap(Agg::Leaderboard, 2)), totals[2] + 1);
    same_as_read_in_full(&store);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A window the warmer can't rebuild keeps answering from its last build,
/// and `/api/health` shows it ageing: `aggregation_stale` once it is
/// `STALE_ROLLS` rolls old (before a first build, once the service is), gone
/// with the next build that succeeds. Builds fail while the trades table is
/// renamed away; the 1-day board rolls every 150 ms, the rest hourly.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_window_that_fails_to_rebuild_ages_into_an_alert() {
    let now = now_ms() as f64;
    let (dir, store) = stored_history("stale", now);
    let hourly = Cadence { fresh: Duration::from_secs(3600), roll: Duration::from_secs(3600) };
    let mut warming = Warming { tick: Duration::from_millis(10), leaderboard: [hourly; 3], curves: [hourly; 3] };
    warming.leaderboard[0] = Cadence { fresh: Duration::ZERO, roll: Duration::from_millis(150) };
    let (source, engine) = source_on(&dir.join("mpamm.db"), warming);
    let router = mpamm_api::router(source.clone());
    let stale = || -> Vec<String> {
        let alerts = source.health()["alerts"].as_array().unwrap().clone();
        alerts.iter().filter(|a| a["code"] == "aggregation_stale").map(|a| a["msg"].as_str().unwrap().into()).collect()
    };
    let away = || store.conn().execute_batch("ALTER TABLE trades RENAME TO trades_away").unwrap();
    let back = || store.conn().execute_batch("ALTER TABLE trades_away RENAME TO trades").unwrap();

    // No build from the start: the board's age counts from the service's.
    away();
    let (committed, _) = broadcast::channel(16);
    source.start(&engine, committed.subscribe());
    until(|| !stale().is_empty(), "the alert before a first build").await;
    let msgs = stale();
    assert!(msgs.len() == 1 && msgs[0].starts_with("aggregation Leaderboard over 1 day(s): no build in "), "{msgs:?}");
    assert_eq!(source.health()["aggregationAgeMs"]["leaderboard"]["1"], Value::Null);
    back();
    until(|| stale().is_empty(), "a first build").await;

    // Built, then failing: the route answers from the last build while its
    // age passes three rolls; the windows never built show none.
    away();
    until(|| !stale().is_empty(), "the alert on an old build").await;
    let msgs = stale();
    assert!(msgs.len() == 1 && msgs[0].starts_with("aggregation Leaderboard over 1 day(s): last built "), "{msgs:?}");
    let ages = source.health()["aggregationAgeMs"].clone();
    // Past 450 ms when the alert fired; whole milliseconds here, so 450 too.
    assert!(ages["leaderboard"]["1"].as_u64().unwrap() >= 450, "{ages}");
    assert_eq!((&ages["leaderboard"]["30"], &ages["curves"]["1"]), (&Value::Null, &Value::Null));
    let served = source.leaderboard_encoded(1).unwrap();
    let (status, body) = get(&router, "/api/leaderboard?days=1").await;
    assert_eq!((status, &body["generatedAt"]), (200, &json!(served.generated_at)));
    back();
    until(|| stale().is_empty(), "a build again").await;
    assert!(source.leaderboard_encoded(1).unwrap().generated_at > served.generated_at);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A request before a window's first build waits for one and keeps it:
/// the next is served from it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_before_a_windows_first_build_makes_it() {
    let now = now_ms() as f64;
    let (dir, _store) = stored_history("cold", now);
    // Not started: no warmer.
    let (source, _engine) = source_on(&dir.join("mpamm.db"), WARMING);
    source.ready.store(true, Ordering::Relaxed);
    let router = mpamm_api::router(source.clone());
    assert!(WARM_ORDER.iter().all(|&(agg, w)| source.encoded(agg, LEADERBOARD_WINDOW_DAYS[w]).is_none()));
    for path in ["/api/leaderboard?days=7", "/api/markout-curves?days=7"] {
        let (status, etag, body) = raw(&router, path, "identity").await;
        assert_eq!(status, 200);
        let agg = if path.contains("curves") { Agg::Curves } else { Agg::Leaderboard };
        let kept = source.encoded(agg, 7).expect("the request's build is kept");
        assert_eq!((&body, etag.as_str()), (&kept.json, kept.etag.to_str().unwrap()), "{path}");
        let (_, _, again) = raw(&router, path, "br").await;
        assert_eq!(again, kept.br, "{path}: served from the build");
        assert!(Arc::ptr_eq(&source.encoded(agg, 7).unwrap(), &kept));
    }
    // The publication of a window no build has made yet names the revision
    // its build is then kept under.
    let (_, manifest) = get(&router, "/api/leaderboard/publication?days=1").await;
    let kept = source.leaderboard_encoded(1).expect("kept");
    assert_eq!(manifest["url"], format!("/api/analytics/{}.json", kept.sha256));
    assert_eq!(get(&router, "/api/leaderboard/publication?days=1").await.1, manifest);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_rpc_chip_names_the_node_the_hosted_fallback_or_down() {
    let on = |since| crate::fallback::FallbackView {
        active: true,
        since_ms: Some(since),
        reason: Some("local node quiet".into()),
        hot_head: 0,
        fed: 0,
        entered: 1,
    };
    let off = crate::fallback::FallbackView { active: false, since_ms: None, reason: None, ..on(0) };
    let ok = rpc_status(None, 400);
    assert_eq!((ok.active.as_str(), ok.degraded, ok.down, ok.degraded_since_ts), ("node", false, false, None));
    assert_eq!(rpc_status(Some(&off), 400), ok, "fallback configured but off is the node");
    let hosted = rpc_status(Some(&on(1_700_000_000_000)), 400);
    assert_eq!(
        (hosted.active.as_str(), hosted.degraded, hosted.down, hosted.degraded_since_ts),
        ("hosted", true, false, Some(1_700_000_000_000.0))
    );
    assert!(rpc_status(None, 5_001).down, "no block for over 5 s");
    assert!(rpc_status(Some(&on(1)), 5_001).down, "the hosted node stalled too");
    assert!(!rpc_status(None, 5_000).down);
}

#[test]
fn the_tail_shows_only_past_two_minutes_and_is_held_only_without_progress() {
    // Finality's ~3 blocks: live, no tail on the state.
    let t = tail_status(1_000, 1_003, 0, 1);
    assert_eq!((t.lag_blocks, t.lag_ms, t.held), (3, 1_200.0, false));
    assert!(t.lag_ms <= TAIL_LAG_SHOWN_MS);
    // Catching up after an outage: shown, not held while commits flow.
    let now = 10_000_000;
    let t = tail_status(1_000, 1_400, now - 1_000, now);
    assert!(t.lag_ms > TAIL_LAG_SHOWN_MS && !t.held);
    // Nothing committed for over two minutes while behind: held.
    let t = tail_status(1_000, 1_400, now - 130_000, now);
    assert!(t.held);
}

/// A venue that quotes MON/USDC at the frame's mid, at every size, and
/// counts its calls.
struct DepthStub(std::sync::atomic::AtomicUsize);

#[async_trait]
impl Venue for DepthStub {
    fn id(&self) -> &str {
        "stub"
    }
    fn meta(&self) -> Vec<VenueMeta> {
        let mut m = mpamm_pricing::reference_venues(&Fees::default()).remove(0);
        m.id = "stub".into();
        vec![m]
    }
    async fn discover(&self, _: &mpamm_core::ChainCx<'_>) -> Result<(), mpamm_core::VenueError> {
        Ok(())
    }
    fn watch(&self) -> Result<mpamm_ring::WatchSet, mpamm_core::VenueError> {
        Ok(mpamm_ring::WatchSet::default())
    }
    fn decode(
        &self,
        _: &mpamm_core::DecodeCx<'_>,
        _: &mpamm_core::FinalBlock,
    ) -> Result<Vec<Fill>, mpamm_core::VenueError> {
        Ok(vec![])
    }
    fn markets(&self) -> Vec<String> {
        vec!["MON/USDC".into()]
    }
    async fn quote(
        &self,
        cx: &mpamm_core::QuoteCx<'_>,
        sizes: &[f64],
    ) -> Result<Vec<QuoteRow>, mpamm_core::VenueError> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let mid = cx.pricer.pair_mid("MON/USDC");
        Ok(sizes
            .iter()
            .map(|&size| QuoteRow { size_usd: size, bid_px: mid * 0.9998, ask_px: mid * 1.0002, ..row("stub") })
            .collect())
    }
}

/// The next SSE event's text.
async fn event(sse: &mut Body) -> String {
    let f = tokio::time::timeout(Duration::from_secs(5), sse.frame()).await.expect("an event").unwrap().unwrap();
    String::from_utf8(f.into_data().unwrap().to_vec()).unwrap()
}

/// The JSON of a `data:` event.
fn data(event: &str) -> &str {
    event.strip_prefix("data: ").and_then(|e| e.strip_suffix("\n\n")).expect("a data event")
}

/// The source's depth behind the real router: nothing computed until a
/// viewer opens the SSE stream, a curve per executed block while it is
/// open, the same string on REST, and no work once it closes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn depth_curves_follow_a_viewer_through_the_router() {
    let dir = std::env::temp_dir().join(format!("mpamm-source-depth-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("mpamm.db");
    drop(Store::open(&db).unwrap());

    let registry = Registry::get();
    let prices = Prices::new(registry, Fees::default());
    let now = mpamm_pricing::feeds::now_ms();
    for (sym, mid) in [("MONUSDT", 0.03), ("USDCUSDT", 1.0)] {
        prices.feeds.bybit.touch(now);
        prices.feeds.bybit.update(sym, now, |s| {
            s.book.set(mpamm_pricing::Side::Sell, mid * 0.9999, 1e9);
            s.book.set(mpamm_pricing::Side::Buy, mid * 1.0001, 1e9);
            (s.best_bid, s.best_ask) = (mid * 0.9999, mid * 1.0001);
        });
    }
    let stub = Arc::new(DepthStub(Default::default()));
    let calls = || stub.0.load(std::sync::atomic::Ordering::SeqCst);
    let venues: Vec<Arc<dyn Venue>> = vec![stub.clone()];
    let engine = Engine::new(vec![], none(), none(), prices.clone(), registry, Duration::from_millis(150));
    let depth =
        Depth::new(venues.clone(), none(), prices.clone(), registry, Duration::from_millis(150), Duration::ZERO);
    let health = health(&prices, &engine, &depth);
    let source = ServiceSource::new(
        registry,
        venues,
        prices.clone(),
        depth.clone(),
        health,
        Arc::new(crate::reads::Reads::new(db, super::READS)),
        crate::notes::NoteBuffer::new(),
    );
    let (committed, _) = broadcast::channel(16);
    source.start(&engine, committed.subscribe());
    let router = mpamm_api::router(source.clone());
    let block = |n: u64| mpamm_core::BlockRef { number: n, id: [n as u8; 32], hash: [n as u8; 32] };

    depth.on_executed(block(20));
    let (s, body) = get(&router, "/api/depth?market=MON%2FUSDC").await;
    assert_eq!((s, &body["error"]), (503, &Value::from("depth warming")), "REST never starts a computation");
    assert_eq!(get(&router, "/api/depth?market=NOPE").await.0, 400);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(calls(), 0);

    let req = Request::get("/api/depth/stream?market=MON%2FUSDC").body(Body::empty()).unwrap();
    let res = router.clone().oneshot(req).await.unwrap();
    assert_eq!(res.headers()["content-type"], "text/event-stream");
    let mut sse = res.into_body();
    assert_eq!(event(&mut sse).await, "retry: 1000\n\n");
    // The viewer is the demand: the market is computed at the current block.
    let first = event(&mut sse).await;
    let snap: Value = serde_json::from_str(data(&first)).unwrap();
    assert_eq!((snap["market"].as_str(), snap["asOfBlock"].as_u64()), (Some("MON/USDC"), Some(20)));
    let curves: Vec<&str> = snap["venues"].as_array().unwrap().iter().map(|c| c["venueId"].as_str().unwrap()).collect();
    assert_eq!(curves, ["stub", "bybit"]);
    assert_eq!(snap["venues"][0]["points"].as_array().unwrap().len(), 25);
    assert_eq!(snap["missingVenues"], Value::Array(vec![]));
    assert_eq!(calls(), 1);

    let req = Request::get("/api/depth?market=MON%2FUSDC").body(Body::empty()).unwrap();
    let rest = router.clone().oneshot(req).await.unwrap().into_body().collect().await.unwrap().to_bytes();
    assert_eq!(rest, data(&first).as_bytes(), "REST serves the same serialized snapshot");
    let (_, health) = get(&router, "/api/health").await;
    assert_eq!(health["depth"]["markets"], serde_json::json!(["MON/USDC"]));

    depth.on_executed(block(21));
    let snap: Value = serde_json::from_str(data(&event(&mut sse).await)).unwrap();
    assert_eq!(snap["asOfBlock"], 21, "a curve per executed block while watched");

    drop(sse);
    for _ in 0..100 {
        if depth.demanded().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(depth.demanded().is_empty(), "closing the stream releases the demand");
    depth.on_executed(block(22));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(calls(), 2, "no viewer, no work");
    let (s, last) = get(&router, "/api/depth?market=MON%2FUSDC").await;
    assert_eq!((s, &last["asOfBlock"]), (200, &Value::from(21)), "the last curve stays readable");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Quotes MON/USDC and BTC/USDC, those its frame has a mid for, at every
/// size it is asked; each row's spread and fee are the number of rows its
/// job returned, which tells a frame job's rows from a background job's.
struct Matrix;

#[async_trait]
impl Venue for Matrix {
    fn id(&self) -> &str {
        "matrix"
    }
    fn meta(&self) -> Vec<VenueMeta> {
        let mut m = mpamm_pricing::reference_venues(&Fees::default()).remove(0);
        m.id = "matrix".into();
        vec![m]
    }
    async fn discover(&self, _: &mpamm_core::ChainCx<'_>) -> Result<(), mpamm_core::VenueError> {
        Ok(())
    }
    fn watch(&self) -> Result<mpamm_ring::WatchSet, mpamm_core::VenueError> {
        Ok(mpamm_ring::WatchSet::default())
    }
    fn decode(
        &self,
        _: &mpamm_core::DecodeCx<'_>,
        _: &mpamm_core::FinalBlock,
    ) -> Result<Vec<Fill>, mpamm_core::VenueError> {
        Ok(vec![])
    }
    fn markets(&self) -> Vec<String> {
        vec!["MON/USDC".into(), "BTC/USDC".into()]
    }
    async fn quote(
        &self,
        cx: &mpamm_core::QuoteCx<'_>,
        sizes: &[f64],
    ) -> Result<Vec<QuoteRow>, mpamm_core::VenueError> {
        let markets: Vec<String> = self.markets().into_iter().filter(|m| cx.pricer.pair_mid(m) > 0.0).collect();
        let n = (markets.len() * sizes.len()) as f64;
        Ok(markets
            .iter()
            .flat_map(|m| {
                sizes.iter().map(move |&size| QuoteRow {
                    market: m.clone(),
                    size_usd: size,
                    spread_bps: n,
                    fee_bps: n,
                    ..row("matrix")
                })
            })
            .collect())
    }
}

/// A block's frame carries the watched selections alone: the background's
/// rows reach the full matrix (`/api/quotes`, `/api/markets`), the history
/// (`/api/quotes/history`, `/stats`) and the snapshot of a quote topic
/// opened on a selection no frame carried, never a frame. Demand taken
/// through the source joins the next frame, and each change of a venue's
/// background share is a note.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn background_answers_reach_the_matrix_the_history_and_topic_snapshots_but_never_a_frame() {
    let dir = std::env::temp_dir().join(format!("mpamm-source-phases-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("mpamm.db");
    drop(Store::open(&db).unwrap());

    let registry = Registry::get();
    let prices = Prices::new(registry, Fees::default());
    let now = mpamm_pricing::feeds::now_ms();
    for (ex, sym, mid) in [
        (&prices.feeds.bybit, "MONUSDT", 0.03),
        (&prices.feeds.bybit, "USDCUSDT", 1.0),
        (&prices.feeds.binance, "BTCUSDT", 90_000.0),
        (&prices.feeds.binance, "USDCUSDT", 1.0),
    ] {
        ex.touch(now);
        ex.update(sym, now, |s| {
            s.book.set(mpamm_pricing::Side::Sell, mid * 0.9999, 1e9);
            s.book.set(mpamm_pricing::Side::Buy, mid * 1.0001, 1e9);
            (s.best_bid, s.best_ask) = (mid * 0.9999, mid * 1.0001);
        });
    }
    let venues: Vec<Arc<dyn Venue>> = vec![Arc::new(Matrix)];
    let engine = Engine::new(venues.clone(), none(), none(), prices.clone(), registry, Duration::from_millis(150));
    let depth =
        Depth::new(venues.clone(), none(), prices.clone(), registry, Duration::from_millis(150), Duration::ZERO);
    let health = health(&prices, &engine, &depth);
    let reads = Arc::new(crate::reads::Reads::new(db, super::READS));
    let source = ServiceSource::new(registry, venues, prices, depth, health, reads, crate::notes::NoteBuffer::new());
    let (committed, _) = broadcast::channel(16);
    let mut rx = source.messages();
    source.start(&engine, committed.subscribe());
    let router = mpamm_api::router(source.clone());
    let block = |n: u64| mpamm_core::BlockRef { number: n, id: [n as u8; 32], hash: [n as u8; 32] };
    let legs = |q: &QuoteSnapshot| -> Vec<(String, f64)> {
        q.rows.iter().filter(|r| r.venue_id == "matrix").map(|r| (r.market.clone(), r.size_usd)).collect()
    };
    let leg = |m: &str, s: f64| (m.to_string(), s);
    let (_, health) = get(&router, "/api/health").await;
    assert!(health.get("quoteFrame").is_none(), "no quoteFrame before the first frame: {health}");

    // Nobody watches: the frame is the opening selection alone.
    engine.on_executed(block(20), 0);
    let StreamMessage::Quotes(f) = next(&mut rx, "quotes").await else { unreachable!() };
    assert_eq!((f.block, legs(&f)), (20, vec![leg("MON/USDC", 1000.0)]));
    // Health serves the newest frame's block and telemetry, as health_body
    // does: its watched jobs' time, each venue's, and none missed.
    let (_, health) = get(&router, "/api/health").await;
    let mut want = serde_json::to_value(f.frame.as_ref().expect("a frame's telemetry")).unwrap();
    want.as_object_mut().unwrap().insert("block".into(), json!(20));
    // Read back from text as the body was: serde_json can land a float an ulp off.
    let want: Value = serde_json::from_str(&want.to_string()).unwrap();
    assert_eq!(health["quoteFrame"], want);
    assert!(health["quoteFrame"]["adapterMs"]["matrix"].is_number());
    assert_eq!(health["quoteFrame"]["missingVenues"], json!([]));
    // Then the background quotes both markets at every size, and its rows
    // join the block's frame in the history.
    let has_background =
        || source.quote_history("BTC/USDC", 100.0).iter().any(|q| q.rows.iter().any(|r| r.venue_id == "matrix"));
    until(has_background, "the background's rows in the history").await;
    let (_, hist) = get(&router, "/api/quotes/history?market=BTC%2FUSDC&size=100").await;
    let points: Vec<(u64, f64)> = hist
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|q| {
            let block = q["block"].as_u64().unwrap();
            q["rows"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|r| r["venueId"] == "matrix")
                .map(move |r| (block, r["spreadBps"].as_f64().unwrap()))
        })
        .collect();
    assert_eq!(points, [(20, 8.0)]);
    // The compact history reads the frame, every selection's rows in it, in
    // place: the full history's frames, compacted.
    for (market, size) in [("BTC/USDC", 100.0), ("MON/USDC", 1000.0)] {
        let compact = source.compact_quote_history(market, size);
        assert!(compact.frames.iter().any(|f| f.rows.iter().any(|r| r.venue_id == "matrix")), "{market}");
        assert_eq!(compact, CompactQuoteHistory::new(&source.quote_history(market, size)), "{market}");
    }
    let (_, stats) = get(&router, "/api/quotes/stats?market=BTC%2FUSDC&size=100").await;
    let mine = stats["rows"].as_array().unwrap().iter().find(|r| r["venueId"] == "matrix").expect("its spread counts");
    assert_eq!((mine["n"].as_u64(), mine["p50"].as_f64()), (Some(1), Some(8.0)));
    // The full matrix: every leg under the newest frame's head, the frame's
    // row where both phases have one.
    let (s, quotes) = get(&router, "/api/quotes").await;
    assert_eq!((s, &quotes["block"]), (200, &Value::from(20)));
    let rows: Vec<QuoteRow> = serde_json::from_value(quotes["rows"].clone()).unwrap();
    let matrix: Vec<(&str, f64, f64)> =
        rows.iter().filter(|r| r.venue_id == "matrix").map(|r| (r.market.as_str(), r.size_usd, r.fee_bps)).collect();
    let want: Vec<(&str, f64, f64)> = ["MON/USDC", "BTC/USDC"]
        .into_iter()
        .flat_map(|m| {
            registry.sizes_usd.iter().map(move |&s| (m, s, if (m, s) == ("MON/USDC", 1000.0) { 1.0 } else { 8.0 }))
        })
        .collect();
    assert_eq!(matrix, want);
    assert_eq!(rows[0].venue_id, "matrix", "the venues before the exchanges");
    let (_, markets) = get(&router, "/api/markets?market=BTC%2FUSDC&size=100").await;
    let venues: Vec<&str> =
        markets["quotes"]["rows"].as_array().unwrap().iter().map(|r| r["venueId"].as_str().unwrap()).collect();
    assert_eq!(venues, ["matrix", "binance"]);
    // None of it made a frame: the frame was the block's only message.
    let frames: Vec<u64> = std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|m| match m {
            StreamMessage::Quotes(q) => Some(q.block),
            _ => None,
        })
        .collect();
    assert!(frames.is_empty(), "{frames:?}");

    // A tab opening that selection, which no frame carried, starts from
    // every venue's latest row, the background's and the exchange's, under
    // the newest frame's head: an empty snapshot would leave a gap in every
    // venue's line. Closing the tab releases the selection's demand.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = router.clone();
    tokio::spawn(async move { axum::serve(listener, app).await });
    let mut req = format!("ws://{addr}/stream").into_client_request().unwrap();
    req.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static("mpamm.v2.json"));
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    let topic = json!({ "channel": "quotes", "market": "BTC/USDC", "sizeUsd": 100, "baseline": false });
    ws.send(Message::text(json!({ "type": "subscribe", "topics": [topic] }).to_string())).await.unwrap();
    let first = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Message::Text(t) = ws.next().await.expect("open").expect("a message") {
                let m: Value = serde_json::from_str(&t).unwrap();
                if m["message"]["ch"] == "quotes" {
                    return m;
                }
            }
        }
    })
    .await
    .expect("the topic's snapshot");
    let q = &first["message"]["data"];
    assert_eq!((&first["snapshot"], &q["block"]), (&json!(true), &json!(20)));
    let rows: Vec<QuoteRow> = serde_json::from_value(q["rows"].clone()).unwrap();
    let venues: Vec<(&str, &str, f64)> =
        rows.iter().map(|r| (r.venue_id.as_str(), r.market.as_str(), r.size_usd)).collect();
    assert_eq!(venues, [("binance", "BTC/USDC", 100.0), ("matrix", "BTC/USDC", 100.0)]);
    assert_eq!(rows[1].spread_bps, 8.0, "the background's row");
    ws.close(None).await.unwrap();
    let opening = (vec!["MON/USDC".to_string()], vec![1000.0]);
    until(|| engine.watched() == opening, "the closed tab's demand released").await;

    // A selection watched through the source joins the next block's frame,
    // the watched markets at the watched sizes, until released.
    let held = source.watch_quotes("BTC/USDC", 100.0);
    engine.on_executed(block(21), 0);
    let StreamMessage::Quotes(f) = next(&mut rx, "quotes").await else { unreachable!() };
    let want = [leg("MON/USDC", 100.0), leg("MON/USDC", 1000.0), leg("BTC/USDC", 100.0), leg("BTC/USDC", 1000.0)];
    assert_eq!((f.block, legs(&f)), (21, want.to_vec()));
    drop(held);
    assert_eq!(engine.watched(), opening);

    // A change of a venue's share is a note, a warning when the share
    // shrinks.
    engine.rotation_changes.send(RotationChange { venue: "matrix".into(), from: 1, to: 2 }).unwrap();
    until(|| source.notes.has("quote_rotation", "each background job quotes 1/2 of its markets (was 1/1)"), "the note")
        .await;
    let (_, markets) = get(&router, "/api/markets?quotes=0").await;
    let note = markets["state"]["notes"].as_array().unwrap().iter().find(|n| n["code"] == "quote_rotation").cloned();
    let note = note.expect("served on REST");
    assert_eq!((&note["level"], &note["venue"]), (&json!("warn"), &json!("matrix")));
    let _ = std::fs::remove_dir_all(&dir);
}
