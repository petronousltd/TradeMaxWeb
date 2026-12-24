/**
 * Structure Edge: port of the user's Pine v6 script "BOS/CHOCH, Setup Score, Trend Band & OB". Closes beyond confirmed
 * pivots give CHOCH (structure turns) and BOS (it goes on); a 0–10 setup score mixes higher-timeframe alignment, place in
 * the WMA ± ATR band, break strength, candle strength and risk; a CHOCH that passes the filters is the BUY / SELL.
 * The script draws no exits: the record's stop is the script's own risk reference (the last swing on the other side), and
 * a trade ends there, at the target below, or at the next CHOCH. Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Exit, followTrade, htfCandles, pivotAt } from './barTools';
import { atr, wma } from './library';

export interface SeParams {
  pivot: number;
  wmaLen: number;
  atrLen: number;
  atrMult: number;
  minScore: number;
  useHtf: boolean;
  /** Higher timeframe in ms. */
  htf: number;
  minStrength: number;
  useVol: boolean;
  volMin: number;
  volMax: number;
  obMax: number;
  obExt: number;
  /** Record: target × risk; 0 = hold until the stop or the next CHOCH. */
  rr: number;
}
export const SE_DEFAULTS: SeParams = { pivot: 5, wmaLen: 20, atrLen: 14, atrMult: 1.5, minScore: 5, useHtf: true, htf: 3_600_000, minStrength: 4, useVol: false, volMin: 2, volMax: 8, obMax: 6, obExt: 40, rr: 2 };
export interface SeTrade extends Exit {
  i: number;
  dir: 1 | -1;
  score: number;
  entry: number;
  stop: number;
  target?: number;
}
export interface SeResult {
  basis: number[];
  upper: number[];
  lower: number[];
  state: Array<1 | -1 | 0>;
  /** Price is at the band that matters for the structure. */
  near: boolean[];
  bos: number[];
  /** Structure turns, with the swing on the other side they are measured against. */
  chochs: Array<{ i: number; dir: 1 | -1; from: number; level: number }>;
  /** Bars reacting to the band inside a trend, with score enough. */
  cont: number[];
  trades: SeTrade[];
  /** Order blocks not closed through yet. */
  blocks: Array<{ dir: 1 | -1; from: number; to: number; hi: number; lo: number; size: number }>;
  /** Readings of the last bar. */
  now: { state: 1 | -1 | 0; age: number; strength: number; vol: number; aligned?: boolean; score: number; change?: number };
}

const clamp = (x: number) => Math.min(10, Math.max(0, x));

