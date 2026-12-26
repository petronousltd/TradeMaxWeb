import { tfBucketStart } from '../core/timeframes';
/**
 * CRT Pro — multi-timeframe Candle Range Theory with four entry models. A clean-room build from the visible behaviour
 * of a commercial CRT indicator (the user's "Pack 10" spec: research frames + a written spec); no vendor code or name.
 * Pure: the chart layer (src/ui/crtMount.ts), the tests and the study use it. Nothing is traded.
 *
 *  1. CRT on a higher timeframe TF (closed TF candles only): mother candle C1 = the range (CRH / CRL); the next candle
 *     C2 sweeps below CRL (bull) or above CRH (bear) and CLOSES BACK INSIDE the range → confirmed at C2's close. A C2
 *     that swept both sides is skipped. Optional quality filter: C1 range ≥ k × ATR 14 (TF), sweep depth ≤ x × range,
 *     close back inside by ≥ y × range, close in the right half of C2.
 *  2. Levels: TP1 = CRL + 0.5 × range, TP2 = CRL + tp2Lvl × range (default 0.90), TP3 = CRH (bear mirrored);
 *     SL = the sweep extreme ∓ slBufAtr × ATR (TF).
 *  3. Tracking on the CHART's candles from C2's close: TP1 / TP2 / TP3 reached before the SL (a bar touching both
 *     counts the SL first); ends at TP3, the SL, or the next confirmed CRT on the same TF.
 *  4. Entry models on the chart's candles (each a limit order; stop = the CRT's SL; 50 % off at TP1 and the stop to
 *     break-even, the rest at TP2):
 *     - CRT Fibo: by default the fibA–fibB retrace band of C2's sweep leg (sweep extreme → C2 close); optionally
 *       (fibMode 'ext') the fibExtA–fibExtB × range band beyond the swept end (below CRL, bull); limit at the band's
 *       near edge;
 *     - iFVG: an opposite fair-value gap formed after C2 opened that price CLOSED THROUGH; limit at its edge once price
 *       moved away from it;
 *     - Demand / Supply: the first fair-value gap in the CRT's direction after the sweep (≥ dzMinAtr × ATR); limit at its
 *       outer edge; dropped when closed through or when TP2 trades first;
 *     - Golden Zone: gzA–gzB retrace of the swing from the sweep extreme to the best price since; follows the swing,
 *       locks when price touches it (limit at its near edge).
 *  5. The forming TF candle: an UNCONFIRMED CRT as soon as it has swept one side of the last closed candle (before
 *     its close; never counted in stats).
 */

export interface CrtBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type CrtModel = 'fibo' | 'ifvg' | 'demand' | 'golden';
export const CRT_MODELS: CrtModel[] = ['fibo', 'ifvg', 'demand', 'golden'];

export interface CrtParams {
  tp2Lvl: number;
  slBufAtr: number;
  quality: boolean;
  qMinRangeAtr: number;
  qMaxSweep: number;
  qMinCloseBack: number;
  qCloseHalf: boolean;
  /** CRT Fibo zone: 'ext' = a band beneath CRL / above CRH at fibExtA–fibExtB × range (reproduces the reference
   *  `1H Entry 3989.21 – 3991.19` = CRL 3996.40 − 0.21…0.29 × 24.80, below the swept low); 'retrace' = fibA–fibB of
   *  the sweep leg. */
  fibMode: 'ext' | 'retrace' | 'both';
  fibExtA: number;
  fibExtB: number;
  fibA: number;
  fibB: number;
  ifvgMinAtr: number;
  dzMinAtr: number;
  gzA: number;
  gzB: number;
  models: Record<CrtModel, boolean>;
  /** Share closed at TP1 (the stop then moves to break-even). */
  partial: number;
}

export const CRT_DEFAULTS: CrtParams = {
  tp2Lvl: 0.9,
  slBufAtr: 0.05,
  quality: false,
  qMinRangeAtr: 0.8,
  qMaxSweep: 0.5,
  qMinCloseBack: 0.1,
  qCloseHalf: true,
  // The user kept the original retrace zone as the default; the band below the swept low ('ext', fitted to the one
  // labelled example) is also built: alone, or both zones together ('both').
  fibMode: 'retrace',
  fibExtA: 0.21,
  fibExtB: 0.29,
  fibA: 0.618,
  fibB: 0.705,
  ifvgMinAtr: 0.05,
  dzMinAtr: 0.1,
  gzA: 0.5,
  gzB: 0.618,
  models: { fibo: true, ifvg: true, demand: true, golden: true },
  partial: 0.5,
};

