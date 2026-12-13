// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fill } from '@shared';
import { FILLS_KEEP_MS, FillBuffer, chartFills, fillWindow, useChartFills, useFillTotals } from './chart-fills';
import * as api from './api';
import { setHoverTs } from './chart-prefs';

vi.mock('./api', () => ({ connectDashboardStream: vi.fn(), fetchFills: vi.fn(), fetchFillsBefore: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fill = (id: string, ts: number, over: Partial<Fill> = {}): Fill => ({ id, ts, usd: 100, market: 'MON/USDC', venueId: 'a', side: 'buy', execPx: 1, ...over } as Fill);

describe('FillBuffer', () => {
  it('dedupes by id and notifies once per change', () => {
    const b = new FillBuffer(); let n = 0; b.subscribe(() => n++);
    const f = fill('x', 10_000);
    b.add([f]); b.add([f]);
    expect(b.list('MON/USDC', 0, 1e9)).toHaveLength(1);
    expect(n).toBe(1);
  });
  it('drops fills older than the retained window and ignores zero-usd rows', () => {
    const b = new FillBuffer();
    b.add([fill('old', 1_000), fill('zero', 500_000, { usd: 0 }), fill('new', 1_000 + FILLS_KEEP_MS + 1)]);
    expect(b.list('MON/USDC', 0, 1e12).map((f) => f.id)).toEqual(['new']);
  });
  it('keeps live fills when the client clock runs ahead of server time', () => {
    const b = new FillBuffer(), t = Date.now() - 600_000; // fill ts = server time, minutes behind the client clock
    b.add([fill('a', t), fill('b', t + 1_000)]);
    expect(b.list('MON/USDC', 0, 1e15).map((f) => f.id)).toEqual(['a', 'b']);
  });
  it('lists one market in a time range, oldest first', () => {
    const b = new FillBuffer();
    b.add([fill('b', 20_000), fill('a', 10_000), fill('c', 30_000, { market: 'ETH/USDC' })]);
    expect(b.list('MON/USDC', 0, 25_000).map((f) => f.id)).toEqual(['a', 'b']);
    expect(b.list('MON/USDC', 15_000, 25_000).map((f) => f.id)).toEqual(['b']);
  });
});

describe('useFillTotals', () => {
  it('totals the visible window per venue, the hovered bucket while hovering, and follows new fills', () => {
    let seen = '';
    const Probe = () => { const t = useFillTotals('MON/USDC', 1_000); seen = [...t].map(([id, v]) => `${id}:${v}`).join(' '); return null; };
    Object.assign(fillWindow, { from: 10_000, to: 20_000 });
    chartFills.add([fill('a1', 10_500), fill('a2', 12_200), fill('b1', 12_400, { venueId: 'b' }), fill('out', 25_000)]);
    const el = document.createElement('div'), root = createRoot(el);
    act(() => root.render(<Probe />));
    expect(seen).toBe('a:2 b:1');
    act(() => setHoverTs(12_500)); // the 12 000 bucket
    expect(seen).toBe('a:1 b:1');
    act(() => chartFills.add([fill('a3', 12_900)]));
    expect(seen).toBe('a:2 b:1');
    act(() => { setHoverTs(null); root.unmount(); });
    chartFills.clear();
  });
});

describe('useChartFills', () => {
  let onMsg: Parameters<typeof api.connectDashboardStream>[1], onState: Parameters<typeof api.connectDashboardStream>[2], stop: () => void;
  let rafCbs: Array<FrameRequestCallback> = [], nextRaf = 1;
  const ids = () => chartFills.list('MON/USDC', 0, 1e15).map((f) => f.id);
  const mount = (enabled = true) => {
    const el = document.createElement('div'), root = createRoot(el);
    const Probe = () => { useChartFills(enabled); return null; };
    act(() => root.render(<Probe />));
    return root;
  };
  const flushRaf = () => { const cbs = rafCbs; rafCbs = []; cbs.forEach((cb) => cb(0)); };
  beforeEach(() => {
    vi.resetAllMocks();
    chartFills.clear();
    vi.mocked(api.fetchFillsBefore).mockResolvedValue([]);
    stop = vi.fn(() => {});
    vi.mocked(api.connectDashboardStream).mockImplementation((_t, receive, change) => { onMsg = receive; onState = change; return stop; });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { rafCbs.push(cb); return nextRaf++; });
    vi.stubGlobal('cancelAnimationFrame', () => { rafCbs = []; });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); chartFills.clear(); });

  it('seeds once on enable, oldest first', async () => {
    const now = Date.now();
    vi.mocked(api.fetchFills).mockResolvedValue([fill('new', now), fill('old', now - 1_000)]);
    const root = mount();
    await act(async () => {});
    expect(api.fetchFills).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual(['old', 'new']);
    expect(api.fetchFillsBefore).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it('pages past a full seed page until the retained window', async () => {
    const now = Date.now();
    vi.mocked(api.fetchFills).mockResolvedValue(Array.from({ length: 1500 }, (_, i) => fill(`p1-${i}`, now - i * 10)));
    vi.mocked(api.fetchFillsBefore).mockResolvedValue([fill('old', now - 20_000)]);
    const root = mount();
    await act(async () => {});
    expect(api.fetchFillsBefore).toHaveBeenCalledTimes(1);
    expect(ids()).toContain('old');
    expect(ids()).toHaveLength(1501);
    await act(async () => root.unmount());
  });

  it('batches two fills in one frame into one add', async () => {
    let adds = 0; const unsub = chartFills.subscribe(() => adds++);
    vi.mocked(api.fetchFills).mockResolvedValue([]);
    const root = mount();
    await act(async () => {});
    adds = 0;
    const now = Date.now();
    act(() => { onMsg({ ch: 'fill', data: fill('a', now) }); onMsg({ ch: 'fill', data: fill('b', now + 1) }); });
    expect(ids()).toEqual([]);
    await act(async () => flushRaf());
    expect(ids()).toEqual(['a', 'b']);
    expect(adds).toBe(1);
    unsub();
    await act(async () => root.unmount());
  });

  it('reseeds on reconnecting to live', async () => {
    const now = Date.now();
    vi.mocked(api.fetchFills).mockResolvedValue([fill('one', now)]);
    const root = mount();
    await act(async () => {});
    vi.mocked(api.fetchFills).mockResolvedValue([fill('two', now + 1)]);
    await act(async () => { onState('reconnecting'); onState('live'); });
    expect(ids()).toEqual(['one', 'two']);
    await act(async () => root.unmount());
  });

  it('resync drops a queued fill and a stale in-flight seed', async () => {
    const now = Date.now();
    let resolveSeed!: (f: Fill[]) => void;
    vi.mocked(api.fetchFills)
      .mockImplementationOnce(() => new Promise<Fill[]>((r) => { resolveSeed = r; }))
      .mockResolvedValue([fill('fresh', now)]);
    const root = mount();
    act(() => onMsg({ ch: 'fill', data: fill('queued', now) }));
    await act(async () => { onMsg({ ch: 'fill', resync: true }); });
    await act(async () => resolveSeed([fill('stale', now - 1_000)]));
    flushRaf();
    expect(ids()).toEqual(['fresh']);
    await act(async () => root.unmount());
  });

  it('retries a 503 seed with backoff', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.mocked(api.fetchFills)
      .mockRejectedValueOnce(Object.assign(new Error('503'), { retryAfterMs: 1_000 }))
      .mockResolvedValue([fill('ok', now)]);
    const root = mount();
    await act(async () => {});
    expect(ids()).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(999));
    expect(ids()).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(ids()).toEqual(['ok']);
    await act(async () => root.unmount());
  });

  it('unmounting the last user clears the buffer and stops the stream', async () => {
    const now = Date.now();
    vi.mocked(api.fetchFills).mockResolvedValue([fill('a', now)]);
    const root = mount();
    await act(async () => {});
    expect(ids()).toEqual(['a']);
    await act(async () => root.unmount());
    expect(ids()).toEqual([]);
    expect(stop).toHaveBeenCalled();
  });

  it('does nothing while disabled', async () => {
    const root = mount(false);
    await act(async () => {});
    expect(api.fetchFills).not.toHaveBeenCalled();
    expect(api.connectDashboardStream).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });
});
