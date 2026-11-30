/**
 * BOE scan glue (pure): runs ./boe.ts on one asset's closed bars (+ its real bias / orderflow history) and reduces the
 * latest bias to the scanner's row (in trade → limit waiting → in the 15m IRL → waiting for the retrace → waiting for a
 * new 15m IRL → bias set → neutral). Used by src/ui/indicatorScanMount.ts (mountBoeScan).
 */
import type { CrtBar } from './crt';
import { fmtFor, ScanHit } from './crtIrlScan';
import { BoeBar, BoeParams, boeStage, runBoe } from './boe';

const fR = (r: number | undefined) => (r === undefined ? '' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);

export function boeScanBars(bars: readonly CrtBar[], p: Partial<BoeParams>, o: { biasTf: number; ofTf: number; extBias?: readonly BoeBar[]; extOf?: readonly BoeBar[]; tfName: (ms: number) => string }): ScanHit {
  const price = bars[bars.length - 1]?.c ?? NaN;
  const f = fmtFor(bars);
  const r = runBoe(bars, p, o);
  const st = r.stats;
  const B = r.current;
  const { stage, rank } = boeStage(r);
  const tB = o.tfName(o.biasTf);
  const tO = o.tfName(o.ofTf);
  const base = {
    price,
    record: `${st.biases} biases · ${st.shifts} shifts · ${st.taps} IRL taps`,
    recordSub: st.trades ? `${st.trades} trades · ${st.winRate.toFixed(0)} % win · ${fR(st.totalR)}` : 'no trades',
  };
  if (!B) return { ...base, stage, rank, lines: [], key: 'none' };
  const lines = [`${tB} ${B.kind === 'irl-erl' ? 'IRL' : 'target IRL'} ${f(B.irl.bot)}–${f(B.irl.top)} · ${B.kind === 'irl-erl' ? `prev ${B.dir === -1 ? 'low' : 'high'} ${f(B.t1)}${B.t1T ? ' ✓' : ''} · ERL ${f(B.target)}` : `target ${f(B.target)}`}${B.reachedT ? ' ✓ taken' : ''}`];
  const act = B.zones.filter((z) => z.failT === undefined && !z.done);
  if (act.length) lines.push(`${tO} IRL ${act.map((z) => `${f(z.bot)}–${f(z.top)}${z.tapI !== undefined ? ' (in it)' : ''}`).join(' · ')}`);
  else if (B.shift) lines.push(`${tO} shift ${f(B.shift.level)} · no valid IRL now`);
  const T = B.trades[B.trades.length - 1];
  if (T && T.status !== 'skipped') lines.push(`${T.model === 'bpr' ? 'BPR' : 'MSS → FVG'} · entry ${f(T.entry)} · SL ${f(T.sl)} · TP ${f(T.tp)} · ${T.rr.toFixed(1)}R`);
  const at = T?.iFill !== undefined && T.status === 'open' ? bars[T.iFill]?.t : T ? bars[Math.min(T.iExit ?? T.iArm, bars.length - 1)]?.t : B.shift ? B.shift.t : B.tStart;
  const near = act.reduce<number | undefined>((m, z) => {
    const d = Number.isFinite(price) ? (Math.max(0, z.bot - price, price - z.top) / price) * 100 : undefined;
    return d === undefined ? m : m === undefined ? d : Math.min(m, d);
  }, undefined);
  return {
    ...base,
    stage: B.state === 'active' ? `${B.dir === -1 ? 'Sells' : 'Buys'} · ${stage}` : stage,
    rank,
    dir: B.dir,
    at,
    lines,
    key: `${B.tSweep}|${B.state}|${B.zones.length}|${T?.status ?? ''}|${T?.entry ?? ''}`,
    ...(T?.status === 'pending' && Number.isFinite(price) ? { distPct: (Math.abs(price - T.entry) / price) * 100 } : near !== undefined ? { distPct: near } : {}),
  };
}
