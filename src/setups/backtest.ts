/**
 * Setup backtester: replays any Detector over historical bars WITHOUT look-ahead and scores it in R.
 *
 *  - At the close of bar i the detector sees only bars[0..i] (no forming bar). A 'triggered' signal anchored to
 *    bar i becomes an order; 'forming' signals are ignored (they are not trades).
 *  - Entries: market → bar i+1 open; limit / stop → the first later bar that touches the level, within
 *    expiresInBars (default 5) bars; a close beyond the stop before the fill cancels the order.
 *  - Exits by stop / targets / time with src/setups/sim.ts — worst case when the stop and a target fall in the
 *    same bar (stop first). One position per detector at a time.
 *  - Costs: (costTicks + 2 × slippageTicks) × tick per round trip, subtracted in R.
 */
import { MarketFeed } from '../feeds/feed';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { barAfter } from '../core/timeframes';
import { FootprintBar, PriceGrid } from '../core/types';
import { fpToSBar, resampleBars } from './engine';
import { DEFAULT_EXIT, equityR, ExitModel, OHLC, openTrade, rStats, RStats, SimTrade, stepTrade, closeTrade } from './sim';
import { BigPrintMark, defaults, Detector, Dir, Params, RiskClass, SBar, SetupContext, SetupSignal } from './types';

export interface BacktestOptions {
  symbol?: string;
  venue?: string;
  tfMs: number;
  tick: number;
  tz?: string;
  params?: Params;
  costTicks?: number;
  slippageTicks?: number;
  exit?: ExitModel;
  /** Closed bars handed to the detector each step (between window and window + 100). Default 600. */
  window?: number;
  defaultExpiry?: number;
  htfMult?: number;
  /** Correlated market (closed bars); each step only sees peer bars that closed by the current bar. */
  peer?: { symbol: string; bars: readonly SBar[] };
  /**
   * Precomputed per-step detector windows from prepareFrames(). Used only when built for the same bars, window,
   * timeframe and HTF multiple; the replay is identical, but reusing the same window arrays across runs lets the
   * detectors' indicator caches (keyed on the bars array) hit — the optimizer replays one detector many times.
   */
  frames?: ReplayFrames;
  /**
   * Footprint bars of the replay, matched to `bars` by open time (any order; extra bars are ignored). When every bar of
   * a step's window has one, the detector gets ctx.fp aligned 1:1 with ctx.bars; otherwise ctx.fp is left out.
   */
  fp?: readonly FootprintBar[];
  /** Real big-print markers (e.g. from a trade-history replay); each step only sees markers of bars it has closed. */
  bigPrints?: readonly BigPrintMark[];
  /** First bar time covered by real prints for `bigPrints`. */
  bigPrintsFrom?: number;
}

/** fp lookup by bar time, cached per fp array (the optimizer replays the same data many times). */
const fpIndexCache = new WeakMap<readonly FootprintBar[], { byT: Map<number, FootprintBar>; views: WeakMap<SBar[], FootprintBar[] | null> }>();
function fpIndex(fp: readonly FootprintBar[]) {
  let e = fpIndexCache.get(fp);
  if (!e) {
    const byT = new Map<number, FootprintBar>();
    for (const b of fp) byT.set(b.start, b);
    e = { byT, views: new WeakMap() };
    fpIndexCache.set(fp, e);
  }
  return e;
}
/** Footprint bars aligned with `view`, or undefined when any is missing. */
function fpView(view: SBar[], idx: { byT: Map<number, FootprintBar> }): FootprintBar[] | undefined {
  const out: FootprintBar[] = new Array(view.length);
  for (let k = 0; k < view.length; k++) {
    const f = idx.byT.get(view[k].t);
    if (!f) return undefined;
    out[k] = f;
  }
  return out;
}

/** Per-bar detector windows (exactly what backtestDetector would build), reusable across replays. */
export interface ReplayFrames {
  bars: readonly SBar[];
  window: number;
  tfMs: number;
  htfMult: number;
  /** frames[i] = the closed bars the detector sees at the close of bar i (undefined for the last bar). */
  frames: Array<SBar[] | undefined>;
  htf: Array<SBar[] | undefined>;
}

