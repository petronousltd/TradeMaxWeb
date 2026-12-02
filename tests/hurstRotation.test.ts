import { describe, expect, it } from 'vitest';
import { strategyOfText } from '../src/notify/rules';
import { HR_DEFAULTS, hrAutocorr, hrContracts, hrHurst, hrStats, runHurstRotation, type HrBar } from '../src/indicators/hurstRotation';
import { hurstRotationScanBars } from '../src/indicators/hurstRotationScan';
import { HR_CLAIM, loadHurstRotationUi } from '../src/ui/hurstRotationMount';

const M = 15 * 60_000;
const T0 = Date.UTC(2026, 0, 13, 14, 30);
/** Closes from log returns. */
const closesOf = (rets: number[]) => rets.reduce<number[]>((a, r) => [...a, a[a.length - 1] * Math.exp(r)], [100]);
/** No filters: test the breakout and the exits on their own. */
const OPEN = { hurstMin: -1e9, acMax: 1e9 };

/** 30 quiet bars (99.5–100.5), a breakout bar closing at 101, then `after` bars. */
function series(after: Array<[number, number, number, number]> = []): HrBar[] {
  const out: HrBar[] = [];
  let c = 100;
  for (let k = 0; k < 30; k++) {
    const o = c;
    c = k % 2 ? 100.2 : 99.8;
    out.push({ t: T0 + out.length * M, o, h: 100.5, l: 99.5, c });
  }
  out.push({ t: T0 + out.length * M, o: c, h: 101.2, l: 99.9, c: 101 });
  for (const [o, h, l, cc] of after) out.push({ t: T0 + out.length * M, o, h, l, c: cc });
  return out;
}
/** n bars climbing 0.5 a bar from 101. */
const climb = (n: number, from = 101): Array<[number, number, number, number]> => Array.from({ length: n }, (_, k) => [from + 0.5 * k, from + 0.5 * (k + 1) + 0.1, from + 0.5 * k - 0.1, from + 0.5 * (k + 1)]);

describe('Hurst Rotation maths', () => {
  it('Hurst proxy: high for persistent returns, low for anti-persistent, NaN without variance', () => {
    const blocks = Array.from({ length: 40 }, (_, k) => (Math.floor(k / 10) % 2 ? -0.001 : 0.001));
    const alt = Array.from({ length: 40 }, (_, k) => (k % 2 ? -0.001 : 0.001));
    const hb = hrHurst(closesOf(blocks), 20);
    const ha = hrHurst(closesOf(alt), 20);
    expect(hb[40]).toBeGreaterThan(70);
    expect(ha[40]).toBeLessThan(5);
    expect(Number.isNaN(hrHurst(closesOf(Array(40).fill(0.001)), 20)[40])).toBe(true);
    expect(Number.isNaN(hb[19])).toBe(true);
  });

  it('autocorrelation at lag 5: −1 when moves reverse every 5 bars, +1 when they repeat', () => {
    const rev = Array.from({ length: 60 }, (_, k) => (Math.floor(k / 5) % 2 ? -0.001 : 0.001) * (1 + (k % 5) * 0.1));
    const rep = Array.from({ length: 60 }, (_, k) => 0.001 * ((k % 5) - 2));
    expect(hrAutocorr(closesOf(rev), 5, 20)[60]).toBeCloseTo(-1, 6);
    expect(hrAutocorr(closesOf(rep), 5, 20)[60]).toBeCloseTo(1, 6);
  });

  it('sizes the position so the stop risks at most the limit', () => {
    expect(hrContracts(400, 40, 2)).toBe(5);
    expect(hrContracts(500, 40, 2)).toBe(6);
    expect(hrContracts(100, 80, 2)).toBe(0);
  });
});

