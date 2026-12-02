/**
 * CRT + IRL / ERL scan glue (pure): runs ./crtIrl.ts on one asset's closed bars and reduces it to the one row the
 * scanner lists — the most actionable state: filled and in trade → a limit waiting after the LTF shift → a CRT with
 * context waiting for the LTF shift → the last finished trade → nothing. Used by src/ui/indicatorScanMount.ts.
 */
import type { CrtBar } from './crt';
import { CiSetup, CrtIrlParams, runCrtIrl } from './crtIrl';

export interface ScanHit {
  /** Short stage text and how actionable it is (higher = more; ≥ 4 counts as "live"). */
  stage: string;
  rank: number;
  dir?: 1 | -1;
  /** When the stage began (bar time). */
  at?: number;
  /** Levels cell lines. */
  lines: string[];
  /** Record cell: headline and detail. */
  record: string;
  recordSub: string;
  /** Changes when the stage changes (alerts). */
  key: string;
  price: number;
  /** Distance from the last close to the entry, in % of price (when a limit waits). */
  distPct?: number;
  /** Indicator-specific markers the scanner can filter on (e.g. 'potl'). */
  tags?: string[];
  /** POI·CISD: the live point of total liquidity. */
  potl?: number;
  /** Alert chart image (src/notify/scanChart.ts): the setup's price lines and zones. */
  marks?: Array<{ price: number; label: string; color: string; dash?: boolean; t?: number }>;
  zones?: Array<{ top: number; bot: number; label: string; color: string; t?: number }>;
  /** POI·CISD: the still-valid Extreme OB and how far price is from it (0 = inside). */
  extreme?: { bot: number; top: number; distPct?: number };
  /** POI·CISD: when the draw on liquidity was taken. */
  dolTakenT?: number;
}

const dp = (x: number) => {
  const s = String(+x.toFixed(5));
  return s.includes('.') ? s.length - s.indexOf('.') - 1 : 0;
};
export const fmtFor = (bars: readonly CrtBar[]) => {
  let d = 0;
  for (const b of bars.slice(-100)) d = Math.max(d, dp(b.c));
  d = Math.min(5, d);
  return (x: number) => x.toFixed(d);
};
const fR = (r: number | undefined) => (r === undefined ? '' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);

export function crtIrlScanBars(bars: readonly CrtBar[], htf: number, params: Partial<CrtIrlParams> = {}): ScanHit {
  const price = bars[bars.length - 1]?.c ?? NaN;
  const f = fmtFor(bars);
  const r = runCrtIrl(bars, htf, params);
  const st = r.stats;
  const base = {
    price,
    record: `${st.crts} CRTs · ${st.context} with context · ${st.aPlus} A+`,
    recordSub: st.trades ? `${st.trades} trades · ${st.winRate.toFixed(0)} % win · ${fR(st.totalR)}` : 'no trades',
  };
  const ctx = r.setups.filter((s) => s.grade !== '—');
  const t = (i: number | undefined) => (i !== undefined ? bars[Math.min(i, bars.length - 1)]?.t : undefined);
  const name = (s: CiSetup) => `${s.model === 'erl' ? 'CRT·ERL' : 'CRT·IRL'} ${s.grade}`;
  const tps = (s: CiSetup) => `TP1 ${f(s.tp1)}${s.tp2 !== undefined ? ` · TP2 ${f(s.tp2)}` : ''}${s.conflict ? ' ⚠' : ''}`;
  const tradeLines = (s: CiSetup) => {
    const T = s.trade!;
    return [`Entry ${f(T.entry!)} · SL ${f(T.sl!)}${T.stopKind === 'tight' ? ' (tight)' : ''}`, `${tps(s)} · ${(T.rr ?? 0).toFixed(1)}R`];
  };
  const open = ctx.filter((s) => s.trade?.status === 'open').pop();
  if (open) return { ...base, stage: `${name(open)} · in trade`, rank: 7, dir: open.dir, at: t(open.trade!.iFill), lines: tradeLines(open), key: `open|${open.t2}` };
  const armed = ctx.filter((s) => s.trade?.status === 'pending' && s.trade.iArm !== undefined).pop();
  if (armed)
    return {
      ...base,
      stage: `${name(armed)} · limit waiting`,
      rank: 6,
      dir: armed.dir,
      at: t(armed.trade!.iArm),
      lines: tradeLines(armed),
      key: `armed|${armed.t2}`,
      distPct: Number.isFinite(price) ? (Math.abs(price - armed.trade!.entry!) / price) * 100 : undefined,
    };
  const waiting = ctx.filter((s) => s.trade?.status === 'pending').pop();
  if (waiting)
    return {
      ...base,
      stage: `${name(waiting)} · waiting for the LTF shift`,
      rank: 5,
      dir: waiting.dir,
      at: waiting.tConf,
      lines: [`CRT ${f(waiting.crl)}–${f(waiting.crh)} · sweep ${f(waiting.sweep)}`, tps(waiting)],
      key: `wait|${waiting.t2}`,
    };
  const done = ctx.filter((s) => s.trade?.status === 'closed').pop();
  if (done) {
    const T = done.trade!;
    return {
      ...base,
      stage: `Last: ${name(done)} ${(T.how ?? '').toUpperCase()} ${fR(T.r)}`,
      rank: 1,
      dir: done.dir,
      at: t(T.iExit),
      lines: tradeLines(done),
      key: `done|${done.t2}`,
    };
  }
  return { ...base, stage: r.setups.length ? 'No CRT with context' : 'No CRT yet', rank: 0, lines: [], key: 'none' };
}
