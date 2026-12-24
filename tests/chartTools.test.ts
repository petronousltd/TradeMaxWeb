import { describe, expect, it } from 'vitest';
import { type Bar, followTrade, htfCandles, pivotAt } from '../src/indicators/barTools';
import { CRTB_DEFAULTS, runCrtBlueprint } from '../src/indicators/crtBlueprint';
import { HA_DEFAULTS, runHeavyAbsorption } from '../src/indicators/heavyAbsorption';
import { ema, stdev } from '../src/indicators/library';
import { kernelWeight, NK_DEFAULTS, runNeuralKernel } from '../src/indicators/neuralKernel';
import { OROCHI_DEFAULTS, orochiProfile, runOrochi } from '../src/indicators/orochi';
import { DD_DEFAULTS, runDirectionalDots } from '../src/indicators/directionalDots';
import { FC_DEFAULTS, FP_DEFAULTS, runForcesPanel, runForcesSignals } from '../src/indicators/fiveForces';
import { IB_DEFAULTS, runIbQuarter } from '../src/indicators/ibQuarter';
import { newestGap, OTE_DEFAULTS, runOteSweep } from '../src/indicators/oteSweep';
import { PP_DEFAULTS, runPrecisionPulse } from '../src/indicators/precisionPulse';
import { RECOIL_DEFAULTS, runRecoil } from '../src/indicators/recoil';
import { freshGap, runSmcSniper, SNIPER_DEFAULTS } from '../src/indicators/smcSniper';
import { lastMonths, runSmcSuite, SMC_DEFAULTS } from '../src/indicators/smcSuite';
import { runSupplyDemand, SD_DEFAULTS } from '../src/indicators/supplyDemand';
import { CS_DEFAULTS, runConfluenceSuite } from '../src/indicators/confluenceSuite';
import { dayLevels, biasPerBar, pivotBias } from '../src/indicators/dolShared';
import { DS_DEFAULTS, runDolScoring, thinAreas } from '../src/indicators/dolScoring';
import { IFVG_DEFAULTS, runIfvgUltimate } from '../src/indicators/ifvgUltimate';
import { ORB_DEFAULTS, runQuantOrb } from '../src/indicators/quantOrb';
import { runTradeAxisDol, TA_DEFAULTS } from '../src/indicators/tradeAxisDol';
import { runVolumeDrift, VD_DEFAULTS, vdOptimize, vdTrend } from '../src/indicators/volumeDrift';
import { runVwapDeviation, VDEV_DEFAULTS } from '../src/indicators/vwapDeviation';
import { PRIME_DEFAULTS, primeTrend, runPrime } from '../src/indicators/primeIndicator';
import { PS_DEFAULTS, runProScalper } from '../src/indicators/proScalper';
import { QF_DEFAULTS, qfHtf, runQfScanner } from '../src/indicators/qfScanner';
import { runStructureEdge, SE_DEFAULTS } from '../src/indicators/structureEdge';
import { runStructureOs, sosBias, sosSessions, sosStage } from '../src/indicators/structureOs';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { loadTool } from '../src/ui/chartTool';
import { CRTB_GROUPS, CRTB_UI, crtbAlertText } from '../src/ui/crtBlueprintMount';
import { HA_GROUPS, HA_UI } from '../src/ui/heavyAbsorptionMount';
import { NK_GROUPS, NK_UI, nkAlertText } from '../src/ui/neuralKernelMount';
import { OROCHI_GROUPS, OROCHI_UI } from '../src/ui/orochiMount';
import { PRIME_GROUPS, PRIME_UI, primeAlertText } from '../src/ui/primeIndicatorMount';
import { realVolumeMarket } from '../src/ui/sourceCandles';
import { PP_GROUPS, PP_UI, ppAlertText } from '../src/ui/precisionPulseMount';
import { DD_GROUPS, DD_UI, ddAlertText } from '../src/ui/directionalDotsMount';
import { RECOIL_GROUPS, RECOIL_UI, recoilAlertText } from '../src/ui/recoilMount';
import { SMC_GROUPS, SMC_UI } from '../src/ui/smcSuiteMount';
import { SNIPER_GROUPS, SNIPER_UI, sniperAlertText } from '../src/ui/smcSniperMount';
import { FP_GROUPS, FP_UI } from '../src/ui/forcesPanelMount';
import { FC_GROUPS, FC_UI, fcAlertText } from '../src/ui/forcesSignalsMount';
import { IB_GROUPS, IB_UI, ibAlertText } from '../src/ui/ibQuarterMount';
import { SD_GROUPS, SD_UI } from '../src/ui/supplyDemandMount';
import { OTE_GROUPS, OTE_UI, oteAlertText } from '../src/ui/oteSweepMount';
import { CS_GROUPS, CS_UI, csAlertText } from '../src/ui/confluenceSuiteMount';
import { DS_GROUPS, DS_UI } from '../src/ui/dolScoringMount';
import { IFVG_GROUPS, IFVG_UI, ifvgAlertText } from '../src/ui/ifvgUltimateMount';
import { ORB_GROUPS, ORB_UI, orbAlertText } from '../src/ui/quantOrbMount';
import { TA_GROUPS, TA_UI } from '../src/ui/tradeAxisDolMount';
import { VD_GROUPS, VD_UI, vdAlertText } from '../src/ui/volumeDriftMount';
import { VDEV_GROUPS, VDEV_UI, vdevAlertText } from '../src/ui/vwapDeviationMount';
import { PS_GROUPS, PS_UI, psAlertText } from '../src/ui/proScalperMount';
import { QF_GROUPS, QF_UI, qfAlertText } from '../src/ui/qfScannerMount';
import { SE_GROUPS, SE_UI, seAlertText } from '../src/ui/structureEdgeMount';
import { SOS_GROUPS, SOS_UI, sosAlertText } from '../src/ui/structureOsMount';

const M5 = 300_000, H1 = 3_600_000;
const T0 = Date.UTC(2026, 5, 1);
/** Repeatable random walk with trends. */
function walk(n: number, seed = 7): Bar[] {
  let s = seed, c = 2000;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: n }, (_, i) => {
    const o = c;
    c = o + (rnd() - 0.5) * 4 + Math.sin(i / 60) * 0.5;
    return { t: T0 + i * M5, o, c, h: Math.max(o, c) + rnd() * 1.5, l: Math.min(o, c) - rnd() * 1.5, v: 50 + rnd() * 200 };
  });
}
const bar = (i: number, o: number, h: number, l: number, c: number, v = 1): Bar => ({ t: T0 + i * M5, o, h, l, c, v });
const W = walk(3000);

describe('bar tools', () => {
  it('builds higher candles and counts them once closed', () => {
    const { candles, done } = htfCandles(walk(30).slice(3), M5, H1);
    expect(candles.map((k) => [k.from, k.to, k.cut])).toEqual([[0, 8, true], [9, 20, false], [21, 26, false]]);
    expect([done[7], done[8], done[19], done[20], done[26]]).toEqual([0, 1, 1, 2, 2]);
  });
  it('follows a trade from the next bar, stop first', () => {
    const b = [bar(0, 10, 99, 1, 10), bar(1, 10, 11, 9.5, 10.5), bar(2, 10, 13, 8, 12)];
    expect(followTrade(b, 0, 1, 10, 9, 12)).toEqual({ exitI: 2, win: false, r: -1 });
    expect(followTrade(b, 0, 1, 10, 7, 12)).toMatchObject({ exitI: 2, win: true });
    expect(followTrade(b, 0, 1, 10, 9, 12, 1)).toEqual({ exitI: 1, win: true, r: 0.5, timed: true });
    expect(followTrade(b, 0, -1, 10, 20, 1)).toEqual({});
  });
});

