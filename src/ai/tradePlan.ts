/**
 * Kumo Plan — the deterministic part of Kumo AI's trade plan (pure; drawn by src/ui/kumoPlanMount.ts).
 *
 * From the chart's closed candles it measures the levels a desk trader marks by hand, finds where several of them
 * stack up (confluence) and grades the entries:
 *   - Levels: prior day's value area (pVAH / pPOC / pVAL, footprint volume profile, UTC day), prior day's high, low
 *     and close, today's developing POC, high and low, the session VWAP with ±1σ / ±2σ bands, recent swing highs /
 *     lows and round numbers. Each has a weight (value area and VWAP count most).
 *   - Zones: levels closer than `clusterAtr` × ATR merge into one zone; its score is the sum of its distinct kinds.
 *   - Bias: price vs VWAP, the VWAP slope, price vs the prior day's value, today's POC and the swing structure
 *     (higher highs and higher lows, or lower ones). Bullish or bearish needs at least 2 more points one way.
 *   - Stretch: (price − VWAP) ÷ σ. At or beyond `chaseSigma` the plan says "no chase": wait for a pullback.
 *   - Setups: pullback zones on the bias side (supports below for longs, resistances above for shorts). Entry at the
 *     zone's near edge, stop `stopAtr` × ATR beyond its far edge, targets T1 = the day's extreme or the next zone,
 *     T2 = the ±2σ band, T3 = the next zone beyond (or 3R). A+ = ≥ `minConfluence` distinct levels, with the bias,
 *     ≥ `minRr` to T2, no high-impact news inside `newsMin`. B+ = ≥ 2 levels and ≥ 1.5R. A range day (neutral bias)
 *     caps at B+ and fades the value edges.
 *   - Missed: today's best retest of a zone of the prior day's levels (known since the open, no look-ahead) that
 *     then ran ≥ 3R — shown so the trader sees what the plan looks like when it works.
 *   - Invalidation: two closes beyond the A+ zone and the VWAP flip the bias; the next zone becomes the target.
 * No order is ever placed: these are levels to watch.
 */
import type { FootprintBar } from '../core/types';
import type { CalendarEvent } from '../analysis/calendar';
import { sessionVps } from '../indicators/vpSuite';

export interface TpParams {
  minConfluence: number;
  clusterAtr: number;
  stopAtr: number;
  minRr: number;
  chaseSigma: number;
  /** Zones farther than this many ATR from price are not used as entries. */
  maxZoneAtr: number;
  atrLen: number;
  swingLen: number;
  /** Minutes before / after a high-impact release that block an A+ grade. */
  newsMin: number;
  /** Keep only A+ setups (B+ are computed but dropped). */
  aPlusOnly: boolean;
}
export const TP_DEFAULTS: TpParams = { minConfluence: 3, clusterAtr: 0.35, stopAtr: 0.35, minRr: 2, chaseSigma: 1.5, maxZoneAtr: 8, atrLen: 14, swingLen: 3, newsMin: 30, aPlusOnly: true };

export type TpKind = 'pVAH' | 'pVAL' | 'pPOC' | 'PDH' | 'PDL' | 'PDC' | 'dPOC' | 'HOD' | 'LOD' | 'VWAP' | '+1σ' | '−1σ' | '+2σ' | '−2σ' | 'swing high' | 'swing low' | 'round';
const WEIGHT: Record<TpKind, number> = { pVAH: 2, pVAL: 2, pPOC: 2, VWAP: 2, PDH: 1.5, PDL: 1.5, dPOC: 1.5, HOD: 1.5, LOD: 1.5, PDC: 1, '+1σ': 1, '−1σ': 1, '+2σ': 1, '−2σ': 1, 'swing high': 1, 'swing low': 1, round: 0.5 };
const NAME: Record<TpKind, string> = {
  pVAH: 'prior value-area high',
  pVAL: 'prior value-area low',
  pPOC: 'prior POC',
  PDH: 'prior day high',
  PDL: 'prior day low',
  PDC: 'prior day close',
  dPOC: 'today’s POC',
  HOD: 'high of day',
  LOD: 'low of day',
  VWAP: 'VWAP',
  '+1σ': 'VWAP +1σ',
  '−1σ': 'VWAP −1σ',
  '+2σ': 'VWAP +2σ',
  '−2σ': 'VWAP −2σ',
  'swing high': 'swing high',
  'swing low': 'swing low',
  round: 'round number',
};
/** Levels known since the session opened (used for the missed-setup replay without look-ahead). */
const STATIC: ReadonlySet<TpKind> = new Set<TpKind>(['pVAH', 'pVAL', 'pPOC', 'PDH', 'PDL', 'PDC']);

