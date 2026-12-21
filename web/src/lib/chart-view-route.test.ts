import { describe, expect, it } from 'vitest';
import { parseChartView } from './chart-view-route';

describe('parseChartView', () => {
  it('parses a registered pair and size', () => {
    expect(parseChartView('?view=chart&pair=MON%2FUSDC&size=10000')).toEqual({ pair: 'MON/USDC', size: 10000, venues: null });
  });
  it('carries the opener enabled venues, absent when not passed', () => {
    expect(parseChartView('?view=chart&pair=MON/USDC&v=a,b')?.venues).toEqual(['a', 'b']);
    expect(parseChartView('?view=chart&pair=MON/USDC&v=')?.venues).toBeNull();
  });
  it('defaults an unlisted size to $1k', () => {
    expect(parseChartView('?view=chart&pair=MON/USDC&size=7')?.size).toBe(1000);
    expect(parseChartView('?view=chart&pair=MON/USDC')?.size).toBe(1000);
  });
  it('is null for the normal app, an unknown pair, or another view', () => {
    expect(parseChartView('')).toBeNull();
    expect(parseChartView('?pair=MON/USDC')).toBeNull();
    expect(parseChartView('?view=chart&pair=NOPE/USDC')).toBeNull();
    expect(parseChartView('?view=table&pair=MON/USDC')).toBeNull();
  });
});
