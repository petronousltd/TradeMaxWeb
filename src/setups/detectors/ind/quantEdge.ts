/**
 * Quant Edge pack — statistical / adaptive setups built for a high hit rate with a controlled loss size:
 * trend-filtered short-term reversion (RSI 2, IBS, 3 lower closes, ATR band), statistical bands (VWAP z-score,
 * regression channel, Bollinger fade in a mean-reverting Hurst regime), adaptive trend pullbacks (Kalman line,
 * Heikin-Ashi, Donchian midline, Keltner, higher-timeframe bias), liquidity sweeps, capitulation / climax bars,
 * squeezes, and real order flow (delta divergence, absorption, cumulative-delta trend — only when the bars carry
 * a real aggressor delta). "Quantum Confluence" fires only when several independent reversion edges agree.
 *
 * Every detector evaluates the last CLOSED bar only and emits triggered signals (market entry at that close).
 * Which of them earn a place in the category menus is decided by the backtest study (src/setups/quantStudy.json):
 * ≥ 70 % winners over enough trades, positive average R after costs, and holding up on the most recent 30 %.
 */
import { Detector, Dir, Params, SetupContext } from '../../types';
import { Cand, Family, fp, f1, make, mgmt, nParam, num, rvol, side, swingStop } from './frame';
import { fisherTransform, heikinAshi, isNum, linregEnd } from './math';
import { Series } from './series';

const QE: Family = 'Quant edge';
const L = (d: Dir) => d === 'long';
const g = (d: Dir) => (d === 'long' ? 1 : -1);

type Kind = 'trend' | 'reversion' | 'breakout';
interface QSpec<C> {
  id: string;
  name: string;
  summary: string;
  kind: Kind;
  minBars: number;
  params: ReturnType<typeof nParam>[];
  prep: (s: Series, p: Params, ctx: SetupContext) => C;
  at: (c: C, s: Series, i: number, p: Params) => Cand | Cand[] | null;
}

const qe = <C>(q: QSpec<C>): Detector => make<C>({ ...q, family: QE, style: ['scalp', 'day', 'swing'], fallbackAtr: 2, streak: 1 });

// ── shared math ──────────────────────────────────────────────────────────────

const atrAt = (s: Series, i: number) => s.atr(14)[i];
const lowest = (s: Series, from: number, to: number) => {
  let x = Infinity;
  for (let j = Math.max(0, from); j <= to; j++) x = Math.min(x, s.l[j]);
  return x;
};
const highest = (s: Series, from: number, to: number) => {
  let x = -Infinity;
  for (let j = Math.max(0, from); j <= to; j++) x = Math.max(x, s.h[j]);
  return x;
};
/** Close location in the bar's range, 0 = low, 1 = high. */
const clv = (s: Series, i: number) => (s.h[i] > s.l[i] ? (s.c[i] - s.l[i]) / (s.h[i] - s.l[i]) : 0.5);
/** True when the bars carry a real aggressor delta (footprint / taker volume), not just OHLCV. */
const hasDelta = (s: Series, i: number) => {
  for (let j = Math.max(0, i - 30); j <= i; j++) if (s.d.delta[j] !== 0) return true;
  return false;
};

/** Target for a reversion trade: the mean if it is far enough on the profit side, else a fraction of ATR. */
function meanTarget(dir: Dir, entry: number, mean: number, a: number, minAtr = 0.4): number {
  return g(dir) * (mean - entry) >= minAtr * a ? mean : entry + g(dir) * minAtr * a;
}

/** One-dimensional Kalman level filter (local-level model): q/r sets how quickly it adapts. */
function kalman(src: number[], qOverR: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let x = NaN;
  let p = 1;
  for (let i = 0; i < src.length; i++) {
    const z = src[i];
    if (!isNum(z)) continue;
    if (!isNum(x)) {
      x = z;
      out[i] = x;
      continue;
    }
    p += qOverR;
    const k = p / (p + 1);
    x += k * (z - x);
    p *= 1 - k;
    out[i] = x;
  }
  return out;
}

/** Rescaled-range Hurst exponent of log returns over `len` bars ending at i (≈0.5 random, < 0.5 mean-reverting). */
function hurstAt(c: number[], i: number, len: number): number {
  if (i < len) return NaN;
  const r: number[] = [];
  for (let j = i - len + 1; j <= i; j++) r.push(Math.log(c[j] / c[j - 1]));
  const rs = (arr: number[]) => {
    const m = arr.reduce((a, b) => a + b, 0) / arr.length;
    let cum = 0;
    let mx = -Infinity;
    let mn = Infinity;
    let ss = 0;
    for (const x of arr) {
      cum += x - m;
      mx = Math.max(mx, cum);
      mn = Math.min(mn, cum);
      ss += (x - m) ** 2;
    }
    const sd = Math.sqrt(ss / arr.length);
    return sd > 0 ? (mx - mn) / sd : NaN;
  };
  // Slope of log(R/S) on log(n) over chunk sizes len, len/2, len/4 … ≥ 8.
  const xs: number[] = [];
  const ys: number[] = [];
  for (let n = len; n >= 8; n = Math.floor(n / 2)) {
    const vals: number[] = [];
    for (let k = 0; k + n <= r.length; k += n) {
      const v = rs(r.slice(k, k + n));
      if (isNum(v) && v > 0) vals.push(v);
    }
    if (!vals.length) continue;
    xs.push(Math.log(n));
    ys.push(Math.log(vals.reduce((a, b) => a + b, 0) / vals.length));
  }
  if (xs.length < 3) return NaN;
  const xm = xs.reduce((a, b) => a + b, 0) / xs.length;
  const ym = ys.reduce((a, b) => a + b, 0) / ys.length;
  let cov = 0;
  let den = 0;
  for (let k = 0; k < xs.length; k++) {
    cov += (xs[k] - xm) * (ys[k] - ym);
    den += (xs[k] - xm) ** 2;
  }
  return den > 0 ? cov / den : NaN;
}

