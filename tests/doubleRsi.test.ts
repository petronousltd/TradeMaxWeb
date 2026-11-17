import { describe, expect, it } from 'vitest';
import { drsiRsi, DrsiBar, runDoubleRsi } from '../src/indicators/doubleRsi';
import { rsi } from '../src/indicators/library';

const M5 = 300_000;
/** Bars from a list of closes (open = previous close, wick ± 0.2). */
function bars(closes: number[]): DrsiBar[] {
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: i * M5, o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c };
  });
}
/** An uptrend with noise (+2, −1 steps), then a dip of `dip` × −2, then the trend again. */
function upDipUp(dip = 4, bounce = 0): number[] {
  const c: number[] = [100];
  for (let k = 0; k < 40; k++) c.push(c[c.length - 1] + (k % 3 === 2 ? -1 : 2));
  for (let k = 0; k < dip; k++) c.push(c[c.length - 1] - 2);
  // An optional small bounce that keeps red below 50 (the "turn" before the cross).
  for (let k = 0; k < bounce; k++) c.push(c[c.length - 1] + 0.4);
  for (let k = 0; k < 12; k++) c.push(c[c.length - 1] + (k % 3 === 2 ? -1 : 2));
  return c;
}
const mirror = (c: number[]) => c.map((x) => 400 - x);

describe('Double RSI (yellow 14 = direction, red 8 = timing)', () => {
  it('RSI matches the app’s Wilder RSI (TradingView ta.rsi)', () => {
    const c = upDipUp().map((x, i) => x + Math.sin(i) * 0.7);
    const a = drsiRsi(c, 14), b = rsi(c, 14);
    for (let i = 20; i < c.length; i++) expect(a[i]).toBeCloseTo(b[i], 8);
  });

  it('BUY: yellow above 50, red dips below 50 and crosses back above it → entry at that close, SL below the dip, 2R', () => {
    const b = bars(upDipUp());
    const r = runDoubleRsi(b);
    const t = r.trades.find((x) => x.dir === 1)!;
    expect(t).toBeDefined();
    // The trigger is red crossing back above 50 while yellow is above 50 + 3.
    expect(r.fast[t.i]).toBeGreaterThan(50);
    expect(r.fast[t.i - 1]).toBeLessThanOrEqual(50);
    expect(r.slow[t.i]).toBeGreaterThan(53);
    // Red really dipped (≤ 45) before, and yellow never closed below 50 during the dip.
    const dipLow = Math.min(...r.fast.slice(41, t.i));
    expect(dipLow).toBeLessThanOrEqual(45);
    expect(Math.min(...r.slow.slice(41, t.i))).toBeGreaterThanOrEqual(50);
    // SL below the pullback's lowest low; TP = 2R.
    const pbLow = Math.min(...b.slice(41, t.i + 1).map((x) => x.l));
    expect(t.stop).toBeLessThan(pbLow);
    expect(t.entry).toBe(b[t.i].c);
    expect(t.tp - t.entry).toBeCloseTo(2 * (t.entry - t.stop), 9);
    expect(r.trades.filter((x) => x.dir === 1)).toHaveLength(1); // one signal per pullback
  });

  it('SELL is the mirror; "turn" fires earlier than "cross"', () => {
    const s = runDoubleRsi(bars(mirror(upDipUp()))).trades.find((x) => x.dir === -1)!;
    expect(s).toBeDefined();
    expect(s.stop).toBeGreaterThan(s.entry);
    const cross = runDoubleRsi(bars(upDipUp(4, 2))).trades.find((x) => x.dir === 1)!;
    const turn = runDoubleRsi(bars(upDipUp(4, 2)), { trigger: 'turn' }).trades.find((x) => x.dir === 1)!;
    expect(turn).toBeDefined();
    expect(turn.i).toBeLessThan(cross.i);
    expect(runDoubleRsi(bars(upDipUp(4, 2)), { trigger: 'turn' }).fast[turn.i - 1]).toBeLessThan(50);
  });

  it('no trade in a range (yellow around 50) and none while the bias is too young', () => {
    const c: number[] = [100];
    for (let k = 0; k < 120; k++) c.push(100 + (k % 4 < 2 ? 1 : -1) * ((k % 2) + 0.5));
    const r = runDoubleRsi(bars(c));
    expect(r.trades).toHaveLength(0);
    for (let i = 20; i < c.length; i++) if (Math.abs(r.slow[i] - 50) <= 3) expect(r.bias[i]).toBe(0);
    // A dip too shallow for the depth filter (red never reaches 10): no signal.
    expect(runDoubleRsi(bars(upDipUp()), { pbDepth: 10 }).trades.filter((x) => x.dir === 1)).toHaveLength(0);
  });

  it('the higher-timeframe bias vetoes a trade against it', () => {
    // A falling market, then a short 5m bounce-and-dip: with the 15m bias on, any buy must have a bullish 15m bias.
    const c: number[] = [300];
    for (let k = 0; k < 150; k++) c.push(c[c.length - 1] - (k % 3 === 2 ? -1 : 1.5));
    for (const x of upDipUp(4).slice(0, 20)) c.push(c[c.length - 1] + (x - 100) * 0.05);
    const off = runDoubleRsi(bars(c), { htfMin: 0, biasBars: 1, pbDepth: 50 }).trades.filter((x) => x.dir === 1);
    const on = runDoubleRsi(bars(c), { htfMin: 15, biasBars: 1, pbDepth: 50 }).trades.filter((x) => x.dir === 1);
    expect(on.length).toBeLessThanOrEqual(off.length);
    for (const t of on) expect(runDoubleRsi(bars(c), { htfMin: 15 }).htfBias[t.i]).toBe(1);
  });
});
