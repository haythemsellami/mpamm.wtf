// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fill, GasDay, GasResponse, MarketsResponse, QuoteSnapshot, StreamMessage, StreamTopic } from '@shared';
import * as api from './lib/api';
import { DashboardProvider, useDashboard } from './store';

vi.mock('./lib/api', () => ({
  fetchMarkets: vi.fn(),
  fetchFills: vi.fn(),
  fetchLeaderboard: vi.fn(),
  fetchMarkoutCurves: vi.fn(),
  fetchGas: vi.fn(),
  fetchQuoteHistory: vi.fn(),
  fetchQuoteStats: vi.fn(),
  connectDashboardStream: vi.fn(),
}));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let dashboard: ReturnType<typeof useDashboard>;
type Listener = {
  topics: StreamTopic[];
  receive: Parameters<typeof api.connectDashboardStream>[1];
  change: Parameters<typeof api.connectDashboardStream>[2];
};
/** The open stream listeners. As the hub does, a message reaches the ones
 *  subscribed to its channel and a status change reaches every one. */
let listeners: Listener[] = [];
const message = (m: StreamMessage) => {
  for (const l of [...listeners]) if (l.topics.some((t) => t.channel === m.ch)) l.receive(m);
};
const status = (s: 'live' | 'reconnecting') => {
  for (const l of [...listeners]) l.change(s);
};
const fill = (id: string, usd = 100): Fill => ({
  id,
  usd,
  ts: Date.now(),
  venueId: 'venue',
  market: 'MON/USDC',
  side: 'buy',
  category: 'DIRECT',
  baseAmount: 1000,
  execPx: 0.1,
  blockNumber: 1,
  txHash: '0x1',
  to: 'direct',
  pool: 'pool',
  markoutsBps: [1, null, null, null, null],
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function Probe() {
  dashboard = useDashboard();
  return null;
}
async function mount() {
  await act(async () =>
    root.render(
      <DashboardProvider>
        <Probe />
      </DashboardProvider>,
    ),
  );
}
async function reconnect() {
  await act(async () => {
    status('reconnecting');
    status('live');
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, '', '/markouts');
  const container = document.createElement('div');
  document.body.replaceChildren(container);
  root = createRoot(container);
  const snapshot: MarketsResponse = {
    state: {
      chainId: 143,
      block: 1,
      monUsd: 1,
      monChangePct: 0,
      takerBps: 0,
      markets: ['MON/USDC'],
      sizesUsd: [1000],
      quoteCadenceMs: 300,
      source: 'sim',
      venues: [],
    },
    quotes: { block: 1, monUsd: 1, ts: Date.now(), rows: [] },
    fills: [],
    volume: [],
  };
  vi.mocked(api.fetchMarkets).mockResolvedValue(snapshot);
  vi.mocked(api.fetchFills).mockResolvedValue([fill('old')]);
  vi.mocked(api.fetchLeaderboard).mockReturnValue(new Promise(() => {}));
  vi.mocked(api.fetchMarkoutCurves).mockReturnValue(new Promise(() => {}));
  vi.mocked(api.fetchGas).mockResolvedValue({ days: [], approx: [] });
  vi.mocked(api.fetchQuoteHistory).mockResolvedValue([]);
  vi.mocked(api.fetchQuoteStats).mockImplementation(async (market, sizeUsd) => ({
    market,
    sizeUsd,
    asOf: Date.now(),
    windowMs: 300_000,
    revision: 0,
    rows: [],
  }));
  listeners = [];
  vi.mocked(api.connectDashboardStream).mockImplementation((topics, receive, change) => {
    const listener = { topics, receive, change };
    listeners.push(listener);
    return () => {
      listeners = listeners.filter((l) => l !== listener);
    };
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('state and quote history demand', () => {
  it('rejects cached state older than either bootstrap or the latest streamed state', async () => {
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.block = 100;
    await mount();
    await act(async () => message({ ch: 'state', data: { ...bootstrap.state, block: 50, monUsd: 99 } }));
    expect(dashboard.state).toMatchObject({ block: 100, monUsd: 1 });
    await act(async () => message({ ch: 'state', data: { ...bootstrap.state, block: 101, monUsd: 2 } }));
    await act(async () => message({ ch: 'state', data: { ...bootstrap.state, block: 100, monUsd: 99 } }));
    expect(dashboard.state).toMatchObject({ block: 101, monUsd: 2 });
  });

  it.each(['markouts', 'volume'] as const)('retries cold %s history without requiring a stream reconnect', async (tab) => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', `/${tab}`);
    const snapshot = await vi.mocked(api.fetchMarkets)();
    snapshot.volume = [{ utcDay: '2026-09-16', byVenue: { venue: { usd: 123, swaps: 1 } }, partial: false }];
    vi.mocked(api.fetchMarkets).mockClear().mockRejectedValueOnce(new Error('503 warming')).mockResolvedValue(snapshot);
    await mount();
    await act(async () => {
      status('live');
      message({ ch: 'fill', data: fill('during-startup') });
    });
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(api.fetchMarkets).toHaveBeenCalledTimes(2);
    if (tab === 'volume') expect(dashboard.volume).toEqual(snapshot.volume);
    else expect(dashboard.fills.map((f) => f.id)).toEqual(['old', 'during-startup']);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(api.fetchMarkets).toHaveBeenCalledTimes(2);
  });

  it('loads the burn series on Volume with its per-day estimate marks and exact-gas cutover', async () => {
    window.history.replaceState(null, '', '/volume');
    const gas: GasResponse = {
      days: [
        { utcDay: '2026-11-27', byVenue: { venue: { mon: 9, txs: 30 } }, partial: false, approx: ['venue'] },
        { utcDay: '2026-11-28', byVenue: { venue: { mon: 1.5, txs: 3 } }, partial: true },
      ],
      approx: [],
      exactFromUtc: '2026-11-28',
    };
    vi.mocked(api.fetchGas).mockResolvedValue(structuredClone(gas));
    await mount();
    expect(dashboard.gas).toEqual(gas);
  });

  const gasDay = (utcDay: string, mon: number, partial = true): GasDay => ({ utcDay, byVenue: { venue: { mon, txs: 1 } }, partial });
  const burns = () => dashboard.gas?.days.map((d) => [d.utcDay, d.byVenue.venue?.mon, d.partial]);

  it('keeps the burn series live from the stream on Volume instead of polling it', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/volume');
    vi.mocked(api.fetchGas).mockResolvedValue({ days: [gasDay('2026-11-27', 9, false), gasDay('2026-11-28', 2)], approx: [] });
    await mount();
    expect(vi.mocked(api.connectDashboardStream).mock.calls.at(-1)![0]).toEqual([
      { channel: 'state' },
      { channel: 'volume' },
      { channel: 'gas' },
    ]);
    await act(async () => message({ ch: 'gas', data: gasDay('2026-11-28', 3) }));
    await act(async () => message({ ch: 'gas', data: gasDay('2026-11-29', 0.5) }));
    expect(burns()).toEqual([
      ['2026-11-27', 9, false],
      ['2026-11-28', 3, false],
      ['2026-11-29', 0.5, true],
    ]);
    await act(async () => vi.advanceTimersByTimeAsync(180_000));
    expect(api.fetchGas).toHaveBeenCalledTimes(1);
  });

  it('reloads the burn series alone on a gas resync and a reconnect, retrying a load that fails', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/volume');
    vi.mocked(api.fetchGas)
      .mockRejectedValueOnce(new Error('/api/gas 503'))
      .mockResolvedValueOnce({ days: [gasDay('2026-11-28', 2)], approx: [] })
      .mockResolvedValueOnce({ days: [gasDay('2026-11-27', 8, false), gasDay('2026-11-28', 2)], approx: [] })
      .mockResolvedValue({ days: [gasDay('2026-11-28', 5)], approx: [] });
    await mount();
    await act(async () => message({ ch: 'gas', data: gasDay('2026-11-28', 1) }));
    expect(dashboard.gas).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(burns()).toEqual([['2026-11-28', 2, true]]);
    await act(async () => message({ ch: 'gas', resync: true }));
    expect(burns()).toEqual([
      ['2026-11-27', 8, false],
      ['2026-11-28', 2, true],
    ]);
    expect(api.fetchMarkets).toHaveBeenCalledTimes(1);
    await reconnect();
    expect(burns()).toEqual([['2026-11-28', 5, true]]);
    expect(api.fetchGas).toHaveBeenCalledTimes(4);
  });

  it('retains the last catalog on unchanged ticks, accepts changes and accepts an empty catalog', async () => {
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.quoteMarkets = { venue: ['MON/USDC'] };
    await mount();
    const { venues: _, quoteMarkets: __, ...tick } = bootstrap.state;
    await act(async () => message({ ch: 'state', data: { ...tick, block: 2 } }));
    expect(dashboard.state?.quoteMarkets).toEqual({ venue: ['MON/USDC'] });
    await act(async () => message({ ch: 'state', data: { ...tick, block: 3, quoteMarkets: { venue: ['BTC/USDC'] } } }));
    expect(dashboard.state?.quoteMarkets).toEqual({ venue: ['BTC/USDC'] });
    await act(async () => message({ ch: 'state', data: { ...tick, block: 4, quoteMarkets: {} } }));
    expect(dashboard.state?.quoteMarkets).toEqual({});
  });

  it.each(['markouts', 'volume', 'leaderboard'] as const)(
    'fetches no quote history on %s, including selection and registry changes',
    async (tab) => {
      window.history.replaceState(null, '', `/${tab}`);
      const bootstrap = await vi.mocked(api.fetchMarkets)();
      await mount();
      expect(api.fetchQuoteHistory).not.toHaveBeenCalled();
      await act(async () => {
        dashboard.set('pair', 'BTC/USDC');
        dashboard.set('size', 100);
      });
      const venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }] as const;
      await act(async () => message({ ch: 'state', data: { ...bootstrap.state, venues: [...venues] } }));
      expect(api.fetchQuoteHistory).not.toHaveBeenCalled();
      expect(dashboard.series).toEqual({});
      await act(async () => dashboard.set('tab', 'exec'));
      expect(api.fetchQuoteHistory).toHaveBeenCalledWith('BTC/USDC', 100);
      vi.mocked(api.fetchQuoteHistory).mockClear();
      await act(async () => dashboard.set('tab', tab));
      await act(async () => dashboard.set('size', 1000));
      await reconnect();
      expect(api.fetchQuoteHistory).not.toHaveBeenCalled();
    },
  );

  it('moves only the quotes topic on a pair, size or baseline change; tabs and reconnects reload the snapshot', async () => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [
      { id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } },
      { id: 'uni', name: 'Uniswap', kind: 'amm', role: 'baseline', color: { dark: '#fff', light: '#000' } },
    ];
    vi.mocked(api.fetchMarkets).mockClear();
    await mount();
    const quoteTopics = () => listeners.flatMap((l) => l.topics).filter((t) => t.channel === 'quotes');
    expect(quoteTopics()).toEqual([{ channel: 'quotes', market: 'MON/USDC', sizeUsd: 1000, baseline: false }]);
    vi.mocked(api.fetchQuoteHistory).mockClear();
    vi.mocked(api.fetchQuoteStats).mockClear();
    await act(async () => dashboard.set('pair', 'BTC/USDC'));
    await act(async () => dashboard.set('size', 100));
    await act(async () => dashboard.toggleVenue('uni'));
    expect(quoteTopics()).toEqual([{ channel: 'quotes', market: 'BTC/USDC', sizeUsd: 100, baseline: true }]);
    expect(api.fetchMarkets).toHaveBeenCalledTimes(1);
    // one history request per change, never a second from a snapshot reseed
    expect(vi.mocked(api.fetchQuoteHistory).mock.calls).toEqual([
      ['BTC/USDC', 1000],
      ['BTC/USDC', 100],
      ['BTC/USDC', 100],
    ]);
    expect(vi.mocked(api.fetchQuoteStats).mock.calls).toEqual([
      ['BTC/USDC', 1000],
      ['BTC/USDC', 100],
    ]);
    await act(async () => dashboard.set('tab', 'markouts'));
    expect(quoteTopics()).toEqual([]);
    expect(api.fetchMarkets).toHaveBeenCalledTimes(2);
    expect(api.fetchFills).toHaveBeenLastCalledWith(1, 250);
    await reconnect();
    expect(api.fetchMarkets).toHaveBeenCalledTimes(3);
  });

  it('ignores history completing after leaving Execution and fetches it on return', async () => {
    window.history.replaceState(null, '', '/');
    const pending = deferred<QuoteSnapshot[]>();
    vi.mocked(api.fetchQuoteHistory).mockReturnValue(pending.promise);
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    await mount();
    await act(async () => dashboard.set('tab', 'markouts'));
    const before = structuredClone(dashboard.series);
    await act(async () =>
      pending.resolve([
        {
          ...bootstrap.quotes,
          block: 2,
          rows: [
            {
              venueId: 'venue',
              market: 'MON/USDC',
              sizeUsd: 1000,
              bidBps: -1,
              askBps: 1,
              bidPx: 1,
              askPx: 2,
              spreadBps: 2,
              filledFull: true,
              feeBps: 0,
              ts: Date.now(),
            },
          ],
        },
      ]),
    );
    expect(dashboard.series).toEqual(before);
    vi.mocked(api.fetchQuoteHistory).mockClear().mockResolvedValue([]);
    await act(async () => dashboard.set('tab', 'exec'));
    expect(api.fetchQuoteHistory).toHaveBeenCalled();
  });
});

