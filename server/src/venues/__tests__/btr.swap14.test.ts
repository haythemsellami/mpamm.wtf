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
import { describe, expect, it } from 'vitest';
import { TOKENS } from '@shared';
import { shortHex } from '../../util.js';
import { BtrLegResolver, legTokenSlot } from '../btr-legs.js';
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

  it('drops a fill whose pair is not a registered market (USDT0 against USDC has no ETH market)', () => {
    const usdt = FX.logs.find((l: any) => l.expected.tokenIn === USDT0);
    const fill = decodeBtrSwap14(asCoreLog(usdt.log), 1_000, { tokenIn: usdt.expected.tokenIn, tokenOut: usdt.expected.tokenOut }, usdForToken);
    expect(fill).toBeNull();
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

describe('BtrLegResolver', () => {
  /** storage as history: slot → [fromBlock, word] entries, the last one at or before the read block */
  const storage = (history: Map<bigint, Array<[bigint, `0x${string}`]>>) => {
    const reads: string[] = [];
    const client: any = {
      getStorageAt: async ({ slot, blockNumber }: { slot: string; blockNumber: bigint }) => {
        reads.push(`${slot}@${blockNumber}`);
        const entries = history.get(BigInt(slot)) ?? [];
        let out: `0x${string}` | undefined;
        for (const [from, w] of entries) if (from <= blockNumber) out = w;
        return out;
      },
    };
    return { client, reads };
  };
  const POOL = BTR_POOL;
  const base = () => new Map<bigint, Array<[bigint, `0x${string}`]>>([
    [5n, [[0n, TAG14]]],
    [legTokenSlot(0), [[0n, tokenWord(USDC)]]],
    [legTokenSlot(1), [[0n, tokenWord(WETH)]]],
  ]);

  it('returns the token behind each id at the block it is asked for', async () => {
    const { client } = storage(base());
    const r = new BtrLegResolver();
    expect(await r.tokenOf(client, POOL, 0, 100n)).toBe(USDC);
    expect(await r.tokenOf(client, POOL, 1, 100n)).toBe(WETH);
  });

  it('serves a cached read at or after its block, and reads again before it', async () => {
    const { client, reads } = storage(base());
    const r = new BtrLegResolver();
    await r.tokenOf(client, POOL, 0, 100n);
    const first = reads.length;
    await r.tokenOf(client, POOL, 0, 150n);
    expect(reads.length).toBe(first); // cache hit
    await r.tokenOf(client, POOL, 0, 90n);
    expect(reads.length).toBeGreaterThan(first); // earlier block: not served from the cache
  });

  it('refuses a pool that is not on layout 14, and an empty leg (never a guessed token)', async () => {
    const h = base();
    h.set(5n, [[0n, word(13n << 112n)]]);
    await expect(new BtrLegResolver().tokenOf(storage(h).client, POOL, 0, 100n)).rejects.toThrow(/layout tag 13/);
    const e = base();
    e.set(legTokenSlot(7), [[0n, word(0n)]]);
    await expect(new BtrLegResolver().tokenOf(storage(e).client, POOL, 7, 100n)).rejects.toThrow(/empty/);
  });

  it('re-reads after forget() (a retier or migration moved the ids)', async () => {
    const h = base();
    h.get(legTokenSlot(1))!.push([150n, tokenWord(USDT0)]);
    const { client } = storage(h);
    const r = new BtrLegResolver();
    expect(await r.tokenOf(client, POOL, 1, 100n)).toBe(WETH);
    r.forget(POOL);
    expect(await r.tokenOf(client, POOL, 1, 160n)).toBe(USDT0);
  });
});

describe('BTR adapter decode, Swap14 with a retier in between', () => {
  it('forgets the cached legs at LegsRetiered, so a later swap reads the moved token', async () => {
    const h = new Map<bigint, Array<[bigint, `0x${string}`]>>([
      [5n, [[0n, TAG14]]],
      [legTokenSlot(0), [[0n, tokenWord(USDC)]]],
      // id 1 is WETH until block 150, then USDT0 (a synthetic retier for this test)
      [legTokenSlot(1), [[0n, tokenWord(WETH)], [150n, tokenWord(USDT0)]]],
    ]);
    const client: any = {
      getStorageAt: async ({ slot, blockNumber }: { slot: string; blockNumber: bigint }) => {
        let out: `0x${string}` | undefined;
        for (const [from, w] of h.get(BigInt(slot)) ?? []) if (from <= blockNumber) out = w;
        return out;
      },
    };
    // the fixture swap (ids 0 → 1, USDC in → WETH out), placed at two blocks
    const swap = FX.logs.find((l: any) => l.expected.tokenIn === USDC && l.expected.tokenOut === WETH);
    const first = { ...asCoreLog(swap.log), blockNumber: 100n };
    const retier = { eventName: 'LegsRetiered', address: BTR_POOL, blockNumber: 150n, logIndex: 0, args: {} };
    const second = { ...asCoreLog(swap.log), blockNumber: 160n, logIndex: 1 };
    const adapter = createBtrAdapter();
    const fills = await adapter.decode(
      { client, pricer: { usdForToken } } as any,
      { pool: [first, retier, second] },
      () => 1_000,
      new Set(),
    );
    // After the retier id 1 is USDT0, so the second swap is USDC → USDT0, which is
    // not a market and is dropped. Without forget() the cached WETH would book it
    // as a second ETH/USDC fill, and this assertion would fail.
    expect(fills.map((f) => f.market)).toEqual(['ETH/USDC']);
  });
});
