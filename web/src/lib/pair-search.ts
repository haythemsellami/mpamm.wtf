import { ASSETS, TOKENS } from '@shared';

/**
 * Ranked market search for the ticker picker. The index is built once per
 * market list (WeakMap on the array identity) so a keystroke only scores
 * precomputed rows. The one alias is an asset's ERC-20 wrapper from the shared
 * registry (BTC / WBTC, ETH / WETH, MON / WMON), which substrings miss.
 */

/** lower-case symbol -> lower-case wrapper/asset counterpart. */
let aliasMap: Map<string, string> | undefined;
function alias(sym: string): string {
  if (!aliasMap) {
    aliasMap = new Map();
    for (const a of Object.values(ASSETS)) {
      const s = a.symbol.toLowerCase(),
        w = TOKENS[a.token]?.symbol.toLowerCase();
      if (w && w !== s) aliasMap.set(s, w).set(w, s);
    }
  }
  return aliasMap.get(sym.toLowerCase()) ?? '';
}

interface Leg {
  lc: string;
  al: string;
}
interface Row {
  market: string;
  legs: [Leg, Leg];
}
const indexes = new WeakMap<readonly string[], Row[]>();

function indexOf(markets: readonly string[]): Row[] {
  let rows = indexes.get(markets);
  if (!rows) {
    rows = markets.map((market) => {
      const [b = '', q = ''] = market.split('/');
      return {
        market,
        legs: [
          { lc: b.toLowerCase(), al: alias(b) },
          { lc: q.toLowerCase(), al: alias(q) },
        ],
      };
    });
    indexes.set(markets, rows);
  }
  return rows;
}

const EXACT = 100,
  ALIAS_EXACT = 80,
  PREFIX = 60,
  ALIAS_PREFIX = 50,
  SUBSTR = 30,
  ALIAS_SUBSTR = 20;
/** shorter terms only match a wrapper alias exactly, so "w" is not every wXXX. */
const MIN_ALIAS = 3;
const BASE_BONUS = 5,
  SWAP_PENALTY = 10;

function termVsLeg(t: string, leg: Leg): number {
  const at = leg.lc.indexOf(t);
  const best = at < 0 ? 0 : at === 0 ? (leg.lc.length === t.length ? EXACT : PREFIX) : SUBSTR;
  const i = t.length < MIN_ALIAS ? (leg.al === t ? 0 : -1) : leg.al.indexOf(t);
  const s = i < 0 ? 0 : i === 0 ? (leg.al.length === t.length ? ALIAS_EXACT : ALIAS_PREFIX) : ALIAS_SUBSTR;
  return Math.max(best, s);
}

/** a term against a leg; "" matches anything for nothing. */
const part = (t: string, leg: Leg) => (t ? termVsLeg(t, leg) : 1);

function parseQuery(query: string): { slash: boolean; terms: string[] } {
  const q = query.trim().toLowerCase();
  if (q.includes('/')) {
    // "btc/" = base only, "/mon" = quote only, "a/b" = base a, quote b (either order)
    const [b = '', qq = ''] = q.split('/', 2).map((s) => s.replace(/[\s_-]+/g, ''));
    return { slash: true, terms: [b, qq] };
  }
  return { slash: false, terms: q.split(/[\s_-]+/).filter(Boolean) };
}

function scoreRow(row: Row, { slash, terms: t }: ReturnType<typeof parseQuery>): number {
  const [base, quote] = row.legs;
  if (slash) {
    const a = part(t[0], base),
      b = part(t[1], quote);
    const c = t[0] && t[1] ? termVsLeg(t[0], quote) : 0,
      d = c ? termVsLeg(t[1], base) : 0;
    return Math.max(a && b ? a + b + BASE_BONUS : 0, c && d ? c + d - SWAP_PENALTY : 0);
  }
  if (t.length === 1) {
    const b = termVsLeg(t[0], base);
    return Math.max(b && b + BASE_BONUS, termVsLeg(t[0], quote));
  }
  if (t.length === 2) {
    const a = termVsLeg(t[0], base),
      b = termVsLeg(t[1], quote);
    const c = termVsLeg(t[0], quote),
      d = termVsLeg(t[1], base);
    const pair = Math.max(a && b ? a + b + BASE_BONUS : 0, c && d ? c + d : 0);
    if (pair) return pair;
  }
  // 3+ terms, or 2 that both target one leg ("cb btc", "nvda x"): each term takes its best leg
  let sum = 0;
  for (const term of t) {
    const s = Math.max(termVsLeg(term, base), termVsLeg(term, quote));
    if (!s) return 0;
    sum += s;
  }
  return Math.max(1, sum - SWAP_PENALTY);
}

/** The matching markets, best first; ties keep list order. An empty query
 *  returns the list unchanged. */
export function searchMarkets(markets: readonly string[], query: string): string[] {
  const p = parseQuery(query);
  if (!p.terms.some(Boolean)) return markets.slice();
  const hits: { market: string; score: number; i: number }[] = [];
  const rows = indexOf(markets);
  for (let i = 0; i < rows.length; i++) {
    const score = scoreRow(rows[i], p);
    if (score > 0) hits.push({ market: rows[i].market, score, i });
  }
  hits.sort((x, y) => y.score - x.score || x.i - y.i);
  return hits.map((h) => h.market);
}

export interface PairGroup {
  base: string;
  markets: string[];
}

/** The matching markets grouped by their displayed base token. With a query,
 *  markets are ranked and groups ordered by their best hit; without one, the
 *  registry's order. cbBTC and WBTC are separate groups from BTC: they are
 *  different markets with different references. */
export function groupPairs(markets: readonly string[], query = ''): PairGroup[] {
  const groups = new Map<string, string[]>();
  for (const market of searchMarkets(markets, query)) {
    const base = market.split('/')[0];
    const list = groups.get(base);
    if (list) list.push(market);
    else groups.set(base, [market]);
  }
  return [...groups].map(([base, list]) => ({ base, markets: list }));
}
