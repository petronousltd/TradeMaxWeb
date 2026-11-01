/**
 * Absorption at an HVN (order-flow reversal), two variants sharing one code path:
 *
 *  absorption-hvn       — price trades into an untouched high-volume-node zone of a CLOSED profile period, a
 *                         statistically large aggressive print is absorbed inside the zone (price does not continue),
 *                         and the next bar(s) confirm the turn (close beyond the absorption bar, or a delta flip with
 *                         the close holding beyond the print).
 *  hvn-test-absorption  — the first bar into the zone is the "level test" (forming); within N bars, with the zone
 *                         not broken, ≥ M absorption prints/cells at the zone (or absorption + a delta flip) confirm
 *                         it; entry on that bar's close (market) or as a stop just beyond it.
 *
 * Inputs: HVN zones come from src/indicators/hvnProfile.ts (HvnEngine) run on ctx.fp (closed footprint bars aligned
 * with ctx.bars). Absorption comes from ctx.bigPrints (real big-print markers of the order-flow suite) for bars they
 * cover, otherwise from a footprint-cell proxy: the heaviest bid (longs) / ask (shorts) cell inside the zone band
 * ≥ mean + k·σ of the cell population of the previous `lookback` exact bars. The proxy never runs on approximate
 * (candle-derived) bars: no signal there. No look-ahead — only closed bars are read; zones exist only once their
 * period has closed, and a zone is used only on its first touch (one signal per zone).
 */
import { FootprintBar, PriceGrid } from '../../core/types';
import { ema as emaFn } from '../../indicators/library';
import { DEFAULT_HVN_PARAMS, HvnEngine, HvnPeriod, HvnTimeframe, HvnZone } from '../../indicators/hvnProfile';
import { Detector, Dir, ParamDef, Params, SetupContext, SetupSignal } from '../types';
import { P_BUF, Prep, atrAt, bool, clv, define, fmtP, hhmm, memo, mgmt, mk, nextSwing, num, sgn, str, vwap } from './struct/core';

const OF = 'Order flow';
export const ABSORPTION_HVN_IDS = ['absorption-hvn', 'hvn-test-absorption', 'footprint-delta-absorption'] as const;

// ── Params ───────────────────────────────────────────────────────────────────

const SHARED: ParamDef[] = [
  { key: 'period', label: 'HVN profile period', type: 'select', default: 'session', options: ['session', '30m', '1h', '4h', 'day'] },
  { key: 'sessionStart', label: 'Session start (local, ctx tz)', type: 'select', default: '00:00', options: ['00:00', '08:00', '09:30', '17:00', '18:00'] },
  { key: 'hvnPct', label: 'HVN threshold (% of period max)', type: 'number', default: 70, min: 40, max: 95, step: 5 },
  { key: 'grace', label: 'Ignore touches N bars after the period end', type: 'number', default: 2, min: 0, max: 10, step: 1 },
  { key: 'tolTicks', label: 'Absorption within N ticks of the zone', type: 'number', default: 4, min: 0, max: 40, step: 1 },
  { key: 'k', label: 'Proxy: heavy cell ≥ mean + k·σ', type: 'number', default: 2, min: 1, max: 6, step: 0.25 },
  { key: 'lookback', label: 'Proxy: cell population (bars)', type: 'number', default: 100, min: 20, max: 300, step: 10 },
  { key: 'minCells', label: 'Proxy: minimum cells', type: 'number', default: 30, min: 10, max: 500, step: 10 },
  { key: 'moveAtr', label: 'Prior move into the zone (×ATR)', type: 'number', default: 1, min: 0, max: 5, step: 0.25 },
  { key: 'moveBars', label: 'Prior move window (bars)', type: 'number', default: 6, min: 2, max: 30, step: 1 },
  { key: 'minRR', label: 'Minimum R:R to TP2', type: 'number', default: 1.5, min: 0, max: 5, step: 0.25 },
  { key: 'trend', label: 'HTF trend filter (close vs HTF EMA20)', type: 'boolean', default: false },
  { key: 'bufTicks', label: 'Stop buffer (ticks, max with ×ATR)', type: 'number', default: 2, min: 0, max: 40, step: 1 },
  P_BUF,
];

// ── HVN zones (incremental engine per stream, no look-ahead) ─────────────────

interface ZoneEntry {
  eng: HvnEngine;
  last: FootprintBar;
}
const zoneCache = new Map<string, ZoneEntry>();

/** HVN engine fed with exactly `fp` (closed bars). Reuses the engine when `fp` continues the previous call's bars. */
export function hvnZonesFor(ctx: SetupContext, fp: readonly FootprintBar[], p: Params): HvnEngine {
  const period = str(p, 'period', 'session') as HvnTimeframe;
  const sessionStart = str(p, 'sessionStart', '00:00');
  const hvnPct = num(p, 'hvnPct', 70);
  const grace = num(p, 'grace', 2);
  const key = `${ctx.symbol}|${ctx.venue}|${ctx.tfMs}|${ctx.tick}|${ctx.tz}|${period}|${sessionStart}|${hvnPct}|${grace}`;
  const last = fp[fp.length - 1];
  const hit = zoneCache.get(key);
  if (hit) {
    zoneCache.delete(key);
    zoneCache.set(key, hit); // LRU order
    if (hit.last === last) return hit.eng;
    const i = findStart(fp, hit.last.start);
    if (i >= 0 && fp[i] === hit.last) {
      hit.eng.update(fp);
      hit.last = last;
      return hit.eng;
    }
  }
  const eng = new HvnEngine({
    grid: new PriceGrid(ctx.tick),
    barMs: ctx.tfMs,
    session: { tz: ctx.tz, sessionStart },
    params: { ...DEFAULT_HVN_PARAMS, timeframe: period, thresholdPct: hvnPct, graceBars: grace, maxBarsBack: 1e9 },
  });
  eng.rebuild(fp);
  zoneCache.set(key, { eng, last });
  while (zoneCache.size > 12) zoneCache.delete(zoneCache.keys().next().value as string);
  return eng;
}