export interface CrtEntry {
  model: CrtModel;
  dir: 1 | -1;
  /** Zone (iFVG: a line, top = bot). */
  top: number;
  bot: number;
  limit: number;
  /** Time the zone / line appears (and its start for drawing). */
  tShown: number;
  /** Golden Zone swing (for drawing). */
  swing?: { from: number; to: number };
  /** CRT Fibo: this is the zone beyond the swept end (fibMode 'ext' / 'both'), not the sweep-leg retrace. */
  fiboExt?: boolean;
  tFill?: number;
  /** Realised R: −1 stop, partial × R(TP1) after break-even, partial × R(TP1) + rest × R(TP2) at TP2; undefined while open. */
  r?: number;
  how?: 'tp2' | 'be' | 'sl';
  tEnd?: number;
  /** Not filled and dropped (broken / TP2 first / setup over). */
  dropped?: boolean;
}

export interface CrtSetup {
  tf: number;
  dir: 1 | -1;
  /** C1 / C2 open times, C2 close = confirmation. */
  t1: number;
  t2: number;
  tConf: number;
  crh: number;
  crl: number;
  tp1: number;
  tp2: number;
  tp3: number;
  sl: number;
  /** Sweep extreme (the manipulation) and C2's close. */
  sweep: number;
  c2c: number;
  confirmed: boolean;
  /** Chart bars cover it (TP / SL tracked). */
  tracked: boolean;
  hit: { tp1?: number; tp2?: number; tp3?: number; sl?: number };
  tEnd?: number;
  endHow?: 'tp3' | 'sl' | 'replaced';
  entries: CrtEntry[];
}

export interface CrtTfResult {
  tf: number;
  setups: CrtSetup[];
  /** The forming TF candle's unconfirmed CRT. */
  unconfirmed?: CrtSetup;
}

export type CrtState = 'Waiting' | 'Unconfirmed' | 'Confirmed' | 'Entry hit' | 'TP1' | 'TP2' | 'TP3' | 'SL';

const nz = (x: number, y = 0) => (Number.isFinite(x) ? x : y);

function atrOf(b: readonly CrtBar[], n = 14): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let prev = NaN;
  let sum = 0;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    if (i < n) {
      sum += tr;
      if (i === n - 1) out[i] = prev = sum / n;
    } else out[i] = prev = (prev * (n - 1) + tr) / n;
  }
  return out;
}

/**
 * The CRT of mother `c1` and sweep candle `c2` on timeframe `tf`, or undefined. `atr` = ATR 14 of the TF at c1.
 * `live` = c2 is still forming: a one-sided sweep is enough (the spec: "before C2 closes, the setup is unconfirmed";
 * reference frame 06 shows the entry zone while price is still below CRL); the close rules wait for the close.
 */
export function crtOf(c1: CrtBar, c2: CrtBar, tf: number, atr: number, p: CrtParams = CRT_DEFAULTS, live = false): CrtSetup | undefined {
  const range = c1.h - c1.l;
  if (!(range > 0)) return undefined;
  const bull = c2.l < c1.l && (live || (c2.c > c1.l && c2.c < c1.h));
  const bear = c2.h > c1.h && (live || (c2.c < c1.h && c2.c > c1.l));
  if (bull === bear) return undefined; // neither, or swept both sides
  const dir: 1 | -1 = bull ? 1 : -1;
  const sweep = bull ? c2.l : c2.h;
  if (p.quality) {
    if (Number.isFinite(atr) && range < p.qMinRangeAtr * atr) return undefined;
    if ((bull ? c1.l - c2.l : c2.h - c1.h) > p.qMaxSweep * range) return undefined;
    if (!live && (bull ? c2.c - c1.l : c1.h - c2.c) < p.qMinCloseBack * range) return undefined;
    const mid = (c2.h + c2.l) / 2;
    if (!live && p.qCloseHalf && (bull ? c2.c < mid : c2.c > mid)) return undefined;
  }
  const from = bull ? c1.l : c1.h;
  const buf = p.slBufAtr * nz(atr, range * 0.1);
  return {
    tf,
    dir,
    t1: c1.t,
    t2: c2.t,
    tConf: c2.t + tf,
    crh: c1.h,
    crl: c1.l,
    tp1: from + dir * 0.5 * range,
    tp2: from + dir * p.tp2Lvl * range,
    tp3: bull ? c1.h : c1.l,
    sl: sweep - dir * buf,
    sweep,
    c2c: c2.c,
    confirmed: true,
    tracked: false,
    hit: {},
    entries: [],
  };
}

const lowerBound = (b: readonly CrtBar[], t: number) => {
  let lo = 0, hi = b.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (b[m].t < t) lo = m + 1;
    else hi = m;
  }
  return lo;
};

