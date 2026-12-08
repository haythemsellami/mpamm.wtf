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

/** The latest bucket in which some venue reports LP PnL: a bucket of only
 *  today has none yet (a day's PnL lands after it closes). */
export function lpPnlBucket<B extends { days: DailyVolume[] }>(buckets: B[]): B | undefined {
  for (let i = buckets.length - 1; i >= 0; i--) if (hasLpPnl(buckets[i].days)) return buckets[i];
  return undefined;
}
