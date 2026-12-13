/**
 * Prop-firm challenge simulator: would a strategy's Report trades have passed a firm's evaluation?
 *
 * - Each attempt starts on a different day of the Report period (rolling starts) and replays the strategy's closed
 *   trades from then on, in exit order, sized at a fixed % of the starting balance per 1R (the usual prop sizing).
 * - Rules per phase: profit target, daily loss (from the day's starting balance), max loss (static, or trailing the
 *   highest balance / end-of-day balance and locking at the starting balance as futures firms do), minimum trading
 *   days, time limit and a consistency rule (no single day above X % of the profit). A phase passes when the target is
 *   reached with the minimum days and the consistency rule met; the next phase starts the next day on a new balance.
 * - Monte Carlo: trading days are drawn at random (with replacement) from the strategy's own days, so the pass
 *   probability does not hang on one lucky order of trades.
 * - Limits: closed trades only (no open-trade equity inside a candle), the firm's day boundary is taken as UTC
 *   midnight, no news / weekend / lot rules. Results are before costs unless a cost per trade is given.
 */

const DAY = 86_400_000;

export type MaxLossType = 'static' | 'trailing' | 'trailing-eod';
export interface PhaseRules {
  /** Fractions of the account size (0.1 = 10 %); null = no such rule. */
  target: number | null;
  daily: number | null;
  maxLoss: number | null;
  maxType: MaxLossType;
  minDays: number;
  /** Calendar days; null = unlimited. */
  maxDays: number | null;
  /** No single day's profit above this fraction of the total profit when passing (0.4 = 40 %); null = none. */
  consistency: number | null;
  /** The daily limit only stops trading for the rest of the day (the account is not failed). */
  dailyPause?: boolean;
}
export interface ProgramRules {
  /** firmId/program */
  key: string;
  firmId: string;
  firmName: string;
  domain: string;
  market: string;
  program: string;
  size: number;
  currency: string;
  phases: PhaseRules[];
}
export interface SimTradeR {
  r: number;
  tFill: number;
  tExit: number;
}
export interface SimOpts {
  /** % of the starting balance risked per 1R (1 = 1 %). */
  riskPct: number;
  /** Cost per trade in R (spread / commission), taken off every trade. */
  costR?: number;
  // ── Your plan (on top of the firm's rules) ──
  /** Pass the whole challenge within this many calendar days (1 = the first day), or it counts as not passed. */
  passWithinDays?: number | null;
  /** Take at most this many trades a day. */
  maxTradesDay?: number | null;
  /** Your own daily stop: no more trades that day after losing this % of the account (5 = 5 %). */
  dayStopPct?: number | null;
  /** Lock the day: no more trades that day after making this % (spreads profit over days, helps consistency rules). */
  dayLockPct?: number | null;
  /** Risk a % of the current balance instead of the starting balance. */
  compound?: boolean;
}
export type FailReason = 'daily' | 'max' | 'time' | 'consistency' | 'goal';
export interface AttemptResult {
  passed: boolean;
  /** Reason of the failure; undefined when passed or when the data ran out first. */
  fail?: FailReason;
  /** The data ran out before the attempt finished (not counted in the pass rate). */
  unfinished: boolean;
  /** Phase reached (0-based) and calendar days used for the whole challenge. */
  phase: number;
  days: number;
  trades: number;
}
export interface ChallengeStats {
  attempts: number;
  passed: number;
  passRate: number;
  fails: Record<FailReason, number>;
  unfinished: number;
  /** Median calendar days and trades of the passing attempts. */
  medianDays: number;
  medianTrades: number;
}

