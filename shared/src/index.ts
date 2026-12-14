/**
 * @mpamm/shared — the contract between the backend service and the frontend.
 *
 * Everything the frontend renders flows through these types (docs/architecture.md: data model + system shape). The
 * backend produces them from either real chain/Bybit data (LiveDataSource) or
 * the simulator (SimDataSource); the frontend never knows which.
 */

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
 * (Bybit for MON, Binance for BTC/ETH): it provides the markout/quote reference
 * and shows only in Execution. `role: 'baseline'` = a quote-only standard-DEX
 * comparison (Uniswap v4): Execution-page only — rendered as a cost-envelope
 * band, toggled OFF by default, never in volume/markouts/leaderboard, never ★.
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
}

// ──────────────────────────────────────────────────────────────────────────
// Constants — verified contracts & token universe (verified on-chain; the registry is the source of truth)
// ──────────────────────────────────────────────────────────────────────────

export const MONAD_CHAIN_ID = 143;

/** The dashboard's ORIGINAL v0.1 launch-history date — now only the sim's
 *  synthetic-history start and the default for the (currently unused) adapter
 *  backfill() seed hook. Real venue history replays on-chain from each
 *  adapter's own `backfillFromUtc` (its deploy / first-activity day). */
export const HISTORY_START_UTC = '2026-05-13';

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
  /** USD stablecoin pegged to $1 (docs/architecture.md: pair-terms reference). */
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
 * MON has two on-chain representations and venues differ (docs/architecture.md):
 *  - ERC-20 AMM pools (POE, Metric) use the WMON wrapper.
 *  - Clober (V4-style) books + the LiquidityVault use NATIVE MON (the zero
 *    address, via isNative()).
 * Both are the same asset (same price, 18 decimals). Treat them as MON.
 */
export const NATIVE_MON = '0x0000000000000000000000000000000000000000';
export const WMON_ADDRESS = '0x3bd359c1119da7da1d913d1c4d2b7c461115433a';

// ANTx is the historical asset key for the wrapped share. Keep it for stored prices.
const xStocks = [
  ['SPYx', '0x90a2a4c76b5d8c0bc892a69ea28aa775a8f2dd48'],
  ['QQQx', '0xa753a7395cae905cd615da0b82a53e0560f250af'],
  ['EWYx', '0x299c95eb52bfd5bc98d924bce17197b64864589b'],
  ['NVDAx', '0xc845b2894dbddd03858fd2d643b4ef725fe0849d'],
  ['TSLAx', '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0'],
  ['SMHx', '0x8d512a03600981b8e86556fd5c0fbdd726fe1821'],
  ['SPCXx', '0x68fa48b1c2fe52b3d776e1953e0e782b5044ce28'],
  ['MUx', '0xf6a873bae4ba1b304e45df52a4b7d176e1c6a8c4'],
  ['SKHYx', '0x58100046a4afcd4ee4fadbd4244f3f895a341c56'],
  ['ANTx', '0x909369940f22dc1c143ac78753a33f41597138b1'],
] as const;
const stockAssets = xStocks.map(([symbol, address]) => ({
  key: symbol === 'ANTx' ? 'ANTX' : symbol, symbol, token: symbol.toUpperCase(), address,
}));

// Each wrapped unit has its own market and price history. Keep ANTx's existing asset key.
const wrappedXStocks = [
  ['TSLAx', '0xc3fdbe3a68ee5de461d30415a8165cf9aefe1171'],
  ['NVDAx', '0xa8ddb5cd96b5222afe198316e9a57caa642850d5'],
  ['SPYx', '0xe7e553cd128f0011777323a0b44a7b96ea1cb540'],
  ['QQQx', '0x4c1ae29c159838fc1b224636e28e086eb69101f7'],
  ['EWYx', '0x021b40617982074748c81a19d22046cc2548c3be'],
  ['ANTx', '0xabec6aeab037b77c09a2a99264f9c81a35b02649'],
  ['SPCXx', '0x8e2eed8b8b5e13ea7bf38e50d7821d2c57309072'],
  ['MUx', '0xe2047ee3bddb5c99ae428ab83df63f8730698e30'],
  ['SKHYx', '0x6215a58ed045d71f2561aaabe54f4c885c522998'],
  ['SMHx', '0x23c4bddea5e7e284fb4027c6050bc5e6f7fae23f'],
] as const;
const shareAssets = wrappedXStocks.map(([underlying, address]) => {
  const symbol = `w${underlying}`;
  return { underlying, address, symbol, token: symbol.toUpperCase(), key: underlying === 'ANTx' ? 'ANTx' : symbol };
});

