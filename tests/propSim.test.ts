import { describe, expect, it } from 'vitest';
import { bestRisk, closedTrades, historicalPass, monteCarloPass, simulateAttempt, tradingDays, type PhaseRules, type ProgramRules, type SimTradeR } from '../src/report/propSim';

const DAY = 86_400_000;
const H = 3_600_000;
const ph = (o: Partial<PhaseRules> = {}): PhaseRules => ({ target: 0.1, daily: 0.05, maxLoss: 0.1, maxType: 'static', minDays: 0, maxDays: null, consistency: null, ...o });
const prog = (phases: PhaseRules[]): ProgramRules => ({ key: 'f/p', firmId: 'f', firmName: 'F', domain: 'f.com', market: 'forex/CFD', program: 'p', size: 100_000, currency: 'USD', phases });
/** One trade a day at 10:00, closing at 11:00, with the given R values. */
const daily = (rs: number[], startDay = 0): SimTradeR[] => rs.map((r, i) => ({ r, tFill: (startDay + i) * DAY + 10 * H, tExit: (startDay + i) * DAY + 11 * H }));
const o1 = { riskPct: 1 };

describe('prop challenge simulator', () => {
  it('passes when the target is reached (1 % risk, +2R a day → +10 % on day 5)', () => {
    const r = simulateAttempt(daily([2, 2, 2, 2, 2, 2]), prog([ph()]), 0, o1, 30 * DAY);
    expect(r.passed).toBe(true);
    expect(r.trades).toBe(5);
  });

  it('daily loss: from the day’s starting balance, 5 % of the size', () => {
    const ts: SimTradeR[] = [...daily([3]), { r: -3, tFill: DAY + 10 * H, tExit: DAY + 11 * H }, { r: -2.5, tFill: DAY + 12 * H, tExit: DAY + 13 * H }];
    expect(simulateAttempt(ts, prog([ph()]), 0, o1, 30 * DAY)).toMatchObject({ passed: false, fail: 'daily' });
    // −4.9 % in the day is fine
    const ok: SimTradeR[] = [...daily([3]), { r: -4.9, tFill: DAY + 10 * H, tExit: DAY + 11 * H }];
    expect(simulateAttempt(ok, prog([ph()]), 0, o1, 3 * DAY).fail).toBeUndefined();
  });

  it('pause-only daily limit: the rest of the day is skipped, the account is not failed', () => {
    const ts: SimTradeR[] = [{ r: -5, tFill: 10 * H, tExit: 11 * H }, { r: 9, tFill: 12 * H, tExit: 13 * H }, ...daily([2], 1)];
    const r = simulateAttempt(ts, prog([ph({ target: 0.5, dailyPause: true })]), 0, o1, 5 * DAY);
    expect(r.fail).toBeUndefined();
    expect(r.trades).toBe(2);
    expect(simulateAttempt(ts, prog([ph({ target: 0.5 })]), 0, o1, 5 * DAY).fail).toBe('daily');
  });

  it('max loss: static floor vs trailing (locks at the starting balance)', () => {
    const seq = daily([4, 4, -4, -4, -4]);
    // Static: peak +8 %, then down to −4 %: above the −10 % floor.
    expect(simulateAttempt(seq, prog([ph({ target: 0.5, daily: null, maxType: 'static' })]), 0, o1, 10 * DAY).fail).toBeUndefined();
    // Trailing 10 %: the floor follows the peak but stops at the starting balance → breached at −4 % (below 100k).
    expect(simulateAttempt(seq, prog([ph({ target: 0.5, daily: null, maxType: 'trailing' })]), 0, o1, 10 * DAY)).toMatchObject({ fail: 'max' });
    // Trailing below the lock: peak +4 %, floor −6 %, end −6 % → breached; end −5 % → not.
    expect(simulateAttempt(daily([4, -5, -5]), prog([ph({ target: 0.5, daily: null, maxType: 'trailing' })]), 0, o1, 10 * DAY).fail).toBe('max');
    expect(simulateAttempt(daily([4, -5, -4]), prog([ph({ target: 0.5, daily: null, maxType: 'trailing' })]), 0, o1, 10 * DAY).fail).toBeUndefined();
  });

  it('trailing end-of-day uses closing balances only (an intraday peak does not move the floor)', () => {
    // Day 0: +8R then −7R in the same day (intraday peak +8 %, closes +1 %). Day 1: −9R → 92k (intraday floor 98k, end-of-day floor 91k).
    const ts: SimTradeR[] = [
      { r: 8, tFill: 10 * H, tExit: 11 * H },
      { r: -7, tFill: 12 * H, tExit: 13 * H },
      { r: -9, tFill: DAY + 10 * H, tExit: DAY + 11 * H },
    ];
    const rules = (t: 'trailing' | 'trailing-eod') => prog([ph({ target: 0.5, daily: null, maxType: t })]);
    expect(simulateAttempt(ts, rules('trailing'), 0, o1, 5 * DAY).fail).toBe('max');
    expect(simulateAttempt(ts, rules('trailing-eod'), 0, o1, 5 * DAY).fail).toBeUndefined();
  });

  it('minimum trading days and the time limit', () => {
    expect(simulateAttempt(daily([10]), prog([ph({ minDays: 4 })]), 0, o1, 2 * DAY)).toMatchObject({ passed: false, unfinished: true });
    expect(simulateAttempt(daily([10, 0, 0, 0.1]), prog([ph({ minDays: 4 })]), 0, o1, 10 * DAY).passed).toBe(true);
    expect(simulateAttempt(daily([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]), prog([ph({ maxDays: 5 })]), 0, o1, 30 * DAY)).toMatchObject({ passed: false, fail: 'time' });
    // No trade after the limit, data goes past it → time, not unfinished.
    expect(simulateAttempt(daily([1]), prog([ph({ maxDays: 5 })]), 0, o1, 30 * DAY).fail).toBe('time');
  });

  it('consistency: a single big day must not exceed the limit share of the profit', () => {
    const rules = prog([ph({ consistency: 0.4 })]);
    // +10 % in one day = 100 % of the profit → keep trading; small days after spread it out.
    const r = simulateAttempt(daily([10, 3, 3, 3, 3, 3]), rules, 0, o1, 30 * DAY);
    expect(r.passed).toBe(true);
    expect(r.trades).toBe(6);
  });

  it('two phases: phase 2 starts the next day on a fresh balance; instant (no target) passes by surviving', () => {
    const two = prog([ph({ target: 0.08 }), ph({ target: 0.05 })]);
    const r = simulateAttempt(daily([4, 4, 1, 5]), two, 0, o1, 30 * DAY);
    expect(r.passed).toBe(true);
    expect(r.trades).toBe(4);
    const instant = prog([ph({ target: null, maxDays: 3 })]);
    expect(simulateAttempt(daily([1, -1, 1, 1]), instant, 0, o1, 30 * DAY).passed).toBe(true);
  });

  it('rolling starts, Monte Carlo and the risk ladder agree on an easy edge', () => {
    const rs = Array.from({ length: 300 }, (_, i) => (i % 3 === 0 ? -1 : 1.5));
    const ts = daily(rs);
    const rules = prog([ph({ target: 0.08 }), ph({ target: 0.05 })]);
    const h = historicalPass(ts, rules, 0, 300 * DAY, o1, 50);
    expect(h.attempts).toBeGreaterThan(30);
    expect(h.passRate).toBe(1);
    const days = tradingDays(ts, 0, 300 * DAY);
    const mc = monteCarloPass(days, rules, o1, 200);
    expect(mc.passRate).toBeGreaterThan(0.9);
    expect(monteCarloPass(days, rules, o1, 200)).toEqual(mc);
    const loser = tradingDays(daily(Array.from({ length: 300 }, (_, i) => (i % 2 ? -1 : 0.5))), 0, 300 * DAY);
    expect(monteCarloPass(loser, rules, o1, 200).passRate).toBeLessThan(0.1);
    const b = bestRisk(days, rules, {}, 100);
    expect(b.ladder.length).toBe(7);
    expect(b.stats.passRate).toBeGreaterThanOrEqual(mc.passRate - 0.05);
  });

  it('tradingDays keeps empty weekends so MC day limits stay calendar days (as in historicalPass)', () => {
    // Weekday-only trading (1970-01-01 is a Thursday): days 2,3 and 9,10 are Sat/Sun.
    const ts = daily([1, 1, 0, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1, 1]).filter((_, i) => ![2, 3, 9, 10].includes(i));
    const days = tradingDays(ts, 0, 14 * DAY);
    expect(days.length).toBe(14);
    expect(days[2]).toEqual([]);
    expect(days[10]).toEqual([]);
    // +2R/weekday at 1 % → +10 % needs 5 trading days ≈ 7 calendar days: a 5-day limit can never pass.
    const rules = prog([ph({ maxDays: 5 })]);
    const wk = daily(Array.from({ length: 70 }, () => 2)).filter((t) => ![0, 6].includes(new Date(t.tExit).getUTCDay()));
    const hist = historicalPass(wk, rules, 0, 70 * DAY, o1);
    const mc = monteCarloPass(tradingDays(wk, 0, 70 * DAY), rules, o1, 200);
    expect(mc.passRate).toBeLessThan(0.5);
    expect(Math.abs(mc.passRate - hist.passRate)).toBeLessThan(0.25);
  });

  it('your plan: pass within N days, trades a day, day stop / lock, compounding', () => {
    const rules = prog([ph({ target: 0.1 })]);
    const ts = daily([2, 2, 2, 2, 2, 2]);
    expect(simulateAttempt(ts, rules, 0, o1, 30 * DAY).passed).toBe(true);
    expect(simulateAttempt(ts, rules, 0, { riskPct: 1, passWithinDays: 3 }, 30 * DAY)).toMatchObject({ passed: false, fail: 'goal' });
    expect(simulateAttempt(ts, rules, 0, { riskPct: 2.5, passWithinDays: 2 }, 30 * DAY).passed).toBe(true);
    // 3 trades in one day, max 1 a day → only the first counts
    const three: SimTradeR[] = [1, 2, 3].map((k) => ({ r: 5, tFill: k * H, tExit: k * H + 1 }));
    expect(simulateAttempt(three, rules, 0, { riskPct: 1, maxTradesDay: 1 }, 5 * DAY).trades).toBe(1);
    // day lock at +4 %: the day stops after the first +5R
    expect(simulateAttempt(three, rules, 0, { riskPct: 1, dayLockPct: 4 }, 5 * DAY).trades).toBe(1);
    // day stop at −2 %: losses stop after the first −2R; the daily −5 % is never reached
    const losers: SimTradeR[] = [1, 2, 3].map((k) => ({ r: -2, tFill: k * H, tExit: k * H + 1 }));
    expect(simulateAttempt(losers, rules, 0, { riskPct: 1, dayStopPct: 2 }, 5 * DAY).fail).toBeUndefined();
    expect(simulateAttempt(losers, rules, 0, o1, 5 * DAY).fail).toBe('daily');
    // compounding grows the size after wins
    const c = simulateAttempt(daily([5, 5]), prog([ph({ target: 0.1025 })]), 0, { riskPct: 1, compound: true }, 5 * DAY);
    expect(c.passed).toBe(true);
  });

  it('closed trades only, in exit order, with a cost per trade', () => {
    const ts = closedTrades([
      { r: 1, tFill: 2, tExit: 9 },
      { r: 5, tFill: 1, tExit: 3, open: true },
      { r: 2, tFill: 1, tExit: 4 },
    ]);
    expect(ts.map((t) => t.r)).toEqual([2, 1]);
    const r = simulateAttempt(daily([2, 2, 2, 2, 2]), prog([ph()]), 0, { riskPct: 1, costR: 0.1 }, 6 * DAY);
    expect(r.passed).toBe(false);
  });
});
