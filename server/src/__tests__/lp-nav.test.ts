// BTR LP PnL (lp-nav.ts): per-share index change × supply, USD at the interval's
// price, breakdown on pre-v14 IndexUpdated days. The NAV formula is
// dex-evm src/cold/ColdLP.sol:484-486 (NAV = supply × index / WAD); the PnL is its
// change in index only, so supply moves (deposit, withdrawal) drop out.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TOKENS } from '@shared';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VolumeStore, type LpNavIncRow, type LpNavStateRow } from '../db.js';
import { config } from '../config.js';
import { BTR_LP_LEGS, CallPacer, DAY_SEC, LP_NAV_USD_LEGS, LP_NAV_V14_BLOCK, LpNavDaysCache, lpNavDays, marksIn, navIncRaw, incUsd, priceAtTime, walkLpNav, type LpNavGroup } from '../lp-nav.js';
import { preV14Increments } from '../lp-nav-walk.js';

const WAD = 10n ** 18n;
const POOL = '0xbbbbbbbd7060b1ced79c381ead40d73fcb9ae0c6';
const LEG_A = '0x754704bc059f8c67012fed69bc8a327a5aafb603'; // USDC, 6 decimals
const LP_A = '0x00000000000000000000000000000000000000aa';
const USER = '0x00000000000000000000000000000000000000bb';
const ZERO = '0x0000000000000000000000000000000000000000';
const T0 = Date.parse('2026-12-06T00:00:00Z') / 1000;

describe('per-share change (ColdLP.sol:484-486: NAV = supply × index / WAD)', () => {
  it('is supply_{t-1} × Δindex / WAD, in raw token units', () => {
    // 1,000 USDC (1e9 raw) at index 1.00, index moves to 1.01: 10 USDC
    expect(navIncRaw(1_000_000_000n, WAD, WAD + WAD / 100n)).toBe(10_000_000n);
  });

  it('a deposit-only interval (supply up, index unchanged) is 0', () => {
    expect(navIncRaw(1_000_000_000n * 3n, (5n * WAD) / 4n, (5n * WAD) / 4n)).toBe(0n);
  });

  it('a leg with no previous index (not seeded) is 0, never supply × index', () => {
    expect(navIncRaw(1_000_000_000n, 0n, WAD)).toBe(0n);
  });

  it('truncates toward zero, and a fall in index is negative', () => {
    expect(navIncRaw(3n, WAD, WAD + WAD / 2n)).toBe(1n); // 3 × 0.5 = 1.5 → 1
    expect(navIncRaw(1_000_000_000n, WAD, WAD - WAD / 100n)).toBe(-10_000_000n);
  });
});

describe('USD of an increment', () => {
  it('raw × price / 10^decimals; zero raw is zero USD even unpriced', () => {
    expect(incUsd(10_000_000n, 6, 1.5)).toBeCloseTo(15, 9);
    expect(incUsd(0n, 6, null)).toBe(0);
    expect(incUsd(10_000_000n, 6, null)).toBeNull();
  });
});

describe('walkLpNav: supply moves are read at the event that moves the index', () => {
  const seeds = new Map([[LEG_A, { index: WAD, supply: 1_000_000_000n, decimals: 6 }]]);

  it('a deposit before an index move raises the supply that earns it', () => {
    const { incs, state } = walkLpNav([
      { type: 'supply', leg: LEG_A, block: 10, logIndex: 0, delta: 500_000_000n }, // deposit 500 USDC
      { type: 'index', leg: LEG_A, block: 11, logIndex: 0, index: WAD + WAD / 100n, kind: 'fee' },
    ], seeds);
    // 1,500 USDC × 1% = 15 USDC
    expect(incs).toEqual([{ leg: LEG_A, block: 11, logIndex: 0, kind: 'fee', raw: 15_000_000n, decimals: 6 }]);
    expect(state.get(LEG_A)).toEqual({ index: WAD + WAD / 100n, supply: 1_500_000_000n, decimals: 6 });
  });

  it('a deposit-only interval gives 0 PnL: supply up, index unchanged', () => {
    const { incs } = walkLpNav([
      { type: 'supply', leg: LEG_A, block: 5, logIndex: 0, delta: 1_000_000_000n },
      { type: 'index', leg: LEG_A, block: 6, logIndex: 0, index: WAD, kind: 'other' },
    ], seeds);
    expect(incs.map((i) => i.raw)).toEqual([0n]);
  });

  it('a withdrawal before an index move lowers the supply that earns it', () => {
    const { incs } = walkLpNav([
      { type: 'supply', leg: LEG_A, block: 5, logIndex: 0, delta: -500_000_000n },
      { type: 'index', leg: LEG_A, block: 6, logIndex: 0, index: WAD + WAD / 100n, kind: 'yield' },
    ], seeds);
    // 500 USDC × 1% = 5 USDC
    expect(incs[0].raw).toBe(5_000_000n);
  });

  it('an event on a leg with no seed throws: its unit is unknown', () => {
    expect(() => walkLpNav([{ type: 'index', leg: LEG_A, block: 1, logIndex: 0, index: WAD, kind: 'fee' }], new Map())).toThrow(/unseeded/);
  });
});

