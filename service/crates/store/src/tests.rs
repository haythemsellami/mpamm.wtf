use mpamm_types::{Fill, FillCategory, FillFilter, GasResponse, Side, TimeSource, VenueDaily, VenueGasDaily};

use super::*;

fn fill(id: &str, venue: &str, usd: f64, block: u64) -> Fill {
    Fill {
        id: id.into(),
        venue_id: venue.into(),
        market: "MON/USDC".into(),
        side: Side::Sell,
        category: FillCategory::Direct,
        usd,
        base_amount: usd * 30.0,
        exec_px: 1.0 / 30.0,
        px_approx: false,
        tx_hash: format!("0x{id}"),
        to: "0xabc…def".into(),
        router: Some("KyberSwap".into()),
        pool: "MON/USDC".into(),
        block_number: block,
        ts: 1_795_762_412_345.25,
        markouts_bps: vec![None; 5],
        time_source: Some(TimeSource::Proposal),
    }
}

// 2026-11-27 07:00:00 UTC and 2026-11-28 00:00:01 UTC.
const DAY1: u64 = 1_795_762_800;
const DAY2: u64 = 1_795_824_001;

fn block(n: u64, ts: u64, trades: Vec<Fill>) -> BlockCommit {
    BlockCommit { number: n, hash: format!("0x{n:064x}"), timestamp: ts, trades, gas: vec![], state: vec![] }
}

#[test]
fn commits_in_order_with_the_cursor() {
    let mut s = Store::memory().unwrap();
    assert_eq!(s.cursor(FINAL_CURSOR).unwrap(), None);
    s.commit_block(&block(100, DAY1, vec![])).unwrap();
    s.commit_block(&block(101, DAY1, vec![fill("a", "metric", 10.0, 101)])).unwrap();
    assert_eq!(s.cursor(FINAL_CURSOR).unwrap(), Some(Cursor { block: 101, hash: Some(format!("0x{:064x}", 101)) }));
    match s.commit_block(&block(103, DAY1, vec![])) {
        Err(StoreError::OutOfOrder { cursor: 101, got: 103 }) => {}
        other => panic!("{other:?}"),
    }
    assert!(matches!(s.commit_block(&block(101, DAY1, vec![])), Err(StoreError::OutOfOrder { .. })));
    // A rejected commit leaves nothing behind.
    assert_eq!(s.cursor(FINAL_CURSOR).unwrap().unwrap().block, 101);
}

#[test]
fn volume_grows_only_by_new_trades() {
    let mut s = Store::memory().unwrap();
    let c = s
        .commit_block(&block(
            1,
            DAY1,
            vec![fill("a", "metric", 10.0, 1), fill("b", "metric", 5.0, 1), fill("c", "poe", 2.0, 1)],
        ))
        .unwrap();
    assert_eq!(c.inserted.len(), 3);
    // The same trades again (a replay after a crash): no double count.
    let c = s.commit_block(&block(2, DAY1, vec![fill("a", "metric", 10.0, 1), fill("d", "metric", 1.0, 2)])).unwrap();
    assert_eq!((c.inserted, c.duplicates), (vec!["d".to_string()], 1));
    let days = s.volume_days("2026-11-27").unwrap();
    assert_eq!(days.len(), 1);
    assert_eq!(days[0].by_venue["metric"], VenueDaily { usd: 16.0, swaps: 3 });
    assert_eq!(days[0].by_venue["poe"], VenueDaily { usd: 2.0, swaps: 1 });
    assert!(days[0].partial, "today is partial");
    // The next block lands on the next UTC day by its block timestamp.
    s.commit_block(&block(3, DAY2, vec![fill("e", "metric", 4.0, 3)])).unwrap();
    let days = s.volume_days("2026-11-28").unwrap();
    assert_eq!(
        days.iter().map(|d| (d.utc_day.as_str(), d.partial)).collect::<Vec<_>>(),
        [("2026-11-27", false), ("2026-11-28", true)]
    );
}

#[test]
fn a_failed_commit_writes_nothing() {
    let mut s = Store::memory().unwrap();
    s.commit_block(&block(1, DAY1, vec![])).unwrap();
    // Make the next insert fail mid-transaction: a NaN usd violates nothing,
    // so drop the trades table instead to force an error after the cursor check.
    s.conn().execute_batch("ALTER TABLE trades RENAME TO trades_gone").unwrap();
    assert!(s.commit_block(&block(2, DAY1, vec![fill("x", "metric", 1.0, 2)])).is_err());
    s.conn().execute_batch("ALTER TABLE trades_gone RENAME TO trades").unwrap();
    assert_eq!(s.cursor(FINAL_CURSOR).unwrap().unwrap().block, 1, "cursor did not move");
    assert!(s.volume_days("2026-11-27").unwrap().is_empty(), "no volume from the failed block");
    s.commit_block(&block(2, DAY1, vec![fill("x", "metric", 1.0, 2)])).unwrap();
    assert_eq!(s.volume_days("2026-11-27").unwrap()[0].by_venue["metric"].swaps, 1);
}

