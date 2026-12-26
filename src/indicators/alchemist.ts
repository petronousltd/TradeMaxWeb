/**
 * "Smart Money Abay FX — Alchemist" (e-book): MSNR → SMC → LIT → ICT as one pipeline (p1, p50–51 "Full Process
 * Summary"):
 *  1. HTF candle: the main direction, plus premium / discount of the dealing range (p50, p57: buys in discount only, sells in
 *     premium only; 0.5 = the boundary).
 *  2. POI (MSNR) on the HTF: Classic V / A, QML, RBS / SBR, OCL, 50 % wick (the existing MSNR engine, src/indicators/msnr.ts).
 *  3. Drop to the LTF (the chart): price reaches the POI, LIQUIDITY IS SWEPT (a minor swing low taken and closed back
 *     above, p51, p59), then a SHIFT (a body close through the last minor swing high, p59, p62, p67).
 *  4. Entry with confirmation at the refined POI: RBS retest of the broken swing (p61, p63–64), the CE (50 %) of the
 *     shift leg's FVG (p51), or the 50 % of the sweep wick (p63, p69–70); "market" = at the shift; "raw" = a limit at the
 *     POI without confirmation, which the book marks HIGH RISK (p59–60).
 *  5. Stop "SL in swept": beyond the sweep extreme (p59–60, the book's only stop rule). Target: the opposite liquidity:
 *     the nearest LTF swing high (BSL) / low (SSL), or the dealing-range extreme (ERL), meeting the minimum R:R.
 *  6. ICT kill zones (p2, no hours given): optional London 02:00–05:00 / New York 07:00–10:00 New York time (ICT's hours).
 * The book gives no timeframes, tolerances, swing size, R:R or risk; those defaults are chosen here and labelled.
 */
import { MsnrBar, MsnrLevel, MsnrType, MSNR_DEFAULTS, runMsnr } from './msnr';

export interface AlcBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type AlcEntry = 'rbs' | 'fvgCe' | 'wick50' | 'market' | 'raw';
export const ALC_ENTRY_NAMES: Record<AlcEntry, string> = {
  rbs: 'RBS retest of the broken swing',
  fvgCe: 'CE of the shift-leg FVG',
  wick50: '50 % of the sweep wick',
  market: 'Market at the shift',
  raw: 'Raw POI limit (HIGH RISK)',
};

export interface AlcParams {
  /** HTF candle size (ms) for the bias, the dealing range and the MSNR POIs. */
  htfMs: number;
  bias: boolean;
  premiumDiscount: boolean;
  /** Dealing range: HTF bars back. */
  drLen: number;
  poiTypes: MsnrType[];
  /** LTF touch tolerance to a POI, × ATR 14. */
  poiTol: number;
  /** Bars after the POI touch to see the sweep and the shift. */
  poiWindow: number;
  /** LTF swing pivot strength (bars each side). */
  swing: number;
  /** Bars after the sweep candle to close back above the swept low. */
  sweepBars: number;
  shiftWindow: number;
  entry: AlcEntry;
  /** Bars a limit entry stays working. */
  fillWindow: number;
  stopBuf: number;
  target: 'liquidity' | 'rr';
  minRR: number;
  rr: number;
  killzone: boolean;
  maxHold: number;
  htfPivot: number;
  /** Optional hand-marked POIs used instead of the HTF MSNR scan. */
  pois?: Array<{ price: number; side: 1 | -1; type?: MsnrType }>;
}

export const ALC_DEFAULTS: AlcParams = {
  htfMs: 14_400_000,
  bias: true,
  premiumDiscount: true,
  drLen: 30,
  poiTypes: ['V', 'A', 'QML', 'RBS', 'SBR', 'OCL', 'CE'],
  poiTol: 0.25,
  poiWindow: 48,
  swing: 2,
  sweepBars: 3,
  shiftWindow: 24,
  entry: 'fvgCe',
  fillWindow: 20,
  stopBuf: 0.1,
  target: 'liquidity',
  minRR: 2,
  rr: 3,
  killzone: false,
  maxHold: 200,
  htfPivot: 3,
};

