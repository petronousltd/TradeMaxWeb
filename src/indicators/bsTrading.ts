/**
 * "BS Trading — Buying and Selling — No Bull" (Kenneth Lee, after Sam Seiden / OTA supply & demand) on closed bars.
 *  Zones (p13–14, 25–28): a base (sideways, small bodies) then a leg-out of same-colour candles moving away:
 *    Rise-Base-Drop / Drop-Base-Drop = SUPPLY (DBD = swap / breakout), Drop-Base-Rise / Rise-Base-Rise = DEMAND.
 *    Proximal line (entry) = the base bodies' edge toward price; distal line = the base's far wick; stop a few pips
 *    beyond the distal (p14, p32).
 *  Qualifying: the leg-out travels ≥ 2 × the zone width before price returns (p21, p32); a quick ~100 % retrace =
 *  weak (p16); the FIRST return is the trade (p15); a close through the zone kills it (p20).
 *  Grading — Seiden's odds enhancers (p33–35), max 10: strength of the move 2 · reward / risk to the nearest opposing
 *  zone 2 · big picture (higher-timeframe trend) 2 · tests (1st return 2, 2nd 1) 2 · time at the level 1 · arrival 1.
 *  Entry (p34): 9–10 = limit order at the proximal line; 7–8 = confirmation (a candle that touched the zone closes
 *  back out in the trade direction); < 7 = no trade. Targets (p24, 30, 32): zone to zone — T1 = the nearest opposing
 *  zone, needs ≥ 3 R; with the trend half off at T1 (stop to breakeven) and the rest to the next opposing zone.
 *  Numbers the book leaves open are [defaults] in BS_DEFAULTS (Indicators → Settings). Nothing is traded.
 */

export interface BsBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface BsParams {
  atrLen: number;
  /** Base: 1 … baseMax candles, each body ≤ baseBodyPct of its range, the whole base ≤ baseRangeAtr ATR tall. */
  baseMax: number;
  baseBodyPct: number;
  baseRangeAtr: number;
  /** Leg-out: the first candle's body ≥ legBodyAtr ATR, or the move ≥ legMoveAtr ATR within 3 candles. */
  legBodyAtr: number;
  legMoveAtr: number;
  /** The leg-out must travel ≥ departMult × the zone width (p21, p32). */
  departMult: number;
  /** A return within failBars of the leg-out's extreme = a failed (weak) zone (p16). */
  failBars: number;
  /** Stop buffer beyond the distal line, in ATR (the book: "a few pips"). */
  stopAtr: number;
  /** Trade from this score (confirmation) / limit order from this score (p34). */
  minScore: number;
  limitScore: number;
  /** T1 (nearest opposing zone) must be ≥ minT1R × risk away (p32). */
  minT1R: number;
  /** Chart bars per higher-timeframe bar for the big-picture trend. */
  htfMult: number;
  /** Keep this many most recent zones. */
  maxZones: number;
  maxHold: number;
}
export const BS_DEFAULTS: BsParams = {
  atrLen: 14,
  baseMax: 6,
  baseBodyPct: 50,
  baseRangeAtr: 1.5,
  legBodyAtr: 1.5,
  legMoveAtr: 2,
  departMult: 2,
  failBars: 3,
  stopAtr: 0.1,
  minScore: 7,
  limitScore: 9,
  minT1R: 3,
  htfMult: 6,
  maxZones: 40,
  maxHold: 200,
};

export type BsType = 'RBD' | 'DBR' | 'RBR' | 'DBD';
export interface BsScore {
  strength: number;
  rr: number;
  bigPicture: number;
  tests: number;
  time: number;
  arrival: number;
  total: number;
}
export interface BsZone {
  id: number;
  type: BsType;
  /** 1 = demand (buy), −1 = supply (sell). */
  side: 1 | -1;
  baseStart: number;
  baseEnd: number;
  /** The leg-out's extreme bar before the first return. */
  legEnd: number;
  /** Bar where the leg-out had gone far enough for this to be a zone (what later trades may know of it). */
  known: number;
  /** Bar of the first return to the proximal line. */
  back?: number;
  proximal: number;
  distal: number;
  stop: number;
  /** Leg-out distance ÷ zone width. */
  departure: number;
  /** Number of returns into the proximal line so far. */
  tests: number;
  fresh: boolean;
  /** Bar where a close went through the distal line (dead). */
  deadAt?: number;
  failed: boolean;
  score?: BsScore;
  /** limit (9–10), confirm (7–8) or none — from the score at the first return. */
  entryMode: 'limit' | 'confirm' | 'none';
}
export interface BsTrade {
  zone: number;
  side: 1 | -1;
  mode: 'limit' | 'confirm';
  i: number;
  entry: number;
  stop: number;
  t1: number;
  t2: number;
  withTrend: boolean;
  score: number;
  outcome?: { exitI: number; how: 't1' | 't2' | 'stop' | 'be' | 'time'; r: number };
}
export interface BsResult {
  atr: number[];
  zones: BsZone[];
  trades: BsTrade[];
  /** Higher-timeframe trend per bar: 1 up, −1 down, 0 none. */
  htf: number[];
}

