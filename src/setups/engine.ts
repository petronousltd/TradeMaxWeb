/**
 * SetupEngine: runs the enabled setup detectors over one or more bar streams (the live chart + watchlist rows),
 * dedupes their signals, sizes the risk, filters, tracks each setup through its life cycle and keeps a capped,
 * persisted outcome history with live per-detector statistics.
 *
 *   forming ──(detector reports triggered)──▶ triggered ──(entry fills)──▶ … ──▶ won | lost | closed
 *      │                                        │
 *      └─▶ invalidated (close beyond stop)      └─▶ expired (entry not reached within expiresInBars)
 *      └─▶ expired (no trigger within expiresInBars)
 *
 * Fills and exits use src/setups/sim.ts — the same rules as the backtester (worst case: stop before target inside
 * one bar). Live chart streams advance on every trade print; history-polled streams advance on closed bars only,
 * exactly like a backtest.
 */
import { capReason } from './exposure';
import { candleExpansion } from '../indicators/expansion';
import { expansionGateFor } from './quantStudy';
import { inWindow } from '../core/session';
import { FootprintBar } from '../core/types';
import { equityCurveFilter, sizePosition, SizingResult } from './money';
import { DEFAULT_EXIT, ExitModel, OHLC, openTrade, rStats, RStats, SimTrade, stepTrade, closeTrade } from './sim';
import { BigPrintMark, defaults, Detector, Dir, Params, RiskClass, SBar, SetupContext, SetupSignal, SetupState } from './types';

// ── Settings ─────────────────────────────────────────────────────────────────

export interface EngineSettings {
  account: number;
  /** % of account risked per signal. */
  riskPct: number;
  /** $ per 1.0 price move per unit (contract multiplier). */
  pointValue: number;
  /** $ per tick per unit; when > 0 it overrides pointValue (pointValue = tickValue ÷ tick). */
  tickValue: number;
  lotStep: number;
  minQty: number;
  /** 0 = no cap. */
  maxQty: number;
  minScore: number;
  /** Minimum reward:risk to the furthest target. */
  minRR: number;
  maxPerHour: number;
  htfFilter: boolean;
  /** Higher timeframe = this × chart timeframe. */
  htfMult: number;
  regime: 'any' | 'trend' | 'range';
  /** Skip every setup when the candle expansion forecast expects a quiet next bar (study: all families did better before big bars). */
  expansionFilter: boolean;
  session: { on: boolean; start: string; minutes: number };
  exit: ExitModel;
  /** Run detectors on the forming bar (≤ 1×/s) to show setups before they trigger. */
  formingAlerts: boolean;
  /** Closed bars handed to detectors (the backtester uses the same window). */
  window: number;
  equityPause: boolean;
  equityMa: number;
  /** Forming / unfilled setups expire after this many bars when the detector gives none. */
  defaultExpiry: number;
  /** Round-trip costs for backtests and stats, in ticks. */
  costTicks: number;
  /** Portfolio cap: live setups working at once (0 = no cap); more are tracked as shadow trades. */
  maxOpen: number;
  /** Portfolio cap per correlation group (a currency, crypto, equities…; see exposure.ts). 0 = off. */
  maxPerExposure: number;
}

export const DEFAULT_SETTINGS: EngineSettings = {
  account: 10_000,
  riskPct: 1,
  pointValue: 1,
  tickValue: 0,
  lotStep: 0.001,
  minQty: 0,
  maxQty: 0,
  minScore: 50,
  minRR: 1.5,
  maxPerHour: 6,
  htfFilter: false,
  htfMult: 4,
  regime: 'any',
  session: { on: false, start: '09:30', minutes: 390 },
  exit: { ...DEFAULT_EXIT },
  formingAlerts: true,
  window: 600,
  equityPause: false,
  equityMa: 10,
  defaultExpiry: 5,
  costTicks: 2,
  maxOpen: 5,
  maxPerExposure: 2,
  expansionFilter: false,
};

// ── Risk plan ────────────────────────────────────────────────────────────────

export interface TargetPlan {
  price: number;
  /** Reward:risk of this target. */
  r: number;
  rewardUsd: number;
}

export interface RiskPlan extends SizingResult {
  pointValue: number;
  targets: TargetPlan[];
  /** R:R of the furthest target. */
  rrMax: number;
}

export function effectivePointValue(s: Pick<EngineSettings, 'pointValue' | 'tickValue'>, tick: number): number {
  return s.tickValue > 0 && tick > 0 ? s.tickValue / tick : s.pointValue;
}

