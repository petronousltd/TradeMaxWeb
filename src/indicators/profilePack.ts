/**
 * Profile & VWAP pack — pure computations on FootprintBar[] (no DOM).
 *
 * Original implementation written from public functional descriptions only (no vendor code, names or text):
 *  - Session volume / TPO profiles per session (RTH, ETH, Asia, London, NY, daily, weekly, custom window) with
 *    POC / VAH / VAL, value-area %, developing VPOC + TPOC, naked POCs (extended until touched), delta zones and
 *    profile-shape recognition (P, b, D, B, trend);
 *  - Swing profiles: zigzag swings (ATR / percent / fractal), a volume profile + anchored VWAP per swing leg,
 *    HVN / LVN per leg and break-of-structure context (volume-supported vs thin breakout);
 *  - VWAP Plus: session or fixed-anchor VWAP with ±σ bands, first-touch markers, crosses, slope-based trend state;
 *  - Higher-timeframe candles with a per-candle profile/POC (forming candle flagged, no look-ahead).
 *
 * Bars without per-price levels spread their volume evenly over [low, high]. Bars flagged `approx` (history
 * backfill) mark every profile they contribute to as approximate.
 * Times are IANA-zone wall-clock via Intl (DST safe), see core/session.ts and marketplaceSuite time helpers.
 */
import { parseHHMM, SessionConfig } from '../core/session';
import type { FootprintBar } from '../core/types';
import { VolumeProfile, volumeNodes } from '../core/volumeProfile';
import { addDays, dayKey, pivots, weekKey, windowOf, zonedTs } from './marketplaceSuite';
import { maxOf } from '../core/arrayStats';

export const fix = (v: number) => Number(v.toFixed(10));

// ───────────────────────────────────────── Profile builder ─────────────────────────────────────────

/** Dense profile. Index i ↔ grouped row (lo + i); a grouped row spans `group` footprint rows. */
export interface Profile {
  lo: number;
  group: number;
  rowSize: number;
  vol: number[];
  delta: number[];
  /** TPO count per row (number of TPO periods that traded the row). */
  tpo: number[];
  total: number;
  tpoTotal: number;
  approx: boolean;
  high: number;
  low: number;
}

/** Centre price of profile row i. */
export function rowPrice(p: Pick<Profile, 'lo' | 'group' | 'rowSize'>, i: number): number {
  return fix(((p.lo + i) * p.group + (p.group - 1) / 2) * p.rowSize);
}

/** Profile row index containing a price (may be out of [0, n)). */
export function priceIndex(p: Pick<Profile, 'lo' | 'group' | 'rowSize'>, price: number): number {
  return Math.floor(Math.round(price / p.rowSize) / p.group) - p.lo;
}

/** Footprint rows per profile row so a range of `rangeRows` fits in ≤ maxRows (group ≥ 1). */
export function autoGroup(rangeRows: number, maxRows: number): number {
  return Math.max(1, Math.ceil((rangeRows + 1) / Math.max(1, maxRows)));
}

/**
 * POC rule used everywhere (developing and final): highest value; ties → row closest to the profile's
 * middle; still tied → lower row.
 */
function better(v: number, row: number, bestV: number, bestRow: number, mid: number): boolean {
  if (v !== bestV) return v > bestV;
  const d = Math.abs(row - mid);
  const bd = Math.abs(bestRow - mid);
  return d !== bd ? d < bd : row < bestRow;
}

interface Cell {
  v: number;
  d: number;
  t: number;
}

/** Incremental profile: add bars one by one, ask for the developing POC at any time. */
export class ProfileBuilder {
  private readonly m = new Map<number, Cell>();
  private minRow = Infinity;
  private maxRow = -Infinity;
  private period: number | undefined;
  private readonly seen = new Set<number>();
  total = 0;
  tpoTotal = 0;
  approx = false;
  high = -Infinity;
  low = Infinity;

  constructor(
    readonly rowSize: number,
    readonly group: number,
    /** TPO period length (ms); ≤ 0 → one period per bar. */
    readonly tpoMs: number,
  ) {}

  private cell(gr: number): Cell {
    let c = this.m.get(gr);
    if (!c) {
      c = { v: 0, d: 0, t: 0 };
      this.m.set(gr, c);
      if (gr < this.minRow) this.minRow = gr;
      if (gr > this.maxRow) this.maxRow = gr;
    }
    return c;
  }

  add(b: FootprintBar): void {
    const g = this.group;
    if (b.approx) this.approx = true;
    if (b.high > this.high) this.high = b.high;
    if (b.low < this.low) this.low = b.low;
    const r0 = Math.round(b.low / this.rowSize);
    const r1 = Math.round(b.high / this.rowSize);
    if (b.levels.size) {
      for (const [row, l] of b.levels) {
        const c = this.cell(Math.floor(row / g));
        c.v += l.bid + l.ask;
        c.d += l.ask - l.bid;
        this.total += l.bid + l.ask;
      }
    } else if (b.volume > 0) {
      const n = r1 - r0 + 1;
      for (let r = r0; r <= r1; r++) {
        const c = this.cell(Math.floor(r / g));
        c.v += b.volume / n;
        c.d += b.delta / n;
      }
      this.total += b.volume;
    }
    const per = this.tpoMs > 0 ? Math.floor(b.start / this.tpoMs) : b.start;
    if (per !== this.period) {
      this.period = per;
      this.seen.clear();
    }
    for (let gr = Math.floor(r0 / g); gr <= Math.floor(r1 / g); gr++) {
      if (this.seen.has(gr)) continue;
      this.seen.add(gr);
      this.cell(gr).t += 1;
      this.tpoTotal += 1;
    }
  }