#[test]
fn trades_round_trip() {
    let mut s = Store::memory().unwrap();
    let mut f = fill("a", "metric", 10.0, 7);
    f.markouts_bps = vec![Some(1.25), None, Some(-3.0), None, None];
    f.router = None;
    f.px_approx = true;
    f.category = FillCategory::CexDex;
    s.commit_block(&block(7, DAY1, vec![f.clone()])).unwrap();
    assert_eq!(s.trade("a").unwrap(), Some(f.clone()));
    let got = s.trades_between(f.ts - 1.0, f.ts + 1.0, 10, None).unwrap();
    assert_eq!(got, vec![f.clone()]);
    assert!(s.trades_between(f.ts + 1.0, f.ts + 2.0, 10, None).unwrap().is_empty());
    assert!(s.set_markouts("a", &[Some(1.25), Some(2.0), Some(-3.0), None, None]).unwrap());
    assert_eq!(s.trade("a").unwrap().unwrap().markouts_bps[1], Some(2.0));
    assert!(!s.set_markouts("nope", &[]).unwrap());
}

/// A trade at `sec` (block second, as a block read over RPC stamps it).
fn at(venue: &str, tx: u64, log_index: u32, block: u64, sec: u64) -> Fill {
    let mut f = fill(&format!("{venue}-0x{tx:064x}-{log_index}"), venue, 1.0, block);
    f.ts = (sec * 1000) as f64;
    f.tx_hash = format!("0x{tx:064x}");
    f
}

fn stored(trades: &[Fill]) -> Store {
    let mut s = Store::memory().unwrap();
    s.insert_trades(trades, |t| utc_day(t.ts)).unwrap();
    s
}

/// (venue, block, log index) of each trade.
fn keys(fills: &[Fill]) -> Vec<(String, u64, i64)> {
    fills.iter().map(|f| (f.venue_id.clone(), f.block_number, fill_log_index(&f.id))).collect()
}

// One second, three blocks; block 598 holds two transactions and a two-log
// one. Tx hashes run against chain order, so an id sort fails.
#[test]
fn same_second_trades_come_newest_first_by_block_then_log_index() {
    let trades = [
        at("poe", 9, 0, 597, 50),
        at("btr", 1, 12, 598, 50),
        at("btr", 2, 3, 598, 50),
        at("poe", 2, 4, 598, 50),
        at("poe", 5, 1, 596, 49),
        at("btr", 3, 0, 599, 51),
    ];
    let want: Vec<(String, u64, i64)> =
        [("btr", 599, 0), ("btr", 598, 12), ("poe", 598, 4), ("btr", 598, 3), ("poe", 597, 0), ("poe", 596, 1)]
            .map(|(v, b, l)| (v.to_string(), b, l))
            .to_vec();
    let s = stored(&trades);
    assert_eq!(keys(&s.trades_between(0.0, f64::MAX, 100, None).unwrap()), want);
    let mut sorted = trades.to_vec();
    sorted.sort_by(|a, b| FillCursor::of(a).cmp_desc(&FillCursor::of(b)));
    assert_eq!(keys(&sorted), want, "SQL order is the shared comparator's");
}

#[test]
fn a_keyset_cursor_pages_every_trade_once_even_when_its_row_is_gone() {
    let many: Vec<Fill> = (0..23u64).map(|i| at("btr", i + 1, (i % 3) as u32, 1000 + i / 3, 10 + i / 6)).collect();
    let mut all = many.clone();
    all.sort_by(|a, b| FillCursor::of(a).cmp_desc(&FillCursor::of(b)));
    let s = stored(&many);
    let mut seen = Vec::new();
    let mut page = s.trades_between(0.0, f64::MAX, 5, None).unwrap();
    while !page.is_empty() {
        assert!(page.len() <= 5);
        seen.extend(page.iter().map(|f| f.id.clone()));
        page = s.trades_between(0.0, f64::MAX, 5, Some(&FillCursor::of(page.last().unwrap()))).unwrap();
    }
    assert_eq!(seen, all.iter().map(|f| f.id.clone()).collect::<Vec<_>>());
    // A cursor whose row was never stored pages by its position alone.
    let c = FillCursor {
        ts: all[7].ts,
        block_number: all[7].block_number,
        id: format!("btr-0xdead-{}", fill_log_index(&all[7].id)),
    };
    let got: Vec<String> = s.trades_between(0.0, f64::MAX, 100, Some(&c)).unwrap().into_iter().map(|f| f.id).collect();
    let want: Vec<String> =
        all.iter().filter(|f| c.cmp_desc(&FillCursor::of(f)).is_lt()).map(|f| f.id.clone()).collect();
    assert!(!got.is_empty());
    assert_eq!(got, want);
    // The window still bounds a page, and the oldest trade ends paging.
    let after = s.trades_between(13_000.0, f64::MAX, 100, Some(&FillCursor::of(&all[0]))).unwrap();
    assert!(!after.is_empty() && after.iter().all(|f| f.ts >= 13_000.0));
    assert!(s.trades_between(0.0, f64::MAX, 5, Some(&FillCursor::of(all.last().unwrap()))).unwrap().is_empty());
    // The analytics' order is still (ts, id) ascending.
    let asc = s.trades_oldest_first(0.0, f64::MAX).unwrap();
    assert!(asc.windows(2).all(|w| (w[0].ts, &w[0].id) <= (w[1].ts, &w[1].id)));
}