/** Position size, $ risk and R:R per target for a signal. */
export function planRisk(sig: Pick<SetupSignal, 'dir' | 'entry' | 'stop' | 'targets'>, s: EngineSettings, tick: number): RiskPlan {
  const pv = effectivePointValue(s, tick);
  const entry = sig.entry.price;
  const sz = sizePosition({ account: s.account, riskPct: s.riskPct, entry, stop: sig.stop, pointValue: pv, lotStep: s.lotStep, minQty: s.minQty || undefined, maxQty: s.maxQty || undefined });
  const risk = Math.abs(entry - sig.stop);
  const sgn = sig.dir === 'long' ? 1 : -1;
  const targets = sig.targets.map((p) => {
    const r = risk > 0 ? ((p - entry) * sgn) / risk : 0;
    return { price: p, r, rewardUsd: (p - entry) * sgn * pv * sz.qty };
  });
  return { ...sz, pointValue: pv, targets, rrMax: targets.length ? Math.max(...targets.map((t) => t.r)) : 0 };
}

/** Sanity checks every signal must pass (stop on the losing side, targets on the winning side). */
export function validSignal(sig: SetupSignal): string | undefined {
  const e = sig.entry.price;
  if (![e, sig.stop, ...sig.targets].every(Number.isFinite)) return 'non-finite price';
  if (!sig.targets.length) return 'no target';
  const long = sig.dir === 'long';
  if (long ? sig.stop >= e : sig.stop <= e) return 'stop on the wrong side';
  if (sig.targets.some((t) => (long ? t <= e : t >= e))) return 'target on the wrong side';
  return undefined;
}

// ── Bars ─────────────────────────────────────────────────────────────────────

export function fpToSBar(b: FootprintBar): SBar {
  return { t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta, approx: b.approx };
}

/** Resamples bars into groups of tfMs × mult (bucketed by time). */
export function resampleBars(bars: readonly SBar[], tfMs: number, mult: number): SBar[] {
  const span = tfMs * Math.max(1, mult);
  const out: SBar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.t / span) * span;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
      last.v += b.v;
      if (b.delta !== undefined) last.delta = (last.delta ?? 0) + b.delta;
      last.approx = last.approx || b.approx;
    } else out.push({ ...b, t });
  }
  return out;
}

/** Kaufman efficiency ratio over the last n closes (1 = straight line, 0 = noise). */
export function efficiencyRatio(bars: readonly SBar[], n = 20): number {
  if (bars.length <= n) return NaN;
  const end = bars.length - 1;
  let path = 0;
  for (let i = end - n + 1; i <= end; i++) path += Math.abs(bars[i].c - bars[i - 1].c);
  return path > 0 ? Math.abs(bars[end].c - bars[end - n].c) / path : 0;
}

function ema(values: readonly number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  let e = values[0];
  for (const v of values) out.push((e = out.length ? v * k + e * (1 - k) : v));
  return out;
}

/** HTF bias: +1 when the HTF close is above a rising EMA(20), −1 below a falling one, 0 otherwise / not enough data. */
export function htfBias(htf: readonly SBar[]): -1 | 0 | 1 {
  if (htf.length < 22) return 0;
  const e = ema(htf.map((b) => b.c), 20);
  const c = htf[htf.length - 1].c;
  const now = e[e.length - 1];
  const prev = e[e.length - 2];
  if (c > now && now > prev) return 1;
  if (c < now && now < prev) return -1;
  return 0;
}

// ── Tracked setups ───────────────────────────────────────────────────────────

export const FINAL_STATES: ReadonlySet<SetupState> = new Set(['won', 'lost', 'closed', 'invalidated', 'expired']);

export interface Tracked {
  id: string;
  /** Stream key (venue|symbol|tf). */
  key: string;
  detector: string;
  name: string;
  family: string;
  risk: RiskClass;
  symbol: string;
  venue: string;
  tfMs: number;
  tick: number;
  /** Signal came from approximate (history-candle) bars. */
  approx: boolean;
  source: 'live' | 'history';
  signal: SetupSignal;
  state: SetupState;
  plan: RiskPlan;
  firstSeen: number;
  updatedAt: number;
  triggeredAt?: number;
  filled: boolean;
  fillPrice?: number;
  filledAt?: number;
  /** Closed bars since first seen / since triggered (for expiry). */
  barsWaiting: number;
  trade?: SimTrade;
  resultR?: number;
  closedAt?: number;
  /** Shadow setup: tracked but not alerted or traded (equity-curve pause or portfolio risk cap). */
  paused: boolean;
  /** Why it is a shadow setup. */
  pauseReason?: string;
  dismissed: boolean;
  note?: string;
}

export type EngineEventType = 'forming' | 'triggered' | 'filled' | 'tp' | 'be' | 'won' | 'lost' | 'closed' | 'invalidated' | 'expired';

export interface EngineEvent {
  type: EngineEventType;
  setup: Tracked;
  /** Target index for 'tp'. */
  index?: number;
  price?: number;
  ts: number;
}

