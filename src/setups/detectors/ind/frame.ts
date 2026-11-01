/**
 * Small framework shared by the indicator / named-system detectors.
 *
 * A detector is written as `at(c, s, i, p)`: a pure evaluation of bar i over precomputed series `c`.
 * The framework evaluates the LAST CLOSED bar only (ctx.forming is never read, so triggered signals cannot
 * repaint), finds the anchor of a forming streak, validates/normalises the stop (structure first, else
 * k×ATR; always on the losing side), merges structure targets with 1R/2R/3R (nearest first), scores the
 * setup from the confirmations that hold and builds the SetupSignal with a stable id.
 */
import { Detector, Dir, Params, ParamDef, RiskClass, SetupContext, SetupSignal, Style } from '../../types';
import { confluenceScore, Factor, htfAligned } from './filters';
import { isNum } from './math';
import { Series, seriesOf } from './series';

export type Family = 'Technical indicator' | 'Breakout & momentum' | 'Mean reversion' | 'Named system' | 'Regime & confluence' | 'Social media' | 'Quant edge';
export type Kind = 'trend' | 'reversion' | 'breakout';

export interface Cand {
  dir: Dir;
  state: 'forming' | 'triggered';
  /** Default: triggered → market at the close of bar i; forming → must be given (stop/limit level). */
  entryType?: 'market' | 'limit' | 'stop';
  entry?: number;
  zone?: [number, number];
  /** Proposed stop (structure ± buffer). Replaced by fallbackAtr×ATR when missing / on the wrong side. */
  stop: number;
  /** Structure targets (bands, swings, pivots, measured moves). R-multiples are added automatically. */
  targets?: number[];
  /** Skip automatic swing-pivot targets. */
  noAutoTargets?: boolean;
  /** Use exactly these targets (no structure merge, no R-multiples) — e.g. a strict 1:2 or a fixed $ target. */
  fixedTargets?: number[];
  reasons: string[];
  waitingFor?: string[];
  /** Detector-specific confirmations used in the score: [label, holds]. null = not applicable. */
  checks?: [string, boolean | null][];
  how: string;
  invalidation: string;
  management: string;
  /** Bar index for the id anchor. Default: triggered → i; forming → start of the forming streak. */
  anchor?: number;
  expires?: number;
  meta?: Record<string, number | string>;
}

export interface Spec<C> {
  id: string;
  name: string;
  family: Family;
  summary: string;
  style: Style[];
  risk?: RiskClass;
  /** Venues it applies to; undefined = all. */
  venues?: string[];
  minBars: number;
  params: ParamDef[];
  kind: Kind;
  /** k in the k×ATR fallback stop (default 1.5). */
  fallbackAtr?: number;
  /** Stops wider than this many ATR are capped (default 6). */
  maxRiskAtr?: number;
  /** Stops tighter than this many ATR are widened (default 0.25). */
  minRiskAtr?: number;
  /** How far back a forming streak is followed to find its anchor (default 12). */
  streak?: number;
  prep(s: Series, p: Params, ctx: SetupContext): C;
  at(c: C, s: Series, i: number, p: Params): Cand | Cand[] | null | undefined;
}

// ── param helpers ────────────────────────────────────────────────────────────

export const num = (p: Params, k: string): number => Number(p[k]);
export const bool = (p: Params, k: string): boolean => p[k] === true || p[k] === 'true';
export const str = (p: Params, k: string): string => String(p[k]);
export const nParam = (key: string, label: string, def: number, min: number, max: number, step = 1): ParamDef => ({ key, label, type: 'number', default: def, min, max, step });
export const bParam = (key: string, label: string, def: boolean): ParamDef => ({ key, label, type: 'boolean', default: def });
export const sParam = (key: string, label: string, def: string, options: string[]): ParamDef => ({ key, label, type: 'select', default: def, options });

// ── text helpers ─────────────────────────────────────────────────────────────

/** Compact price formatting (6 significant digits). */
export const fp = (x: number): string => (isNum(x) ? String(Number(x.toPrecision(6))) : '—');
export const f1 = (x: number): string => (isNum(x) ? x.toFixed(1) : '—');
export const side = (d: Dir): string => (d === 'long' ? 'Buy' : 'Sell');
export const isLong = (d: Dir): boolean => d === 'long';
export const sg = (d: Dir): number => (d === 'long' ? 1 : -1);

