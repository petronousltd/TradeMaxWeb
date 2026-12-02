/**
 * P·b·D Ranges scan row (src/ui/moreScansMount.ts): runPbdRanges — the same engine the chart draws — on one market's
 * closed candles. Stages (the words of src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade" — a range / breakout / false-break trade is open (rank 7);
 *   - "armed · <shape> zone broken up/down, pulled back · waiting for a close beyond X" (rank 6);
 *   - "waiting · <shape> zone broken up/down · waiting for the pullback to the edge" (rank 5);
 *   - "setup · <shape> zone lo–hi · range trades at the edges" — a confirmed zone, price inside (rank 5);
 *   - "TP hit" / "SL hit" on the last 3 candles (rank 4);
 *   - otherwise "watch · <stage>".
 * Key = zone confirmation candle + state (or entry candle + side for trades), no scan time. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { runPbdRanges, type PbdParams, type PbdTrade } from './pbdRanges';
import { planLine, planMarksAt, scanPx, type ScanPlan } from './scanPlanLine';

const KIND: Record<PbdTrade['kind'], string> = { range: 'range trade', breakout: 'confirmed breakout', reclaim: 'false break' };

export function pbdRangesScanBars(bars: readonly CrtBar[], p: Partial<PbdParams> = {}): ScanHit {
  const r = runPbdRanges(bars, p);
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const closed = r.trades.filter((t) => t.status !== 'open');
  const wins = closed.filter((t) => t.r > 0).length;
  const sumR = closed.reduce((a, t) => a + t.r, 0);
  const record = closed.length ? `${((wins / closed.length) * 100).toFixed(0)}% of ${closed.length} trades` : 'no closed trade yet';
  const recordSub = closed.length ? `${sumR >= 0 ? '+' : ''}${sumR.toFixed(1)}R (gross)` : '';
  const t = (i: number | undefined) => (i === undefined ? undefined : bars[Math.min(i, L)]?.t);
  const plan = (x: PbdTrade): ScanPlan => ({ dir: x.dir, entry: x.entry, stop: x.stop, target: x.target });
  const base = { record, recordSub, price };
  const last = r.trades[r.trades.length - 1];
  const n = r.now;
  const z = n.zone;
  const zoneTxt = z ? `${z.shape} zone ${scanPx(z.lo)}–${scanPx(z.hi)} · ${z.lowTouches} low / ${z.highTouches} high touches` : '';
  const zoneMarks = z
    ? [
        { price: z.hi, label: `${z.shape} high`, color: '#ab47bc', dash: false },
        { price: z.lo, label: `${z.shape} low`, color: '#ab47bc', dash: false },
      ]
    : [];

  if (last?.status === 'open') {
    const at = t(last.iEntry);
    return { ...base, stage: 'triggered · in trade', rank: 7, dir: last.dir, at, lines: [`${KIND[last.kind]} · ${planLine(plan(last))}${last.tp1 !== undefined ? ` · first target ${scanPx(last.tp1)}${last.tp1Hit ? ' (taken, stop at entry)' : ''}` : ''}`, last.why], key: `${at}|${last.dir}|open`, distPct: price ? (Math.abs(price - last.entry) / price) * 100 : undefined, marks: planMarksAt(plan(last), at) };
  }
  if (last && last.iExit !== undefined && L - last.iExit < 3) {
    const stage = last.status === 'target' ? 'TP hit' : last.status === 'be' ? 'SL hit (break-even after the first target)' : `SL hit (${last.r >= 0 ? '+' : ''}${last.r.toFixed(2)}R)`;
    return { ...base, stage, rank: 4, dir: last.dir, at: t(last.iExit), lines: [`${KIND[last.kind]} · ${planLine(plan(last))}`, last.why], key: `${t(last.iEntry)}|${last.dir}|${last.status}`, marks: planMarksAt(plan(last), t(last.iEntry)) };
  }
  if (z && (n.state === 'up' || n.state === 'down')) {
    const d: 1 | -1 = n.state === 'up' ? 1 : -1;
    const lvl = d === 1 ? n.breakHigh! : n.breakLow!;
    const marks = [...zoneMarks, { price: lvl, label: 'breakout candle', color: '#42a5f5', dash: true }];
    const key = `${t(z.iConf)}|${n.state}|${n.retest ? 'armed' : 'wait'}`;
    if (n.retest) return { ...base, stage: `armed · ${z.shape} zone broken ${d === 1 ? 'up' : 'down'}, pulled back · waiting for a close ${d === 1 ? 'above' : 'below'} ${scanPx(lvl)}`, rank: 6, dir: d, at: t(z.iConf), lines: [zoneTxt], key, marks };
    return { ...base, stage: `waiting · ${z.shape} zone broken ${d === 1 ? 'up' : 'down'} · waiting for the pullback to the edge`, rank: 5, dir: d, at: t(z.iConf), lines: [zoneTxt], key, marks };
  }
  if (z) {
    const lim = [n.buyLimit !== undefined ? `buy limit ${scanPx(n.buyLimit)}` : '', n.sellLimit !== undefined ? `sell limit ${scanPx(n.sellLimit)}` : ''].filter(Boolean).join(' · ');
    return { ...base, stage: `setup · ${z.shape} zone ${scanPx(z.lo)}–${scanPx(z.hi)} · range trades at the edges`, rank: 5, at: t(z.iConf), lines: [zoneTxt, lim || (n.inHours ? `${n.lossesToday} losses today` : 'outside trading hours')].filter(Boolean), key: `${t(z.iConf)}|in`, marks: zoneMarks };
  }
  return { ...base, stage: `watch · ${r.stage.charAt(0).toLowerCase()}${r.stage.slice(1)}`, rank: 1, lines: [], key: 'none' };
}
