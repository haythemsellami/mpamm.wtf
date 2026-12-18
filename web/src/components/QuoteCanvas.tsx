import { recordCanvasDraw } from '../lib/frame-timing';
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { QUOTE_CHART_WINDOW_MS, type Fill, type QuoteRow, type VenueMeta } from '@shared';
import { useDashboard } from '../store';
import { hexA, venueColor, CH, type Theme } from '../theme';
import { bestBidAsk, bpsAt, continuousQuoteRuns, type BestPoint, heldAt, holdEnd, upperBound, offScaleLimitBps, quoteDistanceBps, quoteFrameTime, windowOf, type QuotePoint, type QuoteSeries } from '../lib/quote-series';
import { QuoteClock, SpanTracker, dashCell, dashesOf, type Span } from '../lib/quote-viewport';
import { panTime, panValue, scaleValue, timeWindow, wheelFactor, zoomTime, type QuoteView } from '../lib/quote-view';
import { STALE_AFTER_MS } from '../lib/freshness';
import { setChartPrefs, setHoverTs, snapTs, useChartPrefs, useHoverTs } from '../lib/chart-prefs';
import { VOLUME_STEPS, bucketVolume, chartFills, setFillWindow, useChartFills } from '../lib/chart-fills';
import { FillCells } from './FillCells';
import { fmtUsd } from '../lib/format';
import { clamp01 } from '../lib/math';
import { chartViewUrl } from '../lib/chart-view-route';

const QUOTE_WINDOW_MS = QUOTE_CHART_WINDOW_MS;
/** the view a chart opens on and resets to: the whole window, NOW on the right edge, prices fitted */
const DEFAULT_VIEW: QuoteView = { win: QUOTE_WINDOW_MS, offset: 0, y: null };
/** repaint caps on a 60 Hz display: 30 fps while the reader hovers, drags or zooms (and a second after), 20 fps idle. The
 *  whole window's trace moves about 15 px/s, so idle is about a pixel per paint; a narrow chart, where a shift stays under
 *  MIN_SHIFT_PX longer, paints less often still, and a zoomed one, which moves faster, at the cap. */
const FRAME_MS = 33, IDLE_MS = 50;
const MIN_SHIFT_PX = 0.5;
const VOL_H = 64, VOL_GAP = 8; // the volume band under the price plot, and the gap above it
const DASHED = [3, 3], NO_DASH: number[] = [], DASHES: number[] = [], BEST_SIDES = ['ask', 'bid'] as const;
/** backing-store pixel budget: fill cost scales with it, so a very large hi-DPI canvas trades DPR for frame time. */
const MAX_BACKING_PX = 4e6;
type Zone = 'plot' | 'yaxis' | 'xaxis';

interface BestMemo { key: string; pts: BestPoint[] }
/** `live`: ends at the venue's newest sample (its level holds). A best-line piece stops at `end` and starts from `prev`, so the riser takes the new venue's colour. */
interface Run { points: QuotePoint[]; live: boolean; end?: number; prev?: QuotePoint } // prev starts the riser in the solid (ask) path only
interface BestRun extends Run { venueId: string | null }
interface VenueRuns { venue: VenueMeta; ask: Run[]; bid: Run[]; both: Run[] }
interface EdgeLabel { venue: VenueMeta; side: 'bid' | 'ask'; above: boolean; bps: number }
/** Everything that changes only with the data, built once per data frame. A
 *  repaint between frames only moves x. */
interface Scene {
  key: string;
  strokes: VenueRuns[];
  /** ribbon draw order: widest spread first; pinned venues have no ribbon */
  fills: VenueRuns[];
  limit: number | null;
  range: Span;
  labels: EdgeLabel[];
  /** the reference venue's mid line */
  mid: Run[];
  bestPts: BestPoint[]; midPts: readonly QuotePoint[];
  best: { bid: BestRun[]; ask: BestRun[] };
}

function bestRuns(points: readonly BestPoint[], side: 'bid' | 'ask', fromTs: number): BestRun[] {
  const venueOf = (p: BestPoint) => (side === 'bid' ? p.bidV : p.askV), newest = points.at(-1), out: BestRun[] = [];
  for (const run of continuousQuoteRuns(points, side, fromTs) as BestPoint[][]) {
    let from = 0;
    for (let i = 1; i <= run.length; i++) {
      if (i < run.length && venueOf(run[i]) === venueOf(run[from])) continue;
      out.push({ points: run.slice(from, i), live: i === run.length && run[i - 1] === newest, end: i < run.length ? run[i].ts : undefined, prev: from ? run[from - 1] : undefined, venueId: venueOf(run[from]) });
      from = i;
    }
  }
  return out;
}

