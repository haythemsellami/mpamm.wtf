import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  SIZES_USD,
  TOKENS,
  baseTokenOf,
  cexForBase,
  isIndicativeRef,
  isStableCross,
  pairOf,
  stableCrossRefLabel,
  stableLegBooks,
  wrapBasisFor,
  type DepthSnapshot,
  type VenueMeta,
  type QuoteRow,
} from '@shared';
import { useDashboard } from '../store';
import { connectLiveDepth } from '../lib/api';
import { useViewport } from '../lib/viewport';
import { takerFeeLabel } from '../lib/format';
import { C, pill, venueColor } from '../theme';
import { Panel, PanelHead, Field } from '../components/ui';
import { PairPicker, groupPairs } from '../components/PairPicker';
import { QuoteCanvas } from '../components/QuoteCanvas';
import { VenuePicker } from '../components/VenuePicker';
import { SizeAvailabilityHint } from '../components/SizeAvailabilityHint';
import { DepthCurveChart, type DepthVenue } from '../components/DepthCurve';
import { useHoverTs } from '../lib/chart-prefs';
import { bpsAt, type QuotePoint } from '../lib/quote-series';
import { fmtLagMs, sgn, sizeLabel } from '../lib/format';

const NO_QUOTE = { bid: null, ask: null, spread: null };
/** SPREAD / BID / ASK cells of a legend row: the quote at the chart's crosshair time (none before the venue's first sample or on a gap),
 *  else the live row (subscribed here, so a mouse move re-renders these cells, not the tab). */
function HoverQuote({
  r,
  points,
  spreadColor,
}: {
  r: { spread: number; bid: number; ask: number; oneSided: boolean; hasBid: boolean; hasAsk: boolean };
  points: readonly QuotePoint[] | undefined;
  spreadColor: string;
}) {
  // the live row's highlight (tightest, partial) does not describe a past time
  const ts = useHoverTs(),
    at = ts === null ? null : (bpsAt(points, ts) ?? NO_QUOTE);
  const spread = at ? at.spread : r.oneSided ? null : r.spread,
    bid = at ? at.bid : r.hasBid ? r.bid : null,
    ask = at ? at.ask : r.hasAsk ? r.ask : null;
  return (
    <>
      <div style={{ textAlign: 'right', color: at ? C.text : spreadColor, fontWeight: 600 }}>
        {spread === null ? '—' : spread.toFixed(2)}
      </div>
      <div style={{ textAlign: 'right', color: bid === null ? C.faint2 : C.red }}>{bid === null ? 'n/a' : sgn(bid)}</div>
      <div style={{ textAlign: 'right', color: ask === null ? C.faint2 : C.green }}>{ask === null ? 'n/a' : sgn(ask)}</div>
    </>
  );
}

const DEFAULT_MARKETS = ['MON/USDC', 'BTC/USDC', 'ETH/USDC'];
/** The QUOTE legend's grid: VENUE · SPREAD · BID · ASK · vs CEX · LAG. On a
 *  phone the legend spans the screen and LAG would come out of the venue
 *  names, so the gaps and the slack in vs CEX and LAG narrow instead. */
const legendGrid = (mobile: boolean) => ({
  display: 'grid',
  gridTemplateColumns: mobile ? '1fr 42px 42px 42px 44px 36px' : '1fr 42px 42px 42px 50px 46px',
  gap: mobile ? '2px 4px' : '2px 6px',
});

/** Depth updates repaint only this small subtree. Keeping them out of the
 *  dashboard context avoids re-rendering the quote grid, tape and navigation
 *  for every completed 25-point curve. */
const LiveDepthCurve = memo(function LiveDepthCurve({
  market,
  venues,
  refName,
}: {
  market: string;
  venues: DepthVenue[];
  refName: string;
}) {
  const [snapshot, setSnapshot] = useState<DepthSnapshot | null>(null);
  useEffect(() => {
    setSnapshot(null);
    return connectLiveDepth(market, (next) =>
      setSnapshot((previous) => {
        if (next.market !== market) return previous;
        if (
          previous &&
          (next.revision ?? 0) <= (previous.revision ?? 0) &&
          (next.asOfBlock < previous.asOfBlock || (next.asOfBlock === previous.asOfBlock && next.ts <= previous.ts))
        )
          return previous;
        return next;
      }),
    );
  }, [market]);
  return <DepthCurveChart snapshot={snapshot} venues={venues} refName={refName} />;
});

