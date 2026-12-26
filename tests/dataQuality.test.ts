import { describe, expect, it } from 'vitest';
import { NEED_BY_ID, NEED_BY_NAME, needOf } from '../src/ui/dataNeeds';
import { cryptoMarket } from '../src/feeds/marketKind';
import { feedTradeQuality, qualityFor } from '../src/ui/dataQuality';
import { TF_GUIDE } from '../src/ui/timeframeGuide';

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

  it('every tool with a timeframe badge is rated', () => {
    // News, options levels and the two collections do not read this feed's trades or volume, or are not in the menus.
    const skip = new Set(['newsLines', 'ivWallsBtn', 'mmLevelsBtn', 'proPlatformsBtn', 'communityBtn']);
    const byName = ['book', 'vacuum', 'cascade'];
    expect(Object.keys(TF_GUIDE.byId).filter((k) => !(k in NEED_BY_ID) && !skip.has(k) && !byName.includes(k))).toEqual([]);
    expect(Object.keys(TF_GUIDE.byName).filter((k) => !(k in NEED_BY_NAME))).toEqual([]);
    expect(needOf('ofs:pressure', 'Pressure')).toBe('trades');
    expect(needOf('', 'Pressure')).toBe('book');
    expect(needOf('drtScanBtn', 'DRT scan')).toBeUndefined();
  });

  it('quote-only gold: right wording, borrowed volume and price parts', () => {
    const gold = { ...base, kind: 'weltrade', symbol: 'XAUUSD_r', flat: true, hasDepth: false, exactBars: 0 };
    expect(qualityFor('volume', gold)).toMatchObject({ level: 'none' });
    expect(qualityFor('volume', gold).why).toContain('price quotes only');
    expect(qualityFor('trades', gold).why).not.toMatch(/synthetic/i);
    expect(qualityFor('volume+', gold)).toMatchObject({ level: 'estimated' });
    expect(qualityFor('volume+', gold).why).toContain('XAUUSDT');
    expect(qualityFor('mixed', gold).why).toContain('price part of this tool is accurate');
    expect(qualityFor('price', gold).level).toBe('real');
    // Nothing to borrow for EURUSD.
    expect(qualityFor('volume+', { ...gold, symbol: 'EURUSD_r' }).level).toBe('none');
    expect(qualityFor('mixed+', { ...gold, symbol: 'EURUSD_r' }).level).toBe('estimated');
  });

  it('crypto is decided by the market, not only the feed', () => {
    expect([cryptoMarket('weltrade', 'EURUSD_r'), cryptoMarket('weltrade', 'XAUUSD_r'), cryptoMarket('weltrade', 'BTCUSD_r'), cryptoMarket('hyperliquid', 'HYPE'), cryptoMarket('hyperliquid', 'xyz:GOLD')]).toEqual([false, false, true, true, false]);
  });

  it('generated indices, flat volume on a real feed, liquidations', () => {
    for (const [kind, symbol] of [['weltrade', 'FX-Vol-60'], ['deriv', 'R_100']]) expect(qualityFor('trades', { ...base, kind, symbol, flat: true }).why).toMatch(/Synthetic index/);
    expect(qualityFor('volume', { ...base, flat: true, symbol: 'X' }).level).toBe('none');
    expect(qualityFor('mixed', base).level).toBe('real');
    expect(qualityFor('liquidations', { ...base, crypto: true }).level).toBe('estimated');
    expect(qualityFor('liquidations', base).level).toBe('none');
  });
});
