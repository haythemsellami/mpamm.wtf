//! The service behind today's REST routes and v2 stream (`mpamm-api`):
//! what the dashboard reads, built from the service's own parts.
//!
//! - Quote frames: the engine's per-venue answers for the watched
//!   selections assembled per block (`frames`), kept for the Execution
//!   tab's chart, statistics and each venue's LAG behind its reference
//!   (`history`, `lag`). The venues' background answers join the history's
//!   frames, never a frame on the stream; the full matrix REST serves, and
//!   a quote topic's snapshot, are every venue's latest rows (the engine's
//!   board).
//! - The tape: trades as the pipeline commits them, and again when their
//!   markouts arrive (the client upserts by id).
//! - Volume and gas by day: read from the store once, then each committed
//!   block's own added in memory exactly as the store added it (`daily`),
//!   and read again only at a new UTC day, after missed blocks or a repair.
//!   The stream carries the day a block changed. One task keeps the tape
//!   and both series, so a read and the blocks after it never interleave.
//! - Fills: the store, read on blocking threads through a pool of read-only
//!   connections (WAL: commits never wait on a reader; `crate::reads`).
//!   Concurrent asks for the same fills page share one read.
//! - The leaderboard and markout curves of each window: kept warm and
//!   already encoded (`EncodedSnapshot`), rebuilt in the background as the
//!   trades, marks and curves under them change (`warm`). A request is
//!   served the last build at once, never a computation; only one that
//!   comes before a window's first build waits for it.
//! - Market state: rebuilt every second.
//! - Depth curves: the depth engine's latest snapshot per market, computed
//!   while someone watches it (`mpamm_quotes::depth`); REST reads it, the
//!   SSE route and stream topic watch it.
//!
//! The API calls the in-memory methods under its stream lock, so they only
//! copy what is here; anything that touches SQLite is one of the async ones.

mod daily;
mod frames;
mod history;
mod lag;

use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use async_trait::async_trait;
use indexmap::IndexMap;
use mpamm_analytics::{CurveRowRef, CurvesBuilder, LbRowRef, LeaderboardBuilder};
use mpamm_api::{ApiSource, EncodedSnapshot, SourceError};
use mpamm_core::Venue;
use mpamm_pipeline::Committed;
use mpamm_pricing::Prices;
use mpamm_quotes::{depth::Depth, Engine, Outcome, Phase, VenueQuote};
use mpamm_registry::Registry;
use mpamm_ring::live::now_ms;
use mpamm_store::Store;
use mpamm_types::{
    utc_day, CompactQuoteHistory, DailyVolume, DataSourceMode, Fill, FillCursor, FillFilter, GasResponse,
    LeaderboardResponse, MarketState, MarkoutCurvesResponse, QuoteRow, QuoteSnapshot, QuoteStatsResponse, RpcStatus,
    Side, StreamMessage, StreamState, TailStatus, VenueMeta, LEADERBOARD_WINDOW_DAYS,
};
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::{broadcast, mpsc, watch};

use daily::Daily;
pub use frames::Assembler;
pub use history::ExecutionHistory;

#[cfg(test)]
mod tests;

/// Trades the tape keeps (today's `/api/markets` carries 400).
const TAPE: usize = 400;
/// Chain time the committed tip may trail the newest proposal and still
/// read as live (today's): finality is ~3 blocks, a restart's catch-up is
/// seconds. Only past it does the state carry `tail` (the stream's budget).
const TAIL_LAG_SHOWN_MS: f64 = 120_000.0;
/// Behind by that much and nothing committed for this long is held: the
/// state that needs a human, as opposed to catching up.
const TAIL_HELD_MS: u64 = 120_000;
/// Monad's block time: one quote frame per block.
const QUOTE_CADENCE_MS: f64 = 400.0;
/// No new block from any source for this long: the RPC chip says DOWN.
const SOURCE_DOWN_MS: u64 = 5_000;
/// Store reads at once, and how many of them may be aggregations (a 30-day
/// window scans every trade in it): the rest stay free for the tape, volume
/// and fills. The warmer takes one aggregation at a time.
pub const READS: usize = 4;
const AGGREGATIONS: usize = 2;

/// When the warmer rebuilds a window's aggregation (stale while it
/// revalidates: requests get the last build meanwhile): at most every
/// `fresh` while the trades, marks or curves under it change, and every
/// `roll` whatever happens, since its start moves on. A history repair
/// rebuilds every window at once.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Cadence {
    pub(crate) fresh: Duration,
    pub(crate) roll: Duration,
}

/// The warmer's cadences, per window (`LEADERBOARD_WINDOW_DAYS` order), and
/// how often it looks at them.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Warming {
    pub(crate) tick: Duration,
    pub(crate) leaderboard: [Cadence; 3],
    pub(crate) curves: [Cadence; 3],
}

const fn every(fresh_s: u64, roll_s: u64) -> Cadence {
    Cadence { fresh: Duration::from_secs(fresh_s), roll: Duration::from_secs(roll_s) }
}

