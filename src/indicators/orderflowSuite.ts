/**
 * Order-flow indicator suite — eight pure, incremental detectors that run on closed footprint bars
 * plus the live trade stream. Original implementation written from functional descriptions.
 *
 * Contract (no look-ahead):
 *  - Every marker/level is CREATED only in closeBar(bar), using that bar and earlier closed bars.
 *    Each carries `createdAt` = start of the bar whose close created it.
 *  - Pivot-based objects (Directional POC pivots, Naked Swing Levels) are drawn at the pivot bar but are only
 *    created N bars later, when the pivot is confirmed (documented delay, never repainted).
 *  - Live trades only change the STATE of existing objects (touched / broken / crossed) and feed the
 *    print population; they never create bar markers.
 *
 * Driving it:
 *   suite.onTrade(trade, formingBar)  — formingBar is the footprint bar the trade was added to; when it differs
 *                                       from the previous one, the previous bar is closed automatically first.
 *   suite.closeBar(bar)               — close a bar directly (tests, history without trades).
 * History (closed bars + their raw prints) is kept so settings changes can rebuild() deterministically.
 */
import { footprintAbsorption } from '../core/absorption';
import { barPoc } from '../core/footprint';
import { findImbalances, stackedImbalances } from '../core/imbalance';
import { isPivotHigh, isPivotLow } from '../core/swings';
import { TapeAggregator } from '../core/tape';
import { FootprintBar, PriceGrid, Side, Trade } from '../core/types';
import { VolumeProfile, volumeNodes } from '../core/volumeProfile';

// ───────────────────────────────────────── Settings ─────────────────────────────────────────

export type SuiteIndicatorId = 'bigPrints' | 'deltaSurge' | 'hvnLevels' | 'imbZones' | 'dirPoc' | 'pressure' | 'pulse' | 'nakedSwings';

interface Base {
  enabled: boolean;
  alerts: boolean;
  bullColor: string;
  bearColor: string;
}

export interface BigPrintSettings extends Base {
  /** threshold = mean + k·σ of print size over the population window (see kAuto). */
  k: number;
  /**
   * Auto k (default on): while k is left at the documented default 2, crypto venues use 2.5 (their many small
   * prints make k = 2 flag too many); futures / bridges keep 2. Typing another k, or turning this off, overrides.
   */
  kAuto: boolean;
  /** Population window, closed bars (includes the bar being evaluated). */
  lookback: number;
  /** Absolute floor: prints below this never qualify (0 = off). */
  minVolume: number;
  /** Population must contain at least this many prints before anything qualifies. */
  minSamples: number;
  /** 'parent' = same-side fills within parentWindowMs merged (TapeAggregator); 'trades' = raw exchange fills. */
  source: 'parent' | 'trades';
  parentWindowMs: number;
}
export interface DeltaSurgeSettings extends Base {
  /** Consecutive bar-to-bar delta increases (bull) / decreases (bear). */
  bars: number;
  /** |delta| of the signalling bar must be ≥ this (0 = off). */
  minDelta: number;
  /** Bull surge needs final delta > 0, bear surge < 0. */
  requireSign: boolean;
}
export interface HvnSettings extends Base {
  mode: 'session' | 'rolling';
  rollingBars: number;
  maxLevels: number;
  /** Close must end ≥ this many rows away from the level for a reaction. */
  rejectRows: number;
  cooldownBars: number;
}
export interface ImbZoneSettings extends Base {
  /** 3 = 300 %. */
  ratio: number;
  stack: number;
  minVolume: number;
  keepTouched: boolean;
  maxZones: number;
}
export interface DirPocSettings extends Base {
  useExtreme: boolean;
  usePivots: boolean;
  /** POC within this many rows of the bar high/low counts as "at the extreme". */
  edgeRows: number;
  minRangeRows: number;
  /** (ask − bid)/(ask + bid) at the POC row. */
  minPocDelta: number;
  /** POC row volume / bar volume. */
  minPocShare: number;
  pivotStrength: number;
}
export interface PressureSettings extends Base {
  bubbles: boolean;
  /** Cells (one side of one row of one bar) at/above this percentile of the window become bubbles. */
  percentile: number;
  bubbleLookback: number;
  bubblesPerBar: number;
  absorption: boolean;
  /** Absorption line is broken when price trades this many rows beyond it. */
  absBreakRows: number;
  bigTrades: boolean;
  roundLevels: boolean;
  /** 0 = auto (1-2-5 step near price/100). */
  roundStep: number;
  roundColor: string;
}
export interface PulseSettings extends Base {
  deltaFlip: boolean;
  stackedImb: boolean;
  absorption: boolean;
  cvdDiv: boolean;
  /** > 1 = more signals, < 1 = fewer. */
  sensitivity: number;
  divLookback: number;
}
export interface NakedSettings extends Base {
  strength: number;
  onTouch: 'fade' | 'remove';
  maxLevels: number;
}

export interface SuiteSettings {
  bigPrints: BigPrintSettings;
  deltaSurge: DeltaSurgeSettings;
  hvnLevels: HvnSettings;
  imbZones: ImbZoneSettings;
  dirPoc: DirPocSettings;
  pressure: PressureSettings;
  pulse: PulseSettings;
  nakedSwings: NakedSettings;
}

const BULL = '#2bd99f';
const BEAR = '#ff5d73';

