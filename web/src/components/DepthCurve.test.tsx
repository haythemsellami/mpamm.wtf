// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { depthSizes, type DepthCurve } from '@shared';
import { DepthCurveChart } from './DepthCurve';

const curve = (venueId: string, bidBps?: number, askBps?: number): DepthCurve => ({
  venueId,
  points: depthSizes().map((notional) => ({ notional, bidBps, askBps })),
  maxNotional: 1_000_000,
});

/** The line above the plot, for these curves with every venue switched on but `off`. */
function header(curves: DepthCurve[], missingVenues: string[] = [], off: string[] = [], partialVenues: string[] = []): string {
  const ids = [...new Set([...curves.map((c) => c.venueId), ...missingVenues, ...partialVenues])].filter((id) => !off.includes(id));
  const html = renderToStaticMarkup(
    <DepthCurveChart
      snapshot={{
        market: 'MON/USDC',
        asOfBlock: 7,
        blockHash: '0x01',
        refMid: 1,
        ts: Date.now(),
        venues: curves,
        missingVenues,
        partialVenues,
      }}
      venues={ids.map((id) => ({ id, label: id.toUpperCase(), color: '#000000' }))}
      refName="Bybit"
    />,
  );
  return /data-depth-block[^>]*>([^<]*)</.exec(html)![1];
}

describe('the depth header', () => {
  it('names a venue that quotes only beyond the frame, apart from one that does not quote', () => {
    expect(header([curve('in', -5, 5), curve('wide', -40, 26)], ['dark'])).toBe('BLOCK 7 · OUTSIDE ±18 BPS WIDE · UNAVAILABLE DARK');
  });

  it('names a one-sided venue beyond the frame, but not one with a side in it', () => {
    expect(header([curve('askonly', undefined, 26), curve('skewed', -40, 6)])).toBe('BLOCK 7 · OUTSIDE ±18 BPS ASKONLY');
  });

  it('calls a venue that fills no size in full partial, not unavailable', () => {
    expect(header([curve('in', -5, 5)], ['thin', 'dark'], [], ['thin'])).toBe('BLOCK 7 · PARTIAL THIN · UNAVAILABLE DARK');
    expect(header([curve('in', -5, 5)], ['thin', 'dark'], ['thin'], ['thin'])).toBe('BLOCK 7 · UNAVAILABLE DARK');
    // An exchange is never in missingVenues.
    expect(header([], [], [], ['cex'])).toBe('BLOCK 7 · PARTIAL CEX');
  });

  it('says nothing of a venue switched off', () => {
    expect(header([curve('in', -5, 5), curve('wide', -40, 26)], [], ['wide'])).toBe('BLOCK 7');
  });
});