describe('no repainting', () => {
  /** Signals found on the first n bars must be the same ones the full history shows. */
  const check = (find: (b: Bar[]) => unknown[], data = W) => {
    const all = find(data);
    expect(all.length).toBeGreaterThan(2);
    for (const n of [1100, 1777, 2501]) {
      const part = find(data.slice(0, n));
      expect(part).toEqual(all.slice(0, part.length));
    }
  };
  it('Quantum Flow', () => check((b) => runQfScanner(b, QF_DEFAULTS, M5).trades.map((t) => [t.i, t.dir, t.strength, t.stop])));
  it('CRT Blueprint', () => check((b) => runCrtBlueprint(b, CRTB_DEFAULTS, M5).trades.map((t) => [t.i, t.dir, t.stop, t.tp2])));
  it('Neural Kernel', () => check((b) => runNeuralKernel(b, NK_DEFAULTS).trades.map((t) => [t.i, t.dir, t.stop])));
  it('Prime', () => check((b) => runPrime(b, { ...PRIME_DEFAULTS, slow: 80 }).trades.map((t) => [t.i, t.dir, t.stop])));
  it('Pro Scalper', () => check((b) => runProScalper(b, PS_DEFAULTS).trades.map((t) => [t.i, t.dir, t.stop])));
  it('Pro Scalper reversals', () => check((b) => runProScalper(b, PS_DEFAULTS).revs));
  it('Structure OS', () => check((b) => runStructureOs(b).swing));
  it('Structure OS internal', () => check((b) => runStructureOs(b).inner, walk(12_000)));
  it('Structure Edge', () => check((b) => runStructureEdge(b, { ...SE_DEFAULTS, minStrength: 0, minScore: 0 }, M5).trades.map((t) => [t.i, t.dir, t.score, t.stop])));
  it('Structure Edge continuations', () => check((b) => runStructureEdge(b, SE_DEFAULTS, M5).cont));
  const FAST = { useBias: false, useGap: false };
  it.each<[string, (b: Bar[]) => unknown[]]>([
    ['Precision Pulse', (b) => runPrecisionPulse(b, { ...PP_DEFAULTS, useVol: false }).trades.map((t) => [t.i, t.dir, t.stop, t.target])],
    ['Directional Dots', (b) => runDirectionalDots(b, { ...DD_DEFAULTS, slow: 80 }).trades.map((t) => [t.i, t.dir, t.stop, t.target])],
    ['RECOIL', (b) => runRecoil(b, RECOIL_DEFAULTS, b.map(() => 20)).trades.map((t) => [t.i, t.dir, t.stop, t.target])],
    ['SMC Suite breaks', (b) => runSmcSuite(b, { ...SMC_DEFAULTS, swing: 20 }).swing],
    ['SMC Suite gaps', (b) => runSmcSuite(b, SMC_DEFAULTS).gaps.map((z) => [z.i, z.dir, z.top, z.bot])],
    ['SMC Suite sweeps', (b) => runSmcSuite(b, { ...SMC_DEFAULTS, swing: 10 }).sweeps],
    ['SMC Sniper 1', (b) => runSmcSniper(b, { ...SNIPER_DEFAULTS, ...FAST }, [], b.map(() => true), dayLevels(b, 'utc')).trades.map((t) => [t.i, t.dir, t.stop, t.target])],
    ['SMC Sniper 2', (b) => runSmcSniper(b, { ...SNIPER_DEFAULTS, ...FAST, model: 'mss' }, [], b.map(() => true), dayLevels(b, 'utc')).trades.map((t) => [t.i, t.dir, t.stop, t.target])],
    ['SMC Sniper 3', (b) => runSmcSniper(b, { ...SNIPER_DEFAULTS, ...FAST, model: 'cisd', tp: 'day' }, [], b.map(() => true), dayLevels(b, 'utc')).trades.map((t) => [t.i, t.dir, t.stop, t.target])],
    ['Five Forces swings', (b) => runForcesPanel(b, FP_DEFAULTS).swings],
    ['Five Forces Score', (b) => runForcesSignals(b, { ...FC_DEFAULTS, rel: 1 }).trades.map((t) => [t.i, t.dir, t.stop, t.target])],
    ['IB 25/75', (b) => runIbQuarter(b, IB_DEFAULTS, b.map((_, i) => (Math.floor(i / 288) % 2 ? 1 : -1)), 'utc').trades.map((t) => [t.i, t.dir, t.stop, t.target])],
    ['Supply Demand Zones', (b) => runSupplyDemand(b, SD_DEFAULTS).tests.map((z) => [z.i, z.dir, z.top, z.bot, z.tested])],
    ['OTE Sweep Reversal', (b) => runOteSweep(b, { ...OTE_DEFAULTS, wick: 20 }, newestGap(b, M5)).orders.map((o) => [o.i, o.dir, o.entry, o.stop, o.target])],
  ])('%s', (_, find) => check(find));
  it('Confluence Suite', () => check((b) => runConfluenceSuite(b, CS_DEFAULTS).trades.map((t) => [t.i, t.dir, t.stop, t.target])));
  it('Volume Drift', () => check((b) => runVolumeDrift(b, VD_DEFAULTS).trades.map((t) => [t.i, t.dir, t.stop, t.target])));
  it('iFVG Ultimate+', () => check((b) => runIfvgUltimate(b, { ...IFVG_DEFAULTS, sens: 'Sensitive', window: 15, ahead: 30 }).models.map((t) => [t.i, t.dir, t.stop, t.grade])));
  it('QuantORB', () => check((b) => runQuantOrb(b, { ...ORB_DEFAULTS, min: 0 }).trades.map((t) => [t.i, t.dir, t.stop, t.target])));
  it('VWAP Deviation', () => check((b) => runVwapDeviation(b, { ...VDEV_DEFAULTS, dev: 0.3 }).trades.map((t) => [t.i, t.dir, t.stop, t.target])));
  const flat = (b: Bar[]) => b.map(() => 0 as const);
  it('TradeAxis DOL', () => check((b) => runTradeAxisDol(b, TA_DEFAULTS, flat(b), dayLevels(b, 'utc'), M5).dols.map((d) => [d.from, d.p]).slice(0, -1)));
  it('DOL Scoring', () => check((b) => runDolScoring(b, DS_DEFAULTS, flat(b), dayLevels(b, 'utc')).dols.map((d) => [d.from, d.level.p]).slice(0, -1)));
  it('Heavy Absorption', () => check((b) => runHeavyAbsorption(b.filter((_, i) => i % 5 === 0), 5 * M5, b, { ...HA_DEFAULTS, devs: 1 })));
});

