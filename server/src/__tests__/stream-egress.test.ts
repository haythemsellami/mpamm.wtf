// The stream protocol's cost per connected tab. A bandwidth audit
// (2026-09) measured 228KB/s to every open dashboard — 20GB/day, ~$3/day each —
// from two causes this file locks down:
//
//   1. the `state` frame carried the immutable venue registry AND the
//      maintainer-only `notes` buffer (~11KB of ~12KB) and was re-broadcast on
//      every head advance plus every quote, ~6/s;
//   2. nothing compressed the socket — a WebSocket upgrade is opaque to any
//      edge, and `ws` ships permessage-deflate off by default. (REST needs
//      the same care: Railway's edge compresses nothing — see 'REST
//      compression' below.)
//
// Both are invisible in normal use (the dashboard renders identically either
// way), so only a test keeps them from regressing.
import { EventEmitter, once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'bun:test';
import type { MarketState, StateNote, StreamMessage, VenueMeta } from '@shared';
import type { DataSource } from '../datasource/index.js';

// port 0 ⇒ the OS picks a free one, so this never collides with a dev server.
// Set before the first import of ../server.js, which pulls in config at eval.
process.env.API_PORT = '0';

const VENUES: VenueMeta[] = [
  { id: 'poe', name: 'LFJ POE', color: { light: '#111', dark: '#eee' }, kind: 'amm', role: 'venue' },
  { id: 'clober', name: 'Clober', color: { light: '#222', dark: '#ddd' }, kind: 'clob', role: 'venue' },
  { id: 'bybit', name: 'Bybit', color: { light: '#333', dark: '#ccc' }, kind: 'cex', role: 'reference', taker: true },
];

// NOTES_MAX notes at the sanitizer's length cap — the worst case the buffer can
// actually reach, which is what used to ride every frame.
const NOTES: StateNote[] = Array.from({ length: 60 }, (_, i) => ({
  ts: 1_700_000_000_000 + i,
  level: 'warn' as const,
  code: 'quote.head.fallback' as StateNote['code'],
  venue: 'poe',
  msg: 'x'.repeat(297) + '…',
}));

const STATE: MarketState = {
  chainId: 143, block: 12_345, monUsd: 0.0262, monChangePct: -1.2, takerBps: 2,
  markets: ['MON/USDC'], sizesUsd: [100, 1000], quoteCadenceMs: 300, source: 'live',
  venues: VENUES,
  notes: NOTES,
  realtime: {
    headBlock: 12_345, quoteBlock: 12_344, lagBlocks: 1, frameMs: 210,
    headToFrameMs: 190, eventLoopLagMs: 3, coveragePct60s: 99.2, coalescedBlocks60s: 4,
    headSource: 'ws', wsStatus: 'connected',
  },
};

/** The transport only ever touches these; the rest of DataSource is inert here. */
function stubSource(extra: Record<string, unknown> = {}): DataSource & EventEmitter {
  const source = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(source, {
    mode: 'sim',
    start: async () => {}, stop: () => {},
    getState: () => STATE,
    getQuotes: () => ({ block: 12_345, monUsd: 0.0262, ts: 1, rows: [] }),
    getFills: () => [], getVolume: () => [], queryFills: () => [],
    leaderboard: async () => ({}), quoteHistory: () => [], gasSeries: () => ({}),
    getDepth: () => undefined, watchDepth: () => () => {},
  }, extra);
  return source as unknown as DataSource & EventEmitter;
}

const running: Array<() => void> = [];
afterEach(() => { for (const stop of running.splice(0)) stop(); });

/**
 * A byte-counting TCP relay in front of the server. A WebSocket client only
 * ever sees decompressed payloads, so the compressed size on the wire — what
 * the host bills — is measured below the WebSocket layer, which keeps this
 * file independent of whichever WebSocket implementation either side uses.
 */
async function wireTap(target: number) {
  const state = { down: 0, head: '' };
  const sockets = new Set<Socket>();
  const proxy = createServer((client) => {
    const upstream = connect(target, '127.0.0.1');
    sockets.add(client).add(upstream);
    client.pipe(upstream);
    upstream.on('data', (chunk: Buffer) => {
      if (!state.head.includes('\r\n\r\n')) state.head += chunk.toString('latin1');
      state.down += chunk.length;
      client.write(chunk);
    });
    for (const s of [client, upstream]) s.on('error', () => s.destroy()).on('close', () => { client.destroy(); upstream.destroy(); });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  running.push(() => { for (const s of sockets) s.destroy(); proxy.close(); });
  return { port: (proxy.address() as AddressInfo).port, state };
}

async function boot(extra: Record<string, unknown> = {}) {
  const { startServer } = await import('../server.js');
  const source = stubSource(extra);
  const server = startServer(source);
  await once(server, 'listening');
  running.push(() => server.close());
  return { source, port: (server.address() as AddressInfo).port };
}

/** Collect frames until `want` state frames have arrived (hello counts as one). */
async function collect(port: number, want: number, drive: () => void) {
  const tap = await wireTap(port);
  const client = new WebSocket(`ws://127.0.0.1:${tap.port}/stream`);
  const frames: Array<{ msg: StreamMessage; bytes: number }> = [];
  const done = new Promise<void>((resolve) => {
    client.addEventListener('message', (ev) => {
      const text = String(ev.data);
      const msg = JSON.parse(text) as StreamMessage;
      frames.push({ msg, bytes: Buffer.byteLength(text) });
      if (frames.filter((f) => f.msg.ch === 'state').length >= want) resolve();
    });
  });
  await once(client, 'open');
  drive();
  await done;
  client.close();
  const extensions = /^sec-websocket-extensions:\s*(.*)$/im.exec(tap.state.head)?.[1]?.trim() ?? '';
  return { frames, extensions };
}

describe('WS state frames', () => {
  it('sends the venue registry once (hello) and never again', async () => {
    const { source, port } = await boot();
    const { frames } = await collect(port, 2, () => source.emit('message', { ch: 'state', data: STATE }));
    const states = frames.filter((f) => f.msg.ch === 'state').map((f) => f.msg.data as MarketState);

    expect(states[0].venues).toEqual(VENUES); // hello — the client needs it to render
    expect(states[1].venues).toBeUndefined(); // every tick after — it cannot have changed
  });

  it('never puts the maintainer notes buffer on the stream', async () => {
    const { source, port } = await boot();
    const { frames } = await collect(port, 2, () => source.emit('message', { ch: 'state', data: STATE }));

    for (const { msg } of frames) {
      expect((msg.data as MarketState).notes).toBeUndefined();
    }
    // …and not merely absent from the parsed object: no note text on the wire.
    expect(frames.some((f) => JSON.stringify(f.msg).includes('xxxx'))).toBe(false);
  });

  it('keeps every field the dashboard actually renders', async () => {
    const { source, port } = await boot();
    const { frames } = await collect(port, 2, () => source.emit('message', { ch: 'state', data: STATE }));
    const tick = frames.filter((f) => f.msg.ch === 'state')[1].msg.data as MarketState;

    // the lean frame is a diet, not a different message: everything the UI
    // reads off state must survive it.
    expect(tick).toMatchObject({
      chainId: 143, block: 12_345, monUsd: 0.0262, monChangePct: -1.2, takerBps: 2,
      markets: ['MON/USDC'], sizesUsd: [100, 1000], quoteCadenceMs: 300, source: 'live',
    });
  });

  // Quote-pace telemetry (head/lag/coverage, and each frame's own timings and
  // missing venues) used to ride every state and quote frame to feed a strip of
  // numbers on the Execution tab. It is maintainer telemetry like `notes`: it
  // is served by GET /api/health and never travels the stream.
  it('never puts the quote-pace telemetry on the stream', async () => {
    const frame = {
      headSource: 'ws', headObservedAt: 80, quoteStartedAt: 81, quoteCompletedAt: 99, emittedAt: 100,
      durationMs: 18, adapterMs: { poe: 17.2, clober: 4 }, missingVenues: ['clober'], coalescedBlocks: 0,
    };
    const quotes = { block: 12_345, monUsd: 0.0262, ts: 100, rows: [], frame };
    const { source, port } = await boot({ getQuotes: () => quotes });
    const { frames } = await collect(port, 2, () => {
      source.emit('message', { ch: 'quotes', data: { ...quotes, block: 12_346 } });
      source.emit('message', { ch: 'state', data: STATE });
    });

    const states = frames.filter((f) => f.msg.ch === 'state');
    const quoteFrames = frames.filter((f) => f.msg.ch === 'quotes');
    expect(states).toHaveLength(2);       // hello + tick
    expect(quoteFrames).toHaveLength(2);  // hello + tick
    for (const { msg } of states) expect('realtime' in (msg.data as object)).toBe(false);
    for (const { msg } of quoteFrames) {
      expect('frame' in (msg.data as object)).toBe(false);
      expect((msg.data as { ts: number }).ts).toBe(100); // the chart's timestamp stays
    }
    // …and no trace of it on the wire under another key
    expect(frames.some((f) => /coveragePct60s|adapterMs|missingVenues/.test(JSON.stringify(f.msg)))).toBe(false);
  });

  it('costs an order of magnitude less than the frame it replaced', async () => {
    const { source, port } = await boot();
    const { frames } = await collect(port, 2, () => source.emit('message', { ch: 'state', data: STATE }));
    const tick = frames.filter((f) => f.msg.ch === 'state')[1];
    const before = Buffer.byteLength(JSON.stringify({ ch: 'state', data: STATE }));

    expect(before).toBeGreaterThan(18_000);       // what prod used to ship ~6x/s
    expect(tick.bytes).toBeLessThan(before / 10);
  });

  // The fill tail's lag is the one health field that is conditional: the
  // source puts it on the state only while the tail is behind, so a healthy
  // tick carries no `tail` key at all and the header reads its presence.
  it('carries the tail lag when the source reports one, and no key otherwise', async () => {
    const tail = { block: 121_585_293, lagBlocks: 1_021_587, lagMs: 306_476_100, held: true };
    const { source, port } = await boot();
    const { frames } = await collect(port, 3, () => {
      source.emit('message', { ch: 'state', data: { ...STATE, block: 12_346, tail } });
      source.emit('message', { ch: 'state', data: { ...STATE, block: 12_347 } });
    });
    const [, behind, atTip] = frames.filter((f) => f.msg.ch === 'state').map((f) => f.msg.data as MarketState);

    expect(behind.tail).toEqual(tail);
    expect('tail' in atTip).toBe(false);
  });
});

// The header said "live · RPC OK" and this endpoint said ok for three days
// while the fill tail was held (2026-11-12): neither carried the cursor.
describe('GET /api/health', () => {
  const health = (port: number) => fetch(`http://127.0.0.1:${port}/api/health`);

  it('reports the fill tail and the newest fill beside it', async () => {
    const tail = { block: 121_585_293, lagBlocks: 1_021_587, lagMs: 306_476_100, held: true };
    // the tape is not ordered by time: the newest is found, not assumed last
    const fills = [{ ts: 1_794_481_000_000 }, { ts: 1_794_481_517_000 }, { ts: 1_794_480_000_000 }];
    const { port } = await boot({ tailStatus: () => tail, getFills: () => fills });
    const body = await (await health(port)).json() as Record<string, unknown>;

    expect(body.tail).toEqual({ ...tail, lastFillTs: 1_794_481_517_000 });
  });

  it('omits the newest fill, never a zero, when no fill is held', async () => {
    const tail = { block: 100, lagBlocks: 5, lagMs: 1_500, held: false };
    const { port } = await boot({ tailStatus: () => tail });
    const body = await (await health(port)).json() as Record<string, unknown>;

    expect(body.tail).toEqual(tail);
  });

  it('stays ok on a held tail: it is the deploy healthcheck, and failing it would block the fix', async () => {
    const { port } = await boot({ tailStatus: () => ({ block: 1, lagBlocks: 9_999_999, lagMs: 2_999_999_700, held: true }) });
    const res = await health(port);

    expect(res.status).toBe(200);
    expect((await res.json() as { ok: boolean }).ok).toBe(true);
  });

  it('has no tail field for a source without one (sim)', async () => {
    const { port } = await boot();
    expect('tail' in (await (await health(port)).json() as object)).toBe(false);
  });

  // The one place the quote-pace numbers are served now that neither the
  // stream nor the dashboard carries them: one small request, the whole strip.
  it('serves the quote-pace telemetry: the rolling view and the latest frame', async () => {
    const frame = {
      headSource: 'ws', headObservedAt: 80, quoteStartedAt: 81, quoteCompletedAt: 99, emittedAt: 100,
      durationMs: 18, adapterMs: { poe: 17.2, clober: 4 }, missingVenues: ['clober'], coalescedBlocks: 0,
    };
    const { port } = await boot({ getQuotes: () => ({ block: 12_344, monUsd: 0.0262, ts: 100, rows: [], frame }) });
    const body = await (await health(port)).json() as Record<string, unknown>;

    expect(body.realtime).toEqual(STATE.realtime);
    expect(body.quoteFrame).toEqual({ block: 12_344, ...frame });
  });

  it('has no quoteFrame before the first frame', async () => {
    const { port } = await boot();
    expect('quoteFrame' in (await (await health(port)).json() as object)).toBe(false);
  });
});

describe('WS compression', () => {
  it('negotiates permessage-deflate with no context takeover', async () => {
    const { source, port } = await boot();
    const { extensions } = await collect(port, 1, () => source.emit('message', { ch: 'state', data: STATE }));

    expect(extensions).toContain('permessage-deflate');
    // Both directions must be no-context-takeover or zlib retains a ~300KB
    // window PER CONNECTION between messages — the shape of the 2026-07 OOM.
    expect(extensions).toContain('server_no_context_takeover');
    expect(extensions).toContain('client_no_context_takeover');
  });

  it('compresses a quote frame on the wire', async () => {
    const { PERMESSAGE_DEFLATE } = await import('../server.js');
    const { source, port } = await boot();
    // a realistic matrix: 175 rows is what prod ships (~47KB of JSON).
    const rows = Array.from({ length: 175 }, (_, i) => ({
      venueId: VENUES[i % VENUES.length].id, market: 'MON/USDC', sizeUsd: 100,
      bidBps: -80.31 + i, askBps: 25.47 + i, bidPx: 0.0262, askPx: 0.0265,
      spreadBps: 105.78, filledFull: true, feeBps: 23.97, ts: 1_788_327_311_464 + i,
    }));
    const quotes = { block: 12_345, monUsd: 0.0262, ts: 1, rows };
    const raw = Buffer.byteLength(JSON.stringify({ ch: 'quotes', data: quotes }));

    const tap = await wireTap(port);
    const client = new WebSocket(`ws://127.0.0.1:${tap.port}/stream`);
    await once(client, 'open');
    // the hello frames are in flight already; count only what the quote adds.
    await new Promise((r) => setTimeout(r, 50));
    const before = tap.state.down;
    const seen = new Promise<void>((resolve) => {
      client.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as StreamMessage;
        if (msg.ch === 'quotes' && (msg.data as { rows: unknown[] }).rows.length) resolve();
      });
    });
    source.emit('message', { ch: 'quotes', data: quotes });
    await seen;
    const wire = tap.state.down - before;
    client.close();

    expect(raw).toBeGreaterThan(PERMESSAGE_DEFLATE.threshold);
    expect(wire).toBeGreaterThan(0);
    expect(wire).toBeLessThan(raw / 4); // measured ~6x on prod payloads
  });
});

/** One raw GET: node:http does NOT decompress, so this sees what goes on the wire. */
async function rawGet(port: number, path: string, acceptEncoding: string) {
  const { request } = await import('node:http');
  return new Promise<{ headers: import('node:http').IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: { 'Accept-Encoding': acceptEncoding } }, (res) => {
      if (String(res.headers['content-type']).startsWith('text/event-stream')) { resolve({ headers: res.headers, body: Buffer.alloc(0) }); req.destroy(); return; }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

// Railway's edge forwards responses byte-for-byte, so an uncompressed REST
// body is billed at full size — the app must compress.
describe('REST compression', () => {
  it('serves JSON brotli- or gzip-encoded and byte-identical once decoded', async () => {
    const { brotliDecompressSync, gunzipSync } = await import('node:zlib');
    const { port } = await boot();
    const plain = await rawGet(port, '/api/markets', 'identity');
    const br = await rawGet(port, '/api/markets', 'br, gzip');
    const gz = await rawGet(port, '/api/markets', 'gzip');

    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(br.headers['content-encoding']).toBe('br');
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(brotliDecompressSync(br.body).equals(plain.body)).toBe(true);
    expect(gunzipSync(gz.body).equals(plain.body)).toBe(true);
    expect(br.body.length).toBeLessThan(plain.body.length / 4); // the notes buffer is very repetitive
  });

  it('never compresses the depth SSE stream (a compressor would buffer its frames)', async () => {
    const { port } = await boot();
    const sse = await rawGet(port, '/api/depth/stream?market=MON%2FUSDC', 'br, gzip');
    expect(sse.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(sse.headers['content-encoding']).toBeUndefined();
  });
});