/// The dashboard polls a leaderboard every 30 s and the curves every 60 s.
/// The 1-day board, which every open dashboard reads, follows trades within
/// 5 s plus up to one warming pass (whatever else is due, then a `tick`); a
/// 30-day window reads a million trades, so once a minute at most.
const WARMING: Warming = Warming {
    tick: Duration::from_secs(1),
    leaderboard: [every(5, 60), every(30, 60), every(60, 60)],
    curves: [every(30, 60), every(60, 60), every(120, 120)],
};

/// A window whose build is this many `roll`s old, or that has none in a
/// service that old, raises `aggregation_stale` on `/api/health`. Its
/// rebuilds keep failing (each tried again a `fresh` after the last), and
/// its routes keep answering from the old build: a `generatedAt` that stops
/// moving.
const STALE_ROLLS: u32 = 3;

/// The two aggregations each window keeps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Agg {
    Leaderboard,
    Curves,
}

/// The order a warming pass rebuilds in: the 1-day windows first, so they
/// are warm within moments of a start.
const WARM_ORDER: [(Agg, usize); 6] = [
    (Agg::Leaderboard, 0),
    (Agg::Curves, 0),
    (Agg::Leaderboard, 1),
    (Agg::Curves, 1),
    (Agg::Leaderboard, 2),
    (Agg::Curves, 2),
];

/// The change counts a build starts from: changes under its aggregation,
/// and history repairs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Seen {
    changes: u64,
    repairs: u64,
}

/// One window's aggregation, kept encoded.
#[derive(Default)]
struct Slot {
    snap: Option<Arc<EncodedSnapshot>>,
    /// When the last build to succeed (the one that made `snap`) started,
    /// and what it had seen: `/api/health` shows how old it is.
    built: Option<(Instant, Seen)>,
    /// When a build last failed: the warmer waits a `fresh` to try again.
    failed: Option<Instant>,
}

/// How old the build each window serves is, in ms (`null` before its
/// first), by aggregation and window: `/api/health`'s `aggregationAgeMs`.
#[derive(Default, Serialize)]
pub struct AggregationAges {
    pub leaderboard: BTreeMap<u32, Option<u64>>,
    pub curves: BTreeMap<u32, Option<u64>>,
    /// The windows `STALE_ROLLS` rolls old, described: `aggregation_stale`.
    #[serde(skip)]
    pub stale: Vec<String>,
}

/// An aggregation and its encoding: the encoding stays in its window's
/// slot, the value goes to a request that waited for the build.
type Built<T> = Arc<(T, Arc<EncodedSnapshot>)>;

/// A window's index in `LEADERBOARD_WINDOW_DAYS`.
fn window(days: u32) -> Option<usize> {
    LEADERBOARD_WINDOW_DAYS.iter().position(|d| *d == days)
}

/// A window's leaderboard: its trades streamed from one read of the store,
/// in today's order (time, then id: it breaks volume ties) and without
/// approximate prices, then the swaps its feeds show read in full from that
/// same read.
fn leaderboard_of(s: &Store, days: u32, now: f64) -> mpamm_store::Result<LeaderboardResponse> {
    let since = now - f64::from(days) * 86_400_000.0;
    s.read_snapshot(|s| {
        let mut b = LeaderboardBuilder::new(days, now);
        s.scan_leaderboard_rows(since, f64::MAX, |r| {
            b.push(LbRowRef {
                id: r.id,
                ts: r.ts,
                venue_id: r.venue_id,
                market: r.market,
                category: r.category,
                pool: r.pool,
                to: r.to,
                usd: r.usd,
                markouts_bps: &r.markouts_bps,
            })
        })?;
        b.try_finish(|ids| s.trades_by_ids(ids))
    })
}

/// A window's markout curves, its trades streamed in the same order.
fn curves_of(s: &Store, days: u32, now: f64) -> mpamm_store::Result<MarkoutCurvesResponse> {
    let since = now - f64::from(days) * 86_400_000.0;
    let mut b = CurvesBuilder::new(days, now);
    s.scan_curve_rows(since, f64::MAX, |r| {
        b.push(CurveRowRef {
            ts: r.ts,
            venue_id: r.venue_id,
            market: r.market,
            category: r.category,
            side: r.side,
            pool: r.pool,
            usd: r.usd,
            tx_hash: r.tx_hash,
            px_approx: r.px_approx,
            curve: r.curve,
        })
    })?;
    Ok(b.finish())
}

struct Live {
    state: MarketState,
    /// The newest frame, possibly one a venue missed.
    quotes: QuoteSnapshot,
    history: ExecutionHistory,
    /// Newest last.
    tape: VecDeque<Fill>,
    /// The last block the tape holds: a commit at or below it is on it.
    tape_cursor: u64,
    /// Volume and gas by day.
    daily: Daily,
    /// The newest block seen and when it last moved (the RPC chip's "down").
    block_seen: (u64, u64),
}

