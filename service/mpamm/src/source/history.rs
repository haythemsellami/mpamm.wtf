//! The Execution tab's windows: the last minute of quote frames, replayed to
//! a page that opens the tab; five minutes of executable spreads, summarized
//! per venue for the rolling statistics; and the newest blocks' mids, for
//! each venue's LAG behind its market's reference (`lag`), served with those
//! statistics. Only numeric spreads live the five minutes; whole frames age
//! out with the chart, and mids once no LAG window can reach them.
//!
//! A frame at a height already recorded, or with a higher revision, replaces
//! everything from its height on (a new proposal at that height, or a
//! rollback to an ancestor): the chart never shows two answers for a block.
//! The venues' background answers for a block join its recorded frame
//! (`merge`), so the selections nobody watches have history too.

use std::collections::{HashMap, HashSet, VecDeque};

use mpamm_registry::Registry;
use mpamm_types::{CompactQuoteFrame, CompactQuoteHistory, QuoteRow, QuoteSnapshot, QuoteStatsResponse, QuoteStatsRow};

use super::lag;

pub const QUOTE_CHART_WINDOW_MS: f64 = 60_000.0;
pub const QUOTE_STATS_WINDOW_MS: f64 = 300_000.0;
const SPREAD_RETENTION_MS: f64 = 360_000.0;
const STATS_CACHE_MS: f64 = 1_000.0;

/// (column, value) pairs: a frame's spreads or mids.
type Columns = Vec<(u32, f64)>;

struct SpreadFrame {
    block: u64,
    ts: f64,
    /// (venue, market, size) index → spread bps.
    values: Vec<(u32, f64)>,
}

/// One block's mids for LAG, by the same columns: the reference's under
/// its own, and each venue's two-sided mid.
struct MidFrame {
    block: u64,
    /// Emission time: what `now` filters on.
    ts: f64,
    /// Proposal time: block spacing without quoting or emission jitter.
    lag_ts: f64,
    /// Sorted by column.
    mids: Vec<(u32, f64)>,
}

pub struct ExecutionHistory {
    registry: &'static Registry,
    quotes: VecDeque<QuoteSnapshot>,
    spreads: VecDeque<SpreadFrame>,
    mids: VecDeque<MidFrame>,
    /// (market, size bits) → venue → column.
    columns: HashMap<(String, u64), Vec<(String, u32)>>,
    column_count: u32,
    cache: HashMap<(String, u64), QuoteStatsResponse>,
    revision: u64,
}

fn frame_ts(q: &QuoteSnapshot) -> f64 {
    q.frame.as_ref().map_or(q.ts, |f| f.emitted_at)
}

impl ExecutionHistory {
    pub fn new(registry: &'static Registry) -> Self {
        Self {
            registry,
            quotes: VecDeque::new(),
            spreads: VecDeque::new(),
            mids: VecDeque::new(),
            columns: HashMap::new(),
            column_count: 0,
            cache: HashMap::new(),
            revision: 0,
        }
    }

    #[cfg(test)]
    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn record(&mut self, quote: &QuoteSnapshot, now: f64) {
        let ts = frame_ts(quote);
        let revision = quote.revision.unwrap_or(0);
        if !ts.is_finite() || revision < self.revision {
            return;
        }
        if let Some(last) = self.spreads.back() {
            if quote.block < last.block && revision == self.revision {
                return;
            }
            if quote.block == last.block || revision > self.revision {
                self.invalidate(quote.block, revision);
            }
        }
        self.revision = revision;
        let (values, mut mids) = self.columns_of(&quote.rows);
        mids.sort_unstable_by_key(|&(c, _)| c);
        self.quotes.push_back(quote.clone());
        self.spreads.push_back(SpreadFrame { block: quote.block, ts, values });
        let lag_ts = quote.proposal_ts.unwrap_or(ts);
        self.mids.push_back(MidFrame { block: quote.block, ts, lag_ts, mids });
        self.prune(now);
    }

