/**
 * Reversal Confirm (gap + retest) — a copy of the Session Gap logic (marketplaceSuite.sessionGaps, left unchanged)
 * extended into a reversal signal. Nothing can say a market is "100%" reversing; this fires only when every check
 * agrees, and its tested record is in the doc text (docs/research/Reversal_Backtest_Deriv.html).
 *
 * Reversal (backtested on 24 Deriv symbols × 5m / 15m / 1h, the "signal + failed retest" version):
 *   1. trend — the extreme of the last `look` candles is within the last `recent`, after a move of ≥ trendAtr ATR;
 *   2. exhaustion — RSI(14) ≥ ob at a top / ≤ os at a bottom within 3 candles of the extreme;
 *   3. structure break — a close through the last swing on the other side (swings confirmed by `piv` candles);
 *   4. momentum — MACD(12,26,9) histogram on the new side;
 *   5. failed retest — within `win` candles price returns to the broken swing (±0.25 ATR) and that candle closes back
 *      on the reversal side (cancelled if the old extreme is taken out first). Signal on that candle's close.
 *   Stop beyond the retest candle (+0.1 ATR); target = 2R from the signal close.
 * Session gap (the copied part): when the market was closed (time jump > 3 candles, e.g. a forex weekend) and reopens
 * ≥ gapAtr ATR away, the prior close is drawn until filled; a reversal TOWARD that unfilled close is marked "gap fade".
 * Synthetic indices never close, so they never gap — the retest reversal still works there.
 * Every value at bar i uses only bars ≤ i.
 */
import { IndicatorDef, Inputs, Ohlcv, registerIndicators, SeriesOut } from './library';

const NaNs = (n: number) => new Array<number>(n).fill(NaN);
const N = (p: Inputs, k: string) => Number(p[k]);

function ema(a: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const o = new Array<number>(a.length);
  let e = a[0];
  for (let i = 0; i < a.length; i++) {
    e = i ? a[i] * k + e * (1 - k) : a[0];
    o[i] = e;
  }
  return o;
}

function wilderAtr(d: Ohlcv, n: number): number[] {
  const o = NaNs(d.close.length);
  let s = 0;
  for (let i = 1; i < d.close.length; i++) {
    const tr = Math.max(d.high[i] - d.low[i], Math.abs(d.high[i] - d.close[i - 1]), Math.abs(d.low[i] - d.close[i - 1]));
    if (i <= n) {
      s += tr;
      if (i === n) o[i] = s /= n;
    } else o[i] = s = (s * (n - 1) + tr) / n;
  }
  return o;
}

function wilderRsi(c: number[], n: number): number[] {
  const o = NaNs(c.length);
  let g = 0;
  let l = 0;
  for (let i = 1; i < c.length; i++) {
    const ch = c[i] - c[i - 1];
    const up = Math.max(ch, 0);
    const dn = Math.max(-ch, 0);
    if (i <= n) {
      g += up;
      l += dn;
      if (i === n) {
        g /= n;
        l /= n;
        o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
      }
    } else {
      g = (g * (n - 1) + up) / n;
      l = (l * (n - 1) + dn) / n;
      o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    }
  }
  return o;
}

export interface ReversalParams {
  look: number;
  recent: number;
  trendAtr: number;
  ob: number;
  os: number;
  piv: number;
  win: number;
  gapAtr: number;
  /**
   * Where the stop goes. 'extreme' (default): beyond the reversal's extreme — scripts/reversalStudy.ts showed the
   * original 'candle' stop (beyond the retest candle) is so tight that spread + slippage ate ~1 R per 5m trade.
   */
  stopAt?: 'extreme' | 'candle';
}

export const REVERSAL_DEFAULTS: ReversalParams = { look: 30, recent: 10, trendAtr: 3, ob: 70, os: 30, piv: 3, win: 12, gapAtr: 0.25, stopAt: 'extreme' };

