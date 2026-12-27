import { describe, expect, it } from 'vitest';
import type { Fill } from '@shared';
import { atMarket, biggestGaps, got, markout, settled, summary, via } from './markouts-model';

const NOW = Date.parse('2026-12-27T12:00:00Z');
let n = 0;
const fill = (usd: number, markoutsBps: (number | null)[], extra: Partial<Fill> = {}): Fill => ({
  id: `f${n++}`,
  venueId: 'a',
  market: 'MON/USDC',
  side: 'buy',
  category: 'UNKNOWN',
  usd,
  baseAmount: usd * 100,
  execPx: 0.01,
  txHash: '0x',
  to: '',
  pool: '',
  blockNumber: n,
  ts: NOW - 10_000,
  markoutsBps,
  ...extra,
});

describe('summary', () => {
  it('weighs the average by size, and leaves out trades with no result yet', () => {
    const s = summary([fill(9000, [10, null]), fill(1000, [-30, 5]), fill(500, [0, null]), fill(70_000, [null, null])], 0);
    expect(s).toMatchObject({ usd: 10_500, net: 6, median: 0, ahead: 2 / 3 });
    expect(s.average).toBeCloseTo((6 / 10_500) * 1e4);
    expect(summary([fill(9000, [10, null]), fill(1000, [-30, 5])], 0).median).toBe(-10);
    expect(summary([fill(1, [null])], 0)).toMatchObject({ usd: 0, net: 0, average: null, median: null, ahead: null });
  });

  it('takes no result from an approximate price', () => {
    const f = fill(100, [50], { pxApprox: true });
    expect([markout(f, 0), got(f, 0), summary([f], 0).fills.length]).toEqual([null, 0, 0]);
  });
});

describe('atMarket', () => {
  it('a buyer ahead paid less than the market, a seller ahead got more', () => {
    expect(atMarket(fill(1000, [20]))).toBeCloseTo(1002);
    expect(atMarket(fill(1000, [20], { side: 'sell' }))).toBeCloseTo(998);
    expect(atMarket(fill(1000, [null, 4]))).toBeNull();
  });
});

describe('biggestGaps', () => {
  it('ranks by dollars either way, takes the live copy, and drops what is over a day old', () => {
    const small = fill(100, [500]), // $5
      loss = fill(10_000, [-20]), // $20 behind
      old = fill(1e6, [100], { ts: NOW - 86_400_001 }),
      pending = fill(1e6, [null]);
    const live = { ...small, markoutsBps: [3000] }; // $30
    expect(biggestGaps([loss, small, old], [live, pending], NOW)).toEqual([live, loss]);
  });
});

describe('a trade', () => {
  it('waits for its results a minute and a half, then has none', () => {
    expect([89_000, 91_000].map((age) => settled(fill(1, [null], { ts: NOW - age }), NOW))).toEqual([false, true]);
  });
  it('says what it came through', () => {
    expect(via(fill(1, [], { category: 'MEV', router: 'FastLane' }))).toBe('MEV, FastLane');
    expect(via(fill(1, [], { category: 'ROUTER', router: 'Relay' }))).toBe('Relay');
    expect(via(fill(1, [], { category: 'DIRECT' }))).toBe('Direct');
  });
});
