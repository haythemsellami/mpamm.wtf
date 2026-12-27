import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import type { LeaderboardGrouping, LeaderboardResponse, MarkoutCurvesResponse } from '@shared';
import { curveView, MIN_CURVE_FILLS, niceTicks, type VenueCurve } from '../lib/curves';
import { poolLeaderboardLabel } from '../lib/leaderboard-pool';
import { useViewport } from '../lib/viewport';
import { LB_WIN_DAYS, useDashboard } from '../store';
import { venueColor } from '../theme';
import { amount, bps, count, day, gain, money, niceMax, share, tone, usd } from './format';
import { aheadText, MOMENTS, overTime, venueSide, viaName, type Row } from './leaderboard-model';
import type { View } from './Shell';
import { cardStyle, cardTitle, Choice, CLIP, DISPLAY, Figures, GROTESK, Lines, PRO_TITLE, StandardPage, Steps, type Line } from './ui';

type Dash = ReturnType<typeof useDashboard>;
interface Shared {
  d: Dash;
  lb: LeaderboardResponse;
  mobile: boolean;
  color: (r: Pick<Row, 'venue'>) => string;
}

const swapsText = (n: number) => n.toLocaleString('en-US');

type Rank = 'pnl' | 'avg' | 'vol';
const WINDOWS = [
  ['24H', '24 hours'],
  ['7D', '7 days'],
  ['30D', '30 days'],
] as const;
const RANKS = [
  ['pnl', 'Earned'],
  ['avg', 'Per $10,000'],
  ['vol', 'Volume'],
] as const;

