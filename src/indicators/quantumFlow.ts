/**
 * ⚛ Quantum Flow — microstructure indicators computed from the trade tape treated as a signal: every print is a bit
 * (+1 taker buy / −1 taker sell) with a size, a price and a time. Per bar (pure functions, no DOM):
 *  - Flow entropy: Shannon entropy of the 3-bit patterns in the side sequence (0 = perfectly patterned / one-sided
 *    program, 1 = coin-flip noise). Algorithms leave low-entropy footprints; crowds look random.
 *  - Metaorder persistence: mean autocorrelation of the trade signs at lags 1–5. Institutions split big orders into
 *    many small ones, so the signs stay correlated (long memory of order flow).
 *  - Runs clustering: Wald–Wolfowitz runs-test z of the side sequence (negative = aggression arrives in clusters).
 *  - Kyle λ: price impact per unit of signed volume (regression of each print's price change on its signed size),
 *    in bp for an average-size trade. High λ = thin liquidity; moves come cheap.
 *  - Benford anomaly: distance of the trade sizes' first digits from Benford's law (natural flow follows it; fixed-size
 *    algorithms, wash trading and bots break it).
 *  - Round-lot share: share of prints with ≤ 2 significant digits (humans / simple algos) vs fragmented child orders.
 *  - Trade-burst clock: busiest second ÷ the bar's average per-second rate (sweeps and algo bursts).
 *  - Liquidity vacuum (needs the book): near-side depth bid vs ask vs their own averages — the side whose liquidity
 *    has drained is where price can travel fastest.
 * Across bars: VPIN toxicity (volume-weighted |imbalance|, percentile), flow efficiency (price move per unit of
 * imbalance; ≤ 0 with strong imbalance = absorption), flow → next-return mutual information (is flow predictive right
 * now, as momentum or as reversal), and two online logistic models that learn bar by bar on the market itself and
 * report their own out-of-sample hit rate:
 *  - Q-Expansion: probability that the NEXT bar's move is bigger than the recent median. On 13.8 M real Binance taker
 *    orders (BTC / ETH / SOL, 5m, scripts/quantumFlowEval.ts) the tape predicts the SIZE of the next move strongly
 *    (rank correlations: VPIN pct -0.30, Kyle λ +0.21, round-lot share -0.21, burst -0.18, Benford -0.14).
 *  - Q-Prob: probability that the next bar closes higher. The same study found NO directional edge in any of these
 *    measures (|IC| < 0.025, Q-Prob 51 %), so Q-Prob is shown only with its live hit rate and signals only where it
 *    has proven itself on that market.
 */
import type { BookSnapshot, Trade } from '../core/types';

export interface QfBar {
  start: number;
  trades: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Buy − sell volume. */
  delta: number;
  entropy: number;
  persistence: number;
  runsZ: number;
  /** Price impact of an average-size trade, basis points. */
  lambdaBp: number;
  benford: number;
  roundShare: number;
  burst: number;
  /** −1..1: + = ask side thinner than usual (room to move up), − = bid side thinner. NaN without a book. */
  vacuum: number;
  /** Average top-5 book imbalance during the bar, −1..1 (+ = more bid size). NaN without a book. */
  bookImb: number;
}

export interface QfDerived {
  vpin: number;
  /** Percentile of VPIN among recent bars, 0..1. */
  vpinPct: number;
  /** (close − open)/ATR ÷ imbalance; NaN when the imbalance is small. */
  efficiency: number;
  /** Mutual information (bits) between a bar's flow sign and the next bar's return sign, over recent bars. */
  mi: number;
  /** +1 flow continues (momentum), −1 flow reverses, 0 unknown. */
  miSign: number;
  /** Q-Prob: probability the NEXT bar closes higher (prediction made at this bar's close). */
  pUp: number;
  /** Q-Expansion: probability the NEXT bar's |return| beats the median of the last 200 bars. */
  pBig: number;
}

const BENFORD = [0, ...Array.from({ length: 9 }, (_, d) => Math.log10(1 + 1 / (d + 1)))];

// ── Per-bar statistics from the tape ─────────────────────────────────────────

/** Normalised 3-gram block entropy of a ±1 sequence (0..1); NaN under 20 prints. */
export function blockEntropy(signs: ArrayLike<number>): number {
  const n = signs.length;
  if (n < 20) return NaN;
  const c = new Array<number>(8).fill(0);
  for (let i = 2; i < n; i++) c[(signs[i - 2] > 0 ? 4 : 0) | (signs[i - 1] > 0 ? 2 : 0) | (signs[i] > 0 ? 1 : 0)]++;
  const tot = n - 2;
  let h = 0;
  for (const k of c) if (k > 0) h -= (k / tot) * Math.log2(k / tot);
  return h / 3;
}

