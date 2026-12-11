import { AnalyticsPublications } from './analytics-publications.js';
import { SubscriptionGateway, streamQuotes } from './stream-v2.js';
import { STREAM_V2_GZIP, STREAM_V2_JSON, SIZES_USD } from '@shared';
import { existsSync } from 'node:fs';
import type { Server } from 'bun';
import { StreamSocket, type SocketData } from './stream-socket.js';
import { reply, corsHeaders, notFound, negotiate } from './http-util.js';
import { serveStatic, serveIndex } from './static-files.js';
import { MARKETS, STREAM_PATH, LEADERBOARD_WINDOW_DAYS, type MarketsResponse, type MarketState, type StreamMessage, type StreamState } from '@shared';
import type { DataSource } from './datasource/index.js';
import { config } from './config.js';
import { venueMeta } from './venues/registry.js';

/** Unsent bytes a stream client may accumulate before we cut it. ~20 quote
 *  ticks of backlog — generous for a real browser on a slow link, reached only
 *  by a peer that has stopped draining. Counted BEFORE compression (ws buffers
 *  the payload while its deflate job is queued), so this stays a bound on the
 *  frames a peer is behind, not on the bytes finally put on the wire. */
export const MAX_BACKLOG_BYTES = 1_000_000;
/** Ping cadence; one unanswered round (≥ this long) terminates the client. */
export const HEARTBEAT_MS = 30_000;
const DEPTH_HEARTBEAT_MS = 15_000;

/**
 * WS compression. The stream is repetitive JSON — the ~47KB quote frame
 * deflates 6.0x and the state frame 4.6x — and NOTHING was compressing it:
 * a WebSocket is an opaque upgrade to any edge, and `ws` ships
 * permessage-deflate off by default. That default cost
 * ~230KB/s per open tab (~20GB/day, ~$3/day of egress).
 *
 * `ws` disables it for a real reason — zlib on Node fragments memory under
 * concurrency — and this process has already been OOM-killed once (see the
 * broadcast loop). So this is tuned for BOUNDED memory, not maximum ratio:
 *
 * - no context takeover on EITHER side ⇒ zlib retains no per-connection
 *   sliding window between messages, so N idle clients cost O(1) instead of
 *   O(N × ~300KB). The ratios above were measured frame-standalone, i.e. under
 *   exactly this setting — giving up context takeover costs us nothing here,
 *   because each frame is a full snapshot rather than a delta against the last.
 * - `concurrencyLimit` caps simultaneous zlib jobs; excess work queues instead
 *   of allocating in parallel.
 * - `threshold` leaves small frames (fill/volume deltas, the lean state frame)
 *   uncompressed, where a deflate block costs more than it saves.
 *
 * level 6 measured 0.22ms per quote frame — at ~3.2 frames/s/client that is
 * single-digit ms of CPU per second even with tens of clients.
 */
export const PERMESSAGE_DEFLATE = {
  compress: 'shared', // one compressor, reset per message: no per-connection window
  decompress: 'shared',
  threshold: 1024, // applied per send in StreamSocket (Bun compresses only when asked)
} as const;

/** The hello frame: everything the client needs to render, minus the
 *  maintainer-only `notes` buffer (~10KB the dashboard never reads — it is
 *  served by GET /api/markets, which the client fetches on connect anyway) and
 *  the quote-pace telemetry (`realtime`, served by GET /api/health). */
export function helloFrame(state: MarketState): StreamState {
  const { notes: _notes, realtime: _realtime, ...rest } = state;
  return rest;
}

/** Every state frame after the hello: also drops the venue registry, which is
 *  immutable for the life of the process. The client keeps the copy it got in
 *  the hello (and re-fetches it with the REST snapshot on every reconnect). */
export function tickFrame(state: StreamState): StreamState {
  const { venues: _venues, ...rest } = helloFrame(state as MarketState);
  return rest;
}

/** Timestamp of the newest fill in a list that is not necessarily ordered. */
export function newestFillTs(fills: readonly { ts: number }[]): number | undefined {
  let newest: number | undefined;
  for (const f of fills) if (newest === undefined || f.ts > newest) newest = f.ts;
  return newest;
}

/** What to do with one stream client on a broadcast. Pure so the backpressure
 *  policy is unit-tested — a wrong 'cut' here would disconnect real users, and
 *  a missing one leaks the heap (see the OOM note on the broadcast loop). */
