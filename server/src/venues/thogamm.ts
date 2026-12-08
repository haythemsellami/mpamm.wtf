import { parseAbi } from 'viem';
import type { Fill, QuoteRow, Side, TokenInfo, VenueMeta } from '@shared';
import { PAIRS, TOKENS } from '@shared';
import { fromUnits, shortHex, toUnits } from '../util.js';
import type { AdapterContext, LogBundle, VenueAdapter } from './adapter.js';
import { tokenKeysForPair } from './pair-tokens.js';
import { createQuoteOutageReporter, revertReason } from './quote-health.js';

/**
 * ThogAMM is one inventory-funded ERC-7815 pool behind the TAKERBOT proxy.
 * makerQuoteExactInput is the contract's read-only baseline: spread, inventory,
 * age and conservative capacity are included, execution-context friction is
 * not. Actual swaps also depend on effective gas price, basefee, FastLane
 * warmth and same-block treatment. Do not describe the view as a guaranteed
 * executable output or add a guessed fee to approximate that mechanism.
 * https://github.com/thogard785/thog-amm-integration-guide
 *
 * ONE PROXY, TWO BUSINESSES, AND ONLY ONE OF THEM IS THIS VENUE.
 * Only MakerSwapExecuted measures this pool's settled volume. The same proxy
 * runs TAKERBOT's own taker side, which emits TakerTradeExecuted (topic0
 * 0xb322b204…) when its operator trades at OTHER venues: tokenIn/amountIn is
 * what the bot pays into someone else's book. That volume belongs to the
 * venue that filled it, and counting it here books another venue's flow as
 * ThogAMM's. Over the venue's lifetime to 2026-08-21 it was 6,702
 * TakerTradeExecuted against 6 MakerSwapExecuted; PR #82 mistook that gap for
 * ABI drift and had to be reverted. Low maker volume is a finding, not a
 * decode bug. It is also no reason to ignore later ABI/registry changes or
 * current maker activity: check those against the chain.
 */
export const THOGAMM_ADDRESS = '0x80c74517BCC2D67fFE02D3ED886796272F647210' as const;

/** Blocks a "maker: balance" leg sits out before it is probed again (~10 s). */
export const DRAINED_REPROBE_BLOCKS = 25n;

/** The xStock bases ThogAMM listed on 2026-10-27: the scope of its
 *  'xstocks-usd-references' history revision, frozen (see historyRevisions). */
const THOG_XSTOCKS_2026_10: readonly string[] = ['SPYx', 'QQQx', 'EWYx', 'NVDAx', 'TSLAx'];

const THOGAMM_VENUE: VenueMeta = {
  id: 'thogamm',
  name: 'ThogAMM',
  color: { light: '#6D28D9', dark: '#A78BFA' },
  kind: 'amm',
  role: 'venue',
  sinceUtc: '2026-07-26',
  quoteNote: 'ThogAMM shows the contract’s read-only quote. Actual swaps may receive less after gas-price and FastLane execution charges; same-block treatment also affects those charges.',
};

const thogammAbi = parseAbi([
  'function getPoolIds() view returns (bytes32[])',
  // ERC-7815 declares this nonpayable, but discovery invokes it through
  // eth_call. State mutability is not part of the selector.
  'function getTokens(bytes32 poolId) view returns (address[])',
  'function makerQuoteExactInput(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256 amountOut, uint256 lastPostedBlock)',
  'event MakerSwapExecuted(address indexed tokenIn, address indexed tokenOut, address indexed sender, address recipient, uint256 amountIn, uint256 amountOut, uint256 quoteAgeBlocks, uint256 inventoryPenaltyUsdWad)',
  'event MakerPricesPushed(uint16 seq, uint32 indexed postedBlock, uint16 sideEnableBits)',
  'event MakerRiskParamsPushed(uint8 indexed fields)',
  'event Upgraded(address indexed implementation)',
  'event MakerPageUpdated(uint8 indexed lane, bytes payload, uint256 control)',
  'struct TokenMetadata { address token; uint8 decimals; uint8 category; uint32 price; uint32 priceTail; uint32 tokenBidSpread; uint32 tokenAskSpread; uint32 volumeRate; uint32 categorySpread; uint32 inventory; uint32 sides; uint32 postedBlock; uint32 sequence; uint32 pairStart; uint32 inventoryCap; }',
  'struct CategoryMetadata { uint8 anchorTokenIndex; uint32 price; uint32 priceTail; uint32 inventory; uint32 spread; uint32 postedBlock; uint32 inventoryCap; }',
  'event MakerTokenAdded(uint8 indexed tokenIndex, address indexed token, TokenMetadata metadata, CategoryMetadata categoryMetadata, uint256 balance)',
  'event MakerTokenRetired(uint8 indexed retiredIndex, address indexed token, uint8 movedFrom, uint32 generation)',
]);
const erc20Abi = parseAbi(['function decimals() view returns (uint8)']);
const event = (name: string) => thogammAbi.find((x: any) => x.type === 'event' && x.name === name)!;

