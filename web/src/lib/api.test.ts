// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompactQuoteHistory, QuoteRow, QuoteSnapshot } from '@shared';
import {
  HIDDEN_GRACE_MS,
  connectDashboardStream,
  fetchFills,
  fetchFillsBefore,
  fetchLeaderboard,
  fetchQuoteHistory,
  whileVisible,
} from './api';
import { appendQuoteSnapshot, type QuoteSeries } from './quote-series';
import { subscribeTopics } from './subscriptions';

vi.mock('./subscriptions', () => ({ subscribeTopics: vi.fn() }));

/** Drive the Page Visibility API the way a browser does. */
function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

const stops: (() => void)[] = [];
const track = (stop: () => void) => (stops.push(stop), stop);

afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setHidden(false);
});

// A dashboard people leave open for days was streaming ~230KB/s to tabs nobody
// was looking at (hosting bill, 2026-09). whileVisible is the gate every live
// stream goes through: no bytes to a hidden tab, no thrash on a quick alt-tab.
describe('whileVisible', () => {
  it('suspends once hidden past the grace period, not before, and resumes on return', () => {
    vi.useFakeTimers();
    const suspend = vi.fn(),
      resume = vi.fn();
    const stop = track(whileVisible(suspend, resume));
    setHidden(true);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS - 1);
    expect(suspend).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(suspend).toHaveBeenCalledTimes(1);
    setHidden(false);
    expect(resume).toHaveBeenCalledTimes(1);
    stop();
  });

  it('ignores a quick alt-tab and a disposed gate', () => {
    vi.useFakeTimers();
    const suspend = vi.fn();
    const stop = track(whileVisible(suspend, vi.fn()));
    setHidden(true);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS / 2);
    setHidden(false);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS);
    expect(suspend).not.toHaveBeenCalled();
    stop();
    setHidden(true);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS);
    expect(suspend).not.toHaveBeenCalled();
  });

  it('suspends when opened into an already-hidden tab', () => {
    vi.useFakeTimers();
    setHidden(true);
    const suspend = vi.fn();
    const stop = track(whileVisible(suspend, vi.fn()));
    vi.advanceTimersByTime(HIDDEN_GRACE_MS);
    expect(suspend).toHaveBeenCalledTimes(1);
    stop();
  });

  it('reports reconnecting before tearing the stream down, then reopens', () => {
    vi.useFakeTimers();
    const dispose = vi.fn(),
      onState = vi.fn();
    vi.mocked(subscribeTopics).mockReturnValue(dispose);
    onState.mockImplementation(() => expect(dispose).not.toHaveBeenCalled());
    track(connectDashboardStream([], vi.fn(), onState));
    setHidden(true);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS);
    expect(onState).toHaveBeenLastCalledWith('reconnecting');
    expect(dispose).toHaveBeenCalledTimes(1);
    setHidden(false);
    expect(subscribeTopics).toHaveBeenCalledTimes(2);
  });
});

describe('/api/fills', () => {
  const urls = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
  const cursor = { ts: 1_700_000_000_000, blockNumber: 42, id: 'poe-0xab-7' };

  it('asks for 250 fills, and sends only the parts of a filter that are set', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => [] })),
    );
    await fetchFills();
    await fetchFills(1, 250, {});
    await fetchFills(1, 250, { venue: 'poe', side: 'sell', minUsd: 100_000 });
    await fetchFills(1, 250, { minUsd: 10_000 });
    expect(urls()).toEqual([
      '/api/fills?days=1&limit=250',
      '/api/fills?days=1&limit=250',
      '/api/fills?days=1&limit=250&venue=poe&side=sell&minUsd=100000',
      '/api/fills?days=1&limit=250&minUsd=10000',
    ]);
  });

  it('pages below a cursor at any age, or within the last days a filtered tape asks for', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => [] })),
    );
    await fetchFillsBefore(cursor);
    await fetchFillsBefore(cursor, 250, 1, { venue: 'a&b', side: 'buy' });
    expect(urls()).toEqual([
      '/api/fills?before=1700000000000%3A42%3Apoe-0xab-7&limit=250',
      // encoded, so a venue id cannot leak into another parameter
      '/api/fills?before=1700000000000%3A42%3Apoe-0xab-7&limit=250&days=1&venue=a%26b&side=buy',
    ]);
  });

  it('throws on a refused filter so the tape shows RETRY', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 400 })),
    );
    await expect(fetchFills(1, 250, { minUsd: 1 })).rejects.toThrow('/api/fills 400');
    await expect(fetchFillsBefore(cursor, 250, 1, { side: 'buy' })).rejects.toThrow('/api/fills 400');
  });
});

