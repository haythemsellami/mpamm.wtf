import { createPublicClient, createTransport, defineChain, http, type PublicClient, type Transport } from 'viem';
import { pinQuoteRequest, type QuoteBlock } from './quote-block.js';
import type { HeadEndpoint, HeadIdentity } from './heads.js';
import { config } from '../config.js';
import { ADDR, MONAD_CHAIN_ID } from '@shared';
import { RpcBreaker, RpcReadUnavailableError, guardRpcRead, isAvailabilityFailure, type RpcNote, type RpcRequestFn, type RpcStatusView, type RpcVerifyResult } from './failover.js';

export const monad = defineChain({
  id: MONAD_CHAIN_ID,
  name: 'Monad',
  // Monad's official block time. Viem derives its polling interval from this;
  // without it, a custom chain falls back to 12s blocks and caches
  // eth_blockNumber for 4s. Every "N blocks ≈ T" comment in the indexer is
  // derived from this number — if it ever changes, grep for the derivations
  // (finality margins, the backfill hole-skip stride) rather than editing here
  // alone.
  blockTime: 300,
  nativeCurrency: { name: 'Monad', symbol: 'MON', decimals: 18 },
  rpcUrls: {
    default: { http: [config.rpcHttp] },
  },
  contracts: {
    multicall3: { address: ADDR.multicall3 as `0x${string}` },
  },
});

/** The public endpoint, called out in labels so a note reader can tell a paid
 *  node from the free fallback. Labels are the only thing that may ever surface
 *  publicly; URLs embed keys. */
const PUBLIC_RPC = 'https://rpc.monad.xyz';

/** One ordered endpoint list behind one breaker and traffic-isolated clients.
 *  `pool` names the pool in every note it raises (chain/failover.ts). */
interface RpcPool {
  client: PublicClient;
  quoteClient: PublicClient;
  headClient: PublicClient;
  scopedQuote: (key: string, signal: AbortSignal, block?: QuoteBlock, batch?: boolean) => PublicClient;
  headEndpoint: () => HeadEndpoint;
  status: () => RpcStatusView;
  generation: () => number;
  onEvent: (cb: (n: RpcNote) => void) => void;
  verify: () => Promise<RpcVerifyResult>;
}

/**
 * Build a failover pool: K consecutive transport failures advance to the next
 * endpoint; a 60s probe snaps back to the primary once it recovers. Inner
 * transports keep their own retry/backoff (so the breaker only sees post-retry
 * failures); the outer transport must not retry again on top.
 */
