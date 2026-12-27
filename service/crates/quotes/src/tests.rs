use async_trait::async_trait;
use mpamm_chain::{Rpc, RpcExecutor};
use mpamm_core::{CallExecutor, CallOutcome, CallSpec, ChainCx, DecodeCx, FinalBlock, Pricer, VenueError};
use mpamm_pricing::Fees;
use mpamm_ring::WatchSet;
use mpamm_types::{Fill, VenueMeta};
use tokio::sync::Semaphore;

use super::*;

/// A venue that answers after `delay`, quoting MON/USDC at the frame's mid.
struct Stub {
    id: &'static str,
    delay: Duration,
    fail: bool,
}

#[async_trait]
impl Venue for Stub {
    fn id(&self) -> &str {
        self.id
    }
    fn meta(&self) -> Vec<VenueMeta> {
        vec![]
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
    async fn quote(&self, cx: &QuoteCx<'_>, sizes: &[f64]) -> Result<Vec<QuoteRow>, VenueError> {
        tokio::time::sleep(self.delay).await;
        if self.fail {
            return Err(VenueError::Chain("boom".into()));
        }
        let mid = cx.pricer.pair_mid("MON/USDC");
        Ok(sizes
            .iter()
            .flat_map(|s| {
                [("MON/USDC", *s), ("NOT/REGISTERED", *s)].map(|(m, size)| QuoteRow {
                    venue_id: self.id.into(),
                    market: m.into(),
                    size_usd: size,
                    bid_bps: -5.0,
                    ask_bps: 5.0,
                    bid_px: mid * 0.9995,
                    ask_px: mid * 1.0005,
                    spread_bps: 10.0,
                    filled_full: true,
                    one_sided: None,
                    fee_bps: 0.0,
                    cex_ask_bps: None,
                    cex_bid_bps: None,
                    ts: 0.0,
                })
            })
            .collect())
    }
}

/// Reads that go nowhere: for venues that never read.
fn nowhere() -> Arc<Routes> {
    Arc::new(Routes::new(Arc::new(RpcExecutor::new(Rpc::new("none", "http://127.0.0.1:9", Duration::from_secs(1))))))
}

/// No exchange books: nothing has a reference mid.
fn engine(venues: Vec<Arc<dyn Venue>>) -> Arc<Engine> {
    let reg = Registry::get();
    Engine::new(venues, nowhere(), nowhere(), Prices::new(reg, Fees::default()), reg, Duration::from_millis(150))
}

/// Books for MON (Bybit), BTC, ETH and gold (Binance) and the stables'
/// crosses: those assets' registered markets get a reference mid.
fn prices() -> Arc<Prices> {
    let p = Prices::new(Registry::get(), Fees::default());
    let now = mpamm_pricing::feeds::now_ms();
    for (ex, sym, mid) in [
        (&p.feeds.bybit, "MONUSDT", 0.03),
        (&p.feeds.bybit, "USDCUSDT", 1.0001),
        (&p.feeds.binance, "BTCUSDT", 90_000.0),
        (&p.feeds.binance, "ETHUSDT", 3_000.0),
        (&p.feeds.binance, "XAUTUSDT", 2_600.0),
        (&p.feeds.binance, "USDCUSDT", 1.0001),
        (&p.feeds.binance, "USD1USDT", 0.9998),
    ] {
        ex.touch(now);
        ex.update(sym, now, |s| {
            let step = mid * 1e-4;
            s.book.set(mpamm_pricing::Side::Sell, mid - step, 1e9);
            s.book.set(mpamm_pricing::Side::Buy, mid + step, 1e9);
            s.best_bid = mid - step;
            s.best_ask = mid + step;
        });
    }
    p
}

fn priced(venues: Vec<Arc<dyn Venue>>) -> Arc<Engine> {
    Engine::new(venues, nowhere(), nowhere(), prices(), Registry::get(), Duration::from_millis(150))
}

fn block(n: u64) -> BlockRef {
    let mut id = [0; 32];
    id[..8].copy_from_slice(&n.to_be_bytes());
    let mut hash = id;
    hash[31] = 1;
    BlockRef { number: n, id, hash }
}

/// Blocks `from..=to`, `every_ms` apart.
async fn blocks(e: &Arc<Engine>, from: u64, to: u64, every_ms: u64) {
    for n in from..=to {
        e.on_executed(block(n), 0);
        tokio::time::sleep(Duration::from_millis(every_ms)).await;
    }
}

fn drain<T: Clone>(rx: &mut broadcast::Receiver<T>) -> Vec<T> {
    let mut out = Vec::new();
    while let Ok(x) = rx.try_recv() {
        out.push(x);
    }
    out
}

/// A row for one leg; `fee_bps` marks which job made it.
fn leg(venue: &str, market: &str, size: f64, fee_bps: f64) -> QuoteRow {
    QuoteRow {
        venue_id: venue.into(),
        market: market.into(),
        size_usd: size,
        bid_bps: -5.0,
        ask_bps: 5.0,
        bid_px: 1.0,
        ask_px: 1.001,
        spread_bps: 10.0,
        filled_full: true,
        one_sided: None,
        fee_bps,
        cex_ask_bps: None,
        cex_bid_bps: None,
        ts: 0.0,
    }
}

#[tokio::test(start_paused = true)]
async fn each_venue_publishes_alone_and_a_slow_one_is_late_only_for_itself() {
    let e = engine(vec![
        Arc::new(Stub { id: "fast", delay: Duration::from_millis(5), fail: false }),
        Arc::new(Stub { id: "slow", delay: Duration::from_millis(400), fail: false }),
        Arc::new(Stub { id: "broken", delay: Duration::from_millis(1), fail: true }),
    ]);
    let mut rx = e.published.subscribe();
    e.on_executed(block(10), 1_000_000_000);
    // A second block while "slow" is still busy: skipped for it alone.
    tokio::time::sleep(Duration::from_millis(50)).await;
    e.on_executed(block(11), 2_000_000_000);
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let mut got = Vec::new();
    while let Ok(q) = rx.try_recv() {
        got.push((q.venue.clone(), q.block, q.rows.len(), q.outcome));
    }
    // Nobody watches: the frame's job is the opening selection alone.
    assert!(got.contains(&("fast".into(), 10, 1, Outcome::Published)), "unregistered markets are dropped: {got:?}");
    assert!(got.contains(&("fast".into(), 11, 1, Outcome::Published)));
    // Every job is announced; a missed one carries no rows.
    assert!(got.contains(&("slow".into(), 10, 0, Outcome::Late)), "missed its deadline: {got:?}");
    assert!(got.contains(&("slow".into(), 11, 0, Outcome::Busy)));
    assert!(got.contains(&("broken".into(), 10, 0, Outcome::Failed)));
    assert!(!got.iter().any(|(v, _, n, _)| v == "slow" && *n > 0));
    let t = e.timings();
    assert_eq!((t["slow"].late, t["slow"].busy), (1, 1));
    assert_eq!((t["fast"].published, t["fast"].late), (2, 0));
    assert_eq!(t["broken"].failed, 2);
    assert!(t["broken"].last_error.as_deref().unwrap().contains("boom"));
    assert_eq!(e.board.read().newest_block, 11);
    assert_eq!(e.board.read().snapshot("MON/USDC", 1000.0).len(), 1);
}

/// The last error is kept since the venue's last failure, but explains its
/// misses only while that failure is in the minute: after it, a minute of
/// timeouts names no error (an outage alert once cited a revert from hours
/// before for a venue that was only late).
#[tokio::test]
async fn the_last_error_counts_only_while_its_failure_is_in_the_window() {
    let e = engine(vec![]);
    let long_ago = Instant::now().checked_sub(TIMING_WINDOW + Duration::from_secs(1)).expect("a minute of uptime");
    e.timings.lock().entry(("v".into(), Phase::Watched)).or_default().push_back((long_ago, 3.0, Outcome::Failed));
    e.last_error.lock().insert("v".into(), "maker: stale".into());
    // The next outcome prunes the failure: what's left is timeouts.
    e.record("v", Phase::Watched, 150.0, Outcome::Late);
    e.record("v", Phase::Watched, 0.0, Outcome::Busy);
    let t = &e.timings()["v"];
    assert_eq!((t.failed, t.late, t.busy, t.last_error.as_deref()), (0, 1, 1, None));
    // A failure inside the window, in either phase, names its error again.
    e.record("v", Phase::Background, 2.0, Outcome::Failed);
    e.last_error.lock().insert("v".into(), "boom".into());
    let t = &e.timings()["v"];
    assert_eq!((t.failed, t.background.failed, t.last_error.as_deref()), (0, 1, Some("boom")));
}

#[test]
fn cex_columns_are_realized_against_the_exchange_as_taker() {
    let row = |v: &str, bid: f64, ask: f64| QuoteRow {
        venue_id: v.into(),
        market: "MON/USDC".into(),
        size_usd: 1000.0,
        bid_bps: 0.0,
        ask_bps: 0.0,
        bid_px: bid,
        ask_px: ask,
        spread_bps: 0.0,
        filled_full: true,
        one_sided: None,
        fee_bps: 0.0,
        cex_ask_bps: None,
        cex_bid_bps: None,
        ts: 0.0,
    };
    let cex = vec![row("bybit", 0.0299, 0.0301)];
    let mut venue = vec![row("v", 0.0298, 0.0302), row("w", 0.0, 0.0300)];
    annotate_cex(&mut venue, &cex);
    assert!((venue[0].cex_ask_bps.unwrap() - (0.0302 / 0.0301 - 1.0) * 1e4).abs() < 1e-9);
    assert!((venue[0].cex_bid_bps.unwrap() - (0.0299 / 0.0298 - 1.0) * 1e4).abs() < 1e-9);
    assert_eq!(venue[1].cex_bid_bps, None, "a missing side stays unannotated");
    assert!(venue[1].cex_ask_bps.unwrap() < 0.0, "cheaper than the exchange");
}

/// Four markets `prices` gives a mid, in registry order.
const FOUR: [&str; 4] = ["MON/USDC", "BTC/USDC", "ETH/USDC", "MON/USDT0"];

fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

/// A job as its venue saw it: the block, its markets and its sizes.
type Asked = (u64, Vec<String>, Vec<f64>);

/// Venue "v": quotes, after `per_market_ms` for each, every one of `FOUR`
/// its frame has a mid for, at every size it is asked. A row's fee is the
/// number of markets its job quoted, which tells the jobs' rows apart.
struct Quoter {
    per_market_ms: AtomicU64,
    jobs: Mutex<Vec<Asked>>,
}

impl Quoter {
    fn new(per_market_ms: u64) -> Arc<Self> {
        Arc::new(Self { per_market_ms: AtomicU64::new(per_market_ms), jobs: Mutex::new(Vec::new()) })
    }

