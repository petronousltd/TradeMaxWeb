import { describe, expect, it } from 'vitest';
import { blackScholes, normCdf, OptionQuote } from '../src/analysis/options';
import { buildSmiles, closeToCloseVol, forwardVol, impliedCorrelationProxy, ivAtCallDelta, ivCalendars, parkinsonVol, skewStats, tailHedgeTable, varianceSwapFromChain, varianceSwapStrike, vrpSeries } from '../src/quant/arb/vol';
import { gbmPath, simulateGammaScalp } from '../src/quant/arb/gammaScalp';
import { YEAR_MS } from '../src/quant/arb/stats';

const NOW = Date.UTC(2026, 9, 30, 8);
const DAY = 86_400_000;

/** Synthetic chain: IV(k) = a + b k + c k² on the forward, every strike with call and put at BS marks. */
function chain(F: number, days: number, smile: (k: number) => number, step = 0.01, lo = 0.4, hi = 2.2): OptionQuote[] {
  const T = (days * DAY) / YEAR_MS;
  const out: OptionQuote[] = [];
  for (let m = lo; m <= hi + 1e-9; m += step) {
    const K = Math.round(F * m);
    const iv = smile(Math.log(K / F));
    for (const type of ['call', 'put'] as const) {
      const px = blackScholes({ type, S: F, K, T, sigma: iv }).price;
      out.push({ instrument: `X-${K}-${type}`, type, strike: K, expiry: NOW + days * DAY, oi: 1, multiplier: 1, iv, underlying: F, markBtc: px / F, markUsd: px, volume: 0 });
    }
  }
  return out;
}

/** Exact IV at a target call delta on a smile: bisection on k for N(d1(k, σ(k))) = target (test oracle). */
function ivAtDeltaExact(_F: number, T: number, smile: (k: number) => number, target: number): number {
  const delta = (k: number) => {
    const s = smile(k);
    return normCdf((-k + 0.5 * s * s * T) / (s * Math.sqrt(T)));
  };
  let a = -3;
  let b = 3;
  for (let j = 0; j < 200; j++) {
    const m = (a + b) / 2;
    if (delta(m) > target) a = m;
    else b = m;
  }
  return smile((a + b) / 2);
}

describe('25-delta risk reversal and butterfly', () => {
  it('symmetric smile → RR near 0, BF > 0 (matches the exact delta-strike solution)', () => {
    const smile = (k: number) => 0.5 + 0.6 * k * k;
    const s = buildSmiles(chain(100_000, 30, smile), NOW)[0];
    const st = skewStats(s);
    const T = 30 / 365;
    expect(st.atm).toBeCloseTo(0.5, 3);
    expect(st.call25).toBeCloseTo(ivAtDeltaExact(100_000, T, smile, 0.25), 3);
    expect(st.put25).toBeCloseTo(ivAtDeltaExact(100_000, T, smile, 0.75), 3);
    // Symmetric in k is not symmetric in delta (the σ²T/2 term), so RR is small but not exactly 0.
    expect(Math.abs(st.rr25)).toBeLessThan(0.005);
    expect(st.rr25).toBeCloseTo(ivAtDeltaExact(100_000, T, smile, 0.25) - ivAtDeltaExact(100_000, T, smile, 0.75), 3);
    expect(st.bf25).toBeGreaterThan(0.001);
    expect(st.bf25).toBeCloseTo((ivAtDeltaExact(100_000, T, smile, 0.25) + ivAtDeltaExact(100_000, T, smile, 0.75)) / 2 - 0.5, 3);
  });

  it('downside skew → negative risk reversal of the right size', () => {
    const smile = (k: number) => 0.5 - 0.3 * k + 0.4 * k * k;
    const s = buildSmiles(chain(100_000, 60, smile), NOW)[0];
    const st = skewStats(s);
    const T = 60 / 365;
    const c = ivAtDeltaExact(100_000, T, smile, 0.25);
    const p = ivAtDeltaExact(100_000, T, smile, 0.75);
    expect(st.rr25).toBeLessThan(0);
    expect(st.rr25).toBeCloseTo(c - p, 3);
    expect(ivAtCallDelta(s, 0.5)).toBeGreaterThan(0.49);
  });
});

