import { describe, expect, it } from 'bun:test';
import { CLOCK_MAX_LAG_MS, CLOCK_SMOOTHING, QuoteClock, SPAN_EASE_MS, easeSpan } from './quote-viewport';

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
    const a = c.endAt(10_100), b = c.endAt(10_116), e = c.endAt(10_500);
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

describe('easeSpan', () => {
  it('snaps to the target when there is no previous span', () => {
    expect(easeSpan(null, { mn: 1, mx: 2 }, 0)).toEqual({ mn: 1, mx: 2 });
  });

  it('grows outward at once, so no live price is clipped off the plot', () => {
    const prev = { mn: 10, mx: 20 };
    const next = easeSpan(prev, { mn: 5, mx: 30 }, 16);
    expect(next).toEqual({ mn: 5, mx: 30 });
  });

  it('shrinks inward with the exponential approach, never overshooting', () => {
    const prev = { mn: 0, mx: 10 };
    const target = { mn: 4, mx: 6 };
    const after = easeSpan(prev, target, SPAN_EASE_MS);
    // one time constant closes 1 - 1/e of the gap
    expect(after.mn).toBeCloseTo(4 * (1 - Math.exp(-1)), 6);
    expect(after.mx).toBeCloseTo(10 - 4 * (1 - Math.exp(-1)), 6);
    expect(after.mn).toBeGreaterThanOrEqual(0);
    expect(after.mx).toBeLessThanOrEqual(10);
  });

  it('is monotone toward the target across successive frames', () => {
    let span = { mn: 0, mx: 10 };
    const target = { mn: 4, mx: 6 };
    let prevGap = Infinity;
    for (let i = 0; i < 200; i++) { // 200 × 16 ms ≈ 10 time constants
      span = easeSpan(span, target, 16);
      const gap = span.mx - span.mn;
      expect(gap).toBeLessThanOrEqual(prevGap);
      expect(span.mn).toBeGreaterThanOrEqual(0);
      expect(span.mx).toBeLessThanOrEqual(10);
      prevGap = gap;
    }
    expect(span.mn).toBeCloseTo(4, 2);
    expect(span.mx).toBeCloseTo(6, 2);
  });

  it('snaps after a long pause (hidden tab) instead of crawling', () => {
    const next = easeSpan({ mn: 0, mx: 10 }, { mn: 4, mx: 6 }, 60_000);
    expect(next.mn).toBeCloseTo(4, 3);
    expect(next.mx).toBeCloseTo(6, 3);
  });
});
