import type { CSSProperties, ReactNode } from 'react';
import { niceMax, tone } from './format';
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
            flex: !fill ? undefined : pro ? 1 : '1 1 auto',
            ...(pro
              ? { minHeight: fill ? 46 : 34, padding: fill ? 0 : '0 12px' }
              : { minHeight: 46, padding: fill ? '0 8px' : '0 22px', borderRadius: 24, fontSize: fill ? 16 : undefined }),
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
        {sub && (
          <p style={{ margin: 0, fontSize: mobile ? 17 : 20, lineHeight: 1.45, color: 'var(--mut)', maxWidth: '80ch', textWrap: 'pretty' }}>
            {sub}
          </p>
        )}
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

export function FactRows({ facts, height }: { facts: readonly (readonly [string, ReactNode])[]; height: number }) {
  return (
    <>
      {facts.map(([k, v]) => (
        <div
          key={k}
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            gap: 12,
            minHeight: height,
            alignItems: 'center',
            borderTop: '1px solid var(--ln)',
          }}
        >
          <span style={{ color: 'var(--mut)' }}>{k}</span>
          <span>{v}</span>
        </div>
      ))}
    </>
  );
}

/** Pro's selected item: its name, then one ruled line per fact. */
export function Facts({
  name,
  note,
  color,
  facts,
}: {
  name: string;
  note?: string;
  color: string;
  facts: readonly (readonly [string, ReactNode])[];
}) {
  return (
    <div style={{ marginTop: 'auto', borderTop: '1px solid var(--ln)', padding: '14px 16px 16px', background: 'var(--pn)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 8 }}>
        <i style={{ width: 10, height: 10, background: color }} />
        <h2 style={{ margin: 0, font: `600 18px ${GROTESK}` }}>{name}</h2>
        {note && <span style={{ marginLeft: 'auto', color: 'var(--mut)' }}>{note}</span>}
      </div>
      <FactRows facts={facts} height={30} />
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

/** One of Pro's filters: its name over its options. */
export function Filter<T extends string>({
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

/** One bar per moment after a trade, up for a gain and down for a loss, all on one scale. */
export function Steps({
  steps,
  height,
  size,
  gap,
  on,
  middle,
}: {
  steps: readonly { label: string; value: number | null; text: string }[];
  /** Fills what its column leaves when not given. */
  height?: number;
  size: number;
  gap: number;
  on?: number;
  /** Keeps the market price in the middle, whichever way the bars go. */
  middle?: boolean;
}) {
  const values = steps.map((s) => s.value ?? 0);
  const max = niceMax(Math.max(0.01, ...values.map(Math.abs)) * 1.02);
  const down = middle || values.some((x) => x < 0),
    up = middle || values.some((x) => x > 0) || !down;
  const bar = (x: number): CSSProperties => ({
    display: 'block',
    width: '100%',
    height: x > 0 ? `${Math.max(2, (x / max) * 100)}%` : 0,
  });
  return (
    <div style={{ ...(height ? { height } : { flex: 1, minHeight: 210 }), display: 'flex', gap }}>
      {steps.map(({ label, value, text }, i) => (
        <div key={label} style={{ flex: '1 1 0', minWidth: 0, display: 'flex', flexDirection: 'column', textAlign: 'center' }}>
          <div
            style={{
              color: tone(value),
              whiteSpace: 'nowrap',
              // Five dollar figures side by side touch at 17px, on a phone or in a narrow card.
              ...(size > 13 ? { font: `600 clamp(13px, 3.9vw, 16px) ${DISPLAY}` } : { fontSize: size, fontWeight: i === on ? 700 : 400 }),
            }}
          >
            {text}
          </div>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', margin: size > 13 ? '8px 0' : '5px 0' }}>
            <div style={{ flex: `${up ? 1 : 0} 1 0`, display: 'flex', alignItems: 'flex-end', borderBottom: '1px solid var(--mut)' }}>
              <i style={{ ...bar(values[i]), background: tone(value) }} />
            </div>
            <div style={{ flex: `${down ? 1 : 0} 1 0` }}>
              <i style={{ ...bar(-values[i]), background: tone(value) }} />
            </div>
          </div>
          <div style={{ fontSize: size, color: 'var(--mut)' }}>{label}</div>
        </div>
      ))}
    </div>
  );
}

export interface Line {
  key: string;
  name: string;
  color: string;
  /** Each point's place across the plot, 0 to 1, and its value. */
  points: readonly (readonly [x: number, y: number])[];
  strong?: boolean;
  dashed?: boolean;
}

/** Moves labels at least `gap` apart, in percent of the plot, in the order their lines end. */
export function spread<T extends { y: number }>(labels: readonly T[], gap: number): T[] {
  const out = labels.map((l) => ({ ...l })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < out.length; i++) out[i].y = Math.max(out[i].y, out[i - 1].y + gap);
  if (out.length && out[out.length - 1].y > 100) {
    out[out.length - 1].y = 100;
    for (let i = out.length - 2; i >= 0; i--) out[i].y = Math.min(out[i].y, out[i + 1].y - gap);
  }
  return out;
}

/** Lines over round values, each named where it ends if `right` leaves room. A strong line stands out from the rest. */
export function Lines({
  label,
  lines,
  ticks,
  tickText,
  height,
  left,
  right,
  size,
  gap = 0,
  mark,
  clip,
  children,
}: {
  label: string;
  lines: readonly Line[];
  /** Lowest first; the outer two are the plot's edges. */
  ticks: readonly number[];
  tickText: (v: number) => string;
  height: number;
  left: number;
  right: number;
  size: number;
  gap?: number;
  /** Cuts lines off at the plot's edges. */
  clip?: boolean;
  /** A vertical rule, 0 to 1 across. */
  mark?: number;
  children?: ReactNode;
}) {
  const lo = ticks[0],
    hi = ticks[ticks.length - 1];
  const y = (v: number) => (1 - (v - lo) / (hi - lo || 1)) * 100;
  const strong = lines.some((l) => l.strong);
  const dot = size > 13;
  return (
    <div style={{ display: 'flex', height, fontSize: size }}>
      <div style={{ flex: 'none', width: left, position: 'relative', color: 'var(--mut)' }}>
        {ticks.map((v) => (
          <span key={v} style={{ position: 'absolute', top: `${y(v)}%`, transform: 'translateY(-50%)', whiteSpace: 'nowrap' }}>
            {tickText(v)}
          </span>
        ))}
      </div>
      <div style={{ flex: 1, minWidth: 0, position: 'relative' }}>
        {ticks.map((v) => (
          <i
            key={v}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              height: 1,
              top: `${y(v)}%`,
              background: v === 0 ? 'var(--mut)' : 'var(--ln)',
            }}
          />
        ))}
        {mark !== undefined && (
          <i style={{ position: 'absolute', top: 0, bottom: 0, left: `${mark * 100}%`, width: 1, background: 'var(--mut)' }} />
        )}
        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          width="100%"
          height="100%"
          role="img"
          aria-label={label}
          style={{ position: 'absolute', inset: 0, display: 'block', overflow: clip ? 'hidden' : 'visible' }}
        >
          {lines.map((l) => (
            <path
              key={l.key}
              d={`M${l.points.map(([px, v]) => `${(px * 100).toFixed(2)} ${y(v).toFixed(2)}`).join('L')}`}
              fill="none"
              stroke={l.color}
              strokeWidth={dot ? (l.strong ? 4 : 2) : l.strong ? 3.5 : 1.8}
              strokeDasharray={l.dashed ? '5 4' : undefined}
              opacity={!strong || l.strong ? 1 : 0.6}
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
            />
          ))}
        </svg>
        {children}
      </div>
      {right > 0 && (
        <div style={{ flex: 'none', width: right, position: 'relative' }}>
          {spread(
            lines.map((l) => ({ l, y: y(l.points[l.points.length - 1][1]) })),
            gap,
          ).map(({ l, y: top }) => (
            <span
              key={l.key}
              title={l.name}
              style={{
                position: 'absolute',
                left: 10,
                right: 0,
                top: `${top}%`,
                transform: 'translateY(-50%)',
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                fontWeight: l.strong ? 700 : 400,
              }}
            >
              <i style={{ flex: 'none', width: 10, height: dot ? 10 : 3, borderRadius: dot ? '50%' : 0, background: l.color }} />
              <span style={CLIP}>{l.name}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Until the chosen period arrives a page shows the one before, under its own name. A quick answer never dims it. */
export function Busy({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <div
      aria-busy={on}
      style={{ flex: 1, display: 'flex', flexDirection: 'column', opacity: on ? 0.5 : 1, transition: on ? 'opacity .1s .2s' : undefined }}
    >
      {children}
    </div>
  );
}
