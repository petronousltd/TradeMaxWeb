import { describe, expect, it } from 'vitest';
import { INDICATORS, roc, rocScanStatus, rocSignals } from '../src/indicators/library';

const OPTS = { obos: 'Fixed %' as const, bandLen: 20, bandK: 2, fixed: 5, divLen: 2 };

describe('Rate of Change — Signals', () => {
  it('ROC = 100·(price − price n bars ago) / price n bars ago', () => {
    const r = roc([100, 101, 102, 110], 2);
    expect(r[3]).toBeCloseTo((100 * (110 - 101)) / 101, 9);
    expect(Number.isNaN(r[1])).toBe(true);
  });

  it('zero-line crosses: buy when ROC turns positive, sell when it turns negative', () => {
    const px = [100, 99, 98, 97, 98, 100, 102, 101, 99, 97];
    const s = rocSignals(px, px, px, 2, OPTS);
    const up = s.signal.findIndex((x) => x === 1);
    const dn = s.signal.findIndex((x) => x === -1);
    expect(s.roc[up - 1]).toBeLessThanOrEqual(0);
    expect(s.roc[up]).toBeGreaterThan(0);
    expect(s.buy[up]).toBe(s.roc[up]);
    expect(dn).toBeGreaterThan(up);
    expect(s.roc[dn]).toBeLessThan(0);
    expect(s.sell[dn]).toBe(s.roc[dn]);
  });

  it('overbought / oversold: fixed ±% band, adaptive mean ± k·σ band, or off', () => {
    const px = Array.from({ length: 60 }, (_, i) => 100 + 5 * Math.sin(i / 4));
    expect(rocSignals(px, px, px, 5, OPTS).upper[30]).toBe(5);
    expect(rocSignals(px, px, px, 5, OPTS).lower[30]).toBe(-5);
    const a = rocSignals(px, px, px, 5, { ...OPTS, obos: 'Adaptive ±σ' });
    expect(a.upper[59]).toBeGreaterThan(0);
    expect(a.lower[59]).toBeLessThan(0);
    expect(Number.isNaN(rocSignals(px, px, px, 5, { ...OPTS, obos: 'Off' }).upper[59])).toBe(true);
  });

  it('bearish divergence: higher high in price, lower high in ROC — marked when the second pivot is confirmed', () => {
    // A fast rally to a high, a pullback, then a slow grind to a slightly higher high (weaker momentum).
    const hi = [100, 104, 108, 112, 116, 113, 111, 112, 113, 114, 115, 116.5, 116, 114, 112, 110];
    const s = rocSignals(hi, hi, hi, 2, OPTS);
    const k = s.bearDiv.findIndex((x) => !Number.isNaN(x));
    expect(k).toBe(11 + 2); // the pivot at bar 11, known 2 bars later
    expect(s.bullDiv.every((x) => Number.isNaN(x))).toBe(true);
  });

  it('bullish divergence is the mirror', () => {
    const lo = [100, 96, 92, 88, 84, 87, 89, 88, 87, 86, 85, 83.5, 84, 86, 88, 90];
    const s = rocSignals(lo, lo, lo, 2, OPTS);
    expect(s.bullDiv.findIndex((x) => !Number.isNaN(x))).toBe(13);
  });

  it('scan status: the newest cross / divergence with its age, the zone, and whether it is fresh ("hot")', () => {
    // A fall then a turn up: ROC crosses above 0 two bars before the end.
    const px = [110, 108, 106, 104, 102, 100, 99, 98, 97, 96, 95, 96, 98, 101];
    const s = rocSignals(px, px, px, 2, { ...OPTS, obos: 'Off' });
    const st = rocScanStatus(s, 3);
    expect(st.cross).toEqual({ dir: 1, barsAgo: 1 });
    expect(st.rising).toBe(true);
    expect(st.zone).toBe('normal');
    expect(st.hot).toBe(true);
    expect(rocScanStatus(s, 0).hot).toBe(false); // the cross is 1 bar old: not fresh with a 0-bar window
    // A spike far above the fixed +1 % band → overbought, hot even without a fresh cross.
    const up = [100, 100.2, 100.4, 100.6, 100.8, 101, 101.2, 101.4, 101.6, 110];
    const o = rocScanStatus(rocSignals(up, up, up, 2, { ...OPTS, fixed: 1 }), 0);
    expect(o.zone).toBe('overbought');
    expect(o.hot).toBe(true);
  });

  it('is in the indicator library next to the plain ROC (which is unchanged)', () => {
    const def = INDICATORS.find((d) => d.id === 'rocSignals')!;
    expect(def).toMatchObject({ name: 'Rate of Change — Signals', placement: 'pane', category: 'Momentum' });
    expect(def.outputs.map((o) => o.id)).toEqual(['roc', 'upper', 'lower', 'buy', 'sell', 'bullDiv', 'bearDiv', 'signal']);
    expect(INDICATORS.find((d) => d.id === 'roc')?.outputs.map((o) => o.id)).toEqual(['roc']);
  });
});

describe('ROC Signals over idle (market-closed) candles', () => {
  // 30 trading candles, then 20 flat zero-volume filler candles (a 24/7 feed while the market is shut).
  const close = Array.from({ length: 30 }, (_, i) => 100 + Math.sin(i / 3) * 5 + i * 0.2);
  const high = close.map((c) => c + 1);
  const low = close.map((c) => c - 1);
  const vol = close.map(() => 10);
  const last = close[close.length - 1];
  for (let k = 0; k < 20; k++) {
    close.push(last);
    high.push(last);
    low.push(last);
    vol.push(0);
  }
  const A = { obos: 'Adaptive ±σ' as const, bandLen: 10, bandK: 2, fixed: 5, divLen: 2 };

  it('trading candles keep the plain ROC; idle candles get no value (not a false 0)', () => {
    const s = rocSignals(close, high, low, 5, A, vol);
    const plain = roc(close.slice(0, 30), 5);
    for (let i = 5; i < 30; i++) expect(s.roc[i]).toBeCloseTo(plain[i], 9);
    for (let i = 30; i < 50; i++) expect(Number.isNaN(s.roc[i])).toBe(true);
    // Without volume (the setting off): the plain TradingView ROC over every candle, 0 over the flat run.
    expect(rocSignals(close, high, low, 5, A).roc[49]).toBe(0);
  });

  it('the scanner reads the last trading candle, not the filler', () => {
    const s = rocSignals(close, high, low, 5, A, vol);
    const st = rocScanStatus(s, 3);
    expect(st.roc).toBeCloseTo(roc(close.slice(0, 30), 5)[29], 9);
  });

  it('a candle with one price but real volume still counts as trading', () => {
    const c = [100, 101, 102, 102, 104, 105];
    const s = rocSignals(c, [101, 102, 103, 102, 105, 106], [99, 100, 101, 102, 103, 104], 2, OPTS, [5, 5, 5, 7, 5, 5]);
    expect(s.roc[3]).toBeCloseTo((100 * (102 - 101)) / 101, 9);
  });
});
