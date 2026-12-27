import { QUOTE_CHART_WINDOW_MS, type QuoteRow, type QuoteSnapshot } from '@shared';
import { STALE_AFTER_MS } from './freshness';

export interface QuotePoint {
  block: number;
  ts: number;
  bid: number | null;
  ask: number | null;
  /** the pair-terms reference mid the frame's bps were anchored to — what
   *  off-scale detection measures distance from. */
  mid: number | null;
}

export interface QuoteSeries {
  points: QuotePoint[];
}

export const quoteFrameTime = (q: QuoteSnapshot): number => q.frame?.emittedAt ?? q.ts;

/** Every row's bps are `(px / mid - 1) × 1e4` against one pair-terms mid, so
 *  either executable side recovers it. */
export function rowMid(row: QuoteRow): number | null {
  const mid = row.bidPx > 0 ? row.bidPx / (1 + row.bidBps / 1e4) : row.askPx > 0 ? row.askPx / (1 + row.askBps / 1e4) : 0;
  return Number.isFinite(mid) && mid > 0 ? mid : null;
}

/** Samples kept per venue: three visible spans (the server's `/api/quotes/history` holds one; the rest accumulates live). */
export const QUOTE_BUFFER_MS = 3 * QUOTE_CHART_WINDOW_MS;

/** Append one real frame for every venue. Missing rows/sides become nulls so
 *  every series shares one time axis and the canvas can show the absence. */
export function appendQuoteSnapshot(
  series: Record<string, QuoteSeries>,
  venueIds: readonly string[],
  q: QuoteSnapshot,
  market: string,
  size: number,
  windowMs = QUOTE_CHART_WINDOW_MS,
  maxPoints = 4096,
): void {
  const ts = quoteFrameTime(q);
  const rows = new Map(q.rows.filter((r) => r.market === market && r.sizeUsd === size).map((r) => [r.venueId, r]));

  for (const venueId of venueIds) {
    const points = (series[venueId] ??= { points: [] }).points;
    const last = points[points.length - 1];
    if (last && q.block < last.block) continue; // stale REST/reconnect response
    const row = rows.get(venueId);
    const point: QuotePoint = {
      block: q.block,
      ts,
      bid: row && row.bidPx > 0 ? row.bidPx : null,
      ask: row && row.askPx > 0 ? row.askPx : null,
      mid: row ? rowMid(row) : null,
    };
    if (last?.block === q.block) points[points.length - 1] = point;
    else points.push(point);

    // keep the last sample before the cutoff (even an empty one): it anchors the level held across the left edge.
    // A prefix scan tolerates a ts that steps back (block order and emission telemetry can mix); `windowOf` binary-searches and assumes ts is non-decreasing, so a stepped-back sample can shift its slice by one.
    const cutoff = ts - windowMs;
    let drop = 0;
    while (drop + 1 < points.length && points[drop + 1].ts < cutoff) drop++;
    drop = Math.max(drop, points.length - maxPoints);
    if (drop) points.splice(0, drop);
  }
}

