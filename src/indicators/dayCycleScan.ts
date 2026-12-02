/**
 * AMD Cycle scan row (src/ui/moreScansMount.ts): runDayCycle + dayCycleNow — the same engine the chart draws — on
 * one market's closed candles, for the day cycle (Asia → London → NY) or the 4H cycle. The current cycle's plan:
 * the Judas sweep closed back inside sets the bias (dir); stop = the sweep extreme; target = the range extreme on
 * the far side, or the engine's next expansion target (1× / 2× the range) when price is already past it. Stages (src/notify/rules.ts SCAN_STAGES words):
 *   - "swept · waiting for a close back inside" (rank 2);
 *   - "setup · bias set, waiting for displacement" — limit at the cycle open (rank 5);
 *   - "triggered · displacement" — entry at the displacement close (rank 6), then "TP hit" / "SL hit" (rank 4);
 *   - otherwise the phase ("watch · Accumulation …").
 * Key = cycle key + side + stage (no scan time). Record = that market's hit rate of biased cycles. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { DAY_CYCLE_DEFAULTS, type DayCycleParams, dayCycleNow, type DcUnit, runDayCycle } from './dayCycle';
import { planLine, planMarksAt, scanPx, type ScanPlan, walkPlan } from './scanPlanLine';

export function dayCycleScanBars(bars: readonly CrtBar[], p: Partial<DayCycleParams> = DAY_CYCLE_DEFAULTS, unit: DcUnit = 'day', nowTs?: number): ScanHit {
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const barMs = L > 0 ? bars[L].t - bars[L - 1].t : 0;
  const now = nowTs ?? (bars[L]?.t ?? 0) + barMs;
  const r = runDayCycle(bars, p, now, unit);
  const name = unit === 'day' ? 'Day' : '4H';
  const st = r.stats;
  const record = st.biased ? `${st.hitPct.toFixed(0)}% of ${name} biases followed` : `no biased ${name} cycles yet`;
  const recordSub = `${st.hits}/${st.biased} biased · textbook ${st.textbookHits}/${st.textbook}`;
  const n = dayCycleNow(r, now, p, scanPx, (i) => new Date(bars[i]?.t ?? 0).toISOString().slice(11, 16));
  const c = r.cycles[r.cycles.length - 1];
  const base = { record, recordSub, price };
  if (!c || !n) return { ...base, stage: 'watch · no cycle yet', rank: 0, lines: [], key: 'none' };
  const rg = c.range;
  const zones = rg ? [{ top: rg.hi, bot: rg.lo, label: unit === 'day' ? 'Asia range' : 'Prior 4H', color: 'rgba(126,87,194,0.16)', t: bars[rg.i0]?.t }] : [];
  const info = n.lines.slice(0, 2);
  const sw = c.sweeps.find((s) => s.reclaimI !== undefined) ?? c.sweeps[0];
  if (!c.bias || !sw || sw.reclaimI === undefined || !rg) {
    if (sw && !c.done) return { ...base, stage: `swept · ${unit === 'day' ? 'Asia' : 'prior 4H'} ${sw.side}, waiting for a close back inside`, rank: 2, dir: sw.side === 'low' ? 1 : -1, at: bars[sw.i]?.t, lines: info, key: `${c.key}|${sw.side}|swept`, zones };
    return { ...base, stage: `watch · ${n.headline}`, rank: 1, lines: info, key: 'none', zones };
  }
  const dir = c.bias;
  /** The first expansion target beyond the entry (far range extreme, then 1× / 2× the range). */
  const targetFor = (entry: number) => n.targets.find((x) => (x.price - entry) * dir > 0)?.price ?? (dir === 1 ? rg.hi : rg.lo);
  if (!c.disp) {
    const entry = c.refOpen ?? bars[sw.reclaimI].c;
    const target = targetFor(entry);
    const plan: ScanPlan = { dir, entry, stop: sw.extreme, target };
    const ok = (entry - plan.stop) * dir > 0 && (target - entry) * dir > 0;
    const t = bars[sw.reclaimI].t;
    return {
      ...base,
      stage: 'setup · bias set, waiting for displacement',
      rank: c.done ? 1 : ok ? 5 : 3,
      dir,
      at: t,
      lines: [ok ? planLine(plan) : `stop ${scanPx(sw.extreme)} · target ${scanPx(target)}`, ...info],
      key: `${c.key}|${dir}|bias`,
      distPct: price ? (Math.abs(price - entry) / price) * 100 : undefined,
      marks: ok ? planMarksAt(plan, t) : undefined,
      zones,
    };
  }
  const target = targetFor(c.disp.close);
  const plan: ScanPlan = { dir, entry: c.disp.close, stop: sw.extreme, target };
  const t = bars[c.disp.i].t;
  if ((plan.entry - plan.stop) * dir <= 0 || (target - plan.entry) * dir <= 0)
    return { ...base, stage: `watch · ${n.headline}`, rank: 1, dir, at: t, lines: info, key: `${c.key}|${dir}|late`, zones };
  const w = walkPlan(bars, c.disp.i, plan);
  const recent = w.i !== undefined && L - w.i < 3;
  const stage = w.outcome === 'tp' ? 'TP hit' : w.outcome === 'sl' ? 'SL hit' : 'triggered · displacement';
  return {
    ...base,
    stage,
    rank: w.outcome === 'open' ? (c.done ? 3 : 6) : recent ? 4 : 1,
    dir,
    at: t,
    lines: [planLine(plan), ...info],
    key: `${c.key}|${dir}|${w.outcome}`,
    distPct: w.outcome === 'open' && price ? (Math.abs(price - plan.entry) / price) * 100 : undefined,
    marks: planMarksAt(plan, t),
    zones,
  };
}
