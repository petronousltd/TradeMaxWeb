/**
 * Prime Indicator: port of the user's Pine v6 script. BUY = EMA fast > mid > slow, a bar that dips to the fast EMA and
 * closes above it, green, with RSI, relative volume and candle body inside their limits; SELL mirrored. A position lasts
 * until its exit signal (a close beyond the mid EMA or the opposite signal) and blocks a second entry the same way.
 * Record: each entry is followed to the stop, the chosen target or the exit signal, whichever comes first.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Exit, followTrade } from './barTools';
import { atr, ema, rsi, sma } from './library';

export interface PrimeParams {
  fast: number;
  mid: number;
  slow: number;
  rsiLen: number;
  buyMin: number;
  buyMax: number;
  sellMin: number;
  sellMax: number;
  volLen: number;
  volMin: number;
  body: number;
  atrLen: number;
  sl: number;
  tp1: number;
  tp2: number;
  tp3: number;
  /** Which target closes a trade in the record. */
  exitAt: 1 | 2 | 3;
}
export const PRIME_DEFAULTS: PrimeParams = { fast: 20, mid: 50, slow: 200, rsiLen: 14, buyMin: 45, buyMax: 70, sellMin: 30, sellMax: 55, volLen: 20, volMin: 1.1, body: 35, atrLen: 14, sl: 1.2, tp1: 1, tp2: 2, tp3: 3.5, exitAt: 2 };
export interface PrimeTrade extends Exit {
  i: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  tps: [number, number, number];
  /** Bar of the script's exit signal. */
  out?: number;
}
export interface PrimeResult {
  fast: number[];
  mid: number[];
  slow: number[];
  rsi: number[];
  relVol: number[];
  trades: PrimeTrade[];
}

/** 1 = EMAs stacked up, −1 = stacked down, 0 = mixed; undefined = too few candles for the slow EMA. */
export function primeTrend(closes: number[], p: Pick<PrimeParams, 'fast' | 'mid' | 'slow'>): 1 | -1 | 0 | undefined {
  const [f, m, s] = [p.fast, p.mid, p.slow].map((len) => ema(closes, len)[closes.length - 1]);
  if (![f, m, s].every(Number.isFinite)) return undefined;
  return f > m && m > s ? 1 : f < m && m < s ? -1 : 0;
}

export function runPrime(b: readonly Bar[], p: PrimeParams): PrimeResult {
  const c = b.map((x) => x.c), v = b.map((x) => x.v);
  const [fast, mid, slow] = [p.fast, p.mid, p.slow].map((len) => ema(c, len));
  const r = rsi(c, p.rsiLen);
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: c, volume: v, delta: [], time: [] }, p.atrLen);
  const vAvg = sma(v, p.volLen);
  const relVol = v.map((x, i) => (vAvg[i] > 0 ? x / vAvg[i] : 1));
  const trades: PrimeTrade[] = [];
  let open: PrimeTrade | undefined;
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const okBar = relVol[i] >= p.volMin && x.h > x.l && (Math.abs(x.c - x.o) / (x.h - x.l)) * 100 >= p.body;
    const long = okBar && fast[i] > mid[i] && mid[i] > slow[i] && x.l <= fast[i] && x.c > fast[i] && x.c > x.o && r[i] >= p.buyMin && r[i] <= p.buyMax;
    const short = okBar && fast[i] < mid[i] && mid[i] < slow[i] && x.h >= fast[i] && x.c < fast[i] && x.c < x.o && r[i] >= p.sellMin && r[i] <= p.sellMax;
    const was = open?.dir;
    if (open && (was === 1 ? short || x.c < mid[i] : long || x.c > mid[i])) {
      open.out = i;
      open = undefined;
    }
    const dir = long && was !== 1 ? 1 : short && was !== -1 ? -1 : 0;
    if (!dir || !(a[i] > 0)) continue;
    const at = (k: number) => x.c + dir * k * a[i];
    open = { i, dir, entry: x.c, stop: at(-p.sl), tps: [at(p.tp1), at(p.tp2), at(p.tp3)] };
    trades.push(open);
  }
  for (const t of trades) Object.assign(t, followTrade(b, t.i, t.dir, t.entry, t.stop, t.tps[p.exitAt - 1], t.out));
  return { fast, mid, slow, rsi: r, relVol, trades };
}
