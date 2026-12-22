import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { DailyVolume } from '@shared';
import { useDashboard } from '../store';
import { useViewport } from '../lib/viewport';
import { defaultWindowStart } from '../lib/volume-window';
import { bucketDays, burnApprox, exactFromAt, exactTag, type Bucket } from '../lib/volume-buckets';
import { C, pill, venueColor } from '../theme';
import { fmtVolUsd, maxOf, pathOf, segs } from '../lib/format';
import { useHoverSel, useHoverStore, type HoverStore } from '../lib/hover';

/** MM-DD from a 'YYYY-MM-DD' UTC day. */
const mmdd = (utcDay: string): string => utcDay.slice(5);

interface SeriesDef {
  id: string;
  name: string;
  color: string;
  val: (d: DailyVolume) => number;
  /** real per-source swap count for this series (no USD proration). */
  swaps: (d: DailyVolume) => number;
  /** first UTC day the venue existed (VenueMeta.sinceUtc) — per-day tooltips
   *  omit it before this date instead of showing a misleading "$0 / 0.0%". */
  since?: string;
}

const MIN_WIN = 3; // brush minimum window (days), per the design
const GRANS = ['D', 'W', 'M'] as const;

/** x-axis label: the bucket's start date (design: month key for 'M'). */
const bucketLabel = (b: Bucket, gran: string) => (gran === 'M' ? b.iso0.slice(0, 7) : mmdd(b.iso0));
/** tooltip date line: single day, or the covered span for a multi-day bucket. */
const bucketDate = (b: Bucket) =>
  b.iso0 === b.isoEnd ? b.iso0 + (b.partial ? ' (today, partial)' : '') : `${b.iso0} → ${b.isoEnd}${b.partial ? ' (partial)' : ''}`;
/** Summary-table column header: WHICH bucket the totals below it cover.
 *  The tables summarize the chart's LATEST bucket, so the header has to name
 *  it — "ALL-TIME" over one day's numbers was the bug this replaced. */
const bucketScope = (b: Bucket, gran: string) => {
  if (gran === 'M') return b.iso0.slice(0, 7);
  if (gran === 'W') {
    const d0 = new Date(b.iso0 + 'T00:00:00Z');
    const daysSinceMon = (d0.getUTCDay() + 6) % 7;
    d0.setUTCDate(d0.getUTCDate() - daysSinceMon);
    return `WK ${mmdd(d0.toISOString().slice(0, 10))}`;
  }
  return mmdd(b.iso0);
};
/** ≤5 axis ticks across a bucket array (deduped — short windows repeat indexes). */
const axisOf = (arr: Bucket[], gran: string): { label: string; left: string }[] => {
  const n = arr.length;
  if (n === 0) return [];
  if (n < 2) return [{ label: bucketLabel(arr[0], gran), left: '50%' }];
  const idx = [...new Set([0, Math.floor((n - 1) * 0.25), Math.floor((n - 1) * 0.5), Math.floor((n - 1) * 0.75), n - 1])];
  return idx.map((i) => ({ label: bucketLabel(arr[i], gran), left: ((i / (n - 1)) * 100).toFixed(1) + '%' }));
};

const f = fmtVolUsd;
const H = 150,
  W = 1000,
  HC = 260;
const volScopeNote = "USD-stable quote leg of each landed swap · today's bucket is partial";
const noTip = (): null => null;
const dayTotal = (series: SeriesDef[], x: DailyVolume) => series.reduce((a, s) => a + s.val(x), 0);
const bSum = (b: Bucket, fn: (x: DailyVolume) => number) => b.days.reduce((a, x) => a + fn(x), 0);
const existsOn = (s: SeriesDef, x: DailyVolume) => !s.since || x.utcDay >= s.since;
const tipLeft = (i: number, n: number) => Math.max(9, Math.min(88, ((i + 0.5) / n) * 100)).toFixed(1);
const guideLeft = (i: number, n: number) => (n > 1 ? (i / (n - 1)) * 100 : 0).toFixed(1);
const dateOf = (x: DailyVolume) => x.utcDay + (x.partial ? ' (today, partial)' : '');
const fMON = (m: number) => (m >= 1000 ? (m / 1000).toFixed(1) + 'K' : Math.round(m).toLocaleString()) + ' MON';
const brushOf = (days: DailyVolume[], tot: number[], max: number, s: number, e: number) => {
  const n = days.length;
  return {
    bars: tot.map((t, i) => ({ h: Math.max(4, (t / max) * 100).toFixed(1), color: i >= s && i <= e ? 'var(--accent)' : 'var(--faint2)' })),
    left: (n > 1 ? (s / (n - 1)) * 100 : 0).toFixed(2),
    width: Math.max(1.5, n > 1 ? ((e - s) / (n - 1)) * 100 : 100).toFixed(2),
    start: mmdd(days[s].utcDay),
    end: mmdd(days[e].utcDay) + (days[e].partial ? ' · now' : ''),
  };
};

interface Bar {
  op: number;
  segs: { h: string; color: string }[];
}
type Row = { name: string; color: string };
type DailyTip = { left: string; date: string; total: string; rows: (Row & { val: string })[] };
type BurnTip = DailyTip & { mon: number };
type CumTip = { left: string; guide: string; date: string; cum: string; day: string; rows: (Row & { cum: string })[] };
type MsTip = { left: string; guide: string; date: string; rows: (Row & { pct: string; val: string })[] };

function Tip<T>({
  h,
  chart,
  at,
  children,
}: {
  h: HoverStore;
  chart: string;
  at: (i: number) => T | null;
  children: (t: T) => React.ReactNode;
}) {
  const i = useHoverSel(h, (get) => get(chart));
  const t = i < 0 ? null : at(i);
  return t ? children(t) : null;
}

const BarCol = memo(function BarCol({ h, chart, i, n, bar }: { h: HoverStore; chart: string; i: number; n: number; bar: Bar }) {
  const on = useHoverSel(h, (get) => Math.min(get(chart), n - 1) === i);
  return (
    <div
      onMouseEnter={() => h.set({ c: chart, i })}
      style={{
        display: 'flex',
        flexDirection: 'column-reverse',
        justifyContent: 'flex-start',
        alignSelf: 'stretch',
        flex: 1,
        gap: 1,
        opacity: bar.op,
        background: on ? 'var(--accent-dim)' : 'transparent',
      }}
    >
      {bar.segs.map((s, j) => (
        <div key={j} style={{ height: `${s.h}px`, background: s.color }} />
      ))}
    </div>
  );
});

const HoverBars = memo(function HoverBars({ h, chart, bars, burn }: { h: HoverStore; chart: string; bars: Bar[]; burn?: boolean }) {
  return (
    <div
      data-burn-bars={burn ? '' : undefined}
      onMouseLeave={h.leave}
      style={{ display: 'flex', alignItems: 'flex-end', gap: 1.5, height: 150, paddingLeft: 42, borderBottom: `1px solid ${C.line}` }}
    >
      {bars.map((b, i) => (
        <BarCol key={i} h={h} chart={chart} i={i} n={bars.length} bar={b} />
      ))}
    </div>
  );
});