/// A `/api/fills` ask: the window's first second, the count, the cursor
/// (its `ts` as bits) and the filter (its `min_usd` as bits).
type FillsAsk = (u64, usize, Option<(u64, u64, String)>, (Option<String>, Option<Side>, Option<u64>));

/// A store change outside the pipeline (a history or gas repair), taken up
/// by the commit task in its turn: what it touched is read again there,
/// never beside the blocks being added to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReloadCmd {
    /// A history repair finished: closed days' volume and/or stored trades.
    History { closed_days: bool, trades: bool },
    /// A repair wrote a day's volume.
    Volume,
    /// A gas revision re-costed a day; `resync` at the job's end.
    Gas { resync: bool },
}

pub struct ServiceSource {
    venues: Vec<Arc<dyn Venue>>,
    prices: Arc<Prices>,
    health: crate::health::Health,
    reads: Arc<crate::reads::Reads>,
    aggregations: tokio::sync::Semaphore,
    notes: Arc<crate::notes::NoteBuffer>,
    live: Mutex<Live>,
    tx: broadcast::Sender<StreamMessage>,
    reload: mpsc::UnboundedSender<ReloadCmd>,
    /// The commit task's end, taken when it starts.
    reloads: Mutex<Option<mpsc::UnboundedReceiver<ReloadCmd>>>,
    depth: Arc<Depth>,
    ready: AtomicBool,
    /// Per aggregation (`Agg` order) and window.
    slots: [[Mutex<Slot>; 3]; 2],
    /// Changes under each aggregation since the start (`Agg` order), and
    /// history repairs.
    changes: [AtomicU64; 2],
    repairs: AtomicU64,
    /// Wakes the warmer before its next look (a repair).
    warm_now: tokio::sync::Notify,
    pub(crate) warming: Warming,
    leaderboard_flights: crate::reads::Flights<u32, Built<LeaderboardResponse>>,
    curve_flights: crate::reads::Flights<u32, Built<MarkoutCurvesResponse>>,
    fill_flights: crate::reads::Flights<FillsAsk, Arc<Vec<Fill>>>,
}

impl ServiceSource {
    pub fn new(
        registry: &'static Registry,
        venues: Vec<Arc<dyn Venue>>,
        prices: Arc<Prices>,
        depth: Arc<Depth>,
        health: crate::health::Health,
        reads: Arc<crate::reads::Reads>,
        notes: Arc<crate::notes::NoteBuffer>,
    ) -> Arc<Self> {
        let (tx, _) = broadcast::channel(4096);
        let (reload, reloads) = mpsc::unbounded_channel();
        let empty = QuoteSnapshot {
            block_hash: None,
            revision: None,
            proposal_ts: None,
            block: 0,
            mon_usd: 0.0,
            ts: 0.0,
            rows: vec![],
            frame: None,
        };
        let s = Arc::new(Self {
            venues,
            prices,
            health,
            reads,
            aggregations: tokio::sync::Semaphore::new(AGGREGATIONS),
            notes,
            live: Mutex::new(Live {
                state: MarketState {
                    chain_id: registry.chain_id,
                    block: 0,
                    mon_usd: 0.0,
                    mon_change_pct: 0.0,
                    taker_bps: 0.0,
                    markets: registry.markets().map(str::to_string).collect(),
                    sizes_usd: registry.sizes_usd.clone(),
                    quote_cadence_ms: QUOTE_CADENCE_MS,
                    source: DataSourceMode::Live,
                    venues: vec![],
                    quote_markets: None,
                    notes: None,
                    rpc: None,
                    rpc_archive: None,
                    realtime: None,
                    tail: None,
                },
                quotes: empty,
                history: ExecutionHistory::new(registry),
                tape: VecDeque::new(),
                tape_cursor: 0,
                daily: Daily::default(),
                block_seen: (0, now_ms()),
            }),
            tx,
            reload,
            reloads: Mutex::new(Some(reloads)),
            depth,
            ready: AtomicBool::new(false),
            slots: Default::default(),
            changes: Default::default(),
            repairs: AtomicU64::new(0),
            warm_now: tokio::sync::Notify::new(),
            warming: WARMING,
            leaderboard_flights: Default::default(),
            curve_flights: Default::default(),
            fill_flights: Default::default(),
        });
        s.refresh_state();
        s
    }

    /// Every venue's registry entry, the exchanges' after them.
    fn venue_metas(&self) -> Vec<VenueMeta> {
        let mut v: Vec<VenueMeta> = self.venues.iter().flat_map(|v| v.meta()).collect();
        v.extend(mpamm_pricing::reference_venues(&self.prices.fees));
        v
    }

