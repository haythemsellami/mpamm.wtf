import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { compareFillsDesc, isIndicativeRef, pairOf, type Fill } from '@shared';
import { useDashboard } from '../store';
import { fetchFills, fetchFillsBefore } from '../lib/api';
import {
  fillMatches,
  filteredTape,
  initialOlder,
  mergeTape,
  OLDER_MAX,
  olderReducer,
  pageSlice,
  TAPE_FETCH,
  tapeFilter,
} from '../lib/tape';
import { useViewport } from '../lib/viewport';
import { C, venueColor } from '../theme';
import { Pills, SideTag, FieldLegend } from '../components/ui';
import { fmtUsd, clockMs, clockSec, fmtInt, fmtPx, shortHex } from '../lib/format';

const H = [0, 5, 10, 30, 60];

/** A fill's market, with ≈ when its reference is indicative (a stable cross
 *  read from Kraken's thin AUSD/USD book): its markouts are not precise. */
function MarketLabel({ market }: { market: string }) {
  const p = pairOf(market);
  if (!p || !isIndicativeRef(p)) return <>{market}</>;
  return (
    <>
      {market}
      <span title="indicative reference: Kraken AUSD/USD is a thin book, so these markouts are approximate" style={{ color: C.amber }}>
        {' '}
        ≈
      </span>
    </>
  );
}
const TAPE_GRID = '78px 78px 84px 84px 64px 92px 80px 88px 46px 80px 80px 52px 52px 52px 52px 52px';
const OUT_GRID = '78px 82px 92px 84px 84px 46px 88px 88px 84px 96px 1fr 1fr';
const TAPE_PAGES = [50, 100, 250];
const OUT_PAGE = 18; // the server keeps 5 pages (analytics.ts OUTLIERS)

/** One tape's "load older" pages (olderReducer), and its page requests: one
 *  per generation at a time (a double click lands before the LOADING render),
 *  and a page or failure from an earlier generation is discarded. */
function useTapePages() {
  const [pages, dispatch] = useReducer(olderReducer, initialOlder);
  const busy = useRef(-1);
  const load = async (fetchPage: () => Promise<Fill[]>): Promise<void> => {
    const gen = pages.gen;
    if (busy.current === gen) return;
    busy.current = gen;
    dispatch({ type: 'start' });
    try {
      dispatch({ type: 'land', page: await fetchPage(), gen, limit: TAPE_FETCH });
    } catch {
      dispatch({ type: 'fail', gen });
    } finally {
      if (busy.current === gen) busy.current = -1;
    }
  };
  return { pages, dispatch, load };
}

// CATEGORY colour — a fill's routing class, coloured from stable semantic/theme
// tokens (never a venue color): UNKNOWN/unbranded ROUTER→amber (attribution
// unavailable), branded router/AGG→accent (identified flow), MEV→accent2
// (identified machine flow), CEX/DEX→link, DIRECT→faint.
function catColor(c: string, router?: string): string {
  if (c === 'MEV') return C.accent2;
  if (router) return C.accent;
  return c === 'UNKNOWN' || c === 'ROUTER' ? C.amber : c === 'CEX/DEX' ? C.link : c === 'AGG' ? C.accent : C.faint2;
}
/** category display — DIRECT renders as an em dash; attributed flow carries
 *  the intermediary's brand ("Router - Relay", "MEV - FastLane"). */
function catLabel(c: string, router?: string): string {
  if (router) return `${c === 'MEV' ? 'MEV' : 'Router'} - ${router}`;
  return c === 'DIRECT' ? '—' : c;
}

/** Column definitions for the two tape tables. The tape is a RAW FILL feed, so
 *  it keeps the taker sign convention the fills are decoded in — unlike the
 *  Leaderboard, which aggregates per venue and is maker-signed. Stating that on
 *  both pages is the whole point of these legends. */
