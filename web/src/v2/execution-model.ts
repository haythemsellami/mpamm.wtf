import {
  cexForBase,
  depthSizes,
  isStableCross,
  pairOf,
  TOKENS,
  type DepthCurve,
  type DepthSnapshot,
  type MarketSpreads,
  type QuoteRow,
  type VenueMeta,
} from '@shared';
import type { LateVenue } from '../lib/late-venues';
import { continuousQuoteRuns, rowMid, type QuotePoint } from '../lib/quote-series';
import { STALE_AFTER_MS } from '../lib/freshness';
import { niceMax } from './format';

export type Side = 'buy' | 'sell';

/** The sizes Standard's slider stops at: the depth curve's own samples, up to $31,623. */
export const SIZES: readonly number[] = depthSizes().filter((n) => n < 32_000);
/** The quoted size (SIZES_USD) whose chart and statistics stand for a slider size. */
export const statSize = (usd: number): number => (usd < 316 ? 100 : usd < 3163 ? 1000 : 10_000);

/** An exchange by its first word: its registry name carries the account tier, as in "Bybit (Supreme VIP)". */
export const quoterName = (v: VenueMeta): string => (v.role === 'reference' ? v.name.split(' ')[0] : v.name);
export const quoterKind = (v: VenueMeta): string =>
  v.role === 'venue' ? 'propAMM' : v.role === 'reference' ? 'Exchange' : v.kind === 'clob' ? 'Order book' : 'AMM';

/** What a side costs at a sampled size, in bps from the mid; null when the curve doesn't fill it. */
export function cost(curve: DepthCurve | undefined, side: Side, usd: number): number | null {
  const p = curve?.points.find((q) => q.notional === usd);
  const x = side === 'buy' ? p?.askBps : p?.bidBps;
  return x === undefined ? null : side === 'buy' ? x : -x;
}

/** Dollars per unit of a market's quote token, null until a price is known. A stablecoin counts as $1, as the service sizes it. */
export function quoteUsd(market: string, board: readonly QuoteRow[]): number | null {
  if (pairOf(market)?.quoteKind !== 'asset') return 1;
  const token = `${market.split('/')[1]}/`;
  for (const r of board) if (r.market.startsWith(token) && pairOf(r.market)?.quoteKind !== 'asset' && rowMid(r)) return rowMid(r);
  return null;
}

/**
 * Depth at the one size the board has, for the page to answer from until the stream's first curves.
 * As the service builds those: only a row that fills the whole size has a price here. The board's rows can be
 * blocks apart, each in bps of its own mid, so here they are all measured from the newest one's. Null while no row fills.
 */
export function boardDepth(board: readonly QuoteRow[], market: string): DepthSnapshot | null {
  const rows = board.filter((r) => r.market === market);
  const newest = rows.filter((r) => r.filledFull && rowMid(r)).sort((a, b) => b.ts - a.ts)[0];
  if (!newest) return null;
  const mid = rowMid(newest)!;
  const side = (px: number) => (px > 0 ? (px / mid - 1) * 1e4 : undefined);
  return {
    market,
    asOfBlock: 0,
    refMid: mid,
    ts: newest.ts,
    venues: rows.map((r) => ({
      venueId: r.venueId,
      points: r.filledFull ? [{ notional: r.sizeUsd, bidBps: side(r.bidPx), askBps: side(r.askPx) }] : [],
      maxNotional: r.filledFull ? r.sizeUsd : 0,
    })),
  };
}

/** What `usd` turns into at `bps` from the mid: the market's base token for a buy, its quote token for a sell. */
export const received = (side: Side, usd: number, bps: number, refMid: number, perQuote: number): number =>
  side === 'buy' ? usd / (perQuote * refMid * (1 + bps / 1e4)) : (usd * (1 - bps / 1e4)) / perQuote;

/** Decimals that show a tenth of a bp of `amount`, or cents for a stablecoin. Whole tokens from 1,000. */
export const decimals = (amount: number, stable: boolean): number =>
  stable ? 2 : amount >= 1000 || !(amount > 0) ? 0 : 5 - Math.floor(Math.log10(amount));
/** Digits a price needs to show about a bp, or a hundredth of one between stablecoins. */
export const pxDecimals = (mid: number, cross = false): number =>
  mid > 0 ? Math.min(12, Math.max(2, 3 - Math.floor(Math.log10(mid)) + (cross ? 2 : 0))) : 2;

/** Who is cheapest at each size, as runs of neighbouring sizes. `id` is null where nobody fills. */
export function cheapest(depth: DepthSnapshot, side: Side, ids: ReadonlySet<string>): { id: string | null; n: number }[] {
  const runs: { id: string | null; n: number }[] = [];
  for (const usd of SIZES) {
    let id: string | null = null,
      least = Infinity;
    for (const c of depth.venues) {
      const x = ids.has(c.venueId) ? cost(c, side, usd) : null;
      if (x !== null && x < least) [id, least] = [c.venueId, x];
    }
    const last = runs[runs.length - 1];
    if (last && last.id === id) last.n++;
    else runs.push({ id, n: 1 });
  }
  return runs;
}

