/**
 * Scanner for the book strategy library: every strategy of src/options/pdfLibrary.ts is built on a real chain
 * (nearest listed expiry to the book's DTE, strikes by the book's rule, priced at the chain's fair mid and IV) and
 * checked against the entry conditions its book gives:
 *  - generic: trend vs the strategy's direction, IV vs HV (and IV rank) vs its volatility side, POP for premium
 *    sellers, expiry near the book's DTE, quote width and open interest;
 *  - per book: the cheat-sheet row, Johnson's ratios (Θ > 0, Γ < 0, DTRRR / VTRRR above −4), the Pristine
 *    combination and 20 / 40 MA rule (Velez), the automatic Elliott count, the TARCH forecast vs IV (GARCH paper),
 *    the major-downtrend guard and fair-value rule (Trading Secrets).
 * A strategy is an ENTRY when every check that can be decided passes (at least three), WATCH at ≥ 2/3.
 * Analysis only — nothing is sent to a broker.
 */
import { contractAt, strikesOf, type Bar, type UsChain } from './chain';
import { fitGarch, forecastVol, pctLogReturns, volSignal, type GarchFit } from './garch';
import { dailyRms, positionRatios, WARNING_LEVEL } from './johnson';
import { buildModelLegs, PDF_STRATEGIES, type ModelMarket, type PdfId, type PdfStrategy } from './pdfLibrary';
import { CHEAT_SHEET, cheatCheck, majorDowntrend, optionAnalysis, type IvTrend } from './pdfRules';
import { bsm } from './pricing';
import { analyze, positionGreeks, type Env, type OptLeg } from './strategies';
import { expiryVols, hvClose, ivRank } from './vol';
import { runPristine } from '../indicators/pristineOptions';
import { ewAnalyze } from '../indicators/elliottOptions';

const DAY = 86_400_000;

export interface MarketState {
  symbol: string;
  spot: number;
  /** ATM IV of the expiry nearest 30 days. */
  atmIv: number;
  hv20?: number;
  /** IV rank 0..1 from the stored daily IV history (needs ≥ 20 days). */
  ivRank?: number;
  ivTrend?: IvTrend;
  trend?: 'up' | 'down' | 'flat';
  sma20?: number;
  sma50?: number;
  step: number;
  skew: number;
}

export interface ScanCheck {
  test: string;
  /** undefined = cannot be decided with the data at hand. */
  ok: boolean | undefined;
}

export type Bias = { dir: 'bull' | 'bear' | 'neutral'; vol: 'long' | 'short' | 'flat' };

export interface ScanRow {
  id: string;
  pdf: PdfId;
  name: string;
  symbol: string;
  bias: Bias;
  legs: OptLeg[];
  expDates: string[];
  dte: number;
  net: number;
  maxProfit: number;
  maxLoss: number;
  unlimitedLoss: boolean;
  pop: number;
  ev: number;
  /** EV ÷ capital at risk. */
  evPerRisk: number;
  checks: ScanCheck[];
  passed: number;
  known: number;
  score: number;
  status: 'entry' | 'watch' | 'no';
  error?: string;
}

const sma = (c: readonly number[], n: number, end = c.length) => (end >= n ? c.slice(end - n, end).reduce((a, b) => a + b, 0) / n : undefined);

/** Nearest listed strike increment around the spot. */
export function listedStep(chain: UsChain, exp: string): number {
  const ks = strikesOf(chain, exp);
  const d = ks.map((k, i) => (i ? k - ks[i - 1] : 0)).filter((x, i) => i && x > 0 && Math.abs(ks[i] - chain.spot) < chain.spot * 0.06);
  return d.length ? Math.min(...d) : Math.max(0.5, Number((chain.spot / 100).toPrecision(1)));
}

/**
 * The PDFs write strikes in steps of one listed strike on contracts whose strikes are ~1–2 % apart (NIFTY 100s,
 * RUT 10s). Chains like SPY list $1 strikes (0.15 %), which would make every spread a few dollars wide, so the
 * scanner's step is a multiple of the listed increment close to 1.5 % of the spot.
 */
