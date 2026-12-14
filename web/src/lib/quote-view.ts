import { clamp } from './math';
import type { Span } from './quote-viewport';

/** The reader's hold on the quote chart: `null` follows the market. Time zooms out to `maxWin`, pans back to the oldest sample and forward
 *  into blank space past NOW (3/4 of the span), each with a quarter-span of slack so an edge never bumps; `y` is an explicit price range
 *  (null = fit the visible data). */
export interface HeldView { win: number; end: number; y: Span | null }
export interface TimeBounds { liveEnd: number; maxWin: number; oldest: number }
export const MIN_WIN_MS = 4_000;

export function clampTime(win: number, end: number, b: TimeBounds): { win: number; end: number } {
  const w = clamp(win, MIN_WIN_MS, b.maxWin);
  return { win: w, end: clamp(end, Math.min(b.oldest, b.liveEnd - w) + w * 0.75, b.liveEnd + w * 0.75) };
}

/** Zoom time about `fx` (0 = left edge, 1 = right) by `k` (>1 zooms in). */
export function zoomTime(v: HeldView, fx: number, k: number, b: TimeBounds): HeldView {
  const win = clamp(v.win / k, MIN_WIN_MS, b.maxWin);
  return { ...v, ...clampTime(win, v.end + (win - v.win) * (1 - fx), b) };
}

export const panTime = (v: HeldView, dx: number, b: TimeBounds): HeldView => ({ ...v, ...clampTime(v.win, v.end - dx * v.win, b) });

/** Drag the plot by `dy` of its height (down moves the range up). */
export const panValue = (y: Span, dy: number): Span => ({ mn: y.mn + (y.mx - y.mn) * dy, mx: y.mx + (y.mx - y.mn) * dy });

/** Drag the price axis by `dy` of the plot height: down zooms in, up squeezes, about the centre. The half-range stays within
 *  1e-9..10 of the centre's magnitude: a collapsed range divides by zero, an unbounded one overflows. */
export function scaleValue(y: Span, dy: number): Span {
  const c = (y.mn + y.mx) / 2, m = Math.abs(c) || 1;
  const half = clamp((y.mx - y.mn) / 2 / Math.exp(clamp(dy, -0.9, 0.9) * 3), m * 1e-9, m * 10);
  return { mn: c - half, mx: c + half };
}

export const wheelFactor = (deltaY: number, deltaMode: number): number => Math.exp(-deltaY * (deltaMode === 1 ? 0.05 : 0.0015));
