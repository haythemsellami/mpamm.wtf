import { clamp } from './math';
import type { Span } from './quote-viewport';

/** The reader's view of the quote chart. It stores no time of its own, so the chart never stops: its window ends `offset` past
 *  NOW and moves with the market at any zoom or pan. Time zooms out to `maxWin`, pans back to the oldest sample (`offset` < 0) and
 *  forward into blank space past NOW (up to 3/4 of the span), each with a quarter-span of slack so an edge never bumps; `y` is an
 *  explicit price range (null = fit the visible data). */
export interface QuoteView {
  win: number;
  offset: number;
  y: Span | null;
}
export interface TimeBounds {
  liveEnd: number;
  maxWin: number;
  oldest: number;
}
export const MIN_WIN_MS = 4_000;
/** Float residue of a zoom or drag that came back where it started: far below a pixel, so the view is exactly the default again. */
const RESIDUE_MS = 1e-6;

function clampOffset(offset: number, win: number, b: TimeBounds): number {
  const o = clamp(offset, Math.min(b.oldest - b.liveEnd, -win) + win * 0.75, win * 0.75);
  return Math.abs(o) < RESIDUE_MS ? 0 : o;
}

/** The window `v` shows while NOW is `b.liveEnd`. */
export function timeWindow(v: QuoteView, b: TimeBounds): { win: number; offset: number; end: number } {
  const win = clamp(v.win, MIN_WIN_MS, b.maxWin),
    offset = clampOffset(v.offset, win, b);
  return { win, offset, end: b.liveEnd + offset };
}

/** Zoom time about `fx` (0 = left edge, 1 = right) by `k` (>1 zooms in). On the right edge the offset holds, so NOW stays put. */
export function zoomTime(v: QuoteView, fx: number, k: number, b: TimeBounds): QuoteView {
  const w = clamp(v.win / k, MIN_WIN_MS, b.maxWin),
    win = b.maxWin - w < RESIDUE_MS ? b.maxWin : w;
  return { ...v, win, offset: clampOffset(v.offset + (win - v.win) * (1 - fx), win, b) };
}

/** Drag time by `dx` of the plot width: right looks back, left opens blank space past NOW. */
export const panTime = (v: QuoteView, dx: number, b: TimeBounds): QuoteView => ({
  ...v,
  offset: clampOffset(v.offset - dx * v.win, v.win, b),
});

/** Drag the plot by `dy` of its height (down moves the range up). */
export const panValue = (y: Span, dy: number): Span => ({ mn: y.mn + (y.mx - y.mn) * dy, mx: y.mx + (y.mx - y.mn) * dy });

/** Drag the price axis by `dy` of the plot height: down zooms in, up squeezes, about the centre. The half-range stays within
 *  1e-9..10 of the centre's magnitude: a collapsed range divides by zero, an unbounded one overflows. */
export function scaleValue(y: Span, dy: number): Span {
  const c = (y.mn + y.mx) / 2,
    m = Math.abs(c) || 1;
  const half = clamp((y.mx - y.mn) / 2 / Math.exp(clamp(dy, -0.9, 0.9) * 3), m * 1e-9, m * 10);
  return { mn: c - half, mx: c + half };
}

export const wheelFactor = (deltaY: number, deltaMode: number): number => Math.exp(-deltaY * (deltaMode === 1 ? 0.05 : 0.0015));
