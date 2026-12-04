import type { PublicClient } from 'viem';
import type { QuoteRow, Fill, Side, FillCategory, VenueMeta, Pair } from '@shared';
import { ADDR, TOKENS, ASSETS, PAIRS, pairFor, assetForToken } from '@shared';
import { bookViewerAbi, bookManagerAbi, liquidityVaultAbi, routerGatewayAbi, simpleOracleStrategyAbi, CLOBER_MIN_PRICE } from '../chain/abis.js';
import { fromUnits, toUnits, shortHex } from '../util.js';
import { KNOWN_ROUTERS } from '../attribution.js';
import type { UsdPricer } from '../pricer.js';
import type { VenueAdapter, AdapterContext, LogBundle } from './adapter.js';
import { createQuoteOutageLatch, quoteOutageReason, type MulticallOutcome, type QuoteOutage } from './quote-health.js';

/** Clober display venue — the ONE venue this adapter surfaces. Its per-theme
 *  color is the single source of truth for the frontend. Displayed as plain
 *  "Clober": the oracle vault (their "Rebalancer" + Strategy) runs the books
 *  that carry 100.0% of Clober's lifetime volume (measured from their subgraph
 *  — non-vault books total ~$38k ever), so the vault IS the venue. The id keeps
 *  its historical value so persisted history survives the rename.
 *  sinceUtc = the vault books' true first trading day (their subgraph's
 *  earliest BookDayData — 2025-10-28), same anchor as backfillFromUtc. */
// color: sky in BOTH themes — the old light brown-gold sat next to Binance's
// gold, and the old dark lavender was near-identical to Hanji's and the UI
// accent purple. Palette validated (CVD/contrast, both surfaces).
const CLOBER_VAULT_VENUE: VenueMeta = { id: 'clober-vault', name: 'Clober', color: { light: '#0284C7', dark: '#0284C7' }, kind: 'vault', role: 'venue', sinceUtc: '2025-10-28' };

/**
 * Clober V2 — best-effort live integration (docs/legacy/architecture.md: propAMM scope, quote poller, fill stream), generic over
 * base/quote (MON/USDC, BTC/USDC, ETH/USDC — the vault runs mirror books for each).
 *
 * A Clober "market" (base/stable) is a pair of one-directional books; quoting
 * targets the book whose base == the input token. Deep discovery from the deploy
 * block is impractical on the public RPC (getLogs is range-capped), so this scans
 * recent Open logs to build a book cache + vault-bookId set; if that yields
 * nothing, Clober rows are simply absent (allowFailure, docs/legacy/architecture.md: operations). MON uses NATIVE
 * MON (zero address) on Clober; BTC/ETH use their ERC-20 (WBTC/WETH).
 */

const ZERO = '0x0000000000000000000000000000000000000000';
/** Per-side sanity band (bps from the CEX mid): a quote side priced beyond
 *  ±this is a far-tick backstop / mispriced resting order, not executable
 *  liquidity. Verified on-chain against live Clober vault books. */
const PER_SIDE_BAND_BPS = 2000;

export interface CloberBook {
  bookId: bigint;
  base: string;   // token address (lower)
  quote: string;
  unitSize: bigint;
  baseSym?: string;
  quoteSym?: string;
  isVault: boolean;
}

export interface CloberMarket {
  market: string;         // 'BTC/USDC'
  stable: string;
  baseAsset: string;      // ASSETS key ('MON'|'BTC'|'ETH')
  baseToken: string;      // wrapper TOKENS key ('WMON'|'WBTC'|'WETH') — for pricing/sizing
  baseDec: number;        // base asset decimals (WBTC = 8!)
  /** book with base = the base asset (quote = stable) — used to quote SELL base. */
  baseBook?: CloberBook;
  /** book with base = stable (quote = the base asset) — used to quote BUY base. */
  stableBook?: CloberBook;
}

const tokenBySym = (sym: string) => TOKENS[sym];
const symByAddr = (addr: string): string | undefined =>
  Object.values(TOKENS).find((t) => t.address.toLowerCase() === addr.toLowerCase())?.symbol;

type CloberSubgraphBookRow = { id: string; unitSize: string; base: { id: string }; quote: { id: string }; pool: { id: string } | null };

/**
 * The registered pair a book's base-asset token trades against `stableSym`.
 * Resolving by asset alone is wrong for alternative wrappers: cbBTC and WBTC
 * are both asset BTC, and `pairFor` returns the canonical 'BTC/USDC' — so a
 * WBTC book would also be assembled into 'cbBTC/USDC' (and a cbBTC book
 * decoded as 'BTC/USDC'), each marked against the other wrapper's basis. An
 * alternative wrapper (TokenInfo.baseAsset) maps to its token-specific pair;
 * the canonical wrapper / native MON maps to the canonical pair.
 */
export function cloberPairForToken(addr: string, stableSym: string): { pair: Pair; tokenKey: string } | undefined {
  const asset = assetForToken(addr);
  if (!asset) return undefined;
  const alt = Object.entries(TOKENS).find(([, t]) => t.baseAsset && t.address.toLowerCase() === addr.toLowerCase());
  const pair = alt
    ? PAIRS.find((p) => p.symbol === `${alt[1].symbol}/${stableSym}` && p.base === asset.key && p.quote === stableSym)
    : pairFor(asset.key, stableSym);
  return pair ? { pair, tokenKey: alt ? alt[0] : asset.token } : undefined;
}

/** Assemble markets from a book cache for exactly the REGISTERED pairs (@shared
 *  PAIRS — the tracked universe), preferring the vault book per direction so
 *  venue attribution + quoting are consistent across every discovery path and
 *  live merge. Books for unregistered combos stay in the cache but never form a
 *  market (and decode drops their Takes). */
