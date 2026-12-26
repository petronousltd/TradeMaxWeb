/**
 * Engulfing Bar Play — quadrant manipulation entry (Omar Agag @OmarAgag6, 4 slides; Pack 15).
 *  1. Rules (bearish, the slides' case), on the closed bar vs the prior bar:
 *     (1) take out the prior candle's high: high > high[1];
 *     (2) MUST close below the prior candle's open: close < open[1]; the engulfing bar (EB) is a down candle.
 *     On by default, the user's rule "the body and wick of the second candle must cover the previous candle":
 *     `strictEngulf` (wick over the prior wick: high > high[1] AND low < low[1]; body over the prior body: open ≥ the
 *     prior body's top, close < its bottom). Off = the pack's 2 rules only. Also on by default, as drawn on all 4
 *     slides: `closeZone` 0.25 — the EB closes in its bottom quadrant, so the next candle opens below the 0.25–0.5 band
 *     and has to manipulate UP into it (1 = off).
 *     Bullish mirrors it [INFERRED]: low < low[1], close > open[1], an up candle.
 *  2. Quadrants: a Fib on the EB wick to wick in 4 equal parts. Levels are measured from the target side, so for a
 *     bearish EB 0 = its low and 1 = its high; for a bullish EB 0 = its high and 1 = its low (the same band read from
 *     the top).
 *  3. Manipulation: the next candle is expected to retrace into 0.25–0.5 before the expansion beyond 0.
 *  4. Trade: enter in the band (limit at 0.25 by default; 0.5, both halves or the 0.375 midpoint), target the EB's
 *     low (bullish: high) = level 0. The stop is not on the slides [INFERRED]: above 0.75 (default), above the EB high,
 *     or an ATR multiple.
 * Tracking: the limit lives only for the next `validity` candles (default 1). Before a fill it is cancelled when price
 * reaches the target first, a candle closes beyond 0.75, or a candle opens already at / beyond the entry (a gap into the
 * band is not a manipulation into it). Inside one bar the order of events follows the bar's likely
 * path (red O → H → L → C, green O → L → H → C): the pack's acceptance test "trades to 103 then 95 → filled at 100, TP
 * at 96" is a red next candle, fill then target; a green next candle that drops to the target before retracing is a
 * cancel, not a win. Entry and stop crossed on the same leg is a loss (conservative). Every setup also records how deep the next candle(s) retraced and
 * whether the next candle expanded beyond 0, to check the "we can predict" claim.
 * Non-repainting: an EB is known on its own close; everything after uses later bars only.
 */
import type { AlcBar } from './alchemist';
import { autoPip, priceDecimals } from './sniperDemand';

export type EbSide = 'both' | 'bear' | 'bull';
/** q25 = limit at 0.25 (default) · q50 = limit at 0.5 · scale = half at 0.25, half at 0.5 · mid = the 0.375 midpoint. */
export type EbEntryMode = 'q25' | 'q50' | 'scale' | 'mid';
/** q75 = beyond 0.75 (tight, default) · q100 = beyond the EB high (bullish: low) · atr = entry ± ATR(14) × k. */
export type EbStopMode = 'q75' | 'q100' | 'atr';
/** q0 = the EB low (bullish: high), as on the slides · ext25 / ext50 = 0.25 / 0.5 of the range beyond it. */
export type EbTargetMode = 'q0' | 'ext25' | 'ext50';

export interface EngulfParams {
  side: EbSide;
  /** The prior candle must be the opposite colour (bullish before a bearish EB). Off on the slides. */
  priorOpposite: boolean;
  /** Minimum EB range in ATR(14); 0 = off. */
  minRangeAtr: number;
  /** Minimum body as % of the range; 0 = off. */
  minBodyPct: number;
  /**
   * The EB must close within this fraction of its range from level 0 (bearish: near its low), as drawn on the slides.
   * Default 0.25: the close sits below the 0.25 entry, so the next candle (which opens at that close) has to retrace
   * up into the band — the "manipulation". An EB closing higher lets the next candle open already inside the band.
   * 1 = off.
   */
  closeZone: number;
  /**
   * The user's rule (on by default; not in the pack's text): the EB's wick AND body must cover the prior candle — it
   * also takes out the prior low, and its body covers the prior body. Off = the pack's 2 rules only.
   */
  strictEngulf: boolean;
  /** The EB high (bullish: low) must be the extreme of the last `swingBars` bars. */
  swingOnly: boolean;
  swingBars: number;
  entryMode: EbEntryMode;
  stopMode: EbStopMode;
  /** Extra stop distance as % of the EB range. */
  stopBufPct: number;
  /** ATR multiple for stopMode 'atr'. */
  stopAtr: number;
  targetMode: EbTargetMode;
  /** Candles the limit stays live ("the next candle" = 1). */
  validity: number;
  /** Cancel a pending limit when a candle closes beyond 0.75 (structure failed). */
  cancelBeyond75: boolean;
  /** Setups with a smaller reward : risk are not traded (still counted for the prediction stats); 0 = off. */
  minRR: number;
  /** Bars a filled trade may stay open. */
  maxHold: number;
  /** Price step for display; 0 = from the price. */
  pip: number;
}

