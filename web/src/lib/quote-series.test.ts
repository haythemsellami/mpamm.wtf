import { describe, expect, it } from 'vitest';
import type { QuoteSnapshot } from '@shared';
import { appendQuoteSnapshot, continuousQuoteRuns, type QuotePoint, type QuoteSeries } from './quote-series';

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
});

describe('continuousQuoteRuns mid', () => {
  it('draws the reference mid as its own line, broken where no row had one', () => {
    const pt = (block: number, mid: number | null): QuotePoint => ({ block, ts: block * 1000, bid: null, ask: null, mid });
    const runs = continuousQuoteRuns([pt(1, 100), pt(2, 101), pt(3, null), pt(4, 102)], 'mid', 0);
    expect(runs.map((r) => r.map((p) => p.mid))).toEqual([[100, 101], [102]]);
  });
});
