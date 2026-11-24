import { describe, expect, it } from 'vitest';
import type { BtTrade } from '../src/report/metrics';
import { candidateTrades, optimize } from '../src/report/optimizer';
import { addStopAlts, applyStop, managedExit, ruleOfKey, STOP_GRID, stopKey, stopLabel } from '../src/report/stopMgmt';

const M = 60_000;
const bar = (i: number, o: number, h: number, l: number, c: number) => ({ t: i * M, o, h, l, c });
const long = (over: Partial<BtTrade> = {}): BtTrade => ({ symbol: 'X', venue: 'V', dir: 1, entry: 100, sl: 99, tp: 103, r: 3, how: 'target', tFill: 0, tExit: 5 * M, ...over });
const BE1 = { beAt: 1, beLock: 0, trAt: 0, trDist: 0 };

describe('stop management (breakeven / trailing)', () => {
  it('breakeven: armed after a candle closes 1R up, then hit → exit at entry (0R)', () => {
    const bars = [bar(0, 100, 100.5, 99.5, 100.2), bar(1, 100.2, 101.2, 100.1, 101), bar(2, 101, 101.1, 99.9, 100.5), bar(3, 100.5, 101, 100.2, 100.8), bar(4, 100.8, 102, 100.6, 101.9), bar(5, 101.9, 103.1, 101.8, 103)];
    expect(managedExit(long(), bars, BE1)).toEqual({ r: 0, tExit: 2 * M, how: 'breakeven' });
  });

  it('no look-ahead: the candle that arms the stop cannot also hit it; a gap exits at the open', () => {
    // Candle 1 goes +1.5R and back below the entry: the stop moves only after it closes, so candle 1 does not exit.
    const bars = [bar(0, 100, 100.2, 99.8, 100), bar(1, 100, 101.5, 99.6, 99.8), bar(2, 99.8, 100.4, 99.5, 100.3), bar(3, 100.3, 103.2, 100.2, 103)];
    const a = managedExit(long({ tExit: 3 * M }), bars, BE1)!;
    // Candle 2 opens below the new stop (100): the exit is at its open, 99.8 → −0.2R (no free fill at the stop).
    expect(a.tExit).toBe(2 * M);
    expect(a.r).toBeCloseTo(-0.2, 9);
  });

  it('the fill candle counts from its close only (its high may have come before the fill)', () => {
    const bars = [bar(0, 100, 102, 99.5, 100.1), bar(1, 100.1, 100.2, 99.7, 100), bar(2, 100, 103.1, 99.9, 103)];
    expect(managedExit(long({ tExit: 2 * M }), bars, BE1)).toBeUndefined();
  });

  it("on the strategy's own exit candle the worse result counts", () => {
    const bars = [bar(0, 100, 100.2, 99.8, 100), bar(1, 100, 101.3, 99.9, 101.2), bar(2, 101.2, 103.2, 99.95, 101)];
    // Target (+3R) and the breakeven stop are both inside candle 2: the order is unknown → 0R, not +3R.
    expect(managedExit(long({ tExit: 2 * M }), bars, BE1)).toEqual({ r: 0, tExit: 2 * M, how: 'breakeven' });
    // A losing original exit on that candle (−1R) stays: the managed stop is not worse.
    expect(managedExit(long({ tExit: 2 * M, r: -1, how: 'stop' }), bars, BE1)).toBeUndefined();
  });

  it('trailing: keeps the stop 1R behind the best price after +1R, never loosens, works short too', () => {
    const bars = [bar(0, 100, 100.3, 99.9, 100.2), bar(1, 100.2, 101.4, 100.1, 101.3), bar(2, 101.3, 102.6, 101.2, 102.5), bar(3, 102.5, 102.55, 101.7, 101.8), bar(4, 101.8, 101.9, 101.5, 101.55), bar(5, 101.5, 103.2, 101.4, 103)];
    const tr = { beAt: 0, beLock: 0, trAt: 1, trDist: 1 };
    // Best 102.6 → stop 101.6 (candle 3's lower high does not move it back); candle 4 trades through it.
    const a = managedExit(long(), bars, tr)!;
    expect(a.tExit).toBe(4 * M);
    expect(a.how).toBe('trailing stop');
    expect(a.r).toBeCloseTo(1.6, 9);
    const mirror = bars.map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));
    const s = managedExit(long({ dir: -1, sl: 101, tp: 97 }), mirror, tr)!;
    expect(s.tExit).toBe(4 * M);
    expect(s.r).toBeCloseTo(1.6, 9);
  });

  it('keys round-trip and read well', () => {
    for (const r of STOP_GRID) expect(stopKey(ruleOfKey(stopKey(r)))).toBe(stopKey(r));
    expect(stopKey({ beAt: 0, beLock: 0, trAt: 0, trDist: 0 })).toBe('');
    expect(stopLabel(stopKey({ beAt: 1, beLock: 0.1, trAt: 2, trDist: 1 }))).toBe('breakeven at +1R (lock +0.1R) + trail 1R from +2R');
  });

  it('applyStop: earlier exit wins; a later managed exit leaves a (combined) trade as it is', () => {
    const t = long({ alt: { k: { r: 0, tExit: 2 * M, how: 'breakeven' } } });
    expect(applyStop(t, 'k')).toMatchObject({ r: 0, tExit: 2 * M, how: 'breakeven' });
    expect(applyStop({ ...t, tExit: M, r: -0.4 }, 'k')).toMatchObject({ r: -0.4, tExit: M });
    expect(applyStop(t, '')).toBe(t);
  });

  it('no edge from nowhere: on a driftless random walk no rule makes random trades profitable', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    // 16 additive sub-steps per candle, so the candle's high / low are a real path, not 1–4 points.
    const bars: Array<{ t: number; o: number; h: number; l: number; c: number }> = [];
    let p = 1000;
    for (let i = 0; i < 40_000; i++) {
      const o = p;
      let h = p;
      let l = p;
      for (let k = 0; k < 16; k++) {
        p += rnd() < 0.5 ? -1 : 1;
        h = Math.max(h, p);
        l = Math.min(l, p);
      }
      bars.push({ t: i * M, o, h, l, c: p });
    }
    // Random entries at a candle's open, stop 8 away, target 16 away; the stop counts first when both are inside a candle.
    const trades: BtTrade[] = [];
    for (let i = 10; i < bars.length - 300; i += 37) {
      const d = rnd() < 0.5 ? 1 : -1;
      const entry = bars[i].o;
      const sl = entry - 8 * d;
      const tp = entry + 16 * d;
      for (let j = i; j < i + 300; j++) {
        const b = bars[j];
        const hitS = d === 1 ? b.l <= sl : b.h >= sl;
        const hitT = d === 1 ? b.h >= tp : b.l <= tp;
        if (hitS || hitT || j === i + 299) {
          const r = hitS ? -1 : hitT ? 2 : ((b.c - entry) * d) / 8;
          trades.push({ symbol: 'RW', venue: 'T', dir: d as 1 | -1, entry, sl, tp, r, how: '', tFill: bars[i].t, tExit: b.t });
          break;
        }
      }
    }
    addStopAlts(trades, bars, STOP_GRID);
    for (const rule of STOP_GRID) {
      const k = stopKey(rule);
      const rs = trades.map((t) => applyStop(t, k).r);
      const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
      const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (rs.length - 1));
      // Not significantly positive (a managed stop adds no edge to coin-flip entries).
      expect(mean / (sd / Math.sqrt(rs.length))).toBeLessThan(3.5);
      // The managed exit is never after the strategy's own.
      for (const t of trades) expect(applyStop(t, k).tExit).toBeLessThanOrEqual(t.tExit);
    }
  });

  it('the optimizer tries each stop rule on its best candidates and candidateTrades applies it', () => {
    const trades: BtTrade[] = [];
    for (let i = 0; i < 40; i++) {
      const t = long({ strategy: 'a', tFill: i * 10 * M, tExit: (i * 10 + 5) * M, r: i % 3 ? 2 : -1 });
      if (i % 3 === 0) t.alt = { 'be1+0': { r: 0, tExit: (i * 10 + 2) * M, how: 'breakeven' } };
      trades.push(t);
    }
    const inp = { trades, primaries: ['a'], secondaries: ['a'], from: 0, to: 500 * M, windowMs: M, minTrades: 5, stops: ['be1+0'] };
    const res = optimize(inp);
    const c = [...res.cands.values()].find((x) => x.stop === 'be1+0')!;
    expect(c).toBeDefined();
    const ts = candidateTrades(inp, c);
    expect(ts.filter((t) => t.how === 'breakeven')).toHaveLength(14);
    const row = res.rows.find((r) => r.cand === c && r.kind === 'all')!;
    expect(row.sumR).toBeCloseTo(26 * 2, 9);
  });
});
