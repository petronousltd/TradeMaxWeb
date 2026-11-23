/**
 * AMD price cycle (ICT Power of 3: Accumulation → Manipulation → Distribution → Reversal) mapped onto the chart up to
 * the current candle, for two cycle units. Pure and DOM-free; drawn by src/ui/dayCycleMount.ts.
 *
 * Day cycle (clock phases, local time in `tz`, contiguous; defaults New York):
 *   A  Accumulation   dayStart 18:00 → 00:00   Asia: the range forms (the range swept later = the Asia range)
 *   M  Manipulation   00:00 → 07:00            London: the Judas swing sweeps one side
 *   D  Distribution   07:00 → 11:00            NY AM: the expansion the other way
 *   R  Reversal       11:00 → 17:00            NY PM: continuation, retracement or reversal
 *   C  Close          17:00 → dayStart
 *   Reference open = the midnight open (first M bar's open).
 * 4H cycle (each 4H candle, aligned to UTC 00/04/08/12/16/20 + h4Offset):
 *   A  = the prior 4H candle's range (the consolidation whose liquidity is swept)
 *   M  = the first `h4Man` minutes (60): the manipulation wick against the 4H open
 *   D  = until `h4Dis` minutes (180): the expansion
 *   R  = the rest of the 4H candle: retracement or reversal
 *   Reference open = the 4H open.
 * What price did, decided on bar CLOSES with no later bar (non-repainting), the same for both units:
 *   - Sweep (in M / D / R, until a displacement): a wick beyond the range high / low by sweepAtr × ATR. Reclaim: a later
 *     close back inside the range → bias the other way (high swept → bearish, low swept → bullish). If the other side
 *     is then swept and reclaimed, the bias flips and the cycle is marked "both sides". A bar that is the displacement
 *     is never a sweep (expanding through the range in the bias direction is the distribution).
 *   - Displacement: once biased, the first bar whose body is ≥ dispAtr × ATR in the bias direction and closes beyond
 *     the reference open on the bias side. Then the leg (manipulation extreme → furthest price) and its retrace.
 *   - Textbook = one-sided sweep, reclaim, displacement. Outcome of a finished biased cycle: "hit" if its reference
 *     close (day: last R bar; 4H: the 4H close) is beyond the reference open in the bias direction, else "miss".
 */
import { localTime, parseHHMM, sessionKey } from '../core/session';

export interface DcBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type DcPhase = 'A' | 'M' | 'D' | 'R' | 'C';
export type DcUnit = 'day' | '4h';

export interface DayCycleParams {
  tz: string;
  dayStart: string;
  accEnd: string;
  manEnd: string;
  disEnd: string;
  revEnd: string;
  /** 4H blocks: minutes the manipulation / distribution windows end at, and the block offset from UTC 00:00. */
  h4Man: number;
  h4Dis: number;
  h4Offset: number;
  /** A sweep must wick beyond the range by this × ATR. */
  sweepAtr: number;
  /** Displacement body, × ATR. */
  dispAtr: number;
  atrLen: number;
}

export const DAY_CYCLE_DEFAULTS: DayCycleParams = {
  tz: 'America/New_York',
  dayStart: '18:00',
  accEnd: '00:00',
  manEnd: '07:00',
  disEnd: '11:00',
  revEnd: '17:00',
  h4Man: 60,
  h4Dis: 180,
  h4Offset: 0,
  sweepAtr: 0.1,
  dispAtr: 0.8,
  atrLen: 14,
};

export const H4 = 4 * 3_600_000;

export const DC_PHASE_NAMES: Record<DcPhase, string> = {
  A: 'Accumulation',
  M: 'Manipulation',
  D: 'Distribution',
  R: 'Reversal',
  C: 'Close',
};

export interface DcSegment {
  phase: DcPhase;
  i0: number;
  i1: number;
  hi: number;
  lo: number;
}

export interface DcSweep {
  side: 'high' | 'low';
  i: number;
  /** The sweep's extreme (deepest price until the reclaim). */
  extreme: number;
  /** Phase the sweep happened in (M normally; D / R = late). */
  phase: DcPhase;
  /** Bar whose close came back inside the range. */
  reclaimI?: number;
}

export interface DcRange {
  hi: number;
  lo: number;
  /** Bars the range was built from. */
  i0: number;
  i1: number;
  done: boolean;
}

