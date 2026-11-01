/**
 * HVN Profile — pure computation (no DOM).
 *
 * Splits chart history into periods (1m … Week), builds a volume profile per period from footprint
 * bars, finds high-volume-node clusters on a smoothed copy of the profile, and turns each cluster into
 * a zone that extends forward from the end of its period until price trades back into it.
 *
 * Algorithm (per closed period):
 *  1. Dense profile: raw volume per grid row between the period's lowest and highest traded row.
 *  2. Smoothing: a 3-tap moving average (edges average the available neighbours), repeated N passes.
 *  3. Threshold: rows whose smoothed volume ≥ thresholdPct % of the period's smoothed maximum qualify.
 *  4. Runs of adjacent qualifying rows are split at internal valleys whose depth below the smaller of the
 *     two neighbouring peaks is ≥ (100 − sensitivity) % (sensitivity 0 = never split, 100 = split on any dip).
 *  5. Clusters separated by 1 … gapRows non-qualifying rows are merged (split siblings, gap 0, are not).
 *  6. Clusters narrower than minClusterRows are dropped.
 *  7. Each cluster → zone [loRow, hiRow] + POC row (highest RAW volume inside the cluster).
 *
 * Zones are created only when their period closes (a bar of a later period exists): no look-ahead.
 * Touch: the first bar k bars after the period end with k > graceBars whose [low, high] rows intersect
 * the zone closes it at that bar. The forming bar is checked too, so live touches fire intrabar; since a
 * bar's range only grows, an incremental run gives the same touch bar as a full rebuild.
 */
import { localTime, SessionConfig, sessionKey } from '../core/session';
import type { FootprintBar, PriceGrid } from '../core/types';

export type HvnTimeframe = '1m' | '5m' | '15m' | '30m' | '1h' | '4h' | 'session' | 'day' | 'week';
export const HVN_TIMEFRAMES: HvnTimeframe[] = ['1m', '5m', '15m', '30m', '1h', '4h', 'session', 'day', 'week'];

const FIXED_MS: Partial<Record<HvnTimeframe, number>> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
};

/** Dense profiles wider than this many rows are drawn but not scanned for HVNs (protects tiny row sizes). */
export const MAX_DETECT_ROWS = 50_000;

export interface HvnDetectParams {
  /** Rows qualify when smoothed volume ≥ this % of the period's smoothed max. */
  thresholdPct: number;
  /** 0 … 100: higher splits clusters on shallower internal valleys. */
  sensitivity: number;
  /** Minimum cluster height in rows. */
  minClusterRows: number;
  /** Clusters separated by ≤ this many non-qualifying rows are merged. */
  gapRows: number;
  /** Number of 3-tap moving-average passes. */
  smoothPasses: number;
}

export interface HvnParams extends HvnDetectParams {
  timeframe: HvnTimeframe;
  /** Touches within this many bars after the period end are ignored. */
  graceBars: number;
  /** Only the most recent N bars are processed. */
  maxBarsBack: number;
}

export const DEFAULT_HVN_PARAMS: HvnParams = {
  timeframe: '30m',
  thresholdPct: 70,
  sensitivity: 50,
  minClusterRows: 2,
  gapRows: 1,
  smoothPasses: 2,
  graceBars: 2,
  maxBarsBack: 3000,
};

// ── Period bucketing ─────────────────────────────────────────────────────────

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Monday (YYYY-MM-DD) of the ISO week containing a YYYY-MM-DD date. */
export function mondayOf(date: string): string {
  const dow = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7; // Mon = 0
  return addDays(date, -dow);
}

/**
 * Period id of a timestamp. Fixed periods are aligned to the Unix epoch (UTC); Session uses the app's
 * trade-date rule (tz + session start); Day is the local calendar date in the session tz; Week is the
 * Monday of the session's trade date (so a Sunday-evening CME open belongs to the coming week).
 */
export function periodKey(ts: number, tf: HvnTimeframe, session: SessionConfig): string {
  const ms = FIXED_MS[tf];
  if (ms) return `${tf}:${Math.floor(ts / ms)}`;
  if (tf === 'session') return `S:${sessionKey(ts, session)}`;
  if (tf === 'day') return `D:${localTime(ts, session.tz).date}`;
  return `W:${mondayOf(sessionKey(ts, session))}`;
}

