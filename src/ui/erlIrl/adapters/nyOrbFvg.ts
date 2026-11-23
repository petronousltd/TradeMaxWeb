/**
 * ERL/IRL version of the NY 9 AM ORB FVG scalp: each day's trade — market on the close of the FVG's 3rd candle (basic)
 * or of the engulfing bounce candle (bounce rule), the engine's stop and its R-multiple target.
 */
import { DEFAULT_ORB, runOrb } from '../../../indicators/nyOrbFvg';
import type { EiSignal } from '../../../indicators/erlIrl';
import { EiAdapter, readStore } from '../types';

export const nyOrbFvgAdapter: EiAdapter = {
  id: 'ny-orb-fvg',
  name: 'NY 9 AM ORB FVG',
  group: 'Momentum & other',
  note: "Each day's 9:00 range + FVG trade: market on the entry candle close (the FVG's 3rd candle, or the engulfing bounce), its stop, its R target; the 16:00 flat exit is not modelled.",
  minBars: 10,
  signals: ({ bars }) => {
    const bounce = readStore<{ bounce: boolean }>('trademax.nyOrb.v1').bounce ?? true;
    // DEFAULT_ORB carries the saved Indicator-settings values (rr, session minutes).
    const days = runOrb(bars, { ...DEFAULT_ORB, bounce });
    const out: EiSignal[] = [];
    for (const d of days) {
      const t = d.trade;
      if (!t) continue;
      out.push({
        key: `orb|${t.dir}|${bars[t.i]?.t}|${bounce ? 'bounce' : 'basic'}`,
        dir: t.dir,
        i: t.i,
        entry: t.entry,
        stop: t.stop,
        target: t.target,
        limit: false,
        label: bounce ? 'ORB bounce' : 'ORB FVG',
        ...(t.r !== undefined ? { engineR: t.r } : {}),
      });
    }
    return out;
  },
};
