//! The quote engine (docs/architecture.md → Quote engine): when a proposed
//! block finishes executing, every venue quotes it in two phases, every read
//! pinned to the block's hash and every row against one reference frozen at
//! the block's start.
//!
//! - Watched: one job per venue over the selections someone watches (the
//!   stream's quote topics hold their demand, `watch_quotes`), at their
//!   sizes. The block's frame waits for these answers alone, and they run on
//!   an EVM lane that never queues behind a long batch.
//! - Background: once every watched job has ended, each venue quotes a share
//!   of its markets at every size, on the quote lane. The share is 1/k of
//!   them, k doubling when a job ends late or busy and halving after a run
//!   of jobs with headroom (`Rotation`), so more heavy venues refresh the
//!   unwatched markets less often instead of missing the deadline. These
//!   answers reach the board, never a frame.
//!
//! Each answer is announced the moment its job ends; a venue gets a deadline
//! per job and at most one job in flight per phase, so a slow venue is late
//! only for itself. The exchange benchmark rows are taken once, at the
//! block's start, and belong to the frame. Depth curves (`depth`) are the
//! same job over a 25-point size grid, for the markets someone watches.

pub mod depth;
pub mod frame;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use mpamm_core::{BlockRef, QuoteCx, Routes, Venue};
use mpamm_pricing::Prices;
use mpamm_registry::Registry;
use mpamm_types::QuoteRow;
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
// Tokio's clock, the system's outside a paused test: job times and the
// rotation they drive follow a test's virtual time.
use tokio::{
    sync::{broadcast, watch},
    task::JoinHandle,
    time::Instant,
};

pub use frame::FramePricer;

pub(crate) fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Each venue row's realized cost against the exchange-as-taker row at the
/// same market and size, positive = on-chain executes worse (today's
/// annotateCex).
pub fn annotate_cex(venue_rows: &mut [QuoteRow], cex_rows: &[QuoteRow]) {
    let cex: HashMap<(&str, u64), &QuoteRow> =
        cex_rows.iter().map(|b| ((b.market.as_str(), b.size_usd.to_bits()), b)).collect();
    for r in venue_rows {
        let Some(b) = cex.get(&(r.market.as_str(), r.size_usd.to_bits())) else { continue };
        if b.ask_px <= 0.0 || b.bid_px <= 0.0 {
            continue;
        }
        if r.ask_px > 0.0 {
            r.cex_ask_bps = Some((r.ask_px / b.ask_px - 1.0) * 1e4);
        }
        if r.bid_px > 0.0 {
            r.cex_bid_bps = Some((b.bid_px / r.bid_px - 1.0) * 1e4);
        }
    }
}

/// One venue's rows for one block, as published.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VenueQuote {
    pub venue: String,
    pub block: u64,
    #[serde(skip)]
    pub block_ref: BlockRef,
    /// Watched answers and the exchanges' rows make the block's frame;
    /// background answers never do.
    pub phase: Phase,
    pub proposal_ms: f64,
    pub started_ms: f64,
    pub done_ms: f64,
    pub rows: Vec<QuoteRow>,
    /// Every job is announced, a missed one with no rows, so a frame waiting
    /// on the venue need not wait out the deadline.
    pub outcome: Outcome,
}

/// How a venue's job for a block ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Published,
    /// Missed the deadline.
    Late,
    /// Still busy with an earlier block: skipped this one.
    Busy,
    Failed,
}

/// Which of a block's two phases a job belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// The selections someone watches: what the block's frame waits for.
    Watched,
    /// The venue's share of everything else.
    Background,
}

/// A venue's quoting over the last minute: its watched jobs (what the
/// frames wait for) and, apart, its background jobs.
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VenueTiming {
    pub p50_ms: Option<f64>,
    pub p90_ms: Option<f64>,
    pub p99_ms: Option<f64>,
    pub published: usize,
    pub late: usize,
    pub busy: usize,
    pub failed: usize,
    /// The error of the venue's latest failed job in either phase, while a
    /// job has failed in the window: an older one doesn't explain this
    /// minute's misses (a minute of timeouts has no error).
    pub last_error: Option<String>,
    pub background: BackgroundTiming,
}

