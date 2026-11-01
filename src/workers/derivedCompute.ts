/**
 * Pure, DOM-free analytics core shared by the Web Worker, the synchronous fallback and the tests.
 * `computeDerived` mirrors OrderflowApp.derived() exactly (same functions, same argument order, same
 * Map insertion order), so results are bit-identical to the synchronous path.
 *
 * Wire formats:
 *  - BarsPacket: changed FootprintBars flattened into typed arrays (meta / offsets / rows / bid / ask)
 *    plus the ordered list of all bar starts, so the worker can mirror the ring buffer by bar start.
 *  - DerivedWire: Derived with Maps and per-bar series flattened into transferable typed arrays.
 */
import type { Derived } from '../app';
import { cumulativeDelta, DeltaCandle, deltaDivergences, Divergence } from '../core/delta';
import { marketProfile, MarketProfile } from '../core/marketProfile';
import { sessionKey } from '../core/session';
import { FootprintBar, LevelVolume, PriceGrid } from '../core/types';
import { valueArea, ValueArea, VolumeNode, volumeNodes, VolumeProfile } from '../core/volumeProfile';
import { vwapSeries, VwapPoint } from '../core/institutional';

export interface DerivedConfig {
  rowSize: number;
  vaPct: number;
  tz: string;
  sessionStart: string;
}

export type SessionOf = (bar: FootprintBar) => string;

/** Session-key lookup with a per-bar-start cache (same caching as OrderflowApp.sessionOf). */
export function makeSessionOf(cfg: Pick<DerivedConfig, 'tz' | 'sessionStart'>, cache = new Map<number, string>()): SessionOf {
  return (bar) => {
    let k = cache.get(bar.start);
    if (!k) {
      k = sessionKey(bar.start, { tz: cfg.tz, sessionStart: cfg.sessionStart });
      cache.set(bar.start, k);
    }
    return k;
  };
}

/** Exact replica of OrderflowApp.derived()'s body. */
export function computeDerived(bars: FootprintBar[], grid: PriceGrid, cfg: Pick<DerivedConfig, 'vaPct'>, sessionOf: SessionOf): Derived {
  let sessionStartIdx = bars.length - 1;
  if (bars.length) {
    const key = sessionOf(bars[bars.length - 1]);
    while (sessionStartIdx > 0 && sessionOf(bars[sessionStartIdx - 1]) === key) sessionStartIdx--;
  }
  const sessionBars = bars.slice(Math.max(0, sessionStartIdx));
  const profile = VolumeProfile.fromBars(sessionBars);
  const cvd = cumulativeDelta(bars);
  return {
    sessionStartIdx: Math.max(0, sessionStartIdx),
    profile,
    va: valueArea(profile, cfg.vaPct),
    nodes: volumeNodes(profile, { smoothing: Math.max(2, Math.round(profile.rows.size / 40)), minProminence: 0.3 }),
    tpo: marketProfile(sessionBars, grid),
    cvd,
    divergences: deltaDivergences(bars, cvd, 3),
    vwap: vwapSeries(bars, grid, (i) => sessionOf(bars[i]) !== sessionOf(bars[i - 1])),
  };
}

// ── VWAP running state (lets the main thread extend the series for bars added since the request) ──

export interface VwapSums {
  pv: number;
  p2v: number;
  v: number;
}

/** Running VWAP sums after bar `upTo` (inclusive), accumulated from the last reset at or before it. */
export function vwapSumsThrough(bars: FootprintBar[], grid: PriceGrid, sessionOf: SessionOf, upTo: number): VwapSums {
  const s: VwapSums = { pv: 0, p2v: 0, v: 0 };
  if (upTo < 0) return s;
  let r = upTo;
  while (r > 0 && sessionOf(bars[r]) === sessionOf(bars[r - 1])) r--;
  for (let i = r; i <= upTo; i++) addBarToSums(s, bars[i], grid);
  return s;
}

export function addBarToSums(s: VwapSums, bar: FootprintBar, grid: PriceGrid): void {
  // Same per-level accumulation order as vwapSeries → identical floating-point results.
  for (const [row, l] of bar.levels) {
    const p = grid.price(row);
    const vol = l.bid + l.ask;
    s.pv += p * vol;
    s.p2v += p * p * vol;
    s.v += vol;
  }
}

// ── Bars → flat typed arrays ──────────────────────────────────────────────────

/** Per-bar scalar fields, in this order, META_W numbers per bar. */
export const META_W = 10;

export interface BarsPacket {
  /** Start time of every bar currently held, in order (index alignment + pruning). */
  starts: Float64Array;
  /** Changed bars: META_W numbers each (start, open, high, low, close, volume, delta, maxDelta, minDelta, trades). */
  meta: Float64Array;
  /** Changed bar k owns levels [offsets[k], offsets[k+1]). Length = changed + 1. */
  offsets: Int32Array;
  rows: Int32Array;
  bid: Float64Array;
  ask: Float64Array;
}

