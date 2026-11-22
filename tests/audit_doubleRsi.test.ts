import { describe, expect, it } from 'vitest';
import { DRSI_DEFAULTS, DrsiBar, drsiParamsFromInputs, runDoubleRsi } from '../src/indicators/doubleRsi';
import { INDICATORS } from '../src/indicators/library';

// Audit of Pack 13 (Double RSI, @rsi.trading1) against src/indicators/doubleRsi.ts and its pane in library.ts.

const M5 = 300_000;
function bars(closes: number[]): DrsiBar[] {
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: i * M5, o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c };
  });
}
function upDipUp(dip = 4): number[] {
  const c: number[] = [100];
  for (let k = 0; k < 40; k++) c.push(c[c.length - 1] + (k % 3 === 2 ? -1 : 2));
  for (let k = 0; k < dip; k++) c.push(c[c.length - 1] - 2);
  for (let k = 0; k < 12; k++) c.push(c[c.length - 1] + (k % 3 === 2 ? -1 : 2));
  return c;
}
/** A noisy trending / ranging walk (deterministic). */
function walk(n = 1500): number[] {
  const c: number[] = [2000];
  let s = 7;
  for (let i = 1; i < n; i++) {
    s = (s * 16807) % 2147483647;
    const drift = Math.sin(i / 60) * 0.6;
    c.push(c[i - 1] + drift + ((s / 2147483647) - 0.5) * 3);
  }
  return c;
}

describe('Pack 13 audit: settings, colours, pane', () => {
  it('yellow RSI 14 / red RSI 8 on the close, range band 3, defaults from the pack', () => {
    expect(DRSI_DEFAULTS).toMatchObject({ slowLen: 14, fastLen: 8, rangeBuf: 3, biasBars: 3, pbLookback: 10, pbDepth: 45, trigger: 'cross', candleColor: false, slAtr: 0.2, tpMode: 'R', rr: 2, pivot: 5, htfMin: 0, sessions: false });
    expect(drsiParamsFromInputs({})).toMatchObject({ slowLen: 14, fastLen: 8, trigger: 'cross', tpMode: 'R' });
  });

  it('pane: yellow #f5d742 2px, red #e8504a, only the 50 middle band (dashed), no 70 / 30', () => {
    const def = INDICATORS.find((d) => d.id === 'doubleRsi')!;
    expect(def).toBeDefined();
    const slow = def.outputs.find((o) => o.id === 'slow')!;
    const fast = def.outputs.find((o) => o.id === 'fast')!;
    expect(slow.color.toLowerCase()).toBe('#f5d742');
    expect(slow.width).toBe(2);
    expect(fast.color.toLowerCase()).toBe('#e8504a');
    expect((def.levels ?? []).map((l) => l.value)).toEqual([50]);
    expect(def.levels![0].dash).toBe(true);
    expect(def.outputs.find((o) => o.id === 'buy')!.color.toLowerCase()).toBe('#26a69a');
    expect(def.outputs.find((o) => o.id === 'sell')!.color.toLowerCase()).toBe('#ef5350');
  });
});

describe('Pack 13 audit: rules', () => {
  it('rules table: yellow > 50 (+ band) bull, < 50 (− band) bear, ≈ 50 range — no signal while yellow is 47–53', () => {
    const r = runDoubleRsi(bars(walk()), { biasBars: 1 });
    for (let i = 0; i < r.slow.length; i++) {
      const y = r.slow[i];
      if (!Number.isFinite(y)) continue;
      expect(r.bias[i]).toBe(y > 53 ? 1 : y < 47 ? -1 : 0);
    }
    for (const t of r.trades) expect(Math.abs(t.rsiSlow - 50)).toBeGreaterThan(3);
  });

  it('a BUY fires only when red was below 50 and crosses back above it while yellow stays above 50 (not red × yellow); SELL mirrors', () => {
    const r = runDoubleRsi(bars(walk()));
    expect(r.trades.length).toBeGreaterThan(0);
    for (const t of r.trades) {
      const d = t.dir;
      // trigger = red through 50 in the bias direction
      expect((r.fast[t.i] - 50) * d).toBeGreaterThan(0);
      expect((r.fast[t.i - 1] - 50) * d).toBeLessThanOrEqual(0);
      // the dip: walk back while red is on the far side of 50
      let k = t.i - 1;
      let deep = r.fast[k];
      while (k >= 0 && (r.fast[k] - 50) * d < 0) {
        deep = d === 1 ? Math.min(deep, r.fast[k]) : Math.max(deep, r.fast[k]);
        expect((r.slow[k] - 50) * d).toBeGreaterThanOrEqual(0); // yellow held its side
        k--;
      }
      expect(d === 1 ? deep <= 45 : deep >= 55).toBe(true);
      expect(t.i - (k + 1)).toBeLessThanOrEqual(10); // the dip started within pbLookback
      expect(t.entry).toBe(bars(walk())[t.i].c);
    }
  });

  it('SL beyond the pullback extreme, the trigger candle included (fix); TP = 2R', () => {
    const b = bars(upDipUp());
    const t0 = runDoubleRsi(b).trades.find((x) => x.dir === 1)!;
    expect(t0).toBeDefined();
    // The trigger candle wicks below the whole dip: the stop must sit below that wick.
    const dipLow = Math.min(...b.slice(41, t0.i).map((x) => x.l));
    const b2 = b.map((x) => ({ ...x }));
    b2[t0.i].l = dipLow - 3;
    const t = runDoubleRsi(b2).trades.find((x) => x.dir === 1)!;
    expect(t.i).toBe(t0.i);
    expect(t.pbI).toBe(t.i);
    expect(t.stop).toBeLessThan(b2[t.i].l);
    expect(t.tp - t.entry).toBeCloseTo(2 * (t.entry - t.stop), 9);
  });
});