export const ENGULF_DEFAULTS: EngulfParams = {
  side: 'both',
  priorOpposite: false,
  minRangeAtr: 0,
  minBodyPct: 0,
  closeZone: 0.25,
  strictEngulf: true,
  swingOnly: false,
  swingBars: 5,
  entryMode: 'q25',
  stopMode: 'q75',
  stopBufPct: 0,
  stopAtr: 1,
  targetMode: 'q0',
  validity: 1,
  cancelBeyond75: true,
  minRR: 0,
  maxHold: 30,
  pip: 0,
};

/** The quadrant fractions, from the target side: 0, 0.25, 0.5, 0.75, 1. */
export const EB_QUADS = [0, 0.25, 0.5, 0.75, 1] as const;

export type EngulfStatus = 'pending' | 'open' | 'win' | 'loss' | 'timeout' | 'expired' | 'cancelled' | 'skipped';

export interface EngulfSetup {
  /** −1 = bearish EB (short), 1 = bullish EB (long). */
  dir: 1 | -1;
  /** Bar index of the engulfing bar. */
  i: number;
  hi: number;
  lo: number;
  range: number;
  /** Prices of the quadrant levels 0, 0.25, 0.5, 0.75, 1 (from the target side). */
  levels: [number, number, number, number, number];
  /** The limit legs (one, or two for scale-in). */
  legs: number[];
  /** Planned (average) entry. */
  entry: number;
  stop: number;
  target: number;
  rr: number;
  status: EngulfStatus;
  legsFilled: number;
  iFill?: number;
  iExit?: number;
  exit?: number;
  r?: number;
  /** Deepest retrace into the quadrants during the validity window, as a fraction from the target side (≥ 0). */
  deepest: number;
  /** The same for the next candle alone. */
  deepestNext: number;
  /** The next candle traded beyond level 0 (the expansion). Undefined while there is no next candle. */
  nextExpanded?: boolean;
  /** The validity window has fully closed (prediction stats count only these). */
  complete: boolean;
}

export interface EngulfSideStats {
  setups: number;
  /** % of completed setups whose window retraced to 0.25 / 0.5 / 0.75 / 1 (beyond the EB extreme). */
  reach25Pct: number;
  reach50Pct: number;
  reach75Pct: number;
  reach100Pct: number;
  /** % of completed setups where the next candle manipulated into 0.25–0.75 and then expanded beyond 0. */
  playedPct: number;
  trades: number;
  wins: number;
  winRate: number;
  avgR: number;
  totalR: number;
}

export interface EngulfStats extends EngulfSideStats {
  /** Setups traded (not skipped by the RR filter). */
  traded: number;
  filled: number;
  filledPct: number;
  /** % of finished filled trades that reached the target. */
  tpAfterFillPct: number;
  skippedRR: number;
  bear: EngulfSideStats;
  bull: EngulfSideStats;
}

export interface EngulfResult {
  setups: EngulfSetup[];
  stats: EngulfStats;
  pip: number;
}

/** The level label a retrace fraction reached: none, 0.25, 0.5, 0.75 or 1. */
export function ebDepthLabel(f: number): string {
  return f >= 1 ? '1' : f >= 0.75 ? '0.75' : f >= 0.5 ? '0.5' : f >= 0.25 ? '0.25' : 'none';
}

