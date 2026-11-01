/**
 * LIST A §1 — technical-indicator setups: MA crosses, RSI 70/30 + divergence, MACD cross + divergence,
 * Bollinger bounce / squeeze, Stochastic, Ichimoku, Parabolic SAR, ADX trend pullback, Supertrend and the
 * EMA + RSI + MACD confluence system. Also exports the oscillator-reversal and divergence factories reused
 * by LIST B (Williams %R, MFI, CCI, OBV, A/D).
 */
import { ichimoku, psar, supertrend } from '../../../indicators/library';
import { Detector, Dir, Params } from '../../types';
import { adxFilterAt } from './filters';
import { isNum, stochKD } from './math';
import { Series } from './series';
import { Cand, cross, Family, flip, moved, wasExtended, fp, f1, make, mgmt, nParam, num, sg, side, sideState, swingStop, beyond } from './frame';

const TI: Family = 'Technical indicator';
const L = (d: Dir) => d === 'long';

// ── Moving-average crosses ───────────────────────────────────────────────────

function maCross(id: string, name: string, fast: number, slow: number, type: 'EMA' | 'SMA', swingLook: number, styles: ('scalp' | 'day' | 'swing' | 'position')[]): Detector {
  return make({
    id,
    name,
    family: TI,
    summary: `${type}${fast} crossing ${type}${slow} on a closed bar by ≥ 0.05×ATR after having been decisively on the other side (whipsaw filter); forming while the averages converge. Stop under the recent swing, trail under the slow average.`,
    style: styles,
    minBars: slow + 10,
    kind: 'trend',
    fallbackAtr: 2,
    params: [nParam('fast', 'Fast length', fast, 2, 100), nParam('slow', 'Slow length', slow, 5, 400), nParam('swing', 'Swing lookback for the stop', swingLook, 3, 60), nParam('margin', 'Cross margin (ATR)', 0.05, 0, 1, 0.01)],
    prep: (s: Series, p: Params) => {
      const f = type === 'EMA' ? s.ema(num(p, 'fast')) : s.sma(num(p, 'fast'));
      const sl = type === 'EMA' ? s.ema(num(p, 'slow')) : s.sma(num(p, 'slow'));
      return { f, sl, e200: s.ema(200) };
    },
    at: (c, s, i, p) => {
      const fl = `${type}${num(p, 'fast')}`;
      const sl = `${type}${num(p, 'slow')}`;
      const x = flip(i, sideState(s, c.f, c.sl, num(p, 'margin')));
      const a = s.atr(14)[i];
      if (x !== 0) {
        const dir: Dir = x > 0 ? 'long' : 'short';
        const g = sg(dir);
        return {
          dir,
          state: 'triggered',
          stop: swingStop(s, i, dir, num(p, 'swing')),
          reasons: [`${fl} crossed ${L(dir) ? 'above' : 'below'} ${sl} on the close (${fp(c.f[i])} vs ${fp(c.sl[i])})`, ...(L(dir) && fast === 50 ? ['Golden cross'] : !L(dir) && fast === 50 ? ['Death cross'] : [])],
          checks: [
            [`${sl} sloping ${L(dir) ? 'up' : 'down'}`, i >= 3 && g * (c.sl[i] - c.sl[i - 3]) > 0],
            [`Close ${L(dir) ? 'above' : 'below'} EMA200`, isNum(c.e200[i]) ? g * (s.c[i] - c.e200[i]) > 0 : null],
          ],
          how: `${side(dir)} at market on the close of the cross bar (aggressive) or on a pullback to ${fl} (conservative).`,
          invalidation: `A close back ${L(dir) ? 'below' : 'above'} ${sl} within 3 bars (whipsaw) cancels the trade idea.`,
          management: mgmt(`${L(dir) ? 'under' : 'over'} ${sl} (exit on a close beyond it)`, `Exit the remainder on the opposite ${fast}/${slow} cross.`),
          meta: { fast: c.f[i], slow: c.sl[i] },
        };
      }
      // Forming: averages converging, fast still on the other side, gap < 0.3 ATR (EMA) / 0.6 ATR (SMA) and shrinking.
      const gap = c.f[i] - c.sl[i];
      const gap1 = c.f[i - 1] - c.sl[i - 1];
      const gap2 = c.f[i - 2] - c.sl[i - 2];
      if (!isNum(gap) || !isNum(gap2)) return null;
      const lim = (type === 'EMA' ? 0.3 : 0.6) * a;
      if (Math.abs(gap) < lim && Math.abs(gap) < Math.abs(gap1) && Math.abs(gap1) < Math.abs(gap2) && Math.sign(gap) === Math.sign(gap1)) {
        const dir: Dir = gap < 0 ? 'long' : 'short';
        if (sg(dir) * (s.c[i] - c.f[i]) <= 0) return null; // price must lead the cross
        return {
          dir,
          state: 'forming',
          entryType: 'stop',
          entry: L(dir) ? s.h[i] : s.l[i],
          stop: swingStop(s, i, dir, num(p, 'swing')),
          reasons: [`${fl} converging on ${sl} (gap ${f1(Math.abs(gap) / a)}×ATR and shrinking)`, `Price already ${L(dir) ? 'above' : 'below'} ${fl}`],
          waitingFor: [`${fl} to close ${L(dir) ? 'above' : 'below'} ${sl}`],
          how: `Prepare a ${L(dir) ? 'buy' : 'sell'} stop beyond this bar; only keep it if the cross confirms on the close.`,
          invalidation: `Gap re-widens (${fl} turns away from ${sl}) or price closes back ${L(dir) ? 'below' : 'above'} ${fl}.`,
          management: mgmt(`${L(dir) ? 'under' : 'over'} ${sl}`),
        };
      }
      return null;
    },
  });
}

