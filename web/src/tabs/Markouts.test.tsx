// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fill, VenueMeta } from '@shared';
import * as api from '../lib/api';
import { MarkoutsTab } from './Markouts';

const { dashboard } = vi.hoisted(() => ({ dashboard: {} as Record<string, unknown> }));
vi.mock('../store', () => ({ useDashboard: () => dashboard }));
vi.mock('../lib/viewport', () => ({ useViewport: () => ({ mobile: false, tablet: false, wide: true }) }));
vi.mock('../lib/api', () => ({ fetchFills: vi.fn(), fetchFillsBefore: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const venues: VenueMeta[] = [
  { id: 'hot', name: 'Hot', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } },
  { id: 'poe', name: 'Poe', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } },
];
const T0 = Date.now() - 3_600_000;
/** Fill `n` of the chain, block n, one a second: every tenth is a Poe sell. */
const fill = (n: number, usd = 100): Fill => {
  const venueId = n % 10 ? 'hot' : 'poe';
  const id = `${venueId}-0x${n.toString(16)}-0`;
  return {
    id,
    venueId,
    market: 'MON/USDC',
    side: n % 2 ? 'buy' : 'sell',
    category: 'DIRECT',
    usd,
    baseAmount: 1,
    execPx: 1,
    txHash: id,
    to: 'x',
    pool: 'p',
    blockNumber: n,
    ts: T0 + n * 1000,
    markoutsBps: [null, null, null, null, null],
  };
};
/** hi, hi - step, … down to lo. */
const down = (hi: number, lo: number, step = 1) => Array.from({ length: Math.floor((hi - lo) / step) + 1 }, (_, k) => hi - k * step);
/** The newest 250 Poe fills from `hi` down: one /api/fills page. */
const poePage = (hi: number, usd = 1) => down(hi, hi - 249 * 10, 10).map((n) => fill(n, usd));
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

let root: Root, container: HTMLDivElement;
const render = () => root.render(<MarkoutsTab />);
/** The tape's rows, as chain positions, top first. */
const shown = () => [...container.querySelectorAll('a.tx-row')].map((a) => Number.parseInt(a.getAttribute('title')!.split('-0x')[1], 16));
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
const click = (label: string) =>
  act(async () => {
    button(label).click();
  });
const pill = (key: string, value: string) =>
  act(async () => {
    (dashboard.set as (k: string, v: string) => void)(key, value);
  });

beforeEach(() => {
  vi.resetAllMocks();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  Object.assign(dashboard, {
    theme: 'dark',
    venuesById: Object.fromEntries(venues.map((v) => [v.id, v])),
    displayVenues: venues,
    references: [],
    lbDay: null,
    // the live buffer holds fills 10001…10060, oldest first as the store keeps it
    fills: down(10_060, 10_001)
      .reverse()
      .map((n) => fill(n)),
    mkProto: 'ALL',
    mkSide: 'ALL',
    mkSize: 'ANY',
    mkPaused: false,
    set: (k: string, v: unknown) => {
      dashboard[k] = v;
      render();
    },
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('SWAP_TAPE paging', () => {
  it('pages the whole tape at any age, and keeps those pages while a filter is on', async () => {
    vi.mocked(api.fetchFillsBefore).mockResolvedValueOnce(down(10_000, 9_951).map((n) => fill(n)));
    await act(async () => render());
    expect(shown()).toEqual(down(10_060, 10_011));
    await click('LOAD 50 OLDER');
    expect(api.fetchFillsBefore).toHaveBeenCalledWith(expect.objectContaining({ blockNumber: 10_001 }), 250);
    expect(shown()).toEqual(down(10_060, 9_961));
    await click('LOAD 50 OLDER'); // a short page was the last one
    expect(shown()).toEqual(down(10_060, 9_951));
    expect(button('END OF HISTORY').disabled).toBe(true);
    vi.mocked(api.fetchFills).mockResolvedValue([]);
    await pill('mkProto', 'POE');
    await pill('mkProto', 'ALL');
    expect(shown()).toEqual(down(10_060, 10_011));
    await click('LOAD 50 OLDER');
    expect(shown()).toEqual(down(10_060, 9_961));
    expect(api.fetchFillsBefore).toHaveBeenCalledTimes(1);
  });

  it("shows the live matches at once, then the filter's first page, and pages older matches by the filter", async () => {
    const first = deferred<Fill[]>();
    vi.mocked(api.fetchFills).mockReturnValueOnce(first.promise);
    vi.mocked(api.fetchFillsBefore).mockResolvedValueOnce(down(7_560, 7_470, 10).map((n) => fill(n)));
    await act(async () => render());
    await click('POE');
    expect(api.fetchFills).toHaveBeenCalledWith(1, 250, { venue: 'poe' });
    expect(shown()).toEqual(down(10_060, 10_010, 10));
    await act(async () => first.resolve(poePage(10_060)));
    expect(shown()).toEqual(down(10_060, 9_570, 10));
    // the overlap with the live buffer is shown once, with live's (newer) row
    expect(container.querySelector('a.tx-row')!.textContent).toContain('$100');
    await click('250');
    expect(shown()).toEqual(down(10_060, 7_570, 10));
    await click('LOAD 250 OLDER');
    expect(api.fetchFillsBefore).toHaveBeenCalledWith(expect.objectContaining({ blockNumber: 7_570 }), 250, 1, { venue: 'poe' });
    expect(shown()).toEqual(down(10_060, 7_470, 10));
    expect(button('END OF 24H').disabled).toBe(true);
    expect(api.fetchFills).toHaveBeenCalledTimes(1);
  });

  it('drops a page that lands after its filter changed, and starts each filter from its first page', async () => {
    const poe = deferred<Fill[]>(),
      poeSells = deferred<Fill[]>();
    vi.mocked(api.fetchFills)
      .mockReturnValueOnce(poe.promise)
      .mockReturnValueOnce(poeSells.promise)
      .mockResolvedValueOnce(poePage(10_060, 20_000))
      .mockResolvedValueOnce([]);
    await act(async () => render());
    await click('POE');
    await click('SELLS');
    await act(async () => poeSells.resolve(poePage(10_060)));
    await act(async () => poe.resolve([fill(10_070), ...poePage(10_060)]));
    expect(shown()).toEqual(down(10_060, 9_570, 10));
    await click('LOAD 50 OLDER');
    expect(shown()).toHaveLength(100);
    // a new filter shows one page of rows again, and a filter nothing matches ends at once
    await click('≥10K');
    expect(shown()).toEqual(down(10_060, 9_570, 10));
    await click('BUYS');
    expect(shown()).toEqual([]);
    expect(button('END OF 24H').disabled).toBe(true);
    expect(vi.mocked(api.fetchFills).mock.calls).toEqual([
      [1, 250, { venue: 'poe' }],
      [1, 250, { venue: 'poe', side: 'sell' }],
      [1, 250, { venue: 'poe', side: 'sell', minUsd: 10_000 }],
      [1, 250, { venue: 'poe', side: 'buy', minUsd: 10_000 }],
    ]);
  });

  it('says when a filter matches nothing in 24 h, but not while its page loads or a paused tape holds matches back', async () => {
    const none = deferred<Fill[]>();
    vi.mocked(api.fetchFills)
      .mockReturnValueOnce(none.promise)
      .mockResolvedValueOnce([fill(10_070, 600_000)]);
    const empty = 'No fills match in the last 24 h. Clear the filter to page older history.';
    await act(async () => render());
    await click('≥500K');
    expect(shown()).toEqual([]);
    expect(container.textContent).not.toContain(empty);
    await act(async () => none.resolve([]));
    expect(container.textContent).toContain(empty);
    expect(button('END OF 24H').disabled).toBe(true);
    await click('ANY');
    expect(container.textContent).not.toContain(empty);
    expect(shown()).toEqual(down(10_060, 10_011));
    // paused before a whale traded: its match waits for the resume
    await click('⏸ PAUSE');
    await click('≥500K');
    expect(shown()).toEqual([]);
    expect(container.textContent).not.toContain(empty);
    await click('▶ RESUME');
    expect(shown()).toEqual([10_070]);
  });

  it('retries a failed first page from below the live matches', async () => {
    vi.mocked(api.fetchFills).mockRejectedValueOnce(new Error('/api/fills 500'));
    vi.mocked(api.fetchFillsBefore).mockResolvedValueOnce(poePage(10_000));
    await act(async () => render());
    await click('POE');
    expect(shown()).toEqual(down(10_060, 10_010, 10));
    await click('RETRY OLDER'); // and, as every LOAD OLDER, one more page of rows
    expect(api.fetchFillsBefore).toHaveBeenCalledWith(expect.objectContaining({ blockNumber: 10_010 }), 250, 1, { venue: 'poe' });
    expect(shown()).toEqual(down(10_060, 9_070, 10));
    expect(api.fetchFills).toHaveBeenCalledTimes(1);
  });
});
