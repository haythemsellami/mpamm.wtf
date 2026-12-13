import { describe, expect, it } from 'vitest';
import { maxOf } from '../lib/format';

describe('maxOf', () => {
  it('takes the max of a long series without spreading it into call arguments', () => {
    const series = Array.from({ length: 200_000 }, (_, i) => i % 977);
    expect(() => maxOf(series)).not.toThrow();
    expect(maxOf(series)).toBe(976);
  });

  it('seeds from zero, so an empty series yields 0', () => {
    expect(maxOf([])).toBe(0);
  });
});
