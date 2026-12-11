import { EventEmitter } from 'node:events';
import type { ServerWebSocket } from 'bun';

/** Per-socket data Bun carries from the upgrade to the websocket handlers. */
export type SocketData = { socket?: StreamSocket; protocol?: string };

/** ws-style frame threshold: below this a deflate block costs more than it saves. */
export const DEFLATE_THRESHOLD = 1024;

/**
 * The slice of a WebSocket the stream code needs, over Bun's ServerWebSocket:
 * `message`/`close` events, `send`, `ping`, `close`, `terminate`, the negotiated
 * `protocol` and the unsent `bufferedAmount` the backpressure policy reads.
 * Bun compresses per `send`, so the threshold the transport used to apply lives
 * here; callers may force it off (already-gzipped payloads).
 */
export class StreamSocket extends EventEmitter {
  static readonly OPEN = 1;
  constructor(private readonly raw: ServerWebSocket<SocketData>, readonly protocol: string) { super(); }
  get readyState(): number { return this.raw.readyState; }
  get bufferedAmount(): number { return this.raw.getBufferedAmount(); }
  send(data: string | Buffer, opts?: { compress?: boolean }): void {
    const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    this.raw.send(data, opts?.compress ?? size >= DEFLATE_THRESHOLD);
  }
  ping(): void { this.raw.ping(); }
  close(code?: number, reason?: string): void { this.raw.close(code, reason); }
  terminate(): void { this.raw.terminate(); }
}
