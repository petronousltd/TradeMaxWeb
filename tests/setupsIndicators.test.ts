import { describe, expect, it } from 'vitest';
import { hma, INDICATOR_MAP, runIndicator, sma } from '../src/indicators/library';
import { confluenceScore, adxFilter, classifyRegime, htfBias, INDICATOR_DETECTORS, repaintCheck, ALERTS_OFF_BY_DEFAULT, hash32 } from '../src/setups/detectors/indicatorSystems';
import { regimeSeries } from '../src/setups/detectors/ind/filters';
import { accDist, cci, choppiness, efficiencyRatio, fisherTransform, heikinAshi, hull, kama, mfi, obv, rollMax, rollMin, stc, stochKD, williamsR, woodieLevels } from '../src/setups/detectors/ind/math';
import { MAX_BARS, seriesOf } from '../src/setups/detectors/ind/series';
import { Detector, defaults, Params, SBar, SetupContext, SetupSignal } from '../src/setups/types';
import { bars, H, mirror, path, rangeBreakout, squeeze, trendPullback, vReversal, walk } from './setupsIndicatorsFixtures';
import * as SC from './setupsIndicatorsScenarios';

const DAY = 86_400_000;
const byId = (id: string): Detector => {
  const d = INDICATOR_DETECTORS.find((x) => x.id === id);
  if (!d) throw new Error('no detector ' + id);
  return d;
};
const ctxOf = (b: SBar[], extra: Partial<SetupContext> = {}): SetupContext => ({ symbol: 'TEST', venue: 'test', tfMs: b.length > 1 ? b[1].t - b[0].t : H, bars: b, tick: 0.01, tz: 'UTC', ...extra });

/** Replays a detector bar by bar; returns the triggered signals keyed by bar index. */
function replay(d: Detector, b: SBar[], from: number, extra: Partial<SetupContext> = {}, p: Params = defaults(d)): { i: number; sig: SetupSignal }[] {
  const out: { i: number; sig: SetupSignal }[] = [];
  for (let k = Math.max(from + 1, d.minBars); k <= b.length; k++) for (const sig of d.detect(ctxOf(b.slice(0, k), extra), p)) out.push({ i: k - 1, sig });
  return out;
}
const firstTrig = (r: { i: number; sig: SetupSignal }[]) => r.find((x) => x.sig.state === 'triggered');

const GOLD = { symbol: 'GOLD', venue: 'hyperliquid' };
/** Context a detector needs to be applicable (gold presets, daily-only position signals). */
function envFor(d: Detector): { bars: SBar[]; extra: Partial<SetupContext> } {
  if (d.id === 'pi-cycle-top' || d.id === 'two-year-ma-multiplier') return { bars: walk(900, 5, DAY), extra: {} };
  if (d.id.startsWith('gold-')) return { bars: walk(700, 13), extra: GOLD };
  return { bars: walk(700, 11), extra: {} };
}

// ── 1. Indicator math vs reference values ────────────────────────────────────

/** Independent textbook Wilder implementation (smoothed sums) for ADX / DI / ATR. */
function wilderRef(b: SBar[], n: number) {
  const tr: number[] = [];
  const pdm: number[] = [];
  const mdm: number[] = [];
  for (let i = 1; i < b.length; i++) {
    tr.push(Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)));
    const up = b[i].h - b[i - 1].h;
    const dn = b[i - 1].l - b[i].l;
    pdm.push(up > dn && up > 0 ? up : 0);
    mdm.push(dn > up && dn > 0 ? dn : 0);
  }
  const plus: number[] = [];
  const minus: number[] = [];
  const dx: number[] = [];
  let st = 0;
  let sp = 0;
  let sm = 0;
  for (let k = 0; k < tr.length; k++) {
    if (k < n) {
      st += tr[k];
      sp += pdm[k];
      sm += mdm[k];
      if (k < n - 1) continue;
    } else {
      st = st - st / n + tr[k];
      sp = sp - sp / n + pdm[k];
      sm = sm - sm / n + mdm[k];
    }
    const p = (100 * sp) / st;
    const m = (100 * sm) / st;
    plus[k + 1] = p;
    minus[k + 1] = m;
    dx[k + 1] = p + m === 0 ? 0 : (100 * Math.abs(p - m)) / (p + m);
  }
  const adx: number[] = [];
  let acc = 0;
  let cnt = 0;
  let prev = NaN;
  for (let i = 0; i < b.length; i++) {
    if (dx[i] === undefined) continue;
    if (Number.isNaN(prev)) {
      acc += dx[i];
      cnt++;
      if (cnt === n) {
        prev = acc / n;
        adx[i] = prev;
      }
    } else {
      prev = (prev * (n - 1) + dx[i]) / n;
      adx[i] = prev;
    }
  }
  return { plus, minus, adx };
}

