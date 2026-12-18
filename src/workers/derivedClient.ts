/**
 * Main-thread side of the off-thread analytics. Ships only the footprint bars that changed since the
 * previous request (plus the live bar) to a module Web Worker, which mirrors the bars by start time and
 * returns OrderflowApp.derived()'s result in a transferable form; Maps are rebuilt here so UI code that
 * reads d.profile.rows / d.va / d.nodes / d.tpo / d.cvd / d.divergences / d.vwap keeps working.
 *
 * Between worker results `current()` re-aligns the last result to the live bar array: it follows the
 * ring-buffer shift, extends CVD/VWAP for bars added since the request and refreshes the live bar's
 * CVD candle and VWAP point (O(new bars)), so the right edge never lags.
 *
 * Falls back to synchronous compute when Workers are unavailable (node/tests, CSP, file:// module
 * worker refusal) or the worker errors / does not answer within `timeoutMs`.
 */
import type { Derived } from '../app';
import { DeltaCandle } from '../core/delta';
import { marketProfile } from '../core/marketProfile';
import { FootprintBar, PriceGrid } from '../core/types';
import { valueArea, volumeNodes, VolumeProfile } from '../core/volumeProfile';
import { VwapPoint } from '../core/institutional';
import {
  addBarToSums,
  computeDerived,
  DerivedConfig,
  DerivedRequest,
  DerivedResponse,
  fromWire,
  packetTransferables,
  serializeBars,
  SessionOf,
  VwapSums,
} from './derivedCompute';

/** The parts of OrderflowApp the client needs (OrderflowApp satisfies this structurally). */
export interface DerivedHost {
  fp?: { bars: FootprintBar[] };
  grid: PriceGrid;
  cfg: { strategy: { vaPct: number; tz: string; sessionStart: string } };
  sessionOf(bar: FootprintBar): string;
  dirty: boolean;
}

export interface DerivedClientOptions {
  /** Never start a worker (tests, debugging). */
  forceSync?: boolean;
  /** No answer within this many ms → give up on the worker and compute synchronously. */
  timeoutMs?: number;
  /** Custom worker (tests inject an in-process fake); default spawns derived.worker.ts. */
  workerFactory?: () => Worker;
}

export interface DerivedClientStats {
  /** Main-thread ms spent building + posting the last request. */
  postMs: number;
  /** Main-thread ms spent rebuilding the last result. */
  decodeMs: number;
  /** Worker-side compute ms of the last result. */
  workerMs: number;
  /** Request → result latency. */
  roundTripMs: number;
  /** Bars shipped in the last request. */
  barsSent: number;
  /** Main-thread ms of the last synchronous compute (sync mode only). */
  syncMs: number;
}

interface Snapshot {
  fp: object;
  starts: Float64Array;
  vwapPrev: VwapSums;
}

/** A gap this long between request() calls means the main thread itself was busy. */
const STALL_MS = 1000;
/** Worker timeouts in a row (each followed by a restart) before computing on the main thread. */
const MAX_TIMEOUTS = 3;

export class DerivedClient {
  /** Last full result as computed (worker or sync), indexed against the bars of its request. */
  latest?: Derived;
  mode: 'worker' | 'sync' = 'sync';
  readonly stats: DerivedClientStats = { postMs: 0, decodeMs: 0, workerMs: 0, roundTripMs: 0, barsSent: 0, syncMs: 0 };

  private worker?: Worker;
  private readonly timeoutMs: number;
  private nextId = 1;
  private inFlight?: { id: number; fp: object; starts: Float64Array; sentAt: number; host: DerivedHost };
  private lastSendAt = -Infinity;
  /** Last request() call: a long gap means the main thread was blocked, not the worker. */
  private lastCheckAt = -Infinity;
  /** Timeouts in a row with no result; the worker is restarted on each, given up on at MAX_TIMEOUTS. */
  private timeouts = 0;
  private factory?: () => Worker;
  private sentTrades = new WeakMap<FootprintBar, number>();
  private sentFp?: object;
  private sentCfgKey = '';
  private needReset = true;
  private snap?: Snapshot;
  private syncCache?: { at: number; bars: number; fp: object };
  private aligned?: { src: Derived; len: number; first: number; lastBar: FootprintBar; lastTrades: number; value: Derived };

  constructor(opts: DerivedClientOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 3000;
    if (opts.forceSync || (!opts.workerFactory && typeof Worker === 'undefined')) return;
    this.factory = opts.workerFactory ?? (() => new Worker(new URL('./derived.worker.ts', import.meta.url), { type: 'module' }));
    if (!this.spawn()) this.toSync();
  }

