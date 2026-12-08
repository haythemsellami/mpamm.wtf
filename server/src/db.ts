import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { MARKOUT_HORIZONS, type DailyVolume, type Fill, type GasDay } from '@shared';
import type { CurveRow } from './markout-curves.js';

type Stmt = ReturnType<DatabaseSync['prepare']>;
/** One fill's derived markout curve (server/src/markout-curves.ts). */
export type CurveWrite = { id: string; curveBps: (number | null)[] };
/** What a committed snapshot could not apply. `unmatchedCurves` are curve ids
 *  whose UPDATE hit no fill row: the row is not there (yet — an earlier
 *  snapshot inserting it rolled back — or any more: reset/retention). Never an
 *  error, so a deleted fill can't wedge every later snapshot; the caller
 *  decides whether to retry. */
export type SnapshotResult = { unmatchedCurves: string[] };
/** One LP NAV sample of one leg (lp-nav.ts). `ts` is the nominal sample time: the
 *  key with (pool, leg), so a re-walk upserts the same row. `indexWad` and `supply`
 *  are decimal strings (uint72 and uint256). `px` is null when unpriced. */
export interface LpNavSampleRow {
  pool: string;
  leg: string;
  ts: number;
  block: number;
  src: 'boundary' | 'hour' | 'swap14';
  indexWad: string;
  supply: string;
  decimals: number;
  px: number | null;
}
/** The LP state of one leg as of the tracker cursor (seeds the next pass). */
export interface LpNavStateRow {
  pool: string;
  leg: string;
  block: number;
  indexWad: string;
  supply: string;
  decimals: number;
  lpToken: string | null;
}

/**
 * SQLite persistence (docs/architecture.md: data model). The DB is the source of truth for history:
 * daily-volume aggregates + the lastProcessedBlock cursor, and decoded fills
 * (the tape/markouts/leaderboard are expensive to re-derive — log decode + a
 * pair-CEX-mid join — so they're stored, not just held in a live window). The
 * current quote matrix stays in memory (replace-on-poll, cheap to refetch).
 *
 * Schema is venue-agnostic (long format): daily volume is one row per
 * (day, venue_id), and a fill carries a `venue_id` — so adding/removing a venue
 * never changes the table shape. A venue that leaves the registry is pruned
 * non-destructively on boot (`reconcileVenues`), keeping every OTHER venue's
 * history. `SCHEMA_VERSION` only gates a true STRUCTURAL change (columns / PK);
 * on such a bump we start fresh (Clober re-seeds from the subgraph, on-chain
 * venues rebuild forward) — a venue swap alone no longer resets anything.
 */
const SCHEMA_VERSION = '3';

/**
 * Version of the MARKOUT MODEL — what a fill's `markouts_bps` were marked
 * against. Bump when the benchmark itself changes meaning (not on schema
 * changes). On mismatch, persisted fills keep their volume/tape data and their
 * markouts are reset to nulls, so old-model bps are never mixed with new-model
 * bps in the markout/leaderboard stats; fills young enough re-age naturally
 * against the live mids. (A persisted every-5s per-pair mid curve used to
 * allow replaying them instead — ~half the prod DB for a path never taken; it
 * filled the 1 GB disk and crash-looped boot on 2026-09-29, so it is gone.)
 *
 *  'pair-mid-1' — markouts vs the PAIR-terms CEX mid (wrap basis + stable
 *                 cross), replacing raw USDT mids (~10bps different on USDC
 *                 pairs — old and new values are not comparable).
 *
 * NOT bumped (2026-10-01) when the ARCHIVE path (history/cex.ts) moved Bybit
 * legs from trade prints + host-dependent kline crosses to orderbook BBO mids.
 * The benchmark's meaning didn't change; the archive became a faithful copy of
 * it: on 2026-09-29 the old construction marked MON/USDC T+0 ~+1.5bp above the
 * live marks (+0.2–0.3bp at T+5…60), the new one within 0.05bp everywhere. A
 * bump is the wrong tool here: it nulls EVERY retained markout, live-marked
 * ones included, and nothing re-marks them — fills past the live ring can't
 * re-age, and the remark walk resumes from its `mkhist_cursor_*`, past those
 * days. Nor can the old archive marks be re-marked selectively: fills carry no
 * mark-source column. So the old archive marks stay in the stats, a known
 * T+0 skew that ages out with fills retention (31 days).
 */
const MARKOUT_MODEL_VERSION = 'pair-mid-1';

/**
 * Version of the stored markout CURVE (fills.curve_bps — server/src/markout-curves.ts).
 * Bump when CURVE_OFFSETS_S, the mark-time convention or the reference changes:
 * every stored curve is nulled, and the live ring re-captures from there, so
 * curves of two models never mix in one aggregate.
 *
 *  'curve-1' — taker bps vs the pair-terms mid at block-second-mid + offset.
 */
const CURVE_MODEL_VERSION = 'curve-1';
/** Retention cutoff: the UTC day start `days` days back. Day-aligned so the
 *  oldest retained day is always COMPLETE — reconcileSwapCounts rewrites a
 *  day's swap count from its retained fills, and a mid-day cutoff made the
 *  boundary day's count shrink on every restart. */
export function retentionCutoffMs(nowMs: number, days: number): number {
  const t = nowMs - days * 86_400_000;
  return t - (t % 86_400_000);
}

/** free pages worth a VACUUM rewrite (below this, SQLite's own reuse is enough). */
export const VACUUM_MIN_FREE_BYTES = 64 * 1024 * 1024;

/** Free disk a WAL-mode VACUUM needs, per byte of LIVE data: it builds a
 *  temp copy of the live data, then writes the rebuilt pages through the WAL
 *  — TWO copies at peak when the temp file shares the DB's disk (measured on
 *  a 20.6 MB-live DB: failed at 34 MB free, passed at 42 MB; ~1× when temp
 *  lives elsewhere). Where SQLite puts its temp file on the host isn't ours
 *  to know, so assume the worst: both copies + 10% slack each. */
export const VACUUM_SPACE_FACTOR = 2.2;

/** Whether a boot may VACUUM — running out mid-rewrite on a nearly full disk
 *  is exactly the failure the retention work exists to avoid. 'skip': too
 *  little to reclaim (SQLite's own page reuse suffices); 'defer': worth it,
 *  but the disk can't hold the rewrite yet (retried next boot; the file stops
 *  growing meanwhile). */
export function vacuumPlan(freeBytes: number, fileBytes: number, availBytes: number): 'skip' | 'defer' | 'run' {
  if (freeBytes < VACUUM_MIN_FREE_BYTES) return 'skip';
  const liveBytes = fileBytes - freeBytes;
  return availBytes < liveBytes * VACUUM_SPACE_FACTOR + VACUUM_MIN_FREE_BYTES ? 'defer' : 'run';
}

