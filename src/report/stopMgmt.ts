/**
 * Stop management for the Report and the Optimizer: breakeven and trailing stops replayed on the real candles after
 * each trade's fill. The strategy's own exit (target, stop, time exit) stays; a managed stop can only end the trade
 * earlier (or, on the strategy's own exit candle, replace it when it is worse).
 *
 * No look-ahead and no optimistic fills:
 *  - the stop moves only after a candle closes, from that candle's extreme (the fill candle: from its close only, since
 *    the part of it before the fill is unknown), and applies from the next candle;
 *  - a candle that opens beyond the stop exits at its open (gap), otherwise at the stop;
 *  - on the strategy's own exit candle the order of the two is unknown, so the worse of the two results counts;
 *  - a stop is never loosened.
 * Strategies that scale out (partial at TP1) are replayed as one position: the managed result is for the whole size.
 */
import type { BtTrade } from './metrics';

/** beAt: move the stop to entry + beLock R once the trade is beAt R in profit (0 = off). Trailing: once trAt R in
 * profit, keep the stop trDist R behind the best price (trDist 0 = off). */
export interface StopRule {
  beAt: number;
  beLock: number;
  trAt: number;
  trDist: number;
}
export interface StopAlt {
  r: number;
  tExit: number;
  how: string;
}
interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export const NO_STOP: StopRule = { beAt: 0, beLock: 0, trAt: 0, trDist: 0 };
const n = (x: number) => +x.toFixed(4);
export const stopActive = (r: StopRule): boolean => r.beAt > 0 || r.trDist > 0;
/** Stable key ('' = the strategy's own stop). */
export function stopKey(r: StopRule): string {
  if (!stopActive(r)) return '';
  const be = r.beAt > 0 ? `be${n(r.beAt)}+${n(r.beLock)}` : '';
  const tr = r.trDist > 0 ? `tr${n(r.trAt)}/${n(r.trDist)}` : '';
  return [be, tr].filter(Boolean).join('|');
}
export function ruleOfKey(k: string): StopRule {
  const r = { ...NO_STOP };
  const be = /be([\d.]+)\+(-?[\d.]+)/.exec(k);
  const tr = /tr([\d.]+)\/([\d.]+)/.exec(k);
  if (be) {
    r.beAt = Number(be[1]);
    r.beLock = Number(be[2]);
  }
  if (tr) {
    r.trAt = Number(tr[1]);
    r.trDist = Number(tr[2]);
  }
  return r;
}
export function stopLabel(k: string): string {
  if (!k) return "strategy's own stop";
  const r = ruleOfKey(k);
  const parts: string[] = [];
  if (r.beAt > 0) parts.push(`breakeven at +${n(r.beAt)}R${r.beLock ? ` (lock ${r.beLock > 0 ? '+' : ''}${n(r.beLock)}R)` : ''}`);
  if (r.trDist > 0) parts.push(`trail ${n(r.trDist)}R from +${n(r.trAt)}R`);
  return parts.join(' + ');
}

/** The stop rules the Optimizer tries on its best candidates (plus the Report's own setting). */
export const STOP_GRID: StopRule[] = [
  { beAt: 1, beLock: 0, trAt: 0, trDist: 0 },
  { beAt: 0.5, beLock: 0, trAt: 0, trDist: 0 },
  { beAt: 1, beLock: 0.1, trAt: 0, trDist: 0 },
  { beAt: 0, beLock: 0, trAt: 1, trDist: 1 },
  { beAt: 0, beLock: 0, trAt: 1, trDist: 0.5 },
  { beAt: 0, beLock: 0, trAt: 2, trDist: 1 },
  { beAt: 1, beLock: 0, trAt: 2, trDist: 1 },
];

/** Index of the candle that opens at t (bars sorted by t), −1 if none. */
function idxOf(bars: readonly Bar[], t: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].t < t) lo = m + 1;
    else if (bars[m].t > t) hi = m - 1;
    else return m;
  }
  return -1;
}

/** The trade's exit under `rule`, when it differs from the strategy's own (undefined = unchanged). */
export function managedExit(t: BtTrade, bars: readonly Bar[], rule: StopRule): StopAlt | undefined {
  if (t.open || !stopActive(rule)) return undefined;
  const risk = Math.abs(t.entry - t.sl);
  if (!(risk > 0) || !Number.isFinite(t.r)) return undefined;
  const i0 = idxOf(bars, t.tFill);
  const iE = idxOf(bars, t.tExit);
  if (i0 < 0 || iE < i0) return undefined;
  const d = t.dir;
  let stop = t.sl;
  let moved = '';
  let best = t.entry;
  for (let i = i0; i <= iE; i++) {
    const b = bars[i];
    if (i > i0 && moved) {
      const hit = d === 1 ? b.l <= stop : b.h >= stop;
      if (hit) {
        const px = d === 1 ? Math.min(b.o, stop) : Math.max(b.o, stop);
        const r = ((px - t.entry) * d) / risk;
        if (i < iE) return { r, tExit: b.t, how: moved };
        // The strategy's own exit candle: which came first is unknown — count the worse.
        return r < t.r ? { r, tExit: b.t, how: moved } : undefined;
      }
    }
    // After the candle closes: the best price so far (the fill candle counts from its close only).
    best = i === i0 ? (d === 1 ? Math.max(best, b.c) : Math.min(best, b.c)) : d === 1 ? Math.max(best, b.h) : Math.min(best, b.l);
    const fav = ((best - t.entry) * d) / risk;
    let ns = stop;
    let tag = moved;
    if (rule.beAt > 0 && fav >= rule.beAt) {
      const be = t.entry + rule.beLock * risk * d;
      if ((be - ns) * d > 0) {
        ns = be;
        tag = 'breakeven';
      }
    }
    if (rule.trDist > 0 && fav >= rule.trAt) {
      const tr = best - rule.trDist * risk * d;
      if ((tr - ns) * d > 0) {
        ns = tr;
        tag = 'trailing stop';
      }
    }
    if (ns !== stop) {
      stop = ns;
      moved = tag;
    }
  }
  return undefined;
}

/** Work out every rule's exit for these trades (one market's candles) and keep the ones that differ on `t.alt`. */
export function addStopAlts(trades: BtTrade[], bars: readonly Bar[], rules: readonly StopRule[]): void {
  const keyed = rules.filter(stopActive).map((r) => [stopKey(r), r] as const);
  if (!keyed.length) return;
  for (const t of trades) {
    if (t.open) continue;
    for (const [k, r] of keyed) {
      const a = managedExit(t, bars, r);
      if (a) (t.alt ??= {})[k] = a;
    }
  }
}

/** The trade under stop rule `key` ('' = as the strategy exits it). Works on combined trades too (earlier exit wins). */
export function applyStop<T extends BtTrade>(t: T, key: string): T {
  if (!key) return t;
  const a = t.alt?.[key];
  if (!a) return t;
  if (a.tExit < t.tExit || (a.tExit === t.tExit && a.r < t.r)) return { ...t, r: a.r, tExit: a.tExit, how: a.how };
  return t;
}