// ── Profile + detection ──────────────────────────────────────────────────────

export interface DenseProfile {
  minRow: number;
  /** Raw volume per row, index = row − minRow. */
  vols: Float64Array;
  maxVol: number;
  pocRow: number;
  total: number;
  approx: boolean;
}

export function buildProfile(bars: readonly FootprintBar[]): DenseProfile | undefined {
  let lo = Infinity;
  let hi = -Infinity;
  let approx = false;
  for (const b of bars) {
    if (b.approx) approx = true;
    for (const r of b.levels.keys()) {
      if (r < lo) lo = r;
      if (r > hi) hi = r;
    }
  }
  if (!Number.isFinite(lo)) return undefined;
  const vols = new Float64Array(hi - lo + 1);
  for (const b of bars) for (const [r, lv] of b.levels) vols[r - lo] += lv.bid + lv.ask;
  let maxVol = 0;
  let poc = 0;
  let total = 0;
  for (let i = 0; i < vols.length; i++) {
    total += vols[i];
    if (vols[i] > maxVol) {
      maxVol = vols[i];
      poc = i;
    }
  }
  return { minRow: lo, vols, maxVol, pocRow: lo + poc, total, approx };
}

/** 3-tap moving average repeated `passes` times; edge rows average their available neighbours. */
export function smoothProfile(vols: ArrayLike<number>, passes: number): Float64Array {
  let cur = Float64Array.from(vols);
  const n = cur.length;
  for (let p = 0; p < passes && n > 1; p++) {
    const next = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let s = cur[i];
      let c = 1;
      if (i > 0) {
        s += cur[i - 1];
        c++;
      }
      if (i < n - 1) {
        s += cur[i + 1];
        c++;
      }
      next[i] = s / c;
    }
    cur = next;
  }
  return cur;
}

/** Cluster in profile-index space (0 = lowest row), inclusive. */
export interface HvnCluster {
  lo: number;
  hi: number;
  /** Index of the highest raw volume inside [lo, hi]. */
  poc: number;
  volume: number;
}

/** Splits [a, b] at valleys whose depth below the smaller neighbouring peak ≥ (100 − sensitivity) %. */
function splitRun(s: Float64Array, a: number, b: number, sensitivity: number): Array<[number, number]> {
  const depth = (100 - Math.max(0, Math.min(100, sensitivity))) / 100;
  const out: Array<[number, number]> = [];
  let segStart = a;
  for (let i = a + 1; i < b; i++) {
    if (!(s[i] < s[i - 1] && s[i] <= s[i + 1])) continue;
    let peakL = 0;
    for (let k = segStart; k < i; k++) peakL = Math.max(peakL, s[k]);
    let peakR = 0;
    for (let k = i + 1; k <= b; k++) peakR = Math.max(peakR, s[k]);
    const ref = Math.min(peakL, peakR);
    if (ref > 0 && 1 - s[i] / ref >= depth && depth < 1) {
      out.push([segStart, i - 1]);
      segStart = i;
    }
  }
  out.push([segStart, b]);
  return out;
}

export function detectHvn(raw: ArrayLike<number>, p: HvnDetectParams): HvnCluster[] {
  const n = raw.length;
  if (!n || n > MAX_DETECT_ROWS) return [];
  const s = smoothProfile(raw, Math.max(0, Math.floor(p.smoothPasses)));
  let max = 0;
  for (let i = 0; i < n; i++) if (s[i] > max) max = s[i];
  if (!(max > 0)) return [];
  const thr = (Math.max(0, Math.min(100, p.thresholdPct)) / 100) * max;
  const q = (i: number) => s[i] > 0 && s[i] >= thr;

  // 1. Runs of qualifying rows, each split at deep valleys.
  let parts: Array<[number, number]> = [];
  for (let i = 0; i < n; ) {
    if (!q(i)) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && q(j + 1)) j++;
    parts.push(...splitRun(s, i, j, p.sensitivity));
    i = j + 1;
  }
  // 2. Merge across small gaps of non-qualifying rows (gap 0 = split siblings stay apart).
  const gapTol = Math.max(0, Math.floor(p.gapRows));
  const merged: Array<[number, number]> = [];
  for (const part of parts) {
    const prev = merged[merged.length - 1];
    const gap = prev ? part[0] - prev[1] - 1 : -1;
    if (prev && gap >= 1 && gap <= gapTol) prev[1] = part[1];
    else merged.push([part[0], part[1]]);
  }
  parts = merged;
  // 3. Minimum size, POC on raw volume.
  const minRows = Math.max(1, Math.floor(p.minClusterRows));
  const out: HvnCluster[] = [];
  for (const [lo, hi] of parts) {
    if (hi - lo + 1 < minRows) continue;
    let poc = lo;
    let vol = 0;
    for (let i = lo; i <= hi; i++) {
      vol += raw[i];
      if (raw[i] > raw[poc]) poc = i;
    }
    out.push({ lo, hi, poc, volume: vol });
  }
  return out;
}

