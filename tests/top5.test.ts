import { describe, expect, it } from 'vitest';
import { flipReportTrades } from '../src/report/flipDir';
import type { BtTrade } from '../src/report/metrics';
import { type Cell, chanceAmong, chanceOf, partStat, rankTop5 } from '../src/report/top5';
import { flatOpts } from '../src/ui/top5View';

const H = 3_600_000;
/** n trades an hour apart over 1000 hours: `r(i)` each. */
const cell = (tool: string, symbol: string, r: (i: number) => number, n = 100, shift = 0): Cell => ({
  tool, kind: 'okx', venue: 'OKX', symbol, tf: H / 4,
  trades: Array.from({ length: n }, (_, i) => ({ tFill: Math.floor((i * 1000) / n) * H + shift, tExit: Math.floor((i * 1000) / n) * H + shift + H, dir: 1 as const, r: r(i) })),
});
const wave = (win: number) => (i: number) => (i % 10 < win ? 1 : -1);

describe('Top 5 tools and assets', () => {
  it('adds a part up: net, average, win rate, drop', () => {
    const s = partStat([1, -1, -1, 2].map((r, i) => ({ tFill: i, tExit: i + 1, dir: 1, r })));
    expect([s.n, s.net, s.avg, s.win, s.dd]).toEqual([4, 1, 0.25, 50, 2]);
    expect(partStat([]).t).toBe(0);
  });

  it('knows the chance of a t-value, and of the best of many tries', () => {
    expect(chanceOf(0, 50)).toBeCloseTo(0.5, 2);
    expect(chanceOf(2, 31)).toBeGreaterThan(0.02);
    expect(chanceOf(2, 31)).toBeLessThan(0.035);
    expect(chanceOf(-2, 31)).toBeGreaterThan(0.96);
    expect(chanceAmong(0.01, 1)).toBeCloseTo(0.01, 6);
    expect(chanceAmong(0.01, 100)).toBeCloseTo(0.634, 3);
  });

  it('keeps each tool once with its best market, best first, and never picks a yardstick or a loser', () => {
    const r = rankTop5(
      [cell('a', 'BTC', wave(6)), cell('a', 'ETH', wave(8), 100, 20 * H), cell('b', 'BTC', wave(7), 100, 5 * H), cell('coin-flip', 'BTC', wave(9)), cell('c', 'BTC', wave(4)), cell('few', 'BTC', () => 1, 12)],
      0,
      1000 * H,
    );
    expect(r.top.map((p) => [p.tool, p.symbol])).toEqual([['a', 'ETH'], ['b', 'BTC']]);
    expect(r.tools.map((p) => p.tool)).toEqual(['coin-flip', 'a', 'b', 'c']);
    expect([r.pairs, r.ranked]).toEqual([6, 5]);
  });

  it('picks on the first part only, and says when the last part lost', () => {
    const r = rankTop5([cell('fades', 'BTC', (i) => (i < 70 ? wave(8)(i) : -1)), cell('late', 'ETH', (i) => (i < 70 ? wave(5)(i) - 0.01 : 3))], 0, 1000 * H);
    expect(r.top.map((p) => p.tool)).toEqual(['fades']);
    expect(r.top[0].verdict).toBe('failed');
    const steady = rankTop5([cell('steady', 'BTC', wave(9), 200)], 0, 1000 * H).top[0];
    expect(steady.verdict).toBe('held');
    expect(steady.luck).toBeLessThan(0.01);
    expect(rankTop5([cell('x', 'BTC', wave(8), 30)], 0, 1000 * H).top[0].verdict).toBe('few');
  });

  it('counts a trade open over the split in neither part', () => {
    const c = cell('a', 'BTC', wave(8), 40);
    const one = { tFill: 699 * H, tExit: 800 * H, dir: 1 as const, r: 500 };
    const p = rankTop5([{ ...c, trades: [...c.trades, one] }], 0, 1000 * H).top[0];
    expect(p.pick.n + p.check.n).toBe(40);
  });

  it('leaves out a tool that takes the same trades as a better one', () => {
    const r = rankTop5([cell('a', 'BTC', wave(8)), cell('copy', 'BTC', (i) => wave(8)(i) - 0.05, 100, 60_000), cell('b', 'ETH', wave(7))], 0, 1000 * H);
    expect(r.top.map((p) => p.tool)).toEqual(['a', 'b']);
    expect(r.twins).toEqual([{ tool: 'copy', of: 'a' }]);
  });

  it('weighs every trade the same, whatever the sizing', () => {
    const o = { balance: 10_000, sizing: 'percent' as const, risk: 2, costPerTrade: 5, maxOpen: 1 };
    expect(flatOpts(o)).toMatchObject({ sizing: 'fixed', risk: 200, maxOpen: 0, costPerTrade: 5 });
    expect(flatOpts({ ...o, sizing: 'margin' })).toMatchObject({ sizing: 'notional', risk: 200 });
  });
});

it('Direction turns a trade without a stop into its exact other side', () => {
  const t: BtTrade = { symbol: 'X', venue: 'V', dir: 1, entry: 100, sl: 98, r: 3, how: 'next session', tFill: 0, tExit: 2 * H, noStop: true };
  const bars = [0, 1, 2].map((i) => ({ t: i * H, o: 100, h: 110, l: 99, c: 106 }));
  for (const d of ['opposite', 'mirror'] as const) expect(flipReportTrades([t], bars, d)).toMatchObject([{ dir: -1, entry: 100, sl: 102, r: -3, tExit: 2 * H }]);
});