/** Session gaps from market closures (copy of the Session Gap idea on plain candles): prior close until filled. */
export function closureGaps(d: Ohlcv, A: number[], gapAtr: number): { level: number[]; up: number[] } {
  const n = d.close.length;
  const level = NaNs(n);
  const up = NaNs(n);
  if (n < 3) return { level, up };
  // Typical candle spacing (median of the first 200 steps).
  const steps: number[] = [];
  for (let i = 1; i < Math.min(n, 201); i++) steps.push(d.time[i] - d.time[i - 1]);
  steps.sort((a, b) => a - b);
  const tf = steps[Math.floor(steps.length / 2)] || 60_000;
  let open: { prevClose: number; up: boolean } | undefined;
  for (let i = 1; i < n; i++) {
    if (d.time[i] - d.time[i - 1] > 3 * tf && A[i - 1] > 0) {
      const gap = d.open[i] - d.close[i - 1];
      open = Math.abs(gap) >= gapAtr * A[i - 1] ? { prevClose: d.close[i - 1], up: gap > 0 } : undefined;
    }
    if (!open) continue;
    // Filled when price trades back to the prior close (as in sessionGaps).
    if (open.up ? d.low[i] <= open.prevClose : d.high[i] >= open.prevClose) {
      open = undefined;
      continue;
    }
    level[i] = open.prevClose;
    up[i] = open.up ? 1 : -1;
  }
  return { level, up };
}

/** Outputs: sell / buy (signal candle), stop / target (active trade), gapLevel, signal (+1 buy, −1 sell, ±2 gap fade). */
export function reversalConfirm(d: Ohlcv, p: ReversalParams = REVERSAL_DEFAULTS): SeriesOut {
  const n = d.close.length;
  const out: SeriesOut = { sell: NaNs(n), buy: NaNs(n), stop: NaNs(n), target: NaNs(n), gapLevel: NaNs(n), watch: NaNs(n), watchDir: new Array<number>(n).fill(0), signal: new Array<number>(n).fill(0), level: NaNs(n) };
  if (n < p.look + 45) return out;
  const A = wilderAtr(d, 14);
  const R = wilderRsi(d.close, 14);
  const m12 = ema(d.close, 12);
  const m26 = ema(d.close, 26);
  const macd = m12.map((v, i) => v - m26[i]);
  const sig = ema(macd, 9);
  const H = macd.map((v, i) => v - sig[i]);
  const gaps = closureGaps(d, A, p.gapAtr);
  out.gapLevel = gaps.level;
  const isPH = (j: number) => {
    for (let k = 1; k <= p.piv; k++) if (!(d.high[j] > d.high[j - k] && d.high[j] >= d.high[j + k])) return false;
    return true;
  };
  const isPL = (j: number) => {
    for (let k = 1; k <= p.piv; k++) if (!(d.low[j] < d.low[j - k] && d.low[j] <= d.low[j + k])) return false;
    return true;
  };
  const used = new Set<string>();
  // Breaks waiting for their retest.
  let pending: Array<{ i: number; dir: 1 | -1; extreme: number; swing: number; atr: number }> = [];
  // The active trade (drawn until stop or target is hit, or 100 candles).
  let trade: { dir: 1 | -1; stop: number; target: number; until: number } | undefined;

  for (let i = p.look + 40; i < n; i++) {
    // Active trade lines, ended by this candle touching stop or target.
    if (trade) {
      out.stop[i] = trade.stop;
      out.target[i] = trade.target;
      const hitStop = trade.dir < 0 ? d.high[i] >= trade.stop : d.low[i] <= trade.stop;
      const hitTarget = trade.dir < 0 ? d.low[i] <= trade.target : d.high[i] >= trade.target;
      if (hitStop || hitTarget || i >= trade.until) trade = undefined;
    }
    // Retests of earlier breaks (this candle's close decides).
    const keep: typeof pending = [];
    for (const s of pending) {
      if (i > s.i + p.win || (s.dir < 0 ? d.high[i] > s.extreme : d.low[i] < s.extreme)) continue; // expired / invalidated
      const touched = s.dir < 0 ? d.high[i] >= s.swing - 0.25 * s.atr : d.low[i] <= s.swing + 0.25 * s.atr;
      const rejected = s.dir < 0 ? d.close[i] < s.swing && d.close[i] < d.open[i] : d.close[i] > s.swing && d.close[i] > d.open[i];
      if (!(touched && rejected)) {
        keep.push(s);
        continue;
      }
      const stop =
        p.stopAt === 'candle'
          ? s.dir < 0
            ? d.high[i] + 0.1 * s.atr
            : d.low[i] - 0.1 * s.atr
          : s.dir < 0
            ? Math.max(s.extreme, d.high[i]) + 0.1 * s.atr
            : Math.min(s.extreme, d.low[i]) - 0.1 * s.atr;
      const risk = Math.abs(stop - d.close[i]);
      if (!(risk > 0)) continue;
      const fade = Number.isFinite(gaps.level[i]) && (s.dir < 0 ? gaps.up[i] > 0 && gaps.level[i] < d.close[i] : gaps.up[i] < 0 && gaps.level[i] > d.close[i]);
      if (s.dir < 0) out.sell[i] = d.high[i];
      else out.buy[i] = d.low[i];
      out.signal[i] = s.dir * (fade ? 2 : 1);
      out.level[i] = s.swing;
      // Planned from this close (the entry is the next open).
      trade = { dir: s.dir, stop, target: d.close[i] + s.dir * 2 * risk, until: i + 100 };
    }
    pending = keep;

    // New confirmed breaks on this candle.
    if (!(A[i] > 0)) continue;
    for (const dir of [-1, 1] as const) {
      let x = i - p.look;
      for (let j = i - p.look; j <= i; j++) if (dir < 0 ? d.high[j] > d.high[x] : d.low[j] < d.low[x]) x = j;
      if (i - x > p.recent || i - x < 1 || used.has(`${dir}:${x}`)) continue;
      const ext = dir < 0 ? d.high[x] : d.low[x];
      let start = dir < 0 ? Infinity : -Infinity;
      for (let j = i - p.look; j <= x; j++) start = dir < 0 ? Math.min(start, d.low[j]) : Math.max(start, d.high[j]);
      if (Math.abs(ext - start) / A[i] < p.trendAtr) continue;
      let rx = dir < 0 ? -Infinity : Infinity;
      for (let j = Math.max(0, x - 3); j <= Math.min(i, x + 3); j++) rx = dir < 0 ? Math.max(rx, R[j]) : Math.min(rx, R[j]);
      if (dir < 0 ? rx < p.ob : rx > p.os) continue;
      let swing: number | undefined;
      for (let j = x - 1; j >= Math.max(p.piv, i - p.look - 20) && swing === undefined; j--)
        if (j + p.piv <= i && (dir < 0 ? isPL(j) : isPH(j))) swing = dir < 0 ? d.low[j] : d.high[j];
      if (swing === undefined) continue;
      const broke = dir < 0 ? d.close[i] < swing && d.close[i - 1] >= swing : d.close[i] > swing && d.close[i - 1] <= swing;
      if (!broke || (dir < 0 ? H[i] >= 0 : H[i] <= 0)) continue;
      used.add(`${dir}:${x}`);
      pending.push({ i, dir, extreme: ext, swing, atr: A[i] });
    }
    // Setup in progress: the broken level being watched for the retest (the most recent break).
    const w = pending[pending.length - 1];
    if (w) {
      out.watch[i] = w.swing;
      out.watchDir[i] = w.dir;
    }
  }
  return out;
}

