import { afterEach, describe, expect, it, jest, mock } from 'bun:test';
import { advanceTimersAsync, waitFor } from '@shared/test-utils';
import { DepthScheduler } from '../scheduler.js';
afterEach(() => jest.useRealTimers());
const head = (number: bigint) => ({ number, observedAt: Date.now() });
type Compute = ConstructorParameters<typeof DepthScheduler>[0];
// bun's fake timers leave setImmediate real, and the scheduler's demand burst uses it.
const yieldMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('depth block scheduling', () => {
  it('prices all demanded markets in one pass, without idle or repeated block work', async () => {
    const compute = mock<Compute>(async () => {});
    const scheduler = new DepthScheduler(compute);
    scheduler.observe(head(100n));
    expect(compute).not.toHaveBeenCalled();
    scheduler.demand('MON/USDC', true);
    scheduler.demand('BTC/USDC', true);
    scheduler.demand('ETH/USDC', true);
    await waitFor(() => expect(compute).toHaveBeenCalledTimes(1));
    expect(compute.mock.calls[0]).toEqual([['MON/USDC', 'BTC/USDC', 'ETH/USDC'], expect.objectContaining({ number: 100n })]);
    scheduler.observe(head(101n));
    await waitFor(() => expect(compute).toHaveBeenCalledTimes(2));
    expect(compute.mock.calls[1]).toEqual([['MON/USDC', 'BTC/USDC', 'ETH/USDC'], expect.objectContaining({ number: 101n })]);
    scheduler.observe(head(101n));
    await Promise.resolve();
    expect(compute).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });
  it('coalesces slow work and removes withdrawn demand without overlapping a pass', async () => {
    let release!: () => void;
    const compute = mock<Compute>(async () => { await new Promise<void>((resolve) => { release = resolve; }); });
    const scheduler = new DepthScheduler(compute);
    scheduler.demand('MON/USDC', true); scheduler.demand('BTC/USDC', true);
    scheduler.observe(head(100n));
    await waitFor(() => expect(compute).toHaveBeenCalledTimes(1));
    scheduler.observe(head(101n)); scheduler.observe(head(102n));
    scheduler.demand('BTC/USDC', false);
    expect(compute).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(compute).toHaveBeenCalledTimes(2));
    expect(compute.mock.calls[1]).toEqual([['MON/USDC'], expect.objectContaining({ number: 102n })]);
    scheduler.stop(); release();
  });
  it.each(['withdraw', 'stop'])('cancels a queued subscription burst on %s', async (action) => {
    jest.useFakeTimers();
    const compute = mock<Compute>(async () => {});
    const scheduler = new DepthScheduler(compute);
    scheduler.observe(head(100n));
    scheduler.demand('MON/USDC', true);
    if (action === 'withdraw') scheduler.demand('MON/USDC', false);
    else scheduler.stop();
    await advanceTimersAsync(0);
    await yieldMacrotask();
    expect(compute).not.toHaveBeenCalled();
    scheduler.stop();
  });
  it('honors an explicit rate cap using the newest observed block and cancels shutdown timers', async () => {
    jest.useFakeTimers();
    const compute = mock<Compute>(async () => {});
    const scheduler = new DepthScheduler(compute, 1_000);
    scheduler.observe(head(100n));
    for (const market of ['MON/USDC', 'BTC/USDC', 'ETH/USDC']) scheduler.demand(market, true);
    await advanceTimersAsync(0);
    await yieldMacrotask();
    expect(compute.mock.calls).toEqual([[['MON/USDC', 'BTC/USDC', 'ETH/USDC'], expect.objectContaining({ number: 100n })]]);
    await advanceTimersAsync(300); scheduler.observe(head(101n));
    await advanceTimersAsync(300); scheduler.observe(head(102n));
    await advanceTimersAsync(400);
    expect(compute.mock.calls.map((c) => c[1].number)).toEqual([100n, 102n]);
    scheduler.observe(head(103n)); scheduler.stop();
    await advanceTimersAsync(2_000);
    expect(compute).toHaveBeenCalledTimes(2);
  });
});