export interface TpLevel {
  price: number;
  kind: TpKind;
  label: string;
  w: number;
}
export interface TpZone {
  lo: number;
  hi: number;
  mid: number;
  score: number;
  members: TpLevel[];
}
export type TpGrade = 'A+' | 'B+';
export interface TpTarget {
  label: string;
  price: number;
}
export interface TpSetup {
  grade: TpGrade;
  dir: 1 | -1;
  zone: TpZone;
  entry: number;
  stop: number;
  targets: TpTarget[];
  /** Reward ÷ risk to T2 (or the last target). */
  rr: number;
  status: 'waiting' | 'in zone' | 'stopped';
  why: string[];
  /** Why it is not A+ (empty for A+). */
  downgrade: string[];
}
export interface TpMissed {
  dir: 1 | -1;
  i: number;
  entry: number;
  stop: number;
  target: number;
  achievedR: number;
  members: string[];
}
export type TpBias = 'bullish' | 'bearish' | 'neutral';
export interface TpPlan {
  bias: TpBias;
  biasScore: number;
  biasWhy: string[];
  headline: string;
  price: number;
  vwap: number;
  sigma: number;
  stretch: number;
  atr: number;
  noChase: boolean;
  levels: TpLevel[];
  zones: TpZone[];
  setups: TpSetup[];
  missed?: TpMissed;
  invalidation: string;
  /** Scenario path from price: into the A+ zone, a higher low / lower high, then T3 (prices only). */
  path?: number[];
  news: { next?: CalendarEvent; blocking: boolean; text: string };
  /** First bar of today's session. */
  iDay: number;
}

const r6 = (x: number) => Number(x.toPrecision(10));

function atrOf(bars: readonly FootprintBar[], len: number): number {
  const n = bars.length;
  if (n < 2) return n ? bars[0].high - bars[0].low : 0;
  let s = 0;
  let k = 0;
  for (let i = Math.max(1, n - len); i < n; i++) {
    const b = bars[i];
    const pc = bars[i - 1].close;
    s += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    k++;
  }
  return k ? s / k : 0;
}

/** Session VWAP with the volume-weighted standard deviation of the typical price; per bar from `from`. */
export function vwapBands(bars: readonly FootprintBar[], from: number): { vwap: number[]; sigma: number[] } {
  const vwap: number[] = [];
  const sigma: number[] = [];
  let sv = 0;
  let spv = 0;
  let sp2v = 0;
  for (let i = from; i < bars.length; i++) {
    const b = bars[i];
    const v = b.volume > 0 ? b.volume : 1;
    const tp = (b.high + b.low + b.close) / 3;
    sv += v;
    spv += tp * v;
    sp2v += tp * tp * v;
    const m = spv / sv;
    vwap.push(m);
    sigma.push(Math.sqrt(Math.max(0, sp2v / sv - m * m)));
  }
  return { vwap, sigma };
}

function roundStep(price: number, atr: number): number {
  const raw = Math.max(atr * 5, Math.abs(price) * 1e-4);
  const p10 = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) if (p10 * m >= raw) return p10 * m;
  return p10 * 10;
}

/** Levels closer than `tol` merge (sorted by price); score = sum of the weights of distinct kinds. */
export function clusterLevels(levels: readonly TpLevel[], tol: number): TpZone[] {
  const s = [...levels].sort((a, b) => a.price - b.price);
  const out: TpZone[] = [];
  for (const l of s) {
    const z = out[out.length - 1];
    if (z && l.price - z.lo <= tol) {
      z.hi = l.price;
      z.members.push(l);
    } else out.push({ lo: l.price, hi: l.price, mid: l.price, score: 0, members: [l] });
  }
  for (const z of out) {
    const kinds = new Map<TpKind, number>();
    for (const m of z.members) kinds.set(m.kind, Math.max(kinds.get(m.kind) ?? 0, m.w));
    z.score = [...kinds.values()].reduce((a, b) => a + b, 0);
    z.mid = (z.lo + z.hi) / 2;
  }
  return out;
}
const distinct = (z: TpZone) => new Set(z.members.map((m) => m.kind)).size;