/** Rolling volume-weighted mean and the standard deviation of close around it (equal weights without volume). */
function vwapBand(s: Series, len: number): { mid: number[]; sd: number[] } {
  return s.get(`qe:vwap:${len}`, () => {
    const n = s.n;
    const mid = new Array<number>(n).fill(NaN);
    const sd = new Array<number>(n).fill(NaN);
    for (let i = len - 1; i < n; i++) {
      let pv = 0;
      let vv = 0;
      for (let j = i - len + 1; j <= i; j++) {
        const w = s.hasVolume ? s.v[j] : 1;
        pv += ((s.h[j] + s.l[j] + s.c[j]) / 3) * w;
        vv += w;
      }
      const m = vv > 0 ? pv / vv : NaN;
      let ss = 0;
      for (let j = i - len + 1; j <= i; j++) ss += (s.c[j] - m) ** 2;
      mid[i] = m;
      sd[i] = Math.sqrt(ss / len);
    }
    return { mid, sd };
  });
}

/** Regression midline and residual standard deviation over `len` bars. */
function regBand(s: Series, len: number): { mid: number[]; sd: number[] } {
  return s.get(`qe:reg:${len}`, () => {
    const mid = linregEnd(s.c, len);
    const sd = new Array<number>(s.n).fill(NaN);
    const xm = (len - 1) / 2;
    let sxx = 0;
    for (let k = 0; k < len; k++) sxx += (k - xm) ** 2;
    for (let i = len - 1; i < s.n; i++) {
      let sy = 0;
      let sxy = 0;
      for (let k = 0; k < len; k++) {
        const y = s.c[i - len + 1 + k];
        sy += y;
        sxy += (k - xm) * y;
      }
      const b = sxy / sxx;
      const a0 = sy / len - b * xm;
      let ss = 0;
      for (let k = 0; k < len; k++) ss += (s.c[i - len + 1 + k] - (a0 + b * k)) ** 2;
      sd[i] = Math.sqrt(ss / len);
    }
    return { mid, sd };
  });
}

/** Stochastic of RSI, 0..100. */
function stochRsi(s: Series, rLen: number, sLen: number): number[] {
  return s.get(`qe:srsi:${rLen}:${sLen}`, () => {
    const r = s.rsi(rLen);
    const out = new Array<number>(s.n).fill(NaN);
    for (let i = sLen - 1; i < s.n; i++) {
      let mx = -Infinity;
      let mn = Infinity;
      for (let j = i - sLen + 1; j <= i; j++) {
        if (!isNum(r[j])) {
          mx = NaN;
          break;
        }
        mx = Math.max(mx, r[j]);
        mn = Math.min(mn, r[j]);
      }
      out[i] = isNum(mx) ? (mx > mn ? ((r[i] - mn) / (mx - mn)) * 100 : 50) : NaN;
    }
    return out;
  });
}

/** Plain-language texts shared by the reversion and trend setups. */
const revText = (dir: Dir, what: string, target: string) => ({
  how: `${side(dir)} at market on the close of the signal bar (${what}).`,
  invalidation: `A close ${L(dir) ? 'below' : 'above'} the stop level; skip the trade if the next bar opens beyond it.`,
  management: mgmt(`toward ${target}`, 'Reversion trades are short: take the target, do not hold for a trend.', 12),
});
const trendText = (dir: Dir, what: string) => ({
  how: `${side(dir)} at market on the close of the signal bar (${what}).`,
  invalidation: `A close ${L(dir) ? 'below' : 'above'} the stop (the pullback low / high) ends the setup.`,
  management: mgmt(`${L(dir) ? 'under' : 'over'} the 20 EMA`, 'Trend continuation: let the runner work.'),
});

// ── 1. RSI(2) pullback in trend ──────────────────────────────────────────────

const rsi2 = qe({
  id: 'qe_rsi2',
  name: 'QE · RSI(2) trend pullback',
  summary: 'Close above the 200 SMA and RSI(2) under 10 (short: below and above 90) → buy the dip; target the 5 SMA; stop 2.5×ATR.',
  kind: 'reversion',
  minBars: 210,
  params: [nParam('lo', 'RSI(2) oversold', 10, 1, 30), nParam('stopAtr', 'Stop (ATR)', 2.5, 1, 5, 0.25)],
  prep: (s) => ({ r: s.rsi(2), s200: s.sma(200), s5: s.sma(5) }),
  at: (c, s, i, p) => {
    const lo = num(p, 'lo');
    const a = atrAt(s, i);
    const dir: Dir | null = s.c[i] > c.s200[i] && c.r[i] < lo ? 'long' : s.c[i] < c.s200[i] && c.r[i] > 100 - lo ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: s.c[i] - g(dir) * num(p, 'stopAtr') * a,
      fixedTargets: [meanTarget(dir, s.c[i], c.s5[i], a)],
      reasons: [`RSI(2) ${f1(c.r[i])} — ${L(dir) ? 'oversold' : 'overbought'} inside a ${L(dir) ? 'rising' : 'falling'} market (200 SMA ${fp(c.s200[i])})`],
      ...revText(dir, 'RSI(2) extreme with the trend', 'the 5 SMA'),
      meta: { rsi2: c.r[i] },
    };
  },
});

// ── 2. Internal bar strength reversion ───────────────────────────────────────

const ibs = qe({
  id: 'qe_ibs',
  name: 'QE · Internal bar strength',
  summary: 'Lower close that finishes in the bottom 12 % of its range above the 100 EMA → buy for a bounce to the bar high (short mirrored).',
  kind: 'reversion',
  minBars: 110,
  params: [nParam('ibs', 'IBS threshold', 0.12, 0.02, 0.3, 0.01), nParam('stopAtr', 'Stop (ATR)', 2, 1, 5, 0.25)],
  prep: (s) => ({ e100: s.ema(100) }),
  at: (c, s, i, p) => {
    const x = clv(s, i);
    const t = num(p, 'ibs');
    const a = atrAt(s, i);
    const dir: Dir | null = x < t && s.c[i] < s.c[i - 1] && s.c[i] > c.e100[i] ? 'long' : x > 1 - t && s.c[i] > s.c[i - 1] && s.c[i] < c.e100[i] ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: s.c[i] - g(dir) * num(p, 'stopAtr') * a,
      fixedTargets: [meanTarget(dir, s.c[i], L(dir) ? s.h[i] : s.l[i], a, 0.3)],
      reasons: [`Close at ${Math.round(x * 100)} % of the bar's range against a ${L(dir) ? 'rising' : 'falling'} 100 EMA`],
      ...revText(dir, 'internal bar strength extreme', 'the signal bar extreme'),
      meta: { ibs: x },
    };
  },
});

