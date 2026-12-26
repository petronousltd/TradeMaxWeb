/**
 * ERL / IRL context layer for any signal-producing indicator (the "ERL/IRL versions"). Pure and DOM-free.
 * Each indicator's adapter (src/ui/erlIrl/adapters/*.ts) turns its engine's output into generic signals
 * {dir, bar i, entry, stop, target, limit}; this module grades them against higher-timeframe liquidity as of that bar
 * and re-targets them, then simulates the ORIGINAL and the ERL/IRL version with the same rules so they compare fairly.
 *
 * Higher timeframe (HTF; auto from the chart timeframe), closed candles only:
 *  - ERL: fractal swings (htfPivot each side), "taken" by the first later price beyond them.
 *  - IRL: fair value gaps ≥ fvgMinAtr × ATR, "filled" by a later trade through the far side, "invalid" on a close through.
 *  - Bias: +1 after a close above the last confirmed swing high, −1 after a close below the last swing low.
 * Context of a signal (bullish; bearish mirrored), using only bars up to the signal bar i; the window = the bars of the
 * last `lookbackHtf` HTF candles up to i:
 *  - At IRL: an unfilled bullish FVG (formed by an HTF candle closed at or before i) that price traded into inside the
 *    window, without a close below its bottom since it formed, with bar i closing above its bottom.
 *  - After an ERL sweep: a confirmed swing low that was still untaken when the window began, traded below inside the
 *    window, with bar i closing back above it.
 *  - Grade A+: (at IRL and bias aligned) or (after an ERL sweep and (at IRL or bias aligned)); A: at IRL or after an ERL
 *    sweep; "—": no context.
 *  - Draw (the ERL/IRL target): after an ERL sweep → the nearest unfilled bearish FVG above the entry (IRL), else the
 *    nearest untaken swing high (ERL); at IRL → the nearest untaken swing high, capped at an unfilled bearish FVG that
 *    sits between the entry and it (conflict → the conservative target). No context → the original target.
 *    targetMode 'orig' (the default) keeps the original target, so the grade only filters; 'draw' re-targets to the
 *    draw, used only when it gives ≥ minRR.
 * Simulation (both versions): limit signals fill when a later bar (from i + 1, within entryBars) trades through the entry
 * and are cancelled if the target trades first; market signals fill at bar i. A bar touching the stop and the target
 * counts the stop; the target counts from the bar after the fill; maxHold bars then the close. The ERL/IRL version
 * takes only signals graded ≥ minGrade.
 */
import { DAY, HOUR, TF_WEEK } from '../core/timeframes';
import { aggregate } from './poiCisd';

export interface EiBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}

/** One trade idea from an indicator, decided on the close of bar i. */
export interface EiSignal {
  /** Stable id (for alerts / dedupe). */
  key: string;
  dir: 1 | -1;
  i: number;
  entry: number;
  stop: number;
  target: number;
  /** true: a limit from bar i + 1; false: filled at bar i's close (entry = that close). */
  limit: boolean;
  /** Short label, e.g. "QM", "EB 0.5". */
  label?: string;
  /** The engine's own result in R, when it reports one (shown for reference). */
  engineR?: number;
}

export type EiGrade = 'A+' | 'A' | '—';
export type EiMinGrade = 'A+' | 'A' | 'all';

export interface EiParams {
  /** HTF in ms; 0 = auto from the chart timeframe. */
  htf: number;
  htfPivot: number;
  fvgMinAtr: number;
  lookbackHtf: number;
  minGrade: EiMinGrade;
  targetMode: 'draw' | 'orig';
  minRR: number;
  entryBars: number;
  maxHold: number;
}

export const EI_DEFAULTS: EiParams = {
  htf: 0,
  htfPivot: 2,
  fvgMinAtr: 0.2,
  lookbackHtf: 2,
  minGrade: 'A',
  // Filter only by default: on the first comparison (R_100 15m, 4H liquidity) the grade as a filter improved most
  // indicators, while moving the target out to the far liquidity cut the win rate and mostly lost.
  targetMode: 'orig',
  minRR: 1,
  entryBars: 48,
  maxHold: 500,
};