/// Three venues, both sides, sizes on either side of every floor the
/// dashboard filters by; eight trades a second over two blocks, with log
/// indexes whose text order is not their numeric order. Every venue, side
/// and floor of 100k or more has at least one trade.
fn mixed() -> Vec<Fill> {
    let sizes = [12.0, 9_999.99, 10_000.0, 10_000.01, 99_999.0, 100_000.0, 499_999.0, 500_000.0, 750_000.0];
    (0..60u64)
        .map(|i| {
            let venue = ["poe", "btr", "thogamm"][(i % 3) as usize];
            let mut f = at(venue, i + 1, ((i * 7) % 13) as u32, 2000 + i / 4, 100 + i / 8);
            f.side = if (i / 2) % 2 == 0 { Side::Buy } else { Side::Sell };
            f.usd = sizes[((i * 5 + i / 3) % 9) as usize];
            f
        })
        .collect()
}

/// Every filter the dashboard can send, and some it can't.
fn filters() -> Vec<FillFilter> {
    let mut out = Vec::new();
    for venue in [None, Some("poe"), Some("btr"), Some("thogamm"), Some("nope")] {
        for side in [None, Some(Side::Buy), Some(Side::Sell)] {
            for min_usd in [None, Some(10.0), Some(9_999.99), Some(10_000.0), Some(100_000.0), Some(500_000.0)] {
                out.push(FillFilter { venue: venue.map(str::to_string), side, min_usd });
            }
        }
    }
    out
}

/// What a filter keeps, newest first, worked out without SQL.
fn oracle(trades: &[Fill], filter: &FillFilter, keep: impl Fn(&Fill) -> bool) -> Vec<String> {
    let mut want: Vec<&Fill> = trades
        .iter()
        .filter(|f| filter.venue.as_ref().is_none_or(|v| &f.venue_id == v))
        .filter(|f| filter.side.is_none_or(|s| f.side == s))
        .filter(|f| filter.min_usd.is_none_or(|m| f.usd >= m))
        .filter(|f| keep(f))
        .collect();
    want.sort_by(|a, b| FillCursor::of(a).cmp_desc(&FillCursor::of(b)));
    want.into_iter().map(|f| f.id.clone()).collect()
}

fn ids(fills: Vec<Fill>) -> Vec<String> {
    fills.into_iter().map(|f| f.id).collect()
}

#[test]
fn a_filtered_page_keeps_exactly_the_matches_in_chain_order() {
    let trades = mixed();
    let s = stored(&trades);
    assert!(s.trades_filtered(0.0, f64::MAX, 100, None, &FillFilter::default()).unwrap().len() == trades.len());
    for filter in filters() {
        let want = oracle(&trades, &filter, |_| true);
        assert_eq!(want.is_empty(), filter.venue.as_deref() == Some("nope"), "{filter:?} has matches");
        assert_eq!(ids(s.trades_filtered(0.0, f64::MAX, 100, None, &filter).unwrap()), want, "{filter:?}");
        // The window still bounds a filtered page, and the limit cuts it.
        let window = |f: &Fill| f.ts >= 101_000.0 && f.ts < 105_000.0;
        let got = s.trades_filtered(101_000.0, 105_000.0, 100, None, &filter).unwrap();
        assert_eq!(ids(got), oracle(&trades, &filter, window), "{filter:?} in a window");
        let got = s.trades_filtered(0.0, f64::MAX, 2, None, &filter).unwrap();
        assert_eq!(ids(got), want.iter().take(2).cloned().collect::<Vec<_>>(), "{filter:?} limited");
    }
    let unfiltered = s.trades_between(0.0, f64::MAX, 100, None).unwrap();
    assert_eq!(ids(unfiltered), oracle(&trades, &FillFilter::default(), |_| true), "trades_between is unfiltered");
}

#[test]
fn a_filtered_tape_pages_every_match_once_from_any_cursor() {
    let trades = mixed();
    let s = stored(&trades);
    for filter in filters() {
        let want = oracle(&trades, &filter, |_| true);
        let mut seen = Vec::new();
        let mut page = s.trades_filtered(0.0, f64::MAX, 3, None, &filter).unwrap();
        while !page.is_empty() {
            assert!(page.len() <= 3);
            let cursor = FillCursor::of(page.last().unwrap());
            seen.extend(ids(page));
            page = s.trades_filtered(0.0, f64::MAX, 3, Some(&cursor), &filter).unwrap();
        }
        assert_eq!(seen, want, "{filter:?} paged");
        // A cursor taken from a trade the filter drops (or that is gone)
        // pages by its position alone: everything older that matches.
        for at in [&trades[17], &trades[42]] {
            let c = FillCursor { id: format!("gone-0xdead-{}", fill_log_index(&at.id)), ..FillCursor::of(at) };
            let older = |f: &Fill| c.cmp_desc(&FillCursor::of(f)).is_lt();
            let got = s.trades_filtered(0.0, f64::MAX, 100, Some(&c), &filter).unwrap();
            assert_eq!(ids(got), oracle(&trades, &filter, older), "{filter:?} before {c:?}");
        }
    }
}

