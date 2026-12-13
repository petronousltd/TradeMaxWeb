/**
 * Stop Tracker Pro — where stop orders are likely resting, which pools have been run, and where trend-followers'
 * trailing stops sit. Separate from the original Stops Tracker (src/indicators/stopsTracker.ts, unchanged), which
 * detects triggered stops from MBO / the trade stream; this one works from candles plus the Stats and Pro platforms
 * tools, and uses the live stop-run signals (app.flowSignals) only to confirm.
 *
 * 1. Stop pools (resting liquidity estimates):
 *    - buy stops just above confirmed swing highs, sell stops just below swing lows (fractal, `piv` bars each side,
 *      offset `bufAtr` × ATR — where shorts / longs park their stops);
 *    - equal highs / lows (swings within `eqAtr` ATR) merge into one stronger pool;
 *    - the previous session's high / low (Stats session levels);
 *    Strength = 1 per swing + 1 per equal touch + 1.5 for a session extreme + up to 1 for age, × the Relative Volume
 *    (Pro platforms RVOL) at the swing (more volume there = more positions = more stops).
 * 2. Trailing-stop bands: the Chandelier exit (22, 3 × ATR) of longs (below price) and shorts (above price) — where
 *    trend-followers' stops sit.
 * 3. Stop events, when a bar trades through a live pool:
 *    - HUNT: it closes back inside (stops taken, then rejected — a reversal clue);
 *    - RUN: it closes beyond (stops fuel the move — a breakout clue);
 *    graded by Relative Volume (Pro), range in ATRs (Stats volatility), a Williams VIX Fix spike for sell-stop
 *    cascades (Pro), the bar's z-score (Pro / Stats) and live stop-run signals within the bar (flow-confirmed).
 * 4. Distance to the nearest live pool on each side in ATRs and in daily σ (Stats daily volatility): the stop magnet.
 *
 * Causal: a pool appears on the bar that confirms its swing; events use the bar's own close. Signals only.
 */
import './platformPack';
import { atr, defaultInputs, INDICATOR_MAP, type Ohlcv } from './library';
import { chandelier } from '../setups/detectors/ind/math';
import { dailySigma, sessionLevels } from '../stats/microlab';

export interface SpBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}

export interface StopProOptions {
  piv: number;
  /** Stops sit this many ATRs beyond the swing. */
  bufAtr: number;
  /** Swings within this many ATRs are equal highs / lows. */
  eqAtr: number;
  /** Chandelier exit length and multiple. */
  chLen: number;
  chMult: number;
  /** Relative Volume that marks a heavy stop event. */
  rvolHeavy: number;
}

export const STOP_PRO_DEFAULTS: StopProOptions = { piv: 3, bufAtr: 0.1, eqAtr: 0.15, chLen: 22, chMult: 3, rvolHeavy: 2 };

export interface StopPool {
  /** 'buy' = buy stops above a high (shorts' stops); 'sell' = sell stops below a low (longs' stops). */
  side: 'buy' | 'sell';
  /** The swing / level and the estimated stop price beyond it. */
  level: number;
  price: number;
  /** First bar the pool was known (confirmation) and its source bars. */
  fromI: number;
  fromT: number;
  touches: number;
  tags: string[];
  strength: number;
  /** Bar that traded through it (if any) and what happened. */
  hitI?: number;
  hit?: 'hunt' | 'run';
}

export interface StopEvent {
  i: number;
  t: number;
  kind: 'hunt' | 'run';
  side: 'buy' | 'sell';
  price: number;
  pool: StopPool;
  rvol: number;
  rangeAtr: number;
  z: number;
  vixSpike: boolean;
  flow: number;
  /** 0–100. */
  grade: number;
  why: string[];
}

export interface StopProResult {
  pools: StopPool[];
  events: StopEvent[];
  /** Chandelier exits: longs' trailing stops (meaningful while trendDir = 1) and shorts' (while trendDir = −1). */
  longStops: number[];
  shortStops: number[];
  trendDir: number[];
  rvol: number[];
  atr: number[];
  /** Nearest live pools from the last close, distance in ATR and daily σ. */
  magnet: { above?: { pool: StopPool; atr: number; sigma: number }; below?: { pool: StopPool; atr: number; sigma: number } };
}

export interface StopSig {
  ts: number;
  kind: 'ice' | 'stop';
  v: number;
  price: number;
}

const ok = (x: number | undefined): x is number => x !== undefined && x === x && Number.isFinite(x);
const DAY = 86_400_000;

function pro(id: string, d: Ohlcv, out: string): number[] {
  const def = INDICATOR_MAP.get(id);
  if (!def) return new Array<number>(d.close.length).fill(NaN);
  return ((def.compute(d, defaultInputs(def)) as Record<string, number[] | undefined>)[out] ?? new Array<number>(d.close.length).fill(NaN));
}

