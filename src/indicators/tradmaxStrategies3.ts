/**
 * TradMax strategies, set 3: the quantitative engines — state-space filtering (Kalman), fractal / regime statistics
 * (Hurst via the variance ratio), information theory (permutation entropy), volatility-normalised z-scores, spectral
 * cycle analysis and Bayesian learning. Same contract as sets 1–2: each `evalBar` drives both the signals and the
 * rules checker, using closed candles only. Nothing here trades.
 */
import { atrOf, erOf, priorHigh, priorLow, smaOf, stdevOf, type TmBar, type TmCheck, type TmDraw, type TmEval, type TmField, type TmSignal, type TmStrategy, type TmTrade } from './tradmaxCore';

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
type Dirs = 'both' | 'long' | 'short';
const allow = (dirs: Dirs, d: 1 | -1) => dirs === 'both' || (dirs === 'long' ? d === 1 : d === -1);
const DIRS_FIELD: TmField = {
  k: 'dirs',
  label: 'Sides',
  type: 'select',
  opts: [
    ['both', 'Long and short'],
    ['long', 'Long only'],
    ['short', 'Short only'],
  ],
};
const f = (v: number) => (!Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(5)).toString());
const x2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : '—');
const ck = (n: number, ok: boolean | undefined, text: string): TmCheck => ({
  mark: ok === true ? '✓' : ok === false ? '✗' : '…',
  text: `${'①②③④⑤⑥⑦⑧'[n - 1]} ${text}`,
});
const stageOf = (c: TmCheck[]) => {
  let n = 0;
  for (const x of c) {
    if (x.mark !== '✓') break;
    n++;
  }
  return n;
};
const logRet = (bars: readonly TmBar[]) => bars.map((b, i) => (i ? Math.log(b.c / bars[i - 1].c) : 0));