describe('Quantum Flow Scanner', () => {
  it('detects EMA crosses on the right side of the midline and scores 25 to 92', () => {
    const r = runQfScanner(W, QF_DEFAULTS, M5);
    const f = ema(W.map((x) => x.c), 9), s = ema(W.map((x) => x.c), 21), m = ema(W.map((x) => (x.h + x.l + x.c) / 3), 21);
    const want = W.flatMap((x, i) => (i && f[i] > s[i] && f[i - 1] <= s[i - 1] && x.c > m[i] ? [[i, 1]] : i && f[i] < s[i] && f[i - 1] >= s[i - 1] && x.c < m[i] ? [[i, -1]] : []));
    expect(r.trades.map((t) => [t.i, t.dir])).toEqual(want);
    for (const t of r.trades) {
      expect(t.strength).toBeGreaterThanOrEqual(25);
      expect(t.strength).toBeLessThanOrEqual(92);
      expect([t.stop, t.target]).toEqual([t.entry - t.dir * 10, t.entry + t.dir * 20]);
      if (t.r !== undefined) expect(t.r === -1 || Math.abs(t.r - 2) < 1e-9).toBe(true);
    }
  });
  it('picks the higher timeframe as the script does', () => {
    expect([1_000, 60_000, M5, 2 * H1, 24 * H1].map((x) => qfHtf(x))).toEqual([M5, 240_000, 1_200_000, 4 * H1, 7 * 24 * H1]);
  });
});

describe('Heavy Absorption', () => {
  const p = { lookback: 10, devs: 2, minVol: 0 };
  const slices = Array.from({ length: 60 }, (_, i) => ({ t: T0 + i * 60_000, o: 10, c: i % 2 ? 11 : 9, v: i % 2 ? 10 : 12 }));
  const bars = Array.from({ length: 12 }, (_, i) => ({ t: T0 + i * M5, o: 10, c: 10, v: 0 }));
  it('adds up the heavy slices per side and marks the largest one', () => {
    const s = slices.map((x) => ({ ...x }));
    s[56] = { ...s[56], c: 12, v: 100 };
    s[57] = { ...s[57], c: 13, v: 150 };
    s[58] = { ...s[58], c: 8, v: 60 };
    const m = runHeavyAbsorption(bars, M5, s, p);
    expect(m.map((q) => [q.i, q.dir, q.vol, q.price])).toEqual([[11, 1, 250, 13], [11, -1, 60, 8]]);
    expect(m[1].size).toBeCloseTo(Math.sqrt(60 / 250));
    expect(runHeavyAbsorption(bars, M5, s, { ...p, minVol: 100 })).toHaveLength(1);
  });
  it('moves prices of another market onto the chart', () => {
    const s = slices.map((x, i) => (i === 57 ? { ...x, c: 13, v: 150 } : x));
    // Last slice of the bar closed at 11, the chart's bar at 10.
    expect(runHeavyAbsorption(bars, M5, s, p, true)[0].price).toBe(12);
  });
});

describe('Orochi Levels', () => {
  it('finds POC and value area by hand', () => {
    const { levels } = orochiProfile([bar(0, 100, 100.5, 100, 100, 10), bar(1, 101, 101.5, 101, 101, 50), bar(2, 102, 102.5, 102, 102, 30), bar(3, 103, 103.5, 103, 103, 10)], OROCHI_DEFAULTS);
    expect(levels).toEqual({ poc: 101.5, vah: 103, val: 101 });
  });
  it('keeps a POC naked until price trades through it, and restarts the VWAP daily', () => {
    const D = 288;
    const flat = (i: number, p: number) => bar(i, p, p + 0.4, p, p, 1);
    const b = Array.from({ length: 4 * D }, (_, i) => flat(i, i < D ? 100 : i < 2 * D ? 110 : i < 3 * D ? 120 : i < 3 * D + 50 ? 130 : 115));
    b[3 * D + 50].h = 131;
    const r = runOrochi(b, OROCHI_DEFAULTS, 'utc');
    expect(r.days).toHaveLength(3);
    expect(r.naked.map((q) => [q.p, q.hit])).toEqual([[110.5, undefined], [120.5, 3 * D + 50]]);
    expect(r.vwap[D - 1]).toBeNaN();
    expect(r.vwap[2 * D]).toBeCloseTo(120 + 0.4 / 3);
    expect(runOrochi(b, { ...OROCHI_DEFAULTS, maxNaked: 1 }, 'utc').naked).toHaveLength(1);
  });
  it('survives a bin far too small and a market without volume', () => {
    expect(orochiProfile(W, { ...OROCHI_DEFAULTS, bin: 1e-6 }).bin).toBeGreaterThan(1e-3);
    expect(runOrochi(W.map((x) => ({ ...x, v: 0 })), OROCHI_DEFAULTS, 'cme').naked).toEqual([]);
  });
});

describe('CRT Blueprint', () => {
  it('enters on the close after a sweep, stop at its extreme', () => {
    const b = Array.from({ length: 24 }, (_, i) => bar(i, 100, 102, 98, 100));
    b[14] = bar(14, 100, 101, 97, 99);
    b[15] = bar(15, 99, 100, 98.5, 99);
    b[17] = bar(17, 100, 101.5, 99, 101.4);
    b[19] = bar(19, 101, 103.5, 100, 103);
    const r = runCrtBlueprint(b, CRTB_DEFAULTS, M5);
    expect(r.ranges).toEqual([{ from: 12, to: 23, hi: 102, lo: 98 }]);
    expect(r.trades[0]).toMatchObject({ sweep: 14, i: 15, dir: 1, entry: 99, stop: 97, tp1: 101, tp2: 103, hit1: true, exitI: 19, r: 2 });
    expect(runCrtBlueprint(b, { ...CRTB_DEFAULTS, htf: M5 }, M5)).toEqual({ ranges: [], trades: [] });
  });
});

describe('Neural Kernel Bands', () => {
  it('matches the kernel formulas', () => {
    expect(kernelWeight(8, 8, 'Gaussian')).toBeCloseTo(Math.exp(-0.5));
    expect([kernelWeight(4, 8, 'Epanechnikov'), kernelWeight(8, 8, 'Epanechnikov')]).toEqual([0.75, 0]);
    expect(kernelWeight(4, 8, 'Tricube')).toBeCloseTo((1 - 0.125) ** 3);
  });
  it('averages, bands and flips as the script', () => {
    const p = { ...NK_DEFAULTS, atrFactor: 0 };
    const r = runNeuralKernel(W, p);
    let w = 0, s = 0;
    for (let k = 0; k < 50; k++) {
      const q = Math.exp(-(k * k) / 128);
      w += q;
      s += q * W[1000 - k].c;
    }
    expect(r.mid[1000]).toBeCloseTo(s / w, 9);
    const band = ema(stdev(W.map((x, i) => x.c - r.mid[i]), 100), 20);
    expect(r.upper[1000] - r.mid[1000]).toBeCloseTo(2 * band[1000], 9);
    expect(r.jumps).toEqual([]);
    r.trades.forEach((t, k) => {
      expect((W[t.i].c - (t.dir === 1 ? r.upper : r.lower)[t.i]) * t.dir).toBeGreaterThan(0);
      if (k) expect(t.dir).toBe(-r.trades[k - 1].dir);
    });
    r.divs.forEach((d, k) => k && expect(d.i - r.divs[k - 1].i).toBeGreaterThan(p.divCool));
  });
});

