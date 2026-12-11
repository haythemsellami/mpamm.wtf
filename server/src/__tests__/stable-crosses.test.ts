// Stable/stable markets outside any one venue: the markout reference's history
// (which legs have an archive), the fill-time price learner (a stable cross is
// no asset print), and the registry's per-market reference venue.
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { PAIRS, TOKENS, isIndicativeRef, isStableCross, pairOf, refCexOf, stableCrossRefLabel, stableLegBooks, type Fill } from '@shared';
import { pairMidSeries, supportsHistoricalReference } from '../history/cex.js';
import { FillTimePrices } from '../fill-time-prices.js';
import { stubGlobal, unstubAllGlobals } from '@shared/test-utils';

describe('stable crosses: historical markout reference', () => {
  it('has a keyless history where both legs have one (USDC via Binance, USDT0 is 1)', () => {
    expect(supportsHistoricalReference('USDC/USDT0')).toBe(true);
  });

  it('is live-only where a leg has no archive (AUSD: Kraken keeps none keylessly)', async () => {
    expect(supportsHistoricalReference('USDC/AUSD')).toBe(false);
    expect(supportsHistoricalReference('USDT0/AUSD')).toBe(false);
    // no series, and no network: an unsupported market answers null at once
    expect(await pairMidSeries('USDC/AUSD', 0, 1000)).toBeNull();
  });

  afterEach(() => { unstubAllGlobals(); });

  it('reads the USDC leg from 1s klines, like a base leg (a 1m close repeats inside its minute)', async () => {
    const urls: string[] = [];
    const t0 = 1_790_000_000_000;
    stubGlobal('fetch', mock(async (url: string) => {
      urls.push(url);
      // one 1s kline per second over [t0-2s, t0+3s): close time = open + 999, close steps per second
      const rows = Array.from({ length: 5 }, (_, i) => { const open = t0 - 2_000 + i * 1_000; return [open, '1', '1', '1', String(1 + i * 1e-5), '0', open + 999]; });
      return { ok: true, json: async () => (url.includes('startTime') && urls.length === 1 ? rows : []) } as Response;
    }));
    const series = await pairMidSeries('USDC/USDT0', t0, t0 + 2_000);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.includes('symbol=USDCUSDT') && u.includes('interval=1s'))).toBe(true);
    // two offsets one second apart read two different closes
    expect(series!.at(t0)).not.toBe(series!.at(t0 + 1_000));
  });

  it('leaves the asset markets unchanged', () => {
    expect(supportsHistoricalReference('MON/USDC')).toBe(true);
    expect(supportsHistoricalReference('SPYx/USDC')).toBe(false);
  });
});

describe('stable crosses: fill-time price prints', () => {
  const fill = (market: string, execPx: number, ts: number): Pick<Fill, 'market' | 'execPx' | 'ts' | 'pxApprox'> => ({ market, execPx, ts, pxApprox: false });

  it('a stable/stable fill prints no asset price (its base is a stable, not an asset)', () => {
    const prices = new FillTimePrices();
    const t = 1_790_952_940_000;
    prices.observe([fill('USDC/USDT0', 1.00038, t), fill('USDC/AUSD', 0.99876, t)]);
    expect(prices.usdAt('USDC', t, t)).toBeUndefined();
    expect(prices.usdAt('USDT0', t, t)).toBeUndefined();
  });

  it('an asset-quoted-by-stable fill still prints its asset', () => {
    const prices = new FillTimePrices();
    const t = 1_790_952_940_000;
    prices.observe([fill('MON/USDC', 0.031, t)]);
    expect(prices.usdAt('MON', t, t)).toBeCloseTo(0.031, 12);
  });
});

