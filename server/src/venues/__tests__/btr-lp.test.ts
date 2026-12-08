// BTR LP accounting on recorded Monad mainnet logs (fixtures/btr-lp.json).
// The 16 USDC-out swaps are the last 16 of 2026-12-07 UTC. `expected` (lpFee,
// protoFee, covToll sums and the final index) was summed in python from the raw
// data words, not from this module. The two IndexUpdated logs were each checked
// against getAsset at their own block.
import { readFileSync } from 'node:fs';
import { decodeEventLog, encodeEventTopics } from 'viem';
import { describe, expect, it } from 'vitest';
import { createBtrAdapter } from '../btr.js';
import {
  BTR_LP_EVENTS, BTR_LP_REASON, aggregateBtrLp, btrExitKeepAccrual, btrIndexAccrual, btrLpPnlUsd,
  decodeBtrIndexUpdated, decodeBtrSwapLpFee, legKey, makerMarkoutFromTakerSum, stableValuer, utcDayOf,
  type BtrLpEvent,
} from '../btr-lp.js';

const FX = JSON.parse(readFileSync(new URL('./fixtures/btr-lp.json', import.meta.url), 'utf8'));
const USDC = '0x754704bc059f8c67012fed69bc8a327a5aafb603';
const WETH = '0xee8c0e9f1bffb4eb878d8f15f368a02a35481242';
const TOKEN_0BB150 = '0x0bb150dfa86ea5d7742f07fefcd8e8eda81d64ef';
const WAD = 10n ** 18n;

/** a raw log as the core hands it to decode(): viem-decoded args, bigint block, numeric index. */
const asCoreLog = (raw: any) => ({
  ...raw,
  blockNumber: BigInt(raw.blockNumber),
  logIndex: Number(raw.logIndex),
  ...(decodeEventLog({ abi: BTR_LP_EVENTS as any, data: raw.data, topics: raw.topics }) as any),
});
/** block → timestamp, linear across UTC 2026-12-07 (its first block is 128,574,285,
 *  its last is 128,860,516), so the 16 window swaps all fall on that day */
const DAY0 = Date.UTC(2026, 11, 7) / 1000;
const tsOfBlock = (bn: number) => DAY0 + Math.floor(((bn - 128574285) * 86400) / 286232);

const POOL = FX.swapsUsdcOut[0].address.toLowerCase();
const seeds = new Map<string, bigint>([[legKey(POOL, USDC), BigInt(FX.seedIndex)]]);
const usdValuer = stableValuer(new Map([[USDC, 6]]));

describe('BTR LP event decode', () => {
  it('decodes an IndexUpdated YIELD credit to the verified post-event index and liabilities', () => {
    const ev = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[0]));
    expect(ev).toMatchObject({ kind: 'index', pool: FX.indexUpdated[0].address.toLowerCase(), token: WETH, blockNumber: 123113426, reason: BTR_LP_REASON.YIELD });
    expect(ev!.index).toBe(1000037733599353986n);
    expect(ev!.liabilities).toBe(9961125393863161462n);
  });

  it('decodes an IndexUpdated WRITEDOWN', () => {
    const ev = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[1]));
    expect(ev).toMatchObject({ token: TOKEN_0BB150, reason: BTR_LP_REASON.WRITEDOWN, lpFee: 0n });
    expect(ev!.index).toBe(1000073078592700810n);
    expect(ev!.liabilities).toBe(4822585384n);
  });

  it('decodes a Swapped as the LP fee, protocol fee, coverage toll and post-swap index of its OUT leg', () => {
    const ev = decodeBtrSwapLpFee(asCoreLog(FX.swapsUsdcOut[0]));
    expect(ev).toMatchObject({ kind: 'swap', pool: POOL, token: USDC, blockNumber: 128766470, reason: null });
    expect(ev!.lpFee).toBe(7698n);
    expect(ev!.protoFee).toBeGreaterThan(0n);
    expect(ev!.covToll).toBeGreaterThan(0n);
  });

  it('rejects a log that is not the event it claims to be', () => {
    expect(decodeBtrIndexUpdated(asCoreLog(FX.swapsUsdcOut[0]))).toBeNull();
    expect(decodeBtrSwapLpFee(asCoreLog(FX.indexUpdated[0]))).toBeNull();
    expect(decodeBtrIndexUpdated({ eventName: 'IndexUpdated' })).toBeNull();
  });

  it('keeps the event signatures this module reads identical to the adapter source', () => {
    const adapterEvents = createBtrAdapter().logSources()[0].events as any[];
    const swapped = adapterEvents.find((e) => e.name === 'Swapped');
    expect(encodeEventTopics({ abi: [swapped] as any, eventName: 'Swapped' })[0])
      .toBe(encodeEventTopics({ abi: BTR_LP_EVENTS as any, eventName: 'Swapped' })[0]);
  });
});