// ── Oscillator reversal factory (RSI 70/30, Williams %R, MFI, CCI ±100, Stochastic-like) ──

export interface OscRevOpts {
  id: string;
  name: string;
  family?: Family;
  label: string;
  summary: string;
  len: number;
  lo: number;
  hi: number;
  min: number;
  max: number;
  calc: (s: Series, len: number) => number[];
  minBars?: number;
}

export function oscReversal(o: OscRevOpts): Detector {
  return make({
    id: o.id,
    name: o.name,
    family: o.family ?? TI,
    summary: o.summary,
    style: ['day', 'swing'],
    minBars: o.minBars ?? o.len * 3 + 10,
    kind: 'reversion',
    params: [nParam('len', 'Length', o.len, 2, 200), nParam('lo', 'Oversold level', o.lo, o.min, o.max), nParam('hi', 'Overbought level', o.hi, o.min, o.max), nParam('swing', 'Swing lookback for the stop', 5, 2, 30)],
    prep: (s, p) => ({ x: s.get(`${o.id}:${num(p, 'len')}`, () => o.calc(s, num(p, 'len'))), m20: s.sma(20) }),
    at: (c, s, i, p) => {
      const lo = num(p, 'lo');
      const hi = num(p, 'hi');
      const x = c.x[i];
      if (!isNum(x) || !moved(s, i)) return null;
      const out: Cand[] = [];
      for (const dir of ['long', 'short'] as Dir[]) {
        const lvl = L(dir) ? lo : hi;
        const crossed = L(dir) ? cross(c.x, lo, i) === 1 : cross(c.x, hi, i) === -1;
        const extreme = L(dir) ? x < lo : x > hi;
        const stop = swingStop(s, i, dir, num(p, 'swing'));
        const base = {
          dir,
          stop,
          targets: [c.m20[i]],
          invalidation: `A new ${L(dir) ? 'low' : 'high'} beyond ${fp(stop)} or ${o.label} falling back ${L(dir) ? 'below' : 'above'} ${lvl}.`,
          management: mgmt(`${L(dir) ? 'under' : 'over'} the prior bar's ${L(dir) ? 'low' : 'high'}`, `Mean-reversion: exit the rest at the 20-bar mean or if ${o.label} reaches the opposite extreme.`, 15),
        };
        if (crossed) {
          let ext = x;
          for (let k = i - 1; k >= Math.max(0, i - 20) && (L(dir) ? c.x[k] < lo : c.x[k] > hi); k--) ext = L(dir) ? Math.min(ext, c.x[k]) : Math.max(ext, c.x[k]);
          out.push({
            ...base,
            state: 'triggered',
            reasons: [`${o.label} crossed back ${L(dir) ? 'above' : 'below'} ${lvl} (now ${f1(x)}, extreme ${f1(ext)})`],
            checks: [[`${L(dir) ? 'Bullish' : 'Bearish'} close on the signal bar`, sg(dir) * (s.c[i] - s.o[i]) > 0]],
            how: `${side(dir)} at market on the close of the bar where ${o.label} left the ${L(dir) ? 'oversold' : 'overbought'} zone.`,
            meta: { osc: Number(x.toFixed(2)) },
          });
        } else if (extreme) {
          out.push({
            ...base,
            state: 'forming',
            entryType: 'stop',
            entry: L(dir) ? s.h[i] : s.l[i],
            reasons: [`${o.label} ${L(dir) ? 'oversold' : 'overbought'} at ${f1(x)} (${L(dir) ? '<' : '>'} ${lvl})`],
            waitingFor: [`${o.label} to close back ${L(dir) ? 'above' : 'below'} ${lvl}`, `A ${L(dir) ? 'bullish' : 'bearish'} close`],
            how: `Wait for ${o.label} to exit the extreme; then ${side(dir).toLowerCase()} on a break of the signal bar.`,
            expires: 10,
            meta: { osc: Number(x.toFixed(2)) },
          });
        }
      }
      return out;
    },
  });
}

// ── Divergence factory (RSI, MACD, OBV, A/D) ─────────────────────────────────

export interface DivOpts {
  id: string;
  name: string;
  label: string;
  family?: Family;
  calc: (s: Series) => number[];
  /** Extra check on the first oscillator extreme (e.g. RSI below 40 for bullish). */
  extremeCheck?: (osc: number, dir: Dir) => [string, boolean] | null;
  minBars?: number;
}

