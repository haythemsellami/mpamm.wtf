import { describe, expect, it, jest, mock } from 'bun:test';
import { advanceTimersAsync } from '@shared/test-utils';
import { QuoteRunner } from '../../quote-runner.js';
import type { QuoteRow } from '@shared';
import {
  LUNARBASE_POOLS,
  applyLunarbaseStateLogs,
  decodeLunarbaseSwap,
  lunarbaseQuoteDirection,
  quoteLunarbaseLeg,
  type LunarbaseCachedPool,
  createLunarbaseAdapter,
} from '../lunarbase.js';

/** the error a call rejects with; settled first, because stable bun hangs on expect(pending promise).rejects */
const rejectionOf = (p: Promise<unknown>): Promise<Error> => p.then(() => { throw new Error('expected a rejection'); }, (e: Error) => e);

/**
 * Real Monad SwapExecuted fixtures covering both MON swap directions.
 * Expected amounts are independently scaled from raw event integers; no RPC is
 * used in tests. `recipient` is not the caller and cannot prove attribution.
 */

const TS = 1_783_679_000_000;
const [MON_POOL] = LUNARBASE_POOLS;

const MON_SELL = {
  address: MON_POOL.pool.toLowerCase(),
  args: {
    recipient: '0xfb78Fcae443eB423b59B8C186518c5dF94416344',
    xToY: true,
    dx: 9_923_973_000_000_000_000_000n,
    dy: 225_999_389n,
    fee: 31_566n,
  },
  blockNumber: 86_807_396n,
  transactionHash: '0x75879d7d4fb3fc6380e1ca16404765853d4d693adaebb0d1f7d5e524daad342c',
  logIndex: 102,
};

const MON_BUY = {
  address: MON_POOL.pool.toLowerCase(),
  args: {
    recipient: '0xfb78Fcae443eB423b59B8C186518c5dF94416344',
    xToY: false,
    dx: 14_593_103_441_529_868_288_115n,
    dy: 328_865_790n,
    fee: 12_626_737_983_444_994_440n,
  },
  blockNumber: 86_798_698n,
  transactionHash: '0x5cbc98f4a7aa9abe704656a7dbce129bc189ecb611d97988666cc2af0b271338',
  logIndex: 17,
};

describe('decodeLunarbaseSwap (real Monad fixtures)', () => {
  it('decodes MON X→Y as a base sell with 18/6 decimals', () => {
    const fill = decodeLunarbaseSwap(MON_SELL, MON_POOL, TS)!;
    expect(fill.side).toBe('sell');
    expect(fill.market).toBe('MON/USDC');
    expect(fill.baseAmount).toBeCloseTo(9_923.973, 12);
    expect(fill.usd).toBeCloseTo(225.999389, 9);
    expect(fill.execPx).toBeCloseTo(0.022773075763104153, 15);
    expect(fill.id).toBe(`lunarbase-${MON_SELL.transactionHash}-102`);
  });

  it('decodes MON Y→X as a base buy', () => {
    const fill = decodeLunarbaseSwap(MON_BUY, MON_POOL, TS)!;
    expect(fill.side).toBe('buy');
    expect(fill.baseAmount).toBeCloseTo(14_593.103441529868, 9);
    expect(fill.usd).toBeCloseTo(328.86579, 9);
    expect(fill.execPx).toBeCloseTo(0.022535699230644482, 15);
    expect(fill.id).toBe(`lunarbase-${MON_BUY.transactionHash}-17`);
  });

  it('does not invent attribution from the recipient field', () => {
    const fill = decodeLunarbaseSwap(MON_SELL, MON_POOL, TS)!;
    expect(fill.category).toBe('UNKNOWN');
    expect(fill.to).toBe('0xfb78…6344');
    expect(fill.markoutsBps).toEqual([null, null, null, null, null]);
  });

  it('skips unknown pools and malformed logs locally', () => {
    expect(decodeLunarbaseSwap({ ...MON_SELL, address: '0x0000000000000000000000000000000000000001' }, MON_POOL, TS)).toBeNull();
    expect(decodeLunarbaseSwap({ ...MON_SELL, args: { xToY: true } }, MON_POOL, TS)).toBeNull();
  });
});

