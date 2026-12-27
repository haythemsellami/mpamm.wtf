import { QUOTE_CHART_WINDOW_MS, type QuoteRow, type QuoteSnapshot } from '@shared';

export interface QuotePoint {
  block: number;
  ts: number;
  bid: number | null;
  ask: number | null;
  /** the pair-terms reference mid the frame's bps were anchored to. */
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
function upperBound(points: readonly QuotePoint[], ts: number): number {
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