describe('Prime Indicator', () => {
  const p = { ...PRIME_DEFAULTS, slow: 80 };
  it('holds one position until its exit signal', () => {
    const r = runPrime(W, p);
    r.trades.forEach((t, k) => {
      expect(r.relVol[t.i]).toBeGreaterThanOrEqual(1.1);
      expect((r.fast[t.i] - r.mid[t.i]) * t.dir).toBeGreaterThan(0);
      if (k) expect(r.trades[k - 1].out).toBeLessThanOrEqual(t.i);
      if (t.out !== undefined && t.exitI !== undefined) expect(t.exitI).toBeLessThanOrEqual(t.out);
      if (t.timed) expect(t.exitI).toBe(t.out);
    });
  });
  it('gives nothing without volume unless the filter is off', () => {
    const flat = W.map((x) => ({ ...x, v: 300 }));
    expect(runPrime(flat, p).trades).toEqual([]);
    expect(runPrime(flat, { ...p, volMin: 1 }).trades.length).toBeGreaterThan(0);
  });
  it('reads the trend of a timeframe', () => {
    const up = Array.from({ length: 300 }, (_, i) => i);
    expect([primeTrend(up, p), primeTrend(up.map((x) => -x), p), primeTrend(up.slice(0, 50), p)]).toEqual([1, -1, undefined]);
  });
});

describe('Pro Scalper', () => {
  const r = runProScalper(W, PS_DEFAULTS);
  it('alternates B and S, with the stop on the right side', () => {
    r.trades.forEach((t, k) => {
      if (k) expect(t.dir).toBe(-r.trades[k - 1].dir);
      expect((t.entry - t.stop) * t.dir).toBeGreaterThan(0);
      if (t.tpI !== undefined) {
        expect((t.dir === 1 ? W[t.tpI].h - r.upper[t.tpI] : r.lower[t.tpI] - W[t.tpI].l)).toBeGreaterThanOrEqual(0);
        expect(t.exitI).toBeLessThanOrEqual(t.tpI);
      }
    });
  });
  it('one reversal per touch, and a plain average without volume', () => {
    r.revs.forEach((q, k) => {
      const prev = r.revs.slice(0, k).reverse().find((z) => z.dir === q.dir);
      const touched = W.slice(prev?.i ?? 0, q.i).some((x, j) => (q.dir === 1 ? x.l <= r.lower[(prev?.i ?? 0) + j] : x.h >= r.upper[(prev?.i ?? 0) + j]));
      expect(touched).toBe(true);
    });
    const none = runProScalper(W.map((x) => ({ ...x, v: 0 })), PS_DEFAULTS), flat = runProScalper(W.map((x) => ({ ...x, v: 300 })), PS_DEFAULTS);
    expect(none.mid[500]).toBeCloseTo(W.slice(481, 501).reduce((a, x) => a + x.c, 0) / 20, 9);
    expect(none.mid[500]).toBeCloseTo(flat.mid[500], 9);
  });
});

describe('Structure OS', () => {
  /** Closes only; each bar spans 0.4 around its close. */
  const path = (...c: number[]) => c.map((x, i) => bar(i, x, x + 0.2, x - 0.2, x));
  it('confirms a swing after three closes against it, then BOS and CHoCH', () => {
    const b = path(10, 11, 12, 11, 10, 9, 10, 11, 12, 13, 14, 13, 12, 11, 8);
    const r = runStructureOs(b);
    expect(r.pivots).toEqual([{ i: 2, p: 12.2, kind: 'HH' }, { i: 5, p: 8.8, kind: 'LL' }, { i: 10, p: 14.2, kind: 'HH' }]);
    expect(r.swing).toEqual([{ i: 9, p: 12.2, dir: 1, choch: true }, { i: 14, p: 8.8, dir: -1, choch: true }]);
    expect(r.range.hi).toEqual({ i: 10, p: 14.2, sure: true });
    expect(r.range.lo).toEqual({ i: 14, p: 7.8, sure: false });
    expect(r.trend[14]).toBe(-1);
  });
  it('reads the bias of closed days and weeks only', () => {
    const D = 86_400_000;
    const day = (k: number, h: number, l: number, c: number): Bar => ({ t: T0 + k * D, o: c, h, l, c, v: 1 }); // T0 is a Monday
    const d = [day(0, 10, 5, 8), day(1, 12, 6, 9), day(2, 13, 7, 14)];
    expect(sosBias(d, false, T0 + 2 * D)).toBe('Bear Sweep');
    expect(sosBias(d, false, T0 + 3 * D)).toBe('Bullish');
    const w = Array.from({ length: 21 }, (_, k) => day(k, 10 + Math.floor(k / 7), 5, k < 7 ? 8 : 10.5));
    expect(sosBias(w, true, T0 + 14 * D)).toBe('Bullish');
    expect(sosBias(w.slice(0, 7), true, T0 + 7 * D)).toBeUndefined();
  });
  it('counts closes beyond the pivot as stages', () => {
    const up = path(1, 2, 3, 4, 3, 2, 1, 5, 6);
    expect(sosStage(up.slice(0, 7))).toEqual({ trend: 0, stage: 'Forming' });
    expect(sosStage(up)).toEqual({ trend: 1, stage: 'Confirmed Shift' });
  });
  it('boxes sessions in New York time, across midnight', () => {
    const s = sosSessions(W, '2000-0500', false);
    // June: New York is UTC-4, so 20:00 to 05:00 is 00:00 to 09:00 UTC.
    expect(s[0]).toMatchObject({ from: 0, to: 107 });
    expect(s[0].hi).toBe(Math.max(...W.slice(0, 108).map((x) => x.h)));
    expect(sosSessions(W, '0800-1700', true).every((q) => q.from >= 7 * 288 - 36)).toBe(true);
  });
});

describe('Structure Edge', () => {
  it('finds pivots, the last of equal ones', () => {
    expect([pivotAt([1, 2, 3, 2, 1], 4, 2, 1), pivotAt([3, 2, 1, 2, 3], 4, 2, -1), pivotAt([1, 3, 3, 2, 1], 4, 2, 1), pivotAt([1, 2, 3, 3, 1], 4, 2, 1)]).toEqual([3, 1, 3, NaN]);
  });
  const r = runStructureEdge(W, SE_DEFAULTS, M5);
  it('turns structure in alternation and only signals on a turn that passes', () => {
    r.chochs.forEach((q, k) => k && expect(q.dir).toBe(-r.chochs[k - 1].dir));
    const turns = new Set(r.chochs.map((q) => q.i));
    for (const t of r.trades) {
      expect(turns.has(t.i)).toBe(true);
      expect(t.score).toBeGreaterThanOrEqual(5);
      expect(t.score).toBeLessThanOrEqual(10);
      const next = r.chochs.find((q) => q.i > t.i);
      if (next && t.exitI !== undefined) expect(t.exitI).toBeLessThanOrEqual(next.i);
    }
    const loose = runStructureEdge(W, { ...SE_DEFAULTS, minScore: 0, minStrength: 0, useHtf: false }, M5);
    expect(loose.trades).toHaveLength(loose.chochs.length);
  });
  it('keeps order blocks until a close goes through them, a few per side', () => {
    for (const q of r.blocks) {
      const made = r.chochs.find((x) => x.i === q.to - 40)!;
      expect(W.slice(made.i).every((x) => (q.dir === 1 ? x.c >= q.lo : x.c <= q.hi))).toBe(true);
      expect((W[q.from].c - W[q.from].o) * q.dir).toBeLessThan(0);
    }
    expect(runStructureEdge(W, { ...SE_DEFAULTS, obMax: 1 }, M5).blocks.length).toBeLessThanOrEqual(2);
  });
  it('without a target it ends at the stop or the next turn', () => {
    const q = runStructureEdge(W, { ...SE_DEFAULTS, minScore: 0, minStrength: 0, useHtf: false, rr: 0 }, M5).trades.filter((t) => t.exitI !== undefined);
    expect(q.length).toBeGreaterThan(3);
    expect(q.every((t) => t.target === undefined && (t.r === -1 || t.timed))).toBe(true);
  });
});