/** Auto HTF: ≤ 5m → 1H, ≤ 30m → 4H, ≤ 4H → 1D, else 1W. */
export function eiAutoHtf(barMs: number): number {
  return barMs <= 5 * 60_000 ? HOUR : barMs <= 30 * 60_000 ? 4 * HOUR : barMs <= 4 * HOUR ? DAY : TF_WEEK;
}

export interface EiSwing {
  j: number;
  t: number;
  price: number;
  kind: 'high' | 'low';
  jConf: number;
  jTaken?: number;
}
export interface EiFvg {
  j: number;
  /** First candle's time (drawn from here). */
  t: number;
  dir: 1 | -1;
  top: number;
  bot: number;
  jFilled?: number;
  jInvalid?: number;
}

export interface EiHtf {
  tf: number;
  /** HTF candles with their chart-bar index range. */
  H: Array<{ t: number; o: number; h: number; l: number; c: number; i0: number; i1: number }>;
  swings: EiSwing[];
  fvgs: EiFvg[];
  /** Bias after each HTF candle. */
  bias: Int8Array;
  /** Last HTF candle known (closed) at each chart bar, −1 = none. */
  known: Int32Array;
}

export interface EiContext {
  grade: EiGrade;
  biasAligned: boolean;
  atIrl?: EiFvg;
  tookErl?: EiSwing;
  /** The ERL/IRL draw and what it is. */
  draw?: { price: number; kind: 'irl' | 'erl' };
  conflict: boolean;
  why: string[];
}

export type EiStatus = 'closed' | 'open' | 'pending' | 'expired' | 'missed' | 'invalid';
export interface EiOutcome {
  status: EiStatus;
  target: number;
  iFill?: number;
  iExit?: number;
  how?: 'tp' | 'sl' | 'timeout';
  r?: number;
}

export interface EiItem {
  sig: EiSignal;
  ctx: EiContext;
  orig: EiOutcome;
  /** The ERL/IRL version (undefined = filtered out by the grade). */
  next?: EiOutcome;
}

export interface EiPerf {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalR: number;
  avgR: number;
}

export interface EiResult {
  htf: EiHtf;
  items: EiItem[];
  stats: { signals: number; aPlus: number; a: number; none: number; orig: EiPerf; next: EiPerf };
}

function atrOf(b: readonly { h: number; l: number; c: number }[], n = 14): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}
const pivHi = (b: readonly { h: number }[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].h >= b[i].h : b[j].h > b[i].h)) return false;
  return true;
};
const pivLo = (b: readonly { l: number }[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].l <= b[i].l : b[j].l < b[i].l)) return false;
  return true;
};