    fn refresh_state(&self) {
        let r = self.prices.reference();
        let ring = self.health.ring.view();
        let pipeline = self.health.pipeline.view();
        let quote_markets: IndexMap<String, Vec<String>> = self
            .venues
            .iter()
            .flat_map(|v| {
                let markets = v.markets();
                v.meta().into_iter().map(move |m| (m.id, markets.clone()))
            })
            .collect();
        let newest = ring.newest_block.max(pipeline.cursor);
        let tail = (pipeline.cursor > 0)
            .then(|| tail_status(pipeline.cursor, newest, pipeline.last_commit_unix_ms, now_ms()))
            .filter(|t| t.lag_ms > TAIL_LAG_SHOWN_MS);
        let now = now_ms();
        let mut live = self.live.lock();
        if newest != live.block_seen.0 {
            live.block_seen = (newest, now);
        }
        let block_age_ms = now.saturating_sub(live.block_seen.1);
        let fallback = self.health.fallback.as_ref().map(|f| f.view());
        let st = &mut live.state;
        st.rpc = Some(rpc_status(fallback.as_ref(), block_age_ms));
        st.block = newest;
        st.mon_usd = r.asset_usd("MON");
        st.mon_change_pct = r.change_pct("MON");
        st.taker_bps = self.prices.fees.of(self.prices.registry.cex_for_base("MON"));
        st.venues = self.venue_metas();
        st.quote_markets = Some(quote_markets);
        st.tail = tail;
    }

