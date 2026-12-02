/**
 * DOL Model — the "draw on liquidity" NY AM day-trading model (pure, DOM-free). Chart layer: src/ui/dolModelMount.ts.
 *
 * 1. Find the draw on liquidity (DOL) before anything else; no confident DOL = no trade. Candidates (each cancelled
 *    once price trades to it):
 *    - NWOG: Friday 17:00 NY close → first price from Sunday 18:00 NY; a DOL until fully filled (price back at
 *      Friday's close). Target = its near edge (the remaining fill when price is inside it).
 *    - Data H / L: the 8:30 NY news candle (1m by default, or the 30m candle).
 *    - EQH / EQL: two or more relatively equal 15m swing highs / lows (tolerance as % of price).
 *    - HTF FVG: unmitigated 15m … daily fair value gaps; the target is the near edge (the "start" of the gap).
 *    - Asia (20:00–24:00 NY) / London (02:00–05:00 NY) highs and lows; BSL / SSL = the last untaken 1H swing.
 *    - LRL (heuristic): an unmitigated HTF FVG with ≥ N untaken stepped swings between price and the gap.
 *    "Confident" (heuristic): candidates are scored (kind weight + confluence + LRL bonus), the best one must reach
 *    a minimum score and beat the best on the other side by a margin. HRL: a candidate behind a respected HTF FVG
 *    (between price and it) is high-resistance liquidity and is not targeted.
 * 2. HTF FVG respect: the first HTF candle that trades into the gap and closes back out (wick in, body out) =
 *    respected; a body close through the far edge = disrespected → inversion FVG (IFVG).
 * 3. Entry (NY AM, 9:30–11:00 by default), toward the DOL only (longs when it is above, shorts when below):
 *    - Manipulation: the session's low (high for shorts) taps a key level or HTF FVG (sell-side liquidity, a bullish
 *      HTF FVG, a key open) and prints a wick; an SMT divergence with the correlated market is a bonus (or a filter).
 *    - The manipulation leg's lower-timeframe FVG is inverted (a close through it) → the range runs from the
 *      manipulation low to the distribution high, 0.5 = equilibrium.
 *    - The first FVG presented on the distribution leg (the highest entry timeframe that has one) is traded into
 *      while in discount (≤ 0.5), or in time discount (below the midnight, 6:00 and 8:30 opens) → enter on the touch
 *      (limit at the gap edge, no candle close needed). Stop below the gap (a respecting wick stays above it) or
 *      below the manipulation low; target the DOL (or the first unmitigated HTF FVG on the way).
 *    - Stop to breakeven once the internal high (the distribution high at entry) is taken; at most N trades per
 *      session; anything still open is closed at the flat time.
 *
 * Shorts run the same code on negated prices. Every decision at bar i uses bars ≤ i only (no look-ahead, no repaint).
 * Shared helpers: HTF FVGs / swings from erlIrl.eiHtf, candles from poiCisd.aggregate, equal highs / lows and pivots
 * from marketplaceSuite, the New York clock from nyOrbFvg.nyTime.
 */
import { MIN } from '../core/timeframes';
import type { FootprintBar } from '../core/types';
import { eiHtf, type EiHtf } from './erlIrl';
import { equalLevels, pivots } from './marketplaceSuite';
import { nyTime } from './nyOrbFvg';
import { aggregate } from './poiCisd';

export interface DmBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type DolKind = 'nwog' | 'data' | 'eq' | 'fvg' | 'asia' | 'london' | 'swing';
export const DOL_KIND_LABEL: Record<DolKind, string> = { nwog: 'NWOG', data: 'Data H/L', eq: 'EQH/EQL', fvg: 'HTF FVG', asia: 'Asia H/L', london: 'London H/L', swing: 'BSL/SSL' };

