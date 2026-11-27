/**
 * Parameter optimizer for one Report strategy: tries combinations of its inputs (the same saved settings its chart
 * window and the Report read — src/report/strategyInputs.ts) on the Report's markets and ranks them honestly.
 *
 * - Exact: every combination runs the strategy's own Report code (ReportStrategy.run). Its values are written for a
 *   moment — the store keys in localStorage, the Indicator-settings sections in memory — and put back inside ONE
 *   synchronous step (apply → run → restore), so nothing else in the app (chart, scanners, alerts) can ever see them.
 * - Honest: the period is split; combinations are ranked on the in-sample part only (the first `split`), and the
 *   out-of-sample part (the rest, never used to choose) shows whether the choice held. The more combinations tried,
 *   the more the best in-sample one is luck: the result says how many were tried and compares the winner's
 *   out-of-sample with the current settings'.
 */
import type { CrtBar } from '../indicators/crt';
import { overrideSection } from '../ui/indicatorSettings';
import { OptStats, statsOf } from './optimizer';
import type { ReportStrategy, RunCtx } from './strategies';

/** One input to vary: where it is stored and the values to try. */
export interface ParamAxis {
  label: string;
  values: unknown[];
  target: { kind: 'store'; key: string; path: string; k: string } | { kind: 'section'; section: string; k: string };
  /** The input's step and limits (numbers): the finer pass stays on them. */
  step?: number;
  min?: number;
  max?: number;
}
export interface ParamMarket {
  bars: CrtBar[];
  symbol: string;
  venue: string;
  tf: number;
  ctx?: RunCtx;
}
export type ParamRank = 'expectancy' | 'total' | 'pf' | 'sharpe' | 'score';
export const PARAM_RANK: Array<[ParamRank, string]> = [
  ['score', 'Score (edge × consistency)'],
  ['expectancy', 'Avg R per trade'],
  ['total', 'Total R'],
  ['pf', 'Profit factor'],
  ['sharpe', 'Sharpe (per trade)'],
];
export interface ParamRow {
  values: unknown[];
  /** In-sample (ranked on), out-of-sample (never used to choose) and the whole period. */
  is: OptStats;
  oos: OptStats;
  all: OptStats;
  /** The current saved settings. */
  current: boolean;
  /** Its trades (R and fill time, in time order): for the walk-forward. */
  pts: Array<{ r: number; t: number }>;
}
export interface ParamResult {
  axes: ParamAxis[];
  rows: ParamRow[];
  tested: number;
  /** All combinations of the ranges (more than tested when sampled). */
  space: number;
  splitAt: number;
  from: number;
  to: number;
  markets: number;
}