// ═════════════════ TREND — Kalman Trend Filter ═════════════════
export interface KtfP {
  track: number;
  atrLen: number;
  slopeMin: number;
  persist: number;
  touch: number;
  stopAtr: number;
  trailAtr: number;
  maxHold: number;
  dirs: Dirs;
}
/** Steady-state Kalman filter for a local-linear-trend model (the alpha-beta filter), from the tracking index λ. */
export function kalmanTrend(close: readonly number[], lambda: number): { level: number[]; slope: number[] } {
  const r = (4 + lambda - Math.sqrt(8 * lambda + lambda * lambda)) / 4;
  const alpha = 1 - r * r;
  const beta = 2 * (2 - alpha) - 4 * Math.sqrt(1 - alpha);
  const level: number[] = new Array(close.length);
  const slope: number[] = new Array(close.length);
  let L = close[0];
  let S = 0;
  for (let i = 0; i < close.length; i++) {
    if (i > 0) {
      const pred = L + S;
      const e = close[i] - pred;
      L = pred + alpha * e;
      S = S + beta * e;
    }
    level[i] = L;
    slope[i] = S;
  }
  return { level, slope };
}
export const KTF: TmStrategy<KtfP> = {
  id: 'tm-ktf',
  name: 'Kalman Trend Filter',
  style: 'Trend trading',
  idea: 'Price = a hidden trend + noise. A Kalman filter (local-linear-trend model) separates the two and estimates the hidden level and its slope at every candle, adapting faster than a moving average of the same smoothness. Trade only when the estimated slope is large against volatility and has persisted, buy the pullback to the filtered level, and leave the moment the filter says the slope has turned.',
  rules: [
    'Significant slope: the filtered slope ≥ the minimum (in ATR per candle)',
    'Persistent: the slope has kept its sign for N candles',
    'Pullback to the filtered level',
    'Rejection: closes back on the trend side, in the trend colour',
    'Enter at the close · stop in ATR · trail · exit when the slope turns',
  ],
  defaultTf: H,
  tfs: [15 * M, H, 4 * H, D],
  defaults: {
    track: 0.005,
    atrLen: 20,
    slopeMin: 0.02,
    persist: 8,
    touch: 0.3,
    stopAtr: 3,
    trailAtr: 6,
    maxHold: 400,
    dirs: 'both',
  },
  fields: [
    {
      k: 'track',
      label: 'Filter tracking index λ (higher = faster)',
      type: 'num',
      min: 0.001,
      max: 1,
      step: 0.001,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'slopeMin',
      label: '1 · Slope at least (× ATR per candle)',
      type: 'num',
      min: 0,
      max: 1,
      step: 0.01,
    },
    {
      k: 'persist',
      label: '2 · Same slope sign for (candles)',
      type: 'num',
      min: 1,
      max: 50,
      step: 1,
    },
    {
      k: 'touch',
      label: '3 · Pullback to within (× ATR of the level)',
      type: 'num',
      min: 0,
      max: 3,
      step: 0.05,
    },
    {
      k: 'stopAtr',
      label: '5 · Stop (× ATR)',
      type: 'num',
      min: 0.25,
      max: 10,
      step: 0.25,
    },
    {
      k: 'trailAtr',
      label: '5 · Trail (× ATR)',
      type: 'num',
      min: 0.5,
      max: 15,
      step: 0.25,
    },
    {
      k: 'maxHold',
      label: 'Close after (bars)',
      type: 'num',
      min: 10,
      max: 5000,
      step: 10,
    },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.atrLen, 50) + p.persist + 1,
  prepare: (bars, p) => {
    const { level, slope } = kalmanTrend(
      bars.map((b) => b.c),
      p.track,
    );
    const atr = atrOf(bars, p.atrLen);
    const exLong = slope.map((s, i) => (s <= 0 ? bars[i].c * 10 : NaN));
    const exShort = slope.map((s) => (s >= 0 ? 0 : NaN));
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const sn = slope[i] / atr[i];
      const d: 1 | -1 | 0 = sn > 0 ? 1 : sn < 0 ? -1 : 0;
      const sig = Math.abs(sn) >= p.slopeMin;
      const c: TmCheck[] = [ck(1, sig ? true : undefined, `Filtered slope ${sn >= 0 ? '+' : ''}${x2(sn)} ATR/candle (need ±${p.slopeMin})`)];
      let run = 0;
      for (let k = i; k > 0 && d !== 0 && Math.sign(slope[k]) === d; k--) run++;
      const pers = sig && run >= p.persist;
      c.push(ck(2, !sig ? undefined : pers ? true : undefined, `Slope ${d === 1 ? 'up' : 'down'} for ${run} candles (need ${p.persist})`));
      const pull = pers && (d === 1 ? b.l <= level[i] + p.touch * atr[i] : b.h >= level[i] - p.touch * atr[i]);
      c.push(ck(3, !pers ? undefined : pull ? true : undefined, pull ? `Pulled back to the filtered level ${f(level[i])}` : `Waiting for a pullback to ${f(level[i])}`));
      const rej = pull && (d === 1 ? b.c > level[i] && b.c > b.o : b.c < level[i] && b.c < b.o);
      c.push(ck(4, !pull ? undefined : rej, rej ? 'Rejected the level in the trend colour' : 'Closed through the level / wrong colour'));
      let signal: TmSignal | undefined;
      if (rej && d && allow(p.dirs, d))
        signal = {
          dir: d,
          stop: b.c - d * p.stopAtr * atr[i],
          maxHold: p.maxHold,
          trail: { mult: p.trailAtr, atr },
          exitLine: d === 1 ? exLong : exShort,
          tag: 'Kalman pullback',
        };
      c.push(
        ck(
          5,
          signal ? true : undefined,
          signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · trail ${p.trailAtr} ATR · exit on a slope turn` : 'Entry at the close · exit when the filter’s slope turns',
        ),
      );
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return {
      evalBar,
      plots: [{ name: 'Kalman level', values: level, color: '#ce93d8' }],
    };
  },
};

// ═════════════════ ALGORITHMIC — Hurst Regime Engine ═════════════════
export interface HreP {
  win: number;
  q: number;
  hTrend: number;
  hRev: number;
  brk: number;
  zLen: number;
  zIn: number;
  atrLen: number;
  stopAtr: number;
  trailAtr: number;
  dirs: Dirs;
}
/** Rolling Hurst exponent from the variance ratio VR(q) of log returns over `win` bars: H ≈ ½ + ½·log VR / log q. */
export function hurstVR(rets: readonly number[], win: number, q: number): number[] {
  const out: number[] = new Array(rets.length).fill(NaN);
  for (let i = win + q; i < rets.length; i++) {
    let m = 0;
    for (let k = i - win + 1; k <= i; k++) m += rets[k];
    m /= win;
    let v1 = 0;
    for (let k = i - win + 1; k <= i; k++) v1 += (rets[k] - m) ** 2;
    v1 /= win - 1;
    let vq = 0;
    let n = 0;
    let s = 0;
    for (let j = i - win + 1; j < i - win + q; j++) s += rets[j];
    for (let k = i - win + q; k <= i; k++) {
      s += rets[k];
      if (k - q >= i - win + 1) s -= rets[k - q];
      vq += (s - q * m) ** 2;
      n++;
    }
    vq /= Math.max(1, n - 1);
    const vr = v1 > 0 ? vq / (q * v1) : 1;
    out[i] = 0.5 + (0.5 * Math.log(Math.max(vr, 1e-6))) / Math.log(q);
  }
  return out;
}
export const HRE: TmStrategy<HreP> = {
  id: 'tm-hre',
  name: 'Hurst Regime Engine',
  style: 'Algorithmic',
  idea: 'The Hurst exponent measures a market’s memory: above 0.5 moves tend to persist (trend), below 0.5 they tend to reverse (mean reversion). It is estimated every candle from the variance ratio of returns. The engine is really two: a channel breakout with a trailing stop while H says “persistent”, a z-score fade back to the mean while H says “anti-persistent”, and nothing in the random-walk zone between.',
  rules: [
    'Regime from the rolling Hurst exponent: PERSISTENT / ANTI-PERSISTENT / random',
    'Persistent → a close beyond the breakout channel · anti-persistent → a z-score extreme',
    'The bar confirms (breakout close / turn back toward the mean)',
    'Enter at the close · trend: trail · reversion: target the mean',
  ],
  defaultTf: H,
  tfs: [15 * M, H, 4 * H, D],
  defaults: {
    win: 100,
    q: 4,
    hTrend: 0.58,
    hRev: 0.42,
    brk: 20,
    zLen: 20,
    zIn: 2.5,
    atrLen: 20,
    stopAtr: 2,
    trailAtr: 3,
    dirs: 'both',
  },
  fields: [
    {
      k: 'win',
      label: '1 · Hurst window (bars)',
      type: 'num',
      min: 50,
      max: 1000,
      step: 10,
    },
    {
      k: 'q',
      label: '1 · Variance-ratio horizon q',
      type: 'num',
      min: 2,
      max: 50,
      step: 1,
    },
    {
      k: 'hTrend',
      label: '1 · Persistent at H ≥',
      type: 'num',
      min: 0.5,
      max: 0.9,
      step: 0.01,
    },
    {
      k: 'hRev',
      label: '1 · Anti-persistent at H ≤',
      type: 'num',
      min: 0.1,
      max: 0.5,
      step: 0.01,
    },
    {
      k: 'brk',
      label: '2 · Breakout channel (bars)',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'zLen',
      label: '2 · Z-score length',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'zIn',
      label: '2 · Z-score extreme at least',
      type: 'num',
      min: 1,
      max: 5,
      step: 0.1,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'stopAtr',
      label: '4 · Stop (× ATR)',
      type: 'num',
      min: 0.25,
      max: 10,
      step: 0.25,
    },
    {
      k: 'trailAtr',
      label: '4 · Trend trail (× ATR)',
      type: 'num',
      min: 0.5,
      max: 15,
      step: 0.25,
    },
    DIRS_FIELD,
  ],
  warm: (p) => p.win + p.q + 2,
  prepare: (bars, p) => {
    const hu = hurstVR(logRet(bars), p.win, p.q);
    const atr = atrOf(bars, p.atrLen);
    const c0 = bars.map((b) => b.c);
    const mean = smaOf(c0, p.zLen);
    const sd = stdevOf(c0, p.zLen);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const h = hu[i];
      const reg = h >= p.hTrend ? 'T' : h <= p.hRev ? 'R' : '';
      const c: TmCheck[] = [
        ck(1, reg ? true : undefined, `Hurst ${x2(h)} → ${reg === 'T' ? 'PERSISTENT (trend engine)' : reg === 'R' ? 'ANTI-PERSISTENT (reversion engine)' : 'random-walk zone — no trade'}`),
      ];
      if (!reg) return { dir: 0, stage: 0, checks: c };
      let signal: TmSignal | undefined;
      let d: 1 | -1 | 0 = 0;
      if (reg === 'T') {
        let hc = -Infinity;
        let lc = Infinity;
        for (let k = i - p.brk; k < i; k++) {
          hc = Math.max(hc, bars[k].c);
          lc = Math.min(lc, bars[k].c);
        }
        d = b.c > hc ? 1 : b.c < lc ? -1 : 0;
        c.push(ck(2, d ? true : undefined, d ? `Close beyond the ${p.brk}-bar channel (${f(d === 1 ? hc : lc)})` : `Waiting for a close beyond ${f(lc)} / ${f(hc)}`));
        c.push(ck(3, d ? true : undefined, d ? 'Breakout close confirmed' : 'Breakout close'));
        if (d && allow(p.dirs, d))
          signal = {
            dir: d,
            stop: b.c - d * p.stopAtr * atr[i],
            maxHold: 2000,
            trail: { mult: p.trailAtr, atr },
            tag: 'Hurst trend',
          };
      } else {
        const z = (b.c - mean[i]) / sd[i];
        const zPrev = (bars[i - 1].c - mean[i - 1]) / sd[i - 1];
        const ext = Math.abs(zPrev) >= p.zIn;
        d = ext ? (zPrev > 0 ? -1 : 1) : 0;
        c.push(ck(2, ext ? true : undefined, `Z-score ${x2(zPrev)} on the last candle (need ±${p.zIn})`));
        const turn = ext && (d === 1 ? b.c > b.o && z > zPrev : b.c < b.o && z < zPrev);
        c.push(ck(3, !ext ? undefined : turn, turn ? 'Turned back toward the mean' : 'No turn yet'));
        if (turn && d && allow(p.dirs, d) && (mean[i] - b.c) * d > 0)
          signal = {
            dir: d,
            stop: b.c - d * p.stopAtr * atr[i],
            target: mean[i],
            maxHold: p.zLen * 2,
            tag: 'Hurst reversion',
          };
      }
      c.push(
        ck(
          4,
          signal ? true : undefined,
          signal
            ? `${signal.dir === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)}${signal.target !== undefined ? ` · target the mean ${f(signal.target)}` : ` · trail ${p.trailAtr} ATR`}`
            : 'Entry at the close',
        ),
      );
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return {
      evalBar,
      plots: [{ name: `Mean ${p.zLen}`, values: mean, color: '#ffb74d' }],
    };
  },
};

// ═════════════════ SCALPING — Entropy Order Break ═════════════════
export interface EobP {
  n: number;
  peMax: number;
  volFast: number;
  volSlow: number;
  squeeze: number;
  rr: number;
  stopAtr: number;
  maxHold: number;
  dirs: Dirs;
}
/** Normalised permutation entropy (order 3) of the closes over the last n bars: 0 = perfectly ordered, 1 = random. */
export function permEntropy(close: readonly number[], n: number): number[] {
  const out: number[] = new Array(close.length).fill(NaN);
  const pat = (a: number, b: number, c: number) => (a < b ? (b < c ? 0 : a < c ? 1 : 2) : a < c ? 3 : b < c ? 4 : 5);
  for (let i = n + 2; i < close.length; i++) {
    const cnt = [0, 0, 0, 0, 0, 0];
    for (let k = i - n + 1; k <= i; k++) cnt[pat(close[k - 2], close[k - 1], close[k])]++;
    let h = 0;
    for (const x of cnt) if (x) h -= (x / n) * Math.log(x / n);
    out[i] = h / Math.log(6);
  }
  return out;
}
export const EOB: TmStrategy<EobP> = {
  id: 'tm-eob',
  name: 'Entropy Order Break',
  style: 'Scalping',
  idea: 'Information theory applied to the tape: permutation entropy measures how predictable the order of recent closes is. Random tape scores near 1; when it drops, someone is moving price methodically. Combined with a volatility squeeze (the move is quiet, not yet noticed), a break of the recent range in the direction of the drift tends to run.',
  rules: [
    'Orderly: permutation entropy ≤ the maximum',
    'Squeeze: short ATR / long ATR ≤ the limit',
    'Break: a close beyond the N-bar range',
    'Drift agrees: the N-bar net move points the same way',
    'Enter at the close · stop in ATR · target in R',
  ],
  defaultTf: 5 * M,
  tfs: [M, 5 * M, 15 * M, H, 4 * H],
  defaults: {
    n: 40,
    peMax: 0.88,
    volFast: 10,
    volSlow: 100,
    squeeze: 0.7,
    rr: 3,
    stopAtr: 2,
    maxHold: 24,
    dirs: 'both',
  },
  fields: [
    {
      k: 'n',
      label: '1 · Entropy / range window (bars)',
      type: 'num',
      min: 10,
      max: 200,
      step: 1,
    },
    {
      k: 'peMax',
      label: '1 · Entropy at most (0–1)',
      type: 'num',
      min: 0.5,
      max: 1,
      step: 0.01,
    },
    {
      k: 'volFast',
      label: '2 · Short ATR',
      type: 'num',
      min: 3,
      max: 50,
      step: 1,
    },
    {
      k: 'volSlow',
      label: '2 · Long ATR',
      type: 'num',
      min: 20,
      max: 500,
      step: 1,
    },
    {
      k: 'squeeze',
      label: '2 · Squeeze: short / long ATR at most',
      type: 'num',
      min: 0.3,
      max: 1.5,
      step: 0.05,
    },
    {
      k: 'stopAtr',
      label: '5 · Stop (× long ATR)',
      type: 'num',
      min: 0.25,
      max: 5,
      step: 0.25,
    },
    {
      k: 'rr',
      label: '5 · Target (R)',
      type: 'num',
      min: 0.5,
      max: 10,
      step: 0.25,
    },
    {
      k: 'maxHold',
      label: 'Close after (bars)',
      type: 'num',
      min: 1,
      max: 1000,
      step: 1,
    },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.n + 3, p.volSlow) + 1,
  prepare: (bars, p) => {
    const pe = permEntropy(
      bars.map((b) => b.c),
      p.n,
    );
    const vf = atrOf(bars, p.volFast);
    const vs = atrOf(bars, p.volSlow);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const ord = pe[i - 1] <= p.peMax;
      const c: TmCheck[] = [ck(1, ord ? true : undefined, `Permutation entropy ${x2(pe[i - 1])} (≤ ${p.peMax}${ord ? ': orderly' : ': random tape'})`)];
      const sq = vf[i - 1] / vs[i - 1] <= p.squeeze;
      c.push(ck(2, !ord ? undefined : sq ? true : undefined, `Volatility ${x2(vf[i - 1] / vs[i - 1])}× normal (≤ ${p.squeeze})`));
      const hi = priorHigh(bars, i, p.n);
      const lo = priorLow(bars, i, p.n);
      const d: 1 | -1 | 0 = b.c > hi ? 1 : b.c < lo ? -1 : 0;
      c.push(ck(3, !(ord && sq) ? undefined : d ? true : undefined, d ? `Broke ${d === 1 ? 'above' : 'below'} the ${p.n}-bar range` : `Waiting for a close beyond ${f(lo)}–${f(hi)}`));
      const drift = d !== 0 && (b.c - bars[i - p.n].c) * d > 0;
      c.push(ck(4, !(ord && sq && d) ? undefined : drift, drift ? 'The drift agrees' : 'Drift points the other way'));
      let signal: TmSignal | undefined;
      if (ord && sq && d && drift && allow(p.dirs, d)) {
        const stop = b.c - d * p.stopAtr * vs[i];
        signal = {
          dir: d,
          stop,
          target: b.c + d * p.rr * Math.abs(b.c - stop),
          maxHold: p.maxHold,
          tag: 'Entropy break',
        };
      }
      c.push(ck(5, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · target ${f(signal.target!)}` : `Entry at the close · ${p.rr}R`));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return { evalBar };
  },
};