export interface Cycle {
  unit: DcUnit;
  key: string;
  /** Cycle start time (first bar's time for a day; the 4H block start for 4H). */
  start: number;
  /** End time (4H: start + 4h; day: undefined). */
  end?: number;
  i0: number;
  iLast: number;
  open: number;
  hi: number;
  lo: number;
  close: number;
  segments: DcSegment[];
  /** The accumulation range swept: the Asia range (day) or the prior 4H candle (4H). */
  range?: DcRange;
  /** Midnight open (day) / 4H open. */
  refOpen?: number;
  iRef?: number;
  sweeps: DcSweep[];
  /** +1 bullish (low swept and reclaimed), −1 bearish; undefined = no bias yet. */
  bias?: 1 | -1;
  iBias?: number;
  both: boolean;
  disp?: { i: number; dir: 1 | -1; close: number };
  /** Furthest price in the bias direction after the displacement. */
  ext?: { i: number; price: number };
  /** Manipulation extreme the leg is measured from. */
  legFrom?: number;
  /** Retrace of the leg at the last bar, 0–1+. */
  retrace?: number;
  done: boolean;
  outcome?: 'hit' | 'miss';
  textbook: boolean;
}

export interface CycleStats {
  cycles: number;
  biased: number;
  hits: number;
  hitPct: number;
  textbook: number;
  textbookHits: number;
  textbookHitPct: number;
}

export interface DayCycleResult {
  unit: DcUnit;
  cycles: Cycle[];
  atr: number;
  stats: CycleStats;
}

/** Minutes after the day start of a local time. */
const off = (min: number, start: number) => (min - start + 1440) % 1440;

export function phaseOfMinutes(min: number, q: DayCycleParams): DcPhase {
  const s = parseHHMM(q.dayStart);
  const o = off(min, s);
  const b = [q.accEnd, q.manEnd, q.disEnd, q.revEnd].map((x) => off(parseHHMM(x), s) || 1440);
  const ph: DcPhase[] = ['A', 'M', 'D', 'R'];
  for (let k = 0; k < 4; k++) if (o < b[k]) return ph[k];
  return 'C';
}

/** Start of the 4H block containing ts. */
export function h4Start(ts: number, offsetMin = 0): number {
  const o = offsetMin * 60_000;
  return Math.floor((ts - o) / H4) * H4 + o;
}

/** Phase of a time in a 4H block. */
export function h4PhaseAt(ts: number, q: DayCycleParams): DcPhase {
  const m = (ts - h4Start(ts, q.h4Offset)) / 60_000;
  return m < q.h4Man ? 'M' : m < q.h4Dis ? 'D' : 'R';
}

/** Phase of a time for a unit. */
export function dcPhaseAt(ts: number, unit: DcUnit, p: Partial<DayCycleParams> = {}): DcPhase {
  const q = { ...DAY_CYCLE_DEFAULTS, ...p };
  return unit === '4h' ? h4PhaseAt(ts, q) : phaseOfMinutes(localTime(ts, q.tz).minutes, q);
}

/** Start / end (local "HH:MM") of a day phase. */
export function dcPhaseWindow(ph: DcPhase, q: DayCycleParams): [string, string] {
  const w: Record<DcPhase, [string, string]> = {
    A: [q.dayStart, q.accEnd],
    M: [q.accEnd, q.manEnd],
    D: [q.manEnd, q.disEnd],
    R: [q.disEnd, q.revEnd],
    C: [q.revEnd, q.dayStart],
  };
  return w[ph];
}

function atrOf(bars: readonly DcBar[], n: number): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c));
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}

/**
 * Map every cycle of a unit. `nowTs` (default: the last bar's time) decides whether the last cycle is finished: a cycle
 * is done when a later one has started, the clock is in the day's Close phase, or past the 4H block's end.
 */
