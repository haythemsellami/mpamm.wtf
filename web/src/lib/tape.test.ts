import { describe, expect, it } from 'vitest';
import type { Fill } from '@shared';
import { carryOlder, mergeTape, pageSlice } from './tape';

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
    const older = [fill('v-0xa-0', 590, 47), fill('v-0xb-0', 595, 49, 1)];
    const live = [fill('v-0xb-0', 595, 49, 2), fill('v-0xc-0', 596, 49)];
    const out = mergeTape(live, older);
    expect(out.map((f) => f.id)).toEqual(['v-0xc-0', 'v-0xb-0', 'v-0xa-0']);
    expect(out[1].usd).toBe(2);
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
  const a = fill('v-0xa-0', 590, 47), b = fill('v-0xb-0', 591, 47), c = fill('v-0xc-0', 592, 48), d = fill('v-0xd-0', 593, 48);
  const o = [fill('v-0x9-0', 580, 40)];
  it('moves rows the live cap dropped into older (no gap)', () => {
    expect(carryOlder([a, b, c], [b, c, d], o).map((f) => f.id)).toEqual(['v-0x9-0', 'v-0xa-0']);
  });
  it('resets older when a reload shares no row with the old buffer', () => {
    expect(carryOlder([a, b], [c, d], o)).toEqual([]);
  });
  it('is a no-op without older pages, an unchanged buffer, or nothing dropped', () => {
    const live = [a, b];
    expect(carryOlder(live, [c], [])).toEqual([]);
    expect(carryOlder(live, live, o)).toBe(o);
    expect(carryOlder(live, [a, b, c], o)).toBe(o);
  });
});
