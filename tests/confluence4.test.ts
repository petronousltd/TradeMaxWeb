// Zero-Loop 4-in-1 Confluence Suite [Pineify] — port checks against the Pine rules, with an independent
// brute-force re-implementation of the score (loops over raw formulas, no library helpers but the documented ones).
import { describe, expect, it } from 'vitest';
import { atr, confluence4, ema, INDICATORS, rsi, runIndicator, sma, stdev, supertrend, type Ohlcv } from '../src/indicators/library';

const OPTS = { emaFastLen: 21, emaSlowLen: 55, bbLen: 20, bbMult: 2, kcMult: 1.5, stAtrLen: 10, stFactor: 3, rsiLen: 14, rsiBullLvl: 52, rsiBearLvl: 48, volLen: 20, volMult: 1, minScore: 3, confirmClose: true };

function series(n: number, seed = 7): Ohlcv {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const d: Ohlcv = { time: [], open: [], high: [], low: [], close: [], volume: [], delta: [] };
  let p = 100;
  for (let i = 0; i < n; i++) {
    // Trend legs + a quiet stretch (squeeze) in the middle.
    const quiet = i > 140 && i < 190;
    const drift = i < 100 ? 0.25 : i < 140 ? -0.35 : i < 190 ? 0 : 0.3;
    const o = p;
    p = Math.max(1, p + drift + (rnd() - 0.5) * (quiet ? 0.2 : 2));
    d.time.push(i * 60_000);
    d.open.push(o);
    d.close.push(p);
    d.high.push(Math.max(o, p) + rnd() * (quiet ? 0.1 : 1));
    d.low.push(Math.min(o, p) - rnd() * (quiet ? 0.1 : 1));
    d.volume.push(100 + rnd() * 200);
    d.delta.push(0);
  }
  return d;
}

describe('4-in-1 Confluence', () => {
  const d = series(300);
  const r = confluence4(d, OPTS);
  const n = d.close.length;

  it('is registered as an overlay with the Pine defaults', () => {
    const def = INDICATORS.find((x) => x.id === 'confluence4')!;
    expect(def.placement).toBe('overlay');
    const dflt = Object.fromEntries(def.inputs.map((i) => [i.id, i.default]));
    expect(dflt).toMatchObject({ emaFastLen: 21, emaSlowLen: 55, bbLen: 20, bbMult: 2, kcMult: 1.5, stAtrLen: 10, stFactor: 3, rsiLen: 14, rsiBullLvl: 52, rsiBearLvl: 48, volLen: 20, volMult: 1, minScore: 3, confirmClose: true, hudPos: 'Top Right' });
    const out = runIndicator(def, d, {});
    expect(out.bullScore).toEqual(r.bullScore);
  });

  it('scores match a brute-force re-implementation of the Pine expressions on every bar', () => {
    const c = d.close;
    const eF = ema(c, 21);
    const eS = ema(c, 55);
    const mid = sma(c, 20);
    const dev = stdev(c, 20);
    const a = atr(d, 20);
    const st = supertrend(d, 3, 10);
    const rs = rsi(c, 14);
    let checked = 0;
    for (let i = 0; i < n; i++) {
      let vs = 0;
      for (let k = Math.max(0, i - 19); k <= i; k++) vs += d.volume[k];
      const volSma = i >= 19 ? vs / 20 : NaN;
      const hasVol = Number.isFinite(volSma) && volSma > 0;
      const volPass = !hasVol || d.volume[i] / volSma >= 1;
      const bull = (eF[i] > eS[i] && c[i] > eS[i] ? 1 : 0) + (st.dir[i] === 1 ? 1 : 0) + (rs[i] >= 52 ? 1 : 0) + (volPass && c[i] > mid[i] ? 1 : 0);
      const bear = (eF[i] < eS[i] && c[i] < eS[i] ? 1 : 0) + (st.dir[i] === -1 ? 1 : 0) + (rs[i] <= 48 ? 1 : 0) + (volPass && c[i] < mid[i] ? 1 : 0);
      expect(r.bullScore[i]).toBe(bull);
      expect(r.bearScore[i]).toBe(bear);
      const sq = mid[i] + 2 * dev[i] < mid[i] + 1.5 * a[i] && mid[i] - 2 * dev[i] > mid[i] - 1.5 * a[i];
      expect(r.squeeze[i]).toBe(sq ? 1 : 0);
      checked++;
    }
    expect(checked).toBe(n);
  });

  it('signals fire only on fresh entry into the state, never on the forming last bar when confirm-close is on', () => {
    let fires = 0;
    for (let i = 1; i < n; i++) {
      const was = r.bullScore[i - 1] >= 3;
      const now = r.bullScore[i] >= 3;
      expect(r.bullSig[i]).toBe(now && !was && i < n - 1 ? 1 : 0);
      const wasB = r.bearScore[i - 1] >= 3;
      const nowB = r.bearScore[i] >= 3;
      expect(r.bearSig[i]).toBe(nowB && !wasB && i < n - 1 ? 1 : 0);
      fires += r.bullSig[i] + r.bearSig[i];
    }
    expect(fires).toBeGreaterThan(0);
    expect(r.bullSig[0] + r.bearSig[0]).toBe(0);
    // Forming bar: with confirm-close off it may fire there.
    const live = confluence4(d, { ...OPTS, confirmClose: false });
    const L = n - 1;
    expect(live.bullSig[L]).toBe(r.bullScore[L] >= 3 && r.bullScore[L - 1] < 3 ? 1 : 0);
  });

  it('the squeeze happens in the quiet stretch and its release is flagged on the first bar out', () => {
    const sqBars = r.squeeze.reduce((s, v) => s + v, 0);
    expect(sqBars).toBeGreaterThan(5);
    for (let i = 1; i < n; i++) expect(r.sqRelease[i]).toBe(r.squeeze[i] === 0 && r.squeeze[i - 1] === 1 ? 1 : 0);
  });

  it('the ATR trail shows support in an up-trend and resistance in a down-trend (ta.supertrend direction)', () => {
    const st = supertrend(d, 3, 10);
    for (let i = 0; i < n; i++) {
      if (st.dir[i] === 1) expect([r.stUp[i], Number.isNaN(r.stDn[i])]).toEqual([st.up[i], true]);
      if (st.dir[i] === -1) expect([Number.isNaN(r.stUp[i]), r.stDn[i]]).toEqual([true, st.dn[i]]);
    }
  });

  it('turning modules off blanks their lines and the ribbon cloud', () => {
    const def = INDICATORS.find((x) => x.id === 'confluence4')!;
    const off = runIndicator(def, d, { showEma: false, showBb: false, showSt: false });
    expect(off.emaFast.every(Number.isNaN)).toBe(true);
    expect(off.cloudA.every(Number.isNaN)).toBe(true);
    expect(off.bbUpper.every(Number.isNaN)).toBe(true);
    expect(off.stUp.every(Number.isNaN)).toBe(true);
    expect(off.bullScore).toEqual(r.bullScore); // scoring does not depend on what is shown
    const noFill = runIndicator(def, d, { showEmaFill: false });
    expect(noFill.cloudA.every(Number.isNaN)).toBe(true);
    expect(Number.isFinite(noFill.emaFast[n - 1])).toBe(true);
  });
});
