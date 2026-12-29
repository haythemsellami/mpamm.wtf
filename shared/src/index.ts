/**
 * @mpamm/shared — the contract between the backend service and the frontend.
 *
 * Everything the frontend renders flows through these types. The service
 * produces them (their Rust mirror is service/crates/types), and the API's fake
 * example serves the same shapes with synthetic data; the frontend never knows
 * which.
 */

import registry from '../registry.json' with { type: 'json' };

// ──────────────────────────────────────────────────────────────────────────
// Domain vocabulary
// ──────────────────────────────────────────────────────────────────────────

/** buy/sell of the base asset (MON/BTC/ETH). */
export type Side = 'buy' | 'sell';

/** Routing classification for a fill, shown in the tape/leaderboard. `MEV` =
 *  the tx entered through auction/bundle infrastructure (e.g. FastLane) — the
 *  inner swap is searcher flow, not user routing. `UNKNOWN` = the attribution
 *  source was unavailable when the fill was decoded, so we can't say whether
 *  it was direct or routed (never guessed as DIRECT). */
export type FillCategory = 'DIRECT' | 'ROUTER' | 'AGG' | 'MEV' | 'CEX/DEX' | 'UNKNOWN';

export type DataSourceMode = 'live' | 'sim';

/**
 * Venue identity — the composable unit. Every venue (LFJ POE, Clober, …) and
 * CEX reference venue is described by one of these, produced by its
 * adapter on the backend and shipped to the frontend so NOTHING about a venue
 * is hardcoded in the core: name, color and grouping all come from here.
 *
 * `role: 'venue'` = a propAMM/on-chain venue that lands fills and shows in
 * Volume/Markouts/Leaderboard. `role: 'reference'` = a CEX benchmark venue
 * (Binance for MON/BTC/ETH, Kraken for xStocks): it provides the markout/quote reference
 * and shows only in Execution. `role: 'baseline'` = a quote-only standard-DEX
 * comparison (Uniswap v4, Kuru v2): Execution-page only — rendered as a
 * cost-envelope band, toggled OFF unless `defaultOn`, never in
 * volume/markouts/leaderboard, never ★.
 */
export interface VenueMeta {
  /** stable key used everywhere as `Fill.venueId` / `QuoteRow.venueId` (e.g. 'poe', 'clober-vault', 'bybit'). */
  id: string;
  /** display name (e.g. 'LFJ POE', 'Clober', 'Bybit'). */
  name: string;
  /** venue color per theme — the single source of truth for line/bar/swatch color. */
  color: { light: string; dark: string };
  kind: 'amm' | 'clob' | 'vault' | 'cex';
  role: 'venue' | 'reference' | 'baseline';
  /** true when a reference venue is walked as a taker (order book + fee), not at mid.
   *  Drives the "vs CEX" comparison basis; the Execution prose explains the method. */
  taker?: boolean;
  /** Reference venues: the configured taker fee (bps) their benchmark rows
   *  add. The Execution prose quotes it even while no row is live (a Kraken
   *  closure, a cold cross leg). */
  takerBps?: number;
  /** first UTC day ('YYYY-MM-DD') this venue EXISTED (deployment day, or the day
   *  its tracked history starts). Per-day views (e.g. Volume hover tooltips) omit
   *  the venue before this date — a venue that didn't exist yet must not render
   *  as "$0 / 0.0%", which reads as a live venue doing no business. Unset = shown
   *  for every day. */
  sinceUtc?: string;
  /** User-facing assumption for interpreting this venue's indicative quotes. */
  quoteNote?: string;
  /** Baselines only: shown without being turned on, its rows streamed on every
   *  quotes topic. Unset, a baseline is opt-in and streams only when asked. */
  defaultOn?: boolean;
}

// ──────────────────────────────────────────────────────────────────────────
// Constants — verified contracts & token universe (verified on-chain; the registry is the source of truth)
// ──────────────────────────────────────────────────────────────────────────

export const MONAD_CHAIN_ID = 143;

export const ADDR = {
  multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
  // Clober V2
  bookManager: '0x6657d192273731C3cAc646cc82D5F28D0CBE8CCC',
  bookViewer: '0xe424c211e2Ed8a5B6d1C57FA493C41715568D238',
  controller: '0x19b68a2b909D96c05B623050C276FBD457De8e83',
  routerGateway: '0x7B58A24C5628881a141D630f101Db433D419B372',
  liquidityVault: '0xB09684f5486d1af80699BbC27f14dd5A905da873',
  simpleOracleStrategy: '0x54cd5332b1689b6506Ce089DA5651B1A814e9E7D',
  operator: '0xCBd3C0B81A9a36356a3669A7f60A0d2F0846195B',
} as const;

/** Clober BookManager deploy block — start of on-chain history. */
export const CLOBER_DEPLOY_BLOCK = 31662843n;

export interface TokenInfo {
  symbol: string;
  address: `0x${string}`;
  decimals: number;
  /** USD stablecoin pegged to $1 (docs/architecture.md: the pair-terms reference). */
  stable: boolean;
  /** CEX `<STABLE>USDT` cross symbol used to convert a USDT-quoted reference
   *  into THIS stable's terms (e.g. USDC → 'USDCUSDT', ~±10bps of real basis).
   *  Unset = treated ≡ USDT (exact for USDT0 — it IS Tether's USDT on Monad;
   *  an approximation for unlisted stables like AUSD). */
  usdtCross?: string;
  /** Kraken USD cross for USD-quoted xStock references; no assumed stable peg. */
  usdCross?: string;
  /** This token IS Tether's USDT (USDT0 on Monad): its USDT-terms price is 1
   *  exactly, read from no book. */
  isUsdt?: true;
  /** Its `usdCross` book is too thin to anchor bp-scale spreads (Kraken
   *  AUSD/USD, 2026-12-08: ~1.7 bps wide, ~$0.9k at the touch, so one $1k order
   *  moves the mid ~±0.85 bps). A stable cross priced from it is indicative. */
  thinUsdCross?: true;
  /** the base ASSET this (non-stable) token represents when it is NOT the
   *  asset's canonical wrapper (e.g. cbBTC → 'BTC'; WBTC is already
   *  ASSETS.BTC.token). Lets `assetForToken` price alternative wrappers. */
  baseAsset?: string;
  /** Symbol of the rebasing xStock held by this ERC-4626 share. Both tokens have 18 decimals. */
  underlyingXStock?: string;
}

/**
 * MON has two on-chain representations and venues differ:
 *  - ERC-20 AMM pools (POE, Metric) use the WMON wrapper.
 *  - Clober (V4-style) books + the LiquidityVault use NATIVE MON (the zero
 *    address, via isNative()).
 * Both are the same asset (same price, 18 decimals). Treat them as MON.
 */
