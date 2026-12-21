//! The leaderboard (`computeLeaderboard`): TAKER-signed tallies per grouping ×
//! horizon, the top groups by volume with their markout percentiles and a
//! cumulative-PnL sparkline, the biggest single swaps and the 24 h outliers.
//! The MAKER view is a sign flip the client derives, so nothing is computed
//! twice.

use std::collections::{BTreeMap, HashMap};
use std::convert::Infallible;

use indexmap::IndexSet;
use mpamm_types::{
    Fill, FillCategory, LeaderboardGroupRow, LeaderboardResponse, TopSwaps, LEADERBOARD_GROUPINGS,
    LEADERBOARD_HORIZON_IDX,
};
use serde::{Deserialize, Serialize};

use crate::js;

/// The UI renders the top 12 groups by volume.
const TOP_GROUPS: usize = 12;
/// The largest TOP SWAPS pill (10/25/50).
const TOP_SWAPS: usize = 50;
/// The Markouts tab's outlier feed depth: 5 pages of 18.
const OUTLIERS: usize = 90;
/// Downsampled cumulative-PnL sparkline length.
const SPARK_POINTS: u64 = 80;

/// The light row the aggregation reads: a `Fill`'s columns it needs and no
/// more. The window is already pxApprox-excluded and ascending by (ts, id):
/// row order decides every tie.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LbRow {
    pub id: String,
    pub ts: f64,
    pub venue_id: String,
    pub market: String,
    pub category: FillCategory,
    pub pool: String,
    pub to: String,
    pub usd: f64,
    pub markouts_bps: Vec<Option<f64>>,
}

impl From<&Fill> for LbRow {
    fn from(f: &Fill) -> Self {
        LbRow {
            id: f.id.clone(),
            ts: f.ts,
            venue_id: f.venue_id.clone(),
            market: f.market.clone(),
            category: f.category,
            pool: f.pool.clone(),
            to: f.to.clone(),
            usd: f.usd,
            markouts_bps: f.markouts_bps.clone(),
        }
    }
}

impl<'a> From<&'a LbRow> for LbRowRef<'a> {
    fn from(r: &'a LbRow) -> Self {
        LbRowRef {
            id: &r.id,
            ts: r.ts,
            venue_id: &r.venue_id,
            market: &r.market,
            category: r.category,
            pool: &r.pool,
            to: &r.to,
            usd: r.usd,
            markouts_bps: &r.markouts_bps,
        }
    }
}

/// An `LbRow` borrowed: what [`LeaderboardBuilder`] reads of a row, from an
/// `LbRow` or straight from a database row being stepped.
#[derive(Debug, Clone, Copy)]
pub struct LbRowRef<'a> {
    pub id: &'a str,
    pub ts: f64,
    pub venue_id: &'a str,
    pub market: &'a str,
    pub category: FillCategory,
    pub pool: &'a str,
    pub to: &'a str,
    pub usd: f64,
    pub markouts_bps: &'a [Option<f64>],
}

const HZ: usize = LEADERBOARD_HORIZON_IDX.len();
const GROUPINGS: usize = LEADERBOARD_GROUPINGS.len();
/// A key not seen in a grouping × horizon (`Tallies::at`).
const UNSEEN: u32 = u32::MAX;
/// A key that is not a top group (`cell_at` in `try_finish`).
const NO_CELL: u8 = u8::MAX;

#[derive(Clone, Copy)]
enum Grouping {
    Protocol,
    Pool,
    To,
    Category,
}

impl Grouping {
    fn of(name: &str) -> Self {
        match name {
            "protocol" => Grouping::Protocol,
            "pool" => Grouping::Pool,
            "to" => Grouping::To,
            "category" => Grouping::Category,
            other => panic!("leaderboard grouping {other} has no key"),
        }
    }
}

/// A grouping's category key: the client's, `direct` for DIRECT and the
/// wire spelling for the rest.
fn category_key(c: FillCategory) -> &'static str {
    if c == FillCategory::Direct {
        "direct"
    } else {
        c.as_str()
    }
}

/// Strings numbered in first-seen order: a string seen before costs a
/// lookup, never an allocation.
#[derive(Default)]
struct Names(IndexSet<String>);

impl Names {
    fn id(&mut self, s: &str) -> u32 {
        let i = match self.0.get_index_of(s) {
            Some(i) => i,
            None => self.0.insert_full(s.to_string()).0,
        };
        u32::try_from(i).expect("fewer than 2^32 keys")
    }