/** R of a filled entry with the CRT's TP1 / TP2 / SL, from bar `k0` (the fill bar) of `bars`; mutates `e`. */
function manage(e: CrtEntry, s: CrtSetup, bars: readonly CrtBar[], k0: number, until: number, p: CrtParams): void {
  const d = e.dir;
  const risk = (e.limit - s.sl) * d;
  if (!(risk > 0)) {
    e.dropped = true;
    e.tFill = undefined;
    return;
  }
  const r1 = ((s.tp1 - e.limit) * d) / risk;
  const r2 = ((s.tp2 - e.limit) * d) / risk;
  const part = r1 > 0 ? p.partial : 0; // filled beyond TP1: all at TP2
  let tp1Done = false;
  let stop = s.sl;
  for (let k = k0; k < bars.length && bars[k].t < until; k++) {
    const b = bars[k];
    const adverse = d === 1 ? b.l <= stop : b.h >= stop;
    if (adverse) {
      e.r = tp1Done ? part * r1 : -1;
      e.how = tp1Done ? 'be' : 'sl';
      e.tEnd = b.t;
      return;
    }
    if (k === k0) continue; // the fill bar: its favourable side may have traded before the limit filled
    if (!tp1Done && part > 0 && (d === 1 ? b.h >= s.tp1 : b.l <= s.tp1)) {
      tp1Done = true;
      stop = e.limit; // break-even from the next bar
    }
    if (d === 1 ? b.h >= s.tp2 : b.l <= s.tp2) {
      e.r = part * r1 + (1 - part) * r2;
      e.how = 'tp2';
      e.tEnd = b.t;
      return;
    }
  }
}

