// BTR stable/stable crosses (USDC/USDT0, USDC/AUSD, USDT0/AUSD). Before this
// the decode table had no such market, so every stable-to-stable Swapped was
// dropped at decode (btr.ts decodeBtrSwap returned null). These fixtures are
// synthetic `Swapped` logs built from the same ABI shape the adapter decodes
// (amounts = amountIn | amountOut << 128), not recorded ones: the amounts are
// the exact token units a 1000 USDC -> 1000.38 USDT0 swap carries.
import { describe, expect, it } from 'bun:test';
import { TOKENS, PAIRS, pairOf, refCexOf, isStableCross } from '@shared';
import { BTR_POOL, btrMarketFor, createBtrAdapter, decodeBtrSwap } from '../btr.js';
import { tokenKeysForPair } from '../pair-tokens.js';

const usdForToken = (key: string, amount: number) => (TOKENS[key].stable ? amount : 0);
const addr = (key: string) => TOKENS[key].address;
const pack = (amountIn: bigint, amountOut: bigint) => amountIn | (amountOut << 128n);

/** a `Swapped` log as the core hands it to decode(): decoded args, bigint block */
function swapLog(tokenIn: string, tokenOut: string, amountIn: bigint, amountOut: bigint, logIndex = 7) {
  return {
    address: BTR_POOL,
    eventName: 'Swapped',
    transactionHash: '0x' + 'ab'.repeat(32),
    logIndex,
    blockNumber: 128_900_000n,
    args: { sender: '0x' + '22'.repeat(20), recipient: '0x' + '11'.repeat(20), tokenIn: addr(tokenIn), tokenOut: addr(tokenOut), amounts: pack(amountIn, amountOut) },
  };
}
const TS = 1_790_952_940_000;

describe('stable/stable markets in the registry', () => {
  const crosses = PAIRS.filter(isStableCross);

  it('lists exactly the three BTR stable crosses, each on two stable TOKENS keys', () => {
    expect(crosses.map((p) => p.symbol)).toEqual(['USDC/USDT0', 'USDC/AUSD', 'USDT0/AUSD']);
    for (const p of crosses) {
      expect(TOKENS[p.base].stable && TOKENS[p.quote].stable, p.symbol).toBe(true);
      expect(p.quoteKind).toBeUndefined();
    }
  });

  it('gives each cross a base key that is not an asset (no ASSETS entry, no CEX walk)', () => {
    for (const p of crosses) expect(pairOf(p.symbol)).toBe(p);
    expect(crosses.every((p) => tokenKeysForPair(p)?.[0] === p.base)).toBe(true);
  });

  it('has no CEX benchmark venue (no walk): its mid is a leg-book ratio', () => {
    expect(refCexOf(pairOf('USDC/USDT0')!)).toBeUndefined();
    expect(refCexOf(pairOf('ETH/USDC')!)).toBe('binance');
    expect(refCexOf(pairOf('MON/USDC')!)).toBe('bybit');
  });

  it('resolves both token orders to the one registered cross', () => {
    expect(btrMarketFor(addr('USDC'), addr('USDT0'))).toMatchObject({ market: 'USDC/USDT0', baseKey: 'USDC', quoteKey: 'USDT0' });
    expect(btrMarketFor(addr('AUSD'), addr('USDC'))).toMatchObject({ market: 'USDC/AUSD' });
    expect(btrMarketFor(addr('USD1'), addr('USDC'))).toBeUndefined();
  });
});

describe('BTR decode of stable/stable swaps', () => {
  it('USDC -> USDT0 is a sell of USDC/USDT0, valued on its stable leg as transferred', () => {
    const f = decodeBtrSwap(swapLog('USDC', 'USDT0', 1_000_000_000n, 1_000_380_000n), TS, usdForToken)!;
    expect(f).not.toBeNull();
    expect(f.market).toBe('USDC/USDT0');
    expect(f.side).toBe('sell');
    expect(f.baseAmount).toBeCloseTo(1000, 9);
    expect(f.execPx).toBeCloseTo(1.00038, 12);
    expect(f.usd).toBeCloseTo(1000.38, 9);
    expect(f.pool).toBe('btr 0xbbbbbbbd');
    expect(f.venueId).toBe('btr');
  });

  it('AUSD -> USDC is a buy of USDC/AUSD (USDC is the base)', () => {
    const f = decodeBtrSwap(swapLog('AUSD', 'USDC', 500_000_000n, 499_800_000n), TS, usdForToken)!;
    expect(f.market).toBe('USDC/AUSD');
    expect(f.side).toBe('buy');
    expect(f.baseAmount).toBeCloseTo(499.8, 9);
    expect(f.execPx).toBeCloseTo(500 / 499.8, 12);
  });

  it('USDT0 -> AUSD is a sell of USDT0/AUSD', () => {
    const f = decodeBtrSwap(swapLog('USDT0', 'AUSD', 2_000_000_000n, 1_999_000_000n), TS, usdForToken)!;
    expect(f.market).toBe('USDT0/AUSD');
    expect(f.side).toBe('sell');
  });

  it('still drops a stable pair no registered market names', () => {
    expect(decodeBtrSwap(swapLog('USD1', 'USDC', 1_000_000_000_000_000_000n, 999_000_000n), TS, usdForToken)).toBeNull();
  });

  it('decode() keeps stable fills and reads the chain for none of them', async () => {
    const notes: Array<{ code: string; msg: string }> = [];
    const ctx: any = {
      note: (code: string, msg: string) => notes.push({ code, msg }),
      client: new Proxy({}, { get: (_t, m) => () => { throw new Error(`decode() read the chain: ${String(m)}`); } }),
      pricer: { usdForToken },
    };
    const logs = [
      swapLog('USDC', 'USDT0', 1_000_000_000n, 1_000_380_000n, 1),
      swapLog('USDT0', 'AUSD', 2_000_000_000n, 1_999_000_000n, 2),
    ];
    const out = await createBtrAdapter().decode(ctx, { pool: logs }, () => TS, new Set());
    expect(out.map((f) => f.market)).toEqual(['USDC/USDT0', 'USDT0/AUSD']);
    expect(notes).toEqual([]);
  });

  it('adds only the cross fills on the first boot, never a lifetime replay', () => {
    const revisions = createBtrAdapter().historyRevisions!;
    // a 'markets' revision: every other row (and its markout curve) stays as stored
    expect(revisions).toContainEqual({ id: 'stable-crosses', source: 'markets', from: '2026-10-01', markets: ['USDC/USDT0', 'USDC/AUSD', 'USDT0/AUSD'] });
    expect(revisions.find((r) => r.id === 'stable-crosses')?.source).toBe('markets');
    // applied-once ids are never edited: the earlier revision is still there
    expect(revisions).toContainEqual({ id: 'fill-time-usd', from: '2026-10-13' });
  });
});

