import { describe, expect, it } from 'vitest';
import type { KumoRecord } from '../src/ai/kumo';
import { advise } from '../src/report/advice';
import { analystPrompt, kumoTag, mdLite, reportInsights } from '../src/report/ai';
import { BtTrade, kpis, monteCarlo, simulate, SimOpts } from '../src/report/metrics';

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
const rec = (over: Partial<KumoRecord>): KumoRecord => ({ id: 'x', symbol: 'BTC', kind: 'k', tfMs: H, at: T0, price: 100, dir: 'up', target: 110, invalidation: 95, horizonBars: 10, confidence: 0.6, model: 'm', ...over });
const tr = (i: number, r: number, dir: 1 | -1 = 1, symbol = 'A'): BtTrade => ({ symbol, venue: 'X', dir, entry: 100, sl: 99, r, how: r > 0 ? 'tp' : 'sl', tFill: T0 + i * H, tExit: T0 + (i + 1) * H, strategy: 's' });
const opts: SimOpts = { balance: 10_000, sizing: 'fixed', risk: 100, costPerTrade: 0, maxOpen: 0 };

describe('report AI helpers', () => {
  it('kumoTag: forecast before the entry and inside its horizon, same market', () => {
    const recs = [rec({})];
    expect(kumoTag({ symbol: 'btc', dir: 1, tFill: T0 + 2 * H }, recs)).toBe('agree');
    expect(kumoTag({ symbol: 'BTC', dir: -1, tFill: T0 + 2 * H }, recs)).toBe('disagree');
    expect(kumoTag({ symbol: 'BTC', dir: 1, tFill: T0 - H }, recs)).toBe('none'); // forecast came after the entry
    expect(kumoTag({ symbol: 'BTC', dir: 1, tFill: T0 + 11 * H }, recs)).toBe('none'); // past its horizon
    expect(kumoTag({ symbol: 'ETH', dir: 1, tFill: T0 + H }, recs)).toBe('none');
    expect(kumoTag({ symbol: 'BTC', dir: 1, tFill: T0 + H }, [...recs, rec({ at: T0 + H / 2, dir: 'range' })])).toBe('range'); // the latest wins
  });

  it('advisor: no live risk without an edge; a proven edge gets a size and sessions', () => {
    const losing = Array.from({ length: 30 }, (_, i) => tr(i * 2, i % 4 === 0 ? 1.5 : -1));
    const s1 = simulate(losing, opts, T0);
    const a1 = advise(s1.taken, opts, kpis(s1, T0, T0 + 30 * 24 * H));
    expect(a1.hasEdge).toBe(false);
    expect(a1.riskPct).toBe(0);
    expect(a1.steps[0]).toMatch(/Do not trade it live/);
    const winning = Array.from({ length: 120 }, (_, i) => tr(i * 3, i % 2 === 0 ? 2.5 : -1));
    const s2 = simulate(winning, opts, T0);
    const k2 = kpis(s2, T0, T0 + 30 * 24 * H);
    const a2 = advise(s2.taken, opts, k2);
    expect(a2.hasEdge).toBe(true);
    expect(a2.riskPct).toBeGreaterThan(0);
    expect(a2.riskPct).toBeLessThanOrEqual(Math.max(0.25, k2.kellyPct / 4) + 1e-9);
    expect(a2.sessions.map((x) => x.name)).toContain('London');
    expect(a2.ladder.length).toBeGreaterThan(5);
  });

  it('insights, prompt and markdown are built from the report only and escaped', () => {
    const ts = [...Array.from({ length: 12 }, (_, i) => tr(i * 2, 3, -1, `W${i % 3}`)), ...Array.from({ length: 12 }, (_, i) => tr(i * 2 + 1, -1, 1, `L${i % 6}`))];
    const s = simulate(ts, opts, T0);
    const k = kpis(s, T0, T0 + 10 * 24 * H);
    const ins = reportInsights(k, advise(s.taken, opts, k));
    expect(ins.some((x) => /Shorts carried the result/.test(x))).toBe(true);
    const p = analystPrompt({ label: 'L', period: [T0, T0 + 10 * 24 * H], account: { balance: 10_000, sizing: 'fixed', risk: 100, costPerTrade: 0, maxOpen: 0 }, filter: {}, k, mc: monteCarlo(s.taken.map((t) => t.rNet), opts, 50), strategyNames: { s: 'Strat' } });
    expect(p.system).toMatch(/ONLY the numbers/);
    const data = JSON.parse(p.user.slice(p.user.indexOf('{')));
    expect(data.kpis.trades).toBe(24);
    expect(data.by_strategy[0].k).toBe('Strat');
    expect(mdLite('## Verdict\n- **Edge**: yes <script>\n1. cut risk')).toBe('<h4>Verdict</h4><ul><li><b>Edge</b>: yes &#60;script&#62;</li></ul><ol><li>cut risk</li></ol>');
  });
});