export function defaultSuiteSettings(): SuiteSettings {
  const b = (enabled = false): Base => ({ enabled, alerts: true, bullColor: BULL, bearColor: BEAR });
  return {
    bigPrints: { ...b(), k: 2, kAuto: true, lookback: 100, minVolume: 0, minSamples: 30, source: 'parent', parentWindowMs: 30 },
    deltaSurge: { ...b(), bars: 3, minDelta: 0, requireSign: true },
    hvnLevels: { ...b(), bullColor: '#4dd0e1', bearColor: '#ffb74d', mode: 'session', rollingBars: 120, maxLevels: 6, rejectRows: 2, cooldownBars: 5 },
    imbZones: { ...b(), ratio: 3, stack: 3, minVolume: 1, keepTouched: false, maxZones: 80 },
    dirPoc: { ...b(), bullColor: '#64b5f6', bearColor: '#ffa726', useExtreme: true, usePivots: true, edgeRows: 1, minRangeRows: 3, minPocDelta: 0.3, minPocShare: 0.15, pivotStrength: 2 },
    pressure: {
      ...b(),
      bubbles: true,
      percentile: 97,
      bubbleLookback: 50,
      bubblesPerBar: 3,
      absorption: true,
      absBreakRows: 1,
      bigTrades: true,
      roundLevels: true,
      roundStep: 0,
      roundColor: '#b39ddb',
    },
    pulse: { ...b(), deltaFlip: true, stackedImb: true, absorption: true, cvdDiv: true, sensitivity: 1, divLookback: 10 },
    nakedSwings: { ...b(), bullColor: '#26a69a', bearColor: '#ef5350', strength: 3, onTouch: 'fade', maxLevels: 40 },
  };
}

/** Deep-merges persisted (possibly partial/old) settings onto defaults; unknown keys are dropped. */
export function mergeSuiteSettings(saved: unknown): SuiteSettings {
  const def = defaultSuiteSettings();
  if (!saved || typeof saved !== 'object') return def;
  const s = saved as Record<string, Record<string, unknown>>;
  for (const id of Object.keys(def) as SuiteIndicatorId[]) {
    const src = s[id];
    if (!src || typeof src !== 'object') continue;
    const dst = def[id] as unknown as Record<string, unknown>;
    for (const k of Object.keys(dst)) if (k in src && typeof src[k] === typeof dst[k]) dst[k] = src[k];
  }
  return def;
}

// ───────────────────────────────────────── Pure helpers ─────────────────────────────────────────

export function meanStd(xs: ArrayLike<number>): { mean: number; sd: number; n: number } {
  const n = xs.length;
  if (!n) return { mean: 0, sd: 0, n: 0 };
  let s = 0;
  for (let i = 0; i < n; i++) s += xs[i];
  const mean = s / n;
  let v = 0;
  for (let i = 0; i < n; i++) v += (xs[i] - mean) ** 2;
  return { mean, sd: Math.sqrt(v / n), n };
}

/** Circle radius proportional to sqrt(volume) relative to the largest active marker. */
export function bubbleRadius(volume: number, maxVolume: number, rMin = 5, rMax = 22): number {
  if (!(maxVolume > 0) || !(volume > 0)) return rMin;
  return rMin + (rMax - rMin) * Math.sqrt(Math.min(1, volume / maxVolume));
}

/** Nearest-rank percentile (p in 0..100) of an ascending-sorted array. */
export function percentile(sorted: ArrayLike<number>, p: number): number {
  if (!sorted.length) return NaN;
  const rank = Math.ceil((Math.max(0, Math.min(100, p)) / 100) * sorted.length);
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank - 1))];
}

/** Auto round-number step: the largest 1-2-5 × 10^k value ≤ price / 100 (BTC 67 000 → 500, ETH 2 500 → 20). */
export function autoRoundStep(price: number): number {
  if (!(price > 0)) return 1;
  const target = price / 100;
  const mag = 10 ** Math.floor(Math.log10(target));
  const m = target / mag;
  const nice = m >= 5 ? 5 : m >= 2 ? 2 : 1;
  return Number((nice * mag).toPrecision(12));
}

/** Round levels crossed moving from `prev` to `cur`: up → prev < L ≤ cur, down → cur ≤ L < prev. */
export function roundCrossings(prev: number, cur: number, step: number): number[] {
  if (!(step > 0) || prev === cur) return [];
  const out: number[] = [];
  if (cur > prev) {
    for (let k = Math.floor(prev / step) + 1; k * step <= cur + 1e-9 * step; k++) out.push(Number((k * step).toPrecision(12)));
  } else {
    for (let k = Math.ceil(prev / step) - 1; k * step >= cur - 1e-9 * step; k--) out.push(Number((k * step).toPrecision(12)));
  }
  return out.length > 50 ? [] : out; // a gap across >50 levels is a bad tick, not a crossing
}

// ───────────────────────────────────────── Output types ─────────────────────────────────────────

export type Dir = 'bull' | 'bear';

interface Created {
  /** Start of the bar whose close created this object (no look-ahead audit). */
  createdAt: number;
}

export interface BigPrintMarker extends Created {
  barStart: number;
  side: Side;
  /** Price of the largest qualifying print of that side in the bar. */
  price: number;
  /** Total qualifying volume of that side in the bar. */
  volume: number;
  maxPrint: number;
  count: number;
  threshold: number;
}
export interface SurgeMarker extends Created {
  barStart: number;
  dir: Dir;
  price: number;
  delta: number;
  streak: number;
}
export interface HvnLevel {
  row: number;
  price: number;
  strength: number;
}
export interface HvnReaction extends Created {
  barStart: number;
  price: number;
  dir: Dir;
}
export interface ImbZone extends Created {
  id: number;
  side: Side;
  fromRow: number;
  toRow: number;
  /** Zone edges in price (row centres ± half a row). */
  bottom: number;
  top: number;
  barStart: number;
  /** Mean imbalance ratio across the stack (one-sided cells capped at 99×). */
  ratio: number;
  volume: number;
  count: number;
  strength: number;
  touchedTs?: number;
}
export interface PocLevel extends Created {
  barStart: number;
  row: number;
  price: number;
  dir: Dir;
  reason: 'extreme' | 'pivot';
  revisitedTs?: number;
}
export interface PressureBubble extends Created {
  barStart: number;
  price: number;
  side: Side;
  volume: number;
}
export interface AbsorptionLine extends Created {
  barStart: number;
  price: number;
  dir: Dir;
  volume: number;
  brokenTs?: number;
}
export interface RoundCross {
  ts: number;
  level: number;
  dir: 'up' | 'down';
}
export type PulseType = 'deltaFlip' | 'stackedImb' | 'absorption' | 'cvdDiv';
export interface PulseArrow extends Created {
  barStart: number;
  dir: Dir;
  price: number;
  types: PulseType[];
}
export interface SwingLevel extends Created {
  barStart: number;
  price: number;
  kind: 'high' | 'low';
  state: 'naked' | 'touched' | 'broken' | 'retested';
  touchedTs?: number;
  brokenAt?: number;
}

