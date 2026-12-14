import { describe, expect, it } from 'vitest';
import { D, K, LagTracker, MOVE_BP, N_MOVES, W, fmtLagMs } from './lag-estimator';

const DT = 400; // a Monad block
const FRAMES = 400;

/** mulberry32: deterministic; uniform in [0,1) from the high bits of a 32-bit state */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (u: () => number) => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());

/** reference path from per-frame relative steps, starting at 100 */
const path = (steps: number[]) => {
  const p = [100];
  for (const s of steps) p.push(p[p.length - 1] * (1 + s));
  return p;
};
/** random walk (0.5 bp) with a jump of +-(5..15) bp on ~8% of frames */
function walk(seed: number, n = FRAMES) {
  const u = rng(seed);
  return path(Array.from({ length: n }, () => 0.00005 * gauss(u) + (u() < 0.08 ? (u() < 0.5 ? -1 : 1) * (0.0005 + 0.001 * u()) : 0)));
}
/** venue = reference delayed by L frames (negative: advanced) plus 0.1 bp independent noise */
const shifted = (ref: number[], L: number, seed: number) => {
  const u = rng(seed);
  return ref.map((_, i) => ref[Math.min(ref.length - 1, Math.max(0, i - L))] * (1 + 0.00001 * gauss(u)));
};

type Opts = { venue?: (i: number) => number | null; gapAt?: number; dt?: number };
function run(ref: number[], venue: number[], o: Opts = {}) {
  const t = new LagTracker();
  const dt = o.dt ?? DT;
  let extra = 0;
  for (let i = 0; i < ref.length; i++) {
    if (i === o.gapAt) extra += 2_500;
    t.observe('v', 1_000 + i * dt + extra, o.venue ? o.venue(i) : venue[i], ref[i]);
  }
  return t.median('v');
}

