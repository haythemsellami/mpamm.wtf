import { compareFillsDesc, type Fill, type VenueMeta } from '@shared';
import type { FillFilter } from './api';

/** SWAP_TAPE source: the live buffer plus the older keyset pages fetched by
 *  "load older", in chain order newest-first. Hot path (every fill): `older`
 *  is sorted and strictly below `live` (carryOlder/landPage keep it so), so it
 *  is a sorted live + older concat; only the live/older boundary is deduped
 *  (live wins: its markouts are newer). */
export function mergeTape(live: Fill[], older: Fill[]): Fill[] {
  const sorted = [...live].sort(compareFillsDesc);
  const last = sorted[sorted.length - 1];
  let i = 0;
  if (last) while (i < older.length && compareFillsDesc(older[i], last) <= 0) i++;
  return i ? sorted.concat(older.slice(i)) : sorted.concat(older);
}

/** One page of `rows` (0-based `page`, clamped into range — a page that
 *  shrank away under a live update shows the last one, never an empty table). */
export function pageSlice<T>(rows: T[], page: number, size: number): { rows: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(Math.max(0, Math.floor(page)), pages - 1);
  return { rows: rows.slice(p * size, (p + 1) * size), page: p, pages };
}

/** Rows the live buffer holds; upsertFill evicts the oldest-inserted row past it. */
export const FILL_BUFFER_CAP = 8000;

/** Rows per /api/fills page: a cold start, a filter's first page and every
 *  "load older". */
export const TAPE_FETCH = 250;

/** Rows a resync reloads at most: about two hours of fills. */
export const RESYNC_MAX = 5000;

/** The `/api/fills?days=` a resync reloads: back to the TAPE_FETCH-th newest
 *  fill `held` (its oldest when it holds fewer), so the reload shares a
 *  page of rows with the buffer it replaces. carryOlder then keeps the
 *  tape's loaded pages, and a tape showing a page keeps it. In whole
 *  minutes and one more for clock skew, so a reconnect wave asks alike; a
 *  day at most, as a cold start. `undefined` when nothing is held. */
export function resyncDays(held: Fill[], now: number): number | undefined {
  const anchor = [...held].sort(compareFillsDesc)[Math.min(held.length, TAPE_FETCH) - 1];
  if (!anchor) return undefined;
  const minutes = Math.ceil(Math.max(0, now - anchor.ts) / 60_000) + 1;
  return Math.min(1, minutes / 1440);
}

/** Rows `older` may hold; past it the OLDEST tail is dropped. */
export const OLDER_MAX = 20_000;

/** `older` (newest first) capped at OLDER_MAX by dropping its oldest tail. */
export const capOlder = (rows: Fill[], max = OLDER_MAX): Fill[] => (rows.length > max ? rows.slice(0, max) : rows);

/** Two newest-first lists as one, newest first; a row in both is `a`'s. */
function mergeDesc(a: Fill[], b: Fill[]): Fill[] {
  if (!a.length) return b;
  if (!b.length) return a;
  const ids = new Set(a.map((f) => f.id));
  const out: Fill[] = [];
  let i = 0,
    j = 0;
  while (i < a.length || j < b.length) {
    if (j < b.length && ids.has(b[j].id)) j++;
    else if (j === b.length || (i < a.length && compareFillsDesc(a[i], b[j]) <= 0)) out.push(a[i++]);
    else out.push(b[j++]);
  }
  return out;
}

/** The SWAP_TAPE size pills and the floor each sends as `minUsd`. */
export const TAPE_MIN_USD: Record<string, number> = { '≥10K': 10_000, '≥100K': 100_000, '≥500K': 500_000 };

/** The SWAP_TAPE pills as an /api/fills filter, `undefined` when they keep
 *  every fill. The protocol pill is a venue's upper-cased name; one the
 *  registry no longer has filters nothing, as no pill shows it selected. */
export function tapeFilter(proto: string, side: string, size: string, venues: VenueMeta[]): FillFilter | undefined {
  const filter: FillFilter = {};
  const venue = proto === 'ALL' ? undefined : venues.find((v) => v.name.toUpperCase() === proto)?.id;
  if (venue) filter.venue = venue;
  if (side === 'BUYS') filter.side = 'buy';
  if (side === 'SELLS') filter.side = 'sell';
  if (TAPE_MIN_USD[size]) filter.minUsd = TAPE_MIN_USD[size];
  return Object.keys(filter).length ? filter : undefined;
}

/** Whether `filter` keeps `f`: the test /api/fills applies. */
export const fillMatches =
  (filter: FillFilter) =>
  (f: Fill): boolean =>
    (filter.venue === undefined || f.venueId === filter.venue) &&
    (filter.side === undefined || f.side === filter.side) &&
    (filter.minUsd === undefined || f.usd >= filter.minUsd);

