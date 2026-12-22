import { describe, it, expect } from 'vitest';
import type { DepthCurve } from '@shared';
import { DepthTween } from './depth-tween';

const c = (bid: number, id = 'v', ns = [100, 1000]): DepthCurve => ({
  venueId: id,
  maxNotional: ns[ns.length - 1],
  points: ns.map((notional) => ({ notional, bidBps: bid, askBps: -bid })),
});

describe('DepthTween', () => {
  it('converges monotonically, then reports settled', () => {
    const t = new DepthTween();
    t.set([c(-2)]);
    expect(t.step(16)).toBe(false); // nothing to move on first snapshot
    t.set([c(-6)]);
    let prev = -2,
      frames = 0;
    while (t.step(33)) {
      const v = t.curve('v')!.points[0].bidBps!;
      expect(v).toBeLessThan(prev);
      expect(v).toBeGreaterThan(-6);
      prev = v;
      if (++frames > 200) throw new Error('never settled');
    }
    expect(frames).toBeGreaterThan(3);
    expect(t.curve('v')!.points[0].bidBps).toBe(-6);
    expect(t.step(33)).toBe(false); // settled: loop would stop
  });
  it('snaps on grid change and side appearing', () => {
    const t = new DepthTween();
    t.set([c(-2)]);
    t.set([c(-9, 'v', [100, 500, 1000])]);
    expect(t.step(33)).toBe(false);
    expect(t.curve('v')!.points[1].bidBps).toBe(-9);
    t.set([{ ...c(-4), points: c(-4).points.map((p) => ({ ...p, bidBps: undefined })) }]);
    t.step(33);
    t.set([c(-4)]);
    expect(t.step(33)).toBe(false);
    expect(t.curve('v')!.points[0].bidBps).toBe(-4);
  });
});