export const NATIVE_MON = '0x0000000000000000000000000000000000000000';
export const WMON_ADDRESS = '0x3bd359c1119da7da1d913d1c4d2b7c461115433a';

/**
 * The registry is data (shared/registry.json), read here and by the Rust
 * service, so the two can never disagree. Notes on entries that the JSON
 * cannot carry:
 *
 *  - XAUt0's address stays CHECKSUMMED: viem refuses to ABI-encode a
 *    mixed-case address whose EIP-55 checksum doesn't match, which surfaced
 *    inside multicall as a per-leg "returned no data" failure and, fail-closed,
 *    took POE (and the whole fills tail) offline on 2026-09-16. Tether Gold is
 *    priced DIRECTLY as Binance XAUTUSDT, never as a $1 stable.
 *  - Unwrapped xStocks (SPYX, QQQX, …) are rebasing: event amounts and Kraken
 *    books already use rebased units, so no issuer multiplier is applied. The
 *    unwrapped ANTx's asset key is ANTX: the wrapped share keeps the
 *    historical key ANTx, under which its prices are stored.
 *  - Wrapped xStocks (WSPYX, …) are ERC-4626 shares of the rebasing xStock
 *    (`underlyingXStock`), each with its own market and price history; ANTx
 *    keeps its original asset key.
 *  - cbBTC (Hanji's BTC) has no CEX cbBTC/BTC basis pair, so its pairs use
 *    `wrapBasisOverride: ''` (parity, Coinbase 1:1 mint/redeem) with a UI
 *    caveat, unlike WBTC's live WBTCBTC.
 *  - EURW (Newrails Euro) is a euro, not a USD stable: a base asset priced as
 *    Binance EURUSDT, at parity with the euro (it has no CEX book of its own).
 *  - USDT0 is Tether's own USDT on Monad: no cross. AUSD has no USDT cross
 *    (approximated as USDT for crypto pairs); Kraken lists AUSD/USD.
 */
export const TOKENS: Record<string, TokenInfo> = registry.tokens as unknown as Record<string, TokenInfo>;

/** A set of every token address that denotes MON (WMON wrapper + native MON). */
export const MON_ADDRESSES: ReadonlySet<string> = new Set([WMON_ADDRESS.toLowerCase(), NATIVE_MON]);

/** True if `addr` denotes MON in either representation. */
export function isMonAddress(addr: string): boolean {
  return MON_ADDRESSES.has(addr.toLowerCase());
}

/** True if a token symbol denotes MON (WMON or native MON). */
export function isMonSymbol(sym: string | undefined): boolean {
  return sym === 'WMON' || sym === 'MON';
}

/** CEX benchmark: MON, crypto, gold and euro → Binance, xStocks → Kraken. */
export type CexId = 'bybit' | 'binance' | 'kraken';

/**
 * A tradeable BASE asset. The dashboard is generic over base/quote: a venue pool
 * is `base`/`quote`, where `base` is one of these assets (priced by its `cex`)
 * and `quote` is a USD stable. `token` is the on-chain ERC-20 wrapper key in
 * TOKENS used for sizing/decoding (MON also has a native representation).
 */
export interface AssetSpec {
  /** asset key, also used as `Pair.base` (e.g. 'MON'|'BTC'|'ETH'). */
  key: string;
  /** display symbol (e.g. 'MON'). */
  symbol: string;
  /** ERC-20 wrapper token key in TOKENS (e.g. 'WMON'|'WBTC'|'WETH'). */
  token: string;
  /** CEX that prices/benchmarks this asset. */
  cex: CexId;
  /** the CEX spot symbol (e.g. 'MONUSDT'|'BTCUSDT'|'ETHUSDT'). */
  cexSymbol: string;
  /** the exchange whose archive prices past trades, where it isn't `cex` (MON: Bybit's). */
  archiveCex?: CexId;
  /** CEX wrapped/native basis symbol (Binance): the on-chain asset is a WRAPPED
   *  representation, so the native reference is multiplied by this mid to show
   *  the CEX line in wrapped terms (e.g. BTC → 'WBTCBTC', ~−5bps live; pamm.wtf
   *  does the same). Unset when wrap ≡ native (WMON, canonical WETH). */
  wrapBasisSymbol?: string;
}

/** The base-asset registry. Add an asset here + a pool in an adapter to list it. */
/** XAUt0 IS native XAUt (Tether Gold trades as Binance XAUTUSDT), so like
 *  WETH no wrap basis applies: the reference is the same instrument the token
 *  redeems for. Data: shared/registry.json. */
export const ASSETS: Record<string, AssetSpec> = registry.assets as unknown as Record<string, AssetSpec>;

/** A tracked market: a base asset vs a quote. `symbol` is the display key used
 *  as `Fill.market` / `QuoteRow.market` (e.g. 'BTC/USDC'). The quote is a USD
 *  stable by default; `quoteKind: 'asset'` marks a crypto-quoted pair (e.g.
 *  MON/ETH), whose reference quote leg is the quote ASSET's own USDT mid. */
export interface Pair {
  symbol: string;
  /** base asset key (ASSETS). */
  base: string;
  /** quote key: a stable token (TOKENS) by default, or an asset (ASSETS) when
   *  `quoteKind: 'asset'`. */
  quote: string;
  /** 'asset' = crypto-quoted pair: refPx = baseUSDT × wrap ÷ quoteUSDT (the
   *  quote asset's own CEX mid replaces the stable's USDT cross). USD sizing
   *  uses the quote asset's live USD price instead of ≡$1. */
  quoteKind?: 'asset';
  /** 'stable cross' = a stable/stable market (USDC/USDT0): `base` and `quote`
   *  are TOKENS keys (both USD stables), not ASSETS keys, and there is no base
   *  asset book. Its reference is the ratio of the two legs' USDT-terms prices
   *  (see isStableCross and the reference registry). */
  stableCross?: true;
  /** override the BASE asset's wrap-basis CEX symbol for THIS pair — different
   *  venues trade different wrappers of one asset (Metric/Clober BTC = WBTC,
   *  live 'WBTCBTC' basis; Hanji BTC = cbBTC, no CEX basis pair → '' = parity).
   *  undefined = inherit ASSETS[base].wrapBasisSymbol. */
  wrapBasisOverride?: string;
  /** Traded wrapper basis on an asset QUOTE leg (e.g. WBTCBTC). */
  quoteWrapBasisSymbol?: string;
}

/** The pair registry — THE tracked-market universe, the single source of truth.
 *  Adapters discover pools for exactly these pairs (and must not emit any other
 *  market), reference rows exist for exactly these, and markouts are routed by
 *  them. Venues quote/land fills on whichever they have a pool for; pairs no
 *  propAMM venue quotes are hidden by the UI. */
