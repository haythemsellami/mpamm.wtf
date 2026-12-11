// The outbound feed socket against a real local server: the connect / message /
// close / error contract the exchange feeds and the chain-heads watcher rely on.
import { once } from 'node:events';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'bun:test';
import { openFeed, WS_OPEN } from '../ws-client.js';

const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

function echoServer() {
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('no'); },
    websocket: {
      message(ws, m) { if (m === 'bin') ws.send(Buffer.from('binary')); else if (m === 'bye') ws.close(); else ws.send(`echo:${m}`); },
    },
  });
  stops.push(() => { void server.stop(true); });
  return server;
}

describe('openFeed', () => {
  it('opens, round-trips text and binary frames, and reports a server close', async () => {
    const server = echoServer();
    const feed = openFeed(`ws://127.0.0.1:${server.port}`);
    await once(feed, 'open');
    expect(feed.readyState).toBe(WS_OPEN);
    const got: Array<string | Buffer> = [];
    feed.on('message', (m) => got.push(m));
    feed.send('hi'); feed.send('bin');
    while (got.length < 2) await once(feed, 'message');
    expect(String(got[0])).toBe('echo:hi');
    expect(String(got[1])).toBe('binary');
    feed.send('bye');
    await once(feed, 'close');
  });

  it('delivers a JSON payload identically as text or binary frame (parsers call toString()/String())', async () => {
    const payload = JSON.stringify({ stream: 'btcusdt@depth', data: { b: [['1.5', '2']], é: '✓' } });
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('no'); },
      websocket: { open(ws) { ws.send(payload); ws.send(Buffer.from(payload)); } },
    });
    stops.push(() => { void server.stop(true); });
    const feed = openFeed(`ws://127.0.0.1:${server.port}`);
    const got: Array<string | Buffer> = [];
    feed.on('message', (m) => got.push(m));
    while (got.length < 2) await new Promise((r) => setTimeout(r, 10));
    for (const m of got) { expect(m.toString()).toBe(payload); expect(String(m)).toBe(payload); expect(JSON.parse(m.toString())).toEqual(JSON.parse(payload)); }
    feed.terminate();
  });

  it('terminate() ends the connection with a close event', async () => {
    const server = echoServer();
    const feed = openFeed(`ws://127.0.0.1:${server.port}`);
    await once(feed, 'open');
    feed.terminate();
    await once(feed, 'close');
  });

  it('refused connections raise error then close', async () => {
    const probe = net.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address() as net.AddressInfo;
    probe.close(); await once(probe, 'close');
    const feed = openFeed(`ws://127.0.0.1:${port}`);
    const events: string[] = [];
    feed.on('error', (e) => events.push(e instanceof Error ? 'error' : 'odd')).on('close', () => events.push('close'));
    while (!events.includes('close')) await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(['error', 'close']);
  });

  it('cuts a handshake that never completes', async () => {
    const hang = net.createServer(() => { /* accept, never answer */ }).listen(0, '127.0.0.1');
    stops.push(() => hang.close());
    await once(hang, 'listening');
    const feed = openFeed(`ws://127.0.0.1:${(hang.address() as net.AddressInfo).port}`, { handshakeMs: 200 });
    feed.on('error', () => {});
    const started = Date.now();
    await new Promise((resolve) => feed.once('close', resolve));
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
