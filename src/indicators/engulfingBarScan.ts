/**
 * Engulfing Bar Play scan glue (pure): runs the engine (./engulfingBar.ts) on one asset's closed bars and reduces it to
 * the one row the scanner lists — the most actionable setup (filled and in trade → limit waiting in the 0.25–0.5 band
 * on the next candle → last finished), its levels, when that stage began and how far price is from the entry in pips.
 * Plus the stage-change alerts between two scans. Used by src/ui/engulfingBarScanMount.ts.
 */
import type { AlcBar } from './alchemist';
import { EngulfParams, EngulfResult, EngulfSetup, runEngulf } from './engulfingBar';
import { sniperPipFor } from './sniperDemand';

export type EngulfScanStage = 'open' | 'pending' | 'done' | 'none';
export const ENGULF_STAGE_RANK: Record<EngulfScanStage, number> = { open: 0, pending: 1, done: 5, none: 9 };
export const ENGULF_STAGE_TEXT: Record<EngulfScanStage, string> = {
  open: 'Filled · in trade',
  pending: 'Fresh EB · limit waiting in the band',
  done: 'Last setup finished',
  none: 'No engulfing bar yet',
};

export interface EngulfScanHit {
  stage: EngulfScanStage;
  setup?: EngulfSetup;
  /** Timestamp of the bar the stage began (fill / the EB / exit). */
  at?: number;
  barsAgo?: number;
  price: number;
  /** Distance from the last close to the entry, pips. */
  distPips?: number;
  pip: number;
  stats: EngulfResult['stats'];
}

const stageOf = (s: EngulfSetup): EngulfScanStage => (s.status === 'open' ? 'open' : s.status === 'pending' ? 'pending' : 'done');

/** One asset's scan row from its closed bars (oldest first). `pip` 0 / missing = from the symbol and price. */
export function engulfScanBars(bars: readonly AlcBar[], symbol: string, params: Partial<EngulfParams> = {}): EngulfScanHit {
  const li = bars.length - 1;
  const price = bars[li]?.c ?? NaN;
  const pip = params.pip && params.pip > 0 ? params.pip : sniperPipFor(symbol, price);
  const r = runEngulf(bars, { ...params, pip });
  const base = { price, pip, stats: r.stats };
  const traded = r.setups.filter((s) => s.status !== 'skipped');
  const live = traded.filter((s) => s.status === 'open' || s.status === 'pending');
  const rank = (s: EngulfSetup) => ENGULF_STAGE_RANK[stageOf(s)];
  const pick = live.length ? live.reduce((a, s) => (rank(s) < rank(a) || (rank(s) === rank(a) && s.i > a.i) ? s : a)) : (traded[traded.length - 1] ?? r.setups[r.setups.length - 1]);
  if (!pick) return { stage: 'none', ...base };
  const stage = stageOf(pick);
  const atIdx = stage === 'open' ? pick.iFill : stage === 'pending' ? pick.i : (pick.iExit ?? pick.i);
  return {
    ...base,
    stage,
    setup: pick,
    at: atIdx !== undefined ? bars[Math.min(atIdx, li)]?.t : undefined,
    barsAgo: atIdx !== undefined ? Math.max(0, li - atIdx) : undefined,
    distPips: Number.isFinite(price) ? Math.abs(price - pick.entry) / pip : undefined,
  };
}

export function engulfStageKey(h: EngulfScanHit): string {
  return h.setup ? `${h.setup.dir}|${h.setup.entry}|${h.setup.stop}|${h.stage}|${h.setup.status}` : h.stage;
}

/** Stage changes since the previous scan (a symbol seen for the first time is only recorded). `seen` is updated in place. */
export function engulfStageAlerts(seen: Map<string, string>, hits: ReadonlyArray<{ symbol: string; hit: EngulfScanHit }>, entriesOnly = false): Array<{ symbol: string; hit: EngulfScanHit }> {
  const out: Array<{ symbol: string; hit: EngulfScanHit }> = [];
  for (const x of hits) {
    const key = engulfStageKey(x.hit);
    const prev = seen.get(x.symbol);
    seen.set(x.symbol, key);
    if (prev === undefined || prev === key || x.hit.stage === 'none') continue;
    if (entriesOnly && x.hit.stage !== 'open') continue;
    out.push(x);
  }
  return out;
}

/**
 * EB Play scan "Show" filter (display only): how far the asset's latest setup has got — 1 an engulfing bar that passed
 * every rule (limit legs waiting in the 0.25–0.5 band on the next candle) · 2 filled, in trade — cumulative, or which
 * side a live setup is on (bullish EB = long, bearish EB = short).
 */
export type EngulfScanShow = 'all' | 'live' | 'open' | 'long' | 'short';
export const ENGULF_SCAN_SHOW: Array<[EngulfScanShow, string]> = [
  ['all', 'Every asset'],
  ['live', 'Fresh EB, all rules passed · limit waiting + in trade'],
  ['open', 'Filled · in trade only'],
  ['long', 'Long setups (bullish EB, live)'],
  ['short', 'Short setups (bearish EB, live)'],
];
/** A stored choice, or 'all' when it is unknown. */
export function engulfScanShowOf(v: unknown): EngulfScanShow {
  return ENGULF_SCAN_SHOW.some(([k]) => k === v) ? (v as EngulfScanShow) : 'all';
}
/** Whether a row (its hit; undefined = not scanned / failed) is listed under `show`. */
export function engulfScanShows(h: EngulfScanHit | undefined, show: EngulfScanShow): boolean {
  if (show === 'all') return true;
  if (!h) return false;
  const live = h.stage === 'open' || h.stage === 'pending';
  if (show === 'open') return h.stage === 'open';
  if (show === 'live') return live;
  return live && h.setup?.dir === (show === 'long' ? 1 : -1);
}