// ═════════════════ RANGE — Volatility-Normalised Z Reversion ═════════════════
export interface VzrP {
  k: number;
  volLen: number;
  zIn: number;
  erLen: number;
  erMax: number;
  atrLen: number;
  stopAtr: number;
  tgt: number;
  dirs: Dirs;
}
export const VZR: TmStrategy<VzrP> = {
  id: 'tm-vzr',
  name: 'Volatility-Normalised Z Reversion',
  style: 'Range trading',
  idea: 'How far a market moved only means something relative to how much it normally moves. The k-candle return is divided by its expected size from realised volatility (σ·√k) — a z-score. Outside clean trends, moves beyond 2.5σ are statistically stretched; once the next candle turns, fade a part of the move back.',
  rules: [
    'Not trending: efficiency ratio ≤ the maximum',
    'Stretched: the k-candle move ≥ z σ',
    'Turn: the candle closes against the move',
    'Enter at the close · stop beyond the extreme · target a part of the move back',
  ],
  defaultTf: 15 * M,
  tfs: [5 * M, 15 * M, H, 4 * H],
  defaults: {
    k: 24,
    volLen: 100,
    zIn: 2,
    erLen: 50,
    erMax: 0.2,
    atrLen: 20,
    stopAtr: 1,
    tgt: 0.62,
    dirs: 'both',
  },
  fields: [
    {
      k: 'k',
      label: '2 · Move length k (bars)',
      type: 'num',
      min: 2,
      max: 100,
      step: 1,
    },
    {
      k: 'volLen',
      label: '2 · Volatility window (bars)',
      type: 'num',
      min: 20,
      max: 1000,
      step: 10,
    },
    {
      k: 'zIn',
      label: '2 · Stretched at z ≥',
      type: 'num',
      min: 1,
      max: 6,
      step: 0.1,
    },
    {
      k: 'erLen',
      label: '1 · Efficiency length',
      type: 'num',
      min: 5,
      max: 300,
      step: 1,
    },
    {
      k: 'erMax',
      label: '1 · Efficiency at most',
      type: 'num',
      min: 0.05,
      max: 1,
      step: 0.05,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'stopAtr',
      label: '4 · Stop beyond the extreme (× ATR)',
      type: 'num',
      min: 0,
      max: 5,
      step: 0.05,
    },
    {
      k: 'tgt',
      label: '4 · Target: fraction of the move back',
      type: 'num',
      min: 0.1,
      max: 1,
      step: 0.05,
    },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.volLen, p.erLen) + p.k + 3,
  prepare: (bars, p) => {
    const r = logRet(bars);
    const sd = stdevOf(r, p.volLen);
    const er = erOf(
      bars.map((b) => b.c),
      p.erLen,
    );
    const atr = atrOf(bars, p.atrLen);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const calm = er[i - 1] <= p.erMax;
      const c: TmCheck[] = [ck(1, calm ? true : undefined, `Efficiency ${x2(er[i - 1])} (≤ ${p.erMax}${calm ? '' : ': trending, no fades'})`)];
      const j = i - 1;
      const z = Math.log(bars[j].c / bars[j - p.k].c) / (sd[j - 1] * Math.sqrt(p.k));
      const st = Math.abs(z) >= p.zIn;
      const d: 1 | -1 | 0 = st ? (z > 0 ? -1 : 1) : 0;
      c.push(ck(2, !calm ? undefined : st ? true : undefined, `${p.k}-candle move ${z >= 0 ? '+' : ''}${x2(z)}σ (need ±${p.zIn})`));
      const turn = d !== 0 && (b.c - b.o) * d > 0;
      c.push(ck(3, !(calm && st) ? undefined : turn, turn ? 'Turned against the move' : 'Not turned yet'));
      let signal: TmSignal | undefined;
      if (calm && st && turn && d && allow(p.dirs, d)) {
        let ext = d === 1 ? Infinity : -Infinity;
        for (let q = j - p.k; q <= i; q++) ext = d === 1 ? Math.min(ext, bars[q].l) : Math.max(ext, bars[q].h);
        const target = b.c + (bars[j - p.k].c - b.c) * p.tgt;
        if ((target - b.c) * d > 0)
          signal = {
            dir: d,
            stop: ext - d * p.stopAtr * atr[i],
            target,
            maxHold: p.k * 3,
            tag: `${Math.abs(z).toFixed(1)}σ fade`,
          };
      }
      c.push(
        ck(
          4,
          signal ? true : undefined,
          signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · target ${f(signal.target!)}` : `Entry at the close · target ${Math.round(p.tgt * 100)} % of the move back`,
        ),
      );
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return { evalBar };
  },
};

// ═════════════════ SWING — Spectral Cycle Turn ═════════════════
export interface SctP {
  pMin: number;
  pMax: number;
  detrend: number;
  snrMin: number;
  atrLen: number;
  stopAtr: number;
  dirs: Dirs;
}
/** Dominant cycle at bar i: least-squares sine fit of the detrended closes over 2P bars for each period P. */
export function dominantCycle(x: readonly number[], i: number, pMin: number, pMax: number) {
  let best = { P: 0, amp: 0, y0: 0, y1: 0, y2: 0, resid: Infinity };
  for (let P = pMin; P <= pMax; P += 2) {
    const n = 2 * P;
    if (i - n + 1 < 0) break;
    const w = (2 * Math.PI) / P;
    let A = 0;
    let B = 0;
    for (let j = i - n + 1; j <= i; j++) {
      A += x[j] * Math.sin(w * j);
      B += x[j] * Math.cos(w * j);
    }
    A = (2 * A) / n;
    B = (2 * B) / n;
    const amp = Math.hypot(A, B);
    if (amp > best.amp) {
      let res = 0;
      for (let j = i - n + 1; j <= i; j++) res += (x[j] - A * Math.sin(w * j) - B * Math.cos(w * j)) ** 2;
      const y = (j: number) => A * Math.sin(w * j) + B * Math.cos(w * j);
      best = {
        P,
        amp,
        y0: y(i),
        y1: y(i - 1),
        y2: y(i - 2),
        resid: Math.sqrt(res / n),
      };
    }
  }
  return best;
}
export const SCT: TmStrategy<SctP> = {
  id: 'tm-sct',
  name: 'Spectral Cycle Turn',
  style: 'Swing trading',
  idea: 'Markets carry rhythms — hedging, settlement and positioning flows repeat. Spectral analysis finds them: after removing the trend, a sine wave is fitted for every period from 10 to 40 candles and the strongest is the dominant cycle. When that cycle is strong against the noise (signal-to-noise) and the fitted wave turns up from its trough (down from its crest), trade the next half-cycle.',
  rules: [
    'Dominant cycle found (period and amplitude)',
    'Strong: cycle amplitude ÷ noise ≥ the minimum',
    'Turn: the fitted wave turns from a trough (crest) on the right side of the mean',
    'Enter at the close · stop in ATR · exit after half a cycle or at the crest (trough)',
  ],
  defaultTf: H,
  tfs: [15 * M, H, 4 * H, D],
  defaults: {
    pMin: 12,
    pMax: 30,
    detrend: 80,
    snrMin: 1.5,
    atrLen: 20,
    stopAtr: 2,
    dirs: 'both',
  },
  fields: [
    {
      k: 'pMin',
      label: '1 · Shortest period (bars)',
      type: 'num',
      min: 6,
      max: 100,
      step: 2,
    },
    {
      k: 'pMax',
      label: '1 · Longest period (bars)',
      type: 'num',
      min: 10,
      max: 200,
      step: 2,
    },
    {
      k: 'detrend',
      label: '1 · Detrend average (bars)',
      type: 'num',
      min: 10,
      max: 400,
      step: 1,
    },
    {
      k: 'snrMin',
      label: '2 · Signal-to-noise at least',
      type: 'num',
      min: 0.1,
      max: 5,
      step: 0.05,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'stopAtr',
      label: '4 · Stop (× ATR)',
      type: 'num',
      min: 0.25,
      max: 10,
      step: 0.25,
    },
    DIRS_FIELD,
  ],
  warm: (p) => p.detrend + 2 * p.pMax + 3,
  prepare: (bars, p) => {
    const c0 = bars.map((b) => b.c);
    const tr = smaOf(c0, p.detrend);
    const x = c0.map((c, i) => (Number.isFinite(tr[i]) ? c - tr[i] : 0));
    const atr = atrOf(bars, p.atrLen);
    const memo = new Map<number, ReturnType<typeof dominantCycle>>();
    const cyc = (i: number) => {
      let v = memo.get(i);
      if (!v) memo.set(i, (v = dominantCycle(x, i, p.pMin, p.pMax)));
      return v;
    };
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const cy = cyc(i);
      const c: TmCheck[] = [ck(1, cy.P ? true : undefined, cy.P ? `Dominant cycle ${cy.P} candles, amplitude ${f(cy.amp)}` : 'No cycle')];
      const snr = cy.amp / Math.max(cy.resid, 1e-12);
      const strong = cy.P > 0 && snr >= p.snrMin;
      c.push(ck(2, strong ? true : undefined, `Signal ÷ noise ${x2(snr)} (need ${p.snrMin})`));
      const up = cy.y1 < cy.y2 && cy.y0 > cy.y1 && cy.y1 < 0;
      const dn = cy.y1 > cy.y2 && cy.y0 < cy.y1 && cy.y1 > 0;
      const d: 1 | -1 | 0 = up ? 1 : dn ? -1 : 0;
      c.push(ck(3, !strong ? undefined : d ? true : undefined, d ? `Wave turned ${d === 1 ? 'UP from a trough' : 'DOWN from a crest'}` : 'Waiting for the wave to turn'));
      let signal: TmSignal | undefined;
      if (strong && d && allow(p.dirs, d))
        signal = {
          dir: d,
          stop: b.c - d * p.stopAtr * atr[i],
          target: b.c + d * 2 * cy.amp,
          maxHold: Math.max(2, Math.round(cy.P / 2)),
          tag: `Cycle ${cy.P}`,
        };
      c.push(
        ck(
          4,
          signal ? true : undefined,
          signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · target ${f(signal.target!)} · out after ${signal.maxHold} candles` : 'Entry at the close · half a cycle',
        ),
      );
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return {
      evalBar,
      plots: [
        {
          name: `Trend ${p.detrend}`,
          values: tr,
          color: '#90a4ae',
          dash: true,
        },
      ],
    };
  },
};

