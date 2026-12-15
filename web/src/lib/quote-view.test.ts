import { describe, expect, it } from 'vitest';
import { MIN_WIN_MS, panTime, panValue, scaleValue, wheelFactor, zoomTime, type HeldView } from './quote-view';

const b = { liveEnd: 100_000, maxWin: 60_000, oldest: 40_000 };
const v: HeldView = { win: 60_000, end: 100_000, y: null };

describe('time zoom / pan', () => {
  it('zooms in about the cursor, keeping its timestamp fixed', () => {
    const z = zoomTime(v, 0.5, 2, b);
    expect(z.win).toBe(30_000);
    expect(z.end - z.win * 0.5).toBe(70_000); // mid time before: 100k − 30k
  });
  it('cannot zoom out past the retained window or in past the minimum', () => {
    expect(zoomTime(v, 1, 0.1, b).win).toBe(60_000);
    expect(zoomTime(v, 1, 1e6, b).win).toBe(MIN_WIN_MS);
  });
  it('pans back to just before the oldest data and forward past NOW into blank space', () => {
    const z = zoomTime(v, 1, 2, b); // 30 s on the right edge
    expect(panTime(z, 0.5, b).end).toBe(85_000);
    expect(panTime(z, 10, b).end).toBe(62_500); // oldest 40k, a quarter span of slack
    expect(panTime(z, -10, b).end).toBe(122_500); // NOW + 0.75 span
  });
});

describe('value zoom / pan / axis', () => {
  const y = { mn: 100, mx: 110 };
  it('drags the chart down = range up', () => {
    expect(panValue(y, 0.1)).toEqual({ mn: 101, mx: 111 });
  });
  it('axis drag down zooms in, up zooms out, centred', () => {
    const d = scaleValue(y, 0.1), u = scaleValue(y, -0.1);
    expect(d.mx - d.mn).toBeLessThan(10); expect(u.mx - u.mn).toBeGreaterThan(10);
    expect((d.mn + d.mx) / 2).toBeCloseTo(105);
  });
  it('keeps the axis range finite and open however far it is dragged', () => {
    let a = y, b = y;
    for (let i = 0; i < 50; i++) { a = scaleValue(a, 0.9); b = scaleValue(b, -0.9); }
    expect(a.mx).toBeGreaterThan(a.mn);
    expect(b.mx - b.mn).toBeLessThanOrEqual(2 * 105 * 10 + 1e-6);
  });
  it('wheel up zooms in, line mode is stronger per tick', () => {
    expect(wheelFactor(-100, 0)).toBeGreaterThan(1);
    expect(wheelFactor(-3, 1)).toBeGreaterThan(wheelFactor(-3, 0));
  });
});