export const TOKENS: Record<string, TokenInfo> = {
  USDC: { symbol: 'USDC', address: '0x754704bc059f8c67012fed69bc8a327a5aafb603', decimals: 6, stable: true, usdtCross: 'USDCUSDT', usdCross: 'USDC/USD' },
  USDT0: { symbol: 'USDT0', address: '0xe7cd86e13ac4309349f30b3435a9d337750fc82d', decimals: 6, stable: true, usdCross: 'USDT/USD', isUsdt: true }, // Tether's omnichain USDT — ≡ USDT, no cross
  AUSD: { symbol: 'AUSD', address: '0x00000000efe302beaa2b3e6e1b18d08d69a9012a', decimals: 6, stable: true, usdCross: 'AUSD/USD', thinUsdCross: true }, // no USDT cross; Kraken lists AUSD/USD
  USD1: { symbol: 'USD1', address: '0x111111d2bf19e43c34263401e0cad979ed1cdb61', decimals: 18, stable: true, usdtCross: 'USD1USDT' },
  WMON: { symbol: 'WMON', address: WMON_ADDRESS, decimals: 18, stable: false },
  MON: { symbol: 'MON', address: NATIVE_MON, decimals: 18, stable: false },
  WBTC: { symbol: 'WBTC', address: '0x0555e30da8f98308edb960aa94c0db47230d2b9c', decimals: 8, stable: false },
  WETH: { symbol: 'WETH', address: '0xee8c0e9f1bffb4eb878d8f15f368a02a35481242', decimals: 18, stable: false },
  XAUT0: {
    symbol: 'XAUt0',
    // checksummed: viem refuses to ABI-encode a mixed-case address whose EIP-55
    // checksum doesn't match (InvalidAddressError) — which surfaced inside
    // multicall as a per-leg "returned no data" failure and, fail-closed,
    // took POE (and with it the whole fills tail) offline on 2026-09-16.
    address: '0x01bFF41798a0BcF287b996046Ca68b395DbC1071',
    decimals: 6,
    stable: false,
    // Tether Gold (1 XAUt0 = 1 fine troy oz, Swiss vault). ThogAMM added it to
    // its on-chain token registry (pool 0xce389e78…, read via getTokens on
    // 2026-09-15: 8 tokens, 56 directed markets). Volatile like a base asset —
    // never a $1 stable. Priced DIRECTLY as Binance XAUTUSDT (the same XAUt
    // instrument trades there, so no PAXG-parity proxy is involved).
  },
  // Unwrapped, rebasing xStocks. Event amounts and Kraken books already use
  // rebased token units; applying an issuer multiplier again double-counts it.
  ...Object.fromEntries(stockAssets.map(({ token, symbol, address }) =>
    [token, { symbol, address, decimals: 18, stable: false }])),
  ...Object.fromEntries(shareAssets.map(({ token, symbol, address, underlying }) =>
    [token, { symbol, address, decimals: 18, stable: false, underlyingXStock: underlying }])),
  // Coinbase wrapped BTC (Hanji's BTC representation). NO CEX lists a cbBTC/BTC
  // basis pair, so cbBTC pairs use wrapBasisOverride: '' (parity — Coinbase 1:1
  // mint/redeem keeps it ~sub-bp) with a UI caveat, unlike WBTC's live WBTCBTC.
  CBBTC: { symbol: 'cbBTC', address: '0xd18b7ec58cdf4876f6afebd3ed1730e4ce10414b', decimals: 8, stable: false, baseAsset: 'BTC' },
};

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

/** CEX benchmark: MON → Bybit, crypto/gold → Binance, xStocks → Kraken. */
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
  /** CEX wrapped/native basis symbol (Binance): the on-chain asset is a WRAPPED
   *  representation, so the native reference is multiplied by this mid to show
   *  the CEX line in wrapped terms (e.g. BTC → 'WBTCBTC', ~−5bps live; pamm.wtf
   *  does the same). Unset when wrap ≡ native (WMON, canonical WETH). */
  wrapBasisSymbol?: string;
}

