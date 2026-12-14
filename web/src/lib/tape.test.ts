import { describe, expect, it } from 'vitest';
import type { Fill } from '@shared';
import { capOlder, carryOlder, initialOlder, mergeTape, OLDER_MAX, olderReducer, pageSlice } from './tape';

const fill = (id: string, blockNumber: number, sec: number, usd = 1): Fill => ({
  id, venueId: 'v', market: 'MON/USDC', side: 'buy', category: 'DIRECT', usd, baseAmount: 1, execPx: 1,
  txHash: '0x1', to: 'x', pool: 'p', blockNumber, ts: sec * 1000, markoutsBps: [null, null, null, null, null],
});

describe('mergeTape', () => {
  it('orders same-second rows by block, then log index — not arrival order', () => {
    // store.tsx appends live fills after the reversed history: oldest block first
    const live = [fill('v-0xa-0', 597, 50), fill('v-0xb-2', 598, 50), fill('v-0xc-7', 598, 50), fill('v-0xd-1', 599, 51)];
    expect(mergeTape(live, []).map((f) => f.id)).toEqual(['v-0xd-1', 'v-0xc-7', 'v-0xb-2', 'v-0xa-0']);
  });

  it('appends older pages behind the live buffer and lets live rows win on id', () => {
    const older = [fill('v-0xb-0', 595, 49, 1), fill('v-0xa-0', 590, 47)];
    const live = [fill('v-0xb-0', 595, 49, 2), fill('v-0xc-0', 596, 49)];
    const out = mergeTape(live, older);
    expect(out.map((f) => f.id)).toEqual(['v-0xc-0', 'v-0xb-0', 'v-0xa-0']);
    expect(out[1].usd).toBe(2);
  });

  it('hot path: older strictly below live is concatenated untouched', () => {
    const older = [fill('o2', 5, 5), fill('o1', 4, 4)];
    const out = mergeTape([fill('l1', 9, 9), fill('l2', 8, 8)], older);
    expect(out.map((f) => f.id)).toEqual(['l1', 'l2', 'o2', 'o1']);
    expect(out[2]).toBe(older[0]);
  });
});

describe('pageSlice', () => {
  const rows = Array.from({ length: 37 }, (_, i) => i);
  it('splits at the page boundaries', () => {
    expect(pageSlice(rows, 0, 18)).toEqual({ rows: rows.slice(0, 18), page: 0, pages: 3 });
    expect(pageSlice(rows, 1, 18).rows).toEqual(rows.slice(18, 36));
    expect(pageSlice(rows, 2, 18).rows).toEqual([36]);
    expect(pageSlice(rows.slice(0, 36), 0, 18).pages).toBe(2);
  });
  it('clamps a page that no longer exists, and an empty list is one empty page', () => {
    expect(pageSlice(rows, 9, 18)).toEqual({ rows: [36], page: 2, pages: 3 });
    expect(pageSlice(rows, -1, 18).page).toBe(0);
    expect(pageSlice([], 3, 18)).toEqual({ rows: [], page: 0, pages: 1 });
  });
});