/** HTF liquidity map of the chart bars. */
export function eiHtf(bars: readonly EiBar[], tf: number, p: Pick<EiParams, 'htfPivot' | 'fvgMinAtr'>): EiHtf {
  const H = aggregate(bars, tf);
  const A = atrOf(H);
  const k = Math.max(1, Math.floor(p.htfPivot));
  const swings: EiSwing[] = [];
  const fvgs: EiFvg[] = [];
  const bias = new Int8Array(H.length);
  let b = 0;
  const last = (kind: 'high' | 'low', before: number) => {
    for (let x = swings.length - 1; x >= 0; x--) if (swings[x].kind === kind && swings[x].jConf <= before) return swings[x];
    return undefined;
  };
  for (let j = 0; j < H.length; j++) {
    const c = H[j];
    for (const s of swings) if (s.jTaken === undefined && s.jConf < j && (s.kind === 'high' ? c.h > s.price : c.l < s.price)) s.jTaken = j;
    for (const f of fvgs) {
      if (f.j >= j) continue;
      if (f.jFilled === undefined && (f.dir === 1 ? c.l <= f.bot : c.h >= f.top)) f.jFilled = j;
      if (f.jInvalid === undefined && (f.dir === 1 ? c.c < f.bot : c.c > f.top)) f.jInvalid = j;
    }
    const sh = last('high', j - 1);
    const sl = last('low', j - 1);
    if (sh && c.c > sh.price) b = 1;
    if (sl && c.c < sl.price) b = -1;
    bias[j] = b;
    if (j - k >= 0) {
      if (pivHi(H, j - k, k)) swings.push({ j: j - k, t: H[j - k].t, price: H[j - k].h, kind: 'high', jConf: j });
      if (pivLo(H, j - k, k)) swings.push({ j: j - k, t: H[j - k].t, price: H[j - k].l, kind: 'low', jConf: j });
    }
    if (j >= 2) {
      const g = p.fvgMinAtr * (A[j] > 0 ? A[j] : c.h - c.l);
      if (c.l - H[j - 2].h > 0 && c.l - H[j - 2].h >= g) fvgs.push({ j, t: H[j - 2].t, dir: 1, top: c.l, bot: H[j - 2].h });
      if (H[j - 2].l - c.h > 0 && H[j - 2].l - c.h >= g) fvgs.push({ j, t: H[j - 2].t, dir: -1, top: H[j - 2].l, bot: c.h });
    }
  }
  const known = new Int32Array(bars.length).fill(-1);
  let jj = -1;
  for (let i = 0; i < bars.length; i++) {
    while (jj + 1 < H.length && H[jj + 1].i1 <= i) jj++;
    known[i] = jj;
  }
  return { tf, H, swings, fvgs, bias, known };
}

