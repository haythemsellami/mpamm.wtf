import express from 'express';
import compression from 'compression';
import { constants as zlib } from 'node:zlib';
import { AnalyticsPublications } from './analytics-publications.js';
import { SubscriptionGateway, streamQuotes } from './stream-v2.js';
import { STREAM_V2_GZIP, STREAM_V2_JSON, SIZES_USD } from '@shared';
import cors from 'cors';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { MARKETS, STREAM_PATH, LEADERBOARD_WINDOW_DAYS, type DailyVolume, type MarketsResponse, type MarketState, type StreamMessage, type StreamState } from '@shared';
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
  zlibDeflateOptions: { level: 6 },
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  concurrencyLimit: 10,
  threshold: 1024,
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
  if (readyState !== WebSocket.OPEN) return 'drop';           // closing/closed — forget it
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
export function startServer(source: DataSource): Server {
  const app = express();
  const gateway = new SubscriptionGateway(source);
  const publications = new AnalyticsPublications();
  app.use(cors());

  // REST + static compression happens HERE: Railway's edge forwards responses
  // byte-for-byte, and the big routes are large JSON rebuilt per request
  // (/api/fills ~0.5MB, /api/markets ~0.3MB). Brotli at quality 4, not the
  // zlib default of 11 — 11 spends far more CPU per request than the extra
  // bytes it saves. Never the depth SSE stream: a compressor buffers, which
  // would hold its frames back. The analytics artifact sets its own
  // Content-Encoding, which the middleware leaves alone.
  app.use(compression({
    brotli: { params: { [zlib.BROTLI_PARAM_QUALITY]: 4 } },
    filter: (req, res) => !String(res.getHeader('Content-Type') ?? '').startsWith('text/event-stream') && compression.filter(req, res),
  }));

  // HSTS (production only): once a browser has seen this over HTTPS, it forces
  // HTTPS for a year — including subdomains (www.*) — so there's no plain-http
  // hop to cache as "not secure". Guarded by NODE_ENV so it never pins localhost
  // in dev; TLS is terminated at Railway's edge, which only serves us over HTTPS.
  // No `preload` directive — that's a separate, hard-to-reverse hstspreload.org opt-in.
  if (process.env.NODE_ENV === 'production') {
    app.use((_req, res, next) => {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      next();
    });
  }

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
  app.get('/api/health', (_req, res) => {
    const state = source.getState();
    const tail = source.tailStatus?.();
    const quotes = source.getQuotes();
    res.json({
      ok: true, source: source.mode, block: state.block,
      ...(tail ? { tail: { ...tail, lastFillTs: newestFillTs(source.getFills()) } } : {}),
      realtime: state.realtime,
      ...(quotes.frame ? { quoteFrame: { block: quotes.block, ...quotes.frame } } : {}),
      stream: { protocol: 'v2', ...gateway.metrics },
    });
  });

  app.get('/api/bootstrap', (req, res) => {
    if (source.isReady?.() === false) return res.setHeader('Retry-After', '1').status(503).json({ error: 'history warming' });
    const { notes: _, ...state } = source.getState();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ state, quotes: { block: state.block, monUsd: state.monUsd, ts: Date.now(), rows: [] }, fills: [], volume: req.query.volume === '1' ? source.getVolume() : [] });
  });

  app.get('/api/markets', async (_req, res) => {
    let quotes;
    try { quotes = await (source.fullQuoteSnapshot?.() ?? source.getQuotes()); }
    catch { return res.status(503).json({ error: 'quote snapshot unavailable' }); }
    const body: MarketsResponse = {
      state: source.getState(),
      quotes,
      fills: source.getFills(),
      volume: source.getVolume(),
    };
    res.json(body);
  });

  // the venue registry (adapters + CEX reference) — id/name/color/kind/role.
  // The frontend also gets this inside /api/markets state.venues; this is a
  // standalone endpoint for external consumers.
  app.get('/api/venues', (_req, res) => res.json(venueMeta()));

  app.get('/api/quotes', async (_req, res) => {
    try { res.json(await (source.fullQuoteSnapshot?.() ?? source.getQuotes())); }
    catch { res.status(503).json({ error: 'quote snapshot unavailable' }); }
  });
  // the last ~60s of real quote ticks for one (market, size) — seeds the
  // Execution chart on load / pair-switch so it never fabricates flat history.
  app.get('/api/quotes/history', (req, res) => {
    const market = typeof req.query.market === 'string' ? req.query.market : '';
    const size = positiveNumberParam(req.query.size);
    if (!market || size === undefined) return res.status(400).json({ error: 'market and size query params required' });
    res.json(source.quoteHistory(market, size));
  });
  app.get('/api/quotes/stats', (req, res) => {
    const market = depthMarketParam(req.query.market);
    const size = positiveNumberParam(req.query.size);
    if (!market || size === undefined || !(SIZES_USD as readonly number[]).includes(size)) {
      return res.status(400).json({ error: 'registered market and size required' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(source.quoteStats(market, size));
  });
  // Depth computation is owned by an isolated worker. REST is a cache read only;
  // it can never open RPC work on this event loop.
  app.get('/api/depth', (req, res) => {
    const market = depthMarketParam(req.query.market);
    if (!market) return res.status(400).json({ error: 'market must be registered' });
    const publication = source.getDepth(market);
    if (!publication) return res.status(503).json({ error: 'depth warming' });
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/json').send(publication.json);
  });

  // One-way demand + updates are a natural SSE stream: the first viewer starts
  // the market in the worker, every other viewer shares it, and only completed
  // snapshots cross into this process. Pre-serialized payloads keep fanout cheap.
  app.get('/api/depth/stream', (req, res) => {
    const market = depthMarketParam(req.query.market);
    if (!market) return res.status(400).json({ error: 'market must be registered' });
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    let closed = false;
    let unwatch = () => {};
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      unwatch();
    };
    const write = (chunk: string) => {
      if (!closed && !trySseWrite(res, chunk)) cleanup();
    };
    res.once('close', cleanup);
    res.once('error', cleanup);
    write('retry: 1000\n\n');
    if (closed) return;
    heartbeat = setInterval(() => {
      write(': keepalive\n\n');
    }, DEPTH_HEARTBEAT_MS);
    heartbeat.unref();
    unwatch = source.watchDepth(market, (publication) => write(`data: ${publication.json}\n\n`));
    if (closed) unwatch();
  });
  app.get('/api/fills', (req, res) => {
    if (source.isReady?.() === false) return res.setHeader('Retry-After', '1').status(503).json({ error: 'history warming' });
    // ?days=N → last N days (from the persisted store); ?limit caps the count.
    const days = positiveNumberParam(req.query.days);
    const sinceMs = days === undefined ? undefined : Date.now() - days * 86_400_000;
    const requestedLimit = positiveNumberParam(req.query.limit);
    const limit = Math.min(Math.floor(requestedLimit ?? 1000), 50_000);
    res.json(source.queryFills({ sinceMs, limit }));
  });
  // aggregated leaderboard/markout stats over the FULL window (?days=1|7|30) —
  // computed server-side next to the rows; shipping raw fills silently truncated
  // the wide windows at the fetch cap. TAKER-signed; clients derive MAKER.
  app.get('/api/leaderboard/publication', async (req, res) => {
    const days = positiveNumberParam(req.query.days) ?? 1;
    if (!(LEADERBOARD_WINDOW_DAYS as readonly number[]).includes(days)) return res.status(400).json({ error: 'invalid window' });
    if (source.isReady?.() === false) return res.setHeader('Retry-After', '1').status(503).json({ error: 'history warming' });
    try {
      const artifact = await publications.publish(await source.leaderboard(days));
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=5, must-revalidate');
      res.json({ url: `/api/analytics/${artifact.revision}.json`, generatedAt: artifact.generatedAt });
    } catch { res.status(503).json({ error: 'aggregation unavailable' }); }
  });
  app.get('/api/analytics/:revision.json', (req, res) => {
    const revision = req.params.revision;
    const artifact = /^[a-f0-9]{64}$/.test(revision) ? publications.get(revision) : undefined;
    if (!artifact) { res.setHeader('Cache-Control', 'no-store'); return res.status(404).json({ error: 'revision expired; refresh publication' }); }
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('ETag', `W/"${revision}"`);
    res.setHeader('Vary', 'Accept-Encoding');
    if (req.headers['if-none-match'] === `W/"${revision}"`) return res.status(304).end();
    res.type('application/json');
    if (req.acceptsEncodings('gzip')) {
      res.setHeader('Content-Encoding', 'gzip');
      return res.send(artifact.gzip);
    }
    res.send(artifact.json);
  });

  app.get('/api/leaderboard', async (req, res) => {
    const days = positiveNumberParam(req.query.days) ?? 1;
    if (!(LEADERBOARD_WINDOW_DAYS as readonly number[]).includes(days)) {
      return res.status(400).json({ error: `days must be one of ${LEADERBOARD_WINDOW_DAYS.join(', ')}` });
    }
    if (source.isReady?.() === false) return res.setHeader('Retry-After', '1').status(503).json({ error: 'history warming' });
    try { res.json(await source.leaderboard(days)); }
    catch { res.status(500).json({ error: 'aggregation failed' }); }
  });
  // markout curves (−5s → +15s) aggregated per venue/flow/route/category over
  // the window — small cells the client sums under any filter. TAKER-signed.
  app.get('/api/markout-curves', async (req, res) => {
    const days = positiveNumberParam(req.query.days) ?? 1;
    if (!(LEADERBOARD_WINDOW_DAYS as readonly number[]).includes(days)) {
      return res.status(400).json({ error: `days must be one of ${LEADERBOARD_WINDOW_DAYS.join(', ')}` });
    }
    if (source.isReady?.() === false) return res.setHeader('Retry-After', '1').status(503).json({ error: 'history warming' });
    try {
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30, must-revalidate');
      res.json(await source.markoutCurves(days));
    } catch { res.status(500).json({ error: 'aggregation failed' }); }
  });
  // QUOTE_UPDATE_BURN: per-venue quote-update gas per UTC day (MON + tx
  // counts), plus which venues are sampled estimates (UI shows ≈).
  app.get('/api/gas', (_req, res) => res.json(source.gasSeries()));

  app.get('/api/volume', (req, res) => {
    // honor ?from=&to= (YYYY-MM-DD, lexicographic). Both scope columns
    // (cloberVenue / cloberVault) are carried per row and the client selects, so
    // ?scope is accepted but informational (audit I7).
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    // BTR LP PnL rides on each day, with its breakdown where one exists; a day
    // with LP PnL but no volume still appears, so no LP day is dropped.
    const lpByDay = new Map(source.lpNavSeries().map((d) => [d.utcDay, d]));
    const vids = venueMeta().map((v) => v.id);
    const withLp = (d: DailyVolume): DailyVolume => ({
      ...d,
      lpPnlNavUsd: Object.fromEntries(vids.map((v) => [v, v === 'btr' ? (lpByDay.get(d.utcDay)?.pnlUsd ?? null) : null])),
      lpPnlBreakdownUsd: Object.fromEntries(vids.map((v) => [v, v === 'btr' ? (lpByDay.get(d.utcDay)?.breakdown ?? null) : null])),
    });
    const volume = source.getVolume();
    const seen = new Set(volume.map((d) => d.utcDay));
    let days = [...volume, ...[...lpByDay.keys()].filter((k) => !seen.has(k)).map((utcDay) => ({ utcDay, byVenue: {}, partial: false }))]
      .sort((a, b) => (a.utcDay < b.utcDay ? -1 : a.utcDay > b.utcDay ? 1 : 0))
      .map(withLp);
    if (from) days = days.filter((d) => d.utcDay >= from);
    if (to) days = days.filter((d) => d.utcDay <= to);
    res.json(days);
  });

  // Production single-service: serve the built frontend same-origin (so the
  // relative /api + /stream URLs just work). Skipped in dev (Vite serves it).
  if (config.webDist && existsSync(config.webDist)) {
    app.use(express.static(config.webDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path === STREAM_PATH) return next();
      res.sendFile(join(config.webDist, 'index.html'));
    });
    console.log(`[mpamm] serving frontend from ${config.webDist}`);
  }

  const httpServer = createServer(app);
  const wss = new WebSocketServer({
    server: httpServer, path: STREAM_PATH, maxPayload: 16_384, perMessageDeflate: PERMESSAGE_DEFLATE,
    // Prefer a supported v2 encoding even when it is not offered first.
    // Clients offering no subprotocol retain the legacy stream.
    handleProtocols: (protocols) => protocols.has(STREAM_V2_GZIP) ? STREAM_V2_GZIP : protocols.has(STREAM_V2_JSON) ? STREAM_V2_JSON : false,
  });

  const clients = new Set<WebSocket>();
  const legacyReady = new Set<WebSocket>();
  // Clients that owe us a pong from the last heartbeat round.
  const awaitingPong = new Set<WebSocket>();
  wss.on('connection', (ws) => {
    clients.add(ws);
    const v2 = ws.protocol === STREAM_V2_GZIP || ws.protocol === STREAM_V2_JSON;
    if (v2) gateway.accept(ws);
    else {
      // A legacy consumer requires every adapter to have completed. Wait for
      // the shared collector instead of handing it a partial deadline frame.
      safeSend(ws, { ch: 'state', data: helloFrame(source.getState()) });
      if (source.fullQuoteSnapshot) {
        void source.fullQuoteSnapshot(true).then((quotes) => {
          if (!clients.has(ws) || ws.readyState !== WebSocket.OPEN) return;
          safeSend(ws, { ch: 'quotes', data: streamQuotes(quotes) });
          legacyReady.add(ws);
        }).catch(() => cut(ws));
      } else {
        safeSend(ws, { ch: 'quotes', data: streamQuotes(source.getQuotes()) });
        legacyReady.add(ws);
      }
    }
    ws.on('pong', () => awaitingPong.delete(ws));
    ws.on('close', () => drop(ws));
    ws.on('error', () => drop(ws));
  });
  const drop = (ws: WebSocket) => { clients.delete(ws); legacyReady.delete(ws); awaitingPong.delete(ws); };
  const cut = (ws: WebSocket) => { drop(ws); try { ws.terminate(); } catch { /* already gone */ } };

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

  // Fail cleanly on a listen error (e.g. another instance already on this port)
  // instead of crashing with an unhandled 'error' event.
  const onFatal = (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[mpamm] API_PORT ${config.port} is already in use — another instance is running, or set API_PORT to a free port.`);
    } else {
      console.error('[mpamm] server error:', err.message);
    }
    process.exit(1);
  };
  httpServer.on('error', onFatal);
  wss.on('error', onFatal);

  httpServer.listen(config.port, () => {
    console.log(`[mpamm] ${source.mode} source · http://localhost:${config.port} · ws ${STREAM_PATH}`);
  });

  httpServer.on('close', () => { gateway.close(); clearInterval(heartbeat); source.off('message', onMessage); });
  return httpServer;
}

function safeSend(ws: WebSocket, m: StreamMessage): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

function positiveNumberParam(v: unknown): number | undefined {
  const raw = Array.isArray(v) ? v[0] : v;
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function depthMarketParam(v: unknown): string | undefined {
  const raw = Array.isArray(v) ? v[0] : v;
  return typeof raw === 'string' && (MARKETS as readonly string[]).includes(raw) ? raw : undefined;
}
