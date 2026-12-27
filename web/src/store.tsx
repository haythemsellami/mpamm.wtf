import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  MarketState,
  StreamState,
  QuoteSnapshot,
  QuoteStatsResponse,
  Fill,
  DailyVolume,
  VenueMeta,
  LeaderboardResponse,
  GasDay,
  GasResponse,
  MarkoutCurvesResponse,
} from '@shared';
import { pairOf, refCexOf, QUOTE_STATS_REFRESH_MS } from '@shared';
import {
  fetchMarkets,
  fetchFills,
  fetchLeaderboard,
  fetchMarkoutCurves,
  fetchGas,
  fetchQuoteHistory,
  fetchQuoteStats,
  connectDashboardStream,
} from './lib/api';
import { trackLate, type LateState, type LateVenue } from './lib/late-venues';
import { pathForTab, tabFromPath, urlForTab, type Tab } from './lib/tab-route';
import { appendQuoteSnapshot, QUOTE_BUFFER_MS, quoteFrameTime, type QuoteSeries } from './lib/quote-series';
import { FILL_BUFFER_CAP, RESYNC_MAX, resyncDays, TAPE_FETCH } from './lib/tape';
import type { Theme } from './theme';

export type { Tab } from './lib/tab-route';

/** Read the persisted theme, matching the pre-paint script in index.html.
 *  Default is bright (light); only an explicit 'dark' choice opts in. */
const initialTheme = (): Theme => {
  try {
    return localStorage.getItem('pamm-theme') === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
};
const QUOTE_WINDOW_MS = QUOTE_BUFFER_MS; // the chart keeps three windows so a held view can pan back
const QUOTE_SAMPLE_MAX = 4096; // emergency bound, well above three windows at block cadence

const initialTab = (): Tab => tabFromPath(window.location.pathname) ?? 'exec';

export type Series = QuoteSeries;

interface UiState {
  tab: Tab;
  theme: Theme;
  pair: string;
  size: number;
  // per-venue on/off, keyed by VenueMeta.id. Defaults all registry venues on so
  // the reference benchmark still renders when no propAMM venue has a quote.
  venueToggles: Record<string, boolean>;
  // markouts
  mkProto: string;
  mkSide: string;
  mkSize: string;
  mkPaused: boolean;
  /** the window of `mkLb`; its outliers are the last 24 h whatever it is. */
  mkWin: string;
  // Volume tab windows — per chart, per the design. The two BAR charts are
  // brush-windowed (start/end = day indexes into d.volume; null = the default
  // trailing six-month window, derived per render so it tracks the newest
  // day), each with its own independent brush. The three date-windowed
  // charts own from→to ISO pairs (null = that bound open ⇒ full range).
  // Granularities re-bucket the two bar charts ('D'|'W'|'M').
  volStart: number | null;
  volEnd: number | null;
  burnStart: number | null;
  burnEnd: number | null;
  volGran: string;
  burnGran: string;
  cumFrom: string | null;
  cumTo: string | null;
  msFrom: string | null;
  msTo: string | null;
  brkFrom: string | null;
  brkTo: string | null;
  // leaderboard
  lbWin: string;
  lbGroup: string;
  lbHz: string;
  lbWinners: boolean;
  lbTop: number;
  // markout curve filters (Leaderboard tab; window follows lbWin)
  cvFlow: string;
  cvRoute: string;
  cvEntry: string;
}

/** the leaderboard window pills → /api/leaderboard days. */
export const LB_WIN_DAYS: Record<string, number> = { '24H': 1, '7D': 7, '30D': 30 };

interface Dashboard extends UiState {
  conn: 'connecting' | 'live' | 'reconnecting';
  state: MarketState | null;
  quotes: QuoteSnapshot | null;
  /** Whether `quotes` is a frame the stream delivered on this connection, not
   *  bootstrap's chain head or a frame from before a drop. */
  quotesObserved: boolean;
  /** Venues that missed the newest frame, with their last rows (≤ 3 blocks
   *  old): shown greyed, never compared (lib/late-venues). */
  late: LateVenue[];
  volume: DailyVolume[];
  fills: Fill[];
  /** server-side aggregates for the CURRENT leaderboard window (lbWin). */
  lb: LeaderboardResponse | null;
  /** the 24h aggregate (outlier feed) — polled while the Markouts tab is open. */
  mkLb: LeaderboardResponse | null;
  /** markout curves for the CURRENT leaderboard window (lbWin). */
  curves: MarkoutCurvesResponse | null;
  /** QUOTE_UPDATE_BURN series — loaded on entering the Volume tab, then kept
   *  live by the stream's `gas` topic. */
  gas: GasResponse | null;
  frame: number;
  // venue registry (from state.venues) + derived views. Everything venue-related
  // in the UI reads these; nothing about a venue is hardcoded client-side.
  venues: VenueMeta[];
  displayVenues: VenueMeta[]; // role === 'venue' (propAMM makers)
  baselines: VenueMeta[]; // role === 'baseline' (quote-only comparisons, exec-page band)
  reference: VenueMeta | undefined; // default CEX benchmark (first reference)
  references: VenueMeta[]; // all CEX benchmarks (role === 'reference')
  /** the CEX benchmark for a market, routed by base asset (Bybit for MON, Binance for BTC/ETH). */
  referenceFor: (market: string) => VenueMeta | undefined;
  venuesById: Record<string, VenueMeta>;
  series: Record<string, Series>;
  quoteStats: QuoteStatsResponse | null;
  // setters
  set: <K extends keyof UiState>(k: K, v: UiState[K]) => void;
  toggleVenue: (id: string) => void;
  toggleTheme: () => void;
  resetLb: () => void;
}

const Ctx = createContext<Dashboard | null>(null);
export const useDashboard = (): Dashboard => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useDashboard outside provider');
  return c;
};

