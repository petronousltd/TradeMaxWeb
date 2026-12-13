/**
 * "Pro platforms" pack: the formula indicators from the ATAS, Sierra Chart and Quantower catalogues that TradeMax's
 * library did not have yet. Formulas follow each platform's documented definition (the catalogue's logic.json).
 * Same conventions as library.ts: plain number[] per series, NaN = na, value at i uses bars 0..i only; markers that
 * need later bars to confirm (fractals, swings) are computed when confirmed and drawn back with a negative offset.
 *
 * Loaded for its side effect from main.ts: import './indicators/platformPack';
 */
import { atr, change, ema, highest, IndicatorDef, InputDef, Inputs, linreg, lowest, meanDev, Ohlcv, OutputDef, registerIndicators, rma, rsi, sma, sourceOf, stdev, stoch, sum, trueRange, wma } from './library';

const NaNs = (n: number): number[] => new Array<number>(n).fill(NaN);
const ok = (x: number) => Number.isFinite(x);
const N = (p: Inputs, k: string) => Number(p[k]);
const int = (id: string, label: string, def: number, min = 1, max = 500): InputDef => ({ id, label, type: 'int', default: def, min, max, step: 1 });
const flt = (id: string, label: string, def: number, min = 0, max = 100, step = 0.1): InputDef => ({ id, label, type: 'float', default: def, min, max, step });
const srcIn = (def = 'close'): InputDef => ({ id: 'source', label: 'Source', type: 'source', default: def, options: ['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4', 'hlcc4'] });
const line = (id: string, title: string, color: string, width = 1, extra: Partial<OutputDef> = {}): OutputDef => ({ id, title, kind: 'line', color, width, ...extra });
const hist = (id: string, title: string, color: string, color2: string, colorMode: OutputDef['colorMode'] = 'sign'): OutputDef => ({ id, title, kind: 'histogram', color, color2, colorMode });
const BLUE = '#2962FF';
const ORANGE = '#FF9800';
const GREEN = '#26A69A';
const RED = '#EF5350';
const GREY = '#787B86';
const PURPLE = '#AB47BC';
const CAT = 'Pro platforms' as const;

const map2 = (a: number[], b: number[], f: (x: number, y: number) => number) => a.map((x, i) => (ok(x) && ok(b[i]) ? f(x, b[i]) : NaN));
/** Recursive filter that starts at the first finite input. */
function recur(src: number[], f: (x: number, prev: number, i: number) => number): number[] {
  const out = NaNs(src.length);
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    if (!ok(src[i])) continue;
    prev = ok(prev) ? f(src[i], prev, i) : src[i];
    out[i] = prev;
  }
  return out;
}
const overlay = (id: string, name: string, short: string, doc: string, inputs: InputDef[], outputs: OutputDef[], compute: IndicatorDef['compute'], cat: IndicatorDef['category'] = CAT): IndicatorDef => ({ id, name, short, category: cat, placement: 'overlay', doc, inputs, outputs, compute });
const pane = (id: string, name: string, short: string, doc: string, inputs: InputDef[], outputs: OutputDef[], compute: IndicatorDef['compute'], extra: Partial<IndicatorDef> = {}): IndicatorDef => ({ id, name, short, category: CAT, placement: 'pane', doc, inputs, outputs, compute, ...extra });

// ── Moving averages ──
export function t3(src: number[], len: number, v: number): number[] {
  const e1 = ema(src, len);
  const e2 = ema(e1, len);
  const e3 = ema(e2, len);
  const e4 = ema(e3, len);
  const e5 = ema(e4, len);
  const e6 = ema(e5, len);
  const c1 = -(v ** 3);
  const c2 = 3 * v * v + 3 * v ** 3;
  const c3 = -6 * v * v - 3 * v - 3 * v ** 3;
  const c4 = 1 + 3 * v + v ** 3 + 3 * v * v;
  return e6.map((x, i) => c1 * x + c2 * e5[i] + c3 * e4[i] + c4 * e3[i]);
}
export function mcginley(src: number[], len: number): number[] {
  return recur(src, (x, md) => md + (x - md) / (len * (x / md) ** 4));
}
export function vidya(src: number[], len: number): number[] {
  // Chande VIDYA: α = 2/(len+1) scaled by |CMO(9)|.
  const ch = change(src);
  const up = sum(ch.map((x) => (ok(x) ? Math.max(x, 0) : NaN)), 9);
  const dn = sum(ch.map((x) => (ok(x) ? Math.max(-x, 0) : NaN)), 9);
  const a = 2 / (len + 1);
  const out = NaNs(src.length);
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    const k = up[i] + dn[i] === 0 ? 0 : Math.abs((up[i] - dn[i]) / (up[i] + dn[i]));
    if (!ok(k)) continue;
    prev = ok(prev) ? a * k * src[i] + (1 - a * k) * prev : src[i];
    out[i] = prev;
  }
  return out;
}
export function movingMedian(src: number[], len: number): number[] {
  return src.map((_, i) => {
    if (i < len - 1) return NaN;
    const w = src.slice(i - len + 1, i + 1);
    if (w.some((x) => !ok(x))) return NaN;
    w.sort((a, b) => a - b);
    return len % 2 ? w[(len - 1) / 2] : (w[len / 2 - 1] + w[len / 2]) / 2;
  });
}
export function sineWma(src: number[], len: number): number[] {
  const w = Array.from({ length: len }, (_, k) => Math.sin(((k + 1) * Math.PI) / (len + 1)));
  const ws = w.reduce((a, b) => a + b, 0);
  return src.map((_, i) => {
    if (i < len - 1) return NaN;
    let s = 0;
    for (let k = 0; k < len; k++) s += w[k] * src[i - len + 1 + k];
    return s / ws;
  });
}
export function evwma(src: number[], vol: number[], len: number): number[] {
  const vs = sum(vol, len);
  const out = NaNs(src.length);
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    if (!ok(vs[i]) || vs[i] <= 0) {
      if (ok(prev)) out[i] = prev;
      continue;
    }
    prev = ok(prev) ? ((vs[i] - vol[i]) * prev + vol[i] * src[i]) / vs[i] : src[i];
    out[i] = prev;
  }
  return out;
}
export function zlema(src: number[], len: number): number[] {
  const lag = Math.floor((len - 1) / 2);
  return ema(src.map((x, i) => (i >= lag ? 2 * x - src[i - lag] : NaN)), len);
}
export function superSmoother(src: number[], len: number): number[] {
  const a = Math.exp((-Math.SQRT2 * Math.PI) / len);
  const c2 = 2 * a * Math.cos((Math.SQRT2 * Math.PI) / len);
  const c3 = -a * a;
  const c1 = 1 - c2 - c3;
  const out = NaNs(src.length);
  for (let i = 0; i < src.length; i++) {
    if (!ok(src[i])) continue;
    const p1 = ok(out[i - 1]) ? out[i - 1] : src[i];
    const p2 = ok(out[i - 2]) ? out[i - 2] : p1;
    const x1 = ok(src[i - 1]) ? src[i - 1] : src[i];
    out[i] = (c1 * (src[i] + x1)) / 2 + c2 * p1 + c3 * p2;
  }
  return out;
}