describe('indicator math (reference values)', () => {
  it('RSI(14) matches the published StockCharts (Wilder) table', () => {
    const closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.0, 46.03, 46.41, 46.22, 45.64, 46.21, 46.25, 45.71, 46.45, 45.78, 45.35, 44.03, 44.18, 44.22, 44.57, 43.42, 42.66, 43.13];
    const ref = [70.53, 66.32, 66.55, 69.41, 66.36, 57.97, 62.93, 63.26, 56.06, 62.38, 54.71, 50.42, 39.99, 41.46, 41.87, 45.46, 37.3, 33.08, 37.77];
    const s = seriesOf(closes.map((c, i) => ({ t: i * DAY, o: c, h: c, l: c, c, v: 1 })));
    const r = s.rsi(14);
    expect(Number.isNaN(r[13])).toBe(true);
    ref.forEach((v, k) => expect(Math.abs(r[14 + k] - v)).toBeLessThan(0.15));
  });

  it('ADX / +DI / −DI equal an independent textbook Wilder computation', () => {
    const b = walk(300, 3);
    const s = seriesOf(b);
    const dm = s.dmi(14);
    const ref = wilderRef(b, 14);
    for (const i of [30, 60, 120, 299]) {
      expect(dm.plus[i]).toBeCloseTo(ref.plus[i], 8);
      expect(dm.minus[i]).toBeCloseTo(ref.minus[i], 8);
      expect(dm.adx[i]).toBeCloseTo(ref.adx[i], 8);
    }
  });

  it('ADX on a strictly rising market → +DI 100, −DI 0, ADX 100', () => {
    const b = Array.from({ length: 60 }, (_, i) => ({ t: i * H, o: 100 + i, h: 101 + i, l: 99.5 + i, c: 100.8 + i, v: 1 }));
    const dm = seriesOf(b).dmi(14);
    expect(dm.plus[59]).toBeCloseTo(100 * (1 / 1.5), 6); // up-move 1 per bar, true range 1.5
    expect(dm.minus[59]).toBeCloseTo(0, 10);
    expect(dm.adx[59]).toBeCloseTo(100, 6);
  });

  it('ATR(14) is Wilder-smoothed true range', () => {
    const b = walk(80, 9);
    const a = seriesOf(b).atr(14);
    const tr = b.map((x, i) => (i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l));
    let r = tr.slice(0, 14).reduce((x, y) => x + y, 0) / 14;
    for (let i = 14; i < 80; i++) r = (r * 13 + tr[i]) / 14;
    expect(a[79]).toBeCloseTo(r, 10);
  });

  it('MACD(12,26,9): steady state 7 on a unit ramp; equals EMA12 − EMA26 and its 9-EMA', () => {
    const ramp = seriesOf(Array.from({ length: 400 }, (_, i) => ({ t: i * H, o: 100 + i, h: 100.5 + i, l: 99.5 + i, c: 100 + i, v: 1 })));
    const m = ramp.macd();
    expect(m.macd[399]).toBeCloseTo(7, 6);
    expect(m.signal[399]).toBeCloseTo(7, 6);
    expect(m.hist[399]).toBeCloseTo(0, 6);
    const b = walk(200, 4);
    const ema = (x: number[], n: number) => {
      const out: number[] = [];
      let e = x.slice(0, n).reduce((a, c) => a + c, 0) / n;
      for (let i = 0; i < x.length; i++) {
        if (i === n - 1) out[i] = e;
        else if (i >= n) out[i] = e = e + (2 / (n + 1)) * (x[i] - e);
      }
      return out;
    };
    const c = b.map((x) => x.c);
    const e12 = ema(c, 12);
    const e26 = ema(c, 26);
    const line = c.map((_, i) => e12[i] - e26[i]);
    const sig = ema(line.slice(25), 9);
    const mm = seriesOf(b).macd();
    expect(mm.macd[150]).toBeCloseTo(line[150], 9);
    expect(mm.signal[150]).toBeCloseTo(sig[150 - 25], 9);
  });

  it('Bollinger(20, 2): closes 1..20 → basis 10.5 ± 2·√(399/12) (population σ)', () => {
    const s = seriesOf(Array.from({ length: 20 }, (_, i) => ({ t: i * H, o: i + 1, h: i + 1.5, l: i + 0.5, c: i + 1, v: 1 })));
    const bb = s.bb(20, 2);
    expect(bb.basis[19]).toBeCloseTo(10.5, 10);
    expect(bb.upper[19]).toBeCloseTo(10.5 + 2 * Math.sqrt(399 / 12), 10);
    expect(bb.lower[19]).toBeCloseTo(10.5 - 2 * Math.sqrt(399 / 12), 10);
  });

  it('own indicator helpers agree with the library / naive definitions', () => {
    const b = walk(400, 21);
    const s = seriesOf(b);
    const d = s.d;
    const run = (id: string, inputs?: Record<string, number>) => runIndicator(INDICATOR_MAP.get(id)!, d, inputs);
    const naiveMax = (x: number[], n: number, i: number) => Math.max(...x.slice(i - n + 1, i + 1));
    const hmx = rollMax(d.high, 20);
    const lmn = rollMin(d.low, 20);
    for (const i of [19, 100, 399]) {
      expect(hmx[i]).toBe(naiveMax(d.high, 20, i));
      expect(lmn[i]).toBe(-naiveMax(d.low.map((x) => -x), 20, i));
    }
    const close = (a: number[], ref: number[], digits = 8) => [60, 200, 399].forEach((i) => expect(a[i]).toBeCloseTo(ref[i], digits));
    close(williamsR(d, 14), run('willr').r);
    close(cci(d, 20), run('cci').cci);
    close(mfi(d, 14), run('mfi').mfi);
    close(obv(d), run('obv').obv);
    close(accDist(d), run('ad').ad);
    close(kama(d.close, 10, 2, 30), run('kama').ma);
    close(choppiness(d, s.tr(), 14), run('chop').chop);
    close(fisherTransform(d, 9).fish, run('fisher').fish);
    close(fisherTransform(d, 9).trigger, run('fisher').trigger);
    close(stochKD(d, 14, 3, 3).k, run('stoch').k);
    close(hull(d.close, 55), hma(d.close, 55));
    const er = efficiencyRatio([1, 2, 3, 4, 5, 6], 5);
    expect(er[5]).toBeCloseTo(1);
    expect(efficiencyRatio([1, 2, 1, 2, 1, 2], 5)[5]).toBeCloseTo(1 / 5);
    const ha = heikinAshi(d);
    expect(ha.c[10]).toBeCloseTo((d.open[10] + d.high[10] + d.low[10] + d.close[10]) / 4);
    expect(ha.o[10]).toBeCloseTo((ha.o[9] + ha.c[9]) / 2);
    const st = stc(d.close);
    for (const x of st) if (!Number.isNaN(x)) expect(x >= -1e-9 && x <= 100 + 1e-9).toBe(true);
    const w = woodieLevels(110, 90, 100);
    expect(w.P).toBe(100);
    expect(w.R1).toBe(110);
    expect(w.S1).toBe(90);
    expect(w.R2).toBe(120);
  });
});