// ── 3. VWAP z-score snap-back ────────────────────────────────────────────────

const vwapZ = qe({
  id: 'qe_vwapz',
  name: 'QE · VWAP z-score snap-back',
  summary: 'Previous close beyond ±2.2σ of the rolling 48-bar VWAP, this bar closes back inside with a reversal body → fade to VWAP.',
  kind: 'reversion',
  minBars: 60,
  params: [nParam('len', 'VWAP bars', 48, 10, 200), nParam('z', 'Band (σ)', 2.2, 1.5, 4, 0.1)],
  prep: (s, p) => vwapBand(s, num(p, 'len')),
  at: (c, s, i, p) => {
    const z = num(p, 'z');
    const zp = (s.c[i - 1] - c.mid[i - 1]) / c.sd[i - 1];
    const zn = (s.c[i] - c.mid[i]) / c.sd[i];
    if (!isNum(zp) || !isNum(zn)) return null;
    const a = atrAt(s, i);
    const dir: Dir | null = zp < -z && zn > -z && s.c[i] > s.o[i] ? 'long' : zp > z && zn < z && s.c[i] < s.o[i] ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: L(dir) ? Math.min(s.l[i], s.l[i - 1]) - 0.3 * a : Math.max(s.h[i], s.h[i - 1]) + 0.3 * a,
      fixedTargets: [meanTarget(dir, s.c[i], c.mid[i], a)],
      reasons: [`Close returned inside the ${z}σ VWAP band (z ${f1(zp)} → ${f1(zn)})`],
      ...revText(dir, 'back inside the VWAP band', 'VWAP'),
      meta: { z: zn },
    };
  },
});

// ── 4. Kalman line pullback ──────────────────────────────────────────────────

const kalmanPull = qe({
  id: 'qe_kalman',
  name: 'QE · Kalman trend pullback',
  summary: 'Adaptive Kalman level rising (above the 200 EMA); price dips through it and closes back above with a bullish body → join the trend (short mirrored).',
  kind: 'trend',
  minBars: 210,
  params: [nParam('q', 'Kalman adapt (q/r ×1000)', 20, 1, 200)],
  prep: (s, p) => ({ k: s.get(`qe:kal:${num(p, 'q')}`, () => kalman(s.c, num(p, 'q') / 1000)), e200: s.ema(200) }),
  at: (c, s, i) => {
    const k = c.k;
    const a = atrAt(s, i);
    const up = k[i] > k[i - 5] && s.c[i] > c.e200[i];
    const dn = k[i] < k[i - 5] && s.c[i] < c.e200[i];
    const dir: Dir | null = up && s.l[i] < k[i] && s.c[i] > k[i] && s.c[i] > s.o[i] ? 'long' : dn && s.h[i] > k[i] && s.c[i] < k[i] && s.c[i] < s.o[i] ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: swingStop(s, i, dir, 5, 0.3),
      targets: [s.c[i] + g(dir) * 1.5 * a],
      reasons: [`Kalman level ${L(dir) ? 'rising' : 'falling'} (${fp(k[i - 5])} → ${fp(k[i])}); price tested it and closed back ${L(dir) ? 'above' : 'below'}`],
      ...trendText(dir, 'Kalman line reclaimed'),
    };
  },
});

// ── 5. Bollinger fade in a mean-reverting (Hurst) regime ─────────────────────

const hurstFade = qe({
  id: 'qe_hurst',
  name: 'QE · Hurst-regime band fade',
  summary: 'Hurst exponent of the last 128 returns below 0.45 (mean-reverting); close back inside the 20/2 Bollinger band → fade to the middle band.',
  kind: 'reversion',
  minBars: 140,
  params: [nParam('h', 'Max Hurst', 0.45, 0.3, 0.5, 0.01)],
  prep: (s) => s.bb(20, 2),
  at: (c, s, i, p) => {
    const a = atrAt(s, i);
    const dir: Dir | null = s.c[i - 1] < c.lower[i - 1] && s.c[i] > c.lower[i] ? 'long' : s.c[i - 1] > c.upper[i - 1] && s.c[i] < c.upper[i] ? 'short' : null;
    if (!dir) return null;
    const h = hurstAt(s.c, i, 128);
    if (!(h < num(p, 'h'))) return null;
    return {
      dir,
      state: 'triggered',
      stop: swingStop(s, i, dir, 3, 0.3),
      fixedTargets: [meanTarget(dir, s.c[i], c.basis[i], a)],
      reasons: [`Hurst ${h.toFixed(2)} < ${num(p, 'h')} — mean-reverting regime`, `Close back inside the ${L(dir) ? 'lower' : 'upper'} Bollinger band`],
      ...revText(dir, 'band re-entry in a mean-reverting regime', 'the middle band'),
      meta: { hurst: h },
    };
  },
});

// ── 6. Liquidity sweep reversal ──────────────────────────────────────────────

const sweep = qe({
  id: 'qe_sweep',
  name: 'QE · Liquidity sweep reversal',
  summary: 'Bar runs the stops under the 20-bar low (over the high) and closes back inside in the top (bottom) 40 % → reverse toward the range middle.',
  kind: 'reversion',
  minBars: 30,
  params: [nParam('look', 'Range bars', 20, 5, 100), nParam('clv', 'Close location', 0.6, 0.5, 0.9, 0.05)],
  prep: () => ({}),
  at: (_c, s, i, p) => {
    const n = num(p, 'look');
    const lo = lowest(s, i - n, i - 1);
    const hi = highest(s, i - n, i - 1);
    const x = clv(s, i);
    const a = atrAt(s, i);
    const dir: Dir | null = s.l[i] < lo && s.c[i] > lo && x >= num(p, 'clv') ? 'long' : s.h[i] > hi && s.c[i] < hi && x <= 1 - num(p, 'clv') ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: L(dir) ? s.l[i] - 0.2 * a : s.h[i] + 0.2 * a,
      fixedTargets: [meanTarget(dir, s.c[i], (hi + lo) / 2, a, 0.5)],
      reasons: [`Swept the ${n}-bar ${L(dir) ? 'low' : 'high'} (${fp(L(dir) ? lo : hi)}) and closed back inside`],
      ...revText(dir, 'stop run rejected', 'the range middle'),
    };
  },
});

