import { subscribeTopics } from './subscriptions';
import type { StreamTopic } from '@shared';
import { COMPACT_QUOTE_SCALE, fillCursor, type FillCursor } from '@shared';
import type {
  MarketsResponse,
  StreamMessage,
  DepthSnapshot,
  Fill,
  QuoteRow,
  QuoteSnapshot,
  QuoteStatsResponse,
  LeaderboardResponse,
  GasResponse,
  MarkoutCurvesResponse,
  CompactQuoteFrame,
  CompactQuoteHistory,
} from '@shared';

export async function fetchMarkets(volume = false): Promise<MarketsResponse> {
  const r = await fetch(`/api/bootstrap${volume ? '?volume=1' : ''}`);
  if (!r.ok) throw new Error(`/api/bootstrap ${r.status}`);
  return r.json();
}

/** Every market's quotes at one size, for Execution's market list: ~16 KB, so it is polled, never streamed. */
export async function fetchBoard(size: number): Promise<QuoteRow[]> {
  const r = await fetch(`/api/markets?size=${size}&fills=0&volume=0&notes=0`);
  if (!r.ok) throw new Error(`/api/markets ${r.status}`);
  return ((await r.json()) as MarketsResponse).quotes.rows;
}

/** The last ~60s of real quote ticks for one (market, size) — seeds the
 *  Execution chart so it shows real history instead of a flat pre-fill. Asked
 *  for compact (a few KB where the full frames are ~0.5 MB) and rebuilt into
 *  the frames the chart reads; a server from before the compact form answers
 *  the full frames, which are used as they are. */
export async function fetchQuoteHistory(market: string, size: number): Promise<QuoteSnapshot[]> {
  const r = await fetch(`/api/quotes/history?market=${encodeURIComponent(market)}&size=${size}&format=compact`);
  if (!r.ok) throw new Error(`/api/quotes/history ${r.status}`);
  const body = (await r.json()) as QuoteSnapshot[] | CompactQuoteHistory;
  return Array.isArray(body) ? body : body.frames.map((frame) => decodeQuoteFrame(frame, market, size));
}

/** A compact frame as the chart reads a full one: its block, time and revision,
 *  and each row's prices with their bps against the row's mid. The rest of a
 *  row is not on the wire: spreadBps is ask − bid where both sides quote, and
 *  monUsd, filledFull and feeBps are placeholders the chart never reads. */
function decodeQuoteFrame({ block, ts, revision, mid, rows }: CompactQuoteFrame, market: string, sizeUsd: number): QuoteSnapshot {
  // The server keeps offsets above −COMPACT_QUOTE_SCALE (a price of zero);
  // anything that still decodes to no price reads as unquoted, never NaN.
  const px = (offset: number | null) => (offset === null || mid === null || !(mid > 0) ? 0 : mid * (1 + offset / COMPACT_QUOTE_SCALE));
  return {
    block,
    ts,
    revision,
    monUsd: 0,
    rows: rows.map(([venueId, bid, ask, own = 0]) => {
      const bidPx = px(bid),
        askPx = px(ask),
        rowMid = px(own);
      const bps = (p: number) => (p > 0 && rowMid > 0 ? (p / rowMid - 1) * 1e4 : 0);
      const bidBps = bps(bidPx),
        askBps = bps(askPx);
      const spreadBps = bidPx > 0 && askPx > 0 ? askBps - bidBps : 0;
      return { venueId, market, sizeUsd, bidPx, askPx, bidBps, askBps, spreadBps, filledFull: true, feeBps: 0, ts };
    }),
  };
}

/** Shared, timestamp-windowed aggregates; no raw five-minute samples cross the wire. */
export async function fetchQuoteStats(market: string, size: number): Promise<QuoteStatsResponse> {
  const r = await fetch(`/api/quotes/stats?market=${encodeURIComponent(market)}&size=${size}`);
  if (!r.ok) throw new Error(`/api/quotes/stats ${r.status}`);
  return r.json();
}

/** How long a tab must stay hidden before we suspend its live streams. Long
 *  enough that alt-tabbing to check something never thrashes the connection,
 *  short enough that a dashboard parked on a second monitor stops billing.
 *  Suspending pays for itself after ~1 minute hidden: a resume costs one REST
 *  resync (~0.6MB) against ~13MB/min of stream. */
export const HIDDEN_GRACE_MS = 60_000;

/**
 * A hidden tab renders nothing, so every byte streamed to it is pure egress —
 * and a propAMM dashboard is exactly the kind of page people leave open for
 * days. Both live streams (WS quotes, depth SSE) suspend once the tab has been
 * hidden for HIDDEN_GRACE_MS and reopen the moment it comes back; reopening
 * re-syncs from REST, which is the same path a dropped connection already took.
 *
 * `document.hidden` is false for a visible-but-unfocused window, so watching
 * the dashboard side-by-side with something else keeps streaming as it should.
 * Returns a disposer that removes the listener and cancels a pending suspend.
 */
