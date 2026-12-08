// BTR LP PnL as NAV change (lp-nav.ts). The NAV formula is dex-evm
// src/cold/ColdLP.sol:484-486 (the LP face: lp = totalSupply × index / WAD);
// :497 is the IndexUpdated emit that moves the index.
import { afterEach, describe, expect, it } from 'vitest';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VolumeStore, type LpNavSampleRow, type LpNavStateRow } from '../db.js';
import { CallPacer, DAY_SEC, LP_NAV_V14_BLOCK, marksIn, navDays, navRaw, navUsdOf, type NavRow } from '../lp-nav.js';

const WAD = 10n ** 18n;
const LEG_A = '0x754704bc059f8c67012fed69bc8a327a5aafb603'; // 6 decimals
const LEG_B = '0xee8c0e9f1bffb4eb878d8f15f368a02a35481242'; // 18 decimals
const T0 = Date.parse('2026-12-06T00:00:00Z') / 1000;
const POOL = '0xbbbbbbbd7060b1ced79c381ead40d73fcb9ae0c6';

describe('NAV formula (ColdLP.sol:484-486)', () => {
  it('is supply × index / WAD, floored', () => {
    // 1,000 shares at index 1.25 WAD → 1,250 token units
    expect(navRaw(1_000n * WAD, (5n * WAD) / 4n)).toBe(1_250n * WAD);
    // floor: 3 wei × 0.5 WAD / WAD = 1 (1.5 floored)
    expect(navRaw(3n, WAD / 2n)).toBe(1n);
    expect(navRaw(0n, 2n * WAD)).toBe(0n);
  });

  it('an empty leg is worth 0 even unpriced; a held leg without a price is undefined', () => {
    expect(navUsdOf({ raw: 0n, decimals: 6, px: null })).toBe(0);
    expect(navUsdOf({ raw: 2_000_000n, decimals: 6, px: null })).toBeUndefined();
    expect(navUsdOf({ raw: 2_000_000n, decimals: 6, px: 1.5 })).toBeCloseTo(3, 9);
  });
});

const row = (leg: string, ts: number, raw: bigint, decimals: number, px: number | null): NavRow => ({ leg, ts, block: 1, raw, decimals, px });

describe('navDays: UTC day PnL from the midnight rows', () => {
  it('sums Δ USD NAV over legs, price moves included', () => {
    const rows: NavRow[] = [
      row(LEG_A, T0, 1_000_000_000n, 6, 1),            // 1,000 USDC at $1
      row(LEG_B, T0, 2n * WAD, 18, 2000),             // 2 WETH at $2,000
      row(LEG_A, T0 + DAY_SEC, 1_010_000_000n, 6, 1),  // +10 USDC index growth
      row(LEG_B, T0 + DAY_SEC, 2n * WAD, 18, 2100),   // price +$100 on 2 WETH = +$200
    ];
    const days = navDays(rows);
    expect(days).toEqual([{ utcDay: '2026-12-06', pnlUsd: 10 + 200, unpriced: 0 }]);
  });

  it('a leg with no opening row had no state yet: NAV 0 there', () => {
    const rows = [
      row(LEG_A, T0, 1_000_000n, 6, 1),
      row(LEG_A, T0 + DAY_SEC, 1_000_000n, 6, 1),
      row(LEG_B, T0 + DAY_SEC, WAD, 18, 3000), // listed during the day
    ];
    expect(navDays(rows)).toEqual([{ utcDay: '2026-12-06', pnlUsd: 3000, unpriced: 0 }]);
  });

  it('an unpriced value makes the day null, never a silent undercount', () => {
    const rows = [
      row(LEG_A, T0, 1_000_000n, 6, 1),
      row(LEG_B, T0, WAD, 18, null),
      row(LEG_A, T0 + DAY_SEC, 2_000_000n, 6, 1),
      row(LEG_B, T0 + DAY_SEC, WAD, 18, 2000),
    ];
    expect(navDays(rows)).toEqual([{ utcDay: '2026-12-06', pnlUsd: null, unpriced: 1 }]);
  });

  it('a missing closing row for a leg that held value is unpriced; days need both midnights', () => {
    const rows = [
      row(LEG_A, T0, 1_000_000n, 6, 1),
      row(LEG_B, T0, WAD, 18, 2000),
      row(LEG_A, T0 + DAY_SEC, 1_000_000n, 6, 1),
      // a day with a gap (no midnight at T0+2d) is not emitted
      row(LEG_A, T0 + 3 * DAY_SEC, 1_000_000n, 6, 1),
    ];
    const days = navDays(rows);
    expect(days.map((d) => d.utcDay)).toEqual(['2026-12-06']);
    expect(days[0].pnlUsd).toBeNull();
    expect(days[0].unpriced).toBe(1);
  });

  it('ignores non-midnight rows', () => {
    expect(navDays([row(LEG_A, T0 + 3600, 1n, 6, 1)])).toEqual([]);
  });
});

