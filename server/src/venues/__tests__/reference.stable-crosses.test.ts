// Stable/stable reference: each leg's USDT-terms price, ratio = the pair's mid.
// USDC from Binance USDCUSDT, USDT0 is Tether's USDT (1), AUSD from Kraken's
// AUSD/USD over USDT/USD (no Binance book). A leg whose book is down makes the
// cross unmarked (0), never parity-pegged. No CEX walk rows are produced.
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { mockModule, restoreModules } from '@shared/test-utils';
const mids = new Map<string, number>();
// Feed mocks must be registered before the module under test is imported below.
await mockModule(import.meta, '../../kraken.js', () => ({ KrakenFeed: class { mid(s: string) { return mids.get(s) ?? 0; } settledMid(s: string) { return mids.get(s) ?? 0; } walk() { return { price: 0, filledBase: 0, filledFull: false }; } changePct() { return 0; } } }));
await mockModule(import.meta, '../../binance.js', () => ({ BinanceFeed: class { mid(s: string) { return mids.get(s) ?? 0; } walk() { return { price: 0, filledBase: 0, filledFull: false }; } changePct() { return 0; } } }));
await mockModule(import.meta, '../../bybit.js', () => ({ BybitFeed: class { mid() { return mids.get('MONUSDT') ?? 0; } crossMid(s: string) { return mids.get(s) ?? 0; } walk() { return { price: 0, filledBase: 0, filledFull: false }; } changePct() { return 0; } } }));
const { createReferenceRegistry } = await import('../reference.js');

const USDC_USDT = 1.0002;
const AUSD_USD = 1.003, USDT_USD = 0.998;
const AUSD_IN_USDT = AUSD_USD / USDT_USD;

afterAll(restoreModules);
beforeEach(() => {
  mids.clear();
  for (const [s, p] of Object.entries({ USDCUSDT: USDC_USDT, 'AUSD/USD': AUSD_USD, 'USDT/USD': USDT_USD })) mids.set(s, p);
});

describe('stable/stable mid', () => {
  it('USDC/USDT0 is the USDCUSDT book (USDT0 is USDT, exact 1)', () => {
    expect(createReferenceRegistry().midForPair('USDC/USDT0')).toBeCloseTo(USDC_USDT, 12);
  });

  it('a Kraken-only leg (AUSD) is its AUSD/USD over USDT/USD', () => {
    const r = createReferenceRegistry();
    expect(r.midForPair('USDC/AUSD')).toBeCloseTo(USDC_USDT / AUSD_IN_USDT, 12);
    expect(r.midForPair('USDT0/AUSD')).toBeCloseTo(1 / AUSD_IN_USDT, 12);
  });

  it('is zero while a leg book is down: no parity fallback', () => {
    const r = createReferenceRegistry();
    mids.delete('USDCUSDT');
    expect(r.midForPair('USDC/USDT0')).toBe(0);
    expect(r.midForPair('USDC/AUSD')).toBe(0);
    mids.set('USDCUSDT', USDC_USDT);
    mids.delete('AUSD/USD');
    expect(r.midForPair('USDC/AUSD')).toBe(0);
    expect(r.midForPair('USDT0/AUSD')).toBe(0);
    expect(r.midForPair('USDC/USDT0')).toBeCloseTo(USDC_USDT, 12);
  });

  it('is zero for a market that is not registered', () => {
    expect(createReferenceRegistry().midForPair('USDC/USD1')).toBe(0);
  });

  it('a crypto market keeps its CEX mid (unchanged by the stable branch)', () => {
    mids.set('MONUSDT', 0.03);
    expect(createReferenceRegistry().midForPair('MON/USDC')).toBeCloseTo(0.03 / USDC_USDT, 12);
  });
});

describe('stable/stable quotes', () => {
  it('produce no CEX walk rows: there is no base-asset book to walk', () => {
    const rows = createReferenceRegistry().quote([100, 1000], new Set(['USDC/USDT0', 'USDC/AUSD', 'USDT0/AUSD']));
    expect(rows).toEqual([]);
  });
});

describe('stable leg books (stableBookMid)', () => {
  it('reads each leg book from its own CEX feed, 0 while it is down', () => {
    const r = createReferenceRegistry();
    expect(r.stableBookMid('binance', 'USDCUSDT')).toBeCloseTo(USDC_USDT, 12);
    expect(r.stableBookMid('kraken', 'AUSD/USD')).toBeCloseTo(AUSD_USD, 12);
    expect(r.stableBookMid('kraken', 'USDT/USD')).toBeCloseTo(USDT_USD, 12);
    mids.delete('USDT/USD');
    expect(r.stableBookMid('kraken', 'USDT/USD')).toBe(0);
    expect(r.midForPair('USDT0/AUSD')).toBe(0);
  });
});
