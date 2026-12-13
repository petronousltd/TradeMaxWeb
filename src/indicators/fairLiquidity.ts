/**
 * Next Liquidity & Fair Price — the price institutions treat as fair value, and the next pool of liquidity they are
 * likely to drive price into, from the Stats tab's statistics and the Pro platforms tools.
 *
 * Fair price (each bar) = weighted median of where large players benchmark their fills:
 *   Stats · session VWAP (2) · weekly VWAP (1.5) · previous session POC (1.5) · the mean-reversion mean: an EMA whose
 *           length is twice the Stats half-life of the closes (1)
 *   Pro   · McGinley Dynamic (50) (1) · Least Squares MA (100) (1)
 * Fair band = ± the weighted spread of those benchmarks (at least 0.25 ATR). Price above the band = premium (where
 * institutions sell / distribute), below = discount (where they buy / accumulate).
 *
 * Liquidity (where the orders are):
 *   · buy-side / sell-side stop pools from Stop Tracker Pro (above highs / below lows, equal highs / lows, previous
 *     session high / low), with their strength;
 *   · unfilled fair value gaps (3-candle imbalances price tends to come back and fill);
 *   · the fair price itself when price is more than `farAtr` ATR away from it.
 *
 * Next liquidity: the side is voted by premium / discount (toward fair), WaveTrend momentum (Pro) and order-flow
 * delta over the last 20 bars; the target is the best level on that side, scored by strength ÷ distance. A tie
 * picks the stronger nearest level on either side.
 *
 * Causal: fair price at bar i uses bars ≤ i; the liquidity map and target are as of the last bar. Signals only.
 */
import './platformPack';
import { atr, defaultInputs, ema, INDICATOR_MAP, sessionVwap, type Inputs, type Ohlcv } from './library';
import { halfLife } from '../quant/stats';
import { sessionLevels } from '../stats/microlab';
import { runStopPro, type StopSig } from './stopTrackerPro';

export interface FlBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
  delta?: number;
}

export interface FairOptions {
  /** Fair price counts as a target when price is this many ATRs from it. */
  farAtr: number;
  /** Bars of delta for the order-flow vote. */
  flowBars: number;
  /** Unfilled fair value gaps kept (newest). */
  maxFvg: number;
}

export const FAIR_DEFAULTS: FairOptions = { farAtr: 1.5, flowBars: 20, maxFvg: 30 };

export interface LiqLevel {
  price: number;
  /** 'above' / 'below' the last close. */
  side: 'above' | 'below';
  kind: 'stops' | 'fvg' | 'fair';
  /** e.g. 'Buy-side liquidity · Equal highs', 'Bullish FVG', 'Fair price'. */
  label: string;
  strength: number;
  distAtr: number;
  /** FVG zone. */
  lo?: number;
  hi?: number;
  fromT: number;
}

export interface NextTarget {
  level: LiqLevel;
  dir: 1 | -1;
  /** 0–100: how strongly the votes agree and how good the level is. */
  score: number;
  then?: LiqLevel;
  why: string[];
}

export interface FairResult {
  fair: number[];
  fairLo: number[];
  fairHi: number[];
  /** Benchmarks on the last bar. */
  components: Array<{ name: string; value: number; weight: number }>;
  /** (close − fair) ÷ ATR on the last bar. */
  premiumAtr: number;
  zone: 'premium' | 'discount' | 'fair';
  liquidity: LiqLevel[];
  next?: NextTarget;
  /** Set when the voted side has no resting liquidity (price discovery); `alt` = the best level on the other side. */
  note?: string;
  alt?: LiqLevel;
  votes: Array<{ name: string; vote: number }>;
  ouLen: number;
}

const ok = (x: number | undefined): x is number => x !== undefined && x === x && Number.isFinite(x);
const DAY = 86_400_000;

function pro(id: string, d: Ohlcv, out: string, over: Inputs = {}): number[] {
  const def = INDICATOR_MAP.get(id);
  if (!def) return new Array<number>(d.close.length).fill(NaN);
  return ((def.compute(d, { ...defaultInputs(def), ...over }) as Record<string, number[] | undefined>)[out] ?? new Array<number>(d.close.length).fill(NaN));
}

function weightedMedian(xs: Array<{ v: number; w: number }>): number {
  const a = xs.filter((x) => ok(x.v)).sort((p, q) => p.v - q.v);
  const tot = a.reduce((s, x) => s + x.w, 0);
  let acc = 0;
  for (const x of a) {
    acc += x.w;
    if (acc >= tot / 2) return x.v;
  }
  return NaN;
}

