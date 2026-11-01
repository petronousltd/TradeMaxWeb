/**
 * LIST B §1 — more indicator systems: TTM squeeze / Keltner breakout, Heikin Ashi, Williams %R, CCI ±100,
 * AO saucer & twin peaks, Alligator + fractals, Hull/ALMA/KAMA direction, GMMA / triple-EMA ribbon,
 * pivot points (classic, Camarilla, Woodie, Fibonacci), Chandelier entries, linear-regression channel,
 * STC, Fisher, QQE, OBV / A-D divergence, MFI reversals, Donchian midline.
 */
import { alma, linreg, pivotLevels, PivotKind } from '../../../indicators/library';
import { Detector, Dir, Params } from '../../types';
import { divergence, oscReversal } from './classic';
import { accDist, awesome, cci, chandelier, fisherTransform, fractals, heikinAshi, hull, isNum, kama, mfi, obv, qqe, smma, stc, ttmMomentum, williamsR, woodieLevels } from './math';
import { Series } from './series';
import { beyond, Cand, cross, Family, flip, moved, fp, f1, make, mgmt, nParam, num, sg, side, sideState, swingStop } from './frame';

const TI: Family = 'Technical indicator';
const L = (d: Dir) => d === 'long';
const DIRS: Dir[] = ['long', 'short'];

// ── TTM squeeze ──────────────────────────────────────────────────────────────

const ttm = make({
  id: 'ttm-squeeze',
  name: 'TTM squeeze (BB inside Keltner)',
  family: TI,
  summary: 'Squeeze ON while BB(20,2) sits inside KC(20, 1.5×ATR); trade the release ("fire") after ≥ 5 squeeze bars in the direction of the momentum histogram (rising).',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'breakout',
  params: [nParam('len', 'Length', 20, 5, 100), nParam('bb', 'BB StdDev', 2, 1, 4, 0.1), nParam('kc', 'KC ATR multiple', 1.5, 0.5, 4, 0.1), nParam('min', 'Min squeeze bars', 5, 1, 50)],
  prep: (s, p) => {
    const len = num(p, 'len');
    return s.get(`ttm:${len}:${num(p, 'bb')}:${num(p, 'kc')}`, () => {
      const b = s.bb(len, num(p, 'bb'));
      const m = s.sma(len);
      const a = s.atr(len);
      const on = b.upper.map((u, i) => isNum(u) && isNum(a[i]) && u < m[i] + num(p, 'kc') * a[i] && b.lower[i] > m[i] - num(p, 'kc') * a[i]);
      const run = new Int32Array(s.n);
      for (let i = 0; i < s.n; i++) run[i] = on[i] ? (i > 0 ? run[i - 1] : 0) + 1 : 0;
      return { on, run, mom: ttmMomentum(s.d, len), basis: m };
    });
  },
  at: (c, s, i, p) => {
    const a = s.atr(14)[i];
    const box = (end: number, n: number) => {
      let hi = -Infinity;
      let lo = Infinity;
      for (let j = end - n + 1; j <= end; j++) {
        hi = Math.max(hi, s.h[j]);
        lo = Math.min(lo, s.l[j]);
      }
      return { hi, lo };
    };
    const m = c.mom[i];
    if (!isNum(m) || !isNum(c.mom[i - 1])) return null;
    if (!c.on[i] && c.on[i - 1] && c.run[i - 1] >= num(p, 'min')) {
      const dir: Dir = m > 0 ? 'long' : 'short';
      const g = sg(dir);
      const bx = box(i - 1, c.run[i - 1]);
      return {
        dir,
        state: 'triggered',
        stop: L(dir) ? Math.max(bx.lo, c.basis[i] - a) - 0.2 * a : Math.min(bx.hi, c.basis[i] + a) + 0.2 * a,
        targets: [s.c[i] + g * (bx.hi - bx.lo)],
        reasons: [`Squeeze fired after ${c.run[i - 1]} bars`, `Momentum ${L(dir) ? 'positive' : 'negative'} (${fp(m)})`],
        checks: [[`Momentum ${L(dir) ? 'rising' : 'falling'}`, g * (m - c.mom[i - 1]) > 0]],
        how: `${side(dir)} at market on the bar the squeeze released.`,
        invalidation: 'Momentum flips sign within 2 bars.',
        management: mgmt(`${L(dir) ? 'under' : 'over'} the 21 EMA`, 'TTM exit: close the rest when the histogram prints two consecutive weaker bars.'),
        meta: { squeezeBars: c.run[i - 1] },
      };
    }
    if (c.on[i] && c.run[i] >= num(p, 'min')) {
      const dir: Dir = m >= 0 ? 'long' : 'short';
      const bx = box(i, c.run[i]);
      return {
        dir,
        state: 'forming',
        entryType: 'stop',
        entry: L(dir) ? bx.hi : bx.lo,
        anchor: i - c.run[i] + 1,
        stop: L(dir) ? bx.lo - 0.2 * a : bx.hi + 0.2 * a,
        reasons: [`Squeeze ON for ${c.run[i]} bars (BB inside Keltner)`, `Momentum leaning ${L(dir) ? 'up' : 'down'}`],
        waitingFor: ['The squeeze to fire (BB back outside KC)', `Momentum ${L(dir) ? 'above zero and rising' : 'below zero and falling'}`],
        how: `Stop entry beyond the squeeze box (${fp(bx.lo)}–${fp(bx.hi)}) once it fires.`,
        invalidation: 'The squeeze fires in the opposite direction.',
        management: mgmt('under the 21 EMA'),
        expires: 30,
      };
    }
    return null;
  },
});