export const REVERSAL_CONFIRM: IndicatorDef = {
  id: 'reversal_confirm',
  name: 'Reversal Confirm (gap + retest)',
  short: 'REVERSAL',
  category: 'ICT / SMC',
  placement: 'overlay',
  // Status tag (setup / active trade / last signal) after the dots and lines.
  drawAfter: 'reversalStatus',
  doc: 'Copy of the Session Gap indicator, extended into a reversal signal that fires only when every check agrees: a real trend, RSI exhaustion at the extreme, a structure break, MACD momentum on the new side, and a failed retest of the broken level. Red dot above = SELL, green dot below = BUY (on the retest candle; enter next open), with the stop (beyond the reversal extreme by default) and a 2R target. Gold line = prior close of an unfilled session gap (markets that close: forex, gold, indices); a reversal toward it is a "gap fade" (signal ±2). NOT 100% — and not a proven edge: on all 72 study markets per timeframe (forex, crypto, gold, stocks, indices, commodities, synthetics; newest 30% unseen) the signals were about break-even before costs (+0.03R per trade on 5m, −0.03R on 15m, −0.06R on 1h). With the original stop beyond the retest candle, costs made it −1.2R per 5m trade; beyond the extreme it was −0.3R. Use it as a reversal map with your own confirmation, not as a stand-alone system (scripts/reversalStudy.ts).',
  inputs: [
    { id: 'look', label: 'Trend window (candles)', type: 'int', default: 30, min: 10, max: 300, step: 1 },
    { id: 'trendAtr', label: 'Trend size (ATR)', type: 'float', default: 3, min: 0.5, max: 20, step: 0.5 },
    { id: 'ob', label: 'RSI exhaustion (top)', type: 'float', default: 70, min: 50, max: 95, step: 1 },
    { id: 'piv', label: 'Swing strength (candles each side)', type: 'int', default: 3, min: 1, max: 10, step: 1 },
    { id: 'win', label: 'Retest window (candles)', type: 'int', default: 12, min: 2, max: 60, step: 1 },
    { id: 'gapAtr', label: 'Min session gap (ATR)', type: 'float', default: 0.25, min: 0, max: 5, step: 0.05 },
    { id: 'stopAt', label: 'Stop', type: 'select', default: 'Beyond the reversal extreme', options: ['Beyond the reversal extreme', 'Beyond the retest candle (original)'] },
  ],
  outputs: [
    { id: 'sell', title: 'SELL (reversal down)', kind: 'dots', color: '#FF1744', width: 6 },
    { id: 'buy', title: 'BUY (reversal up)', kind: 'dots', color: '#00E676', width: 6 },
    { id: 'stop', title: 'Stop', kind: 'step', color: '#EF5350', width: 1 },
    { id: 'target', title: '2R target', kind: 'step', color: '#26A69A', width: 1 },
    { id: 'gapLevel', title: 'Unfilled gap (prior close)', kind: 'step', color: '#F5C542', width: 1 },
    { id: 'watch', title: 'Setup: level to retest', kind: 'step', color: '#54AAEE', width: 1 },
    { id: 'watchDir', title: 'Setup direction (+1 buy, −1 sell)', kind: 'line', color: '#787B86', hidden: true },
    { id: 'signal', title: 'Signal (+1 buy, −1 sell, ±2 gap fade)', kind: 'line', color: '#787B86', hidden: true },
    { id: 'level', title: 'Retested level (signal candle)', kind: 'line', color: '#787B86', hidden: true },
  ],
  compute: (d, p) =>
    reversalConfirm(d, {
      ...REVERSAL_DEFAULTS,
      look: Math.round(N(p, 'look')),
      trendAtr: N(p, 'trendAtr'),
      ob: N(p, 'ob'),
      os: 100 - N(p, 'ob'),
      piv: Math.round(N(p, 'piv')),
      win: Math.round(N(p, 'win')),
      gapAtr: N(p, 'gapAtr'),
      stopAt: String(p.stopAt ?? '').startsWith('Beyond the retest') ? 'candle' : 'extreme',
    }),
};

