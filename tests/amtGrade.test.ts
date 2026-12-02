import { describe, expect, it } from 'vitest';
import { strategyOfText } from '../src/notify/rules';
import { AG_DEFAULTS, agRegime, runAmtGrade, type AgBar } from '../src/indicators/amtGrade';
import { amtGradeScanBars } from '../src/indicators/amtGradeScan';
import { loadAmtGradeUi } from '../src/ui/amtGradeMount';

const M = 60_000;
/** 2026-01-13 / 14 09:30 New York (EST, UTC−5). */
const D1 = Date.UTC(2026, 0, 13, 14, 30);
const D2 = Date.UTC(2026, 0, 14, 14, 30);

/** Day 1: a triangle 99 → 101 → 99 (a flat profile, value area ≈ 99.3–100.7). */
function day1(): AgBar[] {
  const p = (k: number) => 99 + 2 * (1 - Math.abs(k - 39) / 39);
  const out: AgBar[] = [];
  for (let k = 0; k < 78; k++) {
    const o = p(k);
    const c = p(k + 1);
    out.push({ t: D1 + k * 5 * M, o, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, c, v: 100, delta: 0 });
  }
  return out;
}
const REF = runAmtGrade([...day1(), { t: D2, o: 100, h: 100.1, l: 99.9, c: 100, v: 100, delta: 0 }]).sessions[1].ref!;
const VAL = REF.val;

type Row = [number, number, number, number, number, number]; // o h l c v delta, prices relative to VAL
/** Day 2: 10 quiet candles around 100, then `rows` (relative to the previous VAL; dir −1 = mirrored at VAH), then a steady climb. */
function day2(rows: Row[], climb = 40, step = 0.08, dir: 1 | -1 = 1): AgBar[] {
  const E = dir === 1 ? VAL : REF.vah;
  const out: AgBar[] = [];
  let k = 0;
  for (; k < 10; k++) out.push({ t: D2 + k * 5 * M, o: 100, h: 100.15, l: 99.95, c: k % 2 ? 100 : 100.1, v: 100, delta: 0 });
  for (const [o, h, l, c, v, delta] of rows) out.push(dir === 1 ? { t: D2 + k++ * 5 * M, o: E + o, h: E + h, l: E + l, c: E + c, v, delta } : { t: D2 + k++ * 5 * M, o: E - o, h: E - l, l: E - h, c: E - c, v, delta: -delta });
  let c = out[out.length - 1].c;
  for (let j = 0; j < climb; j++) {
    const o = c;
    c = o + dir * step;
    out.push({ t: D2 + k++ * 5 * M, o, h: Math.max(o, c) + 0.02, l: Math.min(o, c) - 0.02, c, v: 100, delta: 20 * dir });
  }
  return [...day1(), ...out];
}
const DROP: Row = [100 - VAL, 100.02 - VAL, 0.02, 0.1, 250, -150];
const POKE: Row = [0.1, 0.12, -0.3, -0.2, 300, -200];
const ABSORB: Row = [-0.2, -0.1, -0.3, -0.12, 300, -100];
const DRY: Row = [-0.12, -0.1, -0.2, -0.13, 60, 0];
const INIT: Row = [-0.13, 0.3, -0.15, 0.25, 350, 200];
const I_TRIG = 78 + 10 + 4;

