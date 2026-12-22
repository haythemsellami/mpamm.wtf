import { SIZES_USD, pairOf } from '@shared';

/** The pop-out window `/?view=chart&pair=MON/USDC&size=1000&v=id1,id2`: only that pair's chart with the opener's enabled
 *  venues (`v`, absent = the default set). An unknown pair falls through to the normal app. */
export interface ChartView {
  pair: string;
  size: number;
  venues: string[] | null;
}

export function parseChartView(search: string): ChartView | null {
  const q = new URLSearchParams(search),
    pair = q.get('pair'),
    size = Number(q.get('size')),
    v = q.get('v');
  if (q.get('view') !== 'chart' || !pair || !pairOf(pair)) return null;
  return { pair, size: (SIZES_USD as readonly number[]).includes(size) ? size : 1000, venues: v ? v.split(',').filter(Boolean) : null };
}

export const chartViewUrl = (pair: string, size: number, venues?: readonly string[]): string => {
  const q = new URLSearchParams({ view: 'chart', pair, size: String(size) });
  if (venues?.length) q.set('v', venues.join(','));
  return `${location.pathname}?${q}`;
};