/** Mean sign autocorrelation over lags 1..maxLag; NaN under 30 prints or no variance. */
export function signPersistence(signs: ArrayLike<number>, maxLag = 5): number {
  const n = signs.length;
  if (n < 30) return NaN;
  let m = 0;
  for (let i = 0; i < n; i++) m += signs[i];
  m /= n;
  let v = 0;
  for (let i = 0; i < n; i++) v += (signs[i] - m) ** 2;
  if (!(v > 0)) return NaN;
  let acc = 0;
  for (let lag = 1; lag <= maxLag; lag++) {
    let c = 0;
    for (let i = lag; i < n; i++) c += (signs[i] - m) * (signs[i - lag] - m);
    acc += c / v;
  }
  return acc / maxLag;
}

/** Wald–Wolfowitz runs-test z of a ±1 sequence (negative = clustered); NaN when one side is missing. */
export function runsZ(signs: ArrayLike<number>): number {
  const n = signs.length;
  let n1 = 0;
  let runs = n ? 1 : 0;
  for (let i = 0; i < n; i++) {
    if (signs[i] > 0) n1++;
    if (i > 0 && signs[i] !== signs[i - 1]) runs++;
  }
  const n2 = n - n1;
  if (n1 === 0 || n2 === 0 || n < 10) return NaN;
  const mu = (2 * n1 * n2) / n + 1;
  const varr = ((mu - 1) * (mu - 2)) / (n - 1);
  return varr > 0 ? (runs - mu) / Math.sqrt(varr) : NaN;
}

/** Kyle λ in price units per unit of signed size (OLS slope of Δprice on signed size); NaN under 30 prints. */
export function kyleLambda(prices: ArrayLike<number>, signed: ArrayLike<number>): number {
  const n = prices.length;
  if (n < 30) return NaN;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  const m = n - 1;
  for (let i = 1; i < n; i++) {
    const x = signed[i];
    const y = prices[i] - prices[i - 1];
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
  }
  const den = sxx - (sx * sx) / m;
  return den > 0 ? (sxy - (sx * sy) / m) / den : NaN;
}

/** First significant digit 1..9 of a positive number (0 for non-positive). */
export function firstDigit(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return 0;
  const d = Math.floor(x / 10 ** Math.floor(Math.log10(x)) + 1e-9);
  return Math.min(9, Math.max(1, d));
}

/** Total-variation distance (0..1) of first-digit frequencies from Benford's law; NaN under 100 sizes. */
export function benfordDistance(sizes: ArrayLike<number>): number {
  const c = new Array<number>(10).fill(0);
  let k = 0;
  for (let i = 0; i < sizes.length; i++) {
    const d = firstDigit(sizes[i]);
    if (d) {
      c[d]++;
      k++;
    }
  }
  if (k < 100) return NaN;
  let tv = 0;
  for (let d = 1; d <= 9; d++) tv += Math.abs(c[d] / k - BENFORD[d]);
  return tv / 2;
}

/** True when a size has at most 2 significant digits (1, 0.5, 25, 0.012, 1500). */
export function isRoundSize(x: number): boolean {
  if (!(x > 0) || !Number.isFinite(x)) return false;
  const e = Math.floor(Math.log10(x));
  const scaled = x / 10 ** (e - 1); // the two leading digits before the point
  return Math.abs(scaled - Math.round(scaled)) < 1e-6 * Math.max(1, scaled);
}

/** Busiest second ÷ mean prints per active second; NaN under 20 prints. */
export function burstRatio(ts: ArrayLike<number>): number {
  const n = ts.length;
  if (n < 20) return NaN;
  const per = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const s = Math.floor(ts[i] / 1000);
    per.set(s, (per.get(s) ?? 0) + 1);
  }
  let mx = 0;
  for (const v of per.values()) mx = Math.max(mx, v);
  return mx / (n / per.size);
}

// ── Streaming per-bar accumulator ────────────────────────────────────────────

const MAX_PRINTS = 40_000;

/** Collects a bar's prints and turns them into a QfBar when it closes. */
export class QfBarBuilder {
  private readonly signs: number[] = [];
  private readonly prices: number[] = [];
  private readonly signed: number[] = [];
  private readonly sizes: number[] = [];
  private readonly ts: number[] = [];
  private seen = 0;
  private o = NaN;
  private h = -Infinity;
  private l = Infinity;
  private c = NaN;
  private vol = 0;
  private dlt = 0;
  vacuum = NaN;
  bookImb = NaN;