describe('/api/quotes/history', () => {
  const MID = 0.02;
  const at = (bps: number, mid = MID) => mid * (1 + bps / 1e4);
  const row = (venueId: string, bidBps: number | null, askBps: number | null, mid = MID): QuoteRow => ({
    venueId,
    market: 'MON/USDC',
    sizeUsd: 1000,
    bidBps: bidBps ?? 0,
    askBps: askBps ?? 0,
    bidPx: bidBps === null ? 0 : at(bidBps, mid),
    askPx: askBps === null ? 0 : at(askBps, mid),
    spreadBps: 0,
    filledFull: false,
    oneSided: bidBps === null || askBps === null,
    feeBps: 9,
    cexAskBps: 1,
    ts: 1,
  });
  // The full frames the server holds, and the compact form of them it sends.
  // Ancestors of a replacement keep the revision they were quoted under.
  const full: QuoteSnapshot[] = [
    {
      block: 10,
      ts: 999,
      revision: 0,
      monUsd: 0.03,
      rows: [
        row('poe', -23.3078, 6.1521),
        row('hanji', null, 0), // one-sided, its ask exactly at the mid
        row('crystal', -10, 10, at(50)), // quoted against a mid of its own
      ],
      frame: { emittedAt: 1000.5 } as QuoteSnapshot['frame'],
    },
    { block: 11, ts: 1400, revision: 0, monUsd: 0.03, rows: [] },
    { block: 12, ts: 1800, revision: 1, monUsd: 0.03, rows: [row('poe', -20, 5), row('hanji', 0, null)] },
  ];
  const compact: CompactQuoteHistory = {
    frames: [
      {
        block: 10,
        ts: 1000.5,
        revision: 0,
        mid: MID,
        rows: [
          ['poe', -233078, 61521],
          ['hanji', null, 0],
          ['crystal', 399500, 600500, 500000],
        ],
      },
      { block: 11, ts: 1400, revision: 0, mid: null, rows: [] },
      {
        block: 12,
        ts: 1800,
        revision: 1,
        mid: MID,
        rows: [
          ['poe', -200000, 50000],
          ['hanji', 0, null],
        ],
      },
    ],
  };
  const venues = ['poe', 'hanji', 'crystal'];
  const chart = (frames: QuoteSnapshot[]) => {
    const series: Record<string, QuoteSeries> = {};
    for (const q of frames) appendQuoteSnapshot(series, venues, q, 'MON/USDC', 1000);
    return series;
  };

  it('asks for the compact form and draws what the full frames draw', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => compact })),
    );
    const got = await fetchQuoteHistory('MON/USDC', 1000);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
      '/api/quotes/history?market=MON%2FUSDC&size=1000&format=compact',
    ]);
    expect(got.map((q) => [q.block, q.revision])).toEqual([
      [10, 0],
      [11, 0],
      [12, 1],
    ]);
    const want = chart(full),
      drawn = chart(got);
    // within a ten-thousandth of a bp: px to 1e-8 of itself, the mids to float noise
    const close = (a: number | null, b: number | null, rel: number) => (a === null ? b === null : b !== null && Math.abs(a / b - 1) <= rel);
    for (const venue of venues) {
      expect(drawn[venue].points.map((p) => [p.block, p.ts])).toEqual(want[venue].points.map((p) => [p.block, p.ts]));
      drawn[venue].points.forEach((p, i) => {
        const w = want[venue].points[i];
        expect([close(p.bid, w.bid, 1e-8), close(p.ask, w.ask, 1e-8), close(p.mid, w.mid, 1e-12)], `${venue} @${p.block}`).toEqual([
          true,
          true,
          true,
        ]);
      });
    }
    expect(drawn.hanji.points[0]).toMatchObject({ bid: null, ask: MID, mid: MID });
    expect(drawn.hanji.points[2]).toMatchObject({ bid: MID, ask: null, mid: MID });
  });

  it('never decodes a price, bps or mid to NaN or Infinity', async () => {
    // a row's own mid at −1e8 (a price of zero), a frame's mid below zero: neither is ever sent
    const odd: CompactQuoteHistory = {
      frames: [
        { block: 1, ts: 1, mid: MID, rows: [['poe', 100, 200, -1e8]] },
        { block: 2, ts: 2, mid: -MID, rows: [['poe', 100, 200]] },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => odd })),
    );
    const got = await fetchQuoteHistory('MON/USDC', 1000);
    for (const r of got.flatMap((q) => q.rows))
      expect([r.bidPx, r.askPx, r.bidBps, r.askBps, r.spreadBps].every(Number.isFinite)).toBe(true);
    expect(got[0].rows[0]).toMatchObject({ bidPx: at(0.01), askPx: at(0.02), bidBps: 0, askBps: 0 });
    expect(got[1].rows[0]).toMatchObject({ bidPx: 0, askPx: 0 });
    const points = chart(got).poe.points;
    expect(points.every((p) => [p.bid, p.ask, p.mid].every((x) => x === null || Number.isFinite(x)))).toBe(true);
    expect(points[1]).toMatchObject({ bid: null, ask: null, mid: null });
  });

  it('uses the full frames of a server from before the compact form as they are', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => full })),
    );
    expect(await fetchQuoteHistory('MON/USDC', 1000)).toBe(full);
  });
});

describe('historical publications', () => {
  it('refreshes an expired revision after a server restart', async () => {
    const oldUrl = `/api/analytics/${'a'.repeat(64)}.json`;
    const freshUrl = `/api/analytics/${'b'.repeat(64)}.json`;
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ url: oldUrl }) })
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ url: freshUrl }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ days: 7, generatedAt: 123 }) });
    vi.stubGlobal('fetch', fetcher);
    expect(await fetchLeaderboard(7)).toEqual({ days: 7, generatedAt: 123 });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      '/api/leaderboard/publication?days=7',
      oldUrl,
      expect.stringContaining('days=7&refresh='),
      freshUrl,
    ]);
  });
});
