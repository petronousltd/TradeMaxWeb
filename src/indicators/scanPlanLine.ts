/**
 * Shared by the scan adapters of Key Levels, VWAP + VP and AMD Cycle (src/indicators/*Scan.ts): the plan line of a
 * scanner row / alert ("entry 1.085 · SL 1.082 · TP 1.091 · R:R 2.0", which src/notify/rules.ts planFromText reads),
 * the plan's price marks for the alert picture (drawn from the setup candle), and the walk of a plan over the candles
 * after its entry (TP / SL, stop first when one candle touches both). Pure.
 */
import type { CrtBar } from './crt';

/** Six significant digits, never in exponent form (a meme coin at 0.000000125 stays readable and parseable). */
export function sig6(v: number): string {
  const s = String(Number(v.toPrecision(6)));
  return /e-/.test(s) ? v.toFixed(Math.min(100, 5 - Math.floor(Math.log10(Math.abs(v))))).replace(/0+$/, '') : s;
}
export const scanPx = (v: number): string => (Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : sig6(v));
/** Price in a stable key (no float noise). */
export const keyNum = (v: number | undefined): string => (v === undefined || !Number.isFinite(v) ? '' : String(Number(v.toPrecision(8))));

export interface ScanPlan {
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number;
}

export function planRatio(p: ScanPlan): number | undefined {
  const risk = (p.entry - p.stop) * p.dir;
  const reward = (p.target - p.entry) * p.dir;
  return risk > 0 && reward > 0 ? reward / risk : undefined;
}

/** "entry X · SL Y · TP Z · R:R n". */
export function planLine(p: ScanPlan): string {
  const rr = planRatio(p);
  return `entry ${scanPx(p.entry)} · SL ${scanPx(p.stop)} · TP ${scanPx(p.target)}${rr !== undefined ? ` · R:R ${rr.toFixed(1)}` : ''}`;
}

export function planMarksAt(p: ScanPlan, t?: number): Array<{ price: number; label: string; color: string; dash?: boolean; t?: number }> {
  return [
    { price: p.entry, label: 'Entry', color: '#e8ecf4', t },
    { price: p.stop, label: 'SL', color: '#ef5350', t },
    { price: p.target, label: 'TP', color: '#26a69a', t },
  ];
}

/** The plan over bars (from, last]: 'tp' / 'sl' with the bar index, or 'open'. */
export function walkPlan(bars: readonly CrtBar[], from: number, p: ScanPlan): { outcome: 'open' | 'tp' | 'sl'; i?: number } {
  for (let j = from + 1; j < bars.length; j++) {
    const b = bars[j];
    if (p.dir === 1 ? b.l <= p.stop : b.h >= p.stop) return { outcome: 'sl', i: j };
    if (p.dir === 1 ? b.h >= p.target : b.l <= p.target) return { outcome: 'tp', i: j };
  }
  return { outcome: 'open' };
}

/** Volume of a scanned candle (the generic scanner passes it along as `v`), 0 when unknown. */
export const barVol = (b: CrtBar): number => (b as CrtBar & { v?: number }).v ?? 0;