  constructor(readonly start: number) {}

  add(t: Trade): void {
    const s = t.side === 'buy' ? 1 : -1;
    if (this.o !== this.o) this.o = t.price;
    if (t.price > this.h) this.h = t.price;
    if (t.price < this.l) this.l = t.price;
    this.c = t.price;
    this.vol += t.size;
    this.dlt += s * t.size;
    this.seen++;
    // Very busy bars keep an evenly thinned sample of prints for the sequence statistics (totals stay exact).
    if (this.seen > MAX_PRINTS && this.seen % Math.ceil(this.seen / MAX_PRINTS) !== 0) return;
    this.signs.push(s);
    this.prices.push(t.price);
    this.signed.push(s * t.size);
    this.sizes.push(t.size);
    this.ts.push(t.ts);
  }

  get trades(): number {
    return this.seen;
  }

  finish(): QfBar {
    const lam = kyleLambda(this.prices, this.signed);
    const meanSize = this.sizes.length ? this.sizes.reduce((a, b) => a + b, 0) / this.sizes.length : NaN;
    let round = 0;
    for (const z of this.sizes) if (isRoundSize(z)) round++;
    return {
      start: this.start,
      trades: this.seen,
      open: this.o,
      high: this.h,
      low: this.l,
      close: this.c,
      volume: this.vol,
      delta: this.dlt,
      entropy: blockEntropy(this.signs),
      persistence: signPersistence(this.signs),
      runsZ: runsZ(this.signs),
      lambdaBp: this.c > 0 ? ((lam * meanSize) / this.c) * 1e4 : NaN,
      benford: benfordDistance(this.sizes),
      roundShare: this.sizes.length >= 20 ? round / this.sizes.length : NaN,
      burst: burstRatio(this.ts),
      vacuum: this.vacuum,
      bookImb: this.bookImb,
    };
  }
}

/**
 * Top-of-book pressure: microprice (bid·askSize + ask·bidSize) / (bidSize + askSize) — the mid nudged toward the side
 * with LESS size, where the next tick tends to go — its offset from the mid in half-spreads, and top-1 / top-5 size
 * imbalance (+ = more bid size), with the running average over the current bar.
 */
export class BookPressure {
  micro = NaN;
  mid = NaN;
  /** (micro − mid) / half-spread, −1..1. */
  offset = NaN;
  imb1 = NaN;
  imb5 = NaN;
  private sum = 0;
  private n = 0;

  onBook(b: BookSnapshot): void {
    const bid = b.bids[0];
    const ask = b.asks[0];
    if (!bid || !ask || !(ask[0] > bid[0]) || !(bid[1] + ask[1] > 0)) return;
    this.mid = (bid[0] + ask[0]) / 2;
    this.micro = (bid[0] * ask[1] + ask[0] * bid[1]) / (bid[1] + ask[1]);
    this.offset = (this.micro - this.mid) / ((ask[0] - bid[0]) / 2);
    this.imb1 = (bid[1] - ask[1]) / (bid[1] + ask[1]);
    const bd = b.bids.slice(0, 5).reduce((a, x) => a + x[1], 0);
    const ad = b.asks.slice(0, 5).reduce((a, x) => a + x[1], 0);
    this.imb5 = bd + ad > 0 ? (bd - ad) / (bd + ad) : NaN;
    if (this.imb5 === this.imb5) {
      this.sum += this.imb5;
      this.n++;
    }
  }

  /** Average top-5 imbalance since the last call (one bar), then resets. */
  takeBarAverage(): number {
    const v = this.n ? this.sum / this.n : NaN;
    this.sum = 0;
    this.n = 0;
    return v;
  }
}

/** Near-side book depth, bid vs ask, each against its own running average: + = asks thinner than usual. */
export class VacuumMeter {
  private emaBid = NaN;
  private emaAsk = NaN;
  value = NaN;

  constructor(
    private readonly levels = 10,
    private readonly alpha = 0.02,
  ) {}

  onBook(b: BookSnapshot): void {
    const bid = b.bids.slice(0, this.levels).reduce((a, x) => a + x[1], 0);
    const ask = b.asks.slice(0, this.levels).reduce((a, x) => a + x[1], 0);
    if (!(bid > 0) || !(ask > 0)) return;
    this.emaBid = this.emaBid === this.emaBid ? this.emaBid + this.alpha * (bid - this.emaBid) : bid;
    this.emaAsk = this.emaAsk === this.emaAsk ? this.emaAsk + this.alpha * (ask - this.emaAsk) : ask;
    const rb = bid / this.emaBid;
    const ra = ask / this.emaAsk;
    this.value = (rb - ra) / (rb + ra);
  }
}