/** The ERL / IRL context of a signal, from bars up to its bar only. */
export function eiContext(bars: readonly EiBar[], m: EiHtf, sig: Pick<EiSignal, 'dir' | 'i' | 'entry' | 'target'>, p: Pick<EiParams, 'lookbackHtf'>): EiContext {
  const d = sig.dir;
  const i = sig.i;
  const jK = m.known[i] ?? -1;
  const why: string[] = [];
  if (jK < 0) return { grade: '—', biasAligned: false, conflict: false, why: ['No higher-timeframe history yet'] };
  const jW = Math.max(0, jK - Math.max(1, Math.floor(p.lookbackHtf)) + 1);
  const wStart = m.H[jW].i0;
  const biasAligned = m.bias[jK] === d;
  const c = bars[i].c;
  // At IRL: the newest same-direction FVG price traded into inside the window, not filled or closed through.
  let atIrl: EiFvg | undefined;
  for (let x = m.fvgs.length - 1; x >= 0 && !atIrl; x--) {
    const f = m.fvgs[x];
    if (f.dir !== d || f.j > jK) continue;
    let broken = false;
    let into = false;
    let filled = false;
    for (let q = m.H[f.j].i1 + 1; q <= i; q++) {
      const b = bars[q];
      if (d === 1 ? b.c < f.bot : b.c > f.top) broken = true;
      if (d === 1 ? b.l <= f.bot : b.h >= f.top) filled = true;
      if (q >= wStart && (d === 1 ? b.l <= f.top : b.h >= f.bot)) into = true;
    }
    if (!broken && !filled && into && (d === 1 ? c > f.bot : c < f.top)) atIrl = f;
  }
  // After an ERL sweep: the deepest swing on the swept side, untaken before the window, taken inside it, reclaimed.
  let tookErl: EiSwing | undefined;
  for (const s of m.swings) {
    if (s.kind !== (d === 1 ? 'low' : 'high') || s.jConf > jK) continue;
    if (s.jTaken !== undefined && s.jTaken < jW) continue;
    let took = false;
    for (let q = Math.max(wStart, m.H[s.jConf].i1 + 1); q <= i && !took; q++) if (d === 1 ? bars[q].l < s.price : bars[q].h > s.price) took = true;
    if (!took || (d === 1 ? c <= s.price : c >= s.price)) continue;
    if (!tookErl || (s.price - tookErl.price) * d < 0) tookErl = s;
  }
  const grade: EiGrade = (atIrl && biasAligned) || (tookErl && (atIrl || biasAligned)) ? 'A+' : atIrl || tookErl ? 'A' : '—';
  const fx = (x: number) => +x.toPrecision(8);
  if (tookErl) why.push(`Swept the ${d === 1 ? 'swing low' : 'swing high'} (ERL) ${fx(tookErl.price)} and closed back`);
  if (atIrl) why.push(`At the ${d === 1 ? 'bullish' : 'bearish'} IRL ${fx(atIrl.bot)}–${fx(atIrl.top)}`);
  why.push(m.bias[jK] === 0 ? 'No structure bias' : biasAligned ? 'With the structure bias' : 'Against the structure bias');
  // Draw.
  const e = sig.entry;
  const unfilledOpp = () => {
    let best: EiFvg | undefined;
    for (const f of m.fvgs) {
      if (f.dir !== -d || f.j > jK) continue;
      const edge = d === 1 ? f.bot : f.top;
      if ((edge - e) * d <= 0) continue;
      let filled = false;
      for (let q = m.H[f.j].i1 + 1; q <= i && !filled; q++) if (d === 1 ? bars[q].h >= f.top : bars[q].l <= f.bot) filled = true;
      if (filled) continue;
      if (!best || (edge - (d === 1 ? best.bot : best.top)) * d < 0) best = f;
    }
    return best;
  };
  const untakenErl = () => {
    let best: EiSwing | undefined;
    for (const s of m.swings) {
      if (s.kind !== (d === 1 ? 'high' : 'low') || s.jConf > jK || (s.price - e) * d <= 0) continue;
      let taken = false;
      for (let q = m.H[s.jConf].i1 + 1; q <= i && !taken; q++) if (d === 1 ? bars[q].h > s.price : bars[q].l < s.price) taken = true;
      if (taken) continue;
      if (!best || (s.price - best.price) * d < 0) best = s;
    }
    return best;
  };
  let draw: EiContext['draw'];
  let conflict = false;
  if (tookErl) {
    const f = unfilledOpp();
    const s = f ? undefined : untakenErl();
    if (f) draw = { price: d === 1 ? f.bot : f.top, kind: 'irl' };
    else if (s) draw = { price: s.price, kind: 'erl' };
  } else if (atIrl) {
    const s = untakenErl();
    const f = unfilledOpp();
    if (s) draw = { price: s.price, kind: 'erl' };
    if (f && (!s || ((d === 1 ? f.bot : f.top) - s.price) * d < 0)) {
      if (s) conflict = true;
      draw = { price: d === 1 ? f.bot : f.top, kind: 'irl' };
    }
  }
  if (draw) why.push(`Draw: ${draw.kind === 'irl' ? 'IRL' : 'ERL'} ${fx(draw.price)}${conflict ? ' (an opposing IRL sits before the ERL: conservative)' : ''}`);
  return { grade, biasAligned, ...(atIrl ? { atIrl } : {}), ...(tookErl ? { tookErl } : {}), ...(draw ? { draw } : {}), conflict, why };
}