export function streamAction(readyState: number, bufferedAmount: number): 'send' | 'drop' | 'cut' {
  if (readyState !== StreamSocket.OPEN) return 'drop';           // closing/closed — forget it
  return bufferedAmount > MAX_BACKLOG_BYTES ? 'cut' : 'send'; // hopeless vs healthy
}

type SseWriter = {
  readonly destroyed: boolean;
  readonly writableLength: number;
  write(chunk: string): unknown;
  destroy(): unknown;
};

/** A disconnect can race the destroyed check. Contain both that write failure
 *  and slow-client backlog to this response instead of the server process. */
export function trySseWrite(response: SseWriter, chunk: string): boolean {
  if (response.destroyed) return false;
  if (response.writableLength > MAX_BACKLOG_BYTES) {
    response.destroy();
    return false;
  }
  try {
    response.write(chunk);
    return true;
  } catch {
    response.destroy();
    return false;
  }
}

/**
 * Thin transport over a DataSource (docs/architecture.md: API + system shape): REST snapshots + a WS
 * stream. The frontend renders purely off these and never touches the chain,
 * subgraph, or CEX feeds directly.
 */
export interface RunningServer {
  readonly port: number;
  /** Closes the listener; `force` also drops open SSE/WS connections. */
  stop(force?: boolean): Promise<void>;
}

type Handler = (req: Request, url: URL) => Response | Promise<Response>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): [number, string, Headers] =>
  [status, JSON.stringify(body), new Headers({ 'Content-Type': 'application/json; charset=utf-8', ...headers })];
const warming = () => json({ error: 'history warming' }, 503, { 'Retry-After': '1' });