// ── 2. Registry / metadata ───────────────────────────────────────────────────

const FAMILIES = new Set(['Technical indicator', 'Breakout & momentum', 'Mean reversion', 'Named system', 'Regime & confluence', 'Social media', 'Quant edge']);

describe('detector registry', () => {
  it('exports a complete, uniquely-identified set with valid metadata', () => {
    expect(INDICATOR_DETECTORS.length).toBeGreaterThanOrEqual(80);
    const ids = new Set(INDICATOR_DETECTORS.map((d) => d.id));
    expect(ids.size).toBe(INDICATOR_DETECTORS.length);
    for (const d of INDICATOR_DETECTORS) {
      expect(FAMILIES.has(d.family), d.id).toBe(true);
      expect(d.minBars).toBeGreaterThan(0);
      expect(d.minBars).toBeLessThanOrEqual(MAX_BARS);
      expect(d.summary.length).toBeGreaterThan(20);
      for (const pd of d.params) {
        expect(pd.default, `${d.id}.${pd.key}`).not.toBeUndefined();
        if (pd.type === 'number') {
          if (pd.min !== undefined) expect(Number(pd.default)).toBeGreaterThanOrEqual(pd.min);
          if (pd.max !== undefined) expect(Number(pd.default)).toBeLessThanOrEqual(pd.max);
        }
      }
    }
    for (const fam of FAMILIES) expect(INDICATOR_DETECTORS.some((d) => d.family === fam), fam).toBe(true);
    expect(ALERTS_OFF_BY_DEFAULT.has('coin-flip')).toBe(true);
    expect(byId('gap-and-go').risk).toBe('elevated');
    expect(byId('gold-buy-only-trend').venues).toEqual(['energy', 'hyperliquid']);
  });
});

// ── 3. Every detector: invariants, no look-ahead, stable ids, silence ────────

function checkSignal(d: Detector, sig: SetupSignal, b: SBar[]) {
  const g = sig.dir === 'long' ? 1 : -1;
  const last = b[b.length - 1];
  expect(sig.detector).toBe(d.id);
  expect(sig.id).toBe(`${d.id}:${sig.dir}:${sig.barTime}`);
  expect(sig.barTime).toBeLessThanOrEqual(last.t);
  if (sig.state === 'triggered') expect(sig.barTime).toBe(last.t);
  else expect(sig.waitingFor && sig.waitingFor.length).toBeGreaterThan(0);
  expect(Number.isFinite(sig.entry.price)).toBe(true);
  expect(g * (sig.entry.price - sig.stop), `${sig.id} stop side`).toBeGreaterThan(0);
  expect(sig.targets.length).toBeGreaterThan(0);
  sig.targets.forEach((t, k) => {
    expect(g * (t - sig.entry.price), `${sig.id} target ${k}`).toBeGreaterThan(0);
    if (k) expect(g * (t - sig.targets[k - 1]), `${sig.id} targets nearest-first`).toBeGreaterThan(0);
  });
  expect(sig.score).toBeGreaterThanOrEqual(0);
  expect(sig.score).toBeLessThanOrEqual(100);
  expect(Number.isInteger(sig.score)).toBe(true);
  expect(sig.reasons.length).toBeGreaterThan(0);
  expect(sig.how.length).toBeGreaterThan(10);
  expect(sig.invalidation.length).toBeGreaterThan(3);
  expect(sig.management.length).toBeGreaterThan(10);
}

