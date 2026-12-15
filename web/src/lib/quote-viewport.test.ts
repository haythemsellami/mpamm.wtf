import { describe, expect, it } from 'vitest';
import { CLOCK_MAX_LAG_MS, CLOCK_SMOOTHING, QuoteClock, SPAN_EASE_MS, SPAN_SETTLE_MS, EPOCH_MS, SpanTracker, dashCell, dashesOf, easeSpan } from './quote-viewport';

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

describe('dashes', () => {
  it('keep a cell of whole epochs (4-8 px) or an exact fraction of one', () => {
    expect(dashCell(0.1)).toBe(EPOCH_MS / 7); // 50 px per epoch -> 7.1 px cells
    expect(dashCell(0.001)).toBe(EPOCH_MS * 8); // 0.5 px per epoch -> 4 px cells
    for (const px of [0.0005, 0.003, 0.0166, 0.25]) { const c = dashCell(px) * px; expect(c).toBeGreaterThanOrEqual(4); expect(c).toBeLessThanOrEqual(8.01); }
  });
  it('sit on absolute time: the same dashes however the segment is cut', () => {
    const cut = (t0: number, t1: number) => [...dashesOf(t0, t1, 100, [])];
    expect(cut(50, 450)).toEqual([50, 100, 200, 300, 400, 450]);
    expect(cut(250, 450)).toEqual([250, 300, 400, 450]); // a later start keeps the same dashes
    expect(cut(120, 180)).toEqual([120, 180]); // a run wholly inside a gap cell still shows
    expect(cut(130, 350)).toEqual([130, 200, 200, 300]); // starts in a gap cell: its remainder joins the next dash
    // a run clipped at the window edge (not `lead`) keeps to the grid: no remainder fill when the edge is in a gap cell
    expect(dashesOf(1130, 1450, 100, [], false)).toEqual([1200, 1300, 1400, 1450]);
    expect(dashesOf(1130, 1450, 100, [])).toEqual([1130, 1200, 1200, 1300, 1400, 1450]);
    expect(dashesOf(1e12, 1e12 + 1e3, -4500, [])).toEqual([]); // a negative cell never loops
  });
});

describe('SpanTracker', () => {
  const far = { mn: 10, mx: 20 }, near = { mn: 100, mx: 110 };

  it('snaps the first span of a key to its target, with no animation', () => {
    const t = new SpanTracker();
    expect(t.step('A', far, 1_000)).toEqual(far);
  });

  it('keeps snapping while the key settles (seed, then history)', () => {
    const t = new SpanTracker();
    t.step('A', far, 1_000);
    expect(t.step('A', { mn: 12, mx: 18 }, 1_050)).toEqual({ mn: 12, mx: 18 }); // shrink, still settling
  });

  it('snaps a new key and its settle-window shrink', () => {
    const t = new SpanTracker();
    t.step('A', far, 1_000);
    expect(t.step('B', near, 5_000)).toEqual(near);
    expect(t.step('B', { mn: 102, mx: 108 }, 5_050)).toEqual({ mn: 102, mx: 108 });
  });

  it('tweens a live shrink once settled, and still grows at once', () => {
    const t = new SpanTracker();
    t.step('A', far, 1_000);
    t.step('A', far, 1_000 + SPAN_SETTLE_MS + 100);
    const shrunk = t.step('A', { mn: 12, mx: 18 }, 1_000 + SPAN_SETTLE_MS + 150);
    expect(shrunk.mn).toBeGreaterThan(10); expect(shrunk.mn).toBeLessThan(12);
    expect(shrunk.mx).toBeLessThan(20); expect(shrunk.mx).toBeGreaterThan(18);
    expect(t.step('A', { mn: 5, mx: 25 }, 1_000 + SPAN_SETTLE_MS + 200)).toEqual({ mn: 5, mx: 25 });
  });

  it('snaps up to the settle boundary and eases from it', () => {
    const t = new SpanTracker();
    t.step('A', far, 1_000);
    const s = { mn: 12, mx: 18 };
    expect(t.step('A', far, 1_000 + SPAN_SETTLE_MS - 1)).toEqual(far); // last snapping ms
    const e = t.step('A', s, 1_000 + SPAN_SETTLE_MS); // first easing ms: shrink eases
    expect(e.mn).toBeGreaterThan(10); expect(e.mn).toBeLessThan(12);
  });
});

describe('SpanTracker held steps', () => {
  it('ease both ways toward the target and report when they have arrived', () => {
    const t = new SpanTracker();
    t.step('k', { mn: 0, mx: 10 }, 0, true);
    const up = t.step('k', { mn: 0, mx: 20 }, 100, true);
    expect(up.mx).toBeGreaterThan(10); expect(up.mx).toBeLessThan(20); expect(t.settled).toBe(false);
    let st = up;
    for (let n = 2; n < 80; n++) st = t.step('k', { mn: 0, mx: 20 }, n * 100, true);
    expect(st).toEqual({ mn: 0, mx: 20 }); expect(t.settled).toBe(true);
    expect(t.step('k', { mn: 0, mx: 5 }, 8_100, true).mx).toBeLessThan(20); // inward too, after an idle gap, without snapping
  });
});