export function assembleCloberMarkets(books: Map<string, CloberBook>): CloberMarket[] {
  const markets: CloberMarket[] = [];
  for (const pair of PAIRS) {
    const asset = ASSETS[pair.base];
    const t = TOKENS[pair.quote];
    if (!asset || !t?.stable) continue;
    const st = t.address.toLowerCase();
    let baseBook: CloberBook | undefined, stableBook: CloberBook | undefined, tokenKey: string | undefined;
    for (const b of books.values()) {
      if (b.quote === st) {
        const hit = cloberPairForToken(b.base, t.symbol);
        if (hit?.pair === pair && (!baseBook || (b.isVault && !baseBook.isVault))) { baseBook = b; tokenKey = hit.tokenKey; }
      }
      if (b.base === st) {
        const hit = cloberPairForToken(b.quote, t.symbol);
        if (hit?.pair === pair && (!stableBook || (b.isVault && !stableBook.isVault))) { stableBook = b; tokenKey ??= hit.tokenKey; }
      }
    }
    const baseTok = tokenKey ? TOKENS[tokenKey] : undefined;
    if ((baseBook || stableBook) && tokenKey && baseTok) markets.push({ market: pair.symbol, stable: t.symbol, baseAsset: asset.key, baseToken: tokenKey, baseDec: baseTok.decimals, baseBook, stableBook });
  }
  return markets;
}

/** Build a base/stable CloberBook from an Open event's args; null if not base/stable. */
export function cloberBookFromOpen(a: any, vault: Set<string>): CloberBook | null {
  const base = String(a.base).toLowerCase(), quote = String(a.quote).toLowerCase();
  const bBase = assetForToken(base), bQuote = assetForToken(quote);
  if (!!bBase === !!bQuote) return null; // need exactly one base-asset side
  const baseSym = symByAddr(base), quoteSym = symByAddr(quote);
  const stableSym = bBase ? quoteSym : baseSym;
  if (!stableSym || !TOKENS[stableSym]?.stable) return null;
  const id = String(a.id);
  return {
    bookId: BigInt(a.id), base, quote, unitSize: BigInt(a.unitSize),
    baseSym, quoteSym, isVault: vault.has(id),
  };
}

/** The fills tail's own finality margin (tailFills; the gas tracker's too):
 *  Monad logs and state at the tip can still mutate away. A book learned as
 *  the vault's is cached for good, so a provisional Vault.Open, seen in a log
 *  or a read, would count that book's Takes as vault flow forever. */
const FINALITY_MARGIN = 5n;

/** Build a book cache + vault set from recent Open logs, then assemble the
 *  base/stable markets we can quote. `lookback` blocks back from
 *  FINALITY_MARGIN behind the head: the adapter caches these books for fills. */
export async function discoverClober(client: PublicClient, getLogs: AdapterContext['getLogs'], lookback = 4000): Promise<{ books: Map<string, CloberBook>; markets: CloberMarket[]; vault: Set<string> }> {
  const head = (await client.getBlockNumber()) - FINALITY_MARGIN;
  const from = head > BigInt(lookback) ? head - BigInt(lookback) : 0n;
  const books = new Map<string, CloberBook>();
  const vault = new Set<string>();

  try {
    const vlogs = (await getLogs({
      address: ADDR.liquidityVault as `0x${string}`, fromBlock: from, toBlock: head,
      events: liquidityVaultAbi.filter((x: any) => x.type === 'event'),
    })) as any[];
    for (const l of vlogs) {
      if (l.args?.bookIdA !== undefined) vault.add(String(l.args.bookIdA));
      if (l.args?.bookIdB !== undefined) vault.add(String(l.args.bookIdB));
    }
  } catch { /* tolerate */ }

  try {
    const opens = (await getLogs({
      address: ADDR.bookManager as `0x${string}`, fromBlock: from, toBlock: head,
      events: bookManagerAbi.filter((x: any) => x.type === 'event' && x.name === 'Open'),
    })) as any[];
    for (const l of opens) {
      const a = l.args; if (!a) continue;
      const id = String(a.id);
      const b = cloberBookFromOpen(a, vault);
      if (b) books.set(id, b);
    }
  } catch { /* tolerate */ }

  return { books, markets: assembleCloberMarkets(books), vault };
}

/** Clober's own fallback for its Monad subgraph: @clober/v2-sdk 1.0.3
 *  (constants/chain-configs/subgraph.js, FALLBACK_SUBGRAPH_URL for chain 143)
 *  and app.clober.io both try it when the Goldsky primary fails. Goldsky has
 *  answered 404 "Subgraph not found" for every Clober subgraph since at least
 *  2026-10-27. Discovery only decides what the Execution tab quotes at boot:
 *  decode() asks the chain which books are the vault's (readCloberBooks). */
export const CLOBER_SUBGRAPH_FALLBACK_URL = 'https://api.subgraph.ormilabs.com/api/public/27ad58eb-e12c-4b7b-8df8-0560d8e26b37/subgraphs/v2-subgraph-monad/latest/gn';

/** The endpoints to try, in order: the configured one (SUBGRAPH_URL), then
 *  Clober's fallback, once each. */
export function cloberSubgraphUrls(primary: string): string[] {
  return [...new Set([primary, CLOBER_SUBGRAPH_FALLBACK_URL].filter(Boolean))];
}

/** An endpoint's host for notes and errors, or undefined when it does not
 *  parse. Never throws: SUBGRAPH_URL is not validated, and a throw while
 *  reporting one endpoint would skip the endpoints after it. */
export function cloberEndpointLabel(url: string): string | undefined {
  try { return new URL(url).host; } catch { return undefined; }
}

/** Run one whole read against each endpoint in turn; the first to succeed
 *  wins. Whole reads, not single requests: two indexers can stand at
 *  different heights, and paging across both could skip or repeat a book.
 *  Throws with every endpoint's failure when none answers. */
export async function withCloberSubgraph<T>(urls: readonly string[], read: (url: string) => Promise<T>): Promise<{ value: T; url: string }> {
  const failures: string[] = [];
  for (const url of urls) {
    const host = cloberEndpointLabel(url);
    // Skipped, not fetched: fetch's error would quote the value back, and the
    // note scrubber only strips well-formed URLs (the value may hold a key).
    if (!host) { failures.push('SUBGRAPH_URL is not a valid URL'); continue; }
    try { return { value: await read(url), url }; }
    catch (e) { failures.push(`${host}: ${(e as Error).message}`); }
  }
  throw new Error(`subgraph unavailable (${failures.join('; ')})`);
}

/**
 * Discover Clober books from the subgraph (docs/legacy/architecture.md: history) — the public RPC
 * can't enumerate them. Yields each base/stable book's id + base/quote + unitSize,
 * and `Book.pool != null` marks vault (propAMM) books. Live quotes and fills then
 * hit the chain (getExpectedOutput / Take logs).
 */