/** venue ids carried by the current registry — drives the per-venue buffers. */
const venueIds = (state: MarketState | null): string[] => (state?.venues ?? []).map((v) => v.id);

/** The stream ships the venue registry ONLY on the hello frame (see StreamState
 *  — it is immutable and was costing 1.3KB on each of ~6 frames/s). Re-attach
 *  the copy we already hold so every consumer downstream still sees a complete
 *  MarketState. A frame that arrives before we have a registry at all is dropped
 *  rather than rendered: a venue-less state would blank every venue-keyed view. */
const mergeState = (prev: MarketState | null, next: StreamState): MarketState | null => {
  const venues = next.venues ?? prev?.venues;
  return venues ? { ...next, venues, quoteMarkets: next.quoteMarkets ?? prev?.quoteMarkets } : prev;
};

/** `chartOnly`: the pop-out window. Runs the exec topics for that one pair without the 5-minute stats poll; `venues` is the
 *  opener's enabled set (`null` = the registry defaults), so the popout opens on the same venues the chart had. */
export function DashboardProvider({
  children,
  chartOnly,
}: {
  children: ReactNode;
  chartOnly?: { pair: string; size: number; venues?: string[] | null };
}) {
  const chartVenues = chartOnly?.venues ?? null;
  const [ui, setUi] = useState<UiState>(() => ({
    // size: the opening notional for QUOTE + ROLLING_STATS ($1k, one of SIZES_USD).
    tab: chartOnly ? 'exec' : initialTab(),
    theme: initialTheme(),
    pair: chartOnly?.pair ?? 'MON/USDC',
    size: chartOnly?.size ?? 1000,
    venueToggles: {},
    mkProto: 'ALL',
    mkSide: 'ALL',
    mkSize: 'ANY',
    mkPaused: false,
    mkWin: '24H',
    volStart: null,
    volEnd: null,
    burnStart: null,
    burnEnd: null,
    volGran: 'D',
    burnGran: 'D',
    cumFrom: null,
    cumTo: null,
    msFrom: null,
    msTo: null,
    brkFrom: null,
    brkTo: null,
    lbWin: '24H',
    lbGroup: 'PROTOCOL',
    lbHz: 'T+0S',
    lbWinners: true,
    lbTop: 25,
    cvFlow: 'ALL',
    cvRoute: 'ALL',
    cvEntry: 'ALL',
  }));
  const [conn, setConn] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const [state, setState] = useState<MarketState | null>(null);
  const stateBlockRef = useRef(0);
  const [quotes, setQuotes] = useState<QuoteSnapshot | null>(null);
  const [late, setLate] = useState<LateVenue[]>([]);
  const lateRef = useRef<LateState | null>(null);
  const [quoteStats, setQuoteStats] = useState<QuoteStatsResponse | null>(null);
  const [volume, setVolume] = useState<DailyVolume[]>([]);
  const [fills, setFills] = useState<Fill[]>([]);
  const [lb, setLb] = useState<LeaderboardResponse | null>(null);
  const [mkLb, setMkLb] = useState<LeaderboardResponse | null>(null);
  const [curves, setCurves] = useState<MarkoutCurvesResponse | null>(null);
  const [gas, setGas] = useState<GasResponse | null>(null);
  const [frame, setFrame] = useState(0);

  // The URL is the shareable form of tab state. Canonicalize direct loads,
  // restore the selected tab on browser navigation, and preserve any filters
  // another feature has placed in the query string or hash.
  useEffect(() => {
    const syncFromLocation = () => {
      const tab = tabFromPath(window.location.pathname) ?? 'exec';
      const path = pathForTab(tab);
      if (window.location.pathname !== path) {
        window.history.replaceState(window.history.state, '', urlForTab(tab, window.location.search, window.location.hash));
      }
      setUi((state) => (state.tab === tab ? state : { ...state, tab }));
    };

    syncFromLocation();
    window.addEventListener('popstate', syncFromLocation);
    return () => window.removeEventListener('popstate', syncFromLocation);
  }, []);

  useEffect(() => {
    const path = pathForTab(ui.tab);
    if (window.location.pathname === path) return;
    window.history.pushState(window.history.state, '', urlForTab(ui.tab, window.location.search, window.location.hash));
  }, [ui.tab]);

  const seriesRef = useRef<Record<string, Series>>({});
  const quotesRef = useRef<QuoteSnapshot | null>(null);
  // Whether quotesRef holds a frame the stream delivered, as opposed to the
  // bootstrap placeholder (the head with no rows). The frame's own telemetry
  // used to mark that, and the stream no longer carries it; a real frame can
  // have no rows for a pair nobody quotes, so the rows cannot stand in for it.
  const quotesObservedRef = useRef(false);
  // the venue ids the buffers are keyed by — read inside the (stable) stream
  // callback so we never close over a stale registry.
  const idsRef = useRef<string[]>([]);
  const selRef = useRef({ tab: ui.tab, pair: ui.pair, size: ui.size });
  selRef.current = { tab: ui.tab, pair: ui.pair, size: ui.size };
  // the fill buffer, for a resync to reload back into (lib/tape resyncDays)
  const fillsRef = useRef(fills);
  fillsRef.current = fills;
  // what the buffers currently CONTAIN ("pair|size"). pushSnapshot re-keys
  // synchronously on mismatch, so a WS tick arriving between a pair switch and
  // the reseed effect can never append new-pair prices onto old-pair samples
  // (the mixed-buffer scale flicker).
  const seedKeyRef = useRef('');
  const seedFetchRef = useRef<{ key: string; revision: number | null; liveFrom: number | null } | null>(null);
  const recentQuotesRef = useRef<QuoteSnapshot[]>([]);
  // Where the history and the stream meet: the first block the quotes
  // subscription delivered (null until it has), and the last block of a
  // history asked for before that, until the two are compared (joinStream).
  const liveFromRef = useRef<number | null>(null);
  const historyToRef = useRef<number | null>(null);
  // The revision of the quotes this page holds: null until bootstrap or the
  // stream has delivered some, on mount and after a drop. Execution asks for
  // its history and statistics beside bootstrap and checks each answer
  // against that revision once there is one: taking the unknown revision for
  // 0 threw both answers away whenever the service was past 0, and asked
  // again only once the stream had said so.
  const knownRevision = () => (quotesRef.current ? (quotesRef.current.revision ?? 0) : null);
  // History waits for a registry too: merged before one, it keys no buffer,
  // and the registry's re-key asks for it again.
  const seedRevision = () => (idsRef.current.length ? knownRevision() : null);
  // `whenKnown(read)` resolves with what `read` returns once that is not
  // null, reading again whenever quotes or a registry arrive (`wake`).
  const revisionWaitersRef = useRef<(() => void)[]>([]);
  const wake = () => {
    for (const resume of revisionWaitersRef.current.splice(0)) resume();
  };
  const whenKnown = async (read: () => number | null): Promise<number> => {
    for (;;) {
      const revision = read();
      if (revision !== null) return revision;
      await new Promise<void>((resume) => {
        revisionWaitersRef.current.push(resume);
      });
    }
  };
  // Moves when the statistics must be asked for again: on a drop and on the
  // reconnect after it, and on quotes of a revision other than the last one
  // held (a replacement, also one made during a drop). Neither the first
  // connect nor learning the revision on load moves it, so the statistics
  // asked for beside bootstrap are kept.
  const [quoteEpoch, setQuoteEpoch] = useState(0);
  const lastRevisionRef = useRef<number | null>(null);
  const takeQuotes = (q: QuoteSnapshot) => {
    quotesRef.current = q;
    const revision = q.revision ?? 0;
    if (lastRevisionRef.current !== null && lastRevisionRef.current !== revision) {
      seedFetchRef.current = null;
      setQuoteEpoch((e) => e + 1);
    }
    lastRevisionRef.current = revision;
    wake();
  };
  const keyOf = () => `${selRef.current.pair}|${selRef.current.size}`;
  const pushSnapshot = (q: QuoteSnapshot) => {
    const previous = recentQuotesRef.current.at(-1);
    if (
      previous &&
      ((previous.revision ?? 0) !== (q.revision ?? 0) ||
        (previous.block === q.block && previous.blockHash && q.blockHash && previous.blockHash !== q.blockHash))
    ) {
      recentQuotesRef.current = [];
      seriesRef.current = {};
      seedFetchRef.current = null;
    }
    takeQuotes(q);
    if (selRef.current.tab !== 'exec') return;
    if (seedKeyRef.current !== keyOf()) reseed(); // sync re-key — mixed buffers impossible
    const recent = recentQuotesRef.current;
    const duplicate = recent.at(-1)?.block === q.block;
    if (duplicate) recent[recent.length - 1] = q;
    else recent.push(q);
    const cutoff = quoteFrameTime(q) - QUOTE_WINDOW_MS;
    while (recent.length && quoteFrameTime(recent[0]) <= cutoff) recent.shift();
    if (recent.length > QUOTE_SAMPLE_MAX) recent.shift();
    const { pair, size } = selRef.current;
    appendQuoteSnapshot(seriesRef.current, idsRef.current, q, pair, size, QUOTE_WINDOW_MS, QUOTE_SAMPLE_MAX);
    liveFromRef.current ??= q.block;
    joinStream();
  };

  // What the buffers were last keyed to, by a re-key or a history merge:
  // selection, registry and revision. Bootstrap and a new registry or
  // revision re-key them only when it differs, so a history merged before
  // they land is kept.
  const seededRef = useRef('');
  const seedTag = () => `${keyOf()}|${idsRef.current.join(',')}|${knownRevision()}`;
  // Mutate the buffers IN PLACE (keep the seriesRef object references
  // stable) so `d.series` — captured in the api memo — can never point at a stale
  // pre-reseed object. Clear every buffer and drop de-registered venues, for
  // the caller to refill, and record what they are now keyed to.
  const keyBuffers = () => {
    const S = seriesRef.current,
      ids = idsRef.current;
    for (const id of ids) {
      const s = (S[id] ??= { points: [] });
      s.points.length = 0;
    }
    for (const id of Object.keys(S)) if (!ids.includes(id)) delete S[id];
    seededRef.current = seedTag();
    return S;
  };
  // Re-key the canvas buffers to the selected pair/size. Seed only the one real
  // current frame while history loads — fabricating a flat minute would hide
  // both a young server and missing blocks.
  const reseed = () => {
    if (selRef.current.tab !== 'exec') return;
    const q = quotesRef.current;
    if (seedKeyRef.current !== keyOf()) recentQuotesRef.current = [];
    seedKeyRef.current = keyOf();
    const S = keyBuffers();
    if (q) {
      const { pair, size } = selRef.current;
      appendQuoteSnapshot(S, idsRef.current, q, pair, size, QUOTE_WINDOW_MS, QUOTE_SAMPLE_MAX);
    }
    void seedFromHistory(seedKeyRef.current);
  };

  // replace the flat pre-fill with the server's retained real quote ticks for
  // this (pair, size). Stale-guarded: a slow response for a pair the user has
  // already left is discarded (seedKey moved on). A request sent before the
  // revision was known stands for whichever it turns out to be, and its answer
  // is checked when it lands. One that lands before this page holds a
  // registry and quotes waits for both, as the statistics wait for the
  // revision; while it is out, a re-key asks for nothing.
  const seedFromHistory = async (key: string) => {
    if (selRef.current.tab !== 'exec') return;
    const revision = knownRevision();
    const pending = seedFetchRef.current;
    if (pending?.key === key && (pending.revision === revision || pending.revision === null)) return;
    const request = { key, revision, liveFrom: liveFromRef.current };
    seedFetchRef.current = request;
    try {
      const [pair, sizeS] = key.split('|');
      const hist = await fetchQuoteHistory(pair, Number(sizeS));
      const current = await whenKnown(seedRevision);
      if (
        seedFetchRef.current !== request ||
        selRef.current.tab !== 'exec' ||
        seedKeyRef.current !== key ||
        !hist.length ||
        (revision !== null && current !== revision)
      )
        return;
      // REST can observe a replacement before the stream. Only merge a
      // matching snapshot; its valid ancestors may carry earlier revisions.
      const latest = hist.reduce((max, q) => Math.max(max, q.revision ?? 0), 0);
      if (latest !== current) {
        // Sent before the revision was known, and answered from an older one.
        if (revision === null && latest < current) {
          seedFetchRef.current = null;
          void seedFromHistory(key);
        }
        return;
      }
      const S = keyBuffers();
      // Live frames can arrive while REST is in flight. Prefer those frames
      // at the same block and retain every newer one when rebuilding buffers.
      // Server invalidation already removed replaced descendants. Older
      // revisions may still contain valid ancestors within the chart window.
      // Frames streamed with the baseline off lack its venues' rows: the
      // history's go first, as a venue's last row is the one drawn.
      const merged = new Map(hist.map((q) => [q.block, q]));
      for (const q of recentQuotesRef.current) merged.set(q.block, { ...q, rows: [...(merged.get(q.block)?.rows ?? []), ...q.rows] });
      for (const q of [...merged.values()].sort((a, b) => a.block - b.block)) {
        appendQuoteSnapshot(S, idsRef.current, q, pair, Number(sizeS), QUOTE_WINDOW_MS, QUOTE_SAMPLE_MAX);
      }
      setFrame((f) => f + 1);
      seedFetchRef.current = null;
      // Only one asked for before this subscription's first frame can end short of it.
      if (request.liveFrom === null || request.liveFrom !== liveFromRef.current) historyToRef.current = hist[hist.length - 1].block;
      joinStream();
    } catch {
      /* the current real frame stays — the stream continues live */
    } finally {
      if (seedFetchRef.current === request) seedFetchRef.current = null;
    }
  };

  // The history doesn't wait for the stream, whose first frame needs an open
  // socket, so blocks quoted in between reach the page by neither. The
  // service has them: ask again. That answer reaches the stream's first frame
  // and isn't compared with it, so a block it lacks, which the service has no
  // frame for, stays a gap and is never asked for again.
  const joinStream = () => {
    const to = historyToRef.current,
      from = liveFromRef.current;
    if (to === null || from === null) return;
    historyToRef.current = null;
    if (to + 1 < from) void seedFromHistory(seedKeyRef.current);
  };

  // adopt a fresh registry: re-key the per-venue buffers and default a toggle for
  // every registry venue to on the first time we see it. Called on the initial
  // snapshot and on every `state` stream message, so venues that
  // appear/disappear at runtime are handled without hardcoding.
  const adoptVenues = (venues: VenueMeta[]) => {
    idsRef.current = venues.map((v) => v.id);
    wake();
    setUi((s) => {
      const next = { ...s.venueToggles };
      let changed = false;
      for (const v of venues) {
        // baselines (standard-DEX comparison band) default OFF unless the
        // registry says on, per the product decision; everything else defaults on.
        if (!(v.id in next)) {
          next[v.id] = chartVenues ? chartVenues.includes(v.id) : v.role !== 'baseline' || !!v.defaultOn;
          changed = true;
        }
      }
      return changed ? { ...s, venueToggles: next } : s;
    });
  };

  // Only an opt-in baseline moves the quotes topic: a default-on one's rows are on every topic.
  const baselineOn = (state?.venues ?? []).some((v) => v.role === 'baseline' && !v.defaultOn && ui.venueToggles[v.id]);

  // cold start + stream. The snapshot is (re)loaded on mount, on every tab
  // change and on every WS (re)connect, so an initial fetch that races a
  // backend restart is healed, and a reconnect re-syncs history/fills
  // (gap-fill replay). The Execution selection is not part of it: the
  // snapshot does not depend on pair, size or baseline, so changing one moves
  // only the quotes subscription below.
  useEffect(() => {
    const mounted = { v: true };
    const wasDropped = { v: false };
    // The WS streams volume DELTAS (today's bucket) every tick, and it usually
    // wins the race against the full REST snapshot. Merging a delta into the
    // initial empty array made the page render a one-day "history" ($X all-time,
    // "since today") until the snapshot landed. Gate deltas on the snapshot: the
    // snapshot carries today's bucket anyway, and the next tick re-syncs it.
    const snapshotLoaded = { v: false };
    const pendingFills: { current: Fill[] } = { current: [] };
    let snapshotRequest = 0;
    let resyncing = false;
    let snapshotRetry: ReturnType<typeof setTimeout> | undefined;
    const loadSnapshot = async () => {
      if (snapshotRetry) clearTimeout(snapshotRetry);
      snapshotRetry = undefined;
      const request = ++snapshotRequest;
      resyncing = true;
      let loaded = false;
      try {
        // markets snapshot + the newest persisted fills. A cold start or a
        // tab entry (a new tape) loads one page: SWAP_TAPE shows 50 rows,
        // and pages older or filtered rows from /api/fills itself. A resync
        // (a reconnect, a fill resync, a retry of either) reloads every fill
        // back into the buffer it replaces, up to RESYNC_MAX: a reload that
        // shares no row with it resets the tape's loaded pages (carryOlder).
        // Leaderboard/outlier stats come pre-aggregated from /api/leaderboard
        // over the FULL window instead (fetching 30d of raw fills silently
        // truncated at the 20k cap).
        const days = ui.tab === 'markouts' && snapshotLoaded.v ? resyncDays(fillsRef.current, Date.now()) : undefined;
        const [m, hist] = await Promise.all([
          fetchMarkets(ui.tab === 'volume'),
          ui.tab === 'markouts' ? fetchFills(days ?? 1, days === undefined ? TAPE_FETCH : RESYNC_MAX) : Promise.resolve(null),
        ]);
        if (!mounted.v || request !== snapshotRequest) return;
        stateBlockRef.current = Math.max(stateBlockRef.current, m.state.block);
        // A stream state newer than this snapshot wins field by field, and for
        // `tail` its ABSENCE wins too: the field is present only while the fill
        // tail is behind, so a spread alone would resurrect the snapshot's.
        setState((previous) =>
          previous && previous.block > m.state.block ? { ...m.state, ...previous, venues: m.state.venues, tail: previous.tail } : m.state,
        );
        if (!quotesRef.current) {
          setQuotes(m.quotes);
          takeQuotes(m.quotes);
        }
        if (ui.tab === 'volume') setVolume(m.volume);
        snapshotLoaded.v = true;
        adoptVenues(m.state.venues ?? []);
        // /api/fills is newest-first; store oldest-first so the cap in
        // upsertFill drops the genuine oldest, not the newest (audit B4).
        // Fills broadcast while the snapshot was in flight are NOT in the
        // response — re-apply them on top instead of discarding.
        const buffered = pendingFills.current;
        if (ui.tab === 'markouts')
          setFills((previous) => buffered.reduce((acc, f) => upsertFill(acc, f), hist === null ? previous : [...hist].reverse()));
        // Re-key the buffers to this registry and revision unless the stream
        // or a merged history has keyed them to both already.
        if (ui.tab === 'exec' && seededRef.current !== seedTag()) reseed();
        setFrame((f) => f + 1);
        loaded = true;
      } catch {
        // The socket can be live before persisted history is ready. Retry
        // independently of reconnects and keep buffering deltas until success.
        if (mounted.v && request === snapshotRequest) snapshotRetry = setTimeout(loadSnapshot, 1_000);
      } finally {
        if (loaded && request === snapshotRequest) {
          resyncing = false;
          pendingFills.current = [];
        }
      }
    };
    loadSnapshot();

    // The burn series loads on its own (a gas revision's resync reloads it
    // alone, not the bootstrap), then today's day streams in at most once a
    // second. As with volume, a day merged before the series would stand in
    // for its whole history.
    const gasLoaded = { current: false };
    let gasRequest = 0;
    let gasRetry: ReturnType<typeof setTimeout> | undefined;
    const loadGas = async () => {
      if (gasRetry) clearTimeout(gasRetry);
      gasRetry = undefined;
      const request = ++gasRequest;
      try {
        const series = await fetchGas();
        if (!mounted.v || request !== gasRequest) return;
        setGas(series);
        gasLoaded.current = true;
      } catch {
        // 503 while the service has not read it yet
        if (mounted.v && request === gasRequest) gasRetry = setTimeout(loadGas, 1_000);
      }
    };
    if (ui.tab === 'volume') loadGas();

    const topics: import('@shared').StreamTopic[] = [{ channel: 'state' }];
    if (ui.tab === 'markouts') topics.push({ channel: 'fill' });
    if (ui.tab === 'volume') topics.push({ channel: 'volume' }, { channel: 'gas' });
    const dispose = connectDashboardStream(
      topics,
      (msg) => {
        if (msg.ch === 'state') {
          if (msg.data.block < stateBlockRef.current) return;
          stateBlockRef.current = msg.data.block;
          setState((prev) => mergeState(prev, msg.data));
          if (msg.data.venues) adoptVenues(msg.data.venues);
        } else if (msg.ch === 'volume') {
          // closed days changed server-side (a history revision): reload them
          if ('resync' in msg) {
            loadSnapshot();
            return;
          }
          if (snapshotLoaded.v) setVolume((prev) => mergeDay(prev, msg.data));
        } else if (msg.ch === 'gas') {
          // closed days re-costed server-side (a gas revision): reload the series
          if ('resync' in msg) {
            loadGas();
            return;
          }
          if (gasLoaded.current) setGas((prev) => (prev ? mergeGasDay(prev, msg.data) : prev));
        } else if (msg.ch === 'fill') {
          // stored fills changed server-side (deletions included): reload the tape
          if ('resync' in msg) {
            loadSnapshot();
            return;
          }
          if (resyncing) pendingFills.current = upsertFill(pendingFills.current, msg.data);
          setFills((prev) => upsertFill(prev, msg.data));
        }
      },
      (s) => {
        setConn(s);
        // mount already fetched the snapshot; re-fetch only after a DROP (missed
        // WS deltas), not on the initial open racing that first fetch.
        if (s === 'reconnecting') {
          wasDropped.v = true;
          quotesRef.current = null;
          quotesObservedRef.current = false;
          lateRef.current = null;
          setLate([]);
          // A new connection must request fresh history, even when the previous
          // request is pending, and re-key the buffers even to the registry and
          // revision they hold. Pre-drop frames may belong to a replaced branch.
          seedFetchRef.current = null;
          seededRef.current = '';
          recentQuotesRef.current = [];
          liveFromRef.current = null;
          setQuoteEpoch((e) => e + 1);
        }
        if (s === 'live' && wasDropped.v) {
          wasDropped.v = false;
          setQuoteEpoch((e) => e + 1);
          loadSnapshot();
          if (ui.tab === 'volume') loadGas();
        }
      },
    );

    return () => {
      mounted.v = false;
      seedFetchRef.current = null;
      if (snapshotRetry) clearTimeout(snapshotRetry);
      if (gasRetry) clearTimeout(gasRetry);
      dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui.tab]);

  // Execution's quotes topic, a listener of its own on the same stream. The
  // listener above owns the connection status (it sees the same drops, and
  // resyncs), so this one ignores it.
  useEffect(() => {
    if (ui.tab !== 'exec') return;
    liveFromRef.current = null;
    return connectDashboardStream(
      [{ channel: 'quotes', market: ui.pair, sizeUsd: ui.size, baseline: baselineOn }],
      (msg) => {
        if (msg.ch !== 'quotes') return;
        // Bootstrap carries the head with empty rows, not an observed quote.
        // The latest completed frame can legitimately be one block behind it.
        const current = quotesRef.current;
        if (current && (msg.data.revision ?? 0) < (current.revision ?? 0)) return;
        if (current && quotesObservedRef.current && msg.data.block < current.block && (msg.data.revision ?? 0) === (current.revision ?? 0))
          return;
        quotesObservedRef.current = true;
        const tracked = trackLate(lateRef.current, msg.data, ui.pair, ui.size);
        lateRef.current = tracked.state;
        setLate(tracked.late);
        setQuotes(msg.data);
        pushSnapshot(msg.data);
        setFrame((f) => f + 1);
      },
      () => {},
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui.tab, ui.pair, ui.size, baselineOn]);

  // Five-minute statistics belong to the collector, so page visits never
  // reset the window. Poll only the visible selection; a slow response cannot
  // replace a newer selection, reconnect, or proposal revision. An answer
  // that lands before this page knows its revision waits for it: on load it
  // races bootstrap, which is no bigger. Learning the revision asks for no
  // statistics, so one asked for before it and answered from an older
  // revision is asked for again at once, as the history is.
  useEffect(() => {
    setQuoteStats(null);
    if (ui.tab !== 'exec' || chartOnly) return;
    let active = true;
    let loading = false;
    const load = async () => {
      if (document.hidden || loading) return;
      loading = true;
      try {
        const sent = knownRevision();
        let stats = await fetchQuoteStats(ui.pair, ui.size);
        let revision = await whenKnown(knownRevision);
        if (active && sent === null && stats.revision < revision) {
          stats = await fetchQuoteStats(ui.pair, ui.size);
          revision = await whenKnown(knownRevision);
        }
        if (active) setQuoteStats(stats.market === ui.pair && stats.sizeUsd === ui.size && stats.revision === revision ? stats : null);
      } catch {
        if (active) setQuoteStats(null);
      } finally {
        loading = false;
      }
    };
    void load();
    const id = setInterval(() => {
      void load();
    }, QUOTE_STATS_REFRESH_MS);
    document.addEventListener('visibilitychange', load);
    return () => {
      active = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', load);
    };
  }, [ui.tab, ui.pair, ui.size, quoteEpoch]);

  // server-side leaderboard aggregates: fetch on tab entry + window change, then
  // poll every 30s while the tab is open (fills stream live, aggregates don't).
  const mkLbs = LB_WIN_DAYS[ui.lbWin] ?? 1;
  useEffect(() => {
    if (ui.tab !== 'leaderboard') return;
    let on = true;
    const load = () => {
      if (document.hidden) return;
      fetchLeaderboard(mkLbs)
        .then((d) => {
          if (on) setLb(d);
        })
        .catch(() => {
          /* retried on the next poll */
        });
    };
    load();
    document.addEventListener('visibilitychange', load);
    const id = setInterval(load, 30_000);
    return () => {
      on = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', load);
    };
  }, [ui.tab, mkLbs]);
  // markout curves: same window, slower poll — the aggregate moves with whole
  // fills aging past +15s, and the server caches it per window anyway.
  useEffect(() => {
    if (ui.tab !== 'leaderboard') return;
    let on = true;
    const load = () => {
      if (document.hidden) return;
      fetchMarkoutCurves(mkLbs)
        .then((d) => {
          if (on) setCurves(d);
        })
        .catch(() => {
          /* retried on the next poll */
        });
    };
    load();
    document.addEventListener('visibilitychange', load);
    const id = setInterval(load, 60_000);
    return () => {
      on = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', load);
    };
  }, [ui.tab, mkLbs]);
  // the Markouts tab's own aggregate: its window is not the Leaderboard's.
  const mkDays = LB_WIN_DAYS[ui.mkWin] ?? 1;
  useEffect(() => {
    if (ui.tab !== 'markouts') return;
    let on = true;
    const load = () => {
      if (document.hidden) return;
      fetchLeaderboard(mkDays)
        .then((d) => {
          if (on) setMkLb(d);
        })
        .catch(() => {
          /* retried on the next poll */
        });
    };
    load();
    document.addEventListener('visibilitychange', load);
    const id = setInterval(load, 30_000);
    return () => {
      on = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', load);
    };
  }, [ui.tab, mkDays]);
  // Chart buffers and their REST history are needed only on Execution. Entry
  // also re-keys them after pair/registry changes made on another page, and
  // a baseline toggle reloads the history its venues' lines are drawn from.
  useEffect(() => {
    if (ui.tab !== 'exec') return;
    reseed();
    setFrame((f) => f + 1);
    /* eslint-disable-next-line */
  }, [ui.tab, ui.pair, ui.size, baselineOn]);
  // A new registry or quote revision re-keys them too, unless bootstrap, the
  // stream or a merged history has keyed them to it already: a second re-key
  // would throw away a history merged in between and ask for it again.
  const quoteRevision = quotes?.revision ?? 0;
  useEffect(() => {
    if (ui.tab !== 'exec' || seededRef.current === seedTag()) return;
    reseed();
    setFrame((f) => f + 1);
    /* eslint-disable-next-line */
  }, [quoteRevision, venueIds(state).join(',')]);

  const venues = state?.venues ?? [];
  const { displayVenues, baselines, references, reference, venuesById } = useMemo(() => {
    const byId: Record<string, VenueMeta> = {};
    for (const v of venues) byId[v.id] = v;
    const refs = venues.filter((v) => v.role === 'reference');
    return {
      displayVenues: venues.filter((v) => v.role === 'venue'),
      baselines: venues.filter((v) => v.role === 'baseline'),
      references: refs,
      reference: refs[0],
      venuesById: byId,
    };
  }, [venues]);
  // the CEX benchmark for a market, routed by base asset (Bybit for MON, Binance
  // for BTC/ETH). A stable cross has none: no CEX walk, its mid is a leg ratio.
  const referenceFor = useMemo(
    () =>
      (market: string): VenueMeta | undefined => {
        const pair = pairOf(market);
        if (!pair) return reference;
        const id = refCexOf(pair);
        return id ? venuesById[id] : undefined;
      },
    [venuesById, reference],
  );

  const api = useMemo<Dashboard>(
    () => ({
      ...ui,
      conn,
      state,
      quotes,
      quotesObserved: quotesObservedRef.current, // moves only with `quotes` or `conn`
      late,
      volume,
      fills,
      lb,
      mkLb,
      curves,
      gas,
      frame,
      venues,
      displayVenues,
      baselines,
      reference,
      references,
      referenceFor,
      venuesById,
      series: seriesRef.current,
      quoteStats,
      set: (k, v) => setUi((s) => ({ ...s, [k]: v })),
      toggleVenue: (id) => setUi((s) => ({ ...s, venueToggles: { ...s.venueToggles, [id]: !s.venueToggles[id] } })),
      toggleTheme: () => {
        const theme: Theme = ui.theme === 'dark' ? 'light' : 'dark';
        // Side effects in the handler — NOT the state updater, which React may
        // defer or double-invoke. Set the html attr so the DOM re-skins instantly
        // via CSS vars, and persist the choice.
        try {
          localStorage.setItem('pamm-theme', theme);
        } catch {
          /* private mode */
        }
        document.documentElement.dataset.theme = theme;
        setUi((s) => ({ ...s, theme }));
        // canvas colors come from JS getters (not var()), so force a repaint.
        setFrame((f) => f + 1);
      },
      resetLb: () =>
        setUi((s) => ({
          ...s,
          lbWin: '24H',
          lbGroup: 'PROTOCOL',
          lbHz: 'T+0S',
          lbWinners: true,
          lbTop: 25,
          cvFlow: 'ALL',
          cvRoute: 'ALL',
          cvEntry: 'ALL',
        })),
    }),
    [
      ui,
      conn,
      state,
      quotes,
      late,
      quoteStats,
      volume,
      fills,
      lb,
      mkLb,
      curves,
      gas,
      frame,
      venues,
      displayVenues,
      baselines,
      reference,
      references,
      referenceFor,
      venuesById,
    ],
  );

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

function mergeDay(days: DailyVolume[], d: DailyVolume): DailyVolume[] {
  // the WS carries the day blocks add to, the newest but for blocks stamped
  // just before midnight — when a delta for a NEW day arrives (first tick
  // after UTC midnight), close every older partial flag,
  // or an overnight session renders yesterday dimmed as "(today, partial)".
  const closeOld = (x: DailyVolume) => (x.partial && x.utcDay < d.utcDay ? { ...x, partial: false } : x);
  const i = days.findIndex((x) => x.utcDay === d.utcDay);
  if (i === -1) return [...days.map(closeOld), d];
  const next = days.map(closeOld);
  next[i] = d;
  return next;
}

/** Folds a streamed gas day into the series as the service keeps it
 *  (`GasResponse::recompute_meta`): a newer day closes older partial flags,
 *  the day is upserted in date order, and the marks are derived from the days
 *  again. Exact gas begins the day after the last day with any estimate, and
 *  a venue stays in `approx` only while its latest day lists it there. A
 *  series without per-day marks (an API before them) keeps its list. */
export function mergeGasDay(prev: GasResponse, d: GasDay): GasResponse {
  const days = prev.days.map((x) => (x.partial && x.utcDay < d.utcDay ? { ...x, partial: false } : x));
  const i = days.findIndex((x) => x.utcDay >= d.utcDay);
  if (i === -1) days.push(d);
  else days.splice(i, days[i].utcDay === d.utcDay ? 1 : 0, d);
  let last = -1;
  days.forEach((x, k) => {
    if (x.approx?.length) last = k;
  });
  const exactFromUtc = last === -1 ? undefined : days[last + 1]?.utcDay;
  let approx = prev.approx;
  if (days.some((x) => x.approx !== undefined)) {
    const latest = new Map<string, GasDay>();
    for (const x of days) for (const venue of Object.keys(x.byVenue)) latest.set(venue, x);
    approx = [...latest]
      .filter(([venue, x]) => x.approx?.includes(venue))
      .map(([venue]) => venue)
      .sort();
  }
  return exactFromUtc === undefined ? { days, approx } : { days, approx, exactFromUtc };
}

// ids ⊇ the array's ids (stale extras only cost a fallback scan), so a miss proves the fill is new
const fillIds = new WeakMap<Fill[], Set<string>>();
export function upsertFill(fills: Fill[], f: Fill): Fill[] {
  let ids = fillIds.get(fills) ?? new Set(fills.map((x) => x.id));
  const i = ids.has(f.id) ? fills.findIndex((x) => x.id === f.id) : -1;
  // the in-memory buffer only feeds the tape/outlier-merge — a recent window,
  // not the aggregation base (that's server-side now), so keep it bounded.
  const next = fills.slice(i === -1 && fills.length >= FILL_BUFFER_CAP ? 1 : 0);
  if (i !== -1) next[i] = f;
  else next.push(f);
  if (ids.size > 16000) ids = new Set(next.map((x) => x.id));
  fillIds.set(next, ids.add(f.id));
  return next;
}
