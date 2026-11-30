/**
 * CRT Model + Location scan glue (pure): runs ./crtLoc.ts on one asset's closed bars (+ its real CRT-TF, context-TF and
 * daily history) and reduces the latest setup to the scanner's row (in trade → limit waiting → FVG formed → swept,
 * waiting for the FVG → filtered → none). Used by src/ui/indicatorScanMount.ts (mountCrtLocScan).
 */
import type { CrtBar } from './crt';
import { fmtFor, ScanHit } from './crtIrlScan';
import { CrtLocBar, crtLocLocName, CrtLocParams, crtLocStage, runCrtLoc } from './crtLoc';

const fR = (r: number | undefined) => (r === undefined ? '' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);

export function crtLocScanBars(
  bars: readonly CrtBar[],
  p: Partial<CrtLocParams>,
  o: { tf: number; ctxTf: number; ext?: readonly CrtLocBar[]; extCtx?: readonly CrtLocBar[]; extDaily?: readonly CrtLocBar[]; tfName: (ms: number) => string },
): ScanHit {
  const price = bars[bars.length - 1]?.c ?? NaN;
  const f = fmtFor(bars);
  const r = runCrtLoc(bars, p, o);
  const st = r.stats;
  const S = r.current;
  const { stage, rank } = crtLocStage(r);
  const tC = o.tfName(o.tf);
  const base = {
    price,
    record: `${st.setups} setups · ${st.rejected} filtered · ${st.invalid} invalid sweeps`,
    recordSub: st.trades ? `${st.trades} trades · ${st.winRate.toFixed(0)} % win · avg ${fR(st.avgR)}` : 'no trades',
  };
  if (!S) return { ...base, stage, rank, lines: [`${tC} trend ${r.trend === 1 ? 'up' : r.trend === -1 ? 'down' : '–'}`], key: 'none' };
  const lines = [`${tC} range ${f(S.crl)}–${f(S.crh)} · swept ${f(S.sweepPrice)}${S.ct ? ' · CT' : ''}`];
  if (S.locs.length) lines.push(`At ${S.locs.map((l) => crtLocLocName(l, S.dir)).join(' + ')}`);
  if (S.rejects.length) lines.push(`✗ ${S.rejects.join(' · ')}`);
  const T = S.trades[S.trades.length - 1];
  if (T && T.status !== 'skipped') lines.push(`Entry ${f(T.entry)} · SL ${f(T.sl)} · TP ${f(T.tp)} · ${T.rr.toFixed(1)}R${T.status === 'closed' ? ` → ${fR(T.r)}` : ''}`);
  const g = S.fvgs.find((x) => x.failI === undefined);
  const at = T?.iFill !== undefined && T.status === 'open' ? bars[T.iFill]?.t : T ? bars[Math.min(T.iExit ?? T.iArm, bars.length - 1)]?.t : S.tKnown;
  return {
    ...base,
    stage: S.status === 'rejected' ? stage : `${S.dir === -1 ? 'Sell' : 'Buy'} · ${stage}`,
    rank,
    dir: S.dir,
    at,
    lines,
    key: `${S.tSweep}|${S.dir}|${S.status}|${T?.status ?? ''}|${T?.entry ?? ''}`,
    ...(T?.status === 'pending' && Number.isFinite(price) ? { distPct: (Math.abs(price - T.entry) / price) * 100 } : g && Number.isFinite(price) ? { distPct: (Math.max(0, g.bot - price, price - g.top) / price) * 100 } : {}),
    tags: [...S.locs, ...(S.ct ? ['ct'] : [])],
  };
}

/**
 * CRT·Loc scan "Show" filter: how far down the checklist the asset's latest setup has got (the stage rank from
 * crtLocStage: 7 in trade · 6 limit waiting · 5 FVG formed · 4 swept and every filter passed · 1 swept but filtered),
 * or where it formed. Rules as the checklist numbers them: 1 trend · 2 range · 3 sweep closed back inside · 4 point of
 * interest · 5 with the trend · 6 premium / discount · 7 no mistake · 8 FVG · 9 the order.
 */
export type CrtLocScanShow = 'any' | 'swept' | 'valid' | 'fvg' | 'order' | 'trade' | 'sd' | 'pullback' | 'level';
export const CRTLOC_SCAN_SHOW: Array<[CrtLocScanShow, string]> = [
  ['any', 'Every asset'],
  ['swept', 'Sweep closed back inside (rules 1–3, incl. filtered)'],
  ['valid', 'All filters passed (rules 1–7) · waiting for the FVG or later'],
  ['fvg', 'FVG formed (rules 1–8) · order or trade'],
  ['order', 'All rules · order placed (limit waiting or in trade)'],
  ['trade', 'In trade'],
  ['sd', 'At a supply / demand zone'],
  ['pullback', 'At the end of a pullback'],
  ['level', 'At a major level'],
];
const SHOW_RANK: Partial<Record<CrtLocScanShow, number>> = { swept: 1, valid: 4, fvg: 5, order: 6, trade: 7 };
export function crtLocScanShows(h: ScanHit, show: CrtLocScanShow): boolean {
  if (show === 'any') return true;
  const min = SHOW_RANK[show];
  if (min !== undefined) return h.rank >= min;
  // A location: the latest setup formed there and it is still running (swept and not finished).
  return h.rank >= 1 && (h.tags ?? []).includes(show);
}
