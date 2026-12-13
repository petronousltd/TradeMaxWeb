/**
 * Signals for the Pro platforms indicators (src/indicators/platformPack.ts), used by the Pro platforms scanner.
 * Each indicator gets the read its platform documents:
 *  - 'cross'   line A crosses line B (signal / trigger line, K vs D, RSI vs QQE line, Alligator lips vs jaw …)
 *  - 'level'   leaves an extreme: back up through the oversold level = long, back down through overbought = short
 *  - 'zero'    crosses the centre line (0, 50, 0.5 …)
 *  - 'price'   close crosses the overlay line (moving averages)
 *  - 'band'    close breaks out above the upper / below the lower band
 *  - 'marker'  a new marker (fractal: down fractal = support = long, up fractal = short)
 * Closed bars only. The record is the plain direction hit rate: did price move the signal's way `horizon` bars later.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { defaultInputs, type IndicatorDef, type Inputs, type Ohlcv } from './library';

export type RuleKind = 'cross' | 'level' | 'zero' | 'price' | 'band' | 'marker';
export interface Rule {
  kind: RuleKind;
  a: string;
  b?: string;
  lo?: number;
  hi?: number;
  mid?: number;
}

/** Explicit reads; everything else falls back to ruleOf()'s generic choice. */
const RULES: Record<string, Rule> = {
  pp_alligator: { kind: 'cross', a: 'lips', b: 'jaw' },
  pp_gmma: { kind: 'cross', a: 's3', b: 'l30' },
  pp_fractals: { kind: 'marker', a: 'dn', b: 'up' },
  pp_starc: { kind: 'band', a: 'upper', b: 'lower' },
  pp_seb: { kind: 'band', a: 'upper', b: 'lower' },
  pp_ppo: { kind: 'cross', a: 'ppo', b: 'sig' },
  pp_osma: { kind: 'zero', a: 'h', mid: 0 },
  pp_kdj: { kind: 'cross', a: 'k', b: 'd' },
  pp_qqe: { kind: 'cross', a: 'rsi', b: 'trail' },
  pp_wavetrend: { kind: 'cross', a: 'wt1', b: 'wt2' },
  pp_rwi: { kind: 'cross', a: 'hi', b: 'lo' },
  pp_tdi: { kind: 'cross', a: 'fast', b: 'slow' },
  pp_smi: { kind: 'cross', a: 'smi', b: 'sig' },
  pp_dstoch: { kind: 'level', a: 'k', lo: 20, hi: 80 },
  pp_composite: { kind: 'cross', a: 'ci', b: 'f' },
  pp_cog: { kind: 'cross', a: 'cg', b: 'tr' },
  pp_cyber: { kind: 'cross', a: 'c', b: 't' },
  pp_nvi: { kind: 'cross', a: 'nvi', b: 'sig' },
  pp_klinger: { kind: 'cross', a: 'kvo', b: 'sig' },
  pp_woodie: { kind: 'zero', a: 'cci', mid: 0 },
  pp_inertia: { kind: 'zero', a: 'in', mid: 50 },
  pp_gann: { kind: 'zero', a: 'g', mid: 0 },
  pp_elderimpulse: { kind: 'zero', a: 'imp', mid: 0 },
  pp_hurst: { kind: 'zero', a: 'h', mid: 0.5 },
  pp_vixfix: { kind: 'cross', a: 'wvf', b: 'up' },
  pp_relvol: { kind: 'zero', a: 'r', mid: 2 },
};

export function ruleOf(def: IndicatorDef): Rule {
  const r = RULES[def.id];
  if (r) return r;
  const a = def.outputs[0].id;
  if (def.placement === 'overlay') return { kind: 'price', a };
  const lv = (def.levels ?? []).map((l) => l.value).sort((x, y) => x - y);
  if (lv.length >= 2) {
    const lo = lv[0];
    const hi = lv[lv.length - 1];
    return { kind: 'level', a, lo, hi };
  }
  return { kind: 'zero', a, mid: lv[0] ?? 0 };
}

export function ruleText(r: Rule): string {
  switch (r.kind) {
    case 'cross':
      return `${r.a} crosses ${r.b}`;
    case 'level':
      return `back out of ${r.lo} / ${r.hi}`;
    case 'zero':
      return `crosses ${r.mid}`;
    case 'price':
      return 'close crosses the line';
    case 'band':
      return 'close breaks a band';
    case 'marker':
      return 'new fractal';
  }
}

export interface PlatformSignal {
  i: number;
  dir: 1 | -1;
}

const fin = (x: number | undefined): x is number => typeof x === 'number' && Number.isFinite(x);