function Standard({ d, lb, mobile, color }: Shared) {
  const [rank, setRank] = useState<Rank>('pnl');
  const [pickId, setPick] = useState<string | null>(null);
  const rows = venueSide(lb, 'protocol', 0, d.venuesById).sort((a, b) => b[rank] - a[rank]);
  const per = lb.days === 1 ? '24 hours' : `${lb.days} days`;
  const top = rows[0] as Row | undefined;
  const pick = rows.find((r) => r.key === pickId) ?? top;
  const vol = rows.reduce((t, r) => t + r.vol, 0);
  const max = niceMax(Math.max(...rows.map((r) => Math.abs(r[rank]))));
  const card = cardStyle(mobile),
    title = cardTitle(mobile);

  const headline = !top
    ? `No trades to compare in ${per}.`
    : rank === 'vol'
      ? `${top.name} traded the most, ${usd(top.vol)} in ${per}.`
      : top[rank] <= 0
        ? `No venue came out ahead in ${per}.`
        : rank === 'pnl'
          ? `${top.name} earned the most, ${money(top.pnl)} in ${per}.`
          : `${top.name} earned the best rate, ${money(top.avg)} per $10,000.`;

  const steps = pick ? overTime(lb, 'protocol', pick.key, d.venuesById) : [];
  const later = steps[3] ?? null;
  const side = (x: number) => `${money(x)} ${x < 0 ? 'behind' : 'ahead'}`;
  const story =
    pick &&
    `It came out ${side(pick.pnl)}${
      later === null
        ? '.'
        : Math.sign(later) === Math.sign(pick.pnl)
          ? `, and was still ${side(later)} a minute later.`
          : `, but a minute later it was ${side(later)}.`
    }`;

  const race = rows
    .filter((r) => r.spark.length)
    .map((r): Line => ({
      key: r.key,
      name: r.name,
      color: color(r),
      points: r.spark.length > 1 ? r.spark.map((v, i) => [i / (r.spark.length - 1), v]) : [0, 1].map((x) => [x, r.spark[0]]),
      strong: r === pick,
    }));
  const totals = race.flatMap((l) => l.points.map(([, v]) => v));
  // The last of the traders' 50 best: a gain large enough to read, and not a freak one.
  const gains = lb.topSwaps['0']?.winners ?? [];
  const trade = gains.findLast((f) => f.market.startsWith('MON/')) ?? gains.at(-1);
  const traderGot = trade ? ((trade.markoutsBps[0] ?? 0) * trade.usd) / 1e4 : 0;
  const tradeVenue = trade && (d.venuesById[trade.venueId]?.name ?? trade.venueId);
  const left = mobile ? 56 : 66,
    right = mobile ? 112 : 152;

  return (
    <StandardPage
      mobile={mobile}
      controls={
        <>
          {!mobile && <span>Venues over</span>}
          <Choice view="standard" label="Period" options={WINDOWS} value={d.lbWin} onChange={(v) => d.set('lbWin', v)} fill={mobile} />
          {!mobile && <span>ranked by</span>}
          <Choice
            view="standard"
            label="Rank by"
            options={RANKS}
            value={rank}
            onChange={(v) => {
              setRank(v);
              setPick(null);
            }}
            fill={mobile}
          />
        </>
      }
      headline={headline}
      sub={top ? aheadText(rows, venueSide(lb, 'protocol', 4, d.venuesById)) : ''}
    >
      {pick && (
        <section style={{ display: 'flex', flexWrap: 'wrap', gap: mobile ? 16 : 24, alignItems: 'flex-start' }}>
          <div style={{ ...card, flex: mobile ? '1 1 100%' : '999 1 600px', padding: mobile ? '18px 4px 10px' : '24px 12px 14px' }}>
            <h2 style={{ ...title, margin: mobile ? '0 12px' : '0 16px' }}>
              {{ pnl: 'Who earned the most', avg: 'Who earned the best rate', vol: 'Who traded the most' }[rank]}
            </h2>
            <p style={{ margin: mobile ? '4px 12px 12px' : '4px 16px 12px', color: 'var(--mut)' }}>
              {rank === 'vol'
                ? `Dollars traded in ${per}. Select a venue to see more.`
                : `${rank === 'avg' ? 'For every $10,000 traded, ' : 'In total, '}against the market price at the moment of each trade. Select a venue to see more.`}
            </p>
            {rows.map((r, i) => {
              const x = r[rank];
              const width = Math.max(0.6, (Math.abs(x) / max) * (rank === 'vol' ? 100 : 50));
              const bar = (
                <span
                  style={{
                    position: 'relative',
                    ...(mobile ? { order: 3, flex: '1 1 100%', height: 22, marginLeft: 38 } : { flex: 1, minWidth: 60, height: 36 }),
                  }}
                >
                  <i
                    style={{
                      position: 'absolute',
                      top: 0,
                      bottom: 0,
                      width: 1,
                      left: rank === 'vol' ? 0 : '50%',
                      background: 'var(--mut)',
                    }}
                  />
                  <i
                    style={{
                      position: 'absolute',
                      top: mobile ? 5 : 10,
                      bottom: mobile ? 5 : 10,
                      left: rank === 'vol' ? 0 : `${x < 0 ? 50 - width : 50}%`,
                      width: `${width}%`,
                      background: color(r),
                    }}
                  />
                </span>
              );
              return (
                <button
                  key={r.key}
                  type="button"
                  aria-pressed={r === pick}
                  onClick={() => setPick(r.key)}
                  style={{
                    width: '100%',
                    minHeight: mobile ? 78 : 62,
                    padding: mobile ? '8px 12px' : '0 16px',
                    borderRadius: 12,
                    background: r === pick ? 'var(--bg)' : 'transparent',
                    display: 'flex',
                    flexWrap: mobile ? 'wrap' : undefined,
                    alignItems: 'center',
                    gap: mobile ? '0 12px' : 20,
                    textAlign: 'left',
                  }}
                >
                  <span style={{ flex: 'none', width: 26, font: `600 ${mobile ? 19 : 22}px ${DISPLAY}`, color: 'var(--mut)' }}>
                    {i + 1}
                  </span>
                  <span style={{ flex: mobile ? 1 : 'none', width: mobile ? undefined : 150, minWidth: 0 }}>
                    <span style={{ display: 'block', fontWeight: 600, fontSize: 17 }}>{r.name}</span>
                    <span style={{ display: 'block', color: 'var(--mut)', fontSize: 14, whiteSpace: 'nowrap' }}>
                      {swapsText(r.swaps)} trades
                    </span>
                  </span>
                  {bar}
                  <span style={{ flex: 'none', width: mobile ? undefined : 150, textAlign: 'right' }}>
                    <span style={{ display: 'block', font: `600 20px ${DISPLAY}`, color: rank === 'vol' ? 'var(--ink)' : tone(x) }}>
                      {rank === 'vol' ? usd(x) : gain(x)}
                    </span>
                    <span style={{ display: 'block', fontSize: 14, color: 'var(--mut)', whiteSpace: 'nowrap' }}>
                      {rank === 'pnl'
                        ? `${gain(r.avg)} per $10,000`
                        : rank === 'avg'
                          ? `${gain(r.pnl)} in total`
                          : `${share(r.vol / vol)} of volume`}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          <div style={{ ...card, flex: mobile ? '1 1 100%' : '1 1 400px' }}>
            <h2 style={{ ...title, display: 'flex', alignItems: 'center', gap: 12 }}>
              <i style={{ width: 16, height: 16, borderRadius: '50%', background: color(pick) }} />
              {pick.name}
            </h2>
            <p aria-live="polite" style={{ margin: '10px 0 18px', fontSize: 18, lineHeight: 1.45 }}>
              {story}
            </p>
            <Steps steps={MOMENTS.map((m, i) => ({ label: m.text, value: steps[i] }))} height={210} size={14} gap={10} />
            <div style={{ height: 18 }} />
            {[
              ['Volume', `${usd(pick.vol)}, ${share(pick.vol / vol)} of all`],
              ['Average, per $10,000', gain(pick.avg)],
              ['Typical trade, per $10,000', gain(pick.p50)],
            ].map(([k, v]) => (
              <div
                key={k}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 12,
                  minHeight: 46,
                  borderTop: '1px solid var(--ln)',
                }}
              >
                <span style={{ color: 'var(--mut)' }}>{k}</span>
                <span style={{ fontWeight: 600, textAlign: 'right' }}>{v}</span>
              </div>
            ))}
          </div>
        </section>
      )}
      <section style={{ display: 'flex', flexWrap: 'wrap', gap: mobile ? 16 : 24, alignItems: 'stretch' }}>
        {race.length > 0 && (
          <div style={{ ...card, flex: mobile ? '1 1 100%' : '999 1 600px' }}>
            <h2 style={title}>How they got there</h2>
            <p style={{ margin: '4px 0 18px', color: 'var(--mut)' }}>Running total from each venue’s first trade to its last</p>
            <Lines
              label="Running total earned by each venue"
              lines={race}
              ticks={niceTicks(Math.min(...totals), Math.max(...totals), 4)}
              tickText={(v) => (v === 0 ? '$0' : `${v < 0 ? '−' : ''}${money(v).replace('.00', '')}`)}
              height={mobile ? 260 : 300}
              left={left}
              right={right}
              size={14}
              gap={mobile ? 8 : 7}
            />
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                margin: `12px ${right}px 0 ${left}px`,
                fontSize: 14,
                color: 'var(--mut)',
              }}
            >
              <span>First trade</span>
              <span>Last trade</span>
            </div>
          </div>
        )}
        {trade && (
          <div style={{ ...card, flex: mobile ? '1 1 100%' : '1 1 400px' }}>
            <h2 style={title}>Two sides of one trade</h2>
            <p style={{ margin: '10px 0 16px', fontSize: 18, lineHeight: 1.45 }}>
              A trader {trade.side === 'buy' ? 'bought' : 'sold'} {amount(trade.baseAmount)} {trade.market.split('/')[0]} for{' '}
              {money(trade.usd)} on {tradeVenue}.
            </p>
            <div style={{ display: 'flex', gap: 12 }}>
              {(
                [
                  ['The trader', traderGot],
                  [tradeVenue, -traderGot],
                ] as const
              ).map(([who, x]) => (
                <div key={who} style={{ flex: '1 1 0', minWidth: 0, borderRadius: 14, background: 'var(--bg)', padding: '14px 16px' }}>
                  <div style={{ color: 'var(--mut)' }}>{who}</div>
                  <div style={{ font: `700 ${mobile ? 22 : 26}px ${DISPLAY}`, color: tone(x) }}>{gain(x)}</div>
                </div>
              ))}
            </div>
            <p style={{ margin: '16px 0 0', color: 'var(--mut)', lineHeight: 1.5 }}>
              What a trader gains against the market price, the venue gives up. This page shows the venue’s side, so a plus is good for the
              venue. Markouts shows the trader’s side.
            </p>
          </div>
        )}
      </section>
      <p style={{ margin: 0, color: 'var(--mut)', lineHeight: 1.5 }}>
        This isn’t profit: gas and hedging aren’t counted. The market price is Bybit’s for MON, Binance’s for BTC and ETH, and Kraken’s for
        stock tokens. Trades with no market price to compare are left out.
      </p>
    </StandardPage>
  );
}