describe('fill snapshot resynchronization', () => {
  it('accepts a completed quote behind the bootstrap head but still rejects older observed frames', async () => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.block = 100;
    bootstrap.quotes.block = 100;
    await mount();
    // As the stream delivers it: no `frame` telemetry, and no rows for a pair
    // nobody quotes. Neither may make an observed frame look like the
    // bootstrap placeholder, or a stale frame could replace a newer one.
    const frame = (block: number): QuoteSnapshot => ({ block, monUsd: 1, ts: Date.now(), rows: [] });
    await act(async () => message({ ch: 'quotes', data: frame(99) }));
    expect(dashboard.quotes?.block).toBe(99);
    await act(async () => message({ ch: 'quotes', data: frame(98) }));
    expect(dashboard.quotes?.block).toBe(99);
    await act(async () => message({ ch: 'quotes', data: frame(101) }));
    expect(dashboard.quotes?.block).toBe(101);
  });

  it('removes superseded proposal samples and rejects history that raced the replacement', async () => {
    window.history.replaceState(null, '', '/');
    const oldHistory = deferred<QuoteSnapshot[]>();
    vi.mocked(api.fetchQuoteHistory).mockReturnValue(oldHistory.promise);
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    await mount();
    const frame = (revision: number, bidPx: number): QuoteSnapshot => ({
      block: 101,
      monUsd: 1,
      ts: Date.now(),
      revision,
      rows: [
        {
          venueId: 'venue',
          market: 'MON/USDC',
          sizeUsd: 1000,
          bidPx,
          askPx: bidPx + 1,
          bidBps: 0,
          askBps: 1,
          spreadBps: bidPx,
          filledFull: true,
          feeBps: 0,
          ts: Date.now(),
        },
      ],
    });
    await act(async () => message({ ch: 'quotes', data: frame(0, 1) }));
    await act(async () => message({ ch: 'quotes', data: frame(1, 2) }));
    await act(async () => oldHistory.resolve([frame(0, 1)]));
    expect(dashboard.series.venue.points.map((point) => point.bid)).toEqual([2]);
    expect(dashboard.quotes?.revision).toBe(1);
  });

  it('rejects older revisions at every height while accepting gaps and rollback revisions', async () => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    await mount();
    let ts = Date.now();
    const frame = (block: number, revision: number | undefined, bidPx: number): QuoteSnapshot => ({
      block,
      revision,
      monUsd: 1,
      ts: ++ts,
      rows: [
        {
          venueId: 'venue',
          market: 'MON/USDC',
          sizeUsd: 1000,
          bidPx,
          askPx: bidPx + 1,
          bidBps: 0,
          askBps: 1,
          spreadBps: bidPx,
          filledFull: true,
          feeBps: 0,
          ts,
        },
      ],
    });
    await act(async () => message({ ch: 'quotes', data: frame(110, 0, 1) }));
    await act(async () => message({ ch: 'quotes', data: frame(108, 1, 2) }));
    for (const revision of [undefined, 0])
      for (const block of [107, 108, 111]) {
        await act(async () => message({ ch: 'quotes', data: frame(block, revision, 99) }));
        expect(dashboard.quotes).toMatchObject({ block: 108, revision: 1 });
        expect(dashboard.series.venue.points.map((point) => point.bid)).toEqual([2]);
      }
    await act(async () => message({ ch: 'quotes', data: frame(112, 1, 3) }));
    expect(dashboard.quotes).toMatchObject({ block: 112, revision: 1 });
    await reconnect();
    await act(async () => message({ ch: 'quotes', data: frame(113, 0, 4) }));
    expect(dashboard.quotes).toMatchObject({ block: 113, revision: 0 });
  });

  it('rejects an older revision even when bootstrap contains no completed quote', async () => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.quotes = { ...bootstrap.quotes, block: 100, revision: 1 };
    await mount();
    await act(async () => message({ ch: 'quotes', data: { ...bootstrap.quotes, block: 101, revision: 0 } }));
    expect(dashboard.quotes).toMatchObject({ block: 100, revision: 1 });
    await act(async () => message({ ch: 'quotes', data: { ...bootstrap.quotes, block: 99 } }));
    expect(dashboard.quotes).toMatchObject({ block: 99, revision: 1 });
  });

  it('retains fills arriving during the initial REST request', async () => {
    const initial = deferred<Fill[]>();
    vi.mocked(api.fetchFills).mockReturnValueOnce(initial.promise);
    await mount();
    await act(async () => message({ ch: 'fill', data: fill('live') }));
    await act(async () => initial.resolve([fill('old')]));
    expect(dashboard.fills.map((f) => f.id)).toEqual(['old', 'live']);
  });

  it('merges new fills and corrected markouts received during every reconnect request', async () => {
    await mount();
    for (const id of ['second', 'third']) {
      const snapshot = deferred<Fill[]>();
      vi.mocked(api.fetchFills).mockReturnValueOnce(snapshot.promise);
      await reconnect();
      await act(async () => {
        message({ ch: 'fill', data: { ...fill('old', 200), markoutsBps: [1, 2, 3, 4, 5] } });
        message({ ch: 'fill', data: fill(id) });
      });
      await act(async () => snapshot.resolve([fill('old')]));
      expect(dashboard.fills.map((f) => f.id)).toEqual(['old', id]);
      expect(dashboard.fills[0]).toMatchObject({ usd: 200, markoutsBps: [1, 2, 3, 4, 5] });
    }
  });

  /** a today re-read deleted or replaced stored fills: upserts cannot express
   *  a deletion, so the tape is reloaded from /api/fills */
  it('reloads the tape on a fill resync, dropping fills the server deleted', async () => {
    await mount();
    await act(async () => message({ ch: 'fill', data: fill('phantom') }));
    expect(dashboard.fills.map((f) => f.id)).toEqual(['old', 'phantom']);
    vi.mocked(api.fetchFills).mockResolvedValueOnce([fill('recovered'), fill('old')]);
    await act(async () => message({ ch: 'fill', resync: true }));
    expect(dashboard.fills.map((f) => f.id)).toEqual(['old', 'recovered']);
  });

  /** a history revision re-derived CLOSED days: frames only carry today, so
   *  the Volume tab reloads its snapshot rather than keep the old rows */
  it('reloads closed days on a volume resync', async () => {
    window.history.replaceState(null, '', '/volume');
    const snapshot = await vi.mocked(api.fetchMarkets)();
    snapshot.volume = [{ utcDay: '2026-09-19', byVenue: { hanji: { usd: 1825544.12, swaps: 2200 } }, partial: false }];
    await mount();
    expect(dashboard.volume[0].byVenue.hanji?.usd).toBe(1825544.12);
    vi.mocked(api.fetchMarkets).mockResolvedValueOnce({
      ...snapshot,
      volume: [{ utcDay: '2026-09-19', byVenue: { hanji: { usd: 1855888.73, swaps: 2200 } }, partial: false }],
    });
    await act(async () => message({ ch: 'volume', resync: true }));
    expect(dashboard.volume[0].byVenue.hanji?.usd).toBe(1855888.73);
  });

  it('ignores an older REST response when reconnect requests overlap', async () => {
    await mount();
    const older = deferred<Fill[]>(),
      newer = deferred<Fill[]>();
    vi.mocked(api.fetchFills).mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await reconnect();
    await act(async () => message({ ch: 'fill', data: fill('between') }));
    await reconnect();
    await act(async () => message({ ch: 'fill', data: fill('latest') }));
    await act(async () => newer.resolve([fill('new-snapshot')]));
    await act(async () => older.resolve([fill('obsolete-snapshot')]));
    expect(dashboard.fills.map((f) => f.id)).toEqual(['new-snapshot', 'between', 'latest']);
  });

  it('reloads back into the fills it holds on a resync, up to 5,000; a cold start or a tab entry loads one page', async () => {
    // 600 fills a second apart, newest first as /api/fills sends them
    const held = Array.from({ length: 600 }, (_, i) => ({ ...fill(`f-${i}`), ts: Date.now() - i * 1000, blockNumber: 600 - i }));
    vi.mocked(api.fetchFills).mockResolvedValue(held);
    await mount();
    expect(vi.mocked(api.fetchFills).mock.calls).toEqual([[1, 250]]);
    // a reconnect, then a fill resync: both reach the 250th newest fill held
    await reconnect();
    await act(async () => message({ ch: 'fill', resync: true }));
    for (const [days, limit] of vi.mocked(api.fetchFills).mock.calls.slice(1)) {
      expect(limit).toBe(5000);
      expect(Date.now() - (days ?? 0) * 86_400_000).toBeLessThanOrEqual(held[249].ts);
    }
    expect(api.fetchFills).toHaveBeenCalledTimes(3);
    await act(async () => dashboard.set('tab', 'volume'));
    await act(async () => dashboard.set('tab', 'markouts'));
    expect(api.fetchFills).toHaveBeenLastCalledWith(1, 250);
    // a resync that emptied the buffer leaves nothing to reach back into
    vi.mocked(api.fetchFills).mockResolvedValue([]);
    await reconnect();
    await reconnect();
    expect(api.fetchFills).toHaveBeenLastCalledWith(1, 250);
  });

  it('preserves live fills on a failed history fetch and respects an empty successful snapshot', async () => {
    await mount();
    vi.mocked(api.fetchFills).mockRejectedValueOnce(new Error('unavailable'));
    await reconnect();
    expect(dashboard.fills.map((f) => f.id)).toEqual(['old']);
    vi.mocked(api.fetchFills).mockResolvedValueOnce([]);
    await reconnect();
    expect(dashboard.fills).toEqual([]);
  });
});