    /// Starts the tasks that keep the source current: frames from the
    /// engine (and its background answers into their history), the tape,
    /// volume and gas from commits (and repairs, in turn with them), the
    /// state every second, the aggregation windows, the depth passes for
    /// watched markets, and a note for each change of a venue's background
    /// share.
    pub fn start(self: &Arc<Self>, engine: &Arc<Engine>, mut committed: broadcast::Receiver<Committed>) {
        tokio::spawn(self.depth.clone().run());
        // Beside the tape's load, not after it: history is ready without
        // waiting for a 30-day window.
        tokio::spawn(self.clone().warm());

        let deadline_ms = engine.deadline.as_secs_f64() * 1000.0 + 30.0;
        let mut published = engine.published.subscribe();
        let mut asm = Assembler::new(engine.venue_ids(), deadline_ms);
        let me = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(20));
            loop {
                let frames = tokio::select! {
                    q = published.recv() => match q {
                        Ok(q) if q.phase == Phase::Background => {
                            me.on_background(&q);
                            continue;
                        }
                        Ok(q) => asm.on_quote(&q, now_ms() as f64, me.prices.reference().asset_usd("MON")),
                        Err(broadcast::error::RecvError::Lagged(n)) => {
                            tracing::warn!("quote frames missed {n} venue answer(s)");
                            continue;
                        }
                        Err(broadcast::error::RecvError::Closed) => return,
                    },
                    _ = tick.tick() => asm.tick(now_ms() as f64, me.prices.reference().asset_usd("MON")).into_iter().collect(),
                };
                for f in frames {
                    me.on_frame(f);
                }
            }
        });

        // Maintainer telemetry: a code of its own, so a venue whose share
        // keeps changing crowds out only its own notes.
        let mut rotations = engine.rotation_changes.subscribe();
        let notes = self.notes.clone();
        tokio::spawn(async move {
            loop {
                match rotations.recv().await {
                    Ok(c) => {
                        let level =
                            if c.to > c.from { mpamm_types::NoteLevel::Warn } else { mpamm_types::NoteLevel::Info };
                        let msg = format!("each background job quotes 1/{} of its markets (was 1/{})", c.to, c.from);
                        notes.note(now_ms() as f64, level, "quote_rotation", Some(&c.venue), &msg);
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => return,
                }
            }
        });

        // The tape starts with the newest stored trades, as today's does.
        // Each series is read with the block it holds through, then kept
        // from the blocks above it and the repairs' reloads, in turn.
        let me = self.clone();
        let mut reloads = self.reloads.lock().take().expect("a source starts once");
        tokio::spawn(async move {
            me.read_tape().await;
            let today = me.today();
            me.read_volume(&today).await;
            me.read_gas(&today).await;
            me.ready.store(true, Ordering::Relaxed);
            loop {
                tokio::select! {
                    c = committed.recv() => match c {
                        Ok(c) => me.on_committed(&c).await,
                        Err(broadcast::error::RecvError::Lagged(n)) => {
                            tracing::warn!(
                                "the source missed {n} committed block(s); clients reload the tape, volume and gas"
                            );
                            me.changed(Agg::Leaderboard);
                            me.changed(Agg::Curves);
                            me.read_tape().await;
                            let today = me.today();
                            me.read_volume(&today).await;
                            me.read_gas(&today).await;
                            for m in [StreamMessage::FillResync, StreamMessage::VolumeResync, StreamMessage::GasResync] {
                                let _ = me.tx.send(m);
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => return,
                    },
                    Some(cmd) = reloads.recv() => me.on_reload(cmd).await,
                }
            }
        });

        let me = self.clone();
        tokio::spawn(async move {
            let mut every = tokio::time::interval(Duration::from_secs(1));
            loop {
                every.tick().await;
                me.refresh_state();
                let hello = StreamState::hello(&me.live.lock().state);
                let _ = me.tx.send(StreamMessage::State(Box::new(hello)));
            }
        });
    }

    fn on_frame(&self, f: QuoteSnapshot) {
        let now = now_ms() as f64;
        {
            let mut live = self.live.lock();
            live.history.record(&f, now);
            live.quotes = f.clone();
        }
        let _ = self.tx.send(StreamMessage::Quotes(Box::new(f)));
    }

    /// A venue's background answer: its rows join its block's frame in the
    /// history (the engine's board, the full matrix, has them already).
    fn on_background(&self, q: &VenueQuote) {
        if q.outcome == Outcome::Published && !q.rows.is_empty() {
            let hash = format!("0x{}", mpamm_ring::hex(&q.block_ref.hash));
            self.live.lock().history.merge(q.block, &hash, &q.rows);
        }
    }

    /// `rows` under the newest frame's head and telemetry, once there is a
    /// frame: the full matrix, or a quote topic's snapshot.
    fn under_head(&self, rows: Vec<QuoteRow>) -> Option<QuoteSnapshot> {
        let live = self.live.lock();
        let head = &live.quotes;
        head.frame.as_ref().map(|frame| QuoteSnapshot {
            block_hash: head.block_hash.clone(),
            revision: head.revision,
            proposal_ts: head.proposal_ts,
            block: head.block,
            mon_usd: head.mon_usd,
            ts: head.ts,
            rows,
            frame: Some(frame.clone()),
        })
    }

    /// A committed block: its trades go on the tape and out as fills, and
    /// each day series adds its own or is read again (`daily::step`).
    async fn on_committed(&self, c: &Committed) {
        let today = std::cmp::max(utc_day(now_ms() as f64), utc_day(c.timestamp as f64 * 1000.0));
        if !c.trades.is_empty() {
            // Every window holds the newest trades.
            self.changed(Agg::Leaderboard);
            self.changed(Agg::Curves);
        }
        let (fills, added) = {
            let mut live = self.live.lock();
            let fills = c.number > live.tape_cursor;
            if fills {
                live.tape_cursor = c.number;
                for f in c.trades.iter() {
                    live.tape.push_back(f.clone());
                }
                while live.tape.len() > TAPE {
                    live.tape.pop_front();
                }
            }
            (fills, live.daily.add(c, &today))
        };
        if fills {
            for f in c.trades.iter() {
                let _ = self.tx.send(StreamMessage::Fill(Box::new(f.clone())));
            }
        }
        if let Some(d) = added.volume {
            let _ = self.tx.send(StreamMessage::Volume(Box::new(d)));
        }
        if let Some(d) = added.gas {
            let _ = self.tx.send(StreamMessage::Gas(Box::new(d)));
        }
        if added.read_volume {
            self.read_volume(&today).await;
        }
        if added.read_gas {
            self.read_gas(&today).await;
        }
    }

    /// Markouts aged for trades on the tape: the tape row is updated and sent
    /// again (clients upsert by id).
    pub fn on_markouts(&self, updates: &[(String, Vec<Option<f64>>)]) {
        if !updates.is_empty() {
            self.changed(Agg::Leaderboard);
        }
        let mut changed = Vec::new();
        {
            let mut live = self.live.lock();
            for (id, mk) in updates {
                if let Some(f) = live.tape.iter_mut().rev().find(|f| &f.id == id) {
                    f.markouts_bps = mk.clone();
                    changed.push(f.clone());
                }
            }
        }
        for f in changed {
            let _ = self.tx.send(StreamMessage::Fill(Box::new(f)));
        }
    }

    /// Markout curves taken for stored trades: the curves are behind.
    pub fn on_curves(&self) {
        self.changed(Agg::Curves);
    }

    /// A history repair finished: closed days' volume and/or stored trades
    /// changed. The tape (if trades changed) and volume are read again, and
    /// clients told to reload what they hold: one resync per repair, never
    /// per tick (the egress budget). Every window is rebuilt at once,
    /// whatever the repair touched: repairs are rare, and a window rebuilt
    /// with nothing changed keeps its publication.
    pub fn history_changed(&self, closed_days: bool, trades: bool) {
        self.repairs.fetch_add(1, Ordering::Release);
        self.warm_now.notify_one();
        let _ = self.reload.send(ReloadCmd::History { closed_days, trades });
    }

    /// Stored volume changed outside a block commit (a history repair).
    pub fn volume_changed(&self) {
        let _ = self.reload.send(ReloadCmd::Volume);
    }

    /// Stored gas changed outside a block commit (a gas revision re-costed a
    /// closed day). With `resync`, at the job's end, clients holding the
    /// series are told to reload it: once per revision.
    pub fn gas_changed(&self, resync: bool) {
        let _ = self.reload.send(ReloadCmd::Gas { resync });
    }

    /// A repair's change, read again in turn with the blocks.
    async fn on_reload(&self, cmd: ReloadCmd) {
        let today = self.today();
        match cmd {
            ReloadCmd::History { closed_days, trades } => {
                if trades {
                    self.read_tape().await;
                    let _ = self.tx.send(StreamMessage::FillResync);
                }
                self.read_volume(&today).await;
                if closed_days {
                    let _ = self.tx.send(StreamMessage::VolumeResync);
                }
            }
            ReloadCmd::Volume => self.read_volume(&today).await,
            ReloadCmd::Gas { resync } => {
                self.read_gas(&today).await;
                if resync {
                    let _ = self.tx.send(StreamMessage::GasResync);
                }
            }
        }
    }

    /// Today for a read: the wall clock's day, or the series' own when
    /// blocks stamped past midnight ran ahead of the clock. It never moves
    /// back.
    fn today(&self) -> String {
        let live = self.live.lock();
        let held = std::cmp::max(&live.daily.volume_today, &live.daily.gas_today).clone();
        std::cmp::max(utc_day(now_ms() as f64), held)
    }

    /// Reads the tape again with the block it holds through.
    async fn read_tape(&self) {
        match self.read(|s| s.with_cursor(|s| s.trades_between(0.0, f64::MAX, TAPE, None))).await {
            Ok((cursor, newest_first)) => {
                let mut live = self.live.lock();
                live.tape = newest_first.into_iter().rev().collect();
                live.tape_cursor = cursor;
            }
            Err(e) => tracing::warn!("read the tape: {e}"),
        }
    }

    /// Reads volume again with `today` as today and sends the day it ends
    /// with. A read that fails is tried again at the next block.
    async fn read_volume(&self, today: &str) {
        let t = today.to_string();
        let last = match self.read(move |s| s.volume_snapshot(&t)).await {
            Ok(s) => self.live.lock().daily.set_volume(s, today),
            Err(e) => {
                tracing::warn!("read volume: {e}");
                self.live.lock().daily.volume_today.clear();
                None
            }
        };
        if let Some(d) = last {
            let _ = self.tx.send(StreamMessage::Volume(Box::new(d)));
        }
    }

    /// `read_volume`, for gas.
    async fn read_gas(&self, today: &str) {
        let t = today.to_string();
        let last = match self.read(move |s| s.gas_snapshot(&t)).await {
            Ok(s) => self.live.lock().daily.set_gas(s, today),
            Err(e) => {
                tracing::warn!("read gas: {e}");
                self.live.lock().daily.gas_today.clear();
                None
            }
        };
        if let Some(d) = last {
            let _ = self.tx.send(StreamMessage::Gas(Box::new(d)));
        }
    }

    /// One store read on a pooled read-only connection.
    async fn read<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Store) -> mpamm_store::Result<T> + Send + 'static,
    ) -> Result<T, SourceError> {
        self.reads.run(f).await
    }

    /// A read that aggregates a window: at most `AGGREGATIONS` at once.
    async fn aggregate<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Store) -> mpamm_store::Result<T> + Send + 'static,
    ) -> Result<T, SourceError> {
        let _permit = self.aggregations.acquire().await?;
        self.reads.run(f).await
    }

    fn changed(&self, agg: Agg) {
        self.changes[agg as usize].fetch_add(1, Ordering::Release);
    }

    fn seen(&self, agg: Agg) -> Seen {
        Seen {
            changes: self.changes[agg as usize].load(Ordering::Acquire),
            repairs: self.repairs.load(Ordering::Acquire),
        }
    }

    fn slot(&self, agg: Agg, w: usize) -> &Mutex<Slot> {
        &self.slots[agg as usize][w]
    }

    fn encoded(&self, agg: Agg, days: u32) -> Option<Arc<EncodedSnapshot>> {
        window(days).and_then(|w| self.slot(agg, w).lock().snap.clone())
    }

    fn cadence(&self, agg: Agg, w: usize) -> Cadence {
        match agg {
            Agg::Leaderboard => self.warming.leaderboard[w],
            Agg::Curves => self.warming.curves[w],
        }
    }

    /// Whether the warmer rebuilds a window now.
    fn due(&self, agg: Agg, w: usize) -> bool {
        let c = self.cadence(agg, w);
        let seen = self.seen(agg);
        let slot = self.slot(agg, w).lock();
        if slot.failed.is_some_and(|at| at.elapsed() < c.fresh) {
            return false;
        }
        let Some((at, built)) = slot.built else { return true };
        let age = at.elapsed();
        built.repairs != seen.repairs || age >= c.roll || (built.changes != seen.changes && age >= c.fresh)
    }

    /// Every window's build age, and the windows `STALE_ROLLS` rolls old
    /// (in the shape of the warmer's warning, which holds their error).
    fn aggregation_ages(&self) -> AggregationAges {
        let mut out = AggregationAges::default();
        for (agg, w) in WARM_ORDER {
            let days = LEADERBOARD_WINDOW_DAYS[w];
            let age = self.slot(agg, w).lock().built.map(|(at, _)| at.elapsed());
            let ages = match agg {
                Agg::Leaderboard => &mut out.leaderboard,
                Agg::Curves => &mut out.curves,
            };
            ages.insert(days, age.map(|a| a.as_millis() as u64));
            let waited = age.unwrap_or_else(|| self.health.started.elapsed());
            if waited > self.cadence(agg, w).roll * STALE_ROLLS {
                let s = waited.as_secs();
                out.stale.push(match age {
                    Some(_) => format!("aggregation {agg:?} over {days} day(s): last built {s} s ago"),
                    None => format!("aggregation {agg:?} over {days} day(s): no build in {s} s"),
                });
            }
        }
        out
    }

    /// Builds a window's aggregation and keeps its encoding: one build per
    /// window at a time, whoever asks (the warmer, or a request before the
    /// window is warm), so the build that ends is always the newest. It is
    /// encoded on the blocking thread that read it. The change counts are
    /// read before the store, so a change the build misses leaves it due
    /// again.
    async fn build<T: Serialize + Send + Sync + 'static>(
        &self,
        agg: Agg,
        days: u32,
        flights: &crate::reads::Flights<u32, Built<T>>,
        compute: fn(&Store, u32, f64) -> mpamm_store::Result<T>,
    ) -> Result<Built<T>, SourceError> {
        flights
            .run(days, || async move {
                let (started, seen, now) = (Instant::now(), self.seen(agg), now_ms() as f64);
                let built = self
                    .aggregate(move |s| {
                        let value = compute(s, days, now)?;
                        let snap = Arc::new(EncodedSnapshot::new(&value, now));
                        Ok(Arc::new((value, snap)))
                    })
                    .await;
                if let Some(w) = window(days) {
                    let mut slot = self.slot(agg, w).lock();
                    match &built {
                        Ok(b) => {
                            slot.snap = Some(b.1.clone());
                            slot.built = Some((started, seen));
                            slot.failed = None;
                        }
                        Err(_) => slot.failed = Some(Instant::now()),
                    }
                }
                built
            })
            .await
    }

    /// Keeps every window's aggregations warm: each built at once at the
    /// start, 1-day first, then again whenever `due`, one at a time (a
    /// request before a window's first build can take the other
    /// aggregation permit, and the warmer then waits on that build).
    async fn warm(self: Arc<Self>) {
        loop {
            for (agg, w) in WARM_ORDER {
                if !self.due(agg, w) {
                    continue;
                }
                let days = LEADERBOARD_WINDOW_DAYS[w];
                let failed = match agg {
                    Agg::Leaderboard => self.build(agg, days, &self.leaderboard_flights, leaderboard_of).await.err(),
                    Agg::Curves => self.build(agg, days, &self.curve_flights, curves_of).await.err(),
                };
                if let Some(e) = failed {
                    tracing::warn!("aggregation {agg:?} over {days} day(s): {e}");
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(self.warming.tick) => {}
                _ = self.warm_now.notified() => {}
            }
        }
    }
}