/** First index whose `ts` is greater than `ts`: the sample window ends there. */
export function upperBound(points: readonly QuotePoint[], ts: number): number {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (points[m].ts <= ts) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** The samples a view draws: the last one at or before `fromTs` (anchor of the level held across the left edge) through the first after `toTs`. */
export const windowOf = (points: readonly QuotePoint[], fromTs: number, toTs: number): QuotePoint[] =>
  points.slice(Math.max(0, upperBound(points, fromTs) - 1), upperBound(points, toTs) + 1);

export interface BestPoint extends QuotePoint {
  bidV: string | null;
  askV: string | null;
}

/** Best bid / best ask per block across `lines`, which share one block axis: a single in-order walk, skipping sides `skip` rejects (off-scale pins). */
export function bestBidAsk(
  lines: readonly { id: string; points: readonly QuotePoint[] }[],
  skip: (px: number, mid: number | null) => boolean,
): BestPoint[] {
  const at = lines.map(() => 0),
    out: BestPoint[] = [];
  for (;;) {
    let block = Infinity;
    lines.forEach((l, j) => {
      const p = l.points[at[j]];
      if (p && p.block < block) block = p.block;
    });
    if (block === Infinity) return out;
    const b: BestPoint = { block, ts: 0, bid: null, ask: null, mid: null, bidV: null, askV: null };
    lines.forEach((l, j) => {
      const p = l.points[at[j]];
      if (p?.block !== block) return;
      at[j]++;
      b.ts = p.ts;
      b.mid ??= p.mid;
      if (p.bid !== null && !skip(p.bid, p.mid) && (b.bid === null || p.bid > b.bid)) {
        b.bid = p.bid;
        b.bidV = l.id;
      }
      if (p.ask !== null && !skip(p.ask, p.mid) && (b.ask === null || p.ask < b.ask)) {
        b.ask = p.ask;
        b.askV = l.id;
      }
    });
    out.push(b);
  }
}

/** The newest sample at or before `ts` where the chart still draws its level; undefined before the first sample, across a
 *  skipped block, and past `holdEnd` of the newest, which never holds past `liveEnd` (NOW: nothing is drawn after it). */
export function heldAt<P extends QuotePoint>(points: readonly P[], ts: number, liveEnd = Infinity): P | undefined {
  const i = upperBound(points, ts) - 1,
    p = points[i],
    next = points[i + 1];
  if (!p) return undefined;
  return ts <= (!next ? holdEnd(p.ts, Math.min(ts, liveEnd)) : next.block !== p.block + 1 ? p.ts : holdEnd(p.ts, ts)) ? p : undefined;
}

/** bps of the newest sample at or before `ts` against its own mid; null where the chart draws no level there (`heldAt`). */
export function bpsAt(
  points: readonly QuotePoint[] | undefined,
  ts: number,
): { bid: number | null; ask: number | null; spread: number | null } | null {
  const p = points && heldAt(points, ts);
  if (!p || p.mid === null) return null;
  const bps = (px: number | null) => (px === null ? null : (px / p.mid! - 1) * 1e4);
  return { bid: bps(p.bid), ask: bps(p.ask), spread: p.bid !== null && p.ask !== null ? ((p.ask - p.bid) / p.mid) * 1e4 : null };
}

/** Contiguous runs for a side/ribbon (`mid`: the pair-terms reference mid line). A missing venue row, missing side, or
 *  skipped block breaks the path instead of drawing across unavailable data.
 *
 *  Points before `fromTs` are not dropped: the last one stays as the ANCHOR of
 *  the run that continues into the window, so the level held across the left
 *  edge is drawn from the edge instead of popping in at the first in-window
 *  sample. A run made only of pre-window points is discarded, the venue's newest
 *  run included: its last quote is older than the window, so nothing holds. */
export function continuousQuoteRuns(points: readonly QuotePoint[], side: 'bid' | 'ask' | 'mid' | 'both', fromTs: number): QuotePoint[][] {
  const runs: QuotePoint[][] = [];
  let run: QuotePoint[] = [];
  let prior: QuotePoint | undefined;
  const flush = () => {
    if (run.some((p) => p.ts >= fromTs)) runs.push(run);
    run = [];
  };
  for (const point of points) {
    const valuePresent = side === 'both' ? point.bid !== null && point.ask !== null : point[side] !== null;
    if (!valuePresent) {
      flush();
      prior = point;
      continue;
    }
    const contiguous = prior !== undefined && point.block === prior.block + 1 && point.ts >= prior.ts;
    if (run.length && !contiguous) flush();
    // a pre-window point replaces the previous one: only the last one is the anchor
    if (point.ts < fromTs) run = [point];
    else run.push(point);
    prior = point;
  }
  flush();
  return runs;
}

/** Where the newest level stops being drawn: held to the window edge `endTs`
 *  (a quote holds until replaced), but no longer than the stale-badge threshold
 *  past its own sample, so a stalled stream shows a gap instead of live-looking
 *  flat lines. */
export const holdEnd = (lastTs: number, endTs: number): number => Math.max(lastTs, Math.min(endTs, lastTs + STALE_AFTER_MS));

/**
 * OFF-SCALE quotes. One backstop side (Capricorn's one-sided bid at −1529bps)
 * used to set the y-domain alone and flatten every competitive venue into a
 * few pixels. A side further from the mid than OFF_SCALE_FACTOR × the median
 * distance of everything drawn in the window is left out of the domain and
 * pinned to the plot edge instead — still drawn, still labelled, never hidden.
 *
 * 20× comes from replaying every adapter's quote() at 1,002 blocks over
 * 2026-10-05..12 against the historical CEX mid: ordinary sides sit below 5×
 * (p99 4.7×); POE's genuine skew episodes (−100..−150bps while the field is at
 * ±10) reach 10–15× and must stay on scale, which rules out 10×; backstops,
 * deep partial walks and Capricorn's ~300bps $100 side sit at 20–1000×. Above
 * 20× the only full two-sided sides pinned all week were 4 POE asks at
 * +440..+714bps.
 *
 * The floor never bound in that replay; it keeps a market where everything
 * quotes within a hair of the mid from pinning a perfectly ordinary 10bps
 * line. With fewer than two venues there is nothing to squash — the lone
 * venue IS the chart — so no limit applies.
 */
export const OFF_SCALE_FACTOR = 20;
export const OFF_SCALE_FLOOR_BPS = 50;

export const quoteDistanceBps = (px: number, mid: number | null): number | null =>
  mid !== null && mid > 0 ? Math.abs(px / mid - 1) * 1e4 : null;

export interface ChartLine {
  points: readonly QuotePoint[];
  /** the CEX benchmark: counts toward the median, not toward the venue minimum */
  reference?: boolean;
}

/** Distance (bps) beyond which a side is off-scale for this window, or null
 *  when every side belongs in the domain. */
export function offScaleLimitBps(lines: readonly ChartLine[], fromTs: number): number | null {
  const distances: number[] = [];
  let venues = 0;
  for (const line of lines) {
    let drawn = false;
    for (const point of line.points) {
      if (point.ts < fromTs) continue;
      for (const px of [point.bid, point.ask]) {
        const d = px === null ? null : quoteDistanceBps(px, point.mid);
        if (d === null) continue;
        distances.push(d);
        drawn = true;
      }
    }
    if (drawn && !line.reference) venues++;
  }
  if (venues < 2) return null;
  distances.sort((a, b) => a - b);
  const m = distances.length >> 1;
  const median = distances.length % 2 ? distances[m] : (distances[m - 1] + distances[m]) / 2;
  return Math.max(OFF_SCALE_FACTOR * median, OFF_SCALE_FLOOR_BPS);
}
