/**
 * "3X+ potential" analysis for DEX tokens. Statistically honest by design: nobody can know a 3× in advance, so this
 * module produces
 *  1. a transparent heuristic score (0–100) made of signed parts with reasons (`pumpScore`), from the pair snapshot
 *     (DexScreener / GeckoTerminal), OHLCV and the deep security scan;
 *  2. an empirical base rate (`setupStudy`): over the OHLCV of other listed pools, how often a setup that looked like
 *     this one (same candle-feature buckets) reached a ≥ target× peak within N days, the median time to that peak, and
 *     a Wilson 95% interval — with the sample size, so a small N is visible;
 *  3. an exit plan (`exitPlan`): ATR / structure stop, take-profit ladder, trailing and time stops, and a
 *     liquidity-based position cap (price impact ≈ size / (liquidity / 2)).
 * Screening maths, not a forecast and not financial advice. Pure, no I/O.
 */
import type { Part } from './scoring';
import type { Candle, Security, TokenPair, Win } from './parsers';

const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
const r1 = (x: number) => Math.round(x * 10) / 10;
const fin = (x: number) => Number.isFinite(x);

export function median(xs: readonly number[]): number {
  const s = xs.filter(fin).slice().sort((a, b) => a - b);
  if (!s.length) return NaN;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Wilson score interval (95%) for k successes in n trials, as fractions 0..1. */
export function wilson(k: number, n: number, z = 1.96): { lo: number; hi: number } {
  if (n <= 0) return { lo: 0, hi: 1 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const w = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { lo: Math.max(0, (c - w) / d), hi: Math.min(1, (c + w) / d) };
}

/** Wilder ATR over the last `n` bars ending at index `end` (inclusive). NaN when too few bars. */
export function atr(c: readonly Candle[], n = 14, end = c.length - 1): number {
  if (end < 1) return NaN;
  const start = Math.max(1, end - n * 3);
  let a = NaN;
  let cnt = 0;
  for (let i = start; i <= end; i++) {
    const tr = Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
    cnt++;
    a = Number.isNaN(a) ? tr : cnt <= n ? a + (tr - a) / cnt : (a * (n - 1) + tr) / n;
  }
  return a;
}

// ── Candle features (used both for the live token and the historical study) ──────────────────────────────────

export interface CandleFeatures {
  /** Return over the last `win` bars, percent. */
  ret: number;
  /** Volume of the last `win` bars ÷ average `win`-bar volume over the `3·win` bars before. */
  surge: number;
  /** ATR(14) as percent of the close. */
  atrPct: number;
  /** Drop from the highest high of the last `3·win` bars, percent. */
  dd: number;
}

/** Features at bar `i` (inclusive) with a `win`-bar window (24 for hourly candles = one day). Needs 4·win bars. */
export function candleFeaturesAt(c: readonly Candle[], i: number, win = 24): CandleFeatures | undefined {
  if (i < win * 4 - 1 || i >= c.length) return undefined;
  const close = c[i].c;
  const base = c[i - win].c;
  if (!(close > 0) || !(base > 0)) return undefined;
  let vNow = 0;
  for (let k = i - win + 1; k <= i; k++) vNow += c[k].v;
  let vPrev = 0;
  for (let k = i - win * 4 + 1; k <= i - win; k++) vPrev += c[k].v;
  const prevAvg = vPrev / 3;
  let hi = 0;
  for (let k = i - win * 3 + 1; k <= i; k++) hi = Math.max(hi, c[k].h);
  const a = atr(c, 14, i);
  return {
    ret: (close / base - 1) * 100,
    surge: prevAvg > 0 ? vNow / prevAvg : vNow > 0 ? 10 : 1,
    atrPct: fin(a) ? (a / close) * 100 : 0,
    dd: hi > 0 ? Math.max(0, ((hi - close) / hi) * 100) : 0,
  };
}

export const featuresNow = (c: readonly Candle[], win = 24) => candleFeaturesAt(c, c.length - 1, win);

/** Bucket ids per feature: same bucket = "similar setup". */
export function bucketsOf(f: CandleFeatures): { ret: number; surge: number; atr: number; dd: number } {
  const b = (x: number, edges: number[]) => edges.filter((e) => x >= e).length;
  return { ret: b(f.ret, [-20, 0, 20, 60]), surge: b(f.surge, [1, 2, 4]), atr: b(f.atrPct, [3, 8]), dd: b(f.dd, [15, 40]) };
}

export const RET_BUCKETS = ['< −20%', '−20…0%', '0…+20%', '+20…+60%', '> +60%'];
export const SURGE_BUCKETS = ['< 1×', '1–2×', '2–4×', '> 4×'];
export const ATR_BUCKETS = ['< 3%', '3–8%', '> 8%'];
export const DD_BUCKETS = ['< 15%', '15–40%', '> 40%'];

// ── Historical study ──────────────────────────────────────────────────────────────────────────────────────────

export interface StudyOpts {
  /** Peak multiple that counts as a hit (default 3). */
  target?: number;
  /** Look-ahead horizon in bars (default 7 days of hourly bars = 168). */
  horizonBars?: number;
  /** Bars per day (24 for hourly candles). */
  barsPerDay?: number;
  /** Feature window in bars (24). */
  win?: number;
  /** Bars between samples within one series (default 24): limits overlap / autocorrelation. */
  step?: number;
  /** Below this many matches the bucket match is relaxed to return + volume surge (then, below 10, to return only). */
  minStrict?: number;
}

export interface StudyResult {
  /** Similar setups found (the denominator). */
  n: number;
  hits: number;
  /** hits / n (NaN when n = 0). */
  hitRate: number;
  ci: { lo: number; hi: number };
  /** Median days from the setup to the ≥ target peak, hits only. */
  medianDaysToPeak: number;
  /** Median best multiple reached within the horizon, all matches. */
  medianPeak: number;
  /** Median worst drawdown (percent) before the peak / within the horizon, all matches. */
  medianMaxDd: number;
  /** Every setup in the sample (any features), for context. */
  base: { n: number; hits: number; hitRate: number };
  /** strict = all four buckets matched; relaxed = return + volume surge; loose = 24h return only; none = no features. */
  match: 'strict' | 'relaxed' | 'loose' | 'none';
  seriesUsed: number;
  target: number;
  horizonDays: number;
}

interface Sample {
  key: { ret: number; surge: number; atr: number; dd: number };
  hit: boolean;
  peak: number;
  barsToHit: number;
  maxDd: number;
}

/** One series' samples: at each step, features then the forward outcome within the horizon. */
export function samplesOf(c: readonly Candle[], o: Required<StudyOpts>): Sample[] {
  const out: Sample[] = [];
  for (let i = o.win * 4 - 1; i + o.horizonBars < c.length; i += o.step) {
    const f = candleFeaturesAt(c, i, o.win);
    if (!f) continue;
    const entry = c[i].c;
    let peak = 0;
    let barsToHit = -1;
    let lo = entry;
    let ddBeforeHit = 0;
    for (let k = i + 1; k <= i + o.horizonBars; k++) {
      peak = Math.max(peak, c[k].h / entry);
      lo = Math.min(lo, c[k].l);
      if (barsToHit < 0) ddBeforeHit = Math.max(ddBeforeHit, (1 - lo / entry) * 100);
      if (barsToHit < 0 && c[k].h >= entry * o.target) barsToHit = k - i;
    }
    out.push({ key: bucketsOf(f), hit: barsToHit >= 0, peak, barsToHit, maxDd: ddBeforeHit });
  }
  return out;
}

const DEF_STUDY: Required<StudyOpts> = { target: 3, horizonBars: 168, barsPerDay: 24, win: 24, step: 24, minStrict: 20 };

/**
 * How often setups like `current` reached ≥ target× within the horizon, over `series` (oldest-first candles per
 * pool, same timeframe as `barsPerDay`). Survivorship caveat: pools still listed today are biased toward survivors.
 */
export function setupStudy(series: ReadonlyArray<readonly Candle[]>, current: CandleFeatures | undefined, opts: StudyOpts = {}): StudyResult {
  const o = { ...DEF_STUDY, ...opts };
  const all: Sample[] = [];
  let used = 0;
  for (const s of series) {
    const sm = samplesOf(s, o);
    if (sm.length) used++;
    all.push(...sm);
  }
  const baseHits = all.filter((x) => x.hit).length;
  let match: StudyResult['match'] = 'none';
  let sel: Sample[] = [];
  if (current) {
    const k = bucketsOf(current);
    sel = all.filter((x) => x.key.ret === k.ret && x.key.surge === k.surge && x.key.atr === k.atr && x.key.dd === k.dd);
    match = 'strict';
    if (sel.length < o.minStrict) {
      sel = all.filter((x) => x.key.ret === k.ret && x.key.surge === k.surge);
      match = 'relaxed';
    }
    if (sel.length < Math.min(10, o.minStrict)) {
      sel = all.filter((x) => x.key.ret === k.ret);
      match = 'loose';
    }
  }
  const hits = sel.filter((x) => x.hit);
  return {
    n: sel.length,
    hits: hits.length,
    hitRate: sel.length ? hits.length / sel.length : NaN,
    ci: wilson(hits.length, sel.length),
    medianDaysToPeak: median(hits.map((x) => x.barsToHit / o.barsPerDay)),
    medianPeak: median(sel.map((x) => x.peak)),
    medianMaxDd: median(sel.map((x) => x.maxDd)),
    base: { n: all.length, hits: baseHits, hitRate: all.length ? baseHits / all.length : NaN },
    match,
    seriesUsed: used,
    target: o.target,
    horizonDays: o.horizonBars / o.barsPerDay,
  };
}

/** Plain-language caption for a study ("based on N past setups", with a small-sample warning). */
export function studyCaption(s: StudyResult): string {
  if (s.match === 'none') return 'Not enough candle history on this token to compare it with past setups.';
  if (!s.n) return `No similar past setup in ${s.base.n} samples from ${s.seriesUsed} pools — no base rate.`;
  const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
  const small = s.n < 30 ? ` Small sample (N = ${s.n}): treat as a rough hint only.` : '';
  const days = fin(s.medianDaysToPeak) ? ` Median time to the peak: ${s.medianDaysToPeak.toFixed(1)} d.` : '';
  return `Based on ${s.n} past setups (${s.match} match, ${s.seriesUsed} pools): ${pct(s.hitRate)} reached ≥ ${s.target}× within ${s.horizonDays} d (95% CI ${pct(s.ci.lo)}–${pct(s.ci.hi)}; all setups: ${pct(s.base.hitRate)}).${days}${small}`;
}

// ── Pair features and the heuristic score ─────────────────────────────────────────────────────────────────────

export interface PumpFeatures {
  ageH: number;
  liq: number;
  mcap: number;
  fdv: number;
  /** Market cap (or FDV) ÷ liquidity. */
  mcapLiq: number;
  /** 24h volume ÷ liquidity. */
  turnover: number;
  /** Buy share of transactions per window, 0..1 (NaN = no trades). */
  buyShare: Record<Win, number>;
  /** m5 change × 12 vs 1h change, 1h × 6 vs 6h: positive = accelerating. */
  accelShort: number;
  accelLong: number;
  candles?: CandleFeatures;
  /** Last close ÷ first open in the candle history (distance from launch / first known price). */
  fromLaunch?: number;
  top10Pct?: number;
  lpLockedPct?: number;
}

export function pumpFeatures(p: TokenPair, candles: readonly Candle[] = [], sec?: Security, now = Date.now()): PumpFeatures {
  const share = {} as Record<Win, number>;
  for (const w of ['m5', 'h1', 'h6', 'h24'] as Win[]) {
    const t = p.buys[w] + p.sells[w];
    share[w] = t > 0 ? p.buys[w] / t : NaN;
  }
  const cap = p.mcap || p.fdv;
  const first = candles[0];
  const last = candles[candles.length - 1];
  return {
    ageH: p.createdAt > 0 ? Math.max(0, (now - p.createdAt) / 3_600_000) : NaN,
    liq: p.liquidityUsd,
    mcap: p.mcap,
    fdv: p.fdv,
    mcapLiq: p.liquidityUsd > 0 && cap > 0 ? cap / p.liquidityUsd : NaN,
    turnover: p.liquidityUsd > 0 ? p.vol.h24 / p.liquidityUsd : NaN,
    buyShare: share,
    accelShort: p.chg.m5 * 12 - p.chg.h1,
    accelLong: p.chg.h1 * 6 - p.chg.h6,
    candles: candles.length >= 96 ? featuresNow(candles) : undefined,
    fromLaunch: first && last && first.o > 0 ? last.c / first.o : undefined,
    top10Pct: sec?.top10Pct,
    lpLockedPct: sec?.lpLockedPct,
  };
}

export interface PumpScore {
  score: number;
  /** Band word for the score. */
  band: 'low' | 'moderate' | 'elevated' | 'high';
  parts: Part[];
  /** Hard blocks (honeypot, unsellable …): score is capped at 5. */
  blocks: string[];
  features: PumpFeatures;
}

/**
 * Heuristic 3X+ potential: features associated with large short-term multiples on DEX tokens (small cap, active
 * turnover, buy pressure, acceleration, volume surge, enough volatility) minus fragility (thin liquidity, concentrated
 * holders, unlocked LP, already-extended price). A ranking aid, not a probability: see `setupStudy` for a base rate.
 * `gates` = safety hard-gate texts (scoring.safetyScore); any gate caps the score.
 */
export function pumpScore(p: TokenPair, candles: readonly Candle[] = [], sec?: Security, gates: readonly string[] = [], now = Date.now()): PumpScore {
  const f = pumpFeatures(p, candles, sec, now);
  const parts: Part[] = [];
  const add = (label: string, pts: number, why: string) => parts.push({ label, pts, why });
  const usd = (x: number) => (x >= 1e9 ? `$${r1(x / 1e9)}B` : x >= 1e6 ? `$${r1(x / 1e6)}M` : x >= 1e3 ? `$${r1(x / 1e3)}k` : `$${Math.round(x)}`);

  // Size: a 3× needs inflow proportional to the cap.
  const cap = f.mcap || f.fdv;
  if (cap > 0) {
    if (cap < 1e6) add('Micro cap', 12, `Cap ${usd(cap)}: small inflows can move price several-fold (and down as fast).`);
    else if (cap < 1e7) add('Small cap', 7, `Cap ${usd(cap)}: a 3× needs roughly ${usd(cap * 2)} of net new value.`);
    else if (cap < 1e8) add('Mid cap', 0, `Cap ${usd(cap)}: 3× moves are rarer at this size.`);
    else add('Large cap', -12, `Cap ${usd(cap)}: a 3× needs ${usd(cap * 2)}+ of new money — historically uncommon in days.`);
  } else add('Cap unknown', -3, 'No market cap or FDV reported.');

  // Liquidity depth: too thin = manipulation / rug risk, very deep = slow.
  if (f.liq < 10_000) add('Very thin liquidity', -15, `Liquidity ${usd(f.liq)}: easy to manipulate, hard to exit, frequent rug target.`);
  else if (f.liq < 50_000) add('Thin liquidity', 2, `Liquidity ${usd(f.liq)}: moves fast, exits are costly.`);
  else if (f.liq < 2_000_000) add('Workable liquidity', 6, `Liquidity ${usd(f.liq)}: deep enough to enter and exit modest size.`);
  else add('Deep liquidity', -3, `Liquidity ${usd(f.liq)}: price needs much more volume to move.`);

  if (fin(f.mcapLiq)) {
    if (f.mcapLiq > 25) add('Cap far above liquidity', -8, `Cap ÷ liquidity ${r1(f.mcapLiq)}×: the quoted cap could not be sold into this pool.`);
    else if (f.mcapLiq < 4) add('Cap close to liquidity', 3, `Cap ÷ liquidity ${r1(f.mcapLiq)}×: price is well backed by the pool.`);
  }

  // Age: the widest outcomes (both ways) are early.
  if (fin(f.ageH)) {
    if (f.ageH < 24) add('Brand-new pair', 6, `${r1(f.ageH)} h old: early pairs have the widest swings — and the most rugs.`);
    else if (f.ageH < 24 * 7) add('Young pair', 4, `${r1(f.ageH / 24)} d old.`);
    else if (f.ageH > 24 * 90) add('Mature pair', -6, `${Math.round(f.ageH / 24)} d old: discovery phase is usually over.`);
  }

  // Activity.
  if (fin(f.turnover)) {
    if (f.turnover > 3) add('Very high turnover', 8, `24h volume = ${r1(f.turnover)}× liquidity: strong participation.`);
    else if (f.turnover > 1) add('High turnover', 5, `24h volume = ${r1(f.turnover)}× liquidity.`);
    else if (f.turnover < 0.3) add('Low turnover', -6, `24h volume only ${r1(f.turnover)}× liquidity: little interest.`);
  }

  // Buy pressure across windows.
  const bs = f.buyShare;
  const strong = (['m5', 'h1', 'h6'] as Win[]).filter((w) => bs[w] > 0.58).length;
  const weak = (['m5', 'h1', 'h6'] as Win[]).filter((w) => bs[w] < 0.42).length;
  if (strong >= 2) add('Buyers dominate', 7, `Buy share ${(['m5', 'h1', 'h6'] as Win[]).map((w) => (fin(bs[w]) ? `${w} ${Math.round(bs[w] * 100)}%` : `${w} —`)).join(' · ')}.`);
  else if (weak >= 2) add('Sellers dominate', -7, `Buy share ${(['m5', 'h1', 'h6'] as Win[]).map((w) => (fin(bs[w]) ? `${w} ${Math.round(bs[w] * 100)}%` : `${w} —`)).join(' · ')}.`);

  // Acceleration 5m → 1h → 6h.
  if (f.accelShort > 0 && f.accelLong > 0 && p.chg.h1 > 0) add('Accelerating', 8, `5m ${r1(p.chg.m5)}% (×12 = ${r1(p.chg.m5 * 12)}%/h) > 1h ${r1(p.chg.h1)}%, and 1h pace beats 6h ${r1(p.chg.h6)}%.`);
  else if (f.accelShort < 0 && f.accelLong < 0 && p.chg.h6 > 0) add('Decelerating', -4, 'Short-term pace is slowing versus the longer windows.');

  // Candle features.
  const cf = f.candles;
  if (cf) {
    if (cf.surge > 3) add('Volume surge', 8, `Last 24 h volume ${r1(cf.surge)}× the prior 3-day average.`);
    else if (cf.surge > 1.5) add('Rising volume', 4, `Last 24 h volume ${r1(cf.surge)}× the prior average.`);
    else if (cf.surge < 0.7) add('Fading volume', -4, `Last 24 h volume ${r1(cf.surge)}× the prior average.`);
    if (cf.atrPct > 8) add('High volatility', 4, `ATR ${r1(cf.atrPct)}% per bar: big multiples need big ranges (risk too).`);
    else if (cf.atrPct < 1) add('Low volatility', -5, `ATR ${r1(cf.atrPct)}% per bar.`);
    if (cf.dd > 70) add('Collapsed from high', -6, `${Math.round(cf.dd)}% below the 3-day high: often a broken chart.`);
    else if (cf.dd >= 15 && cf.dd <= 45 && cf.ret > -30) add('Pullback', 2, `${Math.round(cf.dd)}% below the 3-day high.`);
  } else add('Short history', 0, 'Fewer than 4 days of hourly candles: candle features skipped.');

  if (f.fromLaunch !== undefined) {
    if (f.fromLaunch > 20) add('Already ran', -8, `${r1(f.fromLaunch)}× above the first known price: late entries carry the most downside.`);
    else if (f.fromLaunch < 2) add('Near first price', 3, `${r1(f.fromLaunch)}× the first known price.`);
  }

  // Ownership & LP.
  if (f.top10Pct !== undefined) {
    if (f.top10Pct > 50) add('Concentrated holders', -10, `Top 10 hold ${Math.round(f.top10Pct)}%: they can dump on any rally.`);
    else if (f.top10Pct > 30) add('Fairly concentrated', -4, `Top 10 hold ${Math.round(f.top10Pct)}%.`);
    else if (f.top10Pct < 20) add('Well distributed', 4, `Top 10 hold ${Math.round(f.top10Pct)}%.`);
  }
  if (f.lpLockedPct !== undefined) {
    if (f.lpLockedPct < 50) add('LP mostly unlocked', -8, `Only ${Math.round(f.lpLockedPct)}% of LP locked / burned: liquidity can be pulled.`);
    else if (f.lpLockedPct >= 90) add('LP locked / burned', 4, `${Math.round(f.lpLockedPct)}% of LP locked or burned.`);
  }
  if (sec && (sec.buyTax ?? 0) + (sec.sellTax ?? 0) > 10) add('High taxes', -6, `Buy ${r1(sec.buyTax ?? 0)}% + sell ${r1(sec.sellTax ?? 0)}% tax eat into any move.`);

  const blocks = [...gates];
  if (sec?.isHoneypot) blocks.push('Honeypot flagged');
  if (sec?.cannotSell) blocks.push('Cannot sell');
  let score = clamp(Math.round(35 + parts.reduce((s, x) => s + x.pts, 0)), 0, 100);
  if (blocks.length) score = Math.min(score, 5);
  const band: PumpScore['band'] = score >= 75 ? 'high' : score >= 55 ? 'elevated' : score >= 35 ? 'moderate' : 'low';
  return { score, band, parts, blocks: [...new Set(blocks)], features: f };
}

// ── Exit plan ────────────────────────────────────────────────────────────────────────────────────────────────

export interface TpStep {
  mult: number;
  /** Percent of the original position to sell at this level. */
  sellPct: number;
}

export const DEFAULT_LADDER: readonly TpStep[] = [
  { mult: 2, sellPct: 35 },
  { mult: 3, sellPct: 30 },
  { mult: 5, sellPct: 20 },
];

export interface ExitPlanInput {
  entry: number;
  candles: readonly Candle[];
  liquidityUsd: number;
  /** Bars per day of `candles` (24 = hourly). */
  barsPerDay?: number;
  ladder?: readonly TpStep[];
  /** Median days to a peak from the study; the time stop uses it (fallback: `fallbackDays`). */
  medianDays?: number;
  fallbackDays?: number;
  /** ATR multiple for the volatility stop (2.5). */
  atrMult?: number;
  /** Max acceptable entry price impact for the size cap, percent (2). */
  maxImpactPct?: number;
  /** Sell tax percent: the stop and targets are quoted in price, tax is reported separately. */
  sellTax?: number;
}

export interface ExitPlan {
  entry: number;
  atr: number;
  atrPct: number;
  stop: number;
  stopPct: number;
  stopWhy: string;
  targets: Array<TpStep & { price: number; rMultiple: number }>;
  /** Percent of the position left after the ladder (the runner, on the trailing stop). */
  runnerPct: number;
  trailing: string[];
  timeStopDays: number;
  timeStopRule: string;
  /** Position size (USD) for 1 / 2 / 5 % price impact and the configured max. */
  sizeFor: Array<{ impactPct: number; usd: number }>;
  maxSizeUsd: number;
  notes: string[];
}

/** Price impact (percent) of a market order of `sizeUsd` into a constant-product pool with `liquidityUsd` TVL. */
export const impactPct = (sizeUsd: number, liquidityUsd: number) => (liquidityUsd > 0 ? (sizeUsd / (liquidityUsd / 2)) * 100 : Infinity);
/** Size (USD) that moves the price by about `pct` percent. */
export const sizeForImpact = (pct: number, liquidityUsd: number) => Math.max(0, (pct / 100) * (liquidityUsd / 2));

export function exitPlan(i: ExitPlanInput): ExitPlan {
  const bpd = i.barsPerDay ?? 24;
  const ladder = (i.ladder ?? DEFAULT_LADDER).filter((s) => s.mult > 1 && s.sellPct > 0).sort((a, b) => a.mult - b.mult);
  const c = i.candles;
  const a = c.length >= 15 ? atr(c, 14) : c.length >= 2 ? atr(c, Math.max(1, c.length - 1)) : NaN;
  const atrV = fin(a) && a > 0 ? a : i.entry * 0.1;
  const k = i.atrMult ?? 2.5;
  const atrStop = i.entry - k * atrV;
  const look = c.slice(-bpd);
  const swingLow = look.length ? Math.min(...look.map((x) => x.l)) : NaN;
  const structStop = fin(swingLow) && swingLow < i.entry ? swingLow - 0.5 * atrV : NaN;
  let stop: number;
  let why: string;
  if (fin(structStop) && structStop > atrStop) {
    stop = structStop;
    why = `Below the ${look.length}-bar swing low minus ½ ATR (tighter than ${k} × ATR).`;
  } else {
    stop = atrStop;
    why = `${k} × ATR below entry (the recent swing low is further away${fin(swingLow) ? '' : ' or unknown'}).`;
  }
  const floor = i.entry * 0.5;
  if (stop < floor) {
    stop = floor;
    why += ' Capped at −50%: volatility this high makes the trade a lottery ticket — size accordingly.';
  }
  const risk = i.entry - stop;
  let sold = 0;
  const targets = ladder.map((s) => {
    const sellPct = Math.max(0, Math.min(s.sellPct, 100 - sold));
    sold += sellPct;
    return { mult: s.mult, sellPct, price: i.entry * s.mult, rMultiple: risk > 0 ? (i.entry * s.mult - i.entry) / risk : NaN };
  });
  const runnerPct = Math.max(0, 100 - sold);
  const first = targets[0];
  const trailing = [
    first ? `After ${first.mult}× fills: move the stop to entry (break-even) — the rest of the trade is then free.` : 'Move the stop to entry once price is well above it.',
    targets[1] ? `After ${targets[1].mult}×: trail at the highest close − 3 × ATR (chandelier), recomputed on each new high.` : 'Then trail at the highest close − 3 × ATR.',
    runnerPct > 0 ? `Runner ${runnerPct}%: exit only on the trailing stop or a liquidity alert.` : 'No runner: the ladder sells the whole position.',
    'Exit everything at once on an LP-removal / rug alert from the LP monitor, regardless of price.',
  ];
  const tsd = fin(i.medianDays ?? NaN) && (i.medianDays ?? 0) > 0 ? (i.medianDays as number) : (i.fallbackDays ?? 3);
  const maxImp = i.maxImpactPct ?? 2;
  const notes: string[] = [];
  if (i.sellTax && i.sellTax > 0) notes.push(`Sell tax ${r1(i.sellTax)}% applies on every exit: net targets are that much lower.`);
  if (i.liquidityUsd < 20_000) notes.push('Liquidity under $20k: exits at the targets may slip far more than the estimate (the pool also shrinks when price falls).');
  notes.push('Impact estimate ≈ size ÷ (liquidity ÷ 2), for a constant-product pool; concentrated / CLMM pools can differ.');
  return {
    entry: i.entry,
    atr: atrV,
    atrPct: (atrV / i.entry) * 100,
    stop,
    stopPct: (stop / i.entry - 1) * 100,
    stopWhy: why,
    targets,
    runnerPct,
    trailing,
    timeStopDays: tsd,
    timeStopRule: `If price has not reached ${first ? `${first.mult}×` : 'the first target'} within ${r1(tsd)} d${fin(i.medianDays ?? NaN) ? ' (the median time past similar setups needed)' : ''}, exit — the setup did not play out.`,
    sizeFor: [1, 2, 5].map((p) => ({ impactPct: p, usd: sizeForImpact(p, i.liquidityUsd) })),
    maxSizeUsd: sizeForImpact(maxImp, i.liquidityUsd),
    notes,
  };
}
