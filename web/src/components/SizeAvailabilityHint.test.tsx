import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { fileURLToPath } from 'node:url';
import type { DepthSnapshot, QuoteSnapshot, VenueMeta } from '@shared';
import { advanceTimersAsync, freshImport } from '@shared/test-utils';

// snapshot the real module before mocking it, so later test files get it back (bun's mock.module is process-wide and mutates the namespace in place)
const realApi = { ...(await import('../lib/api')) };
const connectLiveDepth = mock((_market: string, _callback: (depth: DepthSnapshot) => void): (() => void) => () => {});
mock.module('../lib/api', () => ({ connectLiveDepth }));
const { SizeAvailabilityHint } = await freshImport<typeof import('./SizeAvailabilityHint.tsx')>(fileURLToPath(new URL('./SizeAvailabilityHint.tsx', import.meta.url)));
afterAll(() => { mock.module('../lib/api', () => realApi); });

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, container: HTMLDivElement, receive: (depth: DepthSnapshot) => void;
const venue: VenueMeta = { id: 'venue', name: 'Venue', kind: 'amm', role: 'venue', color: { light: '#000', dark: '#fff' } };
const quotes: QuoteSnapshot = { block: 1, monUsd: 1, ts: 1, rows: [{ venueId: 'reference', market: 'MON/USDC', sizeUsd: 1000,
  bidPx: 1, askPx: 1, bidBps: 0, askBps: 0, spreadBps: 0, feeBps: 0, filledFull: true, ts: 1 }] };
const depth = (ts = Date.now()): DepthSnapshot => ({ market: 'MON/USDC', asOfBlock: 1, ts, refMid: 1,
  venues: [{ venueId: 'venue', maxNotional: 100, points: [{ notional: 100, bidBps: 1 }] }] });
beforeEach(async () => {
  jest.useFakeTimers(); connectLiveDepth.mockReset();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  connectLiveDepth.mockImplementation((_market, callback) => { receive = callback; return () => {}; });
  await act(async () => root.render(<SizeAvailabilityHint market="MON/USDC" size={1000} venues={[venue]} quotes={quotes} />));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); jest.useRealTimers(); });

describe('depth availability freshness', () => {
  it('expires without another quote, depth message or parent render', async () => {
    await act(async () => receive(depth(Date.now() - 4_000)));
    expect(container.textContent).toContain('Venue has no $1k quote');
    await act(async () => advanceTimersAsync(1_001));
    expect(container.textContent).toBe('');
  });

  it('renews the expiry when a fresh depth snapshot arrives', async () => {
    await act(async () => receive(depth()));
    await act(async () => advanceTimersAsync(4_000));
    await act(async () => receive(depth()));
    await act(async () => advanceTimersAsync(1_001));
    expect(container.textContent).toContain('Venue has no $1k quote');
    await act(async () => advanceTimersAsync(4_000));
    expect(container.textContent).toBe('');
  });
});
