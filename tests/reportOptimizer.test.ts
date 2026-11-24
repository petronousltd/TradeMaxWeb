import { describe, expect, it } from 'vitest';
import type { BtTrade } from '../src/report/metrics';
import { apMethodLab, AP_METHODS, apPoolSteps, apSimulate, autoPilot, autoPilotPicks, AP_RULES, candKey, compareApRules, heatmap, normInv, optimize, optimizeAsync, overfit, pareto, portfolio, rankRows, sensitivity, sessions, statsOf, walkForward } from '../src/report/optimizer';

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
      // A secondary signal 1 h BEFORE winners only (confirmations must be known at the entry): a 1–2 h window finds
      // winners only; 8 h also reaches back to the previous winner's signal 7 h before each loser.
      if (i % 2) signals.push({ ...mk('s', 'X', i, 1, 0), tFill: T0 + i * 6 * H - H, tExit: T0 + i * 6 * H - H });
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

describe('Optimizer at scale (95 markets, 100k+ secondary signals)', () => {
  it('finishes without exceeding the engine argument limit', async () => {
    const T0 = Date.UTC(2026, 9, 24);
    const STEP = 15 * 60_000;
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const trades: BtTrade[] = [];
    const signals: BtTrade[] = [];
    const prims = Array.from({ length: 20 }, (_, i) => `p${i}`);
    for (let m = 0; m < 95; m++) {
      const symbol = `M${m}`;
      for (const p of prims)
        for (let k = 0; k < 12; k++) {
          const i = Math.floor(rnd() * 2800);
          trades.push({ symbol, venue: 'Deriv', strategy: p, dir: rnd() < 0.5 ? 1 : -1, entry: 100, sl: 99, r: rnd() < 0.45 ? 2 : -1, how: 'tp', tFill: T0 + i * STEP, tExit: T0 + (i + 6) * STEP });
        }
      // Key-Levels-like secondary: ~1,200 signals per market → 114k in all.
      for (let k = 0; k < 1200; k++) {
        const i = Math.floor(rnd() * 2880);
        signals.push({ symbol, venue: 'Deriv', strategy: 'key-levels', dir: rnd() < 0.5 ? 1 : -1, entry: 100, sl: 99, r: 0, how: 'signal', tFill: T0 + i * STEP, tExit: T0 + i * STEP });
      }
    }
    trades.sort((a, b) => a.tFill - b.tFill);
    signals.sort((a, b) => a.tFill - b.tFill);
    const t0 = performance.now();
    const res = await optimizeAsync({ trades, signals, primaries: prims, secondaries: [...prims, 'key-levels'], from: T0, to: T0 + 30 * 86_400_000, windowMs: 4 * 3_600_000, minTrades: 8 });
    const ms = performance.now() - t0;
    expect(res).toBeTruthy();
    expect(ms).toBeLessThan(120_000);
  }, 180_000);
});

describe('Auto-pilot: re-optimise every 24 h, trade the low-drawdown pick with the highest net R', () => {
  const D = 24 * H;
  // Six strategies, 4 trades a day for 20 days (one market). Per-day R patterns:
  //   big:   +3, −1, −1, +3  (net +4, deep swings)      mid: +2, −1, +1, 0  (net +2)
  //   steady:+1, +1, −0.5, +0.5 (net +2, tiny DD)      calm: +0.5 ×4 (net +2, no DD)
  //   flat:  +0.2, −0.2 …  (net 0)                       lose: −1 ×4
  const pat: Record<string, number[]> = { big: [3, -1, -1, 3], mid: [2, -1, 1, 0], steady: [1, 1, -0.5, 0.5], calm: [0.4, 0.4, 0.4, 0.4], flat: [0.2, -0.2, 0.2, -0.2], lose: [-1, -1, -1, -1] };
  const trades: BtTrade[] = [];
  for (const [s, rs] of Object.entries(pat))
    for (let d = 0; d < 20; d++)
      rs.forEach((r, k) => trades.push({ ...mk(s, 'X', 0, 1, r), tFill: T0 + d * D + k * 5 * H + H, tExit: T0 + d * D + k * 5 * H + 2 * H }));
  const inp = { trades, primaries: Object.keys(pat), secondaries: [], from: T0, to: T0 + 20 * D, windowMs: 4 * H };

  it('keeps the low-drawdown third of the profitable ones and picks the highest net R among them', () => {
    const ap = autoPilot(inp, { lookbackDays: 5, testDays: 10, minTrades: 6 });
    expect(ap.days).toHaveLength(10);
    // Profitable: big, mid, steady, calm (4) → low-DD third = 2 (calm DD 0, steady DD 0.5) → highest net: steady (+2/day vs +1.6).
    for (const d of ap.days) expect(d.cand?.primary).toBe('steady');
    expect(ap.days[0].eligible).toBe(4);
    expect(ap.trades).toHaveLength(40);
    expect(ap.trades.every((t) => t.strategy === 'steady')).toBe(true);
    // Each day trades only its own entries.
    for (const d of ap.days) for (const t of d.trades) expect(t.tFill >= d.day && t.tFill < d.day + D).toBe(true);
  });

  it('a pick never depends on the day it trades or later', () => {
    const base = autoPilot(inp, { lookbackDays: 5, testDays: 10, minTrades: 6 });
    // Make 'big' wonderful from day 15 on: picks for days before 15 must not change.
    const changed = trades.map((t) => (t.strategy === 'big' && t.tFill >= T0 + 15 * D ? { ...t, r: 50 } : t));
    const ap2 = autoPilot({ ...inp, trades: changed }, { lookbackDays: 5, testDays: 10, minTrades: 6, ddShare: 1 });
    const ap1 = autoPilot(inp, { lookbackDays: 5, testDays: 10, minTrades: 6, ddShare: 1 });
    for (let i = 0; i < ap1.days.length; i++) if (ap1.days[i].day <= T0 + 15 * D) expect(ap2.days[i].cand?.key).toBe(ap1.days[i].cand?.key);
    expect(base.days.length).toBe(10);
  });
});