const keltnerBreak = make({
  id: 'keltner-breakout',
  name: 'Keltner channel breakout',
  family: TI,
  summary: 'First close outside KC(EMA20 ± 2×ATR10); trail under the middle line. Forming when price closes within 0.3 ATR of the band.',
  style: ['day', 'swing'],
  minBars: 40,
  kind: 'breakout',
  params: [nParam('len', 'EMA length', 20, 5, 100), nParam('mult', 'ATR multiple', 2, 0.5, 5, 0.1), nParam('atr', 'ATR length', 10, 2, 50)],
  prep: (s, p) => s.keltner(num(p, 'len'), num(p, 'mult'), num(p, 'atr')),
  at: (k, s, i) => {
    const a = s.atr(14)[i];
    const adx = s.dmi(14).adx;
    for (const dir of DIRS) {
      const g = sg(dir);
      const band = L(dir) ? k.upper : k.lower;
      if (!isNum(band[i - 1])) continue;
      const base = {
        dir,
        stop: g * (s.c[i] - k.basis[i]) > 0.3 * a ? k.basis[i] - g * 0.1 * a : swingStop(s, i, dir, 5),
        invalidation: 'A close back inside the channel beyond the middle line.',
        management: mgmt(`${L(dir) ? 'under' : 'over'} the Keltner middle line (EMA)`, 'Exit on a close beyond the middle line.'),
      };
      if (g * (s.c[i] - band[i]) > 0 && g * (s.c[i - 1] - band[i - 1]) <= 0)
        return { ...base, state: 'triggered', reasons: [`Close ${L(dir) ? 'above' : 'below'} the Keltner ${L(dir) ? 'upper' : 'lower'} band ${fp(band[i])}`], checks: [['ADX rising', adx[i] > adx[i - 3]]], how: `${side(dir)} at market on the breakout close.` } as Cand;
      if (g * (band[i] - s.c[i]) >= 0 && g * (band[i] - s.c[i]) < 0.3 * a)
        return { ...base, state: 'forming', entryType: 'stop', entry: band[i], reasons: [`Price pressing the Keltner ${L(dir) ? 'upper' : 'lower'} band`], waitingFor: [`A close beyond ${fp(band[i])}`], how: 'Stop entry at the band.' } as Cand;
    }
    return null;
  },
});

// ── Heikin Ashi trend riding ─────────────────────────────────────────────────

const haTrend = make({
  id: 'heikin-ashi-trend',
  name: 'Heikin Ashi trend riding',
  family: TI,
  summary: 'Enter on the first Heikin Ashi candle of the new colour after ≥ 3 opposite candles (strongest with no lower/upper wick); stay in until the colour flips.',
  style: ['day', 'swing'],
  minBars: 30,
  kind: 'trend',
  params: [nParam('opp', 'Min opposite candles before', 3, 1, 20)],
  prep: (s) => s.get('ha', () => heikinAshi(s.d)),
  at: (ha, s, i, p) => {
    const n = num(p, 'opp');
    if (i < n + 1 || !moved(s, i)) return null;
    const a = s.atr(14)[i];
    const col = (j: number) => (ha.c[j] > ha.o[j] ? 1 : ha.c[j] < ha.o[j] ? -1 : 0);
    for (const dir of DIRS) {
      const g = sg(dir);
      let opp = 0;
      for (let j = i - 1; j >= 0 && col(j) === -g && opp < 50; j--) opp++;
      const noWick = L(dir) ? ha.o[i] - ha.l[i] <= 0.02 * a : ha.h[i] - ha.o[i] <= 0.02 * a;
      const base = {
        dir,
        stop: swingStop(s, i, dir, n + 1),
        invalidation: 'The next Heikin Ashi candle flips back.',
        management: mgmt(`${L(dir) ? 'under' : 'over'} each Heikin Ashi candle's ${L(dir) ? 'low' : 'high'}`, `Exit everything on the first ${L(dir) ? 'red' : 'green'} Heikin Ashi candle.`),
      };
      if (col(i) === g && opp >= n)
        return { ...base, state: 'triggered', reasons: [`Heikin Ashi turned ${L(dir) ? 'green' : 'red'} after ${opp} ${L(dir) ? 'red' : 'green'} candles`], checks: [[`No ${L(dir) ? 'lower' : 'upper'} wick (strong candle)`, noWick]], how: `${side(dir)} at market on the colour-flip close.` } as Cand;
      // forming: still opposite colour but the candle body is shrinking with a wick toward our side
      if (col(i) === -g && opp + 1 >= n) {
        const body = Math.abs(ha.c[i] - ha.o[i]);
        const body1 = Math.abs(ha.c[i - 1] - ha.o[i - 1]);
        const wick = L(dir) ? ha.h[i] - Math.max(ha.o[i], ha.c[i]) : Math.min(ha.o[i], ha.c[i]) - ha.l[i];
        if (body < body1 && wick > 0.1 * a)
          return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: [`${opp + 1} ${L(dir) ? 'red' : 'green'} Heikin Ashi candles with shrinking bodies and a ${L(dir) ? 'top' : 'bottom'} wick`], waitingFor: [`A ${L(dir) ? 'green' : 'red'} Heikin Ashi close`], how: 'Wait for the colour flip.' } as Cand;
      }
    }
    return null;
  },
});

// ── Oscillators via the shared reversal factory ──────────────────────────────

const willr = oscReversal({ id: 'williams-r', name: 'Williams %R reversal', label: '%R(14)', summary: 'Buy when Williams %R(14) closes back above −80 after being oversold, sell when it closes back below −20.', len: 14, lo: -80, hi: -20, min: -100, max: 0, calc: (s, len) => williamsR(s.d, len) });
const cciRev = oscReversal({ id: 'cci-reversal', name: 'CCI ±100 reversal', label: 'CCI(20)', summary: 'Buy when CCI(20) closes back above −100 from below, sell when it closes back below +100 from above.', len: 20, lo: -100, hi: 100, min: -400, max: 400, calc: (s, len) => cci(s.d, len) });
const mfiRev = oscReversal({ id: 'mfi-reversal', name: 'MFI reversal (20/80)', label: 'MFI(14)', summary: 'Volume-weighted RSI: buy when MFI(14) closes back above 20, sell when it closes back below 80.', len: 14, lo: 20, hi: 80, min: 1, max: 99, calc: (s, len) => mfi(s.d, len) });

const cciBreak = make({
  id: 'cci-breakout',
  name: 'CCI ±100 breakout',
  family: TI,
  summary: 'Momentum: buy when CCI(20) closes above +100 (from below), sell when it closes below −100. Forming while CCI climbs through 50…100.',
  style: ['day', 'swing'],
  minBars: 50,
  kind: 'breakout',
  params: [nParam('len', 'Length', 20, 5, 100), nParam('lvl', 'Level', 100, 50, 300)],
  prep: (s, p) => s.get(`cci:${num(p, 'len')}`, () => cci(s.d, num(p, 'len'))),
  at: (x, s, i, p) => {
    const lv = num(p, 'lvl');
    if (!moved(s, i)) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      const base = { dir, stop: swingStop(s, i, dir, 8), invalidation: `CCI falls back ${L(dir) ? 'below' : 'above'} ${g * lv}.`, management: mgmt(`${L(dir) ? 'under' : 'over'} the prior bar`, `Exit the rest when CCI crosses back through 0.`) };
      if (cross(x, g * lv, i) === g) return { ...base, state: 'triggered', reasons: [`CCI closed ${L(dir) ? 'above +' : 'below −'}${lv} (${f1(x[i])})`], how: `${side(dir)} at market on the close.` } as Cand;
      if (g * x[i] > lv / 2 && g * x[i] <= lv && g * (x[i] - x[i - 1]) > 0) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: [`CCI ${f1(x[i])} rising toward ${g * lv}`], waitingFor: [`CCI close ${L(dir) ? 'above +' : 'below −'}${lv}`], how: 'Stop entry beyond this bar.' } as Cand;
    }
    return null;
  },
});

