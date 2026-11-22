/**
 * Liquidity Sweeps + Inverse FVGs (Pack 16; a clean-room rebuild of the visible behaviour of an AI-generated TradingView
 * script shown on NQ 30s). Pure and DOM-free; drawn by src/ui/sweepsIfvgMount.ts, scanned by ./sweepsIfvgScan.ts.
 *
 * A. Liquidity sweeps on fractal swings (`swings` bars each side, confirmed `swings` bars late, never earlier):
 *    - Only Wicks (default): bearish sweep = high > swing high and close < it (wick through, close back below);
 *      bullish = the mirror on a swing low. A close beyond the level breaks it (no sweep, the level is dropped).
 *    - Outbreaks & Retest [INFERRED direction]: a close beyond the level, then within `retestBars` a candle wicks back
 *      through it and closes on the breakout side. A swing high broken up and retested is a BULLISH sweep (box from the
 *      level down to the retest wick); a swing low broken down and retested is BEARISH.
 *    - Wicks + Outbreaks & Retest: either.
 *    Each level is swept once. The sweep box runs from the level to the sweep extreme, extended right until a close
 *    beyond the extreme (mitigated) or `maxBars`. At most `maxLevels` live levels per side (oldest dropped).
 * B. Fair value gaps on closed bars: bullish low > high[2] (gap high[2]..low), bearish high < low[2] (gap high..low[2]);
 *    the origin is the left bar (i − 2). Volatility filter: gap ≥ volMult × ATR(atrLen) (default 0.5 × ATR 14), or
 *    ≥ pctMin % of price, or ≥ k × stdev(close, n). Inversion is confirmed on a candle CLOSE: a bullish FVG closed below
 *    its bottom becomes a bearish IFVG (resistance), a bearish FVG closed above its top becomes a bullish IFVG (support).
 *    Only gaps not fully filled before (a wick through the far side without that close) can invert, unless
 *    `allowFilled`. The IFVG keeps the ORIGINAL gap: its left bar and top / bottom ("plot from where the previous gap
 *    was"). It ends on a close back through its far side.
 * C. Signals (the video's trades): a bearish sweep within `sweepLookback` bars, then a bearish IFVG → sell limit at
 *    the IFVG bottom (or its 50%) on the retrace, SL above the sweep extreme + `slTicks`, TP = the next confirmed swing
 *    low below (if it pays ≥ 1R) or `rr` × risk; a stop closer than `minRiskAtr` × ATR is skipped. Longs mirrored. Each sweep arms one signal. Before a fill the limit is
 *    cancelled on a close through the IFVG's far side or when price reaches the TP first, and expires after
 *    `entryBars`. A bar touching the entry and the stop is a loss; the target counts from the bar after the fill
 *    (conservative). Optional NY RTH (09:30–16:00) filter.
 * Non-repainting: every event is known on the close of the bar it is stamped on and uses no later bar.
 */
import { atr as atrSeries } from '../core/chartTypes';
import { isPivotHigh, isPivotLow } from '../core/swings';
import type { AlcBar } from './alchemist';
import type { MsnrType } from './msnr';

export type SweepMode = 'wicks' | 'retest' | 'both';
export type FvgFilter = 'atr' | 'pct' | 'stdev' | 'off';
export type IfvgEntry = 'edge' | 'mid';
export type IfvgTarget = 'swing' | 'rr';