  /** Developing POC (grouped row, absolute) by volume or TPO count. */
  poc(kind: 'vol' | 'tpo'): number | undefined {
    if (!this.m.size) return undefined;
    const mid = (this.minRow + this.maxRow) / 2;
    let best = -Infinity;
    let row = 0;
    for (const [r, c] of this.m) {
      const v = kind === 'vol' ? c.v : c.t;
      if (better(v, r, best, row, mid)) (best = v), (row = r);
    }
    return row;
  }

  build(): Profile {
    const empty = !this.m.size;
    const lo = empty ? 0 : this.minRow;
    const n = empty ? 0 : this.maxRow - this.minRow + 1;
    const vol = new Array<number>(n).fill(0);
    const delta = new Array<number>(n).fill(0);
    const tpo = new Array<number>(n).fill(0);
    for (const [r, c] of this.m) {
      vol[r - lo] = c.v;
      delta[r - lo] = c.d;
      tpo[r - lo] = c.t;
    }
    return { lo, group: this.group, rowSize: this.rowSize, vol, delta, tpo, total: this.total, tpoTotal: this.tpoTotal, approx: this.approx, high: this.high, low: this.low };
  }
}

export function buildProfile(bars: readonly FootprintBar[], rowSize: number, group: number, tpoMs = 0): Profile {
  const b = new ProfileBuilder(rowSize, group, tpoMs);
  for (const x of bars) b.add(x);
  return b.build();
}

export interface VaStats {
  /** Row indexes into the profile arrays. */
  pocIdx: number;
  vahIdx: number;
  valIdx: number;
  poc: number;
  vah: number;
  val: number;
  /** Fraction of the total enclosed by [val, vah]. */
  enclosed: number;
}

/** Index of the POC in a dense array (same tie rule as the developing POC). */
export function pocIndex(arr: readonly number[]): number {
  const mid = (arr.length - 1) / 2;
  let best = -Infinity;
  let idx = 0;
  for (let i = 0; i < arr.length; i++) if (better(arr[i], i, best, idx, mid)) (best = arr[i]), (idx = i);
  return idx;
}

/**
 * Value area: start at the POC, repeatedly add the neighbouring row (above or below) with more volume
 * (tie → above) until `pct` of the total is enclosed.
 */
export function valueAreaOf(p: Profile, kind: 'vol' | 'tpo', pct: number): VaStats | undefined {
  const arr = kind === 'vol' ? p.vol : p.tpo;
  const total = arr.reduce((s, x) => s + x, 0);
  if (!arr.length || !(total > 0)) return undefined;
  const poc = pocIndex(arr);
  const target = total * Math.min(1, Math.max(0, pct));
  let lo = poc;
  let hi = poc;
  let acc = arr[poc];
  while (acc < target - 1e-9 && (lo > 0 || hi < arr.length - 1)) {
    const up = hi < arr.length - 1 ? arr[hi + 1] : -1;
    const dn = lo > 0 ? arr[lo - 1] : -1;
    if (up >= dn) acc += arr[++hi];
    else acc += arr[--lo];
  }
  return { pocIdx: poc, vahIdx: hi, valIdx: lo, poc: rowPrice(p, poc), vah: rowPrice(p, hi), val: rowPrice(p, lo), enclosed: acc / total };
}

export type ProfileShape = 'P' | 'b' | 'D' | 'B' | 'trend';

/**
 * Shape recognition (volume profile):
 *  - B: two peaks ≥ 3 rows apart, each ≥ 40 % of the max (3-tap smoothed), separated by a valley ≤ 35 % of the
 *    smaller peak (double distribution);
 *  - trend: value area spans ≥ 62 % of the range rows (volume spread thinly along the move);
 *  - P: POC in the upper 40 % and the volume centroid in the upper 45 %;
 *  - b: POC in the lower 40 % and the centroid in the lower 45 %;
 *  - D: everything else (balanced).
 */
export function profileShape(p: Profile, va: VaStats): ProfileShape {
  const v = p.vol;
  const n = v.length;
  if (n < 5) return 'D';
  const s = v.map((_, i) => (v[Math.max(0, i - 1)] + v[i] + v[Math.min(n - 1, i + 1)]) / 3);
  const mx = maxOf(s);
  const peaks: number[] = [];
  for (let i = 0; i < n; i++) if (s[i] >= 0.4 * mx && (i === 0 || s[i] > s[i - 1]) && (i === n - 1 || s[i] >= s[i + 1])) peaks.push(i);
  for (let a = 0; a < peaks.length; a++)
    for (let b = a + 1; b < peaks.length; b++) {
      const i = peaks[a];
      const j = peaks[b];
      if (j - i < 3) continue;
      let mn = Infinity;
      for (let k = i + 1; k < j; k++) mn = Math.min(mn, s[k]);
      if (mn <= 0.35 * Math.min(s[i], s[j])) return 'B';
    }
  if ((va.vahIdx - va.valIdx + 1) / n >= 0.62) return 'trend';
  let w = 0;
  for (let i = 0; i < n; i++) w += i * v[i];
  const c = p.total > 0 ? w / p.total / (n - 1) : 0.5;
  const pos = va.pocIdx / (n - 1);
  if (pos >= 0.6 && c >= 0.55) return 'P';
  if (pos <= 0.4 && c <= 0.45) return 'b';
  return 'D';
}