// ── Awesome Oscillator saucer / twin peaks ───────────────────────────────────

const aoSaucer = make({
  id: 'ao-saucer',
  name: 'Awesome Oscillator saucer',
  family: TI,
  summary: 'Bill Williams: AO above zero, two falling (red) bars then a rising (green) bar → buy; mirror below zero for sells.',
  style: ['day', 'swing'],
  minBars: 50,
  kind: 'trend',
  params: [],
  prep: (s) => s.get('ao', () => awesome(s.d)),
  at: (ao, s, i) => {
    if (i < 4 || !isNum(ao[i - 3])) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      const side0 = g * ao[i] > 0 && g * ao[i - 1] > 0 && g * ao[i - 2] > 0;
      const reds = g * (ao[i - 2] - ao[i - 3]) < 0 && g * (ao[i - 1] - ao[i - 2]) < 0;
      const base = { dir, stop: swingStop(s, i, dir, 5), invalidation: `AO crosses ${L(dir) ? 'below' : 'above'} zero.`, management: mgmt(`${L(dir) ? 'under' : 'over'} the latest fractal`, 'Exit on an AO zero-line cross against the trade.') };
      if (side0 && reds && g * (ao[i] - ao[i - 1]) > 0) return { ...base, state: 'triggered', reasons: [`AO ${L(dir) ? 'above' : 'below'} zero: two ${L(dir) ? 'red' : 'green'} bars then a ${L(dir) ? 'green' : 'red'} bar (saucer)`], how: `${side(dir)} at market (or stop beyond the signal bar).` } as Cand;
      if (g * ao[i] > 0 && g * ao[i - 1] > 0 && g * (ao[i] - ao[i - 1]) < 0 && g * (ao[i - 1] - ao[i - 2]) < 0)
        return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: ['Two counter-trend AO bars on the trend side of zero'], waitingFor: [`A ${L(dir) ? 'green (rising)' : 'red (falling)'} AO bar`], how: 'Wait for the AO colour change.' } as Cand;
    }
    return null;
  },
});

const aoTwin = make({
  id: 'ao-twin-peaks',
  name: 'Awesome Oscillator twin peaks',
  family: TI,
  summary: 'Bullish: two AO troughs below zero, the second shallower, AO stays below zero between them, then a rising bar → buy. Mirror above zero for sells.',
  style: ['day', 'swing'],
  minBars: 80,
  kind: 'reversion',
  params: [nParam('max', 'Max bars between peaks', 60, 5, 200)],
  prep: (s) => s.get('ao', () => awesome(s.d)),
  at: (ao, s, i, p) => {
    if (i < 5 || !isNum(ao[i - 2])) return null;
    for (const dir of DIRS) {
      const g = sg(dir); // long: troughs below zero → work on −g·ao > 0
      const v = (j: number) => -g * ao[j]; // depth on the far side of zero (positive)
      // bar i rises (long) off a trough at i−1
      if (!(v(i) < v(i - 1) && v(i - 1) > v(i - 2) && v(i - 1) > 0 && v(i) > 0)) continue;
      const t2 = i - 1;
      let start = t2;
      while (start > 0 && v(start - 1) > 0 && t2 - start < num(p, 'max')) start--;
      // first trough = deepest point in [start, t2-3] followed by a peak back toward zero
      let t1 = -1;
      let best = -Infinity;
      for (let j = start; j <= t2 - 3; j++)
        if (v(j) > best) {
          best = v(j);
          t1 = j;
        }
      if (t1 < 0 || !(v(t1) > v(t2))) continue;
      let peak = Infinity;
      for (let j = t1 + 1; j < t2; j++) peak = Math.min(peak, v(j));
      if (!(peak < v(t2) * 0.9)) continue;
      return {
        dir,
        state: 'triggered',
        stop: swingStop(s, i, dir, i - t1 + 1),
        reasons: [`AO twin ${L(dir) ? 'troughs' : 'peaks'} ${L(dir) ? 'below' : 'above'} zero, the second shallower`, `AO turned ${L(dir) ? 'up' : 'down'} after the second ${L(dir) ? 'trough' : 'peak'}`],
        how: `${side(dir)} at market on the AO turn.`,
        invalidation: `AO makes a ${L(dir) ? 'lower trough' : 'higher peak'} than the first.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} the latest fractal`, 'Exit when AO crosses zero and then turns against the trade.'),
        meta: { firstPeak: s.t[t1], secondPeak: s.t[t2] },
      } as Cand;
    }
    return null;
  },
});

// ── Alligator + fractals ─────────────────────────────────────────────────────

const alligator = make({
  id: 'alligator-fractals',
  name: 'Alligator + fractals',
  family: TI,
  summary: 'Bill Williams: Alligator (SMMA 13/8/5 of hl2, shifted 8/5/3) mouth open (lips > teeth > jaw) and a close beyond the latest fractal that sits outside the teeth.',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'trend',
  params: [],
  prep: (s) =>
    s.get('alligator', () => {
      const hl2 = s.h.map((h, i) => (h + s.l[i]) / 2);
      const sh = (x: number[], k: number) => x.map((_, i) => (i >= k ? x[i - k] : NaN));
      return { jaw: sh(smma(hl2, 13), 8), teeth: sh(smma(hl2, 8), 5), lips: sh(smma(hl2, 5), 3), fr: fractals(s.d, 2) };
    }),
  at: (c, s, i) => {
    const a = s.atr(14)[i];
    for (const dir of DIRS) {
      const g = sg(dir);
      const open = (j: number) => g * (c.lips[j] - c.teeth[j]) > 0 && g * (c.teeth[j] - c.jaw[j]) > 0;
      const frac = L(dir) ? c.fr.up[i] : c.fr.dn[i];
      const fIdx = L(dir) ? c.fr.upIdx[i] : c.fr.dnIdx[i];
      if (!open(i) || !isNum(frac) || !(g * (frac - c.teeth[i]) > 0)) continue;
      const opp = L(dir) ? c.fr.dn[i] : c.fr.up[i];
      const stop = isNum(opp) && g * (s.c[i] - opp) > 0 ? beyond(s, i, dir, opp) : c.jaw[i] - g * 0.2 * a;
      const base = { dir, stop, invalidation: 'The Alligator lines cross (mouth closes) before the break.', management: mgmt(`${L(dir) ? 'under' : 'over'} the Alligator teeth (red line)`, 'Exit on a close beyond the teeth.') };
      if (g * (s.c[i] - frac) > 0 && g * (s.c[i - 1] - frac) <= 0) return { ...base, state: 'triggered', reasons: ['Alligator mouth open in the trade direction', `Close beyond the ${L(dir) ? 'up' : 'down'} fractal ${fp(frac)}`], how: `${side(dir)} at market (Williams used a stop at the fractal).` } as Cand;
      if (g * (frac - s.c[i]) > 0 && g * (frac - s.c[i]) < 1.5 * a)
        return { ...base, state: 'forming', entryType: 'stop', entry: frac, anchor: fIdx, reasons: ['Alligator mouth open', `Valid ${L(dir) ? 'up' : 'down'} fractal ${fp(frac)} outside the teeth`], waitingFor: [`A close beyond the fractal ${fp(frac)}`], how: `Stop order at the fractal ${fp(frac)}.` } as Cand;
    }
    return null;
  },
});

