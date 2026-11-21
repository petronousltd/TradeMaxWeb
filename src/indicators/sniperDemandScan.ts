/**
 * Sniper Demand 50% scan glue (pure): runs the engine (./sniperDemand.ts) on one asset's closed bars and reduces it to
 * the one row the scanner lists — the most actionable setup (filled and in trade → limit waiting → last finished), its
 * entry / stop / target, when that stage began and how far price is from the sniper entry in pips. Plus the stage-change
 * alerts between two scans. Used by src/ui/sniperDemandScanMount.ts.
 */
import type { AlcBar } from './alchemist';
import { runSniper, SniperParams, SniperResult, SniperSetup, sniperPipFor } from './sniperDemand';

export type SniperScanStage = 'open' | 'pending' | 'done' | 'none';
export const SNIPER_STAGE_RANK: Record<SniperScanStage, number> = { open: 0, pending: 1, done: 5, none: 9 };
export const SNIPER_STAGE_TEXT: Record<SniperScanStage, string> = {
  open: 'Filled · in trade',
  pending: 'Limit waiting at the sniper entry',
  done: 'Last setup finished',
  none: 'No setup yet',
};

export interface SniperScanHit {
  stage: SniperScanStage;
  setup?: SniperSetup;
  /** Timestamp of the bar the stage began (fill / publish / exit). */
  at?: number;
  barsAgo?: number;
  price: number;
  /** Distance from the last close to the sniper entry, pips. */
  distPips?: number;
  pip: number;
  stats: SniperResult['stats'];
}

const stageOf = (s: SniperSetup): SniperScanStage => (s.status === 'open' ? 'open' : s.status === 'pending' ? 'pending' : 'done');

/** One asset's scan row from its closed bars (oldest first). `pip` 0 / missing = from the symbol and price. */
export function sniperScanBars(bars: readonly AlcBar[], symbol: string, params: Partial<SniperParams> = {}): SniperScanHit {
  const li = bars.length - 1;
  const price = bars[li]?.c ?? NaN;
  const pip = params.pip && params.pip > 0 ? params.pip : sniperPipFor(symbol, price);
  const r = runSniper(bars, { ...params, pip });
  const base = { price, pip, stats: r.stats };
  const live = r.setups.filter((s) => s.status === 'open' || s.status === 'pending');
  const rank = (s: SniperSetup) => SNIPER_STAGE_RANK[stageOf(s)];
  const pick = live.length ? live.reduce((a, s) => (rank(s) < rank(a) || (rank(s) === rank(a) && s.iPub > a.iPub) ? s : a)) : r.setups[r.setups.length - 1];
  if (!pick) return { stage: 'none', ...base };
  const stage = stageOf(pick);
  const atIdx = stage === 'open' ? pick.iFill : stage === 'pending' ? pick.iPub : pick.iExit;
  return {
    ...base,
    stage,
    setup: pick,
    at: atIdx !== undefined ? bars[Math.min(atIdx, li)]?.t : undefined,
    barsAgo: atIdx !== undefined ? Math.max(0, li - atIdx) : undefined,
    distPips: Number.isFinite(price) ? Math.abs(price - pick.entry) / pip : undefined,
  };
}

export function sniperStageKey(h: SniperScanHit): string {
  return h.setup ? `${h.setup.dir}|${h.setup.zone.i1}|${h.setup.entry}|${h.stage}|${h.setup.status}` : h.stage;
}

/** Stage changes since the previous scan (a symbol seen for the first time is only recorded). `seen` is updated in place. */
export function sniperStageAlerts(seen: Map<string, string>, hits: ReadonlyArray<{ symbol: string; hit: SniperScanHit }>, entriesOnly = false): Array<{ symbol: string; hit: SniperScanHit }> {
  const out: Array<{ symbol: string; hit: SniperScanHit }> = [];
  for (const x of hits) {
    const key = sniperStageKey(x.hit);
    const prev = seen.get(x.symbol);
    seen.set(x.symbol, key);
    if (prev === undefined || prev === key || x.hit.stage === 'none') continue;
    if (entriesOnly && x.hit.stage !== 'open') continue;
    out.push(x);
  }
  return out;
}
