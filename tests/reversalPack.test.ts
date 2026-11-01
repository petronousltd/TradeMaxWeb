import { describe, expect, it } from 'vitest';
import { closureGaps, REVERSAL_CONFIRM, reversalConfirm } from '../src/indicators/reversalPack';
import { INDICATOR_MAP } from '../src/indicators/library';

function walk(n: number, seed = 7, step = 300_000) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const d = { time: [] as number[], open: [] as number[], high: [] as number[], low: [] as number[], close: [] as number[], volume: [] as number[], delta: [] as number[] };
  let p = 1000;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o + (rnd() - 0.5) * 3 + Math.sin(i / 30) * 3; // strong swings → trends, tops and bottoms
    d.time.push(i * step); d.open.push(o); d.close.push(c);
    d.high.push(Math.max(o, c) + rnd() * 2); d.low.push(Math.min(o, c) - rnd() * 2);
    d.volume.push(1); d.delta.push(0);
    p = c;
  }
  return d;
}
const cut = (d: ReturnType<typeof walk>, k: number) => Object.fromEntries(Object.entries(d).map(([key, v]) => [key, v.slice(0, k)])) as ReturnType<typeof walk>;
const f = (a: number[]) => a.map((x) => (Number.isNaN(x) ? 'na' : +x.toFixed(8)));

describe('Reversal Confirm (gap + retest)', () => {
  it('is registered as an overlay and finds both buy and sell reversals', () => {
    expect(INDICATOR_MAP.get('reversal_confirm')).toBe(REVERSAL_CONFIRM);
    const o = reversalConfirm(walk(3000));
    expect(o.signal.filter((s) => s > 0).length).toBeGreaterThan(0);
    expect(o.signal.filter((s) => s < 0).length).toBeGreaterThan(0);
    // A SELL dot sits on the candle high, a BUY dot on the low; each comes with a stop on the right side.
    const d = walk(3000);
    const r = reversalConfirm(d);
    for (let i = 0; i < d.close.length - 1; i++) {
      if (r.signal[i] < 0) {
        expect(r.sell[i]).toBe(d.high[i]);
        if (Number.isFinite(r.stop[i + 1])) expect(r.stop[i + 1]).toBeGreaterThan(r.target[i + 1]);
      }
      if (r.signal[i] > 0) {
        expect(r.buy[i]).toBe(d.low[i]);
        if (Number.isFinite(r.stop[i + 1])) expect(r.stop[i + 1]).toBeLessThan(r.target[i + 1]);
      }
    }
  });

  it('never looks ahead: values up to a cut are identical with or without later candles', () => {
    const d = walk(2400, 3);
    const full = reversalConfirm(d);
    const part = reversalConfirm(cut(d, 1700));
    for (const k of ['sell', 'buy', 'stop', 'target', 'gapLevel', 'watch', 'watchDir', 'signal']) expect(f(full[k].slice(0, 1700)), k).toEqual(f(part[k]));
  });

  it('copied session-gap logic: a market closure that reopens away from the close is drawn until filled', () => {
    const d = walk(300, 5);
    // Close the market for 2 days after candle 200 and reopen 30 points higher.
    for (let i = 201; i < d.time.length; i++) {
      d.time[i] += 2 * 86_400_000;
      d.open[i] += 30; d.high[i] += 30; d.low[i] += 30; d.close[i] += 30;
    }
    const A = new Array(300).fill(2);
    const g = closureGaps(d, A, 0.25);
    expect(g.level[201]).toBe(d.close[200]);
    expect(g.up[201]).toBe(1);
    expect(Number.isNaN(g.level[150])).toBe(true); // no gap before the closure
  });
});

import { reversalStatus } from '../src/indicators/reversalPack';

describe('Reversal scanner status (one row per asset)', () => {
  it('reports the signal on its own candle, then the active trade, then its outcome', () => {
    const d = walk(3000);
    const full = reversalConfirm(d);
    const i = full.signal.findIndex((s) => s !== 0);
    expect(i).toBeGreaterThan(0);
    const dir = Math.sign(full.signal[i]);
    // Cut right after the signal candle: "signal on the last candle".
    const s0 = reversalStatus(cut(d, i + 1));
    expect(s0.kind).toBe('recent');
    expect(s0.barsAgo).toBe(0);
    expect(s0.dir).toBe(dir);
    // One candle later the trade is active with its stop and 2R target (unless that candle already ended it).
    const s1 = reversalStatus(cut(d, i + 2));
    if (s1.kind === 'active') {
      expect(s1.dir).toBe(dir);
      expect(dir < 0 ? s1.stop! > s1.target! : s1.stop! < s1.target!).toBe(true);
    } else expect(['recent', 'setup']).toContain(s1.kind);
    // On all the data: whatever the state, the last signal's outcome is known once it ended.
    const s = reversalStatus(d);
    expect(['active', 'setup', 'recent', 'none']).toContain(s.kind);
    expect(Number.isFinite(s.price)).toBe(true);
  });
});
