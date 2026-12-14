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