describe('BTR LP accrual', () => {
  it('a credit of c on liabilities L moves the index by c/L: accrual recovers c', () => {
    // pre 1.0, index grows 1%, liabilities 1000 after the credit
    const pre = 1_000_000_000_000_000_000n;
    expect(btrIndexAccrual(pre, { index: 1_010_000_000_000_000_000n, liabilities: 1000n })).toBe(9n);
  });

  it('a write-down is a negative accrual of the same size', () => {
    const pre = 1_000_000_000_000_000_000n;
    expect(btrIndexAccrual(pre, { index: 990_000_000_000_000_000n, liabilities: 990n })).toBe(-10n);
  });

  it('a wiped leg (index 0) accrues nothing instead of dividing by zero', () => {
    expect(btrIndexAccrual(0n, { index: 5n, liabilities: 10n })).toBe(0n);
    expect(btrIndexAccrual(5n, { index: 0n, liabilities: 10n })).toBe(0n);
  });

  it('EXIT_KEEP accrues the withheld face at the pre-index; the generic form over all liabilities overstates it', () => {
    // LP-supply face 900, treasury face 100, withheld w = 100 (ColdLP._keep: idx = i0·(lp+w)/lp)
    expect(btrExitKeepAccrual(WAD, 1000n, 1100n)).toBe(100n);
    // the generic L_post × (1 − pre/post) spreads the credit over treasury face too: 110 → floor 109
    expect(btrIndexAccrual(WAD, { index: 1_111_111_111_111_111_111n, liabilities: 1100n })).toBe(109n);
  });
});

