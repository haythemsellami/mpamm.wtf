import type { CSSProperties, ReactNode } from 'react';
import type { View } from './Shell';

export const DISPLAY = "'Bricolage Grotesque', sans-serif";
export const GROTESK = "'Space Grotesk', sans-serif";
/** A dot and a number line up best on a row that never wraps. */
export const CLIP: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };

/** One choice out of a few: Standard's pill, Pro's ruled row. `fill` spans the width, as phones do. */
export function Choice<T extends string | number>({
  view,
  label,
  options,
  value,
  onChange,
  fill,
}: {
  view: View;
  label: string;
  options: readonly (readonly [value: T, text: string])[];
  value: T;
  onChange: (value: T) => void;
  fill?: boolean;
}) {
  const pro = view === 'pro';
  return (
    <div
      role="group"
      aria-label={label}
      style={{
        display: 'flex',
        width: fill ? '100%' : undefined,
        ...(pro
          ? fill
            ? { borderBottom: '1px solid var(--ln)' }
            : { border: '1px solid var(--ln)' }
          : { flexWrap: fill ? undefined : 'wrap', padding: 4, borderRadius: 30, background: 'var(--pn)' }),
      }}
    >
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          aria-pressed={v === value}
          onClick={() => onChange(v)}
          style={{
            background: v === value ? 'var(--ac)' : 'transparent',
            color: v === value ? 'var(--on)' : 'var(--ink)',
            whiteSpace: 'nowrap',
            textAlign: 'center',
            flex: fill ? 1 : undefined,
            ...(pro
              ? { minHeight: fill ? 46 : 34, padding: fill ? 0 : '0 12px' }
              : { minHeight: 46, padding: fill ? '0 4px' : '0 22px', borderRadius: 24, fontSize: fill ? 16 : undefined }),
          }}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/** Standard's page: the choices, then the answer in one sentence, then the cards. */
export function StandardPage({
  mobile,
  controls,
  headline,
  sub,
  children,
}: {
  mobile: boolean;
  controls: ReactNode;
  headline: string;
  sub: string;
  children: ReactNode;
}) {
  return (
    <div
      style={{
        width: '100%',
        maxWidth: 1520,
        margin: '0 auto',
        padding: mobile ? '8px 16px 24px' : '28px 48px 48px',
        display: 'flex',
        flexDirection: 'column',
        gap: mobile ? 16 : 32,
      }}
    >
      <section style={{ display: 'flex', flexDirection: 'column', gap: mobile ? 14 : 20 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px 20px', font: `600 24px ${DISPLAY}` }}>
          {controls}
        </div>
        <h1
          style={{
            margin: 0,
            font: mobile ? `700 38px/1.04 ${DISPLAY}` : `700 clamp(34px, 4.6vw, 66px)/1.02 ${DISPLAY}`,
            letterSpacing: '-0.03em',
            maxWidth: '21ch',
            textWrap: 'balance',
          }}
        >
          {headline}
        </h1>
        {sub && <p style={{ margin: 0, fontSize: mobile ? 17 : 20, color: 'var(--mut)' }}>{sub}</p>}
      </section>
      {children}
    </div>
  );
}

export const cardStyle = (mobile: boolean): CSSProperties => ({
  minWidth: 0,
  background: 'var(--pn)',
  borderRadius: 20,
  padding: mobile ? '18px 16px' : '24px 28px',
});
export const cardTitle = (mobile: boolean): CSSProperties => ({ margin: 0, font: `600 ${mobile ? 19 : 22}px ${DISPLAY}` });
export const PRO_TITLE: CSSProperties = { margin: 0, font: `600 15px ${GROTESK}` };

/** Pro's row of figures. */
export function Figures({ mobile, items }: { mobile: boolean; items: readonly (readonly [label: string, value: string, note: string])[] }) {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: mobile ? 'repeat(2, minmax(0, 1fr))' : 'repeat(auto-fit, minmax(152px, 1fr))',
        borderBottom: '1px solid var(--ln)',
      }}
    >
      {items.map(([label, value, note]) => (
        <div
          key={label}
          style={{
            padding: mobile ? '10px 14px' : '10px 16px 11px',
            borderRight: '1px solid var(--ln)',
            borderBottom: mobile ? '1px solid var(--ln)' : undefined,
          }}
        >
          <div style={{ color: 'var(--mut)', fontSize: 12 }}>{label}</div>
          <div style={{ fontSize: 20, fontWeight: 600 }}>{value}</div>
          <div style={{ color: 'var(--mut)', fontSize: 12, whiteSpace: 'nowrap' }}>{note}</div>
        </div>
      ))}
    </div>
  );
}

/** Pro's selected item: its name, then one ruled line per fact. */
export function Facts({ name, color, facts }: { name: string; color: string; facts: readonly (readonly [string, string])[] }) {
  return (
    <div style={{ marginTop: 'auto', borderTop: '1px solid var(--ln)', padding: '14px 16px 16px', background: 'var(--pn)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 8 }}>
        <i style={{ width: 10, height: 10, background: color }} />
        <h2 style={{ margin: 0, font: `600 18px ${GROTESK}` }}>{name}</h2>
      </div>
      {facts.map(([k, v]) => (
        <div
          key={k}
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            gap: 12,
            minHeight: 30,
            alignItems: 'center',
            borderTop: '1px solid var(--ln)',
          }}
        >
          <span style={{ color: 'var(--mut)' }}>{k}</span>
          <span>{v}</span>
        </div>
      ))}
    </div>
  );
}

/** Values down the left of a plot, first on top. */
export function AxisY({ labels, width, size }: { labels: readonly string[]; width: number; size: number }) {
  return (
    <div
      style={{
        flex: 'none',
        width,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        color: 'var(--mut)',
        fontSize: size,
        lineHeight: 1,
      }}
    >
      {labels.map((t, i) => (
        <span key={i}>{t}</span>
      ))}
    </div>
  );
}
