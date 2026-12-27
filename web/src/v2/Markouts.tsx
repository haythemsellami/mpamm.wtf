import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { Fill, LeaderboardResponse } from '@shared';
import { fetchFillsBefore } from '../lib/api';
import { mergeTape, OLDER_MAX, pageSlice, TAPE_FETCH } from '../lib/tape';
import { useTapePages } from '../lib/tape-pages';
import { useViewport } from '../lib/viewport';
import { LB_WIN_DAYS, useDashboard } from '../store';
import { venueColor } from '../theme';
import { ago, amount, bps, day, gain, local, money, niceMax, price, share, tone, usd } from './format';
import { viaName } from './leaderboard-model';
import { atMarket, biggestGaps, got, markout, SECONDS, SECONDS_TEXT, settled, summary, traderSide, venueName, via } from './markouts-model';
import type { View } from './Shell';
import {
  Busy,
  cardStyle,
  cardTitle,
  Choice,
  CLIP,
  DISPLAY,
  FactRows,
  Figures,
  Filter,
  GROTESK,
  PRO_TITLE,
  StandardPage,
  Steps,
} from './ui';

type Dash = ReturnType<typeof useDashboard>;
const whole = (x: number) => Math.round(x).toLocaleString('en-US');
const base = (f: Fill) => f.market.split('/')[0];

const WINDOWS = [
  ['24H', '24 hours'],
  ['7D', '7 days'],
  ['30D', '30 days'],
] as const;
const WHEN: Record<number, string> = { 0: '', 2: 'Ten seconds later, ', 3: 'Thirty seconds later, ', 4: 'A minute later, ' };
const SENDERS: Record<string, readonly [string, string]> = {
  MEV: ['Bots', 'Sent through a bot auction'],
  ROUTER: ['Through a router', 'An app picked the venue'],
  AGG: ['Through an aggregator', 'An app picked the venue'],
  UNKNOWN: ['Not identified', 'We can’t tell who sent these'],
  direct: ['Straight to the venue', 'No app in between'],
  'CEX/DEX': ['Exchange arbitrage', 'Trading against an exchange'],
};
type List = 'new' | 'best' | 'worst';