/// A venue's background jobs over the last minute, and its rotation.
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTiming {
    pub p50_ms: Option<f64>,
    pub p90_ms: Option<f64>,
    pub published: usize,
    pub late: usize,
    pub busy: usize,
    pub failed: usize,
    /// Each background job quotes 1/k of the venue's markets.
    pub k: usize,
    /// How long since the background last quoted the venue's least recently
    /// quoted market (one never quoted counts from the engine's start).
    pub oldest_leg_ms: Option<f64>,
}

/// A venue's background share changed: each job now quotes 1/`to` of its
/// markets instead of 1/`from` (the service's `quote_rotation` note).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RotationChange {
    pub venue: String,
    pub from: usize,
    pub to: usize,
}

/// A venue's latest row for one market and size: the row, its block number
/// and id, and when it was published (ms).
pub type BoardEntry = (QuoteRow, u64, [u8; 32], f64);

/// The latest rows of every venue: (market, size bits) → venue → entry. It
/// serves none more than `BOARD_MAX_AGE_BLOCKS` behind its newest block.
#[derive(Debug, Default)]
pub struct Board {
    pub rows: HashMap<(String, u64), HashMap<String, BoardEntry>>,
    pub newest_block: u64,
}

/// Per venue and phase, the last minute of (when, ms, outcome).
type Timings = HashMap<(String, Phase), VecDeque<(Instant, f64, Outcome)>>;

impl Board {
    /// A published answer: its rows replace the venue's for the legs its
    /// job covered (`markets` at `sizes`, every market when `None`), so a
    /// leg it no longer quotes has no row. A row from a later block stays,
    /// and so does one from the same block: the frame's row wins over the
    /// background's, which read the same state. (A frame job can end before
    /// the previous block's background job: a leg it dropped comes back
    /// from that older answer until the next frame job.)
    fn put(&mut self, q: &VenueQuote, markets: Option<&[String]>, sizes: &[f64]) {
        self.newest_block = self.newest_block.max(q.block);
        // A later block replaces a row, and so does a new proposal at its height.
        let replaces = |e: &BoardEntry| e.1 < q.block || (e.1 == q.block && e.2 != q.block_ref.id);
        match markets {
            Some(markets) => {
                for m in markets {
                    for s in sizes {
                        if let Some(by) = self.rows.get_mut(&(m.clone(), s.to_bits())) {
                            if by.get(&q.venue).is_some_and(replaces) {
                                by.remove(&q.venue);
                            }
                        }
                    }
                }
            }
            None => {
                for ((_, s), by) in self.rows.iter_mut() {
                    if sizes.iter().any(|x| x.to_bits() == *s) && by.get(&q.venue).is_some_and(replaces) {
                        by.remove(&q.venue);
                    }
                }
            }
        }
        for r in &q.rows {
            let by = self.rows.entry((r.market.clone(), r.size_usd.to_bits())).or_default();
            if by.get(&q.venue).is_none_or(replaces) {
                by.insert(q.venue.clone(), (r.clone(), q.block, q.block_ref.id, q.done_ms));
            }
        }
    }

    /// The oldest block whose rows the board serves: a leg a venue stopped
    /// publishing leaves every reader (`snapshot`, `at_size`, `Engine::latest_rows`)
    /// once it is `BOARD_MAX_AGE_BLOCKS` behind, instead of standing at its
    /// last quote.
    fn oldest_served(&self) -> u64 {
        self.newest_block.saturating_sub(BOARD_MAX_AGE_BLOCKS)
    }