describe('priceAtTime: a sample is priced at its own time', () => {
  const now = T0 + 10 * DAY_SEC;

  it('a stable leg is $1 at any time', async () => {
    expect(await priceAtTime({ tsSec: T0, nowSec: now, stable: true, live: () => 9, archive: async () => 9 })).toBe(1);
  });

  it('a backfill of a past hour takes that hour from the archive, never the live price', async () => {
    const live = vi.fn(() => 999);
    const hourStart = now - 3 * 3600;
    const px = await priceAtTime({ tsSec: hourStart, nowSec: now, stable: false, live, archive: async () => 1.25 });
    expect(px).toBe(1.25);
    expect(live).not.toHaveBeenCalled();
  });

  it('a sample at most 10 min old takes the live price', async () => {
    expect(await priceAtTime({ tsSec: now - 60, nowSec: now, stable: false, live: () => 1.5, archive: async () => 99 })).toBe(1.5);
  });

  it('a past sample with no archive price is unpriced, not the live price', async () => {
    const live = vi.fn(() => 999);
    expect(await priceAtTime({ tsSec: now - 3600, nowSec: now, stable: false, live, archive: async () => null })).toBeNull();
    expect(live).not.toHaveBeenCalled();
  });

  it('a zero or non-finite price is unpriced', async () => {
    expect(await priceAtTime({ tsSec: now - 60, nowSec: now, stable: false, live: () => 0, archive: async () => 1 })).toBeNull();
    expect(await priceAtTime({ tsSec: now - 3600, nowSec: now, stable: false, live: () => 1, archive: async () => Number.NaN })).toBeNull();
  });
});

describe('lpNavDays: UTC day PnL and breakdown', () => {
  const g = (day: number, kind: LpNavGroup['kind'], usd: number, n = 1, unpriced = 0): LpNavGroup => ({ day, kind, n, usd, unpriced });

  it('a pre-v14 day with IndexUpdated events has the breakdown, which sums to the PnL', () => {
    const days = lpNavDays([g(T0, 'swap', 10), g(T0, 'fee', 2), g(T0, 'yield', 3), g(T0, 'writedown', -1), g(T0, 'other', 0.5)]);
    expect(days).toEqual([{
      utcDay: '2026-12-06', pnlUsd: 14.5, unpriced: 0,
      breakdown: { feesUsd: 12, yieldUsd: 3, writedownUsd: -1, otherUsd: 0.5 },
    }]);
  });

  it('a pre-v14 day with only Swapped LP fees has the breakdown: its swap fees, which sum to the PnL', () => {
    expect(lpNavDays([g(T0, 'swap', 10)])[0]).toEqual({
      utcDay: '2026-12-06', pnlUsd: 10, unpriced: 0, breakdown: { feesUsd: 10, yieldUsd: 0, writedownUsd: 0, otherUsd: 0 },
    });
  });

  it('a v14 day is NAV only', () => {
    expect(lpNavDays([g(T0, 'nav', 7, 40)])).toEqual([{ utcDay: '2026-12-06', pnlUsd: 7, unpriced: 0, breakdown: null }]);
  });

  it('a day that mixes sampled steps into index events is NAV only', () => {
    expect(lpNavDays([g(T0, 'fee', 2), g(T0, 'nav', 1, 3)])[0].breakdown).toBeNull();
  });

  it('an unpriced non-zero increment makes the day null, never a partial number', () => {
    expect(lpNavDays([g(T0, 'fee', 2), g(T0, 'fee', 0, 1, 1)])).toEqual([{ utcDay: '2026-12-06', pnlUsd: null, unpriced: 1, breakdown: null }]);
  });
});

