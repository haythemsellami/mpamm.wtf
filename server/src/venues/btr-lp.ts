import { parseAbi } from 'viem';
import { fromUnits } from '../util.js';

/**
 * BTR LP-level accounting: what the pool's LIQUIDITY PROVIDERS earned, as
 * opposed to what each fill was worth against the mid (the markout PnL in
 * venues/btr.ts). STATUS: pure functions only. Nothing calls this module yet:
 * venues/btr.ts logSources() reads Swapped and Upgraded only (btr.ts:387), so
 * IndexUpdated is NOT wired. No store, backfill, API or UI exists.
 *
 * Sources:
 *
 *  - `Swapped`: the swap's LP fee is raised into the OUT leg's index inside the
 *    swap itself (PoolIOLib.settle → PoolLiquidityLib._raiseIndex) and emits NO
 *    IndexUpdated. The post index rides in `outState` (bits 128..199);
 *    `outState` bits 0..127 are the coverage toll. `fees` = protoFee | lpFee << 128.
 *    The exec price is net of all three (PricingLib: amountOut = gross − covToll
 *    − lpFee − protoFee), so the fill markout (exec vs mid) already contains all
 *    of them as pool gain. A swap is therefore NOT added to LP PnL again. Only
 *    protoFee (treasury) and covToll (coverage C) are taken out of the markout.
 *  - `IndexUpdated(token, index, reserves, liabilities, reason)`: every other
 *    index move. `reason` (PoolConstantsLib): 0 DONATE, 1 YIELD (hookCreditYield
 *    and hook restores), 3 WRITEDOWN (hook loss), 4 FEE (non-swap LP fee: liability
 *    swaps via bookFees, flash), 5 EXIT_KEEP. 2 is retired: any reason outside
 *    this set is counted in `unknownReason`, never dropped. `index` and
 *    `liabilities` are POST-event values.
 *
 * Accrual to LP claims (raw token units, signed):
 *   - every reason except EXIT_KEEP: L_post × (1 − index_pre / index_post)
 *     (the index is the share↔value converter over all of the leg's
 *     liabilities, treasury face included)
 *   - EXIT_KEEP: the index is raised over the LP-supply face only (ColdLP._keep:
 *     idx = i0·(lp+w)/lp), so the generic form overstates by the treasury face.
 *     Its accrual is w × index_pre / WAD with w = L_post − L_pre (btrExitKeepAccrual).
 *
 * Seed: the index chain needs the index BEFORE the window's first event per leg.
 * That is getAsset at the END of the block BEFORE the window's first block.
 * getAsset at the window's first block already includes that block's
 * IndexUpdated, which would make the first accrual 0 without any error.
 * Without a seed the event still counts, and its accrual is reported as
 * `unseeded`, never guessed.
 *
 * LP PnL = maker markout − protoFee − covToll + (non-swap FEE credits) + YIELD + WRITEDOWN.
 * DONATE and EXIT_KEEP are capital moves, reported in their own fields, outside PnL.
 *
 * Verified so far (fixtures/btr-lp.json): the YIELD and WRITEDOWN events match
 * getAsset at their own block; the 16-swap USDC window's index growth matches
 * the summed lpFee/liabilities to 8e-6 relative. NOT verified: a full day against
 * chain, the accrual size of index events against chain at scale, or BTR's own
 * numbers. Open: YIELD includes hook restores (returned principal), which
 * nets against WRITEDOWN only when the restore equals the cut.
 *
 * Pure: no RPC, no store. The caller supplies the seeds, the block timestamps
 * and the USD valuation of a leg's tokens.
 */

/** IPool.IndexUpdated.reason — PoolConstantsLib.INDEX_REASON_*. 2 is retired. */
export const BTR_LP_REASON = {
  DONATE: 0,
  YIELD: 1,
  WRITEDOWN: 3,
  FEE: 4,
  EXIT_KEEP: 5,
} as const;
const KNOWN_REASONS: ReadonlySet<number> = new Set(Object.values(BTR_LP_REASON));

const lpAbi = parseAbi([
  'event IndexUpdated(address indexed token, uint256 index, uint128 reserves, uint128 liabilities, uint8 reason)',
  'event Swapped(address indexed sender, address indexed recipient, address indexed tokenIn, address tokenOut, uint256 amounts, uint256 fees, uint256 prices, uint256 outBook, uint256 outState)',
]);
/** The two event declarations this module reads, for log fetching and fixtures. */
export const BTR_LP_EVENTS = lpAbi;