export function runDayCycle(bars: readonly DcBar[], params: Partial<DayCycleParams> = {}, nowTs?: number, unit: DcUnit = 'day'): DayCycleResult {
  const q: DayCycleParams = { ...DAY_CYCLE_DEFAULTS, ...params };
  const cycles: Cycle[] = [];
  const stats0: CycleStats = { cycles: 0, biased: 0, hits: 0, hitPct: 0, textbook: 0, textbookHits: 0, textbookHitPct: 0 };
  if (!bars.length) return { unit, cycles, atr: NaN, stats: stats0 };
  const A = atrOf(bars, Math.max(1, Math.floor(q.atrLen)));
  const cfg = { tz: q.tz, sessionStart: q.dayStart };
  let d: Cycle | undefined;
  /** Close the outcome is judged on (day: the last R bar). */
  let refClose: number | undefined;

  const finish = (x: Cycle, rc: number | undefined) => {
    x.done = true;
    if (x.bias && x.refOpen !== undefined) {
      const c = rc ?? x.close;
      x.outcome = (c - x.refOpen) * x.bias > 0 ? 'hit' : 'miss';
    }
  };

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    let key: string;
    let ph: DcPhase;
    let start = b.t;
    if (unit === '4h') {
      start = h4Start(b.t, q.h4Offset);
      key = String(start);
      ph = h4PhaseAt(b.t, q);
    } else {
      key = sessionKey(b.t, cfg);
      ph = phaseOfMinutes(localTime(b.t, q.tz).minutes, q);
    }
    const a = A[i] > 0 ? A[i] : b.h - b.l;
    if (!d || d.key !== key) {
      const prev = d;
      if (prev) finish(prev, unit === 'day' ? refClose : undefined);
      refClose = undefined;
      d = { unit, key, start, i0: i, iLast: i, open: b.o, hi: b.h, lo: b.l, close: b.c, segments: [], sweeps: [], both: false, done: false, textbook: false };
      if (unit === '4h') {
        d.end = start + H4;
        d.refOpen = b.o;
        d.iRef = i;
        // The prior 4H candle is the accumulation range (only if it is the block right before).
        if (prev && prev.start === start - H4) d.range = { hi: prev.hi, lo: prev.lo, i0: prev.i0, i1: prev.iLast, done: true };
      }
      cycles.push(d);
    }
    d.iLast = i;
    d.hi = Math.max(d.hi, b.h);
    d.lo = Math.min(d.lo, b.l);
    d.close = b.c;
    if (ph === 'R') refClose = b.c;

    const seg = d.segments[d.segments.length - 1];
    if (!seg || seg.phase !== ph) d.segments.push({ phase: ph, i0: i, i1: i, hi: b.h, lo: b.l });
    else {
      seg.i1 = i;
      seg.hi = Math.max(seg.hi, b.h);
      seg.lo = Math.min(seg.lo, b.l);
    }

    if (ph === 'A') {
      if (!d.range) d.range = { hi: b.h, lo: b.l, i0: i, i1: i, done: false };
      else if (!d.range.done) {
        d.range.i1 = i;
        d.range.hi = Math.max(d.range.hi, b.h);
        d.range.lo = Math.min(d.range.lo, b.l);
      }
      continue;
    }
    if (d.range) d.range.done = true;
    if (ph === 'M' && d.refOpen === undefined) {
      d.refOpen = b.o;
      d.iRef = i;
    }
    const rg = d.range;
    if (!rg || ph === 'C') continue;

    // Displacement first: a bar that expands through the range in the bias direction is the expansion, not a sweep.
    if (!d.disp && d.bias !== undefined && d.iBias !== undefined && i > d.iBias && d.refOpen !== undefined) {
      const body = (b.c - b.o) * d.bias;
      if (body >= q.dispAtr * a && (b.c - d.refOpen) * d.bias > 0) {
        d.disp = { i, dir: d.bias, close: b.c };
        d.ext = { i, price: d.bias === 1 ? b.h : b.l };
      }
    }
    // Sweeps and reclaims until a displacement.
    if (!d.disp) {
      for (const side of ['high', 'low'] as const) {
        if (d.sweeps.some((s) => s.side === side)) continue;
        const beyond = side === 'high' ? b.h - rg.hi : rg.lo - b.l;
        if (beyond >= q.sweepAtr * a) d.sweeps.push({ side, i, extreme: side === 'high' ? b.h : b.l, phase: ph });
      }
      for (const s of d.sweeps) {
        if (s.reclaimI !== undefined) continue;
        if (s.side === 'high') s.extreme = Math.max(s.extreme, b.h);
        else s.extreme = Math.min(s.extreme, b.l);
        if (s.side === 'high' ? b.c < rg.hi : b.c > rg.lo) {
          s.reclaimI = i;
          const bias: 1 | -1 = s.side === 'high' ? -1 : 1;
          if (d.bias !== undefined && d.bias !== bias) d.both = true;
          d.bias = bias;
          d.iBias = i;
          d.legFrom = s.extreme;
        }
      }
      // The sweep bar itself can be the displacement (a long wick reclaimed with a big body through the open).
      if (!d.disp && d.bias !== undefined && d.iBias === i && d.refOpen !== undefined) {
        const body = (b.c - b.o) * d.bias;
        if (body >= q.dispAtr * a && (b.c - d.refOpen) * d.bias > 0) {
          d.disp = { i, dir: d.bias, close: b.c };
          d.ext = { i, price: d.bias === 1 ? b.h : b.l };
        }
      }
    } else if (d.ext && d.bias && d.disp.i < i) {
      const x = d.bias === 1 ? b.h : b.l;
      if ((x - d.ext.price) * d.bias > 0) d.ext = { i, price: x };
    }
    if (d.disp && d.ext && d.legFrom !== undefined) {
      const leg = (d.ext.price - d.legFrom) * d.disp.dir;
      d.retrace = leg > 0 ? ((d.ext.price - b.c) * d.disp.dir) / leg : 0;
    }
    d.textbook = !!d.disp && !d.both && d.sweeps.filter((s) => s.reclaimI !== undefined).length === 1;
  }

  const last = cycles[cycles.length - 1];
  if (last && !last.done) {
    const now = nowTs ?? bars[bars.length - 1].t;
    if (unit === '4h') {
      if (last.end !== undefined && now >= last.end) finish(last, undefined);
    } else {
      const nowKey = sessionKey(now, cfg);
      if (nowKey !== last.key || phaseOfMinutes(localTime(now, q.tz).minutes, q) === 'C') finish(last, refClose);
    }
  }

  return { unit, cycles, atr: A[A.length - 1], stats: cycleStats(cycles) };
}