export function runStructureEdge(b: readonly Bar[], p: SeParams, tfMs: number): SeResult {
  const c = b.map((x) => x.c), h = b.map((x) => x.h), l = b.map((x) => x.l);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: c, volume: [], delta: [], time: [] }, p.atrLen);
  const basis = wma(c, p.wmaLen);
  const out: SeResult = { basis, upper: basis.map((x, i) => x + a[i] * p.atrMult), lower: basis.map((x, i) => x - a[i] * p.atrMult), state: [], near: [], bos: [], chochs: [], cont: [], trades: [], blocks: [], now: { state: 0, age: 0, strength: 0, vol: 5, score: NaN } };
  const htfOk = p.htf >= tfMs;
  const { candles } = htfCandles(b, tfMs, Math.max(p.htf, tfMs));
  const hc = candles.map((k) => k.c), hw = wma(hc, p.wmaLen);
  let hk = 0;
  let hi = { i: 0, p: NaN, broken: true }, lo = { i: 0, p: NaN, broken: true };
  let state: 1 | -1 | 0 = 0, age = 0, strength = 0, vHi = NaN, vLo = NaN, first: number | undefined;
  const ends: number[] = [];
  for (let i = 0; i < b.length; i++) {
    const x = b[i], at = a[i];
    while (candles[hk].to < i) hk++;
    const ph = pivotAt(h, i, p.pivot, 1), pl = pivotAt(l, i, p.pivot, -1);
    if (Number.isFinite(ph)) hi = { i: i - p.pivot, p: ph, broken: false };
    if (Number.isFinite(pl)) lo = { i: i - p.pivot, p: pl, broken: false };
    let turned = false, level = NaN;
    for (const [s, other, d] of [[hi, lo, 1], [lo, hi, -1]] as const) {
      if (s.broken || !((x.c - s.p) * d > 0)) continue;
      s.broken = true;
      level = s.p;
      if (state === d) out.bos.push(i);
      else {
        turned = true;
        state = d;
        age = -1;
        out.chochs.push({ i, dir: d, from: other.i, level: other.p });
      }
    }
    age++;
    const broke = Number.isFinite(level);
    if (broke) strength = at > 0 ? Math.min(10, (Math.abs(x.c - level) / at) * 10) : 0;

    const band = state === 1 ? out.lower[i] : state === -1 ? out.upper[i] : basis[i];
    const gap = Math.abs(x.c - band);
    const near = gap <= at * 0.25;
    const pct = (at / x.c) * 100;
    vHi = Number.isFinite(vHi) ? Math.max(vHi * 0.999, pct) : pct;
    vLo = Number.isFinite(vLo) ? Math.min(vLo * 1.001, pct) : pct;
    const vol = vHi > vLo ? clamp(((pct - vLo) / (vHi - vLo)) * 10) : 5;
    const range = x.h - x.l;
    const wick = state === 1 ? Math.min(x.o, x.c) - x.l : x.h - Math.max(x.o, x.c);
    const candle = state && range > 0 ? Math.min(10, (Math.abs(x.c - x.o) / range) * 6 + (wick / range >= 0.3 && (x.c - x.o) * state > 0 ? 4 : 0)) : 0;
    // The last higher candle that had closed before this bar's own one began.
    const aligned = htfOk && state !== 0 && (hc[hk - 1] - hw[hk - 1]) * state > 0;
    const ref = state === 1 ? lo.p : hi.p;
    const risk = Math.abs(x.c - ref);
    const eff = risk > 0 ? Math.min(10, (at / risk) * 10) : 0;
    const place = near ? 10 : Math.max(0, 10 - (gap / (at > 0 ? at * 2 : 1)) * 10);
    const score = clamp((p.useHtf && htfOk ? (aligned ? 10 : 2) : 7) * 0.25 + place * 0.2 + strength * 0.2 + candle * 0.2 + eff * 0.15);
    const pass = (!p.useHtf || !htfOk || aligned) && strength >= p.minStrength && (!p.useVol || (vol >= p.volMin && vol <= p.volMax));

    if (turned && state) {
      first = undefined;
      ends.push(i);
      if (pass && score >= p.minScore) {
        first = score;
        const stop = Number.isFinite(ref) ? ref : NaN;
        out.trades.push({ i, dir: state, score, entry: x.c, stop, target: p.rr > 0 ? x.c + (x.c - stop) * p.rr : undefined });
      }
      let k = 1;
      while (k <= 50 && k < i && !((b[i - k].c - b[i - k].o) * state < 0)) k++;
      const o = b[i - (k <= 50 && k < i ? k : 1)];
      const top = Math.max(o.o, o.c), bottom = Math.min(o.o, o.c);
      out.blocks.push({ dir: state, from: b.indexOf(o), to: i + p.obExt, hi: top, lo: bottom, size: at > 0 ? (top - bottom) / at : 0 });
      const side = out.blocks.filter((q) => q.dir === state);
      if (side.length > p.obMax) out.blocks.splice(out.blocks.indexOf(side[0]), 1);
    }
    out.blocks = out.blocks.filter((q) => !(q.dir === 1 ? x.c < q.lo : x.c > q.hi));
    if (state && near && !broke && score >= p.minScore) out.cont.push(i);
    out.state.push(state);
    out.near.push(near);
    if (i === b.length - 1) out.now = { state, age, strength, vol, aligned: htfOk ? aligned : undefined, score, change: first === undefined ? undefined : score - first };
  }
  for (const t of out.trades)
    if ((t.entry - t.stop) * t.dir > 0) Object.assign(t, followTrade(b, t.i, t.dir, t.entry, t.stop, t.target ?? NaN, ends.find((e) => e > t.i)));
  return out;
}
