/**
 * Sweeps + IFVG scan glue (pure): runs the engine (./sweepsIfvg.ts) on one asset's closed bars and reduces it to the one
 * row the scanner lists — the most actionable state: a filled trade → a signal with its limit waiting at the IFVG →
 * a fresh sweep armed (waiting for an IFVG within the look-back) → the last finished signal. Plus the stage-change
 * alerts between two scans. Used by src/ui/sweepsIfvgScanMount.ts.
 */
import type { AlcBar } from './alchemist';
import { IfvgSignal, Sweep, SweepsIfvgParams, SweepsIfvgResult } from './sweepsIfvg';
import { runSweepsIfvgMsnr } from './sweepsIfvgMsnr';

export type SweepsScanStage = 'open' | 'pending' | 'armed' | 'done' | 'none';
export const SWEEPS_STAGE_RANK: Record<SweepsScanStage, number> = { open: 0, pending: 1, armed: 2, done: 5, none: 9 };
export const SWEEPS_STAGE_TEXT: Record<SweepsScanStage, string> = {
  open: 'Filled · in trade',
  pending: 'IFVG after a sweep · limit waiting',
  armed: 'Fresh sweep · waiting for an IFVG',
  done: 'Last signal finished',
  none: 'No signal yet',
};

export interface SweepsScanHit {
  stage: SweepsScanStage;
  signal?: IfvgSignal;
  /** The armed sweep (stage 'armed'). */
  sweep?: Sweep;
  /** Timestamp of the bar the stage began (fill / inversion / sweep / exit). */
  at?: number;
  barsAgo?: number;
  price: number;
  /** Distance from the last close to the entry, in ticks. */
  distTicks?: number;
  tick: number;
  stats: SweepsIfvgResult['stats'];
}

/** One asset's scan row from its closed bars (oldest first). */
export function sweepsScanBars(bars: readonly AlcBar[], params: Partial<SweepsIfvgParams> = {}): SweepsScanHit {
  const li = bars.length - 1;
  const price = bars[li]?.c ?? NaN;
  const r = runSweepsIfvgMsnr(bars, params);
  const lookback = params.sweepLookback ?? 20;
  const base = { price, tick: r.tick, stats: r.stats };
  const t = (i: number | undefined) => (i !== undefined ? bars[Math.min(i, li)]?.t : undefined);
  const ago = (i: number | undefined) => (i !== undefined ? Math.max(0, li - i) : undefined);
  const traded = r.signals.filter((s) => s.status !== 'skipped');
  const open = traded.filter((s) => s.status === 'open').pop();
  const pending = traded.filter((s) => s.status === 'pending').pop();
  const pick = open ?? pending;
  if (pick) {
    const at = pick.status === 'open' ? pick.iFill : pick.i;
    return { ...base, stage: pick.status === 'open' ? 'open' : 'pending', signal: pick, at: t(at), barsAgo: ago(at), distTicks: Number.isFinite(price) ? Math.abs(price - pick.entry) / r.tick : undefined };
  }
  // A sweep in the look-back window that has not armed a signal yet.
  const used = new Set(r.signals.map((s) => s.sweep));
  const fresh = r.sweeps.filter((s) => !used.has(s) && li - s.i <= lookback).pop();
  if (fresh) return { ...base, stage: 'armed', sweep: fresh, at: t(fresh.i), barsAgo: ago(fresh.i) };
  const last = traded[traded.length - 1];
  if (last) return { ...base, stage: 'done', signal: last, at: t(last.iExit ?? last.i), barsAgo: ago(last.iExit ?? last.i) };
  return { ...base, stage: 'none' };
}

export function sweepsStageKey(h: SweepsScanHit): string {
  if (h.signal) return `${h.signal.dir}|${h.signal.entry}|${h.signal.stop}|${h.stage}|${h.signal.status}`;
  if (h.sweep) return `sweep|${h.sweep.dir}|${h.sweep.level}`;
  return h.stage;
}

/** Stage changes since the previous scan (a symbol seen for the first time is only recorded). `seen` is updated in place. */
export function sweepsStageAlerts(seen: Map<string, string>, hits: ReadonlyArray<{ symbol: string; hit: SweepsScanHit }>, entriesOnly = false): Array<{ symbol: string; hit: SweepsScanHit }> {
  const out: Array<{ symbol: string; hit: SweepsScanHit }> = [];
  for (const x of hits) {
    const key = sweepsStageKey(x.hit);
    const prev = seen.get(x.symbol);
    seen.set(x.symbol, key);
    if (prev === undefined || prev === key || x.hit.stage === 'none') continue;
    if (entriesOnly && x.hit.stage !== 'open') continue;
    out.push(x);
  }
  return out;
}

/**
 * Sweeps + IFVG scan "Show" filter (display only): how far the asset's latest state has got — 1 a liquidity sweep
 * (armed, waiting for an IFVG within the look-back) · 2 the IFVG inverted after it (signal, limit waiting) · 3 filled,
 * in trade — cumulative; the type of sweep behind a live state (wick through the level / retest); or its side.
 */
export type SweepsScanShow = 'all' | 'live' | 'ifvg' | 'open' | 'wick' | 'retest' | 'long' | 'short';
export const SWEEPS_SCAN_SHOW: Array<[SweepsScanShow, string]> = [
  ['all', 'Every asset'],
  ['live', 'Sweep (rule 1) · armed sweeps + signals + in trade'],
  ['ifvg', 'IFVG after the sweep (rules 1–2) · limit waiting + in trade'],
  ['open', 'Filled · in trade only'],
  ['wick', 'Wick sweeps (live)'],
  ['retest', 'Retest sweeps (live)'],
  ['long', 'Long setups (live)'],
  ['short', 'Short setups (live)'],
];
/** A stored choice, or 'all' when it is unknown. */
export function sweepsScanShowOf(v: unknown): SweepsScanShow {
  return SWEEPS_SCAN_SHOW.some(([k]) => k === v) ? (v as SweepsScanShow) : 'all';
}
/** Whether a row (its hit; undefined = not scanned / failed) is listed under `show`. */
export function sweepsScanShows(h: SweepsScanHit | undefined, show: SweepsScanShow): boolean {
  if (show === 'all') return true;
  if (!h) return false;
  const rank = SWEEPS_STAGE_RANK[h.stage];
  if (show === 'live') return rank <= SWEEPS_STAGE_RANK.armed;
  if (show === 'ifvg') return rank <= SWEEPS_STAGE_RANK.pending;
  if (show === 'open') return h.stage === 'open';
  if (rank > SWEEPS_STAGE_RANK.armed) return false;
  const sw = h.signal?.sweep ?? h.sweep;
  if (show === 'wick' || show === 'retest') return sw?.mode === show;
  return (h.signal?.dir ?? h.sweep?.dir) === (show === 'long' ? 1 : -1);
}