// ── Incremental engine ───────────────────────────────────────────────────────

export interface HvnZone {
  id: string;
  loRow: number;
  hiRow: number;
  pocRow: number;
  volume: number;
  approx: boolean;
  /** Engine bar index / time of the period's last bar. */
  endIdx: number;
  /** Period end (last bar start + bar duration): the zone starts here. */
  endTs: number;
  touchIdx?: number;
  /** Start time of the touching bar. */
  touchTs?: number;
}

export interface HvnPeriod {
  key: string;
  startTs: number;
  /** Last bar start + bar duration. */
  endTs: number;
  firstIdx: number;
  lastIdx: number;
  bars: number;
  profile?: DenseProfile;
  zones: HvnZone[];
}

export interface HvnTouch {
  zone: HvnZone;
  period: HvnPeriod;
  bar: FootprintBar;
}

export interface HvnEngineOptions {
  grid: PriceGrid;
  /** Chart bar duration, ms. */
  barMs: number;
  session: SessionConfig;
  params: HvnParams;
}

interface Building {
  key: string;
  firstIdx: number;
  bars: FootprintBar[];
}

/**
 * Feed it the footprint bar array (last bar = forming) as often as you like; it only processes bars
 * newer than the last call plus the (possibly grown) forming bar. Closed periods are immutable.
 */
export class HvnEngine {
  periods: HvnPeriod[] = [];
  private open: HvnZone[] = [];
  private cur?: Building;
  /** Engine index of the forming bar seen last (-1 = none). */
  private idx = -1;
  private lastStart = -Infinity;
  private liveCache?: { sig: string; period: HvnPeriod };
  private readonly keyCache = new Map<number, string>();
  private owner = new WeakMap<HvnZone, HvnPeriod>();

  constructor(public opts: HvnEngineOptions) {}

  reset(opts?: Partial<HvnEngineOptions>): void {
    if (opts) this.opts = { ...this.opts, ...opts };
    this.periods = [];
    this.open = [];
    this.cur = undefined;
    this.idx = -1;
    this.lastStart = -Infinity;
    this.liveCache = undefined;
    this.keyCache.clear();
    this.owner = new WeakMap();
  }

  rebuild(bars: readonly FootprintBar[]): HvnTouch[] {
    this.reset();
    return this.update(bars);
  }

  private key(ts: number): string {
    let k = this.keyCache.get(ts);
    if (k === undefined) {
      k = periodKey(ts, this.opts.params.timeframe, this.opts.session);
      if (this.keyCache.size > 20_000) this.keyCache.clear();
      this.keyCache.set(ts, k);
    }
    return k;
  }