export function runStopPro(bars: readonly SpBar[], sig: readonly StopSig[] = [], opts: Partial<StopProOptions> = {}, tfMs = 60_000): StopProResult {
  const o: StopProOptions = { ...STOP_PRO_DEFAULTS, ...opts };
  const n = bars.length;
  const d: Ohlcv = { time: bars.map((x) => x.t), open: bars.map((x) => x.o), high: bars.map((x) => x.h), low: bars.map((x) => x.l), close: bars.map((x) => x.c), volume: bars.map((x) => x.v ?? 0), delta: new Array<number>(n).fill(0) };
  const A = atr(d, 14);
  const hasVol = d.volume.some((x) => x > 0);
  const rvol = hasVol ? pro('pp_relvol', d, 'r') : new Array<number>(n).fill(NaN);
  const z = pro('pp_zscore', d, 'z');
  const wvf = pro('pp_vixfix', d, 'wvf');
  const wvfUp = pro('pp_vixfix', d, 'up');
  const ch = chandelier(d, atr(d, o.chLen), o.chLen, o.chMult);
  const pools: StopPool[] = [];
  const events: StopEvent[] = [];
  const live: StopPool[] = [];
  const p = o.piv;
  // Previous-session extremes, added once per session as of the first bar of the next session.
  const sessionPools = new Map<number, StopPool[]>();
  if (n) {
    const ml = bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, v: hasVol ? (x.v ?? 0) : 1 }));
    // Walk sessions: for each day boundary, the previous day's high / low (Stats session levels on the bars up to it).
    let dayStart = 0;
    for (let i = 1; i <= n; i++) {
      if (i < n && Math.floor(bars[i].t / DAY) === Math.floor(bars[i - 1].t / DAY)) continue;
      if (i < n && dayStart > 0) {
        const lv = sessionLevels(ml.slice(Math.max(0, dayStart - 2000), i)).today;
        if (lv) sessionPools.set(i, [mkSession('buy', lv.high, i), mkSession('sell', lv.low, i)]);
      }
      dayStart = i;
    }
  }
  function mkSession(side: 'buy' | 'sell', level: number, i: number): StopPool {
    return { side, level, price: level, fromI: i, fromT: bars[i].t, touches: 1, tags: [side === 'buy' ? 'Prev session high' : 'Prev session low'], strength: 1.5 };
  }
  const addPool = (pl: StopPool, a: number) => {
    pl.price = pl.side === 'buy' ? pl.level + o.bufAtr * a : pl.level - o.bufAtr * a;
    const twin = live.find((x) => x.side === pl.side && Math.abs(x.level - pl.level) <= o.eqAtr * a);
    if (twin) {
      twin.touches += pl.touches;
      twin.strength += pl.strength;
      for (const t of pl.tags) if (!twin.tags.includes(t)) twin.tags.push(t);
      if (!twin.tags.includes(pl.side === 'buy' ? 'Equal highs' : 'Equal lows') && pl.tags[0].startsWith('Swing') && twin.tags.some((t) => t.startsWith('Swing'))) twin.tags.push(pl.side === 'buy' ? 'Equal highs' : 'Equal lows');
      twin.level = pl.side === 'buy' ? Math.max(twin.level, pl.level) : Math.min(twin.level, pl.level);
      twin.price = pl.side === 'buy' ? twin.level + o.bufAtr * a : twin.level - o.bufAtr * a;
      return;
    }
    pools.push(pl);
    live.push(pl);
  };
  for (let i = 0; i < n; i++) {
    const a = ok(A[i]) && A[i] > 0 ? A[i] : bars[i].h - bars[i].l || 1e-9;
    // 1. Events on this bar against live pools (pools known before this bar).
    for (let k = live.length - 1; k >= 0; k--) {
      const pl = live[k];
      if (pl.fromI >= i) continue;
      const b = bars[i];
      const through = pl.side === 'buy' ? b.h >= pl.price : b.l <= pl.price;
      if (!through) continue;
      const kind: 'hunt' | 'run' = pl.side === 'buy' ? (b.c < pl.level ? 'hunt' : 'run') : b.c > pl.level ? 'hunt' : 'run';
      pl.hitI = i;
      pl.hit = kind;
      live.splice(k, 1);
      const rangeAtr = (b.h - b.l) / a;
      const vixSpike = pl.side === 'sell' && ok(wvf[i]) && ok(wvfUp[i]) && wvf[i] >= wvfUp[i];
      const t1 = b.t + tfMs;
      const flow = sig.filter((x) => x.kind === 'stop' && x.ts >= b.t && x.ts < t1 && (pl.side === 'buy' ? x.v > 0 : x.v < 0)).length;
      const rv = rvol[i];
      const why: string[] = [`${pl.side === 'buy' ? 'Buy stops above' : 'Sell stops below'} ${pl.tags.join(' + ')} (strength ${pl.strength.toFixed(1)})`];
      let g = Math.min(30, pl.strength * 8);
      if (ok(rv)) {
        g += Math.min(25, (rv - 1) * 12);
        if (rv >= o.rvolHeavy) why.push(`Relative Volume ${rv.toFixed(1)}× (Pro)`);
      }
      g += Math.min(15, Math.max(0, (rangeAtr - 1) * 10));
      if (rangeAtr >= 1.5) why.push(`Range ${rangeAtr.toFixed(1)} ATR`);
      if (vixSpike) {
        g += 10;
        why.push('Williams VIX Fix spike: a fear cascade (Pro)');
      }
      if (ok(z[i]) && Math.abs(z[i]) >= 2) {
        g += 5;
        why.push(`Z-score ${z[i].toFixed(1)} (Stats)`);
      }
      if (flow) {
        g += 15;
        why.push(`${flow} live stop-run signal${flow > 1 ? 's' : ''} in the bar (flow-confirmed)`);
      }
      why.push(kind === 'hunt' ? 'Closed back inside: stops taken, then rejected (reversal clue)' : 'Closed beyond: the stops fuelled the move (breakout clue)');
      events.push({ i, t: b.t, kind, side: pl.side, price: pl.price, pool: pl, rvol: rv, rangeAtr, z: z[i], vixSpike, flow, grade: Math.max(0, Math.min(100, Math.round(g))), why });
    }
    // 2. New pools known as of this bar (after its events, so they can only be hit from the next bar).
    // A session extreme already traded through on this bar is not a resting pool any more.
    for (const sp of sessionPools.get(i) ?? []) if (sp.side === 'buy' ? bars[i].h < sp.level : bars[i].l > sp.level) addPool(sp, a);
    const j = i - p;
    if (j >= p) {
      let isH = true;
      let isL = true;
      for (let k = 1; k <= p; k++) {
        if (!(bars[j].h > bars[j - k].h && bars[j].h >= bars[j + k].h)) isH = false;
        if (!(bars[j].l < bars[j - k].l && bars[j].l <= bars[j + k].l)) isL = false;
      }
      const vw = ok(rvol[j]) ? Math.max(0.5, Math.min(3, rvol[j])) : 1;
      // A swing only matters if price has not already traded through it while it was being confirmed.
      const heldH = isH && bars.slice(j + 1, i + 1).every((x) => x.h < bars[j].h + o.bufAtr * a);
      const heldL = isL && bars.slice(j + 1, i + 1).every((x) => x.l > bars[j].l - o.bufAtr * a);
      if (heldH) addPool({ side: 'buy', level: bars[j].h, price: 0, fromI: i, fromT: bars[i].t, touches: 1, tags: ['Swing high'], strength: vw }, a);
      if (heldL) addPool({ side: 'sell', level: bars[j].l, price: 0, fromI: i, fromT: bars[i].t, touches: 1, tags: ['Swing low'], strength: vw }, a);
    }
    // Age: up to +1 over 100 bars for pools still live.
    if (i === n - 1) for (const pl of live) pl.strength = Math.round((pl.strength + Math.min(1, (i - pl.fromI) / 100)) * 10) / 10;
  }
  // Magnet.
  const magnet: StopProResult['magnet'] = {};
  if (n) {
    const px = bars[n - 1].c;
    const a = ok(A[n - 1]) ? A[n - 1] : 1;
    const closes: number[] = [];
    for (let i = 0; i < n; i++) if (i + 1 === n || Math.floor(bars[i + 1].t / DAY) !== Math.floor(bars[i].t / DAY)) closes.push(bars[i].c);
    const ds = dailySigma(closes.slice(0, -1));
    const dist = (pl: StopPool) => ({ pool: pl, atr: Math.abs(pl.price - px) / a, sigma: ok(ds) && ds > 0 ? Math.abs(Math.log(pl.price / px)) / ds : NaN });
    const above = live.filter((x) => x.side === 'buy' && x.price > px).sort((x, y) => x.price - y.price)[0];
    const below = live.filter((x) => x.side === 'sell' && x.price < px).sort((x, y) => y.price - x.price)[0];
    if (above) magnet.above = dist(above);
    if (below) magnet.below = dist(below);
  }
  return { pools, events, longStops: ch.longStop, shortStops: ch.shortStop, trendDir: ch.dir, rvol, atr: A, magnet };
}
