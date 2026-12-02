/**
 * Reopen Scalp scan row (src/ui/moreScansMount.ts): runReopenScalp — the same engine the chart draws — on one market's
 * closed candles. Stages (the words of src/notify/rules.ts SCAN_STAGES):
 *   - "triggered · in trade" — a leg is open (rank 7);
 *   - "armed · reopen, waiting for N ticks of travel" — inside the window, no entry yet (rank 6);
 *   - "setup · reopen at 18:00 in X min" — within the last 70 minutes before it (the break) (rank 5);
 *   - "TP hit" / "SL hit" — today's session ended on the last 3 candles (rank 4);
 *   - otherwise "watch · <stage>".
 * Key = session day + stage (or first fill + side), no scan time. Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { RS_DEFAULTS, rsStats, runReopenScalp, type RsParams } from './reopenScalp';
import { scanPx } from './scanPlanLine';

export function reopenScalpScanBars(bars: readonly CrtBar[], p: Partial<RsParams> = {}): ScanHit {
  const P: RsParams = { ...RS_DEFAULTS, ...p };
  const r = runReopenScalp(bars, P);
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const st = rsStats(r.sessions);
  const record = st.traded ? `${((st.winSessions / st.traded) * 100).toFixed(0)}% of ${st.traded} sessions` : 'no traded session yet';
  const recordSub = st.traded ? `${st.net >= 0 ? '+' : ''}${Math.round(st.net / P.tickSize)} ticks per contract (gross)` : '';
  const base = { record, recordSub, price };
  const s = r.now.session;
  const hhmm = `${String(Math.floor(P.openMin / 60)).padStart(2, '0')}:${String(P.openMin % 60).padStart(2, '0')}`;
  const t = (i: number | undefined) => (i === undefined ? undefined : bars[Math.min(i, L)]?.t);
  const open = s?.legs.find((l) => l.open);
  if (s && open) {
    const f = open.fills;
    return { ...base, stage: 'triggered · in trade', rank: 7, dir: open.dir, at: f[0].t, lines: [`${open.dir === 1 ? 'Long' : 'Short'} ${f.length} fill(s) from ${scanPx(f[0].px)} · reopen ${scanPx(s.ref)}${s.legs.length > 1 ? ' · flipped' : ''}`, 'exit all at once when it stalls · max 74 s'], key: `${f[0].t}|${open.dir}|open`, distPct: price ? (Math.abs(price - f[0].px) / price) * 100 : undefined, marks: [{ price: s.ref, label: 'reopen', color: '#ffb300', dash: true }] };
  }
  if (s && s.legs.length && s.end !== 'open') {
    const lastLeg = s.legs[s.legs.length - 1];
    if (lastLeg.iExit !== undefined && L - lastLeg.iExit < 3) {
      const ticks = Math.round(s.pnl / P.tickSize);
      return { ...base, stage: s.pnl > 0 ? 'TP hit' : `SL hit (${ticks} ticks)`, rank: 4, dir: s.legs[0].dir, at: t(lastLeg.iExit), lines: [`${s.legs.length} leg(s) · ${ticks >= 0 ? '+' : ''}${ticks} ticks per contract · reopen candle ${s.rangeTicks} ticks`], key: `${s.day}|${s.end}` };
    }
  }
  if (s && r.now.inWindow && !s.legs.length) {
    return { ...base, stage: `armed · reopen, waiting for ${P.triggerTicks} ticks of travel`, rank: 6, at: t(s.iOpen), lines: [`reopen ${scanPx(s.ref)} · long above ${scanPx(s.ref + P.triggerTicks * P.tickSize)} · short below ${scanPx(s.ref - P.triggerTicks * P.tickSize)}`], key: `${s.day}|armed`, marks: [{ price: s.ref, label: 'reopen', color: '#ffb300', dash: true }] };
  }
  if (!s && r.now.minsToOpen <= 70) {
    return { ...base, stage: `setup · reopen at ${hhmm} in ${r.now.minsToOpen} min`, rank: 5, lines: [`trigger ${P.triggerTicks} ticks · cut ${P.cutTicks} · add every ${P.addTicks} · exit on ${P.giveTicks} back`], key: `${bars[L]?.t ? new Date(bars[L].t).toISOString().slice(0, 10) : ''}|setup` };
  }
  return { ...base, stage: `watch · ${r.stage.charAt(0).toLowerCase()}${r.stage.slice(1)}`, rank: 1, lines: [], key: 'none' };
}