export async function discoverCloberViaSubgraph(
  url: string,
): Promise<{ books: Map<string, CloberBook>; markets: CloberMarket[]; vault: Set<string> }> {
  const addrs = Object.values(TOKENS).map((t) => `"${t.address.toLowerCase()}"`).join(',');
  const rows: CloberSubgraphBookRow[] = [];
  for (let skip = 0; ; skip += 500) {
    const query = `{ books(first: 500, skip: ${skip}, orderBy: id, orderDirection: asc, where: { base_in: [${addrs}], quote_in: [${addrs}] }) { id unitSize base { id } quote { id } pool { id } } }`;
    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }), signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`subgraph ${res.status}`);
    const j: any = await res.json();
    if (Array.isArray(j?.errors) && j.errors.length) throw new Error(`subgraph GraphQL error: ${j.errors[0]?.message ?? 'unknown'}`);
    const page = j?.data?.books as CloberSubgraphBookRow[] | undefined;
    if (!Array.isArray(page)) throw new Error('subgraph response missing books');
    rows.push(...page);
    if (page.length < 500) break;
  }

  const books = new Map<string, CloberBook>();
  const vault = new Set<string>();
  for (const r of rows) {
    const { id, book, isVault } = parseSubgraphBook(r);
    if (book) books.set(id, book);
    if (book && isVault) vault.add(id);
  }

  return { books, markets: assembleCloberMarkets(books), vault };
}

/** What the chain says about a book a Take hit: not the vault's, or the
 *  vault's with its base/stable book (null when outside that scope). */
export type CloberBookVerdict = { vault: false; atBlock: bigint } | { vault: true; atBlock: bigint; book: CloberBook | null };

/** A log's place in the chain. */
export type CloberLogPos = { block: bigint; logIndex: number };
const isBefore = (a: CloberLogPos, b: CloberLogPos): boolean => a.block < b.block || (a.block === b.block && a.logIndex < b.logIndex);

/**
 * The FIRST LiquidityVault.Open of each book the vault has paired: a
 * Vault.Open scan of blocks 37,272,487 (the proxy's creation) to 38,486,629
 * found these two and no other.
 * open() is permissionless and ADOPTS a book that is already open (`_open`:
 * `if (!bookManager.isOpened(id)) bookManager.open(...)`,
 * clober-dex/clober-liquidity-vault src/LiquidityVault.sol), and both pairs
 * here were adopted: neither tx emits a BookManager.Open. A Take on one of
 * these books before its Open was never the vault's. bookPair() and the
 * subgraph's `pool` flag both say a book IS paired, not since when, and prod
 * booked 14 such MON/USDC Takes ($1.64, 2025-11-06..24) that way. This table
 * answers "since when" without a chain read, so a deep replay needs none. Any
 * book missing from it is asked of the chain (readCloberPairedAt).
 */
export const CLOBER_VAULT_ADOPTIONS: ReadonlyArray<CloberLogPos & { pair: string; books: readonly [string, string] }> = [
  // tx 0x9d7465903e76cada5878f61df0706f8d9f32d58a3c792905f5d68d165da95835, 2025-11-22 15:02 UTC
  { pair: 'WETH/USDC', block: 37_278_311n, logIndex: 2, books: ['680091963353999958661303284433884846705699901928885914311', '6215929461771924482215683498685754109371513948112281158916'] },
  // tx 0xb8cb6e2356321e67e49939c2cf71206e4c27b5e1b6a34dfd96bf4091658f9e3a, 2025-11-25 10:52 UTC
  { pair: 'MON/USDC', block: 37_886_929n, logIndex: 8, books: ['5954885684956363054050231031211743946744177791604395877538', '3875727077379471850923186002296331935053867847116966170720'] },
];

/**
 * Classify books from the chain, so whether a Take is vault flow never waits
 * on the subgraph. The fills tail is ONE cursor for every venue: while decode()
 * required a subgraph discovery, a Take on any Clober book froze them all —
 * on 2026-10-31 two Takes on a CHOG/MON book nobody tracks (block 117,814,474)
 * held it for as long as Goldsky (404) and Ormi (429) stayed down.
 *
 * LiquidityVault.bookPair(id) is non-zero exactly for the books the vault
 * opened: open() writes it and nothing clears it. Both reads are pinned
 * FINALITY_MARGIN blocks behind the head, which must have reached `minBlock`
 * (the newest Take asked about). A non-vault verdict therefore covers every
 * Take at or before `atBlock`, for good: the vault can still adopt an
 * already-open book later, and a later Take is asked again. A vault book's key
 * (BookManager.getBookKey) never changes.
 */
export async function readCloberBooks(client: PublicClient, ids: readonly string[], minBlock: bigint): Promise<Map<string, CloberBookVerdict>> {
  const at = (await client.getBlockNumber()) - FINALITY_MARGIN;
  if (at < minBlock) throw new Error(`block ${at} (head - ${FINALITY_MARGIN}) is behind Take block ${minBlock}`);
  const res = await client.multicall({
    allowFailure: false,
    blockNumber: at,
    contracts: ids.flatMap((id) => [
      { address: ADDR.liquidityVault as `0x${string}`, abi: liquidityVaultAbi, functionName: 'bookPair' as const, args: [BigInt(id)] as const },
      { address: ADDR.bookManager as `0x${string}`, abi: bookManagerAbi, functionName: 'getBookKey' as const, args: [BigInt(id)] as const },
    ]),
  }) as readonly unknown[];
  const out = new Map<string, CloberBookVerdict>();
  ids.forEach((id, i) => {
    const pair = res[2 * i] as bigint;
    const key = res[2 * i + 1] as { base: string; unitSize: bigint; quote: string };
    if (pair === 0n) { out.set(id, { vault: false, atBlock: at }); return; }
    // the vault opens both books before it pairs them, so a zero key is a bad read
    if (key.unitSize === 0n) throw new Error(`vault book ${id} has no BookManager key`);
    out.set(id, { vault: true, atBlock: at, book: cloberBookFromOpen({ id, base: key.base, quote: key.quote, unitSize: key.unitSize }, new Set([id])) });
  });
  return out;
}

/**
 * Was each book already the vault's at the end of its `block`? bookPair goes
 * from 0 to non-zero once and is never cleared, so one read bounds a book's
 * adoption: paired at B means every Take after B is vault flow, unpaired at
 * B means none at or before B is. Callers ask about blocks behind the fills
 * tail, whose state is final. A block deeper than the client keeps state for
 * throws, and the range holds: only a book missing from CLOBER_VAULT_ADOPTIONS
 * can need one.
 */