    /// A venue's background rows for a block: they join the frame recorded
    /// at that height while it stands (the same hash), with their spreads
    /// and LAG mids; a row the frame already has for the venue, market and
    /// size is kept. Rows for any other block (an abandoned fork, or one
    /// not recorded) are dropped. Never through `record`, which would read
    /// a second frame at a height as a new proposal.
    pub fn merge(&mut self, block: u64, hash: &str, rows: &[QuoteRow]) {
        let Some(i) = self.quotes.iter().rposition(|q| q.block == block && q.block_hash.as_deref() == Some(hash))
        else {
            return;
        };
        let venues: HashSet<&str> = rows.iter().map(|r| r.venue_id.as_str()).collect();
        let have: HashSet<(&str, &str, u64)> = self.quotes[i]
            .rows
            .iter()
            .filter(|r| venues.contains(r.venue_id.as_str()))
            .map(|r| (r.venue_id.as_str(), r.market.as_str(), r.size_usd.to_bits()))
            .collect();
        let new: Vec<QuoteRow> = rows
            .iter()
            .filter(|r| !have.contains(&(r.venue_id.as_str(), r.market.as_str(), r.size_usd.to_bits())))
            .cloned()
            .collect();
        if new.is_empty() {
            return;
        }
        let (values, mids) = self.columns_of(&new);
        if let Some(f) = self.spreads.iter_mut().rev().find(|f| f.block == block) {
            f.values.extend(values);
        }
        if let Some(f) = self.mids.iter_mut().rev().find(|f| f.block == block) {
            f.mids.extend(mids);
            f.mids.sort_unstable_by_key(|&(c, _)| c);
        }
        self.quotes[i].rows.extend(new);
    }

    /// The spread and LAG mid of each row that has one, by its column (one
    /// per market, size and venue).
    fn columns_of(&mut self, rows: &[QuoteRow]) -> (Columns, Columns) {
        let (mut values, mut mids) = (Vec::new(), Vec::new());
        for row in rows {
            let Some(pair) = self.registry.pair_of(&row.market) else { continue };
            if !self.registry.sizes_usd.contains(&row.size_usd) {
                continue;
            }
            let usable = row.filled_full
                && row.one_sided != Some(true)
                && row.bid_px > 0.0
                && row.ask_px > 0.0
                && row.bid_px.is_finite()
                && row.ask_px.is_finite()
                && row.spread_bps.is_finite();
            // The market's exchange row carries the mid every row's bps are
            // quoted against, usable for spreads or not: LAG's reference.
            let mid = if self.registry.ref_cex_of(pair).is_some_and(|c| c.id() == row.venue_id) {
                row.reference_mid()
            } else {
                usable.then_some(0.5 * (row.bid_px + row.ask_px))
            };
            if !usable && mid.is_none() {
                continue;
            }
            let cols = self.columns.entry((row.market.clone(), row.size_usd.to_bits())).or_default();
            let col = match cols.iter().find(|(v, _)| *v == row.venue_id) {
                Some((_, c)) => *c,
                None => {
                    let c = self.column_count;
                    self.column_count += 1;
                    cols.push((row.venue_id.clone(), c));
                    c
                }
            };
            if usable {
                values.push((col, row.spread_bps));
            }
            if let Some(m) = mid {
                mids.push((col, m));
            }
        }
        (values, mids)
    }

    /// The last minute's frames, each holding only this selection's rows.
    /// Copied field by field: a frame holds every selection's rows (the
    /// exchanges' for every market, the background's), hundreds of them.
    pub fn history(&mut self, market: &str, size: f64, now: f64) -> Vec<QuoteSnapshot> {
        self.prune(now);
        self.quotes
            .iter()
            .filter(|q| frame_ts(q) <= now)
            .map(|q| QuoteSnapshot {
                block_hash: q.block_hash.clone(),
                revision: q.revision,
                proposal_ts: q.proposal_ts,
                block: q.block,
                mon_usd: q.mon_usd,
                ts: q.ts,
                rows: q.rows.iter().filter(|r| r.market == market && r.size_usd == size).cloned().collect(),
                frame: q.frame.clone(),
            })
            .collect()
    }

    /// `history` as the chart reads it, read from the frames in place.
    pub fn compact_history(&mut self, market: &str, size: f64, now: f64) -> CompactQuoteHistory {
        self.prune(now);
        let frames = self
            .quotes
            .iter()
            .filter(|q| frame_ts(q) <= now)
            .map(|q| {
                let rows = q.rows.iter().filter(|r| r.market == market && r.size_usd == size);
                CompactQuoteFrame::from_rows(q.block, frame_ts(q), q.revision, rows)
            })
            .collect();
        CompactQuoteHistory { frames }
    }

