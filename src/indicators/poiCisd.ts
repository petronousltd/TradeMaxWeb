/**
 * Top-down POI → mitigation → sweep → CISD (structure on 4H / 1D, mitigation on 1H, entry on the chart's candles).
 * Pure and DOM-free; drawn by src/ui/poiCisdMount.ts, scanned by ./poiCisdScan.ts. Described for a bearish leg;
 * bullish is mirrored.
 *
 * 1. Structure timeframe (HTF, closed candles): fractal swings (htfPivot each side). A close below the last confirmed
 *    swing low is a break of structure (BOS) down and starts a leg (a later BOS either way replaces it).
 *    - Origin: the highest high between the broken swing low and the BOS candle (where the impulse started).
 *    - Draw on liquidity (DOL): the leg's low; it keeps extending while price falls before any POI is mitigated.
 *    - POIs (above the BOS close): the Extreme OB = the last up-close candle among the origin candle and the 5 before
 *      it, not before the broken swing (zone: its low → the origin high; none → no Extreme OB); the Reclaim block = the
 *      last up-close candle inside the leg whose low a later leg candle closed below (zone: its low → high), kept only
 *      below the Extreme OB; the FVG = the newest bearish fair value gap inside the leg (candle 1 low → candle 3 high).
 *      A POI price left and then traded back into before the BOS closed is already mitigated and dropped. With
 *      `premium` on, a POI must sit wholly above 50 % of the dealing range (origin high → the leg's low).
 * 2. Mitigation timeframe (MTF, e.g. 1H, closed candles from the BOS close): a candle trading into a POI and not closing
 *    above it mitigates it (the highest such POI). A close above a POI fails it (a POI further out stays valid; none
 *    left → invalid). The mitigation high = the highest high since, confirmed by mtfPivot later candles without a
 *    higher high (a close above the POI before that fails it and the leg waits again).
 * 3. Chart timeframe (LTF), from the mitigation high's confirmation:
 *    - The draw on liquidity is fixed from the mitigation on: price reaching it before the CISD (the CISD bar included)
 *      ends the leg (invalid); the bar that reaches it is recorded (dolHit).
 *    - Sweep: a bar trading above the mitigation high.
 *    - CISD (change in state of delivery): the high since the sweep is the point of total liquidity; a close below the
 *      open of the up-close run that delivered it is the CISD (within cisdBars of the sweep; the run's last candle lies
 *      between the bar before the sweep and the high; no up-close candle there → no CISD level yet). A close above the
 *      POI first fails it as above.
 *    - Entry: a sell limit at the bottom of the newest bearish FVG formed from the high to the CISD bar that price has
 *      not traded back into by the CISD close, else at the
 *      CISD level (at market when price is already beyond it). Stop: the high + slBufAtr × ATR 14 (LTF). Target: the
 *      DOL. Taken only with reward : risk ≥ minRR. The limit is cancelled when the DOL trades first or after entryBars.
 *    - A bar touching the stop and the target counts the stop; the target counts from the bar after the fill.
 * One trade per leg. Non-repainting: every step uses only candles closed at its time.
 */
import { tfBucketStart, tfNextStart } from '../core/timeframes';

export interface PcBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface PoiCisdParams {
  htfPivot: number;
  mtfPivot: number;
  /** MTF candles a leg waits for a mitigation. */
  maxWait: number;
  cisdBars: number;
  entryBars: number;
  slBufAtr: number;
  minRR: number;
  maxHold: number;
  /** Sell POIs only in premium / buy POIs only in discount (wholly beyond 50 % of the dealing range). */
  premium: boolean;
}

export const POI_CISD_DEFAULTS: PoiCisdParams = {
  htfPivot: 2,
  mtfPivot: 2,
  maxWait: 120,
  cisdBars: 96,
  entryBars: 48,
  slBufAtr: 0.1,
  minRR: 2,
  maxHold: 1000,
  premium: true,
};

export type PcPoiKind = 'extreme' | 'reclaim' | 'fvg';
/** Display name of a POI kind (short: the results table). */
export const poiName = (k: PcPoiKind, short = false): string =>
  k === 'extreme' ? (short ? 'Ext' : 'Extreme OB') : k === 'reclaim' ? (short ? 'Rec' : 'Reclaim block') : 'FVG';
