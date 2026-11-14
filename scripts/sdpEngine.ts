// SDP model (Christian Clayton, @onlineboslife) — RESEARCH ONLY, not used by the app. Pure, no look-ahead.
//
// As taught (long; short = mirror):
//  1. Bias: bullish (daily structure up — optional filter).
//  2. Impulse: a swing low L, then a swing high H that takes the previous swing high. Fib from L (bottom) to H (top).
//  3. Golden pocket: the 0.618–0.886 retracement of L→H ("618 to 88").
//  4. Demand zone (5m in his model): the last down candle before a bullish displacement inside the leg, overlapping
//     the golden pocket. 5. Inefficiency (15m): a bullish fair value gap inside the leg, overlapping the pocket.
//  6. Price pulls back into the pocket ∩ zone, then the "flip": a close above the last lower high of the pullback
//     (the break) and — "I never get in on the initial break" — a retest of that level that holds (entry at the close).
//  7. Stop below the pullback low; TP1 = the impulse high ("take the highs"), runner to the 1.618 extension with the
//     stop at breakeven after TP1 (exit 'partial'); or all at the high ('high') / 1.272 ('ext').
// Structure (impulse, pocket, zones, FVGs) can be read on bars `structMult`× the entry bars (his 5m entries with 15m
// inefficiencies = base 5m, structMult 3). Only completed structure bars are used.
import { drtHtfBias } from '../src/indicators/drt';

export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface SdpParams {
  /** Swing strength on the structure bars. */
  k: number;
  structMult: number;
  /** Golden pocket (retracement fractions of the leg, measured from the end of the leg). */
  gpLo: number;
  gpHi: number;
  requireDemand: boolean;
  requireFvg: boolean;
  /** Daily structure bias filter. */
  bias: boolean;
  /** 'limit' = a limit order at the deep end of the zone ("the best zone is entering at the 88"), stop past the leg's origin. */
  entry: 'retest' | 'break' | 'limit';
  /** 'r1' = TP1 at 1R ("risking 60 pips, I need 60 pips as TP1"), runner to the leg's high, stop to breakeven. */
  exit: 'partial' | 'high' | 'ext' | 'r1';
  /** Liquidity: the pullback must take the leg's last internal swing ("without liquidity being taken the market can't go up"). */
  requireSweep: boolean;
  /** Minimum leg size in structure ATRs. */
  minLegAtr: number;
  /** Structure bars a leg stays tradable after its high. */
  legExpiry: number;
  /** Entry bars to wait for the retest after the break. */
  retestBars: number;
  maxHold: number;
}

export const SDP_AS_TAUGHT: SdpParams = { k: 3, structMult: 1, gpLo: 0.618, gpHi: 0.886, requireDemand: true, requireFvg: true, bias: true, entry: 'retest', exit: 'partial', minLegAtr: 2, legExpiry: 40, retestBars: 12, maxHold: 150, requireSweep: false };
/** The full rules from the YouTube 'SDP strategy exposed' video + TikToks: 0.68–0.88 zone, demand + FVG, liquidity taken, break & retest, TP1 1R + runner. */
export const SDP_FULL: SdpParams = { ...SDP_AS_TAUGHT, gpLo: 0.68, gpHi: 0.88, requireSweep: true, exit: 'r1' };

export interface SdpTrade {
  dir: 1 | -1;
  i: number;
  entry: number;
  stop: number;
  tp1: number;
  tp2: number;
  exitI: number;
  /** Result in R before costs (partial exits blended). */
  r: number;
  how: string;
}

function atrOf(b: readonly Bar[], n = 14): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let a = NaN;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    a = i < n ? (Number.isFinite(a) ? a + tr : tr) : i === n ? (a + tr) / n : (a * (n - 1) + tr) / n;
    if (i >= n) out[i] = a;
  }
  return out;
}