const GROUPS = [
  { id: 'PROTOCOL', grouping: 'protocol', text: 'Venue' },
  { id: 'POOL', grouping: 'pool', text: 'Pool' },
  { id: 'TO ADDRESS', grouping: 'to', text: 'Sent to' },
  { id: 'CATEGORY', grouping: 'category', text: 'Came via' },
] as const satisfies readonly { id: string; grouping: LeaderboardGrouping; text: string }[];

type Sort = 'vol' | 'swaps' | 'p50' | 'avg' | 'pnl';
const NO_FILTER = { flow: 'ALL', route: 'ALL', entry: 'ALL' };

/** A row's percentiles on the shared scale: a line from P5 to P95, a box from P25 to P75, a mark at the median. */
function Box({ r, reach, color }: { r: Row; reach: number; color: string }) {
  const at = (v: number) => Math.max(0, Math.min(100, 50 + (v / reach) * 50));
  const part = (from: number, to: number, height: number, min: number): CSSProperties => ({
    position: 'absolute',
    top: 9 - height / 2,
    height,
    left: `${at(from)}%`,
    width: `${Math.max(min, at(to) - at(from))}%`,
    background: color,
  });
  return (
    <span style={{ display: 'block', position: 'relative', height: 18 }}>
      <i style={{ position: 'absolute', left: '50%', top: 0, width: 1, height: 18, background: 'var(--mut)' }} />
      <i style={part(r.p5, r.p95, 2, 0)} />
      <i style={part(r.p25, r.p75, 12, 1)} />
      <i
        style={{ position: 'absolute', top: 1, height: 16, width: 3, marginLeft: -1.5, left: `${at(r.p50)}%`, background: 'var(--ink)' }}
      />
    </span>
  );
}

