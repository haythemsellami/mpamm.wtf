// Seed / append / dump helpers shared by db-compat.ts and the node:sqlite
// fixture test. The store is passed in, so this file imports nothing runtime-specific.
type Store = any;

export const fill = (i: number, over: Record<string, unknown> = {}) => ({
  id: `poe-0x${i.toString(16).padStart(64, '0')}-${i % 7}`, venueId: ['poe', 'clober', 'btr'][i % 3], market: ['MON/USDC', 'ETH/USDC'][i % 2],
  side: i % 2 ? 'buy' : 'sell', category: ['ROUTER', 'AGGREGATOR', 'MEV'][i % 3], usd: 100.5 + i * 1.25, baseAmount: 3456.789 + i, execPx: 0.0262 + i * 1e-7,
  txHash: `0x${i.toString(16).padStart(64, 'a')}`, to: 'Router é ✓', pool: `pool-${i % 5}`, blockNumber: 1_234_567_890 + i, ts: 1_794_000_000_000 + i * 1_500,
  markoutsBps: i % 4 === 0 ? [null, null, null, null, null] : [1.5, -0.25, 3, 0, i / 3],
  ...(i % 5 === 0 ? { router: 'KyberSwap' } : {}), ...(i % 11 === 0 ? { pxApprox: true } : {}), ...over,
});
const days = (n: number, off = 0) => Array.from({ length: n }, (_, d) => ({
  utcDay: `2026-11-${String(1 + d + off).padStart(2, '0')}`, partial: d === n - 1,
  byVenue: { poe: { usd: 1e6 + d * 12345.678, swaps: 100 + d }, clober: { usd: 5e5 + d, swaps: 0 }, btr: { usd: 12.5, swaps: 1 } },
}));

export function seed(store: Store, fills = 400): void {
  store.persistSnapshot(days(10), { lastProcessedBlock: '9007199254740993', cursor_poe: '123', markout_aging: '{"a":1}' }, Array.from({ length: fills }, (_, i) => fill(i)),
    [{ id: fill(1).id, curveBps: [0.5, -1, 2, null, 4] }, { id: 'nope', curveBps: [1] }]);
  store.applyGas([{ utcDay: '2026-11-01', venueId: 'poe', mon: 1.2345678901234, txs: 7 }, { utcDay: '2026-11-02', venueId: 'poe', mon: 2, txs: 9 }], 'gas_cursor_poe', '4242');
}

export function append(store: Store): void {
  store.persistSnapshot(days(3, 10), { lastProcessedBlock: '9007199254740999', cursor_poe: '456' }, Array.from({ length: 50 }, (_, i) => fill(1000 + i)), []);
  store.insertFillsIfAbsent([fill(1), fill(2000)]);
  store.applyRemarks([{ id: fill(1001).id, markoutsBps: [9, 8, 7, 6, 5] }]);
}

export function dumpStore(store: Store) {
  return {
    all: store.all(),
    recent: store.recentFills(1000),
    since: store.fillsSince(0, 100000),
    gas: store.gasDays('2026-12-01'),
    gasNonzero: [...store.gasNonzeroDays('poe', '2026-11-01', '2026-11-30')].sort(),
    meta: Object.fromEntries(['schema_version', 'markout_model_version', 'curve_model_version', 'lastProcessedBlock', 'cursor_poe', 'gas_cursor_poe', 'markout_aging', 'missing'].map((k) => [k, store.getMeta(k) ?? null])),
    lb: store.lbFillsChunk(0, 0, '', 100000),
    curves: store.curveFillsChunk(0, 0, '', 100000),
    byIds: store.fillsByIds([fill(1).id, fill(3).id, 'nope']),
    counts: store.fillCountsByDayVenue(0),
    totals: store.fillTotalsByDay('poe', 0, 4e15),
    range: store.venueFillsInRange('poe', 0, 4e15, 9_999_999_999n),
    remark: [store.remarkCandidateMarkets('poe', 4e15), store.earliestRemarkCandidate('poe', 'MON/USDC', 4e15), store.fillsForRemark('poe', 'MON/USDC', 0, 4e15)],
  };
}
