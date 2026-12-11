
import { afterEach, describe, expect, it, jest, mock } from 'bun:test';
import { fileURLToPath } from 'node:url';
import type { DepthSnapshot } from '@shared';
import { freshImport, stubGlobal, unstubAllGlobals } from '@shared/test-utils';
import type * as Api from './api';
// A fresh instance: other files mock './api' process-wide (bun's mock.module), and those mocks must not reach this file.
const { HIDDEN_GRACE_MS, connectDepth, connectStream, fetchLeaderboard } =
  await freshImport<typeof Api>(fileURLToPath(new URL('./api.ts', import.meta.url)));

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  closed = false;

  constructor(readonly url: string) { FakeEventSource.instances.push(this); }
  close(): void { this.closed = true; }
  emit(data: string): void { this.onmessage?.(new MessageEvent('message', { data })); }
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;

  constructor(readonly url: string) { FakeWebSocket.instances.push(this); }
  close(): void { if (this.closed) return; this.closed = true; this.onclose?.(); }
  open(): void { this.onopen?.(); }
  emit(data: string): void { this.onmessage?.(new MessageEvent('message', { data })); }
}

/** Drive the Page Visibility API the way a browser does. */
function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

/** Dispose every stream a test opened, even when it fails mid-assertion: a
 *  leaked visibilitychange listener reopens sockets inside LATER tests and
 *  turns one real failure into a confusing cascade. Disposers are idempotent,
 *  so tests still dispose explicitly where that is the thing under test. */
const opened: Array<() => void> = [];
const track = (dispose: () => void): (() => void) => { opened.push(dispose); return dispose; };

afterEach(() => {
  for (const dispose of opened.splice(0)) dispose();
  unstubAllGlobals();
  jest.useRealTimers();
  setHidden(false);
  FakeEventSource.instances = [];
  FakeWebSocket.instances = [];
});

describe('connectDepth', () => {
  it('opens one market-scoped stream, validates events and closes cleanly', () => {
    stubGlobal('EventSource', FakeEventSource);
    const onSnapshot = mock();
    const dispose = track(connectDepth('MON/USDC', onSnapshot));
    const stream = FakeEventSource.instances[0];
    const snapshot = { market: 'MON/USDC', asOfBlock: 12, ts: 34, refMid: 1, venues: [] } satisfies DepthSnapshot;

    expect(stream.url).toBe('/api/depth/stream?market=MON%2FUSDC');
    stream.emit('{bad json');
    stream.emit(JSON.stringify({ ...snapshot, market: 'BTC/USDC' }));
    stream.emit(JSON.stringify(snapshot));
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledWith(snapshot);

    dispose();
    stream.emit(JSON.stringify(snapshot));
    expect(stream.closed).toBe(true);
    expect(onSnapshot).toHaveBeenCalledTimes(1);
  });
});