/// The plan SQLite picks for a page, as `EXPLAIN QUERY PLAN` words it.
fn plan(s: &Store, sql: &str, args: Vec<rusqlite::types::Value>) -> String {
    let mut stmt = s.conn().prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
    let steps = stmt.query_map(rusqlite::params_from_iter(args), |r| r.get::<_, String>(3)).unwrap();
    steps.collect::<rusqlite::Result<Vec<_>>>().unwrap().join("; ")
}

/// No ANALYZE runs on the service's database, so these are its plans.
#[test]
fn a_size_floor_pages_the_big_trade_index_even_for_one_venue() {
    let s = stored(&mixed());
    let cursor = FillCursor::of(&mixed()[30]);
    let filter = |venue: Option<&str>, side, min_usd| FillFilter { venue: venue.map(str::to_string), side, min_usd };
    let uses = |before: Option<&FillCursor>, f: &FillFilter, index: &str| {
        let (sql, args) = trades_query(0.0, f64::MAX, 250, before, f);
        let p = plan(&s, &sql, args);
        assert!(p.contains(&format!("USING INDEX {index} ")), "{f:?} (cursor {}): {p}", before.is_some());
        assert!(!p.contains("TEMP B-TREE"), "{f:?}: a page is read in index order, never sorted: {p}");
    };
    for before in [None, Some(&cursor)] {
        for min_usd in [10_000.0, 100_000.0, 500_000.0] {
            uses(before, &filter(None, None, Some(min_usd)), "trades_big_order");
            uses(before, &filter(Some("thogamm"), None, Some(min_usd)), "trades_big_order");
            uses(before, &filter(Some("thogamm"), Some(Side::Sell), Some(min_usd)), "trades_big_order");
            uses(before, &filter(None, Some(Side::Buy), Some(min_usd)), "trades_big_order");
        }
        uses(before, &FillFilter::default(), "trades_order");
        uses(before, &filter(None, Some(Side::Buy), Some(9_999.99)), "trades_order");
    }
    // A venue alone walks its own trades (its index orders by time, and
    // only same-second ties are sorted).
    let (sql, args) = trades_query(0.0, f64::MAX, 250, None, &filter(Some("poe"), None, None));
    assert!(plan(&s, &sql, args).contains("USING INDEX trades_venue_ts "));
    // Both halves of the size floor's query are load-bearing: without the
    // `+`, the venue index wins (it reads the venue's trades until enough
    // clear the floor); without the floor's own term, a higher floor misses
    // the partial index.
    let (sql, args) = trades_query(0.0, f64::MAX, 250, None, &filter(Some("thogamm"), None, Some(100_000.0)));
    assert!(plan(&s, &sql.replace("+venue_id", "venue_id"), args.clone()).contains("USING INDEX trades_venue_ts "));
    let without_floor = sql.replace(&format!(" AND {BIG_TRADE}"), "");
    assert!(!plan(&s, &without_floor, args).contains("trades_big_order"));
}

#[test]
fn gas_accrues_and_records_its_method() {
    let mut s = Store::memory().unwrap();
    s.set_gas("2026-11-26", "poe", VenueGasDaily { mon: 5.0, txs: 100 }, GasMethod::Estimate).unwrap();
    s.set_gas("2026-11-27", "poe", VenueGasDaily { mon: 1.0, txs: 10 }, GasMethod::Estimate).unwrap();
    let mut b = block(1, DAY1, vec![]);
    b.gas = vec![
        GasAccrual { venue_id: "poe".into(), mon: 0.5, txs: 3 },
        GasAccrual { venue_id: "metric".into(), mon: 0.25, txs: 1 },
    ];
    s.commit_block(&b).unwrap();
    let (days, methods) = s.gas_days("2026-11-27").unwrap();
    assert_eq!(days[1].by_venue["poe"], VenueGasDaily { mon: 1.5, txs: 13 });
    assert_eq!(days[1].by_venue["metric"], VenueGasDaily { mon: 0.25, txs: 1 });
    assert!(days[1].partial && !days[0].partial);
    assert_eq!(
        methods,
        vec![
            ("2026-11-26".into(), "poe".into(), GasMethod::Estimate),
            ("2026-11-27".into(), "poe".into(), GasMethod::Mixed)
        ]
    );
    assert_eq!(days.iter().map(|d| d.approx.clone()).collect::<Vec<_>>(), [vec!["poe"], vec!["poe"]]);
}

