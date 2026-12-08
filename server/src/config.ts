import { DEPTH_SAMPLES, SIZES_USD, HISTORY_START_UTC } from '@shared';

const env = process.env;

/** comma-separated env list → trimmed, non-empty entries. */
function list(v: string): string[] {
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Remove empty HTTP slots together with their WS peer so later nodes cannot
 * inherit a different provider's subscription. */
function pairedBackups(http: string, ws: string): { http: string[]; ws: string[] } {
  const sockets = ws.split(',').map((s) => s.trim());
  const peers = http.split(',').map((s, i) => ({ http: s.trim(), ws: sockets[i] ?? '' })).filter((p) => p.http);
  return { http: peers.map((p) => p.http), ws: peers.map((p) => p.ws) };
}

const hotBackups = pairedBackups(env.RPC_HTTP_BACKUP_URLS ?? env.RPC_BACKUP_URLS ?? 'https://rpc.monad.xyz', env.RPC_WS_BACKUP_URLS ?? '');
const depthBackups = pairedBackups(env.RPC_DEPTH_BACKUP_URLS ?? '', env.RPC_DEPTH_WS_BACKUP_URLS ?? '');

function num(key: string, dflt: number): number {
  const v = env[key];
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

export type SourcePref = 'sim' | 'live';

export const config = {
  // API_PORT (not PORT) so the backend never collides with a dev-tool/preview
  // manager that injects PORT for the frontend.
  port: num('API_PORT', 8787),
  /** When set, serve the built frontend (web/dist) from this path same-origin
   *  (production single-service). Unset in dev — Vite serves the frontend. */
  webDist: env.WEB_DIST ?? '',
  // Production default: live (real Monad RPC + CEX references). Set DATA_SOURCE=sim to
  // run the fully offline deterministic simulator instead.
  source: (env.DATA_SOURCE?.toLowerCase() === 'sim' ? 'sim' : 'live') as SourcePref,

  // ── RPC pools ───────────────────────────────────────────────────────────────
  // Workload-specific pools, because no single Monad endpoint should carry
  // latency-critical quotes, high-resolution depth and deep history together.
  //
  //   HOT     block-triggered quotes + fills tail. Quotes have an isolated HTTP
  //           batch lane while endpoint/failover state stays shared. The ONLY
  //           thing that matters is distance to the tip: a node seven blocks behind quotes 2.3s-old prices, and
  //           no amount of local tuning recovers that.
  //   DEPTH   demanded 25-point curves in a child process. This wants a
  //           tip-fresh but separately provisioned endpoint so it cannot spend
  //           HOT's request quota. Unset falls back to HOT for compatibility.
  //   ARCHIVE volume backfill, markout onboarding, gas passes, blockAtOrAfter.
  //           These binary-search from block 0 and replay months-old ranges, so
  //           lag is irrelevant and RETENTION is everything — and the tip-fresh
  //           fullnodes prune to ~1.6 days.
  //
  // The archive contract is logs + headers + receipts at ANY depth, AND
  // historical code state: GasTracker.creationBlock() bisects eth_getCode from
  // block 0 to find a destination's deployment (gas.ts). That last one is easy
  // to miss because nothing else needs historical state — every other
  // block-pinned read pins the CURRENT head.
  //
  // They must be separate pools rather than one ordered list, because failover
  // cannot bridge them: a pruned block answers with a JSON-RPC error, and
  // chain/failover.ts deliberately never switches endpoints on those (a revert
  // or a range-cap probe proves the node is ALIVE). So a fullnode primary with
  // an archive backup does not degrade onto the archive — every deep cursor
  // holds forever while the endpoint that could serve it sits idle.
  rpcHttp: env.RPC_HTTP_URL ?? 'https://rpc.monad.xyz',
  /** Optional hot-node WebSocket. Monad proposal heads drive quote
   *  evaluation immediately; the HTTP head poll remains active as a watchdog
   *  and as the fallback while the subscription reconnects. */
  rpcWs: env.RPC_WS_URL ?? '',
  /** Positional peers of RPC_HTTP_BACKUP_URLS; an empty slot means HTTP only. */
  rpcWsBackups: hotBackups.ws,
  rpcWarmMs: Math.max(5_000, num('RPC_WARM_MS', 15_000)),
  /** Ordered failover RPCs behind the hot primary (comma-separated). Default:
   *  the public RPC, so every deployment survives a provider outage with zero
   *  config. Set to "" to opt out (single-endpoint behavior). RPC_BACKUP_URLS
   *  is the pre-split name, still honored so a live deploy keeps its backups
   *  through the rollout. */
  rpcBackups: hotBackups.http,
  /** Dedicated endpoint for the high-resolution depth worker. The worker is a
   *  separate process either way (so ABI decoding cannot pause the quote event
   *  loop); setting this to a separately-provisioned endpoint also isolates RPC
   *  execution capacity and rate limits. Unset falls back to the hot endpoint
   *  for local/dev compatibility and is called out at boot. */
  rpcDepth: env.RPC_DEPTH_URL ?? '',
  rpcDepthWs: env.RPC_DEPTH_WS_URL ?? '',
  rpcDepthBackups: depthBackups.http,
  rpcDepthWsBackups: depthBackups.ws,
  /** Deep-history primary. UNSET (the default) means the archive pool IS the hot
   *  pool — exactly the single-client behavior that predates the split, so an
   *  unconfigured deployment is unaffected. Set it only when the hot primary
   *  cannot serve venue-lifetime ranges (i.e. it is a pruning fullnode). */
  rpcArchive: env.RPC_ARCHIVE_URL ?? '',
  /** Ordered failover RPCs behind the archive primary. Default: NONE.
   *
   *  The public endpoint is deliberately not the default here, unlike the hot
   *  pool. It serves headers/logs/receipts to block 0, but REFUSES historical
   *  code state — `eth_getCode` at an old block answers "Block requested not
   *  found. Request might be querying historical state" (measured). Failing
   *  over to it would satisfy every crawl except GasTracker.creationBlock(),
   *  whose bootstrap path returns WITHOUT storing its fingerprint on a probe
   *  failure, so that venue's gas would retry forever while the pool reported
   *  itself perfectly healthy. No backup is the honest configuration: the
   *  breaker holds, the cursors hold, and state.notes says the archive is down.
   *  Set this only to an endpoint that meets the FULL archive contract above.
   *  A non-empty list is rejected at boot when RPC_ARCHIVE_URL is unset. */
  rpcArchiveBackups: list(env.RPC_ARCHIVE_BACKUP_URLS ?? ''),

  bybitRest: env.BYBIT_REST_URL ?? 'https://api.bybit.com',
  bybitWs: env.BYBIT_WS_URL ?? 'wss://stream.bybit.com/v5/public/spot',
  bybitSymbol: env.BYBIT_SYMBOL ?? 'MONUSDT',

  // Binance spot — the CEX reference for non-MON assets (BTC/ETH); MON has no
  // Binance spot so it stays on Bybit. Symbols come from the asset registry.
  // Defaults are Binance's OFFICIAL public market-data mirror (binance.vision):
  // identical engine data + the same REST/WS interfaces, but NOT geo-blocked —
  // api.binance.com returns HTTP 451 from US IPs (e.g. US cloud hosts), which
  // silently starved the BTC/ETH references in prod. We only consume public
  // market data, so the mirror is strictly the better default everywhere.
  binanceRest: env.BINANCE_REST_URL ?? 'https://data-api.binance.vision',
  binanceWs: env.BINANCE_WS_URL ?? 'wss://data-stream.binance.vision',

  /** Bybit taker fee (bps) for the MON benchmark — default Supreme VIP (4.5 bps),
   *  Bybit's top PUBLISHED spot tier: the advanced-trader benchmark, matching the
   *  Binance-VIP9 philosophy below (PRO/MM tiers go lower but aren't published). */
  takerBps: num('TAKER_BPS', 4.5),
  /** Binance taker fee (bps) for the BTC/ETH benchmark — default VIP9 (2.25 bps). */
  binanceTakerBps: num('BINANCE_TAKER_BPS', 2.25),
  krakenWs: env.KRAKEN_WS_URL ?? 'wss://ws.kraken.com/v2',
  // Kraken Pro xStocks highest published volume tier ($1B+), 2026-10-27.
  // https://www.kraken.com/features/fee-schedule#xstocks
  krakenXstockTakerBps: num('KRAKEN_XSTOCK_TAKER_BPS', 2.5),
  /** Simulator cadence. Live quote evaluation is driven by observed blocks. */
  quoteIntervalMs: num('QUOTE_INTERVAL_MS', 500),
  /** HTTP new-head watchdog/fallback cadence. This is deliberately well below
   *  Monad's ~300ms block interval so phase drift cannot systematically hide a
   *  block when RPC_WS_URL is absent or unavailable. */
  headPollMs: num('HEAD_POLL_MS', 75),
  /** Fills-tail loop cadence (ms). It is independent of block-triggered quote
   *  evaluation, so log tailing never stretches quote freshness. */
  tailIntervalMs: num('TAIL_INTERVAL_MS', 500),

  sizesUsd: [...SIZES_USD],
  /** Quotes expire with their block; history/tail transports keep reliable retries. */
  quoteDeadlineMs: Math.max(50, num('QUOTE_DEADLINE_MS', 250)),
  quoteHttpBatch: (env.QUOTE_HTTP_BATCH ?? 'off') === 'on',
  quoteHttpBatchSize: Math.max(1, num('QUOTE_HTTP_BATCH_SIZE', 8)),
  analyticsWorkerHeapMb: Math.max(64, num('ANALYTICS_WORKER_HEAP_MB', 128)),

  // ── depth curves (Execution tab: BID_ASK_DEPTH) ────────────────────────────
  /** The curve runs in an isolated, demand-driven worker process. The main
   *  realtime service only stores and fans out its already-serialized result;
   *  it never constructs, encodes or decodes the 25-point RPC workload. */
  depthEnabled: (env.DEPTH ?? 'on').toLowerCase() !== 'off',
  /** Samples across the grid — see @shared DEPTH_SAMPLES for why 25 is the
   *  value that makes the curve reconcile with the SIZE pills exactly. */
  depthSamples: num('DEPTH_SAMPLES', DEPTH_SAMPLES),
  /** Zero follows each observed head. Positive values explicitly cap starts;
   * pending heads coalesce while a bounded pass handles all demanded markets. */
  depthMinIntervalMs: Math.max(0, num('DEPTH_MIN_INTERVAL_MS', 0)),

  /** getLogs span the tail ATTEMPTS. Measured caps: the devcore4 fleet serves
   *  1000 blocks per call, the public endpoint 413s above ~100. Sized for the
   *  fleet — a narrower endpoint is handled by getLogsChunked's shrink rather
   *  than by pricing every request for the weakest possible node. */
  getLogsChunk: num('GETLOGS_CHUNK', 900),
  /** Narrowest span we degrade to, and the floor every adaptive crawl shrinks
   *  toward. Proven to work on the public endpoint, so a failover down to it
   *  keeps serving instead of 413ing every call. MUST stay <= backfillChunk:
   *  the deep crawls start at backfillChunk and shrink to this, so a floor
   *  above the start would leave them nowhere to go. */
  getLogsMinChunk: num('GETLOGS_MIN_CHUNK', 90),

  // ── history (persist-forward indexer) ──────────────────────────────────────
  /** SQLite file — authoritative daily-volume history + lastProcessedBlock. */
  dbPath: env.DB_PATH ?? 'data/mpamm.db',
  /** Clober Goldsky subgraph — one-time seed of historical daily volume. */
  subgraphUrl: env.SUBGRAPH_URL ?? 'https://api.goldsky.com/api/public/project_clsljw95chutg01w45cio46j0/subgraphs/v2-subgraph-monad/latest/gn',
  /** First UTC day to seed history from. */
  seedSinceUtc: env.SEED_SINCE_UTC ?? HISTORY_START_UTC,
  /** Snapshot persistence cadence (ms). */
  persistMs: num('PERSIST_MS', 5000),
  /** Periodic re-discovery cadence (ms) — re-runs each adapter's discover() so
   *  mid-run/missed pool state self-heals from its authoritative source. */
  rediscoverMs: num('REDISCOVER_MS', 600_000),
  /** Max tail-cursor gap to gap-fill on restart (else cold-start at tip — the
   *  hole's fills are LOST). UNLIMITED by default: the windowed tail
   *  (TAIL_WINDOW_BLOCKS) bounds gap-fill memory per window, so an outage gap
   *  of any size only costs catch-up time — the old 200k default silently
   *  dropped a ~216k-block hole after the 2026-09-16 crash-loop and the day's
   *  volume stayed undercounted. Set explicitly ONLY on a range-limited RPC
   *  that cannot serve old logs, and treat the tail.gap.skipped warning it
   *  raises as "fills were lost" (recoverable via BACKFILL_RESET). */
  gapFillMaxBlocks: num('GAPFILL_MAX_BLOCKS', Number.MAX_SAFE_INTEGER),
  /** Decoded fills are persisted; rows older than this are pruned. The
   *  leaderboard's widest window is 30d (and the markout onboarding scans
   *  30d back), so 31 full UTC days is the floor — the cutoff is aligned to
   *  a UTC day start (see retentionCutoffMs). */
  fillsRetentionDays: num('FILLS_RETENTION_DAYS', 31),
  /** how often the rolling retention sweep runs (ms); each sweep deletes at
   *  most PRUNE_MAX_BATCHES × 1k rows so it never monopolises the writer. */
  pruneIntervalMs: num('PRUNE_INTERVAL_MS', 10 * 60_000),
  pruneMaxBatches: num('PRUNE_MAX_BATCHES', 50),
  /** batches the SYNCHRONOUS boot prune may run before handing the rest of a
   *  backlog to the worker sweep. Small on purpose: boot blocks the event
   *  loop, and an unbounded boot prune crash-looped prod on 2026-09-29 (the
   *  old host killed a process whose /api/health stopped answering for ~50s).
   *  Railway's rollout check passes before this runs and never re-probes, so
   *  nothing kills a long prune there — it just stalls quotes and the WS. */
  pruneBootMaxBatches: num('PRUNE_BOOT_MAX_BATCHES', 5),

  // ── on-chain backfill (background) ──────────────────────────────────────────
  /** Replay each opted-in adapter's Swap logs from its `backfillFromUtc` to seed
   *  deep daily-volume history without a subgraph. Runs in the background (never
   *  blocks boot or the live tail), resumes across restarts, self-heals per boot
   *  until complete. Set BACKFILL=off to disable (e.g. a range-limited RPC). */
  backfillEnabled: (env.BACKFILL ?? 'on').toLowerCase() !== 'off',
  /** Starting getLogs span for backfill — auto-shrinks on an RPC range error and
   *  floors at getLogsMinChunk, so it runs as wide as the node allows without 413s. */
  backfillChunk: num('BACKFILL_CHUNK', 800),
  /** Delay between backfill chunks (ms) — paces requests under the RPC rate cap. */
  backfillPaceMs: num('BACKFILL_PACE_MS', 40),
  /** Merge + persist backfilled volume (and advance the resume cursor) every N chunks. */
  backfillMergeEvery: num('BACKFILL_MERGE_EVERY', 50),
  /** ONBOARDING markout backfill: once per venue, scan its last N days of fills
   *  on-chain (real block timestamps) and mark them against the exchanges'
   *  ARCHIVED prices (Bybit orderbook BBO mids / Binance 1s klines — see
   *  server/src/history/cex.ts), so a newly added venue starts with its
   *  leaderboard window populated instead of empty. Bounded to the UI's widest
   *  window (30d) on purpose — the display never goes deeper (pamm.wtf-aligned),
   *  so venue-lifetime marking would be cost without product. Resumable across
   *  boots; MARKOUT_BACKFILL=off disables. */
  markoutBackfill: (env.MARKOUT_BACKFILL ?? 'on').toLowerCase() !== 'off',
  markoutBackfillDays: num('MARKOUT_BACKFILL_DAYS', 30),
  /** Retry cadence for DEFERRED markout backfills (ms). Bybit's book archive
   *  for a UTC day publishes ~00:00–00:02 UTC the next day, and a day's marks
   *  also need the NEXT day's file (horizons past midnight); this sweep
   *  re-probes (HEAD, cheap) and marks the deferred days as soon as they land
   *  — no restart needed. */
  markoutRetryMs: num('MARKOUT_RETRY_MS', 6 * 3_600_000),
  /** ONE-SHOT full re-scan trigger: comma-separated venue ids (e.g. "metric").
   *  On boot, clears those venues' backfill done-flag + cursor so their history
   *  re-scans from backfillFromUtc — use after switching to a better archive RPC
   *  to recover skipped holes. Applied once per VALUE (a marker meta remembers
   *  it), so redeploys don't re-trigger; to re-run again later, change the value
   *  (e.g. "metric@2"). The SET-per-day merge keeps re-scans idempotent. */
  backfillReset: env.BACKFILL_RESET ?? '',

  /** QUOTE_UPDATE_BURN (Volume tab): track the MON each venue's own keeper
   *  spends on price updates (adapter gasSources()). GAS_METRIC=off disables
   *  the tracker (the API then serves whatever was already persisted). */
  gasMetric: (env.GAS_METRIC ?? 'on').toLowerCase() !== 'off',
  /** logs-mode receipt sampling: per processed chunk, fetch at most this many
   *  receipts (evenly strided) and scale by the chunk's tx count. Counts stay
   *  EXACT; the cost is an estimate the UI marks ≈ — most pushes ride the
   *  ~100 gwei base-fee floor at a flat limit, but the rare heavy/expensive
   *  ones carry a large share of a spiky day, so 40 lands ~5-10% off
   *  (ThogAMM 2026-09-03: exact 3,454 MON vs 3,332 served). Raising it
   *  tightens that roughly with the square root of the sample. */
  gasReceiptSamplePerChunk: num('GAS_RECEIPT_SAMPLE_PER_CHUNK', 40),
  /** blocks-mode (no-event oracles, e.g. POE setData): sample one block every
   *  N blocks via eth_getBlockReceipts and scale by the stride. Only sound for
   *  near-constant-cadence keepers — POE pushes exactly once per block. */
  gasSampleStrideBlocks: num('GAS_SAMPLE_STRIDE_BLOCKS', 1000),
  /** max tail-loop iterations (logs: chunks, blocks: sampled strides) one venue
   *  may run per gas pass — a TIME SLICE, so a months-deep rebuild can't starve
   *  the other venues' today-accrual for hours (the pass loop round-robins;
   *  cursors commit at slice end, so slicing is exactly as crash-safe as the
   *  loops already were). ~600 ≈ 1-2 min of paced work. */
  gasSliceChunks: num('GAS_SLICE_CHUNKS', 600),
  /** idle sleep between gas tail passes once caught up to head (ms). */
  gasTailMs: num('GAS_TAIL_MS', 60_000),
  /** BTR LP NAV tracker: re-arm delay once caught up (lp-nav-tracker.ts). */
  lpNavTailMs: num('LP_NAV_TAIL_MS', 300_000),
  /** BTR LP NAV tracker, opt-in (LP_NAV_METRIC=on, default off). Its pre-v14 walk reads
   *  archive logs (archive RPC) and its v14 sampler makes eth_calls, so it runs only when enabled. */
  lpNavMetric: (env.LP_NAV_METRIC ?? 'off').toLowerCase() === 'on',
} as const;

// Archive backups without an archive primary are a no-op that LOOKS configured:
// the deep crawls would keep riding the hot pool while an operator believes they
// have a fallback. Same fail-loud rule as the chunk config below — a setting
// that silently does nothing must not boot.
if (!config.rpcArchive && config.rpcArchiveBackups.length > 0) {
  throw new Error(
    'RPC_ARCHIVE_BACKUP_URLS is set but RPC_ARCHIVE_URL is not — the archive backups would never be used ' +
    '(with no archive primary the deep crawls run on the hot pool). Set RPC_ARCHIVE_URL, or unset/empty RPC_ARCHIVE_BACKUP_URLS.',
  );
}

// Fail LOUD at boot on a chunk misconfiguration rather than degrading quietly.
// The three deep crawls start at backfillChunk and shrink toward getLogsMinChunk;
// with the floor above the start they can never shrink, so their `catch` would
// reclassify a legitimate "range too large" as an unreadable archive hole and
// SKIP it — silently undercounting exactly the way this project refuses to.
// Same reasoning as the fail-loud venue registry: a bad config should not boot.
if (config.getLogsMinChunk > config.backfillChunk) {
  throw new Error(
    `GETLOGS_MIN_CHUNK (${config.getLogsMinChunk}) must be <= BACKFILL_CHUNK (${config.backfillChunk}) — ` +
    'the backfill and gas crawls start at BACKFILL_CHUNK and shrink toward GETLOGS_MIN_CHUNK; ' +
    'a floor above the start leaves them nowhere to shrink and turns range errors into skipped ranges.',
  );
}
if (config.getLogsMinChunk > config.getLogsChunk) {
  throw new Error(
    `GETLOGS_MIN_CHUNK (${config.getLogsMinChunk}) must be <= GETLOGS_CHUNK (${config.getLogsChunk}) — ` +
    'the tail attempts GETLOGS_CHUNK and narrows toward the floor, never the other way round.',
  );
}
if (config.getLogsMinChunk < 1 || config.getLogsChunk < 1) {
  throw new Error('GETLOGS_CHUNK and GETLOGS_MIN_CHUNK must both be >= 1 block.');
}

export type Config = typeof config;