/** Builds the per-step windows backtestDetector uses (same growth / trim rule), so several replays can share them. */
export function prepareFrames(bars: readonly SBar[], o: { tfMs: number; window?: number; htfMult?: number }): ReplayFrames {
  const window = o.window ?? 600;
  const htfMult = o.htfMult ?? 4;
  const frames: Array<SBar[] | undefined> = new Array(bars.length);
  const htf: Array<SBar[] | undefined> = new Array(bars.length);
  let buf: SBar[] = [];
  for (let i = 0; i < bars.length; i++) {
    buf.push(bars[i]);
    if (buf.length > window + 100) buf = buf.slice(-window);
    if (i === bars.length - 1) break;
    frames[i] = buf.slice();
    htf[i] = resampleBars(buf.slice(-Math.min(buf.length, 25 * htfMult * 2)), o.tfMs, htfMult);
  }
  return { bars, window, tfMs: o.tfMs, htfMult, frames, htf };
}

export interface BtTrade {
  id: string;
  dir: Dir;
  score: number;
  entryType: SetupSignal['entry']['type'];
  /** Index of the bar whose close triggered the signal. */
  signalIndex: number;
  signalT: number;
  orderPrice: number;
  fillIndex: number;
  fill: number;
  stop: number;
  targets: number[];
  exitIndex: number;
  exitPrice: number;
  exitReason: string;
  resultR: number;
  mfeR: number;
  maeR: number;
  bars: number;
}

export interface BacktestResult {
  detector: string;
  name: string;
  family: string;
  risk: RiskClass;
  trades: BtTrade[];
  stats: RStats;
  equity: number[];
  /** Triggered signals seen. */
  signals: number;
  /** Orders that expired / were cancelled before filling. */
  unfilled: number;
  /** Signals skipped because a position was already open. */
  skipped: number;
  error?: string;
  /** Share of bars that were approximate (history candles). */
  approxShare: number;
  /**
   * Repaint check from the replay: `late` = triggered signals emitted for bars older than the previous close
   * (painted after the fact); `changed` = a signal id re-emitted later with different entry / stop / targets.
   */
  repaint: { late: number; changed: number; repaints: boolean };
}

interface Pending {
  sig: SetupSignal;
  index: number;
  waited: number;
}