function Standard({ d, lb, mobile }: { d: Dash; lb: LeaderboardResponse; mobile: boolean }) {
  const [moment, setMoment] = useState(0);
  const [list, setList] = useState<List>('new');
  const [pickId, setPick] = useState<string | null>(null);
  const now = Date.now();
  const per = lb.days === 1 ? '24 hours' : `${lb.days} days`;
  const venues = traderSide(lb, 'protocol', moment);
  const total = venues.reduce((t, x) => ({ vol: t.vol + x.vol, swaps: t.swaps + x.swaps, pnl: t.pnl + x.pnl }), {
    vol: 0,
    swaps: 0,
    pnl: 0,
  });
  const rate = total.vol ? (total.pnl / total.vol) * 1e4 : 0;
  const worse = venues.filter((x) => x.typical < 0).length;
  const senders = traderSide(lb, 'category', moment).filter((x) => x.vol > total.vol * 0.001);
  const ahead = total.pnl >= 0;
  const word = (x: number) => `${money(x)} ${x < 0 ? 'worse' : 'better'}`;

  const headline = !venues.length
    ? `No trades to compare in ${per}.`
    : `${WHEN[moment] ? `${WHEN[moment]}traders were` : 'Traders came out'} ${money(total.pnl)} ${ahead ? 'ahead of' : 'behind'} the market.`;
  const sub =
    venues.length > 0 &&
    `That’s ${word(rate)} for every $10,000 traded, over ${whole(total.swaps)} trades in ${per}. ${
      worse > venues.length / 2
        ? `But the typical trade did worse than the market on ${worse === venues.length ? `all ${worse}` : `${worse} of ${venues.length}`} venues.`
        : `The typical trade did better than the market on ${venues.length - worse} of ${venues.length} venues.`
    }`;

  const reach = niceMax(Math.max(...venues.flatMap((x) => [Math.abs(x.rate), Math.abs(x.typical)])));
  const at = (x: number) => 50 + (x / reach) * 50;

  const lists = lb.topSwaps[String(moment)];
  const trades = useMemo(() => {
    if (list !== 'new') return (list === 'best' ? lists?.winners : lists?.losers)?.slice(0, 7) ?? [];
    // One without a result is listed too, or the newest trade shown might not be the newest.
    return mergeTape(d.fills, [])
      .filter((f) => f.usd >= 100)
      .slice(0, 7);
  }, [d.fills, list, lists, moment]);
  // The largest result opens, and an even one before a trade without any.
  const weight = (f: Fill) => (markout(f, moment) === null ? -1 : Math.abs(got(f, moment)));
  const pick = trades.find((f) => f.id === pickId) ?? (trades.length ? trades.reduce((a, b) => (weight(b) > weight(a) ? b : a)) : null);
  const market = pick && atMarket(pick);
  const first = pick ? got(pick, 0) : 0;

  const card = cardStyle(mobile),
    title = cardTitle(mobile);
  const choose = (f: () => void) => () => {
    f();
    setPick(null);
  };
  const lead: CSSProperties = { margin: '4px 0 14px', color: 'var(--mut)' };

  return (
    <StandardPage
      mobile={mobile}
      controls={
        <>
          {!mobile && <span>Trades over</span>}
          <Choice
            view="standard"
            label="Period"
            options={WINDOWS}
            value={d.mkWin}
            onChange={(v) => choose(() => d.set('mkWin', v))()}
            fill={mobile}
          />
          {!mobile && <span>checked</span>}
          <Choice
            view="standard"
            label="When to compare"
            options={[
              [0, 'At once'],
              [2, '10 sec later'],
              [3, '30 sec'],
              [4, '1 min'],
            ]}
            value={moment}
            onChange={(v) => choose(() => setMoment(v))()}
            fill={mobile}
          />
        </>
      }
      headline={headline}
      sub={sub || ''}
    >
      {venues.length > 0 && (
        <section style={{ display: 'flex', flexWrap: 'wrap', gap: mobile ? 16 : 24, alignItems: 'stretch' }}>
          <div style={{ ...card, flex: mobile ? '1 1 100%' : '999 1 600px' }}>
            <h2 style={title}>Where traders got the better price</h2>
            <p style={lead}>For every $10,000 traded. The bar is the average, the thin line is the typical trade.</p>
            {venues.map((x) => {
              const venue = d.venuesById[x.key];
              return (
                <div
                  key={x.key}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    borderTop: '1px solid var(--ln)',
                    ...(mobile
                      ? { flexWrap: 'wrap', justifyContent: 'space-between', gap: '2px 12px', padding: '10px 0' }
                      : { gap: 20, minHeight: 64 }),
                  }}
                >
                  <div style={{ flex: 'none', width: mobile ? undefined : 170 }}>
                    <div style={{ fontWeight: 600, fontSize: 17 }}>{venue?.name ?? x.key}</div>
                    <div style={{ color: 'var(--mut)', fontSize: 14, whiteSpace: 'nowrap' }}>
                      {whole(x.swaps)} trades, {usd(x.vol)}
                    </div>
                  </div>
                  <div
                    style={{
                      position: 'relative',
                      height: 40,
                      background: 'linear-gradient(var(--mut), var(--mut)) 50% 0 / 1px 100% no-repeat',
                      ...(mobile ? { order: 3, flex: '1 1 100%' } : { flex: 1, minWidth: 60 }),
                    }}
                  >
                    <i
                      style={{
                        position: 'absolute',
                        top: 12,
                        height: 16,
                        left: `${Math.min(50, at(x.rate))}%`,
                        width: `${Math.max(0.6, Math.abs(at(x.rate) - 50))}%`,
                        background: venue ? venueColor(venue, d.theme) : 'var(--mut)',
                      }}
                    />
                    <i
                      style={{
                        position: 'absolute',
                        top: 4,
                        height: 32,
                        width: 3,
                        marginLeft: -1.5,
                        left: `${at(x.typical)}%`,
                        background: 'var(--ink)',
                      }}
                    />
                  </div>
                  <div style={{ flex: 'none', width: mobile ? undefined : 164, textAlign: 'right' }}>
                    <div style={{ font: `600 20px ${DISPLAY}`, color: tone(x.rate) }}>{word(x.rate)}</div>
                    <div style={{ fontSize: 14, color: 'var(--mut)', whiteSpace: 'nowrap' }}>typical {word(x.typical)}</div>
                  </div>
                </div>
              );
            })}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                margin: mobile ? '8px 0 0' : '8px 184px 0 190px',
                fontSize: 14,
                color: 'var(--mut)',
              }}
            >
              <span>${+reach.toFixed(1)} worse</span>
              <span>Market price</span>
              <span>${+reach.toFixed(1)} better</span>
            </div>
          </div>
          <div style={{ ...card, flex: mobile ? '1 1 100%' : '1 1 400px', alignSelf: 'flex-start' }}>
            <h2 style={title}>Who got the better price</h2>
            <p style={lead}>Average result for every $10,000 traded</p>
            {senders.map((x) => {
              const [name, note] = SENDERS[x.key] ?? [viaName(x.key), ''];
              return (
                <div
                  key={x.key}
                  style={{ display: 'flex', alignItems: 'center', gap: 14, minHeight: 74, borderTop: '1px solid var(--ln)' }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 17 }}>{name}</div>
                    <div style={{ color: 'var(--mut)', fontSize: 14 }}>{note}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ font: `600 20px ${DISPLAY}`, color: tone(x.rate) }}>{word(x.rate)}</div>
                    <div style={{ color: 'var(--mut)', fontSize: 14 }}>{usd(x.vol)} traded</div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
      <section style={{ display: 'flex', flexWrap: 'wrap', gap: mobile ? 16 : 24, alignItems: 'stretch' }}>
        <div style={{ ...card, flex: mobile ? '1 1 100%' : '1 1 480px', padding: mobile ? '18px 4px 10px' : '24px 12px 14px' }}>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px 16px',
              padding: mobile ? '0 12px' : '0 16px',
            }}
          >
            <h2 style={title}>Single trades</h2>
            <div role="group" aria-label="Which trades" style={{ display: 'flex', padding: 3, borderRadius: 24, background: 'var(--bg)' }}>
              {(
                [
                  ['new', 'Latest'],
                  ['best', 'Best'],
                  ['worst', 'Worst'],
                ] as const
              ).map(([v, text]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={v === list}
                  onClick={choose(() => setList(v))}
                  style={{
                    minHeight: mobile ? 44 : 38,
                    padding: mobile ? '0 14px' : '0 16px',
                    borderRadius: 20,
                    fontWeight: 600,
                    background: v === list ? 'var(--ac)' : 'transparent',
                    color: v === list ? 'var(--on)' : 'var(--ink)',
                  }}
                >
                  {text}
                </button>
              ))}
            </div>
          </div>
          <p style={{ margin: mobile ? '4px 12px 10px' : '4px 16px 10px', color: 'var(--mut)' }}>
            {list === 'new' ? 'The newest trades over $100' : `Furthest ${list === 'best' ? 'ahead of' : 'behind'} the market in ${per}`}
          </p>
          {trades.map((f) => {
            const venue = d.venuesById[f.venueId];
            const x = markout(f, moment) === null ? null : got(f, moment);
            return (
              <button
                key={f.id}
                type="button"
                aria-pressed={f === pick}
                onClick={() => setPick(f.id)}
                style={{
                  width: '100%',
                  minHeight: 60,
                  padding: mobile ? '0 12px' : '0 16px',
                  borderRadius: 12,
                  background: f === pick ? 'var(--bg)' : 'transparent',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 14,
                  textAlign: 'left',
                }}
              >
                <i
                  style={{
                    flex: 'none',
                    width: 14,
                    height: 14,
                    borderRadius: '50%',
                    background: venue ? venueColor(venue, d.theme) : 'var(--mut)',
                  }}
                />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontWeight: 600, fontSize: 17 }}>
                    {f.side === 'buy' ? 'Bought' : 'Sold'} {amount(f.baseAmount)} {base(f)}
                  </span>
                  <span style={{ display: 'block', color: 'var(--mut)', fontSize: 14 }}>
                    {venueName(f.venueId, d.venuesById)}, {ago(f.ts, now)}
                  </span>
                </span>
                <span style={{ textAlign: 'right' }}>
                  <span style={{ display: 'block', font: `600 20px ${DISPLAY}`, color: tone(x) }}>
                    {x !== null ? (
                      gain(x)
                    ) : (
                      <>
                        <span aria-hidden="true">—</span>
                        <span className="v2-hidden">{settled(f, now) ? 'no price' : 'not yet'}</span>
                      </>
                    )}
                  </span>
                  <span style={{ display: 'block', color: 'var(--mut)', fontSize: 14 }}>
                    {f.usd >= 1e4 ? usd(f.usd) : `$${whole(f.usd)}`} trade
                  </span>
                </span>
              </button>
            );
          })}
          {!trades.length && (
            <p style={{ margin: mobile ? '0 12px 12px' : '0 16px 12px' }}>
              {list === 'new' ? 'None among the trades loaded so far.' : 'None in this period.'}
            </p>
          )}
        </div>
        {pick && (
          <div style={{ ...card, flex: mobile ? '1 1 100%' : '1 1 480px', display: 'flex', flexDirection: 'column' }}>
            <h2 style={title}>What that means</h2>
            <p aria-live="polite" style={{ margin: '10px 0 18px', fontSize: mobile ? 18 : 20, lineHeight: 1.45 }}>
              <span style={{ fontWeight: 600 }}>
                Someone {pick.side === 'buy' ? 'bought' : 'sold'} {amount(pick.baseAmount)} {base(pick)} for ${whole(pick.usd)} on{' '}
                {venueName(pick.venueId, d.venuesById)}.
              </span>{' '}
              {market !== null &&
                `At the market price it would have ${pick.side === 'buy' ? 'cost' : 'fetched'} $${
                  Math.abs(first) < 1
                    ? market.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                    : whole(market)
                }, so they came out ${gain(first) === 'even' ? 'even' : `${money(first)} ${first < 0 ? 'behind' : 'ahead'}`}.`}
            </p>
            <Steps
              steps={SECONDS_TEXT.map((label, i) => {
                const value = markout(pick, i);
                return { label, value, text: value !== null ? gain(got(pick, i)) : settled(pick, now) ? 'no price' : 'not yet' };
              })}
              size={14}
              gap={mobile ? 6 : 10}
              middle
            />
            <p style={{ margin: '14px 0 0', color: 'var(--mut)', lineHeight: 1.5 }}>
              The line in the middle is the market price. Each bar asks again as the market moves: would they still be ahead?
            </p>
          </div>
        )}
      </section>
      <p style={{ margin: 0, color: 'var(--mut)', lineHeight: 1.5 }}>
        The market price is Bybit’s for MON, Binance’s for BTC and ETH, and Kraken’s for stock tokens. This measure is called a markout.
        Network fees aren’t counted, and trades with no market price to compare are left out of the totals.
      </p>
    </StandardPage>
  );
}