/// The top bar's chain-source chip (the `rpc` failover status) in this
/// service's terms: the node beside the service is the primary, fallback
/// mode's hosted node the backup, and down is no new block from either for
/// `SOURCE_DOWN_MS`. Labels only: a URL embeds a key.
fn rpc_status(fallback: Option<&crate::fallback::FallbackView>, block_age_ms: u64) -> RpcStatus {
    let on_hosted = fallback.is_some_and(|f| f.active);
    RpcStatus {
        active: if on_hosted { "hosted" } else { "node" }.into(),
        degraded: on_hosted,
        down: block_age_ms > SOURCE_DOWN_MS,
        degraded_since_ts: fallback.and_then(|f| f.since_ms).filter(|_| on_hosted).map(|ms| ms as f64),
    }
}

/// The committed tip against the newest proposal, in chain time (blocks ×
/// the block time), as today's `tailStatusOf`.
fn tail_status(cursor: u64, newest: u64, last_commit_ms: u64, now: u64) -> TailStatus {
    let lag_blocks = newest.saturating_sub(cursor);
    let lag_ms = lag_blocks as f64 * QUOTE_CADENCE_MS;
    TailStatus {
        block: cursor,
        lag_blocks,
        lag_ms,
        held: lag_ms > TAIL_LAG_SHOWN_MS && now.saturating_sub(last_commit_ms) > TAIL_HELD_MS,
    }
}