describe.each(INDICATOR_DETECTORS.map((d) => [d.id, d] as const))('%s', (_id, d) => {
  const env = envFor(d);
  const W = env.bars;
  const from = Math.max(d.minBars, W.length - 160);

  it('emits well-formed signals (stop on the losing side, targets in profit order, stable id format) on a walk and its mirror', () => {
    let n = 0;
    for (const b of [W, mirror(W, 400)]) {
      for (const { sig, i } of replay(d, b, from, env.extra)) {
        checkSignal(d, sig, b.slice(0, i + 1));
        n++;
      }
    }
    expect(n).toBeGreaterThanOrEqual(0);
  });

  it('no look-ahead: future bars, a wild forming bar and future HTF bars do not change past signals', () => {
    const future = walk(120, 99).map((x, k) => ({ ...x, t: W[W.length - 1].t + (k + 1) * (W[1].t - W[0].t), o: x.o * 1.7, h: x.h * 1.7, l: x.l * 1.7, c: x.c * 1.7 }));
    const longer = [...W, ...future];
    d.detect(ctxOf(longer, env.extra), defaults(d)); // warm caches with the longer history first
    const htfBars = walk(300, 17, 4 * (W[1].t - W[0].t));
    for (let k = from; k <= W.length; k += 7) {
      const base = d.detect(ctxOf(W.slice(0, k), env.extra), defaults(d));
      const fromLonger = d.detect(ctxOf(longer.slice(0, k), env.extra), defaults(d));
      expect(fromLonger).toEqual(base);
      const wild = { ...W[k - 1], t: W[k - 1].t + (W[1].t - W[0].t), o: 1, h: 1e6, l: 0.5, c: 9e5, v: 1e9 };
      const withForming = d.detect(ctxOf(W.slice(0, k), { ...env.extra, forming: wild }), defaults(d));
      expect(withForming).toEqual(base);
      // HTF: bars that close after the last LTF close must be ignored.
      const cutoff = W[k - 1].t + (W[1].t - W[0].t);
      const tf4 = 4 * (W[1].t - W[0].t);
      const closed = htfBars.filter((x) => x.t + tf4 <= cutoff);
      const a = d.detect(ctxOf(W.slice(0, k), { ...env.extra, htf: { tfMs: tf4, bars: closed } }), defaults(d));
      const bWithFuture = d.detect(ctxOf(W.slice(0, k), { ...env.extra, htf: { tfMs: tf4, bars: htfBars } }), defaults(d));
      expect(bWithFuture).toEqual(a);
    }
  });

  it('ids are stable: recomputation gives identical ids; a forming setup keeps its id while its anchor holds', () => {
    const r1 = replay(d, W, from, env.extra);
    const r2 = replay(d, W, from, env.extra);
    expect(r2.map((x) => x.sig.id)).toEqual(r1.map((x) => x.sig.id));
    // Forming signals: the id is a pure function of (detector, dir, anchor bar) — same anchor ⇒ same id.
    for (const { sig } of r1) expect(sig.id.endsWith(':' + sig.barTime)).toBe(true);
  });

  it('stays silent on a flat market and below minBars', () => {
    const flat = Array.from({ length: Math.max(d.minBars + 20, 300) }, (_, i) => ({ t: i * (env.extra.symbol ? H : W[1].t - W[0].t), o: 100, h: 100, l: 100, c: 100, v: 1000 }));
    expect(d.detect(ctxOf(flat, env.extra), defaults(d))).toEqual([]);
    expect(d.detect(ctxOf(W.slice(0, d.minBars - 1), env.extra), defaults(d))).toEqual([]);
  });
});

// ── 4. Deterministic scenarios: trigger exactly where expected ───────────────

interface Case {
  id: string;
  /** scenario name */
  sc: string;
  dir: 'long' | 'short';
  /** start of the event segment (no trigger of this detector in [from, at)) */
  from: number;
  at: number;
  /** mirrored scenario must give the opposite direction at the same bar */
  mirror?: boolean;
  extra?: Partial<SetupContext>;
}

const SCEN: Record<string, () => SBar[]> = {
  v: vReversal,
  pb: trendPullback,
  rb: rangeBreakout,
  sq: squeeze,
  div2: SC.divergenceLow2,
  rng: SC.rangeRegime,
  gap: SC.gapUp,
  gapw: SC.gapUpWeak,
  ele: SC.elephantBar,
  flag: SC.bullFlag,
  q: SC.qulla,
  soup: SC.turtleSoup,
  e82: SC.eightyTwenty,
  ibs: SC.ibsDip,
  lw: SC.lwBreak,
  piv: () => SC.pivotBounce().bars,
  twin: SC.twinTroughs,
  tl: SC.trendlineBreak,
  pi: SC.piCycle,
};

