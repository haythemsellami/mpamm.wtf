import type { DailyVolume, GasResponse, VenueMeta } from '@shared';
import { bucketDays, burnApprox, type Bucket } from '../lib/volume-buckets';
import { day, month } from './format';

/** The chosen period in days; 0 is all time. */
export type Period = 7 | 30 | 90 | 0;
export type Gran = 'D' | 'W' | 'M';

const DAY_MS = 86_400_000;
const isoAt = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Every UTC day from the first with trades through `last`: the service's series
 *  without its gaps (it leaves out days nobody traded), so a period counts
 *  calendar days and a bar's place is its date. Only `last` is partial here: an
 *  old day can keep the service's flag from a migration. */
function everyDay(series: readonly DailyVolume[], last: string): DailyVolume[] {
  const byDay = new Map(series.map((x) => [x.utcDay, x]));
  const out: DailyVolume[] = [];
  const end = Date.parse(last);
  for (let t = Date.parse(series[0].utcDay); t <= end; t += DAY_MS) {
    const utcDay = isoAt(t);
    out.push({ utcDay, byVenue: byDay.get(utcDay)?.byVenue ?? {}, partial: t === end });
  }
  return out;
}

export interface VenueTotals {
  venue: VenueMeta;
  usd: number;
  /** Null when a day has volume and no count, as some imported history does: that is not zero swaps. */
  swaps: number | null;
  gas: number;
  /** Some of `gas` is an estimate: it is written with ≈. */
  gasApprox: boolean;
  /** Volume in the period's full days, and in as many days before them: today, unfinished, would read as a fall. `before` is null when history starts inside it. */
  full: number;
  before: number | null;
}

/** A period ends with today, up to the latest block. `now` is the UTC day it is:
 *  the series' last day doesn't tell, as a quiet day has no row. Days are UTC
 *  because the service keeps older history only as a total per UTC day. */
export function volumeModel(
  series: readonly DailyVolume[],
  gas: GasResponse | null,
  venues: readonly VenueMeta[],
  period: Period,
  now: string,
) {
  // A clock that runs behind the service's still knows no later day than the last with trades.
  const last = series.at(-1)?.utcDay ?? now;
  const all = series.length ? everyDay(series, last > now ? last : now) : [];
  const today = all.at(-1) ?? null;
  const closed = all.slice(0, -1);
  const from = period ? Math.max(0, all.length - period) : 0;
  const days = all.slice(from);
  const full = closed.slice(from);
  const prior = period && from >= period - 1 ? closed.slice(from - (period - 1), from) : null;

  const gasByDay = new Map(gas?.days.map((g) => [g.utcDay, g]));
  const usdOf = (list: readonly DailyVolume[], id: string) => list.reduce((t, x) => t + (x.byVenue[id]?.usd ?? 0), 0);
  const swapsOf = (list: readonly DailyVolume[], id: string) => list.reduce((t, x) => t + (x.byVenue[id]?.swaps ?? 0), 0);
  const gasOf = (list: readonly DailyVolume[], id: string) => list.reduce((t, x) => t + (gasByDay.get(x.utcDay)?.byVenue[id]?.mon ?? 0), 0);
  const sumUsd = (list: readonly DailyVolume[]) => venues.reduce((t, v) => t + usdOf(list, v.id), 0);
  const estimated = burnApprox(gas);
  const approx = (list: DailyVolume[], id: string) => estimated({ iso0: '', isoEnd: '', partial: false, days: list }, id);

  const totals = (list: DailyVolume[], before: DailyVolume[] | null = null): VenueTotals[] =>
    venues
      .map((venue) => ({
        venue,
        usd: usdOf(list, venue.id),
        swaps: list.some((x) => (x.byVenue[venue.id]?.usd ?? 0) > 0 && !x.byVenue[venue.id].swaps) ? null : swapsOf(list, venue.id),
        gas: gasOf(list, venue.id),
        gasApprox: approx(list, venue.id),
        full: usdOf(full, venue.id),
        before: before && usdOf(before, venue.id),
      }))
      .sort((a, b) => b.usd - a.usd);
  const peak = (ids: readonly VenueMeta[]) => {
    let best = { usd: 0, utcDay: '' };
    for (const x of all) {
      const usd = ids.reduce((t, v) => t + (x.byVenue[v.id]?.usd ?? 0), 0);
      if (usd > best.usd) best = { usd, utcDay: x.utcDay };
    }
    return best;
  };

  return {
    all,
    today,
    closed,
    days,
    full,
    prior,
    ranked: totals(days, prior),
    totals,
    usdOf,
    swapsOf,
    gasOf,
    sumUsd,
    approx,
    peak,
    buckets: (gran: Gran) => bucketDays(days, gran),
  };
}
export type VolumeModel = ReturnType<typeof volumeModel>;

export const bucketLabel = (b: Bucket, gran: Gran): string =>
  (gran === 'M' ? month(b.iso0) : b.iso0 === b.isoEnd ? day(b.iso0, true) : `${day(b.iso0)} to ${day(b.isoEnd, true)}`) +
  (b.partial ? ' so far' : '');

export interface Tick {
  text: string;
  at: string;
  shift: string;
}
/** Up to `n` labels under the bars; with many bars the outer two stay inside the plot. */
export function bucketTicks(buckets: readonly Bucket[], gran: Gran, n: number): Tick[] {
  const k = Math.min(n, buckets.length);
  const inside = buckets.length > 12;
  return Array.from({ length: k }, (_, j) => {
    const i = k < 2 ? 0 : Math.round((j * (buckets.length - 1)) / (k - 1));
    return {
      text: buckets[i].partial ? 'now' : gran === 'M' ? month(buckets[i].iso0).replace(' 20', ' ’') : day(buckets[i].iso0),
      at: `${((i + 0.5) / buckets.length) * 100}%`,
      shift: inside && j === 0 ? 'none' : inside && j === k - 1 ? 'translateX(-100%)' : 'translateX(-50%)',
    };
  });
}
