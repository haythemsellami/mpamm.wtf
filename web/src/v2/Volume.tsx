import { useMemo, useState, type CSSProperties } from 'react';
import type { VenueMeta } from '@shared';
import { useViewport } from '../lib/viewport';
import type { Bucket } from '../lib/volume-buckets';
import { useDashboard } from '../store';
import { venueColor } from '../theme';
import { change, count, day, local, niceMax, share, usd, usdAxis } from './format';
import type { View } from './Shell';
import { AxisY, cardStyle, cardTitle, Choice, CLIP, DISPLAY, Facts, Figures, GROTESK, PRO_TITLE, StandardPage } from './ui';
import {
  bucketLabel,
  bucketTicks,
  volumeModel,
  type Gran,
  type Period,
  type Tick,
  type VenueTotals,
  type VolumeModel,
} from './volume-model';

const HALVES =
  'linear-gradient(var(--ln), var(--ln)) 0 0 / 100% 1px no-repeat, linear-gradient(var(--ln), var(--ln)) 0 50% / 100% 1px no-repeat';
const PERIODS = [
  [7, '7 days'],
  [30, '30 days'],
  [90, '90 days'],
  [0, 'All time'],
] as const;
const PERIODS_PRO = [
  [7, '7D'],
  [30, '30D'],
  [90, '90D'],
  [0, 'All'],
] as const;

const mon = (x: number, approx: boolean) => `${approx ? '≈' : ''}${count(x)} MON`;
const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

/** When a new UTC day starts, on the viewer's clock. */
const dayStart = (m: VolumeModel) => local(Date.parse(m.all[m.all.length - 1].utcDay)).slice(11, 16);

/** Stacked bars, the unfinished one paler. With `onPick` each is a button, and the picked one stays lit. */
function Bars({
  buckets,
  gran,
  venues,
  value,
  unit,
  max,
  gap,
  color,
  picked,
  onPick,
}: {
  buckets: readonly Bucket[];
  gran: Gran;
  venues: readonly VenueMeta[];
  value: (b: Bucket, v: VenueMeta) => number;
  unit: (total: number, b: Bucket) => string;
  max: number;
  gap: number;
  color: (v: VenueMeta) => string;
  picked: string | null;
  onPick?: (iso0: string) => void;
}) {
  return (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'stretch', gap }}>
      {buckets.map((b) => {
        const parts = venues.map((v) => [v, value(b, v)] as const).filter(([, x]) => x > 0);
        const label = `${bucketLabel(b, gran)}, ${unit(sum(parts.map(([, x]) => x)), b)}`;
        const style: CSSProperties = {
          flex: '1 1 0',
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column-reverse',
          opacity: picked !== null && picked !== b.iso0 ? 0.35 : b.partial ? 0.6 : 1,
        };
        const segments = parts.map(([v, x]) => (
          <i key={v.id} style={{ display: 'block', flex: 'none', width: '100%', height: `${(x / max) * 100}%`, background: color(v) }} />
        ));
        return onPick ? (
          <button
            key={b.iso0}
            type="button"
            aria-label={label}
            title={label}
            aria-pressed={picked === b.iso0}
            onClick={() => onPick(b.iso0)}
            style={style}
          >
            {segments}
          </button>
        ) : (
          <div key={b.iso0} title={label} style={style}>
            {segments}
          </div>
        );
      })}
    </div>
  );
}

function Ticks({ ticks, left, size }: { ticks: readonly Tick[]; left: number; size: number }) {
  return (
    <div style={{ position: 'relative', height: size === 14 ? 26 : 24, marginLeft: left, color: 'var(--mut)', fontSize: size }}>
      {ticks.map((t) => (
        <span key={t.at} style={{ position: 'absolute', top: size === 14 ? 7 : 5, left: t.at, transform: t.shift, whiteSpace: 'nowrap' }}>
          {t.text}
        </span>
      ))}
    </div>
  );
}

