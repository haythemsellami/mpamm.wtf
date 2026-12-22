// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { VenuePicker } from './VenuePicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('Enter toggles the highlighted venue, the filter narrows the rows, all acts on the filtered rows', () => {
  const venues = [
    { id: 'a', name: 'Alpha', color: '#f00', on: true },
    { id: 'b', name: 'Beta', color: '#0f0', on: false },
    { id: 'c', name: 'Alps', color: '#00f', on: false },
  ];
  const onToggle = vi.fn(),
    el = document.createElement('div'),
    root = createRoot(el);
  document.body.append(el);
  act(() => root.render(<VenuePicker venues={venues} onToggle={onToggle} />));
  const trigger = el.querySelector('button[aria-haspopup]') as HTMLButtonElement;
  act(() => trigger.click());
  expect(el.querySelectorAll('[role="option"]')).toHaveLength(3);
  const input = () => el.querySelector('input[role="combobox"]') as HTMLInputElement;
  const press = (key: string) =>
    act(() => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
  press('ArrowDown');
  press('Enter');
  expect(onToggle).toHaveBeenCalledWith('b');
  onToggle.mockClear();
  act(() => [...el.querySelectorAll('button')].find((b) => b.textContent === 'all')!.click());
  expect(onToggle.mock.calls.map((c) => c[0])).toEqual(['b', 'c']); // only the rows that were off
  const open = () => el.querySelector('[role="listbox"]') !== null;
  const blur = (from: Element, to: Element | null) =>
    act(() => {
      from.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: to }));
    });
  blur(trigger, input());
  expect(open()).toBe(true); // the trigger handing focus to the filter input
  expect(trigger.getAttribute('aria-label')).toBe('1/3 venues');
  blur(
    input(),
    [...el.querySelectorAll('button')].find((b) => b.textContent === 'all')!,
  );
  expect(open()).toBe(true); // Tab to a control inside the picker
  const outside = document.body.appendChild(document.createElement('button'));
  blur(input(), outside);
  expect(open()).toBe(false); // Tab out
  act(() => trigger.click());
  expect(open()).toBe(true);
  blur(input(), null);
  expect(open()).toBe(false); // a press outside lands focus on nothing
  act(() => trigger.click());
  press('Escape');
  expect(open()).toBe(false);
  expect(document.activeElement).toBe(trigger); // Esc hands focus back to the trigger
  outside.remove();
  act(() => root.unmount());
  el.remove();
});
