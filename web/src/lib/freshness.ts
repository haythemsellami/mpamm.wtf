import { useEffect, useState } from 'react';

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

/** No new quote frame for this long: Execution's feed is stalled. */
export const STALL_MS = 1_000;

/** Whole seconds (at least 1) `head`'s block has not moved for, 0 while it moves
 *  or there is none. Measured from when THIS browser last saw a new one, so it
 *  never compares the server's clock with the viewer's. A block is ~0.4 s, so a
 *  quote feed is stalled after 1 s (docs/architecture.md → Render rules). */
export function useStalledFor(head: { block: number; revision?: number } | null, stallMs = STALL_MS): number {
  const block = head?.block,
    revision = head?.revision;
  const [seenAt, setSeenAt] = useState<number>();
  useEffect(() => {
    if (block) setSeenAt(Date.now());
  }, [stallMs, block, revision]);
  const stale = useSnapshotStale(block ? seenAt : undefined, stallMs);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!stale) return;
    const t = setInterval(() => tick((n) => n + 1), 1_000);
    return () => clearInterval(t);
  }, [stale]);
  return stale && seenAt ? Math.max(1, Math.floor((Date.now() - seenAt) / 1000)) : 0;
}