describe('variance swap replication', () => {
  it('matches σ² for a flat-vol chain within tolerance', () => {
    const sigma = 0.6;
    const T = 0.25;
    const F = 50_000;
    const strikes = [];
    for (let m = 0.15; m <= 4; m += 0.005) {
      const K = F * m;
      strikes.push({ strike: K, call: blackScholes({ type: 'call', S: F, K, T, sigma }).price, put: blackScholes({ type: 'put', S: F, K, T, sigma }).price });
    }
    const r = varianceSwapStrike(strikes, F, T);
    expect(r.variance).toBeCloseTo(sigma * sigma, 3);
    expect(Math.abs(r.vol - sigma)).toBeLessThan(0.003);
  });

  it('works from chain quotes (flat 45 %) with coarser strikes', () => {
    const q = chain(80_000, 45, () => 0.45, 0.02, 0.2, 3);
    const r = varianceSwapFromChain(q, NOW + 45 * DAY, NOW);
    expect(Math.abs(r.vol - 0.45)).toBeLessThan(0.006);
  });

  it('skewed smile → var-swap strike above ATM vol (convexity of wings)', () => {
    const q = chain(80_000, 45, (k) => 0.45 - 0.2 * k + 0.5 * k * k, 0.01, 0.2, 3);
    const r = varianceSwapFromChain(q, NOW + 45 * DAY, NOW);
    expect(r.vol).toBeGreaterThan(0.45);
  });
});

describe('realised vol, VRP, correlation proxy, tails, calendars', () => {
  it('close-to-close and Parkinson on a known path', () => {
    const closes = [100, 101, 100, 101, 100];
    const r = Math.log(1.01);
    const rs = [r, -r, r, -r];
    const m = 0;
    const sd = Math.sqrt(rs.reduce((s, x) => s + (x - m) ** 2, 0) / 3);
    expect(closeToCloseVol(closes, 365)).toBeCloseTo(sd * Math.sqrt(365), 12);
    expect(parkinsonVol([102, 102], [100, 100], 365)).toBeCloseTo(Math.sqrt((Math.log(1.02) ** 2 / (4 * Math.LN2)) * 365), 12);
  });

  it('VRP series pairs implied with trailing realised and z-scores it', () => {
    const path = gbmPath({ S0: 100, vol: 0.5, years: 200 / 365, steps: 200, seed: 3, t0: 0 });
    const bars = path.map((p) => ({ t: p.t, o: p.S, h: p.S * 1.01, l: p.S * 0.99, c: p.S }));
    const iv = bars.map((b) => [b.t, 0.6] as [number, number]);
    const v = vrpSeries(bars, iv, 30, 60);
    expect(v.length).toBe(bars.length - 30);
    expect(v[v.length - 1].vrp).toBeCloseTo(0.6 - v[v.length - 1].rvCc, 12);
    expect(Math.abs(v[v.length - 1].rvCc - 0.5)).toBeLessThan(0.2);
    expect(Number.isFinite(v[v.length - 1].z)).toBe(true);
  });

  it('implied correlation proxy and clamping', () => {
    const r = impliedCorrelationProxy(0.5, 0.7, Math.sqrt(0.25 + 0.49 - 2 * 0.8 * 0.35));
    expect(r.rho).toBeCloseTo(0.8, 12);
    expect(impliedCorrelationProxy(0.5, 0.5, 0.01).clamped).toBe(false);
    expect(impliedCorrelationProxy(0.5, 0.5, 2).clamped).toBe(true);
  });

  it('tail-hedge cost grows with tenor and shrinks with OTM distance', () => {
    const s = buildSmiles([...chain(100_000, 30, () => 0.5), ...chain(100_000, 90, () => 0.5)], NOW);
    const t = tailHedgeTable(s, 100_000);
    const at = (days: number, pct: number) => t.find((r) => Math.round(r.days) === days && r.otmPct === pct)!;
    expect(at(30, 5).costPct).toBeGreaterThan(at(30, 20).costPct);
    expect(at(90, 10).costPct).toBeGreaterThan(at(30, 10).costPct);
    expect(at(30, 10).premium).toBeCloseTo(blackScholes({ type: 'put', S: 100_000, K: 90_000, T: 30 / 365, sigma: 0.5 }).price, 6);
  });

  it('forward vol and calendars', () => {
    expect(forwardVol(0.5, 0.1, 0.6, 0.3)).toBeCloseTo(Math.sqrt((0.36 * 0.3 - 0.25 * 0.1) / 0.2), 12);
    expect(forwardVol(0.8, 0.2, 0.5, 0.3)).toBeNaN();
    const s = buildSmiles([...chain(100_000, 30, () => 0.5), ...chain(100_000, 90, () => 0.6)], NOW);
    const c = ivCalendars(s)[0];
    expect(c.ivSpread).toBeCloseTo(0.1, 3);
    expect(c.debit).toBeGreaterThan(0);
    expect(c.netVega).toBeGreaterThan(0);
  });
});