function buildScene(
  active: readonly VenueMeta[],
  series: Record<string, QuoteSeries>,
  rows: readonly QuoteRow[],
  pair: string,
  size: number,
  startTs: number,
  endTs: number,
  nbbo: boolean,
  memo: BestMemo,
  hasRef: boolean,
): Scene | null {
  const runsOf = (points: readonly QuotePoint[], side: 'bid' | 'ask' | 'mid' | 'both', last: QuotePoint | undefined): Run[] =>
    continuousQuoteRuns(points, side, startTs).map((run) => ({ points: run, live: run.at(-1) === last }));
  // The window keeps moving until the next build (a data frame, or STALE_AFTER_MS into a stall), so a view panned back draws
  // that far past its right edge: its lines reach the edge until then. Only what is on screen counts toward the range.
  const toTs = endTs + STALE_AFTER_MS;
  // the reference venue is drawn as its mid line, not as a bid/ask pair
  const refV = active.find((v) => v.role === 'reference');
  const drawn = active.flatMap((venue) => {
    const s = series[venue.id];
    if (!s || venue === refV) return [];
    const last = s.points.at(-1), points = windowOf(s.points, startTs, toTs);
    return [{ venue, points, last, ask: runsOf(points, 'ask', last), bid: runsOf(points, 'bid', last) }];
  });
  // off-scale sides (lib/quote-series: OFF_SCALE_FACTOR) stay out of the
  // domain; they are drawn pinned to the edge and labelled. The CEX reference
  // counts toward the median (tight sides pull the limit down) but not toward
  // the venue minimum, so it stays in the input even though it is not drawn here.
  const refLine = refV && series[refV.id] ? [{ points: windowOf(series[refV.id].points, startTs, toTs), reference: true }] : [];
  const limit = offScaleLimitBps([...drawn, ...refLine], startTs);
  const offScale = (px: number, mid: number | null) => limit !== null && (quoteDistanceBps(px, mid) ?? 0) > limit;
  // The range comes from the drawn runs, so a pre-window level is counted only
  // when it is the anchor its run is actually drawn from.
  const pinned = new Set<string>();
  let mn = Infinity, mx = -Infinity;
  for (const v of drawn) {
    for (const side of ['ask', 'bid'] as const) {
      for (const run of v[side]) {
        for (const p of run.points) {
          if (p.ts > endTs) break; // a panned-back view ignores what happened after its right edge
          const px = p[side]!;
          if (offScale(px, p.mid)) { pinned.add(v.venue.id); continue; }
          if (px < mn) mn = px;
          if (px > mx) mx = px;
        }
      }
    }
  }
  // a stable cross has no CEX row: any drawn venue's series carries the same pair-terms mid
  // (a reference the user toggled off hides its mid line; only a pair with no reference at all falls back)
  const midSrc = refV && series[refV.id]?.points.some((p) => p.mid !== null) ? series[refV.id]
    : refV || !hasRef ? series[drawn[0]?.venue.id ?? ''] : undefined;
  const mid = midSrc ? runsOf(windowOf(midSrc.points, startTs, toTs), 'mid', midSrc.points.at(-1)) : [];
  for (const run of mid) for (const p of run.points) {
    if (p.ts > endTs) break;
    if (p.mid! < mn) mn = p.mid!;
    if (p.mid! > mx) mx = p.mid!;
  }
  // the best walk only reruns when a drawn series or the off-scale limit changed
  if (nbbo) {
    const bkey = `${limit}|${drawn.map((v) => `${v.venue.id}:${v.points.length}:${v.points[0]?.ts}:${v.points.at(-1)?.ts}:${v.last?.bid}/${v.last?.ask}`)}`;
    if (memo.key !== bkey) { memo.pts = bestBidAsk(drawn.map((v) => ({ id: v.venue.id, points: v.points })), offScale); memo.key = bkey; }
  }
  const best = nbbo ? memo.pts : [];
  if (!isFinite(mn)) return null;
  // one retained price (every in-scale side on the mid, the rest pinned)
  // still needs a span — returning here would blank the pinned lines too
  if (mn === mx) { const half = Math.abs(mn) * 1e-4 || 1e-9; mn -= half; mx += half; }
  const pad = (mx - mn) * 0.12;

  const spreadOf = (v: VenueMeta) => {
    const r = rows.find((x) => x.venueId === v.id && x.market === pair && x.sizeUsd === size);
    return r ? Math.abs(r.spreadBps) : Infinity; // no live quote → treat as widest (underneath)
  };
  const strokes = drawn.map(({ venue, points, last, ask, bid }) => ({
    venue, ask, bid,
    // a pinned venue's ribbon would be clamped into a band covering half the plot
    both: pinned.has(venue.id) ? [] : runsOf(points, 'both', last),
  }));
  const fills = strokes.filter((v) => v.both.length)
    .map((v) => ({ v, spread: spreadOf(v.venue) }))
    .sort((a, b) => b.spread - a.spread)
    .map(({ v }) => v);

  // one label per side whose CURRENT quote is off the plot
  const labels: EdgeLabel[] = [];
  for (const { venue, last } of drawn) {
    if (!last || last.ts < startTs || last.ts > endTs || last.mid === null) continue; // a panned-back window has no current quote
    for (const side of ['ask', 'bid'] as const) {
      const px = last[side];
      if (px === null || !offScale(px, last.mid)) continue;
      labels.push({ venue, side, above: px > last.mid, bps: (px / last.mid - 1) * 1e4 });
    }
  }
  return {
    key: `${pair}|${size}`, strokes, fills, limit, range: { mn: mn - pad, mx: mx + pad }, labels, mid, bestPts: best, midPts: midSrc ? midSrc.points : [],
    best: { bid: bestRuns(best, 'bid', startTs), ask: bestRuns(best, 'ask', startTs) },
  };
}

const agoLabel = (ago: number, win: number): string =>
  (ago >= 0 ? '-' : '+') + (win < 20_000 ? Math.abs(ago).toFixed(1) : Math.round(Math.abs(ago))) + 's';

/** The last paint's geometry: the pointer handlers map screen to time and price through it. */
interface Geo {
  w: number; h: number; padL: number; padR: number; padT: number; padB: number; bot: number; plotW: number; plotH: number;
  y: Span; liveEnd: number; startTs: number; win: number; endTs: number; limit: number | null; oldest: number;
}
const xOf = (g: Geo, ts: number) => g.padL + (ts - g.startTs) / g.win * g.plotW;
const yOf = (g: Geo, p: number) => g.padT + (1 - clamp01((p - g.y.mn) / (g.y.mx - g.y.mn))) * (g.bot - g.padT);
// an off-scale side is pinned to the edge on ITS side of ITS frame's mid, never projected (detection is per-frame bps, the domain window-wide price)
function sideY(g: Geo, point: QuotePoint, side: 'bid' | 'ask' | 'mid'): number {
  const px = point[side]!;
  return g.limit !== null && (quoteDistanceBps(px, point.mid) ?? 0) > g.limit ? (px > point.mid! ? g.padT : g.bot) : yOf(g, px);
}
/** where the run's last level stops (`holdEnd` for a live run, which ends at NOW when the view has room past it) */
function runEnd(g: Geo, run: Run): number {
  const last = run.points[run.points.length - 1].ts;
  return run.end ?? (run.live ? holdEnd(last, Math.min(g.endTs, g.liveEnd)) : last);
}
/** A dashed run: dashes sit on the absolute-time grid, so they stay on the same times as the chart scrolls, zooms or
 *  rescales (setLineDash restarts at the path's left end); a step inside a dash stays at its sample's x. */
