/**
 * Stat Scanner engine (pure): the Stat Arb (Pairs) and Stat Solo (Single asset) engines on many markets at once,
 * reduced to one row per pair / asset with every signal type it shows on its newest closed bars.
 *
 *  Pairs (statArb.ts analyze + backtest + rallies):
 *    ENTRY     pair-reversion signal on the newest bar (gap beyond its P-threshold, filters passed)
 *    BREAKOUT  rally catcher: the leader confirmed a big move, the target follows
 *    EARLY     rally catcher: the target is moving before the leader confirms
 *    TRAP      a rally that failed fast (fade it / stay out)
 *    STRETCH   gap z ≥ 2 but no entry yet (watch)
 *    WEAK      R² of the fit < 0.2: the relationship is not holding (signals unreliable)
 *  Single asset (statSolo.ts analyzeSolo):
 *    FADE / TRAP  Stat Solo's own signal on the newest bar (stretch fade toward fair, stop-run trap)
 *    SWEEP        a stop pool swept in the last 3 bars
 *    ABSORB       absorption (big volume, small range) in the last 3 bars: buyers / sellers defending
 *    POOL         an untouched stop pool within 1 ATR (liquidity magnet above / below)
 *    STRETCH      |z| ≥ 75 % of the entry z (watch)
 *    + regime (reverting / trending / random), premium / discount vs fair, the walk-forward record.
 *
 * score = best signal strength × 10 + |z| + record edge: the scanner sorts by it.
 */
import { alignSeries, analyze, backtest, rallies, rallyStats, RALLY_DEFAULTS, SA_DEFAULTS, SA_PAIRS, saStats, type RallyParams, type SaPair, type SaParams, type SBar } from './statArb';
import { analyzeSolo, SOLO_DEFAULTS, type SoloBar, type SoloParams, type SoloRegime } from './statSolo';
import type { StarView } from '../ui/starCard';
import { starPairView, starSoloView } from './statStarViews';

export type ScanCode = 'ENTRY' | 'BREAKOUT' | 'EARLY' | 'TRAP' | 'STRETCH' | 'WEAK' | 'FADE' | 'SWEEP' | 'ABSORB' | 'POOL' | 'BANDS' | 'LEAD' | 'COPULA' | 'RATIO' | 'CORRBRK';
export interface ScanSig {
  code: ScanCode;
  /** +1 buy (the target / the asset), −1 sell, 0 no side. */
  side: 1 | -1 | 0;
  /** 3 = act now, 2 = setting up, 1 = watch / info. */
  strength: 1 | 2 | 3;
  text: string;
  barsAgo: number;
}
export const SCAN_STRENGTH: Record<ScanCode, 1 | 2 | 3> = { ENTRY: 3, BREAKOUT: 3, FADE: 3, TRAP: 3, EARLY: 2, SWEEP: 2, ABSORB: 2, STRETCH: 1, POOL: 1, WEAK: 1, BANDS: 2, LEAD: 2, COPULA: 2, RATIO: 2, CORRBRK: 1 };
/** Signals that do not mean "trade": a weak fit, a nearby pool, a correlation break (a warning). */
const INFO: ReadonlySet<ScanCode> = new Set(['WEAK', 'POOL', 'CORRBRK']);

// ── ★ extra models (Stat Arb* / Stat Solo*) ──
export interface StarSummary {
  regime: 'revert' | 'trend' | 'unclear';
  regimeZ: number;
  /** What the regime auto-switch says to use now. */
  use: string;
  /** ML filter's win odds for the live base signal (undefined = no live signal or too few past ones). */
  mlP?: number;
  corrBreaking: boolean;
  /** Score change from the ★ models (regime fit, ML odds). */
  adj: number;
  /** One line: what the ★ models say. */
  note: string;
}
/** A ★ model's live read counts by its own unseen record: edge → 3 (act), too few trades → 1 (watch), no edge → left out. */
const gradeOf = (r: { n: number; avg: number }, min: number): 1 | 3 | undefined => (r.n < min ? 1 : r.avg > 0 ? 3 : undefined);
/**
 * The ★ card's live reads as scanner signals plus a summary: BANDS / COPULA / RATIO / LEAD sides (strength 3 when their
 * unseen record has an edge), CORRBRK warning, and the regime and ML filter as score changes on the base signals.
 */
