/**
 * Shared engine for the Community pack (communityPack.ts indicators, communityStrategies.ts strategies): exchange-clock
 * session keys, opening ranges, and one trade engine that turns signals into entry / stop / target lines on the chart and
 * a record (R and %) the Community scanner reads.
 *
 * Conventions (same as library.ts): plain number[] per series, NaN = nothing, bar i uses bars 0..i only. A signal fires on
 * the close of bar i and the trade is filled at that close (or at the bar's open for "at the open" rules); stops and
 * targets are checked from the next bar, the stop first when one bar touches both (the conservative reading).
 */
import { flipLevels } from './tradeDir';
import { atr, type IndicatorDef, type InputDef, type Inputs, type Ohlcv } from './library';

export const NaNs = (n: number): number[] => new Array<number>(n).fill(NaN);
export const ok = (x: number | undefined): x is number => typeof x === 'number' && Number.isFinite(x);
export const N = (p: Inputs, k: string) => Number(p[k]);
export const B = (p: Inputs, k: string) => p[k] === true || p[k] === 'true';
export const S = (p: Inputs, k: string) => String(p[k]);
export const int = (id: string, label: string, def: number, min = 1, max = 500): InputDef => ({ id, label, type: 'int', default: def, min, max, step: 1 });
export const flt = (id: string, label: string, def: number, min = 0, max = 100, step = 0.1): InputDef => ({ id, label, type: 'float', default: def, min, max, step });
export const bool = (id: string, label: string, def: boolean): InputDef => ({ id, label, type: 'bool', default: def });
export const sel = (id: string, label: string, def: string, options: string[]): InputDef => ({ id, label, type: 'select', default: def, options });

// ── Exchange clock ──
export const TZ_OPTS = ['New York', 'London', 'UTC'];
const IANA: Record<string, string> = { 'New York': 'America/New_York', London: 'Europe/London', UTC: 'UTC' };
const fmts = new Map<string, Intl.DateTimeFormat>();
const offCache = new Map<string, number>();
/** Minutes the zone is ahead of UTC at time t (cached per zone and UTC hour; DST changes on the hour). */
function offsetMin(t: number, tz: string): number {
  const zone = IANA[tz] ?? 'America/New_York';
  if (zone === 'UTC') return 0;
  const hb = Math.floor(t / 3_600_000);
  const key = `${zone}|${hb}`;
  const c = offCache.get(key);
  if (c !== undefined) return c;
  let f = fmts.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    fmts.set(zone, f);
  }
  const ref = hb * 3_600_000;
  const parts: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(ref))) if (x.type !== 'literal') parts[x.type] = Number(x.value);
  const local = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute);
  const off = Math.round((local - ref) / 60_000);
  if (offCache.size > 50_000) offCache.clear();
  offCache.set(key, off);
  return off;
}
export interface Clock {
  /** Local calendar day number (days since 1970-01-01 in the zone). */
  day: number[];
  /** Local minute of the day, 0..1439. */
  min: number[];
  /** Local weekday, 0 = Sunday. */
  wd: number[];
  /** Bar length in minutes (median spacing). */
  barMin: number;
}
export function clock(time: readonly number[], tz: string): Clock {
  const n = time.length;
  const day = new Array<number>(n);
  const min = new Array<number>(n);
  const wd = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const l = time[i] + offsetMin(time[i], tz) * 60_000;
    const d = Math.floor(l / 86_400_000);
    day[i] = d;
    min[i] = Math.floor((l - d * 86_400_000) / 60_000);
    wd[i] = (((d + 4) % 7) + 7) % 7;
  }
  const gaps: number[] = [];
  for (let i = Math.max(1, n - 200); i < n; i++) gaps.push(time[i] - time[i - 1]);
  gaps.sort((a, b) => a - b);
  const barMin = gaps.length ? Math.max(1, Math.round(gaps[Math.floor(gaps.length / 2)] / 60_000)) : 1;
  return { day, min, wd, barMin };
}
/** 930 → 570 minutes. */
export const hhmm = (v: number) => Math.floor(v / 100) * 60 + (v % 100);
export const intraday = (c: Clock) => c.barMin < 1440;

/**
 * Range of the bars that START inside [from, from + len) each local day. Values are NaN until the range is complete (the
 * bar that reaches its end has closed), then held for the rest of the day.
 */
export function dayRange(d: Ohlcv, c: Clock, from: number, len: number): { hi: number[]; lo: number[] } {
  const n = d.close.length;
  const hi = NaNs(n);
  const lo = NaNs(n);
  let day = NaN;
  let h = -Infinity;
  let l = Infinity;
  let complete = false;
  for (let i = 0; i < n; i++) {
    if (c.day[i] !== day) {
      day = c.day[i];
      h = -Infinity;
      l = Infinity;
      complete = false;
    }
    const m = c.min[i];
    if (m >= from && m < from + len) {
      h = Math.max(h, d.high[i]);
      l = Math.min(l, d.low[i]);
    }
    if (!complete && h > -Infinity && m >= from && m + c.barMin >= from + len) complete = true;
    if (complete) {
      hi[i] = h;
      lo[i] = l;
    }
  }
  return { hi, lo };
}
/** Session keys for sessionVwap: the local day, or only inside [from, to) (RTH), else undefined. */
export const dayKeys = (c: Clock, from?: number, to?: number): Array<number | undefined> => c.day.map((dd, i) => (from === undefined || (c.min[i] >= from && c.min[i] < (to ?? 1440)) ? dd : undefined));