/** Outcome history record (persisted). */
export interface HistoryRecord {
  id: string;
  detector: string;
  name: string;
  symbol: string;
  venue: string;
  tfMs: number;
  dir: Dir;
  state: SetupState;
  score: number;
  entryType: 'market' | 'limit' | 'stop';
  entry: number;
  fill?: number;
  stop: number;
  targets: number[];
  resultR?: number;
  mfeR?: number;
  maeR?: number;
  barsHeld?: number;
  qty: number;
  riskUsd: number;
  firstSeen: number;
  closedAt: number;
  approx: boolean;
  paused: boolean;
  exitReason?: string;
}

export interface FilteredNote {
  ts: number;
  detector: string;
  symbol: string;
  dir: Dir;
  reason: string;
}

export interface StreamInput {
  key: string;
  symbol: string;
  venue: string;
  tfMs: number;
  tick: number;
  tz: string;
  /** Closed bars, oldest → newest. */
  closed: readonly SBar[];
  forming?: SBar;
  /** Stream clock (trade time for live feeds, Date.now() for polled history). */
  now: number;
  source: 'live' | 'history';
  /** Correlated market on the same timeframe (closed bars), for SMT-style divergence detectors. */
  peer?: { symbol: string; bars: readonly SBar[] };
  /** Footprint bars aligned 1:1 with `closed` (per-price volume for order-flow detectors). Ignored when misaligned. */
  fp?: readonly FootprintBar[];
}

/** Real big prints for a stream (from the order-flow suite), or undefined when it has none for that stream. */
export interface BigPrintFeed {
  markers: readonly BigPrintMark[];
  /** First bar time covered by real trade prints. */
  from?: number;
}
export type BigPrintSource = (stream: { key: string; symbol: string; venue: string; tfMs: number }) => BigPrintFeed | undefined;

export interface KV {
  get(k: string): string | null;
  set(k: string, v: string): void;
}

export function browserKV(): KV | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    return {
      get: (k) => {
        try {
          return localStorage.getItem(k);
        } catch {
          return null;
        }
      },
      set: (k, v) => {
        try {
          localStorage.setItem(k, v);
        } catch {
          /* quota / disabled */
        }
      },
    };
  } catch {
    return undefined;
  }
}

const K_SETTINGS = 'trademax.setups.settings.v1';
const K_ENABLED = 'trademax.setups.enabled.v1';
const K_PARAMS = 'trademax.setups.params.v1';
const K_MUTED = 'trademax.setups.muted.v1';
const K_HISTORY = 'trademax.setups.history.v1';
export const HISTORY_CAP = 1000;

interface StreamState {
  lastClosedT?: number;
  lastFormingRun: number;
  meta: StreamInput;
}

export class SetupEngine {
  settings: EngineSettings;
  readonly enabled = new Set<string>();
  readonly params: Record<string, Params> = {};
  readonly muted = new Set<string>();
  /** Detectors that may never produce signals (list C account killers / scams), id → reason. */
  readonly blocked = new Map<string, string>();
  readonly tracked = new Map<string, Tracked>();
  history: HistoryRecord[] = [];
  readonly filtered: FilteredNote[] = [];
  /** Timestamps of accepted alerts (for max signals per hour). */
  private readonly alertTimes: number[] = [];
  private readonly streams = new Map<string, StreamState>();
  private readonly listeners: Array<(e: EngineEvent) => void> = [];
  /** Bumped on every visible change (UI polls it). */
  version = 0;
  /** Errors thrown by detectors (id → message), shown in the UI instead of breaking the loop. */
  readonly errors = new Map<string, string>();

  constructor(
    public detectors: Detector[],
    private readonly kv: KV | undefined = browserKV(),
    settings?: Partial<EngineSettings>,
  ) {
    this.settings = { ...DEFAULT_SETTINGS, ...this.loadJson<Partial<EngineSettings>>(K_SETTINGS, {}), ...(settings ?? {}) };
    this.settings.exit = { ...DEFAULT_EXIT, ...(this.settings.exit ?? {}) };
    this.settings.session = { ...DEFAULT_SETTINGS.session, ...(this.settings.session ?? {}) };
    const en = this.loadJson<string[] | null>(K_ENABLED, null);
    if (en) for (const id of en) this.enabled.add(id);
    Object.assign(this.params, this.loadJson<Record<string, Params>>(K_PARAMS, {}));
    for (const id of this.loadJson<string[]>(K_MUTED, [])) this.muted.add(id);
    this.history = this.loadJson<HistoryRecord[]>(K_HISTORY, []).slice(-HISTORY_CAP);
    this.hasSavedEnabled = en !== null;
  }

  /** False until the user (or a preset) has chosen detectors once. */
  hasSavedEnabled: boolean;

  private bigPrintSource?: BigPrintSource;
  /**
   * Registration hook for real big-print markers (set by the UI from the order-flow suite; the engine never imports
   * UI). Called for live streams on every detector run; return undefined when the source has nothing for the stream.
   */
  setBigPrintSource(fn: BigPrintSource | undefined): void {
    this.bigPrintSource = fn;
  }