export function divergence(o: DivOpts): Detector {
  return make({
    id: o.id,
    name: o.name,
    family: o.family ?? TI,
    summary: `Regular ${o.label} divergence at confirmed swing pivots (price lower low + ${o.label} higher low, or the mirror); triggers on a close beyond the pivot bar's extreme.`,
    style: ['day', 'swing'],
    minBars: o.minBars ?? 60,
    kind: 'reversion',
    params: [nParam('left', 'Pivot left bars', 5, 2, 20), nParam('right', 'Pivot right bars', 2, 1, 10), nParam('minGap', 'Min bars between pivots', 5, 2, 50), nParam('maxGap', 'Max bars between pivots', 60, 10, 200), nParam('within', 'Trigger within bars after confirmation', 8, 1, 30)],
    prep: (s, p) => ({ x: s.get(`div:${o.id}`, () => o.calc(s)), pl: s.pivL(num(p, 'left'), num(p, 'right')), ph: s.pivH(num(p, 'left'), num(p, 'right')) }),
    at: (c, s, i, p) => {
      const right = num(p, 'right');
      const out: Cand[] = [];
      for (const dir of ['long', 'short'] as Dir[]) {
        const pv = L(dir) ? c.pl : c.ph;
        const k2 = pv.p1[i];
        const k1 = pv.p2[i];
        if (k1 < 0 || k2 < 0) continue;
        const gap = k2 - k1;
        if (gap < num(p, 'minGap') || gap > num(p, 'maxGap')) continue;
        const px = L(dir) ? s.l : s.h;
        const g = sg(dir);
        // Price makes a lower low (long) / higher high (short); oscillator makes a higher low / lower high.
        if (!(g * (px[k1] - px[k2]) > 0 && g * (c.x[k2] - c.x[k1]) > 0)) continue;
        const conf = k2 + right;
        const age = i - conf;
        if (age < 0 || age > num(p, 'within')) continue;
        // The pivot extreme must hold.
        let broken = false;
        for (let j = k2 + 1; j <= i; j++) if (g * (px[j] - px[k2]) < 0) broken = true;
        if (broken) continue;
        const trig = L(dir) ? s.h[k2] : s.l[k2];
        let firstClose = -1;
        for (let j = conf; j <= i; j++)
          if (g * (s.c[j] - trig) > 0) {
            firstClose = j;
            break;
          }
        let between = L(dir) ? -Infinity : Infinity;
        for (let j = k1; j <= k2; j++) between = L(dir) ? Math.max(between, s.h[j]) : Math.min(between, s.l[j]);
        const stop = beyond(s, i, dir, px[k2]);
        const ex = o.extremeCheck?.(c.x[k1], dir);
        const base = {
          dir,
          stop,
          targets: [between],
          reasons: [`Price ${L(dir) ? 'lower low' : 'higher high'} ${fp(px[k1])} → ${fp(px[k2])} while ${o.label} made a ${L(dir) ? 'higher low' : 'lower high'}`],
          checks: ex ? [ex] : [],
          invalidation: `Price trades ${L(dir) ? 'below' : 'above'} the divergence pivot ${fp(px[k2])}, or no trigger within ${num(p, 'within')} bars.`,
          management: mgmt(`${L(dir) ? 'under' : 'over'} each new swing ${L(dir) ? 'low' : 'high'}`, `First objective is the swing ${L(dir) ? 'high' : 'low'} between the two pivots (${fp(between)}).`, 20),
          meta: { pivot1: s.t[k1], pivot2: s.t[k2] },
        };
        if (firstClose === i)
          out.push({ ...base, state: 'triggered', how: `${side(dir)} at market: the close cleared the divergence bar's ${L(dir) ? 'high' : 'low'} (${fp(trig)}).` });
        else if (firstClose < 0)
          out.push({
            ...base,
            state: 'forming',
            entryType: 'stop',
            entry: trig,
            anchor: k2,
            waitingFor: [`A close ${L(dir) ? 'above' : 'below'} the pivot bar's ${L(dir) ? 'high' : 'low'} ${fp(trig)}`],
            how: `Place a ${L(dir) ? 'buy' : 'sell'} stop at ${fp(trig)}; the divergence is confirmed once a bar closes beyond it.`,
            expires: num(p, 'within'),
          });
      }
      return out;
    },
  });
}

// ── Detectors ────────────────────────────────────────────────────────────────

const emaCross = maCross('ema-cross-9-21', 'EMA 9/21 crossover', 9, 21, 'EMA', 10, ['scalp', 'day', 'swing']);
const smaCross = maCross('sma-cross-50-200', 'Golden / death cross (SMA 50/200)', 50, 200, 'SMA', 20, ['swing', 'position']);

const rsiExtremes = oscReversal({
  id: 'rsi-70-30',
  name: 'RSI overbought / oversold (70/30)',
  label: 'RSI',
  summary: 'Buy when RSI(14) closes back above 30 after being oversold, sell when it closes back below 70; forming while in the extreme zone.',
  len: 14,
  lo: 30,
  hi: 70,
  min: 1,
  max: 99,
  calc: (s, len) => s.rsi(len),
});

const rsiDiv = divergence({
  id: 'rsi-divergence',
  name: 'RSI divergence',
  label: 'RSI(14)',
  calc: (s) => s.rsi(14),
  extremeCheck: (x, d) => (d === 'long' ? [`First RSI low ${f1(x)} below 40`, x < 40] : [`First RSI high ${f1(x)} above 60`, x > 60]),
});

const macdDiv = divergence({ id: 'macd-divergence', name: 'MACD divergence', label: 'MACD(12,26)', calc: (s) => s.macd().macd });