/** Concrete scale-out / breakeven / trailing plan. */
export function mgmt(trail: string, extra = '', timeBars = 0): string {
  let t = `Take 50% at TP1 and move the stop to breakeven; take 25% more at TP2; trail the last 25% ${trail}.`;
  if (extra) t += ` ${extra}`;
  if (timeBars > 0) t += ` Time stop: exit if TP1 is not reached within ${timeBars} bars.`;
  return t;
}

// ── series helpers ───────────────────────────────────────────────────────────

/** +1 when a crosses above b on bar i, −1 when below, else 0. */
export function cross(a: number[], b: number[] | number, i: number): number {
  if (i < 1) return 0;
  const b0 = typeof b === 'number' ? b : b[i];
  const b1 = typeof b === 'number' ? b : b[i - 1];
  const a0 = a[i];
  const a1 = a[i - 1];
  if (!isNum(a0) || !isNum(a1) || !isNum(b0) || !isNum(b1)) return 0;
  if (a1 <= b1 && a0 > b0) return 1;
  if (a1 >= b1 && a0 < b0) return -1;
  return 0;
}

/** Lowest low (long) / highest high (short) over the last `look` bars ending at i, ± buf·ATR. */
export function swingStop(s: Series, i: number, dir: Dir, look: number, buf = 0.2): number {
  const a = s.atr(14)[i];
  const j0 = Math.max(0, i - look + 1);
  let x = dir === 'long' ? Infinity : -Infinity;
  for (let j = j0; j <= i; j++) x = dir === 'long' ? Math.min(x, s.l[j]) : Math.max(x, s.h[j]);
  return dir === 'long' ? x - buf * a : x + buf * a;
}

/** Stop just beyond a given structural price. */
export function beyond(s: Series, i: number, dir: Dir, price: number, buf = 0.2): number {
  const a = s.atr(14)[i];
  return dir === 'long' ? price - buf * a : price + buf * a;
}

/** Relative volume of bar i vs the average of the `len` bars before it (NaN without volume). */
export function rvol(s: Series, i: number, len = 20): number {
  if (!s.hasVolume || i < len) return NaN;
  const a = s.sma(len, 'v')[i - 1];
  return a > 0 ? s.v[i] / a : NaN;
}

/** Bars since cond(j) was last true, scanning back at most `max` bars from i (inclusive). −1 if never. */
export function barsSince(i: number, max: number, cond: (j: number) => boolean): number {
  for (let k = 0; k <= max && i - k >= 0; k++) if (cond(i - k)) return k;
  return -1;
}

// ── rounding ─────────────────────────────────────────────────────────────────

function decimalsOf(tick: number): number {
  if (!(tick > 0)) return 10;
  const s = String(tick);
  const e = s.indexOf('e-');
  if (e >= 0) return Number(s.slice(e + 2)) + (s.indexOf('.') >= 0 ? s.indexOf('e') - s.indexOf('.') - 1 : 0);
  const d = s.indexOf('.');
  return d < 0 ? 0 : s.length - d - 1;
}

function rounder(tick: number): (x: number, mode?: 'up' | 'down') => number {
  if (!(tick > 0)) return (x) => x;
  const dec = Math.min(12, decimalsOf(tick));
  return (x, mode) => {
    const q = x / tick;
    const r = mode === 'up' ? Math.ceil(q - 1e-9) : mode === 'down' ? Math.floor(q + 1e-9) : Math.round(q);
    return Number((r * tick).toFixed(dec));
  };
}

// ── detector factory ─────────────────────────────────────────────────────────

const asArr = (x: Cand | Cand[] | null | undefined): Cand[] => (x == null ? [] : Array.isArray(x) ? x : [x]);

export function paramsWithDefaults(defs: ParamDef[], p: Params | undefined): Params {
  const out: Params = {};
  for (const d of defs) {
    const v = p?.[d.key];
    out[d.key] = v === undefined ? d.default : d.type === 'number' && !Number.isFinite(Number(v)) ? d.default : v;
  }
  return out;
}