// ── 7. Delta divergence at a new extreme (real order flow) ───────────────────

const deltaDiv = qe({
  id: 'qe_deltadiv',
  name: 'QE · Delta divergence (order flow)',
  summary: 'New 10-bar low but net aggressive selling of the last 5 bars is smaller than the 5 before and this bar is net bought → reversal (short mirrored). Needs real delta.',
  kind: 'reversion',
  minBars: 30,
  params: [],
  prep: () => ({}),
  at: (_c, s, i) => {
    if (!hasDelta(s, i)) return null;
    const d = s.d.delta;
    let a5 = 0;
    let b5 = 0;
    for (let j = 0; j < 5; j++) {
      a5 += d[i - j];
      b5 += d[i - 5 - j];
    }
    const a = atrAt(s, i);
    const newLo = s.l[i] <= lowest(s, i - 10, i - 1);
    const newHi = s.h[i] >= highest(s, i - 10, i - 1);
    const dir: Dir | null = newLo && a5 > b5 && d[i] > 0 && s.c[i] > s.o[i] ? 'long' : newHi && a5 < b5 && d[i] < 0 && s.c[i] < s.o[i] ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: L(dir) ? s.l[i] - 0.3 * a : s.h[i] + 0.3 * a,
      fixedTargets: [meanTarget(dir, s.c[i], s.ema(20)[i], a, 0.5)],
      reasons: [`New 10-bar ${L(dir) ? 'low' : 'high'} while aggressive ${L(dir) ? 'selling' : 'buying'} faded (5-bar delta ${fp(b5)} → ${fp(a5)})`, `Signal bar net ${L(dir) ? 'bought' : 'sold'} (delta ${fp(d[i])})`],
      ...revText(dir, 'delta divergence', 'the 20 EMA'),
    };
  },
});

// ── 8. Absorption at the low / high (real order flow) ────────────────────────

const absorb = qe({
  id: 'qe_absorb',
  name: 'QE · Absorption reversal (order flow)',
  summary: 'Volume ≥ 2× average at a 20-bar low, net SELLING on the bar, yet it closes in the top 40 % → passive buyers absorbed the sellers (short mirrored). Needs real delta.',
  kind: 'reversion',
  minBars: 30,
  params: [nParam('rv', 'Relative volume', 2, 1.2, 5, 0.1)],
  prep: () => ({}),
  at: (_c, s, i, p) => {
    if (!hasDelta(s, i)) return null;
    const rv = rvol(s, i);
    if (!(rv >= num(p, 'rv'))) return null;
    const x = clv(s, i);
    const a = atrAt(s, i);
    const d = s.d.delta[i];
    const dir: Dir | null = s.l[i] <= lowest(s, i - 20, i - 1) && x > 0.6 && d < 0 ? 'long' : s.h[i] >= highest(s, i - 20, i - 1) && x < 0.4 && d > 0 ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: L(dir) ? s.l[i] - 0.3 * a : s.h[i] + 0.3 * a,
      fixedTargets: [meanTarget(dir, s.c[i], s.ema(20)[i], a, 0.5)],
      reasons: [`${f1(rv)}× volume at the 20-bar ${L(dir) ? 'low' : 'high'}, net ${L(dir) ? 'selling' : 'buying'} (delta ${fp(d)}) absorbed — close at ${Math.round(x * 100)} % of range`],
      ...revText(dir, 'absorption', 'the 20 EMA'),
    };
  },
});

// ── 9. Fisher transform reversal with the trend ──────────────────────────────

const fisher = qe({
  id: 'qe_fisher',
  name: 'QE · Fisher transform turn',
  summary: 'Fisher transform (10) below −2 turns up through its trigger while price holds above the 200 EMA (short mirrored).',
  kind: 'reversion',
  minBars: 210,
  params: [nParam('lvl', 'Extreme level', 2, 1, 4, 0.1)],
  prep: (s) => ({ f: s.get('qe:fish:10', () => fisherTransform(s.d, 10)), e200: s.ema(200), e20: s.ema(20) }),
  at: (c, s, i, p) => {
    const { fish, trigger } = c.f;
    const lv = num(p, 'lvl');
    const a = atrAt(s, i);
    const up = fish[i - 1] < -lv && fish[i] > trigger[i] && fish[i - 1] <= trigger[i - 1] && s.c[i] > c.e200[i];
    const dn = fish[i - 1] > lv && fish[i] < trigger[i] && fish[i - 1] >= trigger[i - 1] && s.c[i] < c.e200[i];
    const dir: Dir | null = up ? 'long' : dn ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: swingStop(s, i, dir, 5, 0.3),
      fixedTargets: [meanTarget(dir, s.c[i], c.e20[i], a, 0.5)],
      reasons: [`Fisher ${f1(fish[i - 1])} turned ${L(dir) ? 'up' : 'down'} through its trigger with the 200 EMA trend`],
      ...revText(dir, 'Fisher turn', 'the 20 EMA'),
    };
  },
});

// ── 10. Regression channel pullback ──────────────────────────────────────────

const regChan = qe({
  id: 'qe_regchan',
  name: 'QE · Regression channel pullback',
  summary: 'Rising 50-bar regression line; low pierces −2σ and the bar closes back inside → buy toward the regression line (short mirrored).',
  kind: 'reversion',
  minBars: 60,
  params: [nParam('len', 'Regression bars', 50, 20, 200), nParam('k', 'Band (σ)', 2, 1.5, 3.5, 0.1)],
  prep: (s, p) => regBand(s, num(p, 'len')),
  at: (c, s, i, p) => {
    const k = num(p, 'k');
    const lo = c.mid[i] - k * c.sd[i];
    const hi = c.mid[i] + k * c.sd[i];
    const a = atrAt(s, i);
    const dir: Dir | null = c.mid[i] > c.mid[i - 5] && s.l[i] < lo && s.c[i] > lo ? 'long' : c.mid[i] < c.mid[i - 5] && s.h[i] > hi && s.c[i] < hi ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: L(dir) ? s.l[i] - 0.4 * a : s.h[i] + 0.4 * a,
      fixedTargets: [meanTarget(dir, s.c[i], c.mid[i], a)],
      reasons: [`${L(dir) ? 'Rising' : 'Falling'} regression channel; pierced the ${k}σ band and closed back inside`],
      ...revText(dir, 'channel band rejection', 'the regression line'),
    };
  },
});