export interface SweepsIfvgParams {
  /** Fractal length each side ("Swings", 5 in the video). */
  swings: number;
  sweepMode: SweepMode;
  /** Bars a broken level may be retested in (Outbreaks & Retest). */
  retestBars: number;
  /** Live swing levels kept per side. */
  maxLevels: number;
  /** Bars a sweep box extends right at most. */
  maxBars: number;
  filter: FvgFilter;
  atrLen: number;
  /** Minimum gap in ATRs (filter 'atr'). */
  volMult: number;
  /** Minimum gap in % of price (filter 'pct'). */
  pctMin: number;
  stdevLen: number;
  /** Minimum gap in stdevs of the close (filter 'stdev'). */
  stdevMult: number;
  /** Let a gap that was fully filled (wick through the far side) still invert later. */
  allowFilled: boolean;
  /** Bars an FVG may wait for its inversion. */
  fvgMaxAge: number;
  signals: boolean;
  /** The sweep must be at most this many bars before the inversion. */
  sweepLookback: number;
  entry: IfvgEntry;
  /** Stop buffer beyond the sweep extreme, in ticks. */
  slTicks: number;
  /** Skip signals whose stop is closer than this many ATRs (a sweep wick right at the IFVG gives fake RRs); 0 = off. */
  minRiskAtr: number;
  target: IfvgTarget;
  /** Reward : risk for target 'rr' (and the fallback of 'swing'). */
  rr: number;
  /** Bars the limit stays live after the inversion. */
  entryBars: number;
  /** Bars a filled trade may stay open. */
  maxHold: number;
  /** Only arm signals whose inversion bar is in NY RTH 09:30–16:00. */
  rth: boolean;
  /** Price tick; 0 = inferred from the bars. */
  tick: number;
  /** MSNR filter (./sweepsIfvgMsnr.ts): only trade an IFVG sitting on an active same-side MSNR level of these types. */
  msnrRequire: boolean;
  msnrShort: MsnrType[];
  msnrLong: MsnrType[];
  /** MSNR veto: skip a trade whose swept swing is an active same-side MSNR level of these types. */
  msnrVeto: boolean;
  msnrVetoShort: MsnrType[];
  msnrVetoLong: MsnrType[];
  /** "On a level" tolerance, × ATR(14). */
  msnrTol: number;
}

export const SWEEPS_IFVG_DEFAULTS: SweepsIfvgParams = {
  swings: 5,
  sweepMode: 'wicks',
  retestBars: 10,
  maxLevels: 20,
  maxBars: 100,
  filter: 'atr',
  atrLen: 14,
  volMult: 0.5,
  pctMin: 0.05,
  stdevLen: 20,
  stdevMult: 0.5,
  allowFilled: false,
  fvgMaxAge: 300,
  signals: true,
  sweepLookback: 20,
  entry: 'edge',
  slTicks: 2,
  minRiskAtr: 0.5,
  target: 'swing',
  rr: 2,
  entryBars: 30,
  maxHold: 120,
  rth: false,
  tick: 0,
  // Defaults from the 2026-11-22 study (10 coins × 1m / 5m / 15m, ~1000 trades): IFVGs on SBR / OCL (shorts) and OCL
  // (longs) did best; longs that swept an RBS or wick-50 % level did worst. Off by default (in-sample, crypto only).
  msnrRequire: false,
  msnrShort: ['SBR', 'OCL'],
  msnrLong: ['OCL'],
  msnrVeto: false,
  msnrVetoShort: [],
  msnrVetoLong: ['RBS', 'CE'],
  msnrTol: 0.25,
};

/** Optional per-signal gate (the MSNR filter): `ok` false = skipped; `on` / `swept` are shown in the results. */
export type SignalGate = (s: IfvgSignal) => { ok: boolean; on: MsnrType[]; swept: MsnrType[] } | undefined;

export type LevelEnd = 'sweep' | 'break' | 'dropped';
export interface SwingLevel {
  kind: 'high' | 'low';
  price: number;
  /** Pivot bar. */
  i: number;
  /** Bar whose close confirmed the pivot (i + swings). */
  iConf: number;
  /** Bar the level stopped (swept / broken / dropped); undefined = still live. */
  iEnd?: number;
  end?: LevelEnd;
  /** Bar the level was closed through (Outbreaks & Retest), while waiting for the retest. */
  iBreak?: number;
}

export interface Sweep {
  /** −1 bearish (short bias), 1 bullish. */
  dir: 1 | -1;
  /** The sweeping candle. */
  i: number;
  /** The swept level and its pivot bar. */
  level: number;
  levelI: number;
  /** The sweep wick extreme (box far edge). */
  extreme: number;
  mode: 'wick' | 'retest';
  /** Last bar of the box (mitigation, maxBars, or the last bar while live). */
  iEnd: number;
  mitigated: boolean;
}

