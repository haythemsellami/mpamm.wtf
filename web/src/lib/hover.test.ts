import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHover } from './hover';

describe('createHover', () => {
  let frames: Map<number, FrameRequestCallback>;

  beforeEach(() => {
    frames = new Map();
    let next = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++next;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id);
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  const el = { getBoundingClientRect: () => ({ left: 0, width: 100 }) } as unknown as Element;
  const flush = () => {
    const due = [...frames.values()];
    frames.clear();
    due.forEach((cb) => cb(0));
  };

  it('drops a queued frame on reset', () => {
    const h = createHover();
    h.track('cum', el, 50, 5);
    expect(frames.size).toBe(1);
    h.set(null);
    flush();
    expect(h.at('cum')).toBe(-1);
  });

  it('coalesces pointer moves into one frame', () => {
    const h = createHover();
    h.track('cum', el, 10, 5);
    h.track('cum', el, 90, 5);
    expect(frames.size).toBe(1);
    flush();
    expect(h.at('cum')).toBe(4);
  });
});