    /// Every venue's latest rows for (market, size) the board still serves,
    /// with their block.
    pub fn snapshot(&self, market: &str, size: f64) -> Vec<(QuoteRow, u64)> {
        let oldest = self.oldest_served();
        let mut v: Vec<(QuoteRow, u64)> = self
            .rows
            .get(&(market.to_string(), size.to_bits()))
            .map(|m| m.values().filter(|e| e.1 >= oldest).map(|(r, b, _, _)| (r.clone(), *b)).collect())
            .unwrap_or_default();
        v.sort_by(|a, b| a.0.venue_id.cmp(&b.0.venue_id));
        v
    }

    /// Every venue's latest rows at `size` the board still serves, over
    /// every market, in no particular order.
    pub fn at_size(&self, size: f64) -> Vec<QuoteRow> {
        let oldest = self.oldest_served();
        self.rows
            .iter()
            .filter(|((_, s), _)| *s == size.to_bits())
            .flat_map(|(_, by)| by.values().filter(|e| e.1 >= oldest).map(|e| e.0.clone()))
            .collect()
    }
}

/// The selection the dashboard opens on (`web/src/store.tsx`): always
/// watched, so the default chart and its LAG never gap.
pub const ALWAYS_WATCHED: (&str, f64) = ("MON/USDC", 1000.0);
/// A venue's background job quotes at least 1/`ROTATION_MAX` of its markets.
pub const ROTATION_MAX: usize = 16;
/// Background jobs in a row published within half the deadline that halve
/// a venue's k.
pub const ROTATION_EASY_RUN: u32 = 50;
/// The board serves no row more than this many blocks behind its newest:
/// twice the longest a healthy rotated leg waits (`ROTATION_MAX` background
/// jobs, at most one a block, a busy one skipping a block). Per row, not per
/// venue: a share whose job fails each time it comes round keeps old rows
/// while the venue's other shares publish.
pub const BOARD_MAX_AGE_BLOCKS: u64 = 2 * ROTATION_MAX as u64;

pub struct Engine {
    pub venues: Vec<Arc<dyn Venue>>,
    /// What runs each venue's background reads.
    pub routes: Arc<Routes>,
    /// What runs each venue's watched reads: a lane of their own, so a
    /// heavy background batch never sits ahead of them.
    pub watched_routes: Arc<Routes>,
    pub prices: Arc<Prices>,
    pub registry: &'static Registry,
    pub sizes: Vec<f64>,
    pub deadline: Duration,
    pub board: RwLock<Board>,
    pub published: broadcast::Sender<Arc<VenueQuote>>,
    /// Each change of a venue's background share.
    pub rotation_changes: broadcast::Sender<RotationChange>,
    /// Per registered market and size (bits): its receivers are the
    /// selection's demand.
    demand: HashMap<(String, u64), watch::Sender<()>>,
    in_flight: Mutex<HashSet<(String, Phase)>>,
    timings: Mutex<Timings>,
    last_error: Mutex<HashMap<String, String>>,
    rotation: Mutex<HashMap<String, Rotation>>,
    /// The newest block whose background phase has started.
    background_head: AtomicU64,
}

const TIMING_WINDOW: Duration = Duration::from_secs(60);

/// A block being quoted: when, and the reference and exchange rows taken
/// once at its start for both phases, so every row of a block compares.
struct Quoting {
    block: BlockRef,
    proposal_ms: f64,
    started_ms: f64,
    frame: FramePricer,
    cex_rows: Vec<QuoteRow>,
}

impl Quoting {
    fn answer(&self, venue: String, phase: Phase, rows: Vec<QuoteRow>, outcome: Outcome) -> VenueQuote {
        VenueQuote {
            venue,
            block: self.block.number,
            block_ref: self.block,
            phase,
            proposal_ms: self.proposal_ms,
            started_ms: self.started_ms,
            done_ms: now_ms(),
            rows,
            outcome,
        }
    }
}

/// One venue's job in one phase of a block: `markets` (the only ones its
/// pricer has a mid for) at `sizes`.
struct Job {
    phase: Phase,
    markets: Vec<String>,
    sizes: Vec<f64>,
    pricer: Arc<FramePricer>,
}