describe('BTR LP daily aggregation', () => {
  const swaps = FX.swapsUsdcOut.map((l: any) => decodeBtrSwapLpFee(asCoreLog(l))!);

  it('sums the window swap fees to the python-computed totals (LP fee is a breakdown, protocol fee and toll are not LP)', () => {
    const [day] = aggregateBtrLp(swaps, seeds, tsOfBlock, usdValuer);
    expect(day.utcDay).toBe('2026-12-07');
    expect(day.events).toBe(16);
    // raw USDC: lpFee 1,190,502 · protoFee 132,268 · covToll 1,243,247 (python, FX.expected)
    expect(day.swapLpFeeUsd).toBeCloseTo(Number(FX.expected.usdcWindow.lpFeeSum) / 1e6, 6);
    expect(day.protoFeeUsd).toBeCloseTo(Number(FX.expected.usdcWindow.protoFeeSum) / 1e6, 6);
    expect(day.covTollUsd).toBeCloseTo(Number(FX.expected.usdcWindow.covTollSum) / 1e6, 6);
    expect(day.indexFeeUsd).toBe(0);
    expect(day.unpriced).toBe(0);
    expect(day.unseeded).toBe(0);
  });

  it("the window's per-swap lpFee/liabilities matches the chain's index growth (not a rounding fluke)", () => {
    const growth = Number(swaps[swaps.length - 1].index) / Number(seeds.get(legKey(POOL, USDC))!) - 1;
    expect(swaps[swaps.length - 1].index).toBe(BigInt(FX.expected.usdcWindow.finalIndex));
    const feeOverLiab = swaps.reduce((s: number, e: any) => s + Number(e.lpFee) / Number(e.liabilities), 0);
    expect(Math.abs(feeOverLiab - growth) / growth).toBeLessThan(1e-5);
    expect(growth).toBeCloseTo(FX.expected.usdcWindow.chainGrowthRel, 12);
  });

  it('a chain index event after a swap on the same (pool, leg) takes the swap post-index as its pre-index', () => {
    const swap = swaps[swaps.length - 1];
    const ev: BtrLpEvent = {
      ...swap, kind: 'index', reason: BTR_LP_REASON.FEE, lpFee: 0n, protoFee: 0n, covToll: 0n,
      blockNumber: swap.blockNumber + 1, logIndex: swap.logIndex + 1,
      index: swap.index + swap.index / 1000n, liabilities: swap.liabilities,
    };
    const expectedRaw = btrIndexAccrual(swap.index, ev);
    expect(expectedRaw).toBeGreaterThan(0n);
    // the window seed is an earlier index: using it instead would give a different accrual
    expect(btrIndexAccrual(BigInt(FX.seedIndex), ev)).not.toBe(expectedRaw);
    const [day] = aggregateBtrLp([swap, ev], seeds, tsOfBlock, usdValuer);
    expect(day.indexFeeUsd).toBeCloseTo(Number(expectedRaw) / 1e6, 12);
    expect(day.unseeded).toBe(0);
  });

  it('a seed taken at the window\'s first block (already post-event) gives a silent 0 accrual; the seed must be the block before', () => {
    const ev = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[0]))!;
    const valuer = (token: string, raw: bigint) => (token === WETH ? Number(raw) / 1e6 : undefined);
    const atFirstBlock = new Map<string, bigint>([[legKey(ev.pool, WETH), ev.index]]);
    const [wrong] = aggregateBtrLp([ev], atFirstBlock, tsOfBlock, valuer);
    expect(wrong.yieldUsd).toBe(0);
    expect(wrong.unseeded).toBe(0);
    const beforeFirstBlock = new Map<string, bigint>([[legKey(ev.pool, WETH), 999_000_000_000_000_000n]]);
    const [right] = aggregateBtrLp([ev], beforeFirstBlock, tsOfBlock, valuer);
    expect(right.yieldUsd).toBeGreaterThan(0);
  });

  it('a credit with no seed is counted as unseeded and books nothing (never guessed)', () => {
    const ev = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[0]))!;
    const [day] = aggregateBtrLp([ev], new Map(), tsOfBlock, usdValuer);
    expect(day.unseeded).toBe(1);
    expect(day.yieldUsd).toBe(0);
  });

  it('keeps index chains per pool: one leg on another pool has its own chain and is not seeded by this one', () => {
    const ev = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[0]))!;
    const elsewhere = { ...ev, pool: `0x${'1'.repeat(40)}` };
    const pool = ev.pool;
    const seedsHere = new Map<string, bigint>([[legKey(pool, WETH), 999_000_000_000_000_000n]]);
    const days = aggregateBtrLp([ev, elsewhere], seedsHere, tsOfBlock, usdValuer);
    expect(days.reduce((s, d) => s + d.unseeded, 0)).toBe(1);
  });

  it('a seeded YIELD books a positive accrual and a seeded WRITEDOWN (index down) a negative one', () => {
    const yieldEv = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[0]))!;
    const wdEv = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[1]))!;
    // synthetic pre-indexes: the window does not carry them. Only the direction is asserted.
    const seedsWeth = new Map<string, bigint>([
      [legKey(yieldEv.pool, WETH), 999_000_000_000_000_000n],
      [legKey(wdEv.pool, TOKEN_0BB150), 1_000_100_000_000_000_000n],
    ]);
    // WETH: 18-dec valuer is not registered here, so value both through a stub
    const valuer = (token: string, raw: bigint) => (token === WETH || token === TOKEN_0BB150 ? Number(raw) / 1e6 : undefined);
    // the two blocks are far apart (different UTC days), so sum across days
    const days = aggregateBtrLp([yieldEv, wdEv], seedsWeth, tsOfBlock, valuer);
    const sum = (k: 'yieldUsd' | 'writedownUsd' | 'unseeded') => days.reduce((s, d) => s + d[k], 0);
    expect(sum('yieldUsd')).toBeGreaterThan(0);
    expect(sum('writedownUsd')).toBeLessThan(0);
    expect(sum('unseeded')).toBe(0);
  });

  it('an IndexUpdated with a retired or unknown reason is counted in unknownReason, not dropped and not booked', () => {
    const ev = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[0]))!;
    const retired = { ...ev, reason: 2 };
    const unknown = { ...ev, reason: 9, blockNumber: ev.blockNumber + 1, logIndex: ev.logIndex + 1 };
    const seedsWeth = new Map<string, bigint>([[legKey(ev.pool, WETH), 999_000_000_000_000_000n]]);
    const [day] = aggregateBtrLp([retired, unknown], seedsWeth, tsOfBlock, usdValuer);
    expect(day.unknownReason).toBe(2);
    expect(day.events).toBe(2);
    expect(day.yieldUsd + day.indexFeeUsd + day.writedownUsd + day.donateUsd + day.exitKeepUsd).toBe(0);
  });

  it('EXIT_KEEP books the withheld face at the pre-index using the chain liabilities from before the exit', () => {
    const swap = swaps[swaps.length - 1];
    // a chain event sets the pre-exit state: index 1.0, liabilities 1000
    const prior = { ...swap, index: WAD, liabilities: 1000n, blockNumber: swap.blockNumber, logIndex: swap.logIndex };
    const exit: BtrLpEvent = {
      ...swap, kind: 'index', reason: BTR_LP_REASON.EXIT_KEEP, lpFee: 0n, protoFee: 0n, covToll: 0n,
      blockNumber: swap.blockNumber + 1, logIndex: swap.logIndex + 1,
      index: 1_111_111_111_111_111_111n, liabilities: 1100n,
    };
    const [day] = aggregateBtrLp([prior, exit], seeds, tsOfBlock, usdValuer);
    expect(day.exitKeepUsd).toBeCloseTo(100 / 1e6, 12);
    expect(day.unseeded).toBe(0);
    // without an earlier chain event the pre-exit liabilities are unknown: unseeded, never guessed
    const [alone] = aggregateBtrLp([exit], seeds, tsOfBlock, usdValuer);
    expect(alone.exitKeepUsd).toBe(0);
    expect(alone.unseeded).toBe(1);
  });

  it('a leg that cannot be priced is counted as unpriced, not dropped and not zero-valued into a total', () => {
    const [day] = aggregateBtrLp(swaps, seeds, tsOfBlock, () => undefined);
    expect(day.unpriced).toBe(16);
    expect(day.swapLpFeeUsd).toBe(0);
    expect(day.protoFeeUsd).toBe(0);
    expect(day.covTollUsd).toBe(0);
  });

  it('an empty window yields no days (not a zero day)', () => {
    expect(aggregateBtrLp([], seeds, tsOfBlock, usdValuer)).toEqual([]);
  });

  it('groups by UTC day and sorts the days', () => {
    const [a] = swaps;
    const later = { ...a, blockNumber: a.blockNumber + 300_000 };
    const days = aggregateBtrLp([later, a], seeds, tsOfBlock, usdValuer);
    expect(days.map((d) => d.utcDay)).toEqual([utcDayOf(tsOfBlock(a.blockNumber)), utcDayOf(tsOfBlock(later.blockNumber))]);
    expect(days[0].utcDay < days[1].utcDay).toBe(true);
  });
});

