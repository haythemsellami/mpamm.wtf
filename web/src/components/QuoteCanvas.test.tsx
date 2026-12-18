// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteSnapshot, VenueMeta } from '@shared';
import type { QuotePoint } from '../lib/quote-series';
import { STALE_AFTER_MS } from '../lib/freshness';
import { QuoteCanvas } from './QuoteCanvas';
import { chartFills } from '../lib/chart-fills';
import { resetChartPrefs, setChartPrefs, setHoverTs } from '../lib/chart-prefs';
import { fmtUsd } from '../lib/format';

const { dashboard, runCalls } = vi.hoisted(() => ({ dashboard: {} as Record<string, unknown>, runCalls: { n: 0 } }));
vi.mock('../store', () => ({ useDashboard: () => dashboard }));
// the shared fills feed is covered in chart-fills.test.tsx; no network here
vi.mock('../lib/chart-fills', async (importOriginal) => ({ ...(await importOriginal<typeof import('../lib/chart-fills')>()), useChartFills: () => {} }));
// counts run building, which must happen per data frame, not per paint
vi.mock('../lib/quote-series', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/quote-series')>();
  return {
    ...mod,
    continuousQuoteRuns: (...args: Parameters<typeof mod.continuousQuoteRuns>) => { runCalls.n++; return mod.continuousQuoteRuns(...args); },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const venue: VenueMeta = { id: 'a', name: 'Venue A', color: { light: '#111111', dark: '#eeeeee' }, kind: 'amm', role: 'venue' };
const points: QuotePoint[] = [
  { block: 1, ts: 90_000, bid: 99, ask: 101, mid: 100 },
  { block: 2, ts: 99_800, bid: 99.5, ask: 101.5, mid: 100.5 },
];
// frame emitted 200 ms before wall time 100 000, so the window edge is wall time − 200 ms
const quotes: QuoteSnapshot = { block: 2, monUsd: 1, ts: 99_800, rows: [] };

// Canvas geometry the component derives: a 1000 × 360 CSS-px canvas, a 10 px left
// pad and the price scale on the right: a measured gutter of 58 px (the 30 px stub
// text plus 12, floored at 58).
const W = 60_000, PAD_L = 10, PAD_R = 58, PLOT_W = 1000 - PAD_L - PAD_R;

let calls: Array<[string, unknown[]]> = [];
let queue: Map<number, FrameRequestCallback>;
let nextId = 0;
let rafNow = 0;
let root: Root;
let container: HTMLDivElement;

// Records every 2-D context call; measureText is the only one that returns a value.
const ctx = new Proxy({} as Record<string, unknown>, {
  get(target, key) {
    if (typeof key !== 'string') return undefined;
    if (key === 'measureText') return () => ({ width: 30 });
    if (key === 'stroke') return () => { calls.push([key, [target.lineWidth]]); };
    if (!(key in target)) target[key] = (...args: unknown[]) => { calls.push([key, args]); };
    return target[key];
  },
  set(target, key, value) { target[key as string] = value; return true; },
});

const repaints = () => calls.filter(([k]) => k === 'clearRect').length;
const xs = () => calls.flatMap(([k, a]) => (k === 'moveTo' || k === 'lineTo') ? [a[0] as number] : []);
/** x of every series vertex: the calls after the plot clip (grid lines come before it) */
const seriesXs = () => {
  const from = calls.findIndex(([k]) => k === 'clip');
  return calls.slice(from).flatMap(([k, a]) => (k === 'moveTo' || k === 'lineTo') ? [a[0] as number] : []);
};
/** numeric y-axis labels of the last paint */
const axisLabels = () => calls.flatMap(([k, a]) => k === 'fillText' && /^-?\d+(\.\d+)?$/.test(a[0] as string) ? [Number(a[0])] : []);
/** runs every pending animation-frame callback once, `dt` ms after the previous frame */
function frame(dt = 100) {
  rafNow += dt;
  act(() => {
    for (const [id, cb] of [...queue]) { queue.delete(id); cb(rafNow); }
  });
}
/** delivers a new data frame (the store bumps `frame` and swaps `quotes`) */
function dataFrame(patch: Record<string, unknown> = {}, ui = <QuoteCanvas />) {
  Object.assign(dashboard, { frame: (dashboard.frame as number) + 1, quotes: { ...quotes }, ...patch });
  act(() => root.render(ui));
}
/** contiguous samples every 400 ms from `from` through `to`, the level stepping up a little each block */
const ramp = (from: number, to: number): QuotePoint[] =>
  Array.from({ length: (to - from) / 400 + 1 }, (_, i) => ({ block: i + 1, ts: from + i * 400, bid: 99 + i / 50, ask: 101 + i / 50, mid: 100 + i / 50 }));
/** the frame after `points`: block 3 at `ts`, a step up */
const nextFrame = (ts: number) => ({ quotes: { ...quotes, block: 3, ts }, series: { a: { points: [...points, { block: 3, ts, bid: 99.6, ask: 101.6, mid: 100.6 }] } } });

// Pointer input lands on the chart's wrapper; jsdom lays nothing out, so client coordinates are canvas coordinates.
const plot = () => container.querySelector('canvas')!.parentElement!;
const byLabel = (l: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${l}"]`);
const pointer = (type: string, x: number, y: number, pointerType = '') =>
  act(() => { plot().dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, pointerType })); });