/// How a venue's background jobs share out its markets: each quotes the
/// 1/k of them taken longest ago, so every market comes round every k
/// jobs whatever k was when it was last taken.
struct Rotation {
    k: usize,
    /// Background jobs in a row published within half the deadline.
    easy: u32,
    /// Shares handed out so far.
    taken: u64,
    /// Per market: the share that last took it (0: none yet), and when a
    /// published job last quoted it (or when the market first appeared).
    legs: HashMap<String, (u64, Instant)>,
}

impl Rotation {
    fn new() -> Self {
        Self { k: 1, easy: 0, taken: 0, legs: HashMap::new() }
    }

    /// The next job's share of `markets` (the venue's, in its order).
    fn take(&mut self, markets: &[String]) -> Vec<String> {
        let now = Instant::now();
        let current: HashSet<&String> = markets.iter().collect();
        self.legs.retain(|m, _| current.contains(m));
        for m in markets {
            if !self.legs.contains_key(m) {
                self.legs.insert(m.clone(), (0, now));
            }
        }
        let mut order: Vec<(u64, usize)> = markets.iter().enumerate().map(|(i, m)| (self.legs[m].0, i)).collect();
        order.sort_unstable();
        order.truncate(markets.len().div_ceil(self.k));
        order.sort_unstable_by_key(|&(_, i)| i);
        self.taken += 1;
        order
            .into_iter()
            .map(|(_, i)| {
                self.legs.get_mut(&markets[i]).expect("just listed").0 = self.taken;
                markets[i].clone()
            })
            .collect()
    }

    /// A published job quoted `markets` at `at`.
    fn refreshed(&mut self, markets: &[String], at: Instant) {
        for m in markets {
            if let Some(leg) = self.legs.get_mut(m) {
                leg.1 = at;
            }
        }
    }

    /// How long ago the background last quoted the market it quoted
    /// longest ago.
    fn oldest_ms(&self, now: Instant) -> Option<f64> {
        self.legs
            .values()
            .map(|(_, at)| now.saturating_duration_since(*at).as_secs_f64() * 1000.0)
            .max_by(f64::total_cmp)
    }

    /// A background job's end: `(from, to)` when it changed k. Late or busy
    /// doubles k; `ROTATION_EASY_RUN` jobs in a row published within half
    /// the deadline (`easy`) halve it.
    fn adapt(&mut self, outcome: Outcome, easy: bool) -> Option<(usize, usize)> {
        let from = self.k;
        match outcome {
            Outcome::Late | Outcome::Busy => {
                self.easy = 0;
                self.k = (self.k * 2).min(ROTATION_MAX);
            }
            Outcome::Published if easy => {
                self.easy += 1;
                if self.easy >= ROTATION_EASY_RUN {
                    self.easy = 0;
                    self.k = (self.k / 2).max(1);
                }
            }
            _ => self.easy = 0,
        }
        (self.k != from).then_some((from, self.k))
    }
}

/// A minute of one venue's jobs in one phase.
struct Window {
    /// The published jobs' times, ascending.
    ms: Vec<f64>,
    late: usize,
    busy: usize,
    failed: usize,
}

impl Window {
    fn of(q: &VecDeque<(Instant, f64, Outcome)>) -> Self {
        let mut ms: Vec<f64> = q.iter().filter(|(_, _, o)| *o == Outcome::Published).map(|(_, m, _)| *m).collect();
        ms.sort_by(f64::total_cmp);
        let count = |o: Outcome| q.iter().filter(|(_, _, x)| *x == o).count();
        Self { ms, late: count(Outcome::Late), busy: count(Outcome::Busy), failed: count(Outcome::Failed) }
    }

    fn pct(&self, p: f64) -> Option<f64> {
        let n = self.ms.len();
        (n > 0).then(|| self.ms[((n as f64 * p).ceil() as usize).clamp(1, n) - 1])
    }
}