/// Each day names only its venues that are not exact, and exact gas begins
/// after the last of them: a venue-day recounted before the cutover is
/// exact on its own and moves nothing.
#[test]
fn gas_days_mark_estimates_up_to_the_cutover() {
    let mut s = Store::memory().unwrap();
    let g = |mon| VenueGasDaily { mon, txs: 10 };
    s.set_gas("2026-11-25", "poe", g(1.0), GasMethod::Estimate).unwrap();
    s.set_gas("2026-11-25", "metric", g(2.0), GasMethod::Exact).unwrap();
    s.set_gas("2026-11-26", "poe", g(1.0), GasMethod::Estimate).unwrap();
    s.set_gas("2026-11-26", "metric", g(2.0), GasMethod::Estimate).unwrap();
    s.set_gas("2026-11-27", "poe", g(1.0), GasMethod::Estimate).unwrap();
    // The cutover block: poe's day becomes mixed, metric's is exact.
    let mut b = block(1, DAY1, vec![]);
    b.gas = vec![
        GasAccrual { venue_id: "poe".into(), mon: 0.5, txs: 3 },
        GasAccrual { venue_id: "metric".into(), mon: 0.25, txs: 1 },
    ];
    s.commit_block(&b).unwrap();
    let mut b = block(2, DAY2, vec![]);
    b.gas = vec![GasAccrual { venue_id: "poe".into(), mon: 0.5, txs: 3 }];
    s.commit_block(&b).unwrap();

    let (days, _) = s.gas_days("2026-11-28").unwrap();
    let marked: Vec<(&str, Vec<&str>)> =
        days.iter().map(|d| (d.utc_day.as_str(), d.approx.iter().map(String::as_str).collect())).collect();
    assert_eq!(
        marked,
        [
            ("2026-11-25", vec!["poe"]),
            ("2026-11-26", vec!["metric", "poe"]),
            ("2026-11-27", vec!["poe"]),
            ("2026-11-28", vec![])
        ]
    );
    let gas = GasResponse::from_days(days);
    assert_eq!(gas.exact_from_utc.as_deref(), Some("2026-11-28"));
    assert!(gas.approx.is_empty(), "every venue's latest day is exact");
}

