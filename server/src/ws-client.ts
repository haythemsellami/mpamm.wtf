import { EventEmitter } from 'node:events';

/** Outbound sockets (exchange books, chain heads, and the stream test clients) over the runtime's
 *  global WebSocket, behind the `on('open'|'message'|'error'|'close')` surface
 *  the reconnect logic is written against. Bun's client answers server pings
 *  itself and needs no custom handshake headers for any feed here. */
export const WS_OPEN = 1;

export interface FeedSocket extends EventEmitter {
  readonly readyState: number;
  /** Subprotocol the server selected ('' when none). */
  readonly protocol: string;
  send(data: string | Buffer): void;
  close(): void;
  /** Drop the connection without a closing handshake; a 'close' follows. */
  terminate(): void;
}

class NativeFeed extends EventEmitter implements FeedSocket {
  private readonly ws: WebSocket;
  private opening?: ReturnType<typeof setTimeout>;
  constructor(url: string, handshakeMs?: number, protocols?: string | string[]) {
    super();
    const ws = new WebSocket(url, protocols);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    // `ws` had a handshake timeout; the global client does not, so a connect
    // that never completes is cut here and surfaces as an ordinary close.
    if (handshakeMs) this.opening = setTimeout(() => { if (ws.readyState === 0) this.terminate(); }, handshakeMs);
    ws.onopen = () => { clearTimeout(this.opening); this.emit('open'); };
    ws.onmessage = (e) => {
      const binary = typeof e.data !== 'string';
      this.emit('message', binary ? Buffer.from(e.data as ArrayBuffer) : e.data, binary);
    };
    // The global client reports a failure as a bare event; give listeners an Error.
    ws.onerror = () => this.emit('error', new Error('websocket error'));
    ws.onclose = (e) => { clearTimeout(this.opening); this.emit('close', e.code, e.reason); };
  }
  get readyState(): number { return this.ws.readyState; }
  get protocol(): string { return this.ws.protocol; }
  send(data: string | Buffer): void { this.ws.send(data); }
  close(): void { this.ws.close(); }
  terminate(): void { (this.ws as WebSocket & { terminate(): void }).terminate(); }
}

export function openFeed(url: string, opts: { handshakeMs?: number; protocols?: string | string[] } = {}): FeedSocket {
  return new NativeFeed(url, opts.handshakeMs, opts.protocols);
}