export function strategyStep(spot: number, listed: number): number {
  return listed * Math.max(1, Math.round((spot * 0.015) / listed));
}

export function marketState(chain: UsChain, bars: readonly Bar[], ivHist: readonly number[] = []): MarketState {
  const vols = expiryVols(chain).filter((v) => v.atmIv && v.dte > 1);
  const v30 = vols.reduce<(typeof vols)[number] | undefined>((b, v) => (!b || Math.abs(v.dte - 30) < Math.abs(b.dte - 30) ? v : b), undefined);
  const atmIv = v30?.atmIv ?? 0.25;
  let skew = 0.3;
  if (v30?.put25 !== undefined && v30.call25 !== undefined) {
    const span = 2 * 0.674 * atmIv * Math.sqrt(Math.max(1, v30.dte) / 365);
    if (span > 0) skew = Math.max(-2, Math.min(3, (v30.put25 - v30.call25) / span));
  }
  const c = bars.map((b) => b.close);
  const s20 = sma(c, 20);
  const s50 = sma(c, 50);
  const s20prev = sma(c, 20, c.length - 5);
  let trend: MarketState['trend'];
  if (s20 !== undefined && s50 !== undefined && s20prev !== undefined) {
    const last = c[c.length - 1];
    trend = last > s20 && s20 > s50 && s20 > s20prev ? 'up' : last < s20 && s20 < s50 && s20 < s20prev ? 'down' : 'flat';
  }
  const h = ivHist.filter((x) => x > 0);
  const rk = h.length >= 20 ? ivRank(h, atmIv) : undefined;
  let ivTrend: IvTrend | undefined;
  if (h.length >= 10) {
    const a = h.slice(-5).reduce((x, y) => x + y, 0) / 5;
    const b = h.slice(-10, -5).reduce((x, y) => x + y, 0) / 5;
    ivTrend = a > b * 1.05 ? 'rising' : a < b * 0.95 ? 'falling' : 'stable';
  }
  return { symbol: chain.symbol, spot: chain.spot, atmIv, hv20: hvClose(bars, 20), ivRank: rk ? rk.rank / 100 : undefined, ivTrend, trend, sma20: s20, sma50: s50, step: strategyStep(chain.spot, v30 ? listedStep(chain, v30.expDate) : listedStep(chain, chain.expiries[0])), skew };
}

/** Direction and volatility side of a strategy, from its own Greeks on a neutral model market. */
export function strategyBias(st: Pick<PdfStrategy, 'legs' | 'dte'>, now = Date.UTC(2026, 0, 5)): Bias {
  const near = st.dte?.[0] ?? 30;
  const m: ModelMarket = { S: 100, iv: 0.25, skew: 0, r: 0.03, q: 0, now, nearDte: near, farDte: st.dte?.[1] && st.dte[1] > near ? st.dte[1] : near + 30, step: 2.5, qty: 1 };
  const legs = buildModelLegs(st, m);
  const env: Env = { r: 0.03, q: 0, now };
  const g = positionGreeks(legs, 100, env);
  // Direction: position delta in units of one 0.5-delta option (50 shares), capped at two units of size.

  const atmVega = bsm({ right: 'call', S: 100, K: 100, T: near / 365, sigma: 0.25, r: 0.03 }).vega * 100;
  const nOpt = Math.max(1, legs.filter((l) => l.kind !== 'stock').reduce((a, l) => a + Math.abs(l.qty), 0));
  const v = g.vega / (atmVega * Math.min(nOpt, 2));
  // Premium side: vega, or (spreads, whose vega is small) theta — a credit spread decays in the seller's favour.
  const atmTheta = Math.abs(bsm({ right: 'call', S: 100, K: 100, T: near / 365, sigma: 0.25, r: 0.03 }).theta) * 100;
  const th = g.theta / (atmTheta * Math.min(nOpt, 2));
  const vol: Bias['vol'] = v > 0.08 || (v > 0.02 && th < -0.08) ? 'long' : v < -0.08 || (v < 0.02 && th > 0.08) ? 'short' : 'flat';
  const d = g.delta / (50 * Math.min(Math.max(nOpt, 1), 2));
  return { dir: d > 0.15 ? 'bull' : d < -0.15 ? 'bear' : 'neutral', vol };
}