#[test]
fn state_revisions_meta_and_schema_guard() {
    let mut s = Store::memory().unwrap();
    let mut b = block(1, DAY1, vec![]);
    b.state = vec![("capricorn".into(), "pools".into(), "[1,2]".into())];
    s.commit_block(&b).unwrap();
    assert_eq!(s.venue_state("capricorn", "pools").unwrap().as_deref(), Some("[1,2]"));
    assert!(!s.revision_applied("hanji", "history", "xaut-1").unwrap());
    s.mark_revision("hanji", "history", "xaut-1", 1).unwrap();
    s.mark_revision("hanji", "history", "xaut-1", 2).unwrap();
    assert!(s.revision_applied("hanji", "history", "xaut-1").unwrap());
    assert_eq!(s.meta("schema_version").unwrap().as_deref(), Some(SCHEMA_VERSION));

    let dir = std::env::temp_dir().join(format!("mpamm-store-{}", std::process::id()));
    let path = dir.join("mpamm.db");
    {
        let s = Store::open(&path).unwrap();
        s.set_meta("schema_version", "999").unwrap();
    }
    assert!(matches!(Store::open(&path), Err(StoreError::Schema(_))), "a newer schema is refused, never wiped");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn file_store_reopens_and_readers_see_commits() {
    let dir = std::env::temp_dir().join(format!("mpamm-store-file-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("mpamm.db");
    {
        let mut s = Store::open(&path).unwrap();
        s.commit_block(&block(10, DAY1, vec![fill("a", "metric", 1.0, 10)])).unwrap();
        let r = Store::open_readonly(&path).unwrap();
        assert_eq!(r.cursor(FINAL_CURSOR).unwrap().unwrap().block, 10);
        s.commit_block(&block(11, DAY1, vec![])).unwrap();
        assert_eq!(r.cursor(FINAL_CURSOR).unwrap().unwrap().block, 11);
    }
    let s = Store::open(&path).unwrap();
    assert_eq!(s.cursor(FINAL_CURSOR).unwrap().unwrap().block, 11);
    assert_eq!(s.trade("a").unwrap().unwrap().venue_id, "metric");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Litestream holds the write lock for a moment at each checkpoint: a commit
/// that meets it waits, instead of failing with "database is locked".
#[test]
fn a_commit_waits_for_another_connections_write_lock() {
    let dir = std::env::temp_dir().join(format!("mpamm-store-lock-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("mpamm.db");
    let mut s = Store::open(&path).unwrap();
    s.commit_block(&block(10, DAY1, vec![])).unwrap();
    let copier = Connection::open(&path).unwrap();
    copier.execute_batch("BEGIN IMMEDIATE").unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(200));
        copier.execute_batch("ROLLBACK").unwrap();
    });
    s.commit_block(&block(11, DAY1, vec![fill("a", "metric", 1.0, 11)])).unwrap();
    release.join().unwrap();
    assert_eq!(s.cursor(FINAL_CURSOR).unwrap().unwrap().block, 11);
    assert!(s.trade("a").unwrap().is_some());
    let _ = std::fs::remove_dir_all(&dir);
}

/// The service seeds its volume and gas from these and adds only blocks above
/// their cursor, read on a reader beside the writer.
#[test]
fn snapshots_carry_the_cursor_their_days_hold() {
    let dir = std::env::temp_dir().join(format!("mpamm-store-snap-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("mpamm.db");
    let mut s = Store::open(&path).unwrap();
    let r = Store::open_readonly(&path).unwrap();
    let empty = r.volume_snapshot("2026-11-27").unwrap();
    assert_eq!((empty.cursor, empty.days.len(), r.gas_snapshot("2026-11-27").unwrap().cursor), (0, 0, 0));
    s.set_partial_day("2026-11-20", true).unwrap();
    s.set_partial_day("2026-11-21", false).unwrap();
    let mut b = block(10, DAY1, vec![fill("a", "metric", 1.5, 10)]);
    b.gas = vec![GasAccrual { venue_id: "metric".into(), mon: 0.25, txs: 1 }];
    s.commit_block(&b).unwrap();
    let v = r.volume_snapshot("2026-11-27").unwrap();
    assert_eq!((v.cursor, &v.days), (10, &s.volume_days("2026-11-27").unwrap()));
    assert_eq!(v.meta_partial, BTreeSet::from(["2026-11-20".to_string()]));
    let g = r.gas_snapshot("2026-11-27").unwrap();
    assert_eq!((g.cursor, g.days), (10, s.gas_days("2026-11-27").unwrap().0));
    // Each read ends with its snapshot: the next commit is seen.
    s.commit_block(&block(11, DAY1, vec![])).unwrap();
    assert_eq!(
        (r.volume_snapshot("2026-11-27").unwrap().cursor, r.gas_snapshot("2026-11-27").unwrap().cursor),
        (11, 11)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn the_writer_thread_commits_in_order() {
    let w = writer::Writer::spawn(Store::memory().unwrap());
    for n in 1..=50u64 {
        w.commit(block(n, DAY1, vec![fill(&format!("t{n}"), "metric", 1.0, n)])).await.unwrap();
    }
    let (cur, vol) = w
        .run(|s| Ok((s.cursor(FINAL_CURSOR)?.unwrap().block, s.volume_days("2026-11-27")?[0].by_venue["metric"])))
        .await
        .unwrap();
    assert_eq!(cur, 50);
    assert_eq!(vol, VenueDaily { usd: 50.0, swaps: 50 });
    assert!(matches!(w.commit(block(52, DAY1, vec![])).await, Err(StoreError::OutOfOrder { .. })));
}

#[test]
fn curves_and_aging_queries() {
    let mut s = Store::memory().unwrap();
    let mut done = fill("done", "metric", 1.0, 1);
    done.markouts_bps = vec![Some(1.0); 5];
    s.commit_block(&block(1, DAY1, vec![fill("a", "metric", 1.0, 1), done])).unwrap();
    assert!(s.set_curve("done", &[0.5; 14]).unwrap());
    let aging: Vec<String> = s.trades_aging(0.0).unwrap().into_iter().map(|f| f.id).collect();
    assert_eq!(aging, ["a"]);
    assert!(s.trades_aging(f64::MAX).unwrap().is_empty());
    let with: Vec<(String, Option<usize>)> =
        s.trades_with_curves(0.0, f64::MAX).unwrap().into_iter().map(|(f, c)| (f.id, c.map(|c| c.len()))).collect();
    assert_eq!(with, [("a".to_string(), None), ("done".to_string(), Some(14))], "ordered by time, then id");
    assert!(s.trades_with_curves(0.0, 0.5).unwrap().is_empty());
}

#[test]
fn archive_marks_fill_only_the_nulls_and_settle_once() {
    let mut s = Store::memory().unwrap();
    let mut live = fill("live", "metric", 1.0, 1);
    live.markouts_bps = vec![Some(1.5), Some(2.5), None, None, None];
    let mut approx = fill("approx", "metric", 1.0, 1);
    approx.px_approx = true;
    let mut full = fill("full", "metric", 1.0, 1);
    full.markouts_bps = vec![Some(1.0); 5];
    s.commit_block(&block(1, DAY1, vec![fill("none", "metric", 1.0, 1), live, approx, full])).unwrap();
    let ids = |s: &Store| -> Vec<String> {
        s.trades_unmarked(0.0, f64::MAX, 10).unwrap().into_iter().map(|f| f.id).collect()
    };
    assert_eq!(ids(&s), ["live", "none"], "a null mark, an exact price, not settled");
    assert!(s.trades_unmarked(0.0, 1.0, 10).unwrap().is_empty(), "outside the window");
    assert_eq!(s.trades_unmarked(0.0, f64::MAX, 1).unwrap().len(), 1);
    // The archive's marks fill the nulls; the live ones stay.
    let marks = |id: &str, m: Vec<Option<f64>>| vec![(id.to_string(), m)];
    let got =
        s.settle_archive_marks(&marks("live", vec![Some(9.0), Some(9.0), Some(3.5), None, Some(5.5)]), 7).unwrap();
    let want = vec![Some(1.5), Some(2.5), Some(3.5), None, Some(5.5)];
    assert_eq!(got, marks("live", want.clone()));
    assert_eq!(s.trade("live").unwrap().unwrap().markouts_bps, want);
    assert_eq!(ids(&s), ["none"], "settled, though one mark is still null");
    // Settled with nothing to give: unchanged, never offered again.
    let both = [marks("none", vec![None; 5]), marks("gone", vec![Some(1.0)])].concat();
    assert!(s.settle_archive_marks(&both, 8).unwrap().is_empty(), "an unknown id changes nothing");
    assert!(ids(&s).is_empty());
    assert_eq!(s.trade("none").unwrap().unwrap().markouts_bps, vec![None; 5]);
}

/// What serde_json reads, as `row_to_fill` and `trades_with_curves` take it.
fn serde_points(text: &str) -> Option<Vec<Option<f64>>> {
    serde_json::from_str(text).ok()
}

fn bits(v: &[Option<f64>]) -> Vec<Option<u64>> {
    v.iter().map(|v| v.map(f64::to_bits)).collect()
}

/// The scans' reader gives serde_json's values bit for bit, whichever float
/// parser serde_json was built with (`cargo test -p mpamm-store` builds it
/// without `float_roundtrip`, a workspace test run with it): full-precision
/// markouts as aging stores them, rounded curve points, and every text
/// serde_json reads differently or refuses.
#[test]
fn stored_points_read_as_serde_json_reads_them() {
    let mut texts: Vec<String> = [
        "[]",
        "[null]",
        "[-0.0]",
        "[0]",
        "[-0]",
        "[0.0,null,-3.59,1.81,null]",
        "[1e-7,2.5e+300,1E5,-4.5e-3]",
        "[1e22]",
        "[1e23]",
        "[1.0e22,9007199254740992,9007199254740993]",
        "[123456789012345678901234567890]",
        "[0.1,0.2,0.30000000000000004]",
        "[-3.5912345678901234,12.345678901234567,0.000001234]",
        "[1,2,3,4,5,6,7]",
        "[1,2]",
        "[1e400]",
        "[1e-400]",
        "[ 1, 2 ]",
        "[1,]",
        "[01]",
        "[1.]",
        "[-]",
        "[1e]",
        "[+1]",
        "[true]",
        "[nul]",
        "[1] ",
        "null",
        "",
        "x",
        "[1.5,null]x",
        "[[1]]",
    ]
    .map(str::to_string)
    .to_vec();
    // As aging writes them: full-precision markouts, any magnitude.
    let mut x = 0x9E37_79B9_7F4A_7C15u64;
    for _ in 0..4000 {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        let unit = (x >> 11) as f64 / (1u64 << 53) as f64;
        let v = (unit - 0.5) * 10f64.powi((x % 40) as i32 - 20);
        let rounded = (v * 100.0).round() / 100.0;
        texts.push(serde_json::to_string(&[Some(v), None, Some(rounded), Some(f64::from_bits(x) % 1e6)]).unwrap());
    }
    for text in &texts {
        let want = serde_points(text);
        let mut markouts = [None; 5];
        let len = read_points(text, &mut markouts);
        let mut five = want.clone().unwrap_or_default();
        five.resize(5, None);
        five.truncate(5);
        assert_eq!(bits(&markouts), bits(&five), "{text}");
        assert_eq!(len, want.as_ref().map(Vec::len), "{text}");
        let mut curve = [Some(7.0); CURVE_POINTS];
        let n = read_points(text, &mut curve);
        if let (Some(n), Some(want)) = (n, &want) {
            let n = n.min(CURVE_POINTS);
            assert_eq!(bits(&curve[..n]), bits(&want[..n]), "{text}");
        }
    }
}

/// A leaderboard scan's row, owned: id, ts, venue, market, category, pool,
/// taker, USD and markouts.
type Scanned = (String, f64, String, String, FillCategory, String, String, f64, Vec<Option<f64>>);

fn scanned(s: &Store, from: f64, to: f64) -> Vec<Scanned> {
    let mut out = Vec::new();
    s.scan_leaderboard_rows(from, to, |r| {
        let markouts = r.markouts_bps.to_vec();
        out.push((
            r.id.into(),
            r.ts,
            r.venue_id.into(),
            r.market.into(),
            r.category,
            r.pool.into(),
            r.to.into(),
            r.usd,
            markouts,
        ));
    })
    .unwrap();
    out
}

/// The scans read what the full readers read, row for row and in their
/// order: the leaderboard's without approximate prices, the curves' with
/// every trade and its stored curve.
#[test]
fn scans_read_the_rows_the_full_readers_do() {
    let mut s = Store::memory().unwrap();
    let mut trades: Vec<Fill> = (0..12u64)
        .map(|i| at(if i % 2 == 0 { "poe" } else { "btr" }, 12 - i, (i % 3) as u32, 1000 + i / 4, 10 + i / 4))
        .collect();
    trades[1].px_approx = true;
    trades[2].category = FillCategory::CexDex;
    trades[3].side = Side::Buy;
    trades[4].markouts_bps = vec![Some(-3.5912345678901234), None, Some(0.25), Some(1e-7), Some(2.0), Some(9.0)];
    trades[5].markouts_bps = vec![Some(1.0)];
    s.insert_trades(&trades, |t| utc_day(t.ts)).unwrap();
    s.set_curve(&trades[0].id, &[0.5; 14]).unwrap();
    s.set_curve(&trades[1].id, &[-1.25; 14]).unwrap();
    s.conn().execute("UPDATE trades SET curve_bps = '[1,null]' WHERE id = ?1", [&trades[2].id]).unwrap();
    s.conn().execute("UPDATE trades SET curve_bps = 'not json' WHERE id = ?1", [&trades[3].id]).unwrap();
    s.conn().execute("UPDATE trades SET markouts_bps = '[1, 2]' WHERE id = ?1", [&trades[6].id]).unwrap();

    for (from, to) in [(0.0, f64::MAX), (11_000.0, 12_000.0), (11_000.0, 11_000.0)] {
        let full: Vec<Fill> = s.trades_oldest_first(from, to).unwrap().into_iter().filter(|f| !f.px_approx).collect();
        let want: Vec<_> = full
            .iter()
            .map(|f| {
                let mut m = f.markouts_bps.clone();
                m.resize(5, None);
                m.truncate(5);
                (
                    f.id.clone(),
                    f.ts,
                    f.venue_id.clone(),
                    f.market.clone(),
                    f.category,
                    f.pool.clone(),
                    f.to.clone(),
                    f.usd,
                    m,
                )
            })
            .collect();
        assert_eq!(scanned(&s, from, to), want, "[{from}, {to})");

        let mut curves = Vec::new();
        s.scan_curve_rows(from, to, |r| {
            curves.push((
                r.ts,
                r.venue_id.to_string(),
                r.market.to_string(),
                r.category,
                r.side,
                r.pool.to_string(),
                r.usd,
                r.tx_hash.to_string(),
                r.px_approx,
                r.curve.map(<[_]>::to_vec),
            ));
        })
        .unwrap();
        let want: Vec<_> = s
            .trades_with_curves(from, to)
            .unwrap()
            .into_iter()
            .map(|(f, c)| (f.ts, f.venue_id, f.market, f.category, f.side, f.pool, f.usd, f.tx_hash, f.px_approx, c))
            .collect();
        assert_eq!(curves, want, "[{from}, {to})");
    }
    assert_eq!(scanned(&s, 0.0, f64::MAX).len(), 11, "the approximate price is left out");
}

#[test]
fn trades_by_ids_reads_every_chunk_and_skips_unknown_ids() {
    let many: Vec<Fill> = (0..1203u64).map(|i| at("poe", i + 1, 0, 10 + i, 10)).collect();
    let s = stored(&many);
    let mut ids: Vec<String> = many.iter().rev().map(|f| f.id.clone()).collect();
    ids.insert(600, "poe-0xnone-0".into());
    let mut got = s.trades_by_ids(&ids).unwrap();
    got.sort_by(|a, b| a.id.cmp(&b.id));
    let mut want = s.trades_oldest_first(0.0, f64::MAX).unwrap();
    want.sort_by(|a, b| a.id.cmp(&b.id));
    assert_eq!(got, want);
    assert!(s.trades_by_ids(&[]).unwrap().is_empty());
}

/// A leaderboard's scan and its lookups by id see one database, whatever
/// the writer commits between them.
#[test]
fn a_read_snapshot_holds_one_view_across_reads() {
    let dir = std::env::temp_dir().join(format!("mpamm-store-snapshot-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("mpamm.db");
    let mut w = Store::open(&path).unwrap();
    w.commit_block(&block(1, DAY1, vec![fill("a", "poe", 1.0, 1)])).unwrap();
    let r = Store::open_readonly(&path).unwrap();
    let (before, during, marks) = r
        .read_snapshot(|s| {
            let before = scanned(s, 0.0, f64::MAX).len();
            w.commit_block(&block(2, DAY1, vec![fill("b", "poe", 1.0, 2)])).unwrap();
            w.set_markouts("a", &[Some(4.0), None, None, None, None]).unwrap();
            let during = scanned(s, 0.0, f64::MAX).len();
            Ok((before, during, s.trades_by_ids(&["a".into()])?[0].markouts_bps.clone()))
        })
        .unwrap();
    assert_eq!((before, during), (1, 1));
    assert_eq!(marks, vec![None; 5], "the lookup saw the scan's markouts");
    assert_eq!(scanned(&r, 0.0, f64::MAX).len(), 2, "the next read sees the commit");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The analytics windows read a range of the `ts` index, in time order: the
/// only temporary B-tree sorts the trades sharing a timestamp by id (`LAST
/// TERM`), each run as the scan passes it, never a whole 30-day window.
#[test]
fn analytics_scans_sort_only_within_a_timestamp() {
    let s = Store::memory().unwrap();
    for sql in [LEADERBOARD_SCAN, CURVE_SCAN] {
        let mut stmt = s.conn().prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let plan: Vec<String> =
            stmt.query_map(params![0.0, 1.0], |r| r.get(3)).unwrap().collect::<std::result::Result<_, _>>().unwrap();
        let range = |p: &String| p.starts_with("SEARCH trades USING INDEX") && p.contains("(ts>? AND ts<?)");
        assert!(plan.iter().any(range), "{plan:?}");
        let mut sorts = plan.iter().filter(|p| p.contains("TEMP B-TREE"));
        assert!(sorts.all(|p| p == "USE TEMP B-TREE FOR LAST TERM OF ORDER BY"), "{plan:?}");
    }
}