export function VolumeTab() {
  const d = useDashboard();
  // transient hover — local (never persisted); brush window lives in the store
  // so it survives tab switches (design keeps it in global state too).
  const { mobile } = useViewport();
  const hv = useHoverStore();
  // legend toggles — venues hidden from a chart's stacks (per chart, keyed by
  // venue id). The tables keep EVERY venue as the toggle surface; totals stay
  // full-window so the table remains the reference while the chart filters.
  const [hiddenVol, setHiddenVol] = useState<ReadonlySet<string>>(new Set());
  const [hiddenBurn, setHiddenBurn] = useState<ReadonlySet<string>>(new Set());
  const toggleIn = (set: ReadonlySet<string>, id: string): Set<string> => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };
  const brushRef = useRef<HTMLDivElement | null>(null);
  const burnBrushRef = useRef<HTMLDivElement | null>(null);
  // active drag's window-listener cleanup — run on unmount so a mid-drag tab
  // switch can't leak window listeners.
  const dragCleanup = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      dragCleanup.current?.();
    },
    [],
  );

  const allDays = d.volume;
  const nAll = allDays.length;

  // Until a brush is dragged both bar charts open on the trailing six months,
  // re-derived each render so the window follows the newest day (see
  // lib/volume-window). Shorter histories fall back to the full range.
  const defaultStart = Math.min(defaultWindowStart(allDays), Math.max(0, nAll - 1 - MIN_WIN));

  /** DAILY window (design volWin): the hand-drawn brush window, else the
   *  default trailing window. Ranges are per-chart now — there is no
   *  page-level preset. */
  const winDaily = (): [number, number] => {
    const n = nAll;
    if (n <= 1) return [0, Math.max(0, n - 1)];
    if (d.volStart != null && d.volEnd != null && n >= MIN_WIN + 1) {
      const s = Math.max(0, Math.min(n - 1 - MIN_WIN, d.volStart));
      return [s, Math.max(s + MIN_WIN, Math.min(n - 1, d.volEnd))];
    }
    return [defaultStart, n - 1];
  };
  const [wS, wE] = winDaily();

  /** BURN chart's brush window — same shape as the daily brush but its own
   *  independent indexes (burnStart/burnEnd; null ⇒ default trailing window). */
  const winBurn = (): [number, number] => {
    const n = nAll;
    if (n <= 1) return [0, Math.max(0, n - 1)];
    if (d.burnStart != null && d.burnEnd != null && n >= MIN_WIN + 1) {
      const s = Math.max(0, Math.min(n - 1 - MIN_WIN, d.burnStart));
      return [s, Math.max(s + MIN_WIN, Math.min(n - 1, d.burnEnd))];
    }
    return [defaultStart, n - 1];
  };
  const [bWS, bWE] = winBurn();

  /** every other chart's window: from→to ISO bounds over the full history
   *  (design isoWin). Null bound = open ⇒ that side of the full range; an
   *  inverted pair collapses to a single day rather than inverting. */
  const isoWin = (from: string | null, to: string | null): [number, number] => {
    let s = 0,
      e = nAll - 1;
    if (from) {
      const i = allDays.findIndex((x) => x.utcDay >= from);
      if (i >= 0) s = i;
    }
    if (to) {
      for (let i = nAll - 1; i >= 0; i--) {
        if (allDays[i].utcDay <= to) {
          e = i;
          break;
        }
      }
    }
    if (e < s) e = s;
    return [s, e];
  };
  const [cS, cE] = isoWin(d.cumFrom, d.cumTo);
  const [mS, mE] = isoWin(d.msFrom, d.msTo);
  const [kS, kE] = isoWin(d.brkFrom, d.brkTo);

  // per-chart from→to inputs (design dcSet): clearing a bound re-opens it to
  // the full range; the ↺ reset clears both.
  const dcSet = (k: 'cumFrom' | 'cumTo' | 'msFrom' | 'msTo' | 'brkFrom' | 'brkTo') => (e: React.ChangeEvent<HTMLInputElement>) => {
    d.set(k, e.target.value || null);
    hv.set(null);
  };
  const dcReset = (fk: 'cumFrom' | 'msFrom' | 'brkFrom', tk: 'cumTo' | 'msTo' | 'brkTo') => () => {
    d.set(fk, null);
    d.set(tk, null);
    hv.set(null);
  };

  // ── brush interactions (design brushDrag): edge-grab resizes, inside-grab
  // pans, outside-click re-centers then pans from the NEW window. Shared by
  // both bar-chart brushes — parameterized by (element, current window, apply
  // callback), so the daily and burn brushes are the same code with different
  // state. Redundant state writes during a drag are suppressed (apply only
  // when the indexes actually change).
  const brushDrag = (e: React.PointerEvent, el: HTMLDivElement | null, win: [number, number], apply: (s: number, en: number) => void) => {
    if (!el || nAll < MIN_WIN + 1) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    const n = nAll;
    const [s0, e0] = win;
    const fr = (e.clientX - r.left) / r.width;
    const fs = s0 / (n - 1),
      fe = e0 / (n - 1);
    const grab = Math.max(0.02, 9 / r.width); // ~9px edge-handle tolerance
    let mode: 'move' | 'l' | 'r' = 'move';
    let ds = s0,
      de = e0;
    if (Math.abs(fr - fs) < grab) mode = 'l';
    else if (Math.abs(fr - fe) < grab) mode = 'r';
    else if (fr < fs || fr > fe) {
      // jump: re-center the window at the click, then pan from the NEW window
      // (not stale state — avoids a jump on the first move).
      const w = e0 - s0,
        half = Math.round(w / 2);
      const c = Math.round(fr * (n - 1));
      ds = Math.max(0, Math.min(n - 1 - w, c - half));
      de = ds + w;
      apply(ds, de);
    }
    const drag = { mode, fr0: fr, s0: ds, e0: de };
    let cur: [number, number] = [ds, de];
    const mv = (ev: PointerEvent) => {
      const f = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
      const di = Math.round((f - drag.fr0) * (n - 1));
      let s = drag.s0,
        en = drag.e0;
      if (drag.mode === 'move') {
        const w = drag.e0 - drag.s0;
        s = Math.max(0, Math.min(n - 1 - w, drag.s0 + di));
        en = s + w;
      } else if (drag.mode === 'l') {
        s = Math.max(0, Math.min(drag.e0 - MIN_WIN, drag.s0 + di));
      } else {
        en = Math.max(drag.s0 + MIN_WIN, Math.min(n - 1, drag.e0 + di));
      }
      if (s !== cur[0] || en !== cur[1]) {
        cur = [s, en];
        apply(s, en);
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      dragCleanup.current = null;
    };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    dragCleanup.current = up;
  };
  const brushDown = (e: React.PointerEvent) =>
    brushDrag(e, brushRef.current, winDaily(), (s, en) => {
      d.set('volStart', s);
      d.set('volEnd', en);
      hv.set(null);
    });
  const burnBrushDown = (e: React.PointerEvent) =>
    brushDrag(e, burnBrushRef.current, winBurn(), (s, en) => {
      d.set('burnStart', s);
      d.set('burnEnd', en);
      hv.set(null);
    });

  const series = useMemo<SeriesDef[]>(
    () =>
      d.displayVenues.map((v) => ({
        id: v.id,
        name: v.name,
        color: venueColor(v, d.theme),
        val: (x) => x.byVenue[v.id]?.usd ?? 0,
        swaps: (x) => x.byVenue[v.id]?.swaps ?? 0,
        since: v.sinceUtc,
      })),
    [d.displayVenues, d.theme],
  );
  const bare = nAll === 0 || series.length === 0;

  const kpi = useMemo(() => {
    if (bare) {
      return {
        kAll: f(0),
        k7: f(0),
        k7chg: '▲ 0%',
        k7css: C.green,
        kSwaps: '0',
        kPeak: f(0),
        kPeakDay: '—',
        kToday: f(0),
        kTodayChg: '▲ 0%',
        kTodaycss: C.green,
        since: '—',
        aTot: [] as number[],
        aMax: 1,
      };
    }
    const nd = nAll;
    const aTot = allDays.map((x) => dayTotal(series, x));
    // trailing 7 CALENDAR days anchored on the latest day, not the last 7 recorded rows (those skip dormant days)
    const anchor = allDays[nd - 1].utcDay;
    const dayAgo = (n: number) => new Date(new Date(anchor + 'T00:00:00Z').getTime() - n * 86_400_000).toISOString().slice(0, 10);
    const c7 = dayAgo(7),
      c14 = dayAgo(14);
    const last7 = allDays.filter((x) => x.utcDay > c7 && x.utcDay <= anchor).reduce((a, x) => a + dayTotal(series, x), 0);
    const prev7 = allDays.filter((x) => x.utcDay > c14 && x.utcDay <= c7).reduce((a, x) => a + dayTotal(series, x), 0);
    const chg7 = prev7 > 0 ? ((last7 - prev7) / prev7) * 100 : null;
    let peakV = -1,
      peakDay = '';
    allDays.forEach((x, i) => {
      if (aTot[i] > peakV) {
        peakV = aTot[i];
        peakDay = mmdd(x.utcDay);
      }
    });
    const todayT = aTot[nd - 1],
      prevT = aTot[nd - 2];
    const todayChg = prevT ? ((todayT - prevT) / prevT) * 100 : null;
    const firstDays = series.flatMap((s) => allDays.find((x) => s.val(x) > 0)?.utcDay ?? []).sort();
    return {
      kAll: f(aTot.reduce((a, t) => a + t, 0)),
      k7: f(last7),
      k7chg: chg7 == null ? (last7 > 0 ? '▲ ∞%' : '▲ 0%') : (chg7 >= 0 ? '▲ ' : '▼ ') + Math.abs(chg7).toFixed(0) + '%',
      k7css: chg7 == null ? (last7 > 0 ? C.green : C.faint2) : chg7 >= 0 ? C.green : C.red,
      kSwaps: allDays.reduce((a, x) => a + series.reduce((b, s) => b + s.swaps(x), 0), 0).toLocaleString(),
      kPeak: f(peakV),
      kPeakDay: peakDay,
      kToday: f(todayT),
      kTodayChg: todayChg == null ? (todayT > 0 ? '▲ ∞%' : '▲ 0%') : (todayChg >= 0 ? '▲ ' : '▼ ') + Math.abs(todayChg).toFixed(0) + '%',
      kTodaycss: todayChg == null ? (todayT > 0 ? C.green : C.faint2) : todayChg >= 0 ? C.green : C.red,
      since: firstDays[0] ?? '—',
      aTot,
      aMax: maxOf(aTot) || 1,
    };
  }, [bare, allDays, series]);

  const brush = useMemo(() => {
    if (bare)
      return { brushBars: [] as { h: string; color: string }[], brushLeft: '0', brushWidth: '100', brushStartLbl: '—', brushEndLbl: '—' };
    const bx = brushOf(allDays, kpi.aTot, kpi.aMax, wS, wE);
    return { brushBars: bx.bars, brushLeft: bx.left, brushWidth: bx.width, brushStartLbl: bx.start, brushEndLbl: bx.end };
  }, [bare, allDays, kpi, wS, wE]);

  const daily = useMemo(() => {
    if (bare) {
      return {
        volBars: [] as Bar[],
        volMaxLabel: f(0),
        volMidLabel: f(0),
        volAxis: [] as { label: string; left: string }[],
        legRows: series.map((s) => ({ id: s.id, name: s.name, color: s.color, vol: f(0), share: '0.0%', hidden: false })),
        legTotal: f(0),
        rangeLabel: '—',
        volScopeSpan: '',
        dailyTipAt: noTip as (i: number) => DailyTip | null,
      };
    }
    const wDays = allDays.slice(wS, wE + 1);
    const volShown = series.filter((s) => !hiddenVol.has(s.id));
    const shownTotal = (x: DailyVolume) => volShown.reduce((a, s) => a + s.val(x), 0);
    const dB = bucketDays(wDays, d.volGran);
    const ndB = dB.length;
    const maxT = maxOf(dB.map((b) => bSum(b, shownTotal))) || 1;
    const volScope = dB[ndB - 1];
    const winEndDay = volScope.isoEnd;
    const totals = series
      .filter((s) => !s.since || s.since <= winEndDay)
      .map((s) => ({ id: s.id, name: s.name, color: s.color, tot: bSum(volScope, s.val) }));
    const winTot = totals.reduce((a, t) => a + t.tot, 0);
    const share = (x: number) => (winTot ? (x / winTot) * 100 : 0).toFixed(1) + '%';
    return {
      volBars: dB.map((b) => ({
        op: b.partial ? 0.5 : 1,
        segs: volShown.map((s) => ({ h: ((bSum(b, s.val) / maxT) * H).toFixed(1), color: s.color })),
      })),
      volMaxLabel: f(maxT),
      volMidLabel: f(maxT / 2),
      volAxis: axisOf(dB, d.volGran),
      legRows: totals.map((t) => ({
        id: t.id,
        name: t.name,
        color: t.color,
        vol: f(t.tot),
        share: share(t.tot),
        hidden: hiddenVol.has(t.id),
      })),
      legTotal: f(winTot),
      rangeLabel: bucketScope(volScope, d.volGran),
      volScopeSpan: bucketDate(volScope),
      dailyTipAt: (i: number): DailyTip => {
        const hi = Math.min(i, ndB - 1),
          b = dB[hi];
        return {
          left: tipLeft(hi, ndB),
          date: bucketDate(b),
          total: f(bSum(b, shownTotal)),
          rows: volShown
            .filter((s) => !s.since || b.isoEnd >= s.since)
            .map((s) => ({ name: s.name, color: s.color, val: f(bSum(b, s.val)) })),
        };
      },
    };
  }, [bare, allDays, series, wS, wE, d.volGran, hiddenVol]);

  const cum = useMemo(() => {
    if (bare)
      return {
        cumLine: '',
        cumArea: '',
        cumVenueLines: [] as { color: string; path: string }[],
        cumSigma: f(0),
        ndCum: 0,
        cumTipAt: noTip as (i: number) => CumTip | null,
      };
    const cDays = allDays.slice(cS, cE + 1);
    const ncd = cDays.length;
    const cTot = cDays.map((x) => dayTotal(series, x));
    const xAt = (i: number) => (ncd > 1 ? (i / (ncd - 1)) * W : 0);
    let sum = 0;
    const pts = cDays.map((_, i) => {
      sum += cTot[i];
      return [xAt(i), sum];
    });
    const total = sum;
    const cy = (y: number) => (total ? HC - (y / total) * HC : HC);
    const cumLine = pathOf(pts.map((p) => [p[0], cy(p[1])]));
    const cumVenueLines = series.flatMap((s) => {
      let c2 = 0;
      const vpts: number[][] = [];
      cDays.forEach((x, i) => {
        if (!existsOn(s, x)) return; // no flat fabricated-zero segment before the venue was live
        c2 += s.val(x);
        vpts.push([xAt(i), cy(c2)]);
      });
      return vpts.length > 1 && c2 > 0 ? [{ color: s.color, path: pathOf(vpts) }] : [];
    });
    return {
      cumLine,
      cumArea: cumLine + ' L' + W + ',' + HC + ' L0,' + HC + ' Z',
      cumVenueLines,
      cumSigma: f(total),
      ndCum: ncd,
      cumTipAt: (i: number): CumTip => {
        const hi = Math.min(i, ncd - 1),
          x = cDays[hi];
        let c2 = 0;
        for (let k = 0; k <= hi; k++) c2 += cTot[k];
        const rows = series
          .filter((s) => existsOn(s, x))
          .map((s) => {
            let cv = 0;
            for (let k = 0; k <= hi; k++) if (existsOn(s, cDays[k])) cv += s.val(cDays[k]);
            return { name: s.name, color: s.color, cum: f(cv) };
          })
          .filter((r) => r.cum !== f(0));
        return { left: tipLeft(hi, ncd), guide: guideLeft(hi, ncd), date: dateOf(x), cum: f(c2), day: f(cTot[hi]), rows };
      },
    };
  }, [bare, allDays, series, cS, cE]);

  const ms = useMemo(() => {
    const msLabelColor = (bandColor: string) => (d.theme === 'light' ? 'rgb(252,251,248)' : bandColor);
    if (bare) {
      return {
        msBands: [] as { path: string; color: string }[],
        msTopName: '—',
        msTopPct: '0.0%',
        msTopColor: msLabelColor(C.faint2),
        msBotName: '—',
        msBotPct: '0.0%',
        msBotColor: msLabelColor(C.faint2),
        ndMs: 0,
        msTipAt: noTip as (i: number) => MsTip | null,
      };
    }
    const mDays = allDays.slice(mS, mE + 1);
    const nmd = mDays.length;
    const mTot = mDays.map((x) => dayTotal(series, x));
    const xAt = (i: number) => (nmd > 1 ? (i / (nmd - 1)) * W : 0);
    const bands = series.map(() => ({ top: [] as number[][], bot: [] as number[][] }));
    mDays.forEach((x, i) => {
      const t = mTot[i] || 1;
      let below = 0;
      for (let k = 0; k < series.length; k++) {
        const fr = series[k].val(x) / t;
        bands[k].bot.push([xAt(i), HC * (1 - below)]);
        bands[k].top.push([xAt(i), HC * (1 - below - fr)]);
        below += fr;
      }
    });
    const mLast = mDays[nmd - 1];
    const lt = mTot[nmd - 1] || 1;
    const top = series[series.length - 1],
      bot = series[0];
    return {
      msBands: series.map((s, k) => ({ path: pathOf(bands[k].top) + ' L' + segs(bands[k].bot.slice().reverse()) + ' Z', color: s.color })),
      msTopName: top.name,
      msTopPct: ((top.val(mLast) / lt) * 100).toFixed(1) + '%',
      msTopColor: msLabelColor(top.color),
      msBotName: bot.name,
      msBotPct: ((bot.val(mLast) / lt) * 100).toFixed(1) + '%',
      msBotColor: msLabelColor(bot.color),
      ndMs: nmd,
      msTipAt: (i: number): MsTip => {
        const hi = Math.min(i, nmd - 1),
          x = mDays[hi],
          t = mTot[hi] || 1;
        return {
          left: tipLeft(hi, nmd),
          guide: guideLeft(hi, nmd),
          date: dateOf(x),
          rows: series
            .filter((s) => existsOn(s, x))
            .map((s) => ({ name: s.name, color: s.color, pct: ((s.val(x) / t) * 100).toFixed(1) + '%', val: f(s.val(x)) })),
        };
      },
    };
  }, [bare, allDays, series, mS, mE, d.theme]);

  const brk = useMemo(() => {
    if (bare)
      return {
        brk: [] as {
          name: string;
          color: string;
          vol: string;
          share: string;
          shareW: string;
          swaps: string;
          peakV: string;
          peakDay: string;
          first: string;
        }[],
        brkTotalVol: f(0),
        brkTotalSwaps: '0',
        brkLabel: 'ALL-TIME',
      };
    const kDays = allDays.slice(kS, kE + 1);
    const brkEndDay = kDays[kDays.length - 1]?.utcDay ?? '';
    const brkSeries = series.filter((s) => !s.since || s.since <= brkEndDay);
    const brkTots = brkSeries.map((s) => kDays.reduce((a, x) => a + s.val(x), 0));
    const kTot = brkTots.reduce((a, b) => a + b, 0);
    const brkSwaps = brkSeries.map((s) => kDays.reduce((a, x) => a + s.swaps(x), 0));
    return {
      brk: brkSeries.map((s, k) => {
        const tot = brkTots[k];
        let pv = -1,
          pd = '';
        kDays.forEach((x) => {
          const v = s.val(x);
          if (v > pv) {
            pv = v;
            pd = mmdd(x.utcDay);
          }
        });
        return {
          name: s.name,
          color: s.color,
          vol: f(tot),
          share: (kTot ? (tot / kTot) * 100 : 0).toFixed(1) + '%',
          shareW: (kTot ? (tot / kTot) * 100 : 0).toFixed(1),
          swaps: brkSwaps[k].toLocaleString(),
          peakV: f(pv),
          peakDay: pd,
          first: kDays.find((x) => s.val(x) > 0)?.utcDay ?? '—',
        };
      }),
      brkTotalVol: f(kTot),
      brkTotalSwaps: brkSwaps.reduce((a, b) => a + b, 0).toLocaleString(),
      brkLabel: kS === 0 && kE === nAll - 1 ? 'ALL-TIME' : 'WINDOW',
    };
  }, [bare, allDays, series, kS, kE]);

  const gas = useMemo(() => {
    const days = d.gas?.days ?? [];
    const gasByDay = new Map(days.map((g) => [g.utcDay, g.byVenue]));
    const gasVenueIds = new Set<string>();
    for (const g of days) for (const vid of Object.keys(g.byVenue)) gasVenueIds.add(vid);
    const burnSeries = series.filter((s) => gasVenueIds.has(s.id));
    const gVal = (utc: string, vid: string) => gasByDay.get(utc)?.[vid]?.mon ?? 0;
    const bAllTot = allDays.map((x) => burnSeries.reduce((a, s) => a + gVal(x.utcDay, s.id), 0));
    const exactFrom = d.gas?.exactFromUtc;
    const brushCut = allDays.length ? exactFromAt(bucketDays(allDays, 'D'), exactFrom) : null;
    return {
      burnSeries,
      gVal,
      bAllTot,
      bAllMax: maxOf(bAllTot) || 1,
      approxIn: burnApprox(d.gas ? { ...d.gas, days } : null),
      exactFrom,
      burnBrushCut: brushCut == null ? null : (brushCut / allDays.length).toFixed(4),
      burnLegend: exactFrom ? `exact from ${exactFrom} · ≈ estimated earlier` : '',
      gTxs: (utc: string, vid: string) => gasByDay.get(utc)?.[vid]?.txs ?? 0,
    };
  }, [allDays, series, d.gas]);

  const burn = useMemo(() => {
    if (bare) {
      return {
        hasBurn: false,
        burnBars: [] as Bar[],
        burnAxis: [] as { label: string; left: string }[],
        burnMaxLabel: '0 MON',
        burnMidLabel: '0 MON',
        burnTipAt: noTip as (i: number) => BurnTip | null,
        burnRows: [] as { id: string; name: string; color: string; burn: string; updates: string; hidden: boolean }[],
        burnTotal: '0 MON',
        burnUpdatesTotal: '0',
        burnColHdr: 'BURN',
        burnPerM: '0',
        burnScopeSpan: '',
        burnCut: null as null | { at: string; tag: string; flip: boolean },
        burnLegend: '',
        burnBrushBars: [] as { h: string; color: string }[],
        burnBrushLeft: '0',
        burnBrushWidth: '100',
        burnBrushStartLbl: '—',
        burnBrushEndLbl: '—',
        burnBrushCut: null as null | string,
      };
    }
    const { burnSeries, gVal, gTxs, approxIn, exactFrom, burnBrushCut, burnLegend } = gas;
    const bB = bucketDays(allDays.slice(bWS, bWE + 1), d.burnGran);
    const nbB = bB.length;
    const burnShown = burnSeries.filter((s) => !hiddenBurn.has(s.id));
    const bGas = (b: Bucket, vid: string) => bSum(b, (x) => gVal(x.utcDay, vid));
    const bTot = bB.map((b) => burnShown.reduce((a, s) => a + bGas(b, s.id), 0));
    const bMax = maxOf(bTot) || 1;
    // the cutover divider: drawn only while the window holds days on both
    // sides of it. Its tag sits on the side with more room.
    const cut = exactFromAt(bB, exactFrom);
    const burnCut = cut == null || !exactFrom ? null : { at: (cut / nbB).toFixed(4), tag: exactTag(exactFrom), flip: cut / nbB > 0.5 };
    const burnScope = bB[nbB - 1];
    const burnTotal = burnSeries.reduce((a, s) => a + bSum(burnScope, (x) => gVal(x.utcDay, s.id)), 0);
    const burnTotalApprox = burnSeries.some((s) => approxIn(burnScope, s.id));
    // the denominator MUST follow the numerator's scope, or one day's burn is divided by a whole window's volume
    const bVol = bSum(burnScope, (x) => dayTotal(series, x));
    const bx = brushOf(allDays, gas.bAllTot, gas.bAllMax, bWS, bWE);
    return {
      hasBurn: burnSeries.length > 0,
      burnBars: bB.map((b) => ({
        op: b.partial ? 0.5 : 1,
        segs: burnShown.filter((s) => bGas(b, s.id) > 0).map((s) => ({ h: ((bGas(b, s.id) / bMax) * H).toFixed(1), color: s.color })),
      })),
      burnAxis: axisOf(bB, d.burnGran),
      burnMaxLabel: fMON(bMax),
      burnMidLabel: fMON(bMax / 2),
      burnTipAt: (i: number): BurnTip => {
        const hi = Math.min(i, nbB - 1),
          b = bB[hi];
        const rows = burnShown.filter((s) => bGas(b, s.id) > 0).map((s) => ({ s, approx: approxIn(b, s.id) }));
        return {
          left: tipLeft(hi, nbB),
          date: bucketDate(b),
          rows: rows.map(({ s, approx }) => ({
            name: s.name,
            color: s.color,
            val: (approx ? '≈' : '') + bGas(b, s.id).toFixed(1) + ' MON',
          })),
          total: (rows.some((r) => r.approx) ? '≈' : '') + Math.round(bTot[hi]).toLocaleString() + ' MON',
          mon: bTot[hi],
        };
      },
      burnRows: burnSeries.map((s) => {
        const tot = bSum(burnScope, (x) => gVal(x.utcDay, s.id));
        const ups = bSum(burnScope, (x) => gTxs(x.utcDay, s.id));
        return {
          id: s.id,
          name: s.name,
          color: s.color,
          burn: (approxIn(burnScope, s.id) ? '≈' : '') + fMON(tot),
          updates: ups.toLocaleString(),
          hidden: hiddenBurn.has(s.id),
        };
      }),
      burnTotal: (burnTotalApprox ? '≈' : '') + fMON(burnTotal),
      burnUpdatesTotal: burnSeries.reduce((a, s) => a + bSum(burnScope, (x) => gTxs(x.utcDay, s.id)), 0).toLocaleString(),
      burnColHdr: `${bucketScope(burnScope, d.burnGran)} BURN`,
      burnPerM: bVol > 0 ? (burnTotal / (bVol / 1e6)).toFixed(1) : '0',
      burnScopeSpan: bucketDate(burnScope),
      burnCut,
      burnLegend,
      burnBrushBars: bx.bars,
      burnBrushLeft: bx.left,
      burnBrushWidth: bx.width,
      burnBrushStartLbl: bx.start,
      burnBrushEndLbl: bx.end,
      burnBrushCut,
    };
  }, [bare, allDays, series, gas, bWS, bWE, d.burnGran, hiddenBurn]);

  const vm = useMemo(() => ({ ...kpi, ...brush, ...daily, ...cum, ...ms, ...brk, ...burn }), [kpi, brush, daily, cum, ms, brk, burn]);
  const monUsd = d.state?.monUsd ?? 0;

  const svgMove = (chart: 'cum' | 'ms', n: number) => (e: React.MouseEvent) => {
    if (n) hv.track(chart, e.currentTarget, e.clientX, n);
  };

  // shared tooltip chrome (theme overlay bg, bordered, never intercepts the mouse)
  const tipBox: React.CSSProperties = {
    position: 'absolute',
    transform: 'translateX(-50%)',
    background: C.overlay,
    border: `1px solid ${C.line}`,
    padding: '8px 10px',
    zIndex: 10,
    pointerEvents: 'none',
  };

  // ── per-chart header controls (design: title left, controls right; gran
  // pills BEFORE the dates on the two bar charts) ────────────────────────────
  const panelHdr: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    flexWrap: 'wrap',
    padding: '6px 12px',
    borderBottom: `1px solid ${C.line2}`,
    fontSize: 11,
    letterSpacing: '.03em',
  };
  const dateStyle: React.CSSProperties = {
    background: 'transparent',
    border: '1px solid var(--pill-border)',
    color: C.text2,
    fontFamily: 'inherit',
    fontSize: 9.5,
    padding: '2px 5px',
    borderRadius: 4,
  };
  const volMinIso = nAll ? allDays[0].utcDay : '';
  const volMaxIso = nAll ? allDays[nAll - 1].utcDay : '';
  const dateRange = (
    from: string,
    to: string,
    onFrom: (e: React.ChangeEvent<HTMLInputElement>) => void,
    onTo: (e: React.ChangeEvent<HTMLInputElement>) => void,
    onReset: () => void,
  ) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 9, color: C.faint2 }}>
      <input type="date" value={from} min={volMinIso} max={volMaxIso} onChange={onFrom} style={dateStyle} />
      <span>→</span>
      <input type="date" value={to} min={volMinIso} max={volMaxIso} onChange={onTo} style={dateStyle} />
      <button type="button" className="reset-pill" title="Reset to full range" onClick={onReset}>
        ↺
      </button>
    </div>
  );
  const granPills = (key: 'volGran' | 'burnGran') => (
    <div style={{ display: 'flex', gap: 3 }}>
      {GRANS.map((g) => (
        <button
          key={g}
          type="button"
          aria-pressed={d[key] === g}
          onClick={() => {
            d.set(key, g);
            hv.set(null);
          }}
          style={pill(d[key] === g, true)}
        >
          {g}
        </button>
      ))}
    </div>
  );
  const isoAt = (i: number) => (nAll ? allDays[Math.max(0, Math.min(nAll - 1, i))].utcDay : '');

  return (
    <div>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 10,
          padding: '18px 18px 14px',
        }}
      >
        <div>
          <div style={{ fontSize: 14, fontWeight: 600, letterSpacing: '.06em', color: C.text }}>PROPAMM VOLUME</div>
          <div style={{ fontSize: 11, color: C.dim3, marginTop: 6, lineHeight: 1.55, maxWidth: 760 }}>
            All-time daily notional traded on tracked propAMM venues, split by venue. Volume is the USD-stable quote leg of each landed
            swap; buckets are UTC days and today's bucket is partial.
          </div>
        </div>
      </div>

      {/* KPI row */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: mobile ? 'repeat(2, 1fr)' : 'repeat(5,1fr)',
          gap: 0,
          border: `1px solid ${C.line}`,
          margin: '0 18px 14px',
        }}
      >
        <div style={{ padding: '14px 16px', borderRight: `1px solid ${C.line2}` }}>
          <div style={{ fontSize: 9, color: C.faint2, letterSpacing: '.06em' }}>ALL-TIME VOLUME</div>
          <div style={{ fontSize: 22, fontWeight: 600, marginTop: 8, color: C.text }}>{vm.kAll}</div>
          <div style={{ fontSize: 10, color: C.faint2, marginTop: 6 }}>since {vm.since}</div>
        </div>
        <div style={{ padding: '14px 16px', borderRight: `1px solid ${C.line2}` }}>
          <div style={{ fontSize: 9, color: C.faint2, letterSpacing: '.06em' }}>7D VOLUME</div>
          <div style={{ fontSize: 22, fontWeight: 600, marginTop: 8, color: C.text }}>{vm.k7}</div>
          <div style={{ fontSize: 10, marginTop: 6, color: vm.k7css }}>
            {vm.k7chg} <span style={{ color: C.faint2 }}>vs prior 7d</span>
          </div>
        </div>
        <div style={{ padding: '14px 16px', borderRight: `1px solid ${C.line2}` }}>
          <div style={{ fontSize: 9, color: C.faint2, letterSpacing: '.06em' }}>INDEXED SWAPS</div>
          <div style={{ fontSize: 22, fontWeight: 600, marginTop: 8, color: C.text }}>{vm.kSwaps}</div>
          <div
            style={{ fontSize: 10, color: C.faint2, marginTop: 6 }}
            title="On-chain swaps decoded forward + reconciled from retained fills, across tracked venues. Seeded history may carry volume but no per-swap count, so it isn't included here."
          >
            tracked venues · indexed
          </div>
        </div>
        <div style={{ padding: '14px 16px', borderRight: `1px solid ${C.line2}` }}>
          <div style={{ fontSize: 9, color: C.faint2, letterSpacing: '.06em' }}>PEAK DAY</div>
          <div style={{ fontSize: 22, fontWeight: 600, marginTop: 8, color: C.text }}>{vm.kPeak}</div>
          <div style={{ fontSize: 10, color: C.faint2, marginTop: 6 }}>{vm.kPeakDay}</div>
        </div>
        <div style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: 9, color: C.faint2, letterSpacing: '.06em' }}>TODAY (PARTIAL)</div>
          <div style={{ fontSize: 22, fontWeight: 600, marginTop: 8, color: C.text }}>{vm.kToday}</div>
          <div style={{ fontSize: 10, marginTop: 6, color: vm.kTodaycss }}>
            {vm.kTodayChg} <span style={{ color: C.faint2 }}>vs prev day</span>
          </div>
        </div>
      </div>

      {/* DAILY_VOLUME */}
      <div style={{ position: 'relative', border: `1px solid ${C.line}`, background: C.panel, margin: '0 18px 14px' }}>
        <i
          style={{
            position: 'absolute',
            top: -1,
            left: -1,
            width: 8,
            height: 8,
            borderTop: `1px solid ${C.purple}`,
            borderLeft: `1px solid ${C.purple}`,
          }}
        />
        <i
          style={{
            position: 'absolute',
            bottom: -1,
            right: -1,
            width: 8,
            height: 8,
            borderBottom: `1px solid ${C.purple}`,
            borderRight: `1px solid ${C.purple}`,
          }}
        />
        <div style={panelHdr}>
          <div>
            <span style={{ color: C.purple }}>~</span> <span style={{ color: C.text, fontWeight: 600 }}>DAILY_VOLUME</span>{' '}
            <span style={{ color: C.faint }}>USD notional by venue · UTC buckets · {volScopeNote}</span>
          </div>
          {granPills('volGran')}
        </div>
        {/* flex row: the bars end where the summary column begins, so the newest
            (right-most) bars never render underneath it — no absolute overlay. */}
        <div
          style={{
            display: 'flex',
            flexDirection: mobile ? 'column' : 'row',
            alignItems: mobile ? 'stretch' : 'flex-start',
            gap: 14,
            padding: mobile ? '16px 12px 8px' : '16px 18px 8px',
          }}
        >
          <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
            <div style={{ position: 'absolute', top: -2, left: 0, fontSize: 8.5, color: C.faint2 }}>{vm.volMaxLabel}</div>
            <div style={{ position: 'absolute', top: 72, left: 0, fontSize: 8.5, color: C.faint2 }}>{vm.volMidLabel}</div>
            <HoverBars h={hv} chart="daily" bars={vm.volBars} />
            <Tip h={hv} chart="daily" at={vm.dailyTipAt}>
              {(t) => (
                <div style={{ ...tipBox, top: 12, left: `${t.left}%`, minWidth: 168 }}>
                  <div
                    style={{ fontSize: 9, color: C.faint2, letterSpacing: '.05em', paddingBottom: 5, borderBottom: `1px solid ${C.line2}` }}
                  >
                    {t.date}
                  </div>
                  {t.rows.map((r) => (
                    <div key={r.name} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.5, padding: '4px 0 0' }}>
                      <span style={{ width: 8, height: 8, borderRadius: 2, background: r.color, flex: 'none' }} />
                      <span style={{ color: C.text2 }}>{r.name}</span>
                      <span style={{ marginLeft: 'auto', color: C.text }}>{r.val}</span>
                    </div>
                  ))}
                  <div style={{ display: 'flex', fontSize: 10.5, paddingTop: 5, marginTop: 5, borderTop: `1px solid ${C.line2}` }}>
                    <span style={{ color: C.dim }}>TOTAL</span>
                    <span style={{ marginLeft: 'auto', color: C.text, fontWeight: 600 }}>{t.total}</span>
                  </div>
                </div>
              )}
            </Tip>
            <div style={{ position: 'relative', height: 14, marginTop: 4, marginLeft: 42 }}>
              {vm.volAxis.map((a, i) => (
                <div key={i} style={{ position: 'absolute', left: a.left, transform: 'translateX(-50%)', fontSize: 8.5, color: C.faint2 }}>
                  {a.label}
                </div>
              ))}
            </div>
            {/* timeline brush: full history minimap — drag inside to pan, edges to resize, click outside to jump */}
            <div
              ref={brushRef}
              onPointerDown={brushDown}
              style={{
                position: 'relative',
                height: 40,
                margin: '12px 2px 2px 42px',
                border: `1px solid ${C.line2}`,
                background: C.panel,
                cursor: 'grab',
                userSelect: 'none',
                touchAction: 'none',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  left: 3,
                  right: 3,
                  top: 3,
                  bottom: 3,
                  display: 'flex',
                  alignItems: 'flex-end',
                  gap: 1,
                  pointerEvents: 'none',
                }}
              >
                {vm.brushBars.map((b, i) => (
                  <div key={i} style={{ flex: 1, height: `${b.h}%`, background: b.color, opacity: 0.55 }} />
                ))}
              </div>
              <div
                style={{
                  position: 'absolute',
                  top: -1,
                  bottom: -1,
                  left: `${vm.brushLeft}%`,
                  width: `${vm.brushWidth}%`,
                  background: 'var(--accent-dim)',
                  border: '1px solid var(--accent-border)',
                  pointerEvents: 'none',
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    left: -3,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    width: 5,
                    height: 18,
                    background: 'var(--accent)',
                    borderRadius: 2,
                  }}
                />
                <div
                  style={{
                    position: 'absolute',
                    right: -3,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    width: 5,
                    height: 18,
                    background: 'var(--accent)',
                    borderRadius: 2,
                  }}
                />
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', margin: '4px 2px 0 42px', fontSize: 8.5, color: C.faint2 }}>
              <span>
                window: {vm.brushStartLbl} → {vm.brushEndLbl}
              </span>
              <span>drag to pan · edges to resize · click outside to jump</span>
            </div>
          </div>
          {/* summary table — a real column now (was an absolute overlay hiding the newest bars) */}
          <div
            style={{
              flex: 'none',
              width: mobile ? 'auto' : 248,
              background: C.overlay,
              border: `1px solid ${C.line}`,
              padding: '8px 10px',
            }}
          >
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 70px 44px',
                gap: '3px 8px',
                fontSize: 8.5,
                color: C.faint2,
                letterSpacing: '.05em',
                paddingBottom: 5,
                borderBottom: `1px solid ${C.line}`,
              }}
            >
              <div>VENUE</div>
              <div style={{ textAlign: 'right' }}>{vm.rangeLabel}</div>
              <div style={{ textAlign: 'right' }}>SHARE</div>
            </div>
            {vm.legRows.map((r) => (
              <button
                key={r.id}
                type="button"
                aria-pressed={!r.hidden}
                title={r.hidden ? 'show in chart' : 'hide from chart'}
                onClick={() => setHiddenVol((h) => toggleIn(h, r.id))}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 70px 44px',
                  gap: '3px 8px',
                  fontSize: 10.5,
                  padding: '4px 0',
                  alignItems: 'center',
                  width: '100%',
                  cursor: 'pointer',
                  opacity: r.hidden ? 0.4 : 1,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 2,
                      background: r.hidden ? 'transparent' : r.color,
                      border: `1px solid ${r.color}`,
                      flex: 'none',
                    }}
                  />
                  <span
                    title={r.name}
                    style={{
                      color: C.text2,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      minWidth: 0,
                      textDecoration: r.hidden ? 'line-through' : 'none',
                    }}
                  >
                    {r.name}
                  </span>
                </div>
                <div style={{ textAlign: 'right', color: C.text }}>{r.vol}</div>
                <div style={{ textAlign: 'right', color: C.dim }}>{r.share}</div>
              </button>
            ))}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 70px 44px',
                gap: '3px 8px',
                fontSize: 10.5,
                paddingTop: 6,
                marginTop: 3,
                borderTop: `1px solid ${C.line}`,
              }}
            >
              <div style={{ color: C.dim3 }}>TOTAL</div>
              <div style={{ textAlign: 'right', color: C.text, fontWeight: 600 }}>{vm.legTotal}</div>
              <div style={{ textAlign: 'right', color: C.dim }}>100%</div>
            </div>
            <div style={{ fontSize: 8.5, color: C.faint2, marginTop: 5, textAlign: 'right' }}>
              {vm.volScopeSpan} · click a venue to hide/show
            </div>
          </div>
        </div>
      </div>

      {/* QUOTE_UPDATE_BURN — its OWN from→to window + D/W/M granularity + x-axis,
          independent of DAILY_VOLUME. Rendered only once the server has a burn
          series for at least one venue. */}
      {vm.hasBurn && (
        <div style={{ position: 'relative', border: `1px solid ${C.line}`, background: C.panel, margin: '0 18px 14px' }}>
          <i
            style={{
              position: 'absolute',
              top: -1,
              left: -1,
              width: 8,
              height: 8,
              borderTop: `1px solid ${C.purple}`,
              borderLeft: `1px solid ${C.purple}`,
            }}
          />
          <i
            style={{
              position: 'absolute',
              bottom: -1,
              right: -1,
              width: 8,
              height: 8,
              borderBottom: `1px solid ${C.purple}`,
              borderRight: `1px solid ${C.purple}`,
            }}
          />
          <div style={panelHdr}>
            <div>
              <span style={{ color: C.purple }}>~</span> <span style={{ color: C.text, fontWeight: 600 }}>QUOTE_UPDATE_BURN</span>{' '}
              <span style={{ color: C.faint }}>gas burned keeping quotes fresh · MON · tracked venues</span>
            </div>
            {granPills('burnGran')}
          </div>
          <div
            style={{
              display: 'flex',
              flexDirection: mobile ? 'column' : 'row',
              alignItems: mobile ? 'stretch' : 'flex-start',
              gap: 14,
              padding: mobile ? '16px 12px 8px' : '16px 18px 8px',
            }}
          >
            <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
              <div style={{ position: 'absolute', top: -2, left: 0, fontSize: 8.5, color: C.faint2 }}>{vm.burnMaxLabel}</div>
              <div style={{ position: 'absolute', top: 72, left: 0, fontSize: 8.5, color: C.faint2 }}>{vm.burnMidLabel}</div>
              <HoverBars h={hv} chart="burn" bars={vm.burnBars} burn />
              {/* exact-gas cutover: a dashed rule through the bars. `at` is a
                  fraction of the bars; the arithmetic puts a bucket edge in the
                  middle of the 1.5px gap before that bucket. The tag rides the
                  top rail beside the max label and ends above y=12, where the
                  tooltip starts, so the two never overlap. */}
              {vm.burnCut && (
                <div
                  data-exact-from
                  style={{
                    position: 'absolute',
                    top: 0,
                    height: 150,
                    left: `calc(42px + (100% - 40.5px) * ${vm.burnCut.at} - 1.25px)`,
                    borderLeft: `1px dashed ${C.dim}`,
                    pointerEvents: 'none',
                  }}
                >
                  <span
                    style={{
                      position: 'absolute',
                      top: -2,
                      ...(vm.burnCut.flip ? { right: 4 } : { left: 4 }),
                      fontSize: 8.5,
                      lineHeight: '11px',
                      letterSpacing: '.06em',
                      whiteSpace: 'nowrap',
                      color: C.text3,
                      background: C.panel,
                      border: `1px solid ${C.line}`,
                      borderRadius: 2,
                      padding: '0 5px',
                    }}
                  >
                    {vm.burnCut.tag}
                  </span>
                </div>
              )}
              <Tip h={hv} chart="burn" at={vm.burnTipAt}>
                {(t) => (
                  <div data-burn-tip style={{ ...tipBox, top: 12, left: `${t.left}%`, minWidth: 180 }}>
                    <div
                      style={{
                        fontSize: 9,
                        color: C.faint2,
                        letterSpacing: '.05em',
                        paddingBottom: 5,
                        borderBottom: `1px solid ${C.line2}`,
                      }}
                    >
                      {t.date}
                    </div>
                    {t.rows.map((r) => (
                      <div key={r.name} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.5, padding: '4px 0 0' }}>
                        <span style={{ width: 8, height: 8, borderRadius: 2, background: r.color, flex: 'none' }} />
                        <span style={{ color: C.text2 }}>{r.name}</span>
                        <span style={{ marginLeft: 'auto', color: C.text }}>{r.val}</span>
                      </div>
                    ))}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'baseline',
                        fontSize: 10.5,
                        paddingTop: 5,
                        marginTop: 5,
                        borderTop: `1px solid ${C.line2}`,
                      }}
                    >
                      <span style={{ color: C.dim }}>TOTAL</span>
                      <span style={{ marginLeft: 'auto', color: C.text, fontWeight: 600 }}>{t.total}</span>
                      {monUsd > 0 && (
                        <span style={{ color: C.faint, fontSize: 9, marginLeft: 6 }}>{'~$' + (t.mon * monUsd).toFixed(0)}</span>
                      )}
                    </div>
                  </div>
                )}
              </Tip>
              <div style={{ position: 'relative', height: 14, marginTop: 4, marginLeft: 42 }}>
                {vm.burnAxis.map((a, i) => (
                  <div
                    key={i}
                    style={{ position: 'absolute', left: a.left, transform: 'translateX(-50%)', fontSize: 8.5, color: C.faint2 }}
                  >
                    {a.label}
                  </div>
                ))}
              </div>
              {/* burn timeline brush: full-history burn minimap, independent of the daily brush */}
              <div
                ref={burnBrushRef}
                onPointerDown={burnBrushDown}
                style={{
                  position: 'relative',
                  height: 40,
                  margin: '12px 2px 2px 42px',
                  border: `1px solid ${C.line2}`,
                  background: C.panel,
                  cursor: 'grab',
                  userSelect: 'none',
                  touchAction: 'none',
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    left: 3,
                    right: 3,
                    top: 3,
                    bottom: 3,
                    display: 'flex',
                    alignItems: 'flex-end',
                    gap: 1,
                    pointerEvents: 'none',
                  }}
                >
                  {vm.burnBrushBars.map((b, i) => (
                    <div key={i} style={{ flex: 1, height: `${b.h}%`, background: b.color, opacity: 0.55 }} />
                  ))}
                </div>
                {vm.burnBrushCut && (
                  <div
                    data-exact-from-brush
                    style={{
                      position: 'absolute',
                      top: 0,
                      bottom: 0,
                      left: `calc(3px + (100% - 5px) * ${vm.burnBrushCut} - 1px)`,
                      borderLeft: `1px dashed ${C.dim}`,
                      pointerEvents: 'none',
                    }}
                  />
                )}
                <div
                  style={{
                    position: 'absolute',
                    top: -1,
                    bottom: -1,
                    left: `${vm.burnBrushLeft}%`,
                    width: `${vm.burnBrushWidth}%`,
                    background: 'var(--accent-dim)',
                    border: '1px solid var(--accent-border)',
                    pointerEvents: 'none',
                  }}
                >
                  <div
                    style={{
                      position: 'absolute',
                      left: -3,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      width: 5,
                      height: 18,
                      background: 'var(--accent)',
                      borderRadius: 2,
                    }}
                  />
                  <div
                    style={{
                      position: 'absolute',
                      right: -3,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      width: 5,
                      height: 18,
                      background: 'var(--accent)',
                      borderRadius: 2,
                    }}
                  />
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', margin: '4px 2px 0 42px', fontSize: 8.5, color: C.faint2 }}>
                <span>
                  window: {vm.burnBrushStartLbl} → {vm.burnBrushEndLbl}
                </span>
                <span>drag to pan · edges to resize · click outside to jump</span>
              </div>
            </div>
            {/* summary column — VENUE / window burn / update-tx counts */}
            <div
              style={{
                flex: 'none',
                width: mobile ? 'auto' : 272,
                background: C.overlay,
                border: `1px solid ${C.line}`,
                padding: '8px 10px',
              }}
            >
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 84px 66px',
                  gap: '3px 8px',
                  fontSize: 8.5,
                  color: C.faint2,
                  letterSpacing: '.05em',
                  paddingBottom: 5,
                  borderBottom: `1px solid ${C.line}`,
                }}
              >
                <div>VENUE</div>
                <div style={{ textAlign: 'right' }}>{vm.burnColHdr}</div>
                <div style={{ textAlign: 'right' }}>UPDATES</div>
              </div>
              {vm.burnRows.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  aria-pressed={!r.hidden}
                  title={r.hidden ? 'show in chart' : 'hide from chart'}
                  onClick={() => setHiddenBurn((h) => toggleIn(h, r.id))}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 84px 66px',
                    gap: '3px 8px',
                    fontSize: 10.5,
                    padding: '4px 0',
                    alignItems: 'center',
                    width: '100%',
                    cursor: 'pointer',
                    opacity: r.hidden ? 0.4 : 1,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 2,
                        background: r.hidden ? 'transparent' : r.color,
                        border: `1px solid ${r.color}`,
                        flex: 'none',
                      }}
                    />
                    <span
                      title={r.name}
                      style={{
                        color: C.text2,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        minWidth: 0,
                        textDecoration: r.hidden ? 'line-through' : 'none',
                      }}
                    >
                      {r.name}
                    </span>
                  </div>
                  <div style={{ textAlign: 'right', color: C.text }}>{r.burn}</div>
                  <div style={{ textAlign: 'right', color: C.dim }}>{r.updates}</div>
                </button>
              ))}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 84px 66px',
                  gap: '3px 8px',
                  fontSize: 10.5,
                  paddingTop: 6,
                  marginTop: 3,
                  borderTop: `1px solid ${C.line}`,
                }}
              >
                <div style={{ color: C.dim3 }}>TOTAL</div>
                <div style={{ textAlign: 'right', color: C.text, fontWeight: 600 }}>{vm.burnTotal}</div>
                <div style={{ textAlign: 'right', color: C.dim }}>{vm.burnUpdatesTotal}</div>
              </div>
              <div style={{ fontSize: 9, color: C.faint2, marginTop: 5, textAlign: 'right' }}>
                burn per $1M volume: {vm.burnPerM} MON
                <br />
                {vm.burnScopeSpan} · click a venue to hide/show
              </div>
              {vm.burnLegend && <div style={{ fontSize: 9, color: C.dim3, marginTop: 3, textAlign: 'right' }}>{vm.burnLegend}</div>}
            </div>
          </div>
        </div>
      )}

      {/* CUMULATIVE + MARKET SHARE — follow the RANGE presets, not the custom brush (intentional) */}
      <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : '1fr 1fr', gap: 14, margin: '0 18px 14px' }}>
        <div style={{ position: 'relative', border: `1px solid ${C.line}`, background: C.panel }}>
          <i
            style={{
              position: 'absolute',
              top: -1,
              left: -1,
              width: 8,
              height: 8,
              borderTop: `1px solid ${C.purple}`,
              borderLeft: `1px solid ${C.purple}`,
            }}
          />
          <div style={panelHdr}>
            <div>
              <span style={{ color: C.purple }}>■</span> <span style={{ color: C.text, fontWeight: 600 }}>CUMULATIVE_VOLUME</span>
            </div>
            {dateRange(d.cumFrom ?? isoAt(0), d.cumTo ?? isoAt(nAll - 1), dcSet('cumFrom'), dcSet('cumTo'), dcReset('cumFrom', 'cumTo'))}
          </div>
          <div onMouseMove={svgMove('cum', vm.ndCum)} onMouseLeave={hv.leave} style={{ position: 'relative', padding: '14px 14px 10px' }}>
            <svg viewBox="0 0 1000 260" preserveAspectRatio="none" style={{ display: 'block', width: '100%', height: 230 }}>
              <defs>
                {/* SVG presentation attrs can't use var() — theme via style instead. */}
                <linearGradient id="cumg" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" style={{ stopColor: 'var(--accent)' }} stopOpacity="0.32" />
                  <stop offset="100%" style={{ stopColor: 'var(--accent)' }} stopOpacity="0.02" />
                </linearGradient>
              </defs>
              <path d={vm.cumArea} fill="url(#cumg)" />
              {/* per-venue cumulative lines (registry colors), under the total */}
              {vm.cumVenueLines.map((l, i) => (
                <path
                  key={i}
                  d={l.path}
                  fill="none"
                  stroke={l.color}
                  strokeOpacity="0.9"
                  strokeWidth="1.3"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {/* TOTAL in strong neutral ink — accent2 is nearly POE's orange in
                  the bright theme, so a venue color it must never be. */}
              <path d={vm.cumLine} fill="none" style={{ stroke: 'var(--text-strong)', strokeWidth: 2 }} vectorEffect="non-scaling-stroke" />
            </svg>
            <Tip h={hv} chart="cum" at={vm.cumTipAt}>
              {(t) => (
                <>
                  <div
                    style={{
                      position: 'absolute',
                      top: 14,
                      bottom: 20,
                      left: `${t.guide}%`,
                      width: 1,
                      background: 'var(--accent)',
                      opacity: 0.55,
                      pointerEvents: 'none',
                    }}
                  />
                  <div style={{ ...tipBox, top: 20, left: `${t.left}%`, minWidth: 150 }}>
                    <div
                      style={{
                        fontSize: 9,
                        color: C.faint2,
                        letterSpacing: '.05em',
                        paddingBottom: 5,
                        borderBottom: `1px solid ${C.line2}`,
                      }}
                    >
                      {t.date}
                    </div>
                    <div style={{ display: 'flex', fontSize: 10.5, paddingTop: 5 }}>
                      <span style={{ color: C.dim }}>CUMULATIVE</span>
                      <span style={{ marginLeft: 'auto', color: C.text, fontWeight: 600 }}>{t.cum}</span>
                    </div>
                    <div style={{ display: 'flex', fontSize: 10.5, paddingTop: 4 }}>
                      <span style={{ color: C.dim }}>DAY VOL</span>
                      <span style={{ marginLeft: 'auto', color: C.text }}>{t.day}</span>
                    </div>
                    {t.rows.map((r) => (
                      <div key={r.name} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 10, paddingTop: 4 }}>
                        <span style={{ width: 7, height: 7, borderRadius: 2, background: r.color, flex: 'none' }} />
                        <span style={{ color: C.text2 }}>{r.name}</span>
                        <span style={{ marginLeft: 'auto', color: C.text }}>{r.cum}</span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </Tip>
            <div style={{ position: 'absolute', top: 14, right: 16, fontSize: 11, color: C.textStrong, fontWeight: 600 }}>
              Σ {vm.cumSigma}
            </div>
          </div>
        </div>
        <div style={{ position: 'relative', border: `1px solid ${C.line}`, background: C.panel }}>
          <i
            style={{
              position: 'absolute',
              top: -1,
              left: -1,
              width: 8,
              height: 8,
              borderTop: `1px solid ${C.purple}`,
              borderLeft: `1px solid ${C.purple}`,
            }}
          />
          <div style={panelHdr}>
            <div>
              <span style={{ color: C.purple }}>◆</span> <span style={{ color: C.text, fontWeight: 600 }}>MARKET_SHARE</span>{' '}
              <span style={{ color: C.faint }}>% of daily volume</span>
            </div>
            {dateRange(d.msFrom ?? isoAt(0), d.msTo ?? isoAt(nAll - 1), dcSet('msFrom'), dcSet('msTo'), dcReset('msFrom', 'msTo'))}
          </div>
          <div onMouseMove={svgMove('ms', vm.ndMs)} onMouseLeave={hv.leave} style={{ position: 'relative', padding: '14px 14px 10px' }}>
            <svg viewBox="0 0 1000 260" preserveAspectRatio="none" style={{ display: 'block', width: '100%', height: 230 }}>
              {vm.msBands.map((band, i) => (
                <path key={i} d={band.path} fill={band.color} fillOpacity="0.82" />
              ))}
            </svg>
            <Tip h={hv} chart="ms" at={vm.msTipAt}>
              {(t) => (
                <>
                  <div
                    style={{
                      position: 'absolute',
                      top: 14,
                      bottom: 14,
                      left: `${t.guide}%`,
                      width: 1,
                      background: C.panel,
                      opacity: 0.8,
                      pointerEvents: 'none',
                    }}
                  />
                  <div style={{ ...tipBox, top: 20, left: `${t.left}%`, minWidth: 172 }}>
                    <div
                      style={{
                        fontSize: 9,
                        color: C.faint2,
                        letterSpacing: '.05em',
                        paddingBottom: 5,
                        borderBottom: `1px solid ${C.line2}`,
                      }}
                    >
                      {t.date}
                    </div>
                    {t.rows.map((r) => (
                      <div key={r.name} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.5, padding: '4px 0 0' }}>
                        <span style={{ width: 8, height: 8, borderRadius: 2, background: r.color, flex: 'none' }} />
                        <span style={{ color: C.text2 }}>{r.name}</span>
                        <span style={{ marginLeft: 'auto', color: C.text }}>{r.pct}</span>
                        <span style={{ color: C.dim, width: 52, textAlign: 'right' }}>{r.val}</span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </Tip>
            <div style={{ position: 'absolute', top: 18, right: 16, fontSize: 9, color: vm.msTopColor }}>
              {vm.msTopName} {vm.msTopPct}
            </div>
            <div style={{ position: 'absolute', bottom: 34, right: 16, fontSize: 9, color: vm.msBotColor }}>
              {vm.msBotName} {vm.msBotPct}
            </div>
          </div>
        </div>
      </div>

      {/* VENUE_BREAKDOWN */}
      <div style={{ position: 'relative', border: `1px solid ${C.line}`, background: C.panel, margin: '0 18px 14px' }}>
        <i
          style={{
            position: 'absolute',
            top: -1,
            left: -1,
            width: 8,
            height: 8,
            borderTop: `1px solid ${C.purple}`,
            borderLeft: `1px solid ${C.purple}`,
          }}
        />
        <i
          style={{
            position: 'absolute',
            bottom: -1,
            right: -1,
            width: 8,
            height: 8,
            borderBottom: `1px solid ${C.purple}`,
            borderRight: `1px solid ${C.purple}`,
          }}
        />
        <div style={panelHdr}>
          <div>
            <span style={{ color: C.purple }}>#</span> <span style={{ color: C.text, fontWeight: 600 }}>VENUE_BREAKDOWN</span>
          </div>
          {dateRange(d.brkFrom ?? isoAt(0), d.brkTo ?? isoAt(nAll - 1), dcSet('brkFrom'), dcSet('brkTo'), dcReset('brkFrom', 'brkTo'))}
        </div>
        <div style={{ padding: '6px 14px 12px', overflowX: 'auto' }}>
          <div style={{ minWidth: 640 }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1.4fr 1fr 1.4fr 1fr 1.2fr 1fr',
                gap: 8,
                padding: '9px 6px',
                fontSize: 9,
                color: C.faint2,
                letterSpacing: '.05em',
                borderBottom: `1px solid ${C.line}`,
              }}
            >
              <div>VENUE</div>
              <div style={{ textAlign: 'right' }}>{vm.brkLabel} VOL</div>
              <div style={{ textAlign: 'right' }}>SHARE</div>
              <div style={{ textAlign: 'right' }}>SWAPS</div>
              <div style={{ textAlign: 'right' }}>PEAK DAY</div>
              <div style={{ textAlign: 'right' }}>FIRST ACTIVE</div>
            </div>
            {vm.brk.map((r) => (
              <div
                key={r.name}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1.4fr 1fr 1.4fr 1fr 1.2fr 1fr',
                  gap: 8,
                  padding: '10px 6px',
                  fontSize: 11.5,
                  borderBottom: `1px solid ${C.line3}`,
                  alignItems: 'center',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: r.color }} />
                  <span style={{ color: C.text2 }}>{r.name}</span>
                </div>
                <div style={{ textAlign: 'right', color: C.text }}>{r.vol}</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <div style={{ flex: 1, height: 5, background: C.line2, borderRadius: 3, overflow: 'hidden' }}>
                    <div style={{ height: '100%', width: `${r.shareW}%`, background: r.color }} />
                  </div>
                  <span style={{ color: C.dim, width: 40, textAlign: 'right' }}>{r.share}</span>
                </div>
                <div style={{ textAlign: 'right', color: C.dim }}>{r.swaps}</div>
                <div style={{ textAlign: 'right', color: C.dim }}>
                  {r.peakV} <span style={{ color: C.faint2 }}>{r.peakDay}</span>
                </div>
                <div style={{ textAlign: 'right', color: C.dim3 }}>{r.first}</div>
              </div>
            ))}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1.4fr 1fr 1.4fr 1fr 1.2fr 1fr',
                gap: 8,
                padding: '10px 6px',
                fontSize: 11.5,
                alignItems: 'center',
              }}
            >
              <div style={{ color: C.dim3 }}>TOTAL</div>
              <div style={{ textAlign: 'right', color: C.text, fontWeight: 600 }}>{vm.brkTotalVol}</div>
              <div style={{ textAlign: 'right', color: C.dim }}>100%</div>
              <div style={{ textAlign: 'right', color: C.dim }}>{vm.brkTotalSwaps}</div>
              <div style={{ textAlign: 'right', color: C.faint2 }}>—</div>
              {/* an aggregate has no single first-active date */}
              <div style={{ textAlign: 'right', color: C.dim3 }}>—</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