/** Every signal of the rule on the series (bar i uses bars 0..i only). */
export function platformSignals(out: Record<string, number[]>, close: readonly number[], r: Rule): PlatformSignal[] {
  const A = out[r.a] ?? [];
  const B = r.b ? out[r.b] ?? [] : [];
  const sig: PlatformSignal[] = [];
  for (let i = 1; i < close.length; i++) {
    let d: 0 | 1 | -1 = 0;
    const a0 = A[i - 1];
    const a1 = A[i];
    if (r.kind === 'marker') {
      if (fin(A[i])) d = 1;
      else if (fin(B[i])) d = -1;
    } else if (r.kind === 'cross') {
      const b0 = B[i - 1];
      const b1 = B[i];
      if (fin(a0) && fin(a1) && fin(b0) && fin(b1)) d = a0 <= b0 && a1 > b1 ? 1 : a0 >= b0 && a1 < b1 ? -1 : 0;
    } else if (r.kind === 'price') {
      if (fin(a0) && fin(a1)) d = close[i - 1] <= a0 && close[i] > a1 ? 1 : close[i - 1] >= a0 && close[i] < a1 ? -1 : 0;
    } else if (r.kind === 'band') {
      const b0 = B[i - 1];
      const b1 = B[i];
      if (fin(a0) && fin(a1) && fin(b0) && fin(b1)) d = close[i - 1] <= a0 && close[i] > a1 ? 1 : close[i - 1] >= b0 && close[i] < b1 ? -1 : 0;
    } else if (r.kind === 'level') {
      if (fin(a0) && fin(a1)) d = a0 <= r.lo! && a1 > r.lo! ? 1 : a0 >= r.hi! && a1 < r.hi! ? -1 : 0;
    } else if (fin(a0) && fin(a1)) {
      const m = r.mid ?? 0;
      d = a0 <= m && a1 > m ? 1 : a0 >= m && a1 < m ? -1 : 0;
    }
    if (d) sig.push({ i, dir: d });
  }
  return sig;
}

export interface SignalRecord {
  n: number;
  hit: number;
  avgPct: number;
}

/** Did price move the signal's way `horizon` bars later? Only signals with that many bars after them count. */
export function signalRecord(sig: readonly PlatformSignal[], close: readonly number[], horizon: number): SignalRecord {
  let n = 0;
  let w = 0;
  let sum = 0;
  for (const s of sig) {
    const j = s.i + horizon;
    if (j >= close.length || !(close[s.i] > 0)) continue;
    const mv = (s.dir * (close[j] - close[s.i])) / close[s.i];
    n++;
    if (mv > 0) w++;
    sum += mv * 100;
  }
  return { n, hit: n ? w / n : 0, avgPct: n ? sum / n : 0 };
}

export const toOhlcv = (bars: readonly (CrtBar & { v?: number })[]): Ohlcv => ({
  time: bars.map((b) => b.t),
  open: bars.map((b) => b.o),
  high: bars.map((b) => b.h),
  low: bars.map((b) => b.l),
  close: bars.map((b) => b.c),
  volume: bars.map((b) => b.v ?? 0),
  delta: bars.map(() => 0),
});

/** Scanner row for one asset: a signal on the last closed bar ranks highest, then the last `recent` bars. */
export function platformScanHit(def: IndicatorDef, bars: readonly (CrtBar & { v?: number })[], o: { inputs?: Inputs; recent?: number; horizon?: number } = {}): ScanHit {
  const d = toOhlcv(bars);
  const out = def.compute(d, { ...defaultInputs(def), ...(o.inputs ?? {}) });
  const r = ruleOf(def);
  const sig = platformSignals(out, d.close, r);
  const H = o.horizon ?? 10;
  const rec = signalRecord(sig, d.close, H);
  const n = bars.length;
  const last = sig[sig.length - 1];
  const ago = last ? n - 1 - last.i : Infinity;
  const recent = o.recent ?? 3;
  const side = last?.dir === 1 ? 'BUY' : 'SELL';
  const price = d.close[n - 1];
  const vals = def.outputs
    .filter((x) => !x.hidden)
    .slice(0, 3)
    .map((x) => {
      const v = out[x.id]?.[n - 1];
      return `${x.title} ${fin(v) ? Number(v.toPrecision(5)) : '—'}`;
    });
  // Live rows get LONG / SHORT from the scanner window, so the stage does not repeat the side.
  const stage = !last ? 'No signal yet' : ago === 0 ? 'signal now' : ago <= recent ? `signal · ${ago} bar${ago > 1 ? 's' : ''} ago` : `Last ${side} ${ago} bars ago`;
  return {
    stage,
    rank: !last ? 0 : ago === 0 ? 6 : ago <= recent ? 5 - Math.min(1, ago - 1) : 1,
    dir: last && ago <= recent ? last.dir : undefined,
    at: last ? bars[last.i].t : undefined,
    lines: [`Rule: ${ruleText(r)}`, ...vals],
    record: rec.n ? `${Math.round(rec.hit * 100)} % right after ${H} bars` : 'no record yet',
    recordSub: rec.n ? `${rec.n} signals · avg ${rec.avgPct >= 0 ? '+' : ''}${rec.avgPct.toFixed(2)} %` : '',
    key: last ? `${last.dir}|${bars[last.i].t}` : 'none',
    price,
    marks: [{ price, label: def.short, color: last?.dir === 1 ? '#26a69a' : '#ef5350' }],
  };
}
