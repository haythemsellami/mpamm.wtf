import { useId, useRef, useState } from 'react';
import { C } from '../theme';

const MENU_W = 232;

/** The VENUES control: a filterable multi-select listbox (↑↓ move, Enter toggles, Esc closes); "all" / "none" act on the filtered rows.
 *  Focus stays in the filter input, so focus leaving the picker (Tab, a press outside) closes it. */
export function VenuePicker({
  venues,
  onToggle,
}: {
  venues: readonly { id: string; name: string; color: string; on: boolean }[];
  onToggle: (id: string) => void;
}) {
  const [open, setOpen] = useState(false),
    [q, setQ] = useState(''),
    [at, setAt] = useState(0),
    [side, setSide] = useState<'left' | 'right'>('right'),
    uid = useId();
  const root = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null),
    input = useRef<HTMLInputElement>(null);
  const rows = venues.filter((v) => v.name.toLowerCase().includes(q.trim().toLowerCase())),
    row = Math.min(at, rows.length - 1);
  const on = venues.filter((v) => v.on).length;
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <div
      ref={root}
      style={{ position: 'relative' }}
      onBlur={(e) => {
        if (!root.current?.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      {/* no focus on press: Safari/Firefox blur the filter with no relatedTarget, which would close and the click reopen */}
      <button
        ref={trigger}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${on}/${venues.length} venues`}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          if (open) return close();
          // hang the menu from the trigger's left edge unless that runs it off the right of the screen (the focused
          // filter would scroll the page sideways): the trigger ends the row on desktop and can sit mid-row on narrower screens
          setSide(e.currentTarget.getBoundingClientRect().left + MENU_W > document.documentElement.clientWidth ? 'right' : 'left');
          setQ('');
          setAt(0);
          setOpen(true);
        }}
        style={{
          minWidth: 128,
          padding: '4px 9px',
          borderRadius: 4,
          cursor: 'pointer',
          fontSize: 11,
          color: C.text,
          border: `1px solid ${open ? C.accent : 'var(--pill-border)'}`,
        }}
      >
        {on}/{venues.length} venues {open ? '▴' : '▾'}
      </button>
      {open && (
        <div
          className="venue-menu"
          onMouseDown={(e) => {
            if (e.target !== input.current) e.preventDefault();
          }}
          style={{
            position: 'absolute',
            top: 'calc(100% + 4px)',
            [side]: 0,
            width: `min(${MENU_W}px, calc(100vw - 16px))`,
            zIndex: 30,
            background: C.panel,
            border: `1px solid ${C.line}`,
            fontSize: 11,
          }}
        >
          <input
            ref={input}
            autoFocus
            role="combobox"
            aria-expanded
            aria-controls={`${uid}-l`}
            aria-activedescendant={rows[row] && `${uid}-${rows[row].id}`}
            aria-label="Filter venues"
            placeholder="filter venues"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setAt(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') rows[row] && onToggle(rows[row].id);
              else if (e.key === 'Escape') close();
              else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                const next = Math.min(rows.length - 1, Math.max(0, row + (e.key === 'ArrowDown' ? 1 : -1)));
                setAt(next);
                if (rows[next]) document.getElementById(`${uid}-${rows[next].id}`)?.scrollIntoView?.({ block: 'nearest' });
              } else return;
              e.preventDefault();
            }}
            style={{
              width: '100%',
              padding: '9px 11px',
              border: 0,
              borderBottom: `1px solid ${C.line2}`,
              background: 'transparent',
              color: C.text,
              font: 'inherit',
              outline: 'none',
            }}
          />
          <div id={`${uid}-l`} role="listbox" aria-multiselectable aria-label="Venues" style={{ maxHeight: 320, overflowY: 'auto' }}>
            {rows.map((v, i) => (
              <div
                key={v.id}
                id={`${uid}-${v.id}`}
                role="option"
                aria-selected={v.on}
                onClick={() => onToggle(v.id)}
                onMouseMove={i === row ? undefined : () => setAt(i)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '5px 11px',
                  cursor: 'pointer',
                  color: v.on ? C.text : C.faint2,
                  background: i === row ? 'var(--accent-dim)' : 'transparent',
                }}
              >
                <input type="checkbox" checked={v.on} readOnly tabIndex={-1} style={{ margin: 0 }} />
                <span style={{ width: 7, height: 7, borderRadius: '50%', background: v.on ? v.color : C.ghost }} />
                {v.name}
              </div>
            ))}
          </div>
          <div style={{ padding: '6px 11px', borderTop: `1px solid ${C.line3}` }}>
            {[true, false].map((on) => (
              <button
                key={String(on)}
                type="button"
                style={{ background: 'none', border: 0, padding: 0, marginRight: 10, color: C.accent, cursor: 'pointer', font: 'inherit' }}
                onClick={() => rows.forEach((v) => v.on !== on && onToggle(v.id))}
              >
                {on ? 'all' : 'none'}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
