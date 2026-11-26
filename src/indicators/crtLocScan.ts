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
    key: `${S.tSweep}|${S.dir}|${S.status}|${T?.status ?? ''}|${T?.iArm ?? ''}`,
    ...(T?.status === 'pending' && Number.isFinite(price) ? { distPct: (Math.abs(price - T.entry) / price) * 100 } : g && Number.isFinite(price) ? { distPct: (Math.max(0, g.bot - price, price - g.top) / price) * 100 } : {}),
    tags: [...S.locs, ...(S.ct ? ['ct'] : [])],
  };
}
