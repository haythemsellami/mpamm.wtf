// tailFills memory bounds (PR #105). Two failure modes took prod down on
// 2026-09-16 and neither was locked down by a test: (a) a fail-closed
// logSources() throw ran INSIDE the fetch Promise.all, so one adapter's
// throw left the other adapters' range fetches running detached — and with
// the cursor held, every retry re-fetched an ever-growing range until the
// heap died; (b) the tail fetched the whole [from, head] span in one cycle,
// so a restart boot behind by ~88k blocks materialized hundreds of MB of
// logs before the single cursor commit. These tests pin the fixes: sources
// gather before ANY fetch, and the window is exactly TAIL_WINDOW_BLOCKS.
import { afterAll, afterEach, describe, expect, it, mock } from 'bun:test';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshImport, mockModule, restoreModules, stubEnv, unstubAllEnvs } from '@shared/test-utils';

const paths: string[] = [];

// exports (copied before this file replaces them) and put them back after the last test.
afterAll(restoreModules);

afterEach(() => {
  unstubAllEnvs();
  mock.clearAllMocks();
  for (const path of paths.splice(0)) {
    try { unlinkSync(path); } catch { /* already removed */ }
  }
});

const VENUE = { id: 'test-venue', name: 'Test Venue', color: { light: '#000', dark: '#fff' }, kind: 'amm' as const, role: 'venue' as const };

function healthyAdapter() {
  return {
    venues: () => [VENUE],
    discover: mock(async () => {}),
    logSources: () => [{ key: 'swap', address: ['0x0000000000000000000000000000000000000001'], events: [], kind: 'fills' as const }],
    decode: mock(async () => []),
  };
}

/** The 2026-09-16 shape: POE with discovery never completed. */
function throwingAdapter() {
  return {
    ...healthyAdapter(),
    logSources: () => { throw new Error('POE discovery unavailable'); },
  };
}

