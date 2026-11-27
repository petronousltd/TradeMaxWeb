/**
 * TradMax strategies, set 5: more trend-edge designs (the effect the real-data research found strongest). Same contract
 * as sets 1–4: each `evalBar` drives the signals and the rules checker from closed candles only. Nothing here trades.
 */
import { atrOf, emaOf, priorHigh, priorLow, type TmBar, type TmCheck, type TmDraw, type TmEval, type TmField, type TmSignal, type TmStrategy, type TmTrade } from './tradmaxCore';

const H = 3_600_000;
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
const ck = (n: number, ok: boolean | undefined, text: string): TmCheck => ({ mark: ok === true ? '✓' : ok === false ? '✗' : '…', text: `${'①②③④⑤⑥⑦⑧'[n - 1]} ${text}` });
const stageOf = (c: TmCheck[]) => {
  let n = 0;
  for (const x of c) {
    if (x.mark !== '✓') break;
    n++;
  }
  return n;
};

/** Wilder's ADX with +DI / −DI. */
export function adxOf(bars: readonly TmBar[], len: number): { adx: number[]; pdi: number[]; mdi: number[] } {
  const n = bars.length;
  const adx: number[] = new Array(n).fill(NaN);
  const pdi: number[] = new Array(n).fill(NaN);
  const mdi: number[] = new Array(n).fill(NaN);
  let tr = 0;
  let pdm = 0;
  let mdm = 0;
  let a = NaN;
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    const p = bars[i - 1];
    const up = b.h - p.h;
    const dn = p.l - b.l;
    const t = Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c));
    const pm = up > dn && up > 0 ? up : 0;
    const mm = dn > up && dn > 0 ? dn : 0;
    if (i <= len) {
      tr += t;
      pdm += pm;
      mdm += mm;
    } else {
      tr = tr - tr / len + t;
      pdm = pdm - pdm / len + pm;
      mdm = mdm - mdm / len + mm;
    }
    if (i < len) continue;
    const P = tr > 0 ? (100 * pdm) / tr : 0;
    const Mi = tr > 0 ? (100 * mdm) / tr : 0;
    pdi[i] = P;
    mdi[i] = Mi;
    const dx = P + Mi > 0 ? (100 * Math.abs(P - Mi)) / (P + Mi) : 0;
    a = Number.isFinite(a) ? (a * (len - 1) + dx) / len : dx;
    adx[i] = a;
  }
  return { adx, pdi, mdi };
}

