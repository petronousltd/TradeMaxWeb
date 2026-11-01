/**
 * Current trade opportunity of one strategy on one market: runs the detector once on the latest CLOSED candles (the
 * same context the backtest builds) and reports a signal triggered in the last `lookback` candles, else a setup that
 * is still forming, else nothing. Used by the Verified strategies scanner.
 */
import { resampleBars } from './engine';
import { defaults, Detector, SBar, SetupContext, SetupSignal } from './types';

export interface Opportunity {
  state: 'triggered' | 'forming' | 'none';
  dir?: SetupSignal['dir'];
  entry?: number;
  stop?: number;
  target?: number;
  /** Closed candles since the signal's bar (0 = the last closed candle). */
  barsAgo?: number;
  /** For a forming setup: what it still waits for. */
  waitingFor?: string[];
  /** Detector error, if it threw. */
  error?: string;
}

export function scanOpportunity(
  d: Detector,
  closed: readonly SBar[],
  o: { symbol: string; venue: string; tfMs: number; tick: number; tz?: string; lookback?: number; htfMult?: number; window?: number },
): Opportunity {
  const lookback = o.lookback ?? 3;
  const htfMult = o.htfMult ?? 4;
  const window = Math.max(o.window ?? 600, d.minBars + 10);
  const bars = closed.slice(-window);
  if (bars.length < d.minBars) return { state: 'none', error: `needs ${d.minBars} candles` };
  const ctx: SetupContext = {
    symbol: o.symbol,
    venue: o.venue,
    tfMs: o.tfMs,
    bars,
    tick: o.tick,
    tz: o.tz ?? 'UTC',
    htf: { tfMs: o.tfMs * htfMult, bars: resampleBars(bars.slice(-Math.min(bars.length, 25 * htfMult * 2)), o.tfMs, htfMult) },
  };
  let sigs: SetupSignal[];
  try {
    sigs = d.detect(ctx, defaults(d));
  } catch (e) {
    return { state: 'none', error: e instanceof Error ? e.message : String(e) };
  }
  const idxOf = new Map(bars.map((b, i) => [b.t, i]));
  const L = bars.length - 1;
  const ago = (s: SetupSignal) => {
    const i = idxOf.get(s.barTime);
    return i === undefined ? Infinity : L - i;
  };
  const pick = (state: SetupSignal['state']) =>
    sigs
      .filter((s) => s.state === state && ago(s) <= lookback)
      .sort((a, b) => ago(a) - ago(b) || b.score - a.score)[0];
  const s = pick('triggered') ?? pick('forming');
  if (!s) return { state: 'none' };
  return { state: s.state, dir: s.dir, entry: s.entry.price, stop: s.stop, target: s.targets[0], barsAgo: ago(s), waitingFor: s.waitingFor };
}