/**
 * Is bar `i` an engulfing bar? −1 bearish, 1 bullish, 0 none.
 * The pack's 2 rules: a bearish EB is a down candle that takes out the prior high and closes below the prior open
 * (bullish mirrored: an up candle below the prior low, closing above the prior open).
 * `strict` (not in the pack) also requires a true engulf: wick over the prior wick (higher high AND lower low) and body
 * over the prior body (opens at / beyond the prior body's top, closes beyond its bottom).
 */
export function engulfDir(b: readonly AlcBar[], i: number, strict = false): 1 | -1 | 0 {
  if (i < 1) return 0;
  const x = b[i];
  const p = b[i - 1];
  const pTop = Math.max(p.o, p.c);
  const pBot = Math.min(p.o, p.c);
  if (x.c < x.o && x.h > p.h && x.c < p.o && (!strict || (x.l < p.l && x.o >= pTop && x.c < pBot))) return -1;
  if (x.c > x.o && x.l < p.l && x.c > p.o && (!strict || (x.h > p.h && x.o <= pBot && x.c > pTop))) return 1;
  return 0;
}

function atr14(b: readonly AlcBar[]): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let a = NaN;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    a = Number.isNaN(a) ? tr : (a * 13 + tr) / 14;
    if (i >= 14) out[i] = a;
  }
  return out;
}

const pct = (a: number, b: number) => (b ? (a / b) * 100 : 0);

function sideStats(setups: readonly EngulfSetup[]): EngulfSideStats {
  const done = setups.filter((s) => s.complete);
  const reach = (f: number) => pct(done.filter((s) => s.deepest >= f - 1e-12).length, done.length);
  const played = done.filter((s) => s.deepestNext >= 0.25 - 1e-12 && s.deepestNext < 0.75 && s.nextExpanded).length;
  const closed = setups.filter((s) => s.r !== undefined);
  const wins = closed.filter((s) => s.status === 'win').length;
  const totalR = closed.reduce((a, s) => a + s.r!, 0);
  return {
    setups: setups.length,
    reach25Pct: reach(0.25),
    reach50Pct: reach(0.5),
    reach75Pct: reach(0.75),
    reach100Pct: reach(1),
    playedPct: pct(played, done.length),
    trades: closed.length,
    wins,
    winRate: pct(wins, closed.length),
    avgR: closed.length ? totalR / closed.length : 0,
    totalR,
  };
}

