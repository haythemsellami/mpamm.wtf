import { openFeed, WS_OPEN, type FeedSocket } from './ws-client.js';
import { crc32 } from 'node:zlib';
import { config } from './config.js';
import { walkLevels, type WalkResult } from './bybit.js';

// Kraken v2 book quantities/prices are JSON numbers. Preserve their decimal
// lexemes: converting through Number drops trailing zeroes required by CRC32.
// https://docs.kraken.com/exchange/guides/websockets/book-checksum-v2
interface Level { price: string; qty: string }
interface BookRepair { reqId?: number; unsubscribing: boolean; retryAt: number }
interface Book { bids: Map<number, Level>; asks: Map<number, Level>; crossed: boolean }
const freshBook = (): Book => ({ bids: new Map(), asks: new Map(), crossed: false });
const EMPTY: WalkResult = { price: 0, filledBase: 0, filledFull: false };
const DEPTH = 25;
// Reconnect backoff. It starts over only after a connection that stayed up
// STABLE_MS: one that fails right after its first message (e.g. an unscoped
// subscription rejection) backs off to the cap instead of
// reconnecting every half second, which Kraken's connection limits punish.
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 60_000;
const STABLE_MS = 60_000;
const BOOK_RETRY_MS = 30_000;

function checksumDigits(value: string): string {
  const [mantissa, exponent] = value.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = whole + fraction;
  const places = whole.length + Number(exponent ?? 0);
  const plain = places <= 0 ? '0'.repeat(-places) + digits
    : places >= digits.length ? digits + '0'.repeat(places - digits.length) : digits;
  return plain.replace(/^0+/, '');
}
function levels(side: Map<number, Level>, ascending: boolean): Level[] {
  return [...side.entries()].sort((a, b) => ascending ? a[0] - b[0] : b[0] - a[0]).map(([, l]) => l);
}

/** USD books for the actual xStocks, plus USD stablecoin crosses. Instrument
 * status gates executable markets (including 24/5 closures). Heartbeats keep
 * an unchanged book alive; disconnects/checksum errors require fresh snapshots.
 * References (mid/walk) never substitute a ticker or last trade for a missing
 * order book; only settledMid, which values fills that already happened, does. */
export class KrakenFeed {
  private books = new Map<string, Book>();
  private repairs = new Map<string, BookRepair>();
  private nextReqId = 0;
  private statuses = new Map<string, string>();
  private changes = new Map<string, number>();
  // Last validated book mid, and the ticker's price. Kept across closures and
  // reconnects (reset() leaves them): they only value settled fills.
  private lastMid = new Map<string, number>();
  private lastTicker = new Map<string, number>();
  private engineOnline = false;
  private engineStatus?: string;   // as Kraken reported it; undefined until it does
  private ws?: FeedSocket;
  private watchdog?: ReturnType<typeof setInterval>;
  private reconnect?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private backoff = RECONNECT_MIN_MS;
  private lastMsgTs = 0;

