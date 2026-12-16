//! SQLite store (docs/architecture.md → Store): every trade kept, daily
//! volume and gas, the commit cursor, applied revisions and venue state.
//!
//! The one rule everything relies on: a final block's trades, the volume
//! they add, its gas and the cursor are written in ONE transaction, in
//! strict block order. A crash leaves either all of a block or none of it,
//! and a restart resumes exactly at the cursor. Trades insert by id, and
//! volume grows only by trades actually inserted, so replaying a block that
//! is already stored can never double-count it.
//!
//! One writer (the pipeline, through `writer::Writer`); readers open their
//! own read-only connections, which WAL lets run beside the writer.

pub mod history;
pub mod writer;

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use mpamm_types::{
    fill_log_index, utc_day, DailyVolume, Fill, FillCategory, FillCursor, FillFilter, GasDay, Side, TimeSource,
    VenueDaily, VenueGasDaily, CURVE_OFFSETS_S,
};
use rusqlite::{params, types::Value, Connection, OpenFlags, OptionalExtension, Transaction};

/// Bumped only for a structural change no additive migration can express.
pub const SCHEMA_VERSION: &str = "1";
/// The commit cursor's name in `cursors`.
pub const FINAL_CURSOR: &str = "final";

#[derive(Debug)]
pub enum StoreError {
    Sqlite(rusqlite::Error),
    /// A block arrived out of order: commits must be strictly sequential.
    OutOfOrder {
        cursor: u64,
        got: u64,
    },
    /// The database was written by an incompatible schema.
    Schema(String),
    /// A gas repair's day isn't committed through its last block yet.
    Uncommitted {
        cursor: Option<u64>,
        need: u64,
    },
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::Sqlite(e) => write!(f, "sqlite: {e}"),
            StoreError::OutOfOrder { cursor, got } => write!(f, "block {got} committed after cursor {cursor}"),
            StoreError::Schema(m) => write!(f, "schema: {m}"),
            StoreError::Uncommitted { cursor, need } => match cursor {
                Some(c) => write!(f, "block {need} is not committed yet (cursor {c})"),
                None => write!(f, "block {need} is not committed yet (no cursor)"),
            },
        }
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError::Sqlite(e)
    }
}

pub type Result<T> = std::result::Result<T, StoreError>;

/// A trade's markout curve: TAKER-signed bps at each offset.
pub type Curve = Vec<Option<f64>>;

/// How a day's gas figure was obtained.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GasMethod {
    /// Every transaction costed from the ring or full blocks.
    Exact,
    /// Today's sampled estimate (migrated days before the cutover).
    Estimate,
    /// A day holding both (the cutover day).
    Mixed,
}

impl GasMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            GasMethod::Exact => "exact",
            GasMethod::Estimate => "estimate",
            GasMethod::Mixed => "mixed",
        }
    }

    fn parse(s: &str) -> GasMethod {
        match s {
            "exact" => GasMethod::Exact,
            "estimate" => GasMethod::Estimate,
            _ => GasMethod::Mixed,
        }
    }
}

/// A venue-day whose gas is an estimate or mixed: (day, venue, method).
pub type NotExact = (String, String, GasMethod);

/// Gas a venue spent in one block, for its day.
#[derive(Debug, Clone, PartialEq)]
pub struct GasAccrual {
    pub venue_id: String,
    pub mon: f64,
    pub txs: u64,
}

/// Everything one final block writes.
#[derive(Debug, Clone, Default)]
pub struct BlockCommit {
    pub number: u64,
    /// Ethereum block hash, `0x`-hex.
    pub hash: String,
    /// Block timestamp (seconds): the day bucket.
    pub timestamp: u64,
    pub trades: Vec<Fill>,
    pub gas: Vec<GasAccrual>,
    /// Durable venue state set while decoding this block (venue, key, value).
    pub state: Vec<(String, String, String)>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Committed {
    /// Ids inserted by this commit (a replayed block inserts none).
    pub inserted: Vec<String>,
    pub duplicates: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cursor {
    pub block: u64,
    pub hash: Option<String>,
}

/// Daily volume as of one commit: the days hold exactly the blocks through
/// `cursor`, so a block above it is one they don't hold yet.
#[derive(Debug, Clone, PartialEq)]
pub struct VolumeSnapshot {
    /// The commit cursor; 0 before any block is committed.
    pub cursor: u64,
    /// As `volume_days` reads them.
    pub days: Vec<DailyVolume>,
    /// The days a migrated history flagged partial (`day_meta`): a day a
    /// block opens is partial if it is one of them or today.
    pub meta_partial: BTreeSet<String>,
}

/// Daily gas as of one commit, as `VolumeSnapshot` is volume.
#[derive(Debug, Clone, PartialEq)]
pub struct GasSnapshot {
    /// The commit cursor; 0 before any block is committed.
    pub cursor: u64,
    /// As `gas_days` reads them.
    pub days: Vec<GasDay>,
}

/// One trade as the leaderboard reads it (`Store::scan_leaderboard_rows`),
/// borrowed from the row being stepped: a window's scan allocates nothing
/// per trade.
#[derive(Debug, Clone, Copy)]
pub struct LeaderboardScanRow<'a> {
    pub id: &'a str,
    pub ts: f64,
    pub venue_id: &'a str,
    pub market: &'a str,
    pub category: FillCategory,
    pub pool: &'a str,
    pub to: &'a str,
    pub usd: f64,
    /// `Fill::markouts_bps` as `row_to_fill` reads it, its first five
    /// (`None` past its end).
    pub markouts_bps: [Option<f64>; 5],
}

/// One trade as the markout curves read it (`Store::scan_curve_rows`),
/// borrowed likewise.
#[derive(Debug, Clone, Copy)]
pub struct CurveScanRow<'a> {
    pub ts: f64,
    pub venue_id: &'a str,
    pub market: &'a str,
    pub category: FillCategory,
    pub side: Side,
    pub pool: &'a str,
    pub usd: f64,
    pub tx_hash: &'a str,
    pub px_approx: bool,
    /// The stored curve as `trades_with_curves` reads it, cut after one point
    /// more than there are offsets (longer, it is incomplete either way).
    pub curve: Option<&'a [Option<f64>]>,
}