export async function readCloberPairedAt(client: PublicClient, reqs: ReadonlyArray<{ id: string; block: bigint }>): Promise<Map<string, boolean>> {
  const byBlock = new Map<bigint, string[]>();
  for (const r of reqs) byBlock.set(r.block, [...(byBlock.get(r.block) ?? []), r.id]);
  const out = new Map<string, boolean>();
  for (const [block, ids] of byBlock) {
    const res = await client.multicall({
      allowFailure: false,
      blockNumber: block,
      contracts: ids.map((id) => ({ address: ADDR.liquidityVault as `0x${string}`, abi: liquidityVaultAbi, functionName: 'bookPair' as const, args: [BigInt(id)] as const })),
    }) as readonly bigint[];
    ids.forEach((id, i) => out.set(id, res[i] !== 0n));
  }
  return out;
}

function parseSubgraphBook(r: CloberSubgraphBookRow): { id: string; book: CloberBook | null; isVault: boolean } {
  const base = String(r.base.id).toLowerCase();
  const quote = String(r.quote.id).toLowerCase();
  const id = String(BigInt(r.id));
  const isVault = !!r.pool;
  // keep exactly base/stable: one side a tracked base asset, the other a stable
  const bBase = assetForToken(base), bQuote = assetForToken(quote);
  if (!!bBase === !!bQuote) return { id, book: null, isVault };
  const baseSym = symByAddr(base), quoteSym = symByAddr(quote);
  const stableSym = bBase ? quoteSym : baseSym;
  if (!stableSym || !TOKENS[stableSym]?.stable) return { id, book: null, isVault };
  return {
    id,
    isVault,
    book: {
      bookId: BigInt(r.id), base, quote, unitSize: BigInt(r.unitSize),
      baseSym, quoteSym, isVault,
    },
  };
}

/**
 * Did getExpectedOutput consume the whole requested input? A book pays out in
 * whole quote units (`unitSize` raw), so a full fill can leave up to one
 * unit's worth of input unspent: on the MON/USDC vault book (unit = 1e-6 USDC)
 * a $100 sell returns ~1.9e-5 MON (~5e-9 of the input). The old fixed 1e-9
 * relative tolerance was tighter than that, so healthy legs were read as
 * partial and dropped (the venue flapped one-sided/dark). Allow two units of
 * rounding at the leg's own realized rate; a genuine partial on a thin book
 * leaves orders of magnitude more unspent and still fails.
 */
export function cloberLegFilledFull(reqIn: bigint, spentIn: bigint, takenOut: bigint, unitSize: bigint): boolean {
  if (spentIn >= reqIn) return true;
  if (takenOut <= 0n) return false;
  const unitDust = (2n * unitSize * spentIn + takenOut - 1n) / takenOut; // ceil(2 units in input raw)
  // ceil: exactly the old `spent ≥ ⌊req·(1 − 1e-9)⌋` boundary, so no leg it accepted regresses
  const relDust = (reqIn + 999_999_999n) / 1_000_000_000n;
  return reqIn - spentIn <= (unitDust > relDust ? unitDust : relDust);
}

/** Quote Clober for each market × size via BookViewer.getExpectedOutput.
 *  `outage` is the venue-wide verdict for the latch: set when legs were asked
 *  and none survived, `null` when rows came back, `undefined` when no leg
 *  could be priced (cold references say nothing about the vault). */
export async function quoteClober(
  client: PublicClient, markets: CloberMarket[], sizesUsd: readonly number[], pricer: UsdPricer,
  blockNumber: bigint,
): Promise<{ rows: QuoteRow[]; outage: QuoteOutage | null | undefined }> {
  if (!markets.length) return { rows: [], outage: undefined };
  type Leg = { market: string; size: number; side: Side; book: CloberBook; inDec: number; outDec: number; reqBase: bigint; basePx: number };
  const legs: Leg[] = [];
  const unpriced: string[] = []; // cold reference: no legs, so nothing learned about these books
  for (const m of markets) {
    // bps anchor = the pair-terms CEX mid (wrap basis + stable cross applied),
    // NOT the raw USDT price — book quotes are in the pair's stable terms.
    const basePx = pricer.pairMid(m.market);
    if (basePx <= 0) { unpriced.push(m.market); continue; }
    const stable = tokenBySym(m.stable);
    for (const size of sizesUsd) {
      if (m.baseBook) {
        // SELL base: spend base → take quote(stable)
        legs.push({ market: m.market, size, side: 'sell', book: m.baseBook, inDec: m.baseDec, outDec: stable.decimals, reqBase: toUnits(pricer.tokenForUsd(m.baseToken, size), m.baseDec), basePx });
      }
      if (m.stableBook) {
        // BUY base: spend base(stable) → take quote(base asset)
        legs.push({ market: m.market, size, side: 'buy', book: m.stableBook, inDec: stable.decimals, outDec: m.baseDec, reqBase: toUnits(size, stable.decimals), basePx });
      }
    }
  }
  if (!legs.length) return { rows: [], outage: undefined };

  const contracts = legs.map((l) => ({
    address: ADDR.bookViewer as `0x${string}`,
    abi: bookViewerAbi,
    functionName: 'getExpectedOutput' as const,
    args: [{ id: l.book.bookId, limitPrice: CLOBER_MIN_PRICE, baseAmount: l.reqBase, minQuoteAmount: 0n, hookData: '0x' as `0x${string}` }] as const,
  }));
  const res = await client.multicall({ contracts, allowFailure: true, blockNumber });

  const rowByKey = new Map<string, QuoteRow>();
  const fullByKey = new Map<string, { bid: boolean; ask: boolean }>();
  const ts = Date.now();
  // the smallest size's most executable leg — what the outage note reports
  const minUsd = Math.min(...sizesUsd);
  let best: CloberBestLeg | undefined;
  for (let i = 0; i < legs.length; i++) {
    const l = legs[i]; const r = res[i];
    if (r.status !== 'success') continue;
    const [takenQuote, spentBase] = r.result as readonly [bigint, bigint];
    if (takenQuote <= 0n || spentBase <= 0n) continue;
    const takenH = fromUnits(takenQuote, l.outDec);
    const spentH = fromUnits(spentBase, l.inDec);
    // px = stable per base, over the FILLED portion only. limitPrice = MIN, so a
    // thin book sweeps to far ticks and the average price craters — the per-side
    // sanity check below catches that (and partial fills via filledFull, B3).
    const px = l.side === 'sell' ? takenH / spentH : spentH / takenH;
    const bps = (px / l.basePx - 1) * 1e4;
    const legFilledFull = cloberLegFilledFull(l.reqBase, spentBase, takenQuote, l.book.unitSize);
    if (l.size === minUsd) {
      const leg = { market: l.market, side: l.side, bps, filledUsd: l.side === 'sell' ? spentH * l.basePx : spentH, full: legFilledFull };
      if (!best || cloberLegBeats(leg, best)) best = leg;
    }
    const key = `${l.market}|${l.size}`;
    let row = rowByKey.get(key);
    if (!row) {
      row = { venueId: CLOBER_VAULT_VENUE.id, market: l.market, sizeUsd: l.size, bidBps: 0, askBps: 0, bidPx: 0, askPx: 0, spreadBps: 0, filledFull: true, feeBps: 0, ts };
      rowByKey.set(key, row);
      fullByKey.set(key, { bid: false, ask: false });
    }
    const fk = fullByKey.get(key)!;
    if (l.side === 'buy') { row.askBps = bps; row.askPx = px; fk.ask = legFilledFull; }
    else { row.bidBps = bps; row.bidPx = px; fk.bid = legFilledFull; }
  }

  // A side is executable at this size only if it fills the full notional AND
  // prices within ±PER_SIDE_BAND_BPS of mid. Both real → a two-sided row; exactly
  // one real → a one-sided row (thin side zeroed, flagged); neither → dropped.
  const out: QuoteRow[] = [];
  for (const [key, row] of rowByKey) {
    const fk = fullByKey.get(key)!;
    row.spreadBps = row.askBps - row.bidBps;
    const bidReal = row.bidPx > 0 && fk.bid && Math.abs(row.bidBps) <= PER_SIDE_BAND_BPS;
    const askReal = row.askPx > 0 && fk.ask && Math.abs(row.askBps) <= PER_SIDE_BAND_BPS;
    if (bidReal && askReal) {
      row.oneSided = false;
      row.filledFull = fk.bid && fk.ask;
      out.push(row);
    } else if (bidReal !== askReal) {
      row.oneSided = true;
      row.filledFull = bidReal ? fk.bid : fk.ask;
      if (!bidReal) { row.bidPx = 0; row.bidBps = 0; }
      if (!askReal) { row.askPx = 0; row.askBps = 0; }
      row.spreadBps = 0; // not meaningful for a one-sided quote
      out.push(row);
    }
  }
  return { rows: out, outage: out.length ? null : cloberOutage(res, minUsd, best, unpriced) };
}