  constructor(private readonly symbols: string[]) {}
  async start(): Promise<void> {
    this.stopped = false;
    this.connect();
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastMsgTs > 30_000) { this.reset(); this.ws?.terminate(); }
      else this.retryBooks();
    }, 10_000);
  }
  stop(): void {
    this.stopped = true;
    clearInterval(this.watchdog); clearTimeout(this.reconnect);
    const ws = this.ws; this.ws = undefined;
    this.reset(); ws?.close();
  }
  private reset(): void {
    this.repairs.clear(); this.books.clear(); this.statuses.clear(); this.changes.clear(); this.engineOnline = false; this.engineStatus = undefined;
  }
  private book(symbol: string): Book | undefined {
    if (!this.engineOnline || Date.now() - this.lastMsgTs > 30_000 || this.statuses.get(symbol) !== 'online') return;
    const b = this.books.get(symbol);
    if (b && !b.crossed && b.bids.size && b.asks.size) return b;
  }
  mid(symbol: string): number {
    const b = this.book(symbol);
    if (!b) return 0;
    return (Math.max(...b.bids.keys()) + Math.min(...b.asks.keys())) / 2;
  }
  changePct(symbol: string): number { return this.book(symbol) ? this.changes.get(symbol) ?? 0 : 0; }
  /** Kraken itself reports this market as not trading, over a live
   *  connection: a scheduled xStock closure (24/5), a halt, engine
   *  maintenance. Nothing on our side is broken, so it is not reference
   *  starvation. A dead connection, or a status never received, is a failure
   *  and returns false, as does 'delisted', which needs a human. */
  marketClosed(symbol: string): boolean {
    if (Date.now() - this.lastMsgTs > 30_000) return false;
    if (this.engineStatus !== undefined && this.engineStatus !== 'online') return true;
    const s = this.statuses.get(symbol);
    return s !== undefined && s !== 'online' && s !== 'delisted';
  }
  /** USD for VALUING a fill that already settled on-chain: the live mid, else
   *  the last validated mid before a closure or outage, else the ticker's
   *  price, which Kraken sends while a market is closed, so a restart during
   *  a closure still has one. 0 only when Kraken never answered. Never a
   *  reference: bps anchors, walks and markouts use mid() alone. */
  settledMid(symbol: string): number {
    const live = this.mid(symbol);
    if (live > 0) return live;
    return this.lastMid.get(symbol) ?? this.lastTicker.get(symbol) ?? 0;
  }
  walk(symbol: string, side: 'buy' | 'sell', baseSize: number): WalkResult {
    const b = this.book(symbol);
    if (!b || !(baseSize > 0)) return { ...EMPTY };
    const book = levels(side === 'buy' ? b.asks : b.bids, side === 'buy').map((l) => [Number(l.price), Number(l.qty)] as const);
    return walkLevels(book, baseSize, 0);
  }
  private connect(): void {
    if (this.stopped) return;
    this.reset(); this.lastMsgTs = Date.now();
    const ws = openFeed(config.krakenWs);
    this.ws = ws;
    let openedAt = 0;
    ws.on('open', () => {
      if (this.ws !== ws) return;
      openedAt = Date.now();
      ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'instrument', include_tokenized_assets: true } }));
      ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'book', symbol: this.symbols, depth: DEPTH } }));
      ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'ticker', symbol: this.symbols } }));
    });
    ws.on('message', (buf) => {
      if (this.ws !== ws || ws.readyState !== WS_OPEN) return;
      try { this.onMessage(buf.toString()); }
      catch (e) {
        console.warn(`[kraken] ${e instanceof Error ? e.message : 'invalid feed message'}; reconnecting for fresh books`);
        this.reset(); ws.terminate();
      }
    });
    ws.on('error', () => { if (this.ws === ws) this.reset(); ws.terminate(); });
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.reset();
      if (this.stopped) return;
      if (openedAt && Date.now() - openedAt >= STABLE_MS) this.backoff = RECONNECT_MIN_MS;
      this.reconnect = setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
    });
  }
  // Kraken acknowledges each book separately. Unsubscribe first, then ask for
  // a fresh snapshot on the same connection. The first attempt goes out as
  // soon as the book fails (waiting for the watchdog kept it dark ~10 s); a
  // silent or rejected one gets another on the watchdog, even on a book with
  // no further trades.
  private retryBooks(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return;
    const now = Date.now();
    for (const [symbol, repair] of this.repairs) {
      if (now < repair.retryAt) continue;
      repair.retryAt = now + BOOK_RETRY_MS;
      repair.unsubscribing = true;
      repair.reqId = ++this.nextReqId;
      ws.send(JSON.stringify({ method: 'unsubscribe', req_id: repair.reqId, params: { channel: 'book', symbol: [symbol], depth: DEPTH } }));
    }
  }

  private onMessage(raw: string): void {
    const msg = JSON.parse(raw, (key: string, value: unknown, ctx?: { source?: string }) =>
      (key === 'price' || key === 'qty') && typeof value === 'number' ? ctx?.source ?? String(value) : value);
    this.lastMsgTs = Date.now();
    if (typeof msg.req_id === 'number' && (msg.method === 'unsubscribe' || msg.method === 'subscribe')) {
      for (const [symbol, repair] of this.repairs) {
        if (repair.reqId !== msg.req_id) continue;
        if (msg.method === 'unsubscribe' && repair.unsubscribing) {
          // A rejection can mean the book was already unsubscribed. A verified
          // snapshot is required in either case before this symbol can quote.
          repair.unsubscribing = false;
          this.ws?.send(JSON.stringify({ method: 'subscribe', req_id: repair.reqId, params: { channel: 'book', symbol: [symbol], depth: DEPTH, snapshot: true } }));
        } else if (msg.method === 'subscribe' && msg.success === false) {
          console.warn(`[kraken] ${symbol} resubscribe rejected (${String(msg.error)}); retrying within ${BOOK_RETRY_MS / 1000}s`);
        }
        break;
      }
      // Initial subscriptions have no req_id. A late reply to an earlier
      // repair belongs to that symbol's old request, even if it is an error.
      return;
    }
    if (msg.success === false) {
      // Kraken acks each symbol of a subscription separately. One rejected
      // symbol (delisted, renamed, or not served in this region) leaves only
      // its own book unavailable: resetting would drop every other book, and
      // the same rejection on every reconnect would keep them all down.
      if (typeof msg.symbol === 'string' && this.symbols.includes(msg.symbol)) {
        this.books.delete(msg.symbol);
        console.warn(`[kraken] ${msg.symbol} subscription rejected (${String(msg.error)}); its reference stays unavailable`);
        return;
      }
      throw new Error(`subscription failed: ${String(msg.error)}`);
    }
    if (msg.channel === 'status') {
      const system = msg.data?.[0]?.system;
      this.engineStatus = typeof system === 'string' ? system : undefined;
      this.engineOnline = system === 'online';
      return;
    }
    if (msg.channel === 'instrument') {
      for (const p of msg.data?.pairs ?? []) if (this.symbols.includes(p.symbol) && typeof p.status === 'string') this.statuses.set(p.symbol, p.status);
      return;
    }
    if (msg.channel === 'ticker') {
      for (const t of msg.data ?? []) {
        if (Number.isFinite(t.change_pct)) this.changes.set(t.symbol, t.change_pct);
        // the ticker's bid/ask mid, else its last trade: an illiquid xStock
        // (EWYx, 2026-10-28) can have no trade in 24 h, `last: 0`, and a quote
        const bid = Number(t.bid), ask = Number(t.ask), last = Number(t.last);
        const px = bid > 0 && ask > bid ? (bid + ask) / 2 : last > 0 ? last : 0;
        if (this.symbols.includes(t.symbol) && Number.isFinite(px) && px > 0) this.lastTicker.set(t.symbol, px);
      }
      return;
    }
    if (msg.channel !== 'book') return;
    let failed = false;
    for (const d of msg.data ?? []) {
      if (!this.symbols.includes(d.symbol)) continue;
      const snapshot = msg.type === 'snapshot';
      const repair = this.repairs.get(d.symbol);
      if (repair && (!snapshot || repair.unsubscribing)) continue;
      try {
        this.applyBook(d, snapshot);
        this.repairs.delete(d.symbol);
      } catch (e) {
        this.books.delete(d.symbol);
        const why = e instanceof Error ? e.message : 'invalid order book';
        if (repair) {
          console.warn(`[kraken] ${why}; ${d.symbol} repair snapshot rejected, retrying within ${BOOK_RETRY_MS / 1000}s`);
        } else {
          console.warn(`[kraken] ${why}; awaiting a fresh ${d.symbol} snapshot`);
          this.repairs.set(d.symbol, { unsubscribing: false, retryAt: Date.now() });
          failed = true;
        }
      }
    }
    if (failed) this.retryBooks();
  }

  private applyBook(d: { symbol: string; asks?: Level[]; bids?: Level[]; checksum?: number }, snapshot: boolean): void {
    const b = snapshot ? freshBook() : this.books.get(d.symbol);
    if (!b) throw new Error(`book update before snapshot for ${d.symbol}`);
    for (const side of ['asks', 'bids'] as const) {
      for (const l of d[side] ?? []) {
        const price = Number(l.price), qty = Number(l.qty);
        if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty < 0) throw new Error(`invalid level for ${d.symbol}`);
        if (qty === 0) b[side].delete(price);
        else b[side].set(price, { price: String(l.price), qty: String(l.qty) });
      }
      const ordered = levels(b[side], side === 'asks');
      for (const l of ordered.slice(DEPTH)) b[side].delete(Number(l.price));
    }
    const crcInput = [...levels(b.asks, true).slice(0, 10), ...levels(b.bids, false).slice(0, 10)]
      .map((l) => checksumDigits(l.price) + checksumDigits(l.qty)).join('');
    const crc = crc32(crcInput);
    if (d.checksum === undefined || crc !== d.checksum) {
      // The levels as hashed, so the log can tell a formatting fault from a
      // missed delta: NVDAx/USD and ANTx/USD failed every few minutes in
      // production (2026-11-23) while every other book passed.
      const top = (side: Map<number, Level>, ascending: boolean) => levels(side, ascending).slice(0, 10).map((l) => `${l.price}@${l.qty}`).join(' ');
      throw new Error(`book checksum mismatch for ${d.symbol} (got ${d.checksum}, computed ${crc}; asks ${top(b.asks, true)} | bids ${top(b.bids, false)})`);
    }
    // A checksum-valid locked or crossed book can continue receiving deltas.
    // Withhold its mid and both walks until its two sides separate again.
    b.crossed = b.asks.size > 0 && b.bids.size > 0 && Math.max(...b.bids.keys()) >= Math.min(...b.asks.keys());
    this.books.set(d.symbol, b);
    const mid = this.mid(d.symbol);
    if (mid > 0) this.lastMid.set(d.symbol, mid);
  }
}