const drag = (x0: number, y0: number, x1: number, y1: number) => { pointer('pointerdown', x0, y0); pointer('pointermove', x1, y1); pointer('pointerup', x1, y1); };
const hover = (x: number, y: number) => pointer('pointermove', x, y, 'mouse');
const dblclick = (x: number, y: number) => act(() => { plot().dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: x, clientY: y })); });
/** one paint at wall time `now` (the clock puts NOW 200 ms behind it, where the frames are) */
function paintAt(now: number) { vi.setSystemTime(now); calls = []; frame(); }
/** x of a sample at `ts` in a window `win` wide whose right edge sits `offset` past NOW */
const sampleX = (ts: number, now: number, win = W, offset = 0) => PAD_L + (ts - (now - 200 + offset - win)) / win * PLOT_W;
const drawnAt = (x: number) => seriesXs().some((v) => Math.abs(v - x) < 1e-6);
/** the price scale's gridline labels, and the axis tags (mid, best bid, best ask) of the last paint */
const gridLabels = () => calls.flatMap(([k, a]) => (k === 'fillText' && a[1] === 1000 - PAD_R + 6 ? [a[0] as string] : []));
const tags = () => calls.flatMap(([k, a]) => (k === 'fillText' && a[1] === 1000 - PAD_R + 4 ? [a[0] as string] : []));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(100_000);
  calls = [];
  queue = new Map();
  nextId = 0;
  rafNow = 0;
  runCalls.n = 0;
  Object.assign(dashboard, {
    pair: 'MON/USDC', size: 100, theme: 'dark', displayVenues: [venue], baselines: [], venues: [venue],
    venueToggles: { a: true }, referenceFor: () => null, venuesById: {}, quotes, frame: 1, series: { a: { points } },
  });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { nextId += 1; queue.set(nextId, cb); return nextId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { queue.delete(id); });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1000 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 360 });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, value: () => ctx });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  resetChartPrefs();
  try { act(() => root.unmount()); } catch { /* already unmounted by the test */ }
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLCanvasElement.prototype as { getContext?: unknown }).getContext;
});