/** The base-asset registry. Add an asset here + a pool in an adapter to list it. */
export const ASSETS: Record<string, AssetSpec> = {
  MON: { key: 'MON', symbol: 'MON', token: 'WMON', cex: 'bybit', cexSymbol: 'MONUSDT' },
  BTC: { key: 'BTC', symbol: 'BTC', token: 'WBTC', cex: 'binance', cexSymbol: 'BTCUSDT', wrapBasisSymbol: 'WBTCBTC' },
  ETH: { key: 'ETH', symbol: 'ETH', token: 'WETH', cex: 'binance', cexSymbol: 'ETHUSDT' },
  // XAUt0 IS native XAUt (Tether Gold itself trades as Binance XAUTUSDT), so —
  // like WETH — no wrap basis applies: the CEX reference is the same instrument
  // the on-chain token redeems for, not a proxy for it (PAXG exists but would
  // introduce an untraded XAUt/PAXG basis; the direct symbol avoids it).
  XAUt: { key: 'XAUt', symbol: 'XAUt', token: 'XAUT0', cex: 'binance', cexSymbol: 'XAUTUSDT' },
  ...Object.fromEntries(stockAssets.map(({ key, symbol, token }): [string, AssetSpec] =>
    [key, { key, symbol, token, cex: 'kraken', cexSymbol: `${symbol}/USD` }])),
  ...Object.fromEntries(shareAssets.map(({ key, symbol, token, underlying }): [string, AssetSpec] =>
    [key, { key, symbol, token, cex: 'kraken', cexSymbol: `${underlying}/USD` }])),
};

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
export const PAIRS: Pair[] = [
  { symbol: 'MON/USDC', base: 'MON', quote: 'USDC' },
  { symbol: 'BTC/USDC', base: 'BTC', quote: 'USDC' },
  { symbol: 'ETH/USDC', base: 'ETH', quote: 'USDC' },
  { symbol: 'MON/USDT0', base: 'MON', quote: 'USDT0' },
  { symbol: 'MON/AUSD', base: 'MON', quote: 'AUSD' },
  { symbol: 'MON/USD1', base: 'MON', quote: 'USD1' },
  { symbol: 'BTC/USDT0', base: 'BTC', quote: 'USDT0' },
  { symbol: 'BTC/AUSD', base: 'BTC', quote: 'AUSD' },
  { symbol: 'ETH/USDT0', base: 'ETH', quote: 'USDT0' },
  { symbol: 'ETH/AUSD', base: 'ETH', quote: 'AUSD' },
  // Hanji's markets (cbBTC ≠ WBTC — distinct market symbols so each wrapper
  // gets ITS OWN reference basis; sharing 'BTC/USDC' would mis-mark cbBTC by
  // the live WBTC basis). NB pairFor(base, quote) resolves the CANONICAL pair
  // (first match) — token-specific pairs like these are referenced by symbol.
  { symbol: 'cbBTC/USDC', base: 'BTC', quote: 'USDC', wrapBasisOverride: '' },
  { symbol: 'cbBTC/USDT0', base: 'BTC', quote: 'USDT0', wrapBasisOverride: '' },
  { symbol: 'cbBTC/AUSD', base: 'BTC', quote: 'AUSD', wrapBasisOverride: '' },
  { symbol: 'MON/ETH', base: 'MON', quote: 'ETH', quoteKind: 'asset' },
  { symbol: 'BTC/MON', base: 'BTC', quote: 'MON', quoteKind: 'asset' },
  { symbol: 'BTC/ETH', base: 'BTC', quote: 'ETH', quoteKind: 'asset' },
  { symbol: 'cbBTC/MON', base: 'BTC', quote: 'MON', quoteKind: 'asset', wrapBasisOverride: '' },
  { symbol: 'cbBTC/ETH', base: 'BTC', quote: 'ETH', quoteKind: 'asset', wrapBasisOverride: '' },
  // WBTC/cbBTC applies WBTCBTC to the WBTC base leg. The asset-quoted reference
  // uses native BTC for the cbBTC quote leg, so cbBTC parity is implicit rather
  // than a wrap-basis override.
  { symbol: 'WBTC/cbBTC', base: 'BTC', quote: 'BTC', quoteKind: 'asset' },
  // Stable/stable crosses: both legs are USD stables, so there is no base-asset
  // book. The reference is the USDT-terms ratio (reference registry). Only the
  // three stables BTR quotes against each other are listed; USD1 has no cross yet.
  { symbol: 'USDC/USDT0', base: 'USDC', quote: 'USDT0', stableCross: true },
  { symbol: 'USDC/AUSD', base: 'USDC', quote: 'AUSD', stableCross: true },
  { symbol: 'USDT0/AUSD', base: 'USDT0', quote: 'AUSD', stableCross: true },
  { symbol: 'XAUt/USDC', base: 'XAUt', quote: 'USDC' },
  { symbol: 'XAUt/USDT0', base: 'XAUt', quote: 'USDT0' },
  { symbol: 'XAUt/AUSD', base: 'XAUt', quote: 'AUSD' },
  { symbol: 'XAUt/MON', base: 'XAUt', quote: 'MON', quoteKind: 'asset' },
  { symbol: 'XAUt/ETH', base: 'XAUt', quote: 'ETH', quoteKind: 'asset' },
  // WBTC, the canonical BTC token, first: pairFor(base, quote) resolves the
  // first match, and the cbBTC cross is referenced by its symbol.
  { symbol: 'XAUt/BTC', base: 'XAUt', quote: 'BTC', quoteKind: 'asset', quoteWrapBasisSymbol: 'WBTCBTC' },
  { symbol: 'XAUt/cbBTC', base: 'XAUt', quote: 'BTC', quoteKind: 'asset' },
  ...stockAssets.flatMap(({ key: base, symbol }, i, stocks): Pair[] => [
    ...['USDC', 'USDT0', 'AUSD'].map((quote) => ({ symbol: `${symbol}/${quote}`, base, quote })),
    ...['MON', 'ETH', 'XAUt', ...stocks.slice(0, i).map((a) => a.key)].map((quote): Pair => ({ symbol: `${symbol}/${ASSETS[quote].symbol}`, base, quote, quoteKind: 'asset' })),
    { symbol: `${symbol}/BTC`, base, quote: 'BTC', quoteKind: 'asset', quoteWrapBasisSymbol: 'WBTCBTC' },
    { symbol: `${symbol}/cbBTC`, base, quote: 'BTC', quoteKind: 'asset' },
  ]),
  ...shareAssets.map(({ key, symbol }) => ({ symbol: `${symbol}/USDC`, base: key, quote: 'USDC' })),
];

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
  return t.usdCross ? [{ cex: 'kraken', symbol: t.usdCross }, { cex: 'kraken', symbol: 'USDT/USD' }] : undefined;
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

