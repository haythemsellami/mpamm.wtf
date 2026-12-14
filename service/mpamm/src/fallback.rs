//! Fallback mode (docs/architecture.md → Failure modes): when the local node
//! stops, falls behind or its ring can't be read (a node upgrade the service
//! build doesn't know yet), heads, quotes and final blocks come from the
//! hosted hot node, a few hundred ms slower; when the local node is healthy
//! again for a while, everything moves back.
//!
//! - Heads: the hot node's `latest` block, polled (its `monadNewHeads`
//!   WebSocket can replace the poll), each new one quoted as the ring's
//!   executed blocks are, with every venue's quote reads pinned to its hash on
//!   the hot node (`Routes::enter_fallback`). Depth curves share the routing,
//!   and the wrapper rates read the hot node too: the local one is down or
//!   behind. The state mirror is invalidated (whatever the ring delivers
//!   next seeds it again from a final block). Leaving restores the
//!   configured routing, in-process venues included. Either switch resets
//!   depth's head first, and the ring's blocks are handed on under the lock
//!   the switch holds, so no head is read on the other node.
//! - Trades: every height up to the hot node's `finalized` is handed to the
//!   pipeline as a height to read over RPC (local skipped, hot, then
//!   archive), so gas stays exact. The pipeline drops heights already
//!   committed and reads skipped ones first, so the ring taking over again
//!   needs no handshake. At most `FEED_MAX` heights wait ahead of its cursor
//!   (a long catch-up never queues the whole gap), and an empty store starts
//!   at finality, as the ring starts at the tip: never at block 1.
//!
//! Detection is a pure state machine (`Detector`), driven every 250 ms.