const macdCross = make({
  id: 'macd-cross',
  name: 'MACD signal-line cross',
  family: TI,
  summary: 'MACD(12,26) crossing its 9-EMA signal on a closed bar; crosses on the far side of the zero line score higher. Forming while the histogram contracts toward the cross.',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'trend',
  params: [nParam('fast', 'Fast', 12, 2, 50), nParam('slow', 'Slow', 26, 5, 100), nParam('signal', 'Signal', 9, 2, 50), nParam('swing', 'Swing lookback for the stop', 10, 3, 40), nParam('margin', 'Cross margin (ATR)', 0.02, 0, 1, 0.01)],
  prep: (s, p) => s.macd(num(p, 'fast'), num(p, 'slow'), num(p, 'signal')),
  at: (m, s, i, p) => {
    const x = flip(i, sideState(s, m.macd, m.signal, num(p, 'margin')));
    const a = s.atr(14)[i];
    if (x !== 0) {
      const dir: Dir = x > 0 ? 'long' : 'short';
      return {
        dir,
        state: 'triggered',
        stop: swingStop(s, i, dir, num(p, 'swing')),
        reasons: [`MACD crossed ${L(dir) ? 'above' : 'below'} its signal line (MACD ${fp(m.macd[i])})`],
        checks: [[`Cross on the ${L(dir) ? 'negative' : 'positive'} side of zero (early reversal)`, L(dir) ? m.macd[i] < 0 : m.macd[i] > 0]],
        how: `${side(dir)} at market on the close of the cross bar.`,
        invalidation: `MACD crosses back ${L(dir) ? 'below' : 'above'} the signal within 3 bars.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} EMA21`, 'Exit the remainder on the opposite MACD cross.'),
        meta: { macd: m.macd[i], signal: m.signal[i] },
      };
    }
    const h = m.hist;
    if (!isNum(h[i - 2])) return null;
    for (const dir of ['long', 'short'] as Dir[]) {
      const g = sg(dir);
      if (g * h[i] < 0 && g * (h[i] - h[i - 1]) > 0 && g * (h[i - 1] - h[i - 2]) > 0 && Math.abs(h[i]) < 0.15 * a)
        return {
          dir,
          state: 'forming',
          entryType: 'stop',
          entry: L(dir) ? s.h[i] : s.l[i],
          stop: swingStop(s, i, dir, num(p, 'swing')),
          reasons: [`MACD histogram contracting toward a ${L(dir) ? 'bullish' : 'bearish'} cross (${fp(h[i])})`],
          waitingFor: [`MACD to close ${L(dir) ? 'above' : 'below'} its signal line`],
          how: 'Prepare a stop entry beyond this bar; enter once the cross prints on a closed bar.',
          invalidation: 'Histogram expands away from zero again.',
          management: mgmt(`${L(dir) ? 'under' : 'over'} EMA21`),
        };
    }
    return null;
  },
});

const bbBounce = make({
  id: 'bb-bounce',
  name: 'Bollinger Band bounce',
  family: TI,
  summary: 'Mean reversion: a touch/close outside BB(20,2) followed by a bullish (bearish) close back inside; target the middle then the opposite band. Blocked in strong opposing trends (ADX > 35).',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'reversion',
  params: [nParam('len', 'Length', 20, 5, 100), nParam('mult', 'StdDev', 2, 1, 4, 0.1), nParam('maxAdx', 'Block above ADX (opposing trend)', 35, 15, 60)],
  prep: (s, p) => s.bb(num(p, 'len'), num(p, 'mult')),
  at: (b, s, i, p) => {
    if (!moved(s, i)) return null;
    const out: Cand[] = [];
    const ad = adxFilterAt(s, i);
    for (const dir of ['long', 'short'] as Dir[]) {
      const g = sg(dir);
      const band = L(dir) ? b.lower : b.upper;
      const touch = (j: number) => (L(dir) ? s.l[j] <= b.lower[j] : s.h[j] >= b.upper[j]);
      const trig = (j: number) => j >= 1 && (touch(j) || touch(j - 1)) && g * (s.c[j] - s.o[j]) > 0 && g * (s.c[j] - band[j]) > 0 && g * (b.basis[j] - s.c[j]) > 0;
      if (!isNum(band[i]) || !isNum(band[i - 1])) continue;
      if (ad.adx > num(p, 'maxAdx') && ad.dir === -g) continue; // walking the band against us
      const stop = beyond(s, i, dir, L(dir) ? Math.min(s.l[i], s.l[i - 1]) : Math.max(s.h[i], s.h[i - 1]));
      const base = {
        dir,
        stop,
        targets: [b.basis[i], L(dir) ? b.upper[i] : b.lower[i]],
        checks: [[`ADX ${f1(ad.adx)} < 25 (ranging)`, isNum(ad.adx) ? ad.adx < 25 : null] as [string, boolean | null]],
        invalidation: `A close back outside the ${L(dir) ? 'lower' : 'upper'} band (${fp(band[i])}).`,
        management: `Take 50% at the middle band (${fp(b.basis[i])}) and move the stop to breakeven; exit the rest at the opposite band or on a close back outside the ${L(dir) ? 'lower' : 'upper'} band. Time stop: 15 bars.`,
      };
      if (trig(i) && !trig(i - 1))
        out.push({ ...base, state: 'triggered', reasons: [`Price tagged the ${L(dir) ? 'lower' : 'upper'} band and closed back inside with a ${L(dir) ? 'bullish' : 'bearish'} bar`], how: `${side(dir)} at market on the close back inside the band.` });
      else if (touch(i) && !trig(i))
        out.push({
          ...base,
          state: 'forming',
          entryType: 'stop',
          entry: L(dir) ? s.h[i] : s.l[i],
          reasons: [`Price at/through the ${L(dir) ? 'lower' : 'upper'} band (${fp(band[i])})`],
          waitingFor: [`A ${L(dir) ? 'bullish' : 'bearish'} close back inside the band`],
          how: `Wait for a reversal bar; then ${side(dir).toLowerCase()} on a break of its ${L(dir) ? 'high' : 'low'}.`,
        });
    }
    return out;
  },
});