const TAPE_FIELDS = [
  { term: 'TS UTC / BLOCK', unit: '—', desc: 'when the fill landed, and in which block.' },
  {
    term: 'TX / TO',
    unit: 'address',
    desc: 'transaction hash, and the contract it was sent to — a router or aggregator for routed flow, the venue itself for direct trades.',
  },
  {
    term: 'CATEGORY',
    unit: '—',
    desc: 'how the trade reached the venue: DIRECT, ROUTER, AGG (aggregator), MEV (entered via auction/bundle infrastructure — searcher flow, not user routing), CEX/DEX, or UNKNOWN when attribution was unavailable (never guessed as DIRECT).',
  },
  { term: 'SIDE', unit: '—', desc: 'BUY or SELL of the pair\u2019s base asset, from the taker\u2019s point of view.' },
  { term: 'SIZE USD', unit: 'USD', desc: 'notional of the fill, taken from the USD-stable quote leg.' },
  { term: 'EXEC PX', unit: 'quote/base', desc: 'realized price of the fill — quote units per one base unit.' },
  {
    term: 'MK-0S … MK-60S',
    unit: 'bps',
    desc: 'markout at 0, 5, 10, 30 and 60 seconds after the fill. A cell stays blank until the swap has actually aged past that horizon — blank means "not yet known", never zero.',
  },
] as const;

const OUTLIER_FIELDS = [
  { term: 'WHEN / BLOCK', unit: '—', desc: 'how long ago the fill landed, and in which block.' },
  { term: 'PROTOCOL / PAIR / POOL', unit: '—', desc: 'the venue, the market, and the specific pool or book that filled it.' },
  { term: 'SIDE', unit: '—', desc: 'BUY or SELL of the base asset, taker\u2019s point of view.' },
  { term: 'USD', unit: 'USD', desc: 'notional of the fill.' },
  { term: 'EXEC PX', unit: 'quote/base', desc: 'realized price — quote units per one base unit.' },
  { term: 'MK-0S (BPS)', unit: 'bps', desc: 'markout at the instant of the trade.' },
  {
    term: 'MK-0S P&L',
    unit: 'USD',
    desc: 'the same markout in dollars: bps × size_usd ÷ 10⁴. The feed is ranked by the absolute value of this.',
  },
] as const;