export interface SuiteAlert {
  ts: number;
  source: SuiteIndicatorId;
  text: string;
}

// ───────────────────────────────────────── Detectors ─────────────────────────────────────────

interface Ctx {
  grid: PriceGrid;
  s: SuiteSettings;
  /** The feed is a crypto venue (auto big-print k). */
  crypto(): boolean;
  alert(source: SuiteIndicatorId, ts: number, text: string, extraGate?: boolean): void;
}

const cap = <T>(arr: T[], n: number) => {
  if (arr.length > n) arr.splice(0, arr.length - n);
};
const fmt = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toPrecision(3));

/** σ multiple actually used: the typed k, or (auto) 2 on futures / bridges and 2.5 on crypto venues. */
export function effectiveBigPrintK(o: Pick<BigPrintSettings, 'k' | 'kAuto'>, crypto: boolean): number {
  // Auto only while k is the default 2: a typed k is a user override (and rebuilds honour it).
  return o.kAuto && o.k === 2 ? (crypto ? 2.5 : 2) : o.k;
}

/** #1 Big Print Absorption — σ-threshold large prints, one circle per side per bar. */
export class BigPrintDetector {
  readonly markers: BigPrintMarker[] = [];
  /** Last computed population stats (for display/tests). */
  stats = { mean: 0, sd: 0, n: 0, threshold: Infinity };
  private readonly win: Array<{ start: number; n: number; s1: number; s2: number }> = [];
  private cur: Array<{ price: number; size: number; side: Side }> = [];
  private tape?: TapeAggregator;

  constructor(private readonly c: Ctx) {}

  private get o(): BigPrintSettings {
    return this.c.s.bigPrints;
  }

  onTrade(t: Trade): void {
    if (this.o.source === 'trades') {
      this.cur.push({ price: t.price, size: t.size, side: t.side });
      return;
    }
    // medianLookback 1: we don't use the tape's own "large" flag, and its 200-print median sort per print is costly.
    this.tape ??= new TapeAggregator({ grid: this.c.grid, windowMs: this.o.parentWindowMs, capacity: 8, medianLookback: 1 });
    const done = this.tape.add(t);
    if (done) this.pushParent(done.vwap, done.size, done.side);
  }

  private pushParent(vwap: number, size: number, side: Side): void {
    const g = this.c.grid;
    this.cur.push({ price: g.price(g.row(vwap)), size, side });
  }

  closeBar(bar: FootprintBar, ts: number): void {
    // Parent prints straddling the bar boundary are cut at the close so every print belongs to exactly one bar.
    const pending = this.tape?.flush();
    if (pending) this.pushParent(pending.vwap, pending.size, pending.side);
    const prints = this.cur;
    this.cur = [];
    // Per-bar Σx, Σx², n so the window statistic costs O(lookback), not O(prints).
    let s1 = 0;
    let s2 = 0;
    for (const p of prints) {
      s1 += p.size;
      s2 += p.size * p.size;
    }
    this.win.push({ start: bar.start, n: prints.length, s1, s2 });
    cap(this.win, Math.max(1, Math.round(this.o.lookback)));

    let n = 0;
    let t1 = 0;
    let t2 = 0;
    for (const w of this.win) {
      n += w.n;
      t1 += w.s1;
      t2 += w.s2;
    }
    const mean = n ? t1 / n : 0;
    const sd = n ? Math.sqrt(Math.max(0, t2 / n - mean * mean)) : 0;
    const threshold = Math.max(mean + effectiveBigPrintK(this.o, this.c.crypto()) * sd, this.o.minVolume);
    this.stats = { mean, sd, n, threshold };
    if (n < this.o.minSamples || !(sd > 0)) return;

    for (const side of ['buy', 'sell'] as const) {
      let volume = 0;
      let count = 0;
      let best: { price: number; size: number } | undefined;
      for (const p of prints) {
        if (p.side !== side || p.size < threshold || p.size <= mean) continue;
        volume += p.size;
        count++;
        if (!best || p.size > best.size) best = p;
      }
      if (!best) continue;
      this.markers.push({ barStart: bar.start, createdAt: bar.start, side, price: best.price, volume, maxPrint: best.size, count, threshold });
      const p = this.c.s.pressure;
      this.c.alert('bigPrints', ts, `Big ${side} prints ${fmt(volume)} (${count}× ≥ ${fmt(threshold)}) @ ${best.price}`, p.enabled && p.alerts && p.bigTrades);
    }
    cap(this.markers, 2000);
  }
}

/** #2 Delta Surge — N consecutive bar-to-bar delta increases/decreases. */
export class DeltaSurgeDetector {
  readonly markers: SurgeMarker[] = [];
  private prev?: number;
  private up = 0;
  private down = 0;
  private firedUp = false;
  private firedDown = false;

  constructor(private readonly c: Ctx) {}

