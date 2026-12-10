import { recordCanvasDraw } from '../lib/frame-timing';
import { useEffect, useMemo, useRef } from 'react';
import { QUOTE_CHART_WINDOW_MS, type VenueMeta } from '@shared';
import { useDashboard } from '../store';
import { hexA, venueColor, CH } from '../theme';
import { continuousQuoteRuns, heldAtEdge, holdEnd, offScaleLimitBps, quoteDistanceBps, quoteFrameTime, type QuotePoint } from '../lib/quote-series';
import { QuoteClock, easeSpan, type Span } from '../lib/quote-viewport';

const QUOTE_WINDOW_MS = QUOTE_CHART_WINDOW_MS;

/** A run ending at the venue's newest sample holds that level toward the right
 *  edge (`holdEnd`: a quote holds until replaced, or until it goes stale).
 *  Earlier runs end where their level was replaced or lost, so they stop there. */
function holdToEdge(run: QuotePoint[], points: readonly QuotePoint[], endTs: number): QuotePoint[] {
  const last = run[run.length - 1];
  if (!last || last !== points[points.length - 1]) return run;
  return [...run, { ...last, ts: holdEnd(last.ts, endTs) }];
}

/**
 * Streaming bid/ask QUOTE chart — a STEP (staircase) chart, because quotes are
 * discrete events: each sample holds flat until the next one replaces it. Per
 * venue: solid ask + dashed bid step lines and a translucent stepped ribbon
 * between them; the widest-spread venues' fills paint first (underneath) so
 * tighter venues stay legible, then all strokes on top. Port of the design's
 * draw() (data-quote).
 *
 * Motion (pamm.wtf technique, step geometry kept): the canvas repaints on every
 * animation frame. The time window is anchored to wall time through a
 * `QuoteClock` offset, so the traces glide left continuously instead of stepping
 * once per data frame; the value axis eases inward and grows outward at once
 * (`easeSpan`). Canvas size and devicePixelRatio are re-read each frame, so
 * resize and monitor moves need no listeners. Browsers pause rAF in hidden tabs.
 *
 * The canvas ref self-heals via the `data-quote` marker if it's missing or detached.
 */
