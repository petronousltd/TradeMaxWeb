/**
 * News impact engine: what each economic release did to an asset, measured on 1-minute candles, the traps it set, how
 * fast the turbulence decayed, and forecasts for upcoming releases from the measured history. Pure and DOM-free; used
 * by the News tab and the news-zones chart indicator (src/ui/newsMount.ts).
 *
 * Definitions (prices in natural log, so moves are comparable across assets):
 *  - Release price P0 = the open of the first 1m candle at or after the release time.
 *  - Normal volatility σ = standard deviation of 1m log returns over [release − preMin, release − gapMin) (the minutes
 *    just before are excluded: positioning distorts them). Needs ≥ 30 returns.
 *  - Move at h minutes: Δh = ln(C_h / P0), C_h = close of the last candle closed by release + h; score zh = Δh / (σ√h)
 *    (a random walk scales with √h, so zh is "how many normal h-minute moves").
 *  - Impulse direction d = sign(Δ5) if |z5| ≥ noneZ, else sign(Δ15) if |z15| ≥ noneZ, else 0 (no reaction).
 *  - Excursions in the first spikeMin minutes: up = ln(max high / P0), down = ln(P0 / min low), scored with σ√spikeMin.
 *  - Range ratio = range 30 min after ÷ range 30 min before; volatility ratio = σ of the hour after ÷ σ before.
 *  - Volatility decay: |1m return| / σ after the release is fitted as 1 + A·e^(−t/τ) (log-linear least squares on the
 *    excess); half-life = τ·ln 2 minutes — how fast the release's turbulence fades back to normal.
 * Traps (each measured, never guessed):
 *  - Spike-and-reverse: the extreme within spikeMin is ≥ spikeZ (σ√spikeMin) from P0 and, within revMin, a candle
 *    closes beyond P0 on the other side by ≥ revFrac of the spike. Bull trap when the spike was up.
 *  - Fake breakout: a close outside the pre-release rangeMin range within spikeMin that is also ≥ spikeZ (σ√spikeMin)
 *    from P0, then a close back inside on the other side of P0 within revMin.
 *  - Two-sided stop run: both excursions ≥ spikeZ within spikeMin.
 * spikeZ = 2.5 keeps false alarms rare: a pure random walk reaches 2.5σ√T within T minutes with probability
 * 2·(1 − Φ(2.5)) ≈ 1.2 % per side (the reflection principle).
 * Forecasts for an upcoming release (from the same event type's measured history on the asset): expected |15-minute
 * move| = median |z15| × σ_now × √15 (a price band), and P(trap) / P(continuation) as Beta-Binomial posteriors (a
 * uniform prior) with 90 % credible intervals — wide when the history is short.
 */
import type { CalendarEvent, Impact } from './calendar';

export interface NBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface NewsEvent extends CalendarEvent {
  /** Stable key: release time | currency | title. */
  id: string;
  /** Actual value when known (CSV import); the free weekly feed has none. */
  actual?: string;
}
export const eventId = (e: CalendarEvent) => `${e.ts}|${e.currency}|${e.title}`;
export const toNewsEvent = (e: CalendarEvent & { actual?: string }): NewsEvent => ({ ...e, id: eventId(e) });

export interface NewsOpts {
  preMin: number;
  gapMin: number;
  horizons: number[];
  spikeMin: number;
  revMin: number;
  rangeMin: number;
  spikeZ: number;
  revFrac: number;
  noneZ: number;
}
export const NEWS_DEFAULTS: NewsOpts = { preMin: 120, gapMin: 5, horizons: [1, 5, 15, 60], spikeMin: 15, revMin: 60, rangeMin: 30, spikeZ: 2.5, revFrac: 0.5, noneZ: 1 };