// ═════════════════ TREND — ADX Trend Pulse ═════════════════
export interface AtpP {
  adxLen: number;
  adxMin: number;
  emaLen: number;
  atrLen: number;
  stopAtr: number;
  trailAtr: number;
  maxHold: number;
  dirs: Dirs;
}
export const ATP: TmStrategy<AtpP> = {
  id: 'tm-atp',
  name: 'ADX Trend Pulse',
  style: 'Trend trading',
  idea: 'ADX measures how strong a trend is regardless of its direction; the directional indicators say which way. When ADX is high and still rising the trend is strengthening, and the first close back over the short average after a one-candle dip is where the trend resumes. Ride it with a trailing stop.',
  rules: [
    'Strong trend: ADX ≥ the minimum and rising',
    'Direction: +DI above −DI (shorts: below)',
    'Dip: the previous close was on the wrong side of the EMA',
    'Resume: this close is back on the trend side of the EMA',
    'Enter at the close · stop in ATR · trail',
  ],
  defaultTf: 4 * H,
  tfs: [H, 4 * H, D],
  defaults: { adxLen: 14, adxMin: 20, emaLen: 10, atrLen: 20, stopAtr: 2, trailAtr: 5, maxHold: 300, dirs: 'both' },
  fields: [
    { k: 'adxLen', label: '1 · ADX length', type: 'num', min: 5, max: 100, step: 1 },
    { k: 'adxMin', label: '1 · ADX at least', type: 'num', min: 10, max: 60, step: 1 },
    { k: 'emaLen', label: '3 · Pullback EMA', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'atrLen', label: 'ATR length', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'stopAtr', label: '5 · Stop (× ATR)', type: 'num', min: 0.5, max: 10, step: 0.25 },
    { k: 'trailAtr', label: '5 · Trail (× ATR)', type: 'num', min: 0.5, max: 15, step: 0.25 },
    { k: 'maxHold', label: 'Close after (bars)', type: 'num', min: 5, max: 5000, step: 5 },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.adxLen * 3, p.emaLen, p.atrLen) + 4,
  prepare: (bars, p) => {
    const { adx, pdi, mdi } = adxOf(bars, p.adxLen);
    const ema = emaOf(
      bars.map((b) => b.c),
      p.emaLen,
    );
    const atr = atrOf(bars, p.atrLen);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const strong = adx[i] >= p.adxMin && adx[i] > adx[i - 3];
      const c: TmCheck[] = [ck(1, strong ? true : undefined, `ADX ${x2(adx[i])} (need ${p.adxMin}, rising: ${adx[i] > adx[i - 3] ? 'yes' : 'no'})`)];
      const d: 1 | -1 | 0 = pdi[i] > mdi[i] ? 1 : pdi[i] < mdi[i] ? -1 : 0;
      c.push(ck(2, !strong ? undefined : d ? true : undefined, `+DI ${x2(pdi[i])} vs −DI ${x2(mdi[i])} → ${d === 1 ? 'UP' : d === -1 ? 'DOWN' : 'none'}`));
      const dip = d !== 0 && (bars[i - 1].c - ema[i - 1]) * d < 0;
      c.push(ck(3, !(strong && d) ? undefined : dip ? true : undefined, dip ? `Dipped: the last close was ${d === 1 ? 'below' : 'above'} the EMA` : 'Waiting for a one-candle dip through the EMA'));
      const res = dip && (b.c - ema[i]) * d > 0;
      c.push(ck(4, !dip ? undefined : res, res ? `Resumed: closed back ${d === 1 ? 'above' : 'below'} the EMA ${f(ema[i])}` : 'Still on the wrong side'));
      let signal: TmSignal | undefined;
      if (strong && res && d && allow(p.dirs, d)) signal = { dir: d, stop: b.c - d * p.stopAtr * atr[i], maxHold: p.maxHold, trail: { mult: p.trailAtr, atr }, tag: 'ADX pulse' };
      c.push(ck(5, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · trail ${p.trailAtr} ATR` : 'Entry at the close · trailing exit'));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return { evalBar, plots: [{ name: `EMA ${p.emaLen}`, values: ema, color: '#4fc3f7' }] };
  },
};

// ═════════════════ SWING — Breakout Retest ═════════════════
export interface BrtP {
  emaLen: number;
  slopeN: number;
  brk: number;
  within: number;
  touch: number;
  atrLen: number;
  stopAtr: number;
  trailAtr: number;
  maxHold: number;
  dirs: Dirs;
}
interface Brk {
  i: number;
  d: 1 | -1;
  lvl: number;
  retestI?: number;
  entryI?: number;
  failI?: number;
}
export const BRT: TmStrategy<BrtP> = {
  id: 'tm-brt',
  name: 'Breakout Retest',
  style: 'Swing trading',
  idea: 'Most breakouts are chased at the worst price. The professional entry comes later: after a trend-direction breakout, price usually returns to test the level it broke. If old resistance now holds as support — the retest closes back beyond the level in the trend colour — the breakout is confirmed and the risk is small (the level is right there).',
  rules: [
    'Trend: close beyond the EMA, the EMA sloping the same way',
    'Breakout: a close beyond the N-bar range within the last candles',
    'Retest: price comes back to the broken level',
    'Hold: a candle closes back beyond the level, in the trend colour',
    'Enter at the close · stop beyond the level · trail',
  ],
  defaultTf: 4 * H,
  tfs: [H, 4 * H, D],
  defaults: { emaLen: 100, slopeN: 10, brk: 10, within: 5, touch: 0.25, atrLen: 20, stopAtr: 1, trailAtr: 3, maxHold: 200, dirs: 'both' },
  fields: [
    { k: 'emaLen', label: '1 · Trend EMA', type: 'num', min: 10, max: 400, step: 1 },
    { k: 'slopeN', label: '1 · Slope over (bars)', type: 'num', min: 1, max: 100, step: 1 },
    { k: 'brk', label: '2 · Breakout of the last (bars)', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'within', label: '3 · Retest within (bars)', type: 'num', min: 2, max: 100, step: 1 },
    { k: 'touch', label: '3 · Retest reaches within (× ATR of the level)', type: 'num', min: 0, max: 2, step: 0.05 },
    { k: 'atrLen', label: 'ATR length', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'stopAtr', label: '5 · Stop beyond the level (× ATR)', type: 'num', min: 0.25, max: 5, step: 0.25 },
    { k: 'trailAtr', label: '5 · Trail (× ATR)', type: 'num', min: 0.5, max: 15, step: 0.25 },
    { k: 'maxHold', label: 'Close after (bars)', type: 'num', min: 5, max: 5000, step: 5 },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.emaLen + p.slopeN, p.brk, p.atrLen) + 2,
  prepare: (bars, p) => {
    const c0 = bars.map((b) => b.c);
    const ema = emaOf(c0, p.emaLen);
    const atr = atrOf(bars, p.atrLen);
    const trend = (i: number): 1 | -1 | 0 => (i < p.slopeN ? 0 : c0[i] > ema[i] && ema[i] > ema[i - p.slopeN] ? 1 : c0[i] < ema[i] && ema[i] < ema[i - p.slopeN] ? -1 : 0);
    const brks: Brk[] = [];
    const latest: number[] = new Array(bars.length).fill(-1);
    for (let i = p.brk + 1; i < bars.length; i++) {
      let hc = -Infinity;
      let lc = Infinity;
      for (let k = i - p.brk; k < i; k++) {
        hc = Math.max(hc, c0[k]);
        lc = Math.min(lc, c0[k]);
      }
      const d = trend(i);
      // A new breakout replaces the previous one only once that one is finished or expired (judged from bars ≤ i).
      const prev = brks[brks.length - 1];
      const busy = prev && i - prev.i <= p.within && !(prev.entryI !== undefined && prev.entryI < i) && !(prev.failI !== undefined && prev.failI < i);
      if (!busy && d === 1 && c0[i] > hc) brks.push({ i, d: 1, lvl: hc });
      else if (!busy && d === -1 && c0[i] < lc) brks.push({ i, d: -1, lvl: lc });
      const x = brks[brks.length - 1];
      // Advance the current breakout with this bar (its retest / hold / failure as of bar i).
      if (x && x.i < i && i - x.i <= p.within && x.entryI === undefined && x.failI === undefined) {
        const b = bars[i];
        if ((b.c - (x.lvl - x.d * p.stopAtr * atr[i])) * x.d < 0) x.failI = i;
        else {
          if (x.retestI === undefined && (x.d === 1 ? b.l <= x.lvl + p.touch * atr[i] : b.h >= x.lvl - p.touch * atr[i])) x.retestI = i;
          if (x.retestI !== undefined && (b.c - x.lvl) * x.d > 0 && (b.c - b.o) * x.d > 0) x.entryI = i;
        }
      }
      latest[i] = brks.length - 1;
    }
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const d = trend(i);
      const c: TmCheck[] = [ck(1, d ? true : undefined, d ? `${d === 1 ? 'Up' : 'Down'}trend (EMA ${p.emaLen})` : 'No trend')];
      const x = latest[i] >= 0 ? brks[latest[i]] : undefined;
      const live = !!x && x.i < i && i - x.i <= p.within && (x.failI === undefined || x.failI >= i) && (x.entryI === undefined || x.entryI >= i);
      if (!d || !x || !live) {
        c.push(ck(2, undefined, `Waiting for a ${p.brk}-bar breakout${d ? ` ${d === 1 ? 'up' : 'down'}` : ''}`));
        return { dir: d, stage: stageOf(c), checks: c };
      }
      c.push(ck(2, true, `Broke ${x.d === 1 ? 'above' : 'below'} ${f(x.lvl)} ${i - x.i} candles ago`));
      const re = x.retestI !== undefined && x.retestI <= i;
      c.push(
        ck(
          3,
          x.failI === i ? false : re ? true : undefined,
          x.failI === i ? 'Failed: closed back through the level' : re ? `Retested ${f(x.lvl)}` : `Waiting for a retest of ${f(x.lvl)} (${i - x.i}/${p.within})`,
        ),
      );
      const hold = x.entryI === i;
      c.push(ck(4, !re ? undefined : hold ? true : undefined, hold ? 'Held: closed back beyond the level in the trend colour' : 'Waiting for the hold candle'));
      let signal: TmSignal | undefined;
      if (hold && x.d === d && allow(p.dirs, x.d)) signal = { dir: x.d, stop: x.lvl - x.d * p.stopAtr * atr[i], maxHold: p.maxHold, trail: { mult: p.trailAtr, atr }, tag: 'Breakout retest' };
      c.push(ck(5, signal ? true : undefined, signal ? `${x.d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · trail ${p.trailAtr} ATR` : 'Entry at the close'));
      return { dir: x.d, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      const x = brks[latest[t.i]];
      return x ? [{ k: 'line', i0: Math.max(0, x.i - p.brk), i1: t.i, p: x.lvl, tone: 'key', label: 'Broken level' }] : [];
    };
    return { evalBar, draw, plots: [{ name: `EMA ${p.emaLen}`, values: ema, color: '#ffffff' }] };
  },
};

// ═════════════════ SWING — Volatility Contraction Breakout ═════════════════
export interface VcbP {
  fast: number;
  slow: number;
  cMax: number;
  base: number;
  baseMax: number;
  stopBuf: number;
  trailAtr: number;
  maxHold: number;
  dirs: Dirs;
}
export const VCB: TmStrategy<VcbP> = {
  id: 'tm-vcb',
  name: 'Volatility Contraction Breakout',
  style: 'Swing trading',
  idea: 'In an established trend, the other side gets exhausted before the next leg: pullbacks get smaller and volatility contracts into a tight base. The break of that base is low-risk (the base is narrow) and starts the next leg. Enter on the close beyond the base, stop beyond it, trail the leg.',
  rules: [
    'Established trend: fast EMA beyond the slow EMA, price beyond the fast',
    'Contraction: short ATR ÷ long ATR ≤ the limit',
    'Tight base: the last N candles fit in a narrow range',
    'Breakout: a close beyond the base',
    'Enter at the close · stop beyond the base · trail',
  ],
  defaultTf: D,
  tfs: [H, 4 * H, D],
  defaults: { fast: 50, slow: 200, cMax: 0.9, base: 10, baseMax: 2, stopBuf: 0.1, trailAtr: 3, maxHold: 300, dirs: 'both' },
  fields: [
    { k: 'fast', label: '1 · Fast EMA', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'slow', label: '1 · Slow EMA', type: 'num', min: 20, max: 500, step: 1 },
    { k: 'cMax', label: '2 · ATR 10 ÷ ATR 50 at most', type: 'num', min: 0.3, max: 1.5, step: 0.05 },
    { k: 'base', label: '3 · Base length (candles)', type: 'num', min: 3, max: 60, step: 1 },
    { k: 'baseMax', label: '3 · Base at most (× ATR 50)', type: 'num', min: 0.5, max: 10, step: 0.25 },
    { k: 'stopBuf', label: '5 · Stop beyond the base (× ATR)', type: 'num', min: 0, max: 3, step: 0.05 },
    { k: 'trailAtr', label: '5 · Trail (× ATR 50)', type: 'num', min: 0.5, max: 15, step: 0.25 },
    { k: 'maxHold', label: 'Close after (bars)', type: 'num', min: 5, max: 5000, step: 5 },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.slow, 50, p.base) + 2,
  prepare: (bars, p) => {
    const c0 = bars.map((b) => b.c);
    const ef = emaOf(c0, p.fast);
    const es = emaOf(c0, p.slow);
    const a10 = atrOf(bars, 10);
    const a50 = atrOf(bars, 50);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const d: 1 | -1 | 0 = ef[i] > es[i] && c0[i] > ef[i] ? 1 : ef[i] < es[i] && c0[i] < ef[i] ? -1 : 0;
      const c: TmCheck[] = [ck(1, d ? true : undefined, d ? `${d === 1 ? 'Up' : 'Down'}trend: EMA ${p.fast} ${d === 1 ? 'above' : 'below'} EMA ${p.slow}` : 'No established trend')];
      if (!d) return { dir: 0, stage: 0, checks: c };
      const cr = a10[i - 1] / a50[i - 1];
      const con = cr <= p.cMax;
      c.push(ck(2, con ? true : undefined, `Volatility ${x2(cr)}× normal (≤ ${p.cMax})`));
      const hi = priorHigh(bars, i, p.base);
      const lo = priorLow(bars, i, p.base);
      const tight = con && hi - lo <= p.baseMax * a50[i - 1];
      c.push(ck(3, !con ? undefined : tight ? true : undefined, `Base ${f(lo)}–${f(hi)} = ${x2((hi - lo) / a50[i - 1])}× ATR (≤ ${p.baseMax})`));
      const brk = tight && (d === 1 ? b.c > hi : b.c < lo);
      c.push(ck(4, !tight ? undefined : brk ? true : undefined, brk ? `Broke ${d === 1 ? 'above' : 'below'} the base` : 'Waiting for the break of the base'));
      let signal: TmSignal | undefined;
      if (brk && allow(p.dirs, d)) signal = { dir: d, stop: (d === 1 ? lo : hi) - d * p.stopBuf * a50[i], maxHold: p.maxHold, trail: { mult: p.trailAtr, atr: a50 }, tag: 'Contraction break' };
      c.push(ck(5, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · trail ${p.trailAtr} ATR` : 'Entry at the close'));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => [{ k: 'box', i0: Math.max(0, t.i - p.base), i1: t.i - 1, p0: priorHigh(bars, t.i, p.base), p1: priorLow(bars, t.i, p.base), tone: 'info', label: 'Base' }];
    return {
      evalBar,
      draw,
      plots: [
        { name: `EMA ${p.fast}`, values: ef, color: '#4fc3f7' },
        { name: `EMA ${p.slow}`, values: es, color: '#ffffff' },
      ],
    };
  },
};

export const TM_STRATEGIES_5 = [ATP, BRT, VCB];
void D;