export interface PcPoi {
  kind: PcPoiKind;
  top: number;
  bot: number;
  /** HTF candle start of the block. */
  t: number;
  /** Time a close through it failed it. */
  failT?: number;
}

export type PcState = 'wait-mitigation' | 'mitigated' | 'wait-sweep' | 'wait-cisd' | 'traded' | 'invalid' | 'expired' | 'replaced';

export type PcTradeStatus = 'pending' | 'open' | 'closed' | 'expired' | 'missed' | 'skipped';
export interface PcTrade {
  status: PcTradeStatus;
  skip?: string;
  entry: number;
  sl: number;
  tp: number;
  rr: number;
  /** Entry from the CISD FVG ('fvg'), the CISD level ('cisd') or at market ('market'). */
  from: 'fvg' | 'cisd' | 'market';
  fvg?: { top: number; bot: number };
  iArm: number;
  iFill?: number;
  iExit?: number;
  how?: 'tp' | 'sl' | 'timeout';
  r?: number;
}

export interface PcLeg {
  dir: 1 | -1;
  /** BOS: HTF candle start, close time, the broken level. */
  tBosCandle: number;
  tBos: number;
  bosLevel: number;
  /** LTF index of the bar that closed the BOS candle. */
  iBos: number;
  origin: { t: number; price: number };
  pois: PcPoi[];
  dol: number;
  dolT: number;
  state: PcState;
  note?: string;
  mit?: { kind: PcPoiKind; t: number };
  mh?: { price: number; t: number; tConf: number };
  sweep?: { i: number; t: number; price: number };
  /** Point of total liquidity (the high since the sweep). */
  potl?: { i: number; price: number };
  cisd?: { i: number; t: number; level: number; iRun: number };
  /** The first bar after the mitigation that reached the draw on liquidity. */
  dolHit?: { i: number; t: number };
  trade?: PcTrade;
  /** When the leg stopped (traded / replaced / invalid / expired). */
  tEnd?: number;
}

export interface PoiCisdResult {
  htf: number;
  mtf: number;
  legs: PcLeg[];
  /** The latest leg (the one the "now" panel describes). */
  current?: PcLeg;
  stats: { legs: number; mitigated: number; cisd: number; trades: number; wins: number; losses: number; winRate: number; totalR: number; avgR: number };
}

interface Agg {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  i0: number;
  i1: number;
}

/** Candles of `tf` built from the bars, each with its first / last bar index; the forming one is dropped. */
export function aggregate(bars: readonly PcBar[], tf: number): Agg[] {
  const out: Agg[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const t = tfBucketStart(b.t, tf);
    const g = out[out.length - 1];
    if (g && g.t === t) {
      g.h = Math.max(g.h, b.h);
      g.l = Math.min(g.l, b.l);
      g.c = b.c;
      g.i1 = i;
    } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, i0: i, i1: i });
  }
  if (bars.length > 1 && out.length) {
    const barMs = bars[bars.length - 1].t - bars[bars.length - 2].t;
    if (tfNextStart(out[out.length - 1].t, tf) > bars[bars.length - 1].t + barMs) out.pop();
  }
  return out;
}

function atrOf(b: readonly PcBar[], n = 14): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}

const pivHi = (b: readonly { h: number }[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].h >= b[i].h : b[j].h > b[i].h)) return false;
  return true;
};
const pivLo = (b: readonly { l: number }[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].l <= b[i].l : b[j].l < b[i].l)) return false;
  return true;
};

/** How many candles before the origin the Extreme OB may be. */
const EXT_BACK = 5;