const Name = ({ r }: { r: Row }) => (
  <>
    <span style={CLIP}>{r.name}</span>
    {r.pool && <span style={{ flex: 'none' }}>{r.pool}</span>}
  </>
);

function Spark({ values, color }: { values: readonly number[]; color: string }) {
  const lo = Math.min(0, ...values),
    hi = Math.max(0, ...values);
  const d = values.map(
    (v, i) => `${((i / Math.max(1, values.length - 1)) * 90).toFixed(1)} ${(22 - ((v - lo) / (hi - lo || 1)) * 20).toFixed(1)}`,
  );
  return (
    <svg viewBox="0 0 90 24" preserveAspectRatio="none" width="100%" height="22" aria-hidden="true" style={{ display: 'block' }}>
      {d.length > 1 && <path d={`M${d.join('L')}`} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />}
    </svg>
  );
}

function Filter<T extends string>({
  title,
  options,
  value,
  onChange,
  mobile,
  columns = 2,
}: {
  title: string;
  options: readonly (readonly [T, string])[];
  value: string;
  onChange: (v: T) => void;
  mobile: boolean;
  columns?: number;
}) {
  return (
    <>
      <span style={{ color: 'var(--mut)', fontSize: 12, marginTop: 6 }}>{title}</span>
      <div
        role="group"
        aria-label={title}
        style={{ display: 'grid', gridTemplateColumns: `repeat(${columns}, 1fr)`, border: '1px solid var(--ln)' }}
      >
        {options.map(([v, text]) => (
          <button
            key={v}
            type="button"
            aria-pressed={v === value}
            onClick={() => onChange(v)}
            style={{
              minHeight: mobile ? 44 : 32,
              textAlign: 'center',
              background: v === value ? 'var(--ac)' : 'transparent',
              color: v === value ? 'var(--on)' : 'var(--ink)',
            }}
          >
            {text}
          </button>
        ))}
      </div>
    </>
  );
}