  private loadJson<T>(k: string, dflt: T): T {
    try {
      const raw = this.kv?.get(k);
      return raw ? (JSON.parse(raw) as T) : dflt;
    } catch {
      return dflt;
    }
  }

  saveSettings(): void {
    this.kv?.set(K_SETTINGS, JSON.stringify(this.settings));
    this.version++;
  }

  private saveEnabled(): void {
    this.hasSavedEnabled = true;
    this.kv?.set(K_ENABLED, JSON.stringify([...this.enabled]));
    this.kv?.set(K_MUTED, JSON.stringify([...this.muted]));
    this.version++;
  }

  saveParams(): void {
    this.kv?.set(K_PARAMS, JSON.stringify(this.params));
    this.version++;
  }

  private saveHistory(): void {
    if (this.history.length > HISTORY_CAP) this.history.splice(0, this.history.length - HISTORY_CAP);
    this.kv?.set(K_HISTORY, JSON.stringify(this.history));
  }

  clearHistory(): void {
    this.history = [];
    this.saveHistory();
    this.version++;
  }

  onEvent(cb: (e: EngineEvent) => void): () => void {
    this.listeners.push(cb);
    return () => {
      const i = this.listeners.indexOf(cb);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  private emit(e: EngineEvent): void {
    this.version++;
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* a broken listener must not stop the engine */
      }
    }
  }

  // ── Detector selection ─────────────────────────────────────────────────────

  detector(id: string): Detector | undefined {
    return this.detectors.find((d) => d.id === id);
  }

  paramsOf(d: Detector): Params {
    return { ...defaults(d), ...(this.params[d.id] ?? {}) };
  }

  /**
   * Enables / disables a detector. Account-killer detectors are refused unless `confirmKiller` is true
   * (the UI asks the user explicitly); presets and defaults never pass it.
   */
  setEnabled(id: string, on: boolean, opts: { confirmKiller?: boolean } = {}): boolean {
    const d = this.detector(id);
    if (on && this.blocked.has(id)) return false;
    if (on && d?.risk === 'account-killer' && !opts.confirmKiller) return false;
    if (on) this.enabled.add(id);
    else this.enabled.delete(id);
    this.saveEnabled();
    return true;
  }

  /** Replaces the enabled set with these ids, skipping account killers. */
  applyPreset(ids: readonly string[]): number {
    this.enabled.clear();
    for (const id of ids) {
      const d = this.detector(id);
      if (d && d.risk !== 'account-killer' && !this.blocked.has(id)) this.enabled.add(id);
    }
    this.saveEnabled();
    return this.enabled.size;
  }

  setMuted(id: string, on: boolean): void {
    if (on) this.muted.add(id);
    else this.muted.delete(id);
    this.saveEnabled();
  }

  /**
   * Optional extra filter per stream (e.g. "verified only": a strategy runs only on the venue / symbol / timeframe
   * where it was backtested at 70 %+). Gated strategies produce no signals, so alerts, paper and LIVE AUTO follow.
   */
  detectorGate?: (d: Detector, stream: { venue: string; symbol: string; tfMs: number; source: 'live' | 'history' }) => boolean;

  private activeDetectors(inp: { venue: string; symbol: string; tfMs: number; source: 'live' | 'history' }): Detector[] {
    const venue = inp.venue;
    return this.detectors.filter((d) => this.enabled.has(d.id) && !this.blocked.has(d.id) && (!d.venues || d.venues.includes(venue)) && (!this.detectorGate || this.detectorGate(d, inp)));
  }

  // ── Streams ────────────────────────────────────────────────────────────────

  /** Convenience for FootprintBar streams where the last bar is the forming one (live app bars). */
  updateFootprint(meta: Omit<StreamInput, 'closed' | 'forming'>, bars: readonly FootprintBar[], lastIsForming = true): void {
    const st = this.streams.get(meta.key);
    const n = bars.length;
    const closedN = lastIsForming ? n - 1 : n;
    const lastClosed = closedN > 0 ? bars[closedN - 1].start : undefined;
    const formingDue = this.settings.formingAlerts && lastIsForming && n > 0 && (!st || meta.now - st.lastFormingRun >= 1000 || meta.now < st.lastFormingRun);
    // Cheap exit: nothing closed and no forming run due.
    if (st && lastClosed === st.lastClosedT && !formingDue) return;
    const from = Math.max(0, closedN - this.settings.window);
    const closed: SBar[] = [];
    for (let i = from; i < closedN; i++) closed.push(fpToSBar(bars[i]));
    this.update({ ...meta, closed, fp: bars.slice(from, Math.max(from, closedN)), forming: lastIsForming && n ? fpToSBar(bars[n - 1]) : undefined });
  }

