import type { LeaderboardGrouping, LeaderboardGroupRow, LeaderboardResponse, VenueMeta } from '@shared';
import { avgMarkoutBps } from '../lib/markout';

/** The moments after a trade the service ranks: its horizon index, and the store's name for it. */
export const MOMENTS = [
  { index: 0, id: 'T+0S', pro: '0s', text: 'At once' },
  { index: 1, id: 'T+5S', pro: '5s', text: '5 sec' },
  { index: 2, id: 'T+10S', pro: '10s', text: '10 sec' },
  { index: 3, id: 'T+30S', pro: '30s', text: '30 sec' },
  { index: 4, id: 'T+60S', pro: '60s', text: '1 min' },
] as const;
/** Standard's moment, as an index; Pro opens at it too (`lbHz` in the store). At once, a venue can look ahead just before the price moves against it. */
export const RANKED = 1;

export interface Row {
  key: string;
  venue: VenueMeta | null;
  name: string;
  /** What tells a venue's pools apart; it stays whole where the name is clipped. */
  pool: string;
  vol: number;
  swaps: number;
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  pnl: number;
  /** bps by size; also dollars per $10,000 traded. */
  avg: number;
  spark: number[];
}

const VIA: Record<string, string> = { UNKNOWN: 'Unknown', ROUTER: 'Router', AGG: 'Aggregator', DIRECT: 'Direct', direct: 'Direct' };
/** How a trade reached the venue, in words. */
export const viaName = (category: string): string => VIA[category] ?? category;

function rowName(r: LeaderboardGroupRow, grouping: LeaderboardGrouping, venue: VenueMeta | null): string {
  if (grouping === 'category') return viaName(r.key);
  return (grouping !== 'to' && venue?.name) || r.key;
}
/** A pool's market, or its address when it holds several. */
const poolName = (r: LeaderboardGroupRow) => r.market ?? (r.key.match(/0x[0-9a-f]+/i)?.[0] ?? r.key).slice(0, 8);

/** The service signs for the trader. This page shows the venue's side, which
 *  negates every value and so reverses the percentiles: the trader's best
 *  twentieth is the venue's worst. */
export function venueSide(
  lb: LeaderboardResponse,
  grouping: LeaderboardGrouping,
  moment: number,
  venues: Record<string, VenueMeta>,
): Row[] {
  return (lb.groups[grouping]?.[String(moment)] ?? []).map((r) => {
    const venue = venues[grouping === 'protocol' ? r.key : (r.venueId ?? '')] ?? null;
    return {
      key: r.key,
      venue,
      name: rowName(r, grouping, venue),
      pool: grouping === 'pool' && venue ? poolName(r) : '',
      vol: r.vol,
      swaps: r.swaps,
      p5: -r.p95,
      p25: -r.p75,
      p50: -r.p50,
      p75: -r.p25,
      p95: -r.p5,
      pnl: -r.pnl,
      avg: avgMarkoutBps(-r.pnl, r.vol),
      spark: r.spark.map((v) => -v),
    };
  });
}

/** One row's result at each moment; null where no trade of it has aged that far. */
export const overTime = (
  lb: LeaderboardResponse,
  grouping: LeaderboardGrouping,
  key: string,
  venues: Record<string, VenueMeta>,
): (number | null)[] => MOMENTS.map((m) => venueSide(lb, grouping, m.index, venues).find((r) => r.key === key)?.pnl ?? null);

const venuesText = (n: number, of: number) => (n === 0 ? 'No venue' : n === of && of > 1 ? `All ${of} venues` : `${n} of ${of} venues`);

/** Who was ahead at Standard's moment, and who still was a minute later. */
export function aheadText(now: readonly Row[], minute: readonly Row[]): string {
  const up = now.filter((r) => r.pnl > 0),
    late = minute.filter((r) => r.pnl > 0);
  if (up.length === 1 && late.length === 1 && up[0].key === late[0].key)
    return `Only ${up[0].name} was ahead of the market price 5 seconds after trading, and it still was a minute later.`;
  const first = `${venuesText(up.length, now.length)} ${up.length < 2 ? 'was' : 'were'} ahead of the market price 5 seconds after trading.`;
  return `${first} A minute later, ${late.length === 0 ? 'none were' : late.length === 1 ? `only ${late[0].name} was` : `${late.length} were`}.`;
}
