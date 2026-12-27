import { describe, expect, it } from 'vitest';
import { MARKETS } from '@shared';
import { groupPairs, searchMarkets } from './pair-search';

describe('pair filter', () => {
  it('groups by the displayed base token in registry order, keeping wrappers apart', () => {
    const bases = groupPairs(MARKETS).map((g) => g.base);
    expect(bases.slice(0, 5)).toEqual(['MON', 'BTC', 'ETH', 'cbBTC', 'WBTC']);
    expect(bases).toContain('NVDAx');
    expect(groupPairs(MARKETS).flatMap((g) => g.markets)).toHaveLength(MARKETS.length);
  });

  it('matches every term anywhere, or base/quote parts around a slash', () => {
    const hit = (q: string) => searchMarkets(MARKETS, q);
    expect(hit('nvda usdc').slice(0, 2)).toEqual(['NVDAx/USDC', 'wNVDAx/USDC']);
    expect(hit('btc/ mon').slice(0, 2)).toEqual(['BTC/MON', 'cbBTC/MON']);
    expect(hit('/mon').every((m) => m.endsWith('/MON'))).toBe(true);
    expect(hit('tsla/').length).toBeGreaterThan(0);
    expect(hit('tsla/').every((m) => m.split('/')[0].toLowerCase().includes('tsla'))).toBe(true);
    expect(groupPairs(MARKETS, 'nope')).toEqual([]);
  });
});

describe('pair search', () => {
  const list = ['MON/USDC', 'BTC/USDC', 'cbBTC/USDC', 'WBTC/cbBTC', 'USDC/USDT0', 'ETH/USDC', 'XAUt/BTC', 'NVDAx/USDC', 'wNVDAx/USDC'];
  const s = (q: string, l: readonly string[] = list) => searchMarkets(l, q);
  it('keeps the list order for an empty query and returns nothing for no match', () => {
    expect(s('')).toEqual(list);
    expect(s('  / ')).toEqual(list);
    expect(s('zzz')).toEqual([]);
  });
  it('ranks exact > prefix > substring, ties in list order, case-insensitive', () => {
    expect(s('BTC').slice(0, 4)).toEqual(['BTC/USDC', 'XAUt/BTC', 'WBTC/cbBTC', 'cbBTC/USDC']); // exact base, exact quote, wrapper alias, substring
    expect(s('mo')).toEqual(['MON/USDC']);
    expect(s('sd')).toEqual(['USDC/USDT0', ...list.filter((m) => m !== 'USDC/USDT0' && /USD/i.test(m))]); // base hit first, then list order
    expect(s('eth')[0]).toBe('ETH/USDC');
  });
  it('matches either order and treats / - _ space as separators', () => {
    for (const q of ['usdc/usdt', 'usdt usdc', 'usdc-usdt', 'usdt_usdc', 'usdt/usdc']) expect(s(q)[0]).toBe('USDC/USDT0');
    expect(s('usdc/usdt')).toEqual(['USDC/USDT0']);
  });
  it('lets several terms target one leg', () => {
    expect(s('cb btc')).toContain('cbBTC/USDC');
    expect(s('nvda x')).toContain('NVDAx/USDC');
    expect(s('w nvdax')).toContain('wNVDAx/USDC');
    expect(s('cb zzz')).toEqual([]);
  });
  it('does not match a short term against the other leg wrapper alias', () => {
    const l = ['BTC/MON', 'BTC/ETH', 'BTC/USDC', 'WBTC/cbBTC'];
    expect(s('w btc', l)[0]).toBe('WBTC/cbBTC');
    expect(s('btc w', l)[0]).toBe('WBTC/cbBTC');
  });
  it('resolves aliases from the token registry', () => {
    expect(s('wbtc')).toContain('BTC/USDC');
    expect(s('cbbtc')).not.toContain('BTC/USDC');
    expect(s('weth')).toEqual(['ETH/USDC']);
    expect(s('wmon')).toEqual(['MON/USDC']);
    expect(s('usdt')[0]).toBe('USDC/USDT0');
    expect(s('nvdax/usdc')).toEqual(['NVDAx/USDC', 'wNVDAx/USDC']);
  });
});
