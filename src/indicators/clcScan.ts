/**
 * CLC Model scan row (src/ui/moreScansMount.ts): runClcModel — the same engine the chart draws — on one market's
 * closed candles. Stages (the words of src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade" — a confirmed break of balance and the trade is open (rank 7);
 *   - "setup · balance at the edge · close above / below X triggers" — balanced, extreme delta row at that edge and
 *     the last close within `armAtr` ATR of the trigger (rank 5);
 *   - "TP hit" / "SL hit" / "closed · session over" on the last 3 candles (rank 4);
 *   - otherwise "watch · <stage>".
 * Key = entry candle (or session + side for the armed stage) + stage, no scan time. Record = that market's closed
 * trades. Candle history has no footprint: volume is spread over each candle, the delta is estimated from the candle
 * unless the bars carry one, and the stop goes beyond the candle's extreme. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { runClcModel, type ClcBar, type ClcParams, type ClcSetup } from './clcModel';
import { barVol, planLine, planMarksAt, scanPx, type ScanPlan } from './scanPlanLine';
import type { VpSessionSpec } from './vwapProfile';

export const CLC_ARM_ATR = 0.5;

export function clcScanBars(bars: readonly CrtBar[], p: Partial<ClcParams>, spec: VpSessionSpec, armAtr = CLC_ARM_ATR): ScanHit {
  const cb: ClcBar[] = bars.map((b) => {
    const d = (b as CrtBar & { delta?: number }).delta;
    return { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: barVol(b), ...(d !== undefined && Number.isFinite(d) ? { delta: d } : {}) };
  });
  const L = cb.length - 1;
  const price = cb[L]?.c ?? NaN;
  const r = runClcModel(cb, p, { spec });
  const closed = r.trades.filter((s) => s.status !== 'open');
  const wins = closed.filter((s) => s.r > 1e-9).length;
  const net = closed.reduce((a, s) => a + s.r, 0);
  const record = closed.length ? `${((wins / closed.length) * 100).toFixed(0)}% of ${closed.length} trades` : 'no closed trade yet';
  const recordSub = `${closed.length ? `${net >= 0 ? '+' : ''}${net.toFixed(1)}R net (gross) · ` : ''}${r.setups.filter((s) => s.status === 'skip').length} breaks not confirmed${r.timeProfile ? ' · no volume: time profile' : ''}`;
  const n = r.now;
  const ctx = n.vah !== undefined && n.val !== undefined && n.poc !== undefined ? `VA ${scanPx(n.val)}–${scanPx(n.vah)} · POC ${scanPx(n.poc)}${n.look ? ` · ${n.inside}/${n.look} inside` : ''}` : '';
  const levelMarks = [
    ...(n.poc !== undefined ? [{ price: n.poc, label: 'POC', color: '#f23645', dash: true }] : []),
    ...(n.vah !== undefined ? [{ price: n.vah, label: 'VAH', color: '#2962ff', dash: true }] : []),
    ...(n.val !== undefined ? [{ price: n.val, label: 'VAL', color: '#2962ff', dash: true }] : []),
  ];
  const t = (i: number | undefined) => (i === undefined ? undefined : cb[Math.min(i, L)]?.t);
  const plan = (s: ClcSetup): ScanPlan => ({ dir: s.dir, entry: s.entry, stop: s.stop0, target: s.target });
  const lineOf = (s: ClcSetup) => `${planLine(plan(s))} · ${s.targetWhy}`;
  const base = { record, recordSub, price };

  const open = r.trades.find((s) => s.status === 'open');
  if (open) {
    const at = t(open.iBreak);
    return { ...base, stage: 'triggered · in trade', rank: 7, dir: open.dir, at, lines: [lineOf(open), ctx].filter(Boolean), key: `${at}|${open.dir}|open`, distPct: price ? (Math.abs(price - open.entry) / price) * 100 : undefined, marks: [...planMarksAt(plan(open), at), ...levelMarks] };
  }
  const last = [...r.trades].reverse().find((s) => s.iExit !== undefined);
  if (last && last.iExit !== undefined && L - last.iExit < 3) {
    const stage = last.status === 'win' ? 'TP hit' : last.status === 'loss' ? 'SL hit' : last.status === 'be' ? 'SL hit · breakeven' : `closed · session over (${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R)`;
    return { ...base, stage, rank: 4, dir: last.dir, at: t(last.iExit), lines: [lineOf(last), ctx].filter(Boolean), key: `${t(last.iBreak)}|${last.dir}|${last.status}`, marks: [...planMarksAt(plan(last), t(last.iBreak)), ...levelMarks] };
  }
  if (n.balanced && n.atr > 0 && Number.isFinite(price)) {
    const arm = ([1, -1] as const)
      .map((dir) => ({ dir, trig: dir === 1 ? n.longTrigger : n.shortTrigger }))
      .filter((x): x is { dir: 1 | -1; trig: number } => x.trig !== undefined && x.dir * (x.trig - price) >= 0 && Math.abs(x.trig - price) <= armAtr * n.atr)
      .sort((a, b) => Math.abs(a.trig - price) - Math.abs(b.trig - price))[0];
    if (arm) {
      const delta = arm.dir === 1 ? n.bullDelta : n.bearDelta;
      return {
        ...base,
        stage: `setup · balance at the edge · close ${arm.dir === 1 ? 'above' : 'below'} ${scanPx(arm.trig)} triggers the ${arm.dir === 1 ? 'long' : 'short'}`,
        rank: 5,
        dir: arm.dir,
        at: t(L),
        lines: [`${arm.dir === 1 ? 'VAH' : 'VAL'} + ${arm.dir === 1 ? 'buying' : 'selling'} delta row${delta !== undefined ? ` (${delta >= 0 ? '+' : ''}${Math.round(delta)})` : ''} · needs volume and no absorption`, ctx].filter(Boolean),
        key: `${n.session}|${arm.dir}|armed`,
        distPct: price ? (Math.abs(price - arm.trig) / price) * 100 : undefined,
        marks: [{ price: arm.trig, label: arm.dir === 1 ? 'Long trigger' : 'Short trigger', color: '#e8ecf4', dash: true }, ...levelMarks],
      };
    }
  }
  return { ...base, stage: `watch · ${r.stage.charAt(0).toLowerCase()}${r.stage.slice(1)}`, rank: n.balanced ? 2 : 1, lines: [ctx].filter(Boolean), key: 'none', marks: levelMarks };
}
