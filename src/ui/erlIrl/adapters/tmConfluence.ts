/**
 * ERL/IRL version of TM Confluence (TM XRay zone + TM Pulse V2 context + TM Print Pro trigger): every setup the rule
 * makes on the chart's closed footprint bars (not only the one-at-a-time trades of the scanner's record), with the
 * scanner's rule for this asset class / timeframe; zones and profile refreshed every 2 candles as in the study.
 * Market on the trigger candle's close, stop beyond the zone and the candle, the rule's target.
 */
import type { FootprintBar, PriceGrid } from '../../../core/types';
import { TIMEFRAMES } from '../../../core/timeframes';
import type { EiSignal } from '../../../indicators/erlIrl';
import { confluenceContext, confluenceSetup, simulateConfluence } from '../../../indicators/tmConfluence';
import { categoryOf } from '../../../setups/quantStudy';
import { confluenceRuleFor, regrid } from '../../tmScannerMount';
import type { EiAdapter } from '../types';

const START = 220;

export const tmConfluenceAdapter: EiAdapter = {
  id: 'tm-confluence',
  name: 'TM Confluence',
  group: 'Order flow',
  note: "Each TM Confluence trigger candle at an active TM XRay zone (every setup, not one at a time): market on its close, stop beyond the zone / candle, the scanner rule's target for this asset class & timeframe.",
  minBars: 260,
  signals: ({ fp, symbol, barMs, app }) => {
    const n = fp.length;
    if (n < 260) return [];
    // The chart's own footprint bars and grid (real per-price volume when the feed has trades); candle-history
    // re-gridding as in the scanner only when the app has no grid.
    let bars: readonly FootprintBar[] = fp;
    let grid: PriceGrid | undefined = app.grid;
    if (!grid) ({ bars, grid } = regrid(fp));
    const cat = categoryOf(app.feed?.feedKind ?? '', symbol);
    const tf = TIMEFRAMES.find(([v]) => v === barMs)?.[1];
    const rule = confluenceRuleFor(cat, tf);
    const out: EiSignal[] = [];
    let ctx = confluenceContext(bars, grid, START - 1);
    for (let i = START; i < n; i++) {
      if ((i - START) % 2 === 0) ctx = confluenceContext(bars, grid, i - 1);
      const s = confluenceSetup(bars, i, ctx, rule.params);
      if (!s) continue;
      const tr = simulateConfluence(bars, s, rule.params.maxHold);
      out.push({
        key: `tmc|${s.dir}|${bars[i].start}|${rule.params.mode}`,
        dir: s.dir,
        i,
        entry: s.entry,
        stop: s.stop,
        target: s.target,
        limit: false,
        label: `TMC ${rule.params.mode}`,
        ...(tr ? { engineR: tr.r } : {}),
      });
    }
    return out;
  },
};