/** Fill and exit of a signal with a given target (both versions use this). */
export function eiSimulate(bars: readonly EiBar[], s: EiSignal, target: number, p: Pick<EiParams, 'entryBars' | 'maxHold'>): EiOutcome {
  const d = s.dir;
  const n = bars.length;
  if ((target - s.entry) * d <= 0 || (s.entry - s.stop) * d <= 0) return { status: 'invalid', target };
  let iFill = -1;
  if (!s.limit) iFill = s.i;
  else {
    for (let q = s.i + 1; q < n && q <= s.i + p.entryBars; q++) {
      const b = bars[q];
      // A candle that opens through the limit fills it too (booked at the limit).
      if (d === 1 ? b.l <= s.entry : b.h >= s.entry) {
        iFill = q;
        break;
      }
      if (d === 1 ? b.h >= target : b.l <= target) return { status: 'missed', target };
    }
    if (iFill < 0) return { status: s.i + p.entryBars < n ? 'expired' : 'pending', target };
    const fb = bars[iFill];
    if (d === 1 ? fb.l <= s.stop : fb.h >= s.stop) return { status: 'closed', target, iFill, iExit: iFill, how: 'sl', r: -1 };
  }
  const risk = (s.entry - s.stop) * d;
  for (let q = iFill + 1; q < n; q++) {
    const b = bars[q];
    if (d === 1 ? b.l <= s.stop : b.h >= s.stop) return { status: 'closed', target, iFill, iExit: q, how: 'sl', r: -1 };
    if (d === 1 ? b.h >= target : b.l <= target) return { status: 'closed', target, iFill, iExit: q, how: 'tp', r: ((target - s.entry) * d) / risk };
    if (q - iFill >= p.maxHold) return { status: 'closed', target, iFill, iExit: q, how: 'timeout', r: ((b.c - s.entry) * d) / risk };
  }
  return { status: 'open', target, iFill };
}

export const eiPasses = (g: EiGrade, min: EiMinGrade) => min === 'all' || (min === 'A' ? g !== '—' : g === 'A+');

export function eiPerf(outs: ReadonlyArray<EiOutcome | undefined>): EiPerf {
  const closed = outs.filter((o): o is EiOutcome => !!o && o.status === 'closed' && o.r !== undefined);
  const wins = closed.filter((o) => (o.r ?? 0) > 0).length;
  const losses = closed.filter((o) => (o.r ?? 0) < 0).length;
  const totalR = closed.reduce((s, o) => s + (o.r ?? 0), 0);
  return { trades: closed.length, wins, losses, winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0, totalR, avgR: closed.length ? totalR / closed.length : 0 };
}

/** Grade, re-target and simulate an indicator's signals. `barMs` picks the auto HTF; pass `map` to reuse one. */
export function runErlIrl(bars: readonly EiBar[], signals: readonly EiSignal[], barMs: number, params: Partial<EiParams> = {}, map?: EiHtf): EiResult {
  const p: EiParams = { ...EI_DEFAULTS, ...params };
  const tf = p.htf > 0 ? p.htf : eiAutoHtf(barMs);
  const m = map && map.tf === tf ? map : eiHtf(bars, tf, p);
  const items: EiItem[] = [];
  for (const sig of signals) {
    if (!(sig.i >= 0 && sig.i < bars.length) || !Number.isFinite(sig.entry) || !Number.isFinite(sig.stop) || !Number.isFinite(sig.target)) continue;
    const ctx = eiContext(bars, m, sig, p);
    const orig = eiSimulate(bars, sig, sig.target, p);
    let next: EiOutcome | undefined;
    if (eiPasses(ctx.grade, p.minGrade)) {
      let target = sig.target;
      if (p.targetMode === 'draw' && ctx.draw) {
        const risk = (sig.entry - sig.stop) * sig.dir;
        const rr = risk > 0 ? ((ctx.draw.price - sig.entry) * sig.dir) / risk : 0;
        if (rr >= p.minRR) target = ctx.draw.price;
      }
      next = eiSimulate(bars, sig, target, p);
    }
    items.push({ sig, ctx, orig, ...(next ? { next } : {}) });
  }
  return {
    htf: m,
    items,
    stats: {
      signals: items.length,
      aPlus: items.filter((x) => x.ctx.grade === 'A+').length,
      a: items.filter((x) => x.ctx.grade === 'A').length,
      none: items.filter((x) => x.ctx.grade === '—').length,
      orig: eiPerf(items.map((x) => x.orig)),
      next: eiPerf(items.map((x) => x.next)),
    },
  };
}