  /** Feeds a stream snapshot. Runs detectors at most once per bar close, plus ≤ 1×/s on the forming bar. */
  update(inp: StreamInput): void {
    let st = this.streams.get(inp.key);
    if (!st) {
      st = { lastFormingRun: -Infinity, meta: inp };
      this.streams.set(inp.key, st);
    }
    st.meta = inp;
    const trim = inp.closed.length > this.settings.window;
    const closed = trim ? inp.closed.slice(-this.settings.window) : inp.closed;
    if (inp.fp && inp.fp.length === inp.closed.length && trim) inp = { ...inp, fp: inp.fp.slice(-this.settings.window) };
    const last = closed[closed.length - 1];
    if (last && last.t !== st.lastClosedT) {
      const prevT = st.lastClosedT;
      // Bars closed since the previous update advance the tracked setups of this stream.
      if (prevT !== undefined) {
        const fresh = closed.filter((b) => b.t > prevT);
        for (const b of fresh) this.onClosedBar(inp, b);
      }
      st.lastClosedT = last.t;
      this.runDetectors(inp, closed, undefined, last.t);
      st.lastFormingRun = inp.now;
    } else if (inp.forming && this.settings.formingAlerts && (inp.now - st.lastFormingRun >= 1000 || inp.now < st.lastFormingRun)) {
      st.lastFormingRun = inp.now;
      this.runDetectors(inp, closed, inp.forming, last?.t);
    }
  }

  /** Live trade print for a stream: fills and exits of its setups. */
  onPrice(key: string, price: number, ts: number): void {
    for (const t of this.tracked.values()) {
      if (t.key !== key || t.source !== 'live' || FINAL_STATES.has(t.state) || t.state !== 'triggered') continue;
      this.advance(t, { t: ts, o: price, h: price, l: price, c: price }, ts, false);
    }
  }

  private onClosedBar(inp: StreamInput, b: SBar): void {
    for (const t of [...this.tracked.values()]) {
      if (t.key !== inp.key || FINAL_STATES.has(t.state)) continue;
      const long = t.signal.dir === 'long';
      // A forming setup is anchored to the bar that was forming: its own close already counts.
      if (t.state === 'forming' ? b.t < t.signal.barTime : b.t <= t.signal.barTime) continue;
      if (t.state === 'forming') {
        t.barsWaiting++;
        if (long ? b.c < t.signal.stop : b.c > t.signal.stop) this.finalize(t, 'invalidated', inp.now, `closed beyond ${t.signal.stop}`);
        else if (t.barsWaiting > (t.signal.expiresInBars ?? this.settings.defaultExpiry)) this.finalize(t, 'expired', inp.now, 'no trigger in time');
        continue;
      }
      // Triggered.
      if (!t.filled) {
        // History streams fill on bars; live streams fill on prints (but still expire on bars).
        if (t.source === 'history') this.advance(t, b, inp.now, true);
        if (!t.filled && !FINAL_STATES.has(t.state)) {
          t.barsWaiting++;
          if (long ? b.c < t.signal.stop : b.c > t.signal.stop) this.finalize(t, 'invalidated', inp.now, 'closed beyond the stop before entry');
          else if (t.barsWaiting >= (t.signal.expiresInBars ?? this.settings.defaultExpiry)) this.finalize(t, 'expired', inp.now, 'entry not reached in time');
        }
      } else if (t.source === 'history') this.advance(t, b, inp.now, true);
      // Live trades move on prints; a closed bar counts as one bar held (time stop), from the bar after the fill.
      else if (b.t > (t.filledAt ?? Infinity)) this.advance(t, { t: b.t, o: b.c, h: b.c, l: b.c, c: b.c }, inp.now, true);
    }
  }

  /** Fill + manage one setup with a bar (or a print as a degenerate bar). */
  private advance(t: Tracked, b: OHLC, now: number, isBar: boolean): void {
    const s = t.signal;
    const long = s.dir === 'long';
    let entryBar = false;
    if (!t.filled) {
      const px = s.entry.price;
      let fill: number | undefined;
      if (s.entry.type === 'market') fill = b.o;
      else if (s.entry.type === 'limit') {
        if (long ? b.l <= px : b.h >= px) fill = long ? Math.min(b.o, px) : Math.max(b.o, px);
      } else if (long ? b.h >= px : b.l <= px) fill = long ? Math.max(b.o, px) : Math.min(b.o, px);
      if (fill === undefined) return;
      // A gap through the stop before the fill makes the setup invalid instead of an instant loss.
      if (long ? fill <= s.stop : fill >= s.stop) {
        this.finalize(t, 'invalidated', now, 'price gapped through the stop before entry');
        return;
      }
      t.filled = true;
      t.fillPrice = fill;
      t.filledAt = b.t;
      const cost = this.settings.costTicks * t.tick;
      t.trade = openTrade(s.dir, fill, s.stop, s.targets, this.settings.exit, cost);
      // R:R in the plan is re-based on the actual fill.
      t.plan = planRisk({ ...s, entry: { ...s.entry, price: fill } }, this.settings, t.tick);
      this.emit({ type: 'filled', setup: t, price: fill, ts: now });
      entryBar = isBar && s.entry.type !== 'market';
    }
    const tr = t.trade!;
    for (const e of stepTrade(tr, b, this.settings.exit, entryBar, !isBar)) {
      if (e.kind === 'tp') this.emit({ type: 'tp', setup: t, index: e.index, price: e.price, ts: now });
      else if (e.kind === 'be') this.emit({ type: 'be', setup: t, price: e.price, ts: now });
    }
    if (tr.done) this.finishTrade(t, now);
    else this.version++;
  }

