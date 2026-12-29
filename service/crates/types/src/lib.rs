//! The service's data types. Their JSON is the contract the web app already
//! reads (`shared/src/index.ts`): the same field names (camelCase), the same
//! enum spellings and the same optional fields, so today's web app reads the
//! service's REST and stream unchanged. `api` holds the REST and stream
//! payloads.

use serde::{Deserialize, Serialize};

mod api;
pub use api::*;

/// Buy or sell of the base asset.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Buy,
    Sell,
}

/// How a trade's transaction reached the venue. `Unknown` = the attribution
/// source was unavailable, never guessed as direct.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FillCategory {
    #[serde(rename = "DIRECT")]
    Direct,
    #[serde(rename = "ROUTER")]
    Router,
    #[serde(rename = "AGG")]
    Agg,
    #[serde(rename = "MEV")]
    Mev,
    #[serde(rename = "CEX/DEX")]
    CexDex,
    #[serde(rename = "UNKNOWN")]
    Unknown,
}

impl FillCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            FillCategory::Direct => "DIRECT",
            FillCategory::Router => "ROUTER",
            FillCategory::Agg => "AGG",
            FillCategory::Mev => "MEV",
            FillCategory::CexDex => "CEX/DEX",
            FillCategory::Unknown => "UNKNOWN",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "DIRECT" => FillCategory::Direct,
            "ROUTER" => FillCategory::Router,
            "AGG" => FillCategory::Agg,
            "MEV" => FillCategory::Mev,
            "CEX/DEX" => FillCategory::CexDex,
            "UNKNOWN" => FillCategory::Unknown,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeColor {
    pub light: String,
    pub dark: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VenueKind {
    Amm,
    Clob,
    Vault,
    Cex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VenueRole {
    /// A propAMM: trades, volume, markouts, leaderboard.
    Venue,
    /// An exchange benchmark (Execution only).
    Reference,
    /// A quote-only standard-DEX comparison band.
    Baseline,
}

/// A venue's identity, shipped to the web app so nothing about a venue is
/// hard-coded there.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VenueMeta {
    pub id: String,
    pub name: String,
    pub color: ThemeColor,
    pub kind: VenueKind,
    pub role: VenueRole,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub taker: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub taker_bps: Option<f64>,
    /// First UTC day the venue existed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since_utc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote_note: Option<String>,
    /// A baseline drawn without being asked for: its rows go out on every
    /// quotes topic. Unset, a baseline is opt-in; other roles are always on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_on: Option<bool>,
}

/// Where a trade's time came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimeSource {
    /// The block's `proposal_epoch_nanos` (read from the ring).
    Proposal,
    /// The 1-second block timestamp: a block repaired over RPC, whose header
    /// has seconds only. Markouts of such trades are marked approximate.
    Block,
    /// Migrated from today's database (second resolution).
    Migrated,
}

/// One trade on a tracked venue.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fill {
    /// `venue-txHash-logIndex`, with the block-level log index.
    pub id: String,
    pub venue_id: String,
    pub market: String,
    pub side: Side,
    pub category: FillCategory,
    /// USD value of the trade.
    pub usd: f64,
    pub base_amount: f64,
    /// Quote per base.
    pub exec_px: f64,
    /// `exec_px`/`base_amount` aren't a realized price: exact USD, no markouts.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub px_approx: bool,
    pub tx_hash: String,
    /// Label of the taker (the transaction sender once attributed).
    pub to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub router: Option<String>,
    pub pool: String,
    pub block_number: u64,
    /// Epoch ms; fractional when it is the proposal time.
    pub ts: f64,
    /// Markout bps at each horizon; `None` until aged.
    pub markouts_bps: Vec<Option<f64>>,
    /// Not in today's JSON: where `ts` came from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_source: Option<TimeSource>,
}

/// The log index a fill's `venue-txHash-logIndex` id carries: its trailing
/// digits, 0 when there are none (today's `fillLogIndex`). Log indexes are
/// block-wide, so within a block they also order the transactions.
pub fn fill_log_index(id: &str) -> i64 {
    let digits = id.len() - id.trim_end_matches(|c: char| c.is_ascii_digit()).len();
    id[id.len() - digits..].parse().unwrap_or(0)
}