    /// Each venue's spread distribution over the last five minutes: the
    /// shared interpolated percentiles, population standard deviation; and
    /// its LAG behind the market's reference, which has none itself.
    pub fn stats(&mut self, market: &str, size: f64, now: f64) -> QuoteStatsResponse {
        self.prune(now);
        let key = (market.to_string(), size.to_bits());
        if let Some(c) = self.cache.get(&key) {
            if c.as_of <= now && (now / STATS_CACHE_MS).floor() == (c.as_of / STATS_CACHE_MS).floor() {
                return c.clone();
            }
        }
        let columns = self.columns.get(&key);
        // A stable cross has no exchange row: no venue has a LAG.
        let reference = self
            .registry
            .pair_of(market)
            .and_then(|p| self.registry.ref_cex_of(p))
            .and_then(|cex| columns.into_iter().flatten().find(|(v, _)| v == cex.id()).map(|(_, c)| *c));
        let mut rows = Vec::new();
        for (venue, col) in columns.into_iter().flatten() {
            let mut values: Vec<f64> = self
                .spreads
                .iter()
                .filter(|f| f.ts > now - QUOTE_STATS_WINDOW_MS && f.ts <= now)
                .flat_map(|f| f.values.iter().filter(|(c, _)| c == col).map(|(_, v)| *v))
                .collect();
            let n = values.len();
            if n == 0 {
                continue;
            }
            values.sort_by(f64::total_cmp);
            let pct = |p: f64| {
                let i = (n - 1) as f64 * p;
                let (lo, hi) = (i.floor() as usize, i.ceil() as usize);
                values[lo] + (values[hi] - values[lo]) * (i - lo as f64)
            };
            let avg = values.iter().sum::<f64>() / n as f64;
            let sd = (values.iter().map(|v| (v - avg).powi(2)).sum::<f64>() / n as f64).sqrt();
            rows.push(QuoteStatsRow {
                venue_id: venue.clone(),
                p5: pct(0.05),
                p25: pct(0.25),
                p50: pct(0.5),
                p75: pct(0.75),
                p95: pct(0.95),
                avg,
                sd,
                n: n as u64,
                lag_ms: reference.filter(|r| r != col).and_then(|r| self.lag_ms(r, *col, now)),
            });
        }
        let out = QuoteStatsResponse {
            market: market.to_string(),
            size_usd: size,
            as_of: now,
            window_ms: QUOTE_STATS_WINDOW_MS,
            revision: self.revision,
            rows,
        };
        // A selection never collected can't grow the cache through REST.
        if columns.is_some() {
            self.cache.insert(key, out.clone());
        }
        out
    }

    /// A venue's LAG behind the reference's column, from the newest blocks
    /// up to `now`.
    fn lag_ms(&self, reference: u32, venue: u32, now: f64) -> Option<f64> {
        let mid = |f: &MidFrame, col: u32| f.mids.binary_search_by_key(&col, |&(c, _)| c).ok().map(|i| f.mids[i].1);
        let samples: Vec<lag::Sample> = self
            .mids
            .iter()
            .filter(|f| f.ts <= now)
            .map(|f| lag::Sample { block: f.block, ts: f.lag_ts, reference: mid(f, reference), venue: mid(f, venue) })
            .collect();
        lag::lag_ms(&samples)
    }

    /// Drops every frame from `from_block` on.
    pub fn invalidate(&mut self, from_block: u64, revision: u64) {
        self.quotes.retain(|q| q.block < from_block);
        self.spreads.retain(|f| f.block < from_block);
        self.mids.retain(|f| f.block < from_block);
        self.revision = revision;
        self.cache.clear();
    }

