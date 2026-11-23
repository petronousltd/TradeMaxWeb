/**
 * ERL/IRL versions: the adapter contract. An adapter runs ONE existing indicator's engine (unchanged, with the user's
 * saved settings for it) on the chart's closed bars and returns its trade ideas as generic signals; the shared layer
 * (src/indicators/erlIrl.ts) grades and re-targets them, and src/ui/erlIrlMount.ts draws them.
 *
 * Rules for a signal (see EiSignal):
 *  - i = the index (in ctx.bars) of the bar on whose CLOSE the idea is known (never a later bar; no look-ahead).
 *  - entry / stop / target = the indicator's own levels (its final / main target when it has several).
 *  - limit = true when the indicator places a limit / waits for a retrace to the entry; false when it enters at the
 *    signal bar's close (then entry = bars[i].c).
 *  - Indicators without a stop or a target: stop = the signal bar's extreme ∓ 0.1 × ATR(14), target = 2R (use
 *    marketSignal(); say so in the adapter's note).
 */
import type { OrderflowApp } from '../../app';
import type { FootprintBar } from '../../core/types';
import type { EiBar, EiSignal } from '../../indicators/erlIrl';

export interface EiAdapterCtx {
  /** Closed chart bars (the forming bar excluded), oldest first. */
  bars: EiBar[];
  /** The same bars as footprint bars (for engines that need volume / delta / price levels). */
  fp: FootprintBar[];
  symbol: string;
  /** Chart bar length, ms. */
  barMs: number;
  app: OrderflowApp;
}

export interface EiAdapter {
  /** Stable id, e.g. 'sweeps-ifvg'. */
  id: string;
  /** Menu name, e.g. 'Sweeps + IFVG'. */
  name: string;
  /** Group in the dropdown. */
  group: 'Liquidity & CRT' | 'Structure & SMC' | 'Patterns' | 'Order flow' | 'Momentum & other';
  /** One line on how the signals are taken from the engine (shown in the results window). */
  note: string;
  minBars?: number;
  signals(ctx: EiAdapterCtx): EiSignal[];
}

/** Index of the last bar starting at or before t (−1 if none). Bars must be sorted by t. */
export function idxAtOrBefore(bars: readonly { t: number }[], t: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Index of the last bar starting before t (the bar whose close is at or before t). */
export function idxBefore(bars: readonly { t: number }[], t: number): number {
  return idxAtOrBefore(bars, t - 1);
}

/** Wilder ATR(14) of the bars. */
export function eiAtr(bars: readonly EiBar[], n = 14): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = i ? Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)) : b.h - b.l;
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}

/** A market signal at bar i's close with a stop beyond the bar's extreme (∓ 0.1 ATR) and a 2R target. */
export function marketSignal(bars: readonly EiBar[], atr: readonly number[], i: number, dir: 1 | -1, key: string, label?: string, rr = 2): EiSignal | undefined {
  const b = bars[i];
  if (!b) return undefined;
  const a = atr[i] > 0 ? atr[i] : b.h - b.l;
  const entry = b.c;
  const stop = (dir === 1 ? b.l : b.h) - dir * 0.1 * a;
  const risk = (entry - stop) * dir;
  if (!(risk > 0)) return undefined;
  return { key, dir, i, entry, stop, target: entry + dir * rr * risk, limit: false, ...(label ? { label } : {}) };
}

/** localStorage JSON (or {} when missing / unreadable). */
export function readStore<T>(key: string): Partial<T> {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') as Partial<T>;
  } catch {
    return {};
  }
}
