/**
 * Scanner alert items (pure): what each multi-asset scanner with its own window reports for one market after a
 * pass — the setup's stable key (setup identity + stage, never a time of scanning), whether the stage is worth an
 * alert, and the alert line with direction, stage, entry / SL / TP and R:R. src/ui/scanRuntime.ts turns them into
 * notifications (one alert per setup per stage, never repeated). Each scanner's alert prefix has a rule in
 * src/notify/rules.ts, so its alerts are a strategy of their own in Tools → Notifications.
 */
import type { ReversalStatus } from './reversalPack';

export interface ScanAlertCore {
  key: string;
  live: boolean;
  /** Stage word in the alert line (also the Notifications stage filter). */
  stage: string;
  dir?: 1 | -1;
  entry?: number;
  stop?: number;
  target?: number;
  /** Candle the setup belongs to (alert picture: marks drawn from it). */
  t?: number;
}

export const keyPx = (v: number | undefined): string => (v === undefined || !Number.isFinite(v) ? '' : String(Number(v.toPrecision(8))));

/** Reversal Confirm (gap + retest): waiting for the retest → in trade → TP / SL. */
export function reversalAlert(st: ReversalStatus | undefined): ScanAlertCore | undefined {
  if (!st || st.kind === 'none' || !st.dir) return undefined;
  if (st.kind === 'setup') return { key: `setup|${st.dir}|${keyPx(st.level)}`, live: true, stage: 'setup · waiting for the retest', dir: st.dir, entry: st.level };
  if (st.signalT === undefined) return undefined;
  if (st.kind === 'active') return { key: `${st.signalT}|${st.dir}|open`, live: true, stage: 'in trade', dir: st.dir, entry: st.entry, stop: st.stop, target: st.target, t: st.signalT };
  // Recent signal: only its exit is news (the entry was alerted while it was active).
  if (st.outcome === 'target' || st.outcome === 'stop')
    return { key: `${st.signalT}|${st.dir}|${st.outcome}`, live: true, stage: st.outcome === 'target' ? 'TP hit' : 'SL hit', dir: st.dir, entry: st.entry, stop: st.stop, target: st.target, t: st.signalT };
  return { key: `${st.signalT}|${st.dir}|open`, live: false, stage: 'signal', dir: st.dir, entry: st.entry, stop: st.stop, target: st.target, t: st.signalT };
}
