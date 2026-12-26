/**
 * Trade simulation shared by the live SetupEngine and the backtester, so a signal's live outcome and its
 * backtested outcome are computed by exactly the same rules:
 *  - entries: market = first price after the trigger close (next bar open in backtests); limit = when a later
 *    price reaches the level (fills at the level, or at the open if the bar gapped through it — the better price);
 *    stop = when a later price reaches the level (fills at the level, or at the open if gapped — the worse price);
 *  - exits: stop when the range touches it (fills at the stop, or at the open if gapped through — worse);
 *    targets when the range touches them (fills at the target);
 *  - WORST CASE inside one bar: if a bar touches both the stop and a target, the stop is assumed first. After a
 *    partial target fill with "breakeven after TP1", if the same bar also reaches the new breakeven stop, the
 *    remainder is assumed stopped at breakeven in that bar too (TP1 → back to entry is the unfavourable order);
 *  - costs (commission + slippage, in ticks, round trip) are subtracted from the result in R.
 */
import { Dir } from './types';

export interface OHLC {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** How a filled setup is managed to exit. */
export interface ExitModel {
  /** Fraction of the position closed at each target (nearest first). Missing entries = 0; leftovers go to the last target hit. */
  fractions: number[];
  /** Move the stop to entry once TP1 fills. */
  breakevenAfterTp1: boolean;
  /** Close at the bar close after this many bars in the trade (0 = off). */
  maxBarsHeld: number;
}

export const DEFAULT_EXIT: ExitModel = { fractions: [0.5, 0.3, 0.2], breakevenAfterTp1: true, maxBarsHeld: 0 };

/** Exit fractions normalised to the number of targets: sums to 1, the remainder rides to the last target. */
export function normFractions(model: ExitModel, nTargets: number): number[] {
  if (nTargets <= 0) return [];
  const out: number[] = [];
  let left = 1;
  for (let i = 0; i < nTargets; i++) {
    const f = i === nTargets - 1 ? left : Math.min(left, Math.max(0, model.fractions[i] ?? 0));
    out.push(f);
    left -= f;
  }
  return out;
}

export interface SimTrade {
  dir: Dir;
  entry: number;
  /** Current stop (moves to breakeven). */
  stop: number;
  initialStop: number;
  targets: number[];
  fractions: number[];
  /** Number of targets filled so far. */
  hits: number;
  /** Position fraction still open (1 → 0). */
  open: number;
  /** Realised R so far on closed fractions (before costs). */
  realizedR: number;
  mfeR: number;
  maeR: number;
  bars: number;
  beMoved: boolean;
  done: boolean;
  exitReason?: 'stop' | 'breakeven' | 'target' | 'time' | 'manual';
  exitPrice?: number;
  /** Final result in R, after costs (set when done). */
  resultR?: number;
  /** Cost in R (round trip). */
  costR: number;
}

export interface StepEvent {
  kind: 'tp' | 'be' | 'stop' | 'time' | 'done';
  index?: number;
  price: number;
}

export function riskPerUnit(entry: number, stop: number): number {
  return Math.abs(entry - stop);
}

export function openTrade(dir: Dir, entry: number, stop: number, targets: number[], model: ExitModel, costPrice = 0): SimTrade {
  const risk = riskPerUnit(entry, stop);
  const fr = normFractions(model, targets.length);
  return {
    dir,
    entry,
    stop,
    initialStop: stop,
    targets: [...targets],
    fractions: fr,
    hits: 0,
    open: 1,
    realizedR: 0,
    mfeR: 0,
    maeR: 0,
    bars: 0,
    beMoved: false,
    done: false,
    costR: risk > 0 ? costPrice / risk : 0,
  };
}

function rAt(tr: SimTrade, price: number): number {
  const risk = riskPerUnit(tr.entry, tr.initialStop);
  if (!(risk > 0)) return 0;
  return ((price - tr.entry) * (tr.dir === 'long' ? 1 : -1)) / risk;
}

function finish(tr: SimTrade, reason: SimTrade['exitReason'], price: number): void {
  if (tr.open > 0) tr.realizedR += tr.open * rAt(tr, price);
  tr.open = 0;
  tr.done = true;
  tr.exitReason = reason;
  tr.exitPrice = price;
  tr.resultR = tr.realizedR - tr.costR;
}

/**
 * Advances an open trade through one bar (or one trade print: o = h = l = c). Returns what happened, in order.
 * `entryBar` = true when a limit/stop order filled inside this bar: the stop still applies (worst case) but targets
 * are only credited from the next bar, since the bar's favourable extreme may have printed before the fill.
 * `print` = true for a single trade print: it moves the trade but is not a bar held (time stop).
 */
export function stepTrade(tr: SimTrade, b: OHLC, model: ExitModel, entryBar = false, print = false): StepEvent[] {
  const ev: StepEvent[] = [];
  if (tr.done) return ev;
  const long = tr.dir === 'long';
  if (!entryBar && !print) tr.bars++;
  // Excursions: MAE is worst case (whole range); on the fill bar MFE only counts the close, because the
  // favourable extreme may have printed before the order filled.
  tr.mfeR = Math.max(tr.mfeR, rAt(tr, entryBar ? b.c : long ? b.h : b.l));
  tr.maeR = Math.min(tr.maeR, rAt(tr, long ? b.l : b.h));

  const stopTouched = (stop: number) => (long ? b.l <= stop : b.h >= stop);
  const stopFill = (stop: number) => (entryBar ? stop : long ? Math.min(b.o, stop) : Math.max(b.o, stop));

  // 1. Stop first (worst case when a target is also inside the bar).
  if (stopTouched(tr.stop)) {
    const px = stopFill(tr.stop);
    const be = tr.beMoved && Math.abs(tr.stop - tr.entry) < 1e-12;
    finish(tr, be ? 'breakeven' : 'stop', px);
    ev.push({ kind: 'stop', price: px }, { kind: 'done', price: px });
    return ev;
  }
  // On the bar a limit/stop order filled, targets are not credited (the high/low may predate the fill).
  if (entryBar) return ev;
  // 2. Targets in order.
  while (tr.hits < tr.targets.length) {
    const tp = tr.targets[tr.hits];
    if (!(long ? b.h >= tp : b.l <= tp)) break;
    const i = tr.hits;
    const f = Math.min(tr.open, tr.fractions[i] ?? 0);
    tr.realizedR += f * rAt(tr, tp);
    tr.open = Math.max(0, tr.open - f);
    tr.hits++;
    ev.push({ kind: 'tp', index: i, price: tp });
    if (tr.open <= 1e-9 || tr.hits >= tr.targets.length) {
      finish(tr, 'target', tp);
      ev.push({ kind: 'done', price: tp });
      return ev;
    }
    if (i === 0 && model.breakevenAfterTp1 && !tr.beMoved) {
      tr.beMoved = true;
      tr.stop = tr.entry;
      ev.push({ kind: 'be', price: tr.entry });
      // Worst case: the same bar came back to the new breakeven stop after TP1.
      if (stopTouched(tr.stop)) {
        finish(tr, 'breakeven', tr.stop);
        ev.push({ kind: 'stop', price: tr.stop }, { kind: 'done', price: tr.stop });
        return ev;
      }
    }
  }
  // 3. Time stop.
  if (!print && model.maxBarsHeld > 0 && tr.bars >= model.maxBarsHeld) {
    finish(tr, 'time', b.c);
    ev.push({ kind: 'time', price: b.c }, { kind: 'done', price: b.c });
  }
  return ev;
}

/** Closes what is left at `price` (manual close / end of data). */
export function closeTrade(tr: SimTrade, price: number, reason: SimTrade['exitReason'] = 'manual'): void {
  if (!tr.done) finish(tr, reason, price);
}

// ── Statistics over a series of R results ───────────────────────────────────

export interface RStats {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  avgR: number;
  /** Expectancy per trade in R = winRate × avgWin − lossRate × avgLoss (equals avgR). */
  expectancyR: number;
  avgWinR: number;
  avgLossR: number;
  /** Gross win R ÷ gross loss R (Infinity with no losses, 0 with no wins). */
  profitFactor: number;
  /** Largest peak-to-trough fall of cumulative R. */
  maxDrawdownR: number;
  /** Mean R ÷ standard deviation of R (per trade, not annualised). */
  sharpeR: number;
  totalR: number;
  avgBarsHeld: number;
}

export function rStats(rs: readonly number[], barsHeld: readonly number[] = []): RStats {
  const n = rs.length;
  let wins = 0;
  let losses = 0;
  let gw = 0;
  let gl = 0;
  let sum = 0;
  let peak = 0;
  let eq = 0;
  let dd = 0;
  for (const r of rs) {
    sum += r;
    if (r > 0) {
      wins++;
      gw += r;
    } else if (r < 0) {
      losses++;
      gl -= r;
    }
    eq += r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  const avg = n ? sum / n : 0;
  let v = 0;
  for (const r of rs) v += (r - avg) ** 2;
  const sd = n > 1 ? Math.sqrt(v / (n - 1)) : 0;
  const avgWin = wins ? gw / wins : 0;
  const avgLoss = losses ? gl / losses : 0;
  const winRate = n ? wins / n : 0;
  return {
    trades: n,
    wins,
    losses,
    winRate,
    avgR: avg,
    expectancyR: winRate * avgWin - (n ? losses / n : 0) * avgLoss,
    avgWinR: avgWin,
    avgLossR: avgLoss,
    profitFactor: gl > 0 ? gw / gl : gw > 0 ? Infinity : 0,
    maxDrawdownR: dd,
    sharpeR: sd > 0 ? avg / sd : 0,
    totalR: sum,
    avgBarsHeld: barsHeld.length ? barsHeld.reduce((a, b) => a + b, 0) / barsHeld.length : 0,
  };
}

/** Cumulative R curve (starts at 0). */
export function equityR(rs: readonly number[]): number[] {
  const out = [0];
  for (const r of rs) out.push(out[out.length - 1] + r);
  return out;
}
