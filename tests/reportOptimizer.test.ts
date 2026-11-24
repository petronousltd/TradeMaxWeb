import { describe, expect, it } from 'vitest';
import type { BtTrade } from '../src/report/metrics';
import { candKey, heatmap, normInv, optimize, optimizeAsync, overfit, pareto, portfolio, rankRows, sensitivity, sessions, statsOf, walkForward } from '../src/report/optimizer';

const H = 3_600_000;
const T0 = Date.UTC(2026, 9, 1);
const mk = (strategy: string, symbol: string, i: number, dir: 1 | -1, r: number, venue = 'Deriv'): BtTrade => ({
  symbol,
  venue,
  strategy,
  dir,
  entry: 100,
  sl: 100 - dir,
  r,
  how: r > 0 ? 'tp' : 'sl',
  tFill: T0 + i * 6 * H,
  tExit: T0 + i * 6 * H + 2 * H,
});

describe('Report optimizer', () => {
  it('statsOf: mean, PF, score and the in / out-of-sample split', () => {
    const s = statsOf(
      [
        { r: 2, t: 0 },
        { r: -1, t: 1 },
        { r: 2, t: 10 },
        { r: 1, t: 11 },
        { r: -1, t: 12 },
      ],
      5,
    );
    expect(s.n).toBe(5);
    expect(s.meanR).toBeCloseTo(0.6);
    expect(s.pf).toBeCloseTo(5 / 2);
    expect(s.isN).toBe(2);
    expect(s.oosN).toBe(3);
    expect(s.oosMeanR).toBeCloseTo(2 / 3);
    expect(s.robust).toBe(true);
    expect(s.score).toBeGreaterThan(0);
  });

  it('finds the secondary that picks the primary’s winners, and the best strategy per asset', () => {
    const trades: BtTrade[] = [];
    const signals: BtTrade[] = [];
    for (let i = 0; i < 100; i++) {
      const sym = i % 2 ? 'R_10' : 'R_100';
      const win = i % 3 === 0;
      // Primary 'p': 1 win in 3 at +2R / −1R → break-even overall.
      trades.push(mk('p', sym, i, 1, win ? 2 : -1));
      // Signal-only 'kl' agrees (same side, same time) only with the winners.
      if (win) signals.push({ ...mk('kl', sym, i, 1, 0), tExit: T0 + i * 6 * H });
      // 'noise': never helps.
      trades.push(mk('noise', sym, i, -1, i % 2 ? -1 : 0.5));
      // 'r10only': strong on R_10, poor on R_100.
      trades.push(mk('r10only', sym, i, 1, sym === 'R_10' ? 1.5 : -1));
    }
    const res = optimize({
      trades,
      signals,
      primaries: ['p', 'noise', 'r10only'],
      secondaries: ['p', 'noise', 'r10only', 'kl'],
      from: T0,
      to: T0 + 101 * 6 * H,
      windowMs: H,
      minTrades: 8,
    });
    expect(res.tested).toBeGreaterThan(10);
    expect(res.markets).toBe(2);
    expect(res.feeds).toBe(1);
    const best = rankRows(res.rows, 'expectancy', 'all', 8)[0];
    expect(best.cand.primary).toBe('p');
    expect(best.cand.secondaries).toContain('kl');
    expect(best.meanR).toBeCloseTo(2);
    expect(best.robust).toBe(true);
    // One best row per asset.
    const perAsset = rankRows(res.rows, 'score', 'asset', 8, 1);
    expect(perAsset.map((r) => r.scope).sort()).toEqual(['Deriv|R_10', 'Deriv|R_100']);
    // Among singles, r10only leads on R_10.
    const singlesR10 = rankRows(
      res.rows.filter((r) => r.cand.mode === 'portfolio'),
      'expectancy',
      'asset',
      8,
    ).filter((r) => r.scope === 'Deriv|R_10');
    expect(singlesR10[0].cand.primary).toBe('r10only');
    // One row per primary + secondaries (+ agree) and scope: confirm vs confirm + exit twins collapse to the better one.
    const ranked = rankRows(res.rows, 'score', 'all', 8);
    const keys = ranked.map((r) => `${r.cand.primary}|${r.cand.secondaries.join('+')}|${r.cand.agree}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(res.rows.filter((r) => r.kind === 'all').length).toBeGreaterThan(ranked.length);
    // Fewer than minTrades never rank.
    expect(rankRows(res.rows, 'score', 'all', 1000)).toEqual([]);
  });

  it('a bias secondary (state) confirms only trades on its side', () => {
    const trades = Array.from({ length: 40 }, (_, i) => mk('p', 'X', i, i % 2 ? 1 : -1, i % 2 ? 1 : -1));
    const res = optimize({
      trades,
      states: { mtf: { 'Deriv|X': { t: [T0 - H], d: [1], c: [100] } } },
      primaries: ['p'],
      secondaries: ['mtf'],
      from: T0,
      to: T0 + 41 * 6 * H,
      windowMs: H,
      minTrades: 5,
    });
    const f = res.rows.find((r) => r.kind === 'all' && r.cand.secondaries[0] === 'mtf' && r.cand.mode === 'filter')!;
    expect(f.n).toBe(20);
    expect(f.meanR).toBe(1);
  });
});

// Seeded uniform random numbers.
function rnd(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const span = { from: T0, to: T0 + 200 * 6 * H };

describe('Report optimizer: advanced analyses', () => {
  it('normInv inverts normal quantiles', () => {
    expect(normInv(0.5)).toBeCloseTo(0, 6);
    expect(normInv(0.975)).toBeCloseTo(1.959964, 4);
    expect(normInv(0.01)).toBeCloseTo(-2.326348, 4);
  });

  it('statsOf: drawdown, Sharpe, Sortino, Calmar', () => {
    const s = statsOf([1, -1, -1, 2, 1].map((r, t) => ({ r, t })), 99);
    expect(s.maxDdR).toBe(2);
    expect(s.calmar).toBeCloseTo(2 / 2);
    expect(s.sharpe).toBeCloseTo(0.4 / s.sdR);
    expect(s.sortino).toBeGreaterThan(s.sharpe);
  });

  it('pure noise is flagged as over-fit; a real edge among noise survives the deflation', () => {
    const r = rnd(3);
    const trades: BtTrade[] = [];
    for (let k = 0; k < 40; k++) for (let i = 0; i < 200; i++) trades.push(mk(`n${k}`, 'X', i, 1, r() < 0.5 ? 1 : -1));
    const noise = optimize({ trades, primaries: Array.from({ length: 40 }, (_, k) => `n${k}`), secondaries: [], ...span, windowMs: H, topPrimaries: 0 });
    const best = rankRows(noise.rows, 'score', 'all', 8)[0];
    const of = overfit(noise, best.cand.key);
    expect(of.trials).toBe(40);
    expect(of.dsr).toBeLessThan(0.9);
    expect(of.pbo).toBeGreaterThan(0.2);
    expect(of.pAdj).toBeGreaterThanOrEqual(of.p);
    // Add a real edge: wins 65 % at 1:1.
    for (let i = 0; i < 200; i++) trades.push(mk('edge', 'X', i, 1, r() < 0.65 ? 1 : -1));
    const withEdge = optimize({ trades, primaries: ['edge', ...Array.from({ length: 40 }, (_, k) => `n${k}`)], secondaries: [], ...span, windowMs: H, topPrimaries: 0 });
    const top = rankRows(withEdge.rows, 'score', 'all', 8)[0];
    expect(top.cand.primary).toBe('edge');
    const of2 = overfit(withEdge, top.cand.key);
    expect(of2.dsr).toBeGreaterThan(0.9);
    expect(of2.pbo).toBeLessThan(of.pbo);
  });

  it('walk-forward re-picks per window and measures what carried over', () => {
    const trades: BtTrade[] = [];
    for (let i = 0; i < 200; i++) {
      trades.push(mk('steady', 'X', i, 1, i % 4 === 0 ? -1 : 1)); // +0.5R a trade throughout
      trades.push(mk('fades', 'X', i, 1, i < 100 ? 3 : -1)); // great early, broken later
    }
    const res = optimize({ trades, primaries: ['steady', 'fades'], secondaries: [], ...span, windowMs: H, topPrimaries: 0 });
    const wf = walkForward(res, { folds: 4 });
    expect(wf.folds).toHaveLength(4);
    expect(wf.folds.every((f) => f.key && f.oosN > 0)).toBe(true);
    // Early folds pick 'fades' (better in sample); it breaks after the midpoint, so efficiency is well below 1.
    expect(wf.folds[0].key).toBe(candKey({ primary: 'fades', secondaries: [], mode: 'portfolio', agree: 'all' }));
    expect(wf.efficiency).toBeLessThan(0.8);
    const anchored = walkForward(res, { folds: 4, anchored: true });
    expect(anchored.anchored).toBe(true);
    expect(anchored.folds[3].isFrom).toBe(res.from);
    // Steady alone: every fold keeps its edge.
    const steady = optimize({ trades: trades.filter((t) => t.strategy === 'steady'), primaries: ['steady'], secondaries: [], ...span, windowMs: H, topPrimaries: 0 });
    const w2 = walkForward(steady, { folds: 4 });
    expect(w2.positiveFolds).toBe(4);
    expect(w2.efficiency).toBeGreaterThan(0.8);
    expect(w2.stability).toBe(1);
  });

  it('Pareto keeps rows nobody beats on edge, drawdown and trades together', () => {
    const res = optimize({
      trades: [
        ...Array.from({ length: 30 }, (_, i) => mk('a', 'X', i, 1, 1)),
        ...Array.from({ length: 30 }, (_, i) => mk('b', 'X', i, 1, i % 2 ? 1 : -1)),
        ...Array.from({ length: 60 }, (_, i) => mk('c', 'X', i, 1, i % 3 ? 0.5 : -1)),
      ],
      primaries: ['a', 'b', 'c'],
      secondaries: [],
      ...span,
      windowMs: H,
      topPrimaries: 0,
    });
    const front = pareto(res.rows.filter((r) => r.kind === 'all'));
    const k = (p: string) => candKey({ primary: p, secondaries: [], mode: 'portfolio', agree: 'all' });
    expect(front.has(k('a'))).toBe(true);
    expect(front.has(k('c'))).toBe(true); // most trades
    expect(front.has(k('b'))).toBe(false); // dominated by a
  });

  it('blend ranking follows the weights', () => {
    const trades = [...Array.from({ length: 20 }, (_, i) => mk('few', 'X', i, 1, i % 2 ? 2 : -0.5)), ...Array.from({ length: 120 }, (_, i) => mk('many', 'X', i, 1, i % 2 ? 1 : -0.6))];
    const res = optimize({ trades, primaries: ['few', 'many'], secondaries: [], ...span, windowMs: H, topPrimaries: 0 });
    expect(rankRows(res.rows, 'blend', 'all', 8, Infinity, { edge: 1, drawdown: 0, trades: 0, oos: 0 })[0].cand.primary).toBe('few');
    expect(rankRows(res.rows, 'blend', 'all', 8, Infinity, { edge: 0, drawdown: 0, trades: 1, oos: 0 })[0].cand.primary).toBe('many');
  });

  it('sensitivity re-runs the winner across windows; sessions and heatmap', () => {
    const trades: BtTrade[] = [];
    const signals: BtTrade[] = [];
    for (let i = 0; i < 60; i++) {
      trades.push(mk('p', 'X', i, 1, i % 2 ? 2 : -1));
      // A secondary signal 1 h after winners only (the next trade is 5 h away): ±1–2 h finds winners only, ±8 h losers too.
      if (i % 2) signals.push({ ...mk('s', 'X', i, 1, 0), tFill: T0 + i * 6 * H + H, tExit: T0 + i * 6 * H + H });
    }
    const inp = { trades, signals, primaries: ['p'], secondaries: ['s'], ...span, windowMs: 2 * H };
    const res = optimize(inp);
    const cand = res.cands.get(candKey({ primary: 'p', secondaries: ['s'], mode: 'filter', agree: 'all' }))!;
    const sens = sensitivity(inp, cand, [0.5, 1, 2, 8]);
    expect(sens.map((c) => c.stats.n).slice(0, 3)).toEqual([0, 30, 30]);
    expect(sens[2].stats.meanR).toBe(2);
    expect(sens[3].stats.n).toBeGreaterThan(30);
    expect(sens[3].stats.meanR).toBeLessThan(2);
    const se = sessions(res.series.get(cand.key)!);
    expect(se.sessions.reduce((a, b) => a + b.n, 0)).toBe(30);
    expect(se.hours.reduce((a, b) => a + b.n, 0)).toBe(30);
    const hm = heatmap(res.rows, 'expectancy', 8);
    expect(hm.primaries).toEqual(['p']);
    expect(hm.cell.get('p|s')).toBe(2);
    expect(hm.cell.get('p|')).toBeCloseTo(0.5);
  });

  it('portfolio picks low-correlated legs on different markets with risk shares summing to 1', () => {
    const r = rnd(9);
    const trades: BtTrade[] = [];
    for (let i = 0; i < 200; i++) for (const sym of ['A', 'B', 'C']) trades.push(mk(`s${sym}`, sym, i, 1, r() < 0.62 ? 1 : -1));
    const res = optimize({ trades, primaries: ['sA', 'sB', 'sC'], secondaries: [], ...span, windowMs: H, topPrimaries: 0 });
    const pf = portfolio(res, res.rows, { minTrades: 8 })!;
    expect(pf.legs.length).toBeGreaterThanOrEqual(2);
    expect(new Set(pf.legs.map((l) => l.scope)).size).toBe(pf.legs.length);
    expect(pf.legs.reduce((a, l) => a + l.riskShare, 0)).toBeCloseTo(1);
    for (let i = 0; i < pf.legs.length; i++) for (let j = 0; j < pf.legs.length; j++) if (i !== j) expect(Math.abs(pf.corr[i][j])).toBeLessThanOrEqual(0.5);
    expect(pf.dailyScore).toBeGreaterThan(pf.bestSingle);
  });

  it('optimizeAsync gives the same result and stops on abort', async () => {
    const trades = Array.from({ length: 50 }, (_, i) => mk('p', 'X', i, 1, i % 2 ? 1 : -0.5));
    const signals = Array.from({ length: 25 }, (_, i) => mk('s', 'X', i * 2 + 1, 1, 0));
    const inp = { trades, signals, primaries: ['p'], secondaries: ['s'], ...span, windowMs: H };
    const a = optimize(inp);
    const b = await optimizeAsync(inp, { sliceMs: 0 });
    expect(b.tested).toBe(a.tested);
    expect(b.rows.length).toBe(a.rows.length);
    const ac = new AbortController();
    ac.abort();
    await expect(optimizeAsync(inp, { signal: ac.signal })).rejects.toThrow('stopped');
  });
});
