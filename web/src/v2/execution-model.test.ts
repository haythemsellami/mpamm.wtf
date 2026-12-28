import { describe, expect, it } from 'vitest';
import type { DepthSnapshot, QuoteRow, VenueMeta } from '@shared';
import type { QuotePoint } from '../lib/quote-series';
import {
  bandPath,
  boardDepth,
  boardSpreads,
  cheapest,
  cost,
  decimals,
  inside,
  placeNames,
  pxDecimals,
  quotesOf,
  quoteUsd,
  reach,
  received,
  priceLabels,
  referenceNote,
  ticksTo,
  tightest,
  tracePath,
} from './execution-model';

const venue = (id: string, role: VenueMeta['role'] = 'venue'): VenueMeta => ({
  id,
  name: id,
  role,
  kind: 'amm',
  color: { light: '#000', dark: '#fff' },
});
/** A row around a mid of 2, from its bps. */
const row = (venueId: string, bidBps: number | null, askBps: number | null, over: Partial<QuoteRow> = {}): QuoteRow => ({
  venueId,
  market: 'MON/USDC',
  sizeUsd: 1000,
  bidBps: bidBps ?? 0,
  askBps: askBps ?? 0,
  bidPx: bidBps === null ? 0 : 2 * (1 + bidBps / 1e4),
  askPx: askBps === null ? 0 : 2 * (1 + askBps / 1e4),
  spreadBps: bidBps === null || askBps === null ? 0 : askBps - bidBps,
  filledFull: true,
  feeBps: 0,
  ts: 0,
  ...over,
});

describe('what a trade receives', () => {
  it('matches the price the venue quotes, on both sides', () => {
    // MON/USDC on 27 Dec 2026: ThogAMM asked 0.009049726666702233 and bid 0.00904138967615 for $1,000.
    const mid = 0.009045025254;
    expect(received('buy', 1000, 5.197808142451965, mid, 1)).toBeCloseTo(1000 / 0.009049726666702233, 0);
    // A sale of $1,000 of MON at the mid is worth its size times bid over mid.
    expect(received('sell', 1000, 4.019402793500326, mid, 1)).toBeCloseTo((1000 / mid) * 0.00904138967615, 3);
  });
  it('pays in the quote token when that is not a dollar', () => {
    // $1,000 of BTC at 10 bps, sold for MON at $0.01.
    expect(received('sell', 1000, 10, 8_700_000, 0.01)).toBeCloseTo(99_900, 6);
    // Bought with MON: $1,000 at $0.01 a MON is 100,000 MON, for a BTC of 8,700,000 MON plus 10 bps.
    expect(received('buy', 1000, 10, 8_700_000, 0.01)).toBeCloseTo(100_000 / 8_708_700, 9);
  });
  it('knows a quote token by its dollar market, and a stablecoin without one', () => {
    const board = [row('a', -10, 10, { market: 'MON/ETH' }), row('a', -10, 10)];
    expect(quoteUsd('cbBTC/MON', board)).toBeCloseTo(2, 9);
    expect(quoteUsd('cbBTC/ETH', board)).toBeNull();
    expect(quoteUsd('MON/USDT0', [])).toBe(1);
  });
  it('shows about a tenth of a bp', () => {
    expect(decimals(110_624, false)).toBe(0);
    expect(decimals(1.35231, false)).toBe(5);
    expect(decimals(0.0114, false)).toBe(7);
    expect(decimals(9_992.03, true)).toBe(2);
    expect(pxDecimals(0.00895)).toBe(6);
    expect(pxDecimals(3626.69)).toBe(2);
    expect(pxDecimals(0.9998, true)).toBe(6);
  });
});

const depth = {
  venues: [
    {
      venueId: 'a',
      maxNotional: 1000,
      points: [
        { notional: 100, askBps: 5, bidBps: -1 },
        { notional: 1000, askBps: 9 },
      ],
    },
    {
      venueId: 'b',
      maxNotional: 1468,
      points: [
        { notional: 100, askBps: 6, bidBps: 2 },
        { notional: 1000, askBps: 7, bidBps: -9 },
        { notional: 1468, askBps: 20 },
      ],
    },
  ],
} as DepthSnapshot;

describe('depth', () => {
  it('costs what a side loses from the mid, so a bid above it is a gain', () => {
    expect(cost(depth.venues[1], 'sell', 100)).toBe(-2);
    expect(cost(depth.venues[1], 'sell', 1000)).toBe(9);
    expect(cost(depth.venues[0], 'sell', 1000)).toBeNull();
    expect(cost(depth.venues[0], 'buy', 1468)).toBeNull();
  });
  it('names the cheapest at each size, and nobody where nobody fills', () => {
    const runs = cheapest(depth, 'buy', new Set(['a', 'b']));
    expect(runs.map((r) => r.id)).toEqual(['a', null, 'b', null]);
    expect(runs.map((r) => r.n)).toEqual([1, 5, 2, 8]);
    expect(cheapest(depth, 'buy', new Set(['b']))[0].id).toBe('b');
  });
});