/** Markout horizons (seconds) joined to each pair's CEX reference (docs/architecture.md: fill stream). */
export const MARKOUT_HORIZONS = [0, 5, 10, 30, 60] as const;

// ──────────────────────────────────────────────────────────────────────────
// Quotes (Execution view, docs/architecture.md: quote poller)
// ──────────────────────────────────────────────────────────────────────────

/** One realized quote for (venue, market, size). bid/ask are in bps vs the
 *  pair's CEX BBO mid (Bybit for MON, Binance for BTC/ETH); px is quote-per-base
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
   *  positive = on-chain executes worse (docs/architecture.md: fill stream): cexAskBps for buying the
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

export const QUOTE_CHART_WINDOW_MS = 60_000;
export const QUOTE_STATS_WINDOW_MS = 300_000;
export const QUOTE_STATS_REFRESH_MS = 5_000;

/** Equal-weight observations of executable, full-size, two-sided spreads. */
export interface QuoteStatsRow {
  venueId: string;
  p5: number; p25: number; p50: number; p75: number; p95: number;
  avg: number; sd: number; n: number;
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
    const usd = Math.round(DEPTH_MIN_USD * 10 ** (DEPTH_DECADES * i / (n - 1)));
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
  market: string;
  /** the Monad block every curve was read at (a synthetic block in sim). */
  asOfBlock: number;
  /** the pair-terms CEX mid used as the bps denominator for every point. */
  refMid: number;
  ts: number;
  venues: DepthCurve[];
}