/** HTF legs: every break of structure with its origin, POIs and initial draw on liquidity. */
export function htfLegs(H: readonly Agg[], tf: number, p: PoiCisdParams): Array<Omit<PcLeg, 'state'>> {
  const k = Math.max(1, Math.floor(p.htfPivot));
  const lows: Array<{ j: number; price: number; broken: boolean }> = [];
  const highs: Array<{ j: number; price: number; broken: boolean }> = [];
  const legs: Array<Omit<PcLeg, 'state'>> = [];
  const pd = p.premium !== false;
  const up = (c: Agg) => c.c > c.o;
  const dn = (c: Agg) => c.c < c.o;
  for (let j = 0; j < H.length; j++) {
    const c = H[j];
    for (const [list, d] of [
      [lows, -1],
      [highs, 1],
    ] as const) {
      const s = list[list.length - 1];
      if (!s || s.broken) continue;
      if (!(d === -1 ? c.c < s.price : c.c > s.price)) continue;
      s.broken = true;
      // Origin: the extreme between the broken swing and the BOS candle.
      let o = s.j;
      for (let x = s.j; x <= j; x++) if (d === -1 ? H[x].h > H[o].h : H[x].l < H[o].l) o = x;
      const originPrice = d === -1 ? H[o].h : H[o].l;
      const opp = (x: Agg) => (d === -1 ? up(x) : dn(x));
      let dol = d === -1 ? c.l : c.h;
      let dolJ = j;
      for (let x = o; x <= j; x++)
        if (d === -1 ? H[x].l < dol : H[x].h > dol) {
          dol = d === -1 ? H[x].l : H[x].h;
          dolJ = x;
        }
      // Premium (sells) / discount (buys): wholly beyond 50 % of the dealing range origin → the leg's extreme.
      const eq = (originPrice + dol) / 2;
      const inPd = (z: PcPoi) => !pd || (d === -1 ? z.bot >= eq : z.top <= eq);
      // Unmitigated at the BOS close: price never left the zone and then traded back into it.
      const fresh = (z: PcPoi, from: number, left0: boolean) => {
        let left = left0;
        for (let y = from; y <= j; y++) {
          if (d === -1 ? H[y].h < z.bot : H[y].l > z.top) left = true;
          else if (left) return false;
        }
        return true;
      };
      const pois: PcPoi[] = [];
      // Extreme OB: the last opposite-close candle among the origin and the EXT_BACK before it (not before the swing).
      let ob = -1;
      for (let x = o; x >= Math.max(0, s.j, o - EXT_BACK); x--)
        if (opp(H[x])) {
          ob = x;
          break;
        }
      let ext: PcPoi | undefined;
      if (ob >= 0) {
        const z: PcPoi = d === -1 ? { kind: 'extreme', top: originPrice, bot: H[ob].l, t: H[ob].t } : { kind: 'extreme', top: H[ob].h, bot: originPrice, t: H[ob].t };
        if (fresh(z, o + 1, false) && inPd(z)) ext = z;
      }
      if (ext) pois.push(ext);
      // Reclaim block: the last opposite-close candle inside the leg that a later leg candle closed through.
      for (let x = j - 1; x > o; x--) {
        if (!opp(H[x])) continue;
        let reclaimed = false;
        for (let y = x + 1; y <= j; y++) if (d === -1 ? H[y].c < H[x].l : H[y].c > H[x].h) reclaimed = true;
        if (!reclaimed) continue;
        const z: PcPoi = { kind: 'reclaim', top: H[x].h, bot: H[x].l, t: H[x].t };
        const clear = !ext || (d === -1 ? z.top < ext.bot : z.bot > ext.top);
        const beyondBos = d === -1 ? z.bot > c.c : z.top < c.c;
        if (clear && beyondBos && inPd(z) && fresh(z, x + 1, false)) pois.push(z);
        break;
      }
      // FVG: the newest unmitigated fair value gap of the leg (three candles from the origin to the BOS candle).
      for (let q = j; q >= o + 2; q--) {
        const z: PcPoi | undefined =
          d === -1 && H[q].h < H[q - 2].l
            ? { kind: 'fvg', top: H[q - 2].l, bot: H[q].h, t: H[q - 1].t }
            : d === 1 && H[q].l > H[q - 2].h
              ? { kind: 'fvg', top: H[q].l, bot: H[q - 2].h, t: H[q - 1].t }
              : undefined;
        if (z && fresh(z, q + 1, true) && inPd(z)) {
          pois.push(z);
          break;
        }
      }
      // Nearest the BOS close first.
      pois.sort((x, y) => (d === -1 ? x.bot - y.bot : y.top - x.top));
      legs.push({ dir: d, tBosCandle: c.t, tBos: tfNextStart(c.t, tf), bosLevel: s.price, iBos: c.i1, origin: { t: H[o].t, price: originPrice }, pois, dol, dolT: H[dolJ].t });
    }
    if (j - k >= 0) {
      if (pivHi(H, j - k, k)) highs.push({ j: j - k, price: H[j - k].h, broken: false });
      if (pivLo(H, j - k, k)) lows.push({ j: j - k, price: H[j - k].l, broken: false });
    }
  }
  return legs;
}

