import { parseAbi } from 'viem';

/**
 * BTR pool event decoders for the LP PnL walk (lp-nav-walk.ts). Pure: viem-decoded
 * logs in, BtrLpEvent out. IndexUpdated moves one leg's index (its reason says
 * why). Swapped moves the OUT leg's index inside the swap and carries the swap's
 * LP fee, protocol fee and coverage toll. The signatures are checked against the
 * adapter source in lp-nav-events.test.ts.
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
  /** IndexUpdated reason; null for a swap. May be any uint8; BTR_LP_REASON lists the known values. */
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