describe('carryOlder', () => {
  const r = (i: number) => fill(`r-${String(i).padStart(6, '0')}`, i, i);
  const rows = (...n: number[]) => n.map(r);
  const ids = (f: Fill[]) => f.map((x) => Number(x.id.slice(2)));
  const o = rows(5);
  // [name, prev, next, older, active, expected older numbers (null = identity), bump]
  const cases: [string, Fill[], Fill[], Fill[], boolean, number[] | null, boolean][] = [
    ['cap shift by 1 carries the evicted oldest row', rows(10, 11, 12), rows(11, 12, 13), o, true, [10, 5], false],
    ['cap shift by k>1 carries every evicted row, newest first', rows(10, 11, 12, 13), rows(12, 13, 14, 15), o, true, [11, 10, 5], false],
    ['crossing the cap in one step (arrival order not chain order)', rows(10, 12, 11), rows(12, 11, 13, 14), o, true, [10, 5], false],
    ['reload deleting a row inside the range resets (prev=[a,b,c,d] reload=[a,b,d])', rows(10, 11, 12, 13), rows(10, 11, 13), o, true, [], true],
    ['reload that drops a newer row and an older one resets', rows(10, 11, 12), rows(11, 13), o, true, [], true],
    ['first page in flight (older empty): eviction carried', rows(10, 11, 12), rows(11, 12, 13), [], true, [10], false],
    ['first page in flight: in-range deletion resets', rows(10, 11, 12), rows(10, 12), [], true, [], true],
    ['reload sharing no row resets (gap possible)', rows(10, 11), rows(20, 21), o, true, [], true],
    ['reload to empty resets', rows(10, 11), [], o, true, [], true],
    ['inactive: untouched', rows(10, 11), rows(11, 12), [], false, null, false],
    ['same array: untouched', rows(10, 11), rows(10, 11), o, true, null, false],
    ['nothing dropped: untouched', rows(10, 11), rows(10, 11, 12), o, true, null, false],
  ];
  for (const [name, prev, next, older, active, want, bump] of cases)
    it(name, () => {
      const got = carryOlder(prev, next, older, active);
      if (want === null) expect(got.older).toBe(older);
      else expect(ids(got.older)).toEqual(want);
      expect(got.bump).toBe(bump);
    });

  it('trims the oldest tail only at OLDER_MAX and bumps so an in-flight page is discarded', () => {
    const big = Array.from({ length: OLDER_MAX }, (_, i) => r(5000 - i)); // 5000 down to 5000-OLDER_MAX+1
    const got = carryOlder(rows(10_000, 10_001), rows(10_001, 10_002), big, true);
    expect(got.bump).toBe(true);
    expect(got.older.length).toBe(OLDER_MAX);
    expect(ids(got.older)[0]).toBe(10_000);
    expect(got.older[OLDER_MAX - 1].id).toBe(big[OLDER_MAX - 2].id); // only the oldest row left
    // below the cap nothing is trimmed and nothing is bumped
    expect(carryOlder(rows(10, 11), rows(11, 12), big.slice(0, 10), true).bump).toBe(false);
  });

  it('a page landing past OLDER_MAX keeps the newest rows; the next cursor is the new tail', () => {
    const big = Array.from({ length: OLDER_MAX - 1 }, (_, i) => r(50_000 - i));
    const out = capOlder([...big, r(10), r(9)]);
    expect(out.length).toBe(OLDER_MAX);
    expect(out[OLDER_MAX - 1].id).toBe(r(10).id);
  });

  it('a page in flight across a trim bump is discarded; a current-gen page lands', () => {
    const MAXO = 3;
    let st = olderReducer({ ...initialOlder, older: rows(5, 4, 3) }, { type: 'start' }, MAXO);
    const reqGen = st.gen; // page requested below the old tail (rows 2, 1)
    st = olderReducer(st, { type: 'carry', prev: rows(10, 11), live: rows(11, 12) }, MAXO);
    expect(st.gen).toBe(reqGen + 1);
    expect(st.status).toBe('idle');
    expect(ids(st.older)).toEqual([10, 5, 4]);
    const stale = olderReducer(st, { type: 'land', page: rows(2, 1), gen: reqGen }, MAXO);
    expect(stale).toBe(st); // stale: untouched, no hole
    expect(olderReducer(st, { type: 'fail', gen: reqGen }, MAXO)).toBe(st);
    const fresh = olderReducer(st, { type: 'land', page: rows(3, 2), gen: st.gen }, 5);
    expect(ids(fresh.older)).toEqual([10, 5, 4, 3, 2]); // fresh from new tail
  });

  it('a carry after a landed page keeps the page (single reducer, no stale overwrite)', () => {
    let st = olderReducer(initialOlder, { type: 'start' });
    st = olderReducer(st, { type: 'land', page: rows(5, 4), gen: 0 });
    st = olderReducer(st, { type: 'carry', prev: rows(10, 9, 8), live: rows(11, 10, 9) });
    expect(ids(st.older)).toEqual([8, 5, 4]);
  });

  it.each(['end', 'error'] as const)('carry stays active after an empty first page (%s) and keeps the status', (status) => {
    const st = olderReducer({ ...initialOlder, status }, { type: 'carry', prev: rows(10, 9, 8), live: rows(11, 10, 9) });
    expect(ids(st.older)).toEqual([8]);
    expect(st.status).toBe(status);
  });

  it('empty page ends history; failure sets error', () => {
    expect(olderReducer(initialOlder, { type: 'land', page: [], gen: 0 }).status).toBe('end');
    expect(olderReducer(initialOlder, { type: 'fail', gen: 0 }).status).toBe('error');
  });

  it('selective filter: carry is filter-blind, carried rows show once the filter admits them', () => {
    const live = [fill('r-3', 3, 3, 500_000), fill('r-4', 4, 4, 1), fill('r-5', 5, 5, 1)];
    const next = [live[1], live[2], fill('r-6', 6, 6, 1)];
    const got = carryOlder(live, next, [], true);
    expect(ids(got.older).map(String)).toEqual(['3']);
    const big = (f: Fill) => f.usd >= 100_000;
    expect(mergeTape(next, got.older).filter(big).map((f) => f.id)).toEqual(['r-3']);
    expect(mergeTape(next, got.older).filter((f) => !big(f)).length).toBe(3);
  });
});

describe('live + older has no hole (simulation)', () => {
  // chain of rows 0..N; live = sliding window; pages fetched below the merged oldest
  // may land after more slides (in flight); no scenario may leave a gap.
  it('stays contiguous under random slides, in-flight pages and a small tapeLimit', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const row = (i: number) => fill(`r-${String(i).padStart(5, '0')}`, i, i);
    for (let run = 0; run < 50; run++) {
      const CAP = 6, MAXO = 9; // small bound so trims happen
      let head = 40, live = Array.from({ length: CAP }, (_, i) => row(head - CAP + 1 + i));
      let pending: { page: Fill[]; gen: number } | null = null, st = initialOlder;
      for (let step = 0; step < 60; step++) {
        const k = rnd(3);
        if (k === 0) { // live fill: cap eviction
          const prev = live; head++; live = [...live.slice(1), row(head)];
          st = olderReducer(st, { type: 'carry', prev, live }, MAXO); // bump discards a stale in-flight page
        } else if (k === 1 && !pending) { // click: request below current oldest
          st = olderReducer(st, { type: 'start' }, MAXO);
          const all = mergeTape(live, st.older), oldest = all[all.length - 1];
          const n = Number(oldest.id.slice(2));
          pending = { gen: st.gen, page: Array.from({ length: Math.min(4, n) }, (_, i) => row(n - 1 - i)) };
        } else if (k === 2 && pending) { st = olderReducer(st, { type: 'land', ...pending }, MAXO); pending = null; }
        const nums = mergeTape(live, st.older).map((f) => Number(f.id.slice(2)));
        expect(nums.length).toBe(nums[0] - nums[nums.length - 1] + 1);
      }
    }
  });
});