function findStart(fp: readonly FootprintBar[], t: number): number {
  let a = 0;
  let b = fp.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (fp[m].start < t) a = m + 1;
    else b = m;
  }
  return a < fp.length && fp[a].start === t ? a : -1;
}

// ── Absorption (real prints or footprint-cell proxy) ─────────────────────────

export interface AbsorbEvent {
  price: number;
  size: number;
  real: boolean;
  /** Proxy: size in σ above the cell mean. */
  sigma?: number;
  /** Real: largest print ÷ the suite threshold. */
  ratio?: number;
}

export interface AbsorbResult {
  events: AbsorbEvent[];
  /** 'real' = covered by real prints, 'proxy' = exact footprint, 'none' = approx bar / no data (no signal possible). */
  source: 'real' | 'proxy' | 'none';
}

interface Pop {
  mean: number;
  sd: number;
  n: number;
}
const popCache = new WeakMap<FootprintBar, Map<string, Pop>>();

function cellPopulation(fp: readonly FootprintBar[], at: number, lookback: number): Pop {
  const from = Math.max(0, at - lookback);
  const ck = `${lookback}|${at - from}`;
  const bar = fp[at];
  let m = popCache.get(bar);
  const hit = m?.get(ck);
  if (hit) return hit;
  let n = 0;
  let s1 = 0;
  let s2 = 0;
  for (let i = from; i < at; i++) {
    const b = fp[i];
    if (b.approx) continue;
    for (const lv of b.levels.values()) {
      if (lv.bid > 0) {
        n++;
        s1 += lv.bid;
        s2 += lv.bid * lv.bid;
      }
      if (lv.ask > 0) {
        n++;
        s1 += lv.ask;
        s2 += lv.ask * lv.ask;
      }
    }
  }
  const mean = n ? s1 / n : 0;
  const pop: Pop = { mean, sd: n ? Math.sqrt(Math.max(0, s2 / n - mean * mean)) : 0, n };
  if (!m) {
    m = new Map();
    popCache.set(bar, m);
  }
  m.set(ck, pop);
  return pop;
}

/**
 * Absorption events of the side being absorbed (longs: aggressive SELLS hitting the bid; shorts: aggressive BUYS) on
 * bar `i` of the prep, with the print inside [lo, hi] (price band = zone ± tolerance). Largest first.
 */
export function absorptionAt(P: Prep, i: number, dir: Dir, lo: number, hi: number, p: Params): AbsorbResult {
  const ctx = P.ctx;
  const t = P.t[i];
  const side = dir === 'long' ? 'sell' : 'buy';
  if (ctx.bigPrints && t >= (ctx.bigPrintsFrom ?? -Infinity)) {
    const events: AbsorbEvent[] = [];
    const bp = ctx.bigPrints;
    for (let k = bp.length - 1; k >= 0; k--) {
      const m = bp[k];
      if (m.barTime < t) {
        // Markers are pushed in bar order; tolerate a little disorder.
        if (t - m.barTime > 50 * ctx.tfMs) break;
        continue;
      }
      if (m.barTime !== t || m.side !== side || m.price < lo || m.price > hi) continue;
      events.push({ price: m.price, size: m.maxPrint ?? m.volume, real: true, ratio: m.maxPrint && m.threshold ? m.maxPrint / m.threshold : undefined });
    }
    events.sort((a, b) => b.size - a.size);
    return { events, source: 'real' };
  }
  const fp = ctx.fp;
  if (!fp) return { events: [], source: 'none' };
  const fi = fp.length - P.n + i;
  const bar = fp[fi];
  if (!bar || bar.approx || bar.start !== t) return { events: [], source: 'none' };
  const pop = cellPopulation(fp, fi, Math.max(1, Math.round(num(p, 'lookback', 100))));
  if (pop.n < num(p, 'minCells', 30) || !(pop.sd > 0)) return { events: [], source: 'proxy' };
  const thr = pop.mean + num(p, 'k', 2) * pop.sd;
  const tick = ctx.tick;
  const rLo = Math.ceil(lo / tick - 1e-9);
  const rHi = Math.floor(hi / tick + 1e-9);
  const events: AbsorbEvent[] = [];
  for (const [row, lv] of bar.levels) {
    if (row < rLo || row > rHi) continue;
    const v = dir === 'long' ? lv.bid : lv.ask;
    if (v >= thr && v > pop.mean) events.push({ price: +(row * tick).toPrecision(12), size: v, real: false, sigma: (v - pop.mean) / pop.sd });
  }
  events.sort((a, b) => b.size - a.size);
  return { events, source: 'proxy' };
}

