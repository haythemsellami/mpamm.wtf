import { decodeBtrIndexUpdated, decodeBtrSwapLpFee, BTR_LP_REASON, type BtrLpEvent } from './venues/btr-lp.js';
import { walkLpNav, type LegSeed, type LpNavInc, type LpNavKind, type WalkEvent } from './lp-nav.js';

/** The pre-v14 walk's log reader. Shared by the tracker and the check scripts,
 *  so both run the same code on the same decoded logs (no second implementation). */

const ZERO = '0x0000000000000000000000000000000000000000';

/** The breakdown kind of one pre-v14 index event. Swapped (the swap LP fee) is 'swap'. */
export function kindOfIndexEvent(ev: BtrLpEvent): LpNavKind {
  if (ev.kind === 'swap') return 'swap';
  switch (ev.reason) {
    case BTR_LP_REASON.FEE: return 'fee';
    case BTR_LP_REASON.YIELD: return 'yield';
    case BTR_LP_REASON.WRITEDOWN: return 'writedown';
    default: return 'other';
  }
}

/**
 * Decoded pre-v14 logs → increments (lp-nav.ts walkLpNav).
 *  - poolLogs: viem-decoded logs of the pool (IndexUpdated, Swapped; others ignored)
 *  - lpLogs: viem-decoded Transfer logs of the LP tokens. A mint (from 0) adds
 *    supply, a burn (to 0) removes it, any other transfer moves no supply.
 *  - legByLp: LP token address (lowercase) → leg (lowercase)
 *  - seeds: each leg's state before the first log in the window
 */
export function preV14Increments(
  poolLogs: readonly any[],
  lpLogs: readonly any[],
  legByLp: ReadonlyMap<string, string>,
  seeds: ReadonlyMap<string, LegSeed>,
): { incs: LpNavInc[]; state: Map<string, LegSeed> } {
  const events: WalkEvent[] = [];
  for (const log of poolLogs) {
    const ev = decodeBtrIndexUpdated(log) ?? decodeBtrSwapLpFee(log);
    if (!ev) continue;
    events.push({ type: 'index', leg: ev.token, block: ev.blockNumber, logIndex: ev.logIndex, index: ev.index, kind: kindOfIndexEvent(ev) });
  }
  for (const log of lpLogs) {
    const leg = legByLp.get(String(log?.address ?? '').toLowerCase());
    if (!leg) continue;
    const from = String(log?.args?.from ?? '').toLowerCase();
    const to = String(log?.args?.to ?? '').toLowerCase();
    const value = BigInt(log?.args?.value ?? 0);
    const mint = from === ZERO && to !== ZERO;
    const burn = to === ZERO && from !== ZERO;
    if (!mint && !burn) continue;
    events.push({ type: 'supply', leg, block: Number(log.blockNumber), logIndex: Number(log.logIndex), delta: mint ? value : -value });
  }
  return walkLpNav(events, seeds);
}