// ── Hull / ALMA / KAMA direction ─────────────────────────────────────────────

function maTurn(id: string, name: string, label: string, calc: (s: Series, p: Params) => number[], params: ReturnType<typeof nParam>[], minSlope = 0): Detector {
  return make({
    id,
    name,
    family: TI,
    summary: `Enter when the ${label} turns up (down) with price on the same side; trail under the MA, exit when it turns back.`,
    style: ['day', 'swing'],
    minBars: 80,
    kind: 'trend',
    params: [...params, nParam('minSlope', 'Slope that counts as a turn (ATR / bar)', minSlope, 0, 1, 0.005)],
    prep: (s, p) => s.get(`${id}:${params.map((d) => p[d.key]).join(':')}`, () => calc(s, p)),
    at: (ma, s, i, p) => {
      if (i < 3 || !isNum(ma[i - 2])) return null;
      const at = s.atr(14);
      const ms = num(p, 'minSlope');
      const slopeSt = (j: number) => {
        const d = ma[j] - ma[j - 1];
        return !isNum(d) || !isNum(at[j]) ? 0 : d >= ms * at[j] ? 1 : d <= -ms * at[j] ? -1 : 0;
      };
      for (const dir of DIRS) {
        const g = sg(dir);
        const d0 = ma[i] - ma[i - 1];
        const d1 = ma[i - 1] - ma[i - 2];
        const base = { dir, stop: swingStop(s, i, dir, 8), invalidation: `The ${label} turns back.`, management: mgmt(`${L(dir) ? 'under' : 'over'} the ${label}`, `Exit when the ${label} turns ${L(dir) ? 'down' : 'up'}.`), meta: { ma: ma[i] } };
        if (flip(i, slopeSt) === g && g * (s.c[i] - ma[i]) > 0) return { ...base, state: 'triggered', reasons: [`${label} turned ${L(dir) ? 'up' : 'down'} (${fp(ma[i])})`, `Close ${L(dir) ? 'above' : 'below'} the ${label}`], how: `${side(dir)} at market on the turn.` } as Cand;
        if (g * d0 < 0 && Math.abs(d0) < 0.5 * Math.abs(d1) && g * (s.c[i] - ma[i]) > 0)
          return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: [`${label} flattening with price ${L(dir) ? 'above' : 'below'} it`], waitingFor: [`The ${label} to turn ${L(dir) ? 'up' : 'down'}`], how: 'Wait for the slope change on a closed bar.' } as Cand;
      }
      return null;
    },
  });
}

const hullDir = maTurn('hma-direction', 'Hull MA direction', 'HMA(55)', (s, p) => hull(s.c, num(p, 'len')), [nParam('len', 'Length', 55, 5, 300)], 0.01);
const almaDir = maTurn('alma-direction', 'ALMA direction', 'ALMA(50)', (s, p) => alma(s.c, num(p, 'len'), num(p, 'offset'), num(p, 'sigma')), [nParam('len', 'Length', 50, 5, 300), nParam('offset', 'Offset', 0.85, 0, 1, 0.05), nParam('sigma', 'Sigma', 6, 1, 20)], 0.01);
const kamaDir = maTurn('kama-direction', 'KAMA direction', 'KAMA(10,2,30)', (s, p) => kama(s.c, num(p, 'len'), num(p, 'fast'), num(p, 'slow')), [nParam('len', 'ER length', 10, 2, 100), nParam('fast', 'Fast', 2, 1, 20), nParam('slow', 'Slow', 30, 5, 100)], 0.03);

// ── GMMA and triple-EMA ribbon ───────────────────────────────────────────────

const SHORT_G = [3, 5, 8, 10, 12, 15];
const LONG_G = [30, 35, 40, 45, 50, 60];

const gmma = make({
  id: 'gmma',
  name: 'Guppy multiple MA (GMMA)',
  family: TI,
  summary: 'All six short EMAs (3–15) separate above all six long EMAs (30–60) while the long group rises → buy; mirror for sells. Forming while the groups are crossing.',
  style: ['swing', 'day'],
  minBars: 90,
  kind: 'trend',
  params: [],
  prep: (s) => ({ sg: SHORT_G.map((l) => s.ema(l)), lg: LONG_G.map((l) => s.ema(l)) }),
  at: (c, s, i) => {
    const ext = (arr: number[][], j: number, max: boolean) => {
      let x = max ? -Infinity : Infinity;
      for (const a of arr) x = max ? Math.max(x, a[j]) : Math.min(x, a[j]);
      return x;
    };
    const avg = (arr: number[][], j: number) => arr.reduce((t, a) => t + a[j], 0) / arr.length;
    if (!isNum(c.lg[5][i - 3])) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      const at = s.atr(14);
      const sep = (j: number) => (L(dir) ? ext(c.sg, j, false) - ext(c.lg, j, true) : ext(c.lg, j, false) - ext(c.sg, j, true)) >= 0.05 * at[j];
      const opp = (j: number) => (L(dir) ? ext(c.lg, j, false) - ext(c.sg, j, true) : ext(c.sg, j, false) - ext(c.lg, j, true)) >= 0.05 * at[j];
      const st = (j: number) => (sep(j) ? 1 : opp(j) ? -1 : 0);
      const rising = g * (avg(c.lg, i) - avg(c.lg, i - 3)) > 0;
      const longEdge = L(dir) ? ext(c.lg, i, false) : ext(c.lg, i, true);
      const base = { dir, stop: g * (s.c[i] - longEdge) > 0 ? longEdge - g * 0.2 * s.atr(14)[i] : swingStop(s, i, dir, 10), invalidation: 'The short group falls back into the long group.', management: mgmt(`${L(dir) ? 'under' : 'over'} the long GMMA group`, 'Exit when the short group crosses back through the long group.') };
      if (flip(i, st) === 1 && rising) return { ...base, state: 'triggered', reasons: [`All short EMAs ${L(dir) ? 'above' : 'below'} all long EMAs`, `Long group ${L(dir) ? 'rising' : 'falling'}`], how: `${side(dir)} at market on the separation close.` } as Cand;
      if (!sep(i) && g * (avg(c.sg, i) - avg(c.lg, i)) > 0 && rising) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: ['Short GMMA group crossing through the long group'], waitingFor: [`Every short EMA ${L(dir) ? 'above' : 'below'} every long EMA`], how: 'Wait for full separation.' } as Cand;
    }
    return null;
  },
});

