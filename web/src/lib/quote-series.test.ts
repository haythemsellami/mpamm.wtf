import { describe, expect, it } from 'vitest';
import type { QuoteSnapshot } from '@shared';
import { STALE_AFTER_MS } from './freshness';
import {
  appendQuoteSnapshot,
  bestBidAsk,
  bpsAt,
  continuousQuoteRuns,
  heldAt,
  holdEnd,
  offScaleLimitBps,
  type QuotePoint,
  type QuoteSeries,
} from './quote-series';

function snapshot(block: number, ts: number, venues: string[]): QuoteSnapshot {
  return {
    block,
    monUsd: 1,
    ts,
    rows: venues.map((venueId, i) => ({
      venueId,
      market: 'MON/USDC',
      sizeUsd: 100,
      bidBps: ((1 + i - 1.5) / 1.5) * 1e4,
      askBps: ((2 + i - 1.5) / 1.5) * 1e4,
      bidPx: 1 + i,
      askPx: 2 + i,
      spreadBps: 2,
      filledFull: true,
      feeBps: 0,
      ts,
    })),
  };
}

describe('quote chart series', () => {
  it('retains the full minute when frames arrive faster than the former 400-point cap', () => {
    const series: Record<string, QuoteSeries> = {};
    for (let block = 0; block <= 1200; block++) {
      appendQuoteSnapshot(series, ['a'], snapshot(block, block * 100, ['a']), 'MON/USDC', 100);
    }
    expect(series.a.points).toHaveLength(602); // plus the anchor just before the window
    expect(series.a.points[0].ts).toBe(59_900);
    expect(series.a.points.at(-1)?.ts).toBe(120_000);
  });

  it('advances every venue on the same frame and records missing rows as gaps', () => {
    const series: Record<string, QuoteSeries> = {};
    appendQuoteSnapshot(series, ['a', 'b'], snapshot(10, 1_000, ['a']), 'MON/USDC', 100);

    expect(series.a.points).toEqual([{ block: 10, ts: 1_000, bid: 1, ask: 2, mid: expect.closeTo(1.5, 12) }]);
    expect(series.b.points).toEqual([{ block: 10, ts: 1_000, bid: null, ask: null, mid: null }]);
  });

  it('uses emission telemetry, replaces duplicate blocks, and prunes by wall time', () => {
    const series: Record<string, QuoteSeries> = {};
    const first = snapshot(10, 1_000, ['a']);
    first.frame = {
      headSource: 'ws',
      headObservedAt: 900,
      quoteStartedAt: 950,
      quoteCompletedAt: 1_100,
      emittedAt: 1_100,
      durationMs: 150,
      adapterMs: {},
      missingVenues: [],
      coalescedBlocks: 0,
    };
    appendQuoteSnapshot(series, ['a'], first, 'MON/USDC', 100, 1_000);
    appendQuoteSnapshot(series, ['a'], snapshot(10, 1_200, []), 'MON/USDC', 100, 1_000);
    appendQuoteSnapshot(series, ['a'], snapshot(11, 2_201, ['a']), 'MON/USDC', 100, 1_000);

    expect(series.a.points).toEqual([
      // block 10 (replaced, empty) is kept: the last sample before the cutoff stays as the anchor, empty or not
      { block: 10, ts: 1_200, bid: null, ask: null, mid: null },
      { block: 11, ts: 2_201, bid: 1, ask: 2, mid: expect.closeTo(1.5, 12) },
    ]);
  });

  it('splits paths at skipped blocks and missing sides', () => {
    const points = [
      { block: 10, ts: 1_000, bid: 1, ask: 2, mid: 1.5 },
      { block: 11, ts: 1_300, bid: 1.1, ask: 2.1, mid: 1.6 },
      { block: 13, ts: 1_900, bid: 1.2, ask: 2.2, mid: 1.7 },
      { block: 14, ts: 2_200, bid: null, ask: 2.3, mid: 1.8 },
      { block: 15, ts: 2_500, bid: 1.4, ask: 2.4, mid: 1.9 },
    ];

    expect(continuousQuoteRuns(points, 'both', 0).map((run) => run.map((p) => p.block))).toEqual([[10, 11], [13], [15]]);
    expect(continuousQuoteRuns(points, 'ask', 0).map((run) => run.map((p) => p.block))).toEqual([
      [10, 11],
      [13, 14, 15],
    ]);
  });
});