/** Runs the method on closed bars (oldest first). */
export function runEngulf(bars: readonly AlcBar[], params: Partial<EngulfParams> = {}): EngulfResult {
  const P: EngulfParams = { ...ENGULF_DEFAULTS, ...params };
  const n = bars.length;
  const pip = P.pip > 0 ? P.pip : autoPip(bars[n - 1]?.c ?? NaN);
  const atr = atr14(bars);
  const setups: EngulfSetup[] = [];
  const validity = Math.max(1, Math.floor(P.validity));

  for (let i = 1; i < n; i++) {
    const dir = engulfDir(bars, i, P.strictEngulf);
    if (!dir) continue;
    if (P.side === 'bear' && dir !== -1) continue;
    if (P.side === 'bull' && dir !== 1) continue;
    const x = bars[i];
    const p = bars[i - 1];
    const range = x.h - x.l;
    if (!(range > 0)) continue;
    if (P.priorOpposite && !(dir === -1 ? p.c > p.o : p.c < p.o)) continue;
    if (P.minRangeAtr > 0 && !(range >= P.minRangeAtr * atr[i])) continue;
    if (P.minBodyPct > 0 && (Math.abs(x.c - x.o) / range) * 100 < P.minBodyPct) continue;
    if (P.closeZone < 1 && (dir === -1 ? x.c - x.l : x.h - x.c) / range > P.closeZone + 1e-12) continue;
    if (P.swingOnly) {
      let ext = true;
      for (let j = Math.max(0, i - Math.max(1, P.swingBars)); j < i && ext; j++) ext = dir === -1 ? bars[j].h < x.h : bars[j].l > x.l;
      if (!ext) continue;
    }
    // Level f from the target side: bearish low + f·R, bullish high − f·R.
    const anchor = dir === -1 ? x.l : x.h;
    const lv = (f: number) => anchor - dir * f * range;
    const levels = EB_QUADS.map(lv) as EngulfSetup['levels'];
    const legs = P.entryMode === 'q50' ? [lv(0.5)] : P.entryMode === 'scale' ? [lv(0.25), lv(0.5)] : P.entryMode === 'mid' ? [lv(0.375)] : [lv(0.25)];
    const entry = legs.reduce((a, v) => a + v, 0) / legs.length;
    const buf = (P.stopBufPct / 100) * range;
    const stop = P.stopMode === 'q100' ? lv(1) - dir * buf : P.stopMode === 'atr' ? entry - dir * (P.stopAtr * (atr[i] > 0 ? atr[i] : range) + buf) : lv(0.75) - dir * buf;
    const target = lv(P.targetMode === 'ext25' ? -0.25 : P.targetMode === 'ext50' ? -0.5 : 0);
    const risk = dir * (entry - stop);
    const rr = risk > 0 ? (dir * (target - entry)) / risk : 0;
    const s: EngulfSetup = { dir, i, hi: x.h, lo: x.l, range, levels, legs, entry, stop, target, rr, status: 'pending', legsFilled: 0, deepest: 0, deepestNext: 0, complete: i + validity <= n - 1 };
    // Prediction: how deep the next candle(s) retraced, and whether the next candle expanded beyond 0.
    for (let j = i + 1; j <= Math.min(n - 1, i + validity); j++) {
      const f = Math.max(0, (dir === -1 ? bars[j].h - x.l : x.h - bars[j].l) / range);
      s.deepest = Math.max(s.deepest, f);
      if (j === i + 1) {
        s.deepestNext = f;
        s.nextExpanded = dir === -1 ? bars[j].l < x.l : bars[j].h > x.h;
      }
    }
    if (!(risk > 0) || !(rr > 0) || (P.minRR > 0 && rr < P.minRR - 1e-9)) {
      s.status = 'skipped';
      setups.push(s);
      continue;
    }
    track(s, bars, validity, P);
    setups.push(s);
  }

  const traded = setups.filter((s) => s.status !== 'skipped');
  const filled = traded.filter((s) => s.iFill !== undefined);
  const finished = filled.filter((s) => s.status !== 'open');
  const stats: EngulfStats = {
    ...sideStats(setups),
    traded: traded.length,
    filled: filled.length,
    filledPct: pct(filled.length, traded.length),
    tpAfterFillPct: pct(finished.filter((s) => s.status === 'win').length, finished.length),
    skippedRR: setups.length - traded.length,
    bear: sideStats(setups.filter((s) => s.dir === -1)),
    bull: sideStats(setups.filter((s) => s.dir === 1)),
  };
  return { setups, stats, pip };
}

