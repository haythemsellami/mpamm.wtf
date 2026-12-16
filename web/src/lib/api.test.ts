// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { HIDDEN_GRACE_MS, connectDashboardStream, fetchFills, fetchFillsBefore, fetchLeaderboard, whileVisible } from './api';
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
    const suspend = vi.fn(), resume = vi.fn();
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
    setHidden(true); vi.advanceTimersByTime(HIDDEN_GRACE_MS / 2); setHidden(false);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS);
    expect(suspend).not.toHaveBeenCalled();
    stop();
    setHidden(true); vi.advanceTimersByTime(HIDDEN_GRACE_MS);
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
    const dispose = vi.fn(), onState = vi.fn();
    vi.mocked(subscribeTopics).mockReturnValue(dispose);
    onState.mockImplementation(() => expect(dispose).not.toHaveBeenCalled());
    track(connectDashboardStream([], vi.fn(), onState));
    setHidden(true); vi.advanceTimersByTime(HIDDEN_GRACE_MS);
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
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => [] })));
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
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => [] })));
    await fetchFillsBefore(cursor);
    await fetchFillsBefore(cursor, 250, 1, { venue: 'a&b', side: 'buy' });
    expect(urls()).toEqual([
      '/api/fills?before=1700000000000%3A42%3Apoe-0xab-7&limit=250',
      // encoded, so a venue id cannot leak into another parameter
      '/api/fills?before=1700000000000%3A42%3Apoe-0xab-7&limit=250&days=1&venue=a%26b&side=buy',
    ]);
  });

  it('throws on a refused filter so the tape shows RETRY', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 400 })));
    await expect(fetchFills(1, 250, { minUsd: 1 })).rejects.toThrow('/api/fills 400');
    await expect(fetchFillsBefore(cursor, 250, 1, { side: 'buy' })).rejects.toThrow('/api/fills 400');
  });
});

describe('historical publications', () => {
  it('refreshes an expired revision after a server restart', async () => {
    const oldUrl = `/api/analytics/${'a'.repeat(64)}.json`;
    const freshUrl = `/api/analytics/${'b'.repeat(64)}.json`;
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ url: oldUrl }) })
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ url: freshUrl }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ days: 7, generatedAt: 123 }) });
    vi.stubGlobal('fetch', fetcher);
    expect(await fetchLeaderboard(7)).toEqual({ days: 7, generatedAt: 123 });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      '/api/leaderboard/publication?days=7', oldUrl, expect.stringContaining('days=7&refresh='), freshUrl,
    ]);
  });
});
