import { describe, expect, it } from 'vitest';
import type { LeaderboardGroupRow, LeaderboardResponse, VenueMeta } from '@shared';
import { bps, gain, money } from './format';
import { aheadText, overTime, venueSide, type Row } from './leaderboard-model';
import { spread } from './ui';

const venue = (id: string, name: string): VenueMeta => ({ id, name, color: { light: '', dark: '' }, kind: 'amm', role: 'venue' });
const venues = { a: venue('a', 'Alpha'), b: venue('b', 'Beta') };
const row = (key: string, pnl: number, extra: Partial<LeaderboardGroupRow> = {}): LeaderboardGroupRow => ({
  key,
  vol: 20_000,
  swaps: 3,
  p5: -9,
  p25: -4,
  p50: 1,
  p75: 5,
  p95: 30,
  pnl,
  spark: [2, pnl],
  ...extra,
});
const lb: LeaderboardResponse = {
  days: 30,
  generatedAt: 0,
  totalFills: 6,
  groups: {
    protocol: { '0': [row('a', 10), row('b', -4)], '4': [row('b', 6)] },
    pool: {
      '0': [
        row('lob 0x3F9adE12', 1, { venueId: 'a', market: 'MON/USDC' }),
        row('beta 0x5520385bcd', 1, { venueId: 'b' }),
        row('mystery 7', 1),
      ],
    },
    to: {},
    category: { '0': [row('direct', 1), row('CEX/DEX', 1)] },
  },
  topSwaps: {},
  outliers: [],
};

describe('venueSide', () => {
  it('turns the trader’s signs into the venue’s, percentiles reversed', () => {
    expect(venueSide(lb, 'protocol', 0, venues)[0]).toMatchObject({
      name: 'Alpha',
      p5: -30,
      p25: -5,
      p50: -1,
      p75: 4,
      p95: 9,
      pnl: -10,
      avg: -5, // $10 lost on $20,000
      spark: [-2, -10],
    });
  });

  it('names pools by venue and market, or address, and the rest by what they are', () => {
    const names = (g: 'pool' | 'category') => venueSide(lb, g, 0, venues).map((r) => [r.name, r.pool]);
    expect(names('pool')).toEqual([
      ['Alpha', 'MON/USDC'],
      ['Beta', '0x552038'],
      ['mystery 7', ''],
    ]);
    expect(names('category')).toEqual([
      ['Direct', ''],
      ['CEX/DEX', ''],
    ]);
  });

  it('has nothing, not zero, at a moment no trade has reached', () => {
    expect(overTime(lb, 'protocol', 'b', venues)).toEqual([4, null, null, null, -6]);
    expect(overTime(lb, 'protocol', 'a', venues)).toEqual([-10, null, null, null, null]);
  });
});

describe('aheadText', () => {
  const at = (...pnl: number[]) => pnl.map((x, i) => ({ key: `v${i}`, name: `V${i}`, pnl: x }) as Row);
  it('says who was ahead, and who still was', () => {
    expect(aheadText(at(5, -1), at(2, -1))).toMatch(/^Only V0 was ahead .* and it still was a minute later\.$/);
    expect(aheadText(at(5, -1), at(-2, 1))).toMatch(/^1 of 2 venues was ahead .* A minute later, only V1 was\.$/);
    expect(aheadText(at(5, 1), at(-2, -1))).toMatch(/^All 2 venues were ahead .* A minute later, none were\.$/);
    expect(aheadText(at(-5, -1), at(2, 1))).toMatch(/^No venue was ahead .* A minute later, 2 were\.$/);
  });
});

describe('gains', () => {
  it('keeps the sign apart from the size', () => {
    expect([6350.2, -9999.6, -302.4, -99.996, -6.291, 0.004].map(gain)).toEqual(['+$6,350', '−$10k', '−$302', '−$100', '−$6.29', 'even']);
    expect(money(-12)).toBe('$12.00');
    expect([7.34, -99.96, -0.79].map((x) => bps(x))).toEqual(['+7.3', '−100', '−0.8']);
  });
});

describe('spread', () => {
  it('keeps labels apart and inside the plot, in the order their lines end', () => {
    const ys = (list: number[]) =>
      spread(
        list.map((y, id) => ({ id, y })),
        10,
      ).map((l) => [l.id, l.y]);
    expect(ys([50, 48, 10])).toEqual([
      [2, 10],
      [1, 48],
      [0, 58],
    ]);
    expect(ys([99, 95, 20])).toEqual([
      [2, 20],
      [1, 90],
      [0, 100],
    ]);
  });
});