export interface AlcSetup {
  dir: 1 | -1;
  poi: { type: MsnrType; price: number };
  iTouch: number;
  iSweep: number;
  sweepPrice: number;
  /** The swept liquidity level and the broken swing (the shift line). */
  sweptLevel: number;
  shiftLevel: number;
  iShift: number;
  entryMode: AlcEntry;
  entry: number;
  stop: number;
  target: number;
  targetKind: 'BSL' | 'SSL' | 'ERL' | 'R';
  rr: number;
  fvg?: { lo: number; hi: number; i: number };
  /** Fill / outcome. */
  iFill?: number;
  iExit?: number;
  exitPx?: number;
  r?: number;
  outcome: 'pending' | 'open' | 'win' | 'loss' | 'timeout' | 'cancelled';
}

export interface AlcResult {
  setups: AlcSetup[];
  htf: AlcBar[];
  /** HTF index of the candle containing each LTF bar. */
  htfOf: number[];
  levels: MsnrLevel[];
  /** Per LTF bar: HTF bias (+1 / −1 / 0), dealing range high / low. */
  bias: number[];
  drHi: number[];
  drLo: number[];
  swingsH: Array<{ i: number; conf: number; p: number }>;
  swingsL: Array<{ i: number; conf: number; p: number }>;
  atr: number[];
  stats: { setups: number; filled: number; wins: number; losses: number; winRate: number; avgR: number; totalR: number };
}

export function aggregateHtf(b: readonly AlcBar[], ms: number): { htf: AlcBar[]; htfOf: number[] } {
  const htf: AlcBar[] = [];
  const htfOf: number[] = [];
  let key = NaN;
  for (const x of b) {
    const k = Math.floor(x.t / ms);
    if (k !== key) {
      htf.push({ t: k * ms, o: x.o, h: x.h, l: x.l, c: x.c });
      key = k;
    } else {
      const h = htf[htf.length - 1];
      h.h = Math.max(h.h, x.h);
      h.l = Math.min(h.l, x.l);
      h.c = x.c;
    }
    htfOf.push(htf.length - 1);
  }
  return { htf, htfOf };
}

function atr14(b: readonly AlcBar[]): number[] {
  const out: number[] = [];
  let a = NaN;
  b.forEach((x, i) => {
    const tr = i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l;
    a = i < 14 ? (i ? (a * i + tr) / (i + 1) : tr) : (a * 13 + tr) / 14;
    out.push(a);
  });
  return out;
}

/** New York hour (DST-aware) for the ICT kill zones. */
const nyFmt = typeof Intl !== 'undefined' ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }) : undefined;
export function inKillzone(t: number): boolean {
  const h = nyFmt ? Number(nyFmt.format(new Date(t))) % 24 : new Date(t - 5 * 3_600_000).getUTCHours();
  return (h >= 2 && h < 5) || (h >= 7 && h < 10);
}

