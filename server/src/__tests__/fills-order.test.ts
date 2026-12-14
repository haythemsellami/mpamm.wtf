// /api/fills order + keyset paging. `ts` is the block timestamp in whole
// seconds and Monad lands several blocks per second, so `ORDER BY ts` alone
// returned same-second blocks in arbitrary order (the tape showed 597 above 598).
import { afterEach, describe, expect, it } from 'vitest';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareFillsDesc, fillCursor, fillLogIndex, parseFillCursor, type Fill } from '@shared';
import { VolumeStore } from '../db.js';

const paths: string[] = [];
afterEach(() => {
  for (const path of paths.splice(0)) for (const suffix of ['', '-wal', '-shm']) {
    try { unlinkSync(`${path}${suffix}`); } catch { /* already removed */ }
  }
});
const store = (fills: Fill[]): VolumeStore => {
  const path = join(tmpdir(), `fills-order-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  paths.push(path);
  const s = new VolumeStore(path);
  s.upsertFills(fills);
  return s;
};
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const fill = (venue: string, txN: number, logIndex: number, blockNumber: number, sec: number): Fill => ({
  id: `${venue}-${tx(txN)}-${logIndex}`, venueId: venue, market: 'MON/USDC', side: 'buy', category: 'DIRECT',
  usd: 1, baseAmount: 1, execPx: 1, txHash: tx(txN), to: 'x', pool: 'p', blockNumber, ts: sec * 1000,
  markoutsBps: [null, null, null, null, null],
});

// one second, three blocks; block 598 holds two txs and a two-log tx. Tx hashes
// are deliberately anti-correlated with chain order so an id sort would fail.
const SAME_SECOND = [
  fill('poe', 9, 0, 597, 50),
  fill('btr', 1, 12, 598, 50),
  fill('btr', 2, 3, 598, 50),
  fill('poe', 2, 4, 598, 50),   // same tx as btr-…-3, later log
  fill('poe', 5, 1, 596, 49),
  fill('btr', 3, 0, 599, 51),
];
const EXPECTED = ['btr', 'btr', 'poe', 'btr', 'poe', 'poe'].map((v, i) => [v, [599, 598, 598, 598, 597, 596][i], [0, 12, 4, 3, 0, 1][i]]);
const key = (f: Fill) => [f.venueId, f.blockNumber, Number(f.id.split('-').pop())];

describe('fill order (newest first)', () => {
  it('breaks same-second ties by block, then log index (shared comparator)', () => {
    expect([...SAME_SECOND].sort(compareFillsDesc).map(key)).toEqual(EXPECTED);
  });

  it('SQL order matches the shared comparator (fillsSince + recentFills)', () => {
    const s = store([...SAME_SECOND].reverse());
    expect(s.fillsSince(0, 100).map(key)).toEqual(EXPECTED);
    expect(s.recentFills(100).reverse().map(key)).toEqual(EXPECTED);
    s.close();
  });
});

describe('fillsSince keyset cursor', () => {
  const many = Array.from({ length: 23 }, (_, i) => fill('btr', i + 1, i % 3, 1000 + Math.floor(i / 3), 10 + Math.floor(i / 6)));
  const all = [...many].sort(compareFillsDesc);

  it('pages the whole table exactly once, in order, across same-second and same-block boundaries', () => {
    const s = store(many);
    const seen: Fill[] = [];
    let page = s.fillsSince(0, 5);
    while (page.length) {
      expect(page.length).toBeLessThanOrEqual(5);
      seen.push(...page);
      page = s.fillsSince(0, 5, page[page.length - 1]);
    }
    expect(seen.map((f) => f.id)).toEqual(all.map((f) => f.id));
    s.close();
  });

  it('page after the oldest fill is empty; a cursor row not in the store still pages; sinceMs still bounds', () => {
    const s = store(many);
    expect(s.fillsSince(0, 5, all[all.length - 1])).toEqual([]);
    // a pruned/unpersisted cursor row: its position alone decides the page
    const gone = { ts: all[7].ts, blockNumber: all[7].blockNumber, id: `btr-0xdead-${fillLogIndex(all[7].id)}` };
    expect(s.fillsSince(0, 100, gone).map((f) => f.id))
      .toEqual(all.filter((f) => compareFillsDesc(gone, f) < 0).map((f) => f.id));
    expect(s.fillsSince(0, 100, gone).length).toBeGreaterThan(0);
    const after = s.fillsSince(13_000, 100, all[0]);
    expect(after.every((f) => f.ts >= 13_000)).toBe(true);
    expect(after.map((f) => f.id)).toEqual(all.slice(1).filter((f) => f.ts >= 13_000).map((f) => f.id));
    s.close();
  });
});

describe('fill cursor', () => {
  it('round-trips ts, block and an id', () => {
    const f = fill('btr', 7, 12, 129_593_598, 1_700_000_000);
    expect(parseFillCursor(fillCursor(f))).toEqual({ ts: f.ts, blockNumber: f.blockNumber, id: f.id });
    expect(parseFillCursor('btr-0xabc-1')).toBeUndefined();
    expect(parseFillCursor('1:x:id')).toBeUndefined();
  });
});

describe('sim fills', () => {
  it('seed integer ts, so every fill round-trips through the keyset cursor', async () => {
    const { SimDataSource } = await import('../datasource/sim.js');
    const sim = new SimDataSource();
    await sim.start();
    const fills = sim.getFills();
    sim.stop();
    expect(fills.length).toBeGreaterThan(0);
    for (const f of fills) expect(parseFillCursor(fillCursor(f))).toMatchObject({ ts: f.ts, id: f.id });
  });
});
