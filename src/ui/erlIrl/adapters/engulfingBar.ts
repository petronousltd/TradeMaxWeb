/**
 * ERL/IRL version of Engulfing Bar Play: every engulfing bar the engine found (RR-skipped ones included) as a limit at
 * its quadrant entry (the average of the legs when scaling in), its stop and its target; known on the EB's close.
 */
import { ENGULF_DEFAULTS, EngulfParams, runEngulf } from '../../../indicators/engulfingBar';
import { sniperPipFor } from '../../../indicators/sniperDemand';
import { EiAdapter, readStore } from '../types';
import type { EiSignal } from '../../../indicators/erlIrl';

/** The mount's saved settings (trademax.engulf.v1), with its one-time rule migration applied. */
function engulfParams(): EngulfParams {
  const raw = readStore<{ p: Partial<EngulfParams>; rulesV: number }>('trademax.engulf.v1');
  const p: EngulfParams = { ...ENGULF_DEFAULTS, ...(raw.p ?? {}) };
  const v = raw.rulesV ?? 0;
  if (v < 3) {
    if (v < 2) p.strictEngulf = true;
    if (p.closeZone >= 1) p.closeZone = ENGULF_DEFAULTS.closeZone;
  }
  return p;
}

export const engulfingBarAdapter: EiAdapter = {
  id: 'engulfing-bar',
  name: 'Engulfing Bar Play',
  group: 'Patterns',
  note: 'Each engulfing bar (RR-skipped ones included): limit at its quadrant entry (scale-in = the legs\' average), its stop and target; known on the EB close.',
  minBars: 20,
  signals: ({ bars, symbol }) => {
    if (bars.length < 2) return [];
    const P = engulfParams();
    const pip = P.pip > 0 ? P.pip : sniperPipFor(symbol, bars[bars.length - 1].c);
    const r = runEngulf(bars, { ...P, pip });
    const out: EiSignal[] = [];
    for (const s of r.setups) {
      if (!((s.entry - s.stop) * s.dir > 0) || !((s.target - s.entry) * s.dir > 0)) continue;
      out.push({
        key: `eb|${s.dir}|${bars[s.i]?.t}|${P.entryMode}`,
        dir: s.dir,
        i: s.i,
        entry: s.entry,
        stop: s.stop,
        target: s.target,
        limit: true,
        label: `EB ${P.entryMode === 'q50' ? '0.5' : P.entryMode === 'mid' ? '0.375' : P.entryMode === 'scale' ? 'scale' : '0.25'}`,
        ...(s.r !== undefined ? { engineR: s.r } : {}),
      });
    }
    return out;
  },
};
