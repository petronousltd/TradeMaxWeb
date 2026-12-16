// Option tab → PDF library: the maths behind each PDF, checked against the numbers the PDFs print.
import { describe, expect, it } from 'vitest';
import { expectedChange, expectedPriceChange, gammaEffect, deltaEffect, ratios, thetaEffect, WARNING_LEVEL } from '../src/options/johnson';
import { fitGarch, forecastPath, forecastVol, garchFilter, hedgedReturn, volSignal, type GarchParams } from '../src/options/garch';
import { bearCallLadder, bearPutLadder, bullCallLadder, callBackspread, dividerTargets, pickEwStrategy, putBackspread, wave5Targets } from '../src/options/elliottPlan';
import { adjustBook, ADJ_TREE, chipsHawa, coverage, ironFlyWing, markToMarket, nextAdjustment, parityCall, parityPut, sigmaMove, surrogate, triggerMove, type AdjState, type CallBook } from '../src/options/pdfRules';
import { buildModelLegs, exampleRows, PDF_STRATEGIES, PDFS, strategiesOf, strikeForDelta, type ModelMarket } from '../src/options/pdfLibrary';
import { rbfPrice, upOutCallExact } from '../src/options/rbf';
import { bsm } from '../src/options/pricing';

const near = (a: number, b: number, tol: number) => expect(Math.abs(a - b)).toBeLessThanOrEqual(tol);

describe('Johnson — risk / return ratios (RUT iron condor, 2013-04-18)', () => {
  it('reproduces each printed effect', () => {
    near(thetaEffect(29.26, 3), 87.78, 1e-9);
    near(expectedPriceChange(901.6, 0.206, 3), 17.0, 0.005);
    near(deltaEffect(0.25, 17), -4.25, 1e-9);
    near(gammaEffect(-0.66, 17), -95.33, 0.05);
    near(expectedChange(2.57, 3), 3.762, 0.001);
    near(expectedChange(0.0095, 3), 0.0139, 0.0001);
  });
  it('reproduces DTRRR −1.13, VTRRR −3.51, RTRRR −0.0002', () => {
    const r = ratios({ up: 901.6, iv: 0.206, delta: 0.25, gamma: -0.66, theta: 29.26, vega: -81.9, rho: 1.14, dviv: 2.57, dvrf: 0.0095, hpd: 3 });
    expect(r.valid).toBe(true);
    near(r.dtrrr, -1.13, 0.01);
    near(r.vtrrr, -3.51, 0.01);
    near(r.rtrrr, -0.0002, 0.0001);
    expect(r.vtrrr).toBeGreaterThan(WARNING_LEVEL);
  });
  it('flags positions without positive theta / negative gamma as invalid', () => {
    expect(ratios({ up: 100, iv: 0.2, delta: 0, gamma: 0.1, theta: -5, vega: 10, rho: 0, dviv: 1, dvrf: 0.01 }).valid).toBe(false);
  });
});

