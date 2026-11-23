/**
 * ERL/IRL version of the Liquidity Map's PLAN (simulatePlans, unchanged, with the shipped rule PLAN_RULE and this
 * market's sweep / break verdicts measured on the chart's closed bars, as the Liquidity Map does).
 *  - 'sweepConfirm': a signal only for plans that entered (on the close of the opposing-pool sweep, its stop beyond the
 *    wick, target the nearest pool at the event). Armed plans that were cancelled / expired have no entry or stop.
 *  - 'tight' / 'beyondPool': every plan (unfilled ones included), known on the event close: limit back at the taken pool.
 * Caveat (the engine's design): the verdicts are measured on the whole history, not as of each bar.
 */
import type { EiSignal } from '../../../indicators/erlIrl';
import type { ExpBar } from '../../../indicators/expansion';
import { measureBehaviour, PLAN_RULE, verdict } from '../../../indicators/liquidityBehaviour';
import { DEFAULT_PLAN_OPTS, simulatePlans, Verdict } from '../../../indicators/liquidityPlan';
import type { EiAdapter } from '../types';

export const liquidityPlanAdapter: EiAdapter = {
  id: 'liquidity-plan',
  name: 'Liquidity Plan',
  group: 'Liquidity & CRT',
  note: `Each Liquidity Map PLAN trade (rule: ${PLAN_RULE}) from this market's measured sweep / break verdicts: ${PLAN_RULE === 'sweepConfirm' ? 'entry at the opposing-sweep close, stop beyond its wick' : 'limit back at the taken pool, its stop'}, target the nearest pool; verdicts use the whole chart history.`,
  minBars: 150,
  signals: ({ bars }) => {
    if (bars.length < 150) return [];
    const w: ExpBar[] = bars.slice(-3000).map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 }));
    const off = bars.length - w.length;
    const beh = measureBehaviour(w);
    const v = { sweep: verdict(beh.sweep), break: verdict(beh.break) } as Record<'sweep' | 'break', Verdict>;
    if (![v.sweep, v.break].some((x) => x === 'continues' || x === 'reverses')) return [];
    const out: EiSignal[] = [];
    for (const p of simulatePlans(w, (how) => v[how], PLAN_RULE, {}, DEFAULT_PLAN_OPTS.warmup)) {
      if (p.stop === undefined || p.entry === undefined) continue;
      const confirm = p.rule === 'sweepConfirm';
      if (confirm && p.entryIdx === undefined) continue;
      const i = (confirm ? p.entryIdx! : p.eventIdx) + off;
      if (!bars[i]) continue;
      const entry = confirm ? bars[i].c : p.pool.price;
      if (!((entry - p.stop) * p.dir > 0) || !((p.target - entry) * p.dir > 0)) continue;
      const closed = p.state === 'won' || p.state === 'lost' || p.state === 'timeout';
      out.push({
        key: `liq-plan|${p.dir}|${bars[i].t}|${p.how}|${p.pool.price}`,
        dir: p.dir,
        i,
        entry,
        stop: p.stop,
        target: p.target,
        limit: !confirm,
        label: `Plan ${p.how}`,
        ...(closed && p.r !== undefined ? { engineR: p.r } : {}),
      });
    }
    return out;
  },
};
