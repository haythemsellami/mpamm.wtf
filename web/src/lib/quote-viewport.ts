/**
 * Viewport math for the live quote chart. The canvas repaints between data
 * frames (capped, see QuoteCanvas), so the time window and the value axis must
 * be continuous functions of wall time rather than jumps on data arrival. Quote LEVELS stay step-drawn
 * (a quote holds until replaced; interpolating between two quotes would invent
 * prices that never existed) — only the viewport is smoothed.
 */

/** EWMA weight of each newly observed frame's clock sample. 0.1 means the
 *  offset settles over roughly ten frames yet still follows a real skew change. */
export const CLOCK_SMOOTHING = 0.1;
/** Time constant (ms) for the value axis to ease inward after prices recede. */
export const SPAN_EASE_MS = 300;
/** Largest lag (ms) a single clock sample may pull the window back. Delivery
 *  latency is tens of ms, so anything older is a stale frame (a REST snapshot of
 *  the server's last frame, or a long stall), not clock skew. Clamping keeps a
 *  stale first frame from seeding a 30 s offset that would then slew the window
 *  about 10% of the error per frame. */
export const CLOCK_MAX_LAG_MS = 1_000;

/**
 * Maps wall time onto the frame timeline. Frames carry the server's emit time,
 * so the window's right edge is `now + offset`, where `offset` is an EWMA of
 * (frame time − wall time at receipt). That absorbs server/browser clock skew
 * and typical delivery latency, and keeps the edge advancing continuously
 * between frames. A stalled stream therefore still ages leftward instead of
 * freezing at its last sample.
 */
export class QuoteClock {
  private offset: number | null = null;
  private lastFrameTs = -Infinity;

  /** Feed the emit time of a frame received at wall time `nowMs`. Only frames
   *  strictly newer than the last accepted one count: a late REST snapshot or a
   *  duplicate must not drag the window back. */
  observe(frameTs: number, nowMs: number): void {
    if (!(frameTs > this.lastFrameTs)) return; // also rejects NaN
    this.lastFrameTs = frameTs;
    // Clamped at CLOCK_MAX_LAG_MS: a stale frame must not move the edge far
    // behind wall time, so its quote ages leftward as it should.
    const sample = Math.max(frameTs - nowMs, -CLOCK_MAX_LAG_MS);
    this.offset = this.offset === null ? sample : this.offset + CLOCK_SMOOTHING * (sample - this.offset);
  }

  /** Right edge of the time window at wall time `nowMs`, on the frame timeline. */
  endAt(nowMs: number): number {
    return nowMs + (this.offset ?? 0);
  }
}

export interface Span { mn: number; mx: number }

/**
 * Ease the plotted value range toward `target` once per frame. Growth snaps
 * outward so no live price is ever clipped off the plot; shrink eases inward
 * (exponential approach, time constant `tauMs`) so a receding extreme does not
 * make the axis jerk. A first frame, or a frame after a long pause, snaps.
 */
export function easeSpan(prev: Span | null, target: Span, dtMs: number, tauMs = SPAN_EASE_MS, both = false): Span {
  if (!prev) return target;
  const k = 1 - Math.exp(-Math.max(0, dtMs) / tauMs);
  return {
    mn: !both && target.mn < prev.mn ? target.mn : prev.mn + (target.mn - prev.mn) * k,
    mx: !both && target.mx > prev.mx ? target.mx : prev.mx + (target.mx - prev.mx) * k,
  };
}

/** One data epoch: a sim quote frame (500 ms), about a Monad block (400 ms). */
export const EPOCH_MS = 500;

/** Dash cell (ms) for a chart at `pxPerMs`: whole epochs, as many as keep a dash 4 px or more; a fraction of an epoch
 *  (an exact divisor, so the grid stays on epoch boundaries) when one epoch is wider than 8 px. Dash and gap are one cell each. */
export function dashCell(pxPerMs: number): number {
  const epochPx = EPOCH_MS * pxPerMs;
  return epochPx >= 8 ? EPOCH_MS / Math.ceil(epochPx / 8) : EPOCH_MS * Math.ceil(4 / epochPx);
}

/** The dashes of a level held over [t0, t1] as flat [from, to, ...] pairs in the reused `out`: they sit on a grid of absolute time (even cells),
 *  so they stay on the same times however the chart scrolls, zooms or rescales. A run that really starts at `t0` (`lead`) in a gap cell
 *  paints that cell's remainder too, so any run with width shows; a run clipped at t0 keeps to the grid. */
export function dashesOf(t0: number, t1: number, cell: number, out: number[], lead = true): number[] {
  out.length = 0;
  if (!(cell > 0)) return out;
  const c0 = Math.floor(t0 / cell);
  for (let c = c0; c * cell < t1; c++) if (c % 2 === 0 || (lead && c === c0)) out.push(Math.max(t0, c * cell), Math.min(t1, (c + 1) * cell));
  return out;
}

/** Seed->history fill window: while a key is this young every span snaps, because the first data arriving late shrinks the
 *  range and easing that shrink slides lines in from the edge. */
export const SPAN_SETTLE_MS = 1_500;

/** Per-chart value-axis state, keyed by market. A key's first span (mount, pair/size switch) SNAPS to its target, as does any
 *  span during the settle window above. `both`: a held view's range, which eases outward too (nothing may jump), at a fixed
 *  pace whatever the gap since the last paint. */
export class SpanTracker {
  private key: string | null = null;
  private span: Span | null = null;
  private since = 0;
  private at = 0;
  /** true once a step has reached its target: nothing more to animate */
  settled = true;

  step(key: string, target: Span, nowMs: number, both = false): Span {
    const fresh = key !== this.key, dt = nowMs - this.at;
    if (fresh) { this.key = key; this.since = nowMs; }
    const snap = fresh || (!both && nowMs - this.since < SPAN_SETTLE_MS);
    this.span = snap ? target : easeSpan(this.span, target, both ? Math.min(dt, 50) : dt, both ? 120 : SPAN_EASE_MS, both);
    this.settled = Math.abs(this.span.mn - target.mn) + Math.abs(this.span.mx - target.mx) < 1e-3 * (target.mx - target.mn);
    if (this.settled) this.span = target;
    this.at = nowMs;
    return this.span;
  }
}