/** Rows whose |delta| ≥ k × the mean |delta| of traded rows (strongest first, at most `max`). */
export function deltaZones(p: Profile, k: number, max = 5): Array<{ price: number; delta: number }> {
  const idx: number[] = [];
  let sum = 0;
  for (let i = 0; i < p.vol.length; i++) if (p.vol[i] > 0) idx.push(i), (sum += Math.abs(p.delta[i]));
  if (!idx.length || !(sum > 0)) return [];
  const mean = sum / idx.length;
  return idx
    .filter((i) => Math.abs(p.delta[i]) >= k * mean)
    .sort((a, b) => Math.abs(p.delta[b]) - Math.abs(p.delta[a]))
    .slice(0, max)
    .map((i) => ({ price: rowPrice(p, i), delta: p.delta[i] }));
}

// ───────────────────────────────────────── Sessions ─────────────────────────────────────────

export type SessionPreset = 'rth' | 'eth' | 'asia' | 'london' | 'ny' | 'daily' | 'weekly' | 'custom';
export const SESSION_PRESETS: SessionPreset[] = ['rth', 'eth', 'asia', 'london', 'ny', 'daily', 'weekly', 'custom'];

/** Fixed windows of the named presets (local wall-clock; DST handled). */
export const PRESET_WINDOWS: Record<'rth' | 'eth' | 'asia' | 'london' | 'ny', { tz: string; start: string; end: string; label: string }> = {
  rth: { tz: 'America/New_York', start: '09:30', end: '16:00', label: 'RTH' },
  eth: { tz: 'America/New_York', start: '18:00', end: '09:30', label: 'ETH' },
  asia: { tz: 'Asia/Tokyo', start: '09:00', end: '15:00', label: 'Asia' },
  london: { tz: 'Europe/London', start: '08:00', end: '16:30', label: 'London' },
  ny: { tz: 'America/New_York', start: '08:00', end: '17:00', label: 'NY' },
};

export interface SessionSpec {
  preset: SessionPreset;
  /** Custom window (preset 'custom'). */
  tz: string;
  start: string;
  end: string;
  /** Trading day for 'daily' / 'weekly'. */
  day: SessionConfig;
}

export interface SessionSlot {
  key: string;
  startTs?: number;
  endTs?: number;
}

/** Session membership of a timestamp (undefined = outside every occurrence of a windowed session). */
export function sessionSlotFn(spec: SessionSpec): (ts: number) => SessionSlot | undefined {
  if (spec.preset === 'daily') return (ts) => ({ key: dayKey(ts, spec.day) });
  if (spec.preset === 'weekly') return (ts) => ({ key: 'W' + weekKey(dayKey(ts, spec.day)) });
  const w = spec.preset === 'custom' ? spec : PRESET_WINDOWS[spec.preset];
  return (ts) => windowOf(ts, w.tz, w.start, w.end);
}

export function sessionLabel(spec: SessionSpec): string {
  if (spec.preset === 'daily') return 'Day';
  if (spec.preset === 'weekly') return 'Week';
  if (spec.preset === 'custom') return `${spec.start}–${spec.end}`;
  return PRESET_WINDOWS[spec.preset].label;
}

export interface SessionSpan {
  key: string;
  firstIdx: number;
  lastIdx: number;
  startTs: number;
  /** Nominal end (windowed sessions only). */
  endTs?: number;
  closed: boolean;
}

/** Consecutive runs of bars belonging to the same session occurrence. */
export function sessionSpans(bars: readonly FootprintBar[], slotOf: (ts: number) => SessionSlot | undefined, nowTs: number): SessionSpan[] {
  const out: SessionSpan[] = [];
  let cur: SessionSpan | undefined;
  for (let i = 0; i < bars.length; i++) {
    const s = slotOf(bars[i].start);
    if (!s) {
      cur = undefined;
      continue;
    }
    if (!cur || cur.key !== s.key) {
      cur = { key: s.key, firstIdx: i, lastIdx: i, startTs: s.startTs ?? bars[i].start, endTs: s.endTs, closed: false };
      out.push(cur);
    } else cur.lastIdx = i;
  }
  for (const s of out) s.closed = s.endTs !== undefined ? nowTs >= s.endTs : s.lastIdx < bars.length - 1;
  return out;
}

// ───────────────────────────────────────── Session volume / TPO profile ─────────────────────────────────────────

export interface SvpConfig {
  session: SessionSpec;
  /** Value area fraction (0.7 = 70 %). */
  vaPct: number;
  /** Footprint rows per profile row (0 = auto so a session fits in maxRows). */
  rowGroup: number;
  maxRows: number;
  /** TPO period (minutes). */
  tpoMinutes: number;
  /** Delta-zone threshold (× mean |row delta|). */
  deltaK: number;
}

export const DEFAULT_SVP: SvpConfig = {
  session: { preset: 'daily', tz: 'America/New_York', start: '09:30', end: '16:00', day: { tz: 'UTC', sessionStart: '00:00' } },
  vaPct: 0.7,
  rowGroup: 0,
  maxRows: 120,
  tpoMinutes: 30,
  deltaK: 2.5,
};

export interface DevPoint {
  ts: number;
  price: number;
}

