//! An in-memory [`ApiSource`] for tests and the `fake` example: every answer
//! is data the test set, every update is pushed by hand, and it counts the
//! reads a test asserts on.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use mpamm_registry::Registry;
use mpamm_types::{
    DailyVolume, DataSourceMode, Fill, FillCursor, FillFilter, GasResponse, LeaderboardResponse, MarketState,
    MarkoutCurvesResponse, QuoteSnapshot, QuoteStatsResponse, QuoteStatsRow, StreamMessage, TailStatus, ThemeColor,
    VenueKind, VenueMeta, VenueRole, CURVE_OFFSETS_S, CURVE_QUIET_MOVE_BPS,
};
use parking_lot::Mutex;
use tokio::sync::{broadcast, watch};

use crate::{health_body, ApiSource, EncodedSnapshot, SourceError};

/// What the fake answers. Tests change it with [`FakeSource::with`].
#[derive(Clone)]
pub struct FakeData {
    pub state: MarketState,
    pub ready: bool,
    pub quotes: QuoteSnapshot,
    /// `full_quotes` fails (503) while set.
    pub full_quotes_unavailable: bool,
    /// Quote frames `quote_history` filters by market and size.
    pub history: Vec<QuoteSnapshot>,
    pub stats: Option<QuoteStatsResponse>,
    /// Each venue's LAG on the statistics the fake computes: the service
    /// estimates it from its frames, the fake only states it.
    pub lag_ms: HashMap<String, f64>,
    /// The recent tape, in any order.
    pub fills: Vec<Fill>,
    pub volume: Vec<DailyVolume>,
    pub gas: GasResponse,
    pub tail: Option<TailStatus>,
    /// Leaderboards by window; a window without one answers an empty board.
    pub leaderboards: HashMap<u32, LeaderboardResponse>,
    pub curves: HashMap<u32, MarkoutCurvesResponse>,
    /// Aggregations already encoded, by window: served in place of the two
    /// maps above, as the service serves the windows it keeps warm.
    pub leaderboards_encoded: HashMap<u32, Arc<EncodedSnapshot>>,
    pub curves_encoded: HashMap<u32, Arc<EncodedSnapshot>>,
    /// The aggregations and fills fail while set.
    pub fail: bool,
    /// `/api/health` answers 503 while set.
    pub unhealthy: bool,
    /// Runs after every `quotes()` read, outside the fake's lock: lets a
    /// test land an update exactly while a quote snapshot is being taken.
    pub on_quotes: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// Reads the tests count.
#[derive(Default)]
pub struct Calls {
    pub state: AtomicUsize,
    pub venues: AtomicUsize,
    pub leaderboard: AtomicUsize,
    pub quotes: AtomicUsize,
    /// The last `fills(since_ms, limit)` query, its `before` cursor and its
    /// filter.
    pub last_fills: Mutex<Option<(Option<f64>, usize)>>,
    pub last_before: Mutex<Option<FillCursor>>,
    pub last_filter: Mutex<Option<FillFilter>>,
}

pub struct FakeSource {
    data: Mutex<FakeData>,
    tx: broadcast::Sender<StreamMessage>,
    depth: Mutex<HashMap<String, watch::Sender<Option<Arc<str>>>>>,
    /// Per market and size (bits): its receivers are the quote demand.
    quote_demand: Mutex<HashMap<(String, u64), watch::Sender<()>>>,
    pub calls: Calls,
}

/// A venue registry entry.
pub fn venue(id: &str, name: &str, kind: VenueKind, role: VenueRole) -> VenueMeta {
    VenueMeta {
        id: id.into(),
        name: name.into(),
        color: ThemeColor { light: "#111111".into(), dark: "#eeeeee".into() },
        kind,
        role,
        taker: (role == VenueRole::Reference).then_some(true),
        taker_bps: None,
        since_utc: None,
        quote_note: None,
        default_on: None,
    }
}

/// A plausible state: every registered market and size, two venues, a
/// baseline and a reference.
pub fn sample_state() -> MarketState {
    let registry = Registry::get();
    MarketState {
        chain_id: registry.chain_id,
        block: 1,
        mon_usd: 0.024,
        mon_change_pct: 0.0,
        taker_bps: 1.0,
        markets: registry.markets().map(str::to_string).collect(),
        sizes_usd: registry.sizes_usd.clone(),
        quote_cadence_ms: 300.0,
        source: DataSourceMode::Sim,
        venues: vec![
            venue("poe", "LFJ POE", VenueKind::Amm, VenueRole::Venue),
            venue("clober", "Clober", VenueKind::Clob, VenueRole::Venue),
            venue("uniswap", "Uniswap", VenueKind::Amm, VenueRole::Baseline),
            venue("bybit", "Bybit", VenueKind::Cex, VenueRole::Reference),
        ],
        quote_markets: None,
        notes: None,
        rpc: None,
        rpc_archive: None,
        realtime: None,
        tail: None,
    }
}

/// An empty board of the right shape.
pub fn empty_leaderboard(days: u32, generated_at: f64) -> LeaderboardResponse {
    let groups = ["protocol", "pool", "to", "category"].iter().map(|g| (g.to_string(), BTreeMap::new())).collect();
    LeaderboardResponse { days, generated_at, total_fills: 0, groups, top_swaps: BTreeMap::new(), outliers: vec![] }
}

pub fn empty_curves(days: u32, generated_at: f64) -> MarkoutCurvesResponse {
    MarkoutCurvesResponse {
        days,
        generated_at,
        offsets_s: CURVE_OFFSETS_S.to_vec(),
        quiet_move_bps: CURVE_QUIET_MOVE_BPS,
        cells: vec![],
        coverage: BTreeMap::new(),
    }
}

impl FakeSource {
    pub fn new(state: MarketState) -> Arc<FakeSource> {
        let quotes = QuoteSnapshot {
            block_hash: None,
            revision: None,
            proposal_ts: None,
            block: state.block,
            mon_usd: state.mon_usd,
            ts: 0.0,
            rows: vec![],
            frame: None,
        };
        let data = FakeData {
            state,
            ready: true,
            quotes,
            full_quotes_unavailable: false,
            history: vec![],
            stats: None,
            lag_ms: HashMap::new(),
            fills: vec![],
            volume: vec![],
            gas: GasResponse::default(),
            tail: None,
            leaderboards: HashMap::new(),
            curves: HashMap::new(),
            leaderboards_encoded: HashMap::new(),
            curves_encoded: HashMap::new(),
            fail: false,
            unhealthy: false,
            on_quotes: None,
        };
        let (tx, _) = broadcast::channel(4096);
        Arc::new(FakeSource {
            data: Mutex::new(data),
            tx,
            depth: Mutex::new(HashMap::new()),
            quote_demand: Mutex::new(HashMap::new()),
            calls: Calls::default(),
        })
    }

