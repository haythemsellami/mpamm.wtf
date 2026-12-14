// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteSnapshot, VenueMeta } from '@shared';
import { ExecutionTab } from './Execution';

const { dashboard, commits } = vi.hoisted(() => ({ dashboard: {} as Record<string, unknown>, commits: { depth: 0 } }));
vi.mock('../store', () => ({ useDashboard: () => dashboard }));
vi.mock('../lib/api', () => ({ connectLiveDepth: () => () => {} }));
vi.mock('../components/DepthCurve', () => ({ DepthCurveChart: () => { commits.depth++; return null; } }));
vi.mock('../components/QuoteCanvas', () => ({ QuoteCanvas: () => null }));
vi.mock('../components/PairPicker', () => ({ PairPicker: () => null, groupPairs: () => [] }));
vi.mock('../components/SizeAvailabilityHint', () => ({ SizeAvailabilityHint: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const venue: VenueMeta = { id: 'a', name: 'Venue A', color: { light: '#111111', dark: '#eeeeee' }, kind: 'amm', role: 'venue' };
const snapshot = (block: number): QuoteSnapshot => ({ block, monUsd: 1, ts: block, rows: [] });
let root: Root;

const frame = (n: number) => act(() => {
  Object.assign(dashboard, { frame: n, quotes: snapshot(n) });
  root.render(<ExecutionTab />);
});

beforeEach(() => {
  commits.depth = 0;
  Object.assign(dashboard, {
    pair: 'MON/USDC', size: 100, theme: 'dark', displayVenues: [venue], baselines: [], venues: [venue],
    venueToggles: { a: true }, referenceFor: () => null, quotes: snapshot(0), frame: 0, late: [], state: null, quoteStats: null, set: () => {},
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
    Object.assign(dashboard, { venueToggles: { a: false } });
    frame(2);
    expect(commits.depth - base).toBe(1);
  });
});