/** Stacked areas over the buckets; `value` is each venue's part of 1. */
function Areas({
  n,
  venues,
  value,
  color,
  label,
}: {
  n: number;
  venues: readonly VenueMeta[];
  value: (v: VenueMeta, i: number) => number;
  color: (v: VenueMeta) => string;
  label: string;
}) {
  const low = new Array<number>(n).fill(0);
  // One bucket is drawn as a band across the plot, not as a line of no width.
  const at = n < 2 ? [0, 0] : low.map((_, i) => i);
  const line = (ys: readonly number[]) => at.map((i, k) => `${((k / (at.length - 1)) * 100).toFixed(2)} ${(100 - ys[i] * 100).toFixed(2)}`);
  return (
    <svg
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      width="100%"
      height="100%"
      role="img"
      aria-label={label}
      style={{ position: 'absolute', inset: 0, display: 'block' }}
    >
      {venues.map((v) => {
        const bottom = line(low);
        low.forEach((y, i) => (low[i] = y + value(v, i)));
        return <path key={v.id} d={`M${line(low).join('L')}L${bottom.reverse().join('L')}Z`} fill={color(v)} />;
      })}
    </svg>
  );
}

interface Shared {
  m: VolumeModel;
  mobile: boolean;
  period: Period;
  setPeriod: (p: Period) => void;
  color: (v: VenueMeta) => string;
  exactFrom: string | undefined;
  /** False until gas arrives, apart from volume: until then no figure of it is zero. */
  gasLoaded: boolean;
}