export interface ThogammMarket {
  market: string;
  baseKey: string;
  quoteKey: string;
  base: TokenInfo;
  quote: TokenInfo;
}

/** Follow a pool-id rotation, but fail closed if the proxy is not single-pool. */
export function selectThogammPoolId(poolIds: readonly `0x${string}`[]): `0x${string}` {
  if (poolIds.length !== 1) {
    throw new Error(`ThogAMM expected exactly one pool id, got ${poolIds.length}: ${poolIds.join(', ') || 'none'}`);
  }
  return poolIds[0];
}

/** Resolve every registered pair whose exact two ERC-20s are in the live pool. */
export function thogammMarketsForTokens(addresses: readonly string[]): ThogammMarket[] {
  const available = new Set(addresses.map((address) => address.toLowerCase()));
  const out: ThogammMarket[] = [];
  const seen = new Set<string>();
  for (const pair of PAIRS) {
    const keys = tokenKeysForPair(pair);
    if (!keys) continue;
    const [baseKey, quoteKey] = keys;
    const base = TOKENS[baseKey], quote = TOKENS[quoteKey];
    if (!base || !quote || base.address.toLowerCase() === quote.address.toLowerCase()) continue;
    if (!available.has(base.address.toLowerCase()) || !available.has(quote.address.toLowerCase())) continue;
    const unordered = [base.address.toLowerCase(), quote.address.toLowerCase()].sort().join(':');
    if (seen.has(unordered)) continue;
    seen.add(unordered);
    out.push({ market: pair.symbol, baseKey, quoteKey, base, quote });
  }
  return out;
}

function directionKey(tokenIn: string, tokenOut: string): string {
  return `${tokenIn.toLowerCase()}:${tokenOut.toLowerCase()}`;
}

export function indexThogammMarkets(markets: readonly ThogammMarket[]): Map<string, ThogammMarket> {
  const out = new Map<string, ThogammMarket>();
  for (const market of markets) {
    for (const [tokenIn, tokenOut] of [
      [market.base.address, market.quote.address],
      [market.quote.address, market.base.address],
    ] as const) {
      const key = directionKey(tokenIn, tokenOut);
      const prior = out.get(key);
      if (prior && prior.market !== market.market) {
        throw new Error(`ThogAMM token pair maps to both ${prior.market} and ${market.market}`);
      }
      out.set(key, market);
    }
  }
  return out;
}

/**
 * Decode one real inventory transition. Malformed/irrelevant logs are skipped
 * locally; a fill with no USD leg at all throws so the core holds the cursor
 * rather than persisting a zero-notional fill. `usdForToken` values settled
 * fills, so a closed Kraken market (an xStock/xStock fill's only legs) still
 * has its last good price; it throws only if Kraken never answered.
 */
