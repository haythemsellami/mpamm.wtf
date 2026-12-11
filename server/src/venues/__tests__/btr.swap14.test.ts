// BTR v14 `Swap14` decode on recorded Monad mainnet logs (fixtures/btr-swap14.json,
// read from HyperSync). Pool v2 emits Swap14 from block 128,886,293 (2026-12-08
// 02:09:50Z), names its legs by id, and carries amounts in w2 (in | out << 128).
// The expected tokens are the ERC-20s that moved into and out of the pool in the
// same tx, matched on amount. Hand check, from the raw words:
//   128888591 #195  USDC 40.961902 in  -> WETH 0.028553034329801528 out  => buy  @ 1434.59
//   128896330 #93   USDC 674.746404 in -> WETH 0.472432650061550803 out  => buy  @ 1428.24
//   128897319 #910  WETH 1.965713485842157585 in -> USDC 2802.706980 out => sell @ 1425.80
//   128959451 #101  USDC 400 in        -> WETH 0.276978103558043407 out  => buy  @ 1444.16
//   128938707 #39   USDT0 3203.367128 in -> USDC out: no ETH market, so no fill
import { readFileSync } from 'node:fs';
import { decodeEventLog } from 'viem';
import { describe, expect, it } from 'bun:test';
import { TOKENS } from '@shared';
import { shortHex } from '../../util.js';
import { BtrLegPermanent, BtrLegResolver, legTokenSlot } from '../btr-legs.js';
import { BTR_POOL, createBtrAdapter, decodeBtrSwap14, swap14LegIds } from '../btr.js';

const FX = JSON.parse(readFileSync(new URL('./fixtures/btr-swap14.json', import.meta.url), 'utf8'));
const abi = createBtrAdapter().logSources()[0].events as any[];

/** a raw log as the core hands it to decode(): viem-decoded args, bigint block, numeric index. */
const asCoreLog = (raw: any) => ({
  ...raw,
  blockNumber: BigInt(raw.blockNumber),
  logIndex: Number(raw.logIndex),
  ...(decodeEventLog({ abi, data: raw.data, topics: raw.topics }) as any),
});
const ETH_USD = 3_000;
/** stables at $1, WETH at one fixed price, nothing else priced */
const usdForToken = (key: string, amount: number) =>
  TOKENS[key].stable ? amount : key === 'WETH' ? amount * ETH_USD : 0;
const tsOf = () => 1_796_695_790_000;