describe('shared rolling statistics', () => {
  const summary = (market = 'MON/USDC', sizeUsd = 1000, n = 1000, revision = 0) => ({
    market,
    sizeUsd,
    asOf: Date.now(),
    windowMs: 300_000,
    revision,
    rows: [{ venueId: 'venue', n, p5: 1, p25: 2, p50: 3, p75: 4, p95: 5, avg: 3, sd: 1 }],
  });

  it('displays the collector window immediately and refetches it on page return and reconnect', async () => {
    window.history.replaceState(null, '', '/');
    vi.mocked(api.fetchQuoteStats).mockImplementation(async (market, sizeUsd) => summary(market, sizeUsd));
    await mount();
    expect(dashboard.quoteStats?.rows[0].n).toBe(1000);
    expect(dashboard.series).toEqual({}); // no locally collected samples were needed
    await act(async () => dashboard.set('tab', 'volume'));
    expect(dashboard.quoteStats).toBeNull();
    vi.mocked(api.fetchQuoteStats).mockClear();
    await act(async () => dashboard.set('size', 100));
    expect(api.fetchQuoteStats).not.toHaveBeenCalled();
    await act(async () => dashboard.set('tab', 'exec'));
    expect(api.fetchQuoteStats).toHaveBeenCalledWith('MON/USDC', 100);
    vi.mocked(api.fetchQuoteStats).mockClear();
    await reconnect();
    expect(api.fetchQuoteStats).toHaveBeenCalledWith('MON/USDC', 100);
  });

  it('rejects a slow result for a previous pair/size or a page that has been left', async () => {
    window.history.replaceState(null, '', '/');
    const old = deferred<ReturnType<typeof summary>>(),
      current = deferred<ReturnType<typeof summary>>();
    vi.mocked(api.fetchQuoteStats).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    await mount();
    await act(async () => {
      dashboard.set('pair', 'BTC/USDC');
      dashboard.set('size', 100);
    });
    await act(async () => current.resolve(summary('BTC/USDC', 100, 2000)));
    await act(async () => old.resolve(summary('MON/USDC', 1000)));
    expect(dashboard.quoteStats).toMatchObject({ market: 'BTC/USDC', sizeUsd: 100, rows: [{ n: 2000 }] });
    const leaving = deferred<ReturnType<typeof summary>>();
    vi.mocked(api.fetchQuoteStats).mockReturnValueOnce(leaving.promise);
    await act(async () => dashboard.set('size', 1000));
    await act(async () => dashboard.set('tab', 'volume'));
    await act(async () => leaving.resolve(summary('BTC/USDC', 1000)));
    expect(dashboard.quoteStats).toBeNull();
  });

  it('does not poll hidden pages, refreshes on visibility, and avoids overlapping requests', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/');
    const descriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
    const hidden = (value: boolean) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    try {
      hidden(false);
      await mount();
      vi.mocked(api.fetchQuoteStats).mockClear();
      await act(async () => hidden(true));
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(api.fetchQuoteStats).not.toHaveBeenCalled();
      const pending = deferred<ReturnType<typeof summary>>();
      vi.mocked(api.fetchQuoteStats).mockReturnValueOnce(pending.promise);
      await act(async () => hidden(false));
      expect(api.fetchQuoteStats).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(api.fetchQuoteStats).toHaveBeenCalledTimes(1);
      await act(async () => pending.resolve(summary()));
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(api.fetchQuoteStats).toHaveBeenCalledTimes(2);
    } finally {
      if (descriptor) Object.defineProperty(document, 'hidden', descriptor);
      else Reflect.deleteProperty(document, 'hidden');
    }
  });

  it('clears failed aggregates and prevents an old proposal response surviving a replacement', async () => {
    window.history.replaceState(null, '', '/');
    vi.mocked(api.fetchQuoteStats).mockResolvedValueOnce(summary());
    await mount();
    expect(dashboard.quoteStats?.rows[0].n).toBe(1000);
    vi.mocked(api.fetchQuoteStats).mockRejectedValueOnce(new Error('offline'));
    await reconnect();
    expect(dashboard.quoteStats).toBeNull();
    const old = deferred<ReturnType<typeof summary>>();
    vi.mocked(api.fetchQuoteStats)
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(summary('MON/USDC', 1000, 999, 1));
    await act(async () => status('reconnecting'));
    await act(async () => message({ ch: 'quotes', data: { block: 10, ts: Date.now(), monUsd: 1, rows: [], revision: 1 } }));
    await act(async () => old.resolve(summary()));
    expect(dashboard.quoteStats).toMatchObject({ revision: 1, rows: [{ n: 999 }] });
  });

  it('clears obsolete statistics when REST reports a replacement before the next quote frame', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/');
    vi.mocked(api.fetchQuoteStats)
      .mockResolvedValueOnce(summary())
      .mockResolvedValueOnce(summary('MON/USDC', 1000, 999, 1));
    await mount();
    expect(dashboard.quoteStats?.rows[0].n).toBe(1000);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(dashboard.quoteStats).toBeNull();
  });

  it('starts a fresh history request on a quick page return while the previous visit is still loading', async () => {
    window.history.replaceState(null, '', '/');
    const old = deferred<QuoteSnapshot[]>(),
      current = deferred<QuoteSnapshot[]>();
    vi.mocked(api.fetchQuoteHistory).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    await mount();
    await act(async () => dashboard.set('tab', 'volume'));
    await act(async () => dashboard.set('tab', 'exec'));
    expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(2);
    const quote = (block: number): QuoteSnapshot => ({ ...bootstrap.quotes, block });
    await act(async () => current.resolve([quote(2), quote(3)]));
    await act(async () => old.resolve([quote(1)]));
    expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([2, 3]);
  });

  it.each(['resolve', 'reject'] as const)(
    'reloads history on reconnect while the old same-selection request is pending (%s)',
    async (settlement) => {
      window.history.replaceState(null, '', '/');
      const old = deferred<QuoteSnapshot[]>(),
        current = deferred<QuoteSnapshot[]>();
      vi.mocked(api.fetchQuoteHistory).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
      const bootstrap = await vi.mocked(api.fetchMarkets)();
      bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
      const quote = (block: number): QuoteSnapshot => ({ ...bootstrap.quotes, block });
      await mount();
      await reconnect();
      expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(2);
      await act(async () => {
        if (settlement === 'reject') old.reject(new Error('dropped connection'));
        else old.resolve([quote(1)]);
      });
      await act(async () => current.resolve([quote(2), quote(3)]));
      expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([2, 3]);
    },
  );

  it('discards pre-reconnect live frames when the server replays a corrected history', async () => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    const quote = (block: number): QuoteSnapshot => ({ ...bootstrap.quotes, block });
    await mount();
    await act(async () => message({ ch: 'quotes', data: quote(10) }));
    vi.mocked(api.fetchQuoteHistory).mockResolvedValueOnce([quote(7), quote(8), quote(9)]);
    await reconnect();
    expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([7, 8, 9]);
  });

  it.each([0, 2])('rejects a history response from revision %i when the stream is on revision 1', async (revision) => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    const quote = (block: number, revision: number): QuoteSnapshot => ({ ...bootstrap.quotes, block, revision });
    await mount();
    const pending = deferred<QuoteSnapshot[]>();
    vi.mocked(api.fetchQuoteHistory).mockReturnValueOnce(pending.promise);
    await act(async () => message({ ch: 'quotes', data: quote(10, 1) }));
    await act(async () => pending.resolve([quote(9, revision), quote(10, revision), quote(11, revision)]));
    expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([10]);
  });

  it.each(['before bootstrap', 'between bootstrap and its render', 'after bootstrap renders'] as const)(
    'asks for history and statistics once on a cold load at revision 1, history landing %s',
    async (landing) => {
      window.history.replaceState(null, '', '/');
      const snapshot = await vi.mocked(api.fetchMarkets)();
      snapshot.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
      snapshot.quotes = { ...snapshot.quotes, block: 10, revision: 1 };
      const bootstrap = deferred<MarketsResponse>(),
        history = deferred<QuoteSnapshot[]>(),
        stats = deferred<ReturnType<typeof summary>>();
      vi.mocked(api.fetchMarkets).mockReturnValue(bootstrap.promise);
      vi.mocked(api.fetchQuoteHistory).mockReturnValue(history.promise);
      vi.mocked(api.fetchQuoteStats).mockReturnValue(stats.promise);
      const requests = () => [api.fetchQuoteHistory, api.fetchQuoteStats].map((f) => vi.mocked(f).mock.calls.length);
      // A valid ancestor of the replacement may carry revision 0.
      const answer = () =>
        history.resolve([
          { ...snapshot.quotes, block: 8, revision: 0 },
          { ...snapshot.quotes, block: 9 },
        ]);
      await mount();
      expect(requests()).toEqual([1, 1]);
      // Statistics that land first wait for bootstrap's revision; they are not taken for revision 0.
      await act(async () => stats.resolve(summary('MON/USDC', 1000, 1000, 1)));
      expect(dashboard.quoteStats).toBeNull();
      if (landing === 'before bootstrap') await act(async () => answer());
      // act renders when its callback returns. A browser renders in a later
      // task, after the history that landed meanwhile has been merged.
      const drain = () => new Promise((done) => setTimeout(done));
      await act(async () => {
        bootstrap.resolve(snapshot);
        if (landing === 'between bootstrap and its render') {
          await drain();
          answer();
          await drain();
        }
      });
      if (landing === 'after bootstrap renders') await act(async () => answer());
      expect(dashboard.quoteStats).toMatchObject({ revision: 1, rows: [{ n: 1000 }] });
      expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([8, 9]);
      // The stream opening on bootstrap's revision asks for neither again.
      await act(async () => {
        status('live');
        message({ ch: 'quotes', data: { ...snapshot.quotes, block: 10 } });
      });
      expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([8, 9, 10]);
      expect(requests()).toEqual([1, 1]);
    },
  );

  it("drops history asked for on load that answers from a revision older than bootstrap's, and asks again", async () => {
    window.history.replaceState(null, '', '/');
    const snapshot = await vi.mocked(api.fetchMarkets)();
    snapshot.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    const bootstrap = deferred<MarketsResponse>(),
      old = deferred<QuoteSnapshot[]>(),
      current = deferred<QuoteSnapshot[]>();
    vi.mocked(api.fetchMarkets).mockReturnValue(bootstrap.promise);
    vi.mocked(api.fetchQuoteHistory).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    await mount();
    snapshot.quotes = { ...snapshot.quotes, block: 10, revision: 1 };
    await act(async () => bootstrap.resolve(snapshot));
    expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(1);
    await act(async () => old.resolve([{ ...snapshot.quotes, block: 11, revision: 0 }]));
    expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(2);
    await act(async () =>
      current.resolve([
        { ...snapshot.quotes, block: 8, revision: 0 },
        { ...snapshot.quotes, block: 9 },
      ]),
    );
    expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([8, 9]);
  });

  it('asks for history and statistics again on each replacement, dropping answers from the revision it replaced', async () => {
    window.history.replaceState(null, '', '/');
    const snapshot = await vi.mocked(api.fetchMarkets)();
    snapshot.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    snapshot.quotes = { ...snapshot.quotes, block: 10, revision: 1 };
    const history = [0, 1, 2].map(() => deferred<QuoteSnapshot[]>()),
      stats = [0, 1, 2].map(() => deferred<ReturnType<typeof summary>>());
    for (const h of history) vi.mocked(api.fetchQuoteHistory).mockReturnValueOnce(h.promise);
    for (const s of stats) vi.mocked(api.fetchQuoteStats).mockReturnValueOnce(s.promise);
    const quote = (block: number, revision: number): QuoteSnapshot => ({ ...snapshot.quotes, block, revision });
    const requests = () => [api.fetchQuoteHistory, api.fetchQuoteStats].map((f) => vi.mocked(f).mock.calls.length);
    const points = () => dashboard.series.venue.points.map((point) => point.block);
    await mount();
    // The stream opens on a replacement made since bootstrap, with both load requests still out.
    await act(async () => message({ ch: 'quotes', data: quote(10, 2) }));
    expect(requests()).toEqual([2, 2]);
    await act(async () => {
      history[0].resolve([quote(10, 1)]);
      stats[0].resolve(summary('MON/USDC', 1000, 1000, 1));
    });
    await act(async () => {
      history[1].resolve([quote(9, 1), quote(10, 2)]);
      stats[1].resolve(summary('MON/USDC', 1000, 999, 2));
    });
    expect(points()).toEqual([9, 10]);
    expect(dashboard.quoteStats).toMatchObject({ revision: 2, rows: [{ n: 999 }] });
    // And one while frames flow.
    await act(async () => message({ ch: 'quotes', data: quote(11, 2) }));
    await act(async () => message({ ch: 'quotes', data: quote(11, 3) }));
    expect(requests()).toEqual([3, 3]);
    expect(dashboard.quoteStats).toBeNull();
    await act(async () => {
      history[2].resolve([quote(10, 2), quote(11, 3)]);
      stats[2].resolve(summary('MON/USDC', 1000, 998, 3));
    });
    expect(points()).toEqual([10, 11]);
    expect(dashboard.quoteStats).toMatchObject({ revision: 3, rows: [{ n: 998 }] });
  });

  it('holds history for the registry when the stream names the revision before state and bootstrap', async () => {
    window.history.replaceState(null, '', '/');
    const snapshot = await vi.mocked(api.fetchMarkets)();
    snapshot.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    snapshot.quotes = { ...snapshot.quotes, block: 10, revision: 1 };
    const bootstrap = deferred<MarketsResponse>(),
      history = deferred<QuoteSnapshot[]>();
    vi.mocked(api.fetchMarkets).mockReturnValue(bootstrap.promise);
    vi.mocked(api.fetchQuoteHistory).mockReturnValue(history.promise);
    const quote = (block: number, revision = 1): QuoteSnapshot => ({ ...snapshot.quotes, block, revision });
    const points = () => dashboard.series.venue?.points.map((point) => point.block);
    await mount();
    await act(async () => {
      status('live');
      message({ ch: 'quotes', data: quote(10) });
    });
    await act(async () => history.resolve([quote(8, 0), quote(9)]));
    await act(async () => message({ ch: 'state', data: { ...snapshot.state, block: 10 } }));
    expect(points()).toEqual([8, 9, 10]);
    await act(async () => bootstrap.resolve(snapshot));
    expect(points()).toEqual([8, 9, 10]);
    expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(1);
  });

  // A second tab: its shared worker replays the cached state and quotes before any answer lands.
  it.each([
    [0, 'before'],
    [0, 'after'],
    [1, 'before'],
    [1, 'after'],
  ] as const)('keeps the one history a second tab asks for at revision %i, landing %s bootstrap', async (revision, landing) => {
    window.history.replaceState(null, '', '/');
    const snapshot = await vi.mocked(api.fetchMarkets)();
    snapshot.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    snapshot.quotes = { ...snapshot.quotes, block: 10, revision };
    const bootstrap = deferred<MarketsResponse>(),
      history = deferred<QuoteSnapshot[]>();
    vi.mocked(api.fetchMarkets).mockReturnValue(bootstrap.promise);
    vi.mocked(api.fetchQuoteHistory).mockReturnValue(history.promise);
    const quote = (block: number): QuoteSnapshot => ({ ...snapshot.quotes, block });
    await mount();
    await act(async () => {
      status('live');
      message({ ch: 'state', data: { ...snapshot.state, block: 10 } });
      message({ ch: 'quotes', data: quote(10) });
    });
    if (landing === 'before') await act(async () => history.resolve([quote(8), quote(9)]));
    await act(async () => bootstrap.resolve(snapshot));
    if (landing === 'after') await act(async () => history.resolve([quote(8), quote(9)]));
    expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([8, 9, 10]);
    expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(1);
  });

  it("asks again at once for statistics asked for on load that answer from a revision older than bootstrap's", async () => {
    window.history.replaceState(null, '', '/');
    const snapshot = await vi.mocked(api.fetchMarkets)();
    snapshot.quotes = { ...snapshot.quotes, block: 10, revision: 1 };
    const bootstrap = deferred<MarketsResponse>();
    vi.mocked(api.fetchMarkets).mockReturnValue(bootstrap.promise);
    vi.mocked(api.fetchQuoteStats)
      .mockResolvedValueOnce(summary('MON/USDC', 1000, 1000, 0))
      .mockResolvedValueOnce(summary('MON/USDC', 1000, 999, 1));
    await mount();
    await act(async () => bootstrap.resolve(snapshot));
    expect(api.fetchQuoteStats).toHaveBeenCalledTimes(2);
    expect(dashboard.quoteStats).toMatchObject({ revision: 1, rows: [{ n: 999 }] });
  });

  // At revision 1 a replacement was made during the drop, and the stream's
  // frame asks for the history before bootstrap lands.
  it.each([0, 1])('reloads history once after a drop, reconnecting at revision %i', async (revision) => {
    window.history.replaceState(null, '', '/');
    const snapshot = await vi.mocked(api.fetchMarkets)();
    snapshot.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    const quote = (block: number, revision = 0): QuoteSnapshot => ({ ...snapshot.quotes, block, revision });
    const points = () => dashboard.series.venue.points.map((point) => point.block);
    vi.mocked(api.fetchQuoteHistory).mockResolvedValueOnce([quote(8), quote(9)]);
    await mount();
    await act(async () => message({ ch: 'quotes', data: quote(10) }));
    expect(points()).toEqual([8, 9, 10]);
    const bootstrap = deferred<MarketsResponse>();
    vi.mocked(api.fetchMarkets).mockReturnValue(bootstrap.promise);
    vi.mocked(api.fetchQuoteHistory).mockResolvedValue([quote(9), quote(10, revision)]);
    await act(async () => {
      status('reconnecting');
      status('live');
      message({ ch: 'quotes', data: quote(11, revision) });
    });
    await act(async () => bootstrap.resolve(snapshot));
    expect(points()).toEqual([9, 10, 11]);
    expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(2);
  });

  it('reloads valid ancestors after a replacement and discards the previous revision request', async () => {
    window.history.replaceState(null, '', '/');
    const old = deferred<QuoteSnapshot[]>(),
      current = deferred<QuoteSnapshot[]>();
    vi.mocked(api.fetchQuoteHistory).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    const quote = (block: number, revision = 0): QuoteSnapshot => ({ ...bootstrap.quotes, block, revision });
    await mount();
    await act(async () => message({ ch: 'quotes', data: quote(10) }));
    await act(async () => message({ ch: 'quotes', data: quote(9, 1) }));
    expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(2);
    await act(async () => current.resolve([quote(7), quote(8), quote(9, 1)]));
    await act(async () => old.resolve([quote(7), quote(8), quote(9), quote(10)]));
    expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([7, 8, 9]);
    expect(dashboard.quotes?.revision).toBe(1);
  });

  it('merges chart history with live frames received during its fetch, including samples collected off-page', async () => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    await mount();
    await act(async () => dashboard.set('tab', 'volume'));
    const pending = deferred<QuoteSnapshot[]>();
    vi.mocked(api.fetchQuoteHistory).mockReturnValue(pending.promise);
    await act(async () => dashboard.set('tab', 'exec'));
    const quote = (block: number): QuoteSnapshot => ({
      ...bootstrap.quotes,
      block,
      ts: Date.now(),
      rows: [
        {
          venueId: 'venue',
          market: 'MON/USDC',
          sizeUsd: 1000,
          bidPx: block,
          askPx: block + 1,
          bidBps: 0,
          askBps: 1,
          spreadBps: 1,
          filledFull: true,
          feeBps: 0,
          ts: Date.now(),
        },
      ],
    });
    await act(async () => message({ ch: 'quotes', data: quote(5) }));
    await act(async () => pending.resolve([quote(2), quote(3), quote(4)]));
    expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([2, 3, 4, 5]);
  });

  it('draws a baseline turned on from the history, over blocks streamed without its rows', async () => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [
      { id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } },
      { id: 'uni', name: 'Uniswap', kind: 'amm', role: 'baseline', color: { dark: '#fff', light: '#000' } },
    ];
    const quote = (block: number, bids: Record<string, number>): QuoteSnapshot => ({
      ...bootstrap.quotes,
      block,
      rows: Object.entries(bids).map(([venueId, bidPx]) => ({
        venueId,
        market: 'MON/USDC',
        sizeUsd: 1000,
        bidPx,
        askPx: bidPx + 1,
        bidBps: 0,
        askBps: 1,
        spreadBps: 1,
        filledFull: true,
        feeBps: 0,
        ts: Date.now(),
      })),
    });
    const bids = (id: string) => dashboard.series[id].points.map((point) => point.bid);
    await mount();
    await act(async () => message({ ch: 'quotes', data: quote(10, { venue: 1 }) }));
    await act(async () => message({ ch: 'quotes', data: quote(11, { venue: 2 }) }));
    vi.mocked(api.fetchQuoteHistory).mockResolvedValue([
      quote(9, { venue: 3, uni: 4 }),
      quote(10, { venue: 5, uni: 6 }),
      quote(11, { uni: 7 }),
    ]);
    await act(async () => dashboard.toggleVenue('uni'));
    expect(bids('uni')).toEqual([4, 6, 7]);
    // A row the stream did deliver stands.
    expect(bids('venue')).toEqual([3, 1, 2]);
  });

  it('starts with a default-on baseline on, over the topic every viewer has', async () => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [
      { id: 'uni', name: 'Uniswap', kind: 'amm', role: 'baseline', color: { dark: '#fff', light: '#000' } },
      { id: 'kuru', name: 'Kuru', kind: 'clob', role: 'baseline', defaultOn: true, color: { dark: '#fff', light: '#000' } },
    ];
    await mount();
    const baseline = () => listeners.flatMap((l) => l.topics).flatMap((t) => (t.channel === 'quotes' ? [t.baseline] : []));
    expect(dashboard.venueToggles).toEqual({ uni: false, kuru: true });
    expect(baseline()).toEqual([false]);
    await act(async () => dashboard.toggleVenue('kuru'));
    expect(baseline()).toEqual([false]);
    await act(async () => dashboard.toggleVenue('uni'));
    expect(baseline()).toEqual([true]);
  });

  // The stream's first frame waits for its socket, so blocks quoted after the
  // history was answered reach the page by neither.
  // The service has no frame for block 11, and one answer still ends short:
  // either way what is missing stays a gap, and is asked for once.
  it.each([
    ['before', [8, 9, 10, 12, 13], [8, 9, 10, 12, 13, 14, 16]],
    ['after', [8, 9, 10, 12, 13], [8, 9, 10, 12, 13, 14, 16]],
    ['before', [8, 9], [8, 9, 13, 14, 16]],
  ] as const)(
    'asks once more for the blocks between the history and the first live frame, the history landing %s it, and draws %j',
    async (landing, answer, drawn) => {
      window.history.replaceState(null, '', '/');
      const bootstrap = await vi.mocked(api.fetchMarkets)();
      bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
      const quote = (block: number): QuoteSnapshot => ({ ...bootstrap.quotes, block });
      const points = () => dashboard.series.venue.points.map((point) => point.block);
      const first = deferred<QuoteSnapshot[]>(),
        again = deferred<QuoteSnapshot[]>();
      vi.mocked(api.fetchQuoteHistory).mockReturnValueOnce(first.promise).mockReturnValueOnce(again.promise);
      await mount();
      if (landing === 'before') await act(async () => first.resolve([quote(8), quote(9)]));
      await act(async () => message({ ch: 'quotes', data: quote(13) }));
      if (landing === 'after') await act(async () => first.resolve([quote(8), quote(9)]));
      // Drawn at once, with its gap, while the rest is asked for.
      expect(points()).toEqual([8, 9, 13]);
      expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(2);
      await act(async () => message({ ch: 'quotes', data: quote(14) }));
      await act(async () => again.resolve(answer.map(quote)));
      await act(async () => message({ ch: 'quotes', data: quote(16) }));
      expect(points()).toEqual(drawn);
      expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['a pair switch', () => dashboard.set('pair', 'BTC/USDC')],
    ['a size switch', () => dashboard.set('size', 100)],
    ['a baseline toggle', () => dashboard.toggleVenue('uni')],
    [
      'a drop',
      () => {
        status('reconnecting');
        status('live');
      },
    ],
    [
      'a switch while the stream is down',
      () => {
        status('reconnecting');
        dashboard.set('pair', 'BTC/USDC');
      },
    ],
  ] as const)('asks once more for the blocks missed by %s', async (_, change) => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [
      { id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } },
      { id: 'uni', name: 'Uniswap', kind: 'amm', role: 'baseline', color: { dark: '#fff', light: '#000' } },
    ];
    const quote = (block: number): QuoteSnapshot => ({ ...bootstrap.quotes, block });
    const points = () => dashboard.series.venue.points.map((point) => point.block);
    vi.mocked(api.fetchQuoteHistory).mockResolvedValueOnce([quote(8), quote(9)]);
    await mount();
    await act(async () => message({ ch: 'quotes', data: quote(10) }));
    expect(points()).toEqual([8, 9, 10]);
    vi.mocked(api.fetchQuoteHistory)
      .mockClear()
      .mockResolvedValueOnce([quote(9), quote(10), quote(11)])
      .mockResolvedValueOnce([quote(10), quote(11), quote(12), quote(13)]);
    await act(async () => change());
    await act(async () => {
      status('live');
      message({ ch: 'quotes', data: quote(13) });
    });
    await act(async () => message({ ch: 'quotes', data: quote(14) }));
    expect(points().slice(-5)).toEqual([10, 11, 12, 13, 14]);
    expect(api.fetchQuoteHistory).toHaveBeenCalledTimes(2);
  });

  it('keeps samples older than one window across a reseed so a held view can pan back', async () => {
    window.history.replaceState(null, '', '/');
    const bootstrap = await vi.mocked(api.fetchMarkets)();
    bootstrap.state.venues = [{ id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { dark: '#fff', light: '#000' } }];
    bootstrap.quotes.ts = Date.now() - 150_000;
    const quote = (block: number, ageMs: number): QuoteSnapshot => ({ ...bootstrap.quotes, block, ts: Date.now() - ageMs });
    await mount();
    await act(async () => message({ ch: 'quotes', data: quote(10, 100_000) }));
    await act(async () => message({ ch: 'quotes', data: quote(11, 0) }));
    vi.mocked(api.fetchQuoteHistory).mockResolvedValue([quote(11, 0)]);
    await act(async () => dashboard.set('tab', 'volume'));
    await act(async () => dashboard.set('tab', 'exec'));
    expect(dashboard.series.venue.points.map((point) => point.block)).toEqual([10, 11]);
  });
});
