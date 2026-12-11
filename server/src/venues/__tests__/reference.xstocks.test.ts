import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { mockModule, restoreModules } from '@shared/test-utils';
const mids = new Map<string, number>();
const walked: string[] = [];   // every symbol a mock feed walked
const walkedSizes: number[] = [];
const walk = (symbol: string, side: string, size: number) => { walked.push(symbol); walkedSizes.push(size); return { price: mids.get(symbol)! * (side === 'buy' ? 1.001 : 0.999), filledBase: size, filledFull: true }; };
await mockModule(import.meta, '../../kraken.js', () => ({ KrakenFeed: class { settledMid(s: string) { return mids.get(s) ?? 0; } mid(s: string) { return mids.get(s) ?? 0; } walk = walk; changePct() { return 3; } } }));
await mockModule(import.meta, '../../binance.js', () => ({ BinanceFeed: class { mid(s: string) { return mids.get(s) ?? 0; } walk = walk; changePct() { return 2; } } }));
await mockModule(import.meta, '../../bybit.js', () => ({ BybitFeed: class {
  mid() { return mids.get('MONUSDT') ?? 0; }
  crossMid(s: string) { return mids.get(s) ?? 0; }
  walk(side: string, size: number) { return walk('MONUSDT', side, size); }
  changePct() { return 1; }
} }));
const { UsdPricer } = await import('../../pricer.js');
const { createReferenceRegistry } = await import('../reference.js');
const { supportsHistoricalReference, pairMidSeries } = await import('../../history/cex.js');
const { config } = await import('../../config.js');

afterAll(restoreModules);
beforeEach(() => {
  mids.clear();
  for (const [s, p] of Object.entries({ 'SPYx/USD': 800, 'QQQx/USD': 700, 'USDC/USD': 1.002, 'USDT/USD': 0.998, 'AUSD/USD': 1.003, BTCUSDT: 100_000, MONUSDT: 0.03, WBTCBTC: 0.999, XAUTUSDT: 4000, USDCUSDT: 1.0002 })) mids.set(s, p);
});
describe('per-CEX routing', () => {
  it("routes each base to its own CEX's book, walk, change, fee and venue id", () => {
    const r = createReferenceRegistry();
    expect([r.assetUsd('MON'), r.assetUsd('BTC'), r.assetUsd('SPYx')]).toEqual([0.03, 100_000, 800]);
    expect([r.changePctFor('MON'), r.changePctFor('BTC'), r.changePctFor('SPYx')]).toEqual([1, 2, 3]);
    // each meta carries its configured fee for the Execution prose's fallback
    expect(r.metas().map((v) => [v.id, v.takerBps])).toEqual([
      ['bybit', config.takerBps], ['binance', config.binanceTakerBps], ['kraken', config.krakenXstockTakerBps],
    ]);
    const rows = r.quote([100], new Set(['MON/USDC', 'BTC/USDC', 'SPYx/USDC']));
    expect(rows.map((row) => [row.market, row.venueId, row.feeBps])).toEqual([
      ['MON/USDC', 'bybit', config.takerBps],
      ['BTC/USDC', 'binance', config.binanceTakerBps],
      ['SPYx/USDC', 'kraken', config.krakenXstockTakerBps],
    ]);
    // each walked its own book: ask = book mid × 1.001 in pair terms, plus that CEX's fee
    expect(rows[0].askPx).toBeCloseTo(0.03 * 1.001 / 1.0002 * (1 + config.takerBps / 1e4), 12);
    expect(rows[1].askPx).toBeCloseTo(100_000 * 1.001 * 0.999 / 1.0002 * (1 + config.binanceTakerBps / 1e4), 6);
    expect(rows[2].askPx).toBeCloseTo(800 * 1.001 / 1.002 * (1 + config.krakenXstockTakerBps / 1e4), 9);
  });
});

describe('one walk per base and size', () => {
  it('walks each base book once per size, and every pair gets the rows it got on its own', () => {
    const r = createReferenceRegistry();
    const spyx = new Set(['SPYx/USDC', 'SPYx/USDT0', 'SPYx/AUSD', 'SPYx/MON', 'SPYx/BTC', 'SPYx/cbBTC', 'SPYx/XAUt']);
    walked.length = 0;
    const rows = r.quote([100, 1000], spyx);
    expect(rows).toHaveLength(spyx.size * 2);
    expect(walked.filter((s) => s === 'SPYx/USD')).toHaveLength(4);   // 2 sizes x buy/sell, not 7 pairs x 4
    for (const row of rows) {
      const [alone] = r.quote([row.sizeUsd], new Set([row.market]));
      expect({ ...row, ts: 0 }).toEqual({ ...alone, ts: 0 });
    }
  });
});

