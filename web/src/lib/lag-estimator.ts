/**
 * LAG vs the reference: argmax over d in 0..D frames of sum_t r_ref[t-d] * r_venue[t] (one-frame bp returns, last W frames),
 * parabola-refined, x the median frame interval. A negative-d peak that beats it (venue leads) reports 0.
 * It is the delay of the dominant return path, not quote age (a sample-and-hold venue shows its relay delay) and not a mean over several paths.
 * Null unless peak/sqrt(sum r_ref^2 * sum r_v^2) >= RHO_MIN and the reference made >= N_MOVES one-frame moves of >= MOVE_BP (absolute, so a calm reference still reads).
 */
/** window, frames */
export const W = 150;
/** estimate every M frames */
export const M = 5;
/** max lag searched, frames */
export const D = 25;
/** lead frames searched */
export const K = 4;
export const RHO_MIN = 0.3;
export const N_MOVES = 3;
/** a reference "move" is a one-frame |return| >= this, bp (absolute: flat means no moves, calm still counts) */
export const MOVE_BP = 0.1;
/** fewer frames than this say nothing: far lags have too few terms */
const MIN_FRAMES = 2 * D;
/** Frames further apart than this clear the window. */
const LAG_MAX_GAP_MS = 2_000;

class VenueLag {
  private lastTs = -Infinity;
  private primed = false;
  private prevR = NaN;
  private prevV = NaN;
  /** rings are doubled (written at i and i+W) so the window is contiguous at [start, start+n) */
  private rr = new Float64Array(2 * W);
  private rv = new Float64Array(2 * W);
  private ts = new Float64Array(2 * W);
  private head = 0;
  private n = 0;
  private since = 0;
  private c = new Float64Array(K + D + 1);
  private dts = new Float64Array(W);
  private est: number | null = null;

  /** `vmid` / `rmid`: the venue's and the reference's mid in the pair's own terms (null = no row). */
  observe(ts: number, vmid: number | null, rmid: number | null): void {
    if (!(ts > this.lastTs)) return; // duplicate or stale frame
    const gap = ts - this.lastTs;
    this.lastTs = ts;
    if (gap > LAG_MAX_GAP_MS) this.clear();
    const rm = rmid !== null && rmid > 0 ? rmid : NaN; // a missing reference mid is a NaN return, not a clear
    const v = vmid !== null && vmid > 0 ? vmid : NaN;
    const first = !this.primed;
    this.primed = true;
    const r = 1e4 * Math.log(rm / this.prevR); // NaN when either mid is missing
    const rvv = 1e4 * Math.log(v / this.prevV);
    this.prevR = rm;
    this.prevV = v;
    if (first) return; // no return yet
    const i = this.head;
    this.rr[i] = this.rr[i + W] = r;
    this.rv[i] = this.rv[i + W] = rvv;
    this.ts[i] = this.ts[i + W] = ts;
    this.head = (i + 1) % W;
    if (this.n < W) this.n++;
    if (++this.since >= M) { this.since = 0; this.est = this.estimate(); }
  }

  private clear(): void { this.n = 0; this.head = 0; this.since = 0; this.prevR = NaN; this.prevV = NaN; this.primed = false; this.est = null; }

  private estimate(): number | null {
    const { rr, rv, c, n } = this;
    if (n < MIN_FRAMES) return null;
    const s = (this.head - n + W) % W;
    let sr = 0, sv = 0, moves = 0;
    for (let t = s; t < s + n; t++) {
      const a = rr[t], b = rv[t];
      if (a === a) { sr += a * a; if (Math.abs(a) >= MOVE_BP) moves++; }
      if (b === b) sv += b * b;
    }
    if (moves < N_MOVES || !(sr > 0 && sv > 0)) return null;

    let best = -Infinity, bestD = 0;
    for (let d = -K; d <= D; d++) {
      let sum = 0;
      for (let t = Math.max(0, d); t < n + Math.min(0, d); t++) { // d < 0: stop at n + d, rr[s+t-d] must stay inside the window
        const a = rr[s + t - d], b = rv[s + t];
        if (a === a && b === b) sum += a * b;
      }
      c[d + K] = sum;
      if (sum > best) { best = sum; bestD = d; }
    }
    if (best < RHO_MIN * Math.sqrt(sr * sv)) return null;
    if (bestD < 0) return 0; // the venue leads

    let lag = bestD;
    if (bestD > 0 && bestD < D) {
      const y0 = c[bestD - 1 + K], y2 = c[bestD + 1 + K], den = y0 - 2 * best + y2;
      if (den < 0) lag += (0.5 * (y0 - y2)) / den;
    }
    return lag * this.frameMs(s);
  }

  /** median frame interval of the window, ms (no allocation: sorts a fixed buffer padded with Infinity) */
  private frameMs(s: number): number {
    const { dts, ts, n } = this;
    for (let k = 0; k < W; k++) dts[k] = k < n - 1 ? ts[s + k + 1] - ts[s + k] : Infinity;
    dts.sort();
    const m = n - 1;
    return m % 2 ? dts[m >> 1] : (dts[m / 2 - 1] + dts[m / 2]) / 2;
  }

  median(): number | null { return this.est; }
}

export class LagTracker {
  private venues = new Map<string, VenueLag>();

  observe(venueId: string, ts: number, vmid: number | null, rmid: number | null): void {
    let v = this.venues.get(venueId);
    if (!v) this.venues.set(venueId, v = new VenueLag());
    v.observe(ts, vmid, rmid);
  }

  /** estimated lag in ms, or null (no reliable correlation) */
  median(venueId: string): number | null { return this.venues.get(venueId)?.median() ?? null; }

  /** a different market / size: the old window says nothing about the new */
  reset(): void { this.venues.clear(); }
}

/** "380ms" / "1.2s"; a dash for no value (never a guess) */
export function fmtLagMs(ms: number | null): string {
  if (ms === null) return '—';
  return ms < 1_000 ? `${Math.round(ms)}ms` : `${(ms / 1_000).toFixed(1)}s`;
}