// ── Signals and trades ──
export interface Sig {
  i: number;
  dir: 1 | -1;
  /** Stop price (undefined = no stop: exits on target / exit rule / time only). */
  stop?: number;
  /** Target price; if missing, targetR × risk. */
  target?: number;
  /** Fill at the bar's open instead of its close. */
  atOpen?: boolean;
}
export interface TradeOpts {
  /** Target in R when a signal has no target of its own (0 = none). */
  targetR: number;
  /** R multiples drawn as TP1..TP3 (the trade itself exits at the target). */
  ladder?: number[];
  maxHold?: number;
  /** Exit at this bar's close (session flat, exit rule); asked on every bar while a trade is open. */
  exitAt?: (i: number, dir: 1 | -1) => boolean;
  /** An opposite signal closes the trade and opens the new one. */
  reverse?: boolean;
}
export interface TradeOut {
  [series: string]: number[];
  buy: number[];
  sell: number[];
  entry: number[];
  sl: number[];
  tp: number[];
  tp1: number[];
  tp2: number[];
  tp3: number[];
  /** At each exit bar: the result in R (NaN when the trade had no stop) and in %. */
  _r: number[];
  _pct: number[];
  /** +1 / −1 on every bar a trade is open (the scanner's live state). */
  _pos: number[];
}
/** The direction the running indicator's trades are taken in (set by withDirection around its synchronous compute). */
let flip: 'opposite' | 'mirror' | undefined;
/** The current flip, for engines with their own trade loop. */
export const flipNow = () => flip;
/** Adds a "Trade direction" input to a strategy: With (its own trades), Opposite or Mirror (src/indicators/tradeDir.ts). */
export function withDirection(def: IndicatorDef): IndicatorDef {
  return {
    ...def,
    inputs: [...def.inputs, sel('direction', 'Trade direction', 'With', ['With', 'Opposite', 'Mirror'])],
    compute(d, p) {
      flip = p.direction === 'Opposite' ? 'opposite' : p.direction === 'Mirror' ? 'mirror' : undefined;
      try {
        return def.compute(d, p);
      } finally {
        flip = undefined;
      }
    },
  };
}
/** One trade at a time; signals while a trade is open are ignored unless `reverse` and opposite. */
/** One trade of a Community strategy, for the Report tab. Without a stop `stop` is undefined. */
export interface CommunityTrade {
  i: number;
  dir: 1 | -1;
  entry: number;
  stop?: number;
  target?: number;
  /** Bought or sold at the bar's open instead of its close. */
  atOpen: boolean;
  exitI?: number;
  exit?: number;
}
/** The trades behind a result, by its `_pos` series (which every strategy passes on as it is). */
export const communityTrades = new WeakMap<readonly number[], CommunityTrade[]>();