export interface DolParams {
  /** NY minutes: entries from / until (exclusive); everything flat at. */
  amStart: number;
  amEnd: number;
  flatMin: number;
  maxTrades: number;
  /** Higher timeframes for FVGs, minutes (only those above the chart's are used). */
  htfTfs: number[];
  /** HTF FVG minimum size, × the HTF ATR. */
  fvgMinAtr: number;
  /** HTF FVGs older than this are ignored. */
  fvgMaxAgeDays: number;
  useNwog: boolean;
  useData: boolean;
  useEq: boolean;
  useFvg: boolean;
  useSessions: boolean;
  useSwings: boolean;
  /** Minutes of the 8:30 data candle (1 or 30). */
  dataMinutes: number;
  /** Equal highs / lows: candle minutes, pivot bars each side, tolerance % of price. */
  eqTf: number;
  eqPivot: number;
  eqTolPct: number;
  /** BSL / SSL: swing timeframe (minutes) and pivot. */
  swingTf: number;
  swingPivot: number;
  /** LRL heuristic: untaken stepped swings between price and an unmitigated HTF FVG (0 = off). */
  lrlMinSwings: number;
  /** Candidates farther than max × ADR (avg range of the last 5 NY days) are out of reach; closer than min are spent. */
  dolMaxAdr: number;
  dolMinAdr: number;
  /** Confidence heuristic: the best score at least this, and this much above the best on the other side. */
  minScore: number;
  margin: number;
  wNwog: number;
  wData: number;
  wEq: number;
  /** HTF FVG base weight (+0.25 30m, +0.5 1H, +1 4H, +1.5 daily). */
  wFvg: number;
  wSession: number;
  wSwing: number;
  wLrl: number;
  /** Per other candidate within 0.05 ADR on the same side (max 3). */
  wCluster: number;
  /** HRL: do not target liquidity behind a respected HTF FVG of at least hrlMinTf minutes. */
  blockHrl: boolean;
  hrlMinTf: number;
  /** The manipulation must tap a key level / HTF FVG. */
  needManip: boolean;
  /** Manipulation candle's wick, share of its range (0 = off). */
  wickMin: number;
  /** Bars back from the manipulation low for its leg. */
  legLook: number;
  /** Highest entry timeframe for the first presented FVG, minutes (the chart's and its multiples up to this). */
  entryMaxTf: number;
  timeDiscount: boolean;
  stopMode: 'fvg' | 'manip';
  /** Stop buffer, × ATR 14 of the chart. */
  stopBufAtr: number;
  minRR: number;
  targetMode: 'dol' | 'fvg';
  beOnInternal: boolean;
  smt: 'off' | 'bonus' | 'require';
  /** Bars before the manipulation low for the SMT reference low / high. */
  smtLook: number;
}
export const DOL_DEFAULTS: DolParams = {
  amStart: 570,
  amEnd: 660,
  flatMin: 960,
  maxTrades: 2,
  htfTfs: [15, 30, 60, 240, 1440],
  fvgMinAtr: 0.1,
  fvgMaxAgeDays: 10,
  useNwog: true,
  useData: true,
  useEq: true,
  useFvg: true,
  useSessions: true,
  useSwings: true,
  dataMinutes: 1,
  eqTf: 15,
  eqPivot: 2,
  eqTolPct: 0.03,
  swingTf: 60,
  swingPivot: 2,
  lrlMinSwings: 2,
  dolMaxAdr: 1,
  dolMinAdr: 0.05,
  minScore: 3,
  margin: 1,
  wNwog: 3,
  wData: 3,
  wEq: 2,
  wFvg: 2,
  wSession: 1.5,
  wSwing: 1.5,
  wLrl: 1.5,
  wCluster: 0.5,
  blockHrl: true,
  hrlMinTf: 60,
  needManip: true,
  wickMin: 0.3,
  legLook: 30,
  entryMaxTf: 3,
  timeDiscount: true,
  stopMode: 'fvg',
  stopBufAtr: 0.1,
  minRR: 2,
  targetMode: 'dol',
  beOnInternal: true,
  smt: 'bonus',
  smtLook: 30,
};

export interface DolCandidate {
  kind: DolKind;
  label: string;
  /** Target price (the near edge for gaps). */
  price: number;
  /** The zone's other edge (gaps). */
  far?: number;
  /** +1 above the reference price, −1 below. */
  side: 1 | -1;
  score: number;
  hrl: boolean;
  lrl: boolean;
  /** Minutes (HTF FVGs). */
  tf?: number;
  /** Drawn from. */
  t0: number;
}
export interface DolPick {
  /** Bar the pick was made on (its close is the reference price). */
  i: number;
  ref: number;
  best?: DolCandidate;
  confident: boolean;
  why: string;
  list: DolCandidate[];
}

export type DolFvgState = 'fresh' | 'tested' | 'respected' | 'ifvg';
export interface DolFvg {
  tf: number;
  dir: 1 | -1;
  top: number;
  bot: number;
  /** First candle's time (drawn from here). */
  t0: number;
  /** Chart bar on whose close it is known. */
  iKnown: number;
  /** First chart bar trading into it (n = never). */
  iTouch: number;
  /** Chart bar on whose close it was respected / disrespected (HTF candle closes; n = not yet). */
  iResp: number;
  iDisr: number;
}
export const fvgStateAt = (f: DolFvg, i: number): DolFvgState => (f.iDisr <= i ? 'ifvg' : f.iResp <= i ? 'respected' : f.iTouch <= i ? 'tested' : 'fresh');

export type DolOutcome = 'open' | 'win' | 'loss' | 'be' | 'flat';
export interface DolTrade {
  day: string;
  dir: 1 | -1;
  /** Manipulation extreme bar, inversion bar, bar the entry FVG became known, entry and exit bars (−1 = open). */
  iManip: number;
  iInv: number;
  iArm: number;
  i: number;
  iExit: number;
  entry: number;
  /** Current stop (breakeven once moved) and the stop at entry (the risk unit). */
  stop: number;
  stop0: number;
  target: number;
  rr: number;
  outcome: DolOutcome;
  /** Realised R (open: marked to the last close). */
  r: number;
  beMoved: boolean;
  manip: string;
  smt?: boolean;
  fvgTf: number;
  fvgTop: number;
  fvgBot: number;
  /** The setup's range: manipulation extreme → distribution extreme at entry. */
  rangeLo: number;
  rangeHi: number;
  discount: 'price' | 'time';
  dol: string;
}

export interface DolOpen {
  name: 'Midnight' | '06:00' | '08:30' | '09:30';
  price: number;
  i: number;
}
export interface DolSpan {
  h: number;
  l: number;
  i0: number;
  i1: number;
}
export interface DolDay {
  day: string;
  i0: number;
  i1: number;
  opens: DolOpen[];
  data?: DolSpan;
  asia?: DolSpan;
  london?: DolSpan;
  /** Session start bar (first ≥ amStart); the DOL is picked on the bar before it. */
  iS?: number;
  pick?: DolPick;
  stage: string;
  /** The model's live / last premium-discount range (real prices; lo = manipulation extreme for longs). */
  range?: { from: number; to: number; iFrom: number; dir: 1 | -1 };
  trades: DolTrade[];
  notes: string[];
}

