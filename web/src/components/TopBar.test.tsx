import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, expect, it, jest, mock } from 'bun:test';
import { advanceTimersAsync } from '@shared/test-utils';

const dashboard = { tab: 'exec', quotes: { block: 101, monUsd: 1, ts: 0 },
  state: { block: 99, monUsd: 1, source: 'sim' }, conn: 'live', theme: 'dark', toggleTheme: () => {}, set: () => {} };
// Swap the store and viewport hooks for this file only; the real modules are restored afterwards.
const realStore = { ...(await import('../store')) };
const realViewport = { ...(await import('../lib/viewport')) };
mock.module('../store', () => ({ useDashboard: () => dashboard }));
mock.module('../lib/viewport', () => ({ useViewport: () => ({ mobile: false, tablet: false }) }));
const { TopBar } = await import('./TopBar');
afterAll(() => {
  mock.module('../store', () => realStore);
  mock.module('../lib/viewport', () => realViewport);
});

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  jest.useFakeTimers(); dashboard.tab = 'exec'; dashboard.quotes = { block: 101, monUsd: 1, ts: Date.now() };
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); jest.useRealTimers(); });
it('advances with quotes while the slower state snapshot remains unchanged, and ages a stalled frame', async () => {
  await act(async () => root.render(<TopBar />));
  expect(container.querySelector('[data-quote-block]')?.textContent).toBe('101');
  await act(async () => advanceTimersAsync(300));
  dashboard.quotes = { ...dashboard.quotes, block: 102, ts: Date.now() };
  await act(async () => root.render(<TopBar />));
  expect(container.querySelector('[data-quote-block]')?.textContent).toBe('102');
  await act(async () => advanceTimersAsync(1_500));
  expect(container.textContent).toContain('STALE');
  dashboard.quotes = { ...dashboard.quotes, block: 103, ts: Date.now() };
  await act(async () => root.render(<TopBar />));
  expect(container.textContent).not.toContain('STALE');
});
it('uses the state block on pages that do not subscribe to quotes', async () => {
  dashboard.tab = 'volume'; await act(async () => root.render(<TopBar />));
  expect(container.textContent).toContain('BLOCK 99');
  expect(container.querySelector('[data-quote-block]')).toBeNull();
});