// ── Shared setup plumbing ────────────────────────────────────────────────────

export interface ZoneTouch {
  zone: HvnZone;
  period: HvnPeriod;
  /** Prep index of the first bar that traded into the zone (the test). */
  f: number;
  dir: Dir;
  lo: number;
  hi: number;
  poc: number;
  /** Zone volume ÷ its period's total volume. */
  share: number;
  /** Prior move into the zone in ATR. */
  moveAtr: number;
}

function tIndex(P: Prep): Map<number, number> {
  return memo(P, 'abs:tIdx', () => {
    const m = new Map<number, number>();
    for (let i = 0; i < P.n; i++) m.set(P.t[i], i);
    return m;
  });
}

/** First touches of untouched zones of closed periods at prep index ≥ fromIdx, approached from outside. */
function zoneTouches(P: Prep, eng: HvnEngine, fromIdx: number, p: Params): ZoneTouch[] {
  const tick = P.ctx.tick;
  const idx = tIndex(P);
  const moveBars = Math.max(1, Math.round(num(p, 'moveBars', 6)));
  const out: ZoneTouch[] = [];
  const t0 = P.t[Math.max(0, fromIdx)];
  for (const per of eng.periods) {
    for (const z of per.zones) {
      if (z.touchTs === undefined || z.touchTs < t0) continue;
      const f = idx.get(z.touchTs);
      if (f === undefined || f < 1) continue;
      const lo = z.loRow * tick;
      const hi = z.hiRow * tick;
      const prev = P.c[f - 1];
      const dir: Dir | undefined = prev > hi ? 'long' : prev < lo ? 'short' : undefined;
      if (!dir) continue;
      const a = Math.max(0, f - moveBars);
      let ext = dir === 'long' ? -Infinity : Infinity;
      for (let k = a; k < f; k++) ext = dir === 'long' ? Math.max(ext, P.h[k]) : Math.min(ext, P.l[k]);
      const move = dir === 'long' ? ext - P.l[f] : P.h[f] - ext;
      const moveAtr = move / atrAt(P, f);
      if (!(moveAtr >= num(p, 'moveAtr', 1))) continue;
      out.push({ zone: z, period: per, f, dir, lo, hi, poc: z.pocRow * tick, share: per.profile?.total ? z.volume / per.profile.total : 0, moveAtr });
    }
  }
  // Strongest zone first (several zones can share a test bar; one signal per direction and anchor).
  return out.sort((a, b) => a.f - b.f || b.share - a.share);
}

function trendOk(P: Prep, dir: Dir, p: Params): boolean {
  if (!bool(p, 'trend', false)) return true;
  const htf = P.ctx.htf?.bars;
  if (!htf || htf.length < 21) return true;
  const hc = htf.map((x) => x.c);
  const e = emaFn(hc, 20);
  const last = hc.length - 1;
  return !Number.isFinite(e[last]) || (hc[last] - e[last]) * sgn(dir) > 0;
}

/** Delta flipped toward `dir` on bar k (exact bars only): prior bar against / flat, this bar with. */
function deltaFlip(P: Prep, k: number, dir: Dir): boolean {
  const b = P.b[k];
  const a = P.b[k - 1];
  if (!b || !a || b.approx || a.approx || b.delta === undefined || a.delta === undefined) return false;
  return b.delta * sgn(dir) > 0 && a.delta * sgn(dir) <= 0;
}

function stopBuffer(P: Prep, i: number, p: Params): number {
  return Math.max(num(p, 'bufTicks', 2) * P.tick, num(p, 'buf', 0.25) * atrAt(P, i));
}

/** TP1 = max(1R, zone far edge); TP2 = session VWAP or next HVN POC beyond TP1 (else 2R); TP3 = 3R. */
function targetsFor(P: Prep, eng: HvnEngine, tz: ZoneTouch, entry: number, stop: number, p: Params): { targets: number[]; rr2: number; tp2Src: string } | undefined {
  const s = sgn(tz.dir);
  const R = (entry - stop) * s;
  if (!(R > 0)) return undefined;
  const edge = tz.dir === 'long' ? tz.hi : tz.lo;
  const tp1 = s > 0 ? Math.max(entry + R, edge) : Math.min(entry - R, edge);
  const cands: Array<[number, string]> = [];
  const vw = vwap(P, P.ctx.tz, hhmm(str(p, 'sessionStart', '00:00'))).vw[P.L];
  if (Number.isFinite(vw)) cands.push([vw, 'session VWAP']);
  const tick = P.ctx.tick;
  for (const per of eng.periods) for (const z of per.zones) if (z !== tz.zone) cands.push([z.pocRow * tick, 'next HVN POC']);
  let tp2: [number, string] | undefined;
  for (const c of cands) if ((c[0] - tp1) * s > 0.25 * R && (!tp2 || (c[0] - tp2[0]) * s < 0)) tp2 = c;
  const t2 = tp2 ?? [entry + s * 2 * R, '2R (no VWAP / HVN POC beyond TP1)'];
  const rr2 = ((t2[0] - entry) * s) / R;
  return { targets: [tp1, t2[0], entry + s * 3 * R], rr2, tp2Src: t2[1] };
}