  closeBar(bar: FootprintBar, ts: number): void {
    const o = this.c.s.deltaSurge;
    const d = bar.delta;
    if (this.prev !== undefined) {
      if (d > this.prev) {
        this.up++;
        this.down = 0;
        this.firedDown = false;
      } else if (d < this.prev) {
        this.down++;
        this.up = 0;
        this.firedUp = false;
      } else {
        this.up = this.down = 0;
        this.firedUp = this.firedDown = false;
      }
    }
    this.prev = d;
    const n = Math.max(1, Math.round(o.bars));
    const bigEnough = Math.abs(d) >= o.minDelta;
    if (this.up >= n && !this.firedUp && bigEnough && (!o.requireSign || d > 0)) {
      this.firedUp = true;
      this.markers.push({ barStart: bar.start, createdAt: bar.start, dir: 'bull', price: bar.low, delta: d, streak: this.up });
      this.c.alert('deltaSurge', ts, `Delta surge up: ${this.up} rising bars, Δ ${fmt(d)}`);
    }
    if (this.down >= n && !this.firedDown && bigEnough && (!o.requireSign || d < 0)) {
      this.firedDown = true;
      this.markers.push({ barStart: bar.start, createdAt: bar.start, dir: 'bear', price: bar.high, delta: d, streak: this.down });
      this.c.alert('deltaSurge', ts, `Delta surge down: ${this.down} falling bars, Δ ${fmt(d)}`);
    }
    cap(this.markers, 2000);
  }
}

/** #3 HVN Levels — HVNs of the session/rolling profile + touch-and-reject reactions. */
export class HvnDetector {
  levels: HvnLevel[] = [];
  readonly reactions: HvnReaction[] = [];
  readonly profile = new VolumeProfile();
  private readonly rolling: FootprintBar[] = [];
  private session?: string;
  private barIdx = 0;
  private readonly lastReact = new Map<number, number>();

  constructor(
    private readonly c: Ctx,
    private readonly sessionKeyOf: (bar: FootprintBar) => string,
  ) {}

  closeBar(bar: FootprintBar, ts: number): void {
    const o = this.c.s.hvnLevels;
    const g = this.c.grid;
    this.barIdx++;
    // 1. Reactions against the levels known BEFORE this bar (the bar's own volume can't create its own level).
    const tol = o.rejectRows * g.rowSize;
    for (const L of this.levels) {
      const last = this.lastReact.get(L.row) ?? -Infinity;
      if (this.barIdx - last < o.cooldownBars) continue;
      let dir: Dir | undefined;
      if (bar.low <= L.price && bar.open >= L.price && bar.close >= L.price + tol) dir = 'bull';
      else if (bar.high >= L.price && bar.open <= L.price && bar.close <= L.price - tol) dir = 'bear';
      if (!dir) continue;
      this.lastReact.set(L.row, this.barIdx);
      this.reactions.push({ barStart: bar.start, createdAt: bar.start, price: L.price, dir });
      this.c.alert('hvnLevels', ts, `HVN ${dir === 'bull' ? 'support held' : 'resistance rejected'} @ ${L.price}`);
    }
    cap(this.reactions, 1000);

    // 2. Update the profile.
    if (o.mode === 'session') {
      const key = this.sessionKeyOf(bar);
      if (key !== this.session) {
        this.session = key;
        this.profile.rows.clear();
        this.profile.total = 0;
      }
      this.profile.addBar(bar);
    } else {
      this.rolling.push(bar);
      this.profile.addBar(bar);
      while (this.rolling.length > Math.max(1, o.rollingBars)) {
        const old = this.rolling.shift()!;
        for (const [row, l] of old.levels) {
          const p = this.profile.rows.get(row);
          if (!p) continue;
          p.bid -= l.bid;
          p.ask -= l.ask;
          this.profile.total -= l.bid + l.ask;
          if (p.bid + p.ask <= 1e-9) this.profile.rows.delete(row);
        }
      }
    }

    // 3. Recompute levels.
    const nodes = volumeNodes(this.profile, { smoothing: Math.max(1, Math.round(this.profile.rows.size / 40)), minProminence: 0.3 });
    this.levels = nodes
      .filter((n) => n.kind === 'HVN')
      .sort((a, b) => b.strength - a.strength)
      .slice(0, Math.max(1, o.maxLevels))
      .map((n) => ({ row: n.row, price: g.price(n.row), strength: n.strength }));
  }
}

/** #4 Imbalance Zones — stacked diagonal imbalances → S/R zones extended until touched. */
export class ImbZoneDetector {
  zones: ImbZone[] = [];
  private nextId = 1;

  constructor(private readonly c: Ctx) {}

  private touch(z: ImbZone, ts: number): void {
    z.touchedTs = ts;
    this.c.alert('imbZones', ts, `Price touched ${z.side} imbalance zone ${this.c.grid.price(z.fromRow)}–${this.c.grid.price(z.toRow)} (${z.count} rows, ${fmt(z.ratio)}×)`);
  }

  onTradeRow(row: number, ts: number): void {
    let removed = false;
    for (const z of this.zones) {
      if (z.touchedTs === undefined && row >= z.fromRow && row <= z.toRow) {
        this.touch(z, ts);
        removed = true;
      }
    }
    if (removed && !this.c.s.imbZones.keepTouched) this.zones = this.zones.filter((z) => z.touchedTs === undefined);
  }