// ──────────────────────────────────────────────────────────────────────────
// Fills (Tape, Markouts, Leaderboard — docs/architecture.md: fill stream)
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
   *  leg needs the deferred tick→price; docs/architecture.md: fill stream). Such fills carry exact USD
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
  return b.ts - a.ts || b.blockNumber - a.blockNumber || fillLogIndex(b.id) - fillLogIndex(a.id)
    || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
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
// Volume (docs/architecture.md: data model)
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
}

export interface GasResponse {
  days: GasDay[];
  /** venue ids whose MON figures are sampled estimates — the UI prefixes
   *  their burn with ≈. Every venue with resolved gas sources: 'blocks' mode
   *  samples both counts and cost, 'logs' mode keeps counts exact but still
   *  samples receipts for cost. */
  approx: string[];
}

// ──────────────────────────────────────────────────────────────────────────
// Leaderboard aggregates (docs/architecture.md: API) — computed SERVER-side over the FULL
// window. Shipping raw fills to the browser silently truncated the 7D/30D
// windows at the fetch cap (~20k fills ≈ <2 days at Metric's rate); the
// aggregation now runs where all the rows are. Windows align with pamm.wtf
// (1d/7d/30d) — markouts are a recent-execution-quality signal, not an
// all-time archive.
// ──────────────────────────────────────────────────────────────────────────

/** Aggregation windows (days) served by /api/leaderboard. */
export const LEADERBOARD_WINDOW_DAYS = [1, 7, 30] as const;

/** Horizon INDEXES (into MARKOUT_HORIZONS) the leaderboard aggregates over
 *  (T+0/10/30/60s — the UI's horizon pills). */
export const LEADERBOARD_HORIZON_IDX = [0, 2, 3, 4] as const;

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
  p5: number; p25: number; p50: number; p75: number; p95: number;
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
// Markout curve (Leaderboard tab — docs/architecture.md: Markout curve)
// ──────────────────────────────────────────────────────────────────────────
//
// The propAMM signature from Solmaz, Heimbach & Milionis, "Active Liquidity On
// Chain" (arXiv 2609.38056): the notional-weighted markout from 5s BEFORE to
// 15s after a fill. A passive pool is in the money before the fill and loses
// after it (it was picked off); a venue that reprices ahead of flow shows the
// inverse. The fixed horizons above can't show this — they start at the fill.

/** Curve offsets in seconds from the fill — dense around the fill where the
 *  shape lives, sparse after. Index positions are part of the stored format
 *  (fills.curve_bps): change it and bump CURVE_MODEL_VERSION (server/src/db.ts),
 *  which nulls every stored curve. */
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
  const from = curve[CURVE_OFFSETS_S.indexOf(-5)], to = curve[CURVE_OFFSETS_S.indexOf(1)];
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
  const lo = Math.floor(i), hi = Math.ceil(i);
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
 * to the noisiest subsystem (server/src/notes.ts).
 */
export type NoteCode =
  // RPC failover breaker (server/src/chain/failover.ts) — labels only.
  | 'rpc.failover' | 'rpc.down' | 'rpc.recovered' | 'rpc.endpoint.dropped'
  // live quote head source (server/src/chain/heads.ts)
  | 'quote.head.fallback' | 'quote.head.recovered'
  // whether quote frames keep pace with the chain head (datasource/live.ts:
  // checkRealtimeDegraded) — the event; the live numbers are GET /api/health
  | 'quote.realtime.degraded' | 'quote.realtime.recovered'
  // venue adapters: discovery, market coverage, quoting, decode
  | 'venue.discovery' | 'venue.discovery.degraded' | 'venue.discovery.failed'
  | 'venue.market.unlisted' | 'venue.upgraded' | 'venue.quarantined'
  | 'venue.quote.unavailable' | 'venue.quote.recovered' | 'venue.gas.suspect'
  | 'venue.source.failed' | 'venue.decode.failed' | 'venue.decode.skipped' | 'venue.foreign'
  // the live fill tail and its resume point; `held` = stuck behind the head
  | 'tail.resume' | 'tail.caughtup' | 'tail.gap.skipped' | 'tail.failed' | 'tail.timestamps.failed' | 'tail.archive'
  | 'tail.held'
  // deep volume history: adapter seed + the on-chain replay
  | 'backfill.start' | 'backfill.done' | 'backfill.deferred' | 'backfill.held'
  | 'backfill.reset' | 'backfill.paused' | 'backfill.range.skipped' | 'backfill.config.invalid'
  | 'backfill.reread' | 'backfill.reread.held' | 'backfill.price.live'
  // markout onboarding scan + the archived-price remark
  | 'markout.scan.start' | 'markout.scan.done' | 'markout.scan.held'
  | 'markout.remark.done' | 'markout.deferred' | 'markout.archive.pending' | 'markout.archive.published' | 'markout.archive.unsupported'
  | 'markout.paused' | 'markout.range.skipped' | 'markout.market.unregistered'
  // QUOTE_UPDATE_BURN accrual (server/src/gas.ts)
  | 'gas.scan.start' | 'gas.series.reset' | 'gas.scan.paused'
  | 'gas.range.skipped' | 'gas.destination.conflict' | 'gas.mode.mixed'
  // CEX reference feeds
  | 'reference.starved' | 'reference.recovered'
  // a share-wrapper pair without its reference (server/src/wrapper-rates.ts);
  // its return is a 'reference.recovered'
  | 'reference.parity'
  // SQLite store migrations / persistence, and the boot swap-count reconcile
  // (a closed day's stored count disagreeing with its fills)
  | 'store.migrated' | 'store.persist.failed' | 'store.swaps.drift'
  // the data source itself
  | 'source.sim';

