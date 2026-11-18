/**
 * Oliver Velez, "Options Trading The Pristine Way" (Pristine, 2001) — the Pristine Trading Combination and the
 * option to buy for it. Pure math on closed OHLC bars:
 *  - Tools (p9): 20 SMA, Bollinger Bands (20, 2 σ [σ default]), CCI(5) with ±100 (p12).
 *  - Bar count (p17–21): one side rarely wins more than 5 bars in a row — 3, 4 or 5 red bars = buy zone, green = sell
 *    zone; a run well past 5 (QCOM had 8, p41) = a sharper reversal.
 *  - Reversal bar: Changing of the Guard (the first opposite-colour bar after the run, p25–26) or a Bottoming / Topping
 *    Tail (p23–24: wick ≥ 50 % of the range and ≥ 2 × the body, close in the outer half [thresholds: default]).
 *  - The combination (p27–28): the run + the reversal bar + the bar outside / touching the outer band with CCI(5)
 *    beyond ∓100. Worked examples: QCOM call buy (p41), INTC put buy (p46).
 *  - [defaults, the book gives none] entry = a stop just beyond the reversal bar, valid 2 bars; stop = beyond the
 *    setup's extreme − 0.1 ATR; T1 = the 20 SMA, T2 = the opposite band; grade A = with the higher-timeframe 20 / 40
 *    SMA trend (p56), B = against it; + support / resistance within 1 ATR of a prior swing (p41).
 *  - Option (p35–54): bullish → BUY CALLS, bearish → BUY PUTS; ATM (both worked examples), 1–2 strikes ITM = high
 *    delta for the grade-B case; time decay accelerates in the last 15 days (p53) → expiry ≥ the holding period +
 *    15 days and get out ≥ 15 days before expiry; the most you can lose = the premium (p43).
 * Nothing is traded.
 */

export interface PvBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface PvParams {
  maLen: number;
  bbMult: number;
  cciLen: number;
  /** The minimum run of same-colour bars (3 = the book's "3–5"). */
  minRun: number;
  /** Chart bars per higher-timeframe bar for the 20 / 40 SMA trend (5 = daily → weekly). 0 = off. */
  htfMult: number;
  /** Entry stop valid for this many bars after the reversal bar. */
  entryBars: number;
  /** Give up after this many bars in the trade. */
  maxHold: number;
  /** Strike increment (0 = automatic). */
  strikeStep: number;
}
export const PV_DEFAULTS: PvParams = { maLen: 20, bbMult: 2, cciLen: 5, minRun: 3, htfMult: 5, entryBars: 2, maxHold: 20, strikeStep: 0 };

export interface PvSignal {
  /** The reversal-bar index. */
  i: number;
  dir: 1 | -1;
  /** Bars in the run before the reversal bar. */
  run: number;
  trigger: 'COG' | 'BT' | 'TT' | 'COG+BT' | 'COG+TT';
  grade: 'A' | 'B';
  support: boolean;
  cci: number;
  entry: number;
  stop: number;
  t1: number;
  t2: number;
  /** The fill bar, or undefined while waiting / cancelled. */
  fillI?: number;
  cancelled?: boolean;
  outcome?: { exitI: number; how: 't1' | 't2' | 'stop' | 'time'; r: number };
}

export interface PvResult {
  sma: number[];
  upper: number[];
  lower: number[];
  cci: number[];
  /** Higher-timeframe 20 / 40 trend per bar: 1 up, −1 down, 0 mixed. */
  regime: number[];
  signals: PvSignal[];
}