impl Engine {
    /// `routes` run each venue's background reads, `watched_routes` its
    /// watched ones.
    pub fn new(
        venues: Vec<Arc<dyn Venue>>,
        routes: Arc<Routes>,
        watched_routes: Arc<Routes>,
        prices: Arc<Prices>,
        registry: &'static Registry,
        deadline: Duration,
    ) -> Arc<Self> {
        let (published, _) = broadcast::channel(4096);
        let (rotation_changes, _) = broadcast::channel(64);
        let sizes = registry.sizes_usd.clone();
        let demand = registry
            .markets()
            .flat_map(|m| sizes.iter().map(move |s| ((m.to_string(), s.to_bits()), watch::channel(()).0)))
            .collect();
        Arc::new(Self {
            venues,
            routes,
            watched_routes,
            prices,
            registry,
            sizes,
            deadline,
            board: RwLock::new(Board::default()),
            published,
            rotation_changes,
            demand,
            in_flight: Mutex::new(HashSet::new()),
            timings: Mutex::new(HashMap::new()),
            last_error: Mutex::new(HashMap::new()),
            rotation: Mutex::new(HashMap::new()),
            background_head: AtomicU64::new(0),
        })
    }

    /// A job's end, in its phase's last minute; a background job's also
    /// moves its venue's rotation.
    fn record(&self, venue: &str, phase: Phase, ms: f64, outcome: Outcome) {
        let now = Instant::now();
        {
            let mut t = self.timings.lock();
            let q = t.entry((venue.to_string(), phase)).or_default();
            q.push_back((now, ms, outcome));
            while q.front().is_some_and(|(at, _, _)| now.duration_since(*at) > TIMING_WINDOW) {
                q.pop_front();
            }
        }
        if phase == Phase::Background {
            let easy = ms <= self.deadline.as_secs_f64() * 500.0;
            let changed =
                self.rotation.lock().entry(venue.to_string()).or_insert_with(Rotation::new).adapt(outcome, easy);
            if let Some((from, to)) = changed {
                tracing::info!("{venue}: each background job now quotes 1/{to} of its markets (was 1/{from})");
                let _ = self.rotation_changes.send(RotationChange { venue: venue.to_string(), from, to });
            }
        }
    }

    /// Announces an answer; a published one goes on the board for the legs
    /// its job covered.
    fn publish(&self, q: VenueQuote, markets: Option<&[String]>, sizes: &[f64]) {
        if q.outcome == Outcome::Published {
            self.board.write().put(&q, markets, sizes);
        }
        let _ = self.published.send(Arc::new(q));
    }

    /// The ids of the venues quoted on every block (the exchanges' ids come
    /// with their rows).
    pub fn venue_ids(&self) -> Vec<String> {
        self.venues.iter().map(|v| v.id().to_string()).collect()
    }

    /// Demand for a selection: while the receiver is held, every block
    /// quotes it in the watched phase (the stream holds one for each quote
    /// topic with subscribers). An unregistered selection gets a receiver
    /// that holds nothing.
    pub fn watch_quotes(&self, market: &str, size_usd: f64) -> watch::Receiver<()> {
        match self.demand.get(&(market.to_string(), size_usd.to_bits())) {
            Some(tx) => tx.subscribe(),
            None => watch::channel(()).1,
        }
    }

    /// What the watched phase quotes, read at each block's start: the
    /// markets (registry order) and sizes (ascending) of every selection
    /// someone watches and of `ALWAYS_WATCHED`. A job quotes their product:
    /// a few extra legs cost less than more jobs.
    pub fn watched(&self) -> (Vec<String>, Vec<f64>) {
        let mut legs: Vec<(&str, u64)> =
            self.demand.iter().filter(|(_, tx)| tx.receiver_count() > 0).map(|((m, s), _)| (m.as_str(), *s)).collect();
        legs.push((ALWAYS_WATCHED.0, ALWAYS_WATCHED.1.to_bits()));
        let markets =
            self.registry.markets().filter(|m| legs.iter().any(|(x, _)| x == m)).map(str::to_string).collect();
        let sizes = self.sizes.iter().copied().filter(|s| legs.iter().any(|(_, x)| *x == s.to_bits())).collect();
        (markets, sizes)
    }