export type TrapKind = 'spike-reverse' | 'fake-break' | 'whipsaw';
export interface Trap {
  kind: TrapKind;
  /** The side that was trapped: +1 buyers (bull trap), −1 sellers (bear trap), 0 both. */
  side: 1 | -1 | 0;
  /** The trap's extreme and its confirming close. */
  tExt: number;
  pExt: number;
  tConf: number;
  pConf: number;
  score: number;
  text: string;
}
export interface Reaction {
  status: 'done' | 'live' | 'upcoming' | 'nodata';
  why?: string;
  p0?: number;
  sigma?: number;
  /** Per horizon (minutes): log move, price move, z-score. */
  moves: Record<number, { ret: number; pts: number; z: number }>;
  upZ?: number;
  dnZ?: number;
  up?: number;
  dn?: number;
  rangeRatio?: number;
  volRatio?: number;
  /** Volatility decay after the release: excess at the release (×σ) and half-life (minutes). */
  decay?: { a: number; halfLife: number; r2: number };
  dir: 1 | -1 | 0;
  continued?: boolean;
  preHi?: number;
  preLo?: number;
  traps: Trap[];
  trapScore: number;
  cls: 'none' | 'continuation' | 'reversal' | 'trap' | 'pending';
}

const ln = Math.log;
const stdev = (xs: number[]) => {
  const n = xs.length;
  if (n < 2) return NaN;
  const m = xs.reduce((a, b) => a + b, 0) / n;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
};
/** Index of the first bar with t ≥ x (bars sorted). */
export function lowerBound(bars: readonly NBar[], x: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].t < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}
/** Normal volatility σ (per minute, log) before time ts, or NaN. */
export function preSigma(bars: readonly NBar[], ts: number, o: NewsOpts = NEWS_DEFAULTS): number {
  const M = 60_000;
  const a = lowerBound(bars, ts - o.preMin * M);
  const b = lowerBound(bars, ts - o.gapMin * M);
  const rets: number[] = [];
  for (let k = Math.max(a + 1, 1); k < b; k++) if (bars[k].t - bars[k - 1].t <= 2 * M) rets.push(ln(bars[k].c / bars[k - 1].c));
  return rets.length >= 30 ? stdev(rets) : NaN;
}

/** Fits |return|/σ − 1 ≈ A·e^(−t/τ) over the first `mins` minutes after index r (log-linear least squares). */
export function fitDecay(bars: readonly NBar[], r: number, sigma: number, mins = 60): { a: number; halfLife: number; r2: number } | undefined {
  // 5-minute buckets of mean |return| / σ smooth single-candle noise.
  const xs: number[] = [];
  const ys: number[] = [];
  for (let s = 0; s < mins; s += 5) {
    let sum = 0;
    let n = 0;
    for (let k = r + s + 1; k <= r + s + 5 && k < bars.length; k++) {
      sum += Math.abs(ln(bars[k].c / bars[k - 1].c)) / sigma;
      n++;
    }
    if (!n) continue;
    // E|x| of a normal = σ·√(2/π): excess over that baseline.
    const ex = sum / n / Math.sqrt(2 / Math.PI) - 1;
    if (ex > 0.05) {
      xs.push(s + 2.5);
      ys.push(ln(ex));
    }
  }
  if (xs.length < 3) return undefined;
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  const slope = sxy / sxx;
  if (!(slope < 0)) return undefined; // no decay measurable
  const tau = -1 / slope;
  return { a: Math.exp(my - slope * mx), halfLife: tau * Math.LN2, r2: syy > 0 ? (sxy * sxy) / (sxx * syy) : 0 };
}