  private finishTrade(t: Tracked, now: number): void {
    const r = t.trade?.resultR ?? 0;
    t.resultR = r;
    this.finalize(t, r > 0.05 ? 'won' : r < -0.05 ? 'lost' : 'closed', now, t.trade?.exitReason);
  }

  private finalize(t: Tracked, state: SetupState, now: number, note?: string): void {
    t.state = state;
    t.closedAt = now;
    t.updatedAt = now;
    if (note) t.note = note;
    // Expired/invalidated forming setups that never triggered are not trades; record triggered ones only.
    if (t.triggeredAt !== undefined || t.filled) {
      const s = t.signal;
      this.history.push({
        id: t.id,
        detector: t.detector,
        name: t.name,
        symbol: t.symbol,
        venue: t.venue,
        tfMs: t.tfMs,
        dir: s.dir,
        state,
        score: s.score,
        entryType: s.entry.type,
        entry: s.entry.price,
        fill: t.fillPrice,
        stop: s.stop,
        targets: s.targets,
        resultR: t.filled ? t.resultR : undefined,
        mfeR: t.trade?.mfeR,
        maeR: t.trade?.maeR,
        barsHeld: t.trade?.bars,
        qty: t.plan.qty,
        riskUsd: t.plan.riskUsd,
        firstSeen: t.firstSeen,
        closedAt: now,
        approx: t.approx,
        paused: t.paused,
        exitReason: t.trade?.exitReason ?? note,
      });
      this.saveHistory();
    }
    this.emit({ type: state as EngineEventType, setup: t, ts: now });
  }

  // ── Detector runs ──────────────────────────────────────────────────────────

  private runDetectors(inp: StreamInput, closed: readonly SBar[], forming: SBar | undefined, lastClosedT: number | undefined): void {
    if (!closed.length) return;
    const htf = resampleBars(closed, inp.tfMs, this.settings.htfMult);
    const ctx: SetupContext = {
      symbol: inp.symbol,
      venue: inp.venue,
      tfMs: inp.tfMs,
      bars: closed as SBar[],
      forming,
      tick: inp.tick,
      tz: inp.tz,
      htf: { tfMs: inp.tfMs * this.settings.htfMult, bars: htf },
    };
    if (inp.peer?.bars.length) {
      // Only peer bars that closed by the stream's last close (no look-ahead), same window.
      const lastT = closed[closed.length - 1].t;
      const pb = inp.peer.bars.filter((b) => b.t <= lastT);
      ctx.peer = { symbol: inp.peer.symbol, bars: pb.length > this.settings.window ? pb.slice(-this.settings.window) : pb };
    }
    const fp = inp.fp;
    if (fp && fp.length === closed.length && fp[fp.length - 1].start === closed[closed.length - 1].t) ctx.fp = fp;
    if (inp.source === 'live' && this.bigPrintSource) {
      try {
        const bp = this.bigPrintSource({ key: inp.key, symbol: inp.symbol, venue: inp.venue, tfMs: inp.tfMs });
        if (bp) {
          ctx.bigPrints = bp.markers;
          if (bp.from !== undefined) ctx.bigPrintsFrom = bp.from;
        }
      } catch {
        /* a broken source never stops the detectors */
      }
    }
    for (const d of this.activeDetectors(inp)) {
      if (closed.length < d.minBars) continue;
      let sigs: SetupSignal[];
      try {
        sigs = d.detect(ctx, this.paramsOf(d));
        this.errors.delete(d.id);
      } catch (e) {
        this.errors.set(d.id, e instanceof Error ? e.message : String(e));
        continue;
      }
      for (const s of sigs) {
        // A forming run only contributes forming setups (triggers are confirmed on the close).
        if (forming && s.state !== 'forming') continue;
        this.ingest(inp, d, s, closed, htf, lastClosedT);
      }
    }
  }