const bbSqueeze = make({
  id: 'bb-squeeze-breakout',
  name: 'Bollinger squeeze breakout',
  family: TI,
  summary: 'Bandwidth within 15% of its 120-bar low (squeeze), then a close outside the band within 10 bars; forming during the squeeze on the side price is leaning to.',
  style: ['day', 'swing'],
  minBars: 140,
  kind: 'breakout',
  params: [nParam('len', 'Length', 20, 5, 100), nParam('mult', 'StdDev', 2, 1, 4, 0.1), nParam('look', 'Bandwidth lookback', 120, 30, 500), nParam('tol', 'Squeeze tolerance over the low (%)', 15, 0, 100)],
  prep: (s, p) => {
    const b = s.bb(num(p, 'len'), num(p, 'mult'));
    const look = num(p, 'look');
    const tol = 1 + num(p, 'tol') / 100;
    const sq = s.get(`bbsq:${num(p, 'len')}:${num(p, 'mult')}:${look}:${tol}`, () => {
      const lo = s.get(`bbwmin:${num(p, 'len')}:${num(p, 'mult')}:${look}`, () => {
        const w = b.width;
        const out = new Array<number>(w.length).fill(NaN);
        // rolling min of width (deque via simple pass; width has a NaN warm-up)
        const dq: number[] = [];
        for (let i = 0; i < w.length; i++) {
          if (!isNum(w[i])) continue;
          while (dq.length && w[dq[dq.length - 1]] >= w[i]) dq.pop();
          dq.push(i);
          while (dq[0] <= i - look) dq.shift();
          if (i >= look) out[i] = w[dq[0]];
        }
        return out;
      });
      return b.width.map((x, i) => isNum(x) && isNum(lo[i]) && x <= lo[i] * tol);
    });
    return { ...b, sq };
  },
  at: (c, s, i) => {
    const a = s.atr(14)[i];
    let last = -1;
    for (let j = i - 1; j >= Math.max(0, i - 10); j--)
      if (c.sq[j]) {
        last = j;
        break;
      }
    // squeeze box = bars of the most recent squeeze run
    const box = (end: number) => {
      let st = end;
      while (st > 0 && c.sq[st - 1] && end - st < 40) st--;
      let hi = -Infinity;
      let lo = Infinity;
      for (let j = st; j <= end; j++) {
        hi = Math.max(hi, s.h[j]);
        lo = Math.min(lo, s.l[j]);
      }
      return { st, hi, lo };
    };
    for (const dir of ['long', 'short'] as Dir[]) {
      const g = sg(dir);
      const band = L(dir) ? c.upper : c.lower;
      if (last >= 0 && g * (s.c[i] - band[i]) > 0 && g * (s.c[i - 1] - band[i - 1]) <= 0) {
        const bx = box(last);
        const structStop = L(dir) ? Math.max(bx.lo - 0.2 * a, c.basis[i] - 0.2 * a) : Math.min(bx.hi + 0.2 * a, c.basis[i] + 0.2 * a);
        return {
          dir,
          state: 'triggered',
          stop: structStop,
          targets: [s.c[i] + g * (bx.hi - bx.lo)],
          reasons: [`Close ${L(dir) ? 'above the upper' : 'below the lower'} band after a squeeze (${i - last} bar(s) ago)`, `Squeeze range ${fp(bx.lo)}–${fp(bx.hi)}`],
          how: `${side(dir)} at market on the breakout close; measured-move target = squeeze range height.`,
          invalidation: 'A close back inside the bands beyond the middle band (failed breakout).',
          management: mgmt(`${L(dir) ? 'under' : 'over'} the middle band (SMA20)`, 'Exit on a close back beyond the middle band.'),
          meta: { bandwidth: Number(c.width[i].toFixed(4)) },
        };
      }
    }
    if (c.sq[i]) {
      const bx = box(i);
      const dir: Dir = s.c[i] >= c.basis[i] ? 'long' : 'short';
      return {
        dir,
        state: 'forming',
        entryType: 'stop',
        entry: L(dir) ? c.upper[i] : c.lower[i],
        anchor: bx.st,
        stop: L(dir) ? Math.max(bx.lo, c.basis[i] - 0.2 * a) : Math.min(bx.hi, c.basis[i] + 0.2 * a),
        reasons: [`Bollinger squeeze: bandwidth ${(c.width[i] * 100).toFixed(2)}% near its ${120}-bar low`, `Price leaning ${L(dir) ? 'above' : 'below'} the middle band`],
        waitingFor: [`A close ${L(dir) ? 'above the upper' : 'below the lower'} band (≈${fp(L(dir) ? c.upper[i] : c.lower[i])})`, 'Volume expansion on the breakout bar'],
        how: 'Bracket the squeeze: stop entry beyond the band in the lean direction; only hold if the bar closes outside.',
        invalidation: 'Bandwidth expands without a close outside the bands, or price closes through the other band.',
        management: mgmt('under the middle band (SMA20)'),
        expires: 20,
      };
    }
    return null;
  },
});

const stochRev = make({
  id: 'stoch-reversal',
  name: 'Stochastic reversal',
  family: TI,
  summary: 'Stochastic(14,3,3) %K crossing %D up from below 20 (long) or down from above 80 (short); forming while %K is in the extreme zone and turning.',
  style: ['scalp', 'day', 'swing'],
  minBars: 40,
  kind: 'reversion',
  params: [nParam('k', '%K length', 14, 3, 100), nParam('smooth', '%K smoothing', 3, 1, 10), nParam('d', '%D length', 3, 1, 10), nParam('os', 'Oversold', 20, 1, 50), nParam('ob', 'Overbought', 80, 50, 99)],
  prep: (s, p) => ({ ...s.get(`stoch:${num(p, 'k')}:${num(p, 'smooth')}:${num(p, 'd')}`, () => stochKD(s.d, num(p, 'k'), num(p, 'smooth'), num(p, 'd'))), m20: s.sma(20) }),
  at: (c, s, i, p) => {
    if (!moved(s, i)) return null;
    const os = num(p, 'os');
    const ob = num(p, 'ob');
    const x = cross(c.k, c.d, i);
    const out: Cand[] = [];
    for (const dir of ['long', 'short'] as Dir[]) {
      const extreme = (j: number) => (L(dir) ? c.k[j] < os : c.k[j] > ob);
      const base = {
        dir,
        stop: swingStop(s, i, dir, 5),
        targets: [c.m20[i]],
        invalidation: `%K crosses back ${L(dir) ? 'below' : 'above'} %D or price makes a new ${L(dir) ? 'low' : 'high'}.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} the prior bar`, `Exit the rest when %K reaches ${L(dir) ? ob : os}.`, 12),
      };
      if (x === sg(dir) && (extreme(i - 1) || extreme(i)))
        out.push({ ...base, state: 'triggered', reasons: [`%K crossed ${L(dir) ? 'above' : 'below'} %D from the ${L(dir) ? 'oversold' : 'overbought'} zone (%K ${f1(c.k[i])})`], how: `${side(dir)} at market on the close of the cross bar.` });
      else if (extreme(i) && sg(dir) * (c.k[i] - c.k[i - 1]) > 0)
        out.push({
          ...base,
          state: 'forming',
          entryType: 'stop',
          entry: L(dir) ? s.h[i] : s.l[i],
          reasons: [`%K ${f1(c.k[i])} ${L(dir) ? 'oversold' : 'overbought'} and turning ${L(dir) ? 'up' : 'down'}`],
          waitingFor: [`%K to close ${L(dir) ? 'above' : 'below'} %D`],
          how: 'Wait for the %K/%D cross on a closed bar.',
        });
    }
    return out;
  },
});