function createPool(primary: string, backups: readonly string[], pool: string, label: (i: number) => string, websockets: readonly string[] = []): RpcPool {
  // deduped — with no primary configured the default backup IS the primary.
  const peers = [{ url: primary, wsUrl: websockets[0] }, ...backups.map((url, i) => ({ url, wsUrl: websockets[i + 1] })).filter((peer) => peer.url !== primary)];
  const urls = peers.map((peer) => peer.url);
  const breaker = new RpcBreaker({ pool });
  // Attach eagerly: either viem client can be initialized or invoked first,
  // and both must see the same complete endpoint set from request one.
  breaker.attach(urls.map((url, i) => {
    // viem keys its JSON-RPC batch scheduler globally by URL. Fragments are
    // never sent over HTTP, but make the quote scheduler distinct so heads,
    // logs and attribution can never join and hold a quote response batch.
    const quoteUrl = new URL(url);
    quoteUrl.hash = 'quote';
    const request = http(url, {
      batch: { batchSize: 256, wait: 8 },
      retryCount: 2,
      timeout: 12_000,
    })({ chain: monad }).request as RpcRequestFn;
    const quote = http(quoteUrl.toString(), {
      // Adapter methods already aggregate their contract reads through
      // Multicall3. Zero wait still coalesces the adapters scheduled in this
      // event-loop turn without charging every frame a fixed extra 8ms.
      batch: { batchSize: 256, wait: 0 },
      retryCount: 2,
      timeout: 12_000,
    })({ chain: monad }).request as RpcRequestFn;
    return {
      label: `${label(i)}${url === PUBLIC_RPC && i > 0 ? ' (public)' : ''}`,
      request,
      wsUrl: peers[i].wsUrl || undefined,
      lanes: { quote, head: http(url, { batch: false, retryCount: 0, timeout: 1_000 })({ chain: monad }).request as RpcRequestFn },
      scopedQuote: (key: string, signal: AbortSignal, batch = config.quoteHttpBatch) => {
        const scopedUrl = new URL(url);
        scopedUrl.hash = `quote-${key}`;
        return http(scopedUrl.toString(), {
          batch: batch ? { batchSize: config.quoteHttpBatchSize, wait: 0 } : false,
          retryCount: 0, timeout: config.quoteDeadlineMs,
          fetchOptions: { signal },
        })({ chain: monad }).request as RpcRequestFn;
      },
    };
  }));
  let warmTimer: ReturnType<typeof setInterval> | undefined;
  const startWarming = () => {
    if (pool !== 'RPC' || peers.length < 2 || warmTimer) return;
    let warming = false;
    warmTimer = setInterval(() => {
      if (warming) return;
      warming = true;
      void breaker.warmStandbys().finally(() => { warming = false; });
    }, config.rpcWarmMs);
    warmTimer.unref();
  };
  const transport: Transport = () => createTransport({
    key: 'failover',
    name: 'Failover HTTP',
    type: 'failover',
    retryCount: 0,
    request: (args) => breaker.request(args) as Promise<any>,
  });
  const quoteTransport: Transport = () => createTransport({
    key: 'failover-quote',
    name: 'Failover HTTP (quote lane)',
    type: 'failover',
    retryCount: 0,
    request: (args) => breaker.request(args, 'quote') as Promise<any>,
  });
  const client = createPublicClient({
    chain: monad,
    // Quote and fill-tail loops need the actual head on every pass. A cached
    // head makes the UI jump blocks and adds the cache window to fill latency.
    cacheTime: 0,
    transport,
  });
  const quoteClient = createPublicClient({ chain: monad, cacheTime: 0, transport: quoteTransport });
  return {
    client,
    quoteClient,
    headClient: createPublicClient({ chain: monad, cacheTime: 0, transport: () => createTransport({
      key: 'failover-head', name: 'Unbatched head watchdog', type: 'http', retryCount: 0,
      request: (args) => breaker.request(args, 'head') as Promise<any>,
    }) }),
    scopedQuote: (key, signal, block, batch) => createPublicClient({ chain: monad, cacheTime: 0, transport: () => createTransport({
      key: 'quote-deadline', name: 'Block-bounded quote', type: 'http', retryCount: 0,
      request: async (args) => {
        if (block && block.generation !== breaker.generation()) throw new RpcReadUnavailableError();
        const result = await breaker.request(block ? pinQuoteRequest(args, block) : args, 'quote', { signal, key, batch });
        if (block && block.generation !== breaker.generation()) throw new RpcReadUnavailableError();
        return result as any;
      },
    }) }),
    headEndpoint: () => breaker.headEndpoint(),
    status: () => breaker.status(),
    generation: () => breaker.generation(),
    onEvent: (cb) => breaker.subscribe(cb),
    verify: async () => { const result = await breaker.verify(MONAD_CHAIN_ID); if (result.ok) startWarming(); return result; },
  };
}

/** HOT endpoint pool — one failover state, with separate HTTP batch lanes for
 * block-pinned quotes and auxiliary head/fill/discovery traffic. */
const hotPool = createPool(config.rpcHttp, config.rpcBackups, 'RPC', (i) => (i === 0 ? 'primary' : `backup-${i}`), [config.rpcWs, ...config.rpcWsBackups]);

/** True when a DEDICATED deep-history pool is configured. When false the
 *  archive client below is literally the hot client — same breaker, same
 *  status, one set of notes — which is the pre-split behavior exactly. */
export const hasDedicatedArchive = config.rpcArchive !== '';

/** ARCHIVE pool — deep crawls only (volume backfill, markout onboarding, gas,
 *  blockAtOrAfter). Chosen for RETENTION, not for tip freshness: these reads
 *  are months old, so a node several blocks behind the head costs nothing here
 *  and buys the history the hot node has pruned (see config.ts: RPC pools). */
const archivePool = hasDedicatedArchive
  ? createPool(config.rpcArchive, config.rpcArchiveBackups, 'RPC archive', (i) => (i === 0 ? 'archive' : `archive-backup-${i}`))
  : hotPool;

export const publicClient: PublicClient = hotPool.client;
/** Hot-chain head lane for quotes, fills, depth, boot and adapter discovery.
 * Archive retention/boundary checks stay on the archive pool. */
export const headClient: PublicClient = hotPool.headClient;
/** Block-pinned adapter calls share the hot pool's failover state, but use a
 * zero-wait HTTP batch lane isolated from heads, logs and attribution. */
export const quoteClient: PublicClient = hotPool.quoteClient;
export const scopedQuoteClient = (key: string, signal: AbortSignal, block?: QuoteBlock, batch?: boolean): PublicClient => hotPool.scopedQuote(key, signal, block, batch);
/** A depth pass needs every leg in its grid. Batch its own requests and avoid
 * the 1KB Multicall default splitting a 25-point curve into dozens of fetches.
 * Live single-size quotes keep their low-latency transport unchanged. */
