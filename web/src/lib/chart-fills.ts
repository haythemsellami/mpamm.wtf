import { useEffect, useSyncExternalStore } from 'react';
import type { Fill } from '@shared';
import { connectDashboardStream, fetchFills, fetchFillsBefore } from './api';
import { useHoverTs } from './chart-prefs';

/** The executed swaps behind the chart (dots, legend counts): one shared feed, REST history for the retained window plus the live
 *  `fill` topic, requested only while a fills view is on. */
export const FILLS_KEEP_MS = 180_000;

export class FillBuffer {
  private byId = new Map<string, Fill>();
  /** the same fills, oldest first: seeded oldest-first and appended as live fills arrive, so `list` slices by binary search, never a sort */
  private ordered: Fill[] = [];
  private subs = new Set<() => void>();
  private newest = 0;
  version = 0;

  add(fills: readonly Fill[]): void {
    let changed = false;
    for (const f of fills) {
      if (!(f.ts > 0 && f.usd > 0) || this.byId.has(f.id)) continue; // the chart never reads markouts: an id it holds needs no replace
      this.byId.set(f.id, f);
      this.insert(f);
      this.newest = Math.max(this.newest, f.ts);
      changed = true;
    }
    // ordered oldest first: evict from the front, keyed to server time (fill ts) only, so client clock skew cannot drop live fills
    const cutoff = this.newest - FILLS_KEEP_MS;
    let drop = 0;
    while (drop < this.ordered.length && this.ordered[drop].ts < cutoff) this.byId.delete(this.ordered[drop++].id);
    if (drop) { this.ordered.splice(0, drop); changed = true; }
    if (changed) this.notify();
  }
  /** a live fill appends in O(1); a heal batch that arrives behind the tail is binary-searched into place. */
  private insert(f: Fill): void {
    const a = this.ordered, n = a.length;
    if (!n || a[n - 1].ts <= f.ts) { a.push(f); return; }
    let lo = 0, hi = n;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m].ts <= f.ts) lo = m + 1; else hi = m; }
    a.splice(lo, 0, f);
  }
  clear(): void { this.byId.clear(); this.ordered = []; this.newest = 0; this.notify(); }
  private notify(): void { this.version++; this.subs.forEach((s) => s()); }

  list(market: string, fromTs: number, toTs: number): Fill[] {
    const a = this.ordered, out: Fill[] = [];
    let lo = 0, hi = a.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m].ts < fromTs) lo = m + 1; else hi = m; }
    for (; lo < a.length && a[lo].ts <= toTs; lo++) if (a[lo].market === market) out.push(a[lo]);
    return out;
  }
  subscribe(cb: () => void): () => void { this.subs.add(cb); return () => { this.subs.delete(cb); }; }
}

export const chartFills = new FillBuffer();
/** the chart's visible window, set on each scene build: the legends total over it when nothing is hovered */
export const fillWindow = { from: 0, to: 0 };

type Totals = Map<string, number>;
const subscribeFills = (cb: () => void): (() => void) => chartFills.subscribe(cb);
const getFillsVersion = (): number => chartFills.version;
let totals: { key: string; out: Totals } = { key: '', out: new Map() };
/** Per-venue executed swap count for the legends: the hovered `stepMs` bucket, else the visible window. One scan per change,
 *  shared by every row. */
export function useFillTotals(market: string, stepMs: number): Totals {
  const ts = useHoverTs(), version = useSyncExternalStore(subscribeFills, getFillsVersion);
  const from = ts === null ? fillWindow.from : Math.floor(ts / stepMs) * stepMs, to = ts === null ? fillWindow.to : from + stepMs;
  const key = `${version}|${market}|${from}|${to}`;
  if (totals.key !== key) {
    totals = { key, out: new Map() };
    for (const f of chartFills.list(market, from, to - 1)) totals.out.set(f.venueId, (totals.out.get(f.venueId) ?? 0) + 1);
  }
  return totals.out;
}

let users = 0;
const SEED_PAGE = 1_500;
/** Feeds the shared buffer while `enabled`; the last user to leave clears it. */
export function useChartFills(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    users++;
    let closed = false, down = false, queued: Fill[] = [], raf = 0, gen = 0, retry: ReturnType<typeof setTimeout> | undefined, delay = 1_000;
    const seed = async () => {
      if (retry) { clearTimeout(retry); retry = undefined; }
      const g = gen;
      try {
        // newest-first pages back to the retained window: a full page means older fills may still be inside it
        const cutoff = Date.now() - FILLS_KEEP_MS;
        const all: Fill[] = await fetchFills(FILLS_KEEP_MS / 86_400_000, SEED_PAGE);
        if (closed || g !== gen) return;
        while ((all.length >= SEED_PAGE) && all[all.length - 1].ts >= cutoff) {
          const page = await fetchFillsBefore(all[all.length - 1], SEED_PAGE);
          if (closed || g !== gen) return;
          all.push(...page);
          if (page.length < SEED_PAGE) break;
        }
        delay = 1_000;
        chartFills.add([...all].reverse()); // oldest-first, so eviction sees the oldest at the front
      } catch (e) {
        if (closed || g !== gen) return;
        // /api/fills is 503 while history warms: retry with capped backoff, honouring Retry-After when the server sent one
        const ra = (e as { retryAfterMs?: number }).retryAfterMs;
        retry = setTimeout(seed, Math.min(Math.max(delay, ra ?? 0), 10_000));
        delay = Math.min(delay * 2, 10_000);
      }
    };
    seed();
    const stop = connectDashboardStream([{ channel: 'fill' }], (m) => {
      if (m.ch !== 'fill') return;
      if ('resync' in m) { // stored fills were deleted: stale queued/in-flight fills must not re-add them
        gen++; queued = []; if (raf) { cancelAnimationFrame(raf); raf = 0; }
        chartFills.clear(); seed(); return;
      }
      queued.push(m.data); // fills landing between two frames are added together: one rebuild, not one per fill
      raf ||= requestAnimationFrame(() => { raf = 0; chartFills.add(queued); queued = []; });
    }, (s) => {
      if (s === 'reconnecting') down = true;
      else if (down) { down = false; seed(); } // a drop missed fills: heal from REST
    });
    return () => { closed = true; gen++; if (retry) clearTimeout(retry); stop(); cancelAnimationFrame(raf); if (--users === 0) chartFills.clear(); };
  }, [enabled]);
}