describe('preV14Increments: decoded logs → increments (the tracker and the checks share it)', () => {
  const lpSeed = { index: WAD, supply: 1_000_000_000n, decimals: 6 };
  const iu = (block: number, logIndex: number, index: bigint, reason: number) => ({
    eventName: 'IndexUpdated', address: POOL, blockNumber: block, logIndex, transactionHash: '0x' + '11'.repeat(32),
    args: { token: LEG_A, index, reserves: 0n, liabilities: 1n, reason },
  });
  const swapped = (block: number, logIndex: number, index: bigint) => ({
    eventName: 'Swapped', address: POOL, blockNumber: block, logIndex, transactionHash: '0x' + '22'.repeat(32),
    args: { tokenOut: LEG_A, fees: (2n << 128n) | 1n, outBook: 3n << 128n, outState: (index << 128n) | 4n },
  });
  const mint = (block: number, logIndex: number, value: bigint) => ({
    eventName: 'Transfer', address: LP_A, blockNumber: block, logIndex, args: { from: ZERO, to: USER, value },
  });

  it('a mint, an IndexUpdated FEE and a Swapped index move give one increment each, at the supply then held', () => {
    const { incs, state } = preV14Increments(
      [iu(100, 0, WAD + WAD / 100n, 4), swapped(101, 0, WAD + WAD / 50n)],
      [mint(99, 0, 500_000_000n)],
      new Map([[LP_A, LEG_A]]),
      new Map([[LEG_A, lpSeed]]),
    );
    expect(incs.map((i) => [i.kind, i.raw])).toEqual([
      ['fee', 15_000_000n],    // 1,500 × 1%
      ['swap', 15_000_000n],   // 1,500 × 1%
    ]);
    expect(state.get(LEG_A)).toEqual({ index: WAD + WAD / 50n, supply: 1_500_000_000n, decimals: 6 });
  });

  it('IndexUpdated reasons map to breakdown kinds: YIELD, WRITEDOWN, and DONATE as other', () => {
    const { incs } = preV14Increments(
      [iu(10, 0, WAD, 1), iu(11, 0, WAD, 3), iu(12, 0, WAD, 0)],
      [],
      new Map([[LP_A, LEG_A]]),
      new Map([[LEG_A, lpSeed]]),
    );
    expect(incs.map((i) => i.kind)).toEqual(['yield', 'writedown', 'other']);
  });
});

describe('the five BTR legs outside the registry: $1 for the LP NAV only', () => {
  const FIVE: Record<string, string> = {
    GHO: '0xfc421ad3c883bf9e7c4f42de845c4e4405799e73',
    MUSD: '0xaca92e438df0b2401ff60da7e4337b687a2435da',
    SYRUPUSDC: '0xab6e5a0c3799d020c790d34f7b2c02639e238af7',
    USDAT: '0x0bb150dfa86ea5d7742f07fefcd8e8eda81d64ef',
    USDE: '0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34',
  };

  it('each is a BTR pool leg in the LP NAV $1 set', () => {
    for (const [key, addr] of Object.entries(FIVE)) {
      expect(BTR_LP_LEGS.some((l) => l.leg === addr), key).toBe(true);
      expect(LP_NAV_USD_LEGS.has(addr), key).toBe(true);
    }
  });

  it('none is a registry stable, so no venue gating changes (the flag is global)', () => {
    for (const [key, addr] of Object.entries(FIVE)) {
      expect(Object.values(TOKENS).some((t) => t.address.toLowerCase() === addr && t.stable), key).toBe(false);
    }
  });
});

