import type { MarketState } from '@shared';
import { C } from '../theme';
import { STALE_AFTER_MS } from '../lib/freshness';
import type { useDashboard } from '../store';

/**
 * One connection chip: a dot and a word, replacing the old live badge and the
 * RPC badge. The word (never the colour alone, for CVD) states the cause.
 * First match wins:
 *   Connecting    first load, not an error
 *   Reconnecting  the stream dropped
 *   RPC down      no RPC endpoint is serving
 *   Stale         no quote frame for STALE_AFTER_MS
 *   Degraded      primary RPC unhealthy, serving from a fallback
 *   Quotes live   healthy, but the fill tail is behind the head
 *   Live          everything healthy
 * The tooltip / aria-label gives the detail. The fill tail has its own chip.
 */
export type ChipState = 'connecting' | 'reconnecting' | 'down' | 'stale' | 'degraded' | 'quotes' | 'live';

export interface ChipInput {
  conn: ReturnType<typeof useDashboard>['conn'];
  stale: boolean;
  rpc?: MarketState['rpc'];
  /** present only while the fill tail trails the head (MarketState.tail). */
  tail?: MarketState['tail'];
}

export function chipStatus({ conn, stale, rpc, tail }: ChipInput): { state: ChipState; label: string; title: string } {
  if (conn === 'connecting') return { state: 'connecting', label: 'Connecting', title: 'Opening the stream' };
  if (conn === 'reconnecting') return { state: 'reconnecting', label: 'Reconnecting', title: 'Stream dropped, reconnecting' };
  if (rpc?.down) return { state: 'down', label: 'RPC down', title: 'No RPC endpoint is serving; chain data is frozen until one recovers' };
  if (stale) return { state: 'stale', label: 'Stale', title: `No quote frame for over ${STALE_AFTER_MS / 1000} s` };
  if (rpc?.degraded) {
    const since = rpc.degradedSinceTs ? ` since ${new Date(rpc.degradedSinceTs).toISOString().slice(11, 16)} UTC` : '';
    return { state: 'degraded', label: 'Degraded', title: rpc.active ? `Primary RPC unhealthy, serving from ${rpc.active}${since}` : `Primary RPC unhealthy${since}` };
  }
  if (tail) return { state: 'quotes', label: 'Quotes live', title: 'Quotes are live; fills are behind (see the fills chip)' };
  return { state: 'live', label: 'Live', title: 'Stream live, quotes fresh' + (rpc ? ', RPC healthy' : '') };
}

const COLOR: Record<ChipState, string> = { connecting: C.faint, reconnecting: C.amber, down: C.red, stale: C.red, degraded: C.amber, quotes: C.green, live: C.green };

export function StatusChip({ state, label, title }: ReturnType<typeof chipStatus>) {
  return (
    <span role="status" data-status={state} title={title} aria-label={`${label}: ${title}`}
      style={{ display: 'flex', alignItems: 'center', gap: 5, color: COLOR[state], whiteSpace: 'nowrap' }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: COLOR[state], animation: state === 'live' ? 'blink 1.6s infinite' : undefined }} />
      {label}
    </span>
  );
}