export interface Fvg {
  /** 1 bullish gap, −1 bearish gap. */
  dir: 1 | -1;
  /** Left (origin) bar = i − 2. */
  iOrigin: number;
  /** The bar that completed the gap. */
  i: number;
  top: number;
  bottom: number;
  size: number;
  state: 'active' | 'filled' | 'inverted' | 'expired';
  /** Bar the state changed. */
  iState?: number;
}

export interface Ifvg {
  /** −1 bearish IFVG (from a bullish FVG, now resistance), 1 bullish IFVG (from a bearish FVG, now support). */
  dir: 1 | -1;
  /** The original gap's left bar and range — the box is drawn from here. */
  iOrigin: number;
  iFvg: number;
  top: number;
  bottom: number;
  /** The close that inverted it. */
  iInv: number;
  /** Bar a close went back through the far side; undefined = still live. */
  iEnd?: number;
  /** The sweep that armed a signal on it, if any. */
  sweep?: Sweep;
}

export type IfvgSignalStatus = 'pending' | 'open' | 'win' | 'loss' | 'timeout' | 'expired' | 'cancelled' | 'skipped';
export interface IfvgSignal {
  dir: 1 | -1;
  ifvg: Ifvg;
  sweep: Sweep;
  /** Inversion bar = the bar the signal is published on. */
  i: number;
  entry: number;
  stop: number;
  target: number;
  targetKind: 'swing' | 'rr';
  rr: number;
  status: IfvgSignalStatus;
  /** Why it was skipped: no room (stop on the wrong side / no reward), stop too tight, or the MSNR filter. */
  skipReason?: 'room' | 'tight' | 'msnr';
  /** MSNR level types the IFVG sat on, and the swept swing was (when the gate ran). */
  msnr?: { on: MsnrType[]; swept: MsnrType[] };
  iFill?: number;
  iExit?: number;
  exit?: number;
  r?: number;
}

export interface SweepsIfvgSideStats {
  sweeps: number;
  ifvgs: number;
  signals: number;
  trades: number;
  wins: number;
  winRate: number;
  totalR: number;
  avgR: number;
}
export interface SweepsIfvgStats extends SweepsIfvgSideStats {
  fvgs: number;
  /** FVGs the volatility filter removed. */
  filtered: number;
  /** Signals the MSNR filter / veto skipped. */
  skippedMsnr: number;
  filled: number;
  filledPct: number;
  bear: SweepsIfvgSideStats;
  bull: SweepsIfvgSideStats;
}

export interface SweepsIfvgResult {
  levels: SwingLevel[];
  sweeps: Sweep[];
  fvgs: Fvg[];
  ifvgs: Ifvg[];
  signals: IfvgSignal[];
  stats: SweepsIfvgStats;
  tick: number;
}

/** Smallest price step seen in the bars (rounded to 10 significant digits); falls back to the price magnitude. */
export function inferTick(bars: readonly AlcBar[]): number {
  const vals: number[] = [];
  for (let i = Math.max(0, bars.length - 400); i < bars.length; i++) {
    const b = bars[i];
    vals.push(b.o, b.h, b.l, b.c);
  }
  const u = [...new Set(vals.filter((v) => Number.isFinite(v)).map((v) => Number(v.toPrecision(12))))].sort((a, b) => a - b);
  let step = Infinity;
  for (let k = 1; k < u.length; k++) {
    const d = Number((u[k] - u[k - 1]).toPrecision(10));
    if (d > 0 && d < step) step = d;
  }
  if (Number.isFinite(step) && step > 0) return step;
  const p = bars[bars.length - 1]?.c;
  return p > 0 ? Number(Math.pow(10, Math.floor(Math.log10(p)) - 4).toPrecision(1)) : 0.01;
}

/** Display decimals for a tick: 0.25 → 2, 0.1 → 1, 1 → 0, 0.00001 → 5. */
export function tickDecimals(tick: number): number {
  if (!(tick > 0)) return 2;
  for (let d = 0; d <= 8; d++) if (Math.abs(Math.round(tick * 10 ** d) - tick * 10 ** d) < 1e-6) return d;
  return 8;
}