const WAD = 10n ** 18n;
const MASK128 = (1n << 128n) - 1n;
const MASK72 = (1n << 72n) - 1n;

/** An index chain is one (pool, leg) pair. The venue reads two pool proxies
 *  (venues/btr.ts), each with its own indexes, so a chain keyed on the leg
 *  alone would splice the two together. */
export function legKey(pool: string, token: string): string {
  return `${pool.toLowerCase()}:${token.toLowerCase()}`;
}

/** One index-moving event on one leg, post-event state. */
export interface BtrLpEvent {
  kind: 'index' | 'swap';
  /** lowercase 0x address of the pool proxy that emitted the event */
  pool: string;
  /** lowercase 0x address of the leg whose index moved (IndexUpdated.token / Swapped.tokenOut) */
  token: string;
  blockNumber: number;
  logIndex: number;
  txHash: string;
  /** post-event liquidity index (uint72 WAD base) */
  index: bigint;
  /** post-event liabilities of the leg, in raw token units */
  liabilities: bigint;
  /** IndexUpdated reason; null for a swap. May be any uint8: check KNOWN_REASONS before use. */
  reason: number | null;
  /** swap only: LP fee credited to the leg, raw token units; 0 for index events */
  lpFee: bigint;
  /** swap only: protocol fee booked as treasury face, raw token units */
  protoFee: bigint;
  /** swap only: coverage toll withheld from the output (to C, not LP), raw token units */
  covToll: bigint;
}

/** decodeEventLog output (`args`) of an IndexUpdated log. Null when not one. */
export function decodeBtrIndexUpdated(log: any): BtrLpEvent | null {
  const args = log?.args;
  if (String(log?.eventName ?? '') !== 'IndexUpdated' || !args) return null;
  try {
    const index = BigInt(args.index);
    const liabilities = BigInt(args.liabilities);
    const reason = Number(args.reason);
    const blockNumber = Number(log.blockNumber);
    const logIndex = Number(log.logIndex);
    const token = String(args.token ?? '').toLowerCase();
    const pool = String(log.address ?? '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(token) || !/^0x[0-9a-f]{40}$/.test(pool) || index < 0n || liabilities < 0n) return null;
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0 || !Number.isSafeInteger(logIndex) || logIndex < 0) return null;
    if (!Number.isInteger(reason) || reason < 0 || reason > 255) return null;
    return {
      kind: 'index', pool, token, blockNumber, logIndex,
      txHash: String(log.transactionHash ?? '').toLowerCase(),
      index, liabilities, reason, lpFee: 0n, protoFee: 0n, covToll: 0n,
    };
  } catch {
    return null;
  }
}

/** decodeEventLog output (`args`) of a Swapped log, as the LP fee, protocol fee,
 *  coverage toll and post-swap index of its OUT leg. Null when not a Swapped
 *  or the words do not parse. */
export function decodeBtrSwapLpFee(log: any): BtrLpEvent | null {
  const args = log?.args;
  if (String(log?.eventName ?? '') !== 'Swapped' || !args) return null;
  try {
    const token = String(args.tokenOut ?? '').toLowerCase();
    const pool = String(log.address ?? '').toLowerCase();
    const fees = BigInt(args.fees);
    const outBook = BigInt(args.outBook);
    const outState = BigInt(args.outState);
    const blockNumber = Number(log.blockNumber);
    const logIndex = Number(log.logIndex);
    if (!/^0x[0-9a-f]{40}$/.test(token) || !/^0x[0-9a-f]{40}$/.test(pool)) return null;
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0 || !Number.isSafeInteger(logIndex) || logIndex < 0) return null;
    return {
      kind: 'swap', pool, token, blockNumber, logIndex,
      txHash: String(log.transactionHash ?? '').toLowerCase(),
      index: (outState >> 128n) & MASK72,
      liabilities: outBook >> 128n,
      reason: null,
      lpFee: fees >> 128n,
      protoFee: fees & MASK128,
      covToll: outState & MASK128,
    };
  } catch {
    return null;
  }
}

/** The signed LP-claim change of one index event over all the leg's liabilities,
 *  in raw token units. 0 when either index is 0 (a wiped leg; nothing to read).
 *  Not for EXIT_KEEP: see btrExitKeepAccrual. */