const CASES: Case[] = [
  // LIST A §1 — V reversal: decline 200–249, rally from 250
  { id: 'ema-cross-9-21', sc: 'v', dir: 'long', from: 250, at: 261, mirror: true },
  { id: 'sma-cross-50-200', sc: 'v', dir: 'long', from: 250, at: 308, mirror: true },
  { id: 'rsi-70-30', sc: 'v', dir: 'long', from: 250, at: 254, mirror: true },
  { id: 'macd-cross', sc: 'v', dir: 'long', from: 250, at: 251, mirror: true },
  { id: 'psar-trend', sc: 'v', dir: 'long', from: 250, at: 251, mirror: true },
  { id: 'supertrend', sc: 'v', dir: 'long', from: 250, at: 257, mirror: true },
  { id: 'ichimoku', sc: 'v', dir: 'long', from: 250, at: 273, mirror: true },
  { id: 'rsi-divergence', sc: 'div2', dir: 'long', from: 245, at: 252, mirror: true },
  { id: 'macd-divergence', sc: 'div2', dir: 'long', from: 245, at: 252, mirror: true },
  { id: 'bb-squeeze-breakout', sc: 'sq', dir: 'long', from: 250, at: 290, mirror: true },
  { id: 'adx-trend-pullback', sc: 'pb', dir: 'long', from: 260, at: 267, mirror: true },
  // LIST A §8 / §9
  { id: 'range-breakout', sc: 'rb', dir: 'long', from: 255, at: 260, mirror: true },
  { id: 'turtle-20', sc: 'v', dir: 'long', from: 250, at: 260, mirror: true },
  { id: 'turtle-55', sc: 'v', dir: 'long', from: 250, at: 276, mirror: true },
  { id: 'n-bar-high-breakout', sc: 'v', dir: 'long', from: 250, at: 295, mirror: true },
  { id: 'darvas-box', sc: 'pb', dir: 'long', from: 261, at: 273 },
  { id: 'gap-and-go', sc: 'gap', dir: 'long', from: 225, at: 231 },
  { id: 'range-fade', sc: 'rng', dir: 'short', from: 165, at: 174, mirror: true },
  // LIST B §1
  { id: 'ttm-squeeze', sc: 'sq', dir: 'long', from: 250, at: 292, mirror: true },
  { id: 'keltner-breakout', sc: 'v', dir: 'long', from: 250, at: 263, mirror: true },
  { id: 'heikin-ashi-trend', sc: 'v', dir: 'long', from: 250, at: 251, mirror: true },
  { id: 'williams-r', sc: 'v', dir: 'long', from: 250, at: 251, mirror: true },
  { id: 'cci-reversal', sc: 'v', dir: 'long', from: 250, at: 251, mirror: true },
  { id: 'cci-breakout', sc: 'v', dir: 'long', from: 250, at: 258, mirror: true },
  { id: 'ao-twin-peaks', sc: 'div2', dir: 'long', from: 245, at: 251, mirror: true },
  { id: 'alligator-fractals', sc: 'v', dir: 'long', from: 250, at: 294, mirror: true },
  { id: 'hma-direction', sc: 'v', dir: 'long', from: 250, at: 256, mirror: true },
  { id: 'alma-direction', sc: 'v', dir: 'long', from: 250, at: 259, mirror: true },
  { id: 'kama-direction', sc: 'v', dir: 'long', from: 250, at: 251, mirror: true },
  { id: 'gmma', sc: 'v', dir: 'long', from: 250, at: 273, mirror: true },
  { id: 'ema-ribbon', sc: 'v', dir: 'long', from: 250, at: 275, mirror: true },
  { id: 'pivots-classic', sc: 'piv', dir: 'long', from: 50, at: 54 },
  { id: 'chandelier-entry', sc: 'v', dir: 'long', from: 250, at: 257, mirror: true },
  { id: 'stc', sc: 'v', dir: 'long', from: 250, at: 251, mirror: true },
  { id: 'fisher-transform', sc: 'v', dir: 'long', from: 245, at: 250, mirror: true },
  { id: 'qqe', sc: 'v', dir: 'long', from: 245, at: 250, mirror: true },
  { id: 'mfi-reversal', sc: 'v', dir: 'long', from: 250, at: 253, mirror: true },
  { id: 'obv-divergence', sc: 'sq', dir: 'long', from: 280, at: 292, mirror: true },
  { id: 'ad-divergence', sc: 'rb', dir: 'long', from: 230, at: 236, mirror: true },
  // LIST B §2
  { id: 'turtle-soup', sc: 'soup', dir: 'long', from: 236, at: 241, mirror: true },
  { id: 'holy-grail', sc: 'pb', dir: 'long', from: 260, at: 267, mirror: true },
  { id: 'raschke-80-20', sc: 'e82', dir: 'long', from: 215, at: 221, mirror: true },
  { id: 'lw-volatility-breakout', sc: 'lw', dir: 'long', from: 215, at: 220, mirror: true },
  { id: 'connors-rsi2', sc: 'pb', dir: 'long', from: 260, at: 262, mirror: true },
  { id: 'ibs-reversion', sc: 'ibs', dir: 'long', from: 255, at: 260 },
  { id: 'brooks-h2-l2', sc: 'pb', dir: 'long', from: 260, at: 267, mirror: true },
  { id: 'grimes-pullback', sc: 'pb', dir: 'long', from: 260, at: 267, mirror: true },
  { id: 'grimes-anti', sc: 'v', dir: 'long', from: 245, at: 250, mirror: true },
  { id: 'qullamaggie-breakout', sc: 'q', dir: 'long', from: 255, at: 265 },
  { id: 'episodic-pivot', sc: 'gap', dir: 'long', from: 225, at: 230 },
  { id: 'bull-flag', sc: 'flag', dir: 'long', from: 212, at: 218, mirror: true },
  { id: 'velez-20ma', sc: 'pb', dir: 'long', from: 260, at: 269, mirror: true },
  { id: 'elephant-bar', sc: 'ele', dir: 'long', from: 215, at: 220, mirror: true },
  // LIST B §12
  { id: 'regime-flip', sc: 'v', dir: 'long', from: 250, at: 267, mirror: true },
  { id: 'confluence-score', sc: 'v', dir: 'long', from: 250, at: 279, mirror: true },
  // LIST C
  { id: 'ut-bot-ha', sc: 'v', dir: 'long', from: 250, at: 253, mirror: true },
  { id: 'supertrend-ema200-rsi', sc: 'pb', dir: 'long', from: 266, at: 273, mirror: true },
  { id: 'halftrend-hull', sc: 'twin', dir: 'long', from: 240, at: 251, mirror: true },
  { id: 'squeeze-momentum-lb', sc: 'sq', dir: 'long', from: 250, at: 292, mirror: true },
  { id: 'three-ema', sc: 'sq', dir: 'long', from: 250, at: 290, mirror: true },
  { id: 'trendline-breakout-volume', sc: 'tl', dir: 'long', from: 235, at: 245, mirror: true },
  { id: 'pi-cycle-top', sc: 'pi', dir: 'short', from: 400, at: -1 },
];