function sideWord(dir: Dir) {
  return dir === 'long' ? { into: 'down into', edge: 'low', far: 'high', abs: 'SELL', held: 'upper half', beyond: 'above', below: 'below' } : { into: 'up into', edge: 'high', far: 'low', abs: 'BUY', held: 'lower half', beyond: 'below', below: 'above' };
}

interface Scored {
  score: number;
  reasons: string[];
}

function baseScore(tz: ZoneTouch, ev: AbsorbEvent, p: Params, flip: boolean, count: number): Scored {
  const reasons: string[] = [];
  let score = 50;
  if (ev.real) {
    score += 10;
    if (ev.ratio && ev.ratio > 1) score += Math.min(10, (ev.ratio - 1) * 20);
  } else if (ev.sigma !== undefined) score += Math.min(10, Math.max(0, ev.sigma - num(p, 'k', 2)) * 4);
  score += Math.min(10, tz.share * 40);
  const h = tz.hi - tz.lo;
  if (Math.abs(ev.price - tz.poc) <= Math.max(2 * 1e-12, 0.25 * h) || Math.abs(ev.price - tz.poc) < 1e-9) {
    score += 6;
    reasons.push('Absorption at the zone POC (highest-volume row)');
  }
  if (flip) score += 6;
  score += Math.min(8, Math.max(0, tz.moveAtr - num(p, 'moveAtr', 1)) * 4);
  if (tz.zone.approx) {
    score -= 8;
    reasons.push('≈ Zone built from approximate (candle-derived) volume — lower confidence');
  }
  if (count >= 2) {
    score += Math.min(12, (count - 1) * 4);
    reasons.push(`Clustered absorption: ${count} prints/cells at the zone`);
  }
  return { score, reasons };
}

function evText(P: Prep, ev: AbsorbEvent, dir: Dir): string {
  const w = dir === 'long' ? 'sell' : 'buy';
  return ev.real
    ? `Absorption source: real big print — ${w} print ${ev.size.toFixed(2)} @ ${fmtP(P, ev.price)}${ev.ratio ? ` (${ev.ratio.toFixed(2)}× the suite threshold)` : ''}`
    : `Absorption source: proxy: heavy footprint cell — ${dir === 'long' ? 'bid' : 'ask'} volume ${ev.size.toFixed(2)} @ ${fmtP(P, ev.price)} = ${ev.sigma?.toFixed(1)}σ above the cell mean`;
}

function zoneText(P: Prep, tz: ZoneTouch, period: string): string {
  return `Untouched HVN zone ${fmtP(P, tz.lo)}–${fmtP(P, tz.hi)} (POC ${fmtP(P, tz.poc)}, ${(tz.share * 100).toFixed(0)}% of its ${period} profile volume) from a CLOSED ${period} period`;
}

function common(P: Prep, p: Params): { eng: HvnEngine } | undefined {
  const ctx = P.ctx;
  const fp = ctx.fp;
  if (!fp || !(ctx.tick > 0) || fp.length !== ctx.bars.length || P.n > fp.length) return undefined;
  if (fp[fp.length - 1].start !== P.t[P.L]) return undefined;
  return { eng: hvnZonesFor(ctx, fp, p) };
}

// ── Detector 1: absorption at HVN ────────────────────────────────────────────

