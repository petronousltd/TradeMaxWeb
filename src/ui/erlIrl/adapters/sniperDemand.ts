/**
 * ERL/IRL version of Sniper 50% (Sniper Demand): every setup the engine published (missed ones included): limit at the
 * sniper price from the bar the wave end is confirmed, or a market entry on that bar's close in the market / breakout
 * modes; stop at the key low (high), target the wave's higher high (lower low) or the fixed R.
 */
import { runSniper, SNIPER_DEFAULTS, SniperParams, sniperPipFor } from '../../../indicators/sniperDemand';
import { EiAdapter, readStore } from '../types';

export const sniperDemandAdapter: EiAdapter = {
  id: 'sniper-demand',
  name: 'Sniper 50%',
  group: 'Structure & SMC',
  note: 'Each published setup (missed ones included): limit at the sniper 50 % price (or market on the confirmation / breakout close), stop at the key low, target the wave extreme / fixed R; known when the wave end is confirmed.',
  minBars: 40,
  signals: ({ bars, symbol }) => {
    if (!bars.length) return [];
    const raw = readStore<{ p: Partial<SniperParams> }>('trademax.sniper.v1');
    const P: SniperParams = { ...SNIPER_DEFAULTS, ...(raw.p ?? {}) };
    const pip = P.pip > 0 ? P.pip : sniperPipFor(symbol, bars[bars.length - 1].c);
    const r = runSniper(bars, { ...P, pip });
    return r.setups.map((s) => {
      const limit = s.entryType === 'limit';
      return {
        key: `snp|${s.dir}|${bars[s.iPub]?.t}|${bars[s.zone.i1]?.t}|${s.entryType}`,
        dir: s.dir,
        i: s.iPub,
        entry: limit ? s.entry : bars[s.iPub].c,
        stop: s.stop,
        target: s.target,
        limit,
        label: limit ? 'Sniper 50%' : 'Sniper mkt',
        ...(s.r !== undefined ? { engineR: s.r } : {}),
      };
    });
  },
};