describe('GARCH / TARCH / CTARCH', () => {
  // Deterministic simulation of a TARCH(1,1) with Student-t(8) shocks.
  const simulate = (p: GarchParams, n: number) => {
    let seed = 12345;
    const u = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) + 0.5) / 2 ** 31;
    const gauss = () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
    const tdraw = () => {
      let chi = 0;
      for (let i = 0; i < p.nu; i++) chi += gauss() ** 2;
      return (gauss() / Math.sqrt(chi / p.nu)) * Math.sqrt((p.nu - 2) / p.nu);
    };
    let h = p.omega / (1 - p.alpha - p.gamma / 2 - p.beta);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const e = Math.sqrt(h) * tdraw();
      out.push(p.mu + e);
      h = p.omega + (p.alpha + (e < 0 ? p.gamma : 0)) * e * e + p.beta * h;
    }
    return out;
  };
  const truth: GarchParams = { kind: 'tarch', mu: 0.03, omega: 0.05, alpha: 0.04, gamma: 0.1, beta: 0.88, rho: 0, phi: 0, nu: 8 };
  const r = simulate(truth, 3000);

  it('recovers the simulated TARCH parameters', () => {
    const f = fitGarch(r, 'tarch');
    near(f.params.beta, truth.beta, 0.06);
    near(f.params.alpha + f.params.gamma / 2, truth.alpha + truth.gamma / 2, 0.04);
    expect(f.params.gamma).toBeGreaterThan(0);
    expect(f.persistence).toBeLessThan(1);
    expect(f.variance.length).toBe(r.length);
  });
  it('TARCH beats GARCH on asymmetric data, and the forecast mean-reverts', () => {
    const g = fitGarch(r, 'garch');
    const t = fitGarch(r, 'tarch');
    expect(t.logLik).toBeGreaterThan(g.logLik);
    const path = forecastPath(t, 400);
    const lr = t.params.omega / (1 - t.persistence);
    expect(Math.abs(path[399] - lr)).toBeLessThan(Math.abs(path[0] - lr) + 1e-12);
    expect(forecastVol(t, 20)).toBeGreaterThan(0);
  });
  it('fits CTARCH and filters the long-run component', () => {
    const c = fitGarch(r, 'ctarch');
    expect(Number.isFinite(c.logLik)).toBe(true);
    expect(c.longRun.length).toBe(r.length);
    const f = garchFilter(r.map((x) => x - c.params.mu), c.params);
    expect(f.variance.every((v) => v > 0)).toBe(true);
  });
  it('signal: forecast above IV → buy, below → sell, inside the filter → none', () => {
    expect(volSignal(0.25, 0.2)).toBe('buy');
    expect(volSignal(0.18, 0.2)).toBe('sell');
    expect(volSignal(0.21, 0.2, 0.02)).toBe('none');
    near(hedgedReturn(10, 11, 100, 'long'), 0.01, 1e-12);
    near(hedgedReturn(10, 11, 100, 'short'), -0.01, 1e-12);
  });
  it('needs at least 60 returns', () => {
    expect(() => fitGarch(r.slice(0, 30), 'garch')).toThrow();
  });
});

describe('Elliott wave option strategies', () => {
  it('wave-5 Fibonacci targets (natural gas)', () => {
    const t = wave5Targets(6.838, 10.294, 8.663).map((x) => x.price);
    near(t[0], 9.983, 0.002);
    near(t[1], 10.799, 0.002);
    near(t[2], 14.255, 0.002);
    const d = dividerTargets(6.838, 10.294);
    near(d.equal, 13.75, 0.001);
    near(d.golden, 12.43, 0.01);
  });
  it('break-evens of the worked trades T2–T4', () => {
    const t2 = bullCallLadder(1850, 2010, 2050, 54.5);
    near(t2.be1, 1904.5, 1e-9);
    near(t2.be2, 2155.5, 1e-9);
    near(t2.maxProfit, 105.5, 1e-9);
    const t3 = bearCallLadder(300, 330, 350, 0.61);
    near(t3.maxRisk, 29.39, 1e-9);
    near(t3.be2, 379.39, 1e-9);
    const t4 = callBackspread(9, 9.5, 1.049);
    near(t4.maxRisk, 1.549, 1e-9);
    near(t4.be, 11.049, 1e-9);
  });
  it('corrected signs: put ladder BE2 and put backspread BE', () => {
    // +100P / −90P / −80P for 2: below 80 the position loses 1 per point; payoff 10 − 2 at 80 → zero at 72.
    expect(bearPutLadder(100, 90, 80, 2).be2).toBe(72);
    // −1 100P / +2 90P for 1 debit: max risk 11 at 90, break-even 90 − 11 = 79.
    expect(putBackspread(100, 90, 1).be).toBe(79);
  });
  it('picks a strategy from the wave state', () => {
    // Wave 4 of an uptrend is a down move: middle stage → bear put ladder.
    const p = pickEwStrategy({ trend: 'up', position: '4', stage: 'middle', structure: 'zigzag', highDegree: false });
    expect(p.direction).toBe('down');
    expect(p.key).toBe('ew_bear_put_ladder');
    // Clear wave 5 after a deep wave 4 → call backspread.
    const q = pickEwStrategy({ trend: 'up', position: '5', stage: 'early', structure: 'impulse', highDegree: true, priorDepth: 'deep' });
    expect(q.key).toBe('ew_call_backspread');
    // Wave 1 needs a key reversal.
    expect(pickEwStrategy({ trend: 'up', position: '1', stage: 'early', structure: 'impulse', highDegree: true }).key).toBeUndefined();
  });
});