  private filterReason(inp: StreamInput, s: SetupSignal, plan: RiskPlan, closed: readonly SBar[], htf: readonly SBar[], cap = true): string | undefined {
    const st = this.settings;
    if (s.score < st.minScore) return `score ${s.score} < ${st.minScore}`;
    if (plan.rrMax < st.minRR) return `R:R ${plan.rrMax.toFixed(2)} < ${st.minRR}`;
    if (st.session.on && !inWindow(s.barTime, inp.tz, st.session.start, st.session.minutes)) return 'outside session window';
    if (st.regime !== 'any') {
      const er = efficiencyRatio(closed, 20);
      if (Number.isFinite(er)) {
        if (st.regime === 'trend' && er < 0.3) return `regime: ranging (ER ${er.toFixed(2)})`;
        if (st.regime === 'range' && er >= 0.3) return `regime: trending (ER ${er.toFixed(2)})`;
      }
    }
    // Expansion: study setups gated to 'big' / 'quiet' next bars, and the optional skip-before-quiet filter.
    const gate = expansionGateFor(s.detector, inp.venue, inp.symbol, inp.tfMs);
    if (gate || st.expansionFilter) {
      const ex = candleExpansion(closed);
      const p = ex.pBig[ex.pBig.length - 1];
      if (!Number.isFinite(p)) {
        if (gate) return 'expansion gate: forecast still learning (needs ~150 bars)';
      } else {
        const big = p >= 0.5;
        if (gate === 'big' && !big) return `expansion gate: quiet bar expected (${Math.round(p * 100)} %) — this setup only qualified before big moves`;
        if (gate === 'quiet' && big) return `expansion gate: big move expected (${Math.round(p * 100)} %) — this setup only qualified before quiet bars`;
        if (st.expansionFilter && !gate && !big) return `expansion filter: quiet bar expected (${Math.round(p * 100)} %)`;
      }
    }
    if (st.htfFilter) {
      const bias = htfBias(htf);
      if ((bias === 1 && s.dir === 'short') || (bias === -1 && s.dir === 'long')) return `against the HTF trend (${st.htfMult}× TF)`;
    }
    const hourAgo = inp.now - 3_600_000;
    while (this.alertTimes.length && this.alertTimes[0] < hourAgo) this.alertTimes.shift();
    if (cap && st.maxPerHour > 0 && this.alertTimes.length >= st.maxPerHour) return `max ${st.maxPerHour} signals per hour`;
    return undefined;
  }

  private noteFiltered(inp: StreamInput, d: Detector, s: SetupSignal, reason: string): void {
    this.filtered.push({ ts: inp.now, detector: d.name, symbol: inp.symbol, dir: s.dir, reason });
    if (this.filtered.length > 50) this.filtered.shift();
  }

  private ingest(inp: StreamInput, d: Detector, s: SetupSignal, closed: readonly SBar[], htf: readonly SBar[], lastClosedT: number | undefined): void {
    const bad = validSignal(s);
    if (bad) {
      this.errors.set(d.id, `invalid signal: ${bad}`);
      return;
    }
    const tf = inp.tfMs;
    // Stale signals (anchored long before the latest close) are history, not alerts.
    if (lastClosedT !== undefined) {
      const maxAge = s.state === 'triggered' ? tf * 1 : tf * (s.expiresInBars ?? this.settings.defaultExpiry);
      if (s.barTime < lastClosedT - maxAge) return;
    }
    const same = this.tracked.get(s.id);
    const sibling = [...this.tracked.values()].find((t) => t.key === inp.key && t.detector === d.id && t.signal.dir === s.dir && !FINAL_STATES.has(t.state) && t.id !== s.id);
    const existing = same && !FINAL_STATES.has(same.state) ? same : sibling;
    if (same && FINAL_STATES.has(same.state)) return; // already resolved
    if (existing) {
      if (existing.state === 'forming') {
        if (s.state === 'triggered') {
          // The market can have changed since it formed: score, R:R, session, regime and trend count again (not the per-hour cap).
          const why = this.filterReason(inp, s, planRisk(s, this.settings, inp.tick), closed, htf, false);
          if (why) {
            this.noteFiltered(inp, d, s, why);
            this.finalize(existing, 'invalidated', inp.now, why);
          } else this.trigger(existing, s, inp);
        }
        else {
          existing.signal = { ...s, id: existing.id };
          existing.plan = planRisk(s, this.settings, inp.tick);
          existing.updatedAt = inp.now;
          this.version++;
        }
      }
      return; // a triggered one is already working for this detector/direction
    }
    const plan = planRisk(s, this.settings, inp.tick);
    const reason = this.filterReason(inp, s, plan, closed, htf);
    if (reason) {
      this.noteFiltered(inp, d, s, reason);
      return;
    }
    const last = closed[closed.length - 1];
    const eqPause = this.settings.equityPause && equityCurveFilter(this.resultSeries(), this.settings.equityMa).pause;
    // Portfolio cap: live setups already working (triggered / filled, not shadow) on correlated markets.
    const working = [...this.tracked.values()].filter((o) => o.source === 'live' && !o.paused && !FINAL_STATES.has(o.state) && (o.state === 'triggered' || o.filled));
    const cap = inp.source === 'live' ? capReason({ venue: inp.venue, symbol: inp.symbol }, working, this.settings.maxOpen, this.settings.maxPerExposure) : undefined;
    const paused = eqPause || !!cap;
    const t: Tracked = {
      id: s.id,
      key: inp.key,
      detector: d.id,
      name: d.name,
      family: d.family,
      risk: d.risk,
      symbol: inp.symbol,
      venue: inp.venue,
      tfMs: tf,
      tick: inp.tick,
      approx: inp.source === 'history' || !!last?.approx,
      source: inp.source,
      signal: s,
      state: 'forming',
      plan,
      firstSeen: inp.now,
      updatedAt: inp.now,
      filled: false,
      barsWaiting: 0,
      paused,
      pauseReason: eqPause ? 'equity < MA' : cap,
      dismissed: false,
    };
    this.tracked.set(s.id, t);
    this.alertTimes.push(inp.now);
    this.prune();
    if (s.state === 'triggered') this.trigger(t, s, inp);
    else this.emit({ type: 'forming', setup: t, ts: inp.now });
  }