export interface SessionProfile {
  key: string;
  startTs: number;
  endTs?: number;
  firstTs: number;
  lastTs: number;
  bars: number;
  closed: boolean;
  profile: Profile;
  vol?: VaStats;
  tpo?: VaStats;
  /** Developing volume POC / TPO POC after each bar of the session. */
  devVpoc: DevPoint[];
  devTpoc: DevPoint[];
  shape: ProfileShape;
  deltaZones: Array<{ price: number; delta: number }>;
  /** Closed sessions: first later bar trading through the volume POC (undefined = still naked). */
  pocTouchTs?: number;
  tpocTouchTs?: number;
}

/** Profile, value areas, developing POCs, shape and delta zones of one run of bars. */
export function computeSessionProfile(bars: readonly FootprintBar[], cfg: Pick<SvpConfig, 'vaPct' | 'rowGroup' | 'maxRows' | 'tpoMinutes' | 'deltaK'>, rowSize: number): Omit<SessionProfile, 'key' | 'startTs' | 'endTs' | 'closed'> {
  let hi = -Infinity;
  let lo = Infinity;
  for (const b of bars) (hi = Math.max(hi, b.high)), (lo = Math.min(lo, b.low));
  const group = cfg.rowGroup > 0 ? Math.round(cfg.rowGroup) : autoGroup(Math.round((hi - lo) / rowSize), cfg.maxRows);
  const pb = new ProfileBuilder(rowSize, group, cfg.tpoMinutes * 60_000);
  const devVpoc: DevPoint[] = [];
  const devTpoc: DevPoint[] = [];
  const at = (gr: number) => fix((gr * group + (group - 1) / 2) * rowSize);
  for (const b of bars) {
    pb.add(b);
    const v = pb.poc('vol');
    const t = pb.poc('tpo');
    if (v !== undefined) devVpoc.push({ ts: b.start, price: at(v) });
    if (t !== undefined) devTpoc.push({ ts: b.start, price: at(t) });
  }
  const profile = pb.build();
  const vol = valueAreaOf(profile, 'vol', cfg.vaPct);
  const tpo = valueAreaOf(profile, 'tpo', cfg.vaPct);
  return {
    firstTs: bars[0]?.start ?? 0,
    lastTs: bars[bars.length - 1]?.start ?? 0,
    bars: bars.length,
    profile,
    vol,
    tpo,
    devVpoc,
    devTpoc,
    shape: vol ? profileShape(profile, vol) : 'D',
    deltaZones: deltaZones(profile, cfg.deltaK),
  };
}

function firstIdxAfter(bars: readonly FootprintBar[], ts: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].start > ts) hi = m;
    else lo = m + 1;
  }
  return lo;
}

/**
 * Session profiles with caching: a closed session is computed once (keyed by key + first bar + bar count);
 * only the forming session is rebuilt on every update. Naked-POC touches are scanned incrementally.
 */
export class SessionProfileEngine {
  private cache = new Map<string, SessionProfile & { scannedTs: number }>();
  private sig = '';

  reset(): void {
    this.cache.clear();
    this.sig = '';
  }

  update(bars: readonly FootprintBar[], cfg: SvpConfig, rowSize: number, nowTs: number, keep = 30): SessionProfile[] {
    const sig = JSON.stringify(cfg) + '|' + rowSize;
    if (sig !== this.sig) {
      this.cache.clear();
      this.sig = sig;
    }
    const spans = sessionSpans(bars, sessionSlotFn(cfg.session), nowTs).slice(-Math.max(1, keep));
    const out: SessionProfile[] = [];
    const live = new Set<string>();
    for (const s of spans) {
      const ck = `${s.key}|${bars[s.firstIdx].start}|${s.lastIdx - s.firstIdx + 1}`;
      let sp = s.closed ? this.cache.get(ck) : undefined;
      if (!sp) {
        const c = computeSessionProfile(bars.slice(s.firstIdx, s.lastIdx + 1), cfg, rowSize);
        sp = { ...c, key: s.key, startTs: s.startTs, endTs: s.endTs, closed: s.closed, scannedTs: c.lastTs };
        if (s.closed) this.cache.set(ck, sp);
      }
      live.add(ck);
      if (sp.closed) {
        // Incremental naked-POC touch scan over bars after the last scanned one.
        if (sp.pocTouchTs === undefined || sp.tpocTouchTs === undefined) {
          for (let j = firstIdxAfter(bars, Math.max(sp.scannedTs, sp.lastTs)); j < bars.length; j++) {
            const b = bars[j];
            if (sp.pocTouchTs === undefined && sp.vol && b.low <= sp.vol.poc && b.high >= sp.vol.poc) sp.pocTouchTs = b.start;
            if (sp.tpocTouchTs === undefined && sp.tpo && b.low <= sp.tpo.poc && b.high >= sp.tpo.poc) sp.tpocTouchTs = b.start;
          }
          // Only up to the last closed bar: the last one may still be forming, so it is rescanned on the next update.
          sp.scannedTs = Math.max(sp.scannedTs, bars[bars.length - 2]?.start ?? sp.scannedTs);
        }
      }
      out.push(sp);
    }
    for (const k of this.cache.keys()) if (!live.has(k)) this.cache.delete(k);
    return out;
  }
}

// ───────────────────────────────────────── Swings ─────────────────────────────────────────

export type SwingMode = 'atr' | 'percent' | 'fractal';

