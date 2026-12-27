/** v2's numbers and dates, as the design writes them (design/*.dc.html). v1's
 *  helpers in lib/format.ts carry more digits, for its denser tiles. */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-12-26` → `26 Dec`, or `26 Dec 2026`. */
export function day(iso: string, year = false): string {
  const [y, m, d] = iso.split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1]}${year ? ` ${y}` : ''}`;
}
/** `2026-12-26` → `Dec 2026`. */
export const month = (iso: string): string => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;

/** A time on the viewer's clock, as `2026-12-28T00:33:54`. */
export const local = (ts: number): string => new Date(ts - new Date(ts).getTimezoneOffset() * 60_000).toISOString().slice(0, 19);

/** `$1.75B`, `$105M`, `$340k`, `$12`: three digits in millions and billions. */
export function usd(x: number): string {
  const f = (v: number) => (v >= 99.95 ? v.toFixed(0) : v >= 9.995 ? v.toFixed(1) : v.toFixed(2));
  if (x >= 999.5e6) return `$${f(x / 1e9)}B`;
  if (x >= 999.5e3) return `$${f(x / 1e6)}M`;
  return x >= 999.5 ? `$${Math.round(x / 1e3)}k` : `$${Math.round(x)}`;
}
/** A round axis value: `$12M`, `$1.5B`, `$250`. */
export function usdAxis(x: number): string {
  if (x >= 1e9) return `$${+(x / 1e9).toFixed(2)}B`;
  if (x >= 1e6) return `$${+(x / 1e6).toFixed(2)}M`;
  return x >= 1e3 ? `$${+(x / 1e3).toFixed(1)}k` : `$${+x.toFixed(2)}`;
}
/** A count: `4.27M`, `740k`, `7,236`. */
export function count(x: number): string {
  if (x >= 999.5e3) return `${(x / 1e6).toFixed(x >= 1e7 ? 1 : 2)}M`;
  return x >= 1e4 ? `${Math.round(x / 1e3)}k` : Math.round(x).toLocaleString('en-US');
}
/** An amount without its sign, to the cent when small: `$11k`, `$6,350`, `$302`, `$6.29`. */
export function money(x: number): string {
  const a = Math.abs(x);
  return a >= 9999.5 ? usd(a) : a >= 99.995 ? `$${Math.round(a).toLocaleString('en-US')}` : `$${a.toFixed(2)}`;
}
/** A gain or a loss: `+$6,350`, `−$6.29`, `even`. */
export const gain = (x: number): string => (Math.abs(x) < 0.005 ? 'even' : `${x < 0 ? '−' : '+'}${money(x)}`);
/** Signed basis points: `+7.3`, `−119`. */
export const bps = (x: number, digits = Math.abs(x) >= 99.95 ? 0 : 1): string => `${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(digits)}`;
/** A token amount: `1.13M`, `42k`, `1,250`, `0.0312`. */
export const amount = (x: number): string => (x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : x >= 100 ? count(x) : String(+x.toPrecision(3)));
/** The colour of a gain or a loss, neither when `gain` says even. */
export const tone = (x: number | null): string => (x === null || Math.abs(x) < 0.005 ? 'var(--mut)' : x < 0 ? 'var(--no)' : 'var(--ok)');

/** A price: `5,501,848`, `49,929.6`, `0.0088838`. */
export const price = (x: number): string =>
  x >= 1000 ? x.toLocaleString('en-US', { maximumFractionDigits: x >= 1e5 ? 0 : 1 }) : String(+x.toPrecision(5));
/** How long ago: `12 sec ago`, `9 min ago`, `2 h ago`, then the day. */
export function ago(ts: number, now: number): string {
  const s = (now - ts) / 1000;
  if (s < 90) return `${Math.max(1, Math.round(s))} sec ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return s < 86_400 ? `${Math.round(s / 3600)} h ago` : day(local(ts).slice(0, 10));
}

/** A share in words: `71%`, `under 1%`. */
export const share = (x: number): string => (x > 0 && x < 0.01 ? 'under 1%' : `${Math.round(x * 100)}%`);

/** `up 294%`, `down 40%`, `up 12 times`, `new`, or nothing when both are zero.
 *  Less than half a dollar is written `$0`, so it counts as zero here too. */
export function change(now: number, before: number): string {
  if (before < 0.5) return now >= 0.5 ? 'new' : '';
  const p = Math.round((now / before - 1) * 100);
  if (p === 0) return 'no change';
  return p > 999 ? `up ${Math.round(now / before)} times` : `${p > 0 ? 'up' : 'down'} ${Math.abs(p)}%`;
}

/** The round number at or above `max` that an axis ends on. */
export function niceMax(max: number): number {
  if (!(max > 0)) return 1;
  const e = 10 ** Math.floor(Math.log10(max));
  return ([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8].find((k) => k * e >= max) ?? 10) * e;
}
