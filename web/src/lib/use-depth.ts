import { useEffect, useState } from 'react';
import type { DepthSnapshot } from '@shared';
import { connectLiveDepth } from './api';

/** A market's live depth curves, null until its first. Never an older pass than the one shown. */
export function useDepth(market: string): DepthSnapshot | null {
  const [depth, setDepth] = useState<DepthSnapshot | null>(null);
  useEffect(
    () =>
      connectLiveDepth(market, (next) =>
        setDepth((prev) => {
          if (
            prev?.market === market &&
            (next.revision ?? 0) <= (prev.revision ?? 0) &&
            (next.asOfBlock < prev.asOfBlock || (next.asOfBlock === prev.asOfBlock && next.ts <= prev.ts))
          )
            return prev;
          return next;
        }),
      ),
    [market],
  );
  return depth?.market === market ? depth : null;
}