export function scopedDepthClient(key: string, signal: AbortSignal, block: QuoteBlock): PublicClient {
  const client = scopedQuoteClient(key, signal, block, true);
  const multicall = client.multicall;
  return { ...client, multicall: ((args: any) => multicall({ ...args, batchSize: args.batchSize ?? 8_192 })) as PublicClient['multicall'] };
}
export const hotHeadEndpoint = (): HeadEndpoint => hotPool.headEndpoint();

/** WS supplies the hash without another round trip. HTTP-only heads resolve
 * it once per frame through the same deadline-bound lane as adapter reads. */
export async function resolveQuoteBlock(number: bigint, identity: HeadIdentity = {}): Promise<QuoteBlock> {
  const generation = hotPool.generation();
  if (identity.generation !== undefined && identity.generation !== generation) throw new RpcReadUnavailableError();
  let hash = identity.hash;
  if (!hash) {
    const client = scopedQuoteClient(`header-${number}`, AbortSignal.timeout(config.quoteDeadlineMs));
    const header = await client.getBlock({ blockNumber: number });
    if (header.number !== number || !header.hash) throw new RpcReadUnavailableError();
    hash = header.hash;
  }
  if (generation !== hotPool.generation()) throw new RpcReadUnavailableError();
  return { ...identity, number, hash, generation };
}
export const archiveClient: PublicClient = archivePool.client;

/** Failover status for /api/markets (labels only) + event sink for state.notes
 *  (each event carries its own note code — see failover.ts RpcNote). */
export const rpcStatus = (): RpcStatusView => hotPool.status();
export const rpcGeneration = (): number => hotPool.generation();
export const onRpcEvent = (cb: (n: RpcNote) => void): void => hotPool.onEvent(cb);

/** Same, for the deep-history pool. With no dedicated archive these mirror the
 *  hot pool — callers get one consistent answer either way, and the live source
 *  only PUBLISHES the archive status when the pools actually differ. */
export const archiveRpcStatus = (): RpcStatusView => archivePool.status();
export const archiveRpcGeneration = (): number => archivePool.generation();
export const onArchiveRpcEvent = (cb: (n: RpcNote) => void): void => archivePool.onEvent(cb);

/** Boot sanity check — verifies chain id 143 on EVERY endpoint (wrong-chain
 *  backups are dropped, wrong-chain primary is fatal) and pre-positions onto
 *  the first healthy endpoint when the primary is mid-outage. Boot proceeds if
 *  ANY endpoint serves (docs/legacy/architecture.md: operations). */
export async function probeChain(): Promise<RpcVerifyResult> {
  return hotPool.verify();
}

/** Same for the archive pool. NOT fatal to boot: the deep crawls are background
 *  work, so a dead archive must degrade to "history stalls, loudly" rather than
 *  take down live quoting — the one job that still works without any history.
 *  A no-op when the pools are shared (probeChain already verified them). */
export async function probeArchiveChain(): Promise<RpcVerifyResult> {
  return hasDedicatedArchive ? archivePool.verify() : { ok: true, block: 0 };
}

/** Earliest block whose timestamp >= `targetSec`, by binary search over [0, hi]
 *  (~log2(hi) getBlock calls), or `hi` when no block up to it qualifies (a
 *  future target; refuseResetStart in datasource/live.ts relies on it). Maps a
 *  backfill start date → a start block.
 *
 *  The answer is PROVEN, never inferred: the search ends only when reads of
 *  adjacent blocks bracket it, ts(ans−1) < target <= ts(ans). Block 0 needs no
 *  read below it, and the `hi` fallback needs no read of `hi` (it is returned
 *  either way). Callers persist the result as a day boundary, where an answer
 *  off by one block books that block to the wrong day.
 *
 *  A failed probe says nothing about its block. The first pass treats it as
 *  part of a pruned prefix and looks higher, which is cheap and right when the
 *  answer is above it. If the failure was an archive hole (devcore's "error
 *  getting block header from triedb and archive" stretches) or a transient
 *  error at or above the answer, that pass ends with the bracket still open and
 *  unread blocks under its top. Later passes search below the lowest failure
 *  instead, moving away from it. A hole covering ans−1 or ans cannot be
 *  routed around: it spends the failure budget and throws, and every caller
 *  retries.
 *
 *  Rides the ARCHIVE pool: the search probes mid-points across the whole chain
 *  (the first probe is ~block hi/2), so on a pruning fullnode nearly every early
 *  probe 404s, the failure budget below is spent in seconds, and it throws. A
 *  target older than the node's retention throws too: the block below the
 *  first retained one is unreadable, so no answer there can be proven. */