describe('QuoteCanvas motion', () => {
  it('caps idle animation paints at 15–20 per second', () => {
    act(() => root.render(<QuoteCanvas />));
    const before = repaints();
    for (let i = 0; i < 60; i++) frame(1000 / 60); // one second at 60 Hz
    expect(repaints() - before).toBeGreaterThanOrEqual(15);
    expect(repaints() - before).toBeLessThanOrEqual(20);
  });

  it('keeps scrolling a zoomed-in chart between data frames, at the paint cap rather than the whole window\'s shift pace', () => {
    // a 232 px plot: the whole window shifts half a pixel every 129 ms, a 4 s one every 9 ms
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 300 });
    act(() => root.render(<QuoteCanvas />));
    const idlePaints = () => {
      for (let i = 0; i < 72; i++) frame(1000 / 60); // past the second of faster paints after a click
      const before = repaints();
      for (let i = 0; i < 60; i++) frame(1000 / 60);
      return repaints() - before;
    };
    expect(idlePaints()).toBeLessThanOrEqual(9);
    act(() => { for (let i = 0; i < 8; i++) byLabel('Zoom in')!.click(); }); // down to the 4 s minimum
    expect(idlePaints()).toBeGreaterThanOrEqual(15);
  });

  it('moves the window edge with the wall clock, so a held quote slides left between frames', () => {
    act(() => root.render(<QuoteCanvas />));
    // x of the newest sample: window start = wall time − 200 ms − 60 s
    const xAt = (now: number) => PAD_L + (99_800 - (now - 200 - W)) / W * PLOT_W;

    calls = [];
    frame();
    expect(xs().some((x) => Math.abs(x - xAt(100_000)) < 1e-6)).toBe(true); // 990: the right edge

    vi.setSystemTime(101_000);
    calls = [];
    frame();
    expect(xs().some((x) => Math.abs(x - xAt(101_000)) < 1e-6)).toBe(true); // ≈974.47: slid left 1 s
  });

  it('stops the held level 1.5 s after the last sample when the stream stalls', () => {
    act(() => root.render(<QuoteCanvas />));
    vi.setSystemTime(145_000); // 45 s without a frame
    calls = [];
    frame();
    // window [84 800, 144 800]: the hold ends at 99 800 + 1 500, far left of the edge (990)
    const holdX = PAD_L + (101_300 - 84_800) / W * PLOT_W;
    expect(Math.max(...seriesXs())).toBeCloseTo(holdX, 6);
  });

  it('paints a data frame once, on the next animation frame', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    const before = repaints();
    dataFrame();
    expect(repaints()).toBe(before); // no paint from the data effect itself
    frame(1); // inside the 50 ms cap: the owed data paint still lands
    expect(repaints()).toBe(before + 1);
  });

  it('builds runs per data frame, not per paint', () => {
    act(() => root.render(<QuoteCanvas />));
    const built = runCalls.n;
    expect(built).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) frame();
    expect(runCalls.n).toBe(built);
    dataFrame();
    expect(runCalls.n).toBe(2 * built);
  });

  it('rebuilds the scene during a stall, once per stale period', () => {
    act(() => root.render(<QuoteCanvas />));
    const built = runCalls.n;
    vi.setSystemTime(101_000);
    frame();
    expect(runCalls.n).toBe(built); // 1 s since the last build
    vi.setSystemTime(102_000);
    frame();
    expect(runCalls.n).toBe(2 * built); // past 1.5 s: window and labels move on
    frame();
    expect(runCalls.n).toBe(2 * built);
  });

  it('pauses while the canvas is off-screen and resumes on return', () => {
    let observe: IntersectionObserverCallback = () => {};
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: IntersectionObserverCallback) { observe = cb; }
      observe() {}
      disconnect() {}
    });
    const visible = (isIntersecting: boolean) =>
      act(() => observe([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver));
    act(() => root.render(<QuoteCanvas />));
    expect(queue.size).toBe(1);
    visible(false);
    expect(queue.size).toBe(0);
    const before = repaints();
    dataFrame();
    expect(repaints()).toBe(before); // nothing painted off-screen
    visible(true);
    expect(queue.size).toBe(1);
    frame();
    expect(repaints()).toBe(before + 1);
  });

  it('repaints only on data frames under prefers-reduced-motion', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
    }));
    act(() => root.render(<QuoteCanvas />));
    expect(queue.size).toBe(0); // no animation loop
    const before = repaints();
    expect(before).toBeGreaterThan(0);
    dataFrame();
    expect(repaints()).toBe(before + 1);
  });

  it('sets the value range only from levels that are drawn', () => {
    // a pre-window level at 50/500, then a skipped block: its run is not drawn
    const gap: QuotePoint[] = [{ block: 1, ts: 30_000, bid: 50, ask: 500, mid: 275 }, { ...points[0], block: 3 }, { ...points[1], block: 4 }];
    dashboard.series = { a: { points: gap } };
    act(() => root.render(<QuoteCanvas />));
    calls = [];
    frame();
    expect(Math.max(...axisLabels())).toBeLessThan(110);
    // contiguous, it is the anchor drawn from the left edge, so it counts
    dashboard.series = { a: { points: [gap[0], { ...points[0], block: 2 }, { ...points[1], block: 3 }] } };
    dataFrame();
    calls = [];
    frame();
    expect(Math.max(...axisLabels())).toBeGreaterThan(400);
  });

  it('counts a live frame past the smoothed clock edge toward the range', () => {
    // 99 950 is 150 ms past the edge (wall time − 200 ms): a frame faster than the smoothed latency
    const fast: QuotePoint[] = [...points, { block: 3, ts: 99_950, bid: 99.5, ask: 300, mid: 150 }];
    dashboard.series = { a: { points: fast } };
    act(() => root.render(<QuoteCanvas />));
    calls = [];
    frame();
    expect(Math.max(...axisLabels())).toBeGreaterThan(250);
  });

  it('steps a dashed bid at the sample time, inside its dash', () => {
    // 95 200 sits in the dash cell [95 000, 95 500) at this width (500 ms cells)
    const bid: QuotePoint[] = [{ ...points[0], ask: null }, { block: 2, ts: 95_200, bid: 99.5, ask: null, mid: 100 }, { ...points[1], block: 3, ask: null }];
    dashboard.series = { a: { points: bid } };
    act(() => root.render(<QuoteCanvas />));
    calls = [];
    frame();
    const from = calls.findIndex(([k]) => k === 'clip');
    const line = calls.slice(from).filter(([k]) => k === 'lineTo').map(([, a]) => a as number[]);
    expect(line.some((a, i) => i > 0 && a[0] === line[i - 1][0] && a[1] !== line[i - 1][1])).toBe(true); // a riser
  });

  it('pins bid dashes to absolute time as the window scrolls', () => {
    // one contiguous run anchored before the window; 500 ms cells, so dashes sit on even multiples of 500 ms
    const bid = (block: number, ts: number): QuotePoint => ({ block, ts, bid: 99, ask: null, mid: null });
    dashboard.series = { a: { points: [bid(1, 30_000), bid(2, 99_800)] } };
    setChartPrefs({ nbbo: false });
    const cellPx = (500 * PLOT_W) / W;
    // scroll by a gap cell and a dash cell, so the window edge lands in each in turn
    for (const now of [100_000, 100_500, 101_000, 101_500]) {
      vi.setSystemTime(now);
      act(() => root.render(<QuoteCanvas />));
      calls = [];
      frame();
      const path = calls.slice(calls.findIndex(([k]) => k === 'clip')).filter(([k]) => k === 'moveTo' || k === 'lineTo');
      const dashes: Array<[number, number]> = [];
      for (const [k, a] of path) {
        const x = (a as number[])[0];
        if (k === 'moveTo') dashes.push([x, x]); else dashes[dashes.length - 1][1] = x;
      }
      expect(dashes.length).toBeGreaterThan(50);
      for (let i = 1; i < dashes.length; i++) {
        expect(dashes[i][0] - dashes[i - 1][1]).toBeCloseTo(cellPx, 6); // (the first and last dashes are cut by the window) a full gap cell between dashes: no edge fill
        if (i > 1 && i < dashes.length - 1) expect(dashes[i][1] - dashes[i][0]).toBeCloseTo(cellPx, 6);
      }
    }
  });

  it('shows a bid run inside a gap cell', () => {
    // 500 ms cells: the run [95 600, 95 900] sits in the gap cell [95 500, 96 000)
    const bid = (block: number, ts: number): QuotePoint => ({ block, ts, bid: 99, ask: null, mid: null });
    dashboard.series = { a: { points: [bid(4, 95_600), bid(5, 95_900), bid(7, 99_800)] } };
    setChartPrefs({ nbbo: false }); // the best-quote and mid lines would add their own moves
    act(() => root.render(<QuoteCanvas />));
    calls = [];
    frame();
    const from = calls.findIndex(([k]) => k === 'clip');
    const moves = calls.slice(from).filter(([k]) => k === 'moveTo');
    expect(moves.length).toBeGreaterThan(0);
    expect((moves[0][1] as number[])[0]).toBeCloseTo(PAD_L + (95_600 - (99_800 - W)) * PLOT_W / W, 0);
  });

  it('paints no series when the canvas is narrower than its gutters', () => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 60 });
    act(() => root.render(<QuoteCanvas />));
    frame();
    expect(calls.some(([k]) => k === 'clip')).toBe(false);
  });

  it('keeps a retina ratio on a typical desktop canvas, and caps only past the budget', () => {
    const size = () => { const cv = container.querySelector('canvas')!; return [cv.width, cv.height]; };
    vi.stubGlobal('devicePixelRatio', 2);
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1280 });
    act(() => root.render(<QuoteCanvas />));
    frame();
    expect(size()).toEqual([2560, 720]); // 1.84 M px, inside the 4 M px budget
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 3000 });
    vi.stubGlobal('devicePixelRatio', 3);
    frame();
    const k = Math.sqrt(4e6 / (3000 * 360)); // ratio is continuous, not a half-step floor
    expect(size()).toEqual([Math.round(3000 * k), Math.round(360 * k)]);
  });

  it('never raises the ratio above the device ratio when zoomed out', () => {
    vi.stubGlobal('devicePixelRatio', 0.5);
    act(() => root.render(<QuoteCanvas />));
    frame();
    const cv = container.querySelector('canvas')!;
    expect([cv.width, cv.height]).toEqual([500, 180]);
  });

  it('draws repeated levels with the path of the deduplicated run', () => {
    const series = () => {
      const from = calls.findIndex(([k]) => k === 'clip');
      return calls.slice(from).filter(([k]) => k === 'moveTo' || k === 'lineTo');
    };
    const held = [92_000, 94_000].map((ts, i) => ({ ...points[0], block: 2 + i, ts }));
    dashboard.series = { a: { points: [points[0], ...held, { ...points[1], block: 4 }] } };
    act(() => root.render(<QuoteCanvas />));
    calls = [];
    frame();
    const dense = series();
    dashboard.series = { a: { points } };
    dataFrame();
    calls = [];
    frame();
    expect(dense).toEqual(series());
  });

  it('cancels the frame loop on unmount and paints nothing afterwards', () => {
    act(() => root.render(<QuoteCanvas />));
    const pending = [...queue.keys()];
    expect(pending).toHaveLength(1);
    act(() => root.unmount());
    expect(queue.size).toBe(0); // cancelAnimationFrame removed the pending callback
    const after = repaints();
    frame();
    expect(repaints()).toBe(after);
  });
});