function track(s: EngulfSetup, bars: readonly AlcBar[], validity: number, P: EngulfParams): void {
  const n = bars.length;
  const dir = s.dir;
  const w = 1 / s.legs.length;
  const risk = dir * (s.entry - s.stop);
  const endWin = s.i + validity;
  const q75 = s.levels[3];
  const close = (j: number, px: number, status: EngulfStatus) => {
    let pnl = 0;
    for (let k = 0; k < s.legsFilled; k++) pnl += w * dir * (px - s.legs[k]);
    s.status = status;
    s.iExit = j;
    s.exit = px;
    s.r = pnl / risk;
  };
  for (let j = s.i + 1; j < n; j++) {
    const x = bars[j];
    const inWin = j <= endWin;
    // A candle that opens already at / beyond the entry has not manipulated into the band (a gap): no trade.
    if (s.status === 'pending' && !s.legsFilled && inWin && (dir === -1 ? x.o >= s.legs[0] : x.o <= s.legs[0])) {
      s.status = 'cancelled';
      s.iExit = j;
      return;
    }
    // Opened beyond the stop / target (gap): out at the open (a target pays its own price).
    if (s.status === 'open' && dir * (x.o - s.stop) <= 0) return close(j, x.o, 'loss');
    if (s.status === 'open' && dir * (x.o - s.target) >= 0) return close(j, s.target, 'win');
    // Walk the bar's likely path (green O→L→H→C, red O→H→L→C) and handle fills / stop / target in the order price
    // meets them, so a candle that expands to the target first and retraces later is not scored as a fill-then-win.
    const path = ohlcPath(x);
    walk: for (let k = 0; k < 3; k++) {
      const a = path[k];
      const b = path[k + 1];
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const ev: Array<{ p: number; t: 'leg' | 'stop' | 'target' }> = [];
      if (inWin) for (let m = s.legsFilled; m < s.legs.length; m++) if (s.legs[m] >= lo && s.legs[m] <= hi) ev.push({ p: s.legs[m], t: 'leg' });
      if (s.stop >= lo && s.stop <= hi) ev.push({ p: s.stop, t: 'stop' });
      if (s.target >= lo && s.target <= hi) ev.push({ p: s.target, t: 'target' });
      // Pack: cancel if, before filling, price trades to L0 (also when the target is an extension beyond it).
      if (s.status === 'pending' && s.levels[0] !== s.target && s.levels[0] >= lo && s.levels[0] <= hi) ev.push({ p: s.levels[0], t: 'target' });
      ev.sort((u, v) => Math.abs(u.p - a) - Math.abs(v.p - a));
      for (const e of ev) {
        if (e.t === 'leg') {
          if (s.legs[s.legsFilled] !== e.p) continue;
          s.legsFilled++;
          if (s.status === 'pending') {
            s.status = 'open';
            s.iFill = j;
          }
        } else if (s.status === 'open') {
          if (e.t === 'target' && e.p !== s.target) continue;
          close(j, e.t === 'stop' ? s.stop : s.target, e.t === 'stop' ? 'loss' : 'win');
          break walk;
        } else if (e.t === 'target') {
          // Reached level 0 before any fill: no manipulation, the play is gone.
          s.status = 'cancelled';
          s.iExit = j;
          return;
        }
      }
    }
    // Pack §9: a bar that fills the entry and also touches the stop counts as SL (conservative).
    if (s.iFill === j && (s.status === 'win' || s.status === 'open') && (dir === -1 ? x.h >= s.stop : x.l <= s.stop)) close(j, s.stop, 'loss');
    if (s.status !== 'open' && s.status !== 'pending') return;
    if (s.status === 'pending') {
      if (P.cancelBeyond75 && (dir === -1 ? x.c > q75 : x.c < q75)) {
        s.status = 'cancelled';
        s.iExit = j;
        return;
      }
      if (j >= endWin) {
        s.status = 'expired';
        s.iExit = j;
        return;
      }
      continue;
    }
    if (j - s.iFill! >= P.maxHold) return close(j, x.c, 'timeout');
  }
}

/** The bar's likely intrabar path: green O → L → H → C, red O → H → L → C; a doji visits the nearer extreme first. */
export function ohlcPath(x: AlcBar): [number, number, number, number] {
  const upFirst = x.c < x.o || (x.c === x.o && x.h - x.o <= x.o - x.l);
  return upFirst ? [x.o, x.h, x.l, x.c] : [x.o, x.l, x.h, x.c];
}

export type EngulfEvent = 'EB_BEAR' | 'EB_BULL' | 'ENTER_BAND' | 'FILLED' | 'TP' | 'SL' | 'EXPIRED';

/** The event a setup's current state stands for (undefined for skipped / timeout). */
export function engulfEventOf(s: EngulfSetup): EngulfEvent | undefined {
  if (s.status === 'pending') return s.deepest >= 0.25 ? 'ENTER_BAND' : s.dir === -1 ? 'EB_BEAR' : 'EB_BULL';
  if (s.status === 'open') return 'FILLED';
  if (s.status === 'win') return 'TP';
  if (s.status === 'loss') return 'SL';
  if (s.status === 'expired' || s.status === 'cancelled') return 'EXPIRED';
  return undefined;
}

/** The webhook / MT5-bridge alert payload with all 5 levels (q075 / q05 / q025 counted from the target side). */
export function engulfAlertJson(event: EngulfEvent, s: EngulfSetup, pip: number, ticker: string, tf: string): string {
  const d = priceDecimals(pip);
  const r = (v: number) => Number(v.toFixed(d));
  return JSON.stringify({
    event,
    dir: s.dir === 1 ? 'BUY' : 'SELL',
    high: r(s.hi),
    q075: r(s.levels[3]),
    q05: r(s.levels[2]),
    q025: r(s.levels[1]),
    low: r(s.lo),
    entry: r(s.entry),
    sl: r(s.stop),
    tp: r(s.target),
    rr: Number(s.rr.toFixed(2)),
    ticker,
    tf,
  });
}