describe('CallPacer: sampler rate limit', () => {
  it('spaces slots by the minimum gap, with an injected clock', async () => {
    let now = 0;
    const waits: number[] = [];
    const pacer = new CallPacer(200, () => now, async (ms) => { waits.push(ms); now += ms; });
    for (let i = 0; i < 4; i++) await pacer.slot();
    // a burst of four: the first goes at once, then one every 200 ms
    expect(waits).toEqual([200, 200, 200]);
    expect(now).toBe(600);
  });

  it('a call after a quiet spell is not delayed', async () => {
    let now = 0;
    const waits: number[] = [];
    const pacer = new CallPacer(200, () => now, async (ms) => { waits.push(ms); now += ms; });
    await pacer.slot();
    now = 10_000;
    await pacer.slot();
    expect(waits).toEqual([]);
  });
});

describe('hour and midnight marks', () => {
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

describe('store: LP NAV rows are idempotent and commit with the cursor', () => {
  const fresh = () => {
    const path = join(tmpdir(), `lp-nav-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    paths.push(path);
    return new VolumeStore(path);
  };
  const sample = (ts: number, px: number | null = 1): LpNavSampleRow => ({
    pool: POOL, leg: LEG_A, ts, block: 100, src: 'boundary', indexWad: String(WAD), supply: String(1000n * WAD), decimals: 6, px,
  });
  const state: LpNavStateRow = { pool: POOL, leg: LEG_A, block: 100, indexWad: String(WAD), supply: String(1000n * WAD), decimals: 6, lpToken: '0x00000000000000000000000000000000000000aa' };

  it('re-applying the same range does not duplicate samples and moves the cursor', () => {
    const store = fresh();
    store.applyLpNav([sample(T0)], [state], 'lpnav_cursor', '100');
    store.applyLpNav([sample(T0), sample(T0 + DAY_SEC)], [state], 'lpnav_cursor', '200');
    const mids = store.lpNavMidnights(POOL);
    expect(mids.map((m) => m.ts)).toEqual([T0, T0 + DAY_SEC]);
    expect(store.getMeta('lpnav_cursor')).toBe('200');
    expect(store.lpNavStates(POOL)).toHaveLength(1);
  });

  it('keeps an unpriced sample as px null, not zero', () => {
    const store = fresh();
    store.applyLpNav([sample(T0, null)], [state], 'lpnav_cursor', '100');
    expect(store.lpNavMidnights(POOL)[0].px).toBeNull();
  });

  it('the day series is navDays over the stored midnights', () => {
    const store = fresh();
    store.applyLpNav([sample(T0, 1), sample(T0 + DAY_SEC, 1)], [state], 'lpnav_cursor', '100');
    const rows: NavRow[] = store.lpNavMidnights(POOL).map((r) => ({ leg: r.leg, ts: r.ts, block: r.block, raw: BigInt(r.supply) * BigInt(r.indexWad) / WAD, decimals: r.decimals, px: r.px }));
    expect(navDays(rows)).toEqual([{ utcDay: '2026-12-06', pnlUsd: 0, unpriced: 0 }]);
  });
});
