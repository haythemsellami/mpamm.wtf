import { describe, expect, it } from 'vitest';
import type { Fill } from '@shared';
import { upsertFill } from './store';

const fill = (id: string, usd = 1) => ({ id, usd }) as Fill;
const seed = (n: number) => Array.from({ length: n }, (_, i) => fill(`f${i}`));

describe('upsertFill', () => {
  it('appends a new fill and leaves the input untouched', () => {
    const a = seed(3);
    const b = upsertFill(a, fill('x'));
    expect(b.map((f) => f.id)).toEqual(['f0', 'f1', 'f2', 'x']);
    expect(a).toHaveLength(3);
  });

  it('replaces a known id in place, whether it is the tail or deep', () => {
    let a = seed(5);
    a = upsertFill(a, fill('f4', 9));
    a = upsertFill(a, fill('f1', 7));
    expect(a.map((f) => f.usd)).toEqual([1, 7, 1, 1, 9]);
    expect(a).toHaveLength(5);
  });

  it('caps at 8000 by dropping the oldest, and an evicted id is new again', () => {
    let a = seed(8000);
    a = upsertFill(a, fill('x'));
    expect(a).toHaveLength(8000);
    expect(a[0].id).toBe('f1');
    expect(a.at(-1)!.id).toBe('x');
    a = upsertFill(a, fill('f0'));
    expect(a.at(-1)!.id).toBe('f0');
    expect(new Set(a.map((f) => f.id)).size).toBe(8000);
  });

  it('stays deduped across a long stream', () => {
    let a = seed(100);
    for (let i = 0; i < 40_000; i++) a = upsertFill(a, fill(`n${i % 9000}`));
    expect(new Set(a.map((f) => f.id)).size).toBe(a.length);
    expect(a.length).toBeLessThanOrEqual(8000);
  });
});
