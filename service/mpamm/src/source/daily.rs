//! Volume and gas by day, kept in memory as the store keeps them: what
//! `/api/volume`, `/api/gas` and the stream's day buckets serve.
//!
//! A series is read with the commit cursor it holds through (one WAL
//! snapshot: `Store::volume_snapshot`, `Store::gas_snapshot`). Each committed
//! block above that cursor then adds its own to its day exactly as
//! `Store::commit_block` added it, so the series is what a read would return,
//! to the bit, and no block reads SQLite. A series is read again only when
//! adding can't keep it (`step`), or when a repair changed the store (the
//! commit task's `ReloadCmd`).

use std::collections::{BTreeMap, BTreeSet};

use mpamm_pipeline::Committed;
use mpamm_store::{GasAccrual, GasSnapshot, VolumeSnapshot};
use mpamm_types::{utc_day, DailyVolume, Fill, GasDay, GasResponse, VenueDaily, VenueGasDaily};

/// What one committed block does to a series.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Step {
    /// The series already holds it: its read came after the commit.
    Skip,
    /// The block after its cursor: added in memory.
    Add,
    /// Read the series again.
    Read,
}

/// Block `number`'s step on a series that holds the blocks through `cursor`
/// (0: none was committed when it was read), read with `read_as` as today
/// (empty: not read yet, or its last read failed). `today` is the later of
/// the wall clock's day and the block's.
///
/// A new day is read, not added: yesterday's partial bucket closes. So is a
/// block past the one after the cursor, which only a lagging receiver sees
/// (the pipeline announces every height it commits, in order) and which
/// reads everything anyway.
pub(super) fn step(cursor: u64, read_as: &str, number: u64, today: &str) -> Step {
    if read_as.is_empty() || today > read_as {
        Step::Read
    } else if number <= cursor {
        Step::Skip
    } else if cursor > 0 && number > cursor + 1 {
        Step::Read
    } else {
        Step::Add
    }
}

/// The two series, each as of the block its cursor names, and the day it
/// was read with as today (empty until a read succeeds).
#[derive(Debug, Default)]
pub(super) struct Daily {
    pub(super) volume: Vec<DailyVolume>,
    pub(super) volume_cursor: u64,
    pub(super) volume_today: String,
    /// The days a migrated history flagged partial: a day a block opens is
    /// partial if it is one of them or today, as `Store::volume_days` reads.
    meta_partial: BTreeSet<String>,
    pub(super) gas: GasResponse,
    pub(super) gas_cursor: u64,
    pub(super) gas_today: String,
}

/// What one block did: the day buckets it changed, to send, and the series
/// to read again.
#[derive(Debug, Default)]
pub(super) struct Added {
    pub(super) volume: Option<DailyVolume>,
    pub(super) gas: Option<GasDay>,
    pub(super) read_volume: bool,
    pub(super) read_gas: bool,
}

impl Daily {
    /// Volume as read with `today` as today; returns the day it ends with.
    pub(super) fn set_volume(&mut self, s: VolumeSnapshot, today: &str) -> Option<DailyVolume> {
        (self.volume, self.volume_cursor, self.meta_partial) = (s.days, s.cursor, s.meta_partial);
        self.volume_today = today.to_string();
        self.volume.last().cloned()
    }

    /// Gas as read with `today` as today; returns the day it ends with.
    pub(super) fn set_gas(&mut self, s: GasSnapshot, today: &str) -> Option<GasDay> {
        (self.gas, self.gas_cursor) = (GasResponse::from_days(s.days), s.cursor);
        self.gas_today = today.to_string();
        self.gas.days.last().cloned()
    }

    /// Adds committed block `c` to each series it is the next block of.
    pub(super) fn add(&mut self, c: &Committed, today: &str) -> Added {
        let day = utc_day(c.timestamp as f64 * 1000.0);
        let mut out = Added::default();
        match step(self.volume_cursor, &self.volume_today, c.number, today) {
            Step::Skip => {}
            Step::Read => out.read_volume = true,
            Step::Add => {
                self.volume_cursor = c.number;
                let partial = day == self.volume_today || self.meta_partial.contains(&day);
                out.volume = add_volume(&mut self.volume, &day, partial, &c.trades);
            }
        }
        match step(self.gas_cursor, &self.gas_today, c.number, today) {
            Step::Skip => {}
            Step::Read => out.read_gas = true,
            Step::Add => {
                self.gas_cursor = c.number;
                let partial = day == self.gas_today;
                out.gas = add_gas(&mut self.gas, &day, partial, &c.gas);
            }
        }
        out
    }
}

