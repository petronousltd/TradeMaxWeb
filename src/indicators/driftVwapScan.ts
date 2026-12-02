/**
 * Drift VWAP scan row (src/ui/moreScansMount.ts): runDriftVwap — the same engine the chart draws — on one market's
 * closed candles. Stages (the words of src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade" — the market order filled and the trade is open (rank 7);
 *   - "signal · market buy / sell at the next open" — the pullback candle just closed (rank 6);
 *   - "setup · up / down drift · waiting for the first red / green candle" — drift on, inside the trading window (rank 5);
 *   - "TP hit" / "SL hit" / "closed · 15:55 flat" on the last 3 candles (rank 4);
 *   - otherwise "watch · <stage>".
 * Key = signal candle (or day + side for the drift stage) + stage, no scan time. Record = that market's closed trades.
 * New York session times (09:30 anchor) — meant for US index / metal futures and US stocks. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { runDriftVwap, type DvParams, type DvTrade } from './driftVwap';
import { barVol, planLine, planMarksAt, scanPx, type ScanPlan } from './scanPlanLine';

export function driftVwapScanBars(bars: readonly CrtBar[], p: Partial<DvParams> = {}): ScanHit {
  const r = runDriftVwap(
    bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: barVol(b) })),
    p,
  );
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const closed = r.trades.filter((t) => t.status !== 'open' && t.status !== 'pending');
  const wins = closed.filter((t) => t.pnl > 0).length;
  const netPct = closed.reduce((a, t) => a + (t.pnl / t.entry) * 100, 0);
  const record = closed.length ? `${((wins / closed.length) * 100).toFixed(0)}% of ${closed.length} trades` : 'no closed trade yet';
  const recordSub = `${closed.length ? `${netPct >= 0 ? '+' : ''}${netPct.toFixed(2)}% net (gross) · ` : ''}${r.days.length} sessions${r.noVolume ? ' · no volume: TWAP' : ''}`;
  const st = r.now.state;
  const ctx = st ? `VWAP ${scanPx(st.vwap)} ${st.rising ? 'rising' : st.falling ? 'falling' : 'flat'} · 1h ${st.chg >= 0 ? '+' : ''}${st.chg.toFixed(2)}%` : '';
  const vwapMark = st ? [{ price: st.vwap, label: 'VWAP 15m', color: '#f5a623', dash: true }] : [];
  const t = (i: number | undefined) => (i === undefined ? undefined : bars[Math.min(i, L)]?.t);
  const plan = (x: DvTrade): ScanPlan => ({ dir: x.dir, entry: x.entry, stop: x.stop, target: x.target });
  const base = { record, recordSub, price };
  const last = r.trades[r.trades.length - 1];

  if (last?.status === 'open') {
    const at = t(last.iEntry);
    return { ...base, stage: 'triggered · in trade', rank: 7, dir: last.dir, at, lines: [planLine(plan(last)), ctx].filter(Boolean), key: `${t(last.iSignal)}|${last.dir}|open`, distPct: price ? (Math.abs(price - last.entry) / price) * 100 : undefined, marks: [...planMarksAt(plan(last), at), ...vwapMark] };
  }
  if (last?.status === 'pending') {
    const at = t(last.iSignal);
    return {
      ...base,
      stage: `signal · market ${last.dir === 1 ? 'buy' : 'sell'} at the next open`,
      rank: 6,
      dir: last.dir,
      at,
      lines: [`${planLine(plan(last))} (from this close)`, ctx].filter(Boolean),
      key: `${at}|${last.dir}|signal`,
      distPct: 0,
      marks: [...planMarksAt(plan(last), at), ...vwapMark],
    };
  }
  if (last && last.iExit !== undefined && L - last.iExit < 3) {
    const stage = last.status === 'win' ? 'TP hit' : last.status === 'loss' ? 'SL hit' : `closed · 15:55 flat (${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R)`;
    return { ...base, stage, rank: 4, dir: last.dir, at: t(last.iExit), lines: [planLine(plan(last)), ctx].filter(Boolean), key: `${t(last.iSignal)}|${last.dir}|${last.status}`, marks: [...planMarksAt(plan(last), t(last.iEntry)), ...vwapMark] };
  }
  const n = r.now;
  if (n.dir !== 0 && n.inWindow && !n.blocked) {
    return {
      ...base,
      stage: `setup · ${n.dir === 1 ? 'up' : 'down'} drift · waiting for the first ${n.dir === 1 ? 'red' : 'green'} candle`,
      rank: 5,
      dir: n.dir,
      at: n.state?.t,
      lines: [ctx, `${n.tradesToday} trade(s), ${n.lossesToday} loss(es) today`].filter(Boolean),
      key: `${n.day}|${n.dir}|drift`,
      marks: vwapMark,
    };
  }
  return { ...base, stage: `watch · ${r.stage.charAt(0).toLowerCase()}${r.stage.slice(1)}`, rank: n.dir ? 2 : 1, dir: n.dir || undefined, lines: [ctx].filter(Boolean), key: 'none', marks: vwapMark };
}