export function make<C>(spec: Spec<C>): Detector {
  return {
    id: spec.id,
    name: spec.name,
    family: spec.family,
    summary: spec.summary,
    style: spec.style,
    risk: spec.risk ?? 'normal',
    ...(spec.venues ? { venues: spec.venues } : {}),
    minBars: spec.minBars,
    params: spec.params,
    detect(ctx: SetupContext, raw: Params): SetupSignal[] {
      if (ctx.bars.length < spec.minBars) return [];
      if (spec.venues && !spec.venues.includes(ctx.venue)) return [];
      const p = paramsWithDefaults(spec.params, raw);
      const s = seriesOf(ctx.bars);
      const i = s.n - 1;
      const a = s.atr(14)[i];
      if (!(a > 0)) return [];
      const c = spec.prep(s, p, ctx);
      const cands = asArr(spec.at(c, s, i, p));
      if (cands.length === 0) return [];
      const best = new Map<Dir, SetupSignal>();
      for (const cand of cands) {
        if (cand.state === 'forming' && cand.anchor === undefined) {
          cand.anchor = streakStart(spec, c, s, i, p, cand.dir);
          if (cand.anchor < 0) continue; // forming for longer than the streak window: stale, stop re-announcing it
        }
        const sig = finalize(spec, ctx, s, i, a, cand);
        if (!sig) continue;
        const prev = best.get(sig.dir);
        if (!prev || (prev.state === 'forming' && sig.state === 'triggered') || (prev.state === sig.state && sig.score > prev.score)) best.set(sig.dir, sig);
      }
      return [...best.values()];
    },
  };
}

/**
 * First bar of the current uninterrupted forming streak (so the id stays stable while the setup forms).
 * Returns −1 when the streak is longer than the window: the setup is stale and is not re-announced.
 */
function streakStart<C>(spec: Spec<C>, c: C, s: Series, i: number, p: Params, dir: Dir): number {
  const max = spec.streak ?? 15;
  let anchor = i;
  for (let j = i - 1; j >= 1; j--) {
    if (i - j > max) return -1;
    const prev = asArr(spec.at(c, s, j, p)).find((x) => x.dir === dir && x.state === 'forming');
    if (!prev) return anchor;
    if (prev.anchor !== undefined) return prev.anchor;
    anchor = j;
  }
  return anchor;
}