#[async_trait]
impl ApiSource for ServiceSource {
    /// With the notes window: REST only (the stream's hello and ticks are
    /// built without it).
    fn state(&self) -> MarketState {
        MarketState { notes: Some(self.notes.list()), ..self.live.lock().state.clone() }
    }

    fn ready(&self) -> bool {
        self.ready.load(Ordering::Relaxed)
    }

    /// A failed read clears the day it was read as, and the next block reads
    /// the series again.
    fn volume_ready(&self) -> bool {
        !self.live.lock().daily.volume_today.is_empty()
    }

    fn gas_ready(&self) -> bool {
        !self.live.lock().daily.gas_today.is_empty()
    }

    fn quotes(&self) -> QuoteSnapshot {
        self.live.lock().quotes.clone()
    }

    fn quote_revision(&self) -> Option<u64> {
        self.live.lock().quotes.revision
    }

    /// Every venue's latest row for the selection, the exchanges' included
    /// (the engine's board: a watched selection's from the newest frame, any
    /// other's from the background), under the newest frame's head; before
    /// the first frame, the empty one.
    fn quote_snapshot(&self, market: &str, size_usd: f64) -> QuoteSnapshot {
        let rows = self.health.quotes.board.read().snapshot(market, size_usd).into_iter().map(|(r, _)| r).collect();
        self.under_head(rows).unwrap_or_else(|| self.quotes())
    }