/** Groups base bars `mult` at a time by time; returns the structure bars and, for each, the base index of its last bar. */
export function aggregate(b: readonly Bar[], mult: number): { s: Bar[]; endIdx: number[] } {
  if (mult <= 1) return { s: b.map((x) => ({ ...x })), endIdx: b.map((_, i) => i) };
  const gaps = b.slice(1, 200).map((x, i) => x.t - b[i].t).filter((x) => x > 0).sort((p, q) => p - q);
  const step = (gaps[Math.floor(gaps.length / 2)] ?? 1) * mult;
  const s: Bar[] = [];
  const endIdx: number[] = [];
  let key = NaN;
  for (let i = 0; i < b.length; i++) {
    const g = Math.floor(b[i].t / step);
    if (g !== key) {
      key = g;
      s.push({ ...b[i] });
      endIdx.push(i);
    } else {
      const c = s[s.length - 1];
      c.h = Math.max(c.h, b[i].h);
      c.l = Math.min(c.l, b[i].l);
      c.c = b[i].c;
      endIdx[endIdx.length - 1] = i;
    }
  }
  return { s, endIdx };
}

interface Leg {
  dir: 1 | -1;
  lo: number;
  hi: number;
  pTop: number;
  pBot: number;
  /** Confluence zone (pocket ∩ demand / FVG). */
  zTop: number;
  zBot: number;
  /** Base index from which the leg is known, and until which it stays valid. */
  from: number;
  until: number;
  /** Liquidity level inside the leg (its last internal swing), NaN = none. */
  liq: number;
  touched: boolean;
  ext: number;
  breakLvl: number;
  brokeAt: number;
}

type Pos = SdpTrade & { half: boolean; stopNow: number; partialR: number };