use std::{
    ops::RangeInclusive,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use mpamm_chain::{parse_b32, parse_quantity, Rpc};
use mpamm_core::{CallExecutor, Routes};
use mpamm_pipeline::{Input, Stats};
use mpamm_ring::{live::FollowStats, MissingReason};
use mpamm_types::NoteLevel;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::json;
use tokio::sync::mpsc;

use crate::notes::NoteBuffer;

/// No execution event for this long while running locally: the node is down.
pub const QUIET_MS: u64 = 5_000;
/// Our head this far behind the hosted head …
pub const BEHIND_BLOCKS: u64 = 10;
/// … for this long: the node is behind.
pub const BEHIND_MS: u64 = 30_000;
/// The local node healthy (fresh events, at the hosted head) this long: back.
pub const RECOVER_MS: u64 = 10_000;
/// Heights handed to the pipeline and not yet committed, at most.
const FEED_MAX: u64 = 400;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Obs {
    pub now_ms: u64,
    pub ring_open: bool,
    pub last_event_age_ms: Option<u64>,
    pub ring_newest: u64,
    pub hot_head: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Transition {
    Enter(String),
    Exit,
}

#[derive(Debug, Default)]
pub struct Detector {
    active: bool,
    behind_since: Option<u64>,
    quiet_since: Option<u64>,
    healthy_since: Option<u64>,
}

impl Detector {
    pub fn active(&self) -> bool {
        self.active
    }

    pub fn step(&mut self, o: Obs) -> Option<Transition> {
        let fresh = o.ring_open && o.last_event_age_ms.is_some_and(|a| a < QUIET_MS);
        let behind = o.hot_head.is_some_and(|h| h > o.ring_newest + BEHIND_BLOCKS);
        if !self.active {
            // Quiet is timed by the detector too: a ring that never opened
            // reports no age at all.
            if fresh {
                self.quiet_since = None;
            } else {
                self.quiet_since.get_or_insert(o.now_ms);
            }
            if behind {
                self.behind_since.get_or_insert(o.now_ms);
            } else {
                self.behind_since = None;
            }
            let reason = match (self.quiet_since, self.behind_since) {
                (Some(t), _) if o.now_ms - t >= QUIET_MS || o.last_event_age_ms.is_some_and(|a| a >= QUIET_MS) => {
                    Some(if o.ring_open {
                        format!(
                            "the local node has gone quiet (no execution event for {} ms)",
                            o.last_event_age_ms.unwrap_or(o.now_ms - t)
                        )
                    } else {
                        "the event ring can't be read".to_string()
                    })
                }
                (_, Some(t)) if o.now_ms - t >= BEHIND_MS => Some(format!(
                    "the local node trails the hosted head by {} blocks",
                    o.hot_head.unwrap_or(0).saturating_sub(o.ring_newest)
                )),
                _ => None,
            };
            if let Some(r) = reason {
                *self = Detector { active: true, ..Detector::default() };
                return Some(Transition::Enter(r));
            }
            return None;
        }
        let healthy = o.ring_open
            && o.last_event_age_ms.is_some_and(|a| a < 1_000)
            && o.hot_head.is_none_or(|h| o.ring_newest + 3 >= h);
        if healthy {
            let since = *self.healthy_since.get_or_insert(o.now_ms);
            if o.now_ms - since >= RECOVER_MS {
                *self = Detector::default();
                return Some(Transition::Exit);
            }
        } else {
            self.healthy_since = None;
        }
        None
    }
}

/// What `/api/health` shows.
#[derive(Debug, Default)]
pub struct FallbackStats {
    pub active: AtomicBool,
    pub since_ms: AtomicU64,
    pub hot_head: AtomicU64,
    pub heads: AtomicU64,
    /// When the last new hosted head was quoted (unix ms).
    pub last_head_ms: AtomicU64,
    pub fed: AtomicU64,
    pub reason: Mutex<Option<String>>,
    pub entered: AtomicU64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackView {
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub hot_head: u64,
    /// Heads quoted and heights handed to the pipeline, over this run.
    pub heads: u64,
    /// When the last new hosted head was quoted (unix ms; 0: never).
    pub last_head_ms: u64,
    pub fed: u64,
    /// Times fallback mode was entered.
    pub entered: u64,
}

impl FallbackStats {
    pub fn view(&self) -> FallbackView {
        let active = self.active.load(Ordering::Relaxed);
        FallbackView {
            active,
            since_ms: active.then(|| self.since_ms.load(Ordering::Relaxed)),
            reason: if active { self.reason.lock().clone() } else { None },
            hot_head: self.hot_head.load(Ordering::Relaxed),
            heads: self.heads.load(Ordering::Relaxed),
            last_head_ms: self.last_head_ms.load(Ordering::Relaxed),
            fed: self.fed.load(Ordering::Relaxed),
            entered: self.entered.load(Ordering::Relaxed),
        }
    }
}

pub struct Driver {
    /// The hosted hot node: heads and finality.
    pub hot: Rpc,
    /// Every venue's quote and depth reads in fallback mode.
    pub hot_exec: Arc<dyn CallExecutor>,
    /// The wrapper rates' client in fallback mode, and the local one they
    /// return to.
    pub hot_rates: Rpc,
    pub local_rates: Rpc,
    /// The quote engine's and depth's routing.
    pub routes: Arc<Routes>,
    /// The in-process venues' state, if any: fallback mode drops it.
    pub mirror: Option<Arc<mpamm_evm::StateMirror>>,
    pub engine: Arc<mpamm_quotes::Engine>,
    pub depth: Arc<mpamm_quotes::depth::Depth>,
    pub prices: Arc<mpamm_pricing::Prices>,
    pub ring: Arc<FollowStats>,
    pub pipeline: Arc<Stats>,
    pub feed: mpsc::UnboundedSender<Input>,
    /// Read by the pipeline's fetcher: skip the local node.
    pub skip_local: Arc<AtomicBool>,
    /// Held to switch the routing, and by whatever hands the ring's blocks
    /// to the quote engine and depth (`run.rs`) while it checks
    /// `skip_local` and hands one on: no block is quoted with the other
    /// node's routing.
    pub switching: Arc<Mutex<()>>,
    pub stats: Arc<FallbackStats>,
    pub notes: Arc<NoteBuffer>,
}

fn now_ms() -> u64 {
    mpamm_ring::live::now_ms()
}

async fn block_tag(rpc: &Rpc, tag: &str) -> Option<(u64, [u8; 32])> {
    let b = rpc.call("eth_getBlockByNumber", json!([tag, false])).await.ok()?;
    Some((parse_quantity(&b["number"])?, parse_b32(&b["hash"])?))
}

/// The heights to hand the pipeline this tick: from `next` (the first not
/// yet handed over this episode; 0 before any) or just past the `cursor`,
/// through `finalized`, never more than `FEED_MAX` past the cursor. With no
/// cursor (an empty store), only `finalized` itself, once: the pipeline's
/// first commit gives the next tick a cursor to follow.
fn feed_range(next: u64, cursor: u64, finalized: u64) -> Option<RangeInclusive<u64>> {
    let (from, until) = if cursor == 0 {
        if next > 0 {
            return None;
        }
        (finalized, finalized)
    } else {
        (next.max(cursor + 1), finalized.min(cursor + FEED_MAX))
    };
    (from > 0 && from <= until).then_some(from..=until)
}

impl Driver {
    pub async fn run(self) {
        let mut d = Detector::default();
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        let mut last_head: Option<(u64, [u8; 32])> = None;
        let mut next_feed = 0u64;
        let mut polls = 0u64;
        loop {
            tick.tick().await;
            polls += 1;
            // The hosted head: every tick in fallback, every second otherwise.
            let hot_head = if d.active() || polls.is_multiple_of(4) {
                match self.hot.block_number().await {
                    Ok(h) => {
                        self.stats.hot_head.store(h, Ordering::Relaxed);
                        Some(h)
                    }
                    Err(_) => None,
                }
            } else {
                Some(self.stats.hot_head.load(Ordering::Relaxed)).filter(|h| *h > 0)
            };
            let ring = self.ring.view();
            let obs = Obs {
                now_ms: now_ms(),
                ring_open: ring.ring_open,
                last_event_age_ms: ring.last_event_age_ms,
                ring_newest: ring.newest_block,
                hot_head,
            };
            match d.step(obs) {
                Some(Transition::Enter(reason)) => {
                    tracing::info!(target: "fallback", "entering fallback mode: {reason}");
                    self.notes.note(
                        now_ms() as f64,
                        NoteLevel::Warn,
                        "fallback.enter",
                        None,
                        &format!("fallback mode: {reason}; heads, quotes and final blocks from the hosted node"),
                    );
                    *self.stats.reason.lock() = Some(reason);
                    self.stats.since_ms.store(now_ms(), Ordering::Relaxed);
                    self.stats.active.store(true, Ordering::Relaxed);
                    self.stats.entered.fetch_add(1, Ordering::Relaxed);
                    // The ring's executed blocks stop reaching the quote
                    // engine first: from here this driver alone feeds it.
                    // Depth forgets the local head before its reads move.
                    {
                        let _switching = self.switching.lock();
                        self.skip_local.store(true, Ordering::Release);
                        self.depth.reset_head();
                        self.routes.enter_fallback(self.hot_exec.clone());
                    }
                    if let Some(m) = &self.mirror {
                        m.invalidate("fallback mode");
                    }
                    self.prices.use_rpc(self.hot_rates.clone());
                    next_feed = 0;
                    last_head = None;
                }
                Some(Transition::Exit) => {
                    let secs = now_ms().saturating_sub(self.stats.since_ms.load(Ordering::Relaxed)) / 1000;
                    tracing::info!(target: "fallback", "leaving fallback mode after {secs} s");
                    self.notes.note(
                        now_ms() as f64,
                        NoteLevel::Info,
                        "fallback.exit",
                        None,
                        &format!("back on the local node after {secs} s in fallback mode"),
                    );
                    self.stats.active.store(false, Ordering::Relaxed);
                    // Local reads are back before the ring's blocks are
                    // quoted again: a local hash never goes to the hosted
                    // node, nor a hosted head to the local one.
                    {
                        let _switching = self.switching.lock();
                        self.depth.reset_head();
                        self.routes.exit_fallback();
                        self.prices.use_rpc(self.local_rates.clone());
                        self.skip_local.store(false, Ordering::Release);
                    }
                }
                None => {}
            }
            if !d.active() {
                continue;
            }
            // Heads: each new proposed block, quoted on the hosted node.
            if let Some(head) = block_tag(&self.hot, "latest").await {
                if last_head != Some(head) {
                    last_head = Some(head);
                    self.stats.heads.fetch_add(1, Ordering::Relaxed);
                    self.stats.last_head_ms.store(now_ms(), Ordering::Relaxed);
                    let block = mpamm_core::BlockRef { number: head.0, id: head.1, hash: head.1 };
                    self.engine.on_executed(block, u128::from(now_ms()) * 1_000_000);
                    self.depth.on_executed(block);
                }
            }
            // Final heights, handed to the pipeline in order.
            if let Some((finalized, _)) = block_tag(&self.hot, "finalized").await {
                let cursor = self.pipeline.cursor.load(Ordering::Relaxed);
                if let Some(heights) = feed_range(next_feed, cursor, finalized) {
                    next_feed = heights.end() + 1;
                    for n in heights {
                        if self.feed.send(Input::Missing { number: n, reason: MissingReason::Fallback }).is_err() {
                            return;
                        }
                        self.stats.fed.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obs(now: u64, open: bool, age: Option<u64>, newest: u64, hot: Option<u64>) -> Obs {
        Obs { now_ms: now, ring_open: open, last_event_age_ms: age, ring_newest: newest, hot_head: hot }
    }

    #[test]
    fn a_quiet_node_enters_fallback_after_the_quiet_time() {
        let mut d = Detector::default();
        assert_eq!(d.step(obs(0, true, Some(100), 100, Some(100))), None);
        assert_eq!(d.step(obs(1_000, true, Some(4_900), 100, Some(110))), None);
        match d.step(obs(2_000, true, Some(5_100), 100, Some(112))) {
            Some(Transition::Enter(r)) => assert!(r.contains("gone quiet"), "{r}"),
            other => panic!("{other:?}"),
        }
        assert!(d.active());
    }

    #[test]
    fn a_ring_that_never_opens_enters_after_the_quiet_time() {
        let mut d = Detector::default();
        assert_eq!(d.step(obs(0, false, None, 0, Some(100))), None);
        assert_eq!(d.step(obs(4_000, false, None, 0, Some(110))), None);
        match d.step(obs(5_000, false, None, 0, Some(112))) {
            Some(Transition::Enter(r)) => assert!(r.contains("can't be read"), "{r}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_node_behind_enters_only_after_thirty_seconds() {
        let mut d = Detector::default();
        assert_eq!(d.step(obs(0, true, Some(10), 100, Some(120))), None);
        assert_eq!(d.step(obs(20_000, true, Some(10), 150, Some(170))), None);
        // Caught up for a moment: the clock restarts.
        assert_eq!(d.step(obs(25_000, true, Some(10), 175, Some(180))), None);
        assert_eq!(d.step(obs(40_000, true, Some(10), 200, Some(220))), None);
        match d.step(obs(70_000, true, Some(10), 250, Some(270))) {
            Some(Transition::Enter(r)) => assert!(r.contains("trails the hosted head by 20"), "{r}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_hosted_node_down_never_enters_on_its_own() {
        let mut d = Detector::default();
        for t in (0..100_000).step_by(250) {
            assert_eq!(d.step(obs(t, true, Some(50), 100 + t / 400, None)), None);
        }
    }

    #[test]
    fn the_feed_stays_within_reach_of_the_cursor() {
        // Far behind: 400 past the cursor, then only as the cursor moves.
        assert_eq!(feed_range(0, 1_000, 50_000), Some(1_001..=1_400));
        assert_eq!(feed_range(1_401, 1_000, 50_000), None);
        assert_eq!(feed_range(1_401, 1_150, 50_000), Some(1_401..=1_550));
        // Caught up: up to finality, nothing twice.
        assert_eq!(feed_range(0, 49_990, 50_000), Some(49_991..=50_000));
        assert_eq!(feed_range(50_001, 49_995, 50_000), None);
        assert_eq!(feed_range(50_001, 50_000, 50_002), Some(50_001..=50_002));
        // Committed past what was handed over (the ring came back): from the cursor.
        assert_eq!(feed_range(1_200, 1_300, 1_310), Some(1_301..=1_310));
    }

    #[test]
    fn an_empty_store_starts_at_finality_never_at_block_one() {
        assert_eq!(feed_range(0, 0, 50_000), Some(50_000..=50_000));
        // Handed over, not committed yet: nothing more until there is a cursor.
        assert_eq!(feed_range(50_001, 0, 50_010), None);
        assert_eq!(feed_range(50_001, 50_000, 50_010), Some(50_001..=50_010));
        assert_eq!(feed_range(0, 0, 0), None, "no finality read yet");
    }

    #[test]
    fn it_leaves_only_after_ten_healthy_seconds() {
        let mut d = Detector::default();
        d.step(obs(0, true, Some(9_000), 100, Some(200)));
        assert!(d.active());
        assert_eq!(d.step(obs(1_000, true, Some(200), 198, Some(200))), None);
        // A relapse restarts the clock.
        assert_eq!(d.step(obs(6_000, true, Some(2_000), 210, Some(215))), None);
        assert_eq!(d.step(obs(7_000, true, Some(100), 216, Some(217))), None);
        assert_eq!(d.step(obs(16_000, true, Some(100), 240, Some(241))), None);
        assert_eq!(d.step(obs(17_000, true, Some(100), 243, Some(243))), Some(Transition::Exit));
        assert!(!d.active());
    }

    /// A venue quoting MON/USDC at fixed prices, recording which executor
    /// and block each quote was handed.
    struct Recording(Mutex<Vec<(String, [u8; 32])>>);

    #[async_trait::async_trait]
    impl mpamm_core::Venue for Recording {
        fn id(&self) -> &str {
            "stub"
        }
        fn meta(&self) -> Vec<mpamm_types::VenueMeta> {
            vec![mpamm_types::VenueMeta {
                id: "stub".into(),
                name: "Stub".into(),
                color: mpamm_types::ThemeColor { light: "#000".into(), dark: "#fff".into() },
                kind: mpamm_types::VenueKind::Amm,
                role: mpamm_types::VenueRole::Venue,
                taker: None,
                taker_bps: None,
                since_utc: None,
                quote_note: None,
            }]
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
        ) -> Result<Vec<mpamm_types::Fill>, mpamm_core::VenueError> {
            Ok(vec![])
        }
        fn markets(&self) -> Vec<String> {
            vec!["MON/USDC".into()]
        }
        async fn quote(
            &self,
            cx: &mpamm_core::QuoteCx<'_>,
            sizes: &[f64],
        ) -> Result<Vec<mpamm_types::QuoteRow>, mpamm_core::VenueError> {
            self.0.lock().push((cx.exec.label().to_string(), cx.block.hash));
            Ok(sizes
                .iter()
                .map(|&size_usd| mpamm_types::QuoteRow {
                    venue_id: "stub".into(),
                    market: "MON/USDC".into(),
                    size_usd,
                    bid_bps: -5.0,
                    ask_bps: 5.0,
                    bid_px: 0.0199,
                    ask_px: 0.0201,
                    spread_bps: 10.0,
                    filled_full: true,
                    one_sided: None,
                    fee_bps: 0.0,
                    cex_ask_bps: None,
                    cex_bid_bps: None,
                    ts: 0.0,
                })
                .collect())
        }
    }

    /// A watched market's depth follows the hosted heads in fallback mode,
    /// as it follows the ring's executed blocks otherwise, its venues read
    /// on the hosted node, and never a head of one node on the other.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn depth_follows_the_hosted_heads_in_fallback_mode() {
        use axum::{routing::post, Json, Router};
        use mpamm_chain::RpcExecutor;
        use mpamm_pricing::{Fees, Prices};
        use mpamm_quotes::{depth::Depth, Engine};
        use serde_json::Value;

        // The hosted node: head 100, final 96; its head takes a second to
        // read, longer than depth waits between passes.
        let head_hash = format!("0x{}", "ab".repeat(32));
        let hash = head_hash.clone();
        let node = move |Json(call): Json<Value>| {
            let hash = hash.clone();
            async move {
                let result = match (call["method"].as_str(), call["params"][0].as_str()) {
                    (Some("eth_blockNumber"), _) => json!("0x64"),
                    (Some("eth_getBlockByNumber"), Some("latest")) => {
                        tokio::time::sleep(Duration::from_secs(1)).await;
                        json!({ "number": "0x64", "hash": hash })
                    }
                    (Some("eth_getBlockByNumber"), _) => {
                        json!({ "number": "0x60", "hash": format!("0x{}", "cd".repeat(32)) })
                    }
                    _ => Value::Null,
                };
                Json(json!({ "jsonrpc": "2.0", "id": call["id"], "result": result }))
            }
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, Router::new().route("/", post(node))).await.unwrap() });

        let registry = mpamm_registry::Registry::get();
        let prices = Prices::new(registry, Fees::default());
        let local = Arc::new(RpcExecutor::new(Rpc::new("local", "http://127.0.0.1:9", Duration::from_secs(1))));
        let routes = Arc::new(Routes::new(local));
        let deadline = Duration::from_millis(150);
        let engine = Engine::new(vec![], routes.clone(), prices.clone(), registry, deadline);
        let venue = Arc::new(Recording(Mutex::new(Vec::new())));
        let interval = Duration::from_millis(300);
        let depth = Depth::new(vec![venue.clone()], routes.clone(), prices.clone(), registry, deadline, interval);
        tokio::spawn(depth.clone().run());
        let mut curves = depth.watch("MON/USDC");
        // The ring's last blocks: one quoted, the next waiting out the
        // interval when fallback mode starts.
        let local = |n: u64, h: u8| mpamm_core::BlockRef { number: n, id: [h; 32], hash: [h; 32] };
        depth.on_executed(local(98, 0x11));
        tokio::time::sleep(Duration::from_millis(50)).await;
        depth.on_executed(local(99, 0x12));
        // The ring's last event a minute ago: fallback from the first tick.
        let ring = Arc::new(FollowStats::default());
        ring.ring_open.store(true, Ordering::Relaxed);
        ring.last_event_unix_ms.store(now_ms() - 60_000, Ordering::Relaxed);
        let (feed, _pipeline) = mpsc::unbounded_channel();
        let stats = Arc::new(FallbackStats::default());
        // An in-process venue's state: nothing it held may outlive the switch.
        struct NoNode;
        impl mpamm_evm::Fetch for NoNode {
            fn accounts(
                &self,
                _: &[alloy_primitives::Address],
                _: alloy_primitives::B256,
            ) -> Result<Vec<mpamm_evm::Fetched>, String> {
                Err("no node".into())
            }
            fn storage(
                &self,
                _: &[(alloy_primitives::Address, alloy_primitives::U256)],
                _: alloy_primitives::B256,
            ) -> Result<Vec<alloy_primitives::U256>, String> {
                Err("no node".into())
            }
        }
        let watch = Arc::new(arc_swap::ArcSwap::from_pointee(mpamm_ring::WatchSet::default()));
        let mirror = mpamm_evm::StateMirror::new(watch, Arc::new(NoNode), []);
        let driver = Driver {
            hot: Rpc::new("hot", url.clone(), Duration::from_secs(2)),
            hot_exec: Arc::new(RpcExecutor::new(Rpc::new("hot", url.clone(), Duration::from_secs(2)))),
            hot_rates: Rpc::new("hot", url.clone(), Duration::from_secs(10)),
            local_rates: Rpc::new("local", "http://127.0.0.1:9", Duration::from_secs(10)),
            routes: routes.clone(),
            mirror: Some(mirror.clone()),
            engine,
            depth,
            prices,
            ring,
            pipeline: Arc::new(Stats::default()),
            feed,
            skip_local: Arc::new(AtomicBool::new(false)),
            switching: Arc::new(Mutex::new(())),
            stats: stats.clone(),
            notes: NoteBuffer::new(),
        };
        tokio::spawn(driver.run());

        let hosted = async {
            loop {
                curves.changed().await.unwrap();
                let s: Value = serde_json::from_str(curves.borrow().as_deref().unwrap()).unwrap();
                if s["blockHash"] == json!(head_hash) {
                    return s;
                }
            }
        };
        let snapshot = tokio::time::timeout(Duration::from_secs(5), hosted).await.expect("a snapshot at the head");
        assert!(stats.active.load(Ordering::Relaxed));
        assert_eq!(snapshot["asOfBlock"], json!(100));
        assert_eq!(snapshot["venues"][0]["venueId"], json!("stub"), "{snapshot}");
        assert_eq!(snapshot["missingVenues"], json!([]));
        let seen = venue.0.lock().clone();
        assert_eq!(seen.first(), Some(&("local".to_string(), [0x11; 32])), "{seen:?}");
        assert_eq!(seen.last(), Some(&("hot".to_string(), [0xab; 32])), "{seen:?}");
        // The local head waiting at the switch was dropped, not read on the
        // hosted node.
        assert!(seen.iter().all(|(label, hash)| (label == "hot") == (*hash == [0xab; 32])), "{seen:?}");
        let m = mirror.view_stats();
        assert_eq!((m.invalidations, m.last_invalidation.as_deref()), (1, Some("fallback mode")));
    }
}
