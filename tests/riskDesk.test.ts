import { describe, expect, it } from 'vitest';
import { DEFAULT_COIN_LIMITS, coinRisk, exitCostOf, type RiskToken } from '../src/coin/riskDesk';
import { alignPeer, dailyBias, dxyComponentsFor, dxyFor, DXY_CONST, GI_DEFAULTS, GI_INTRADAY, GI_ORIGINAL, GI_OVERNIGHT, GI_PRESETS, nyTime, isGoldSymbol, runGoldIntermarket, silverFor, syntheticDxy, type GBar } from '../src/indicators/goldIntermarket';
import { checkLimits, DEFAULT_LIMITS, dollarGreeks, historicalVar, maxQtyForRisk, pmRange, portfolioMargin, revalue, STRESS_SCENARIOS, stressPnl, type RiskBook } from '../src/options/risk';
import type { OptLeg } from '../src/options/strategies';
import { alignedReturns, beta, componentVar, cornishFisherVar, ewmaCovariance, historicalTail, kellyFraction, maxLossUnits, moments, normInv, parametricTail, quantileSorted, volTargetNotional } from '../src/risk/core';

const DAY = 86_400_000;
/** Deterministic pseudo-random normals (Box-Muller on an LCG). */
function normals(n: number, seed = 7): number[] {
  let s = seed;
  const u = () => ((s = (s * 1103515245 + 12345) % 2147483648) + 1) / 2147483649;
  const out: number[] = [];
  while (out.length < n) {
    const a = u();
    const b = u();
    out.push(Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * b));
  }
  return out;
}

describe('risk core', () => {
  it('normal quantile and tails match closed forms', () => {
    expect(normInv(0.99)).toBeCloseTo(2.326348, 5);
    expect(normInv(0.975)).toBeCloseTo(1.959964, 5);
    const t = parametricTail(0, 1000, 0.975);
    expect(t.var).toBeCloseTo(1959.96, 1);
    expect(t.es).toBeCloseTo(2337.8, 0); // φ(1.96)/0.025 σ
  });

  it('historical VaR / ES on a known sample', () => {
    const pnl = Array.from({ length: 100 }, (_, i) => i - 50); // −50 … 49
    const t = historicalTail(pnl, 0.95);
    expect(t.var).toBeCloseTo(-quantileSorted(pnl, 0.05), 9);
    expect(t.var).toBeCloseTo(45.05, 2);
    expect(t.es).toBeCloseTo(48, 9); // mean of the 5 worst: −50 … −46
    expect(t.n).toBe(100);
  });

  it('historical VaR converges to the normal one on a large normal sample', () => {
    const x = normals(20000).map((z) => 100 * z);
    expect(historicalTail(x, 0.99).var).toBeGreaterThan(215);
    expect(historicalTail(x, 0.99).var).toBeLessThan(250);
    const m = moments(x);
    expect(Math.abs(m.skew)).toBeLessThan(0.1);
    expect(Math.abs(m.exKurt)).toBeLessThan(0.15);
    // Cornish-Fisher ≈ normal VaR for a normal sample.
    expect(cornishFisherVar(m, 0.99)).toBeCloseTo(parametricTail(m.mean, m.sd, 0.99).var, -1);
  });

  it('Cornish-Fisher raises VaR for fat left tails', () => {
    const base = { mean: 0, sd: 1, skew: 0, exKurt: 0 };
    expect(cornishFisherVar({ ...base, skew: -1, exKurt: 3 }, 0.99)).toBeGreaterThan(cornishFisherVar(base, 0.99));
  });

  it('component VaR sums to the total and matches σ√(wᵀΣw)', () => {
    const cov = [
      [0.04, 0.012],
      [0.012, 0.09],
    ];
    const w = [1000, 500];
    const r = componentVar(w, cov, 0.99);
    const v = Math.sqrt(1000 * 1000 * 0.04 + 2 * 1000 * 500 * 0.012 + 500 * 500 * 0.09);
    expect(r.sigma).toBeCloseTo(v, 9);
    expect(r.component[0] + r.component[1]).toBeCloseTo(r.var, 9);
    // A hedge has a negative component.
    const h = componentVar([1000, -500], [
      [0.04, 0.03],
      [0.03, 0.04],
    ], 0.99);
    expect(h.component[1]).toBeLessThan(0);
  });

  it('EWMA covariance tracks recent variance', () => {
    const calm = normals(200, 3).map((z) => 0.01 * z);
    const wild = normals(100, 5).map((z) => 0.05 * z);
    const c = ewmaCovariance([[...calm, ...wild]]);
    expect(Math.sqrt(c[0][0])).toBeGreaterThan(0.035);
  });

  it('sizing helpers', () => {
    expect(kellyFraction(0.6, 1, 1, 1)).toBeCloseTo(0.2, 9); // 0.6 − 0.4
    expect(kellyFraction(0.4, 1, 1, 1)).toBe(0);
    expect(kellyFraction(0.6, 1, 1, 0.1)).toBe(0.1);
    expect(volTargetNotional(1000, 0.02, 0.99)).toBeCloseTo(1000 / (2.326348 * 0.02), 0);
    expect(maxLossUnits(2000, 450)).toBe(4);
    expect(maxLossUnits(2000, 0)).toBe(0);
  });

  it('aligns returns on common timestamps and estimates beta', () => {
    const x = normals(300, 11).map((z) => 0.01 * z);
    const a: Array<{ t: number; close: number }> = [];
    const b: Array<{ t: number; close: number }> = [];
    let pa = 100;
    let pb = 50;
    x.forEach((r, i) => {
      pa *= Math.exp(r);
      pb *= Math.exp(1.5 * r);
      a.push({ t: i * DAY, close: pa });
      if (i % 10) b.push({ t: i * DAY, close: pb }); // b misses every 10th day
    });
    const al = alignedReturns([a, b]);
    expect(al.cols[0].length).toBe(al.t.length);
    expect(al.t.length).toBeLessThan(299);
    // Returns over a gap span two days in both series, so beta is preserved.
    expect(beta(al.cols[1], al.cols[0])).toBeCloseTo(1.5, 6);
  });
});