export const PAIRS: Pair[] = registry.pairs as unknown as Pair[];
// Order matters: pairFor(base, quote) resolves the FIRST match, so the
// canonical token's pair comes first (WBTC before cbBTC: 'BTC/USDC' before
// 'cbBTC/USDC', 'XAUt/BTC' before 'XAUt/cbBTC'); token-specific pairs are
// referenced by symbol. cbBTC pairs carry their own symbols so each wrapper
// gets its own reference basis. Stable/stable crosses (`stableCross`: base and
// quote are TOKENS keys, no base-asset book) are referenced by the USDT-terms
// ratio of their legs (stableLegBooks); only the three stables BTR quotes
// against each other are listed, USD1 has no cross yet.

/** Market symbols (derived from the pair registry). */
export const MARKETS: readonly string[] = PAIRS.map((p) => p.symbol);
export type Market = string;

/** The base asset for a key ('MON'|'BTC'|'ETH'). */
export function assetOf(baseKey: string): AssetSpec | undefined {
  return ASSETS[baseKey];
}
/** The pair for a market symbol. */
export function pairOf(symbol: string): Pair | undefined {
  return PAIRS.find((p) => p.symbol === symbol);
}
/** The REGISTERED pair for a (base asset, stable quote) combo — undefined when
 *  the combo isn't in the tracked universe. Adapters gate discovery/decode on
 *  this so an unregistered market can never be emitted (it would have no
 *  reference rows and no markout routing). */
export function pairFor(baseKey: string, quoteSym: string): Pair | undefined {
  return PAIRS.find((p) => p.base === baseKey && p.quote === quoteSym);
}
/** The ERC-20 wrapper TokenInfo for a base asset (WMON/WBTC/WETH). */
export function baseTokenOf(baseKey: string): TokenInfo | undefined {
  const a = ASSETS[baseKey];
  return a ? TOKENS[a.token] : undefined;
}
/** The base asset denoted by an on-chain token address (native MON, WMON, WBTC,
 *  WETH, cbBTC). Replaces MON-specific checks so adapters are asset-generic;
 *  alternative wrappers resolve via `TokenInfo.baseAsset`. */
export function assetForToken(addr: string): AssetSpec | undefined {
  const a = addr.toLowerCase();
  if (isMonAddress(a)) return ASSETS.MON;
  const canonical = Object.values(ASSETS).find((as) => TOKENS[as.token]?.address.toLowerCase() === a);
  if (canonical) return canonical;
  const alt = Object.values(TOKENS).find((t) => t.baseAsset && t.address.toLowerCase() === a);
  return alt?.baseAsset ? ASSETS[alt.baseAsset] : undefined;
}

/** The BASE wrap-basis CEX symbol effective for a pair — the pair's override
 *  (''= parity, e.g. cbBTC) or the base asset's default (WBTC → 'WBTCBTC').
 *  Shared by the live reference, the historical markout series, and the UI's
 *  basis notes so the three can never disagree. */
export function wrapBasisFor(pair: Pair): string | undefined {
  const sym = pair.wrapBasisOverride !== undefined ? pair.wrapBasisOverride : ASSETS[pair.base]?.wrapBasisSymbol;
  return sym || undefined;
}
/** Which CEX benchmarks a base asset (default Bybit). */
export function cexForBase(baseKey: string): CexId {
  return ASSETS[baseKey]?.cex ?? 'bybit';
}
/** True for a stable/stable market (`Pair.stableCross`). Its legs are TOKENS keys. */
export function isStableCross(pair: Pair): boolean {
  return pair.stableCross === true;
}
/** The CEX venue whose taker rows benchmark a market: its base asset's CEX.
 *  A stable cross has none (no base-asset book, no CEX walk); its mid is the
 *  ratio of its legs' books (stableLegBooks). */
export function refCexOf(pair: Pair): CexId | undefined {
  return isStableCross(pair) ? undefined : cexForBase(pair.base);
}
/** The books a stable's USDT-terms price is read from, in order: none for
 *  Tether's USDT itself (1), its Binance USDT book (USDC, USD1), or its Kraken
 *  USD book over Kraken's USDT/USD (AUSD). undefined = no source. */
export function stableLegBooks(key: string): { cex: CexId; symbol: string }[] | undefined {
  const t = TOKENS[key];
  if (!t) return undefined;
  if (t.isUsdt) return [];
  if (t.usdtCross) return [{ cex: 'binance', symbol: t.usdtCross }];
  return t.usdCross
    ? [
        { cex: 'kraken', symbol: t.usdCross },
        { cex: 'kraken', symbol: 'USDT/USD' },
      ]
    : undefined;
}
/** A stable cross with a leg read from a thin book (TokenInfo.thinUsdCross):
 *  its reference, bps anchor and markouts are indicative only. */
export function isIndicativeRef(pair: Pair): boolean {
  return isStableCross(pair) && [pair.base, pair.quote].some((k) => TOKENS[k]?.thinUsdCross === true);
}
/** "Binance USDCUSDT over Kraken AUSD/USD ÷ USDT/USD" (USDC/AUSD): where a stable cross's mid comes from. */
export function stableCrossRefLabel(pair: Pair): string {
  const leg = (key: string): string => {
    const books = stableLegBooks(key);
    if (!books) return `${key} (no source)`;
    if (!books.length) return `${key} = 1`;
    const cex = books[0].cex === 'binance' ? 'Binance' : 'Kraken';
    return `${cex} ${books.map((b) => b.symbol).join(' ÷ ')}`;
  };
  return `${leg(pair.base)} over ${leg(pair.quote)}`;
}

/** Notional sizes (USD) probed per pair×side in the exec matrix. */
export const SIZES_USD = [100, 1000, 10000, 100000] as const;

/** Markout horizons (seconds) joined to each pair's CEX reference (docs/architecture.md → Markouts). */
export const MARKOUT_HORIZONS = [0, 5, 10, 30, 60] as const;

// ──────────────────────────────────────────────────────────────────────────
// Quotes (Execution view, docs/architecture.md → Quote engine)
// ──────────────────────────────────────────────────────────────────────────

/** One realized quote for (venue, market, size). bid/ask are in bps vs the
 *  pair's CEX BBO mid (Binance for MON/BTC/ETH, Kraken for xStocks); px is quote-per-base
 *  (stable per base asset). */