const ichimokuDet = make({
  id: 'ichimoku',
  name: 'Ichimoku cloud (price vs cloud + TK cross + Chikou)',
  family: TI,
  summary: 'Long when price closes above the cloud, Tenkan > Kijun and Chikou is above price 26 bars back (all three first true on this bar); mirror for shorts. Forming when two of three hold.',
  style: ['swing', 'position', 'day'],
  minBars: 90,
  kind: 'trend',
  params: [nParam('tenkan', 'Tenkan', 9, 2, 60), nParam('kijun', 'Kijun', 26, 5, 120), nParam('spanB', 'Senkou B', 52, 10, 240), nParam('disp', 'Displacement', 26, 1, 60)],
  prep: (s, p) => s.get(`ichi:${num(p, 'tenkan')}:${num(p, 'kijun')}:${num(p, 'spanB')}`, () => ichimoku(s.d, num(p, 'tenkan'), num(p, 'kijun'), num(p, 'spanB'))),
  at: (k, s, i, p) => {
    const off = num(p, 'disp') - 1; // TradingView plots the spans displacement−1 bars ahead
    if (i - off < 0) return null;
    const top = (j: number) => Math.max(k.spanA[j - off], k.spanB[j - off]);
    const bot = (j: number) => Math.min(k.spanA[j - off], k.spanB[j - off]);
    const conds = (j: number, dir: Dir): [boolean, boolean, boolean] => {
      const g = sg(dir);
      const m = 0.1 * s.atr(14)[j];
      const cloud = L(dir) ? s.c[j] > top(j) + m : s.c[j] < bot(j) - m;
      const tk = g * (k.conv[j] - k.base[j]) > 0.2 * m;
      const chikou = j - off >= 0 && g * (s.c[j] - s.c[j - off]) > m;
      return [cloud, tk, chikou];
    };
    if (!isNum(top(i)) || !isNum(top(i - 1))) return null;
    const a = s.atr(14)[i];
    for (const dir of ['long', 'short'] as Dir[]) {
      const g = sg(dir);
      const now = conds(i, dir);
      const prev = conds(i - 1, dir);
      const all = now[0] && now[1] && now[2];
      const kijunStop = k.base[i] - g * 0.2 * a;
      const cloudEdge = L(dir) ? top(i) : bot(i);
      const stop = g * (s.c[i] - kijunStop) > 0 ? kijunStop : cloudEdge - g * 0.2 * a;
      const base = {
        dir,
        stop,
        checks: [[`Future cloud ${L(dir) ? 'bullish (Span A > Span B)' : 'bearish (Span A < Span B)'}`, g * (k.spanA[i] - k.spanB[i]) > 0] as [string, boolean]],
        invalidation: `A close back inside the cloud or a Tenkan/Kijun cross against the trade.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} the Kijun-sen (${fp(k.base[i])})`, 'Exit on a close beyond the Kijun.'),
        meta: { tenkan: k.conv[i], kijun: k.base[i], cloudTop: top(i), cloudBottom: bot(i) },
      };
      if (all && !(prev[0] && prev[1] && prev[2]))
        return { ...base, state: 'triggered', reasons: [`Close ${L(dir) ? 'above' : 'below'} the cloud`, `Tenkan ${L(dir) ? 'above' : 'below'} Kijun`, `Chikou ${L(dir) ? 'above' : 'below'} price ${off} bars back`], how: `${side(dir)} at market: all three Ichimoku conditions aligned on this close.` };
      const cnt = (now[0] ? 1 : 0) + (now[1] ? 1 : 0) + (now[2] ? 1 : 0);
      if (cnt === 2 && Math.abs(s.c[i] - cloudEdge) < 2 * a) {
        const miss: string[] = [];
        if (!now[0]) miss.push(`A close ${L(dir) ? 'above' : 'below'} the cloud (${fp(cloudEdge)})`);
        if (!now[1]) miss.push(`Tenkan to cross ${L(dir) ? 'above' : 'below'} Kijun`);
        if (!now[2]) miss.push(`Chikou to clear price ${off} bars back (${fp(s.c[i - off])})`);
        return {
          ...base,
          state: 'forming',
          entryType: 'stop',
          entry: L(dir) ? Math.max(s.h[i], top(i)) : Math.min(s.l[i], bot(i)),
          reasons: [now[0] ? `Close ${L(dir) ? 'above' : 'below'} the cloud` : '', now[1] ? `Tenkan ${L(dir) ? 'above' : 'below'} Kijun` : '', now[2] ? 'Chikou confirms' : ''].filter(Boolean),
          waitingFor: miss,
          how: 'Wait for the missing Ichimoku condition to confirm on a closed bar.',
        };
      }
    }
    return null;
  },
});

