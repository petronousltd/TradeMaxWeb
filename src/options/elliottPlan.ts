/**
 * Elliott wave → vertical-spread planner from a wave count you supply — after W. Gorman (EWI), "Option Trading with
 * Elliott Wave, Course 1: Vertical Spreads". The automatic count on the chart lives in src/indicators/elliottOptions.ts;
 * this module is the book's decision matrix and formulas applied to wave points typed in by the user:
 *  - Matrix: countertrend waves (2, 4, B, D, X) → bull call / bear put spread (early, 3–6 months), ladder (middle,
 *    ~1 month), ratio spread (late, only waves 2 / 4 that are countertrend two degrees up, ~1 month);
 *    actionary waves (3, 5; 1 only after a key reversal) → short ladder (after a shallow / ambiguous 2 or 4, 3–6 months)
 *    or ratio backspread (after a deep 2 / 4 with a clear count, ~6 months). Never inside an ending diagonal; not for
 *    triangles themselves.
 *  - Price: wave-2 retracement .382 (shallow) / .5 / .618 / .786; wave-4 .236 / .382 / .5 / .618 / .786 with levels in
 *    wave-1 territory discarded; zigzag C = A, 1.618 A from B; wave 5 = end(4) + k · (end(3) − start(1)),
 *    k = .382 / .618 / 1.618; wave 4 as divider: equal = 2X − S, golden = S + (X − S) / .618.
 *  - Time: wave 5 lasts .382 / .5 / .618 × the time of waves 1–3, measured from the entry; Fibonacci time zones.
 *  - Hard rules: wave 2 < 100 % of 1; wave 4 not in wave-1 territory; zigzag B not beyond A's start; triangle D not
 *    beyond B.
 *  - Payoff formulas of the ten strategies (the book's put-ladder second breakeven and put-backspread breakeven have
 *    sign errors; the corrected forms are used and flagged).
 */

export type WavePos = '1' | '2' | '3' | '4' | '5' | 'A' | 'B' | 'C' | 'D' | 'E' | 'X';
export type EwKey =
  | 'ew_bull_call_spread'
  | 'ew_bear_put_spread'
  | 'ew_bull_call_ladder'
  | 'ew_bear_put_ladder'
  | 'ew_ratio_call'
  | 'ew_ratio_put'
  | 'ew_bear_call_ladder'
  | 'ew_bull_put_ladder'
  | 'ew_call_backspread'
  | 'ew_put_backspread';

export interface EwInput {
  /** Direction of the larger trend. */
  trend: 'up' | 'down';
  /** The wave about to unfold / under way. */
  position: WavePos;
  stage: 'early' | 'middle' | 'late';
  structure: 'zigzag' | 'flat' | 'triangle' | 'impulse' | 'combination';
  /** High degree (Cycle / Supercycle) — countertrend verticals want a low degree. */
  highDegree: boolean;
  /** Depth of the preceding wave 2 / 4 (actionary trades). */
  priorDepth?: 'shallow' | 'deep';
  /** The count is ambiguous (alternate counts are plausible). */
  ambiguous?: boolean;
  /** Countertrend at the next two higher degrees as well (e.g. wave 2 of 3) — needed for ratio spreads. */
  nestedCountertrend?: boolean;
  /** The move is inside a 5th-wave ending diagonal. */
  inEndingDiagonal?: boolean;
  /** A key reversal is confirmed (needed to trade wave 1). */
  keyReversal?: boolean;
}

export interface EwPick {
  key?: EwKey;
  /** Expected direction of the move being traded. */
  direction: 'up' | 'down';
  function: 'countertrend' | 'actionary';
  tenorDays: [number, number];
  reasons: string[];
  warnings: string[];
}

const COUNTER = new Set<WavePos>(['2', '4', 'B', 'D', 'X']);