    /// Change what the fake answers.
    pub fn with<R>(&self, f: impl FnOnce(&mut FakeData) -> R) -> R {
        f(&mut self.data.lock())
    }

    /// Send an update to the stream.
    pub fn push(&self, message: StreamMessage) {
        let _ = self.tx.send(message);
    }

    fn depth_sender(&self, market: &str) -> watch::Sender<Option<Arc<str>>> {
        self.depth.lock().entry(market.to_string()).or_insert_with(|| watch::channel(None).0).clone()
    }

    /// Complete a depth pass: the latest snapshot, sent to every watcher.
    pub fn publish_depth(&self, market: &str, json: impl Into<Arc<str>>) {
        self.depth_sender(market).send_replace(Some(json.into()));
    }

    /// Open depth watches of a market: the demand the source would compute for.
    pub fn depth_watchers(&self, market: &str) -> usize {
        self.depth_sender(market).receiver_count()
    }

    fn quote_sender(&self, market: &str, size_usd: f64) -> watch::Sender<()> {
        let key = (market.to_string(), size_usd.to_bits());
        self.quote_demand.lock().entry(key).or_insert_with(|| watch::channel(()).0).clone()
    }

    /// Open quote watches of a selection: the demand the source would quote
    /// first on every block.
    pub fn quote_watchers(&self, market: &str, size_usd: f64) -> usize {
        self.quote_sender(market, size_usd).receiver_count()
    }
}

fn fail() -> SourceError {
    "the fake source was told to fail".into()
}

#[async_trait]
impl ApiSource for FakeSource {
    fn state(&self) -> MarketState {
        self.calls.state.fetch_add(1, Ordering::Relaxed);
        self.data.lock().state.clone()
    }

    fn ready(&self) -> bool {
        self.data.lock().ready
    }

    fn quotes(&self) -> QuoteSnapshot {
        self.calls.quotes.fetch_add(1, Ordering::Relaxed);
        let (quotes, hook) = {
            let d = self.data.lock();
            (d.quotes.clone(), d.on_quotes.clone())
        };
        if let Some(hook) = hook {
            hook();
        }
        quotes
    }

    fn quote_revision(&self) -> Option<u64> {
        self.data.lock().quotes.revision
    }

    async fn full_quotes(&self) -> Result<QuoteSnapshot, SourceError> {
        let d = self.data.lock();
        if d.full_quotes_unavailable {
            return Err("no complete frame".into());
        }
        Ok(d.quotes.clone())
    }

    fn quote_history(&self, market: &str, size_usd: f64) -> Vec<QuoteSnapshot> {
        let d = self.data.lock();
        d.history
            .iter()
            .map(|q| {
                let mut q = q.clone();
                q.rows.retain(|r| r.market == market && r.size_usd == size_usd);
                q.frame = None;
                q
            })
            .collect()
    }