function dashRun(ctx: CanvasRenderingContext2D, g: Geo, run: Run, end: number): void {
  const p = run.points, d = dashesOf(Math.max(p[0].ts, g.startTs), Math.min(end, g.endTs), dashCell(g.plotW / g.win), DASHES, p[0].ts >= g.startTs);
  ctx.beginPath();
  for (let k = 0, i = 0; k < d.length; k += 2) {
    while (i + 1 < p.length && p[i + 1].ts <= d[k]) i++;
    let y = sideY(g, p[i], 'bid');
    ctx.moveTo(xOf(g, d[k]), y);
    while (i + 1 < p.length && p[i + 1].ts < d[k + 1]) {
      const ny = sideY(g, p[++i], 'bid');
      if (ny === y) continue; // an unchanged level is already on the path
      const x = xOf(g, p[i].ts);
      ctx.lineTo(x, y); ctx.lineTo(x, y = ny);
    }
    ctx.lineTo(xOf(g, d[k + 1]), y);
  }
  ctx.stroke();
}
/** a best-line piece's colour: its venue, or the theme ink when the venue is unknown */
const inkOf = (id: string | null, venuesById: Record<string, VenueMeta>, theme: Theme, fg: string): string => {
  const v = id ? venuesById[id] : undefined; return v ? venueColor(v, theme) : fg;
};
function strokeRun(ctx: CanvasRenderingContext2D, g: Geo, run: Run, side: 'bid' | 'ask' | 'mid'): void {
  const p = run.points, end = runEnd(g, run);
  if (side === 'bid' && (p.length > 1 || end > p[0].ts)) { dashRun(ctx, g, run, end); return; }
  ctx.beginPath();
  if (p.length > 1 || end > p[0].ts) {
    const x0 = xOf(g, p[0].ts);
    let ly = sideY(g, p[0], side);
    ctx.moveTo(x0, run.prev ? sideY(g, run.prev, side) : ly); ctx.lineTo(x0, ly);
    for (let i = 1; i < p.length; i++) {
      const y = sideY(g, p[i], side);
      if (y === ly) continue; // an unchanged level is already on the path
      const x = xOf(g, p[i].ts);
      ctx.lineTo(x, ly); ctx.lineTo(x, y); // hold, then step
      ly = y;
    }
    ctx.lineTo(xOf(g, end), ly);
  } else {
    ctx.arc(xOf(g, p[0].ts), sideY(g, p[0], side), 1.35, 0, Math.PI * 2);
  }
  ctx.stroke();
}
interface Tag { y: number; text: string; bg: string }
const TAGS: Tag[] = []; // reused every paint: the axis chip list is at most three entries
const TAG_MID: Tag = { y: 0, text: '', bg: '' }, TAG_BID: Tag = { y: 0, text: '', bg: '' }, TAG_ASK: Tag = { y: 0, text: '', bg: '' };
/** Axis chips sit at their price, nudged down so close levels do not cover each other; with `from` (the hovered sample) a dashed line runs from it to the axis. */
function drawTags(ctx: CanvasRenderingContext2D, g: Geo, tags: Tag[], ink: string, from: number | null): void {
  tags.sort((a, b) => a.y - b.y);
  const d = from === null ? DASHES : dashesOf(from, g.endTs, dashCell(g.plotW / g.win), DASHES); // one grid for every tag
  for (let i = 0, floor = -Infinity; i < tags.length; i++) {
    const t = tags[i], y = Math.min(Math.max(t.y, floor), g.bot - 14 * (tags.length - 1 - i));
    floor = y + 14;
    if (from !== null) {
      ctx.strokeStyle = t.bg; ctx.beginPath();
      for (let k = 0; k < d.length; k += 2) { ctx.moveTo(xOf(g, d[k]), t.y); ctx.lineTo(xOf(g, d[k + 1]), t.y); }
      ctx.stroke();
    }
    ctx.fillStyle = t.bg; ctx.fillRect(g.w - g.padR + 1, y - 7, g.padR - 2, 14);
    ctx.fillStyle = ink; ctx.textAlign = 'left'; ctx.fillText(t.text, g.w - g.padR + 4, y + 3);
  }
}
const bpLabel = (px: number, mid: number): string => { const o = (px / mid - 1) * 1e4; return (o > 0 ? '+' : '') + o.toFixed(1) + 'bp'; };
function line(ctx: CanvasRenderingContext2D, g: Geo, runs: readonly Run[], side: 'bid' | 'ask' | 'mid', color: string, width: number): void {
  ctx.strokeStyle = color; ctx.lineWidth = width;
  for (const run of runs) strokeRun(ctx, g, run, side);
}

/**
 * Streaming bid/ask QUOTE chart — a STEP (staircase) chart, because quotes are
 * discrete events: each sample holds flat until the next one replaces it. Per
 * venue: solid ask + dashed bid step lines and a translucent stepped ribbon
 * between them; the widest-spread venues' fills paint first (underneath) so
 * tighter venues stay legible, then all strokes on top. Port of the design's
 * draw() (data-quote).
 *
 * Motion (pamm.wtf technique, step geometry kept): the time window is anchored
 * to wall time through a `QuoteClock` offset, so the traces glide left between
 * data frames instead of stepping once per frame; the value axis eases inward
 * and grows outward at once (`SpanTracker`). Runs, range, pinning and draw order
 * are rebuilt per data frame (`buildScene`); the animation loop only re-projects
 * x, at most every FRAME_MS. It pauses while the canvas is off-screen and is
 * off under `prefers-reduced-motion`, where the chart repaints on data frames.
 * Canvas size and devicePixelRatio are re-read each paint, so resize and
 * monitor moves need no listeners.
 *
 * Drag, wheel, pinch and the toolbar change the VIEW (`quote-view`): the time
 * span, how far its right edge sits from NOW, and an explicit price range. It
 * never holds a time, so quotes keep streaming at any zoom or pan. Reset view or
 * a double-click restores the default; a double-click on the price axis only
 * fits prices again.
 *
 * `fill`: the pop-out window (`chart-view-route`), where the chart takes the whole viewport; there and in full screen a
 * title and a colour-key legend overlay the plot.
 *
 * The canvas ref self-heals via the `data-quote` marker if it's missing or detached.
 */