/** A filtered SWAP_TAPE, newest first: the live rows `keep` admits merged
 *  with the filter's server pages, a row in both being live's (its markouts
 *  are newer). `frozen`: live is the paused snapshot, so a server row newer
 *  than all of it waits for the resume, as a live one does. */
export function filteredTape(live: Fill[], pages: Fill[], keep: (f: Fill) => boolean, frozen = false): Fill[] {
  const rows = mergeDesc(live.filter(keep).sort(compareFillsDesc), pages);
  const top = frozen ? live.reduce<Fill | undefined>((m, f) => (!m || compareFillsDesc(f, m) < 0 ? f : m), undefined) : undefined;
  if (!top) return rows;
  const i = rows.findIndex((f) => compareFillsDesc(f, top) >= 0);
  return i === -1 ? [] : i ? rows.slice(i) : rows;
}

/** INVARIANT: live ∪ older is a contiguous prefix of the server order (newest
 *  first); rows leave it only by reset or by the bounded oldest-tail trim.
 *
 *  `older` after the live buffer went from `prev` to `next`. `active` = older
 *  rows exist or a page was requested (status is not idle). A row dropped from `prev` is carried
 *  (prepended: it is newer than everything in older) iff it sorts older than
 *  `next`'s oldest row; a dropped row inside next's range is a server-side
 *  change (deletion, reorder), as is a reload sharing no row with prev (a gap
 *  may separate them) -> reset to []. `bump` = reset or tail trim: the caller
 *  bumps its generation so an in-flight page, requested below the old tail, is
 *  discarded; the next LOAD OLDER resumes from the new tail via the keyset cursor.
 *
 *  "Reload shares no row with prev -> reset" is an invariant guard beyond the
 *  carry rule: with no common row a gap may separate the two buffers, so
 *  contiguity cannot be proven.
 *
 *  `keep`: `older` holds a filter's matches, so only the dropped rows it
 *  keeps are carried, while a reset is still judged on the whole buffer. A
 *  filtered `older` can also overlap the live range (its first page starts
 *  at the newest match), so the carry is a merge, not a prepend. */
export function carryOlder(
  prev: Fill[],
  next: Fill[],
  older: Fill[],
  active = older.length > 0,
  max = OLDER_MAX,
  keep?: (f: Fill) => boolean,
): { older: Fill[]; bump: boolean } {
  if (!active || prev === next) return { older, bump: false };
  const ids = new Set(next.map((f) => f.id));
  const dropped = prev.filter((f) => !ids.has(f.id));
  if (!dropped.length) return { older, bump: false };
  const oldest = next.reduce<Fill | null>((m, f) => (!m || compareFillsDesc(f, m) > 0 ? f : m), null);
  if (dropped.length === prev.length || !oldest || dropped.some((f) => compareFillsDesc(f, oldest) <= 0)) return { older: [], bump: true };
  const carried = (keep ? dropped.filter(keep) : dropped).sort(compareFillsDesc);
  if (!carried.length) return { older, bump: false };
  const merged = mergeDesc(carried, older);
  const capped = capOlder(merged, max);
  return { older: capped, bump: capped !== merged };
}

export type OlderStatus = 'idle' | 'loading' | 'end' | 'error';
/** `key`: the filter a filtered tape's pages belong to. */
export interface OlderState {
  older: Fill[];
  gen: number;
  status: OlderStatus;
  key?: string;
}
export type OlderAction =
  | { type: 'carry'; prev: Fill[]; live: Fill[]; keep?: (f: Fill) => boolean }
  | { type: 'reset'; key: string }
  | { type: 'start' }
  | { type: 'land'; page: Fill[]; gen: number; limit?: number }
  | { type: 'fail'; gen: number };

export const initialOlder: OlderState = { older: [], gen: 0, status: 'idle' };

/** One reducer for carry + page landing, so a landed page is never overwritten
 *  by a carry computed from a stale `older`. A page or failure requested under
 *  an older generation (reset / tail trim / new filter since) is discarded.
 *  A page ends the history when it is empty, or shorter than the `limit` it
 *  asked for when it names one. */
export function olderReducer(s: OlderState, a: OlderAction, max = OLDER_MAX): OlderState {
  switch (a.type) {
    case 'carry': {
      const c = carryOlder(a.prev, a.live, s.older, s.older.length > 0 || s.status !== 'idle', max, a.keep);
      if (c.older === s.older) return s;
      return c.bump ? { ...s, older: c.older, gen: s.gen + 1, status: 'idle' } : { ...s, older: c.older };
    }
    case 'reset':
      return { older: [], gen: s.gen + 1, status: 'idle', key: a.key };
    case 'start':
      return { ...s, status: 'loading' };
    case 'land':
      return a.gen === s.gen
        ? { ...s, older: capOlder(mergeDesc(s.older, a.page), max), status: a.page.length < (a.limit ?? 1) ? 'end' : 'idle' }
        : s;
    case 'fail':
      return a.gen === s.gen ? { ...s, status: 'error' } : s;
  }
}