describe('Volume Drift', () => {
  const r = runVolumeDrift(W, VD_DEFAULTS);
  it('takes one trade at a time, stop at the swing, target in R', () => {
    expect(r.trades.length).toBeGreaterThan(3);
    r.trades.forEach((t, k) => {
      if (k) expect(t.i).toBeGreaterThan(r.trades[k - 1].exitI!);
      const w = W.slice(t.i - 9, t.i + 1);
      expect(t.stop).toBe(t.dir === 1 ? Math.min(...w.map((x) => x.l)) : Math.max(...w.map((x) => x.h)));
      expect(t.target).toBeCloseTo(t.entry + 2 * (t.entry - t.stop), 9);
      expect((t.entry - r.trail[t.i]) * t.dir).toBeGreaterThan(0);
    });
  });
  it('finds the best of 144 supertrends', () => {
    const o = vdOptimize(W, 8, 3, 1, 0.5, 5)!;
    expect(o.total).toBeGreaterThanOrEqual(5);
    expect((o.period - 8) % 3).toBe(0);
    expect(vdOptimize(W, 8, 3, 1, 0.5, 1e6)).toBeUndefined();
  });
  it('reads a timeframe', () => {
    const up = Array.from({ length: 80 }, (_, i) => bar(i, i, i + 1, i - 1, i + 0.5));
    expect(vdTrend(up)).toEqual({ up: true, strength: 'High', trending: true });
    expect(vdTrend(up.slice(0, 40))).toBeUndefined();
  });
});

describe('iFVG Ultimate+', () => {
  // Swing high at bar 25, swept at 32, bearish gap at 34 (32's low over 34's high), inversion at 36.
  const b = Array.from({ length: 45 }, (_, i) => bar(i, 100, 100.5, 99.5, 100));
  b[25] = bar(25, 100, 102, 99.5, 100);
  b[32] = bar(32, 100, 103, 99.5, 100);
  b[33] = bar(33, 100, 100, 96, 96);
  b[34] = bar(34, 96, 97, 95.5, 96);
  b[35] = bar(35, 96, 97, 95.5, 96);
  b[36] = bar(36, 96, 101, 96, 101);
  for (let i = 37; i < 45; i++) b[i] = bar(i, 101, 101.5, 100.5, 101);
  it('finds sweep, gap and inversion', () => {
    const r = runIfvgUltimate(b, IFVG_DEFAULTS);
    expect(r.sweeps[0]).toEqual({ i: 32, dir: -1 });
    expect(r.zones[0]).toEqual({ i: 34, gap: -1, top: 99.5, bot: 97 });
    expect(r.models[0]).toMatchObject({ i: 36, dir: 1, entry: 101 });
    expect(r.models[0].stop).toBeLessThan(97);
    expect(r.models[0].be - 101).toBeCloseTo(101 - r.models[0].stop, 9);
    expect(runIfvgUltimate(b.map((x, i) => (i === 36 ? b[35] : i > 36 ? bar(i, 96, 97, 95.5, 96) : x)), { ...IFVG_DEFAULTS, window: 6 }).pending).toEqual([]);
  });
  it('ends a trade when the model turns invalid', () => {
    const r = runIfvgUltimate(b.map((x, i) => (i === 40 ? bar(40, 101, 101, 96.6, 96.9) : x)), { ...IFVG_DEFAULTS, buffer: 2 });
    expect(r.models[0]).toMatchObject({ bad: 40, exitI: 40, timed: true });
  });
});

describe('QuantORB', () => {
  // T0 is midnight UTC in June: 09:30 New York = 13:30 UTC = bar 162.
  const day = (over: Record<number, Bar>) => Array.from({ length: 288 }, (_, i) => over[i] ?? bar(i, 100, 104, 96, 100));
  const range = { 162: bar(162, 100, 110, 95, 100), 163: bar(163, 100, 106, 90, 100), 164: bar(164, 100, 105, 95, 100) };
  const run = (over: Record<number, Bar>, p = {}) => runQuantOrb(day({ ...range, ...over }), { ...ORB_DEFAULTS, ...p });
  it('builds the range and enters on a close beyond it', () => {
    const r = run({ 165: bar(165, 100, 112, 99, 111), 166: bar(166, 112, 154, 111.5, 153) });
    expect(r.days[0]).toMatchObject({ from: 165, hi: 110, lo: 90, ok: true, trades: 1 });
    expect(r.trades[0]).toMatchObject({ i: 165, dir: 1, entry: 111, stop: 90, target: 153, exitI: 166, how: 'target', r: 2 });
  });
  it('moves to break-even, stops, and goes flat', () => {
    expect(run({ 165: bar(165, 100, 112, 99, 111), 166: bar(166, 112, 133, 112, 130), 167: bar(167, 130, 130, 110, 112) }).trades[0]).toMatchObject({ how: 'break-even', exitI: 167, r: 0 });
    expect(run({ 165: bar(165, 100, 112, 99, 111), 166: bar(166, 111, 160, 89, 111) }).trades[0]).toMatchObject({ how: 'stop', r: -1 });
    const hold = Object.fromEntries(Array.from({ length: 100 }, (_, k) => [166 + k, bar(166 + k, 111, 112, 109, 111)]));
    expect(run({ 165: bar(165, 100, 112, 99, 111), ...hold }).trades[0]).toMatchObject({ how: 'flatten', exitI: 239 });
    expect(run({ 165: bar(165, 100, 112, 99, 111) }, { preset: 'V3.1' }).trades[0]).toMatchObject({ stop: 95, target: 135 });
  });
  it('respects the size limits, the cutoff and the daily limit', () => {
    expect(run({ 165: bar(165, 100, 112, 99, 111) }, { max: 15 }).trades).toEqual([]);
    expect(run({ 200: bar(200, 100, 112, 99, 111) }).trades).toEqual([]);
    const again = { 165: bar(165, 100, 112, 99, 111), 166: bar(166, 111, 111, 85, 100), 167: bar(167, 100, 112, 99, 111), 168: bar(168, 111, 111, 85, 100), 169: bar(169, 100, 112, 99, 111) };
    expect(run(again).trades.map((t) => t.i)).toEqual([165, 167]);
  });
});

describe('VWAP Deviation', () => {
  it('starts at 09:30 New York, signals once per excursion and aims for the VWAP', () => {
    const b = Array.from({ length: 288 }, (_, i) => bar(i, 100, 100, 100, 100));
    for (const i of [180, 181, 190]) b[i] = bar(i, 96, 96, 96, 96);
    const r = runVwapDeviation(b, VDEV_DEFAULTS);
    expect(r.starts).toEqual([162]);
    expect(r.vwap[161]).toBeNaN();
    expect(r.trades.map((t) => [t.i, t.dir])).toEqual([[180, 1], [190, 1]]);
    expect(r.trades[0].target).toBeCloseTo((18 * 100 + 96) / 19, 9);
    expect(r.trades[0].win).toBe(true);
    expect(r.trades[0].exitI).toBe(182);
  });
});

