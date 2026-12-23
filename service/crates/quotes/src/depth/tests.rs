use std::sync::atomic::{AtomicUsize, Ordering};

use async_trait::async_trait;
use mpamm_chain::{Rpc, RpcExecutor};
use mpamm_core::{ChainCx, DecodeCx, FinalBlock, VenueError};
use mpamm_pricing::Fees;
use mpamm_ring::WatchSet;
use mpamm_types::{Fill, ThemeColor, VenueKind, VenueMeta, VenueRole};
use serde_json::Value;

use super::*;

/// A venue that quotes, after `delay`, every market of its own the frame
/// has a mid for (as real venues do), filling in full up to `full_to`; it
/// records what each call saw.
struct Stub {
    id: &'static str,
    markets: Vec<&'static str>,
    delay: Duration,
    fail: bool,
    /// The largest size it fills in full.
    full_to: f64,
    calls: AtomicUsize,
    /// Per call: the block, and the markets it had a mid for.
    seen: parking_lot::Mutex<Vec<(u64, Vec<String>)>>,
    /// Per call: when it came, ms after the stub was made.
    at: parking_lot::Mutex<Vec<u64>>,
    born: tokio::time::Instant,
}

impl Stub {
    fn new(id: &'static str, markets: &[&'static str], delay_ms: u64, fail: bool) -> Arc<Self> {
        Self::filling_to(id, markets, delay_ms, fail, 100_000.0)
    }
    fn filling_to(id: &'static str, markets: &[&'static str], delay_ms: u64, fail: bool, full_to: f64) -> Arc<Self> {
        Arc::new(Self {
            id,
            markets: markets.to_vec(),
            delay: Duration::from_millis(delay_ms),
            fail,
            full_to,
            calls: AtomicUsize::new(0),
            seen: parking_lot::Mutex::new(Vec::new()),
            at: parking_lot::Mutex::new(Vec::new()),
            born: tokio::time::Instant::now(),
        })
    }
    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
    /// The block of each call.
    fn blocks(&self) -> Vec<u64> {
        self.seen.lock().iter().map(|(b, _)| *b).collect()
    }
}

#[async_trait]
impl Venue for Stub {
    fn id(&self) -> &str {
        self.id
    }
    fn meta(&self) -> Vec<VenueMeta> {
        vec![VenueMeta {
            id: self.id.into(),
            name: self.id.into(),
            color: ThemeColor { light: "#000".into(), dark: "#fff".into() },
            kind: VenueKind::Amm,
            role: VenueRole::Venue,
            taker: None,
            taker_bps: None,
            since_utc: None,
            quote_note: None,
            default_on: None,
        }]
    }
    async fn discover(&self, _: &ChainCx<'_>) -> Result<(), VenueError> {
        Ok(())
    }
    fn watch(&self) -> Result<WatchSet, VenueError> {
        Ok(WatchSet::default())
    }
    fn decode(&self, _: &DecodeCx<'_>, _: &FinalBlock) -> Result<Vec<Fill>, VenueError> {
        Ok(vec![])
    }
    fn markets(&self) -> Vec<String> {
        self.markets.iter().map(|m| m.to_string()).collect()
    }
    async fn quote(&self, cx: &QuoteCx<'_>, sizes: &[f64]) -> Result<Vec<QuoteRow>, VenueError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let priced: Vec<String> =
            self.markets.iter().filter(|m| cx.pricer.pair_mid(m) > 0.0).map(|m| m.to_string()).collect();
        self.seen.lock().push((cx.block.number, priced.clone()));
        self.at.lock().push(self.born.elapsed().as_millis() as u64);
        tokio::time::sleep(self.delay).await;
        if self.fail {
            return Err(VenueError::Chain("boom".into()));
        }
        let mut rows = Vec::new();
        for m in &priced {
            let mid = cx.pricer.pair_mid(m);
            for &size in sizes {
                let bps = 1.0 + (size / 100.0).log10();
                rows.push(QuoteRow {
                    venue_id: self.id.into(),
                    market: m.clone(),
                    size_usd: size,
                    bid_bps: -bps,
                    ask_bps: bps,
                    bid_px: mid * (1.0 - bps / 1e4),
                    ask_px: mid * (1.0 + bps / 1e4),
                    spread_bps: 2.0 * bps,
                    filled_full: size <= self.full_to,
                    one_sided: None,
                    fee_bps: 0.0,
                    cex_ask_bps: None,
                    cex_bid_bps: None,
                    ts: 0.0,
                });
            }
        }
        Ok(rows)
    }
}

