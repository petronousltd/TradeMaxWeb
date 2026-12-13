/**
 * Reversal Radar — extreme points, reversals and points of interest (POI), built from the Stats tab's statistics
 * and the Pro platforms oscillators.
 *
 * 1. Extreme score (each bar, −100 … +100; + = stretched up / a top, − = stretched down / a bottom). Votes:
 *    Stats   · z-score of the close vs its 20-bar mean beyond ±2 · price beyond the session VWAP ± 2σ
 *    Pro     · WaveTrend beyond ±60 · DeMarker ≥ 0.7 / ≤ 0.3 · Laguerre RSI ≥ 0.8 / ≤ 0.2 · Inverse Fisher RSI beyond
 *              ±0.5 · Williams VIX Fix above its band (fear spike: bottoms only)
 *    Flow    · delta against the bar (a new 20-bar high on selling delta / a new low on buying delta)
 *    The score = votes on the stretched side ÷ votes available × 100.
 * 2. Extreme point: a swing high / low (fractal, `piv` bars each side, confirmed `piv` bars later) whose extreme
 *    score within ±1 bar reaches `minExtreme`. Divergence: a higher high (lower low) than the previous extreme of the
 *    same side within `divBars` with a lower (higher) WaveTrend.
 * 3. Reversal: within `win` bars after the extreme is confirmed, a close back through the extreme candle's other end
 *    with WaveTrend crossing its signal line the same way. Grade = extreme score + divergence + the Stats regime
 *    (rolling Hurst < 0.5 = mean-reverting helps; efficiency ratio > 0.5 = strong trend hurts). Stop: beyond the
 *    extreme + 0.2 ATR; targets: the session VWAP (or the swing middle), then the previous opposite extreme.
 *    Cancelled if the extreme is taken out first.
 * 4. POIs: price zones where a reversal is likely: unbroken extreme points, the previous session's high / low / POC /
 *    VAH / VAL (Stats session levels), today's VWAP ± 2σ, and today's open ± 1σ / 2σ of daily volatility (the Stats
 *    expected range). Zones closer than `mergeAtr` ATR merge; the score counts what meets there.
 *
 * Causal: every value at bar i uses bars ≤ i (extremes appear on their confirming bar). Signals only.
 */
import './platformPack';
import { atr, INDICATOR_MAP, defaultInputs, sessionVwap, type Ohlcv } from './library';
import { efficiencyRatio } from '../setups/detectors/ind/math';
import { hurst as rollingHurst } from './platformPack';
import { dailySigma, sessionLevels, type MlBar } from '../stats/microlab';

export interface RrBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
  /** Ask − bid volume, when known. */
  delta?: number;
}

export interface RadarOptions {
  /** Fractal strength (bars each side). */
  piv: number;
  /** Extreme score (0–100) a swing needs to be an extreme point. */
  minExtreme: number;
  /** Bars after confirmation to wait for the reversal close. */
  win: number;
  /** Look-back for divergence against the previous extreme. */
  divBars: number;
  /** POIs closer than this many ATRs merge. */
  mergeAtr: number;
  /** Rolling Hurst window. */
  hurstLen: number;
}

export const RADAR_DEFAULTS: RadarOptions = { piv: 3, minExtreme: 50, win: 8, divBars: 60, mergeAtr: 0.3, hurstLen: 100 };

export interface ExtremeVote {
  name: string;
  /** +1 stretched up, −1 stretched down, 0 neutral. */
  vote: number;
}

export interface ExtremePoint {
  /** Pivot bar and the bar that confirmed it. */
  i: number;
  confirmI: number;
  t: number;
  side: 'high' | 'low';
  price: number;
  /** 0–100 on the swing's side. */
  score: number;
  votes: ExtremeVote[];
  divergence: boolean;
  /** Bar whose close went beyond the extreme (no longer a POI), if any. */
  brokenI?: number;
}

export interface Reversal {
  i: number;
  t: number;
  dir: 1 | -1;
  price: number;
  stop: number;
  t1: number;
  t2?: number;
  extreme: ExtremePoint;
  /** 0–100. */
  grade: number;
  letter: 'A' | 'B' | 'C';
  why: string[];
}

export interface Poi {
  lo: number;
  hi: number;
  mid: number;
  /** What meets here, e.g. 'Extreme high', 'Prev POC', 'VWAP +2σ', 'Daily +1σ'. */
  tags: string[];
  /** Confluence score: sum of the tags' weights. */
  score: number;
  /** Above or below the last close. */
  side: 'above' | 'below';
}

