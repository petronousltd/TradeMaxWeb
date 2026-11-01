import { describe, expect, it } from 'vitest';
import { backtestDetector } from '../src/setups/backtest';
import { QUANT_EDGE_DETECTORS } from '../src/setups/detectors/ind/quantEdge';
import { categoryOf, ForwardRecord, forwardKey, forwardStats, isQuantVerified, QUANT, QUANT_CATS, quantSetupsFor, quantTfMs, setQuantDegraded } from '../src/setups/quantStudy';
import { capReason, exposureKeys } from '../src/setups/exposure';
import { detectorById } from '../src/setups/registry';
import type { SBar } from '../src/setups/types';
import { isVerified } from '../src/setups/verified';

/** Deterministic random walk with volume and a real-looking delta. */
function walk(n: number, seed = 7, withDelta = true): SBar[] {
  let x = seed;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  const out: SBar[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    p = Math.max(1, p + (rnd() - 0.5) * 1.2 + Math.sin(i / 60) * 0.05);
    const h = Math.max(o, p) + rnd() * 0.6;
    const l = Math.min(o, p) - rnd() * 0.6;
    const v = 50 + rnd() * 100 + (rnd() < 0.03 ? 400 : 0);
    out.push({ t: Date.UTC(2026, 0, 1) + i * 900_000, o, h, l, c: p, v, ...(withDelta ? { delta: (rnd() - 0.5) * v } : {}) });
  }
  return out;
}

describe('Quant Edge detectors', () => {
  it('registers 24 detectors in the Quant edge family', () => {
    expect(QUANT_EDGE_DETECTORS).toHaveLength(24);
    for (const d of QUANT_EDGE_DETECTORS) {
      expect(d.family).toBe('Quant edge');
      expect(detectorById(d.id)).toBe(d);
    }
  });

  it('every signal has its stop on the losing side and targets on the winning side', () => {
    const bars = walk(1500);
    let total = 0;
    for (const d of QUANT_EDGE_DETECTORS) {
      for (let i = 300; i < bars.length; i += 3) {
        const view = bars.slice(0, i);
        for (const s of d.detect({ symbol: 'TEST', venue: 'binance', tfMs: 900_000, bars: view, tick: 0.01, tz: 'UTC', htf: { tfMs: 3_600_000, bars: view.filter((_, k) => k % 4 === 0) } }, {})) {
          total++;
          const g = s.dir === 'long' ? 1 : -1;
          expect(g * (s.entry.price - s.stop), d.id).toBeGreaterThan(0);
          expect(s.targets.length).toBeGreaterThan(0);
          for (const t of s.targets) expect(g * (t - s.entry.price), d.id).toBeGreaterThan(0);
          expect(s.id.startsWith(`${d.id}:${s.dir}:`)).toBe(true);
        }
      }
    }
    expect(total).toBeGreaterThan(100);
  });

  it('order-flow detectors stay silent without a real delta', () => {
    const bars = walk(800, 3, false);
    for (const id of ['qe_deltadiv', 'qe_absorb', 'qe_cvdtrend']) {
      const r = backtestDetector(detectorById(id)!, bars, { tfMs: 900_000, tick: 0.01, window: 300 });
      expect(r.signals, id).toBe(0);
    }
  });

  it('backtests without errors', () => {
    const bars = walk(1200);
    for (const d of QUANT_EDGE_DETECTORS) expect(backtestDetector(d, bars, { tfMs: 900_000, tick: 0.01, costTicks: 2, window: 300 }).error, d.id).toBeUndefined();
  });
});