export function starSignals(v: StarView, base: readonly ScanSig[]): { sigs: ScanSig[]; star?: StarSummary } {
  const out: ScanSig[] = [];
  const [A, B] = v.names;
  const pair = B !== undefined;
  const legs = (side: number) => (pair ? (side > 0 ? `buy ${A} / sell ${B}` : `sell ${A} / buy ${B}`) : side > 0 ? `buy ${A}` : `sell ${A}`);
  const bg = v.bands?.b.side ? gradeOf(v.bands.b.oos, 8) : undefined;
  if (v.bands && v.bands.b.side && bg) {
    const b = v.bands.b;
    out.push({ code: 'BANDS', side: b.side, strength: bg, text: `calculated bands: z ${b.z.toFixed(2)} past ±${b.entry.toFixed(2)} → ${legs(b.side)} (unseen ${b.oos.n} trades, ${b.oos.avg.toFixed(1)} bp avg)`, barsAgo: 0 });
  }
  const cg = v.copula?.side ? gradeOf(v.copula.rec, 15) : undefined;
  if (v.copula && v.copula.side && cg) {
    const c = v.copula;
    out.push({ code: 'COPULA', side: c.side, strength: cg, text: `copula mispricing ${c.mi.toFixed(2)} (±${c.open.toFixed(1)}) → ${legs(c.side)} (${c.rec.n} trades, ${c.rec.avg.toFixed(1)} bp avg)`, barsAgo: 0 });
  }
  const rg = v.ratio?.side ? gradeOf(v.ratio.rec, 8) : undefined;
  if (v.ratio && v.ratio.side && rg) {
    const r = v.ratio;
    out.push({ code: 'RATIO', side: r.side, strength: rg, text: `ratio at its ${Math.round(r.pct * 100)}th percentile of ${r.look} bars → ${legs(r.side)} (${r.rec.n} trades, ${r.rec.avg.toFixed(1)} bp avg)`, barsAgo: 0 });
  }
  const lg = v.lead && v.lead.leader !== 'none' && v.lead.live?.side ? gradeOf(v.lead.test, 15) : undefined;
  if (v.lead && v.lead.leader !== 'none' && v.lead.live?.side && lg) {
    const l = v.lead;
    const fol = l.leader === 'b' ? A : B;
    // Side on the target leg only when the target is the follower.
    const side = l.leader === 'b' ? l.live!.side : 0;
    out.push({ code: 'LEAD', side, strength: lg, text: `${l.leader === 'b' ? B : A} leads by ${l.lag} bar${l.lag > 1 ? 's' : ''} and moved big → ${l.live!.side > 0 ? 'buy' : 'sell'} ${fol} (unseen ${l.test.n} trades, ${l.test.avg.toFixed(1)} bp avg)`, barsAgo: 0 });
  }
  if (v.corr?.breaking) out.push({ code: 'CORRBRK', side: 0, strength: 1, text: `correlation breaking (${v.corr.short.toFixed(2)} vs ${v.corr.long.toFixed(2)}): fades are risky`, barsAgo: 0 });
  if (!v.regime) return { sigs: out };
  const g = v.regime;
  const fadeLike = base.some((s) => s.code === 'ENTRY' || s.code === 'FADE');
  const brkLike = base.some((s) => s.code === 'BREAKOUT' || s.code === 'EARLY');
  let adj = 0;
  const why: string[] = [];
  if (fadeLike && g.now === 'trend') {
    adj -= 4;
    why.push('trend regime: the switch skips fades');
  } else if (fadeLike && g.now === 'revert') {
    adj += 1;
    why.push('revert regime fits the fade');
  }
  if (brkLike && g.now === 'trend') {
    adj += 1;
    why.push('trend regime fits the breakout');
  } else if (brkLike && g.now === 'revert') adj -= 1;
  if (v.corr?.breaking && fadeLike) adj -= 2;
  const mlP = v.meta?.live ? v.meta.m.p : undefined;
  if (mlP !== undefined) {
    adj += mlP >= 0.5 ? 2 * (mlP - 0.5) * 4 : -3;
  }
  const use = g.now === 'revert' ? g.fade : g.now === 'trend' ? g.brk : 'stand aside';
  return {
    sigs: out,
    star: { regime: g.now, regimeZ: g.z, use, mlP, corrBreaking: !!v.corr?.breaking, adj, note: why.join(' · ') || `regime ${g.now} → ${use}` },
  };
}