const ribbon = make({
  id: 'ema-ribbon',
  name: 'Triple EMA ribbon (8/21/55)',
  family: TI,
  summary: 'EMAs 8 > 21 > 55 newly stacked with price above the 8 → buy (mirror for sells). Forming when 8 > 21 and 21 is within 0.3 ATR of 55.',
  style: ['day', 'swing'],
  minBars: 80,
  kind: 'trend',
  params: [nParam('a', 'Fast', 8, 2, 50), nParam('b', 'Mid', 21, 5, 100), nParam('c', 'Slow', 55, 10, 300)],
  prep: (s, p) => ({ e1: s.ema(num(p, 'a')), e2: s.ema(num(p, 'b')), e3: s.ema(num(p, 'c')) }),
  at: (c, s, i) => {
    const a = s.atr(14)[i];
    for (const dir of DIRS) {
      const g = sg(dir);
      const m = (j: number) => 0.05 * s.atr(14)[j];
      const stk = (j: number, h: number) => h * (c.e1[j] - c.e2[j]) >= m(j) && h * (c.e2[j] - c.e3[j]) >= m(j);
      const st = (j: number) => (stk(j, g) ? 1 : stk(j, -g) ? -1 : 0);
      const base = { dir, stop: g * (s.c[i] - c.e3[i]) > 0 ? c.e3[i] - g * 0.2 * a : swingStop(s, i, dir, 10), invalidation: 'The ribbon un-stacks.', management: mgmt(`${L(dir) ? 'under' : 'over'} the middle EMA`, 'Exit when the fast EMA crosses the middle EMA.') };
      if (flip(i, st) === 1 && g * (s.c[i] - c.e1[i]) > 0) return { ...base, state: 'triggered', reasons: ['EMA ribbon stacked in the trade direction', `Close ${L(dir) ? 'above' : 'below'} the fast EMA`], how: `${side(dir)} at market.` } as Cand;
      if (g * (c.e1[i] - c.e2[i]) > 0 && g * (c.e2[i] - c.e3[i]) <= 0 && Math.abs(c.e2[i] - c.e3[i]) < 0.3 * a) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: ['Fast EMA leading; middle EMA about to cross the slow'], waitingFor: [`Middle EMA ${L(dir) ? 'above' : 'below'} the slow EMA`], how: 'Wait for the full stack.' } as Cand;
    }
    return null;
  },
});

// ── Pivot points ─────────────────────────────────────────────────────────────

type PvKind = 'classic' | 'camarilla' | 'woodie' | 'fibonacci';
interface PvLevels {
  names: string[];
  lv: Float64Array[];
  /** Index of the first bar of each bar's pivot period. */
  pstart: Int32Array;
}

function pivotSeries(s: Series, kind: PvKind): PvLevels {
  return s.get(`pv:${kind}`, () => {
    let dt = Infinity;
    for (let i = Math.max(1, s.n - 20); i < s.n; i++) if (s.t[i] - s.t[i - 1] > 0) dt = Math.min(dt, s.t[i] - s.t[i - 1]);
    const DAY = 86_400_000;
    const per = (t: number) => (dt < DAY ? Math.floor(t / DAY) : Math.floor((t / DAY + 3) / 7));
    const names = kind === 'woodie' ? ['S2', 'S1', 'P', 'R1', 'R2'] : kind === 'camarilla' ? ['S4', 'S3', 'S2', 'S1', 'R1', 'R2', 'R3', 'R4'] : ['S3', 'S2', 'S1', 'P', 'R1', 'R2', 'R3'];
    const lv = names.map(() => new Float64Array(s.n).fill(NaN));
    const pstart = new Int32Array(s.n);
    let ps = 0;
    let cur = NaN;
    let seen = 0;
    let H = -Infinity;
    let Lo = Infinity;
    let C = NaN;
    let have: number[] | null = null;
    for (let i = 0; i < s.n; i++) {
      const pd = per(s.t[i]);
      if (pd !== cur) {
        if (isNum(cur) && seen >= 1) {
          if (kind === 'woodie') {
            const w = woodieLevels(H, Lo, C);
            have = [w.S2, w.S1, w.P, w.R1, w.R2];
          } else {
            const k: PivotKind = kind === 'camarilla' ? 'Camarilla' : kind === 'fibonacci' ? 'Fibonacci' : 'Traditional';
            const r = pivotLevels(k, H, Lo, C);
            have = names.map((nm) => r[nm as keyof typeof r]);
          }
        }
        if (isNum(cur)) seen++;
        cur = pd;
        ps = i;
        H = -Infinity;
        Lo = Infinity;
      }
      H = Math.max(H, s.h[i]);
      Lo = Math.min(Lo, s.l[i]);
      C = s.c[i];
      pstart[i] = ps;
      if (have) for (let k = 0; k < names.length; k++) lv[k][i] = have[k];
    }
    return { names, lv, pstart };
  });
}