export interface SwingDetectConfig {
  mode: SwingMode;
  atrLen: number;
  /** Reversal ≥ atrMult × ATR (mode 'atr'). */
  atrMult: number;
  /** Reversal ≥ pct % of the extreme (mode 'percent'). */
  pct: number;
  /** Bars on each side (mode 'fractal'). */
  fractal: number;
}

export interface SwingPivot {
  i: number;
  price: number;
  kind: 'high' | 'low';
  /** Bar on which the pivot became known. */
  confirmIdx: number;
}

/** Wilder ATR per bar (first value = simple mean of the first `n` true ranges; before that the running mean). */
export function atrSeries(bars: readonly FootprintBar[], n: number): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close));
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}

/** Alternating swing pivots (causal: each pivot carries the bar on which it was confirmed). */
export function detectSwings(bars: readonly FootprintBar[], cfg: SwingDetectConfig): SwingPivot[] {
  if (!bars.length) return [];
  if (cfg.mode === 'fractal') {
    const k = Math.max(1, Math.round(cfg.fractal));
    const raw = pivots(bars, k).sort((a, b) => a.i - b.i || (a.kind === 'high' ? -1 : 1));
    const out: SwingPivot[] = [];
    for (const p of raw) {
      const q: SwingPivot = { i: p.i, price: p.price, kind: p.kind, confirmIdx: p.i + k };
      const last = out[out.length - 1];
      if (last && last.kind === q.kind) {
        if (q.kind === 'high' ? q.price > last.price : q.price < last.price) out[out.length - 1] = q;
      } else out.push(q);
    }
    return out;
  }
  const atr = cfg.mode === 'atr' ? atrSeries(bars, Math.max(1, cfg.atrLen)) : [];
  const th = (j: number, ref: number) => (cfg.mode === 'atr' ? cfg.atrMult * atr[j] : (cfg.pct / 100) * Math.abs(ref));
  const out: SwingPivot[] = [];
  let dir = 0;
  let hi = bars[0].high;
  let hiIdx = 0;
  let lo = bars[0].low;
  let loIdx = 0;
  for (let j = 1; j < bars.length; j++) {
    const b = bars[j];
    if (dir >= 0 && b.high > hi) (hi = b.high), (hiIdx = j);
    if (dir <= 0 && b.low < lo) (lo = b.low), (loIdx = j);
    if (dir >= 0 && j > hiIdx && hi - b.low >= th(j, hi)) {
      out.push({ i: hiIdx, price: hi, kind: 'high', confirmIdx: j });
      dir = -1;
      lo = Infinity;
      for (let k = hiIdx + 1; k <= j; k++) if (bars[k].low < lo) (lo = bars[k].low), (loIdx = k);
    } else if (dir <= 0 && j > loIdx && b.high - lo >= th(j, lo)) {
      out.push({ i: loIdx, price: lo, kind: 'low', confirmIdx: j });
      dir = 1;
      hi = -Infinity;
      for (let k = loIdx + 1; k <= j; k++) if (bars[k].high > hi) (hi = bars[k].high), (hiIdx = k);
    }
  }
  return out;
}

export interface SwingConfig extends SwingDetectConfig {
  vaPct: number;
  rowGroup: number;
  maxRows: number;
  /** Legs kept (most recent). */
  maxLegs: number;
  /** The VWAPs of the last N legs extend to the latest bar. */
  vwapExtend: number;
  /** BOS accepted when volume/row beyond the broken level ≥ this × the leg's average volume/row. */
  bosRatio: number;
}

export const DEFAULT_SWING: SwingConfig = { mode: 'atr', atrLen: 14, atrMult: 3, pct: 0.5, fractal: 5, vaPct: 0.7, rowGroup: 0, maxRows: 60, maxLegs: 12, vwapExtend: 1, bosRatio: 0.6 };

export interface SwingNode {
  kind: 'HVN' | 'LVN';
  price: number;
  from: number;
  to: number;
}

export interface SwingLeg {
  fromIdx: number;
  toIdx: number;
  fromTs: number;
  toTs: number;
  dir: 'up' | 'down';
  fromPrice: number;
  toPrice: number;
  /** Leg from the last confirmed pivot to the latest bar. */
  forming: boolean;
  profile: Profile;
  va?: VaStats;
  nodes: SwingNode[];
  /** Anchored VWAP from the leg's start pivot (to toIdx, or to the latest bar when extended). */
  vwap: Array<{ ts: number; v: number }>;
  bos?: { level: number; accepted: boolean; ratio: number };
  volume: number;
  delta: number;
}

/** Anchored VWAP (footprint-row precision; HLC3 fallback for bars without levels) over bars[from..to]. */
export function anchoredVwap(bars: readonly FootprintBar[], from: number, to: number, rowSize: number): Array<{ ts: number; v: number; sd: number }> {
  const out: Array<{ ts: number; v: number; sd: number }> = [];
  let pv = 0;
  let pv2 = 0;
  let v = 0;
  for (let j = from; j <= to && j < bars.length; j++) {
    const b = bars[j];
    if (b.levels.size)
      for (const [row, l] of b.levels) {
        const p = row * rowSize;
        const q = l.bid + l.ask;
        pv += p * q;
        pv2 += p * p * q;
        v += q;
      }
    else if (b.volume > 0) {
      const p = (b.high + b.low + b.close) / 3;
      pv += p * b.volume;
      pv2 += p * p * b.volume;
      v += b.volume;
    }
    if (v > 0) {
      const m = pv / v;
      out.push({ ts: b.start, v: fix(m), sd: Math.sqrt(Math.max(0, pv2 / v - m * m)) });
    }
  }
  return out;
}