  private trigger(t: Tracked, s: SetupSignal, inp: StreamInput): void {
    if (t.id !== s.id) {
      this.tracked.delete(t.id);
      t.id = s.id;
      this.tracked.set(s.id, t);
    }
    t.signal = s;
    // Caps were checked when the setup first formed; others may have triggered since. Re-check at the moment
    // it starts working so a forming backlog cannot push the portfolio past maxOpen / the exposure cap.
    if (t.source === 'live' && !t.paused) {
      const eqPause = this.settings.equityPause && equityCurveFilter(this.resultSeries(), this.settings.equityMa).pause;
      const working = [...this.tracked.values()].filter((o) => o !== t && o.source === 'live' && !o.paused && !FINAL_STATES.has(o.state) && (o.state === 'triggered' || o.filled));
      const cap = capReason({ venue: t.venue, symbol: t.symbol }, working, this.settings.maxOpen, this.settings.maxPerExposure);
      if (eqPause || cap) {
        t.paused = true;
        t.pauseReason = eqPause ? 'equity < MA' : cap;
      }
    }
    t.state = 'triggered';
    t.triggeredAt = inp.now;
    t.barsWaiting = 0;
    t.plan = planRisk(s, this.settings, inp.tick);
    t.updatedAt = inp.now;
    this.emit({ type: 'triggered', setup: t, ts: inp.now });
  }

  /** Drops resolved setups beyond the newest 200 from memory (history keeps the record). */
  private prune(): void {
    if (this.tracked.size <= 300) return;
    const done = [...this.tracked.values()].filter((t) => FINAL_STATES.has(t.state)).sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0));
    for (const t of done.slice(0, this.tracked.size - 200)) this.tracked.delete(t.id);
  }

  // ── User actions ───────────────────────────────────────────────────────────

  /** Hides a setup; unfilled ones are dropped, filled ones keep being tracked for honest stats. */
  dismiss(id: string): void {
    const t = this.tracked.get(id);
    if (!t) return;
    if (!t.filled && !FINAL_STATES.has(t.state)) this.tracked.delete(id);
    else t.dismissed = true;
    this.version++;
  }

  /** Manual close of a filled setup at a price. */
  closeManual(id: string, price: number, now: number): void {
    const t = this.tracked.get(id);
    if (!t?.trade || FINAL_STATES.has(t.state)) return;
    closeTrade(t.trade, price, 'manual');
    this.finishTrade(t, now);
  }

  /** Setups to show: not resolved, not dismissed (newest first). */
  active(): Tracked[] {
    return [...this.tracked.values()].filter((t) => !FINAL_STATES.has(t.state) && !t.dismissed).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Recently resolved setups still in memory (newest first). */
  recent(limit = 20): Tracked[] {
    return [...this.tracked.values()].filter((t) => FINAL_STATES.has(t.state)).sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)).slice(0, limit);
  }

  // ── Stats ──────────────────────────────────────────────────────────────────

  /** R results of filled setups in close order (for equity-curve trading / Kelly). */
  resultSeries(detector?: string): number[] {
    return this.history.filter((h) => h.resultR !== undefined && (!detector || h.detector === detector)).sort((a, b) => a.closedAt - b.closedAt).map((h) => h.resultR!);
  }

  /** Live per-detector stats from the outcome history (win rate, avg R, expectancy, PF, drawdown). */
  stats(detector?: string): RStats {
    const rows = this.history.filter((h) => h.resultR !== undefined && (!detector || h.detector === detector)).sort((a, b) => a.closedAt - b.closedAt);
    return rStats(
      rows.map((h) => h.resultR!),
      rows.map((h) => h.barsHeld ?? 0),
    );
  }

  /** True when the equity-curve filter currently pauses alerts. */
  equityPaused(): boolean {
    return this.settings.equityPause && equityCurveFilter(this.resultSeries(), this.settings.equityMa).pause;
  }
}
