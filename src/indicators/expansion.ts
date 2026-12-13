/**
 * Candle expansion forecast — the candle-only sibling of Quantum Flow's Q-Expansion, so it works on every market
 * (forex quotes, synthetics, history candles). An online logistic model learns, bar by bar on the market itself,
 * whether the NEXT bar's move will beat the median of the last 200 bars, from what is known at this bar's close:
 * this bar's move and range vs ATR, the previous bar's move, volume vs its average, short vs long ATR, and the
 * time-of-day volatility pattern (each intraday slot's own running average move). Causal: pBig[i] only uses bars ≤ i.
 *
 * Used for the setup expansion gate (a strategy that only works before big — or quiet — bars) and for
 * expansion-sized stops in the trade calculator.
 */
import { OnlineLogit } from './quantumFlow';

export interface ExpBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface ExpansionResult {
  /** Probability that bar i + 1 moves more than the median (NaN while learning). */
  pBig: number[];
  /** Expected |move| of bar i + 1 in ATR units (running average for the forecast's decile), NaN while learning. */
  expMoveAtr: number[];
  /** ATR(14) at bar i. */
  atr: number[];
  calls: number;
  hits: number;
}

const DAY = 86_400_000;

export function candleExpansion(bars: readonly ExpBar[], opts: { edge?: number; minSamples?: number } = {}): ExpansionResult {
  const edge = opts.edge ?? 0.1;
  const minSamples = opts.minSamples ?? 100;
  const n = bars.length;
  const pBig = new Array<number>(n).fill(NaN);
  const expMoveAtr = new Array<number>(n).fill(NaN);
  const atrs = new Array<number>(n).fill(NaN);
  if (n < 3) return { pBig, expMoveAtr, atr: atrs, calls: 0, hits: 0 };
  // Median positive step of the first 200 bars (the first gap alone may span a weekend or a missing bar).
  const gaps: number[] = [];
  for (let i = 1; i < Math.min(n, 201); i++) if (bars[i].t > bars[i - 1].t) gaps.push(bars[i].t - bars[i - 1].t);
  gaps.sort((x, y) => x - y);
  const tf = Math.max(1, gaps.length ? gaps[gaps.length >> 1] : 1);
  const intraday = tf < DAY;
  const slots = new Map<number, number>();
  const model = new OnlineLogit(6);
  const absRets: number[] = [];
  // Average next-bar |move| (ATR units) per forecast decile, learned online.
  const decSum = new Array<number>(10).fill(0);
  const decN = new Array<number>(10).fill(0);
  let atr = NaN;
  let atr5 = NaN;
  let atr50 = NaN;
  let volAvg = NaN;
  let allAvg = NaN;
  let prevFeat: number[] | undefined;
  let prevP = NaN;
  let prevAtr = NaN;
  let calls = 0;
  let hits = 0;
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    const p = bars[i - 1];
    const tr = Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c));
    atr = atr === atr ? atr + (tr - atr) / 14 : tr;
    atr5 = atr5 === atr5 ? atr5 + (tr - atr5) / 5 : tr;
    atr50 = atr50 === atr50 ? atr50 + (tr - atr50) / 50 : tr;
    atrs[i] = atr;
    const ar = Math.abs(b.c / p.c - 1);
    // Learn last bar's forecast with this bar's outcome.
    if (prevFeat && absRets.length >= 50) {
      const sorted = absRets.slice(-200).sort((x, y) => x - y);
      const big = ar > sorted[Math.floor(sorted.length / 2)] ? 1 : 0;
      if (prevP === prevP && Math.abs(prevP - 0.5) >= edge) {
        calls++;
        if ((prevP > 0.5 ? 1 : 0) === big) hits++;
      }
      if (prevP === prevP && prevAtr > 0) {
        const d = Math.min(9, Math.max(0, Math.floor(prevP * 10)));
        decSum[d] += Math.abs(b.c - p.c) / prevAtr;
        decN[d]++;
      }
      model.learn(prevFeat, big as 0 | 1);
    }
    absRets.push(ar);
    // Time-of-day: the NEXT bar's slot's running mean move vs the overall running mean.
    let slotRatio = 1;
    if (intraday) {
      allAvg = allAvg === allAvg ? allAvg + (ar - allAvg) / 500 : ar;
      const slot = Math.floor((b.t % DAY) / tf);
      const s0 = slots.get(slot);
      slots.set(slot, s0 === undefined ? ar : s0 + (ar - s0) / 20);
      const nextSlot = slots.get(Math.floor(((b.t + tf) % DAY) / tf));
      slotRatio = nextSlot !== undefined && allAvg > 0 ? nextSlot / allAvg : 1;
    }
    volAvg = volAvg === volAvg ? volAvg + (b.v - volAvg) / 20 : b.v;
    if (i < 2) continue;
    const f = [
      atr > 0 ? Math.abs(b.c - p.c) / atr : 0,
      atr > 0 ? (b.h - b.l) / atr : 0,
      atr > 0 ? Math.abs(p.c - bars[i - 2].c) / atr : 0,
      volAvg > 0 && b.v > 0 ? Math.log(b.v / volAvg) : 0,
      atr50 > 0 ? atr5 / atr50 : 1,
      Number.isFinite(slotRatio) ? slotRatio : 1,
    ];
    prevFeat = f;
    prevAtr = atr;
    if (model.samples >= minSamples) {
      prevP = model.predict(f);
      pBig[i] = prevP;
      const d = Math.min(9, Math.max(0, Math.floor(prevP * 10)));
      if (decN[d] >= 10) expMoveAtr[i] = decSum[d] / decN[d];
    } else prevP = NaN;
  }
  return { pBig, expMoveAtr, atr: atrs, calls, hits };
}