export function decodeThogammSwap(
  log: any,
  marketsByDirection: ReadonlyMap<string, ThogammMarket>,
  ts: number,
  usdForToken: (tokenKey: string, amount: number) => number,
): Fill | null {
  const args = log?.args;
  const txHash = String(log?.transactionHash ?? '');
  const logIndex = Number(log?.logIndex);
  if (String(log?.address ?? '').toLowerCase() !== THOGAMM_ADDRESS.toLowerCase()
    || String(log?.eventName ?? '') !== 'MakerSwapExecuted'
    || !args || !/^0x[0-9a-fA-F]{64}$/.test(txHash)
    || !Number.isSafeInteger(logIndex) || logIndex < 0
    || log?.blockNumber === undefined) return null;

  let amountIn: bigint, amountOut: bigint, blockNumber: bigint;
  try {
    amountIn = BigInt(args.amountIn);
    amountOut = BigInt(args.amountOut);
    blockNumber = BigInt(log.blockNumber);
  } catch {
    return null;
  }
  if (amountIn <= 0n || amountOut <= 0n || blockNumber <= 0n
    || blockNumber > BigInt(Number.MAX_SAFE_INTEGER)) return null;

  const tokenIn = String(args.tokenIn ?? '').toLowerCase();
  const tokenOut = String(args.tokenOut ?? '').toLowerCase();
  const market = marketsByDirection.get(directionKey(tokenIn, tokenOut));
  if (!market) return null;

  const inputIsBase = tokenIn === market.base.address.toLowerCase();
  const baseRaw = inputIsBase ? amountIn : amountOut;
  const quoteRaw = inputIsBase ? amountOut : amountIn;
  const baseAmount = fromUnits(baseRaw, market.base.decimals);
  const quoteAmount = fromUnits(quoteRaw, market.quote.decimals);
  if (baseAmount <= 0 || quoteAmount <= 0) return null;

  let usd = usdForToken(market.quoteKey, quoteAmount);
  if (usd <= 0) usd = usdForToken(market.baseKey, baseAmount);
  if (usd <= 0) throw new Error(`ThogAMM ${market.market}: no USD price for either fill leg`);

  const side: Side = inputIsBase ? 'sell' : 'buy';
  return {
    id: `thogamm-${txHash.toLowerCase()}-${logIndex}`,
    venueId: THOGAMM_VENUE.id,
    market: market.market,
    side,
    category: 'UNKNOWN',
    usd,
    baseAmount,
    execPx: quoteAmount / baseAmount,
    txHash,
    to: shortHex(String(args.recipient ?? '0x')),
    pool: `thogamm ${THOGAMM_ADDRESS.slice(0, 10)}`,
    blockNumber: Number(blockNumber),
    ts,
    markoutsBps: [null, null, null, null, null],
  };
}

interface QuoteLeg {
  market: ThogammMarket;
  sizeUsd: number;
  side: Side;
  amountIn: bigint;
  mid: number;
}

interface PartialQuote {
  market: ThogammMarket;
  sizeUsd: number;
  mid: number;
  bidPx?: number;
  askPx?: number;
}