export function scoreOf(sigs: readonly ScanSig[], z: number, edge: number): number {
  const best = sigs.filter((s) => !INFO.has(s.code)).reduce((m, s) => Math.max(m, s.strength), 0);
  return best * 10 + Math.min(5, Math.abs(Number.isFinite(z) ? z : 0)) + Math.max(-2, Math.min(2, Number.isFinite(edge) ? edge : 0));
}

// ── Pairs ──
/** More pairs for the scanner (the Stat Arb window keeps its own list). Free sources only. */
export const SCAN_EXTRA_PAIRS: readonly SaPair[] = [
  { id: 'nq-dji', label: 'NQ ~ Dow', names: ['NDX', 'DJI'], minLegs: 2, sources: [{ label: 'Weltrade NDX / DJI CFDs', kind: 'weltrade', syms: ['NDXUSD_r', 'DJIUSD_r'], costBps: 1 }], note: '' },
  { id: 'silver-plat', label: 'Silver ~ Platinum', names: ['XAG', 'XPT'], minLegs: 2, sources: [{ label: 'Weltrade XAGUSD / XPTUSD', kind: 'weltrade', syms: ['XAGUSD_r', 'XPTUSD_r'], costBps: 3 }], note: '' },
  { id: 'eur-jpy', label: 'EURUSD ~ USDJPY', names: ['EUR', 'JPY'], minLegs: 2, sources: [{ label: 'Weltrade EURUSD / USDJPY', kind: 'weltrade', syms: ['EURUSD_r', 'USDJPY_r'], costBps: 0.5 }], note: 'β is negative: both are the dollar.' },
  { id: 'eur-dxy', label: 'EURUSD ~ DXY', names: ['EUR', 'DXY'], minLegs: 2, sources: [{ label: 'Weltrade EURUSD / DXY', kind: 'weltrade', syms: ['EURUSD_r', 'DXYUSD_r'], costBps: 0.5 }], note: '' },
  { id: 'sol-eth', label: 'SOL ~ ETH', names: ['SOL', 'ETH'], minLegs: 2, sources: [{ label: 'Binance USDⓈ-M perps', kind: 'binance', syms: ['SOLUSDT', 'ETHUSDT'], costBps: 5, realDelta: true }], note: '' },
  { id: 'bnb-btc', label: 'BNB ~ BTC', names: ['BNB', 'BTC'], minLegs: 2, sources: [{ label: 'Binance USDⓈ-M perps', kind: 'binance', syms: ['BNBUSDT', 'BTCUSDT'], costBps: 5, realDelta: true }], note: '' },
  { id: 'xrp-btc', label: 'XRP ~ BTC', names: ['XRP', 'BTC'], minLegs: 2, sources: [{ label: 'Binance USDⓈ-M perps', kind: 'binance', syms: ['XRPUSDT', 'BTCUSDT'], costBps: 5, realDelta: true }], note: '' },
  { id: 'doge-btc', label: 'DOGE ~ BTC', names: ['DOGE', 'BTC'], minLegs: 2, sources: [{ label: 'Binance USDⓈ-M perps', kind: 'binance', syms: ['DOGEUSDT', 'BTCUSDT'], costBps: 5, realDelta: true }], note: '' },
  { id: 'link-eth', label: 'LINK ~ ETH', names: ['LINK', 'ETH'], minLegs: 2, sources: [{ label: 'Binance USDⓈ-M perps', kind: 'binance', syms: ['LINKUSDT', 'ETHUSDT'], costBps: 5, realDelta: true }], note: '' },
  { id: 'avax-sol', label: 'AVAX ~ SOL', names: ['AVAX', 'SOL'], minLegs: 2, sources: [{ label: 'Binance USDⓈ-M perps', kind: 'binance', syms: ['AVAXUSDT', 'SOLUSDT'], costBps: 5, realDelta: true }], note: '' },
];