describe('stable crosses: reference venue and registry shape', () => {
  it('every stable cross is registered once, with no duplicate symbol', () => {
    const symbols = PAIRS.map((p) => p.symbol);
    expect(new Set(symbols).size).toBe(symbols.length);
  });

  it('a stable cross has no CEX benchmark venue (no walk), an asset market its own CEX', () => {
    for (const p of PAIRS.filter(isStableCross)) expect(refCexOf(p)).toBeUndefined();
    expect(refCexOf(pairOf('SPYx/USDC')!)).toBe('kraken');
    expect(refCexOf(pairOf('MON/USDC')!)).toBe('bybit');
  });
});

describe('stable crosses: leg books and the indicative AUSD reference', () => {
  it('USDT0 = 1 is an explicit registry flag, not a symbol match', () => {
    expect(TOKENS.USDT0.isUsdt).toBe(true);
    expect(stableLegBooks('USDT0')).toEqual([]);
    expect(stableLegBooks('USDC')).toEqual([{ cex: 'binance', symbol: 'USDCUSDT' }]);
    expect(stableLegBooks('AUSD')).toEqual([{ cex: 'kraken', symbol: 'AUSD/USD' }, { cex: 'kraken', symbol: 'USDT/USD' }]);
  });

  it('marks only the AUSD crosses indicative (Kraken AUSD/USD is a thin book)', () => {
    expect(isIndicativeRef(pairOf('USDC/USDT0')!)).toBe(false);
    expect(isIndicativeRef(pairOf('USDC/AUSD')!)).toBe(true);
    expect(isIndicativeRef(pairOf('USDT0/AUSD')!)).toBe(true);
    expect(isIndicativeRef(pairOf('MON/AUSD')!)).toBe(false);
  });

  it('names each cross by the books it actually reads', () => {
    expect(stableCrossRefLabel(pairOf('USDC/USDT0')!)).toBe('Binance USDCUSDT over USDT0 = 1');
    expect(stableCrossRefLabel(pairOf('USDT0/AUSD')!)).toBe('USDT0 = 1 over Kraken AUSD/USD ÷ USDT/USD');
  });
});

describe('stable crosses: per-book reference starvation', () => {
  const run = async (down: string) => {
    const { STABLE_LEG_BOOKS, captureReferenceFrame, checkReferenceStarvation } = await import('../datasource/live.js');
    const frame = captureReferenceFrame({ assetUsd: () => 0, midForPair: () => 0, quote: () => [], stableBookMid: (_cex, symbol) => (symbol === down ? 0 : 1) }, [100]);
    const notes: string[] = [];
    const io = { warn: (m: string) => { if (!notes.includes(m)) notes.push(m); }, clear: () => {}, announce: () => {} };
    checkReferenceStarvation(STABLE_LEG_BOOKS, (k) => frame.legBookMids.get(k) ?? 0, new Map(), 1_800_000_000_000, io);
    return notes;
  };

  it('names Kraken USDT/USD, not AUSD/USD, when the USDT/USD book is the one down', async () => {
    expect(await run('USDT/USD')).toEqual(['kraken feed has no USDT/USD mid — USDC/AUSD, USDT0/AUSD pairs are hidden (reference/markouts unavailable)']);
  });

  it('names Kraken AUSD/USD when that book is down, and Binance USDCUSDT for the USDC leg', async () => {
    expect(await run('AUSD/USD')).toEqual(['kraken feed has no AUSD/USD mid — USDC/AUSD, USDT0/AUSD pairs are hidden (reference/markouts unavailable)']);
    expect(await run('USDCUSDT')).toEqual(['binance feed has no USDCUSDT mid — USDC/USDT0, USDC/AUSD pairs are hidden (reference/markouts unavailable)']);
  });
});

describe('stable crosses: simulator', () => {
  it('emits no CEX rows for a stable cross, as live sends none', async () => {
    const { SimDataSource } = await import('../datasource/sim.js');
    const rows = (new SimDataSource() as any).buildMatrix([100], new Set(PAIRS.filter(isStableCross).map((p) => p.symbol)), false) as { venueId: string }[];
    expect(rows.some((r) => ['binance', 'bybit', 'kraken'].includes(r.venueId))).toBe(false);
    expect(rows.length).toBeGreaterThan(0);
  });
});