export function buildTradePlan(bars: readonly FootprintBar[], rowSize: number, opts: { p?: Partial<TpParams>; events?: readonly CalendarEvent[]; currencies?: readonly string[]; synthetic?: boolean; now?: number } = {}): TpPlan | undefined {
  const P: TpParams = { ...TP_DEFAULTS, ...(opts.p ?? {}) };
  const n = bars.length;
  if (n < 20) return undefined;
  const L = n - 1;
  const price = bars[L].close;
  const atr = atrOf(bars, Math.max(1, Math.floor(P.atrLen))) || Math.abs(price) * 1e-3;
  const tol = P.clusterAtr * atr;
  const sess = sessionVps(bars, rowSize > 0 ? rowSize : atr / 20, 'daily');
  const today = sess[sess.length - 1];
  const prev = sess.length > 1 ? sess[sess.length - 2] : undefined;
  const iDay = today.firstIdx;
  const levels: TpLevel[] = [];
  const add = (price: number | undefined, kind: TpKind) => {
    if (price === undefined || !Number.isFinite(price)) return;
    levels.push({ price: r6(price), kind, label: NAME[kind], w: WEIGHT[kind] });
  };
  if (prev) {
    add(prev.va?.vah, 'pVAH');
    add(prev.va?.val, 'pVAL');
    add(prev.va?.poc, 'pPOC');
    let h = -Infinity;
    let l = Infinity;
    for (let i = prev.firstIdx; i <= prev.lastIdx; i++) {
      h = Math.max(h, bars[i].high);
      l = Math.min(l, bars[i].low);
    }
    add(h, 'PDH');
    add(l, 'PDL');
    add(bars[prev.lastIdx].close, 'PDC');
  }
  let hod = -Infinity;
  let lod = Infinity;
  for (let i = iDay; i <= L; i++) {
    hod = Math.max(hod, bars[i].high);
    lod = Math.min(lod, bars[i].low);
  }
  add(hod, 'HOD');
  add(lod, 'LOD');
  add(today.va?.poc, 'dPOC');
  // VWAP from the session start, or the last 50 candles when the session is too young.
  const vFrom = L - iDay >= 5 ? iDay : Math.max(0, L - 50);
  const vb = vwapBands(bars, vFrom);
  const vwap = vb.vwap[vb.vwap.length - 1];
  const sigma = vb.sigma[vb.sigma.length - 1] || atr;
  add(vwap, 'VWAP');
  add(vwap + sigma, '+1σ');
  add(vwap - sigma, '−1σ');
  add(vwap + 2 * sigma, '+2σ');
  add(vwap - 2 * sigma, '−2σ');
  // Swings: fractal highs / lows in the last 150 candles (confirmed: swingLen candles on each side).
  const sl = Math.max(1, Math.floor(P.swingLen));
  const swH: Array<{ i: number; p: number }> = [];
  const swL: Array<{ i: number; p: number }> = [];
  for (let i = Math.max(sl, L - 150); i <= L - sl; i++) {
    let hi = true;
    let lo = true;
    for (let k = 1; k <= sl; k++) {
      if (bars[i - k].high >= bars[i].high || bars[i + k].high > bars[i].high) hi = false;
      if (bars[i - k].low <= bars[i].low || bars[i + k].low < bars[i].low) lo = false;
    }
    if (hi) swH.push({ i, p: bars[i].high });
    if (lo) swL.push({ i, p: bars[i].low });
  }
  for (const s of swH.slice(-4)) add(s.p, 'swing high');
  for (const s of swL.slice(-4)) add(s.p, 'swing low');
  const step = roundStep(price, atr);
  for (let k = -2; k <= 2; k++) add((Math.round(price / step) + k) * step, 'round');

  const zones = clusterLevels(levels, tol);

  // ── Bias ──
  const why: string[] = [];
  let score = 0;
  const vPast = vb.vwap[Math.max(0, vb.vwap.length - 7)];
  if (price > vwap) (score++, why.push('price above VWAP'));
  else if (price < vwap) (score--, why.push('price below VWAP'));
  if (vb.vwap.length > 6 && vwap > vPast + 0.05 * atr) (score++, why.push('VWAP rising'));
  else if (vb.vwap.length > 6 && vwap < vPast - 0.05 * atr) (score--, why.push('VWAP falling'));
  if (prev?.va) {
    if (price > prev.va.vah) (score++, why.push('accepted above the prior value area'));
    else if (price < prev.va.val) (score--, why.push('accepted below the prior value area'));
    else why.push('inside the prior value area');
  }
  if (today.va && L - iDay >= 5) {
    if (price > today.va.poc + 0.25 * atr) (score++, why.push('above today’s POC'));
    else if (price < today.va.poc - 0.25 * atr) (score--, why.push('below today’s POC'));
  }
  const h2 = swH.slice(-2);
  const l2 = swL.slice(-2);
  if (h2.length === 2 && l2.length === 2) {
    if (h2[1].p > h2[0].p && l2[1].p > l2[0].p) (score++, why.push('higher highs and higher lows'));
    else if (h2[1].p < h2[0].p && l2[1].p < l2[0].p) (score--, why.push('lower highs and lower lows'));
  }
  const bias: TpBias = score >= 2 ? 'bullish' : score <= -2 ? 'bearish' : 'neutral';
  const stretch = sigma > 0 ? (price - vwap) / sigma : 0;
  const noChase = (bias === 'bullish' && stretch >= P.chaseSigma) || (bias === 'bearish' && stretch <= -P.chaseSigma) || Math.abs(stretch) >= P.chaseSigma + 0.5;

  // ── News (fundamentals) ──
  const now = opts.now ?? bars[L].start;
  const cur = new Set((opts.currencies ?? []).map((c) => c.toUpperCase()));
  // Only releases of the market's own currencies count; with none mapped, no release is attributed to it.
  const rel = (opts.events ?? []).filter((e) => (e.impact === 'High' || e.impact === 'Medium') && cur.has(e.currency.toUpperCase()));
  const next = rel.filter((e) => e.ts >= now - P.newsMin * 60_000).sort((a, b) => a.ts - b.ts)[0];
  const blocking = !opts.synthetic && !!next && next.impact === 'High' && Math.abs(next.ts - now) <= P.newsMin * 60_000;
  const newsText = opts.synthetic
    ? 'Synthetic index: prices are random-generated, so news and macro data do not move it. Technicals only.'
    : next
      ? `${next.impact} impact: ${next.currency} ${next.title} ${next.ts >= now ? `in ${Math.round((next.ts - now) / 60_000)} min` : 'just released'}${next.forecast ? ` (forecast ${next.forecast}, previous ${next.previous})` : ''}${blocking ? ' — stand aside around it' : ''}`
      : cur.size
        ? `No medium or high impact ${[...cur].join(' / ')} release coming up in the loaded calendar.`
        : 'No calendar currency mapped for this market.';

  // ── Setups ──
  const setups: TpSetup[] = [];
  /** Zones of ≥ 2 levels beyond `from` in the trade's direction, nearest first. */
  const beyondOf = (dir: 1 | -1, from: number) => zones.filter((z) => (dir === 1 ? z.lo > from + 0.5 * atr : z.hi < from - 0.5 * atr) && distinct(z) >= 2).sort((a, b) => dir * (a.mid - b.mid));
  const build = (z: TpZone, dir: 1 | -1): TpSetup | undefined => {
    const members = distinct(z);
    if (members < 2) return undefined;
    const entry = dir === 1 ? z.hi : z.lo;
    const stop = dir === 1 ? z.lo - P.stopAtr * atr : z.hi + P.stopAtr * atr;
    const risk = Math.abs(entry - stop);
    if (!(risk > 0)) return undefined;
    const targets: TpTarget[] = [];
    const ext = dir === 1 ? hod : lod;
    const ref = dir === 1 ? Math.max(price, entry) : Math.min(price, entry);
    const beyond = beyondOf(dir, ref);
    if (dir * (ext - entry) > 0.5 * risk) targets.push({ label: dir === 1 ? 'HOD' : 'LOD', price: r6(ext) });
    else if (beyond[0]) targets.push({ label: 'next zone', price: r6(dir === 1 ? beyond[0].lo : beyond[0].hi) });
    const band = vwap + dir * 2 * sigma;
    if (dir * (band - entry) > 0 && (!targets[0] || dir * (band - targets[0].price) > 0.1 * risk)) targets.push({ label: dir === 1 ? '+2σ' : '−2σ', price: r6(band) });
    const lastT = targets[targets.length - 1]?.price ?? entry;
    const far = beyond.find((b) => dir * ((dir === 1 ? b.lo : b.hi) - lastT) > 0.5 * risk);
    if (far) targets.push({ label: 'next zone', price: r6(dir === 1 ? far.lo : far.hi) });
    else {
      const ext3 = entry + dir * 3 * risk;
      targets.push({ label: '3R extension', price: r6(dir === 1 ? Math.max(lastT + 0.5 * risk, ext3) : Math.min(lastT - 0.5 * risk, ext3)) });
    }
    const t2 = targets[Math.min(1, targets.length - 1)].price;
    const rr = (dir * (t2 - entry)) / risk;
    const why = [`${members} levels stacked: ${[...new Set(z.members.map((m) => m.label))].join(' + ')}`];
    const down: string[] = [];
    if (members < P.minConfluence) down.push(`only ${members} levels (A+ needs ${P.minConfluence})`);
    if (bias === 'neutral') down.push('no trend: range day, A+ needs a bias');
    if (rr < P.minRr) down.push(`${rr.toFixed(1)}R to T2 (A+ needs ${P.minRr}R)`);
    if (blocking) down.push('high-impact news inside the window');
    if (rr < 1.5) return undefined;
    why.push(bias === 'neutral' ? 'fading the edge of a range day' : `with the ${bias} bias (${dir === 1 ? 'buy the pullback' : 'sell the rally'})`);
    let status: TpSetup['status'] = 'waiting';
    if (price <= z.hi + 1e-9 && price >= z.lo - 1e-9) status = 'in zone';
    else if (dir * (price - stop) < 0) status = 'stopped';
    return { grade: down.length ? 'B+' : 'A+', dir, zone: z, entry: r6(entry), stop: r6(stop), targets, rr, status, why, downgrade: down };
  };
  const near = (z: TpZone) => Math.abs(z.mid - price) <= P.maxZoneAtr * atr;
  const lowEdge = (z: TpZone) => z.members.some((m) => m.kind === 'pVAL' || m.kind === 'LOD' || m.kind === 'PDL' || m.kind === '−2σ' || m.kind === '−1σ');
  const highEdge = (z: TpZone) => z.members.some((m) => m.kind === 'pVAH' || m.kind === 'HOD' || m.kind === 'PDH' || m.kind === '+2σ' || m.kind === '+1σ');
  if (bias !== 'bearish')
    for (const z of zones.filter((z) => near(z) && z.lo <= price + 1e-9 && (bias === 'bullish' || lowEdge(z)))) {
      const s = build(z, 1);
      if (s && s.status !== 'stopped') setups.push(s);
    }
  if (bias !== 'bullish')
    for (const z of zones.filter((z) => near(z) && z.hi >= price - 1e-9 && (bias === 'bearish' || highEdge(z)))) {
      const s = build(z, -1);
      if (s && s.status !== 'stopped') setups.push(s);
    }
  // Best first: A+ before B+, then the nearest to price; keep two per side.
  setups.sort((a, b) => (a.grade === b.grade ? Math.abs(a.entry - price) - Math.abs(b.entry - price) : a.grade === 'A+' ? -1 : 1));
  const kept: TpSetup[] = [];
  for (const s of setups) if ((!P.aPlusOnly || s.grade === 'A+') && kept.filter((k) => k.dir === s.dir).length < 2) kept.push(s);

  // ── Missed: today's retest of a prior-day zone that ran ≥ 3R ──
  let missed: TpMissed | undefined;
  const statics = clusterLevels(
    levels.filter((l) => STATIC.has(l.kind)),
    tol,
  ).filter((z) => distinct(z) >= 2 || z.members.some((m) => m.kind === 'pPOC' || m.kind === 'pVAH' || m.kind === 'pVAL'));
  const dirs: Array<1 | -1> = bias === 'bearish' ? [-1] : bias === 'bullish' ? [1] : [1, -1];
  for (const dir of dirs) {
    for (let i = iDay; i < L - 2; i++) {
      const b = bars[i];
      for (const z of statics) {
        const touched = dir === 1 ? b.low <= z.hi + 0.1 * atr && b.low >= z.lo - P.stopAtr * atr && b.close > z.lo : b.high >= z.lo - 0.1 * atr && b.high <= z.hi + P.stopAtr * atr && b.close < z.hi;
        if (!touched) continue;
        const entry = dir === 1 ? z.hi : z.lo;
        const stop = dir === 1 ? z.lo - P.stopAtr * atr : z.hi + P.stopAtr * atr;
        const risk = Math.abs(entry - stop);
        let best = entry;
        let hitStop = false;
        for (let k = i + 1; k <= L && !hitStop; k++) {
          if (dir * ((dir === 1 ? bars[k].low : bars[k].high) - stop) <= 0) hitStop = true;
          else best = dir === 1 ? Math.max(best, bars[k].high) : Math.min(best, bars[k].low);
        }
        const achievedR = (dir * (best - entry)) / risk;
        if (achievedR >= 3 && (!missed || achievedR > missed.achievedR)) missed = { dir, i, entry: r6(entry), stop: r6(stop), target: r6(best), achievedR, members: [...new Set(z.members.map((m) => m.kind))] };
      }
    }
  }

  // ── Headline, invalidation, scenario path ──
  const a = kept.find((s) => s.grade === 'A+') ?? kept[0];
  const headline = bias === 'neutral' ? 'NEUTRAL — range day: fade the value edges, no trend trades' : `${bias.toUpperCase()} — ${bias === 'bullish' ? 'buy pullbacks' : 'sell rallies'}${noChase ? ', don’t chase' : ''}`;
  let invalidation = 'No setup to invalidate.';
  let path: number[] | undefined;
  if (a) {
    const edge = a.dir === 1 ? a.zone.lo : a.zone.hi;
    const after = zones.filter((z) => (a.dir === 1 ? z.hi < edge - 0.5 * atr : z.lo > edge + 0.5 * atr) && distinct(z) >= 2).sort((x, y) => a.dir * (y.mid - x.mid))[0];
    invalidation = `If 2 candles close ${a.dir === 1 ? 'below' : 'above'} ${fmt(edge)} and ${a.dir === 1 ? 'below' : 'above'} VWAP → the ${a.dir === 1 ? 'long' : 'short'} idea is off${after ? `; next ${a.dir === 1 ? 'support' : 'resistance'} ${fmt(after.mid)} (${[...new Set(after.members.map((m) => m.kind))].join(' + ')})` : ''}.`;
    if (a.status === 'waiting') {
      const t3 = a.targets[a.targets.length - 1].price;
      const sw = price - a.entry;
      path = [price, a.entry, a.entry + 0.5 * sw, a.entry + 0.2 * sw, t3].map(r6);
    }
  }
  return { bias, biasScore: score, biasWhy: why, headline, price, vwap, sigma, stretch, atr, noChase, levels, zones, setups: kept, missed, invalidation, path, news: { next, blocking, text: newsText }, iDay };
}

