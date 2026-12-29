import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useViewport } from '../lib/viewport';
import { useDashboard } from '../store';
import type { View } from './Shell';
import { Choice, DISPLAY, GROTESK } from './ui';

/** v2's own key: whoever dismissed v1's tour ('pamm-tour-dismissed') hasn't seen this one. */
const DISMISS_KEY = 'pamm-tour-v2-dismissed';
const dismissed = () => {
  try {
    return localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
};

/** Captures of the real pages, one per slide, view, theme and screen: `desktop-volume-pro-dark.webp`. */
const PICTURES = import.meta.glob<string>('./tour/*.webp', { eager: true, query: '?url', import: 'default' });

const SLIDES: readonly { id: string; title: string; text: Record<View, string> }[] = [
  {
    id: 'views',
    title: 'A new look, in two views',
    text: {
      standard: 'Standard answers in plain words: what a trade gets you, and who came out ahead.',
      pro: 'Pro puts every table, filter and chart on one dense screen, from the same live data.',
    },
  },
  {
    id: 'execution',
    title: 'Execution',
    text: {
      standard: 'Pick a side, a size and a pair. See which venue gives you the most, and what each size costs everywhere else.',
      pro: 'Every bid and ask over the last 60 seconds, depth, spreads, and all the markets propAMMs quote, live.',
    },
  },
  {
    id: 'volume',
    title: 'Volume',
    text: {
      standard: 'How much propAMMs traded, up to the latest block, and who handled it. Select a bar to see one day.',
      pro: 'Volume by day, week or month, running totals, market share, and the gas each venue burns updating its quotes.',
    },
  },
  {
    id: 'markouts',
    title: 'Markouts',
    text: {
      standard: 'Did traders beat the market? See it by venue and trade by trade, at once or up to a minute later.',
      pro: 'Each trade at 0, 5, 10, 30 and 60 seconds. Filter by side, size, venue and how it came through.',
    },
  },
  {
    id: 'leaderboard',
    title: 'Leaderboard',
    text: {
      standard: 'Which venues are ahead of the market 5 seconds after their trades, in dollars or per $10,000 traded.',
      pro: 'Results by venue, pool, address or route, the curve around each trade, and the best and worst single trades.',
    },
  },
];

/** What's new, over the page a visitor opened, on every visit until they tick the box. Its switch is the header's: the page behind follows. */
export function Tour({ view, setView }: { view: View; setView: (view: View) => void }) {
  const { theme } = useDashboard();
  const { mobile } = useViewport();
  const [open, setOpen] = useState(() => !dismissed());
  const [at, setAt] = useState(0);
  const [never, setNever] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!ref.current || ref.current.open) return;
    ref.current.showModal();
    // On the dialog itself, so its name is read first and no button starts out ringed.
    ref.current.focus();
  }, []);
  if (!open) return null;

  const pro = view === 'pro';
  const slide = SLIDES[at];
  const last = at === SLIDES.length - 1;
  const picture = (id: string) => PICTURES[`./tour/${mobile ? 'phone' : 'desktop'}-${id}-${view}-${theme}.webp`];
  const close = () => setOpen(false);
  const remember = (on: boolean) => {
    try {
      if (on) localStorage.setItem(DISMISS_KEY, '1');
      else localStorage.removeItem(DISMISS_KEY);
      setNever(on);
    } catch {
      /* private mode: the box stays as it was, as nothing was saved */
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.key === 'ArrowRight') setAt(Math.min(at + 1, SLIDES.length - 1));
    else if (e.key === 'ArrowLeft') setAt(Math.max(at - 1, 0));
  };

  const button: CSSProperties = {
    minHeight: mobile ? 44 : pro ? 34 : 42,
    padding: pro ? '0 14px' : '0 20px',
    borderRadius: pro ? 0 : 22,
    border: '1px solid var(--ln)',
    color: 'var(--ink)',
    fontWeight: 600,
    textAlign: 'center',
  };
  const gap = mobile ? 16 : pro ? 20 : 28;
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      className="v2-tour"
      aria-labelledby="tour-title"
      onClose={close}
      onKeyDown={onKeyDown}
      style={{
        // Narrower on a short window, so the picture leaves room for the buttons.
        width: mobile ? undefined : 'clamp(480px, (100dvh - 310px) * 16 / 9, min(760px, 100vw - 24px))',
        borderRadius: pro ? 0 : 20,
        border: pro ? '1px solid var(--ln)' : 0,
      }}
    >
      <div
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: `${pro ? 12 : 16}px ${gap}px` }}
      >
        <span style={{ color: 'var(--mut)' }}>
          What’s new, {at + 1} of {SLIDES.length}
        </span>
        <button type="button" onClick={close} style={{ minHeight: mobile ? 44 : 32, color: 'var(--mut)', textDecoration: 'underline' }}>
          Skip
        </button>
      </div>
      <div
        style={{
          height: mobile ? 'min(34dvh, (100vw - 24px) * 30 / 39)' : undefined,
          aspectRatio: mobile ? undefined : '16 / 9',
          background: 'var(--bg)',
          borderBlock: '1px solid var(--ln)',
        }}
      >
        <img
          key={picture(slide.id)}
          src={picture(slide.id)}
          alt=""
          style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'top' }}
        />
        {!last && <img src={picture(SLIDES[at + 1].id)} alt="" hidden />}
      </div>
      <div
        style={{
          padding: `${pro ? 16 : 20}px ${gap}px ${pro ? 4 : 8}px`,
          display: 'flex',
          flexDirection: mobile ? 'column' : 'row',
          alignItems: mobile ? 'stretch' : 'flex-start',
          justifyContent: 'space-between',
          gap: mobile ? 12 : 24,
        }}
      >
        <div aria-live="polite" style={{ flex: 1, minHeight: mobile ? (pro ? 118 : 130) : pro ? 84 : 96 }}>
          <h2
            id="tour-title"
            style={{ margin: '0 0 6px', font: pro ? `600 18px ${GROTESK}` : `600 ${mobile ? 22 : 24}px/1.15 ${DISPLAY}` }}
          >
            {slide.title}
          </h2>
          <p style={{ margin: 0, color: 'var(--mut)', textWrap: 'pretty' }}>
            {slide.text[view]}
            {at === 0 && (
              <>
                {' '}
                <span style={{ color: 'var(--ink)' }}>
                  Switch with the {pro ? 'Standard' : 'Pro'} button at the top of any page, or here. Light and dark are beside it.
                </span>
              </>
            )}
          </p>
        </div>
        {/* Standard's pill is the colour of the card it sits on here. */}
        <div style={{ '--pn': 'var(--bg)' } as CSSProperties}>
          <Choice
            view={view}
            label="View"
            options={[
              ['standard', 'Standard'],
              ['pro', 'Pro'],
            ]}
            value={view}
            onChange={setView}
            fill={mobile}
          />
        </div>
      </div>
      {/* On a screen too short for the whole tour, its buttons stay in sight. */}
      <div
        style={{
          position: 'sticky',
          bottom: 0,
          background: 'var(--pn)',
          padding: `8px ${gap}px ${pro ? 16 : 20}px`,
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: mobile ? '4px 10px' : 10,
        }}
      >
        <label
          style={{
            flex: '1 1 180px',
            minHeight: mobile ? 44 : undefined,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            cursor: 'pointer',
          }}
        >
          <input
            type="checkbox"
            checked={never}
            onChange={(e) => remember(e.currentTarget.checked)}
            style={{ width: 16, height: 16, margin: 0, accentColor: 'var(--ac)' }}
          />
          Don’t show this again
        </label>
        <div style={{ flex: mobile ? '1 1 100%' : undefined, display: 'flex', gap: 10 }}>
          {at > 0 && (
            <button type="button" onClick={() => setAt(at - 1)} style={{ ...button, flex: mobile ? 1 : undefined }}>
              Back
            </button>
          )}
          <button
            type="button"
            onClick={() => (last ? close() : setAt(at + 1))}
            style={{ ...button, flex: mobile ? 1 : undefined, border: 0, background: 'var(--ac)', color: 'var(--on)' }}
          >
            {last ? 'Done' : 'Next'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
