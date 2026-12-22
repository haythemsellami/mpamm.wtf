import { describe, expect, it } from 'vitest';
import type { GasDay, GasResponse } from '@shared';
import { mergeGasDay } from './store';

const day = (utcDay: string, venues: Record<string, number>, approx?: string[], partial = false): GasDay => ({
  utcDay,
  byVenue: Object.fromEntries(Object.entries(venues).map(([venue, mon]) => [venue, { mon, txs: 1 }])),
  partial,
  ...(approx ? { approx } : {}),
});

describe('mergeGasDay', () => {
  it("replaces today's day in place and leaves the series it was given untouched", () => {
    const prev: GasResponse = {
      days: [day('2026-11-27', { poe: 9 }, ['poe']), day('2026-11-28', { poe: 1 }, undefined, true)],
      approx: [],
      exactFromUtc: '2026-11-28',
    };
    const before = structuredClone(prev);
    expect(mergeGasDay(prev, day('2026-11-28', { poe: 2 }, undefined, true))).toEqual({
      days: [day('2026-11-27', { poe: 9 }, ['poe']), day('2026-11-28', { poe: 2 }, undefined, true)],
      approx: [],
      exactFromUtc: '2026-11-28',
    });
    expect(prev).toEqual(before);
  });

  it('opens the next day at UTC midnight, closing yesterday, while exact gas still begins where it began', () => {
    const prev: GasResponse = {
      days: [day('2026-11-27', { poe: 9 }, ['poe']), day('2026-11-28', { poe: 1 }, undefined, true)],
      approx: [],
      exactFromUtc: '2026-11-28',
    };
    const next = mergeGasDay(prev, day('2026-11-29', { poe: 0.5 }, undefined, true));
    expect(next.days.map((d) => [d.utcDay, d.partial])).toEqual([
      ['2026-11-27', false],
      ['2026-11-28', false],
      ['2026-11-29', true],
    ]);
    expect([next.exactFromUtc, next.approx]).toEqual(['2026-11-28', []]);
  });

  it('marks where exact gas begins once a day follows the cutover, and lists a venue until its own exact day', () => {
    // Today is the mixed cutover day: nothing follows it, poe's figure is not exact.
    let g: GasResponse = {
      days: [day('2026-11-26', { metric: 4, poe: 9 }, ['metric', 'poe']), day('2026-11-27', { metric: 2, poe: 3 }, ['poe'], true)],
      approx: ['poe'],
    };
    g = mergeGasDay(g, day('2026-11-28', { metric: 0.1 }, undefined, true));
    expect([g.exactFromUtc, g.approx]).toEqual(['2026-11-28', ['poe']]);
    g = mergeGasDay(g, day('2026-11-28', { metric: 0.1, poe: 0.2 }, undefined, true));
    expect([g.exactFromUtc, g.approx]).toEqual(['2026-11-28', []]);
    // the service's marks for the same days (`GasResponse::recompute_meta`)
    expect(g).toEqual({ days: g.days, approx: [], exactFromUtc: '2026-11-28' });
  });

  it('keeps the dates in order and the list of a series without per-day marks', () => {
    const legacy: GasResponse = { days: [day('2026-11-26', { poe: 8 }), day('2026-11-28', { poe: 9 }, undefined, true)], approx: ['poe'] };
    const next = mergeGasDay(legacy, day('2026-11-27', { poe: 1 }));
    expect(next.days.map((d) => d.utcDay)).toEqual(['2026-11-26', '2026-11-27', '2026-11-28']);
    expect(next).toMatchObject({ approx: ['poe'] });
    expect(next.exactFromUtc).toBeUndefined();
  });
});
