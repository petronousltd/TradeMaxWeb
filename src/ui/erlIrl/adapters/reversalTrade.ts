/**
 * ERL/IRL version of Reversal Entry + Exit: every entry order with your Reversal Trade inputs (defaults when it is not
 * on the chart). Limit mode: a limit at its entry price (halfway back to the retested level by default), placed on the
 * Reversal Confirm signal close; "0 = market": market at the signal close. Stop = its stop beyond the reversal extreme.
 * Target: its 1R / 2R target in fixed mode; the trailing exit has no price target, so 2R from the entry.
 */
import type { EiSignal } from '../../../indicators/erlIrl';
import { REVERSAL_DEFAULTS, reversalConfirm } from '../../../indicators/reversalPack';
import { REVERSAL_TRADE } from '../../../indicators/reversalTrade';
import type { EiAdapter } from '../types';
import { ohlcvOf, savedInputs } from './eiShared';

export const reversalTradeAdapter: EiAdapter = {
  id: 'reversal-trade',
  name: 'Reversal Entry + Exit',
  group: 'Patterns',
  note: 'Each entry order (your inputs): limit at its entry (or market at the signal close), its stop beyond the extreme; target = its fixed R, or 2R for the trailing exit (no price target).',
  minBars: 100,
  signals: ({ bars, fp, barMs }) => {
    const n = bars.length;
    if (!n) return [];
    const inp = savedInputs(REVERSAL_TRADE);
    const d = ohlcvOf(bars, fp, barMs || 60_000);
    const o = REVERSAL_TRADE.compute(d, inp);
    // The same signal series reversalTrade() reads internally (it always uses the extreme stop).
    const sig = reversalConfirm(d, { ...REVERSAL_DEFAULTS, stopAt: 'extreme' });
    const rr = String(inp.exit).startsWith('1R') ? 1 : 2;
    const entryFrac = Number(inp.entryFrac);
    const out: EiSignal[] = [];
    for (let i = 0; i < n; i++) {
      if (!sig.signal[i]) continue;
      const dir: 1 | -1 = sig.signal[i] > 0 ? 1 : -1;
      const stop = sig.stop[i + 1];
      if (!Number.isFinite(stop)) continue;
      let entry: number;
      let limit: boolean;
      if (entryFrac > 0) {
        // Placed on this close when the engine shows a NEW working limit here (one trade at a time, cost filter).
        const px = o.limit[i];
        const isNew = Number.isFinite(px) && o.state[i] === dir / 2 && !(i > 0 && o.limit[i - 1] === px && o.state[i - 1] === o.state[i]);
        if (!isNew) continue;
        entry = px;
        limit = true;
      } else {
        // Market at the next open: the engine fills it on bar i + 1 when it took the signal.
        if (!Number.isFinite(dir > 0 ? o.buyIn[i + 1] : o.sellIn[i + 1])) continue;
        entry = bars[i].c;
        limit = false;
      }
      const risk = (entry - stop) * dir;
      if (!(risk > 0)) continue;
      out.push({ key: `revt|${dir}|${bars[i].t}|${limit ? 'limit' : 'market'}`, dir, i, entry, stop, target: entry + dir * rr * risk, limit, label: 'Rev E+X' });
    }
    return out;
  },
};