/** The smallest-size leg closest to executable in a round that produced no row. */
export interface CloberBestLeg { market: string; side: Side; bps: number; filledUsd: number; full: boolean }

/** A full fill beats a partial one; full fills rank by distance from mid,
 *  partials by how much they filled. A dust leg can sit right at mid, and
 *  ranking on bps alone reported it as the nearest side. */
function cloberLegBeats(a: CloberBestLeg, b: CloberBestLeg): boolean {
  if (a.full !== b.full) return a.full;
  return a.full ? Math.abs(a.bps) < Math.abs(b.bps) : a.filledUsd > b.filledUsd;
}

/** Why a round with legs produced no row. Every leg reverting is the
 *  multicall reporter's case, worded the same way. A round where only SOME
 *  calls failed gets its own reason: the failed books were never read, so it
 *  cannot be called a depth outage. Otherwise every book answered and no side
 *  is executable. The vault had pulled its depth (2026-09-30): at $100 the
 *  MON/USDC books swept to −7500 / +58000 bps.
 *
 *  Markets with a cold reference are named, not counted against the verdict.
 *  They have no legs, so they cannot quote this frame whatever their books
 *  hold. Withholding the verdict for them would leave the venue unexplained
 *  for as long as any one reference stays cold.
 *
 *  `reason` stays fixed while the vault stays in that state, so a drifting
 *  price or failure count in `msg` never re-raises it. */
export function cloberOutage(
  res: readonly MulticallOutcome[], minUsd: number, best: CloberBestLeg | undefined, unpriced: readonly string[] = [],
): QuoteOutage {
  const name = CLOBER_VAULT_VENUE.name;
  const cold = unpriced.length ? `; not priced, reference cold: ${unpriced.join(', ')}` : '';
  const all = quoteOutageReason(res);
  if (all) return { reason: all, msg: `${name} quotes unavailable — all ${res.length} legs failed with "${all}" (venue disabled, or the ABI drifted from the contract)${cold}` };
  const band = `fills $${minUsd} within ±${PER_SIDE_BAND_BPS} bps of mid`;
  const bps = (b: number) => `${b >= 0 ? '+' : '−'}${Math.round(Math.abs(b))} bps`;
  const detail = (!best ? `every answered $${minUsd} leg returned nothing`
    : `nearest: ${best.market} ${best.side} at ${bps(best.bps)}${best.full ? '' : `, ~$${best.filledUsd.toFixed(2)} of $${minUsd} filled`}`) + cold;
  const failures = res.filter((r) => r.status === 'failure');
  if (failures.length) {
    const why = quoteOutageReason(failures)!; // every entry failed, so never null
    return {
      reason: `some book calls failed with "${why}"`,
      msg: `${name} quotes unavailable — ${failures.length} of ${res.length} book calls failed with "${why}", and no answered side ${band} (${detail}): read the failed books before blaming the vault`,
    };
  }
  const reason = `no vault book side ${band}`;
  return { reason, msg: `${name} quotes unavailable — ${reason} (${detail}): the vault's books are empty or priced away from mid, not an adapter fault` };
}

/** routed-flow attribution for a Take (its tx also emitted a RouterGateway.Swap). */
export interface RouterInfo { to: string; category: FillCategory; router?: string; }

/**
 * Clober V2 tick → realized price, stable-per-base. price(tick) = 1.0001^tick =
 * quote-raw per base-raw; human stable-per-base = 1.0001^(±tick) × 10^(baseDec −
 * stableDec) (+ when the base asset is the book's base, − when it's the quote).
 * Generic over base decimals — WBTC (8d) needs the real baseDec, not a fixed 18.
 */
