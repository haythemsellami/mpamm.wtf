//! LAG: how many milliseconds a venue's mid trails its pair's reference mid,
//! for the Execution tab's legend (`QuoteStatsRow::lag_ms`). It is estimated
//! here, beside the execution history, rather than in each browser: every
//! viewer reads the same number as soon as the tab opens, the stream carries
//! no byte more, and the history already knows each frame's block and drops
//! superseded proposals.
//!
//! The lag is the delay, in blocks, at which the venue's one-block log
//! returns correlate best with the reference's over the newest `W` blocks,
//! times the median block time. That is how late the venue's price follows,
//! not how old its quote is: a venue that relays the reference two blocks
//! late reads two blocks however seldom it moves.
//!
//! - One slot per block: a block without a frame is a gap in both series,
//!   never a shift of every later lag. A gap of more than `LAG_MAX_GAP_MS`
//!   starts the window again.
//! - Each delay is a Pearson correlation over exactly the blocks where both
//!   returns exist: demeaned, so a sustained trend doesn't peak at 0, and
//!   normalized per delay, so the n − |d| blocks a delay overlaps on don't
//!   favour the short ones. A missing mid costs only its own pairs.
//! - Nothing reads unless both sides moved at least `MOVE_BP` `N_MOVES`
//!   times in the window and the best correlation reaches `RHO_MIN`: a
//!   reference that sat still, or a venue that ticked once, says nothing.
//! - A venue ahead of the reference (best delay < 0) reads 0; the peak is
//!   refined between blocks by a parabola through its neighbours.
//!
//! Limits: a lag past `D` blocks isn't searched, bursts closer together than
//! the lag alias, and a venue following through several delays reads one.

/// Returns in the window: ~60 s of 400 ms blocks.
pub const W: usize = 150;
/// The farthest lag searched, blocks.
const D: usize = 25;
/// The farthest lead searched, blocks.
const K: usize = 4;
/// Fewer returns than this read nothing.
const MIN_FRAMES: usize = 2 * D;
/// Pairs a delay needs: the farthest lag still has them in the smallest window.
const MIN_PAIRED: usize = MIN_FRAMES - D;
const RHO_MIN: f64 = 0.3;
/// One-block moves of at least `MOVE_BP` (bps) each side needs in the window.
const N_MOVES: usize = 3;
const MOVE_BP: f64 = 0.1;
/// Blocks further apart than this in time start the window again.
const LAG_MAX_GAP_MS: f64 = 2_000.0;

/// One block of a venue's series.
#[derive(Debug, Clone, Copy)]
pub struct Sample {
    pub block: u64,
    /// The block's proposal time, epoch ms.
    pub ts: f64,
    /// The pair-terms reference mid and the venue's mid: none without a
    /// usable row at this block.
    pub reference: Option<f64>,
    pub venue: Option<f64>,
}

/// The venue's lag behind the reference, whole ms, from samples oldest
/// first in increasing block order. None when the window can't say.
pub fn lag_ms(samples: &[Sample]) -> Option<f64> {
    let (reference, venue, block_ms) = window(samples)?;
    let (r, v) = (returns(&reference), returns(&venue));
    if r.len() < MIN_FRAMES {
        return None;
    }
    let moves = |x: &[f64]| x.iter().filter(|x| x.abs() >= MOVE_BP).count();
    if moves(&r) < N_MOVES || moves(&v) < N_MOVES {
        return None;
    }
    let delays = -(K as isize)..=D as isize;
    let rho: Vec<Option<f64>> = delays.clone().map(|d| correlation(&r, &v, d)).collect();
    let at = |d: isize| rho[(d + K as isize) as usize];
    let (best_d, best) = delays.filter_map(|d| at(d).map(|p| (d, p))).reduce(|a, b| if b.1 > a.1 { b } else { a })?;
    if best < RHO_MIN {
        return None;
    }
    if best_d < 0 {
        return Some(0.0);
    }
    let mut lag = best_d as f64;
    if best_d > 0 && best_d < D as isize {
        if let (Some(y0), Some(y2)) = (at(best_d - 1), at(best_d + 1)) {
            let den = y0 - 2.0 * best + y2;
            if den < 0.0 {
                lag = (lag + 0.5 * (y0 - y2) / den).clamp(0.0, D as f64);
            }
        }
    }
    Some((lag * block_ms).max(0.0).round())
}

