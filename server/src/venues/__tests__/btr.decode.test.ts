// BTR `Swapped` decode on recorded Monad mainnet logs (fixtures/btr-swapped.json).
// The three swaps are the retired pool's: pool v2 has not swapped yet and emits
// the same event. Hand check from the raw `amounts` word (amountIn = low 128
// bits, amountOut = high 128), each half equal to the ERC-20 transfer into or
// out of the pool in the same tx:
//   buy    168.286102 USDC in, 4923.169136709459298021 WMON out => 0.034182
//   sell   4786.444594106445540380 WMON in, 164.518345 USDC out => 0.034372
//   cross  0.00479999 WBTC in, 0.00479561 cbBTC out             => 0.999087
import { readFileSync } from 'node:fs';
import { decodeEventLog } from 'viem';
import { describe, expect, it } from 'vitest';
import { NATIVE_MON, TOKENS } from '@shared';
import { BTR_POOL, BTR_RETIRED_POOL, BTR_ROUTER, btrMarkets, createBtrAdapter, decodeBtrSwap, swapOpenLayout } from '../btr.js';

const FX = JSON.parse(readFileSync(new URL('./fixtures/btr-swapped.json', import.meta.url), 'utf8'));
/** the adapter's own declared events, so a drift in its ABI fails here */
const abi = createBtrAdapter().logSources()[0].events as any[];

/** a raw log as the core hands it to decode(): viem-decoded args, bigint block, numeric index. */
const asCoreLog = (raw: any) => ({
  ...raw,
  blockNumber: BigInt(raw.blockNumber),
  logIndex: Number(raw.logIndex),
  ...(decodeEventLog({ abi, data: raw.data, topics: raw.topics }) as any),
});
const tsOfLog = (raw: any) => Number(raw.blockTimestamp) * 1000;
const BTC_USD = 110_000;
/** stables at $1, both BTC wrappers at one fixed price, nothing else priced */
const usdForToken = (key: string, amount: number) =>
  TOKENS[key].stable ? amount : key === 'WBTC' || key === 'CBBTC' ? amount * BTC_USD : 0;

describe('BTR sources', () => {
  it('is one static log source carrying both pools, fills and upgrades', () => {
    const sources = createBtrAdapter().logSources();
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ key: 'pool', address: [BTR_POOL, BTR_RETIRED_POOL], kind: 'fills' });
    expect(sources[0].events.map((e: any) => e.name)).toEqual(['Swapped', 'Swap14', 'Upgraded', 'LegsRetiered', 'StorageMigrated']);
  });

  it("declares the pools as direct entry and BTR's router/executors as its own periphery", () => {
    const entries = createBtrAdapter().entryPoints!();
    expect(entries.filter((e) => !e.router).map((e) => e.address)).toEqual([BTR_POOL, BTR_RETIRED_POOL]);
    const periphery = entries.filter((e) => e.router);
    // the router, the four that fronted the retired pool, and the one on pool v2
    expect(periphery).toHaveLength(6);
    expect(periphery.map((e) => e.address)).toContain(BTR_ROUTER);
    expect(periphery.find((e) => e.address === BTR_ROUTER)!.router).toBe('BTR');
    expect(periphery.map((e) => e.address)).toContain('0xbbbbbbb0f8c5d06406a6ff39abe1d514e25ade2e');
    // the pool v2 executor is CoopArb, named apart from BTR's other executors
    expect(periphery.find((e) => e.address === '0xbbbbbbb2a9c5b6da52f2cc79f6a306ebcb37e5cf')!.router).toBe('BTR Coop Arb');
    expect(periphery
      .filter((e) => e.address !== '0xbbbbbbb2a9c5b6da52f2cc79f6a306ebcb37e5cf')
      .every((e) => e.router === 'BTR' && /^0xbbbbbbb[0-9a-f]{33}$/.test(e.address))).toBe(true);
  });

  it('counts every known implementation by destination, and the proxy only for publishMarks', () => {
    const [impls, proxy] = createBtrAdapter().gasSources!();
    expect(impls).toEqual({ mode: 'blocks', address: expect.any(Array) });
    // pool v2's, as its recorded creation Upgraded names it, and the retired pool's
    expect(impls.address).toContain(asCoreLog(FX.upgraded).args.implementation.toLowerCase());
    expect(impls.address).toContain('0x154be75fff18c9dfdd15d7f902b64a7b93b2a638');
    // the v11-25 and v14 implementations (chain: Upgraded at 125,364,882 and 128,886,293)
    expect(impls.address).toEqual(expect.arrayContaining([
      '0x997d371684ccd06a28b3ba51baa0e8fec8f37063', '0x65c69e0c369c8e6b2ef90859439ed7c63e1fb9ed',
    ]));
    // since v14 the keeper pushes to the proxy: filtered so swaps and admin calls stay out
    expect(proxy).toEqual({ mode: 'blocks', address: BTR_POOL, selector: '0x013b6436' });
  });
});

