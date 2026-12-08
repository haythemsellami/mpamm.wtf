import { parseAbi, type PublicClient } from 'viem';
import { assetForToken, TOKENS } from '@shared';
import { config } from './config.js';
import { archiveClient, blockAtOrAfter, getLogsChunked } from './chain/rpc.js';
import { guardRpcRead } from './chain/failover.js';
import type { VolumeStore, LpNavIncRow, LpNavStateRow } from './db.js';
import type { NoteFn } from './notes.js';
import { directStoreWriter, type StoreWriter } from './persistence.js';
import { BTR_LP_EVENTS } from './venues/btr-lp.js';
import { preV14Increments } from './lp-nav-walk.js';
import {
  BTR_LP_LEGS, CallPacer, HOUR_SEC, incUsd, LP_NAV_POOL_V2_CREATION_BLOCK, LP_NAV_V14_BLOCK, marksIn,
  navIncRaw, priceAtTime, type LpNavKind,
} from './lp-nav.js';
import type { ClosedDayPrices } from './closed-day-prices.js';
import type { UsdPricer } from './pricer.js';

/**
 * BTR LP PnL tracker. Writes lp_nav_inc (one row per index step, lp-nav.ts) and
 * lp_nav_state (each leg's index and supply as of the cursor). Two regimes, split
 * at LP_NAV_V14_BLOCK:
 *
 *  - pre-v14: a block-ordered WALK over IndexUpdated and the out leg of Swapped
 *    (the index moves) and LP-token mint and burn (the supply moves). One row per
 *    index event, priced at the event's own block time (lp-nav-walk.ts does the
 *    pure part).
 *  - v14+: pool v14 emits no index events, so the index and supply are SAMPLED by
 *    eth_call (getAsset + lpToken totalSupply) at each hour start, each Swap14
 *    block and the head. Each step between two samples is one row, priced at the
 *    later sample's time.
 *
 * Crash-safety: rows, leg state and the cursor commit in ONE transaction
 * (StoreWriter.applyLpNav). A failed read throws and holds the cursor: nothing is
 * skipped, nothing is guessed. A row with a non-zero value and no price is stored
 * with usd NULL and makes its day unpriced, never zero.
 *
 * Prices (priceAtTime): a sample at most LP_NAV_LIVE_MAX_AGE_SEC old takes the
 * live price; an older sample (a backfill, or a catch-up) takes the closed-day
 * CEX archive at its own time. The live price is never used for the past.
 */

const CURSOR_KEY = 'lpnav_cursor';
/** Pre-v14 blocks walked per chunk (≈14 h at 0.5 s blocks). */
const WALK_CHUNK_BLOCKS = 100_000;
/** Chunks walked per pass before re-arming, so a long backfill yields to the live path. */
const CHUNKS_PER_PASS = 10;