describe('option risk desk', () => {
  const now = Date.UTC(2026, 0, 5, 15);
  const env = { r: 0.04, q: 0.01, now };
  const exp = now + 30 * DAY;
  const call = (qty: number, K: number, price: number): OptLeg => ({ kind: 'call', qty, strike: K, expiry: exp, price, iv: 0.2 });
  const put = (qty: number, K: number, price: number): OptLeg => ({ kind: 'put', qty, strike: K, expiry: exp, price, iv: 0.2 });

  it('dollar greeks scale delta and gamma for a 1 % move', () => {
    const g = dollarGreeks([{ kind: 'stock', qty: 100, price: 500 }], 500, env, 1.2, 600);
    expect(g.delta1pct).toBeCloseTo(500, 9);
    expect(g.gamma1pct).toBe(0);
    expect(g.spyDelta).toBeCloseTo((100 * 500 * 1.2) / 600, 9);
  });

  it('revalue is zero at no move and matches stock P&L', () => {
    const b: RiskBook = { id: 'a', symbol: 'AAPL', name: 'x', legs: [call(1, 200, 5)], spot: 200 };
    expect(revalue(b, 0, 0, 0, env)).toBeCloseTo(0, 9);
    const s: RiskBook = { id: 's', symbol: 'AAPL', name: 's', legs: [{ kind: 'stock', qty: 10, price: 200 }], spot: 200 };
    expect(revalue(s, -0.1, 0, DAY, env)).toBeCloseTo(-200, 9);
    // Long call gains from an IV rise.
    expect(revalue(b, 0, 10, 0, env)).toBeGreaterThan(0);
  });

  it('historical VaR of a stock book equals the stock-return quantile', () => {
    const rets = normals(400, 21).map((z) => 0.015 * z);
    let p = 100;
    const bars = rets.map((r, i) => ({ t: i * DAY, close: (p *= Math.exp(r)) }));
    const b: RiskBook = { id: 's', symbol: 'XYZ', name: 's', legs: [{ kind: 'stock', qty: 100, price: 100 }], spot: 100 };
    const hv = historicalVar([b], { XYZ: bars }, () => env);
    expect(hv.days).toBe(399);
    const direct = historicalTail(rets.slice(1).map((r) => 100 * 100 * Math.expm1(r)), 0.99).var;
    expect(hv.tail['99']).toBeCloseTo(direct, 6);
    expect(hv.tail.es975).toBeGreaterThan(hv.tail['95']);
  });

  it('stress days move by beta and add the VIX change', () => {
    const covid = STRESS_SCENARIOS.find((s) => s.id === 'covid20')!;
    expect(covid.spx).toBeCloseTo(-0.1198, 4);
    const stock: RiskBook = { id: 's', symbol: 'XYZ', name: 's', legs: [{ kind: 'stock', qty: 100, price: 100 }], spot: 100, beta: 1.5 };
    expect(stressPnl([stock], covid, () => env).total).toBeCloseTo(100 * 100 * -0.1198 * 1.5, 6);
    // A short strangle loses more than its delta implies when vol spikes.
    const strangle: RiskBook = { id: 'k', symbol: 'SPY', name: 'k', legs: [put(-1, 480, 4), call(-1, 520, 4)], spot: 500 };
    expect(stressPnl([strangle], covid, () => env).total).toBeLessThan(revalue(strangle, -0.1198, 0, DAY, env));
  });

  it('portfolio margin uses FINRA ranges and the contract minimum', () => {
    expect(pmRange('SPX')).toEqual([-0.08, 0.06]);
    expect(pmRange('AAPL')).toEqual([-0.15, 0.15]);
    const naked = portfolioMargin([put(-1, 450, 2)], 500, env, 'AAPL');
    expect(naked.worstMove).toBeCloseTo(-0.15, 9);
    expect(naked.points.length).toBe(11);
    expect(naked.requirement).toBeGreaterThan(1000);
    // A far-OTM long option: the loss is its premium at most, the $37.50 floor applies.
    const tiny = portfolioMargin([call(1, 900, 0.01)], 500, env, 'AAPL');
    expect(tiny.requirement).toBe(37.5);
  });

  it('limits and pre-trade sizing', () => {
    const rows = checkLimits({ ...DEFAULT_LIMITS, equity: 100_000 }, { spyDeltaUsd: 50_000, vega: 100, var99: 1000, bp: 10_000 });
    expect(rows.find((r) => r.name.startsWith('β'))!.ok).toBe(false); // 50 % > 30 %
    expect(rows.find((r) => r.name.startsWith('Vega'))!.ok).toBe(true);
    expect(maxQtyForRisk(450, { ...DEFAULT_LIMITS, equity: 100_000, maxTradeRiskPct: 2 })).toBe(4);
    expect(maxQtyForRisk(Infinity, DEFAULT_LIMITS)).toBe(0);
  });
});