/** Does a gap of `size` pass the volatility filter? Pure, for the tests and the settings preview. */
export function fvgPasses(size: number, P: Pick<SweepsIfvgParams, 'filter' | 'volMult' | 'pctMin' | 'stdevMult'>, ref: { atr?: number; price?: number; stdev?: number }): boolean {
  if (!(size > 0)) return false;
  switch (P.filter) {
    case 'off':
      return true;
    case 'pct':
      return ref.price !== undefined && ref.price > 0 && (size / ref.price) * 100 >= P.pctMin - 1e-12;
    case 'stdev':
      return ref.stdev !== undefined && Number.isFinite(ref.stdev) && size >= P.stdevMult * ref.stdev - 1e-12;
    default:
      return ref.atr !== undefined && Number.isFinite(ref.atr) && size >= P.volMult * ref.atr - 1e-12;
  }
}

const NY_FMT = (() => {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  } catch {
    return undefined;
  }
})();
/** Is `t` (ms) inside NY regular trading hours 09:30–16:00 (weekday not checked: futures feeds have no weekend bars)? */
export function inNyRth(t: number): boolean {
  if (!NY_FMT) return true;
  let h = 0;
  let m = 0;
  for (const p of NY_FMT.formatToParts(new Date(t))) {
    if (p.type === 'hour') h = Number(p.value) % 24;
    else if (p.type === 'minute') m = Number(p.value);
  }
  const mins = h * 60 + m;
  return mins >= 570 && mins < 960;
}

function stdevSeries(c: readonly number[], n: number): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  let s = 0;
  let s2 = 0;
  for (let i = 0; i < c.length; i++) {
    s += c[i];
    s2 += c[i] * c[i];
    if (i >= n) {
      s -= c[i - n];
      s2 -= c[i - n] * c[i - n];
    }
    if (i >= n - 1) out[i] = Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2));
  }
  return out;
}

const pct = (a: number, b: number) => (b ? (a / b) * 100 : 0);