async function setup(adapters: ReturnType<typeof healthyAdapter>[]) {
  const path = join(tmpdir(), `tail-window-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  paths.push(path);
  stubEnv('DB_PATH', path);
  stubEnv('BACKFILL', 'off');
  stubEnv('MARKOUT_BACKFILL', 'off');
  stubEnv('GAS_METRIC', 'off');
  stubEnv('DEPTH', 'off');
  // config.ts reads the env once, on first import: re-read it under this test's env
  const config = { ...(await freshImport<typeof import('../config.js')>(fileURLToPath(new URL('../config.ts', import.meta.url)))) };
  await mockModule(import.meta, '../config.js', () => config);

  const getBlockNumber = mock(async () => 100n);
  const getHead = mock(async () => 100n);
  const getLogsChunked = mock(async () => []);
  await mockModule(import.meta, '../chain/rpc.js', () => ({
    hotHeadEndpoint: () => ({ generation: 0 }),
    resolveQuoteBlock: async (number: bigint, identity = {}) => ({ number, hash: `0x${number.toString(16).padStart(64, '0')}`, generation: 0, ...identity }),
    monad: { blockTime: 300 },
    publicClient: { getBlockNumber },
    quoteClient: {},
    headClient: { getBlockNumber: getHead },
    archiveClient: {},
    getLogsChunked,
    probeChain: mock(async () => ({ ok: true, block: 100 })),
    probeArchiveChain: mock(async () => ({ ok: true, block: 100 })),
    blockAtOrAfter: mock(),
    onRpcEvent: mock(),
    onArchiveRpcEvent: mock(),
    rpcStatus: () => ({ active: 'primary', degraded: false, down: false }),
    rpcGeneration: () => 0,
    archiveRpcStatus: () => ({ active: 'archive', degraded: false, down: false }),
    archiveRpcGeneration: () => 0,
    hasDedicatedArchive: true,
  }));
  await mockModule(import.meta, '../chain/heads.js', () => ({ HotHeadWatcher: class {} }));
  await mockModule(import.meta, '../venues/registry.js', () => ({
    ADAPTERS: adapters,
    REFERENCES: {
      start: mock(async () => {}),
      stop: mock(),
      assetUsd: mock(() => 1), // warm — passes the markout-anchor gate
      changePctFor: mock(() => 0),
      midForPair: mock(() => 1),
      quote: mock(() => []),
      metas: () => [],
    },
    venueMeta: () => [],
    venueIds: () => [],
    allVenueIds: () => adapters.map((a) => a.venues()[0].id),
    allAdapterVenueIds: () => new Set(adapters.map((a) => a.venues()[0].id)),
    validateRegistry: mock(),
  }));

  const { LiveDataSource } = await freshImport<typeof import('../datasource/live.js')>(fileURLToPath(new URL('../datasource/live.ts', import.meta.url)));
  const source = new LiveDataSource() as any;
  source.initHistory = mock(async () => {});
  source.poll = mock(async () => {});
  source.backgroundHistory = mock(async () => {});
  source.bootHead = 0n;
  /** point the (mocked) chain tip so tailFills sees `head` = tip - 5 */
  const setHead = (head: bigint) => getHead.mockResolvedValue(head + 5n);
  return { source, getLogsChunked, setHead, getHead, getBlockNumber };
}

describe('tailFills fetch window', () => {
  it('uses the isolated head lane while keeping the five-block finality margin', async () => {
    const { source, getLogsChunked, setHead, getHead, getBlockNumber } = await setup([healthyAdapter()]);
    source.lastBlock = 123n;
    setHead(130n);
    try {
      await source.tailFills();
      expect(getHead).toHaveBeenCalledOnce();
      expect(getBlockNumber).not.toHaveBeenCalled();
      expect(getLogsChunked).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 124n, toBlock: 130n }));
      expect(source.lastBlock).toBe(130n);
    } finally { source.store.close(); }
  });

  it('holds the cursor when the isolated head request fails', async () => {
    const { source, getLogsChunked, getHead } = await setup([healthyAdapter()]);
    source.lastBlock = 123n;
    getHead.mockRejectedValueOnce(new Error('head unavailable'));
    try {
      await expect(source.tailFills()).rejects.toThrow('head unavailable');
      expect(getLogsChunked).not.toHaveBeenCalled();
      expect(source.lastBlock).toBe(123n);
    } finally { source.store.close(); }
  });

  it('capped at exactly TAIL_WINDOW_BLOCKS: a 1000-block gap fetches 1000, not 1001 (inclusive ends)', async () => {
    const { source, getLogsChunked, setHead } = await setup([healthyAdapter()]);
    source.lastBlock = 0n; // from = 1
    setHead(1001n);        // head - from = 1000 → capped path
    await source.tailFills();
    const calls = getLogsChunked.mock.calls as unknown as any[][];
    expect(calls.length).toBe(1);
    const range = calls[0][0];
    // inclusive ends: from 1 through 1000 is exactly 1000 blocks — the
    // off-by-one Copilot caught fetched through 1001
    expect(range.fromBlock).toBe(1n);
    expect(range.toBlock).toBe(1000n);
    expect(source.lastBlock).toBe(1000n); // commits the WINDOW, not the chain head
  });

  it('a 999-block gap stays uncapped and reaches head', async () => {
    const { source, getLogsChunked, setHead } = await setup([healthyAdapter()]);
    source.lastBlock = 0n;
    setHead(1000n); // head - from = 999 < 1000
    await source.tailFills();
    expect((getLogsChunked.mock.calls as unknown as any[][])[0][0]).toMatchObject({ fromBlock: 1n, toBlock: 1000n });
    expect(source.lastBlock).toBe(1000n);
  });

  it('a huge gap commits one window per cycle — never the whole span', async () => {
    const { source, getLogsChunked, setHead } = await setup([healthyAdapter()]);
    source.lastBlock = 0n;
    setHead(5000n);
    await source.tailFills();
    expect((getLogsChunked.mock.calls as unknown as any[][])[0][0].toBlock).toBe(1000n);
    expect(source.lastBlock).toBe(1000n); // head (4995) untouched until later windows
  });
});

describe('tailFills fail-closed ordering (no detached fetches)', () => {
  it('a throwing logSources() rejects BEFORE any adapter fetches — cursor held, zero getLogs', async () => {
    const { source, getLogsChunked, setHead } = await setup([healthyAdapter(), throwingAdapter()]);
    source.lastBlock = 123n;
    setHead(200n);
    // Pre-fix, the healthy adapter's getLogsChunked was invoked before the
    // outer promise rejected — the detached fetch the OOM spiral fed on.
    await expect(source.tailFills()).rejects.toThrow('POE discovery unavailable');
    expect(getLogsChunked).not.toHaveBeenCalled();
    expect(source.lastBlock).toBe(123n); // held
  });

  it('a transient per-SOURCE fetch failure still holds the cursor (fail-closed preserved)', async () => {
    const { source, getLogsChunked, setHead } = await setup([healthyAdapter()]);
    getLogsChunked.mockRejectedValueOnce(new Error('rpc truncated'));
    source.lastBlock = 123n;
    setHead(200n);
    await source.tailFills();
    expect(getLogsChunked).toHaveBeenCalled();
    expect(source.lastBlock).toBe(123n); // required source failed → no advance
  });
});
