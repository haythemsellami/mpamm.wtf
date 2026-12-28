import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { pairOf, QUOTE_CHART_WINDOW_MS, SIZES_USD, type DepthSnapshot, type QuoteRow, type VenueMeta } from '@shared';
import { fetchBoard } from '../lib/api';
import { recordCanvasDraw } from '../lib/frame-timing';
import { sizeLabel } from '../lib/format';
import { groupPairs } from '../lib/pair-search';
import { quoteFrameTime, rowMid, windowOf } from '../lib/quote-series';
import { QuoteClock } from '../lib/quote-viewport';
import { useDepth } from '../lib/use-depth';
import { useSpreads } from '../lib/use-spreads';
import { useViewport } from '../lib/viewport';
import { useDashboard } from '../store';
import { venueColor } from '../theme';
import {
  bandPath,
  boardDepth,
  boardSpreads,
  cheapest,
  cost,
  decimals,
  inside,
  liveSpreads,
  placeNames,
  pxDecimals,
  quoterKind,
  quoterName,
  quotesOf,
  quoteUsd,
  reach,
  received,
  priceLabels,
  referenceNote,
  SIZES,
  statSize,
  ticksTo,
  tightest,
  traceFrom,
  tracePath,
  type Quote,
  type Side,
  type Spreads,
} from './execution-model';
import { bps } from './format';
import type { View } from './Shell';
import { AxisY, cardStyle, cardTitle, Choice, CLIP, DISPLAY, Facts, GROTESK, Lines, PRO_TITLE, spread, StandardPage } from './ui';

type Dash = ReturnType<typeof useDashboard>;
const BOARD_SIZE = 1000;
const BOARD_POLL_MS = 15_000;
/** Where the board only says which markets are quoted, not at what price, or the stream carries the spreads. */
const MARKETS_POLL_MS = 60_000;

const one = (x: number) => x.toFixed(Math.abs(x) >= 99.95 ? 0 : 1);
const plain = (x: number, digits: number) => x.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const list = (venues: readonly VenueMeta[]) => venues.map(quoterName).join(', ');

/** The markets a propAMM has quoted since the page was loaded: one that skips a poll stays on offer, on every visit to the tab. */
const quoted = new Set<string>();

/** Every market's quotes at $1k; null until the first answer. */
function useBoard(every: number): QuoteRow[] | null {
  const [board, setBoard] = useState<QuoteRow[] | null>(null);
  const asked = useRef(-Infinity);
  useEffect(() => {
    const load = () => {
      if (document.hidden) return;
      asked.current = Date.now();
      fetchBoard(BOARD_SIZE)
        .then(setBoard)
        .catch(() => {
          /* retried on the next poll */
        });
    };
    // A change of pace alone asks for nothing the last answer already gave.
    if (Date.now() - asked.current >= every) load();
    document.addEventListener('visibilitychange', load);
    const id = setInterval(load, every);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', load);
    };
  }, [every]);
  return board;
}

const Chevron = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="M2.5 4.5L6 8l3.5-3.5" />
  </svg>
);

/** A label that opens the browser's own list. */
function Pick({
  label,
  value,
  groups,
  onChange,
  style,
  children,
}: {
  label: string;
  value: string;
  groups: readonly { base: string; markets: readonly string[] }[];
  onChange: (v: string) => void;
  style: CSSProperties;
  children: ReactNode;
}) {
  const options = (items: readonly string[]) =>
    items.map((m) => (
      <option key={m} value={m}>
        {m}
      </option>
    ));
  return (
    <span className="v2-pick" style={{ display: 'flex', alignItems: 'center', gap: 12, ...style }}>
      {children}
      <Chevron />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {groups.length === 1
          ? options(groups[0].markets)
          : groups.map((g) => (
              <optgroup key={g.base} label={g.base}>
                {options(g.markets)}
              </optgroup>
            ))}
      </select>
    </span>
  );
}