const dayOf = (t: number) => Math.floor(t / DAY);
const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** One phase from `start` over trades sorted by exit time; returns the outcome and when it ended. */
function runPhase(trades: readonly SimTradeR[], from: number, start: number, ph: PhaseRules, size: number, o: SimOpts, dataEnd: number, deadline: number): { outcome: 'pass' | FailReason | 'unfinished'; end: number; next: number; trades: number } {
  const cost = o.costR ?? 0;
  let bal = size;
  let peak = size;
  let eodPeak = size;
  let day = dayOf(start);
  let dayStart = size;
  const tradeDays = new Set<number>();
  const dayPnl = new Map<number, number>();
  let n = 0;
  let paused = -1;
  let dayTrades = 0;
  // A phase with no target (instant funding) passes by surviving its time limit (30 days when none is given).
  const limit = ph.maxDays ?? (ph.target === null ? 30 : null);
  let i = from;
  for (; i < trades.length; i++) {
    const t = trades[i];
    if (t.tFill < start) continue;
    // Your time goal: the challenge had to be passed by then.
    if (t.tExit >= deadline) return { outcome: 'goal', end: deadline, next: i, trades: n };
    if (limit !== null && t.tExit - start > limit * DAY) {
      return ph.target === null ? { outcome: 'pass', end: start + limit * DAY, next: i, trades: n } : { outcome: 'time', end: start + limit * DAY, next: i, trades: n };
    }
    const d = dayOf(t.tExit);
    if (d !== day) {
      eodPeak = Math.max(eodPeak, bal);
      dayStart = bal;
      day = d;
      dayTrades = 0;
    }
    // Daily limit hit on a pause-only firm, or your own day stop / lock / trade cap: no more trades that day.
    if (paused === d) continue;
    if (o.maxTradesDay && dayTrades >= o.maxTradesDay) continue;
    dayTrades++;
    const pnl = (t.r - cost) * (o.riskPct / 100) * (o.compound ? bal : size);
    bal += pnl;
    n++;
    tradeDays.add(dayOf(t.tFill));
    dayPnl.set(d, (dayPnl.get(d) ?? 0) + pnl);
    peak = Math.max(peak, bal);
    if (ph.daily !== null && bal <= dayStart - ph.daily * size + 1e-9) {
      if (!ph.dailyPause) return { outcome: 'daily', end: t.tExit, next: i + 1, trades: n };
      paused = d;
    }
    if (o.dayStopPct && bal <= dayStart - (o.dayStopPct / 100) * size + 1e-9) paused = d;
    if (o.dayLockPct && bal >= dayStart + (o.dayLockPct / 100) * size - 1e-9) paused = d;
    if (ph.maxLoss !== null) {
      const L = ph.maxLoss * size;
      const floor = ph.maxType === 'static' ? size - L : Math.min(size, (ph.maxType === 'trailing-eod' ? eodPeak : peak) - L);
      if (bal <= floor + 1e-9) return { outcome: 'max', end: t.tExit, next: i + 1, trades: n };
    }
    if (ph.target !== null && bal >= size * (1 + ph.target) - 1e-9 && tradeDays.size >= ph.minDays) {
      const profit = bal - size;
      const best = Math.max(0, ...dayPnl.values());
      if (ph.consistency === null || best <= ph.consistency * profit + 1e-9) return { outcome: 'pass', end: t.tExit, next: i + 1, trades: n };
    }
  }
  if (dataEnd >= deadline) return { outcome: 'goal', end: deadline, next: i, trades: n };
  // No trade after the time limit but the data goes past it: the limit was reached.
  if (limit !== null && dataEnd - start >= limit * DAY) return { outcome: ph.target === null ? 'pass' : 'time', end: start + limit * DAY, next: i, trades: n };
  const last = trades.length ? trades[trades.length - 1].tExit : start;
  return { outcome: 'unfinished', end: Math.max(start, Number.isFinite(dataEnd) ? dataEnd : last), next: i, trades: n };
}

/** One attempt (all phases) starting at `start`. `trades` must be sorted by exit time. */
/** `dataEnd`: when the data stops (an attempt still running then is unfinished). */
export function simulateAttempt(trades: readonly SimTradeR[], rules: ProgramRules, start: number, o: SimOpts, dataEnd = Infinity): AttemptResult {
  let t0 = start;
  let idx = 0;
  let total = 0;
  const deadline = o.passWithinDays ? start + o.passWithinDays * DAY : Infinity;
  for (let p = 0; p < rules.phases.length; p++) {
    while (idx < trades.length && trades[idx].tFill < t0) idx++;
    const r = runPhase(trades, idx, t0, rules.phases[p], rules.size, o, dataEnd, deadline);
    total += r.trades;
    if (r.outcome === 'unfinished') return { passed: false, unfinished: true, phase: p, days: Math.ceil((r.end - start) / DAY), trades: total };
    if (r.outcome !== 'pass') return { passed: false, fail: r.outcome, unfinished: false, phase: p, days: Math.ceil((r.end - start) / DAY), trades: total };
    // The next phase opens the next day on a fresh balance.
    t0 = (dayOf(r.end) + 1) * DAY;
    idx = r.next;
  }
  return { passed: true, unfinished: false, phase: rules.phases.length, days: Math.max(1, Math.ceil((t0 - start) / DAY)), trades: total };
}

const summarise = (rs: readonly AttemptResult[]): ChallengeStats => {
  const done = rs.filter((r) => !r.unfinished);
  const pass = done.filter((r) => r.passed);
  const fails: Record<FailReason, number> = { daily: 0, max: 0, time: 0, consistency: 0, goal: 0 };
  for (const r of done) if (r.fail) fails[r.fail]++;
  return {
    attempts: done.length,
    passed: pass.length,
    passRate: done.length ? pass.length / done.length : NaN,
    fails,
    unfinished: rs.length - done.length,
    medianDays: median(pass.map((r) => r.days)),
    medianTrades: median(pass.map((r) => r.trades)),
  };
};