const MON: &str = "MON/USDC";
const BTC: &str = "BTC/USDC";

/// Live-looking books for MON/USDC (Bybit), BTC/USDC and ETH/USDC
/// (Binance), a few levels deep, so their reference rows are partial past
/// the book.
fn prices() -> Arc<Prices> {
    let p = Prices::new(Registry::get(), Fees::default());
    let now = mpamm_pricing::feeds::now_ms();
    for (ex, sym, mid, size) in [
        (&p.feeds.bybit, "MONUSDT", 0.03, 2e6),
        (&p.feeds.bybit, "USDCUSDT", 1.0001, 1e7),
        (&p.feeds.binance, "BTCUSDT", 90_000.0, 1.0),
        (&p.feeds.binance, "ETHUSDT", 3_000.0, 30.0),
        (&p.feeds.binance, "USDCUSDT", 1.0001, 1e7),
    ] {
        ex.touch(now);
        ex.update(sym, now, |s| {
            for i in 1..=3 {
                let step = mid * 1e-4 * f64::from(i);
                s.book.set(mpamm_pricing::Side::Sell, mid - step, size);
                s.book.set(mpamm_pricing::Side::Buy, mid + step, size);
            }
            s.best_bid = mid - mid * 1e-4;
            s.best_ask = mid + mid * 1e-4;
        });
    }
    p
}

fn depth(venues: Vec<Arc<Stub>>, deadline_ms: u64) -> Arc<Depth> {
    depth_every(venues, deadline_ms, 0)
}

fn depth_every(venues: Vec<Arc<Stub>>, deadline_ms: u64, min_interval_ms: u64) -> Arc<Depth> {
    let d = Depth::new(
        venues.into_iter().map(|v| v as Arc<dyn Venue>).collect(),
        Arc::new(Routes::new(Arc::new(RpcExecutor::new(Rpc::new(
            "none",
            "http://127.0.0.1:9",
            Duration::from_secs(1),
        ))))),
        prices(),
        Registry::get(),
        Duration::from_millis(deadline_ms),
        Duration::from_millis(min_interval_ms),
    );
    tokio::spawn(d.clone().run());
    d
}

fn block(n: u64, h: u8) -> BlockRef {
    BlockRef { number: n, id: [h; 32], hash: [h; 32] }
}

fn json(rx: &watch::Receiver<Option<Arc<str>>>) -> Value {
    serde_json::from_str(rx.borrow().as_deref().expect("a snapshot")).unwrap()
}

/// The venue ids of a snapshot's curves, or of its missing list.
fn ids(v: &Value, key: &str) -> Vec<String> {
    v[key]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap_or_else(|| x["venueId"].as_str().unwrap()).to_string())
        .collect()
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(300)).await;
}

/// Blocks 10, 11, … executed at these times, in ms after the call.
async fn blocks_at(d: &Depth, times: &[u64]) {
    let t0 = tokio::time::Instant::now();
    for (n, &t) in (10u8..).zip(times) {
        tokio::time::sleep_until(t0 + Duration::from_millis(t)).await;
        d.on_executed(block(u64::from(n), n));
    }
}

/// With a 500 ms interval and blocks 10, 11, … executed at these times: the
/// block each pass quoted, and when it started.
async fn passes_at(times: &[u64]) -> (Vec<u64>, Vec<u64>) {
    let a = Stub::new("a", &[MON], 5, false);
    let d = depth_every(vec![a.clone()], 150, 500);
    let _rx = d.watch(MON);
    blocks_at(&d, times).await;
    settle().await;
    let at = a.at.lock().clone();
    (a.blocks(), at)
}

/// The digits after the point of a number as the JSON carries it.
fn decimals(v: &Value) -> usize {
    v.to_string().split_once('.').map_or(0, |(_, f)| f.len())
}