/** How far a chart reaches, in bps: past every value but the outliers, those over four times the median. They run off its edge. */
export function reach(values: readonly number[]): number {
  const v = values.map(Math.abs).sort((a, b) => a - b);
  if (!v.length) return 10;
  const limit = 4 * v[v.length >> 1];
  return niceMax((v.filter((x) => x <= limit).pop() ?? v[0]) * 1.05);
}
/** Prices at even distances (bps) from the mid, with the digits that tell one from the next. */
export function priceLabels(mid: number, away: readonly number[]): string[] {
  const step = (mid * Math.abs(away[1] - away[0])) / 1e4;
  const digits = Math.min(12, Math.max(0, 1 - Math.floor(Math.log10(step))));
  return away.map((x) => (mid * (1 + x / 1e4)).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }));
}

/** Round values from 0 to at least `max`, in two or three steps. */
export function ticksTo(max: number): number[] {
  const e = 10 ** Math.floor(Math.log10(max / 3));
  const step = ([1, 2, 5].find((k) => k * e * 3 >= max * 0.999) ?? 10) * e;
  return Array.from({ length: Math.ceil(max / step - 0.001) + 1 }, (_, i) => +(i * step).toPrecision(6));
}

/** One venue's live quote at the chosen size. */
export interface Quote {
  venue: VenueMeta;
  row: QuoteRow;
  bid: number | null;
  ask: number | null;
  /** Between two sides that both fill the whole size. */
  spread: number | null;
  /** It missed the newest block: shown greyed, never compared (docs/architecture.md, Render rules). */
  late: boolean;
}
/** The tightest first, then whoever fills only part of the size or one side, then late venues. */
export function quotesOf(
  venues: readonly VenueMeta[],
  rows: readonly QuoteRow[],
  late: readonly LateVenue[],
  market: string,
  size: number,
): Quote[] {
  const of = (list: readonly QuoteRow[], id: string) => list.find((r) => r.venueId === id && r.market === market && r.sizeUsd === size);
  return venues
    .flatMap((venue): Quote[] => {
      const fresh = of(rows, venue.id),
        row = fresh ?? of(late.find((l) => l.venueId === venue.id)?.rows ?? [], venue.id);
      if (!row || !(row.bidPx > 0 || row.askPx > 0)) return [];
      const bid = row.bidPx > 0 ? row.bidBps : null,
        ask = row.askPx > 0 ? row.askBps : null;
      return [{ venue, row, bid, ask, spread: bid !== null && ask !== null && row.filledFull ? ask - bid : null, late: !fresh }];
    })
    .sort((a, b) => Number(a.late) - Number(b.late) || (a.spread ?? Infinity) - (b.spread ?? Infinity) || 0);
}
/** The tightest propAMM: baselines and exchanges are there to compare with. */
export const tightest = (quotes: readonly Quote[]): Quote | undefined =>
  quotes.find((q) => q.venue.role === 'venue' && !q.late && q.spread !== null);

/** The best buy against the best sell over venues that fill the whole size. */
export function inside(quotes: readonly Quote[]): number | null {
  const full = quotes.filter((q) => q.row.filledFull && !q.late);
  const ask = Math.min(...full.map((q) => q.ask ?? Infinity)),
    bid = Math.max(...full.map((q) => q.bid ?? -Infinity));
  return Number.isFinite(ask - bid) ? ask - bid : null;
}

/** Each market's tightest propAMM on the whole board, and null for one that is quoted but never on both sides in full. */
export type Spreads = Map<string, { venue: VenueMeta; spread: number } | null>;
export function boardSpreads(rows: readonly QuoteRow[], venues: ReadonlyMap<string, VenueMeta>): Spreads {
  const out: Spreads = new Map();
  for (const r of rows) {
    const venue = venues.get(r.venueId);
    if (venue?.role !== 'venue' || !(r.bidPx > 0 || r.askPx > 0)) continue;
    const best = out.get(r.market) ?? null;
    const whole = r.filledFull && !r.oneSided && r.bidPx > 0 && r.askPx > 0;
    out.set(r.market, whole && (!best || r.spreadBps < best.spread) ? { venue, spread: r.spreadBps } : best);
  }
  return out;
}

/** The same as the stream sends it, already worked out by the service. */
export const liveSpreads = (live: MarketSpreads, venues: ReadonlyMap<string, VenueMeta>): Spreads =>
  new Map(
    Object.entries(live).map(([market, best]) => {
      const venue = best && venues.get(best[0]);
      return [market, venue ? { venue, spread: best[1] } : null];
    }),
  );

