import type { CSSProperties, ElementType } from 'react';
import type { VenueMeta } from '@shared';
import { useFillTotals } from '../lib/chart-fills';
import { fmtUsd } from '../lib/format';

/** VOL / SWAPS cells of a legend row: the hovered step bucket, else the visible window (subscribed here, so only these cells
 *  re-render on a fill or window slide). Quote-only rows (`role !== 'venue'`) never land fills, so they show a dash, not a live zero. */
export function FillCells({ id, market, stepMs, vol, swaps, role, as: As = 'div', style }: {
  id: string; market: string; stepMs: number; vol: boolean; swaps: boolean;
  role?: VenueMeta['role']; as?: ElementType; style?: CSSProperties;
}) {
  const t = useFillTotals(market, stepMs).get(id);
  const off = role !== undefined && role !== 'venue';
  return <>{vol ? <As style={style}>{off ? '—' : fmtUsd(t?.usd ?? 0)}</As> : null}{swaps ? <As style={style}>{off ? '—' : t?.n ?? 0}</As> : null}</>;
}