describe('QuoteCanvas controls', () => {
  const wheel = (init: WheelEventInit) => act(() => {
    container.querySelector('canvas')!.parentElement!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init }));
  });
  const resetShown = () => byLabel('Reset view') !== null;
  /** the toolbar's left group, in order */
  const leftLabels = () => [...byLabel('Zoom out')!.parentElement!.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));

  it('toggles the volume bars from the toolbar, and the step buttons follow it', () => {
    act(() => root.render(<QuoteCanvas />));
    const volume = () => container.querySelector<HTMLButtonElement>('button[aria-label="Volume bars"]')!;
    expect(volume().getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector('button[aria-label^="Volume step"]')).toBeNull();
    act(() => volume().click());
    expect(volume().getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('button[aria-label^="Volume step"]')).not.toBeNull();
    act(() => volume().click());
    expect(container.querySelector('button[aria-label^="Volume step"]')).toBeNull();
  });

  it('has no pause control, and adds Reset view last once a ctrl-wheel zoom changes the view', () => {
    act(() => root.render(<QuoteCanvas />));
    expect(leftLabels()).toEqual(['Zoom out', 'Zoom in', 'Best bid and ask', 'Swaps (executed swap dots)', 'Volume bars']);
    wheel({ ctrlKey: true, deltaY: -200, clientX: 500, clientY: 100 });
    // appended, so it never moves a button under the pointer
    expect(leftLabels()).toEqual(['Zoom out', 'Zoom in', 'Best bid and ask', 'Swaps (executed swap dots)', 'Volume bars', 'Reset view']);
    expect(byLabel('Reset view')!.hasAttribute('aria-pressed')).toBe(false); // an action, not a toggle
  });

  it('lets the page scroll on a wheel that cannot zoom the whole live window further out, again once zoomed back out', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    const out = () => {
      const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 200, clientX: 942, clientY: 100 });
      act(() => { plot().dispatchEvent(e); });
      return e.defaultPrevented;
    };
    expect(out()).toBe(false);
    expect(resetShown()).toBe(false);
    wheel({ deltaY: -200, clientX: 942, clientY: 100 }); // in, about NOW
    expect(out()).toBe(true); // back out: the wheel zoomed
    expect(resetShown()).toBe(false); // to exactly the default view...
    expect(out()).toBe(false); // ...so the page scrolls again
  });

  it('zooms on a plain wheel over the plot', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    wheel({ deltaY: -200, clientX: 500, clientY: 100 });
    expect(resetShown()).toBe(true);
  });

  it('zooms time only on a wheel over the price axis (the price range keeps fitting), and Reset view restores the view', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    const span = () => { const l = axisLabels(); return Math.max(...l) - Math.min(...l); };
    calls = []; frame(); const before = span();
    wheel({ ctrlKey: true, deltaY: -300, clientX: 990, clientY: 100 }); // right of the plot: the price axis
    calls = []; frame();
    expect(resetShown()).toBe(true);
    expect(span()).toBeCloseTo(before, 6);
    act(() => { byLabel('Reset view')!.click(); });
    expect(resetShown()).toBe(false);
  });

  it('shows no Reset view when a zoom changes nothing (zoom out at the full window)', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    act(() => { byLabel('Zoom out')!.click(); });
    expect(resetShown()).toBe(false);
  });

  it('keeps a button zoom when its double-click bubbles to the chart', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    act(() => { byLabel('Zoom in')!.click(); byLabel('Zoom in')!.click(); byLabel('Zoom in')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(resetShown()).toBe(true);
    act(() => { plot().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(resetShown()).toBe(false); // a double-click on the plot still resets
  });

  it('draws the price scale on the right', () => {
    act(() => root.render(<QuoteCanvas />));
    calls = []; frame();
    const label = calls.find(([k, a]) => k === 'fillText' && /^\d+\.\d+$/.test(a[0] as string))!;
    expect(label[1][1] as number).toBeGreaterThan(1000 - PAD_R);
  });

  it('resets the view when the pair changes', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    wheel({ deltaY: -300, clientX: 990, clientY: 100 });
    expect(resetShown()).toBe(true);
    dashboard.pair = 'ETH/USDC';
    act(() => root.render(<QuoteCanvas />));
    expect(resetShown()).toBe(false);
  });
});

