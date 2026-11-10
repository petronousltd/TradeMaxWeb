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