export function pickEwStrategy(s: EwInput): EwPick {
  const counter = COUNTER.has(s.position);
  const actionary = s.position === '1' || s.position === '3' || s.position === '5';
  const direction: 'up' | 'down' = counter ? (s.trend === 'up' ? 'down' : 'up') : s.trend;
  const up = direction === 'up';
  const out: EwPick = { direction, function: counter ? 'countertrend' : 'actionary', tenorDays: [0, 0], reasons: [], warnings: [] };
  if (s.inEndingDiagonal) {
    out.warnings.push('Inside a 5th-wave ending diagonal: little progress for the time — wait and trade the move after it ends.');
    return out;
  }
  if (s.structure === 'triangle' && counter) {
    out.warnings.push('The wave is a triangle: verticals are for the zigzag legs inside it; the triangle itself suits income trades (butterflies, condors).');
    return out;
  }
  if (counter) {
    if (s.highDegree) out.warnings.push('Countertrend verticals work best at a relatively low degree (not Cycle / Supercycle).');
    if (s.structure !== 'zigzag') out.warnings.push('A zigzag (sharp move) is the best structure for a countertrend vertical.');
    if (s.stage === 'late' && (s.position === '2' || s.position === '4') && s.nestedCountertrend) {
      out.key = up ? 'ew_ratio_call' : 'ew_ratio_put';
      out.tenorDays = [25, 35];
      out.reasons.push('Late stage of a wave 2 / 4 that is countertrend two degrees up: ratio spread, pushing the upper / lower breakeven as far as possible (uncapped risk — rely on the hard rules only).');
    } else if (s.stage === 'early') {
      out.key = up ? 'ew_bull_call_spread' : 'ew_bear_put_spread';
      out.tenorDays = [90, 180];
      out.reasons.push('Early in a countertrend wave: debit vertical; 3–6 months, shorter only if the time analysis says the move is near — better too much time than too little.');
    } else {
      out.key = up ? 'ew_bull_call_ladder' : 'ew_bear_put_ladder';
      out.tenorDays = [25, 35];
      out.reasons.push('Middle of a countertrend wave (e.g. wave C of 2): ladder with the first short at the Fibonacci cluster and the far breakeven beyond the .786 level.');
      if (s.stage === 'late') out.warnings.push('Ratio spreads need waves 2 / 4 that are countertrend two degrees up; a ladder is used instead.');
    }
    return out;
  }
  if (actionary) {
    if (s.position === '1' && !s.keyReversal) {
      out.warnings.push('Wave 1 is traded only after a key reversal, if ever.');
      return out;
    }
    if (!s.highDegree) out.warnings.push('Actionary trades favour a relatively high degree.');
    if (s.priorDepth === 'deep' && !s.ambiguous && (s.position === '3' || s.position === '5')) {
      out.key = up ? 'ew_call_backspread' : 'ew_put_backspread';
      out.tenorDays = [150, 210];
      out.reasons.push('Clear count after a deep wave 2 / 4: ratio backspread for an extended 3rd or 5th; strikes chosen for the smallest debit and a breakeven near the minimum target; unwind a month before expiry.');
    } else {
      out.key = up ? 'ew_bear_call_ladder' : 'ew_bull_put_ladder';
      out.tenorDays = [90, 180];
      out.reasons.push(s.ambiguous ? 'Ambiguous count (flat / unfinished triangle possible): the short ladder tolerates it — net credit, gains on a big move.' : 'After a shallow wave 2 / 4: short (credit) ladder in the trend direction; a shallow 4th is a deal breaker for the backspread.');
      if (s.position === '1') out.warnings.push('Waves 3 and 5 are strongly preferred to wave 1.');
    }
    return out;
  }
  out.warnings.push(`Wave ${s.position} is not in the book's matrix (A, C and E are legs within corrections — trade them as part of the larger countertrend wave).`);
  return out;
}

// ── Price targets ────────────────────────────────────────────────────────────

export const W2_RATIOS = [0.382, 0.5, 0.618, 0.786];
export const W4_RATIOS = [0.236, 0.382, 0.5, 0.618, 0.786];
export const W5_K = [0.382, 0.618, 1.618];

/** Retracement levels of the move start → end. */
export function retracements(start: number, end: number, ratios: readonly number[]): Array<{ r: number; price: number }> {
  return ratios.map((r) => ({ r, price: end - r * (end - start) }));
}

/** Wave-4 retracements of wave 3, dropping any that would enter wave-1 territory (beyond the end of wave 1). */
export function wave4Levels(w3Start: number, w3End: number, w1End: number): Array<{ r: number; price: number; valid: boolean }> {
  const up = w3End > w3Start;
  return retracements(w3Start, w3End, W4_RATIOS).map((x) => ({ ...x, valid: up ? x.price > w1End : x.price < w1End }));
}

/** Zigzag C targets from the end of B: C = A and C = 1.618 × A. */
export function zigzagC(aStart: number, aEnd: number, bEnd: number): Array<{ k: number; price: number }> {
  return [1, 1.618].map((k) => ({ k, price: bEnd + k * (aEnd - aStart) }));
}

/** Wave-5 targets: end of wave 4 + k × the net distance from the start of wave 1 to the end of wave 3. */
export function wave5Targets(w1Start: number, w3End: number, w4End: number, ks: readonly number[] = W5_K): Array<{ k: number; price: number }> {
  return ks.map((k) => ({ k, price: w4End + k * (w3End - w1Start) }));
}

/** Wave 4 as divider of the whole 1–5 move: S = start of wave 1, X = the divider point. */
export function dividerTargets(S: number, X: number): { equal: number; golden: number } {
  return { equal: S + 2 * (X - S), golden: S + (X - S) / 0.618 };
}

/** Clusters: groups of levels within `tol` of each other (≥ 2 members), as zones. */
export function clusters(levels: readonly number[], tol: number): Array<{ lo: number; hi: number; n: number }> {
  const xs = [...levels].sort((a, b) => a - b);
  const out: Array<{ lo: number; hi: number; n: number }> = [];
  let i = 0;
  while (i < xs.length) {
    let j = i;
    while (j + 1 < xs.length && xs[j + 1] - xs[i] <= tol) j++;
    if (j > i) out.push({ lo: xs[i], hi: xs[j], n: j - i + 1 });
    i = j + 1;
  }
  return out;
}