/// The most curve points a scan hands over.
const CURVE_POINTS: usize = CURVE_OFFSETS_S.len() + 1;

pub struct Store {
    conn: Connection,
}

/// The columns `row_to_fill` reads, in its order.
const FILL_COLUMNS: &str = "id, venue_id, market, side, category, usd, base_amount, exec_px, px_approx, tx_hash, \
                            to_label, router, pool, block_number, ts, time_source, markouts_bps";
/// The leaderboard's window: `trades_oldest_first`'s, in its order (time,
/// then id: it breaks volume ties), exact prices only. The `ts` index
/// answers it in time order, so only the trades sharing a timestamp are
/// sorted, as they stream.
const LEADERBOARD_SCAN: &str = "SELECT id, ts, venue_id, market, category, pool, to_label, usd, markouts_bps
     FROM trades WHERE ts >= ?1 AND ts < ?2 AND px_approx = 0 ORDER BY ts, id";
/// The markout curves' window: `trades_with_curves`'s, in its order (runs of
/// one timestamp hold whole transactions).
const CURVE_SCAN: &str = "SELECT ts, venue_id, market, category, side, pool, usd, tx_hash, px_approx, curve_bps
     FROM trades WHERE ts >= ?1 AND ts < ?2 ORDER BY ts, id";
/// `fill_log_index` in SQL: the id's trailing digits, 0 when none.
const TRADE_LOG_INDEX: &str = "CAST(substr(id, length(rtrim(id, '0123456789')) + 1) AS INTEGER)";
/// `FillCursor::cmp_desc` in SQL (today's `FILL_ORDER_DESC`): `ts` is the
/// block second for every block read over RPC, and Monad lands several
/// blocks a second, so `ts` alone left them in arbitrary order.
const TRADE_ORDER_DESC: &str =
    "ts DESC, block_number DESC, CAST(substr(id, length(rtrim(id, '0123456789')) + 1) AS INTEGER) DESC, id DESC";
/// `trades_big_order`'s WHERE, word for word, and its floor. SQLite takes a
/// partial index only for a query that states that term exactly: `usd >= ?`
/// bound to 100,000 doesn't prove `usd >= 10000.0` to it, so a size filter
/// at or above the floor states the floor too.
const BIG_TRADE: &str = "usd >= 10000.0";
const BIG_TRADE_USD: f64 = 10_000.0;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cursors (
  name  TEXT PRIMARY KEY,
  block INTEGER NOT NULL,
  hash  TEXT
);
-- Every trade, kept forever. ts: epoch ms (fractional when it is the
-- proposal time); utc_day: the block timestamp's day, the volume bucket.
CREATE TABLE IF NOT EXISTS trades (
  id           TEXT PRIMARY KEY,
  venue_id     TEXT NOT NULL,
  market       TEXT NOT NULL,
  side         TEXT NOT NULL,
  category     TEXT NOT NULL,
  usd          REAL NOT NULL,
  base_amount  REAL NOT NULL,
  exec_px      REAL NOT NULL,
  px_approx    INTEGER NOT NULL DEFAULT 0,
  tx_hash      TEXT NOT NULL,
  to_label     TEXT NOT NULL,
  router       TEXT,
  pool         TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  ts           REAL NOT NULL,
  time_source  TEXT NOT NULL,
  utc_day      TEXT NOT NULL,
  markouts_bps TEXT NOT NULL,
  curve_bps    TEXT
);
CREATE INDEX IF NOT EXISTS trades_ts ON trades (ts);
-- Chain order (`TRADE_ORDER_DESC`): the tape and /api/fills pages.
CREATE INDEX IF NOT EXISTS trades_order
  ON trades (ts, block_number, CAST(substr(id, length(rtrim(id, '0123456789')) + 1) AS INTEGER), id);
-- The same order over trades of $10,000 and up (`BIG_TRADE`): a /api/fills
-- size filter pages through these instead of every trade in the window.
CREATE INDEX IF NOT EXISTS trades_big_order
  ON trades (ts, block_number, CAST(substr(id, length(rtrim(id, '0123456789')) + 1) AS INTEGER), id)
  WHERE usd >= 10000.0;