/** idle-WAL cap: a checkpoint truncates the WAL file back to this size. */
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
/** rows per retention-prune transaction (see pruneFills). Sized for a FULL
 *  disk: one batch's WAL must fit in whatever slack is left (measured: a
 *  5k-row batch needed >4 MB of WAL and failed at 4 MB free). */
export const PRUNE_BATCH_ROWS = 1_000;
/** smallest batch the disk-full back-off shrinks to before giving up. */
const PRUNE_MIN_BATCH_ROWS = 25;
/** SQLITE_FULL, or an IOERR from failing to grow the WAL/-shm (errcode 4874
 *  = IOERR_SHMSIZE was the second prod crash signature). */
const isDiskFull = (e: unknown): boolean => {
  const code = Number((e as { errcode?: unknown })?.errcode) & 0xff;
  return code === 13 || code === 10;
};
const NULL_MARKOUTS_JSON = JSON.stringify(MARKOUT_HORIZONS.map(() => null));
const nullMarkouts = (): (number | null)[] => MARKOUT_HORIZONS.map(() => null);

/**
 * Which rows a venue reset may delete. An omitted key leaves that table
 * untouched — used when the scan that would restore it is disabled, where
 * deleting would destroy history nothing puts back.
 *
 * `volume.fromDay` omitted = every day (a lifetime replay re-scans them all).
 * `fills` is keyed by whichever boundary the fills scan will actually resume
 * on: its exact block for a targeted replay, else the first ms of its window.
 */
export interface ResetDeletes {
  /** Exclusive upper bound shared by both tables — always the current UTC day.
   *  Today is owned by the LIVE TAIL: the volume backfill skips `day >= today`
   *  and the fills scan batches only `utcDay(f.ts) < today`, so nothing a
   *  replay does rebuilds it. Deleting it would drop what the tail already
   *  counted this morning, and the tail's cursor is long past re-emitting it. */
  beforeDay: string;
  volume?: { fromDay?: string };
  fills?: { fromBlock: bigint } | { fromDay: string };
}

/** One (day, venue) of retained fills: its count and block span. */
export interface DayFillCount { utcDay: string; venueId: string; swaps: number; minBlock: number; maxBlock: number }

/**
 * Where a targeted reset leaves a history scan's resume cursor: back at
 * `fromBlock`, but never FORWARD of where the scan already is. A scan that has
 * not reached `fromBlock` (still crawling, or never started on a fresh
 * database — cursor '') will decode those blocks with the current build anyway,
 * and jumping it ahead would silently skip everything in between. That matters
 * once resets ship in code (HistoryRevision): they run on the first boot of
 * every database, including one whose lifetime scan has barely begun.
 * Omitted `fromBlock` = lifetime replay = cleared cursor.
 */
export function rewindCursor(done: string | undefined, cursor: string | undefined, fromBlock: bigint | undefined): string {
  if (fromBlock === undefined) return '';
  if (done === '1') return String(fromBlock);
  return cursor && BigInt(cursor) > fromBlock ? String(fromBlock) : (cursor ?? '');
}

export class VolumeStore {
  private db: DatabaseSync;
  private writesSealed = false;
  private dayStmt!: Stmt;
  private dayMetaStmt!: Stmt;
  private metaStmt!: Stmt;
  private fillStmt!: Stmt;
  private gasStmt!: Stmt;
  private curveStmt!: Stmt;
  private lpNavSampleStmt!: Stmt;
  private lpNavStateStmt!: Stmt;

  constructor(path = 'data/mpamm.db', readOnly = false) {
    if (readOnly) {
      this.db = new DatabaseSync(path, { readOnly: true });
      this.writesSealed = true;
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // Realtime reads stay on the main connection after all post-boot mutations
    // move to the persistence worker. WAL lets those readers proceed while the
    // sole writer commits, without adding a main-thread busy wait.
    this.db.exec('PRAGMA journal_mode = WAL');
    // Disk-space hygiene FIRST, before any other write — so a build can boot
    // on a disk with almost no slack left (prod, 2026-09-29: crash-looped at
    // 1 GB). The RESTART checkpoint rewinds the WAL a crashed process left
    // behind, so the DROP rewrites bytes that file already owns instead of
    // needing new ones; dropping only relinks the table's pages onto the
    // freelist (a few pages of WAL); the truncating checkpoint then hands the
    // WAL back to the filesystem. journal_size_limit stops an idle WAL from
    // sitting at its high-water mark forever. mid_history is retired
    // (MARKOUT_MODEL_VERSION).
    this.db.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
    this.db.exec('PRAGMA wal_checkpoint(RESTART)');
    this.db.exec('DROP TABLE IF EXISTS mid_history');
    this.checkpointWal();

    // meta first (holds the schema version + the indexer cursor)
    this.db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);`);
    const ver = (this.db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as { value: string } | undefined)?.value;
    if (ver !== SCHEMA_VERSION) {
      // start fresh on a schema change: drop the data tables and clear the cursor
      // so the indexer cold-starts (the venue registry defines the new shape).
      // daily_gas included: clearing meta clears the gas cursors, and additive
      // accrual over surviving rows would double-count on the re-scan.
      this.db.exec(`DROP TABLE IF EXISTS daily_volume; DROP TABLE IF EXISTS fills; DROP TABLE IF EXISTS day_meta; DROP TABLE IF EXISTS daily_gas; DELETE FROM meta;`);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS daily_volume (
        utc_day  TEXT    NOT NULL,
        venue_id TEXT    NOT NULL,
        usd      REAL    NOT NULL DEFAULT 0,
        swaps    INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (utc_day, venue_id)
      );
      CREATE INDEX IF NOT EXISTS daily_volume_venue_day ON daily_volume (venue_id, utc_day);
      CREATE TABLE IF NOT EXISTS day_meta (
        utc_day TEXT PRIMARY KEY,
        partial INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS fills (
        id           TEXT PRIMARY KEY,
        ts           INTEGER NOT NULL,
        block_number INTEGER NOT NULL,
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
        pool         TEXT NOT NULL,
        markouts_bps TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS fills_ts ON fills (ts);
      CREATE INDEX IF NOT EXISTS fills_venue_block ON fills (venue_id, block_number);
      CREATE INDEX IF NOT EXISTS fills_venue_ts ON fills (venue_id, ts);
      -- QUOTE_UPDATE_BURN: per-venue quote-update gas per UTC day. mon is the
      -- MON actually charged (Monad charges gas_limit; receipts report
      -- gasUsed == limit, so gasUsed × effectiveGasPrice is exact). Additive
      -- accrual — rows only ever grow, committed atomically with the venue's
      -- gas cursor (applyGas) so a crash can never double-count.
      CREATE TABLE IF NOT EXISTS daily_gas (
        utc_day  TEXT    NOT NULL,
        venue_id TEXT    NOT NULL,
        mon      REAL    NOT NULL DEFAULT 0,
        txs      INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (utc_day, venue_id)
      );
      -- BTR LP NAV samples (lp-nav-tracker.ts): one row per (pool, leg, nominal ts).
      -- Additive table, no SCHEMA_VERSION bump: existing history is untouched.
      CREATE TABLE IF NOT EXISTS lp_nav_sample (
        pool      TEXT    NOT NULL,
        leg       TEXT    NOT NULL,
        ts        INTEGER NOT NULL,
        block     INTEGER NOT NULL,
        src       TEXT    NOT NULL,
        index_wad TEXT    NOT NULL,
        supply    TEXT    NOT NULL,
        decimals  INTEGER NOT NULL,
        px_usd    REAL,
        PRIMARY KEY (pool, leg, ts)
      );
      CREATE INDEX IF NOT EXISTS lp_nav_sample_pool_ts ON lp_nav_sample (pool, ts);
      CREATE TABLE IF NOT EXISTS lp_nav_state (
        pool       TEXT    NOT NULL,
        leg        TEXT    NOT NULL,
        block      INTEGER NOT NULL,
        index_wad  TEXT    NOT NULL,
        supply     TEXT    NOT NULL,
        decimals   INTEGER NOT NULL,
        lp_token   TEXT,
        PRIMARY KEY (pool, leg)
      );
    `);
    // additive migration (PRAGMA-guarded, no reset): fills gained px_approx so a
    // persisted approximate-price fill keeps its exclusion flag across restarts —
    // without it, a pxApprox fill reloaded from the DB would silently enter the
    // markout/leaderboard stats the shared contract promises it stays out of.
    const fillCols = this.db.prepare(`PRAGMA table_info(fills)`).all() as Array<{ name: string }>;
    if (!fillCols.some((c) => c.name === 'px_approx')) {
      this.db.exec(`ALTER TABLE fills ADD COLUMN px_approx INTEGER NOT NULL DEFAULT 0`);
    }
    // additive migration: fills gained `router` (the attributed intermediary
    // brand — "Router - X" in the tape). NULL = direct/unattributed.
    if (!fillCols.some((c) => c.name === 'router')) {
      this.db.exec(`ALTER TABLE fills ADD COLUMN router TEXT`);
    }
    // additive migration: fills gained `curve_bps` (JSON, CURVE_OFFSETS_S order,
    // taker-signed), written only once COMPLETE. NULL = the live ring never
    // covered the fill (it predates curves, or a boot / feed gap).
    const curveColAdded = !fillCols.some((c) => c.name === 'curve_bps');
    if (curveColAdded) this.db.exec(`ALTER TABLE fills ADD COLUMN curve_bps TEXT`);
    // Defense in depth: pxApprox fills must never expose persisted markouts. This
    // normalizes adapter-supplied/backfilled rows and cleans any rows written by a
    // prior build that aged approximate fills before the live guard existed.
    this.db.prepare(`UPDATE fills SET markouts_bps = ? WHERE px_approx != 0 AND markouts_bps != ?`).run(NULL_MARKOUTS_JSON, NULL_MARKOUTS_JSON);