  closeBar(bar: FootprintBar): void {
    const o = this.c.s.imbZones;
    const g = this.c.grid;
    const lo = g.row(bar.low);
    const hi = g.row(bar.high);
    // Bar-range touch for zones from earlier bars (covers bar-only input without trades).
    for (const z of this.zones) if (z.touchedTs === undefined && z.barStart < bar.start && lo <= z.toRow && hi >= z.fromRow) this.touch(z, bar.start);
    if (!o.keepTouched) this.zones = this.zones.filter((z) => z.touchedTs === undefined);

    const imbs = findImbalances(bar, { ratio: o.ratio, minVolume: o.minVolume });
    for (const st of stackedImbalances(imbs, Math.max(2, Math.round(o.stack)))) {
      const cells = imbs.filter((i) => i.side === st.side && i.row >= st.from && i.row <= st.to);
      const volume = cells.reduce((s, i) => s + i.volume, 0);
      const ratio = cells.reduce((s, i) => s + Math.min(99, i.ratio), 0) / cells.length;
      const share = bar.volume > 0 ? volume / bar.volume : 0;
      // Strength 0..1: longer stack, higher ratio and larger share of the bar's volume all add.
      const strength = Math.min(1, 0.3 + 0.15 * (st.count - o.stack) + 0.25 * Math.min(1, ratio / (o.ratio * 3)) + 0.3 * Math.min(1, share * 2));
      this.zones.push({
        id: this.nextId++,
        side: st.side,
        fromRow: st.from,
        toRow: st.to,
        bottom: g.price(st.from) - g.rowSize / 2,
        top: g.price(st.to) + g.rowSize / 2,
        barStart: bar.start,
        createdAt: bar.start,
        ratio,
        volume,
        count: st.count,
        strength,
      });
    }
    // Drop the oldest untouched zones first, then the oldest touched ones.
    while (this.zones.length > o.maxZones) {
      const i = this.zones.findIndex((z) => z.touchedTs !== undefined);
      this.zones.splice(i >= 0 ? i : 0, 1);
    }
  }
}

/** #5 Directional POC Pivots. */
export class DirPocDetector {
  levels: PocLevel[] = [];
  private readonly hist: Array<{ start: number; row: number; share: number }> = [];

  constructor(private readonly c: Ctx) {}

  private revisit(L: PocLevel, ts: number): void {
    L.revisitedTs = ts;
    this.c.alert('dirPoc', ts, `Price revisited ${L.dir === 'bull' ? 'bullish' : 'bearish'} directional POC @ ${L.price}`);
  }

  onTradeRow(row: number, ts: number): void {
    for (const L of this.levels) if (L.revisitedTs === undefined && L.row === row) this.revisit(L, ts);
  }

  closeBar(bar: FootprintBar, ts: number): void {
    const o = this.c.s.dirPoc;
    const g = this.c.grid;
    const lo = g.row(bar.low);
    const hi = g.row(bar.high);
    for (const L of this.levels) if (L.revisitedTs === undefined && L.createdAt < bar.start && lo <= L.row && hi >= L.row) this.revisit(L, bar.start);

    const poc = barPoc(bar);
    if (poc === undefined) return;
    const pl = bar.levels.get(poc)!;
    const pv = pl.ask + pl.bid;
    const share = bar.volume > 0 ? pv / bar.volume : 0;
    this.hist.push({ start: bar.start, row: poc, share });
    cap(this.hist, 200);

    const add = (L: Omit<PocLevel, 'createdAt' | 'price'>) => {
      this.levels.push({ ...L, price: g.price(L.row), createdAt: bar.start });
      this.c.alert('dirPoc', ts, `${L.dir === 'bull' ? 'Bullish' : 'Bearish'} directional POC (${L.reason}) @ ${g.price(L.row)}`);
    };

    // A. POC at the bar extreme with one-sided flow at the POC in the same direction as the bar delta.
    if (o.useExtreme && hi - lo + 1 >= o.minRangeRows && share >= o.minPocShare && pv > 0) {
      const pocDelta = (pl.ask - pl.bid) / pv;
      const atTop = poc >= hi - o.edgeRows;
      const atBottom = poc <= lo + o.edgeRows;
      if (atTop && !atBottom && pocDelta >= o.minPocDelta && bar.delta > 0) add({ barStart: bar.start, row: poc, dir: 'bull', reason: 'extreme' });
      else if (atBottom && !atTop && pocDelta <= -o.minPocDelta && bar.delta < 0) add({ barStart: bar.start, row: poc, dir: 'bear', reason: 'extreme' });
    }

    // B. POC swing pivot, confirmed `s` bars later (drawn at the pivot bar).
    const s = Math.max(1, Math.round(o.pivotStrength));
    const i = this.hist.length - 1 - s;
    if (o.usePivots && i >= s) {
      const rows = this.hist.map((h) => h.row);
      const h = this.hist[i];
      if (h.share >= o.minPocShare) {
        const dup = (row: number) => this.levels.some((L) => L.barStart === h.start && L.row === row);
        if (isPivotHigh(rows, i, s, s) && !dup(h.row)) add({ barStart: h.start, row: h.row, dir: 'bear', reason: 'pivot' });
        else if (isPivotLow(rows, i, s, s) && !dup(h.row)) add({ barStart: h.start, row: h.row, dir: 'bull', reason: 'pivot' });
      }
    }
    cap(this.levels, 300);
  }
}

/** #6 Pressure Toolkit — bubbles, absorption dots/lines, round-number tracking (big trades come from #1). */
export class PressureDetector {
  readonly bubbles: PressureBubble[] = [];
  readonly absorptions: AbsorptionLine[] = [];
  readonly crosses: RoundCross[] = [];
  roundStep = 0;
  /** Unbroken absorption lines (checked on every price change). */
  private live: AbsorptionLine[] = [];
  private readonly cellWin: number[][] = [];
  private lastPrice?: number;
  private readonly lastCrossAlert = new Map<number, number>();

  constructor(private readonly c: Ctx) {}

  step(price: number): number {
    const o = this.c.s.pressure;
    if (o.roundStep > 0) return o.roundStep;
    if (!this.roundStep) this.roundStep = autoRoundStep(price);
    return this.roundStep;
  }

