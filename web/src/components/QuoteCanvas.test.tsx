// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteSnapshot, VenueMeta } from '@shared';
import type { QuotePoint } from '../lib/quote-series';
import { QuoteCanvas } from './QuoteCanvas';

const { dashboard } = vi.hoisted(() => ({ dashboard: {} as Record<string, unknown> }));
vi.mock('../store', () => ({ useDashboard: () => dashboard }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const venue: VenueMeta = { id: 'a', name: 'Venue A', color: { light: '#111111', dark: '#eeeeee' }, kind: 'amm', role: 'venue' };
const points: QuotePoint[] = [
  { block: 1, ts: 90_000, bid: 99, ask: 101, mid: 100 },
  { block: 2, ts: 99_800, bid: 99.5, ask: 101.5, mid: 100.5 },
];
// frame emitted 200 ms before wall time 100 000, so the window edge is wall time − 200 ms
const quotes: QuoteSnapshot = { block: 2, monUsd: 1, ts: 99_800, rows: [] };

// Canvas geometry the component derives: a 1000 × 360 CSS-px canvas, a measured
// gutter of 58 px (the 30 px stub text plus 12, floored at 58), a 10 px right pad.
const W = 60_000, PAD_L = 58, PAD_R = 10, PLOT_W = 1000 - PAD_L - PAD_R;

let calls: Array<[string, unknown[]]> = [];
let queue: Map<number, FrameRequestCallback>;
let nextId = 0;
let root: Root;
let container: HTMLDivElement;

// Records every 2-D context call; measureText is the only one that returns a value.
const ctx = new Proxy({} as Record<string, unknown>, {
  get(target, key) {
    if (typeof key !== 'string') return undefined;
    if (key === 'measureText') return () => ({ width: 30 });
    if (!(key in target)) target[key] = (...args: unknown[]) => { calls.push([key, args]); };
    return target[key];
  },
  set(target, key, value) { target[key as string] = value; return true; },
});

const repaints = () => calls.filter(([k]) => k === 'clearRect').length;
const xs = () => calls.flatMap(([k, a]) => (k === 'moveTo' || k === 'lineTo') ? [a[0] as number] : []);
/** runs every pending animation-frame callback once, as the browser would */
function frame() {
  act(() => {
    for (const [id, cb] of [...queue]) { queue.delete(id); cb(0); }
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(100_000);
  calls = [];
  queue = new Map();
  nextId = 0;
  Object.assign(dashboard, {
    pair: 'MON/USDC', size: 100, theme: 'dark', displayVenues: [venue], baselines: [], venues: [venue],
    venueToggles: { a: true }, referenceFor: () => null, quotes, frame: 1, series: { a: { points } },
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
  try { act(() => root.unmount()); } catch { /* already unmounted by the test */ }
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLCanvasElement.prototype as { getContext?: unknown }).getContext;
});

describe('QuoteCanvas motion', () => {
  it('repaints once per animation frame', () => {
    act(() => root.render(<QuoteCanvas />));
    const before = repaints();
    frame(); frame(); frame();
    expect(repaints()).toBe(before + 3);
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