/** Replays one detector over `bars` (closed, oldest → newest). */
export function backtestDetector(d: Detector, bars: readonly SBar[], o: BacktestOptions): BacktestResult {
  const exit = o.exit ?? DEFAULT_EXIT;
  const params = { ...defaults(d), ...(o.params ?? {}) };
  const window = Math.max(o.window ?? 600, d.minBars + 10);
  const cost = ((o.costTicks ?? 0) + 2 * (o.slippageTicks ?? 0)) * o.tick;
  const expiryDefault = o.defaultExpiry ?? 5;
  const htfMult = o.htfMult ?? 4;
  const trades: BtTrade[] = [];
  const seen = new Set<string>();
  let signals = 0;
  let unfilled = 0;
  let skipped = 0;
  let pending: Pending | undefined;
  let pos: { tr: SimTrade; sig: SetupSignal; signalIndex: number; fillIndex: number } | undefined;
  let buf: SBar[] = [];
  let error: string | undefined;
  let approx = 0;
  const firstSeen = new Map<string, string>();
  let late = 0;
  let changed = 0;
  let peerIdx = 0;
  let peerBuf: SBar[] = [];
  const fpIdx = o.fp?.length ? fpIndex(o.fp) : undefined;
  let bpIdx = 0;
  const bpSorted = o.bigPrints ? [...o.bigPrints].sort((a, b) => a.barTime - b.barTime) : undefined;
  const bpSeen: BigPrintMark[] = [];
  const fr = o.frames && o.frames.bars === bars && o.frames.window === window && o.frames.tfMs === o.tfMs && o.frames.htfMult === htfMult ? o.frames : undefined;

  const record = (i: number) => {
    const p = pos!;
    trades.push({
      id: p.sig.id,
      dir: p.sig.dir,
      score: p.sig.score,
      entryType: p.sig.entry.type,
      signalIndex: p.signalIndex,
      signalT: bars[p.signalIndex].t,
      orderPrice: p.sig.entry.price,
      fillIndex: p.fillIndex,
      fill: p.tr.entry,
      stop: p.sig.stop,
      targets: p.sig.targets,
      exitIndex: i,
      exitPrice: p.tr.exitPrice ?? NaN,
      exitReason: p.tr.exitReason ?? '',
      resultR: p.tr.resultR ?? 0,
      mfeR: p.tr.mfeR,
      maeR: p.tr.maeR,
      bars: p.tr.bars,
    });
    pos = undefined;
  };

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (b.approx) approx++;
    const ohlc: OHLC = b;
    // 1. Orders / positions from earlier closes trade through bar i.
    if (pending) {
      const s = pending.sig;
      const long = s.dir === 'long';
      const px = s.entry.price;
      let fill: number | undefined;
      if (s.entry.type === 'market') fill = b.o;
      else if (s.entry.type === 'limit') {
        if (long ? b.l <= px : b.h >= px) fill = long ? Math.min(b.o, px) : Math.max(b.o, px);
      } else if (long ? b.h >= px : b.l <= px) fill = long ? Math.max(b.o, px) : Math.min(b.o, px);
      if (fill !== undefined && (long ? fill <= s.stop : fill >= s.stop)) {
        // Gapped through the stop before the entry: the setup is void.
        unfilled++;
        pending = undefined;
      } else if (fill !== undefined) {
        const tr = openTrade(s.dir, fill, s.stop, s.targets, exit, cost);
        pos = { tr, sig: s, signalIndex: pending.index, fillIndex: i };
        pending = undefined;
        stepTrade(tr, ohlc, exit, s.entry.type !== 'market');
        if (tr.done) record(i);
      } else {
        pending.waited++;
        if ((long ? b.c < s.stop : b.c > s.stop) || pending.waited >= (s.expiresInBars ?? expiryDefault)) {
          unfilled++;
          pending = undefined;
        }
      }
    } else if (pos) {
      stepTrade(pos.tr, ohlc, exit);
      if (pos.tr.done) record(i);
    }

    // 2. Bar i closes: the detector sees bars[0..i] only.
    let view: SBar[];
    let htfView: SBar[] | undefined;
    if (fr) {
      const f = fr.frames[i];
      if (!f || f.length < d.minBars || i === bars.length - 1) continue;
      view = f;
      htfView = fr.htf[i];
    } else {
      buf.push(b);
      if (buf.length > window + 100) buf = buf.slice(-window); // amortised: detectors see window … window+100 bars
      if (buf.length < d.minBars || i === bars.length - 1) continue;
      view = buf;
    }
    const ctx: SetupContext = {
      symbol: o.symbol ?? '',
      venue: o.venue ?? '',
      tfMs: o.tfMs,
      bars: view,
      tick: o.tick,
      tz: o.tz ?? 'UTC',
      htf: { tfMs: o.tfMs * htfMult, bars: htfView ?? resampleBars(view.slice(-Math.min(view.length, 25 * htfMult * 2)), o.tfMs, htfMult) },
    };
    if (o.peer) {
      while (peerIdx < o.peer.bars.length && o.peer.bars[peerIdx].t <= b.t) peerBuf.push(o.peer.bars[peerIdx++]);
      if (peerBuf.length > window + 100) peerBuf = peerBuf.slice(-window);
      ctx.peer = { symbol: o.peer.symbol, bars: peerBuf };
    }
    if (fpIdx) {
      let f: FootprintBar[] | null | undefined = fr ? fpIdx.views.get(view) : undefined;
      if (f === undefined) {
        f = fpView(view, fpIdx) ?? null;
        if (fr) fpIdx.views.set(view, f);
      }
      if (f) ctx.fp = f;
    }
    if (bpSorted) {
      // Markers are produced at their bar's close: only bars closed so far.
      while (bpIdx < bpSorted.length && bpSorted[bpIdx].barTime <= b.t) bpSeen.push(bpSorted[bpIdx++]);
      ctx.bigPrints = bpSeen;
      if (o.bigPrintsFrom !== undefined) ctx.bigPrintsFrom = o.bigPrintsFrom;
    }
    let sigs: SetupSignal[];
    try {
      sigs = d.detect(ctx, params);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      break;
    }
    let best: SetupSignal | undefined;
    for (const s of sigs) {
      if (s.state === 'triggered') {
        const key = `${s.entry.price}|${s.stop}|${s.targets.join(',')}`;
        const prev = firstSeen.get(s.id);
        if (prev === undefined) {
          firstSeen.set(s.id, key);
          if (s.barTime < b.t - o.tfMs) late++;
        } else if (prev !== key) changed++;
      }
      if (s.state !== 'triggered' || seen.has(s.id) || s.barTime < b.t - o.tfMs) continue; // same staleness rule as the live engine
      if (!validDirSignal(s)) continue;
      seen.add(s.id);
      signals++;
      if (pos || pending) {
        skipped++;
        continue;
      }
      if (!best || s.score > best.score) best = s;
    }
    if (best) pending = { sig: best, index: i, waited: 0 };
  }
  // Close what is still open at the last close (marked 'end').
  if (pos) {
    closeTrade(pos.tr, bars[bars.length - 1].c, 'time');
    record(bars.length - 1);
    trades[trades.length - 1].exitReason = 'end of data';
  }
  const rs = trades.map((t) => t.resultR);
  return {
    detector: d.id,
    name: d.name,
    family: d.family,
    risk: d.risk,
    trades,
    stats: rStats(
      rs,
      trades.map((t) => t.bars),
    ),
    equity: equityR(rs),
    signals,
    unfilled,
    skipped,
    error,
    approxShare: bars.length ? approx / bars.length : 0,
    repaint: { late, changed, repaints: late + changed > 0 },
  };
}