/** The four entry models of one confirmed (or unconfirmed: preview only) CRT on the chart's bars. */
function entriesFor(s: CrtSetup, bars: readonly CrtBar[], chartAtr: number[], until: number, p: CrtParams): CrtEntry[] {
  const d = s.dir;
  const out: CrtEntry[] = [];
  const kConf = lowerBound(bars, s.tConf);
  const k2 = lowerBound(bars, s.t2);
  const fill = (e: CrtEntry, from: number) => {
    for (let k = from; k < bars.length && bars[k].t < until; k++) {
      const b = bars[k];
      if (e.model === 'demand' && (d === 1 ? b.c < e.bot : b.c > e.top)) return void (e.dropped = true);
      if (d === 1 ? b.h >= s.tp2 : b.l <= s.tp2) return void (e.dropped = true); // TP2 traded before the fill
      if (d === 1 ? b.l <= e.limit : b.h >= e.limit) {
        e.tFill = b.t;
        manage(e, s, bars, k, until, p);
        return;
      }
    }
  };

  // CRT Fibo zone: 'ext' = fibExtA–fibExtB × range beyond the swept end (below CRL for a bull CRT); 'retrace' = the
  // fibA–fibB retrace of the sweep leg (sweep extreme → C2 close).
  // 'both' = the two zones, each its own entry (the retrace first).
  if (p.models.fibo) {
    const range = s.crh - s.crl, from = d === 1 ? s.crl : s.crh;
    const leg = s.c2c - s.sweep;
    const zones: Array<[number, number, boolean]> = [];
    if (p.fibMode !== 'ext') zones.push([s.c2c - p.fibA * leg, s.c2c - p.fibB * leg, false]);
    if (p.fibMode !== 'retrace') zones.push([from - d * p.fibExtA * range, from - d * p.fibExtB * range, true]);
    for (const [a, b, ext] of zones) {
      const e: CrtEntry = { model: 'fibo', dir: d, top: Math.max(a, b), bot: Math.min(a, b), limit: d === 1 ? Math.max(a, b) : Math.min(a, b), tShown: s.t2, ...(ext ? { fiboExt: true } : {}) };
      out.push(e);
      if (s.confirmed) fill(e, kConf);
    }
  }

  // iFVG: an opposite FVG formed after C2 opened, closed through (inverted); entry at its edge after price moved away.
  if (p.models.ifvg) {
    for (let j = Math.max(2, k2); j < bars.length && bars[j].t < until; j++) {
      const gap = d === 1 ? bars[j - 2].l - bars[j].h : bars[j].l - bars[j - 2].h; // bear FVG for a bull CRT
      if (!(gap > 0) || gap < p.ifvgMinAtr * nz(chartAtr[j], 0)) continue;
      const line = d === 1 ? bars[j - 2].l : bars[j - 2].h;
      let inv = -1;
      for (let m = j + 1; m < bars.length && bars[m].t < until; m++)
        if (d === 1 ? bars[m].c > line : bars[m].c < line) {
          inv = m;
          break;
        }
      if (inv < 0) continue;
      const e: CrtEntry = { model: 'ifvg', dir: d, top: line, bot: line, limit: line, tShown: bars[inv].t };
      out.push(e);
      if (s.confirmed) {
        // Wait until price is away from the line (a bar entirely beyond it), then the return fills.
        let k = Math.max(inv + 1, kConf);
        while (k < bars.length && bars[k].t < until && !(d === 1 ? bars[k].l > line : bars[k].h < line)) k++;
        fill(e, k + 1);
      }
      break;
    }
  }

  // Demand / Supply: the first FVG in the CRT's direction after the sweep bar.
  if (p.models.demand) {
    let kSweep = k2;
    for (let k = k2; k < bars.length && bars[k].t < s.tConf; k++) if (d === 1 ? bars[k].l < bars[kSweep].l : bars[k].h > bars[kSweep].h) kSweep = k;
    for (let j = Math.max(2, kSweep + 2); j < bars.length && bars[j].t < until; j++) {
      const gap = d === 1 ? bars[j].l - bars[j - 2].h : bars[j - 2].l - bars[j].h;
      if (!(gap > 0) || gap < p.dzMinAtr * nz(chartAtr[j], 0)) continue;
      const top = d === 1 ? bars[j].l : bars[j - 2].l;
      const bot = d === 1 ? bars[j - 2].h : bars[j].h;
      const e: CrtEntry = { model: 'demand', dir: d, top, bot, limit: d === 1 ? top : bot, tShown: bars[j].t };
      out.push(e);
      if (s.confirmed) fill(e, Math.max(j + 1, kConf));
      break;
    }
  }

  // Golden Zone: gzA–gzB retrace of the swing sweep extreme → best price since; follows the swing, locks on touch.
  if (p.models.golden) {
    const lo = s.sweep;
    let hi = d === 1 ? -Infinity : Infinity;
    for (let k = k2; k < kConf && k < bars.length; k++) hi = d === 1 ? Math.max(hi, bars[k].h) : Math.min(hi, bars[k].l);
    if (Number.isFinite(hi)) {
      const zone = () => {
        const a = hi - p.gzA * (hi - lo), b = hi - p.gzB * (hi - lo);
        return { top: Math.max(a, b), bot: Math.min(a, b), limit: d === 1 ? Math.max(a, b) : Math.min(a, b) };
      };
      const e: CrtEntry = { model: 'golden', dir: d, ...zone(), tShown: s.tConf, swing: { from: lo, to: hi } };
      out.push(e);
      if (s.confirmed) {
        for (let k = kConf; k < bars.length && bars[k].t < until; k++) {
          const b = bars[k];
          if (d === 1 ? b.h >= s.tp2 : b.l <= s.tp2) {
            e.dropped = true;
            break;
          }
          if (d === 1 ? b.l <= e.limit : b.h >= e.limit) {
            e.tFill = b.t; // locks here
            manage(e, s, bars, k, until, p);
            break;
          }
          // Follows the swing: a new extreme redraws the zone (from the next bar).
          if (d === 1 ? b.h > hi : b.l < hi) {
            hi = d === 1 ? b.h : b.l;
            Object.assign(e, zone(), { swing: { from: lo, to: hi } });
          }
        }
      }
    }
  }
  return out;
}

/**
 * One timeframe: confirmed CRTs on `tfBars` (closed candles), tracked and with their entries on the chart's `bars`,
 * plus the forming candle's unconfirmed CRT. `forming` = the TF candle still open (built from the chart's bars).
 */