function pivotDetector(kind: PvKind, label: string): Detector {
  const cam = kind === 'camarilla';
  return make({
    id: `pivots-${kind}`,
    name: `${label} pivot points bounce / break`,
    family: TI,
    summary: cam
      ? 'Camarilla (prior day; prior week on daily+ charts): fade rejections of L3/H3, trade closes through H4/L4. Targets = next level.'
      : `${label} pivots (prior day; prior week on daily+ charts): buy a bullish rejection of a level from above (bounce) or a close up through a level (break); mirror for sells. Targets = next levels.`,
    style: ['scalp', 'day'],
    minBars: 30,
    kind: 'reversion',
    params: [nParam('tol', 'Touch tolerance (ATR)', 0.1, 0, 1, 0.05), nParam('near', 'Forming distance (ATR)', 0.3, 0.05, 2, 0.05)],
    prep: (s) => pivotSeries(s, kind),
    at: (pv, s, i, p) => {
      const a = s.atr(14)[i];
      const tol = num(p, 'tol') * a;
      const near = num(p, 'near') * a;
      const vals: { nm: string; x: number }[] = [];
      for (let k = 0; k < pv.names.length; k++) if (isNum(pv.lv[k][i])) vals.push({ nm: pv.names[k], x: pv.lv[k][i] });
      if (vals.length < 3) return null;
      vals.sort((x, y) => x.x - y.x);
      const out: Cand[] = [];
      for (const dir of DIRS) {
        const g = sg(dir);
        const bounceOk = (nm: string) => (cam ? nm === (L(dir) ? 'S3' : 'R3') : true);
        const breakOk = (nm: string) => (cam ? nm === (L(dir) ? 'R4' : 'S4') : true);
        const next = (x: number) => {
          const r: number[] = [];
          for (const v of L(dir) ? vals : [...vals].reverse()) if (g * (v.x - x) > 0.25 * a) r.push(v.x);
          return r.slice(0, 2);
        };
        let best: Cand | null = null;
        for (const v of vals) {
          const lvl = v.x;
          // bounce: came from our side, tagged the level, closed back with a rejection bar
          const tagged = L(dir) ? s.l[i] <= lvl + tol : s.h[i] >= lvl - tol;
          // first test of the level this period, with a real rejection wick (≥ 40% of the bar)
          let tested = false;
          let crossed = false;
          for (let j = pv.pstart[i]; j < i; j++) {
            if (L(dir) ? s.l[j] <= lvl + tol : s.h[j] >= lvl - tol) tested = true;
            if (g * (s.c[j] - lvl) > 0 && j > pv.pstart[i] && g * (s.c[j - 1] - lvl) <= 0) crossed = true;
          }
          const rng = s.h[i] - s.l[i];
          const wick = L(dir) ? Math.min(s.o[i], s.c[i]) - s.l[i] : s.h[i] - Math.max(s.o[i], s.c[i]);
          const rejection = rng > 0 && wick >= 0.4 * rng;
          const fromSide = g * (s.o[i] - lvl) > 0 || g * (s.c[i - 1] - lvl) > 0;
          if (bounceOk(v.nm) && tagged && !tested && rejection && fromSide && g * (s.c[i] - lvl) > 0 && g * (s.c[i] - s.o[i]) > 0) {
            best = {
              dir,
              state: 'triggered',
              stop: L(dir) ? Math.min(lvl - 0.3 * a, s.l[i] - 0.1 * a) : Math.max(lvl + 0.3 * a, s.h[i] + 0.1 * a),
              targets: next(lvl),
              reasons: [`${label} ${v.nm} ${fp(lvl)} rejected (${L(dir) ? 'bullish' : 'bearish'} close back ${L(dir) ? 'above' : 'below'} it)`],
              how: `${side(dir)} at market on the rejection close.`,
              invalidation: `A close back through ${v.nm} ${fp(lvl)}.`,
              management: mgmt(`${L(dir) ? 'under' : 'over'} the level once TP1 fills`, 'Pivot levels reset at the next session: flatten by the period end.'),
              meta: { level: v.nm, price: lvl, mode: 'bounce' },
            };
            break;
          }
          if (breakOk(v.nm) && !crossed && g * (s.c[i] - lvl) > 0.1 * a && g * (s.c[i - 1] - lvl) <= 0 && g * (s.o[i] - lvl) <= 0) {
            best = {
              dir,
              state: 'triggered',
              stop: lvl - g * 0.3 * a,
              targets: next(lvl),
              reasons: [`Close ${L(dir) ? 'up' : 'down'} through ${label} ${v.nm} ${fp(lvl)} (break)`],
              how: `${side(dir)} at market on the break close (or on a retest of ${fp(lvl)}).`,
              invalidation: `A close back ${L(dir) ? 'below' : 'above'} ${v.nm}.`,
              management: mgmt(`${L(dir) ? 'under' : 'over'} the broken level`, 'Flatten by the end of the pivot period.'),
              meta: { level: v.nm, price: lvl, mode: 'break' },
            };
          }
        }
        if (best) {
          out.push(best);
          continue;
        }
        // forming: approaching a level from our side (bounce) or pressing it from the other side (break)
        for (const v of L(dir) ? [...vals].reverse() : vals) {
          const dist = g * (s.c[i] - v.x);
          if (bounceOk(v.nm) && dist > 0 && dist < near) {
            out.push({
              dir,
              state: 'forming',
              entryType: 'limit',
              entry: v.x,
              stop: v.x - g * 0.3 * a,
              targets: next(v.x),
              reasons: [`Price ${f1(dist / a)}×ATR from ${label} ${v.nm} ${fp(v.x)}`],
              waitingFor: [`A tag of ${v.nm} and a ${L(dir) ? 'bullish' : 'bearish'} rejection close`],
              how: `Work a limit at ${v.nm} ${fp(v.x)} only with a rejection, or wait for the closed-bar trigger.`,
              invalidation: `A close through ${v.nm}.`,
              management: mgmt(`${L(dir) ? 'under' : 'over'} the level`),
              meta: { level: v.nm, price: v.x, mode: 'bounce' },
            });
            break;
          }
          if (breakOk(v.nm) && dist < 0 && -dist < near && cam) {
            out.push({ dir, state: 'forming', entryType: 'stop', entry: v.x, stop: v.x - g * 0.3 * a, targets: next(v.x), reasons: [`Pressing Camarilla ${v.nm} ${fp(v.x)}`], waitingFor: [`A close through ${v.nm}`], how: `Stop entry at ${fp(v.x)}.`, invalidation: 'Rejection at the level.', management: mgmt('under the broken level'), meta: { level: v.nm, price: v.x, mode: 'break' } });
            break;
          }
        }
      }
      return out;
    },
  });
}

// ── Chandelier exit entries ──────────────────────────────────────────────────

