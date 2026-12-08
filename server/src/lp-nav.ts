/**
 * BTR LP PnL as the change in LP value per share, summed over legs. Pure
 * functions only: lp-nav-walk.ts turns decoded logs into increments, the tracker
 * (lp-nav-tracker.ts) reads the chain, the store (db.ts) keeps the rows.
 *
 * One interval of one leg (t-1, t]:
 *   PnL_raw = lpTotalSupply_{t-1} × (liquidityIndexWad_t − liquidityIndexWad_{t-1}) / WAD
 * The index is the per-share value (dex-evm src/cold/ColdLP.sol:484-486: NAV =
 * supply × index / WAD; :497 is the IndexUpdated emit that moves the index).
 * Only the index moves value per share. A deposit or withdrawal moves supply
 * and no index, so it contributes 0 by construction. The supply used is the one
 * held when the index moved (pre-v14: the supply at the event's log position).
 *
 * USD: raw token units / 10^decimals × the token's USD price at the interval's
 * time. Each interval is valued at its own time: the UTC hour start for a
 * sampled step, the event's own time for a pre-v14 event (see priceAtTime).
 *
 * Pre-v14 (block < LP_NAV_V14_BLOCK): every index move is an event (IndexUpdated
 * or the out leg of Swapped), so the increments are exact.
 * v14+: no index events, so the index is sampled at each hour start and at each
 * Swap14 block. A step between two samples uses the supply at the earlier one, so
 * a deposit inside a step moves its shares' share of that step's index change by
 * the step size: a bounded, documented approximation (no effect when the index
 * does not move in the step).
 */
/** What moved the index: a swap's LP fee, or one IndexUpdated reason. 'nav' is a
 *  sampled v14 step with no event behind it (no breakdown). */
export type LpNavKind = 'swap' | 'fee' | 'yield' | 'writedown' | 'other' | 'nav';

export const WAD = 10n ** 18n;
export const DAY_SEC = 86_400;
export const HOUR_SEC = 3_600;
/** Pool v14 activation: block 128,886,293 (2026-12-08 02:09:50Z). Pre-v14 pools emit IndexUpdated; v14 emits Swap14 and none. */
export const LP_NAV_V14_BLOCK = 128_886_293;
/** Pool v2 creation block (2026-11-13). The pre-v14 walk starts here. */
export const LP_NAV_POOL_V2_CREATION_BLOCK = 121_744_422;

/**
 * BTR pool legs (13), from the BTR state API (pools[0].legs at block 129,064,499):
 * token, symbol, decimals. Static because the pool exposes no leg list on
 * chain that the tracker reads. Five of these (GHO, MUSD, SYRUPUSDC, USDAT,
 * USDE) are not in the shared token registry, so they have no USD price here
 * and their value is unpriced, never $1.
 * ponytail: a static leg list, upgrade path: read the pool's leg list on chain and fail loud on a new leg.
 */
export const BTR_LP_LEGS: ReadonlyArray<{ leg: string; symbol: string; decimals: number }> = [
  { leg: '0xd18b7ec58cdf4876f6afebd3ed1730e4ce10414b', symbol: 'CBBTC', decimals: 8 },
  { leg: '0x754704bc059f8c67012fed69bc8a327a5aafb603', symbol: 'USDC', decimals: 6 },
  { leg: '0x0555e30da8f98308edb960aa94c0db47230d2b9c', symbol: 'WBTC', decimals: 8 },
  { leg: '0xee8c0e9f1bffb4eb878d8f15f368a02a35481242', symbol: 'WETH', decimals: 18 },
  { leg: '0x3bd359c1119da7da1d913d1c4d2b7c461115433a', symbol: 'WMON', decimals: 18 },
  { leg: '0x01bff41798a0bcf287b996046ca68b395dbc1071', symbol: 'XAUT0', decimals: 6 },
  { leg: '0x00000000efe302beaa2b3e6e1b18d08d69a9012a', symbol: 'AUSD', decimals: 6 },
  { leg: '0xfc421ad3c883bf9e7c4f42de845c4e4405799e73', symbol: 'GHO', decimals: 18 },
  { leg: '0xaca92e438df0b2401ff60da7e4337b687a2435da', symbol: 'MUSD', decimals: 6 },
  { leg: '0xab6e5a0c3799d020c790d34f7b2c02639e238af7', symbol: 'SYRUPUSDC', decimals: 6 },
  { leg: '0x0bb150dfa86ea5d7742f07fefcd8e8eda81d64ef', symbol: 'USDAT', decimals: 6 },
  { leg: '0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34', symbol: 'USDE', decimals: 18 },
  { leg: '0xe7cd86e13ac4309349f30b3435a9d337750fc82d', symbol: 'USDT0', decimals: 6 },
];

