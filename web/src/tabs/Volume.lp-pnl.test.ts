import { describe, expect, it } from 'vitest';
import type { DailyVolume } from '@shared';
import { fmtLpPnl, lpPnlWindowUsd } from './Volume';

const day = (utcDay: string, btr: number | null | undefined): DailyVolume => ({
  utcDay,
  partial: false,
  byVenue: {},
  lpPnlNavUsd: btr === undefined ? undefined : { btr, other: null },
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

  it('sums the priced BTR days in the window and skips unpriced ones', () => {
    const days = [day('2026-12-01', 2_000_000), day('2026-12-02', null), day('2026-12-03', 500_000)];
    expect(lpPnlWindowUsd('btr', days)).toBe(2_500_000);
    expect(fmtLpPnl(lpPnlWindowUsd('btr', days))).toBe('$2.50M');
  });

  it('keeps the sign of a negative NAV change', () => {
    expect(fmtLpPnl(lpPnlWindowUsd('btr', [day('2026-12-01', -2_500_000)]))).toBe('−$2.50M');
  });
});