// Every interaction leaves the chart live: its window keeps ending at NOW + offset, so samples slide left as wall time passes
// and a new frame is drawn the moment it arrives. Expected x values come from the view's definition, not from the component.
describe('QuoteCanvas live view', () => {
  it.each<[string, boolean]>([['the page', false], ['the pop-out', true]])('zooms in from the toolbar with NOW on the right edge, and keeps streaming (%s)', (_, fill) => {
    const ui = <QuoteCanvas fill={fill} />, win = W / 1.5;
    act(() => root.render(ui));
    frame();
    act(() => { byLabel('Zoom in')!.click(); });
    paintAt(100_000);
    expect(drawnAt(sampleX(90_000, 100_000, win))).toBe(true); // 40 s across the plot
    expect(Math.max(...seriesXs())).toBeCloseTo(PAD_L + PLOT_W, 6); // the newest level reaches the right edge: NOW
    paintAt(101_000);
    expect(drawnAt(sampleX(99_800, 101_000, win))).toBe(true); // a second later it sits a second further left
    dataFrame(nextFrame(100_800), ui);
    paintAt(101_000);
    expect(drawnAt(sampleX(99_800, 101_000, win))).toBe(true);
    expect(Math.max(...seriesXs())).toBeCloseTo(PAD_L + PLOT_W, 6); // the new frame lands on the right edge
  });

  it('zooms the wheel about the cursor and keeps the window moving with NOW', () => {
    dashboard.series = { a: { points: [
      { block: 1, ts: 40_000, bid: 99, ask: 101, mid: 100 }, { block: 2, ts: 80_000, bid: 99.2, ask: 101.2, mid: 100.2 }, { block: 3, ts: 99_800, bid: 99.5, ask: 101.5, mid: 100.5 },
    ] } };
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    act(() => { plot().dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -300, clientX: PAD_L + PLOT_W / 2, clientY: 100 })); });
    // a wheel factor of e^0.45 about the middle: the right edge moves back by half the span taken off
    const win = W * Math.exp(-0.45), off = (win - W) / 2;
    paintAt(100_000);
    expect(drawnAt(sampleX(80_000, 100_000, win, off))).toBe(true);
    paintAt(101_000);
    expect(drawnAt(sampleX(80_000, 101_000, win, off))).toBe(true);
  });

  it.each<[string, number, number, number, number]>([
    ['dragging the price axis', 980, 150, 980, 200],
    ['dragging the plot straight down', 500, 150, 500, 180],
  ])('%s moves only the prices: time keeps streaming', (_, x0, y0, x1, y1) => {
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    const fitted = gridLabels();
    drag(x0, y0, x1, y1);
    paintAt(100_000);
    expect(gridLabels()).not.toEqual(fitted);
    expect(byLabel('Reset view')).not.toBeNull();
    paintAt(101_000);
    expect(drawnAt(sampleX(99_800, 101_000))).toBe(true); // the whole window, still sliding with NOW
    dataFrame(nextFrame(100_800));
    paintAt(101_000);
    expect(Math.max(...seriesXs())).toBeCloseTo(PAD_L + PLOT_W, 6); // and the new frame is drawn at NOW
  });

  it('pans back through the buffer while the window keeps moving with NOW', () => {
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    drag(500, 150, 600, 150); // 100 px right: looks back
    const off = -100 / PLOT_W * W;
    paintAt(100_000);
    expect(drawnAt(sampleX(90_000, 100_000, W, off))).toBe(true);
    paintAt(101_000);
    expect(drawnAt(sampleX(90_000, 101_000, W, off))).toBe(true); // a second later, a second further left
    paintAt(107_000);
    expect(drawnAt(sampleX(99_800, 107_000, W, off))).toBe(true); // the newest sample has scrolled in at the right
  });

  it('draws a view panned back out to its right edge between scene builds', () => {
    dashboard.series = { a: { points: ramp(40_200, 99_800) } };
    setChartPrefs({ nbbo: false }); // the best-quote line holds its own last piece to the edge: measure the venue's lines
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    drag(500, 150, 600, 150); // looks back 6.4 s: the newest frames are past the right edge
    paintAt(100_000); // the scene is built for this window...
    paintAt(101_000); // ...which moves on a second before the next build
    expect(Math.max(...seriesXs())).toBeGreaterThanOrEqual(PAD_L + PLOT_W);
  });

  it('stops the live line at NOW when the view has room past it, and keeps streaming', () => {
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    drag(500, 150, 300, 150); // 200 px left: blank space past NOW
    const off = 200 / PLOT_W * W, nowX = sampleX(99_800, 100_000, W, off);
    paintAt(100_000);
    expect(Math.max(...seriesXs())).toBeCloseTo(nowX, 6); // not the right edge, nor 1.5 s of hold into the blank space
    vi.setSystemTime(100_400);
    dataFrame(nextFrame(100_200));
    paintAt(100_400);
    expect(Math.max(...seriesXs())).toBeCloseTo(nowX, 6); // the next frame lands at NOW, which stays put on screen
    expect(drawnAt(sampleX(99_800, 100_400, W, off))).toBe(true); // while the previous one moved on
  });

  it('drops the axis tags once the stream stalls', () => {
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    expect(tags()).toHaveLength(3); // mid, best bid, best ask
    paintAt(101_500);
    expect(tags()).toHaveLength(3); // NOW is 1.5 s past the last frame: its level is still drawn
    paintAt(102_000);
    expect(tags()).toEqual([]); // past that the level stops, and so do its tags
  });

  it('tags only what is drawn under the pointer: nothing over the blank space past NOW', () => {
    dashboard.series = { a: { points: ramp(90_200, 99_800) } };
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    drag(500, 150, 300, 150); // room past NOW, which now sits at x ≈ 742
    paintAt(100_000);
    hover(700, 150); paintAt(100_000);
    expect(tags()).toHaveLength(3); // over a drawn sample
    hover(760, 150); paintAt(100_000);
    expect(tags()).toEqual([]); // 1.2 s past NOW: the quote is not stale yet, but nothing is drawn there
  });

  it('tags a one-sided best quote with its price when there is no mid', () => {
    dashboard.series = { a: { points: [{ block: 1, ts: 90_000, bid: 99, ask: null, mid: null }, { block: 2, ts: 99_800, bid: 99, ask: null, mid: null }] } };
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    expect(tags()).toEqual(['99.0000']); // the scale prints 3 decimals for its 0.025 span; a tag prints one more
  });

  it('Reset view restores the whole live window and fitted prices', () => {
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    const fitted = gridLabels();
    act(() => { byLabel('Zoom in')!.click(); });
    paintAt(100_000);
    drag(980, 150, 980, 200);
    drag(500, 150, 400, 150);
    act(() => { byLabel('Reset view')!.click(); });
    expect(byLabel('Reset view')).toBeNull();
    paintAt(100_000);
    expect(drawnAt(sampleX(90_000, 100_000))).toBe(true);
    expect(Math.max(...seriesXs())).toBeCloseTo(PAD_L + PLOT_W, 6);
    expect(gridLabels()).toEqual(fitted);
  });

  it('resets the view on a plot double-click, and only refits prices on a price-axis double-click', () => {
    act(() => root.render(<QuoteCanvas />));
    paintAt(100_000);
    const fitted = gridLabels(), win = W / 1.5;
    act(() => { byLabel('Zoom in')!.click(); });
    paintAt(100_000);
    drag(980, 150, 980, 200);
    paintAt(100_000);
    expect(gridLabels()).not.toEqual(fitted);
    dblclick(980, 150);
    paintAt(100_000);
    expect(gridLabels()).toEqual(fitted); // prices fit the data again...
    expect(drawnAt(sampleX(90_000, 100_000, win))).toBe(true); // ...and the time zoom stays
    expect(byLabel('Reset view')).not.toBeNull();
    dblclick(500, 150);
    paintAt(100_000);
    expect(drawnAt(sampleX(90_000, 100_000))).toBe(true);
    expect(byLabel('Reset view')).toBeNull();
  });

  it('keeps painting in full screen even when the observer calls the chart hidden', () => {
    let observe: IntersectionObserverCallback = () => {};
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: IntersectionObserverCallback) { observe = cb; }
      observe() {}
      disconnect() {}
    });
    const visible = (isIntersecting: boolean) => act(() => observe([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver));
    act(() => root.render(<QuoteCanvas />));
    const box = container.firstElementChild;
    visible(false); // the switch to the top layer, reported as leaving the viewport
    expect(queue.size).toBe(0);
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => box });
    try {
      act(() => { document.dispatchEvent(new Event('fullscreenchange')); });
      expect(queue.size).toBe(1); // the loop runs again
      visible(false); // a late report while full screen does not stop it
      expect(queue.size).toBe(1);
      paintAt(101_000);
      expect(drawnAt(sampleX(99_800, 101_000))).toBe(true);
    } finally {
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    }
  });
});