describe('window edge', () => {
  const at = (block: number, ts: number, bid: number | null = 1, ask: number | null = 2): QuotePoint => ({ block, ts, bid, ask, mid: 1.5 });
  const blocks = (runs: QuotePoint[][]) => runs.map((run) => run.map((p) => p.block));

  it('anchors a run at the last sample before the window, so the level holds from the edge', () => {
    const points = [at(10, 1_000), at(11, 1_400)];
    expect(blocks(continuousQuoteRuns(points, 'both', 1_200))).toEqual([[10, 11]]);
    expect(blocks(continuousQuoteRuns(points, 'ask', 1_200))).toEqual([[10, 11]]);
  });

  it('keeps only the latest pre-window anchor', () => {
    const points = [at(8, 800), at(9, 900), at(10, 1_000), at(11, 1_400)];
    expect(blocks(continuousQuoteRuns(points, 'both', 1_200))).toEqual([[10, 11]]);
  });

  it('drops a run that ended before the window opened', () => {
    const points = [at(10, 1_000), at(11, 1_100, null)];
    expect(continuousQuoteRuns(points, 'both', 1_200)).toEqual([]);
  });

  it('drops the newest run too when all of it lies before the window', () => {
    expect(continuousQuoteRuns([at(10, 1_000)], 'both', 1_200)).toEqual([]);
    expect(continuousQuoteRuns([at(9, 900), at(10, 1_000)], 'ask', 1_200)).toEqual([]);
  });

  it('holds the newest level to the edge, but no longer than the stale threshold', () => {
    expect(holdEnd(10_000, 10_400)).toBe(10_400); // live: reaches the edge
    expect(holdEnd(10_000, 11_500)).toBe(11_500); // exactly at the threshold
    expect(holdEnd(10_000, 55_000)).toBe(11_500); // stalled 45 s: stops 1.5 s after the sample
    expect(holdEnd(10_000, 9_900)).toBe(10_000); // edge behind the sample: no backwards hold
  });
});

describe('off-scale limit', () => {
  // one frame per line: a quote at ±bps around a mid of 1
  const line = (bidBps: number | null, askBps: number | null, reference = false, ts = 1_000) => ({
    reference,
    points: [
      {
        block: 1,
        ts,
        mid: 1,
        bid: bidBps === null ? null : 1 + bidBps / 1e4,
        ask: askBps === null ? null : 1 + askBps / 1e4,
      },
    ] satisfies QuotePoint[],
  });

  it('pins a backstop side 20× beyond the field (the Capricorn −1529bps case)', () => {
    const limit = offScaleLimitBps([line(-5, 6), line(-8, 4), line(-10, 12), line(-1529.2, null), line(-10, 10, true)], 0);
    // sides 4,5,6,8,10,10,10,12,1529 → median 10bps
    expect(limit).toBeCloseTo(200, 6);
    expect(1529.2).toBeGreaterThan(limit!);
  });

  it('keeps a genuine 15× skew on scale', () => {
    const limit = offScaleLimitBps([line(-150, 10), line(-8, 8), line(-10, 9), line(-10, 10, true)], 0)!;
    expect(150).toBeLessThan(limit);
  });

  it('never pins anything within the floor of a hair-tight market', () => {
    expect(offScaleLimitBps([line(-0.5, 0.5), line(-0.4, 0.6), line(-12, 12)], 0)).toBe(50);
  });

  it('applies no limit to a lone venue against the CEX line', () => {
    expect(offScaleLimitBps([line(-56, 8), line(-2, 2, true)], 0)).toBeNull();
  });

  it('only measures the visible window, and skips frames without a mid', () => {
    const stale = line(-5000, 5000, false, 10);
    const noMid = { points: [{ block: 1, ts: 1_000, bid: 0.5, ask: 1.5, mid: null }] };
    expect(offScaleLimitBps([stale, noMid, line(-5, 5)], 100)).toBeNull();
    expect(offScaleLimitBps([stale, line(-5, 5), line(-6, 6)], 100)).toBeCloseTo(110, 6);
  });
});

