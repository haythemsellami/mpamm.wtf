import { fromUnits } from './util.js';

/**
 * BTR LP PnL as the change in the LP's NAV. Pure functions only: the tracker
 * (lp-nav-tracker.ts) reads the chain, the store (db.ts) keeps the rows.
 *
 * A leg's LP NAV in raw token units is
 *   NAV = lpTotalSupply × liquidityIndexWad / 1e18
 * (dex-evm src/cold/ColdLP.sol:484-486, the LP face `lp`; :497 is the
 * IndexUpdated emit that moves the index). USD NAV = NAV / 10^decimals × the
 * token's USD price at the sample time. A UTC day's LP PnL is the sum over
 * legs of USD NAV at the next midnight minus USD NAV at this midnight. It
 * includes token price moves: that is the headline number, by design.
 *
 * Sampling convention: a NAV row is the state AFTER block `block`. A sample
 * for timestamp T uses block X−1, where X is the first block with ts ≥ T, so
 * every event with ts < T is in and no event with ts ≥ T is.
 *
 * A deposit or withdrawal moves supply, so it moves NAV too. NAV change is
 * therefore not pure PnL when the LP adds or removes liquidity on a day.
 */

/** Pool v14 activation: block 128,886,293 (2026-12-08 02:09:50Z). Pre-v14 pools emit IndexUpdated; v14 emits Swap14 and none. */
export const LP_NAV_V14_BLOCK = 128_886_293;
/** Pool v2 creation block (2026-11-13). The pre-v14 walk starts here. */
export const LP_NAV_POOL_V2_CREATION_BLOCK = 121_744_422;
export const DAY_SEC = 86_400;
export const HOUR_SEC = 3_600;
export const WAD = 10n ** 18n;

/** ColdLP.sol:484-486: the LP face of one leg, raw token units (floor). */
export function navRaw(lpTotalSupply: bigint, liquidityIndexWad: bigint): bigint {
  return (lpTotalSupply * liquidityIndexWad) / WAD;
}

/** A NAV row at one moment. `px` is the token's USD price at `ts`, or null
 *  when the caller could not price it. */
export interface NavRow {
  leg: string;
  ts: number;
  block: number;
  raw: bigint;
  decimals: number;
  px: number | null;
}

/** USD NAV of one row: 0 for an empty leg (raw 0 is worth nothing, priced or not),
 *  undefined when the leg holds value but has no price. */
export function navUsdOf(row: Pick<NavRow, 'raw' | 'decimals' | 'px'>): number | undefined {
  if (row.raw === 0n) return 0;
  if (row.px === null || !Number.isFinite(row.px)) return undefined;
  return fromUnits(row.raw, row.decimals) * row.px;
}

export interface LpNavDay {
  utcDay: string;
  /** Σ legs (USD NAV at next midnight − USD NAV at this midnight). null when any leg could not be valued. */
  pnlUsd: number | null;
  /** legs whose value could not be priced or were missing at a boundary that should have one */
  unpriced: number;
}

/** UTC day (YYYY-MM-DD) of a unix-seconds timestamp. */
export function utcDayOfSec(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

/**
 * The LP PnL of every UTC day that has BOTH its midnight rows, from the
 * midnight rows alone. A leg with no row at a midnight had no state yet: its
 * NAV there is 0. A leg with a row at the opening midnight but none at the
 * closing one is unpriced, never zero, so a gap cannot undercount.
 */
export function navDays(rows: readonly NavRow[]): LpNavDay[] {
  const byTs = new Map<number, Map<string, NavRow>>();
  for (const r of rows) {
    if (r.ts % DAY_SEC !== 0) continue;
    let legs = byTs.get(r.ts);
    if (!legs) byTs.set(r.ts, (legs = new Map()));
    legs.set(r.leg, r);
  }
  const marks = [...byTs.keys()].sort((a, b) => a - b);
  const out: LpNavDay[] = [];
  for (let i = 0; i + 1 < marks.length; i++) {
    const a = marks[i], b = marks[i + 1];
    if (b - a !== DAY_SEC) continue;
    const from = byTs.get(a)!, to = byTs.get(b)!;
    let pnl = 0, unpriced = 0;
    for (const leg of new Set([...from.keys(), ...to.keys()])) {
      const ra = from.get(leg), rb = to.get(leg);
      const va = ra ? navUsdOf(ra) : 0;
      const vb = rb ? navUsdOf(rb) : (ra ? undefined : 0);
      if (va === undefined || vb === undefined) { unpriced++; continue; }
      pnl += vb - va;
    }
    out.push({ utcDay: utcDayOfSec(a), pnlUsd: unpriced ? null : pnl, unpriced });
  }
  return out;
}

/** Seconds timestamps of every multiple of `stepSec` in [fromSec, toSec]. */
export function marksIn(fromSec: number, toSec: number, stepSec: number): number[] {
  const out: number[] = [];
  for (let t = Math.ceil(fromSec / stepSec) * stepSec; t <= toSec; t += stepSec) out.push(t);
  return out;
}

/**
 * Minimum-gap pacer for RPC reads. `slot()` resolves once the caller may send.
 * Slots are spaced `minGapMs` apart, so a burst is spread over time.
 * The clock and the sleep are injected for tests.
 */
export class CallPacer {
  private next = 0;
  constructor(
    private readonly minGapMs: number,
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  async slot(): Promise<void> {
    const t = this.now();
    const wait = Math.max(0, this.next - t);
    this.next = Math.max(t, this.next) + this.minGapMs;
    if (wait > 0) await this.sleep(wait);
  }
}