/**
 * Map model legs onto listed contracts: nearest listed expiry (keeping near / far legs on different expiries),
 * strike rescaled by moneyness from `modelSpot` to the chain spot, then the nearest listed strike; priced at the
 * chain's fair mid and IV. Stock legs keep their size at the chain spot.
 */
export function mapToChain(legs: readonly OptLeg[], chain: UsChain, modelSpot: number, now: number): { legs?: OptLeg[]; error?: string } {
  const exps = [...new Set(chain.contracts.map((x) => x.expDate))].sort();
  if (!exps.length) return { error: 'The chain has no expiries.' };
  const expiryOf = (e: string) => chain.contracts.find((x) => x.expDate === e)!.expiry;
  const modelExps = [...new Set(legs.filter((l) => l.kind !== 'stock').map((l) => l.expiry!))].sort((a, b) => a - b);
  const chosen = new Map<number, string>();
  let minIdx = 0;
  for (const me of modelExps) {
    let best = -1;
    for (let i = minIdx; i < exps.length; i++) if (best < 0 || Math.abs(expiryOf(exps[i]) - me) < Math.abs(expiryOf(exps[best]) - me)) best = i;
    if (best < 0) return { error: 'Not enough listed expiries for a calendar / diagonal.' };
    chosen.set(me, exps[best]);
    minIdx = best + 1;
  }
  const out: OptLeg[] = [];
  for (const l of legs) {
    if (l.kind === 'stock') {
      out.push({ kind: 'stock', qty: l.qty, price: chain.spot });
      continue;
    }
    const exp = chosen.get(l.expiry!)!;
    const ks = strikesOf(chain, exp);
    if (!ks.length) return { error: `No strikes listed for ${exp}.` };
    const want = (l.strike! / Math.max(1e-9, modelSpot)) * chain.spot;
    const k = ks.reduce((b, x) => (Math.abs(x - want) < Math.abs(b - want) ? x : b), ks[0]);
    const ct = contractAt(chain, exp, l.kind, k);
    if (!ct) return { error: `No ${l.kind} at ${k} for ${exp}.` };
    out.push({ kind: l.kind, qty: l.qty, strike: ct.strike, expiry: ct.expiry, expDate: ct.expDate, price: ct.fair ?? ct.mark ?? l.price, iv: ct.ivs ?? ct.iv ?? l.iv, occ: ct.occ });
  }
  if (now > 0 && out.some((l) => l.kind !== 'stock' && l.expiry! <= now)) return { error: 'A leg would already be expired.' };
  return { legs: out };
}

export interface ScanCtx {
  chain: UsChain;
  bars: readonly Bar[];
  env: Env;
  ivHist?: readonly number[];
  /** Fit TARCH for the GARCH-paper strategies (≈ tens of ms). Default true. */
  garch?: boolean;
}

interface Shared {
  ms: MarketState;
  garch?: GarchFit | null;
  ew?: ReturnType<typeof ewAnalyze> | null;
  pv?: ReturnType<typeof runPristine> | null;
}

function liquidity(legs: readonly OptLeg[], chain: UsChain): ScanCheck[] {
  const cs = legs.filter((l) => l.occ).map((l) => chain.contracts.find((c) => c.occ === l.occ)!).filter(Boolean);
  if (!cs.length) return [];
  let worst = 0;
  let twoSided = true;
  for (const c of cs) {
    if (!(c.bid && c.bid > 0 && c.ask && c.ask > 0)) {
      twoSided = false;
      continue;
    }
    worst = Math.max(worst, (c.ask - c.bid) / ((c.ask + c.bid) / 2));
  }
  const minOi = Math.min(...cs.map((c) => c.oi ?? 0));
  return [
    { test: twoSided ? `Quotes two-sided, widest spread ${(worst * 100).toFixed(0)} % of mid (≤ 15 %)` : 'Every leg quoted two-sided', ok: twoSided && worst <= 0.15 },
    { test: `Open interest ≥ 100 on every leg (min ${minOi})`, ok: minOi >= 100 },
  ];
}