/// The store's `insert_trades`: each venue's trades summed in block order,
/// then that sum added to its figure for the day. Float addition doesn't
/// associate, so the grouping is part of the result.
fn add_volume(days: &mut Vec<DailyVolume>, day: &str, partial: bool, trades: &[Fill]) -> Option<DailyVolume> {
    if trades.is_empty() {
        return None;
    }
    let mut added: BTreeMap<&str, (f64, u64)> = BTreeMap::new();
    for t in trades {
        let e = added.entry(t.venue_id.as_str()).or_default();
        e.0 += t.usd;
        e.1 += 1;
    }
    let i = bucket(
        days,
        day,
        |d| d.utc_day.as_str(),
        || DailyVolume { utc_day: day.to_string(), by_venue: BTreeMap::new(), partial },
    );
    let d = &mut days[i];
    for (venue, (usd, swaps)) in added {
        match d.by_venue.get_mut(venue) {
            Some(v) => (v.usd, v.swaps) = (v.usd + usd, v.swaps + swaps),
            None => {
                d.by_venue.insert(venue.to_string(), VenueDaily { usd, swaps });
            }
        }
    }
    Some(d.clone())
}

/// The store's `add_gas`, accrual by accrual. An exact accrual on a figure
/// that isn't exact makes it mixed, still not exact, and a new figure is
/// exact: the day's `approx` stands, and only the series' marks move.
fn add_gas(gas: &mut GasResponse, day: &str, partial: bool, accruals: &[GasAccrual]) -> Option<GasDay> {
    if accruals.is_empty() {
        return None;
    }
    let i = bucket(
        &mut gas.days,
        day,
        |d| d.utc_day.as_str(),
        || GasDay { utc_day: day.to_string(), by_venue: BTreeMap::new(), partial, approx: Vec::new() },
    );
    let d = &mut gas.days[i];
    for a in accruals {
        match d.by_venue.get_mut(&a.venue_id) {
            Some(g) => (g.mon, g.txs) = (g.mon + a.mon, g.txs + a.txs),
            None => {
                d.by_venue.insert(a.venue_id.clone(), VenueGasDaily { mon: a.mon, txs: a.txs });
            }
        }
    }
    let changed = d.clone();
    gas.recompute_meta();
    Some(changed)
}