/** Every pair the scanner can run on free sources (sources that need the chart's futures feed are dropped). */
export function scanPairs(): SaPair[] {
  return [...SA_PAIRS, ...SCAN_EXTRA_PAIRS].map((p) => ({ ...p, sources: p.sources.filter((s) => s.kind !== 'chart') })).filter((p) => p.sources.length > 0);
}

export interface PairScan {
  z: number;
  gap: number;
  thr: number;
  r2: number;
  beta: number[];
  /** Newest closed target price. */
  price: number;
  bars: number;
  sigs: ScanSig[];
  score: number;
  /** Pair-reversion record (walk-forward, after costs, $) and the rally catcher's record (bp). */
  revert: { n: number; win: number; net: number };
  rally: { n: number; win: number; netBp: number; traps: number };
  t: number;
  /** ★ scan only: the extra models' summary. */
  star?: StarSummary;
}

/** One pair from its legs' closed bars (target first). `recent` = how many bars back a rally event still counts. */
export function scanPair(legs: ReadonlyArray<readonly SBar[]>, p: Partial<SaParams> = {}, rp: Partial<RallyParams> = {}, recent = 2, star?: { names: string[]; mode: 'rally' | 'revert'; tf: number }): PairScan | undefined {
  const P: SaParams = { ...SA_DEFAULTS, ...p };
  const R: RallyParams = { ...RALLY_DEFAULTS, ...rp };
  if (legs.length < 2) return undefined;
  const al = alignSeries(legs);
  const y = al[0];
  const xs = al.slice(1);
  if (y.length < P.N + 20) return undefined;
  const pts = analyze(y, xs, P);
  const last = pts[pts.length - 1];
  if (!last) return undefined;
  const n = y.length;
  const trades = backtest(y, xs, pts, P);
  const st = saStats(trades);
  // The target leg's round-trip cost, as the Stat Arb window computes it.
  const pxY = y[n - 1].c;
  const costBp = P.commission > 0 ? ((2 * P.commission + P.slipTicks * P.tickY * P.multY) / (pxY * P.multY)) * 1e4 : 2 * (P.costBps ?? 0);
  const ev = rallies(y, pts, R, costBp);
  const rs = rallyStats(ev);
  const sigs: ScanSig[] = [];
  if (last.signal !== 0) sigs.push({ code: 'ENTRY', side: last.signal, strength: 3, text: `gap ${last.gap.toFixed(1)} bp beyond ${last.thr.toFixed(1)} bp: ${last.signal > 0 ? 'buy target / sell hedge' : 'sell target / buy hedge'}`, barsAgo: 0 });
  for (const e of ev) {
    const ago = n - 1 - e.i;
    if (ago > recent || ago < 0) continue;
    const code: ScanCode = e.kind === 'early' ? 'EARLY' : e.kind === 'breakout' ? 'BREAKOUT' : 'TRAP';
    sigs.push({ code, side: e.side, strength: SCAN_STRENGTH[code], text: `${code === 'TRAP' ? 'failed rally' : 'rally'}: move ${e.move.toFixed(0)} bp (big = ${e.thr.toFixed(0)} bp), leader ${e.lead.toFixed(0)} bp`, barsAgo: ago });
  }
  if (!sigs.some((s) => s.code === 'ENTRY') && Math.abs(last.z) >= 2) sigs.push({ code: 'STRETCH', side: last.z < 0 ? 1 : -1, strength: 1, text: `gap z ${last.z.toFixed(2)}: stretched, no entry yet`, barsAgo: 0 });
  const weak = Number.isFinite(last.r2) && last.r2 < 0.2;
  if (weak) sigs.push({ code: 'WEAK', side: 0, strength: 1, text: `R² ${last.r2.toFixed(2)}: the legs are not moving together now`, barsAgo: 0 });
  const edge = st.n >= 5 ? (st.win - 0.5) * 4 : 0;
  let starRes: ReturnType<typeof starSignals> | undefined;
  if (star) {
    starRes = starSignals(starPairView({ names: star.names, y, xs, pts, trades, ral: ev, costBp, multY: P.multY, mode: star.mode, tf: star.tf }), sigs);
    sigs.push(...starRes.sigs);
  }
  sigs.sort((a, b) => b.strength - a.strength || a.barsAgo - b.barsAgo);
  return {
    z: last.z,
    gap: last.gap,
    thr: last.thr,
    r2: last.r2,
    beta: last.beta,
    price: y[n - 1].c,
    bars: n,
    sigs,
    score: scoreOf(sigs, last.z, edge) - (weak ? 3 : 0) + (starRes?.star?.adj ?? 0),
    star: starRes?.star,
    revert: { n: st.n, win: st.win, net: st.net },
    rally: { n: rs.n, win: rs.win, netBp: rs.netBp, traps: rs.traps },
    t: y[n - 1].t,
  };
}