describe('Catolico — option adjustments', () => {
  it('σ = P·V/√t and the 1.5 σ trigger', () => {
    near(sigmaMove(80, 0.3), 1.5119, 0.0001);
    near(1.5 * sigmaMove(80, 0.3), 2.2678, 0.0001);
    near(coverage(1.5), 0.8664, 0.0001);
    expect(triggerMove(80, 82.3, 0.3).move).toBe('up');
    expect(triggerMove(80, 81, 0.3).move).toBe('none');
    expect(triggerMove(80, 77.7, 0.3).move).toBe('down');
  });
  const walk = (moves: Array<'up' | 'down'>) => {
    let state: AdjState = 'long_call';
    let book: CallBook = { 80: 1 };
    for (const m of moves) {
      const s: ReturnType<typeof nextAdjustment> = nextAdjustment(state, m);
      if (!s) throw new Error(`no ${m} rule from ${state}`);
      book = adjustBook(book, 80, 5, s.add);
      state = s.to;
    }
    return { state, book };
  };
  it('rally path: long call → vertical → fly → condor +80/−85/−90/+95', () => {
    expect(walk(['up']).book).toEqual({ 80: 1, 85: -1 });
    expect(walk(['up', 'up']).book).toEqual({ 80: 1, 85: -2, 90: 1 });
    const c = walk(['up', 'up', 'up']);
    expect(c.state).toBe('condor');
    expect(c.book).toEqual({ 80: 1, 85: -1, 90: -1, 95: 1 });
  });
  it('drop path: ratio → open ratio condor +75/−80/−85 → +70/−75/−85', () => {
    expect(walk(['down']).book).toEqual({ 80: 1, 85: -2 });
    expect(walk(['down', 'down']).book).toEqual({ 75: 1, 80: -1, 85: -1 });
    expect(walk(['down', 'down', 'down']).book).toEqual({ 70: 1, 75: -1, 85: -1 });
    expect(ADJ_TREE.length).toBe(6);
  });
});

describe('Option & future basics, derivative primer, trading secrets', () => {
  it('futures mark-to-market', () => {
    const rows = markToMarket(1000, [1100, 1050], 500, 1);
    expect(rows[0].mtm).toBe(50000);
    expect(rows[1].mtm).toBe(-25000);
    expect(rows[1].cum).toBe(25000);
  });
  it('chips & hawa', () => {
    const x = chipsHawa('call', 5000, 5136, 136 + 50);
    expect(x.chips).toBe(136);
    expect(x.hawa).toBe(50);
  });
  it('put-call parity round trip', () => {
    const S = 100, K = 100, r = 0.05, T = 0.5, sigma = 0.25;
    const c = bsm({ right: 'call', S, K, T, sigma, r }).price;
    const p = bsm({ right: 'put', S, K, T, sigma, r }).price;
    near(parityCall(S, p, K, r, T), c, 1e-9);
    near(parityPut(S, c, K, r, T), p, 1e-9);
  });
  it('surrogate (long 2000 C @105 / short 2400 C @50) costs 55, pays 400 → 345 profit at 2400', () => {
    const s = surrogate(2000, 105, 2400, 50);
    expect(s.cost).toBe(55);
    expect(s.width).toBe(400);
    expect(s.maxProfit).toBe(345);
  });
  it('iron-butterfly wing = ATM IV × √(days/365) × ATM strike', () => {
    near(ironFlyWing(0.2, 365, 100), 20, 1e-12);
    near(ironFlyWing(0.3, 30, 400), 0.3 * Math.sqrt(30 / 365) * 400, 1e-12);
  });
});