function legOf(bars: readonly FootprintBar[], a: number, b: number, dir: 'up' | 'down', forming: boolean, cfg: SwingConfig, rowSize: number, prevSame?: SwingPivot): SwingLeg {
  const seg = bars.slice(a, b + 1);
  let hi = -Infinity;
  let lo = Infinity;
  let volume = 0;
  let delta = 0;
  for (const x of seg) (hi = Math.max(hi, x.high)), (lo = Math.min(lo, x.low)), (volume += x.volume), (delta += x.delta);
  const group = cfg.rowGroup > 0 ? Math.round(cfg.rowGroup) : autoGroup(Math.round((hi - lo) / rowSize), cfg.maxRows);
  const profile = buildProfile(seg, rowSize, group);
  const va = valueAreaOf(profile, 'vol', cfg.vaPct);
  const vp = new VolumeProfile();
  profile.vol.forEach((v, i) => v > 0 && vp.addLevel(profile.lo + i, (v - profile.delta[i]) / 2, (v + profile.delta[i]) / 2));
  const at = (gr: number) => rowPrice(profile, gr - profile.lo);
  const nodes: SwingNode[] = profile.vol.length >= 5 ? volumeNodes(vp, { smoothing: 1 }).map((n) => ({ kind: n.kind, price: at(n.row), from: at(n.from), to: at(n.to) })) : [];
  const leg: SwingLeg = {
    fromIdx: a,
    toIdx: b,
    fromTs: bars[a].start,
    toTs: bars[b].start,
    dir,
    fromPrice: dir === 'up' ? bars[a].low : bars[a].high,
    toPrice: dir === 'up' ? hi : lo,
    forming,
    profile,
    va,
    nodes,
    vwap: anchoredVwap(bars, a, b, rowSize).map(({ ts, v }) => ({ ts, v })),
    volume,
    delta,
  };
  // Break of structure: the leg's extreme beyond the previous same-side pivot.
  if (prevSame && (dir === 'up' ? hi > prevSame.price : lo < prevSame.price) && profile.vol.length) {
    const lvl = prevSame.price;
    let vb = 0;
    let nb = 0;
    profile.vol.forEach((v, i) => {
      const p = rowPrice(profile, i);
      if (dir === 'up' ? p > lvl : p < lvl) (vb += v), nb++;
    });
    const avg = profile.total / profile.vol.length;
    const ratio = nb > 0 && avg > 0 ? vb / nb / avg : 0;
    leg.bos = { level: lvl, accepted: ratio >= cfg.bosRatio, ratio };
  }
  return leg;
}

/**
 * Swing legs with a profile + anchored VWAP each. Pivots come from CLOSED bars (the last bar is treated
 * as forming), so a confirmed leg never repaints; the forming leg runs from the last pivot to the latest bar.
 * Leg k spans bars [pivot k, pivot k+1] inclusive (pivot bars are shared by adjacent legs).
 */
export class SwingProfileEngine {
  private cache = new Map<string, SwingLeg>();
  private sig = '';

  reset(): void {
    this.cache.clear();
    this.sig = '';
  }

  update(bars: readonly FootprintBar[], cfg: SwingConfig, rowSize: number): { pivots: SwingPivot[]; legs: SwingLeg[] } {
    const sig = JSON.stringify(cfg) + '|' + rowSize;
    if (sig !== this.sig) {
      this.cache.clear();
      this.sig = sig;
    }
    if (bars.length < 3) return { pivots: [], legs: [] };
    const closed = bars.slice(0, -1);
    const piv = detectSwings(closed, cfg);
    const legs: SwingLeg[] = [];
    const startK = Math.max(0, piv.length - 1 - cfg.maxLegs);
    const live = new Set<string>();
    for (let k = startK; k + 1 < piv.length; k++) {
      const a = piv[k];
      const b = piv[k + 1];
      const ck = `${bars[a.i].start}|${bars[b.i].start}`;
      let leg = this.cache.get(ck);
      if (!leg) {
        leg = legOf(bars, a.i, b.i, b.kind === 'high' ? 'up' : 'down', false, cfg, rowSize, k > 0 ? piv[k - 1] : undefined);
        this.cache.set(ck, leg);
      }
      live.add(ck);
      legs.push(leg);
    }
    for (const k of this.cache.keys()) if (!live.has(k)) this.cache.delete(k);
    const last = piv[piv.length - 1];
    if (last && last.i < bars.length - 1) legs.push(legOf(bars, last.i, bars.length - 1, last.kind === 'high' ? 'down' : 'up', true, cfg, rowSize, piv[piv.length - 2]));
    // Extended VWAPs (from the leg's start pivot to the latest bar) for the most recent closed legs.
    const ext = Math.max(0, Math.round(cfg.vwapExtend));
    const extended = ext > 0 ? legs.filter((l) => !l.forming).slice(-ext) : [];
    const out = legs.map((l) => (extended.includes(l) ? { ...l, vwap: anchoredVwap(bars, l.fromIdx, bars.length - 1, rowSize).map(({ ts, v }) => ({ ts, v })) } : l));
    return { pivots: piv, legs: out };
  }
}

// ───────────────────────────────────────── VWAP Plus ─────────────────────────────────────────