describe('BTR Swapped decode (recorded Monad logs)', () => {
  const [buyLog, sellLog, crossLog] = FX.logs.map(asCoreLog);
  const [buyTs, sellTs, crossTs] = FX.logs.map(tsOfLog);

  it('USDC -> WMON is a buy of MON/USDC', () => {
    const f = decodeBtrSwap(buyLog, buyTs, usdForToken)!;
    expect(f.id).toBe('btr-0xd2beaa33c6b80fc3a1b0aae5ffdb0bfdcdd878024889828aa213f10003753922-182');
    expect(f.venueId).toBe('btr');
    expect(f.market).toBe('MON/USDC');
    expect(f.side).toBe('buy');
    expect(f.category).toBe('UNKNOWN');
    expect(f.usd).toBeCloseTo(168.286102, 9);
    expect(f.baseAmount).toBeCloseTo(4923.169136709459, 9);
    expect(f.execPx).toBeCloseTo(168.286102 / 4923.169136709459, 12);
    expect(f.blockNumber).toBe(109_923_373);
    expect(f.ts).toBe(1_790_952_940_000);
    expect(f.pool).toBe('btr 0xbbbbbbb0');
  });

  it('WMON -> USDC is a sell of MON/USDC', () => {
    const f = decodeBtrSwap(sellLog, sellTs, usdForToken)!;
    expect(f.id).toBe('btr-0x58a335d8bdd1cd76c35a5263307a9fd0cbb34190c183505e7053263dc96d34a5-12');
    expect(f.market).toBe('MON/USDC');
    expect(f.side).toBe('sell');
    expect(f.usd).toBeCloseTo(164.518345, 9);
    expect(f.baseAmount).toBeCloseTo(4786.444594106445, 9);
    expect(f.execPx).toBeCloseTo(164.518345 / 4786.444594106445, 12);
    expect(f.blockNumber).toBe(109_894_477);
  });

  it('a spoke-to-spoke swap is ONE event on the registered cross, valued off its quote leg', () => {
    const f = decodeBtrSwap(crossLog, crossTs, usdForToken)!;
    expect(f.market).toBe('WBTC/cbBTC');
    expect(f.side).toBe('sell');
    expect(f.baseAmount).toBeCloseTo(0.00479999, 12);
    expect(f.execPx).toBeCloseTo(0.00479561 / 0.00479999, 12);
    expect(f.usd).toBeCloseTo(0.00479561 * BTC_USD, 9);
  });

  it('decodes the same event from pool v2', () => {
    const f = decodeBtrSwap({ ...buyLog, address: BTR_POOL }, buyTs, usdForToken)!;
    expect(f.market).toBe('MON/USDC');
    expect(f.usd).toBeCloseTo(168.286102, 9);
    expect(f.pool).toBe('btr 0xbbbbbbbd');
  });

  it('drops logs from another address, a same-token pair, and malformed amounts', () => {
    expect(decodeBtrSwap({ ...buyLog, address: '0x' + '1'.repeat(40) }, buyTs, usdForToken)).toBeNull();
    expect(decodeBtrSwap({ ...buyLog, args: { ...buyLog.args, tokenOut: TOKENS.USDT0.address, tokenIn: TOKENS.USDT0.address } }, buyTs, usdForToken)).toBeNull();
    expect(decodeBtrSwap({ ...buyLog, args: { ...buyLog.args, amounts: 5n } }, buyTs, usdForToken)).toBeNull();
  });

  it('throws only when no leg can be priced', () => {
    expect(() => decodeBtrSwap(buyLog, buyTs, () => 0)).toThrow(/no USD price/);
  });
});