describe('PDF library', () => {
  const m: ModelMarket = { S: 100, iv: 0.25, skew: 0.3, r: 0.04, q: 0, now: Date.UTC(2026, 0, 5), nearDte: 30, farDte: 60, step: 1, qty: 1 };
  it('covers all eleven PDFs and every strategy builds legs', () => {
    expect(PDFS.length).toBe(11);
    for (const p of PDFS) expect(strategiesOf(p.id).length).toBeGreaterThan(0);
    for (const s of PDF_STRATEGIES) {
      const legs = buildModelLegs(s, { ...m, ...s.market });
      expect(legs.length, s.id).toBeGreaterThan(0);
      for (const l of legs) {
        expect(Number.isFinite(l.price), s.id).toBe(true);
        if (l.kind !== 'stock') expect(l.strike!, s.id).toBeGreaterThan(0);
      }
    }
  });
  it('strike for a target delta', () => {
    const K = strikeForDelta(m, 'call', 0.16, 30 / 365);
    const d = bsm({ right: 'call', S: 100, K, T: 30 / 365, sigma: 0.25 - 0.3 * Math.log(K / 100), r: 0.04 }).delta;
    near(d, 0.16, 0.03);
    expect(strikeForDelta(m, 'put', 0.16, 30 / 365)).toBeLessThan(100);
  });
  it('every worked example matches its PDF, except the flagged source errors', () => {
    const flagged = new Set(['long_combo', 'bull_call_spread', 'short_strangle', 'short_call_butterfly', 'short_put_ladder', 'long_guts', 'bear_put_spread']);
    const bad: string[] = [];
    let n = 0;
    for (const s of PDF_STRATEGIES) {
      if (!s.example) continue;
      for (const r of exampleRows(s.example)) {
        n++;
        if (!r.ok && !flagged.has(s.id)) bad.push(`${s.id} @${r.S}: stated ${r.stated}, computed ${r.computed}`);
      }
    }
    expect(n).toBeGreaterThan(50);
    expect(bad).toEqual([]);
  });
});

describe('RBF option pricing (Kansa, multiquadric, Crank–Nicolson)', () => {
  const base = { contract: 'euro_call' as const, E: 15, T: 1, sigma: 0.3, r: 0.05, a: 1, b: 30 };
  it('European call reproduces the paper table and approaches Black-Scholes', () => {
    const want: Array<[number, number]> = [[30, 2.12391], [50, 2.12766], [80, 2.13318]];
    for (const [N, v] of want) near(rbfPrice({ ...base, N, M: N }).value(15), v, 2e-4);
    const bs = bsm({ right: 'call', S: 15, K: 15, T: 1, sigma: 0.3, r: 0.05 }).price;
    near(rbfPrice({ ...base, N: 80, M: 80 }).value(15), bs, 0.01);
  });
  it('up-and-out call vs the closed form', () => {
    near(rbfPrice({ ...base, contract: 'up_out_call', N: 40, M: 40 }).value(15), 1.82173, 2e-3);
    near(upOutCallExact(15, 15, 30, 1, 0.3, 0.05), 1.81872, 2e-3);
  });
  it('American put (E 50, T 5/12, σ 40 %, r 10 %) ≈ 4.2932', () => {
    near(rbfPrice({ contract: 'american_put', E: 50, T: 5 / 12, sigma: 0.4, r: 0.1, a: 1, b: 100, N: 50, M: 50 }).value(50), 4.2932, 0.005);
  });
});

// ── Scanner and recorded trade plans on a synthetic, internally consistent chain ──
import { mapToChain, marketState, scanPdfStrategies, strategyBias } from '../src/options/pdfScanner';
import { applyPlanB, buildOptionPlan, closePlan, evaluatePlan, recordMark } from '../src/options/optionPlan';
import { pdfStrategy } from '../src/options/pdfLibrary';
import type { Bar, UsChain, UsContract } from '../src/options/chain';