function AroundEachTrade({
  curves,
  focus,
  mobile,
  d,
  color,
}: {
  curves: MarkoutCurvesResponse | null;
  focus: string | null;
  mobile: boolean;
  d: Dash;
  color: Shared['color'];
}) {
  const view = curveView(
    curves,
    { flow: d.cvFlow, route: d.cvRoute, entry: d.cvEntry },
    d.displayVenues.map((v) => v.id),
  );
  const drawn = view.venues.filter((v) => v.fills >= MIN_CURVE_FILLS);
  const from = view.offsets[0] ?? -5,
    to = view.offsets[view.offsets.length - 1] ?? 15;
  const at = (s: number) => (s - from) / (to - from || 1);
  const line = (c: VenueCurve, name: string, stroke: string, dashed = false): Line => ({
    key: c.venueId,
    name,
    color: stroke,
    points: c.maker.map((v, i) => [at(view.offsets[i]), v ?? 0]),
    strong: c.venueId === focus,
    dashed,
  });
  const lines = drawn.map((c) => {
    const venue = d.venuesById[c.venueId] ?? null;
    return line(c, venue?.name ?? c.venueId, color({ venue }));
  });
  if (view.pooled && drawn.length > 1) lines.push(line(view.pooled, 'All venues', 'var(--mut)', true));
  const values = lines.flatMap((l) => l.points.map(([, v]) => v));
  const left = mobile ? 32 : 40,
    right = mobile ? 118 : 146;
  return (
    <section style={{ background: 'var(--pn)', borderTop: '1px solid var(--ln)', padding: mobile ? '14px 14px 12px' : '12px 16px 10px' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '2px 12px', marginBottom: 12 }}>
        <h2 style={PRO_TITLE}>Around each trade</h2>
        <span style={{ color: 'var(--mut)', fontSize: 12 }}>average bps, 5s before to 15s after</span>
      </div>
      <Lines
        label="Average markout by venue, from 5 seconds before to 15 seconds after each trade"
        lines={lines}
        ticks={niceTicks(Math.min(-1, ...values), Math.max(1, ...values), 5)}
        tickText={(v) => (v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0')}
        height={mobile ? 220 : 200}
        left={left}
        right={right}
        size={12}
        gap={mobile ? 8 : 9}
        mark={at(0)}
      >
        {!lines.length && (
          <p style={{ position: 'absolute', inset: 0, margin: 0, display: 'grid', placeItems: 'center', color: 'var(--mut)' }}>
            {curves ? 'Too few trades match these filters' : 'Loading…'}
          </p>
        )}
      </Lines>
      <div style={{ position: 'relative', height: 20, margin: `6px ${right}px 0 ${left}px`, fontSize: 12, color: 'var(--mut)' }}>
        {[-5, 0, 5, 10, 15].map((s) => (
          <span
            key={s}
            style={{
              position: 'absolute',
              top: 2,
              left: `${at(s) * 100}%`,
              transform: s === -5 ? undefined : s === 15 ? 'translateX(-100%)' : 'translateX(-50%)',
            }}
          >
            {s === 0 ? 'trade' : `${s > 0 ? '+' : '−'}${Math.abs(s)}s`}
          </span>
        ))}
      </div>
    </section>
  );
}

function Pro({ d, lb, mobile, color }: Shared) {
  const [sort, setSort] = useState<Sort>('pnl');
  const [key, setKey] = useState<string | null>(null);
  const moment = MOMENTS.find((m) => m.id === d.lbHz) ?? MOMENTS[0];
  const group = GROUPS.find((g) => g.id === d.lbGroup) ?? GROUPS[0];
  const rows = venueSide(lb, group.grouping, moment.index, d.venuesById).sort((a, b) => b[sort] - a[sort]);
  const sel = (rows.find((r) => r.key === key) ?? rows[0]) as Row | undefined;
  const window = lb.days === 1 ? '24H' : `${lb.days}D`;
  const curves = d.curves?.days === lb.days ? d.curves : null;
  const mix = useMemo(
    () =>
      curveView(
        curves,
        NO_FILTER,
        d.displayVenues.map((v) => v.id),
      ),
    [curves, d.displayVenues],
  );

  const venues = venueSide(lb, 'protocol', moment.index, d.venuesById);
  const total = (f: (r: Row) => number) => venues.reduce((t, r) => t + f(r), 0);
  const vol = total((r) => r.vol),
    net = total((r) => r.pnl);
  const at = `at ${moment.pro}`;
  const volume = ['Volume', usd(vol), 'with a market price'] as const,
    earned = ['Net to venues', gain(net), at] as const,
    average = ['Average', vol ? bps((net / vol) * 1e4, 2) : '—', 'bps, by size'] as const,
    ahead = ['Venues ahead', `${venues.filter((r) => r.pnl > 0).length} of ${venues.length}`, at] as const;
  const trades = ['Trades', swapsText(total((r) => r.swaps)), lb.days === 1 ? 'last 24 hours' : `last ${lb.days} days`] as const;

  // One wild row does not flatten the rest: a few whiskers may leave the scale.
  const extents = rows.flatMap((r) => [Math.abs(r.p5), Math.abs(r.p95)]).sort((a, b) => a - b);
  const reach = niceMax(Math.max(5, extents[Math.floor((extents.length - 1) * 0.7)] ?? 0));
  const spreadTitle = `Spread, ±${reach} bps`;
  const largest = rows.length === 12 && group.grouping !== 'protocol' ? ', 12 largest' : '';
  const fullName = (r: Row) =>
    group.grouping === 'pool' ? poolLeaderboardLabel({ key: r.key, venueId: r.venue?.id }, d.venuesById) : r.name;

  const heads = (sortKey: Sort, text: string, width: string) => (
    <th
      scope="col"
      aria-sort={sort === sortKey ? 'descending' : 'none'}
      style={{ width, padding: 0, fontWeight: 400, borderBottom: '1px solid var(--ln)' }}
    >
      <button
        type="button"
        onClick={() => setSort(sortKey)}
        style={{
          width: '100%',
          minHeight: 34,
          textAlign: 'right',
          whiteSpace: 'nowrap',
          color: sort === sortKey ? 'var(--ink)' : 'var(--mut)',
        }}
      >
        {text}
        {sort === sortKey && ' ↓'}
      </button>
    </th>
  );
  const plainHead: CSSProperties = { padding: 0, fontWeight: 400, color: 'var(--mut)', borderBottom: '1px solid var(--ln)' };
  const cell: CSSProperties = { padding: 0 };

  const entries = [...new Set(['MEV', 'ROUTER', 'UNKNOWN', ...mix.categories])].map((c) => [c, viaName(c)] as const);
  const filters = (
    <>
      <div style={{ borderTop: '1px solid var(--ln)', padding: '4px 14px 16px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Filter
          title="Group the table by"
          options={GROUPS.map((g) => [g.id, g.text] as const)}
          value={group.id}
          onChange={(v) => {
            d.set('lbGroup', v);
            setKey(null);
          }}
          mobile={mobile}
        />
      </div>
      <div style={{ borderTop: '1px solid var(--ln)', padding: '12px 14px 16px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <h3 style={{ margin: 0, font: `600 13px ${GROTESK}` }}>Chart filters</h3>
        <Filter
          title="Market in the seconds around"
          options={[
            ['ALL', 'All'],
            ['QUIET', 'Quiet'],
            ['MOVING', 'Moving'],
          ]}
          value={d.cvFlow}
          onChange={(v) => d.set('cvFlow', v)}
          mobile={mobile}
          columns={3}
        />
        <Filter
          title="Trade shape"
          options={[
            ['ALL', 'All'],
            ['SINGLE', 'Single'],
            ['SPLIT', 'Split'],
            ['TWO-SIDED', 'Two-sided'],
          ]}
          value={d.cvRoute}
          onChange={(v) => d.set('cvRoute', v)}
          mobile={mobile}
        />
        <Filter
          title="Came through"
          options={[['ALL', 'All'], ...entries]}
          value={d.cvEntry}
          onChange={(v) => d.set('cvEntry', v)}
          mobile={mobile}
        />
      </div>
    </>
  );
  const periodChoice = (
    <Choice
      view="pro"
      label="Period"
      options={WINDOWS.map(([w]) => [w, w] as const)}
      value={d.lbWin}
      onChange={(v) => d.set('lbWin', v)}
      fill={mobile}
    />
  );
  const momentChoice = (
    <Choice
      view="pro"
      label="Seconds after the trade"
      options={MOMENTS.map((m) => [m.id, m.pro] as const)}
      value={moment.id}
      onChange={(v) => d.set('lbHz', v)}
      fill={mobile}
    />
  );
  const none = !rows.length && (
    <p style={{ margin: 0, padding: 16, color: 'var(--mut)' }}>No trade has aged {moment.pro} in this period.</p>
  );
  const around = <AroundEachTrade curves={curves} focus={sel?.venue?.id ?? null} mobile={mobile} d={d} color={color} />;

  const flow = sel?.venue && mix.venues.find((v) => v.venueId === sel.venue?.id);
  const facts: (readonly [string, ReactNode])[] = sel
    ? [
        ['Volume', usd(sel.vol)],
        ['Trades', swapsText(sel.swaps)],
        ...(flow
          ? ([
              ['Quiet flow', share(flow.quietShare)],
              ['Two-sided flow', share(flow.twoSidedShare)],
              ['Curve coverage', share(flow.coverage)],
            ] as const)
          : []),
        ...(group.grouping === 'pool' ? [['Pool', sel.key] as const] : []),
      ]
    : [];
  const selected = sel && (
    <section style={{ background: 'var(--pn)', padding: '14px 16px 12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 12 }}>
        <i style={{ width: 10, height: 10, flex: 'none', background: color(sel) }} />
        <h2 title={fullName(sel)} style={{ display: 'flex', gap: '.5ch', minWidth: 0, margin: 0, flex: 1, font: `600 18px ${GROTESK}` }}>
          <Name r={sel} />
        </h2>
        <span style={{ color: 'var(--mut)' }}>{window}</span>
      </div>
      <Steps
        steps={overTime(lb, group.grouping, sel.key, d.venuesById).map((value, i) => ({ label: MOMENTS[i].pro, value }))}
        height={140}
        size={12}
        gap={8}
        on={MOMENTS.indexOf(moment)}
      />
      <div style={{ display: 'flex', border: '1px solid var(--ln)', margin: '12px 0 8px' }}>
        {(
          [
            ['P5', sel.p5],
            ['P25', sel.p25],
            ['Median', sel.p50],
            ['P75', sel.p75],
            ['P95', sel.p95],
          ] as const
        ).map(([k, v], i) => (
          <div key={k} style={{ flex: '1 1 0', textAlign: 'center', padding: '6px 0', borderLeft: i ? '1px solid var(--ln)' : undefined }}>
            <div style={{ fontSize: 12, color: 'var(--mut)' }}>{k}</div>
            <div>{bps(v)}</div>
          </div>
        ))}
      </div>
      {facts.map(([k, v]) => (
        <div
          key={k}
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            gap: 12,
            minHeight: 28,
            alignItems: 'center',
            borderTop: '1px solid var(--ln)',
          }}
        >
          <span style={{ color: 'var(--mut)' }}>{k}</span>
          <span>{v}</span>
        </div>
      ))}
    </section>
  );

  // The service signs for the trader: the traders' worst trades are the venues' best.
  const lists = lb.topSwaps[String(moment.index)];
  const singles = ((d.lbWinners ? lists?.losers : lists?.winners) ?? []).slice(0, 10);
  const singleTrades = (
    <section style={{ flex: 1, borderTop: '1px solid var(--ln)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 16px' }}>
        <h2 style={PRO_TITLE}>Single trades, {window}</h2>
        <Choice
          view="pro"
          label="Which trades"
          options={[
            ['best', 'Best'],
            ['worst', 'Worst'],
          ]}
          value={d.lbWinners ? 'best' : 'worst'}
          onChange={(v) => d.set('lbWinners', v === 'best')}
        />
      </div>
      <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {singles.map((f) => {
          const mk = -(f.markoutsBps[moment.index] ?? 0),
            got = (mk * f.usd) / 1e4,
            venue = d.venuesById[f.venueId] ?? null,
            when = new Date(f.ts).toISOString();
          return (
            <li
              key={f.id}
              title={`${venue?.name ?? f.venueId}, ${day(when.slice(0, 10))} ${when.slice(11, 19)} UTC, ${f.txHash}`}
              style={{ minHeight: 34, padding: '0 16px', borderTop: '1px solid var(--ln)', display: 'flex', alignItems: 'center', gap: 9 }}
            >
              <i style={{ width: 8, height: 8, flex: 'none', background: color({ venue }) }} />
              <span className="v2-hidden">{venue?.name ?? f.venueId}</span>
              <span style={{ ...CLIP, flex: 1 }}>{f.market}</span>
              <span style={{ color: 'var(--mut)', width: 56, textAlign: 'right' }}>{money(f.usd)}</span>
              <span style={{ width: 56, textAlign: 'right', color: tone(mk) }}>{bps(mk)}</span>
              <span style={{ width: 64, textAlign: 'right', fontWeight: 600, color: tone(got) }}>{gain(got)}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );

  if (mobile)
    return (
      <>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 14px',
            minHeight: 52,
            borderBottom: '1px solid var(--ln)',
          }}
        >
          <h1 style={{ margin: 0, font: `600 20px ${GROTESK}` }}>Leaderboard</h1>
          <span style={{ fontSize: 12, color: 'var(--mut)' }}>venue’s side, {moment.pro} after</span>
        </div>
        {periodChoice}
        {momentChoice}
        <details style={{ borderBottom: '1px solid var(--ln)' }}>
          <summary style={{ minHeight: 46, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 14px' }}>
            <span style={PRO_TITLE}>Group and filter</span>
            <span style={{ color: 'var(--mut)' }}>by {group.text}</span>
          </summary>
          {filters}
        </details>
        <Figures mobile items={[earned, average, volume, ahead]} />
        <section>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '14px 14px 10px' }}>
            <h2 style={PRO_TITLE}>
              By {group.text}
              {largest}
            </h2>
            <span style={{ color: 'var(--mut)', fontSize: 12 }}>{spreadTitle}</span>
          </div>
          {none}
          {rows.map((r, i) => (
            <button
              key={r.key}
              type="button"
              aria-pressed={r === sel}
              onClick={() => setKey(r.key)}
              style={{
                width: '100%',
                minHeight: 84,
                padding: '9px 14px',
                borderTop: '1px solid var(--ln)',
                background: r === sel ? 'var(--hi)' : 'transparent',
                textAlign: 'left',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'stretch',
                gap: 5,
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ color: 'var(--mut)', width: 18 }}>{i + 1}</span>
                <i style={{ width: 8, height: 8, flex: 'none', background: color(r) }} />
                <span style={{ display: 'flex', gap: '1ch', flex: 1, minWidth: 0, fontWeight: 600 }}>
                  <Name r={r} />
                </span>
                <span style={{ fontWeight: 600, color: tone(r.pnl) }}>{gain(r.pnl)}</span>
              </span>
              <Box r={r} reach={reach} color={color(r)} />
              <span style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--mut)' }}>
                <span>{usd(r.vol)}</span>
                <span>{count(r.swaps)} trades</span>
                <span>
                  median <span style={{ color: tone(r.p50) }}>{bps(r.p50)}</span>
                </span>
                <span>
                  avg <span style={{ color: tone(r.avg) }}>{bps(r.avg)}</span>
                </span>
              </span>
            </button>
          ))}
        </section>
        {selected}
        {around}
        {singleTrades}
        <p style={{ margin: 0, padding: 14, borderTop: '1px solid var(--ln)', fontSize: 12, lineHeight: 1.55, color: 'var(--mut)' }}>
          Signed for the venue: plus means the venue earned. Gas and hedging aren’t counted.
        </p>
      </>
    );

  const note: CSSProperties = {
    padding: '12px 14px',
    borderTop: '1px solid var(--ln)',
    fontSize: 12,
    color: 'var(--mut)',
    lineHeight: 1.55,
  };
  return (
    <div style={{ flex: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
      <aside
        aria-label="Grouping and filters"
        style={{ flex: '1 0 224px', borderRight: '1px solid var(--ln)', display: 'flex', flexDirection: 'column' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 14px', minHeight: 58 }}>
          <h2 style={PRO_TITLE}>Group and filter</h2>
          <button
            type="button"
            onClick={() => {
              d.set('lbGroup', 'PROTOCOL');
              d.set('cvFlow', 'ALL');
              d.set('cvRoute', 'ALL');
              d.set('cvEntry', 'ALL');
              setKey(null);
              setSort('pnl');
            }}
            style={{ minHeight: 32, padding: '0 10px', border: '1px solid var(--ln)' }}
          >
            Reset
          </button>
        </div>
        {filters}
        <div style={note}>
          Quiet: the market moved under {curves?.quietMoveBps ?? 1} bp around the trade. Two-sided: bought and sold in one transaction.
        </div>
        <div style={{ ...note, marginTop: 'auto' }}>
          Signed for the venue: plus means the venue earned. Markouts shows the trader’s side. Gas and hedging aren’t counted.
        </div>
      </aside>
      <div style={{ flex: '999 1 640px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '10px 14px',
            padding: '12px 16px',
            borderBottom: '1px solid var(--ln)',
          }}
        >
          <h1 style={{ margin: 0, font: `600 24px ${GROTESK}` }}>Leaderboard</h1>
          <span style={{ flex: 1, color: 'var(--mut)' }}>venue’s side, {moment.pro} after each trade</span>
          {momentChoice}
          {periodChoice}
        </div>
        <Figures mobile={false} items={[volume, trades, earned, average, ahead]} />
        <div style={{ flex: 1, overflowX: 'auto' }}>
          <table
            style={{
              width: '100%',
              minWidth: 820,
              tableLayout: 'fixed',
              textAlign: 'right',
              borderCollapse: 'separate',
              borderSpacing: 0,
            }}
          >
            <thead>
              <tr>
                <th scope="col" style={{ ...plainHead, width: '26%', paddingLeft: 16, textAlign: 'left' }}>
                  {group.text}
                  {largest}
                </th>
                {heads('vol', 'Volume', '9%')}
                {heads('swaps', 'Trades', '9%')}
                <th scope="col" style={{ ...plainHead, width: '21%', textAlign: 'center' }}>
                  {spreadTitle}
                </th>
                {heads('p50', 'Median', '8%')}
                {heads('avg', 'Avg', '7%')}
                {heads('pnl', 'P&L', '9%')}
                <th scope="col" style={{ ...plainHead, width: '11%', paddingRight: 16 }}>
                  Trend
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.key} style={{ background: r === sel ? 'var(--hi)' : 'transparent' }}>
                  <th scope="row" style={{ padding: 0, fontWeight: 400 }}>
                    <button
                      type="button"
                      aria-pressed={r === sel}
                      title={fullName(r)}
                      onClick={() => setKey(r.key)}
                      style={{
                        width: '100%',
                        minHeight: 34,
                        paddingLeft: 16,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 9,
                        textAlign: 'left',
                      }}
                    >
                      <span style={{ flex: 'none', width: 18, color: 'var(--mut)' }}>{i + 1}</span>
                      <i style={{ width: 8, height: 8, flex: 'none', background: color(r) }} />
                      <Name r={r} />
                    </button>
                  </th>
                  <td style={cell}>{usd(r.vol)}</td>
                  <td style={{ ...cell, color: 'var(--mut)' }}>{count(r.swaps)}</td>
                  <td style={{ padding: '0 6px 0 16px' }}>
                    <Box r={r} reach={reach} color={color(r)} />
                  </td>
                  <td style={{ ...cell, color: tone(r.p50) }}>{bps(r.p50)}</td>
                  <td style={{ ...cell, color: tone(r.avg) }}>{bps(r.avg)}</td>
                  <td style={{ ...cell, color: tone(r.pnl), fontWeight: 600 }}>{gain(r.pnl)}</td>
                  <td style={{ padding: '0 16px 0 14px' }}>
                    <Spark values={r.spark} color={color(r)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {none}
        </div>
        {around}
      </div>
      <aside
        aria-label="Selected row and top trades"
        style={{ flex: '1 0 336px', borderLeft: '1px solid var(--ln)', display: 'flex', flexDirection: 'column' }}
      >
        {selected}
        {singleTrades}
      </aside>
    </div>
  );
}

export function Leaderboard({ view }: { view: View }) {
  const d = useDashboard();
  const { mobile } = useViewport();
  if (!d.lb)
    return <p style={{ margin: 0, padding: mobile || view === 'pro' ? 16 : '28px 48px', color: 'var(--mut)' }}>Loading leaderboard…</p>;
  const shared: Shared = { d, lb: d.lb, mobile, color: ({ venue }) => (venue ? venueColor(venue, d.theme) : 'var(--mut)') };
  // Until the chosen period arrives the page shows the one before, under its own name.
  const busy = d.lb.days !== LB_WIN_DAYS[d.lbWin];
  return (
    <div
      aria-busy={busy}
      style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        opacity: busy ? 0.5 : 1,
        transition: busy ? 'opacity .1s .2s' : undefined,
      }}
    >
      {view === 'pro' ? <Pro {...shared} /> : <Standard {...shared} />}
    </div>
  );
}
