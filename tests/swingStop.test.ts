import { describe, expect, it } from 'vitest';
import { type Bar, slotOf } from '../src/indicators/barTools';
import { COIN_FLIP_DEFAULTS, coinFlipProblem, runCoinFlip } from '../src/indicators/coinFlip';
import { ALWAYS_LONG_DEFAULTS, EMA_SWING_DEFAULTS, runSwingStop, type SwingStopParams } from '../src/indicators/swingStop';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { loadTool, tradeOutText, tradeText } from '../src/ui/chartTool';
import { ALWAYS_LONG_GROUPS, ALWAYS_LONG_TAIL, ALWAYS_LONG_UI, COIN_FLIP_GROUPS, COIN_FLIP_TAIL, COIN_FLIP_UI, EMA_SWING_GROUPS, EMA_SWING_TAIL, EMA_SWING_UI } from '../src/ui/swingStopMount';

const M5 = 300_000, T0 = Date.UTC(2026, 5, 1);
const bar = (i: number, h: number, l: number, c: number): Bar => ({ t: T0 + i * M5, o: c, h, l, c, v: 1 });
function walk(n: number, seed = 7): Bar[] {
  let s = seed, c = 2000;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: n }, (_, i) => {
    const o = c;
    c = o + (rnd() - 0.5) * 4 + Math.sin(i / 60) * 1.5;
    return bar(i, Math.max(o, c) + rnd() * 1.5, Math.min(o, c) - rnd() * 1.5, c);
  });
}
/** The rules again, written the slow way from the script. */
function slowStop(b: Bar[], i: number, dir: 1 | -1): number {
  for (let k = i - 2; k >= 2; k--) {
    const v = (j: number) => (dir === 1 ? -b[j].l : b[j].h);
    if (v(k) > v(k + 1) && v(k) > v(k + 2) && v(k) >= v(k - 1) && v(k) >= v(k - 2)) {
      const level = dir === 1 ? b[k].l : b[k].h;
      return (b[i].c - level) * dir > 0 ? level : dir === 1 ? b[i].l : b[i].h;
    }
  }
  return dir === 1 ? b[i].l : b[i].h;
}
const cases: Array<[string, SwingStopParams]> = [['EMA Cross Swing', EMA_SWING_DEFAULTS], ['Always Long', ALWAYS_LONG_DEFAULTS]];

describe('swing stop strategies', () => {
  it('have the scripts\' defaults', () => {
    expect(EMA_SWING_DEFAULTS).toEqual({ fast: 20, slow: 50, left: 2, right: 2, rr: 2, timed: true, flat: '1600', perDay: 0 });
    expect(ALWAYS_LONG_DEFAULTS).toEqual({ left: 2, right: 2, rr: 2, perDay: 0 });
  });
  it.each(cases)('%s: stop at the latest confirmed swing or the bar itself, target 2 × risk, one trade at a time', (_n, p) => {
    const b = walk(4000), { trades } = runSwingStop(b, p, M5);
    expect(trades.length).toBeGreaterThan(20);
    for (const [k, t] of trades.entries()) {
      expect(t.entry).toBe(b[t.i].c);
      expect(t.stop).toBe(slowStop(b, t.i, t.dir));
      expect(t.target).toBeCloseTo(t.entry + 2 * (t.entry - t.stop), 9);
      if (k) expect(t.i).toBeGreaterThanOrEqual(trades[k - 1].exitI!);
    }
  });
  it.each(cases)('%s never repaints', (_n, p) => {
    const b = walk(3000), find = (n: number) => runSwingStop(b.slice(0, n), p, M5).trades.map((t) => [t.i, t.dir, t.stop, t.target]);
    const all = find(3000);
    for (const n of [900, 1777, 2501]) expect(find(n)).toEqual(all.filter((t) => t[0] < n));
  });
  it('EMA Cross Swing enters only on a cross, both ways', () => {
    const b = walk(4000), r = runSwingStop(b, EMA_SWING_DEFAULTS, M5);
    for (const t of r.trades) {
      expect((r.fast[t.i] - r.slow[t.i]) * t.dir).toBeGreaterThan(0);
      expect((r.fast[t.i - 1] - r.slow[t.i - 1]) * t.dir).toBeLessThanOrEqual(0);
      expect(t.i).toBeGreaterThanOrEqual(105);
    }
    expect(new Set(r.trades.map((t) => t.dir)).size).toBe(2);
  });
  it('EMA Cross Swing never holds past 16:00 New York; without the closing time it can', () => {
    const b = walk(4000), end = (i: number) => slotOf(b[i].t + M5, 960);
    const far = { ...EMA_SWING_DEFAULTS, rr: 50, left: 20, right: 20 };
    const timed = runSwingStop(b, far, M5).trades.filter((t) => t.timed);
    expect(timed.length).toBeGreaterThan(0);
    for (const t of timed) {
      expect(end(t.exitI!)).toBe(end(t.i) + 1);
      expect(end(t.exitI! - 1)).toBe(end(t.i));
    }
    expect(runSwingStop(b, { ...far, timed: false }, M5).trades.some((t) => t.timed)).toBe(false);
  });
  it('Always Long buys again on the bar that closes a trade, unless it closes on its low', () => {
    const b = walk(2000), { trades } = runSwingStop(b, ALWAYS_LONG_DEFAULTS, M5);
    expect(trades[0].i).toBe(50);
    for (let k = 1; k < trades.length; k++) expect(trades[k].i).toBe(trades[k - 1].exitI);
    const flat = Array.from({ length: 60 }, (_, i) => bar(i, 100, 100, 100));
    expect(runSwingStop(flat, ALWAYS_LONG_DEFAULTS, M5).trades).toEqual([]);
  });
  it('the daily limit counts trades per session from 18:00 New York', () => {
    const { trades } = runSwingStop(walk(2000), { ...ALWAYS_LONG_DEFAULTS, perDay: 1 }, M5);
    const days = trades.map((t) => Math.floor((T0 + t.i * M5 + 2 * 3_600_000) / 86_400_000));
    expect(trades.length).toBeGreaterThan(3);
    expect(new Set(days).size).toBe(days.length);
  });
  it('settings and alerts', () => {
    const keys = (g: ReadonlyArray<readonly [string, ReadonlyArray<{ k: unknown }>]>) => g.flatMap((x) => x[1].map((f) => String(f.k))).sort();
    const own = (o: object) => Object.keys(o).filter((k) => k !== 'enabled').sort();
    expect(keys(EMA_SWING_GROUPS)).toEqual(own(EMA_SWING_UI));
    expect(keys(ALWAYS_LONG_GROUPS)).toEqual(own(ALWAYS_LONG_UI));
    expect(keys(COIN_FLIP_GROUPS)).toEqual(own(COIN_FLIP_UI));
    expect(loadTool(JSON.stringify(EMA_SWING_UI), EMA_SWING_UI, EMA_SWING_GROUPS)).toEqual(EMA_SWING_UI);
    for (const [name, tail] of [['EMA Cross Swing', EMA_SWING_TAIL], ['Always Long', ALWAYS_LONG_TAIL], ['Coin Flip', COIN_FLIP_TAIL]]) {
      const text = tradeText(name, { dir: 1, entry: 2000, stop: 1990, target: 2020 }, 'NQ', (v) => v.toFixed(2), tail);
      expect(strategyOfText(text)).toBe(name);
      expect(planFromText(text)).toMatchObject({ entry: 2000, stop: 1990, target: 2020 });
      const out = tradeOutText(name, { i: 1, dir: 1, entry: 1, stop: 0, target: 3, exitI: 2, win: true, r: 2 }, 'NQ', '3');
      expect(strategyOfText(out)).toBe(name);
    }
  });
});

