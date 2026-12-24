/**
 * Orochi Levels: port of the user's Pine v6 script "Orochi Levels (Profile + VWAP)". Per trading day: the volume profile
 * (POC, value area high / low), the VWAP with deviation bands, and naked POCs: earlier POCs price has not traded
 * through yet. No signals and no trades. Closed bars only. Pure and DOM-free.
 * The value area never grows past the prices that traded (the script can wander into its empty bins).
 */
import { sessionStart } from '../analysis/ivWalls';
import type { Bar } from './barTools';
import { nyOffsetMs } from './ebpSuite';

export interface OrochiParams {
  /** Profile bin in price points. */
  bin: number;
  /** Value area, % of the volume. */
  va: number;
  maxNaked: number;
}
export const OROCHI_DEFAULTS: OrochiParams = { bin: 1, va: 70, maxNaked: 5 };
/** Most bins a day may span; a smaller bin is doubled until it fits. */
export const OROCHI_BINS = 4000;

export interface OrochiLevels {
  poc: number;
  vah: number;
  val: number;
}
export interface OrochiDay {
  from: number;
  /** Last bar (inclusive). */
  to: number;
  levels?: OrochiLevels;
  /** Bin used. */
  bin: number;
}
export interface NakedPoc {
  p: number;
  from: number;
  /** Bar that traded back through it; undefined = still naked. */
  hit?: number;
}
export interface OrochiResult {
  /** Full days, the current one last. */
  days: OrochiDay[];
  naked: NakedPoc[];
  vwap: number[];
  dev: number[];
}

export function orochiProfile(day: readonly Bar[], p: OrochiParams): { levels?: OrochiLevels; bin: number } {
  let lo = Infinity, hi = -Infinity;
  for (const x of day) {
    lo = Math.min(lo, x.l);
    hi = Math.max(hi, x.h);
  }
  let bin = p.bin;
  while ((hi - lo) / bin > OROCHI_BINS) bin *= 2;
  const origin = Math.round(day[0].o / bin) * bin;
  const at = (px: number) => Math.floor((px - origin) / bin);
  const base = at(lo);
  const n = at(hi) - base + 1;
  const vol = new Float64Array(n);
  let total = 0;
  for (const x of day) {
    const a = at(x.l) - base, z = at(x.h) - base;
    for (let j = a; j <= z; j++) vol[j] += x.v / (z - a + 1);
    total += x.v;
  }
  if (!(total > 0)) return { bin };
  let poc = 0;
  for (let j = 1; j < n; j++) if (vol[j] > vol[poc]) poc = j;
  let a = poc, z = poc, acc = vol[poc];
  while (acc < (total * p.va) / 100 && (a > 0 || z < n - 1)) {
    const up = z < n - 1 ? vol[z + 1] : -1, dn = a > 0 ? vol[a - 1] : -1;
    acc += up >= dn ? vol[++z] : vol[--a];
  }
  const px = (j: number) => origin + (base + j) * bin;
  return { bin, levels: { poc: px(poc + 0.5), vah: px(z + 1), val: px(a) } };
}

export function runOrochi(b: readonly Bar[], p: OrochiParams, day: 'utc' | 'cme'): OrochiResult {
  const out: OrochiResult = { days: [], naked: [], vwap: [], dev: [] };
  let live: NakedPoc[] = [];
  let key = NaN, v = 0, pv = 0, pv2 = 0;
  const close = (to: number): OrochiLevels | undefined => {
    const d = out.days[out.days.length - 1];
    if (!d) return undefined;
    d.to = to;
    return Object.assign(d, orochiProfile(b.slice(d.from, to + 1), p)).levels;
  };
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const k = sessionStart(x.t, day, nyOffsetMs);
    // The first day on the chart may be cut: levels start with the next one, as in the script.
    if (i && k !== key) {
      const lv = close(i - 1);
      if (lv) {
        live.push({ p: lv.poc, from: i });
        out.naked.push(live[live.length - 1]);
        if (live.length > p.maxNaked) {
          const old = live.shift()!;
          out.naked = out.naked.filter((q) => q !== old);
        }
      }
      out.days.push({ from: i, to: i, bin: p.bin });
      v = pv = pv2 = 0;
    }
    key = k;
    live = live.filter((q) => {
      if (x.l <= q.p && x.h >= q.p) q.hit = i;
      return q.hit === undefined;
    });
    const typ = (x.h + x.l + x.c) / 3;
    v += x.v;
    pv += typ * x.v;
    pv2 += typ * typ * x.v;
    const on = out.days.length > 0 && v > 0;
    out.vwap.push(on ? pv / v : NaN);
    out.dev.push(on ? Math.sqrt(Math.max(pv2 / v - (pv / v) ** 2, 0)) : NaN);
  }
  close(b.length - 1);
  return out;
}