export function runTrades(d: Ohlcv, sigs: readonly Sig[], o: TradeOpts): TradeOut {
  const n = d.close.length;
  const out: TradeOut = { buy: NaNs(n), sell: NaNs(n), entry: NaNs(n), sl: NaNs(n), tp: NaNs(n), tp1: NaNs(n), tp2: NaNs(n), tp3: NaNs(n), _r: NaNs(n), _pct: NaNs(n), _pos: new Array<number>(n).fill(0) };
  const byBar = new Map<number, Sig>();
  for (const s of sigs) if (s.i >= 0 && s.i < n && !byBar.has(s.i)) byBar.set(s.i, s);
  const a = atr(d, 14);
  // `sig` = the strategy's own side (its exit rule and reversals follow it); `dir` = the side traded.
  let pos: { dir: 1 | -1; sig: 1 | -1; en: number; st?: number; tg?: number; risk: number; i: number; ld: number[] } | undefined;
  const list: CommunityTrade[] = [];
  communityTrades.set(out._pos, list);
  const close = (i: number, px: number) => {
    if (!pos) return;
    Object.assign(list[list.length - 1], { exitI: i, exit: px });
    const mv = pos.dir * (px - pos.en);
    out._pct[i] = (mv / pos.en) * 100;
    out._r[i] = pos.risk > 0 ? mv / pos.risk : NaN;
    pos = undefined;
  };
  const checkExit = (i: number): boolean => {
    if (!pos) return false;
    const { dir, st, tg } = pos;
    const hitSt = st !== undefined && (dir > 0 ? d.low[i] <= st : d.high[i] >= st);
    const hitTg = tg !== undefined && (dir > 0 ? d.high[i] >= tg : d.low[i] <= tg);
    // A gap through the level fills at the open (worse for a stop, better for a target).
    if (hitSt) close(i, dir > 0 ? Math.min(st!, d.open[i]) : Math.max(st!, d.open[i]));
    else if (hitTg) close(i, dir > 0 ? Math.max(tg!, d.open[i]) : Math.min(tg!, d.open[i]));
    return hitSt || hitTg;
  };
  const open = (s: Sig, i: number) => {
    const en = s.atOpen ? d.open[i] : d.close[i];
    if (!ok(en) || en <= 0) return;
    let st = ok(s.stop) && (s.dir > 0 ? s.stop < en : s.stop > en) ? s.stop : undefined;
    let risk = st !== undefined ? Math.abs(en - st) : 0;
    let tg = ok(s.target) && (s.dir > 0 ? s.target > en : s.target < en) ? s.target : risk > 0 && o.targetR > 0 ? en + s.dir * o.targetR * risk : undefined;
    let dir = s.dir;
    if (flip) {
      dir = -s.dir as 1 | -1;
      if (st !== undefined) {
        // No target of its own (exits on a rule): Opposite keeps the rule exit only; Mirror needs a stop, so 1.5 × risk.
        const f = flipLevels({ dir: s.dir, entry: en, stop: st, target: tg }, flip);
        const own = tg !== undefined;
        st = f?.stop;
        tg = own || flip === 'mirror' ? f?.target : undefined;
      } else {
        // No stop: the old target is where this side is wrong.
        st = tg;
        tg = undefined;
      }
      risk = st !== undefined ? Math.abs(en - st) : 0;
    }
    pos = { dir, sig: s.dir, en, st, tg, risk, i, ld: (o.ladder ?? []).map((r) => (risk > 0 ? en + dir * r * risk : NaN)) };
    list.push({ i, dir, entry: en, stop: st, target: tg, atOpen: !!s.atOpen });
    const pad = 0.15 * (ok(a[i]) ? a[i] : 0);
    if (dir > 0) out.buy[i] = d.low[i] - pad;
    else out.sell[i] = d.high[i] + pad;
    if (s.atOpen) checkExit(i);
  };
  for (let i = 0; i < n; i++) {
    if (pos && i > pos.i && !checkExit(i) && ((o.maxHold && i - pos.i >= o.maxHold) || (o.exitAt && o.exitAt(i, pos.sig)))) close(i, d.close[i]);
    const s = byBar.get(i);
    if (s) {
      if (!pos) open(s, i);
      else if (o.reverse && s.dir !== pos.sig && i > pos.i) {
        close(i, d.close[i]);
        open(s, i);
      }
    }
    if (pos) {
      out._pos[i] = pos.dir;
      out.entry[i] = pos.en;
      if (pos.st !== undefined) out.sl[i] = pos.st;
      if (pos.tg !== undefined) out.tp[i] = pos.tg;
      out.tp1[i] = pos.ld[0] ?? NaN;
      out.tp2[i] = pos.ld[1] ?? NaN;
      out.tp3[i] = pos.ld[2] ?? NaN;
    }
  }
  return out;
}

/** Rising edge of a condition: true on the first bar it holds. */
export const edges = (cond: readonly boolean[]): boolean[] => cond.map((c, i) => c && !(i > 0 && cond[i - 1]));
/** Relative volume: volume ÷ its SMA (NaN when the feed has no volume). */
export function relVol(v: readonly number[], len: number): number[] {
  const out = NaNs(v.length);
  let s = 0;
  for (let i = 0; i < v.length; i++) {
    s += v[i] || 0;
    if (i >= len) s -= v[i - len] || 0;
    if (i >= len - 1 && s > 0) out[i] = (v[i] || 0) / (s / len);
  }
  return out;
}
/** Volume filter that passes everything when the market has no volume. */
export const volOk = (rv: readonly number[], i: number, min: number) => !ok(rv[i]) || rv[i] >= min;
/** Most recent confirmed pivot high / low (len bars each side), known `len` bars after it formed. */
export function lastPivots(d: Ohlcv, len: number): { ph: number[]; pl: number[]; phPrev: number[]; plPrev: number[] } {
  const n = d.close.length;
  const ph = NaNs(n);
  const pl = NaNs(n);
  const phPrev = NaNs(n);
  const plPrev = NaNs(n);
  let h = NaN;
  let l = NaN;
  let h0 = NaN;
  let l0 = NaN;
  for (let i = 2 * len; i < n; i++) {
    const j = i - len;
    let isH = true;
    let isL = true;
    for (let k = j - len; k <= j + len; k++) {
      if (k === j) continue;
      if (d.high[k] >= d.high[j]) isH = false;
      if (d.low[k] <= d.low[j]) isL = false;
    }
    if (isH) {
      h0 = h;
      h = d.high[j];
    }
    if (isL) {
      l0 = l;
      l = d.low[j];
    }
    ph[i] = h;
    pl[i] = l;
    phPrev[i] = h0;
    plPrev[i] = l0;
  }
  return { ph, pl, phPrev, plPrev };
}
