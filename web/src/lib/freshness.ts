import { useEffect, useState } from 'react';
import type { QuoteSnapshot } from '@shared';
import type { Tab } from './tab-route';

/** Age after which a quote frame is no longer live (the STALE badge). */
export const STALE_AFTER_MS = 1_500;

/** A stopped stream must age without needing another data frame to render. */
export function useSnapshotStale(ts: number | undefined, timeoutMs = STALE_AFTER_MS): boolean {
  const [expiredTs, setExpiredTs] = useState<number>();
  useEffect(() => {
    if (!ts) return;
    const timer = setTimeout(() => setExpiredTs(ts), Math.max(0, ts + timeoutMs - Date.now()));
    return () => clearTimeout(timer);
  }, [ts, timeoutMs]);
  return !!ts && (expiredTs === ts || Date.now() - ts >= timeoutMs);
}

/** No new quote frame for this long: the feed is stalled. */
const STALL_MS = 1_000;

/** Whole seconds (at least 1) Execution's feed has been stalled for, 0 while it
 *  runs. Measured from when THIS browser last saw a new quote frame, so it never
 *  compares the server's clock with the viewer's. No new block for 1 s (a block
 *  is ~0.4 s) is a stalled feed (docs/architecture.md → Render rules). */
export function useStalledFor(tab: Tab, quotes: QuoteSnapshot | null): number {
  const [seenAt, setSeenAt] = useState<number>();
  useEffect(() => {
    if (tab === 'exec' && quotes) setSeenAt(Date.now());
  }, [tab, quotes?.block, quotes?.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  const stale = useSnapshotStale(tab === 'exec' ? seenAt : undefined, STALL_MS);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!stale) return;
    const t = setInterval(() => tick((n) => n + 1), 1_000);
    return () => clearInterval(t);
  }, [stale]);
  return stale && seenAt ? Math.max(1, Math.floor((Date.now() - seenAt) / 1000)) : 0;
}