describe('Confluence Suite', () => {
  const r = runConfluenceSuite(W, CS_DEFAULTS);
  it('signals with the trend and ends a trade at the next opposite signal', () => {
    for (const t of r.trades) {
      expect(r.up[t.i]).toBe(t.dir === 1);
      expect(t.target - t.entry).toBeCloseTo(2 * (t.entry - t.stop), 9);
      const next = r.trades.find((q) => q.i > t.i && q.dir !== t.dir);
      if (next) expect(t.exitI).toBeLessThanOrEqual(next.i);
    }
    expect(r.flips.length).toBeGreaterThan(10);
  });
  it('counts the steps that agree, and starts only once they exist', () => {
    const up = runConfluenceSuite(Array.from({ length: 120 }, (_, i) => bar(i, i, i + 1, i - 1, i + 0.5)), CS_DEFAULTS);
    expect([up.agree[119], up.regime[119], up.up[119]]).toEqual([100, 1, true]);
    expect([up.agree[30], up.flips.length]).toEqual([NaN, 0]);
  });
  it('colours candles by mode', () => {
    const kinds = (candles: 'Off' | 'Volume' | 'Momentum') => new Set(runConfluenceSuite(W.map((x, i) => ({ ...x, v: i % 25 ? 1 : 9 })), { ...CS_DEFAULTS, candles }).paint);
    expect(kinds('Off')).toEqual(new Set([undefined]));
    expect(kinds('Volume')).toEqual(new Set([undefined, 'volUp', 'volDown']));
    expect(kinds('Momentum')).toEqual(new Set([undefined, 'hot', 'cold']));
  });
});

/** Quiet bars at 100 with the given ones in between. */
const quiet = (n: number, over: Record<number, [number, number, number, number]>) => Array.from({ length: n }, (_, i) => (over[i] ? bar(i, ...over[i]) : bar(i, 100, 101, 99, 100)));

describe('Precision Pulse', () => {
  it('keeps the cooldown and needs the volume', () => {
    const r = runPrecisionPulse(W.map((x, i) => ({ ...x, v: i % 3 ? 1 : 4 })), PP_DEFAULTS);
    expect(r.trades.length).toBeGreaterThan(10);
    r.trades.forEach((t, k) => {
      if (k) expect(t.i - r.trades[k - 1].i).toBeGreaterThan(5);
      expect([r.slope[t.i], r.score[t.i], r.relVol[t.i] >= 1.1]).toEqual([t.dir, 4, true]);
    });
    expect(runPrecisionPulse(W.map((x) => ({ ...x, v: 1 })), PP_DEFAULTS).trades).toEqual([]);
  });
});

describe('Directional Dots', () => {
  it('alternates and follows the EMA stack', () => {
    const r = runDirectionalDots(W, DD_DEFAULTS);
    r.trades.forEach((t, k) => {
      expect(r.stack[t.i]).toBe(t.dir);
      if (k) expect(t.dir).toBe(-r.trades[k - 1].dir);
    });
    for (const q of r.sweeps) expect(q.dir === 1 ? W[q.i].c > W[q.i].l : W[q.i].c < W[q.i].h).toBe(true);
  });
});

describe('RECOIL', () => {
  // Bar 162 = 09:30 New York. Swing low 95 at bar 170, swept at 180, strong close back at 181.
  const b = (over = {}) => quiet(288, { 170: [100, 101, 95, 100], 180: [97, 98, 94, 94.5], 181: [94.5, 100, 94.5, 99.9], ...over });
  it('enters on the strong close back, with its levels', () => {
    const r = runRecoil(b(), RECOIL_DEFAULTS, b().map(() => 40));
    const t = r.trades[0];
    expect(r.armed[0]).toEqual({ i: 180, dir: 1 });
    expect(t).toMatchObject({ i: 181, dir: 1, entry: 99.9, scale: 100.9, goal: 110, runner: 120, target: 110 });
    expect(t.stop).toBeLessThan(94);
    expect(t.hits.scale).toBe(182);
    expect(runRecoil(b(), { ...RECOIL_DEFAULTS, exit: 'runner' }, b().map(() => 40)).trades[0].target).toBe(120);
  });
  it('falls back to 2R and 3R, and stays out of hours', () => {
    const t = runRecoil(b(), RECOIL_DEFAULTS, b().map(() => NaN)).trades[0];
    expect(t.goal - t.entry).toBeCloseTo(2 * (t.entry - t.stop), 9);
    expect(t.runner - t.entry).toBeCloseTo(3 * (t.entry - t.stop), 9);
    expect(runRecoil(b(), { ...RECOIL_DEFAULTS, hours: '1400-1600' }, b().map(() => 40)).trades).toEqual([]);
  });
});

describe('SMC Suite', () => {
  const r = runSmcSuite(W, { ...SMC_DEFAULTS, swing: 10 });
  it('breaks, blocks and gaps follow their rules', () => {
    r.swing.forEach((q, k) => {
      expect((W[q.i].c - q.p) * q.dir).toBeGreaterThan(0);
      expect(q.choch).toBe(k > 0 && r.swing[k - 1].dir !== q.dir);
    });
    for (const z of r.blocks) expect((W[z.from].c - W[z.from].o) * z.dir).toBeLessThan(0);
    for (const dir of [1, -1]) expect(r.blocks.filter((z) => z.dir === dir && z.end === undefined).length).toBeLessThanOrEqual(6);
    for (const z of r.gaps) if (z.end !== undefined) expect(z.dir === 1 ? W[z.end].c <= z.bot : W[z.end].c >= z.top).toBe(true);
    for (const q of r.bpr) expect(q.top).toBeGreaterThan(q.bot);
    expect(r.bpr.length).toBeGreaterThan(0);
    expect(r.equal.length).toBeGreaterThan(0);
    expect(r.pd!.hi).toBeGreaterThan(r.pd!.lo);
  });
  it('finds the last whole month and quarter', () => {
    const days = Array.from({ length: 200 }, (_, i) => ({ t: Date.UTC(2026, 0, 1 + i), o: i, h: i + 1, l: i - 1, c: i, v: 1 }));
    const now = Date.UTC(2026, 6, 10);
    expect(lastMonths(days, 1, now)).toEqual({ from: Date.UTC(2026, 6, 1), hi: 181, lo: 150 });
    expect(lastMonths(days, 3, now)).toEqual({ from: Date.UTC(2026, 6, 1), hi: 181, lo: 89 });
    expect(lastMonths(days.slice(120), 3, now)).toBeUndefined();
  });
});

describe('SMC Sniper Pro', () => {
  const days = dayLevels(W, 'utc'), yes = W.map(() => true);
  it('puts the stop beyond the sweep and obeys the filters', () => {
    const p = { ...SNIPER_DEFAULTS, model: 'cisd' as const };
    const up = [1, 1, -1].map((v) => W.map(() => v));
    const r = runSmcSniper(W, p, up, yes, days);
    expect(r.trades.length).toBeGreaterThan(5);
    for (const t of r.trades) {
      const s = r.sweeps.filter((q) => q.i <= t.i).pop()!;
      expect([t.dir, s.dir]).toEqual([1, 1]);
      expect(t.stop).toBeLessThan(W[s.i].l);
      expect(t.target - t.entry).toBeCloseTo(2 * (t.entry - t.stop), 9);
    }
    expect(runSmcSniper(W, p, up, W.map(() => false), days).trades).toEqual([]);
  });
  it('calls a gap fresh for one candle, one candle later', () => {
    const b = [bar(0, 10, 11, 9, 10), bar(1, 10, 15, 10, 15), bar(2, 15, 16, 12, 15), bar(3, 15, 16, 14, 15), bar(4, 15, 16, 14, 15)];
    expect(freshGap(b)).toEqual([false, false, false, true, false]);
  });
});

