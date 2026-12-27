import { useEffect, useLayoutEffect, useState, type CSSProperties } from 'react';
import { TimingOverlay } from '../components/TimingOverlay';
import { useViewport } from '../lib/viewport';
import { useDashboard } from '../store';
import { ExecutionTab } from '../tabs/Execution';
import { MONO } from '../theme';
import { Leaderboard } from './Leaderboard';
import { Markouts } from './Markouts';
import { Header, PhoneNav, type View } from './Shell';
import { Volume } from './Volume';
import './v2.css';

const VIEW_KEY = 'pamm-view';
const initialView = (): View => {
  try {
    return localStorage.getItem(VIEW_KEY) === 'pro' ? 'pro' : 'standard';
  } catch {
    return 'standard';
  }
};

const PAGE: Record<View, CSSProperties> = {
  standard: { fontFamily: "'Instrument Sans', 'Helvetica Neue', Arial, sans-serif", fontSize: 15, fontVariantNumeric: 'tabular-nums' },
  pro: { fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, monospace", fontSize: 13 },
};

/** The v2 dashboard, opened with `?ui=v2` until it replaces v1 (docs/dashboard-v2.md). */
export default function AppV2() {
  const { tab, set } = useDashboard();
  const { mobile } = useViewport();
  const [view, setView] = useState(initialView);
  // The tokens in v2.css are keyed by it; the theme attribute is the store's.
  useLayoutEffect(() => {
    document.documentElement.dataset.view = view;
  }, [view]);
  // The design opens the leaderboard on 30 days; v1, whose default the store holds, on 24 hours.
  useEffect(() => {
    set('lbWin', '30D');
    // Once: `set` is a new function on every store update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const choose = (next: View) => {
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* private mode */
    }
  };

  return (
    <div style={{ ...PAGE[view], minHeight: '100vh', display: 'flex', flexDirection: 'column', color: 'var(--ink)', lineHeight: 1.4 }}>
      <Header view={view} setView={choose} />
      <main tabIndex={-1} style={{ flex: 1, minWidth: 0, outline: 'none', display: 'flex', flexDirection: 'column' }}>
        {tab === 'volume' ? (
          <Volume view={view} />
        ) : tab === 'leaderboard' ? (
          <Leaderboard view={view} />
        ) : tab === 'markouts' ? (
          <Markouts view={view} />
        ) : (
          // v1's tabs, in v1's type, until each one's v2 page replaces it
          <div style={{ fontFamily: MONO, fontSize: 16, lineHeight: 'normal', color: 'var(--text)' }}>
            {tab === 'exec' && <ExecutionTab />}
          </div>
        )}
      </main>
      {/* AGPL §13: a hosted (possibly modified) instance must offer its users the
          source. This link is that offer, so it stays although the design has none. */}
      <footer
        style={{
          padding: mobile ? '12px 16px' : view === 'pro' ? '10px 16px' : '0 48px 24px',
          color: 'var(--mut)',
          ...(view === 'pro' ? { borderTop: '1px solid var(--ln)' } : { width: '100%', maxWidth: 1520, margin: '0 auto' }),
        }}
      >
        <a href="https://github.com/haythemsellami/mpamm.wtf" target="_blank" rel="noreferrer" style={{ textDecoration: 'underline' }}>
          Source code
        </a>
        , AGPL-3.0
      </footer>
      <TimingOverlay />
      {mobile && <PhoneNav view={view} />}
    </div>
  );
}