describe('report: primary + secondary strategies', () => {
  const t = (strategy: string, h: number, dir: 1 | -1 = 1, symbol = 'A', r = 2, hold = 10): BtTrade => ({ symbol, venue: 'X', dir, entry: 100, sl: 99, r, how: 'tp', tFill: T0 + h * H, tExit: T0 + (h + hold) * H, strategy });
  // Primary p at 0 (A long), 20 (A long), 40 (B long); secondaries s1 / s2 shortly BEFORE them (a confirmation must be
  // known at the entry), and an opposite s1 at 25 while the second trade is open (the exit).
  const all = [t('p', 0), t('p', 20), t('p', 40, 1, 'B'), t('s1', -1), t('s2', -2), t('s1', 19), t('s2', 39, 1, 'B'), { ...t('s1', 25, -1), entry: 101.5 }];
  const rule = (mode: 'portfolio' | 'filter' | 'exit' | 'both', agree: 'all' | 'any' | 'two' = 'all') => ({ primary: 'p', secondaries: ['s1', 's2'], mode, agree, windowMs: 3 * H });

  it('entry confluence: all / any / at least two secondaries', async () => {
    const { combineTrades } = await import('../src/report/combine');
    expect(combineTrades(all, rule('filter', 'all')).map((x) => (x.tFill - T0) / H)).toEqual([0]);
    expect(combineTrades(all, rule('filter', 'any')).map((x) => (x.tFill - T0) / H)).toEqual([0, 20, 40]);
    expect(combineTrades(all, rule('filter', 'two')).map((x) => (x.tFill - T0) / H)).toEqual([0]);
    expect(combineTrades(all, rule('filter', 'any'))[0].strategy).toBe('combo');
    expect(combineTrades(all, rule('portfolio'))).toEqual([]);
  });

  it('exit logic: an opposite secondary entry closes the open primary trade at its price', async () => {
    const { combineTrades } = await import('../src/report/combine');
    const ex = combineTrades(all, rule('exit'));
    const second = ex.find((x) => x.tFill === T0 + 20 * H)!;
    expect(second.tExit).toBe(T0 + 25 * H);
    expect(second.r).toBeCloseTo(1.5, 10); // (101.5 − 100) / 1
    expect(second.how).toBe('exit · s1');
    expect(ex.find((x) => x.tFill === T0)!.r).toBe(2); // no opposite signal while open
    // Both: confluence first, then the exit rule.
    expect(combineTrades(all, rule('both', 'any')).find((x) => x.tFill === T0 + 20 * H)!.r).toBeCloseTo(1.5, 10);
  });
});

describe('report: Top-down MTF bias as a secondary', () => {
  it('confluence keeps trades with the bias; a flip against the trade exits at that bar close', async () => {
    const { combineTrades, stateAt } = await import('../src/report/combine');
    const bias = { t: [T0, T0 + 10 * H, T0 + 30 * H], d: [1, -1, 1], c: [100, 102.5, 99] };
    expect(stateAt(bias, T0 + 5 * H)).toBe(1);
    expect(stateAt(bias, T0 + 10 * H)).toBe(-1);
    expect(stateAt(bias, T0 - H)).toBe(0);
    const mk = (h: number, dir: 1 | -1): BtTrade => ({ symbol: 'A', venue: 'X', dir, entry: 100, sl: 99, r: 3, how: 'tp', tFill: T0 + h * H, tExit: T0 + (h + 20) * H, strategy: 'p' });
    const states = { mtf: { 'X|A': bias } };
    const rule = (mode: 'filter' | 'exit') => ({ primary: 'p', secondaries: ['mtf'], mode, agree: 'all' as const, windowMs: 0, states });
    // Long at 2h (bias up) kept, long at 12h (bias down) dropped, short at 12h kept.
    expect(combineTrades([mk(2, 1), mk(12, 1), mk(12, -1)], rule('filter')).map((t) => `${t.dir}@${(t.tFill - T0) / H}`)).toEqual(['1@2', '-1@12']);
    // Long from 2h: the bias flips down at 10h → exit at 102.5 = +2.5R.
    const ex = combineTrades([mk(2, 1)], rule('exit'))[0];
    expect(ex.tExit).toBe(T0 + 10 * H);
    expect(ex.r).toBeCloseTo(2.5, 10);
  });

  it('the bias only changes after a 4H candle has closed (no look-ahead)', async () => {
    const { topDownBias } = await import('../src/report/strategiesMore');
    const bars = Array.from({ length: 60 * 96 }, (_, i) => {
      const c = 100 + i * 0.01 + Math.sin(i / 40);
      return { t: T0 + i * 15 * 60_000, o: c - 0.05, h: c + 0.2, l: c - 0.2, c };
    });
    const s = topDownBias(bars, 15 * 60_000);
    expect(s.t.length).toBeGreaterThan(0);
    for (const t of s.t) expect((t - T0) % (4 * H)).toBe(0);
    expect(s.d.at(-1)).toBe(1); // a steady uptrend ends bullish
  });
});