describe('Five Forces', () => {
  it('scores five parts and re-arms near zero', () => {
    const r = runForcesSignals(W.map((x, i) => ({ ...x, v: i % 4 ? 1 : 4 })), FC_DEFAULTS);
    expect(r.trades.length).toBeGreaterThan(5);
    r.trades.forEach((t, k) => {
      expect(r.volume[t.i]).toBe(true);
      expect(r.parts[t.i].filter((x) => x === t.dir).length).toBeGreaterThanOrEqual(2);
      const q = r.trades[k - 1];
      if (q?.dir === t.dir) expect(r.net.slice(q.i, t.i).some((n) => Math.abs(n) <= 1)).toBe(true);
    });
  });
  it('panel: new extremes and the band', () => {
    const r = runForcesPanel(W, FP_DEFAULTS);
    for (const q of r.swings.slice(0, 200)) if (q.i > 3) expect(q.p).toBe(q.dir === 1 ? Math.max(...W.slice(q.i - 3, q.i + 1).map((x) => x.h)) : Math.min(...W.slice(q.i - 3, q.i + 1).map((x) => x.l)));
    expect(r.hi[500]).toBe(Math.max(...W.slice(451, 501).map((x) => x.h)));
  });
});

describe('IB 25/75', () => {
  // 09:30 to 10:30 New York = bars 162 to 173: range 90 to 110, lines at 95 and 105.
  const b = (over = {}) => quiet(288, { 165: [100, 110, 90, 100], 180: [100, 100, 94, 94], 181: [94, 97, 94, 96], ...over });
  const run = (x: Bar[], dir: number) => runIbQuarter(x, IB_DEFAULTS, x.map(() => dir), 'utc');
  it('goes long through the 25 % line in an up trend, once', () => {
    const r = run(b({ 185: [96, 96, 94, 94], 186: [94, 97, 94, 96] }), 1);
    expect(r.days).toEqual([{ from: 174, to: 287, hi: 110, lo: 90 }]);
    expect(r.trades.map((t) => [t.i, t.dir, t.entry, t.stop, t.target])).toEqual([[181, 1, 96, 90, 108]]);
    expect(run(b(), -1).trades).toEqual([]);
  });
  it('is ready again after a close out of the far side', () => {
    expect(run(b({ 185: [96, 96, 88, 89], 186: [89, 97, 89, 96] }), 1).trades.map((t) => t.i)).toEqual([181, 186]);
  });
});

describe('Supply Demand Zones', () => {
  it('goes from fresh to tested to broken', () => {
    const over: Record<number, [number, number, number, number]> = { 20: [100, 106, 99, 102] };
    const zone = (more = {}) => runSupplyDemand(quiet(60, { ...over, ...more }), SD_DEFAULTS).zones.filter((z) => z.dir === -1 && z.i === 20)[0];
    expect(zone()).toEqual({ i: 20, dir: -1, top: 106, bot: 102 });
    expect(zone({ 40: [100, 103, 99, 100] }).tested).toBe(40);
    expect(zone({ 40: [100, 103, 99, 100], 45: [100, 108, 100, 107] })).toMatchObject({ tested: 40, broken: 45 });
    const all = runSupplyDemand(W, SD_DEFAULTS).zones;
    expect([1, -1].map((d) => all.filter((z) => z.dir === d).length)).toEqual([6, 6]);
  });
});

describe('OTE Sweep Reversal', () => {
  // Swing low 95 at 10, swept with a long wick at 20; low 93 at 20, high 110 at 25; back to 0.62 (99.46) at 28; gap; again.
  const path: Record<number, [number, number, number, number]> = {
    5: [100, 104, 99, 100], 10: [100, 101, 95, 100], 20: [99, 100, 93, 99.5], 21: [100, 104, 100, 104], 22: [104, 106, 103, 106], 23: [106, 108, 105, 108], 24: [108, 109, 107, 109], 25: [109, 110, 108, 109], 26: [109, 109, 104, 104], 27: [104, 105, 101, 101],
    28: [101, 102, 99, 100], 29: [100, 101, 99.8, 100.5], 30: [100.5, 103, 100.4, 103], 31: [103, 106, 102, 106], 32: [106, 109, 104, 108], 33: [108, 109, 105, 106], 34: [106, 107, 102, 102], 35: [102, 105, 102.5, 104], 36: [104, 104, 98, 99], 37: [99, 125, 98, 124],
  };
  const b = quiet(45, path).slice(0, 38);
  it('places a limit order after all five steps and fills it later', () => {
    const r = runOteSweep(b, OTE_DEFAULTS, newestGap(b, M5));
    const o = r.orders.find((q) => q.dir === 1)!;
    expect(o).toMatchObject({ sweep: 20, stop: 95 });
    expect(o.target - o.entry).toBeCloseTo(2 * (o.entry - 95), 9);
    expect(o.fill).toBeGreaterThan(o.i);
    expect(r.trades.find((t) => t.dir === 1)).toMatchObject({ entry: o.entry, win: true, r: 2 });
  });
  it('needs the gap, and stops at a close beyond the swept low', () => {
    expect(runOteSweep(b, OTE_DEFAULTS, b.map(() => undefined)).orders).toEqual([]);
    const broken = b.map((x, i) => (i === 27 ? bar(27, 104, 105, 94, 94.5) : x));
    expect(runOteSweep(broken, OTE_DEFAULTS, newestGap(broken, M5)).orders.filter((q) => q.sweep === 20)).toEqual([]);
  });
});

describe('volume source', () => {
  it('has a stand-in for every market it picks itself', () => {
    expect(['XAUUSD_r', 'XAGUSD', 'cryBTCUSD', 'ETHUSD'].map((x) => realVolumeMarket(x)?.alt?.symbol)).toEqual(['xyz:GOLD', 'xyz:SILVER', 'BTC', 'ETH']);
  });
});

