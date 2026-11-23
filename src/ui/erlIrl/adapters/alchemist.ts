/**
 * ERL/IRL version of the Alchemist (runAlchemist, unchanged, with the saved Alchemist settings): every POI → sweep →
 * shift setup, filled or not. Known on the shift bar's close (the raw-POI mode: on the touch bar). Limit at the entry
 * model's level (RBS / FVG CE / 50 % wick / raw POI); "market" = at the shift close. Stop = SL in swept, its target.
 */
import { AlcBar, AlcParams, AlcSetup, ALC_DEFAULTS, runAlchemist } from '../../../indicators/alchemist';
import type { EiSignal } from '../../../indicators/erlIrl';
import { EiAdapter, readStore } from '../types';

/** The limit as the engine placed it (its fill step moves `entry` to a gap-open price). */
function limitOf(s: AlcSetup, b: readonly AlcBar[]): number {
  if (s.entryMode === 'raw' || s.entryMode === 'rbs') return s.shiftLevel;
  if (s.entryMode === 'fvgCe' && s.fvg) return (s.fvg.lo + s.fvg.hi) / 2;
  if (s.entryMode === 'wick50') {
    // The sweep-extreme bar: the bar between the sweep and the shift whose wick made the sweep price.
    for (let k = s.iShift; k >= s.iSweep; k--) {
      const w = b[k];
      if (s.dir === 1 ? w.l === s.sweepPrice : w.h === s.sweepPrice) return s.dir === 1 ? w.l + (Math.min(w.o, w.c) - w.l) * 0.5 : w.h - (w.h - Math.max(w.o, w.c)) * 0.5;
    }
  }
  return s.entry;
}

export const alchemistAdapter: EiAdapter = {
  id: 'alchemist',
  name: 'Alchemist',
  group: 'Structure & SMC',
  note: 'Each POI → sweep → shift setup (unfilled ones included), known on the shift close: limit at its entry model (market = shift close), stop in the swept liquidity, its BSL / SSL / ERL target.',
  minBars: 60,
  signals: ({ bars }) => {
    if (bars.length < 60) return [];
    const raw = readStore<{ q: Partial<AlcParams> }>('trademax.alchemy.v1');
    const q: AlcParams = { ...ALC_DEFAULTS, ...(raw.q ?? {}) };
    const b: AlcBar[] = bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c }));
    const out: EiSignal[] = [];
    for (const s of runAlchemist(b, q).setups) {
      const i = s.iShift;
      if (!bars[i]) continue;
      const market = s.entryMode === 'market';
      const entry = market ? bars[i].c : limitOf(s, b);
      if (!((entry - s.stop) * s.dir > 0) || !((s.target - entry) * s.dir > 0)) continue;
      out.push({
        key: `alchemist|${s.dir}|${bars[i].t}|${s.entryMode}`,
        dir: s.dir,
        i,
        entry,
        stop: s.stop,
        target: s.target,
        limit: !market,
        label: `ALC ${s.entryMode}`,
        ...(s.r !== undefined && s.iFill !== undefined && s.outcome !== 'open' && s.outcome !== 'pending' ? { engineR: s.r } : {}),
      });
    }
    return out;
  },
};