export interface VwapPlusConfig {
  session: SessionSpec;
  /** Fixed anchor (UTC ms); when set, one VWAP runs from it instead of per session. */
  anchorTs?: number;
  /** σ multipliers of the bands (e.g. 1, 2, 3). */
  bands: number[];
  /** Slope look-back (bars). */
  slopeLen: number;
  /** |slope| ≥ thr (VWAP change per bar in ATR units) counts as trending. */
  slopeThr: number;
  atrLen: number;
}

export const DEFAULT_VWAP_PLUS: VwapPlusConfig = {
  session: { preset: 'daily', tz: 'America/New_York', start: '09:30', end: '16:00', day: { tz: 'UTC', sessionStart: '00:00' } },
  bands: [1, 2, 3],
  slopeLen: 10,
  slopeThr: 0.03,
  atrLen: 14,
};

export type TrendState = 'bull' | 'bear' | 'neutral';

export interface VwapPlusPoint {
  v: number;
  sd: number;
  /** VWAP change per bar over slopeLen bars, in ATR units. */
  slope: number;
  /** atan(slope) in degrees (1 ATR per bar = 45°). */
  angle: number;
  state: TrendState;
  /** First bar of a new session / anchor. */
  start: boolean;
}

/** Line id: 0 = VWAP, +k / −k = upper / lower band k (k = multiplier). */
export interface VwapTouch {
  i: number;
  ts: number;
  line: number;
  price: number;
}

export interface VwapCross {
  i: number;
  ts: number;
  line: number;
  dir: 'up' | 'down';
  price: number;
}

export interface VwapPlusResult {
  points: Array<VwapPlusPoint | undefined>;
  touches: VwapTouch[];
  crosses: VwapCross[];
}

export const lineValue = (p: VwapPlusPoint, line: number) => fix(p.v + Math.sign(line) * Math.abs(line) * p.sd);
export const lineName = (line: number) => (line === 0 ? 'VWAP' : `${line > 0 ? '+' : '−'}${Math.abs(line)}σ`);

/**
 * Session (or fixed-anchor) VWAP with σ bands, first-touch detection (the bar's range contains the line and the
 * previous bar of the same session did not touch that line), close crosses, and a trend state:
 * bull = slope ≥ thr and close above VWAP; bear = slope ≤ −thr and close below; otherwise neutral.
 * Markers are produced for bars [0, markUntil) — pass bars.length − 1 to skip the forming bar.
 */
export function vwapPlus(bars: readonly FootprintBar[], cfg: VwapPlusConfig, rowSize: number, markUntil = bars.length): VwapPlusResult {
  const slot = sessionSlotFn(cfg.session);
  const atr = atrSeries(bars, Math.max(1, cfg.atrLen));
  const lines = [0, ...cfg.bands.filter((k) => k > 0).flatMap((k) => [k, -k])];
  const points: Array<VwapPlusPoint | undefined> = [];
  const touches: VwapTouch[] = [];
  const crosses: VwapCross[] = [];
  let key: string | undefined;
  let pv = 0;
  let pv2 = 0;
  let v = 0;
  let sessStart = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const k = cfg.anchorTs !== undefined ? (b.start >= cfg.anchorTs ? 'A' : undefined) : slot(b.start)?.key;
    const isStart = k !== key;
    if (isStart) {
      key = k;
      pv = pv2 = v = 0;
      sessStart = i;
    }
    if (k === undefined) {
      points.push(undefined);
      continue;
    }
    if (b.levels.size)
      for (const [row, l] of b.levels) {
        const p = row * rowSize;
        const q = l.bid + l.ask;
        pv += p * q;
        pv2 += p * p * q;
        v += q;
      }
    else if (b.volume > 0) {
      const p = (b.high + b.low + b.close) / 3;
      pv += p * b.volume;
      pv2 += p * p * b.volume;
      v += b.volume;
    }
    if (!(v > 0)) {
      points.push(undefined);
      continue;
    }
    const m = pv / v;
    const sd = Math.sqrt(Math.max(0, pv2 / v - m * m));
    const back = Math.min(cfg.slopeLen, i - sessStart);
    const ref = back > 0 ? points[i - back] : undefined;
    const slope = ref && atr[i] > 0 ? (m - ref.v) / back / atr[i] : 0;
    const state: TrendState = slope >= cfg.slopeThr && b.close > m ? 'bull' : slope <= -cfg.slopeThr && b.close < m ? 'bear' : 'neutral';
    const pt: VwapPlusPoint = { v: fix(m), sd, slope, angle: (Math.atan(slope) * 180) / Math.PI, state, start: isStart };
    points.push(pt);
    if (i >= markUntil) continue;
    const prev = !isStart ? points[i - 1] : undefined;
    const pb = bars[i - 1];
    for (const ln of lines) {
      if (ln !== 0 && !(sd > 0)) continue;
      const L = lineValue(pt, ln);
      const touch = b.low <= L && b.high >= L;
      const prevTouch = prev && pb ? pb.low <= lineValue(prev, ln) && pb.high >= lineValue(prev, ln) : false;
      if (touch && !prevTouch) touches.push({ i, ts: b.start, line: ln, price: L });
      if (prev && pb) {
        const PL = lineValue(prev, ln);
        if (pb.close <= PL && b.close > L) crosses.push({ i, ts: b.start, line: ln, dir: 'up', price: L });
        else if (pb.close >= PL && b.close < L) crosses.push({ i, ts: b.start, line: ln, dir: 'down', price: L });
      }
    }
  }
  return { points, touches, crosses };
}