/** Runs the indicator on closed bars (oldest first). */
export function runSweepsIfvg(bars: readonly AlcBar[], params: Partial<SweepsIfvgParams> = {}, opts: { gate?: SignalGate } = {}): SweepsIfvgResult {
  const P: SweepsIfvgParams = { ...SWEEPS_IFVG_DEFAULTS, ...params };
  const n = bars.length;
  const tick = P.tick > 0 ? P.tick : inferTick(bars);
  const sw = Math.max(1, Math.floor(P.swings));
  const H = bars.map((b) => b.h);
  const L = bars.map((b) => b.l);
  const C = bars.map((b) => b.c);
  const atr = atrSeries(
    bars.map((b) => ({ start: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: 0 })),
    Math.max(1, Math.floor(P.atrLen)),
  );
  const sd = P.filter === 'stdev' ? stdevSeries(C, Math.max(2, Math.floor(P.stdevLen))) : [];

  const levels: SwingLevel[] = [];
  const live: { high: SwingLevel[]; low: SwingLevel[] } = { high: [], low: [] };
  const sweeps: Sweep[] = [];
  const openSweeps: Sweep[] = [];
  const fvgs: Fvg[] = [];
  let activeFvgs: Fvg[] = [];
  const ifvgs: Ifvg[] = [];
  const liveIfvgs: Ifvg[] = [];
  const signals: IfvgSignal[] = [];
  let filtered = 0;
  // The latest unused sweep per direction (each sweep arms one signal).
  const armed: { [k: number]: Sweep | undefined } = {};

  const endLevel = (lv: SwingLevel, i: number, why: LevelEnd) => {
    lv.iEnd = i;
    lv.end = why;
  };
  const sweep = (dir: 1 | -1, i: number, lv: SwingLevel, extreme: number, mode: 'wick' | 'retest') => {
    const s: Sweep = { dir, i, level: lv.price, levelI: lv.i, extreme, mode, iEnd: i, mitigated: false };
    sweeps.push(s);
    openSweeps.push(s);
    armed[dir] = s;
    endLevel(lv, i, 'sweep');
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    // ── Sweep boxes: extend, or end on a close beyond the extreme / maxBars ──
    for (let k = openSweeps.length - 1; k >= 0; k--) {
      const s = openSweeps[k];
      if (i === s.i) continue;
      s.iEnd = i;
      if (s.dir === -1 ? b.c > s.extreme : b.c < s.extreme) s.mitigated = true;
      if (s.mitigated || i - s.i >= P.maxBars) openSweeps.splice(k, 1);
    }

    // ── Sweeps of the live levels (confirmed before this bar) ──
    for (const kind of ['high', 'low'] as const) {
      const arr = live[kind];
      for (let k = arr.length - 1; k >= 0; k--) {
        const lv = arr[k];
        const up = kind === 'high';
        const beyondWick = up ? b.h > lv.price : b.l < lv.price;
        const closedBeyond = up ? b.c > lv.price : b.c < lv.price;
        let done = false;
        if (lv.iBreak !== undefined) {
          // Broken earlier: waiting for the retest from the breakout side.
          const back = up ? b.l < lv.price : b.h > lv.price;
          if (back && closedBeyond) {
            sweep(up ? 1 : -1, i, lv, up ? b.l : b.h, 'retest');
            done = true;
          } else if (!closedBeyond || i - lv.iBreak >= P.retestBars) {
            // Closed back on the original side (failed breakout) or the retest window ran out.
            endLevel(lv, i, 'break');
            done = true;
          }
        } else if (beyondWick && (up ? b.c < lv.price : b.c > lv.price)) {
          // Only Wicks: wick through and a close strictly back inside (a close exactly on the level is neither).
          if (P.sweepMode !== 'retest') {
            sweep(up ? -1 : 1, i, lv, up ? b.h : b.l, 'wick');
            done = true;
          }
        } else if (closedBeyond) {
          if (P.sweepMode === 'wicks') {
            endLevel(lv, i, 'break');
            done = true;
          } else lv.iBreak = i;
        }
        if (done) arr.splice(k, 1);
      }
    }

    // ── Pivots confirmed on this bar's close ──
    const p = i - sw;
    if (p >= sw) {
      if (isPivotHigh(H, p, sw, sw)) {
        const lv: SwingLevel = { kind: 'high', price: H[p], i: p, iConf: i };
        levels.push(lv);
        live.high.push(lv);
        while (live.high.length > Math.max(1, P.maxLevels)) endLevel(live.high.shift()!, i, 'dropped');
      }
      if (isPivotLow(L, p, sw, sw)) {
        const lv: SwingLevel = { kind: 'low', price: L[p], i: p, iConf: i };
        levels.push(lv);
        live.low.push(lv);
        while (live.low.length > Math.max(1, P.maxLevels)) endLevel(live.low.shift()!, i, 'dropped');
      }
    }

    // ── Live IFVGs end on a close back through the far side ──
    for (let k = liveIfvgs.length - 1; k >= 0; k--) {
      const f = liveIfvgs[k];
      if (i === f.iInv) continue;
      if (f.dir === -1 ? b.c > f.top : b.c < f.bottom) {
        f.iEnd = i;
        liveIfvgs.splice(k, 1);
      }
    }

    // ── Inversions of earlier FVGs (on the close) ──
    const next: Fvg[] = [];
    for (const g of activeFvgs) {
      if (i - g.i > P.fvgMaxAge) {
        g.state = 'expired';
        g.iState = i;
        continue;
      }
      const inv = g.dir === 1 ? b.c < g.bottom : b.c > g.top;
      if (inv) {
        g.state = 'inverted';
        g.iState = i;
        const f: Ifvg = { dir: g.dir === 1 ? -1 : 1, iOrigin: g.iOrigin, iFvg: g.i, top: g.top, bottom: g.bottom, iInv: i };
        ifvgs.push(f);
        liveIfvgs.push(f);
        while (liveIfvgs.filter((x) => x.dir === f.dir).length > 50) liveIfvgs.splice(liveIfvgs.findIndex((x) => x.dir === f.dir), 1);
        const s = armed[f.dir];
        if (P.signals && s && s.i <= i && i - s.i <= P.sweepLookback && (!P.rth || inNyRth(b.t))) {
          armed[f.dir] = undefined;
          f.sweep = s;
          signals.push(makeSignal(f, s, i));
        }
        continue;
      }
      const filled = g.dir === 1 ? b.l <= g.bottom : b.h >= g.top;
      if (filled && !P.allowFilled && g.state === 'active') {
        g.state = 'filled';
        g.iState = i;
        continue;
      }
      next.push(g);
    }
    activeFvgs = next;

    // ── New FVG completed by this bar ──
    if (i >= 2) {
      const a = bars[i - 2];
      let g: Fvg | undefined;
      if (b.l > a.h) g = { dir: 1, iOrigin: i - 2, i, top: b.l, bottom: a.h, size: b.l - a.h, state: 'active' };
      else if (b.h < a.l) g = { dir: -1, iOrigin: i - 2, i, top: a.l, bottom: b.h, size: a.l - b.h, state: 'active' };
      if (g) {
        if (fvgPasses(g.size, P, { atr: atr[i], price: b.c, stdev: sd[i] })) {
          fvgs.push(g);
          activeFvgs.push(g);
          if (activeFvgs.length > 400) activeFvgs.shift();
        } else filtered++;
      }
    }
  }

  function makeSignal(f: Ifvg, s: Sweep, i: number): IfvgSignal {
    const dir = f.dir;
    const entry = P.entry === 'mid' ? (f.top + f.bottom) / 2 : dir === -1 ? f.bottom : f.top;
    const stop = s.extreme - dir * Math.max(0, P.slTicks) * tick;
    const risk = dir * (entry - stop);
    let target = entry + dir * P.rr * risk;
    let targetKind: 'swing' | 'rr' = 'rr';
    if (P.target === 'swing' && risk > 0) {
      // The nearest confirmed opposite swing beyond the entry (liquidity), if it pays at least 1R.
      let best: number | undefined;
      for (const lv of levels) {
        if (lv.iConf > i || (lv.iEnd !== undefined && lv.iEnd <= i)) continue;
        if (lv.kind !== (dir === -1 ? 'low' : 'high')) continue;
        const dist = dir * (lv.price - entry);
        if (dist >= risk - 1e-12 && (best === undefined || dist < dir * (best - entry))) best = lv.price;
      }
      if (best !== undefined) {
        target = best;
        targetKind = 'swing';
      }
    }
    const rr = risk > 0 ? (dir * (target - entry)) / risk : 0;
    const sig: IfvgSignal = { dir, ifvg: f, sweep: s, i, entry, stop, target, targetKind, rr, status: 'pending' };
    const tooTight = P.minRiskAtr > 0 && Number.isFinite(atr[i]) && risk < P.minRiskAtr * atr[i] - 1e-12;
    if (!(risk > 0) || !(rr > 0) || tooTight) {
      sig.status = 'skipped';
      sig.skipReason = tooTight ? 'tight' : 'room';
      return sig;
    }
    const g = opts.gate?.(sig);
    if (g) sig.msnr = { on: g.on, swept: g.swept };
    if (g && !g.ok) {
      sig.status = 'skipped';
      sig.skipReason = 'msnr';
    } else track(sig);
    return sig;
  }

  function track(s: IfvgSignal): void {
    const dir = s.dir;
    const risk = dir * (s.entry - s.stop);
    const close = (j: number, px: number, st: IfvgSignalStatus) => {
      s.status = st;
      s.iExit = j;
      s.exit = px;
      s.r = (dir * (px - s.entry)) / risk;
    };
    for (let j = s.i + 1; j < n; j++) {
      const x = bars[j];
      const hitStop = dir === -1 ? x.h >= s.stop : x.l <= s.stop;
      const hitTarget = dir === -1 ? x.l <= s.target : x.h >= s.target;
      if (s.status === 'pending') {
        const touch = dir === -1 ? x.h >= s.entry : x.l <= s.entry;
        if (!touch) {
          if (hitTarget || (dir === -1 ? x.c > s.ifvg.top : x.c < s.ifvg.bottom)) {
            s.status = 'cancelled';
            s.iExit = j;
            return;
          }
          if (j - s.i >= P.entryBars) {
            s.status = 'expired';
            s.iExit = j;
            return;
          }
          continue;
        }
        s.status = 'open';
        s.iFill = j;
        // On the fill bar only the stop counts (the order of the high and low inside the bar is unknown).
        if (hitStop) return close(j, s.stop, 'loss');
        continue;
      }
      if (hitStop) return close(j, s.stop, 'loss');
      if (hitTarget) return close(j, s.target, 'win');
      if (j - s.iFill! >= P.maxHold) return close(j, x.c, 'timeout');
    }
  }

  const side = (d: 1 | -1): SweepsIfvgSideStats => {
    const sg = signals.filter((s) => s.dir === d);
    const closed = sg.filter((s) => s.r !== undefined);
    const wins = closed.filter((s) => s.status === 'win').length;
    const totalR = closed.reduce((a, s) => a + s.r!, 0);
    return {
      sweeps: sweeps.filter((s) => s.dir === d).length,
      ifvgs: ifvgs.filter((f) => f.dir === d).length,
      signals: sg.filter((s) => s.status !== 'skipped').length,
      trades: closed.length,
      wins,
      winRate: pct(wins, closed.length),
      totalR,
      avgR: closed.length ? totalR / closed.length : 0,
    };
  };
  const bear = side(-1);
  const bull = side(1);
  const trades = bear.trades + bull.trades;
  const wins = bear.wins + bull.wins;
  const totalR = bear.totalR + bull.totalR;
  const traded = signals.filter((s) => s.status !== 'skipped');
  const filledN = traded.filter((s) => s.iFill !== undefined).length;
  const stats: SweepsIfvgStats = {
    sweeps: sweeps.length,
    ifvgs: ifvgs.length,
    signals: traded.length,
    trades,
    wins,
    winRate: pct(wins, trades),
    totalR,
    avgR: trades ? totalR / trades : 0,
    fvgs: fvgs.length,
    filtered,
    skippedMsnr: signals.filter((s) => s.skipReason === 'msnr').length,
    filled: filledN,
    filledPct: pct(filledN, traded.length),
    bear,
    bull,
  };
  return { levels, sweeps, fvgs, ifvgs, signals, stats, tick };
}

