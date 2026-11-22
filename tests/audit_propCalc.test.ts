// Audit of the prop-firm "Drawdown ÷ 7" calculator against Pack 8 (PROMPT_Drawdown_Divide_By_7.md + frames 01–12).
import { describe, expect, it } from 'vitest';
import { clampDivisor, lossLadder, MICRO_OF, propFloor, propPlan, propSize, PropSizeInput, replayLog } from '../src/exec/propCalc';

const ACC = { startBalance: 50_000, maxDD: 2_000, type: 'trailing-intraday' as const, lock: true, divisor: 7 };
const base: PropSizeInput = { ...ACC, balance: 50_000, peak: 50_000, stopPoints: 18, pointValue: 2, commission: 1.24, dailyLimit: 0, todayPnl: 0, rewardR: 2 };

describe('the video frames (50k account, $2,000 max loss)', () => {
  it('frames 04–05: $2,000 ÷ 7 = $285.71 ("about $285")', () => {
    const r = propSize(base);
    expect(r.floor).toBe(48_000);
    expect(r.remaining).toBe(2_000);
    expect(r.budget).toBeCloseTo(285.714, 3);
    expect(Math.floor(r.budget)).toBe(285);
  });

  it('frames 06–07: lose $285.71 → $1,714.29 left ("$1,715") → ÷ 7 = $244.90 ("$245")', () => {
    const rows = replayLog(ACC, [{ pnl: -2000 / 7 }]);
    expect(rows[0].remaining).toBeCloseTo(1714.29, 2);
    expect(Math.round(rows[0].remaining)).toBe(1714); // the video rounds the $285 loss first: 2,000 − 285 = 1,715
    expect(2000 - 285).toBe(1715);
    expect(rows[0].nextRisk).toBeCloseTo(244.9, 2);
    expect(Math.round(1715 / 7)).toBe(245);
  });

  it('frame 08: a bad streak cannot wipe the account — after 7 straight losses ~34 % of the drawdown is left', () => {
    let rem = 2000;
    const log: Array<{ pnl: number }> = [];
    for (let i = 0; i < 7; i++) {
      log.push({ pnl: -rem / 7 });
      rem -= rem / 7;
    }
    const out = replayLog(ACC, log);
    expect(out.at(-1)!.breached).toBe(false);
    expect(out.at(-1)!.remaining).toBeCloseTo(679.83, 2);
    expect(out.at(-1)!.nextRisk).toBeCloseTo(97.12, 2);
    // a flat ~$285 risk instead ($286 × 7 = $2,002) blows the account
    const flat = replayLog(ACC, Array.from({ length: 7 }, () => ({ pnl: -286 })));
    expect(flat.at(-1)!.breached).toBe(true);
  });

  it('frames 09–11: a win trails the max-loss limit up — back to ~$2,000 of room and ~$285 risk', () => {
    const rows = replayLog(ACC, [{ pnl: -2000 / 7 }, { pnl: 600 }]);
    // balance 50,314.29 > start → peak moves, floor = min(peak − 2,000, 50,000) = 48,314.29
    expect(rows[1].floor).toBeCloseTo(48_314.29, 2);
    expect(rows[1].remaining).toBeCloseTo(2000, 6);
    expect(rows[1].nextRisk).toBeCloseTo(285.71, 2);
  });

  it('frame 12 / worked-numbers table: remaining ÷ 7 before every trade', () => {
    const want = [2000, 1714.29, 1469.39, 1259.48, 1079.55, 925.33, 793.14, 679.83];
    lossLadder(2000, 7, 7).forEach((r, i) => {
      expect(r.remaining).toBeCloseTo(want[i], 2);
      expect(r.risk).toBeCloseTo(want[i] / 7, 2);
    });
  });
});

describe('Part A calculations', () => {
  it('trailing floor: peak 50k → 48k; 51k → 49k; lock caps at 50k; static = start − maxDD', () => {
    expect(propFloor(ACC, 50_000)).toBe(48_000);
    expect(propFloor(ACC, 51_000)).toBe(49_000);
    expect(propFloor(ACC, 60_000)).toBe(50_000);
    expect(propFloor({ ...ACC, type: 'static' }, 60_000)).toBe(48_000);
  });

  it('example table: REMAINING DD $1,715 → $245; 6 MNQ on an 18-pt stop; LOSSES TO MIN 13', () => {
    const r = propSize({ ...base, balance: 49_715 });
    expect(r.remaining).toBe(1715);
    expect(r.budget).toBeCloseTo(245, 9);
    expect(r.contracts).toBe(6); // floor(245 / (36 + 1.24))
    expect(r.lossesToMin).toBe(13); // ceil(ln(37.24·7 / 1715) / ln(6/7))
  });

  it('example table: NEXT IF LOSS $1,499 → $214 when the position loses its actual risk ($216)', () => {
    const p = propPlan({ ...ACC, balance: 49_715, peak: 50_000, target: 0, dailyLimit: 0, todayPnl: 0, risk: 216, winProfit: 432, recent: [] });
    expect(p.ifLoss.remaining).toBe(1499);
    expect(Math.round(p.ifLoss.nextRisk)).toBe(214);
  });

  it('daily loss limit: budget = min(remaining ÷ 7, daily room ÷ 2)', () => {
    const r = propSize({ ...base, dailyLimit: 500, todayPnl: -200 });
    expect(r.budget).toBe(150);
    expect(r.dailyCapped).toBe(true);
    expect(propSize({ ...base, dailyLimit: 1000 }).budget).toBeCloseTo(2000 / 7, 9);
  });

  it('divisor allowed 3–15, default 7; micro suggestions NQ→MNQ, ES→MES, GC→MGC, CL→MCL', () => {
    expect(clampDivisor(2)).toBe(3);
    expect(clampDivisor(20)).toBe(15);
    expect(clampDivisor(NaN)).toBe(7);
    expect([MICRO_OF.NQ, MICRO_OF.ES, MICRO_OF.GC, MICRO_OF.CL]).toEqual(['MNQ', 'MES', 'MGC', 'MCL']);
  });

  it('contracts = 0 → the red warning text; remaining < 25 % of max DD → warning', () => {
    const z = propSize({ ...base, stopPoints: 200 });
    expect(z.contracts).toBe(0);
    expect(z.warnings).toContain('Risk budget below 1 contract — use the micro contract, tighten the stop, or stand aside.');
    expect(propSize({ ...base, balance: 48_400 }).warnings.join(' ')).toMatch(/under 25 %/);
  });
});