/** Measures one release on 1-minute bars (sorted by time). `now` decides upcoming / live. */
export function measureReaction(bars: readonly NBar[], ts: number, now: number, o: NewsOpts = NEWS_DEFAULTS): Reaction {
  const M = 60_000;
  const empty = (status: Reaction['status'], why?: string): Reaction => ({ status, why, moves: {}, dir: 0, traps: [], trapScore: 0, cls: status === 'upcoming' ? 'pending' : 'none' });
  if (now < ts) return empty('upcoming');
  const r = lowerBound(bars, ts);
  if (r >= bars.length || bars[r].t - ts > 3 * M) return empty('nodata', 'no candle at the release (market closed or no history loaded)');
  const p0 = bars[r].o;
  const sigma = preSigma(bars, ts, o);
  if (!(sigma > 0)) return empty('nodata', 'not enough candles before the release to measure normal volatility');
  const closeBy = (h: number) => {
    const end = ts + h * M;
    const j = lowerBound(bars, end) - 1;
    return j >= r && bars[j].t + M <= end + 1 && end <= now ? bars[j].c : undefined;
  };
  const moves: Reaction['moves'] = {};
  for (const h of o.horizons) {
    const c = closeBy(h);
    if (c === undefined) continue;
    const ret = ln(c / p0);
    moves[h] = { ret, pts: c - p0, z: ret / (sigma * Math.sqrt(h)) };
  }
  const lastH = Math.max(...o.horizons);
  const live = !moves[lastH];
  const sEnd = lowerBound(bars, ts + o.spikeMin * M);
  let hi = -Infinity;
  let lo = Infinity;
  let iHi = r;
  let iLo = r;
  for (let k = r; k < sEnd; k++) {
    if (bars[k].h > hi) [hi, iHi] = [bars[k].h, k];
    if (bars[k].l < lo) [lo, iLo] = [bars[k].l, k];
  }
  const unitS = sigma * Math.sqrt(o.spikeMin);
  const up = Number.isFinite(hi) ? ln(hi / p0) : 0;
  const dn = Number.isFinite(lo) ? ln(p0 / lo) : 0;
  const upZ = up / unitS;
  const dnZ = dn / unitS;
  const pr = lowerBound(bars, ts - o.rangeMin * M);
  let preHi = -Infinity;
  let preLo = Infinity;
  for (let k = pr; k < r; k++) {
    preHi = Math.max(preHi, bars[k].h);
    preLo = Math.min(preLo, bars[k].l);
  }
  const postEnd = lowerBound(bars, ts + o.rangeMin * M);
  let poHi = -Infinity;
  let poLo = Infinity;
  for (let k = r; k < postEnd; k++) {
    poHi = Math.max(poHi, bars[k].h);
    poLo = Math.min(poLo, bars[k].l);
  }
  const rangeRatio = Number.isFinite(preHi) && preHi > preLo && Number.isFinite(poHi) ? (poHi - poLo) / (preHi - preLo) : undefined;
  const post: number[] = [];
  const vEnd = lowerBound(bars, ts + 60 * M);
  for (let k = r + 1; k < vEnd; k++) if (bars[k].t - bars[k - 1].t <= 2 * M) post.push(ln(bars[k].c / bars[k - 1].c));
  const volRatio = post.length >= 10 ? stdev(post) / sigma : undefined;
  const decay = !live ? fitDecay(bars, r, sigma) : undefined;
  const z5 = moves[5]?.z;
  const z15 = moves[15]?.z;
  const dir: 1 | -1 | 0 = z5 !== undefined && Math.abs(z5) >= o.noneZ ? (z5 > 0 ? 1 : -1) : z15 !== undefined && Math.abs(z15) >= o.noneZ ? (z15 > 0 ? 1 : -1) : 0;
  const m60 = moves[lastH];
  const continued = dir !== 0 && m60 ? Math.sign(m60.ret) === dir : undefined;
  const traps: Trap[] = [];
  const rEnd = Math.min(lowerBound(bars, ts + o.revMin * M), lowerBound(bars, now));
  const fmt = (x: number) => (Math.abs(x) >= 100 ? x.toFixed(2) : Number(x.toPrecision(6)).toString());
  for (const sd of [1, -1] as const) {
    const ext = sd === 1 ? up : dn;
    const z = sd === 1 ? upZ : dnZ;
    if (z < o.spikeZ) continue;
    const iExt = sd === 1 ? iHi : iLo;
    const need = o.revFrac * ext;
    for (let k = iExt + 1; k < rEnd; k++) {
      const back = sd === 1 ? ln(p0 / bars[k].c) : ln(bars[k].c / p0);
      if (back >= need) {
        traps.push({
          kind: 'spike-reverse',
          side: sd,
          tExt: bars[iExt].t,
          pExt: sd === 1 ? hi : lo,
          tConf: bars[k].t,
          pConf: bars[k].c,
          score: Math.min(100, Math.round(((ext + back) / ext) * 50)),
          text: `${sd === 1 ? 'Bull' : 'Bear'} trap: spiked ${z.toFixed(1)}σ ${sd === 1 ? 'up' : 'down'} to ${fmt(sd === 1 ? hi : lo)}, then closed ${fmt(bars[k].c)}, back through the release price ${fmt(p0)} by ${Math.round((back / ext) * 100)} % of the spike`,
        });
        break;
      }
    }
  }
  if (Number.isFinite(preHi) && preHi > preLo) {
    for (let k = r; k < Math.min(sEnd, rEnd); k++) {
      const c = bars[k].c;
      const sd = c > preHi ? 1 : c < preLo ? -1 : 0;
      if (!sd || Math.abs(Math.log(c / p0)) < o.spikeZ * unitS) continue;
      for (let q = k + 1; q < rEnd; q++) {
        const cq = bars[q].c;
        if (cq <= preHi && cq >= preLo && (cq - p0) * sd < 0) {
          traps.push({
            kind: 'fake-break',
            side: sd as 1 | -1,
            tExt: bars[k].t,
            pExt: c,
            tConf: bars[q].t,
            pConf: cq,
            score: Math.min(100, Math.round(50 + (Math.abs(cq - p0) / (preHi - preLo)) * 100)),
            text: `Fake breakout: closed ${sd === 1 ? 'above' : 'below'} the pre-news range ${fmt(preLo)}–${fmt(preHi)}, then back inside and ${sd === 1 ? 'below' : 'above'} the release price`,
          });
          break;
        }
      }
      break;
    }
  }
  if (upZ >= o.spikeZ && dnZ >= o.spikeZ)
    traps.push({
      kind: 'whipsaw',
      side: 0,
      tExt: bars[Math.min(iHi, iLo)].t,
      pExt: iHi < iLo ? hi : lo,
      tConf: bars[Math.max(iHi, iLo)].t,
      pConf: iHi < iLo ? lo : hi,
      score: Math.min(100, Math.round(Math.min(upZ, dnZ) * 25)),
      text: `Two-sided stop run: ${upZ.toFixed(1)}σ up and ${dnZ.toFixed(1)}σ down within ${o.spikeMin} minutes`,
    });
  traps.sort((x, y) => y.score - x.score);
  const cls: Reaction['cls'] = live && !traps.length ? 'pending' : traps.length ? 'trap' : dir === 0 ? 'none' : continued === false ? 'reversal' : 'continuation';
  return { status: live ? 'live' : 'done', p0, sigma, moves, up, dn, upZ, dnZ, rangeRatio, volRatio, decay, dir, continued, preHi, preLo, traps, trapScore: traps[0]?.score ?? 0, cls };
}

