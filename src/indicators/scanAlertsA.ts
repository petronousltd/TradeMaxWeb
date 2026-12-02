/**
 * Scanner alert items (pure) for the CRT scan and the MSNR scan (src/ui/crtScanMount.ts, src/ui/msnrScanMount.ts):
 * the setup's stable key (its candle time, side, level and stage — never the time of the scan), whether the stage is
 * worth an alert, and the stage words / plan of the alert line. Stage words follow SCAN_STAGES (src/notify/rules.ts):
 * setup words (unconfirmed / confirmed / rejection / retest / break / signal / setup), entry words (entry hit / in
 * trade), exit words (TP1 hit / TP2 hit / SL hit). src/ui/scanRuntime.ts alerts each key once.
 */
import type { CrtSetup, CrtState } from './crt';
import { keyPx, type ScanAlertCore } from './scanAlerts';

const CRT_STAGE: Record<Exclude<CrtState, 'Waiting'>, string> = {
  Unconfirmed: 'unconfirmed CRT',
  Confirmed: 'confirmed CRT · waiting for the entry',
  'Entry hit': 'entry hit',
  TP1: 'TP1 hit',
  TP2: 'TP2 hit',
  TP3: 'TP3 hit',
  SL: 'SL hit',
};

/** The CRT plan: the filled entry (else the nearest waiting limit, else C2's close), SL, TP2. */
export function crtPlan(s: CrtSetup): { entry: number; stop: number; target: number } {
  const filled = s.entries.filter((e) => e.tFill !== undefined).sort((a, b) => (a.tFill ?? 0) - (b.tFill ?? 0))[0];
  const waiting = s.entries.find((e) => e.tFill === undefined && !e.dropped);
  return { entry: (filled ?? waiting)?.limit ?? s.c2c, stop: s.sl, target: s.tp2 };
}

/** CRT scan: one alert per CRT (its C2 candle + side) per state. */
export function crtScanAlert(state: CrtState | undefined, s: CrtSetup | undefined): ScanAlertCore | undefined {
  if (!state || state === 'Waiting' || !s) return undefined;
  const p = crtPlan(s);
  return { key: `${s.tf}|${s.t2}|${s.dir}|${state}`, live: true, stage: CRT_STAGE[state], dir: s.dir, entry: p.entry, stop: p.stop, target: p.target, t: s.t2 };
}

export interface MsnrSigIn {
  /** Signal candle time. */
  t: number;
  dir: 1 | -1;
  kind: 'reject' | 'touch3' | 'break' | 'retest';
  /** Level type name (e.g. "QML"). */
  level: string;
  price: number;
  /** Bars since the signal. */
  ago: number;
  plan?: { entry: number; stop: number; tp1: number; tp2: number; score: number };
}
export interface MsnrQmIn {
  /** MSS candle time. */
  t: number;
  dir: 1 | -1;
  state: 'waiting' | 'open' | 'tp2' | 'sl' | 'missed' | 'invalid';
  avg: number;
  stop: number;
  tp2: number;
}

const MSNR_QM_STAGE: Record<MsnrQmIn['state'], string> = {
  waiting: 'setup · QM box, waiting for the QML retest',
  open: 'in trade · QM box',
  tp2: 'TP2 hit · QM box',
  sl: 'SL hit · QM box',
  missed: 'missed · QM box',
  invalid: 'invalid · QM box',
};
const SIG_WORD: Record<MsnrSigIn['kind'], string> = { reject: 'rejection', retest: 'retest', touch3: 'signal · trendline 3rd touch', break: 'break' };

/**
 * MSNR scan: the newest confirmed QM box trade when it is waiting / open / closed at TP2 / SL, else the newest
 * fresh signal (within `recent` bars) with an A+ score of 4 or more (breaks have no plan: never alerted).
 */
export function msnrScanAlert(o: { sig?: MsnrSigIn; qm?: MsnrQmIn; recent: number }): ScanAlertCore | undefined {
  const q = o.qm;
  if (q && q.state !== 'missed' && q.state !== 'invalid')
    return { key: `qm|${q.t}|${q.dir}|${q.state}`, live: true, stage: MSNR_QM_STAGE[q.state], dir: q.dir, entry: q.avg, stop: q.stop, target: q.tp2, t: q.t };
  const g = o.sig;
  if (!g) return undefined;
  const key = `sig|${g.t}|${g.dir}|${g.level}|${g.kind}|${keyPx(g.price)}`;
  const pl = g.plan;
  const live = g.kind !== 'break' && !!pl && pl.score >= 4 && g.ago <= o.recent;
  return { key, live, stage: `${SIG_WORD[g.kind]} · ${g.level}${pl ? ` · A+ ${pl.score}/6` : ''}`, dir: g.dir, entry: pl?.entry, stop: pl?.stop, target: pl?.tp2, t: g.t };
}