const psarDet = make({
  id: 'psar-trend',
  name: 'Parabolic SAR trend riding',
  family: TI,
  summary: 'Enter on a Parabolic SAR(0.02, 0.02, 0.2) flip to the other side of price on a closed bar while ADX(14) ≥ 20 (whipsaw filter); trail the stop on the SAR. Forming when the SAR is within 0.5 ATR of price.',
  style: ['day', 'swing'],
  minBars: 40,
  kind: 'trend',
  params: [nParam('start', 'Start', 0.02, 0.001, 0.2, 0.001), nParam('inc', 'Increment', 0.02, 0.001, 0.2, 0.001), nParam('max', 'Max', 0.2, 0.01, 1, 0.01), nParam('adx', 'Min ADX (trend filter)', 20, 0, 60)],
  prep: (s, p) => s.get(`psar:${num(p, 'start')}:${num(p, 'inc')}:${num(p, 'max')}`, () => psar(s.d, num(p, 'start'), num(p, 'inc'), num(p, 'max'))),
  at: (sar, s, i, p) => {
    const a = s.atr(14)[i];
    if (!isNum(sar[i]) || !isNum(sar[i - 1])) return null;
    if (!(s.dmi(14).adx[i] >= num(p, 'adx'))) return null;
    const up = (j: number) => sar[j] < s.c[j];
    const fl = flip(i, sideState(s, s.c, sar, 0.1));
    for (const dir of ['long', 'short'] as Dir[]) {
      const g = sg(dir);
      const on = L(dir) ? up(i) : !up(i);
      const stop = Math.abs(s.c[i] - sar[i]) <= 3 * a ? sar[i] : swingStop(s, i, dir, 5);
      const base = {
        dir,
        stop,
        invalidation: 'SAR flips back before entry.',
        management: mgmt(`on the Parabolic SAR (it accelerates each new ${L(dir) ? 'high' : 'low'})`, 'Exit everything when the SAR flips to the other side of price.'),
        meta: { sar: sar[i] },
      };
      if (fl === g) return { ...base, state: 'triggered', reasons: [`SAR flipped ${L(dir) ? 'below' : 'above'} price (SAR ${fp(sar[i])})`], how: `${side(dir)} at market on the flip close.` };
      if (!on && g * (s.c[i] - sar[i]) < 0 && Math.abs(sar[i] - s.c[i]) < 0.5 * a)
        return {
          ...base,
          stop: swingStop(s, i, dir, 5),
          state: 'forming',
          entryType: 'stop',
          entry: sar[i],
          reasons: [`SAR ${fp(sar[i])} within ${f1(Math.abs(sar[i] - s.c[i]) / a)}×ATR of price`],
          waitingFor: [`A close ${L(dir) ? 'above' : 'below'} the SAR (flip)`],
          how: `Stop entry at the SAR level; the flip must confirm on the close.`,
        };
    }
    return null;
  },
});

const adxPullback = make({
  id: 'adx-trend-pullback',
  name: 'ADX > 25 trend pullback',
  family: TI,
  summary: 'Only when ADX(14) ≥ 25 with DI in the trend direction: price pulls back to the 20 EMA, then the first close beyond the prior bar resumes the trend.',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'trend',
  params: [nParam('adx', 'Min ADX', 25, 10, 60), nParam('ema', 'Pullback EMA', 20, 5, 100), nParam('tol', 'Touch tolerance (ATR)', 0.25, 0, 2, 0.05)],
  prep: (s, p) => ({ e: s.ema(num(p, 'ema')), dm: s.dmi(14), hh20: s.hh(20), ll20: s.ll(20) }),
  at: (c, s, i, p) => {
    const at = s.atr(14);
    for (const dir of ['long', 'short'] as Dir[]) {
      const g = sg(dir);
      const ctx = (j: number) => c.dm.adx[j] >= num(p, 'adx') && g * (c.dm.plus[j] - c.dm.minus[j]) > 0;
      const pb = (j: number) => j >= 0 && (L(dir) ? s.l[j] <= c.e[j] + num(p, 'tol') * at[j] : s.h[j] >= c.e[j] - num(p, 'tol') * at[j]) && g * (s.c[j] - c.e[j]) > -0.75 * at[j] && wasExtended(s, c.e, j, dir);
      const trig = (j: number) => j >= 2 && ctx(j) && (pb(j) || pb(j - 1) || pb(j - 2)) && g * (s.c[j] - (L(dir) ? s.h[j - 1] : s.l[j - 1])) > 0 && g * (s.c[j] - c.e[j]) > 0;
      const base = {
        dir,
        stop: swingStop(s, i, dir, 5),
        targets: [L(dir) ? c.hh20[i] : c.ll20[i]],
        invalidation: `A close beyond the EMA by more than 0.75×ATR, or ADX dropping below ${num(p, 'adx')}.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} the ${num(p, 'ema')} EMA`, 'Exit if ADX turns down below 20.'),
        meta: { adx: Number(c.dm.adx[i].toFixed(1)) },
      };
      if (trig(i) && !trig(i - 1))
        return { ...base, state: 'triggered', reasons: [`ADX ${f1(c.dm.adx[i])} ≥ ${num(p, 'adx')} with ${L(dir) ? '+DI' : '−DI'} leading`, `Pullback to the ${num(p, 'ema')} EMA held`, `Close beyond the prior bar's ${L(dir) ? 'high' : 'low'} (trend resumed)`], how: `${side(dir)} at market on the resumption close.` };
      if (ctx(i) && pb(i) && !trig(i))
        return {
          ...base,
          state: 'forming',
          entryType: 'stop',
          entry: L(dir) ? s.h[i] : s.l[i],
          reasons: [`ADX ${f1(c.dm.adx[i])} ≥ ${num(p, 'adx')} trend`, `Price pulled back to the ${num(p, 'ema')} EMA (${fp(c.e[i])})`],
          waitingFor: [`A close beyond this bar's ${L(dir) ? 'high' : 'low'} (${fp(L(dir) ? s.h[i] : s.l[i])})`],
          how: `Place a ${L(dir) ? 'buy' : 'sell'} stop beyond the pullback bar.`,
        };
    }
    return null;
  },
});