// ── Across bars ──────────────────────────────────────────────────────────────

/** Mutual information (bits) between two ±1 sequences, and the sign of their association. */
export function signMI(a: ArrayLike<number>, b: ArrayLike<number>): { mi: number; sign: number } {
  const n = Math.min(a.length, b.length);
  if (n < 30) return { mi: NaN, sign: 0 };
  const c = [0, 0, 0, 0];
  for (let i = 0; i < n; i++) c[(a[i] > 0 ? 2 : 0) | (b[i] > 0 ? 1 : 0)]++;
  const pa = [(c[0] + c[1]) / n, (c[2] + c[3]) / n];
  const pb = [(c[0] + c[2]) / n, (c[1] + c[3]) / n];
  let mi = 0;
  for (let i = 0; i < 4; i++) {
    const p = c[i] / n;
    if (p > 0) mi += p * Math.log2(p / (pa[i >> 1] * pb[i & 1]));
  }
  const agree = (c[0] + c[3]) / n;
  return { mi, sign: agree > 0.5 ? 1 : agree < 0.5 ? -1 : 0 };
}

/** Online logistic regression with running standardisation (Welford) and L2; learns one sample at a time. */
export class OnlineLogit {
  private readonly w: Float64Array;
  private readonly mean: Float64Array;
  private readonly m2: Float64Array;
  private n = 0;

  constructor(
    private readonly features = 9,
    private readonly lr = 0.03,
    private readonly l2 = 1e-3,
  ) {
    this.w = new Float64Array(features + 1);
    this.mean = new Float64Array(features);
    this.m2 = new Float64Array(features);
  }

  private std(x: number[]): number[] {
    return x.map((v, i) => {
      const sd = this.n > 1 ? Math.sqrt(this.m2[i] / (this.n - 1)) : 1;
      const z = sd > 0 ? (v - this.mean[i]) / sd : 0;
      return Math.max(-5, Math.min(5, Number.isFinite(z) ? z : 0));
    });
  }

  predict(x: number[]): number {
    const z = this.std(x);
    let s = this.w[this.features];
    for (let i = 0; i < this.features; i++) s += this.w[i] * z[i];
    return 1 / (1 + Math.exp(-s));
  }

  learn(x: number[], y: 0 | 1): void {
    this.n++;
    for (let i = 0; i < this.features; i++) {
      const v = Number.isFinite(x[i]) ? x[i] : this.mean[i];
      const d = v - this.mean[i];
      this.mean[i] += d / this.n;
      this.m2[i] += d * (v - this.mean[i]);
    }
    const z = this.std(x);
    const p = this.predict(x);
    const g = p - y;
    for (let i = 0; i < this.features; i++) this.w[i] -= this.lr * (g * z[i] + this.l2 * this.w[i]);
    this.w[this.features] -= this.lr * g;
  }

  get samples(): number {
    return this.n;
  }
}

/** Feature vector of a bar for Q-Expansion (all known at the bar's close): the tape's activity / liquidity state. */
export function qfExpansionFeatures(b: QfBar, d: Pick<QfDerived, 'vpinPct' | 'efficiency'>, atr: number): number[] {
  const nz = (x: number, alt = 0) => (Number.isFinite(x) ? x : alt);
  const range = atr > 0 ? (b.high - b.low) / atr : 1;
  return [nz(b.lambdaBp), nz(d.vpinPct, 0.5), nz(b.roundShare, 0.5), Math.log(1 + nz(b.burst, 1)), nz(b.benford, 0.1), Math.min(5, Math.abs(nz(d.efficiency))), nz(b.runsZ), nz(b.entropy, 1), Math.log(1 + b.trades), range];
}

/** Feature vector of a bar for Q-Prob (all known at the bar's close). */
export function qfFeatures(b: QfBar, d: Pick<QfDerived, 'vpinPct' | 'efficiency'>, atr: number): number[] {
  const imb = b.volume > 0 ? b.delta / b.volume : 0;
  const ret = atr > 0 ? (b.close - b.open) / atr : 0;
  const nz = (x: number, alt = 0) => (Number.isFinite(x) ? x : alt);
  return [imb, nz(b.persistence) * Math.sign(imb), nz(b.runsZ), nz(b.entropy, 1) - 1, nz(d.vpinPct, 0.5) - 0.5, nz(b.lambdaBp), Math.max(-3, Math.min(3, nz(d.efficiency))), ret, nz(b.vacuum)];
}