describe('Auto-pilot rule options and the honest rule finder', () => {
  const D = 24 * H;
  // Two strategies that swap leadership every 4 days, plus a steady one.
  const trades: BtTrade[] = [];
  for (let d = 0; d < 60; d++)
    for (let k = 0; k < 4; k++) {
      const phase = Math.floor(d / 4) % 2;
      const at = T0 + d * D + k * 5 * H + H;
      trades.push({ ...mk('a', 'X', 0, 1, phase ? 1.5 : -0.5), tFill: at, tExit: at + H });
      trades.push({ ...mk('b', 'X', 0, 1, phase ? -0.5 : 1.5), tFill: at + 1, tExit: at + H });
      trades.push({ ...mk('c', 'X', 0, 1, k % 2 ? 0.6 : -0.2), tFill: at + 2, tExit: at + H });
    }
  const inp = { trades, primaries: ['a', 'b', 'c'], secondaries: [], from: T0, to: T0 + 60 * D, windowMs: H };
  const build = () => {
    const g = apPoolSteps(inp);
    for (;;) {
      const x = g.next();
      if (x.done) return x.value;
    }
  };

  it('stickiness keeps yesterday’s pick when it is close to the best; minNetR stays flat on weak days', () => {
    const pool = build();
    const loose = apSimulate(pool, { lookbackDays: 7, testDays: 30, minTrades: 6, ddShare: 1 });
    const sticky = apSimulate(pool, { lookbackDays: 7, testDays: 30, minTrades: 6, ddShare: 1, stick: 0.9 });
    const switches = (x: typeof loose) => x.days.filter((d, i) => i && d.cand?.key !== x.days[i - 1].cand?.key).length;
    expect(switches(sticky)).toBeLessThan(switches(loose));
    expect(sticky.days.some((d) => d.kept)).toBe(true);
    const picky = apSimulate(pool, { lookbackDays: 7, testDays: 30, minTrades: 6, ddShare: 1, minNetR: 1e6 });
    expect(picky.trades).toHaveLength(0);
    expect(picky.days.every((d) => !d.cand)).toBe(true);
  });

  it('chooses the rule on the tune window only and reports the unseen check window', () => {
    const pool = build();
    const cmp = compareApRules(pool, { lookbackDays: 7, minTrades: 6 }, 20);
    expect(cmp.rows).toHaveLength(AP_RULES.length);
    expect(cmp.chosen.tune.sumR).toBe(Math.max(...cmp.rows.map((r) => r.tune.sumR)));
    expect(cmp.checkFrom - cmp.tuneFrom).toBe(20 * D);
    // The check result is whatever the chosen rule earns later — not the best check result of all rules.
    for (const r of cmp.rows) expect(Number.isFinite(r.check.sumR)).toBe(true);
    expect(cmp.baseline.label).toMatch(/today/);
  });
});

describe('Auto-pilot re-pick interval', () => {
  it('monthly re-pick holds one pick for 30 days, chosen on the 30 days before', () => {
    const D = 24 * H;
    const trades: BtTrade[] = [];
    // 'early' wins in days 0–29 and loses after; 'late' the opposite.
    for (let d = 0; d < 90; d++)
      for (let k = 0; k < 3; k++) {
        const at = T0 + d * D + k * 6 * H + H;
        trades.push({ ...mk('early', 'X', 0, 1, d < 30 ? 1 : -1), tFill: at, tExit: at + H });
        trades.push({ ...mk('late', 'X', 0, 1, d < 30 ? -1 : 1), tFill: at + 1, tExit: at + H });
      }
    const ap = autoPilot({ trades, primaries: ['early', 'late'], secondaries: [], from: T0, to: T0 + 90 * D, windowMs: H }, { lookbackDays: 30, testDays: 60, minTrades: 6, ddShare: 1, holdDays: 30 });
    expect(ap.days).toHaveLength(60);
    // Day 30: chosen on days 0–29 → 'early' (then it loses all month: the honest cost of a monthly pick).
    expect(new Set(ap.days.slice(0, 30).map((d) => d.cand?.primary))).toEqual(new Set(['early']));
    // Day 60: chosen on days 30–59 → 'late'.
    expect(new Set(ap.days.slice(30).map((d) => d.cand?.primary))).toEqual(new Set(['late']));
    expect(ap.days.filter((d) => !d.kept).length).toBe(2);
  });
});