describe('LagTracker', () => {
  it.each(Array.from({ length: 21 }, (_, L) => L))('venue lags %i frames', (L) => {
    for (const seed of [1, 2, 3]) {
      const ref = walk(seed);
      const got = run(ref, shifted(ref, L, seed + 100));
      expect(got).not.toBeNull();
      expect(Math.abs(got! - L * DT)).toBeLessThanOrEqual(DT / 2);
    }
  });

  it.each([1, 2, 3, K])('venue leads by %i frames -> 0', (k) => {
    for (const seed of [1, 2, 3]) {
      const ref = walk(seed);
      expect(run(ref, shifted(ref, -k, seed + 100))).toBe(0);
    }
  });

  it('frame time scales the estimate', () => {
    const ref = walk(7);
    expect(Math.abs(run(ref, shifted(ref, 6, 9), { dt: 250 })! - 6 * 250)).toBeLessThanOrEqual(125);
  });

  // same-direction steps of random size every G frames, venue lagging L < G frames
  it.each([2, 3, 4, 6, 8, 12, 16])('staircase of bursts %i frames apart', (G) => {
    const L = Math.min(G - 1, 3);
    const u = rng(G);
    const ref = path(Array.from({ length: FRAMES }, (_, i) => (i % G === 0 ? 0.0004 + 0.001 * u() : 0) + 0.00003 * gauss(u)));
    const got = run(ref, shifted(ref, L, G + 50));
    expect(got).not.toBeNull();
    expect(Math.abs(got! - L * DT)).toBeLessThanOrEqual(DT / 2);
  });

  it('reverting wicks: the venue follows both legs 2 frames late', () => {
    const u = rng(5);
    const steps = Array.from({ length: FRAMES }, (_, i) => 0.00003 * gauss(u) + (i % 12 === 0 ? 0.001 * (1 + u()) : i % 12 === 1 ? -0.0009 : 0));
    const ref = path(steps);
    const got = run(ref, shifted(ref, 2, 6));
    expect(Math.abs(got! - 2 * DT)).toBeLessThanOrEqual(DT / 2);
  });

  it('flat reference -> null', () => {
    const ref = Array(FRAMES).fill(100);
    expect(run(ref, shifted(ref, 3, 1))).toBeNull();
  });

  it.each([[0.3, 0], [1, 0], [0.3, 0.0033]])('calm reference (%f bp gaussian, tick %f on 100) still reads', (sd, tick) => {
    for (const L of [1, 3, 8]) {
      const u = rng(21 + L);
      let p = 100;
      const ref = [p];
      for (let i = 1; i < FRAMES; i++) {
        p *= 1 + sd * 1e-4 * gauss(u);
        if (tick) p = Math.round(p / tick) * tick;
        ref.push(p);
      }
      const got = run(ref, shifted(ref, L, 22 + L));
      expect(got).not.toBeNull();
      expect(Math.abs(got! - L * DT)).toBeLessThanOrEqual(DT / 2);
    }
  });

  it('reference moving below MOVE_BP per frame -> null', () => {
    const u = rng(11);
    const ref = path(Array.from({ length: FRAMES }, () => MOVE_BP * 0.4e-4 * (u() < 0.5 ? -1 : 1)));
    expect(run(ref, shifted(ref, 3, 12))).toBeNull();
  });

  it('too few moves (N_MOVES - 1 jumps in the window) -> null', () => {
    const steps = Array(FRAMES).fill(0);
    for (let k = 0; k < N_MOVES - 1; k++) steps[FRAMES - W + 20 + 30 * k] = 0.001;
    const ref = path(steps);
    expect(run(ref, shifted(ref, 3, 13))).toBeNull();
  });

  it('frozen venue (sum of squares 0) -> null', () => {
    const ref = walk(4);
    expect(run(ref, Array(ref.length).fill(100))).toBeNull();
  });

  it('venue frozen but for one unrelated tick -> null (rho gate, not the sv > 0 guard)', () => {
    // three reference moves, then a venue tick at a frame where the reference is quiet around it
    const steps = Array(FRAMES).fill(0);
    for (const k of [250, 270, 290]) steps[k] = 0.001;
    const ref = path(steps);
    expect(run(ref, ref.map((_, i) => (i < 380 ? 100 : 100.001)))).toBeNull();
  });

  it('venue unrelated to the reference -> null (rho < RHO_MIN)', () => {
    const ref = walk(4);
    expect(run(ref, walk(99))).toBeNull();
  });

  it('rho gate: a lagging venue buried in its own noise -> null, with little noise it reads', () => {
    const ref = walk(4);
    const noisy = (amp: number) => {
      const u = rng(7);
      return shifted(ref, 3, 5).map((p) => p * (1 + amp * gauss(u)));
    };
    expect(run(ref, noisy(0.001))).toBeNull();
    expect(Math.abs(run(ref, noisy(0.00002))! - 3 * DT)).toBeLessThanOrEqual(DT / 2);
  });

  it('venue with no mid -> null', () => {
    const ref = walk(4);
    expect(run(ref, [], { venue: () => null })).toBeNull();
  });

  it('a 2 s gap clears the window: no estimate until it refills', () => {
    const ref = walk(8, 300);
    const v = shifted(ref, 3, 14);
    const t = new LagTracker();
    for (let i = 0; i < 300; i++) t.observe('v', 1_000 + i * DT + (i >= 200 ? 2_500 : 0), v[i], ref[i]);
    // 100 frames after the gap: window holds only post-gap frames, none of the pre-gap correlation
    expect(t.median('v')).not.toBeNull();
    const u = new LagTracker();
    for (let i = 0; i < 200 + 10; i++) u.observe('v', 1_000 + i * DT + (i >= 200 ? 2_500 : 0), v[i], ref[i]);
    expect(u.median('v')).toBeNull(); // < MIN_FRAMES since the gap
  });

  it('a missing reference mid is a NaN return, not a clear', () => {
    const ref = walk(5), v = shifted(ref, 3, 6);
    const t = new LagTracker();
    ref.forEach((r, i) => t.observe('v', 1_000 + i * DT, v[i], i % 40 === 20 ? null : r));
    expect(Math.abs(t.median('v')! - 3 * DT)).toBeLessThanOrEqual(DT / 2);
  });

  it('stale and duplicate frames are dropped', () => {
    const ref = walk(3), v = shifted(ref, 4, 4);
    const t = new LagTracker();
    for (let i = 0; i < ref.length; i++) {
      t.observe('v', 1_000 + i * DT, v[i], ref[i]);
      t.observe('v', 1_000 + i * DT, ref[i], ref[i]);
      t.observe('v', 1_000 + i * DT - 1, ref[i], ref[i]);
    }
    expect(Math.abs(t.median('v')! - 4 * DT)).toBeLessThanOrEqual(DT / 2);
  });

  it('reset forgets', () => {
    const ref = walk(3), t = new LagTracker();
    const v = shifted(ref, 4, 4);
    ref.forEach((r, i) => t.observe('v', 1_000 + i * DT, v[i], r));
    expect(t.median('v')).not.toBeNull();
    t.reset();
    expect(t.median('v')).toBeNull();
  });

  it('searches exactly D frames: lag D reads, lag D + 10 never reads past D', () => {
    const ref = walk(3);
    expect(Math.abs(run(ref, shifted(ref, D, 4))! - D * DT)).toBeLessThanOrEqual(DT / 2);
    const far = run(ref, shifted(ref, D + 10, 4));
    expect(far === null || far <= D * DT).toBe(true);
  });

  it('after a gap clear, stale ring slots past the window end are not read as a lead', () => {
    // before the gap the ring slots 50..53 (just past the post-gap window end) hold +100 bp reference returns;
    // after it the venue repeats a +30 bp reference move 3 frames late, at the window's last frames
    const pre = path(Array.from({ length: 200 }, (_, i) => (i >= 50 && i < 54 ? 0.01 : 0)));
    const post = path(Array.from({ length: 50 }, (_, i) => (i >= 43 && i < 47 ? 0.003 : 0)));
    const venue = shifted(post, 3, 8).map((_, i) => post[Math.max(0, i - 3)]);
    const t = new LagTracker();
    pre.forEach((r, i) => t.observe('v', 1_000 + i * DT, 100, r));
    post.forEach((r, i) => t.observe('v', 1_000 + pre.length * DT + 2_500 + i * DT, venue[i], r));
    const got = t.median('v');
    expect(got).not.toBe(0);
    expect(Math.abs(got! - 3 * DT)).toBeLessThanOrEqual(DT / 2);
  });
});

describe('fmtLagMs', () => {
  it('formats', () => {
    expect(fmtLagMs(null)).toBe('—');
    expect(fmtLagMs(380)).toBe('380ms');
    expect(fmtLagMs(1_250)).toBe('1.3s');
  });
});