export interface RadarResult {
  /** Per bar, −100 … +100. */
  score: number[];
  extremes: ExtremePoint[];
  reversals: Reversal[];
  pois: Poi[];
  /** Latest bar's votes (for the card). */
  lastVotes: ExtremeVote[];
  hurst: number[];
  er: number[];
  vwap: number[];
  vwapSd: number[];
}

const ok = (x: number | undefined): x is number => x !== undefined && x === x && Number.isFinite(x);
const DAY = 86_400_000;

function toOhlcv(b: readonly RrBar[]): Ohlcv {
  return { time: b.map((x) => x.t), open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: b.map((x) => x.v ?? 0), delta: b.map((x) => x.delta ?? 0) };
}

/** Run a Pro platforms indicator by id with its default inputs. */
function pro(id: string, d: Ohlcv, out: string): number[] {
  const def = INDICATOR_MAP.get(id);
  const n = d.close.length;
  if (!def) return new Array<number>(n).fill(NaN);
  const r = def.compute(d, defaultInputs(def)) as Record<string, number[] | undefined>;
  return r[out] ?? new Array<number>(n).fill(NaN);
}

/** Extreme votes at bar i (exported for tests / the card). */
function votesAt(i: number, c: Record<string, number[]>, b: readonly RrBar[], hasFlow: boolean): ExtremeVote[] {
  const v: ExtremeVote[] = [];
  const add = (name: string, x: number, up: boolean, dn: boolean) => {
    if (ok(x)) v.push({ name, vote: up ? 1 : dn ? -1 : 0 });
  };
  add('Z-score ±2 (Stats)', c.z[i], c.z[i] >= 2, c.z[i] <= -2);
  const vw = c.vwap[i];
  const sd = c.sd[i];
  if (ok(vw) && ok(sd) && sd > 0) add('VWAP ±2σ (Stats)', b[i].c, b[i].h >= vw + 2 * sd, b[i].l <= vw - 2 * sd);
  add('WaveTrend ±60', c.wt1[i], c.wt1[i] >= 60, c.wt1[i] <= -60);
  add('DeMarker 0.7 / 0.3', c.dem[i], c.dem[i] >= 0.7, c.dem[i] <= 0.3);
  add('Laguerre RSI 0.8 / 0.2', c.lrsi[i], c.lrsi[i] >= 0.8, c.lrsi[i] <= 0.2);
  add('Inverse Fisher RSI ±0.5', c.ift[i], c.ift[i] >= 0.5, c.ift[i] <= -0.5);
  if (ok(c.wvf[i]) && ok(c.wvfUp[i])) v.push({ name: 'Williams VIX Fix spike', vote: c.wvf[i] >= c.wvfUp[i] ? -1 : 0 });
  if (hasFlow && i >= 20) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let k = i - 20; k < i; k++) {
      hh = Math.max(hh, b[k].h);
      ll = Math.min(ll, b[k].l);
    }
    const dl = b[i].delta ?? 0;
    v.push({ name: 'Delta against the bar', vote: b[i].h > hh && dl < 0 ? 1 : b[i].l < ll && dl > 0 ? -1 : 0 });
  }
  return v;
}

const scoreOf = (v: readonly ExtremeVote[]): number => {
  if (!v.length) return 0;
  const up = v.filter((x) => x.vote > 0).length;
  const dn = v.filter((x) => x.vote < 0).length;
  // VIX Fix only ever votes for bottoms: count it in the denominator of bottoms only.
  const nUp = v.filter((x) => x.name !== 'Williams VIX Fix spike').length;
  return up >= dn ? Math.round((up / Math.max(1, nUp)) * 100) : -Math.round((dn / v.length) * 100);
};