describe('LpNavDaysCache: recomputed only when the cursor moves', () => {
  it('reads the store once per cursor value', () => {
    const cache = new LpNavDaysCache();
    let loads = 0;
    const load = () => { loads++; return [{ day: T0, kind: 'fee' as const, n: 1, usd: 2, unpriced: 0 }]; };
    cache.get('100', load);
    cache.get('100', load);
    expect(loads).toBe(1);
    expect(cache.get('200', load)[0].pnlUsd).toBe(2);
    expect(loads).toBe(2);
  });
});

describe('LP_NAV_METRIC is opt-in', () => {
  it('the tracker is off unless LP_NAV_METRIC=on', () => {
    expect(config.lpNavMetric).toBe(false);
  });
});

describe('BTR leg list', () => {
  it('has the 13 pool legs, each once, with a 20-byte address', () => {
    expect(BTR_LP_LEGS).toHaveLength(13);
    expect(new Set(BTR_LP_LEGS.map((l) => l.leg)).size).toBe(13);
    for (const l of BTR_LP_LEGS) expect(l.leg).toMatch(/^0x[0-9a-f]{40}$/);
  });
});

describe('CallPacer and marks', () => {
  it('spaces slots by the minimum gap, with an injected clock', async () => {
    let now = 0;
    const waits: number[] = [];
    const pacer = new CallPacer(200, () => now, async (ms) => { waits.push(ms); now += ms; });
    for (let i = 0; i < 4; i++) await pacer.slot();
    expect(waits).toEqual([200, 200, 200]);
    expect(now).toBe(600);
  });

  it('lists every multiple of the step in range, inclusive', () => {
    expect(marksIn(3599, 10_800, 3600)).toEqual([3600, 7200, 10800]);
    expect(LP_NAV_V14_BLOCK).toBe(128_886_293);
  });
});

const paths: string[] = [];
afterEach(() => {
  for (const path of paths.splice(0)) {
    for (const suffix of ['', '-wal', '-shm']) {
      try { unlinkSync(`${path}${suffix}`); } catch { /* already removed */ }
    }
  }
});

describe('store: increments are idempotent and commit with the cursor', () => {
  const fresh = () => {
    const path = join(tmpdir(), `lp-nav-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    paths.push(path);
    return new VolumeStore(path);
  };
  const inc = (block: number, logIndex: number, kind: LpNavIncRow['kind'], usd: number | null, ts = T0): LpNavIncRow => ({
    pool: POOL, leg: LEG_A, block, logIndex, ts, kind, raw: '10000000', usd,
  });
  const state: LpNavStateRow = { pool: POOL, leg: LEG_A, block: 100, indexWad: String(WAD), supply: String(1000n * WAD), decimals: 6, lpToken: LP_A };

  it('re-applying the same rows inserts nothing new and moves the cursor', () => {
    const store = fresh();
    store.applyLpNav([inc(100, 0, 'fee', 10)], [state], 'lpnav_cursor', '100');
    store.applyLpNav([inc(100, 0, 'fee', 10), inc(101, 0, 'swap', 5)], [state], 'lpnav_cursor', '200');
    const days = lpNavDays(store.lpNavDayGroups(POOL));
    expect(days).toEqual([{ utcDay: '2026-12-06', pnlUsd: 15, unpriced: 0, breakdown: { feesUsd: 15, yieldUsd: 0, writedownUsd: 0, otherUsd: 0 } }]);
    expect(store.getMeta('lpnav_cursor')).toBe('200');
    expect(store.lpNavStates(POOL)).toHaveLength(1);
  });

  it('an unpriced non-zero increment keeps its day null', () => {
    const store = fresh();
    store.applyLpNav([inc(100, 0, 'nav', 10), inc(101, 0, 'nav', null)], [state], 'lpnav_cursor', '101');
    expect(lpNavDays(store.lpNavDayGroups(POOL))[0]).toMatchObject({ pnlUsd: null, unpriced: 1 });
  });

  it('days split at the UTC midnight of each increment\'s own time', () => {
    const store = fresh();
    store.applyLpNav([inc(100, 0, 'nav', 1, T0), inc(200, 0, 'nav', 2, T0 + DAY_SEC)], [state], 'lpnav_cursor', '200');
    expect(lpNavDays(store.lpNavDayGroups(POOL)).map((d) => [d.utcDay, d.pnlUsd])).toEqual([['2026-12-06', 1], ['2026-12-07', 2]]);
  });
});