// ── Single asset ──
export interface SoloScan {
  price: number;
  fair: number;
  z: number;
  regime: SoloRegime;
  vr: number;
  halfLife: number;
  premium: 'premium' | 'discount' | 'fair';
  sigs: ScanSig[];
  score: number;
  /** Stat Solo's plan when it has a signal. */
  plan?: { entry: number; stop: number; target1: number; target2?: number; why: string };
  record: { n: number; hit: number; avgBps: number; pf: number };
  bars: number;
  t: number;
  /** ★ scan only: the extra models' summary. */
  star?: StarSummary;
}

export function scanSolo(bars: readonly SoloBar[], p: Partial<SoloParams> = {}, recent = 3, star?: { name: string; tf: number }): SoloScan | undefined {
  const P: SoloParams = { ...SOLO_DEFAULTS, ...p };
  const r = analyzeSolo(bars, P);
  if (!r) return undefined;
  const n = bars.length;
  const sigs: ScanSig[] = [];
  const atr = r.atr[n - 1];
  const price = r.last.price;
  if (r.signal) {
    const code: ScanCode = r.signal.kind === 'fade' ? 'FADE' : 'TRAP';
    sigs.push({ code, side: r.signal.side, strength: 3, text: r.signal.why, barsAgo: 0 });
  }
  for (const pl of r.pools) {
    if (pl.sweptAt !== undefined && n - 1 - pl.sweptAt <= recent && pl.sweptAt <= n - 1) {
      // Buy-side stops swept above = a possible top; sell-side swept below = a possible bottom.
      sigs.push({ code: 'SWEEP', side: pl.side === 'buy-side' ? -1 : 1, strength: 2, text: `${pl.side} stops at ${pl.price.toPrecision(6)} swept (${pl.touches} touches)`, barsAgo: n - 1 - pl.sweptAt });
    }
  }
  for (const a of r.absorption) {
    const ago = n - 1 - a.i;
    if (ago >= 0 && ago <= recent) sigs.push({ code: 'ABSORB', side: a.defender === 'buyers' ? 1 : -1, strength: 2, text: `${a.defender} absorbing at ${a.price.toPrecision(6)}`, barsAgo: ago });
  }
  if (Number.isFinite(atr) && atr > 0) {
    const near = r.pools.filter((q) => q.sweptAt === undefined && Math.abs(q.price - price) <= atr).sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price))[0];
    if (near) sigs.push({ code: 'POOL', side: near.side === 'buy-side' ? 1 : -1, strength: 1, text: `${near.side} stops ${near.price > price ? 'above' : 'below'} at ${near.price.toPrecision(6)} (${(Math.abs(near.price - price) / atr).toFixed(2)} ATR away)`, barsAgo: 0 });
  }
  if (!r.signal && Math.abs(r.last.z) >= 0.75 * P.entryZ) sigs.push({ code: 'STRETCH', side: r.last.z < 0 ? 1 : -1, strength: 1, text: `z ${r.last.z.toFixed(2)} vs entry ±${P.entryZ}: stretched ${r.last.z < 0 ? 'below' : 'above'} fair`, barsAgo: 0 });
  const all = r.stats.all;
  const edge = all.n >= 5 ? (all.hit - 0.5) * 4 : 0;
  // A fade in a trending regime fights the trend: rank it lower.
  const penalty = r.signal?.kind === 'fade' && r.regime === 'trending' ? 4 : 0;
  let starRes: ReturnType<typeof starSignals> | undefined;
  if (star) {
    starRes = starSignals(starSoloView(star.name, bars, r, P, star.tf), sigs);
    sigs.push(...starRes.sigs);
  }
  sigs.sort((a, b) => b.strength - a.strength || a.barsAgo - b.barsAgo);
  return {
    price,
    fair: r.last.fair,
    z: r.last.z,
    regime: r.regime,
    vr: r.vr,
    halfLife: r.halfLife,
    premium: r.last.premium,
    sigs,
    score: scoreOf(sigs, r.last.z, edge) - penalty + (starRes?.star?.adj ?? 0),
    star: starRes?.star,
    plan: r.signal ? { entry: r.signal.entry, stop: r.signal.stop, target1: r.signal.target1, target2: r.signal.target2, why: r.signal.why } : undefined,
    record: { n: all.n, hit: all.hit, avgBps: all.avgBps, pf: all.pf },
    bars: n,
    t: bars[n - 1].t,
  };
}