    this.db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(SCHEMA_VERSION);

    // markout-model migration: retained fills marked under an older model keep
    // their volume/tape data, but their markouts are nulled — old-model bps
    // must never mix with new-model bps in the stats.
    const mkVer = (this.db.prepare(`SELECT value FROM meta WHERE key = 'markout_model_version'`).get() as { value: string } | undefined)?.value;
    if (mkVer !== MARKOUT_MODEL_VERSION) {
      const info = this.db.prepare(`UPDATE fills SET markouts_bps = ? WHERE markouts_bps != ?`).run(NULL_MARKOUTS_JSON, NULL_MARKOUTS_JSON);
      if (Number(info.changes) > 0) console.log(`[mpamm] markout model → ${MARKOUT_MODEL_VERSION}: reset markouts on ${info.changes} retained fill(s)`);
      this.db.prepare(`INSERT INTO meta (key, value) VALUES ('markout_model_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(MARKOUT_MODEL_VERSION);
    }
    const curveVer = (this.db.prepare(`SELECT value FROM meta WHERE key = 'curve_model_version'`).get() as { value: string } | undefined)?.value;
    if (curveVer !== CURVE_MODEL_VERSION) {
      // a freshly added column is all NULL already — skip the full-table scan.
      if (!curveColAdded) {
        const info = this.db.prepare(`UPDATE fills SET curve_bps = NULL WHERE curve_bps IS NOT NULL`).run();
        if (Number(info.changes) > 0) console.log(`[mpamm] curve model → ${CURVE_MODEL_VERSION}: reset curves on ${info.changes} retained fill(s)`);
      }
      this.db.prepare(`INSERT INTO meta (key, value) VALUES ('curve_model_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(CURVE_MODEL_VERSION);
    }

    this.dayStmt = this.db.prepare(`
      INSERT INTO daily_volume (utc_day, venue_id, usd, swaps) VALUES (?, ?, ?, ?)
      ON CONFLICT(utc_day, venue_id) DO UPDATE SET usd = excluded.usd, swaps = excluded.swaps`);
    this.dayMetaStmt = this.db.prepare(`
      INSERT INTO day_meta (utc_day, partial) VALUES (?, ?)
      ON CONFLICT(utc_day) DO UPDATE SET partial = excluded.partial`);
    this.metaStmt = this.db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
    this.fillStmt = this.db.prepare(`
      INSERT INTO fills (id, ts, block_number, venue_id, market, side, category, usd, base_amount, exec_px, px_approx, tx_hash, to_label, pool, markouts_bps, router)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET markouts_bps = excluded.markouts_bps, px_approx = excluded.px_approx`);
    this.gasStmt = this.db.prepare(`
      INSERT INTO daily_gas (utc_day, venue_id, mon, txs) VALUES (?, ?, ?, ?)
      ON CONFLICT(utc_day, venue_id) DO UPDATE SET mon = mon + excluded.mon, txs = txs + excluded.txs`);
    this.curveStmt = this.db.prepare(`UPDATE fills SET curve_bps = ? WHERE id = ?`);
    this.lpNavSampleStmt = this.db.prepare(`
      INSERT INTO lp_nav_sample (pool, leg, ts, block, src, index_wad, supply, decimals, px_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pool, leg, ts) DO NOTHING`);
    this.lpNavStateStmt = this.db.prepare(`
      INSERT INTO lp_nav_state (pool, leg, block, index_wad, supply, decimals, lp_token) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pool, leg) DO UPDATE SET block = excluded.block, index_wad = excluded.index_wad, supply = excluded.supply, decimals = excluded.decimals, lp_token = excluded.lp_token`);
  }

  async readSnapshot<T>(read: () => Promise<T>): Promise<T> {
    this.db.exec('BEGIN');
    try { return await read(); }
    finally { this.db.exec('ROLLBACK'); }
  }

  private runDay(d: DailyVolume): void {
    this.dayMetaStmt.run(d.utcDay, d.partial ? 1 : 0);
    for (const [venueId, vd] of Object.entries(d.byVenue)) this.dayStmt.run(d.utcDay, venueId, vd.usd, vd.swaps);
  }
  private runFill(f: Fill): void {
    const markouts = f.pxApprox ? NULL_MARKOUTS_JSON : JSON.stringify(f.markoutsBps);
    this.fillStmt.run(f.id, f.ts, f.blockNumber, f.venueId, f.market, f.side, f.category,
      f.usd, f.baseAmount, f.execPx, f.pxApprox ? 1 : 0, f.txHash, f.to, f.pool, markouts, f.router ?? null);
  }

  /** Production seals the main connection after the worker starts. It remains
   * the read connection for APIs/analytics, while any accidental post-boot
   * mutation fails loudly instead of racing the sole SQLite writer. */
  sealWrites(): void { this.writesSealed = true; }
  private assertWritable(): void {
    if (this.writesSealed) throw new Error('main SQLite connection is read-only after persistence worker startup');
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | undefined;
    return row?.value;
  }
  setMeta(key: string, value: string): void { this.assertWritable(); this.metaStmt.run(key, value); }

  /** Remove every meta key starting with `prefix` (gas.ts coverage epoch).
   *  substr comparison, not LIKE — the prefixes contain `_`, which LIKE
   *  treats as a single-char wildcard. */
  deleteMetaPrefix(prefix: string): void {
    this.assertWritable();
    this.db.prepare(`DELETE FROM meta WHERE substr(key, 1, length(?)) = ?`).run(prefix, prefix);
  }

  /** Days in [fromDay, toDay] where the venue has counted burn (gas.ts
   *  bootstrap coverage evidence). */
  gasNonzeroDays(venueId: string, fromDay: string, toDay: string): Set<string> {
    const rows = this.db.prepare(
      `SELECT utc_day FROM daily_gas WHERE venue_id = ? AND utc_day >= ? AND utc_day <= ? AND (mon > 0 OR txs > 0)`,
    ).all(venueId, fromDay, toDay) as Array<{ utc_day: string }>;
    return new Set(rows.map((r) => r.utc_day));
  }

  upsert(d: DailyVolume): void { this.assertWritable(); this.runDay(d); }
  upsertMany(days: DailyVolume[]): void { this.assertWritable(); for (const d of days) this.runDay(d); }

  /**
   * Prune rows whose venue_id is no longer in the registry (a venue was removed)
   * — non-destructive: every REMAINING venue's history is kept, unlike a schema
   * reset. Called once on boot. Guarded against an empty keep-set so a
   * misconfigured registry can never wipe the whole table.
   */
  reconcileVenues(keepIds: string[]): { volume: number; fills: number } {
    this.assertWritable();
    if (!keepIds.length) return { volume: 0, fills: 0 };
    const q = keepIds.map(() => '?').join(',');
    const v = this.db.prepare(`DELETE FROM daily_volume WHERE venue_id NOT IN (${q})`).run(...keepIds);
    const f = this.db.prepare(`DELETE FROM fills WHERE venue_id NOT IN (${q})`).run(...keepIds);
    this.db.prepare(`DELETE FROM daily_gas WHERE venue_id NOT IN (${q})`).run(...keepIds);
    return { volume: Number(v.changes), fills: Number(f.changes) };
  }

  /**
   * Drop stored rows for ONE venue so a BACKFILL_RESET is a true replay.
   *
   * Without this a reset can only ever RAISE a venue's history: the backfill
   * writes only the days it decoded fills in (mergeBackfill iterates its
   * accumulator), so a day that used to have volume and now decodes to nothing
   * keeps its old number forever.
   *
   * The two tables are scoped SEPARATELY because their scans are. Deleting
   * wider than the scan restores is silent data loss, so an omitted key means
   * "leave this table alone" — which is the honest answer when the stage that
   * would refill it is switched off. See planVenueReset(), which is the only
   * thing that should build this.
   *
   * The matching scan flags/cursors are re-armed in the SAME transaction as
   * their rows. A crash must never leave history deleted behind a done-flag
   * that prevents the replay from putting it back. A disabled stage has no
   * delete key and keeps its rows, flag and cursor together.
   *
   * Gas is never touched: it accrues from its own sources and has resetGas().
   */
  resetVenueHistory(venueId: string, deletes: ResetDeletes, fromBlock?: bigint): { volume: number; fills: number } {
    this.assertWritable();
    this.db.exec('BEGIN');
    try {
      const beforeMs = Date.parse(`${deletes.beforeDay}T00:00:00Z`);
      if (!Number.isFinite(beforeMs) || new Date(beforeMs).toISOString().slice(0, 10) !== deletes.beforeDay) {
        throw new Error(`invalid reset upper day '${deletes.beforeDay}'`);
      }
      let volume = 0, fills = 0;
      if (deletes.volume) {
        const { fromDay } = deletes.volume;
        if (fromDay !== undefined) {
          const fromMs = Date.parse(`${fromDay}T00:00:00Z`);
          if (!Number.isFinite(fromMs) || new Date(fromMs).toISOString().slice(0, 10) !== fromDay) {
            throw new Error(`invalid volume reset day '${fromDay}'`);
          }
        }
        volume = Number((fromDay === undefined
          ? this.db.prepare(`DELETE FROM daily_volume WHERE venue_id = ? AND utc_day < ?`).run(venueId, deletes.beforeDay)
          : this.db.prepare(`DELETE FROM daily_volume WHERE venue_id = ? AND utc_day >= ? AND utc_day < ?`).run(venueId, fromDay, deletes.beforeDay)).changes);
        const cursor = rewindCursor(this.getMeta(`backfill_done_${venueId}`), this.getMeta(`backfill_cursor_${venueId}`), fromBlock);
        this.metaStmt.run(`backfill_done_${venueId}`, '');
        this.metaStmt.run(`backfill_cursor_${venueId}`, cursor);
      }
      if (deletes.fills) {
        // fills carry both a block and a timestamp; the scan's resume point is
        // a BLOCK for a targeted replay and a DAY boundary otherwise, so each
        // is matched on its own terms rather than converted (which would need
        // an RPC round-trip to stay exact). The block bound is bound AS a
        // bigint — node:sqlite takes it natively, so there is no lossy
        // bigint→number narrowing to guard.
        let fillFromMs = 0;
        if ('fromDay' in deletes.fills) {
          fillFromMs = Date.parse(`${deletes.fills.fromDay}T00:00:00Z`);
          if (!Number.isFinite(fillFromMs) || new Date(fillFromMs).toISOString().slice(0, 10) !== deletes.fills.fromDay) {
            throw new Error(`invalid fills reset day '${deletes.fills.fromDay}'`);
          }
        }
        fills = Number(('fromBlock' in deletes.fills
          ? this.db.prepare(`DELETE FROM fills WHERE venue_id = ? AND block_number >= ? AND ts < ?`).run(venueId, deletes.fills.fromBlock, beforeMs)
          : this.db.prepare(`DELETE FROM fills WHERE venue_id = ? AND ts >= ? AND ts < ?`).run(venueId, fillFromMs, beforeMs)).changes);
        const cursor = rewindCursor(this.getMeta(`mkfill_done_${venueId}`), this.getMeta(`mkfill_cursor_${venueId}`), fromBlock);
        this.metaStmt.run(`mkfill_done_${venueId}`, '');
        this.metaStmt.run(`mkfill_cursor_${venueId}`, cursor);
        this.db.prepare(`DELETE FROM meta WHERE substr(key, 1, length(?)) = ?`)
          .run(`mkhist_cursor_${venueId}_`, `mkhist_cursor_${venueId}_`);
      }
      this.db.exec('COMMIT');
      return { volume, fills };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ── quote-update gas (QUOTE_UPDATE_BURN) ──────────────────────────────────
  /**
   * Accrue gas increments AND advance the venue's cursor in ONE transaction —
   * the additive UPDATE is only safe because a crash can never separate the
   * rows from the cursor that says they were counted.
   */
  applyGas(rows: Array<{ utcDay: string; venueId: string; mon: number; txs: number }>, cursorKey: string, cursorVal: string): void {
    this.assertWritable();
    this.db.exec('BEGIN');
    try {
      for (const r of rows) this.gasStmt.run(r.utcDay, r.venueId, r.mon, r.txs);
      this.metaStmt.run(cursorKey, cursorVal);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * LP NAV samples AND the tracker cursor in ONE transaction (lp-nav-tracker.ts).
   * Samples are upserted on (pool, leg, ts): re-walking a range writes the same
   * rows again, so a retry never duplicates. Leg state is replaced as of the cursor.
   */
  applyLpNav(samples: LpNavSampleRow[], states: LpNavStateRow[], cursorKey: string, cursorVal: string): void {
    this.assertWritable();
    this.db.exec('BEGIN');
    try {
      for (const s of samples) {
        this.lpNavSampleStmt.run(s.pool.toLowerCase(), s.leg.toLowerCase(), s.ts, s.block, s.src, s.indexWad, s.supply, s.decimals, s.px);
      }
      for (const s of states) {
        this.lpNavStateStmt.run(s.pool.toLowerCase(), s.leg.toLowerCase(), s.block, s.indexWad, s.supply, s.decimals, s.lpToken);
      }
      this.metaStmt.run(cursorKey, cursorVal);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Stored LP state of every leg of one pool (empty before the first commit). */
  lpNavStates(pool: string): LpNavStateRow[] {
    const rows = this.db.prepare(`SELECT pool, leg, block, index_wad, supply, decimals, lp_token FROM lp_nav_state WHERE pool = ?`)
      .all(pool.toLowerCase()) as Array<Record<string, any>>;
    return rows.map((r) => ({ pool: r.pool, leg: r.leg, block: Number(r.block), indexWad: String(r.index_wad), supply: String(r.supply), decimals: Number(r.decimals), lpToken: r.lp_token ?? null }));
  }

  /** Every stored LP sample of one pool at a UTC midnight (the day boundaries navDays folds). */
  lpNavMidnights(pool: string): LpNavSampleRow[] {
    const rows = this.db.prepare(`SELECT pool, leg, ts, block, src, index_wad, supply, decimals, px_usd FROM lp_nav_sample WHERE pool = ? AND ts % 86400 = 0 ORDER BY ts, leg`)
      .all(pool.toLowerCase()) as Array<Record<string, any>>;
    return rows.map((r) => ({ pool: r.pool, leg: r.leg, ts: Number(r.ts), block: Number(r.block), src: r.src, indexWad: String(r.index_wad), supply: String(r.supply), decimals: Number(r.decimals), px: r.px_usd === null ? null : Number(r.px_usd) }));
  }

  /** Wipe one venue's gas series AND its scan metas in one transaction — the
   *  accrual is additive, so deepening a scan without clearing the rows it
   *  already wrote would double-count. Used by the venue-lifetime migration. */
  resetGas(venueId: string): void {
    this.assertWritable();
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`DELETE FROM daily_gas WHERE venue_id = ?`).run(venueId);
      this.db.prepare(`DELETE FROM meta WHERE key IN (?, ?)`).run(`gas_cursor_${venueId}`, `gas_from_${venueId}`);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Partial variant of resetGas (gas.ts: destination ADDITIONS, a revision
   *  with `from`): history before `fromDay` is kept, rows >= fromDay are wiped
   *  and the cursor is replaced by `cursor` (fromDay's first block) IN THE
   *  SAME TRANSACTION. Committing the wipe without its cursor would let a
   *  restart re-seed from the series start and add the kept days again.
   *  `gas_from` is kept: the series anchor doesn't move. */
  resetGasFrom(venueId: string, fromDay: string, cursor: string): void {
    this.assertWritable();
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`DELETE FROM daily_gas WHERE venue_id = ? AND utc_day >= ?`).run(venueId, fromDay);
      this.metaStmt.run(`gas_cursor_${venueId}`, cursor);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Reconstruct GasDay[] (ascending). `today` marks the partial bucket. */
  gasDays(today: string): GasDay[] {
    const rows = this.db.prepare(`SELECT utc_day, venue_id, mon, txs FROM daily_gas ORDER BY utc_day ASC`).all() as Array<Record<string, any>>;
    const byDay = new Map<string, GasDay>();
    for (const r of rows) {
      let d = byDay.get(r.utc_day);
      if (!d) { d = { utcDay: r.utc_day, partial: r.utc_day === today, byVenue: {} }; byDay.set(r.utc_day, d); }
      d.byVenue[r.venue_id] = { mon: r.mon, txs: r.txs };
    }
    return [...byDay.values()].sort((a, b) => (a.utcDay < b.utcDay ? -1 : 1));
  }

  /** Reconstruct DailyVolume[] from the long (day, venue) rows + partial flags. */
  all(): DailyVolume[] {
    const dayRows = this.db.prepare(`SELECT utc_day, venue_id, usd, swaps FROM daily_volume ORDER BY utc_day ASC`).all() as Array<Record<string, any>>;
    const metaRows = this.db.prepare(`SELECT utc_day, partial FROM day_meta`).all() as Array<Record<string, any>>;
    const partialByDay = new Map(metaRows.map((r) => [r.utc_day as string, !!r.partial]));
    const byDay = new Map<string, DailyVolume>();
    for (const r of dayRows) {
      let d = byDay.get(r.utc_day);
      if (!d) { d = { utcDay: r.utc_day, partial: partialByDay.get(r.utc_day) ?? false, byVenue: {} }; byDay.set(r.utc_day, d); }
      d.byVenue[r.venue_id] = { usd: r.usd, swaps: r.swaps };
    }
    // include a day that has only a partial flag (e.g. today before its first fill)
    for (const [day, partial] of partialByDay) if (!byDay.has(day)) byDay.set(day, { utcDay: day, partial, byVenue: {} });
    return [...byDay.values()].sort((a, b) => (a.utcDay < b.utcDay ? -1 : 1));
  }

  // ── fills ─────────────────────────────────────────────────────────────────
  /**
   * Atomic snapshot write: changed daily volume + the cursor meta + aged/new fills, all
   * in ONE transaction. Production invokes this on the snapshot worker; writing them together
   * means a crash can never leave the volume ahead of the lastProcessedBlock
   * cursor, which a gap-fill on the next boot would otherwise re-count (fills
   * dedupe by their deterministic txHash:logIndex id).
   */
  persistSnapshot(days: DailyVolume[], meta: Record<string, string>, fills: Fill[], curves: CurveWrite[] = []): SnapshotResult {
    this.assertWritable();
    const unmatchedCurves: string[] = [];
    this.db.exec('BEGIN');
    try {
      for (const d of days) this.runDay(d);
      for (const [k, v] of Object.entries(meta)) this.metaStmt.run(k, v);
      for (const f of fills) this.runFill(f);
      // after the fills: a curve can complete in the same snapshot that first
      // inserts its fill row.
      for (const c of curves) {
        if (Number(this.curveStmt.run(JSON.stringify(c.curveBps), c.id).changes) === 0) unmatchedCurves.push(c.id);
      }
      this.db.exec('COMMIT');
      return { unmatchedCurves };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Insert/refresh fills (markouts mutate as a fill ages) in one transaction. */
  upsertFills(fills: Fill[]): void {
    this.assertWritable();
    if (!fills.length) return;
    this.db.exec('BEGIN');
    try {
      for (const f of fills) this.runFill(f);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Most recent fills, oldest-first (ready to use as an in-memory ring). */
  recentFills(limit: number): Fill[] {
    const rows = this.db.prepare(`SELECT * FROM fills ORDER BY ts DESC LIMIT ?`).all(limit) as Array<Record<string, any>>;
    return rows.map(rowToFill).reverse();
  }

  /** Fills since `sinceMs` (epoch ms), newest-first, capped at `limit`. */
  fillsSince(sinceMs: number, limit: number): Fill[] {
    const rows = this.db.prepare(`SELECT * FROM fills WHERE ts >= ? ORDER BY ts DESC LIMIT ?`).all(sinceMs, limit) as Array<Record<string, any>>;
    return rows.map(rowToFill);
  }

  /** Light rows for the SERVER-SIDE leaderboard aggregation — the FULL window,
   *  no cap (capping is what silently truncated the 7D/30D views client-side).
   *  pxApprox rows are excluded here: the shared contract keeps them out of
   *  every markout/leaderboard stat, volume included. ts-ascending so the
   *  aggregation's cumulative-PnL sparklines accumulate in fill order. */
  lbFillsChunk(sinceMs: number, afterTs: number, afterId: string, limit: number, maxTs?: number): Array<{ id: string; ts: number; venueId: string; market: string; category: string; router?: string; pool: string; to: string; usd: number; markoutsBps: (number | null)[] }> {
    // KEYSET page (ts, id) so the aggregation streams the window in bounded
    // slices — materializing a full 30d window (10⁵–10⁶ rows) OOM'd the 512MB
    // production box. Horizons extracted in SQL (C-side): a per-row JSON.parse
    // in JS was a measurable slice of the pass. `maxTs` pins a later pass to an
    // earlier pass's snapshot upper bound (live fills keep landing in between).
    const rows = this.db.prepare(`
      SELECT id, ts, venue_id, market, category, router, pool, to_label, usd,
             json_extract(markouts_bps, '$[0]') AS m0, json_extract(markouts_bps, '$[1]') AS m1,
             json_extract(markouts_bps, '$[2]') AS m2, json_extract(markouts_bps, '$[3]') AS m3,
             json_extract(markouts_bps, '$[4]') AS m4
      FROM fills
      WHERE ts >= ? AND px_approx = 0 AND (ts > ? OR (ts = ? AND id > ?)) AND ts <= ?
      ORDER BY ts ASC, id ASC LIMIT ?
    `).all(sinceMs, afterTs, afterTs, afterId, maxTs ?? Number.MAX_SAFE_INTEGER, limit) as Array<Record<string, any>>;
    return rows.map((r) => ({
      id: r.id, ts: r.ts, venueId: r.venue_id, market: r.market, category: r.category,
      pool: r.pool, to: r.to_label, usd: r.usd, markoutsBps: [r.m0, r.m1, r.m2, r.m3, r.m4],
    }));
  }

  /** Rows for the markout-CURVE aggregation, keyset-paged like lbFillsChunk.
   *  pxApprox rows are INCLUDED: they are real legs of their transaction, so
   *  route classification needs them; the aggregation keeps them out of the
   *  stats. The curve is parsed in JS — one array per row, read once. */
  curveFillsChunk(sinceMs: number, afterTs: number, afterId: string, limit: number, maxTs?: number): CurveRow[] {
    const rows = this.db.prepare(`
      SELECT id, ts, venue_id, market, category, side, pool, usd, tx_hash, px_approx, curve_bps
      FROM fills
      WHERE ts >= ? AND (ts > ? OR (ts = ? AND id > ?)) AND ts <= ?
      ORDER BY ts ASC, id ASC LIMIT ?
    `).all(sinceMs, afterTs, afterTs, afterId, maxTs ?? Number.MAX_SAFE_INTEGER, limit) as Array<Record<string, any>>;
    return rows.map((r) => ({
      id: r.id, ts: r.ts, venueId: r.venue_id, market: r.market, category: r.category, side: r.side,
      pool: r.pool, usd: r.usd, txHash: r.tx_hash, pxApprox: !!r.px_approx,
      curve: r.curve_bps ? JSON.parse(r.curve_bps) : null,
    }));
  }

  /** Full fills by id (order not preserved) — resolves the aggregation's
   *  top-swap/outlier selections. Chunked under SQLite's bound-param limit. */
  fillsByIds(ids: string[]): Fill[] {
    const out: Fill[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const q = part.map(() => '?').join(',');
      out.push(...(this.db.prepare(`SELECT * FROM fills WHERE id IN (${q})`).all(...part) as Array<Record<string, any>>).map(rowToFill));
    }
    return out;
  }

  /** Exact retained fill counts by UTC day and venue, with no API/query cap. */
  /** Per-(day, venue) fill counts for fills at or after `sinceMs`. Callers
   *  pass the retention cutoff: rows before it may be mid-deletion (the boot
   *  prune is capped; the worker drains the rest later), so counting them
   *  would under-report a partially pruned day. The block span places each
   *  day against a history stage's resume block with no RPC (the boot
   *  reconcile runs before the first block read). */
  fillCountsByDayVenue(sinceMs = 0): DayFillCount[] {
    const rows = this.db.prepare(`
      SELECT date(ts / 1000, 'unixepoch') AS utc_day, venue_id, COUNT(*) AS swaps,
             MIN(block_number) AS min_block, MAX(block_number) AS max_block
      FROM fills
      WHERE ts >= ?
      GROUP BY utc_day, venue_id
    `).all(sinceMs) as Array<Record<string, any>>;
    return rows.map((r) => ({
      utcDay: r.utc_day, venueId: r.venue_id, swaps: Number(r.swaps),
      minBlock: Number(r.min_block), maxBlock: Number(r.max_block),
    }));
  }

  /** One venue's stored fills summed per UTC day over [fromMs, toMs), each fill
   *  on its OWN timestamp's day. This is what a 'fills' history revision SETs
   *  the day buckets to. Callers keep the window inside retention (see
   *  fillCountsByDayVenue for why a pruned edge would under-report). */
  fillTotalsByDay(venueId: string, fromMs: number, toMs: number): Array<{ utcDay: string; usd: number; swaps: number }> {
    const rows = this.db.prepare(`
      SELECT date(ts / 1000, 'unixepoch') AS utc_day, SUM(usd) AS usd, COUNT(*) AS swaps
      FROM fills
      WHERE venue_id = ? AND ts >= ? AND ts < ?
      GROUP BY utc_day
      ORDER BY utc_day
    `).all(venueId, fromMs, toMs) as Array<Record<string, any>>;
    return rows.map((r) => ({ utcDay: r.utc_day, usd: Number(r.usd), swaps: Number(r.swaps) }));
  }

  // ── onboarding markout backfill (last ~30d per venue) ───────────────────────
  /** Insert fills only if ABSENT (ON CONFLICT DO NOTHING) — the onboarding fill
   *  scan re-decodes ranges the live tail may have already persisted, and must
   *  never clobber a live-marked fill's markouts. Returns rows actually added. */
  insertFillsIfAbsent(fills: Fill[]): number {
    this.assertWritable();
    if (!fills.length) return 0;
    this.db.exec('BEGIN');
    try {
      const added = this.runInsertIfAbsent(fills);
      this.db.exec('COMMIT');
      return added;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Converge a venue's stored fills over a re-read range onto what the current
   * build decodes there, in one transaction: `deleteIds` (decoded no longer, or
   * decoded differently) go, then `insert` lands if absent. Insert-if-absent,
   * not upsert, is what keeps a live fill's markouts and curve: the same fill,
   * decoded identically, is left exactly as the tail stored it. A changed fill
   * is in BOTH lists, so it is replaced and its markouts restart from null.
   */
  reconcileFills(deleteIds: readonly string[], insert: Fill[]): { deleted: number; inserted: number } {
    this.assertWritable();
    this.db.exec('BEGIN');
    try {
      const del = this.db.prepare(`DELETE FROM fills WHERE id = ?`);
      let deleted = 0;
      for (const id of deleteIds) deleted += Number(del.run(id).changes);
      const inserted = this.runInsertIfAbsent(insert);
      this.db.exec('COMMIT');
      return { deleted, inserted };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private runInsertIfAbsent(fills: Fill[]): number {
    if (!fills.length) return 0;
    const ins = this.db.prepare(`
      INSERT INTO fills (id, ts, block_number, venue_id, market, side, category, usd, base_amount, exec_px, px_approx, tx_hash, to_label, pool, markouts_bps, router)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING`);
    let added = 0;
    for (const f of fills) {
      const markouts = f.pxApprox ? NULL_MARKOUTS_JSON : JSON.stringify(f.markoutsBps);
      const info = ins.run(f.id, f.ts, f.blockNumber, f.venueId, f.market, f.side, f.category,
        f.usd, f.baseAmount, f.execPx, f.pxApprox ? 1 : 0, f.txHash, f.to, f.pool, markouts, f.router ?? null);
      added += Number(info.changes);
    }
    return added;
  }

  /** One venue's stored fills with `fromMs <= ts < toMs` and a block no later
   *  than `maxBlock` — what a re-read of that range must converge. */
  venueFillsInRange(venueId: string, fromMs: number, toMs: number, maxBlock: bigint): Fill[] {
    const rows = this.db.prepare(`SELECT * FROM fills WHERE venue_id = ? AND ts >= ? AND ts < ? AND block_number <= ?`)
      .all(venueId, fromMs, toMs, maxBlock) as Array<Record<string, any>>;
    return rows.map(rowToFill);
  }

  /** One-time honesty relabel for retained fills: adapters that used to
   *  hardcode a category reset their stored claims (unevidenced DIRECT →
   *  UNKNOWN); the caller guards with a meta flag so it runs once. */
  relabelCategory(venueIds: string[], from: string, to: string): number {
    this.assertWritable();
    if (!venueIds.length) return 0;
    const q = venueIds.map(() => '?').join(',');
    const info = this.db.prepare(`UPDATE fills SET category = ? WHERE category = ? AND venue_id IN (${q})`).run(to, from, ...venueIds);
    return Number(info.changes);
  }

  /** One-time reclassification of retained fills by attributed brand — e.g.
   *  FastLane rows written as ROUTER before the MEV class existed. */
  relabelCategoryByRouter(router: string, from: string, to: string): number {
    this.assertWritable();
    const info = this.db.prepare(`UPDATE fills SET category = ? WHERE category = ? AND router = ?`).run(to, from, router);
    return Number(info.changes);
  }

  /** Markets where this VENUE still has unmarked fills (all-null markouts, real
   *  execPx) older than `beforeTs` — the remark job's work list. Venue-scoped so
   *  one venue's onboarding can never skip another's later-added history. */
  remarkCandidateMarkets(venueId: string, beforeTs: number): string[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT market FROM fills
      WHERE venue_id = ? AND px_approx = 0 AND markouts_bps = ? AND ts < ?
    `).all(venueId, NULL_MARKOUTS_JSON, beforeTs) as Array<{ market: string }>;
    return rows.map((r) => r.market);
  }

  /** Earliest unmarked fill for (venue, market) — initializes the day cursor. */
  earliestRemarkCandidate(venueId: string, market: string, beforeTs: number): number | null {
    const row = this.db.prepare(`
      SELECT MIN(ts) AS t FROM fills
      WHERE venue_id = ? AND market = ? AND px_approx = 0 AND markouts_bps = ? AND ts < ?
    `).get(venueId, market, NULL_MARKOUTS_JSON, beforeTs) as { t: number | null } | undefined;
    return row?.t ?? null;
  }

  /** Unmarked fills for (venue, market) in [fromTs, toTs) — ts is already the
   *  REAL block time (the onboarding scan resolves timestamps at decode). */
  fillsForRemark(venueId: string, market: string, fromTs: number, toTs: number): Array<{ id: string; ts: number; side: string; execPx: number }> {
    const rows = this.db.prepare(`
      SELECT id, ts, side, exec_px FROM fills
      WHERE venue_id = ? AND market = ? AND px_approx = 0 AND markouts_bps = ? AND ts >= ? AND ts < ?
      ORDER BY ts ASC
    `).all(venueId, market, NULL_MARKOUTS_JSON, fromTs, toTs) as Array<Record<string, any>>;
    return rows.map((r) => ({ id: r.id, ts: r.ts, side: r.side, execPx: r.exec_px }));
  }

  /** Apply computed historical markouts in one transaction. */
  applyRemarks(rows: Array<{ id: string; markoutsBps: (number | null)[] }>): void {
    this.assertWritable();
    if (!rows.length) return;
    const upd = this.db.prepare(`UPDATE fills SET markouts_bps = ? WHERE id = ?`);
    this.db.exec('BEGIN');
    try {
      for (const r of rows) upd.run(JSON.stringify(r.markoutsBps), r.id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Drop up to `limit` fills older than `beforeMs` (retention), oldest
   *  first. Batched on purpose: one small transaction per call keeps the WAL
   *  small, where the old single boot-time DELETE of the whole backlog needed
   *  WAL room a full disk no longer had — and crash-looped prod. Returns rows
   *  removed; callers loop until it returns < limit. */
  pruneFills(beforeMs: number, limit: number = PRUNE_BATCH_ROWS): number {
    this.assertWritable();
    const info = this.db.prepare(`
      DELETE FROM fills WHERE rowid IN (SELECT rowid FROM fills WHERE ts < ? ORDER BY ts LIMIT ?)
    `).run(beforeMs, limit);
    return Number(info.changes);
  }

  /** Retention sweep: prune batches until none are left (or `maxBatches`
   *  ran). Each batch commits alone (a crash mid-sweep loses nothing — the
   *  next sweep carries on) and is followed by a truncating checkpoint: that
   *  moves the batch into the main file's FREE pages and hands the WAL's bytes
   *  back, so the sweep needs disk for one batch, never for the backlog. A
   *  checkpoint blocked by a reader ends the sweep early (done: false). */
  pruneFillsBefore(beforeMs: number, maxBatches = Number.POSITIVE_INFINITY): { removed: number; done: boolean; blocked?: true } {
    let removed = 0, done = false, blocked = false, batch = PRUNE_BATCH_ROWS;
    for (let i = 0; i < maxBatches; i++) {
      let n: number;
      try { n = this.pruneFills(beforeMs, batch); }
      catch (e) {
        // disk full: the batch's WAL didn't fit — shrink it and retry. Every
        // batch that lands frees pages (and, after the checkpoint, disk), so
        // the sweep digs itself out; at the floor, give up loudly.
        if (!isDiskFull(e) || batch <= PRUNE_MIN_BATCH_ROWS) throw e;
        batch = Math.max(PRUNE_MIN_BATCH_ROWS, Math.floor(batch / 2));
        if (!this.checkpointWal()) { blocked = true; break; } // a reader pins the WAL — retrying would only grow it
        continue;
      }
      removed += n;
      if (n < batch) {
        // backlog exhausted — but a pinned checkpoint leaves this batch in the
        // WAL, so report it like any other pin (the caller waits, not spins).
        if (this.checkpointWal()) done = true; else blocked = true;
        break;
      }
      // a busy checkpoint means this batch is still IN the WAL: stop, so one
      // sweep never stacks more than one batch there (the leaderboard worker
      // holds a snapshot across its passes). The next sweep carries on.
      if (!this.checkpointWal()) { blocked = true; break; }
      if (batch < PRUNE_BATCH_ROWS) batch = Math.min(PRUNE_BATCH_ROWS, batch * 2); // space freed — grow back
    }
    return blocked ? { removed, done, blocked: true } : { removed, done };
  }

  /** Checkpoint and TRUNCATE the WAL, returning its bytes to the filesystem.
   *  Returns false when a reader on an old snapshot blocked it — SQLite
   *  reports that as `busy: 1`, it does NOT throw, and the WAL keeps every
   *  frame (measured: 5 batches under a held read grew it 0.5 → 2.7 MB). */
  checkpointWal(): boolean {
    const r = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number } | undefined;
    return !r?.busy;
  }

  /** Bytes held by free pages — space the file keeps after deletes/drops
   *  (reused by later writes, but never returned to the disk without VACUUM). */
  freeBytes(): number {
    const pages = (this.db.prepare('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count;
    const size = (this.db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;
    return pages * size;
  }

  /** Total file size in bytes (live + free pages). */
  fileBytes(): number {
    const pages = (this.db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
    const size = (this.db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;
    return pages * size;
  }

  /** VACUUM only when vacuumPlan allows it for `availBytes` of free disk. */
  vacuumIfRoom(availBytes: number): { plan: 'skip' | 'defer' | 'run'; freeBytes: number; liveBytes: number; availBytes: number; ms: number } {
    const freeBytes = this.freeBytes();
    const fileBytes = this.fileBytes();
    const plan = vacuumPlan(freeBytes, fileBytes, availBytes);
    const t0 = Date.now();
    if (plan === 'run') this.vacuum();
    return { plan, freeBytes, liveBytes: fileBytes - freeBytes, availBytes, ms: Date.now() - t0 };
  }

  /** Rewrite the file without its free pages. Writes a full copy of the live
   *  data first, so it needs about that much free disk — callers gate it. */
  vacuum(): void {
    this.assertWritable();
    // an aborted VACUUM rolls back but leaves the WAL it grew — hand those
    // bytes back before rethrowing, so a failed attempt never nets less disk.
    try { this.db.exec('VACUUM'); }
    finally { this.checkpointWal(); }
  }

  close(): void { this.db.close(); }
}

function rowToFill(r: Record<string, any>): Fill {
  const pxApprox = !!r.px_approx;
  return {
    id: r.id, ts: r.ts, blockNumber: r.block_number, venueId: r.venue_id,
    market: r.market, side: r.side, category: r.category,
    usd: r.usd, baseAmount: r.base_amount, execPx: r.exec_px,
    // restore the approximate-price flag so a persisted pxApprox fill stays
    // excluded from markout/leaderboard stats across restarts (shared contract).
    ...(pxApprox ? { pxApprox: true } : {}),
    txHash: r.tx_hash, to: r.to_label, pool: r.pool,
    ...(r.router ? { router: r.router } : {}),
    markoutsBps: pxApprox ? nullMarkouts() : JSON.parse(r.markouts_bps),
  };
}
