import { recordCanvasDraw } from '../lib/frame-timing';
import { useEffect, useMemo, useRef } from 'react';
import { QUOTE_CHART_WINDOW_MS, type QuoteRow, type VenueMeta } from '@shared';
import { useDashboard } from '../store';
import { hexA, venueColor, CH } from '../theme';
import { continuousQuoteRuns, holdEnd, offScaleLimitBps, quoteDistanceBps, quoteFrameTime, type QuotePoint, type QuoteSeries } from '../lib/quote-series';
import { QuoteClock, SpanTracker, dashCell, dashesOf, type Span } from '../lib/quote-viewport';
import { STALE_AFTER_MS } from '../lib/freshness';

const QUOTE_WINDOW_MS = QUOTE_CHART_WINDOW_MS;
/** Animation repaint cap: 15–20 fps depending on where vsync lands. The trace
 *  moves about 15 px/s, so that is about a pixel per paint; a narrow chart,
 *  where a shift stays under MIN_SHIFT_PX longer, paints less often still. */
const FRAME_MS = 50;
const MIN_SHIFT_PX = 0.5;
const DASHES: number[] = [];
/** backing-store pixel budget: fill cost scales with it, so a very large hi-DPI canvas trades DPR for frame time. */
const MAX_BACKING_PX = 4e6;

/** `live`: the run ends at the venue's newest sample, so its level holds (`holdEnd`). */
interface Run { points: QuotePoint[]; live: boolean }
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
}

