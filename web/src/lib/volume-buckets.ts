import type { DailyVolume, GasResponse } from '@shared';

/** One rendered bar of a D/W/M-bucketed chart: the member days plus the span
 *  metadata the axis/tooltips need. 'D' produces single-day buckets so every
 *  consumer renders one uniform shape. Weeks are CALENDAR weeks (UTC Monday →
 *  Sunday inclusive) and months are calendar months.
 *
 *  The −4 is what makes a week a calendar week: `floor(ms / 7d)` alone anchors
 *  to the Unix epoch, and 1970-01-01 was a THURSDAY, so plain epoch weeks ran
 *  Thu→Wed. Shifting by 4 days moves the boundary onto Monday. Days are UTC
 *  throughout the dashboard, so these are UTC Mondays.
 *
 *  The first and last buckets of a window are naturally partial — history
 *  starts mid-week and the current week is unfinished. `iso0`/`isoEnd` track
 *  the days actually PRESENT (not the calendar edges), so the axis label and
 *  the tooltip span always state the real covered range rather than implying
 *  data we don't have. */
export interface Bucket {
  iso0: string;
  isoEnd: string;
  partial: boolean;
  days: DailyVolume[];
}
export const bucketDays = (days: DailyVolume[], gran: string): Bucket[] => {
  const keyOf = (iso: string) => (gran === 'M' ? iso.slice(0, 7) : String(Math.floor((Date.parse(iso) / 86_400_000 - 4) / 7)));
  if (gran !== 'W' && gran !== 'M') return days.map((x) => ({ iso0: x.utcDay, isoEnd: x.utcDay, partial: !!x.partial, days: [x] }));
  const out: Bucket[] = [];
  let k0: string | null = null;
  for (const x of days) {
    const k = keyOf(x.utcDay);
    if (k !== k0) {
      k0 = k;
      out.push({ iso0: x.utcDay, isoEnd: x.utcDay, partial: !!x.partial, days: [x] });
    } else {
      const b = out[out.length - 1];
      b.days.push(x);
      b.isoEnd = x.utcDay;
      b.partial = b.partial || !!x.partial;
    }
  }
  return out;
};

/** QUOTE_UPDATE_BURN's ≈: whether a venue's figure in a bucket is approximate,
 *  i.e. some member day has burn for it that is not exact. The service names
 *  each day's non-exact venues (`GasDay.approx`, left out on an all-exact day),
 *  so the exact days after the cutover never carry ≈ and a W or M bucket that
 *  reaches back across it does. An API that predates per-day marks sends only
 *  the venue-wide `approx`, which then holds on every day. The fallback is chosen
 *  per response, not per day: an exact day leaves its list out, so falling
 *  back day by day would mark an exact day (one recounted before the cutover)
 *  for a venue whose latest day is an estimate. */
export const burnApprox = (gas: GasResponse | null): ((b: Bucket, vid: string) => boolean) => {
  const days = gas?.days ?? [];
  const perDay = days.some((g) => g.approx);
  const everyDay = new Set(gas?.approx ?? []);
  const byDay = new Map(days.map((g) => [g.utcDay, g]));
  return (b, vid) =>
    b.days.some((x) => {
      const g = byDay.get(x.utcDay);
      return (g?.byVenue[vid]?.mon ?? 0) > 0 && (perDay ? !!g?.approx?.includes(vid) : everyDay.has(vid));
    });
};

/** Where exact gas begins across a chart's bars, in bar widths from the left:
 *  bucket k's left edge is k, and a cutover inside a W or M bucket lands
 *  between its member days (after two of a week's seven: k + 2/7). Null unless
 *  the bars hold days on both sides of it, so a window zoomed into the exact
 *  days, or into the estimates, draws no divider. */
export const exactFromAt = (buckets: Bucket[], exactFromUtc: string | undefined): number | null => {
  const n = buckets.length;
  if (!exactFromUtc || n === 0 || buckets[0].iso0 >= exactFromUtc || buckets[n - 1].isoEnd < exactFromUtc) return null;
  const k = buckets.findIndex((b) => b.isoEnd >= exactFromUtc);
  const { days } = buckets[k];
  return k + days.findIndex((x) => x.utcDay >= exactFromUtc) / days.length;
};

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/** The cutover divider's tag: `EXACT · NOV 28 →`, exact gas from that UTC day on. */
export const exactTag = (utcDay: string): string => `EXACT · ${MONTHS[Number(utcDay.slice(5, 7)) - 1]} ${Number(utcDay.slice(8, 10))} →`;
