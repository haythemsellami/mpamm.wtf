import { describe, expect, it } from 'vitest';
import { CLOCK_MAX_LAG_MS, CLOCK_SMOOTHING, QuoteClock } from './quote-viewport';

describe('QuoteClock', () => {
  it('has no offset before the first frame, so the window sits on wall time', () => {
    expect(new QuoteClock().endAt(1_000)).toBe(1_000);
  });

  it('seeds the offset from the first frame (server ahead of browser)', () => {
    const c = new QuoteClock();
    c.observe(5_300, 5_000); // frame emitted 300 ms "ahead" of the browser clock
    expect(c.endAt(5_000)).toBe(5_300);
  });

  it('glides the right edge with wall time between frames (no per-frame jumps)', () => {
    const c = new QuoteClock();
    c.observe(10_000, 10_000);
    const a = c.endAt(10_100),
      b = c.endAt(10_116),
      e = c.endAt(10_500);
    expect(b - a).toBeCloseTo(16, 6);
    expect(e - a).toBeCloseTo(400, 6);
  });

  it('smooths a jittery delivery latency with the EWMA weight', () => {
    const c = new QuoteClock();
    c.observe(1_000, 1_000); // offset 0
    c.observe(2_200, 2_000); // sample +200 -> offset += 0.1 * 200
    expect(c.endAt(2_000)).toBeCloseTo(2_000 + CLOCK_SMOOTHING * 200, 6);
  });

  it('ignores stale, duplicate and NaN frames', () => {
    const c = new QuoteClock();
    c.observe(1_000, 1_000);
    const before = c.endAt(1_500);
    c.observe(900, 1_500); // a late REST snapshot must not drag the window back
    c.observe(1_000, 1_500); // duplicate
    c.observe(Number.NaN, 1_500);
    expect(c.endAt(1_500)).toBe(before);
  });

  it('keeps aging a stalled stream leftward instead of freezing at the last frame', () => {
    const c = new QuoteClock();
    c.observe(1_000, 1_000);
    const ageAt = (now: number) => c.endAt(now) - 1_000;
    expect(ageAt(1_000)).toBe(0);
    expect(ageAt(31_000)).toBe(30_000);
  });
});

describe('QuoteClock stale seed', () => {
  it('does not seed a 30 s-old REST frame as the window edge', () => {
    const c = new QuoteClock();
    c.observe(1_000, 31_000); // the server's last frame, delivered 30 s later
    // the edge stays at wall time (minus the lag clamp), so the quote is drawn 30 s old
    expect(c.endAt(31_000)).toBe(31_000 - CLOCK_MAX_LAG_MS);
    expect(c.endAt(31_000) - 1_000).toBeGreaterThanOrEqual(29_000); // aged, not at the edge
  });

  it('slews back to live frames at most CLOCK_SMOOTHING × CLOCK_MAX_LAG_MS per frame', () => {
    const c = new QuoteClock();
    c.observe(1_000, 31_000);
    let prev = c.endAt(31_000) - 31_000;
    for (let i = 1; i <= 60; i++) {
      const now = 31_000 + i * 100;
      c.observe(now - 50, now); // live frame, 50 ms delivery latency
      const off = c.endAt(now) - now;
      expect(Math.abs(off - prev)).toBeLessThanOrEqual(CLOCK_SMOOTHING * CLOCK_MAX_LAG_MS + 1e-9);
      prev = off;
    }
    expect(prev).toBeCloseTo(-50, -1);
  });
});