#[test]
fn a_snapshot_goes_out_to_a_hundredth_of_a_bp_and_an_eight_digit_mid() {
    let point = |notional, bid_bps, ask_bps| DepthPoint { notional, bid_bps, ask_bps };
    let snapshot = |ref_mid| DepthSnapshot {
        block_hash: None,
        revision: None,
        missing_venues: None,
        partial_venues: Vec::new(),
        market: MON.into(),
        as_of_block: 7,
        ref_mid,
        ts: 1.0,
        venues: vec![DepthCurve {
            venue_id: "a".into(),
            points: vec![
                point(100.0, Some(-31.72296048000178), Some(10.899268816124685)),
                point(147.0, Some(-31.7269), None),
                point(215.0, Some(-0.004), Some(0.004)),
            ],
            max_notional: 215.0,
        }],
    };
    let mut s = snapshot(0.008729325938140211);
    wire_precision(&mut s);
    let json = serde_json::to_string(&s).unwrap();
    assert!(json.contains(r#""refMid":0.0087293259,"#), "8 significant digits, not 8 decimals: {json}");
    assert!(json.contains(r#"{"notional":100,"bidBps":-31.72,"askBps":10.9}"#), "{json}");
    assert!(json.contains(r#"{"notional":147,"bidBps":-31.73}"#), "rounded, not cut; no side added: {json}");
    assert!(json.contains(r#"{"notional":215,"bidBps":0.0,"askBps":0.0}"#), "never -0.0: {json}");
    let mut s = snapshot(89_991.123456789);
    wire_precision(&mut s);
    assert_eq!(s.ref_mid, 89_991.123, "a large mid keeps 8 digits too");
}

#[test]
fn every_mid_and_bps_goes_out_a_number_of_its_own_size() {
    // (the JSON, the mid and the bid bps it carries) for a mid and a bid bps.
    let wire = |ref_mid: f64, bps: f64| {
        let mut s = DepthSnapshot {
            block_hash: None,
            revision: None,
            missing_venues: None,
            partial_venues: Vec::new(),
            market: MON.into(),
            as_of_block: 7,
            ref_mid,
            ts: 1.0,
            venues: vec![DepthCurve {
                venue_id: "a".into(),
                points: vec![DepthPoint { notional: 100.0, bid_bps: Some(bps), ask_bps: None }],
                max_notional: 100.0,
            }],
        };
        wire_precision(&mut s);
        let json = serde_json::to_string(&s).unwrap();
        let v: Value = serde_json::from_str(&json).unwrap();
        (json, v["refMid"].as_f64(), v["venues"][0]["points"][0]["bidBps"].as_f64())
    };
    // The significant digits of the mid as the JSON carries it.
    let digits = |json: &str| {
        let mid = json.split(r#""refMid":"#).nth(1).unwrap().split(',').next().unwrap();
        let mantissa = mid.split('e').next().unwrap().replace(['-', '.'], "");
        mantissa.trim_start_matches('0').trim_end_matches('0').len()
    };
    for (mid, out) in [
        (0.0, 0.0),
        (-0.0, 0.0),
        (0.0999999999, 0.1),
        (9.999999996e-6, 1e-5),
        (1.2345678949e-7, 1.2345679e-7),
        (123_456_789.5, 123_456_790.0),
    ] {
        let (json, got, _) = wire(mid, 1.0);
        assert_eq!(got, Some(out), "{mid}: {json}");
        assert!(digits(&json) <= 8 && !json.contains(r#""refMid":-"#), "{mid}: {json}");
    }
    // A broken pool's bps (or a bps at f64's edge) keeps its value; only
    // below 1e13 is it rounded.
    for (bps, out) in [
        (f64::MAX, f64::MAX),
        (-f64::MAX, -f64::MAX),
        (1e300, 1e300),
        (1e13, 1e13),
        (9_999_999_999_999.994, 9_999_999_999_999.99),
        (-0.004, 0.0),
    ] {
        let (json, _, got) = wire(0.03, bps);
        assert_eq!(got, Some(out), "{bps}: {json}");
        assert!(!json.contains("null") && !json.contains("-0.0"), "{bps}: {json}");
    }
}

#[test]
fn the_grid_spans_four_decades_and_lands_on_every_size_pill() {
    let g = depth_sizes(DEPTH_SAMPLES);
    assert_eq!((g.len(), g[0], g[24]), (25, 100.0, 1_000_000.0));
    for pill in &Registry::get().sizes_usd {
        assert!(g.contains(pill), "{pill}");
    }
    assert_eq!(depth_sizes(3), [100.0, 10_000.0, 1_000_000.0]);
}

#[test]
fn the_frame_prices_only_the_markets_it_was_asked_for() {
    let reg = Registry::get();
    let mids = HashMap::from([(MON.to_string(), 0.03), (BTC.to_string(), 90_000.0)]);
    let assets = HashMap::from([("MON".to_string(), 0.03), ("BTC".to_string(), 90_000.0)]);
    let f = FramePricer::fixed(reg, mids, assets).only_markets(&[MON.to_string()]);
    assert_eq!((f.pair_mid(MON), f.pair_mid(BTC)), (0.03, 0.0));
    assert_eq!(f.usd_per_token("WMON"), 0.03, "sizing keeps every asset");
    // BTC/USDC is another job's market, not a cold one.
    assert_eq!((f.asks(MON), f.asks(BTC)), (true, false));
    // Before any feed speaks, a captured frame still asks every pair.
    let cold = FramePricer::capture(&Prices::new(reg, Fees::default()), reg);
    assert!(reg.pairs.iter().all(|p| cold.asks(&p.symbol)));
    assert_eq!(cold.pair_mid(MON), 0.0);
    assert!(cold.only_markets(&[MON.to_string()]).asks(MON), "asked, with a cold reference");
}

#[tokio::test(start_paused = true)]
async fn a_market_is_computed_only_while_watched_and_viewers_share_it() {
    let a = Stub::new("a", &[MON, BTC], 5, false);
    let b = Stub::new("b", &[MON], 1, true);
    let d = depth(vec![a.clone(), b], 150);
    d.on_executed(block(10, 1));
    settle().await;
    assert_eq!(a.calls(), 0, "nobody watches: no work");
    assert!(d.latest(MON).is_none());

    let rx1 = d.watch(MON);
    settle().await;
    assert_eq!(a.calls(), 1, "the first viewer starts the market at the current block");
    assert_eq!(a.seen.lock()[0], (10, vec![MON.to_string()]), "the frame prices only MON/USDC");
    let s = json(&rx1);
    assert_eq!((s["market"].as_str(), s["asOfBlock"].as_u64()), (Some(MON), Some(10)));
    assert_eq!(s["blockHash"], format!("0x{}", "01".repeat(32)));
    assert!(s.get("revision").is_none());
    assert_eq!(ids(&s, "venues"), ["a", "bybit"], "venues first, the exchange after");
    assert_eq!(ids(&s, "missingVenues"), ["b"], "a failed venue is listed missing");
    let curve = &s["venues"][0];
    assert_eq!(curve["maxNotional"], 100_000.0, "the curve ends at the last full fill");
    assert_eq!(curve["points"].as_array().unwrap().len(), 19);
    let mid = 0.03 / 1.0001;
    assert!((s["refMid"].as_f64().unwrap() - mid).abs() <= mid * 5e-8, "the pair-terms mid, to 8 digits");

    let rx2 = d.watch(MON);
    settle().await;
    assert_eq!(a.calls(), 1, "a second viewer shares the computation");
    assert!(Arc::ptr_eq(rx1.borrow().as_ref().unwrap(), rx2.borrow().as_ref().unwrap()), "one string for all");

    let rx3 = d.watch(BTC);
    settle().await;
    assert_eq!(a.calls(), 2);
    assert_eq!(a.seen.lock()[1], (10, vec![BTC.to_string()]), "only the new market at a block already done");
    assert_eq!(ids(&json(&rx3), "venues"), ["a", "binance"]);
    assert_eq!(ids(&json(&rx3), "missingVenues"), Vec::<String>::new(), "b doesn't quote BTC/USDC");

    d.on_executed(block(11, 2));
    settle().await;
    assert_eq!(a.calls(), 3);
    assert_eq!(a.seen.lock()[2], (11, vec![MON.to_string(), BTC.to_string()]), "one pass for every market");
    assert_eq!(json(&rx2)["asOfBlock"], 11);
    assert_eq!(d.view().markets, [MON, BTC]);

    drop((rx1, rx2, rx3));
    d.on_executed(block(12, 3));
    settle().await;
    assert_eq!(a.calls(), 3, "the last viewer leaving stops the market");
    assert!(d.demanded().is_empty());
    assert!(d.latest(MON).is_some(), "the last snapshot stays readable");
    let v = d.view();
    assert_eq!((v.passes, v.missed["b"], v.last_block), (3, 2, Some(11)));
    assert!(v.last_error["b"].contains("boom"));
}

#[tokio::test(start_paused = true)]
async fn blocks_arriving_during_a_pass_coalesce_into_the_newest() {
    let a = Stub::new("a", &[MON], 100, false);
    let d = depth(vec![a.clone()], 1_000);
    let rx = d.watch(MON);
    d.on_executed(block(10, 1));
    tokio::time::sleep(Duration::from_millis(20)).await;
    d.on_executed(block(11, 2));
    tokio::time::sleep(Duration::from_millis(20)).await;
    d.on_executed(block(12, 3));
    settle().await;
    let blocks: Vec<u64> = a.seen.lock().iter().map(|(b, _)| *b).collect();
    assert_eq!(blocks, [10, 12], "one pass at a time, then the newest block");
    assert_eq!(json(&rx)["asOfBlock"], 12);
}

#[tokio::test(start_paused = true)]
async fn every_pass_goes_out_at_wire_precision_unchanged_curves_too() {
    let a = Stub::new("a", &[MON], 5, false);
    let d = depth(vec![a], 150);
    let mut rx = d.watch(MON);
    d.on_executed(block(10, 1));
    settle().await;
    let first: Value = serde_json::from_str(rx.borrow_and_update().as_deref().unwrap()).unwrap();
    assert_eq!(ids(&first, "venues"), ["a", "bybit"]);
    let bps: Vec<&Value> = first["venues"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|c| c["points"].as_array().unwrap())
        .flat_map(|p| [&p["bidBps"], &p["askBps"]])
        .filter(|v| !v.is_null())
        .collect();
    assert!(bps.len() > 38 && bps.iter().all(|v| decimals(v) <= 2), "a's log10 curve and the book's: {bps:?}");
    // The same answers and books a block later: the curves repeat, and the
    // pass still goes out with its own block and time, which is what keeps
    // a viewer's curve from aging while passes run.
    d.on_executed(block(11, 2));
    settle().await;
    assert!(rx.has_changed().unwrap(), "an unchanged pass is published");
    let second = json(&rx);
    assert_eq!((&second["venues"], &second["refMid"]), (&first["venues"], &first["refMid"]));
    assert_eq!(second["asOfBlock"], 11);
    assert!(second["ts"].as_f64() >= first["ts"].as_f64());
}

#[tokio::test(start_paused = true)]
async fn an_interval_caps_pass_starts_and_each_takes_the_newest_block() {
    let a = Stub::new("a", &[MON], 5, false);
    let d = depth_every(vec![a.clone()], 150, 1_000);
    let _rx = d.watch(MON);
    // A block every 100 ms for 2.5 s, then one at 3.1 s.
    for n in 10..35u8 {
        d.on_executed(block(u64::from(n), n));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    tokio::time::sleep(Duration::from_millis(600)).await;
    d.on_executed(block(35, 35));
    tokio::time::sleep(Duration::from_secs(2)).await;
    let blocks: Vec<u64> = a.seen.lock().iter().map(|(b, _)| *b).collect();
    assert_eq!(blocks.len(), 5, "a pass a second, not one per block: {blocks:?}");
    assert_eq!((blocks[0], blocks[3]), (10, 34), "the first block, and the newest at the end");
    assert!(blocks[..3].windows(2).all(|w| w[1] - w[0] >= 9), "a second's blocks apart: {blocks:?}");
    // From a second up, the interval's end is the deadline, as v2's timer
    // was: the held 34 (2.4 s) goes out then and starts the next interval,
    // which 35 waits out.
    assert_eq!(*a.at.lock(), [0, 1000, 2000, 3000, 4000]);
}

#[tokio::test(start_paused = true)]
async fn past_the_interval_a_pass_starts_as_the_next_block_executes() {
    let a = Stub::new("a", &[MON], 5, false);
    let d = depth_every(vec![a.clone()], 150, 500);
    let _rx = d.watch(MON);
    // Monad's cadence, about 300 ms; 14 to 16 span 460 ms, inside an interval.
    blocks_at(&d, &[0, 300, 550, 800, 1100, 1310, 1560, 1860, 2160, 2400]).await;
    settle().await;
    // A timer would have quoted 11, 13, 15 and 17 at 500, 1000, 1500 and
    // 2000 ms, each up to a block old against the CEX frame taken then.
    assert_eq!(a.blocks(), [10, 12, 14, 17, 19], "the first block past each interval");
    assert_eq!(*a.at.lock(), [0, 550, 1100, 1860, 2400], "each pass starts as its block executes");
}

#[tokio::test(start_paused = true)]
async fn a_held_block_goes_out_when_no_newer_one_follows() {
    let a = Stub::new("a", &[MON], 5, false);
    let d = depth_every(vec![a.clone()], 150, 500);
    let rx = d.watch(MON);
    // 11 executes inside the interval, and no block executes between its end
    // and a second after the pass before: 11 goes out then, starting no
    // interval, so 12 goes as it executes.
    blocks_at(&d, &[0, 300, 1200]).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(a.blocks(), [10, 11, 12], "no block is left unquoted");
    assert_eq!(*a.at.lock(), [0, 1000, 1200]);
    assert_eq!(json(&rx)["asOfBlock"], 12);
    // From a second up, the interval's end is the deadline, and the pass it
    // releases starts the next interval, as a timer's did: 12, executed just
    // after it, waits that interval out.
    let a = Stub::new("a", &[MON], 5, false);
    let d = depth_every(vec![a.clone()], 150, 1_500);
    let _rx = d.watch(MON);
    blocks_at(&d, &[0, 300, 1600]).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(*a.at.lock(), [0, 1500, 3000]);
}

#[tokio::test(start_paused = true)]
async fn after_a_held_block_goes_out_the_next_block_passes_as_it_executes() {
    // Gaps alternating 150 and 900 ms: each block after a short gap is held
    // until a second after the pass before, and the block after the long gap
    // executes 50 ms later and goes as it does. Had the held block's pass
    // started an interval, that block would fall inside it and be held in
    // turn: a pass a second, each on a held block.
    let (blocks, at) = passes_at(&[0, 150, 1050, 1200, 2100, 2250, 3150, 3300, 4200]).await;
    assert_eq!(blocks, [10, 11, 12, 13, 14, 15, 16, 17, 18]);
    assert_eq!(at, [0, 1000, 1050, 2050, 2100, 3100, 3150, 4150, 4200]);
}

#[tokio::test(start_paused = true)]
async fn after_a_held_block_goes_out_markets_nobody_watched_still_go_once_an_interval() {
    const ETH: &str = "ETH/USDC";
    let a = Stub::new("a", &[MON, BTC, ETH], 5, false);
    let d = depth_every(vec![a.clone()], 150, 500);
    let _mon = d.watch(MON);
    let t0 = tokio::time::Instant::now();
    let at = |ms| tokio::time::sleep_until(t0 + Duration::from_millis(ms));
    // 11 is held and goes out at 1,000 ms.
    d.on_executed(block(10, 10));
    at(300).await;
    d.on_executed(block(11, 11));
    at(1100).await;
    let _btc = d.watch(BTC);
    at(1150).await;
    let _eth = d.watch(ETH);
    at(1300).await;
    d.on_executed(block(12, 12));
    settle().await;
    // BTC/USDC goes at once on its own; ETH/USDC, 50 ms later, waits for 12,
    // which goes as it executes, with every market.
    assert_eq!(*a.at.lock(), [0, 1000, 1100, 1300]);
    assert_eq!(a.seen.lock()[3].1, [MON, BTC, ETH]);
}

#[tokio::test(start_paused = true)]
async fn on_a_stalled_chain_markets_opened_after_a_held_block_go_at_most_three_times_a_second() {
    const ETH: &str = "ETH/USDC";
    let a = Stub::new("a", &[MON, BTC, ETH], 5, false);
    let d = depth_every(vec![a.clone()], 150, 900);
    let _mon = d.watch(MON);
    // 11 is held and goes out at 1,000 ms; then the chain stalls.
    blocks_at(&d, &[0, 300]).await;
    tokio::time::sleep(Duration::from_millis(710)).await;
    // For 3 s a viewer opens BTC/USDC and ETH/USDC by turns every 25 ms,
    // each one nobody watches when it opens.
    let mut viewer = None;
    for m in [BTC, ETH].iter().cycle().take(120) {
        viewer = Some(d.watch(m));
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    drop(viewer);
    // On their own once an interval, and at the deadline once a second.
    let at: Vec<u64> = a.at.lock().iter().copied().filter(|&t| t > 1000).collect();
    let most = at.iter().map(|&t| at.iter().filter(|&&u| (t..t + 1000).contains(&u)).count()).max();
    assert!(at.len() >= 6 && most <= Some(3), "passes for the opened markets at {at:?}");
}

#[tokio::test(start_paused = true)]
async fn blocks_just_under_the_interval_apart_pass_as_they_execute() {
    // Each odd block executes inside the interval and is held; the next one
    // executes past it, within a second of the pass before, and goes out
    // as it does. A deadline counted from the held block and shorter than
    // the interval would send each held block out just before the next one
    // executed, which would then fall inside the new interval and be held in
    // turn.
    for gap in [470, 495] {
        let (blocks, at) = passes_at(&(0..11).map(|i| i * gap).collect::<Vec<u64>>()).await;
        assert_eq!(blocks, [10, 12, 14, 16, 18, 20], "every other block, {gap} ms apart");
        let executed: Vec<u64> = (0..6).map(|i| 2 * i * gap).collect();
        assert_eq!(at, executed, "each pass as its block executes, {gap} ms apart");
    }
}

#[tokio::test(start_paused = true)]
async fn after_a_long_gap_a_pass_starts_as_its_block_executes() {
    // Gaps alternating 300 and 600 ms: each block after a long one executes
    // 900 ms after the pass before, past the interval, and goes out at once.
    // A 500 ms deadline counted from the held block would send that block
    // out 100 ms before the next one executed, which would then fall inside
    // the new interval and be held in turn: every pass on a held block.
    let (blocks, at) = passes_at(&[0, 300, 900, 1200, 1800, 2100, 2700, 3000, 3600, 3900, 4500]).await;
    assert_eq!(blocks, [10, 12, 14, 16, 18, 20]);
    assert_eq!(at, [0, 900, 1800, 2700, 3600, 4500], "each as its block executes, 900 ms apart");
}

#[tokio::test(start_paused = true)]
async fn a_market_nobody_watched_goes_at_once_on_its_own() {
    const ETH: &str = "ETH/USDC";
    let a = Stub::new("a", &[MON, BTC, ETH], 5, false);
    let d = depth_every(vec![a.clone()], 150, 500);
    let _mon = d.watch(MON);
    let t0 = tokio::time::Instant::now();
    let at = |ms| tokio::time::sleep_until(t0 + Duration::from_millis(ms));
    d.on_executed(block(10, 10));
    at(300).await;
    d.on_executed(block(11, 11));
    at(400).await;
    let btc = d.watch(BTC);
    at(450).await;
    // A second one within the interval waits for MON/USDC's next pass.
    let eth = d.watch(ETH);
    at(590).await;
    assert!(eth.borrow().is_none());
    at(600).await;
    d.on_executed(block(12, 12));
    settle().await;
    let seen = a.seen.lock().clone();
    assert_eq!(seen[1], (11, vec![BTC.to_string()]), "BTC/USDC at the block it found, on its own");
    let every = vec![MON.to_string(), BTC.to_string(), ETH.to_string()];
    assert_eq!(seen[2], (12, every), "then every market, ETH/USDC too");
    assert_eq!(*a.at.lock(), [0, 400, 600], "MON/USDC's interval kept its start");
    assert_eq!((json(&btc)["asOfBlock"].clone(), json(&eth)["asOfBlock"].clone()), (12.into(), 12.into()));
}

#[tokio::test(start_paused = true)]
async fn a_replaced_tip_goes_at_once() {
    let a = Stub::new("a", &[MON], 5, false);
    let d = depth_every(vec![a.clone()], 150, 500);
    let rx = d.watch(MON);
    // Another proposal at 10 replaces the tip 100 ms into the interval.
    blocks_at(&d, &[0]).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    d.on_executed(block(10, 9));
    settle().await;
    assert_eq!(*a.at.lock(), [0, 100]);
    let s = json(&rx);
    assert_eq!((s["blockHash"].clone(), s["revision"].clone()), (format!("0x{}", "09".repeat(32)).into(), 1.into()));
}

#[tokio::test(start_paused = true)]
async fn a_pass_keeps_full_precision_for_its_other_callers() {
    // depth-at prints a pass as it is: only a published snapshot is rounded.
    let a = Stub::new("a", &[MON], 5, false);
    let d = depth(vec![a], 150);
    let frame = Arc::new(FramePricer::capture(&d.prices, d.registry).only_markets(&[MON.to_string()]));
    let pass = d.pass(&[MON.to_string()], block(10, 1), frame, Vec::new()).await;
    let s = &pass.snapshots[0];
    let bps: Vec<f64> = s.venues[0].points.iter().flat_map(|p| [p.bid_bps, p.ask_bps]).flatten().collect();
    assert!(bps.iter().any(|b| (b * 100.0).round() / 100.0 != *b), "a's log10 curve, unrounded: {bps:?}");
    assert_ne!(format!("{:.7e}", s.ref_mid).parse::<f64>().unwrap(), s.ref_mid, "the mid, all its digits");
}

#[tokio::test(start_paused = true)]
async fn a_late_venue_is_missing_only_from_its_pass() {
    let fast = Stub::new("fast", &[MON], 5, false);
    let slow = Stub::new("slow", &[MON], 400, false);
    let d = depth(vec![fast, slow], 150);
    let rx = d.watch(MON);
    d.on_executed(block(10, 1));
    settle().await;
    let s = json(&rx);
    assert_eq!(ids(&s, "venues"), ["fast", "bybit"]);
    assert_eq!(ids(&s, "missingVenues"), ["slow"]);
    assert!(d.view().last_error["slow"].starts_with("late"));
}

#[tokio::test(start_paused = true)]
async fn a_venue_filling_no_size_in_full_is_told_apart_from_one_not_quoting() {
    let some = Stub::new("some", &[MON], 5, false);
    let partial = Stub::filling_to("partial", &[MON], 5, false, 0.0);
    let down = Stub::new("down", &[MON], 5, true);
    let d = depth(vec![some, partial, down], 150);
    let rx = d.watch(MON);
    d.on_executed(block(10, 1));
    settle().await;
    let s = json(&rx);
    assert_eq!(ids(&s, "venues"), ["some", "bybit"], "no curve from partial fills");
    assert_eq!(ids(&s, "missingVenues"), ["partial", "down"], "both still listed for older pages");
    assert_eq!(ids(&s, "partialVenues"), ["partial"]);
}

#[tokio::test(start_paused = true)]
async fn an_exchange_that_fills_no_size_is_partial_and_one_without_a_price_is_not() {
    let d = depth(vec![Stub::new("a", &[MON], 5, false)], 150);
    let row = |id: &str, px: f64| QuoteRow {
        venue_id: id.into(),
        market: MON.into(),
        size_usd: 100.0,
        bid_bps: -5.0,
        ask_bps: 5.0,
        bid_px: px,
        ask_px: px,
        spread_bps: 10.0,
        filled_full: false,
        one_sided: None,
        fee_bps: 0.0,
        cex_ask_bps: None,
        cex_bid_bps: None,
        ts: 0.0,
    };
    let frame = Arc::new(FramePricer::capture(&d.prices, d.registry).only_markets(&[MON.to_string()]));
    // A price of 0: neither a book nor a ticker. An empty book with a ticker
    // has a price, and is partial here as it is in the quote table.
    let pass = d.pass(&[MON.to_string()], block(10, 1), frame, vec![row("bybit", 0.03), row("kraken", 0.0)]).await;
    let s = &pass.snapshots[0];
    assert_eq!(s.partial_venues, ["bybit"]);
    assert_eq!(s.missing_venues, Some(vec![]), "exchanges are never listed missing");
}

#[tokio::test(start_paused = true)]
async fn a_pass_whose_block_is_replaced_publishes_nothing() {
    let a = Stub::new("a", &[MON], 100, false);
    let d = depth(vec![a.clone()], 1_000);
    let rx = d.watch(MON);
    d.on_executed(block(10, 1));
    tokio::time::sleep(Duration::from_millis(20)).await;
    // Another proposal at the same height replaces the tip mid-pass.
    d.on_executed(block(10, 9));
    settle().await;
    assert_eq!(a.calls(), 2);
    let s = json(&rx);
    assert_eq!(s["blockHash"], format!("0x{}", "09".repeat(32)), "only the replacement is published");
    assert_eq!(s["revision"], 1, "a client takes it over what it holds");
    assert_eq!(d.view().dropped, 1);
}
