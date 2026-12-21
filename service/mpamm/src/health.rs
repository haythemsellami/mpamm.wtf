//! `GET /api/health`: the service's live numbers, never on the stream
//! (served by `mpamm-api` through the source). Answers 503 when something
//! needs a human: the ring can't be opened, execution has gone quiet, or the
//! pipeline has been held for 30 s. Fallback mode serving through a node
//! outage (final blocks committing from the hosted node; quotes wait for the
//! ring) answers 200 with status `fallback`, so a deploy made during the
//! outage is healthy. A build that can't read the ring answers the same, so
//! deploy.sh takes `fallback` only from a release that replaced one answering
//! neither `ok` nor `holding`, and rolls back on anything else.

use std::{sync::Arc, time::Instant};

use mpamm_pipeline::{Stats, StatsView};
use mpamm_pricing::Prices;
use mpamm_ring::live::{now_ms, FollowStats, FollowView};
use serde::Serialize;

#[derive(Clone)]
pub struct Health {
    pub ring: Arc<FollowStats>,
    pub pipeline: Arc<Stats>,
    pub prices: Arc<Prices>,
    pub quotes: Arc<mpamm_quotes::Engine>,
    pub depth: Arc<mpamm_quotes::depth::Depth>,
    pub started: Instant,
    pub stall_ms: u64,
    /// History repairs, once the service runs them.
    pub history: Option<crate::history::HistoryHealth>,
    /// Fallback mode, when a hosted hot node is configured.
    pub fallback: Option<Arc<crate::fallback::FallbackStats>>,
    /// The database's copy off the host, when a Litestream binary is configured.
    pub replication: Option<Arc<crate::replication::ReplicationStats>>,
    /// In-process quoting: every venue's quotes (always set by the service).
    pub evm: Option<Arc<mpamm_evm::Evm>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthBody {
    pub status: &'static str,
    /// The release this build is (`dev` for any other build) and its commit.
    pub version: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<&'static str>,
    pub uptime_s: u64,
    /// Newest block seen executing minus the last committed final block.
    pub lag_blocks: Option<u64>,
    pub ring: FollowView,
    pub pipeline: StatsView,
    pub feeds: FeedsView,
    /// Each venue's quote time over the last minute, and its misses: its
    /// frame jobs', and in `background` its background jobs' with their
    /// share (k) and its oldest leg.
    pub quotes: std::collections::BTreeMap<String, mpamm_quotes::VenueTiming>,
    /// The newest frame's block and telemetry (its watched jobs' time, each
    /// venue's, the venues it missed), absent before the first frame.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote_frame: Option<serde_json::Value>,
    /// What a monitor pages on, active now (empty when all is well).
    pub alerts: Vec<Alert>,
    /// Depth curves: the watched markets, pass times over the last minute,
    /// and the venues that missed passes.
    pub depth: mpamm_quotes::depth::DepthView,
    /// How old the build each window's leaderboard and curves serve is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aggregation_age_ms: Option<crate::source::AggregationAges>,
    /// History repairs: jobs, the one running, the archive nodes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history: Option<crate::history::HistoryView>,
    /// Fallback mode: whether it's on, why, and what it fed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback: Option<crate::fallback::FallbackView>,
    /// Replication: the copier's state, position and errors.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replication: Option<crate::replication::ReplicationView>,
    /// In-process quoting: the state mirror, each venue's reads answered or
    /// not, and the shadow check's differences.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evm: Option<mpamm_evm::EvmView>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Alert {
    /// `node_behind`, `ring_lag`, `unrepaired_gap`, `no_final_commit`,
    /// `venue_outage` (with `venue`), `fallback_mode`, `replication_down`,
    /// `aggregation_stale` or `evm_mismatch` (with `venue`).
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue: Option<String>,
    pub msg: String,
}

/// No execution event for this long: the node has stopped executing.
pub const NODE_QUIET_MS: u64 = 2_000;
/// Events the reader may trail the writer by before the ring's history
/// (2^21 descriptors) is at risk.
pub const RING_LAG_EVENTS: u64 = 500_000;
/// No final block committed for this long (blocks finalize every ~400 ms).
pub const NO_COMMIT_MS: u64 = 3_000;
/// Fallback mode serves while it commits a final block at least this often
/// (its finality polls every 250 ms; a catch-up commits every block it reads).
pub const FALLBACK_COMMIT_MS: u64 = 30_000;

/// The active alerts: pure, for the tests.
pub fn alerts(
    ring: &FollowView,
    pipeline: &StatsView,
    quotes: &std::collections::BTreeMap<String, mpamm_quotes::VenueTiming>,
    uptime_ms: u64,
    now: u64,
) -> Vec<Alert> {
    let mut out = Vec::new();
    let mut add = |code, venue: Option<String>, msg: String| out.push(Alert { code, venue, msg });
    if ring.ring_open && ring.last_event_age_ms.is_some_and(|a| a > NODE_QUIET_MS) {
        add("node_behind", None, format!("no execution event for {} ms", ring.last_event_age_ms.unwrap_or(0)));
    }
    if ring.lag_events > RING_LAG_EVENTS {
        add("ring_lag", None, format!("the reader trails the ring by {} events", ring.lag_events));
    }
    if let Some(h) = pipeline.held.as_deref().filter(|h| h.starts_with("read block")) {
        add("unrepaired_gap", None, h.to_string());
    }
    let since_commit = now.saturating_sub(pipeline.last_commit_unix_ms);
    if uptime_ms > 30_000 && (pipeline.last_commit_unix_ms == 0 || since_commit > NO_COMMIT_MS) {
        add("no_final_commit", None, format!("no final block committed for {} ms", since_commit));
    }
    for (venue, t) in quotes {
        // Silent in both phases: a venue whose frame jobs miss while its
        // background publishes still quotes, and the reverse.
        let b = &t.background;
        if t.published + b.published == 0 && t.failed + t.late + t.busy + b.failed + b.late + b.busy > 0 {
            // The minute's mix: timeouts and failures need different fixes,
            // and the error (only while one is in the window) names the last.
            let mut counts = format!("{} failed, {} late, {} busy", t.failed, t.late, t.busy);
            if b.failed + b.late + b.busy > 0 {
                counts += &format!("; background {} failed, {} late, {} busy", b.failed, b.late, b.busy);
            }
            let why = match &t.last_error {
                Some(e) => format!("{counts}; last error: {e}"),
                None => counts,
            };
            add("venue_outage", Some(venue.clone()), format!("no quote published in the last minute: {why}"));
        }
    }
    out
}

/// Each exchange's last message age, and how many registered pairs have a
/// reference right now.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedsView {
    pub bybit_age_ms: Option<u64>,
    pub binance_age_ms: Option<u64>,
    pub kraken_age_ms: Option<u64>,
    pub pairs_priced: usize,
    pub pairs: usize,
}