function fmt(p: number): string {
  return Math.abs(p) >= 1000 ? p.toFixed(2) : Math.abs(p) >= 10 ? p.toFixed(3) : Number(p.toPrecision(6)).toString();
}
export const tpFmt = fmt;

/** Plain-language read of the plan (no AI needed). */
export function planNarrative(p: TpPlan, active: readonly string[]): string[] {
  const out: string[] = [];
  out.push(`Bias ${p.bias} (${p.biasScore >= 0 ? '+' : ''}${p.biasScore}): ${p.biasWhy.join(', ') || 'mixed'}.`);
  out.push(`Price ${fmt(p.price)} is ${Math.abs(p.stretch).toFixed(2)}σ ${p.stretch >= 0 ? 'above' : 'below'} VWAP ${fmt(p.vwap)}${p.noChase ? ': stretched, wait for a pullback.' : '.'}`);
  if (active.length) out.push(`Active on the chart: ${active.join(', ')}.`);
  for (const s of p.setups)
    out.push(
      `${s.grade} ${s.dir === 1 ? 'LONG' : 'SHORT'} ${fmt(s.zone.lo)}–${fmt(s.zone.hi)} · stop ${fmt(s.stop)} · ${s.targets.map((t, k) => `T${k + 1} ${fmt(t.price)}`).join(' · ')} · ${s.rr.toFixed(1)}R to T2 · ${s.why[0]}${s.downgrade.length ? ` · not A+: ${s.downgrade.join('; ')}` : ''}.`,
    );
  if (!p.setups.length) out.push('No A+ setup near price: stay flat and wait for price to come to a level where several levels stack up.');
  if (p.missed) out.push(`Missed today: ${p.missed.dir === 1 ? 'long' : 'short'} retest of ${p.missed.members.join(' + ')} at ${fmt(p.missed.entry)}, stop ${fmt(p.missed.stop)}, ran to ${fmt(p.missed.target)} (≈ ${p.missed.achievedR.toFixed(1)}R).`);
  out.push(p.invalidation);
  out.push(`Fundamentals: ${p.news.text}`);
  return out;
}