/// The newest run of blocks with no gap over `LAG_MAX_GAP_MS`, at most
/// `W + 1` of them, one slot per block oldest first (NaN: no mid); and the
/// median time per block across it.
fn window(samples: &[Sample]) -> Option<(Vec<f64>, Vec<f64>, f64)> {
    let mid = |m: Option<f64>| m.filter(|m| m.is_finite() && *m > 0.0).unwrap_or(f64::NAN);
    let newest = samples.last()?;
    let (mut reference, mut venue) = (vec![mid(newest.reference)], vec![mid(newest.venue)]);
    let mut per_block = Vec::new();
    for pair in samples.windows(2).rev() {
        let (older, newer) = (&pair[0], &pair[1]);
        let dt = newer.ts - older.ts;
        let Some(blocks) = newer.block.checked_sub(older.block).filter(|&b| b > 0) else { break };
        if dt.is_nan() || dt > LAG_MAX_GAP_MS {
            break;
        }
        // A block without a frame keeps its slot: the lag stays in blocks.
        let len = reference.len() + (blocks - 1).min((W + 1 - reference.len()) as u64) as usize;
        reference.resize(len, f64::NAN);
        venue.resize(len, f64::NAN);
        if len > W {
            break;
        }
        reference.push(mid(older.reference));
        venue.push(mid(older.venue));
        if dt > 0.0 {
            per_block.push(dt / blocks as f64);
        }
    }
    reference.reverse();
    venue.reverse();
    per_block.sort_by(f64::total_cmp);
    let m = per_block.len();
    let block_ms = match m {
        0 => return None,
        _ if m % 2 == 1 => per_block[m / 2],
        _ => (per_block[m / 2 - 1] + per_block[m / 2]) / 2.0,
    };
    Some((reference, venue, block_ms))
}

/// One-block log returns in bps: NaN where either end has no mid.
fn returns(mids: &[f64]) -> Vec<f64> {
    mids.windows(2).map(|w| if w[0] > 0.0 && w[1] > 0.0 { 1e4 * (w[1] / w[0]).ln() } else { f64::NAN }).collect()
}