export function serializeBars(all: FootprintBar[], changed: FootprintBar[]): BarsPacket {
  const starts = new Float64Array(all.length);
  for (let i = 0; i < all.length; i++) starts[i] = all[i].start;
  let nLevels = 0;
  for (const b of changed) nLevels += b.levels.size;
  const meta = new Float64Array(changed.length * META_W);
  const offsets = new Int32Array(changed.length + 1);
  const rows = new Int32Array(nLevels);
  const bid = new Float64Array(nLevels);
  const ask = new Float64Array(nLevels);
  let o = 0;
  changed.forEach((b, k) => {
    const m = k * META_W;
    meta[m] = b.start;
    meta[m + 1] = b.open;
    meta[m + 2] = b.high;
    meta[m + 3] = b.low;
    meta[m + 4] = b.close;
    meta[m + 5] = b.volume;
    meta[m + 6] = b.delta;
    meta[m + 7] = b.maxDelta;
    meta[m + 8] = b.minDelta;
    meta[m + 9] = b.trades;
    offsets[k] = o;
    for (const [row, l] of b.levels) {
      rows[o] = row;
      bid[o] = l.bid;
      ask[o] = l.ask;
      o++;
    }
  });
  offsets[changed.length] = o;
  return { starts, meta, offsets, rows, bid, ask };
}

export function deserializeBars(p: BarsPacket): FootprintBar[] {
  const n = p.offsets.length - 1;
  const out: FootprintBar[] = new Array(n);
  for (let k = 0; k < n; k++) {
    const m = k * META_W;
    const levels = new Map<number, LevelVolume>();
    for (let j = p.offsets[k]; j < p.offsets[k + 1]; j++) levels.set(p.rows[j], { bid: p.bid[j], ask: p.ask[j] });
    out[k] = {
      start: p.meta[m],
      open: p.meta[m + 1],
      high: p.meta[m + 2],
      low: p.meta[m + 3],
      close: p.meta[m + 4],
      volume: p.meta[m + 5],
      delta: p.meta[m + 6],
      maxDelta: p.meta[m + 7],
      minDelta: p.meta[m + 8],
      trades: p.meta[m + 9],
      levels,
    };
  }
  return out;
}

export function packetTransferables(p: BarsPacket): ArrayBuffer[] {
  return [p.starts, p.meta, p.offsets, p.rows, p.bid, p.ask].map((a) => a.buffer as ArrayBuffer);
}

/**
 * Bar mirror keyed by bar start (lives in the worker). `apply` upserts changed bars, prunes bars no
 * longer held by the main thread and returns the bar array in the main thread's order.
 */
export class BarStore {
  private readonly byStart = new Map<number, FootprintBar>();

  get size(): number {
    return this.byStart.size;
  }

  clear(): void {
    this.byStart.clear();
  }

  apply(p: BarsPacket): FootprintBar[] {
    for (const b of deserializeBars(p)) this.byStart.set(b.start, b);
    const bars: FootprintBar[] = new Array(p.starts.length);
    for (let i = 0; i < p.starts.length; i++) {
      const b = this.byStart.get(p.starts[i]);
      if (!b) throw new Error(`bar ${p.starts[i]} missing from worker store (resync needed)`);
      bars[i] = b;
    }
    if (this.byStart.size > bars.length) {
      const keep = new Set(p.starts);
      for (const k of this.byStart.keys()) if (!keep.has(k)) this.byStart.delete(k);
    }
    return bars;
  }
}

// ── Derived → wire → Derived ──────────────────────────────────────────────────

export interface DerivedWire {
  sessionStartIdx: number;
  profileTotal: number;
  /** profile.rows in Map insertion order. */
  profRows: Int32Array;
  profBid: Float64Array;
  profAsk: Float64Array;
  va?: ValueArea;
  nodes: VolumeNode[];
  tpo?: Omit<MarketProfile, 'tpos'> & { rows: Int32Array; letters: string[] };
  /** 4 per bar: open, high, low, close. */
  cvd: Float64Array;
  divergences: Divergence[];
  /** 2 per bar: vwap, sd. */
  vwap: Float64Array;
  /** Per bar: bit0 = defined, bit1 = reset. */
  vwapFlags: Uint8Array;
}