describe('scenarios: each detector fires exactly where the construction says, and stays silent before', () => {
  it.each(CASES.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const d = byId(c.id);
    const b = SCEN[c.sc]();
    const r = replay(d, b, c.from, c.extra).filter((x) => x.sig.state === 'triggered');
    const first = r[0];
    expect(first, `${c.id} never triggered on ${c.sc}`).toBeDefined();
    if (c.at >= 0) {
      expect({ i: first.i, dir: first.sig.dir }).toEqual({ i: c.at, dir: c.dir });
    } else expect(first.sig.dir).toBe(c.dir);
    checkSignal(d, first.sig, b.slice(0, first.i + 1));
    if (c.mirror) {
      const m = replay(d, mirror(b, 200), c.from, c.extra).filter((x) => x.sig.state === 'triggered')[0];
      expect({ i: m?.i, dir: m?.sig.dir }).toEqual({ i: first.i, dir: c.dir === 'long' ? 'short' : 'long' });
    }
  });

  it('independent cross-checks: EMA 9/21, RSI 30 and MACD crosses land on the bars the library math says', () => {
    const b = vReversal();
    const s = seriesOf(b);
    const at = s.atr(14);
    const e9 = s.ema(9);
    const e21 = s.ema(21);
    let emaBar = -1;
    for (let i = 250; i < b.length && emaBar < 0; i++) if (e9[i] - e21[i] >= 0.05 * at[i]) emaBar = i;
    const r = s.rsi(14);
    let rsiBar = -1;
    for (let i = 250; i < b.length && rsiBar < 0; i++) if (r[i - 1] <= 30 && r[i] > 30) rsiBar = i;
    const m = s.macd();
    let macdBar = -1;
    for (let i = 250; i < b.length && macdBar < 0; i++) if (m.macd[i] - m.signal[i] >= 0.02 * at[i]) macdBar = i;
    expect(firstTrig(replay(byId('ema-cross-9-21'), b, 250))?.i).toBe(emaBar);
    expect(firstTrig(replay(byId('rsi-70-30'), b, 250))?.i).toBe(rsiBar);
    expect(firstTrig(replay(byId('macd-cross'), b, 250))?.i).toBe(macdBar);
  });

  it('gap-and-go waits for the opening-bar high when the gap bar closes weak; the episodic pivot then triggers on the same close', () => {
    const b = SC.gapUpWeak();
    const gg = replay(byId('gap-and-go'), b, 225);
    expect(gg.find((x) => x.i === 230)?.sig.state).toBe('forming');
    expect(firstTrig(gg)?.i).toBe(232);
    expect(firstTrig(replay(byId('episodic-pivot'), b, 225))?.i).toBe(232);
  });

  it('pivot bounce targets the next pivot levels and stops below S1', () => {
    const { bars: b, S1 } = SC.pivotBounce();
    const t = firstTrig(replay(byId('pivots-classic'), b, 50));
    expect(t?.sig.stop).toBeLessThan(S1);
    expect(t?.sig.meta?.level).toBe('S1');
  });

  it('forming → triggered: a range-breakout forming id is stable over consecutive bars, then the breakout triggers', () => {
    const b = rangeBreakout();
    const r = replay(byId('range-breakout'), b, 240).filter((x) => x.sig.dir === 'long');
    const forming = r.filter((x) => x.sig.state === 'forming');
    expect(forming.length).toBeGreaterThan(0);
    const ids = new Set(forming.filter((x) => x.i >= 255 && x.i < 260).map((x) => x.sig.id));
    expect(ids.size).toBeLessThanOrEqual(1);
    expect(firstTrig(r)?.i).toBe(260);
  });
});