export interface DolNwog {
  hi: number;
  lo: number;
  fridayClose: number;
  open: number;
  iKnown: number;
  iFilled: number;
}

export interface DolResult {
  barMs: number;
  days: DolDay[];
  trades: DolTrade[];
  fvgs: DolFvg[];
  nwogs: DolNwog[];
  /** DOL candidates as of the last bar. */
  now?: DolPick;
  stage: string;
  smt: 'off' | 'ok' | 'no-peer';
  /** The chart timeframe is above the model's entry timeframes. */
  tfWarning?: string;
}

/** New York day / minute, cached per UTC hour (NY offsets are whole hours). */
function nyClock(): (t: number) => { day: string; min: number } {
  const cache = new Map<number, { day: string; min: number }>();
  return (t) => {
    const h = Math.floor(t / 3_600_000);
    let c = cache.get(h);
    if (!c) {
      c = nyTime(h * 3_600_000);
      cache.set(h, c);
    }
    return { day: c.day, min: c.min + Math.floor((t - h * 3_600_000) / MIN) };
  };
}
const weekday = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();

function atrOf(b: readonly DmBar[], n = 14): Float64Array {
  const out = new Float64Array(b.length);
  let a = 0;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out[i] = a;
  }
  return out;
}

/** The bar interval (smallest positive step among the first bars). */
export function dolBarMs(bars: readonly DmBar[]): number {
  let m = Infinity;
  for (let i = 1; i < Math.min(bars.length, 200); i++) {
    const d = bars[i].t - bars[i - 1].t;
    if (d > 0 && d < m) m = d;
  }
  return Number.isFinite(m) ? m : MIN;
}

/** First bar ≥ from whose high reaches `lvl` (side +1) or whose low reaches it (side −1); n if none. */
function crossFinder(bars: readonly DmBar[]) {
  const B = 64;
  const n = bars.length;
  const nb = Math.ceil(n / B);
  const bh = new Float64Array(nb).fill(-Infinity);
  const bl = new Float64Array(nb).fill(Infinity);
  for (let i = 0; i < n; i++) {
    const k = (i / B) | 0;
    if (bars[i].h > bh[k]) bh[k] = bars[i].h;
    if (bars[i].l < bl[k]) bl[k] = bars[i].l;
  }
  return (from: number, lvl: number, side: 1 | -1): number => {
    let i = Math.max(0, from);
    while (i < n) {
      if (i % B === 0 && (side === 1 ? bh[i / B] < lvl : bl[i / B] > lvl)) {
        i += B;
        continue;
      }
      if (side === 1 ? bars[i].h >= lvl : bars[i].l <= lvl) return i;
      i++;
    }
    return n;
  };
}

interface Level {
  kind: DolKind;
  label: string;
  price: number;
  far?: number;
  /** The side price reaches it from: +1 = from below (highs), −1 = from above (lows). */
  reach: 1 | -1;
  iKnown: number;
  tf?: number;
  t0: number;
  fvg?: DolFvg;
}

type Candle = { t: number; o: number; h: number; l: number; c: number; i0: number; i1: number };