/** Per-share change of one interval, raw token units. 0 when the previous index
 *  is 0 (a leg not yet seeded or listed: nothing to measure). Truncates toward zero. */
export function navIncRaw(prevSupply: bigint, prevIndex: bigint, nextIndex: bigint): bigint {
  if (prevIndex <= 0n) return 0n;
  return (prevSupply * (nextIndex - prevIndex)) / WAD;
}

/** USD of an increment: raw units × price. Zero raw is zero USD for any leg, priced or not.
 *  null when the value is non-zero and there is no price. */
export function incUsd(raw: bigint, decimals: number, px: number | null): number | null {
  if (raw === 0n) return 0;
  if (px === null || !Number.isFinite(px) || px <= 0) return null;
  return (Number(raw) / 10 ** decimals) * px;
}

/**
 * BTR legs outside the shared token registry that the LP NAV prices at $1. Scoped
 * to this path: they are not registry stables, so no venue's gating changes.
 * syrupUSDC accrues yield that is not in this value (its rate is not read).
 * ponytail: a rate feed for syrupUSDC, upgrade path: read the share's rate on chain.
 */
export const LP_NAV_USD_LEGS: ReadonlySet<string> = new Set([
  '0xfc421ad3c883bf9e7c4f42de845c4e4405799e73', // GHO
  '0xaca92e438df0b2401ff60da7e4337b687a2435da', // MUSD
  '0xab6e5a0c3799d020c790d34f7b2c02639e238af7', // SYRUPUSDC
  '0x0bb150dfa86ea5d7742f07fefcd8e8eda81d64ef', // USDAT
  '0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34', // USDE
]);

/** Live price for a sample at most this old (seconds). Older samples are priced
 *  from the closed-day archive at their own time, never from the live price. A
 *  live sample is priced when the tracker processes it, at most this long after it. */
export const LP_NAV_LIVE_MAX_AGE_SEC = 600;

/**
 * The USD price of a leg at the time of a sample. Stable legs are $1 (the
 * registry's flag). A sample at most LP_NAV_LIVE_MAX_AGE_SEC old takes the live
 * price. An older one takes the archive price at its own time. No archive price
 * is null (unpriced). An archive that should answer and does not throws (the
 * caller holds its cursor).
 */
export async function priceAtTime(o: {
  tsSec: number;
  nowSec: number;
  stable: boolean;
  live: () => number;
  archive: () => Promise<number | null>;
}): Promise<number | null> {
  if (o.stable) return 1;
  const ok = (px: number | null | undefined): number | null => (px !== null && px !== undefined && px > 0 && Number.isFinite(px) ? px : null);
  if (o.nowSec - o.tsSec <= LP_NAV_LIVE_MAX_AGE_SEC) return ok(o.live());
  return ok(await o.archive());
}

/** One leg's state before its first event. */
export interface LegSeed { index: bigint; supply: bigint; decimals: number }

/** Index or supply move, in (block, logIndex) order. */
export type WalkEvent =
  | { type: 'index'; leg: string; block: number; logIndex: number; index: bigint; kind: LpNavKind }
  | { type: 'supply'; leg: string; block: number; logIndex: number; delta: bigint };

/** One increment: the change in value per share of one index event (pre-v14). */
export interface LpNavInc {
  leg: string;
  block: number;
  logIndex: number;
  kind: LpNavKind;
  raw: bigint;
  decimals: number;
}

/**
 * Replays the events in (block, logIndex) order and emits one increment per index
 * event. A supply event only moves the supply. `seeds` gives each leg's state
 * before its first event. `state` is each leg's state after the last event, which
 * is the state at the end of the window. A leg with an event and no seed throws:
 * its decimals are unknown, and a guessed unit would be a silent error.
 */