export function cloberTickToPrice(tick: number, baseIsBookBase: boolean, stableDec: number, baseDec: number): number {
  return Math.pow(1.0001, baseIsBookBase ? tick : -tick) * Math.pow(10, baseDec - stableDec);
}

/**
 * The REGISTERED pair a book trades, or null: exactly one side a tracked base
 * asset, the other a real stable, and the (base, stable) combo in @shared PAIRS
 * (audit C1 + review "unregistered markets"). This is THE gate for what Clober
 * volume counts — shared by live decode AND the subgraph backfill seed, so a
 * book that live decode would drop can never leak into closed-day volume.
 */
function registeredBookPair(book: CloberBook): { pair: Pair; baseIsBookBase: boolean; baseDec: number; stableSym: string; stableDec: number } | null {
  const baseSideAsset = assetForToken(book.base);
  const quoteSideAsset = assetForToken(book.quote);
  if (!!baseSideAsset === !!quoteSideAsset) return null;
  const baseIsBookBase = !!baseSideAsset;
  const stableSym = baseIsBookBase ? book.quoteSym : book.baseSym;
  if (!stableSym || !TOKENS[stableSym]?.stable) return null;
  const hit = cloberPairForToken(baseIsBookBase ? book.base : book.quote, stableSym);
  const baseTok = hit && TOKENS[hit.tokenKey];
  if (!hit || !baseTok) return null;
  return { pair: hit.pair, baseIsBookBase, baseDec: baseTok.decimals, stableSym, stableDec: TOKENS[stableSym].decimals };
}

/**
 * Decode a Clober Take into a Fill (docs/legacy/architecture.md: fill stream). The quote leg is exact
 * (unit × unitSize); the realized price + base leg come from the resting tick, so
 * the fill carries a true execution price and real markouts (audit B1-real).
 */
export function decodeCloberTake(
  log: { args: any; transactionHash: string; blockNumber: bigint; logIndex: number },
  books: Map<string, CloberBook>, tsMs: number, router?: RouterInfo,
): Fill | null {
  const a = log.args; if (!a) return null;
  const bookId = String(a.bookId);
  const book = books.get(bookId);
  if (!book) return null;

  // registered base/stable books only (shared gate — see registeredBookPair).
  const reg = registeredBookPair(book);
  if (!reg) return null;
  const { pair, baseIsBookBase, baseDec, stableDec } = reg;

  // quote leg is exact (unit × unitSize); quote token = stable iff the base asset
  // is the book's base, else it's the base asset (so use baseDec for that side).
  const quoteDec = baseIsBookBase ? stableDec : baseDec;
  const quoteHuman = fromUnits(BigInt(a.unit) * book.unitSize, quoteDec);
  if (quoteHuman <= 0) return null;

  const execPx = cloberTickToPrice(Number(a.tick), baseIsBookBase, stableDec, baseDec);
  if (!Number.isFinite(execPx) || execPx <= 0) return null;

  // USD = the stable leg: exact when the base asset is base (quote IS the stable);
  // else derive the stable value from the realized price. No CEX mid needed.
  const usd = baseIsBookBase ? quoteHuman : quoteHuman * execPx;
  const baseAmount = usd / execPx; // base-asset amount
  if (usd <= 0) return null;

  // A Clober book is one-directional: a Take consumes resting orders, so side
  // follows the book's orientation.
  const side: Side = baseIsBookBase ? 'sell' : 'buy';

  return {
    // deterministic id (txHash:logIndex) so re-tail/gap-fill/restart dedupes.
    id: `clb-${log.transactionHash.toLowerCase()}-${log.logIndex}`,
    venueId: CLOBER_VAULT_VENUE.id,
    // routed → the gateway's evidence (with the external router's brand when
    // known); else UNKNOWN — "no gateway event" is NOT proof of a direct hit
    // (searcher contracts reach the books without the gateway). The core
    // attributor upgrades UNKNOWN to DIRECT via tx.to == controller/bookManager.
    market: pair.symbol, side, category: router?.category ?? 'UNKNOWN',
    ...(router?.router ? { router: router.router } : {}),
    usd, baseAmount, execPx,
    txHash: log.transactionHash, to: router?.to ?? shortHex(a.user ?? ZERO),
    pool: `book ${bookId.slice(0, 8)}`,
    blockNumber: Number(log.blockNumber), ts: tsMs,
    markoutsBps: [null, null, null, null, null],
  };
}

/** Map txHash → routed-flow attribution from RouterGateway.Swap logs (audit I3). */
export function buildRouterMap(logs: Array<{ args: any; transactionHash: string }>): Map<string, RouterInfo> {
  const m = new Map<string, RouterInfo>();
  for (const l of logs) {
    const a = l.args; if (!a) continue;
    const ext = String(a.router ?? ZERO).toLowerCase();
    const brand = KNOWN_ROUTERS.get(ext);
    m.set(l.transactionHash.toLowerCase(), { to: shortHex(String(a.router ?? ZERO)), category: 'ROUTER', ...(brand ? { router: brand } : {}) });
  }
  return m;
}

const ev = (abi: readonly unknown[], name: string) => abi.find((x: any) => x.type === 'event' && x.name === name);

/**
 * Clober oracle-vault adapter — a MIXED-source venue: the subgraph discovers
 * which books to quote at boot; the chain serves quotes, fills, and which
 * books a Take counts on. Vault (propAMM) books only; non-vault Clober flow is
 * ignored (this venue IS the vault).
 */