export interface QuoteRow {
  /** which venue this quote belongs to (VenueMeta.id). */
  venueId: string;
  market: string;
  sizeUsd: number;
  bidBps: number;
  askBps: number;
  bidPx: number;
  askPx: number;
  /** ask − bid, the round-trip spread in bps. */
  spreadBps: number;
  /** false when the venue's liquidity exhausts before the full notional. */
  filledFull: boolean;
  /** true when only ONE side is executable at this size (the other side is thin /
   *  far-tick backstop): the shown side is real, the missing side is px 0 and
   *  spreadBps is not meaningful. Set by the Clober/Vault quoter (CLOB books that
   *  quote a genuine ask but no real bid at the requested size, or vice-versa). */
  oneSided?: boolean;
  /** venue fee in bps (e.g. POE getQuote fee); 0 for CLOB venues. */
  feeBps: number;
  /** realized cost vs the pair's CEX-AS-TAKER at this size, sign-normalized so
   *  positive = on-chain executes worse: cexAskBps for buying the
   *  base, cexBidBps for selling. The honest realized-vs-realized comparison.
   *  Undefined for the CEX benchmark row itself. */
  cexAskBps?: number;
  cexBidBps?: number;
  ts: number;
}

export type QuoteHeadSource = 'http' | 'ws' | 'sim';

/** Lifecycle of one block-pinned quote frame. These are server-clock epoch
 *  milliseconds so REST history and the live stream use the same timeline. */
export interface QuoteFrameTelemetry {
  /** How the server first observed the head that triggered this frame. */
  headSource: QuoteHeadSource;
  /** When the triggering head entered the server. */
  headObservedAt: number;
  /** Before any reference capture or adapter call. */
  quoteStartedAt: number;
  /** After every adapter settled and the immutable matrix was assembled. */
  quoteCompletedAt: number;
  /** Immediately before the completed snapshot enters the server stream. */
  emittedAt: number;
  /** quoteCompletedAt - quoteStartedAt. */
  durationMs: number;
  /** Primary venue id → wall time spent awaiting that adapter's quote(). */
  adapterMs: Record<string, number>;
  /** Quote-capable venue/reference ids that emitted no row in this frame and are
   *  not covered by a venue-specific explanation; a generic backstop warning is
   *  intentionally still listed so an unexplained outage remains visible. */
  missingVenues: string[];
  /** Intermediate block numbers superseded while an older frame was running. */
  coalescedBlocks: number;
}

/** Rolling view of whether the quote stream is keeping up with chain heads. */
export interface RealtimeHealth {
  headBlock: number;
  quoteBlock: number;
  lagBlocks: number;
  frameMs: number;
  headToFrameMs: number;
  /** Largest event-loop delay observed while the latest frame was built. */
  eventLoopLagMs: number;
  /** Emitted unique blocks / block-number span over the latest 60 seconds. */
  coveragePct60s: number;
  coalescedBlocks60s: number;
  headSource: QuoteHeadSource;
  wsStatus: 'disabled' | 'connecting' | 'connected' | 'fallback';
}

/** The full quote matrix for one block-triggered frame. */
export interface QuoteSnapshot {
  /** Exact proposal sampled; absent for simulation and older producers. */
  blockHash?: string;
  /** Increments when a replacement invalidates retained speculative samples. */
  revision?: number;
  /** The block's proposal time (epoch ms, rounded): what `?timing=1`
   *  measures proposal → paint from. Absent from producers that don't know it. */
  proposalTs?: number;
  block: number;
  monUsd: number;
  /** Frame emission time (equal to `frame.emittedAt` when `frame` is present).
   *  The stream omits `frame`, so this is the canonical chart/history timestamp. */
  ts: number;
  rows: QuoteRow[];
  /** REST only (`/api/quotes`, `/api/markets`, and `quoteFrame` on
   *  `/api/health`). The stream strips it: ~380 bytes of maintainer telemetry
   *  was 13–15% of every per-pair quote frame. */
  frame?: QuoteFrameTelemetry;
}

/** A compact quote history's prices per unit of relative price: offsets are
 *  `(px / mid − 1) × 1e8`, in ten-thousandths of a bp. */
export const COMPACT_QUOTE_SCALE = 1e8;

/** `GET /api/quotes/history?format=compact`: one selection's frames as the
 *  Execution chart reads them, and nothing else (the full frames are ~2.5 KB
 *  each: block hash, frame telemetry, every row's flags, fee and vs-CEX bps). */
export interface CompactQuoteHistory {
  frames: CompactQuoteFrame[];
}

export interface CompactQuoteFrame {
  block: number;
  /** The chart's time: the frame's emission (`frame.emittedAt`). */
  ts: number;
  revision?: number;
  /** The pair-terms mid every row's bps are quoted against; null while no row quotes a side. */
  mid: number | null;
  rows: CompactQuoteRow[];
}

/** Each side's offset from the frame's mid (`COMPACT_QUOTE_SCALE`), null for a
 *  side the venue doesn't quote; `mid` only for a row quoted against a mid of
 *  its own. */
export type CompactQuoteRow = [venueId: string, bid: number | null, ask: number | null, mid?: number];

export const QUOTE_CHART_WINDOW_MS = 60_000;
export const QUOTE_STATS_WINDOW_MS = 300_000;
export const QUOTE_STATS_REFRESH_MS = 5_000;

/** Equal-weight observations of executable, full-size, two-sided spreads. */
export interface QuoteStatsRow {
  venueId: string;
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  avg: number;
  sd: number;
  n: number;
  /** How far the venue's mid trails the pair's reference mid (ms), estimated
   *  by the service over the newest ~60 s of blocks. Never on the reference's
   *  own row; absent when the correlation is too weak to say. */
  lagMs?: number;
}

export interface QuoteStatsResponse {
  market: string;
  sizeUsd: number;
  /** Statistics cover (asOf - windowMs, asOf], irrespective of quote cadence. */
  asOf: number;
  windowMs: number;
  revision: number;
  rows: QuoteStatsRow[];
}

// ──────────────────────────────────────────────────────────────────────────
// Depth curves (Execution tab: BID_ASK_DEPTH)
// ──────────────────────────────────────────────────────────────────────────

/** Notional span of the depth curve (USD). The chart's y axis is log10 over
 *  exactly these decades, so the sampling grid and the axis cannot disagree. */
export const DEPTH_MIN_USD = 100;
export const DEPTH_DECADES = 4;
/** Derived, never typed twice: the axis top IS the grid top, by construction. */
export const DEPTH_MAX_USD = DEPTH_MIN_USD * 10 ** DEPTH_DECADES;
/** Samples across that span. 25 = 4 decades x 6 steps + 1, which lands EXACTLY
 *  on every SIZES_USD pill ($100/$1k/$10k/$100k): the curve and the QUOTE /
 *  ROLLING_STATS rows are then the same venue quote at the same notional, so
 *  they reconcile rather than merely agreeing in shape. Keep (samples - 1)
 *  divisible by DEPTH_DECADES to preserve that. */
export const DEPTH_SAMPLES = 25;

/** The log-spaced notionals a depth pass probes: ascending, whole dollars,
 *  deduped (a low sample count can round two steps onto the same dollar). */
export function depthSizes(samples: number = DEPTH_SAMPLES): number[] {
  const n = Math.max(2, Math.floor(samples));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const usd = Math.round(DEPTH_MIN_USD * 10 ** ((DEPTH_DECADES * i) / (n - 1)));
    if (out[out.length - 1] !== usd) out.push(usd);
  }
  return out;
}