const ADDR = (hexAddr: string) => hexAddr.toLowerCase();
const WETH = ADDR('0xee8c0e9f1bffb4eb878d8f15f368a02a35481242');
const USDC = ADDR('0x754704bc059f8c67012fed69bc8a327a5aafb603');
const USDT0 = ADDR('0xe7cd86e13ac4309349f30b3435a9d337750fc82d');
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}` as const;
const tokenWord = (addr: string) => word(BigInt(addr));
const TAG14 = word(14n << 112n);

describe('BTR Swap14 decode', () => {
  const registered = FX.logs.filter((l: any) => l.expected.tokenOut !== USDT0 && l.expected.tokenIn !== USDT0);

  it('decodes each registered v14 fill to its tokens, amounts and USD', () => {
    expect(registered).toHaveLength(4);
    for (const { log, expected } of registered) {
      const args = asCoreLog(log);
      const legs = { tokenIn: expected.tokenIn, tokenOut: expected.tokenOut };
      const fill = decodeBtrSwap14(args, 1_000, legs, usdForToken);
      expect(fill, log.transactionHash).not.toBeNull();
      const amountIn = BigInt(expected.amountIn), amountOut = BigInt(expected.amountOut);
      const buy = expected.tokenIn === USDC;
      // ETH/USDC: the stable USDC leg is the quote, WETH the base
      const baseAmount = Number(buy ? amountOut : amountIn) / 1e18;
      const quoteAmount = Number(buy ? amountIn : amountOut) / 1e6;
      expect(fill).toMatchObject({
        id: `btr-${log.transactionHash}-${log.logIndex}`,
        venueId: 'btr',
        market: 'ETH/USDC',
        side: buy ? 'buy' : 'sell',
        category: 'UNKNOWN',
        txHash: log.transactionHash,
        pool: `btr ${BTR_POOL.slice(0, 10)}`,
        blockNumber: log.blockNumber,
        ts: 1_000,
        to: shortHex(expected.recipient),
      });
      expect(fill!.baseAmount).toBeCloseTo(baseAmount, 12);
      expect(fill!.usd).toBeCloseTo(quoteAmount, 6);
      expect(fill!.execPx).toBeCloseTo(quoteAmount / baseAmount, 6);
    }
  });

  it('books the recorded stable cross (USDT0 in, USDC out) on USDC/USDT0 as a buy of USDC', () => {
    // tx 0x6468dfa7…, block 128,938,707: 3,203.367128 USDT0 in, 3,200.437925 USDC out
    // (the pool's ERC-20 transfers in the same tx carry the same amounts)
    const usdt = FX.logs.find((l: any) => l.expected.tokenIn === USDT0);
    const fill = decodeBtrSwap14(asCoreLog(usdt.log), 1_000, { tokenIn: usdt.expected.tokenIn, tokenOut: usdt.expected.tokenOut }, usdForToken)!;
    expect(fill.market).toBe('USDC/USDT0');
    expect(fill.side).toBe('buy');
    expect(fill.baseAmount).toBeCloseTo(3200.437925, 6);
    expect(fill.usd).toBeCloseTo(3203.367128, 6); // the USDT0 leg, at $1
    expect(fill.execPx).toBeCloseTo(3203.367128 / 3200.437925, 9); // USDT0 per USDC, fee-inclusive
  });

  it('reads the leg ids from the swap words (w0: inId@160, outId@168)', () => {
    for (const { log, expected } of FX.logs) {
      expect(swap14LegIds(asCoreLog(log))).toEqual({ inId: expected.inId, outId: expected.outId });
    }
  });

  it('locates a leg token word from the v14 layout (LayoutV14Lib legBase + LO_TOK)', () => {
    expect(legTokenSlot(0)).toBe(48n); // 45 + 0 + 3
    expect(legTokenSlot(1)).toBe(52n);
    expect(legTokenSlot(3)).toBe(60n);
    expect(legTokenSlot(11)).toBe(92n); // last hot leg
    expect(legTokenSlot(12)).toBe(131n); // first warm-A: 128 + 0 + 3
    expect(legTokenSlot(43)).toBe(255n);
    expect(legTokenSlot(44)).toBe(259n); // first warm-B: 256 + 0 + 3
    expect(legTokenSlot(63)).toBe(335n);
    expect(() => legTokenSlot(64)).toThrow();
    expect(() => legTokenSlot(-1)).toThrow();
  });
});

/** storage as history: slot → [fromBlock, word] entries, the last one at or before the read block */
type History = Map<bigint, Array<[bigint, `0x${string}`]>>;
const chainAt = (history: History) => {
  const reads: string[] = [];
  const client: any = {
    getStorageAt: async ({ slot, blockNumber }: { slot: string; blockNumber: bigint }) => {
      reads.push(`${BigInt(slot)}@${blockNumber}`);
      let out: `0x${string}` | undefined;
      for (const [from, w] of history.get(BigInt(slot)) ?? []) if (from <= blockNumber) out = w;
      return out;
    },
  };
  return { client, reads };
};
const POOL = BTR_POOL;
/** pool on layout 14; leg 0 = USDC; leg 1 = WETH from genesis, USDT0 from `moveAt` (end-state of that block) */
const legsHistory = (moveAt?: bigint): History => {
  const h: History = new Map([
    [5n, [[0n, TAG14]]],
    [legTokenSlot(0), [[0n, tokenWord(USDC)]]],
    [legTokenSlot(1), [[0n, tokenWord(WETH)]]],
  ]);
  if (moveAt !== undefined) h.get(legTokenSlot(1))!.push([moveAt, tokenWord(USDT0)]);
  return h;
};

describe('BtrLegResolver', () => {
  it('returns the token behind each id as of the block before the swap', async () => {
    const { client, reads } = chainAt(legsHistory());
    const r = new BtrLegResolver();
    expect(await r.tokenAt(client, POOL, 0, 101n)).toBe(USDC as never);
    expect(await r.tokenAt(client, POOL, 1, 101n)).toBe(WETH as never);
    expect(reads.every((x) => x.endsWith('@100'))).toBe(true); // block−1, never the swap's own block
  });

  it('never serves a read across blocks: an older block is read again, not taken from a later one', async () => {
    const { client, reads } = chainAt(legsHistory(150n));
    const r = new BtrLegResolver();
    expect(await r.tokenAt(client, POOL, 1, 100n)).toBe(WETH as never); // reads 99
    expect(await r.tokenAt(client, POOL, 1, 151n)).toBe(USDT0 as never); // reads 150
    expect(await r.tokenAt(client, POOL, 1, 100n)).toBe(WETH as never); // exact key 99: still WETH
    expect(await r.tokenAt(client, POOL, 1, 151n)).toBe(USDT0 as never);
    expect(reads.filter((x) => x === `${legTokenSlot(1)}@99`)).toHaveLength(1); // one read per (block, id)
  });

  it('applies a same-block retier: idA takes tokenB and idB takes tokenA', async () => {
    const { client } = chainAt(legsHistory());
    const r = new BtrLegResolver();
    // LegsRetiered(idA=1, idB=5, tokenA=WETH, tokenB=USDT0) in block 100 (args carry pre-move tokens)
    r.retiered(POOL, 100n, 1, 5, WETH, USDT0);
    expect(await r.tokenAt(client, POOL, 1, 100n)).toBe(USDT0 as never);
    expect(await r.tokenAt(client, POOL, 5, 100n)).toBe(WETH as never);
    // the overlay is for that block only
    expect(await r.tokenAt(client, POOL, 1, 101n)).toBe(WETH as never);
  });

  it('refuses a pool that is not on layout 14, and an empty leg, as permanent (never a guessed token)', async () => {
    const h = legsHistory();
    h.set(5n, [[0n, word(13n << 112n)]]);
    const e1 = new BtrLegResolver().tokenAt(chainAt(h).client, POOL, 0, 101n);
    await expect(e1).rejects.toThrow(/layout tag 13/);
    await expect(e1).rejects.toBeInstanceOf(BtrLegPermanent);
    const e = legsHistory();
    e.set(legTokenSlot(7), [[0n, word(0n)]]);
    const e2 = new BtrLegResolver().tokenAt(chainAt(e).client, POOL, 7, 101n);
    await expect(e2).rejects.toThrow(/empty/);
    await expect(e2).rejects.toBeInstanceOf(BtrLegPermanent);
  });

  it('treats an RPC failure as transient (not permanent), so the caller holds the cursor', async () => {
    const client: any = { getStorageAt: async () => { throw new Error('rpc timeout'); } };
    const err = await new BtrLegResolver().tokenAt(client, POOL, 0, 101n).catch((x) => x);
    expect(err.message).toBe('rpc timeout');
    expect(err).not.toBeInstanceOf(BtrLegPermanent);
  });
});

describe('BTR adapter decode, Swap14 around LegsRetiered in the same block', () => {
  // the fixture swap: ids 0 (USDC) → 1 (WETH), a buy of ETH on ETH/USDC
  const swap = FX.logs.find((l: any) => l.expected.tokenIn === USDC && l.expected.tokenOut === WETH);
  const at = (raw: any, blockNumber: bigint, logIndex: number) => ({ ...asCoreLog(raw), blockNumber, logIndex });
  const retier = (logIndex: number, args: Record<string, unknown>) => ({
    eventName: 'LegsRetiered', address: BTR_POOL, blockNumber: 100n, logIndex, args,
  });
  /** the block's end state has leg 1 = USDT0 after the retier; its start state (block 99) has WETH */
  const decodeWith = (client: any, pool: unknown[]) => {
    const adapter = createBtrAdapter();
    const notes: Array<[string, string]> = [];
    const ctx: any = { client, pricer: { usdForToken }, note: (c: string, m: string) => notes.push([c, m]) };
    return { notes, fills: adapter.decode(ctx, { pool: pool as any[] }, () => 1_000, new Set()) as Promise<any[]> };
  };
  const retierArgs = { idA: 1, idB: 5, tokenA: WETH, tokenB: USDT0 };

  it('swap then retier in one block: the swap books the pre-retier token (WETH), not the end-of-block one', async () => {
    const { client } = chainAt(legsHistory(100n));
    const { fills } = decodeWith(client, [at(swap.log, 100n, 0), retier(1, retierArgs)]);
    const got = await fills;
    expect(got.map((f) => f.market)).toEqual(['ETH/USDC']);
    expect(got[0].side).toBe('buy');
  });

  it('retier then swap in one block: the swap books the post-retier token (USDT0), not WETH', async () => {
    const { client } = chainAt(legsHistory(100n));
    const { fills, notes } = decodeWith(client, [retier(0, retierArgs), at(swap.log, 100n, 1)]);
    // leg 1 holds USDT0 after the retier, so USDC → leg 1 is a sale of USDC on USDC/USDT0
    // (the amounts are the fixture's WETH swap: only the market and side are asserted)
    const got = await fills;
    expect(got.map((f) => f.market)).toEqual(['USDC/USDT0']);
    expect(got[0].side).toBe('sell');
    expect(notes).toEqual([]);
  });

  it('skips a permanent leg failure with a note naming the tx, and keeps decoding later logs', async () => {
    const h = legsHistory();
    h.set(legTokenSlot(7), [[0n, word(0n)]]); // leg 7 empty
    const { client } = chainAt(h);
    // same swap words, but the outId is 7 (empty): w0 bits 168..175
    const base = asCoreLog(swap.log) as any;
    const w0 = (BigInt(base.args.w0) & ~(0xffn << 168n)) | (7n << 168n);
    const emptyLeg = { ...base, blockNumber: 100n, logIndex: 0, args: { ...base.args, w0 } };
    const good = at(swap.log, 101n, 0);
    const { fills, notes } = decodeWith(client, [emptyLeg, good]);
    const got = await fills;
    expect(got.map((f) => f.blockNumber)).toEqual([101]);
    expect(notes).toHaveLength(1);
    expect(notes[0][0]).toBe('venue.decode.skipped');
    expect(notes[0][1]).toContain(swap.log.transactionHash);
    expect(notes[0][1]).toMatch(/empty/);
  });

  it('rethrows a transient RPC failure so the core holds the cursor', async () => {
    const client: any = { getStorageAt: async () => { throw new Error('rpc timeout'); } };
    const { fills, notes } = decodeWith(client, [at(swap.log, 100n, 0)]);
    await expect(fills).rejects.toThrow('rpc timeout');
    expect(notes).toEqual([]);
  });
});
