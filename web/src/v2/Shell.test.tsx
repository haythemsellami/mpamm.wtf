// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Header } from './Shell';

const { dashboard, viewport } = vi.hoisted(() => ({
  dashboard: { tab: 'exec', conn: 'live', theme: 'light', quotes: { block: 101 }, quotesObserved: true, state: { block: 99 } as object },
  viewport: { mobile: false },
}));
vi.mock('../store', () => ({ useDashboard: () => dashboard }));
vi.mock('../lib/viewport', () => ({ useViewport: () => viewport }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, container: HTMLDivElement;
const render = () => act(async () => root.render(<Header view="standard" setView={() => {}} />));
const notice = () => container.querySelector('[data-notice]')?.textContent;
const announced = () => container.querySelector('[role="status"]')!.textContent;
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(dashboard, { tab: 'exec', conn: 'live', quotes: { block: 101 }, quotesObserved: true, state: { block: 99 } });
  viewport.mobile = false;
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it('says Live only while blocks arrive, and counts a stall', async () => {
  await render();
  expect(container.textContent).toContain('Live at block 101');
  expect(notice()).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(3_100));
  expect(container.textContent).toContain('Stalled, last block 101');
  expect(notice()).toContain('No new quotes for 3s');
  expect(announced()).toBe('No new quotes.');
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(notice()).toContain('No new quotes for 4s');
  expect(announced()).toBe('No new quotes.');
  dashboard.quotes = { block: 102 };
  await render();
  expect(container.textContent).toContain('Live at block 102');
  expect(notice()).toBeUndefined();
  expect(announced()).toBe('');
});

it('says when trades trail the chain, on a phone too', async () => {
  Object.assign(dashboard, { tab: 'volume', state: { block: 99, tail: { held: true, block: 42, lagMs: 3 * 3_600_000 } } });
  viewport.mobile = true;
  await render();
  expect(notice()).toContain('stopped at block 42, about 3.0h ago');
});

it('tells a phone, which has no status in its header, that it is reconnecting', async () => {
  dashboard.conn = 'reconnecting';
  viewport.mobile = true;
  await render();
  expect(notice()).toBe('Reconnecting…');
});

it('is not live before the first block', async () => {
  dashboard.quotes = { block: 0 };
  await render();
  expect(container.textContent).toContain('Connecting');
  expect(container.textContent).not.toContain('Live');
});

it('allows the other tabs their slower state frames, then reports the stall beside the trade lag', async () => {
  Object.assign(dashboard, { tab: 'volume', state: { block: 99, tail: { held: false, block: 42, lagMs: 300_000 } } });
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(4_000));
  expect(container.textContent).toContain('Live at block 99');
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(notice()).toMatch(/^No new block for 6s, last block 99\..* about 5m behind/);
});

it("waits for the first quote rather than calling bootstrap's chain head live", async () => {
  dashboard.quotesObserved = false;
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  expect(container.textContent).toContain('Waiting for quotes');
  expect(container.textContent).not.toMatch(/Live|Stalled/);
});

it('keeps a frozen chain stalled across a change of tab', async () => {
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(6_100));
  dashboard.tab = 'volume';
  await render();
  expect(notice()).toContain('No new block for 6s, last block 99');
});