function cachedPool(): LunarbaseCachedPool {
  return {
    ...MON_POOL,
    baseDec: 0,
    stableDec: 0,
    snapshot: {
      blockNumber: 100n,
      implementation: '0x0000000000000000000000000000000000000010',
      anchorPrice: 1n << 96n,
      feeAskX24: 0,
      feeBidX24: 0,
      latestUpdateBlock: 100n,
      reserveX: 1_000_000n,
      reserveY: 1_000_000n,
      concentrationK: 4_000,
      blockDelay: 10n,
      paused: false,
      blacklistFeeMultiplier: 100n,
      whitelistProbe: true,
    },
    lastApplied: { blockNumber: 100n, logIndex: Number.MAX_SAFE_INTEGER },
    needsRediscovery: false,
  };
}

describe('Lunarbase pool quoter', () => {
  it('pins the call to the snapshot block and the whitelisted aggregator route', async () => {
    const requests: any[] = [];
    const leg = await quoteLunarbaseLeg({
      client: {
        readContract: async (request: any) => {
          requests.push(request);
          return [90n, 0n, 10n];
        },
      },
    } as any, cachedPool(), 'sell', 100n, 123n);

    expect(leg).toEqual({ px: 0.9, feeBps: 1_000 });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      functionName: 'quoteXToY',
      args: [100n],
      account: '0x0000000000000000000000000000000000000000',
      blockNumber: 123n,
    });
  });
});

describe('Lunarbase monotonic state cache', () => {
  it('applies an absolute Sync once without mutating the input', () => {
    const initial = cachedPool();
    const sync = {
      address: initial.pool,
      eventName: 'Sync',
      args: { reserveX: 1_000_000n, reserveY: 2_000_000n },
      blockNumber: 101n,
      logIndex: 2,
    };
    const once = applyLunarbaseStateLogs(new Map([[initial.pool.toLowerCase(), initial]]), [sync]);
    const updated = once.get(initial.pool.toLowerCase())!;
    expect(updated.snapshot.reserveY).toBe(2_000_000n);
    expect(initial.snapshot.reserveY).toBe(1_000_000n); // staged, then committed

    const twice = applyLunarbaseStateLogs(once, [sync]);
    expect(twice.get(initial.pool.toLowerCase())!.snapshot).toEqual(updated.snapshot);
  });

  it('never lets historical state logs roll a pinned snapshot backwards', () => {
    const initial = cachedPool();
    const oldSync = {
      address: initial.pool,
      eventName: 'Sync',
      args: { reserveX: 1n, reserveY: 1n },
      blockNumber: 99n,
      logIndex: 9,
    };
    const staged = applyLunarbaseStateLogs(new Map([[initial.pool.toLowerCase(), initial]]), [oldSync]);
    expect(staged.get(initial.pool.toLowerCase())!.snapshot.reserveX).toBe(1_000_000n);
  });

  it('sorts state events and invalidates the cache on an upgrade', () => {
    const initial = cachedPool();
    const logs = [
      { address: initial.pool, eventName: 'Upgraded', args: {}, blockNumber: 104n, logIndex: 4 },
      { address: initial.pool, eventName: 'Paused', args: {}, blockNumber: 103n, logIndex: 3 },
      {
        address: initial.pool,
        eventName: 'StateUpdated',
        args: { anchorPrice: (1n << 96n) + 7n, feeAskX24: 10, feeBidX24: 20 },
        blockNumber: 102n,
        logIndex: 2,
      },
    ];
    const staged = applyLunarbaseStateLogs(new Map([[initial.pool.toLowerCase(), initial]]), logs);
    const updated = staged.get(initial.pool.toLowerCase())!;
    expect(updated.snapshot.anchorPrice).toBe((1n << 96n) + 7n);
    expect(updated.snapshot.feeAskX24).toBe(10);
    expect(updated.snapshot.feeBidX24).toBe(20);
    expect(updated.snapshot.paused).toBe(true);
    expect(updated.needsRediscovery).toBe(true);
    expect(updated.lastApplied).toEqual({ blockNumber: 104n, logIndex: 4 });
  });
});

describe('Lunarbase production pool configuration', () => {
  it('lists only MON/USDC while cbBTC/USDC remains test-only', () => {
    expect(LUNARBASE_POOLS.map((pool) => pool.market)).toEqual(['MON/USDC']);
  });

  it('maps MON directions to the pool quoter', () => {
    expect(lunarbaseQuoteDirection(MON_POOL, 'sell')).toBe('quoteXToY');
    expect(lunarbaseQuoteDirection(MON_POOL, 'buy')).toBe('quoteYToX');
  });
});