export function QuoteCanvas() {
  const d = useDashboard();
  const ref = useRef<HTMLCanvasElement | null>(null);
  const paintRef = useRef<() => void>(() => {});
  const clock = useMemo(() => new QuoteClock(), []);
  const spanRef = useRef<{ key: string; span: Span; at: number } | null>(null);

  // rebuilt every render so it closes over the latest series / selection
  paintRef.current = () => {
    // observed before any early return, so the clock offset tracks every frame
    const now = Date.now();
    if (d.quotes) clock.observe(quoteFrameTime(d.quotes), now);
    // self-heal a missing/detached ref (racy mount, or a stale node after a
    // tab-away-and-back) by re-acquiring the marked canvas.
    let cv = ref.current;
    if (!cv || !cv.isConnected) cv = ref.current = document.querySelector('canvas[data-quote]');
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return; // laid out yet? the mount backup retries
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const padR = 10, padT = 12, padB = 22;
    const ch = CH[d.theme]; // theme-aware canvas chrome colors (can't use var())
    // propAMM venues + the selected pair's CEX reference (Bybit for MON, Binance for
    // BTC/ETH), filtered by the user's toggles. Everything comes from the registry.
    const cexRef = d.referenceFor(d.pair);
    const chips: VenueMeta[] = [...d.displayVenues, ...d.baselines, ...(cexRef ? [cexRef] : [])];
    const active = chips.filter((v) => d.venueToggles[v.id]);
    if (!active.length) return;

    // Keep the window attached to wall time (on the frame timeline, see QuoteClock).
    // If the stream stalls, the last observed quote visibly ages leftward instead
    // of remaining pinned at NOW.
    const endTs = clock.endAt(now);
    const startTs = endTs - QUOTE_WINDOW_MS;

    // off-scale sides (lib/quote-series: OFF_SCALE_FACTOR) stay out of the
    // domain; they are drawn pinned to the edge and labelled below.
    const limit = offScaleLimitBps(active.flatMap((v) => {
      const s = d.series[v.id];
      return s ? [{ points: s.points, reference: v.role === 'reference' }] : [];
    }), startTs);
    const offScale = (px: number, mid: number | null) => limit !== null && (quoteDistanceBps(px, mid) ?? 0) > limit;
    const pinned = new Set<string>();
    let mn = Infinity, mx = -Infinity;
    const scan = (venueId: string, p: QuotePoint) => {
      for (const px of [p.bid, p.ask]) {
        if (px === null) continue;
        if (offScale(px, p.mid)) { pinned.add(venueId); continue; }
        if (px < mn) mn = px;
        if (px > mx) mx = px;
      }
    };
    for (const v of active) {
      const s = d.series[v.id];
      if (!s) continue;
      // the level held across the left edge is drawn there, so it sets the range too
      const held = heldAtEdge(s.points, startTs);
      if (held) scan(v.id, held);
      for (const p of s.points) if (p.ts >= startTs) scan(v.id, p);
    }
    if (!isFinite(mn)) return;
    // one retained price (every in-scale side on the mid, the rest pinned)
    // still needs a span — returning here would blank the pinned lines too
    if (mn === mx) { const half = Math.abs(mn) * 1e-4 || 1e-9; mn -= half; mx += half; }
    const pad = (mx - mn) * 0.12; mn -= pad; mx += pad;
    // value axis eases toward this window's range; growth snaps, shrink eases.
    // Reset on pair/size change so the axis never glides between two markets.
    const key = `${d.pair}|${d.size}`;
    const prev = spanRef.current?.key === key ? spanRef.current : null;
    const eased = easeSpan(prev?.span ?? null, { mn, mx }, prev ? now - prev.at : 0);
    spanRef.current = { key, span: eased, at: now };
    mn = eased.mn; mx = eased.mx;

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

    const X = (ts: number) => padL + Math.max(0, Math.min(1, (ts - startTs) / QUOTE_WINDOW_MS)) * (w - padL - padR);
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

    const stepPath = (run: readonly QuotePoint[], side: 'bid' | 'ask') => {
      ctx.beginPath();
      run.forEach((point, i) => {
        const x = X(point.ts), y = pointY(point, side);
        if (!i) ctx.moveTo(x, y);
        else { ctx.lineTo(x, pointY(run[i - 1], side)); ctx.lineTo(x, y); } // hold, then step
      });
    };
    const strokeRun = (run: readonly QuotePoint[], side: 'bid' | 'ask') => {
      if (run.length > 1) stepPath(run, side);
      else {
        ctx.beginPath();
        ctx.arc(X(run[0].ts), pointY(run[0], side), 1.35, 0, Math.PI * 2);
      }
      ctx.stroke();
    };

    // FILLS first — widest-spread band underneath so tighter venues stay legible.
    const spreadOf = (v: VenueMeta) => {
      const r = d.quotes?.rows.find((x) => x.venueId === v.id && x.market === d.pair && x.sizeUsd === d.size);
      return r ? Math.abs(r.spreadBps) : Infinity; // no live quote → treat as widest (underneath)
    };
    const byW = [...active].sort((a, b) => spreadOf(b) - spreadOf(a));
    // clipped to the plot rect: the held level and any pinned side stay inside the frame
    ctx.save();
    ctx.beginPath(); ctx.rect(padL, padT, w - padL - padR, h - padT - padB); ctx.clip();
    for (const v of byW) {
      const s = d.series[v.id];
      // a pinned venue's ribbon would be clamped into a band covering half the plot
      if (!s || pinned.has(v.id)) continue;
      for (const raw of continuousQuoteRuns(s.points, 'both', startTs)) {
        const run = holdToEdge(raw, s.points, endTs);
        if (run.length < 2) continue; // need both sides for a ribbon (one-sided venues skip)
        ctx.beginPath();
        ctx.moveTo(X(run[0].ts), Y(run[0].ask!));
        for (let i = 1; i < run.length; i++) {
          ctx.lineTo(X(run[i].ts), Y(run[i - 1].ask!));
          ctx.lineTo(X(run[i].ts), Y(run[i].ask!));
        }
        const last = run.length - 1;
        ctx.lineTo(X(run[last].ts), Y(run[last].bid!));
        for (let i = last; i > 0; i--) {
          ctx.lineTo(X(run[i - 1].ts), Y(run[i].bid!));
          ctx.lineTo(X(run[i - 1].ts), Y(run[i - 1].bid!));
        }
        ctx.closePath();
        // baseline (standard-DEX) venues render as a HEAVIER cost-envelope band —
        // the design's ribbonB — so the propAMM lines visibly sit inside it.
        ctx.fillStyle = hexA(venueColor(v, d.theme), v.role === 'baseline' ? ch.ribbonB : ch.ribbon); ctx.fill();
      }
    }

    // STROKES on top — solid stepped ask, dashed stepped bid (each side drawn
    // independently so a one-sided venue still shows its real line).
    for (const v of active) {
      const s = d.series[v.id];
      if (!s) continue;
      const bench = v.role === 'baseline'; // heavier strokes frame the band (design)
      ctx.strokeStyle = venueColor(v, d.theme);
      ctx.lineWidth = bench ? 1.9 : 1.5;
      ctx.setLineDash([]);
      for (const run of continuousQuoteRuns(s.points, 'ask', startTs)) strokeRun(holdToEdge(run, s.points, endTs), 'ask');
      ctx.lineWidth = bench ? 1.4 : 1.1;
      ctx.setLineDash([3, 3]);
      for (const run of continuousQuoteRuns(s.points, 'bid', startTs)) strokeRun(holdToEdge(run, s.points, endTs), 'bid');
      ctx.setLineDash([]);
    }
    ctx.restore();

    // OFF-SCALE labels — one per side whose CURRENT quote is off the plot, on
    // the edge it is pinned to, so the value is never silently clipped away.
    const edgeLabels = { top: 0, bottom: 0 };
    ctx.textAlign = 'right';
    for (const v of active) {
      const last = d.series[v.id]?.points.at(-1);
      if (!last || last.ts < startTs || last.mid === null) continue;
      for (const side of ['ask', 'bid'] as const) {
        const px = last[side];
        if (px === null || !offScale(px, last.mid)) continue;
        const above = px > last.mid;
        const slot = above ? edgeLabels.top++ : edgeLabels.bottom++;
        const bps = (px / last.mid - 1) * 1e4;
        ctx.fillStyle = venueColor(v, d.theme);
        ctx.fillText(`${above ? '▲' : '▼'} ${v.name} ${side} ${bps > 0 ? '+' : '−'}${Math.abs(bps).toFixed(0)}bps`,
          w - padR - 4, above ? padT + 10 + slot * 11 : h - padB - 4 - slot * 11);
      }
    }
  };

  // repaint on the data cadence + on venue/pair/size/theme changes (survives remount)
  useEffect(() => { paintRef.current(); recordCanvasDraw(d.quotes); }, [d.frame, d.venueToggles, d.venues, d.pair, d.size, d.series, d.theme]);

  // per-frame repaint: the window is a function of wall time, so the traces move
  // every frame. Next frame is requested before painting so a throw cannot stop the loop.
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      paintRef.current();
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  return <canvas ref={ref} data-quote="1" style={{ display: 'block', width: '100%', height: 360 }} />;
}
