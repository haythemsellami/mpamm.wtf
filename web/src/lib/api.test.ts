// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { HIDDEN_GRACE_MS, connectDashboardStream, fetchLeaderboard, whileVisible } from './api';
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