// ── 11. Three lower closes in an uptrend ─────────────────────────────────────

const threeDown = qe({
  id: 'qe_3down',
  name: 'QE · Three-bar exhaustion',
  summary: 'Three consecutive lower closes above the 200 SMA (higher closes below it) → buy the exhaustion, target the 5 SMA.',
  kind: 'reversion',
  minBars: 210,
  params: [nParam('stopAtr', 'Stop (ATR)', 2.5, 1, 5, 0.25)],
  prep: (s) => ({ s200: s.sma(200), s5: s.sma(5) }),
  at: (c, s, i, p) => {
    const a = atrAt(s, i);
    const down = s.c[i] < s.c[i - 1] && s.c[i - 1] < s.c[i - 2] && s.c[i - 2] < s.c[i - 3];
    const up = s.c[i] > s.c[i - 1] && s.c[i - 1] > s.c[i - 2] && s.c[i - 2] > s.c[i - 3];
    const dir: Dir | null = down && s.c[i] > c.s200[i] ? 'long' : up && s.c[i] < c.s200[i] ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: s.c[i] - g(dir) * num(p, 'stopAtr') * a,
      fixedTargets: [meanTarget(dir, s.c[i], c.s5[i], a)],
      reasons: [`Three ${L(dir) ? 'lower' : 'higher'} closes against the 200 SMA trend`],
      ...revText(dir, 'three-bar exhaustion', 'the 5 SMA'),
    };
  },
});

// ── 12. Stochastic RSI hook with ADX trend ───────────────────────────────────

const stochRsiTrend = qe({
  id: 'qe_srsi',
  name: 'QE · Stoch-RSI trend hook',
  summary: 'Stochastic RSI hooks up from under 15 while EMA50 > EMA200, price above EMA50 and ADX ≥ 20 with +DI leading (short mirrored).',
  kind: 'trend',
  minBars: 210,
  params: [],
  prep: (s) => ({ k: stochRsi(s, 14, 14), e50: s.ema(50), e200: s.ema(200), dm: s.dmi(14) }),
  at: (c, s, i) => {
    const up = c.k[i - 1] < 15 && c.k[i] > c.k[i - 1] + 5 && c.e50[i] > c.e200[i] && s.c[i] > c.e50[i] && c.dm.adx[i] >= 20 && c.dm.plus[i] > c.dm.minus[i];
    const dn = c.k[i - 1] > 85 && c.k[i] < c.k[i - 1] - 5 && c.e50[i] < c.e200[i] && s.c[i] < c.e50[i] && c.dm.adx[i] >= 20 && c.dm.minus[i] > c.dm.plus[i];
    const dir: Dir | null = up ? 'long' : dn ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: swingStop(s, i, dir, 6, 0.3),
      reasons: [`Stoch-RSI hooked ${L(dir) ? 'up' : 'down'} from ${f1(c.k[i - 1])}`, `ADX ${f1(c.dm.adx[i])} trend with the 50/200 EMAs`],
      ...trendText(dir, 'Stoch-RSI hook in trend'),
    };
  },
});

// ── 13. Keltner pullback in a stacked trend ──────────────────────────────────

const keltPull = qe({
  id: 'qe_keltpull',
  name: 'QE · Keltner trend pullback',
  summary: 'EMA20 > EMA50 > EMA100 (50 rising); low tags the lower 20/2 Keltner band and the bar closes up → continuation (short mirrored).',
  kind: 'trend',
  minBars: 110,
  params: [],
  prep: (s) => ({ k: s.keltner(20, 2), e20: s.ema(20), e50: s.ema(50), e100: s.ema(100) }),
  at: (c, s, i) => {
    const up = c.e20[i] > c.e50[i] && c.e50[i] > c.e100[i] && c.e50[i] > c.e50[i - 5];
    const dn = c.e20[i] < c.e50[i] && c.e50[i] < c.e100[i] && c.e50[i] < c.e50[i - 5];
    const dir: Dir | null =
      up && s.l[i] <= c.k.lower[i] && s.c[i] > s.o[i] && s.c[i] > c.k.lower[i] ? 'long' : dn && s.h[i] >= c.k.upper[i] && s.c[i] < s.o[i] && s.c[i] < c.k.upper[i] ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: swingStop(s, i, dir, 3, 0.4),
      targets: [c.e20[i]],
      reasons: ['Stacked EMAs (20 / 50 / 100) with a rising 50', `Pullback tagged the ${L(dir) ? 'lower' : 'upper'} Keltner band and was rejected`],
      ...trendText(dir, 'Keltner pullback rejected'),
    };
  },
});

// ── 14. Outside-band fade in a quiet market ──────────────────────────────────

const bbFade = qe({
  id: 'qe_bbfade',
  name: 'QE · Quiet-market band fade',
  summary: 'ADX under 20 (no trend); previous close outside the 20/2.5 Bollinger band, this close back inside → fade to the middle.',
  kind: 'reversion',
  minBars: 40,
  params: [nParam('adx', 'Max ADX', 20, 10, 30)],
  prep: (s) => ({ b: s.bb(20, 2.5), dm: s.dmi(14) }),
  at: (c, s, i, p) => {
    if (!(c.dm.adx[i] < num(p, 'adx'))) return null;
    const a = atrAt(s, i);
    const dir: Dir | null = s.c[i - 1] < c.b.lower[i - 1] && s.c[i] > c.b.lower[i] ? 'long' : s.c[i - 1] > c.b.upper[i - 1] && s.c[i] < c.b.upper[i] ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: swingStop(s, i, dir, 3, 0.3),
      fixedTargets: [meanTarget(dir, s.c[i], c.b.basis[i], a)],
      reasons: [`ADX ${f1(c.dm.adx[i])} — ranging`, 'Close back inside the 2.5σ band'],
      ...revText(dir, 'band re-entry in a range', 'the middle band'),
    };
  },
});

// ── 15. Capitulation bar snap-back ───────────────────────────────────────────

