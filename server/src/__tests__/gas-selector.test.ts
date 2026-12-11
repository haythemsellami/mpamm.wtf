// Selector-filtered gas destinations (GasSource.selector): a proxy that also
// takes swaps and admin calls must count only its keeper's update txs. Runs the
// REAL tailBlocks path against a stubbed client, and pins the signature tokens
// that make adding or removing a filter a series change.
import { describe, expect, it } from 'bun:test';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GasTracker, countedTxHashes, gasSourcesSignature, classifyGasSourceChange, sigAddresses } from '../gas.js';
import { VolumeStore } from '../db.js';
import type { GasSource, VenueAdapter } from '../venues/adapter.js';

const DAY0 = 1_750_000_000;
const PROXY = '0xbbbbbbbd7060b1ced79c381ead40d73fcb9ae0c6' as const;
const IMPL = '0x65c69e0c369c8e6b2ef90859439ed7c63e1fb9ed' as const;
const PUSH = '0x013b6436';
const START = 4_000_000n;
const tx = (hash: string, to: string, input: string) => ({ hash, to, input });
const rc = (hash: string, to: string) => ({ transactionHash: hash, to, gasUsed: '0x7530', effectiveGasPrice: '0x3b9aca00' });

describe('countedTxHashes', () => {
  const matches = [
    { targets: new Set([IMPL]) },
    { targets: new Set([PROXY]), selector: PUSH },
  ];
  const txs = [
    tx('0x01', PROXY, `${PUSH}00`),      // proxy push → counted
    tx('0x02', PROXY, '0xdeadbeef00'),   // proxy swap/admin → not counted
    tx('0x03', IMPL, '0x1234'),          // implementation (no filter) → counted
    tx('0x04', '0xdddddddddddddddddddddddddddddddddddddddd', PUSH), // other contract → not counted
  ];

  it('counts a selector-filtered target only for txs opening with the selector', () => {
    expect([...countedTxHashes(txs, matches, [])].sort()).toEqual(['0x01', '0x03']);
  });

  it('an unfiltered target counts every tx to it', () => {
    expect([...countedTxHashes(txs, [{ targets: new Set([PROXY]) }], [])].sort()).toEqual(['0x01', '0x02']);
  });
});

describe('selector in the destination signature', () => {
  it('a filtered destination is a distinct token, and lowercases its selector', () => {
    const sig = gasSourcesSignature([{ mode: 'blocks', address: PROXY, selector: '0x013B6436' }]);
    expect(sig).toBe(`${PROXY}?0x013b6436`);
    expect(sigAddresses(sig.split(','))).toEqual([PROXY]);
  });

  it('adding a filtered proxy beside the implementations is an addition, not a removal', () => {
    const before = gasSourcesSignature([{ mode: 'blocks', address: [IMPL] }]);
    const after = gasSourcesSignature([{ mode: 'blocks', address: [IMPL] }, { mode: 'blocks', address: PROXY, selector: PUSH }]);
    expect(classifyGasSourceChange(before, after)).toEqual({ kind: 'partial', added: [PROXY] });
  });

  it('dropping a filter on an existing destination is a removal (its old rows counted every tx)', () => {
    const filtered = gasSourcesSignature([{ mode: 'blocks', address: PROXY, selector: PUSH }]);
    const plain = gasSourcesSignature([{ mode: 'blocks', address: PROXY }]);
    expect(classifyGasSourceChange(filtered, plain).kind).toBe('full');
  });
});

describe('selector-filtered tail', () => {
  const freshStore = () => {
    const path = join(tmpdir(), `gas-selector-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    return { store: new VolumeStore(path), path };
  };
  const vid = 'selected';

  it('counts the keeper push to the proxy and the implementation, not the proxy swap', async () => {
    const { store, path } = freshStore();
    const sources: GasSource[] = [
      { mode: 'blocks', address: [IMPL] },
      { mode: 'blocks', address: PROXY, selector: PUSH },
    ];
    store.setMeta('gas_cov_epoch', '2');
    store.setMeta(`gas_srcs_${vid}`, gasSourcesSignature(sources));
    store.setMeta(`gas_cursor_${vid}`, String(START));
    store.setMeta(`gas_from_${vid}`, '2026-01-01');
    const seen: unknown[] = [];
    const client: any = {
      getBlockNumber: async () => START + 1004n, // head = START+999: one 1000-block stride
      getBlock: async (args: { includeTransactions?: boolean }) => {
        seen.push(args.includeTransactions);
        return {
          timestamp: BigInt(DAY0),
          transactions: [
            tx('0x01', PROXY, `${PUSH}0000`),
            tx('0x02', PROXY, '0xa9059cbb0000'),
            tx('0x03', IMPL, `${PUSH}0000`),
          ],
        };
      },
      request: async () => [rc('0x01', PROXY), rc('0x02', PROXY), rc('0x03', IMPL)],
    };
    const adapter = {
      venues: () => [{ id: vid, name: vid, color: { light: '#000', dark: '#fff' }, kind: 'amm', role: 'venue', sinceUtc: '2026-01-01' }],
      discover: async () => {},
      logSources: () => [],
      decode: () => [],
      gasSources: () => sources,
    } as unknown as VenueAdapter;
    const tracker = new GasTracker(client, store, [adapter], () => {}, () => false, 9_999);
    await (tracker as any).pass();
    tracker.stop();

    expect(seen.every((v) => v === true)).toBe(true); // calldata fetched for the filter
    const day = store.gasDays('2099-01-01').find((d) => d.byVenue[vid]);
    // two counted txs (push to proxy, push to impl) × 1000 blocks; the swap is not counted
    expect(day?.byVenue[vid]?.txs).toBe(2000);
    expect(day?.byVenue[vid]?.mon).toBeCloseTo(2 * 0.00003 * 1000, 9);
    unlinkSync(path);
  });
});