// ── Assets and currencies ──

/** Which currencies move an asset, and the sign: +1 when that currency strengthening lifts the asset. */
export function assetCurrencies(symbol: string): Array<{ cur: string; sign: 1 | -1 }> {
  const s = symbol.toUpperCase().replace(/^FRX/, '').replace(/^T(?=[A-Z]{6}$)/, '').replace(/[^A-Z0-9]/g, '');
  const CUR = ['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'NZD', 'CAD', 'CHF', 'CNY', 'CNH'];
  if (/^(XAU|XAG|XPT|XPD|GOLD|SILVER)/.test(s)) return [{ cur: 'USD', sign: -1 }];
  if (/^(BTC|ETH|SOL|XRP|LTC|ADA|DOT|ETC|DOGE|BNB|AVAX|LINK)/.test(s)) return [{ cur: 'USD', sign: -1 }];
  if (/US500|SPX|SP500|NAS|NDX|US100|US30|DJI|DOW|USTEC/.test(s)) return [{ cur: 'USD', sign: 1 }];
  if (/GER|DE40|DAX|EU50|STOXX|FRA40/.test(s)) return [{ cur: 'EUR', sign: 1 }];
  if (/UK100|FTSE/.test(s)) return [{ cur: 'GBP', sign: 1 }];
  if (/JP225|NIK/.test(s)) return [{ cur: 'JPY', sign: -1 }];
  if (/^(WTI|BRENT|USOIL|UKOIL|OIL)/.test(s)) return [{ cur: 'USD', sign: -1 }];
  const base = s.slice(0, 3);
  const quote = s.slice(3, 6);
  if (CUR.includes(base) && CUR.includes(quote)) return [
    { cur: base, sign: 1 },
    { cur: quote, sign: -1 },
  ];
  return [];
}
/** Synthetic indices (random-generated prices) do not react to news. */
export const isSynthetic = (symbol: string) => /^(R_|1HZ|BOOM|CRASH|JD|STPRNG|RDBEAR|RDBULL|STEPRNG)/i.test(symbol);

// ── Surprise (needs actual + forecast) ──

const LOWER_BETTER = /unemployment|jobless|claimant|claims|deficit|inventor/i;
/** "2.5%", "-0.3", "215K", "1.2M", "3.4B", "<0.1%" → number (K/M/B/T scaled). */
export function parseNum(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const m = /(-?\d+(?:\.\d+)?)\s*([KMBT%])?/i.exec(s.replace(/,/g, ''));
  if (!m) return undefined;
  const v = Number(m[1]);
  const k = (m[2] ?? '').toUpperCase();
  return k === 'K' ? v * 1e3 : k === 'M' ? v * 1e6 : k === 'B' ? v * 1e9 : k === 'T' ? v * 1e12 : v;
}
/** Surprise for the currency: +1 better than forecast (currency-positive), −1 worse, 0 in line. */
export function surprise(e: NewsEvent): { diff: number; sign: 1 | -1 | 0 } | undefined {
  const a = parseNum(e.actual);
  const f = parseNum(e.forecast);
  if (a === undefined || f === undefined) return undefined;
  const diff = a - f;
  const good = LOWER_BETTER.test(e.title) ? -diff : diff;
  return { diff, sign: good > 0 ? 1 : good < 0 ? -1 : 0 };
}

// ── Statistics ──

/** Wilson 95 % interval for k successes in n. */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
/** Beta(1+k, 1+n−k) posterior mean and a 90 % interval (normal approximation of the Beta, clamped). */
export function betaPost(k: number, n: number): { mean: number; lo: number; hi: number } {
  const a = 1 + k;
  const b = 1 + n - k;
  const mean = a / (a + b);
  const sd = Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)));
  return { mean, lo: Math.max(0, mean - 1.645 * sd), hi: Math.min(1, mean + 1.645 * sd) };
}
export const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
/** "Core CPI m/m (Dec)" → "Core CPI m/m": the event type used for grouping. */
export const eventType = (title: string) => title.replace(/\s*\([^)]*\)\s*$/, '').trim();
export const typeKey = (e: CalendarEvent) => `${e.currency} ${eventType(e.title)}`;

