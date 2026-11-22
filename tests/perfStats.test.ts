import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fmtPF, fmtR, perfStats } from '../src/indicators/perfStats';
import { _resetPerfPanelForTests, perfPanelPref, perfRows, registerPerfPanel, setPerfPanelPref } from '../src/ui/perfPanel';

describe('perfStats', () => {
  it('is all zeros with no trades', () => {
    const s = perfStats([]);
    expect(s).toMatchObject({ trades: 0, wins: 0, losses: 0, winRate: 0, hasR: false, totalR: 0, avgR: 0, profitFactor: 0, maxDrawdownR: 0, streak: 0 });
  });

  it('computes win rate, R, profit factor, drawdown and streaks', () => {
    // +2, −1, −1, +3, −1, +0.5  → cum 2, 1, 0, 3, 2, 2.5 · peak-to-trough 2 → 0 = 2R
    const s = perfStats([
      { dir: 1, r: 2 },
      { dir: -1, r: -1 },
      { dir: 1, r: -1 },
      { dir: -1, r: 3 },
      { dir: 1, r: -1 },
      { dir: 1, r: 0.5 },
    ]);
    expect(s.trades).toBe(6);
    expect(s.wins).toBe(3);
    expect(s.losses).toBe(3);
    expect(s.winRate).toBe(50);
    expect(s.hasR).toBe(true);
    expect(s.totalR).toBeCloseTo(2.5);
    expect(s.avgR).toBeCloseTo(2.5 / 6);
    expect(s.avgWinR).toBeCloseTo(5.5 / 3);
    expect(s.avgLossR).toBeCloseTo(-1);
    expect(s.profitFactor).toBeCloseTo(5.5 / 3);
    expect(s.maxDrawdownR).toBeCloseTo(2);
    expect(s.maxWinStreak).toBe(1);
    expect(s.maxLossStreak).toBe(2);
    expect(s.streak).toBe(1);
    expect(s.long).toEqual({ trades: 4, wins: 2, winRate: 50 });
    expect(s.short).toEqual({ trades: 2, wins: 1, winRate: 50 });
  });

  it("uses the indicator's verdict over the sign of R, and counts verdict-only trades without R", () => {
    const s = perfStats([
      { dir: 1, r: 0.4, win: false }, // closed short of the target: a loss for the indicator, still +0.4R
      { dir: 1, win: true },
      { dir: -1, win: true },
    ]);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(1);
    expect(s.winRate).toBeCloseTo(66.667, 2);
    expect(s.totalR).toBeCloseTo(0.4);
    expect(s.avgR).toBeCloseTo(0.4); // only trades with an R
    expect(s.streak).toBe(2);
  });

  it('treats r = 0 / missing R without a verdict as break-even (no streak change)', () => {
    const s = perfStats([{ dir: 1, r: -1 }, { dir: 1, r: 0 }, { dir: 1 }, { dir: -1, r: -1 }]);
    expect(s.breakeven).toBe(2);
    expect(s.losses).toBe(2);
    expect(s.maxLossStreak).toBe(2);
    expect(s.profitFactor).toBe(0);
  });

  it('reports an infinite profit factor with wins and no losses, and a growing win streak', () => {
    const s = perfStats([{ dir: 1, r: 1 }, { dir: 1, r: 2 }, { dir: -1, r: 1.5 }]);
    expect(s.profitFactor).toBe(Infinity);
    expect(s.maxDrawdownR).toBe(0);
    expect(s.maxWinStreak).toBe(3);
    expect(fmtPF(s.profitFactor)).toBe('∞');
  });

  it('formats R and profit factor', () => {
    expect(fmtR(1.234)).toBe('+1.23R');
    expect(fmtR(-0.5)).toBe('−0.50R');
    expect(fmtR(Number.NaN)).toBe('+0.00R');
    expect(fmtPF(1.857)).toBe('1.86');
    expect(fmtPF(0)).toBe('–');
  });

  it('panel rows hide the R figures when the indicator has no R', () => {
    const noR = perfRows(perfStats([{ dir: 1, win: true }, { dir: -1, win: false }])).map((r) => r[0]);
    expect(noR).toContain('WIN RATE');
    expect(noR).not.toContain('NET R');
    const withR = perfRows(perfStats([{ dir: 1, r: 1 }])).map((r) => r[0]);
    expect(withR).toEqual(expect.arrayContaining(['NET R', 'PROFIT FACTOR', 'MAX DRAWDOWN']));
  });
});

describe('performance panel preferences (hide / show, remembered per indicator)', () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    _resetPerfPanelForTests();
  });
  afterEach(() => {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  it('defaults to shown, in the registered corner', () => {
    registerPerfPanel('a', { label: 'A', defPos: 'Top Left', redraw: () => {} });
    expect(perfPanelPref('a')).toEqual({ show: true, collapsed: false, pos: 'Top Left', size: 'Normal' });
    expect(perfPanelPref('unknown').pos).toBe('Bottom Right');
  });

  it('hides one indicator only, persists it and redraws', () => {
    let redraws = 0;
    registerPerfPanel('a', { label: 'A', redraw: () => redraws++ });
    registerPerfPanel('b', { label: 'B', redraw: () => {} });
    setPerfPanelPref('a', { show: false });
    expect(redraws).toBe(1);
    expect(perfPanelPref('a').show).toBe(false);
    expect(perfPanelPref('b').show).toBe(true);
    // A fresh load (app restart) reads it back.
    _resetPerfPanelForTests();
    expect(perfPanelPref('a').show).toBe(false);
    expect(JSON.parse(store.get('trademax.perfPanel.v1')!).a.show).toBe(false);
    setPerfPanelPref('a', { show: true, pos: 'Bottom Left' });
    expect(perfPanelPref('a')).toMatchObject({ show: true, pos: 'Bottom Left' });
  });

  it('ignores a corrupt store and bad values', () => {
    store.set('trademax.perfPanel.v1', '{not json');
    expect(perfPanelPref('a').show).toBe(true);
    _resetPerfPanelForTests();
    store.set('trademax.perfPanel.v1', JSON.stringify({ a: { pos: 'Nowhere', size: 'Huge' } }));
    expect(perfPanelPref('a')).toMatchObject({ pos: 'Bottom Right', size: 'Normal' });
  });
});