// ── Oscillator helpers ──
const ao = (d: Ohlcv) => {
  const m = sourceOf(d, 'hl2');
  return map2(sma(m, 5), sma(m, 34), (a, b) => a - b);
};
export function cmo(src: number[], len: number): number[] {
  const ch = change(src);
  const up = sum(ch.map((x) => (ok(x) ? Math.max(x, 0) : NaN)), len);
  const dn = sum(ch.map((x) => (ok(x) ? Math.max(-x, 0) : NaN)), len);
  return map2(up, dn, (u, v) => (u + v === 0 ? 0 : (100 * (u - v)) / (u + v)));
}
/** Dorsey Relative Volatility Index: RSI-style on the 10-bar stdev, split by close direction, Wilder-smoothed. */
export function dorseyRvi(src: number[], sdLen: number, len: number): number[] {
  const sd = stdev(src, sdLen);
  const ch = change(src);
  const u = rma(sd.map((s, i) => (ok(s) && ok(ch[i]) ? (ch[i] > 0 ? s : 0) : NaN)), len);
  const v = rma(sd.map((s, i) => (ok(s) && ok(ch[i]) ? (ch[i] < 0 ? s : 0) : NaN)), len);
  return map2(u, v, (a, b) => (a + b === 0 ? 50 : (100 * a) / (a + b)));
}
/** Stochastic of a series against its own range. */
const selfStoch = (s: number[], len: number) => stoch(s, s, s, len);
export function hurst(src: number[], len: number): number[] {
  // Rescaled range over sub-window sizes len, len/2, len/4, len/8 of log returns; H = slope of log(R/S) vs log(n).
  const r = src.map((x, i) => (i && x > 0 && src[i - 1] > 0 ? Math.log(x / src[i - 1]) : NaN));
  const rs = (a: number, n: number) => {
    let m = 0;
    for (let k = 0; k < n; k++) m += r[a + k];
    m /= n;
    let c = 0;
    let hi = -Infinity;
    let lo = Infinity;
    let v = 0;
    for (let k = 0; k < n; k++) {
      c += r[a + k] - m;
      hi = Math.max(hi, c);
      lo = Math.min(lo, c);
      v += (r[a + k] - m) ** 2;
    }
    const s = Math.sqrt(v / n);
    return s > 0 ? (hi - lo) / s : NaN;
  };
  const sizes = [len, len / 2, len / 4, len / 8].map(Math.floor).filter((n) => n >= 8);
  return src.map((_, i) => {
    if (i < len || sizes.length < 2) return NaN;
    const xs: number[] = [];
    const ys: number[] = [];
    for (const n of sizes) {
      let acc = 0;
      let cnt = 0;
      for (let a = i - len + 1; a + n <= i + 1; a += n) {
        const v = rs(a, n);
        if (ok(v)) {
          acc += v;
          cnt++;
        }
      }
      if (cnt) {
        xs.push(Math.log(n));
        ys.push(Math.log(acc / cnt));
      }
    }
    if (xs.length < 2) return NaN;
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0;
    let den = 0;
    xs.forEach((x, k) => {
      num += (x - mx) * (ys[k] - my);
      den += (x - mx) ** 2;
    });
    return den ? num / den : NaN;
  });
}