/// Pearson correlation of `r[t - d]` with `v[t]` over the `t` where both
/// are known: means and sums over exactly those pairs.
fn correlation(r: &[f64], v: &[f64], d: isize) -> Option<f64> {
    let n = r.len() as isize;
    let pairs = || {
        (d.max(0)..n + d.min(0))
            .map(|t| (r[(t - d) as usize], v[t as usize]))
            .filter(|(a, b)| a.is_finite() && b.is_finite())
    };
    let (m, sum_r, sum_v) = pairs().fold((0usize, 0.0, 0.0), |(m, sr, sv), (a, b)| (m + 1, sr + a, sv + b));
    if m < MIN_PAIRED {
        return None;
    }
    let (mean_r, mean_v) = (sum_r / m as f64, sum_v / m as f64);
    let (cov, var_r, var_v) = pairs().fold((0.0, 0.0, 0.0), |(c, vr, vv), (a, b)| {
        let (a, b) = (a - mean_r, b - mean_v);
        (c + a * b, vr + a * a, vv + b * b)
    });
    (var_r > 0.0 && var_v > 0.0).then(|| cov / (var_r * var_v).sqrt())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    const DT: f64 = 400.0;
    const FRAMES: usize = 400;

    /// xorshift64*: deterministic per seed.
    pub(crate) struct Rng(u64);

    impl Rng {
        pub(crate) fn new(seed: u64) -> Rng {
            Rng(seed.wrapping_add(1).wrapping_mul(0x9E37_79B9_7F4A_7C15))
        }
        /// Uniform in [0, 1).
        pub(crate) fn uniform(&mut self) -> f64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            (self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11) as f64 / (1u64 << 53) as f64
        }
        /// Standard normal (Box-Muller).
        pub(crate) fn gauss(&mut self) -> f64 {
            (-2.0 * (1.0 - self.uniform()).ln()).sqrt() * (std::f64::consts::TAU * self.uniform()).cos()
        }
    }

    /// A price from per-block relative steps, starting at 100.
    pub(crate) fn path(steps: impl IntoIterator<Item = f64>) -> Vec<f64> {
        let mut p = vec![100.0];
        for s in steps {
            p.push(p[p.len() - 1] * (1.0 + s));
        }
        p
    }

    /// A 0.5 bp random walk with a ±5..15 bp jump on ~8% of blocks.
    pub(crate) fn walk(seed: u64, n: usize) -> Vec<f64> {
        let mut u = Rng::new(seed);
        path((0..n).map(|_| {
            let noise = 5e-5 * u.gauss();
            let sign = if u.uniform() < 0.5 { -1.0 } else { 1.0 };
            noise + if u.uniform() < 0.08 { sign * (5e-4 + 1e-3 * u.uniform()) } else { 0.0 }
        }))
    }

    /// The reference `lag` blocks late (negative: ahead), with 0.1 bp of the
    /// venue's own noise.
    pub(crate) fn shifted(r: &[f64], lag: i64, seed: u64) -> Vec<f64> {
        let mut u = Rng::new(seed);
        let last = r.len() as i64 - 1;
        (0..=last).map(|i| r[(i - lag).clamp(0, last) as usize] * (1.0 + 1e-5 * u.gauss())).collect()
    }

    /// One sample per block, `dt` apart.
    fn samples(r: &[f64], v: &[f64], dt: f64) -> Vec<Sample> {
        let at = |i: usize| (1_000 + i as u64, 5_000.0 + i as f64 * dt);
        r.iter()
            .zip(v)
            .enumerate()
            .map(|(i, (&r, &v))| Sample { block: at(i).0, ts: at(i).1, reference: Some(r), venue: Some(v) })
            .collect()
    }

    fn run(r: &[f64], v: &[f64]) -> Option<f64> {
        lag_ms(&samples(r, v, DT))
    }

    fn near(got: Option<f64>, want: f64, tol: f64) -> bool {
        got.is_some_and(|g| (g - want).abs() <= tol)
    }

    #[test]
    fn every_lag_up_to_20_blocks_reads_within_half_a_block() {
        for lag in 0..=20 {
            for seed in [1, 2, 3] {
                let r = walk(seed, FRAMES);
                let got = run(&r, &shifted(&r, lag, seed + 100));
                assert!(near(got, lag as f64 * DT, DT / 2.0), "lag {lag}, seed {seed}: {got:?}");
            }
        }
    }

    #[test]
    fn a_venue_ahead_of_the_reference_reads_0() {
        for lead in 1..=K as i64 {
            for seed in [1, 2, 3] {
                let r = walk(seed, FRAMES);
                assert_eq!(run(&r, &shifted(&r, -lead, seed + 100)), Some(0.0), "lead {lead}, seed {seed}");
            }
        }
    }

    #[test]
    fn the_search_stops_at_d_blocks() {
        let r = walk(3, FRAMES);
        assert_eq!(run(&r, &shifted(&r, D as i64, 4)), Some(D as f64 * DT));
        let far = run(&r, &shifted(&r, D as i64 + 10, 4));
        assert!(far.is_none_or(|ms| ms <= D as f64 * DT), "{far:?}");
    }

    #[test]
    fn the_block_time_scales_the_reading() {
        let r = walk(7, FRAMES);
        let v = shifted(&r, 6, 9);
        let got = lag_ms(&samples(&r, &v, 250.0));
        assert!(near(got, 6.0 * 250.0, 125.0), "{got:?}");
        // It is the median block time: nine 1.9 s stalls in the window don't
        // stretch it.
        let mut s = samples(&r, &v, DT);
        let mut stalled = 0.0;
        for (i, x) in s.iter_mut().enumerate() {
            if i > FRAMES - W && i % 18 == 0 {
                stalled += 1_500.0;
            }
            x.ts += stalled;
        }
        let got = lag_ms(&s);
        assert!(near(got, 6.0 * DT, DT / 2.0), "with stalls: {got:?}");
    }

    /// Same-direction steps of random size every `g` blocks, the venue
    /// lagging fewer than `g` blocks.
    #[test]
    fn staircases_of_bursts() {
        for g in [2, 3, 4, 6, 8, 12, 16] {
            let lag = (g - 1).min(3);
            let mut u = Rng::new(g as u64);
            let r = path(
                (0..FRAMES).map(|i| (if i % g == 0 { 4e-4 + 1e-3 * u.uniform() } else { 0.0 }) + 3e-5 * u.gauss()),
            );
            let got = run(&r, &shifted(&r, lag as i64, g as u64 + 50));
            assert!(near(got, lag as f64 * DT, DT / 2.0), "every {g} blocks: {got:?}");
        }
    }

    #[test]
    fn reverting_wicks() {
        // Up 10-20 bp and back 9 bp the next block, every 12 blocks: the
        // venue follows both legs 2 blocks late.
        let mut u = Rng::new(5);
        let r = path((0..FRAMES).map(|i| {
            3e-5 * u.gauss()
                + match i % 12 {
                    0 => 1e-3 * (1.0 + u.uniform()),
                    1 => -9e-4,
                    _ => 0.0,
                }
        }));
        let got = run(&r, &shifted(&r, 2, 6));
        assert!(near(got, 2.0 * DT, DT / 2.0), "{got:?}");
    }

    #[test]
    fn a_calm_reference_still_reads() {
        // 0.3 or 1 bp a block, and 0.3 bp on a 0.33 bp tick.
        for (bp, tick) in [(0.3, 0.0), (1.0, 0.0), (0.3, 0.0033)] {
            for lag in [1, 3, 8] {
                let mut u = Rng::new(21 + lag as u64);
                let mut p = 100.0;
                let r: Vec<f64> = (0..=FRAMES)
                    .map(|i| {
                        if i > 0 {
                            p *= 1.0 + bp * 1e-4 * u.gauss();
                            if tick > 0.0 {
                                p = (p / tick).round() * tick;
                            }
                        }
                        p
                    })
                    .collect();
                let got = run(&r, &shifted(&r, lag, 22 + lag as u64));
                assert!(near(got, lag as f64 * DT, DT / 2.0), "{bp} bp, tick {tick}, lag {lag}: {got:?}");
            }
        }
    }

    #[test]
    fn a_flat_reference_reads_nothing() {
        let r = vec![100.0; FRAMES + 1];
        assert_eq!(run(&r, &shifted(&r, 3, 1)), None);
    }

    #[test]
    fn moves_under_move_bp_read_nothing() {
        // 0.04 bp a block, the venue an exact copy 3 blocks late.
        let mut u = Rng::new(11);
        let r = path((0..FRAMES).map(|_| 4e-6 * if u.uniform() < 0.5 { -1.0 } else { 1.0 }));
        let copy: Vec<f64> = (0..r.len()).map(|i| r[i.saturating_sub(3)]).collect();
        assert_eq!(run(&r, &copy), None);
    }

    #[test]
    fn the_reference_needs_n_moves_in_the_window() {
        let jumps = |count: usize| {
            let mut steps = vec![0.0; FRAMES];
            for k in 0..count {
                steps[FRAMES - W + 20 + 30 * k] = 1e-3;
            }
            path(steps)
        };
        let r = jumps(N_MOVES - 1);
        assert_eq!(run(&r, &shifted(&r, 3, 13)), None);
        let r = jumps(N_MOVES);
        let got = run(&r, &shifted(&r, 3, 13));
        assert!(near(got, 3.0 * DT, DT / 2.0), "{got:?}");
    }

    #[test]
    fn a_venue_that_barely_moved_reads_nothing() {
        // Three reference jumps; the venue sits still but for one tick that
        // follows the middle one 3 blocks late. Its correlation alone passes.
        let mut steps = vec![0.0; FRAMES];
        for k in [250, 270, 290] {
            steps[k] = 1e-3;
        }
        let r = path(steps);
        let ticked: Vec<f64> = (0..r.len()).map(|i| if i <= 273 { 100.0 } else { 100.1 }).collect();
        assert_eq!(run(&r, &ticked), None);
        assert_eq!(run(&r, &vec![100.0; r.len()]), None, "frozen");
    }

    #[test]
    fn a_sustained_trend_is_demeaned() {
        // +2 bp a block with 0.3 bp of noise: the venue 6 blocks late reads 6
        // blocks, and one that only shares the trend reads nothing.
        let mut u = Rng::new(31);
        let r = path((0..FRAMES).map(|_| 2e-4 + 3e-5 * u.gauss()));
        let got = run(&r, &shifted(&r, 6, 32));
        assert!(near(got, 6.0 * DT, DT / 2.0), "{got:?}");
        let mut w = Rng::new(33);
        let drifting = path((0..FRAMES).map(|_| 2e-4 + 3e-5 * w.gauss()));
        assert_eq!(run(&r, &drifting), None);
    }

    #[test]
    fn blocks_without_a_reference_mid_cost_only_their_own_pairs() {
        // The reference is missing every third block, so one return in three
        // can pair. The venue follows 3 blocks late and jitters 20 bp on the
        // blocks no pair reads: sums over every return it made would bury
        // the delay.
        let r = walk(5, FRAMES);
        let v: Vec<f64> = shifted(&r, 3, 6)
            .iter()
            .enumerate()
            .map(|(i, p)| if i % 3 == 2 { p * if i % 2 == 0 { 1.002 } else { 0.998 } } else { *p })
            .collect();
        let mut s = samples(&r, &v, DT);
        for x in s.iter_mut().skip(2).step_by(3) {
            x.reference = None;
        }
        let got = lag_ms(&s);
        assert!(near(got, 3.0 * DT, DT / 2.0), "{got:?}");
    }

    #[test]
    fn a_long_lag_reads_in_the_smallest_window() {
        // A smooth reference (each return mostly the last one again) seen for
        // 51 blocks, the venue 20 behind: its 30 aligned pairs must beat the
        // 50 a delay of 0 overlaps on, which raw sums would favour.
        let mut u = Rng::new(41);
        let mut step = 0.0;
        let full = path((0..70).map(|_| {
            step = 0.97 * step + 1e-4 * u.gauss();
            step
        }));
        let v: Vec<f64> = full[..51].iter().map(|p| p * (1.0 + 1e-5 * u.gauss())).collect();
        let got = run(&full[20..], &v);
        assert!(near(got, 20.0 * DT, DT / 2.0), "{got:?}");
    }

    #[test]
    fn blocks_without_a_frame_keep_the_lag_in_blocks() {
        // A fifth of the blocks have no frame (coalesced or missed): each
        // keeps its slot, so 10 blocks late reads 10 blocks, not the ~8
        // frames between.
        let r = walk(9, FRAMES);
        let v = shifted(&r, 10, 10);
        let mut u = Rng::new(11);
        let s: Vec<Sample> = samples(&r, &v, DT).into_iter().filter(|_| u.uniform() >= 0.2).collect();
        let got = lag_ms(&s);
        assert!(near(got, 10.0 * DT, DT / 2.0), "{got:?}");
    }

    #[test]
    fn a_gap_over_2s_starts_the_window_again() {
        let r = walk(8, 300);
        let mut s = samples(&r, &shifted(&r, 3, 14), DT);
        for x in &mut s[200..] {
            x.ts += 2_500.0;
        }
        let got = lag_ms(&s);
        assert!(near(got, 3.0 * DT, DT / 2.0), "100 blocks since the gap: {got:?}");
        assert_eq!(lag_ms(&s[..210]), None, "10 blocks since the gap");
    }

    #[test]
    fn an_unrelated_or_noisy_venue_reads_nothing() {
        let r = walk(4, FRAMES);
        assert_eq!(run(&r, &walk(99, FRAMES)), None, "unrelated");
        let noisy = |bp: f64| {
            let mut u = Rng::new(7);
            shifted(&r, 3, 5).iter().map(|p| p * (1.0 + bp * 1e-4 * u.gauss())).collect::<Vec<_>>()
        };
        assert_eq!(run(&r, &noisy(10.0)), None, "3 blocks late in 10 bp of its own noise");
        let got = run(&r, &noisy(0.2));
        assert!(near(got, 3.0 * DT, DT / 2.0), "{got:?}");
    }

    #[test]
    fn no_reference_mid_reads_nothing() {
        // A stable cross has no exchange row to follow.
        let r = walk(4, FRAMES);
        let mut s = samples(&r, &shifted(&r, 3, 5), DT);
        for x in &mut s {
            x.reference = None;
        }
        assert_eq!(lag_ms(&s), None);
        let mut s = samples(&r, &r, DT);
        for x in &mut s {
            x.venue = None;
        }
        assert_eq!(lag_ms(&s), None, "nor a venue without a mid");
    }
}