function runAbsorptionHvn(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const c = common(P, p);
  if (!c) return [];
  const L = P.L;
  const touchBars = Math.max(1, Math.round(num(p, 'touchBars', 1)));
  const confirmBars = Math.max(1, Math.round(num(p, 'confirmBars', 2)));
  const tol = num(p, 'tolTicks', 4) * P.tick;
  const period = str(p, 'period', 'session');
  const out: Array<SetupSignal | null> = [];
  const used = new Set<string>();
  for (const tz of zoneTouches(P, c.eng, L - (touchBars - 1) - confirmBars, p)) {
    const { dir, f } = tz;
    if (!trendOk(P, dir, p)) continue;
    const s = sgn(dir);
    const w = sideWord(dir);
    for (let j = f; j <= Math.min(L, f + touchBars - 1); j++) {
      // Bar j must still trade in (or within tolerance of) the zone.
      if (dir === 'long' ? P.l[j] > tz.hi + tol : P.h[j] < tz.lo - tol) continue;
      const ab = absorptionAt(P, j, dir, tz.lo - tol, tz.hi + tol, p);
      const ev = ab.events[0];
      if (!ev) continue;
      const k01 = clv(P, j);
      const held = dir === 'long' ? k01 >= 0.5 || P.c[j] > ev.price : k01 <= 0.5 || P.c[j] < ev.price;
      if (!held) continue;
      // One signal per zone: the first qualifying absorption bar decides.
      const anchor = `${dir}:${P.t[j]}`;
      if (used.has(anchor)) break;
      used.add(anchor);
      const extreme = dir === 'long' ? Math.min(tz.lo, P.l[j]) : Math.max(tz.hi, P.h[j]);
      const stop = extreme - s * stopBuffer(P, j, p);
      // Confirmation / invalidation on the bars after j.
      let kc: number | undefined;
      let flipAt = false;
      let dead = false;
      for (let k = j + 1; k <= Math.min(L, j + confirmBars); k++) {
        if ((P.c[k] - stop) * s < 0) {
          dead = true;
          break;
        }
        const brk = (P.c[k] - (dir === 'long' ? P.h[j] : P.l[j])) * s > 0;
        const fl = deltaFlip(P, k, dir) && (P.c[k] - ev.price) * s > 0;
        if (brk || fl) {
          kc = k;
          flipAt = fl;
          break;
        }
      }
      if (dead) break;
      if (kc !== undefined && kc !== L) break; // already triggered earlier (stale)
      if (kc === undefined && L - j >= confirmBars) break; // expired
      const sc = baseScore(tz, ev, p, flipAt, 1);
      const entry = kc === L ? P.c[L] : dir === 'long' ? P.h[j] : P.l[j];
      const tg = targetsFor(P, c.eng, tz, entry, stop, p);
      if (!tg || tg.rr2 < num(p, 'minRR', 1.5)) break;
      const reasons = [
        zoneText(P, tz, period),
        `Price traded ${w.into} the zone on a first touch after a ${tz.moveAtr.toFixed(1)}×ATR move over ${num(p, 'moveBars', 6)} bars (a push, not chop)`,
        evText(P, ev, dir),
        `Absorbed: the ${w.abs} print did not move price — the bar closed in its ${w.held}${(P.c[j] - ev.price) * s > 0 ? ` and ${w.beyond} the print` : ''}`,
        ...sc.reasons,
      ];
      if (kc === L) reasons.push(flipAt ? `Trigger: delta flipped ${dir === 'long' ? 'positive' : 'negative'} with the close ${w.beyond} the print` : `Trigger: close ${w.beyond} the absorption bar's ${w.far}`);
      out.push(
        mk(id, P, {
          dir,
          state: kc === L ? 'triggered' : 'forming',
          anchor: P.t[j],
          score: sc.score,
          entry,
          type: 'market',
          zone: [tz.lo, tz.hi],
          stop,
          targets: tg.targets,
          rs: [],
          reasons,
          waitingFor:
            kc === L
              ? undefined
              : [`Next ${confirmBars - (L - j)} bar(s): a close ${w.beyond} ${fmtP(P, dir === 'long' ? P.h[j] : P.l[j])} (absorption bar ${w.far}), or a delta flip with the close ${w.beyond} the print ${fmtP(P, ev.price)}`, `No close ${w.below} the stop ${fmtP(P, stop)}`],
          how: `Enter at market on the close of the confirmation bar (close ${w.beyond} the absorption bar's ${w.far}, or delta flip with the close holding ${w.beyond} the print).`,
          invalidation: `A close ${w.below} ${fmtP(P, stop)} (beyond the zone ${w.edge} and the absorption bar), or no confirmation within ${confirmBars} bar(s).`,
          management: mgmt(dir, { trail: 'swing', extra: `TP2 = ${tg.tp2Src}; TP3 = 3R.` }),
          expires: confirmBars,
          meta: { zoneLo: tz.lo, zoneHi: tz.hi, poc: tz.poc, print: ev.price, printT: P.t[j], rings: `${P.t[j]}:${ev.price}`, src: ev.real ? 'real big print' : 'proxy: heavy footprint cell', ...(ev.sigma !== undefined ? { sigma: +ev.sigma.toFixed(2) } : {}), share: +tz.share.toFixed(3), rr2: +tg.rr2.toFixed(2) },
        }),
      );
      break;
    }
  }
  return out;
}

// ── Detector 2: HVN level test + absorption confirmation ─────────────────────