fn feeds_view(p: &Prices, now: u64) -> FeedsView {
    let age = |ms: u64| (ms > 0).then(|| now.saturating_sub(ms));
    let r = p.reference();
    FeedsView {
        bybit_age_ms: age(p.feeds.bybit.last_msg_ms()),
        binance_age_ms: age(p.feeds.binance.last_msg_ms()),
        kraken_age_ms: age(p.feeds.kraken.last_msg_ms()),
        pairs_priced: p.registry.pairs.iter().filter(|x| r.mid_for_pair(&x.symbol) > 0.0).count(),
        pairs: p.registry.pairs.len(),
    }
}

pub fn status(
    ring: &FollowView,
    pipeline: &StatsView,
    uptime_ms: u64,
    stall_ms: u64,
    now: u64,
) -> (&'static str, bool) {
    let since_commit = (pipeline.last_commit_unix_ms > 0).then(|| now.saturating_sub(pipeline.last_commit_unix_ms));
    if !ring.ring_open {
        return ("no_ring", false);
    }
    if ring.last_event_age_ms.is_some_and(|a| a > stall_ms) {
        return ("stalled", false);
    }
    if pipeline.held.is_some() && since_commit.is_none_or(|t| t > 30_000) && uptime_ms > 30_000 {
        return ("held", false);
    }
    if since_commit.is_none() {
        return ("starting", true);
    }
    if pipeline.held.is_some() {
        return ("holding", true);
    }
    ("ok", true)
}

/// Fallback mode on and doing the node's work it can: committing final
/// blocks. Quotes wait for the ring (they are never read over RPC), so they
/// don't count against it.
pub fn fallback_serving(f: &crate::fallback::FallbackView, pipeline: &StatsView, now: u64) -> bool {
    let last = pipeline.last_commit_unix_ms;
    f.active && last > 0 && now.saturating_sub(last) <= FALLBACK_COMMIT_MS
}