/// A fill's position in newest-first chain order: `ts`, then block, then
/// log index, then id (today's `compareFillsDesc`). `ts` alone ties every
/// block of a second. It is the `/api/fills?before=` keyset cursor,
/// `<ts>:<block>:<id>`, self-contained, so it keeps paging when its row is
/// gone.
#[derive(Debug, Clone, PartialEq)]
pub struct FillCursor {
    pub ts: f64,
    pub block_number: u64,
    pub id: String,
}

impl FillCursor {
    pub fn of(f: &Fill) -> Self {
        Self { ts: f.ts, block_number: f.block_number, id: f.id.clone() }
    }

    /// Today's `parseFillCursor`, except that `ts` may carry a fraction:
    /// this service stamps trades with the proposal time, in fractional ms,
    /// and a client sends back the `ts` it was served.
    pub fn parse(s: &str) -> Option<Self> {
        let (ts, rest) = s.split_once(':')?;
        let (block, id) = rest.split_once(':')?;
        let (whole, frac) = ts.split_once('.').unwrap_or((ts, ""));
        let digits = |d: &str, max: usize| (1..=max).contains(&d.len()) && d.bytes().all(|b| b.is_ascii_digit());
        let fraction_ok = !ts.contains('.') || digits(frac, 9);
        let id_ok = (1..=128).contains(&id.chars().count()) && !id.contains(['\n', '\r']);
        if !digits(whole, 16) || !fraction_ok || !digits(block, 16) || !id_ok {
            return None;
        }
        Some(Self { ts: ts.parse().ok()?, block_number: block.parse().ok()?, id: id.to_string() })
    }

    /// `self` vs `other` in newest-first order: `Less` when `self` comes
    /// first (is newer).
    pub fn cmp_desc(&self, other: &FillCursor) -> std::cmp::Ordering {
        other
            .ts
            .total_cmp(&self.ts)
            .then(other.block_number.cmp(&self.block_number))
            .then(fill_log_index(&other.id).cmp(&fill_log_index(&self.id)))
            .then(other.id.cmp(&self.id))
    }
}

/// What a `/api/fills` page keeps (`?venue=&side=&minUsd=`): one venue's
/// trades, one side, at least `min_usd`. An unset field keeps every trade,
/// and a filtered page keeps the order and cursor of an unfiltered one.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FillFilter {
    pub venue: Option<String>,
    pub side: Option<Side>,
    pub min_usd: Option<f64>,
}

impl FillFilter {
    /// True when it keeps every trade.
    pub fn is_empty(&self) -> bool {
        self.venue.is_none() && self.side.is_none() && self.min_usd.is_none()
    }
}

/// One quote for (venue, market, size).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteRow {
    pub venue_id: String,
    pub market: String,
    pub size_usd: f64,
    pub bid_bps: f64,
    pub ask_bps: f64,
    pub bid_px: f64,
    pub ask_px: f64,
    pub spread_bps: f64,
    pub filled_full: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub one_sided: Option<bool>,
    pub fee_bps: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cex_ask_bps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cex_bid_bps: Option<f64>,
    pub ts: f64,
}

impl QuoteRow {
    /// The pair-terms mid the row's bps are quoted against: either quoted
    /// side recovers it, the bid's first as the dashboard's chart reads it.
    /// A bid more than half below the mid recovers it badly (`1 + bps / 1e4`
    /// cancels toward zero, and divides by it at a depleted pool's −10,000
    /// bps), so there the ask's comes first.
    pub fn reference_mid(&self) -> Option<f64> {
        let recover = |px: f64, bps: f64| {
            let mid = px / (1.0 + bps / 1e4);
            (px > 0.0 && px.is_finite() && mid.is_finite() && mid > 0.0).then_some(mid)
        };
        let bid = || recover(self.bid_px, self.bid_bps);
        let ask = || recover(self.ask_px, self.ask_bps);
        if self.bid_bps < -5_000.0 {
            ask().or_else(bid)
        } else {
            bid().or_else(ask)
        }
    }
}

