import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { advanceTimersAsync, freshImport, stubGlobal, unstubAllGlobals } from '@shared/test-utils';

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  constructor() { Socket.instances.push(this); }
  send = mock();
  open() { this.readyState = 1; this.onopen?.(); }
  close() { this.readyState = 3; this.onclose?.(); }
}
class Worker {
  static instances: Worker[] = [];
  onerror?: () => void;
  port = { postMessage: mock(), close: mock(), start: mock(), onmessage: undefined as ((event: { data: unknown }) => void) | undefined };
  constructor() { Worker.instances.push(this); }
  status(status: string) {
    const subscription = this.port.postMessage.mock.calls.map(([message]) => message).findLast((message) => message.type === 'subscribe');
    for (const listener of subscription?.listeners ?? []) this.port.onmessage?.({ data: { id: listener.id, status } });
  }
  live() { this.status('live'); }
  ready(upstreamLive?: boolean) { this.port.onmessage?.({ data: { ready: true, upstreamLive } }); }
  reconnecting() { this.status('reconnecting'); }
  closed() { this.port.onmessage?.({ data: { type: 'closed' } }); }
}
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const SUBSCRIPTIONS = fileURLToPath(new URL('./subscriptions.ts', import.meta.url));
/** A fresh module per test: its listener and worker state must not carry over. */
const loadSubscriptions = () => freshImport<typeof import('./subscriptions')>(SUBSCRIPTIONS);
// One instance per test, shared by every listen() in it, as the module was before.
let subscriptionsModule: ReturnType<typeof loadSubscriptions>;
const clean: (() => void)[] = [];

beforeEach(() => {
  jest.useFakeTimers();
  stubGlobal('WebSocket', Socket);
  stubGlobal('SharedWorker', Worker);
  subscriptionsModule = loadSubscriptions();
  const original = window.addEventListener.bind(window);
  spyOn(window, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    original(type, listener, options);
    clean.push(() => window.removeEventListener(type, listener, options));
  });
});
afterEach(async () => {
  for (const dispose of clean.splice(0).reverse()) dispose();
  await tick();
  mock.restore(); unstubAllGlobals(); jest.useRealTimers();
  Socket.instances = []; Worker.instances = [];
});

async function listen() {
  const { subscribeTopics } = await subscriptionsModule;
  const status = mock();
  clean.push(subscribeTopics([{ channel: 'fill' }], mock(), status));
  await tick();
  return status;
}