    /// Every venue's latest row for every market and size (the full matrix
    /// behind `/api/quotes`): a watched leg's from the newest frame, any
    /// other's from the venue's latest background job, up to k blocks old,
    /// and none more than `BOARD_MAX_AGE_BLOCKS` behind the board's newest.
    /// The engine's venues in order, the exchanges after them, each by
    /// market (registry order) and size.
    pub fn latest_rows(&self) -> Vec<QuoteRow> {
        let board = self.board.read();
        let oldest = board.oldest_served();
        let markets: HashMap<&str, usize> = self.registry.markets().enumerate().map(|(i, m)| (m, i)).collect();
        let venue = |v: &str| self.venues.iter().position(|x| x.id() == v).unwrap_or(self.venues.len());
        // (venue, its id, market, size bits) → row.
        let mut rows: Vec<_> = board
            .rows
            .iter()
            .flat_map(|((m, s), by)| {
                let market = markets.get(m.as_str()).copied().unwrap_or(usize::MAX);
                // Sizes are positive: their bits sort as they do.
                by.iter()
                    .filter(move |(_, e)| e.1 >= oldest)
                    .map(move |(v, e)| ((venue(v), v.as_str(), market, *s), &e.0))
            })
            .collect();
        rows.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        rows.into_iter().map(|(_, r)| r.clone()).collect()
    }

    /// Starts quoting a block that just finished executing: the exchanges'
    /// rows and every venue's watched job now, the background once every
    /// watched job has ended.
    pub fn on_executed(self: &Arc<Self>, block: BlockRef, proposal_ns: u128) {
        let started_ms = now_ms();
        let b = Arc::new(Quoting {
            block,
            proposal_ms: proposal_ns as f64 / 1e6,
            started_ms,
            frame: FramePricer::capture(&self.prices, self.registry),
            cex_rows: self.prices.reference().quote(&self.sizes, None, &self.prices.fees, started_ms),
        });
        // The exchange benchmarks, one message per exchange, for the frame.
        let mut by_cex: HashMap<String, Vec<QuoteRow>> = HashMap::new();
        for r in &b.cex_rows {
            by_cex.entry(r.venue_id.clone()).or_default().push(r.clone());
        }
        for (venue, rows) in by_cex {
            self.publish(b.answer(venue, Phase::Watched, rows, Outcome::Published), None, &self.sizes);
        }
        let (markets, sizes) = self.watched();
        let pricer = Arc::new(b.frame.clone().only_markets(&markets));
        let mut watched = Vec::new();
        for v in &self.venues {
            if self.claim(v.id(), Phase::Watched, &b) {
                let job = Job {
                    phase: Phase::Watched,
                    markets: markets.clone(),
                    sizes: sizes.clone(),
                    pricer: pricer.clone(),
                };
                watched.push(self.spawn(v.clone(), b.clone(), job));
            }
        }
        let me = self.clone();
        tokio::spawn(async move {
            for job in watched {
                let _ = job.await;
            }
            me.background(&b);
        });
    }

    /// Each venue's share of its markets at every size. Skipped once a later
    /// block's background has started: it would only quote older state.
    fn background(self: &Arc<Self>, b: &Arc<Quoting>) {
        if self.background_head.fetch_max(b.block.number, Ordering::Relaxed) > b.block.number {
            return;
        }
        // A different venue's job first each block: the threads a long
        // batch queues for serve batches in turn, so a venue always started
        // last would always wait and shrink its share for the others.
        let first = (b.block.number % self.venues.len().max(1) as u64) as usize;
        for v in self.venues[first..].iter().chain(&self.venues[..first]) {
            let all: Vec<String> = v.markets().into_iter().filter(|m| self.registry.pair_of(m).is_some()).collect();
            if all.is_empty() || !self.claim(v.id(), Phase::Background, b) {
                continue;
            }
            let markets = self.rotation.lock().entry(v.id().to_string()).or_insert_with(Rotation::new).take(&all);
            let pricer = Arc::new(b.frame.clone().only_markets(&markets));
            let job = Job { phase: Phase::Background, markets, sizes: self.sizes.clone(), pricer };
            self.spawn(v.clone(), b.clone(), job);
        }
    }