/** System + user prompt for the Kumo AI chat model: it explains and grades, using only these numbers. */
export function planPrompt(
  p: TpPlan,
  ctx: { symbol: string; tf: string; active: ReadonlyArray<{ name: string; head?: string; lines?: readonly string[]; meaning?: { measures: string; read: string; implies: string; confirms: string; fails: string } }> },
): { system: string; user: string } {
  const system = [
    'You are Kumo, a senior institutional trader writing a pre-trade plan for one market.',
    'Use ONLY the numbers and facts in the JSON. Never invent a price, level, indicator reading or news item. If something is missing, say so.',
    'Each active indicator comes with "meaning": what it measures, how to read it, what it implies, what confirms it and when it fails. Apply exactly that logic to its checklist lines — explain what each indicator is saying NOW and its implication for the trade, in one or two sentences each.',
    'Interpret the active indicators TOGETHER: say where they agree, where they conflict, and which one should be trusted more here and why (e.g. estimated volume on tick-only feeds weighs less; a level confirmed by several independent methods weighs more).',
    'The levels, zones, grades, stops and targets were computed by code: confirm them or downgrade them with a reason; never upgrade a B+ to A+ unless every A+ rule is met.',
    'Answer in Markdown, at most 380 words, with exactly these headings: ## Bias, ## Technical read, ## Fundamental read, ## A+ plan, ## Risks & invalidation.',
    'In ## A+ plan give for each setup: grade, side, entry zone, stop, T1/T2/T3, R:R, the trigger to wait for (e.g. a rejection candle or a reclaim inside the zone), and when to skip it.',
    'Plain, direct desk language. One short line that this is not financial advice; nothing is traded automatically.',
  ].join('\n');
  const z = (s: TpSetup) => ({
    grade: s.grade,
    side: s.dir === 1 ? 'long' : 'short',
    zone: [s.zone.lo, s.zone.hi],
    entry: s.entry,
    stop: s.stop,
    targets: s.targets,
    rr_to_T2: Number(s.rr.toFixed(2)),
    status: s.status,
    confluence: s.zone.members.map((m) => `${m.label} ${fmt(m.price)}`),
    not_a_plus_because: s.downgrade,
  });
  const data = {
    market: ctx.symbol,
    timeframe: ctx.tf,
    price: p.price,
    bias: { side: p.bias, score: p.biasScore, reasons: p.biasWhy },
    vwap: Number(p.vwap.toFixed(6)),
    sigma: Number(p.sigma.toFixed(6)),
    stretch_sigma: Number(p.stretch.toFixed(2)),
    no_chase: p.noChase,
    atr: Number(p.atr.toFixed(6)),
    key_levels: p.levels.filter((l) => l.kind !== 'round').map((l) => `${l.label} ${fmt(l.price)}`),
    setups: p.setups.map(z),
    missed_today: p.missed ? { side: p.missed.dir === 1 ? 'long' : 'short', entry: p.missed.entry, stop: p.missed.stop, ran_to: p.missed.target, r: Number(p.missed.achievedR.toFixed(1)), confluence: p.missed.members } : null,
    invalidation: p.invalidation,
    fundamentals: p.news.text,
    active_indicators: ctx.active.map((a) => ({ name: a.name, ...(a.head ? { header: a.head } : {}), ...(a.lines?.length ? { checklist: a.lines } : {}), ...(a.meaning ? { meaning: a.meaning } : {}) })),
    kumo_levels_meaning: 'pVAH / pVAL / pPOC = prior day value area high / low / point of control; PDH / PDL / PDC = prior day high / low / close; dPOC = today’s point of control; HOD / LOD = today’s high / low; VWAP ± σ = session VWAP bands. A zone = several of these within 0.35 ATR.',
  };
  return { system, user: `Write the trade plan for this chart.\n\n${JSON.stringify(data, null, 1)}` };
}