export function whileVisible(suspend: () => void, resume: () => void): () => void {
  let grace: ReturnType<typeof setTimeout> | undefined;
  const onVisibilityChange = () => {
    if (grace) {
      clearTimeout(grace);
      grace = undefined;
    }
    if (document.hidden) grace = setTimeout(suspend, HIDDEN_GRACE_MS);
    else resume();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  // Seed from the CURRENT state, not just from future events: a tab opened in
  // the background (cmd-click, "open in new tab", session restore) is hidden
  // from load and fires no visibilitychange until it is first focused, so an
  // event-only gate would let exactly those tabs stream unwatched forever.
  // Only the suspend side is seeded — `resume` is the callers' reopen path and
  // there is nothing to reopen before the first suspend.
  if (document.hidden) grace = setTimeout(suspend, HIDDEN_GRACE_MS);
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (grace) clearTimeout(grace);
  };
}

/** What a SWAP_TAPE filter asks /api/fills for: one venue (its id), one side,
 *  a size floor. The server pages the matches, so a rare venue or a whale
 *  floor is never limited to the newest page of every fill. */
export type FillFilter = { venue?: string; side?: 'buy' | 'sell'; minUsd?: number };

const filterQuery = (filter?: FillFilter): string =>
  (filter?.venue ? `&venue=${encodeURIComponent(filter.venue)}` : '') +
  (filter?.side ? `&side=${filter.side}` : '') +
  (filter?.minUsd !== undefined ? `&minUsd=${filter.minUsd}` : '');

/** Recent fills window (persisted) — feeds the live SWAP_TAPE. The leaderboard
 *  and outlier stats come pre-aggregated from /api/leaderboard instead (raw
 *  fills silently truncated the wide windows at any sane fetch cap). */
export async function fetchFills(days = 1, limit = 250, filter?: FillFilter): Promise<Fill[]> {
  const r = await fetch(`/api/fills?days=${days}&limit=${limit}${filterQuery(filter)}`);
  if (!r.ok) throw new Error(`/api/fills ${r.status}`);
  return r.json();
}

/** The `limit` persisted fills just older than `before` (newest-first keyset
 *  page) — SWAP_TAPE "load older". Any age the store retains, or only the
 *  last `days` when given. */
export async function fetchFillsBefore(before: FillCursor, limit = 250, days?: number, filter?: FillFilter): Promise<Fill[]> {
  const since = days === undefined ? '' : `&days=${days}`;
  const r = await fetch(`/api/fills?before=${encodeURIComponent(fillCursor(before))}&limit=${limit}${since}${filterQuery(filter)}`);
  if (!r.ok) throw new Error(`/api/fills ${r.status}`);
  return r.json();
}

/** QUOTE_UPDATE_BURN: per-venue quote-update gas per UTC day (Volume tab). */
export async function fetchGas(): Promise<GasResponse> {
  const r = await fetch('/api/gas');
  if (!r.ok) throw new Error(`/api/gas ${r.status}`);
  return r.json();
}

/** Server-side aggregated leaderboard/markout stats over the FULL window. */
export async function fetchLeaderboard(days: number): Promise<LeaderboardResponse> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const index = await fetch(`/api/leaderboard/publication?days=${days}${attempt ? `&refresh=${Date.now()}` : ''}`);
    if (!index.ok) throw new Error(`/api/leaderboard/publication ${index.status}`);
    const { url } = (await index.json()) as { url: string };
    if (!/^\/api\/analytics\/[a-f0-9]{64}\.json$/.test(url)) throw new Error('invalid aggregate revision');
    const result = await fetch(url);
    if (result.status === 404) continue;
    if (!result.ok) throw new Error(`/api/analytics ${result.status}`);
    return result.json();
  }
  throw new Error('aggregate revision expired');
}

/** Markout curves (−5s → +15s) over the window, as filterable cells. */
export async function fetchMarkoutCurves(days: number): Promise<MarkoutCurvesResponse> {
  const r = await fetch(`/api/markout-curves?days=${days}`);
  if (!r.ok) throw new Error(`/api/markout-curves ${r.status}`);
  return r.json();
}

/** Page-scoped stream, shared across components and visible browser tabs. */
export function connectDashboardStream(
  topics: StreamTopic[],
  onMsg: (message: StreamMessage) => void,
  onState: (state: 'live' | 'reconnecting') => void,
): () => void {
  let dispose: (() => void) | undefined;
  const open = () => {
    dispose ??= subscribeTopics(
      topics,
      (m) => {
        if (m.ch !== 'depth') onMsg(m);
      },
      onState,
    );
  };
  open();
  const gate = whileVisible(() => {
    onState('reconnecting');
    dispose?.();
    dispose = undefined;
  }, open);
  return () => {
    gate();
    dispose?.();
  };
}

export function connectLiveDepth(market: string, onSnapshot: (snapshot: DepthSnapshot) => void): () => void {
  let dispose: (() => void) | undefined;
  const open = () => {
    dispose ??= subscribeTopics([{ channel: 'depth', market }], (m) => {
      if (m.ch === 'depth' && m.data.market === market) onSnapshot(m.data);
    });
  };
  open();
  const gate = whileVisible(() => {
    dispose?.();
    dispose = undefined;
  }, open);
  return () => {
    gate();
    dispose?.();
  };
}