/** The level each code is raised at. Level lives WITH the code, not at the
 *  call site, so one event cannot be a warning in one branch and an info line
 *  in another — that consistency is what makes `level` safe to alert on. A
 *  site that needs a different level needs a different code. */
export const NOTE_LEVEL: Record<NoteCode, NoteLevel> = {
  'rpc.failover': 'warn', 'rpc.down': 'warn', 'rpc.recovered': 'info', 'rpc.endpoint.dropped': 'warn',
  'quote.head.fallback': 'warn', 'quote.head.recovered': 'info',
  'quote.realtime.degraded': 'warn', 'quote.realtime.recovered': 'info',
  'venue.discovery': 'info', 'venue.discovery.degraded': 'warn', 'venue.discovery.failed': 'warn',
  'venue.market.unlisted': 'warn', 'venue.upgraded': 'warn', 'venue.quarantined': 'warn',
  'venue.quote.unavailable': 'warn', 'venue.quote.recovered': 'info', 'venue.gas.suspect': 'warn',
  'venue.source.failed': 'warn', 'venue.decode.failed': 'warn', 'venue.decode.skipped': 'warn', 'venue.foreign': 'warn',
  'tail.resume': 'info', 'tail.caughtup': 'info', 'tail.gap.skipped': 'warn', 'tail.failed': 'warn', 'tail.timestamps.failed': 'warn', 'tail.archive': 'info',
  'tail.held': 'warn',
  'backfill.start': 'info', 'backfill.done': 'info', 'backfill.deferred': 'info', 'backfill.held': 'info',
  'backfill.reset': 'info', 'backfill.paused': 'warn', 'backfill.range.skipped': 'warn', 'backfill.config.invalid': 'warn',
  'backfill.reread': 'info', 'backfill.reread.held': 'warn', 'backfill.price.live': 'info',
  'markout.scan.start': 'info', 'markout.scan.done': 'info', 'markout.scan.held': 'info',
  'markout.remark.done': 'info', 'markout.deferred': 'info', 'markout.archive.pending': 'info', 'markout.archive.published': 'info', 'markout.archive.unsupported': 'info',
  'markout.paused': 'warn', 'markout.range.skipped': 'warn', 'markout.market.unregistered': 'warn',
  'gas.scan.start': 'info', 'gas.series.reset': 'info', 'gas.scan.paused': 'warn',
  'gas.range.skipped': 'warn', 'gas.destination.conflict': 'warn', 'gas.mode.mixed': 'warn',
  'reference.starved': 'warn', 'reference.recovered': 'info', 'reference.parity': 'warn',
  'store.migrated': 'info', 'store.persist.failed': 'warn', 'store.swaps.drift': 'warn',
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
   *  service (docs/architecture.md: public notes); the dashboard does not
   *  render it. */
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
   *  only today; this is the one way a closed day reaches an open tab. Sent
   *  once per revision, never per tick, never replayed as a topic snapshot. */
  | { ch: 'volume'; resync: true; data?: undefined };

export const STREAM_PATH = '/stream';

export * from './stream.js';