  /** Processes new bars; returns the zones touched during this call. */
  update(bars: readonly FootprintBar[]): HvnTouch[] {
    const n = bars.length;
    const touches: HvnTouch[] = [];
    if (!n) return touches;
    const from = Math.max(0, n - Math.max(1, Math.floor(this.opts.params.maxBarsBack)));
    const windowStart = bars[from].start;

    // First index with start ≥ lastStart (the previously forming bar, possibly grown).
    let i = from;
    if (this.idx >= 0) {
      let a = from;
      let b = n;
      while (a < b) {
        const m = (a + b) >> 1;
        if (bars[m].start < this.lastStart) a = m + 1;
        else b = m;
      }
      i = a;
      if (i < n && bars[i].start === this.lastStart) {
        // Same forming bar: refresh the reference and re-check touches on its final/grown range.
        if (this.cur) this.cur.bars[this.cur.bars.length - 1] = bars[i];
        this.checkTouches(bars[i], this.idx, touches);
        i++;
      }
    } else if (from > 0 && this.key(bars[from - 1].start) === this.key(bars[from].start)) {
      // Window cuts a period in half: skip its bars (they still count for nothing, as no zones exist yet).
      const k = this.key(bars[from].start);
      while (i < n && this.key(bars[i].start) === k) i++;
      if (i >= n) return touches;
    }

    for (; i < n; i++) {
      const bar = bars[i];
      const k = this.key(bar.start);
      this.idx++;
      if (!this.cur || this.cur.key !== k) {
        if (this.cur) this.finalize(this.cur);
        this.cur = { key: k, firstIdx: this.idx, bars: [] };
      }
      this.cur.bars.push(bar);
      this.lastStart = bar.start;
      this.checkTouches(bar, this.idx, touches);
    }

    // Bound memory to the bar window.
    if (this.periods.length && this.periods[0].startTs < windowStart) {
      const keep = this.periods.filter((p) => p.startTs >= windowStart);
      const dropped = new Set(this.periods.filter((p) => p.startTs < windowStart).flatMap((p) => p.zones));
      this.periods = keep;
      this.open = this.open.filter((z) => !dropped.has(z));
    }
    this.liveCache = undefined;
    return touches;
  }

  private finalize(b: Building): void {
    const { barMs, params } = this.opts;
    const last = b.bars[b.bars.length - 1];
    const profile = buildProfile(b.bars);
    const endIdx = b.firstIdx + b.bars.length - 1;
    const endTs = last.start + barMs;
    const period: HvnPeriod = { key: b.key, startTs: b.bars[0].start, endTs, firstIdx: b.firstIdx, lastIdx: endIdx, bars: b.bars.length, profile, zones: [] };
    if (profile) {
      for (const c of detectHvn(profile.vols, params)) {
        const z: HvnZone = {
          id: `${b.key}#${c.lo + profile.minRow}`,
          loRow: c.lo + profile.minRow,
          hiRow: c.hi + profile.minRow,
          pocRow: c.poc + profile.minRow,
          volume: c.volume,
          approx: profile.approx,
          endIdx,
          endTs,
        };
        period.zones.push(z);
        this.open.push(z);
        this.owner.set(z, period);
      }
    }
    this.periods.push(period);
  }

  private checkTouches(bar: FootprintBar, idx: number, out: HvnTouch[]): void {
    if (!this.open.length) return;
    const { grid, params } = this.opts;
    const lo = grid.row(bar.low);
    const hi = grid.row(bar.high);
    const grace = Math.max(0, Math.floor(params.graceBars));
    let w = 0;
    for (let r = 0; r < this.open.length; r++) {
      const z = this.open[r];
      if (idx - z.endIdx > grace && hi >= z.loRow && lo <= z.hiRow) {
        z.touchIdx = idx;
        z.touchTs = bar.start;
        const period = this.owner.get(z);
        if (period) out.push({ zone: z, period, bar });
        continue;
      }
      this.open[w++] = z;
    }
    this.open.length = w;
  }

  /** Profile of the still-forming period (no zones: it is not closed yet). Cached until the next update. */
  live(): HvnPeriod | undefined {
    const c = this.cur;
    if (!c || !c.bars.length) return undefined;
    const last = c.bars[c.bars.length - 1];
    const sig = `${c.key}|${c.bars.length}|${last.volume}`;
    if (this.liveCache?.sig === sig) return this.liveCache.period;
    const period: HvnPeriod = {
      key: c.key,
      startTs: c.bars[0].start,
      endTs: last.start + this.opts.barMs,
      firstIdx: c.firstIdx,
      lastIdx: c.firstIdx + c.bars.length - 1,
      bars: c.bars.length,
      profile: buildProfile(c.bars),
      zones: [],
    };
    this.liveCache = { sig, period };
    return period;
  }

  /** Untouched zones (for status / tests). */
  openZones(): readonly HvnZone[] {
    return this.open;
  }
}
