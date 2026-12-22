import type { DepthCurve, DepthPoint } from '@shared';

/** Time constant (ms) of the exponential approach — same curve family as
 *  `easeSpan`, ~95% settled in 3 tau. */
export const DEPTH_TWEEN_MS = 140;
/** Below this gap (bps) a value snaps to its target and counts as settled. */
const EPS_BPS = 0.02;

/**
 * Eases each venue's displayed depth curve toward the latest snapshot. Points
 * are mutated in place; a venue whose notional grid changed (or is new) snaps,
 * and a side that starts/stops being executable snaps — only a bps value that
 * exists on both ends is interpolated, so a leg never invents a segment.
 */
export class DepthTween {
  private shown = new Map<string, DepthCurve>();
  private target = new Map<string, DepthCurve>();

  /** Adopt a new snapshot's curves. */
  set(curves: readonly DepthCurve[], snap = false): void {
    this.target.clear();
    for (const c of curves) {
      this.target.set(c.venueId, c);
      const cur = this.shown.get(c.venueId);
      const same = cur && cur.points.length === c.points.length && cur.points.every((p, i) => p.notional === c.points[i].notional);
      if (!same || snap) this.shown.set(c.venueId, { ...c, points: c.points.map((p) => ({ ...p })) });
    }
    for (const id of this.shown.keys()) if (!this.target.has(id)) this.shown.delete(id);
  }

  /** Advance `dtMs`; true while any value is still moving. */
  step(dtMs: number): boolean {
    const k = 1 - Math.exp(-Math.max(0, dtMs) / DEPTH_TWEEN_MS);
    let moving = false;
    for (const [id, tgt] of this.target) {
      const cur = this.shown.get(id)!;
      cur.maxNotional = tgt.maxNotional;
      for (let i = 0; i < tgt.points.length; i++) {
        const p = cur.points[i],
          t = tgt.points[i];
        moving = ease(p, t, 'bidBps', k) || moving;
        moving = ease(p, t, 'askBps', k) || moving;
      }
    }
    return moving;
  }

  curve(venueId: string): DepthCurve | undefined {
    return this.shown.get(venueId);
  }
}

function ease(p: DepthPoint, t: DepthPoint, f: 'bidBps' | 'askBps', k: number): boolean {
  const a = p[f],
    b = t[f];
  if (a === undefined || b === undefined || Math.abs(a - b) < EPS_BPS) {
    p[f] = b;
    return false;
  }
  p[f] = a + (b - a) * k;
  return true;
}