export interface TypeStats {
  key: string;
  currency: string;
  n: number;
  meanAbsZ15: number;
  medAbsZ15: number;
  medPts15: number;
  contRate: number;
  contCI: [number, number];
  contN: number;
  trapRate: number;
  trapCI: [number, number];
  traps: number;
  meanRange: number;
  medHalfLife: number;
}
export function typeStats(rows: Array<{ ev: NewsEvent; re: Reaction }>): TypeStats[] {
  const g = new Map<string, Array<{ ev: NewsEvent; re: Reaction }>>();
  for (const x of rows) {
    if (x.re.status !== 'done') continue;
    const k = typeKey(x.ev);
    if (!g.has(k)) g.set(k, []);
    g.get(k)!.push(x);
  }
  return [...g].map(([key, xs]) => {
    const z = xs.map((x) => Math.abs(x.re.moves[15]?.z ?? 0));
    const dird = xs.filter((x) => x.re.dir !== 0 && x.re.continued !== undefined);
    const cont = dird.filter((x) => x.re.continued).length;
    const trapped = xs.filter((x) => x.re.traps.length).length;
    const rr = xs.map((x) => x.re.rangeRatio).filter((v): v is number => v !== undefined && Number.isFinite(v));
    const hl = xs.map((x) => x.re.decay?.halfLife).filter((v): v is number => v !== undefined && Number.isFinite(v));
    return {
      key,
      currency: xs[0].ev.currency,
      n: xs.length,
      meanAbsZ15: z.reduce((a, b) => a + b, 0) / z.length,
      medAbsZ15: median(z),
      medPts15: median(xs.map((x) => Math.abs(x.re.moves[15]?.pts ?? 0))),
      contRate: dird.length ? cont / dird.length : NaN,
      contCI: wilson(cont, dird.length),
      contN: dird.length,
      trapRate: trapped / xs.length,
      trapCI: wilson(trapped, xs.length),
      traps: trapped,
      meanRange: rr.length ? rr.reduce((a, b) => a + b, 0) / rr.length : NaN,
      medHalfLife: median(hl),
    };
  });
}