describe('a failed read is not a misconfiguration (issue #61)', () => {
  // The 2026-08-14 RPC brownout produced
  //   "Lunarbase MON/USDC quarantined: token order mismatch: X=unreadable Y=unreadable"
  // because readResult() collapses a FAILED multicall entry to undefined, which
  // the token-order check then read as a wrong value. Quarantine deletes the pool
  // from byAddress, which is what logSources() is built from — so the venue
  // silently stopped being tailed on a transient RPC error.
  const cfg = LUNARBASE_POOLS[0];
  // a pool that passes every structural check, so the healthy pass establishes it
  const ok: Record<string, unknown> = {
    X: cfg.expectedX, Y: cfg.expectedY,
    state: [1_000_000n, 100, 100, 400n],          // anchorPrice > 0
    getXReserve: 10n ** 20n, getYReserve: 10n ** 8n,
    concentrationK: 1, blockDelay: 10n, paused: false,
    blacklistFeeMultiplier: 1n, isWhitelisted: true,
    decimals: cfg.stableDec,                       // only Y is an ERC-20 here (X is native)
  };
  const IMPL_SLOT = '0x' + '0'.repeat(24) + '1'.repeat(40);
  const ZERO_SLOT = '0x' + '0'.repeat(64);
  const stub = (allFail: boolean, slot: string | undefined = allFail ? undefined : IMPL_SLOT) => ({
    client: {
      multicall: async ({ contracts }: any) => contracts.map((c: any) =>
        allFail ? { status: 'failure' } : { status: 'success', result: ok[c.functionName] }),
      getStorageAt: async () => slot,
      getBlockNumber: async () => 500n,
    },
    pricer: { pairMid: () => 1, usdPerToken: () => 1, usdForToken: () => 1 },
    config: {},
    note: () => {},
  }) as any;

  it.each([
    { failure: 'size', expired: false }, { failure: 'size', expired: true },
    { failure: 'leg', expired: false }, { failure: 'leg', expired: true },
  ])('holds every sibling after a $failure rejection (expired: $expired)', async ({ failure, expired }) => {
    jest.useFakeTimers();
    const releases: Array<() => void> = [];
    try {
      const adapter = createLunarbaseAdapter();
      await adapter.discover(stub(false));
      const ctx = stub(false, ZERO_SLOT); ctx.note = mock();
      ctx.pricer.tokenForUsd = (_token: string, size: number) => {
        if (failure === 'size' && size === 1000) throw new Error('sizing unavailable');
        return size;
      };
      ctx.client.readContract = async ({ functionName, args }: any) => {
        if (failure === 'leg' && functionName === 'quoteXToY' && args[0] === 100n * 10n ** 18n) {
          return [100n, 0n, undefined]; // A malformed decoded fee rejects after the read.
        }
        await new Promise<void>((resolve) => releases.push(resolve));
        return [100n, 0n, 0n];
      };
      const runner = new QuoteRunner();
      let task!: Promise<QuoteRow[]>, settled = false;
      const result = runner.run('lunarbase', 10, (quoteSignal) => (task = adapter.quote!({ ...ctx, quoteSignal }, [100, 1000], 501n)), []);
      const outcome = result.then((value) => { settled = true; return value; }, (error) => { settled = true; return error; });
      await advanceTimersAsync(1);
      expect(releases).toHaveLength(failure === 'size' ? 2 : 3);
      expect(settled).toBe(false);
      expect(ctx.note).not.toHaveBeenCalled();
      const next = mock(async () => []);
      expect(await runner.run('lunarbase', 10, next, [])).toEqual([]);
      expect(next).not.toHaveBeenCalled();
      if (expired) { await advanceTimersAsync(9); expect(await outcome).toEqual([]); }
      releases[0](); await advanceTimersAsync(0);
      expect(await runner.run('lunarbase', 10, next, [])).toEqual([]);
      expect(next).not.toHaveBeenCalled();
      expect(ctx.note).not.toHaveBeenCalled();
      for (const release of releases) release();
      expect(await rejectionOf(task)).toMatchObject(expired ? { name: 'AbortError' } : failure === 'size' ? { message: 'sizing unavailable' } : { name: 'TypeError' });
      await outcome;
      await advanceTimersAsync(0);
      expect(adapter.logSources().find((source) => source.key === 'swap')?.address).toEqual([cfg.pool]);
      expect(ctx.note).not.toHaveBeenCalled();
      await runner.run('lunarbase', 10, next, []);
      expect(next).toHaveBeenCalledOnce();
    } finally {
      for (const release of releases) release();
      jest.useRealTimers();
    }
  });

  it.each(['valid', 'invalid', 'failed'] as const)('discards canceled %s gate results without changing shared state or releasing unsettled legs', async (gate) => {
    jest.useFakeTimers();
    try {
      const adapter = createLunarbaseAdapter();
      await adapter.discover(stub(false));
      const ctx = stub(false, gate === 'invalid' ? ZERO_SLOT : '0x' + '0'.repeat(24) + '2'.repeat(40));
      ctx.note = mock();
      ctx.pricer.tokenForUsd = (_token: string, size: number) => size;
      if (gate === 'failed') ctx.client.multicall = async () => { throw new Error('unavailable'); };
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      ctx.client.readContract = async () => { await held; return [100n, 0n, 0n]; };
      const runner = new QuoteRunner();
      let task!: Promise<QuoteRow[]>;
      const result = runner.run('lunarbase', 10, (quoteSignal) => (task = adapter.quote!({ ...ctx, quoteSignal }, [100], 501n)), []);
      await advanceTimersAsync(10);
      expect(await result).toEqual([]);
      const next = mock(async () => []);
      expect(await runner.run('lunarbase', 10, next, [])).toEqual([]);
      expect(next).not.toHaveBeenCalled();
      expect(ctx.note).not.toHaveBeenCalled();
      release();
      expect(await rejectionOf(task)).toMatchObject({ name: 'AbortError' });
      expect(ctx.note).not.toHaveBeenCalled();
      expect(adapter.logSources().find((source) => source.key === 'swap')?.address).toEqual([cfg.pool]);
      const healthy = stub(false); healthy.note = mock();
      await adapter.discover(healthy);
      expect(healthy.note.mock.calls.map(([code]: [string]) => code)).toEqual(['venue.discovery']);
    } finally { jest.useRealTimers(); }
  });

  it('keeps an unreadable pool in the tail set instead of quarantining it', async () => {
    const a = createLunarbaseAdapter();
    await a.discover(stub(false));                    // healthy: pool is known
    const before = a.logSources().find((s) => s.key === 'swap');
    expect(before).toBeDefined();
    const tailedBefore = (before!.address as string[]).length;
    expect(tailedBefore).toBeGreaterThan(0);

    await a.discover(stub(true));                     // brownout: every read fails
    const after = a.logSources().find((s) => s.key === 'swap');
    expect(after).toBeDefined();                                    // still tailed…
    expect((after!.address as string[]).length).toBe(tailedBefore);  // …and not dropped
  });

  it('does not replace a newer cached implementation with an older snapshot', async () => {
    const adapter = createLunarbaseAdapter();
    const current = stub(false, '0x' + '0'.repeat(24) + '2'.repeat(40));
    current.client.getBlockNumber = async () => 502n;
    await adapter.discover(current);
    const older = stub(false); older.note = mock();
    await adapter.discover(older);
    expect(older.note.mock.calls.map(([code]: [string]) => code)).toEqual(['venue.discovery']);
  });

  it.each(['valid', 'invalid', 'failed', 'quarantined'] as const)('discards obsolete %s quote gates and legs after a newer discovery', async (gate) => {
    const adapter = createLunarbaseAdapter();
    const quoteContext = (block: bigint, slot = IMPL_SLOT) => {
      const ctx = stub(false, slot);
      ctx.note = mock();
      ctx.client.getBlockNumber = async () => block;
      ctx.client.multicall = async ({ contracts }: any) => contracts.map((c: any) => ({ status: 'success',
        result: c.functionName === 'state' ? [1_000_000n, 100, 100, block] : ok[c.functionName] }));
      ctx.pricer.tokenForUsd = (_token: string, size: number) => size;
      ctx.client.readContract = async ({ functionName }: any) => [functionName === 'quoteXToY' ? 100_000_000n : 100n * 10n ** 18n, 0n, 0n];
      return ctx;
    };
    await adapter.discover(quoteContext(500n));
    expect(await adapter.quote!(quoteContext(500n), [100], 500n)).toHaveLength(1);
    const old = quoteContext(501n, gate === 'invalid' ? ZERO_SLOT : IMPL_SLOT);
    if (gate === 'failed') old.client.multicall = async () => { throw new Error('old snapshot unavailable'); };
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const quoteLeg = old.client.readContract;
    old.client.readContract = async (request: any) => { entered(); await held; return quoteLeg(request); };
    const pending = adapter.quote!(old, [100], 501n);
    await started;
    const newer = quoteContext(502n, gate === 'quarantined' ? ZERO_SLOT : '0x' + '0'.repeat(24) + '2'.repeat(40));
    await adapter.discover(newer);
    release();
    expect(await pending).toEqual([]);
    expect(old.note).not.toHaveBeenCalled();
    if (gate === 'quarantined') {
      expect(adapter.logSources()).toEqual([]);
      expect(adapter.quoteMarkets?.()).toEqual([cfg.market]);
      await adapter.discover(quoteContext(501n));
      expect(adapter.logSources()).toEqual([]);
      expect(adapter.quoteMarkets?.()).toEqual([cfg.market]);
      await adapter.discover(quoteContext(503n));
    }
    expect(adapter.logSources().find((source) => source.key === 'swap')?.address).toEqual([cfg.pool]);
    expect(await adapter.quote!(quoteContext(503n), [100], 503n)).toHaveLength(1);
  });

  it.each(['invalid', 'failed'] as const)('ignores an obsolete %s rediscovery instead of quarantining a newer pool', async (gate) => {
    const adapter = createLunarbaseAdapter();
    const latest = stub(false); latest.client.getBlockNumber = async () => 502n;
    await adapter.discover(latest);
    const older = stub(gate === 'failed', gate === 'invalid' ? ZERO_SLOT : undefined);
    older.note = mock();
    await adapter.discover(older);
    expect(older.note.mock.calls.map(([code]: [string]) => code)).toEqual(['venue.discovery']);
    expect(adapter.logSources().find((source) => source.key === 'swap')?.address).toEqual([cfg.pool]);
  });

  it('reports the outage as unreadable, not as a config mismatch', async () => {
    const notes: { code: string; msg: string }[] = [];
    const ctx = stub(true);
    ctx.note = (code: string, msg: string) => notes.push({ code, msg });
    const a = createLunarbaseAdapter();
    await a.discover(stub(false));
    await a.discover(ctx);
    expect(notes.some((n) => n.code === 'venue.quarantined')).toBe(false);
    expect(notes.some((n) => /state unreadable/.test(n.msg))).toBe(true);
  });

  it('still quarantines a ZERO implementation slot — that is a misconfiguration, not an outage', async () => {
    // getStorageAt RESOLVED; the slot is just empty (non-proxy, or wrong slot).
    // Classifying that as transient would keep a broken pool cached forever.
    const notes: { code: string; msg: string }[] = [];
    const a = createLunarbaseAdapter();
    await a.discover(stub(false));
    const ctx = stub(false, ZERO_SLOT);
    ctx.note = (code: string, msg: string) => notes.push({ code, msg });
    await a.discover(ctx);
    expect(notes.some((n) => n.code === 'venue.quarantined')).toBe(true);
    expect(a.logSources().find((s) => s.key === 'swap')).toBeUndefined();  // dropped, correctly
  });

  it('retains only previously admitted markets through quarantine and recovery', async () => {
    const adapter = createLunarbaseAdapter();
    await adapter.discover(stub(false, ZERO_SLOT));
    expect(adapter.quoteMarkets?.()).toEqual([]);
    await adapter.discover(stub(false));
    expect(adapter.quoteMarkets?.()).toEqual([cfg.market]);
    await adapter.discover(stub(false, ZERO_SLOT));
    expect(adapter.quoteMarkets?.()).toEqual([cfg.market]);
    expect(adapter.logSources()).toEqual([]);
    const ctx = stub(false); ctx.client.multicall = mock();
    expect(await adapter.quote!(ctx, [100], 501n, new Set([cfg.market]))).toEqual([]);
    expect(ctx.client.multicall).not.toHaveBeenCalled();
    await adapter.discover(stub(false));
    expect(adapter.quoteMarkets?.()).toEqual([cfg.market]);
    expect(adapter.logSources().find((source) => source.key === 'swap')?.address).toEqual([cfg.pool]);
  });

  it('retracts the unreadable warning once the pool reads again', async () => {
    const notes: { code: string; msg: string }[] = [];
    const a = createLunarbaseAdapter();
    await a.discover(stub(false));
    const down = stub(true); down.note = (c: string, m: string) => notes.push({ code: c, msg: m });
    await a.discover(down);
    expect(notes.some((n) => /state unreadable/.test(n.msg))).toBe(true);

    const up = stub(false); up.note = (c: string, m: string) => notes.push({ code: c, msg: m });
    await a.discover(up);
    expect(notes.some((n) => n.code === 'venue.quote.recovered' && /readable again/.test(n.msg))).toBe(true);
  });
});