CREATE INDEX IF NOT EXISTS trades_venue_ts ON trades (venue_id, ts);
CREATE INDEX IF NOT EXISTS trades_venue_block ON trades (venue_id, block_number);
CREATE INDEX IF NOT EXISTS trades_day_venue ON trades (utc_day, venue_id);
CREATE TABLE IF NOT EXISTS daily_volume (
  utc_day  TEXT NOT NULL,
  venue_id TEXT NOT NULL,
  usd      REAL NOT NULL DEFAULT 0,
  swaps    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (utc_day, venue_id)
) WITHOUT ROWID;
-- Days a migrated history marks partial (a venue's first or last day).
CREATE TABLE IF NOT EXISTS day_meta (
  utc_day TEXT PRIMARY KEY,
  partial INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS daily_gas (
  utc_day  TEXT NOT NULL,
  venue_id TEXT NOT NULL,
  mon      REAL NOT NULL DEFAULT 0,
  txs      INTEGER NOT NULL DEFAULT 0,
  method   TEXT NOT NULL,
  PRIMARY KEY (utc_day, venue_id)
) WITHOUT ROWID;
-- One-shot history and gas repairs, each applied once per database.
CREATE TABLE IF NOT EXISTS revisions (
  venue_id   TEXT NOT NULL,
  kind       TEXT NOT NULL,
  id         TEXT NOT NULL,
  applied_ms INTEGER NOT NULL,
  PRIMARY KEY (venue_id, kind, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS venue_state (
  venue_id TEXT NOT NULL,
  key      TEXT NOT NULL,
  value    TEXT NOT NULL,
  PRIMARY KEY (venue_id, key)
) WITHOUT ROWID;
-- Trades the exchanges' archives have answered for (markouts after the
-- fact), whatever marks they gave: never offered to them again.
CREATE TABLE IF NOT EXISTS archive_marks (
  id         TEXT PRIMARY KEY,
  settled_ms INTEGER NOT NULL
) WITHOUT ROWID;
"#;

/// Temporary B-trees in memory, never in a temp file (the analytics scans
/// sort each timestamp's trades by id). The page cache stays at SQLite's
/// 2 MiB: under WAL a connection drops its cache when it starts a read after
/// another one committed, and the writer commits every block, so no rebuild
/// would start with a bigger one warm.
fn tune(conn: &Connection) -> Result<()> {
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    Ok(())
}

fn side_str(s: Side) -> &'static str {
    match s {
        Side::Buy => "buy",
        Side::Sell => "sell",
    }
}

fn time_source_str(t: Option<TimeSource>) -> &'static str {
    match t {
        Some(TimeSource::Block) => "block",
        Some(TimeSource::Migrated) => "migrated",
        Some(TimeSource::Proposal) | None => "proposal",
    }
}

fn parse_time_source(s: &str) -> TimeSource {
    match s {
        "block" => TimeSource::Block,
        "migrated" => TimeSource::Migrated,
        _ => TimeSource::Proposal,
    }
}

impl Store {
    /// Opens (creating) the database for writing and applies the schema.
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        // Durable against a crash of the process; a power loss can drop the
        // last commits, and then the cursor drops with them.
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "journal_size_limit", 64 * 1024 * 1024)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        tune(&conn)?;
        let store = Self { conn };
        store.migrate()?;
        Ok(store)
    }

    /// A read-only connection (any number, beside the writer).
    pub fn open_readonly(path: &Path) -> Result<Self> {
        let conn =
            Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        tune(&conn)?;
        Ok(Self { conn })
    }

    /// An in-memory store, for tests.
    pub fn memory() -> Result<Self> {
        let store = Self { conn: Connection::open_in_memory()? };
        store.migrate()?;
        Ok(store)
    }

    fn migrate(&self) -> Result<()> {
        self.conn.execute_batch("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);")?;
        match self.meta("schema_version")? {
            Some(v) if v != SCHEMA_VERSION => {
                return Err(StoreError::Schema(format!("database has schema {v}, this build {SCHEMA_VERSION}")))
            }
            _ => {}
        }
        self.conn.execute_batch(SCHEMA)?;
        history::migrate(&self.conn)?;
        self.set_meta("schema_version", SCHEMA_VERSION)?;
        Ok(())
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn meta(&self, key: &str) -> Result<Option<String>> {
        Ok(self.conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0)).optional()?)
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn cursor(&self, name: &str) -> Result<Option<Cursor>> {
        Ok(self
            .conn
            .query_row("SELECT block, hash FROM cursors WHERE name = ?1", [name], |r| {
                Ok(Cursor { block: r.get::<_, i64>(0)? as u64, hash: r.get(1)? })
            })
            .optional()?)
    }

    /// Sets a cursor outside a block commit (migration, an operator reset).
    pub fn set_cursor(&self, name: &str, block: u64, hash: Option<&str>) -> Result<()> {
        self.conn.execute(
            "INSERT INTO cursors (name, block, hash) VALUES (?1, ?2, ?3)
             ON CONFLICT(name) DO UPDATE SET block = excluded.block, hash = excluded.hash",
            params![name, block as i64, hash],
        )?;
        Ok(())
    }

    /// Writes one final block: its trades (by id), the volume they add, its
    /// gas, venue state and the cursor, in one transaction. Blocks must come
    /// in order: the first commit sets the cursor, each later one must be the
    /// cursor + 1.
    pub fn commit_block(&mut self, c: &BlockCommit) -> Result<Committed> {
        let tx = self.conn.transaction()?;
        let cursor: Option<i64> =
            tx.query_row("SELECT block FROM cursors WHERE name = ?1", [FINAL_CURSOR], |r| r.get(0)).optional()?;
        if let Some(cur) = cursor {
            if c.number as i64 != cur + 1 {
                return Err(StoreError::OutOfOrder { cursor: cur as u64, got: c.number });
            }
        }
        let day = utc_day(c.timestamp as f64 * 1000.0);
        let committed = insert_trades(&tx, &c.trades, &day)?;
        for g in &c.gas {
            add_gas(&tx, &day, &g.venue_id, g.mon, g.txs, GasMethod::Exact)?;
        }
        for (venue, key, value) in &c.state {
            tx.execute(
                "INSERT INTO venue_state (venue_id, key, value) VALUES (?1, ?2, ?3)
                 ON CONFLICT(venue_id, key) DO UPDATE SET value = excluded.value",
                params![venue, key, value],
            )?;
        }
        tx.execute(
            "INSERT INTO cursors (name, block, hash) VALUES (?1, ?2, ?3)
             ON CONFLICT(name) DO UPDATE SET block = excluded.block, hash = excluded.hash",
            params![FINAL_CURSOR, c.number as i64, c.hash],
        )?;
        tx.commit()?;
        Ok(committed)
    }

    /// Inserts trades outside the block pipeline (migration, history scans),
    /// adding to volume only what is new. `day_of` gives each trade's bucket.
    pub fn insert_trades(&mut self, trades: &[Fill], day_of: impl Fn(&Fill) -> String) -> Result<Committed> {
        let tx = self.conn.transaction()?;
        let mut all = Committed::default();
        for t in trades {
            let c = insert_trades(&tx, std::slice::from_ref(t), &day_of(t))?;
            all.inserted.extend(c.inserted);
            all.duplicates += c.duplicates;
        }
        tx.commit()?;
        Ok(all)
    }

    /// Imports trades as they are (migration): no volume is added, since a
    /// migrated history brings its own daily totals. Keeps an existing row.
    pub fn import_trades(&mut self, trades: &[(Fill, String, Option<String>)]) -> Result<usize> {
        let tx = self.conn.transaction()?;
        let mut n = 0;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT OR IGNORE INTO trades (id, venue_id, market, side, category, usd, base_amount, exec_px, px_approx,
                    tx_hash, to_label, router, pool, block_number, ts, time_source, utc_day, markouts_bps, curve_bps)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
            )?;
            for (t, day, curve) in trades {
                n += stmt.execute(params![
                    t.id,
                    t.venue_id,
                    t.market,
                    side_str(t.side),
                    t.category.as_str(),
                    t.usd,
                    t.base_amount,
                    t.exec_px,
                    t.px_approx as i64,
                    t.tx_hash,
                    t.to,
                    t.router,
                    t.pool,
                    t.block_number as i64,
                    t.ts,
                    time_source_str(t.time_source),
                    day,
                    serde_json::to_string(&t.markouts_bps).expect("markouts serialize"),
                    curve,
                ])?;
            }
        }
        tx.commit()?;
        Ok(n)
    }

    /// Sets a day's volume for a venue (migration of closed days).
    pub fn set_volume(&self, day: &str, venue: &str, v: VenueDaily) -> Result<()> {
        self.conn.execute(
            "INSERT INTO daily_volume (utc_day, venue_id, usd, swaps) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(utc_day, venue_id) DO UPDATE SET usd = excluded.usd, swaps = excluded.swaps",
            params![day, venue, v.usd, v.swaps as i64],
        )?;
        Ok(())
    }

    /// Sets a day's gas for a venue with its method (migration).
    pub fn set_gas(&self, day: &str, venue: &str, g: VenueGasDaily, method: GasMethod) -> Result<()> {
        self.conn.execute(
            "INSERT INTO daily_gas (utc_day, venue_id, mon, txs, method) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(utc_day, venue_id) DO UPDATE SET mon = excluded.mon, txs = excluded.txs, method = excluded.method",
            params![day, venue, g.mon, g.txs as i64, method.as_str()],
        )?;
        Ok(())
    }

    pub fn set_partial_day(&self, day: &str, partial: bool) -> Result<()> {
        self.conn.execute(
            "INSERT INTO day_meta (utc_day, partial) VALUES (?1, ?2)
             ON CONFLICT(utc_day) DO UPDATE SET partial = excluded.partial",
            params![day, partial as i64],
        )?;
        Ok(())
    }

    /// Daily volume, oldest first. `today` is marked partial, as are days a
    /// migrated history flagged.
    pub fn volume_days(&self, today: &str) -> Result<Vec<DailyVolume>> {
        let mut days: BTreeMap<String, DailyVolume> = BTreeMap::new();
        let mut stmt = self.conn.prepare("SELECT utc_day, venue_id, usd, swaps FROM daily_volume ORDER BY utc_day")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, f64>(2)?, r.get::<_, i64>(3)?))
        })?;
        for row in rows {
            let (day, venue, usd, swaps) = row?;
            days.entry(day.clone())
                .or_insert_with(|| DailyVolume { utc_day: day, by_venue: BTreeMap::new(), partial: false })
                .by_venue
                .insert(venue, VenueDaily { usd, swaps: swaps as u64 });
        }
        for day in self.meta_partial_days()? {
            if let Some(d) = days.get_mut(&day) {
                d.partial = true;
            }
        }
        if let Some(d) = days.get_mut(today) {
            d.partial = true;
        }
        Ok(days.into_values().collect())
    }

    /// The days a migrated history flagged partial (`day_meta`).
    fn meta_partial_days(&self) -> Result<BTreeSet<String>> {
        let mut stmt = self.conn.prepare("SELECT utc_day FROM day_meta WHERE partial != 0")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// `f`'s reads with the commit cursor (0 before any) they hold through:
    /// one read transaction, so one WAL snapshot, and a block the writer
    /// commits meanwhile is in neither. Read apart, the two disagree whenever
    /// a commit lands between them.
    pub fn with_cursor<T>(&self, f: impl FnOnce(&Store) -> Result<T>) -> Result<(u64, T)> {
        let _snapshot = self.conn.unchecked_transaction()?;
        let cursor = self.cursor(FINAL_CURSOR)?.map_or(0, |c| c.block);
        Ok((cursor, f(self)?))
    }

    /// `volume_days` with the cursor it holds.
    pub fn volume_snapshot(&self, today: &str) -> Result<VolumeSnapshot> {
        let (cursor, (days, meta_partial)) =
            self.with_cursor(|s| Ok((s.volume_days(today)?, s.meta_partial_days()?)))?;
        Ok(VolumeSnapshot { cursor, days, meta_partial })
    }

    /// `gas_days` with the cursor it holds.
    pub fn gas_snapshot(&self, today: &str) -> Result<GasSnapshot> {
        let (cursor, (days, _)) = self.with_cursor(|s| s.gas_days(today))?;
        Ok(GasSnapshot { cursor, days })
    }

    /// Daily gas, oldest first, each day naming its venues that are not exact
    /// (`GasDay::approx`), and those venue-days with their method.
    pub fn gas_days(&self, today: &str) -> Result<(Vec<GasDay>, Vec<NotExact>)> {
        let mut days: BTreeMap<String, GasDay> = BTreeMap::new();
        let mut methods = Vec::new();
        let mut stmt = self
            .conn
            .prepare("SELECT utc_day, venue_id, mon, txs, method FROM daily_gas ORDER BY utc_day, venue_id")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, f64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?;
        for row in rows {
            let (day, venue, mon, txs, method) = row?;
            let method = GasMethod::parse(&method);
            let d = days.entry(day.clone()).or_insert_with(|| GasDay {
                utc_day: day.clone(),
                by_venue: BTreeMap::new(),
                partial: day == today,
                approx: Vec::new(),
            });
            if method != GasMethod::Exact {
                d.approx.push(venue.clone());
                methods.push((day, venue.clone(), method));
            }
            d.by_venue.insert(venue, VenueGasDaily { mon, txs: txs as u64 });
        }
        Ok((days.into_values().collect(), methods))
    }

    /// Trades with `ts` in [from_ms, to_ms), newest first in chain order (ts,
    /// block, log index, id: `FillCursor::cmp_desc`), at most `limit`.
    /// `before` is a keyset cursor: only trades strictly older than that
    /// position (its row need not exist).
    pub fn trades_between(
        &self,
        from_ms: f64,
        to_ms: f64,
        limit: usize,
        before: Option<&FillCursor>,
    ) -> Result<Vec<Fill>> {
        self.trades_filtered(from_ms, to_ms, limit, before, &FillFilter::default())
    }

    /// `trades_between`, keeping only the trades `filter` keeps: the same
    /// order and cursor under every filter, so a filtered tape pages as the
    /// whole one does.
    pub fn trades_filtered(
        &self,
        from_ms: f64,
        to_ms: f64,
        limit: usize,
        before: Option<&FillCursor>,
        filter: &FillFilter,
    ) -> Result<Vec<Fill>> {
        let (sql, args) = trades_query(from_ms, to_ms, limit, before, filter);
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args), row_to_fill)?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Trades with `ts` in [from_ms, to_ms), oldest first by (ts, id): the
    /// order today's analytics pages them in, which decides their ties.
    pub fn trades_oldest_first(&self, from_ms: f64, to_ms: f64) -> Result<Vec<Fill>> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {FILL_COLUMNS} FROM trades WHERE ts >= ?1 AND ts < ?2 ORDER BY ts, id"))?;
        let rows = stmt.query_map(params![from_ms, to_ms], row_to_fill)?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Trades with `ts` in [from_ms, to_ms), each with its stored curve
    /// (TAKER-signed bps at each offset; `None` until taken).
    pub fn trades_with_curves(&self, from_ms: f64, to_ms: f64) -> Result<Vec<(Fill, Option<Curve>)>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, venue_id, market, side, category, usd, base_amount, exec_px, px_approx, tx_hash, to_label,
                    router, pool, block_number, ts, time_source, markouts_bps, curve_bps
             FROM trades WHERE ts >= ?1 AND ts < ?2 ORDER BY ts, id",
        )?;
        let rows = stmt.query_map(params![from_ms, to_ms], |r| {
            let curve: Option<String> = r.get(17)?;
            Ok((row_to_fill(r)?, curve.and_then(|c| serde_json::from_str(&c).ok())))
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Runs `f`'s reads in one read transaction: under WAL they all see the
    /// database as of the first one, whatever commits land in between (a
    /// leaderboard's scan and the fills it then looks up by id agree).
    pub fn read_snapshot<T>(&self, f: impl FnOnce(&Store) -> Result<T>) -> Result<T> {
        let tx = self.conn.unchecked_transaction()?;
        let out = f(self)?;
        tx.commit()?;
        Ok(out)
    }

    /// `trades_oldest_first` as the leaderboard reads it: exact prices only,
    /// the columns it aggregates, each row handed to `f` borrowed (no `Fill`
    /// or string is built per trade).
    pub fn scan_leaderboard_rows(
        &self,
        from_ms: f64,
        to_ms: f64,
        mut f: impl FnMut(LeaderboardScanRow<'_>),
    ) -> Result<()> {
        let mut stmt = self.conn.prepare_cached(LEADERBOARD_SCAN)?;
        let mut rows = stmt.query(params![from_ms, to_ms])?;
        while let Some(r) = rows.next()? {
            let mut markouts_bps = [None; 5];
            read_points(text(r, 8)?, &mut markouts_bps);
            f(LeaderboardScanRow {
                id: text(r, 0)?,
                ts: r.get(1)?,
                venue_id: text(r, 2)?,
                market: text(r, 3)?,
                category: FillCategory::parse(text(r, 4)?).unwrap_or(FillCategory::Unknown),
                pool: text(r, 5)?,
                to: text(r, 6)?,
                usd: r.get(7)?,
                markouts_bps,
            });
        }
        Ok(())
    }

    /// `trades_with_curves` as the markout curves read it, each row handed to
    /// `f` borrowed. Every trade of the window comes, approximate prices and
    /// trades without a curve too: they are legs of their transaction's route
    /// and count in coverage.
    pub fn scan_curve_rows(&self, from_ms: f64, to_ms: f64, mut f: impl FnMut(CurveScanRow<'_>)) -> Result<()> {
        let mut stmt = self.conn.prepare_cached(CURVE_SCAN)?;
        let mut rows = stmt.query(params![from_ms, to_ms])?;
        let mut points = [None; CURVE_POINTS];
        while let Some(r) = rows.next()? {
            let curve = match r.get_ref(9)?.as_str_or_null().map_err(rusqlite::Error::from)? {
                Some(json) => read_points(json, &mut points).map(|n| &points[..n.min(CURVE_POINTS)]),
                None => None,
            };
            f(CurveScanRow {
                ts: r.get(0)?,
                venue_id: text(r, 1)?,
                market: text(r, 2)?,
                category: FillCategory::parse(text(r, 3)?).unwrap_or(FillCategory::Unknown),
                side: if text(r, 4)? == "sell" { Side::Sell } else { Side::Buy },
                pool: text(r, 5)?,
                usd: r.get(6)?,
                tx_hash: text(r, 7)?,
                px_approx: r.get::<_, i64>(8)? != 0,
                curve,
            });
        }
        Ok(())
    }

    /// The trades with these ids, in no particular order; an id with no
    /// trade is left out.
    pub fn trades_by_ids(&self, ids: &[String]) -> Result<Vec<Fill>> {
        let mut out = Vec::with_capacity(ids.len());
        for chunk in ids.chunks(500) {
            let marks = vec!["?"; chunk.len()].join(",");
            let mut stmt = self.conn.prepare(&format!("SELECT {FILL_COLUMNS} FROM trades WHERE id IN ({marks})"))?;
            for f in stmt.query_map(rusqlite::params_from_iter(chunk), row_to_fill)? {
                out.push(f?);
            }
        }
        Ok(out)
    }

    pub fn trade(&self, id: &str) -> Result<Option<Fill>> {
        Ok(self
            .conn
            .query_row(
                "SELECT id, venue_id, market, side, category, usd, base_amount, exec_px, px_approx, tx_hash, to_label,
                        router, pool, block_number, ts, time_source, markouts_bps FROM trades WHERE id = ?1",
                [id],
                row_to_fill,
            )
            .optional()?)
    }

    /// Writes a trade's markouts (as horizons age).
    pub fn set_markouts(&self, id: &str, markouts: &[Option<f64>]) -> Result<bool> {
        let json = serde_json::to_string(markouts).expect("markouts serialize");
        Ok(self.conn.execute("UPDATE trades SET markouts_bps = ?1 WHERE id = ?2", params![json, id])? == 1)
    }

    /// Writes a trade's complete markout curve (taken once).
    pub fn set_curve(&self, id: &str, curve: &[f64]) -> Result<bool> {
        let json = serde_json::to_string(curve).expect("curve serializes");
        Ok(self.conn.execute("UPDATE trades SET curve_bps = ?1 WHERE id = ?2", params![json, id])? == 1)
    }

    /// Trades from `since_ms` on whose markouts aren't all set: what a
    /// restart resumes aging.
    pub fn trades_aging(&self, since_ms: f64) -> Result<Vec<Fill>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, venue_id, market, side, category, usd, base_amount, exec_px, px_approx, tx_hash, to_label,
                    router, pool, block_number, ts, time_source, markouts_bps
             FROM trades WHERE ts >= ?1 AND px_approx = 0 AND (markouts_bps LIKE '%null%' OR curve_bps IS NULL)
             ORDER BY ts",
        )?;
        let rows = stmt.query_map(params![since_ms], row_to_fill)?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Trades with `ts` in [from_ms, to_ms) still missing a markout that the
    /// archives haven't settled: what markouts after the fact work on, oldest
    /// first, at most `limit`.
    pub fn trades_unmarked(&self, from_ms: f64, to_ms: f64, limit: usize) -> Result<Vec<Fill>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, venue_id, market, side, category, usd, base_amount, exec_px, px_approx, tx_hash, to_label,
                    router, pool, block_number, ts, time_source, markouts_bps
             FROM trades t WHERE ts >= ?1 AND ts < ?2 AND px_approx = 0 AND markouts_bps LIKE '%null%'
               AND NOT EXISTS (SELECT 1 FROM archive_marks a WHERE a.id = t.id)
             ORDER BY ts, id LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![from_ms, to_ms, limit as i64], row_to_fill)?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Settles trades with the archives, in one transaction: each null
    /// markout takes the archive's value at its horizon (a mark the live
    /// history gave is never replaced), and the trade is not offered again.
    /// `archived` is (trade id, the archive's mark per horizon). Returns the
    /// markouts of every trade whose marks changed.
    pub fn settle_archive_marks(
        &mut self,
        archived: &[(String, Vec<Option<f64>>)],
        now_ms: i64,
    ) -> Result<Vec<(String, Vec<Option<f64>>)>> {
        let tx = self.conn.transaction()?;
        let mut changed = Vec::new();
        {
            let mut read = tx.prepare_cached("SELECT markouts_bps FROM trades WHERE id = ?1")?;
            let mut write = tx.prepare_cached("UPDATE trades SET markouts_bps = ?1 WHERE id = ?2")?;
            let mut settle = tx.prepare_cached(
                "INSERT INTO archive_marks (id, settled_ms) VALUES (?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET settled_ms = excluded.settled_ms",
            )?;
            for (id, archive) in archived {
                let current: Option<String> = read.query_row([id], |r| r.get(0)).optional()?;
                if let Some(current) = current {
                    let mut marks: Vec<Option<f64>> = serde_json::from_str(&current).unwrap_or_default();
                    marks.resize(marks.len().max(archive.len()), None);
                    let mut any = false;
                    for (m, a) in marks.iter_mut().zip(archive) {
                        if m.is_none() && a.is_some() {
                            *m = *a;
                            any = true;
                        }
                    }
                    if any {
                        write.execute(params![serde_json::to_string(&marks).expect("markouts serialize"), id])?;
                        changed.push((id.clone(), marks));
                    }
                }
                settle.execute(params![id, now_ms])?;
            }
        }
        tx.commit()?;
        Ok(changed)
    }

    pub fn venue_state(&self, venue: &str, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM venue_state WHERE venue_id = ?1 AND key = ?2", params![venue, key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    /// Every venue's stored state, for the pipeline to start from.
    pub fn all_venue_state(&self) -> Result<std::collections::HashMap<(String, String), String>> {
        let mut stmt = self.conn.prepare("SELECT venue_id, key, value FROM venue_state")?;
        let rows =
            stmt.query_map([], |r| Ok(((r.get::<_, String>(0)?, r.get::<_, String>(1)?), r.get::<_, String>(2)?)))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn revision_applied(&self, venue: &str, kind: &str, id: &str) -> Result<bool> {
        Ok(self
            .conn
            .query_row(
                "SELECT 1 FROM revisions WHERE venue_id = ?1 AND kind = ?2 AND id = ?3",
                params![venue, kind, id],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }

    pub fn mark_revision(&self, venue: &str, kind: &str, id: &str, now_ms: i64) -> Result<()> {
        self.conn.execute(
            "INSERT OR IGNORE INTO revisions (venue_id, kind, id, applied_ms) VALUES (?1, ?2, ?3, ?4)",
            params![venue, kind, id, now_ms],
        )?;
        Ok(())
    }
}

fn insert_trades(tx: &Transaction<'_>, trades: &[Fill], day: &str) -> Result<Committed> {
    let mut out = Committed::default();
    let mut added: BTreeMap<&str, (f64, u64)> = BTreeMap::new();
    let mut stmt = tx.prepare_cached(
        "INSERT OR IGNORE INTO trades (id, venue_id, market, side, category, usd, base_amount, exec_px, px_approx,
            tx_hash, to_label, router, pool, block_number, ts, time_source, utc_day, markouts_bps)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
    )?;
    for t in trades {
        let markouts = serde_json::to_string(&t.markouts_bps).expect("markouts serialize");
        let n = stmt.execute(params![
            t.id,
            t.venue_id,
            t.market,
            side_str(t.side),
            t.category.as_str(),
            t.usd,
            t.base_amount,
            t.exec_px,
            t.px_approx as i64,
            t.tx_hash,
            t.to,
            t.router,
            t.pool,
            t.block_number as i64,
            t.ts,
            time_source_str(t.time_source),
            day,
            markouts,
        ])?;
        if n == 1 {
            out.inserted.push(t.id.clone());
            let e = added.entry(t.venue_id.as_str()).or_default();
            e.0 += t.usd;
            e.1 += 1;
        } else {
            out.duplicates += 1;
        }
    }
    for (venue, (usd, swaps)) in added {
        tx.execute(
            "INSERT INTO daily_volume (utc_day, venue_id, usd, swaps) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(utc_day, venue_id) DO UPDATE SET usd = usd + excluded.usd, swaps = swaps + excluded.swaps",
            params![day, venue, usd, swaps as i64],
        )?;
    }
    Ok(out)
}

fn add_gas(tx: &Transaction<'_>, day: &str, venue: &str, mon: f64, txs: u64, method: GasMethod) -> Result<()> {
    let existing: Option<String> = tx
        .query_row("SELECT method FROM daily_gas WHERE utc_day = ?1 AND venue_id = ?2", params![day, venue], |r| {
            r.get(0)
        })
        .optional()?;
    let method = match existing.map(|m| GasMethod::parse(&m)) {
        None => method,
        Some(m) if m == method => method,
        Some(_) => GasMethod::Mixed,
    };
    tx.execute(
        "INSERT INTO daily_gas (utc_day, venue_id, mon, txs, method) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(utc_day, venue_id) DO UPDATE SET mon = mon + excluded.mon, txs = txs + excluded.txs,
           method = excluded.method",
        params![day, venue, mon, txs as i64, method.as_str()],
    )?;
    Ok(())
}

/// `trades_filtered`'s statement and its arguments, in order.
fn trades_query(
    from_ms: f64,
    to_ms: f64,
    limit: usize,
    before: Option<&FillCursor>,
    filter: &FillFilter,
) -> (String, Vec<Value>) {
    let mut sql = format!("SELECT {FILL_COLUMNS} FROM trades WHERE ts >= ? AND ts < ?");
    let mut args: Vec<Value> = vec![from_ms.into(), to_ms.into()];
    if let Some(c) = before {
        sql.push_str(&format!(" AND ts <= ? AND (ts, block_number, {TRADE_LOG_INDEX}, id) < (?, ?, ?, ?)"));
        args.extend([
            c.ts.into(),
            c.ts.into(),
            (c.block_number as i64).into(),
            fill_log_index(&c.id).into(),
            c.id.clone().into(),
        ]);
    }
    let big = filter.min_usd.is_some_and(|usd| usd >= BIG_TRADE_USD);
    if let Some(venue) = &filter.venue {
        // The venue index walks the venue's trades newest first, sorting only
        // trades that share a timestamp. With a size floor that walk reads
        // trade after trade until enough clear the floor: for a whale floor,
        // most of a busy venue's window. `+` keeps it out of the plan, so the
        // page walks `trades_big_order` instead.
        sql.push_str(if big { " AND +venue_id = ?" } else { " AND venue_id = ?" });
        args.push(venue.clone().into());
    }
    if let Some(side) = filter.side {
        sql.push_str(" AND side = ?");
        args.push(side_str(side).to_string().into());
    }
    if let Some(usd) = filter.min_usd {
        if big {
            sql.push_str(&format!(" AND {BIG_TRADE}"));
        }
        sql.push_str(" AND usd >= ?");
        args.push(usd.into());
    }
    sql.push_str(&format!(" ORDER BY {TRADE_ORDER_DESC} LIMIT ?"));
    args.push((limit as i64).into());
    (sql, args)
}

fn row_to_fill(r: &rusqlite::Row<'_>) -> rusqlite::Result<Fill> {
    let side: String = r.get(3)?;
    let category: String = r.get(4)?;
    let markouts: String = r.get(16)?;
    let time_source: String = r.get(15)?;
    Ok(Fill {
        id: r.get(0)?,
        venue_id: r.get(1)?,
        market: r.get(2)?,
        side: if side == "sell" { Side::Sell } else { Side::Buy },
        category: FillCategory::parse(&category).unwrap_or(FillCategory::Unknown),
        usd: r.get(5)?,
        base_amount: r.get(6)?,
        exec_px: r.get(7)?,
        px_approx: r.get::<_, i64>(8)? != 0,
        tx_hash: r.get(9)?,
        to: r.get(10)?,
        router: r.get(11)?,
        pool: r.get(12)?,
        block_number: r.get::<_, i64>(13)? as u64,
        ts: r.get(14)?,
        time_source: Some(parse_time_source(&time_source)),
        markouts_bps: serde_json::from_str(&markouts).unwrap_or_default(),
    })
}

/// A text column, borrowed from its row.
fn text<'a>(r: &'a rusqlite::Row<'_>, i: usize) -> rusqlite::Result<&'a str> {
    Ok(r.get_ref(i)?.as_str()?)
}

/// A stored list of optional numbers (markouts, a curve) as serde_json reads
/// it into a `Vec<Option<f64>>`, without the `Vec`: its first `out.len()`
/// values go to `out` (the rest of `out` is left alone), and its length comes
/// back, `None` where serde_json fails (then `out` is all `None`, as an
/// empty list leaves it). serde_json's own rendering (`[1.25,null,-3.0]`) is
/// read here; any other text by serde_json.
fn read_points(text: &str, out: &mut [Option<f64>]) -> Option<usize> {
    if let Some(n) = points(text.as_bytes(), out) {
        return Some(n);
    }
    out.fill(None);
    let all: Vec<Option<f64>> = serde_json::from_str(text).ok()?;
    for (o, v) in out.iter_mut().zip(&all) {
        *o = *v;
    }
    Some(all.len())
}

/// `[` items `]` with items `null` or a number, no whitespace.
fn points(s: &[u8], out: &mut [Option<f64>]) -> Option<usize> {
    let mut rest = s.strip_prefix(b"[")?;
    if rest == b"]" {
        return Some(0);
    }
    let mut n = 0;
    loop {
        let v = match rest.strip_prefix(b"null") {
            Some(after) => {
                rest = after;
                None
            }
            None => {
                let (v, after) = number(rest)?;
                rest = after;
                Some(v)
            }
        };
        if let Some(o) = out.get_mut(n) {
            *o = v;
        }
        n += 1;
        match rest {
            [b',', after @ ..] => rest = after,
            [b']'] => return Some(n),
            _ => return None,
        }
    }
}

/// Powers of ten that are exact doubles.
const EXACT_POW10: [f64; 23] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20,
    1e21, 1e22,
];

/// The JSON number `s` starts with, as serde_json reads it, and the text
/// after it. A significand below 2^53 scaled by at most 10^22 is one
/// correctly rounded operation on exact operands, which both of serde_json's
/// float parsers give (with `float_roundtrip`, which tests turn on, and
/// without, as the service builds); the two differ past that, so any other
/// number is read by serde_json itself.
fn number(s: &[u8]) -> Option<(f64, &[u8])> {
    let neg = s.first() == Some(&b'-');
    let mut i = usize::from(neg);
    let (mut sig, mut fits, mut exp) = (0u64, true, 0i64);
    let mut digits = |i: &mut usize, scale: i64| {
        let start = *i;
        while let Some(&d @ b'0'..=b'9') = s.get(*i) {
            match sig.checked_mul(10).and_then(|v| v.checked_add(u64::from(d - b'0'))) {
                Some(v) => sig = v,
                None => fits = false,
            }
            exp += scale;
            *i += 1;
        }
        *i - start
    };
    // JSON's grammar: no leading zero, a digit after the point and the `e`.
    match s.get(i) {
        Some(b'0') => i += 1,
        Some(b'1'..=b'9') => {
            digits(&mut i, 0);
        }
        _ => return None,
    }
    if s.get(i) == Some(&b'.') {
        i += 1;
        if digits(&mut i, -1) == 0 {
            return None;
        }
    }
    if let Some(b'e' | b'E') = s.get(i) {
        i += 1;
        let sign = match s.get(i) {
            Some(b'-') => {
                i += 1;
                -1
            }
            Some(b'+') => {
                i += 1;
                1
            }
            _ => 1,
        };
        let start = i;
        let mut e = 0i64;
        while let Some(&d @ b'0'..=b'9') = s.get(i) {
            e = (e * 10 + i64::from(d - b'0')).min(1 << 32);
            i += 1;
        }
        if i == start {
            return None;
        }
        exp += sign * e;
    }
    let (token, rest) = s.split_at(i);
    if fits && sig < 1 << 53 && exp.abs() <= 22 {
        let (m, p) = (sig as f64, EXACT_POW10[exp.unsigned_abs() as usize]);
        let v = if exp < 0 { m / p } else { m * p };
        return Some((if neg { -v } else { v }, rest));
    }
    let v = serde_json::from_str::<f64>(std::str::from_utf8(token).ok()?).ok()?;
    Some((v, rest))
}

#[cfg(test)]
mod tests;