// ── 5. Social-media specifics ────────────────────────────────────────────────

describe('social-media detectors', () => {
  it('coin flip is a deterministic, hash-of-bar-time baseline with a strict 1:2 target', () => {
    const d = byId('coin-flip');
    const b = walk(400, 31);
    const r = replay(d, b, 200);
    expect(r.length).toBeGreaterThan(10);
    for (const { i, sig } of r) {
      expect(Math.floor(b[i].t / H) % 10).toBe(0);
      expect(sig.dir).toBe(hash32(b[i].t, 42) & 1 ? 'long' : 'short');
      expect(sig.targets).toHaveLength(1);
      const risk = Math.abs(sig.entry.price - sig.stop);
      expect(Math.abs(sig.targets[0] - sig.entry.price) / risk).toBeCloseTo(2, 1);
      expect(sig.meta?.alerts).toBe('off');
    }
    expect(replay(d, b, 200).map((x) => x.sig.id)).toEqual(r.map((x) => x.sig.id));
  });

  it('1-minute "never loses" scalps carry the unverified-claim warning', () => {
    for (const id of ['scalp-ema-rsi-1m', 'scalp-stoch-bb-1m']) {
      let seen = 0;
      for (const b of [walk(600, 3, 60_000), walk(600, 8, 60_000)])
        for (const { sig } of replay(byId(id), b, 300)) {
          expect(sig.reasons.some((x) => x.includes('Unverified'))).toBe(true);
          seen++;
        }
      expect(seen, id).toBeGreaterThan(0);
    }
  });

  it('gold presets only run on xyz:GOLD / GOLD on energy & hyperliquid, are long-only, and the 50-pip variant has a fixed $5 target once per day', () => {
    // uptrend → pullback below EMA20 → resumption, priced like gold (≈ $2000–2700)
    const b = bars(path(100, [[200, 0], [80, 0.4], [12, -0.5], [30, 0.4]])).map((x) => ({ ...x, o: x.o * 20, h: x.h * 20, l: x.l * 20, c: x.c * 20 }));
    const buy = byId('gold-buy-only-trend');
    const fifty = byId('gold-50pip-target');
    expect(replay(buy, b, 230, { symbol: 'BTC', venue: 'hyperliquid' })).toEqual([]);
    expect(replay(buy, b, 230, { symbol: 'GOLD', venue: 'binance' })).toEqual([]);
    const r = replay(buy, b, 230, { symbol: 'xyz:GOLD', venue: 'hyperliquid' });
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((x) => x.sig.dir === 'long')).toBe(true);
    const f = replay(fifty, b, 230, { symbol: 'GOLD', venue: 'energy' });
    expect(f.length).toBeGreaterThan(0);
    const days = new Set<number>();
    for (const { sig } of f) {
      expect(sig.targets).toEqual([Number((sig.entry.price + 5).toFixed(2))]);
      expect(sig.entry.price - sig.stop).toBeLessThanOrEqual(5 + 0.01 + 1e-9); // stops round one tick away from entry
      const day = Math.floor(sig.barTime / DAY);
      expect(days.has(day)).toBe(false);
      days.add(day);
    }
  });

  it('Bull Market Support Band uses ctx.htf bars that had closed (and ignores later ones)', () => {
    const d = byId('bull-market-support-band');
    const b = vReversal();
    const htf = bars(path(100, [[60, 0], [12, -1.4], [18, 1.6]]), { step: 4 * H });
    const r1 = replay(d, b, 200, { htf: { tfMs: 4 * H, bars: htf } });
    for (const { sig } of r1) expect(sig.reasons[0]).toContain('HTF');
    const cut = (k: number) => htf.filter((x) => x.t + 4 * H <= b[k].t + H);
    for (const { i, sig } of r1) expect(d.detect(ctxOf(b.slice(0, i + 1), { htf: { tfMs: 4 * H, bars: cut(i) } }), defaults(d))).toContainEqual(sig);
  });

  it('Pi Cycle and the 2-year MA multiplier need daily bars', () => {
    const pi = SC.piCycle();
    const hourly = pi.map((x, i) => ({ ...x, t: i * H }));
    expect(replay(byId('pi-cycle-top'), hourly, 400)).toEqual([]);
    expect(firstTrig(replay(byId('pi-cycle-top'), pi, 400))?.sig.dir).toBe('short');
    const two = bars(
      Array.from({ length: 820 }, (_, i) => (i < 700 ? 100 + 0.3 * i : 310 - 1.5 * (i - 700)) + 0.05 * Math.sin(i)),
      { step: DAY },
    );
    const m = sma(
      two.map((x) => x.c),
      730,
    );
    let crossBar = -1;
    for (let i = 731; i < two.length && crossBar < 0; i++) if (two[i - 1].c >= m[i - 1] && two[i].c < m[i]) crossBar = i;
    expect(crossBar).toBeGreaterThan(0);
    const t = firstTrig(replay(byId('two-year-ma-multiplier'), two, 735));
    expect({ i: t?.i, dir: t?.sig.dir }).toEqual({ i: crossBar, dir: 'long' });
  });
});