function atrOf(b: readonly BsBar[], n: number): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let a = NaN, sum = 0;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    if (i <= n) {
      sum += tr;
      if (i === n) a = sum / n;
    } else a = (a * (n - 1) + tr) / n;
    if (i >= n) out[i] = a;
  }
  return out;
}

/** Higher-timeframe trend: HTF closes vs their 20-bar SMA and its slope. */
function htfTrend(b: readonly BsBar[], mult: number): number[] {
  const out = new Array<number>(b.length).fill(0);
  if (!(mult > 1)) return out;
  const cl: number[] = [], end: number[] = [];
  for (let i = mult - 1; i < b.length; i += mult) {
    cl.push(b[i].c);
    end.push(i);
  }
  const sma = cl.map((_, k) => (k >= 19 ? cl.slice(k - 19, k + 1).reduce((a, x) => a + x, 0) / 20 : NaN));
  let k = -1;
  for (let i = 0; i < b.length; i++) {
    while (k + 1 < end.length && end[k + 1] <= i) k++;
    if (k < 21 || !Number.isFinite(sma[k - 2])) continue;
    const up = cl[k] > sma[k] && sma[k] > sma[k - 2];
    const dn = cl[k] < sma[k] && sma[k] < sma[k - 2];
    out[i] = up ? 1 : dn ? -1 : 0;
  }
  return out;
}

const body = (x: BsBar) => Math.abs(x.c - x.o);
const colour = (x: BsBar) => (x.c > x.o ? 1 : x.c < x.o ? -1 : 0);

