/**
 * ERL/IRL version of BS Trading (supply & demand): every trade the engine took at a zone's first return. Limit trades
 * (score 9–10) = a limit at the proximal line resting since before the touch (signal = the bar before the touch bar,
 * entry = the engine's fill); confirmation trades (7–8) = market on the confirming candle's close. Stop beyond the
 * distal line; target = T2 with the trend, T1 against it (the engine's final exit level).
 */
import { runBsTrading } from '../../../indicators/bsTrading';
import type { EiSignal } from '../../../indicators/erlIrl';
import type { EiAdapter } from '../types';

export const bsTradingAdapter: EiAdapter = {
  id: 'bs-trading',
  name: 'BS Trading',
  group: 'Patterns',
  note: 'Each zone trade at the first return: score 9–10 = limit at the proximal line (from the bar before the touch), 7–8 = market on the confirmation close; stop beyond the distal, T2 with the trend / T1 against it.',
  minBars: 40,
  signals: ({ bars }) => {
    // Engine settings come from BS_DEFAULTS, which Indicator settings overwrites with the saved values.
    const r = runBsTrading(bars);
    const out: EiSignal[] = [];
    for (const t of r.trades) {
      const lim = t.mode === 'limit';
      const i = lim ? t.i - 1 : t.i;
      if (i < 0) continue;
      out.push({
        key: `bs|${t.side}|${bars[t.i]?.t}|${t.mode}|${t.zone}`,
        dir: t.side,
        i,
        entry: lim ? t.entry : bars[i].c,
        stop: t.stop,
        target: t.withTrend ? t.t2 : t.t1,
        limit: lim,
        label: lim ? `BS limit ${t.score}` : `BS confirm ${t.score}`,
        ...(t.outcome ? { engineR: t.outcome.r } : {}),
      });
    }
    return out.sort((a, b) => a.i - b.i);
  },
};
