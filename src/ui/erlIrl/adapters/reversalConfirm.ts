/**
 * ERL/IRL version of Reversal Confirm (gap + retest): every retest signal with your Reversal Confirm inputs (defaults
 * when it is not on the chart): market at the retest candle's close, its stop (beyond the extreme / the retest candle)
 * and its 2R target. The engine publishes a signal's stop / target on the next bar's series, so one flat bar is
 * appended to read them for the last real bar.
 */
import type { EiSignal } from '../../../indicators/erlIrl';
import { REVERSAL_CONFIRM } from '../../../indicators/reversalPack';
import type { EiAdapter } from '../types';
import { ohlcvOf, savedInputs } from './eiShared';

export const reversalConfirmAdapter: EiAdapter = {
  id: 'reversal-confirm',
  name: 'Reversal Confirm',
  group: 'Patterns',
  note: 'Each retest reversal (your inputs): market at the retest close, its stop, its 2R target; gap-fade signals labelled.',
  minBars: 100,
  signals: ({ bars, fp, barMs }) => {
    const n = bars.length;
    if (!n) return [];
    const o = REVERSAL_CONFIRM.compute(ohlcvOf(bars, fp, barMs || 60_000), savedInputs(REVERSAL_CONFIRM));
    const out: EiSignal[] = [];
    for (let i = 0; i < n; i++) {
      const s = o.signal[i];
      if (!s) continue;
      const dir: 1 | -1 = s > 0 ? 1 : -1;
      const entry = bars[i].c;
      const stop = o.stop[i + 1];
      const target = o.target[i + 1];
      if (!Number.isFinite(stop) || !Number.isFinite(target) || !((entry - stop) * dir > 0) || !((target - entry) * dir > 0)) continue;
      const fade = Math.abs(s) === 2;
      out.push({ key: `revc|${dir}|${bars[i].t}|${fade ? 'fade' : 'retest'}`, dir, i, entry, stop, target, limit: false, label: fade ? 'Rev gap fade' : 'Rev retest' });
    }
    return out;
  },
};