    fn board(&self, size_usd: f64) -> Vec<QuoteRow> {
        self.health.quotes.board.read().at_size(size_usd)
    }

    /// Every venue's latest row for every market and size (the engine's
    /// board: a rotated leg's can be a few blocks old), under the newest
    /// frame's head and telemetry.
    async fn full_quotes(&self) -> Result<QuoteSnapshot, SourceError> {
        self.under_head(self.health.quotes.latest_rows()).ok_or_else(|| "no quote frame yet".into())
    }

    fn quote_history(&self, market: &str, size_usd: f64) -> Vec<QuoteSnapshot> {
        self.live.lock().history.history(market, size_usd, now_ms() as f64)
    }

    fn compact_quote_history(&self, market: &str, size_usd: f64) -> CompactQuoteHistory {
        self.live.lock().history.compact_history(market, size_usd, now_ms() as f64)
    }

    fn quote_stats(&self, market: &str, size_usd: f64) -> QuoteStatsResponse {
        self.live.lock().history.stats(market, size_usd, now_ms() as f64)
    }

    fn recent_fills(&self) -> Vec<Fill> {
        self.live.lock().tape.iter().rev().cloned().collect()
    }

    /// The window starts on a whole second, so the same ask from many
    /// clients at once (a reconnect wave) is one read.
    async fn fills(
        &self,
        since_ms: Option<f64>,
        limit: usize,
        before: Option<FillCursor>,
        filter: FillFilter,
    ) -> Result<Vec<Fill>, SourceError> {
        let since_s = since_ms.map_or(0, |ms| (ms / 1000.0).floor().max(0.0) as u64);
        let key = (
            since_s,
            limit,
            before.as_ref().map(|c| (c.ts.to_bits(), c.block_number, c.id.clone())),
            (filter.venue.clone(), filter.side, filter.min_usd.map(f64::to_bits)),
        );
        let page = self
            .fill_flights
            .run(key, || async move {
                let since = since_s as f64 * 1000.0;
                let page =
                    self.read(move |s| s.trades_filtered(since, f64::MAX, limit, before.as_ref(), &filter)).await?;
                Ok(Arc::new(page))
            })
            .await?;
        Ok((*page).clone())
    }

    fn volume(&self) -> Vec<DailyVolume> {
        self.live.lock().daily.volume.clone()
    }

    fn gas(&self) -> GasResponse {
        self.live.lock().daily.gas.clone()
    }

    /// Asked only while a window has no build yet (the routes serve the
    /// encoding otherwise): waits on its first build, or builds it.
    async fn leaderboard(&self, days: u32) -> Result<LeaderboardResponse, SourceError> {
        let built = self.build(Agg::Leaderboard, days, &self.leaderboard_flights, leaderboard_of).await?;
        Ok(built.0.clone())
    }

    async fn markout_curves(&self, days: u32) -> Result<MarkoutCurvesResponse, SourceError> {
        let built = self.build(Agg::Curves, days, &self.curve_flights, curves_of).await?;
        Ok(built.0.clone())
    }

    fn leaderboard_encoded(&self, days: u32) -> Option<Arc<EncodedSnapshot>> {
        self.encoded(Agg::Leaderboard, days)
    }

    fn markout_curves_encoded(&self, days: u32) -> Option<Arc<EncodedSnapshot>> {
        self.encoded(Agg::Curves, days)
    }

    fn depth(&self, market: &str) -> Option<Arc<str>> {
        self.depth.latest(market)
    }

    fn watch_depth(&self, market: &str) -> watch::Receiver<Option<Arc<str>>> {
        self.depth.watch(market)
    }

    fn watch_quotes(&self, market: &str, size_usd: f64) -> watch::Receiver<()> {
        self.health.quotes.watch_quotes(market, size_usd)
    }

    fn messages(&self) -> broadcast::Receiver<StreamMessage> {
        self.tx.subscribe()
    }

    fn health(&self) -> serde_json::Value {
        let frame = mpamm_api::quote_frame(&self.live.lock().quotes);
        let body = crate::health::body(&self.health, Some(self.aggregation_ages()), frame).0;
        serde_json::to_value(body).expect("health serializes")
    }

    fn healthy(&self) -> bool {
        crate::health::body(&self.health, None, None).1
    }
}
