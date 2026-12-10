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
export function easeSpan(prev: Span | null, target: Span, dtMs: number, tauMs = SPAN_EASE_MS): Span {
  if (!prev) return target;
  const k = 1 - Math.exp(-Math.max(0, dtMs) / tauMs);
  return {
    mn: target.mn < prev.mn ? target.mn : prev.mn + (target.mn - prev.mn) * k,
    mx: target.mx > prev.mx ? target.mx : prev.mx + (target.mx - prev.mx) * k,
  };
}