describe('Pick methods and the method lab', () => {
  const D = 24 * H;
  const build = (trades: BtTrade[], prims: string[], days: number) => {
    const g = apPoolSteps({ trades, primaries: prims, secondaries: [], from: T0, to: T0 + days * D, windowMs: H });
    for (;;) {
      const x = g.next();
      if (x.done) return x.value;
    }
  };
  const at = (d: number, k: number) => T0 + d * D + k * 3 * H + H;

  it('shrunk (LCB) prefers the same net over many trades to a lucky few; the edge gate stays flat on noise', () => {
    const trades: BtTrade[] = [];
    // 'few': 3 trades a day of +1, −1, +3 (net +3/day, wild); 'many': 6 a day of +0.5 (net +3/day, steady).
    for (let d = 0; d < 20; d++) {
      [1, -1, 3].forEach((r, k) => trades.push({ ...mk('few', 'X', 0, 1, r), tFill: at(d, k), tExit: at(d, k) + 1 }));
      for (let k = 0; k < 6; k++) trades.push({ ...mk('many', 'X', 0, 1, 0.5), tFill: at(d, k) + 2, tExit: at(d, k) + 3 });
    }
    const pool = build(trades, ['few', 'many'], 20);
    expect(autoPilotPicks(pool, T0 + 10 * D, { lookbackDays: 7, minTrades: 6, ddShare: 1, rank: 'lcb' })[0].cand?.primary).toBe('many');
    // Pure noise: ±1 alternating → net ≈ 0, LCB < 0 → the gate keeps it flat.
    const noise: BtTrade[] = [];
    for (let d = 0; d < 20; d++) for (let k = 0; k < 6; k++) noise.push({ ...mk('coin', 'X', 0, 1, (d + k) % 2 ? 1.05 : -1), tFill: at(d, k), tExit: at(d, k) + 1 });
    const np = build(noise, ['coin'], 20);
    expect(autoPilotPicks(np, T0 + 10 * D, { lookbackDays: 7, minTrades: 6, ddShare: 1, rank: 'lcb', edgeGate: true })[0].cand).toBeUndefined();
  });

  it('top-K trades several picks with the risk split between them', () => {
    const trades: BtTrade[] = [];
    for (let d = 0; d < 20; d++) for (const s of ['a', 'b', 'c']) for (let k = 0; k < 3; k++) trades.push({ ...mk(s, 'X', 0, 1, 1), tFill: at(d, k) + s.charCodeAt(0), tExit: at(d, k) + 200 });
    const ap = apSimulate(build(trades, ['a', 'b', 'c'], 20), { lookbackDays: 7, testDays: 5, minTrades: 6, ddShare: 1, topK: 3 });
    expect(ap.days[0].also).toHaveLength(2);
    expect(ap.trades.every((t) => Math.abs(t.r - 1 / 3) < 1e-12)).toBe(true);
  });

  it('the lab scores every method in blocks; the meta choice only uses earlier blocks', () => {
    const trades: BtTrade[] = [];
    for (let d = 0; d < 100; d++) for (let k = 0; k < 6; k++) trades.push({ ...mk('s', 'X', 0, 1, (d * 7 + k * 3) % 5 === 0 ? 2 : -0.4), tFill: at(d, k), tExit: at(d, k) + 1 });
    const lab = apMethodLab(build(trades, ['s'], 100), { lookbackDays: 10, minTrades: 6 }, AP_METHODS, 30);
    expect(lab.rows).toHaveLength(AP_METHODS.length);
    expect(lab.blockStarts).toHaveLength(3);
    const never = lab.rows.find((r) => /Never/.test(r.label))!;
    expect(never.sumR).toBe(0);
    expect(never.n).toBe(0);
    expect(lab.meta.blocks).toHaveLength(2);
    // Meta for block 1 = the method with the best block 0.
    const best0 = lab.rows.reduce((b, r) => (r.blocks[0] > b.blocks[0] ? r : b));
    expect(lab.meta.picks[0]).toBe(best0.label);
    expect(lab.meta.blocks[0]).toBe(best0.blocks[1]);
  });
});
