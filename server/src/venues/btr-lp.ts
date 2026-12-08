import { parseAbi } from 'viem';
import { fromUnits } from '../util.js';

/**
 * BTR LP-level accounting: what the pool's LIQUIDITY PROVIDERS earned, as
 * opposed to what each fill was worth against the mid (the markout PnL in
 * venues/btr.ts). Two on-chain sources feed it, both already in the pool's
 * `logSources`:
 *
 *  - `Swapped`: the LP fee of every swap is credited to the OUT leg's liquidity
 *    index. `fees` = protoFee | lpFee << 128, both in tokenOut units, and the
 *    post-swap index rides in `outState` (bits 128..199). A swap emits no
 *    `IndexUpdated`, so this is the only record of swap fees.
 *  - `IndexUpdated(token, index, reserves, liabilities, reason)`: every other
 *    credit or write-down of a leg's index. `reason` (PoolConstantsLib):
 *    0 DONATE, 1 YIELD (hook NAV, booked by hookCreditYield and the restore
 *    path), 3 WRITEDOWN (loss, index down), 4 FEE (flash/non-swap LP fee),
 *    5 EXIT_KEEP (an early exit's withheld claim, to the remaining shares).
 *    `index` and `liabilities` are the POST-event values (checked against
 *    getAsset at the event's block for one YIELD and one WRITEDOWN).
 *
 * The index is the sole share↔value converter, so a credit of `c` tokens on a
 * leg with liabilities `L` moves the index by c/L, and a write-down moves it
 * the other way. That gives one accrual formula for every event:
 *
 *   accrual = L_post × (1 − index_pre / index_post)     (tokens, signed)
 *
 * and for a swap the accrual is `lpFee`. Checked against the chain on
 * 2026-12-07: the summed per-swap lpFee/L_post is within 2e-4 relative of each
 * leg's index growth over the day, and within 8e-6 on a 16-swap USDC window.
 * The residual is not fully explained (not the treasury face alone); it is
 * far below the fee itself.
 *
 * Index events need the index BEFORE the first event a window sees for each
 * leg. That is a seed read (getAsset at the window's first block). Without a
 * seed the event still counts, but its accrual is skipped and reported as
 * `unseeded`, never guessed. Swap fees need no seed.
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

const lpAbi = parseAbi([
  'event IndexUpdated(address indexed token, uint256 index, uint128 reserves, uint128 liabilities, uint8 reason)',
  'event Swapped(address indexed sender, address indexed recipient, address indexed tokenIn, address tokenOut, uint256 amounts, uint256 fees, uint256 prices, uint256 outBook, uint256 outState)',
]);
/** The two event declarations this module reads, for log fetching and fixtures. */
export const BTR_LP_EVENTS = lpAbi;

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
  /** IndexUpdated reason; null for a swap */
  reason: number | null;
  /** swap only: LP fee credited to the leg, raw token units; 0 for index events */
  lpFee: bigint;
  /** swap only: protocol fee booked as treasury face, raw token units */
  protoFee: bigint;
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
      index, liabilities, reason, lpFee: 0n, protoFee: 0n,
    };
  } catch {
    return null;
  }
}

/** decodeEventLog output (`args`) of a Swapped log, as the LP fee and index
 *  of its OUT leg. Null when not a Swapped or the words do not parse. */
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
    };
  } catch {
    return null;
  }
}

/** The signed LP-claim change of one index event, in raw token units.
 *  0 when either index is 0 (a wiped leg multiplies back to 0; nothing to read). */
export function btrIndexAccrual(indexPre: bigint, ev: Pick<BtrLpEvent, 'index' | 'liabilities'>): bigint {
  if (indexPre <= 0n || ev.index <= 0n) return 0n;
  // exact integer form of L_post × (1 − pre/post); truncates toward zero (raw units)
  return (ev.liabilities * (ev.index - indexPre)) / ev.index;
}

/** The UTC day (YYYY-MM-DD) a unix-seconds timestamp falls in. */
export function utcDayOf(tsSec: number): string {
  return new Date(tsSec * 1000).toISOString().slice(0, 10);
}

/** One UTC day of LP accounting, USD. Every component is an accrual to the
 *  LP claim except `writedownUsd` and the unpriced/unseeded counters. */