const chandelierDet = make({
  id: 'chandelier-entry',
  name: 'ATR trailing stop / Chandelier entries',
  family: TI,
  summary: 'Chandelier exit (highest close(22) − 3×ATR22 / lowest close + 3×ATR) direction flip → enter; the Chandelier line is the stop and the trail.',
  style: ['day', 'swing'],
  minBars: 50,
  kind: 'trend',
  params: [nParam('len', 'Length', 22, 5, 100), nParam('mult', 'ATR multiple', 3, 1, 6, 0.5)],
  prep: (s, p) => s.get(`ce:${num(p, 'len')}:${num(p, 'mult')}`, () => chandelier(s.d, s.atr(num(p, 'len')), num(p, 'len'), num(p, 'mult'))),
  at: (ce, s, i) => {
    const a = s.atr(14)[i];
    if (!isNum(ce.dir[i - 1])) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      const line = L(dir) ? ce.longStop[i] : ce.shortStop[i];
      const opp = L(dir) ? ce.shortStop[i] : ce.longStop[i];
      const mg = mgmt(`on the Chandelier line (now ${fp(line)}; it only ratchets in your favour)`, 'Exit on a close beyond the line.');
      if (ce.dir[i] === g && ce.dir[i - 1] === -g) return { dir, state: 'triggered', stop: line, reasons: [`Chandelier flipped ${L(dir) ? 'long' : 'short'} (line ${fp(line)})`], how: `${side(dir)} at market on the flip close.`, invalidation: 'A close back through the line.', management: mg } as Cand;
      if (ce.dir[i] === -g && Math.abs(opp - s.c[i]) < 0.3 * a) return { dir, state: 'forming', entryType: 'stop', entry: opp, stop: swingStop(s, i, dir, 5), reasons: [`Price within ${f1(Math.abs(opp - s.c[i]) / a)}×ATR of the opposite Chandelier line ${fp(opp)}`], waitingFor: [`A close beyond ${fp(opp)}`], how: 'Stop entry at the line.', invalidation: 'Price moves away from the line.', management: mg } as Cand;
    }
    return null;
  },
});

// ── Linear regression channel ────────────────────────────────────────────────

const lrChannel = make({
  id: 'linreg-channel',
  name: 'Linear regression channel pullback',
  family: TI,
  summary: 'Rising 100-bar regression channel: buy a bullish close after a tag of the lower 2σ line; falling channel: sell a bearish close after a tag of the upper line. Targets: midline then the far line.',
  style: ['day', 'swing'],
  minBars: 120,
  kind: 'trend',
  params: [nParam('len', 'Length', 100, 20, 400), nParam('mult', 'Deviations', 2, 1, 4, 0.1), nParam('slope', 'Min slope (ATR / bar)', 0.01, 0, 0.5, 0.005)],
  prep: (s, p) => s.get(`lr:${num(p, 'len')}`, () => linreg(s.c, num(p, 'len'))),
  at: (lr, s, i, p) => {
    const a = s.atr(14)[i];
    const m = num(p, 'mult');
    if (!isNum(lr.mid[i]) || !isNum(lr.mid[i - 1])) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      if (!(g * lr.slope[i] > num(p, 'slope') * a)) continue;
      const band = (j: number) => lr.mid[j] - g * m * lr.dev[j];
      const touch = (j: number) => (L(dir) ? s.l[j] <= band(j) + 0.1 * a : s.h[j] >= band(j) - 0.1 * a);
      const trig = (j: number) => (touch(j) || touch(j - 1)) && g * (s.c[j] - s.o[j]) > 0 && g * (s.c[j] - band(j)) > 0 && g * (lr.mid[j] - s.c[j]) > 0;
      const base = {
        dir,
        stop: beyond(s, i, dir, L(dir) ? Math.min(s.l[i], s.l[i - 1]) : Math.max(s.h[i], s.h[i - 1])),
        targets: [lr.mid[i], lr.mid[i] + g * m * lr.dev[i]],
        invalidation: `Two closes outside the ${L(dir) ? 'lower' : 'upper'} line (channel broken).`,
        management: mgmt('under the prior bar', 'Take the rest at the opposite channel line.', 20),
        meta: { slope: lr.slope[i], mid: lr.mid[i] },
      };
      if (trig(i) && !trig(i - 1)) return { ...base, state: 'triggered', reasons: [`Regression channel ${L(dir) ? 'rising' : 'falling'}`, `Rejection of the ${L(dir) ? 'lower' : 'upper'} ${m}σ line ${fp(band(i))}`], how: `${side(dir)} at market on the rejection close.` } as Cand;
      if (touch(i) && !trig(i)) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: [`Price at the ${L(dir) ? 'lower' : 'upper'} channel line in a ${L(dir) ? 'rising' : 'falling'} channel`], waitingFor: [`A ${L(dir) ? 'bullish' : 'bearish'} close back inside`], how: 'Wait for the rejection bar.' } as Cand;
    }
    return null;
  },
});

// ── STC / Fisher / QQE ───────────────────────────────────────────────────────

const stcDet = make({
  id: 'stc',
  name: 'Schaff Trend Cycle',
  family: TI,
  summary: 'STC(10, 23, 50): buy when it closes up through 25, sell when it closes down through 75; forming while it hooks in the extreme zone.',
  style: ['day', 'swing'],
  minBars: 100,
  kind: 'trend',
  params: [nParam('cycle', 'Cycle', 10, 3, 50), nParam('fast', 'Fast', 23, 5, 100), nParam('slow', 'Slow', 50, 10, 200)],
  prep: (s, p) => s.get(`stc:${num(p, 'cycle')}:${num(p, 'fast')}:${num(p, 'slow')}`, () => stc(s.c, num(p, 'cycle'), num(p, 'fast'), num(p, 'slow'))),
  at: (x, s, i) => {
    if (!moved(s, i)) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      const lvl = L(dir) ? 25 : 75;
      const base = { dir, stop: swingStop(s, i, dir, 8), invalidation: `STC hooks back ${L(dir) ? 'below 25' : 'above 75'}.`, management: mgmt(`${L(dir) ? 'under' : 'over'} the 21 EMA`, `Exit when STC hooks ${L(dir) ? 'down from above 75' : 'up from below 25'}.`) };
      if (cross(x, lvl, i) === g) return { ...base, state: 'triggered', reasons: [`STC closed ${L(dir) ? 'up through 25' : 'down through 75'} (${f1(x[i])})`], how: `${side(dir)} at market.` } as Cand;
      if ((L(dir) ? x[i] < 25 : x[i] > 75) && g * (x[i] - x[i - 1]) > 0) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: [`STC hooking ${L(dir) ? 'up' : 'down'} at ${f1(x[i])}`], waitingFor: [`STC close ${L(dir) ? 'above 25' : 'below 75'}`], how: 'Wait for the cross.' } as Cand;
    }
    return null;
  },
});