export function runBsTrading(bars: readonly BsBar[], params: Partial<BsParams> = {}): BsResult {
  const P: BsParams = { ...BS_DEFAULTS, ...params };
  const n = bars.length;
  const atr = atrOf(bars, P.atrLen);
  const htf = htfTrend(bars, P.htfMult);
  const zones: BsZone[] = [];
  const trades: BsTrade[] = [];
  let id = 0;
  let lastLeg = -1;

  // ── 1. Zones: a base then a leg-out that travels ≥ departMult × the zone width ──
  for (let j = P.atrLen + 2; j < n; j++) {
    const a = atr[j];
    if (!(a > 0) || j <= lastLeg) continue;
    const x = bars[j];
    const d = colour(x);
    if (!d) continue;
    // Leg-out: a big body, or a same-colour push of ≥ legMoveAtr within 3 candles.
    let legEnd = j;
    let ok = body(x) >= P.legBodyAtr * a;
    if (!ok) {
      for (let k = j + 1; k < Math.min(n, j + 3); k++) {
        if (colour(bars[k]) !== d) break;
        legEnd = k;
        if ((bars[k].c - x.o) * d >= P.legMoveAtr * a) {
          ok = true;
          break;
        }
      }
    }
    if (!ok) continue;
    // Base: up to baseMax small candles right before the leg-out (a tight cluster also counts).
    let bs = j;
    for (let k = j - 1; k >= Math.max(1, j - P.baseMax); k--) {
      const y = bars[k];
      const r = y.h - y.l;
      const small = r > 0 ? (body(y) / r) * 100 <= P.baseBodyPct : true;
      let lo = Infinity, hi = -Infinity;
      for (let q = k; q < j; q++) {
        lo = Math.min(lo, bars[q].l);
        hi = Math.max(hi, bars[q].h);
      }
      // A base candle has a small body, and the whole base stays tight (sideways).
      if (!small || hi - lo > P.baseRangeAtr * a) break;
      bs = k;
    }
    if (bs === j) continue;
    const be = j - 1;
    let baseHi = -Infinity, baseLo = Infinity, bodyHi = -Infinity, bodyLo = Infinity;
    for (let q = bs; q <= be; q++) {
      baseHi = Math.max(baseHi, bars[q].h);
      baseLo = Math.min(baseLo, bars[q].l);
      bodyHi = Math.max(bodyHi, bars[q].o, bars[q].c);
      bodyLo = Math.min(bodyLo, bars[q].o, bars[q].c);
    }
    // The leg-out closes beyond the base's opposite extreme.
    if (!((bars[legEnd].c - (d === 1 ? baseHi : baseLo)) * d > 0)) continue;
    const proximal = d === 1 ? bodyHi : bodyLo;
    const distal = d === 1 ? baseLo : baseHi;
    const width = Math.max(Math.abs(proximal - distal), 0.05 * a);
    // Leg-in: the move into the base (Rise or Drop).
    const legIn = bars[Math.max(0, bs - 1)].c - bars[Math.max(0, bs - 5)].c >= 0 ? 1 : -1;
    const type: BsType = d === 1 ? (legIn === 1 ? 'RBR' : 'DBR') : legIn === 1 ? 'RBD' : 'DBD';
    // Departure: the leg-out's farthest point before price comes back to the proximal line.
    let ext = d === 1 ? -Infinity : Infinity, extI = legEnd, back = -1, known = -1;
    for (let k = j; k < n; k++) {
      const z = bars[k];
      if (k > legEnd && (d === 1 ? z.l <= proximal : z.h >= proximal)) {
        back = k;
        break;
      }
      if (d === 1 ? z.h > ext : z.l < ext) {
        ext = d === 1 ? z.h : z.l;
        extI = k;
      }
      if (known < 0 && k >= legEnd && ((ext - proximal) * d) / width >= P.departMult) known = k;
    }
    const departure = ((ext - proximal) * d) / width;
    if (departure < P.departMult) continue;
    zones.push({
      id: id++,
      type,
      side: d,
      baseStart: bs,
      baseEnd: be,
      legEnd: extI,
      known: known < 0 ? extI : known,
      ...(back >= 0 ? { back } : {}),
      proximal,
      distal,
      stop: distal - d * P.stopAtr * a,
      departure,
      tests: 0,
      fresh: true,
      failed: back >= 0 && back - extI <= P.failBars,
      entryMode: 'none',
    });
    lastLeg = legEnd;
  }

  // ── 2. Life of each zone: tests, death, the first-return score and the trade ──
  const alive = (z: BsZone, i: number) => z.deadAt === undefined || z.deadAt > i;
  /** The nearest opposing zone's proximal line beyond `from` in the trade direction, formed and alive at bar i. */
  const opposing = (side: 1 | -1, from: number, i: number, skip = 0) => {
    const ps = zones
      .filter((o) => o.side === -side && o.known < i && alive(o, i) && !(o.failed && o.back !== undefined && o.back <= i) && (o.proximal - from) * side > 0)
      .map((o) => o.proximal)
      .sort((p, q) => (p - q) * side);
    return ps[skip];
  };
  for (const z of zones) {
    const d = z.side;
    const width = Math.max(Math.abs(z.proximal - z.distal), 1e-12);
    let inside = false;
    for (let i = z.legEnd + 1; i < n; i++) {
      const b = bars[i];
      const touch = d === 1 ? b.l <= z.proximal : b.h >= z.proximal;
      if (touch && !inside) {
        z.tests++;
        inside = true;
        if (z.tests === 1) {
          // The odds enhancers at the first return.
          const risk = Math.abs(z.proximal - z.stop) || 1e-12;
          const t1 = opposing(d, z.proximal, i);
          const rrT1 = t1 !== undefined ? Math.abs(t1 - z.proximal) / risk : Infinity;
          let reach = Infinity;
          for (let k = z.baseEnd + 1; k <= z.legEnd; k++)
            if ((((d === 1 ? bars[k].h : bars[k].l) - z.proximal) * d) / width >= P.departMult) {
              reach = k - z.baseEnd;
              break;
            }
          const legBars = bars.slice(z.baseEnd + 1, z.legEnd + 1);
          const sameShare = legBars.length ? legBars.filter((y) => colour(y) === d).length / legBars.length : 0;
          const strength = reach <= 2 ? 2 : reach <= 5 && sameShare >= 0.8 ? 1 : 0;
          const rr = rrT1 >= 3 ? 2 : rrT1 >= 2 ? 1 : 0;
          const bigPicture = htf[i] === d ? 2 : htf[i] === 0 ? 1 : 0;
          const time = z.baseEnd - z.baseStart + 1 <= 3 ? 1 : 0;
          const near = zones.some((o) => o.side === -d && o.legEnd > z.legEnd && o.known < i && Math.abs(o.proximal - z.proximal) <= width);
          const arrival = near ? 0 : 1;
          const total = strength + rr + bigPicture + 2 + time + arrival;
          z.score = { strength, rr, bigPicture, tests: 2, time, arrival, total };
          z.entryMode = z.failed ? 'none' : total >= P.limitScore ? 'limit' : total >= P.minScore ? 'confirm' : 'none';
          // The trade — fresh zones only, T1 ≥ minT1R R.
          if (z.entryMode !== 'none' && rrT1 >= P.minT1R) {
            let ei = -1, entry = NaN;
            if (z.entryMode === 'limit') {
              ei = i;
              entry = d === 1 ? Math.min(b.o, z.proximal) : Math.max(b.o, z.proximal);
            } else {
              for (let k = i; k < Math.min(n, i + 10); k++) {
                const y = bars[k];
                if ((y.c - z.distal) * d <= 0) break;
                if ((y.c - z.proximal) * d > 0 && colour(y) === d) {
                  ei = k;
                  entry = y.c;
                  break;
                }
              }
            }
            if (ei >= 0) {
              const r0 = Math.abs(entry - z.stop);
              const t1p = t1 ?? entry + d * P.minT1R * r0;
              const t2p = opposing(d, z.proximal, i, 1) ?? t1p + d * Math.abs(t1p - entry);
              trades.push({ zone: z.id, side: d, mode: z.entryMode, i: ei, entry, stop: z.stop, t1: t1p, t2: t2p, withTrend: htf[i] === d, score: total });
            }
          }
        } else if (z.score) {
          // Later tests: the tests enhancer drops (2nd = 1, 3rd+ = 0).
          const tests = z.tests === 2 ? 1 : 0;
          z.score = { ...z.score, tests, total: z.score.total - z.score.tests + tests };
        }
        z.fresh = false;
      } else if (!touch) inside = false;
      if ((b.c - z.distal) * d < 0) {
        z.deadAt = i;
        break;
      }
    }
  }

  // ── 3. Outcomes: counter-trend all at T1; with the trend half at T1 (stop to breakeven), the rest at T2 ──
  for (const t of trades) {
    const d = t.side;
    const risk = Math.abs(t.entry - t.stop) || 1e-12;
    const half1 = (0.5 * Math.abs(t.t1 - t.entry)) / risk;
    let half = false, st = t.stop;
    for (let k = t.mode === 'confirm' ? t.i + 1 : t.i; k < n; k++) {
      const b = bars[k];
      if (d === 1 ? b.l <= st : b.h >= st) {
        t.outcome = half ? { exitI: k, how: 'be', r: half1 } : { exitI: k, how: 'stop', r: -1 };
        break;
      }
      // On the bar a limit filled, the target side may have traded before the fill.
      if (t.mode === 'limit' && k === t.i) continue;
      if (!half && (d === 1 ? b.h >= t.t1 : b.l <= t.t1)) {
        if (!t.withTrend) {
          t.outcome = { exitI: k, how: 't1', r: Math.abs(t.t1 - t.entry) / risk };
          break;
        }
        half = true;
        st = t.entry;
      }
      if (half && (d === 1 ? b.h >= t.t2 : b.l <= t.t2)) {
        t.outcome = { exitI: k, how: 't2', r: half1 + (0.5 * Math.abs(t.t2 - t.entry)) / risk };
        break;
      }
      if (k - t.i >= P.maxHold) {
        const rest = ((b.c - t.entry) * d) / risk;
        t.outcome = { exitI: k, how: 'time', r: half ? half1 + 0.5 * rest : rest };
        break;
      }
    }
  }

  return { atr, zones: zones.slice(-P.maxZones), trades, htf };
}

/** Zones still alive at the last bar (not failed), nearest to price first. */
export function bsActiveZones(r: BsResult, bars: readonly BsBar[]): BsZone[] {
  const c = bars[bars.length - 1]?.c ?? 0;
  return r.zones.filter((z) => z.deadAt === undefined && !z.failed).sort((a, b) => Math.abs(a.proximal - c) - Math.abs(b.proximal - c));
}

export const BS_TYPE_NAMES: Record<BsType, string> = { RBD: 'Rise-Base-Drop', DBR: 'Drop-Base-Rise', RBR: 'Rise-Base-Rise', DBD: 'Drop-Base-Drop' };