const supertrendDet = make({
  id: 'supertrend',
  name: 'Supertrend flip',
  family: TI,
  summary: 'Supertrend(10, 3) direction flip on a closed bar; stop and trail on the Supertrend line. Forming when price closes within 0.3 ATR of the line.',
  style: ['day', 'swing'],
  minBars: 40,
  kind: 'trend',
  params: [nParam('period', 'ATR period', 10, 2, 100), nParam('factor', 'Factor', 3, 0.5, 10, 0.1)],
  prep: (s, p) => s.get(`st:${num(p, 'factor')}:${num(p, 'period')}`, () => supertrend(s.d, num(p, 'factor'), num(p, 'period'))),
  at: (st, s, i) => {
    const a = s.atr(14)[i];
    if (!isNum(st.dir[i]) || !isNum(st.dir[i - 1])) return null;
    for (const dir of ['long', 'short'] as Dir[]) {
      const g = sg(dir);
      const line = L(dir) ? st.up[i] : st.dn[i];
      if (st.dir[i] === g && st.dir[i - 1] === -g)
        return {
          dir,
          state: 'triggered',
          stop: line - g * 0.1 * a,
          reasons: [`Supertrend flipped ${L(dir) ? 'up' : 'down'} (line ${fp(line)})`],
          how: `${side(dir)} at market on the flip close.`,
          invalidation: 'A close back through the Supertrend line.',
          management: mgmt('on the Supertrend line', 'Exit on a close beyond the line (flip).'),
          meta: { line },
        };
      const opp = L(dir) ? st.dn[i] : st.up[i];
      if (st.dir[i] === -g && isNum(opp) && Math.abs(opp - s.c[i]) < 0.3 * a)
        return {
          dir,
          state: 'forming',
          entryType: 'stop',
          entry: opp,
          stop: swingStop(s, i, dir, 5),
          reasons: [`Price within ${f1(Math.abs(opp - s.c[i]) / a)}×ATR of the Supertrend line ${fp(opp)}`],
          waitingFor: [`A close ${L(dir) ? 'above' : 'below'} ${fp(opp)} (flip)`],
          how: 'Stop entry at the line; hold only if the flip confirms on the close.',
          invalidation: 'Price moves away from the line.',
          management: mgmt('on the Supertrend line'),
        };
    }
    return null;
  },
});

const confluence3 = make({
  id: 'confluence-ema-rsi-macd',
  name: 'Multi-indicator confluence (EMA trend + RSI pullback + MACD trigger)',
  family: TI,
  summary: 'Trend: EMA50 above EMA200 and price above EMA200. Pullback: RSI(14) dipped to ≤ 45 in the last 6 bars. Trigger: MACD crosses above its signal. Mirror for shorts (RSI ≥ 55).',
  style: ['day', 'swing'],
  minBars: 220,
  kind: 'trend',
  params: [nParam('pb', 'RSI pullback level (long)', 45, 20, 50), nParam('look', 'Pullback lookback', 6, 2, 20)],
  prep: (s) => ({ e50: s.ema(50), e200: s.ema(200), r: s.rsi(14), m: s.macd() }),
  at: (c, s, i, p) => {
    const look = num(p, 'look');
    for (const dir of ['long', 'short'] as Dir[]) {
      const g = sg(dir);
      const trend = g * (c.e50[i] - c.e200[i]) > 0 && g * (s.c[i] - c.e200[i]) > 0;
      if (!trend) continue;
      let ext = L(dir) ? Infinity : -Infinity;
      for (let j = Math.max(0, i - look); j <= i; j++) ext = L(dir) ? Math.min(ext, c.r[j]) : Math.max(ext, c.r[j]);
      const pbOk = L(dir) ? ext <= num(p, 'pb') : ext >= 100 - num(p, 'pb');
      if (!pbOk) continue;
      const base = {
        dir,
        stop: swingStop(s, i, dir, look + 2),
        reasons: [`EMA50 ${L(dir) ? 'above' : 'below'} EMA200 trend`, `RSI pulled back to ${f1(ext)}`],
        invalidation: `A close ${L(dir) ? 'below' : 'above'} EMA200 or a new pullback extreme beyond the stop.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} EMA50`, 'Exit on the opposite MACD cross.'),
      };
      if (flip(i, sideState(s, c.m.macd, c.m.signal, 0.02)) === g) return { ...base, state: 'triggered', reasons: [...base.reasons, `MACD crossed ${L(dir) ? 'above' : 'below'} its signal`], how: `${side(dir)} at market on the MACD-cross close.` };
      const h = c.m.hist;
      if (g * h[i] < 0 && g * (h[i] - h[i - 1]) > 0)
        return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], waitingFor: [`MACD to cross ${L(dir) ? 'above' : 'below'} its signal`], how: 'Trend and pullback are in place; enter on the MACD cross.' };
    }
    return null;
  },
});

export const CLASSIC_DETECTORS: Detector[] = [emaCross, smaCross, rsiExtremes, rsiDiv, macdCross, macdDiv, bbBounce, bbSqueeze, stochRev, ichimokuDet, psarDet, adxPullback, supertrendDet, confluence3];