export function btrIndexAccrual(indexPre: bigint, ev: Pick<BtrLpEvent, 'index' | 'liabilities'>): bigint {
  if (indexPre <= 0n || ev.index <= 0n) return 0n;
  // exact integer form of L_post × (1 − pre/post); truncates toward zero (raw units)
  return (ev.liabilities * (ev.index - indexPre)) / ev.index;
}

/** EXIT_KEEP accrual to the remaining LPs, raw token units: the withheld face
 *  w = liabPost − liabPre, valued at the pre-index (ColdLP._keep raises the index
 *  over the LP-supply face only, so treasury face takes none of it). Needs the
 *  leg's liabilities from before the exit; the caller tracks them per chain. */
export function btrExitKeepAccrual(indexPre: bigint, liabPre: bigint, liabPost: bigint): bigint {
  if (indexPre <= 0n) return 0n;
  return ((liabPost - liabPre) * indexPre) / WAD;
}

/** The UTC day (YYYY-MM-DD) a unix-seconds timestamp falls in. */
export function utcDayOf(tsSec: number): string {
  return new Date(tsSec * 1000).toISOString().slice(0, 10);
}

/** One UTC day of LP accounting, USD. Fields named `*Usd` are USD values. The
 *  counters must be 0 before a day's LP PnL is trusted. */
export interface BtrLpDay {
  utcDay: string;
  /** Swap LP fee. A breakdown of the fill markout, NOT added to LP PnL (the markout holds it). */
  swapLpFeeUsd: number;
  /** Swap protocol fee (treasury face, not LP). Taken out of the markout. */
  protoFeeUsd: number;
  /** Swap coverage toll (to C, not LP). Taken out of the markout. */
  covTollUsd: number;
  /** FEE-reason index credits: non-swap LP fees (liability swaps, flash). In no fill, so added. */
  indexFeeUsd: number;
  /** YIELD-reason index credits (hook NAV, and hook restores: see module header). */
  yieldUsd: number;
  /** WRITEDOWN-reason index moves (negative when a hook loss is written down). */
  writedownUsd: number;
  /** DONATE-reason index credits. Outside LP PnL: an outside capital injection. */
  donateUsd: number;
  /** EXIT_KEEP-reason index credits. Outside LP PnL: moves value between LPs, nets to zero. */
  exitKeepUsd: number;
  /** index events (or EXIT_KEEP) with no seed index / liabilities before them */
  unseeded: number;
  /** events whose leg could not be valued in USD (no price) */
  unpriced: number;
  /** IndexUpdated events whose reason is not in KNOWN_REASONS (2 is retired). Not valued. */
  unknownReason: number;
  events: number;
}

/** USD value of `raw` units of `token`, or undefined when the caller cannot price it. */
export type BtrLpValuer = (token: string, raw: bigint) => number | undefined;

/**
 * Fold a window's LP events into UTC days. `events` need not be sorted: they
 * are replayed in (block, logIndex) order per (pool, leg) chain, so each index
 * event's pre-index is the previous post-index of its chain (a swap's or an
 * index event's), and the first one falls back to `seeds`, keyed by `legKey`.
 * `seeds` hold the index at the END of the block before the window's first block.
 *
 * `tsOfBlock` gives the block timestamp (seconds).
 */