const capitulation = qe({
  id: 'qe_capit',
  name: 'QE · Capitulation snap-back',
  summary: 'One-bar return beyond −3σ of the last 100 returns, closing off its low, above the 200 EMA → buy a 50 % retrace of the bar (short mirrored).',
  kind: 'reversion',
  minBars: 210,
  params: [nParam('z', 'Return z-score', 3, 2, 6, 0.1)],
  prep: (s) => ({ e200: s.ema(200) }),
  at: (c, s, i, p) => {
    const n = 100;
    let m = 0;
    let v = 0;
    for (let j = i - n; j < i; j++) m += s.c[j] / s.c[j - 1] - 1;
    m /= n;
    for (let j = i - n; j < i; j++) v += (s.c[j] / s.c[j - 1] - 1 - m) ** 2;
    const sd = Math.sqrt(v / n);
    const z = sd > 0 ? (s.c[i] / s.c[i - 1] - 1 - m) / sd : NaN;
    const a = atrAt(s, i);
    const zl = num(p, 'z');
    const dir: Dir | null = z < -zl && clv(s, i) > 0.25 && s.c[i] > c.e200[i] ? 'long' : z > zl && clv(s, i) < 0.75 && s.c[i] < c.e200[i] ? 'short' : null;
    if (!dir) return null;
    const half = s.c[i] + 0.5 * (s.o[i] - s.c[i]);
    return {
      dir,
      state: 'triggered',
      stop: L(dir) ? s.l[i] - 0.5 * a : s.h[i] + 0.5 * a,
      fixedTargets: [meanTarget(dir, s.c[i], half, a, 0.3)],
      reasons: [`Return z-score ${f1(z)} — capitulation against the 200 EMA trend`],
      ...revText(dir, 'capitulation bar', 'half of the bar'),
      meta: { z },
    };
  },
});

// ── 16. Volume climax reversal ───────────────────────────────────────────────

const climax = qe({
  id: 'qe_climax',
  name: 'QE · Volume climax reversal',
  summary: 'Volume ≥ 3× average at a 30-bar low with a lower wick over 55 % of the range → selling climax, buy toward the 20 EMA (short mirrored).',
  kind: 'reversion',
  minBars: 40,
  params: [nParam('rv', 'Relative volume', 3, 1.5, 8, 0.1)],
  prep: (s) => ({ e20: s.ema(20) }),
  at: (c, s, i, p) => {
    const rv = rvol(s, i);
    if (!(rv >= num(p, 'rv'))) return null;
    const rng = s.h[i] - s.l[i];
    if (!(rng > 0)) return null;
    const lw = (Math.min(s.o[i], s.c[i]) - s.l[i]) / rng;
    const uw = (s.h[i] - Math.max(s.o[i], s.c[i])) / rng;
    const a = atrAt(s, i);
    const dir: Dir | null = lw > 0.55 && s.l[i] <= lowest(s, i - 30, i - 1) ? 'long' : uw > 0.55 && s.h[i] >= highest(s, i - 30, i - 1) ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: L(dir) ? s.l[i] - 0.2 * a : s.h[i] + 0.2 * a,
      fixedTargets: [meanTarget(dir, s.c[i], c.e20[i], a, 0.5)],
      reasons: [`${f1(rv)}× volume ${L(dir) ? 'selling' : 'buying'} climax rejected at the 30-bar ${L(dir) ? 'low' : 'high'}`],
      ...revText(dir, 'climax rejection', 'the 20 EMA'),
    };
  },
});

// ── 17. Higher-timeframe trend + lower-timeframe dip ─────────────────────────

const htfDip = qe({
  id: 'qe_htfdip',
  name: 'QE · HTF trend, LTF dip',
  summary: 'Higher timeframe (4×) above a rising 50 EMA; on this timeframe RSI(3) under 15 → buy the dip (short mirrored).',
  kind: 'trend',
  minBars: 60,
  params: [nParam('lo', 'RSI(3) oversold', 15, 5, 30)],
  prep: (s, _p, ctx) => {
    // Only higher-timeframe bars that had fully closed by the close of the last bar here (no look-ahead).
    const last = ctx.bars[ctx.bars.length - 1];
    const asOf = last ? last.t + ctx.tfMs : 0;
    const hb = (ctx.htf?.bars ?? []).filter((b) => b.t + (ctx.htf?.tfMs ?? 0) <= asOf);
    let bias = 0;
    if (hb.length >= 60) {
      const k = 2 / 51;
      let e = hb[0].c;
      let e5 = e;
      for (let j = 1; j < hb.length; j++) {
        if (j === hb.length - 5) e5 = e;
        e = hb[j].c * k + e * (1 - k);
      }
      const last = hb[hb.length - 1].c;
      bias = last > e && e > e5 ? 1 : last < e && e < e5 ? -1 : 0;
    }
    return { bias, r3: s.rsi(3) };
  },
  at: (c, s, i, p) => {
    const lo = num(p, 'lo');
    const dir: Dir | null = c.bias > 0 && c.r3[i] < lo ? 'long' : c.bias < 0 && c.r3[i] > 100 - lo ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: swingStop(s, i, dir, 5, 0.5),
      targets: [L(dir) ? highest(s, i - 10, i) : lowest(s, i - 10, i)],
      reasons: [`Higher timeframe ${L(dir) ? 'up' : 'down'}trend (beyond a ${L(dir) ? 'rising' : 'falling'} 50 EMA)`, `RSI(3) ${f1(c.r3[i])} — ${L(dir) ? 'oversold' : 'overbought'} dip`],
      ...trendText(dir, 'dip against the higher-timeframe trend'),
    };
  },
});

// ── 18. Heikin-Ashi turn in trend ────────────────────────────────────────────

const haTurn = qe({
  id: 'qe_haturn',
  name: 'QE · Heikin-Ashi trend resumption',
  summary: 'Above the 200 EMA, two or more bearish Heikin-Ashi candles then a bullish one with no lower shadow → trend resumes (short mirrored).',
  kind: 'trend',
  minBars: 210,
  params: [],
  prep: (s) => ({ ha: s.get('qe:ha', () => heikinAshi(s.d)), e200: s.ema(200) }),
  at: (c, s, i) => {
    const { o, h, l, c: hc } = c.ha;
    const bull = (j: number) => hc[j] > o[j];
    const tiny = 1e-9 + 0.02 * (h[i] - l[i]);
    const up = bull(i) && !bull(i - 1) && !bull(i - 2) && Math.min(o[i], hc[i]) - l[i] <= tiny && s.c[i] > c.e200[i];
    const dn = !bull(i) && bull(i - 1) && bull(i - 2) && h[i] - Math.max(o[i], hc[i]) <= tiny && s.c[i] < c.e200[i];
    const dir: Dir | null = up ? 'long' : dn ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: swingStop(s, i, dir, 4, 0.3),
      reasons: [`Heikin-Ashi flipped ${L(dir) ? 'bullish' : 'bearish'} with no opposite shadow after a pullback`, `Price ${L(dir) ? 'above' : 'below'} the 200 EMA`],
      ...trendText(dir, 'Heikin-Ashi resumption'),
    };
  },
});

