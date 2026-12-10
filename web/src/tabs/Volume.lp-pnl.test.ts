import { describe, expect, it } from 'vitest';
import type { DailyVolume } from '@shared';
import { fmtLpBreakdown, fmtLpPnl, fmtLpPnlWindow, LP_PNL_NOTE, lpBreakdownWindow, lpPnlUnpricedDays, lpPnlWindowUsd } from './Volume';

const day = (utcDay: string, btr: number | null | undefined, breakdown: { feesUsd: number; yieldUsd: number; writedownUsd: number; otherUsd: number } | null = null): DailyVolume => ({
  utcDay,
  partial: false,
  byVenue: {},
  lpPnlNavUsd: btr === undefined ? undefined : { btr, other: null },
  lpPnlBreakdownUsd: { btr: breakdown, other: null },
});

describe('LP PnL (NAV) column — BTR only', () => {
  it('a non-BTR venue has no LP PnL cell, even on a day BTR is priced', () => {
    const days = [day('2026-12-01', 500_000)];
    expect(lpPnlWindowUsd('other', days)).toBeNull();
    expect(fmtLpPnl(lpPnlWindowUsd('other', days))).toBe('—');
  });

  it('BTR with lpPnlNavUsd.btr = null shows an em dash, never 0', () => {
    expect(fmtLpPnl(lpPnlWindowUsd('btr', [day('2026-12-01', null)]))).toBe('—');
  });

  it('a day with no lpPnlNavUsd field at all shows an em dash', () => {
    expect(fmtLpPnl(lpPnlWindowUsd('btr', [day('2026-12-01', undefined)]))).toBe('—');
  });

  it('sums the BTR days when every one in the window is priced', () => {
    const days = [day('2026-12-01', 2_000_000), day('2026-12-03', 500_000)];
    expect(lpPnlWindowUsd('btr', days)).toBe(2_500_000);
    expect(fmtLpPnlWindow('btr', days)).toBe('$2.50M');
  });

  it('a window with an unpriced BTR day has no total: the cell shows the count, never a partial sum', () => {
    const days = [day('2026-12-01', 2_000_000), day('2026-12-02', null), day('2026-12-03', 500_000)];
    expect(lpPnlWindowUsd('btr', days)).toBeNull();
    expect(lpPnlUnpricedDays('btr', days)).toBe(1);
    expect(fmtLpPnlWindow('btr', days)).toBe('— · 1 day unpriced');
    expect(fmtLpPnlWindow('btr', [day('2026-12-02', null), day('2026-12-03', null)])).toBe('— · 2 days unpriced');
  });

  it('a day with no LP row at all is not an unpriced day', () => {
    const days = [day('2026-12-01', 2_000_000), day('2026-12-02', undefined)];
    expect(lpPnlUnpricedDays('btr', days)).toBe(0);
    expect(fmtLpPnlWindow('btr', days)).toBe('$2.00M');
  });

  it('keeps the sign of a negative NAV change', () => {
    expect(fmtLpPnl(lpPnlWindowUsd('btr', [day('2026-12-01', -2_500_000)]))).toBe('−$2.50M');
  });
});

describe('LP PnL breakdown: only where the server has one', () => {
  const bd = { feesUsd: 2_000_000, yieldUsd: 500_000, writedownUsd: -250_000, otherUsd: 0 };

  it('a window with no breakdown day has no breakdown line', () => {
    expect(fmtLpBreakdown(lpBreakdownWindow([day('2026-12-01', 1_000_000)]))).toBeNull();
    expect(lpBreakdownWindow([day('2026-12-01', 1_000_000)])).toBeNull();
  });

  it('sums the breakdown days only, and formats the parts with their sign', () => {
    const days = [day('2026-12-01', 2_250_000, bd), day('2026-12-02', 1_000_000)];
    const b = lpBreakdownWindow(days);
    expect(b).toEqual({ days: 1, feesUsd: 2_000_000, yieldUsd: 500_000, writedownUsd: -250_000, otherUsd: 0 });
    expect(fmtLpBreakdown(b)).toBe('Breakdown, 1 pre-v14 day with index events: fees $2.00M · yield $500k · writedown −$250k · other $0k');
  });

  it('the legend names every breakdown part the line shows, and says NAV only elsewhere', () => {
    for (const word of ['fees', 'yield', 'writedown', 'other', 'NAV only']) expect(LP_PNL_NOTE).toContain(word);
  });
});