    /// The venue's slot in a phase, or its job announced busy: one job in
    /// flight per venue and phase.
    fn claim(&self, venue: &str, phase: Phase, b: &Quoting) -> bool {
        if self.in_flight.lock().insert((venue.to_string(), phase)) {
            return true;
        }
        self.record(venue, phase, 0.0, Outcome::Busy);
        self.publish(b.answer(venue.to_string(), phase, Vec::new(), Outcome::Busy), None, &[]);
        false
    }

    /// Runs a claimed job under the deadline and announces how it ended.
    fn spawn(self: &Arc<Self>, v: Arc<dyn Venue>, b: Arc<Quoting>, job: Job) -> JoinHandle<()> {
        // A job runs on the executor its venue had when it started.
        let routes = match job.phase {
            Phase::Watched => &self.watched_routes,
            Phase::Background => &self.routes,
        };
        let exec = routes.exec_for(v.id());
        let me = self.clone();
        tokio::spawn(async move {
            let (id, phase) = (v.id().to_string(), job.phase);
            let t0 = Instant::now();
            let cx = QuoteCx { exec: &*exec, registry: me.registry, pricer: &*job.pricer, block: b.block };
            let r = tokio::time::timeout(me.deadline, v.quote(&cx, &job.sizes)).await;
            // A dropped (timed-out) job is cancelled: the slot frees now.
            me.in_flight.lock().remove(&(id.clone(), phase));
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            let (rows, outcome) = match r {
                Ok(Ok(mut rows)) => {
                    rows.retain(|row| me.registry.pair_of(&row.market).is_some());
                    annotate_cex(&mut rows, &b.cex_rows);
                    (rows, Outcome::Published)
                }
                Ok(Err(e)) => {
                    me.last_error.lock().insert(id.clone(), e.to_string());
                    (Vec::new(), Outcome::Failed)
                }
                Err(_) => (Vec::new(), Outcome::Late),
            };
            me.record(&id, phase, ms, outcome);
            if phase == Phase::Background && outcome == Outcome::Published {
                if let Some(r) = me.rotation.lock().get_mut(&id) {
                    r.refreshed(&job.markets, Instant::now());
                }
            }
            me.publish(b.answer(id, phase, rows, outcome), Some(&job.markets), &job.sizes);
        })
    }

    /// Per-venue timings over the last minute, for the health endpoint.
    pub fn timings(&self) -> HashMap<String, VenueTiming> {
        let now = Instant::now();
        let mut out: HashMap<String, VenueTiming> = HashMap::new();
        for ((venue, phase), q) in self.timings.lock().iter() {
            let w = Window::of(q);
            let t = out.entry(venue.clone()).or_default();
            match phase {
                Phase::Watched => {
                    (t.p50_ms, t.p90_ms, t.p99_ms) = (w.pct(0.5), w.pct(0.9), w.pct(0.99));
                    (t.published, t.late, t.busy, t.failed) = (w.ms.len(), w.late, w.busy, w.failed);
                }
                Phase::Background => {
                    let b = &mut t.background;
                    (b.p50_ms, b.p90_ms) = (w.pct(0.5), w.pct(0.9));
                    (b.published, b.late, b.busy, b.failed) = (w.ms.len(), w.late, w.busy, w.failed);
                }
            }
        }
        let errs = self.last_error.lock();
        let rotation = self.rotation.lock();
        for (venue, t) in &mut out {
            // Kept since the venue's last failure, which is in the window
            // only while it counts one.
            t.last_error = errs.get(venue).filter(|_| t.failed + t.background.failed > 0).cloned();
            let r = rotation.get(venue);
            t.background.k = r.map_or(1, |r| r.k);
            t.background.oldest_leg_ms = r.and_then(|r| r.oldest_ms(now));
        }
        out
    }
}

#[cfg(test)]
mod tests;
