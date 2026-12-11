// Bytes on the wire for legacy-stream frames, measured at a raw TCP socket so
// the permessage-deflate result is what a client (and the host's meter) sees.
// Runs unchanged under node+tsx (old ws build) and bun (Bun.serve build):
//   SERVER_SRC=<dir with server.ts> <tsx|bun> server/scripts/measure-ws-wire.ts
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { inflateRawSync, constants } from 'node:zlib';

const { startServer } = await import(`${process.env.SERVER_SRC}/server.ts`);
process.env.API_PORT ??= '18799';

const rows = Array.from({ length: 175 }, (_, i) => ({
  venueId: ['poe', 'clober', 'bybit'][i % 3], market: 'MON/USDC', sizeUsd: 100, bidBps: -80.31 + i, askBps: 25.47 + i,
  bidPx: 0.0262, askPx: 0.0265, spreadBps: 105.78, filledFull: true, feeBps: 23.97, ts: 1_788_327_311_464 + i,
}));
const quotes = { block: 12_345, monUsd: 0.0262, ts: 1, rows };
const state = { chainId: 143, block: 12_345, monUsd: 0.0262, monChangePct: -1.2, takerBps: 2, markets: ['MON/USDC'], sizesUsd: [100, 1000], quoteCadenceMs: 300, source: 'live',
  venues: [{ id: 'poe', name: 'LFJ POE', color: { light: '#111', dark: '#eee' }, kind: 'amm', role: 'venue' }] };
const source = Object.assign(new EventEmitter(), {
  mode: 'sim', start: async () => {}, stop: () => {}, getState: () => state, getQuotes: () => quotes,
  getFills: () => [], getVolume: () => [], queryFills: () => [], leaderboard: async () => ({}), quoteHistory: () => [], gasSeries: () => ({}),
  getDepth: () => undefined, watchDepth: () => () => {},
});
const server = startServer(source) as { port?: number; address?: () => { port: number } };
await new Promise((r) => setTimeout(r, 300));
const port = server.port ?? server.address!().port;

const sock = net.connect(port, '127.0.0.1');
let buf = Buffer.alloc(0); let handshake = ''; let upgraded = false;
const frames: Array<{ rsv1: boolean; opcode: number; wire: number; payload: number; json?: number }> = [];
sock.on('data', (chunk: Buffer) => {
  buf = Buffer.concat([buf, chunk]);
  if (!upgraded) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    handshake = buf.subarray(0, end).toString(); buf = buf.subarray(end + 4); upgraded = true;
  }
  for (;;) {
    if (buf.length < 2) return;
    const rsv1 = (buf[0] & 0x40) !== 0; const opcode = buf[0] & 0x0f; let len = buf[1] & 0x7f; let off = 2;
    if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    if (buf.length < off + len) return;
    let payload = buf.subarray(off, off + len);
    if (rsv1) payload = inflateRawSync(Buffer.concat([payload, Buffer.from([0, 0, 0xff, 0xff])]), { finishFlush: constants.Z_SYNC_FLUSH });
    frames.push({ rsv1, opcode, wire: off + len, payload: len, json: opcode === 1 ? payload.length : undefined });
    buf = buf.subarray(off + len);
  }
});
sock.write([
  'GET /stream HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13',
  'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits', '', '',
].join('\r\n'));
await new Promise((r) => setTimeout(r, 600));
const hello = frames.splice(0);
source.emit('message', { ch: 'quotes', data: quotes });
source.emit('message', { ch: 'state', data: state });
await new Promise((r) => setTimeout(r, 400));
const tick = frames.splice(0);
const ext = /sec-websocket-extensions: (.*)/i.exec(handshake)?.[1] ?? '(none)';
console.log(JSON.stringify({ runtime: typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? 'bun' : 'node', negotiated: ext, rawQuoteJson: Buffer.byteLength(JSON.stringify({ ch: 'quotes', data: quotes })), hello, tick }, null, 1));
sock.destroy();
process.exit(0);