/// The index of `day`'s bucket, opened in date order when there is none.
fn bucket<T>(days: &mut Vec<T>, day: &str, utc_day: impl Fn(&T) -> &str, open: impl FnOnce() -> T) -> usize {
    match days.binary_search_by(|d| utc_day(d).cmp(day)) {
        Ok(i) => i,
        Err(i) => {
            days.insert(i, open());
            i
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use mpamm_store::{BlockCommit, GasMethod, Store};
    use mpamm_types::{FillCategory, Side, TimeSource};

    use super::*;

    // 2026-11-27 07:00:00 and 2026-11-28 00:00:01 UTC.
    const T1: u64 = 1_795_762_800;
    const T2: u64 = 1_795_824_001;
    const DAY0: &str = "2026-11-26";
    const DAY1: &str = "2026-11-27";
    const DAY2: &str = "2026-11-28";

    fn fill(id: &str, usd: f64) -> Fill {
        Fill {
            id: id.into(),
            venue_id: "poe".into(),
            market: "MON/USDC".into(),
            side: Side::Buy,
            category: FillCategory::Direct,
            usd,
            base_amount: usd * 30.0,
            exec_px: 1.0 / 30.0,
            px_approx: false,
            tx_hash: format!("0x{id}"),
            to: "0xabc…def".into(),
            router: None,
            pool: "MON/USDC".into(),
            block_number: 1,
            ts: 0.0,
            markouts_bps: vec![None; 5],
            time_source: Some(TimeSource::Block),
        }
    }

    fn gas(venue: &str, mon: f64) -> GasAccrual {
        GasAccrual { venue_id: venue.into(), mon, txs: 1 }
    }

    fn block(number: u64, timestamp: u64, trades: Vec<Fill>, gas: Vec<GasAccrual>) -> BlockCommit {
        BlockCommit { number, hash: format!("0x{number:064x}"), timestamp, trades, gas, state: vec![] }
    }

    /// One commit as the service sees it: the store writes the block, the
    /// pipeline announces the trades it inserted and the gas it added, and
    /// the series take it, reading again when asked, with `wall` the wall
    /// clock's day. Returns the reads.
    fn commit(store: &mut Store, daily: &mut Daily, wall: &str, b: BlockCommit) -> usize {
        let inserted = store.commit_block(&b).unwrap().inserted;
        let c = Committed {
            number: b.number,
            time_ms: b.timestamp as f64 * 1000.0,
            timestamp: b.timestamp,
            trades: Arc::new(b.trades.into_iter().filter(|f| inserted.contains(&f.id)).collect()),
            gas: Arc::new(b.gas),
        };
        let today = std::cmp::max(wall.to_string(), utc_day(c.timestamp as f64 * 1000.0));
        let added = daily.add(&c, &today);
        if added.read_volume {
            daily.set_volume(store.volume_snapshot(&today).unwrap(), &today);
        }
        if added.read_gas {
            daily.set_gas(store.gas_snapshot(&today).unwrap(), &today);
        }
        usize::from(added.read_volume) + usize::from(added.read_gas)
    }

    /// The series are what reading the store now gives, cursors included.
    fn assert_as_read(store: &Store, daily: &Daily) {
        let v = store.volume_snapshot(&daily.volume_today).unwrap();
        assert_eq!((daily.volume_cursor, &daily.volume), (v.cursor, &v.days));
        let g = store.gas_snapshot(&daily.gas_today).unwrap();
        assert_eq!((daily.gas_cursor, &daily.gas), (g.cursor, &GasResponse::from_days(g.days)));
    }

    /// Volume adds a block's per-venue sum, gas each accrual in turn: done
    /// the other way round, the figures differ in the last place.
    #[test]
    fn blocks_add_what_the_store_adds_to_the_bit() {
        let mut store = Store::memory().unwrap();
        // Migrated: estimates up to the cutover day, a closed day's volume,
        // and the cutover day flagged partial.
        store.set_gas(DAY0, "poe", VenueGasDaily { mon: 5.0, txs: 100 }, GasMethod::Estimate).unwrap();
        store.set_gas(DAY1, "poe", VenueGasDaily { mon: 0.1, txs: 1 }, GasMethod::Estimate).unwrap();
        store.set_volume(DAY0, "poe", VenueDaily { usd: 1.0, swaps: 1 }).unwrap();
        store.set_partial_day(DAY1, true).unwrap();
        let mut daily = Daily::default();
        daily.set_volume(store.volume_snapshot(DAY1).unwrap(), DAY1);
        daily.set_gas(store.gas_snapshot(DAY1).unwrap(), DAY1);

        // The cutover: metric's first exact gas, then poe's on its estimate
        // (mixed, so still marked), two accruals in one block.
        let mut reads = commit(&mut store, &mut daily, DAY1, block(1, T1, vec![], vec![gas("metric", 0.25)]));
        reads += commit(&mut store, &mut daily, DAY1, block(2, T1, vec![], vec![gas("poe", 0.2), gas("poe", 0.3)]));
        assert_as_read(&store, &daily);
        assert_eq!(daily.gas.days[1].by_venue["poe"].mon, 0.1 + 0.2 + 0.3);
        assert_eq!(daily.gas.days[1].approx, ["poe"]);
        assert_eq!(
            (daily.gas.approx.as_slice(), daily.gas.exact_from_utc.as_deref()),
            (&["poe".to_string()][..], None)
        );

        // Past midnight by the wall clock, blocks still stamped yesterday:
        // read once (yesterday closes), then added again. The first trade
        // opens yesterday's volume, partial only because it is flagged.
        reads += commit(&mut store, &mut daily, DAY2, block(3, T1, vec![], vec![gas("metric", 0.5)]));
        assert_eq!(reads, 2, "the new day, both series");
        reads += commit(&mut store, &mut daily, DAY2, block(4, T1, vec![fill("a", 0.1)], vec![]));
        assert_as_read(&store, &daily);
        assert!(daily.volume[1].partial && !daily.gas.days[1].partial);

        // The new day's blocks open it partial and add to it.
        reads += commit(&mut store, &mut daily, DAY2, block(5, T2, vec![fill("b", 0.1)], vec![gas("poe", 1.0)]));
        reads += commit(&mut store, &mut daily, DAY2, block(6, T2, vec![fill("c", 0.2), fill("d", 0.3)], vec![]));
        assert_eq!(reads, 2, "no read while blocks add");
        assert_as_read(&store, &daily);
        assert_eq!(daily.volume[2].by_venue["poe"].usd, 0.1 + (0.2 + 0.3));
        assert!(daily.volume[2].partial);
        assert_eq!(daily.gas.exact_from_utc.as_deref(), Some(DAY2), "the day after the cutover");
        assert!(daily.gas.approx.is_empty(), "poe's latest day is exact");
    }

    #[test]
    fn a_series_is_read_again_only_when_adding_cannot_keep_it() {
        assert_eq!(step(10, DAY1, 11, DAY1), Step::Add, "the next block");
        assert_eq!(step(0, DAY1, 12, DAY1), Step::Add, "nothing was committed when it was read");
        assert_eq!(step(10, DAY1, 10, DAY1), Step::Skip, "read after it was committed");
        assert_eq!(step(10, DAY1, 12, DAY1), Step::Read, "a block was missed");
        assert_eq!(step(10, DAY1, 11, DAY2), Step::Read, "a new day closes yesterday's bucket");
        assert_eq!(step(10, DAY1, 9, DAY2), Step::Read, "whatever the block");
        assert_eq!(step(10, DAY2, 11, DAY1), Step::Add, "a clock stepping back moves nothing");
        assert_eq!(step(10, "", 11, DAY1), Step::Read, "not read yet, or the read failed");
    }
}