// A dashboard people leave open for days was streaming ~230KB/s to tabs nobody
// was looking at — the single largest line on the hosting bill (2026-09). These
// pin the suspend/resume contract: no bytes to a hidden tab, no thrash on a
// quick alt-tab, and a resume that heals through the SAME path a real drop uses.
describe('suspending a hidden tab', () => {
  it('closes the stream once hidden past the grace period, and not before', () => {
    jest.useFakeTimers();
    stubGlobal('WebSocket', FakeWebSocket);
    const onState = mock();
    const dispose = track(connectStream(mock(), onState));
    const ws = FakeWebSocket.instances[0];
    ws.open();
    expect(onState).toHaveBeenLastCalledWith('live');

    setHidden(true);
    jest.advanceTimersByTime(HIDDEN_GRACE_MS - 1);
    expect(ws.closed).toBe(false);          // still inside the grace window
    jest.advanceTimersByTime(1);
    expect(ws.closed).toBe(true);
    // the store keys its resync off this, so a resume replays what we missed
    expect(onState).toHaveBeenLastCalledWith('reconnecting');

    dispose();
  });

  it('does not reconnect while the tab stays hidden', () => {
    jest.useFakeTimers();
    stubGlobal('WebSocket', FakeWebSocket);
    const dispose = track(connectStream(mock(), mock()));
    FakeWebSocket.instances[0].open();

    setHidden(true);
    jest.advanceTimersByTime(HIDDEN_GRACE_MS);
    jest.advanceTimersByTime(10 * 60_000);    // ten minutes in the background

    // the reconnect-on-close path must not fight the suspend
    expect(FakeWebSocket.instances).toHaveLength(1);
    dispose();
  });

  it('reopens the moment the tab comes back', () => {
    jest.useFakeTimers();
    stubGlobal('WebSocket', FakeWebSocket);
    const onState = mock();
    const dispose = track(connectStream(mock(), onState));
    FakeWebSocket.instances[0].open();
    setHidden(true);
    jest.advanceTimersByTime(HIDDEN_GRACE_MS);

    setHidden(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1].open();
    expect(onState).toHaveBeenLastCalledWith('live');

    dispose();
  });

  it('ignores a quick alt-tab', () => {
    jest.useFakeTimers();
    stubGlobal('WebSocket', FakeWebSocket);
    const dispose = track(connectStream(mock(), mock()));
    const ws = FakeWebSocket.instances[0];
    ws.open();

    setHidden(true);
    jest.advanceTimersByTime(HIDDEN_GRACE_MS / 2);
    setHidden(false);
    jest.advanceTimersByTime(HIDDEN_GRACE_MS * 2);

    expect(ws.closed).toBe(false);              // never dropped
    expect(FakeWebSocket.instances).toHaveLength(1);
    dispose();
  });

  it('still reconnects after a REAL drop while visible', () => {
    jest.useFakeTimers();
    stubGlobal('WebSocket', FakeWebSocket);
    const onState = mock();
    const dispose = track(connectStream(mock(), onState));
    FakeWebSocket.instances[0].open();

    FakeWebSocket.instances[0].close();          // the network, not us
    expect(onState).toHaveBeenLastCalledWith('reconnecting');
    jest.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    dispose();
  });

  it('suspends the depth stream too, and replays on resume', () => {
    jest.useFakeTimers();
    stubGlobal('EventSource', FakeEventSource);
    const onSnapshot = mock();
    const dispose = track(connectDepth('MON/USDC', onSnapshot));
    expect(FakeEventSource.instances).toHaveLength(1);

    setHidden(true);
    jest.advanceTimersByTime(HIDDEN_GRACE_MS);
    expect(FakeEventSource.instances[0].closed).toBe(true);

    setHidden(false);
    expect(FakeEventSource.instances).toHaveLength(2);
    // the server replays its last completed curve on (re)connect, so the view
    // repaints with a current curve rather than the one it froze on.
    const snapshot = { market: 'MON/USDC', asOfBlock: 99, ts: 1, refMid: 1, venues: [] } satisfies DepthSnapshot;
    FakeEventSource.instances[1].emit(JSON.stringify(snapshot));
    expect(onSnapshot).toHaveBeenCalledWith(snapshot);

    dispose();
  });

  // Opening a link in a background tab — and browser session restore, which
  // loads many tabs hidden at once — never fires visibilitychange until the
  // tab is first focused. An event-only gate would let exactly those tabs
  // stream unwatched forever, which is the worst case it exists to prevent.
  it('suspends a WS opened into an already-hidden tab', () => {
    jest.useFakeTimers();
    stubGlobal('WebSocket', FakeWebSocket);
    setHidden(true);                              // hidden BEFORE the stream opens
    const dispose = track(connectStream(mock(), mock()));
    const ws = FakeWebSocket.instances[0];
    ws.open();

    jest.advanceTimersByTime(HIDDEN_GRACE_MS);
    expect(ws.closed).toBe(true);

    // and it still recovers when the tab is finally looked at
    setHidden(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    dispose();
  });

  it('suspends a depth stream opened into an already-hidden tab', () => {
    jest.useFakeTimers();
    stubGlobal('EventSource', FakeEventSource);
    setHidden(true);
    const dispose = track(connectDepth('MON/USDC', mock()));

    jest.advanceTimersByTime(HIDDEN_GRACE_MS);
    expect(FakeEventSource.instances[0].closed).toBe(true);
    dispose();
  });

  it('stops watching visibility once disposed', () => {
    jest.useFakeTimers();
    stubGlobal('WebSocket', FakeWebSocket);
    const dispose = track(connectStream(mock(), mock()));
    FakeWebSocket.instances[0].open();
    dispose();

    setHidden(true);
    jest.advanceTimersByTime(HIDDEN_GRACE_MS);
    setHidden(false);
    expect(FakeWebSocket.instances).toHaveLength(1);  // no zombie reconnect
  });
});

describe('historical publications', () => {
  it('refreshes an expired revision after a server restart', async () => {
    const oldUrl = `/api/analytics/${'a'.repeat(64)}.json`;
    const freshUrl = `/api/analytics/${'b'.repeat(64)}.json`;
    const fetcher = mock()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ url: oldUrl }) })
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ url: freshUrl }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ days: 7, generatedAt: 123 }) });
    stubGlobal('fetch', fetcher);
    expect(await fetchLeaderboard(7)).toEqual({ days: 7, generatedAt: 123 } as Awaited<ReturnType<typeof fetchLeaderboard>>);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      '/api/leaderboard/publication?days=7', oldUrl, expect.stringContaining('days=7&refresh='), freshUrl,
    ]);
  });
});
