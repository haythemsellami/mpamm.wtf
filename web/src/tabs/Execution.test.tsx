// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteRow, QuoteSnapshot, VenueMeta } from '@shared';
import { ExecutionTab } from './Execution';

const { dashboard, commits, observe } = vi.hoisted(() => ({
  dashboard: {} as Record<string, unknown>,
  commits: { depth: 0 },
  observe: vi.fn(),
}));
vi.mock('../store', () => ({ useDashboard: () => dashboard }));
vi.mock('../lib/api', () => ({ connectLiveDepth: () => () => {} }));
vi.mock('../components/DepthCurve', () => ({ DepthCurveChart: () => { commits.depth++; return null; } }));
vi.mock('../components/QuoteCanvas', () => ({ QuoteCanvas: () => null }));
vi.mock('../components/PairPicker', () => ({ PairPicker: () => null, groupPairs: () => [] }));
vi.mock('../components/SizeAvailabilityHint', () => ({ SizeAvailabilityHint: () => null }));
vi.mock('../lib/lag-estimator', () => ({
  LagTracker: class { observe(...args: unknown[]) { observe(...args); } median() { return null; } reset() {} },
  fmtLagMs: () => '—',
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const venue: VenueMeta = { id: 'a', name: 'Venue A', color: { light: '#111111', dark: '#eeeeee' }, kind: 'amm', role: 'venue' };
const refVenue: VenueMeta = { id: 'cex', name: 'CEX', color: { light: '#222222', dark: '#dddddd' }, kind: 'cex', role: 'reference' };

const row = (venueId: string, bidPx: number, bidBps: number): QuoteRow => ({
  venueId, market: 'MON/USDC', sizeUsd: 100, bidBps, askBps: bidBps, bidPx, askPx: bidPx + 1, spreadBps: bidBps * 2,
  filledFull: true, feeBps: 0, ts: 1,
});
const snapshot = (block: number, rows: QuoteRow[] = []): QuoteSnapshot => ({ block, monUsd: 1, ts: block || 1_000, rows });
let root: Root;

const frame = (n: number) => act(() => {
  Object.assign(dashboard, { frame: n, quotes: snapshot(n) });
  root.render(<ExecutionTab />);
});

beforeEach(() => {
  commits.depth = 0;
  observe.mockClear();
  Object.assign(dashboard, {
    pair: 'MON/USDC', size: 100, theme: 'dark', displayVenues: [venue], baselines: [], venues: [venue, refVenue],
    venueToggles: { a: true, cex: true }, referenceFor: () => refVenue, quotes: snapshot(0), frame: 0, state: null,
    quoteStats: null, set: () => {}, toggleVenue: () => {},
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => act(() => root.unmount()));

describe('ExecutionTab depth curve', () => {
  it('does not re-render on quote frames that leave the venue set unchanged', () => {
    frame(1);
    const base = commits.depth;
    for (let n = 2; n <= 101; n++) frame(n);
    expect(commits.depth - base).toBe(0);
  });

  it('re-renders when a venue is toggled off', () => {
    frame(1);
    const base = commits.depth;
    Object.assign(dashboard, { venueToggles: { a: false, cex: true } });
    frame(2);
    expect(commits.depth - base).toBe(1);
  });
});

describe('ExecutionTab lag reference', () => {
  it('takes the reference mid from the reference venue, not the first row', () => {
    // the server emits venue rows before the CEX row: the venue row must not set the reference mid
    Object.assign(dashboard, { quotes: snapshot(1, [row('a', 100, 10), row('cex', 200, 50)]) });
    act(() => root.render(<ExecutionTab />));
    expect(observe).toHaveBeenCalled();
    const [id, , vmid, rmid] = observe.mock.calls.at(-1)!;
    expect(id).toBe('a');
    expect(vmid).toBeCloseTo(100.5, 6);
    expect(rmid).toBeCloseTo(200 / 1.005, 6);
  });

  it('has no lag estimate without a reference venue', () => {
    Object.assign(dashboard, { referenceFor: () => null, quotes: snapshot(1, [row('a', 100, 10)]) });
    act(() => root.render(<ExecutionTab />));
    expect(observe).toHaveBeenCalled();
    expect(observe.mock.calls.at(-1)![3]).toBeNull();
  });
});