export function startServer(source: DataSource): RunningServer {
  const gateway = new SubscriptionGateway(source);
  const publications = new AnalyticsPublications();
  const production = process.env.NODE_ENV === 'production';
  const serveWeb = Boolean(config.webDist && existsSync(config.webDist));

  // REST + static compression happens in `reply` (http-util.ts): Railway's edge
  // forwards responses byte-for-byte, and the big routes are large JSON rebuilt
  // per request (/api/fills ~0.5MB, /api/markets ~0.3MB). Brotli at quality 4,
  // not the library default of 11 — 11 spends far more CPU per request than the
  // extra bytes it saves. Never the depth SSE stream: a compressor buffers,
  // which would hold its frames back. The analytics artifact sets its own
  // Content-Encoding, which `reply` leaves alone.
  type Result = [status: number, body: string | Uint8Array | null, headers: Headers];
  type Route = (req: Request, url: URL) => Result | Promise<Result>;

  // `ok` is liveness and nothing else: this is the deploy healthcheck
  // (.railway/railway.ts), and failing it on a held tail would block the very
  // deploy that fixes one. A lagging tail is reported, not failed: `tail` is
  // always present on the live source, with `lastFillTs` (the newest fill
  // held, undefined before any) beside the block lag because "no fill since
  // Tuesday" is the symptom a monitor can alert on without knowing the head.
  //
  // This is also the ONE home of the quote-pace telemetry, which the stream
  // does not carry: `realtime` (head, quoted block, lag, coverage, loop delay,
  // head source) and `quoteFrame`, the latest frame's own record (its block,
  // lifecycle timestamps, per-adapter timings, venues that emitted no row).
  // Instantaneous by design; the history is the `quote.*` notes in the log.
  const health: Route = () => {
    const state = source.getState();
    const tail = source.tailStatus?.();
    const quotes = source.getQuotes();
    return json({
      ok: true, source: source.mode, block: state.block,
      ...(tail ? { tail: { ...tail, lastFillTs: newestFillTs(source.getFills()) } } : {}),
      realtime: state.realtime,
      ...(quotes.frame ? { quoteFrame: { block: quotes.block, ...quotes.frame } } : {}),
      stream: { protocol: 'v2', ...gateway.metrics },
    });
  };

  const bootstrap: Route = (_req, url) => {
    if (source.isReady?.() === false) return warming();
    const { notes: _, ...state } = source.getState();
    return json({ state, quotes: { block: state.block, monUsd: state.monUsd, ts: Date.now(), rows: [] }, fills: [], volume: url.searchParams.get('volume') === '1' ? source.getVolume() : [] },
      200, { 'Cache-Control': 'no-store' });
  };

  const markets: Route = async () => {
    let quotes;
    try { quotes = await (source.fullQuoteSnapshot?.() ?? source.getQuotes()); }
    catch { return json({ error: 'quote snapshot unavailable' }, 503); }
    const body: MarketsResponse = {
      state: source.getState(),
      quotes,
      fills: source.getFills(),
      volume: source.getVolume(),
    };
    return json(body);
  };

  const quotes: Route = async () => {
    try { return json(await (source.fullQuoteSnapshot?.() ?? source.getQuotes())); }
    catch { return json({ error: 'quote snapshot unavailable' }, 503); }
  };
  // the last ~60s of real quote ticks for one (market, size) — seeds the
  // Execution chart on load / pair-switch so it never fabricates flat history.
  const quotesHistory: Route = (_req, url) => {
    const market = param(url, 'market') ?? '';
    const size = positiveNumberParam(param(url, 'size'));
    if (!market || size === undefined) return json({ error: 'market and size query params required' }, 400);
    return json(source.quoteHistory(market, size));
  };
  const quotesStats: Route = (_req, url) => {
    const market = depthMarketParam(param(url, 'market'));
    const size = positiveNumberParam(param(url, 'size'));
    if (!market || size === undefined || !(SIZES_USD as readonly number[]).includes(size)) {
      return json({ error: 'registered market and size required' }, 400);
    }
    return json(source.quoteStats(market, size), 200, { 'Cache-Control': 'no-store' });
  };
  // Depth computation is owned by an isolated worker. REST is a cache read only;
  // it can never open RPC work on this event loop.
  const depth: Route = (_req, url) => {
    const market = depthMarketParam(param(url, 'market'));
    if (!market) return json({ error: 'market must be registered' }, 400);
    const publication = source.getDepth(market);
    if (!publication) return json({ error: 'depth warming' }, 503);
    return [200, publication.json, new Headers({ 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' })];
  };

  const fills: Route = (_req, url) => {
    if (source.isReady?.() === false) return warming();
    // ?days=N → last N days (from the persisted store); ?limit caps the count.
    const days = positiveNumberParam(param(url, 'days'));
    const sinceMs = days === undefined ? undefined : Date.now() - days * 86_400_000;
    const requestedLimit = positiveNumberParam(param(url, 'limit'));
    const limit = Math.min(Math.floor(requestedLimit ?? 1000), 50_000);
    return json(source.queryFills({ sinceMs, limit }));
  };
  // aggregated leaderboard/markout stats over the FULL window (?days=1|7|30) —
  // computed server-side next to the rows; shipping raw fills silently truncated
  // the wide windows at the fetch cap. TAKER-signed; clients derive MAKER.
  const leaderboardPublication: Route = async (_req, url) => {
    const days = positiveNumberParam(param(url, 'days')) ?? 1;
    if (!(LEADERBOARD_WINDOW_DAYS as readonly number[]).includes(days)) return json({ error: 'invalid window' }, 400);
    if (source.isReady?.() === false) return warming();
    try {
      const artifact = await publications.publish(await source.leaderboard(days));
      return json({ url: `/api/analytics/${artifact.revision}.json`, generatedAt: artifact.generatedAt }, 200,
        { 'Cache-Control': 'public, max-age=0, s-maxage=5, must-revalidate' });
    } catch { return json({ error: 'aggregation unavailable' }, 503); }
  };
  const analytics = (revision: string, req: Request): Result => {
    const artifact = /^[a-f0-9]{64}$/.test(revision) ? publications.get(revision) : undefined;
    if (!artifact) { const [s, b, h] = json({ error: 'revision expired; refresh publication' }, 404, { 'Cache-Control': 'no-store' }); return [s, b, h]; }
    const tag = `W/"${revision}"`;
    const headers = new Headers({ 'Cache-Control': 'public, max-age=31536000, immutable', ETag: tag, Vary: 'Accept-Encoding' });
    if (req.headers.get('if-none-match') === tag) return [304, null, headers];
    headers.set('Content-Type', 'application/json; charset=utf-8');
    if (negotiate(req.headers.get('accept-encoding'), ['gzip'])) {
      headers.set('Content-Encoding', 'gzip');
      return [200, artifact.gzip, headers];
    }
    return [200, artifact.json, headers];
  };

  const leaderboard: Route = async (_req, url) => {
    const days = positiveNumberParam(param(url, 'days')) ?? 1;
    if (!(LEADERBOARD_WINDOW_DAYS as readonly number[]).includes(days)) {
      return json({ error: `days must be one of ${LEADERBOARD_WINDOW_DAYS.join(', ')}` }, 400);
    }
    if (source.isReady?.() === false) return warming();
    try { return json(await source.leaderboard(days)); }
    catch { return json({ error: 'aggregation failed' }, 500); }
  };
  // markout curves (−5s → +15s) aggregated per venue/flow/route/category over
  // the window — small cells the client sums under any filter. TAKER-signed.
  const markoutCurves: Route = async (_req, url) => {
    const days = positiveNumberParam(param(url, 'days')) ?? 1;
    if (!(LEADERBOARD_WINDOW_DAYS as readonly number[]).includes(days)) {
      return json({ error: `days must be one of ${LEADERBOARD_WINDOW_DAYS.join(', ')}` }, 400);
    }
    if (source.isReady?.() === false) return warming();
    try {
      return json(await source.markoutCurves(days), 200, { 'Cache-Control': 'public, max-age=0, s-maxage=30, must-revalidate' });
    } catch { return json({ error: 'aggregation failed' }, 500); }
  };
  // QUOTE_UPDATE_BURN: per-venue quote-update gas per UTC day (MON + tx
  // counts), plus which venues are sampled estimates (UI shows ≈).
  const gas: Route = () => json(source.gasSeries());

  const volume: Route = (_req, url) => {
    // honor ?from=&to= (YYYY-MM-DD, lexicographic). Both scope columns
    // (cloberVenue / cloberVault) are carried per row and the client selects, so
    // ?scope is accepted but informational (audit I7).
    const from = param(url, 'from');
    const to = param(url, 'to');
    let days = source.getVolume();
    if (from) days = days.filter((d) => d.utcDay >= from);
    if (to) days = days.filter((d) => d.utcDay <= to);
    return json(days);
  };

  // venue registry (adapters + CEX reference) — id/name/color/kind/role.
  // The frontend also gets this inside /api/markets state.venues; this is a
  // standalone endpoint for external consumers.
  const venues: Route = () => json(venueMeta());

  // Exact paths, matched case-insensitively and ignoring one trailing slash
  // (express's defaults, which the dashboard and external callers may rely on).
  const routes = new Map<string, Route>([
    ['/api/health', health], ['/api/bootstrap', bootstrap], ['/api/markets', markets], ['/api/venues', venues],
    ['/api/quotes', quotes], ['/api/quotes/history', quotesHistory], ['/api/quotes/stats', quotesStats],
    ['/api/depth', depth], ['/api/fills', fills], ['/api/leaderboard/publication', leaderboardPublication],
    ['/api/leaderboard', leaderboard], ['/api/markout-curves', markoutCurves], ['/api/gas', gas], ['/api/volume', volume],
  ]);

  // One-way demand + updates are a natural SSE stream: the first viewer starts
  // the market in the worker, every other viewer shares it, and only completed
  // snapshots cross into this process. Pre-serialized payloads keep fanout cheap.
  function depthStream(req: Request, url: URL, server: Server<SocketData>): Response {
    const market = depthMarketParam(param(url, 'market'))!;
    server.timeout(req, 0); // a quiet SSE connection must outlive Bun's idle timeout
    const encoder = new TextEncoder();
    let closed = false;
    let unwatch = () => {};
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      unwatch();
      try { controller.close(); } catch { /* already closed */ }
    };
    // Bytes queued for a peer that is not draining, as `trySseWrite` bounds them.
    const writer = {
      get destroyed() { return closed; },
      get writableLength() { return Math.max(0, -(controller.desiredSize ?? 0)); },
      write: (chunk: string) => { controller.enqueue(encoder.encode(chunk)); },
      destroy: cleanup,
    };
    const write = (chunk: string) => {
      if (!closed && !trySseWrite(writer, chunk)) cleanup();
    };
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        write('retry: 1000\n\n');
        if (closed) return;
        heartbeat = setInterval(() => { write(': keepalive\n\n'); }, DEPTH_HEARTBEAT_MS);
        heartbeat.unref();
        unwatch = source.watchDepth(market, (publication) => write(`data: ${publication.json}\n\n`));
        if (closed) unwatch();
      },
      cancel: cleanup,
    }, { highWaterMark: 0, size: (chunk?: Uint8Array) => chunk?.byteLength ?? 0 });
    const headers = new Headers({
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    decorate(req, headers);
    return new Response(body, { status: 200, headers });
  }

  /** CORS + HSTS on every response. HSTS (production only): once a browser has
   *  seen this over HTTPS, it forces HTTPS for a year — including subdomains
   *  (www.*) — so there's no plain-http hop to cache as "not secure". Guarded
   *  by NODE_ENV so it never pins localhost in dev; TLS is terminated at
   *  Railway's edge, which only serves us over HTTPS. No `preload` directive —
   *  that's a separate, hard-to-reverse hstspreload.org opt-in. */
  function decorate(req: Request, headers: Headers): void {
    corsHeaders(req, headers);
    if (production && req.method !== 'OPTIONS') headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  async function finish(req: Request, [status, body, headers]: Result, etag = true): Promise<Response> {
    decorate(req, headers);
    return reply(req, status, body, headers, etag);
  }

  async function handle(req: Request, server: Server<SocketData>): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === STREAM_PATH && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      // Prefer a supported v2 encoding even when it is not offered first.
      // Clients offering no subprotocol retain the legacy stream.
      const offered = new Set((req.headers.get('sec-websocket-protocol') ?? '').split(',').map((p) => p.trim()).filter(Boolean));
      const protocol = offered.has(STREAM_V2_GZIP) ? STREAM_V2_GZIP : offered.has(STREAM_V2_JSON) ? STREAM_V2_JSON : '';
      // Bun would echo an unsupported offer back and serve it the legacy stream;
      // `ws` completed the handshake without a protocol, which every client
      // then refuses. Refusing here has the same effect.
      if (offered.size && !protocol) return new Response('Unsupported subprotocol', { status: 400 });
      if (server.upgrade(req, { data: { protocol }, headers: protocol ? { 'Sec-WebSocket-Protocol': protocol } : undefined })) return undefined as unknown as Response;
      return new Response('Bad Request', { status: 400 });
    }
    if (req.method === 'OPTIONS') { // cors(): preflight answered for every path
      const headers = new Headers();
      decorate(req, headers);
      return new Response(null, { status: 204, headers });
    }
    const get = req.method === 'GET' || req.method === 'HEAD';
    const key = (url.pathname.length > 1 ? url.pathname.replace(/\/$/, '') : url.pathname).toLowerCase();
    if (get) {
      if (key === '/api/depth/stream') {
        return depthMarketParam(param(url, 'market')) ? depthStream(req, url, server)
          : finish(req, json({ error: 'market must be registered' }, 400));
      }
      const route = routes.get(key);
      if (route) return finish(req, await route(req, url));
      const analyticsRevision = /^\/api\/analytics\/([^/]+)\.json$/i.exec(url.pathname.replace(/\/$/, ''))?.[1];
      if (analyticsRevision !== undefined) {
        let revision = analyticsRevision;
        try { revision = decodeURIComponent(revision); } catch { /* keep raw */ }
        return finish(req, analytics(revision, req));
      }
      // Production single-service: serve the built frontend same-origin (so the
      // relative /api + /stream URLs just work). Skipped in dev (Vite serves it).
      if (serveWeb) {
        let res = await serveStatic(req, config.webDist, url.pathname, url.search);
        if (!res && !url.pathname.startsWith('/api') && url.pathname !== STREAM_PATH) res = await serveIndex(req, config.webDist);
        if (res) { decorate(req, res.headers); return res; }
      }
    }
    const [status, body, headers] = notFound(req, url.pathname);
    return finish(req, [status, body, headers], false);
  }

  // Ping bookkeeping: clients that owe us a pong from the last heartbeat round.
  const clients = new Set<StreamSocket>();
  const legacyReady = new Set<StreamSocket>();
  const awaitingPong = new Set<StreamSocket>();
  const drop = (ws: StreamSocket) => { clients.delete(ws); legacyReady.delete(ws); awaitingPong.delete(ws); };
  const cut = (ws: StreamSocket) => { drop(ws); try { ws.terminate(); } catch { /* already gone */ } };

  let server: Server<SocketData>;
  try {
    server = Bun.serve<SocketData>({
      port: config.port,
      // Bun closes a connection idle for this long; the max keeps slow aggregations alive.
      idleTimeout: 255,
      fetch: (req, srv) => handle(req, srv as Server<SocketData>),
      error: (err) => { console.error('[mpamm] request failed:', err.message); return new Response('Internal Server Error', { status: 500 }); },
      websocket: {
        maxPayloadLength: 16_384,
        perMessageDeflate: { compress: PERMESSAGE_DEFLATE.compress, decompress: PERMESSAGE_DEFLATE.decompress },
        idleTimeout: 0,
        sendPings: false, // our heartbeat below owns liveness
        open(raw) {
          const ws = new StreamSocket(raw, raw.data.protocol ?? '');
          raw.data.socket = ws;
          clients.add(ws);
          const v2 = ws.protocol === STREAM_V2_GZIP || ws.protocol === STREAM_V2_JSON;
          if (v2) gateway.accept(ws);
          else {
            // A legacy consumer requires every adapter to have completed. Wait for
            // the shared collector instead of handing it a partial deadline frame.
            safeSend(ws, { ch: 'state', data: helloFrame(source.getState()) });
            if (source.fullQuoteSnapshot) {
              void source.fullQuoteSnapshot(true).then((quotes) => {
                if (!clients.has(ws) || ws.readyState !== StreamSocket.OPEN) return;
                safeSend(ws, { ch: 'quotes', data: streamQuotes(quotes) });
                legacyReady.add(ws);
              }).catch(() => cut(ws));
            } else {
              safeSend(ws, { ch: 'quotes', data: streamQuotes(source.getQuotes()) });
              legacyReady.add(ws);
            }
          }
        },
        message(raw, message) { raw.data.socket?.emit('message', typeof message === 'string' ? Buffer.from(message) : message, typeof message !== 'string'); },
        pong(raw) { const ws = raw.data.socket; if (ws) awaitingPong.delete(ws); },
        close(raw) { const ws = raw.data.socket; if (ws) { drop(ws); ws.emit('close'); } },
      },
    });
  } catch (err) {
    // Fail cleanly on a listen error (e.g. another instance already on this port).
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      console.error(`[mpamm] API_PORT ${config.port} is already in use — another instance is running, or set API_PORT to a free port.`);
    } else {
      console.error('[mpamm] server error:', (err as Error).message);
    }
    process.exit(1);
  }

  const onMessage = (m: StreamMessage) => {
    gateway.onMessage(m);
    if (m.ch === 'quotes' && source.quoteSnapshotComplete?.() === false) return;
    const legacy = [...clients].filter((ws) => ws.protocol !== STREAM_V2_GZIP && ws.protocol !== STREAM_V2_JSON
      && (m.ch !== 'quotes' || legacyReady.has(ws)));
    if (!legacy.length) return;
    // Serialize ONCE for the whole fanout, and strip the state frame down to
    // what actually changes (see StreamState — this is the single biggest
    // egress win in the protocol).
    const payload = JSON.stringify(m.ch === 'state' ? { ch: 'state', data: tickFrame(m.data) }
      : m.ch === 'quotes' ? { ch: 'quotes', data: streamQuotes(m.data) } : m);
    for (const ws of legacy) {
      // BACKPRESSURE: a stalled peer (sleeping laptop, backgrounded phone,
      // half-dead TCP) never closes, so every frame we push queues in OUR
      // heap — the quote tick alone is ~46KB at ~3/s, ~500MB per stalled
      // client per hour. That OOM-killed prod (heap 311MB after 18h uptime,
      // 2026-07-29). A live dashboard gains nothing from replaying a stale
      // backlog, so cut anyone who falls this far behind; their browser
      // reconnects and gets a fresh hello.
      const action = streamAction(ws.readyState, ws.bufferedAmount);
      if (action === 'drop') { drop(ws); continue; }
      if (action === 'cut') { cut(ws); continue; }
      ws.send(payload);
    }
  };
  source.on('message', onMessage);

  // HEARTBEAT: a peer that vanished without a close frame keeps readyState
  // OPEN forever, so it would otherwise sit in `clients` buffering for the
  // process lifetime. One missed pong round (≥30s) is enough to cut it.
  const heartbeat = setInterval(() => {
    for (const ws of clients) {
      if (awaitingPong.has(ws)) { cut(ws); continue; }
      awaitingPong.add(ws);
      try { ws.ping(); } catch { cut(ws); }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  console.log(`[mpamm] ${source.mode} source · http://localhost:${server.port} · ws ${STREAM_PATH}`);
  if (serveWeb) console.log(`[mpamm] serving frontend from ${config.webDist}`);

  return {
    port: server.port ?? config.port,
    async stop(force = false) {
      gateway.close(); clearInterval(heartbeat); source.off('message', onMessage);
      await server.stop(force);
    },
  };
}

function safeSend(ws: StreamSocket, m: StreamMessage): void {
  if (ws.readyState === StreamSocket.OPEN) ws.send(JSON.stringify(m));
}

function param(url: URL, name: string): string | undefined {
  return url.searchParams.get(name) ?? undefined;
}

function positiveNumberParam(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function depthMarketParam(raw: string | undefined): string | undefined {
  return typeof raw === 'string' && (MARKETS as readonly string[]).includes(raw) ? raw : undefined;
}
