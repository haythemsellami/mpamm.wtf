import { parseAbi, type PublicClient } from 'viem';
import { assetForToken, TOKENS } from '@shared';
import { config } from './config.js';
import { archiveClient, blockAtOrAfter, getLogsChunked } from './chain/rpc.js';
import { guardRpcRead } from './chain/failover.js';
import type { VolumeStore, LpNavSampleRow, LpNavStateRow } from './db.js';
import type { NoteFn } from './notes.js';
import { directStoreWriter, type StoreWriter } from './persistence.js';
import { BTR_LP_EVENTS, decodeBtrIndexUpdated, decodeBtrSwapLpFee, type BtrLpEvent } from './venues/btr-lp.js';
import { CallPacer, DAY_SEC, HOUR_SEC, LP_NAV_POOL_V2_CREATION_BLOCK, LP_NAV_V14_BLOCK, marksIn } from './lp-nav.js';
import { utcDay } from './util.js';
import type { ClosedDayPrices } from './closed-day-prices.js';
import type { UsdPricer } from './pricer.js';

/**
 * BTR LP NAV tracker. Samples each leg's NAV = lpTotalSupply × liquidityIndexWad
 * (lp-nav.ts, ColdLP.sol:484-486) and stores the rows. Two regimes, split at
 * LP_NAV_V14_BLOCK:
 *
 *  - pre-v14: a block-ordered WALK. The index moves on IndexUpdated and on the
 *    OUT leg of Swapped (outState bits 128..199, btr-lp.ts); the supply moves on
 *    LP-token mint (Transfer from 0) and burn (Transfer to 0). Each leg's state
 *    is seeded with eth_call at the cursor the first time it is seen, and carried
 *    in lp_nav_state from then on. A midnight (UTC) row is written at each
 *    midnight, with the state after every event below the midnight's block.
 *  - v14+: pool v14 emits no index events, so state is SAMPLED by eth_call
 *    (getAsset + lpToken totalSupply) at each hour mark and at each Swap14 block.
 *    Midnights are hour marks, so they come out of the same sampler.
 *
 * Crash-safety: sample rows, leg state and the cursor commit in ONE transaction
 * (StoreWriter.applyLpNav). A failed read throws and holds the cursor: nothing
 * is skipped, nothing is guessed. An unpriced leg is stored with px NULL and
 * makes its day unpriced in navDays, never zero.
 *
 * Prices: stable legs are $1. A past timestamp is priced from the closed-day
 * CEX archive only (ClosedDayPrices): when no archive answers, the row is stored
 * unpriced, not priced at today's live price. Today's timestamps use the live price.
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

/** A leg's running state while walking. `lp` empty = no LP token (never listed). */
interface Leg { leg: string; index: bigint; supply: bigint; decimals: number; lp: string | null }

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
    const x = await this.rpc(() => blockAtOrAfter(targetSec, BigInt(hi + 1), (bn) => this.client.getBlock({ blockNumber: bn }) as Promise<{ timestamp: bigint }>));
    return Number(x) - 1;
  }

  /** Price of one leg at a timestamp, USD. null = no price (unpriced, never a live guess for the past). */
  private async priceAt(leg: string, tsSec: number): Promise<number | null> {
    const t = Object.values(TOKENS).find((x) => x.address.toLowerCase() === leg);
    if (!t) return null;
    if (t.stable) return 1;
    if (utcDay(tsSec * 1000) === utcDay()) {
      const px = this.pricer.usdPerToken(t.symbol);
      return px > 0 ? px : null;
    }
    const asset = assetForToken(t.address);
    if (!asset) return null;
    await this.closed.load(asset.key, tsSec * 1000);
    return this.closed.peek(asset.key, tsSec * 1000) ?? null;
  }

  /** Which legs to track: the registry's ERC-20 tokens plus every leg with stored state. */
  private legSet(): string[] {
    const set = new Set<string>();
    for (const t of Object.values(TOKENS)) if (t.address.toLowerCase() !== ZERO) set.add(t.address.toLowerCase());
    for (const s of this.store.lpNavStates(this.pool)) set.add(s.leg);
    return [...set];
  }

  /** Read one leg's state at `block` (eth_call). Used to seed a leg with no stored state. */
  private async seedLeg(leg: string, block: number): Promise<Leg> {
    const registry = Object.values(TOKENS).find((x) => x.address.toLowerCase() === leg);
    // before the pool existed there is nothing to read: an empty leg
    if (block < LP_NAV_POOL_V2_CREATION_BLOCK) return { leg, index: 0n, supply: 0n, decimals: registry?.decimals ?? 0, lp: null };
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
      decimals: Number(a.decimals) || registry?.decimals || 0,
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

  /** One full pass: walk/sample from the cursor toward head, commit per chunk. */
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
      let cursor = Number(this.store.getMeta(CURSOR_KEY) ?? LP_NAV_POOL_V2_CREATION_BLOCK - 1);
      for (let i = 0; i < CHUNKS_PER_PASS && cursor < head && !this.stopped; i++) {
        const hi = cursor < LP_NAV_V14_BLOCK - 1
          ? Math.min(head, LP_NAV_V14_BLOCK - 1, cursor + WALK_CHUNK_BLOCKS)
          : head;
        if (cursor < LP_NAV_V14_BLOCK - 1) await this.walkPreV14(cursor, hi);
        else await this.sampleV14(cursor, hi);
        cursor = hi;
        // only the chunk is committed; this same loop re-reads the cursor from storage next time
      }
      behind = cursor < head;
    } catch (e) {
      this.noteOnce((e as Error).message.slice(0, 80), `LP NAV: pass held at cursor (${(e as Error).message}); retried next pass`);
    } finally {
      this.running = false;
      if (!this.stopped) this.timer = setTimeout(() => { void this.pass(); }, behind ? 1_000 : config.lpNavTailMs);
    }
  }

  /** Walk pre-v14 events in (cursor, hi], emitting midnight rows and the new state. */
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

    const events: Array<{ block: number; logIndex: number; apply: () => void }> = [];
    for (const log of poolLogs) {
      const ev: BtrLpEvent | null = decodeBtrIndexUpdated(log) ?? decodeBtrSwapLpFee(log);
      if (!ev) continue;
      events.push({ block: ev.blockNumber, logIndex: ev.logIndex, apply: () => { const l = at.get(ev.token); if (l) l.index = ev.index; } });
    }
    const byLp = new Map<string, Leg>();
    for (const l of at.values()) if (l.lp) byLp.set(l.lp, l);
    for (const log of lpLogs) {
      const from = String(log?.args?.from ?? '').toLowerCase();
      const to = String(log?.args?.to ?? '').toLowerCase();
      const value = BigInt(log?.args?.value ?? 0);
      const l = byLp.get(String(log?.address ?? '').toLowerCase());
      if (!l) continue;
      const mint = from === ZERO && to !== ZERO;
      const burn = to === ZERO && from !== ZERO;
      if (!mint && !burn) continue;
      events.push({
        block: Number(log.blockNumber), logIndex: Number(log.logIndex),
        apply: () => { l.supply = mint ? l.supply + value : l.supply - value; },
      });
    }
    events.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);

    // midnights whose state block X−1 lies in [cursor, hi−1]; X = blockAtOrAfter(midnight)
    const tsCursor = await this.blockTs(cursor);
    const tsHi = await this.blockTs(hi);
    const mids: Array<{ ts: number; block: number }> = [];
    for (const ts of marksIn(tsCursor + 1, tsHi, DAY_SEC)) {
      mids.push({ ts, block: await this.stateBlockFor(ts, hi) });
    }

    const samples: LpNavSampleRow[] = [];
    const emitMid = async (m: { ts: number; block: number }) => {
      for (const l of at.values()) {
        if (l.index === 0n && l.supply === 0n) continue;
        samples.push(this.row(l, m.ts, m.block, 'boundary', await this.priceAt(l.leg, m.ts)));
      }
    };
    let mi = 0;
    for (const ev of events) {
      while (mi < mids.length && mids[mi].block + 1 <= ev.block) await emitMid(mids[mi++]);
      ev.apply();
    }
    while (mi < mids.length) await emitMid(mids[mi++]);

    await this.commit(samples, at, hi);
  }

  /** v14+: sample every leg at each hour mark (hour marks ⊃ midnights) and at each Swap14 block. */
  private async sampleV14(cursor: number, hi: number): Promise<void> {
    const legs = await this.legsAt(cursor);
    const tsCursor = await this.blockTs(cursor);
    const tsHi = await this.blockTs(hi);
    const points = new Map<string, { ts: number; block: number; src: LpNavSampleRow['src'] }>();
    for (const ts of marksIn(tsCursor + 1, tsHi, HOUR_SEC)) {
      const block = await this.stateBlockFor(ts, hi);
      if (block < cursor || block > hi) continue;
      points.set(`${ts}`, { ts, block, src: ts % DAY_SEC === 0 ? 'boundary' : 'hour' });
    }
    const swapLogs = await this.rpc(() => getLogsChunked({ address: this.pool, events: [SWAP14], fromBlock: BigInt(Math.max(cursor + 1, LP_NAV_V14_BLOCK)), toBlock: BigInt(hi) }, undefined, (a) => archiveClient.getLogs(a as any) as Promise<unknown[]>)) as any[];
    for (const log of swapLogs) {
      const block = Number(log.blockNumber);
      const ts = await this.blockTs(block);
      const key = `${ts}`;
      if (!points.has(key)) points.set(key, { ts, block, src: 'swap14' });
    }

    const samples: LpNavSampleRow[] = [];
    const ordered = [...points.values()].sort((a, b) => a.block - b.block);
    for (const p of ordered) {
      const b = BigInt(p.block);
      const legsNow = [...legs.values()];
      const reads = await this.read(() => this.client.multicall({
        contracts: legsNow.flatMap((l) => [
          { address: this.pool, abi: poolAbi, functionName: 'getAsset' as const, args: [l.leg as `0x${string}`] as const },
          { address: (l.lp ?? ZERO) as `0x${string}`, abi: lpAbi, functionName: 'totalSupply' as const },
        ]),
        allowFailure: true,
        blockNumber: b,
      }));
      for (let i = 0; i < legsNow.length; i++) {
        const l = legsNow[i];
        const a = reads[2 * i], s = reads[2 * i + 1];
        if (a.status !== 'success') throw new Error(`LP NAV: getAsset(${l.leg}) failed at block ${p.block}`);
        const asset = a.result as { liquidityIndexWad: bigint; decimals: number };
        l.index = BigInt(asset.liquidityIndexWad);
        l.decimals = Number(asset.decimals) || l.decimals;
        if (l.lp) {
          if (s.status !== 'success') throw new Error(`LP NAV: totalSupply(${l.lp}) failed at block ${p.block}`);
          l.supply = BigInt(s.result as bigint);
        }
        if (l.index === 0n && l.supply === 0n) continue;
        samples.push(this.row(l, p.ts, p.block, p.src, await this.priceAt(l.leg, p.ts)));
      }
    }
    await this.commit(samples, legs, hi);
  }

  private row(l: Leg, ts: number, block: number, src: LpNavSampleRow['src'], px: number | null): LpNavSampleRow {
    return { pool: this.pool.toLowerCase(), leg: l.leg, ts, block, src, indexWad: String(l.index), supply: String(l.supply), decimals: l.decimals, px };
  }

  private async commit(samples: LpNavSampleRow[], legs: Map<string, Leg>, hi: number): Promise<void> {
    const states: LpNavStateRow[] = [...legs.values()].map((l) => ({
      pool: this.pool.toLowerCase(), leg: l.leg, block: hi, indexWad: String(l.index), supply: String(l.supply), decimals: l.decimals, lpToken: l.lp,
    }));
    await this.writer.applyLpNav(samples, states, CURSOR_KEY, String(hi));
  }

  private noteOnce(key: string, msg: string): void {
    if (this.noted.has(key)) return;
    if (this.noted.size >= 100) this.noted.clear();
    this.noted.add(key);
    this.note('lp.nav.paused', msg);
  }
}