/** One sampled notional on a venue's executable-spread curve. A side is ABSENT
 *  (not 0) when the venue has no executable price there — a one-sided book —
 *  because 0 bps would read as "quoting exactly at the mid". */
export interface DepthPoint {
  notional: number;
  /** (bidPx / refMid - 1) * 1e4 — negative, below the mid. */
  bidBps?: number;
  /** (askPx / refMid - 1) * 1e4 — positive, above the mid. */
  askBps?: number;
}

/** One venue's curve for one market, ascending by notional. */
export interface DepthCurve {
  venueId: string;
  points: DepthPoint[];
  /** The largest SAMPLED notional this venue filled in full — the curve stops
   *  there. Grid-resolution: the venue's true cap lies between this and the
   *  next sample, and nothing here extrapolates into that gap. */
  maxNotional: number;
}

/** Every active venue's depth curve for one market at one block. */
export interface DepthSnapshot {
  blockHash?: string;
  revision?: number;
  /** Venues with no executable curve for this market in this pass. */
  missingVenues?: string[];
  /** Venues and exchanges with no curve that did quote, but no size in full. Absent when none. */
  partialVenues?: string[];
  market: string;
  /** the Monad block every curve was read at (a synthetic block in sim). */
  asOfBlock: number;
  /** the pair-terms CEX mid used as the bps denominator for every point. */
  refMid: number;
  ts: number;
  venues: DepthCurve[];
}

// ──────────────────────────────────────────────────────────────────────────
// Fills (Tape, Markouts, Leaderboard — docs/architecture.md → Trades, volume, gas and markouts)
// ──────────────────────────────────────────────────────────────────────────

export interface Fill {
  id: string;
  /** which venue landed this fill (VenueMeta.id) — set by the venue's adapter. */
  venueId: string;
  market: string;
  side: Side;
  category: FillCategory;
  /** USD value of the stable quote leg (exact for base/stable pairs). */
  usd: number;
  /** base-asset amount of the fill (MON/BTC/ETH). */
  baseAmount: number;
  /** realized execution price, quote-per-base. */
  execPx: number;
  /** true when execPx/baseAmount are NOT a realized price (e.g. Clober's base
   *  leg needs the deferred tick→price). Such fills carry exact USD
   *  but no fill-quality markouts — consumers must not treat their markouts as
   *  real execution edge. */
  pxApprox?: boolean;
  txHash: string;
  /** human label for the `to`/router address. */
  to: string;
  /** brand of the known intermediary the tx entered through (tx.to) — e.g.
   *  'Relay', 'KyberSwap', '0x', a venue's own router name, or MEV-auction
   *  infrastructure ('FastLane', with category MEV). Set by attribution;
   *  absent = direct or unknown. */
  router?: string;
  /** pool/book label. */
  pool: string;
  blockNumber: number;
  ts: number;
  /** markout in bps vs the pair's CEX reference at [0,5,10,30,60]s; null until aged. */
  markoutsBps: (number | null)[];
}

/** Log index carried by a fill's deterministic `venue-txHash-logIndex` id (its
 *  trailing digits; 0 when there are none — same rule as `FILL_LOG_INDEX_SQL`
 *  in the server store). Log indexes are block-wide, so within one block they
 *  also order the transactions. */