describe('subscription recovery', () => {
  it('delivers worker snapshots only to the intended local consumer', async () => {
    const { subscribeTopics } = await subscriptionsModule;
    const first = mock(), second = mock();
    const topics = [{ channel: 'state' as const }];
    const dispose = subscribeTopics(topics, first); clean.push(dispose);
    clean.push(subscribeTopics(topics, second)); await tick();
    const worker = Worker.instances[0];
    const request = worker.port.postMessage.mock.calls.at(-1)![0];
    const [a, b] = request.listeners;
    expect(a.topics).toEqual(topics); expect(b.topics).toEqual(topics);
    const envelope = { topic: 'state', message: { ch: 'state', data: { block: 1 } } };
    worker.port.onmessage?.({ data: { ids: [a.id], envelope } });
    expect(first).toHaveBeenCalledOnce(); expect(second).not.toHaveBeenCalled();
    worker.port.onmessage?.({ data: { ids: [b.id], envelope } });
    expect(first).toHaveBeenCalledOnce(); expect(second).toHaveBeenCalledOnce();
    dispose();
    worker.port.onmessage?.({ data: { ids: [a.id], envelope } });
    expect(first).toHaveBeenCalledOnce(); expect(second).toHaveBeenCalledOnce();
  });

  it.each(['error', 'heartbeat'] as const)('signals a gap before replacing a worker after %s', async (failure) => {
    const first = await listen(), second = await listen();
    const worker = Worker.instances[0];
    worker.live();
    if (failure === 'error') worker.onerror?.();
    else await advanceTimersAsync(80_000);
    await tick();
    expect(Socket.instances).toHaveLength(1);
    for (const status of [first, second]) expect(status.mock.calls.map(([s]) => s)).toEqual(['live', 'reconnecting']);
    worker.live(); // Messages already queued on the abandoned port are stale.
    expect(first).toHaveBeenLastCalledWith('reconnecting');
    Socket.instances[0].open();
    for (const status of [first, second]) expect(status.mock.calls.map(([s]) => s)).toEqual(['live', 'reconnecting', 'live']);
    expect(worker.port.close).not.toHaveBeenCalled();
    worker.closed();
    expect(worker.port.close).toHaveBeenCalledOnce();
  });

  it.each(['shared', 'direct'] as const)('resynchronizes on page restoration with %s connections', async (mode) => {
    if (mode === 'direct') stubGlobal('SharedWorker', undefined);
    const status = await listen();
    if (mode === 'shared') Worker.instances[0].live();
    else Socket.instances[0].open();
    window.dispatchEvent(new Event('pagehide'));
    await tick();
    if (mode === 'shared') {
      expect(Worker.instances[0].port.close).not.toHaveBeenCalled();
      Worker.instances[0].closed();
      expect(Worker.instances[0].port.close).toHaveBeenCalledOnce();
    }
    expect(status.mock.calls.map(([s]) => s)).toEqual(['live']);
    window.dispatchEvent(new Event('pageshow'));
    expect(status).toHaveBeenLastCalledWith('reconnecting');
    await tick();
    if (mode === 'shared') { expect(Worker.instances).toHaveLength(2); Worker.instances[1].live(); }
    else { expect(Socket.instances).toHaveLength(2); Socket.instances[1].open(); }
    expect(status.mock.calls.map(([s]) => s)).toEqual(['live', 'reconnecting', 'live']);
  });

  it('falls back after worker startup timeout', async () => {
    const status = await listen();
    await advanceTimersAsync(5_000);
    expect(status).toHaveBeenLastCalledWith('reconnecting');
    expect(Socket.instances).toHaveLength(1);
    Socket.instances[0].open();
    expect(status).toHaveBeenLastCalledWith('live');
  });

  it('falls back when the port is ready but its upstream never connects', async () => {
    const status = await listen(), worker = Worker.instances[0];
    worker.ready();
    for (let i = 0; i < 4; i++) { await advanceTimersAsync(1_000); worker.ready(false); }
    expect(Socket.instances).toHaveLength(0);
    await advanceTimersAsync(1_000);
    expect(status).toHaveBeenLastCalledWith('reconnecting');
    expect(Socket.instances).toHaveLength(1);
    Socket.instances[0].open();
    expect(status).toHaveBeenLastCalledWith('live');
  });

  it('keeps a healthy idle upstream through explicit socket heartbeats', async () => {
    const status = await listen(), worker = Worker.instances[0]; worker.live();
    for (let i = 0; i < 5; i++) { await advanceTimersAsync(20_000); worker.ready(true); }
    expect(Socket.instances).toHaveLength(0);
    expect(status.mock.calls.map(([s]) => s)).toEqual(['live']);
  });

  it('bounds upstream reconnection even while the worker port still answers', async () => {
    const status = await listen(), worker = Worker.instances[0]; worker.live(); worker.reconnecting();
    for (let i = 0; i < 4; i++) { await advanceTimersAsync(1_000); worker.ready(false); worker.reconnecting(); }
    expect(Socket.instances).toHaveLength(0);
    await advanceTimersAsync(1_000);
    expect(Socket.instances).toHaveLength(1);
    Socket.instances[0].open();
    expect(status).toHaveBeenLastCalledWith('live');
  });

  it.each([true, false])('retires the last listener after acknowledgement or a dead-worker timeout (ack: %s)', async (ack) => {
    const { subscribeTopics } = await subscriptionsModule;
    const dispose = subscribeTopics([{ channel: 'fill' }], mock()); clean.push(dispose);
    await tick();
    const worker = Worker.instances[0]; worker.live();
    dispose(); await tick();
    expect(worker.port.postMessage).toHaveBeenLastCalledWith({ type: 'close' });
    expect(worker.port.close).not.toHaveBeenCalled();
    if (ack) worker.closed(); else await advanceTimersAsync(5_000);
    expect(worker.port.close).toHaveBeenCalledOnce();
    expect(Socket.instances).toHaveLength(0);
  });
});