const fisherDet = make({
  id: 'fisher-transform',
  name: 'Fisher Transform reversal',
  family: TI,
  summary: 'Fisher(9) crosses above its trigger from below −1.5 → buy; crosses below from above +1.5 → sell.',
  style: ['scalp', 'day', 'swing'],
  minBars: 40,
  kind: 'reversion',
  params: [nParam('len', 'Length', 9, 3, 50), nParam('lvl', 'Extreme level', 1.5, 0.5, 4, 0.1)],
  prep: (s, p) => s.get(`fisher:${num(p, 'len')}`, () => fisherTransform(s.d, num(p, 'len'))),
  at: (f, s, i, p) => {
    if (!moved(s, i)) return null;
    const lv = num(p, 'lvl');
    for (const dir of DIRS) {
      const g = sg(dir);
      const base = { dir, stop: swingStop(s, i, dir, 5), targets: [s.sma(20)[i]], invalidation: 'Fisher crosses back through its trigger.', management: mgmt(`${L(dir) ? 'under' : 'over'} the prior bar`, 'Exit when Fisher reaches the opposite extreme or crosses its trigger back.', 12) };
      if (cross(f.fish, f.trigger, i) === g && -g * f.fish[i - 1] > lv) return { ...base, state: 'triggered', reasons: [`Fisher crossed ${L(dir) ? 'above' : 'below'} its trigger from ${f1(f.fish[i - 1])}`], how: `${side(dir)} at market.` } as Cand;
      if (-g * f.fish[i] > lv && g * (f.fish[i] - f.trigger[i]) < 0) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: [`Fisher at an extreme (${f1(f.fish[i])})`], waitingFor: [`Fisher to cross ${L(dir) ? 'above' : 'below'} its trigger`], how: 'Wait for the cross.' } as Cand;
    }
    return null;
  },
});

const qqeDet = make({
  id: 'qqe',
  name: 'QQE trend flip',
  family: TI,
  summary: 'QQE(14, 5, 4.236): the smoothed RSI crossing its volatility trailing line flips the trend → enter in the new direction (strongest on the right side of 50).',
  style: ['day', 'swing'],
  minBars: 100,
  kind: 'trend',
  params: [nParam('len', 'RSI length', 14, 2, 50), nParam('sf', 'Smoothing', 5, 1, 20), nParam('qq', 'QQE factor', 4.236, 1, 10, 0.1)],
  prep: (s, p) => s.get(`qqe:${num(p, 'len')}:${num(p, 'sf')}:${num(p, 'qq')}`, () => qqe(s.c, num(p, 'len'), num(p, 'sf'), num(p, 'qq'))),
  at: (q, s, i) => {
    if (!isNum(q.trend[i - 1])) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      const base = { dir, stop: swingStop(s, i, dir, 8), invalidation: 'QQE flips back.', management: mgmt(`${L(dir) ? 'under' : 'over'} the 21 EMA`, 'Exit on the opposite QQE flip.'), meta: { rsiMa: Number(q.rsiMa[i].toFixed(1)) } };
      if (q.trend[i] === g && q.trend[i - 1] === -g) return { ...base, state: 'triggered', reasons: [`QQE flipped ${L(dir) ? 'bullish' : 'bearish'} (smoothed RSI ${f1(q.rsiMa[i])})`], checks: [[`Smoothed RSI ${L(dir) ? 'above' : 'below'} 50`, g * (q.rsiMa[i] - 50) > 0]], how: `${side(dir)} at market.` } as Cand;
      if (q.trend[i] === -g && Math.abs(q.rsiMa[i] - q.trail[i]) < 2) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: ['Smoothed RSI pressing the QQE trailing line'], waitingFor: ['A QQE flip on the close'], how: 'Wait for the flip.' } as Cand;
    }
    return null;
  },
});

// ── Volume divergences ───────────────────────────────────────────────────────

const obvDiv = divergence({ id: 'obv-divergence', name: 'OBV divergence', label: 'OBV', calc: (s) => obv(s.d) });
const adDiv = divergence({ id: 'ad-divergence', name: 'Accumulation/Distribution divergence', label: 'A/D line', calc: (s) => accDist(s.d) });

// ── Donchian midline ─────────────────────────────────────────────────────────

const donchianMid = make({
  id: 'donchian-midline',
  name: 'Donchian midline cross',
  family: TI,
  summary: 'Close crosses the Donchian(20) midline in the direction of the midline slope (5 bars); target the channel edge.',
  style: ['day', 'swing'],
  minBars: 40,
  kind: 'trend',
  params: [nParam('len', 'Length', 20, 5, 200), nParam('slope', 'Slope bars', 5, 1, 50)],
  prep: (s, p) => {
    const hi = s.hh(num(p, 'len'));
    const lo = s.ll(num(p, 'len'));
    return { hi, lo, mid: s.get(`dcm:${num(p, 'len')}`, () => hi.map((x, i) => (x + lo[i]) / 2)) };
  },
  at: (c, s, i, p) => {
    const k = num(p, 'slope');
    if (i < k + 1 || !isNum(c.mid[i - k])) return null;
    const a = s.atr(14)[i];
    for (const dir of DIRS) {
      const g = sg(dir);
      const slopeOk = g * (c.mid[i] - c.mid[i - k]) > 0;
      if (!slopeOk) continue;
      const base = { dir, stop: swingStop(s, i, dir, 5), targets: [L(dir) ? c.hi[i] : c.lo[i]], invalidation: 'A close back across the midline.', management: mgmt(`${L(dir) ? 'under' : 'over'} the midline`, 'Exit on a close back through the midline.') };
      if (flip(i, sideState(s, s.c, c.mid, 0.1)) === g) return { ...base, state: 'triggered', reasons: [`Close crossed the Donchian midline ${fp(c.mid[i])} with the midline ${L(dir) ? 'rising' : 'falling'}`], how: `${side(dir)} at market.` } as Cand;
      if (g * (c.mid[i] - s.c[i]) > 0 && g * (c.mid[i] - s.c[i]) < 0.3 * a) return { ...base, state: 'forming', entryType: 'stop', entry: c.mid[i], reasons: ['Price just under the Donchian midline'], waitingFor: [`A close beyond ${fp(c.mid[i])}`], how: 'Stop entry at the midline.' } as Cand;
    }
    return null;
  },
});

export const MORE_DETECTORS: Detector[] = [
  ttm,
  keltnerBreak,
  haTrend,
  willr,
  cciBreak,
  cciRev,
  aoSaucer,
  aoTwin,
  alligator,
  hullDir,
  almaDir,
  kamaDir,
  gmma,
  ribbon,
  pivotDetector('classic', 'Classic'),
  pivotDetector('camarilla', 'Camarilla'),
  pivotDetector('woodie', 'Woodie'),
  pivotDetector('fibonacci', 'Fibonacci'),
  chandelierDet,
  lrChannel,
  stcDet,
  fisherDet,
  qqeDet,
  obvDiv,
  adDiv,
  mfiRev,
  donchianMid,
];

/** Pivot-kind selector exported for UIs that want a single configurable pivot detector. */
export const PIVOT_KINDS: PvKind[] = ['classic', 'camarilla', 'woodie', 'fibonacci'];
