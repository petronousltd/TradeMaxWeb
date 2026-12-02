/**
 * SZS Model scan row (src/ui/moreScansMount.ts): runSzsModel — the same engine the chart draws — on one market's
 * closed candles (with its real daily / 4H / weekly history when the scanner fetched it). Stages (the words of
 * src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade" — the stop order filled and the trade is open (rank 7);
 *   - "setup · stop order waiting for the dip + break" — a breakout closed in a session window (rank 5);
 *   - "TP hit" / "SL hit" on the last 3 candles (rank 4);
 *   - otherwise "watch · <bias> · <what the model waits for>".
 * Key = breakout candle + side + stage (no scan time). Record = that market's closed trades. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { planLine, planMarksAt, type ScanPlan } from './scanPlanLine';
import { runSzsModel, type SzsParams, type SzsSetup } from './szsModel';

export interface SzsScanExt {
  daily?: readonly CrtBar[];
  h4?: readonly CrtBar[];
  weekly?: readonly CrtBar[];
}

export function szsScanBars(bars: readonly CrtBar[], p: Partial<SzsParams> = {}, ext: SzsScanExt = {}): ScanHit {
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const r = runSzsModel(bars, p, ext);
  const closed = r.trades.filter((s) => s.status !== 'open');
  const wins = closed.filter((s) => s.r > 1e-9).length;
  const net = closed.reduce((a, s) => a + s.r, 0);
  const record = closed.length ? `${((wins / closed.length) * 100).toFixed(0)}% of ${closed.length} trades` : 'no closed trade yet';
  const recordSub = closed.length ? `${net >= 0 ? '+' : ''}${net.toFixed(1)}R net (gross) · ${r.setups.filter((s) => s.status === 'skip').length} breakouts skipped` : `${r.setups.length} breakouts on this history`;
  const base = { record, recordSub, price };
  const t = (i: number | undefined) => (i === undefined ? undefined : bars[Math.min(i, L)]?.t);
  const zoneOf = (s: SzsSetup) => [{ top: s.rangeTop, bot: s.rangeBot, label: `${s.window} range`, color: 'rgba(255,183,77,0.16)', t: t(s.iRange) }];
  const marksOf = (s: SzsSetup, at?: number) => {
    const plan: ScanPlan = { dir: s.dir, entry: s.entry, stop: s.stop0, target: s.target };
    return planMarksAt(plan, at);
  };
  const lineOf = (s: SzsSetup) => `${planLine({ dir: s.dir, entry: s.entry, stop: s.stop0, target: s.target })} · ${s.window} · ${s.targetWhy}`;
  const info = [r.bias.text];

  const live = [...r.setups].reverse().find((s) => s.status === 'open' || s.status === 'waiting');
  if (live?.status === 'open') {
    const at = t(live.iFill);
    return {
      ...base,
      stage: 'triggered · in trade',
      rank: 7,
      dir: live.dir,
      at,
      lines: [lineOf(live), ...info],
      key: `${t(live.iBreak)}|${live.dir}|open`,
      distPct: price ? (Math.abs(price - live.entry) / price) * 100 : undefined,
      marks: marksOf(live, at),
      zones: zoneOf(live),
    };
  }
  if (live?.status === 'waiting') {
    const at = t(live.iBreak);
    return {
      ...base,
      stage: `setup · ${live.dir === 1 ? 'buy' : 'sell'} stop waiting for the dip + break`,
      rank: 5,
      dir: live.dir,
      at,
      lines: [lineOf(live), ...info],
      key: `${at}|${live.dir}|waiting`,
      distPct: price ? (Math.abs(price - live.trigger) / price) * 100 : undefined,
      marks: marksOf(live, at),
      zones: zoneOf(live),
    };
  }
  const last = [...r.trades].reverse().find((s) => s.iExit !== undefined && (s.status === 'win' || s.status === 'loss' || s.status === 'be' || s.status === 'flat'));
  if (last && last.iExit !== undefined && L - last.iExit < 3) {
    const stage = last.status === 'win' ? 'TP hit' : last.status === 'loss' ? 'SL hit' : last.status === 'be' ? 'SL hit · breakeven' : `closed · session over (${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R)`;
    return { ...base, stage, rank: 4, dir: last.dir, at: t(last.iExit), lines: [lineOf(last), ...info], key: `${t(last.iBreak)}|${last.dir}|${last.status}`, marks: marksOf(last, t(last.iFill)), zones: zoneOf(last) };
  }
  return { ...base, stage: `watch · ${r.bias.kind === 'none' ? 'no bias' : `${r.bias.kind} bias`} · ${r.stage}`, rank: r.bias.dir ? 1 : 0, dir: r.bias.dir || undefined, lines: info, key: 'none' };
}