// ── Coin-flip baseline ───────────────────────────────────────────────────────

function hash01(x: number): number {
  let h = Math.imul((x / 1000) | 0, 0x9e3779b1) ^ 0x85ebca6b;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Deterministic coin-flip control: on ~1 in `every` closed bars (hash of the bar time) it enters at market in a
 * random direction with a 1 × ATR(14) stop and a 2R target. A real strategy must beat this on the same data
 * — "money management beats entries" is exactly what it tests.
 */
export function coinFlipDetector(every = 10): Detector {
  return {
    id: 'coin-flip-baseline',
    name: 'Coin-flip baseline (random entry, 1:2 R:R)',
    family: 'Baseline',
    summary: 'Random direction on ~1 in N bars, 1 ATR stop, 2R target. Control for the ranking.',
    style: ['day'],
    risk: 'normal',
    minBars: 16,
    params: [],
    detect(ctx) {
      const bs = ctx.bars;
      const last = bs[bs.length - 1];
      const u = hash01(last.t);
      if (u >= 1 / every) return [];
      let tr = 0;
      for (let k = bs.length - 14; k < bs.length; k++) tr += Math.max(bs[k].h - bs[k].l, Math.abs(bs[k].h - bs[k - 1].c), Math.abs(bs[k].l - bs[k - 1].c));
      const atr = tr / 14;
      if (!(atr > 0)) return [];
      const dir: Dir = hash01(last.t + 7777) < 0.5 ? 'long' : 'short';
      const sg = dir === 'long' ? 1 : -1;
      return [
        {
          id: `coin-flip-baseline:${dir}:${last.t}`,
          detector: 'coin-flip-baseline',
          dir,
          state: 'triggered',
          score: 50,
          entry: { type: 'market', price: last.c },
          stop: last.c - sg * atr,
          targets: [last.c + sg * 2 * atr],
          reasons: ['coin flip'],
          how: 'Random entry at market.',
          invalidation: 'none',
          management: 'Stop 1 ATR, target 2R.',
          barTime: last.t,
        },
      ];
    },
  };
}

/** The coin-flip control to use: the registry's own 'Coin Flip' detector when present, else coinFlipDetector(). */
export function baselineDetector(detectors: readonly Detector[]): Detector {
  return detectors.find((d) => /coin.?flip/i.test(d.id) || /coin.?flip/i.test(d.name)) ?? coinFlipDetector();
}

/** Row-level comparison with the baseline: Δ expectancy and whether the strategy beats it. */
export function vsBaseline(r: BacktestResult, base: BacktestResult): { dExp: number; beats: boolean } {
  const dExp = r.stats.expectancyR - base.stats.expectancyR;
  return { dExp, beats: r.stats.trades > 0 && dExp > 0 && r.stats.profitFactor > base.stats.profitFactor };
}

function validDirSignal(s: SetupSignal): boolean {
  const e = s.entry.price;
  if (![e, s.stop, ...s.targets].every(Number.isFinite) || !s.targets.length) return false;
  return s.dir === 'long' ? s.stop < e && s.targets.every((t) => t > e) : s.stop > e && s.targets.every((t) => t < e);
}

// ── Ranking ──────────────────────────────────────────────────────────────────

export interface RankRow extends BacktestResult {
  /** 1 = best. */
  rank: number;
  /** Mean of the expectancy, profit-factor and drawdown ranks (lower = better). */
  composite: number;
}

/**
 * Ranks detectors by expectancy (desc), profit factor (desc) and max drawdown in R (asc); composite = mean rank.
 * Detectors with fewer than `minTrades` trades rank after all others.
 */
export function rankResults(results: BacktestResult[], minTrades = 5): RankRow[] {
  const ok = results.filter((r) => r.stats.trades >= minTrades && !r.error);
  const rest = results.filter((r) => !ok.includes(r));
  const rankBy = (arr: BacktestResult[], key: (r: BacktestResult) => number, desc: boolean) => {
    const sorted = [...arr].sort((a, b) => (desc ? key(b) - key(a) : key(a) - key(b)));
    const m = new Map<BacktestResult, number>();
    sorted.forEach((r, i) => m.set(r, i + 1));
    return m;
  };
  const pfKey = (r: BacktestResult) => (Number.isFinite(r.stats.profitFactor) ? r.stats.profitFactor : 1e6);
  const e = rankBy(ok, (r) => r.stats.expectancyR, true);
  const p = rankBy(ok, pfKey, true);
  const dd = rankBy(ok, (r) => r.stats.maxDrawdownR, false);
  const rows: RankRow[] = ok.map((r) => ({ ...r, rank: 0, composite: (e.get(r)! + p.get(r)! + dd.get(r)!) / 3 }));
  rows.sort((a, b) => a.composite - b.composite || b.stats.expectancyR - a.stats.expectancyR);
  const tail: RankRow[] = rest.map((r) => ({ ...r, rank: 0, composite: Infinity })).sort((a, b) => b.stats.trades - a.stats.trades);
  const all = [...rows, ...tail];
  all.forEach((r, i) => (r.rank = i + 1));
  return all;
}

/** Backtests every detector on the same bars and ranks them (synchronous). */
export function batchRank(detectors: readonly Detector[], bars: readonly SBar[], o: BacktestOptions & { paramsById?: Record<string, Params>; minTrades?: number }): RankRow[] {
  const results = detectors.filter((d) => !d.venues || !o.venue || d.venues.includes(o.venue)).map((d) => backtestDetector(d, bars, { ...o, params: o.paramsById?.[d.id] }));
  return rankResults(results, o.minTrades);
}

/** Same as batchRank but yields to the UI between detectors; abortable. */
export async function batchRankAsync(
  detectors: readonly Detector[],
  bars: readonly SBar[],
  o: BacktestOptions & { paramsById?: Record<string, Params>; minTrades?: number },
  onProgress?: (done: number, total: number, name: string) => void,
  signal?: AbortSignal,
): Promise<RankRow[]> {
  const list = detectors.filter((d) => !d.venues || !o.venue || d.venues.includes(o.venue));
  const results: BacktestResult[] = [];
  let lastYield = Date.now();
  for (let k = 0; k < list.length; k++) {
    if (signal?.aborted) break;
    const d = list[k];
    onProgress?.(k, list.length, d.name);
    // Yield to the UI about every 30 ms of work (not after every detector: a busy page delays each yield).
    if (Date.now() - lastYield > 30) {
      await new Promise((r) => setTimeout(r, 0));
      lastYield = Date.now();
    }
    results.push(backtestDetector(d, bars, { ...o, params: o.paramsById?.[d.id] }));
  }
  onProgress?.(list.length, list.length, '');
  return rankResults(results, o.minTrades);
}

// ── History source ───────────────────────────────────────────────────────────

/**
 * Closed historical bars for a venue + symbol + timeframe (approximate footprints from venue candles).
 * The feed is created only for its type / symbol — it is never started. The still-forming last candle is dropped.
 */
export async function loadHistory(venue: string, symbol: string, tfMs: number, count = 1000, signal?: AbortSignal, now = Date.now()): Promise<{ bars: SBar[]; tick: number; feed: MarketFeed; fp: FootprintBar[] }> {
  const feed = createFeed(venue, symbol);
  if (!feed) throw new Error(`unknown venue "${venue}"`);
  const tick = feed.rowSizeHint;
  const fp = await fetchHistoryBars(feed, tfMs, new PriceGrid(tick), count, signal);
  if (!fp.length) throw new Error(`no ${Math.round(tfMs / 60000)}m history for ${feed.name}`);
  const closedFp = fp.filter((b) => barAfter(b.start, tfMs) <= now);
  const bars = closedFp.map(fpToSBar);
  return { bars, tick, feed, fp: closedFp };
}