it('prices one size from the board, by whole fills and from one mid', () => {
  const older = row('older', -3, 7);
  const board = [
    row('partial', -1, 1, { filledFull: false, ts: 3 }),
    row('asks', null, 5, { ts: 2 }),
    // Quoted blocks earlier, at a mid 10 bps higher: 7 bps from its own mid, about 17 from the newest.
    { ...older, bidPx: older.bidPx * 1.001, askPx: older.askPx * 1.001 },
    row('elsewhere', -1, 1, { market: 'MON/AUSD', ts: 9 }),
  ];
  const first = boardDepth(board, 'MON/USDC')!;
  expect(first.refMid).toBeCloseTo(2, 12);
  expect(first.venues.map((v) => v.venueId)).toEqual(['partial', 'asks', 'older']);
  const [partial, asks, old] = first.venues;
  expect([cost(partial, 'buy', 1000), cost(partial, 'sell', 1000)]).toEqual([null, null]);
  expect(cost(asks, 'buy', 1000)).toBeCloseTo(5, 6);
  expect(cost(asks, 'sell', 1000)).toBeNull();
  expect(cost(old, 'buy', 1000)).toBeCloseTo(17.007, 6);
  expect(cost(old, 'sell', 1000)).toBeCloseTo(-6.997, 6);
  expect(boardDepth(board.slice(0, 1), 'MON/USDC')).toBeNull();
});

describe('live quotes', () => {
  const venues = [venue('wide'), venue('tight'), venue('late'), venue('part'), venue('amm', 'baseline')];
  const quotes = quotesOf(
    venues,
    [row('wide', -20, 20), row('tight', -5, 4), row('part', -1, 1, { filledFull: false }), row('amm', -2, 2)],
    [{ venueId: 'late', rows: [row('late', -1, 1)], block: 1, age: 1 }],
    'MON/USDC',
    1000,
  );
  it('ranks whole two-sided quotes, then partial ones, then late venues', () => {
    expect(quotes.map((q) => q.venue.id)).toEqual(['amm', 'tight', 'wide', 'part', 'late']);
  });
  it('compares neither baselines, partial fills nor late rows as the tightest propAMM', () => {
    expect(tightest(quotes)?.venue.id).toBe('tight');
    expect(inside(quotes)).toBe(4);
  });
  it('gives a market its tightest propAMM, and none when nobody fills both sides', () => {
    const map = new Map(venues.map((v) => [v.id, v]));
    const board = boardSpreads(
      [row('amm', -1, 1), row('wide', -20, 20), row('tight', -5, 4), row('part', null, 3, { market: 'ETH/USDC', oneSided: true })],
      map,
    );
    expect(board.get('MON/USDC')).toMatchObject({ venue: { id: 'tight' }, spread: 9 });
    expect(board.get('ETH/USDC')).toBeNull();
    expect(board.has('BTC/USDC')).toBe(false);
  });
});

describe('chart scale', () => {
  it('keeps one far quote from flattening the rest', () => {
    expect(reach([10, -12, 15, 20, -911])).toBe(25);
    expect(reach([])).toBe(10);
  });
  it('ends on a round value past the largest', () => {
    expect(ticksTo(60)).toEqual([0, 20, 40, 60]);
    expect(ticksTo(25)).toEqual([0, 10, 20, 30]);
  });
});

describe('prices as steps', () => {
  const at = (block: number, bid: number | null, ask: number | null): QuotePoint => ({ block, ts: block * 400, bid, ask, mid: 100 });
  it('holds a level until the next block, stops at a missed one, and holds the newest a moment', () => {
    const points = [at(1, 99, 101), at(2, 99, 102), at(4, 98, 102)];
    // 101 is 100 bps above a mid of 100, and up is negative.
    expect(tracePath(points, 'ask', 400, 400, 100)).toBe('M0 -100H400V-200H400M1200 -200H2700');
    expect(tracePath(points, 'bid', 400, 400, 100)).toBe('M0 100H400M1200 200H2700');
  });
  it('fills only where both sides are quoted', () => {
    expect(bandPath([at(1, 99, 101), at(2, null, 101)], 400, 400, 100)).toBe('M0 -100V-100H0V100H0Z');
  });
});

it('puts names clear of each other and of the lines', () => {
  const lines = [0, 6].map((y) => ({ width: 90, points: [[25, 100 + y] as const, [400, 100 + y] as const] }));
  const [a, b] = placeNames(lines);
  expect(Math.abs(a.y - b.y)).toBeGreaterThanOrEqual(20);
  expect(placeNames([{ width: 90, points: [[25, 50] as const, [775, 50] as const] }])[0].x).toBeLessThanOrEqual(710);
});

it('says how the exchange price is converted', () => {
  const bybit = { ...venue('bybit', 'reference'), name: 'Bybit (Supreme VIP)', takerBps: 4.5 };
  expect(referenceNote('MON/USDC', bybit)).toBe(
    'Bybit includes its 4.5 bps taker fee and is converted from USDT with the live USDC/USDT mid.',
  );
  expect(referenceNote('MON/USDT0', bybit)).toBe('Bybit includes its 4.5 bps taker fee.');
  expect(referenceNote('MON/ETH', bybit)).toMatch(/converted to ETH at its live price\.$/);
  expect(referenceNote('USDC/USDT0', undefined)).toMatch(/^No exchange is compared/);
});

it('labels a price axis finely enough to tell its prices apart, at any scale', () => {
  // 20, 5 and -10 bps from the mid, by hand
  expect(priceLabels(0.00903, [20, 5, -10])).toEqual(['0.009048', '0.009035', '0.009021']);
  expect(priceLabels(3626.49, [20, 5, -10])).toEqual(['3,633.7', '3,628.3', '3,622.9']);
  expect(priceLabels(5_430_000, [20, 5, -10])).toEqual(['5,440,860', '5,432,715', '5,424,570']);
  expect(new Set(priceLabels(0.0000057536, [1, 0, -1])).size).toBe(3);
});