  onTrade(t: Trade): void {
    const o = this.c.s.pressure;
    const g = this.c.grid;
    if (this.live.length && t.price !== this.lastPrice) {
      const lim = o.absBreakRows * g.rowSize - 1e-9;
      let broke = false;
      for (const a of this.live) {
        if ((a.dir === 'bull' && t.price <= a.price - lim) || (a.dir === 'bear' && t.price >= a.price + lim)) {
          a.brokenTs = t.ts;
          broke = true;
          this.c.alert('pressure', t.ts, `Absorption ${a.dir === 'bull' ? 'support' : 'resistance'} @ ${a.price} broken`);
        }
      }
      if (broke) this.live = this.live.filter((a) => a.brokenTs === undefined);
    }
    const step = this.step(t.price);
    if (this.lastPrice !== undefined) {
      for (const level of roundCrossings(this.lastPrice, t.price, step)) {
        const dir = t.price > this.lastPrice ? 'up' : 'down';
        this.crosses.push({ ts: t.ts, level, dir });
        const last = this.lastCrossAlert.get(level) ?? -Infinity;
        if (t.ts - last >= 60_000 && o.roundLevels) {
          this.lastCrossAlert.set(level, t.ts);
          this.c.alert('pressure', t.ts, `Price crossed round level ${level} ${dir}`);
        }
      }
      cap(this.crosses, 100);
    }
    this.lastPrice = t.price;
  }

  closeBar(bar: FootprintBar, ts: number): void {
    const o = this.c.s.pressure;
    const g = this.c.grid;
    // Bubbles: per-cell aggressive volume vs the percentile of all cells in the window (incl. this bar).
    const cells: Array<{ row: number; side: Side; v: number }> = [];
    for (const [row, l] of bar.levels) {
      if (l.ask > 0) cells.push({ row, side: 'buy', v: l.ask });
      if (l.bid > 0) cells.push({ row, side: 'sell', v: l.bid });
    }
    this.cellWin.push(cells.map((c) => c.v));
    cap(this.cellWin, Math.max(1, o.bubbleLookback));
    const pop = this.cellWin.flat().sort((a, b) => a - b);
    if (pop.length >= 20) {
      const thr = percentile(pop, o.percentile);
      cells
        .filter((c) => c.v >= thr)
        .sort((a, b) => b.v - a.v)
        .slice(0, Math.max(1, o.bubblesPerBar))
        .forEach((c) => this.bubbles.push({ barStart: bar.start, createdAt: bar.start, price: g.price(c.row), side: c.side, volume: c.v }));
      cap(this.bubbles, 3000);
    }
    // Bar-range break check for lines from earlier bars.
    const lim = o.absBreakRows * g.rowSize - 1e-9;
    for (const a of this.live) {
      if (a.createdAt >= bar.start) continue;
      if ((a.dir === 'bull' && bar.low <= a.price - lim) || (a.dir === 'bear' && bar.high >= a.price + lim)) a.brokenTs = bar.start;
    }
    const sig = footprintAbsorption(bar, g);
    if (sig) {
      const dir: Dir = sig.bias === 'bullish' ? 'bull' : 'bear';
      const price = g.price(sig.row);
      const line: AbsorptionLine = { barStart: bar.start, createdAt: bar.start, price, dir, volume: sig.volume };
      this.absorptions.push(line);
      this.live.push(line);
      this.c.alert('pressure', ts, `${dir === 'bull' ? 'Bullish (sell) ' : 'Bearish (buy) '}absorption ${fmt(sig.volume)} @ ${price}`);
    }
    cap(this.absorptions, 500);
    const kept = new Set(this.absorptions);
    this.live = this.live.filter((a) => a.brokenTs === undefined && kept.has(a));
  }
}

/** #7 Pulse Arrows — four bid/ask signal types merged into one arrow per bar and direction. */
export class PulseDetector {
  readonly arrows: PulseArrow[] = [];
  private readonly hist: Array<{ delta: number; high: number; low: number; cvd: number }> = [];
  private cvd = 0;

  constructor(private readonly c: Ctx) {}