describe('BTR decode()', () => {
  const swaps = FX.logs.map(asCoreLog);
  const upgrade = asCoreLog(FX.upgraded);
  const tsOf = () => 1_790_952_940_000;
  /** decode() must never read the chain — a failed read there holds the shared
   *  cursor for every venue — so any client call fails the test. */
  const stubCtx = (notes: Array<{ code: string; msg: string }>): any => ({
    note: (code: string, msg: string) => notes.push({ code, msg }),
    client: new Proxy({}, { get: (_t, method) => () => { throw new Error(`decode() read the chain: ${String(method)}`); } }),
    pricer: { usdForToken },
  });

  it('passes over the recorded Upgraded: a known implementation', async () => {
    const notes: Array<{ code: string; msg: string }> = [];
    const out = await createBtrAdapter().decode(stubCtx(notes), { pool: [upgrade, ...swaps] }, tsOf, new Set());
    expect(out.map((f) => f.side)).toEqual(['buy', 'sell', 'sell']);
    expect(notes).toEqual([]);
  });

  it('passes over an Upgraded to a listed implementation (v11-25, v14)', async () => {
    const notes: Array<{ code: string; msg: string }> = [];
    for (const implementation of ['0x997d371684ccd06a28b3ba51baa0e8fec8f37063', '0x65c69e0c369c8e6b2ef90859439ed7c63e1fb9ed']) {
      await createBtrAdapter().decode(stubCtx(notes), { pool: [{ ...upgrade, args: { implementation } }] }, tsOf, new Set());
    }
    expect(notes).toEqual([]);
  });

  it('announces an unknown implementation, keeps the fills around it and reads nothing', async () => {
    const notes: Array<{ code: string; msg: string }> = [];
    const foreign = { ...upgrade, args: { implementation: '0x' + '12'.repeat(20) } };
    const out = await createBtrAdapter().decode(stubCtx(notes), { pool: [swaps[0], foreign, swaps[1]] }, tsOf, new Set());
    expect(out.map((f) => f.side)).toEqual(['buy', 'sell']);
    expect(notes).toEqual([{ code: 'venue.upgraded', msg: expect.stringContaining('proxy 0xbbbb…e0c6 upgraded to 0x1212…1212') }]);
  });
});