export function ExecutionTab() {
  const d = useDashboard();
  const { mobile } = useViewport();
  // mobile control style — pill rows become compact native selects (pamm.wtf
  // pattern): a row of pills never fits a phone, a select always does.
  const selStyle: React.CSSProperties = {
    background: 'transparent',
    color: C.text,
    border: '1px solid var(--pill-border)',
    borderRadius: 4,
    padding: '7px 8px',
    fontSize: 12,
    fontFamily: 'inherit',
  };
  const pair = d.pair,
    size = d.size;
  const allMarkets = d.state?.markets ?? DEFAULT_MARKETS;
  // markets a display venue has EVER quoted this session — STICKY, so a momentary
  // gap in a WS frame (a CEX feed blip) can't hide a market or bounce the pair.
  const seenMarkets = useRef<Set<string>>(new Set());
  const lastMarkets = useRef<readonly string[]>([]);
  const markets = useMemo(() => {
    if (d.quotes) {
      const venueIds = new Set(d.displayVenues.map((v) => v.id));
      for (const r of d.quotes.rows) if (venueIds.has(r.venueId) && (r.bidPx > 0 || r.askPx > 0)) seenMarkets.current.add(r.market);
    }
    for (const venue of d.displayVenues) for (const market of d.state?.quoteMarkets?.[venue.id] ?? []) seenMarkets.current.add(market);
    const list = allMarkets.filter((m) => seenMarkets.current.has(m));
    const next = list.length ? list : allMarkets;
    // same content = same identity, so the picker's index and list survive quote frames
    const prev = lastMarkets.current;
    if (prev.length === next.length && prev.every((m, i) => m === next[i])) return prev;
    return (lastMarkets.current = next);
  }, [allMarkets, d.quotes, d.displayVenues, d.state?.quoteMarkets]);
  useEffect(() => {
    // only revert when the pair isn't a registered market at all — never on a blip.
    if (allMarkets.length && !allMarkets.includes(pair)) d.set('pair', markets[0] ?? allMarkets[0]);
  }, [allMarkets, markets, pair, d]);
  // the CEX benchmark for the SELECTED pair — routed by base asset (Bybit for MON,
  // Binance for BTC/ETH). The prose explains it's walked as a taker (book + fee).
  const ref = d.referenceFor(pair);
  // venues that actually quote the SELECTED pair — sticky per session (like
  // seenMarkets above) so a transient quote gap can't pop chips in/out.
  const seenVenuePairs = useRef(new Set<string>());
  useMemo(() => {
    for (const [id, markets] of Object.entries(d.state?.quoteMarkets ?? {}))
      for (const market of markets) seenVenuePairs.current.add(`${id}|${market}`);
    if (!d.quotes) return;
    for (const r of d.quotes.rows) if (r.bidPx > 0 || r.askPx > 0) seenVenuePairs.current.add(`${r.venueId}|${r.market}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.quotes, d.state?.quoteMarkets]);
  const pairVenues = d.displayVenues.filter((v) => seenVenuePairs.current.has(`${v.id}|${pair}`));
  // toggle chips: the propAMM venues that support this pair + any BASELINE that
  // quotes it (the standard-DEX band — only pairs with a live, sane pool or
  // book ever emit rows, so illiquid/poolless pairs never grow the chip) + the
  // pair's CEX reference. (Before the first quote tick, fall back to all
  // venues so the row isn't empty.)
  const shown = pairVenues.length ? pairVenues : d.displayVenues;
  const pairBaselines = d.baselines.filter((v) => seenVenuePairs.current.has(`${v.id}|${pair}`));
  const chips: VenueMeta[] = [...shown, ...pairBaselines, ...(ref ? [ref] : [])];
  // active = chips the user has enabled (all registry venues default on).
  const active = chips.filter((v) => d.venueToggles[v.id]);
  // a stable cross has no CEX venue: its reference is named by the books its legs read
  const pairInfo = pairOf(pair);
  const crossRef = pairInfo && isStableCross(pairInfo) ? stableCrossRefLabel(pairInfo) : undefined;
  const indicative = !!pairInfo && isIndicativeRef(pairInfo);
  const refName = crossRef ?? ref?.name ?? 'the CEX reference';
  const refLabel = ref ? ref.name : 'The reference';
  // taker fee shown = the selected pair's CEX row fee (Bybit ~10bps, Binance VIP9 ~2.25bps),
  // else that CEX's configured fee: no row is live during a Kraken closure.
  const taker = takerFeeLabel(d.quotes?.rows.find((r) => r.venueId === ref?.id && r.market === pair)?.feeBps, ref?.takerBps);

  const row = (v: VenueMeta, s: number): QuoteRow | undefined =>
    d.quotes?.rows.find((r) => r.venueId === v.id && r.market === pair && r.sizeUsd === s);

  // AMM baseline label = venue name + the ACTUAL pool tier used for this pair
  // (the adapter reports the pool's fee in QuoteRow.feeBps: 5 → "0.05%"). An
  // order book has no tiers to tell apart, so its fee isn't part of its name.
  const displayName = (v: VenueMeta): string => {
    if (v.role !== 'baseline' || v.kind !== 'amm') return v.name;
    const r = d.quotes?.rows.find((x) => x.venueId === v.id && x.market === pair);
    return r ? `${v.name} · ${(r.feeBps / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%` : v.name;
  };

  // legend — active venues at selected pair/size, sorted by spread
  const legend = useMemo(() => {
    const entry = (v: VenueMeta, r: QuoteRow | undefined, late = 0) => ({
      id: v.id,
      name: displayName(v),
      color: venueColor(v, d.theme),
      baseline: v.role === 'baseline',
      spread: r?.spreadBps ?? 0,
      bid: r?.bidBps ?? 0,
      ask: r?.askBps ?? 0,
      // realized buy-MON cost vs the reference-as-taker, + = on-chain worse
      vsCex: r?.cexAskBps,
      has: !!r,
      // a one-sided quote has only one executable side (the other is thin/backstop);
      // a partial quote (filledFull=false) exhausts before the full notional.
      oneSided: !!r?.oneSided,
      hasBid: (r?.bidPx ?? 0) > 0,
      hasAsk: (r?.askPx ?? 0) > 0,
      full: r?.filledFull ?? true,
      // blocks behind the newest frame (0 = fresh): greyed, listed last, never ★
      late,
    });
    const leg = active.map((v) => entry(v, row(v, size))).filter((x) => x.has);
    // executable full-size two-sided rows first (by spread), then partial, then one-sided
    const rank = (x: { oneSided: boolean; full: boolean }) => (x.oneSided ? 2 : !x.full ? 1 : 0);
    leg.sort((a, b) => rank(a) - rank(b) || a.spread - b.spread);
    // a venue that missed the newest block keeps its last rows for up to 3 blocks
    for (const l of d.late) {
      const v = active.find((x) => x.id === l.venueId);
      const r = l.rows.find((x) => x.sizeUsd === size);
      if (v && r && !leg.some((x) => x.id === v.id)) leg.push(entry(v, r, l.age));
    }
    return leg;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.quotes, d.late, d.venueToggles, d.venues, pair, size, d.frame, d.theme]);
  // tightest = tightest genuinely-executable quote (full-size + two-sided), by
  // id — baselines are a comparison overlay, never ★-eligible, nor late rows.
  const tight = legend.find((x) => !x.oneSided && x.full && !x.baseline && !x.late)?.id;
  // LAG is the service's estimate, served with the shared statistics: the same
  // for every viewer from the first load, and nothing more on the stream.
  const lagStats = d.quoteStats?.market === pair && d.quoteStats.sizeUsd === size ? d.quoteStats.rows : [];

  // BID_ASK_DEPTH — the active venues, resolved to the id/label/colour the
  // toggle row uses. The chart derives its lines AND its legend from exactly
  // this set, so a toggle adds or removes a venue's two legs and its chip
  // together. The curve itself is server-side (depth topic): it needs a
  // quote at ~25 log-spaced notionals per venue, not the four SIZE pills.
  // the curve reads id, label and the active-theme colour: length-prefixed so the join is
  // injective for any strings, and cheaper than building + parsing an object graph each frame.
  const depthKey = active
    .map((v) => {
      const label = displayName(v),
        color = venueColor(v, d.theme);
      return `${v.id.length}:${v.id}${label.length}:${label}${color.length}:${color}`;
    })
    .join('|');
  const depthVenues = useMemo<DepthVenue[]>(
    () => active.map((v) => ({ id: v.id, label: displayName(v), color: venueColor(v, d.theme) })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [depthKey],
  );

  // Shared five-minute aggregates arrive independently of quote rendering.
  const stats = useMemo(() => {
    const rows = active.map((v) => {
      const summary =
        d.quoteStats?.market === pair && d.quoteStats.sizeUsd === size ? d.quoteStats.rows.find((row) => row.venueId === v.id) : undefined;
      return {
        id: v.id,
        name: displayName(v),
        color: venueColor(v, d.theme),
        baseline: v.role === 'baseline',
        p5: summary?.p5 ?? 0,
        p25: summary?.p25 ?? 0,
        p50: summary?.p50 ?? 0,
        p75: summary?.p75 ?? 0,
        p95: summary?.p95 ?? 0,
        avg: summary?.avg ?? 0,
        sd: summary?.sd ?? 0,
        n: summary?.n ?? 0,
      };
    });
    const eligible = rows.filter((r) => !r.baseline && r.n > 0);
    const tightest = eligible.length ? eligible.reduce((m, r) => (r.p50 < m.p50 ? r : m), eligible[0]).id : null;
    return { rows, tightest };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.quoteStats, d.venueToggles, d.venues, d.theme, pair, size]);

  // ⚠ unit-conversion notes for the selected pair (pamm.wtf-style): the CEX
  // reference is shown in the pair's OWN terms — wrapped basis + stable cross —
  // driven by the @shared registries, nothing hardcoded per pair.
  const basisNotes = useMemo(() => {
    const p = pairOf(pair);
    if (!p) return [];
    const notes: string[] = [];
    if (isStableCross(p)) {
      // no base-asset book and no CEX walk: the mid is the USDT-terms ratio of the two legs
      notes.push(
        `${pair} is a stable/stable cross. Its reference is the USDT-terms ratio of its two legs: ${refName}. No CEX book is walked, so there is no taker benchmark row.`,
      );
      if (indicative)
        notes.push(
          `Indicative only: Kraken AUSD/USD is a thin book (about 1.7 bps wide with about $0.9k at the touch on 2026-12-08), so one $1k order moves the AUSD mid by about ±0.85 bps, the size of the spreads measured here. Read this pair’s bps and markouts as indicative, not as a precise benchmark.`,
        );
      if ([p.base, p.quote].some((k) => stableLegBooks(k)?.some((b) => b.cex === 'kraken')))
        notes.push('Historical markouts need an archive of both legs, and Kraken keeps no keyless one, so this pair is marked live only.');
      return notes;
    }
    const wrapSym = wrapBasisFor(p); // per-pair: WBTC pairs adjust, cbBTC pairs are parity
    const baseSym = p.symbol.split('/')[0];
    const underlying = baseTokenOf(p.base)?.underlyingXStock;
    if (wrapSym)
      notes.push(
        `${pair} trades a wrapped asset — the ${refName} reference is adjusted by the ${wrapSym} mid (wrapped/native basis, a proxy for the bridged asset), so the CEX line is shown in wrapped terms for a like-for-like comparison.`,
      );
    else if (underlying)
      notes.push(
        `Prices are in ${p.quote} per ${baseSym}. The ${refName} reference uses the ${underlying} book and the wrapper’s on-chain rate in ${underlying} per share.`,
      );
    else if (p.wrapBasisOverride === '')
      notes.push(
        `${pair} trades ${baseSym}, a wrapped asset with NO CEX basis market — the ${refName} reference assumes parity with native ${p.base} (${baseSym} is 1:1 mint/redeemable, typically sub-bp; there is no live basis feed to price it).`,
      );
    else if (p.base === 'EURW')
      notes.push(
        `EURW has no exchange book of its own: the reference prices it from the ${refName} EUR/USDT book, assuming 1 EURW = 1 euro, so any gap between the token and the euro shows up in the venues’ bps.`,
      );
    const usdBase = cexForBase(p.base) === 'kraken';
    if (p.quoteKind === 'asset') {
      notes.push(
        `${pair} uses a synthetic cross: the base book is converted at the quote asset’s live mid. USD/USDT conversion is applied when the two books use different currencies; the reference does not include executing the conversion legs.`,
      );
      if (p.quoteWrapBasisSymbol) notes.push(`The quote token’s ${p.quoteWrapBasisSymbol} wrapper basis is included in the conversion.`);
      else if (p.symbol.endsWith('/cbBTC'))
        notes.push('The cbBTC quote leg assumes parity with BTC; there is no traded cbBTC/BTC basis feed.');
    } else {
      const crossSym = usdBase ? TOKENS[p.quote]?.usdCross : TOKENS[p.quote]?.usdtCross;
      if (crossSym)
        notes.push(`${pair} is converted from the ${refName} book’s ${usdBase ? 'USD' : 'USDT'} price using the live ${crossSym} mid.`);
    }
    if (usdBase)
      notes.push(
        `The reference uses ${underlying ? `the ${underlying} token book` : 'the actual xStock token book'} on Kraken, with its market hours and status. Historical markouts are unavailable without a matching book archive; live markouts are collected while the feed is running.`,
      );
    return notes;
  }, [pair, refName, indicative]);

  return (
    <div>
      <div style={{ padding: '18px 18px 10px' }}>
        <div style={{ fontSize: 14, fontWeight: 600, letterSpacing: '.06em' }}>REALTIME EXECUTION COMPARISON</div>
        <div style={{ fontSize: 11, color: C.dim3, marginTop: 6, lineHeight: 1.55, maxWidth: 880 }}>
          Last 60s of quotes for the selected pair at the chosen notional. Spreads are quoted vs the{' '}
          <span style={{ color: C.text3 }}>{refName}</span> reference {crossRef ? 'mid' : 'BBO mid'}
          {indicative ? <span style={{ color: C.amber }}> (indicative)</span> : null}.{' '}
          {crossRef ? (
            'A stable/stable cross has no CEX book to walk, so no taker benchmark is shown.'
          ) : (
            <>
              <span style={{ color: C.text3 }}>{refLabel}</span> walks the live book for the requested size and overlays the configured
              taker fee ({taker} bps each side) for a size-sensitive execution comparison.
            </>
          )}
        </div>
      </div>

      {/* controls */}
      <div style={{ display: 'flex', alignItems: 'center', gap: mobile ? 14 : 22, flexWrap: 'wrap', padding: '6px 18px 16px' }}>
        <Field label="ASSET">
          {mobile ? (
            <select aria-label="Asset pair" value={pair} onChange={(e) => d.set('pair', e.target.value)} style={selStyle}>
              {groupPairs(markets).map((g) => (
                <optgroup key={g.base} label={g.base}>
                  {g.markets.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          ) : (
            <PairPicker
              markets={markets}
              value={pair}
              onChange={(p) => d.set('pair', p)}
              venuesFor={(m) =>
                d.displayVenues
                  .filter((v) => seenVenuePairs.current.has(`${v.id}|${m}`))
                  .map((v) => ({ id: v.id, name: v.name, color: venueColor(v, d.theme) }))
              }
            />
          )}
        </Field>
        <Field label="SIZE">
          {mobile ? (
            <select aria-label="Trade size" value={size} onChange={(e) => d.set('size', Number(e.target.value))} style={selStyle}>
              {SIZES_USD.map((s) => (
                <option key={s} value={s}>
                  {sizeLabel(s)}
                </option>
              ))}
            </select>
          ) : (
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {SIZES_USD.map((s) => (
                <button key={s} type="button" aria-pressed={size === s} onClick={() => d.set('size', s)} style={pill(size === s)}>
                  {sizeLabel(s)}
                </button>
              ))}
            </div>
          )}
        </Field>
        <div style={{ marginLeft: mobile ? 0 : 'auto' }}>
          <Field label="VENUES">
            <VenuePicker
              venues={chips.map((v) => ({
                id: v.id,
                name: displayName(v) + (v.role === 'reference' ? ' mid' : ''),
                color: venueColor(v, d.theme),
                on: !!d.venueToggles[v.id],
              }))}
              onToggle={d.toggleVenue}
            />
          </Field>
        </div>
      </div>

      {/* QUOTE */}
      <Panel style={{ margin: '0 18px 14px' }}>
        <PanelHead
          icon="~"
          title="QUOTE"
          sub={`${pair} · ${sizeLabel(size)} · last 60s${indicative ? ' · indicative reference' : ''}`}
          right={
            <div style={{ fontSize: 9, color: C.faint2 }}>
              solid = ask · dashed = bid · ★ = tightest · vs CEX = realized buy vs {refName} (+ = worse) · LAG = mid delay vs CEX (60s)
            </div>
          }
        />
        {/* flex row: the plot ends where the legend column begins, so quotes can
            never render underneath it (no absolute overlay). The canvas re-measures
            its own clientWidth each repaint, so it adapts to the narrower slot. */}
        <div
          style={{
            display: 'flex',
            flexDirection: mobile ? 'column' : 'row',
            alignItems: mobile ? 'stretch' : 'flex-start',
            padding: '8px 8px 4px',
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <QuoteCanvas />
          </div>
          {/* width and the vs-CEX and LAG columns are our approved divergence;
              venue names come straight from the registry. Layout matches the design. */}
          <div
            style={{
              flex: 'none',
              width: mobile ? 'auto' : 434,
              margin: mobile ? '10px 4px 4px' : '6px 8px 0 14px',
              background: C.overlay,
              border: `1px solid ${C.line}`,
              padding: '8px 10px',
            }}
          >
            <div
              style={{
                ...legendGrid(mobile),
                fontSize: 8.5,
                color: C.faint2,
                letterSpacing: '.05em',
                paddingBottom: 5,
                borderBottom: `1px solid ${C.line}`,
              }}
            >
              <div>VENUE</div>
              <div style={{ textAlign: 'right' }}>SPREAD</div>
              <div style={{ textAlign: 'right' }}>BID</div>
              <div style={{ textAlign: 'right' }}>ASK</div>
              <div style={{ textAlign: 'right' }}>vs CEX</div>
              <div
                style={{ textAlign: 'right' }}
                title={`Delay of the venue’s mid behind the ${ref?.name ?? 'reference'} mid, estimated by the service over the last ~60 s of blocks from the correlation of their block-to-block moves (up to 25 blocks). Not quote age. 0ms when the venue leads; — when the correlation is weak or the moves are too small.`}
              >
                LAG
              </div>
            </div>
            {legend.map((r) => (
              <div
                key={r.id}
                data-legend-venue={r.id}
                data-late={r.late || undefined}
                title={
                  r.late
                    ? `missed the last ${r.late} block${r.late > 1 ? 's' : ''}: these are its last quotes, greyed until it quotes again (hidden after 3 blocks)`
                    : undefined
                }
                style={{ ...legendGrid(mobile), fontSize: 11, padding: '4px 0', alignItems: 'center', opacity: r.late ? 0.45 : 1 }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: r.color, flex: 'none' }} />
                  <span style={{ color: C.text2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                    {r.name}
                  </span>
                  {/* keep the venue cell on ONE line so the numeric cells stay aligned across rows
                      (a wrapped name grows the row and drops the numbers below the name's baseline).
                      one-sided venues need no badge — the n/a bid/ask already shows it. */}
                  {r.late ? (
                    <span
                      style={{
                        flex: 'none',
                        fontSize: 7.5,
                        color: C.faint2,
                        border: `1px solid ${C.line}`,
                        borderRadius: 3,
                        padding: '0 3px',
                        letterSpacing: '.04em',
                      }}
                    >
                      −{r.late} BLK
                    </span>
                  ) : !r.full ? (
                    <span
                      title="liquidity exhausts before the full notional — the price shown is for a partial fill, not executable at the full size"
                      style={{
                        flex: 'none',
                        fontSize: 7.5,
                        color: C.amber,
                        border: `1px solid color-mix(in srgb, var(--amber) 45%, transparent)`,
                        borderRadius: 3,
                        padding: '0 3px',
                        letterSpacing: '.04em',
                      }}
                    >
                      PARTIAL
                    </span>
                  ) : r.id === tight ? (
                    <span style={{ flex: 'none', fontSize: 9, color: C.green }}>★</span>
                  ) : null}
                </div>
                <HoverQuote
                  r={r}
                  points={d.series[r.id]?.points}
                  spreadColor={r.oneSided || !r.full ? C.faint2 : r.id === tight ? C.green : C.text}
                />
                <div
                  style={{
                    textAlign: 'right',
                    color: r.vsCex == null ? C.faint2 : r.vsCex > 0.05 ? C.red : r.vsCex < -0.05 ? C.green : C.dim,
                    fontWeight: 600,
                  }}
                >
                  {r.vsCex == null ? '—' : sgn(r.vsCex)}
                </div>
                <div data-lag style={{ textAlign: 'right', color: C.dim }}>
                  {r.id === ref?.id ? '' : fmtLagMs(lagStats.find((s) => s.venueId === r.id)?.lagMs)}
                </div>
              </div>
            ))}
          </div>
        </div>
        <SizeAvailabilityHint market={pair} size={size} venues={active} quotes={d.quotes} />
        {basisNotes.map((n, i) => (
          <div key={i} style={{ padding: '0 14px 10px', fontSize: 9.5, color: C.amber, lineHeight: 1.5 }}>
            ⚠ {n}
          </div>
        ))}
      </Panel>

      {/* BID_ASK_DEPTH */}
      <Panel style={{ margin: '0 18px 14px' }}>
        <PanelHead icon="≡" title="BID_ASK_DEPTH" sub={`${pair} · spread vs ${refName} mid (bps) across trade size · $100 → $1M`} />
        <LiveDepthCurve market={pair} venues={depthVenues} refName={refName} />
      </Panel>

      {/* ROLLING_STATS */}
      <Panel style={{ margin: '0 18px 14px' }}>
        <PanelHead icon="#" title="ROLLING_STATS" sub={`last 5m · spread distribution by venue · ${sizeLabel(size)} · ${pair}`} />
        <div style={{ padding: '6px 14px 12px', overflowX: 'auto' }}>
          <div style={{ minWidth: 620 }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1.4fr repeat(7, 1fr) 0.8fr',
                gap: 6,
                padding: '9px 6px',
                fontSize: 9,
                color: C.faint2,
                letterSpacing: '.05em',
                borderBottom: `1px solid ${C.line}`,
              }}
            >
              <div>VENUE</div>
              <div style={{ textAlign: 'right' }}>P5</div>
              <div style={{ textAlign: 'right' }}>P25</div>
              <div style={{ textAlign: 'right' }}>P50</div>
              <div style={{ textAlign: 'right' }}>P75</div>
              <div style={{ textAlign: 'right' }}>P95</div>
              <div style={{ textAlign: 'right' }}>AVG</div>
              <div style={{ textAlign: 'right' }}>σ</div>
              <div style={{ textAlign: 'right' }}>N</div>
            </div>
            {stats.rows.map((r) => (
              <div
                key={r.id}
                data-stats-venue={r.id}
                data-stats-n={r.n}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1.4fr repeat(7, 1fr) 0.8fr',
                  gap: 6,
                  padding: '8px 6px',
                  fontSize: 11.5,
                  borderBottom: `1px solid ${C.line3}`,
                  alignItems: 'center',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: r.color, flex: 'none' }} />
                  <span style={{ color: C.text2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                    {r.name}
                  </span>
                  {r.id === stats.tightest ? <span style={{ flex: 'none', fontSize: 9, color: C.green }}>★</span> : null}
                </div>
                <div style={{ textAlign: 'right', color: C.dim }}>{r.n ? r.p5.toFixed(3) : '—'}</div>
                <div style={{ textAlign: 'right', color: C.dim }}>{r.n ? r.p25.toFixed(3) : '—'}</div>
                <div style={{ textAlign: 'right', color: r.id === stats.tightest ? C.green : C.text, fontWeight: 600 }}>
                  {r.n ? r.p50.toFixed(3) : '—'}
                </div>
                <div style={{ textAlign: 'right', color: C.dim }}>{r.n ? r.p75.toFixed(3) : '—'}</div>
                <div style={{ textAlign: 'right', color: C.dim }}>{r.n ? r.p95.toFixed(3) : '—'}</div>
                <div style={{ textAlign: 'right', color: C.dim3 }}>{r.n ? r.avg.toFixed(3) : '—'}</div>
                <div style={{ textAlign: 'right', color: C.dim3 }}>{r.n ? r.sd.toFixed(4) : '—'}</div>
                <div style={{ textAlign: 'right', color: C.faint2 }}>{r.n}</div>
              </div>
            ))}
            <div style={{ fontSize: 9, color: C.faint3, marginTop: 9 }}>
              p50 = median round-trip spread (bps, bid/ask vs the {refName} mid) · σ = spread stdev · ★ = tightest p50 in window
            </div>
          </div>
        </div>
      </Panel>
    </div>
  );
}
