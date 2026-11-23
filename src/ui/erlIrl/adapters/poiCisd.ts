/**
 * ERL/IRL version of POI·CISD (runPoiCisd, unchanged, with the saved POI·CISD settings: HTF, MTF and parameters):
 * one signal per leg trade, skipped ones included. Known on the CISD close that armed it: limit at the CISD FVG /
 * CISD level (market when the engine entered at that close), stop beyond the POTL, target the draw on liquidity.
 */
import type { EiSignal } from '../../../indicators/erlIrl';
import { runPoiCisd } from '../../../indicators/poiCisd';
import { loadPoiCisdUi } from '../../poiCisdMount';
import type { EiAdapter } from '../types';

export const poiCisdAdapter: EiAdapter = {
  id: 'poi-cisd',
  name: 'POI·CISD',
  group: 'Structure & SMC',
  note: 'Each leg trade (skipped ones included), known on the CISD close: limit at the CISD FVG / level (market at that close when price is already there), stop beyond the POTL, target the draw on liquidity.',
  minBars: 30,
  signals: ({ bars, barMs }) => {
    const S = loadPoiCisdUi();
    // Like the mount: the newest 5000 closed bars, and only when chart < MTF < HTF.
    const w = bars.slice(-5000);
    const off = bars.length - w.length;
    if (w.length < 30 || !(barMs > 0 && barMs < S.mtf && S.mtf < S.htf)) return [];
    const r = runPoiCisd(w.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c })), S.htf, S.mtf, S.p);
    const out: EiSignal[] = [];
    for (const L of r.legs) {
      const t = L.trade;
      if (!t) continue;
      const i = t.iArm + off;
      if (!bars[i]) continue;
      const d = L.dir;
      const market = t.from === 'market';
      const entry = market ? bars[i].c : t.entry;
      if (!((entry - t.sl) * d > 0) || !((t.tp - entry) * d > 0)) continue;
      out.push({
        key: `poi-cisd|${d}|${bars[i].t}|${t.from}`,
        dir: d,
        i,
        entry,
        stop: t.sl,
        target: t.tp,
        limit: !market,
        label: t.status === 'skipped' ? `CISD ${t.from} (skipped)` : `CISD ${t.from}`,
        ...(t.status === 'closed' && t.r !== undefined ? { engineR: t.r } : {}),
      });
    }
    return out.sort((a, b) => a.i - b.i);
  },
};