export interface BtrLpDay {
  utcDay: string;
  /** Swap LP fees (Swapped.fees, lpFee) + FEE-reason index credits */
  feeUsd: number;
  /** YIELD-reason index credits (hook NAV) */
  yieldUsd: number;
  /** DONATE-reason index credits */
  donateUsd: number;
  /** EXIT_KEEP-reason index credits (an exiting LP's withheld claim) */
  exitKeepUsd: number;
  /** WRITEDOWN-reason index moves (negative when a loss is written down) */
  writedownUsd: number;
  /** index events whose accrual was skipped because no seed index was known */
  unseeded: number;
  /** events whose leg could not be valued in USD (no price) */
  unpriced: number;
  events: number;
}

/** USD value of `raw` units of `token`, or undefined when the caller cannot price it. */
export type BtrLpValuer = (token: string, raw: bigint) => number | undefined;

/**
 * Fold a window's LP events into UTC days. `events` need not be sorted: they
 * are replayed in (block, logIndex) order per (pool, leg) chain, so each index
 * event's pre-index is the previous post-index of its chain (a swap's or an
 * index event's), and the first one falls back to `seeds`, keyed by `legKey`.
 *
 * `tsOfBlock` gives the block timestamp (seconds). A window's own blocks only;
 * the caller supplies the seeds for the first block it reads.
 */
export function aggregateBtrLp(
  events: readonly BtrLpEvent[],
  seeds: ReadonlyMap<string, bigint>,
  tsOfBlock: (blockNumber: number) => number,
  valueUsd: BtrLpValuer,
): BtrLpDay[] {
  const ordered = [...events].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const last = new Map<string, bigint>(seeds);
  const days = new Map<string, BtrLpDay>();
  const dayOf = (ts: number) => {
    const utcDay = utcDayOf(ts);
    let d = days.get(utcDay);
    if (!d) {
      d = { utcDay, feeUsd: 0, yieldUsd: 0, donateUsd: 0, exitKeepUsd: 0, writedownUsd: 0, unseeded: 0, unpriced: 0, events: 0 };
      days.set(utcDay, d);
    }
    return d;
  };

  for (const ev of ordered) {
    const chain = legKey(ev.pool, ev.token);
    const pre = last.get(chain);
    last.set(chain, ev.index);
    const d = dayOf(tsOfBlock(ev.blockNumber));
    d.events++;

    // tokens credited to LPs by this event, raw units
    let raw: bigint;
    if (ev.kind === 'swap') {
      raw = ev.lpFee;
    } else {
      if (pre === undefined) {
        d.unseeded++;
        continue;
      }
      raw = btrIndexAccrual(pre, ev);
    }
    const usd = valueUsd(ev.token, raw);
    if (usd === undefined || !Number.isFinite(usd)) {
      d.unpriced++;
      continue;
    }
    if (ev.kind === 'swap' || ev.reason === BTR_LP_REASON.FEE) d.feeUsd += usd;
    else if (ev.reason === BTR_LP_REASON.YIELD) d.yieldUsd += usd;
    else if (ev.reason === BTR_LP_REASON.DONATE) d.donateUsd += usd;
    else if (ev.reason === BTR_LP_REASON.EXIT_KEEP) d.exitKeepUsd += usd;
    else if (ev.reason === BTR_LP_REASON.WRITEDOWN) d.writedownUsd += usd;
  }
  return [...days.values()].sort((a, b) => (a.utcDay < b.utcDay ? -1 : a.utcDay > b.utcDay ? 1 : 0));
}

/**
 * LP PnL for a day, USD: the pool's markout PnL (the existing fill-level sum,
 * `Σ markout_bps × usd / 1e4`, which is the adverse-selection side) plus the
 * LP credits that are income (fees, yield, donations, exit-keep).
 *
 * Write-downs are NOT added. A write-down is the on-chain realisation of a
 * loss that is already in the markouts of the fills that caused it, so adding
 * it would count that loss twice. It is reported next to this number, not in
 * it. ponytail: revisit once a fill-level loss attribution exists to check the
 * overlap against.
 */
export function btrLpPnlUsd(day: Pick<BtrLpDay, 'feeUsd' | 'yieldUsd' | 'donateUsd' | 'exitKeepUsd'>, markoutPnlUsd: number): number {
  return markoutPnlUsd + day.feeUsd + day.yieldUsd + day.donateUsd + day.exitKeepUsd;
}

/** Registry-decimals valuation for the stable legs (USD = $1). Non-stable and
 *  unregistered legs return undefined: the caller prices those from the pricer. */
export function stableValuer(stables: ReadonlyMap<string, number>): BtrLpValuer {
  return (token, raw) => {
    const decimals = stables.get(token);
    return decimals === undefined ? undefined : fromUnits(raw, decimals);
  };
}