function runTestAbsorption(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const c = common(P, p);
  if (!c) return [];
  const L = P.L;
  const win = Math.max(1, Math.round(num(p, 'window', 6)));
  const minAbs = Math.max(1, Math.round(num(p, 'minAbs', 1)));
  const tol = num(p, 'tolTicks', 4) * P.tick;
  const period = str(p, 'period', 'session');
  const stopMode = str(p, 'entryMode', 'stop') !== 'market';
  const out: Array<SetupSignal | null> = [];
  const used = new Set<string>();
  for (const tz of zoneTouches(P, c.eng, L - win, p)) {
    const { dir, f } = tz;
    const anchorKey = `${dir}:${P.t[f]}`;
    if (used.has(anchorKey) || !trendOk(P, dir, p)) continue;
    used.add(anchorKey);
    const s = sgn(dir);
    const w = sideWord(dir);
    const far = dir === 'long' ? tz.lo : tz.hi;
    let count = 0;
    const evs: Array<AbsorbEvent & { t: number }> = [];
    let conf: number | undefined;
    let flipAt = false;
    let broken = false;
    let sawNone = false;
    let ext = dir === 'long' ? Infinity : -Infinity;
    for (let m = f; m <= Math.min(L, f + win); m++) {
      if ((P.c[m] - far) * s < 0) {
        broken = true;
        break;
      }
      ext = dir === 'long' ? Math.min(ext, P.l[m]) : Math.max(ext, P.h[m]);
      const near = dir === 'long' ? P.l[m] <= tz.hi + tol : P.h[m] >= tz.lo - tol;
      if (!near) continue;
      const ab = absorptionAt(P, m, dir, tz.lo - tol, tz.hi + tol, p);
      if (ab.source === 'none') sawNone = true;
      for (const e of ab.events) evs.push({ ...e, t: P.t[m] });
      count += ab.events.length;
      const fl = count >= 1 && deltaFlip(P, m, dir);
      if (count >= minAbs || fl) {
        conf = m;
        flipAt = fl;
        break;
      }
    }
    if (broken) continue;
    if (conf !== undefined && conf !== L) continue; // confirmed earlier (stale)
    if (conf === undefined && (L - f >= win || (sawNone && !evs.length && P.b[L].approx))) continue; // expired / no data
    const best = evs.slice().sort((a, b) => b.size - a.size)[0];
    const stop = (dir === 'long' ? Math.min(tz.lo, ext) : Math.max(tz.hi, ext)) - s * stopBuffer(P, L, p);
    const entry = stopMode ? (dir === 'long' ? P.h[L] + P.tick : P.l[L] - P.tick) : P.c[L];
    const tg = targetsFor(P, c.eng, tz, entry, stop, p);
    if (!tg || tg.rr2 < num(p, 'minRR', 1.5)) continue;
    const sc = best ? baseScore(tz, best, p, flipAt, count) : { score: 45, reasons: [] as string[] };
    const reasons = [
      zoneText(P, tz, period),
      `Level test: the first bar traded ${w.into} the zone after a ${tz.moveAtr.toFixed(1)}×ATR move (fading a push, not chop)`,
      ...(best ? [evText(P, best, dir)] : []),
      ...(conf !== undefined ? [`Absorption confirmation: ${count} ${w.abs.toLowerCase()} absorption print(s)/cell(s) at the zone within ${conf - f + 1} bar(s) of the test${flipAt ? ' + delta flip' : ''}, no close beyond the far ${w.edge} edge`] : []),
      ...sc.reasons,
    ];
    const rings = evs.map((e) => `${e.t}:${e.price}`).join(',');
    out.push(
      mk(id, P, {
        dir,
        state: conf === L ? 'triggered' : 'forming',
        anchor: P.t[f],
        score: sc.score,
        entry,
        type: conf === L && stopMode ? 'stop' : 'market',
        zone: [tz.lo, tz.hi],
        stop,
        targets: tg.targets,
        rs: [],
        reasons,
        waitingFor:
          conf === L
            ? undefined
            : [`Absorption confirmation at the zone: ${minAbs - count > 0 ? `${minAbs - count} more` : 'an'} absorption print/cell (or absorption + delta flip) within ${win - (L - f)} bar(s)`, `No close ${w.below} the zone's far ${w.edge} edge ${fmtP(P, far)}`],
        how: stopMode ? `On the confirmation bar's close, place a buy-stop just ${w.beyond} its ${w.far} (${fmtP(P, entry)}); cancel if not filled within 3 bars.` : 'Enter at market on the close of the confirmation bar.',
        invalidation: `A close beyond the zone's far ${w.edge} edge (${fmtP(P, far)}), or ${win} bars after the test without absorption confirmation.`,
        management: mgmt(dir, { trail: 'swing', extra: `TP2 = ${tg.tp2Src}; TP3 = 3R.` }),
        expires: conf === L ? (stopMode ? 3 : 1) : Math.max(1, win - (L - f)),
        meta: { zoneLo: tz.lo, zoneHi: tz.hi, poc: tz.poc, absorptions: count, printT: best?.t ?? P.t[f], print: best?.price ?? tz.poc, rings, src: best ? (best.real ? 'real big print' : 'proxy: heavy footprint cell') : 'waiting', share: +tz.share.toFixed(3), rr2: +tg.rr2.toFixed(2) },
      }),
    );
  }
  return out;
}

// ── Detector 3: footprint absorption (delta divergence + max delta) ──────────