export interface Forecast {
  /** Same-type history used (n) and whether it falls back to all releases of the impact level. */
  n: number;
  basis: 'type' | 'impact' | 'none';
  /** Expected |15-minute move|: in σ units and as a price band around the current price. */
  absZ15: number;
  band15: number;
  pTrap: { mean: number; lo: number; hi: number };
  pCont: { mean: number; lo: number; hi: number };
  halfLife: number;
}
/** Forecast for an upcoming release from the measured history (same type on this asset; else same impact level). */
export function forecastFor(ev: NewsEvent, history: Array<{ ev: NewsEvent; re: Reaction }>, sigmaNow: number, priceNow: number): Forecast {
  const done = history.filter((x) => x.re.status === 'done' && x.ev.ts < ev.ts);
  let pool = done.filter((x) => typeKey(x.ev) === typeKey(ev));
  let basis: Forecast['basis'] = 'type';
  if (pool.length < 3) {
    pool = done.filter((x) => x.ev.impact === ev.impact);
    basis = pool.length ? 'impact' : 'none';
  }
  const z = pool.map((x) => Math.abs(x.re.moves[15]?.z ?? 0));
  const absZ15 = median(z);
  const trapped = pool.filter((x) => x.re.traps.length).length;
  const dird = pool.filter((x) => x.re.dir !== 0 && x.re.continued !== undefined);
  const hl = pool.map((x) => x.re.decay?.halfLife).filter((v): v is number => v !== undefined);
  return {
    n: pool.length,
    basis,
    absZ15,
    band15: Number.isFinite(absZ15) && sigmaNow > 0 ? priceNow * (Math.exp(absZ15 * sigmaNow * Math.sqrt(15)) - 1) : NaN,
    pTrap: betaPost(trapped, pool.length),
    pCont: betaPost(dird.filter((x) => x.re.continued).length, dird.length),
    halfLife: median(hl),
  };
}

export const IMPACT_COLOR: Record<Impact, string> = { High: '#ef5350', Medium: '#ffa726', Low: '#ffee58', Holiday: '#90a4ae' };

// ── CSV import (history with actual values) ──

/**
 * Parses a calendar CSV export: a header row with (case-insensitive) date + time (or datetime), currency, impact,
 * event (or title), actual, forecast, previous. Times are read as UTC unless they carry an offset.
 */
export function parseCalendarCsv(text: string): NewsEvent[] {
  const rows = text.split(/\r?\n/).filter((l) => l.trim());
  if (rows.length < 2) return [];
  const split = (l: string) => {
    const out: string[] = [];
    let cur = '';
    let q = false;
    for (const ch of l) {
      if (ch === '"') q = !q;
      else if ((ch === ',' || ch === ';' || ch === '\t') && !q) {
        out.push(cur.trim());
        cur = '';
      } else cur += ch;
    }
    out.push(cur.trim());
    return out;
  };
  const head = split(rows[0]).map((h) => h.toLowerCase());
  const col = (...names: string[]) => head.findIndex((h) => names.some((n) => h === n || h.includes(n)));
  const iDT = col('datetime', 'timestamp');
  const iD = iDT >= 0 ? -1 : col('date');
  const iT = iDT >= 0 ? -1 : col('time');
  const iC = col('currency', 'country', 'cur');
  const iI = col('impact', 'importance', 'volatility');
  const iE = col('event', 'title', 'name');
  const iA = col('actual');
  const iF = col('forecast', 'consensus');
  const iP = col('previous', 'prior');
  const out: NewsEvent[] = [];
  for (const l of rows.slice(1)) {
    const c = split(l);
    const dtStr = iDT >= 0 ? c[iDT] : `${c[iD] ?? ''} ${iT >= 0 ? (c[iT] ?? '') : ''}`.trim();
    const iso = /[zZ]$|[+-]\d\d:?\d\d$/.test(dtStr) ? dtStr : `${dtStr.replace(' ', 'T')}Z`;
    const ts = Date.parse(iso);
    const title = c[iE] ?? '';
    if (!Number.isFinite(ts) || !title) continue;
    const imp = (c[iI] ?? '').toLowerCase();
    const impact: Impact = /high|3|red/.test(imp) ? 'High' : /med|2|orange/.test(imp) ? 'Medium' : /hol/.test(imp) ? 'Holiday' : 'Low';
    out.push(toNewsEvent({ ts, title, currency: (c[iC] ?? '').toUpperCase().slice(0, 3), impact, forecast: c[iF] ?? '', previous: c[iP] ?? '', actual: iA >= 0 ? c[iA] : undefined }));
  }
  return out.sort((a, b) => a.ts - b.ts);
}