describe('BTR quote of stable/stable crosses', () => {
  // Discovery: USDC, USDT0 and AUSD are listed, swap-enabled and unhalted on the
  // v14 layout; every other registered token reads back zeroed.
  const LISTED = ['USDC', 'USDT0', 'AUSD'];
  const keyOf = (a: string) => Object.keys(TOKENS).find((k) => addr(k).toLowerCase() === a.toLowerCase())!;

  function stubCtx(mults: Map<string, bigint>) {
    return {
      note: () => {},
      client: {
        getBlockNumber: async () => 128_900_000n,
        multicall: async (args: any) => args.contracts.map((c: any) => {
          if (c.functionName === 'getAsset') {
            const k = keyOf(c.args[0]);
            return { status: 'success', result: { decimals: LISTED.includes(k) ? TOKENS[k].decimals : 0 } };
          }
          // the live pool's layout: storageVersion 14, SWAP_ENABLED at bit 1, HALT clear
          if (c.functionName === 'storageVersion') return { status: 'success', result: 14n };
          if (c.functionName === 'getRiskFlags') return { status: 'success', result: LISTED.includes(keyOf(c.args[0])) ? 2 : 0 };
          // getSwapQuote: amountOut = amountIn × the pair's multiplier (no fees), parts per 1e6
          const mult = mults.get(`${keyOf(c.args[0])}>${keyOf(c.args[1])}`)!;
          return { status: 'success', result: { amountOut: (c.args[2] * mult) / 1_000_000n, protoFee: 0n, lpFee: 0n } };
        }),
      },
      pricer: {
        // the USDT-terms reference mid the bps anchor to (USDC/USDT0 = USDCUSDT mid)
        pairMid: (m: string) => (m === 'USDC/USDT0' ? 1.0002 : 0),
        usdPerToken: (k: string) => (TOKENS[k]?.stable ? 1 : 0),
        tokenForUsd: (_k: string, usd: number) => usd,
      },
    } as any;
  }

  it('discovers the three crosses and quotes both sides of USDC/USDT0 against its reference', async () => {
    // USDC -> USDT0 pays 1.00038 per USDC; USDT0 -> USDC pays 0.9996 per USDT0
    const mults = new Map([['USDC>USDT0', 1_000_380n], ['USDT0>USDC', 999_600n]]);
    const adapter = createBtrAdapter();
    const ctx = stubCtx(mults);
    await adapter.discover!(ctx);
    expect([...adapter.quoteMarkets!()].sort()).toEqual(['USDC/AUSD', 'USDC/USDT0', 'USDT0/AUSD']);
    const rows = await adapter.quote!(ctx, [1000], 128_900_000n, new Set(['USDC/USDT0']));
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({ venueId: 'btr', market: 'USDC/USDT0', sizeUsd: 1000, filledFull: true });
    // 1_000_380 parts per 1e6 = 1.00038 (1000.38 USDT0 per 1000 USDC)
    const bidPx = 1.00038, askPx = 1 / 0.9996;
    expect(row.bidPx).toBeCloseTo(bidPx, 12);
    expect(row.askPx).toBeCloseTo(askPx, 12);
    expect(row.bidBps).toBeCloseTo((bidPx / 1.0002 - 1) * 1e4, 9);
    expect(row.askBps).toBeCloseTo((askPx / 1.0002 - 1) * 1e4, 9);
    expect(row.spreadBps).toBeCloseTo(row.askBps - row.bidBps, 9);
    expect(row.oneSided).toBeUndefined();
  });
});

describe('stable crosses are listed for every venue whose pool holds both stables', () => {
  // WOOFi, ThogAMM and Uniswap v4 iterate PAIRS with no cross skip. ThogAMM's
  // history is backfilled by its own 'stable-crosses' revision; WOOFi has never
  // swapped two stables, and Uniswap v4 is quote-only.
  it('WOOFi registers the crosses for its decode table', async () => {
    const { woofiMarketFor } = await import('../woofi.js');
    expect(woofiMarketFor(addr('USDC'), addr('USDT0'))?.market).toBe('USDC/USDT0');
    expect(woofiMarketFor(addr('AUSD'), addr('USDC'))?.market).toBe('USDC/AUSD');
  });

  it('ThogAMM lists the three crosses for a pool holding the three stables', async () => {
    const { thogammMarketsForTokens } = await import('../thogamm.js');
    const markets = thogammMarketsForTokens([addr('USDC'), addr('USDT0'), addr('AUSD'), addr('WMON')]);
    expect(markets.map((m) => m.market)).toEqual(expect.arrayContaining(['USDC/USDT0', 'USDC/AUSD', 'USDT0/AUSD']));
  });
});
