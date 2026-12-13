import { describe, expect, it } from 'vitest';
import { snapTs } from './chart-prefs';

describe('snapTs', () => {
  it('rounds down to the half-epoch, so a bucket edge stays in its bar', () => {
    expect(snapTs(999)).toBe(750);
    expect(snapTs(1000)).toBe(1000);
    expect(snapTs(1249)).toBe(1000);
  });
});
