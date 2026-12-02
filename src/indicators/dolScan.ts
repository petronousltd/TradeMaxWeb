/**
 * DOL Model scan row (src/ui/moreScansMount.ts): runDolModel — the same engine the chart draws — on one market's
 * closed candles. Stages (the words of src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade" — the entry at the first FVG filled and the trade is open (rank 7);
 *   - "armed · first FVG ✓ · waiting for the retrace into discount" — the limit is placed (rank 6);
 *   - "setup · IFVG ✓ / manipulation leg / DOL picked · waiting …" — the model is building inside NY AM (rank 5);
 *   - "TP hit" / "SL hit" / "closed · breakeven / flat" on the last 3 candles (rank 4);
 *   - otherwise "watch · <stage>".
 * No SMT peer on a scan (one market at a time): SMT "require" is scanned as "bonus" and the note says so. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { runDolModel, type DolParams, type DolTrade } from './dolModel';
import { planLine, planMarksAt, scanPx, type ScanPlan } from './scanPlanLine';

export function dolScanBars(bars: readonly CrtBar[], p: Partial<DolParams> = {}): ScanHit {
  const r = runDolModel(
    bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c })),
    { ...p, smt: p.smt === 'off' ? 'off' : 'bonus' },
  );
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const closed = r.trades.filter((t) => t.outcome !== 'open');
  const wins = closed.filter((t) => t.r > 0).length;
  const sumR = closed.reduce((a, t) => a + t.r, 0);
  const record = closed.length ? `${((wins / closed.length) * 100).toFixed(0)}% of ${closed.length} trades` : 'no closed trade yet';
  const recordSub = `${closed.length ? `${sumR >= 0 ? '+' : ''}${sumR.toFixed(1)}R · ` : ''}${r.days.length} sessions${r.tfWarning ? ` · ${r.tfWarning}` : ''}`;
  const best = r.now?.best;
  const dolMark = best ? [{ price: best.price, label: `DOL ${best.label}`, color: '#f5a623', dash: true }] : [];
  const ctx = best ? `DOL ${best.label} ${scanPx(best.price)}` : '';
  const t = (i: number | undefined) => (i === undefined || i < 0 ? undefined : bars[Math.min(i, L)]?.t);
  const plan = (x: DolTrade): ScanPlan => ({ dir: x.dir, entry: x.entry, stop: x.stop0, target: x.target });
  const base = { record, recordSub, price };
  const last = r.trades[r.trades.length - 1];
  const stage = r.stage;

  if (last?.outcome === 'open') {
    const at = t(last.i);
    return { ...base, stage: 'triggered · in trade', rank: 7, dir: last.dir, at, lines: [planLine(plan(last)), `→ ${last.dol} · ${last.manip}`], key: `${at}|${last.dir}|open`, distPct: price ? (Math.abs(price - last.entry) / price) * 100 : undefined, marks: [...planMarksAt(plan(last), at), ...dolMark] };
  }
  if (last && last.iExit >= 0 && L - last.iExit < 3) {
    const st = last.outcome === 'win' ? 'TP hit' : last.outcome === 'loss' ? 'SL hit' : `closed · ${last.outcome === 'be' ? 'breakeven' : 'flat'} (${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R)`;
    return { ...base, stage: st, rank: 4, dir: last.dir, at: t(last.iExit), lines: [planLine(plan(last)), `→ ${last.dol}`], key: `${t(last.i)}|${last.dir}|${last.outcome}`, marks: [...planMarksAt(plan(last), t(last.i)), ...dolMark] };
  }
  const day = r.days[r.days.length - 1];
  const dir = day?.range?.dir ?? best?.side;
  const lower = `${stage.charAt(0).toLowerCase()}${stage.slice(1)}`;
  if (/^First FVG .*✓ · waiting for the retrace/.test(stage)) {
    return { ...base, stage: `armed · ${lower}`, rank: 6, dir, at: t(L), lines: [ctx].filter(Boolean), key: `${day?.day}|${dir}|armed`, marks: dolMark };
  }
  if (/^(IFVG ✓|Manipulation leg|DOL .* waiting for the manipulation)/.test(stage)) {
    const k = stage.startsWith('IFVG') ? 'ifvg' : stage.startsWith('Manipulation') ? 'leg' : 'dol';
    return { ...base, stage: `setup · ${lower}`, rank: 5, dir, at: t(L), lines: [ctx].filter(Boolean), key: `${day?.day}|${dir}|${k}`, marks: dolMark };
  }
  return { ...base, stage: `watch · ${lower}`, rank: best ? 2 : 1, dir, lines: [ctx].filter(Boolean), key: 'none', marks: dolMark };
}
