// The LP NAV tracker (lp-nav-tracker.ts) run end to end on a fixture chain. The
// logs and the eth_calls come from one description (fixChain below), so the
// tracker's own walk, sampler, seeding and commits are what is under test.
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VolumeStore } from '../db.js';
import { CallPacer, LP_NAV_POOL_V2_CREATION_BLOCK as C, LP_NAV_V14_BLOCK as V14, lpNavDays } from '../lp-nav.js';
import { LpNavTracker } from '../lp-nav-tracker.js';

// the archive reader the walk and the swap query use: fixture logs, filtered by address and range
const fx = vi.hoisted(() => ({ logs: [] as any[] }));
vi.mock('../chain/rpc.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    archiveClient: {
      getLogs: async (a: { address: string | string[]; fromBlock: bigint; toBlock: bigint }) => {
        const addrs = (Array.isArray(a.address) ? a.address : [a.address]).map((x) => x.toLowerCase());
        return fx.logs.filter((l) => addrs.includes(l.address) && BigInt(l.blockNumber) >= a.fromBlock && BigInt(l.blockNumber) <= a.toBlock);
      },
    },
  };
});

const POOL = '0xbbbbbbbd7060b1ced79c381ead40d73fcb9ae0c6';
const USDC = '0x754704bc059f8c67012fed69bc8a327a5aafb603';
const WETH = '0xee8c0e9f1bffb4eb878d8f15f368a02a35481242';
const GHO = '0xfc421ad3c883bf9e7c4f42de845c4e4405799e73';
const LP_USDC = '0x00000000000000000000000000000000000000aa';
const LP_GHO = '0x00000000000000000000000000000000000000cc';
const ZERO = '0x0000000000000000000000000000000000000000';
const WAD = 10n ** 18n;
const BASE_TS = Date.parse('2026-12-06T00:00:00Z') / 1000;
/** 0.5 s blocks, anchored at the pool creation block */
const tsOf = (n: number) => BASE_TS + Math.floor((n - C) / 2);

interface FixLeg {
  leg: string;
  decimals: number;
  lp: string;
  /** block the LP token appears (lpToken is zero before it); undefined = never listed */
  listedAt?: number;
  initIndex: bigint;
  /** index moves. `event` = an IndexUpdated log too (pre-v14); false = read by getAsset only */
  steps: Array<{ block: number; index: bigint; reason?: number; event?: boolean }>;
  /** LP supply moves: positive = mint, negative = burn */
  supply: Array<{ block: number; logIndex: number; value: bigint }>;
}

/** The fixture chain: logs for the walk and eth_calls for the sampler and the seed, from one description. */
function fixChain(legs: FixLeg[], extraLogs: any[] = []) {
  fx.logs = [...extraLogs];
  for (const l of legs) {
    for (const s of l.steps) {
      if (s.event === false) continue;
      fx.logs.push({ eventName: 'IndexUpdated', address: POOL, blockNumber: s.block, logIndex: 0, args: { token: l.leg, index: s.index, reserves: 0n, liabilities: 0n, reason: s.reason ?? 4 } });
    }
    for (const m of l.supply) {
      const mint = m.value > 0n;
      fx.logs.push({ eventName: 'Transfer', address: l.lp, blockNumber: m.block, logIndex: m.logIndex, args: { from: mint ? ZERO : '0x00000000000000000000000000000000000000bb', to: mint ? '0x00000000000000000000000000000000000000bb' : ZERO, value: m.value < 0n ? -m.value : m.value } });
    }
  }
  const byLeg = new Map(legs.map((l) => [l.leg, l]));
  const byLp = new Map(legs.map((l) => [l.lp, l]));
  const indexAt = (l: FixLeg, b: number) => {
    let idx = l.initIndex;
    for (const s of l.steps) if (s.block <= b) idx = s.index;
    return idx;
  };
  const lpAt = (l: FixLeg, b: number) => (l.listedAt !== undefined && b >= l.listedAt ? l.lp : ZERO);
  const supplyAt = (l: FixLeg, b: number) => l.supply.filter((m) => m.block <= b).reduce((a, m) => a + m.value, 0n);
  const read = (c: { address: string; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }): unknown => {
    const b = Number(c.blockNumber ?? 0n);
    if (c.functionName === 'getAsset') {
      const l = byLeg.get(String(c.args?.[0]).toLowerCase());
      return { liquidityIndexWad: l ? indexAt(l, b) : 0n, decimals: l?.decimals ?? 0 };
    }
    if (c.functionName === 'lpToken') {
      const l = byLeg.get(String(c.args?.[0]).toLowerCase());
      return l ? lpAt(l, b) : ZERO;
    }
    if (c.functionName === 'totalSupply') {
      const l = byLp.get(c.address.toLowerCase());
      return l && lpAt(l, b) !== ZERO ? supplyAt(l, b) : 0n;
    }
    throw new Error(`fixture chain: unexpected ${c.functionName}`);
  };
  return {
    head: 0,
    readContract: async (c: any) => read(c),
    // viem: allowFailure false returns the raw results; true returns {status, result}
    multicall: async ({ contracts, blockNumber, allowFailure }: { contracts: any[]; blockNumber?: bigint; allowFailure?: boolean }) =>
      contracts.map((c) => {
        const result = read({ ...c, blockNumber });
        return allowFailure === false ? result : { status: 'success', result };
      }),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: BigInt(tsOf(Number(blockNumber))) }),
    getBlockNumber: async () => 0n,
    read,
  };
}

