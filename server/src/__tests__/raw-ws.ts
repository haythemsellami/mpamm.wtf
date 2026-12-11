// A raw-TCP WebSocket client for tests that must see what the server puts on
// the wire: the handshake response headers and each frame's compressed size.
// (A WebSocket client only exposes decompressed messages.)
import net from 'node:net';
import { constants, inflateRawSync } from 'node:zlib';

export interface WireFrame { rsv1: boolean; opcode: number; wireBytes: number; text: string }

export async function rawWs(port: number, headers: Record<string, string> = {}) {
  const sock = net.connect(port, '127.0.0.1');
  let buf = Buffer.alloc(0);
  let response = '';
  let upgraded = false;
  const frames: WireFrame[] = [];
  let notify = () => {};
  sock.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (!upgraded) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      response = buf.subarray(0, end).toString(); buf = buf.subarray(end + 4); upgraded = true;
    }
    for (;;) {
      if (buf.length < 2) break;
      const rsv1 = (buf[0] & 0x40) !== 0; const opcode = buf[0] & 0x0f; let len = buf[1] & 0x7f; let off = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len) break;
      let payload = buf.subarray(off, off + len);
      if (rsv1) payload = inflateRawSync(Buffer.concat([payload, Buffer.from([0, 0, 0xff, 0xff])]), { finishFlush: constants.Z_SYNC_FLUSH });
      frames.push({ rsv1, opcode, wireBytes: off + len, text: payload.toString() });
      buf = buf.subarray(off + len);
    }
    notify();
  });
  const lines = ['GET /stream HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13',
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), '', ''];
  sock.write(lines.join('\r\n'));
  const until = async (cond: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('raw ws: timed out');
      await new Promise<void>((resolve) => { notify = resolve; setTimeout(resolve, 20); });
    }
  };
  await until(() => upgraded);
  return {
    response, frames,
    header: (name: string) => new RegExp(`^${name}: (.*)$`, 'im').exec(response)?.[1],
    until, close: () => sock.destroy(),
  };
}