// ── Cause and effect: an event study against same-time control days ──

export interface EventStudy {
  /** |Δh| of the release and of the same minute on control days without a release. */
  observed: number;
  controls: number[];
  /** Abnormal move = observed − median control, and in control-σ units. */
  abnormal: number;
  effectZ: number;
  /** Empirical one-sided p-value: P(control ≥ observed), with the +1 correction. */
  pValue: number;
  /** Share of the h-minute variance the release adds: 1 − median control² / observed². */
  varShare: number;
}
/**
 * Compares the release's |h-minute move| with the same clock minute on up to `days` earlier days that had no release
 * of the asset's currencies within ±clearMin (the counterfactual: what this minute usually does).
 */
export function eventStudy(bars: readonly NBar[], ts: number, h: number, otherEvents: readonly number[], days = 20, clearMin = 90): EventStudy | undefined {
  const M = 60_000;
  const D = 24 * 60 * M;
  const moveAt = (t0: number) => {
    const r = lowerBound(bars, t0);
    if (r >= bars.length || bars[r].t - t0 > 2 * M) return undefined;
    const j = lowerBound(bars, t0 + h * M) - 1;
    if (j < r || t0 + h * M - (bars[j].t + M) > 2 * M) return undefined;
    return Math.abs(Math.log(bars[j].c / bars[r].o));
  };
  const observed = moveAt(ts);
  if (observed === undefined) return undefined;
  const controls: number[] = [];
  for (let k = 1; k <= days * 2 && controls.length < days; k++) {
    const t0 = ts - k * D;
    if (otherEvents.some((e) => Math.abs(e - t0) <= clearMin * M)) continue;
    const m = moveAt(t0);
    if (m !== undefined) controls.push(m);
  }
  if (controls.length < 5) return undefined;
  const med = median(controls);
  const sd = stdev(controls);
  const ge = controls.filter((c) => c >= observed).length;
  return { observed, controls, abnormal: observed - med, effectZ: sd > 0 ? (observed - med) / sd : 0, pValue: (ge + 1) / (controls.length + 1), varShare: observed > 0 ? Math.max(0, 1 - (med * med) / (observed * observed)) : 0 };
}

// ── Calculus: velocity and acceleration of price after the release ──

/**
 * Least-squares quadratic y(t) = a + b·t + c·t² of the log move in σ units over the first `mins` minutes:
 * velocity v0 = b (σ per minute at the release), acceleration = 2c, velocity at the end = b + 2c·mins.
 * Momentum is fading when the acceleration opposes the initial velocity.
 */
export function kinematics(bars: readonly NBar[], ts: number, sigma: number, mins = 15): { v0: number; vEnd: number; acc: number; fading: boolean } | undefined {
  const M = 60_000;
  const r = lowerBound(bars, ts);
  if (r >= bars.length) return undefined;
  const p0 = bars[r].o;
  const tt: number[] = [];
  const ys: number[] = [];
  for (let k = r; k < bars.length && bars[k].t < ts + mins * M; k++) {
    tt.push((bars[k].t - ts) / M + 1);
    ys.push(Math.log(bars[k].c / p0) / sigma);
  }
  if (tt.length < 5) return undefined;
  const S = [0, 0, 0, 0, 0];
  const T = [0, 0, 0];
  for (let i = 0; i < tt.length; i++) {
    for (let p = 0; p < 5; p++) S[p] += tt[i] ** p;
    for (let p = 0; p < 3; p++) T[p] += ys[i] * tt[i] ** p;
  }
  const A = [
    [S[0], S[1], S[2]],
    [S[1], S[2], S[3]],
    [S[2], S[3], S[4]],
  ];
  const det = (m: number[][]) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const d = det(A);
  if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return undefined;
  const col = (j: number) => A.map((row, i) => row.map((v, k) => (k === j ? T[i] : v)));
  const b = det(col(1)) / d;
  const c = det(col(2)) / d;
  const acc = 2 * c;
  return { v0: b, vEnd: b + acc * mins, acc, fading: b !== 0 && Math.sign(acc) === -Math.sign(b) };
}

// ── Correlation ──

export function pearson(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return NaN;
  const mx = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  const my = ys.slice(0, n).reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}