const paths: string[] = [];
afterEach(() => {
  for (const p of paths.splice(0)) for (const s of ['', '-wal', '-shm']) { try { unlinkSync(p + s); } catch { /* gone */ } }
});
const freshStore = () => {
  const path = join(tmpdir(), `lp-nav-tracker-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  paths.push(path);
  return new VolumeStore(path);
};
function tracker(store: VolumeStore, chain: ReturnType<typeof fixChain>, note = vi.fn()) {
  const t = new LpNavTracker(
    chain as any, store, note, POOL, { usdPerToken: () => 0 }, { load: async () => {}, peek: () => undefined } as any,
    () => false, () => 0, new CallPacer(0),
  );
  return { t, note };
}

describe('LP NAV tracker, pre-v14 walk from a fresh store', () => {
  // USDC: listed at C+5, 1,000 USDC minted at C+6, FEE +1% at C+10 (supply 1,000),
  // 500 USDC minted at C+15, YIELD +1% at C+20 (supply 1,500)
  const usdcLeg = (): FixLeg => ({
    leg: USDC, decimals: 6, lp: LP_USDC, listedAt: C + 5, initIndex: WAD,
    steps: [{ block: C + 10, index: WAD + WAD / 100n, reason: 4 }, { block: C + 20, index: WAD + (2n * WAD) / 100n, reason: 1 }],
    supply: [{ block: C + 6, logIndex: 0, value: 1_000_000_000n }, { block: C + 15, logIndex: 0, value: 500_000_000n }],
  });

  it('a fee-accruing leg books its per-share change: 10 USDC of fees and 15 USDC of yield, $25 in all', async () => {
    const store = freshStore();
    const chain = fixChain([usdcLeg()]);
    const { t } = tracker(store, chain);
    const behind = await t.catchUp(C + 100);
    expect(behind).toBe(false);
    // hand calc: 1,000 USDC × 1% = 10 (FEE at C+10); 1,500 USDC × 1% = 15 (YIELD at C+20)
    expect(lpNavDays(store.lpNavDayGroups(POOL))).toEqual([{
      utcDay: '2026-12-06', pnlUsd: 25, unpriced: 0,
      breakdown: { feesUsd: 10, yieldUsd: 15, writedownUsd: 0, otherUsd: 0 },
    }]);
  });

  it('a leg with an index move and no LP token is unpriced, never a silent zero', async () => {
    const store = freshStore();
    const weth: FixLeg = { leg: WETH, decimals: 18, lp: LP_USDC, initIndex: WAD, steps: [{ block: C + 10, index: WAD + WAD / 100n, reason: 4 }], supply: [] };
    const { t } = tracker(store, fixChain([weth]));
    await t.catchUp(C + 100);
    expect(lpNavDays(store.lpNavDayGroups(POOL))).toEqual([{ utcDay: '2026-12-06', pnlUsd: null, unpriced: 1, breakdown: null }]);
  });

  it('a GHO move (registry-less, USD-stable for the LP NAV) gives a non-null BTR day value', async () => {
    const store = freshStore();
    const gho: FixLeg = {
      leg: GHO, decimals: 18, lp: LP_GHO, listedAt: C + 5, initIndex: WAD,
      steps: [{ block: C + 10, index: WAD + WAD / 10_000n, reason: 4 }], supply: [{ block: C + 6, logIndex: 0, value: 6_000n * WAD }],
    };
    const { t } = tracker(store, fixChain([gho]));
    await t.catchUp(C + 100);
    const [day] = lpNavDays(store.lpNavDayGroups(POOL));
    // 6,000 GHO × 0.01% = 0.6 GHO at $1
    expect(day.unpriced).toBe(0);
    expect(day.pnlUsd).toBeCloseTo(0.6, 9);
  });

  it('a leg listed inside the window is seeded at its listing block: its mints count, its pre-listing state does not', async () => {
    const store = freshStore();
    const { t } = tracker(store, fixChain([usdcLeg()]));
    await t.catchUp(C + 100);
    expect(lpNavDays(store.lpNavDayGroups(POOL))[0].pnlUsd).toBe(25);
    expect(store.getMeta('lpnav_cursor')).toBe(String(C + 100));
  });
});

describe('LP NAV tracker, seam at V14−1', () => {
  const usdcAtSeam = (silentIndex?: bigint): FixLeg => ({
    leg: USDC, decimals: 6, lp: LP_USDC, listedAt: C + 5, initIndex: WAD,
    steps: [
      { block: C + 10, index: WAD + WAD / 100n, reason: 4 },
      ...(silentIndex === undefined ? [] : [{ block: V14 - 100, index: silentIndex, event: false }]),
    ],
    supply: [{ block: C + 6, logIndex: 0, value: 1_000_000_000n }],
  });

  it('the walk state equals the chain at V14−1: no note', async () => {
    const store = freshStore();
    const note = vi.fn();
    const { t } = tracker(store, fixChain([usdcAtSeam()]), note);
    await t.catchUp(V14 - 1, 100);
    expect(note.mock.calls.filter((c) => c[0] === 'lp.nav.seam')).toEqual([]);
  });

  it('a chain index the walk did not see: noted, and the stored state takes the chain value', async () => {
    const store = freshStore();
    const note = vi.fn();
    const drifted = WAD + (5n * WAD) / 100n;
    const { t } = tracker(store, fixChain([usdcAtSeam(drifted)]), note);
    await t.catchUp(V14 - 1, 100);
    expect(note.mock.calls.filter((c) => c[0] === 'lp.nav.seam')).toHaveLength(1);
    const usdc = store.lpNavStates(POOL).find((s) => s.leg === USDC);
    expect(usdc?.indexWad).toBe(String(drifted));
  });
});

describe('LP NAV tracker, v14 sampler', () => {
  it('a sampled step with no index change writes no row: only the step that moved the index is counted', async () => {
    const store = freshStore();
    store.applyLpNav([], [], 'lpnav_cursor', String(V14 - 1));
    const leg: FixLeg = {
      leg: USDC, decimals: 6, lp: LP_USDC, listedAt: C + 5, initIndex: WAD,
      steps: [{ block: V14 + 3000, index: WAD + WAD / 1000n, event: false }],
      supply: [{ block: C + 6, logIndex: 0, value: 1_000_000_000n }],
    };
    const swap14 = { eventName: 'Swap14', address: POOL, blockNumber: V14 + 3000, logIndex: 0, args: {} };
    const chain = fixChain([leg], [swap14]);
    // the store has no state yet: the sampler seeds every leg at V14−1 from the chain
    const { t } = tracker(store, chain);
    await t.catchUp(V14 + 20_000, 100);
    const nav = store.lpNavDayGroups(POOL).filter((g) => g.kind === 'nav');
    // 1,000 USDC × 0.1% = 1 USDC; every other sample step is zero and writes no row
    expect(nav.reduce((a, g) => a + g.n, 0)).toBe(1);
    expect(nav.reduce((a, g) => a + g.usd, 0)).toBeCloseTo(1, 9);
  });
});