export function createThogammAdapter(): VenueAdapter {
  const byMarket = new Map<string, ThogammMarket>();
  let byDirection = new Map<string, ThogammMarket>();
  let discovered = false;
  let activeMarkets = new Set<string>();
  // `makerQuoteExactInput` REVERTS rather than returning zero when the maker is
  // off: the keeper posts `sideEnableBits = 0` and every leg reverts
  // "maker: paused" (observed 2026-08-04 07:16:39 UTC, block 92,998,939).
  const reportOutage = createQuoteOutageReporter(THOGAMM_VENUE.name);
  // Legs the maker answered "maker: balance" (no inventory of the output
  // token: every buy of an xStock while the pool holds none) sit out until the
  // block stored here, then are probed again. 75 markets x sizes x 2 sides is
  // ~600 eth_calls a block, and these would revert on every one. Only the
  // contract's own answer drops a leg, and a re-probe every
  // DRAINED_REPROBE_BLOCKS (~10 s) brings it back once inventory arrives.
  const drainedUntil = new Map<string, bigint>();
  const legKey = (market: string, sizeUsd: number, side: Side) => `${market}:${sizeUsd}:${side}`;

  const refresh = async (ctx: AdapterContext) => {
    const blockNumber = await ctx.client.getBlockNumber();
    const poolIds = await ctx.client.readContract({
      address: THOGAMM_ADDRESS,
      abi: thogammAbi,
      functionName: 'getPoolIds',
      blockNumber,
    }) as readonly `0x${string}`[];
    const poolId = selectThogammPoolId(poolIds);

    const addresses = await ctx.client.readContract({
      address: THOGAMM_ADDRESS,
      abi: thogammAbi,
      functionName: 'getTokens',
      args: [poolId],
      blockNumber,
    }) as readonly `0x${string}`[];
    const normalized = addresses.map((address) => address.toLowerCase());
    if (normalized.length < 2 || new Set(normalized).size !== normalized.length) {
      throw new Error(`ThogAMM returned an invalid ${normalized.length}-token registry`);
    }

    const knownByAddress = new Map(
      Object.entries(TOKENS).map(([key, token]) => [token.address.toLowerCase(), { key, token }] as const),
    );
    const decimals = await ctx.client.multicall({
      contracts: addresses.map((address) => ({ address, abi: erc20Abi, functionName: 'decimals' as const })),
      allowFailure: true,
      blockNumber,
    });
    for (let i = 0; i < addresses.length; i++) {
      const known = knownByAddress.get(normalized[i]);
      if (!known) {
        ctx.note('venue.market.unlisted', `ThogAMM: token ${shortHex(addresses[i])} is not in @shared TOKENS; its pairs remain unlisted`);
        continue;
      }
      const result = decimals[i];
      if (result.status !== 'success' || Number(result.result) !== known.token.decimals) {
        throw new Error(`ThogAMM ${known.key} decimals mismatch`);
      }
    }

    const found = thogammMarketsForTokens(addresses);
    if (!found.length) throw new Error('ThogAMM discovered no registered markets');
    // Discovery refreshes every ten minutes. Merge so a transient proxy/read
    // issue or later registry change can never shrink the historical decode set.
    for (const market of found) byMarket.set(market.market, market);
    activeMarkets = new Set(found.map((m) => m.market));
    byDirection = indexThogammMarkets([...byMarket.values()]);
    discovered = true;
    ctx.note('venue.discovery', `ThogAMM: ${found.length} registered market(s) across ${addresses.length} on-chain token(s) at block ${blockNumber}`);
  };

  return {
    venues: () => [THOGAMM_VENUE],
    quoteMarkets: () => [...activeMarkets],
    backfillFromUtc: '2026-07-26',
    // Each `from` is the market's first possible fill, so the revision adds
    // its whole history. xStocks: MakerTokenAdded for SPYx at block
    // 116,945,831 (2026-10-27). XAUt/BTC: the first XAUt0<->WBTC
    // MakerSwapExecuted is block 101,922,564 (2026-09-04, tx 0x8912123b…);
    // 15 swaps since, none before.
    // The xStock list is PINNED to the five ThogAMM listed that day, not every
    // Kraken-priced pair: an applied revision's marker is its text, so a pair
    // another venue adds later (wANTx/USDC, Metric) would edit this entry and
    // re-run it on the next deploy.
    historyRevisions: [
      { id: 'xstocks-usd-references', source: 'markets', from: '2026-10-26', markets: PAIRS.filter((p) => THOG_XSTOCKS_2026_10.includes(p.base)).map((p) => p.symbol) },
      { id: 'xaut-wbtc-quote-basis', source: 'markets', from: '2026-09-04', markets: ['XAUt/BTC'] },
      { id: 'november-xstocks', source: 'markets', from: '2026-11-17', markets: PAIRS.filter((p) => ['SMHx', 'SPCXx', 'MUx', 'SKHYx'].includes(p.base)).map((p) => p.symbol) },
      { id: 'anthropic-xstock', source: 'markets', from: '2026-11-27', markets: PAIRS.filter((p) => p.base === 'ANTX').map((p) => p.symbol) },
      // The stable/stable crosses, listed when the registry gained them. The
      // first MakerSwapExecuted between two of USDC/USDT0/AUSD is block
      // 109,280,211 (2026-09-30); a lifetime topic scan found 1,999 of them to
      // 2026-12-08, about $2.40M (AUSD/USDC 1,779, AUSD/USDT0 123, USDC/USDT0 97).
      { id: 'stable-crosses', source: 'markets', from: '2026-09-30', markets: ['USDC/USDT0', 'USDC/AUSD', 'USDT0/AUSD'] },
    ],

    discover: refresh,

    async quote(ctx: AdapterContext, sizesUsd: readonly number[], blockNumber: bigint, markets?: ReadonlySet<string>): Promise<QuoteRow[]> {
      if (!discovered || !byMarket.size) return [];
      const calls: Array<{ address: typeof THOGAMM_ADDRESS; abi: typeof thogammAbi; functionName: 'makerQuoteExactInput'; args: readonly [`0x${string}`, `0x${string}`, bigint] }> = [];
      const legs: QuoteLeg[] = [];

      for (const market of byMarket.values()) {
        if (!activeMarkets.has(market.market)) continue;
        if (markets && !markets.has(market.market)) continue;
        const mid = ctx.pricer.pairMid(market.market);
        const baseUsd = ctx.pricer.usdPerToken(market.baseKey);
        const quoteUsd = ctx.pricer.usdPerToken(market.quoteKey);
        if (mid <= 0 || baseUsd <= 0 || quoteUsd <= 0) continue;
        for (const sizeUsd of sizesUsd) {
          for (const side of ['sell', 'buy'] as const) {
            const input = side === 'sell' ? market.base : market.quote;
            const inputUsd = side === 'sell' ? baseUsd : quoteUsd;
            if ((drainedUntil.get(legKey(market.market, sizeUsd, side)) ?? 0n) > blockNumber) continue;
            const amountIn = toUnits(sizeUsd / inputUsd, input.decimals);
            if (amountIn <= 0n) continue;
            const tokenIn = input.address;
            const tokenOut = side === 'sell' ? market.quote.address : market.base.address;
            calls.push({
              address: THOGAMM_ADDRESS,
              abi: thogammAbi,
              functionName: 'makerQuoteExactInput',
              args: [tokenIn, tokenOut, amountIn],
            });
            legs.push({ market, sizeUsd, side, amountIn, mid });
          }
        }
      }
      if (!calls.length) return [];

      const results = await ctx.client.multicall({ contracts: calls, allowFailure: true, blockNumber });
      if (reportOutage(ctx, results)) return [];
      const partials = new Map<string, PartialQuote>();
      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        const leg = legs[i];
        const drainKey = legKey(leg.market.market, leg.sizeUsd, leg.side);
        if (result.status !== 'success') {
          if (/^maker: balance\b/.test(revertReason(result.error) ?? '')) drainedUntil.set(drainKey, blockNumber + DRAINED_REPROBE_BLOCKS);
          continue;
        }
        drainedUntil.delete(drainKey);
        const [amountOut] = result.result as readonly [bigint, bigint];
        if (amountOut <= 0n) continue;
        const input = fromUnits(leg.amountIn, leg.side === 'sell' ? leg.market.base.decimals : leg.market.quote.decimals);
        const output = fromUnits(amountOut, leg.side === 'sell' ? leg.market.quote.decimals : leg.market.base.decimals);
        if (input <= 0 || output <= 0) continue;
        const key = `${leg.market.market}:${leg.sizeUsd}`;
        const partial = partials.get(key) ?? { market: leg.market, sizeUsd: leg.sizeUsd, mid: leg.mid };
        if (leg.side === 'sell') partial.bidPx = output / input;
        else partial.askPx = input / output;
        partials.set(key, partial);
      }

      const ts = Date.now();
      const rows: QuoteRow[] = [];
      for (const partial of partials.values()) {
        const bidPx = partial.bidPx ?? 0, askPx = partial.askPx ?? 0;
        if (bidPx <= 0 && askPx <= 0) continue;
        const oneSided = bidPx <= 0 || askPx <= 0;
        rows.push({
          venueId: THOGAMM_VENUE.id,
          market: partial.market.market,
          sizeUsd: partial.sizeUsd,
          bidPx,
          askPx,
          bidBps: bidPx > 0 ? (bidPx / partial.mid - 1) * 1e4 : 0,
          askBps: askPx > 0 ? (askPx / partial.mid - 1) * 1e4 : 0,
          spreadBps: oneSided ? 0 : ((askPx - bidPx) / partial.mid) * 1e4,
          filledFull: true,
          oneSided,
          // No additive LP fee. The view includes spread/age/inventory,
          // but excludes transaction-context execution friction (see header).
          feeBps: 0,
          ts,
        });
      }
      return rows;
    },

    logSources() {
      return [
        // MAKER-ONLY, deliberately: the proxy's TakerTradeExecuted logs are
        // TAKERBOT taking liquidity on other venues, not fills this pAMM made
        // (see the header). Adding them here is the PR #82 mistake.
        { key: 'swaps', address: THOGAMM_ADDRESS, events: [event('MakerSwapExecuted')], kind: 'fills' as const },
        // An upgrade or registry mutation can change supported pairs. Holding
        // the cursor on these sources lets decode refresh before accepting same-range
        // fills instead of silently dropping a newly registered token.
        { key: 'upgrades', address: THOGAMM_ADDRESS, events: [event('Upgraded')], kind: 'state' as const },
        { key: 'registry', address: THOGAMM_ADDRESS, events: [event('MakerTokenAdded'), event('MakerTokenRetired')], kind: 'state' as const },
      ];
    },

    entryPoints: () => [{ address: THOGAMM_ADDRESS }],

    // TAKERBOT's keeper self-funds price/risk pushes to the proxy. Every push
    // emits exactly one event, so destination-keyed log mode follows keeper
    // rotation and counts transactions without block-sampling estimates. Which
    // event depends on the implementation: the named pair until the upgrade to
    // 0x709ba375… (block 115,729,249, 2026-10-22 22:21 UTC), MakerPageUpdated
    // (topic0 0x5d4a925b…, PR #158's source) after it. Its indexed lane is the
    // push kind: 1 prices (selector 0x59558d29), 2 risk params (0x4cb2db39),
    // 4 and 8 on newer paths. Keep both — a rebuild re-reads the earlier
    // blocks — and the tracker counts each tx once across sources.
    // Both events also fire inside TAKERBOT's own taker trades that push
    // prices (~500 a day, 13–16% of the series' MON). The series has counted
    // those from the start, so it stays comparable across the upgrade; whether
    // they belong in quote-update burn is an open modelling question.
    gasSources: () => [
      {
        mode: 'logs' as const,
        address: THOGAMM_ADDRESS,
        events: [event('MakerPricesPushed'), event('MakerRiskParamsPushed')],
      },
      { mode: 'logs' as const, address: THOGAMM_ADDRESS, events: [event('MakerPageUpdated')] },
    ],
    // From the 2026-10-22 upgrade on, the series matched nothing: the keeper's
    // ~220k daily pushes went uncounted and the gas chart dropped ThogAMM
    // after 10-22. Adding a topic on the same address leaves the destination
    // fingerprint unchanged, so the rebuild has to be declared.
    gasRevisions: [{ id: 'params-pushed-topic', from: '2026-10-22' }],

    async decode(ctx: AdapterContext, logs: LogBundle, tsOf) {
      const upgrades = logs.upgrades ?? [];
      if (upgrades.length) {
        // Calls go to the PROXY, so an upgrade is transparent while the
        // interface holds — the implementation address is never referenced.
        // But this proxy has upgraded 27 times (7 in its first four live
        // days), and an ABI change is the one thing state refresh cannot
        // absorb: a renamed/reordered/re-indexed event param shifts topic0,
        // and our fill + gas filters would then match NOTHING while looking
        // exactly like a quiet venue (the Hanji FastQuoter failure mode).
        // So announce every upgrade in state.notes — one note per new
        // implementation — as the cue to re-verify the ABIs.
        for (const log of upgrades) {
          const impl = String(log?.args?.implementation ?? '');
          const label = /^0x[0-9a-fA-F]{40}$/.test(impl) ? shortHex(impl) : 'an unreadable implementation';
          ctx.note('venue.upgraded', `ThogAMM: proxy upgraded to ${label} — re-verify quote/fill/gas ABIs against the new implementation`);
        }
      }
      if (upgrades.length || logs.registry?.length) await refresh(ctx);
      // Sources are a constant, so logSources() is always right and cannot carry
      // the fail-closed guard the discovered-address venues get for free.
      // Discovery supplies only the decode table: with it empty every swap
      // decodes to null, the core reads "no fills in this range" and advances
      // past fills the on-chain backfill (< bootHead) will never return for.
      // Hold the cursor instead — conditionally, as Clober does, so an
      // undiscovered ThogAMM never stalls the shared tail over ranges that
      // carry nothing of ours.
      if (!discovered && (logs.swaps?.length ?? 0) > 0) {
        throw new Error('ThogAMM discovery unavailable');
      }
      const out: Fill[] = [];
      for (const log of logs.swaps ?? []) {
        let blockNumber: bigint;
        try {
          blockNumber = BigInt(log?.blockNumber);
        } catch {
          continue;
        }
        if (blockNumber <= 0n || blockNumber > BigInt(Number.MAX_SAFE_INTEGER)) continue;
        const fill = decodeThogammSwap(
          log,
          byDirection,
          tsOf(blockNumber),
          (tokenKey, amount) => ctx.pricer.usdForToken(tokenKey, amount),
        );
        if (fill) out.push(fill);
      }
      return out;
    },
  };
}
