/**
 * Step NR4 scan row (src/ui/moreScansMount.ts): runStepNr4 — the same engine the chart draws — on one market's closed
 * candles. Stages (the words of src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade" — a breakout is open (rank 7);
 *   - "armed · compression of N · buy stop X / sell stop Y" — levels waiting, today's trade not taken (rank 6);
 *   - "setup · N−1 shrinking candles, one more" (rank 5);
 *   - "TP hit" / "SL hit" — the trade closed on the last 3 candles (rank 4);
 *   - otherwise "watch · <stage>".
 * Key = compression candle (or entry candle + side), no scan time. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { SN_DEFAULTS, runStepNr4, snStats, type SnParams, type SnTrade } from './stepNr4';
import { planLine, planMarksAt, scanPx, type ScanPlan } from './scanPlanLine';

export function stepNr4ScanBars(bars: readonly CrtBar[], p: Partial<SnParams> = {}): ScanHit {
  const P: SnParams = { ...SN_DEFAULTS, ...p };
  const r = runStepNr4(bars, P);
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const st = snStats(r.trades);
  const record = st.trades ? `${(st.winRate * 100).toFixed(0)}% of ${st.trades} trades` : 'no closed trade yet';
  const recordSub = st.trades ? `${st.sumR >= 0 ? '+' : ''}${st.sumR.toFixed(1)}R (gross)` : '';
  const base = { record, recordSub, price };
  const t = (i: number | undefined) => (i === undefined ? undefined : bars[Math.min(i, L)]?.t);
  /** TP shown = the next profit piece (or the last one once all are off); the rest rides the trail. */
  const plan = (x: SnTrade): ScanPlan => {
    const lv = [P.scale1R, P.scale2R].filter((v) => v > 0);
    const rm = lv[Math.min(x.pieces.length, lv.length - 1)] ?? 1;
    return { dir: x.dir, entry: x.entry, stop: x.stop, target: x.entry + x.dir * rm * Math.abs(x.entry - x.stop0) };
  };
  const last = r.trades[r.trades.length - 1];
  if (last?.status === 'open') {
    const at = t(last.iEntry);
    return { ...base, stage: 'triggered · in trade', rank: 7, dir: last.dir, at, lines: [`${planLine(plan(last))} (trailing ${P.trailAtr} ATR)`, `${last.pieces.length} piece(s) off · best ${last.mfeR.toFixed(1)}R`], key: `${at}|${last.dir}|open`, distPct: price ? (Math.abs(price - last.entry) / price) * 100 : undefined, marks: planMarksAt(plan(last), at) };
  }
  if (last && last.iExit !== undefined && L - last.iExit < 3) {
    const stage = last.r > 0 ? 'TP hit' : `SL hit (${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R)`;
    return { ...base, stage, rank: 4, dir: last.dir, at: t(last.iExit), lines: [`${planLine(plan(last))} · ${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R · ${last.pieces.length} piece(s) off`], key: `${t(last.iEntry)}|${last.dir}|${last.status}`, marks: planMarksAt(plan(last), t(last.iEntry)) };
  }
  const s = r.now.setup;
  if (s && !r.now.dayUsed) {
    const lv = [r.now.buyStop !== undefined ? `buy stop ${scanPx(r.now.buyStop)}` : '', r.now.sellStop !== undefined ? `sell stop ${scanPx(r.now.sellStop)}` : ''].filter(Boolean).join(' / ');
    const marks = [
      ...(r.now.buyStop !== undefined ? [{ price: r.now.buyStop, label: 'buy stop', color: '#26a69a', dash: true }] : []),
      ...(r.now.sellStop !== undefined ? [{ price: r.now.sellStop, label: 'sell stop', color: '#ef5350', dash: true }] : []),
    ];
    return { ...base, stage: `armed · compression of ${P.steps} · ${lv}`, rank: 6, at: t(s.iLast), lines: [`ranges ${s.ranges.map((x) => scanPx(x)).join(' ≥ ')}`, 'first side to trigger cancels the other · one and done'], key: `${t(s.iLast)}|armed`, marks };
  }
  if (r.now.run === P.steps - 1) return { ...base, stage: `setup · ${r.now.run} shrinking candles, one more`, rank: 5, at: t(L - r.now.run + 1), lines: [], key: `${t(L - r.now.run + 1)}|setup` };
  return { ...base, stage: `watch · ${r.stage.charAt(0).toLowerCase()}${r.stage.slice(1)}`, rank: 1, lines: [], key: 'none' };
}