    fn get(&self, id: u32) -> &str {
        &self.0[id as usize]
    }
}

#[derive(Default)]
struct Tally {
    vol: f64,
    swaps: u64,
    pnl: f64,
}

/// The tallies of one grouping × horizon.
#[derive(Default)]
struct Tallies {
    /// Each key's place in `list`, by key number.
    at: Vec<u32>,
    /// Keys in first-seen order (it breaks volume ties) with their scalars.
    list: Vec<(u32, Tally)>,
}

impl Tallies {
    fn add(&mut self, key: u32, usd: f64, pnl: f64) {
        let k = key as usize;
        if k >= self.at.len() {
            self.at.resize(k + 1, UNSEEN);
        }
        if self.at[k] == UNSEEN {
            self.at[k] = self.list.len() as u32;
            self.list.push((key, Tally::default()));
        }
        let t = &mut self.list[self.at[k] as usize].1;
        t.vol += usd;
        t.swaps += 1;
        t.pnl += pnl;
    }

    fn get(&self, key: u32) -> &Tally {
        &self.list[self.at[key as usize] as usize].1
    }
}

/// Whether every value seen was the same one (a JS `Set` of size 1).
#[derive(Clone, Copy)]
struct Uniq {
    first: u32,
    many: bool,
}

impl Uniq {
    fn new(v: u32) -> Self {
        Uniq { first: v, many: false }
    }

    fn add(&mut self, v: u32) {
        self.many |= self.first != v;
    }

    fn one(self) -> Option<u32> {
        (!self.many).then_some(self.first)
    }
}

/// Presentation metadata of a pool key: a contract that served several
/// venues or markets gets no single label rather than a first-seen one.
#[derive(Clone, Copy)]
struct PoolMeta {
    venue: Uniq,
    market: Uniq,
}

/// The best `cap` swaps so far by rank (higher first), ties to the earlier
/// row: a stable sort's first `cap`, kept as rows stream by. A new row is
/// later than every listed one, so it gets in only by ranking strictly
/// above the last, and a row it pushes out can never come back.
struct Top {
    cap: usize,
    list: Vec<(f64, Box<str>)>,
}

impl Top {
    fn new(cap: usize) -> Self {
        Top { cap, list: Vec::with_capacity(cap) }
    }

    fn offer(&mut self, rank: f64, id: &str) {
        if self.list.len() == self.cap {
            if rank <= self.list[self.cap - 1].0 {
                return;
            }
            self.list.pop();
        }
        let at = self.list.partition_point(|(r, _)| *r >= rank);
        self.list.insert(at, (rank, id.into()));
    }

    fn ids(&self) -> impl Iterator<Item = &str> {
        self.list.iter().map(|(_, id)| &**id)
    }
}

/// What the second pass reads of a row that has a markout at some horizon:
/// those markouts (`has`: which), its USD and its key numbers. 56 bytes, no
/// id: only the swap feeds need ids, and they keep their own.
#[derive(Clone, Copy)]
struct Kept {
    mk: [f64; HZ],
    usd: f64,
    venue: u32,
    pool: u32,
    to: u32,
    category: u8,
    has: u8,
}

impl Kept {
    fn key(&self, g: Grouping) -> u32 {
        match g {
            Grouping::Protocol => self.venue,
            Grouping::Pool => self.pool,
            Grouping::To => self.to,
            Grouping::Category => u32::from(self.category),
        }
    }
}

/// Percentile and sparkline inputs of one top group.
struct Cell {
    mks: Vec<f64>,
    stride: u64,
    cum: f64,
    cnt: u64,
    spark: Vec<f64>,
}

/// Linear-interpolated percentile over an already sorted slice (`pctOf`).
fn pct_of(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let i = (sorted.len() - 1) as f64 * p;
    let (lo, hi) = (i.floor() as usize, i.ceil() as usize);
    sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo as f64)
}