function runDeltaAbsorption(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ctx = P.ctx;
  const fp = ctx.fp;
  const L = P.L;
  if (!fp || fp.length !== ctx.bars.length || !(ctx.tick > 0) || L < 21) return [];
  const fb = fp[fp.length - 1];
  const b = P.b[L];
  // Data rule: delta / max delta are estimates on approx (candle-derived) bars — skip them entirely.
  if (!fb || fb.start !== P.t[L] || fb.approx || b.approx) return [];
  const delta = fb.delta;
  const vol = P.v[L];
  if (!(vol > 0) || !Number.isFinite(delta) || delta === 0) return [];
  // (a) Big volume.
  const volMode = str(p, 'volMode', 'sma');
  const volMult = num(p, 'volMult', 1.8);
  let ref = 0;
  let mult = 0;
  if (volMode === 'p80') {
    const prior = P.v.slice(Math.max(0, L - 100), L).sort((x, y) => x - y);
    if (prior.length < 20) return [];
    ref = prior[Math.min(prior.length - 1, Math.floor(0.8 * prior.length))];
    if (!(vol >= ref)) return [];
    mult = ref > 0 ? vol / ref : 0;
  } else {
    for (let k = L - 20; k < L; k++) ref += P.v[k];
    ref /= 20;
    mult = ref > 0 ? vol / ref : 0;
    if (!(mult >= volMult)) return [];
  }
  // Direction = the absorbing side the delta and the confirmation agree with: +Δ at a low → long, −Δ at a high → short.
  const dir: Dir = delta > 0 ? 'long' : 'short';
  const s = sgn(dir);
  const N = Math.max(2, Math.round(num(p, 'swingBars', 5)));
  if (L < N) return [];
  let ext = dir === 'long' ? Infinity : -Infinity;
  for (let k = L - N; k < L; k++) ext = dir === 'long' ? Math.min(ext, P.l[k]) : Math.max(ext, P.h[k]);
  const A = atrAt(P, L);
  const tolS = num(p, 'swingTolAtr', 0.1) * A;
  const extreme = dir === 'long' ? P.l[L] : P.h[L];
  const atSwing = dir === 'long' ? extreme <= ext + tolS : extreme >= ext - tolS;
  if (!atSwing) return [];
  // (b) Delta divergence.
  const divMode = str(p, 'divMode', 'candle');
  const pb = P.b[L - 1];
  let divOk: boolean;
  let divText: string;
  if (divMode === 'swing') {
    const newExt = dir === 'long' ? P.l[L] < ext : P.h[L] > ext;
    const stronger = !!pb && !pb.approx && pb.delta !== undefined && (delta - pb.delta) * s > 0;
    divOk = newExt && stronger;
    divText = `Delta divergence (swing): ${dir === 'long' ? 'lower low' : 'higher high'} than the prior ${N} bars while delta is ${dir === 'long' ? 'positive and above' : 'negative and below'} the prior bar's`;
  } else {
    divOk = dir === 'long' ? P.c[L] < P.o[L] : P.c[L] > P.o[L];
    divText = `Delta divergence (candle): a ${dir === 'long' ? 'down / red' : 'up / green'} bar with ${dir === 'long' ? 'positive' : 'negative'} delta — aggression that failed to move price`;
  }
  if (!divOk) return [];
  // "Max delta matches current delta": closed at (or near) its intrabar delta extreme.
  const ratio = num(p, 'maxDeltaRatio', 0.9);
  const md = dir === 'long' ? fb.maxDelta : fb.minDelta;
  const mdFit = md * s > 0 ? delta / md : 0;
  const mdOk = md * s > 0 && mdFit >= ratio;
  const mdMode = str(p, 'maxDeltaMode', 'required');
  if (mdMode === 'required' && !mdOk) return [];
  if (!trendOk(P, dir, p)) return [];

  const stop = extreme - s * Math.max(num(p, 'bufTicks', 2) * P.tick, num(p, 'buf', 0.2) * A);
  const entry = P.c[L];
  const reasons = [
    `Big volume: ${vol.toFixed(2)} = ${mult.toFixed(2)}× ${volMode === 'p80' ? 'the 80th percentile of the prior 100 bars' : 'SMA(volume, 20)'}`,
    divText,
    `At a swing ${dir === 'long' ? 'low' : 'high'}: ${fmtP(P, extreme)} vs the prior ${N}-bar ${dir === 'long' ? 'low' : 'high'} ${fmtP(P, ext)}`,
    mdOk
      ? `Max delta confirmation: delta ${delta.toFixed(2)} is ${(mdFit * 100).toFixed(0)}% of the bar's ${dir === 'long' ? 'max' : 'min'} delta ${md.toFixed(2)} (closed at its intrabar delta extreme)`
      : `Max delta NOT matched (delta ${delta.toFixed(2)} vs ${dir === 'long' ? 'max' : 'min'} ${md.toFixed(2)}) — no bonus`,
    'Delta is real (exact footprint from trade prints, not a candle estimate)',
  ];
  let score = 45 + Math.min(12, Math.max(0, mult - (volMode === 'p80' ? 1 : volMult)) * 8);
  const share = Math.abs(delta) / vol;
  score += Math.min(10, share * 40);
  if (mdOk) score += Math.min(8, Math.max(0, mdFit - 0.8) * 40) + (mdMode === 'bonus' ? 8 : 0);
  if (Math.abs(extreme - ext) <= tolS) score += 4;
  // HVN confluence (zones of closed periods, still untouched before this bar).
  if (fb.start === P.t[L] && P.n <= fp.length) {
    const eng = hvnZonesFor(ctx, fp, p);
    const tick = ctx.tick;
    const tolZ = num(p, 'tolTicks', 4) * tick;
    let hit: HvnZone | undefined;
    for (const per of eng.periods)
      for (const z of per.zones) if (extreme >= z.loRow * tick - tolZ && extreme <= z.hiRow * tick + tolZ && (z.touchTs === undefined || z.touchTs >= P.t[L])) hit = z;
    if (hit) {
      score += 8;
      reasons.push(`At an HVN zone ${fmtP(P, hit.loRow * tick)}–${fmtP(P, hit.hiRow * tick)} of a closed ${str(p, 'period', 'session')} period`);
    }
  }
  // Absorption cells / real prints in the bar's extreme quarter.
  const rg = P.h[L] - P.l[L];
  const ab = dir === 'long' ? absorptionAt(P, L, dir, P.l[L], P.l[L] + 0.25 * rg, p) : absorptionAt(P, L, dir, P.h[L] - 0.25 * rg, P.h[L], p);
  if (ab.events.length) {
    score += Math.min(8, ab.events.length * 4);
    reasons.push(`${ab.events.length} absorption ${ab.source === 'real' ? 'big print(s)' : 'heavy cell(s)'} in the bar's ${dir === 'long' ? 'lower' : 'upper'} quarter`);
  }
  const tgts: number[] = [];
  const sw = nextSwing(P, entry, dir);
  if (sw !== undefined) tgts.push(sw);
  const vw = vwap(P, ctx.tz, hhmm(str(p, 'sessionStart', '00:00'))).vw[L];
  if (Number.isFinite(vw) && (vw - entry) * s > 0) tgts.push(vw);
  return [
    mk(id, P, {
      dir,
      state: 'triggered',
      anchor: P.t[L],
      score,
      entry,
      type: 'market',
      stop,
      targets: tgts,
      rs: [1, 2],
      reasons,
      how: 'Enter at market on the close of the absorption bar.',
      invalidation: `A trade ${dir === 'long' ? 'below' : 'above'} the absorption bar's ${dir === 'long' ? 'low' : 'high'} (stop ${fmtP(P, stop)}).`,
      management: 'Take 50% at TP1 (1R) and move the stop to breakeven; hold the rest for 2R / the next swing or VWAP.',
      expires: 1,
      meta: { volMult: +mult.toFixed(2), deltaShare: +share.toFixed(3), maxDeltaFit: +mdFit.toFixed(2), print: extreme, printT: P.t[L], rings: ab.events.map((e) => `${P.t[L]}:${e.price}`).join(','), src: 'real footprint delta' },
    }),
  ];
}

