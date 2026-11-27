/**
 * The TradMax strategies (src/indicators/tradmaxStrategies.ts) in the Report: one Report strategy each (group
 * "TradMax"), backtested with the settings saved by the TradMax tab (localStorage `trademax.tm.<id>.v1`), and their
 * ⚙ Inputs (the same keys, so the tab, the chart and the Report always agree). Also the settings loader the tab uses.
 */
import type { CrtBar } from '../indicators/crt';
import { runTm, type TmDraw, type TmStrategy } from '../indicators/tradmaxCore';
import { TM_STRATEGIES } from '../indicators/tradmaxStrategies';
import type { BtTrade, DrawTone, SetupDraw } from './metrics';
import type { ReportStrategy } from './strategies';
import type { StrategyInputs } from './strategyInputs';

export const tmKey = (id: string) => `trademax.tm.${id}.v1`;
/** A strategy's saved settings over its defaults (unknown keys and wrong types are dropped). */
export function loadTmParams<P extends object>(s: TmStrategy<P>): P {
  try {
    const raw = JSON.parse(localStorage.getItem(tmKey(s.id)) ?? '{}') as Record<string, unknown>;
    const out = { ...s.defaults } as Record<string, unknown>;
    for (const [k, v] of Object.entries(s.defaults as Record<string, unknown>)) if (k in raw && typeof raw[k] === typeof v) out[k] = raw[k];
    return out as P;
  } catch {
    return { ...s.defaults };
  }
}

const TONE: Record<TmDraw['tone'], DrawTone> = {
  info: 'info',
  key: 'key',
  buy: 'bull',
  sell: 'bear',
};
export function tmSetupDraw(bars: readonly { t: number }[], d: TmDraw[]): SetupDraw[] {
  const T = (i: number) => bars[Math.max(0, Math.min(i, bars.length - 1))].t;
  return d.slice(0, 8).map((x): SetupDraw =>
    x.k === 'box'
      ? {
          k: 'zone',
          t0: T(x.i0),
          t1: T(x.i1),
          p0: x.p0,
          p1: x.p1,
          tone: TONE[x.tone],
          label: x.label,
        }
      : {
          k: 'line',
          t0: T(x.i0),
          t1: T(x.i1),
          p0: x.p,
          tone: TONE[x.tone],
          label: x.label,
          dash: x.dash,
        },
  );
}

export const tfName = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= 3_600_000 ? `${ms / 3_600_000}h` : `${ms / 60_000}m`);

export const TRADMAX_STRATEGIES: ReportStrategy[] = TM_STRATEGIES.map((s): ReportStrategy => ({
  id: s.id,
  name: `TradMax · ${s.name} (${s.style})`,
  group: 'TradMax',
  about: () => `${s.idea} Rules: ${s.rules.map((r, i) => `${i + 1}) ${r}`).join(' ')} Your TradMax settings.`,
  defaultTf: s.defaultTf,
  tfProblem: (tf) => (s.tfs.includes(tf) ? '' : `built for ${s.tfs.map(tfName).join(' / ')} charts`),
  run: (bars: CrtBar[], symbol: string, venue: string, tf: number): BtTrade[] => {
    const res = runTm(s, bars, loadTmParams(s), tf);
    const out: BtTrade[] = [];
    for (const t of res.trades) {
      if (t.exitI === undefined || t.r === undefined) continue;
      const draw = res.prep.draw ? tmSetupDraw(bars, res.prep.draw(t)) : [];
      out.push({
        symbol,
        venue,
        dir: t.dir,
        entry: t.entry,
        sl: t.stop,
        tp: t.target,
        r: t.r,
        how: t.how ?? '',
        tFill: bars[t.i].t,
        tExit: bars[t.exitI].t,
        ...(draw.length ? { draw } : {}),
      });
    }
    return out;
  },
}));

export const TRADMAX_INPUTS: StrategyInputs[] = TM_STRATEGIES.map((s) => ({
  id: s.id,
  groups: [
    {
      title: `TradMax · ${s.name}`,
      key: tmKey(s.id),
      path: '',
      defaults: () => ({ ...(s.defaults as object) }) as Record<string, unknown>,
      fields: s.fields,
    },
  ],
}));