export const tfName = (m: number): string => (m >= 1440 ? `${Math.round(m / 1440)}D` : m >= 60 ? `${Math.round(m / 60)}H` : m >= 1 ? `${Math.round(m)}m` : `${Math.round(m * 60)}s`);
export const fmtMin = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Runs the DOL model over the bars (pass closed bars; a forming last bar only marks open trades to market). */
export function runDolModel(bars: readonly DmBar[], params: Partial<DolParams> = {}, opts: { peer?: readonly DmBar[] } = {}): DolResult {
  const p: DolParams = { ...DOL_DEFAULTS, ...params };
  const n = bars.length;
  const barMs = dolBarMs(bars);
  const res: DolResult = { barMs, days: [], trades: [], fvgs: [], nwogs: [], stage: 'Not enough history', smt: p.smt === 'off' ? 'off' : opts.peer?.length ? 'ok' : 'no-peer' };
  if (n < 30) return res;
  const barMin = barMs / MIN;
  if (barMin > p.entryMaxTf) res.tfWarning = `Entries are on 15s–${p.entryMaxTf}m charts; this chart is ${tfName(barMin)}`;
  const DAYMS = 86_400_000;
  const clock = nyClock();
  const day: string[] = new Array(n);
  const mins = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const c = clock(bars[i].t);
    day[i] = c.day;
    mins[i] = c.min;
  }
  const atr = atrOf(bars);
  const cross = crossFinder(bars);

  // ── NY days: key opens, Asia / London, the 8:30 data candle ──
  const days: DolDay[] = [];
  for (let i = 0; i < n; i++) {
    if (!i || day[i] !== day[i - 1]) days.push({ day: day[i], i0: i, i1: i, opens: [], stage: '', trades: [], notes: [] });
    days[days.length - 1].i1 = i;
  }
  const span = (a: number, b: number): DolSpan => {
    let h = -Infinity;
    let l = Infinity;
    for (let k = a; k <= b; k++) {
      if (bars[k].h > h) h = bars[k].h;
      if (bars[k].l < l) l = bars[k].l;
    }
    return { h, l, i0: a, i1: b };
  };
  /** Bars of a day overlapping NY minutes [a, z); complete when the last one ends at or after z. */
  const windowOf = (d: DolDay, a: number, z: number): DolSpan | undefined => {
    let s = -1;
    let e = -1;
    for (let k = d.i0; k <= d.i1; k++)
      if (mins[k] + barMin > a && mins[k] < z) {
        if (s < 0) s = k;
        e = k;
      }
    if (s < 0 || mins[e] + barMin < z) return undefined;
    return span(s, e);
  };
  const dayRange: number[] = [];
  days.forEach((d, k) => {
    for (const [name, m] of [
      ['Midnight', 0],
      ['06:00', 360],
      ['08:30', 510],
      ['09:30', 570],
    ] as const) {
      for (let x = d.i0; x <= d.i1; x++) {
        if (mins[x] >= m + Math.max(30, barMin)) break;
        if (mins[x] >= m) {
          d.opens.push({ name, price: bars[x].o, i: x });
          break;
        }
      }
    }
    d.data = windowOf(d, 510, 510 + p.dataMinutes);
    d.london = windowOf(d, 120, 300);
    if (k > 0) d.asia = windowOf(days[k - 1], 1200, 1440);
    const r = span(d.i0, d.i1);
    dayRange.push(d.i1 - d.i0 >= 10 ? r.h - r.l : NaN);
  });
  const adrAt = (k: number): number => {
    let s = 0;
    let c = 0;
    for (let j = k - 1; j >= 0 && c < 5; j--)
      if (Number.isFinite(dayRange[j])) {
        s += dayRange[j];
        c++;
      }
    return c ? s / c : NaN;
  };

  // ── NWOG: Friday 17:00 NY close → first price from Sunday 18:00 NY (weekend bars, e.g. crypto, are skipped) ──
  let fc: number | undefined;
  for (let i = 0; i < n; i++) {
    const wd = weekday(day[i]);
    if (wd === 5 && mins[i] < 1020) fc = bars[i].c;
    else if (fc !== undefined && ((wd === 0 && mins[i] >= 1080) || (wd >= 1 && wd <= 4))) {
      const o = bars[i].o;
      if (o !== fc) res.nwogs.push({ hi: Math.max(o, fc), lo: Math.min(o, fc), fridayClose: fc, open: o, iKnown: i, iFilled: cross(i, fc, fc > o ? 1 : -1) });
      fc = undefined;
    }
  }

  // ── HTF FVGs (respected / disrespected from HTF candle closes) and swings ──
  const maps: EiHtf[] = [];
  for (const tf of p.htfTfs) if (tf * MIN > barMs) maps.push(eiHtf(bars as DmBar[], tf * MIN, { htfPivot: 2, fvgMinAtr: p.fvgMinAtr }));
  const fvgs: DolFvg[] = [];
  for (const m of maps) {
    const H = m.H;
    for (const f of m.fvgs) {
      const iKnown = H[f.j].i1;
      const near = f.dir === -1 ? f.bot : f.top;
      const reach: 1 | -1 = f.dir === -1 ? 1 : -1;
      const iTouch = cross(iKnown + 1, near, reach);
      let iResp = n;
      let iDisr = n;
      let inside = false;
      for (let j = f.j + 1; j < H.length; j++) {
        const c = H[j];
        if (!inside && !(reach === 1 ? c.h >= near : c.l <= near)) continue;
        inside = true;
        if (f.dir === 1 ? c.c < f.bot : c.c > f.top) {
          iDisr = c.i1;
          break;
        }
        if (f.dir === 1 ? c.c > f.top : c.c < f.bot) {
          iResp = c.i1;
          for (let jj = j + 1; jj < H.length; jj++)
            if (f.dir === 1 ? H[jj].c < f.bot : H[jj].c > f.top) {
              iDisr = H[jj].i1;
              break;
            }
          break;
        }
      }
      fvgs.push({ tf: m.tf / MIN, dir: f.dir, top: f.top, bot: f.bot, t0: f.t, iKnown, iTouch, iResp, iDisr });
    }
  }
  fvgs.sort((a, b) => a.iKnown - b.iKnown);
  const sMap = p.swingTf * MIN > barMs ? eiHtf(bars as DmBar[], p.swingTf * MIN, { htfPivot: p.swingPivot, fvgMinAtr: 0 }) : undefined;
  const swings = (sMap?.swings ?? []).map((s) => ({ price: s.price, kind: s.kind, iKnown: sMap!.H[s.jConf].i1, t0: s.t })).sort((a, b) => a.iKnown - b.iKnown);

  // ── Equal highs / lows and the LRL steps, on eqTf candles ──
  const eqC: Candle[] = p.eqTf * MIN > barMs ? aggregate(bars as DmBar[], p.eqTf * MIN) : bars.map((b, i) => ({ ...b, i0: i, i1: i }));
  const asFp = eqC.map((c) => ({ start: c.t, open: c.o, high: c.h, low: c.l, close: c.c }) as unknown as FootprintBar);
  const kP = Math.max(1, Math.floor(p.eqPivot));
  const conf = (j: number) => (j + kP < eqC.length ? eqC[j + kP].i1 : n);
  const tol = (p.eqTolPct / 100) * Math.abs(bars[0].c);
  const eqs = p.useEq
    ? equalLevels(asFp, tol > 0 ? tol : 1e-9, { pivot: kP, tolTicks: 1, maxAgeBars: Math.round((3 * 1440) / Math.max(1, p.eqTf)) }).map((e) => ({
        side: e.side,
        members: e.members.map((j) => ({ price: e.side === 'high' ? eqC[j].h : eqC[j].l, iKnown: conf(j), t0: eqC[j].t })),
      }))
    : [];
  const piv = pivots(asFp, kP).map((q) => ({ kind: q.kind, price: q.price, iKnown: conf(q.i), i: eqC[q.i].i0 }));

  // ── DOL candidates as of bar i (k = its day) ──
  const levelsAt = (i: number, k: number): Level[] => {
    const out: Level[] = [];
    const push = (l: Level) => {
      if (l.iKnown <= i && cross(l.iKnown + 1, l.price, l.reach) > i) out.push(l);
    };
    const t = bars[i].t;
    const px = bars[i].c;
    if (p.useNwog)
      for (const g of res.nwogs) {
        if (g.iKnown > i || g.iFilled <= i || t - bars[g.iKnown].t > 7 * DAYMS) continue;
        const price = px > g.hi ? g.hi : px < g.lo ? g.lo : g.fridayClose;
        if (price === px) continue;
        out.push({ kind: 'nwog', label: 'NWOG', price, far: price === g.hi ? g.lo : price === g.lo ? g.hi : g.open, reach: price > px ? 1 : -1, iKnown: g.iKnown, t0: bars[g.iKnown].t });
      }
    const d = days[k];
    if (p.useData && d?.data) {
      push({ kind: 'data', label: 'Data H', price: d.data.h, reach: 1, iKnown: d.data.i1, t0: bars[d.data.i0].t });
      push({ kind: 'data', label: 'Data L', price: d.data.l, reach: -1, iKnown: d.data.i1, t0: bars[d.data.i0].t });
    }
    if (p.useSessions && d)
      for (const [s, nm, kind] of [
        [d.asia, 'Asia', 'asia'],
        [d.london, 'London', 'london'],
      ] as const) {
        if (!s) continue;
        push({ kind, label: `${nm} H`, price: s.h, reach: 1, iKnown: s.i1, t0: bars[s.i0].t });
        push({ kind, label: `${nm} L`, price: s.l, reach: -1, iKnown: s.i1, t0: bars[s.i0].t });
      }
    for (const e of eqs) {
      const ms = e.members.filter((m) => m.iKnown <= i);
      if (ms.length < 2) continue;
      const hi = e.side === 'high';
      const price = hi ? Math.max(...ms.map((m) => m.price)) : Math.min(...ms.map((m) => m.price));
      push({ kind: 'eq', label: hi ? 'EQH' : 'EQL', price, reach: hi ? 1 : -1, iKnown: Math.max(...ms.map((m) => m.iKnown)), t0: ms[0].t0 });
    }
    if (p.useSwings) {
      let hi: (typeof swings)[number] | undefined;
      let lo: (typeof swings)[number] | undefined;
      for (const s of swings) {
        if (s.iKnown > i) break;
        if (cross(s.iKnown + 1, s.price, s.kind === 'high' ? 1 : -1) <= i) continue;
        if (s.kind === 'high') hi = s;
        else lo = s;
      }
      if (hi) push({ kind: 'swing', label: 'BSL', price: hi.price, reach: 1, iKnown: hi.iKnown, t0: hi.t0 });
      if (lo) push({ kind: 'swing', label: 'SSL', price: lo.price, reach: -1, iKnown: lo.iKnown, t0: lo.t0 });
    }
    if (p.useFvg)
      for (const f of fvgs) {
        if (f.iKnown > i) break;
        if (f.iTouch <= i || t - f.t0 > p.fvgMaxAgeDays * DAYMS) continue;
        out.push({ kind: 'fvg', label: `${tfName(f.tf)} FVG`, price: f.dir === -1 ? f.bot : f.top, far: f.dir === -1 ? f.top : f.bot, reach: f.dir === -1 ? 1 : -1, iKnown: f.iKnown, tf: f.tf, t0: f.t0, fvg: f });
      }
    return out;
  };

  const kindWeight = (l: Level) =>
    l.kind === 'nwog'
      ? p.wNwog
      : l.kind === 'data'
        ? p.wData
        : l.kind === 'eq'
          ? p.wEq
          : l.kind === 'swing'
            ? p.wSwing
            : l.kind === 'fvg'
              ? p.wFvg + ((l.tf ?? 15) >= 1440 ? 1.5 : (l.tf ?? 15) >= 240 ? 1 : (l.tf ?? 15) >= 60 ? 0.5 : (l.tf ?? 15) >= 30 ? 0.25 : 0)
              : p.wSession;

  /** Scores the candidates at bar i (reference = its close) and picks the DOL (labelled heuristic). */
  const pickAt = (i: number, k: number): DolPick => {
    const ref = bars[i].c;
    const adr = adrAt(k);
    if (!(adr > 0)) return { i, ref, confident: false, why: 'Needs a full day of history (ADR)', list: [] };
    const lv = levelsAt(i, k).filter((l) => {
      const dist = Math.abs(l.price - ref);
      return dist <= p.dolMaxAdr * adr && dist >= p.dolMinAdr * adr && Math.sign(l.price - ref) === l.reach;
    });
    const list: DolCandidate[] = lv.map((l) => {
      const side = l.reach;
      let score = kindWeight(l);
      let lrl = false;
      if (l.kind === 'fvg' && p.lrlMinSwings > 0 && l.fvg) {
        const f = l.fvg;
        const steps = piv.filter(
          (q) =>
            q.iKnown <= i &&
            q.i >= f.iKnown &&
            q.kind === (side === 1 ? 'high' : 'low') &&
            (side === 1 ? q.price > ref && q.price < l.price : q.price < ref && q.price > l.price) &&
            cross(q.iKnown + 1, q.price, side) > i,
        );
        if (steps.length >= p.lrlMinSwings) {
          lrl = true;
          score += p.wLrl;
        }
      }
      score += Math.min(3, lv.filter((o) => o !== l && o.reach === l.reach && Math.abs(o.price - l.price) <= 0.05 * adr).length) * p.wCluster;
      const hrl =
        p.blockHrl &&
        fvgs.some(
          (f) =>
            f.iKnown <= i &&
            f.iResp <= i &&
            f.iDisr > i &&
            f.dir === -side &&
            f.tf >= p.hrlMinTf &&
            bars[i].t - f.t0 <= p.fvgMaxAgeDays * DAYMS &&
            (side === 1 ? f.bot > ref && f.top < l.price : f.top < ref && f.bot > l.price),
        );
      return { kind: l.kind, label: lrl ? `${l.label} · LRL` : l.label, price: l.price, far: l.far, side, score: Math.round(score * 100) / 100, hrl, lrl, tf: l.tf, t0: l.t0 };
    });
    list.sort((a, b) => b.score - a.score || Math.abs(a.price - ref) - Math.abs(b.price - ref));
    const ok = list.filter((c) => !c.hrl);
    const best = ok[0];
    if (!best) return { i, ref, confident: false, why: list.length ? 'Only high-resistance liquidity in reach' : 'No DOL candidate in reach', list };
    const opp = ok.find((c) => c.side !== best.side);
    if (best.score < p.minScore) return { i, ref, best, confident: false, why: `Best ${best.label} scores ${best.score} < ${p.minScore}`, list };
    if (opp && best.score - opp.score < p.margin) return { i, ref, best, confident: false, why: `${best.label} ${best.score} vs ${opp.label} ${opp.score} — no clear draw`, list };
    return { i, ref, best, confident: true, why: `${best.label} ${best.side === 1 ? 'above' : 'below'} · score ${best.score}${opp ? ` vs ${opp.score}` : ''}`, list };
  };

  // ── Entry timeframes: the chart's and its multiples up to entryMaxTf, highest first ──
  const etfs: Array<{ min: number; C: Candle[] }> = [];
  for (const m of [barMin, 1, 2, 3, 5]) {
    if (m < barMin || m > Math.max(barMin, p.entryMaxTf) || etfs.some((e) => e.min === m)) continue;
    if (m === barMin) etfs.push({ min: m, C: bars.map((b, i) => ({ ...b, i0: i, i1: i })) });
    else if ((m * MIN) % barMs === 0) etfs.push({ min: m, C: aggregate(bars as DmBar[], m * MIN) });
  }
  etfs.sort((a, b) => b.min - a.min);
  const firstAtOrAfter = (C: Candle[], i: number) => {
    let a = 0;
    let z = C.length;
    while (a < z) {
      const mid = (a + z) >> 1;
      if (C[mid].i1 < i) a = mid + 1;
      else z = mid;
    }
    return a;
  };
  const peerAt = new Map<number, DmBar>();
  for (const b of opts.peer ?? []) peerAt.set(b.t, b);

  // ── The model per NY day, toward the DOL (shorts = longs on negated prices) ──
  for (let k = 0; k < days.length; k++) {
    const D = days[k];
    let iS = -1;
    for (let x = D.i0; x <= D.i1; x++)
      if (mins[x] >= p.amStart) {
        iS = x;
        break;
      }
    if (iS < 1 || mins[iS] >= p.amEnd) {
      D.stage = iS < 0 ? `Before NY AM (${fmtMin(p.amStart)})` : 'Outside NY AM';
      continue;
    }
    D.iS = iS;
    const pick = pickAt(iS - 1, k);
    D.pick = pick;
    if (!pick.confident || !pick.best) {
      D.stage = `No trade · ${pick.why}`;
      continue;
    }
    const best = pick.best;
    const d = best.side;
    const O = (i: number) => d * bars[i].o;
    const Hv = (i: number) => (d === 1 ? bars[i].h : -bars[i].l);
    const Lv = (i: number) => (d === 1 ? bars[i].l : -bars[i].h);
    const Cv = (i: number) => d * bars[i].c;
    const dolV = d * best.price;
    const opensV = D.opens.filter((o) => o.name !== '09:30').map((o) => ({ ...o, v: d * o.price }));
    let trades = 0;
    let low = Infinity;
    let iLow = -1;
    let hiSince = -Infinity;
    let legTop = Infinity;
    let iLegTop = -1;
    let iInv = -1;
    let manip = '';
    let smt: boolean | undefined;
    let arm: { top: number; bot: number; tf: number; iArm: number } | undefined;
    let open: { t: DolTrade; entryV: number; stopV: number; targetV: number; ihigh: number; risk: number } | undefined;
    let done = false;
    let stage = `DOL ${best.label} ${d === 1 ? '▲' : '▼'} · waiting for the manipulation`;
    const resetLeg = () => {
      iInv = -1;
      arm = undefined;
      manip = '';
      smt = undefined;
    };
    const closeTrade = (i: number, pxV: number, outcome: DolOutcome) => {
      const o = open!;
      o.t.iExit = i;
      o.t.outcome = outcome;
      o.t.r = Math.round((outcome === 'win' ? o.t.rr : (pxV - o.entryV) / o.risk) * 1000) / 1000;
      open = undefined;
      trades++;
      low = Infinity;
      iLow = -1;
      hiSince = -Infinity;
      legTop = Infinity;
      resetLeg();
      if (outcome === 'win') {
        done = true;
        stage = `Target ${o.t.dol} reached ✓`;
      } else stage = trades >= p.maxTrades ? `Max ${p.maxTrades} trades this session` : 'Trade closed · waiting for a new manipulation';
    };
    /** What the manipulation leg (from bar iTop down to its extreme at bar j) traded into: levels intact at its start. */
    const manipTag = (j: number, iTop: number): string => {
      const lw = Lv(j);
      const legHi = Hv(iTop);
      const tags: string[] = [];
      for (const f of fvgs) {
        if (f.iKnown >= j) break;
        if (f.dir * d !== 1 || f.iDisr < j || bars[j].t - f.t0 > p.fvgMaxAgeDays * DAYMS) continue;
        const top = d === 1 ? f.top : -f.bot;
        const bot = d === 1 ? f.bot : -f.top;
        if (lw <= top && Cv(j) >= bot) tags.push(`${tfName(f.tf)} FVG`);
      }
      for (const l of levelsAt(Math.max(0, iTop - 1), k)) if (l.kind !== 'fvg' && l.reach === -d && lw <= d * l.price && legHi > d * l.price) tags.push(l.label);
      for (const o of opensV) if (o.i <= iTop && lw <= o.v && legHi > o.v) tags.push(`${o.name} open`);
      return [...new Set(tags)].slice(0, 3).join(' + ');
    };
    /** SMT at the manipulation extreme j: one market took its reference low (high), the other did not. */
    const smtAt = (j: number): boolean | undefined => {
      if (!peerAt.size) return undefined;
      const a = Math.max(0, j - p.smtLook);
      const z = j - 3;
      if (z <= a) return undefined;
      let ref = Infinity;
      let pref = Infinity;
      for (let x = a; x <= z; x++) {
        ref = Math.min(ref, Lv(x));
        const q = peerAt.get(bars[x].t);
        if (q) pref = Math.min(pref, d === 1 ? q.l : -q.h);
      }
      let plow = Infinity;
      for (let x = z + 1; x <= j; x++) {
        const q = peerAt.get(bars[x].t);
        if (q) plow = Math.min(plow, d === 1 ? q.l : -q.h);
      }
      if (!Number.isFinite(pref) || !Number.isFinite(plow)) return undefined;
      return Lv(j) < ref !== plow < pref;
    };
    for (let i = iS; i <= D.i1; i++) {
      const m = mins[i];
      // ── Manage an open trade (bars after the entry bar; a stop and a target on one bar = the stop) ──
      if (open && i > open.t.i) {
        const o = open;
        if (Lv(i) <= o.stopV) closeTrade(i, Math.min(O(i), o.stopV), o.t.beMoved ? 'be' : 'loss');
        else if (Hv(i) >= o.targetV) closeTrade(i, o.targetV, 'win');
        else {
          if (p.beOnInternal && !o.t.beMoved && Hv(i) > o.ihigh) {
            o.t.beMoved = true;
            o.stopV = o.entryV;
            o.t.stop = o.t.entry;
          }
          // Flat at the flat time, or at the day's last bar once the next day has started (not on the live bar).
          if (m >= p.flatMin || (i === D.i1 && i < n - 1)) closeTrade(i, Cv(i), 'flat');
        }
      }
      if (open) continue;
      if (done || trades >= p.maxTrades) continue;
      if (m >= p.amEnd) {
        if (!stage.startsWith('Session')) stage = `Session over (${fmtMin(p.amEnd)})${trades ? '' : ' · no entry'}`;
        continue;
      }
      // ── Entry on the touch of the armed FVG (state from bars before i) ──
      if (arm && arm.iArm < i) {
        const a = arm;
        const eq = low + 0.5 * (hiSince - low);
        const timeDisc = p.timeDiscount && opensV.length > 0 && opensV.every((o) => o.i < i && a.top < o.v);
        let px: number | undefined;
        let disc: 'price' | 'time' = 'price';
        if (a.top <= eq) px = a.top;
        else if (timeDisc) {
          px = a.top;
          disc = 'time';
        } else if (eq > a.bot) px = eq;
        if (px !== undefined && Lv(i) <= px) {
          const fill = Math.min(O(i), px);
          if (fill < a.bot) {
            stage = 'Opened through the first FVG · leg void';
            resetLeg();
          } else {
            const stopV = (p.stopMode === 'manip' ? low : a.bot) - p.stopBufAtr * atr[i - 1];
            let targetV = dolV;
            let tLabel = best.label;
            if (p.targetMode === 'fvg')
              for (const f of fvgs) {
                if (f.iKnown >= i) break;
                if (f.iTouch < i || f.dir * d !== -1) continue;
                const near = d === 1 ? f.bot : -f.top;
                if (near > fill && near < targetV) {
                  targetV = near;
                  tLabel = `${tfName(f.tf)} FVG`;
                }
              }
            const risk = fill - stopV;
            const rr = (targetV - fill) / risk;
            if (!(risk > 0) || targetV <= fill) {
              stage = 'DOL already reached';
              done = true;
            } else if (rr < p.minRR) {
              D.notes.push(`${fmtMin(m)} skipped: R:R 1:${rr.toFixed(1)} < 1:${p.minRR}`);
              stage = `First FVG touched but R:R 1:${rr.toFixed(1)} < 1:${p.minRR} · waiting`;
              resetLeg();
            } else if (p.smt === 'require' && smt !== true) {
              D.notes.push(`${fmtMin(m)} skipped: ${smt === undefined ? 'no peer data for SMT' : 'no SMT divergence'}`);
              stage = smt === undefined ? 'SMT required but no peer data' : 'Skipped: no SMT divergence';
              resetLeg();
            } else {
              const t: DolTrade = {
                day: D.day,
                dir: d,
                iManip: iLow,
                iInv,
                iArm: a.iArm,
                i,
                iExit: -1,
                entry: d * fill,
                stop: d * stopV,
                stop0: d * stopV,
                target: d * targetV,
                rr: Math.round(rr * 100) / 100,
                outcome: 'open',
                r: 0,
                beMoved: false,
                manip,
                smt,
                fvgTf: a.tf,
                fvgTop: d === 1 ? a.top : -a.bot,
                fvgBot: d === 1 ? a.bot : -a.top,
                rangeLo: d * low,
                rangeHi: d * hiSince,
                discount: disc,
                dol: tLabel,
              };
              open = { t, entryV: fill, stopV, targetV, ihigh: hiSince, risk };
              D.trades.push(t);
              res.trades.push(t);
              stage = `In trade ${d === 1 ? 'long' : 'short'} → ${tLabel}`;
              // The entry bar: only the stop can be judged (its high may have printed before the fill).
              if (Lv(i) <= stopV) closeTrade(i, stopV, 'loss');
              continue;
            }
          }
        }
      }
      if (Hv(i) >= dolV) {
        done = true;
        stage = `DOL ${best.label} reached without an entry`;
        continue;
      }
      // ── Update the leg with bar i ──
      if (arm && Cv(i) < arm.bot) {
        stage = 'First FVG disrespected · waiting for a new manipulation';
        resetLeg();
        legTop = Infinity;
        hiSince = Math.max(hiSince, Hv(i));
        continue;
      }
      if (Lv(i) < low) {
        low = Lv(i);
        iLow = i;
        hiSince = -Infinity;
        resetLeg();
        // The manipulation leg: from its highest high in the look-back down to the low; its lowest bearish FVG.
        let iTop = i;
        for (let x = Math.max(0, i - p.legLook); x <= i; x++) if (Hv(x) >= Hv(iTop)) iTop = x;
        legTop = Infinity;
        iLegTop = iTop;
        for (let x = iTop + 2; x <= i; x++) if (Hv(x) < Lv(x - 2)) legTop = Math.min(legTop, Lv(x - 2));
        stage = Number.isFinite(legTop) ? 'Manipulation leg · waiting for its FVG to invert (IFVG)' : 'New session extreme · no FVG on the leg yet';
        continue;
      }
      hiSince = Math.max(hiSince, Hv(i));
      if (iInv < 0 && Number.isFinite(legTop) && Cv(i) > legTop) {
        const tag = manipTag(iLow, iLegTop);
        const rng = Hv(iLow) - Lv(iLow);
        const wick = rng > 0 ? (Math.min(O(iLow), Cv(iLow)) - Lv(iLow)) / rng : 0;
        if (p.needManip && !tag) {
          stage = 'IFVG, but the extreme did not tap a key level / HTF FVG';
          legTop = Infinity;
        } else if (p.wickMin > 0 && wick < p.wickMin) {
          stage = `IFVG, but no manipulation wick (${Math.round(wick * 100)}% < ${Math.round(p.wickMin * 100)}%)`;
          legTop = Infinity;
        } else {
          iInv = i;
          manip = tag || 'session extreme';
          smt = smtAt(iLow);
          stage = `IFVG ✓ (${manip}) · waiting for the first FVG on the distribution leg`;
        }
      }
      if (iInv >= 0 && !arm) {
        // The first FVG presented after the manipulation extreme, on the highest entry timeframe that has one.
        for (const e of etfs) {
          let found: { top: number; bot: number } | undefined;
          for (let j = Math.max(2, firstAtOrAfter(e.C, iLow) + 2); j < e.C.length; j++) {
            const a = e.C[j - 2];
            const c = e.C[j];
            if (c.i1 > i) break;
            const aH = d === 1 ? a.h : -a.l;
            const cL = d === 1 ? c.l : -c.h;
            if (cL > aH) {
              found = { top: cL, bot: aH };
              break;
            }
          }
          if (found) {
            arm = { ...found, tf: e.min, iArm: i };
            stage = `First FVG (${tfName(e.min)}) ✓ · waiting for the retrace into discount`;
            break;
          }
        }
      }
    }
    if (open) {
      const o = open as { t: DolTrade; entryV: number; risk: number };
      o.t.r = Math.round(((Cv(D.i1) - o.entryV) / o.risk) * 1000) / 1000;
    }
    D.stage = stage;
    if (iLow >= 0 && Number.isFinite(low) && Number.isFinite(hiSince)) D.range = { from: d * low, to: d * hiSince, iFrom: iLow, dir: d };
  }
  res.days = days;
  const last = days[days.length - 1];
  res.stage = last.stage;
  res.now = pickAt(n - 1, days.length - 1);
  const tMin = bars[n - 1].t - p.fvgMaxAgeDays * DAYMS;
  res.fvgs = fvgs.filter((f) => f.t0 >= tMin);
  return res;
}

/** The correlated market for SMT: NQ ↔ ES (MNQ ↔ MES), NAS100 ↔ US500, BTC ↔ ETH; undefined when there is no pair. */
export function dolPeerSymbol(symbol: string): string | undefined {
  const s = symbol.toUpperCase();
  const swaps: Array<[RegExp, string]> = [
    [/(^|[^A-Z])(M?)NQ/, '$1$2ES'],
    [/(^|[^A-Z])(M?)ES/, '$1$2NQ'],
    [/NAS100|US100|USTEC/, 'US500'],
    [/US500|SPX500/, 'US100'],
    [/BTC/, 'ETH'],
    [/ETH/, 'BTC'],
  ];
  for (const [re, to] of swaps) if (re.test(s)) return s.replace(re, to);
  return undefined;
}
