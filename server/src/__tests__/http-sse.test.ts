// The depth SSE stream on Bun.serve: it must release its watcher when a client
// leaves, and cut a peer that stopped draining (the heap-growth failure
// trySseWrite exists for) rather than queue frames for it forever.
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'bun:test';
import { MARKETS } from '@shared';
import type { DataSource } from '../datasource/index.js';

process.env.API_PORT = '0';
const running: Array<() => void> = [];
afterEach(() => { for (const stop of running.splice(0)) stop(); });

async function boot() {
  const { startServer } = await import('../server.js');
  let push: (json: string) => void = () => {};
  let watching = 0; let released = 0;
  const source = Object.assign(new EventEmitter(), {
    mode: 'sim', start: async () => {}, stop: () => {},
    getState: () => ({}), getQuotes: () => ({ rows: [] }),
    watchDepth: (_m: string, cb: (p: { json: string }) => void) => {
      watching++; push = (json) => cb({ json });
      return () => { released++; };
    },
  }) as unknown as DataSource & EventEmitter;
  const server = startServer(source);
  running.push(() => { void server.stop(true); });
  return { server, push: (j: string) => push(j), stats: () => ({ watching, released }) };
}

const until = async (cond: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end && !cond();) await new Promise((r) => setTimeout(r, 20));
  return cond();
};

describe('GET /api/depth/stream', () => {
  const url = (port: number) => `http://127.0.0.1:${port}/api/depth/stream?market=${encodeURIComponent(MARKETS[0])}`;

  it('streams frames and releases the watcher when the client disconnects', async () => {
    const { server, push, stats } = await boot();
    const res = await fetch(url(server.port));
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    const reader = res.body!.getReader();
    let text = '';
    while (!text.includes('retry: 1000')) text += new TextDecoder().decode((await reader.read()).value);
    push('{"n":1}');
    while (!text.includes('data: {"n":1}')) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(await until(() => stats().released === 1)).toBe(true);
  });

  it('cuts a peer that stopped reading instead of buffering for it', async () => {
    const { server, push, stats } = await boot();
    // a raw socket that sends the request and then never reads
    const socket = await Bun.connect({ hostname: '127.0.0.1', port: server.port, socket: { data() {}, open(s) { s.write(`GET ${new URL(url(server.port)).pathname}?market=${encodeURIComponent(MARKETS[0])} HTTP/1.1\r\nHost: x\r\n\r\n`); pause(s); } } });
    function pause(s: { pause?: () => void }) { s.pause?.(); }
    await until(() => stats().watching === 1);
    const big = JSON.stringify({ pad: 'x'.repeat(500_000) });
    for (let i = 0; i < 80 && stats().released === 0; i++) { push(big); await new Promise((r) => setTimeout(r, 15)); }
    expect(await until(() => stats().released === 1, 5000)).toBe(true);
    socket.end();
  });
});