  private spawn(): boolean {
    try {
      const w = this.factory!();
      w.onmessage = (e: MessageEvent<DerivedResponse>) => this.onResult(e.data);
      w.onerror = () => this.toSync();
      w.onmessageerror = () => this.toSync();
      this.worker = w;
      this.mode = 'worker';
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Schedules a recompute if bars changed and at least `minIntervalMs` passed since the last one.
   * Worker mode: at most one request in flight; the result lands in `latest` and sets `host.dirty`.
   * Sync mode: computes immediately (same cadence/caching as the original derived()).
   */
  request(host: DerivedHost, minIntervalMs = 250): void {
    const fp = host.fp;
    if (!fp) return;
    const bars = fp.bars;
    const now = performance.now();

    if (this.mode === 'sync') {
      const c = this.syncCache;
      if (c && c.fp === fp && now - c.at < minIntervalMs && c.bars === bars.length) return;
      const t0 = performance.now();
      this.latest = computeDerived(bars, host.grid, host.cfg.strategy, (b) => host.sessionOf(b));
      this.stats.syncMs = performance.now() - t0;
      this.syncCache = { at: now, bars: bars.length, fp };
      return;
    }

    // The main thread was blocked since the last call: a reply may be queued behind that block, so the
    // wait restarts instead of counting as a worker timeout (that used to switch analytics to this thread for good).
    const stalled = now - this.lastCheckAt > STALL_MS;
    this.lastCheckAt = now;
    if (this.inFlight) {
      if (stalled) this.inFlight.sentAt = now;
      else if (now - this.inFlight.sentAt > this.timeoutMs) {
        // No answer: restart the worker with a full resend; give up only after MAX_TIMEOUTS in a row.
        this.worker?.terminate();
        this.worker = undefined;
        this.inFlight = undefined;
        this.needReset = true; // the last result stays on screen (aligned to new bars) until the restart answers
        if (++this.timeouts >= MAX_TIMEOUTS || !this.spawn()) {
          this.toSync();
          this.request(host, minIntervalMs);
        }
      }
      return;
    }
    if (now - this.lastSendAt < minIntervalMs) return;

    const cfg: DerivedConfig = { rowSize: host.grid.rowSize, vaPct: host.cfg.strategy.vaPct, tz: host.cfg.strategy.tz, sessionStart: host.cfg.strategy.sessionStart };
    const cfgKey = `${cfg.rowSize}|${cfg.vaPct}|${cfg.tz}|${cfg.sessionStart}`;
    const reset = this.needReset || fp !== this.sentFp || cfgKey !== this.sentCfgKey;
    if (reset) this.sentTrades = new WeakMap();

    const t0 = performance.now();
    const changed: FootprintBar[] = [];
    for (const b of bars) if (this.sentTrades.get(b) !== b.trades) changed.push(b);
    const live = bars[bars.length - 1];
    const sameShape = this.snap && this.snap.fp === fp && this.snap.starts.length === bars.length && (!bars.length || this.snap.starts[0] === bars[0].start);
    if (!reset && changed.length === 0 && sameShape) return; // nothing traded since the last result
    if (live && changed[changed.length - 1] !== live) changed.push(live);
    for (const b of changed) this.sentTrades.set(b, b.trades);

    const packet = serializeBars(bars, changed);
    const starts = packet.starts.slice(); // the original buffer is transferred
    const req: DerivedRequest = { id: this.nextId++, reset, cfg, packet };
    this.inFlight = { id: req.id, fp, starts, sentAt: now, host };
    this.lastSendAt = now;
    this.sentFp = fp;
    this.sentCfgKey = cfgKey;
    this.needReset = false;
    this.worker!.postMessage(req, packetTransferables(packet));
    this.stats.postMs = performance.now() - t0;
    this.stats.barsSent = changed.length;
  }

  /** Last result aligned to the host's current bars (undefined → caller should compute synchronously). */
  current(host: DerivedHost): Derived | undefined {
    const fp = host.fp;
    if (!fp || !this.latest) return undefined;
    if (this.mode === 'sync') return this.syncCache?.fp === fp ? this.latest : undefined;
    const snap = this.snap;
    if (!snap || snap.fp !== fp) return undefined;
    const bars = fp.bars;
    const lastBar = bars[bars.length - 1];
    const a = this.aligned;
    if (a && a.src === this.latest && a.len === bars.length && a.first === (bars[0]?.start ?? NaN) && a.lastBar === lastBar && a.lastTrades === lastBar?.trades) return a.value;
    const value = alignDerived(this.latest, snap.starts, snap.vwapPrev, bars, host.grid, (b) => host.sessionOf(b), host.cfg.strategy.vaPct);
    if (value) this.aligned = { src: this.latest, len: bars.length, first: bars[0]?.start ?? NaN, lastBar, lastTrades: lastBar?.trades ?? 0, value };
    return value;
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = undefined;
  }

  private onResult(res: DerivedResponse): void {
    const f = this.inFlight;
    if (!f || res.id !== f.id) return;
    this.inFlight = undefined;
    this.timeouts = 0;
    if (!res.ok) {
      this.needReset = true; // worker mirror out of sync → full resend next time
      return;
    }
    const t0 = performance.now();
    this.latest = fromWire(res.wire);
    this.snap = { fp: f.fp, starts: f.starts, vwapPrev: res.vwapPrev };
    this.stats.decodeMs = performance.now() - t0;
    this.stats.workerMs = res.computeMs;
    this.stats.roundTripMs = performance.now() - f.sentAt;
    f.host.dirty = true;
  }

  private toSync(): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.inFlight = undefined;
    this.snap = undefined;
    this.latest = undefined;
    this.syncCache = undefined;
    this.mode = 'sync';
  }
}

/**
 * Re-indexes a Derived computed for bars `snapStarts` onto the current `bars`:
 *  - ring-buffer shift (bars dropped at the front): CVD rebased to 0 at the new first bar, indices shifted;
 *  - bars appended since: CVD candles and VWAP points computed here, exactly as the full path would
 *    (using `vwapPrev` = running sums through the snapshot's second-to-last bar);
 *  - the snapshot's last bar (usually the live bar) is recomputed from its current contents;
 *  - a session that started after the snapshot gets its profile / VA / nodes / TPO from its few bars.
 * Returns undefined when the arrays cannot be aligned (caller falls back to a synchronous compute).
 * Exact when no shift happened; after a shift, VWAP of the oldest (partial) session and edge pivots
 * may differ slightly until the next worker result.
 */
export function alignDerived(
  d: Derived,
  snapStarts: Float64Array,
  vwapPrev: VwapSums,
  bars: FootprintBar[],
  grid: PriceGrid,
  sessionOf: SessionOf,
  vaPct: number,
): Derived | undefined {
  const N = snapStarts.length;
  const M = bars.length;
  if (N === 0 || M === 0) return N === M ? d : undefined;
  let shift = -1;
  for (let s = 0; s < N; s++)
    if (snapStarts[s] === bars[0].start) {
      shift = s;
      break;
    }
  if (shift < 0) return undefined;
  const overlap = N - shift;
  if (overlap < 1 || overlap > M || bars[overlap - 1].start !== snapStarts[N - 1]) return undefined;
  const L = overlap - 1; // current index of the snapshot's last bar

  // CVD
  const base = shift > 0 ? d.cvd[shift].open : 0;
  const cvd: DeltaCandle[] = new Array(M);
  for (let i = 0; i < L; i++) {
    const c = d.cvd[i + shift];
    cvd[i] = base === 0 ? c : { open: c.open - base, high: c.high - base, low: c.low - base, close: c.close - base };
  }
  let cum = L > 0 ? cvd[L - 1].close : 0;
  for (let i = L; i < M; i++) {
    const b = bars[i];
    cvd[i] = { open: cum, high: cum + b.maxDelta, low: cum + b.minDelta, close: cum + b.delta };
    cum += b.delta;
  }

  // VWAP
  const vwap: Array<VwapPoint | undefined> = new Array(M);
  for (let i = 0; i < L; i++) vwap[i] = d.vwap[i + shift];
  if (shift > 0 && vwap[0] && !vwap[0].reset) vwap[0] = { ...vwap[0], reset: true };
  const sums: VwapSums = { ...vwapPrev };
  for (let i = L; i < M; i++) {
    const reset = i === 0 || sessionOf(bars[i]) !== sessionOf(bars[i - 1]);
    if (reset) sums.pv = sums.p2v = sums.v = 0;
    addBarToSums(sums, bars[i], grid);
    if (sums.v <= 0) {
      vwap[i] = undefined;
      continue;
    }
    const w = sums.pv / sums.v;
    vwap[i] = { vwap: w, sd: Math.sqrt(Math.max(0, sums.p2v / sums.v - w * w)), reset };
  }

  const divergences =
    shift === 0
      ? d.divergences
      : d.divergences.filter((v) => v.from - shift >= 0).map((v) => ({ ...v, from: v.from - shift, to: v.to - shift, confirmedAt: v.confirmedAt - shift }));

  // A new session began after the snapshot: its profile is built from the few new bars only.
  const lastKey = sessionOf(bars[M - 1]);
  if (lastKey !== sessionOf(bars[L])) {
    let s = M - 1;
    while (s > L + 1 && sessionOf(bars[s - 1]) === lastKey) s--;
    const sessionBars = bars.slice(s);
    const profile = VolumeProfile.fromBars(sessionBars);
    return {
      sessionStartIdx: s,
      profile,
      va: valueArea(profile, vaPct),
      nodes: volumeNodes(profile, { smoothing: Math.max(2, Math.round(profile.rows.size / 40)), minProminence: 0.3 }),
      tpo: marketProfile(sessionBars, grid),
      cvd,
      divergences,
      vwap,
    };
  }
  return { ...d, sessionStartIdx: Math.max(0, d.sessionStartIdx - shift), cvd, divergences, vwap };
}