/// The leaderboard of one window, built from its rows as they stream by
/// ascending by (ts, id), pxApprox already left out: the first pass runs as
/// each row is pushed (tallies, pool labels, the swap feeds' candidates),
/// the second over a compact copy of the rows once the top groups are
/// known. A row allocates nothing but its place in that copy, unless it is
/// a key's first (its name is stored) or enters a feed (its id is).
pub struct LeaderboardBuilder {
    days: u32,
    now_ms: f64,
    day_since: f64,
    groupings: [Grouping; GROUPINGS],
    total: u64,
    venues: Names,
    markets: Names,
    pools: Names,
    tos: Names,
    categories: Vec<FillCategory>,
    /// Scalars per grouping × horizon.
    tallies: [[Tallies; HZ]; GROUPINGS],
    /// Per horizon, by pool number.
    pool_meta: [Vec<Option<PoolMeta>>; HZ],
    /// Strict winners by PnL, strict losers by −PnL, and the 24 h outliers
    /// by |T+0 PnL|.
    winners: [Top; HZ],
    losers: [Top; HZ],
    outliers: Top,
    kept: Vec<Kept>,
}

impl LeaderboardBuilder {
    pub fn new(days: u32, now_ms: f64) -> Self {
        LeaderboardBuilder {
            days,
            now_ms,
            day_since: now_ms - 86_400_000.0,
            groupings: LEADERBOARD_GROUPINGS.map(Grouping::of),
            total: 0,
            venues: Names::default(),
            markets: Names::default(),
            pools: Names::default(),
            tos: Names::default(),
            categories: Vec::new(),
            tallies: Default::default(),
            pool_meta: Default::default(),
            winners: std::array::from_fn(|_| Top::new(TOP_SWAPS)),
            losers: std::array::from_fn(|_| Top::new(TOP_SWAPS)),
            outliers: Top::new(OUTLIERS),
            kept: Vec::new(),
        }
    }

    /// The window's next row, after every row before it in (ts, id) order.
    pub fn push(&mut self, r: LbRowRef<'_>) {
        self.total += 1;
        let mut k = Kept { mk: [0.0; HZ], usd: r.usd, venue: 0, pool: 0, to: 0, category: 0, has: 0 };
        for (h, &hi) in LEADERBOARD_HORIZON_IDX.iter().enumerate() {
            // No realized markout at this horizon: the fill isn't in it, never a 0.
            if let Some(mk) = r.markouts_bps.get(hi).copied().flatten() {
                k.mk[h] = mk;
                k.has |= 1 << h;
            }
        }
        if k.has == 0 {
            return;
        }
        k.venue = self.venues.id(r.venue_id);
        k.pool = self.pools.id(r.pool);
        k.to = self.tos.id(r.to);
        k.category = match self.categories.iter().position(|c| *c == r.category) {
            Some(i) => i as u8,
            None => {
                self.categories.push(r.category);
                (self.categories.len() - 1) as u8
            }
        };
        let market = self.markets.id(r.market);
        for (h, &hi) in LEADERBOARD_HORIZON_IDX.iter().enumerate() {
            if k.has & (1 << h) == 0 {
                continue;
            }
            let pnl = (k.mk[h] / 1e4) * r.usd;
            // Strict: a PnL of 0 is neither.
            if pnl > 0.0 {
                self.winners[h].offer(pnl, r.id);
            } else if pnl < 0.0 {
                self.losers[h].offer(-pnl, r.id);
            }
            if hi == 0 && r.ts >= self.day_since {
                self.outliers.offer(pnl.abs(), r.id);
            }
            let metas = &mut self.pool_meta[h];
            let p = k.pool as usize;
            if p >= metas.len() {
                metas.resize(p + 1, None);
            }
            match &mut metas[p] {
                Some(m) => {
                    m.venue.add(k.venue);
                    m.market.add(market);
                }
                none => *none = Some(PoolMeta { venue: Uniq::new(k.venue), market: Uniq::new(market) }),
            }
            for (g, &grouping) in self.groupings.iter().enumerate() {
                self.tallies[g][h].add(k.key(grouping), r.usd, pnl);
            }
        }
        self.kept.push(k);
    }

    fn key_name(&self, g: Grouping, key: u32) -> &str {
        match g {
            Grouping::Protocol => self.venues.get(key),
            Grouping::Pool => self.pools.get(key),
            Grouping::To => self.tos.get(key),
            Grouping::Category => category_key(self.categories[key as usize]),
        }
    }

    fn key_count(&self, g: Grouping) -> usize {
        match g {
            Grouping::Protocol => self.venues.0.len(),
            Grouping::Pool => self.pools.0.len(),
            Grouping::To => self.tos.0.len(),
            Grouping::Category => self.categories.len(),
        }
    }

    /// The leaderboard. `full_fills` resolves the selected swaps' ids to full
    /// rows (once, with every id the feeds need); an id it doesn't return is
    /// left out of the feeds.
    pub fn finish(self, full_fills: impl FnOnce(&[String]) -> Vec<Fill>) -> LeaderboardResponse {
        match self.try_finish(|ids| Ok::<_, Infallible>(full_fills(ids))) {
            Ok(lb) => lb,
            Err(e) => match e {},
        }
    }