    /// The fixed answer when one is set for this selection; otherwise
    /// statistics of the full-size, two-sided spreads in `history`, with
    /// `lag_ms`.
    fn quote_stats(&self, market: &str, size_usd: f64) -> QuoteStatsResponse {
        let d = self.data.lock();
        if let Some(s) = d.stats.clone().filter(|s| s.market == market && s.size_usd == size_usd) {
            return s;
        }
        let mut spreads: indexmap::IndexMap<&str, Vec<f64>> = indexmap::IndexMap::new();
        for r in d.history.iter().flat_map(|q| &q.rows) {
            if r.market == market && r.size_usd == size_usd && r.filled_full && r.one_sided != Some(true) {
                spreads.entry(r.venue_id.as_str()).or_default().push(r.spread_bps);
            }
        }
        let rows = spreads
            .into_iter()
            .map(|(venue, s)| {
                let n = s.len() as f64;
                let avg = s.iter().sum::<f64>() / n;
                let sd = (s.iter().map(|x| (x - avg).powi(2)).sum::<f64>() / n).sqrt();
                let p = |q| mpamm_types::percentile(&s, q);
                QuoteStatsRow {
                    venue_id: venue.into(),
                    p5: p(0.05),
                    p25: p(0.25),
                    p50: p(0.5),
                    p75: p(0.75),
                    p95: p(0.95),
                    avg,
                    sd,
                    n: s.len() as u64,
                    lag_ms: d.lag_ms.get(venue).copied(),
                }
            })
            .collect();
        QuoteStatsResponse {
            market: market.into(),
            size_usd,
            as_of: d.quotes.ts,
            window_ms: 300_000.0,
            revision: d.quotes.revision.unwrap_or(0),
            rows,
        }
    }

    fn recent_fills(&self) -> Vec<Fill> {
        self.data.lock().fills.clone()
    }

    async fn fills(
        &self,
        since_ms: Option<f64>,
        limit: usize,
        before: Option<FillCursor>,
        filter: FillFilter,
    ) -> Result<Vec<Fill>, SourceError> {
        *self.calls.last_fills.lock() = Some((since_ms, limit));
        *self.calls.last_before.lock() = before.clone();
        *self.calls.last_filter.lock() = Some(filter.clone());
        let d = self.data.lock();
        if d.fail {
            return Err(fail());
        }
        let mut fills: Vec<Fill> = d
            .fills
            .iter()
            .filter(|f| since_ms.is_none_or(|s| f.ts >= s))
            .filter(|f| before.as_ref().is_none_or(|c| c.cmp_desc(&FillCursor::of(f)).is_lt()))
            .filter(|f| filter.venue.as_ref().is_none_or(|v| &f.venue_id == v))
            .filter(|f| filter.side.is_none_or(|s| f.side == s))
            .filter(|f| filter.min_usd.is_none_or(|usd| f.usd >= usd))
            .cloned()
            .collect();
        fills.sort_by(|a, b| FillCursor::of(a).cmp_desc(&FillCursor::of(b)));
        fills.truncate(limit);
        Ok(fills)
    }

    fn volume(&self) -> Vec<DailyVolume> {
        self.data.lock().volume.clone()
    }

    fn gas(&self) -> GasResponse {
        self.data.lock().gas.clone()
    }

    async fn leaderboard(&self, days: u32) -> Result<LeaderboardResponse, SourceError> {
        self.calls.leaderboard.fetch_add(1, Ordering::Relaxed);
        let d = self.data.lock();
        if d.fail {
            return Err(fail());
        }
        Ok(d.leaderboards.get(&days).cloned().unwrap_or_else(|| empty_leaderboard(days, d.quotes.ts)))
    }

    async fn markout_curves(&self, days: u32) -> Result<MarkoutCurvesResponse, SourceError> {
        let d = self.data.lock();
        if d.fail {
            return Err(fail());
        }
        Ok(d.curves.get(&days).cloned().unwrap_or_else(|| empty_curves(days, d.quotes.ts)))
    }

    /// None while failing, so the request reads the failing aggregation.
    fn leaderboard_encoded(&self, days: u32) -> Option<Arc<EncodedSnapshot>> {
        let d = self.data.lock();
        d.leaderboards_encoded.get(&days).filter(|_| !d.fail).cloned()
    }

    fn markout_curves_encoded(&self, days: u32) -> Option<Arc<EncodedSnapshot>> {
        let d = self.data.lock();
        d.curves_encoded.get(&days).filter(|_| !d.fail).cloned()
    }

    fn depth(&self, market: &str) -> Option<Arc<str>> {
        self.depth_sender(market).borrow().clone()
    }

    fn watch_depth(&self, market: &str) -> watch::Receiver<Option<Arc<str>>> {
        self.depth_sender(market).subscribe()
    }

    fn watch_quotes(&self, market: &str, size_usd: f64) -> watch::Receiver<()> {
        self.quote_sender(market, size_usd).subscribe()
    }

    fn messages(&self) -> broadcast::Receiver<StreamMessage> {
        self.tx.subscribe()
    }

    fn healthy(&self) -> bool {
        !self.data.lock().unhealthy
    }

    fn health(&self) -> serde_json::Value {
        let d = self.data.lock();
        let mode = match d.state.source {
            DataSourceMode::Live => "live",
            DataSourceMode::Sim => "sim",
        };
        health_body(mode, &d.state, d.tail.as_ref(), &d.quotes, &d.fills)
    }

    fn venues(&self) -> Vec<VenueMeta> {
        self.calls.venues.fetch_add(1, Ordering::Relaxed);
        self.data.lock().state.venues.clone()
    }
}
