import type { CSSProperties, MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { useDashboard, type Tab } from '../store';
import { LOGO_PURPLE } from '../theme';
import { useStalledFor } from '../lib/freshness';
import { fmtInt, fmtLag } from '../lib/format';
import { urlForTab } from '../lib/tab-route';
import { useViewport } from '../lib/viewport';

/** Standard is the default; Pro is the dense view of the same data. */
export type View = 'standard' | 'pro';

const TABS: { id: Tab; label: string }[] = [
  { id: 'exec', label: 'Execution' },
  { id: 'volume', label: 'Volume' },
  { id: 'markouts', label: 'Markouts' },
  { id: 'leaderboard', label: 'Leaderboard' },
];

/** The other tabs read the block from state frames, which come at most once a
 *  second and were seen 2 s apart: only a longer gap is a stall. */
const STATE_STALL_MS = 5_000;

/** Real links, so a tab can be opened beside this one; a plain click stays in the app. */
function TabLinks({ style }: { style: (on: boolean) => CSSProperties }) {
  const d = useDashboard();
  return TABS.map(({ id, label }) => {
    const on = d.tab === id;
    const go = (e: MouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      if (on) return;
      // The page and its URL first: scrolling before the push would overwrite the
      // position Back returns to.
      flushSync(() => d.set('tab', id));
      window.scrollTo(0, 0);
      // A phone's links come after the page they open: the next Tab must enter it.
      document.querySelector('main')?.focus({ preventScroll: true });
    };
    return (
      <a
        key={id}
        href={urlForTab(id, window.location.search, window.location.hash)}
        aria-current={on ? 'page' : undefined}
        onClick={go}
        style={style(on)}
      >
        {label}
      </a>
    );
  });
}

export function Header({ view, setView }: { view: View; setView: (view: View) => void }) {
  const d = useDashboard();
  const { mobile } = useViewport();
  const pro = view === 'pro';
  const exec = d.tab === 'exec';
  const shown = exec ? d.quotes : d.state;
  // Timed apart: opening another tab must not restart the clock of a frozen chain.
  const quotesStalledFor = useStalledFor(exec ? d.quotes : null);
  const stateStalledFor = useStalledFor(d.state, STATE_STALL_MS);
  const stalledFor = exec ? quotesStalledFor : stateStalledFor;
  const block = shown && shown.block > 0 ? fmtInt(shown.block) : null;
  // The socket opens before the first block or quote arrives, and has nothing live to show.
  const word =
    d.conn === 'reconnecting'
      ? 'Reconnecting'
      : d.conn === 'connecting' || !block
        ? 'Connecting'
        : exec && !d.quotesObserved
          ? 'Waiting for quotes'
          : stalledFor
            ? 'Stalled'
            : 'Live';
  const live = word === 'Live';

  // The design draws the healthy feed. Quotes and trades arrive separately, so
  // "Live" alone would be false about trades, volume and markouts whenever the
  // service reports that they trail the chain. A phone has no status in its header.
  const tail = d.state?.tail;
  const notice = [
    word === 'Stalled' &&
      (exec
        ? `No new quotes for ${stalledFor}s, last quoted block ${block}. The page resumes as soon as quotes arrive.`
        : `No new block for ${stalledFor}s, last block ${block}. The page resumes as soon as blocks arrive.`),
    mobile && !live && word !== 'Stalled' && `${word}…`,
    tail &&
      (tail.held
        ? `Trades, volume and markouts stopped at block ${fmtInt(tail.block)}, about ${fmtLag(tail.lagMs)} ago.`
        : `Trades, volume and markouts are about ${fmtLag(tail.lagMs)} behind and catching up.`),
  ]
    .filter(Boolean)
    .join(' ');
  // What a screen reader hears: once per change of status, never the counting seconds.
  const announced = [
    word === 'Stalled' && (exec ? 'No new quotes.' : 'No new blocks.'),
    word === 'Reconnecting' && 'Reconnecting.',
    tail && (tail.held ? 'Trades, volume and markouts have stopped.' : 'Trades, volume and markouts are behind.'),
  ]
    .filter(Boolean)
    .join(' ');

  const other = pro ? 'Standard' : 'Pro';
  const otherTheme = d.theme === 'dark' ? 'Light' : 'Dark';
  const h = mobile ? 44 : pro ? 32 : 40;
  const button: CSSProperties = {
    minHeight: h,
    border: `1px solid var(${pro ? '--ln' : '--mut'})`,
    borderRadius: pro ? 0 : h / 2,
    color: 'var(--ink)',
  };
  const buttons = (
    <>
      <button
        type="button"
        onClick={() => setView(pro ? 'standard' : 'pro')}
        aria-label={`Switch to ${other} view`}
        style={{
          ...button,
          padding: pro ? '0 12px 0 10px' : '0 16px 0 13px',
          fontWeight: 600,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M2 4.5h9M8.5 2L11 4.5 8.5 7M12 9.5H3M5.5 7L3 9.5 5.5 12" />
        </svg>
        {other}
      </button>
      <button
        type="button"
        onClick={d.toggleTheme}
        aria-label={`Switch to ${otherTheme} theme`}
        style={{ ...button, padding: mobile ? (pro ? '0 12px' : '0 16px') : pro ? '0 10px' : '0 14px' }}
      >
        {otherTheme}
      </button>
    </>
  );
  const logo = (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill={LOGO_PURPLE}
        d="M11.782 0C8.37963 0 0 8.53443 0 11.9999C0 15.4654 8.37963 24 11.782 24C15.1844 24 23.5642 15.4653 23.5642 11.9999C23.5642 8.53458 15.1845 0 11.782 0ZM9.94598 18.8619C8.51124 18.4637 4.65378 11.5912 5.04481 10.1299C5.43584 8.66856 12.1834 4.73984 13.6181 5.1381C15.0529 5.5363 18.9104 12.4087 18.5194 13.87C18.1283 15.3314 11.3807 19.2602 9.94598 18.8619Z"
      />
    </svg>
  );
  const blockNumber = (
    <span data-quote-block={exec ? shown?.block : undefined} style={{ color: pro ? 'var(--ink)' : undefined }}>
      {block ?? '—'}
    </span>
  );

  return (
    <>
      {mobile ? (
        <header
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: pro ? 8 : 10,
            padding: pro ? '0 14px' : '12px 16px',
            minHeight: pro ? 60 : undefined,
            borderBottom: pro ? '1px solid var(--ln)' : undefined,
          }}
        >
          {logo}
          <b style={{ flex: 1, font: pro ? "700 16px 'Space Grotesk', sans-serif" : "700 18px 'Bricolage Grotesque', sans-serif" }}>
            propAMM
          </b>
          {buttons}
        </header>
      ) : (
        <header
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: pro ? '4px 28px' : '12px 32px',
            padding: pro ? '0 16px' : '18px 48px',
            minHeight: pro ? 48 : undefined,
            borderBottom: pro ? '1px solid var(--ln)' : undefined,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: pro ? 9 : 10,
              font: pro ? "700 15px 'Space Grotesk', sans-serif" : "700 18px 'Bricolage Grotesque', sans-serif",
            }}
          >
            {logo}
            <span>propAMM</span>
          </div>
          <nav
            aria-label="Main"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: pro ? 20 : 24,
              flex: '1 1 380px',
              font: pro ? "500 14px 'Space Grotesk', sans-serif" : undefined,
            }}
          >
            <TabLinks
              style={(on) =>
                pro
                  ? on
                    ? { padding: '14px 0 12px', borderBottom: '2px solid var(--ac)' }
                    : { padding: '14px 0', color: 'var(--mut)' }
                  : on
                    ? {
                        padding: '10px 0',
                        fontWeight: 600,
                        textDecoration: 'underline',
                        textDecorationThickness: 2,
                        textUnderlineOffset: 6,
                      }
                    : { padding: '10px 0', color: 'var(--mut)' }
              }
            />
          </nav>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: pro ? '6px 10px' : '8px 10px', color: 'var(--mut)' }}>
            {pro ? (
              <>
                <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <i style={{ width: 7, height: 7, borderRadius: '50%', background: live ? 'var(--ok)' : 'var(--mut)' }} />
                  {word}
                </span>
                <span style={{ margin: '0 10px' }}>Block {blockNumber}</span>
              </>
            ) : (
              <span style={{ marginRight: 10 }}>
                {live ? 'Live at block ' : word}
                {!live && block && ', last block '}
                {block && blockNumber}
              </span>
            )}
            {buttons}
          </div>
        </header>
      )}
      <span role="status" className="v2-hidden">
        {announced}
      </span>
      {notice && (
        <div
          data-notice
          style={{
            padding: mobile ? '10px 16px' : pro ? '8px 16px' : '10px 48px',
            background: 'var(--pn)',
            borderBottom: '1px solid var(--ln)',
          }}
        >
          {notice}
        </div>
      )}
    </>
  );
}

/** Phones navigate from the bottom of the screen; the header keeps only the two switches. */
export function PhoneNav({ view }: { view: View }) {
  return (
    <nav
      aria-label="Main"
      style={{
        position: 'sticky',
        bottom: 0,
        zIndex: 60,
        display: 'flex',
        background: 'var(--pn)',
        borderTop: '1px solid var(--ln)',
        paddingBottom: 'env(safe-area-inset-bottom)',
        ...(view === 'pro' ? { font: "500 13px 'Space Grotesk', sans-serif" } : { fontSize: 14 }),
      }}
    >
      <TabLinks
        style={(on) => ({
          flex: 1,
          minHeight: 52,
          display: 'grid',
          placeItems: 'center',
          borderTop: `3px solid ${on ? 'var(--ac)' : 'transparent'}`,
          ...(on ? { fontWeight: 600 } : { color: 'var(--mut)' }),
        })}
      />
    </nav>
  );
}
