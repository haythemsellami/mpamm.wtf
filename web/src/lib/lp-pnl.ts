import type { DailyVolume } from '@shared';

/** Whether any venue reports LP PnL on any day (the column shows only then). */
export function hasLpPnl(days: DailyVolume[]): boolean {
  return days.some((x) => Object.values(x.byVenue).some((v) => v.lpPnlUsd != null));
}

/** A venue's LP PnL summed over `days`; null when it reported none of them. */
export function lpPnlOf(days: DailyVolume[], venueId: string): number | null {
  let total: number | null = null;
  for (const x of days) {
    const p = x.byVenue[venueId]?.lpPnlUsd;
    if (p != null) total = (total ?? 0) + p;
  }
  return total;
}
