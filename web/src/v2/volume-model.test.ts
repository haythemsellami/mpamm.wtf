import { afterEach, describe, expect, it } from 'vitest';
import type { DailyVolume, GasResponse, VenueMeta } from '@shared';
import { change, count, local, niceMax, usd } from './format';
import { volumeModel } from './volume-model';

const venue = (id: string): VenueMeta => ({ id, name: id, color: { light: '', dark: '' }, kind: 'amm', role: 'venue' });
const venues = [venue('a'), venue('b')];
const day = (utcDay: string, a: number, b = 0, partial = false): DailyVolume => ({
  utcDay,
  partial,
  byVenue: { a: { usd: a, swaps: 1 }, ...(b ? { b: { usd: b, swaps: 2 } } : {}) },
});

// 1 to 17 Mar with the 5th and 6th missing, as the service leaves out days
// nobody traded. The 12th kept a migration's partial flag; today is the 17th.
const TODAY = '2026-03-17';
const series = [1, 2, 3, 4, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17].map((d) =>
  day(`2026-03-${String(d).padStart(2, '0')}`, d * 10, d > 14 ? 1000 : 0, d === 12 || d === 17),
);

describe('volumeModel', () => {
  it('ends a period with today, quiet days counted, and compares full days alone', () => {
    const m = volumeModel(series, null, venues, 7, TODAY);
    expect(m.today?.utcDay).toBe('2026-03-17');
    expect(m.days.map((x) => x.utcDay.slice(8))).toEqual(['11', '12', '13', '14', '15', '16', '17']);
    // only today is unfinished, whatever flag the 12th kept
    expect(m.buckets('D').map((b) => b.partial)).toEqual([false, false, false, false, false, false, true]);
    // six full days, the 11th to the 16th, against the six on the calendar before
    expect(m.prior?.map((x) => x.utcDay.slice(8))).toEqual(['05', '06', '07', '08', '09', '10']);
    expect(m.ranked.map((x) => [x.venue.id, x.usd, x.swaps, x.full, x.before])).toEqual([
      ['b', 3000, 6, 2000, 0],
      ['a', 980, 7, 810, 340],
    ]);
  });

  it('ends a period today after days nobody traded, with their gas', () => {
    const gas: GasResponse = {
      days: [{ utcDay: '2026-03-18', partial: false, byVenue: { a: { mon: 9, txs: 1 } } }],
      approx: [],
    };
    const m = volumeModel(series, gas, venues, 7, '2026-03-20');
    expect([m.days[0].utcDay, m.days[6].utcDay, m.today?.utcDay]).toEqual(['2026-03-14', '2026-03-20', '2026-03-20']);
    expect(m.sumUsd([m.today!])).toBe(0);
    // the 14th to the 17th traded; the 17th's flag doesn't make it today
    expect(m.ranked.map((x) => [x.venue.id, x.usd, x.gas])).toEqual([
      ['b', 3000, 0],
      ['a', 620, 9],
    ]);
  });

  it('gives no swap count when a day with volume has none', () => {
    const uncounted: DailyVolume = { utcDay: '2026-03-14', partial: false, byVenue: { a: { usd: 5, swaps: 0 }, b: { usd: 0, swaps: 0 } } };
    const m = volumeModel([...series.slice(0, 11), uncounted, ...series.slice(12)], null, venues, 7, TODAY);
    expect(Object.fromEntries(m.ranked.map((x) => [x.venue.id, x.swaps]))).toEqual({ a: null, b: 6 });
  });

  it('compares with nothing when history starts inside the period before', () => {
    const m = volumeModel(series.slice(5), null, venues, 7, TODAY);
    expect(m.days).toHaveLength(7);
    expect(m.prior).toBeNull();
    expect(m.ranked.every((x) => x.before === null)).toBe(true);
  });

  it('marks a venue’s gas ≈ only when the period holds one of its estimated days', () => {
    const gas: GasResponse = {
      days: [
        { utcDay: '2026-03-08', partial: false, byVenue: { a: { mon: 5, txs: 1 }, b: { mon: 3, txs: 1 } }, approx: ['a', 'b'] },
        { utcDay: '2026-03-11', partial: false, byVenue: { a: { mon: 2, txs: 1 }, b: { mon: 1, txs: 1 } }, approx: ['a'] },
        { utcDay: '2026-03-17', partial: true, byVenue: { a: { mon: 100, txs: 1 } } },
      ],
      approx: [],
    };
    const of = (period: 7 | 0) =>
      Object.fromEntries(volumeModel(series, gas, venues, period, TODAY).ranked.map((x) => [x.venue.id, [x.gas, x.gasApprox]]));
    expect(of(7)).toEqual({ a: [102, true], b: [1, false] });
    expect(of(0)).toEqual({ a: [107, true], b: [4, true] });
  });
});

describe('local', () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  it("reads the viewer's clock, over midnight, on a half hour and in summer time", () => {
    const at = (tz: string, iso: string) => {
      process.env.TZ = tz;
      return local(Date.parse(iso));
    };
    expect(at('Asia/Dubai', '2026-12-27T20:33:54Z')).toBe('2026-12-28T00:33:54');
    expect(at('Asia/Kolkata', '2026-12-27T20:33:54Z')).toBe('2026-12-28T02:03:54');
    expect(at('America/New_York', '2026-07-01T02:00:00Z')).toBe('2026-06-30T22:00:00');
    expect(at('America/New_York', '2026-12-01T02:00:00Z')).toBe('2026-11-30T21:00:00');
  });
});

describe('v2 numbers', () => {
  it('rounds into the next unit instead of past it', () => {
    expect([999.4, 999.6, 999_499, 999_600, 15_440_000, 99_960_000, 999_600_000].map(usd)).toEqual([
      '$999',
      '$1k',
      '$999k',
      '$1.00M',
      '$15.4M',
      '$100M',
      '$1.00B',
    ]);
    expect([9_999, 10_000, 999_600].map(count)).toEqual(['9,999', '10k', '1.00M']);
  });

  it('says how volume changed, and "new" after next to none', () => {
    expect([change(294, 100), change(60, 100), change(1200, 100), change(4000, 0.0004), change(0, 0)]).toEqual([
      'up 194%',
      'down 40%',
      'up 12 times',
      'new',
      '',
    ]);
  });

  it('ends an axis at or above the tallest bar', () => {
    expect([11.3e6, 12e6, 12.1e6, 0].map(niceMax)).toEqual([12e6, 12e6, 15e6, 1]);
  });
});