export type SweepsIfvgEvent = 'BULL_SWEEP' | 'BEAR_SWEEP' | 'BULL_IFVG' | 'BEAR_IFVG' | 'SHORT_SIGNAL' | 'LONG_SIGNAL' | 'FILLED' | 'TP' | 'SL';

const round = (v: number, d: number) => Number(v.toFixed(d));

/** The webhook / MT5-bridge alert payload (`{"event":"BEAR_IFVG","top":…,"bottom":…,"origin_bar":…,"ticker":…,"tf":…}`). */
export function sweepsIfvgAlertJson(
  event: SweepsIfvgEvent,
  x: { sweep?: Sweep; ifvg?: Ifvg; signal?: IfvgSignal },
  tick: number,
  ticker: string,
  tf: string,
  t?: (i: number) => number | undefined,
): string {
  const d = tickDecimals(tick);
  const o: Record<string, unknown> = { event };
  if (x.sweep) Object.assign(o, { level: round(x.sweep.level, d), extreme: round(x.sweep.extreme, d), mode: x.sweep.mode });
  const f = x.ifvg ?? x.signal?.ifvg;
  if (f) Object.assign(o, { top: round(f.top, d), bottom: round(f.bottom, d), origin_bar: t?.(f.iOrigin) ?? f.iOrigin });
  const s = x.signal;
  if (s) Object.assign(o, { dir: s.dir === 1 ? 'BUY' : 'SELL', entry: round(s.entry, d), sl: round(s.stop, d), tp: round(s.target, d), rr: Number(s.rr.toFixed(2)), ...(s.r !== undefined ? { r: Number(s.r.toFixed(2)) } : {}) });
  o.ticker = ticker;
  o.tf = tf;
  return JSON.stringify(o);
}

/** "22.00 (0.091%)": a distance in points and in % of the reference price, like the TradingView position tool. */
export function ptsPct(dist: number, ref: number, decimals = 2): string {
  const a = Math.abs(dist);
  return `${a.toFixed(decimals)} (${ref > 0 ? ((a / ref) * 100).toFixed(3) : '–'}%)`;
}