function scanOne(st: PdfStrategy, ctx: ScanCtx, sh: Shared): ScanRow {
  const { chain, env } = ctx;
  const ms = sh.ms;
  const bias = strategyBias(st, env.now);
  const nearDte = st.dte?.[0] ?? 30;
  const farDte = st.dte?.[1] && st.dte[1] > nearDte ? st.dte[1] : nearDte + 28;
  const m: ModelMarket = { S: ms.spot, iv: ms.atmIv, skew: ms.skew, r: env.r, q: env.q, now: env.now, nearDte, farDte, step: ms.step, qty: 1 };
  const base: ScanRow = { id: st.id, pdf: st.pdf, name: st.name, symbol: chain.symbol, bias, legs: [], expDates: [], dte: 0, net: 0, maxProfit: 0, maxLoss: 0, unlimitedLoss: false, pop: 0, ev: 0, evPerRisk: 0, checks: [], passed: 0, known: 0, score: 0, status: 'no' };
  let legs: OptLeg[];
  try {
    const mapped = mapToChain(buildModelLegs(st, m), chain, ms.spot, env.now);
    if (!mapped.legs) return { ...base, error: mapped.error };
    legs = mapped.legs;
  } catch (e) {
    return { ...base, error: String(e) };
  }
  const a = analyze(legs, ms.spot, env, { points: 120, curve: false });
  const opts = legs.filter((l) => l.kind !== 'stock');
  const dte = opts.length ? (Math.min(...opts.map((l) => l.expiry!)) - env.now) / DAY : 0;
  const checks: ScanCheck[] = [];
  const iv = ms.atmIv;
  const hv = ms.hv20;

  // ── Generic checks ──
  const ownTrend = st.pdf === 'elliott' || st.pdf === 'velez' || st.pdf === 'garch';
  if (!ownTrend) {
    if (bias.dir === 'bull') checks.push({ test: `Uptrend (close > SMA20 > SMA50, SMA20 rising) — now ${ms.trend ?? '—'}`, ok: ms.trend === undefined ? undefined : ms.trend === 'up' });
    else if (bias.dir === 'bear') checks.push({ test: `Downtrend (close < SMA20 < SMA50, SMA20 falling) — now ${ms.trend ?? '—'}`, ok: ms.trend === undefined ? undefined : ms.trend === 'down' });
    else if (opts.length) checks.push({ test: `Range-bound (no clean trend) — now ${ms.trend ?? '—'}`, ok: ms.trend === undefined ? undefined : ms.trend === 'flat' });
  }
  const ownVol = st.pdf === 'cheat' || st.pdf === 'garch';
  if (!ownVol && opts.length) {
    if (bias.vol === 'short') {
      checks.push({ test: `Premium rich: IV ${(iv * 100).toFixed(1)} > HV20 ${hv === undefined ? '—' : (hv * 100).toFixed(1)}`, ok: hv === undefined ? undefined : iv > hv });
      if (ms.ivRank !== undefined) checks.push({ test: `IV rank ≥ 50 (now ${Math.round(ms.ivRank * 100)})`, ok: ms.ivRank >= 0.5 });
      checks.push({ test: `POP ≥ 50 % (now ${Math.round(a.pop * 100)} %)`, ok: a.pop >= 0.5 });
    } else if (bias.vol === 'long') {
      checks.push({ test: `Premium cheap: IV ${(iv * 100).toFixed(1)} < HV20 ${hv === undefined ? '—' : (hv * 100).toFixed(1)}`, ok: hv === undefined ? undefined : iv < hv });
      if (ms.ivRank !== undefined) checks.push({ test: `IV rank ≤ 35 (now ${Math.round(ms.ivRank * 100)})`, ok: ms.ivRank <= 0.35 });
    }
  }
  if (opts.length) {
    checks.push({ test: `Expiry near the book's ${nearDte} DTE (listed ${Math.round(dte)})`, ok: Math.abs(dte - nearDte) <= Math.max(7, nearDte * 0.3) });
    checks.push(...liquidity(legs, chain));
  }

  // ── Per-book checks ──
  if (st.pdf === 'cheat' && st.cheat) {
    const row = CHEAT_SHEET.find((r) => r.key === st.cheat);
    if (row) {
      for (const c of cheatCheck(row, { iv, hv: hv ?? iv, trend: ms.ivTrend ?? 'stable', dte, ivRank: ms.ivRank, net: a.net })) {
        const undecided = (c.test.startsWith('IV ') && c.test.includes('(now ') && ms.ivTrend === undefined) || (c.test.includes(' HV ') && hv === undefined);
        checks.push(undecided ? { test: c.test, ok: undefined } : c);
      }
    }
  }
  if (st.pdf === 'johnson') {
    const ivs = (ctx.ivHist ?? []).map((x) => x * 100);
    const dv = ivs.length >= 6 ? dailyRms(ivs, 5) : undefined;
    const r = positionRatios(legs, ms.spot, env, { hpd: 3, dviv: dv ?? 2.57, dvrf: 0.0095, ivAt: () => iv });
    checks.push({ test: 'Θ > 0 and Γ < 0 (ratios defined)', ok: r.valid });
    if (r.valid) {
      checks.push({ test: `DTRRR > ${WARNING_LEVEL} (now ${r.dtrrr.toFixed(2)})`, ok: r.dtrrr > WARNING_LEVEL });
      checks.push({ test: `VTRRR > ${WARNING_LEVEL} (now ${r.vtrrr.toFixed(2)}${dv === undefined ? ', DVIV 2.57 assumed' : ''})`, ok: r.vtrrr > WARNING_LEVEL });
    }
  }
  if (st.pdf === 'velez') {
    const c = ctx.bars.map((b) => b.close);
    const want = bias.dir === 'bull' ? 1 : -1;
    if (st.id === 'vz_long_call' || st.id === 'vz_long_put') {
      const pv = sh.pv;
      const last = pv?.signals.filter((s) => s.dir === want && !s.cancelled).pop();
      const age = last ? ctx.bars.length - 1 - last.i : Infinity;
      checks.push({ test: last ? `Pristine ${want > 0 ? 'buy' : 'sell'} combination (${last.trigger}, ${age} bars ago, ≤ 3)` : `Pristine ${want > 0 ? 'buy' : 'sell'} combination on the daily bars`, ok: pv === null ? undefined : age <= 3 });
      checks.push({ test: `Trend for the ${want > 0 ? 'buy' : 'sell'} — now ${ms.trend ?? '—'}`, ok: ms.trend === undefined ? undefined : ms.trend !== (want > 0 ? 'down' : 'up') });
    } else {
      const s20 = sma(c, 20);
      const s40 = sma(c, 40);
      const s20p = sma(c, 20, c.length - 5);
      const last = c[c.length - 1];
      const ok = s20 === undefined || s40 === undefined || s20p === undefined ? undefined : st.id === 'vz_short_put' ? last > s20 && s20 > s20p && last > s40 : last < s20 && s20 < s20p && last < s40;
      checks.push({ test: st.id === 'vz_short_put' ? 'Above rising 20 / 40 MA (book: on the NASDAQ; here the symbol itself)' : 'Below falling 20 / 40 MA (book: on the NASDAQ; here the symbol itself)', ok });
    }
  }
  if (st.pdf === 'elliott') {
    const s = sh.ew?.setup;
    const nm = st.name.toLowerCase();
    checks.push({ test: s ? `Automatic count: ${s.title} → ${s.strategy.name}` : 'Automatic Elliott count proposes this trade', ok: sh.ew === null ? undefined : !!s && s.strategy.name.toLowerCase().startsWith(nm) });
  }
  if (st.pdf === 'garch') {
    const f = sh.garch;
    if (f) {
      const fv = forecastVol(f, Math.max(1, Math.round((dte * 252) / 365)));
      const sig = volSignal(fv, iv, 0.02);
      const want = st.id === 'ga_long_hedged_put' ? 'buy' : 'sell';
      checks.push({ test: `TARCH forecast ${(fv * 100).toFixed(1)} % vs IV ${(iv * 100).toFixed(1)} % (±2 pts filter) → ${sig}`, ok: sig === want });
    } else checks.push({ test: 'TARCH forecast vs IV (needs ≥ 60 daily returns)', ok: undefined });
  }
  if (st.pdf === 'secrets') {
    const c = ctx.bars.map((b) => b.close);
    const writesPuts = legs.some((l) => l.kind === 'put' && l.qty < 0);
    if (writesPuts) checks.push({ test: 'Not into a major downtrend (below a falling 50-day average)', ok: c.length > 60 ? !majorDowntrend(c) : undefined });
    if (hv !== undefined)
      for (const l of opts) {
        const x = optionAnalysis(l.kind as 'call' | 'put', ms.spot, l.strike!, Math.max(1 / 365, (l.expiry! - env.now) / (365 * DAY)), l.price, l.iv!, hv, env.r, env.q);
        checks.push({ test: `${l.qty > 0 ? 'Buy' : 'Sell'} ${l.kind} ${l.strike} ${l.qty > 0 ? 'under' : 'over'}valued vs HV fair ${x.fair.toFixed(2)} (market ${x.market.toFixed(2)})`, ok: l.qty > 0 ? x.rich < 0 : x.rich > 0 });
      }
  }

  const known = checks.filter((c) => c.ok !== undefined).length;
  const passed = checks.filter((c) => c.ok === true).length;
  const risk = a.unlimitedLoss ? Math.max(1, a.buyingPower) : Math.max(1, Math.abs(a.maxLoss));
  const evPerRisk = a.ev / risk;
  const frac = known ? passed / known : 0;
  const status: ScanRow['status'] = known >= 3 && passed === known ? 'entry' : known >= 2 && frac >= 2 / 3 ? 'watch' : 'no';
  return {
    ...base,
    legs,
    expDates: [...new Set(opts.map((l) => l.expDate!))],
    dte,
    net: a.net,
    maxProfit: a.unlimitedProfit ? Infinity : a.maxProfit,
    maxLoss: a.unlimitedLoss ? -Infinity : a.maxLoss,
    unlimitedLoss: a.unlimitedLoss,
    pop: a.pop,
    ev: a.ev,
    evPerRisk,
    checks,
    passed,
    known,
    score: frac + Math.max(-0.05, Math.min(0.05, evPerRisk)),
    status,
  };
}

