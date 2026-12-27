/** A trade size as a label: $100, $10k, $1M. */
export function sizeLabel(s: number): string {
  if (s >= 1e6) return '$' + s / 1e6 + 'M';
  return s >= 1000 ? '$' + s / 1000 + 'k' : '$' + s;
}

export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString();
}

/**
 * A lag as the header prints it: 4m / 2.5h / 31h / 3.6d.
 *
 * Coarse on purpose. The value is an estimate (blocks × block time), and a
 * chip that re-renders a new figure every second reads as a counter rather
 * than a status. Each rung hands over where the next unit's own rounding
 * would start to hide a real difference: 90 minutes, then two days.
 */
export function fmtLag(ms: number): string {
  const minutes = Math.max(0, ms) / 60_000;
  if (minutes < 90) return `${Math.max(1, Math.round(minutes))}m`;
  const hours = minutes / 60;
  if (hours < 48) return `${hours < 10 ? hours.toFixed(1) : Math.round(hours)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}
