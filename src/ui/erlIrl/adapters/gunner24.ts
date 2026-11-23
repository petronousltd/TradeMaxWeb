/**
 * ERL/IRL version of GUNNER24: the engine only builds the setup of the CURRENT impulse (the last two confirmed swings)
 * and scans it to the last bar, so one run over the whole chart would apply today's setup to the past. This adapter
 * replays it walk-forward instead: at each close it runs on the bars up to that close and keeps the signals stamped on
 * that bar (arc break / arc recapture / square line / 1×1 recapture): market at the close, its stop and target.
 * Swing size = your saved Book Patterns "GUNNER24 swing" setting. k (price per bar): the chart uses its screen scale,
 * which an adapter cannot see; here k = ATR(14) when the impulse is first seen, frozen for that impulse (as the chart
 * freezes its k per impulse).
 */
import type { EiSignal } from '../../../indicators/erlIrl';
import { G24Bar, runGunner24 } from '../../../indicators/gunner24';
import { EiAdapter, readStore } from '../types';

const LABEL: Record<string, string> = { 'arc-break': 'G24 arc break', 'arc-recapture': 'G24 arc recapture', horizontal: 'G24 square line', 'one-recapture': 'G24 1×1 recapture' };

export const gunner24Adapter: EiAdapter = {
  id: 'gunner24',
  name: 'GUNNER24',
  group: 'Patterns',
  note: 'Each GUNNER24 signal, replayed bar by bar (setup of the impulse known at that close, k = ATR frozen per impulse): market at the close, its stop and target.',
  minBars: 60,
  signals: ({ bars }) => {
    const S = readStore<{ g24Swing: number }>('trademax.bookPatterns.v1');
    const swingK = typeof S.g24Swing === 'number' && S.g24Swing > 0 ? S.g24Swing : 3;
    const gb: G24Bar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
    const frozen = new Map<number, number>();
    let lastK = 0;
    const out: EiSignal[] = [];
    for (let j = 30; j < gb.length; j++) {
      const view = gb.slice(0, j + 1);
      let r = runGunner24(view, { swingK, k: lastK });
      if (!r.setup) continue;
      const key = view[r.setup.impulseTo].t;
      const k = frozen.get(key);
      if (k === undefined) {
        // A new impulse: k = ATR at this close (k: 0), frozen from now on.
        if (lastK !== 0) r = runGunner24(view, { swingK, k: 0 });
        if (!r.setup) continue;
        frozen.set(key, r.setup.k);
        lastK = r.setup.k;
      } else if (k !== lastK) {
        lastK = k;
        r = runGunner24(view, { swingK, k });
      }
      for (const s of r.signals) {
        if (s.i !== j) continue;
        out.push({ key: `g24|${s.dir}|${bars[j].t}|${s.kind}`, dir: s.dir, i: j, entry: s.entry, stop: s.stop, target: s.target, limit: false, label: LABEL[s.kind] ?? 'G24' });
      }
    }
    return out;
  },
};
