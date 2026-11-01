/**
 * LIST C — social-media strategies (family 'Social media'): viral 1-minute scalps, 3 EMA, 200 EMA + MACD,
 * the Coin Flip baseline, UT Bot + Heikin Ashi, SuperTrend + EMA200 + RSI, Half Trend + Hull Suite,
 * LazyBear Squeeze Momentum, VuManChu Cipher B / Market Cipher WaveTrend dots, trendline breakout + volume,
 * Bull Market Support Band, Pi Cycle Top, 2-Year MA multiplier and the gold presets.
 * Price-structure / ICT models live in the structure agent's file; account-killer "challenges" are not signals.
 */
import { ema, sma, supertrend } from '../../../indicators/library';
import { Detector, Dir, SBar, SetupContext } from '../../types';
import { heikinAshi, hull, isNum, linregEnd, mfi, rollMax, rollMin } from './math';
import { Series } from './series';
import { Cand, cross, Family, flip, moved, fp, f1, make, mgmt, nParam, bParam, bool, num, rvol, sg, side, sideState, swingStop, beyond } from './frame';

const SM: Family = 'Social media';
const L = (d: Dir) => d === 'long';
const DIRS: Dir[] = ['long', 'short'];
const UNVERIFIED = 'Unverified social-media claim ("never loses") — check this detector in the strategy ranking before trading it';
const DAY = 86_400_000;

// ── viral 1-minute scalps ────────────────────────────────────────────────────

const scalpEmaRsi = make({
  id: 'scalp-ema-rsi-1m',
  name: '1-minute EMA + RSI scalp ("never loses")',
  family: SM,
  summary: 'Viral 1M scalp: trend = close above EMA50 with EMA9 > EMA21; entry when RSI(7) closes back above 30 (pullback over). Mirror for shorts. Fixed 1R / 1.5R / 2R scalp targets.',
  style: ['scalp'],
  risk: 'elevated',
  minBars: 70,
  kind: 'trend',
  params: [nParam('rsi', 'RSI length', 7, 2, 30), nParam('os', 'Oversold', 30, 5, 50)],
  prep: (s, p) => ({ e9: s.ema(9), e21: s.ema(21), e50: s.ema(50), r: s.rsi(num(p, 'rsi')) }),
  at: (c, s, i, p) => {
    for (const dir of DIRS) {
      const g = sg(dir);
      const trend = g * (s.c[i] - c.e50[i]) > 0 && g * (c.e9[i] - c.e21[i]) > 0;
      if (!trend) continue;
      const lvl = L(dir) ? num(p, 'os') : 100 - num(p, 'os');
      const base = { dir, stop: swingStop(s, i, dir, 5), reasons: [UNVERIFIED, `EMA9 ${L(dir) ? 'above' : 'below'} EMA21, price ${L(dir) ? 'above' : 'below'} EMA50`], invalidation: 'EMA9 crosses EMA21 against the trade.', management: mgmt(`${L(dir) ? 'under' : 'over'} EMA9`, 'Scalp: flatten after 15 bars regardless.', 15) };
      if (cross(c.r, lvl, i) === g) return { ...base, state: 'triggered', reasons: [...base.reasons, `RSI(${num(p, 'rsi')}) closed back ${L(dir) ? 'above' : 'below'} ${lvl}`], how: `${side(dir)} at market on the RSI cross.` } as Cand;
      if (L(dir) ? c.r[i] < lvl : c.r[i] > lvl) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], waitingFor: [`RSI(${num(p, 'rsi')}) back ${L(dir) ? 'above' : 'below'} ${lvl}`], how: 'Wait for the RSI hook.', expires: 5 } as Cand;
    }
    return null;
  },
});

const scalpStochBb = make({
  id: 'scalp-stoch-bb-1m',
  name: '1-minute Stochastic + Bollinger scalp ("never loses")',
  family: SM,
  summary: 'Viral 1M scalp: price tags the outer BB(20,2) and Stochastic(5,3,3) %K crosses %D from beyond 20/80 → fade back toward the middle band.',
  style: ['scalp'],
  risk: 'elevated',
  minBars: 40,
  kind: 'reversion',
  params: [],
  prep: (s) => {
    const raw = s.get('stoch5', () => {
      const hh = rollMax(s.h, 5);
      const ll = rollMin(s.l, 5);
      const k0 = s.c.map((x, i) => (hh[i] - ll[i] > 0 ? (100 * (x - ll[i])) / (hh[i] - ll[i]) : NaN));
      const k = sma(k0, 3);
      return { k, d: sma(k, 3) };
    });
    return { ...raw, bb: s.bb(20, 2) };
  },
  at: (c, s, i) => {
    if (!moved(s, i)) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      const band = L(dir) ? c.bb.lower : c.bb.upper;
      const tagged = (j: number) => (L(dir) ? s.l[j] <= band[j] : s.h[j] >= band[j]);
      const ext = L(dir) ? c.k[i - 1] < 20 : c.k[i - 1] > 80;
      if ((tagged(i) || tagged(i - 1)) && ext && cross(c.k, c.d, i) === g)
        return { dir, state: 'triggered', stop: swingStop(s, i, dir, 4), targets: [c.bb.basis[i]], reasons: [UNVERIFIED, `Tag of the ${L(dir) ? 'lower' : 'upper'} band and a Stochastic cross from ${L(dir) ? 'oversold' : 'overbought'}`], how: `${side(dir)} at market.`, invalidation: 'A close beyond the band again.', management: 'Take everything at the middle band (scalp); hard time stop 10 bars.' } as Cand;
    }
    return null;
  },
});

