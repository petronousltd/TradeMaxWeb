/**
 * Pro Scalper: port of the user's Pine v6 script "Kalman Supertrend + VWMA Zones". A supertrend around a smoothed
 * (Kalman-filtered) hlc3 gives B / S on each flip; bands around the VWMA give reversal marks (R) after a touch, and a
 * take-profit mark when a trade makes a new extreme inside the zone.
 * The script draws no stop: the record uses the supertrend line at the entry as the risk, and closes a trade there, at the
 * close of its take-profit bar, or at the opposite signal. Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Exit, followTrade } from './barTools';
import { atr, highest, lowest, sma, vwma } from './library';

export interface PsParams {
  gain: number;
  noise: number;
  atrLen: number;
  atrMult: number;
  vwmaLen: number;
  look: number;
  upMult: number;
  dnMult: number;
}
export const PS_DEFAULTS: PsParams = { gain: 0.35, noise: 0.8, atrLen: 10, atrMult: 2.5, vwmaLen: 20, look: 20, upMult: 1.5, dnMult: 1.5 };
export interface PsTrade extends Exit {
  i: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  /** Bar of the take-profit mark. */
  tpI?: number;
}
export interface PsResult {
  line: number[];
  dir: Array<1 | -1>;
  mid: number[];
  upper: number[];
  lower: number[];
  revs: Array<{ i: number; dir: 1 | -1 }>;
  trades: PsTrade[];
}

export function runProScalper(b: readonly Bar[], p: PsParams): PsResult {
  const c = b.map((x) => x.c), h = b.map((x) => x.h), l = b.map((x) => x.l), v = b.map((x) => x.v);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: c, volume: v, delta: [], time: [] }, p.atrLen);
  const avg = sma(c, p.vwmaLen);
  const mid = vwma(c, v, p.vwmaLen).map((x, i) => (Number.isFinite(x) ? x : avg[i]));
  const hh = highest(h, p.look), ll = lowest(l, p.look);
  const upper = mid.map((m, i) => m + (Math.max(hh[i] - m, 0) * p.upMult) / 2);
  const lower = mid.map((m, i) => m - (Math.max(m - ll[i], 0) * p.dnMult) / 2);
  const out: PsResult = { line: [], dir: [], mid, upper, lower, revs: [], trades: [] };
  const meas = 1 - p.gain + 0.001;
  let est = NaN, err = 1, up = NaN, dn = NaN, dir: 1 | -1 = 1, armedHi = false, armedLo = false, ext = 0;
  let open: PsTrade | undefined;
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const src = (x.h + x.l + x.c) / 3;
    if (!i) est = src;
    const k = (err + p.noise) / (err + p.noise + meas);
    est += k * (src - est);
    err = (1 - k) * (err + p.noise);
    const hi = est + p.atrMult * a[i], lo = est - p.atrMult * a[i];
    const [pUp, pDn] = [Number.isFinite(up) ? up : hi, Number.isFinite(dn) ? dn : lo];
    const pc = i ? c[i - 1] : NaN;
    up = hi < pUp || pc > pUp ? hi : pUp;
    dn = lo > pDn || pc < pDn ? lo : pDn;
    const was: 1 | -1 = dir;
    if (was === -1 && x.c > pUp) dir = 1;
    else if (was === 1 && x.c < pDn) dir = -1;
    out.dir.push(dir);
    out.line.push(dir === 1 ? dn : up);

    const over = x.h >= upper[i], under = x.l <= lower[i];
    const down: boolean = armedHi && x.c < upper[i] && x.c < x.o, rise: boolean = armedLo && x.c > lower[i] && x.c > x.o;
    armedHi = (armedHi || over) && !down;
    armedLo = (armedLo || under) && !rise;
    if (rise) out.revs.push({ i, dir: 1 });
    if (down) out.revs.push({ i, dir: -1 });

    if (dir !== was) {
      open = { i, dir, entry: x.c, stop: out.line[i] };
      ext = dir === 1 ? x.h : x.l;
      out.trades.push(open);
    } else if (open && (dir === 1 ? over && x.h > ext : under && x.l < ext)) {
      open.tpI = i;
      open = undefined;
    }
  }
  out.trades.forEach((t, k) => {
    // No risk to measure when the line sits on the wrong side of the entry.
    if ((t.entry - t.stop) * t.dir > 0) Object.assign(t, followTrade(b, t.i, t.dir, t.entry, t.stop, NaN, t.tpI ?? out.trades[k + 1]?.i));
  });
  return out;
}