    pub fn prune(&mut self, now: f64) {
        while self.quotes.front().is_some_and(|q| frame_ts(q) <= now - QUOTE_CHART_WINDOW_MS) {
            self.quotes.pop_front();
        }
        while self.spreads.front().is_some_and(|f| f.ts <= now - SPREAD_RETENTION_MS) {
            self.spreads.pop_front();
        }
        // A LAG window reaches back W blocks from the newest one.
        if let Some(newest) = self.mids.back().map(|f| f.block) {
            while self.mids.front().is_some_and(|f| f.block + (lag::W as u64) < newest) {
                self.mids.pop_front();
            }
        }
        self.cache.retain(|_, c| now - c.as_of < STATS_CACHE_MS);
        if self.spreads.is_empty() {
            self.columns.clear();
            self.column_count = 0;
            self.cache.clear();
            // Their columns are gone, and will be handed out again.
            self.mids.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use mpamm_types::QuoteRow;

    use super::*;

    fn row(venue: &str, market: &str, size: f64, spread: f64) -> QuoteRow {
        QuoteRow {
            venue_id: venue.into(),
            market: market.into(),
            size_usd: size,
            bid_bps: -spread / 2.0,
            ask_bps: spread / 2.0,
            bid_px: 1.0,
            ask_px: 1.0001,
            spread_bps: spread,
            filled_full: true,
            one_sided: None,
            fee_bps: 0.0,
            cex_ask_bps: None,
            cex_bid_bps: None,
            ts: 0.0,
        }
    }

    fn frame(block: u64, ts: f64, revision: u64, rows: Vec<QuoteRow>) -> QuoteSnapshot {
        QuoteSnapshot {
            block_hash: None,
            revision: Some(revision),
            proposal_ts: None,
            block,
            mon_usd: 0.02,
            ts,
            rows,
            frame: None,
        }
    }

    /// An exchange's row, its bps quoted against `mid`.
    fn exchange(market: &str, mid: f64) -> QuoteRow {
        let (bid_px, ask_px) = (mid * (1.0 - 1.5e-4), mid * (1.0 + 1.5e-4));
        QuoteRow { bid_bps: -1.5, ask_bps: 1.5, bid_px, ask_px, ..row("binance", market, 1000.0, 3.0) }
    }

    /// A venue's two-sided row around `mid`.
    fn quoting(venue: &str, market: &str, mid: f64) -> QuoteRow {
        QuoteRow { bid_px: mid * (1.0 - 2e-4), ask_px: mid * (1.0 + 2e-4), ..row(venue, market, 1000.0, 4.0) }
    }

    fn poe_lag(h: &mut ExecutionHistory, market: &str, now: f64) -> Option<f64> {
        h.stats(market, 1000.0, now).rows.iter().find(|r| r.venue_id == "poe").expect("poe's statistics").lag_ms
    }

    #[test]
    fn the_chart_keeps_a_minute_and_filters_the_selection() {
        let mut h = ExecutionHistory::new(Registry::get());
        let t0 = 1_000_000.0;
        for i in 0..200u64 {
            let rows = vec![row("poe", "MON/USDC", 1000.0, 5.0), row("poe", "MON/USDC", 100.0, 4.0)];
            h.record(&frame(100 + i, t0 + i as f64 * 400.0, 0, rows), t0 + i as f64 * 400.0);
        }
        let now = t0 + 199.0 * 400.0;
        let got = h.history("MON/USDC", 1000.0, now);
        assert_eq!(got.len(), 150, "60 s of 400 ms frames");
        assert!(got.iter().all(|q| q.rows.len() == 1 && q.rows[0].size_usd == 1000.0));
        assert!(h.history("MON/USDC", 1000.0, now - 1_000.0).iter().all(|q| q.ts <= now - 1_000.0), "no future frames");
        assert_eq!(h.mids.len(), lag::W + 1, "mids only for the blocks a LAG window reaches");
    }

    #[test]
    fn stats_carry_each_venues_lag_behind_the_reference() {
        use super::super::lag::tests::{shifted, walk};
        let mut h = ExecutionHistory::new(Registry::get());
        let t0 = 2_000_000.0;
        let mon = walk(1, 200);
        let poe = shifted(&mon, 3, 2);
        let mut now = t0;
        for i in 0..mon.len() {
            // The exchange's walk fills every other block: its mid is the
            // reference all the same. A stable cross has no exchange row, so a
            // row named after one there is not its reference.
            let partial = QuoteRow { filled_full: i % 2 == 0, ..exchange("MON/USDC", mon[i]) };
            let rows = vec![
                quoting("poe", "MON/USDC", poe[i]),
                partial,
                quoting("poe", "USDC/AUSD", poe[i]),
                exchange("USDC/AUSD", mon[i]),
            ];
            // Proposals 400 ms apart, frames emitted three at a time: block
            // time comes from the proposals.
            now = t0 + (i / 3 + 1) as f64 * 1_200.0 + (i % 3) as f64 * 10.0;
            let q = QuoteSnapshot { proposal_ts: Some(t0 + i as f64 * 400.0), ..frame(100 + i as u64, now, 0, rows) };
            h.record(&q, now);
        }
        let got = poe_lag(&mut h, "MON/USDC", now).expect("poe trails the reference");
        assert!((got - 1_200.0).abs() <= 200.0, "3 blocks late: {got}");
        let st = h.stats("MON/USDC", 1000.0, now);
        let binance = st.rows.iter().find(|r| r.venue_id == "binance").expect("the reference has statistics");
        assert_eq!((binance.n, binance.lag_ms), (101, None), "the walks that filled, and never a LAG");
        assert_eq!(poe_lag(&mut h, "USDC/AUSD", now), None);
    }

    #[test]
    fn a_replacement_or_rollback_drops_its_blocks_from_the_lag_window() {
        use super::super::lag::tests::{shifted, walk};
        let mut h = ExecutionHistory::new(Registry::get());
        let (mon, t0) = (walk(2, 200), 3_000_000.0);
        let poe = shifted(&mon, 3, 3);
        // Block 100 + i: poe's mid scaled by `scale`.
        let rows =
            |i: usize, scale: f64| vec![quoting("poe", "MON/USDC", scale * poe[i]), exchange("MON/USDC", mon[i])];
        let at = |i: usize| t0 + i as f64 * 400.0;
        for i in 0..120 {
            h.record(&frame(100 + i as u64, at(i), 0, rows(i, 1.0)), at(i));
        }
        assert!(poe_lag(&mut h, "MON/USDC", at(119)).is_some());
        // A second proposal at 219: one frame per height, with its own mids.
        h.record(&frame(219, at(119) + 50.0, 0, rows(119, 2.0)), at(119) + 50.0);
        assert!(h.mids.iter().map(|f| f.block).eq(100..220));
        assert!(h.mids.back().unwrap().mids.iter().any(|&(_, m)| (m / (2.0 * poe[119]) - 1.0).abs() < 1e-12));
        // A rollback to 140 under a new revision: the blocks from it go, and
        // the new 140, proposed now, starts the window again.
        h.record(&frame(140, at(120), 1, rows(40, 1.0)), at(120));
        assert!(h.mids.iter().map(|f| f.block).eq(100..141));
        assert_eq!(poe_lag(&mut h, "MON/USDC", at(120)), None);
        // The new branch's blocks read again once there are enough.
        for i in 41..110 {
            h.record(&frame(100 + i as u64, at(i + 80), 1, rows(i, 1.0)), at(i + 80));
        }
        assert!(poe_lag(&mut h, "MON/USDC", at(189)).is_some());
    }

    #[test]
    fn stats_use_interpolated_percentiles_and_skip_unusable_rows() {
        let mut h = ExecutionHistory::new(Registry::get());
        let t0 = 5_000_000.0;
        for (i, s) in [1.0, 2.0, 3.0, 4.0, 5.0].into_iter().enumerate() {
            let mut one_sided = row("hanji", "MON/USDC", 1000.0, 99.0);
            one_sided.one_sided = Some(true);
            let mut partial = row("hanji", "MON/USDC", 1000.0, 99.0);
            partial.filled_full = false;
            let rows =
                vec![row("poe", "MON/USDC", 1000.0, s), one_sided, partial, row("poe", "NOT/A_PAIR", 1000.0, 1.0)];
            h.record(&frame(10 + i as u64, t0 + i as f64 * 1000.0, 0, rows), t0 + i as f64 * 1000.0);
        }
        let now = t0 + 4_000.0;
        let st = h.stats("MON/USDC", 1000.0, now);
        assert_eq!(st.rows.len(), 1, "one-sided and partial rows are not spreads");
        let r = &st.rows[0];
        assert_eq!((r.venue_id.as_str(), r.n), ("poe", 5));
        for (got, want) in [(r.p5, 1.2), (r.p25, 2.0), (r.p50, 3.0), (r.p75, 4.0), (r.p95, 4.8)] {
            assert!((got - want).abs() < 1e-12, "{got} vs {want}");
        }
        assert_eq!(r.avg, 3.0);
        assert!((r.sd - 2f64.sqrt()).abs() < 1e-12, "population sd");
        assert_eq!(st.window_ms, QUOTE_STATS_WINDOW_MS);
        assert!(h.stats("BTC/USDC", 1000.0, now).rows.is_empty());
        assert!(!h.cache.contains_key(&("BTC/USDC".to_string(), 1000f64.to_bits())), "never cached");
    }

    #[test]
    fn a_replacement_or_rollback_drops_the_frames_from_its_height() {
        let mut h = ExecutionHistory::new(Registry::get());
        let t0 = 9_000_000.0;
        for i in 0..5u64 {
            h.record(&frame(100 + i, t0 + i as f64 * 400.0, 0, vec![row("poe", "MON/USDC", 1000.0, 1.0)]), t0 + 2000.0);
        }
        // A second proposal at 104: same revision, same height.
        h.record(&frame(104, t0 + 2_000.0, 0, vec![row("poe", "MON/USDC", 1000.0, 9.0)]), t0 + 2000.0);
        let blocks: Vec<u64> = h.history("MON/USDC", 1000.0, t0 + 2000.0).iter().map(|q| q.block).collect();
        assert_eq!(blocks, [100, 101, 102, 103, 104]);
        // A rollback to 102 under a new revision.
        h.record(&frame(102, t0 + 2_100.0, 1, vec![row("poe", "MON/USDC", 1000.0, 7.0)]), t0 + 2100.0);
        let blocks: Vec<u64> = h.history("MON/USDC", 1000.0, t0 + 2100.0).iter().map(|q| q.block).collect();
        assert_eq!(blocks, [100, 101, 102]);
        assert_eq!(h.revision(), 1);
        // A stale frame of the old revision, or a lower height, is ignored.
        h.record(&frame(105, t0 + 2_200.0, 0, vec![]), t0 + 2200.0);
        h.record(&frame(90, t0 + 2_200.0, 1, vec![]), t0 + 2200.0);
        assert_eq!(h.history("MON/USDC", 1000.0, t0 + 2200.0).len(), 3);
        assert_eq!(h.stats("MON/USDC", 1000.0, t0 + 2200.0).rows[0].p50, 1.0);
    }

    /// Background rows join their block's frame, spreads included, while
    /// its proposal stands: another fork's, or one for a block no frame
    /// holds, join nothing, and a new proposal at the height drops what had
    /// joined the old one.
    #[test]
    fn background_rows_join_their_blocks_frame_while_it_stands() {
        let mut h = ExecutionHistory::new(Registry::get());
        let t0 = 7_000_000.0;
        let hashed = |block: u64, hash: &str, revision: u64, rows: Vec<QuoteRow>| QuoteSnapshot {
            block_hash: Some(hash.into()),
            ..frame(block, t0 + block as f64, revision, rows)
        };
        h.record(&hashed(100, "0xa", 0, vec![row("poe", "MON/USDC", 1000.0, 2.0)]), t0 + 100.0);
        // An unwatched selection, and the frame's own leg again.
        h.merge(100, "0xa", &[row("poe", "BTC/USDC", 100.0, 6.0), row("poe", "MON/USDC", 1000.0, 9.0)]);
        let now = t0 + 200.0;
        let btc: Vec<(u64, usize)> =
            h.history("BTC/USDC", 100.0, now).iter().map(|q| (q.block, q.rows.len())).collect();
        assert_eq!(btc, [(100, 1)]);
        assert_eq!(h.stats("BTC/USDC", 100.0, now).rows[0].p50, 6.0, "its spread counts");
        let mon = &h.stats("MON/USDC", 1000.0, now).rows[0];
        assert_eq!((mon.n, mon.p50), (1, 2.0), "the frame's row is kept");
        h.merge(100, "0xb", &[row("poe", "ETH/USDC", 100.0, 1.0)]);
        h.merge(101, "0xa", &[row("poe", "ETH/USDC", 100.0, 1.0)]);
        assert!(h.history("ETH/USDC", 100.0, now).iter().all(|q| q.rows.is_empty()));
        // A new proposal at 100; the old one's late answer joins nothing.
        h.record(&hashed(100, "0xb", 1, vec![row("poe", "MON/USDC", 1000.0, 3.0)]), t0 + 300.0);
        h.merge(100, "0xa", &[row("poe", "BTC/USDC", 100.0, 6.0)]);
        let now = t0 + 400.0;
        assert!(h.history("BTC/USDC", 100.0, now).iter().all(|q| q.rows.is_empty()));
        assert!(h.stats("BTC/USDC", 100.0, now).rows.is_empty());
        h.merge(100, "0xb", &[row("poe", "BTC/USDC", 100.0, 8.0)]);
        assert_eq!(h.stats("BTC/USDC", 100.0, now + 1_000.0).rows[0].p50, 8.0);
    }

    #[test]
    fn spreads_outlive_the_chart_then_everything_resets() {
        let mut h = ExecutionHistory::new(Registry::get());
        h.record(&frame(1, 0.0, 0, vec![row("poe", "MON/USDC", 1000.0, 2.0)]), 0.0);
        assert!(h.history("MON/USDC", 1000.0, 70_000.0).is_empty(), "past the chart window");
        assert_eq!(h.stats("MON/USDC", 1000.0, 70_000.0).rows.len(), 1, "still in the stats window");
        assert!(h.stats("MON/USDC", 1000.0, 400_000.0).rows.is_empty());
        assert!(h.columns.is_empty() && h.column_count == 0 && h.mids.is_empty());
    }
}