function Standard({ m, mobile, period, setPeriod, color, exactFrom, gasLoaded }: Shared) {
  const [pick, setPick] = useState<string | null>(null);
  const gran: Gran = period ? 'D' : 'M';
  const buckets = m.buckets(gran);
  const picked = buckets.find((b) => b.iso0 === pick) ?? null;
  const per = period ? `${period} days` : 'all time';
  const total = sum(m.ranked.map((x) => x.usd));
  const venues = m.ranked.filter((x) => x.usd > 0).map((x) => x.venue);
  const rows = (picked ? m.totals(picked.days) : m.ranked).filter((x) => x.usd > 0);
  const shown = sum(rows.map((x) => x.usd));
  const max = niceMax(Math.max(...buckets.map((b) => m.sumUsd(b.days))));
  const first = m.all[0].utcDay,
    from = m.days[0].utcDay;
  const gas = m.ranked.filter((x) => x.gas > 0).sort((a, b) => b.gas - a.gas);

  const change0 = m.prior ? change(m.sumUsd(m.full), m.sumUsd(m.prior)) : '';
  const lead = m.ranked[0];
  const sub = [
    period
      ? change0 && `${change0[0].toUpperCase()}${change0.slice(1)} on the ${period - 1} days before, counting full days.`
      : `Since ${day(first, true)}.`,
    total > 0 && `${lead.venue.name} handled ${share(lead.usd / total)} of it.`,
  ];

  let run = 0;
  const running = m.all.map((x) => (run += m.sumUsd([x])));
  const points = running
    .map((y, i) => `${((i / Math.max(1, running.length - 1)) * 600).toFixed(1)} ${(196 - (y / (run || 1)) * 190).toFixed(1)}`)
    .join('L');
  const gutter = mobile ? 48 : 56;
  const card = cardStyle(mobile),
    title = cardTitle(mobile);

  return (
    <StandardPage
      mobile={mobile}
      controls={
        <>
          {!mobile && <span>Volume over</span>}
          <Choice
            view="standard"
            label="Period"
            options={PERIODS}
            value={period}
            onChange={(p) => {
              setPeriod(p);
              setPick(null);
            }}
            fill={mobile}
          />
        </>
      }
      headline={period ? `propAMMs traded ${usd(total)} in ${per}.` : `propAMMs have traded ${usd(total)} on Monad.`}
      sub={sub.filter(Boolean).join(' ')}
    >
      <section style={{ display: 'flex', flexWrap: 'wrap', gap: mobile ? 16 : 24, alignItems: 'stretch' }}>
        <div style={{ ...card, flex: mobile ? '1 1 100%' : '999 1 600px', display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '4px 20px' }}>
            <h2 style={title}>{period ? 'Traded each day' : 'Traded each month'}</h2>
            <span style={{ color: 'var(--mut)' }}>{day(from, true)} to now, in UTC days</span>
          </div>
          <div style={{ flex: 1, display: 'flex', minHeight: mobile ? 230 : 340, marginTop: mobile ? 14 : 20 }}>
            <AxisY labels={[usdAxis(max), usdAxis(max / 2), '$0']} width={gutter} size={14} />
            <div style={{ flex: 1, minWidth: 0, position: 'relative', borderBottom: '1px solid var(--mut)', background: HALVES }}>
              <Bars
                buckets={buckets}
                gran={gran}
                venues={venues}
                value={(b, v) => m.usdOf(b.days, v.id)}
                unit={usd}
                max={max}
                gap={buckets.length > 60 ? 1 : buckets.length > 20 ? 4 : 10}
                color={color}
                picked={picked?.iso0 ?? null}
                onPick={(iso0) => setPick(iso0 === pick ? null : iso0)}
              />
            </div>
          </div>
          <Ticks ticks={bucketTicks(buckets, gran, mobile ? 3 : 5)} left={gutter} size={14} />
          <div style={{ margin: mobile ? '16px 0 0' : `20px 0 0 ${gutter}px`, fontWeight: 600 }}>
            {picked ? `Share, ${bucketLabel(picked, gran)}` : `Share of the ${period ? per : 'total'}`}
          </div>
          <div style={{ display: 'flex', gap: 3, margin: mobile ? '8px 0 0' : `8px 0 0 ${gutter}px` }}>
            {rows.map((x) => (
              <div key={x.venue.id} title={x.venue.name} style={{ flex: `${x.usd / shown} 1 0`, minWidth: 2 }}>
                <div style={{ height: 14, background: color(x.venue), borderRadius: 3 }} />
                {/* a name that doesn't fit wraps under the first line, which is all that shows */}
                <div style={{ display: 'flex', flexWrap: 'wrap', height: 20, marginTop: 5, overflow: 'hidden', fontSize: 14 }}>
                  <i style={{ width: 1, height: 20 }} />
                  <span style={{ whiteSpace: 'nowrap' }}>{x.venue.name}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
        <div style={{ ...card, flex: mobile ? '1 1 100%' : '1 1 400px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, minHeight: 30 }}>
            <h2 style={title}>{picked ? bucketLabel(picked, gran) : 'Who handled it'}</h2>
            {picked && (
              <button
                type="button"
                onClick={() => setPick(null)}
                style={{ minHeight: 40, margin: '-6px 0', padding: '0 16px', border: '1px solid var(--mut)', borderRadius: 20 }}
              >
                Show {per}
              </button>
            )}
          </div>
          <p style={{ margin: '0 0 12px', color: 'var(--mut)' }}>
            {picked ? `${usd(shown)} in total` : `Select a bar to see one ${period ? 'day' : 'month'}`}
          </p>
          <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {rows.map((x) => {
              return (
                <li
                  key={x.venue.id}
                  style={{ display: 'flex', alignItems: 'center', gap: 14, minHeight: 58, borderTop: '1px solid var(--ln)' }}
                >
                  <i style={{ flex: 'none', width: 14, height: 14, borderRadius: '50%', background: color(x.venue) }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 17 }}>{x.venue.name}</div>
                    <div style={{ color: 'var(--mut)', fontSize: 14 }}>
                      {x.swaps === null ? 'swaps not counted' : `${count(x.swaps)} swaps`}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ font: `600 20px ${DISPLAY}` }}>{usd(x.usd)}</div>
                    <div style={{ fontSize: 14, color: 'var(--mut)' }}>
                      {[share(x.usd / shown), !picked && x.before !== null && change(x.full, x.before)].filter(Boolean).join(', ')}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      </section>
      <section
        style={{
          display: 'grid',
          gridTemplateColumns: `repeat(auto-fit, minmax(min(${mobile ? 300 : 480}px, 100%), 1fr))`,
          gap: mobile ? 16 : 24,
        }}
      >
        <div style={{ ...card, padding: mobile ? '18px 16px' : '24px 28px 18px', display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
            <h2 style={title}>Total to date</h2>
            <span style={{ font: `700 28px ${DISPLAY}` }}>{usd(run)}</span>
          </div>
          <div style={{ flex: 1, minHeight: 200, marginTop: 14, position: 'relative' }}>
            <svg
              viewBox="0 0 600 200"
              preserveAspectRatio="none"
              width="100%"
              height="100%"
              role="img"
              aria-label="Total volume to date, day by day"
              style={{ position: 'absolute', inset: 0, display: 'block' }}
            >
              <path d={`M${points}L600 200L0 200Z`} fill="var(--ac)" opacity="0.14" />
              <path d={`M${points}`} fill="none" stroke="var(--ac)" strokeWidth="3" vectorEffect="non-scaling-stroke" />
            </svg>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 8, fontSize: 14, color: 'var(--mut)' }}>
            <span>{day(first, true)}</span>
            <span>now</span>
          </div>
        </div>
        <div style={{ ...card, padding: mobile ? '18px 16px' : '24px 28px 18px' }}>
          <h2 style={{ ...title, marginBottom: 10 }}>Gas spent updating quotes, {per}</h2>
          {!gasLoaded && <p style={{ margin: 0, color: 'var(--mut)' }}>Loading…</p>}
          <div style={{ display: 'grid', gridTemplateColumns: 'fit-content(40%) 1fr max-content', alignItems: 'center', columnGap: 14 }}>
            {gas.map((x) => (
              <div key={x.venue.id} style={{ display: 'contents' }}>
                <span title={x.venue.name} style={{ ...CLIP, lineHeight: '32px' }}>
                  {x.venue.name}
                </span>
                <i
                  style={{
                    height: 12,
                    borderRadius: 6,
                    minWidth: 6,
                    width: `${Math.max(0.6, (x.gas / gas[0].gas) * 100)}%`,
                    background: color(x.venue),
                  }}
                />
                <span style={{ textAlign: 'right' }}>{mon(x.gas, x.gasApprox)}</span>
              </div>
            ))}
          </div>
        </div>
      </section>
      <p style={{ margin: 0, color: 'var(--mut)' }}>
        Volume is the dollar value of each completed swap.
        {` Days run on UTC: a new one starts at ${dayStart(m)} your time.`}
        {m.today && ` The last bar is paler because its day isn’t over: ${usd(m.sumUsd([m.today]))} so far.`}
        {gas.some((x) => x.gasApprox) &&
          ` ≈ marks gas that was partly estimated${exactFrom && from < exactFrom ? `, before ${day(exactFrom, true)}` : ''}.`}
      </p>
    </StandardPage>
  );
}

function Pro({ m, mobile, period, setPeriod, color, exactFrom, gasLoaded }: Shared) {
  const [granPick, setGran] = useState<Gran | null>(null);
  const [cumulative, setCumulative] = useState(false);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [pick, setPick] = useState<string | null>(null);
  const [venueId, setVenueId] = useState<string | null>(null);

  const gran = granPick ?? (period ? 'D' : 'W');
  const buckets = m.buckets(gran);
  const picked = buckets.find((b) => b.iso0 === pick) ?? null;
  const lit = picked?.iso0 ?? null;
  const visible = m.ranked.filter((x) => !hidden.has(x.venue.id));
  const venues = visible.filter((x) => x.usd > 0).map((x) => x.venue);
  const gasVenues = visible.filter((x) => x.gas > 0).map((x) => x.venue);
  const usdIn = (b: Bucket, v: VenueMeta) => m.usdOf(b.days, v.id);
  const gasIn = (b: Bucket, v: VenueMeta) => m.gasOf(b.days, v.id);
  const totals = buckets.map((b) => sum(venues.map((v) => usdIn(b, v))));
  const gasMax = niceMax(Math.max(...buckets.map((b) => sum(gasVenues.map((v) => gasIn(b, v))))));
  const grand = sum(totals);
  const max = niceMax(cumulative ? grand : Math.max(...totals));
  const gap = buckets.length > 60 ? 1 : 3;

  const running = new Map(
    venues.map((v) => {
      let t = 0;
      return [v.id, buckets.map((b) => (t += usdIn(b, v)))];
    }),
  );
  const rows = (picked ? m.totals(picked.days) : m.ranked).filter((x) => x.usd > 0);
  const shown = sum(rows.map((x) => x.usd));
  const focus: VenueTotals = m.ranked.find((x) => x.venue.id === (venueId ?? rows[0]?.venue.id)) ?? m.ranked[0];

  const first = m.all[0].utcDay,
    from = m.days[0].utcDay;
  const everyone = m.ranked.map((x) => x.venue);
  const week = m.sumUsd(m.all.slice(-7)),
    weekBefore = m.closed.length >= 12 ? change(m.sumUsd(m.closed.slice(-6)), m.sumUsd(m.closed.slice(-12, -6))) : '';
  const peak = m.peak(everyone),
    focusPeak = m.peak([focus.venue]);
  const periodText = period ? `${period}D` : 'All time';
  const gasDays = picked ? picked.days : m.days;
  const gasApprox = gasVenues.some((v) => m.approx(gasDays, v.id));

  // All history in at most 100 columns, each its days' average.
  const columns = Math.min(100, m.all.length);
  const overview = Array.from({ length: columns }, (_, i) => {
    const a = Math.floor((i * m.all.length) / columns),
      z = Math.floor(((i + 1) * m.all.length) / columns);
    return { usd: m.sumUsd(m.all.slice(a, z)) / (z - a), on: m.all[z - 1].utcDay >= from };
  });
  const overviewMax = Math.max(...overview.map((x) => x.usd)) || 1;

  const small: CSSProperties = { border: '1px solid var(--ln)', minHeight: mobile ? 44 : 32, padding: '0 10px' };
  const head: CSSProperties = { padding: '8px 0', fontWeight: 400, color: 'var(--mut)', borderBottom: '1px solid var(--ln)' };
  const foot: CSSProperties = { padding: 0, borderTop: '1px solid var(--ln)', borderBottom: '1px solid var(--ln)' };

  const periodChoice = (
    <Choice
      view="pro"
      label="Period"
      options={PERIODS_PRO}
      value={period}
      onChange={(p) => {
        setPeriod(p);
        setGran(null);
        setPick(null);
      }}
      fill={mobile}
    />
  );
  const figures = (
    <Figures
      mobile={mobile}
      items={[
        ['All time', usd(m.sumUsd(m.all)), `since ${day(first, true)}`],
        ['Last 7 days', usd(week), weekBefore && `${weekBefore}, full days`],
        ...(mobile
          ? []
          : ([['Swaps, all time', count(sum(everyone.map((v) => m.swapsOf(m.all, v.id)))), 'indexed']] as [string, string, string][])),
        ['Peak day', usd(peak.usd), peak.utcDay && day(peak.utcDay, true)],
        ['Today, UTC', usd(m.today ? m.sumUsd([m.today]) : 0), `since ${dayStart(m)} local`],
      ]}
    />
  );
  const chart = (
    <section style={{ background: 'var(--pn)', borderBottom: '1px solid var(--ln)', padding: mobile ? '12px 14px' : '10px 16px 12px' }}>
      <div role="group" aria-label="Chart" style={{ display: 'flex', gap: mobile ? 8 : 18, marginBottom: 10 }}>
        {[false, true].map((cum) => (
          <button
            key={String(cum)}
            type="button"
            aria-pressed={cum === cumulative}
            onClick={() => setCumulative(cum)}
            style={{
              ...small,
              padding: mobile ? '0 14px' : '0 10px',
              background: cum === cumulative ? 'var(--ac)' : 'transparent',
              color: cum === cumulative ? 'var(--on)' : 'var(--ink)',
            }}
          >
            {cum ? 'Cumulative' : `Per ${{ D: 'day', W: 'week', M: 'month' }[gran]}`}
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', height: mobile ? 240 : 300 }}>
        <AxisY labels={[usdAxis(max), usdAxis(max / 2), '$0']} width={54} size={12} />
        <div style={{ flex: 1, minWidth: 0, position: 'relative', borderBottom: '1px solid var(--mut)', background: HALVES }}>
          {cumulative ? (
            <Areas
              n={buckets.length}
              venues={venues}
              value={(v, i) => running.get(v.id)![i] / max}
              color={color}
              label="Cumulative volume by venue"
            />
          ) : (
            <Bars
              buckets={buckets}
              gran={gran}
              venues={venues}
              value={usdIn}
              unit={usd}
              max={max}
              gap={gap}
              color={color}
              picked={lit}
              onPick={(iso0) => setPick(iso0 === pick ? null : iso0)}
            />
          )}
        </div>
      </div>
      <Ticks ticks={bucketTicks(buckets, gran, mobile ? 3 : 6)} left={54} size={12} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 6, fontSize: 12, color: 'var(--mut)' }}>
        <span>{day(first, true)}</span>
        <div
          role="img"
          aria-label="All history, with the chosen period highlighted"
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            alignItems: 'flex-end',
            gap: 1,
            height: 32,
            border: '1px solid var(--ln)',
            padding: '3px 3px 0',
          }}
        >
          {overview.map((x, i) => (
            <i
              key={i}
              style={{
                flex: '1 1 0',
                height: `${Math.max(3, (x.usd / overviewMax) * 100)}%`,
                background: x.on ? 'var(--ac)' : 'var(--mut)',
                opacity: x.on ? 1 : 0.45,
              }}
            />
          ))}
        </div>
        <span>now</span>
      </div>
    </section>
  );
  const plot: CSSProperties = mobile ? { height: 170, display: 'flex' } : { flex: 1, minHeight: 190, display: 'flex' };
  const secondary = (
    <section
      style={{
        flex: 1,
        display: 'grid',
        gridTemplateColumns: mobile ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(min(380px, 100%), 1fr))',
      }}
    >
      <div
        style={{
          padding: '12px 16px 14px',
          [mobile ? 'borderBottom' : 'borderRight']: '1px solid var(--ln)',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <h2 style={{ ...PRO_TITLE, marginBottom: 10 }}>{hidden.size ? 'Share of shown venues' : 'Market share'}</h2>
        <div style={plot}>
          <AxisY labels={['100%', '50%', '0%']} width={42} size={12} />
          <div style={{ flex: 1, minWidth: 0, position: 'relative' }}>
            <Areas
              n={buckets.length}
              venues={venues}
              value={(v, i) => (totals[i] ? usdIn(buckets[i], v) / totals[i] : 0)}
              color={color}
              label="Share of volume by venue over time"
            />
          </div>
        </div>
      </div>
      <div style={{ padding: '12px 16px 14px', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 10 }}>
          <h2 style={PRO_TITLE}>
            Quote update gas{' '}
            <span style={{ fontWeight: 500, color: 'var(--mut)' }}>
              MON{exactFrom && from < exactFrom && `, ≈ before ${day(exactFrom)}`}
            </span>
          </h2>
          <span style={{ whiteSpace: 'nowrap' }}>
            {gasLoaded ? mon(sum(gasVenues.map((v) => m.gasOf(gasDays, v.id))), gasApprox) : '—'}
          </span>
        </div>
        <div style={plot}>
          <AxisY labels={[count(gasMax), count(gasMax / 2), '0']} width={46} size={12} />
          <div
            role="img"
            aria-label="Gas spent on quote updates by venue over time"
            style={{ flex: 1, minWidth: 0, position: 'relative', borderBottom: '1px solid var(--mut)' }}
          >
            <Bars
              buckets={buckets}
              gran={gran}
              venues={gasVenues}
              value={gasIn}
              unit={(x, b) =>
                mon(
                  x,
                  gasVenues.some((v) => m.approx(b.days, v.id)),
                )
              }
              max={gasMax}
              gap={gap}
              color={color}
              picked={lit}
            />
          </div>
        </div>
      </div>
    </section>
  );
  const rowBg = (x: VenueTotals) => (x.venue === focus.venue ? 'var(--hi)' : 'transparent');
  const breakdown = (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '0 16px', minHeight: 58 }}>
        <h2 style={PRO_TITLE}>{picked ? bucketLabel(picked, gran) : period ? `Last ${period} days` : 'All time'}</h2>
        {picked && (
          <button type="button" onClick={() => setPick(null)} style={small}>
            Show {periodText}
          </button>
        )}
      </div>
      <table
        style={{
          width: '100%',
          tableLayout: 'fixed',
          textAlign: 'right',
          borderCollapse: 'separate',
          borderSpacing: 0,
          borderTop: '1px solid var(--ln)',
        }}
      >
        <thead>
          <tr>
            <th scope="col" style={{ ...head, width: '49%', paddingLeft: 16, textAlign: 'left' }}>
              Venue
            </th>
            <th scope="col" style={{ ...head, width: '16%' }}>
              Volume
            </th>
            <th scope="col" style={{ ...head, width: '15.5%' }}>
              Share
            </th>
            <th scope="col" style={{ ...head, width: '19.5%', paddingRight: 16 }}>
              Swaps
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((x) => (
            <tr key={x.venue.id} style={{ background: rowBg(x) }}>
              <th scope="row" style={{ padding: 0, fontWeight: 400 }}>
                <button
                  type="button"
                  aria-pressed={x.venue === focus.venue}
                  title={x.venue.name}
                  onClick={() => setVenueId(x.venue.id)}
                  style={{
                    width: '100%',
                    minHeight: mobile ? 44 : 34,
                    paddingLeft: 16,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 9,
                    textAlign: 'left',
                  }}
                >
                  <i style={{ width: 8, height: 8, flex: 'none', background: color(x.venue) }} />
                  <span style={CLIP}>{x.venue.name}</span>
                </button>
              </th>
              <td style={{ padding: 0 }}>{usd(x.usd)}</td>
              <td style={{ padding: 0 }}>{x.usd / shown < 0.0005 ? '<0.1%' : `${((x.usd / shown) * 100).toFixed(1)}%`}</td>
              <td style={{ padding: '0 16px 0 0', color: 'var(--mut)' }}>{x.swaps === null ? '—' : count(x.swaps)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" style={{ ...foot, padding: '10px 0 10px 16px', fontWeight: 600, textAlign: 'left' }}>
              Total
            </th>
            <td style={{ ...foot, fontWeight: 600 }}>{usd(shown)}</td>
            <td style={foot}>{shown ? '100%' : '—'}</td>
            <td style={{ ...foot, paddingRight: 16, color: 'var(--mut)' }}>
              {rows.some((x) => x.swaps === null) ? '—' : count(sum(rows.map((x) => x.swaps ?? 0)))}
            </td>
          </tr>
        </tfoot>
      </table>
      <Facts
        name={focus.venue.name}
        color={color(focus.venue)}
        facts={[
          ['First active', focus.venue.sinceUtc ? day(focus.venue.sinceUtc, true) : '—'],
          ['All-time volume', usd(m.usdOf(m.all, focus.venue.id))],
          ['Peak day', focusPeak.utcDay ? `${usd(focusPeak.usd)}, ${day(focusPeak.utcDay)}` : '—'],
          [`Quote gas, ${period ? `${period}D` : 'all'}`, !gasLoaded ? '—' : focus.gas ? mon(focus.gas, focus.gasApprox) : 'none paid'],
          ['Volume per MON of gas', focus.gas && focus.usd ? `${focus.gasApprox ? '≈' : ''}$${count(focus.usd / focus.gas)}` : '—'],
        ]}
      />
    </>
  );
  const span = `${day(from, true)} to now`;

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
          <h1 style={{ margin: 0, font: `600 20px ${GROTESK}` }}>Volume</h1>
          <span style={{ fontSize: 12, color: 'var(--mut)' }}>{span}</span>
        </div>
        {periodChoice}
        {figures}
        {chart}
        {breakdown}
        {secondary}
      </>
    );

  return (
    <div style={{ flex: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
      <aside
        aria-label="Venues"
        style={{ flex: '1 0 224px', minWidth: 0, borderRight: '1px solid var(--ln)', display: 'flex', flexDirection: 'column' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 14px', minHeight: 58 }}>
          <h2 style={PRO_TITLE}>Venues</h2>
          <span style={{ color: 'var(--mut)' }}>{periodText}</span>
        </div>
        <div role="group" aria-label="Show or hide venues" style={{ borderTop: '1px solid var(--ln)', padding: '6px 0' }}>
          {m.ranked.map(({ venue: v, usd: x }) => {
            const on = !hidden.has(v.id);
            return (
              <button
                key={v.id}
                type="button"
                aria-pressed={on}
                title={v.name}
                onClick={() => {
                  const next = new Set(hidden);
                  if (!next.delete(v.id)) next.add(v.id);
                  setHidden(next);
                }}
                style={{
                  width: '100%',
                  minHeight: 36,
                  padding: '0 14px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  textAlign: 'left',
                }}
              >
                <i
                  style={{
                    width: 12,
                    height: 12,
                    flex: 'none',
                    border: `2px solid ${color(v)}`,
                    background: on ? color(v) : 'transparent',
                  }}
                />
                <span style={{ ...CLIP, flex: 1 }}>{v.name}</span>
                <span>{x ? usd(x) : '—'}</span>
              </button>
            );
          })}
        </div>
        <div style={{ padding: '0 14px' }}>
          <button
            type="button"
            onClick={() => setHidden(new Set())}
            style={{ minHeight: 34, padding: '0 12px', border: '1px solid var(--ln)' }}
          >
            Show all
          </button>
        </div>
        <div
          style={{
            marginTop: 'auto',
            padding: '12px 14px',
            borderTop: '1px solid var(--ln)',
            fontSize: 12,
            color: 'var(--mut)',
            lineHeight: 1.55,
          }}
        >
          Hiding a venue changes the charts. The breakdown always counts every venue.
        </div>
      </aside>
      <div style={{ flex: '999 1 640px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '10px 16px',
            padding: '12px 16px',
            borderBottom: '1px solid var(--ln)',
          }}
        >
          <h1 style={{ margin: 0, font: `600 24px ${GROTESK}` }}>Volume</h1>
          <span style={{ flex: 1, color: 'var(--mut)' }}>{span}</span>
          <Choice
            view="pro"
            label="Bar size"
            options={[
              ['D', 'Day'],
              ['W', 'Week'],
              ['M', 'Month'],
            ]}
            value={gran}
            onChange={(g) => {
              setGran(g);
              setPick(null);
            }}
          />
          {periodChoice}
        </div>
        {figures}
        {chart}
        {secondary}
      </div>
      <aside
        aria-label="Venue breakdown"
        style={{ flex: '1 0 336px', minWidth: 0, borderLeft: '1px solid var(--ln)', display: 'flex', flexDirection: 'column' }}
      >
        {breakdown}
      </aside>
    </div>
  );
}

export function Volume({ view }: { view: View }) {
  const d = useDashboard();
  const { mobile } = useViewport();
  const [period, setPeriod] = useState<Period>(30);
  // Read on every render, and blocks render: the day turns over within a second of midnight.
  const now = new Date().toISOString().slice(0, 10);
  const m = useMemo(() => volumeModel(d.volume, d.gas, d.displayVenues, period, now), [d.volume, d.gas, d.displayVenues, period, now]);
  if (!m.all.length || !d.displayVenues.length)
    return <p style={{ margin: 0, padding: mobile ? 16 : view === 'pro' ? 16 : '28px 48px', color: 'var(--mut)' }}>Loading volume…</p>;
  const shared: Shared = {
    m,
    mobile,
    period,
    setPeriod,
    color: (v) => venueColor(v, d.theme),
    exactFrom: d.gas?.exactFromUtc,
    gasLoaded: d.gas !== null,
  };
  return view === 'pro' ? <Pro {...shared} /> : <Standard {...shared} />;
}