describe('draw on liquidity', () => {
  it('uses full earlier days only, and closed higher candles', () => {
    const d = dayLevels(W, 'utc');
    expect(d[300].hi).toBe(Math.max(...W.slice(0, 288).map((x) => x.h)));
    expect([d[10].hi, d[300].open]).toEqual([NaN, W[288].o]);
    const { candles } = htfCandles(W, M5, H1);
    const h = candles.map((k) => ({ t: W[k.from].t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v }));
    const bias = h.map((_, i) => (i % 2 ? 1 : -1) as 1 | -1);
    expect([11, 12, 23, 24].map((i) => biasPerBar(W, h, H1, bias)[i])).toEqual([0, -1, -1, 1]);
    expect(new Set(pivotBias(W))).toEqual(new Set([0, 1, -1]));
  });
  it('TradeAxis: active levels are near and untouched, targets are among them', () => {
    const r = runTradeAxisDol(W, TA_DEFAULTS, W.map(() => 0), dayLevels(W, 'utc'), M5);
    expect(r.pool.length).toBeLessThanOrEqual(14);
    for (const q of r.pool) {
      if (q.type === 'BSL' && q.end === undefined) expect(Math.max(...W.slice(q.born + 1).map((x) => x.h))).toBeLessThan(q.top);
      if (q.type === 'SSL' && q.end === undefined) expect(Math.min(...W.slice(q.born + 1).map((x) => x.l))).toBeGreaterThan(q.top);
    }
    expect(r.dols.some((d) => d.swept !== undefined)).toBe(true);
    for (const d of r.dols) expect(d.score).toBeLessThanOrEqual(100);
    for (let i = 1000; i < 3000; i++) {
      if (Number.isFinite(r.lvnUp[i])) expect(r.lvnUp[i]).toBeGreaterThan(W[i].c);
      if (Number.isFinite(r.lvnDn[i])) expect(r.lvnDn[i]).toBeLessThan(W[i].c);
    }
  });
  it('DOL Scoring: a target is an untouched level until it is swept', () => {
    const r = runDolScoring(W, DS_DEFAULTS, W.map(() => 0), dayLevels(W, 'utc'));
    expect(r.dols.length).toBeGreaterThan(10);
    for (const d of r.dols) {
      expect(d.score).toBeLessThanOrEqual(95);
      if (d.swept !== undefined) expect(d.swept).toBe(d.level.hit);
      if (d.level.hit !== undefined) expect(d.to).toBeLessThan(d.level.hit);
    }
    expect(r.dols.some((d) => d.swept !== undefined)).toBe(true);
    expect(r.gaps.every((q) => q.inside < 3 && q.top > q.bot)).toBe(true);
    expect(runDolScoring(W, { ...DS_DEFAULTS, minScore: 95 }, W.map(() => 0), dayLevels(W, 'utc')).dols).toEqual([]);
    const thin = thinAreas(W, M5);
    expect(thin.length).toBeGreaterThan(0);
    expect(thin.length).toBeLessThan(15);
  });
});

describe('settings and alerts', () => {
  it.each([['qf', QF_UI, QF_GROUPS], ['ha', HA_UI, HA_GROUPS], ['orochi', OROCHI_UI, OROCHI_GROUPS], ['crt', CRTB_UI, CRTB_GROUPS], ['nk', NK_UI, NK_GROUPS], ['prime', PRIME_UI, PRIME_GROUPS], ['ps', PS_UI, PS_GROUPS], ['sos', SOS_UI, SOS_GROUPS], ['se', SE_UI, SE_GROUPS], ['vd', VD_UI, VD_GROUPS], ['ifvg', IFVG_UI, IFVG_GROUPS], ['orb', ORB_UI, ORB_GROUPS], ['vdev', VDEV_UI, VDEV_GROUPS], ['ta', TA_UI, TA_GROUPS], ['ds', DS_UI, DS_GROUPS], ['cs', CS_UI, CS_GROUPS], ['pp', PP_UI, PP_GROUPS], ['dd', DD_UI, DD_GROUPS], ['recoil', RECOIL_UI, RECOIL_GROUPS], ['smc', SMC_UI, SMC_GROUPS], ['sniper', SNIPER_UI, SNIPER_GROUPS], ['fp', FP_UI, FP_GROUPS], ['fc', FC_UI, FC_GROUPS], ['ib', IB_UI, IB_GROUPS], ['sd', SD_UI, SD_GROUPS], ['ote', OTE_UI, OTE_GROUPS]] as unknown as Array<[string, { enabled: boolean }, never]>)('%s: every setting has a field, defaults are valid, damage is ignored', (_, ui, groups) => {
    const keys = (groups as Array<[string, Array<{ k: string }>]>).flatMap((g) => g[1].map((f) => f.k));
    expect([...keys].sort()).toEqual(Object.keys(ui).filter((k) => k !== 'enabled').sort());
    expect(loadTool(JSON.stringify(ui), ui, groups)).toEqual(ui);
    for (const raw of [null, '{', 'null', '5', JSON.stringify(Object.fromEntries(keys.map((k) => [k, { x: '"><img>' }])))]) expect(loadTool(raw, ui, groups)).toEqual(ui);
  });
  it('Structure OS alerts and session hours', () => {
    expect(strategyOfText(sosAlertText({ i: 1, p: 2000, dir: 1, choch: true }, 'XAUUSD_r', String))).toBe('Structure OS');
    expect(loadTool('{"asia":"2500-0100","ny":"0930-1600","size":"12"}', SOS_UI, SOS_GROUPS)).toMatchObject({ asia: '2000-0500', ny: '0930-1600', size: 12 });
  });
  it('clamps numbers', () => {
    expect(loadTool('{"fast":9999,"dist":-3,"htf":"300000","bull":"red"}', QF_UI, QF_GROUPS)).toMatchObject({ fast: 200, dist: 1, htf: 300_000, bull: QF_UI.bull });
  });
  it('alerts are recognised and carry a readable plan', () => {
    const f = (v: number) => v.toFixed(2);
    const t = { i: 1, dir: 1 as const, entry: 2000, stop: 1990, target: 2020, strength: 61.2, sweep: 0, tp1: 2010, tp2: 2020, hit1: false, tps: [2010, 2020, 2035] as [number, number, number] };
    const texts = { 'Quantum Flow Scanner': qfAlertText(t, 'XAUUSD_r', f), 'CRT Blueprint': crtbAlertText(t, 'XAUUSD_r', '1h', f), 'Neural Kernel Bands': nkAlertText(t, 'XAUUSD_r', f), 'Prime Indicator': primeAlertText(t, 'XAUUSD_r', f), 'Pro Scalper': psAlertText(t, 'XAUUSD_r', f), 'Structure Edge': seAlertText({ ...t, score: 6 }, 'XAUUSD_r', f), 'Volume Drift': vdAlertText(t, 'XAUUSD_r', f), 'iFVG Ultimate+': ifvgAlertText({ ...t, zone: { i: 0, gap: -1, top: 1, bot: 0 }, be: 2010, grade: 'A+' }, 'XAUUSD_r', f), 'Confluence Suite': csAlertText(t, 'XAUUSD_r', f), 'Precision Pulse': ppAlertText(t, 'XAUUSD_r', f), 'Directional Dots': ddAlertText(t, 'XAUUSD_r', f), RECOIL: recoilAlertText({ ...t, scale: 2001, goal: 2020, runner: 2030, grade: 'A', wide: false, hits: {} }, 'XAUUSD_r', f), 'SMC Sniper Pro': sniperAlertText(t, 'XAUUSD_r', f, 'cisd'), 'Five Forces Score': fcAlertText(t, 'XAUUSD_r', f), 'IB 25/75': ibAlertText({ ...t, gap: true }, 'XAUUSD_r', f), 'OTE Sweep Reversal': oteAlertText({ ...t, sweep: 0 }, 'XAUUSD_r', f), QuantORB: orbAlertText(t, 'XAUUSD_r', f), 'VWAP Deviation': vdevAlertText(t, 'XAUUSD_r', f, -3.1) };
    for (const [name, text] of Object.entries(texts)) {
      expect(strategyOfText(text)).toBe(name);
      expect(planFromText(text)).toMatchObject({ entry: 2000, stop: 1990 });
    }
  });
});
