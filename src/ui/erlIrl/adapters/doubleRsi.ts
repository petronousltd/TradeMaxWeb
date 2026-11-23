/**
 * ERL/IRL version of Double RSI: every Double RSI trade with the rules from your Double RSI pane's inputs (defaults when
 * the pane is not on the chart): market at the signal candle's close, its stop beyond the pullback extreme, its target
 * (fixed R or the prior swing). RSI-exit mode has no price target, so 2R.
 */
import { DRSI_DEFAULTS, DrsiBar, drsiParamsFromInputs, DrsiParams, runDoubleRsi } from '../../../indicators/doubleRsi';
import type { EiSignal } from '../../../indicators/erlIrl';
import { INDICATOR_MAP } from '../../../indicators/library';
import type { EiAdapter } from '../types';
import { savedInstanceInputs } from './eiShared';

function drsiParams(): DrsiParams {
  const def = INDICATOR_MAP.get('doubleRsi');
  const inp = def ? savedInstanceInputs(def)[0] : undefined;
  return inp ? drsiParamsFromInputs(inp) : { ...DRSI_DEFAULTS };
}

export const doubleRsiAdapter: EiAdapter = {
  id: 'double-rsi',
  name: 'Double RSI',
  group: 'Momentum & other',
  note: 'Each Double RSI signal (pane inputs): market at the signal close, its stop beyond the pullback, its target (RSI-exit mode: 2R).',
  minBars: 30,
  signals: ({ bars }) => {
    const b: DrsiBar[] = bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c }));
    const r = runDoubleRsi(b, drsiParams());
    const out: EiSignal[] = [];
    for (const t of r.trades) {
      const bar = bars[t.i];
      if (!bar) continue;
      const entry = bar.c;
      const risk = (entry - t.stop) * t.dir;
      if (!(risk > 0)) continue;
      const target = Number.isFinite(t.tp) && (t.tp - entry) * t.dir > 0 ? t.tp : entry + t.dir * 2 * risk;
      out.push({
        key: `drsi|${t.dir}|${bar.t}`,
        dir: t.dir,
        i: t.i,
        entry,
        stop: t.stop,
        target,
        limit: false,
        label: 'DRSI',
        ...(t.outcome ? { engineR: t.outcome.r } : {}),
      });
    }
    return out;
  },
};