    /// [`finish`](Self::finish) with a lookup that can fail.
    pub fn try_finish<E>(
        self,
        full_fills: impl FnOnce(&[String]) -> Result<Vec<Fill>, E>,
    ) -> Result<LeaderboardResponse, E> {
        // The top groups by volume per (grouping, horizon), ties in
        // first-seen order.
        let top_lists: [[Vec<u32>; HZ]; GROUPINGS] = self.tallies.each_ref().map(|by_hz| {
            by_hz.each_ref().map(|t| {
                let mut ranked: Vec<(u32, f64)> = t.list.iter().map(|(k, t)| (*k, t.vol)).collect();
                ranked.sort_by(|a, b| js::cmp(b.1 - a.1));
                ranked.into_iter().take(TOP_GROUPS).map(|(k, _)| k).collect()
            })
        });

        // Percentile and sparkline inputs for the top groups only.
        let mut cell_at: Vec<Vec<Vec<u8>>> = Vec::with_capacity(GROUPINGS);
        let mut cells: Vec<Vec<Vec<Cell>>> = Vec::with_capacity(GROUPINGS);
        for (g, by_hz) in top_lists.iter().enumerate() {
            let n = self.key_count(self.groupings[g]);
            cell_at.push(
                by_hz
                    .iter()
                    .map(|keys| {
                        let mut at = vec![NO_CELL; n];
                        for (i, k) in keys.iter().enumerate() {
                            at[*k as usize] = i as u8;
                        }
                        at
                    })
                    .collect(),
            );
            cells.push(
                by_hz
                    .iter()
                    .enumerate()
                    .map(|(h, keys)| {
                        keys.iter()
                            .map(|k| {
                                let swaps = self.tallies[g][h].get(*k).swaps;
                                Cell {
                                    mks: Vec::with_capacity(swaps as usize),
                                    stride: swaps.div_ceil(SPARK_POINTS).max(1),
                                    cum: 0.0,
                                    cnt: 0,
                                    spark: Vec::new(),
                                }
                            })
                            .collect()
                    })
                    .collect(),
            );
        }
        for k in &self.kept {
            for h in 0..HZ {
                if k.has & (1 << h) == 0 {
                    continue;
                }
                let mk = k.mk[h];
                let pnl = (mk / 1e4) * k.usd;
                for (g, &grouping) in self.groupings.iter().enumerate() {
                    let i = cell_at[g][h][k.key(grouping) as usize];
                    if i == NO_CELL {
                        continue;
                    }
                    let c = &mut cells[g][h][i as usize];
                    c.mks.push(mk);
                    c.cum += pnl;
                    c.cnt += 1;
                    // The downsampled cumulative PnL.
                    if c.cnt.is_multiple_of(c.stride) {
                        c.spark.push(c.cum);
                    }
                }
            }
        }

        let mut groups = BTreeMap::new();
        for (g, (name, by_hz)) in LEADERBOARD_GROUPINGS.iter().zip(cells).enumerate() {
            let grouping = self.groupings[g];
            let mut tables = BTreeMap::new();
            for (h, (hi, hz_cells)) in LEADERBOARD_HORIZON_IDX.iter().zip(by_hz).enumerate() {
                let table = top_lists[g][h]
                    .iter()
                    .zip(hz_cells)
                    .map(|(&key, mut c)| {
                        let t = self.tallies[g][h].get(key);
                        // The sparkline always ends at the total.
                        if c.cnt > 0 && !c.cnt.is_multiple_of(c.stride) {
                            c.spark.push(c.cum);
                        }
                        // Float64Array's sort: numeric, −0 before +0.
                        c.mks.sort_by(f64::total_cmp);
                        let pm = match grouping {
                            Grouping::Pool => self.pool_meta[h][key as usize],
                            _ => None,
                        };
                        LeaderboardGroupRow {
                            key: self.key_name(grouping, key).to_string(),
                            venue_id: pm.and_then(|pm| pm.venue.one()).map(|v| self.venues.get(v).to_string()),
                            market: pm.and_then(|pm| pm.market.one()).map(|m| self.markets.get(m).to_string()),
                            vol: t.vol,
                            swaps: t.swaps,
                            p5: pct_of(&c.mks, 0.05),
                            p25: pct_of(&c.mks, 0.25),
                            p50: pct_of(&c.mks, 0.5),
                            p75: pct_of(&c.mks, 0.75),
                            p95: pct_of(&c.mks, 0.95),
                            pnl: t.pnl,
                            spark: c.spark,
                        }
                    })
                    .collect::<Vec<_>>();
                tables.insert(hi.to_string(), table);
            }
            groups.insert(name.to_string(), tables);
        }

        // Top swaps per horizon (strict winners descending, losers ascending)
        // and the 24 h outlier feed (|T+0 PnL| descending), ties in row order.
        let mut want: IndexSet<&str> = IndexSet::new();
        for top in self.winners.iter().chain(&self.losers).chain(std::iter::once(&self.outliers)) {
            want.extend(top.ids());
        }
        let want: Vec<String> = want.into_iter().map(str::to_string).collect();
        let by_id: HashMap<String, Fill> = full_fills(&want)?.into_iter().map(|f| (f.id.clone(), f)).collect();
        let resolve = |top: &Top| -> Vec<Fill> { top.ids().filter_map(|id| by_id.get(id).cloned()).collect() };

        let top_swaps = LEADERBOARD_HORIZON_IDX
            .iter()
            .enumerate()
            .map(|(h, hi)| {
                (hi.to_string(), TopSwaps { winners: resolve(&self.winners[h]), losers: resolve(&self.losers[h]) })
            })
            .collect();

        Ok(LeaderboardResponse {
            days: self.days,
            generated_at: self.now_ms,
            total_fills: self.total,
            groups,
            top_swaps,
            outliers: resolve(&self.outliers),
        })
    }
}