// ── 19. Donchian midline pullback after a breakout ───────────────────────────

const donMid = qe({
  id: 'qe_donmid',
  name: 'QE · Breakout midline retest',
  summary: 'A 55-bar Donchian breakout in the last 20 bars; price pulls back to the channel midline and closes up → continuation (short mirrored).',
  kind: 'trend',
  minBars: 80,
  params: [],
  prep: (s) => ({ hh: s.hh(55), ll: s.ll(55) }),
  at: (c, s, i) => {
    let upBo = false;
    let dnBo = false;
    for (let j = i - 20; j < i; j++) {
      if (s.h[j] >= c.hh[j - 1]) upBo = true;
      if (s.l[j] <= c.ll[j - 1]) dnBo = true;
    }
    const mid = (c.hh[i] + c.ll[i]) / 2;
    const a = atrAt(s, i);
    const dir: Dir | null =
      upBo && !dnBo && s.l[i] <= mid + 0.2 * a && s.c[i] > mid && s.c[i] > s.o[i] ? 'long' : dnBo && !upBo && s.h[i] >= mid - 0.2 * a && s.c[i] < mid && s.c[i] < s.o[i] ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: L(dir) ? Math.min(s.l[i], mid) - 0.5 * a : Math.max(s.h[i], mid) + 0.5 * a,
      targets: [L(dir) ? c.hh[i] : c.ll[i]],
      reasons: ['55-bar breakout in the last 20 bars', `Retest of the channel midline (${fp(mid)}) held`],
      ...trendText(dir, 'midline retest after a breakout'),
    };
  },
});

// ── 20. Squeeze release ──────────────────────────────────────────────────────

const squeeze = qe({
  id: 'qe_squeeze',
  name: 'QE · Volatility squeeze release',
  summary: 'Bollinger (20/2) inside Keltner (20/1.5) for ≥ 6 bars, then released with a close beyond the middle in the direction of the 20-bar regression slope.',
  kind: 'breakout',
  minBars: 60,
  params: [nParam('bars', 'Squeeze bars', 6, 3, 30)],
  prep: (s) => ({ b: s.bb(20, 2), k: s.keltner(20, 1.5), m: s.get('qe:lr20', () => linregEnd(s.c, 20)) }),
  at: (c, s, i, p) => {
    const inSq = (j: number) => c.b.upper[j] < c.k.upper[j] && c.b.lower[j] > c.k.lower[j];
    if (inSq(i)) return null;
    for (let j = i - num(p, 'bars'); j < i; j++) if (!inSq(j)) return null;
    const slope = c.m[i] - c.m[i - 3];
    const dir: Dir | null = slope > 0 && s.c[i] > c.b.basis[i] && s.c[i] > s.o[i] ? 'long' : slope < 0 && s.c[i] < c.b.basis[i] && s.c[i] < s.o[i] ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: L(dir) ? c.k.lower[i] : c.k.upper[i],
      reasons: [`Squeeze of ${num(p, 'bars')}+ bars released ${L(dir) ? 'up' : 'down'} with momentum`],
      ...trendText(dir, 'squeeze release'),
    };
  },
});

// ── 21. ATR band stretch ─────────────────────────────────────────────────────

const atrStretch = qe({
  id: 'qe_stretch',
  name: 'QE · ATR stretch reversion',
  summary: 'Rising 100 EMA; close more than 2.5×ATR under the 20 EMA → buy the stretch back toward the 20 EMA (short mirrored).',
  kind: 'reversion',
  minBars: 110,
  params: [nParam('k', 'Stretch (ATR)', 2.5, 1.5, 5, 0.1)],
  prep: (s) => ({ e20: s.ema(20), e100: s.ema(100) }),
  at: (c, s, i, p) => {
    const a = atrAt(s, i);
    const k = num(p, 'k');
    const dir: Dir | null = c.e100[i] > c.e100[i - 5] && s.c[i] < c.e20[i] - k * a ? 'long' : c.e100[i] < c.e100[i - 5] && s.c[i] > c.e20[i] + k * a ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: s.c[i] - g(dir) * 2 * a,
      fixedTargets: [meanTarget(dir, s.c[i], c.e20[i], a, 0.5)],
      reasons: [`Stretched ${f1(Math.abs(s.c[i] - c.e20[i]) / a)}×ATR from the 20 EMA against the 100 EMA trend`],
      ...revText(dir, 'ATR stretch', 'the 20 EMA'),
    };
  },
});

// ── 22. Cumulative-delta trend pullback (real order flow) ────────────────────

const cvdTrend = qe({
  id: 'qe_cvdtrend',
  name: 'QE · Cumulative-delta trend pullback',
  summary: '20-bar cumulative delta and the 50 EMA both rising; price dips to the 20 EMA and closes back above it on net buying (short mirrored). Needs real delta.',
  kind: 'trend',
  minBars: 60,
  params: [],
  prep: (s) => ({ e20: s.ema(20), e50: s.ema(50) }),
  at: (c, s, i) => {
    if (!hasDelta(s, i)) return null;
    let cvd = 0;
    let cvd0 = 0;
    for (let j = 0; j < 20; j++) {
      cvd += s.d.delta[i - j];
      cvd0 += s.d.delta[i - 10 - j];
    }
    const d = s.d.delta[i];
    const up = cvd > 0 && cvd > cvd0 && c.e50[i] > c.e50[i - 5] && s.l[i] <= c.e20[i] && s.c[i] > c.e20[i] && d > 0;
    const dn = cvd < 0 && cvd < cvd0 && c.e50[i] < c.e50[i - 5] && s.h[i] >= c.e20[i] && s.c[i] < c.e20[i] && d < 0;
    const dir: Dir | null = up ? 'long' : dn ? 'short' : null;
    if (!dir) return null;
    return {
      dir,
      state: 'triggered',
      stop: swingStop(s, i, dir, 4, 0.3),
      reasons: [`20-bar cumulative delta ${fp(cvd)} ${L(dir) ? 'rising' : 'falling'} with the 50 EMA`, `20 EMA retest closed ${L(dir) ? 'up' : 'down'} on net ${L(dir) ? 'buying' : 'selling'}`],
      ...trendText(dir, 'order-flow trend pullback'),
    };
  },
});