export function fillLogIndex(id: string): number {
  const m = /(\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
}

/** Newest-first chain order: ts, then block, then log index, then id (total).
 *  `ts` is the block timestamp in whole seconds and Monad lands several blocks
 *  per second, so ts alone left same-second blocks in arbitrary order (the
 *  tape showed block N above N+1). ts leads only because it is indexed; on one
 *  chain it never disagrees with block order. */
export function compareFillsDesc(a: FillCursor, b: FillCursor): number {
  return (
    b.ts - a.ts || b.blockNumber - a.blockNumber || fillLogIndex(b.id) - fillLogIndex(a.id) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

/** A fill's position in `compareFillsDesc` order — the /api/fills keyset cursor. */
export type FillCursor = Pick<Fill, 'id' | 'ts' | 'blockNumber'>;

/** `?before=` value `<ts>:<block>:<id>`: self-contained (no row lookup), so it
 *  keeps paging even when that row was pruned or never persisted. */
export function fillCursor(f: FillCursor): string {
  return `${f.ts}:${f.blockNumber}:${f.id}`;
}

export function parseFillCursor(s: string): FillCursor | undefined {
  const m = /^(\d{1,16}):(\d{1,16}):(.{1,128})$/.exec(s);
  return m ? { ts: Number(m[1]), blockNumber: Number(m[2]), id: m[3] } : undefined;
}

// ──────────────────────────────────────────────────────────────────────────
// Volume
// ──────────────────────────────────────────────────────────────────────────

/** One venue's slice of a day: USD notional + forward-indexed swap count.
 *  Seeded (backfilled) days may carry `usd` with `swaps: 0` when the source
 *  (e.g. a subgraph) exposes volume but not a per-swap count. */
export interface VenueDaily {
  usd: number;
  swaps: number;
}

export interface DailyVolume {
  /** UTC day, 'YYYY-MM-DD'. */
  utcDay: string;
  /** per-venue slice, keyed by VenueMeta.id. Venues absent from a day are 0. */
  byVenue: Record<string, VenueDaily>;
  /** true for today's still-accumulating bucket. */
  partial: boolean;
}

// ──────────────────────────────────────────────────────────────────────────
// Quote-update gas burn ("QUOTE_UPDATE_BURN", Volume tab) — the MON each
// propAMM's own keeper spends keeping its quotes fresh (price pushes / book
// rebalances). Monad charges gas_limit (receipts report gasUsed == limit), so
// per-tx cost is exactly receipt.gasUsed × effectiveGasPrice. Venues whose
// quoting cost is NOT self-funded (external oracle, taker-paid JIT) simply
// have no series here.
// ──────────────────────────────────────────────────────────────────────────

/** One venue's quote-update burn for one UTC day. */
export interface VenueGasDaily {
  /** MON charged (gas_limit × effective price, summed over update txs). */
  mon: number;
  /** number of quote-update transactions. */
  txs: number;
}

export interface GasDay {
  utcDay: string;
  byVenue: Record<string, VenueGasDaily>;
  /** true for today's still-accumulating bucket. */
  partial: boolean;
  /** venue ids whose MON figure for THIS day is not exact (a sampled estimate
   *  migrated from before the cutover, or the cutover day holding both) — the
   *  UI prefixes their burn with ≈. Left out when every venue's is exact, and
   *  on every day by an API that predates per-day marks. */
  approx?: string[];
}

export interface GasResponse {
  days: GasDay[];
  /** venue ids whose MON figures are sampled estimates, for clients that read
   *  no per-day marks: they prefix every day's burn with ≈. The service lists
   *  only venues whose LATEST day is not exact; an API that predates per-day
   *  marks lists every venue whose gas it samples. */
  approx: string[];
  /** first UTC day after the last day with any estimate: where exact gas
   *  begins, marked on the chart. Absent when no day is an estimate, or no
   *  day follows the last one. */
  exactFromUtc?: string;
}

// ──────────────────────────────────────────────────────────────────────────
// Leaderboard aggregates — computed SERVER-side over the FULL
// window. Shipping raw fills to the browser silently truncated the 7D/30D
// windows at the fetch cap (~20k fills ≈ <2 days at Metric's rate); the
// aggregation now runs where all the rows are. Windows align with pamm.wtf
// (1d/7d/30d) — markouts are a recent-execution-quality signal, not an
// all-time archive.
// ──────────────────────────────────────────────────────────────────────────

/** Aggregation windows (days) served by /api/leaderboard. */
export const LEADERBOARD_WINDOW_DAYS = [1, 7, 30] as const;

/** Horizon INDEXES (into MARKOUT_HORIZONS) the leaderboard aggregates over
 *  (T+0/5/10/30/60s — the UI's horizon pills). */
export const LEADERBOARD_HORIZON_IDX = [0, 1, 2, 3, 4] as const;

/** Server-side group-by dimensions (the UI's GROUP BY pills). */
export const LEADERBOARD_GROUPINGS = ['protocol', 'pool', 'to', 'category'] as const;
export type LeaderboardGrouping = (typeof LEADERBOARD_GROUPINGS)[number];

/** One aggregated leaderboard row. All values are TAKER-signed; the MAKER view
 *  is a pure sign flip the client derives (pX' = −p(100−X), pnl' = −pnl,
 *  spark' = −spark), so the server never computes it twice. */
export interface LeaderboardGroupRow {
  /** group key: venueId (protocol) / pool / to-label / category ('direct' for DIRECT). */
  key: string;
  /** Pool-group display metadata. Present only when every contributing fill for
   *  this key belongs to one venue / market; the stable `key` remains the
   *  aggregation identity so enriching the label never splits history. */
  venueId?: string;
  market?: string;
  vol: number;
  swaps: number;
  /** markout-bps percentiles over the group's fills at the row's horizon. */
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  /** Σ(markout_bps × usd / 10⁴) — pool PnL at the row's horizon. */
  pnl: number;
  /** downsampled cumulative-PnL series (ts order) for the sparkline. */
  spark: number[];
}

export interface LeaderboardResponse {
  days: number;
  generatedAt: number;
  /** fills scanned in the window (pxApprox excluded) — the stats' true base. */
  totalFills: number;
  /** grouping → horizon index (string key) → top rows by volume. Only fills with
   *  a realized markout at that horizon feed a cell (nulls never coerced to 0). */
  groups: Record<LeaderboardGrouping, Record<string, LeaderboardGroupRow[]>>;
  /** horizon index → biggest single-swap winners/losers by TAKER PnL. Full fills
   *  so the client renders + re-signs them (MAKER winners = TAKER losers). */
  topSwaps: Record<string, { winners: Fill[]; losers: Fill[] }>;
  /** last-24h fills by |T+0 PnL| desc (the Markouts tab's OUTLIER_FEED). */
  outliers: Fill[];
}

// ──────────────────────────────────────────────────────────────────────────
// Markout curve (Leaderboard tab)
// ──────────────────────────────────────────────────────────────────────────
//
// The propAMM signature from Solmaz, Heimbach & Milionis, "Active Liquidity On
// Chain" (arXiv 2609.38056): the notional-weighted markout from 5s BEFORE to
// 15s after a fill. A passive pool is in the money before the fill and loses
// after it (it was picked off); a venue that reprices ahead of flow shows the
// inverse. The fixed horizons above can't show this — they start at the fill.

/** Curve offsets in seconds from the fill — dense around the fill where the
 *  shape lives, sparse after. Index positions are part of the stored format
 *  (the store's curve_bps) and must match mpamm_types::CURVE_OFFSETS_S:
 *  changing them changes the curve model. */
export const CURVE_OFFSETS_S = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 7, 10, 15] as const;

/** Monad block timestamps are WHOLE SECONDS (header and monadNewHeads alike,
 *  ~3 blocks per second), so a fill executed somewhere in [ts, ts+1s). Curve
 *  points mark at the middle of that second — the unbiased estimate (±0.5s)
 *  — where the legacy horizons mark at `ts` itself (≈0.5s early). */
export const CURVE_SECOND_MID_MS = 500;

/** A fill is QUIET (the paper's retail proxy) when the reference moved less
 *  than this from 5s before to 1s after it — flow that arrived independently of
 *  the market, so its markout level is what an uninformed taker pays. */
export const CURVE_QUIET_MOVE_BPS = 1;

/** Absolute mark time of curve offset `offsetS` for a fill stamped `ts`. */
export function curveMarkMs(ts: number, offsetS: number): number {
  return ts + CURVE_SECOND_MID_MS + offsetS * 1000;
}

/** quiet vs moving from a COMPLETE taker-signed curve: the gap between the +1s
 *  and −5s points is the reference move over that span (in bps of execPx, which
 *  differs from bps of the mid by a negligible factor). null = incomplete. */
export function curveFlow(curve: readonly (number | null)[]): CurveFlow | null {
  const from = curve[CURVE_OFFSETS_S.indexOf(-5)],
    to = curve[CURVE_OFFSETS_S.indexOf(1)];
  if (from == null || to == null) return null;
  return Math.abs(to - from) < CURVE_QUIET_MOVE_BPS ? 'quiet' : 'moving';
}

export type CurveFlow = 'quiet' | 'moving';
/** How the fill's transaction touched the TRACKED venues: the only tracked
 *  fill (`single`), several fills all taking one direction per base asset
 *  (`split` — routing / multi-hop), or both directions in one base asset
 *  (`twoSided` — the atomic-arbitrage signature: one leg buys where another
 *  sells). Legs on untracked DEXes are invisible, so `single` can still hide a
 *  venue-vs-AMM arbitrage. */
export type CurveRoute = 'single' | 'split' | 'twoSided';

/** One aggregation cell. Every fill with a complete curve lands in exactly one
 *  (venue, flow, route, category) cell, so the client can filter by summing
 *  cells — any combination of filters, without the server enumerating them. */
export interface MarkoutCurveCell {
  venueId: string;
  flow: CurveFlow;
  route: CurveRoute;
  category: FillCategory;
  fills: number;
  usd: number;
  /** Σ(usd × taker bps) per CURVE_OFFSETS_S entry. Mean = sum ÷ usd; MAKER =
   *  the negation (same convention as the leaderboard). */
  usdBps: number[];
}

export interface MarkoutCurvesResponse {
  days: number;
  generatedAt: number;
  offsetsS: number[];
  quietMoveBps: number;
  cells: MarkoutCurveCell[];
  /** every non-approximate fill in the window per venue, curve or not — the
   *  denominator for "the curve covers X% of this venue's notional". */
  coverage: Record<string, { fills: number; usd: number }>;
}

/** Linear-interpolated percentile (p in [0,1]) — the ONE implementation shared
 *  by the server aggregation and any client-side math, so numbers never drift. */
export function percentile(arr: number[], p: number): number {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i),
    hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}

// ──────────────────────────────────────────────────────────────────────────
// Market state / service status
// ──────────────────────────────────────────────────────────────────────────

/** Live-source RPC failover status, per pool. Labels only ("primary",
 *  "backup-1", "archive", "archive-backup-1") — endpoint URLs embed keys and
 *  must never reach this public shape. */
export interface RpcStatus {
  /** label of the endpoint currently serving requests. */
  active: string;
  /** true while serving from a backup instead of the primary. */
  degraded: boolean;
  /** true when no endpoint is serving — chain data is frozen. */
  down: boolean;
  /** epoch ms when the primary was left (absent while on it). */
  degradedSinceTs?: number;
}

/**
 * How far the fill tail is behind the chain head.
 *
 * Quotes and fills are separate loops: quotes read the tip, the tail decodes
 * every block in order behind one cursor. A healthy RPC chip and a moving
 * block number say nothing about that cursor, so it reports for itself.
 */
export interface TailStatus {
  /** last block whose fills are decoded and counted. */
  block: number;
  /** blocks between that and the observed head. */
  lagBlocks: number;
  /** the same distance as chain time: `lagBlocks` × the block time. An
   *  estimate; the cursor block's own timestamp is not read for it. */
  lagMs: number;
  /** true when the cursor has made no progress for a while: stuck, as opposed
   *  to behind and catching up. */
  held: boolean;
}

// ──────────────────────────────────────────────────────────────────────────
// state.notes — developer-facing telemetry
// ──────────────────────────────────────────────────────────────────────────

/** How much a note matters. 'warn' means a maintainer should look: data is
 *  degraded, held or dropped. 'info' is lifecycle and progress. */
export type NoteLevel = 'info' | 'warn';

/**
 * Every note code, `<subsystem>.<event>`.
 *
 * The code, not the wording, is what a consumer filters, groups or alerts on,
 * so it is fixed where the note is raised: the emitter already knows which
 * event this is, and nothing downstream should have to rebuild that by
 * matching prose. `msg` is free text and may be reworded any time. The
 * subsystem prefix is load-bearing too: the notes window charges its overflow
 * to the noisiest subsystem (service/mpamm/src/notes.rs).
 */
export type NoteCode =
  // RPC failover breaker — labels only.
  | 'rpc.failover'
  | 'rpc.down'
  | 'rpc.recovered'
  | 'rpc.endpoint.dropped'
  // live quote head source
  | 'quote.head.fallback'
  | 'quote.head.recovered'
  // whether quote frames keep pace with the chain head — the event; the live
  // numbers are GET /api/health
  | 'quote.realtime.degraded'
  | 'quote.realtime.recovered'
  // venue adapters: discovery, market coverage, quoting, decode
  | 'venue.discovery'
  | 'venue.discovery.degraded'
  | 'venue.discovery.failed'
  | 'venue.market.unlisted'
  | 'venue.upgraded'
  | 'venue.quarantined'
  | 'venue.quote.unavailable'
  | 'venue.quote.recovered'
  | 'venue.gas.suspect'
  | 'venue.source.failed'
  | 'venue.decode.failed'
  | 'venue.decode.skipped'
  | 'venue.foreign'
  // the live fill tail and its resume point; `held` = stuck behind the head
  | 'tail.resume'
  | 'tail.caughtup'
  | 'tail.gap.skipped'
  | 'tail.failed'
  | 'tail.timestamps.failed'
  | 'tail.archive'
  | 'tail.held'
  // deep volume history: adapter seed + the on-chain replay
  | 'backfill.start'
  | 'backfill.done'
  | 'backfill.deferred'
  | 'backfill.held'
  | 'backfill.reset'
  | 'backfill.paused'
  | 'backfill.range.skipped'
  | 'backfill.config.invalid'
  | 'backfill.reread'
  | 'backfill.reread.held'
  | 'backfill.price.live'
  // markout onboarding scan + the archived-price remark
  | 'markout.scan.start'
  | 'markout.scan.done'
  | 'markout.scan.held'
  | 'markout.remark.done'
  | 'markout.deferred'
  | 'markout.archive.pending'
  | 'markout.archive.published'
  | 'markout.archive.unsupported'
  | 'markout.paused'
  | 'markout.range.skipped'
  | 'markout.market.unregistered'
  // QUOTE_UPDATE_BURN accrual
  | 'gas.scan.start'
  | 'gas.series.reset'
  | 'gas.scan.paused'
  | 'gas.range.skipped'
  | 'gas.destination.conflict'
  | 'gas.mode.mixed'
  // CEX reference feeds
  | 'reference.starved'
  | 'reference.recovered'
  // a share-wrapper pair without its reference;
  // its return is a 'reference.recovered'
  | 'reference.parity'
  // SQLite store migrations / persistence, and the boot swap-count reconcile
  // (a closed day's stored count disagreeing with its fills)
  | 'store.migrated'
  | 'store.persist.failed'
  | 'store.swaps.drift'
  // the data source itself
  | 'source.sim';

/** The level each code is raised at. Level lives WITH the code, not at the
 *  call site, so one event cannot be a warning in one branch and an info line
 *  in another — that consistency is what makes `level` safe to alert on. A
 *  site that needs a different level needs a different code. */
export const NOTE_LEVEL: Record<NoteCode, NoteLevel> = {
  'rpc.failover': 'warn',
  'rpc.down': 'warn',
  'rpc.recovered': 'info',
  'rpc.endpoint.dropped': 'warn',
  'quote.head.fallback': 'warn',
  'quote.head.recovered': 'info',
  'quote.realtime.degraded': 'warn',
  'quote.realtime.recovered': 'info',
  'venue.discovery': 'info',
  'venue.discovery.degraded': 'warn',
  'venue.discovery.failed': 'warn',
  'venue.market.unlisted': 'warn',
  'venue.upgraded': 'warn',
  'venue.quarantined': 'warn',
  'venue.quote.unavailable': 'warn',
  'venue.quote.recovered': 'info',
  'venue.gas.suspect': 'warn',
  'venue.source.failed': 'warn',
  'venue.decode.failed': 'warn',
  'venue.decode.skipped': 'warn',
  'venue.foreign': 'warn',
  'tail.resume': 'info',
  'tail.caughtup': 'info',
  'tail.gap.skipped': 'warn',
  'tail.failed': 'warn',
  'tail.timestamps.failed': 'warn',
  'tail.archive': 'info',
  'tail.held': 'warn',
  'backfill.start': 'info',
  'backfill.done': 'info',
  'backfill.deferred': 'info',
  'backfill.held': 'info',
  'backfill.reset': 'info',
  'backfill.paused': 'warn',
  'backfill.range.skipped': 'warn',
  'backfill.config.invalid': 'warn',
  'backfill.reread': 'info',
  'backfill.reread.held': 'warn',
  'backfill.price.live': 'info',
  'markout.scan.start': 'info',
  'markout.scan.done': 'info',
  'markout.scan.held': 'info',
  'markout.remark.done': 'info',
  'markout.deferred': 'info',
  'markout.archive.pending': 'info',
  'markout.archive.published': 'info',
  'markout.archive.unsupported': 'info',
  'markout.paused': 'warn',
  'markout.range.skipped': 'warn',
  'markout.market.unregistered': 'warn',
  'gas.scan.start': 'info',
  'gas.series.reset': 'info',
  'gas.scan.paused': 'warn',
  'gas.range.skipped': 'warn',
  'gas.destination.conflict': 'warn',
  'gas.mode.mixed': 'warn',
  'reference.starved': 'warn',
  'reference.recovered': 'info',
  'reference.parity': 'warn',
  'store.migrated': 'info',
  'store.persist.failed': 'warn',
  'store.swaps.drift': 'warn',
  'source.sim': 'info',
};

/** One entry of `MarketState.notes`. */
export interface StateNote {
  /** epoch ms the note was raised (not when it was served). */
  ts: number;
  level: NoteLevel;
  code: NoteCode;
  /** the venue id this note is about, when it is about one. */
  venue?: string;
  /** the sentence a human reads: sanitized (URLs stripped) and length-capped. */
  msg: string;
}

export interface MarketState {
  chainId: number;
  block: number;
  monUsd: number;
  monChangePct: number;
  takerBps: number;
  markets: string[];
  sizesUsd: number[];
  quoteCadenceMs: number;
  source: DataSourceMode;
  /** the venue registry (adapters + CEX reference) — the frontend renders
   *  everything venue-related from this, so venues aren't hardcoded client-side. */
  venues: VenueMeta[];
  /** Discovered markets per venue; independent of the selected quote subscription. */
  quoteMarkets?: Record<string, string[]>;
  /** the indexer's own telemetry, oldest first: degradations, held cursors and
   *  lifecycle. Served for maintainers, contributors and tooling debugging the
   *  service; the dashboard does not render it. */
  notes?: StateNote[];
  /** RPC failover health (absent in sim — there is no RPC). */
  rpc?: RpcStatus;
  /** Deep-history RPC pool health — quote/tail freshness and history depth need
   *  different nodes, so they are separate failover pools (server config: RPC
   *  pools). Absent when no dedicated archive is configured (the pools are the
   *  same one) and in sim. */
  rpcArchive?: RpcStatus;
  /** Block-head/quote freshness. Absent before the first live frame, and
   *  never on the WS stream (StreamState): it is maintainer telemetry, read
   *  from `GET /api/health`. */
  realtime?: RealtimeHealth;
  /** The fill tail's lag, present ONLY while it trails the head by more than
   *  the server's threshold (and never in sim). At the tip the field is absent
   *  so a healthy state frame pays nothing for it; the header reads its
   *  presence as "fills are not live". `GET /api/health` always carries it. */
  tail?: TailStatus;
}

// ──────────────────────────────────────────────────────────────────────────
// REST payloads + WS stream protocol
// ──────────────────────────────────────────────────────────────────────────

export interface MarketsResponse {
  state: MarketState;
  quotes: QuoteSnapshot;
  fills: Fill[];
  volume: DailyVolume[];
}

/**
 * `MarketState` as it travels on the WS stream.
 *
 * The state frame is re-broadcast on EVERY head advance and again after every
 * quote (~6/s), so anything carried in it is paid for ~6 times a second by
 * every connected tab. Two fields dominated it and neither had to be there:
 * `venues` is an immutable registry (1.3KB) and `notes` is maintainer telemetry
 * the dashboard never renders (10KB) — together ~11KB of a ~12KB frame, which
 * was ~27% of ALL egress from the service (bandwidth audit, 2026-09).
 *
 * So the registry rides the hello frame ONCE per connection and `notes` never
 * rides the stream at all. Both remain on `GET /api/markets` — which is
 * brotli'd at the edge and re-fetched on connect and on every reconnect — so
 * nothing is lost for maintainers or external consumers.
 *
 * `realtime` is the same kind of field: quote-pace telemetry the dashboard
 * once printed as a strip of numbers nobody comparing venues could act on. It
 * is served by `GET /api/health`, beside the latest frame's own telemetry
 * (`quoteFrame`), and a sustained problem raises `quote.realtime.degraded`.
 */
export type StreamState = Omit<MarketState, 'venues' | 'notes' | 'realtime'> & {
  /** present ONLY on the hello frame; later frames omit it and the client keeps
   *  the registry it already holds. */
  venues?: VenueMeta[];
};

export type StreamMessage =
  | { ch: 'state'; data: StreamState }
  | { ch: 'quotes'; data: QuoteSnapshot }
  | { ch: 'fill'; data: Fill }
  /** Stored fills under the tape changed server-side — a today re-read
   *  replaced or deleted some — so a client holding a tape reloads it. Rides
   *  the fill channel so it reaches exactly those clients; one-off, never per
   *  tick (the egress budget), and never replayed as a topic snapshot. */
  | { ch: 'fill'; resync: true; data?: undefined }
  | { ch: 'volume'; data: DailyVolume }
  /** CLOSED days' volume changed server-side (a history revision re-derived
   *  them), so a client holding the Volume snapshot reloads it. Frames carry
   *  only the day blocks add to (today's, or yesterday's for blocks stamped
   *  before midnight); this is the one way any other day's change reaches an
   *  open tab. Sent once per revision, never per tick, never replayed as a
   *  topic snapshot. */
  | { ch: 'volume'; resync: true; data?: undefined }
  /** A day's quote-update gas whenever blocks add to it (today's, or
   *  yesterday's for blocks stamped before midnight), at most once a second:
   *  the client folds it into the `GET /api/gas` series. */
  | { ch: 'gas'; data: GasDay }
  /** CLOSED days' gas changed server-side (a gas revision re-costed them):
   *  a client holding the series reloads `GET /api/gas`. Once per revision. */
  | { ch: 'gas'; resync: true; data?: undefined };

export const STREAM_PATH = '/stream';

export * from './stream.js';