const poolAbi = parseAbi([
  'function getAsset(address tk) view returns ((uint128 reserves, uint128 liabilities, address anchor, uint96 minLiquidity, uint72 liquidityIndexWad, uint32 minDispersionPbps, uint16 curveId, uint16 minFeePbps, uint16 vegaBps, uint16 depositCapCode, uint8 decimals, uint8 deadSeedPow10, uint16 flags, uint16 maxLiabWeightBps, uint8 oracleBits, uint32 covBits, uint16 kneeBits))',
  'function lpToken(address tk) view returns (address)',
  'event Swap14(uint256 w0, uint256 w1, uint256 w2, uint256 w3, uint256 w4, uint256 w5)',
]);
const lpAbi = parseAbi([
  'function totalSupply() view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const TRANSFER = lpAbi[1];
const SWAP14 = poolAbi[2];
const ZERO = '0x0000000000000000000000000000000000000000';

/** Pacing for eth_call and getBlock reads: at most this many per second. */
export const LP_NAV_READS_PER_SEC = 5;

/** A leg's running state. `lp` null = no LP token (never listed). */
export interface Leg { leg: string; index: bigint; supply: bigint; decimals: number; lp: string | null }

export class LpNavTracker {
  private stopped = false;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private writer: StoreWriter;
  private readonly pacer = new CallPacer(1000 / LP_NAV_READS_PER_SEC);
  private blockTsCache = new Map<number, number>();
  private noted = new Set<string>();

  constructor(
    private client: PublicClient,
    private store: VolumeStore,
    private note: NoteFn,
    private pool: `0x${string}`,
    private pricer: Pick<UsdPricer, 'usdPerToken'>,
    private closed: ClosedDayPrices,
    private degraded: () => boolean = () => false,
    private rpcGeneration: () => number = () => 0,
  ) {
    this.writer = directStoreWriter(store);
  }

  setWriter(writer: StoreWriter): void { this.writer = writer; }

  start(): void { void this.pass(); }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private rpc<T>(read: () => Promise<T>): Promise<T> {
    return guardRpcRead(read, this.degraded, this.rpcGeneration);
  }

  private async read<T>(read: () => Promise<T>): Promise<T> {
    await this.pacer.slot();
    return this.rpc(read);
  }

  private async blockTs(n: number): Promise<number> {
    const hit = this.blockTsCache.get(n);
    if (hit !== undefined) return hit;
    const b = await this.read(() => this.client.getBlock({ blockNumber: BigInt(n) }));
    const ts = Number(b.timestamp);
    if (this.blockTsCache.size > 10_000) this.blockTsCache.clear();
    this.blockTsCache.set(n, ts);
    return ts;
  }

  /** Block X = first block with ts ≥ target. The state for `target` is the one after block X−1. */
  private async stateBlockFor(targetSec: number, hi: number): Promise<number> {
    // every getBlock of the bisection goes through the pacer, not only the first one
    const x = await this.rpc(() => blockAtOrAfter(targetSec, BigInt(hi + 1), (bn) => this.read(() => this.client.getBlock({ blockNumber: bn }) as Promise<{ timestamp: bigint }>)));
    return Number(x) - 1;
  }

  /** USD price of one leg at a sample's time (lp-nav.ts priceAtTime). null = unpriced. */
  private async priceAt(leg: string, tsSec: number): Promise<number | null> {
    const t = Object.values(TOKENS).find((x) => x.address.toLowerCase() === leg);
    const asset = t && !t.stable ? assetForToken(t.address) : undefined;
    return priceAtTime({
      tsSec,
      nowSec: Date.now() / 1000,
      stable: !!t?.stable,
      live: () => (t ? this.pricer.usdPerToken(t.symbol) : 0),
      archive: async () => {
        if (!asset) return null;
        await this.closed.load(asset.key, tsSec * 1000);
        return this.closed.peek(asset.key, tsSec * 1000) ?? null;
      },
    });
  }

  /** Which legs to track: the BTR pool's 13 legs, the registry's tokens, and every leg with stored state. */
  private legSet(): string[] {
    const set = new Set<string>();
    for (const l of BTR_LP_LEGS) set.add(l.leg);
    for (const t of Object.values(TOKENS)) if (t.address.toLowerCase() !== ZERO) set.add(t.address.toLowerCase());
    for (const s of this.store.lpNavStates(this.pool)) set.add(s.leg);
    return [...set];
  }

  /** Read one leg's state at `block` (eth_call). Used to seed a leg with no stored state. */
  private async seedLeg(leg: string, block: number): Promise<Leg> {
    const registry = Object.values(TOKENS).find((x) => x.address.toLowerCase() === leg);
    const known = BTR_LP_LEGS.find((x) => x.leg === leg);
    // before the pool existed there is nothing to read: an empty leg
    if (block < LP_NAV_POOL_V2_CREATION_BLOCK) return { leg, index: 0n, supply: 0n, decimals: registry?.decimals ?? known?.decimals ?? 0, lp: null };
    const tk = leg as `0x${string}`;
    const b = BigInt(block);
    const [asset, lp] = await this.read(() => Promise.all([
      this.client.readContract({ address: this.pool, abi: poolAbi, functionName: 'getAsset', args: [tk], blockNumber: b }),
      this.client.readContract({ address: this.pool, abi: poolAbi, functionName: 'lpToken', args: [tk], blockNumber: b }),
    ]));
    const lpAddr = String(lp).toLowerCase();
    const lpOn = lpAddr !== ZERO;
    const supply = lpOn
      ? await this.read(() => this.client.readContract({ address: lpAddr as `0x${string}`, abi: lpAbi, functionName: 'totalSupply', blockNumber: b }))
      : 0n;
    const a = asset as { liquidityIndexWad: bigint; decimals: number };
    return {
      leg,
      index: BigInt(a.liquidityIndexWad),
      supply,
      decimals: Number(a.decimals) || registry?.decimals || known?.decimals || 0,
      lp: lpOn ? lpAddr : null,
    };
  }

  /** Stored state for every leg as of the cursor, seeding the ones with none. */
  private async legsAt(cursor: number): Promise<Map<string, Leg>> {
    const out = new Map<string, Leg>();
    for (const s of this.store.lpNavStates(this.pool)) {
      out.set(s.leg, { leg: s.leg, index: BigInt(s.indexWad), supply: BigInt(s.supply), decimals: s.decimals, lp: s.lpToken });
    }
    for (const leg of this.legSet()) {
      if (out.has(leg)) continue;
      out.set(leg, await this.seedLeg(leg, cursor));
    }
    return out;
  }

  /** One pass: catch up from the cursor toward head, committing per chunk. */
  private async pass(): Promise<void> {
    if (this.running || this.stopped) return;
    if (this.degraded()) {
      this.timer = setTimeout(() => { void this.pass(); }, config.gasTailMs);
      return;
    }
    this.running = true;
    let behind = false;
    try {
      const head = Number(await this.read(() => this.client.getBlockNumber()));
      behind = await this.catchUp(head);
    } catch (e) {
      this.noteOnce((e as Error).message.slice(0, 80), `LP NAV: pass held at cursor (${(e as Error).message}); retried next pass`);
    } finally {
      this.running = false;
      if (!this.stopped) this.timer = setTimeout(() => { void this.pass(); }, behind ? 1_000 : config.lpNavTailMs);
    }
  }

  /**
   * Catch the store up to `head`, at most `maxChunks` chunks, each committed on its
   * own. Returns true while the cursor is still behind `head`. The live pass uses
   * it; a one-off run over a fixed block uses it too (no timer).
   */
  async catchUp(head: number, maxChunks = CHUNKS_PER_PASS): Promise<boolean> {
    let cursor = Number(this.store.getMeta(CURSOR_KEY) ?? LP_NAV_POOL_V2_CREATION_BLOCK - 1);
    for (let i = 0; i < maxChunks && cursor < head && !this.stopped; i++) {
      const hi = cursor < LP_NAV_V14_BLOCK - 1
        ? Math.min(head, LP_NAV_V14_BLOCK - 1, cursor + WALK_CHUNK_BLOCKS)
        : head;
      if (cursor < LP_NAV_V14_BLOCK - 1) await this.walkPreV14(cursor, hi);
      else await this.sampleV14(cursor, hi);
      cursor = hi;
    }
    return cursor < head;
  }

  /** One increment row, priced at `ts`. Zero raw needs no price. */
  private async incRow(leg: string, block: number, logIndex: number, ts: number, kind: LpNavKind, raw: bigint, decimals: number): Promise<LpNavIncRow> {
    const px = raw === 0n ? null : await this.priceAt(leg, ts);
    return { pool: this.pool.toLowerCase(), leg, block, logIndex, ts, kind, raw: String(raw), usd: incUsd(raw, decimals, px) };
  }

  /** Pre-v14 blocks (cursor, hi]: every index event becomes one row. */
  private async walkPreV14(cursor: number, hi: number): Promise<void> {
    const at = await this.legsAt(cursor);
    const range = { fromBlock: BigInt(cursor + 1), toBlock: BigInt(hi) };
    const archive = (a: { address: unknown; fromBlock: bigint; toBlock: bigint; events?: unknown }) => archiveClient.getLogs(a as any) as Promise<unknown[]>;
    const poolLogs = await this.rpc(() => getLogsChunked({ address: this.pool, events: BTR_LP_EVENTS, ...range }, undefined, archive)) as any[];
    // a leg the walk meets for the first time (IndexUpdated / Swapped) is seeded at the cursor,
    // BEFORE the LP-token logs are fetched: its mints and burns must be in the window too
    for (const log of poolLogs) {
      const tk = String((log?.args as any)?.token ?? (log?.args as any)?.tokenOut ?? '').toLowerCase();
      if (tk && !at.has(tk)) at.set(tk, await this.seedLeg(tk, cursor));
    }
    const lpTokens = [...at.values()].map((l) => l.lp).filter((x): x is string => !!x) as `0x${string}`[];
    const lpLogs = lpTokens.length
      ? await this.rpc(() => getLogsChunked({ address: lpTokens, events: [TRANSFER], ...range }, undefined, archive)) as any[]
      : [];

    const legByLp = new Map<string, string>();
    for (const l of at.values()) if (l.lp) legByLp.set(l.lp, l.leg);
    const seeds = new Map([...at.values()].map((l) => [l.leg, { index: l.index, supply: l.supply, decimals: l.decimals }]));
    const { incs, state } = preV14Increments(poolLogs, lpLogs, legByLp, seeds);
    for (const [leg, s] of state) {
      const l = at.get(leg)!;
      l.index = s.index;
      l.supply = s.supply;
    }
    // block times of the event blocks: a row is priced at its own block's time
    const tsOf = new Map<number, number>();
    for (const b of new Set(incs.map((i) => i.block))) tsOf.set(b, await this.blockTs(b));
    const rows: LpNavIncRow[] = [];
    for (const i of incs) rows.push(await this.incRow(i.leg, i.block, i.logIndex, tsOf.get(i.block)!, i.kind, i.raw, i.decimals));
    await this.commit(rows, at, hi);
  }

  /**
   * v14+ blocks (cursor, hi]: the index and supply are sampled at each hour start,
   * each Swap14 block and the head (so the cursor state is exact at hi). A step
   * between two samples is one row per leg, priced at the later sample's time.
   */
  private async sampleV14(cursor: number, hi: number): Promise<void> {
    const legs = await this.legsAt(cursor);
    const tsCursor = await this.blockTs(cursor);
    const tsHi = await this.blockTs(hi);
    // one sample per block: an hour start (priced at the hour start) or a Swap14 block (priced at its own time)
    const points = new Map<number, number>();
    for (const ts of marksIn(tsCursor + 1, tsHi, HOUR_SEC)) {
      const block = await this.stateBlockFor(ts, hi);
      if (block <= cursor || block > hi) continue;
      points.set(block, ts);
    }
    const swapLogs = await this.rpc(() => getLogsChunked({ address: this.pool, events: [SWAP14], fromBlock: BigInt(Math.max(cursor + 1, LP_NAV_V14_BLOCK)), toBlock: BigInt(hi) }, undefined, (a) => archiveClient.getLogs(a as any) as Promise<unknown[]>)) as any[];
    for (const log of swapLogs) {
      const block = Number(log.blockNumber);
      if (!points.has(block)) points.set(block, await this.blockTs(block));
    }
    if (!points.has(hi)) points.set(hi, tsHi);

    const rows: LpNavIncRow[] = [];
    for (const [block, ts] of [...points.entries()].sort((a, b) => a[0] - b[0])) {
      const legsNow = [...legs.values()];
      const next = await this.readLegsAt(block, legsNow);
      for (let i = 0; i < legsNow.length; i++) {
        const l = legsNow[i], n = next[i];
        const prevIndex = l.index, prevSupply = l.supply;
        l.index = n.index;
        l.supply = n.supply;
        l.decimals = n.decimals;
        if (prevIndex === 0n && prevSupply === 0n && l.index === 0n && l.supply === 0n) continue;
        rows.push(await this.incRow(l.leg, block, -1, ts, 'nav', navIncRaw(prevSupply, prevIndex, l.index), l.decimals));
      }
    }
    await this.commit(rows, legs, hi);
  }

  /**
   * The v14 sampler's read, one multicall at `block`: each leg's liquidityIndexWad
   * (getAsset) and, for a leg with an LP token, its totalSupply. Returns new values;
   * the legs are not changed here. Used by the sampler and by the BTR state check.
   */
  async readLegsAt(block: number, legs: readonly Leg[]): Promise<Array<{ index: bigint; supply: bigint; decimals: number }>> {
    const reads = await this.read(() => this.client.multicall({
      contracts: legs.flatMap((l) => [
        { address: this.pool, abi: poolAbi, functionName: 'getAsset' as const, args: [l.leg as `0x${string}`] as const },
        { address: (l.lp ?? ZERO) as `0x${string}`, abi: lpAbi, functionName: 'totalSupply' as const },
      ]),
      allowFailure: true,
      blockNumber: BigInt(block),
    }));
    return legs.map((l, i) => {
      const a = reads[2 * i], s = reads[2 * i + 1];
      if (a.status !== 'success') throw new Error(`LP NAV: getAsset(${l.leg}) failed at block ${block}`);
      const asset = a.result as { liquidityIndexWad: bigint; decimals: number };
      let supply = l.supply;
      if (l.lp) {
        if (s.status !== 'success') throw new Error(`LP NAV: totalSupply(${l.lp}) failed at block ${block}`);
        supply = BigInt(s.result as bigint);
      }
      return { index: BigInt(asset.liquidityIndexWad), supply, decimals: Number(asset.decimals) || l.decimals };
    });
  }

  private async commit(rows: LpNavIncRow[], legs: Map<string, Leg>, hi: number): Promise<void> {
    const states: LpNavStateRow[] = [...legs.values()].map((l) => ({
      pool: this.pool.toLowerCase(), leg: l.leg, block: hi, indexWad: String(l.index), supply: String(l.supply), decimals: l.decimals, lpToken: l.lp,
    }));
    await this.writer.applyLpNav(rows, states, CURSOR_KEY, String(hi));
  }

  private noteOnce(key: string, msg: string): void {
    if (this.noted.has(key)) return;
    if (this.noted.size >= 100) this.noted.clear();
    this.noted.add(key);
    this.note('lp.nav.paused', msg);
  }
}
