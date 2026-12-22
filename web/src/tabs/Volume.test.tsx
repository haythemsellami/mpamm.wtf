// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DailyVolume, VenueMeta } from '@shared';
import { VolumeTab } from './Volume';

const { dashboard, renders } = vi.hoisted(() => ({ dashboard: {} as Record<string, unknown>, renders: { n: 0 } }));
vi.mock('../store', () => ({ useDashboard: () => dashboard }));
vi.mock('../lib/viewport', () => ({
  useViewport: () => {
    renders.n++;
    return { mobile: false, tablet: false, wide: true };
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const venues: VenueMeta[] = ['a', 'b', 'c'].map((id, k) => ({
  id,
  name: `Venue ${id}`,
  color: { light: `#0${k}0000`, dark: `#ff${k}000` },
  kind: 'amm',
  role: 'venue',
  ...(id === 'c' ? { sinceUtc: '2026-01-05' } : {}),
}));
const days: DailyVolume[] = Array.from({ length: 21 }, (_, i) => ({
  utcDay: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
  partial: i === 20,
  byVenue: {
    a: { usd: 1e5 + 7e4 * Math.sin(i), swaps: 40 + i },
    b: { usd: i % 4 ? 3e4 * (i + 1) : 0, swaps: 10 + (i % 5) },
    ...(i >= 4 ? { c: { usd: 2e6 / (i + 1), swaps: 5 + i } } : {}),
  },
}));
const gas = {
  days: days.map((x, i) => ({
    utcDay: x.utcDay,
    byVenue: { a: { mon: 3 + i * 1.5, txs: 20 + i }, b: { mon: i % 3 ? 2.25 * i : 0, txs: i } },
  })),
  approx: ['b'],
};

let root: Root, container: HTMLDivElement, rafQueue: FrameRequestCallback[];
const flush = () =>
  act(() => {
    const q = rafQueue;
    rafQueue = [];
    q.forEach((cb) => cb(0));
  });
// jsdom re-serializes shorthand styles after an in-place update, so an updated DOM is compared by what a hover shows, not by markup
const wash = () =>
  [...container.querySelectorAll('div[style*="column-reverse"]')].flatMap((el, i) =>
    (el as HTMLElement).style.background.includes('accent-dim') ? [i] : [],
  );
const tips = () =>
  [...container.querySelectorAll<HTMLElement>('div[style*="translateX(-50%)"]')]
    .filter((el) => el.style.minWidth)
    .map((el) => el.style.left + '|' + el.textContent);
const tipless = () => tips().length === 0;
const paths = () => [...container.querySelectorAll('path')].map((p) => p.getAttribute('d'));
const bars = (nth: number) => container.querySelectorAll('div[style*="column-reverse"]')[nth];
const cols = () =>
  [...container.querySelectorAll('div[style*="column-reverse"]')].map((el) =>
    [...el.children].map((c) => (c as HTMLElement).style.height + ' ' + (c as HTMLElement).style.background).join(','),
  );
const view = () => [container.textContent, cols(), paths()];
const over = (el: Element) => {
  act(() => {
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  flush();
};
const svgMove = (nth: number, clientX: number) => {
  const el = container.querySelectorAll('svg')[nth].parentElement!;
  act(() => {
    el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX }));
  });
  flush();
};
const mount = () => act(() => root.render(<VolumeTab />));

beforeEach(() => {
  renders.n = 0;
  rafQueue = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => rafQueue.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => {
    rafQueue = [];
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    right: 500,
    bottom: 100,
    width: 500,
    height: 100,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  Object.assign(dashboard, {
    theme: 'dark',
    displayVenues: venues,
    volume: days,
    gas,
    state: { monUsd: 0.03 },
    set: vi.fn(),
    volStart: null,
    volEnd: null,
    burnStart: null,
    burnEnd: null,
    volGran: 'D',
    burnGran: 'D',
    cumFrom: null,
    cumTo: null,
    msFrom: null,
    msTo: null,
    brkFrom: null,
    brkTo: null,
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('VolumeTab render parity', () => {
  it.each([
    ['dark D', {}],
    ['light W', { theme: 'light', volGran: 'W', burnGran: 'W' }],
    [
      'dark M windowed',
      {
        volGran: 'M',
        burnGran: 'M',
        volStart: 3,
        volEnd: 15,
        burnStart: 2,
        burnEnd: 9,
        cumFrom: '2026-01-04',
        cumTo: '2026-01-18',
        msFrom: '2026-01-06',
        brkTo: '2026-01-12',
      },
    ],
    ['no gas', { gas: undefined }],
    ['empty', { volume: [] }],
  ])('%s', (name, patch) => {
    Object.assign(dashboard, patch);
    mount();
    expect(view()).toMatchSnapshot(name);
  });
  const tour = (label: string) => {
    mount();
    over(bars(3));
    expect([wash(), tips()]).toMatchSnapshot(label + ' daily');
    over(bars(21 + 5));
    expect([wash(), tips()]).toMatchSnapshot(label + ' burn');
    svgMove(0, 120);
    expect([wash(), tips()]).toMatchSnapshot(label + ' cum');
    svgMove(1, 400);
    expect([wash(), tips()]).toMatchSnapshot(label + ' ms');
    act(() => {
      container.querySelectorAll('svg')[1].parentElement!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    flush();
    expect(wash()).toEqual([]);
    expect(tipless()).toBe(true);
  };
  it('hover tooltips', () => tour('dark'));
  it('hover tooltips light', () => {
    Object.assign(dashboard, { theme: 'light' });
    tour('light');
  });
  it('hidden venues', () => {
    mount();
    const legend = () => [...container.querySelectorAll<HTMLButtonElement>('button[title$="chart"]')];
    act(() => {
      legend()[0].click();
    });
    act(() => {
      legend()[4].click();
    });
    expect([view(), legend().map((b) => b.getAttribute('aria-pressed'))]).toMatchSnapshot('hidden');
    over(bars(3));
    over(bars(21 + 5));
    expect([wash(), tips()]).toMatchSnapshot('hidden hover');
  });
});

describe('VolumeTab hover cost', () => {
  it('re-renders no chart tab body when the pointer moves between buckets', () => {
    mount();
    const base = renders.n;
    for (let i = 0; i < 20; i++) over(bars(i));
    svgMove(0, 50);
    svgMove(0, 300);
    svgMove(1, 450);
    expect(renders.n - base).toBe(0);
  });

  it('does not rebuild the burn block on a MON price tick, yet the tooltip follows the price', () => {
    let reads = 0;
    Object.assign(dashboard, {
      gas: {
        get days() {
          reads++;
          return gas.days;
        },
        approx: gas.approx,
      },
    });
    mount();
    over(bars(21 + 5));
    const before = tips()[0];
    const built = reads;
    expect(built).toBeGreaterThan(0);
    Object.assign(dashboard, { state: { monUsd: 40 } });
    mount();
    expect(reads).toBe(built);
    expect(tips()[0]).not.toBe(before);
    expect(tips()[0]).toContain('~$');
  });

  it('drops a pending pointer frame on unmount', () => {
    mount();
    act(() => {
      container.querySelectorAll('svg')[0].parentElement!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 10 }));
    });
    expect(rafQueue).toHaveLength(1);
    act(() => root.unmount());
    expect(rafQueue).toHaveLength(0);
    root = createRoot(container);
  });
});
