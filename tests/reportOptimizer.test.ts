import { describe, expect, it } from 'vitest';
import type { BtTrade } from '../src/report/metrics';
import { optimize, rankRows, statsOf } from '../src/report/optimizer';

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