describe('coin risk desk', () => {
  const series = (n: number, vol: number, seed: number, start = 1): Array<{ t: number; close: number }> => {
    let p = start;
    return normals(n, seed).map((z, i) => ({ t: i * 3_600_000, close: (p *= Math.exp(vol * z)) }));
  };

  it('exit cost follows the paper wallet impact model', () => {
    // $1000 into a $100k pool: impact 2 %, fee 0.3 %.
    expect(exitCostOf({ value: 1000, liq: 100_000 })).toBeCloseTo(1000 - 1000 * 0.98 * 0.997, 9);
    expect(exitCostOf({ value: 1000, liq: 100_000, cannotSell: true })).toBe(1000);
  });

  it('computes VaR, components, concentration, stress and limits', () => {
    const toks: RiskToken[] = [
      { key: 'a', symbol: 'AAA', value: 2000, liq: 500_000, bars: series(200, 0.03, 1) },
      { key: 'b', symbol: 'BBB', value: 1000, liq: 50_000, bars: series(200, 0.05, 2) },
      { key: 'c', symbol: 'NEW', value: 500, liq: 20_000, bars: series(20, 0.05, 3) },
    ];
    const r = coinRisk(toks, 6500, DEFAULT_COIN_LIMITS);
    expect(r.equity).toBe(10_000);
    expect(r.hist.windows).toBe(199 - 24 + 1);
    expect(r.hist.var99).toBeGreaterThan(r.hist.var95);
    // Components of the joint tokens sum to the joint parametric VaR (NEW is standalone).
    const joint = r.tokens[0].component + r.tokens[1].component;
    expect(r.paramVar99).toBeCloseTo(joint + r.tokens[2].var99, 6);
    expect(Number.isNaN(r.tokens[2].component)).toBe(true);
    expect(r.lvar99).toBeGreaterThanOrEqual(Math.max(r.hist.var99, r.paramVar99));
    expect(r.hhi).toBeCloseTo((2000 / 3500) ** 2 + (1000 / 3500) ** 2 + (500 / 3500) ** 2, 9);
    expect(r.stress.find((s) => s.name.startsWith('Largest'))!.pnl).toBeCloseTo(-1980, 9);
    expect(r.limits[0].ok).toBe(false); // 20 % > 10 %
    expect(r.limits[2].value).toBeCloseTo(2.5, 9); // NEW: 500 / 20k
    expect(r.tokens[0].targetNotional).toBeGreaterThan(0);
  });

  it('handles an empty wallet', () => {
    const r = coinRisk([], 1000);
    expect(r.invested).toBe(0);
    expect(r.lvar99).toBe(0);
    expect(r.limits.every((l) => l.ok)).toBe(true);
  });
});