export function runRadar(bars: readonly RrBar[], opts: Partial<RadarOptions> = {}): RadarResult {
  const o: RadarOptions = { ...RADAR_DEFAULTS, ...opts };
  const n = bars.length;
  const d = toOhlcv(bars);
  const A = atr(d, 14);
  const hasVol = d.volume.some((x) => x > 0);
  const hasFlow = bars.some((x) => (x.delta ?? 0) !== 0);
  const typ = bars.map((x) => (x.h + x.l + x.c) / 3);
  const sv = sessionVwap(typ, hasVol ? d.volume : d.volume.map(() => 1), bars.map((x) => Math.floor(x.t / DAY)), 2);
  const c: Record<string, number[]> = {
    z: pro('pp_zscore', d, 'z'),
    wt1: pro('pp_wavetrend', d, 'wt1'),
    wt2: pro('pp_wavetrend', d, 'wt2'),
    dem: pro('pp_demarker', d, 'dem'),
    lrsi: pro('pp_lrsi', d, 'lrsi'),
    ift: pro('pp_ifisher', d, 'ift'),
    wvf: pro('pp_vixfix', d, 'wvf'),
    wvfUp: pro('pp_vixfix', d, 'up'),
    vwap: sv.vwap,
    sd: sv.sd,
  };
  const H = rollingHurst(d.close, o.hurstLen);
  const er = efficiencyRatio(d.close, 20);
  const score = new Array<number>(n).fill(NaN);
  for (let i = 0; i < n; i++) score[i] = scoreOf(votesAt(i, c, bars, hasFlow));

  // ── Extreme points (confirmed fractals with a high extreme score) ──
  const extremes: ExtremePoint[] = [];
  const p = o.piv;
  for (let i = p; i + p < n; i++) {
    let isH = true;
    let isL = true;
    for (let k = 1; k <= p; k++) {
      if (!(bars[i].h > bars[i - k].h && bars[i].h >= bars[i + k].h)) isH = false;
      if (!(bars[i].l < bars[i - k].l && bars[i].l <= bars[i + k].l)) isL = false;
    }
    for (const side of ['high', 'low'] as const) {
      if ((side === 'high' && !isH) || (side === 'low' && !isL)) continue;
      let best = 0;
      let bi = i;
      for (let k = Math.max(0, i - 1); k <= Math.min(n - 1, i + 1); k++) {
        const s = side === 'high' ? score[k] : -score[k];
        if (s > best) {
          best = s;
          bi = k;
        }
      }
      if (best < o.minExtreme) continue;
      const price = side === 'high' ? bars[i].h : bars[i].l;
      const prev = [...extremes].reverse().find((e) => e.side === side && i - e.i <= o.divBars);
      const divergence = !!prev && ok(c.wt1[i]) && ok(c.wt1[prev.i]) && (side === 'high' ? price > prev.price && c.wt1[i] < c.wt1[prev.i] : price < prev.price && c.wt1[i] > c.wt1[prev.i]);
      extremes.push({ i, confirmI: i + p, t: bars[i].t, side, price, score: best, votes: votesAt(bi, c, bars, hasFlow), divergence });
    }
  }
  // When a close goes beyond the extreme it is broken (no longer a POI).
  for (const e of extremes) {
    for (let k = e.confirmI + 1; k < n; k++) {
      if (e.side === 'high' ? bars[k].c > e.price : bars[k].c < e.price) {
        e.brokenI = k;
        break;
      }
    }
  }

  // ── Reversals ──
  const reversals: Reversal[] = [];
  for (const e of extremes) {
    const dir: 1 | -1 = e.side === 'high' ? -1 : 1;
    const trigger = dir === -1 ? bars[e.i].l : bars[e.i].h;
    for (let k = e.confirmI; k <= Math.min(n - 1, e.confirmI + o.win); k++) {
      if (dir === -1 ? bars[k].h > e.price : bars[k].l < e.price) break; // extreme taken out first
      const crossed = dir === -1 ? bars[k].c < trigger : bars[k].c > trigger;
      const wtTurn = ok(c.wt1[k]) && ok(c.wt2[k]) && (dir === -1 ? c.wt1[k] < c.wt2[k] : c.wt1[k] > c.wt2[k]);
      if (!crossed || !wtTurn) continue;
      const a = ok(A[k]) ? A[k] : bars[k].h - bars[k].l;
      const why = [`Extreme ${e.side} scored ${e.score}/100 (${e.votes.filter((v) => v.vote === (dir === -1 ? 1 : -1)).map((v) => v.name).join(', ')})`];
      let g = e.score * 0.6;
      if (e.divergence) {
        g += 15;
        why.push('WaveTrend divergence against the previous extreme');
      }
      if (ok(H[k]) && H[k] < 0.5) {
        g += 15;
        why.push(`Mean-reverting regime (Hurst ${H[k].toFixed(2)})`);
      }
      if (ok(er[k]) && er[k] > 0.5) {
        g -= 20;
        why.push(`Strong trend (efficiency ${er[k].toFixed(2)}): counter-trend, smaller size`);
      }
      g += 10;
      why.push(`Close back through the extreme candle's ${dir === -1 ? 'low' : 'high'} with WaveTrend turning`);
      const opp = [...extremes].reverse().find((x) => x.side !== e.side && x.confirmI <= k && x.i < e.i);
      const vw = c.vwap[k];
      const midSwing = opp ? (opp.price + e.price) / 2 : NaN;
      const t1Raw = ok(vw) && (dir === -1 ? vw < bars[k].c : vw > bars[k].c) ? vw : midSwing;
      const t1 = ok(t1Raw) ? t1Raw : bars[k].c + dir * 2 * a;
      const grade = Math.max(0, Math.min(100, Math.round(g)));
      reversals.push({
        i: k,
        t: bars[k].t,
        dir,
        price: bars[k].c,
        stop: e.price - dir * 0.2 * a,
        t1,
        t2: opp && (dir === -1 ? opp.price < t1 : opp.price > t1) ? opp.price : undefined,
        extreme: e,
        grade,
        letter: grade >= 70 ? 'A' : grade >= 50 ? 'B' : 'C',
        why,
      });
      break;
    }
  }

  // ── Points of interest ──
  const pois: Poi[] = [];
  if (n > 0) {
    const last = bars[n - 1];
    const a = ok(A[n - 1]) ? A[n - 1] : last.h - last.l;
    const raw: Array<{ p: number; tag: string; w: number }> = [];
    for (const e of extremes) if (e.brokenI === undefined) raw.push({ p: e.price, tag: `Extreme ${e.side}${e.divergence ? ' (div)' : ''}`, w: 1 + e.score / 100 });
    const ml: MlBar[] = bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, v: hasVol ? (x.v ?? 0) : 1 }));
    const lv = sessionLevels(ml);
    if (lv.prev) {
      raw.push({ p: lv.prev.high, tag: 'Prev high', w: 1.5 }, { p: lv.prev.low, tag: 'Prev low', w: 1.5 }, { p: lv.prev.poc, tag: 'Prev POC', w: 1.5 }, { p: lv.prev.vah, tag: 'Prev VAH', w: 1 }, { p: lv.prev.val, tag: 'Prev VAL', w: 1 });
    }
    const vw = c.vwap[n - 1];
    const sd = c.sd[n - 1];
    if (ok(vw) && ok(sd) && sd > 0) raw.push({ p: vw + 2 * sd, tag: 'VWAP +2σ', w: 1.2 }, { p: vw - 2 * sd, tag: 'VWAP −2σ', w: 1.2 }, { p: vw, tag: 'VWAP', w: 0.8 });
    // Daily closes → daily σ → today's open ± 1σ / 2σ (the Stats expected range).
    const dailyCloses: number[] = [];
    let todayOpen = NaN;
    const today = Math.floor(last.t / DAY);
    for (let i = 0; i < n; i++) {
      const dd = Math.floor(bars[i].t / DAY);
      if (i + 1 === n || Math.floor(bars[i + 1].t / DAY) !== dd) if (dd < today) dailyCloses.push(bars[i].c);
      if (dd === today && !ok(todayOpen)) todayOpen = bars[i].o;
    }
    const ds = dailySigma(dailyCloses);
    if (ok(ds) && ok(todayOpen)) {
      for (const [m, tag] of [
        [1, 'Daily +1σ'],
        [-1, 'Daily −1σ'],
        [2, 'Daily +2σ'],
        [-2, 'Daily −2σ'],
      ] as const)
        raw.push({ p: todayOpen * Math.exp(m * ds), tag, w: Math.abs(m) === 2 ? 1.2 : 1 });
    }
    raw.sort((x, y) => x.p - y.p);
    const tol = o.mergeAtr * a;
    for (const r of raw) {
      if (!ok(r.p)) continue;
      const z = pois[pois.length - 1];
      if (z && r.p - z.hi <= tol) {
        z.hi = Math.max(z.hi, r.p);
        if (!z.tags.includes(r.tag)) z.tags.push(r.tag);
        z.score += r.w;
      } else pois.push({ lo: r.p, hi: r.p, mid: r.p, tags: [r.tag], score: r.w, side: 'above' });
    }
    for (const z of pois) {
      z.mid = (z.lo + z.hi) / 2;
      // Give single-price zones a visible height of ± 0.1 ATR.
      if (z.hi - z.lo < 0.2 * a) {
        z.lo = z.mid - 0.1 * a;
        z.hi = z.mid + 0.1 * a;
      }
      z.side = z.mid >= last.c ? 'above' : 'below';
      z.score = Math.round(z.score * 10) / 10;
    }
  }
  return { score, extremes, reversals, pois, lastVotes: n ? votesAt(n - 1, c, bars, hasFlow) : [], hurst: H, er, vwap: c.vwap, vwapSd: c.sd };
}