function finalize<C>(spec: Spec<C>, ctx: SetupContext, s: Series, i: number, a: number, cand: Cand): SetupSignal | null {
  const long = cand.dir === 'long';
  const g = long ? 1 : -1;
  const close = s.c[i];
  const rnd = rounder(ctx.tick);
  const tick = ctx.tick > 0 ? ctx.tick : 0;
  const type = cand.entryType ?? (cand.state === 'triggered' ? 'market' : 'stop');
  let entry = cand.entry ?? close;
  if (!isNum(entry)) return null;
  entry = rnd(entry);

  // Stop: structure first; fall back to k×ATR when missing / wrong side; keep ≥ 0.25 ATR and ≤ maxRisk ATR.
  const notes: string[] = [];
  let stop = cand.stop;
  const fb = (spec.fallbackAtr ?? 1.5) * a;
  if (!isNum(stop) || g * (entry - stop) <= 0) {
    stop = entry - g * fb;
    notes.push(`stop = ${spec.fallbackAtr ?? 1.5}×ATR (no structure on the losing side)`);
  }
  const minR = (spec.minRiskAtr ?? 0.25) * a;
  if (g * (entry - stop) < minR) stop = entry - g * minR;
  const maxR = (spec.maxRiskAtr ?? 6) * a;
  if (g * (entry - stop) > maxR) {
    stop = entry - g * maxR;
    notes.push(`structure stop capped at ${spec.maxRiskAtr ?? 6}×ATR`);
  }
  stop = rnd(stop, long ? 'down' : 'up');
  if (g * (entry - stop) <= 0) stop = entry - g * Math.max(tick, minR);
  const R = Math.abs(entry - stop);

  // Targets: structure (detector + nearest confirmed swing pivots) merged with 1R/2R/3R.
  const lv: { px: number; st: boolean }[] = [];
  let nearestStruct = Infinity;
  const addStruct = (x: number) => {
    if (!isNum(x)) return;
    const dist = g * (x - entry);
    if (dist <= 0) return;
    nearestStruct = Math.min(nearestStruct, dist);
    if (dist >= 0.5 * R) lv.push({ px: x, st: true });
  };
  for (const x of cand.targets ?? []) addStruct(x);
  if (!cand.noAutoTargets) {
    const pl = s.pivotList(3, 3);
    const idx = long ? pl.hi : pl.lo;
    const arr = long ? s.h : s.l;
    let added = 0;
    let lastPx = entry;
    // Walk back from the newest pivot, collect up to 2 levels beyond entry that are nearer each time.
    const cand2: number[] = [];
    for (let k = idx.length - 1; k >= 0 && i - idx[k] <= 200; k--) {
      const px = arr[idx[k]];
      if (g * (px - entry) > 0) cand2.push(px);
    }
    cand2.sort((x, y) => g * (x - y));
    for (const px of cand2) {
      if (added >= 2) break;
      if (g * (px - lastPx) < 0.25 * R && added > 0) continue;
      addStruct(px);
      lastPx = px;
      added++;
    }
  }
  for (let k = 1; k <= 3; k++) lv.push({ px: entry + g * k * R, st: false });
  lv.sort((x, y) => g * (x.px - y.px));
  const kept: { px: number; st: boolean }[] = [];
  for (const t of lv) {
    const prev = kept[kept.length - 1];
    if (prev && Math.abs(t.px - prev.px) < 0.2 * R) {
      if (t.st && !prev.st) kept[kept.length - 1] = t;
      continue;
    }
    kept.push(t);
  }
  const targets: number[] = [];
  if (cand.fixedTargets) {
    kept.length = 0;
    for (const x of cand.fixedTargets) if (isNum(x) && g * (x - entry) > 0) kept.push({ px: x, st: true });
    kept.sort((x, y) => g * (x.px - y.px));
    if (kept.length === 0) kept.push({ px: entry + g * 2 * R, st: false });
  }
  for (const t of kept.slice(0, 4)) {
    let x = rnd(t.px);
    if (g * (x - entry) <= 0) x = entry + g * Math.max(tick, 0.1 * R);
    if (targets.length === 0 || g * (x - targets[targets.length - 1]) > 0) targets.push(x);
  }
  const rr = isFinite(nearestStruct) ? nearestStruct / R : NaN;

  // Score: detector confirmations + common confirmations (trend, ADX, volume, R:R, stop distance, HTF).
  const factors: Factor[] = [];
  for (const [label, ok] of cand.checks ?? []) factors.push({ label, ok });
  const e50 = s.ema(50)[i];
  const e200 = s.ema(200)[i];
  const dm = s.dmi(14);
  const adx = dm.adx[i];
  const diOk = long ? dm.plus[i] > dm.minus[i] : dm.minus[i] > dm.plus[i];
  if (spec.kind !== 'reversion') {
    const trendOk = isNum(e200) ? g * (close - e50) > 0 && g * (e50 - e200) > 0 : isNum(e50) ? g * (close - e50) > 0 : null;
    factors.push({ label: `Trend filter: price ${long ? 'above' : 'below'} EMA50${isNum(e200) ? ` and EMA50 ${long ? 'above' : 'below'} EMA200` : ''}`, ok: trendOk });
    factors.push({ label: `ADX ${f1(adx)} ≥ 20 with ${long ? '+DI > −DI' : '−DI > +DI'}`, ok: isNum(adx) ? adx >= 20 && diOk : null });
  } else {
    factors.push({ label: `No strong opposing trend (ADX ${f1(adx)} < 30 or DI aligned)`, ok: isNum(adx) ? adx < 30 || diOk : null });
  }
  const rv = rvol(s, i);
  factors.push({ label: `Volume ${f1(rv)}× the 20-bar average (≥ 1.2×)`, ok: isNum(rv) ? rv >= 1.2 : null });
  factors.push({ label: isNum(rr) ? `Room to the nearest structure ${rr.toFixed(1)}R (≥ 1.5R)` : 'Open space: no opposing structure within 200 bars', ok: isNum(rr) ? rr >= 1.5 : true });
  factors.push({ label: `Stop ${(R / a).toFixed(1)}×ATR from entry (≤ 2.5×ATR)`, ok: R <= 2.5 * a });
  factors.push({ label: `Higher-timeframe bias ${long ? 'bullish' : 'bearish'}`, ok: htfAligned(ctx, cand.dir) });
  const conf = confluenceScore(factors);
  let score = Math.round(30 + (70 * conf.score) / 100);
  if (cand.state === 'forming') score = Math.round(score * 0.85);
  score = Math.max(0, Math.min(100, score));

  const reasons = [...cand.reasons];
  for (const m of conf.met) if (!reasons.includes(m)) reasons.push(m);
  let waitingFor: string[] | undefined;
  if (cand.state === 'forming') waitingFor = cand.waitingFor && cand.waitingFor.length ? cand.waitingFor : ['A closed bar confirming the trigger'];

  const anchorIdx = Math.max(0, Math.min(i, cand.anchor ?? i));
  const tpTxt = targets.map(fp).join(' / ');
  const how = `${cand.how} Entry ${type === 'market' ? '≈' : type === 'stop' ? 'stop at' : 'limit at'} ${fp(entry)}, stop ${fp(stop)} (${(R / a).toFixed(1)}×ATR${notes.length ? '; ' + notes.join('; ') : ''}), targets ${tpTxt}.`;

  return {
    id: `${spec.id}:${cand.dir}:${s.t[anchorIdx]}`,
    detector: spec.id,
    dir: cand.dir,
    state: cand.state,
    score,
    entry: cand.zone ? { type, price: entry, zone: cand.zone } : { type, price: entry },
    stop,
    targets,
    reasons,
    waitingFor,
    how,
    invalidation: cand.invalidation,
    management: cand.management,
    barTime: s.t[anchorIdx],
    expiresInBars: cand.state === 'forming' ? (cand.expires ?? 5) : undefined,
    meta: {
      atr: Number(a.toPrecision(6)),
      riskAtr: Number((R / a).toFixed(2)),
      rr: isNum(rr) ? Number(rr.toFixed(2)) : 'open',
      confirmations: `${conf.aligned}/${conf.total}`,
      ...(conf.missing.length ? { missing: conf.missing.join('; ') } : {}),
      ...(cand.meta ?? {}),
    },
  };
}

