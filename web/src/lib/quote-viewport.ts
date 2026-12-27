/** EWMA weight of each newly observed frame's clock sample. 0.1 means the
 *  offset settles over roughly ten frames yet still follows a real skew change. */
export const CLOCK_SMOOTHING = 0.1;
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