/// The body, and whether the service is healthy (false answers 503), with
/// the source's aggregation ages and newest quote frame when it gives them
/// (they never answer 503).
pub fn body(
    h: &Health,
    aggregations: Option<crate::source::AggregationAges>,
    quote_frame: Option<serde_json::Value>,
) -> (HealthBody, bool) {
    let ring = h.ring.view();
    let pipeline = h.pipeline.view();
    let uptime_ms = h.started.elapsed().as_millis() as u64;
    let (mut status, mut ok) = status(&ring, &pipeline, uptime_ms, h.stall_ms, now_ms());
    let fallback = h.fallback.as_ref().map(|f| f.view());
    if !ok && fallback.as_ref().is_some_and(|f| fallback_serving(f, &pipeline, now_ms())) {
        (status, ok) = ("fallback", true);
    }
    let lag = (pipeline.cursor > 0 && ring.newest_block > 0).then(|| ring.newest_block.saturating_sub(pipeline.cursor));
    let feeds = feeds_view(&h.prices, now_ms());
    let quotes = h.quotes.timings().into_iter().collect();
    let mut alerts = alerts(&ring, &pipeline, &quotes, uptime_ms, now_ms());
    if let Some(f) = fallback.as_ref().filter(|f| f.active) {
        alerts.push(Alert {
            code: "fallback_mode",
            venue: None,
            msg: format!("fallback mode: {}", f.reason.clone().unwrap_or_default()),
        });
    }
    let replication = h.replication.as_ref().map(|r| r.view(now_ms()));
    if let Some(why) =
        replication.as_ref().and_then(|r| crate::replication::trouble(r, pipeline.last_commit_unix_ms, now_ms()))
    {
        // Fail-open: an alert, never a 503 (quotes and trades don't depend on it).
        alerts.push(Alert { code: "replication_down", venue: None, msg: why });
    }
    // A window the warmer can't rebuild answers from its last build: an
    // alert, never a 503, for the same reason.
    for msg in aggregations.iter().flat_map(|a| a.stale.iter().cloned()) {
        alerts.push(Alert { code: "aggregation_stale", venue: None, msg });
    }
    // A venue whose in-process answers differed from the node's in a shadow
    // check: its quotes stay in process, and the difference needs a human.
    for (venue, mismatch) in h.evm.as_ref().map(|e| e.mismatched()).unwrap_or_default() {
        let msg = mismatch.map_or_else(|| "its in-process answers differed from the node's".into(), |m| m.describe());
        alerts.push(Alert { code: "evm_mismatch", venue: Some(venue), msg });
    }
    let depth = h.depth.view();
    (
        HealthBody {
            status,
            version: crate::VERSION,
            commit: crate::COMMIT,
            uptime_s: uptime_ms / 1000,
            lag_blocks: lag,
            ring,
            pipeline,
            feeds,
            quotes,
            quote_frame,
            alerts,
            depth,
            aggregation_age_ms: aggregations,
            history: h.history.as_ref().map(|x| x.view()),
            fallback,
            replication,
            evm: h.evm.as_ref().map(|e| e.view()),
        },
        ok,
    )
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use mpamm_quotes::{BackgroundTiming, VenueTiming};

    use super::*;

    fn ring(open: bool, age: Option<u64>) -> FollowView {
        FollowView {
            ring_open: open,
            events: 1,
            gaps: 0,
            expired: 0,
            reopens: 0,
            stalls: 0,
            lag_events: 0,
            last_event_age_ms: age,
            newest_block: 10,
        }
    }

    fn pipe(last_commit: u64, held: Option<&str>) -> StatsView {
        StatsView {
            cursor: 9,
            last_commit_unix_ms: last_commit,
            from_ring: 1,
            from_rpc: 0,
            trades: 0,
            holds: 0,
            held: held.map(String::from),
        }
    }

    #[test]
    fn alerts_name_what_a_monitor_pages_on() {
        let now = 1_000_000;
        let quiet = BTreeMap::new();
        assert!(alerts(&ring(true, Some(50)), &pipe(now - 400, None), &quiet, 60_000, now).is_empty(), "all well");
        let codes = |a: Vec<Alert>| a.into_iter().map(|a| a.code).collect::<Vec<_>>();
        let mut r = ring(true, Some(5_000));
        r.lag_events = 600_000;
        let held = pipe(now - 10_000, Some("read block 9 over RPC (Unresolved): rpc error"));
        assert_eq!(
            codes(alerts(&r, &held, &quiet, 60_000, now)),
            ["node_behind", "ring_lag", "unrepaired_gap", "no_final_commit"]
        );
        assert!(alerts(&ring(true, Some(5)), &pipe(0, None), &quiet, 10_000, now).is_empty(), "booting: no commit yet");
        let mut q = BTreeMap::new();
        q.insert(
            "hanji".to_string(),
            VenueTiming { failed: 150, last_error: Some("boom".into()), ..VenueTiming::default() },
        );
        q.insert("poe".to_string(), VenueTiming { published: 150, failed: 3, ..VenueTiming::default() });
        // Every job past its deadline, no failure in the minute: timeouts,
        // not an error (ThogAMM on 2026-12-12 was reported as `maker: stale`,
        // a revert from long before).
        q.insert("thogamm".to_string(), VenueTiming { late: 191, busy: 9, ..VenueTiming::default() });
        // Silent in both phases, then frame jobs failing while the
        // background publishes: only the first is an outage.
        let background = |published, late| BackgroundTiming { published, late, k: 1, ..BackgroundTiming::default() };
        q.insert(
            "woofi".to_string(),
            VenueTiming { late: 150, background: background(0, 140), ..VenueTiming::default() },
        );
        q.insert(
            "btr".to_string(),
            VenueTiming { failed: 150, background: background(150, 0), ..VenueTiming::default() },
        );
        let a = alerts(&ring(true, Some(5)), &pipe(now - 400, None), &q, 60_000, now);
        assert_eq!(a.len(), 3);
        assert_eq!((a[0].code, a[0].venue.as_deref()), ("venue_outage", Some("hanji")));
        assert_eq!(a[0].msg, "no quote published in the last minute: 150 failed, 0 late, 0 busy; last error: boom");
        assert_eq!((a[1].code, a[1].venue.as_deref()), ("venue_outage", Some("thogamm")));
        assert_eq!(a[1].msg, "no quote published in the last minute: 0 failed, 191 late, 9 busy");
        assert_eq!((a[2].code, a[2].venue.as_deref()), ("venue_outage", Some("woofi")));
        assert_eq!(
            a[2].msg,
            "no quote published in the last minute: 0 failed, 150 late, 0 busy; background 0 failed, 140 late, 0 busy"
        );
    }

    #[test]
    fn fallback_serving_needs_fresh_commits_only() {
        let now = 1_000_000;
        let fb = |active: bool| crate::fallback::FallbackView {
            active,
            since_ms: None,
            reason: None,
            hot_head: 100,
            fed: 1,
            entered: 1,
        };
        // Quotes wait for the ring in fallback mode: commits alone serve.
        assert!(fallback_serving(&fb(true), &pipe(now - 2_000, None), now));
        assert!(fallback_serving(&fb(true), &pipe(now - 30_000, None), now));
        assert!(!fallback_serving(&fb(false), &pipe(now - 2_000, None), now), "off");
        assert!(!fallback_serving(&fb(true), &pipe(now - 30_001, None), now), "not committing");
        assert!(!fallback_serving(&fb(true), &pipe(0, None), now), "nothing committed yet");
    }

    #[test]
    fn statuses() {
        let now = 1_000_000;
        assert_eq!(status(&ring(true, Some(5)), &pipe(now - 300, None), 60_000, 5_000, now), ("ok", true));
        assert_eq!(status(&ring(false, None), &pipe(0, None), 1_000, 5_000, now), ("no_ring", false));
        assert_eq!(status(&ring(true, Some(9_000)), &pipe(now - 300, None), 60_000, 5_000, now), ("stalled", false));
        assert_eq!(status(&ring(true, Some(5)), &pipe(0, None), 1_000, 5_000, now), ("starting", true));
        assert_eq!(status(&ring(true, Some(5)), &pipe(now - 2_000, Some("x")), 60_000, 5_000, now), ("holding", true));
        assert_eq!(status(&ring(true, Some(5)), &pipe(now - 40_000, Some("x")), 60_000, 5_000, now), ("held", false));
    }
}