describe('BTR LP PnL presentation', () => {
  it('takes the MAKER sign from the taker-signed leaderboard sum', () => {
    expect(makerMarkoutFromTakerSum(-5)).toBe(5);
    expect(makerMarkoutFromTakerSum(2.5)).toBe(-2.5);
  });

  it('worked fill, zero drift: the maker markout equals the fees, so LP PnL equals the LP fee only (no double count)', () => {
    const swap = decodeBtrSwapLpFee(asCoreLog(FX.swapsUsdcOut[0]))!;
    const [day] = aggregateBtrLp([swap], seeds, tsOfBlock, usdValuer);
    // exec = mid × (1 − lpFee − protoFee − covToll) on the out leg, so the pool's gain vs mid is all three
    const makerAtMid = day.swapLpFeeUsd + day.protoFeeUsd + day.covTollUsd;
    expect(btrLpPnlUsd(day, makerAtMid)).toBeCloseTo(day.swapLpFeeUsd, 12);
    // and with no fill markout at all, LP PnL is the negative of what is not LP income
    expect(btrLpPnlUsd(day, 0)).toBeCloseTo(-(day.protoFeeUsd + day.covTollUsd), 12);
  });

  it('adds the non-swap FEE credits and yield, and keeps writedowns (a hook loss is never in a markout)', () => {
    const day = { protoFeeUsd: 0, covTollUsd: 0, indexFeeUsd: 2, yieldUsd: 3, writedownUsd: -10 };
    expect(btrLpPnlUsd(day, 1)).toBeCloseTo(-4, 9);
  });

  it('keeps donations and exit-keep outside LP PnL', () => {
    const ev = decodeBtrIndexUpdated(asCoreLog(FX.indexUpdated[0]))!;
    const seedsWeth = new Map<string, bigint>([[legKey(ev.pool, WETH), 999_000_000_000_000_000n]]);
    const valuer = (token: string, raw: bigint) => (token === WETH ? Number(raw) / 1e6 : undefined);
    const [day] = aggregateBtrLp([{ ...ev, reason: BTR_LP_REASON.DONATE }], seedsWeth, tsOfBlock, valuer);
    expect(day.donateUsd).toBeGreaterThan(0);
    expect(btrLpPnlUsd(day, 0)).toBe(0);
  });
});