const RANK = { entry: 0, watch: 1, no: 2 } as const;

/** Scan the book strategies (all, or the given ids) on one chain; best first. */
export function scanPdfStrategies(ctx: ScanCtx, ids?: readonly string[]): ScanRow[] {
  const list = ids ? PDF_STRATEGIES.filter((s) => ids.includes(s.id)) : PDF_STRATEGIES;
  const ms = marketState(ctx.chain, ctx.bars, ctx.ivHist);
  const sh: Shared = { ms };
  const ohlc = ctx.bars.map((b) => ({ t: b.t, o: b.open, h: b.high, l: b.low, c: b.close }));
  if (list.some((s) => s.pdf === 'elliott')) sh.ew = ohlc.length > 60 ? ewAnalyze(ohlc) : null;
  if (list.some((s) => s.pdf === 'velez')) sh.pv = ohlc.length > 40 ? runPristine(ohlc) : null;
  if (list.some((s) => s.pdf === 'garch') && ctx.garch !== false) {
    const r = pctLogReturns(ctx.bars.map((b) => b.close)).slice(-750);
    try {
      sh.garch = r.length >= 60 ? fitGarch(r, 'tarch') : null;
    } catch {
      sh.garch = null;
    }
  }
  return list.map((s) => scanOne(s, ctx, sh)).sort((a, b) => (a.error ? 1 : 0) - (b.error ? 1 : 0) || RANK[a.status] - RANK[b.status] || b.score - a.score);
}
