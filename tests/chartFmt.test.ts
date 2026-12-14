import { describe, expect, it } from 'vitest';
import { fmt } from '../src/ui/chart';

describe('fmt: price text', () => {
  it('keeps 2 decimals from $1 up (unchanged behaviour)', () => {
    expect(fmt(65432.1)).toBe('65432.10');
    expect(fmt(1)).toBe('1.00');
    expect(fmt(-3.456)).toBe('-3.46');
    expect(fmt(0)).toBe('0.00');
  });
  it('shows 4 significant digits below $1 (sub-cent meme coins no longer read 0.00)', () => {
    expect(fmt(0.08123)).toBe('0.08123');
    expect(fmt(0.5)).toBe('0.5000');
    expect(fmt(0.001855)).toBe('0.001855');
    expect(fmt(0.00001855)).toBe('0.00001855');
    expect(fmt(-0.0004321)).toBe('-0.0004321');
  });
  it('never uses scientific notation and caps at 12 decimals', () => {
    expect(fmt(1.234e-9)).toBe('0.000000001234');
    expect(fmt(1e-14)).toBe('0.000000000000');
    expect(fmt(Number.NaN)).toBe('NaN');
  });
});