// ── 3 EMA and 200 EMA + MACD ─────────────────────────────────────────────────

const threeEma = make({
  id: 'three-ema',
  name: '3 EMA strategy (9/21/55)',
  family: SM,
  summary: 'Viral "3 EMA": wait for EMA9 > EMA21 > EMA55 (stacked, ≥ 0.05×ATR apart), then buy the first pullback that tags EMA21 and closes back above EMA9. Mirror for shorts.',
  style: ['scalp', 'day'],
  minBars: 80,
  kind: 'trend',
  params: [],
  prep: (s) => ({ a: s.ema(9), b: s.ema(21), c: s.ema(55) }),
  at: (e, s, i) => {
    const at = s.atr(14);
    for (const dir of DIRS) {
      const g = sg(dir);
      const stacked = (j: number) => g * (e.a[j] - e.b[j]) >= 0.05 * at[j] && g * (e.b[j] - e.c[j]) >= 0.05 * at[j];
      const tag = (j: number) => (L(dir) ? s.l[j] <= e.b[j] : s.h[j] >= e.b[j]);
      const trig = (j: number) => stacked(j) && (tag(j) || tag(j - 1)) && g * (s.c[j] - e.a[j]) > 0 && g * (s.c[j - 1] - e.a[j - 1]) <= 0;
      const base = { dir, stop: swingStop(s, i, dir, 5), reasons: ['EMA 9/21/55 stacked'], invalidation: 'Close beyond EMA55.', management: mgmt(`${L(dir) ? 'under' : 'over'} EMA21`) };
      if (trig(i)) return { ...base, state: 'triggered', reasons: [...base.reasons, 'Pullback to EMA21, close back beyond EMA9'], how: `${side(dir)} at market.` } as Cand;
      if (stacked(i) && tag(i) && g * (s.c[i] - e.a[i]) <= 0) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], waitingFor: ['A close back beyond EMA9'], how: 'Stop entry beyond the pullback bar.' } as Cand;
    }
    return null;
  },
});

const ema200Macd = make({
  id: 'ema200-macd',
  name: '200 EMA + MACD',
  family: SM,
  summary: 'Viral classic: above EMA200 take only MACD crosses up that happen below the zero line (mirror below EMA200). Stop under the swing; target 1.5R–2R.',
  style: ['day', 'swing'],
  minBars: 220,
  kind: 'trend',
  params: [],
  prep: (s) => ({ e: s.ema(200), m: s.macd() }),
  at: (c, s, i) => {
    const x = flip(i, sideState(s, c.m.macd, c.m.signal, 0.02));
    if (!x) return null;
    const dir: Dir = x > 0 ? 'long' : 'short';
    const g = sg(dir);
    if (!(g * (s.c[i] - c.e[i]) > 0 && g * c.m.macd[i] < 0)) return null;
    return { dir, state: 'triggered', stop: swingStop(s, i, dir, 10), reasons: [`Price ${L(dir) ? 'above' : 'below'} EMA200`, `MACD crossed ${L(dir) ? 'up below' : 'down above'} zero`], how: `${side(dir)} at market.`, invalidation: 'Close back across EMA200.', management: mgmt(`${L(dir) ? 'under' : 'over'} EMA50`) } as Cand;
  },
});

// ── Coin Flip baseline ───────────────────────────────────────────────────────