export async function blockAtOrAfter(
  targetSec: number,
  hi: bigint,
  getBlock: (blockNumber: bigint) => Promise<{ timestamp: bigint }>
    = (blockNumber) => archiveClient.getBlock({ blockNumber }) as Promise<{ timestamp: bigint }>,
  unavailable: () => boolean = () => {
    const status = archiveRpcStatus();
    return status.degraded || status.down;
  },
  generation: () => number = archiveRpcGeneration,
): Promise<bigint> {
  // The answer is always in (below, above], and only reads move either end:
  // `below` is the highest block read with ts < target (−1: none yet), `above`
  // the lowest read with ts >= target (`hi` until one is). The loop ends when
  // they are adjacent, so the answer is proven.
  let below = -1n, above = hi;
  // The probe window [lo, top], always inside the bracket. A failure moves one
  // edge past the failed block, which stays unread inside the bracket.
  let lo = 0n, top = hi - 1n;
  // A probe failure moves neither end of the bracket, so a brownout can never
  // converge to `hi` (a head-anchored "start" that callers would persist as
  // backfill done-flags or gas_from). The budget bounds the work; every caller
  // retries a throw.
  let failures = 0;
  const failed: bigint[] = [];
  let reopened = false;
  while (above - below > 1n) {
    if (lo <= below) lo = below + 1n;
    if (top >= above) top = above - 1n;
    if (lo > top) {
      // The window is spent but the bracket is open: failures moved it past
      // blocks it never read. Search under the lowest failure left in the
      // bracket, or the whole bracket again (retrying the failed blocks) when
      // that failure sits right on `below`.
      const f = failed.reduce<bigint | undefined>((m, b) => (b > below && b < above && (m === undefined || b < m) ? b : m), undefined);
      lo = below + 1n;
      top = f !== undefined && f - 1n > below ? f - 1n : above - 1n;
      reopened = true;
    }
    const mid = lo + (top - lo) / 2n;
    let ts: number;
    try { ts = Number((await guardRpcRead(() => getBlock(mid), unavailable, generation)).timestamp); }
    catch (e) {
      // A timeout/transport outage/429 says nothing about this block, and
      // routing around it would spend the budget on a pool that is not
      // serving. Hold the caller; only an answer-level error is routed around.
      if (isAvailabilityFailure(e)) throw e;
      if (++failures > 8) {
        throw new Error(`blockAtOrAfter: ${failures} probe failures (last at block ${mid}) — cannot prove the first block at/after ${targetSec} in ${below + 1n}..${above}`);
      }
      failed.push(mid);
      // First pass: assume a pruned prefix and look higher. A reopened window
      // starts under the lowest failure, so it shrinks from the top instead:
      // looking higher is what walked the first pass into the hole.
      if (reopened) top = mid - 1n; else lo = mid + 1n;
      continue;
    }
    if (ts >= targetSec) above = mid; else below = mid;
  }
  return above;
}

/**
 * getLogs with automatic range-chunking, narrowing on demand.
 *
 * Endpoints disagree on how wide a range they will serve — the devcore4 fleet
 * answers 1000 blocks, the public endpoint 413s past ~100 — and the failover
 * breaker can move us between them mid-run. So the span is not a constant: we
 * ATTEMPT `chunk` and halve toward `getLogsMinChunk` when a call is refused,
 * retrying the SAME start so no range is skipped. The narrowed span sticks for
 * the rest of the call rather than re-probing per chunk.
 *
 * Failing at the floor still THROWS: a required source that cannot be read must
 * hold the cursor, never return a short read that reads as "no logs here"
 * (AGENTS.md: never swallow an error that would silently undercount fills).
 */
export async function getLogsChunked(
  params: { address: `0x${string}` | `0x${string}`[]; fromBlock: bigint; toBlock: bigint; events?: readonly unknown[] },
  chunk = BigInt(config.getLogsChunk),
  fetchLogs: (a: { address: unknown; fromBlock: bigint; toBlock: bigint; events?: unknown }) => Promise<unknown[]>
    = (a) => publicClient.getLogs(a as any) as Promise<unknown[]>,
): Promise<unknown[]> {
  const floor = BigInt(config.getLogsMinChunk);
  const out: unknown[] = [];
  let span = chunk > floor ? chunk : floor;
  let start = params.fromBlock;
  while (start <= params.toBlock) {
    const end = start + span - 1n > params.toBlock ? params.toBlock : start + span - 1n;
    try {
      out.push(...await fetchLogs({ address: params.address, fromBlock: start, toBlock: end, events: params.events }));
      start = end + 1n;
    } catch (e) {
      if (span <= floor) throw e;             // already as narrow as we go — fail closed
      const half = span / 2n;
      span = half > floor ? half : floor;     // retry the same start, narrower
    }
  }
  return out;
}