/**
 * `ltfStart`: bars before this index are older, coarser history (mitigation / structure timeframe candles, e.g. the
 * scanner's extra history): they build structure, mitigations and the draw on liquidity, but no sweep / CISD / trade.
 */
export function runPoiCisd(bars: readonly PcBar[], htf: number, mtf: number, params: Partial<PoiCisdParams> = {}, opts: { ltfStart?: number } = {}): PoiCisdResult {
  const p: PoiCisdParams = { ...POI_CISD_DEFAULTS, ...params };
  const n = bars.length;
  const i0 = Math.max(0, Math.min(n, Math.floor(opts.ltfStart ?? 0)));
  const H = aggregate(bars, htf);
  const M = aggregate(bars, mtf);
  const A = atrOf(bars.slice(i0));
  const legs: PcLeg[] = htfLegs(H, htf, p).map((x) =>
    x.pois.length
      ? { ...x, state: 'wait-mitigation' as PcState, pois: x.pois.map((z) => ({ ...z })) }
      : { ...x, state: 'invalid' as PcState, note: 'no valid POI', tEnd: x.tBos, pois: [] },
  );
  // The MTF candle (and its index) closing at LTF index i.
  const mAt = new Map<number, number>();
  M.forEach((m, q) => mAt.set(m.i1, q));
  const legAt = new Map<number, PcLeg[]>();
  for (const L of legs) legAt.set(L.iBos, [...(legAt.get(L.iBos) ?? []), L]);

  let cur: PcLeg | undefined;
  let waitQ = 0;
  let mhQ = 0;
  const trades: Array<{ leg: PcLeg; t: PcTrade }> = [];
  const terminal = (s: PcState) => s === 'traded' || s === 'invalid' || s === 'expired' || s === 'replaced';
  const mitPoi = (L: PcLeg) => L.pois.find((z) => z.kind === L.mit?.kind);
  /** Mitigated legs (→ the bar index of the mitigation) watched for price reaching their draw on liquidity. */
  const watch = new Map<PcLeg, number>();
  /** The mitigated POI failed at time t: wait for a POI further out, or give up. */
  const failMit = (L: PcLeg, t: number) => {
    const z = mitPoi(L);
    watch.delete(L);
    if (z) z.failT = t;
    L.mit = undefined;
    L.mh = undefined;
    L.sweep = undefined;
    L.potl = undefined;
    if (L.pois.some((x) => x.failT === undefined)) L.state = 'wait-mitigation';
    else {
      L.state = 'invalid';
      L.note = 'every POI closed through';
      L.tEnd = t;
    }
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const ltf = i >= i0;
    const a = ltf && A[i - i0] > 0 ? A[i - i0] : b.h - b.l;

    // The draw on liquidity reached after the mitigation: recorded; before the CISD it ends the leg.
    for (const [W, mi] of watch) {
      if (W.state === 'replaced' || W.state === 'invalid' || W.state === 'expired') {
        watch.delete(W);
        continue;
      }
      if (i <= mi || !(W.dir === -1 ? b.l <= W.dol : b.h >= W.dol)) continue;
      W.dolHit = { i, t: b.t };
      watch.delete(W);
      if (W.state !== 'traded') {
        W.state = 'invalid';
        W.note = 'draw on liquidity reached before the CISD';
        W.tEnd = b.t;
      }
    }

    // Manage armed / open trades.
    for (const x of trades) {
      const t = x.t;
      const d = x.leg.dir;
      if (i <= t.iArm) continue;
      if (t.status === 'pending') {
        if (d === -1 ? b.h >= t.entry : b.l <= t.entry) {
          t.status = 'open';
          t.iFill = i;
          if (d === -1 ? b.h >= t.sl : b.l <= t.sl) {
            t.status = 'closed';
            t.iExit = i;
            t.how = 'sl';
            t.r = -1;
          }
        } else if (d === -1 ? b.l <= t.tp : b.h >= t.tp) t.status = 'missed';
        else if (i - t.iArm >= p.entryBars) t.status = 'expired';
      } else if (t.status === 'open' && t.iFill !== undefined && i > t.iFill) {
        if (d === -1 ? b.h >= t.sl : b.l <= t.sl) {
          t.status = 'closed';
          t.iExit = i;
          t.how = 'sl';
          t.r = -1;
        } else if (d === -1 ? b.l <= t.tp : b.h >= t.tp) {
          t.status = 'closed';
          t.iExit = i;
          t.how = 'tp';
          t.r = t.rr;
        } else if (i - t.iFill >= p.maxHold) {
          t.status = 'closed';
          t.iExit = i;
          t.how = 'timeout';
          t.r = ((b.c - t.entry) * d) / ((t.entry - t.sl) * d);
        }
      }
    }

    // LTF: sweep of the mitigation high, then the CISD.
    const L = cur;
    if (ltf && L && (L.state === 'wait-sweep' || L.state === 'wait-cisd')) {
      const d = L.dir;
      const z = mitPoi(L)!;
      if (d === -1 ? b.c > z.top : b.c < z.bot) failMit(L, b.t);
      else if (L.state === 'wait-sweep') {
        if (L.mh && b.t >= L.mh.tConf && (d === -1 ? b.h > L.mh.price : b.l < L.mh.price)) {
          L.sweep = { i, t: b.t, price: d === -1 ? b.h : b.l };
          L.potl = { i, price: d === -1 ? b.h : b.l };
          L.state = 'wait-cisd';
        }
      } else if (L.sweep && L.potl) {
        if (d === -1 ? b.h > L.potl.price : b.l < L.potl.price) L.potl = { i, price: d === -1 ? b.h : b.l };
        // The run of opposite-close candles that delivered the point of total liquidity.
        const opp = (x: PcBar) => (d === -1 ? x.c > x.o : x.c < x.o);
        // Its last candle lies between the bar before the sweep and the point of total liquidity.
        const kLo = Math.max(0, L.sweep.i - 1);
        let k = L.potl.i;
        while (k > kLo && !opp(bars[k])) k--;
        const hasRun = opp(bars[k]);
        if (hasRun) while (k - 1 >= 0 && opp(bars[k - 1])) k--;
        const level = bars[k].o;
        if (hasRun && i > L.potl.i && (d === -1 ? b.c < level : b.c > level)) {
          L.cisd = { i, t: b.t, level, iRun: k };
          // Entry: the newest FVG of the CISD move price has not traded back into, else the CISD level (at market if
          // price is already beyond it).
          let fvg: { top: number; bot: number } | undefined;
          for (let q = i; q >= Math.max(L.potl.i + 2, 2) && !fvg; q--) {
            const g =
              d === -1 && bars[q].h < bars[q - 2].l
                ? { top: bars[q - 2].l, bot: bars[q].h }
                : d === 1 && bars[q].l > bars[q - 2].h
                  ? { top: bars[q].l, bot: bars[q - 2].h }
                  : undefined;
            if (!g) continue;
            let filled = false;
            for (let y = q + 1; y <= i && !filled; y++) if (d === -1 ? bars[y].h >= g.bot : bars[y].l <= g.top) filled = true;
            if (!filled) fvg = g;
          }
          let entry = fvg ? (d === -1 ? fvg.bot : fvg.top) : level;
          let from: PcTrade['from'] = fvg ? 'fvg' : 'cisd';
          if ((entry - b.c) * d >= 0) {
            entry = b.c;
            from = 'market';
          }
          const sl = L.potl.price - d * p.slBufAtr * a;
          const tp = L.dol;
          const risk = (entry - sl) * d;
          const rr = risk > 0 ? ((tp - entry) * d) / risk : 0;
          const t: PcTrade = { status: 'pending', entry, sl, tp, rr, from, ...(fvg ? { fvg } : {}), iArm: i };
          if (!(risk > 0) || (tp - entry) * d <= 0) {
            t.status = 'skipped';
            t.skip = 'price already at the draw on liquidity';
          } else if (rr < p.minRR) {
            t.status = 'skipped';
            t.skip = `reward : risk ${rr.toFixed(2)} < ${p.minRR}`;
          } else if (from === 'market') {
            t.status = 'open';
            t.iFill = i;
          }
          L.trade = t;
          L.state = 'traded';
          L.tEnd = b.t;
          if (t.status !== 'skipped') trades.push({ leg: L, t });
        } else if (i - L.sweep.i >= p.cisdBars) {
          L.state = 'expired';
          L.note = 'no CISD after the sweep';
          L.tEnd = b.t;
        }
      }
    }

    // MTF candle closing on this bar: mitigation and the mitigation high.
    const q = mAt.get(i);
    const m = q !== undefined ? M[q] : undefined;
    if (m && q !== undefined && cur && m.t >= cur.tBos && (cur.state === 'wait-mitigation' || cur.state === 'mitigated')) {
      const C = cur;
      const d = C.dir;
      if (C.state === 'wait-mitigation') {
        for (const z of C.pois) if (z.failT === undefined && (d === -1 ? m.c > z.top : m.c < z.bot)) z.failT = m.t;
        const touched = C.pois.filter((z) => z.failT === undefined && (d === -1 ? m.h >= z.bot : m.l <= z.top));
        if (!C.pois.some((z) => z.failT === undefined)) {
          C.state = 'invalid';
          C.note = 'every POI closed through';
          C.tEnd = m.t;
        } else if (touched.length) {
          // The POI furthest into the pullback.
          const z = touched.reduce((x, y) => ((y.top - x.top) * -d > 0 ? y : x));
          C.mit = { kind: z.kind, t: m.t };
          C.mh = { price: d === -1 ? m.h : m.l, t: m.t, tConf: Infinity };
          mhQ = q;
          C.state = 'mitigated';
          watch.set(C, i);
        } else {
          if (d === -1 ? m.l < C.dol : m.h > C.dol) {
            C.dol = d === -1 ? m.l : m.h;
            C.dolT = m.t;
          }
          if (q - waitQ >= p.maxWait) {
            C.state = 'expired';
            C.note = 'no mitigation';
            C.tEnd = m.t;
          }
        }
      } else if (C.state === 'mitigated' && C.mh) {
        const z = mitPoi(C)!;
        if (d === -1 ? m.c > z.top : m.c < z.bot) failMit(C, m.t);
        else if (d === -1 ? m.h > C.mh.price : m.l < C.mh.price) {
          C.mh = { price: d === -1 ? m.h : m.l, t: m.t, tConf: Infinity };
          mhQ = q;
        } else if (q - mhQ >= Math.max(1, p.mtfPivot)) {
          C.mh.tConf = tfNextStart(m.t, mtf);
          C.state = 'wait-sweep';
        }
      }
    }

    // A new HTF leg starts once its BOS candle has closed (after this bar's own processing).
    for (const nl of legAt.get(i) ?? []) {
      if (cur && !terminal(cur.state)) {
        cur.state = 'replaced';
        cur.note = 'a new break of structure';
        cur.tEnd = nl.tBos;
      }
      cur = nl;
      waitQ = M.findIndex((x) => x.t >= nl.tBos);
      if (waitQ < 0) waitQ = M.length;
    }
  }

  const closed = trades.filter((x) => x.t.status === 'closed' && x.t.r !== undefined);
  const wins = closed.filter((x) => (x.t.r ?? 0) > 0).length;
  const losses = closed.filter((x) => (x.t.r ?? 0) < 0).length;
  const totalR = closed.reduce((s, x) => s + (x.t.r ?? 0), 0);
  return {
    htf,
    mtf,
    legs,
    current: legs[legs.length - 1],
    stats: {
      legs: legs.length,
      mitigated: legs.filter((L) => L.mit || L.cisd || L.trade).length,
      cisd: legs.filter((L) => L.cisd).length,
      trades: closed.length,
      wins,
      losses,
      winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0,
      totalR,
      avgR: closed.length ? totalR / closed.length : 0,
    },
  };
}