export function createCloberVaultAdapter(): VenueAdapter {
  let books = new Map<string, CloberBook>();   // vault-only book cache
  let vault = new Set<string>();
  let ignoredVaultBooks = new Set<string>();   // vault books known to be outside base/stable scope
  /** books the chain says are not the vault's, through the block of that read.
   *  Kept when the vault later adopts the book (open() can take an already-open
   *  one, and both its pairs so far were): a Take at or before it predates the
   *  adoption, so it is never vault flow, however often it is replayed. */
  const notVaultThrough = new Map<string, bigint>();
  /** each book's first Vault.Open: CLOBER_VAULT_ADOPTIONS, or one the chain proved first */
  const adoptedAt = new Map<string, CloberLogPos>();
  /** vault books whose first Open is not known: a block the chain says each was already paired at */
  const pairedBy = new Map<string, bigint>();
  for (const a of CLOBER_VAULT_ADOPTIONS) for (const id of a.books) { adoptedAt.set(id, a); vault.add(id); }
  let markets: CloberMarket[] = [];
  const reportOutage = createQuoteOutageLatch(CLOBER_VAULT_VENUE.name);

  /** Is a Take at `pos` on `id` vault flow? undefined: the chain must say. A
   *  book being the vault's is not enough, since it may have been adopted
   *  after the Take. */
  const vaultFlowAt = (id: string, pos: CloberLogPos): boolean | undefined => {
    const open = adoptedAt.get(id);
    if (open) return !isBefore(pos, open);
    if ((notVaultThrough.get(id) ?? -1n) >= pos.block) return false;
    const by = pairedBy.get(id);
    return by !== undefined && pos.block > by ? true : undefined;
  };
  const lower = (m: Map<string, bigint>, id: string, b: bigint) => { const c = m.get(id); if (c === undefined || b < c) m.set(id, b); };
  const raise = (m: Map<string, bigint>, id: string, b: bigint) => { const c = m.get(id); if (c === undefined || b > c) m.set(id, b); };

  const mergeVaultBooks = (vaultOpens: any[], bmOpens: any[]): void => {
    for (const l of vaultOpens) {
      const a = l.args; if (!a) continue;
      if (a.bookIdA !== undefined) vault.add(String(a.bookIdA));
      if (a.bookIdB !== undefined) vault.add(String(a.bookIdB));
    }
    let changed = false;
    for (const l of bmOpens) {
      const a = l.args; if (!a) continue;
      const id = String(a.id);
      if (!vault.has(id) || books.has(id)) continue;   // vault-only + not already cached
      const b = cloberBookFromOpen(a, vault);           // null if not base/stable
      if (b) { books.set(id, b); ignoredVaultBooks.delete(id); changed = true; }
      else ignoredVaultBooks.add(id);
    }
    if (changed) markets = assembleCloberMarkets(books);
  };

  return {
    venues: () => [CLOBER_VAULT_VENUE],
    quoteMarkets: () => [...new Set(markets.map((m) => m.market))],
    // Full venue-lifetime volume + swap counts by replaying Take on-chain from
    // the vault books' first trading day — the same pattern as every other
    // venue. This REPLACED the old subgraph volume seed, which (a) started at
    // the dashboard's launch date (2026-05-13) and silently hid the venue's
    // $230M pre-May history, and (b) carried no swap counts. The subgraph is
    // still used to discover the vault books to quote; fills never wait on it.
    backfillFromUtc: '2025-10-28',
    // History revisions (HistoryRevision — applied once per database on deploy):
    //   replay-0921-midnight  2026-09-18..19 from fills. The 2026-09-21 replay
    //                         (BACKFILL_RESET=clober-vault:2026-09-17) ran on the
    //                         build that stamped each chunk with ONE block time,
    //                         so the chunk straddling 09-18→19 booked 00:00:08–
    //                         00:01:08's 12 Takes ($1,268.38) on 09-18. The fills
    //                         are right (a chain replay of both days matches them
    //                         to the cent); only the day buckets are wrong.
    historyRevisions: [{ id: 'replay-0921-midnight', source: 'fills', from: '2026-09-18', until: '2026-09-20' }],
    async discover(ctx: AdapterContext) {
      let disc: { books: Map<string, CloberBook>; markets: CloberMarket[]; vault: Set<string> };
      try {
        const urls = cloberSubgraphUrls(ctx.config.subgraphUrl);
        const res = await withCloberSubgraph(urls, discoverCloberViaSubgraph);
        disc = res.value;
        const via = res.url === urls[0] ? '' : ` via fallback ${cloberEndpointLabel(res.url) ?? 'endpoint'}`;
        ctx.note('venue.discovery', `Clober: subgraph discovery (${disc.vault.size} vault book(s))${via}`);
      } catch (e) {
        // fills are unaffected (decode asks the chain); only boot quoting
        // waits for a book to be seen in an Open or a Take
        ctx.note('venue.discovery.degraded', `Clober: subgraph discovery failed (${(e as Error).message}); trying recent Open logs`);
        try { disc = await discoverClober(ctx.client, ctx.getLogs, 2000); } catch { disc = { books: new Map(), markets: [], vault: new Set() }; }
      }
      // MERGE (don't replace): a periodic re-discovery can only ADD/refresh vault
      // books, never wipe the cache on a transient subgraph/RPC failure (review #2).
      for (const id of disc.vault) vault.add(id);
      for (const [id, b] of disc.books) if (b.isVault) { books.set(id, b); ignoredVaultBooks.delete(id); }
      markets = assembleCloberMarkets(books);
    },
    async quote(ctx, sizesUsd, blockNumber, requestedMarkets) {
      const selected = requestedMarkets ? markets.filter((m) => requestedMarkets.has(m.market)) : markets;
      const { rows, outage } = await quoteClober(ctx.client, selected, sizesUsd, ctx.pricer, blockNumber);
      // a requested subset going quiet says nothing about the whole vault
      reportOutage(ctx, requestedMarkets ? undefined : outage);
      return rows;
    },
    // QUOTE_UPDATE_BURN: the vault's quotes live on the books, and every
    // repricing is one keeper tx through the operator contract that emits
    // SimpleOracleStrategy.UpdatePosition. One event per (key, update); the
    // tracker dedupes to unique txs, so a multi-pair update is counted once.
    // PROVENANCE (deep-reviewed 2026-07-10): strategy + operator + vault are
    // the official Monad deployments in clober-dex/clober-liquidity-vault's
    // README; updatePosition is onlyOperator in source and the event topic0
    // is keccak-matched. COMPLETENESS: operator↔UpdatePosition txs are 1:1
    // on-chain (no non-emitting keeper path), and the strategy's
    // referenceOracle (their README ChainlinkOracle) is a read-through feed —
    // zero dedicated txs/logs, so no Clober-funded update gas exists outside
    // this destination. Blind spot: reverted keeper txs (no logs) undercount.
    gasSources() {
      return [{ mode: 'logs' as const, address: ADDR.simpleOracleStrategy as `0x${string}`, events: [ev(simpleOracleStrategyAbi, 'UpdatePosition')] }];
    },
    logSources() {
      return [
        { key: 'take', address: ADDR.bookManager as `0x${string}`, events: [ev(bookManagerAbi, 'Take')], kind: 'fills' as const },
        // Opens are decoding STATE — they name a new vault book (and its key) before
        // its first Take, so an Opens fetch failure HOLDS the cursor (review #2).
        { key: 'bmOpen', address: ADDR.bookManager as `0x${string}`, events: [ev(bookManagerAbi, 'Open')], kind: 'state' as const },
        { key: 'vaultOpen', address: ADDR.liquidityVault as `0x${string}`, events: [ev(liquidityVaultAbi, 'Open')], kind: 'state' as const },
        // router tags are attribution only — when unavailable, Takes decode as UNKNOWN.
        { key: 'router', address: ADDR.routerGateway as `0x${string}`, events: [ev(routerGatewayAbi, 'Swap')], kind: 'attribution' as const },
      ];
    },

    // taker entries owned by Clober: a tx entering at the controller or the
    // book manager is a direct trade (the gateway path is evidenced above).
    entryPoints: () => [{ address: ADDR.controller }, { address: ADDR.bookManager }],
    async decode(ctx: AdapterContext, logs: LogBundle, tsOf, failed: Set<string>) {
      mergeVaultBooks(logs.vaultOpen ?? [], logs.bmOpen ?? []);
      const takes = logs.take ?? [];
      const bookOf = (l: any): string | undefined => (l.args?.bookId === undefined ? undefined : String(l.args.bookId));
      const posOf = (l: any): CloberLogPos => ({ block: BigInt(l.blockNumber), logIndex: Number(l.logIndex) });
      // A Take counts only if the vault had its book by then, on the word of
      // CLOBER_VAULT_ADOPTIONS or the chain; any Take neither settles yet is
      // read about before anything decodes. A failed read throws, and the
      // range is retried (fail-closed).
      //
      // First, whether the vault pairs a book at all, and its key: one read at
      // the head for each book the adapter has not seen.
      const unseen = new Set<string>();
      let newest = 0n;
      for (const l of takes) {
        const id = bookOf(l);
        if (id === undefined || books.has(id) || ignoredVaultBooks.has(id) || vaultFlowAt(id, posOf(l)) === false) continue;
        unseen.add(id);
        if (BigInt(l.blockNumber) > newest) newest = BigInt(l.blockNumber);
      }
      if (unseen.size) {
        const verdicts = await readCloberBooks(ctx.client, [...unseen], newest);
        // Check every verdict before caching any. A throw part-way would leave
        // a book cached with `markets` never rebuilt, and the retry skips it.
        for (const [id, v] of verdicts) {
          // a Vault.Open already named it: that read is behind the log, not an answer
          if (!v.vault && vault.has(id)) throw new Error(`vault book ${id} has no LiquidityVault.bookPair at block ${v.atBlock}`);
        }
        let changed = false;
        for (const [id, v] of verdicts) {
          if (!v.vault) { notVaultThrough.set(id, v.atBlock); continue; }
          vault.add(id);
          if (!adoptedAt.has(id)) lower(pairedBy, id, v.atBlock);
          if (v.book) { books.set(id, v.book); ignoredVaultBooks.delete(id); changed = true; }
          else ignoredVaultBooks.add(id);
        }
        if (changed) markets = assembleCloberMarkets(books);
      }
      // Then, for a vault book whose first Open is not known, whether it was
      // already paired just before this range's oldest Take on it. If not,
      // its first Open is the earliest one in this range, or a later one.
      const oldest = new Map<string, bigint>(), latest = new Map<string, bigint>();
      for (const l of takes) {
        const id = bookOf(l), b = BigInt(l.blockNumber);
        if (id === undefined || !books.has(id) || vaultFlowAt(id, posOf(l)) !== undefined) continue;
        lower(oldest, id, b);
        raise(latest, id, b);
      }
      if (oldest.size) {
        const paired = await readCloberPairedAt(ctx.client, [...oldest].map(([id, b]) => ({ id, block: b - 1n })));
        // The Opens over an unpaired book's Takes: this range's own when the
        // core fetched them (the tail, re-reads, revisions), else read here.
        // The volume replay fetches fill sources only (seedSources), and an
        // Open it did not fetch is not an Open that did not happen.
        let opens: readonly any[] | undefined = logs.vaultOpen;
        const unpaired = [...oldest].filter(([id]) => !paired.get(id));
        if (!opens && unpaired.length) {
          let lo = unpaired[0][1], hi = lo;
          for (const [id, b] of unpaired) { if (b < lo) lo = b; if (latest.get(id)! > hi) hi = latest.get(id)!; }
          opens = await ctx.getLogs({ address: ADDR.liquidityVault as `0x${string}`, fromBlock: lo, toBlock: hi, events: [ev(liquidityVaultAbi, 'Open')] });
        }
        const firstOpen = new Map<string, CloberLogPos>();
        for (const l of opens ?? []) {
          for (const id of [l.args?.bookIdA, l.args?.bookIdB].filter((x) => x !== undefined).map(String)) {
            if (!firstOpen.has(id) || isBefore(posOf(l), firstOpen.get(id)!)) firstOpen.set(id, posOf(l));
          }
        }
        for (const [id, b] of oldest) {
          const open = firstOpen.get(id);
          if (!paired.get(id) && open && open.block < b) throw new Error(`book ${id} has a Vault.Open at block ${open.block} but no LiquidityVault.bookPair at block ${b - 1n}`);
        }
        for (const [id, b] of oldest) {
          const open = firstOpen.get(id);
          if (paired.get(id)) lower(pairedBy, id, b - 1n);
          else if (open) { adoptedAt.set(id, open); pairedBy.delete(id); }
          else raise(notVaultThrough, id, latest.get(id)!);
        }
      }
      const routerMap = buildRouterMap(logs.router ?? []);
      const out: Fill[] = [];
      for (const l of takes) {
        const bookId = bookOf(l);
        if (bookId !== undefined && !ignoredVaultBooks.has(bookId)) {
          const flow = vaultFlowAt(bookId, posOf(l));
          if (flow === undefined || (flow && !books.has(bookId))) throw new Error(`unclassified Clober book ${bookId}`);
          if (!flow) continue;
        }
        const f = decodeCloberTake(l, books, tsOf(l.blockNumber), routerMap.get(String(l.transactionHash).toLowerCase()));
        if (f) out.push(f);
      }
      return out;
    },
  };
}