/** A run of samples as steps, in ms from `base` across and bps above `mid` up (SVG's y grows down, so it is negated). */
type Step = { from: number; to: number; y: (side: 'bid' | 'ask' | 'mid') => number };
function stepsOf(points: readonly QuotePoint[], side: 'bid' | 'ask' | 'mid' | 'both', from: number, base: number, mid: number): Step[][] {
  const newest = points[points.length - 1];
  return continuousQuoteRuns(points, side, from).map((run) =>
    run.map((p, i) => ({
      from: p.ts - base,
      // The newest level holds until it would be stale; the plot's right edge, which is now, cuts it off before.
      to: (i + 1 < run.length ? run[i + 1].ts : p === newest ? p.ts + STALE_AFTER_MS : p.ts) - base,
      y: (s) => -(p[s]! / mid - 1) * 1e4,
    })),
  );
}
const n = (x: number) => +x.toFixed(3);
export function tracePath(points: readonly QuotePoint[], side: 'bid' | 'ask' | 'mid', from: number, base: number, mid: number): string {
  let d = '';
  for (const run of stepsOf(points, side, from, base, mid))
    run.forEach((s, i) => {
      if (!i) d += `M${n(s.from)} ${n(s.y(side))}`;
      else if (s.y(side) !== run[i - 1].y(side)) d += `H${n(s.from)}V${n(s.y(side))}`;
      if (i === run.length - 1) d += `H${n(s.to)}`;
    });
  return d;
}
/** The area between a venue's bid and ask, where it quotes both. */
export function bandPath(points: readonly QuotePoint[], from: number, base: number, mid: number): string {
  let d = '';
  for (const run of stepsOf(points, 'both', from, base, mid)) {
    d += `M${n(run[0].from)} ${n(run[0].y('ask'))}`;
    for (const s of run) d += `V${n(s.y('ask'))}H${n(s.to)}`;
    for (const s of [...run].reverse()) d += `V${n(s.y('bid'))}H${n(s.from)}`;
    d += 'Z';
  }
  return d;
}
/** Where a chart's paths begin: at a block that stays the same for half a minute, so a dashed line's dashes don't
 *  crawl as its oldest sample leaves the window. */
export function traceFrom(points: readonly QuotePoint[], windowStart: number): number {
  for (let i = points.length - 1; i >= 0; i--) if (points[i].ts <= windowStart && points[i].block % 64 === 0) return points[i].ts;
  return points[0]?.ts ?? windowStart;
}

/** A name's place beside the end of its line, in the plot's 800 by 340 units, clear of lines and other names. */
export function placeNames<T extends { width: number; points: readonly (readonly [x: number, y: number])[] }>(lines: readonly T[]) {
  const dots = lines.flatMap(({ points }) =>
    points
      .slice(1)
      .flatMap(([x, y], i) =>
        Array.from({ length: 31 }, (_, k) => [points[i][0] + ((x - points[i][0]) * k) / 30, points[i][1] + ((y - points[i][1]) * k) / 30]),
      ),
  );
  const placed: { line: T; x: number; y: number }[] = [];
  const clear = (x: number, y: number, w: number) =>
    x >= 0 &&
    x + w <= 800 &&
    y >= 0 &&
    y <= 322 &&
    !dots.some(([px, py]) => px > x - 3 && px < x + w && py > y - 1 && py < y + 19) &&
    !placed.some((p) => x < p.x + p.line.width && p.x < x + w && Math.abs(p.y - y) < 20);
  for (const line of lines) {
    const end = line.points.filter(([, y]) => y >= 8).pop();
    if (!end) continue;
    const spots = [0, -14, 14, -26, 26, -40, 40, -60, 60].flatMap((dy) =>
      [12, -10 - line.width, -line.width / 2].map((dx) => [end[0] + dx, end[1] - 9 + dy]),
    );
    const at = spots.find(([x, y]) => clear(x, y, line.width));
    if (at) placed.push({ line, x: at[0], y: at[1] });
  }
  return placed;
}

/** How the exchange's price is made comparable, in one sentence. */
export function referenceNote(market: string, ref: VenueMeta | undefined): string {
  const p = pairOf(market);
  if (!p) return '';
  if (!ref) return isStableCross(p) ? 'No exchange is compared here: the mid is the ratio of the two stablecoins’ own prices.' : '';
  const usd = cexForBase(p.base) === 'kraken' ? 'USD' : 'USDT';
  const token = TOKENS[p.quote];
  const converted =
    p.quoteKind === 'asset'
      ? ` and is converted to ${market.split('/')[1]} at its live price`
      : (usd === 'USD' ? token?.usdCross : token?.usdtCross)
        ? ` and is converted from ${usd} with the live ${p.quote}/${usd} mid`
        : '';
  return `${quoterName(ref)} includes its ${ref.takerBps ?? 0} bps taker fee${converted}.`;
}