export function aggregateBtrLp(
  events: readonly BtrLpEvent[],
  seeds: ReadonlyMap<string, bigint>,
  tsOfBlock: (blockNumber: number) => number,
  valueUsd: BtrLpValuer,
): BtrLpDay[] {
  const ordered = [...events].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const last = new Map<string, bigint>(seeds);
  // liabilities before each chain's latest event: EXIT_KEEP needs the pre-exit face.
  // Not seeded (the seeds carry index only), so an EXIT_KEEP with no earlier chain event is unseeded.
  const lastLiab = new Map<string, bigint>();
  const days = new Map<string, BtrLpDay>();
  const dayOf = (ts: number) => {
    const utcDay = utcDayOf(ts);
    let d = days.get(utcDay);
    if (!d) {
      d = {
        utcDay, swapLpFeeUsd: 0, protoFeeUsd: 0, covTollUsd: 0, indexFeeUsd: 0, yieldUsd: 0, writedownUsd: 0,
        donateUsd: 0, exitKeepUsd: 0, unseeded: 0, unpriced: 0, unknownReason: 0, events: 0,
      };
      days.set(utcDay, d);
    }
    return d;
  };
  // zero raw units are zero USD for any leg, priced or not
  const usdOf = (token: string, raw: bigint): number | undefined => (raw === 0n ? 0 : valueUsd(token, raw));
  const finite = (x: number | undefined): x is number => x !== undefined && Number.isFinite(x);

  for (const ev of ordered) {
    const chain = legKey(ev.pool, ev.token);
    const pre = last.get(chain);
    const preLiab = lastLiab.get(chain);
    last.set(chain, ev.index);
    lastLiab.set(chain, ev.liabilities);
    const d = dayOf(tsOfBlock(ev.blockNumber));
    d.events++;

    if (ev.kind === 'swap') {
      const lp = usdOf(ev.token, ev.lpFee);
      const proto = usdOf(ev.token, ev.protoFee);
      const toll = usdOf(ev.token, ev.covToll);
      if (!finite(lp) || !finite(proto) || !finite(toll)) {
        d.unpriced++;
        continue;
      }
      d.swapLpFeeUsd += lp;
      d.protoFeeUsd += proto;
      d.covTollUsd += toll;
      continue;
    }

    const reason = ev.reason ?? -1;
    if (!KNOWN_REASONS.has(reason)) {
      d.unknownReason++;
      continue;
    }
    let raw: bigint;
    if (reason === BTR_LP_REASON.EXIT_KEEP) {
      if (pre === undefined || preLiab === undefined) {
        d.unseeded++;
        continue;
      }
      raw = btrExitKeepAccrual(pre, preLiab, ev.liabilities);
    } else {
      if (pre === undefined) {
        d.unseeded++;
        continue;
      }
      raw = btrIndexAccrual(pre, ev);
    }
    const usd = usdOf(ev.token, raw);
    if (!finite(usd)) {
      d.unpriced++;
      continue;
    }
    if (reason === BTR_LP_REASON.FEE) d.indexFeeUsd += usd;
    else if (reason === BTR_LP_REASON.YIELD) d.yieldUsd += usd;
    else if (reason === BTR_LP_REASON.WRITEDOWN) d.writedownUsd += usd;
    else if (reason === BTR_LP_REASON.DONATE) d.donateUsd += usd;
    else d.exitKeepUsd += usd;
  }
  return [...days.values()].sort((a, b) => (a.utcDay < b.utcDay ? -1 : a.utcDay > b.utcDay ? 1 : 0));
}

/** The pool's MAKER-signed markout PnL from a TAKER-signed sum. The existing
 *  leaderboard sum Σ markout_bps × usd / 1e4 is taker-signed (shared/src/index.ts:675),
 *  so the pool's gain is its negation. Pass the result to btrLpPnlUsd. */
export function makerMarkoutFromTakerSum(takerSumUsd: number): number {
  return -takerSumUsd;
}

/**
 * LP PnL for a day, USD. `makerMarkoutUsd` is MAKER-signed (see
 * makerMarkoutFromTakerSum): the pool's gain vs mid over the day's fills at the
 * chosen horizon. That gain already holds every swap fee, because the exec
 * price is net of lpFee, protoFee and covToll. So the swap fee is NOT added
 * again. Only the parts that are not LP income are taken out (protoFee,
 * covToll). Non-swap LP credits (FEE) are added, since no fill carries them.
 *
 * Writedowns are included: a hook loss never appears in a swap markout.
 * DONATE and EXIT_KEEP are capital moves and are not in this number.
 */
export function btrLpPnlUsd(
  day: Pick<BtrLpDay, 'protoFeeUsd' | 'covTollUsd' | 'indexFeeUsd' | 'yieldUsd' | 'writedownUsd'>,
  makerMarkoutUsd: number,
): number {
  return makerMarkoutUsd - day.protoFeeUsd - day.covTollUsd + day.indexFeeUsd + day.yieldUsd + day.writedownUsd;
}

/** Registry-decimals valuation for the stable legs (USD = $1). Non-stable and
 *  unregistered legs return undefined: the caller prices those from the pricer. */
export function stableValuer(stables: ReadonlyMap<string, number>): BtrLpValuer {
  return (token, raw) => {
    const decimals = stables.get(token);
    return decimals === undefined ? undefined : fromUnits(raw, decimals);
  };
}