const ranks = (xs: readonly number[]) => {
  const idx = xs.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array<number>(xs.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
};
export const spearman = (xs: readonly number[], ys: readonly number[]) => pearson(ranks(xs), ranks(ys));
/** Two-sided p-value of a correlation r over n points (t statistic with a normal approximation of its tail). */
export function corrP(r: number, n: number): number {
  if (!Number.isFinite(r) || n < 4) return NaN;
  const t = Math.abs(r) * Math.sqrt((n - 2) / Math.max(1e-12, 1 - r * r));
  const z = (t * (1 - 1 / (4 * (n - 2)))) / Math.sqrt(1 + (t * t) / (2 * (n - 2)));
  const a = z / Math.SQRT2;
  const k = 1 / (1 + 0.3275911 * a);
  const erf = 1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-a * a);
  return 1 - erf;
}

// ── The neural model: a single-neuron (logistic) trap predictor, validated leave-one-out ──

export interface LogitModel {
  w: number[];
  b: number;
  mu: number[];
  sd: number[];
}
const sigm = (x: number) => 1 / (1 + Math.exp(-x));
/** Trains a logistic neuron with L2 regularisation by gradient descent on standardised features. */
export function trainLogit(X: readonly number[][], y: readonly number[], l2 = 0.5, iters = 400, lr = 0.2): LogitModel {
  const d = X[0]?.length ?? 0;
  const mu = Array.from({ length: d }, (_, j) => X.reduce((a, r) => a + r[j], 0) / X.length);
  const sd = Array.from({ length: d }, (_, j) => Math.sqrt(X.reduce((a, r) => a + (r[j] - mu[j]) ** 2, 0) / X.length) || 1);
  const Z = X.map((r) => r.map((v, j) => (v - mu[j]) / sd[j]));
  const w = new Array<number>(d).fill(0);
  let b = 0;
  for (let it = 0; it < iters; it++) {
    const gw = new Array<number>(d).fill(0);
    let gb = 0;
    for (let i = 0; i < Z.length; i++) {
      const e = sigm(Z[i].reduce((a, v, j) => a + v * w[j], b)) - y[i];
      for (let j = 0; j < d; j++) gw[j] += e * Z[i][j];
      gb += e;
    }
    for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / Z.length + (l2 * w[j]) / Z.length);
    b -= (lr * gb) / Z.length;
  }
  return { w, b, mu, sd };
}
export const predictLogit = (m: LogitModel, x: readonly number[]) => sigm(x.reduce((a, v, j) => a + ((v - m.mu[j]) / m.sd[j]) * m.w[j], m.b));
/** Leave-one-out accuracy and Brier score of the neuron vs always predicting the base rate. */
export function looLogit(X: readonly number[][], y: readonly number[]): { acc: number; base: number; brier: number; brierBase: number } {
  let hit = 0;
  let br = 0;
  let brB = 0;
  for (let i = 0; i < X.length; i++) {
    const Xi = X.filter((_, k) => k !== i);
    const yi = y.filter((_, k) => k !== i);
    const p = predictLogit(trainLogit(Xi, yi), X[i]);
    const base = yi.reduce((a, b) => a + b, 0) / yi.length;
    if ((p >= 0.5 ? 1 : 0) === y[i]) hit++;
    br += (p - y[i]) ** 2;
    brB += (base - y[i]) ** 2;
  }
  const rate = y.reduce((a, b) => a + b, 0) / y.length;
  return { acc: hit / X.length, base: Math.max(rate, 1 - rate), brier: br / X.length, brierBase: brB / X.length };
}
/** The neuron's features: impact, log pre-release σ, pre-range in σ units, hour of day (sin, cos). */
export function trapFeatures(ev: NewsEvent, re: Reaction): number[] {
  const d = new Date(ev.ts);
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  const imp = ev.impact === 'High' ? 3 : ev.impact === 'Medium' ? 2 : 1;
  const preR = re.preHi !== undefined && re.preLo !== undefined && re.sigma ? Math.log(re.preHi / re.preLo) / re.sigma : 0;
  return [imp, Math.log(Math.max(re.sigma ?? 1e-9, 1e-9)), preR, Math.sin((2 * Math.PI * h) / 24), Math.cos((2 * Math.PI * h) / 24)];
}
