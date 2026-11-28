/**
 * Honesty checks for a script's results (the IDE Tester), so a nice equity curve is not mistaken for edge:
 *
 * - Repaint / look-ahead: re-run with the last 20 % and 40 % of bars removed; every plot value and every
 *   trade closed before the cut must be identical (a script that peeks ahead changes its past).
 * - In-sample / out-of-sample: the first 70 % of bars vs the last 30 % — does it hold up on bars that
 *   were not used while writing it?
 * - Walk-forward thirds: the same statistics in three consecutive periods (stability).
 * - Noise test: the same strategy on N random-walk series built by shuffling this market's own bar
 *   returns (same volatility, no structure). Real result vs the noise distribution → percentile.
 * - Costs: the same run with 0.05 % commission per side when the script has none.
 */
import { runScript, strategyStats, type IdeBars, type IdeResult, type RunOpts, type StrategyStats } from './runtime';

export interface RepaintCheck {
  ok: boolean;
  cuts: number[];
  mismatches: Array<{ what: string; bar: number; full: number; cut: number }>;
}
export interface NoiseCheck {
  runs: number;
  realNetPct: number;
  noise: number[];
  /** Share of noise runs the real result beats (0–1). */
  beaten: number;
  verdict: 'edge' | 'weak' | 'none';
}
export interface IdeChecks {
  repaint: RepaintCheck;
  split?: { at: number; is: StrategyStats; oos: StrategyStats };
  thirds?: StrategyStats[];
  noise?: NoiseCheck;
  costs?: { commissionPct: number; stats: StrategyStats };
  ms: number;
}

const slice = (b: IdeBars, n: number): IdeBars => ({ time: b.time.slice(0, n), open: b.open.slice(0, n), high: b.high.slice(0, n), low: b.low.slice(0, n), close: b.close.slice(0, n), volume: b.volume.slice(0, n), delta: b.delta?.slice(0, n) });

/** Random-walk bars from this market's own returns, shuffled (keeps volatility and candle shapes, removes order). */
export function shuffledBars(b: IdeBars, seed: number): IdeBars {
  const n = b.close.length;
  let s = seed % 2147483647 || 1;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const idx = Array.from({ length: n - 1 }, (_, k) => k + 1);
  for (let k = idx.length - 1; k > 0; k--) {
    const j = Math.floor(rnd() * (k + 1));
    [idx[k], idx[j]] = [idx[j], idx[k]];
  }
  const out: IdeBars = { time: [...b.time], open: [b.open[0]], high: [b.high[0]], low: [b.low[0]], close: [b.close[0]], volume: [b.volume[0]], delta: b.delta ? [b.delta[0]] : undefined };
  let prev = b.close[0];
  for (let k = 0; k < idx.length; k++) {
    const j = idx[k];
    const base = b.close[j - 1] || 1;
    // The bar's moves relative to the previous close, replayed from the synthetic previous close.
    const f = prev / base;
    out.open.push(b.open[j] * f);
    out.high.push(b.high[j] * f);
    out.low.push(b.low[j] * f);
    out.close.push(b.close[j] * f);
    out.volume.push(b.volume[j]);
    out.delta?.push(b.delta![j]);
    prev = b.close[j] * f;
  }
  return out;
}

const statsIn = (r: IdeResult, from: number, to: number): StrategyStats => {
  const tr = r.trades.filter((t) => !t.open && t.entryI >= from && t.entryI < to);
  const eq = r.equity.slice(from, to);
  return strategyStats(tr, eq, r.meta.initialCapital, 0);
};

export function runChecks(js: string, bars: IdeBars, full: IdeResult, opts: RunOpts, noiseRuns = 20): IdeChecks {
  const t0 = Date.now();
  const n = bars.close.length;
  // Repaint / look-ahead.
  const cuts = [Math.floor(n * 0.6), Math.floor(n * 0.8)].filter((c) => c > 10);
  const mismatches: RepaintCheck['mismatches'] = [];
  for (const cut of cuts) {
    const part = runScript(js, slice(bars, cut), { ...opts, debug: false });
    if (part.error) continue;
    for (let p = 0; p < Math.min(part.plots.length, full.plots.length); p++) {
      const a = full.plots[p].values;
      const b = part.plots[p].values;
      for (let i = 0; i < cut && mismatches.length < 20; i++) {
        if (!Object.is(a[i], b[i]) && !(Math.abs(a[i] - b[i]) <= 1e-9 * Math.max(1, Math.abs(a[i])))) mismatches.push({ what: full.plots[p].title, bar: i, full: a[i], cut: b[i] });
      }
    }
    const closedBefore = (r: IdeResult) => r.trades.filter((t) => !t.open && t.exitI < cut - 1);
    const fa = closedBefore(full);
    const pa = closedBefore(part);
    if (fa.length !== pa.length) mismatches.push({ what: 'trades closed before the cut', bar: cut, full: fa.length, cut: pa.length });
    else for (let k = 0; k < fa.length && mismatches.length < 20; k++) if (fa[k].entryI !== pa[k].entryI || Math.abs(fa[k].pnl - pa[k].pnl) > 1e-6 * Math.max(1, Math.abs(fa[k].pnl))) mismatches.push({ what: `trade ${k + 1}`, bar: fa[k].entryI, full: fa[k].pnl, cut: pa[k].pnl });
  }
  const out: IdeChecks = { repaint: { ok: mismatches.length === 0, cuts, mismatches }, ms: 0 };
  if (full.meta.kind === 'strategy' && full.stats) {
    const at = Math.floor(n * 0.7);
    out.split = { at, is: statsIn(full, 0, at), oos: statsIn(full, at, n) };
    out.thirds = [0, 1, 2].map((k) => statsIn(full, Math.floor((n * k) / 3), Math.floor((n * (k + 1)) / 3)));
    const noise: number[] = [];
    for (let k = 0; k < noiseRuns && n > 50; k++) {
      const r = runScript(js, shuffledBars(bars, 1000 + k * 7919), { ...opts, debug: false });
      if (!r.error && r.stats) noise.push(r.stats.netPct);
    }
    if (noise.length) {
      const real = full.stats.netPct;
      const beaten = noise.filter((x) => real > x).length / noise.length;
      out.noise = { runs: noise.length, realNetPct: real, noise, beaten, verdict: full.stats.trades < 10 ? 'none' : beaten >= 0.95 ? 'edge' : beaten >= 0.8 ? 'weak' : 'none' };
    }
    if (full.meta.commissionPct === 0) {
      const r = runScript(js, bars, { ...opts, debug: false, commissionPct: 0.05 });
      if (r.stats) out.costs = { commissionPct: 0.05, stats: r.stats };
    }
  }
  out.ms = Date.now() - t0;
  return out;
}