export function MarkoutsTab() {
  const d = useDashboard();
  const { mobile } = useViewport();
  const { venuesById, displayVenues, references } = d;

  // venue display name + colour, resolved from the registry by Fill.venueId.
  const venueName = (f: Fill): string => venuesById[f.venueId]?.name ?? f.venueId;
  const venueNameUpper = (f: Fill): string => venueName(f).toUpperCase();
  // markouts are routed PER PAIR (Bybit for MON, Binance for BTC/ETH), so the
  // prose names every reference rather than mislabeling the whole tab as one CEX.
  const refNames = references.length ? references.map((r) => r.name).join(' / ') : 'the CEX reference';

  // local 1s tick so age-based markout reveal advances even when no new fills land.
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, []);

  // freeze the live INPUT while paused (snapshot when pause flips on), so
  // filters and "load older" still apply to the frozen tape.
  const frozenRef = useRef<Fill[] | null>(null);
  if (d.mkPaused) {
    if (frozenRef.current === null) frozenRef.current = d.fills;
  } else if (frozenRef.current !== null) {
    frozenRef.current = null;
  }
  const live = frozenRef.current ?? d.fills;

  // The pills as an /api/fills filter. Unfiltered, the tape is the live
  // buffer plus the keyset pages behind it ("load older"). Filtered, it is
  // the live buffer's matches plus the server's pages of matches over the
  // last 24h, so a rare venue or a whale floor is never limited to what the
  // newest fills happen to hold. The whole tape keeps its pages while a
  // filter is on; each filter starts its own.
  const filter = useMemo(() => tapeFilter(d.mkProto, d.mkSide, d.mkSize, displayVenues), [d.mkProto, d.mkSide, d.mkSize, displayVenues]);
  const filterKey = filter ? JSON.stringify(filter) : '';
  const keep = useMemo(() => filter && fillMatches(filter), [filter]);
  const whole = useTapePages();
  const matches = useTapePages();
  // until the reset below lands, the matches state still holds the last filter's pages
  const tape = !filter ? whole.pages : matches.pages.key === filterKey ? matches.pages : { ...initialOlder, status: 'loading' as const };
  const { older, status: olderState } = tape;
  const [tapePage, setTapePage] = useState(TAPE_PAGES[0]);
  const [tapeLimit, setTapeLimit] = useState(TAPE_PAGES[0]);
  // keep each tape contiguous (see carryOlder); a reset or tail trim bumps the
  // generation so an in-flight page can't land behind a hole.
  const prevLive = useRef(live);
  useEffect(() => {
    const prev = prevLive.current;
    prevLive.current = live;
    if (prev === live) return;
    whole.dispatch({ type: 'carry', prev, live });
    if (keep) matches.dispatch({ type: 'carry', prev, live, keep });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);
  useEffect(() => {
    setTapeLimit(tapePage);
    if (filterKey) matches.dispatch({ type: 'reset', key: filterKey });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey]);
  // a filter's first page: on selection, and again when a reset emptied it
  const firstPage = !!filter && matches.pages.key === filterKey && matches.pages.status === 'idle' && !matches.pages.older.length;
  useEffect(() => {
    if (firstPage && filter) void matches.load(() => fetchFills(1, TAPE_FETCH, filter));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstPage, matches.pages.gen]);
  // in chain order, newest first
  const all = useMemo(() => (keep ? filteredTape(live, older, keep, d.mkPaused) : mergeTape(live, older)), [live, older, keep, d.mkPaused]);
  const rows = all.slice(0, tapeLimit);
  const exhausted = olderState === 'end' || older.length >= OLDER_MAX;
  // a filter with no match in its 24 h says so; a paused tape may only be
  // holding its matches back (newer than the pause), so it says nothing
  const nothing = !!filter && !all.length && !older.length && olderState === 'end' && (
    <div style={{ padding: '14px', fontSize: 10.5, color: C.dim3, borderBottom: `1px solid ${C.hair}` }}>
      No fills match in the last 24 h. Clear the filter to page older history.
    </div>
  );

  // reveal one more page; fetch the next keyset page past the oldest loaded
  // fill (of the filter's matches, when one is on) when the rows run out.
  const loadOlder = async (): Promise<void> => {
    const want = tapeLimit + tapePage;
    setTapeLimit(want);
    if (all.length >= want || exhausted) return;
    const oldest = all.at(-1) ?? older.at(-1);
    if (!filter) {
      if (oldest) await whole.load(() => fetchFillsBefore(oldest, TAPE_FETCH));
    } else if (tape === matches.pages) {
      await matches.load(() => (oldest ? fetchFillsBefore(oldest, TAPE_FETCH, 1, filter) : fetchFills(1, TAPE_FETCH, filter)));
    }
  };

  // outlier feed — last 24h by |mk-0s P&L| desc, top 90 (5 pages of 18). Only fills with a
  // realized markout (excludes pxApprox + not-yet-aged) — audit B1/C2.
  // Base = the SERVER's 24h aggregate (the full window; the in-memory buffer
  // only holds a recent slice), merged with the live-streamed fills so a fresh
  // outlier appears between polls. Live rows win on id (newer markouts).
  const outliersAll = useMemo(() => {
    const since = Date.now() - 86_400_000;
    const byId = new Map<string, Fill>();
    for (const f of d.lbDay?.outliers ?? []) byId.set(f.id, f);
    for (const f of d.fills) if (byId.has(f.id) || f.ts >= since) byId.set(f.id, f);
    return [...byId.values()]
      .filter((f) => f.ts >= since && !f.pxApprox && f.markoutsBps[0] != null)
      .map((f) => ({ f, pnl: ((f.markoutsBps[0] as number) / 1e4) * f.usd }))
      .sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl) || compareFillsDesc(a.f, b.f))
      .slice(0, OUT_PAGE * 5);
  }, [d.fills, d.lbDay]);
  const [outPage, setOutPage] = useState(0);
  const outliers = pageSlice(outliersAll, outPage, OUT_PAGE);

  return (
    <div>
      <div style={{ padding: '18px 18px 14px' }}>
        <div style={{ fontSize: 14, fontWeight: 600, letterSpacing: '.06em', color: C.text }}>SWAP MARKOUTS</div>
        <div style={{ fontSize: 11, color: C.dim3, marginTop: 6, lineHeight: 1.55, maxWidth: 880 }}>
          On-chain swaps joined to each pair's CEX reference BBO (<span style={{ color: C.text3 }}>{refNames}</span> — Bybit for MON,
          Binance for BTC/ETH) for markouts at 0 / 5 / 10 / 30 / 60 seconds. <span style={{ color: C.green }}>Positive bps</span> = the
          taker got a favorable fill vs the CEX reference; <span style={{ color: C.red }}>negative</span> = adverse. Later horizons fill in
          as each swap ages past them.
        </div>
      </div>

      {/* SWAP_TAPE */}
      <div style={{ position: 'relative', border: `1px solid ${C.line}`, background: C.panel, margin: '0 18px 14px' }}>
        <i
          style={{
            position: 'absolute',
            top: -1,
            left: -1,
            width: 8,
            height: 8,
            borderTop: `1px solid ${C.purple}`,
            borderLeft: `1px solid ${C.purple}`,
          }}
        />
        <i
          style={{
            position: 'absolute',
            bottom: -1,
            right: -1,
            width: 8,
            height: 8,
            borderBottom: `1px solid ${C.purple}`,
            borderRight: `1px solid ${C.purple}`,
          }}
        />

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 14,
            flexWrap: 'wrap',
            padding: '9px 12px',
            borderBottom: `1px solid ${C.line2}`,
          }}
        >
          <div style={{ fontSize: 11, letterSpacing: '.03em' }}>
            <span style={{ color: C.purple }}>&gt;</span> <span style={{ color: C.text, fontWeight: 600 }}>SWAP_TAPE</span>{' '}
            <span style={{ color: C.faint }}>markout bps unless marked</span>
            <FieldLegend
              items={TAPE_FIELDS}
              note={
                <>
                  A <strong style={{ color: C.text3, fontWeight: 600 }}>markout</strong> is the fill price compared to the pair&rsquo;s CEX
                  reference mid a set time later. Signed from the <strong style={{ color: C.text3, fontWeight: 600 }}>taker</strong> side,
                  as fills are decoded: positive = the taker got a favorable fill vs the CEX reference, negative = adverse. (The Leaderboard
                  aggregates per venue and flips this to the maker side.) A pair marked <span style={{ color: C.amber }}>≈</span> has an
                  indicative reference (a stable cross read from Kraken&rsquo;s thin AUSD/USD book).
                </>
              }
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <Pills
              options={['ALL', ...displayVenues.map((v) => v.name.toUpperCase())]}
              value={d.mkProto}
              onChange={(v) => d.set('mkProto', v)}
              sm
            />
            <Pills options={['ALL', 'BUYS', 'SELLS']} value={d.mkSide} onChange={(v) => d.set('mkSide', v)} sm />
            <Pills options={['ANY', '≥10K', '≥100K', '≥500K']} value={d.mkSize} onChange={(v) => d.set('mkSize', v)} sm />
            <button
              type="button"
              aria-pressed={d.mkPaused}
              aria-label={d.mkPaused ? 'Resume the live tape' : 'Pause the live tape'}
              onClick={() => d.set('mkPaused', !d.mkPaused)}
              style={{
                padding: '3px 9px',
                borderRadius: 4,
                cursor: 'pointer',
                fontSize: 10,
                userSelect: 'none',
                whiteSpace: 'nowrap',
                background: d.mkPaused ? 'var(--red-bg)' : 'transparent',
                border: `1px solid ${d.mkPaused ? 'var(--red-border)' : 'var(--pill-border)'}`,
                color: d.mkPaused ? C.red : C.dim2,
              }}
            >
              {d.mkPaused ? '▶ RESUME' : '⏸ PAUSE'}
            </button>
          </div>
        </div>

        {mobile ? (
          /* card tape (pamm.wtf pattern): one card per fill — side/pair/size,
             protocol + attribution, time/tx, then the aged markout strip. */
          <div style={{ maxHeight: 560, overflowY: 'auto' }}>
            {nothing}
            {rows.map((f) => {
              const age = (Date.now() - f.ts) / 1000;
              return (
                <a
                  key={f.id}
                  href={`https://monadscan.com/tx/${f.txHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={f.txHash}
                  className="tx-row"
                  style={{ display: 'block', padding: '10px 14px', borderBottom: `1px solid ${C.hair}` }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <SideTag side={f.side} />
                    <span style={{ color: C.text2, fontSize: 12, fontWeight: 600 }}>
                      <MarketLabel market={f.market} />
                    </span>
                    <span style={{ marginLeft: 'auto', color: C.text, fontSize: 12, fontWeight: 600 }}>{fmtUsd(f.usd)}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                    <span style={{ color: venueColor(venuesById[f.venueId], d.theme), fontSize: 10.5, fontWeight: 600 }}>
                      {venueNameUpper(f)}
                    </span>
                    <span style={{ color: catColor(f.category, f.router), fontSize: 9.5 }}>{catLabel(f.category, f.router)}</span>
                    <span style={{ marginLeft: 'auto', color: C.dim, fontSize: 10 }}>{f.pxApprox ? '—' : fmtPx(f.execPx)}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, fontSize: 9.5 }}>
                    <span style={{ color: C.faint }}>{clockMs(f.ts)}</span>
                    <span style={{ color: C.link }}>{shortHex(f.txHash)}</span>
                    <span style={{ color: C.faint2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                      {f.to}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 0, marginTop: 7 }}>
                    {H.map((h, i) => {
                      const v = f.markoutsBps[i];
                      const aged = age >= h && v != null;
                      return (
                        <div key={h} style={{ flex: 1, textAlign: 'center' }}>
                          <div style={{ fontSize: 8, color: C.faint2, letterSpacing: '.04em' }}>MK-{h}S</div>
                          <div style={{ fontSize: 10.5, marginTop: 2, color: !aged ? C.ghost : (v as number) >= 0 ? C.green : C.red }}>
                            {!aged ? '·' : ((v as number) >= 0 ? '+' : '') + (v as number).toFixed(2)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </a>
              );
            })}
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <div style={{ minWidth: 1240 }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: TAPE_GRID,
                  gap: '0 6px',
                  padding: '9px 14px',
                  fontSize: 8.5,
                  color: C.faint2,
                  letterSpacing: '.04em',
                  borderBottom: `1px solid ${C.line}`,
                }}
              >
                <div>TS UTC</div>
                <div>BLOCK</div>
                <div>TX</div>
                <div>TO</div>
                <div>CATEGORY</div>
                <div>PROTOCOL</div>
                <div>PAIR</div>
                <div>POOL</div>
                <div>SIDE</div>
                <div style={{ textAlign: 'right' }}>SIZE USD</div>
                <div style={{ textAlign: 'right' }}>EXEC PX</div>
                <div style={{ textAlign: 'right' }}>MK-0S</div>
                <div style={{ textAlign: 'right' }}>MK-5S</div>
                <div style={{ textAlign: 'right' }}>MK-10S</div>
                <div style={{ textAlign: 'right' }}>MK-30S</div>
                <div style={{ textAlign: 'right' }}>MK-60S</div>
              </div>

              <div style={{ maxHeight: 454, overflowY: 'auto' }}>
                {nothing}
                {rows.map((f) => {
                  const dp = venueNameUpper(f);
                  const age = (Date.now() - f.ts) / 1000;
                  return (
                    <a
                      key={f.id}
                      href={`https://monadscan.com/tx/${f.txHash}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={f.txHash}
                      className="tx-row"
                      style={{
                        display: 'grid',
                        gridTemplateColumns: TAPE_GRID,
                        gap: '0 6px',
                        padding: '6px 14px',
                        fontSize: 10.5,
                        borderBottom: `1px solid ${C.hair}`,
                        alignItems: 'center',
                      }}
                    >
                      <div style={{ color: C.faint }}>{clockMs(f.ts)}</div>
                      <div style={{ color: C.dim3 }}>{fmtInt(f.blockNumber)}</div>
                      <div style={{ color: C.link }}>{shortHex(f.txHash)}</div>
                      <div style={{ color: C.faint2 }}>{f.to}</div>
                      <div style={{ color: catColor(f.category, f.router), fontSize: 9 }}>{catLabel(f.category, f.router)}</div>
                      <div style={{ color: venueColor(venuesById[f.venueId], d.theme), fontWeight: 600 }}>{dp}</div>
                      <div style={{ color: C.text2 }}>
                        <MarketLabel market={f.market} />
                      </div>
                      <div style={{ color: C.faint2 }}>{f.pool}</div>
                      <div>
                        <SideTag side={f.side} />
                      </div>
                      <div style={{ textAlign: 'right', color: C.text }}>{fmtUsd(f.usd)}</div>
                      <div style={{ textAlign: 'right', color: C.dim }}>{f.pxApprox ? '—' : fmtPx(f.execPx)}</div>
                      {H.map((h, i) => {
                        const v = f.markoutsBps[i];
                        if (age < h || v == null)
                          return (
                            <div key={h} style={{ textAlign: 'right', color: C.ghost }}>
                              {'·'}
                            </div>
                          );
                        return (
                          <div key={h} style={{ textAlign: 'right', color: v >= 0 ? C.green : C.red }}>
                            {(v >= 0 ? '+' : '') + v.toFixed(2)}
                          </div>
                        );
                      })}
                    </a>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            padding: '8px 14px',
            borderTop: `1px solid ${C.line2}`,
            fontSize: 9,
            color: C.faint2,
          }}
        >
          <span>showing {rows.length} rows</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Pills
              options={TAPE_PAGES.map((n) => ({ label: String(n), value: n }))}
              value={tapePage}
              onChange={(n: number) => {
                setTapePage(n);
                setTapeLimit(Math.max(n, tapeLimit));
              }}
              sm
            />
            <button
              type="button"
              onClick={() => {
                void loadOlder();
              }}
              disabled={olderState === 'loading' || (exhausted && all.length <= rows.length)}
              style={{
                padding: '3px 9px',
                borderRadius: 4,
                cursor: 'pointer',
                fontSize: 10,
                whiteSpace: 'nowrap',
                background: 'transparent',
                border: '1px solid var(--pill-border)',
                color: olderState === 'error' ? C.red : C.dim2,
              }}
            >
              {olderState === 'loading'
                ? 'LOADING…'
                : exhausted && all.length <= rows.length
                  ? olderState === 'end'
                    ? filter
                      ? 'END OF 24H'
                      : 'END OF HISTORY'
                    : 'LIMIT REACHED'
                  : olderState === 'error'
                    ? 'RETRY OLDER'
                    : `LOAD ${tapePage} OLDER`}
            </button>
          </div>
          <span>last refresh {clockSec()}</span>
        </div>
      </div>

      {/* OUTLIER_FEED */}
      <div style={{ position: 'relative', border: `1px solid ${C.line}`, background: C.panel, margin: '0 18px 14px' }}>
        <i
          style={{
            position: 'absolute',
            top: -1,
            left: -1,
            width: 8,
            height: 8,
            borderTop: `1px solid ${C.purple}`,
            borderLeft: `1px solid ${C.purple}`,
          }}
        />
        <i
          style={{
            position: 'absolute',
            bottom: -1,
            right: -1,
            width: 8,
            height: 8,
            borderBottom: `1px solid ${C.purple}`,
            borderRight: `1px solid ${C.purple}`,
          }}
        />

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 14,
            flexWrap: 'wrap',
            padding: '9px 12px',
            borderBottom: `1px solid ${C.line2}`,
            fontSize: 11,
            letterSpacing: '.03em',
          }}
        >
          <div>
            <span style={{ color: C.red }}>!</span> <span style={{ color: C.text, fontWeight: 600 }}>OUTLIER_FEED</span>{' '}
            <span style={{ color: C.faint }}>sorted by |mk-0s P&amp;L| desc &middot; last 24h</span>
            <FieldLegend
              items={OUTLIER_FIELDS}
              note={
                <>
                  The 24h fills with the largest markout in dollars, either direction. Signed from the{' '}
                  <strong style={{ color: C.text3, fontWeight: 600 }}>taker</strong> side, as fills are decoded: positive = the taker got a
                  favorable fill vs the CEX reference, negative = adverse. (The Leaderboard aggregates per venue and flips this to the maker
                  side.)
                </>
              }
            />
          </div>
          {outliers.pages > 1 && (
            <Pills
              options={Array.from({ length: outliers.pages }, (_, i) => ({ label: String(i + 1), value: i }))}
              value={outliers.page}
              onChange={setOutPage}
              sm
            />
          )}
        </div>

        <div style={{ overflowX: 'auto' }}>
          <div style={{ minWidth: 980 }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: OUT_GRID,
                gap: '0 8px',
                padding: '9px 14px',
                fontSize: 8.5,
                color: C.faint2,
                letterSpacing: '.04em',
                borderBottom: `1px solid ${C.line}`,
              }}
            >
              <div>WHEN</div>
              <div>BLOCK</div>
              <div>PROTOCOL</div>
              <div>PAIR</div>
              <div>POOL</div>
              <div>SIDE</div>
              <div style={{ textAlign: 'right' }}>USD</div>
              <div style={{ textAlign: 'right' }}>EXEC PX</div>
              <div style={{ textAlign: 'right' }}>MK-0S (BPS)</div>
              <div style={{ textAlign: 'right' }}>MK-0S P&amp;L</div>
              <div>TX</div>
              <div>TO</div>
            </div>

            {outliers.rows.map(({ f, pnl }) => {
              const mk0 = f.markoutsBps[0] ?? 0;
              return (
                <a
                  key={f.id}
                  href={`https://monadscan.com/tx/${f.txHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={f.txHash}
                  className="tx-row"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: OUT_GRID,
                    gap: '0 8px',
                    padding: '7px 14px',
                    fontSize: 10.5,
                    borderBottom: `1px solid ${C.hair}`,
                    alignItems: 'center',
                  }}
                >
                  <div style={{ color: C.faint }}>{clockMs(f.ts).slice(0, 8)}</div>
                  <div style={{ color: C.dim3 }}>{fmtInt(f.blockNumber)}</div>
                  <div
                    style={{
                      color: venueColor(venuesById[f.venueId], d.theme),
                      fontWeight: 600,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {venueNameUpper(f)}
                  </div>
                  <div style={{ color: C.text2 }}>
                    <MarketLabel market={f.market} />
                  </div>
                  <div style={{ color: C.faint2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.pool}</div>
                  <div>
                    <SideTag side={f.side} />
                  </div>
                  <div style={{ textAlign: 'right', color: C.text }}>{fmtUsd(f.usd)}</div>
                  <div style={{ textAlign: 'right', color: C.dim }}>{f.pxApprox ? '—' : fmtPx(f.execPx)}</div>
                  <div style={{ textAlign: 'right', color: mk0 >= 0 ? C.green : C.red }}>{(mk0 >= 0 ? '+' : '') + mk0.toFixed(2)}</div>
                  <div style={{ textAlign: 'right', color: pnl >= 0 ? C.green : C.red, fontWeight: 600 }}>
                    {(pnl >= 0 ? '+$' : '−$') + Math.abs(pnl).toFixed(2)}
                  </div>
                  <div style={{ color: C.link }}>{shortHex(f.txHash)}</div>
                  <div style={{ color: C.faint2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.to}</div>
                </a>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