export function walkLpNav(events: readonly WalkEvent[], seeds: ReadonlyMap<string, LegSeed>): { incs: LpNavInc[]; state: Map<string, LegSeed> } {
  const state = new Map<string, LegSeed>();
  for (const [leg, s] of seeds) state.set(leg, { index: s.index, supply: s.supply, decimals: s.decimals });
  const ordered = [...events].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  const incs: LpNavInc[] = [];
  for (const ev of ordered) {
    const s = state.get(ev.leg);
    if (!s) throw new Error(`LP NAV: event on unseeded leg ${ev.leg}`);
    if (ev.type === 'supply') {
      s.supply += ev.delta;
      continue;
    }
    incs.push({ leg: ev.leg, block: ev.block, logIndex: ev.logIndex, kind: ev.kind, raw: navIncRaw(s.supply, s.index, ev.index), decimals: s.decimals });
    s.index = ev.index;
  }
  return { incs, state };
}

/** The breakdown of one day, USD. Present only for a pre-v14 day with index events (see lpNavDays). */
export interface LpNavBreakdown {
  /** swap LP fee (raised into the out leg's index by Swapped) and FEE-reason credits */
  feesUsd: number;
  /** YIELD-reason index credits */
  yieldUsd: number;
  /** WRITEDOWN-reason index moves */
  writedownUsd: number;
  /** DONATE, EXIT_KEEP and any unknown reason */
  otherUsd: number;
}

export interface LpNavDay {
  utcDay: string;
  /** Σ increments of the day, USD. null when any non-zero increment could not be priced. */
  pnlUsd: number | null;
  /** increments with a non-zero value and no price */
  unpriced: number;
  /** null: NAV only (v14 days, pre-v14 days without IndexUpdated events, and any day
   *  that mixes in a sampled v14 step) */
  breakdown: LpNavBreakdown | null;
}

/** One (UTC day, kind) group of stored increments. `usd` sums the priced ones;
 *  `unpriced` counts the non-zero ones with no price; `n` counts all of them. */
export interface LpNavGroup {
  /** unix seconds of the UTC midnight */
  day: number;
  kind: LpNavKind;
  n: number;
  usd: number;
  unpriced: number;
}

/** UTC day (YYYY-MM-DD) of a unix-seconds timestamp. */
export function utcDayOfSec(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

const INDEX_KINDS: ReadonlySet<LpNavKind> = new Set<LpNavKind>(['swap', 'fee', 'yield', 'writedown', 'other']);

/**
 * UTC days from their (day, kind) groups. A day's breakdown exists only when
 * the day has index events (a pre-v14 Swapped or IndexUpdated, any kind but
 * 'nav') and no sampled 'nav' increment, and no unpriced one, so its parts sum
 * to its PnL and no part is missing.
 */
export function lpNavDays(groups: readonly LpNavGroup[]): LpNavDay[] {
  const byDay = new Map<number, LpNavGroup[]>();
  for (const g of groups) {
    const list = byDay.get(g.day);
    if (list) list.push(g); else byDay.set(g.day, [g]);
  }
  const out: LpNavDay[] = [];
  for (const day of [...byDay.keys()].sort((a, b) => a - b)) {
    const gs = byDay.get(day)!;
    let usd = 0, unpriced = 0, indexEvents = 0, nav = 0;
    const parts = { feesUsd: 0, yieldUsd: 0, writedownUsd: 0, otherUsd: 0 };
    for (const g of gs) {
      usd += g.usd;
      unpriced += g.unpriced;
      if (g.kind === 'nav') nav += g.n;
      if (INDEX_KINDS.has(g.kind)) indexEvents += g.n;
      if (g.kind === 'swap' || g.kind === 'fee') parts.feesUsd += g.usd;
      else if (g.kind === 'yield') parts.yieldUsd += g.usd;
      else if (g.kind === 'writedown') parts.writedownUsd += g.usd;
      else if (g.kind === 'other') parts.otherUsd += g.usd;
    }
    const breakdown = indexEvents > 0 && nav === 0 && unpriced === 0 ? parts : null;
    out.push({ utcDay: utcDayOfSec(day), pnlUsd: unpriced ? null : usd, unpriced, breakdown });
  }
  return out;
}

/**
 * The UTC-day series, recomputed only when its key changes. The key is the
 * tracker's cursor: every commit moves it, so the /volume route reads the
 * stored groups once per commit, not once per request.
 */
export class LpNavDaysCache {
  private key: string | undefined;
  private days: LpNavDay[] = [];

  get(key: string, load: () => LpNavGroup[]): LpNavDay[] {
    if (key !== this.key) {
      this.days = lpNavDays(load());
      this.key = key;
    }
    return this.days;
  }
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