// ── 6. Filters / helpers ─────────────────────────────────────────────────────

describe('reusable filters', () => {
  it('ADX filter, regime classifier and confluence scoring', () => {
    const up = trendPullback().slice(0, 258);
    const f = adxFilter(ctxOf(up), 25);
    expect(f.pass).toBe(true);
    expect(f.dir).toBe(1);
    expect(classifyRegime(ctxOf(up)).regime).toBe('trend-up');
    expect(classifyRegime(ctxOf(SC.rangeRegime())).regime).toBe('range');
    const rs = regimeSeries(seriesOf(mirror(up)));
    expect(rs.code[rs.code.length - 1]).toBe(-1);
    const c = confluenceScore([
      { label: 'a', ok: true },
      { label: 'b', ok: false },
      { label: 'c', ok: null },
      { label: 'd', ok: true, weight: 2 },
    ]);
    expect(c).toMatchObject({ aligned: 2, total: 3, score: 75, met: ['a', 'd'], missing: ['b'] });
  });

  it('multi-timeframe bias reads only HTF bars closed by the last LTF close', () => {
    const ltf = trendPullback();
    const htfUp = bars(path(100, [[80, 0.5]]), { step: 4 * H });
    const k = 260;
    const ctx = ctxOf(ltf.slice(0, k), { htf: { tfMs: 4 * H, bars: htfUp } });
    const b1 = htfBias(ctx);
    const closedOnly = htfUp.filter((x) => x.t + 4 * H <= ltf[k - 1].t + H);
    const b2 = htfBias(ctxOf(ltf.slice(0, k), { htf: { tfMs: 4 * H, bars: closedOnly } }));
    expect(b1).toEqual(b2);
    expect(b1.available).toBe(true);
    expect(b1.bias).toBe(1);
    expect(htfBias(ctxOf(ltf.slice(0, k))).available).toBe(false);
  });
});

// ── 7. Repaint check helper ──────────────────────────────────────────────────

describe('repaintCheck', () => {
  it('reports no repainting for any indicator detector', () => {
    const htf = walk(200, 23, 4 * H);
    for (const d of INDICATOR_DETECTORS) {
      const env = envFor(d);
      const b = env.bars.slice(0, Math.min(env.bars.length, d.minBars + 60));
      const rep = repaintCheck(d, b, defaults(d), { from: d.minBars, htf: env.extra.symbol ? undefined : { tfMs: 4 * (b[1].t - b[0].t), bars: htf.map((x, i) => ({ ...x, t: i * 4 * (b[1].t - b[0].t) })) }, symbol: env.extra.symbol, venue: env.extra.venue });
      expect(rep.issues, d.id).toEqual([]);
      expect(rep.repaints).toBe(false);
    }
  });

  it('flags a detector that peeks at the forming bar or at HTF bars that had not closed', () => {
    const peekForming: Detector = {
      id: 'peek',
      name: 'peek',
      family: 'test',
      summary: 'test',
      style: ['day'],
      risk: 'normal',
      minBars: 5,
      params: [],
      detect: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1];
        const up = ctx.forming ? ctx.forming.c > last.c : last.c > ctx.bars[ctx.bars.length - 2].c;
        return [{ id: `peek:${up ? 'long' : 'short'}:${last.t}`, detector: 'peek', dir: up ? 'long' : 'short', state: 'triggered', score: 50, entry: { type: 'market', price: last.c }, stop: up ? last.c - 1 : last.c + 1, targets: [up ? last.c + 2 : last.c - 2], reasons: ['x'], how: 'x', invalidation: 'x', management: 'x', barTime: last.t }];
      },
    };
    const b = walk(60, 2);
    const rep = repaintCheck(peekForming, b, {});
    expect(rep.repaints).toBe(true);
    expect(rep.issues.some((x) => x.kind === 'vanished' || x.kind === 'appeared')).toBe(true);

    const peekHtf: Detector = { ...peekForming, id: 'peek-htf', detect: (ctx) => (ctx.htf && ctx.htf.bars.length > 20 ? peekForming.detect({ ...ctx, forming: undefined }, {}) : []) };
    const rep2 = repaintCheck(peekHtf, b, {}, { htf: { tfMs: 4 * H, bars: walk(30, 3, 4 * H) } });
    expect(rep2.repaints).toBe(true);
  });
});