/// Aggregate one window of rows ascending by (ts, id), pxApprox already
/// left out. `full_fills` resolves the selected swaps' ids to full rows
/// (once, with every id the feeds need); an id it doesn't return is left out
/// of the feeds.
pub fn compute_leaderboard(
    rows: &[LbRow],
    days: u32,
    now_ms: f64,
    full_fills: impl FnOnce(&[String]) -> Vec<Fill>,
) -> LeaderboardResponse {
    let mut b = LeaderboardBuilder::new(days, now_ms);
    for r in rows {
        b.push(r.into());
    }
    b.finish(full_fills)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, ts: f64, to: &str, usd: f64, mk: Option<f64>) -> LbRow {
        LbRow {
            id: id.into(),
            ts,
            venue_id: "v".into(),
            market: "MON/USDC".into(),
            category: FillCategory::Direct,
            pool: "p".into(),
            to: to.into(),
            usd,
            markouts_bps: vec![mk, None, mk, mk, mk],
        }
    }

    #[test]
    fn ties_keep_first_seen_order_and_spark_ends_at_the_total() {
        let rows: Vec<LbRow> =
            (0..13).map(|i| row(&format!("f{i:02}"), i as f64, &format!("t{i:02}"), 10.0, Some(1.0))).collect();
        let lb = compute_leaderboard(&rows, 1, 100.0, |_| Vec::new());
        let to = &lb.groups["to"]["0"];
        assert_eq!(to.len(), 12);
        assert!(to.iter().enumerate().all(|(i, r)| r.key == format!("t{i:02}")));
        let cat = &lb.groups["category"]["0"][0];
        assert_eq!((cat.key.as_str(), cat.swaps), ("direct", 13));
        assert_eq!(cat.spark.len(), 13);
        assert_eq!(*cat.spark.last().unwrap(), cat.pnl);
        let pool = &lb.groups["pool"]["0"][0];
        assert_eq!((pool.venue_id.as_deref(), pool.market.as_deref()), (Some("v"), Some("MON/USDC")));
        assert!(lb.groups["protocol"]["0"][0].venue_id.is_none());
    }

    #[test]
    fn missing_markouts_stay_out_and_zero_pnl_is_neither_winner_nor_loser() {
        let rows = vec![row("a", 0.0, "x", 10.0, None), row("b", 1.0, "x", 10.0, Some(0.0))];
        let lb = compute_leaderboard(&rows, 1, 100.0, |ids| {
            assert_eq!(ids, ["b"]);
            Vec::new()
        });
        assert_eq!(lb.total_fills, 2);
        assert_eq!(lb.groups["to"]["0"][0].swaps, 1);
        assert!(lb.groups["to"]["2"][0].swaps == 1 && lb.top_swaps["0"].winners.is_empty());
    }
}