/// One venue's slice of a day.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct VenueDaily {
    pub usd: f64,
    pub swaps: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyVolume {
    pub utc_day: String,
    pub by_venue: std::collections::BTreeMap<String, VenueDaily>,
    pub partial: bool,
}

/// One venue's quote-update gas for one day.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct VenueGasDaily {
    pub mon: f64,
    pub txs: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GasDay {
    pub utc_day: String,
    pub by_venue: std::collections::BTreeMap<String, VenueGasDaily>,
    pub partial: bool,
    /// The venues whose figure for this day is not exact (a sampled estimate,
    /// or the cutover day holding both), sorted. Left out when every venue's
    /// is exact, which is every day from the cutover on.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub approx: Vec<String>,
}

/// Markout horizons (seconds), the index order of `Fill::markouts_bps`.
pub const MARKOUT_HORIZONS_S: [u32; 5] = [0, 5, 10, 30, 60];

/// Markout curve offsets (seconds from the trade), the index order of a
/// stored curve. Changing it changes the curve model.
pub const CURVE_OFFSETS_S: [i32; 14] = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 7, 10, 15];

/// A trade stamped with a whole block second happened somewhere in that
/// second: its curve marks at the middle of it. A trade stamped with its
/// proposal time marks at that time exactly.
pub const CURVE_SECOND_MID_MS: f64 = 500.0;

/// Below this move (bps) from −5 s to +1 s a trade's flow counts as quiet.
pub const CURVE_QUIET_MOVE_BPS: f64 = 1.0;

/// Leaderboard windows (days), horizon indexes and groupings.
pub const LEADERBOARD_WINDOW_DAYS: [u32; 3] = [1, 7, 30];
pub const LEADERBOARD_HORIZON_IDX: [usize; 5] = [0, 1, 2, 3, 4];
pub const LEADERBOARD_GROUPINGS: [&str; 4] = ["protocol", "pool", "to", "category"];