describe('QuoteCanvas crosshair', () => {
  it('draws a dashed crosshair and a time chip under the mouse, and clears on leave', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    const el = container.querySelector('canvas')!.parentElement!;
    const pointer = (type: string) => act(() => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: 500, clientY: 100, pointerType: 'mouse' })); });
    const dashed = () => calls.some(([k, a]) => k === 'setLineDash' && (a[0] as number[]).length > 0);
    pointer('pointermove'); calls = []; frame();
    expect(dashed()).toBe(true);
    expect(calls.some(([k, a]) => k === 'fillRect' && a[1] === 360 - 22 + 3)).toBe(true); // the chip box just under the plot (canvas height − padB + 3); tick labels use fillText, never fillRect
    expect(calls.some(([k, a]) => k === 'fillText' && a[2] === 360 - 22 + 13)).toBe(true); // its label
    pointer('pointerleave'); calls = []; frame();
    expect(dashed()).toBe(false);
  });

  it('repaints without the crosshair on a plain click', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    const el = container.querySelector('canvas')!.parentElement!;
    const pointer = (type: string) => act(() => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: 500, clientY: 100, pointerType: 'mouse' })); });
    const dashed = () => calls.some(([k, a]) => k === 'setLineDash' && (a[0] as number[]).length > 0);
    pointer('pointermove'); calls = []; frame();
    expect(dashed()).toBe(true);
    pointer('pointerdown'); calls = []; frame();
    expect(calls.length).toBeGreaterThan(0); // repainted
    expect(dashed()).toBe(false);
  });
});