/** 32-bit integer hash (deterministic; depends only on the bar time and the seed). */
export function hash32(x: number, seed: number): number {
  let h = (Math.floor(x / 1000) ^ seed) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Detector ids that should NOT raise alerts by default (they exist for the ranking only). */
export const ALERTS_OFF_BY_DEFAULT: ReadonlySet<string> = new Set(['coin-flip']);

const coinFlip = make({
  id: 'coin-flip',
  name: 'Coin Flip control (random entry, strict 1:2)',
  family: SM,
  summary: 'BASELINE for the ranking: every N bars (bar-time aligned) a seeded pseudo-random direction from a hash of the bar time; stop 1.5×ATR, single target 2R. Deterministic, no look-ahead. Any strategy that cannot beat this is noise. Alerts off by default.',
  style: ['day', 'swing'],
  minBars: 20,
  kind: 'trend',
  params: [nParam('every', 'Interval (bars)', 10, 1, 500), nParam('seed', 'Seed', 42, 0, 1_000_000), nParam('atr', 'Stop (× ATR)', 1.5, 0.5, 5, 0.1), bParam('alerts', 'Raise alerts', false)],
  prep: (s) => {
    let step = Infinity;
    for (let i = Math.max(1, s.n - 30); i < s.n; i++) if (s.t[i] - s.t[i - 1] > 0) step = Math.min(step, s.t[i] - s.t[i - 1]);
    return isFinite(step) ? step : 60_000;
  },
  at: (step, s, i, p) => {
    if (Math.floor(s.t[i] / step) % num(p, 'every') !== 0) return null;
    const h = hash32(s.t[i], num(p, 'seed'));
    const dir: Dir = h & 1 ? 'long' : 'short';
    const g = sg(dir);
    const R = num(p, 'atr') * s.atr(14)[i];
    return {
      dir,
      state: 'triggered',
      stop: s.c[i] - g * R,
      fixedTargets: [s.c[i] + g * 2 * R],
      noAutoTargets: true,
      reasons: ['Baseline: direction chosen by a seeded hash of the bar time (no market information)', 'Strict 1:2 risk/reward'],
      how: `${side(dir)} at market — this is the control strategy every other detector is ranked against.`,
      invalidation: 'None (random entry by design).',
      management: 'No partials, no trailing: the trade ends at the stop (−1R) or the target (+2R). Break-even win rate is 33.3%.',
      meta: { baseline: 'coin-flip', alerts: bool(p, 'alerts') ? 'on' : 'off', hash: h % 1000 },
    } as Cand;
  },
});

// ── UT Bot alerts + Heikin Ashi ──────────────────────────────────────────────

/** UT Bot ATR trailing stop on `src` (key value a, ATR period). pos = +1 / −1 after a cross. */
export function utBot(src: number[], atrArr: number[], a: number): { trail: number[]; pos: number[] } {
  const n = src.length;
  const trail = new Array<number>(n).fill(NaN);
  const pos = new Array<number>(n).fill(0);
  let tp = NaN;
  let ps = 0;
  for (let i = 0; i < n; i++) {
    const loss = a * atrArr[i];
    if (!isNum(loss)) continue;
    const x = src[i];
    const x1 = i > 0 ? src[i - 1] : x;
    let t: number;
    if (!isNum(tp)) t = x - loss;
    else if (x > tp && x1 > tp) t = Math.max(tp, x - loss);
    else if (x < tp && x1 < tp) t = Math.min(tp, x + loss);
    else t = x > tp ? x - loss : x + loss;
    if (isNum(tp)) {
      if (x1 < tp && x > tp) ps = 1;
      else if (x1 > tp && x < tp) ps = -1;
    }
    tp = t;
    trail[i] = t;
    pos[i] = ps;
  }
  return { trail, pos };
}

const utBotHa = make({
  id: 'ut-bot-ha',
  name: 'UT Bot alerts + Heikin Ashi',
  family: SM,
  summary: 'UT Bot (key 1, ATR 10) on Heikin Ashi closes: buy when the HA close crosses above the ATR trailing stop with a green HA candle; sell on the mirror. Trail on the UT line.',
  style: ['scalp', 'day', 'swing'],
  minBars: 40,
  kind: 'trend',
  params: [nParam('key', 'Key value (sensitivity)', 1, 0.2, 5, 0.1), nParam('atr', 'ATR period', 10, 2, 100)],
  prep: (s, p) =>
    s.get(`ut:${num(p, 'key')}:${num(p, 'atr')}`, () => {
      const ha = s.get('ha', () => heikinAshi(s.d));
      return { ha, ...utBot(ha.c, s.atr(num(p, 'atr')), num(p, 'key')) };
    }),
  at: (c, s, i) => {
    for (const dir of DIRS) {
      const g = sg(dir);
      if (c.pos[i] === g && c.pos[i - 1] !== g && g * (c.ha.c[i] - c.ha.o[i]) > 0)
        return { dir, state: 'triggered', stop: c.trail[i] - g * 0.1 * s.atr(14)[i], reasons: [`UT Bot ${L(dir) ? 'buy' : 'sell'}: HA close crossed the ATR trail ${fp(c.trail[i])}`, `Heikin Ashi candle ${L(dir) ? 'green' : 'red'}`], how: `${side(dir)} at market.`, invalidation: 'UT Bot flips back.', management: mgmt('on the UT Bot trailing line', 'Exit on the opposite UT Bot signal or the first opposite-colour HA candle.') } as Cand;
    }
    return null;
  },
});

// ── SuperTrend + EMA200 + RSI ────────────────────────────────────────────────

const stEmaRsi = make({
  id: 'supertrend-ema200-rsi',
  name: 'SuperTrend + EMA 200 + RSI',
  family: SM,
  summary: 'SuperTrend(10,3) flips up while price is above EMA200 and RSI(14) > 50 → buy (mirror for sells). Stop on the SuperTrend line.',
  style: ['day', 'swing'],
  minBars: 220,
  kind: 'trend',
  params: [],
  prep: (s) => ({ st: s.get('st:3:10', () => supertrend(s.d, 3, 10)), e: s.ema(200), r: s.rsi(14) }),
  at: (c, s, i) => {
    for (const dir of DIRS) {
      const g = sg(dir);
      if (c.st.dir[i] === g && c.st.dir[i - 1] === -g && g * (s.c[i] - c.e[i]) > 0 && g * (c.r[i] - 50) > 0) {
        const line = L(dir) ? c.st.up[i] : c.st.dn[i];
        return { dir, state: 'triggered', stop: line - g * 0.1 * s.atr(14)[i], reasons: [`SuperTrend flipped ${L(dir) ? 'up' : 'down'}`, `Price ${L(dir) ? 'above' : 'below'} EMA200`, `RSI ${f1(c.r[i])} ${L(dir) ? '> 50' : '< 50'}`], how: `${side(dir)} at market.`, invalidation: 'SuperTrend flips back.', management: mgmt('on the SuperTrend line') } as Cand;
      }
    }
    return null;
  },
});

// ── Half Trend + Hull Suite ──────────────────────────────────────────────────

/** HalfTrend (everget): trend 0 = up, 1 = down. */
export function halfTrend(s: Series, amplitude = 2): number[] {
  const n = s.n;
  const hh = rollMax(s.h, amplitude);
  const ll = rollMin(s.l, amplitude);
  const hma = sma(s.h, amplitude);
  const lma = sma(s.l, amplitude);
  const out = new Array<number>(n).fill(NaN);
  let trend = 0;
  let next = 0;
  let maxLow = n > 0 ? s.l[0] : NaN;
  let minHigh = n > 0 ? s.h[0] : NaN;
  for (let i = 1; i < n; i++) {
    if (!isNum(hma[i])) continue;
    if (next === 1) {
      maxLow = Math.max(ll[i], maxLow);
      if (hma[i] < maxLow && s.c[i] < s.l[i - 1]) {
        trend = 1;
        next = 0;
        minHigh = hh[i];
      }
    } else {
      minHigh = Math.min(hh[i], minHigh);
      if (lma[i] > minHigh && s.c[i] > s.h[i - 1]) {
        trend = 0;
        next = 1;
        maxLow = ll[i];
      }
    }
    out[i] = trend;
  }
  return out;
}

const halfHull = make({
  id: 'halftrend-hull',
  name: 'Half Trend + Hull Suite',
  family: SM,
  summary: 'HalfTrend(2) flips up while the Hull Suite HMA(55) is rising (price above it) → buy; mirror for sells.',
  style: ['day', 'swing'],
  minBars: 80,
  kind: 'trend',
  params: [nParam('amp', 'HalfTrend amplitude', 2, 1, 20), nParam('hull', 'Hull length', 55, 5, 300)],
  prep: (s, p) => ({ ht: s.get(`ht:${num(p, 'amp')}`, () => halfTrend(s, num(p, 'amp'))), hm: s.get(`hull:${num(p, 'hull')}`, () => hull(s.c, num(p, 'hull'))) }),
  at: (c, s, i) => {
    for (const dir of DIRS) {
      const g = sg(dir);
      const want = L(dir) ? 0 : 1;
      if (c.ht[i] === want && c.ht[i - 1] === 1 - want && g * (c.hm[i] - c.hm[i - 2]) > 0 && g * (s.c[i] - c.hm[i]) > 0)
        return { dir, state: 'triggered', stop: swingStop(s, i, dir, 6), reasons: [`HalfTrend flipped ${L(dir) ? 'up' : 'down'}`, `Hull Suite ${L(dir) ? 'rising' : 'falling'}`], how: `${side(dir)} at market.`, invalidation: 'HalfTrend flips back.', management: mgmt('under the Hull line', 'Exit when the Hull Suite changes colour.') } as Cand;
    }
    return null;
  },
});

// ── Squeeze Momentum (LazyBear) ──────────────────────────────────────────────

const sqzLb = make({
  id: 'squeeze-momentum-lb',
  name: 'Squeeze Momentum (LazyBear)',
  family: SM,
  summary: 'LazyBear SQZMOM: squeeze ON while BB(20,2) is inside KC(20, 1.5 × SMA(TR,20)); trade the first OFF bar after ≥ 3 ON bars in the direction of the linreg momentum (rising).',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'breakout',
  params: [nParam('min', 'Min squeeze bars', 3, 1, 50)],
  prep: (s) =>
    s.get('sqzlb', () => {
      const b = s.bb(20, 2);
      const m = s.sma(20);
      const rng = sma(s.tr(), 20);
      const on = m.map((x, i) => isNum(rng[i]) && isNum(b.upper[i]) && b.lower[i] > x - 1.5 * rng[i] && b.upper[i] < x + 1.5 * rng[i]);
      const hh = rollMax(s.h, 20);
      const ll = rollMin(s.l, 20);
      const val = linregEnd(
        s.c.map((c, i) => c - ((hh[i] + ll[i]) / 2 + m[i]) / 2),
        20,
      );
      const run = new Int32Array(s.n);
      for (let i = 0; i < s.n; i++) run[i] = on[i] ? (i ? run[i - 1] : 0) + 1 : 0;
      return { on, val, run };
    }),
  at: (c, s, i, p) => {
    if (!(!c.on[i] && c.on[i - 1] && c.run[i - 1] >= num(p, 'min')) || !isNum(c.val[i])) return null;
    const dir: Dir = c.val[i] > 0 ? 'long' : 'short';
    const g = sg(dir);
    if (!(g * (c.val[i] - c.val[i - 1]) > 0)) return null;
    return { dir, state: 'triggered', stop: swingStop(s, i, dir, c.run[i - 1] + 1), reasons: [`Squeeze released after ${c.run[i - 1]} bars`, `Momentum ${L(dir) ? 'positive and rising' : 'negative and falling'}`], how: `${side(dir)} at market.`, invalidation: 'Momentum histogram flips sign.', management: mgmt(`${L(dir) ? 'under' : 'over'} the 20 SMA`, 'Exit when the histogram changes shade (first weaker bar) twice in a row.') } as Cand;
  },
});

// ── WaveTrend (VuManChu Cipher B / Market Cipher dots) ───────────────────────

/** WaveTrend (LazyBear): wt1 = EMA(CI, 21), wt2 = SMA(wt1, 4) with CI from hlc3 and EMA 10. */
export function waveTrend(s: Series, n1 = 10, n2 = 21): { wt1: number[]; wt2: number[] } {
  return s.get(`wt:${n1}:${n2}`, () => {
    const ap = s.c.map((c, i) => (s.h[i] + s.l[i] + c) / 3);
    const esa = ema(ap, n1);
    const d = ema(
      ap.map((x, i) => Math.abs(x - esa[i])),
      n1,
    );
    const ci = ap.map((x, i) => (d[i] > 0 ? (x - esa[i]) / (0.015 * d[i]) : NaN));
    const wt1 = ema(ci, n2);
    return { wt1, wt2: sma(wt1, 4) };
  });
}

const cipherB = make({
  id: 'cipher-b-wavetrend',
  name: 'VuManChu Cipher B (approximation)',
  family: SM,
  summary: 'Approximation of Cipher B: WaveTrend(10,21) wt1 crossing wt2 inside the oversold zone (< −53) with money flow (MFI 14) turning up → buy ("green dot"); mirror above +53 with MFI turning down.',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'reversion',
  params: [nParam('os', 'Oversold level', 53, 20, 100)],
  prep: (s) => ({ ...waveTrend(s), mf: s.get('mfi14', () => mfi(s.d, 14)) }),
  at: (c, s, i, p) => {
    if (!moved(s, i)) return null;
    const lv = num(p, 'os');
    for (const dir of DIRS) {
      const g = sg(dir);
      if (cross(c.wt1, c.wt2, i) === g && -g * c.wt1[i] > lv && g * (c.mf[i] - c.mf[i - 3]) > 0)
        return { dir, state: 'triggered', stop: swingStop(s, i, dir, 6), targets: [s.sma(20)[i]], reasons: [`WaveTrend cross ${L(dir) ? 'up' : 'down'} at ${f1(c.wt1[i])} (beyond ${L(dir) ? '−' : '+'}${lv})`, `Money flow (MFI) turning ${L(dir) ? 'up' : 'down'}`, 'Approximation — the original Cipher B is closed-source'], how: `${side(dir)} at market.`, invalidation: 'WaveTrend crosses back.', management: mgmt(`${L(dir) ? 'under' : 'over'} the prior bar`, 'Exit on the opposite WaveTrend cross.', 20) } as Cand;
    }
    return null;
  },
});

const wtDots = make({
  id: 'wavetrend-dots',
  name: 'Market Cipher-style WaveTrend dots',
  family: SM,
  summary: 'Every WaveTrend wt1/wt2 cross printed as a dot: green dot = cross up below zero, red dot = cross down above zero. Lower-grade than the Cipher B extreme-zone version.',
  style: ['scalp', 'day'],
  minBars: 60,
  kind: 'reversion',
  params: [],
  prep: (s) => waveTrend(s),
  at: (c, s, i) => {
    const x = cross(c.wt1, c.wt2, i);
    if (!x || !moved(s, i)) return null;
    const dir: Dir = x > 0 ? 'long' : 'short';
    if (!(-sg(dir) * c.wt1[i] > 0)) return null;
    return { dir, state: 'triggered', stop: swingStop(s, i, dir, 5), reasons: [`WaveTrend ${L(dir) ? 'green' : 'red'} dot at ${f1(c.wt1[i])}`], checks: [['Dot in the extreme zone (beyond ±53)', Math.abs(c.wt1[i]) > 53]], how: `${side(dir)} at market.`, invalidation: 'The next dot prints the other colour.', management: mgmt(`${L(dir) ? 'under' : 'over'} the prior bar`, 'Exit on the opposite dot.', 15) } as Cand;
  },
});

// ── Trendline breakout + volume spike ────────────────────────────────────────

const trendlineVol = make({
  id: 'trendline-breakout-volume',
  name: 'Trendline breakout + volume spike',
  family: SM,
  summary: 'Down-trendline through the last two confirmed lower pivot highs (strength 4); buy the first close above the line on ≥ 2× relative volume. Mirror with an up-trendline through rising pivot lows.',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'breakout',
  params: [nParam('piv', 'Pivot strength', 4, 2, 15), nParam('vol', 'Volume spike (× avg)', 2, 1, 10, 0.1)],
  prep: (s, p) => ({ ph: s.pivH(num(p, 'piv')), pl: s.pivL(num(p, 'piv')) }),
  at: (c, s, i, p) => {
    for (const dir of DIRS) {
      const g = sg(dir);
      const pv = L(dir) ? c.ph : c.pl;
      const k2 = pv.p1[i];
      const k1 = pv.p2[i];
      if (k1 < 0 || k2 < 0) continue;
      const px = L(dir) ? s.h : s.l;
      if (!(g * (px[k1] - px[k2]) > 0)) continue; // descending highs (long) / rising lows (short)
      const slope = (px[k2] - px[k1]) / (k2 - k1);
      const line = (j: number) => px[k2] + slope * (j - k2);
      if (!(g * (s.c[i] - line(i)) > 0 && g * (s.c[i - 1] - line(i - 1)) <= 0)) continue;
      const rv = rvol(s, i);
      if (isNum(rv) && rv < num(p, 'vol')) continue;
      return { dir, state: 'triggered', stop: swingStop(s, i, dir, i - k2 + 1), reasons: [`Close through the trendline (${fp(line(i))}) drawn from ${L(dir) ? 'lower highs' : 'higher lows'}`, isNum(rv) ? `Volume spike ${f1(rv)}×` : 'Volume n/a'], how: `${side(dir)} at market (or on a retest of the line).`, invalidation: 'Close back inside the trendline.', management: mgmt(`${L(dir) ? 'under' : 'over'} the broken trendline, then each swing`) } as Cand;
    }
    return null;
  },
});

// ── Bull Market Support Band ─────────────────────────────────────────────────

interface Band {
  top: number[];
  bot: number[];
  src: string;
}

function bandFromHtf(s: Series, ctx: SetupContext): Band | null {
  const htf = ctx.htf;
  if (!htf || htf.bars.length < 30) return null;
  // HTF bars closed by each LTF bar's close (no look-ahead).
  const hb: SBar[] = htf.bars;
  const closes = hb.map((b) => b.c);
  const sm = sma(closes, 20);
  const em = ema(closes, 21);
  const top = new Array<number>(s.n).fill(NaN);
  const bot = new Array<number>(s.n).fill(NaN);
  let k = -1;
  for (let i = 0; i < s.n; i++) {
    const cut = s.t[i] + ctx.tfMs;
    while (k + 1 < hb.length && hb[k + 1].t + htf.tfMs <= cut) k++;
    if (k >= 0 && isNum(sm[k]) && isNum(em[k])) {
      top[i] = Math.max(sm[k], em[k]);
      bot[i] = Math.min(sm[k], em[k]);
    }
  }
  return { top, bot, src: 'HTF 20 SMA / 21 EMA' };
}

const bmsb = make({
  id: 'bull-market-support-band',
  name: 'Bull Market Support Band (20 SMA + 21 EMA, weekly)',
  family: SM,
  summary: 'Crypto-Twitter BMSB: weekly 20 SMA + 21 EMA band (from ctx.htf when supplied, else weekly-equivalent lengths on this timeframe). Long on a close reclaiming the band top after being below it; short on a close losing the band bottom.',
  style: ['swing', 'position'],
  minBars: 160,
  kind: 'trend',
  maxRiskAtr: 10,
  params: [],
  prep: (s, _p, ctx) => {
    const h = bandFromHtf(s, ctx);
    if (h) return h;
    const mult = Math.max(1, Math.min(7, Math.round((7 * DAY) / Math.max(ctx.tfMs, 1))));
    const sm = s.sma(20 * mult);
    const em = s.ema(21 * mult);
    return { top: sm.map((x, i) => Math.max(x, em[i])), bot: sm.map((x, i) => Math.min(x, em[i])), src: mult === 7 ? 'weekly-equivalent (140 SMA / 147 EMA on daily)' : `20/21 × ${mult} on this timeframe (no HTF supplied)` } as Band;
  },
  at: (b, s, i) => {
    for (const dir of DIRS) {
      const g = sg(dir);
      const edge = L(dir) ? b.top : b.bot;
      const at = s.atr(14);
      const st = (j: number) => (!isNum(edge[j]) || !isNum(at[j]) ? 0 : s.c[j] > b.top[j] + 0.25 * at[j] ? 1 : s.c[j] < b.bot[j] - 0.25 * at[j] ? -1 : 0);
      if (flip(i, st) === g && g * (s.c[i] - edge[i]) > 0) {
        const opp = L(dir) ? b.bot[i] : b.top[i];
        return { dir, state: 'triggered', stop: beyond(s, i, dir, opp, 0.3), reasons: [`Close ${L(dir) ? 'reclaimed' : 'lost'} the Bull Market Support Band (${b.src})`], how: `${side(dir)} at market; scale in on retests of the band.`, invalidation: `A weekly-equivalent close back ${L(dir) ? 'below' : 'above'} the band.`, management: mgmt(`${L(dir) ? 'under' : 'over'} the band`, 'Position trade: review only on higher-timeframe closes.') } as Cand;
      }
    }
    return null;
  },
});

// ── Pi Cycle Top / 2-Year MA multiplier (daily bars) ─────────────────────────

const piCycle = make({
  id: 'pi-cycle-top',
  name: 'Pi Cycle Top (111 DMA vs 2 × 350 DMA)',
  family: SM,
  summary: 'Daily bars only: the 111-day SMA crossing above 2 × the 350-day SMA has marked major BTC cycle tops → position-level sell / take-profit signal. Forming while the gap is < 3%.',
  style: ['position'],
  minBars: 360,
  kind: 'trend',
  maxRiskAtr: 12,
  params: [],
  prep: (s, _p, ctx) => (ctx.tfMs >= DAY ? { a: s.sma(111), b: s.sma(350).map((x) => 2 * x) } : null),
  at: (c, s, i) => {
    if (!c) return null;
    const base = { dir: 'short' as Dir, stop: swingStop(s, i, 'short', 30), reasons: ['Pi Cycle: 111 DMA vs 2×350 DMA'], invalidation: 'The 111 DMA falls back below 2×350 DMA within days while price makes new highs.', management: 'Position signal: scale out of longs / hedge in thirds over the following weeks; trail the hedge over the 50-day SMA.' };
    if (cross(c.a, c.b, i) === 1) return { ...base, state: 'triggered', reasons: [...base.reasons, '111 DMA crossed above 2×350 DMA (historic cycle-top signal)'], how: 'Take profit on spot / open a hedge short at market.' } as Cand;
    const gap = (c.b[i] - c.a[i]) / c.b[i];
    if (gap > 0 && gap < 0.03 && c.a[i] - c.a[i - 5] > c.b[i] - c.b[i - 5]) return { ...base, state: 'forming', entryType: 'limit', entry: s.h[i], reasons: [...base.reasons, `Gap ${(gap * 100).toFixed(2)}% and closing`], waitingFor: ['111 DMA to cross above 2×350 DMA'], how: 'Prepare to de-risk.', expires: 30 } as Cand;
    return null;
  },
});

const twoYear = make({
  id: 'two-year-ma-multiplier',
  name: '2-Year MA multiplier',
  family: SM,
  summary: 'Daily bars only: a close below the 2-year (730-day) SMA enters the historic accumulation zone (long, scale in); a close above 5 × the 2-year SMA is the historic distribution zone (take profit / short).',
  style: ['position'],
  minBars: 735,
  kind: 'reversion',
  maxRiskAtr: 15,
  fallbackAtr: 6,
  params: [],
  prep: (s, _p, ctx) => (ctx.tfMs >= DAY ? s.sma(730) : null),
  at: (m, s, i) => {
    if (!m || !isNum(m[i - 1])) return null;
    if (cross(s.c, m, i) === -1) return { dir: 'long', state: 'triggered', stop: s.c[i] * 0.7, reasons: [`Close below the 2-year MA ${fp(m[i])} (accumulation zone)`], how: 'Accumulate in tranches (DCA) while price stays below the 2-year MA.', invalidation: 'None for a position DCA; size so a further −30% is survivable.', management: 'Position: hold for the cycle; take profit in thirds as price approaches 5× the 2-year MA.' } as Cand;
    if (cross(s.c, m.map((x) => 5 * x), i) === 1) return { dir: 'short', state: 'triggered', stop: s.c[i] * 1.3, reasons: [`Close above 5 × the 2-year MA ${fp(5 * m[i])} (distribution zone)`], how: 'Take profit on longs / hedge.', invalidation: 'None for a position signal.', management: 'Scale out in thirds; re-enter only below the 2-year MA.' } as Cand;
    return null;
  },
});

// ── Gold presets ─────────────────────────────────────────────────────────────

const GOLD_VENUES = ['energy', 'hyperliquid'];
const GOLD_SYMBOLS = new Set(['xyz:GOLD', 'GOLD']);
export const isGold = (ctx: SetupContext): boolean => GOLD_SYMBOLS.has(ctx.symbol);

function goldTrigger(s: Series, i: number): { ok: boolean; reasons: string[] } {
  const e20 = s.ema(20);
  const e50 = s.ema(50);
  const e200 = s.ema(200);
  const trend = s.c[i] > e200[i] && e50[i] > e200[i];
  const fl = flip(i, sideState(s, s.c, e20, 0.1)) === 1;
  return { ok: trend && fl, reasons: ['Gold buy-only regime: price above EMA200 and EMA50 above EMA200', 'Pullback below EMA20 reclaimed on the close'] };
}

const goldBuyOnly = make({
  id: 'gold-buy-only-trend',
  name: 'Gold buy-only trend filter',
  family: SM,
  summary: 'Gold (xyz:GOLD / GOLD on energy & hyperliquid): longs only while price > EMA200 and EMA50 > EMA200; enter when a pullback below EMA20 is reclaimed by ≥ 0.1×ATR on the close.',
  style: ['day', 'swing'],
  venues: GOLD_VENUES,
  minBars: 220,
  kind: 'trend',
  params: [],
  prep: (_s, _p, ctx) => isGold(ctx),
  at: (gold, s, i) => {
    if (!gold) return null;
    const t = goldTrigger(s, i);
    if (!t.ok) return null;
    return { dir: 'long', state: 'triggered', stop: swingStop(s, i, 'long', 8), reasons: t.reasons, how: 'Buy at market (shorts are disabled by this preset).', invalidation: 'A close below EMA50.', management: mgmt('under EMA20') } as Cand;
  },
});

const gold50 = make({
  id: 'gold-50pip-target',
  name: 'Gold 50-pip ($5) daily target',
  family: SM,
  summary: 'Same gold buy-only trigger, at most once per UTC day, with a single fixed target of +$5 (50 pips) and a stop no wider than $5.',
  style: ['day'],
  venues: GOLD_VENUES,
  minBars: 220,
  kind: 'trend',
  minRiskAtr: 0.1,
  params: [nParam('target', 'Target ($)', 5, 0.5, 50, 0.5)],
  prep: (_s, _p, ctx) => isGold(ctx),
  at: (gold, s, i, p) => {
    if (!gold || !goldTrigger(s, i).ok) return null;
    const day = Math.floor(s.t[i] / DAY);
    for (let j = i - 1; j >= 0 && Math.floor(s.t[j] / DAY) === day; j--) if (goldTrigger(s, j).ok) return null;
    const tgt = num(p, 'target');
    if (0.1 * s.atr(14)[i] > tgt) return null; // volatility too high for a fixed $-target scalp
    return { dir: 'long', state: 'triggered', stop: Math.max(swingStop(s, i, 'long', 8), s.c[i] - tgt), fixedTargets: [s.c[i] + tgt], noAutoTargets: true, reasons: [...goldTrigger(s, i).reasons, `Daily target +$${tgt} (50 pips)`], how: 'Buy at market; one trade per day.', invalidation: 'A close below EMA50.', management: `Take the whole position at +$${tgt}; move the stop to breakeven at +$${tgt / 2}; stop trading for the day once the target is hit.`, meta: { dailyTarget: tgt } } as Cand;
  },
});

export const SOCIAL_DETECTORS: Detector[] = [scalpEmaRsi, scalpStochBb, threeEma, ema200Macd, coinFlip, utBotHa, stEmaRsi, halfHull, sqzLb, cipherB, wtDots, trendlineVol, bmsb, piCycle, twoYear, goldBuyOnly, gold50];