describe('bpsAt', () => {
  const pts: QuotePoint[] = [
    { block: 1, ts: 100, bid: 99, ask: 101, mid: 100 },
    { block: 2, ts: 200, bid: 100, ask: 102, mid: 101 },
  ];
  it('reads the newest sample at or before the time', () => {
    const at = bpsAt(pts, 150)!;
    expect([at.bid, at.ask, at.spread]).toEqual([expect.closeTo(-100, 6), expect.closeTo(100, 6), expect.closeTo(200, 6)]);
    expect(bpsAt(pts, 1e9)).toBeNull(); // stalled: no level held
    expect(bpsAt(pts, 50)).toBeNull();
  });
  it('is empty where the chart draws no level: stale tail, skipped block', () => {
    expect(bpsAt(pts, 200 + STALE_AFTER_MS)?.ask).toBeCloseTo((102 / 101 - 1) * 1e4);
    expect(bpsAt(pts, 201 + STALE_AFTER_MS)).toBeNull();
    const gap: QuotePoint[] = [pts[0], { ...pts[1], block: 5 }];
    expect(bpsAt(gap, 150)).toBeNull();
    expect(bpsAt(gap, 100)?.bid).toBeCloseTo(-100, 6);
  });
});

describe('heldAt', () => {
  const pts: QuotePoint[] = [
    { block: 1, ts: 100, bid: 99, ask: 101, mid: 100 },
    { block: 2, ts: 200, bid: 100, ask: 102, mid: 101 },
  ];
  it('never holds the newest level past NOW, where the chart draws nothing', () => {
    expect(heldAt(pts, 700, 900)).toBe(pts[1]);
    expect(heldAt(pts, 900, 900)).toBe(pts[1]);
    expect(heldAt(pts, 901, 900)).toBeUndefined(); // blank space past NOW, though the quote is not stale yet
    expect(heldAt(pts, 901)).toBe(pts[1]); // without NOW: the stale threshold alone, as bpsAt reads it
  });
  it('drops a stalled newest level and a level across a skipped block', () => {
    expect(heldAt(pts, 201 + STALE_AFTER_MS, 5_000)).toBeUndefined();
    expect(heldAt([pts[0], { ...pts[1], block: 5 }], 150, 5_000)).toBeUndefined();
    expect(heldAt(pts, 50, 5_000)).toBeUndefined();
  });
});

describe('continuousQuoteRuns mid', () => {
  it('draws the reference mid as its own line, broken where no row had one', () => {
    const pt = (block: number, mid: number | null): QuotePoint => ({ block, ts: block * 1000, bid: null, ask: null, mid });
    const runs = continuousQuoteRuns([pt(1, 100), pt(2, 101), pt(3, null), pt(4, 102)], 'mid', 0);
    expect(runs.map((r) => r.map((p) => p.mid))).toEqual([[100, 101], [102]]);
  });
});

describe('bestBidAsk', () => {
  const pt = (block: number, bid: number | null, ask: number | null): QuotePoint => ({ block, ts: block * 100, bid, ask, mid: 1.5 });
  it('takes the highest bid and lowest ask per block, skipping rejected sides', () => {
    const out = bestBidAsk(
      [
        { id: 'a', points: [pt(1, 1.0, 2.0), pt(2, 1.1, 2.1)] },
        { id: 'b', points: [pt(1, 1.2, 2.5), pt(2, null, 1.9)] },
        { id: 'c', points: [pt(1, 9, 0.1)] },
      ],
      (px) => px === 9 || px === 0.1,
    );
    expect(out.map((p) => [p.block, p.bid, p.ask, p.bidV, p.askV])).toEqual([
      [1, 1.2, 2.0, 'b', 'a'],
      [2, 1.1, 1.9, 'a', 'b'],
    ]);
  });
});
