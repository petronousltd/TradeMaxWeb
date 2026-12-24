/**
 * SMC Sniper Pro: port of the user's Pine v6 script. After a sweep of the last swing, one of three entries: a close
 * through an opposite fair-value gap, a structure break with a return to equilibrium, or a close beyond the sweep bar.
 * Filters: two of three higher-timeframe biases, and a fresh gap on a higher timeframe (either direction, as in the
 * script). Stop beyond the sweep, target in R or the previous day's high / low.
 * As in the script, a structure break also completes model 1, and a set-up past its first stage waits without a limit
 * until the filters agree or a new sweep comes. Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, pivotAt, type Signal, type Trade } from './barTools';
import type { DayLevels } from './dolShared';
import { atr } from './library';

export interface SniperParams {
  model: 'ifvg' | 'mss' | 'cisd';
  fib: number;
  rr: number;
  tp: 'rr' | 'day';
  swing: number;
  zones: number;
  useGap: boolean;
  useBias: boolean;
}
export const SNIPER_DEFAULTS: SniperParams = { model: 'ifvg', fib: 0.5, rr: 2, tp: 'rr', swing: 5, zones: 20, useGap: true, useBias: true };
export interface SniperResult {
  sweeps: Signal[];
  trades: Trade[];
  /** State after the last bar. */
  dir: 1 | -1 | 0;
  stage: 0 | 1 | 2;
  eq: number;
  /** Biases that agree with the direction, 0–3. */
  agree: number;
  gapOk: boolean;
}
/** For each candle: the gap that closed one candle earlier had a body in its own direction. */
export const freshGap = (b: readonly Bar[]): boolean[] => b.map((_, i) => i >= 3 && gapBefore(b, i) !== 0);
function gapBefore(b: readonly Bar[], i: number): 1 | -1 | 0 {
  const [z, m, x] = [b[i - 3], b[i - 2], b[i - 1]];
  return x.l > z.h && m.c > m.o ? 1 : x.h < z.l && m.c < m.o ? -1 : 0;
}

export function runSmcSniper(b: readonly Bar[], p: SniperParams, bias: ReadonlyArray<ReadonlyArray<number>>, fresh: readonly boolean[], days: readonly DayLevels[]): SniperResult {
  const h = b.map((x) => x.h), l = b.map((x) => x.l);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const out: SniperResult = { sweeps: [], trades: [], dir: 0, stage: 0, eq: NaN, agree: 0, gapOk: false };
  let gaps: Array<Signal & { top: number; bot: number }> = [];
  let hi = NaN, lo = NaN, tip = NaN, line = NaN, at = Infinity;
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const ph = pivotAt(h, i, p.swing, 1), pl = pivotAt(l, i, p.swing, -1);
    if (Number.isFinite(ph)) hi = ph;
    if (Number.isFinite(pl)) lo = pl;
    const g = i >= 3 ? gapBefore(b, i) : 0;
    if (g) {
      gaps.push({ i: i - 2, dir: g, top: g === 1 ? l[i - 1] : l[i - 3], bot: g === 1 ? h[i - 3] : h[i - 1] });
      if (gaps.length > p.zones) gaps.shift();
    }
    for (const dir of [1, -1] as const) {
      if (!(dir === 1 ? x.l < lo && x.c > lo : x.h > hi && x.c < hi)) continue;
      out.sweeps.push({ i, dir });
      [out.dir, out.stage, tip, line, at] = [dir, 1, dir === 1 ? x.l : x.h, dir === 1 ? x.h : x.l, i];
    }
    if (out.stage === 1 && i - at + 1 > 60) [out.dir, out.stage] = [0, 0];
    const d = out.dir;
    if (d) {
      const swing = d === 1 ? hi : lo;
      if (out.stage === 1 && (x.c - swing) * d > 0) {
        out.stage = 2;
        out.eq = tip + (swing - tip) * (1 - p.fib);
      }
      let inverted = false;
      gaps = gaps.filter((q) => {
        const hit = q.i > at && q.dir === -d && (x.c - (d === 1 ? q.top : q.bot)) * d > 0;
        inverted ||= hit;
        return !hit;
      });
      if (p.model === 'ifvg' && out.stage === 1 && inverted) out.stage = 2;
    }
    out.agree = d ? bias.filter((s) => s[i] === d).length : 0;
    out.gapOk = !p.useGap || fresh[i];
    if (!d || !out.gapOk || (p.useBias && out.agree < 2)) continue;
    const go =
      p.model === 'ifvg' ? out.stage === 2
      : p.model === 'mss' ? out.stage === 2 && ((d === 1 ? x.l : x.h) - out.eq) * d <= 0 && (x.c - out.eq) * d > 0
      : out.stage === 1 && (x.c - line) * d > 0;
    if (!go) continue;
    const stop = (d === 1 ? Math.min(tip, line) : Math.max(tip, line)) - d * a[i] * 0.25;
    const risk = Math.abs(x.c - stop);
    const day = (d === 1 ? days[i].hi : days[i].lo) - x.c;
    const target = p.tp === 'day' && day * d >= risk ? x.c + day : x.c + d * risk * p.rr;
    // A late entry can already be beyond its stop: there is no trade to take then.
    if ((x.c - stop) * d > 0) out.trades.push({ i, dir: d, entry: x.c, stop, target, ...followTrade(b, i, d, x.c, stop, target) });
    [out.dir, out.stage] = [0, 0];
  }
  return out;
}
