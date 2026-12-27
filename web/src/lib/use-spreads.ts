import { useEffect, useState } from 'react';
import type { MarketSpreads } from '@shared';
import { connectDashboardStream } from './api';

/** Every quoted market's tightest propAMM as the stream sends it, null while it doesn't: not asked for,
 * reconnecting, or served by a release from before the topic, which skips it. */
export function useSpreads(on: boolean): MarketSpreads | null {
  const [spreads, setSpreads] = useState<MarketSpreads | null>(null);
  useEffect(() => {
    if (!on) return;
    const dispose = connectDashboardStream(
      [{ channel: 'spreads' }],
      (m) => {
        if (m.ch === 'spreads') setSpreads(m.data);
      },
      (state) => {
        if (state === 'reconnecting') setSpreads(null);
      },
    );
    return () => {
      dispose();
      setSpreads(null);
    };
  }, [on]);
  return spreads;
}