export function toWire(d: Derived): DerivedWire {
  const n = d.profile.rows.size;
  const profRows = new Int32Array(n);
  const profBid = new Float64Array(n);
  const profAsk = new Float64Array(n);
  let i = 0;
  for (const [row, l] of d.profile.rows) {
    profRows[i] = row;
    profBid[i] = l.bid;
    profAsk[i] = l.ask;
    i++;
  }
  const cvd = new Float64Array(d.cvd.length * 4);
  d.cvd.forEach((c, k) => {
    cvd[k * 4] = c.open;
    cvd[k * 4 + 1] = c.high;
    cvd[k * 4 + 2] = c.low;
    cvd[k * 4 + 3] = c.close;
  });
  const vwap = new Float64Array(d.vwap.length * 2);
  const vwapFlags = new Uint8Array(d.vwap.length);
  d.vwap.forEach((v, k) => {
    if (!v) return;
    vwap[k * 2] = v.vwap;
    vwap[k * 2 + 1] = v.sd;
    vwapFlags[k] = 1 | (v.reset ? 2 : 0);
  });
  let tpo: DerivedWire['tpo'];
  if (d.tpo) {
    const { tpos, ...rest } = d.tpo;
    const rows = new Int32Array(tpos.size);
    const letters: string[] = new Array(tpos.size);
    let j = 0;
    for (const [r, s] of tpos) {
      rows[j] = r;
      letters[j++] = s;
    }
    tpo = { ...rest, rows, letters };
  }
  return {
    sessionStartIdx: d.sessionStartIdx,
    profileTotal: d.profile.total,
    profRows,
    profBid,
    profAsk,
    va: d.va,
    nodes: d.nodes,
    tpo,
    cvd,
    divergences: d.divergences,
    vwap,
    vwapFlags,
  };
}

export function wireTransferables(w: DerivedWire): ArrayBuffer[] {
  const out = [w.profRows, w.profBid, w.profAsk, w.cvd, w.vwap, w.vwapFlags].map((a) => a.buffer as ArrayBuffer);
  if (w.tpo) out.push(w.tpo.rows.buffer as ArrayBuffer);
  return out;
}

export function fromWire(w: DerivedWire): Derived {
  const profile = new VolumeProfile();
  for (let i = 0; i < w.profRows.length; i++) profile.rows.set(w.profRows[i], { bid: w.profBid[i], ask: w.profAsk[i] });
  profile.total = w.profileTotal;
  const nBars = w.cvd.length / 4;
  const cvd: DeltaCandle[] = new Array(nBars);
  for (let k = 0; k < nBars; k++) cvd[k] = { open: w.cvd[k * 4], high: w.cvd[k * 4 + 1], low: w.cvd[k * 4 + 2], close: w.cvd[k * 4 + 3] };
  const vwap: Array<VwapPoint | undefined> = new Array(w.vwapFlags.length);
  for (let k = 0; k < w.vwapFlags.length; k++) {
    const f = w.vwapFlags[k];
    vwap[k] = f & 1 ? { vwap: w.vwap[k * 2], sd: w.vwap[k * 2 + 1], reset: (f & 2) !== 0 } : undefined;
  }
  let tpo: MarketProfile | undefined;
  if (w.tpo) {
    const { rows, letters, ...rest } = w.tpo;
    const tpos = new Map<number, string>();
    for (let j = 0; j < rows.length; j++) tpos.set(rows[j], letters[j]);
    tpo = { ...rest, tpos };
  }
  return { sessionStartIdx: w.sessionStartIdx, profile, va: w.va, nodes: w.nodes, tpo, cvd, divergences: w.divergences, vwap };
}

// ── Worker protocol ───────────────────────────────────────────────────────────

export interface DerivedRequest {
  id: number;
  /** Drop the worker's bar mirror and session cache before applying the packet. */
  reset: boolean;
  cfg: DerivedConfig;
  packet: BarsPacket;
}

export type DerivedResponse =
  | {
      id: number;
      ok: true;
      wire: DerivedWire;
      /** VWAP running sums through the second-to-last bar (for main-thread tail extension). */
      vwapPrev: VwapSums;
      computeMs: number;
    }
  | { id: number; ok: false; error: string };

/** Worker-side request handler (pure; the worker file only wires it to postMessage). */
export class DerivedEngine {
  private readonly store = new BarStore();
  private sessionCache = new Map<number, string>();
  private cfgKey = '';

  handle(req: DerivedRequest): DerivedResponse {
    const t0 = performance.now();
    try {
      const key = `${req.cfg.rowSize}|${req.cfg.tz}|${req.cfg.sessionStart}`;
      if (req.reset || key !== this.cfgKey) {
        this.store.clear();
        this.sessionCache = new Map();
        this.cfgKey = key;
      }
      const bars = this.store.apply(req.packet);
      const grid = new PriceGrid(req.cfg.rowSize);
      const sessionOf = makeSessionOf(req.cfg, this.sessionCache);
      const d = computeDerived(bars, grid, req.cfg, sessionOf);
      const vwapPrev = vwapSumsThrough(bars, grid, sessionOf, bars.length - 2);
      return { id: req.id, ok: true, wire: toWire(d), vwapPrev, computeMs: performance.now() - t0 };
    } catch (e) {
      this.store.clear();
      this.cfgKey = '';
      return { id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}
