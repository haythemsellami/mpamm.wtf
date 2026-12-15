// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteSnapshot, VenueMeta } from '@shared';
import type { QuotePoint } from '../lib/quote-series';
import { STALE_AFTER_MS } from '../lib/freshness';
import { QuoteCanvas } from './QuoteCanvas';
import { resetChartPrefs, setChartPrefs } from '../lib/chart-prefs';

const { dashboard, runCalls } = vi.hoisted(() => ({ dashboard: {} as Record<string, unknown>, runCalls: { n: 0 } }));
vi.mock('../store', () => ({ useDashboard: () => dashboard }));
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
function dataFrame(patch: Record<string, unknown> = {}) {
  Object.assign(dashboard, { frame: (dashboard.frame as number) + 1, quotes: { ...quotes }, ...patch });
  act(() => root.render(<QuoteCanvas />));
}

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

  it('does not repaint a held view between data frames', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    act(() => { container.querySelector('canvas')!.parentElement!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -300, clientX: 500, clientY: 100 })); });
    const tickMs = () => { vi.setSystemTime(Date.now() + 1000 / 60); frame(1000 / 60); };
    for (let i = 0; i < 90; i++) tickMs(); // the hold owes paints while its price range glides in
    const before = repaints();
    for (let i = 0; i < 60; i++) tickMs();
    expect(repaints() - before).toBe(0);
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
  const button = () => container.querySelector('button')!;

  it('follows live by default and a ctrl-wheel zoom holds the view', () => {
    act(() => root.render(<QuoteCanvas />));
    expect(button().getAttribute('aria-label')).toBe('Pause');
    expect(button().hasAttribute('aria-pressed')).toBe(false); // the label carries the state
    wheel({ ctrlKey: true, deltaY: -200, clientX: 500, clientY: 100 });
    expect(button().getAttribute('aria-label')).toBe('Follow live');
  });

  it('lets the page scroll on a wheel that cannot zoom a live chart further out', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 200, clientX: 500, clientY: 100 });
    act(() => { container.querySelector('canvas')!.parentElement!.dispatchEvent(e); });
    expect(e.defaultPrevented).toBe(false);
    expect(button().getAttribute('aria-label')).toBe('Pause');
  });

  it('zooms on a plain wheel over the plot', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    wheel({ deltaY: -200, clientX: 500, clientY: 100 });
    expect(button().getAttribute('aria-label')).toBe('Follow live');
  });

  it('zooms time only on a wheel over the price axis (the price range keeps fitting), and the button resumes', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    const span = () => { const l = axisLabels(); return Math.max(...l) - Math.min(...l); };
    calls = []; frame(); const before = span();
    wheel({ ctrlKey: true, deltaY: -300, clientX: 990, clientY: 100 }); // right of the plot: the price axis
    calls = []; frame();
    expect(button().getAttribute('aria-label')).toBe('Follow live');
    expect(span()).toBeCloseTo(before, 6);
    act(() => { button().click(); });
    expect(button().getAttribute('aria-label')).toBe('Pause');
  });

  const byLabel = (l: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${l}"]`)!;

  it('keeps following when a zoom changes nothing (zoom out at the full window)', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    act(() => { byLabel('Zoom out').click(); });
    expect(button().getAttribute('aria-label')).toBe('Pause');
  });

  it('keeps a button zoom when its double-click bubbles to the chart', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    act(() => { byLabel('Zoom in').click(); byLabel('Zoom in').click(); byLabel('Zoom in').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(button().getAttribute('aria-label')).toBe('Follow live');
    act(() => { container.querySelector('canvas')!.parentElement!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(button().getAttribute('aria-label')).toBe('Pause'); // a double-click on the plot still resumes
  });

  it('draws the price scale on the right', () => {
    act(() => root.render(<QuoteCanvas />));
    calls = []; frame();
    const label = calls.find(([k, a]) => k === 'fillText' && /^\d+\.\d+$/.test(a[0] as string))!;
    expect(label[1][1] as number).toBeGreaterThan(1000 - PAD_R);
  });

  it('drops a held view when the pair changes', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    wheel({ deltaY: -300, clientX: 990, clientY: 100 });
    expect(button().getAttribute('aria-label')).toBe('Follow live');
    dashboard.pair = 'ETH/USDC';
    act(() => root.render(<QuoteCanvas />));
    expect(button().getAttribute('aria-label')).toBe('Pause');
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

  it('repaints a paused chart without the crosshair on a plain click', () => {
    act(() => root.render(<QuoteCanvas />));
    frame();
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Pause"]')!.click(); });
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
  afterEach(() => { delete (document as { fullscreenEnabled?: boolean }).fullscreenEnabled; });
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
    expect(row.contains(container.querySelector('button[aria-label="Pause"]'))).toBe(true);
  });
});