describe('Coin Flip', () => {
  const day = (i: number) => Math.floor((T0 + i * M5 + 2 * 3_600_000) / 86_400_000);
  it('side from the 2-bar stochastic, long on the first bar of a session, 1 % stop and target, always in a trade', () => {
    expect(COIN_FLIP_DEFAULTS).toEqual({ sl: 1, tp: 1, len: 2, smooth: 1 });
    // Small enough that trades last a while, with a move of about 1 % now and then.
    const b = walk(4000).map((x) => ({ ...x, o: x.o - 1700, h: x.h - 1700, l: x.l - 1700, c: x.c - 1700 }));
    const { trades } = runCoinFlip(b, { ...COIN_FLIP_DEFAULTS });
    expect(trades.length).toBeGreaterThan(20);
    expect(new Set(trades.map((t) => t.dir)).size).toBe(2);
    for (const [n, t] of trades.entries()) {
      const hi = Math.max(b[t.i].h, b[t.i - 1].h), lo = Math.min(b[t.i].l, b[t.i - 1].l);
      const first = day(t.i) !== day(t.i - 1);
      expect(t.dir).toBe(first || (b[t.i].c - lo) / (hi - lo) >= 0.5 ? 1 : -1);
      expect(t.stop).toBeCloseTo(t.entry * (1 - t.dir / 100), 9);
      expect(t.target).toBeCloseTo(t.entry * (1 + t.dir / 100), 9);
      if (n) expect(t.i).toBeGreaterThanOrEqual(trades[n - 1].exitI!);
    }
    for (const n of [900, 2222]) expect(runCoinFlip(b.slice(0, n), COIN_FLIP_DEFAULTS).trades.map((t) => t.i)).toEqual(trades.filter((t) => t.i < n).map((t) => t.i));
  });
  it('the first bar of a session is long even at its low', () => {
    // 18:00 New York on the first day is bar 264; before it the stop is too small for the ATR.
    const b = Array.from({ length: 300 }, (_, i) => bar(i, i < 264 ? 110 : 100.2, i < 264 ? 90 : 99.8, i < 264 ? 100 : 99.8));
    const r = runCoinFlip(b, { ...COIN_FLIP_DEFAULTS, sl: 4.8, tp: 4.8 });
    expect(r.k[264]).toBeLessThan(50);
    expect(r.trades[0]).toMatchObject({ i: 264, dir: 1 });
  });
  it('no trades with a target below the stop, a stop under a quarter of the ATR, or without movement', () => {
    expect(coinFlipProblem({ ...COIN_FLIP_DEFAULTS, tp: 0.5 })).toMatch(/at least as large/);
    expect(runCoinFlip(walk(500), { ...COIN_FLIP_DEFAULTS, tp: 0.5 }).trades).toEqual([]);
    expect(runCoinFlip(walk(500), { ...COIN_FLIP_DEFAULTS, sl: 0.01, tp: 0.01 }).trades).toEqual([]);
    expect(runCoinFlip(Array.from({ length: 80 }, (_, i) => bar(i, 100, 100, 100)), COIN_FLIP_DEFAULTS).trades).toEqual([]);
  });
});