describe('Hurst Rotation engine', () => {
  it('buys the close above the previous 5-bar high; 5 ATR target', () => {
    const r = runHurstRotation(series(climb(14)), OPEN);
    const t = r.trades[0];
    expect(t).toMatchObject({ dir: 1, iEntry: 30, entry: 101, status: 'target' });
    expect(t.level).toBe(100.5);
    expect(t.target).toBeCloseTo(101 + 5 * t.atr, 9);
    expect(t.stop0).toBeCloseTo(101 - 4 * t.atr, 9);
    expect(t.r).toBeCloseTo(5 / 4, 6);
  });

  it('trails the stop by the highest high: a drop after a run exits in profit (fixed stop: a full loss)', () => {
    const bars = series([...climb(10), [106, 106.1, 95, 95.5]]);
    const t = runHurstRotation(bars, { ...OPEN, tpAtr: 20 }).trades[0];
    expect(t.status).toBe('stop');
    expect(t.exit).toBeCloseTo(106.1 - 4 * t.atr, 9);
    expect(t.pnl).toBeGreaterThan(0);
    expect(t.trail.length).toBe(11);
    expect(t.trail[10]).toBeGreaterThan(t.trail[0]);
    const f = runHurstRotation(bars, { ...OPEN, tpAtr: 20, trail: false }).trades[0];
    expect(f.exit).toBeCloseTo(f.stop0, 9);
    expect(f.r).toBeCloseTo(-1, 9);
  });

  it('the filters gate the entry', () => {
    expect(runHurstRotation(series(climb(14)), { hurstMin: 1e9, acMax: 1e9 }).trades).toHaveLength(0);
    expect(runHurstRotation(series(climb(14)), { hurstMin: -1e9, acMax: -2 }).trades).toHaveLength(0);
    expect(runHurstRotation(series(climb(14)), { ...OPEN, sides: 'short' }).trades.filter((t) => t.iEntry === 30)).toHaveLength(0);
  });

  it('has no look-ahead: the breakout bar alone gives the same open trade', () => {
    const bars = series(climb(14));
    const full = runHurstRotation(bars, OPEN).trades[0];
    const part = runHurstRotation(bars.slice(0, 31), OPEN);
    expect(part.trades[0]).toMatchObject({ status: 'open', iEntry: full.iEntry, entry: full.entry, target: full.target, stop0: full.stop0 });
    expect(part.stage).toMatch(/^Long breakout/);
    for (const k of [35, 40]) {
      const a = runHurstRotation(bars.slice(0, k));
      const b = runHurstRotation(bars);
      expect(a.hurst[k - 1]).toBe(b.hurst[k - 1]);
      expect(a.ac[k - 1]).toBe(b.ac[k - 1]);
    }
  });

  it('stats in $: profit factor and drawdown after costs', () => {
    const t = runHurstRotation(series(climb(14)), OPEN).trades;
    const s = hrStats(t, 2, 1, 1);
    expect(s.trades).toBe(1);
    expect(s.netUsd).toBeCloseTo(t[0].pnl * 2 - 1, 9);
    expect(s.pf).toBe(Infinity);
  });
});

describe('Hurst Rotation scan + settings', () => {
  it('reports the trade, then the target', () => {
    const bars = series(climb(14));
    expect(hurstRotationScanBars(bars.slice(0, 31), OPEN)).toMatchObject({ stage: 'triggered · in trade', rank: 7, dir: 1 });
    const t = runHurstRotation(bars, OPEN).trades[0];
    const done = t.iExit!;
    // The target bar spikes through the target and closes back below the 5-bar high (no new breakout).
    const o = bars[done].o;
    bars[done] = { ...bars[done], h: t.target + 0.5, l: o - 2, c: o - 2 };
    expect(hurstRotationScanBars(bars.slice(0, done + 1), OPEN)).toMatchObject({ stage: 'TP hit', rank: 4 });
  });
  it('shows the setup while both filters hold, keyed to the start of the run', () => {
    const bars = series();
    const h = hurstRotationScanBars(bars.slice(0, 30), OPEN);
    expect(h).toMatchObject({ rank: 5, dir: 1 });
    expect(h.stage).toMatch(/^setup · persistent \+ rotation · waiting for a close above the 5-bar high 100\.5/);
    expect(hurstRotationScanBars(bars.slice(0, 29), OPEN).key).toBe(h.key);
  });
  it('counts its alerts as Hurst Rotation', () => {
    expect(strategyOfText('Hurst Rotation scan · MNQ 15m · LONG triggered · in trade')).toBe('Hurst Rotation');
    expect(strategyOfText('Hurst Rotation · MNQ · BUY @ 1 · SL 0 · TP 2')).toBe('Hurst Rotation');
  });
  it('loads the defaults (the video numbers)', () => {
    expect(loadHurstRotationUi().p).toEqual(HR_DEFAULTS);
    expect(HR_DEFAULTS).toMatchObject({ hurstMin: 50, acLag: 5, acLen: 20, acMax: -0.1, brkLen: 5, atrLen: 20, tpAtr: 5, slAtr: 4, trail: true, sides: 'long' });
    expect(HR_CLAIM.pf).toBe('1.381');
  });
});