/** Closed trades in exit order (open / pending ones dropped). */
export const closedTrades = (ts: ReadonlyArray<SimTradeR & { open?: boolean; pending?: boolean }>): SimTradeR[] =>
  ts.filter((t) => !t.open && !t.pending && Number.isFinite(t.r) && Number.isFinite(t.tExit)).map((t) => ({ r: t.r, tFill: t.tFill, tExit: Math.max(t.tExit, t.tFill) })).sort((a, b) => a.tExit - b.tExit || a.tFill - b.tFill);

/** Rolling starts: one attempt starting on each of up to `maxStarts` days spread over [from, to). */
export function historicalPass(trades: readonly SimTradeR[], rules: ProgramRules, from: number, to: number, o: SimOpts, maxStarts = 200): ChallengeStats {
  const d0 = dayOf(from);
  const d1 = dayOf(to);
  const days = Math.max(1, d1 - d0);
  const step = Math.max(1, Math.ceil(days / maxStarts));
  const rs: AttemptResult[] = [];
  for (let d = d0; d < d1; d += step) rs.push(simulateAttempt(trades, rules, d * DAY, o, to));
  return summarise(rs);
}

/**
 * Calendar days of the period with their trades (R values in order), empty days included — weekends too:
 * monteCarloPass lays sampled days out as consecutive calendar days, so dropping empty weekends would
 * stretch every "N days" limit to N trading days and inflate the pass rate vs historicalPass.
 */
export function tradingDays(trades: readonly SimTradeR[], from: number, to: number): number[][] {
  const by = new Map<number, number[]>();
  for (const t of trades) {
    const d = dayOf(t.tExit);
    const a = by.get(d);
    if (a) a.push(t.r);
    else by.set(d, [t.r]);
  }
  const out: number[][] = [];
  for (let d = dayOf(from); d < dayOf(to); d++) out.push(by.get(d) ?? []);
  return out;
}

/**
 * Monte Carlo: `paths` challenges on days drawn at random from the strategy's own days. Deterministic (seeded).
 * Each path is drawn only as far as needed (60 days, doubled while still running) up to every phase's time limit
 * (an unlimited phase: 180 days); a path still running then counts as not passed.
 */
export function monteCarloPass(days: readonly number[][], rules: ProgramRules, o: SimOpts, paths = 400, seed = 11): ChallengeStats {
  if (!days.length || !days.some((d) => d.length)) return summarise([]);
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const len = Math.min(rules.phases.reduce((n, p) => n + (p.maxDays ?? (p.target === null ? 30 : 180)), 0), o.passWithinDays ? o.passWithinDays + 1 : Infinity);
  const rs: AttemptResult[] = [];
  for (let p = 0; p < paths; p++) {
    const ts: SimTradeR[] = [];
    let built = 0;
    const grow = (to: number) => {
      for (; built < to; built++) {
        const day = days[Math.floor(rnd() * days.length)];
        day.forEach((r, k) => ts.push({ r, tFill: built * DAY + 1 + k, tExit: built * DAY + 1 + k }));
      }
    };
    let span = Math.min(60, len);
    grow(span);
    let r = simulateAttempt(ts, rules, 0, o, span * DAY);
    while (r.unfinished && span < len) {
      span = Math.min(len, span * 2);
      grow(span);
      r = simulateAttempt(ts, rules, 0, o, span * DAY);
    }
    rs.push(r.unfinished ? { ...r, unfinished: false, fail: 'time' } : r);
  }
  return summarise(rs);
}

/** The risk per trade (% of the account per 1R) with the best Monte Carlo pass probability, from a fixed ladder. */
export const RISK_LADDER = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
/** A short time goal needs bigger risk: the ladder then goes up to 5 %. */
export const riskLadder = (o: Pick<SimOpts, 'passWithinDays'>) => (o.passWithinDays && o.passWithinDays <= 7 ? [...RISK_LADDER, 3, 4, 5] : RISK_LADDER);
export function bestRisk(days: readonly number[][], rules: ProgramRules, base: Omit<SimOpts, 'riskPct'> = {}, paths = 250): { riskPct: number; stats: ChallengeStats; ladder: Array<{ riskPct: number; passRate: number }> } {
  const lad = riskLadder(base);
  let best = { riskPct: lad[0], stats: monteCarloPass(days, rules, { ...base, riskPct: lad[0] }, paths) };
  const ladder = [{ riskPct: best.riskPct, passRate: best.stats.passRate }];
  for (const rp of lad.slice(1)) {
    const st = monteCarloPass(days, rules, { ...base, riskPct: rp }, paths);
    ladder.push({ riskPct: rp, passRate: st.passRate });
    if ((st.passRate || 0) > (best.stats.passRate || 0) + 1e-9) best = { riskPct: rp, stats: st };
  }
  return { ...best, ladder };
}
