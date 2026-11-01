import { describe, expect, it } from 'vitest';
import { feedTradeQuality, qualityFor } from '../src/ui/dataQuality';

const base = { kind: 'deribit', hasDepth: true, exactBars: 40, totalBars: 400 };

describe('data quality', () => {
  it('classifies feeds', () => {
    expect(feedTradeQuality('deribit')).toBe('real');
    expect(feedTradeQuality('apex')).toBe('real');
    expect(feedTradeQuality('deriv')).toBe('none');
    expect(feedTradeQuality('synthetic')).toBe('sim');
    expect(feedTradeQuality('finnhub')).toBe('estimated');
    expect(feedTradeQuality('mt5', 'trade')).toBe('real');
    expect(feedTradeQuality('mt5', 'quote')).toBe('estimated');
  });

  it('trade-based indicators depend on how much history is exact', () => {
    expect(qualityFor('trades', base).level).toBe('partial');
    expect(qualityFor('trades', { ...base, exactBars: 0 }).level).toBe('estimated');
    expect(qualityFor('trades', { ...base, exactBars: 400 }).level).toBe('real');
    expect(qualityFor('trades', { ...base, kind: 'deriv' }).level).toBe('none');
    expect(qualityFor('trades', { ...base, kind: 'mt5', bridgeMode: 'quote' }).level).toBe('estimated');
  });

  it('price, volume and book needs', () => {
    expect(qualityFor('price', { ...base, kind: 'deriv' }).level).toBe('real');
    expect(qualityFor('volume', { ...base, kind: 'deriv' }).level).toBe('none');
    expect(qualityFor('volume', base).level).toBe('real');
    expect(qualityFor('book', { ...base, hasDepth: false }).level).toBe('none');
    expect(qualityFor('book', base).level).toBe('partial');
    expect(qualityFor('trades', { ...base, kind: 'synthetic' }).level).toBe('sim');
  });
});