describe('gamma scalping simulator', () => {
  const path = gbmPath({ S0: 80_000, vol: 0.6, years: 30 / 365, steps: 720, seed: 11, t0: NOW, ivPath: (i) => 0.5 + 0.0001 * i });
  it('decomposes P&L so gamma + theta + vega + delta + residual − costs = total', () => {
    for (const side of ['long', 'short'] as const)
      for (const hedge of [{ mode: 'threshold', band: 0.05 } as const, { mode: 'interval', every: 6 } as const]) {
        const r = simulateGammaScalp(path, { side, tenorYears: 60 / 365, iv: 0.5, qty: 2, hedge, feeBps: 2, optionFeeBps: 3 });
        expect(r.gamma + r.theta + r.vega + r.delta + r.residual - r.costs).toBeCloseTo(r.total, 6);
        expect(r.hedgeTrades).toBeGreaterThan(1);
        expect(Math.sign(r.gamma)).toBe(side === 'long' ? 1 : -1);
        expect(Math.sign(r.theta)).toBe(side === 'long' ? -1 : 1);
      }
  });

  it('residual is small relative to gamma with fine steps; long vol wins when RV > IV', () => {
    const r = simulateGammaScalp(path, { side: 'long', tenorYears: 60 / 365, iv: 0.5, qty: 1, hedge: { mode: 'interval', every: 1 }, feeBps: 0 });
    expect(Math.abs(r.residual)).toBeLessThan(Math.abs(r.gamma) * 0.1);
    const flat = gbmPath({ S0: 80_000, vol: 0.9, years: 30 / 365, steps: 720, seed: 5, t0: NOW });
    const win = simulateGammaScalp(flat, { side: 'long', tenorYears: 60 / 365, iv: 0.4, qty: 1, hedge: { mode: 'interval', every: 1 }, feeBps: 0 });
    expect(win.total).toBeGreaterThan(0);
  });

  it('short-vol stop rules close the trade early', () => {
    const crash = gbmPath({ S0: 80_000, vol: 0.6, years: 10 / 365, steps: 240, seed: 2, t0: NOW, drift: -15 });
    const r = simulateGammaScalp(crash, { side: 'short', tenorYears: 30 / 365, iv: 0.5, qty: 1, hedge: { mode: 'threshold', band: 0.2 }, feeBps: 1, stop: { maxMove: 0.08 } });
    expect(r.stoppedAt).toBeDefined();
    expect(r.steps.length).toBeLessThan(crash.length);
    expect(r.gamma + r.theta + r.vega + r.delta + r.residual - r.costs).toBeCloseTo(r.total, 6);
  });
});