const PAGE = 12;
const GAPS_PAGE = 9;
/** Dots on the chart at most: each is an element, and the tape can hold thousands of trades. */
const DOTS = 500;
const NO_FILTER = { side: 'all', size: 0, via: 'ALL', off: new Set<string>() as ReadonlySet<string> };

function Pro({ d, mobile }: { d: Dash; mobile: boolean }) {
  const [moment, setMoment] = useState(0);
  const [filter, setFilter] = useState(NO_FILTER);
  const [selId, setSel] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [gapPage, setGapPage] = useState(0);
  const now = Date.now();
  const color = (id: string) => (d.venuesById[id] ? venueColor(d.venuesById[id], d.theme) : 'var(--mut)');

  // Paused, the page keeps the trades it had, and older ones can still be loaded behind them.
  const frozen = useRef<Fill[] | null>(null);
  frozen.current = d.mkPaused ? (frozen.current ?? d.fills) : null;
  const live = frozen.current ?? d.fills;
  const { pages, dispatch, load } = useTapePages();
  const prevLive = useRef(live);
  useEffect(() => {
    const prev = prevLive.current;
    prevLive.current = live;
    if (prev !== live) dispatch({ type: 'carry', prev, live });
  }, [live, dispatch]);

  const tape = useMemo(() => mergeTape(live, pages.older), [live, pages.older]);
  const { rest, shown } = useMemo(() => {
    const rest = tape.filter(
      (f) =>
        (filter.side === 'all' || f.side === filter.side) && f.usd >= filter.size && (filter.via === 'ALL' || f.category === filter.via),
    );
    return { rest, shown: filter.off.size ? rest.filter((f) => !filter.off.has(f.venueId)) : rest };
  }, [tape, filter]);
  const sum = useMemo(() => summary(shown, moment), [shown, moment]);
  const venues = useMemo(() => {
    const by = new Map<string, Fill[]>([...new Set(tape.map((f) => f.venueId))].map((id) => [id, []]));
    for (const f of rest) by.get(f.venueId)!.push(f);
    return [...by]
      .map(([id, fills]) => ({ id, n: fills.length, average: summary(fills, moment).average }))
      .sort((a, b) => b.n - a.n || a.id.localeCompare(b.id));
  }, [tape, rest, moment]);
  const categories = useMemo(() => [...new Set(['MEV', 'ROUTER', 'UNKNOWN', ...tape.map((f) => f.category as string)])], [tape]);
  const gaps = useMemo(() => biggestGaps(d.mkLb?.outliers ?? [], d.fills, Date.now()), [d.mkLb, d.fills]);

  const sel = (selId && (tape.find((f) => f.id === selId) ?? gaps.find((f) => f.id === selId))) || shown[0];
  const rows = pageSlice(shown, page, PAGE);
  const gapRows = pageSlice(gaps, gapPage, GAPS_PAGE);
  const change = (part: Partial<typeof NO_FILTER>) => {
    setFilter({ ...filter, ...part });
    setPage(0);
    setSel(null);
  };
  const lastPage = rows.page === rows.pages - 1;
  const ended = pages.status === 'end' || pages.older.length >= OLDER_MAX;
  const older = async () => {
    const oldest = tape.at(-1);
    if (lastPage && !ended && oldest) await load(() => fetchFillsBefore(oldest, TAPE_FETCH));
    setPage(rows.page + 1);
  };

  const plotted = useMemo(() => sum.fills.slice(0, DOTS), [sum]);
  const t1 = plotted[0]?.ts ?? now,
    t0 = plotted.at(-1)?.ts ?? now;
  const long = t1 - t0 > 86_400_000;
  const clock = (ts: number) => {
    const iso = local(ts);
    return long ? `${day(iso.slice(0, 10))} ${iso.slice(11, 16)}` : iso.slice(11, 16);
  };
  const reach = useMemo(() => niceMax(Math.max(10, ...plotted.map((f) => Math.abs(markout(f, moment)!)))), [plotted, moment]);
  const spanned = shown.length ? `${clock(shown[shown.length - 1].ts)} to ${clock(shown[0].ts)}` : 'no trades';

  const dots = useMemo(
    () =>
      plotted.map((f) => {
        const r = Math.min(26, 7 + Math.sqrt(f.usd) / 3.5);
        const x = markout(f, moment)!;
        const label = `${venueName(f.venueId, d.venuesById)} ${f.market}, ${bps(x)} bps, ${money(f.usd)}`;
        const on = f.id === sel?.id;
        const venue = d.venuesById[f.venueId];
        return (
          <button
            key={f.id}
            type="button"
            tabIndex={-1}
            aria-label={label}
            title={label}
            onClick={() => {
              setSel(f.id);
              setPage(Math.floor(shown.indexOf(f) / PAGE));
            }}
            style={{
              position: 'absolute',
              left: `${1.5 + ((f.ts - t0) / (t1 - t0 || 1)) * 97}%`,
              top: `${50 - (x / reach) * 50}%`,
              width: r,
              height: r,
              margin: `${-r / 2}px 0 0 ${-r / 2}px`,
              border: `2px solid ${on ? 'var(--ink)' : 'transparent'}`,
              borderRadius: '50%',
              background: venue ? venueColor(venue, d.theme) : 'var(--mut)',
              opacity: on ? 1 : 0.62,
              zIndex: on ? 2 : 1,
            }}
          />
        );
      }),
    [plotted, shown, moment, sel?.id, d.venuesById, d.theme, t0, t1, reach],
  );

  const button = (disabled: boolean): CSSProperties => ({
    minHeight: mobile ? 44 : 32,
    padding: '0 12px',
    border: '1px solid var(--ln)',
    opacity: disabled ? 0.55 : 1,
    cursor: disabled ? 'default' : undefined,
  });
  const momentChoice = (
    <Choice
      view="pro"
      label="Seconds after the trade"
      options={SECONDS.map((text, i) => [i, text] as const)}
      value={moment}
      onChange={setMoment}
      fill={mobile}
    />
  );
  const pause = (
    <button
      type="button"
      aria-pressed={d.mkPaused}
      onClick={() => d.set('mkPaused', !d.mkPaused)}
      style={{
        minHeight: mobile ? 44 : 36,
        minWidth: mobile ? 84 : 76,
        padding: '0 12px',
        border: '1px solid var(--ln)',
        textAlign: 'center',
      }}
    >
      {d.mkPaused ? 'Resume' : 'Pause'}
    </button>
  );
  const filters = (
    <>
      <div style={{ borderTop: '1px solid var(--ln)', padding: '6px 14px 4px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Filter
          title="Side"
          options={[
            ['all', 'All'],
            ['buy', 'Buys'],
            ['sell', 'Sells'],
          ]}
          value={filter.side}
          onChange={(side) => change({ side })}
          mobile={mobile}
          columns={3}
        />
        <Filter
          title="Size"
          options={[
            ['0', 'Any'],
            ['100', '$100+'],
            ['1000', '$1k+'],
          ]}
          value={String(filter.size)}
          onChange={(v) => change({ size: Number(v) })}
          mobile={mobile}
          columns={3}
        />
        <Filter
          title="Came through"
          options={[['ALL', 'All'], ...categories.map((c) => [c, viaName(c)] as const)]}
          value={filter.via}
          onChange={(v) => change({ via: v })}
          mobile={mobile}
        />
      </div>
      <div style={{ marginTop: 12, padding: '10px 0 6px', borderTop: '1px solid var(--ln)' }}>
        <div style={{ display: 'flex', gap: 8, padding: '0 14px 4px', color: 'var(--mut)', fontSize: 12 }}>
          <span style={{ flex: 1 }}>Venue</span>
          <span>Trades</span>
          <span style={{ width: 52, textAlign: 'right' }}>Avg bps</span>
        </div>
        <div role="group" aria-label="Show or hide venues">
          {venues.map(({ id, n, average }) => {
            const on = !filter.off.has(id);
            return (
              <button
                key={id}
                type="button"
                aria-pressed={on}
                title={venueName(id, d.venuesById)}
                onClick={() => {
                  const off = new Set(filter.off);
                  if (!off.delete(id)) off.add(id);
                  change({ off });
                }}
                style={{
                  width: '100%',
                  minHeight: mobile ? 44 : 36,
                  padding: '0 14px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  textAlign: 'left',
                }}
              >
                <i
                  style={{
                    width: 12,
                    height: 12,
                    flex: 'none',
                    border: `2px solid ${color(id)}`,
                    background: on ? color(id) : 'transparent',
                  }}
                />
                <span style={{ ...CLIP, flex: 1 }}>{venueName(id, d.venuesById)}</span>
                <span style={{ color: 'var(--mut)' }}>{n}</span>
                <span style={{ width: 44, textAlign: 'right', color: tone(average) }}>{average === null ? '…' : bps(average)}</span>
              </button>
            );
          })}
        </div>
      </div>
    </>
  );

  const loaded = `newest ${whole(tape.length)} loaded`;
  const figures = {
    trades: ['Trades', whole(shown.length), loaded],
    volume: ['Volume', sum.fills.length ? usd(sum.usd) : '…', spanned],
    average: ['Average', sum.average === null ? '…' : bps(sum.average, 2), 'bps, by size'],
    median: ['Median', sum.median === null ? '…' : bps(sum.median, 2), 'bps, per trade'],
    net: ['Net to traders', sum.fills.length ? gain(sum.net) : '…', sum.ahead === null ? 'no trades' : `${share(sum.ahead)} ahead`],
  } as const;

  const left = mobile ? 34 : 42;
  const stops = mobile ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1];
  const chart = (
    <section style={{ background: 'var(--pn)', borderBottom: '1px solid var(--ln)', padding: mobile ? '12px 14px 8px' : '10px 16px 8px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 10 }}>
        <h2 style={PRO_TITLE}>Each trade, {SECONDS[moment]} after</h2>
        <span style={{ color: 'var(--mut)', fontSize: 12 }}>
          bps{!mobile && ', bigger dot is a bigger trade'}
          {sum.fills.length > DOTS && `, newest ${DOTS}`}
        </span>
      </div>
      <div style={{ display: 'flex', height: 190 }}>
        <div
          style={{
            flex: 'none',
            width: left,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            color: 'var(--mut)',
            fontSize: 12,
            lineHeight: 1,
          }}
        >
          <span>+{+reach.toFixed(1)}</span>
          <span>0</span>
          <span>−{+reach.toFixed(1)}</span>
        </div>
        <div
          role="group"
          aria-label="Trades by time and markout"
          style={{
            flex: 1,
            minWidth: 0,
            position: 'relative',
            borderTop: '1px solid var(--ln)',
            borderBottom: '1px solid var(--ln)',
            background: 'linear-gradient(var(--mut), var(--mut)) 0 50% / 100% 1px no-repeat',
          }}
        >
          {dots}
        </div>
      </div>
      <div style={{ position: 'relative', height: 20, marginLeft: left, fontSize: 12, color: 'var(--mut)' }}>
        {plotted.length > 1 &&
          stops.map((k) => (
            <span
              key={k}
              style={{
                position: 'absolute',
                top: 5,
                left: `${k * 100}%`,
                transform: k === 0 ? undefined : k === 1 ? 'translateX(-100%)' : 'translateX(-50%)',
                whiteSpace: 'nowrap',
              }}
            >
              {clock(t0 + (t1 - t0) * k)}
            </span>
          ))}
      </div>
    </section>
  );

  const cell = (f: Fill, i: number) => {
    const x = markout(f, i);
    return {
      text: x !== null ? bps(x) : settled(f, now) ? 'none' : '…',
      style: { color: tone(x), fontWeight: i === moment ? 700 : 400 } satisfies CSSProperties,
    };
  };
  const time = (f: Fill) => local(f.ts).slice(11, 19);
  const size = (x: number) => (x >= 1e4 ? usd(x) : x >= 100 ? `$${whole(x)}` : `$${x.toFixed(2)}`);
  const pager = (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: mobile ? '8px 14px' : '8px 16px',
        borderTop: '1px solid var(--ln)',
      }}
    >
      <span style={{ flex: 1, color: 'var(--mut)' }}>
        {pages.status === 'error'
          ? 'Older trades didn’t load. Try again.'
          : shown.length
            ? `${rows.page * PAGE + 1} to ${rows.page * PAGE + rows.rows.length} of ${whole(shown.length)}`
            : tape.length
              ? 'No loaded trade matches'
              : 'Loading trades…'}
      </span>
      <button type="button" disabled={rows.page === 0} onClick={() => setPage(rows.page - 1)} style={button(rows.page === 0)}>
        Newer
      </button>
      <button
        type="button"
        disabled={(lastPage && ended) || pages.status === 'loading' || !tape.length}
        onClick={() => void older()}
        style={button((lastPage && ended) || pages.status === 'loading' || !tape.length)}
      >
        {pages.status === 'loading' ? 'Loading' : lastPage && !ended ? 'Load older' : 'Older'}
      </button>
    </div>
  );

  const selected = sel && (
    <section style={{ background: 'var(--pn)', padding: '14px 16px 12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
        <i style={{ width: 10, height: 10, flex: 'none', background: color(sel.venueId) }} />
        <h2 style={{ ...CLIP, margin: 0, flex: 1, font: `600 18px ${GROTESK}` }}>{venueName(sel.venueId, d.venuesById)}</h2>
        <span>
          {sel.side === 'buy' ? 'Buy' : 'Sell'} {sel.market}
        </span>
      </div>
      <div style={{ margin: '12px 0 10px' }}>
        <Steps
          steps={SECONDS.map((label, i) => {
            const value = markout(sel, i);
            return { label, value, text: value !== null ? bps(value) : settled(sel, now) ? 'none' : 'not yet' };
          })}
          height={150}
          size={12}
          gap={6}
          on={moment}
          middle
        />
      </div>
      <FactRows
        height={28}
        facts={[
          ['Size', sel.usd >= 1e4 ? `$${whole(sel.usd)}` : `$${sel.usd.toFixed(2)}`],
          ['Amount', `${amount(sel.baseAmount)} ${base(sel)}`],
          ['Price', price(sel.execPx)],
          ['Sent to', sel.to],
          ['Via', via(sel)],
          ['Pool', sel.pool],
          ['Block', whole(sel.blockNumber)],
          [
            'Transaction',
            <span key="tx" title={sel.txHash}>
              {sel.txHash.slice(0, 6)}…{sel.txHash.slice(-4)}
            </span>,
          ],
        ]}
      />
    </section>
  );
  const biggest = (
    <section style={{ flex: 1, borderTop: '1px solid var(--ln)', display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', padding: '13px 16px 9px' }}>
        <h2 style={PRO_TITLE}>Biggest gaps, 24 h</h2>
        <span style={{ color: 'var(--mut)', fontSize: 12 }}>by dollars, 0s</span>
      </div>
      {gapRows.rows.map((f) => {
        const x = got(f, 0);
        const name = venueName(f.venueId, d.venuesById);
        return (
          <button
            key={f.id}
            type="button"
            aria-pressed={f.id === sel?.id}
            title={`${name}, ${time(f)} your time`}
            onClick={() => setSel(f.id)}
            style={{
              width: '100%',
              minHeight: mobile ? 44 : 34,
              padding: '0 16px',
              borderTop: '1px solid var(--ln)',
              background: f.id === sel?.id ? 'var(--hi)' : 'transparent',
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              textAlign: 'left',
            }}
          >
            <i style={{ width: 8, height: 8, flex: 'none', background: color(f.venueId) }} />
            <span className="v2-hidden">{name}</span>
            <span style={{ ...CLIP, flex: 1 }}>{f.market}</span>
            <span style={{ color: 'var(--mut)', width: 58, textAlign: 'right' }}>{money(f.usd)}</span>
            <span style={{ width: 50, textAlign: 'right', color: tone(x) }}>{bps(markout(f, 0)!)}</span>
            <span style={{ width: 66, textAlign: 'right', fontWeight: 600, color: tone(x) }}>{gain(x)}</span>
          </button>
        );
      })}
      <div
        style={{
          marginTop: 'auto',
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '8px 16px',
          borderTop: '1px solid var(--ln)',
        }}
      >
        <span style={{ flex: 1, color: 'var(--mut)' }}>
          {gaps.length
            ? `${gapRows.page * GAPS_PAGE + 1} to ${gapRows.page * GAPS_PAGE + gapRows.rows.length} of ${gaps.length}`
            : 'None yet'}
        </span>
        <button type="button" disabled={gapRows.page === 0} onClick={() => setGapPage(gapRows.page - 1)} style={button(gapRows.page === 0)}>
          Bigger
        </button>
        <button
          type="button"
          disabled={gapRows.page === gapRows.pages - 1}
          onClick={() => setGapPage(gapRows.page + 1)}
          style={button(gapRows.page === gapRows.pages - 1)}
        >
          Smaller
        </button>
      </div>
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
            minHeight: 56,
            borderBottom: '1px solid var(--ln)',
          }}
        >
          <h1 style={{ margin: 0, font: `600 20px ${GROTESK}` }}>Markouts</h1>
          {pause}
        </div>
        {momentChoice}
        <details style={{ borderBottom: '1px solid var(--ln)' }}>
          <summary style={{ minHeight: 46, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 14px' }}>
            <span style={PRO_TITLE}>Filter trades</span>
            <span style={{ color: 'var(--mut)' }}>
              {whole(shown.length)} of {whole(tape.length)}
            </span>
          </summary>
          {filters}
        </details>
        <Figures mobile items={[figures.trades, figures.net, figures.average, figures.median]} />
        {chart}
        {selected}
        <section>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '14px 14px 10px' }}>
            <h2 style={PRO_TITLE}>Trades</h2>
            <span style={{ color: 'var(--mut)', fontSize: 12 }}>bps at 0, 5, 10, 30, 60s</span>
          </div>
          {rows.rows.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={f === sel}
              onClick={() => setSel(f.id)}
              style={{
                width: '100%',
                minHeight: 62,
                padding: '8px 14px',
                borderTop: '1px solid var(--ln)',
                background: f === sel ? 'var(--hi)' : 'transparent',
                textAlign: 'left',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'stretch',
                gap: 6,
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <i style={{ width: 8, height: 8, flex: 'none', background: color(f.venueId) }} />
                <span style={{ ...CLIP, fontWeight: 600 }}>{venueName(f.venueId, d.venuesById)}</span>
                <span style={{ flex: 1, color: 'var(--mut)', whiteSpace: 'nowrap' }}>
                  {f.side === 'buy' ? 'Buy' : 'Sell'} {f.market}
                </span>
                <span>{size(f.usd)}</span>
              </span>
              <span style={{ display: 'flex', textAlign: 'right' }}>
                <span style={{ flex: 1.5, textAlign: 'left', color: 'var(--mut)' }}>{time(f)}</span>
                {SECONDS.map((s, i) => {
                  const c = cell(f, i);
                  return (
                    <span key={s} style={{ flex: 1, ...c.style }}>
                      {c.text}
                    </span>
                  );
                })}
              </span>
            </button>
          ))}
          {pager}
        </section>
        {biggest}
        <p style={{ margin: 0, padding: 14, borderTop: '1px solid var(--ln)', fontSize: 12, lineHeight: 1.55, color: 'var(--mut)' }}>
          Signed for the trader: plus means a better price than the market. The Leaderboard shows the venue’s side.
        </p>
      </>
    );

  const head = (text: string, width: string, align: 'left' | 'right' = 'right', extra?: CSSProperties) => (
    <th
      key={text}
      scope="col"
      style={{
        width,
        whiteSpace: 'nowrap',
        padding: '8px 0',
        fontWeight: 400,
        color: 'var(--mut)',
        textAlign: align,
        borderBottom: '1px solid var(--ln)',
        ...extra,
      }}
    >
      {text}
    </th>
  );
  const td: CSSProperties = { padding: 0 },
    tdLeft: CSSProperties = { ...CLIP, padding: 0, textAlign: 'left' };
  return (
    <div style={{ flex: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
      <aside
        aria-label="Filters"
        style={{ flex: '1 0 224px', minWidth: 0, borderRight: '1px solid var(--ln)', display: 'flex', flexDirection: 'column' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 14px', minHeight: 58 }}>
          <h2 style={PRO_TITLE}>Filter trades</h2>
          <button type="button" onClick={() => change(NO_FILTER)} style={{ ...button(false), padding: '0 10px' }}>
            Reset
          </button>
        </div>
        {filters}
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
          Signed for the trader: plus means a better price than the market. The Leaderboard shows the venue’s side.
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
          <h1 style={{ margin: 0, font: `600 24px ${GROTESK}` }}>Markouts</h1>
          <span style={{ flex: '1 1 200px', color: 'var(--mut)' }}>vs Bybit for MON, Binance for BTC and ETH, Kraken for stocks</span>
          {momentChoice}
          {pause}
        </div>
        <Figures mobile={false} items={[figures.trades, figures.volume, figures.average, figures.median, figures.net]} />
        {chart}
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
                {head('Your time', '11%', 'left', { paddingLeft: 16 })}
                {head('Venue', '16%', 'left')}
                {head('Pair', '12%', 'left')}
                {head('Side', '5%', 'left')}
                {head('Size', '8%')}
                {head('Price', '10%')}
                {SECONDS.map((s, i) => head(s, i === 4 ? '9%' : '7.25%', 'right', i === 4 ? { paddingRight: 16 } : undefined))}
              </tr>
            </thead>
            <tbody>
              {rows.rows.map((f) => (
                <tr key={f.id} style={{ background: f === sel ? 'var(--hi)' : 'transparent' }}>
                  <th scope="row" style={{ padding: 0, fontWeight: 400 }}>
                    <button
                      type="button"
                      aria-pressed={f === sel}
                      onClick={() => setSel(f.id)}
                      style={{
                        width: '100%',
                        minHeight: 32,
                        paddingLeft: 16,
                        textAlign: 'left',
                        textDecoration: 'underline',
                        textDecorationColor: 'var(--mut)',
                        textUnderlineOffset: 3,
                      }}
                    >
                      {time(f)}
                    </button>
                  </th>
                  <td style={{ ...tdLeft, paddingRight: 8 }}>
                    <i style={{ display: 'inline-block', width: 8, height: 8, marginRight: 8, background: color(f.venueId) }} />
                    {venueName(f.venueId, d.venuesById)}
                  </td>
                  <td style={tdLeft}>{f.market}</td>
                  <td style={tdLeft}>{f.side === 'buy' ? 'Buy' : 'Sell'}</td>
                  <td style={td}>{size(f.usd)}</td>
                  <td style={{ ...td, color: 'var(--mut)' }}>{price(f.execPx)}</td>
                  {SECONDS.map((s, i) => {
                    const c = cell(f, i);
                    return (
                      <td key={s} style={{ padding: i === 4 ? '0 16px 0 0' : 0, ...c.style }}>
                        {c.text}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {pager}
      </div>
      <aside
        aria-label="Selected trade and biggest gaps"
        style={{ flex: '1 0 336px', minWidth: 0, borderLeft: '1px solid var(--ln)', display: 'flex', flexDirection: 'column' }}
      >
        {selected}
        {biggest}
      </aside>
    </div>
  );
}

export function Markouts({ view }: { view: View }) {
  const d = useDashboard();
  const { mobile } = useViewport();
  if (view === 'pro') return <Pro d={d} mobile={mobile} />;
  if (!d.mkLb) return <p style={{ margin: 0, padding: mobile ? 16 : '28px 48px', color: 'var(--mut)' }}>Loading markouts…</p>;
  return (
    <Busy on={d.mkLb.days !== LB_WIN_DAYS[d.mkWin]}>
      <Standard d={d} lb={d.mkLb} mobile={mobile} />
    </Busy>
  );
}