export function runSdp(base: readonly Bar[], p: SdpParams = SDP_AS_TAUGHT): SdpTrade[] {
  const { s, endIdx } = aggregate(base, p.structMult);
  const sAtr = atrOf(s);
  const bAtr = atrOf(base);
  const gaps = base.slice(1, 200).map((x, i) => x.t - base[i].t).filter((x) => x > 0).sort((a, c) => a - c);
  const baseMs = gaps[Math.floor(gaps.length / 2)] ?? 60_000;
  const bias = p.bias ? drtHtfBias(base, Math.max(1, Math.round(86_400_000 / baseMs))) : null;
  const k = p.k;

  // Structure pass: a leg is known once its end swing is confirmed (k structure bars later, at that bar's close).
  const legsAt = new Map<number, Leg[]>();
  /** Internal liquidity of a leg: its last small (2-bar) swing low inside a rally (high inside a drop), NaN = none. */
  const innerSwing = (from: number, to: number, dir: 1 | -1): number => {
    for (let x = to - 2; x >= from + 2; x--) {
      if (dir === 1 ? s[x].l < s[x - 1].l && s[x].l < s[x - 2].l && s[x].l <= s[x + 1].l && s[x].l <= s[x + 2].l : s[x].h > s[x - 1].h && s[x].h > s[x - 2].h && s[x].h >= s[x + 1].h && s[x].h >= s[x + 2].h)
        return dir === 1 ? s[x].l : s[x].h;
    }
    return NaN;
  };
  const highs: Array<{ i: number; p: number }> = [];
  const lows: Array<{ i: number; p: number }> = [];
  for (let j = 2 * k; j < s.length; j++) {
    const q = j - k;
    let isH = true;
    let isL = true;
    for (let d = 1; d <= k; d++) {
      if (!(s[q].h > s[q - d].h && s[q].h >= s[q + d].h)) isH = false;
      if (!(s[q].l < s[q - d].l && s[q].l <= s[q + d].l)) isL = false;
    }
    const mk = (dir: 1 | -1, lo: number, hi: number, i0: number, i1: number, liq: number) => {
      const A = sAtr[q];
      if (!Number.isFinite(A) || hi - lo < p.minLegAtr * A) return;
      const h = hi - lo;
      const pTop = dir === 1 ? hi - p.gpLo * h : lo + p.gpHi * h;
      const pBot = dir === 1 ? hi - p.gpHi * h : lo + p.gpLo * h;
      let zTop = -Infinity;
      let zBot = Infinity;
      let demand = false;
      let fvg = false;
      const add = (a: number, b: number) => {
        const top = Math.min(Math.max(a, b), pTop);
        const bot = Math.max(Math.min(a, b), pBot);
        if (top < bot) return false;
        zTop = Math.max(zTop, top);
        zBot = Math.min(zBot, bot);
        return true;
      };
      for (let x = i0; x <= i1; x++) {
        // Demand (supply): the last opposite candle before a displacement candle (body ≥ 1 ATR) in the leg's direction.
        if (x + 1 <= i1 && dir * (s[x + 1].c - s[x + 1].o) >= A && dir * (s[x].c - s[x].o) < 0) demand = add(s[x].h, s[x].l) || demand;
        // Inefficiency: a 3-bar gap in the leg's direction.
        if (x >= i0 + 2) {
          const g = dir === 1 ? s[x].l - s[x - 2].h : s[x - 2].l - s[x].h;
          if (g > 0) fvg = add(dir === 1 ? s[x].l : s[x - 2].l, dir === 1 ? s[x - 2].h : s[x].h) || fvg;
        }
      }
      if ((p.requireDemand && !demand) || (p.requireFvg && !fvg)) return;
      if (!(zTop >= zBot)) {
        zTop = pTop;
        zBot = pBot;
      }
      const from = endIdx[j];
      const until = endIdx[Math.min(s.length - 1, j + p.legExpiry)];
      if (p.requireSweep && !Number.isFinite(liq)) return;
      const leg: Leg = { dir, lo, hi, pTop, pBot, zTop, zBot, from, until, liq, touched: false, ext: dir === 1 ? Infinity : -Infinity, breakLvl: NaN, brokeAt: -1 };
      const arr = legsAt.get(from) ?? [];
      arr.push(leg);
      legsAt.set(from, arr);
    };
    if (isH) {
      const prevH = highs[highs.length - 1];
      let L: { i: number; p: number } | undefined;
      for (let x = lows.length - 1; x >= 0; x--) if (lows[x].i < q) {
        L = lows[x];
        break;
      }
      if (prevH && L && s[q].h > prevH.p) mk(1, L.p, s[q].h, L.i, q, innerSwing(L.i, q, 1));
      highs.push({ i: q, p: s[q].h });
    }
    if (isL) {
      const prevL = lows[lows.length - 1];
      let H: { i: number; p: number } | undefined;
      for (let x = highs.length - 1; x >= 0; x--) if (highs[x].i < q) {
        H = highs[x];
        break;
      }
      if (prevL && H && s[q].l < prevL.p) mk(-1, s[q].l, H.p, H.i, q, innerSwing(H.i, q, -1));
      lows.push({ i: q, p: s[q].l });
    }
  }

  // Entry pass: pullback into the zone → close through the pullback's last minor swing → retest that holds → entry.
  const trades: SdpTrade[] = [];
  let legs: Leg[] = [];
  let pos: Pos | null = null;
  const minorH: number[] = [];
  const minorL: number[] = [];
  const open = (lg: Leg, at: number, price: number, a: number) => {
    if (pos) return;
    if (bias && bias[at] !== lg.dir) return;
    const d = lg.dir;
    if (p.requireSweep && !(d === 1 ? lg.ext < lg.liq : lg.ext > lg.liq)) return;
    const buf = Number.isFinite(a) ? 0.1 * a : 0;
    const stop = p.entry === 'limit' ? (d === 1 ? lg.lo - buf : lg.hi + buf) : d === 1 ? lg.ext - buf : lg.ext + buf;
    const h = lg.hi - lg.lo;
    const risk1 = Math.abs(price - stop);
    const tp1 = p.exit === 'r1' ? price + d * risk1 : d === 1 ? lg.hi : lg.lo;
    const tp2 = p.exit === 'ext' ? (d === 1 ? lg.lo + 1.272 * h : lg.hi - 1.272 * h) : p.exit === 'partial' ? (d === 1 ? lg.lo + 1.618 * h : lg.hi - 1.618 * h) : p.exit === 'r1' ? (d === 1 ? Math.max(lg.hi, tp1) : Math.min(lg.lo, tp1)) : tp1;
    if ((price - stop) * d <= 0 || (tp1 - price) * d <= 0) return;
    const tr: Pos = { dir: d, i: at, entry: price, stop, tp1, tp2, exitI: at, r: 0, how: 'open', half: false, stopNow: stop, partialR: 0 };
    trades.push(tr);
    pos = tr;
  };
  for (let i = 0; i < base.length; i++) {
    const b = base[i];
    if (i >= 4) {
      const q = i - 2;
      if (base[q].h > base[q - 1].h && base[q].h > base[q - 2].h && base[q].h >= base[q + 1].h && base[q].h >= base[q + 2].h) minorH.push(q);
      if (base[q].l < base[q - 1].l && base[q].l < base[q - 2].l && base[q].l <= base[q + 1].l && base[q].l <= base[q + 2].l) minorL.push(q);
    }
    const t = pos as Pos | null;
    if (t && i > t.i) {
      const d = t.dir;
      const risk = Math.abs(t.entry - t.stop);
      const hitStop = d === 1 ? b.l <= t.stopNow : b.h >= t.stopNow;
      const split = p.exit === 'partial' || p.exit === 'r1';
      const tgt = !t.half && split ? t.tp1 : t.tp2;
      const hitTgt = d === 1 ? b.h >= tgt : b.l <= tgt;
      if (hitStop) {
        const px = d === 1 ? Math.min(t.stopNow, b.o) : Math.max(t.stopNow, b.o);
        const r = ((px - t.entry) * d) / risk;
        Object.assign(t, { exitI: i, r: t.half ? 0.5 * t.partialR + 0.5 * r : r, how: t.half ? 'TP1 + runner at BE' : 'stop' });
        pos = null;
      } else if (hitTgt) {
        const r = ((tgt - t.entry) * d) / risk;
        if (split && !t.half && t.tp2 !== t.tp1) {
          t.half = true;
          t.partialR = r;
          t.stopNow = t.entry;
        } else {
          Object.assign(t, { exitI: i, r: t.half ? 0.5 * t.partialR + 0.5 * r : r, how: t.half ? 'TP1 + runner' : 'target' });
          pos = null;
        }
      } else if (i - t.i >= p.maxHold) {
        const r = ((b.c - t.entry) * d) / risk;
        Object.assign(t, { exitI: i, r: t.half ? 0.5 * t.partialR + 0.5 * r : r, how: 'time' });
        pos = null;
      }
    }
    const fresh = legsAt.get(i);
    if (fresh) for (const lg of fresh) legs = [...legs.filter((x) => x.dir !== lg.dir), lg];
    if (!legs.length) continue;
    const A = bAtr[i];
    const keep: Leg[] = [];
    for (const lg of legs) {
      if (i <= lg.from) {
        keep.push(lg);
        continue;
      }
      const d = lg.dir;
      if ((d === 1 ? b.c < lg.lo : b.c > lg.hi) || (i > lg.until && lg.brokeAt < 0)) continue;
      if (p.entry === 'limit') {
        const lvl = d === 1 ? lg.pBot : lg.pTop;
        if (d === 1 ? b.l <= lvl : b.h >= lvl) {
          lg.ext = d === 1 ? Math.min(b.l, lvl) : Math.max(b.h, lvl);
          open(lg, i, d === 1 ? Math.min(lvl, b.o) : Math.max(lvl, b.o), A);
          continue;
        }
        keep.push(lg);
        continue;
      }
      if (!lg.touched) {
        if (d === 1 ? b.l <= lg.zTop : b.h >= lg.zBot) {
          lg.touched = true;
          lg.ext = d === 1 ? b.l : b.h;
        }
        keep.push(lg);
        continue;
      }
      lg.ext = d === 1 ? Math.min(lg.ext, b.l) : Math.max(lg.ext, b.h);
      if (lg.brokeAt < 0) {
        const sw = d === 1 ? minorH : minorL;
        const lvlI = sw.length ? sw[sw.length - 1] : -1;
        if (lvlI > lg.from) {
          const lvl = d === 1 ? base[lvlI].h : base[lvlI].l;
          if (d === 1 ? b.c > lvl : b.c < lvl) {
            lg.breakLvl = lvl;
            lg.brokeAt = i;
            if (p.entry === 'break') {
              open(lg, i, b.c, A);
              continue;
            }
          }
        }
        keep.push(lg);
        continue;
      }
      if (i - lg.brokeAt > p.retestBars) continue;
      const tol = Number.isFinite(A) ? 0.1 * A : 0;
      if (d === 1 ? b.l <= lg.breakLvl + tol && b.c > lg.breakLvl : b.h >= lg.breakLvl - tol && b.c < lg.breakLvl) {
        open(lg, i, b.c, A);
        continue;
      }
      keep.push(lg);
    }
    legs = keep;
  }
  return trades.map(({ dir, i, entry, stop, tp1, tp2, exitI, r, how }) => ({ dir, i, entry, stop, tp1, tp2, exitI, r, how }));
}