describe('QuoteCanvas best quotes', () => {
  const bpTags = () => calls.filter(([k, a]) => k === 'fillText' && /bp$/.test(a[0] as string)).map(([, a]) => a[0]);

  it('tags the best bid and ask as bps off the mid on the price axis, until the toggle turns them off', () => {
    act(() => root.render(<QuoteCanvas />));
    calls = []; frame();
    expect(bpTags()).toEqual(['+99.5bp', '-99.5bp']); // ask 101.5 and bid 99.5 around the 100.5 mid, top-down
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Best bid and ask"]')!.click(); });
    calls = []; frame();
    expect(bpTags()).toEqual([]);
  });

  it('draws the mid line from a feed when there is no reference venue (stable cross)', () => {
    act(() => root.render(<QuoteCanvas />));
    calls = []; frame();
    expect(calls.some(([k, a]) => k === 'stroke' && a[0] === 1.6)).toBe(true);
  });

  it('hides the mid line when the pair reference is toggled off', () => {
    const ref: VenueMeta = { id: 'r', name: 'Ref', color: { light: '#222222', dark: '#dddddd' }, kind: 'cex', role: 'reference' };
    Object.assign(dashboard, { displayVenues: [venue, ref], venues: [venue, ref], referenceFor: () => ref, series: { a: { points }, r: { points } } });
    for (const [on, drawn] of [[true, true], [false, false]] as const) {
      dashboard.venueToggles = { a: true, r: on };
      act(() => root.render(<QuoteCanvas />));
      calls = []; frame();
      expect(calls.some(([k, x]) => k === 'stroke' && x[0] === 1.6)).toBe(drawn);
    }
  });

  it('refreshes the best quote when a same-block frame replaces the last point in place', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    points[1] = { ...points[1], ask: 102.5 };
    dataFrame();
    calls = []; frame();
    expect(bpTags()).toEqual(['+199.0bp', '-99.5bp']);
  });
});