// ── mirrored price views (write long logic once, run it on negated prices for shorts) ──

export interface PxView {
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  /** +1 for the long view, −1 for the negated short view. Real price = g · view price. */
  g: 1 | -1;
}

export function pxView(s: Series, dir: Dir): PxView {
  if (dir === 'long') return s.get('view:L', (): PxView => ({ o: s.o, h: s.h, l: s.l, c: s.c, g: 1 }));
  return s.get('view:S', (): PxView => ({ o: s.o.map((x) => -x), h: s.l.map((x) => -x), l: s.h.map((x) => -x), c: s.c.map((x) => -x), g: -1 }));
}

/** Negated copy of an indicator array for the short view (memoised under key). */
export function negOf(s: Series, key: string, arr: number[], dir: Dir): number[] {
  return dir === 'long' ? arr : s.get(`neg:${key}`, () => arr.map((x) => -x));
}

/** The market actually moved: the close range of the last `len` bars is ≥ k × ATR (oscillators are scale-free and fire on dead-flat noise otherwise). */
export function moved(s: Series, i: number, len = 20, k = 1): boolean {
  const r = s.hh(len, 'c')[i] - s.ll(len, 'c')[i];
  return r >= k * s.atr(14)[i];
}

/** True when some close in [j − look, j − 1] was ≥ k×ATR beyond `ma` on the trend side (price was extended → this is a pullback). */
export function wasExtended(s: Series, ma: number[], j: number, dir: Dir, look = 10, k = 0.5): boolean {
  const at = s.atr(14);
  for (let q = Math.max(0, j - look); q < j; q++) if ((dir === 'long' ? s.c[q] - ma[q] : ma[q] - s.c[q]) >= k * at[q]) return true;
  return false;
}

/** Index of the highest high (long) / lowest low (short) in [i − len + 1, i] (latest on ties). */
export function argExt(s: Series, i: number, len: number, dir: Dir): number {
  let k = i;
  for (let j = Math.max(0, i - len + 1); j <= i; j++) if (dir === 'long' ? s.h[j] >= s.h[k] : s.l[j] <= s.l[k]) k = j;
  return k;
}

/**
 * Hysteresis flip: st(j) is +1 / −1 when a condition is decisively true on one side (e.g. fast − slow ≥ m·ATR)
 * and 0 while undecided. Returns the new side when bar i is decisive and the most recent decisive bar before it
 * was on the other side; 0 otherwise. Kills micro-whipsaws in flat markets without delaying real crosses
 * by more than the margin.
 */
export function flip(i: number, st: (j: number) => number, back = 300): number {
  const s0 = st(i);
  if (!s0) return 0;
  for (let j = i - 1; j >= Math.max(0, i - back); j--) {
    const sj = st(j);
    if (sj) return sj !== s0 ? s0 : 0;
  }
  return 0;
}

/** State function for "a vs b with a margin of m × ATR(14)". */
export function sideState(s: Series, a: number[], b: number[] | number, m: number): (j: number) => number {
  const at = s.atr(14);
  return (j) => {
    const d = a[j] - (typeof b === 'number' ? b : b[j]);
    if (!isNum(d) || !isNum(at[j])) return 0;
    return d >= m * at[j] ? 1 : d <= -m * at[j] ? -1 : 0;
  };
}