/** Where a leg stands, for the scanner: a short stage name and how actionable it is (higher = more). */
export function poiCisdStage(L: PcLeg | undefined): { stage: string; rank: number } {
  if (!L) return { stage: 'No structure break', rank: 0 };
  const t = L.trade;
  if (t?.status === 'open') return { stage: 'In trade', rank: 7 };
  if (t?.status === 'pending') return { stage: 'Limit waiting', rank: 6 };
  if (L.state === 'wait-cisd') return { stage: 'Swept · waiting for CISD', rank: 5 };
  if (L.state === 'wait-sweep') return { stage: 'Waiting for the sweep', rank: 4 };
  if (L.state === 'mitigated') return { stage: 'POI mitigated', rank: 3 };
  if (L.state === 'wait-mitigation') return { stage: 'Waiting for the POI', rank: 2 };
  if (t?.status === 'closed') return { stage: t.how === 'tp' ? 'TP hit' : t.how === 'sl' ? 'SL hit' : 'Closed', rank: 1 };
  return { stage: t?.status === 'skipped' ? `No trade (${t.skip})` : `Leg ${L.state}`, rank: 0 };
}

/** The checklist of a leg, top-down, for the "now" panel: [text, done]. */
export function poiCisdChecklist(L: PcLeg, fmtP: (x: number) => string, fmtT: (ts: number) => string, tfH: string, tfM: string): Array<[string, boolean]> {
  const bear = L.dir === -1;
  const out: Array<[string, boolean]> = [];
  out.push([`${tfH} ${bear ? 'bearish' : 'bullish'}: BOS ${fmtP(L.bosLevel)} at ${fmtT(L.tBos)}`, true]);
  out.push([`Draw on liquidity ${fmtP(L.dol)} (${bear ? 'low' : 'high'})`, true]);
  out.push([L.pois.length ? `POI: ${L.pois.map((z) => `${poiName(z.kind)} ${fmtP(z.bot)}–${fmtP(z.top)}${z.failT !== undefined ? ' ✗' : ''}`).join(' · ')}` : 'POI: none valid', L.pois.length > 0]);
  out.push([L.mit ? `${tfM}: ${poiName(L.mit.kind)} mitigated ${fmtT(L.mit.t)}` : `${tfM}: waiting for a POI mitigation`, !!L.mit || !!L.cisd]);
  const conf = !!L.mh && L.mh.tConf !== Infinity;
  out.push([L.mh ? `Mitigation ${bear ? 'high' : 'low'} ${fmtP(L.mh.price)}${conf ? ' confirmed' : ' forming'}` : `Mitigation ${bear ? 'high' : 'low'}`, conf || !!L.cisd]);
  out.push([L.sweep ? `Swept ${fmtP(L.sweep.price)} at ${fmtT(L.sweep.t)}` : `Sweep of the mitigation ${bear ? 'high' : 'low'}`, !!L.sweep]);
  out.push([L.cisd ? `CISD: close ${bear ? 'below' : 'above'} ${fmtP(L.cisd.level)} at ${fmtT(L.cisd.t)}` : 'Change in state of delivery', !!L.cisd]);
  if (L.trade) {
    const t = L.trade;
    const res =
      t.status === 'closed'
        ? ` → ${t.how === 'tp' ? 'TP' : t.how === 'sl' ? 'SL' : 'time'}${t.r !== undefined ? ` ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R` : ''}`
        : t.status === 'open'
          ? ' · open'
          : t.status === 'pending'
            ? ' · waiting for the fill'
            : ` · ${t.status}`;
    out.push([
      t.status === 'skipped' ? `No trade: ${t.skip}` : `${bear ? 'Sell' : 'Buy'} ${t.from === 'market' ? 'at market' : 'limit'} ${fmtP(t.entry)} · SL ${fmtP(t.sl)} · TP ${fmtP(t.tp)} · ${t.rr.toFixed(1)}R${res}`,
      t.status !== 'skipped',
    ]);
  }
  if (L.state === 'invalid' || L.state === 'expired' || L.state === 'replaced') out.push([`Leg ${L.state}${L.note ? `: ${L.note}` : ''}`, false]);
  return out;
}

export type PoiCisdAlert = 'PC_LEG' | 'PC_MITIGATED' | 'PC_SWEEP' | 'PC_CISD' | 'PC_FILLED' | 'PC_TP' | 'PC_SL';

/** Webhook / MT5 JSON payload (signals only). */
export function poiCisdAlertJson(ev: PoiCisdAlert, L: PcLeg, symbol: string, tf: string, ts: number): string {
  return JSON.stringify({
    event: ev,
    symbol,
    tf,
    time: new Date(ts).toISOString(),
    side: L.dir === 1 ? 'buy' : 'sell',
    dol: L.dol,
    pois: L.pois.map((z) => ({ kind: z.kind, top: z.top, bot: z.bot })),
    ...(L.mit ? { mitigated: L.mit.kind } : {}),
    ...(L.trade && L.trade.status !== 'skipped' ? { entry: L.trade.entry, sl: L.trade.sl, tp: L.trade.tp, rr: L.trade.rr } : {}),
    ...(L.trade?.r !== undefined ? { r: L.trade.r } : {}),
  });
}
