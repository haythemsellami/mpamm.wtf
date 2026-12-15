// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchMarkets } from './api';
import { hasLpPnl, lpPnlBucket, lpPnlOf } from './lp-pnl';

afterEach(() => vi.unstubAllGlobals());

describe('LP PnL through fetchMarkets', () => {
  it('reads lpPnlUsd from /api/bootstrap?volume=1 and sums it per venue', async () => {
    const body = {
      volume: [
        { utcDay: '2026-12-06', partial: false, byVenue: { a: { usd: 5, swaps: 1 }, b: { usd: 9, swaps: 2, lpPnlUsd: -1.5 } } },
        { utcDay: '2026-12-07', partial: false, byVenue: { b: { usd: 0, swaps: 0, lpPnlUsd: 11.43 } } },
      ],
    };
    const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const r = await fetchMarkets(true);
    expect(fetch).toHaveBeenCalledWith('/api/bootstrap?volume=1');
    expect(hasLpPnl(r.volume)).toBe(true);
    expect(lpPnlOf(r.volume, 'b')).toBeCloseTo(9.93, 10);
    expect(lpPnlOf(r.volume, 'a')).toBeNull();
    expect(hasLpPnl([{ utcDay: '2026-12-05', partial: false, byVenue: { a: { usd: 5, swaps: 1 } } }])).toBe(false);
  });
});

describe('lpPnlBucket', () => {
  it('skips a latest bucket of only today and picks the last closed one', () => {
    const closed = { days: [{ utcDay: '2026-12-07', partial: false, byVenue: { b: { usd: 1, swaps: 1, lpPnlUsd: 11.43 } } }] };
    const today = { days: [{ utcDay: '2026-12-08', partial: true, byVenue: { b: { usd: 2, swaps: 1 } } }] };
    expect(lpPnlBucket([closed, today])).toBe(closed);
    expect(lpPnlBucket([today])).toBeUndefined();
  });
});