    fn jobs(&self) -> Vec<Asked> {
        self.jobs.lock().clone()
    }

    /// The background jobs' markets (the jobs at every size).
    fn shares(&self) -> Vec<Vec<String>> {
        self.jobs().into_iter().filter(|j| j.2.len() == 4).map(|j| j.1).collect()
    }
}

#[async_trait]
impl Venue for Quoter {
    fn id(&self) -> &str {
        "v"
    }
    fn meta(&self) -> Vec<VenueMeta> {
        vec![]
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
        strings(&FOUR)
    }
    async fn quote(&self, cx: &QuoteCx<'_>, sizes: &[f64]) -> Result<Vec<QuoteRow>, VenueError> {
        let priced: Vec<String> = strings(&FOUR).into_iter().filter(|m| cx.pricer.pair_mid(m) > 0.0).collect();
        self.jobs.lock().push((cx.block.number, priced.clone(), sizes.to_vec()));
        let ms = self.per_market_ms.load(Ordering::SeqCst) * priced.len() as u64;
        tokio::time::sleep(Duration::from_millis(ms)).await;
        Ok(priced.iter().flat_map(|m| sizes.iter().map(|&s| leg("v", m, s, priced.len() as f64))).collect())
    }
}

#[tokio::test(start_paused = true)]
async fn the_frame_job_quotes_the_watched_selections_and_the_background_every_market_after_it() {
    let v = Quoter::new(5);
    let e = priced(vec![v.clone()]);
    let mut rx = e.published.subscribe();
    e.on_executed(block(10), 0);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let got = drain(&mut rx);
    let mine: Vec<(Phase, Outcome, usize)> =
        got.iter().filter(|q| q.venue == "v").map(|q| (q.phase, q.outcome, q.rows.len())).collect();
    // Nobody watches: the frame's job is the opening selection alone; once
    // it has ended, the background quotes every market at every size.
    assert_eq!(mine, [(Phase::Watched, Outcome::Published, 1), (Phase::Background, Outcome::Published, 16)]);
    assert!(got.iter().any(|q| q.venue == "bybit"), "the exchanges' rows: {got:?}");
    assert!(got.iter().filter(|q| q.venue != "v").all(|q| q.phase == Phase::Watched), "they make the frame");
    assert_eq!(v.jobs(), [(10, strings(&["MON/USDC"]), vec![1000.0]), (10, strings(&FOUR), e.sizes.clone())]);

    // The full matrix: every leg, the frame's row where both phases have
    // one; the engine's venues first, by market and size.
    let rows = e.latest_rows();
    assert!(rows[16..].iter().all(|r| r.venue_id != "v"), "the exchanges after the venues");
    let legs: Vec<(&str, f64, f64)> = rows[..16].iter().map(|r| (r.market.as_str(), r.size_usd, r.fee_bps)).collect();
    let want: Vec<(&str, f64, f64)> = FOUR
        .iter()
        .flat_map(|&m| e.sizes.iter().map(move |&s| (m, s, if (m, s) == ALWAYS_WATCHED { 1.0 } else { 4.0 })))
        .collect();
    assert_eq!(legs, want);

    // A watched selection joins the next block's frame job, which quotes
    // the watched markets at the watched sizes; released, it is left to the
    // background. An unregistered one holds nothing.
    let watch = e.watch_quotes("ETH/USDC", 100.0);
    let _nothing = e.watch_quotes("NOT/A_PAIR", 100.0);
    e.on_executed(block(11), 0);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(v.jobs()[2], (11, strings(&["MON/USDC", "ETH/USDC"]), vec![100.0, 1000.0]));
    drop(watch);
    assert_eq!(e.watched(), (strings(&["MON/USDC"]), vec![1000.0]));
}

/// A background job still running when the next block's is due makes that
/// one busy, never the next block's frame job.
#[tokio::test(start_paused = true)]
async fn each_phase_has_its_own_job_in_flight() {
    // 30 ms a market: the frame's job (one market) takes 30 ms, the
    // background's (four) 120 ms.
    let v = Quoter::new(30);
    let e = priced(vec![v.clone()]);
    let mut rx = e.published.subscribe();
    e.on_executed(block(10), 0);
    tokio::time::sleep(Duration::from_millis(50)).await;
    e.on_executed(block(11), 0);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let got: Vec<(u64, Phase, Outcome)> =
        drain(&mut rx).iter().filter(|q| q.venue == "v").map(|q| (q.block, q.phase, q.outcome)).collect();
    assert_eq!(
        got,
        [
            (10, Phase::Watched, Outcome::Published),
            (11, Phase::Watched, Outcome::Published),
            (11, Phase::Background, Outcome::Busy),
            (10, Phase::Background, Outcome::Published),
        ]
    );
    let t = &e.timings()["v"];
    assert_eq!((t.published, t.busy), (2, 0));
    let b = &t.background;
    assert_eq!((b.published, b.busy, b.k), (1, 1, 2), "a busy background job doubles k");
}

/// Two blocks at once: the later one's frame job is busy, so its background
/// starts at once; the earlier block's, overtaken, would only quote older
/// state and is skipped, never counted busy.
#[tokio::test(start_paused = true)]
async fn an_overtaken_blocks_background_is_skipped() {
    let v = Quoter::new(30);
    let e = priced(vec![v.clone()]);
    let mut rx = e.published.subscribe();
    e.on_executed(block(10), 0);
    e.on_executed(block(11), 0);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let got: Vec<(u64, Phase, Outcome)> =
        drain(&mut rx).iter().filter(|q| q.venue == "v").map(|q| (q.block, q.phase, q.outcome)).collect();
    assert_eq!(
        got,
        [
            (11, Phase::Watched, Outcome::Busy),
            (10, Phase::Watched, Outcome::Published),
            (11, Phase::Background, Outcome::Published),
        ]
    );
    let b = &e.timings()["v"].background;
    assert_eq!((b.published, b.busy, b.k), (1, 0, 1));
}

/// A late background job doubles k, and each job then quotes the share
/// taken longest ago, so every market comes round every k jobs. A run of
/// jobs with headroom halves k again.
#[tokio::test(start_paused = true)]
async fn the_background_share_shrinks_when_late_and_grows_back_with_headroom() {
    // 50 ms a market: four at once (200 ms) are past the 150 ms deadline;
    // two (100 ms) are not, but take more than half of it.
    let v = Quoter::new(50);
    let e = priced(vec![v.clone()]);
    let mut changes = e.rotation_changes.subscribe();
    let change = |from, to| RotationChange { venue: "v".into(), from, to };
    blocks(&e, 1, 5, 400).await;
    assert_eq!(drain(&mut changes), [change(1, 2)]);
    let (first, second) = (strings(&FOUR[..2]), strings(&FOUR[2..]));
    assert_eq!(v.shares(), [strings(&FOUR), first.clone(), second.clone(), first, second]);
    // 10 ms a market: two take 20 ms. After 50 such jobs in a row, every
    // market again.
    v.per_market_ms.store(10, Ordering::SeqCst);
    blocks(&e, 6, 54, 400).await;
    assert!(drain(&mut changes).is_empty(), "49 jobs with headroom");
    blocks(&e, 55, 60, 400).await;
    assert_eq!(drain(&mut changes), [change(2, 1)]);
    assert_eq!(v.shares().last(), Some(&strings(&FOUR)));
    let b = &e.timings()["v"].background;
    assert_eq!((b.k, b.late, b.published), (1, 1, 59));
    assert!(b.oldest_leg_ms.is_some_and(|ms| ms < 400.0), "every market quoted on the last block: {b:?}");
}

/// A published answer of `venue` for block `number`, its proposal `id`.
fn answer(venue: &str, number: u64, id: u8, phase: Phase, rows: Vec<QuoteRow>) -> VenueQuote {
    VenueQuote {
        venue: venue.into(),
        block: number,
        block_ref: BlockRef { number, id: [id; 32], hash: [id; 32] },
        phase,
        proposal_ms: 0.0,
        started_ms: 0.0,
        done_ms: 0.0,
        rows,
        outcome: Outcome::Published,
    }
}

/// The board keeps each venue's newest row per leg: a later block's
/// replaces it, an earlier block's never does, and of one block's two
/// answers the frame's wins. A leg the job covered and didn't return goes.
#[test]
fn the_board_keeps_each_legs_newest_row_and_the_frames_over_the_backgrounds() {
    let fees = |b: &Board, market: &str, size: f64| -> Vec<(u64, f64)> {
        b.snapshot(market, size).iter().map(|(r, n)| (*n, r.fee_bps)).collect()
    };
    let (two, sizes) = (strings(&["MON/USDC", "BTC/USDC"]), [100.0, 1000.0]);
    let every = |fee: f64| two.iter().flat_map(|m| sizes.map(|s| leg("v", m, s, fee))).collect::<Vec<_>>();
    let mut b = Board::default();
    // Block 11's frame job ends before block 10's background job, then
    // block 11's background, which no longer quotes BTC/USDC at $1,000.
    b.put(&answer("v", 11, 2, Phase::Watched, vec![leg("v", "MON/USDC", 1000.0, 1.0)]), Some(&two[..1]), &[1000.0]);
    b.put(&answer("v", 10, 1, Phase::Background, every(4.0)), Some(&two), &sizes);
    assert_eq!(fees(&b, "MON/USDC", 1000.0), [(11, 1.0)], "the newer row");
    assert_eq!(fees(&b, "BTC/USDC", 1000.0), [(10, 4.0)]);
    let mut background = every(5.0);
    background.retain(|r| !(r.market == "BTC/USDC" && r.size_usd == 1000.0));
    b.put(&answer("v", 11, 2, Phase::Background, background), Some(&two), &sizes);
    assert_eq!(fees(&b, "MON/USDC", 1000.0), [(11, 1.0)], "the frame's row");
    assert_eq!(fees(&b, "MON/USDC", 100.0), [(11, 5.0)]);
    assert!(fees(&b, "BTC/USDC", 1000.0).is_empty(), "no longer quoted");
    // A new proposal at 11 replaces its rows.
    b.put(&answer("v", 11, 3, Phase::Watched, vec![leg("v", "MON/USDC", 1000.0, 7.0)]), Some(&two[..1]), &[1000.0]);
    assert_eq!(fees(&b, "MON/USDC", 1000.0), [(11, 7.0)]);
    // An exchange's answer covers every market.
    let bybit = |m: &str| leg("bybit", m, 100.0, 0.0);
    b.put(&answer("bybit", 11, 2, Phase::Watched, vec![bybit("MON/USDC"), bybit("BTC/USDC")]), None, &sizes);
    b.put(&answer("bybit", 12, 4, Phase::Watched, vec![bybit("MON/USDC")]), None, &sizes);
    let venues: Vec<String> = b.snapshot("BTC/USDC", 100.0).into_iter().map(|(r, _)| r.venue_id).collect();
    assert_eq!(venues, ["v"]);
    assert_eq!(b.newest_block, 12);
}

/// None of the board's readers, a topic's snapshot, one size over every
/// market and the full matrix, serves a row more than `BOARD_MAX_AGE_BLOCKS` (32) behind its newest
/// block. Row by row: a share whose job fails every time it comes round
/// leaves its legs behind while the venue's other legs publish.
#[test]
fn the_board_serves_no_row_more_than_32_blocks_behind_its_newest() {
    let e = engine(vec![]);
    // A row's fee is its block.
    let put = |venue: &str, market: &str, number: u64| {
        let q = answer(venue, number, number as u8, Phase::Background, vec![leg(venue, market, 100.0, number as f64)]);
        e.board.write().put(&q, Some(&strings(&[market])), &[100.0]);
    };
    let snapshot = |market: &str| -> Vec<String> {
        e.board.read().snapshot(market, 100.0).iter().map(|(r, n)| format!("{} @{n}", r.venue_id)).collect()
    };
    let matrix = || -> Vec<String> {
        e.latest_rows().iter().map(|r| format!("{} {} @{}", r.venue_id, r.market, r.fee_bps)).collect()
    };
    let at_size = |size: f64| -> Vec<String> {
        let mut rows: Vec<String> = e
            .board
            .read()
            .at_size(size)
            .iter()
            .map(|r| format!("{} {} @{}", r.venue_id, r.market, r.fee_bps))
            .collect();
        rows.sort();
        rows
    };
    // "v" last published BTC/USDC 33 blocks before the exchange's newest
    // row, and MON/USDC 32.
    put("v", "BTC/USDC", 99);
    put("v", "MON/USDC", 100);
    put("bybit", "ETH/USDC", 132);
    assert!(snapshot("BTC/USDC").is_empty(), "past the bound");
    assert_eq!(snapshot("MON/USDC"), ["v @100"], "at the bound");
    assert_eq!(matrix(), ["bybit ETH/USDC @132", "v MON/USDC @100"]);
    assert_eq!(at_size(100.0), matrix());
    assert!(at_size(1000.0).is_empty(), "another size");
    // A block later, the row at the bound is past it.
    put("bybit", "ETH/USDC", 133);
    assert!(snapshot("MON/USDC").is_empty());
    assert_eq!(matrix(), ["bybit ETH/USDC @133"]);
    assert_eq!(at_size(100.0), matrix());
}

/// `evm_threads = 6`: 2 fast threads and 3 bulk (and 1 for depth).
const FAST_THREADS: usize = 2;
const BULK_THREADS: usize = 3;
/// ThogAMM's time a call on beta.
const PER_CALL: Duration = Duration::from_micros(290);

/// The EVM as a cost: each call takes `PER_CALL` of one thread. A frame
/// job's batch runs on the fast threads; a background batch of more than
/// 64 calls on the bulk threads, a shorter one on the fast threads. A batch
/// spreads over its pool's threads, and runs on after its job gives up, as
/// a pass on the EVM's threads does.
struct Lane {
    fast: Arc<Semaphore>,
    bulk: Arc<Semaphore>,
    watched: bool,
}

#[async_trait]
impl CallExecutor for Lane {
    async fn call_batch(&self, calls: &[CallSpec], _: BlockRef) -> Result<Vec<CallOutcome>, VenueError> {
        let (pool, n) =
            if self.watched || calls.len() <= 64 { (&self.fast, FAST_THREADS) } else { (&self.bulk, BULK_THREADS) };
        let parts: Vec<JoinHandle<()>> = (0..n)
            .map(|i| calls.len() / n + usize::from(i < calls.len() % n))
            .filter(|&c| c > 0)
            .map(|c| {
                let pool = pool.clone();
                tokio::spawn(async move {
                    let _thread = pool.acquire_owned().await;
                    tokio::time::sleep(PER_CALL * c as u32).await;
                })
            })
            .collect();
        for p in parts {
            let _ = p.await;
        }
        Ok(calls.iter().map(|_| CallOutcome::Return(Vec::new())).collect())
    }