export function cycleStats(cycles: readonly Cycle[]): CycleStats {
  const done = cycles.filter((x) => x.done);
  const biased = done.filter((x) => x.outcome !== undefined);
  const hits = biased.filter((x) => x.outcome === 'hit').length;
  const tb = biased.filter((x) => x.textbook);
  const tbHits = tb.filter((x) => x.outcome === 'hit').length;
  return {
    cycles: done.length,
    biased: biased.length,
    hits,
    hitPct: biased.length ? (hits / biased.length) * 100 : 0,
    textbook: tb.length,
    textbookHits: tbHits,
    textbookHitPct: tb.length ? (tbHits / tb.length) * 100 : 0,
  };
}

/** The day bias in force at bar i (set on or before i), or 0. */
export function dayBiasAt(days: readonly Cycle[], i: number): 0 | 1 | -1 {
  const d = days.find((x) => x.i0 <= i && i <= x.iLast);
  return d && d.bias !== undefined && d.iBias !== undefined && d.iBias <= i ? d.bias : 0;
}

/** 4H cycles split by agreement with the day bias in force when their own bias was set. */
export function alignmentStats(h4: readonly Cycle[], days: readonly Cycle[]): { aligned: CycleStats; against: CycleStats } {
  const al: Cycle[] = [];
  const ag: Cycle[] = [];
  for (const c of h4) {
    if (c.bias === undefined || c.iBias === undefined) continue;
    const db = dayBiasAt(days, c.iBias);
    if (db === c.bias) al.push(c);
    else if (db === -c.bias) ag.push(c);
  }
  return { aligned: cycleStats(al), against: cycleStats(ag) };
}

export interface DcNow {
  unit: DcUnit;
  phase: DcPhase;
  /** "A ✓ · M ✓ · D ▶ · R ○". */
  progress: string;
  /** Headline for the current candle, e.g. "Distribution · bullish expansion". */
  headline: string;
  lines: string[];
  /** Bias of the current cycle: +1 / −1 / 0. */
  bias: 0 | 1 | -1;
  /** Expansion targets (opposite range extreme, 1× and 2× the range beyond it). */
  targets: Array<{ label: string; price: number }>;
}