// ── Definitions ──────────────────────────────────────────────────────────────

export const ABSORPTION_HVN_DETECTORS: Detector[] = [
  define({
    id: 'absorption-hvn',
    name: 'Absorption at HVN',
    family: OF,
    summary:
      'Reversal at an untouched HVN zone of a closed profile period: a big sell (buy) print absorbed in the zone after a push into it, bar holds, next bar closes beyond the absorption bar (or delta flips). Real big prints when available, else a heavy-footprint-cell proxy (never on approx bars).',
    style: ['day', 'scalp'],
    minBars: 60,
    maxTf: 3_600_000,
    params: [...SHARED, { key: 'touchBars', label: 'Absorption within N bars of the first touch', type: 'number', default: 1, min: 1, max: 5, step: 1 }, { key: 'confirmBars', label: 'Confirmation within N bars', type: 'number', default: 2, min: 1, max: 5, step: 1 }],
    run: runAbsorptionHvn,
  }),
  define({
    id: 'hvn-test-absorption',
    name: 'HVN level test + absorption confirmation',
    family: OF,
    summary:
      'First test of an untouched HVN zone of a closed period (forming), then ≥ M absorption prints/cells at the zone (or absorption + delta flip) within N bars while the zone holds; stop entry beyond the confirmation bar (or market), stop beyond the far edge.',
    style: ['day', 'scalp'],
    minBars: 60,
    maxTf: 3_600_000,
    params: [
      ...SHARED,
      { key: 'window', label: 'Confirmation window after the test (bars)', type: 'number', default: 6, min: 1, max: 20, step: 1 },
      { key: 'minAbs', label: 'Absorption prints/cells required (2+ = clustered)', type: 'number', default: 1, min: 1, max: 6, step: 1 },
      { key: 'entryMode', label: 'Entry', type: 'select', default: 'stop', options: ['stop', 'market'] },
    ],
    run: runTestAbsorption,
  }),
  define({
    id: 'footprint-delta-absorption',
    name: 'Footprint absorption (delta divergence + max delta)',
    family: OF,
    summary:
      'Big-volume bar (≥ 1.8× SMA20 or ≥ p80) at a swing low/high whose delta diverges from price (red bar with +Δ, or a lower low with rising +Δ) and closes at its intrabar max (min) delta; market entry on the close, stop beyond the bar. Exact footprints only (approx bars skipped).',
    style: ['scalp', 'day'],
    minBars: 30,
    maxTf: 3_600_000,
    params: [
      { key: 'volMode', label: 'Big volume test', type: 'select', default: 'sma', options: ['sma', 'p80'] },
      { key: 'volMult', label: 'Volume ≥ × SMA(volume, 20)', type: 'number', default: 1.8, min: 1, max: 5, step: 0.1 },
      { key: 'divMode', label: 'Delta divergence', type: 'select', default: 'candle', options: ['candle', 'swing'] },
      { key: 'swingBars', label: 'Swing lookback (bars)', type: 'number', default: 5, min: 2, max: 30, step: 1 },
      { key: 'swingTolAtr', label: 'Swing tolerance (×ATR)', type: 'number', default: 0.1, min: 0, max: 1, step: 0.05 },
      { key: 'maxDeltaRatio', label: 'Δ ≥ ratio × max Δ', type: 'number', default: 0.9, min: 0.5, max: 1, step: 0.05 },
      { key: 'maxDeltaMode', label: 'Max-delta match', type: 'select', default: 'required', options: ['required', 'bonus'] },
      { key: 'trend', label: 'HTF trend filter (close vs HTF EMA20)', type: 'boolean', default: false },
      { key: 'bufTicks', label: 'Stop buffer (ticks, max with ×ATR)', type: 'number', default: 2, min: 0, max: 40, step: 1 },
      { ...P_BUF, default: 0.2 },
      { key: 'period', label: 'HVN period (score bonus)', type: 'select', default: 'session', options: ['session', '30m', '1h', '4h', 'day'] },
      { key: 'sessionStart', label: 'Session start (VWAP / HVN)', type: 'select', default: '00:00', options: ['00:00', '08:00', '09:30', '17:00', '18:00'] },
      { key: 'k', label: 'Absorption cells: ≥ mean + k·σ', type: 'number', default: 2, min: 1, max: 6, step: 0.25 },
    ],
    run: runDeltaAbsorption,
  }),
];
