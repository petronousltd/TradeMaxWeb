import { describe, expect, it } from 'vitest';
import { bubbleRadius, bubbleStats } from '../src/indicators/tapeBubbles';

describe('tape bubbles', () => {
  it('sizes each trade by its own size relative to the tape (area ∝ size, capped)', () => {
    const st = bubbleStats([1, 1, 2, 2, 3, 4, 100, 1, 1, 2], 0.9);
    expect(st.median).toBe(2);
    expect(bubbleRadius(1, st)).toBeLessThan(bubbleRadius(4, st));
    expect(bubbleRadius(1000, st, 2, 18)).toBe(18);
    expect(bubbleRadius(0, st, 2, 18)).toBe(2);
  });
  it('one monster print does not shrink the rest when the reference is a quantile', () => {
    const sizes = [...Array.from({ length: 999 }, () => 5), 100000];
    const st = bubbleStats(sizes, 0.99);
    expect(bubbleRadius(5, st, 2, 18)).toBe(18);
  });
  it('empty tape', () => {
    expect(bubbleStats([])).toEqual({ n: 0, median: 0, ref: 0 });
  });
});
