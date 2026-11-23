/**
 * ERL/IRL version of the Stops Tracker's stop-hunt reversal signal (stopHuntSignals, unchanged): a stop pool swept by a
 * stop run and reclaimed by a close; entry at the reclaim close, its stop beyond the run / sweep extreme, its R target.
 *
 * Stop runs come from the TRADE stream (they cannot be rebuilt from bars), and the Stops Tracker keeps its own runs
 * private. So this adapter runs its own estimated-mode detector (the same classes and settings as the tracker's
 * estimated mode) on app.tradeTaps from the first time it is used; history replays after a symbol / timeframe change
 * feed it as well. Before that, there are no runs and therefore no signals. MBO-exact mode is not replicated.
 */
import type { OrderflowApp } from '../../../app';
import type { Trade } from '../../../core/types';
import {
  accumulate,
  AccumMode,
  barIndexOf,
  DEFAULT_EST,
  DEFAULT_HUNT,
  EstimatedStopDetector,
  livePools,
  perBar,
  PoolBar,
  stopHuntSignals,
  stopPools,
  StopPool,
  StopRun,
  StopRunGrouper,
} from '../../../indicators/stopsTracker';
import study from '../../../indicators/stopsTrackerStudy.json';
import { EiAdapter, readStore } from '../types';

/** The Stops Tracker's saved settings this adapter uses (key 'trademax.stopsTracker.v1'; same defaults as its mount). */
interface StSettings {
  estMinVolume: number;
  estPrints: number;
  minRangeTicks: number;
  accum: AccumMode;
  halfLife: number;
  period: number;
  units: 'contracts' | 'stops';
  pivot: number;
  targetR: number;
}
const ST_DEFAULTS: StSettings = { estMinVolume: 0, estPrints: DEFAULT_EST.minPrints, minRangeTicks: 0, accum: 'EXPONENTIAL', halfLife: 3, period: 20, units: 'contracts', pivot: 5, targetR: DEFAULT_HUNT.targetR };
const KEY = 'trademax.stopsTracker.v1';
const loadSt = (): StSettings => ({ ...ST_DEFAULTS, ...readStore<StSettings>(KEY) });

const STUDY = study as unknown as { timeframes?: Record<string, { rule: { needOppositeRise: boolean } }> };
const TF_LABEL: Record<number, string> = { 60_000: '1m', 300_000: '5m', 900_000: '15m' };

interface Tracker {
  key: string;
  grouper: StopRunGrouper;
  est: EstimatedStopDetector;
  curBar: number;
  poolsKey: string;
  pools: StopPool[];
  starts: number[];
}
const trackers = new WeakMap<OrderflowApp, { t?: Tracker }>();

const poolBarsOf = (app: OrderflowApp): PoolBar[] => (app.fp?.bars ?? []).slice(0, -1).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));

/** Starts (once per app) the estimated stop-run detector on the trade stream; returns its current state. */
function trackerOf(app: OrderflowApp): Tracker | undefined {
  let box = trackers.get(app);
  if (!box) {
    const b: { t?: Tracker } = {};
    box = b;
    trackers.set(app, b);
    const tap = (tr: Trade) => {
      const S = loadSt();
      const tick = app.grid?.rowSize || 0.01;
      const key = `${app.feed?.feedKind ?? ''}|${app.feed?.symbol ?? ''}|${app.cfg.timeframeMs}|${tick}|${S.estPrints}|${S.estMinVolume}|${S.minRangeTicks}|${S.pivot}`;
      if (!b.t || b.t.key !== key) {
        const grouper = new StopRunGrouper({ maxWindowMs: DEFAULT_EST.windowMs, maxRangeTicks: 1e9, minVolume: S.estMinVolume, minRangeTicks: S.minRangeTicks, minStopsCount: 2, maxStopsCount: 0, onlyMultiLevel: true }, tick, true);
        const est = new EstimatedStopDetector({ ...DEFAULT_EST, minPrints: S.estPrints }, tick, (t, lvl) => grouper.add(t, lvl));
        b.t = { key, grouper, est, curBar: -2, poolsKey: '', pools: [], starts: [] };
      }
      const T = b.t;
      T.grouper.expire(tr.ts);
      // Stop pools on the closed bars (cached per new bar), as the tracker's mount does.
      const bs = app.fp?.bars ?? [];
      const pk = `${bs.length}|${bs[bs.length - 2]?.start ?? 0}|${bs[0]?.start ?? 0}|${S.pivot}`;
      if (pk !== T.poolsKey) {
        T.poolsKey = pk;
        T.pools = stopPools(poolBarsOf(app), S.pivot);
        T.starts = bs.map((x) => x.start);
      }
      const i = barIndexOf(T.starts, app.cfg.timeframeMs, tr.ts);
      if (i !== T.curBar) {
        T.curBar = i;
        const lp = i >= 0 ? livePools(T.pools, i) : { highs: [], lows: [] };
        // Prior UTC day's high / low as of bar i.
        let h = -Infinity;
        let l = Infinity;
        const x = bs[i];
        if (x) {
          const day = Math.floor(x.start / 86_400_000);
          for (let j = i - 1; j >= 0; j--) {
            const d = Math.floor(bs[j].start / 86_400_000);
            if (d === day) continue;
            if (d < day - 1) break;
            h = Math.max(h, bs[j].high);
            l = Math.min(l, bs[j].low);
          }
        }
        const pd = Number.isFinite(h);
        T.est.setLevels(pd ? [...lp.highs, h] : lp.highs, pd ? [...lp.lows, l] : lp.lows);
      }
      T.est.onTrade({ ts: tr.ts, price: tr.price, size: tr.size, side: tr.side });
      const w = T.est.effective.windowMs;
      if (T.grouper.filters.maxWindowMs !== w) T.grouper.setFilters({ ...T.grouper.filters, maxWindowMs: w });
    };
    app.tradeTaps.add(tap);
  }
  return box.t;
}

export const stopHuntAdapter: EiAdapter = {
  id: 'stop-hunt',
  name: 'Stop Hunt (Stops Tracker)',
  group: 'Liquidity & CRT',
  note: 'Each stop-hunt reversal (pool swept by an estimated stop run, then reclaimed): entry at the reclaim close, its stop beyond the run extreme, its R target. Runs are tracked from the trades seen since this panel first ran.',
  minBars: 31,
  signals: ({ bars, barMs, app }) => {
    const T = trackerOf(app);
    if (!T || bars.length < 31) return [];
    const S = loadSt();
    const runs: StopRun[] = [...T.grouper.runs, ...T.grouper.openRuns()];
    const starts = bars.map((b) => b.t);
    const raw = perBar(runs, starts, barMs, S.units);
    const acc = accumulate(raw.sell, raw.buy, { mode: S.accum, halfLife: S.halfLife, period: S.period });
    const pb: PoolBar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
    const hunts = stopHuntSignals(pb, runs, stopPools(pb, S.pivot), acc, barMs, {
      ...DEFAULT_HUNT,
      needOppositeRise: STUDY.timeframes?.[TF_LABEL[barMs] ?? '']?.rule.needOppositeRise ?? false,
      targetR: S.targetR,
    });
    return hunts.map((h) => ({
      key: `stop-hunt|${h.dir}|${bars[h.i]?.t}|${h.swept}`,
      dir: h.dir,
      i: h.i,
      entry: h.entry,
      stop: h.stop,
      target: h.target,
      limit: false,
      label: 'Stop hunt',
      ...(h.result && !h.result.open ? { engineR: h.result.r } : {}),
    }));
  },
};
