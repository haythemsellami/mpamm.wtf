import { describe, expect, it } from 'vitest';
import { MIN_WIN_MS, panTime, panValue, scaleValue, timeWindow, wheelFactor, zoomTime, type QuoteView } from './quote-view';

const b = { liveEnd: 100_000, maxWin: 60_000, oldest: 40_000 };
const live: QuoteView = { win: 60_000, offset: 0, y: null };

describe('time zoom / pan', () => {
  it('ends the window at NOW plus the offset, so the same view keeps moving with the market', () => {
    const v: QuoteView = { win: 20_000, offset: -5_000, y: null };
    expect(timeWindow(v, b).end).toBe(95_000);
    expect(timeWindow(v, { ...b, liveEnd: 101_000 }).end).toBe(96_000); // a second later the window is a second later
  });
  it('zooms in about the cursor, keeping its time fixed relative to NOW', () => {
    const z = zoomTime(live, 0.5, 2, b);
    expect(z).toEqual({ win: 30_000, offset: -15_000, y: null });
    expect(timeWindow(z, b).end - z.win * 0.5).toBe(70_000); // mid time before: 100k − 30k
  });
  it('keeps NOW on the right edge when zooming about it (the toolbar buttons)', () => {
    const z = zoomTime(live, 1, 1.5, b);
    expect(z).toEqual({ win: 40_000, offset: 0, y: null });
    expect(zoomTime(z, 1, 1 / 1.5, b)).toEqual(live);
  });
  it('cannot zoom out past the retained window or in past the minimum', () => {
    expect(zoomTime(live, 1, 0.1, b).win).toBe(60_000);
    expect(zoomTime(live, 1, 1e6, b).win).toBe(MIN_WIN_MS);
  });
  it('comes back to exactly the default after wheeling in and out about one point', () => {
    for (const fx of [0.13, 0.5, 0.71]) {
      let v = live;
      for (let i = 0; i < 5; i++) v = zoomTime(v, fx, wheelFactor(-120, 0), b);
      expect(v.offset).toBeLessThan(0);
      for (let i = 0; i < 5; i++) v = zoomTime(v, fx, wheelFactor(120, 0), b);
      expect(v).toEqual(live); // not a float residue away, which would keep Reset view up and trap the page scroll
    }
  });
  it('pans back to just before the oldest data and forward past NOW into blank space', () => {
    const z = zoomTime(live, 1, 2, b); // 30 s, NOW on the right edge
    expect(panTime(z, 0.5, b).offset).toBe(-15_000); // dragged right: looks back
    expect(panTime(z, -0.5, b).offset).toBe(15_000); // dragged left: room past NOW
    expect(panTime(z, 10, b).offset).toBe(-37_500); // ends at 62.5k: the oldest (40k) plus a quarter span of slack
    expect(panTime(z, -10, b).offset).toBe(22_500); // NOW + 0.75 span
  });
  it('re-clamps a stored offset to the history retained now', () => {
    const back: QuoteView = { win: 30_000, offset: -37_500, y: null };
    expect(timeWindow(back, { ...b, oldest: 90_000 })).toEqual({ win: 30_000, offset: -7_500, end: 92_500 }); // a quarter span back
  });
  it('leaves the price range alone when time zooms or pans', () => {
    const y = { mn: 1, mx: 2 },
      v: QuoteView = { win: 30_000, offset: -1_000, y };
    expect(zoomTime(v, 0.3, 2, b).y).toBe(y);
    expect(panTime(v, 0.2, b).y).toBe(y);
  });
});

describe('value zoom / pan / axis', () => {
  const y = { mn: 100, mx: 110 };
  it('drags the chart down = range up', () => {
    expect(panValue(y, 0.1)).toEqual({ mn: 101, mx: 111 });
  });
  it('axis drag down zooms in, up zooms out, centred', () => {
    const d = scaleValue(y, 0.1),
      u = scaleValue(y, -0.1);
    expect(d.mx - d.mn).toBeLessThan(10);
    expect(u.mx - u.mn).toBeGreaterThan(10);
    expect((d.mn + d.mx) / 2).toBeCloseTo(105);
  });
  it('keeps the axis range finite and open however far it is dragged', () => {
    let a = y,
      b = y;
    for (let i = 0; i < 50; i++) {
      a = scaleValue(a, 0.9);
      b = scaleValue(b, -0.9);
    }
    expect(a.mx).toBeGreaterThan(a.mn);
    expect(b.mx - b.mn).toBeLessThanOrEqual(2 * 105 * 10 + 1e-6);
  });
  it('wheel up zooms in, line mode is stronger per tick', () => {
    expect(wheelFactor(-100, 0)).toBeGreaterThan(1);
    expect(wheelFactor(-3, 1)).toBeGreaterThan(wheelFactor(-3, 0));
  });
});