/// One aggregated leaderboard row (TAKER-signed; the client derives MAKER).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaderboardGroupRow {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub market: Option<String>,
    pub vol: f64,
    pub swaps: u64,
    pub p5: f64,
    pub p25: f64,
    pub p50: f64,
    pub p75: f64,
    pub p95: f64,
    pub pnl: f64,
    pub spark: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TopSwaps {
    pub winners: Vec<Fill>,
    pub losers: Vec<Fill>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaderboardResponse {
    pub days: u32,
    pub generated_at: f64,
    pub total_fills: u64,
    /// grouping → horizon index (as a string) → top rows by volume.
    pub groups: std::collections::BTreeMap<String, std::collections::BTreeMap<String, Vec<LeaderboardGroupRow>>>,
    /// horizon index (as a string) → biggest winners and losers.
    pub top_swaps: std::collections::BTreeMap<String, TopSwaps>,
    pub outliers: Vec<Fill>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CurveFlow {
    Quiet,
    Moving,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CurveRoute {
    Single,
    Split,
    TwoSided,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkoutCurveCell {
    pub venue_id: String,
    pub flow: CurveFlow,
    pub route: CurveRoute,
    pub category: FillCategory,
    pub fills: u64,
    pub usd: f64,
    /// Σ(usd × taker bps) per curve offset.
    pub usd_bps: Vec<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Coverage {
    pub fills: u64,
    pub usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkoutCurvesResponse {
    pub days: u32,
    pub generated_at: f64,
    pub offsets_s: Vec<i32>,
    pub quiet_move_bps: f64,
    pub cells: Vec<MarkoutCurveCell>,
    pub coverage: std::collections::BTreeMap<String, Coverage>,
}

/// quiet vs moving from a complete taker-signed curve (−5 s and +1 s points).
pub fn curve_flow(curve: &[Option<f64>]) -> Option<CurveFlow> {
    let at = |o: i32| CURVE_OFFSETS_S.iter().position(|x| *x == o).and_then(|i| curve.get(i).copied().flatten());
    let (from, to) = (at(-5)?, at(1)?);
    Some(if (to - from).abs() < CURVE_QUIET_MOVE_BPS { CurveFlow::Quiet } else { CurveFlow::Moving })
}

/// Linear-interpolated percentile (p in [0, 1]), today's `percentile`.
pub fn percentile(values: &[f64], p: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut s = values.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    let i = (s.len() - 1) as f64 * p;
    let (lo, hi) = (i.floor() as usize, i.ceil() as usize);
    s[lo] + (s[hi] - s[lo]) * (i - lo as f64)
}

/// `YYYY-MM-DD` (UTC) of an epoch time in ms.
pub fn utc_day(ms: f64) -> String {
    let days = (ms / 86_400_000.0).floor() as i64;
    // Civil-from-days (Howard Hinnant), proleptic Gregorian.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fill_json_matches_todays_shape() {
        let f = Fill {
            id: "metric-0xab-3".into(),
            venue_id: "metric".into(),
            market: "MON/USDC".into(),
            side: Side::Buy,
            category: FillCategory::CexDex,
            usd: 12.5,
            base_amount: 400.0,
            exec_px: 0.03125,
            px_approx: false,
            tx_hash: "0xab".into(),
            to: "0x12…34".into(),
            router: None,
            pool: "MON/USDC".into(),
            block_number: 7,
            ts: 1_795_762_412_345.5,
            markouts_bps: vec![Some(1.5), None, None, None, None],
            time_source: None,
        };
        let v = serde_json::to_value(&f).unwrap();
        assert_eq!(v["venueId"], "metric");
        assert_eq!(v["category"], "CEX/DEX");
        assert_eq!(v["side"], "buy");
        assert_eq!(v["markoutsBps"], serde_json::json!([1.5, null, null, null, null]));
        assert!(v.get("pxApprox").is_none() && v.get("router").is_none() && v.get("timeSource").is_none());
        let back: Fill = serde_json::from_value(v).unwrap();
        assert_eq!(back, f);
        assert_eq!(FillCategory::parse("MEV"), Some(FillCategory::Mev));
        assert_eq!(FillCategory::Unknown.as_str(), "UNKNOWN");
    }

    #[test]
    fn fill_cursors_parse_and_order_as_today() {
        assert_eq!(fill_log_index("btr-0xab-12"), 12);
        assert_eq!(fill_log_index("sim-abc"), 0);
        let c = FillCursor::parse("1700000000000:129593598:btr-0xabc-12").unwrap();
        assert_eq!((c.ts, c.block_number, c.id.as_str()), (1_700_000_000_000.0, 129_593_598, "btr-0xabc-12"));
        // A proposal time keeps its fraction; an id may hold colons.
        let c = FillCursor::parse("1795762412345.5:7:a:b").unwrap();
        assert_eq!((c.ts, c.id.as_str()), (1_795_762_412_345.5, "a:b"));
        for bad in ["btr-0xabc-1", "1:x:id", "1:2:", ":2:id", "1.:2:id", "1:2:3\nx", "-1:2:id"] {
            assert_eq!(FillCursor::parse(bad), None, "{bad:?}");
        }
        // Same second: block, then log index (not the id's text), then id.
        let at = |ts: f64, b: u64, id: &str| FillCursor { ts, block_number: b, id: id.into() };
        let mut v = [
            at(50.0, 597, "poe-0x09-0"),
            at(50.0, 598, "btr-0x02-3"),
            at(51.0, 599, "btr-0x03-0"),
            at(50.0, 598, "btr-0x01-12"),
            at(50.0, 598, "poe-0x02-4"),
            at(49.0, 596, "poe-0x05-1"),
        ];
        v.sort_by(FillCursor::cmp_desc);
        let ids: Vec<_> = v.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["btr-0x03-0", "btr-0x01-12", "poe-0x02-4", "btr-0x02-3", "poe-0x09-0", "poe-0x05-1"]);
    }

    #[test]
    fn utc_days() {
        assert_eq!(utc_day(0.0), "1970-01-01");
        assert_eq!(utc_day(1_795_762_412_000.0), "2026-11-27");
        assert_eq!(utc_day(951_782_400_000.0), "2000-02-29");
        assert_eq!(utc_day(951_868_799_999.0), "2000-02-29");
        assert_eq!(utc_day(951_868_800_000.0), "2000-03-01");
    }
}