registerIndicators([REVERSAL_CONFIRM]);

export interface ReversalStatus {
  /** active = signal fired and the trade is still open; setup = break seen, waiting for the retest; recent = last
   *  signal within `recentBars`; none = nothing recent. */
  kind: 'active' | 'setup' | 'recent' | 'none';
  dir?: 1 | -1;
  /** Setup: the level to retest. */
  level?: number;
  stop?: number;
  target?: number;
  /** Candles since the last signal. */
  barsAgo?: number;
  /** How the last signal ended. */
  outcome?: 'target' | 'stop' | 'open';
  price: number;
  /** Time of the last signal candle and its close (the entry), for scanner alerts. */
  signalT?: number;
  entry?: number;
}

/** Summary of the last candle for a scanner row (uses only the given candles). */
export function reversalStatus(d: Ohlcv, o: SeriesOut = reversalConfirm(d), recentBars = 50): ReversalStatus {
  const L = d.close.length - 1;
  const price = d.close[L];
  if (L < 0) return { kind: 'none', price: NaN };
  let last = -1;
  for (let i = L; i >= 0; i--)
    if (o.signal[i]) {
      last = i;
      break;
    }
  let outcome: ReversalStatus['outcome'];
  let stop: number | undefined;
  let target: number | undefined;
  const dir = last >= 0 ? (Math.sign(o.signal[last]) as 1 | -1) : undefined;
  if (last >= 0 && last < L) {
    stop = o.stop[last + 1];
    target = o.target[last + 1];
    outcome = 'open';
    if (Number.isFinite(stop) && Number.isFinite(target))
      for (let j = last + 1; j <= L; j++) {
        if (dir! < 0 ? d.high[j] >= stop! : d.low[j] <= stop!) {
          outcome = 'stop';
          break;
        }
        if (dir! < 0 ? d.low[j] <= target! : d.high[j] >= target!) {
          outcome = 'target';
          break;
        }
      }
  }
  const sig = last >= 0 ? { signalT: d.time[last], entry: d.close[last] } : {};
  if (Number.isFinite(o.stop[L])) return { kind: 'active', dir, stop: o.stop[L], target: o.target[L], barsAgo: L - last, outcome: 'open', price, ...sig };
  if (Number.isFinite(o.watch[L])) return { kind: 'setup', dir: o.watchDir[L] < 0 ? -1 : 1, level: o.watch[L], price };
  if (last >= 0 && L - last <= recentBars) return { kind: 'recent', dir, stop, target, barsAgo: L - last, outcome, price, ...sig };
  return { kind: 'none', dir, barsAgo: last >= 0 ? L - last : undefined, outcome, price };
}