export function pvSma(src: readonly number[], n: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < src.length; i++) {
    s += src[i];
    if (i >= n) s -= src[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}

/** CCI(n) on the typical price (mean deviation, 0.015 constant). */
export function pvCci(bars: readonly PvBar[], n: number): number[] {
  const tp = bars.map((b) => (b.h + b.l + b.c) / 3);
  const ma = pvSma(tp, n);
  return tp.map((x, i) => {
    if (i < n - 1) return NaN;
    let md = 0;
    for (let j = i - n + 1; j <= i; j++) md += Math.abs(tp[j] - ma[i]);
    md /= n;
    return md > 0 ? (x - ma[i]) / (0.015 * md) : 0;
  });
}

function atrOf(bars: readonly PvBar[], n: number): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  let a = NaN, sum = 0;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
    if (i <= n) {
      sum += tr;
      if (i === n) a = sum / n;
    } else a = (a * (n - 1) + tr) / n;
    if (i >= n) out[i] = a;
  }
  return out;
}

/** Bottoming tail (dir 1) / topping tail (dir −1) [thresholds: default]. */
export function pvTail(b: PvBar, dir: 1 | -1): boolean {
  const r = b.h - b.l;
  if (!(r > 0)) return false;
  const body = Math.abs(b.c - b.o);
  const wick = dir === 1 ? Math.min(b.o, b.c) - b.l : b.h - Math.max(b.o, b.c);
  const closeOuter = dir === 1 ? b.c >= b.l + r / 2 : b.c <= b.h - r / 2;
  return wick >= 0.5 * r && wick >= 2 * body && closeOuter;
}

/** 1 = the higher-timeframe 20 & 40 SMAs both rising with the close above both; −1 = the mirror; 0 otherwise. */
function htfRegime(bars: readonly PvBar[], mult: number): number[] {
  const out = new Array<number>(bars.length).fill(0);
  if (!(mult > 1)) return out;
  const closes: number[] = [];
  const endIdx: number[] = [];
  for (let i = mult - 1; i < bars.length; i += mult) {
    closes.push(bars[i].c);
    endIdx.push(i);
  }
  const s20 = pvSma(closes, 20), s40 = pvSma(closes, 40);
  let k = -1;
  for (let i = 0; i < bars.length; i++) {
    while (k + 1 < endIdx.length && endIdx[k + 1] <= i) k++;
    if (k < 1 || !Number.isFinite(s40[k]) || !Number.isFinite(s40[k - 1])) continue;
    const up = s20[k] > s20[k - 1] && s40[k] > s40[k - 1] && closes[k] > s20[k] && closes[k] > s40[k];
    const dn = s20[k] < s20[k - 1] && s40[k] < s40[k - 1] && closes[k] < s20[k] && closes[k] < s40[k];
    out[i] = up ? 1 : dn ? -1 : 0;
  }
  return out;
}