const NOW = Date.UTC(2026, 5, 1, 14);
const synthChain = (spot: number, ivAtm = 0.3): UsChain => {
  const contracts: UsContract[] = [];
  const expiries: string[] = [];
  for (const d of [7, 14, 28, 35, 42, 56, 91, 120, 182, 365]) {
    const expiry = NOW + d * 86_400_000;
    const expDate = new Date(expiry).toISOString().slice(0, 10);
    expiries.push(expDate);
    for (let K = 50; K <= 150; K += 1) {
      for (const right of ['call', 'put'] as const) {
        const iv = Math.max(0.05, ivAtm - 0.3 * Math.log(K / spot));
        const px = bsm({ right, S: spot, K, T: d / 365, sigma: iv, r: 0.04 }).price;
        const mark = Math.max(0.01, px);
        contracts.push({ occ: `SYN${expDate}${right[0]}${K}`, right, strike: K, expiry, expDate, bid: mark * 0.97, ask: mark * 1.03, mark, fair: mark, volume: 500, oi: 1000, iv, ivs: iv });
      }
    }
  }
  return { symbol: 'SYN', assetclass: 'stocks', spot, asOf: NOW, fetchedAt: NOW, expiries, contracts, r: 0.04, q: 0 };
};
const synthBars = (n: number, drift: number): Bar[] => {
  let p = 100 / Math.exp(drift * n);
  return Array.from({ length: n }, (_, i) => {
    p *= Math.exp(drift + 0.004 * Math.sin(i * 1.7));
    return { t: NOW - (n - i) * 86_400_000, open: p, high: p * 1.005, low: p * 0.995, close: p, volume: 1e6 };
  });
};

describe('PDF strategy scanner', () => {
  const chain = synthChain(100);
  const env = { r: 0.04, q: 0, now: NOW };
  it('classifies strategies by their own Greeks', () => {
    expect(strategyBias(pdfStrategy('bull_call_spread')!).dir).toBe('bull');
    expect(strategyBias(pdfStrategy('bear_put_spread')!).dir).toBe('bear');
    expect(strategyBias(pdfStrategy('iron_condor')!)).toEqual({ dir: 'neutral', vol: 'short' });
    expect(strategyBias(pdfStrategy('long_straddle')!).vol).toBe('long');
  });
  it('maps legs onto listed contracts, keeping calendars on two expiries', () => {
    const legs = buildModelLegs(pdfStrategy('jn_calendar')!, { S: 100, iv: 0.3, skew: 0.3, r: 0.04, q: 0, now: NOW, nearDte: 29, farDte: 57, step: 1, qty: 1 });
    const m = mapToChain(legs, chain, 100, NOW);
    expect(m.legs).toBeDefined();
    expect(new Set(m.legs!.map((l) => l.expDate)).size).toBe(2);
    expect(m.legs!.every((l) => l.occ)).toBe(true);
  });
  it('scans every strategy of every PDF; uptrend + rich IV favours bullish premium selling', () => {
    const bars = synthBars(300, 0.002);
    const ms = marketState(chain, bars);
    expect(ms.trend).toBe('up');
    expect(ms.hv20!).toBeLessThan(ms.atmIv);
    const rows = scanPdfStrategies({ chain, bars, env, garch: false });
    expect(rows.length).toBe(PDF_STRATEGIES.length);
    const ok = rows.filter((r) => !r.error);
    expect(ok.length).toBeGreaterThan(PDF_STRATEGIES.length * 0.9);
    const bps = rows.find((r) => r.id === 'bull_put_spread')!;
    expect(bps.checks.find((c) => c.test.startsWith('Uptrend'))?.ok).toBe(true);
    expect(bps.checks.find((c) => c.test.startsWith('Premium rich'))?.ok).toBe(true);
    const bear = rows.find((r) => r.id === 'bear_put_spread')!;
    expect(bear.checks.find((c) => c.test.startsWith('Downtrend'))?.ok).toBe(false);
    expect(bear.status).not.toBe('entry');
    // Ranked: entries first.
    const firstNon = ok.findIndex((r) => r.status !== 'entry');
    expect(ok.slice(firstNon).every((r) => r.status !== 'entry')).toBe(true);
  });
});