describe('category study (Forex / Crypto / Gold / Stocks / Indices)', () => {
  it('only contains setups that met the rule, for strategies that exist', () => {
    for (const c of QUANT_CATS) {
      for (const s of QUANT.categories[c].setups) {
        expect(detectorById(s.id), s.id).toBeDefined();
        expect(s.winRate).toBeGreaterThanOrEqual(0.7);
        expect(s.avgR).toBeGreaterThan(0);
        expect(s.pf).toBeGreaterThanOrEqual(1.15);
        expect(s.oosWinRate).toBeGreaterThanOrEqual(0.65);
        expect(s.oosAvgR).toBeGreaterThan(0);
        expect(quantTfMs(s.tf)).toBeGreaterThan(0);
      }
    }
  });

  it('maps markets to their class', () => {
    expect(categoryOf('cx-kraken', 'EUR/USD')).toBe('forex');
    expect(categoryOf('deriv', 'frxGBPUSD')).toBe('forex');
    expect(categoryOf('deriv', 'frxXAUUSD')).toBe('gold');
    expect(categoryOf('deriv', 'frxXAGUSD')).toBe('commodities');
    expect(categoryOf('deriv', 'BOOM1000')).toBe('synthetic');
    expect(categoryOf('deriv', '1HZ100V')).toBe('synthetic');
    expect(categoryOf('deriv', 'stpRNG')).toBe('synthetic');
    expect(categoryOf('deriv', 'OTC_NDX')).toBe('indices');
    expect(categoryOf('deriv', 'R_100')).toBe('synthetic');
    expect(categoryOf('binance', 'BTCUSDT')).toBe('crypto');
    expect(categoryOf('binance', 'PAXGUSDT')).toBe('gold');
    expect(categoryOf('hyperliquid', 'xyz:GOLD')).toBe('gold');
    expect(categoryOf('hyperliquid', 'xyz:SP500')).toBe('indices');
    expect(categoryOf('hyperliquid', 'xyz:NVDA')).toBe('stocks');
    expect(categoryOf('hyperliquid', 'xyz:CL')).toBe('commodities');
    expect(categoryOf('hyperliquid', 'xyz:SILVER')).toBe('commodities');
    expect(categoryOf('energy', 'xyz:NATGAS')).toBe('commodities');
    expect(categoryOf('oanda', 'EUR_USD')).toBe('forex');
    expect(categoryOf('oanda', 'XAU_USD')).toBe('gold');
    expect(categoryOf('oanda', 'NAS100_USD')).toBe('indices');
  });

  it('a market setup is verified only on its own market + timeframe (and joins the Verified-only gate)', () => {
    const s = QUANT_CATS.flatMap((c) => QUANT.categories[c].setups).find((x) => x.scope === 'market');
    expect(s).toBeDefined();
    const tf = quantTfMs(s!.tf);
    expect(quantSetupsFor(s!.venue!, s!.symbol!, tf).some((x) => x.id === s!.id)).toBe(true);
    expect(isQuantVerified(s!.id, s!.venue!, s!.symbol!, tf)).toBe(true);
    expect(isVerified(s!.id, s!.venue!, s!.symbol!, tf, true)).toBe(true);
    expect(isQuantVerified(s!.id, s!.venue!, s!.symbol!, tf === 900_000 ? 3_600_000 : 900_000)).toBe(false);
  });
});

describe('live forward tracking', () => {
  const rec = (resultR: number, i: number, extra: Partial<ForwardRecord> = {}): ForwardRecord => ({ detector: 'qe_rsi2', venue: 'deriv', symbol: 'R_100', tfMs: 900_000, resultR, firstSeen: 1000 + i, approx: false, ...extra });

  it('counts only live, exact records after tracking began', () => {
    const rs = [rec(1, 0), rec(-1, 1), rec(1, 2, { approx: true }), rec(1, -2000)];
    const st = forwardStats(rs, 1000).get(forwardKey('qe_rsi2', 'deriv', 'R_100', 900_000))!;
    expect(st.n).toBe(2);
    expect(st.winRate).toBe(0.5);
    expect(st.degraded).toBe(false); // fewer than 10 live trades: no verdict yet
  });

  it('flags a setup that falls short live and drops it from the verified gate', () => {
    const s = QUANT_CATS.flatMap((c) => QUANT.categories[c].setups).find((x) => x.scope === 'market')!;
    const tf = quantTfMs(s.tf);
    const rs = Array.from({ length: 12 }, (_, i) => rec(i < 4 ? 0.5 : -1, i, { detector: s.id, venue: s.venue!, symbol: s.symbol!, tfMs: tf }));
    const st = forwardStats(rs, 0).get(forwardKey(s.id, s.venue!, s.symbol!, tf))!;
    expect(st.degraded).toBe(true);
    setQuantDegraded([forwardKey(s.id, s.venue!, s.symbol!, tf)]);
    expect(isQuantVerified(s.id, s.venue!, s.symbol!, tf)).toBe(false);
    setQuantDegraded([]);
    expect(isQuantVerified(s.id, s.venue!, s.symbol!, tf)).toBe(true);
  });
});

describe('portfolio risk cap', () => {
  it('groups forex by both currencies, crypto together, synthetics apart', () => {
    expect(exposureKeys('cx-kraken', 'EUR/USD')).toEqual(['fx:EUR', 'fx:USD']);
    expect(exposureKeys('deriv', 'frxGBPUSD')).toEqual(['fx:GBP', 'fx:USD']);
    expect(exposureKeys('binance', 'ETHUSDT')).toEqual(['crypto']);
    expect(exposureKeys('deriv', 'R_100')).not.toEqual(exposureKeys('deriv', 'R_75'));
  });

  it('caps the total and each correlated group', () => {
    const eu = { venue: 'cx-kraken', symbol: 'EUR/USD' };
    const gu = { venue: 'deriv', symbol: 'frxGBPUSD' };
    const aj = { venue: 'deriv', symbol: 'frxAUDJPY' };
    expect(capReason(aj, [eu, gu], 5, 2)).toBeUndefined(); // AUD/JPY shares no currency with them
    expect(capReason({ venue: 'deriv', symbol: 'frxUSDCAD' }, [eu, gu], 5, 2)).toMatch(/USD/); // third USD trade
    expect(capReason(aj, [eu, gu, eu, gu, eu], 5, 0)).toMatch(/5 setups already open/);
    expect(capReason(aj, [eu, gu, eu, gu, eu], 0, 0)).toBeUndefined();
  });
});