// ── 23. Opening-range false break ────────────────────────────────────────────

const orFail = qe({
  id: 'qe_orfail',
  name: 'QE · Opening-range false break',
  summary: 'UTC-day opening range = first hour; price breaks above (below) it and closes back inside within 2 bars → fade to the middle of the range.',
  kind: 'reversion',
  minBars: 40,
  params: [],
  prep: (_s, _p, ctx) => ({ tf: ctx.tfMs }),
  at: (c, s, i) => {
    if (c.tf > 30 * 60_000) return null;
    const day = Math.floor(s.t[i] / 86_400_000) * 86_400_000;
    const orEnd = day + 3_600_000;
    if (s.t[i] < orEnd + c.tf) return null;
    let j = i;
    while (j >= 0 && s.t[j] >= day) j--;
    let hi = -Infinity;
    let lo = Infinity;
    for (let k = j + 1; k <= i && s.t[k] < orEnd; k++) {
      hi = Math.max(hi, s.h[k]);
      lo = Math.min(lo, s.l[k]);
    }
    if (!isNum(hi) || !isNum(lo) || !(hi > lo)) return null;
    const brokeUp = s.h[i] > hi || s.h[i - 1] > hi;
    const brokeDn = s.l[i] < lo || s.l[i - 1] < lo;
    const a = atrAt(s, i);
    const dir: Dir | null = brokeUp && !brokeDn && s.c[i] < hi && s.c[i - 1] >= hi - 0.1 * a ? 'short' : brokeDn && !brokeUp && s.c[i] > lo && s.c[i - 1] <= lo + 0.1 * a ? 'long' : null;
    if (!dir) return null;
    const ext = L(dir) ? Math.min(s.l[i], s.l[i - 1]) : Math.max(s.h[i], s.h[i - 1]);
    return {
      dir,
      state: 'triggered',
      stop: ext - g(dir) * 0.3 * a,
      fixedTargets: [meanTarget(dir, s.c[i], (hi + lo) / 2, a)],
      reasons: [`Failed break of the opening range ${L(dir) ? 'low' : 'high'} (${fp(L(dir) ? lo : hi)})`],
      ...revText(dir, 'opening-range false break', 'the middle of the opening range'),
    };
  },
});

// ── 24. Quantum Confluence (ensemble) ────────────────────────────────────────

const quantum = qe({
  id: 'qe_quantum',
  name: 'QE · Quantum Confluence',
  summary: 'Votes from six independent reversion edges (RSI 2, IBS, VWAP z, Fisher, Bollinger, sweep); ≥ 3 agree in the direction of the 200 EMA → trade toward the mean.',
  kind: 'reversion',
  minBars: 210,
  params: [nParam('votes', 'Votes needed', 3, 2, 6)],
  prep: (s) => ({ r2: s.rsi(2), v: vwapBand(s, 48), f: s.get('qe:fish:10', () => fisherTransform(s.d, 10)), b: s.bb(20, 2), e200: s.ema(200), e20: s.ema(20) }),
  at: (c, s, i, p) => {
    const z = (s.c[i] - c.v.mid[i]) / c.v.sd[i];
    const x = clv(s, i);
    const lo20 = lowest(s, i - 20, i - 1);
    const hi20 = highest(s, i - 20, i - 1);
    const longVotes: [string, boolean][] = [
      ['RSI(2) < 10', c.r2[i] < 10],
      ['IBS < 0.2', x < 0.2],
      ['VWAP z < −2', z < -2],
      ['Fisher < −2', c.f.fish[i] < -2],
      ['Close under the lower Bollinger band', s.c[i] < c.b.lower[i]],
      ['20-bar low swept and reclaimed', s.l[i] < lo20 && s.c[i] > lo20],
    ];
    const shortVotes: [string, boolean][] = [
      ['RSI(2) > 90', c.r2[i] > 90],
      ['IBS > 0.8', x > 0.8],
      ['VWAP z > 2', z > 2],
      ['Fisher > 2', c.f.fish[i] > 2],
      ['Close over the upper Bollinger band', s.c[i] > c.b.upper[i]],
      ['20-bar high swept and rejected', s.h[i] > hi20 && s.c[i] < hi20],
    ];
    const need = num(p, 'votes');
    const nl = longVotes.filter((v) => v[1]).length;
    const ns = shortVotes.filter((v) => v[1]).length;
    const dir: Dir | null = nl >= need && s.c[i] > c.e200[i] ? 'long' : ns >= need && s.c[i] < c.e200[i] ? 'short' : null;
    if (!dir) return null;
    const a = atrAt(s, i);
    const votes = (L(dir) ? longVotes : shortVotes).filter((v) => v[1]).map((v) => v[0]);
    return {
      dir,
      state: 'triggered',
      stop: s.c[i] - g(dir) * 2.5 * a,
      fixedTargets: [meanTarget(dir, s.c[i], c.e20[i], a, 0.4)],
      reasons: [`${votes.length} of 6 edges agree: ${votes.join(', ')}`, 'With the 200 EMA trend'],
      ...revText(dir, 'multi-edge confluence', 'the 20 EMA'),
      meta: { votes: votes.length },
    };
  },
});

export const QUANT_EDGE_DETECTORS: Detector[] = [
  rsi2,
  ibs,
  vwapZ,
  kalmanPull,
  hurstFade,
  sweep,
  deltaDiv,
  absorb,
  fisher,
  regChan,
  threeDown,
  stochRsiTrend,
  keltPull,
  bbFade,
  capitulation,
  climax,
  htfDip,
  haTurn,
  donMid,
  squeeze,
  atrStretch,
  cvdTrend,
  orFail,
  quantum,
];