describe('Recorded trade plan — Plan A and Plan B', () => {
  const chain = synthChain(100);
  const env = { r: 0.04, q: 0, now: NOW };
  const bars = synthBars(300, 0.002);
  const ms = marketState(chain, bars);
  const mk = (id: string) => {
    const st = pdfStrategy(id)!;
    const row = scanPdfStrategies({ chain, bars, env, garch: false }, [id])[0];
    return buildOptionPlan({ st, legs: row.legs, symbol: 'SYN', ms, bias: row.bias, env, checks: row.checks });
  };
  it('iron condor: 50 % credit target, two-sided roll as Plan B, triggers journalled once', () => {
    const p = mk('iron_condor');
    expect(p.net).toBeLessThan(0);
    expect(p.planA.target).toBeCloseTo(0.5 * p.maxProfit, 6);
    expect(p.planB.map((m) => m.id)).toEqual(['B-up', 'B-down']);
    const above = p.rules.find((r) => r.id === 'B-above')!;
    const m1 = evaluatePlan(p, env, chain, above.level + 1);
    expect(m1.hits.some((h) => h.id === 'B-above')).toBe(true);
    expect(m1.moves[0].id).toBe('B-up');
    const p2 = recordMark(p, m1, NOW);
    expect(p2.journal.length).toBe(p.journal.length + m1.fresh.length);
    expect(recordMark(p2, evaluatePlan(p2, env, chain, above.level + 1), NOW).journal.length).toBe(p2.journal.length);
  });
  it('Catolico long call: Plan B follows the adjustment tree on listed strikes', () => {
    const p = mk('ca_long_call');
    const up = p.planB.find((m) => m.id === 'B-up')!;
    const K0 = p.legs[0].strike!;
    expect(up.add).toHaveLength(1);
    expect(up.add[0].qty).toBe(-1);
    expect(up.add[0].strike).toBe(K0 + ms.step);
    const down = p.planB.find((m) => m.id === 'B-down')!;
    expect(down.add[0].qty).toBe(-2);
    const priced = mapToChain(down.add, chain, chain.spot, NOW).legs!;
    const p2 = applyPlanB(p, down, priced, NOW, 100, 0);
    expect(p2.status).toBe('planB');
    expect(p2.legs.length).toBe(p.legs.length + 1);
    // At entry prices the P&L is ~0 (fair marks) and the credit lowered the net debit.
    expect(p2.net).toBeLessThan(p.net);
    near(evaluatePlan(p2, env, chain).pnl, 0, 1e-6);
    const c = closePlan(p2, NOW, 100, 12);
    expect(c.status).toBe('closed');
    expect(c.journal.at(-1)!.kind).toBe('closed');
  });
  it('profit target and time exit fire', () => {
    const p = mk('bull_call_spread');
    const m = evaluatePlan(p, { ...env, now: p.planA.timeExit + 1 }, undefined, 130);
    expect(m.hits.map((h) => h.id)).toContain('A-time');
    expect(m.hits.map((h) => h.id)).toContain('A-target');
    expect(m.advice).toMatch(/target/);
  });
});

describe('Trade plan edge cases', () => {
  const chain = synthChain(100);
  const env = { r: 0.04, q: 0, now: NOW };
  const bars = synthBars(300, -0.002);
  const ms = marketState(chain, bars);
  it('an in-the-money short strike at entry does not fire Plan B immediately', () => {
    const st = pdfStrategy('bear_call_spread')!;
    const row = scanPdfStrategies({ chain, bars, env, garch: false }, ['bear_call_spread'])[0];
    const p = buildOptionPlan({ st, legs: row.legs, symbol: 'SYN', ms, bias: row.bias, env });
    const m = evaluatePlan(p, env, chain);
    expect(m.hits).toEqual([]);
    expect(m.advice).toMatch(/Plan A in force/);
    // Credit spread → premium-seller time exit.
    expect(p.rules.find((r) => r.id === 'A-time')!.text).not.toMatch(/long premium/);
  });
  it('scanner step is ~1.5 % of spot in listed increments', () => {
    expect(ms.step).toBe(2);
  });
});