  closeBar(bar: FootprintBar, ts: number): void {
    const o = this.c.s.pulse;
    const sens = Math.max(0.1, o.sensitivity);
    const prior = this.hist;
    this.cvd += bar.delta;
    const bull: PulseType[] = [];
    const bear: PulseType[] = [];

    // 1. Delta flip: sign change vs previous bar, |Δ| ≥ (1.5/sens)·mean|Δ| of the prior 20 bars, body agrees.
    if (o.deltaFlip && prior.length >= 5) {
      const ref = prior.slice(-20);
      const avg = ref.reduce((s, h) => s + Math.abs(h.delta), 0) / ref.length;
      const prev = prior[prior.length - 1].delta;
      const need = (1.5 / sens) * avg;
      if (prev < 0 && bar.delta > 0 && bar.delta >= need && bar.close > bar.open) bull.push('deltaFlip');
      if (prev > 0 && bar.delta < 0 && -bar.delta >= need && bar.close < bar.open) bear.push('deltaFlip');
    }
    // 2. Stacked imbalance: ≥3 stacked rows at ratio max(1.5, 3/sens), only on one side, body agrees.
    if (o.stackedImb) {
      const st = stackedImbalances(findImbalances(bar, { ratio: Math.max(1.5, 3 / sens), minVolume: 1 }), 3);
      const buys = st.some((x) => x.side === 'buy');
      const sells = st.some((x) => x.side === 'sell');
      if (buys && !sells && bar.close > bar.open) bull.push('stackedImb');
      if (sells && !buys && bar.close < bar.open) bear.push('stackedImb');
    }
    // 3. Absorption at the bar extreme (src/core/absorption footprintAbsorption).
    if (o.absorption) {
      const sig = footprintAbsorption(bar, this.c.grid, { minShare: 0.35 / sens });
      if (sig?.bias === 'bullish') bull.push('absorption');
      if (sig?.bias === 'bearish') bear.push('absorption');
    }
    // 4. CVD divergence: new L-bar price extreme that cumulative delta does not confirm.
    const L = Math.max(2, Math.round(o.divLookback));
    if (o.cvdDiv && prior.length >= L) {
      const ref = prior.slice(-L);
      const maxH = Math.max(...ref.map((h) => h.high));
      const minL = Math.min(...ref.map((h) => h.low));
      const maxC = Math.max(...ref.map((h) => h.cvd));
      const minC = Math.min(...ref.map((h) => h.cvd));
      if (bar.high > maxH && this.cvd <= maxC) bear.push('cvdDiv');
      if (bar.low < minL && this.cvd >= minC) bull.push('cvdDiv');
    }
    prior.push({ delta: bar.delta, high: bar.high, low: bar.low, cvd: this.cvd });
    cap(prior, 200);

    const names: Record<PulseType, string> = { deltaFlip: 'delta flip', stackedImb: 'stacked imbalance', absorption: 'absorption', cvdDiv: 'CVD divergence' };
    // Conflicting directions on one bar cancel out.
    if (bull.length && !bear.length) {
      this.arrows.push({ barStart: bar.start, createdAt: bar.start, dir: 'bull', price: bar.low, types: bull });
      this.c.alert('pulse', ts, `Bullish pulse: ${bull.map((t) => names[t]).join(' + ')}`);
    } else if (bear.length && !bull.length) {
      this.arrows.push({ barStart: bar.start, createdAt: bar.start, dir: 'bear', price: bar.high, types: bear });
      this.c.alert('pulse', ts, `Bearish pulse: ${bear.map((t) => names[t]).join(' + ')}`);
    }
    cap(this.arrows, 2000);
  }
}

/** #8 Naked Swing Levels — fractal swing highs/lows that price has not traded back to. */
export class NakedSwingDetector {
  levels: SwingLevel[] = [];
  private readonly highs: number[] = [];
  private readonly lows: number[] = [];
  private readonly starts: number[] = [];

  constructor(private readonly c: Ctx) {}

  onTrade(price: number, ts: number): void {
    for (const L of this.levels) {
      if (L.state !== 'naked') continue;
      if ((L.kind === 'high' && price >= L.price) || (L.kind === 'low' && price <= L.price)) {
        L.state = 'touched';
        L.touchedTs = ts;
      }
    }
  }

  closeBar(bar: FootprintBar, ts: number): void {
    const o = this.c.s.nakedSwings;
    for (const L of this.levels) {
      if (L.createdAt >= bar.start) continue;
      const up = L.kind === 'high';
      const reached = up ? bar.high >= L.price : bar.low <= L.price;
      const beyond = up ? bar.close > L.price : bar.close < L.price;
      if (L.state === 'naked' && reached) {
        L.state = 'touched';
        L.touchedTs = bar.start;
      }
      if (L.state === 'touched' && beyond) {
        L.state = 'broken';
        L.brokenAt = bar.start;
        this.c.alert('nakedSwings', ts, `Breakout ${up ? 'above naked swing high' : 'below naked swing low'} ${L.price}`);
      } else if (L.state === 'broken' && L.brokenAt! < bar.start) {
        const back = up ? bar.low <= L.price : bar.high >= L.price;
        if (back && beyond) {
          L.state = 'retested';
          this.c.alert('nakedSwings', ts, `Retest held at former swing ${up ? 'high' : 'low'} ${L.price}`);
        }
      }
    }
    this.highs.push(bar.high);
    this.lows.push(bar.low);
    this.starts.push(bar.start);
    if (this.highs.length > 400) {
      this.highs.shift();
      this.lows.shift();
      this.starts.shift();
    }
    const n = Math.max(1, Math.round(o.strength));
    const i = this.highs.length - 1 - n;
    if (i >= n) {
      const add = (kind: 'high' | 'low', price: number) => {
        // Equal prices in the confirmation bars already touched the level.
        let touched = false;
        for (let j = i + 1; j < this.highs.length; j++) if (kind === 'high' ? this.highs[j] >= price : this.lows[j] <= price) touched = true;
        this.levels.push({ barStart: this.starts[i], createdAt: bar.start, price, kind, state: touched ? 'touched' : 'naked', touchedTs: touched ? bar.start : undefined });
      };
      if (isPivotHigh(this.highs, i, n, n)) add('high', this.highs[i]);
      if (isPivotLow(this.lows, i, n, n)) add('low', this.lows[i]);
    }
    // Prune: retested levels are finished; keep at most maxLevels naked and maxLevels non-naked per side (oldest dropped).
    this.levels = this.levels.filter((L) => L.state !== 'retested');
    for (const kind of ['high', 'low'] as const) {
      for (const naked of [true, false]) {
        const group = this.levels.filter((L) => L.kind === kind && (L.state === 'naked') === naked);
        const extra = group.length - Math.max(1, o.maxLevels);
        if (extra > 0) {
          const drop = new Set(group.slice(0, extra));
          this.levels = this.levels.filter((L) => !drop.has(L));
        }
      }
    }
  }
}

// ───────────────────────────────────────── Suite ─────────────────────────────────────────

export interface SuiteOptions {
  /** Session key per bar for HVN 'session' mode (default: UTC date). */
  sessionKeyOf?: (bar: FootprintBar) => string;
  /** Closed bars kept for rebuild(). Default 2000. */
  maxHistory?: number;
  /** True when the feed is a crypto venue (big prints' auto k = 2.5 instead of 2). Default: false. */
  isCrypto?: () => boolean;
}