/** Signals with their simulated outcome (closed bars only; a bar that hits both the stop and a target counts as the stop). */
export function runPristine(bars: readonly PvBar[], params: Partial<PvParams> = {}): PvResult {
  const P = { ...PV_DEFAULTS, ...params };
  const n = bars.length;
  const closes = bars.map((b) => b.c);
  const sma = pvSma(closes, P.maLen);
  const upper = new Array<number>(n).fill(NaN), lower = new Array<number>(n).fill(NaN);
  for (let i = P.maLen - 1; i < n; i++) {
    let v = 0;
    for (let j = i - P.maLen + 1; j <= i; j++) v += (closes[j] - sma[i]) ** 2;
    const sd = Math.sqrt(v / P.maLen);
    upper[i] = sma[i] + P.bbMult * sd;
    lower[i] = sma[i] - P.bbMult * sd;
  }
  const cci = pvCci(bars, P.cciLen);
  const atr = atrOf(bars, 14);
  const regime = htfRegime(bars, P.htfMult);
  const color = (b: PvBar) => (b.c > b.o ? 1 : b.c < b.o ? -1 : 0);
  const signals: PvSignal[] = [];
  let busyUntil = -1;

  for (let i = Math.max(P.maLen, 15); i < n; i++) {
    if (i <= busyUntil) continue;
    const b = bars[i];
    for (const dir of [1, -1] as const) {
      // The run: consecutive bars of the losing colour (red before a buy) ending at i − 1.
      let run = 0;
      for (let j = i - 1; j >= 0 && color(bars[j]) === -dir; j--) run++;
      const tail = pvTail(b, dir);
      const cog = color(b) === dir;
      if (run < P.minRun || !(cog || tail)) continue;
      // Location: a bar of the run or the reversal bar at / beyond the outer band, CCI(5) beyond ∓100.
      let atBand = false;
      for (let j = i - run; j <= i; j++) if (dir === 1 ? bars[j].l <= lower[j] : bars[j].h >= upper[j]) atBand = true;
      const cciX = dir === 1 ? Math.min(cci[i], cci[i - 1]) : Math.max(cci[i], cci[i - 1]);
      if (!atBand || !(dir === 1 ? cciX <= -100 : cciX >= 100)) continue;
      const a = atr[i] > 0 ? atr[i] : b.h - b.l;
      let ext = dir === 1 ? Infinity : -Infinity;
      for (let j = i - run; j <= i; j++) ext = dir === 1 ? Math.min(ext, bars[j].l) : Math.max(ext, bars[j].h);
      const entry = dir === 1 ? b.h : b.l;
      const stop = ext - dir * 0.1 * a;
      // Support / resistance: a prior swing extreme (up to 120 bars back) within 1 ATR of the setup's extreme.
      let support = false;
      for (let j = Math.max(2, i - 120); j < i - run - 2; j++) {
        const piv =
          dir === 1
            ? bars[j].l < bars[j - 1].l && bars[j].l < bars[j - 2].l && bars[j].l <= bars[j + 1].l && bars[j].l <= bars[j + 2].l
            : bars[j].h > bars[j - 1].h && bars[j].h > bars[j - 2].h && bars[j].h >= bars[j + 1].h && bars[j].h >= bars[j + 2].h;
        if (piv && Math.abs((dir === 1 ? bars[j].l : bars[j].h) - ext) <= a) support = true;
      }
      const risk0 = Math.abs(entry - stop);
      const t1 = (sma[i] - entry) * dir > 0 ? sma[i] : entry + dir * risk0;
      let t2 = ((dir === 1 ? upper[i] : lower[i]) - entry) * dir > 0 ? (dir === 1 ? upper[i] : lower[i]) : entry + dir * 2 * risk0;
      if ((t2 - t1) * dir < 0) t2 = t1;
      const sig: PvSignal = { i, dir, run, trigger: cog && tail ? (dir === 1 ? 'COG+BT' : 'COG+TT') : cog ? 'COG' : dir === 1 ? 'BT' : 'TT', grade: regime[i] === dir ? 'A' : 'B', support, cci: cciX, entry, stop, t1, t2 };
      // Fill: a stop entry beyond the reversal bar within entryBars bars; a stop hit first cancels it.
      for (let j = i + 1; j <= Math.min(n - 1, i + P.entryBars); j++) {
        const bj = bars[j];
        if (dir === 1 ? bj.h > entry : bj.l < entry) {
          sig.fillI = j;
          sig.entry = dir === 1 ? Math.max(bj.o, entry) : Math.min(bj.o, entry);
          break;
        }
        if (dir === 1 ? bj.l <= stop : bj.h >= stop) {
          sig.cancelled = true;
          break;
        }
      }
      if (sig.fillI === undefined && i + P.entryBars <= n - 1) sig.cancelled = true;
      if (sig.fillI !== undefined) {
        const risk = Math.abs(sig.entry - sig.stop) || 1e-9;
        for (let j = sig.fillI; j < n; j++) {
          const bj = bars[j];
          const hitS = dir === 1 ? bj.l <= sig.stop : bj.h >= sig.stop;
          const hitT2 = dir === 1 ? bj.h >= sig.t2 : bj.l <= sig.t2;
          const hitT1 = dir === 1 ? bj.h >= sig.t1 : bj.l <= sig.t1;
          if (hitS) sig.outcome = { exitI: j, how: 'stop', r: -1 };
          else if (hitT2) sig.outcome = { exitI: j, how: 't2', r: ((sig.t2 - sig.entry) * dir) / risk };
          else if (hitT1) sig.outcome = { exitI: j, how: 't1', r: ((sig.t1 - sig.entry) * dir) / risk };
          else if (j - sig.fillI >= P.maxHold) sig.outcome = { exitI: j, how: 'time', r: ((bj.c - sig.entry) * dir) / risk };
          if (sig.outcome) break;
        }
      }
      signals.push(sig);
      busyUntil = sig.outcome ? sig.outcome.exitI : sig.cancelled ? i : n;
      break;
    }
  }
  return { sma, upper, lower, cci, regime, signals };
}