// ═════════════════ DAY — Bayesian Breakout Learner ═════════════════
export interface BblP {
  n: number;
  atrLen: number;
  horizon: number;
  memory: number;
  prior: number;
  conf: number;
  edge: number;
  dirs: Dirs;
}
interface BEvent {
  i: number;
  doneI: number;
  win: boolean;
}
export const BBL: TmStrategy<BblP> = {
  id: 'tm-bbl',
  name: 'Bayesian Breakout Learner',
  style: 'Day trading',
  idea: 'Some markets follow their breakouts, others fade them, and it changes over time. This engine learns which, per market: every past range breakout is scored when it resolves (did +1 ATR come before −1 ATR?), and a Beta-Bernoulli posterior of the follow-through probability is updated from the most recent resolved breakouts only. It follows a breakout when the posterior is confidently above 50 %, fades it when confidently below, and stays out when the evidence is unclear.',
  rules: [
    'Breakout: a close beyond the N-bar range',
    'Evidence: the posterior from this market’s recent resolved breakouts',
    'Confident: the credible bound clears 50 % by the margin (follow or fade)',
    'Enter at the close · ±1 ATR target and stop (the outcome that was learned)',
  ],
  defaultTf: 15 * M,
  tfs: [5 * M, 15 * M, H, 4 * H],
  defaults: {
    n: 40,
    atrLen: 20,
    horizon: 15,
    memory: 30,
    prior: 2,
    conf: 1.5,
    edge: 0,
    dirs: 'both',
  },
  fields: [
    {
      k: 'n',
      label: '1 · Range (bars)',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'horizon',
      label: '2 · Outcome horizon (bars)',
      type: 'num',
      min: 5,
      max: 500,
      step: 1,
    },
    {
      k: 'memory',
      label: '2 · Learn from the last (breakouts)',
      type: 'num',
      min: 10,
      max: 1000,
      step: 5,
    },
    {
      k: 'prior',
      label: '2 · Prior strength (pseudo-breakouts each side)',
      type: 'num',
      min: 0.5,
      max: 50,
      step: 0.5,
    },
    {
      k: 'conf',
      label: '3 · Confidence (standard deviations)',
      type: 'num',
      min: 0,
      max: 3,
      step: 0.1,
    },
    {
      k: 'edge',
      label: '3 · Margin above 50 %',
      type: 'num',
      min: 0,
      max: 0.3,
      step: 0.01,
    },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.n, p.atrLen) + 2,
  prepare: (bars, p) => {
    const atr = atrOf(bars, p.atrLen);
    const brk: Array<1 | -1 | 0> = bars.map((b, i) => (i <= p.n ? 0 : b.c > priorHigh(bars, i, p.n) ? 1 : b.c < priorLow(bars, i, p.n) ? -1 : 0));
    // Every breakout's outcome and the bar at which it became known (later bars are only read for past breakouts).
    const events: BEvent[] = [];
    for (let i = p.n + 1; i < bars.length; i++) {
      const d = brk[i];
      if (!d || brk[i - 1] === d) continue;
      const e = bars[i].c;
      const a = atr[i];
      for (let k = i + 1; k < bars.length && k - i <= p.horizon; k++) {
        const against = d === 1 ? bars[k].l <= e - a : bars[k].h >= e + a;
        const favour = d === 1 ? bars[k].h >= e + a : bars[k].l <= e - a;
        if (against) {
          events.push({ i, doneI: k, win: false });
          break;
        }
        if (favour) {
          events.push({ i, doneI: k, win: true });
          break;
        }
        if (k - i === p.horizon) events.push({ i, doneI: k, win: (bars[k].c - e) * d > 0 });
      }
    }
    events.sort((a, b) => a.doneI - b.doneI);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const d = brk[i];
      const fresh = d !== 0 && brk[i - 1] !== d;
      const c: TmCheck[] = [ck(1, fresh ? true : undefined, fresh ? `Breakout ${d === 1 ? 'UP' : 'DOWN'} beyond the ${p.n}-bar range` : `Waiting for a close beyond the ${p.n}-bar range`)];
      let hiIdx = 0;
      while (hiIdx < events.length && events[hiIdx].doneI < i) hiIdx++;
      const known = events.slice(Math.max(0, hiIdx - p.memory), hiIdx);
      const w = known.filter((e) => e.win).length;
      const al = p.prior + w;
      const be = p.prior + known.length - w;
      const m = al / (al + be);
      const s = Math.sqrt((al * be) / ((al + be) ** 2 * (al + be + 1)));
      c.push(ck(2, known.length >= 10 ? true : undefined, `Posterior follow-through ${Math.round(m * 100)} % ± ${Math.round(s * 100)} % from ${known.length} resolved breakouts`));
      const follow = m - p.conf * s > 0.5 + p.edge;
      const fade = m + p.conf * s < 0.5 - p.edge;
      c.push(
        ck(
          3,
          known.length < 10 ? undefined : follow || fade ? true : undefined,
          follow ? 'Confident: this market FOLLOWS its breakouts' : fade ? 'Confident: this market FADES its breakouts' : 'Evidence unclear → stand aside',
        ),
      );
      let signal: TmSignal | undefined;
      if (fresh && d && known.length >= 10 && (follow || fade)) {
        const dir = (follow ? d : -d) as 1 | -1;
        if (allow(p.dirs, dir))
          signal = {
            dir,
            stop: b.c - dir * atr[i],
            target: b.c + dir * atr[i],
            maxHold: p.horizon,
            tag: follow ? 'Learned follow' : 'Learned fade',
          };
      }
      c.push(
        ck(4, signal ? true : undefined, signal ? `${signal.dir === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · target ${f(signal.target!)}` : 'Entry at the breakout close · ±1 ATR'),
      );
      return {
        dir: fresh && d ? ((fade ? -d : d) as 1 | -1) : 0,
        stage: stageOf(c),
        checks: c,
        signal,
      };
    };
    const draw = (t: TmTrade): TmDraw[] => [
      {
        k: 'line',
        i0: Math.max(0, t.i - p.n),
        i1: t.i,
        p: bars[t.i].c > bars[t.i - 1].c ? priorHigh(bars, t.i, p.n) : priorLow(bars, t.i, p.n),
        tone: 'key',
        label: `${p.n}-bar range`,
      },
    ];
    return { evalBar, draw };
  },
};

export const TM_STRATEGIES_3 = [KTF, HRE, EOB, VZR, SCT, BBL];
void D;
