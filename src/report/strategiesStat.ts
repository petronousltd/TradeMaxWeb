/**
 * Stat Arb, Stat Arb*, Stat Solo and Stat Solo* as Report strategies (group "Statistics"), so Indicators → 🎛 Optimizer
 * and the Report can run them. Each reads the SAME saved settings as its window (localStorage `trademax.statArb.v1`,
 * `trademax.statSolo.v1`, and their `.star` copies), so an optimizer Apply changes what that window shows.
 *
 *  - Stat Arb: the chart symbol is the target leg; its hedge legs come from the Stat Arb pair list for that venue
 *    (the pair saved in the window when it matches, else the first pair whose target is this market), loaded through
 *    `needs.pair`. Rally mode trades the BREAKOUT / EARLY events (real entry and stop: R = move ÷ stop distance);
 *    reversion mode trades the pair backtest (R unit = the stop in bp, 20 bp when no stop is set).
 *  - Stat Solo: the fade / trap trades of the single-asset model; R unit = the ATR at entry.
 * The * versions run the same trade engines with the * window's own saved settings (the extra * models are analysis
 * rows, not trade engines). Candles from the Report carry no real trade delta, so the depth inputs are off.
 */
import type { CrtBar } from '../indicators/crt';
import { alignSeries, analyze, backtest, RALLY_DEFAULTS, rallies, SA_DEFAULTS, SA_PAIRS, type RallyParams, type SaPair, type SaParams, type SaSource } from '../indicators/statArb';
import { analyzeSolo, SOLO_DEFAULTS, type SoloParams } from '../indicators/statSolo';
import type { BtTrade } from './metrics';
import type { ReportStrategy } from './strategies';
import type { StrategyInputs } from './strategyInputs';

const ARB_KEY = 'trademax.statArb.v1';
const SOLO_KEY = 'trademax.statSolo.v1';
const M = 60_000;