const utcDay = (bar: FootprintBar) => new Date(bar.start).toISOString().slice(0, 10);

export class OrderflowSuite {
  settings: SuiteSettings;
  grid: PriceGrid;
  onAlert?: (a: SuiteAlert) => void;

  bigPrints!: BigPrintDetector;
  deltaSurge!: DeltaSurgeDetector;
  hvn!: HvnDetector;
  imbZones!: ImbZoneDetector;
  dirPoc!: DirPocDetector;
  pressure!: PressureDetector;
  pulse!: PulseDetector;
  naked!: NakedSwingDetector;

  /** Closed bars + their raw prints [ts, price, size, side(1 buy / 0 sell)]×n, oldest first. */
  private history: Array<{ bar: FootprintBar; prints: number[] }> = [];
  private cur?: FootprintBar;
  private curPrints: number[] = [];
  private lastRow?: number;
  private silent = false;
  private readonly opts: Required<SuiteOptions>;
  /** Bumped whenever results change (renderer cache key). */
  version = 0;

  constructor(grid: PriceGrid, settings: SuiteSettings = defaultSuiteSettings(), opts: SuiteOptions = {}) {
    this.grid = grid;
    this.settings = settings;
    this.opts = { sessionKeyOf: opts.sessionKeyOf ?? utcDay, maxHistory: opts.maxHistory ?? 2000, isCrypto: opts.isCrypto ?? (() => false) };
    this.makeDetectors();
  }

  private makeDetectors(): void {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const ctx: Ctx = {
      grid: this.grid,
      // Getter: settings may be replaced wholesale and detectors must see the live object.
      get s() {
        return self.settings;
      },
      crypto: () => this.opts.isCrypto(),
      alert: (source, ts, text, extraGate) => {
        if (this.silent || !this.onAlert) return;
        const s = this.settings[source];
        if ((s.enabled && s.alerts) || extraGate) this.onAlert({ ts, source, text });
      },
    };
    this.bigPrints = new BigPrintDetector(ctx);
    this.deltaSurge = new DeltaSurgeDetector(ctx);
    this.hvn = new HvnDetector(ctx, (b) => this.opts.sessionKeyOf(b));
    this.imbZones = new ImbZoneDetector(ctx);
    this.dirPoc = new DirPocDetector(ctx);
    this.pressure = new PressureDetector(ctx);
    this.pulse = new PulseDetector(ctx);
    this.naked = new NakedSwingDetector(ctx);
    this.lastRow = undefined;
    this.version++;
  }

  /** Clears everything (new feed/symbol). */
  reset(grid: PriceGrid = this.grid): void {
    this.grid = grid;
    this.history = [];
    this.cur = undefined;
    this.curPrints = [];
    this.makeDetectors();
  }

  /** Bars already closed before the suite was attached (no prints known). */
  seed(closed: readonly FootprintBar[]): void {
    this.silent = true;
    try {
      for (const b of closed) this.closeBar(b);
    } finally {
      this.silent = false;
    }
  }

  get closedCount(): number {
    return this.history.length;
  }

  /** Live trade. `bar` is the (forming) footprint bar the trade belongs to. */
  onTrade(t: Trade, bar: FootprintBar): void {
    if (this.cur && bar !== this.cur) {
      if (bar.start < this.cur.start) return; // late print for an already-closed bar
      this.closeBar(this.cur, t.ts);
    }
    this.cur = bar;
    this.curPrints.push(t.ts, t.price, t.size, t.side === 'buy' ? 1 : 0);
    this.applyTrade(t);
  }

  private applyTrade(t: Trade): void {
    this.bigPrints.onTrade(t);
    this.pressure.onTrade(t);
    const row = this.grid.row(t.price);
    if (row !== this.lastRow) {
      this.lastRow = row;
      this.imbZones.onTradeRow(row, t.ts);
      this.dirPoc.onTradeRow(row, t.ts);
      this.naked.onTrade(t.price, t.ts);
    }
    this.version++;
  }

  /** Runs every bar-close detector on a closed bar. */
  closeBar(bar: FootprintBar, ts = bar.start): void {
    if (this.cur === bar) this.cur = undefined;
    const prints = this.curPrints;
    this.curPrints = [];
    this.history.push({ bar, prints });
    if (this.history.length > this.opts.maxHistory) this.history.shift();
    this.bigPrints.closeBar(bar, ts);
    this.deltaSurge.closeBar(bar, ts);
    this.hvn.closeBar(bar, ts);
    this.imbZones.closeBar(bar);
    this.dirPoc.closeBar(bar, ts);
    this.pressure.closeBar(bar, ts);
    this.pulse.closeBar(bar, ts);
    this.naked.closeBar(bar, ts);
    this.version++;
  }

  /** Replays the stored history with the current settings (after a settings change). Alerts are muted. */
  rebuild(): void {
    const hist = this.history;
    const cur = this.cur;
    const curPrints = this.curPrints;
    this.history = [];
    this.cur = undefined;
    this.curPrints = [];
    this.makeDetectors();
    this.silent = true;
    try {
      const replay = (p: number[]) => {
        for (let i = 0; i < p.length; i += 4) {
          const t: Trade = { ts: p[i], price: p[i + 1], size: p[i + 2], side: p[i + 3] ? 'buy' : 'sell' };
          this.curPrints.push(p[i], p[i + 1], p[i + 2], p[i + 3]);
          this.applyTrade(t);
        }
      };
      for (const h of hist) {
        replay(h.prints);
        this.closeBar(h.bar);
      }
      if (cur) {
        this.cur = cur;
        replay(curPrints);
      }
    } finally {
      this.silent = false;
    }
  }
}