describe('QuoteCanvas pop-out', () => {
  beforeEach(() => { Object.defineProperty(document, 'fullscreenEnabled', { value: true, configurable: true }); });
  afterEach(() => { resetChartPrefs(); chartFills.clear(); delete (document as { fullscreenEnabled?: boolean }).fullscreenEnabled; });
  it('shows no pop-out button in the pop-out window (fill), where full screen is still offered', () => {
    const labels = () => [...container.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    act(() => root.render(<QuoteCanvas fill />));
    expect(labels()).toContain('Fullscreen'); expect(labels()).not.toContain('Pop out');
    act(() => root.render(<QuoteCanvas />));
    expect(labels()).toContain('Pop out');
  });

  it('overlays the pair title and the colour key only in the pop-out', () => {
    act(() => root.render(<QuoteCanvas />));
    expect(container.textContent).not.toContain('Venue A');
    act(() => root.render(<QuoteCanvas fill />));
    expect(container.textContent).toContain('MON/USDC');
    expect(container.textContent).toContain('Venue A');
  });

  it('legend shows the latest bid/ask/spread when nothing is hovered, and a dash once stale', () => {
    Object.assign(dashboard, { venueToggles: { a: true }, series: { a: { points } } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    act(() => root.render(<QuoteCanvas fill />));
    expect(container.textContent).toContain('199.0');
    now.mockReturnValue(200_000);
    act(() => { vi.advanceTimersByTime(STALE_AFTER_MS + 100); }); // no further render or frame
    vi.useRealTimers();
    expect(container.textContent).not.toContain('199.0');
    now.mockRestore();
  });

  it('legend maps wall time onto the frame timeline: a client clock 2 s ahead still shows the latest', () => {
    Object.assign(dashboard, { venueToggles: { a: true }, series: { a: { points } } });
    const now = vi.spyOn(Date, 'now').mockReturnValue(102_000); // frame ts 99 800: 2.2 s behind wall time
    act(() => root.render(<QuoteCanvas fill />));
    Object.assign(dashboard, { frame: (dashboard.frame as number) + 1, quotes: { ...quotes } }); // the clock learns the offset from the frame
    act(() => root.render(<QuoteCanvas fill />));
    expect(container.textContent).toContain('199.0');
    now.mockRestore();
  });

  it('lists the reference venue in the colour key when it is drawn', () => {
    const cex = { ...venue, id: 'cex', name: 'Ref CEX' };
    Object.assign(dashboard, { referenceFor: () => cex, venueToggles: { a: true, cex: true }, series: { a: { points }, cex: { points } } });
    act(() => root.render(<QuoteCanvas fill />));
    expect(container.textContent).toContain('Ref CEX');
  });

  it('adds VOL and SWAPS to the pop-out legend while those views are on', () => {
    const usd = 123.45;
    chartFills.add([
      { id: 'f1', ts: 99_000, usd, market: 'MON/USDC', venueId: 'a', side: 'buy', execPx: 1 } as never,
      { id: 'f2', ts: 99_100, usd: 999, market: 'ETH/USDC', venueId: 'a', side: 'buy', execPx: 1 } as never,
    ]);
    setChartPrefs({ volume: true, markers: true });
    act(() => root.render(<QuoteCanvas fill />));
    const row = () => {
      const name = [...container.querySelectorAll('span')].find((e) => e.textContent === 'Venue A')!;
      return [...name.parentElement!.parentElement!.querySelectorAll('span')].map((e) => e.textContent);
    };
    // MON/USDC fill in the visible window (step 500ms, not hovered); the ETH/USDC fill must not leak in
    expect(row().slice(-2)).toEqual([fmtUsd(usd), '1']);
    expect(row()).not.toContain(fmtUsd(999));
    act(() => setHoverTs(90_000)); // a bucket with no fill
    expect(row().slice(-2)).toEqual(['$0.00', '0']);
    act(() => setHoverTs(null));
    expect(row().slice(-2)).toEqual([fmtUsd(usd), '1']);
    setChartPrefs({ volume: false, markers: false });
    act(() => root.render(<QuoteCanvas fill />));
    const cells = [...container.querySelectorAll('span')].map((e) => e.textContent);
    expect(cells).not.toContain('VOL'); expect(cells).not.toContain('SWAPS');
  });

  it('opens the pop-out in a named window that later clicks can reuse (no noopener)', () => {
    const open = vi.fn(); vi.stubGlobal('open', open);
    act(() => root.render(<QuoteCanvas />));
    act(() => { (container.querySelector('button[aria-label="Pop out"]') as HTMLButtonElement).click(); });
    expect(open.mock.calls[0][1]).toBe('mpamm-chart-MON/USDC');
    expect(open.mock.calls[0][2]).not.toContain('noopener');
  });

  it('keeps the pop-out controls apart: left group and right group share one row', () => {
    act(() => root.render(<QuoteCanvas />));
    const row = container.querySelector('button[aria-label="Pop out"]')!.parentElement!.parentElement as HTMLElement;
    expect(row.style.justifyContent).toBe('space-between');
    expect(row.contains(byLabel('Zoom out'))).toBe(true);
  });
});

describe('QuoteCanvas swap markers', () => {
  const swap = { id: 's1', ts: 99_500, usd: 250, market: 'MON/USDC', venueId: 'a', side: 'buy', execPx: 101.6, txHash: '0xabcdef0123456789' } as never;
  afterEach(() => { resetChartPrefs(); chartFills.clear(); });

  it('draws swaps only while the toggle is on', () => {
    dashboard.venuesById = { a: venue };
    chartFills.add([swap]);
    act(() => root.render(<QuoteCanvas />));
    calls = []; frame();
    const dots = () => calls.filter(([k, a]) => k === 'arc' && (a[2] as number) > 1.5).length;
    expect(dots()).toBe(0);
    act(() => setChartPrefs({ markers: true }));
    calls = []; frame();
    expect(dots()).toBe(1);
  });

  it('puts a buy on the venue ask line, whatever the exec price', () => {
    dashboard.venuesById = { a: venue };
    setChartPrefs({ markers: true });
    const dotY = (execPx: number) => {
      chartFills.clear();
      chartFills.add([{ ...(swap as object), ts: 99_500, execPx } as never]);
      act(() => root.render(<QuoteCanvas />));
      calls = []; frame();
      const dots = calls.filter(([k, a]) => k === 'arc' && (a[2] as number) > 1.5);
      expect(dots).toHaveLength(1);
      return dots[0][1][1] as number;
    };
    expect(dotY(101.6)).toBe(dotY(100.1)); // anchored to the quote line (101.5), not to the fill price
  });
});

describe('QuoteCanvas volume bars', () => {
  afterEach(() => { resetChartPrefs(); chartFills.clear(); });
  const bars = () => calls.filter(([k, a]) => k === 'fillRect' && (a[1] as number) >= 360 - 22 - 64 && (a[3] as number) > 1); // inside the band (h − padB − VOL_H), not its baseline

  it('draws one bar per busy bucket on the shared time axis, none for quiet ones', () => {
    dashboard.venuesById = { a: venue };
    setChartPrefs({ volume: true });
    const f = (id: string, ts: number, usd: number) => ({ id, ts, usd, market: 'MON/USDC', venueId: 'a', side: 'buy', execPx: 101, txHash: '0x1' }) as never;
    chartFills.add([f('1', 99_100, 100), f('2', 99_300, 300), f('3', 98_000, 50)]); // buckets 99 000 (400) and 98 000 (50)
    act(() => root.render(<QuoteCanvas />));
    calls = []; frame();
    expect(bars()).toHaveLength(2);
    const [tall] = bars().filter(([, a]) => (a[3] as number) > 40);
    expect(tall).toBeDefined(); // the 400 bucket fills ~the whole band
  });

  it('counts only visible fills: a fill after the view end draws no bar, one inside does', () => {
    dashboard.venuesById = { a: venue };
    setChartPrefs({ volume: true, stepMs: 60_000 });
    chartFills.add([
      { id: '1', ts: 119_000, usd: 100, market: 'MON/USDC', venueId: 'a', side: 'buy', execPx: 101, txHash: '0x1' } as never, // after the view end (~99 800): ignored
      { id: '2', ts: 99_000, usd: 100, market: 'MON/USDC', venueId: 'a', side: 'buy', execPx: 101, txHash: '0x1' } as never, // inside the view, in the 60 000 bucket
    ]);
    act(() => root.render(<QuoteCanvas />));
    calls = []; frame();
    expect(bars()).toHaveLength(1);
    expect(bars()[0][1][2] as number).toBeGreaterThan(600); // the minute bucket spans to the clipped right edge
    // the after-end fill shares this bucket, so only the peak label discriminates: $100 (inside only), not $200 (both)
    expect(calls.some(([k, a]) => k === 'fillText' && a[0] === fmtUsd(100))).toBe(true);
    expect(calls.some(([k, a]) => k === 'fillText' && a[0] === fmtUsd(200))).toBe(false);
  });

  it('keeps the crosshair over the volume band (best bid/ask tags on): vertical only, no clear on the next paint', () => {
    setChartPrefs({ volume: true });
    act(() => root.render(<QuoteCanvas />));
    frame();
    const el = container.querySelector('canvas')!.parentElement!;
    act(() => { el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 500, clientY: 300, pointerType: 'mouse' })); }); // band: 266..338
    calls = []; frame(); calls = []; frame();
    expect(calls.some(([k, a]) => k === 'setLineDash' && (a[0] as number[]).length > 0)).toBe(true);
    expect(calls.some(([k, a]) => k === 'lineTo' && a[1] === 300 && a[0] !== 500)).toBe(false); // no horizontal line at the hover across the price plot (grid ys stay above the band)
    expect(calls.some(([k, a]) => k === 'fillText' && /^-[\d.]+s$/.test(a[0] as string) && (a[2] as number) > 338)).toBe(true); // chip on the time axis, under the band
  });

  it('labels no peak for a window without fills', () => {
    setChartPrefs({ volume: true });
    act(() => root.render(<QuoteCanvas />));
    calls = []; frame();
    expect(bars()).toHaveLength(0);
    expect(calls.filter(([k, a]) => k === 'fillText' && /^\$/.test(a[0] as string)).map(([, a]) => a[0])).toEqual(['$0']);
  });

  it('draws nothing when the volume bars are off (the default)', () => {
    act(() => root.render(<QuoteCanvas />));
    calls = []; frame();
    expect(bars()).toHaveLength(0);
  });
});
