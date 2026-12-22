import { describe, expect, it } from 'vitest';
import type { DailyVolume, GasDay, GasResponse } from '@shared';
import { bucketDays, burnApprox, exactFromAt, exactTag } from './volume-buckets';

const days = (from: string, count: number): DailyVolume[] => {
  const t0 = Date.parse(from + 'T00:00:00Z');
  return Array.from({ length: count }, (_, i) => ({
    utcDay: new Date(t0 + i * 86_400_000).toISOString().slice(0, 10),
    byVenue: {},
    partial: false,
  }));
};

// 2026-11-16 (a Monday) → 2026-12-13: estimates through Fri 11-27, exact from
// Sat 11-28 (inside the week of 11-23 and inside November).
const series = days('2026-11-16', 28);
const gasDay = (utcDay: string, byVenue: Record<string, number>, approx?: string[]): GasDay => ({
  utcDay,
  partial: false,
  approx,
  byVenue: Object.fromEntries(Object.entries(byVenue).map(([v, mon]) => [v, { mon, txs: 1 }])),
});
const cutover: GasResponse = {
  days: series.map(({ utcDay }) =>
    utcDay < '2026-11-28' ? gasDay(utcDay, { poe: 5, metric: 2 }, ['metric', 'poe']) : gasDay(utcDay, { poe: 4, metric: 1 }),
  ),
  approx: [],
  exactFromUtc: '2026-11-28',
};
const marked = (gas: GasResponse | null, gran: string, vid = 'poe') => {
  const approxIn = burnApprox(gas);
  return bucketDays(series, gran).map((b) => `${b.iso0} ${approxIn(b, vid) ? '≈' : '='}`);
};

describe('burnApprox', () => {
  it('marks estimated days only, never the exact days after the cutover', () => {
    const d = marked(cutover, 'D');
    expect(d.slice(10, 14)).toEqual(['2026-11-26 ≈', '2026-11-27 ≈', '2026-11-28 =', '2026-11-29 =']);
    expect(d.filter((x) => x.endsWith('≈'))).toHaveLength(12);
  });

  it('marks a week or month bucket that reaches back across the cutover', () => {
    expect(marked(cutover, 'W')).toEqual(['2026-11-16 ≈', '2026-11-23 ≈', '2026-11-30 =', '2026-12-07 =']);
    expect(marked(cutover, 'M')).toEqual(['2026-11-16 ≈', '2026-12-01 =']);
  });

  it("ignores an estimate with no burn, and another venue's estimate on the same day", () => {
    const gas: GasResponse = {
      ...cutover,
      days: cutover.days.map((g) =>
        g.utcDay === '2026-11-27'
          ? gasDay(g.utcDay, { poe: 0, metric: 2 }, ['metric', 'poe'])
          : g.utcDay === '2026-11-30'
            ? gasDay(g.utcDay, { poe: 4, metric: 1 }, ['metric'])
            : g,
      ),
    };
    const d = marked(gas, 'D');
    expect(d.slice(11, 15)).toEqual(['2026-11-27 =', '2026-11-28 =', '2026-11-29 =', '2026-11-30 =']);
    expect(marked(gas, 'D', 'metric').slice(14, 16)).toEqual(['2026-11-30 ≈', '2026-12-01 =']);
  });

  /** an exact recount of one day before the cutover leaves that day's list
   *  out, and the venue's latest (estimated) day puts it in the venue-wide
   *  list: the recounted day must still read exact. */
  it('keeps a recounted day exact although the venue-wide list names its venue', () => {
    const gas: GasResponse = {
      days: [
        gasDay('2026-11-16', { clober: 3 }, ['clober']),
        gasDay('2026-11-17', { clober: 3 }),
        gasDay('2026-11-18', { clober: 3 }, ['clober']),
      ],
      approx: ['clober'],
    };
    expect(marked(gas, 'D', 'clober').slice(0, 3)).toEqual(['2026-11-16 ≈', '2026-11-17 =', '2026-11-18 ≈']);
  });

  it('marks every day of a venue on the venue-wide list when no day carries marks', () => {
    const legacy: GasResponse = { days: cutover.days.map(({ approx: _, ...g }) => g), approx: ['poe'] };
    expect(marked(legacy, 'D').every((x) => x.endsWith('≈'))).toBe(true);
    expect(marked(legacy, 'D', 'metric').some((x) => x.endsWith('≈'))).toBe(false);
    expect(marked({ days: legacy.days, approx: [] }, 'W').some((x) => x.endsWith('≈'))).toBe(false);
    expect(marked(null, 'D').some((x) => x.endsWith('≈'))).toBe(false);
  });
});

describe('exactFromAt', () => {
  it('puts a cutover on a bucket edge at that bucket, and inside a week or month between its days', () => {
    expect(exactFromAt(bucketDays(series, 'D'), '2026-11-28')).toBe(12);
    // Mon 11-23 … Sun 11-29: five estimated days, then exact.
    expect(exactFromAt(bucketDays(series, 'W'), '2026-11-28')).toBeCloseTo(1 + 5 / 7);
    expect(exactFromAt(bucketDays(series, 'W'), '2026-11-30')).toBe(2);
    expect(exactFromAt(bucketDays(series, 'M'), '2026-11-28')).toBeCloseTo(12 / 15);
    expect(exactFromAt(bucketDays(series, 'M'), '2026-12-01')).toBe(1);
  });

  it('places a cutover on a dormant day at the next recorded day', () => {
    const sparse = series.filter((x) => x.utcDay !== '2026-11-28' && x.utcDay !== '2026-11-29');
    expect(exactFromAt(bucketDays(sparse, 'D'), '2026-11-28')).toBe(12);
    expect(exactFromAt(bucketDays(sparse, 'W'), '2026-11-28')).toBe(2);
  });

  it('draws nothing unless the window holds days on both sides', () => {
    const exactOnly = bucketDays(series.slice(12), 'D');
    expect(exactOnly[0].iso0).toBe('2026-11-28');
    expect(exactFromAt(exactOnly, '2026-11-28')).toBeNull();
    expect(exactFromAt(bucketDays(series.slice(0, 12), 'W'), '2026-11-28')).toBeNull();
    expect(exactFromAt(bucketDays(series, 'D'), undefined)).toBeNull();
    expect(exactFromAt([], '2026-11-28')).toBeNull();
    expect(exactFromAt(bucketDays(series.slice(11, 13), 'D'), '2026-11-28')).toBe(1);
  });
});

describe('exactTag', () => {
  it('names the first exact day by month and day', () => {
    expect(exactTag('2026-11-28')).toBe('EXACT · NOV 28 →');
    expect(exactTag('2027-01-05')).toBe('EXACT · JAN 5 →');
    expect(exactTag('2026-12-31')).toBe('EXACT · DEC 31 →');
  });
});