export function QuoteCanvas({ fill = false }: { fill?: boolean } = {}) {
  const d = useDashboard();
  const prefs = useChartPrefs();
  useChartFills(prefs.markers || prefs.volume);
  const fills = useRef({ marks: [] as { f: Fill; pt?: QuotePoint; side: 'ask' | 'bid'; v: VenueMeta }[], volume: [] as ReturnType<typeof bucketVolume>, peak: 0, maxUsd: 1 });
  const ref = useRef<HTMLCanvasElement | null>(null);
  const paintRef = useRef<(fresh: boolean) => void>(() => {});
  const clock = useMemo(() => new QuoteClock(), []);
  const sceneRef = useRef<Scene | null>(null);
  const buildRef = useRef<() => void>(() => {}), fillsRef = useRef<() => void>(() => {});
  const spans = useMemo(() => new SpanTracker(), []);
  const bestMemo = useRef<BestMemo>({ key: '', pts: [] });
  // `dirty`: a paint is owed for new data; `pending`: a rebuild is owed (view change); `owed`: a repaint is owed;
  // `plotW`: the last paint's plot width; `builtAt`: wall time of the last scene build; `raf`: the static-mode frame;
  // `last`: time of the last paint; `wake` / `active`: the reader interacted (lifts the cap to FRAME_MS for a second)
  const motion = useRef({ animating: false, visible: true, dirty: false, owed: false, pending: false, plotW: 0, builtAt: 0, raf: 0, last: -Infinity, wake: false, active: -Infinity });
  const view = useRef<QuoteView>(DEFAULT_VIEW);
  const [changed, setChanged] = useState(false); // the view is not DEFAULT_VIEW: Reset view shows
  const wrap = useRef<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const [full, setFull] = useState(false);
  const cross = useRef<{ y: number; ts: number } | null>(null); // the pointer's row, and the time under it
  const geo = useRef<Geo>({ w: 0, h: 0, padL: 10, padR: 58, padT: 12, padB: 22, bot: 0, plotW: 1, plotH: 1, y: { mn: 0, mx: 1 }, liveEnd: 0, startTs: 0, win: 1, endTs: 0, limit: null, oldest: 0 });
  const timeView = (now: number) => {
    const liveEnd = clock.endAt(now);
    return { liveEnd, ...timeWindow(view.current, { liveEnd, maxWin: QUOTE_WINDOW_MS, oldest: geo.current.oldest }) };
  };

  const draw = () => {
    const now = Date.now();
    // self-heal a missing/detached ref (racy mount, or a stale node after a
    // tab-away-and-back) by re-acquiring the marked canvas.
    let cv = ref.current;
    if (!cv || !cv.isConnected) cv = ref.current = document.querySelector('canvas[data-quote]');
    if (!cv) return;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return; // laid out yet? the mount backup retries
    const dpr = Math.min(window.devicePixelRatio || 1, Math.max(1, Math.sqrt(MAX_BACKING_PX / (w * h))));
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const scene = sceneRef.current;
    if (!scene) return;

    const padL = 10, padT = 30, padB = 22; // the top strip holds the controls
    const volH = prefs.volume ? VOL_H : 0, bot = h - padB - (volH ? volH + VOL_GAP : 0); // bottom of the price plot
    const ch = CH[d.theme]; // theme-aware canvas chrome colors (can't use var())
    const refV = d.referenceFor(d.pair), refColor = refV ? venueColor(refV, d.theme) : ch.label;

    // Keep the window attached to wall time (on the frame timeline, see QuoteClock).
    // If the stream stalls, the last observed quote visibly ages leftward instead
    // of remaining pinned at NOW.
    const { end: endTs, win: WIN, liveEnd } = timeView(now);
    const startTs = endTs - WIN;

    // value axis: the reader's range, else it eases toward this window's range; growth snaps, shrink eases.
    // A market's first span and any span in its SPAN_SETTLE_MS window snap; after that shrink eases (long gaps snap via easeSpan).
    const { mn, mx } = view.current.y ?? spans.step(scene.key, scene.range, now);

    ctx.font = '9px "JetBrains Mono", monospace';
    // Tick precision comes from the STEP BETWEEN GRIDLINES, never the absolute
    // price: what an axis has to resolve is the span it draws. The old fixed
    // toFixed(5) printed every MON/ETH gridline (~1.1e-5) as the same
    // "0.00001", leaving the axis with no information at all.
    const GRID = 4;
    const tickDp = Math.min(10, Math.max(0, -Math.floor(Math.log10((mx - mn) / GRID))));
    const labels: string[] = [];
    let tw = 0;
    for (let i = 0; i <= GRID; i++) {
      labels.push((mn + (mx - mn) * i / GRID).toFixed(tickDp));
      tw = Math.max(tw, ctx.measureText(labels[i]).width);
    }
    // MEASURE the gutter rather than guessing it. The old constant 58px clipped
    // a 5-digit BTC price ("62210.02" drew as "2210.02"), and no constant can
    // also fit the extra decimals a small-unit pair needs — so the axis pays
    // for exactly the width its own labels take. The price scale sits on the
    // right (trading-terminal convention), which is also the axis-drag zone.
    const padR = Math.max(58, Math.ceil(tw) + 12);

    const plotW = w - padL - padR;
    if (plotW <= 0) return; // nothing fits, and a negative width inverts X
    motion.current.plotW = plotW;
    const g = geo.current;
    g.w = w; g.h = h; g.padL = padL; g.padR = padR; g.padT = padT; g.padB = padB; g.bot = bot; g.plotW = plotW; g.plotH = bot - padT;
    g.liveEnd = liveEnd; g.startTs = startTs; g.win = WIN; g.endTs = endTs; g.limit = scene.limit; g.y.mn = mn; g.y.mx = mx;

    ctx.lineWidth = 1;
    for (let i = 0; i <= GRID; i++) {
      const y = yOf(g, mn + (mx - mn) * i / GRID);
      ctx.strokeStyle = ch.grid;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = ch.label; ctx.textAlign = 'left'; ctx.fillText(labels[i], w - padR + 6, y + 3);
    }
    ctx.textAlign = 'center';
    // The x-axis is wall time, not "sample index × nominal cadence". A dropped
    // block therefore occupies real horizontal space instead of being erased.
    const TICKS = 6;
    for (let k = 0; k <= TICKS; k++) {
      const ts = startTs + (k / TICKS) * WIN, x = xOf(g, ts);
      const ago = (liveEnd - ts) / 1000; // always relative to NOW, so a panned view reads in the past
      ctx.strokeStyle = ch.grid2;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, h - padB); ctx.stroke();
      ctx.fillStyle = ch.label2; ctx.fillText(agoLabel(ago, WIN), Math.min(x, w - 14), h - 7);
    }

    // clipped to the plot rect: the held level and any pinned side stay inside the frame
    ctx.save();
    ctx.beginPath(); ctx.rect(padL, padT, plotW, bot - padT); ctx.clip();
    // FILLS first — widest-spread band underneath so tighter venues stay legible.
    for (const { venue, both } of scene.fills) {
      // baseline (standard-DEX) venues render as a HEAVIER cost-envelope band —
      // the design's ribbonB — so the propAMM lines visibly sit inside it.
      ctx.fillStyle = hexA(venueColor(venue, d.theme), venue.role === 'baseline' ? ch.ribbonB : ch.ribbon);
      for (const run of both) {
        const p = run.points, last = p.length - 1, end = runEnd(g, run);
        if (!last && end === p[0].ts) continue; // a lone sample has no width to fill
        ctx.beginPath();
        ctx.moveTo(xOf(g, p[0].ts), yOf(g, p[0].ask!));
        for (let i = 1; i <= last; i++) {
          if (p[i].ask === p[i - 1].ask) continue; // unchanged level: already on the path
          ctx.lineTo(xOf(g, p[i].ts), yOf(g, p[i - 1].ask!));
          ctx.lineTo(xOf(g, p[i].ts), yOf(g, p[i].ask!));
        }
        ctx.lineTo(xOf(g, end), yOf(g, p[last].ask!));
        ctx.lineTo(xOf(g, end), yOf(g, p[last].bid!));
        for (let i = last; i > 0; i--) {
          if (p[i].bid === p[i - 1].bid) continue;
          ctx.lineTo(xOf(g, p[i].ts), yOf(g, p[i].bid!));
          ctx.lineTo(xOf(g, p[i].ts), yOf(g, p[i - 1].bid!));
        }
        ctx.lineTo(xOf(g, p[0].ts), yOf(g, p[0].bid!));
        ctx.closePath();
        ctx.fill();
      }
    }

    // STROKES on top — solid stepped ask, dashed stepped bid (each side drawn
    // independently so a one-sided venue still shows its real line).
    for (const { venue, ask, bid } of scene.strokes) {
      const bench = venue.role === 'baseline', c = venueColor(venue, d.theme); // heavier strokes frame the band (design)
      line(ctx, g, ask, 'ask', c, bench ? 1.9 : 1.5);
      line(ctx, g, bid, 'bid', c, bench ? 1.4 : 1.1);
    }
    ctx.lineWidth = 2.2;
    for (const side of BEST_SIDES) for (const run of scene.best[side]) { ctx.strokeStyle = inkOf(run.venueId, d.venuesById, d.theme, ch.fg); strokeRun(ctx, g, run, side); }
    line(ctx, g, scene.mid, 'mid', refColor, 1.6);
    const { marks, volume, peak, maxUsd } = fills.current;
    ctx.strokeStyle = full || fill ? ch.bg : ch.panel; ctx.lineWidth = 1; // the dots are ringed in the chart background so overlaps stay separate
    for (const { f, pt, side, v } of marks) {
      if (f.ts < startTs || f.ts > endTs) continue;
      const y = pt?.[side] != null ? sideY(g, pt, side) : yOf(g, f.execPx);
      // radius: 3.5% of the plot's short side at the biggest swap, area ~ usd, never under 2.5 px (the same look small and full screen)
      ctx.fillStyle = venueColor(v, d.theme); ctx.beginPath(); ctx.arc(xOf(g, f.ts), y, Math.max(2.5, 0.035 * Math.min(plotW, bot - padT) * Math.sqrt(f.usd / maxUsd)), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
    ctx.restore();

    if (volH) {
      const top = bot + VOL_GAP, base = h - padB;
      ctx.save();
      ctx.beginPath(); ctx.rect(padL, top, plotW, volH); ctx.clip();
      ctx.fillStyle = ch.grid; ctx.fillRect(padL, base - 1, plotW, 1);
      for (const b of volume) {
        if (!b.total) continue;
        const x0 = xOf(g, b.t), x1 = xOf(g, b.t + prefs.stepMs), bw = Math.max(1, x1 - x0 - (x1 - x0 > 3 ? 1 : 0));
        let y = base;
        for (const v of active) { // stacked in venue order, each in its colour
          const hh = (b.by[v.id] ?? 0) / peak * (volH - 2);
          if (!hh) continue;
          ctx.fillStyle = venueColor(v, d.theme); ctx.fillRect(x0, y - hh, bw, hh);
          y -= hh;
        }
      }
      ctx.restore();
      ctx.fillStyle = ch.label; ctx.textAlign = 'left';
      if (peak > 0) ctx.fillText(fmtUsd(peak), w - padR + 6, top + 9);
      ctx.fillText('$0', w - padR + 6, base);
    }

    const cr = cross.current, cx = cr ? xOf(g, cr.ts) : 0; // the line rides its sample as the chart scrolls
    const hov = cr && cx >= padL && cx <= padL + plotW && cr.y >= padT && cr.y <= h - padB ? cr : null; // the volume band reads the hover too
    if (hov) {
      ctx.strokeStyle = ch.label; ctx.lineWidth = 1; ctx.setLineDash(DASHED);
      ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, h - padB);
      if (hov.y <= bot) { ctx.moveTo(padL, hov.y); ctx.lineTo(w - padR, hov.y); }
      ctx.stroke();
      ctx.setLineDash(NO_DASH);
      const label = agoLabel((liveEnd - hov.ts) / 1000, WIN), lw = ctx.measureText(label).width + 8;
      const lx = Math.max(padL, Math.min(cx - lw / 2, w - padR - lw));
      ctx.fillStyle = ch.label; ctx.fillRect(lx, h - padB + 3, lw, 14); // on the time axis, under the volume band
      ctx.fillStyle = ch.panel; ctx.textAlign = 'center'; ctx.fillText(label, lx + lw / 2, h - padB + 13);
    } else if (cr) { cross.current = null; setHoverTs(null); } // its sample scrolled out: the legends go back to live
    // axis tags: the reference mid price and the best bid/ask as bps off it, at the hovered sample, else the newest drawn time
    // (NOW, or the right edge of a view panned back); only where their level is drawn, so none past NOW or once the stream stalls
    const hts = hov ? snapTs(hov.ts) : Math.min(endTs, liveEnd);
    const best = heldAt(scene.bestPts, hts, liveEnd);
    const refMid = heldAt(scene.midPts, hts, liveEnd)?.mid ?? null;
    const mid = refMid ?? (best?.bid != null && best.ask != null ? (best.bid + best.ask) / 2 : null);
    const sideText = (px: number) => (mid != null ? bpLabel(px, mid) : px.toFixed(tickDp + 1)); // a one-sided quote with no mid shows its price
    TAGS.length = 0;
    if (mid != null) {
      // a fallback mid (no reference sample here) is the best-quote average, not the reference price: ink it as theme text
      TAG_MID.y = Math.min(bot, Math.max(padT, yOf(g, mid))); TAG_MID.text = mid.toFixed(tickDp + 1); TAG_MID.bg = refMid != null ? refColor : ch.fg;
      TAGS.push(TAG_MID);
    }
    if (best?.bid != null) {
      TAG_BID.y = Math.min(bot, Math.max(padT, yOf(g, best.bid))); TAG_BID.text = sideText(best.bid); TAG_BID.bg = inkOf(best.bidV, d.venuesById, d.theme, ch.fg);
      TAGS.push(TAG_BID);
    }
    if (best?.ask != null) {
      TAG_ASK.y = Math.min(bot, Math.max(padT, yOf(g, best.ask))); TAG_ASK.text = sideText(best.ask); TAG_ASK.bg = inkOf(best.askV, d.venuesById, d.theme, ch.fg);
      TAGS.push(TAG_ASK);
    }
    drawTags(ctx, g, TAGS, ch.panel, hov ? hov.ts : null);

    // OFF-SCALE labels — one per side whose CURRENT quote is off the plot, on
    // the edge it is pinned to, so the value is never silently clipped away.
    const edgeLabels = { top: 0, bottom: 0 };
    ctx.textAlign = 'right';
    for (const { venue, side, above, bps } of scene.labels) {
      const slot = above ? edgeLabels.top++ : edgeLabels.bottom++;
      ctx.fillStyle = venueColor(venue, d.theme);
      ctx.fillText(`${above ? '▲' : '▼'} ${venue.name} ${side} ${bps > 0 ? '+' : '−'}${Math.abs(bps).toFixed(0)}bps`,
        w - padR - 4, above ? padT + 10 + slot * 11 : bot - 4 - slot * 11);
    }
  };
  // One paint decision for the loop and the static rAF: owed paints land at most every FRAME_MS (IDLE_MS when the reader is idle),
  // data frames keep their cadence, a stall rebuilds. Every view scrolls, so the shift cadence follows the span on screen.
  const step = (t: number): boolean => {
    const m = motion.current;
    if (m.wake) { m.active = t; m.wake = false; }
    const ms = t - m.active < 1000 ? FRAME_MS : IDLE_MS;
    if (!m.dirty && t - m.last < (m.pending || m.owed ? ms : Math.max(ms, MIN_SHIFT_PX * view.current.win / (m.plotW || 1)))) return false;
    m.last = t;
    const fresh = m.dirty, rebuild = m.pending || Date.now() - m.builtAt > STALE_AFTER_MS;
    m.dirty = m.pending = m.owed = false;
    // a stalled stream still slides out of the window: rebuild so stale edge labels and the old range drop with it
    if (rebuild) buildRef.current();
    paintRef.current(fresh);
    return true;
  };
  const schedule = () => {
    const m = motion.current;
    if (m.animating || !m.visible || m.raf) return;
    const run = (t: number) => { m.raf = 0; if (!m.animating && m.visible && !step(t) && (m.pending || m.owed)) m.raf = requestAnimationFrame(run); };
    m.raf = requestAnimationFrame(run);
  };
  const invalidate = () => { motion.current.pending = true; schedule(); };
  const owe = () => { motion.current.owed = true; schedule(); };
  const cexRef = d.referenceFor(d.pair);
  const active: VenueMeta[] = [...d.displayVenues, ...d.baselines, ...(cexRef ? [cexRef] : [])].filter((v) => d.venueToggles[v.id]); // the chart's venues, drawn and keyed
  // the swap dots and volume bars: a new fill refreshes just them, not the scene. A dot sits on its venue's line on the side it hit.
  const refreshFills = (t: { win: number; end: number }) => {
    setFillWindow(t.end - t.win, t.end);
    const ids = active.map((v) => v.id), step = prefs.stepMs;
    const shown = prefs.markers || prefs.volume ? chartFills.list(d.pair, t.end - t.win, t.end).filter((f) => ids.includes(f.venueId)) : [];
    const volume = prefs.volume ? bucketVolume(shown, t.end - t.win, t.end, step) : [];
    fills.current = {
      maxUsd: prefs.markers ? shown.reduce((m, f) => Math.max(m, f.usd), 1) : 1,
      volume, peak: volume.reduce((m, b) => Math.max(m, b.total), 0),
      marks: !prefs.markers ? [] : shown.flatMap((f) => {
        const v = d.venuesById[f.venueId], pts = d.series[f.venueId]?.points;
        return v && pts ? [{ f, pt: pts[upperBound(pts, f.ts) - 1], side: f.side === 'buy' ? 'ask' as const : 'bid' as const, v }] : [];
      }),
    };
  };
  // rebuilt every render so they close over the latest theme / quotes
  buildRef.current = () => {
    const now = Date.now();
    let oldest = Infinity;
    for (const v of active) { const first = d.series[v.id]?.points[0]; if (first && first.ts < oldest) oldest = first.ts; }
    geo.current.oldest = oldest;
    const t = timeView(now);
    // NOW on screen: nothing newer than the window exists to clip, so every incoming quote and edge label is drawn
    sceneRef.current = buildScene(active, d.series, d.quotes?.rows ?? [], d.pair, d.size, t.end - t.win, t.offset < 0 ? t.end : Infinity, prefs.nbbo, bestMemo.current, !!d.referenceFor(d.pair));
    refreshFills(t);
    motion.current.builtAt = now;
  };
  fillsRef.current = () => { refreshFills(timeView(Date.now())); owe(); };
  paintRef.current = (fresh) => {
    draw();
    if (fresh) recordCanvasDraw(d.quotes);
  };

  // Animation loop: runs while the canvas is on screen and motion is allowed.
  // Next frame is requested before painting so a throw cannot stop the loop.
  useEffect(() => {
    const m = motion.current;
    const reduce = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    let raf = 0;
    const tick = (t: number) => { raf = requestAnimationFrame(tick); step(t); };
    const sync = () => {
      m.animating = m.visible && !reduce?.matches;
      if (m.animating && !raf) { m.last = -Infinity; raf = requestAnimationFrame(tick); }
      if (!m.animating && raf) { cancelAnimationFrame(raf); raf = 0; }
      // static mode: a paint owed while off-screen lands on return
      if (!m.animating && m.visible) {
        if (m.pending) invalidate(); // an owed rebuild lands through the capped static rAF
        else if (m.dirty) { m.dirty = false; paintRef.current(true); }
      }
    };
    // A full-screen chart is on screen whatever the observer says: a browser can report the top layer as not intersecting, or
    // stay silent after the switch, and either would stall the live chart there.
    const isFull = () => document.fullscreenElement === box.current;
    const io = typeof IntersectionObserver === 'function' && ref.current
      ? new IntersectionObserver((entries) => {
        const e = entries[entries.length - 1];
        if (e) { m.visible = e.isIntersecting || isFull(); sync(); }
      })
      : null;
    const onFull = () => { if (isFull()) { m.visible = true; sync(); } };
    if (io && ref.current) io.observe(ref.current);
    document.addEventListener('fullscreenchange', onFull);
    reduce?.addEventListener('change', sync);
    sync();
    return () => {
      cancelAnimationFrame(raf); raf = 0; m.animating = false;
      cancelAnimationFrame(m.raf); m.raf = 0;
      io?.disconnect();
      document.removeEventListener('fullscreenchange', onFull);
      reduce?.removeEventListener('change', sync);
    };
  }, []);

  useEffect(() => chartFills.subscribe(() => fillsRef.current()), []);
  const repaint = () => {
    const m = motion.current;
    m.dirty = true;
    if (!m.animating && m.visible) { m.dirty = false; paintRef.current(true); }
  };
  // a view belongs to the market it was made on: its explicit price range would squash the next pair's lines (or hide them),
  // so a pair / size change resets it; declared before the data effect, so the new market's scene is built on the default view
  useEffect(() => { view.current = DEFAULT_VIEW; setChanged(false); }, [d.pair, d.size]);

  // Data frames (and venue/pair/size changes) rebuild the scene; theme changes
  // only repaint. The loop paints it on its next frame; without the loop it
  // paints here, unless off-screen.
  useEffect(() => {
    if (d.quotes) clock.observe(quoteFrameTime(d.quotes), Date.now());
    buildRef.current();
    repaint();
  }, [d.frame, d.quotes, d.venueToggles, d.venues, d.pair, d.size, d.series, prefs]);
  useEffect(repaint, [d.theme]); // a new theme only repaints

  const bounds = () => ({ liveEnd: geo.current.liveEnd, maxWin: QUOTE_WINDOW_MS, oldest: geo.current.oldest });
  const setView = (v: QuoteView) => {
    const p = view.current;
    view.current = v; motion.current.wake = true;
    setChanged(v.win !== QUOTE_WINDOW_MS || v.offset !== 0 || v.y !== null);
    if (p.win === v.win && p.offset === v.offset) owe(); else invalidate(); // a price-only change keeps the scene
  };
  const resetView = () => setView(DEFAULT_VIEW);
  /** zoom time about `fx` (plot fraction, default the right edge, so NOW stays put); false when the whole live window has
   *  nothing to zoom, so the wheel scrolls the page */
  const zoomBy = (k: number, fx = 1) => {
    const v = view.current, next = zoomTime(v, fx, k, bounds());
    if (next.win === v.win && next.offset === v.offset) return v.win !== QUOTE_WINDOW_MS || v.offset !== 0;
    setView(next);
    return true;
  };
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const pts = new Map<number, { x: number; y: number }>();
    let zone: Zone = 'plot', pinch = 0, cursor = '', priceDrag = false;
    const setCursor = (c: string) => { if (c !== cursor) el.style.cursor = cursor = c; };
    const at = (e: { clientX: number; clientY: number }) => {
      const r = el.getBoundingClientRect(), g = geo.current;
      return { x: e.clientX - r.left, y: e.clientY - r.top, g };
    };
    const zoneAt = (e: { clientX: number; clientY: number }): Zone => {
      const { x, y, g } = at(e);
      return x > g.w - g.padR && y <= g.bot ? 'yaxis' : y > g.h - g.padB ? 'xaxis' : 'plot';
    };
    const cursorFor = (z: Zone) => (z === 'yaxis' ? 'ns-resize' : z === 'xaxis' ? 'ew-resize' : pts.size ? 'grabbing' : 'grab');
    const fracX = (clientX: number) => clamp01((clientX - el.getBoundingClientRect().left - geo.current.padL) / geo.current.plotW);
    const clearCross = () => { if (cross.current) { cross.current = null; owe(); } setHoverTs(null); };
    const down = (e: PointerEvent) => {
      if (e.button > 0 || (e.target as Element).closest('button')) return;
      clearCross();
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { el.setPointerCapture(e.pointerId); } catch { /* synthetic pointers have no capture */ }
      if (pts.size === 1) { zone = zoneAt(e); priceDrag = at(e).y <= geo.current.bot; }
      if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); }
      setCursor(cursorFor(zone));
    };
    const move = (e: PointerEvent) => {
      const p = pts.get(e.pointerId);
      if (!p) {
        if (e.pointerType !== 'mouse') return;
        setCursor(cursorFor(zoneAt(e)));
        const { x, y, g } = at(e);
        if (x < g.padL || x > g.padL + g.plotW || y < g.padT || y > g.h - g.padB) {
          // off the plot (the volume band still reads the hover): never set a cross the next paint would clear
          clearCross();
          return;
        }
        const ts = snapTs(g.startTs + (x - g.padL) / g.plotW * g.win); // snapped once, so the line and the legends show one sample
        cross.current = { y, ts }; motion.current.wake = true;
        setHoverTs(ts);
        owe();
        return;
      }
      const g = geo.current;
      if (pts.size >= 2) {
        p.x = e.clientX; p.y = e.clientY;
        const [a, b] = [...pts.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch > 0 && dist > 0) zoomBy(dist / pinch, fracX((a.x + b.x) / 2));
        pinch = dist;
        return;
      }
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      if (!dx && !dy) return;
      // a price drag sets only `y`, a time drag only the span or the offset from NOW: either way the chart keeps streaming
      const v = view.current, y = v.y ?? g.y;
      if (zone === 'yaxis') { if (dy) setView({ ...v, y: scaleValue(y, dy / g.plotH) }); }
      else if (zone === 'xaxis') zoomBy(Math.exp(-dx / g.plotW * 3), fracX(e.clientX));
      else setView({ ...(dx ? panTime(v, dx / g.plotW, bounds()) : v), y: dy && priceDrag ? panValue(y, dy / g.plotH) : v.y });
    };
    const up = (e: PointerEvent) => { pts.delete(e.pointerId); pinch = 0; setCursor(cursorFor(zone)); };
    const wheel = (e: WheelEvent) => {
      // nothing to zoom on a live chart: the page scrolls
      if (zoomBy(wheelFactor(e.deltaY, e.deltaMode), fracX(e.clientX))) e.preventDefault();
    };
    // a double-click resets the view; on the price axis it only fits prices again, keeping the time zoom
    const dblclick = (e: MouseEvent) => {
      if ((e.target as Element).closest('button')) return;
      setView(zoneAt(e) === 'yaxis' ? { ...view.current, y: null } : DEFAULT_VIEW);
    };
    const on: Record<string, EventListener> = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: up, pointerleave: clearCross, dblclick, wheel } as never;
    for (const k in on) el.addEventListener(k, on[k], k === 'wheel' ? { passive: false } : undefined);
    return () => { for (const k in on) el.removeEventListener(k, on[k]); setHoverTs(null); }; // the hover store outlives the chart
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleFull = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else void box.current?.requestFullscreen()?.catch(() => {}); };
  useEffect(() => {
    const onChange = () => { setFull(document.fullscreenElement === box.current); repaint(); };
    document.addEventListener('fullscreenchange', onChange);
    window.addEventListener('resize', repaint);
    return () => { document.removeEventListener('fullscreenchange', onChange); window.removeEventListener('resize', repaint); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pill = (on: boolean): CSSProperties => ({
    padding: '3px 8px', borderRadius: 4, cursor: 'pointer', fontSize: 10, letterSpacing: '.05em',
    border: '1px solid var(--pill-border)', background: on ? 'var(--overlay)' : 'color-mix(in srgb, var(--bg) 82%, transparent)', color: on ? 'var(--text)' : 'var(--faint)',
  });
  const tall = full || fill;
  type Btn = [label: string, path: string, onClick: () => void, on?: boolean, color?: string, name?: string];
  const icon = ([label, path, onClick, on, color, name]: Btn) => (
    <button key={label} type="button" aria-label={name ?? (path ? label : undefined)} title={name ?? (path ? label : undefined)} aria-pressed={on} onClick={onClick} style={{ ...pill(!!on), display: 'flex', ...(path && { padding: '4px 5px' }), ...(color && { color }) }}>
      {path ? <svg width="12" height="12" viewBox="0 0 16 16" fill={color ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={path} /></svg> : label}
    </button>
  );
  const left: Btn[] = [
    ['Zoom out', 'M3 8h10', () => zoomBy(1 / 1.5)], ['Zoom in', 'M3 8h10M8 3v10', () => zoomBy(1.5)],
    ['Best bid and ask', 'M2 5h12M2 11h12', () => setChartPrefs({ nbbo: !prefs.nbbo }), prefs.nbbo],
    ['Swaps', '', () => setChartPrefs({ markers: !prefs.markers }), prefs.markers, undefined, 'Swaps (executed swap dots)'],
    ['Volume', '', () => setChartPrefs({ volume: !prefs.volume }), prefs.volume, undefined, 'Volume bars'],
    ...(prefs.volume ? VOLUME_STEPS.map(([ms, label]) => [label, '', () => setChartPrefs({ stepMs: ms }), prefs.stepMs === ms, undefined, `Volume step ${label}`] as Btn) : []),
    // last, so it comes and goes without moving a button under the pointer
    ...(changed ? [['Reset view', 'M2.5 8a5.5 5.5 0 1 0 1.6-3.9L2.5 5.5M2.5 2.5v3h3', resetView, undefined, 'var(--amber)'] as Btn] : []),
  ];
  const right: Btn[] = [
    ...(fill ? [] : [['Pop out', 'M9 2h5v5M14 2L7.5 8.5M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5', () => window.open(chartViewUrl(d.pair, d.size, Object.keys(d.venueToggles).filter((id) => d.venueToggles[id])), `mpamm-chart-${d.pair}`, 'popup,width=960,height=600')] as Btn]),
    ...(document.fullscreenEnabled ? [[full ? 'Exit fullscreen' : 'Fullscreen', full ? 'M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4' : 'M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4', toggleFull, full] as Btn] : []),
  ];
  return (
    <div ref={box} style={full ? { background: 'var(--bg)' } : undefined}>
      <div ref={wrap} style={{ position: 'relative', touchAction: 'pan-y', userSelect: 'none', cursor: 'grab' }}>
        <canvas ref={ref} data-quote="1" style={{ display: 'block', width: '100%', height: tall ? '100dvh' : 360 + (prefs.volume ? VOL_H + VOL_GAP : 0) }} />
        <div style={{ position: 'absolute', left: 14, top: 4, right: 70, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', minWidth: 0 }}
            title="Drag to pan · wheel or pinch to zoom time · drag the price axis to rescale · double-click to reset the view (on the price axis, to refit prices)">
            {tall ? <span style={{ fontSize: 11, color: 'var(--text)', fontWeight: 600, marginRight: 4 }}>{d.pair} · ${d.size.toLocaleString()}</span> : null}
            {left.map(icon)}
          </div>
          <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>{right.map(icon)}</div>
        </div>
        {tall ? <ChartLegend venues={active} series={d.series} theme={d.theme} clock={clock} market={d.pair} /> : null}
      </div>
    </div>
  );
}

/** The colour key of the full-screen and pop-out chart: each venue's bps against the mid (and executed volume / swaps, as in the
 *  Execution legend) at the hovered time, else the latest. */
function ChartLegend({ venues, series, theme, clock, market }: { venues: readonly VenueMeta[]; series: Record<string, QuoteSeries>; theme: 'light' | 'dark'; clock: QuoteClock; market: string }) {
  const prefs = useChartPrefs(), ts = useHoverTs(); // subscribed here: a mouse move re-renders only this table; fill totals subscribe only while a fills view is on (FillCells below)
  const newest = Math.max(0, ...venues.map((v) => series[v.id]?.points.at(-1)?.ts ?? 0));
  const [, setAged] = useState(0);
  useEffect(() => { // a stopped stream renders no frame: re-render once the newest point ages out
    if (!newest) return;
    const timer = setTimeout(() => setAged((k) => k + 1), Math.max(0, newest + STALE_AFTER_MS - clock.endAt(Date.now())) + 1);
    return () => clearTimeout(timer);
  }, [newest, clock]);
  // frame timeline, as the chart's edge
  const rows = venues.map((v) => ({ v, b: bpsAt(series[v.id]?.points, ts ?? clock.endAt(Date.now())) })).sort((a, b) => (a.b?.spread ?? Infinity) - (b.b?.spread ?? Infinity));
  const n = (x: number | null | undefined) => (x == null ? '—' : x.toFixed(1));
  const head = ['VENUE', 'SPREAD', 'BID', 'ASK', ...(prefs.volume ? ['VOL'] : []), ...(prefs.markers ? ['SWAPS'] : [])];
  return (
    <div style={{ position: 'absolute', left: 14, top: 34, display: 'grid', gridTemplateColumns: `repeat(${head.length}, auto)`, gap: '1px 10px', padding: '4px 8px', fontSize: 10, lineHeight: 1.5,
      background: 'color-mix(in srgb, var(--bg) 78%, transparent)', border: '1px solid var(--pill-border)', borderRadius: 4, pointerEvents: 'none', fontVariantNumeric: 'tabular-nums' }}>
      {head.map((h, i) => <span key={h} style={{ color: 'var(--faint)', textAlign: i ? 'right' : undefined }}>{h}</span>)}
      {rows.map(({ v, b }) => (
        <Fragment key={v.id}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}><i style={{ width: 8, height: 8, borderRadius: 2, background: venueColor(v, theme) }} />{v.name}</span>
          {[b?.spread, b?.bid, b?.ask].map((x, i) => <span key={i} style={{ textAlign: 'right' }}>{n(x)}</span>)}
          {prefs.volume || prefs.markers ? <FillCells id={v.id} market={market} stepMs={prefs.stepMs} vol={prefs.volume} swaps={prefs.markers} role={v.role} as="span" style={{ textAlign: 'right' }} /> : null}
        </Fragment>
      ))}
    </div>
  );
}