const read = (key: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const norm = (s: string) => s.trim().toUpperCase();

/** The Stat Arb pair (and its source on this venue) whose target leg is `symbol`. */
export function statArbPairFor(key: string, venue: string | undefined, symbol: string, legs?: Record<string, unknown>): { pair: SaPair; src: SaSource } | undefined {
  const saved = String(read(key).pair ?? '');
  // By feed id (needs) or, at run time, by the hedge legs that were loaded (run gets the venue's display name).
  const c = SA_PAIRS.flatMap((pair) => pair.sources.filter((s) => (legs ? s.syms.slice(1).every((x) => x in legs) : s.kind === venue) && !s.fut && s.syms.length > 1 && norm(s.syms[0]) === norm(symbol)).map((src) => ({ pair, src })));
  return c.find((x) => x.pair.id === saved) ?? c[0];
}
/** Markets the Stat Arb strategy can run on (target legs), for the about line. */
const arbTargets = () => [...new Set(SA_PAIRS.flatMap((p) => p.sources.filter((s) => !s.fut && s.syms.length > 1).map((s) => `${s.syms[0]} (${s.kind})`)))].join(', ');

function arbParams(key: string, src: SaSource): { p: SaParams; rally: RallyParams; mode: 'rally' | 'revert' } {
  const raw = read(key);
  const sp = obj(raw.p) as Partial<SaParams>;
  const p: SaParams = {
    ...SA_DEFAULTS,
    ...sp,
    multY: 1,
    multX: 1,
    multXs: undefined,
    tickXs: undefined,
    commission: 0,
    costBps: sp.costBps && sp.costBps > 0 ? sp.costBps : (src.costBps ?? 5),
    roundHedge: false,
    notionalUsd: sp.notionalUsd && sp.notionalUsd > 0 ? sp.notionalUsd : 100_000,
    useQ: false,
    useErr: false,
  };
  return { p, rally: { ...RALLY_DEFAULTS, ...(obj(raw.rally) as Partial<RallyParams>) }, mode: raw.mode === 'revert' ? 'revert' : 'rally' };
}

function runArb(key: string, bars: CrtBar[], symbol: string, venue: string, tf: number, legs: Record<string, CrtBar[]> | undefined): BtTrade[] {
  const m = statArbPairFor(key, undefined, symbol, legs ?? {});
  if (!m) return [];
  const hedges = m.src.syms.slice(1).map((s) => legs?.[s]).filter((x): x is CrtBar[] => !!x && x.length > 0);
  if (!hedges.length) return [];
  const [y, ...xs] = alignSeries([bars, ...hedges]);
  if (!y || y.length < 100) return [];
  const { p, rally, mode } = arbParams(key, m.src);
  const pts = analyze(y, xs, p);
  const out: BtTrade[] = [];
  if (mode === 'rally') {
    for (const e of rallies(y, pts, rally, 2 * p.costBps)) {
      if (e.kind === 'trap' || e.entry === undefined || e.stop === undefined || e.exitT === undefined || e.pnlBp === undefined || e.why === 'open') continue;
      const riskBp = (1e4 * Math.abs(e.entry - e.stop)) / e.entry;
      if (!(riskBp > 0)) continue;
      out.push({ symbol, venue, dir: e.side, entry: e.entry, sl: e.stop, r: e.pnlBp / riskBp, how: `${e.kind === 'breakout' ? 'BREAKOUT' : 'EARLY'} · ${e.why ?? 'exit'}`, tFill: e.t + tf, tExit: e.exitT });
    }
  } else {
    const riskBp = p.stopBp > 0 ? p.stopBp : 20;
    for (const t of backtest(y, xs, pts, p)) {
      const netBp = (1e4 * t.net) / p.notionalUsd;
      out.push({ symbol, venue, dir: t.side, entry: t.entryY, sl: t.entryY * (1 - (t.side * riskBp) / 1e4), r: netBp / riskBp, how: 'pair reversion', tFill: t.t, tExit: t.t + Math.max(1, t.bars) * tf });
    }
  }
  return out;
}

function runSolo(key: string, bars: CrtBar[], symbol: string, venue: string): BtTrade[] {
  const sp = obj(read(key).p) as Partial<SoloParams>;
  const res = analyzeSolo(
    bars.map((b) => ({ ...b, v: 0, delta: 0 })),
    sp,
  );
  if (!res) return [];
  const out: BtTrade[] = [];
  for (const t of res.trades) {
    if (t.why === 'end') continue;
    const atr = res.atr[t.i];
    if (!(atr > 0) || !(t.entry > 0)) continue;
    const riskBp = (1e4 * atr) / t.entry;
    out.push({ symbol, venue, dir: t.side, entry: t.entry, sl: t.entry - t.side * atr, r: t.netBps / riskBp, how: `${t.kind} · ${t.why}`, tFill: bars[Math.min(bars.length - 1, t.i + 1)].t, tExit: t.exitT });
  }
  return out;
}

const arb = (star: boolean): ReportStrategy => {
  const key = star ? ARB_KEY + '.star' : ARB_KEY;
  return {
    id: star ? 'stat-arb-star' : 'stat-arb',
    name: star ? 'Stat Arb*' : 'Stat Arb',
    group: 'Statistics',
    about: () => {
      const r = read(key);
      return `${r.mode === 'revert' ? 'Pair reversion' : 'Rally catcher (BREAKOUT / EARLY)'} on the residual vs the hedge legs. Your ${star ? 'Stat Arb*' : 'Stat Arb'} settings. Runs on the target legs: ${arbTargets()}.`;
    },
    defaultTf: 30 * M,
    tfProblem: () => '',
    needs: (_tf, symbol, venue) => {
      const m = venue ? statArbPairFor(key, venue, symbol) : undefined;
      return m ? { pair: m.src.syms.slice(1) } : {};
    },
    run: (bars, symbol, venue, tf, ctx) => runArb(key, bars, symbol, venue, tf, ctx?.legs),
  };
};
const solo = (star: boolean): ReportStrategy => ({
  id: star ? 'stat-solo-star' : 'stat-solo',
  name: star ? 'Stat Solo*' : 'Stat Solo',
  group: 'Statistics',
  about: () => `Fair-price fades and liquidity-pool traps on one market. Your ${star ? 'Stat Solo*' : 'Stat Solo'} settings; R = the ATR at entry.`,
  defaultTf: 15 * M,
  tfProblem: () => '',
  run: (bars, symbol, venue) => runSolo(star ? SOLO_KEY + '.star' : SOLO_KEY, bars, symbol, venue),
});

export const STAT_STRATEGIES: ReportStrategy[] = [arb(false), arb(true), solo(false), solo(true)];

// ── ⚙ Inputs (the Optimizer varies these, in the windows' own saved settings) ──
const arbInputs = (star: boolean): StrategyInputs => {
  const key = star ? ARB_KEY + '.star' : ARB_KEY;
  return {
    id: star ? 'stat-arb-star' : 'stat-arb',
    groups: [
      {
        title: 'Spread model',
        key,
        path: 'p',
        defaults: () => ({ ...SA_DEFAULTS }),
        fields: [
          { k: 'N', label: 'Window (bars)', type: 'num', min: 20, max: 2000, step: 10 },
          { k: 'pct', label: 'Gap percentile', type: 'num', min: 0.5, max: 0.999, step: 0.01 },
          { k: 'minR2', label: 'Min R²', type: 'num', min: 0, max: 0.99, step: 0.05 },
          { k: 'holdBars', label: 'Hold (bars)', type: 'num', min: 1, max: 200, step: 1 },
          { k: 'closeShare', label: 'Close share', type: 'num', min: 0.1, max: 1, step: 0.05 },
          { k: 'maxHold', label: 'Max hold (bars)', type: 'num', min: 1, max: 500, step: 1 },
          { k: 'stopBp', label: 'Stop (bp)', type: 'num', min: 0, max: 500, step: 5 },
        ],
      },
      {
        title: 'Rally catcher',
        key,
        path: 'rally',
        defaults: () => ({ ...RALLY_DEFAULTS }),
        fields: [
          { k: 'look', label: 'Look-back (bars)', type: 'num', min: 2, max: 50, step: 1 },
          { k: 'pct', label: 'Move percentile', type: 'num', min: 0.5, max: 0.999, step: 0.01 },
          { k: 'window', label: 'Window (bars)', type: 'num', min: 50, max: 3000, step: 50 },
          { k: 'lagShare', label: 'Lag share', type: 'num', min: 0, max: 1, step: 0.05 },
          { k: 'confirmShare', label: 'Confirm share', type: 'num', min: 0, max: 1, step: 0.05 },
          { k: 'giveBack', label: 'Give-back', type: 'num', min: 0.1, max: 1, step: 0.05 },
          { k: 'maxHold', label: 'Max hold (bars)', type: 'num', min: 1, max: 500, step: 1 },
          { k: 'trapBars', label: 'Trap bars', type: 'num', min: 1, max: 20, step: 1 },
          { k: 'cooldown', label: 'Cooldown (bars)', type: 'num', min: 0, max: 100, step: 1 },
        ],
      },
    ],
    note: 'Rally mode uses the rally catcher inputs; reversion mode the spread model exits. The hedge legs load from the same venue.',
  };
};
const soloInputs = (star: boolean): StrategyInputs => ({
  id: star ? 'stat-solo-star' : 'stat-solo',
  groups: [
    {
      title: 'Fair price & fades',
      key: star ? SOLO_KEY + '.star' : SOLO_KEY,
      path: 'p',
      defaults: () => ({ ...SOLO_DEFAULTS }),
      fields: [
        { k: 'q', label: 'Kalman noise', type: 'num', min: 0.0001, max: 1, step: 0.005 },
        { k: 'N', label: 'Z window (bars)', type: 'num', min: 10, max: 1000, step: 10 },
        { k: 'entryZ', label: 'Entry z', type: 'num', min: 0.5, max: 5, step: 0.25 },
        { k: 'exitZ', label: 'Exit z', type: 'num', min: -2, max: 2, step: 0.25 },
        { k: 'stopZ', label: 'Stop z', type: 'num', min: 1, max: 8, step: 0.25 },
        { k: 'maxHold', label: 'Max hold (bars)', type: 'num', min: 1, max: 500, step: 1 },
        { k: 'trapRR', label: 'Trap reward : risk', type: 'num', min: 0.5, max: 6, step: 0.25 },
        { k: 'trendVr', label: 'Trend VR', type: 'num', min: 1, max: 3, step: 0.05 },
        { k: 'pivot', label: 'Pivot (bars)', type: 'num', min: 2, max: 20, step: 1 },
        { k: 'poolTolAtr', label: 'Pool tolerance (ATR)', type: 'num', min: 0.05, max: 2, step: 0.05 },
      ],
    },
  ],
});
export const STAT_INPUTS: StrategyInputs[] = [arbInputs(false), arbInputs(true), soloInputs(false), soloInputs(true)];