/** Trading style and holding period from the chart timeframe (p5–7). */
export function pvStyle(tfMs: number): { name: string; hold: string; holdDays: number; minDte: number } {
  const m = tfMs / 60_000;
  if (m >= 7 * 1440) return { name: 'Core (wealth, weekly)', hold: 'weeks–months', holdDays: 60, minDte: 90 };
  if (m >= 1440) return { name: 'Swing (wealth, daily)', hold: 'days–weeks', holdDays: 15, minDte: 30 };
  if (m >= 30) return { name: 'Guerrilla (income, 30–60 min)', hold: 'hours–days', holdDays: 3, minDte: 21 };
  return { name: 'Micro (income, 5–15 min)', hold: 'minutes–hours', holdDays: 1, minDte: 21 };
}

function niceStep(price: number): number {
  if (!(price > 0)) return 1;
  const raw = price * 0.005;
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / e;
  return Number(((m < 1.75 ? 1 : m < 3.75 ? 2.5 : m < 7.5 ? 5 : 10) * e).toPrecision(6));
}

/** The option plan for a signal: buy calls / puts, the strike, the expiry and the exits. */
export function pvOptionPlan(s: PvSignal, tfMs: number, strikeStep: number): { title: string; lines: string[] } {
  const k = s.dir === 1 ? 'CALLS' : 'PUTS';
  const st = pvStyle(tfMs);
  const step = strikeStep > 0 ? strikeStep : niceStep(s.entry);
  const atm = Math.round(s.entry / step) * step;
  const itm = atm - s.dir * step * 2;
  const dte = Math.max(st.minDte, st.holdDays + 15);
  const f = (x: number) => (Math.abs(x) >= 1000 ? x.toFixed(2) : Math.abs(x) >= 10 ? x.toFixed(3) : Number(x.toPrecision(6)).toString());
  return {
    title: `BUY ${k} · grade ${s.grade}${s.run > 5 ? ' · extended run' : ''}${s.support ? ` · at ${s.dir === 1 ? 'support' : 'resistance'}` : ''}`,
    lines: [
      s.grade === 'A' ? `Strike: ATM ${f(atm)} (≈ 0.50 delta)` : `Strike: 1–2 strikes ITM ${f(itm)} (high delta — against the higher-timeframe trend) or ATM ${f(atm)}`,
      `Expiry: ≥ ${dte} days (${st.name}: holding ${st.hold}, + 15 days to be out before the last-15-day decay)`,
      `Underlying: enter ${s.dir === 1 ? 'above' : 'below'} ${f(s.entry)} · stop ${f(s.stop)} · T1 ${f(s.t1)} (20 SMA) · T2 ${f(s.t2)} (${s.dir === 1 ? 'upper' : 'lower'} band)`,
      `Breakeven at expiry: strike ${s.dir === 1 ? '+' : '−'} premium · most you can lose = the premium paid`,
      'Exit the option at T1 / T2 or the underlying stop — and no later than 15 days before expiry',
    ],
  };
}
