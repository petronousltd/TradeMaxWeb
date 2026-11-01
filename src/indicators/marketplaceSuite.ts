/**
 * "Levels & sessions" + "Flow & structure" indicator suite — pure computations on FootprintBar[].
 *
 * Original implementation written from public functional descriptions only (no vendor code, names or text).
 * Every function is deterministic and causal:
 *  - window/period levels only use bars that started before the evaluated moment;
 *  - pivot-based objects are created only once confirmed (`pivot` bars to the right exist);
 *  - marker detectors are meant to be fed CLOSED bars (the mount passes bars without the forming bar).
 * Times are handled in IANA zones via Intl (DST safe), see core/session.ts.
 */
import { barPoc } from '../core/footprint';
import { localTime, LocalTime, parseHHMM, SessionConfig, sessionKey } from '../core/session';
import { FootprintBar } from '../core/types';

// ───────────────────────────────────────── Time helpers ─────────────────────────────────────────

const ltCache = new Map<string, LocalTime>();
/** Cached localTime (Intl is slow; closed bars never change their start). */
export function lt(ts: number, tz: string): LocalTime {
  const k = tz + '|' + ts;
  let v = ltCache.get(k);
  if (!v) {
    if (ltCache.size > 200_000) ltCache.clear();
    v = localTime(ts, tz);
    ltCache.set(k, v);
  }
  return v;
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const skCache = new Map<string, string>();
/** Cached trading-day key (core/session sessionKey). */
export function dayKey(ts: number, cfg: SessionConfig): string {
  const k = `${cfg.tz}|${cfg.sessionStart}|${ts}`;
  let v = skCache.get(k);
  if (v === undefined) {
    if (skCache.size > 200_000) skCache.clear();
    v = sessionKey(ts, cfg);
    skCache.set(k, v);
  }
  return v;
}

const zCache = new Map<string, number>();
/** UTC ms of local wall time `minutes` after midnight of `date` in `tz` (DST aware). */
export function zonedTs(date: string, minutes: number, tz: string): number {
  const key = `${tz}|${date}|${minutes}`;
  const c = zCache.get(key);
  if (c !== undefined) return c;
  const naive = Date.parse(`${date}T00:00:00Z`) + minutes * 60_000;
  let t = naive;
  for (let k = 0; k < 3; k++) {
    const l = localTime(t, tz);
    const asUtc = Date.parse(`${l.date}T00:00:00Z`) + l.minutes * 60_000;
    const diff = asUtc - naive;
    if (diff === 0) break;
    t -= diff;
  }
  if (zCache.size > 50_000) zCache.clear();
  zCache.set(key, t);
  return t;
}

export interface WindowOccurrence {
  /** Local date (in the window's zone) on which this occurrence opened. */
  key: string;
  startTs: number;
  endTs: number;
}

/** The occurrence of a daily local-time window [start, end) that contains `ts` (end ≤ start wraps midnight). */
export function windowOf(ts: number, tz: string, start: string, end: string): WindowOccurrence | undefined {
  const l = lt(ts, tz);
  const s = parseHHMM(start);
  const e = parseHHMM(end);
  const wraps = e <= s;
  let d: string | undefined;
  if (!wraps) {
    if (l.minutes >= s && l.minutes < e) d = l.date;
  } else if (l.minutes >= s) d = l.date;
  else if (l.minutes < e) d = addDays(l.date, -1);
  if (!d) return undefined;
  return { key: d, startTs: zonedTs(d, s, tz), endTs: zonedTs(wraps ? addDays(d, 1) : d, e, tz) };
}

/** Monday (YYYY-MM-DD) of the ISO week containing a trade date. */
export function weekKey(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

const roundTo = (v: number, step: number) => Math.round(v / step) * step;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const fix = (v: number) => Number(v.toFixed(10));

function meanSd(xs: number[]): { mean: number; sd: number } {
  if (!xs.length) return { mean: 0, sd: 0 };
  let s = 0;
  for (const x of xs) s += x;
  const mean = s / xs.length;
  let v = 0;
  for (const x of xs) v += (x - mean) ** 2;
  return { mean, sd: Math.sqrt(v / xs.length) };
}

// ───────────────────────────────────────── Window ranges (OR / IB) ─────────────────────────────────────────

export interface WindowRange extends WindowOccurrence {
  high: number;
  low: number;
  firstIdx: number;
  lastIdx: number;
  highIdx: number;
  lowIdx: number;
  /** The window has closed (nowTs ≥ endTs). */
  done: boolean;
}

/** High/low of every occurrence of a local-time window (bars keyed by their start time). */
export function windowRanges(bars: readonly FootprintBar[], tz: string, start: string, end: string, nowTs: number): WindowRange[] {
  const out: WindowRange[] = [];
  let cur: WindowRange | undefined;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const w = windowOf(b.start, tz, start, end);
    if (!w) continue;
    if (!cur || cur.key !== w.key) {
      cur = { ...w, high: b.high, low: b.low, firstIdx: i, lastIdx: i, highIdx: i, lowIdx: i, done: false };
      out.push(cur);
    } else {
      cur.lastIdx = i;
      if (b.high > cur.high) (cur.high = b.high), (cur.highIdx = i);
      if (b.low < cur.low) (cur.low = b.low), (cur.lowIdx = i);
    }
  }
  for (const r of out) r.done = nowTs >= r.endTs;
  return out;
}

export type WindowStatus = 'idle' | 'collecting' | 'fixed' | 'none';

/** Status of today's occurrence of a window (today = local date of nowTs; for wrapping windows the open date). */
export function windowStatus(ranges: readonly WindowRange[], tz: string, start: string, end: string, nowTs: number): { status: WindowStatus; key: string } {
  const inside = windowOf(nowTs, tz, start, end);
  if (inside) return { status: 'collecting', key: inside.key };
  const today = lt(nowTs, tz).date;
  const s = zonedTs(today, parseHHMM(start), tz);
  if (nowTs < s) return { status: 'idle', key: today };
  return { status: ranges.some((r) => r.key === today && r.done) ? 'fixed' : 'none', key: today };
}

export interface Target {
  k: number;
  price: number;
  hitTs?: number;
}

export type BreakMode = 'close' | 'touch';

// ── Opening range ──

export interface OpeningRangeConfig {
  tz: string;
  start: string;
  end: string;
  /** Extension multiples of the range above ORH (≤ 4 used). */
  up: number[];
  /** Extension multiples below ORL (≤ 4 used). */
  down: number[];
  breakMode: BreakMode;
  /** Days of history kept. */
  days: number;
}

export const DEFAULT_OR: OpeningRangeConfig = { tz: 'America/New_York', start: '09:30', end: '09:45', up: [0.5, 1, 1.5, 2], down: [0.5, 1, 1.5, 2], breakMode: 'close', days: 3 };

export interface OpeningRangeDay extends WindowRange {
  range: number;
  mid: number;
  upTargets: Target[];
  downTargets: Target[];
  breakUpTs?: number;
  breakDownTs?: number;
  /** Next occurrence's start (where this day's lines stop). */
  dayEndTs: number;
}

export interface RangeStats {
  high: number;
  low: number;
  rangePts: number;
  rangeTicks: number;
  rangePct: number;
}

export interface OpeningRangeResult {
  status: WindowStatus;
  days: OpeningRangeDay[];
  /** Today's (or the latest) fixed/collecting range. */
  current?: OpeningRangeDay;
  stats?: RangeStats;
}

function rangeStats(high: number, low: number, tick: number): RangeStats {
  const r = high - low;
  const mid = (high + low) / 2;
  return { high, low, rangePts: fix(r), rangeTicks: Math.round(r / tick), rangePct: mid ? (r / mid) * 100 : 0 };
}

/** Scan bars after a window: first close/touch beyond high/low, and target touches, until `untilTs`. */
function scanAfter(bars: readonly FootprintBar[], from: number, untilTs: number, high: number, low: number, mode: BreakMode, targets: Target[][]) {
  let breakUpTs: number | undefined;
  let breakDownTs: number | undefined;
  for (let j = from; j < bars.length && bars[j].start < untilTs; j++) {
    const b = bars[j];
    const up = mode === 'close' ? b.close > high : b.high > high;
    const dn = mode === 'close' ? b.close < low : b.low < low;
    if (up && breakUpTs === undefined) breakUpTs = b.start;
    if (dn && breakDownTs === undefined) breakDownTs = b.start;
    for (const ts of targets)
      for (const t of ts) if (t.hitTs === undefined && b.low <= t.price && b.high >= t.price) t.hitTs = b.start;
  }
  return { breakUpTs, breakDownTs };
}

export function openingRange(bars: readonly FootprintBar[], cfg: OpeningRangeConfig, tick: number, nowTs: number): OpeningRangeResult {
  const ranges = windowRanges(bars, cfg.tz, cfg.start, cfg.end, nowTs).slice(-Math.max(1, cfg.days));
  const days: OpeningRangeDay[] = ranges.map((r) => {
    const range = r.high - r.low;
    const upTargets = cfg.up.slice(0, 4).map((k) => ({ k, price: fix(r.high + k * range) }));
    const downTargets = cfg.down.slice(0, 4).map((k) => ({ k, price: fix(r.low - k * range) }));
    const dayEndTs = zonedTs(addDays(r.key, 1), parseHHMM(cfg.start), cfg.tz);
    const d: OpeningRangeDay = { ...r, range, mid: (r.high + r.low) / 2, upTargets, downTargets, dayEndTs };
    if (r.done) Object.assign(d, scanAfter(bars, r.lastIdx + 1, dayEndTs, r.high, r.low, cfg.breakMode, [upTargets, downTargets]));
    return d;
  });
  const { status, key } = windowStatus(ranges, cfg.tz, cfg.start, cfg.end, nowTs);
  const current = days.find((d) => d.key === key) ?? (status === 'idle' || status === 'none' ? days[days.length - 1] : undefined);
  return { status, days, current, stats: current ? rangeStats(current.high, current.low, tick) : undefined };
}

// ── Initial balance ──

export type IbDayType = 'Forming' | 'Normal' | 'Normal variation' | 'Trend' | 'Neutral' | 'Double distribution';
export type IbBreakState = 'none' | 'up' | 'down' | 'both';

export interface InitialBalanceConfig {
  tz: string;
  start: string;
  end: string;
  /** Extension multiples of the IB measured from the OPPOSITE extreme (1.5 → IBL + 1.5·R above). */
  ext: number[];
  breakMode: BreakMode;
  days: number;
  /** IB classifier: completed sessions in the reference distribution (0 = off). */
  classLookback?: number;
  /** IB classifier: a day "extended" when its range extension beyond the IB reached ≥ this × IB. */
  classExt?: number;
}

export const DEFAULT_IB: InitialBalanceConfig = { tz: 'America/New_York', start: '09:30', end: '10:30', ext: [1.5, 2, 3], breakMode: 'close', days: 3, classLookback: 60, classExt: 1 };

export type IbClass = 'SMALL' | 'MEDIUM' | 'BIG';

export interface IbClassStats {
  /** Completed reference days in this class. */
  n: number;
  avgRange: number;
  /** Share (0–1) of these days that broke out of the IB (either side). */
  breakoutRate: number;
  /** Share (0–1) that extended ≥ classExt × IB beyond it. */
  extensionRate: number;
}

export interface IbClassification {
  /** Today's (current) IB class; provisional while the IB is still forming. */
  cls?: IbClass;
  provisional: boolean;
  todayRange?: number;
  /** 33.3rd / 66.7th percentile of the reference IB ranges. */
  p33: number;
  p67: number;
  /** Reference days used. */
  n: number;
  byClass: Record<IbClass, IbClassStats>;
}

/** Linear-interpolation percentile (q in 0..1) of a sorted array. */
export function percentile(sorted: readonly number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * clamp(q, 0, 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** SMALL below the lower tercile, BIG above the upper tercile, otherwise MEDIUM. */
export function ibClassOf(range: number, p33: number, p67: number): IbClass {
  return range < p33 ? 'SMALL' : range > p67 ? 'BIG' : 'MEDIUM';
}

/**
 * Terciles of the reference IB ranges and per-class history (in-sample: every reference day is classified
 * against the same terciles). `ref` are completed days BEFORE today.
 */
export function classifyIb(ref: ReadonlyArray<{ range: number; broke: boolean; ext: number }>, today: { range: number; done: boolean } | undefined, classExt = 1): IbClassification | undefined {
  if (ref.length < 3) return undefined;
  const sorted = ref.map((d) => d.range).sort((a, b) => a - b);
  const p33 = percentile(sorted, 1 / 3);
  const p67 = percentile(sorted, 2 / 3);
  const byClass = {} as Record<IbClass, IbClassStats>;
  for (const c of ['SMALL', 'MEDIUM', 'BIG'] as IbClass[]) {
    const ds = ref.filter((d) => ibClassOf(d.range, p33, p67) === c);
    byClass[c] = {
      n: ds.length,
      avgRange: ds.length ? ds.reduce((s, d) => s + d.range, 0) / ds.length : 0,
      breakoutRate: ds.length ? ds.filter((d) => d.broke).length / ds.length : 0,
      extensionRate: ds.length ? ds.filter((d) => d.ext >= classExt - 1e-12).length / ds.length : 0,
    };
  }
  return { cls: today ? ibClassOf(today.range, p33, p67) : undefined, provisional: !!today && !today.done, todayRange: today?.range, p33, p67, n: ref.length, byClass };
}

export interface InitialBalanceDay extends WindowRange {
  range: number;
  mid: number;
  q25: number;
  q75: number;
  upExt: Target[];
  downExt: Target[];
  firstFormed: 'high' | 'low' | 'same';
  breakUpTs?: number;
  breakDownTs?: number;
  breakState: IbBreakState;
  bias: 'Long' | 'Short' | 'Unclear';
  dayType: IbDayType;
  dayHigh: number;
  dayLow: number;
  lastClose: number;
  /** Range extension beyond IB as multiples of the IB height. */
  extUp: number;
  extDown: number;
  dayEndTs: number;
}

export interface InitialBalanceResult {
  status: WindowStatus;
  days: InitialBalanceDay[];
  current?: InitialBalanceDay;
  stats?: RangeStats;
  /** SMALL / MEDIUM / BIG classification of the current IB against the last classLookback sessions. */
  classifier?: IbClassification;
}

/**
 * Day-type classification relative to the IB (R = IB height, ext = range extension in R):
 *  - Normal: no extension beyond 0.15·R on either side;
 *  - Neutral: extension on BOTH sides;
 *  - Double distribution: one-sided ext ≥ 1·R and the session volume profile shows two separate peaks
 *    (one inside the IB, one beyond the broken edge) split by a thin zone (≤ 30 % of the smaller peak),
 *    with ≥ 25 % as much volume beyond the edge as inside;
 *  - Trend: one-sided ext ≥ 1·R and the last close in the outer 25 % of the day range in that direction;
 *  - Normal variation: any other one-sided extension.
 */
export function classifyIbDay(p: { ibHigh: number; ibLow: number; dayHigh: number; dayLow: number; close: number; profile?: Map<number, number>; rowSize: number }): IbDayType {
  const R = p.ibHigh - p.ibLow;
  if (!(R > 0)) return 'Normal';
  const up = Math.max(0, p.dayHigh - p.ibHigh) / R;
  const dn = Math.max(0, p.ibLow - p.dayLow) / R;
  if (up > 0 && dn > 0) return 'Neutral';
  const ext = Math.max(up, dn);
  if (ext < 0.15) return 'Normal';
  const dir = up > 0 ? 1 : -1;
  if (ext >= 1 && p.profile && isDoubleDistribution(p.profile, p.rowSize, dir > 0 ? p.ibHigh : p.ibLow, dir, p.ibLow, p.ibHigh)) return 'Double distribution';
  const dayR = p.dayHigh - p.dayLow;
  const pos = dayR > 0 ? (p.close - p.dayLow) / dayR : 0.5;
  if (ext >= 1 && (dir > 0 ? pos >= 0.75 : pos <= 0.25)) return 'Trend';
  return 'Normal variation';
}

function isDoubleDistribution(profile: Map<number, number>, rowSize: number, edge: number, dir: number, ibLow: number, ibHigh: number): boolean {
  const rows = [...profile.keys()].sort((a, b) => a - b);
  if (rows.length < 5) return false;
  const lo = rows[0];
  const hi = rows[rows.length - 1];
  const vol: number[] = [];
  for (let r = lo; r <= hi; r++) vol.push(profile.get(r) ?? 0);
  const sm = vol.map((_, i) => (vol[Math.max(0, i - 1)] + vol[i] + vol[Math.min(vol.length - 1, i + 1)]) / 3);
  const edgeRow = Math.round(edge / rowSize) - lo;
  const inIb = (i: number) => {
    const p = (i + lo) * rowSize;
    return p >= ibLow - 1e-9 && p <= ibHigh + 1e-9;
  };
  const beyond = (i: number) => (dir > 0 ? i > edgeRow : i < edgeRow);
  let pIn = -1;
  let pInIdx = -1;
  let pOut = -1;
  let pOutIdx = -1;
  let vIn = 0;
  let vOut = 0;
  for (let i = 0; i < sm.length; i++) {
    if (inIb(i)) {
      vIn += vol[i];
      if (sm[i] > pIn) (pIn = sm[i]), (pInIdx = i);
    } else if (beyond(i)) {
      vOut += vol[i];
      if (sm[i] > pOut) (pOut = sm[i]), (pOutIdx = i);
    }
  }
  if (pInIdx < 0 || pOutIdx < 0 || vOut < 0.25 * vIn) return false;
  const a = Math.min(pInIdx, pOutIdx);
  const b = Math.max(pInIdx, pOutIdx);
  if (b - a < 2) return false;
  let mn = Infinity;
  for (let i = a + 1; i < b; i++) mn = Math.min(mn, sm[i]);
  return mn <= 0.3 * Math.min(pIn, pOut);
}

export function initialBalance(bars: readonly FootprintBar[], cfg: InitialBalanceConfig, tick: number, rowSize: number, nowTs: number): InitialBalanceResult {
  const lookback = Math.max(0, Math.round(cfg.classLookback ?? 0));
  const allRanges = windowRanges(bars, cfg.tz, cfg.start, cfg.end, nowTs);
  const ranges = allRanges.slice(-Math.max(1, cfg.days, lookback ? lookback + 1 : 0));
  const allDays = ranges.map((r): InitialBalanceDay => {
    const R = r.high - r.low;
    const dayEndTs = zonedTs(addDays(r.key, 1), parseHHMM(cfg.start), cfg.tz);
    const upExt = cfg.ext.slice(0, 4).map((k) => ({ k, price: fix(r.low + k * R) }));
    const downExt = cfg.ext.slice(0, 4).map((k) => ({ k, price: fix(r.high - k * R) }));
    let dayHigh = r.high;
    let dayLow = r.low;
    let lastClose = bars[r.lastIdx].close;
    const profile = new Map<number, number>();
    let j = r.firstIdx;
    for (; j < bars.length && bars[j].start < dayEndTs; j++) {
      const b = bars[j];
      dayHigh = Math.max(dayHigh, b.high);
      dayLow = Math.min(dayLow, b.low);
      lastClose = b.close;
      for (const [row, l] of b.levels) profile.set(row, (profile.get(row) ?? 0) + l.bid + l.ask);
    }
    const sc: { breakUpTs?: number; breakDownTs?: number } = r.done ? scanAfter(bars, r.lastIdx + 1, dayEndTs, r.high, r.low, cfg.breakMode, [upExt, downExt]) : {};
    const breakState: IbBreakState = sc.breakUpTs !== undefined && sc.breakDownTs !== undefined ? 'both' : sc.breakUpTs !== undefined ? 'up' : sc.breakDownTs !== undefined ? 'down' : 'none';
    const mid = (r.high + r.low) / 2;
    const bias = breakState === 'up' ? 'Long' : breakState === 'down' ? 'Short' : breakState === 'both' || !r.done ? 'Unclear' : lastClose > mid ? 'Long' : lastClose < mid ? 'Short' : 'Unclear';
    const dayType: IbDayType = r.done ? classifyIbDay({ ibHigh: r.high, ibLow: r.low, dayHigh, dayLow, close: lastClose, profile, rowSize }) : 'Forming';
    return {
      ...r,
      range: R,
      mid,
      q25: fix(r.low + 0.25 * R),
      q75: fix(r.low + 0.75 * R),
      upExt,
      downExt,
      firstFormed: r.highIdx < r.lowIdx ? 'high' : r.lowIdx < r.highIdx ? 'low' : 'same',
      ...sc,
      breakState,
      bias,
      dayType,
      dayHigh,
      dayLow,
      lastClose,
      extUp: R > 0 ? Math.max(0, dayHigh - r.high) / R : 0,
      extDown: R > 0 ? Math.max(0, r.low - dayLow) / R : 0,
      dayEndTs,
    };
  });
  const days = allDays.slice(-Math.max(1, cfg.days));
  const { status, key } = windowStatus(ranges, cfg.tz, cfg.start, cfg.end, nowTs);
  const current = days.find((d) => d.key === key) ?? (status === 'idle' || status === 'none' ? days[days.length - 1] : undefined);
  let classifier: IbClassification | undefined;
  if (lookback > 0) {
    // Reference = completed IB days before the current one whose session also ended (no look-ahead).
    const ref = allDays
      .filter((d) => d !== current && d.done && d.dayEndTs <= nowTs && (!current || d.startTs < current.startTs))
      .slice(-lookback)
      .map((d) => ({ range: d.range, broke: d.breakState !== 'none', ext: Math.max(d.extUp, d.extDown) }));
    classifier = classifyIb(ref, current ? { range: current.range, done: current.done } : undefined, cfg.classExt ?? 1);
  }
  return { status, days, current, stats: current ? rangeStats(current.high, current.low, tick) : undefined, classifier };
}

// ───────────────────────────────────────── Session ranges & key levels ─────────────────────────────────────────

export interface SessionDef {
  id: string;
  label: string;
  tz: string;
  start: string;
  end: string;
  color: string;
  on: boolean;
}

export const DEFAULT_SESSIONS: SessionDef[] = [
  { id: 'asia', label: 'Asia', tz: 'Asia/Tokyo', start: '09:00', end: '15:00', color: '#ab47bc', on: true },
  { id: 'london', label: 'London', tz: 'Europe/London', start: '08:00', end: '16:30', color: '#42a5f5', on: true },
  { id: 'ny', label: 'New York', tz: 'America/New_York', start: '09:30', end: '16:00', color: '#ffa726', on: true },
  { id: 'on', label: 'Overnight', tz: 'America/New_York', start: '18:00', end: '09:30', color: '#78909c', on: false },
];

export interface LevelsConfig {
  /** Trading-day definition (tz + session start), e.g. CME 18:00 New York, crypto 00:00 UTC. */
  day: SessionConfig;
  sessions: SessionDef[];
  /** Session boxes of the last N occurrences per session. */
  sessionDays: number;
  prevDay: boolean;
  prevWeek: boolean;
  prevMonth: boolean;
  opens: boolean;
  /** Average daily range lookback (completed days, 0 = off). */
  adrDays: number;
}

export const DEFAULT_LEVELS: LevelsConfig = {
  day: { tz: 'America/New_York', sessionStart: '18:00' },
  sessions: DEFAULT_SESSIONS,
  sessionDays: 2,
  prevDay: true,
  prevWeek: true,
  prevMonth: true,
  opens: true,
  adrDays: 14,
};

export interface KeyLevel {
  id: string;
  label: string;
  price: number;
  /** Line starts here (start of the period it is a reference for). */
  fromTs: number;
  tested: boolean;
  testedTs?: number;
}

export interface SessionBox {
  id: string;
  label: string;
  color: string;
  key: string;
  startTs: number;
  endTs: number;
  high: number;
  low: number;
  done: boolean;
  /** For finished sessions: first later trade through the high / low (undefined = still untested). */
  highTestedTs?: number;
  lowTestedTs?: number;
}

export interface LevelsResult {
  levels: KeyLevel[];
  sessions: SessionBox[];
  adr?: { adr: number; todayRange: number; pct: number; adrHigh: number; adrLow: number; days: number };
}

interface PeriodAgg {
  key: string;
  startTs: number;
  firstIdx: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

function periods(bars: readonly FootprintBar[], keyOf: (i: number) => string): PeriodAgg[] {
  const out: PeriodAgg[] = [];
  let cur: PeriodAgg | undefined;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const k = keyOf(i);
    if (!cur || cur.key !== k) {
      cur = { key: k, startTs: b.start, firstIdx: i, open: b.open, high: b.high, low: b.low, close: b.close };
      out.push(cur);
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
    }
  }
  return out;
}

function firstTouch(bars: readonly FootprintBar[], from: number, price: number): number | undefined {
  for (let j = from; j < bars.length; j++) if (bars[j].low <= price && bars[j].high >= price) return bars[j].start;
  return undefined;
}

/** Prior day/week/month H/L(/C), current period opens, session ranges with untested H/L, average daily range. */
export function sessionLevels(bars: readonly FootprintBar[], cfg: LevelsConfig, nowTs: number): LevelsResult {
  const levels: KeyLevel[] = [];
  const sessions: SessionBox[] = [];
  if (!bars.length) return { levels, sessions };
  const dayKeys = bars.map((b) => dayKey(b.start, cfg.day));
  const days = periods(bars, (i) => dayKeys[i]);
  const weeks = periods(bars, (i) => weekKey(dayKeys[i]));
  const months = periods(bars, (i) => dayKeys[i].slice(0, 7));

  /** Opens are "tested" only when price comes back to them after the period's first bar. */
  const add = (id: string, label: string, price: number, cur: PeriodAgg, isOpen = false) => {
    const testedTs = firstTouch(bars, cur.firstIdx + (isOpen ? 1 : 0), price);
    levels.push({ id, label, price, fromTs: cur.startTs, tested: testedTs !== undefined, testedTs });
  };
  const curDay = days[days.length - 1];
  const curWeek = weeks[weeks.length - 1];
  const curMonth = months[months.length - 1];
  if (cfg.prevDay && days.length >= 2) {
    const p = days[days.length - 2];
    add('pdh', 'PDH', p.high, curDay);
    add('pdl', 'PDL', p.low, curDay);
    add('pdc', 'PDC', p.close, curDay);
  }
  if (cfg.prevWeek && weeks.length >= 2) {
    const p = weeks[weeks.length - 2];
    add('pwh', 'PWH', p.high, curWeek);
    add('pwl', 'PWL', p.low, curWeek);
  }
  if (cfg.prevMonth && months.length >= 2) {
    const p = months[months.length - 2];
    add('pmh', 'PMH', p.high, curMonth);
    add('pml', 'PML', p.low, curMonth);
  }
  if (cfg.opens) {
    add('do', 'Day open', curDay.open, curDay, true);
    add('wo', 'Week open', curWeek.open, curWeek, true);
    add('mo', 'Month open', curMonth.open, curMonth, true);
  }

  for (const s of cfg.sessions) {
    if (!s.on) continue;
    const rs = windowRanges(bars, s.tz, s.start, s.end, nowTs).slice(-Math.max(1, cfg.sessionDays));
    for (const r of rs) {
      const box: SessionBox = { id: s.id, label: s.label, color: s.color, key: r.key, startTs: r.startTs, endTs: r.endTs, high: r.high, low: r.low, done: r.done };
      if (r.done) {
        let from = r.lastIdx + 1;
        while (from < bars.length && bars[from].start < r.endTs) from++;
        for (let j = from; j < bars.length; j++) {
          if (box.highTestedTs === undefined && bars[j].high >= r.high) box.highTestedTs = bars[j].start;
          if (box.lowTestedTs === undefined && bars[j].low <= r.low) box.lowTestedTs = bars[j].start;
        }
      }
      sessions.push(box);
    }
  }

  let adr: LevelsResult['adr'];
  if (cfg.adrDays > 0 && days.length >= 2) {
    const done = days.slice(0, -1).slice(-cfg.adrDays);
    const avg = done.reduce((s, d) => s + (d.high - d.low), 0) / done.length;
    const todayRange = curDay.high - curDay.low;
    adr = { adr: avg, todayRange, pct: avg > 0 ? (todayRange / avg) * 100 : 0, adrHigh: fix(curDay.low + avg), adrLow: fix(curDay.high - avg), days: done.length };
  }
  return { levels, sessions, adr };
}

// ───────────────────────────────────────── Multi-anchor VWAP ─────────────────────────────────────────

export type VwapAnchorId = 'day' | 'week' | 'month' | 'london' | 'newyork';

export interface VwapAnchorCfg {
  id: VwapAnchorId;
  on: boolean;
  color: string;
  /** σ-band multipliers (0–2 values). */
  bands: number[];
}

export interface MultiVwapConfig {
  day: SessionConfig;
  anchors: VwapAnchorCfg[];
  london: { start: string; end: string };
  newyork: { start: string; end: string };
  /** Frozen prior-period levels kept per anchor. */
  frozenKeep: number;
}

export const DEFAULT_MVWAP: MultiVwapConfig = {
  day: { tz: 'America/New_York', sessionStart: '18:00' },
  anchors: [
    { id: 'day', on: true, color: '#ffd54f', bands: [1] },
    { id: 'week', on: true, color: '#4dd0e1', bands: [] },
    { id: 'month', on: false, color: '#ce93d8', bands: [] },
    { id: 'london', on: false, color: '#64b5f6', bands: [] },
    { id: 'newyork', on: true, color: '#ffb74d', bands: [] },
  ],
  london: { start: '08:00', end: '16:30' },
  newyork: { start: '09:30', end: '16:00' },
  frozenKeep: 2,
};

const ANCHOR_LABEL: Record<VwapAnchorId, string> = { day: 'D', week: 'W', month: 'M', london: 'LDN', newyork: 'NY' };

export interface VwapPointSd {
  v: number;
  sd: number;
}

export interface FrozenLevel {
  label: string;
  value: number;
  fromTs: number;
  toTs?: number;
}

export interface VwapLine {
  id: VwapAnchorId;
  label: string;
  color: string;
  bands: number[];
  points: Array<VwapPointSd | undefined>;
  frozen: FrozenLevel[];
}

export function anchorKeyFn(id: VwapAnchorId, cfg: MultiVwapConfig): (ts: number) => string | undefined {
  switch (id) {
    case 'day':
      return (ts) => dayKey(ts, cfg.day);
    case 'week':
      return (ts) => weekKey(dayKey(ts, cfg.day));
    case 'month':
      return (ts) => dayKey(ts, cfg.day).slice(0, 7);
    case 'london':
      return (ts) => windowOf(ts, 'Europe/London', cfg.london.start, cfg.london.end)?.key;
    case 'newyork':
      return (ts) => windowOf(ts, 'America/New_York', cfg.newyork.start, cfg.newyork.end)?.key;
  }
}

/** Volume-weighted at footprint-row precision; session anchors plot only inside their window. */
export function multiVwap(bars: readonly FootprintBar[], cfg: MultiVwapConfig, rowSize: number, tfMs: number): VwapLine[] {
  const out: VwapLine[] = [];
  for (const a of cfg.anchors) {
    if (!a.on) continue;
    const keyOf = anchorKeyFn(a.id, cfg);
    const points: Array<VwapPointSd | undefined> = [];
    const frozen: FrozenLevel[] = [];
    let key: string | undefined;
    let pv = 0;
    let pv2 = 0;
    let v = 0;
    let last: VwapPointSd | undefined;
    let lastBarEnd = 0;
    const freeze = (atTs: number) => {
      if (!last) return;
      const prev = frozen[frozen.length - 1];
      if (prev && prev.toTs === undefined) prev.toTs = atTs;
      frozen.push({ label: `p${ANCHOR_LABEL[a.id]} VWAP`, value: last.v, fromTs: atTs });
    };
    for (const b of bars) {
      const k = keyOf(b.start);
      if (k !== key) {
        if (key !== undefined) freeze(k === undefined || a.id === 'london' || a.id === 'newyork' ? lastBarEnd : b.start);
        key = k;
        pv = pv2 = v = 0;
        last = undefined;
      }
      if (k === undefined) {
        points.push(undefined);
        continue;
      }
      if (b.levels.size) {
        for (const [row, l] of b.levels) {
          const p = row * rowSize;
          const q = l.bid + l.ask;
          pv += p * q;
          pv2 += p * p * q;
          v += q;
        }
      } else if (b.volume > 0) {
        const p = (b.high + b.low + b.close) / 3;
        pv += p * b.volume;
        pv2 += p * p * b.volume;
        v += b.volume;
      }
      if (v > 0) {
        const m = pv / v;
        last = { v: fix(m), sd: Math.sqrt(Math.max(0, pv2 / v - m * m)) };
      }
      points.push(last);
      lastBarEnd = b.start + tfMs;
    }
    out.push({ id: a.id, label: `${ANCHOR_LABEL[a.id]} VWAP`, color: a.color, bands: a.bands, points, frozen: frozen.slice(-Math.max(0, cfg.frozenKeep)) });
  }
  return out;
}

// ───────────────────────────────────────── Order-flow control / initiative / efficiency / absorption ─────────────────────────────────────────

export interface OciConfig {
  /** Normalisation window (bars) for volume, |delta| and range. */
  norm: number;
  /** Control-index EMA period. */
  period: number;
  /** How strongly absorption pulls the control index against the aggressor (0–1). */
  absImpact: number;
  /** Absorption score thresholds (weak / medium / strong). */
  absLevels: [number, number, number];
}

export const DEFAULT_OCI: OciConfig = { norm: 20, period: 5, absImpact: 0.5, absLevels: [0.3, 0.5, 0.7] };

export interface OciBar {
  /** delta / volume ∈ [−1, 1] (which side was aggressive, how one-sided). */
  initiative: number;
  /** Signed price displacement per unit of normalised aggression, clamped to [−1, 1]; > 0 = price moved with the aggressor. */
  efficiency: number;
  /** 0–1: heavy, one-sided aggression that failed to move price. */
  absorption: number;
  /** Who absorbed: 'sell' = passive sellers absorbed aggressive buying (bearish), 'buy' = the opposite. */
  absorbedBy?: 'buy' | 'sell';
  /** Strength bucket of the absorption (0 = below the weak threshold). */
  absLevel: 0 | 1 | 2 | 3;
  /** Effective initiative: > 0 buyers moved price up, < 0 sellers moved it down, 0 otherwise. */
  flow: number;
  /** Smoothed control index ∈ [−100, 100]. */
  control: number;
  relVol: number;
}

export function oci(bars: readonly FootprintBar[], cfg: OciConfig = DEFAULT_OCI): OciBar[] {
  const out: OciBar[] = [];
  const alpha = 2 / (cfg.period + 1);
  let ema = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const from = Math.max(0, i - cfg.norm);
    const win = i > 0 ? bars.slice(from, i) : [b];
    const avgVol = win.reduce((s, x) => s + x.volume, 0) / win.length || 1;
    const avgAbsD = win.reduce((s, x) => s + Math.abs(x.delta), 0) / win.length || 1;
    const avgRange = win.reduce((s, x) => s + (x.high - x.low), 0) / win.length || 1;
    const initiative = b.volume > 0 ? b.delta / b.volume : 0;
    const relVol = b.volume / avgVol;
    const push = Math.abs(b.delta) / avgAbsD;
    const move = (b.close - b.open) / avgRange;
    const sgn = Math.sign(b.delta);
    const efficiency = sgn === 0 ? 0 : clamp((move * sgn) / Math.max(push, 0.25), -1, 1);
    const absorption = sgn === 0 ? 0 : Math.min(1, relVol / 2) * Math.min(1, push / 1.5) * (1 - clamp(efficiency, 0, 1));
    const absLevel = (absorption >= cfg.absLevels[2] ? 3 : absorption >= cfg.absLevels[1] ? 2 : absorption >= cfg.absLevels[0] ? 1 : 0) as OciBar['absLevel'];
    const range = b.high - b.low;
    const closePos = range > 0 ? (b.close - b.low) / range : 0.5;
    const flow = efficiency > 0 ? initiative * efficiency : 0;
    const raw = 0.5 * initiative + 0.3 * (2 * closePos - 1) + 0.2 * clamp(move, -1, 1) - cfg.absImpact * absorption * sgn;
    ema = i === 0 ? raw : ema + alpha * (raw - ema);
    out.push({
      initiative,
      efficiency,
      absorption,
      absorbedBy: absLevel > 0 ? (sgn > 0 ? 'sell' : 'buy') : undefined,
      absLevel,
      flow,
      control: clamp(ema * 100, -100, 100),
      relVol,
    });
  }
  return out;
}

// ───────────────────────────────────────── Price-action reaction zones ─────────────────────────────────────────

export interface ReactionZoneConfig {
  /** Fractal strength (bars each side). */
  pivot: number;
  /** Zone tolerance in ticks (0 = auto: atrFrac × average bar range). */
  tolTicks: number;
  atrFrac: number;
  minTouches: number;
  maxZones: number;
  lookback: number;
}

export const DEFAULT_ZONES: ReactionZoneConfig = { pivot: 3, tolTicks: 0, atrFrac: 0.5, minTouches: 3, maxZones: 8, lookback: 600 };

export interface ReactionZone {
  lo: number;
  hi: number;
  mid: number;
  touches: number;
  highs: number;
  lows: number;
  firstTs: number;
  lastTs: number;
}

/** Confirmed fractal highs/lows (only pivots with `k` bars to their right). */
export function pivots(bars: readonly FootprintBar[], k: number): Array<{ i: number; price: number; kind: 'high' | 'low' }> {
  const out: Array<{ i: number; price: number; kind: 'high' | 'low' }> = [];
  for (let i = k; i < bars.length - k; i++) {
    let hi = true;
    let lo = true;
    for (let j = i - k; j <= i + k && (hi || lo); j++) {
      if (j === i) continue;
      if (j < i ? bars[j].high >= bars[i].high : bars[j].high > bars[i].high) hi = false;
      if (j < i ? bars[j].low <= bars[i].low : bars[j].low < bars[i].low) lo = false;
    }
    if (hi) out.push({ i, price: bars[i].high, kind: 'high' });
    if (lo) out.push({ i, price: bars[i].low, kind: 'low' });
  }
  return out;
}

/** Clusters confirmed reversal points that lie within 2·tol of each other into S/R zones. */
export function reactionZones(bars: readonly FootprintBar[], cfg: ReactionZoneConfig, tick: number): ReactionZone[] {
  const src = bars.slice(-cfg.lookback);
  if (src.length < cfg.pivot * 2 + 1) return [];
  const avgRange = src.reduce((s, b) => s + (b.high - b.low), 0) / src.length;
  const tol = Math.max(tick, cfg.tolTicks > 0 ? cfg.tolTicks * tick : cfg.atrFrac * avgRange);
  const pts = pivots(src, cfg.pivot).sort((a, b) => a.price - b.price);
  const clusters: Array<typeof pts> = [];
  for (const p of pts) {
    const c = clusters[clusters.length - 1];
    if (c && p.price - c[0].price <= 2 * tol) c.push(p);
    else clusters.push([p]);
  }
  const zones = clusters
    .filter((c) => c.length >= cfg.minTouches)
    .map((c): ReactionZone => {
      const lo = c[0].price - tol / 2;
      const hi = c[c.length - 1].price + tol / 2;
      const idx = c.map((p) => p.i);
      return {
        lo: fix(lo),
        hi: fix(hi),
        mid: fix((lo + hi) / 2),
        touches: c.length,
        highs: c.filter((p) => p.kind === 'high').length,
        lows: c.filter((p) => p.kind === 'low').length,
        firstTs: src[Math.min(...idx)].start,
        lastTs: src[Math.max(...idx)].start,
      };
    });
  return zones
    .sort((a, b) => b.touches - a.touches || b.lastTs - a.lastTs)
    .slice(0, cfg.maxZones)
    .sort((a, b) => a.lo - b.lo);
}

// ───────────────────────────────────────── Position sizing ─────────────────────────────────────────

export interface SizingConfig {
  account: number;
  riskPct: number;
  /** 0 = use the chart row size. */
  tickSize: number;
  /** Money per tick per 1 contract/unit (0 = tickSize, i.e. linear 1-unit contracts like crypto). */
  tickValue: number;
  /** Smallest tradeable quantity step (1 for futures, 0.001 for BTC…). */
  lotStep: number;
  slMode: 'ticks' | 'bar' | 'atr';
  slTicks: number;
  /** Extra ticks beyond the bar extreme in 'bar' mode. */
  slOffsetTicks: number;
  atrMult: number;
  tpMode: 'rr' | 'ticks';
  rr: number;
  tpTicks: number;
  /** Draw SL/TP lines on the chart. */
  lines: boolean;
}

export const DEFAULT_SIZING: SizingConfig = { account: 10_000, riskPct: 1, tickSize: 0, tickValue: 0, lotStep: 1, slMode: 'ticks', slTicks: 20, slOffsetTicks: 1, atrMult: 1, tpMode: 'rr', rr: 2, tpTicks: 40, lines: false };

export interface SizingSide {
  side: 'long' | 'short';
  entry: number;
  sl: number;
  tp: number;
  slTicks: number;
  tpTicks: number;
  qty: number;
  risk: number;
  reward: number;
  rr: number;
}

export interface SizingResult {
  budget: number;
  tick: number;
  tickValue: number;
  long: SizingSide;
  short: SizingSide;
}

function stepDecimals(step: number): number {
  const s = String(step);
  return s.includes('.') ? s.length - s.indexOf('.') - 1 : 0;
}

/** Tick-exact sizing for a hypothetical market entry at `price`, for long and short simultaneously. */
export function positionSize(cfg: SizingConfig, m: { price: number; rowSize: number; barHigh: number; barLow: number; atr?: number }): SizingResult {
  const tick = cfg.tickSize > 0 ? cfg.tickSize : m.rowSize;
  const tickValue = cfg.tickValue > 0 ? cfg.tickValue : tick;
  const budget = (cfg.account * cfg.riskPct) / 100;
  const entry = fix(roundTo(m.price, tick));
  const lot = cfg.lotStep > 0 ? cfg.lotStep : 1;
  const dec = stepDecimals(lot);
  const side = (dir: 1 | -1): SizingSide => {
    let slTicks: number;
    if (cfg.slMode === 'bar') {
      const stop = dir > 0 ? m.barLow - cfg.slOffsetTicks * tick : m.barHigh + cfg.slOffsetTicks * tick;
      slTicks = Math.ceil(fix((dir > 0 ? entry - stop : stop - entry) / tick));
    } else if (cfg.slMode === 'atr') slTicks = Math.ceil(fix(((m.atr ?? 0) * cfg.atrMult) / tick));
    else slTicks = Math.round(cfg.slTicks);
    slTicks = Math.max(1, slTicks);
    const tpTicks = Math.max(1, cfg.tpMode === 'rr' ? Math.round(slTicks * cfg.rr) : Math.round(cfg.tpTicks));
    const perUnit = slTicks * tickValue;
    const qty = Number((Math.floor(budget / perUnit / lot + 1e-9) * lot).toFixed(dec));
    return {
      side: dir > 0 ? 'long' : 'short',
      entry,
      sl: fix(entry - dir * slTicks * tick),
      tp: fix(entry + dir * tpTicks * tick),
      slTicks,
      tpTicks,
      qty,
      risk: qty * perUnit,
      reward: qty * tpTicks * tickValue,
      rr: tpTicks / slTicks,
    };
  };
  return { budget, tick, tickValue, long: side(1), short: side(-1) };
}

/** Wilder-style simple ATR of the last `n` bars (true range). */
export function atr(bars: readonly FootprintBar[], n = 14): number | undefined {
  if (bars.length < 2) return undefined;
  const from = Math.max(1, bars.length - n);
  let s = 0;
  for (let i = from; i < bars.length; i++) {
    const b = bars[i];
    const pc = bars[i - 1].close;
    s += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  }
  return s / (bars.length - from);
}

// ───────────────────────────────────────── Extras: markers & structure ─────────────────────────────────────────

export interface BarMark {
  i: number;
  ts: number;
  price: number;
  kind: string;
  label: string;
  bull: boolean;
}

/** POC sitting in the wick: lower wick → bullish rejection (buyers defended), upper wick → bearish. */
export function wickPoc(bars: readonly FootprintBar[], rowSize: number, opts = { minWickTicks: 2, minPocShare: 0.1 }): BarMark[] {
  const out: BarMark[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const row = barPoc(b);
    if (row === undefined || b.volume <= 0) continue;
    const l = b.levels.get(row)!;
    if ((l.bid + l.ask) / b.volume < opts.minPocShare) continue;
    const poc = row * rowSize;
    const top = Math.max(b.open, b.close);
    const bot = Math.min(b.open, b.close);
    const minWick = opts.minWickTicks * rowSize - 1e-9;
    if (poc < bot - 1e-9 && bot - b.low >= minWick) out.push({ i, ts: b.start, price: fix(poc), kind: 'wickPoc', label: 'BP', bull: true });
    else if (poc > top + 1e-9 && b.high - top >= minWick) out.push({ i, ts: b.start, price: fix(poc), kind: 'wickPoc', label: 'SP', bull: false });
  }
  return out;
}

export interface LadderZone {
  i: number;
  ts: number;
  side: 'buy' | 'sell';
  lo: number;
  hi: number;
  rows: number;
  testedTs?: number;
}

/**
 * Volume ladder: aggressive volume strictly increasing row by row into the bar's extreme — ask volume rising
 * up to the high (buy ladder) or bid volume rising down to the low (sell ladder). The ladder's price span
 * becomes a zone that stays active until a later bar trades back into it.
 */
export function volumeLadders(bars: readonly FootprintBar[], rowSize: number, minRows = 4): LadderZone[] {
  const out: LadderZone[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (!b.levels.size) continue;
    const hiRow = Math.round(b.high / rowSize);
    const loRow = Math.round(b.low / rowSize);
    const askAt = (r: number) => b.levels.get(r)?.ask ?? 0;
    const bidAt = (r: number) => b.levels.get(r)?.bid ?? 0;
    // Buy ladder: walk down from the high while ask volume keeps decreasing (= increasing going up).
    let n = 1;
    for (let r = hiRow; r > loRow && askAt(r) > 0 && askAt(r - 1) > 0 && askAt(r) > askAt(r - 1); r--) n++;
    if (n >= minRows && askAt(hiRow) > 0) out.push({ i, ts: b.start, side: 'buy', lo: fix((hiRow - n + 1) * rowSize), hi: fix(hiRow * rowSize), rows: n });
    n = 1;
    for (let r = loRow; r < hiRow && bidAt(r) > 0 && bidAt(r + 1) > 0 && bidAt(r) > bidAt(r + 1); r++) n++;
    if (n >= minRows && bidAt(loRow) > 0) out.push({ i, ts: b.start, side: 'sell', lo: fix(loRow * rowSize), hi: fix((loRow + n - 1) * rowSize), rows: n });
  }
  for (const z of out)
    for (let j = z.i + 1; j < bars.length; j++) {
      const b = bars[j];
      if (z.side === 'buy' ? b.high >= z.lo : b.low <= z.hi) {
        z.testedTs = b.start;
        break;
      }
    }
  return out;
}

export interface AuctionMark {
  i: number;
  ts: number;
  price: number;
  side: 'high' | 'low';
  /** Both sides traded at the extreme row → auction not completed, price tends to revisit. */
  unfinished: boolean;
  /** Extreme row printed ≤ ratio × the bar's average row volume (thin, exhausted print). */
  exhaustion: boolean;
  revisitedTs?: number;
}

/** Unfinished-auction / exhaustion-print check at confirmed swing extremes. */
export function auctionMarks(bars: readonly FootprintBar[], rowSize: number, opts = { pivot: 2, exhaustRatio: 0.2 }): AuctionMark[] {
  const out: AuctionMark[] = [];
  for (const p of pivots(bars, opts.pivot)) {
    const b = bars[p.i];
    const row = Math.round(p.price / rowSize);
    const l = b.levels.get(row);
    if (!l) continue;
    const avgRow = b.volume / Math.max(1, b.levels.size);
    const unfinished = l.bid > 0 && l.ask > 0;
    const exhaustion = l.bid + l.ask <= opts.exhaustRatio * avgRow;
    if (!unfinished && !exhaustion) continue;
    const m: AuctionMark = { i: p.i, ts: b.start, price: p.price, side: p.kind, unfinished, exhaustion };
    if (unfinished)
      for (let j = p.i + 1; j < bars.length; j++)
        if (p.kind === 'high' ? bars[j].high > p.price : bars[j].low < p.price) {
          m.revisitedTs = bars[j].start;
          break;
        }
    out.push(m);
  }
  return out;
}

export interface GapConfig {
  tz: string;
  start: string;
  end: string;
  minTicks: number;
}

export const DEFAULT_GAP: GapConfig = { tz: 'America/New_York', start: '09:30', end: '16:00', minTicks: 4 };

export interface SessionGap {
  key: string;
  ts: number;
  prevClose: number;
  open: number;
  sizeTicks: number;
  up: boolean;
  /** 0–1 progress back toward prevClose. */
  fill: number;
  filledTs?: number;
}

/** Gap between a session's first open and the previous occurrence's last close; tracked until filled. */
export function sessionGaps(bars: readonly FootprintBar[], cfg: GapConfig, tick: number): SessionGap[] {
  const ranges = windowRanges(bars, cfg.tz, cfg.start, cfg.end, Infinity);
  const out: SessionGap[] = [];
  for (let k = 1; k < ranges.length; k++) {
    const prevClose = bars[ranges[k - 1].lastIdx].close;
    const first = bars[ranges[k].firstIdx];
    const gap = first.open - prevClose;
    if (Math.abs(gap) < cfg.minTicks * tick - 1e-9) continue;
    const up = gap > 0;
    const g: SessionGap = { key: ranges[k].key, ts: first.start, prevClose, open: first.open, sizeTicks: Math.round(Math.abs(gap) / tick), up, fill: 0 };
    let best = first.open;
    for (let j = ranges[k].firstIdx; j < bars.length; j++) {
      const b = bars[j];
      best = up ? Math.min(best, b.low) : Math.max(best, b.high);
      if (up ? b.low <= prevClose : b.high >= prevClose) {
        g.filledTs = b.start;
        break;
      }
    }
    g.fill = g.filledTs !== undefined ? 1 : clamp(Math.abs(first.open - best) / Math.abs(gap), 0, 1);
    out.push(g);
  }
  return out;
}

export interface EqualLevel {
  side: 'high' | 'low';
  price: number;
  members: number[];
  firstTs: number;
  lastTs: number;
  sweptTs?: number;
}

/** Equal highs / lows: ≥ 2 confirmed pivots within `tolTicks`, tracked until price trades beyond them (swept). */
export function equalLevels(bars: readonly FootprintBar[], tick: number, opts = { pivot: 3, tolTicks: 2, maxAgeBars: 300 }): EqualLevel[] {
  const piv = pivots(bars, opts.pivot);
  const byConfirm = new Map<number, typeof piv>();
  for (const p of piv) {
    const c = p.i + opts.pivot;
    if (!byConfirm.has(c)) byConfirm.set(c, []);
    byConfirm.get(c)!.push(p);
  }
  const tol = opts.tolTicks * tick + 1e-9;
  const all: Array<EqualLevel & { lastIdx: number }> = [];
  for (let j = 0; j < bars.length; j++) {
    const b = bars[j];
    for (const c of all) {
      if (c.sweptTs !== undefined || j <= c.lastIdx) continue;
      if (c.side === 'high' ? b.high > c.price + tol : b.low < c.price - tol) c.sweptTs = b.start;
    }
    for (const p of byConfirm.get(j) ?? []) {
      const hit = all.find((c) => c.side === p.kind && c.sweptTs === undefined && Math.abs(c.price - p.price) <= tol && p.i - c.lastIdx <= opts.maxAgeBars);
      if (hit) {
        hit.members.push(p.i);
        hit.lastIdx = p.i;
        hit.lastTs = bars[p.i].start;
        hit.price = p.kind === 'high' ? Math.max(hit.price, p.price) : Math.min(hit.price, p.price);
      } else all.push({ side: p.kind, price: p.price, members: [p.i], firstTs: bars[p.i].start, lastTs: bars[p.i].start, lastIdx: p.i });
    }
  }
  return all.filter((c) => c.members.length >= 2).map(({ lastIdx: _l, ...c }) => c);
}

export interface StructureLabel {
  i: number;
  ts: number;
  price: number;
  label: 'HH' | 'LH' | 'HL' | 'LL';
}

export interface StructureBreak {
  i: number;
  ts: number;
  level: number;
  fromTs: number;
  kind: 'BOS' | 'CHoCH';
  dir: 'up' | 'down';
}

/** Swing labels (HH/LH/HL/LL) + break of structure / change of character on a CLOSE beyond the last swing. */
export function marketStructure(bars: readonly FootprintBar[], k = 3): { labels: StructureLabel[]; breaks: StructureBreak[]; trend: 'up' | 'down' | 'none' } {
  const piv = pivots(bars, k);
  const confirmAt = new Map<number, typeof piv>();
  for (const p of piv) {
    if (!confirmAt.has(p.i + k)) confirmAt.set(p.i + k, []);
    confirmAt.get(p.i + k)!.push(p);
  }
  const labels: StructureLabel[] = [];
  const breaks: StructureBreak[] = [];
  let lastHigh: { i: number; price: number; broken: boolean } | undefined;
  let lastLow: { i: number; price: number; broken: boolean } | undefined;
  let trend: 'up' | 'down' | 'none' = 'none';
  for (let j = 0; j < bars.length; j++) {
    for (const p of confirmAt.get(j) ?? []) {
      if (p.kind === 'high') {
        if (lastHigh) labels.push({ i: p.i, ts: bars[p.i].start, price: p.price, label: p.price > lastHigh.price ? 'HH' : 'LH' });
        lastHigh = { i: p.i, price: p.price, broken: false };
      } else {
        if (lastLow) labels.push({ i: p.i, ts: bars[p.i].start, price: p.price, label: p.price > lastLow.price ? 'HL' : 'LL' });
        lastLow = { i: p.i, price: p.price, broken: false };
      }
    }
    const c = bars[j].close;
    if (lastHigh && !lastHigh.broken && j > lastHigh.i && c > lastHigh.price) {
      lastHigh.broken = true;
      breaks.push({ i: j, ts: bars[j].start, level: lastHigh.price, fromTs: bars[lastHigh.i].start, kind: trend === 'down' ? 'CHoCH' : 'BOS', dir: 'up' });
      trend = 'up';
    }
    if (lastLow && !lastLow.broken && j > lastLow.i && c < lastLow.price) {
      lastLow.broken = true;
      breaks.push({ i: j, ts: bars[j].start, level: lastLow.price, fromTs: bars[lastLow.i].start, kind: trend === 'up' ? 'CHoCH' : 'BOS', dir: 'down' });
      trend = 'down';
    }
  }
  return { labels, breaks, trend };
}

export interface VolumeExtreme {
  i: number;
  ts: number;
  z: number;
  buy: boolean;
  /** Also a wide-range bar (≥ climaxRange × average range). */
  climax: boolean;
}

/** Bars whose volume z-score vs the PRIOR `lookback` bars exceeds `z`. */
export function volumeExtremes(bars: readonly FootprintBar[], opts = { lookback: 50, z: 2.5, climaxRange: 1.5 }): VolumeExtreme[] {
  const out: VolumeExtreme[] = [];
  for (let i = 10; i < bars.length; i++) {
    const win = bars.slice(Math.max(0, i - opts.lookback), i);
    const { mean, sd } = meanSd(win.map((b) => b.volume));
    if (!(sd > 0)) continue;
    const z = (bars[i].volume - mean) / sd;
    if (z < opts.z) continue;
    const avgR = win.reduce((s, b) => s + (b.high - b.low), 0) / win.length;
    out.push({ i, ts: bars[i].start, z, buy: bars[i].delta >= 0, climax: bars[i].high - bars[i].low >= opts.climaxRange * avgR });
  }
  return out;
}

export interface CvdVwapPoint {
  cvd: number;
  mean: number;
  sd: number;
  z: number;
}

/** Session cumulative delta, its volume-weighted mean ("VWAP of CVD") and σ; z = distance in σ. */
export function cvdVwap(bars: readonly FootprintBar[], isNewSession: (i: number) => boolean): CvdVwapPoint[] {
  const out: CvdVwapPoint[] = [];
  let cvd = 0;
  let w = 0;
  let wx = 0;
  let wx2 = 0;
  for (let i = 0; i < bars.length; i++) {
    if (i === 0 || isNewSession(i)) cvd = w = wx = wx2 = 0;
    const b = bars[i];
    cvd += b.delta;
    const wt = Math.max(b.volume, 1e-9);
    w += wt;
    wx += wt * cvd;
    wx2 += wt * cvd * cvd;
    const mean = wx / w;
    const sd = Math.sqrt(Math.max(0, wx2 / w - mean * mean));
    out.push({ cvd, mean, sd, z: sd > 1e-12 ? (cvd - mean) / sd : 0 });
  }
  return out;
}

/**
 * Delta reversal with an adaptive band: bar i−1's delta is beyond mean ± k·σ of the `lookback` bars before it,
 * and bar i flips delta sign AND confirms with price (closes beyond bar i−1's close, in its own direction).
 */
export function deltaReversals(bars: readonly FootprintBar[], opts = { lookback: 30, k: 2 }): BarMark[] {
  const out: BarMark[] = [];
  for (let i = 2; i < bars.length; i++) {
    const ref = bars.slice(Math.max(0, i - 1 - opts.lookback), i - 1);
    if (ref.length < 5) continue;
    const { mean, sd } = meanSd(ref.map((b) => b.delta));
    if (!(sd > 0)) continue;
    const p = bars[i - 1];
    const b = bars[i];
    if (p.delta < mean - opts.k * sd && b.delta > 0 && b.close > p.close && b.close > b.open) out.push({ i, ts: b.start, price: b.low, kind: 'deltaRev', label: 'Δ↑', bull: true });
    else if (p.delta > mean + opts.k * sd && b.delta < 0 && b.close < p.close && b.close < b.open) out.push({ i, ts: b.start, price: b.high, kind: 'deltaRev', label: 'Δ↓', bull: false });
  }
  return out;
}