/**
 * Derived series over closed bars (oldest → newest), causal: entry i only uses bars ≤ i (Q-Prob learns bar i−1's
 * prediction from bar i's outcome, known at bar i's close). `calls` / `hits` = Q-Prob's out-of-sample calls
 * (|pUp − 0.5| ≥ edge, after 100 learned bars) and how many were right.
 */
export function qfDerive(
  bars: readonly QfBar[],
  opts: { vpinBars?: number; miBars?: number; edge?: number } = {},
): { derived: QfDerived[]; calls: number; hits: number; bigCalls: number; bigHits: number } {
  const vpinBars = opts.vpinBars ?? 50;
  const miBars = opts.miBars ?? 200;
  const edge = opts.edge ?? 0.1;
  const out: QfDerived[] = [];
  const model = new OnlineLogit(9);
  const bigModel = new OnlineLogit(10);
  const vpins: number[] = [];
  const absRets: number[] = [];
  let calls = 0;
  let hits = 0;
  let bigCalls = 0;
  let bigHits = 0;
  let prevBig: number[] | undefined;
  let prevPBig = 0.5;
  let atr = NaN;
  let prevFeat: number[] | undefined;
  let prevP = 0.5;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = i > 0 ? Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)) : b.high - b.low;
    atr = atr === atr ? atr + (tr - atr) / 14 : tr;
    let av = 0;
    let vv = 0;
    for (let j = Math.max(0, i - vpinBars + 1); j <= i; j++) {
      av += Math.abs(bars[j].delta);
      vv += bars[j].volume;
    }
    const vpin = vv > 0 ? av / vv : NaN;
    vpins.push(vpin);
    const hist = vpins.slice(-500).filter((x) => x === x);
    const vpinPct = hist.length && vpin === vpin ? hist.filter((x) => x <= vpin).length / hist.length : NaN;
    const imb = b.volume > 0 ? b.delta / b.volume : 0;
    const efficiency = Math.abs(imb) >= 0.1 && atr > 0 ? (b.close - b.open) / atr / imb : NaN;
    // Flow sign of bar j vs the return sign of bar j + 1, completed pairs only (j + 1 ≤ i).
    const a: number[] = [];
    const r: number[] = [];
    for (let j = Math.max(0, i - miBars); j < i; j++) {
      const fj = bars[j].delta;
      const rj = bars[j + 1].close - bars[j + 1].open;
      if (fj !== 0 && rj !== 0) {
        a.push(Math.sign(fj));
        r.push(Math.sign(rj));
      }
    }
    const { mi, sign } = signMI(a, r);
    if (prevFeat && i > 0 && b.close !== bars[i - 1].close) {
      const up = b.close > bars[i - 1].close ? 1 : 0;
      if (Math.abs(prevP - 0.5) >= edge && model.samples >= 100) {
        calls++;
        if ((prevP > 0.5 ? 1 : 0) === up) hits++;
      }
      model.learn(prevFeat, up);
    }
    // Q-Expansion: was this bar's move bigger than the median of the 200 before it?
    if (i > 0) {
      const ar = Math.abs(b.close / bars[i - 1].close - 1);
      if (prevBig && absRets.length >= 50) {
        const sorted = absRets.slice(-200).sort((x, y) => x - y);
        const big = ar > sorted[Math.floor(sorted.length / 2)] ? 1 : 0;
        if (Math.abs(prevPBig - 0.5) >= edge && bigModel.samples >= 100) {
          bigCalls++;
          if ((prevPBig > 0.5 ? 1 : 0) === big) bigHits++;
        }
        bigModel.learn(prevBig, big);
      }
      absRets.push(ar);
    }
    const feat = qfFeatures(b, { vpinPct, efficiency }, atr);
    const pUp = model.samples >= 100 ? model.predict(feat) : 0.5;
    prevFeat = feat;
    prevP = pUp;
    const bigFeat = qfExpansionFeatures(b, { vpinPct, efficiency }, atr);
    const pBig = bigModel.samples >= 100 ? bigModel.predict(bigFeat) : 0.5;
    prevBig = bigFeat;
    prevPBig = pBig;
    out.push({ vpin, vpinPct, efficiency, mi, miSign: sign, pUp, pBig });
  }
  return { derived: out, calls, hits, bigCalls, bigHits };
}