function buildScene(
  active: readonly VenueMeta[],
  series: Record<string, QuoteSeries>,
  rows: readonly QuoteRow[],
  pair: string,
  size: number,
  startTs: number,
): Scene | null {
  const runsOf = (points: readonly QuotePoint[], side: 'bid' | 'ask' | 'both'): Run[] =>
    continuousQuoteRuns(points, side, startTs).map((run) => ({ points: run, live: run.at(-1) === points.at(-1) }));
  const drawn = active.flatMap((venue) => {
    const s = series[venue.id];
    return s ? [{ venue, points: s.points, ask: runsOf(s.points, 'ask'), bid: runsOf(s.points, 'bid') }] : [];
  });
  // off-scale sides (lib/quote-series: OFF_SCALE_FACTOR) stay out of the
  // domain; they are drawn pinned to the edge and labelled.
  const limit = offScaleLimitBps(drawn.map((v) => ({ points: v.points, reference: v.venue.role === 'reference' })), startTs);
  const offScale = (px: number, mid: number | null) => limit !== null && (quoteDistanceBps(px, mid) ?? 0) > limit;
  // The range comes from the drawn runs, so a pre-window level is counted only
  // when it is the anchor its run is actually drawn from.
  const pinned = new Set<string>();
  let mn = Infinity, mx = -Infinity;
  for (const v of drawn) {
    for (const side of ['ask', 'bid'] as const) {
      for (const run of v[side]) {
        for (const p of run.points) {
          const px = p[side]!;
          if (offScale(px, p.mid)) { pinned.add(v.venue.id); continue; }
          if (px < mn) mn = px;
          if (px > mx) mx = px;
        }
      }
    }
  }
  if (!isFinite(mn)) return null;
  // one retained price (every in-scale side on the mid, the rest pinned)
  // still needs a span — returning here would blank the pinned lines too
  if (mn === mx) { const half = Math.abs(mn) * 1e-4 || 1e-9; mn -= half; mx += half; }
  const pad = (mx - mn) * 0.12;

  const spreadOf = (v: VenueMeta) => {
    const r = rows.find((x) => x.venueId === v.id && x.market === pair && x.sizeUsd === size);
    return r ? Math.abs(r.spreadBps) : Infinity; // no live quote → treat as widest (underneath)
  };
  const strokes = drawn.map(({ venue, points, ask, bid }) => ({
    venue, ask, bid,
    // a pinned venue's ribbon would be clamped into a band covering half the plot
    both: pinned.has(venue.id) ? [] : runsOf(points, 'both'),
  }));
  const fills = strokes.filter((v) => v.both.length)
    .map((v) => ({ v, spread: spreadOf(v.venue) }))
    .sort((a, b) => b.spread - a.spread)
    .map(({ v }) => v);

  // one label per side whose CURRENT quote is off the plot
  const labels: EdgeLabel[] = [];
  for (const { venue, points } of drawn) {
    const last = points.at(-1);
    if (!last || last.ts < startTs || last.mid === null) continue;
    for (const side of ['ask', 'bid'] as const) {
      const px = last[side];
      if (px === null || !offScale(px, last.mid)) continue;
      labels.push({ venue, side, above: px > last.mid, bps: (px / last.mid - 1) * 1e4 });
    }
  }
  return { key: `${pair}|${size}`, strokes, fills, limit, range: { mn: mn - pad, mx: mx + pad }, labels };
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
 * The canvas ref self-heals via the `data-quote` marker if it's missing or detached.
 */
export function QuoteCanvas() {
  const d = useDashboard();
  const ref = useRef<HTMLCanvasElement | null>(null);
  const paintRef = useRef<(fresh: boolean) => void>(() => {});
  const clock = useMemo(() => new QuoteClock(), []);
  const sceneRef = useRef<Scene | null>(null);
  const buildRef = useRef<() => void>(() => {});
  const spans = useMemo(() => new SpanTracker(), []);
  // `dirty`: a paint is owed for new data; `plotW`: the last paint's plot width;
  // `builtAt`: wall time of the last scene build
  const motion = useRef({ animating: false, visible: true, dirty: false, plotW: 0, builtAt: 0 });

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

    const padR = 10, padT = 12, padB = 22;
    const ch = CH[d.theme]; // theme-aware canvas chrome colors (can't use var())

    // Keep the window attached to wall time (on the frame timeline, see QuoteClock).
    // If the stream stalls, the last observed quote visibly ages leftward instead
    // of remaining pinned at NOW.
    const endTs = clock.endAt(now);
    const startTs = endTs - QUOTE_WINDOW_MS;
    const { limit } = scene;
    const offScale = (px: number, mid: number | null) => limit !== null && (quoteDistanceBps(px, mid) ?? 0) > limit;

    // value axis eases toward this window's range; growth snaps, shrink eases.
    // A market's first span and any span in its SPAN_SETTLE_MS window snap; after that shrink eases (long gaps snap via easeSpan).
    const { mn, mx } = spans.step(scene.key, scene.range, now);

    ctx.font = '9px "JetBrains Mono", monospace';
    // Tick precision comes from the STEP BETWEEN GRIDLINES, never the absolute
    // price: what an axis has to resolve is the span it draws. The old fixed
    // toFixed(5) printed every MON/ETH gridline (~1.1e-5) as the same
    // "0.00001", leaving the axis with no information at all.
    const GRID = 4;
    const tickDp = Math.min(10, Math.max(0, -Math.floor(Math.log10((mx - mn) / GRID))));
    const ticks = Array.from({ length: GRID + 1 }, (_, g) => mn + (mx - mn) * g / GRID);
    const labels = ticks.map((p) => p.toFixed(tickDp));
    // MEASURE the gutter rather than guessing it. The old constant 58px clipped
    // a 5-digit BTC price ("62210.02" drew as "2210.02"), and no constant can
    // also fit the extra decimals a small-unit pair needs — so the axis pays
    // for exactly the width its own labels take.
    const padL = Math.max(58, Math.ceil(Math.max(...labels.map((l) => ctx.measureText(l).width))) + 12);

    const plotW = w - padL - padR;
    if (plotW <= 0) return; // nothing fits, and a negative width inverts X
    motion.current.plotW = plotW;
    // unclamped: pre-window anchors start left of the plot and the clip cuts them at the edge
    const X = (ts: number) => padL + (ts - startTs) / QUOTE_WINDOW_MS * plotW;
    const Y = (p: number) => padT + (1 - Math.max(0, Math.min(1, (p - mn) / (mx - mn)))) * (h - padT - padB);
    // An off-scale side is pinned to the edge on ITS side of ITS frame's mid —
    // never projected: detection is per-frame bps, the domain is window-wide
    // price, so after the mid drifts an off-scale price can sit inside mn..mx.
    const pointY = (point: QuotePoint, side: 'bid' | 'ask') => {
      const px = point[side]!;
      return offScale(px, point.mid) ? (px > point.mid! ? padT : h - padB) : Y(px);
    };

    ctx.lineWidth = 1;
    for (let g = 0; g <= GRID; g++) {
      const y = Y(ticks[g]);
      ctx.strokeStyle = ch.grid;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = ch.label; ctx.textAlign = 'right'; ctx.fillText(labels[g], padL - 6, y + 3);
    }
    ctx.textAlign = 'center';
    // The x-axis is wall time, not "sample index × nominal cadence". A dropped
    // block therefore occupies real horizontal space instead of being erased.
    const TICKS = 6;
    for (let k = 0; k <= TICKS; k++) {
      const ts = startTs + (k / TICKS) * QUOTE_WINDOW_MS, x = X(ts);
      const secAgo = Math.round((1 - k / TICKS) * QUOTE_WINDOW_MS / 1000);
      ctx.strokeStyle = ch.grid2;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, h - padB); ctx.stroke();
      ctx.fillStyle = ch.label2; ctx.fillText('-' + secAgo + 's', x, h - 7);
    }

    // `end`: where the run's last level stops (`holdEnd` for a live run)
    const endOf = (run: Run) => {
      const last = run.points[run.points.length - 1].ts;
      return run.live ? holdEnd(last, endTs) : last;
    };
    const cell = dashCell(plotW / QUOTE_WINDOW_MS);
    const strokeRun = (run: Run, side: 'bid' | 'ask') => {
      const p = run.points, end = endOf(run);
      ctx.beginPath();
      if (side === 'bid' && (p.length > 1 || end > p[0].ts)) {
        // dashes on an absolute-time grid, each at the level held where it starts: a dash pattern set with setLineDash
        // restarts at the path's left end, so it crawled as the window scrolled
        const dash = dashesOf(Math.max(p[0].ts, startTs), Math.min(end, endTs), cell, DASHES, p[0].ts >= startTs);
        for (let k = 0, i = 0; k < dash.length; k += 2) {
          while (i + 1 < p.length && p[i + 1].ts <= dash[k]) i++;
          let y = pointY(p[i], side);
          ctx.moveTo(X(dash[k]), y);
          while (i + 1 < p.length && p[i + 1].ts < dash[k + 1]) { // steps inside the dash stay at their own x
            const ny = pointY(p[++i], side);
            if (ny === y) continue; // an unchanged level is already on the path
            const x = X(p[i].ts);
            ctx.lineTo(x, y); ctx.lineTo(x, y = ny);
          }
          ctx.lineTo(X(dash[k + 1]), y);
        }
      } else if (p.length > 1 || end > p[0].ts) {
        let ly = pointY(p[0], side);
        ctx.moveTo(X(p[0].ts), ly);
        for (let i = 1; i < p.length; i++) {
          const y = pointY(p[i], side);
          if (y === ly) continue; // an unchanged level is already on the path
          const x = X(p[i].ts);
          ctx.lineTo(x, ly); ctx.lineTo(x, y); // hold, then step
          ly = y;
        }
        ctx.lineTo(X(end), ly);
      } else {
        ctx.arc(X(p[0].ts), pointY(p[0], side), 1.35, 0, Math.PI * 2);
      }
      ctx.stroke();
    };

    // clipped to the plot rect: the held level and any pinned side stay inside the frame
    ctx.save();
    ctx.beginPath(); ctx.rect(padL, padT, plotW, h - padT - padB); ctx.clip();
    // FILLS first — widest-spread band underneath so tighter venues stay legible.
    for (const { venue, both } of scene.fills) {
      // baseline (standard-DEX) venues render as a HEAVIER cost-envelope band —
      // the design's ribbonB — so the propAMM lines visibly sit inside it.
      ctx.fillStyle = hexA(venueColor(venue, d.theme), venue.role === 'baseline' ? ch.ribbonB : ch.ribbon);
      for (const run of both) {
        const p = run.points, last = p.length - 1, end = endOf(run);
        if (!last && end === p[0].ts) continue; // a lone sample has no width to fill
        ctx.beginPath();
        ctx.moveTo(X(p[0].ts), Y(p[0].ask!));
        for (let i = 1; i <= last; i++) {
          if (p[i].ask === p[i - 1].ask) continue; // unchanged level: already on the path
          ctx.lineTo(X(p[i].ts), Y(p[i - 1].ask!));
          ctx.lineTo(X(p[i].ts), Y(p[i].ask!));
        }
        ctx.lineTo(X(end), Y(p[last].ask!));
        ctx.lineTo(X(end), Y(p[last].bid!));
        for (let i = last; i > 0; i--) {
          if (p[i].bid === p[i - 1].bid) continue;
          ctx.lineTo(X(p[i].ts), Y(p[i].bid!));
          ctx.lineTo(X(p[i].ts), Y(p[i - 1].bid!));
        }
        ctx.lineTo(X(p[0].ts), Y(p[0].bid!));
        ctx.closePath();
        ctx.fill();
      }
    }

    // STROKES on top — solid stepped ask, dashed stepped bid (each side drawn
    // independently so a one-sided venue still shows its real line).
    for (const { venue, ask, bid } of scene.strokes) {
      const bench = venue.role === 'baseline'; // heavier strokes frame the band (design)
      ctx.strokeStyle = venueColor(venue, d.theme);
      ctx.lineWidth = bench ? 1.9 : 1.5;
      for (const run of ask) strokeRun(run, 'ask');
      ctx.lineWidth = bench ? 1.4 : 1.1;
      for (const run of bid) strokeRun(run, 'bid');
    }
    ctx.restore();

    // OFF-SCALE labels — one per side whose CURRENT quote is off the plot, on
    // the edge it is pinned to, so the value is never silently clipped away.
    const edgeLabels = { top: 0, bottom: 0 };
    ctx.textAlign = 'right';
    for (const { venue, side, above, bps } of scene.labels) {
      const slot = above ? edgeLabels.top++ : edgeLabels.bottom++;
      ctx.fillStyle = venueColor(venue, d.theme);
      ctx.fillText(`${above ? '▲' : '▼'} ${venue.name} ${side} ${bps > 0 ? '+' : '−'}${Math.abs(bps).toFixed(0)}bps`,
        w - padR - 4, above ? padT + 10 + slot * 11 : h - padB - 4 - slot * 11);
    }
  };
  // rebuilt every render so they close over the latest theme / quotes
  buildRef.current = () => {
    const now = Date.now();
    const cexRef = d.referenceFor(d.pair);
    const chips: VenueMeta[] = [...d.displayVenues, ...d.baselines, ...(cexRef ? [cexRef] : [])];
    const active = chips.filter((v) => d.venueToggles[v.id]);
    sceneRef.current = buildScene(active, d.series, d.quotes?.rows ?? [], d.pair, d.size, clock.endAt(now) - QUOTE_WINDOW_MS);
    motion.current.builtAt = now;
  };
  paintRef.current = (fresh) => {
    draw();
    if (fresh) recordCanvasDraw(d.quotes);
  };

  // Animation loop: runs while the canvas is on screen and motion is allowed.
  // Next frame is requested before painting so a throw cannot stop the loop.
  useEffect(() => {
    const m = motion.current;
    const reduce = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    let raf = 0, paintedAt = -Infinity;
    const tick = (t: number) => {
      raf = requestAnimationFrame(tick);
      const gap = Math.max(FRAME_MS, MIN_SHIFT_PX * QUOTE_WINDOW_MS / (m.plotW || 1));
      if (!m.dirty && t - paintedAt < gap) return;
      paintedAt = t;
      // a stalled stream still slides out of the window: rebuild so stale
      // edge labels and the old range drop with it
      if (Date.now() - m.builtAt > STALE_AFTER_MS) buildRef.current();
      const fresh = m.dirty;
      m.dirty = false;
      paintRef.current(fresh);
    };
    const sync = () => {
      m.animating = m.visible && !reduce?.matches;
      if (m.animating && !raf) { paintedAt = -Infinity; raf = requestAnimationFrame(tick); }
      if (!m.animating && raf) { cancelAnimationFrame(raf); raf = 0; }
      // static mode: a paint owed while off-screen lands on return
      if (!m.animating && m.visible && m.dirty) { m.dirty = false; paintRef.current(true); }
    };
    const io = typeof IntersectionObserver === 'function' && ref.current
      ? new IntersectionObserver((entries) => {
        const e = entries[entries.length - 1];
        if (e) { m.visible = e.isIntersecting; sync(); }
      })
      : null;
    if (io && ref.current) io.observe(ref.current);
    reduce?.addEventListener('change', sync);
    sync();
    return () => {
      cancelAnimationFrame(raf); raf = 0; m.animating = false;
      io?.disconnect();
      reduce?.removeEventListener('change', sync);
    };
  }, []);

  // Data frames (and venue/pair/size changes) rebuild the scene; theme changes
  // only repaint. The loop paints it on its next frame; without the loop it
  // paints here, unless off-screen.
  useEffect(() => {
    if (d.quotes) clock.observe(quoteFrameTime(d.quotes), Date.now());
    buildRef.current();
  }, [d.frame, d.quotes, d.venueToggles, d.venues, d.pair, d.size, d.series]);
  useEffect(() => {
    const m = motion.current;
    m.dirty = true;
    if (!m.animating && m.visible) { m.dirty = false; paintRef.current(true); }
  }, [d.frame, d.quotes, d.venueToggles, d.venues, d.pair, d.size, d.series, d.theme]);

  return <canvas ref={ref} data-quote="1" style={{ display: 'block', width: '100%', height: 360 }} />;
}
