/**
 * AMT Grade scan row (src/ui/moreScansMount.ts): runAmtGrade — the same engine the chart draws — on one market's
 * closed candles. Stages (the words of src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade · grade X" — the initiative candle closed and the trade is open (rank 7);
 *   - "setup · failed auction below pVAL / above pVAH · waiting for the initiative candle" (rank 6);
 *   - "setup · at pVAL / pVAH · waiting for the initiative candle" (rank 5);
 *   - "TP hit" / "SL hit" / "closed · imbalance zone broke / flat" on the last 3 candles (rank 4);
 *   - otherwise "watch · <stage>".
 * Candle history has no footprint, so the delta is estimated unless the scanner's candles carry one. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { runAmtGrade, type AgParams, type AgSetup } from './amtGrade';
import { barVol, planLine, planMarksAt, scanPx, type ScanPlan } from './scanPlanLine';

export function amtGradeScanBars(bars: readonly CrtBar[], p: Partial<AgParams> = {}): ScanHit {
  const r = runAmtGrade(
    bars.map((b) => {
      const d = (b as CrtBar & { delta?: number }).delta;
      return { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: barVol(b), ...(d !== undefined && Number.isFinite(d) ? { delta: d } : {}) };
    }),
    p,
  );
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const closed = r.trades.filter((t) => t.status !== 'open');
  const wins = closed.filter((t) => t.r > 0).length;
  const sumR = closed.reduce((a, t) => a + t.r, 0);
  const record = closed.length ? `${((wins / closed.length) * 100).toFixed(0)}% of ${closed.length} trades` : 'no closed trade yet';
  const recordSub = `${closed.length ? `${sumR >= 0 ? '+' : ''}${sumR.toFixed(1)}R · ` : ''}${r.sessions.length} sessions${r.approxDelta ? ' · delta estimated' : ''}`;
  const ref = r.sessions[r.sessions.length - 1]?.ref;
  const vaMarks = ref
    ? [
        { price: ref.vah, label: 'pVAH', color: '#ef5350', dash: true },
        { price: ref.poc, label: 'pPOC', color: '#f5a623', dash: true },
        { price: ref.val, label: 'pVAL', color: '#26a69a', dash: true },
      ]
    : [];
  const ctx = ref ? `pVAH ${scanPx(ref.vah)} · pPOC ${scanPx(ref.poc)} · pVAL ${scanPx(ref.val)}` : '';
  const t = (i: number | undefined) => (i === undefined || i < 0 ? undefined : bars[Math.min(i, L)]?.t);
  const plan = (x: AgSetup): ScanPlan => ({ dir: x.dir, entry: x.entry, stop: x.stop, target: x.target });
  const base = { record, recordSub, price };
  const last = r.trades[r.trades.length - 1];

  if (last?.status === 'open') {
    const at = t(last.iTrig);
    return { ...base, stage: `triggered · in trade · grade ${last.grade}`, rank: 7, dir: last.dir, at, lines: [planLine(plan(last)), `location ${last.loc} · trigger ${last.trig}${last.facts.absorption ? ' · absorption' : ''}`, ctx].filter(Boolean), key: `${at}|${last.dir}|open`, distPct: price ? (Math.abs(price - last.entry) / price) * 100 : undefined, marks: [...planMarksAt(plan(last), at), ...vaMarks] };
  }
  if (last && last.iExit !== undefined && L - last.iExit < 3) {
    const stage = last.status === 'win' ? 'TP hit' : last.status === 'loss' ? 'SL hit' : `closed · ${last.status === 'cut' ? 'imbalance zone broke' : 'flat'} (${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R)`;
    return { ...base, stage, rank: 4, dir: last.dir, at: t(last.iExit), lines: [planLine(plan(last)), `grade ${last.grade}`], key: `${t(last.iTrig)}|${last.dir}|${last.status}`, marks: [...planMarksAt(plan(last), t(last.iTrig)), ...vaMarks] };
  }
  const w = r.watch[0];
  if (w) {
    const side = w.dir === 1 ? 'pVAL' : 'pVAH';
    const stage = w.poked ? `setup · failed auction ${w.dir === 1 ? 'below' : 'above'} ${side} · waiting for the initiative candle` : `setup · at ${side} · waiting for the initiative candle`;
    return { ...base, stage, rank: w.poked ? 6 : 5, dir: w.dir, at: t(w.iExt), lines: [`extreme ${scanPx(w.ext)} · edge ${scanPx(w.edge)}`, ctx].filter(Boolean), key: `${t(w.iExt)}|${w.dir}|${w.poked ? 'fa' : 'edge'}`, marks: vaMarks };
  }
  return { ...base, stage: `watch · ${r.stage.charAt(0).toLowerCase()}${r.stage.slice(1)}`, rank: 1, lines: [ctx].filter(Boolean), key: 'none', marks: vaMarks };
}