describe('xStock pair terms', () => {
  it('converts actual token/USD books separately into USDC, USDT0 and AUSD', () => {
    const r = createReferenceRegistry();
    expect(r.assetUsd('SPYx')).toBe(800);
    expect(r.midForPair('SPYx/USDC')).toBeCloseTo(800 / 1.002, 10);
    expect(r.midForPair('SPYx/USDT0')).toBeCloseTo(800 / 0.998, 10);
    expect(r.midForPair('SPYx/AUSD')).toBeCloseTo(800 / 1.003, 10);
    expect(r.refVenueIdForBase('SPYx')).toBe('kraken');
  });
  it('converts USD/USDT across exchanges and applies WBTC basis to the quote leg', () => {
    const r = createReferenceRegistry();
    expect(r.midForPair('SPYx/BTC')).toBeCloseTo(800 / (100_000 * 0.998 * 0.999), 12);
    expect(r.midForPair('SPYx/cbBTC')).toBeCloseTo(800 / (100_000 * 0.998), 12);
    expect(r.midForPair('SPYx/MON')).toBeCloseTo(800 / (0.03 * 0.998), 8);
    expect(r.midForPair('QQQx/SPYx')).toBeCloseTo(700 / 800, 12);
    expect(r.midForPair('XAUt/BTC')).toBeCloseTo(4000 / (100_000 * 0.999), 12);
  });
  it('does not peg or borrow another feed when a required conversion is missing', () => {
    const r = createReferenceRegistry();
    mids.delete('USDT/USD'); expect(r.midForPair('SPYx/BTC')).toBe(0);
    expect(r.midForPair('QQQx/SPYx')).toBeGreaterThan(0);
    mids.delete('USDC/USD'); expect(r.midForPair('SPYx/USDC')).toBe(0);
    expect(r.quote([100], new Set(['SPYx/USDC']))).toEqual([]);
    mids.set('USDT/USD', 0.998); mids.delete('WBTCBTC');
    expect(r.midForPair('SPYx/BTC')).toBe(0);
  });
  it('sizes in token units, walks the token book, and adds the configured xStock fee', () => {
    const row = createReferenceRegistry().quote([800], new Set(['SPYx/USDC']))[0];
    expect(row.venueId).toBe('kraken'); expect(row.feeBps).toBe(config.krakenXstockTakerBps);
    expect(row.askPx).toBeCloseTo(800 * 1.001 / 1.002 * (1 + config.krakenXstockTakerBps / 1e4), 10);
    expect(row.bidPx).toBeCloseTo(800 * 0.999 / 1.002 * (1 - config.krakenXstockTakerBps / 1e4), 10);
  });
  it('converts the Kraken mid and walk to share units and sizes the Hanji leg in shares', () => {
    const rate = 1.25;
    const r = createReferenceRegistry({ rate: (token) => token === 'WQQQX' ? rate : 1 });
    const px = 700 * rate / 1.002;
    expect(r.midForPair('wQQQx/USDC')).toBeCloseTo(px, 10);
    expect(r.midForPair('QQQx/USDC')).toBeCloseTo(700 / 1.002, 10);
    const pricer = new UsdPricer(r.assetUsd, r.midForPair, r.settledUsd);
    expect(pricer.tokenForUsd('WQQQX', 875)).toBe(1);
    expect(pricer.tokenForUsd('QQQX', 875)).toBe(1.25);
    expect(pricer.usdForToken('WQQQX', 2)).toBe(1750);
    walkedSizes.length = 0;
    const [row] = r.quote([875], new Set(['wQQQx/USDC']));
    expect(walkedSizes).toEqual([1.25, 1.25]);  // the Kraken book is in underlying units
    expect(row.askPx).toBeCloseTo(px * 1.001 * (1 + config.krakenXstockTakerBps / 1e4), 9);
    expect(row.bidPx).toBeCloseTo(px * 0.999 * (1 - config.krakenXstockTakerBps / 1e4), 9);
  });
  it('fails closed by default: the process-wide parity state has read nothing in a fresh process', () => {
    mids.set('ANTx/USD', 91.5);
    const r = createReferenceRegistry();
    expect(r.midForPair('wANTx/USDC')).toBe(0);
    expect(r.assetUsd('ANTx')).toBe(0);  // historical wrapped-share asset key
    expect(r.midForPair('ANTx/USDC')).toBeCloseTo(91.5 / 1.002, 10);
    expect(r.quote([100], new Set(['ANTx/USDC']))).toHaveLength(1);
    expect(r.quote([100], new Set(['wANTx/USDC']))).toEqual([]);
    expect(r.midForPair('SPYx/USDC')).toBeGreaterThan(0);
  });
  it('distinguishes unsupported xStock archives from existing crypto histories', async () => {
    expect(supportsHistoricalReference('SPYx/USDC')).toBe(false);
    expect(supportsHistoricalReference('QQQx/SPYx')).toBe(false);
    expect(supportsHistoricalReference('BTC/USDC')).toBe(true);
    expect(await pairMidSeries('SPYx/USDC', 0, 1000)).toBeNull();
  });
});