describe('gold intermarket', () => {
  const H = 3_600_000;
  /** Gold driven by −DXY and silver, with a known structure. */
  function market(n: number) {
    const zd = normals(n, 31);
    const zs = normals(n, 37);
    const ze = normals(n, 41);
    let g = 2000;
    let s = 25;
    let d = 100;
    const gold: GBar[] = [];
    const silver: GBar[] = [];
    const dxy: GBar[] = [];
    for (let i = 0; i < n; i++) {
      const rd = 0.002 * zd[i];
      const rs = 0.006 * zs[i] - 1.2 * rd;
      const rg = 0.5 * rs - 0.6 * rd + 0.002 * ze[i];
      const go = g;
      const so = s;
      const dO = d;
      g *= Math.exp(rg);
      s *= Math.exp(rs);
      d *= Math.exp(rd);
      gold.push({ t: i * H, o: go, h: Math.max(go, g) * 1.001, l: Math.min(go, g) * 0.999, c: g });
      silver.push({ t: i * H, o: so, h: Math.max(so, s) * 1.001, l: Math.min(so, s) * 0.999, c: s });
      dxy.push({ t: i * H, o: dO, h: Math.max(dO, d) * 1.0005, l: Math.min(dO, d) * 0.9995, c: d });
    }
    return { gold, silver, dxy };
  }

  it('peer symbols for common gold tickers', () => {
    expect(silverFor('XAUUSD')).toEqual(['XAGUSD']);
    expect(silverFor('frxXAUUSD')).toEqual(['frxXAGUSD']);
    expect(silverFor('XAU_USD')).toEqual(['XAG_USD']);
    expect(silverFor('xyz:GOLD')).toEqual(['xyz:SILVER']);
    expect(silverFor('GC')).toEqual(['SI']);
    expect(silverFor('GLD')).toEqual(['SLV']);
    expect(dxyComponentsFor('frxXAUUSD').EURUSD).toBe('frxEURUSD');
    expect(dxyComponentsFor('XAU_USD').USDJPY).toBe('USD_JPY');
    // Weltrade (account suffix kept) and Hyperliquid (delisted xyz:DXY → its FX markets).
    expect(silverFor('XAUUSD_r')).toEqual(['XAGUSD_r']);
    expect(dxyFor('XAUUSD_r')).toEqual(['DXYUSD_r']);
    expect(dxyFor('XAUUSD.c')).toEqual(['DXYUSD.c']);
    expect(dxyComponentsFor('XAUUSD_r').USDSEK).toBe('USDSEK_r');
    expect(dxyComponentsFor('xyz:GOLD')).toEqual({ EURUSD: 'xyz:EUR', USDJPY: 'xyz:JPY', GBPUSD: 'xyz:GBP' });
    expect(isGoldSymbol('frxXAUUSD')).toBe(true);
    expect(isGoldSymbol('EURUSD')).toBe(false);
  });

  it('synthetic DXY reproduces the ICE formula', () => {
    const px: Record<string, number> = { EURUSD: 1.08, USDJPY: 150, GBPUSD: 1.27, USDCAD: 1.36, USDSEK: 10.5, USDCHF: 0.88 };
    const parts = Object.fromEntries(Object.entries(px).map(([k, v]) => [k, [{ t: 0, o: v, h: v, l: v, c: v }]]));
    const ice = DXY_CONST * 1.08 ** -0.576 * 150 ** 0.136 * 1.27 ** -0.119 * 1.36 ** 0.091 * 10.5 ** 0.042 * 0.88 ** 0.036;
    const { bars, used } = syntheticDxy(parts);
    expect(used.length).toBe(6);
    expect(bars[0].c).toBeCloseTo(ice, 9);
    expect(ice).toBeGreaterThan(100);
    expect(ice).toBeLessThan(110);
    // Without SEK, returns stay DXY-like: a 1 % EURUSD rise moves the index by ≈ −0.576 × (full / available) %.
    const p2 = { ...parts };
    delete p2.USDSEK;
    p2.EURUSD = [{ t: 0, o: 1.08, h: 1.08, l: 1.08, c: 1.08 }, { t: 1, o: 1.08, h: 1.0908, l: 1.08, c: 1.0908 }];
    const s2 = syntheticDxy(p2).bars;
    expect(Math.log(s2[1].c / s2[0].c)).toBeCloseTo(-0.576 * Math.log(1.01) * (1 / (1 - 0.042)), 9);
  });

  it('aligns peers and carries a missing bar forward a limited time', () => {
    const g: GBar[] = [0, 1, 2, 3, 4, 5].map((t) => ({ t, o: 1, h: 1, l: 1, c: 1 }));
    const p: GBar[] = [{ t: 0, o: 2, h: 2, l: 2, c: 2 }, { t: 5, o: 3, h: 3, l: 3, c: 3 }];
    const a = alignPeer(g, p, 2);
    expect(a.map((b) => b?.c)).toEqual([2, 2, 2, undefined, undefined, 3]);
  });

  it('runs without look-ahead and reports a baseline', () => {
    const { gold, silver, dxy } = market(1500);
    const r = runGoldIntermarket(gold, silver, dxy);
    expect(r.coverage).toBe(1);
    expect(r.trades.length).toBeGreaterThan(10);
    expect(r.baseline.trades.length).toBeGreaterThan(0);
    const p = r.points.find(Boolean)!;
    expect(p.corr).toBeLessThan(0); // gold built inverse to DXY
    for (const t of r.trades) {
      expect(t.entryI).toBe(t.i + 1);
      expect(t.entry).toBe(gold[t.entryI].o);
      if (t.exitI !== undefined) expect(t.exitI).toBeGreaterThanOrEqual(t.entryI);
    }
    // No look-ahead: truncating the future does not change earlier factor values.
    const cut = runGoldIntermarket(gold.slice(0, 900), silver, dxy);
    for (let i = 300; i < 899; i += 37) expect(cut.points[i]?.composite).toBeCloseTo(r.points[i]!.composite, 12);
    // Every closed trade's R includes the cost.
    const t = r.trades.find((x) => x.outcome === 'win')!;
    expect(t.r).toBeLessThan(GI_DEFAULTS.rr);
    expect(t.r).toBeGreaterThan(GI_DEFAULTS.rr - 0.1);
  });

  it('defaults are the daily preset and every preset runs', () => {
    expect(GI_DEFAULTS).toEqual({ ...GI_ORIGINAL, ...GI_PRESETS.find((x) => x.id === 'daily')!.p });
    expect(GI_DEFAULTS.mode).toBe('blend');
    expect(GI_INTRADAY.mode).toBe('confirm');
    const { gold, silver, dxy } = market(800);
    for (const pr of GI_PRESETS) expect(runGoldIntermarket(gold, silver, dxy, { ...GI_DEFAULTS, ...pr.p }).points.length).toBe(800);
  });

  it('a stop and target on the same bar count as the stop', () => {
    const n = 400;
    const { gold, silver, dxy } = market(n);
    const r = runGoldIntermarket(gold, silver, dxy);
    for (const t of r.trades.filter((x) => x.exitI !== undefined && x.outcome !== 'flip' && x.outcome !== 'time')) {
      const b = gold[t.exitI!];
      const both = t.dir === 1 ? b.l <= t.stop && b.h >= t.target : b.h >= t.stop && b.l <= t.target;
      if (both) expect(t.outcome).toBe('loss');
    }
  });

  it('confirm mode: only DXY-confirmed gold breakouts, split into taken / rejected, no look-ahead', () => {
    const { gold, silver, dxy } = market(1500);
    const p = { ...GI_INTRADAY };
    const r = runGoldIntermarket(gold, silver, dxy, p);
    expect(r.trades.length).toBeGreaterThan(5);
    expect(r.rejected).toBeDefined();
    // Every trade starts on a gold breakout the dollar confirmed; every rejected one on a breakout it did not.
    for (const t of r.trades) {
      const pt = r.points[t.i]!;
      expect(pt.brk).toBe(t.dir);
      expect(-t.dir * pt.dxyZ).toBeGreaterThan(p.confZ);
      expect(t.entry).toBe(gold[t.i + 1].o);
    }
    for (const t of r.rejected!.trades) expect(-t.dir * r.points[t.i]!.dxyZ > p.confZ).toBe(false);
    // The unfiltered run takes at least as many breakouts as either side alone.
    expect(r.baseline.trades.length).toBeGreaterThanOrEqual(r.trades.length);
    // z-scores use past bars only.
    const cut = runGoldIntermarket(gold.slice(0, 900), silver, dxy, p);
    for (let i = 400; i < 899; i += 41) {
      expect(cut.points[i]?.dxyZ).toBeCloseTo(r.points[i]!.dxyZ, 12);
      expect(cut.points[i]?.brk).toBe(r.points[i]!.brk);
    }
    // Excursions are recorded and bounded by the outcome.
    for (const t of r.trades.filter((x) => x.outcome === 'loss' && !x.be)) expect(t.maeR!).toBeLessThanOrEqual(-0.99);
    for (const t of r.trades.filter((x) => x.outcome === 'win')) expect(t.mfeR!).toBeGreaterThanOrEqual(p.rr - 1e-9);
    // Early exits close at the next open after DXY turned against the trade and silver diverged.
    for (const t of r.trades.filter((x) => x.outcome === 'flip')) {
      const pt = r.points[t.exitI! - 1]!;
      expect(t.dir * pt.dxyZ).toBeGreaterThan(1);
      expect(t.exit).toBe(gold[t.exitI!].o);
    }
  });

  it('break-even keeps R in the first risk and advanced stats add up', () => {
    const { gold, silver, dxy } = market(1500);
    const r = runGoldIntermarket(gold, silver, dxy, { ...GI_INTRADAY, breakEven: true, confDxy: false });
    const be = r.trades.filter((t) => t.be && t.outcome === 'loss');
    for (const t of be) expect(Math.abs(t.r)).toBeLessThan(0.2); // stopped at entry: ≈ 0R minus cost, not a full −1R
    const a = r.adv;
    const closed = r.trades.filter((t) => t.outcome !== 'open');
    expect(a.longs.n + a.shorts.n).toBe(closed.length);
    expect(a.sqn).toBeCloseTo((r.stats.avgR / a.sdR) * Math.sqrt(closed.length), 9);
    expect(a.corrDxy).toBeLessThan(0);
    expect(a.corrSilver).toBeGreaterThan(0);
    expect(a.avgMfeR).toBeGreaterThan(0);
    expect(a.avgMaeR).toBeLessThan(0);
  });

  it('session window and daily bias gate entries, using the previous day only', () => {
    const { gold, silver, dxy } = market(3000);
    const p = { ...GI_INTRADAY, htfBias: 'off' as const, sessFrom: 7, sessTo: 21 };
    const r = runGoldIntermarket(gold, silver, dxy, p);
    expect(r.trades.length).toBeGreaterThan(0);
    for (const t of [...r.trades, ...r.baseline.trades, ...r.rejected!.trades]) {
      const h = new Date(gold[t.i].t).getUTCHours();
      expect(h >= 7 && h < 21).toBe(true);
    }
    const bias = dailyBias(gold, silver, dxy, 'trend');
    const cut = dailyBias(gold.slice(0, 2000), silver, dxy, 'trend');
    // A bar's bias only uses completed earlier days: cutting the future (and the rest of today) changes nothing.
    for (let i = 0; i < 2000; i += 13) expect(cut[i]).toBe(bias[i]);
    const rb = runGoldIntermarket(gold, silver, dxy, { ...GI_INTRADAY, htfBias: 'trend', sessFrom: 0, sessTo: 0 });
    for (const t of rb.trades) expect(bias[t.i]).toBe(t.dir);
    expect(rb.adv.avgCostR).toBeGreaterThan(0);
  });

  it('overnight model: 13:00 → 08:00 New York, Mon–Thu, trend from completed days only', () => {
    expect(nyTime(Date.UTC(2026, 6, 1, 17)).hour).toBe(13); // July: EDT = UTC−4
    expect(nyTime(Date.UTC(2026, 11, 1, 18)).hour).toBe(13); // December: EST = UTC−5
    // 1h gold bars over ~400 days with an upward drift (trend up after 126 days).
    const H0 = Date.UTC(2025, 0, 1);
    const n = 400 * 24;
    const z = normals(n, 53);
    let px = 2000;
    const gold: GBar[] = [];
    for (let i = 0; i < n; i++) {
      const o = px;
      px *= Math.exp(0.00005 + 0.002 * z[i]);
      gold.push({ t: H0 + i * 3_600_000, o, h: Math.max(o, px) * 1.0005, l: Math.min(o, px) * 0.9995, c: px });
    }
    const r = runGoldIntermarket(gold, [], [], GI_OVERNIGHT);
    expect(r.trades.length).toBeGreaterThan(50);
    expect(r.nightly!.n).toBe(r.trades.filter((x) => x.outcome !== 'open').length);
    for (const tr of r.trades) {
      const a = nyTime(gold[tr.entryI].t);
      expect(a.hour).toBe(13);
      expect([1, 2, 3, 4]).toContain(a.dow);
      expect(tr.entry).toBe(gold[tr.entryI].o);
      if (tr.exitI !== undefined) {
        const e = nyTime(gold[tr.exitI].t);
        expect(e.hour).toBe(8);
        expect(e.date > a.date).toBe(true);
        expect(tr.exit).toBe(gold[tr.exitI].o);
      }
    }
    // Every-night baseline ⊇ traded nights, and skipped nights are disjoint from traded ones.
    expect(r.baseline.trades.length).toBeGreaterThanOrEqual(r.trades.length);
    const took = new Set(r.trades.map((x) => x.entryI));
    for (const x of r.rejected!.trades) expect(took.has(x.entryI)).toBe(false);
    // No look-ahead: dropping the future does not change earlier trades.
    const cut = runGoldIntermarket(gold.slice(0, 300 * 24), [], [], GI_OVERNIGHT);
    const early = r.trades.filter((x) => (x.exitI ?? Infinity) < 300 * 24 - 1);
    expect(cut.trades.slice(0, early.length).map((x) => [x.entryI, x.exitI])).toEqual(early.map((x) => [x.entryI, x.exitI]));
  });
});