const readJson = (key: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** Apply one combination; returns the restore function. Synchronous; never fires a settings event. */
export function applyCombo(axes: readonly ParamAxis[], values: readonly unknown[]): () => void {
  const undo: Array<() => void> = [];
  const keys = new Map<string, string | null>();
  try {
    for (let a = 0; a < axes.length; a++) {
      const t = axes[a].target;
      const v = values[a];
      if (t.kind === 'section') {
        if (typeof v === 'number' || typeof v === 'boolean') {
          const u = overrideSection(t.section, t.k, v);
          if (u) undo.push(u);
        }
        continue;
      }
      if (!keys.has(t.key)) keys.set(t.key, localStorage.getItem(t.key));
      const all = readJson(t.key);
      if (t.path) {
        const sub = all[t.path] && typeof all[t.path] === 'object' ? { ...(all[t.path] as Record<string, unknown>) } : {};
        sub[t.k] = v;
        all[t.path] = sub;
      } else all[t.k] = v;
      localStorage.setItem(t.key, JSON.stringify(all));
    }
  } catch {
    /* storage unavailable: run with what is applied */
  }
  return () => {
    for (const u of undo.reverse()) u();
    for (const [k, prev] of keys) {
      try {
        if (prev === null) localStorage.removeItem(k);
        else localStorage.setItem(k, prev);
      } catch {
        /* storage unavailable */
      }
    }
  };
}

/** Every combination of the axes' values (row-major), or a deterministic sample of `max` when there are more. */
export function combos(axes: readonly ParamAxis[], max: number, current: readonly unknown[], seed = 7): { list: unknown[][]; space: number } {
  const space = axes.reduce((s, a) => s * Math.max(1, a.values.length), 1);
  const at = (idx: number) => {
    const out: unknown[] = [];
    let r = idx;
    for (let a = axes.length - 1; a >= 0; a--) {
      const n = Math.max(1, axes[a].values.length);
      out[a] = axes[a].values[r % n];
      r = Math.floor(r / n);
    }
    return out;
  };
  const key = (v: readonly unknown[]) => JSON.stringify(v);
  const list: unknown[][] = [current.slice()];
  const seen = new Set([key(current)]);
  if (space <= max) {
    for (let i = 0; i < space; i++) {
      const c = at(i);
      if (!seen.has(key(c))) {
        seen.add(key(c));
        list.push(c);
      }
    }
    return { list, space };
  }
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  for (let tries = 0; list.length < max && tries < max * 20; tries++) {
    const c = at(Math.floor(rnd() * space));
    if (!seen.has(key(c))) {
      seen.add(key(c));
      list.push(c);
    }
  }
  return { list, space };
}

/** The value a stats object is ranked by (higher = better). */
export const rankValue = (s: OptStats, by: ParamRank): number => {
  const fin = (x: number) => (Number.isFinite(x) ? x : x > 0 ? 1e6 : -1e6);
  return by === 'expectancy' ? s.meanR : by === 'total' ? s.sumR : by === 'pf' ? fin(s.pf) : by === 'sharpe' ? s.sharpe : s.score;
};

/** The search as steps (one combination each), for a UI that stays responsive and can stop. */
export function* paramSearchSteps(
  st: ReportStrategy,
  axes: readonly ParamAxis[],
  markets: readonly ParamMarket[],
  o: { from: number; to: number; current: unknown[]; split?: number; max?: number },
): Generator<{ done: number; total: number }, ParamResult> {
  const splitAt = o.from + (o.to - o.from) * (o.split ?? 0.7);
  const { list, space } = combos(axes, o.max ?? 300, o.current);
  const rows: ParamRow[] = [];
  const curKey = JSON.stringify(o.current);
  for (let c = 0; c < list.length; c++) {
    const values = list[c];
    const pts: Array<{ r: number; t: number }> = [];
    // Apply → run → restore in one synchronous step: nothing else can read the temporary values.
    const restore = applyCombo(axes, values);
    try {
      for (const m of markets) {
        let trades;
        try {
          trades = st.run(m.bars, m.symbol, m.venue, m.tf, m.ctx);
        } catch {
          continue;
        }
        for (const t of trades) if (!t.open && t.tFill >= o.from && t.tFill < o.to && Number.isFinite(t.r)) pts.push({ r: t.r, t: t.tFill });
      }
    } finally {
      restore();
    }
    pts.sort((a, b) => a.t - b.t);
    const isPts = pts.filter((p) => p.t < splitAt);
    const oosPts = pts.filter((p) => p.t >= splitAt);
    rows.push({ values, is: statsOf(isPts, Infinity), oos: statsOf(oosPts, -Infinity), all: statsOf(pts, splitAt), current: JSON.stringify(values) === curKey, pts });
    yield { done: c + 1, total: list.length };
  }
  return { axes: axes.slice(), rows, tested: list.length, space, splitAt, from: o.from, to: o.to, markets: markets.length };
}

/** Rows ranked by the in-sample statistic (≥ minTrades in-sample; the current settings always listed). */
export function rankParamRows(res: ParamResult, by: ParamRank, minTrades: number): ParamRow[] {
  return res.rows
    .filter((r) => r.is.n >= minTrades || r.current)
    .sort((a, b) => rankValue(b.is, by) - rankValue(a.is, by) || b.is.n - a.is.n);
}

/** A strategy input as the optimizer sees it (from strategyInputs: a store field or an Indicator-settings field). */
export interface ParamInput {
  label: string;
  target: ParamAxis['target'];
  type: 'num' | 'bool' | 'select';
  cur: unknown;
  min?: number;
  max?: number;
  step?: number;
  opts?: unknown[];
}

/**
 * Automatic ranges: numbers get 5 values around the current one (±50 %, at least ±2 steps, inside the input's
 * limits, snapped to its step), switches both states, choices every option.
 */
export function autoValues(inp: ParamInput, n = 5): unknown[] {
  if (inp.type === 'bool') return [inp.cur === true, inp.cur !== true];
  if (inp.type === 'select') return inp.opts && inp.opts.length ? [inp.cur, ...inp.opts.filter((o) => o !== inp.cur)] : [inp.cur];
  const cur = Number(inp.cur);
  if (!Number.isFinite(cur)) return [inp.cur];
  const step = inp.step && inp.step > 0 ? inp.step : Math.abs(cur) >= 1 ? 1 : 0.1;
  const span = Math.max(Math.abs(cur) * 0.5, 2 * step);
  const lo = Math.max(inp.min ?? -Infinity, cur - span);
  const hi = Math.min(inp.max ?? Infinity, cur + span);
  const raw = Array.from({ length: n }, (_, i) => lo + ((hi - lo) * i) / Math.max(1, n - 1));
  const dec = Math.max(0, Math.min(8, Math.ceil(-Math.log10(step) + 1e-9)));
  const snap = (v: number) => Number((Math.round(v / step) * step).toFixed(dec));
  const out = [...new Set([cur, ...raw.map(snap)])].filter((v) => (inp.min === undefined || v >= inp.min) && (inp.max === undefined || v <= inp.max));
  return out.sort((a, b) => a - b);
}

/**
 * Coarse → fine: around the best `top` in-sample combinations, each number gets its neighbours at half the spacing of
 * the first pass (choices and switches keep the best rows' values). The second pass searches only there.
 */
export function refineAxes(res: ParamResult, by: ParamRank, minTrades: number, top = 3): ParamAxis[] {
  const best = rankParamRows(res, by, minTrades).filter((r) => r.is.n >= minTrades).slice(0, top);
  if (!best.length) return res.axes;
  return res.axes.map((ax, a) => {
    const nums = ax.values.filter((v): v is number => typeof v === 'number').sort((x, y) => x - y);
    const vals = new Set<unknown>(best.map((r) => r.values[a]));
    if (nums.length >= 2) {
      const gap = Math.min(...nums.slice(1).map((v, i) => v - nums[i]).filter((g) => g > 0));
      const dec = Math.max(0, Math.min(8, Math.ceil(-Math.log10(gap / 2) + 1e-9)) + 1);
      for (const r of best) {
        const v = r.values[a];
        if (typeof v !== 'number') continue;
        for (const d of [-gap / 2, gap / 2]) {
          let x = Number((v + d).toFixed(dec));
          // Snap to the input's step (a whole-number input never gets 2.5) and stay inside its limits.
          if (ax.step && ax.step > 0) {
            const sd = Math.max(0, Math.min(8, Math.ceil(-Math.log10(ax.step) + 1e-9)));
            x = Number((Math.round(x / ax.step) * ax.step).toFixed(sd));
          }
          if ((ax.min !== undefined && x < ax.min) || (ax.max !== undefined && x > ax.max)) continue;
          vals.add(x);
        }
      }
    }
    return { ...ax, values: [...vals] };
  });
}

/**
 * Walk-forward of choosing parameters: the period is cut into folds + 1 parts; before each fold the combination with
 * the best stat on everything before it (anchored) is chosen and traded on the fold. The joined fold trades are what
 * re-optimising this way would really have made — compared with keeping the current settings over the same folds.
 */
export function paramWalkForward(res: ParamResult, by: ParamRank, minTrades: number, folds = 4): { picks: string[]; wfR: number[]; currentR: number[]; wfMean: number; currentMean: number; positive: number } {
  const span = (res.to - res.from) / (folds + 1);
  const picks: string[] = [];
  const wfR: number[] = [];
  const currentR: number[] = [];
  const cur = res.rows.find((r) => r.current);
  for (let f = 1; f <= folds; f++) {
    const a = res.from + f * span;
    const b = f === folds ? res.to : a + span;
    let best: ParamRow | undefined;
    let bv = -Infinity;
    for (const r of res.rows) {
      const before = r.pts.filter((p) => p.t < a);
      if (before.length < minTrades) continue;
      const v = rankValue(statsOf(before, Infinity), by);
      if (v > bv) {
        bv = v;
        best = r;
      }
    }
    picks.push(best ? JSON.stringify(best.values) : '');
    wfR.push(best ? best.pts.filter((p) => p.t >= a && p.t < b).reduce((s, p) => s + p.r, 0) : 0);
    currentR.push(cur ? cur.pts.filter((p) => p.t >= a && p.t < b).reduce((s, p) => s + p.r, 0) : 0);
  }
  const n = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  return { picks, wfR, currentR, wfMean: n(wfR) / Math.max(1, folds), currentMean: n(currentR) / Math.max(1, folds), positive: wfR.filter((x) => x > 0).length };
}

/** Values to try around a number: `n` steps of `step` centred on `cur`, inside [min, max]. */
export function numRange(cur: number, step: number, min: number | undefined, max: number | undefined, n = 5): number[] {
  const out: number[] = [];
  const half = Math.floor(n / 2);
  const dec = Math.max(0, Math.min(8, Math.ceil(-Math.log10(step) + 1e-9)));
  for (let i = -half; i <= half; i++) {
    const v = Number((cur + i * step).toFixed(dec));
    if ((min === undefined || v >= min) && (max === undefined || v <= max) && !out.includes(v)) out.push(v);
  }
  return out.length ? out : [cur];
}
/** Values from `from` to `to` by `step` (at most 50). */
export function stepRange(from: number, to: number, step: number): number[] {
  if (!(step > 0) || !Number.isFinite(from) || !Number.isFinite(to)) return [from];
  const dec = Math.max(0, Math.min(8, Math.ceil(-Math.log10(step) + 1e-9)));
  const out: number[] = [];
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  for (let v = lo; v <= hi + step / 1e6 && out.length < 50; v += step) out.push(Number(v.toFixed(dec)));
  return out;
}