// ───────────────────────────────────────── Higher-timeframe candles ─────────────────────────────────────────

export type HtfTf = '15m' | '30m' | '1h' | '2h' | '4h' | 'D' | 'W';
export const HTF_TFS: HtfTf[] = ['15m', '30m', '1h', '2h', '4h', 'D', 'W'];
const HTF_MS: Partial<Record<HtfTf, number>> = { '15m': 900_000, '30m': 1_800_000, '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000 };

/** Nominal length of an HTF period (D/W approximate, for the "must be above the chart timeframe" check). */
export function htfMs(tf: HtfTf): number {
  return HTF_MS[tf] ?? (tf === 'D' ? 86_400_000 : 7 * 86_400_000);
}

/** UTC start of the trading day `date` (day key as produced by dayKey). */
export function dayStartTs(date: string, day: SessionConfig): number {
  const m = parseHHMM(day.sessionStart);
  return m === 0 ? zonedTs(date, 0, day.tz) : zonedTs(addDays(date, -1), m, day.tz);
}

export function htfBucket(ts: number, tf: HtfTf, day: SessionConfig): { key: string; startTs: number; endTs: number } {
  const ms = HTF_MS[tf];
  if (ms) {
    const s = Math.floor(ts / ms) * ms;
    return { key: String(s), startTs: s, endTs: s + ms };
  }
  const d = dayKey(ts, day);
  if (tf === 'D') return { key: d, startTs: dayStartTs(d, day), endTs: dayStartTs(addDays(d, 1), day) };
  const w = weekKey(d);
  return { key: 'W' + w, startTs: dayStartTs(w, day), endTs: dayStartTs(addDays(w, 7), day) };
}

export interface HtfCandle {
  key: string;
  startTs: number;
  endTs: number;
  firstTs: number;
  lastTs: number;
  bars: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  delta: number;
  /** The period has not ended yet (built only from the bars that exist so far). */
  forming: boolean;
  profile: Profile;
  poc?: number;
  approx: boolean;
}

export interface HtfConfig {
  tf: HtfTf;
  /** HTF candles kept (most recent). */
  count: number;
  maxRows: number;
  day: SessionConfig;
}

export const DEFAULT_HTF: HtfConfig = { tf: '1h', count: 24, maxRows: 40, day: { tz: 'UTC', sessionStart: '00:00' } };

function htfCandle(bars: readonly FootprintBar[], key: string, startTs: number, endTs: number, forming: boolean, rowSize: number, maxRows: number): HtfCandle {
  let high = -Infinity;
  let low = Infinity;
  let volume = 0;
  let delta = 0;
  for (const b of bars) (high = Math.max(high, b.high)), (low = Math.min(low, b.low)), (volume += b.volume), (delta += b.delta);
  const profile = buildProfile(bars, rowSize, autoGroup(Math.round((high - low) / rowSize), maxRows));
  const p = profile.vol.length ? rowPrice(profile, pocIndex(profile.vol)) : undefined;
  return { key, startTs, endTs, firstTs: bars[0].start, lastTs: bars[bars.length - 1].start, bars: bars.length, open: bars[0].open, high, low, close: bars[bars.length - 1].close, volume, delta, forming, profile, poc: p, approx: profile.approx };
}

/**
 * HTF candles from LTF bars. Each candle only uses bars that exist (no look-ahead); the last bucket is
 * `forming` while nowTs < its end. Closed candles are cached by key + first bar + bar count.
 */
export class HtfEngine {
  private cache = new Map<string, HtfCandle>();
  private sig = '';

  reset(): void {
    this.cache.clear();
    this.sig = '';
  }

  update(bars: readonly FootprintBar[], cfg: HtfConfig, rowSize: number, nowTs: number): HtfCandle[] {
    const sig = JSON.stringify(cfg) + '|' + rowSize;
    if (sig !== this.sig) {
      this.cache.clear();
      this.sig = sig;
    }
    return htfCandles(bars, cfg, rowSize, nowTs, this.cache);
  }
}

export function htfCandles(bars: readonly FootprintBar[], cfg: HtfConfig, rowSize: number, nowTs: number, cache?: Map<string, HtfCandle>): HtfCandle[] {
  const runs: Array<{ key: string; startTs: number; endTs: number; a: number; b: number }> = [];
  for (let i = 0; i < bars.length; i++) {
    const k = htfBucket(bars[i].start, cfg.tf, cfg.day);
    const r = runs[runs.length - 1];
    if (r && r.key === k.key) r.b = i;
    else runs.push({ ...k, a: i, b: i });
  }
  const out: HtfCandle[] = [];
  const live = new Set<string>();
  for (const r of runs.slice(-Math.max(1, cfg.count))) {
    const forming = nowTs < r.endTs;
    const ck = `${r.key}|${bars[r.a].start}|${r.b - r.a + 1}`;
    let c = forming ? undefined : cache?.get(ck);
    if (!c) {
      c = htfCandle(bars.slice(r.a, r.b + 1), r.key, r.startTs, r.endTs, forming, rowSize, cfg.maxRows);
      if (!forming) cache?.set(ck, c);
    }
    live.add(ck);
    out.push(c);
  }
  if (cache) for (const k of cache.keys()) if (!live.has(k)) cache.delete(k);
  return out;
}
