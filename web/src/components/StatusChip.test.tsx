import { describe, expect, it } from 'vitest';
import { chipStatus, type ChipInput, type ChipState } from './StatusChip';
import type { MarketState, RpcStatus } from '@shared';

const rpc = (over: Partial<RpcStatus> = {}): RpcStatus => ({ active: 'backup', down: false, degraded: false, ...over });
const tail: NonNullable<MarketState['tail']> = { block: 1, lagBlocks: 9000, lagMs: 3_600_000, held: false };
const ok: ChipInput = { conn: 'live', stale: false };

const cases: [string, ChipInput, ChipState, string, string][] = [
  ['connecting', { ...ok, conn: 'connecting', stale: true, rpc: rpc({ down: true }) }, 'connecting', 'Connecting', 'Opening'],
  ['reconnecting beats rpc down', { ...ok, conn: 'reconnecting', stale: true, rpc: rpc({ down: true }) }, 'reconnecting', 'Reconnecting', 'dropped'],
  ['rpc down beats stale', { ...ok, stale: true, rpc: rpc({ down: true, degraded: true }) }, 'down', 'RPC down', 'frozen'],
  ['stale beats degraded', { ...ok, stale: true, rpc: rpc({ degraded: true }) }, 'stale', 'Stale', 'over 1.5 s'],
  ['degraded', { ...ok, rpc: rpc({ degraded: true, degradedSinceTs: Date.UTC(2026, 0, 1, 9, 5) }), tail }, 'degraded', 'Degraded', 'serving from backup since 09:05 UTC'],
  ['degraded, no endpoint', { ...ok, rpc: rpc({ degraded: true, active: '' }) }, 'degraded', 'Degraded', 'Primary RPC unhealthy'],
  ['quotes live', { ...ok, rpc: rpc(), tail }, 'quotes', 'Quotes live', 'fills are behind'],
  ['live', { ...ok, rpc: rpc() }, 'live', 'Live', 'RPC healthy'],
  ['live, no rpc', ok, 'live', 'Live', 'quotes fresh'],
];

describe('chipStatus', () => {
  it.each(cases)('%s', (_n, input, state, label, title) => {
    const c = chipStatus(input);
    expect(c.state).toBe(state);
    expect(c.label).toBe(label);
    expect(c.title).toContain(title);
  });
  it('never prints an empty endpoint', () => {
    expect(chipStatus({ ...ok, rpc: rpc({ degraded: true, active: '' }) }).title).toBe('Primary RPC unhealthy');
  });
  it('does not shout: no run of capitals beyond RPC and UTC', () => {
    for (const [, input] of cases) {
      const { label, title } = chipStatus(input);
      expect(`${label} ${title}`.replace(/\b(RPC|UTC)\b/g, '')).not.toMatch(/[A-Z]{2}/);
    }
  });
});
