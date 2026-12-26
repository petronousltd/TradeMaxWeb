/**
 * Report "Direction": the strategies' trades taken on the other side (src/indicators/tradeDir.ts), walked again on the
 * same candles. Applied to the Report's own runs only: the strategies' run() is shared with auto-trade, which always
 * trades them as they are.
 */
import { type DirBar, flipLevels, flipTrades } from '../indicators/tradeDir';
import type { BtTrade } from './metrics';

const TIMED = /time|flat|session|expir/i;
/** Index of the candle that holds time t. */
function idx(bars: ReadonlyArray<{ t: number }>, t: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (bars[m].t <= t) lo = m;
    else hi = m - 1;
  }
  return lo;
}

export function flipReportTrades(all: readonly BtTrade[], bars: ReadonlyArray<DirBar & { t: number }>, d: 'opposite' | 'mirror'): BtTrade[] {
  if (!bars.length) return [];
  const filled = all.filter((t) => !t.pending && !t.noStop);
  const src = filled.map((t) => ({ dir: t.dir, entry: t.entry, stop: t.sl, target: t.tp, i: idx(bars, t.tFill), exitI: t.open ? undefined : idx(bars, t.tExit), timed: !t.open && TIMED.test(t.how), t }));
  // Trades with the same fill candle keep their own drawing: match by candle, entry and side.
  const own = new Map(src.map((x) => [`${x.i}|${x.entry}|${x.dir}`, x.t]));
  const out: BtTrade[] = flipTrades(bars, src, d).map((f) => {
    const t = own.get(`${f.i}|${f.entry}|${-f.dir}`)!;
    const { alt: _alt, open: _open, pending: _pending, ...rest } = t;
    // The strategy's own risk / reward boxes are the other side's: only its pattern stays on the chart.
    if (rest.draw) rest.draw = rest.draw.filter((x) => !(x.k === 'zone' && [x.p0, x.p1].includes(t.entry) && (x.p0 === t.sl || x.p1 === t.sl || (t.tp !== undefined && (x.p0 === t.tp || x.p1 === t.tp)))));
    return { ...rest, dir: f.dir, sl: f.stop, tp: f.target, r: f.r, how: f.how, tFill: bars[f.i].t, tExit: bars[f.end].t, ...(f.how === 'open' ? { open: true } : {}) };
  });
  for (const t of all) {
    if (t.noStop) {
      // No stop and no target to walk to: the other side ends when the strategy's own trade does.
      const { alt: _alt, ...rest } = t;
      out.push({ ...rest, dir: t.dir === 1 ? -1 : 1, sl: 2 * t.entry - t.sl, tp: undefined, r: -t.r });
      continue;
    }
    if (!t.pending) continue;
    const f = flipLevels({ dir: t.dir, entry: t.entry, stop: t.sl, target: t.tp }, d);
    if (f) out.push({ ...t, dir: f.dir, sl: f.stop, tp: f.target });
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}