export function runAlchemist(b: readonly AlcBar[], params: Partial<AlcParams> = {}): AlcResult {
  const P: AlcParams = { ...ALC_DEFAULTS, ...params };
  const n = b.length;
  const atr = atr14(b);
  const { htf, htfOf } = aggregateHtf(b, P.htfMs);
  const types = Object.fromEntries((['A', 'V', 'QML', 'RBS', 'SBR', 'OCL', 'TL', 'CE'] as MsnrType[]).map((t) => [t, P.poiTypes.includes(t)])) as Record<MsnrType, boolean>;
  const levels: MsnrLevel[] = P.pois
    ? P.pois.map((p) => ({ type: p.type ?? (p.side === 1 ? 'V' : 'A'), side: p.side, price: p.price, i0: 0, iAct: -1, state: 'fresh', touches: [], signals: [] }))
    : htf.length > 2 * P.htfPivot + 3 ? runMsnr(htf as MsnrBar[], { ...MSNR_DEFAULTS, pivot: P.htfPivot, types }).levels.filter((l) => l.type !== 'TL') : [];

  // Per-bar HTF context (only closed HTF candles: index < htfOf[i]).
  const bias = new Array<number>(n).fill(0), drHi = new Array<number>(n).fill(NaN), drLo = new Array<number>(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const k = htfOf[i] - 1;
    if (k < 0) continue;
    bias[i] = htf[k].c > htf[k].o ? 1 : htf[k].c < htf[k].o ? -1 : 0;
    let hi = -Infinity, lo = Infinity;
    for (let j = Math.max(0, k - P.drLen + 1); j <= k; j++) {
      hi = Math.max(hi, htf[j].h);
      lo = Math.min(lo, htf[j].l);
    }
    drHi[i] = hi;
    drLo[i] = lo;
  }

  // LTF swings (confirmed `swing` bars later).
  const s = P.swing;
  const swingsH: AlcResult['swingsH'] = [], swingsL: AlcResult['swingsL'] = [];
  for (let i = s; i < n - s; i++) {
    let isH = true, isL = true;
    for (let k = 1; k <= s; k++) {
      if (b[i - k].h > b[i].h || b[i + k].h >= b[i].h) isH = false;
      if (b[i - k].l < b[i].l || b[i + k].l <= b[i].l) isL = false;
    }
    if (isH) swingsH.push({ i, conf: i + s, p: b[i].h });
    if (isL) swingsL.push({ i, conf: i + s, p: b[i].l });
  }
  const lastSwing = (arr: typeof swingsH, i: number, before = Infinity) => {
    for (let k = arr.length - 1; k >= 0; k--) if (arr[k].conf <= i && arr[k].i < before) return arr[k];
    return undefined;
  };

  const setups: AlcSetup[] = [];
  for (const dir of [1, -1] as const) {
    type St =
      | { ph: 'idle' }
      | { ph: 'poi'; poi: MsnrLevel; iTouch: number; ref?: { i: number; p: number }; sweepI?: number; sweepX?: number }
      | { ph: 'swept'; poi: MsnrLevel; iTouch: number; ref: { i: number; p: number }; sweepI: number; sweepX: number; xI: number };
    let st: St = { ph: 'idle' };
    let busyUntil = -1;
    for (let i = 1; i < n; i++) {
      const x = b[i];
      const a = atr[i];
      const kClosed = htfOf[i] - 1;
      if (st.ph === 'idle') {
        if (i <= busyUntil || kClosed < 0) continue;
        if (P.bias && bias[i] !== dir) continue;
        if (P.premiumDiscount && ok(drHi[i])) {
          const mid = (drHi[i] + drLo[i]) / 2;
          if (dir === 1 ? x.c > mid : x.c < mid) continue;
        }
        // An active POI on the right side, touched by this bar.
        let poi: MsnrLevel | undefined;
        for (const lv of levels) {
          if (lv.side !== dir || lv.iAct > kClosed || (lv.iBroken !== undefined && lv.iBroken <= kClosed)) continue;
          const touched = dir === 1 ? x.l <= lv.price + P.poiTol * a && x.h >= lv.price - P.poiTol * a : x.h >= lv.price - P.poiTol * a && x.l <= lv.price + P.poiTol * a;
          if (touched && (!poi || Math.abs(lv.price - x.c) < Math.abs(poi.price - x.c))) poi = lv;
        }
        if (!poi) continue;
        if (P.entry === 'raw') {
          const entry = poi.price;
          const stop = entry - dir * Math.max(P.stopBuf, 1) * a;
          const tg = targetFor(dir, entry, stop, i);
          if (tg) setups.push(mk(dir, poi, i, i, x.l, entry, entry, i, 'raw', entry, stop, tg));
          busyUntil = resolveLast(i);
          continue;
        }
        st = { ph: 'poi', poi, iTouch: i };
      }
      if (st.ph === 'poi') {
        if (i - st.iTouch > P.poiWindow) {
          st = { ph: 'idle' };
          continue;
        }
        // Liquidity sweep: a minor swing low (high) taken by a wick, and a close back above (below) within sweepBars.
        const ref: { i: number; p: number } | undefined = st.ref ?? (dir === 1 ? lastSwing(swingsL, i) : lastSwing(swingsH, i));
        if (!ref) continue;
        st.ref = ref;
        if (st.sweepI === undefined) {
          if (dir === 1 ? x.l < ref.p : x.h > ref.p) {
            st.sweepI = i;
            st.sweepX = dir === 1 ? x.l : x.h;
          }
        } else st.sweepX = dir === 1 ? Math.min(st.sweepX!, x.l) : Math.max(st.sweepX!, x.h);
        if (st.sweepI !== undefined) {
          if (dir === 1 ? x.c > ref.p : x.c < ref.p) {
            const xI = extremeBar(dir, st.sweepI, i);
            st = { ph: 'swept', poi: st.poi, iTouch: st.iTouch, ref, sweepI: st.sweepI, sweepX: st.sweepX!, xI };
          } else if (i - st.sweepI >= P.sweepBars) {
            // Not reclaimed: the low is broken for real; look for the next sweep against the newest swing.
            st.sweepI = undefined;
            st.sweepX = undefined;
            st.ref = undefined;
          }
          if (st.ph === 'poi') continue;
        } else continue;
      }
      if (st.ph === 'swept') {
        if (dir === 1 ? x.l < st.sweepX : x.h > st.sweepX) {
          st.sweepX = dir === 1 ? x.l : x.h;
          st.xI = i;
        }
        if (i - st.sweepI > P.shiftWindow) {
          st = { ph: 'idle' };
          continue;
        }
        // Shift: a body close through the last minor swing high (low) formed before the sweep extreme.
        const sh = dir === 1 ? lastSwing(swingsH, i, st.xI) : lastSwing(swingsL, i, st.xI);
        if (!sh) continue;
        if (!(dir === 1 ? x.c > sh.p : x.c < sh.p)) continue;
        if (P.killzone && !inKillzone(x.t)) {
          st = { ph: 'idle' };
          continue;
        }
        const stop = st.sweepX - dir * P.stopBuf * a;
        let entry = sh.p;
        let fvg: AlcSetup['fvg'];
        if (P.entry === 'market') entry = i + 1 < n ? b[i + 1].o : x.c;
        else if (P.entry === 'fvgCe') {
          for (let k = i; k >= Math.max(st.xI + 2, 2); k--) {
            const lo = dir === 1 ? b[k - 2].h : b[k].h, hi = dir === 1 ? b[k].l : b[k - 2].l;
            if (hi > lo) {
              fvg = { lo, hi, i: k };
              entry = (lo + hi) / 2;
              break;
            }
          }
        } else if (P.entry === 'wick50') {
          const w = b[st.xI];
          entry = dir === 1 ? w.l + (Math.min(w.o, w.c) - w.l) * 0.5 : w.h - (w.h - Math.max(w.o, w.c)) * 0.5;
        }
        const mode: AlcEntry = P.entry === 'fvgCe' && !fvg ? 'rbs' : P.entry;
        if (dir * (entry - stop) > 0) {
          const tg = targetFor(dir, entry, stop, i);
          if (tg) {
            const su = mk(dir, st.poi, st.iTouch, st.sweepI, st.sweepX, st.ref.p, sh.p, i, mode, entry, stop, tg);
            su.fvg = fvg;
            setups.push(su);
            busyUntil = resolveLast(i);
          }
        }
        st = { ph: 'idle' };
      }
    }
  }

  function extremeBar(dir: 1 | -1, from: number, to: number) {
    let k = from;
    for (let j = from; j <= to; j++) if (dir === 1 ? b[j].l < b[k].l : b[j].h > b[k].h) k = j;
    return k;
  }
  function targetFor(dir: 1 | -1, entry: number, stop: number, i: number): { p: number; kind: AlcSetup['targetKind'] } | undefined {
    const risk = Math.abs(entry - stop);
    if (!(risk > 0)) return undefined;
    if (P.target === 'rr') return { p: entry + dir * P.rr * risk, kind: 'R' };
    // Opposite liquidity: confirmed LTF swings beyond the entry, nearest first, then the dealing-range extreme (ERL).
    const pool = (dir === 1 ? swingsH : swingsL).filter((x) => x.conf <= i && dir * (x.p - entry) > 0).map((x) => x.p);
    pool.sort((a, z) => dir * (a - z));
    for (const p of pool) if (Math.abs(p - entry) / risk >= P.minRR) return { p, kind: dir === 1 ? 'BSL' : 'SSL' };
    const erl = dir === 1 ? drHi[i] : drLo[i];
    if (ok(erl) && dir * (erl - entry) > 0 && Math.abs(erl - entry) / risk >= P.minRR) return { p: erl, kind: 'ERL' };
    return undefined;
  }
  function mk(dir: 1 | -1, poi: MsnrLevel, iTouch: number, iSweep: number, sweepPrice: number, sweptLevel: number, shiftLevel: number, iShift: number, mode: AlcEntry, entry: number, stop: number, tg: { p: number; kind: AlcSetup['targetKind'] }): AlcSetup {
    return { dir, poi: { type: poi.type, price: poi.price }, iTouch, iSweep, sweepPrice, sweptLevel, shiftLevel, iShift, entryMode: mode, entry, stop, target: tg.p, targetKind: tg.kind, rr: Math.abs(tg.p - entry) / Math.abs(entry - stop), outcome: 'pending' };
  }
  /** Resolve the newest setup (fill window, then stop / target / max hold); returns its last bar. */
  function resolveLast(_i: number): number {
    const su = setups[setups.length - 1];
    const d = su.dir;
    let k = su.iShift + 1;
    if (su.entryMode === 'market') {
      if (k >= n) return n;
      su.iFill = k;
      su.entry = b[k].o;
    } else {
      for (; k < n && k <= su.iShift + P.fillWindow; k++) {
        const x = b[k];
        // Cancelled when price reaches the target or breaks the stop before filling.
        if (d === 1 ? x.h >= su.target && x.l > su.entry : x.l <= su.target && x.h < su.entry) {
          su.outcome = 'cancelled';
          su.iExit = k;
          return k;
        }
        if (d === 1 ? x.l <= su.entry : x.h >= su.entry) {
          su.iFill = k;
          su.entry = d === 1 ? Math.min(x.o, su.entry) : Math.max(x.o, su.entry);
          break;
        }
      }
      if (su.iFill === undefined) {
        if (k >= n) return n; // still working
        su.outcome = 'cancelled';
        su.iExit = Math.min(k, n - 1);
        return k;
      }
    }
    // Filled at or through the stop (gap): there is no trade.
    if (d * (su.entry - su.stop) <= 0) {
      su.outcome = 'cancelled';
      su.iExit = su.iFill;
      su.iFill = undefined;
      return su.iExit;
    }
    su.outcome = 'open';
    const risk = Math.abs(su.entry - su.stop);
    for (let j = su.iFill; j < n; j++) {
      const x = b[j];
      if (d === 1 ? x.l <= su.stop : x.h >= su.stop) {
        const gap = j > su.iFill && (d === 1 ? x.o < su.stop : x.o > su.stop);
        su.exitPx = gap ? x.o : su.stop;
        su.iExit = j;
        su.outcome = 'loss';
        break;
      }
      // On the bar a limit filled, the target side may have traded before the fill.
      if ((su.entryMode === 'market' || j > su.iFill) && (d === 1 ? x.h >= su.target : x.l <= su.target)) {
        su.exitPx = su.target;
        su.iExit = j;
        su.outcome = 'win';
        break;
      }
      if (j - su.iFill >= P.maxHold) {
        su.exitPx = x.c;
        su.iExit = j;
        su.outcome = 'timeout';
        break;
      }
    }
    if (su.iExit !== undefined && su.exitPx !== undefined) su.r = (d * (su.exitPx - su.entry)) / risk;
    else su.r = (d * (b[n - 1].c - su.entry)) / risk;
    return su.iExit ?? n;
  }

  setups.sort((a, z) => a.iShift - z.iShift);
  const done = setups.filter((x) => x.outcome === 'win' || x.outcome === 'loss' || x.outcome === 'timeout');
  const wins = done.filter((x) => (x.r ?? 0) > 0).length;
  const totalR = done.reduce((s2, x) => s2 + (x.r ?? 0), 0);
  return {
    setups,
    htf,
    htfOf,
    levels,
    bias,
    drHi,
    drLo,
    swingsH,
    swingsL,
    atr,
    stats: {
      setups: setups.length,
      filled: setups.filter((x) => x.iFill !== undefined).length,
      wins,
      losses: done.length - wins,
      winRate: done.length ? (100 * wins) / done.length : NaN,
      avgR: done.length ? totalR / done.length : NaN,
      totalR,
    },
  };
}

function ok(x: number) {
  return Number.isFinite(x);
}