interface Trace {
  key: string;
  d: string;
  color: string;
  width: number;
  dash?: string;
  opacity?: number;
  fill?: boolean;
  venue?: string;
}
/** The last minute of prices as steps, sliding left with the clock between blocks. Values are bps from the current mid. */
function Minute({
  d,
  label,
  height,
  lo,
  hi,
  base,
  traces,
  rules,
}: {
  d: Dash;
  label: string;
  height: number;
  lo: number;
  hi: number;
  base: number;
  traces: readonly Trace[];
  /** Lines behind the prices: across at these values, and down every 15 seconds. */
  rules?: readonly number[];
}) {
  const svg = useRef<SVGSVGElement>(null);
  const clock = useMemo(() => new QuoteClock(), []);
  const place = useRef(() => {});
  place.current = () =>
    svg.current?.setAttribute(
      'viewBox',
      `${(clock.endAt(Date.now()) - QUOTE_CHART_WINDOW_MS - base).toFixed(1)} ${-hi} ${QUOTE_CHART_WINDOW_MS} ${hi - lo}`,
    );
  // The paths are measured from `base`, which moves as old samples leave, so the view is set with them, before the paint.
  useLayoutEffect(() => {
    if (d.quotes) clock.observe(quoteFrameTime(d.quotes), Date.now());
    place.current();
    recordCanvasDraw(d.quotes);
  });
  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    let raf = 0,
      last = 0;
    const tick = (t: number) => {
      raf = requestAnimationFrame(tick);
      if (t - last < 50) return;
      last = t;
      place.current();
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  const rule: CSSProperties = { position: 'absolute', background: 'var(--ln)' };
  return (
    <div style={{ position: 'relative', height }}>
      {rules?.map((v) => (
        <i key={v} style={{ ...rule, left: 0, right: 0, height: 1, top: `${((hi - v) / (hi - lo)) * 100}%` }} />
      ))}
      {rules && [25, 50, 75].map((x) => <i key={x} style={{ ...rule, top: 0, bottom: 0, width: 1, left: `${x}%` }} />)}
      <svg
        ref={svg}
        data-quote="1"
        preserveAspectRatio="none"
        width="100%"
        height="100%"
        role="img"
        aria-label={label}
        style={{ position: 'absolute', inset: 0, display: 'block' }}
      >
        {traces.map((t) => (
          <path
            key={t.key}
            data-venue={t.venue}
            d={t.d}
            fill={t.fill ? t.color : 'none'}
            stroke={t.fill ? 'none' : t.color}
            strokeWidth={t.width}
            strokeDasharray={t.dash}
            opacity={t.opacity}
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
    </div>
  );
}

/** What both charts of the last minute start from: the current mid, where their paths begin, and each side's distances. */
function minuteOf(d: Dash, venues: readonly VenueMeta[], mid: number) {
  const now = d.quotes ? quoteFrameTime(d.quotes) : 0;
  const longest = venues.map((v) => d.series[v.id]?.points ?? []).reduce((a, b) => (b.length > a.length ? b : a), []);
  const from = traceFrom(longest, now - QUOTE_CHART_WINDOW_MS);
  const points = (v: VenueMeta) => d.series[v.id]?.points ?? [];
  const away = (v: VenueMeta, side: 'bid' | 'ask') =>
    windowOf(points(v), now - QUOTE_CHART_WINDOW_MS, now).flatMap((p) => (p[side] === null ? [] : [(p[side] / mid - 1) * 1e4]));
  return { from, points, away };
}

interface Shared {
  d: Dash;
  depth: DepthSnapshot | null;
  /** The board's prices for this market, until the first curves. */
  first: DepthSnapshot | null;
  board: QuoteRow[] | null;
  spreads: Spreads | null;
  mobile: boolean;
  /** Everyone who can quote this market, the exchange last. */
  venues: readonly VenueMeta[];
  reference: VenueMeta | undefined;
  /** Venues that have this market but no live quote. */
  quotes: readonly Quote[];
  mid: number | null;
  markets: readonly string[];
  size: number;
  setSize: (usd: number) => void;
}

function Standard({
  d,
  depth,
  first: early,
  board,
  mobile,
  venues,
  reference,
  quotes,
  mid,
  markets,
  size: n,
  setSize,
  side,
  setSide,
}: Shared & { side: Side; setSide: (s: Side) => void }) {
  const buy = side === 'buy';
  const [baseToken, quoteToken] = d.pair.split('/');
  const token = buy ? baseToken : quoteToken;
  const color = (v: VenueMeta) => venueColor(v, d.theme);
  const usdText = `$${n.toLocaleString('en-US')}`;
  const card = cardStyle(mobile),
    title = cardTitle(mobile);

  const perQuote = quoteUsd(d.pair, board ?? []);
  const model = useMemo(() => {
    if (!depth) return null;
    const curves = venues.flatMap((venue) => {
      const curve = depth.venues.find((c) => c.venueId === venue.id);
      const costs = SIZES.map((usd) => cost(curve, side, usd));
      return costs.some((c) => c !== null) ? [{ venue, costs }] : [];
    });
    const ticks = ticksTo(reach(curves.flatMap((c) => c.costs.filter((x) => x !== null))));
    const least = Math.min(0, ...curves.flatMap((c) => c.costs.filter((x) => x !== null)));
    const top = ticks[ticks.length - 1],
      floor = -Math.max(top / 6, Math.min(-least * 1.2, top / 2));
    const x = (i: number) => (i + 0.5) / SIZES.length;
    const lines = curves.map(({ venue, costs }) => ({
      venue,
      points: costs.flatMap((c, i) => (c === null ? [] : [[x(i), c] as const])),
    }));
    const names = placeNames(
      lines.map((l) => ({
        ...l,
        width: 20 + quoterName(l.venue).length * 7.5,
        points: l.points.map(([px, c]) => [px * 800, (1 - (c - floor) / (top - floor)) * 340] as const),
      })),
    );
    return { curves, lines, names, ticks: [floor, ...ticks], runs: cheapest(depth, side, new Set(venues.map((v) => v.id))) };
  }, [depth, side, venues]);

  const at = SIZES.indexOf(n);
  const prices = depth ?? (n === BOARD_SIZE ? early : null);
  const here =
    model?.curves.map(({ venue, costs }) => ({ venue, bps: costs[at] })) ??
    venues.flatMap((venue) => {
      const curve = prices?.venues.find((c) => c.venueId === venue.id);
      return curve ? [{ venue, bps: cost(curve, side, n) }] : [];
    });
  const offers = here.flatMap(({ venue, bps }) => (bps === null ? [] : [{ venue, bps }])).sort((a, b) => a.bps - b.bps);
  const best = offers[0] as (typeof offers)[number] | undefined;
  const exchange = offers.find((o) => o.venue === reference);
  const other = exchange ?? offers[1];
  const get = (x: number) => (prices && perQuote ? received(side, n, x, prices.refMid, perQuote) : null);
  const most = best && get(best.bps);
  const digits = decimals(most ?? 0, buy ? !!pairOf(d.pair)?.stableCross : perQuote === 1);
  const amount = (x: number | null) => (x === null ? '—' : plain(x, digits));
  const less = (o: { bps: number }) => (best && most ? amount(most - get(o.bps)!) : '—');
  const short = here.filter((c) => c.bps === null).map((c) => c.venue);

  const headline = !prices
    ? 'Getting live prices…'
    : !here.length
      ? `No venue is quoting ${d.pair} right now.`
      : !best
        ? `No venue fills ${usdText} right now.`
        : most
          ? `${quoterName(best.venue)} gives you ${amount(most)} ${token}.`
          : `${quoterName(best.venue)} has the best price.`;
  let sub = '';
  if (best && best === exchange) sub = `No onchain venue beats ${quoterName(best.venue)} at this size.`;
  else if (best && other && most) {
    const worth = (n * (other.bps - best.bps)) / 1e4;
    sub = `That is ${less(other)} ${token} more than ${quoterName(other.venue)}${exchange ? ' after fees' : ', the next best'}`;
    sub += buy || perQuote !== 1 ? `, worth $${worth.toFixed(2)}.` : '.';
  }

  const bases = useMemo(() => groupPairs(markets), [markets]);
  const quoteTokens = (bases.find((g) => g.base === baseToken)?.markets ?? [d.pair]).map((m) => m.split('/')[1]);
  const setBase = (next: string) => {
    const own = bases.find((g) => g.base === next)!.markets;
    d.set('pair', own.find((m) => m === `${next}/${quoteToken}`) ?? own.find((m) => m === `${next}/USDC`) ?? own[0]);
  };
  const pillStyle: CSSProperties = { minHeight: mobile ? 52 : 54, padding: '0 20px 0 24px', borderRadius: 30, background: 'var(--pn)' };
  const controls = (
    <>
      <span style={{ fontSize: mobile ? 19 : undefined }}>
        <Choice
          view="standard"
          label="Side"
          options={[
            ['buy', 'Buy'],
            ['sell', 'Sell'],
          ]}
          value={side}
          onChange={setSide}
        />
      </span>
      {mobile ? (
        <Pick
          label="Market"
          value={d.pair}
          groups={bases}
          onChange={(m) => d.set('pair', m)}
          style={{ ...pillStyle, marginLeft: 'auto', padding: '0 16px 0 18px', gap: 10, fontSize: 19 }}
        >
          {d.pair}
        </Pick>
      ) : (
        <>
          <span style={{ minWidth: 104, textAlign: 'center' }}>{usdText}</span>
          <span>of</span>
          <Pick
            label="Asset"
            value={baseToken}
            groups={[{ base: '', markets: bases.map((g) => g.base) }]}
            onChange={setBase}
            style={pillStyle}
          >
            {baseToken}
          </Pick>
          <span>{buy ? 'with' : 'for'}</span>
          <Pick
            label={buy ? 'Pay with' : 'Receive'}
            value={quoteToken}
            groups={[{ base: '', markets: quoteTokens }]}
            onChange={(q) => d.set('pair', `${baseToken}/${q}`)}
            style={pillStyle}
          >
            {quoteToken}
          </Pick>
        </>
      )}
    </>
  );

  const edge = 50 / SIZES.length;
  const top = model ? model.ticks[model.ticks.length - 1] : 0,
    floor = model ? model.ticks[0] : 0;
  const plotTop = (x: number) => `${(1 - (x - floor) / (top - floor)) * 100}%`;
  const left = mobile ? 0 : 40;
  const costs = model && best !== undefined && (
    <div style={{ ...card, flex: mobile ? '1 1 100%' : '999 1 600px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', gap: '4px 20px' }}>
        <h2 style={title}>{mobile ? `Cost at ${usdText}` : 'What each size costs'}</h2>
        <span style={{ color: 'var(--mut)', fontSize: mobile ? 14 : undefined }}>
          {mobile ? `0 to ${top} bps` : `bps from the ${reference ? `${quoterName(reference)} ` : ''}mid, lower is cheaper`}
        </span>
      </div>
      <div style={{ position: 'relative', marginTop: 18 }}>
        <div style={{ position: 'absolute', inset: `0 0 0 ${left}px` }}>
          <i
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: `${(at / SIZES.length) * 100}%`,
              width: `${100 / SIZES.length}%`,
              background: 'var(--bg)',
            }}
          />
        </div>
        <Lines
          label="Cost in basis points for each venue as the trade gets bigger"
          lines={model.lines.map(({ venue, points }) => ({
            key: venue.id,
            name: quoterName(venue),
            color: color(venue),
            points,
            strong: venue === best.venue,
          }))}
          ticks={model.ticks}
          tickText={(v) => (v < 0 || mobile ? '' : String(v))}
          height={mobile ? 240 : 340}
          left={left}
          right={0}
          size={14}
          clip
        >
          {!mobile &&
            offers
              .filter((o) => o.bps <= top)
              .map(({ venue, bps: x }) => (
                <i
                  key={venue.id}
                  style={{
                    position: 'absolute',
                    width: 12,
                    height: 12,
                    margin: '-6px 0 0 -6px',
                    border: '2px solid var(--pn)',
                    borderRadius: '50%',
                    left: `${((at + 0.5) / SIZES.length) * 100}%`,
                    top: plotTop(x),
                    background: color(venue),
                  }}
                />
              ))}
          {!mobile &&
            model.names.map(({ line: { venue }, x, y }) => (
              <span
                key={venue.id}
                style={{
                  position: 'absolute',
                  left: `${x / 8}%`,
                  top: y,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontWeight: 600,
                  lineHeight: '18px',
                  whiteSpace: 'nowrap',
                }}
              >
                <i style={{ width: 9, height: 9, borderRadius: '50%', background: color(venue) }} />
                {quoterName(venue)}
              </span>
            ))}
        </Lines>
      </div>
      <div style={{ marginLeft: left }}>
        <div style={{ position: 'relative', height: 44 }}>
          <input
            className="v2-size"
            type="range"
            aria-label="Trade size"
            aria-valuetext={usdText}
            min={0}
            max={SIZES.length - 1}
            step={1}
            value={at}
            onChange={(e) => setSize(SIZES[Number(e.target.value)])}
            style={{ position: 'absolute', left: `calc(${edge}% - 14px)`, width: `calc(${100 - 2 * edge}% + 28px)` }}
          />
        </div>
        <div style={{ position: 'relative', height: 22, color: 'var(--mut)', fontSize: 14 }}>
          {[100, 1000, 10_000].map((usd) => (
            <span
              key={usd}
              style={{
                position: 'absolute',
                ...(mobile && usd === 100
                  ? { left: 0 }
                  : { left: `${((SIZES.indexOf(usd) + 0.5) / SIZES.length) * 100}%`, transform: 'translateX(-50%)' }),
              }}
            >
              {sizeLabel(usd)}
            </span>
          ))}
        </div>
        <div style={{ marginTop: 14, fontWeight: 600 }}>Cheapest at each size</div>
        <div style={{ display: 'flex', gap: 3, marginTop: 8 }}>
          {model.runs.map(({ id, n: sizes }, i) => {
            const venue = venues.find((v) => v.id === id);
            const name = venue ? quoterName(venue) : 'Nobody';
            return (
              <div key={i} title={name} style={{ flex: `${sizes} 1 0`, minWidth: 0 }}>
                <div style={{ height: 14, background: venue ? color(venue) : 'var(--ln)', borderRadius: 3 }} />
                <div style={{ ...CLIP, marginTop: 5, fontSize: 14 }}>{sizes * (mobile ? 20 : 48) < name.length * 7.5 ? ' ' : name}</div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );

  const receive = best && (
    <div style={{ ...card, flex: mobile ? '1 1 100%' : '1 1 400px' }}>
      <h2 style={{ ...title, marginBottom: 8 }}>You receive</h2>
      <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {offers.map((o, i) => (
          <li
            key={o.venue.id}
            data-offer={o.venue.id}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: mobile ? 12 : 14,
              minHeight: mobile ? 64 : 72,
              borderTop: '1px solid var(--ln)',
            }}
          >
            <i style={{ flex: 'none', width: 14, height: 14, borderRadius: '50%', background: color(o.venue) }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ ...CLIP, fontWeight: 600, fontSize: mobile ? 16 : 17 }}>{quoterName(o.venue)}</div>
              <div style={{ color: 'var(--mut)', fontSize: 14 }}>
                {quoterKind(o.venue)}
                {o.venue === reference && ', after fee'}, {one(Math.abs(o.bps))} bps {o.bps < 0 ? 'better than mid' : 'cost'}
              </div>
            </div>
            <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
              <div style={{ font: `600 ${mobile ? 18 : 20}px ${DISPLAY}` }}>{amount(get(o.bps))}</div>
              <div style={{ fontSize: 14, color: i ? 'var(--mut)' : 'var(--ok)' }}>{i ? `${less(o)} less` : 'best price'}</div>
            </div>
          </li>
        ))}
      </ol>
      <p style={{ margin: 0, paddingTop: 14, borderTop: '1px solid var(--ln)', color: 'var(--mut)' }}>
        {short.length ? `Can’t fill ${usdText}: ${list(short)}.` : 'Every live venue fills this size.'}
      </p>
    </div>
  );

  const quoted = statSize(n);
  const price = () => {
    const live = venues.filter((v) => d.series[v.id]?.points.length);
    if (!mid || !live.length)
      return (
        <p style={{ color: 'var(--mut)' }}>
          {d.quotesObserved ? `No venue is quoting ${d.pair} at ${sizeLabel(quoted)}.` : 'Loading prices…'}
        </p>
      );
    const key = buy ? 'ask' : 'bid';
    const { from, points, away } = minuteOf(d, live, mid);
    const values = live.flatMap((v) => away(v, key)).map((x) => (buy ? x : -x));
    const far = reach(values),
      near = -Math.min(far, Math.max(far / 5, -Math.min(0, ...values)));
    const [lo, hi] = buy ? [near, far] : [-far, -near];
    const names = quotes.flatMap((q) =>
      q[key] === null || q[key] < lo || q[key] > hi ? [] : [{ q, y: ((hi - q[key]) / (hi - lo)) * 100 }],
    );
    const across = [hi, (hi + lo) / 2, lo];
    const labels = priceLabels(mid, across);
    const gutter = Math.max(...labels.map((x) => x.length)) * 8 + 12;
    return (
      <>
        <div style={{ marginTop: 4, fontSize: 14, color: 'var(--mut)' }}>
          {quoteToken} for 1 {baseToken}
        </div>
        <div style={{ display: 'flex', marginTop: 12 }}>
          <AxisY labels={labels} width={gutter} size={14} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <Minute
              d={d}
              label="Each venue's price on this side over the last 60 seconds"
              height={200}
              lo={lo}
              hi={hi}
              base={from}
              rules={across}
              traces={live.map((v) => ({
                key: v.id,
                venue: v.id,
                d: tracePath(points(v), key, from, from, mid),
                color: color(v),
                width: v === best?.venue ? 3 : 1.5,
              }))}
            />
          </div>
          <div style={{ position: 'relative', flex: 'none', width: 140, height: 182, margin: '9px 0' }}>
            {spread(names, Math.min(11, 100 / Math.max(1, names.length - 1))).map(({ q, y }) => (
              <span
                key={q.venue.id}
                title={quoterName(q.venue)}
                style={{
                  position: 'absolute',
                  left: 10,
                  right: 0,
                  top: `${y}%`,
                  transform: 'translateY(-50%)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 14,
                  lineHeight: '18px',
                }}
              >
                <i style={{ flex: 'none', width: 8, height: 8, borderRadius: '50%', background: color(q.venue) }} />
                <span style={CLIP}>{quoterName(q.venue)}</span>
              </span>
            ))}
          </div>
        </div>
        <div
          style={{ display: 'flex', justifyContent: 'space-between', margin: `6px 140px 0 ${gutter}px`, fontSize: 14, color: 'var(--mut)' }}
        >
          <span>60s ago</span>
          <span>now</span>
        </div>
      </>
    );
  };
  const stats = statsOf(d, venues);
  const widest = reach(stats.map((s) => s.p95)) * 1.1;
  const place = (x: number) => Math.min(97, (x / widest) * 100);

  return (
    <StandardPage mobile={mobile} controls={controls} headline={headline} sub={sub}>
      {(best || !depth) && (
        <section style={{ display: 'flex', flexWrap: 'wrap', gap: mobile ? 16 : 24, alignItems: 'stretch' }}>
          {depth ? (
            costs
          ) : (
            <div style={{ ...card, flex: mobile ? '1 1 100%' : '999 1 600px', minHeight: mobile ? 480 : 578, color: 'var(--mut)' }}>
              Loading prices…
            </div>
          )}
          {receive}
        </section>
      )}
      {!mobile && (
        <section style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(480px, 100%), 1fr))', gap: 24 }}>
          <div style={{ ...card, paddingBottom: 18 }}>
            <h2 style={title}>
              {buy ? 'Buy' : 'Sell'} price, last 60 seconds at {sizeLabel(quoted)}
            </h2>
            {price()}
          </div>
          <div style={{ ...card, paddingBottom: 18 }}>
            <h2 style={{ ...title, marginBottom: 10 }}>Spread range, last 5 minutes at {sizeLabel(quoted)}</h2>
            {stats.map((s) => {
              const digit = s.p95 < 9.5 ? 1 : 0;
              return (
                <div
                  key={s.venue.id}
                  data-stats-venue={s.venue.id}
                  data-stats-n={s.n}
                  style={{ display: 'flex', alignItems: 'center', gap: 14, minHeight: 40 }}
                >
                  <span title={quoterName(s.venue)} style={{ ...CLIP, flex: 'none', width: 124 }}>
                    {quoterName(s.venue)}
                  </span>
                  <div style={{ position: 'relative', flex: 1, height: 24 }}>
                    <i style={{ position: 'absolute', left: 0, right: 0, top: 11.5, borderTop: '1px solid var(--ln)' }} />
                    <i
                      style={{
                        position: 'absolute',
                        top: 6,
                        height: 12,
                        minWidth: 12,
                        marginLeft: -6,
                        borderRadius: 6,
                        left: `${place(s.p5)}%`,
                        width: `${place(s.p95) - place(s.p5)}%`,
                        background: color(s.venue),
                      }}
                    />
                  </div>
                  <span style={{ flex: 'none', width: 104, textAlign: 'right' }}>
                    {s.p5.toFixed(digit)} to {s.p95.toFixed(digit)} bps
                  </span>
                </div>
              );
            })}
            {!stats.length && (
              <p style={{ margin: 0, color: 'var(--mut)' }}>
                {d.quoteStats ? 'No venue quoted both sides in full at this size.' : 'Loading spreads…'}
              </p>
            )}
          </div>
        </section>
      )}
      {!mobile && depth && <p style={{ margin: 0, color: 'var(--mut)' }}>{referenceNote(d.pair, reference)}</p>}
    </StandardPage>
  );
}

/** The five-minute spreads of the venues that quoted the whole size, tightest first. */
function statsOf(d: Dash, venues: readonly VenueMeta[]) {
  const rows = d.quoteStats?.market === d.pair && d.quoteStats.sizeUsd === d.size ? d.quoteStats.rows : [];
  return rows
    .flatMap((r) => {
      const venue = venues.find((v) => v.id === r.venueId);
      return venue && r.n > 0 ? [{ ...r, venue }] : [];
    })
    .sort((a, b) => a.p50 - b.p50);
}

/** Pro's market list: what is quoted, by asset, with the tightest propAMM's spread. */
function Markets({ d, spreads, markets, mobile }: { d: Dash; spreads: Spreads | null; markets: readonly string[]; mobile: boolean }) {
  const [query, setQuery] = useState('');
  const { pair, theme } = d;
  const groups = useMemo(() => groupPairs(markets, query), [markets, query]);
  return (
    <>
      <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--ln)' }}>
        <input
          type="search"
          aria-label="Find a market"
          placeholder="Find a market"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{
            width: '100%',
            height: mobile ? 44 : 34,
            padding: '0 10px',
            border: '1px solid var(--ln)',
            borderRadius: 0,
            background: 'var(--pn)',
            color: 'var(--ink)',
            font: 'inherit',
          }}
        />
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', padding: '12px 14px 6px', color: 'var(--mut)', fontSize: 12 }}>
        <span>Tightest at {sizeLabel(BOARD_SIZE)}</span>
        <span>bps</span>
      </div>
      {/* It scrolls in the height the page's other columns set, and never sets its own. */}
      <div style={{ position: 'relative', flex: 1, minHeight: 260 }}>
        <div style={{ position: 'absolute', inset: 0, overflowY: 'auto' }}>
          {groups.map((g) => (
            <div key={g.base}>
              <div style={{ padding: '8px 14px 4px', font: `600 13px ${GROTESK}` }}>{g.base}</div>
              {g.markets.map((m) => {
                const s = spreads?.get(m);
                return (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={m === pair}
                    title={s ? quoterName(s.venue) : undefined}
                    onClick={() => d.set('pair', m)}
                    style={{
                      width: '100%',
                      minHeight: 32,
                      padding: '0 14px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 9,
                      background: m === pair ? 'var(--hi)' : 'transparent',
                    }}
                  >
                    <i style={{ width: 8, height: 8, flex: 'none', background: s ? venueColor(s.venue, theme) : 'var(--ln)' }} />
                    <span style={{ flex: 1, textAlign: 'left' }}>{m}</span>
                    <span>{s ? one(s.spread) : '—'}</span>
                  </button>
                );
              })}
            </div>
          ))}
          {!groups.length && <p style={{ margin: 0, padding: '8px 14px', color: 'var(--mut)' }}>No quoted market matches.</p>}
        </div>
      </div>
    </>
  );
}

