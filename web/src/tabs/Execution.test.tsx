// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuoteRow, QuoteSnapshot, QuoteStatsResponse, QuoteStatsRow, VenueMeta } from '@shared';
import { ExecutionTab } from './Execution';

const { dashboard, commits } = vi.hoisted(() => ({ dashboard: {} as Record<string, unknown>, commits: { depth: 0 } }));
vi.mock('../store', () => ({ useDashboard: () => dashboard }));
vi.mock('../lib/api', () => ({ connectLiveDepth: () => () => {} }));
vi.mock('../components/DepthCurve', () => ({
  DepthCurveChart: () => {
    commits.depth++;
    return null;
  },
}));
vi.mock('../components/QuoteCanvas', () => ({ QuoteCanvas: () => null }));
vi.mock('../components/PairPicker', () => ({ PairPicker: () => null, groupPairs: () => [] }));
vi.mock('../components/SizeAvailabilityHint', () => ({ SizeAvailabilityHint: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const venue: VenueMeta = { id: 'a', name: 'Venue A', color: { light: '#111111', dark: '#eeeeee' }, kind: 'amm', role: 'venue' };
const snapshot = (block: number): QuoteSnapshot => ({ block, monUsd: 1, ts: block, rows: [] });
let root: Root;

const frame = (n: number) =>
  act(() => {
    Object.assign(dashboard, { frame: n, quotes: snapshot(n) });
    root.render(<ExecutionTab />);
  });

beforeEach(() => {
  commits.depth = 0;
  Object.assign(dashboard, {
    pair: 'MON/USDC',
    size: 100,
    theme: 'dark',
    displayVenues: [venue],
    baselines: [],
    venues: [venue],
    venueToggles: { a: true },
    referenceFor: () => null,
    quotes: snapshot(0),
    frame: 0,
    late: [],
    state: null,
    series: {},
    quoteStats: null,
    set: () => {},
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

describe('ExecutionTab LAG column', () => {
  const cex: VenueMeta = { id: 'cex', name: 'CEX', color: { light: '#222222', dark: '#dddddd' }, kind: 'cex', role: 'reference' };
  const row = (venueId: string): QuoteRow => ({
    venueId,
    market: 'MON/USDC',
    sizeUsd: 100,
    bidBps: -5,
    askBps: 5,
    bidPx: 0.9995,
    askPx: 1.0005,
    spreadBps: 10,
    filledFull: true,
    feeBps: 0,
    ts: 1,
  });
  const stat = (venueId: string, lagMs?: number): QuoteStatsRow => ({
    venueId,
    p5: 1,
    p25: 1,
    p50: 1,
    p75: 1,
    p95: 1,
    avg: 1,
    sd: 0,
    n: 5,
    ...(lagMs === undefined ? {} : { lagMs }),
  });
  const lag = (id: string) => document.querySelector(`[data-legend-venue="${id}"] [data-lag]`)?.textContent;

  it("shows the service's estimate for the selection, and nothing on the reference", () => {
    const stats: QuoteStatsResponse = {
      market: 'MON/USDC',
      sizeUsd: 100,
      asOf: 1,
      windowMs: 300_000,
      revision: 0,
      rows: [stat('a', 1_250), stat('cex')],
    };
    Object.assign(dashboard, {
      venues: [venue, cex],
      venueToggles: { a: true, cex: true },
      referenceFor: () => cex,
      quotes: { block: 1, monUsd: 1, ts: 1, rows: [row('a'), row('cex')] },
      quoteStats: stats,
    });
    act(() => root.render(<ExecutionTab />));
    expect([lag('a'), lag('cex')]).toEqual(['1.3s', '']);
    // statistics of another size say nothing about this one
    Object.assign(dashboard, { quoteStats: { ...stats, sizeUsd: 1000 } });
    act(() => root.render(<ExecutionTab />));
    expect(lag('a')).toBe('—');
  });
});

describe('ExecutionTab baselines', () => {
  const baseline = (id: string, name: string, kind: VenueMeta['kind']): VenueMeta => ({ ...venue, id, name, kind, role: 'baseline' });
  const row = (venueId: string, spreadBps: number): QuoteRow => ({
    venueId,
    market: 'MON/USDC',
    sizeUsd: 100,
    bidBps: -spreadBps / 2,
    askBps: spreadBps / 2,
    bidPx: 0.99,
    askPx: 1.01,
    spreadBps,
    filledFull: true,
    feeBps: 5,
    ts: 1,
  });
  const text = (id: string) => document.querySelector(`[data-legend-venue="${id}"]`)?.textContent ?? '';

  it('names the pool tier of an AMM only, and never stars a baseline however tight', () => {
    const uni = baseline('uni', 'Uniswap v4', 'amm'),
      kuru = baseline('kuru', 'Kuru v2', 'clob');
    Object.assign(dashboard, {
      baselines: [uni, kuru],
      venues: [venue, uni, kuru],
      venueToggles: { a: true, uni: true, kuru: true },
      quotes: { ...snapshot(1), rows: [row('kuru', 2), row('uni', 4), row('a', 10)] },
    });
    act(() => root.render(<ExecutionTab />));
    expect(text('uni')).toContain('Uniswap v4 · 0.05%');
    expect(text('kuru')).toContain('Kuru v2');
    expect(text('kuru')).not.toContain('%');
    expect(['a', 'uni', 'kuru'].filter((id) => text(id).includes('★'))).toEqual(['a']);
  });
});