    async fn storage_batch(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        _: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError> {
        Ok(reads.iter().map(|_| Ok([0; 32])).collect())
    }

    fn label(&self) -> &str {
        "evm"
    }
}

/// A ThogAMM-sized venue: `per_leg` calls for each of its markets with a
/// mid in its frame and each size, in one batch.
struct Heavy {
    id: String,
    markets: Vec<String>,
    per_leg: usize,
}

#[async_trait]
impl Venue for Heavy {
    fn id(&self) -> &str {
        &self.id
    }
    fn meta(&self) -> Vec<VenueMeta> {
        vec![]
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
        self.markets.clone()
    }
    async fn quote(&self, cx: &QuoteCx<'_>, sizes: &[f64]) -> Result<Vec<QuoteRow>, VenueError> {
        let priced: Vec<&String> = self.markets.iter().filter(|m| cx.pricer.pair_mid(m) > 0.0).collect();
        let call = CallSpec { from: None, to: [0; 20], data: Vec::new(), gas_limit: 8_000_000 };
        cx.exec.call_batch(&vec![call; priced.len() * sizes.len() * self.per_leg], cx.block).await?;
        Ok(priced.iter().flat_map(|m| sizes.iter().map(|&s| leg(&self.id, m, s, 0.0))).collect())
    }
}

/// What a run of heavy venues showed: each block's frame time (to its last
/// venue's frame answer), every change of k, and each venue's timings over
/// the run's last minute.
struct HeavyRun {
    frames_ms: Vec<f64>,
    changes: Vec<RotationChange>,
    timings: HashMap<String, VenueTiming>,
}

/// `venues` heavy venues quoting `n` blocks 300 ms apart (beta's spacing).
async fn heavy(venues: usize, n: u64, markets: &[String], per_leg: usize) -> HeavyRun {
    let (fast, bulk) = (Arc::new(Semaphore::new(FAST_THREADS)), Arc::new(Semaphore::new(BULK_THREADS)));
    let lane = |watched| Arc::new(Routes::new(Arc::new(Lane { fast: fast.clone(), bulk: bulk.clone(), watched })));
    let all: Vec<Arc<dyn Venue>> = (0..venues)
        .map(|i| Arc::new(Heavy { id: format!("heavy{i}"), markets: markets.to_vec(), per_leg }) as Arc<dyn Venue>)
        .collect();
    let e = Engine::new(all, lane(false), lane(true), prices(), Registry::get(), Duration::from_millis(150));
    let (mut rx, mut rotation) = (e.published.subscribe(), e.rotation_changes.subscribe());
    let (mut frames_ms, mut changes) = (Vec::new(), Vec::new());
    for b in 1..=n {
        let t0 = Instant::now();
        e.on_executed(block(b), 0);
        let mut answered = 0;
        while answered < venues {
            let q = tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .expect("a frame answer")
                .expect("kept up");
            if q.phase == Phase::Watched && q.block == b && q.venue.starts_with("heavy") {
                assert_eq!(q.outcome, Outcome::Published, "{} at block {b}", q.venue);
                answered += 1;
            }
        }
        frames_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        tokio::time::sleep_until(t0 + Duration::from_millis(300)).await;
        changes.extend(drain(&mut rotation));
    }
    HeavyRun { frames_ms, changes, timings: e.timings() }
}

/// Heavy venues on the EVM's threads: each makes ThogAMM's ~517 calls a
/// block at k = 1, every call 0.29 ms of a thread. However many there are,
/// every frame answer is in well within the deadline; past what the bulk
/// threads hold in 150 ms, k rises instead of venues missing the frame.
#[tokio::test(start_paused = true)]
async fn heavy_venues_rotate_their_background_while_every_frame_stays_within_its_deadline() {
    let reg = Registry::get();
    let frame = FramePricer::capture(&prices(), reg);
    let markets: Vec<String> = reg.markets().filter(|m| frame.pair_mid(m) > 0.0).map(str::to_string).collect();
    let per_leg = (517.0 / (markets.len() * reg.sizes_usd.len()) as f64).round() as usize;
    for venues in [1, 3, 6, 11] {
        let r = heavy(venues, 300, &markets, per_leg).await;
        let mut frames = r.frames_ms.clone();
        frames.sort_by(f64::total_cmp);
        let (p50, max) = (frames[frames.len() / 2], frames[frames.len() - 1]);
        let ks: Vec<usize> = r.timings.values().map(|t| t.background.k).collect();
        let sum = |f: fn(&BackgroundTiming) -> usize| r.timings.values().map(|t| f(&t.background)).sum::<usize>();
        let oldest = r.timings.values().filter_map(|t| t.background.oldest_leg_ms).fold(0.0, f64::max);
        eprintln!(
            "{venues:>2} venues ({} markets × 4 sizes × {per_leg} calls): frame p50 {p50:.1} ms, max {max:.1} ms; \
             k {}..{} at the end after {} changes; the last minute's background jobs: {} published, {} late, {} busy; \
             oldest background leg {oldest:.0} ms",
            markets.len(),
            ks.iter().min().unwrap(),
            ks.iter().max().unwrap(),
            r.changes.len(),
            sum(|b| b.published),
            sum(|b| b.late),
            sum(|b| b.busy),
        );
        assert!(max < 50.0, "{venues} venues: a frame took {max} ms");
        assert!(r.timings.values().all(|t| t.background.published > 0), "{venues} venues: a background stalled");
        assert!(oldest < 10_000.0, "{venues} venues: a leg {oldest} ms old");
        if venues == 1 {
            assert!(r.changes.is_empty() && sum(|b| b.late) == 0, "one fits at k = 1");
        }
        if venues == 11 {
            let rose = |id: &str| r.changes.iter().any(|c| c.venue == id && c.to > 1);
            assert!((0..venues).all(|i| rose(&format!("heavy{i}"))), "every venue's k rose");
        }
    }
}
