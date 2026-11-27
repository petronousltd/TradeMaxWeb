/**
 * Bias audit of every Report strategy (writes a JSON report when AUDIT_OUT is set).
 *
 * 1. Random-walk test: on a driftless random walk (each open = the previous close, so no gaps; 16 additive sub-steps a
 *    bar, a near-continuous path like tick-built candles), a stop/target strategy with honest fills has an expected R of
 *    exactly 0 (optional stopping on a martingale). A mean R clearly above 0 means look-ahead or optimistic fills.
 *    (With 1–4 sub-steps a stop order 'filled at its level' after a jump is itself optimistic, so the path must be fine.)
 * 2. Future-swap test: cut the bars at k, replace every later bar with a different random future, run again. A causal
 *    strategy gives the same entries (fill time, side, entry price) for every trade filled before the end of bar k.
 */
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { REPORT_STRATEGIES } from '../src/report/strategies';

type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
const TF = 15 * 60_000;
const T0 = Date.UTC(2026, 6, 1);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Driftless random walk in log space with volatility clusters; each bar opens at the previous close. */
function walk(n: number, seed: number, start = 1000, t0 = T0, startIdx = 0): Bar[] {
  const r = rng(seed);
  const out: Bar[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const vol = 0.0015 * (0.6 + 0.8 * Math.abs(Math.sin((i + startIdx) / 120)));
    const o = p;
    // 16 additive sub-steps: an exact martingale with a near-continuous path; the close is the last one.
    let x = o;
    let h = o;
    let l = o;
    for (let k = 0; k < 16; k++) {
      x += x * (r() - 0.5) * vol * 0.85;
      h = Math.max(h, x);
      l = Math.min(l, x);
    }
    out.push({ t: t0 + (i + startIdx) * TF, o, h, l, c: x, v: 100 + r() * 900 });
    p = x;
  }
  return out;
}

const keyOf = (t: { tFill: number; dir: number; entry: number }) => `${t.tFill}|${t.dir}|${t.entry.toPrecision(8)}`;

interface Row {
  id: string;
  name: string;
  n: number;
  meanR: number;
  sdR: number;
  tStat: number;
  win: number;
  swapChecked: number;
  swapMismatch: number;
  example?: string;
  ms: number;
}

const strategies = REPORT_STRATEGIES.filter((s) => !s.secondaryOnly && !s.state);
const rows: Row[] = [];

describe('Report strategies: bias audit', () => {
  for (const st of strategies) {
    it(`${st.name}`, () => {
      const tf = st.tfProblem(TF) ? (st.tfProblem(5 * 60_000) ? st.defaultTf : 5 * 60_000) : TF;
      const t0 = performance.now();
      // 1. Random walk, 4 seeds × 3,000 bars.
      const rs: number[] = [];
      let wins = 0;
      for (const seed of [101, 202, 303, 404]) {
        const bars = walk(3000, seed).map((b, i) => ({ ...b, t: T0 + i * tf }));
        for (const t of st.run(bars, 'RW', 'Audit', tf)) {
          if (t.open) continue;
          rs.push(t.r);
          if (t.r > 0) wins++;
        }
      }
      const n = rs.length;
      const mean = n ? rs.reduce((a, b) => a + b, 0) / n : 0;
      const sd = n > 1 ? Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
      // 2. Future swap at 3 cut points of one walk.
      let checked = 0;
      let mismatch = 0;
      let example: string | undefined;
      const base = walk(3000, 505).map((b, i) => ({ ...b, t: T0 + i * tf }));
      const full = st.run(base, 'RW', 'Audit', tf);
      for (const k of [1200, 1900, 2500]) {
        const cutEnd = base[k].t + tf;
        const alt = [...base.slice(0, k + 1), ...walk(3000 - k - 1, 9000 + k, base[k].c, T0, k + 1).map((b, i) => ({ ...b, t: T0 + (k + 1 + i) * tf }))];
        const swapped = st.run(alt, 'RW', 'Audit', tf);
        const A = new Set(full.filter((t) => t.tFill < cutEnd).map(keyOf));
        const B = new Set(swapped.filter((t) => t.tFill < cutEnd).map(keyOf));
        for (const x of A) {
          checked++;
          if (!B.has(x)) {
            mismatch++;
            example ??= `cut ${k}: entry ${x} only with the real future`;
          }
        }
        for (const x of B)
          if (!A.has(x)) {
            mismatch++;
            example ??= `cut ${k}: entry ${x} only with the swapped future`;
          }
      }
      rows.push({ id: st.id, name: st.name, n, meanR: mean, sdR: sd, tStat: sd > 0 ? (mean / sd) * Math.sqrt(n) : 0, win: n ? wins / n : 0, swapChecked: checked, swapMismatch: mismatch, example, ms: Math.round(performance.now() - t0) });
      // No entry may depend on bars after it, and no strategy may make money on pure noise (|t| < 3.5 allows chance
      // over ~20 strategies; a biased engine sat at t = 4–8).
      expect(mismatch, example).toBe(0);
      const tStat = sd > 0 ? (mean / sd) * Math.sqrt(n) : 0;
      // A documented conservative engine (it understates; see ReportStrategy.knownBias) may lose on noise, never win.
      // Under 10 trades a t-statistic says nothing (two small winners give t ≈ 5): only the look-ahead check applies.
      if (n < 10) return;
      if (st.knownBias === 'conservative') expect(tStat).toBeLessThan(3.5);
      else expect(Math.abs(tStat)).toBeLessThan(3.5);
    }, 600_000);
  }

  it('combine: a secondary that fires only after the entry does not confirm it', async () => {
    const { combineTrades } = await import('../src/report/combine');
    const H = 3_600_000;
    const p = { symbol: 'X', venue: 'V', strategy: 'p', dir: 1 as const, entry: 100, sl: 99, r: 2, how: 'tp', tFill: 10 * H, tExit: 20 * H };
    const after = { ...p, strategy: 's', r: 0, how: 'signal', tFill: 12 * H, tExit: 12 * H };
    const before = { ...after, tFill: 8 * H, tExit: 8 * H };
    const rule = { primary: 'p', secondaries: ['s'], mode: 'filter' as const, agree: 'all' as const, windowMs: 4 * H };
    expect(combineTrades([p, after], rule)).toHaveLength(0);
    expect(combineTrades([p, before], rule)).toHaveLength(1);
  });

  it('writes the report', () => {
    rows.sort((a, b) => b.tStat - a.tStat);
    if (process.env.AUDIT_OUT) writeFileSync(process.env.AUDIT_OUT, JSON.stringify(rows, null, 1));
    expect(rows.length).toBe(strategies.length);
  });
});