// ── Time ─────────────────────────────────────────────────────────────────────

export const DAY = 86_400_000;
export const FIB_NUMS = [2, 3, 5, 8, 13, 21, 34, 55, 89, 144];

/** Wave-5 time targets: entry + k × duration(waves 1–3). */
export function timeTargets(entry: number, w1to3Ms: number, ks: readonly number[] = [0.382, 0.5, 0.618]): Array<{ k: number; t: number }> {
  return ks.map((k) => ({ k, t: entry + k * w1to3Ms }));
}

/** Fibonacci time zones: start + n bars for the Fibonacci numbers. */
export function fibTimeZones(start: number, barMs: number, nums: readonly number[] = FIB_NUMS): Array<{ n: number; t: number }> {
  return nums.map((n) => ({ n, t: start + n * barMs }));
}

// ── Hard rules ───────────────────────────────────────────────────────────────

export interface ImpulsePoints {
  /** Start of wave 1, ends of waves 1..4 (prices). */
  p0: number;
  p1: number;
  p2?: number;
  p3?: number;
  p4?: number;
}

export function ruleChecks(p: ImpulsePoints): Array<{ rule: string; ok: boolean }> {
  const up = p.p1 > p.p0;
  const out: Array<{ rule: string; ok: boolean }> = [];
  if (p.p2 !== undefined) out.push({ rule: 'Wave 2 retraces less than 100 % of wave 1', ok: up ? p.p2 > p.p0 : p.p2 < p.p0 });
  if (p.p4 !== undefined) out.push({ rule: 'Wave 4 does not enter wave-1 territory', ok: up ? p.p4 > p.p1 : p.p4 < p.p1 });
  return out;
}

export const zigzagBOk = (aStart: number, aEnd: number, bEnd: number) => (aEnd < aStart ? bEnd < aStart : bEnd > aStart);
export const triangleDOk = (bEnd: number, cEnd: number, dEnd: number) => (bEnd > cEnd ? dEnd < bEnd : dEnd > bEnd);

// ── The ten strategies' payoff formulas (per unit) ───────────────────────────

export interface Ladder {
  maxProfit: number;
  be1: number;
  be2: number;
}

/** Long call ladder +K1 / −K2 / −K3, debit D. */
export function bullCallLadder(K1: number, K2: number, K3: number, D: number): Ladder {
  return { maxProfit: K2 - K1 - D, be1: K1 + D, be2: K2 + K3 - K1 - D };
}

/** Long put ladder +K1 / −K2 / −K3 (K1 > K2 > K3), debit D. BE2 = K2 + K3 − K1 + D (the book's text has the sign wrong). */
export function bearPutLadder(K1: number, K2: number, K3: number, D: number): Ladder {
  return { maxProfit: K1 - K2 - D, be1: K1 - D, be2: K2 + K3 - K1 + D };
}

/** Short call ladder −K1 / +K2 / +K3, credit CR. */
export function bearCallLadder(K1: number, K2: number, K3: number, CR: number): { maxRisk: number; be1: number; be2: number } {
  const maxRisk = K2 - K1 - CR;
  return { maxRisk, be1: K1 + CR, be2: K3 + maxRisk };
}

/** Short put ladder −K1 / +K2 / +K3 (K1 > K2 > K3), credit CR. */
export function bullPutLadder(K1: number, K2: number, K3: number, CR: number): { maxRisk: number; be1: number; be2: number } {
  const maxRisk = K1 - K2 - CR;
  return { maxRisk, be1: K1 - CR, be2: K3 - maxRisk };
}

/** Call ratio backspread −1 K1 / +2 K2, net debit D (negative = credit). */
export function callBackspread(K1: number, K2: number, D: number): { maxRisk: number; be: number } {
  const maxRisk = K2 - K1 + D;
  return { maxRisk, be: K2 + maxRisk };
}

/** Put ratio backspread −1 K1 / +2 K2 (K2 < K1), net debit D. BE = K2 − max risk (the book's text has the sign wrong). */
export function putBackspread(K1: number, K2: number, D: number): { maxRisk: number; be: number } {
  const maxRisk = K1 - K2 + D;
  return { maxRisk, be: K2 - maxRisk };
}

/** 1:2 ratio call spread +K1 / −2 K2, net debit D (negative = credit). */
export function ratioCall(K1: number, K2: number, D: number): { maxProfit: number; be1: number; be2: number } {
  const maxProfit = K2 - K1 - D;
  return { maxProfit, be1: K1 + D, be2: K2 + maxProfit };
}

/** 1:2 ratio put spread +K1 / −2 K2 (K2 < K1), net debit D. */
export function ratioPut(K1: number, K2: number, D: number): { maxProfit: number; be1: number; be2: number } {
  const maxProfit = K1 - K2 - D;
  return { maxProfit, be1: K1 - D, be2: K2 - maxProfit };
}
