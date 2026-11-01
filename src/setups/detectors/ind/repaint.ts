/**
 * Repaint check: run a detector bar-by-bar the way the live monitor sees the market (closed bars so far, a
 * forming bar, only the HTF bars that existed) and compare with an all-at-once replay over the final history
 * (same prefix, no forming bar, the complete HTF series). Any signal that changed, vanished or appeared only in
 * the replay means the detector depends on information it could not have had live (it repaints).
 */
import { Detector, Params, SBar, SetupContext, SetupSignal } from '../../types';

export interface RepaintIssue {
  /** Time of the last closed bar when the difference was seen. */
  barTime: number;
  kind: 'changed' | 'vanished' | 'appeared';
  id: string;
  live?: SetupSignal;
  replay?: SetupSignal;
}

export interface RepaintReport {
  detector: string;
  barsChecked: number;
  liveSignals: number;
  issues: RepaintIssue[];
  repaints: boolean;
}

export interface RepaintOptions {
  /** First prefix length to evaluate (default detector.minBars). */
  from?: number;
  /** Higher-timeframe history; live runs only see HTF bars closed by then, the replay sees all of it. */
  htf?: { tfMs: number; bars: SBar[] };
  /** Feed the next bar as ctx.forming in the live run (default true) — detectors must ignore it for triggers. */
  withForming?: boolean;
  symbol?: string;
  venue?: string;
  tfMs?: number;
  tick?: number;
  tz?: string;
}

const key = (x: SetupSignal) => JSON.stringify([x.id, x.state, x.dir, x.entry.type, x.entry.price, x.stop, x.targets]);

export function repaintCheck(det: Detector, bars: SBar[], params: Params, o: RepaintOptions = {}): RepaintReport {
  const base = { symbol: o.symbol ?? 'TEST', venue: o.venue ?? 'test', tfMs: o.tfMs ?? (bars.length > 1 ? bars[1].t - bars[0].t : 60_000), tick: o.tick ?? 0, tz: o.tz ?? 'UTC' };
  const issues: RepaintIssue[] = [];
  let checked = 0;
  let liveCount = 0;
  for (let k = Math.max(o.from ?? det.minBars, 1); k <= bars.length; k++) {
    const prefix = bars.slice(0, k);
    const last = prefix[k - 1];
    const liveHtf = o.htf ? { tfMs: o.htf.tfMs, bars: o.htf.bars.filter((b) => b.t + o.htf!.tfMs <= last.t + base.tfMs) } : undefined;
    const forming = o.withForming !== false && k < bars.length ? bars[k] : undefined;
    const liveCtx: SetupContext = { ...base, bars: prefix, forming, htf: liveHtf };
    const replayCtx: SetupContext = { ...base, bars: prefix.slice(), htf: o.htf };
    const live = det.detect(liveCtx, params);
    const replay = det.detect(replayCtx, params);
    checked++;
    liveCount += live.length;
    const rmap = new Map(replay.map((x) => [x.id, x]));
    for (const x of live) {
      const r = rmap.get(x.id);
      if (!r) issues.push({ barTime: last.t, kind: 'vanished', id: x.id, live: x });
      else if (key(r) !== key(x)) issues.push({ barTime: last.t, kind: 'changed', id: x.id, live: x, replay: r });
      rmap.delete(x.id);
    }
    for (const r of rmap.values()) issues.push({ barTime: last.t, kind: 'appeared', id: r.id, replay: r });
  }
  return { detector: det.id, barsChecked: checked, liveSignals: liveCount, issues, repaints: issues.length > 0 };
}