export function runCrtTf(tf: number, tfBars: readonly CrtBar[], bars: readonly CrtBar[], p: CrtParams = CRT_DEFAULTS, forming?: CrtBar): CrtTfResult {
  const atr = atrOf(tfBars);
  const chartAtr = atrOf(bars);
  const setups: CrtSetup[] = [];
  for (let k = 1; k < tfBars.length; k++) {
    const s = crtOf(tfBars[k - 1], tfBars[k], tf, atr[k - 1], p);
    if (s) setups.push(s);
  }
  const firstT = bars[0]?.t ?? Infinity;
  const lastEnd = bars.length ? bars[bars.length - 1].t + 1 : -Infinity;
  for (let n = 0; n < setups.length; n++) {
    const s = setups[n];
    const next = setups[n + 1];
    const until = next ? next.tConf : Infinity;
    // Tracked when the chart's history covers its confirmation (a CRT confirmed on the newest bar is tracked, nothing hit yet).
    s.tracked = s.tConf >= firstT;
    if (!s.tracked) continue;
    const d = s.dir;
    for (let k = lowerBound(bars, s.tConf); k < bars.length && bars[k].t < until; k++) {
      const b = bars[k];
      if (d === 1 ? b.l <= s.sl : b.h >= s.sl) {
        s.hit.sl = b.t;
        s.endHow = 'sl';
        s.tEnd = b.t;
        break;
      }
      if (s.hit.tp1 === undefined && (d === 1 ? b.h >= s.tp1 : b.l <= s.tp1)) s.hit.tp1 = b.t;
      if (s.hit.tp2 === undefined && (d === 1 ? b.h >= s.tp2 : b.l <= s.tp2)) s.hit.tp2 = b.t;
      if (d === 1 ? b.h >= s.tp3 : b.l <= s.tp3) {
        s.hit.tp3 = b.t;
        s.endHow = 'tp3';
        s.tEnd = b.t;
        break;
      }
    }
    if (s.tEnd === undefined && next && next.tConf <= lastEnd) {
      s.endHow = 'replaced';
      s.tEnd = next.tConf;
    }
    s.entries = entriesFor(s, bars, chartAtr, s.tEnd !== undefined ? s.tEnd + 1 : until, p);
  }
  // The forming candle: an unconfirmed CRT (preview; never counted).
  let unconfirmed: CrtSetup | undefined;
  const c1 = tfBars[tfBars.length - 1];
  if (forming && c1 && forming.t === c1.t + tf) {
    const u = crtOf(c1, forming, tf, atr[atr.length - 1], p, true);
    if (u) {
      u.confirmed = false;
      u.entries = entriesFor(u, bars, chartAtr, Infinity, { ...p, models: { fibo: p.models.fibo, ifvg: false, demand: false, golden: false } });
      unconfirmed = u;
    }
  }
  return { tf, setups, unconfirmed };
}

/** Live state of a timeframe at time `now` (the status dashboard). */
export function crtState(r: CrtTfResult, now: number): { state: CrtState; dir?: 1 | -1; setup?: CrtSetup } {
  if (r.unconfirmed) return { state: 'Unconfirmed', dir: r.unconfirmed.dir, setup: r.unconfirmed };
  const s = r.setups[r.setups.length - 1];
  if (!s || !s.tracked) return { state: 'Waiting' };
  if (s.tEnd !== undefined) {
    if (now - s.tEnd > s.tf || s.endHow === 'replaced') return { state: 'Waiting' };
    return { state: s.endHow === 'tp3' ? 'TP3' : 'SL', dir: s.dir, setup: s };
  }
  const state: CrtState = s.hit.tp2 !== undefined ? 'TP2' : s.hit.tp1 !== undefined ? 'TP1' : s.entries.some((e) => e.tFill !== undefined) ? 'Entry hit' : 'Confirmed';
  return { state, dir: s.dir, setup: s };
}

/** % of the last `last` CLOSED, tracked, confirmed setups that reached each TP before the SL. */
export function crtTpRates(r: CrtTfResult, last = 100): { n: number; tp1: number; tp2: number; tp3: number } {
  const done = r.setups.filter((s) => s.tracked && s.tEnd !== undefined).slice(-last);
  const n = done.length;
  const pct = (k: 'tp1' | 'tp2' | 'tp3') => (n ? (done.filter((s) => s.hit[k] !== undefined).length * 100) / n : 0);
  return { n, tp1: pct('tp1'), tp2: pct('tp2'), tp3: pct('tp3') };
}

/** Order results of the filled, closed entries: orders, total R, win % (R > 0), average R of the wins. */
export function crtOrders(results: readonly CrtTfResult[], models?: Partial<Record<CrtModel, boolean>>): { orders: number; totalR: number; win: number; avgWinR: number } {
  const es = results.flatMap((r) => r.setups.flatMap((s) => s.entries)).filter((e) => e.r !== undefined && (!models || models[e.model] !== false));
  const wins = es.filter((e) => e.r! > 0);
  return {
    orders: es.length,
    totalR: es.reduce((a, e) => a + e.r!, 0),
    win: es.length ? (wins.length * 100) / es.length : 0,
    avgWinR: wins.length ? wins.reduce((a, e) => a + e.r!, 0) / wins.length : 0,
  };
}

/** Resample chart bars into `tf` candles (start aligned to tf; 1W = Monday, 1M = the 1st, UTC). */
export function resampleCrt(bars: readonly CrtBar[], tf: number): CrtBar[] {
  const out: CrtBar[] = [];
  for (const b of bars) {
    const t = tfBucketStart(b.t, tf);
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
    } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c });
  }
  return out;
}
