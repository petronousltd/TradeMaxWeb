/**
 * ERL/IRL version of APA (on the Confirmation Entry engine): every OB shift entry, area-of-liquidity return and
 * liquidity-engineering setup (skipped / gated ones included) as a limit at its entry from the bar it became valid,
 * its stop, TP2 as on that bar. Timeframe coordination uses the bias timeframe's structure from candles resampled
 * from the chart bars (closed ones only) instead of the mount's fetched history.
 */
import { APA_DEFAULTS, runApa } from '../../../indicators/apa';
import { CeBar, runConfEntry } from '../../../indicators/confEntry';
import { resampleCrt } from '../../../indicators/crt';
import { tfNextStart } from '../../../core/timeframes';
import { apaBiasTf, apaParamsOf, ceParamsOf, loadConfEntrySettings } from '../../confEntryMount';
import type { EiAdapter } from '../types';
import { ceDrawnOpt, ceSignals } from './confEntry';

export const apaAdapter: EiAdapter = {
  id: 'apa',
  name: 'APA',
  group: 'Structure & SMC',
  note: 'Each APA setup (OB shift, AOL return, LE; skipped / HTF-gated ones included): limit at its entry, its stop, TP2 as on the validation bar; HTF bias from candles resampled from the chart.',
  minBars: 40,
  signals: (ctx) => {
    const { bars, barMs } = ctx;
    if (!bars.length) return [];
    const S = loadConfEntrySettings();
    const p = ceParamsOf(S);
    const ap = { ...APA_DEFAULTS, ...apaParamsOf(S) };
    let htfBiasAt: ((t: number) => number) | undefined;
    if (ap.coordination) {
      const tf = apaBiasTf(S, ctx.app.cfg?.timeframeMs || barMs);
      const last = bars[bars.length - 1];
      const end = last.t + barMs; // the chart's data ends here
      const hb: CeBar[] = resampleCrt(bars, tf).filter((c) => tfNextStart(c.t, tf) <= end);
      if (hb.length >= 30) {
        const trend = runConfEntry(hb, p).trend;
        const close = hb.map((c) => tfNextStart(c.t, tf));
        htfBiasAt = (t: number) => {
          let lo = 0, hi = hb.length - 1, k = -1;
          while (lo <= hi) {
            const m = (lo + hi) >> 1;
            if (close[m] <= t) {
              k = m;
              lo = m + 1;
            } else hi = m - 1;
          }
          return k >= 0 ? trend[k] : 0;
        };
      }
    }
    const res = runApa(bars, p, ap, { drawn: ceDrawnOpt(S, bars, ctx), htfBiasAt });
    return ceSignals('apa', res.setups, res, p, bars);
  },
};