/** Where the current candle sits in the current cycle, in words. `fmtP` formats a price, `fmtT` a bar index's time. */
export function dayCycleNow(r: DayCycleResult, nowTs: number, params: Partial<DayCycleParams>, fmtP: (x: number) => string, fmtT: (i: number) => string): DcNow | undefined {
  const q: DayCycleParams = { ...DAY_CYCLE_DEFAULTS, ...params };
  const d = r.cycles[r.cycles.length - 1];
  if (!d) return undefined;
  const unit = r.unit;
  // A 4H block that has ended (no bar of the new one yet) is reported as finished.
  const stale = unit === '4h' && d.end !== undefined && nowTs >= d.end;
  const phase: DcPhase = stale ? 'C' : dcPhaseAt(nowTs, unit, q);
  const order: DcPhase[] = ['A', 'M', 'D', 'R'];
  const k = order.indexOf(phase);
  const progress = order.map((p, j) => `${p} ${phase === 'C' || j < k || (unit === '4h' && p === 'A') ? '✓' : j === k ? '▶' : '○'}`).join(' · ');
  const rgName = unit === '4h' ? 'Prior 4H range' : 'Asia range';
  const refName = unit === '4h' ? '4H open' : 'Midnight open';
  const lines: string[] = [];
  const rg = d.range;
  if (rg) lines.push(`${rgName} ${fmtP(rg.lo)}–${fmtP(rg.hi)}${rg.done ? '' : ' (forming)'}${r.atr > 0 ? ` · ${((rg.hi - rg.lo) / r.atr).toFixed(1)} ATR` : ''}`);
  else if (unit === '4h') lines.push('No prior 4H candle in the data: nothing to sweep this cycle');
  if (d.refOpen !== undefined) lines.push(`${refName} ${fmtP(d.refOpen)} · price ${d.close >= d.refOpen ? 'above (premium)' : 'below (discount)'}`);
  for (const s of d.sweeps)
    lines.push(`Judas: ${unit === '4h' ? 'prior 4H' : 'Asia'} ${s.side} swept ${fmtT(s.i)} (${fmtP(s.extreme)})${s.phase !== 'M' ? ' late' : ''}${s.reclaimI !== undefined ? ` · reclaimed ${fmtT(s.reclaimI)}` : ' · not reclaimed yet'}`);
  if (d.disp) {
    const leg = d.ext && d.legFrom !== undefined ? Math.abs(d.ext.price - d.legFrom) : 0;
    lines.push(
      `Displacement ${d.disp.dir === 1 ? '↑' : '↓'} ${fmtT(d.disp.i)} · leg ${rg && rg.hi > rg.lo ? `${(leg / (rg.hi - rg.lo)).toFixed(1)}× range` : fmtP(leg)}${d.retrace !== undefined ? ` · retraced ${Math.max(0, d.retrace * 100).toFixed(0)}%` : ''}`,
    );
  }
  const bias = d.bias ?? 0;
  const bw = bias === 1 ? 'bullish' : bias === -1 ? 'bearish' : '';
  const P = DC_PHASE_NAMES[phase];
  let headline: string;
  if (phase === 'A') headline = 'Accumulation · Asia range forming';
  else if (phase === 'C') headline = `${unit === '4h' ? '4H closed' : 'Close'}${d.outcome ? ` · ${d.outcome === 'hit' ? 'followed' : 'did not follow'} the ${bw} bias` : bias ? '' : ' · no AMD bias'}`;
  else if (!rg) headline = `${P} · no range to sweep`;
  else if (!d.sweeps.length) headline = `${P} · no sweep of the ${unit === '4h' ? 'prior 4H' : 'Asia'} range yet`;
  else if (bias === 0) headline = `${P} · ${d.sweeps[0].side} swept, waiting for a close back inside`;
  else if (!d.disp) headline = `${P} · ${bw} bias${d.both ? ' (both sides swept)' : ''}, waiting for displacement through the ${refName.toLowerCase()}`;
  else if ((d.retrace ?? 0) >= 1) headline = `${P} · ${bw} leg fully retraced${phase === 'R' ? '' : ' (reversal)'}`;
  else if ((d.retrace ?? 0) >= 0.5) headline = `${P} · ${bw} leg retracing ${((d.retrace ?? 0) * 100).toFixed(0)}%`;
  else headline = `${P} · ${bw} expansion${phase === 'M' ? ' (early)' : ''}`;
  const targets: DcNow['targets'] = [];
  if (rg && bias && !d.done && rg.hi > rg.lo) {
    const range = rg.hi - rg.lo;
    const base = bias === 1 ? rg.hi : rg.lo;
    targets.push({ label: `${unit === '4h' ? '4H' : 'Asia'} ${bias === 1 ? 'high' : 'low'}`, price: base }, { label: '1× range', price: base + bias * range }, { label: '2× range', price: base + bias * 2 * range });
  }
  return { unit, phase, progress, headline, lines, bias, targets };
}

export type DayCycleAlert = 'DC_PHASE' | 'DC_SWEEP' | 'DC_BIAS' | 'DC_DISPLACEMENT';

/** Webhook / MT5 JSON payload of a cycle event (signals only). */
export function dayCycleAlertJson(ev: DayCycleAlert, unit: DcUnit, c: Cycle, symbol: string, tf: string, ts: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: ev,
    cycle: unit,
    symbol,
    tf,
    time: new Date(ts).toISOString(),
    ...(c.bias ? { bias: c.bias === 1 ? 'bullish' : 'bearish' } : {}),
    ...(c.range ? { rangeHigh: c.range.hi, rangeLow: c.range.lo } : {}),
    ...(c.refOpen !== undefined ? { refOpen: c.refOpen } : {}),
    ...extra,
  });
}