/** Which rows pass the window's filter. */
export type ScanFilter = 'all' | 'signals' | 'act' | 'buy' | 'sell';
export const SCAN_FILTERS: Array<[ScanFilter, string]> = [
  ['signals', 'Any signal'],
  ['act', 'Act now (ENTRY · BREAKOUT · FADE · TRAP)'],
  ['buy', 'Buy side'],
  ['sell', 'Sell side'],
  ['all', 'Everything'],
];
export const scanFilterOf = (v: unknown): ScanFilter => (SCAN_FILTERS.some(([k]) => k === v) ? (v as ScanFilter) : 'signals');
export function scanShows(sigs: readonly ScanSig[] | undefined, f: ScanFilter): boolean {
  if (f === 'all') return true;
  const s = (sigs ?? []).filter((x) => !INFO.has(x.code));
  if (f === 'signals') return s.length > 0;
  if (f === 'act') return s.some((x) => x.strength === 3);
  if (f === 'buy') return s.some((x) => x.side > 0);
  return s.some((x) => x.side < 0);
}

/** New strong signals since the last scan (per market key), for alerts. The first sighting only seeds `seen`. */
export function newSignals(seen: Map<string, string>, rows: ReadonlyArray<{ key: string; sigs: readonly ScanSig[] }>, minStrength: 1 | 2 | 3 = 2): Array<{ key: string; sig: ScanSig }> {
  const out: Array<{ key: string; sig: ScanSig }> = [];
  for (const r of rows) {
    const top = r.sigs.filter((s) => s.strength >= minStrength && !INFO.has(s.code));
    const sig = top.map((s) => `${s.code}${s.side}`).join(',');
    const prev = seen.get(r.key);
    if (prev !== undefined && sig && sig !== prev) {
      const before = new Set(prev.split(','));
      for (const s of top) if (!before.has(`${s.code}${s.side}`)) out.push({ key: r.key, sig: s });
    }
    seen.set(r.key, sig);
  }
  return out;
}

/** Single-asset market lists (free feeds). */
export const SOLO_PRESETS: Array<{ id: string; label: string; kind: string; syms: string[] }> = [
  { id: 'wt', label: 'Weltrade: metals, FX, indices, oil', kind: 'weltrade', syms: ['XAUUSD_r', 'XAGUSD_r', 'XPTUSD_r', 'EURUSD_r', 'GBPUSD_r', 'USDJPY_r', 'DXYUSD_r', 'SPXUSD_r', 'NDXUSD_r', 'DJIUSD_r', 'XTIUSD_r', 'XBRUSD_r'] },
  { id: 'bn', label: 'Binance perps: top crypto', kind: 'binance', syms: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT', 'AVAXUSDT', 'LTCUSDT', 'SUIUSDT', 'TONUSDT'] },
  { id: 'vest', label: 'Vest perps: gold, indices, stocks, crypto', kind: 'vest', syms: ['GC-PERP', 'SI-PERP', 'CL-PERP', 'NDX-USD-PERP', 'SPX-USD-PERP', 'BTC-PERP', 'ETH-PERP', 'SOL-PERP', 'EUR-USD-PERP', 'NVDA-USD-PERP', 'TSLA-USD-PERP', 'AAPL-USD-PERP'] },
];
