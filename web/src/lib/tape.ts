import { compareFillsDesc, type Fill } from '@shared';

/** SWAP_TAPE source: the live buffer plus the older keyset pages fetched by
 *  "load older", deduped on id (live wins: its markouts are newer), in chain
 *  order newest-first. */
export function mergeTape(live: Fill[], older: Fill[]): Fill[] {
  const byId = new Map<string, Fill>();
  for (const f of older) byId.set(f.id, f);
  for (const f of live) byId.set(f.id, f);
  return [...byId.values()].sort(compareFillsDesc);
}

/** One page of `rows` (0-based `page`, clamped into range — a page that
 *  shrank away under a live update shows the last one, never an empty table). */
export function pageSlice<T>(rows: T[], page: number, size: number): { rows: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(Math.max(0, Math.floor(page)), pages - 1);
  return { rows: rows.slice(p * size, (p + 1) * size), page: p, pages };
}

/** `older` after the live buffer went from `prev` to `next`, keeping live +
 *  older contiguous: rows the buffer dropped (its 8000 cap, or a reconnect
 *  reload that still overlaps) move into `older`; a reload with no overlap may
 *  leave a hole behind it, so the older pages reset ([]). */
export function carryOlder(prev: Fill[], next: Fill[], older: Fill[]): Fill[] {
  if (!older.length || prev === next) return older;
  const ids = new Set(next.map((f) => f.id));
  const dropped = prev.filter((f) => !ids.has(f.id));
  if (!dropped.length) return older;
  return dropped.length === prev.length ? [] : [...older, ...dropped];
}