const PACK: IndicatorDef[] = [
  // ─── Moving averages & overlays ───
  overlay('pp_smma', 'Smoothed / Wilder Moving Average', 'SMMA', 'SMMA = (SMMA[1]·(len−1) + src)/len, seeded with SMA(len) (ATAS / Sierra "Smoothed MA").', [int('length', 'Length', 14), srcIn()], [line('ma', 'SMMA', BLUE)], (d, p) => ({ ma: rma(sourceOf(d, p.source), N(p, 'length')) })),
  overlay('pp_tma', 'Triangular Moving Average', 'TMA', 'TMA = SMA(SMA(src, ⌈(len+1)/2⌉), ⌊(len+1)/2⌋).', [int('length', 'Length', 20), srcIn()], [line('ma', 'TMA', ORANGE)], (d, p) => {
    const n = N(p, 'length');
    return { ma: sma(sma(sourceOf(d, p.source), Math.ceil((n + 1) / 2)), Math.floor((n + 1) / 2)) };
  }),
  overlay('pp_t3', 'T3 Moving Average (Tillson)', 'T3', 'Six cascaded EMAs: T3 = c1·e6 + c2·e5 + c3·e4 + c4·e3 with volume factor v (c1 = −v³ …).', [int('length', 'Length', 5), flt('v', 'Volume factor', 0.7, 0, 1, 0.05), srcIn()], [line('ma', 'T3', PURPLE, 2)], (d, p) => ({ ma: t3(sourceOf(d, p.source), N(p, 'length'), N(p, 'v')) })),
  overlay('pp_zlema', 'Zero Lag Exponential Moving Average', 'ZLEMA', 'ZLEMA = EMA(2·src − src[lag], len), lag = ⌊(len−1)/2⌋.', [int('length', 'Length', 20), srcIn()], [line('ma', 'ZLEMA', '#00BCD4')], (d, p) => ({ ma: zlema(sourceOf(d, p.source), N(p, 'length')) })),
  overlay('pp_mcginley', 'McGinley Dynamic', 'MD', 'MD = MD[1] + (src − MD[1]) / (len·(src/MD[1])⁴).', [int('length', 'Length', 14), srcIn()], [line('ma', 'McGinley', '#FFEB3B', 2)], (d, p) => ({ ma: mcginley(sourceOf(d, p.source), N(p, 'length')) })),
  overlay('pp_vidya', 'Variable Index Dynamic Average (VIDYA)', 'VIDYA', 'VIDYA = α·k·src + (1 − α·k)·VIDYA[1], α = 2/(len+1), k = |CMO(9)|/100.', [int('length', 'Length', 14), srcIn()], [line('ma', 'VIDYA', '#FF5722', 2)], (d, p) => ({ ma: vidya(sourceOf(d, p.source), N(p, 'length')) })),
  overlay('pp_lsma', 'Least Squares Moving Average (Linear Regression)', 'LSMA', 'LSMA = end point of the least-squares line fitted to the last len values.', [int('length', 'Length', 25), srcIn()], [line('ma', 'LSMA', '#E91E63')], (d, p) => ({ ma: linreg(sourceOf(d, p.source), N(p, 'length')).mid })),
  overlay('pp_median', 'Moving Median', 'MED', 'Median of the last len values.', [int('length', 'Length', 20), srcIn()], [line('ma', 'Median', '#8BC34A')], (d, p) => ({ ma: movingMedian(sourceOf(d, p.source), N(p, 'length')) })),
  overlay('pp_swma', 'Sine-Wave Weighted Moving Average', 'SWMA', 'Weights w_k = sin((k+1)·π/(len+1)), k = 0…len−1.', [int('length', 'Length', 9), srcIn()], [line('ma', 'Sine WMA', '#00E676')], (d, p) => ({ ma: sineWma(sourceOf(d, p.source), N(p, 'length')) })),
  overlay('pp_gdema', 'Generalized Double EMA', 'GDEMA', 'GD = (1+v)·EMA(src) − v·EMA(EMA(src)); v = 1 gives DEMA.', [int('length', 'Length', 20), flt('v', 'Volume factor', 0.7, 0, 1, 0.05), srcIn()], [line('ma', 'GDEMA', '#03A9F4')], (d, p) => {
    const e1 = ema(sourceOf(d, p.source), N(p, 'length'));
    const e2 = ema(e1, N(p, 'length'));
    const v = N(p, 'v');
    return { ma: map2(e1, e2, (a, b) => (1 + v) * a - v * b) };
  }),
  overlay('pp_evwma', 'Elastic Volume Weighted Moving Average', 'EVWMA', 'Vsum = Σvol(len); EVWMA = ((Vsum − vol)·EVWMA[1] + vol·src)/Vsum.', [int('length', 'Length', 20), srcIn()], [line('ma', 'EVWMA', '#FFC107')], (d, p) => ({ ma: evwma(sourceOf(d, p.source), d.volume, N(p, 'length')) })),
  overlay('pp_ppma', 'Pivot Point Moving Average', 'PPMA', 'PP = (H+L+C)/3 per bar; PPMA = SMA(PP, len).', [int('length', 'Length', 20)], [line('ma', 'PPMA', '#9C27B0')], (d, p) => ({ ma: sma(sourceOf(d, 'hlc3'), N(p, 'length')) })),
  overlay('pp_arsi', 'Adaptive RSI Moving Average', 'ARSI', 'sc = |RSI(len)/100 − 0.5|·2; ARSI = ARSI[1] + sc·(src − ARSI[1]).', [int('length', 'RSI length', 14), srcIn()], [line('ma', 'ARSI', '#FF4081', 2)], (d, p) => {
    const s = sourceOf(d, p.source);
    const r = rsi(s, N(p, 'length'));
    const out = NaNs(s.length);
    let prev = NaN;
    for (let i = 0; i < s.length; i++) {
      if (!ok(r[i])) continue;
      const sc = Math.abs(r[i] / 100 - 0.5) * 2;
      prev = ok(prev) ? prev + sc * (s[i] - prev) : s[i];
      out[i] = prev;
    }
    return { ma: out };
  }),
  overlay('pp_supersmoother', 'Ehlers Super Smoother', 'SSF', 'Ehlers 2-pole Super Smoother low-pass filter (period len).', [int('length', 'Period', 10), srcIn('hl2')], [line('ma', 'Super Smoother', '#00BFA5', 2)], (d, p) => ({ ma: superSmoother(sourceOf(d, p.source), N(p, 'length')) })),
  {
    ...overlay('pp_alligator', 'Bill Williams Alligator', 'Alligator', 'Jaw = SMMA(hl2,13) shifted 8; Teeth = SMMA(hl2,8) shifted 5; Lips = SMMA(hl2,5) shifted 3.', [int('jaw', 'Jaw length', 13), int('teeth', 'Teeth length', 8), int('lips', 'Lips length', 5)], [
      line('jaw', 'Jaw', '#2962FF', 2, { offset: () => 8 }),
      line('teeth', 'Teeth', '#E91E63', 2, { offset: () => 5 }),
      line('lips', 'Lips', '#66BB6A', 2, { offset: () => 3 }),
    ], (d, p) => {
      const m = sourceOf(d, 'hl2');
      return { jaw: rma(m, N(p, 'jaw')), teeth: rma(m, N(p, 'teeth')), lips: rma(m, N(p, 'lips')) };
    }),
  },
  {
    ...overlay('pp_fractals', 'Bill Williams Fractals', 'Fractals', 'Up fractal: a high above the 2 highs on each side; down fractal: a low below the 2 lows on each side. Confirmed 2 bars later and drawn back on the fractal bar.', [], [
      { id: 'up', title: 'Up fractal', kind: 'dots', color: RED, width: 3, offset: () => -2 },
      { id: 'dn', title: 'Down fractal', kind: 'dots', color: GREEN, width: 3, offset: () => -2 },
    ], (d) => {
      const n = d.close.length;
      const up = NaNs(n);
      const dn = NaNs(n);
      for (let i = 4; i < n; i++) {
        const j = i - 2;
        if (d.high[j] > d.high[j - 1] && d.high[j] > d.high[j - 2] && d.high[j] > d.high[j + 1] && d.high[j] > d.high[j + 2]) up[i] = d.high[j];
        if (d.low[j] < d.low[j - 1] && d.low[j] < d.low[j - 2] && d.low[j] < d.low[j + 1] && d.low[j] < d.low[j + 2]) dn[i] = d.low[j];
      }
      return { up, dn };
    }),
  },
  overlay('pp_gmma', 'Guppy Multiple Moving Average', 'GMMA', 'Short group EMA 3, 5, 8, 10, 12, 15; long group EMA 30, 35, 40, 45, 50, 60.', [srcIn()], [
    ...[3, 5, 8, 10, 12, 15].map((n) => line(`s${n}`, `EMA ${n}`, '#29B6F6')),
    ...[30, 35, 40, 45, 50, 60].map((n) => line(`l${n}`, `EMA ${n}`, '#EF5350')),
  ], (d, p) => {
    const s = sourceOf(d, p.source);
    const o: Record<string, number[]> = {};
    for (const n of [3, 5, 8, 10, 12, 15]) o[`s${n}`] = ema(s, n);
    for (const n of [30, 35, 40, 45, 50, 60]) o[`l${n}`] = ema(s, n);
    return o;
  }),
  {
    ...overlay('pp_starc', 'STARC Bands', 'STARC', 'Mid = SMA(close, 6); bands = Mid ± k·ATR(15).', [int('length', 'SMA length', 6), int('atrLen', 'ATR length', 15), flt('k', 'Multiplier', 2, 0.1, 10)], [line('mid', 'Mid', GREY), line('upper', 'Upper', RED), line('lower', 'Lower', GREEN)], (d, p) => {
      const mid = sma(d.close, N(p, 'length'));
      const a = atr(d, N(p, 'atrLen'));
      const k = N(p, 'k');
      return { mid, upper: map2(mid, a, (m, x) => m + k * x), lower: map2(mid, a, (m, x) => m - k * x) };
    }),
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(120,123,134,0.06)' }],
  },
  {
    ...overlay('pp_seb', 'Standard Error Bands', 'SEB', 'Mid = LinReg(close, len); bands = Mid ± k·SE, SE = √(Σresidual²/(len−2)).', [int('length', 'Length', 21), flt('k', 'Multiplier', 2, 0.1, 10), srcIn()], [line('mid', 'LinReg', '#FFB300'), line('upper', 'Upper', '#42A5F5'), line('lower', 'Lower', '#42A5F5')], (d, p) => {
      const n = N(p, 'length');
      const lr = linreg(sourceOf(d, p.source), n);
      const k = N(p, 'k');
      // linreg dev uses divisor n−1; standard error uses n−2.
      const se = lr.dev.map((x) => x * Math.sqrt((n - 1) / Math.max(1, n - 2)));
      return { mid: lr.mid, upper: map2(lr.mid, se, (m, s) => m + k * s), lower: map2(lr.mid, se, (m, s) => m - k * s) };
    }),
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(66,165,245,0.06)' }],
  },

  // ─── Momentum oscillators ───
  pane('pp_ac', 'Bill Williams Accelerator Oscillator', 'AC', 'AO = SMA(hl2,5) − SMA(hl2,34); AC = AO − SMA(AO,5). Green when rising, red when falling.', [], [hist('ac', 'AC', GREEN, RED, 'rising')], (d) => {
    const a = ao(d);
    return { ac: map2(a, sma(a, 5), (x, y) => x - y) };
  }, { levels: [{ value: 0, color: GREY }] }),
  pane('pp_ppo', 'Percentage Price Oscillator', 'PPO', 'PPO = 100·(EMA(fast) − EMA(slow))/EMA(slow); signal = EMA(PPO, signal); hist = PPO − signal.', [int('fast', 'Fast', 12), int('slow', 'Slow', 26), int('signal', 'Signal', 9), srcIn()], [hist('hist', 'Histogram', GREEN, RED, 'macd'), line('ppo', 'PPO', BLUE), line('sig', 'Signal', ORANGE)], (d, p) => {
    const s = sourceOf(d, p.source);
    const f = ema(s, N(p, 'fast'));
    const sl = ema(s, N(p, 'slow'));
    const ppo = map2(f, sl, (a, b) => (100 * (a - b)) / b);
    const sig = ema(ppo, N(p, 'signal'));
    return { ppo, sig, hist: map2(ppo, sig, (a, b) => a - b) };
  }, { levels: [{ value: 0, color: GREY }] }),
  pane('pp_osma', 'Moving Average of Oscillator (OsMA)', 'OsMA', 'OsMA = MACD − Signal = (EMA(12) − EMA(26)) − EMA(MACD, 9).', [int('fast', 'Fast', 12), int('slow', 'Slow', 26), int('signal', 'Signal', 9), srcIn()], [hist('h', 'OsMA', GREEN, RED, 'macd')], (d, p) => {
    const s = sourceOf(d, p.source);
    const m = map2(ema(s, N(p, 'fast')), ema(s, N(p, 'slow')), (a, b) => a - b);
    return { h: map2(m, ema(m, N(p, 'signal')), (a, b) => a - b) };
  }, { levels: [{ value: 0, color: GREY }] }),
  pane('pp_dpo', 'Detrended Price Oscillator', 'DPO', 'DPO = close[len/2 + 1] − SMA(close, len) (centred, no look-ahead).', [int('length', 'Length', 21), srcIn()], [line('dpo', 'DPO', '#26C6DA')], (d, p) => {
    const s = sourceOf(d, p.source);
    const n = N(p, 'length');
    const k = Math.floor(n / 2) + 1;
    const m = sma(s, n);
    return { dpo: s.map((_, i) => (i >= k && ok(m[i]) ? s[i - k] - m[i] : NaN)) };
  }, { levels: [{ value: 0, color: GREY }] }),
  pane('pp_cmo', 'Chande Momentum Oscillator', 'CMO', 'CMO = 100·(ΣUp − ΣDown)/(ΣUp + ΣDown) over len.', [int('length', 'Length', 9), srcIn()], [line('cmo', 'CMO', '#7E57C2')], (d, p) => ({ cmo: cmo(sourceOf(d, p.source), N(p, 'length')) }), { range: [-100, 100], levels: [{ value: 50, color: RED, dash: true }, { value: 0, color: GREY }, { value: -50, color: GREEN, dash: true }] }),
  pane('pp_demarker', 'DeMarker', 'DeM', 'DeMax = max(H − H[1], 0); DeMin = max(L[1] − L, 0); DeM = SMA(DeMax)/(SMA(DeMax) + SMA(DeMin)).', [int('length', 'Length', 14)], [line('dem', 'DeMarker', '#29B6F6')], (d, p) => {
    const n = N(p, 'length');
    const mx = sma(d.high.map((h, i) => (i ? Math.max(h - d.high[i - 1], 0) : NaN)), n);
    const mn = sma(d.low.map((l, i) => (i ? Math.max(d.low[i - 1] - l, 0) : NaN)), n);
    return { dem: map2(mx, mn, (a, b) => (a + b === 0 ? 0.5 : a / (a + b))) };
  }, { range: [0, 1], levels: [{ value: 0.7, color: RED, dash: true }, { value: 0.3, color: GREEN, dash: true }] }),
  pane('pp_qstick', 'Q Stick', 'QStick', 'QStick = SMA(close − open, len).', [int('length', 'Length', 8)], [hist('q', 'QStick', GREEN, RED)], (d, p) => ({ q: sma(map2(d.close, d.open, (c, o) => c - o), N(p, 'length')) }), { levels: [{ value: 0, color: GREY }] }),
  pane('pp_rmi', 'Relative Momentum Index', 'RMI', 'U = max(C − C[m], 0), D = max(C[m] − C, 0); RMI = 100 − 100/(1 + SMMA(U)/SMMA(D)).', [int('length', 'Length', 20), int('mom', 'Momentum', 5), srcIn()], [line('rmi', 'RMI', '#FF7043')], (d, p) => {
    const s = sourceOf(d, p.source);
    const m = N(p, 'mom');
    const ch = s.map((x, i) => (i >= m ? x - s[i - m] : NaN));
    const u = rma(ch.map((x) => (ok(x) ? Math.max(x, 0) : NaN)), N(p, 'length'));
    const v = rma(ch.map((x) => (ok(x) ? Math.max(-x, 0) : NaN)), N(p, 'length'));
    return { rmi: map2(u, v, (a, b) => (b === 0 ? 100 : 100 - 100 / (1 + a / b))) };
  }, { range: [0, 100], levels: [{ value: 70, color: RED, dash: true }, { value: 30, color: GREEN, dash: true }] }),
  pane('pp_rwi', 'Random Walk Index', 'RWI', 'RWI high = max over n ≤ len of (H − L[n])/(ATR(n)·√n); RWI low = max of (H[n] − L)/(ATR(n)·√n).', [int('length', 'Max lookback', 14, 2)], [line('hi', 'RWI High', GREEN), line('lo', 'RWI Low', RED)], (d, p) => {
    const L = N(p, 'length');
    const tr = trueRange(d, true);
    const atrs = Array.from({ length: L + 1 }, (_, n) => (n >= 1 ? sma(tr, n) : []));
    const hi = NaNs(d.close.length);
    const lo = NaNs(d.close.length);
    for (let i = L; i < d.close.length; i++) {
      let a = -Infinity;
      let b = -Infinity;
      for (let n = 2; n <= L; n++) {
        const den = atrs[n][i] * Math.sqrt(n);
        if (!(den > 0)) continue;
        a = Math.max(a, (d.high[i] - d.low[i - n]) / den);
        b = Math.max(b, (d.high[i - n] - d.low[i]) / den);
      }
      if (a > -Infinity) hi[i] = a;
      if (b > -Infinity) lo[i] = b;
    }
    return { hi, lo };
  }, { levels: [{ value: 1, color: GREY, dash: true }] }),
  pane('pp_stc', 'Schaff Trend Cycle', 'STC', 'M = EMA(C,23) − EMA(C,50); F1 = Stoch(M,10) smoothed 0.5; STC = Stoch(F1,10) smoothed 0.5.', [int('fast', 'Fast', 23), int('slow', 'Slow', 50), int('cycle', 'Cycle', 10), flt('factor', 'Smoothing', 0.5, 0.01, 1, 0.05), srcIn()], [line('stc', 'STC', '#FFCA28', 2)], (d, p) => {
    const s = sourceOf(d, p.source);
    const m = map2(ema(s, N(p, 'fast')), ema(s, N(p, 'slow')), (a, b) => a - b);
    const c = N(p, 'cycle');
    const f = N(p, 'factor');
    const smooth = (x: number[]) => recur(x, (v, pr) => pr + f * (v - pr));
    // Schaff: a flat window (zero range) keeps the previous %K (f := f[1]) instead of breaking the line.
    let held = NaN;
    const hold = (x: number[]) => ((held = NaN), x.map((v) => (ok(v) ? (held = v) : held)));
    const f1 = smooth(hold(selfStoch(m, c)));
    return { stc: smooth(hold(selfStoch(f1, c))) };
  }, { range: [0, 100], levels: [{ value: 75, color: RED, dash: true }, { value: 25, color: GREEN, dash: true }] }),
  pane('pp_kdj', 'KDJ', 'KDJ', 'RSV = Stoch(len); K = ⅔K[1] + ⅓RSV; D = ⅔D[1] + ⅓K; J = 3K − 2D.', [int('length', 'Length', 9), int('k', 'K smoothing', 3), int('d', 'D smoothing', 3)], [line('k', 'K', ORANGE), line('d', 'D', BLUE), line('j', 'J', PURPLE)], (d, p) => {
    const rsv = stoch(d.close, d.high, d.low, N(p, 'length'));
    const ka = 1 / N(p, 'k');
    const da = 1 / N(p, 'd');
    const out = { k: NaNs(rsv.length), d: NaNs(rsv.length), j: NaNs(rsv.length) };
    let K = 50;
    let D = 50;
    for (let i = 0; i < rsv.length; i++) {
      if (!ok(rsv[i])) continue;
      K = (1 - ka) * K + ka * rsv[i];
      D = (1 - da) * D + da * K;
      out.k[i] = K;
      out.d[i] = D;
      out.j[i] = 3 * K - 2 * D;
    }
    return out;
  }, { levels: [{ value: 80, color: RED, dash: true }, { value: 20, color: GREEN, dash: true }] }),
  pane('pp_lrsi', 'Laguerre RSI', 'LRSI', 'Ehlers 4-element Laguerre filter (γ); LRSI = CU/(CU+CD) of the element differences.', [flt('gamma', 'Gamma', 0.5, 0.01, 0.99, 0.05), srcIn()], [line('lrsi', 'Laguerre RSI', '#26A69A', 2)], (d, p) => {
    const s = sourceOf(d, p.source);
    const g = N(p, 'gamma');
    const out = NaNs(s.length);
    let l0 = NaN;
    let l1 = 0;
    let l2 = 0;
    let l3 = 0;
    for (let i = 0; i < s.length; i++) {
      if (!ok(s[i])) continue;
      if (!ok(l0)) {
        l0 = l1 = l2 = l3 = s[i];
        continue;
      }
      const p0 = l0;
      const p1 = l1;
      const p2 = l2;
      l0 = (1 - g) * s[i] + g * p0;
      l1 = -g * l0 + p0 + g * p1;
      l2 = -g * l1 + p1 + g * p2;
      l3 = -g * l2 + p2 + g * l3;
      let cu = 0;
      let cd = 0;
      for (const [a, b] of [[l0, l1], [l1, l2], [l2, l3]]) {
        if (a >= b) cu += a - b;
        else cd += b - a;
      }
      out[i] = cu + cd === 0 ? 0.5 : cu / (cu + cd);
    }
    return { lrsi: out };
  }, { range: [0, 1], levels: [{ value: 0.8, color: RED, dash: true }, { value: 0.2, color: GREEN, dash: true }] }),
  pane('pp_qqe', 'QQE (Qualitative Quantitative Estimation)', 'QQE', 'RSIs = EMA(RSI(14), 5); DAR = EMA(EMA(|ΔRSIs|, 27), 27)·4.236; the slow trailing line follows RSIs at ±DAR and flips on crosses.', [int('length', 'RSI length', 14), int('smooth', 'Smoothing', 5), flt('factor', 'Factor', 4.236, 0.5, 10, 0.001), srcIn()], [line('rsi', 'RSI (smoothed)', '#29B6F6', 2), line('trail', 'QQE line', '#FFA726')], (d, p) => {
    const r = ema(rsi(sourceOf(d, p.source), N(p, 'length')), N(p, 'smooth'));
    const wl = 2 * N(p, 'length') - 1;
    const dar = ema(ema(r.map((x, i) => (i && ok(x) && ok(r[i - 1]) ? Math.abs(x - r[i - 1]) : NaN)), wl), wl).map((x) => x * N(p, 'factor'));
    const trail = NaNs(r.length);
    let t = NaN;
    for (let i = 0; i < r.length; i++) {
      if (!ok(r[i]) || !ok(dar[i])) continue;
      if (!ok(t)) t = r[i] - dar[i];
      const prev = r[i - 1];
      const lo = r[i] - dar[i];
      const hi = r[i] + dar[i];
      if (r[i] > t && prev > t) t = Math.max(t, lo);
      else if (r[i] < t && prev < t) t = Math.min(t, hi);
      else t = r[i] > t ? lo : hi;
      trail[i] = t;
    }
    return { rsi: r, trail };
  }, { range: [0, 100], levels: [{ value: 50, color: GREY, dash: true }] }),
  pane('pp_wavetrend', 'WaveTrend Oscillator', 'WT', 'ESA = EMA(hlc3, n1); D = EMA(|hlc3 − ESA|, n1); CI = (hlc3 − ESA)/(0.015·D); WT1 = EMA(CI, n2); WT2 = SMA(WT1, 4).', [int('n1', 'Channel length', 10), int('n2', 'Average length', 21)], [line('wt1', 'WT1', '#26A69A', 2), line('wt2', 'WT2', '#EF5350')], (d, p) => {
    const ap = sourceOf(d, 'hlc3');
    const esa = ema(ap, N(p, 'n1'));
    const dd = ema(map2(ap, esa, (a, b) => Math.abs(a - b)), N(p, 'n1'));
    const ci = ap.map((a, i) => (ok(esa[i]) && ok(dd[i]) && dd[i] !== 0 ? (a - esa[i]) / (0.015 * dd[i]) : NaN));
    const wt1 = ema(ci, N(p, 'n2'));
    return { wt1, wt2: sma(wt1, 4) };
  }, { levels: [{ value: 60, color: RED, dash: true }, { value: 0, color: GREY }, { value: -60, color: GREEN, dash: true }] }),
  pane('pp_zscore', 'Z-Score', 'Z', 'Z = (src − SMA(src, len)) / σ(src, len).', [int('length', 'Length', 20), srcIn()], [line('z', 'Z-Score', '#AB47BC')], (d, p) => {
    const s = sourceOf(d, p.source);
    const m = sma(s, N(p, 'length'));
    const sd = stdev(s, N(p, 'length'));
    // σ below 1e-10 of the level is rounding noise of a flat window (TV's ta.stdev snaps it to 0): z undefined.
    return { z: s.map((x, i) => (sd[i] > 1e-10 * Math.abs(m[i]) ? (x - m[i]) / sd[i] : NaN)) };
  }, { levels: [{ value: 2, color: RED, dash: true }, { value: 0, color: GREY }, { value: -2, color: GREEN, dash: true }] }),
  pane('pp_vhf', 'Vertical Horizontal Filter', 'VHF', 'VHF = (highest close − lowest close)/Σ|ΔC| over len. High = trending, low = ranging.', [int('length', 'Length', 28)], [line('vhf', 'VHF', '#FFB74D')], (d, p) => {
    const n = N(p, 'length');
    const hc = highest(d.close, n);
    const lc = lowest(d.close, n);
    const noise = sum(change(d.close).map((x) => Math.abs(x)), n);
    return { vhf: hc.map((h, i) => (noise[i] > 0 ? (h - lc[i]) / noise[i] : NaN)) };
  }),
  pane('pp_inertia', 'Inertia', 'Inertia', 'Inertia = LinReg(Dorsey RVI(10, len), m) — trend direction and strength (> 50 bullish).', [int('length', 'RVI length', 14), int('reg', 'Regression length', 20)], [line('in', 'Inertia', '#5C6BC0', 2)], (d, p) => ({ in: linreg(dorseyRvi(d.close, 10, N(p, 'length')), N(p, 'reg')).mid }), { levels: [{ value: 50, color: GREY, dash: true }] }),
  pane('pp_rvix', 'Relative Volatility Index (Dorsey)', 'RVIx', 'RSI formula applied to the 10-bar standard deviation, split by close direction (Wilder smoothing).', [int('sd', 'StdDev length', 10), int('length', 'Smoothing', 14), srcIn()], [line('rvi', 'RVI', '#7E57C2')], (d, p) => ({ rvi: dorseyRvi(sourceOf(d, p.source), N(p, 'sd'), N(p, 'length')) }), { range: [0, 100], levels: [{ value: 60, color: RED, dash: true }, { value: 40, color: GREEN, dash: true }] }),
  pane('pp_pfe', 'Polarized Fractal Efficiency', 'PFE', 'PFE = 100·sign(C − C[n])·√((C − C[n])² + n²) / Σ√(ΔC² + 1), EMA-smoothed.', [int('length', 'Length', 10), int('smooth', 'Smoothing', 5)], [line('pfe', 'PFE', '#26C6DA')], (d, p) => {
    const n = N(p, 'length');
    const c = d.close;
    const raw = c.map((x, i) => {
      if (i < n) return NaN;
      let path = 0;
      for (let k = i - n + 1; k <= i; k++) path += Math.sqrt((c[k] - c[k - 1]) ** 2 + 1);
      const dx = x - c[i - n];
      return path ? (100 * Math.sign(dx) * Math.sqrt(dx * dx + n * n)) / path : NaN;
    });
    return { pfe: ema(raw, N(p, 'smooth')) };
  }, { range: [-100, 100], levels: [{ value: 0, color: GREY }] }),
  pane('pp_aroonosc', 'Aroon Oscillator', 'AroonOsc', 'Aroon Up − Aroon Down; Up = 100·(len − bars since highest high)/len.', [int('length', 'Length', 14)], [hist('o', 'Aroon Osc', GREEN, RED)], (d, p) => {
    const n = N(p, 'length');
    const o = NaNs(d.close.length);
    for (let i = n; i < d.close.length; i++) {
      let hi = i;
      let lo = i;
      for (let k = i - n; k <= i; k++) {
        if (d.high[k] >= d.high[hi]) hi = k;
        if (d.low[k] <= d.low[lo]) lo = k;
      }
      o[i] = (100 * (n - (i - hi))) / n - (100 * (n - (i - lo))) / n;
    }
    return { o };
  }, { range: [-100, 100], levels: [{ value: 0, color: GREY }] }),
  pane('pp_bbpb', 'Bollinger %B', '%B', '%B = (src − lower)/(upper − lower) with BB(len, mult).', [int('length', 'Length', 20), flt('mult', 'StdDev', 2, 0.1, 10), srcIn()], [line('b', '%B', '#29B6F6')], (d, p) => {
    const s = sourceOf(d, p.source);
    const m = sma(s, N(p, 'length'));
    const sd = stdev(s, N(p, 'length'));
    const k = N(p, 'mult');
    return { b: s.map((x, i) => (sd[i] > 1e-10 * Math.abs(m[i]) ? (x - (m[i] - k * sd[i])) / (2 * k * sd[i]) : NaN)) };
  }, { levels: [{ value: 1, color: RED, dash: true }, { value: 0.5, color: GREY, dash: true }, { value: 0, color: GREEN, dash: true }] }),
  pane('pp_bbw', 'Bollinger Bandwidth', 'BBW', 'BBW = (upper − lower)/basis with BB(len, mult).', [int('length', 'Length', 20), flt('mult', 'StdDev', 2, 0.1, 10), srcIn()], [line('w', 'Bandwidth', '#FF7043')], (d, p) => {
    const s = sourceOf(d, p.source);
    const m = sma(s, N(p, 'length'));
    const sd = stdev(s, N(p, 'length'));
    return { w: m.map((b, i) => (b ? (2 * N(p, 'mult') * sd[i]) / b : NaN)) };
  }),
  pane('pp_cfo', 'Chande Forecast Oscillator', 'CFO', 'CFO = 100·(C − TSF(C, len))/C, TSF = linear-regression forecast one bar ahead.', [int('length', 'Length', 14), srcIn()], [hist('cfo', 'CFO', GREEN, RED)], (d, p) => {
    const s = sourceOf(d, p.source);
    const lr = linreg(s, N(p, 'length'));
    return { cfo: s.map((x, i) => (ok(lr.mid[i]) && x ? (100 * (x - (lr.mid[i - 1] + lr.slope[i - 1]))) / x : NaN)) };
  }, { levels: [{ value: 0, color: GREY }] }),
  pane('pp_lrslope', 'Linear Regression Slope', 'LRS', 'Slope per bar of the least-squares line over len.', [int('length', 'Length', 14), srcIn()], [hist('s', 'Slope', GREEN, RED)], (d, p) => ({ s: linreg(sourceOf(d, p.source), N(p, 'length')).slope }), { levels: [{ value: 0, color: GREY }] }),
  pane('pp_er', 'Kaufman Efficiency Ratio', 'ER', 'ER = |C − C[len]| / Σ|ΔC| over len (1 = straight trend, 0 = noise).', [int('length', 'Length', 10), srcIn()], [line('er', 'ER', '#FFD54F')], (d, p) => {
    const s = sourceOf(d, p.source);
    const n = N(p, 'length');
    const noise = sum(change(s).map((x) => Math.abs(x)), n);
    return { er: s.map((x, i) => (noise[i] > 0 ? Math.abs(x - s[i - n]) / noise[i] : NaN)) };
  }, { range: [0, 1] }),
  pane('pp_rei', 'Range Expansion Index (DeMark)', 'REI', 'Σ conditional (H − H[2]) + (L − L[2]) over len ÷ Σ |…| × 100; a bar counts only when (H[2] ≥ C[7] or C[8], or H ≥ L[5] or L[6]) and (L[2] ≤ C[7] or C[8], or L ≤ H[5] or H[6]).', [int('length', 'Length', 5)], [line('rei', 'REI', '#4DD0E1')], (d, p) => {
    const n = N(p, 'length');
    const H = d.high;
    const L = d.low;
    const C = d.close;
    const num: number[] = NaNs(C.length);
    const den: number[] = NaNs(C.length);
    for (let i = 8; i < C.length; i++) {
      const v = H[i] - H[i - 2] + (L[i] - L[i - 2]);
      // DeMark: the high-side test passes on either alternative, and so does the low-side test; both must pass.
      const cond = (H[i - 2] >= C[i - 7] || H[i - 2] >= C[i - 8] || H[i] >= L[i - 5] || H[i] >= L[i - 6]) && (L[i - 2] <= C[i - 7] || L[i - 2] <= C[i - 8] || L[i] <= H[i - 5] || L[i] <= H[i - 6]);
      num[i] = cond ? v : 0;
      den[i] = Math.abs(H[i] - H[i - 2]) + Math.abs(L[i] - L[i - 2]);
    }
    const sn = sum(num, n);
    const sd = sum(den, n);
    return { rei: sn.map((x, i) => (sd[i] > 0 ? (100 * x) / sd[i] : NaN)) };
  }, { range: [-100, 100], levels: [{ value: 60, color: RED, dash: true }, { value: -60, color: GREEN, dash: true }] }),
  pane('pp_tdi', "Traders Dynamic Index", 'TDI', 'RSI(13); fast = SMA(RSI,2); slow = SMA(RSI,7); bands = SMA(RSI,34) ± 1.6185σ(RSI,34).', [int('rsi', 'RSI length', 13), int('fast', 'Price line', 2), int('slow', 'Signal line', 7), int('band', 'Band length', 34)], [line('up', 'Upper band', '#42A5F5'), line('mid', 'Market base', '#FFEB3B'), line('lo', 'Lower band', '#42A5F5'), line('fast', 'RSI price line', GREEN, 2), line('slow', 'Signal line', RED, 2)], (d, p) => {
    const r = rsi(d.close, N(p, 'rsi'));
    const mid = sma(r, N(p, 'band'));
    const sd = stdev(r, N(p, 'band'));
    return { fast: sma(r, N(p, 'fast')), slow: sma(r, N(p, 'slow')), mid, up: map2(mid, sd, (m, s) => m + 1.6185 * s), lo: map2(mid, sd, (m, s) => m - 1.6185 * s) };
  }, { levels: [{ value: 68, color: GREY, dash: true }, { value: 50, color: GREY, dash: true }, { value: 32, color: GREY, dash: true }] }),
  pane('pp_dymi', 'Dynamic Momentum Index (Chande)', 'DMI', 'Vi = σ(C,5)/SMA(σ(C,5),10); length = round(base/Vi) clamped to [min, max]; DMI = RSI(C, length).', [int('base', 'Base length', 14), int('min', 'Min length', 5), int('max', 'Max length', 30)], [line('dmi', 'Dynamic Momentum', '#FF8A65')], (d, p) => {
    const c = d.close;
    const sd = stdev(c, 5);
    const avg = sma(sd, 10);
    const out = NaNs(c.length);
    for (let i = 0; i < c.length; i++) {
      if (!(avg[i] > 0)) continue;
      const len = Math.max(N(p, 'min'), Math.min(N(p, 'max'), Math.round(N(p, 'base') / (sd[i] / avg[i]))));
      if (i < len + 1) continue;
      let u = 0;
      let v = 0;
      for (let k = i - len + 1; k <= i; k++) {
        const ch = c[k] - c[k - 1];
        if (ch > 0) u += ch;
        else v -= ch;
      }
      out[i] = v === 0 ? 100 : 100 - 100 / (1 + u / v);
    }
    return { dmi: out };
  }, { range: [0, 100], levels: [{ value: 70, color: RED, dash: true }, { value: 30, color: GREEN, dash: true }] }),
  pane('pp_smi', 'Stochastic Momentum Index', 'SMI', 'SMI = 100·EMA²(C − (HH+LL)/2) / (0.5·EMA²(HH − LL)); signal = EMA(SMI).', [int('length', '%K length', 10), int('smooth', 'Smoothing', 3), int('signal', 'Signal', 10)], [line('smi', 'SMI', BLUE, 2), line('sig', 'Signal', ORANGE)], (d, p) => {
    const n = N(p, 'length');
    const s = N(p, 'smooth');
    const hh = highest(d.high, n);
    const ll = lowest(d.low, n);
    const rel = d.close.map((c, i) => c - (hh[i] + ll[i]) / 2);
    const rng = map2(hh, ll, (a, b) => a - b);
    const num = ema(ema(rel, s), s);
    const den = ema(ema(rng, s), s);
    const smi = map2(num, den, (a, b) => (b ? (100 * a) / (0.5 * b) : NaN));
    return { smi, sig: ema(smi, N(p, 'signal')) };
  }, { levels: [{ value: 40, color: RED, dash: true }, { value: 0, color: GREY }, { value: -40, color: GREEN, dash: true }] }),
  pane('pp_premier', 'Premier Stochastic Oscillator', 'PSO', 'NormStoch = 0.1·(Stoch(len) − 50); k = round(√period); S = EMA(EMA(NormStoch, k), k); PSO = (eˢ − 1)/(eˢ + 1) (Leibfarth 2008).', [int('length', 'Stoch length', 8), int('smooth', 'Smoothing', 25)], [line('pso', 'PSO', '#00E5FF', 2)], (d, p) => {
    const st = stoch(d.close, d.high, d.low, N(p, 'length')).map((x) => (ok(x) ? 0.1 * (x - 50) : NaN));
    const k = Math.max(1, Math.round(Math.sqrt(N(p, 'smooth'))));
    const sm = ema(ema(st, k), k);
    return { pso: sm.map((x) => (ok(x) ? (Math.exp(x) - 1) / (Math.exp(x) + 1) : NaN)) };
  }, { range: [-1, 1], levels: [{ value: 0.9, color: RED, dash: true }, { value: 0.2, color: GREY, dash: true }, { value: -0.2, color: GREY, dash: true }, { value: -0.9, color: GREEN, dash: true }] }),
  pane('pp_dstoch', 'Double Stochastic', 'DSS', 'Stochastic of the EMA-smoothed stochastic (Bressert DSS).', [int('length', 'Length', 10), int('smooth', 'EMA smoothing', 3)], [line('k', 'DSS', '#FFA726', 2), line('sig', 'Signal', BLUE)], (d, p) => {
    const n = N(p, 'length');
    const s = N(p, 'smooth');
    const k1 = ema(stoch(d.close, d.high, d.low, n), s);
    const k2 = ema(selfStoch(k1, n), s);
    return { k: k2, sig: sma(k2, 3) };
  }, { range: [0, 100], levels: [{ value: 80, color: RED, dash: true }, { value: 20, color: GREEN, dash: true }] }),
  pane('pp_woodie', "Woodie's CCI", 'WCCI', 'Main CCI(14) as histogram, Turbo CCI(6) line; trend = 6+ bars on one side of zero (histogram coloured).', [int('length', 'CCI length', 14), int('turbo', 'Turbo length', 6)], [hist('cci', 'CCI', GREEN, RED), line('turbo', 'Turbo CCI', '#FFEB3B')], (d, p) => {
    const tp = sourceOf(d, 'hlc3');
    const cci = (n: number) => {
      const m = sma(tp, n);
      const md = meanDev(tp, n);
      // A flat window leaves only rounding noise in md (and in x − SMA): treat it as zero → undefined.
      return tp.map((x, i) => (md[i] > 1e-10 * Math.abs(m[i]) ? (x - m[i]) / (0.015 * md[i]) : NaN));
    };
    return { cci: cci(N(p, 'length')), turbo: cci(N(p, 'turbo')) };
  }, { levels: [{ value: 200, color: GREY, dash: true }, { value: 100, color: GREY, dash: true }, { value: 0, color: GREY }, { value: -100, color: GREY, dash: true }, { value: -200, color: GREY, dash: true }] }),
  pane('pp_composite', 'Composite Index (Connie Brown)', 'CI', 'CI = Mom(RSI(14), 9) + SMA(RSI(3), 3); with SMA(CI, 13) and SMA(CI, 33).', [int('rsiLong', 'RSI length', 14), int('mom', 'Momentum', 9), int('rsiShort', 'Short RSI', 3)], [line('ci', 'Composite', '#E91E63', 2), line('f', 'SMA 13', '#29B6F6'), line('s', 'SMA 33', '#FFA726')], (d, p) => {
    const r = rsi(d.close, N(p, 'rsiLong'));
    const m = N(p, 'mom');
    const ci = map2(r.map((x, i) => (i >= m ? x - r[i - m] : NaN)), sma(rsi(d.close, N(p, 'rsiShort')), 3), (a, b) => a + b);
    return { ci, f: sma(ci, 13), s: sma(ci, 33) };
  }),
  pane('pp_cog', 'Ehlers Center of Gravity', 'CG', 'CG = −Σ(i+1)·P[i] / ΣP[i] over len; trigger = CG[1].', [int('length', 'Length', 10), srcIn('hl2')], [line('cg', 'CG', '#00BCD4', 2), line('tr', 'Trigger', '#FF7043')], (d, p) => {
    const s = sourceOf(d, p.source);
    const n = N(p, 'length');
    const cg = s.map((_, i) => {
      if (i < n - 1) return NaN;
      let num = 0;
      let den = 0;
      for (let k = 0; k < n; k++) {
        num += (k + 1) * s[i - k];
        den += s[i - k];
      }
      return den ? -num / den + (n + 1) / 2 : NaN;
    });
    return { cg, tr: cg.map((_, i) => (i ? cg[i - 1] : NaN)) };
  }, { levels: [{ value: 0, color: GREY }] }),
  pane('pp_cyber', 'Ehlers Cyber Cycle', 'Cyber', 'Smooth = (P + 2P[1] + 2P[2] + P[3])/6; 2-pole high-pass: Cycle = (1−α/2)²·(S − 2S[1] + S[2]) + 2(1−α)·Cycle[1] − (1−α)²·Cycle[2]; trigger = Cycle[1].', [flt('alpha', 'Alpha', 0.07, 0.01, 1, 0.01), srcIn('hl2')], [line('c', 'Cycle', '#26A69A', 2), line('t', 'Trigger', '#EF5350')], (d, p) => {
    const s = sourceOf(d, p.source);
    const a = N(p, 'alpha');
    const sm = s.map((x, i) => (i >= 3 ? (x + 2 * s[i - 1] + 2 * s[i - 2] + s[i - 3]) / 6 : NaN));
    const c = NaNs(s.length);
    for (let i = 0; i < s.length; i++) {
      if (i < 7) {
        c[i] = i >= 2 ? (s[i] - 2 * s[i - 1] + s[i - 2]) / 4 : 0;
        continue;
      }
      c[i] = (1 - a / 2) ** 2 * (sm[i] - 2 * sm[i - 1] + sm[i - 2]) + 2 * (1 - a) * c[i - 1] - (1 - a) ** 2 * c[i - 2];
    }
    for (let i = 0; i < 7; i++) c[i] = NaN;
    return { c, t: c.map((_, i) => (i ? c[i - 1] : NaN)) };
  }, { levels: [{ value: 0, color: GREY }] }),
  pane('pp_ifisher', 'Inverse Fisher Transform of RSI', 'IFT RSI', 'y = WMA(0.1·(RSI(len) − 50), 9); IFT = (e^{2y} − 1)/(e^{2y} + 1).', [int('length', 'RSI length', 5), int('wma', 'WMA length', 9)], [line('ift', 'IFT RSI', '#FFCA28', 2)], (d, p) => {
    const y = wma(rsi(d.close, N(p, 'length')).map((x) => (ok(x) ? 0.1 * (x - 50) : NaN)), N(p, 'wma'));
    return { ift: y.map((v) => (ok(v) ? (Math.exp(2 * v) - 1) / (Math.exp(2 * v) + 1) : NaN)) };
  }, { range: [-1, 1], levels: [{ value: 0.5, color: RED, dash: true }, { value: -0.5, color: GREEN, dash: true }] }),
  pane('pp_gann', 'Gann Swing Oscillator', 'GannSw', '+1 after N consecutive higher highs (up-swing), −1 after N consecutive lower lows; holds otherwise.', [int('bars', 'Swing bars', 2, 1, 10)], [{ id: 'g', title: 'Swing', kind: 'step', color: '#FFB300', width: 2 }], (d, p) => {
    const n = N(p, 'bars');
    const out = NaNs(d.close.length);
    let st = 0;
    for (let i = n; i < d.close.length; i++) {
      let hh = true;
      let ll = true;
      for (let k = i - n + 1; k <= i; k++) {
        if (!(d.high[k] > d.high[k - 1])) hh = false;
        if (!(d.low[k] < d.low[k - 1])) ll = false;
      }
      if (hh) st = 1;
      else if (ll) st = -1;
      out[i] = st;
    }
    return { g: out };
  }, { range: [-1.2, 1.2], levels: [{ value: 0, color: GREY }] }),
  pane('pp_elderimpulse', 'Elder Impulse System', 'Impulse', '+1 (green) when EMA(13) and the MACD histogram both rise; −1 (red) when both fall; 0 (blue) otherwise.', [int('ema', 'EMA length', 13)], [{ id: 'imp', title: 'Impulse', kind: 'columns', color: GREEN, color2: RED, colorMode: 'sign' }], (d, p) => {
    const e = ema(d.close, N(p, 'ema'));
    const m = map2(ema(d.close, 12), ema(d.close, 26), (a, b) => a - b);
    const h = map2(m, ema(m, 9), (a, b) => a - b);
    return { imp: e.map((x, i) => (i && ok(x) && ok(e[i - 1]) && ok(h[i]) && ok(h[i - 1]) ? (x > e[i - 1] && h[i] > h[i - 1] ? 1 : x < e[i - 1] && h[i] < h[i - 1] ? -1 : 0) : NaN)) };
  }),
  pane('pp_hurst', 'Hurst Exponent', 'Hurst', 'Rescaled-range (R/S) analysis of log returns over sub-windows; H = slope of log(R/S) vs log(n). > 0.5 trending, < 0.5 mean-reverting.', [int('length', 'Window', 100, 32, 1000)], [line('h', 'Hurst', '#9575CD', 2)], (d, p) => ({ h: hurst(d.close, N(p, 'length')) }), { levels: [{ value: 0.5, color: GREY, dash: true }] }),

  // ─── Volatility ───
  pane('pp_chaikinvol', 'Chaikin Volatility', 'ChVol', 'ChVol = 100·(EMA(H−L, len) − EMA(H−L, len)[roc]) / EMA(H−L, len)[roc].', [int('length', 'EMA length', 10), int('roc', 'ROC length', 10)], [line('v', 'Chaikin Volatility', '#FF7043')], (d, p) => {
    const e = ema(map2(d.high, d.low, (h, l) => h - l), N(p, 'length'));
    const r = N(p, 'roc');
    return { v: e.map((x, i) => (i >= r && e[i - r] ? (100 * (x - e[i - r])) / e[i - r] : NaN)) };
  }, { levels: [{ value: 0, color: GREY }] }),
  pane('pp_vixfix', 'Williams VIX Fix', 'WVF', 'WVF = 100·(highest close(22) − low)/highest close(22); spikes mark fear lows. Band = SMA + 2σ over 20.', [int('length', 'Lookback', 22), int('bb', 'Band length', 20), flt('mult', 'Band StdDev', 2, 0.1, 5)], [hist('wvf', 'WVF', GREY, GREY, 'single'), line('up', 'Upper band', RED)], (d, p) => {
    const hc = highest(d.close, N(p, 'length'));
    const wvf = hc.map((h, i) => (h ? (100 * (h - d.low[i])) / h : NaN));
    const m = sma(wvf, N(p, 'bb'));
    const sd = stdev(wvf, N(p, 'bb'));
    return { wvf, up: map2(m, sd, (a, b) => a + N(p, 'mult') * b) };
  }),
  pane('pp_natr', 'ATR Normalized (ATR %)', 'NATR', 'NATR = 100·ATR(len)/close.', [int('length', 'Length', 14)], [line('n', 'NATR %', '#FFB300')], (d, p) => ({ n: map2(atr(d, N(p, 'length')), d.close, (a, c) => (c ? (100 * a) / c : NaN)) })),
  pane('pp_mfi_bw', 'Market Facilitation Index (Bill Williams)', 'BW MFI', 'MFI = (H − L)/V. Green: MFI↑ Vol↑; Fade: ↓↓; Fake: MFI↑ Vol↓; Squat: MFI↓ Vol↑ (shown as sign: + green/fake, − fade/squat).', [], [hist('mfi', 'BW MFI', GREEN, '#8D6E63', 'rising')], (d) => ({ mfi: d.high.map((h, i) => (d.volume[i] > 0 ? (h - d.low[i]) / d.volume[i] : NaN)) })),

  // ─── Volume ───
  pane('pp_relvol', 'Relative Volume', 'RVOL', 'RVOL = volume / SMA(volume, len); > 1 = above-average activity.', [int('length', 'Length', 20)], [hist('r', 'RVOL', '#42A5F5', '#42A5F5', 'single')], (d, p) => ({ r: map2(d.volume, sma(d.volume, N(p, 'length')), (v, m) => (m > 0 ? v / m : NaN)) }), { levels: [{ value: 1, color: GREY, dash: true }, { value: 2, color: RED, dash: true }] }),
  pane('pp_williamsad', 'Williams Accumulation/Distribution', 'WAD', 'If C > C[1]: add C − min(L, C[1]); if C < C[1]: add C − max(H, C[1]); cumulative. No volume.', [], [line('w', 'WAD', '#26A69A')], (d) => {
    let s = 0;
    return { w: d.close.map((c, i) => (i ? (s += c > d.close[i - 1] ? c - Math.min(d.low[i], d.close[i - 1]) : c < d.close[i - 1] ? c - Math.max(d.high[i], d.close[i - 1]) : 0) : (s = 0))) };
  }),
  pane('pp_nvi', 'Negative / Positive Volume Index', 'NVI/PVI', 'NVI changes only when volume falls: NVI·(1 + ΔC/C[1]); PVI only when volume rises. Start 1000; with EMA(255) signal of NVI.', [int('signal', 'Signal EMA', 255)], [line('nvi', 'NVI', '#29B6F6', 2), line('pvi', 'PVI', '#FF7043', 2), line('sig', 'NVI EMA', GREY)], (d, p) => {
    const n = d.close.length;
    const nvi = NaNs(n);
    const pvi = NaNs(n);
    let a = 1000;
    let b = 1000;
    for (let i = 0; i < n; i++) {
      if (i && d.close[i - 1]) {
        const r = (d.close[i] - d.close[i - 1]) / d.close[i - 1];
        if (d.volume[i] < d.volume[i - 1]) a *= 1 + r;
        if (d.volume[i] > d.volume[i - 1]) b *= 1 + r;
      }
      nvi[i] = a;
      pvi[i] = b;
    }
    return { nvi, pvi, sig: ema(nvi, N(p, 'signal')) };
  }),
  pane('pp_klinger', 'Klinger Volume Oscillator', 'KVO', 'trend = sign(hlc3 − hlc3[1]); dm = H − L; cm accumulates dm while trend holds; VF = V·trend·|2·dm/cm − 1|·100; KVO = EMA(VF,34) − EMA(VF,55); signal = EMA(KVO,13).', [int('fast', 'Fast', 34), int('slow', 'Slow', 55), int('signal', 'Signal', 13)], [line('kvo', 'KVO', '#26A69A', 2), line('sig', 'Signal', '#EF5350')], (d, p) => {
    const n = d.close.length;
    const tp = sourceOf(d, 'hlc3');
    const vf = NaNs(n);
    let trend = 0;
    let cm = 0;
    let prevDm = 0;
    for (let i = 1; i < n; i++) {
      const t = tp[i] > tp[i - 1] ? 1 : -1;
      const dm = d.high[i] - d.low[i];
      cm = t === trend ? cm + dm : prevDm + dm;
      trend = t;
      prevDm = dm;
      vf[i] = cm ? d.volume[i] * t * Math.abs(2 * (dm / cm) - 1) * 100 : 0;
    }
    const kvo = map2(ema(vf, N(p, 'fast')), ema(vf, N(p, 'slow')), (a, b) => a - b);
    return { kvo, sig: ema(kvo, N(p, 'signal')) };
  }, { levels: [{ value: 0, color: GREY }] }),
  pane('pp_vzo', 'Volume Zone Oscillator', 'VZO', 'VZO = 100·EMA(sign(ΔC)·V, len)/EMA(V, len).', [int('length', 'Length', 14)], [line('vzo', 'VZO', '#AB47BC', 2)], (d, p) => {
    const sv = d.volume.map((v, i) => (i ? Math.sign(d.close[i] - d.close[i - 1]) * v : NaN));
    return { vzo: map2(ema(sv, N(p, 'length')), ema(d.volume.map((v, i) => (i ? v : NaN)), N(p, 'length')), (a, b) => (b ? (100 * a) / b : NaN)) };
  }, { range: [-100, 100], levels: [{ value: 40, color: RED, dash: true }, { value: 5, color: GREY, dash: true }, { value: -5, color: GREY, dash: true }, { value: -40, color: GREEN, dash: true }] }),
];

registerIndicators(PACK);
export const PLATFORM_PACK = PACK;
