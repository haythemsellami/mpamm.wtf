// Stable/stable markets outside any one venue: the markout reference's history
// (which legs have an archive), the fill-time price learner (a stable cross is
// no asset print), and the registry's per-market reference venue.
import { describe, expect, it } from 'vitest';
import { PAIRS, isStableCross, pairOf, refCexOf, type Fill } from '@shared';
import { pairMidSeries, supportsHistoricalReference } from '../history/cex.js';
import { FillTimePrices } from '../fill-time-prices.js';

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

  it('a stable cross is benchmarked on Binance, an asset market on its own CEX', () => {
    for (const p of PAIRS.filter(isStableCross)) expect(refCexOf(p)).toBe('binance');
    expect(refCexOf(pairOf('SPYx/USDC')!)).toBe('kraken');
    expect(refCexOf(pairOf('MON/USDC')!)).toBe('bybit');
  });
});

describe('stable crosses: per-leg reference starvation', () => {
  it('reports a down AUSD leg (Kraken AUSD/USD) and a down USDC leg (Binance USDCUSDT) by name', async () => {
    const { captureReferenceFrame, checkReferenceStarvation } = await import('../datasource/live.js');
    const up = new Map<string, number>([['USDC', 1.0002], ['USDT0', 1], ['AUSD', 0]]);
    const frame = captureReferenceFrame({ assetUsd: () => 0, midForPair: () => 0, quote: () => [], stableUsdt: (k) => up.get(k) ?? 0 }, [100]);
    expect(frame.legUsdt.get('AUSD')).toBe(0);
    expect(frame.legUsdt.get('USDC')).toBe(1.0002);
    // the same check the quote loop runs over the stable legs
    const notes: string[] = [];
    const starved = new Map<string, number>();
    const io = { warn: (m: string) => { if (!notes.includes(m)) notes.push(m); }, clear: () => {}, announce: () => {} };
    const legs = [
      { key: 'AUSD', cex: 'kraken', cexSymbol: 'AUSD/USD', symbol: 'AUSD' },
      { key: 'USDC', cex: 'binance', cexSymbol: 'USDCUSDT', symbol: 'USDC' },
    ];
    checkReferenceStarvation(legs, (k) => frame.legUsdt.get(k) ?? 0, starved, 1_800_000_000_000, io);
    expect(notes).toEqual(['kraken feed has no AUSD/USD mid — AUSD pairs are hidden (reference/markouts unavailable)']);
  });
});