describe('AMT Grade engine', () => {
  it('A+ : failed auction below the previous VAL, absorption, extreme delta back inside', () => {
    const r = runAmtGrade(day2([DROP, POKE, ABSORB, DRY, INIT]), { rr: 1 });
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t).toMatchObject({ dir: 1, iTrig: I_TRIG, loc: 'A', trig: 'A', grade: 'A+', taken: true, status: 'win' });
    expect(t.entry).toBeCloseTo(VAL + 0.25, 9);
    expect(t.stop).toBeLessThan(VAL - 0.3);
    expect(t.facts.absorption).toBe(true);
    expect(t.r).toBeCloseTo(1, 9);
  });

  it('mirrors for shorts at the previous VAH', () => {
    const r = runAmtGrade(day2([[REF.vah - 100, REF.vah - 99.98, 0.02, 0.1, 250, -150], POKE, ABSORB, DRY, INIT], 40, 0.08, -1), { rr: 1 });
    expect(r.trades[0]).toMatchObject({ dir: -1, iTrig: I_TRIG, grade: 'A+', status: 'win' });
  });

  it('grades the location B when price holds at the edge (no poke)', () => {
    const hold: Row[] = [DROP, [0.1, 0.12, 0.01, 0.05, 300, -200], [0.05, 0.1, 0.01, 0.08, 300, -100], [0.08, 0.1, 0.03, 0.06, 60, 0], [0.06, 0.4, 0.04, 0.35, 350, 200]];
    const t = runAmtGrade(day2(hold)).setups[0];
    expect(t).toMatchObject({ loc: 'B', trig: 'A', grade: 'A' });
  });

  it('grades the trigger B (volume dries up) and C (strong low, no exhaustion)', () => {
    const noAbs: Row = [-0.2, -0.1, -0.3, -0.12, 300, 0];
    expect(runAmtGrade(day2([DROP, POKE, noAbs, DRY, INIT])).setups[0]).toMatchObject({ loc: 'A', trig: 'B', grade: 'A' });
    const busy: Row = [-0.12, -0.1, -0.2, -0.13, 300, 0];
    expect(runAmtGrade(day2([DROP, POKE, noAbs, busy, INIT])).setups[0]).toMatchObject({ loc: 'A', trig: 'C', grade: 'B' });
  });

  it('skips grades below the minimum and the side against your bias', () => {
    const s = runAmtGrade(day2([DROP, POKE, ABSORB, DRY, INIT]), { minGrade: 'A+', sides: 'short' }).setups[0];
    expect(s).toMatchObject({ taken: false, status: 'skip' });
    expect(s.why).toMatch(/bias short only/);
    const noAbs: Row = [-0.2, -0.1, -0.3, -0.12, 300, 0];
    const busy: Row = [-0.12, -0.1, -0.2, -0.13, 300, 0];
    expect(runAmtGrade(day2([DROP, POKE, noAbs, busy, INIT]), { minGrade: 'A' }).setups[0].why).toMatch(/grade B below A/);
  });

  it('needs an initiative candle: low volume or no delta → no trigger', () => {
    expect(runAmtGrade(day2([DROP, POKE, ABSORB, DRY, [-0.13, 0.3, -0.15, 0.25, 90, 60]])).setups).toHaveLength(0);
    expect(runAmtGrade(day2([DROP, POKE, ABSORB, DRY, [-0.13, 0.3, -0.15, 0.25, 350, 0]])).setups).toHaveLength(0);
  });

  it('gets out when the imbalance zone is violated, before the stop', () => {
    const r = runAmtGrade(day2([DROP, POKE, ABSORB, DRY, INIT, [0.25, 0.26, -0.22, -0.2, 100, -50]], 0));
    const t = r.trades[0];
    expect(t).toMatchObject({ status: 'cut', iExit: I_TRIG + 1, exitWhy: 'imbalance zone violated' });
    expect(t.r).toBeGreaterThan(-1);
    expect(runAmtGrade(day2([DROP, POKE, ABSORB, DRY, INIT, [0.25, 0.26, -0.22, -0.2, 100, -50]], 0), { clusterExit: false }).trades[0].status).not.toBe('cut');
  });

  it('has no look-ahead: the trigger candle alone gives the same open trade', () => {
    const bars = day2([DROP, POKE, ABSORB, DRY, INIT]);
    const full = runAmtGrade(bars).trades[0];
    const part = runAmtGrade(bars.slice(0, I_TRIG + 1)).trades[0];
    expect(part).toMatchObject({ status: 'open', iTrig: full.iTrig, entry: full.entry, stop: full.stop, target: full.target, grade: full.grade });
    expect(runAmtGrade(bars.slice(0, I_TRIG)).watch[0]).toMatchObject({ dir: 1, poked: true });
  });

  it('classifies the regime by directionality and volatility', () => {
    const up = Array.from({ length: 10 }, (_, k) => ({ o: 100 + k, h: 101.2 + k, l: 99.8 + k, c: 101 + k }));
    expect(agRegime(up, 10, 0.3, 1.15)).toMatchObject({ kind: 'dirLow', dir: 1 });
    const range = Array.from({ length: 10 }, (_, k) => ({ o: 100, h: 101, l: 99, c: k % 2 ? 100.5 : 99.5 }));
    expect(agRegime(range, 10, 0.3, 1.15).kind).toBe('rotLow');
    expect(agRegime(range.slice(0, 2), 10, 0.3, 1.15).kind).toBe('unknown');
  });
});

describe('AMT Grade scan + settings', () => {
  it('reports the failed auction, then the trade', () => {
    const bars = day2([DROP, POKE, ABSORB, DRY, INIT]);
    expect(amtGradeScanBars(bars.slice(0, I_TRIG))).toMatchObject({ stage: 'setup · failed auction below pVAL · waiting for the initiative candle', rank: 6, dir: 1 });
    expect(amtGradeScanBars(bars.slice(0, I_TRIG + 1))).toMatchObject({ stage: 'triggered · in trade · grade A+', rank: 7, dir: 1 });
  });
  it('counts its alerts as AMT Grade', () => {
    expect(strategyOfText('AMT Grade scan · ES 1m · LONG triggered · in trade · grade A+')).toBe('AMT Grade');
    expect(strategyOfText('AMT Grade · ES · BUY @ 1 · SL 0 · TP 6')).toBe('AMT Grade');
  });
  it('loads the defaults', () => {
    expect(loadAmtGradeUi().p).toEqual(AG_DEFAULTS);
  });
});
