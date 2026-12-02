/**
 * Hurst Rotation scan row (src/ui/moreScansMount.ts): runHurstRotation — the same engine the chart draws — on one
 * market's closed candles. Stages (the words of src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade" — the breakout closed and the trade is open (rank 7);
 *   - "setup · persistent + rotation · waiting for a close above the 5-bar high X" — Hurst > 50 and the
 *     autocorrelation ≤ −0.1 on the last bar, no position (rank 5);
 *   - "TP hit" / "SL hit" (the trailing stop, its R in brackets) on the last 3 candles (rank 4);
 *   - otherwise "watch · <stage>".
 * Key = entry candle + side + stage, no scan time. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { HR_DEFAULTS, runHurstRotation, type HrParams, type HrTrade } from './hurstRotation';
import { planLine, planMarksAt, scanPx, type ScanPlan } from './scanPlanLine';

export function hurstRotationScanBars(bars: readonly CrtBar[], p: Partial<HrParams> = {}): ScanHit {
  const r = runHurstRotation(bars, p);
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const closed = r.trades.filter((t) => t.status !== 'open');
  const wins = closed.filter((t) => t.pnl > 0).length;
  const sumR = closed.reduce((a, t) => a + t.r, 0);
  const record = closed.length ? `${((wins / closed.length) * 100).toFixed(0)}% of ${closed.length} trades` : 'no closed trade yet';
  const recordSub = closed.length ? `${sumR >= 0 ? '+' : ''}${sumR.toFixed(1)}R (gross)` : '';
  const n = r.now;
  const ctx = n && Number.isFinite(n.hurst) && Number.isFinite(n.ac) ? `Hurst ${n.hurst.toFixed(1)} · autocorr ${n.ac.toFixed(2)}` : '';
  const t = (i: number | undefined) => (i === undefined ? undefined : bars[Math.min(i, L)]?.t);
  const plan = (x: HrTrade): ScanPlan => ({ dir: x.dir, entry: x.entry, stop: x.stop, target: x.target });
  const base = { record, recordSub, price };
  const last = r.trades[r.trades.length - 1];
  const P: HrParams = { ...HR_DEFAULTS, ...p };
  /** First bar of the current run with both conditions on (one alert per run, not per bar). */
  const runStart = () => {
    let i = L;
    while (i > 0 && r.hurst[i - 1] > P.hurstMin && r.ac[i - 1] <= P.acMax) i--;
    return i;
  };

  if (last?.status === 'open') {
    const at = t(last.iEntry);
    return { ...base, stage: 'triggered · in trade', rank: 7, dir: last.dir, at, lines: [`${planLine(plan(last))}${last.stop !== last.stop0 ? ' (trailing)' : ''}`, ctx].filter(Boolean), key: `${at}|${last.dir}|open`, distPct: price ? (Math.abs(price - last.entry) / price) * 100 : undefined, marks: planMarksAt(plan(last), at) };
  }
  if (last && last.iExit !== undefined && L - last.iExit < 3) {
    const stage = last.status === 'target' ? 'TP hit' : `SL hit (${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R${last.r > 0 ? ', trailing' : ''})`;
    return { ...base, stage, rank: 4, dir: last.dir, at: t(last.iExit), lines: [planLine(plan(last)), ctx].filter(Boolean), key: `${t(last.iEntry)}|${last.dir}|${last.status}`, marks: planMarksAt(plan(last), t(last.iEntry)) };
  }
  if (n && n.condH && n.condAc && Number.isFinite(n.hi)) {
    const side = P.sides === 'short' ? -1 : P.sides === 'long' ? 1 : undefined;
    const lvl = P.sides === 'short' ? `below the 5-bar low ${scanPx(n.lo)}` : P.sides === 'long' ? `above the 5-bar high ${scanPx(n.hi)}` : `beyond ${scanPx(n.hi)} / ${scanPx(n.lo)}`;
    const marks = [
      ...(P.sides !== 'short' ? [{ price: n.hi, label: '5-bar high', color: '#42a5f5', dash: true }] : []),
      ...(P.sides !== 'long' ? [{ price: n.lo, label: '5-bar low', color: '#42a5f5', dash: true }] : []),
    ];
    return { ...base, stage: `setup · persistent + rotation · waiting for a close ${lvl}`, rank: 5, dir: side, at: t(runStart()), lines: [ctx, `ATR ${scanPx(n.atr)} · target ${P.tpAtr} ATR · ${P.trail ? 'trailing ' : ''}stop ${P.slAtr} ATR`].filter(Boolean), key: `${t(runStart())}|setup`, marks };
  }
  return { ...base, stage: `watch · ${r.stage.charAt(0).toLowerCase()}${r.stage.slice(1)}`, rank: n?.condH ? 2 : 1, lines: [ctx].filter(Boolean), key: 'none' };
}
