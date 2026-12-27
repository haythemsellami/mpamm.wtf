import { compareFillsDesc, type Fill, type LeaderboardResponse, type VenueMeta } from '@shared';
import { viaName } from './leaderboard-model';

/** Seconds after a trade, by index in `Fill.markoutsBps`. */
export const SECONDS = ['0s', '5s', '10s', '30s', '60s'] as const;
export const SECONDS_TEXT = ['At once', '5 sec', '10 sec', '30 sec', '1 min'] as const;

/** The trader's result in bps, null until the trade has aged that far. An
 *  approximate price (Clober's, before its deferred one) gives no result. */
export const markout = (f: Fill, moment: number): number | null => (f.pxApprox ? null : (f.markoutsBps[moment] ?? null));
/** The same in dollars. */
export const got = (f: Fill, moment: number): number => ((markout(f, moment) ?? 0) * f.usd) / 1e4;

/** Past this age a missing result will not come: the market had no price then. */
const SETTLED_MS = 90_000;
export const settled = (f: Fill, now: number): boolean => now - f.ts > SETTLED_MS;

/** Who sent it, with the known app's name: `FastLane` as `MEV, FastLane`. */
export const via = (f: Fill): string => (f.router ? `${f.category === 'MEV' ? 'MEV, ' : ''}${f.router}` : viaName(f.category));

export interface Summary {
  fills: Fill[];
  usd: number;
  net: number;
  /** bps by size. */
  average: number | null;
  /** bps, every trade counting the same. */
  median: number | null;
  /** The part of trades at or above the market price. */
  ahead: number | null;
}
/** The trades that have a result at `moment`, and what they add up to. */
export function summary(all: readonly Fill[], moment: number): Summary {
  const fills = all.filter((f) => markout(f, moment) !== null);
  const usd = fills.reduce((t, f) => t + f.usd, 0);
  const net = fills.reduce((t, f) => t + got(f, moment), 0);
  const sorted = fills.map((f) => markout(f, moment)!).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return {
    fills,
    usd,
    net,
    average: usd ? (net / usd) * 1e4 : null,
    median: !sorted.length ? null : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    ahead: sorted.length ? sorted.filter((x) => x >= 0).length / sorted.length : null,
  };
}

/** The last 24 hours' trades furthest from the market price, in dollars: the
 *  service's list, with live trades that have joined it since. */
export function biggestGaps(outliers: readonly Fill[], live: readonly Fill[], now: number): Fill[] {
  const since = now - 86_400_000;
  // A live copy wins: its results are newer.
  const byId = new Map([...outliers, ...live].map((f) => [f.id, f]));
  return [...byId.values()]
    .filter((f) => f.ts >= since && markout(f, 0) !== null)
    .sort((a, b) => Math.abs(got(b, 0)) - Math.abs(got(a, 0)) || compareFillsDesc(a, b))
    .slice(0, 90);
}

export interface Side {
  key: string;
  vol: number;
  swaps: number;
  pnl: number;
  /** Dollars per $10,000 traded: the average by size, and the typical trade. */
  rate: number;
  typical: number;
}
/** The service's rows, already signed for the trader. */
export const traderSide = (lb: LeaderboardResponse, grouping: 'protocol' | 'category', moment: number): Side[] =>
  (lb.groups[grouping]?.[String(moment)] ?? []).map((r) => ({
    key: r.key,
    vol: r.vol,
    swaps: r.swaps,
    pnl: r.pnl,
    rate: r.vol ? (r.pnl / r.vol) * 1e4 : 0,
    typical: r.p50,
  }));

/** What the trade would have cost, or fetched, at the market price. */
export const atMarket = (f: Fill): number | null => {
  const x = markout(f, 0);
  return x === null ? null : f.usd * (1 + ((f.side === 'buy' ? 1 : -1) * x) / 1e4);
};

export const venueName = (id: string, venues: Record<string, VenueMeta>): string => venues[id]?.name ?? id;