export function runFairLiquidity(bars: readonly FlBar[], sig: readonly StopSig[] = [], opts: Partial<FairOptions> = {}, tfMs = 60_000): FairResult {
  const o: FairOptions = { ...FAIR_DEFAULTS, ...opts };
  const n = bars.length;
  const d: Ohlcv = { time: bars.map((x) => x.t), open: bars.map((x) => x.o), high: bars.map((x) => x.h), low: bars.map((x) => x.l), close: bars.map((x) => x.c), volume: bars.map((x) => x.v ?? 0), delta: bars.map((x) => x.delta ?? 0) };
  const A = atr(d, 14);
  const hasVol = d.volume.some((x) => x > 0);
  const vol = hasVol ? d.volume : d.volume.map(() => 1);
  const typ = bars.map((x) => (x.h + x.l + x.c) / 3);
  const vwD = sessionVwap(typ, vol, bars.map((x) => Math.floor(x.t / DAY))).vwap;
  // Weeks start Monday 00:00 UTC (epoch day 0 was a Thursday).
  const vwW = sessionVwap(typ, vol, bars.map((x) => Math.floor((x.t / DAY + 3) / 7))).vwap;
  // Previous session POC, constant through each session (Stats session levels).
  const poc = new Array<number>(n).fill(NaN);
  {
    const ml = bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, v: hasVol ? (x.v ?? 0) : 1 }));
    let dayStart = 0;
    let cur = NaN;
    for (let i = 0; i < n; i++) {
      if (i > 0 && Math.floor(bars[i].t / DAY) !== Math.floor(bars[i - 1].t / DAY)) {
        const lv = sessionLevels(ml.slice(dayStart, i)).today;
        cur = lv ? lv.poc : NaN;
        dayStart = i;
      }
      poc[i] = cur;
    }
  }
  // Mean-reversion mean: EMA over 2 × the half-life of the last 300 log closes (Stats), 10–200 bars.
  const lp = d.close.slice(-300).filter((c) => c > 0).map(Math.log);
  const hl = lp.length >= 30 ? halfLife(lp) : NaN;
  const ouLen = Math.round(Math.max(10, Math.min(200, ok(hl) && hl > 0 ? 2 * hl : 50)));
  const ou = ema(d.close, ouLen);
  const mg = pro('pp_mcginley', d, 'ma', { length: 50 });
  const ls = pro('pp_lsma', d, 'ma', { length: 100 });
  const comps: Array<[string, number[], number]> = [
    ['Session VWAP (Stats)', vwD, 2],
    ['Weekly VWAP (Stats)', vwW, 1.5],
    ['Prev session POC (Stats)', poc, 1.5],
    [`Mean-reversion mean · EMA ${ouLen} from half-life (Stats)`, ou, 1],
    ['McGinley Dynamic 50 (Pro)', mg, 1],
    ['Least Squares MA 100 (Pro)', ls, 1],
  ];
  const fair = new Array<number>(n).fill(NaN);
  const fairLo = new Array<number>(n).fill(NaN);
  const fairHi = new Array<number>(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const xs = comps.map(([, a, w]) => ({ v: a[i], w })).filter((x) => ok(x.v));
    if (xs.length < 2) continue;
    const f = weightedMedian(xs);
    const tw = xs.reduce((s, x) => s + x.w, 0);
    const spread = Math.sqrt(xs.reduce((s, x) => s + x.w * (x.v - f) ** 2, 0) / tw);
    const half = Math.max(ok(A[i]) ? 0.25 * A[i] : 0, Math.min(spread, ok(A[i]) ? 2 * A[i] : spread));
    fair[i] = f;
    fairLo[i] = f - half;
    fairHi[i] = f + half;
  }
  const out: FairResult = { fair, fairLo, fairHi, components: [], premiumAtr: NaN, zone: 'fair', liquidity: [], votes: [], ouLen };
  if (!n) return out;
  const L = n - 1;
  const px = bars[L].c;
  const a = ok(A[L]) && A[L] > 0 ? A[L] : bars[L].h - bars[L].l || 1e-9;
  out.components = comps.map(([name, arr, w]) => ({ name, value: arr[L], weight: w })).filter((x) => ok(x.value));
  out.premiumAtr = ok(fair[L]) ? (px - fair[L]) / a : NaN;
  out.zone = ok(fairHi[L]) && px > fairHi[L] ? 'premium' : ok(fairLo[L]) && px < fairLo[L] ? 'discount' : 'fair';

  // ── Liquidity map ──
  const liq: LiqLevel[] = [];
  const sp = runStopPro(bars, sig, {}, tfMs);
  for (const p of sp.pools) {
    if (p.hitI !== undefined) continue;
    liq.push({ price: p.price, side: p.price >= px ? 'above' : 'below', kind: 'stops', label: `${p.side === 'buy' ? 'Buy-side liquidity' : 'Sell-side liquidity'} · ${p.tags.join(' + ')}`, strength: p.strength, distAtr: Math.abs(p.price - px) / a, fromT: p.fromT });
  }
  const fvgs: LiqLevel[] = [];
  for (let i = 2; i < n; i++) {
    const bull = bars[i].l > bars[i - 2].h;
    const bear = bars[i].h < bars[i - 2].l;
    if (!bull && !bear) continue;
    const lo = bull ? bars[i - 2].h : bars[i].h;
    const hi = bull ? bars[i].l : bars[i - 2].l;
    if (hi - lo < 0.1 * (ok(A[i]) ? A[i] : a)) continue;
    // Unfilled = no later bar has traded through the whole gap.
    let filled = false;
    for (let k = i + 1; k < n && !filled; k++) filled = bull ? bars[k].l <= lo : bars[k].h >= hi;
    if (filled) continue;
    const mid = (lo + hi) / 2;
    fvgs.push({ price: mid, lo, hi, side: mid >= px ? 'above' : 'below', kind: 'fvg', label: bull ? 'Bullish FVG (unfilled)' : 'Bearish FVG (unfilled)', strength: Math.round((1 + Math.min(2, (hi - lo) / a)) * 10) / 10, distAtr: Math.abs(mid - px) / a, fromT: bars[i].t });
  }
  liq.push(...fvgs.slice(-o.maxFvg));
  if (ok(out.premiumAtr) && Math.abs(out.premiumAtr) >= o.farAtr) liq.push({ price: fair[L], side: fair[L] >= px ? 'above' : 'below', kind: 'fair', label: 'Fair price (institutional value)', strength: 2.5, distAtr: Math.abs(out.premiumAtr), fromT: bars[L].t });
  liq.sort((p, q) => q.price - p.price);
  out.liquidity = liq;

  // ── Votes for the side ──
  const votes: Array<{ name: string; vote: number }> = [];
  if (out.zone !== 'fair') votes.push({ name: out.zone === 'discount' ? 'Discount to fair price: institutions buy here' : 'Premium to fair price: institutions sell here', vote: out.zone === 'discount' ? 1 : -1 });
  const wt1 = pro('pp_wavetrend', d, 'wt1');
  const wt2 = pro('pp_wavetrend', d, 'wt2');
  if (ok(wt1[L]) && ok(wt2[L])) votes.push({ name: `WaveTrend ${wt1[L] > wt2[L] ? 'rising' : 'falling'} (Pro)`, vote: wt1[L] > wt2[L] ? 1 : -1 });
  if (bars.some((x) => (x.delta ?? 0) !== 0)) {
    let cd = 0;
    let gross = 0;
    for (let k = Math.max(0, n - o.flowBars); k < n; k++) {
      cd += bars[k].delta ?? 0;
      gross += Math.abs(bars[k].delta ?? 0);
    }
    const f = gross ? cd / gross : 0;
    if (Math.abs(f) > 0.1) votes.push({ name: `Order flow ${f > 0 ? 'buying' : 'selling'} (${(f * 100).toFixed(0)}% net delta, ${o.flowBars} bars)`, vote: f > 0 ? 1 : -1 });
  }
  out.votes = votes;
  const sum = votes.reduce((s, v) => s + v.vote, 0);
  const rank = (x: LiqLevel) => x.strength / (1 + 0.35 * x.distAtr);
  const pick = (side: 'above' | 'below') => liq.filter((x) => x.side === side && x.distAtr > 0.05).sort((p, q) => rank(q) - rank(p));
  let dir: 1 | -1;
  if (sum !== 0) dir = sum > 0 ? 1 : -1;
  else {
    const up = pick('above')[0];
    const dn = pick('below')[0];
    dir = up && (!dn || rank(up) >= rank(dn)) ? 1 : -1;
  }
  const cands = pick(dir === 1 ? 'above' : 'below');
  if (cands.length) {
    const lvl = cands[0];
    const then = cands.slice(1).find((x) => (dir === 1 ? x.price > lvl.price : x.price < lvl.price));
    const agree = votes.length ? Math.abs(sum) / votes.length : 0;
    const score = Math.round(Math.max(0, Math.min(100, agree * 60 + Math.min(40, rank(lvl) * 15))));
    const why = votes.filter((v) => v.vote === dir).map((v) => v.name);
    if (!why.length) why.push('No clear vote: the strongest nearest pool');
    why.push(`${lvl.label} at ${lvl.distAtr.toFixed(1)} ATR (strength ${lvl.strength.toFixed(1)})`);
    out.next = { level: lvl, dir, score, then, why };
  }
  else {
    const other = pick(dir === 1 ? 'below' : 'above')[0];
    out.alt = other;
    out.note = `Votes point ${dir === 1 ? 'up' : 'down'} but there is no resting liquidity ${dir === 1 ? 'above' : 'below'}: price discovery${other ? `; nearest on the other side ${other.label} at ${other.distAtr.toFixed(1)} ATR` : ''}`;
  }
  return out;
}