function Pro({ d, depth, spreads, mobile, venues, reference, quotes, mid, markets, size, setSize }: Shared) {
  const [picked, setPicked] = useState<string | null>(null);
  const color = (v: VenueMeta) => venueColor(v, d.theme);
  const sel = quotes.find((q) => q.venue.id === picked) ?? tightest(quotes) ?? (quotes[0] as Quote | undefined);
  const pair = pairOf(d.pair);
  const px = (x: number) => x.toFixed(pxDecimals(x, pair?.stableCross));
  const midText = mid ? px(mid) : '—';
  const refName = reference ? quoterName(reference) : 'the reference';
  const height = mobile ? 340 : 452,
    tagWidth = mobile ? 66 : 164;

  const chart = () => {
    const live = venues.filter((v) => d.series[v.id]?.points.length);
    if (!mid || !live.length)
      return (
        <div style={{ height, display: 'grid', placeItems: 'center', background: 'var(--pn)', color: 'var(--mut)' }}>
          {d.quotesObserved ? `No venue is quoting ${d.pair} at ${sizeLabel(size)}` : 'Loading quotes…'}
        </div>
      );
    const { from, points, away } = minuteOf(d, live, mid);
    const far = reach(live.flatMap((v) => [...away(v, 'bid'), ...away(v, 'ask')]));
    const trace = (v: VenueMeta, side: 'bid' | 'ask' | 'mid') => tracePath(points(v), side, from, from, mid);
    const midOf = live.find((v) => v === reference) ?? live[0];
    const traces: Trace[] = [{ key: 'mid', d: trace(midOf, 'mid'), color: 'var(--mut)', width: 1.5, dash: '1 4' }];
    for (const v of live)
      if (v !== sel?.venue)
        for (const side of ['bid', 'ask'] as const)
          traces.push({
            key: `${v.id}-${side}`,
            venue: v.id,
            d: trace(v, side),
            color: color(v),
            width: mobile ? 1 : 1.25,
            opacity: 0.75,
            dash: side === 'bid' ? '5 4' : undefined,
          });
    if (sel) {
      const c = color(sel.venue);
      traces.push({ key: 'band', d: bandPath(points(sel.venue), from, from, mid), color: c, width: 0, fill: true, opacity: 0.2 });
      for (const side of ['bid', 'ask'] as const)
        traces.push({ key: `sel-${side}`, venue: sel.venue.id, d: trace(sel.venue, side), color: c, width: mobile ? 2 : 2.5 });
    }
    const tags = quotes.flatMap((q) =>
      ([q.ask, q.bid] as const).flatMap((x, i) =>
        x === null ? [] : [{ q, x, key: `${q.venue.id}-${i}`, y: ((far - Math.max(-far, Math.min(far, x))) / (2 * far)) * 100 }],
      ),
    );
    const inner = height - 24;
    return (
      <div style={{ display: 'flex', background: 'var(--pn)', borderTop: mobile ? undefined : '1px solid var(--ln)' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <Minute
            d={d}
            label="Every venue's bid and ask over the last 60 seconds, with the selected venue filled"
            height={height}
            lo={-far}
            hi={far}
            base={from}
            traces={traces}
            rules={[far, far / 2, 0, -far / 2, -far]}
          />
        </div>
        <div style={{ flex: 'none', width: tagWidth, height, padding: '12px 0', borderLeft: '1px solid var(--ln)' }}>
          <div style={{ position: 'relative', height: inner }}>
            {spread(tags, Math.min((22 / inner) * 100, 100 / Math.max(1, tags.length - 1))).map(({ q, x, key, y }) => {
              const on = q === sel;
              return (
                <button
                  key={key}
                  type="button"
                  tabIndex={-1}
                  title={quoterName(q.venue)}
                  onClick={() => setPicked(q.venue.id)}
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    top: `${y}%`,
                    height: 21,
                    marginTop: -10.5,
                    padding: mobile ? '0 6px' : '0 8px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                    fontSize: 12,
                    background: on ? 'var(--ac)' : 'transparent',
                    color: on ? 'var(--on)' : 'var(--ink)',
                    opacity: q.late ? 0.45 : 1,
                  }}
                >
                  <i style={{ width: 7, height: 7, flex: 'none', background: on ? 'var(--on)' : color(q.venue) }} />
                  {!mobile && <span style={{ ...CLIP, flex: 1, textAlign: 'left' }}>{quoterName(q.venue)}</span>}
                  <span style={{ marginLeft: 'auto' }}>{bps(x)}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  const sizes = (
    <Choice
      view="pro"
      label="Trade size"
      options={SIZES_USD.map((s) => [s, sizeLabel(s)] as const)}
      value={size}
      onChange={setSize}
      fill={mobile}
    />
  );
  const gap = inside(quotes);
  const sideRows = (side: 'ask' | 'bid') =>
    quotes
      .flatMap((q) => (q[side] === null ? [] : [{ q, x: q[side], price: side === 'ask' ? q.row.askPx : q.row.bidPx }]))
      .sort((a, b) => b.x - a.x)
      .map(({ q, x, price }) => (
        <button
          key={q.venue.id}
          type="button"
          data-side={side}
          data-venue={q.venue.id}
          data-late={q.late || undefined}
          aria-pressed={q === sel}
          onClick={() => setPicked(q.venue.id)}
          style={{
            width: '100%',
            minHeight: mobile ? 44 : 34,
            padding: mobile ? '0 14px' : '0 16px',
            display: 'flex',
            alignItems: 'center',
            gap: 9,
            background: q === sel ? 'var(--hi)' : 'transparent',
            opacity: q.late ? 0.45 : 1,
          }}
        >
          <i style={{ width: 8, height: 8, flex: 'none', background: color(q.venue) }} />
          <span style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 6 }}>
            <span title={quoterName(q.venue)} style={CLIP}>
              {quoterName(q.venue)}
            </span>
            {!q.row.filledFull && <span style={{ color: 'var(--mut)', fontSize: 12 }}>partial</span>}
          </span>
          <span>{price.toFixed(pxDecimals(mid ?? price, pair?.stableCross))}</span>
          <span style={{ width: 52, textAlign: 'right', color: side === 'ask' ? 'var(--no)' : 'var(--ok)' }}>{bps(x)}</span>
        </button>
      ));
  const book = (
    <div style={{ borderTop: mobile ? undefined : '1px solid var(--ln)' }}>
      {sideRows('ask')}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          padding: mobile ? '0 14px' : '0 16px',
          minHeight: mobile ? 46 : 52,
          borderTop: '1px solid var(--ln)',
          borderBottom: '1px solid var(--ln)',
          background: 'var(--pn)',
        }}
      >
        <span style={{ fontSize: mobile ? 18 : 20, fontWeight: 600 }}>{midText}</span>
        <span style={{ color: 'var(--mut)' }}>
          {gap === null ? 'nobody fills both sides' : gap < 0 ? `crossed ${one(-gap)} bps` : `best to best ${one(gap)} bps`}
        </span>
      </div>
      {sideRows('bid')}
    </div>
  );

  const stats = statsOf(d, venues);
  const own = stats.find((s) => s.venue === sel?.venue);
  const refWhole = quotes.find((q) => q.venue === reference)?.row.filledFull;
  const against = (x: number | undefined): ReactNode =>
    x === undefined || sel?.venue === reference ? (
      '—'
    ) : (
      <span
        style={{
          color: !sel?.row.filledFull || !refWhole ? 'var(--mut)' : x < -0.05 ? 'var(--ok)' : x > 0.05 ? 'var(--no)' : 'var(--mut)',
        }}
      >
        {Math.abs(x) < 0.05 ? 'even' : `${one(Math.abs(x))} ${x < 0 ? 'better' : 'worse'}`}
      </span>
    );
  const selected = sel && (
    <Facts
      name={quoterName(sel.venue)}
      note={quoterKind(sel.venue)}
      color={color(sel.venue)}
      facts={[
        ['Spread', sel.bid === null || sel.ask === null ? 'one side only' : `${one(sel.ask - sel.bid)} bps`],
        ...(reference
          ? ([
              [`Buy vs ${refName}`, against(sel.row.cexAskBps)],
              [`Sell vs ${refName}`, against(sel.row.cexBidBps)],
            ] as const)
          : []),
        ['Median, 5 min', own ? `${one(own.p50)} bps` : '—'],
        [`Lag to ${refName}`, own?.lagMs === undefined ? '—' : `${Math.round(own.lagMs)} ms`],
      ]}
    />
  );

  const axis = (marks: readonly string[], padding: string) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', padding, fontSize: 12, color: 'var(--mut)' }}>
      {marks.map((t) => (
        <span key={t}>{t}</span>
      ))}
    </div>
  );

  if (mobile)
    return (
      <>
        <div style={{ display: 'flex', alignItems: 'center', padding: '0 14px', minHeight: 52, borderBottom: '1px solid var(--ln)' }}>
          <Pick
            label="Market"
            value={d.pair}
            groups={groupPairs(markets)}
            onChange={(m) => d.set('pair', m)}
            style={{ minHeight: 44, gap: 10, font: `600 20px ${GROTESK}` }}
          >
            <h1 style={{ margin: 0, font: 'inherit' }}>{d.pair}</h1>
          </Pick>
          <span style={{ marginLeft: 'auto', fontSize: 18 }}>{midText}</span>
        </div>
        {sizes}
        {chart()}
        <div style={{ borderBottom: '1px solid var(--ln)' }}>{axis(['−60s', '−30s', 'now'], `6px ${tagWidth + 12}px 8px 12px`)}</div>
        {book}
        {selected}
      </>
    );

  const curves = venues.flatMap((venue) => {
    const curve = depth?.venues.find((c) => c.venueId === venue.id);
    const points = curve?.points.filter((p) => p.notional <= 100_000) ?? [];
    return (['bidBps', 'askBps'] as const).flatMap((side) => {
      const line = points.flatMap((p) => (p[side] === undefined ? [] : [[Math.log10(p.notional / 100) / 3, p[side]] as const]));
      return line.length ? [{ venue, side, line }] : [];
    });
  });
  const deep = reach(curves.flatMap((c) => c.line.map(([, x]) => x)));
  const head: CSSProperties = { width: '17%', padding: '6px 0', fontWeight: 400, color: 'var(--mut)', borderBottom: '1px solid var(--ln)' };
  const cell: CSSProperties = { padding: 0, color: 'var(--mut)', borderBottom: '1px solid var(--ln)' };
  return (
    <div style={{ flex: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
      <aside
        aria-label="Markets"
        style={{ flex: '1 0 224px', minWidth: 0, borderRight: '1px solid var(--ln)', display: 'flex', flexDirection: 'column' }}
      >
        <Markets d={d} spreads={spreads} markets={markets} mobile={mobile} />
      </aside>
      <div style={{ flex: '999 1 640px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <section style={{ borderBottom: '1px solid var(--ln)' }}>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px 24px',
              padding: '12px 16px',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 16px' }}>
              <h1 style={{ margin: 0, font: `600 24px ${GROTESK}` }}>{d.pair}</h1>
              <span style={{ fontSize: 20 }}>{midText}</span>
              <span style={{ color: 'var(--mut)' }}>{reference ? refName : 'Reference'} mid, last 60 seconds</span>
            </div>
            {sizes}
          </div>
          {chart()}
          {axis(['−60s', '−45s', '−30s', '−15s', 'now'], `6px ${tagWidth + 16}px 8px 16px`)}
        </section>
        <section style={{ flex: 1, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(380px, 100%), 1fr))' }}>
          <div style={{ minWidth: 0, padding: '12px 16px 14px', borderRight: '1px solid var(--ln)' }}>
            <h2 style={{ ...PRO_TITLE, marginBottom: 18 }}>
              Depth <span style={{ fontWeight: 500, color: 'var(--mut)' }}>bps from mid by size</span>
            </h2>
            {curves.length ? (
              <>
                <Lines
                  label="Bid and ask of every venue against trade size"
                  lines={curves.map(({ venue, side, line }) => ({
                    key: `${venue.id}-${side}`,
                    name: quoterName(venue),
                    color: color(venue),
                    points: line,
                    strong: venue === sel?.venue,
                  }))}
                  ticks={[-deep, -deep / 2, 0, deep / 2, deep]}
                  tickText={(v) => (v ? `${v < 0 ? '−' : '+'}${+Math.abs(v).toPrecision(3)}` : '0')}
                  height={226}
                  left={44}
                  right={0}
                  size={12}
                  mark={Math.log10(size / 100) / 3}
                  clip
                />
                {axis(['$100', '$1k', '$10k', '$100k'], '14px 0 0 44px')}
              </>
            ) : (
              <p style={{ margin: 0, color: 'var(--mut)' }}>{depth ? 'No venue fills any size in full.' : 'Loading depth…'}</p>
            )}
          </div>
          <div style={{ minWidth: 0, padding: '12px 16px 14px', overflowX: 'auto' }}>
            <h2 style={{ ...PRO_TITLE, marginBottom: 6 }}>
              Spread <span style={{ fontWeight: 500, color: 'var(--mut)' }}>last 5 minutes, bps</span>
            </h2>
            {stats.length > 0 && (
              <table
                style={{
                  width: '100%',
                  minWidth: 340,
                  tableLayout: 'fixed',
                  textAlign: 'right',
                  borderCollapse: 'separate',
                  borderSpacing: 0,
                }}
              >
                <thead>
                  <tr>
                    <th scope="col" style={{ ...head, width: '36%', textAlign: 'left' }}>
                      Venue
                    </th>
                    {['p5', 'Median', 'p95', 'Lag ms'].map((t) => (
                      <th key={t} scope="col" style={{ ...head, width: '16%' }}>
                        {t}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {stats.map((s) => (
                    <tr key={s.venue.id} data-stats-venue={s.venue.id} data-stats-n={s.n}>
                      <th scope="row" style={{ ...cell, height: 35, fontWeight: 400, color: 'var(--ink)', textAlign: 'left' }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <i style={{ width: 8, height: 8, flex: 'none', background: color(s.venue) }} />
                          <span title={quoterName(s.venue)} style={CLIP}>
                            {quoterName(s.venue)}
                          </span>
                        </span>
                      </th>
                      <td style={cell}>{one(s.p5)}</td>
                      <td style={{ ...cell, color: 'var(--ink)', fontWeight: 600 }}>{one(s.p50)}</td>
                      <td style={cell}>{one(s.p95)}</td>
                      <td data-lag style={cell}>
                        {s.lagMs === undefined ? '—' : Math.round(s.lagMs)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {!stats.length && (
              <p style={{ margin: '14px 0 0', color: 'var(--mut)' }}>
                {d.quoteStats ? 'No venue quoted both sides in full at this size.' : 'Loading spreads…'}
              </p>
            )}
          </div>
        </section>
      </div>
      <aside
        aria-label="Quotes at the chosen size"
        style={{ flex: '1 0 336px', minWidth: 0, borderLeft: '1px solid var(--ln)', display: 'flex', flexDirection: 'column' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 16px', minHeight: 58 }}>
          <h2 style={PRO_TITLE}>All quotes at {sizeLabel(size)}</h2>
          <span style={{ color: 'var(--mut)' }}>price, bps</span>
        </div>
        {book}
        {selected}
      </aside>
    </div>
  );
}

export function Execution({ view }: { view: View }) {
  const d = useDashboard();
  const { mobile } = useViewport();
  const pro = view === 'pro';
  const [side, setSide] = useState<Side>('buy');
  // Standard's own size: one of the depth samples between the four sizes the service quotes.
  const [slid, setSlid] = useState(1000);
  const standardSize = statSize(slid) === d.size ? slid : d.size > 10_000 ? 10_000 : d.size;
  const wanted = pro ? d.size : statSize(standardSize);
  useEffect(() => {
    if (wanted !== d.size) d.set('size', wanted);
    // `d` is new on every update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, d.size]);

  const depth = useDepth(d.pair);
  // The board is polled, so it stands in for the first curves of the market the page opened on, and never again.
  const [opening, setOpening] = useState<string | null>(d.pair);
  if (opening && (depth || d.pair !== opening || d.conn === 'reconnecting')) setOpening(null);
  const reference = d.referenceFor(d.pair);
  const quoteMarkets = d.state?.quoteMarkets;
  const venues = useMemo(() => {
    const onchain = [...d.displayVenues, ...d.baselines].filter((v) => quoteMarkets?.[v.id]?.includes(d.pair) ?? true);
    return reference ? [...onchain, reference] : onchain;
  }, [d.displayVenues, d.baselines, quoteMarkets, d.pair, reference]);
  const listed = pro && !mobile;
  const live = useSpreads(listed);
  const board = useBoard((listed && !live) || pairOf(d.pair)?.quoteKind === 'asset' ? BOARD_POLL_MS : MARKETS_POLL_MS);
  const spreads = useMemo(() => {
    const byId = new Map(d.displayVenues.map((v) => [v.id, v]));
    return live ? liveSpreads(live, byId) : board && boardSpreads(board, byId);
  }, [live, board, d.displayVenues]);
  // The markets to choose from. Until the first answer, those a propAMM has a pool or book for.
  const registered = d.state?.markets;
  const markets = useMemo(() => {
    for (const m of spreads?.keys() ?? []) quoted.add(m);
    const found = spreads || quoted.size ? quoted : new Set(d.displayVenues.flatMap((v) => quoteMarkets?.[v.id] ?? []));
    const some = (registered ?? []).filter((m) => found.has(m) || m === d.pair);
    return some.length ? some : [d.pair];
  }, [spreads, registered, quoteMarkets, d.displayVenues, d.pair]);

  const quotes = quotesOf(venues, d.quotes?.rows ?? [], d.late, d.pair, d.size);
  const mid = (quotes[0] && rowMid(quotes[0].row)) ?? null;
  const shared: Shared = {
    d,
    depth,
    first: opening && board ? boardDepth(board, opening) : null,
    board,
    spreads,
    mobile,
    venues,
    reference,
    quotes,
    mid,
    markets,
    size: pro ? d.size : standardSize,
    setSize: (usd) => {
      if (!pro) setSlid(usd);
      d.set('size', pro ? usd : statSize(usd));
    },
  };
  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
      {pro ? <Pro {...shared} /> : <Standard {...shared} side={side} setSide={setSide} />}
    </div>
  );
}