describe('BTR discovery', () => {
  /** getAsset / getRiskFlags for every token discovery probes. `listed` keys
   *  answer with their registry decimals and the swap-enabled flag unless
   *  overridden. An unlisted token reads back a zeroed getAsset, and its
   *  getRiskFlags is what the live pool does: a REVERT (NotFound) on v14, and
   *  0 on v12. */
  const ctxWith = (listed: Record<string, { decimals?: number; flags?: number }>, storageVersion = 14): any => ({
    note: () => {},
    client: {
      getBlockNumber: async () => 122_651_468n,
      multicall: async ({ contracts }: any) => contracts.map((c: any) => {
        if (c.functionName === 'storageVersion') return { status: 'success', result: BigInt(storageVersion) };
        const key = Object.keys(TOKENS).find((k) => TOKENS[k].address.toLowerCase() === String(c.args[0]).toLowerCase())!;
        const asset = listed[key];
        if (c.functionName === 'getRiskFlags') {
          if (asset) return { status: 'success', result: asset.flags ?? 2 }; // default: v14 word of a swap-enabled, unhalted leg
          return storageVersion >= 14
            ? { status: 'failure', error: new Error('execution reverted: NotFound(0, 0x)') }
            : { status: 'success', result: 0 };
        }
        return { status: 'success', result: { decimals: asset ? asset.decimals ?? TOKENS[key].decimals : 0 } };
      }),
    },
  });

  it('skips assets the pool does not list instead of failing the venue', async () => {
    const a = createBtrAdapter();
    await a.discover(ctxWith({ USDC: {}, WMON: {}, WETH: {} }));
    expect([...a.quoteMarkets!()].sort()).toEqual(['ETH/USDC', 'MON/ETH', 'MON/USDC']);
  });

  it('picks up a registered token the pool lists later, with no edit to the adapter', async () => {
    const a = createBtrAdapter();
    await a.discover(ctxWith({ USDC: {}, WMON: {}, USD1: {} }));
    expect(a.quoteMarkets!()).toContain('MON/USD1');
  });

  it('leaves a listed asset without the swap-enabled flag unquoted', async () => {
    const a = createBtrAdapter();
    await a.discover(ctxWith({ USDC: {}, WMON: {}, WETH: { flags: 32 } }));
    expect([...a.quoteMarkets!()]).toEqual(['MON/USDC']);
  });

  it('still fails loud when a LISTED asset disagrees with the registry on decimals', async () => {
    await expect(createBtrAdapter().discover(ctxWith({ USDC: {}, WMON: { decimals: 8 } }))).rejects.toThrow(/WMON decimals mismatch/);
  });

  // The raw v14 words of the live pool at block 128,886,293 (getRiskFlags).
  const LIVE_V14 = {
    USDC: { flags: 942 }, USDT0: { flags: 686 }, AUSD: { flags: 686 }, WETH: { flags: 142 },
    WMON: { flags: 143 }, WBTC: { flags: 143 }, CBBTC: { flags: 143 }, XAUT0: { flags: 15 },
  };

  it('quotes the unhalted v14 markets and leaves every halted leg out of depth', async () => {
    const a = createBtrAdapter();
    await a.discover(ctxWith(LIVE_V14, 14));
    expect([...a.quoteMarkets!()].sort()).toEqual(['ETH/AUSD', 'ETH/USDC', 'ETH/USDT0']);
  });

  it('reads the v14 words as unlisted under the v12 layout', async () => {
    // the v12 reading of a v14 word is a different bit: no SWAP at 16, so no market
    const a = createBtrAdapter();
    await expect(a.discover(ctxWith(LIVE_V14, 12))).rejects.toThrow(/no registered markets/);
  });

  it('keeps the v12 layout for a pool still on v12', async () => {
    const a = createBtrAdapter();
    await a.discover(ctxWith({ USDC: { flags: 16 }, WMON: { flags: 16 } }, 12));
    expect([...a.quoteMarkets!()]).toEqual(['MON/USDC']);
  });

  it('fails loud on a storageVersion with no known layout, instead of guessing bits', async () => {
    await expect(createBtrAdapter().discover(ctxWith(LIVE_V14, 13))).rejects.toThrow(/storageVersion 13 has no known Asset.flags layout/);
    await expect(createBtrAdapter().discover(ctxWith(LIVE_V14, 15))).rejects.toThrow(/storageVersion 15/);
  });

  it('fails loud when storageVersion() itself cannot be read', async () => {
    const ctx: any = ctxWith(LIVE_V14, 14);
    const multicall = ctx.client.multicall;
    ctx.client.multicall = async (args: any) => {
      const res = await multicall(args);
      return res.map((r: any, i: number) => (args.contracts[i].functionName === 'storageVersion' ? { status: 'failure', error: new Error('revert') } : r));
    };
    await expect(createBtrAdapter().discover(ctx)).rejects.toThrow(/storageVersion\(\) read failed/);
  });

  it('skips an unlisted asset whose getRiskFlags reverts (live v14: USD1), keeping the listed markets', async () => {
    // every unlisted token here (USD1 among them) reverts on getRiskFlags, as on the live pool
    const a = createBtrAdapter();
    await a.discover(ctxWith({ USDC: {}, WMON: {}, WETH: {} }, 14));
    expect([...a.quoteMarkets!()].sort()).toEqual(['ETH/USDC', 'MON/ETH', 'MON/USDC']);
  });

  it('still fails loud when a LISTED asset flags read reverts', async () => {
    const ctx: any = ctxWith(LIVE_V14, 14);
    const multicall = ctx.client.multicall;
    ctx.client.multicall = async (args: any) => (await multicall(args)).map((r: any, i: number) =>
      (args.contracts[i].functionName === 'getRiskFlags' && r.status === 'success' && r.result === 942 ? { status: 'failure', error: new Error('revert') } : r));
    await expect(createBtrAdapter().discover(ctx)).rejects.toThrow(/getRiskFlags\(USDC\) read failed/);
  });

  it('drops a leg halted after boot on the next discovery (replace, never merge)', async () => {
    const a = createBtrAdapter();
    await a.discover(ctxWith({ USDC: {}, WMON: { flags: 2 }, WETH: {} }, 14));
    expect([...a.quoteMarkets!()].sort()).toEqual(['ETH/USDC', 'MON/ETH', 'MON/USDC']);
    await a.discover(ctxWith({ USDC: {}, WMON: { flags: 143 }, WETH: {} }, 14));
    expect([...a.quoteMarkets!()]).toEqual(['ETH/USDC']);
  });

  it('re-enters a leg unhalted after boot, and empties the quote set when every leg is halted', async () => {
    const a = createBtrAdapter();
    await a.discover(ctxWith({ USDC: {}, WMON: { flags: 143 }, WETH: {} }, 14));
    expect([...a.quoteMarkets!()]).toEqual(['ETH/USDC']);
    await a.discover(ctxWith({ USDC: {}, WMON: { flags: 2 }, WETH: {} }, 14));
    expect([...a.quoteMarkets!()].sort()).toEqual(['ETH/USDC', 'MON/ETH', 'MON/USDC']);
    await expect(a.discover(ctxWith({ USDC: { flags: 143 }, WMON: { flags: 143 }, WETH: { flags: 143 } }, 14))).rejects.toThrow(/no registered markets/);
    expect(a.quoteMarkets!()).toEqual([]);
  });

  it('reports zero markets as a failed discovery, never a silent empty venue', async () => {
    // every leg unswapped (SWAP bit clear) -> no market; the throw is what the core and the depth worker report
    await expect(createBtrAdapter().discover(ctxWith({ USDC: { flags: 0 }, WMON: { flags: 0 }, WETH: { flags: 0 } }))).rejects.toThrow(/no registered markets \(storageVersion 14, 0 swap-enabled/);
  });
});

describe('BTR Asset.flags layouts', () => {
  it('v14: SWAP is bit 1 and HALT is bit 0, on the live words', () => {
    const open = swapOpenLayout(14);
    expect(open(942)).toBe(true);  // USDC
    expect(open(686)).toBe(true);  // USDT0, AUSD
    expect(open(142)).toBe(true);  // WETH
    expect(open(143)).toBe(false); // WMON, WBTC, cbBTC: halted
    expect(open(15)).toBe(false);  // XAUT0: halted
    expect(open(32)).toBe(false);  // no SWAP bit
    expect(open(0)).toBe(false);
  });

  it('v12: SWAP is bit 4 (value 16), as before v14', () => {
    const open = swapOpenLayout(12);
    expect(open(16)).toBe(true);
    expect(open(32)).toBe(false);
    expect(open(942)).toBe(false);
  });

  it('throws on every version it has not read, including the 13 numbering', () => {
    for (const v of [0, 4, 13, 15, 16]) expect(() => swapOpenLayout(v)).toThrow(/no known Asset.flags layout/);
  });
});

describe('BTR market table', () => {
  it('maps every registered ERC-20 pair, with no listing filter', () => {
    const markets = [...btrMarkets().values()];
    const symbols = markets.map((m) => m.market);
    expect(symbols).toContain('MON/USDC');
    expect(symbols).toContain('WBTC/cbBTC');
    // not a pool asset today: its swaps decode the day it becomes one
    expect(symbols).toContain('SPYx/USDC');
    for (const m of markets) {
      expect(m.base.address).not.toBe(NATIVE_MON);
      expect(m.quote.address).not.toBe(NATIVE_MON);
    }
  });
});
