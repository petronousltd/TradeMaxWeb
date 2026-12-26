/**
 * Trade finder, flow and position management for the Option tab.
 *
 * Finder — enumerates candidate trades across expiries in a DTE window and ranks them:
 *   bull put / bear call credit spreads, iron condors, cash-secured puts and covered calls, short strangles.
 *   Filters professionals apply: short-strike |Δ| band, minimum credit as a share of the width (the "1/3 of the
 *   width" rule), POP floor, open interest, bid-ask spread %, max buying power. Prices at mid or natural.
 *   Score = expectancy per $ of risk (risk-neutral EV ÷ buying power), boosted by the IV-vs-HV edge, minus a
 *   liquidity penalty. Risk-neutral EV is ≈ 0 by construction before costs; a positive score means the trade is
 *   priced richly versus the model at the quoted IV (or IV > realized vol), never a guarantee.
 *
 * Flow — unusual activity (volume ≥ OI and ≥ a floor, ranked by premium traded), put/call ratios.
 *
 * Management — tastytrade-style rules on a paper position: take profit at X % of max profit, act at 21 DTE,
 *   stop at a multiple of the credit, short strike tested (|Δ| ≥ 0.50), expiry week gamma risk, assignment risk on
 *   ITM shorts near ex-div / expiry.
 */
import type { UsChain, UsContract } from './chain';
import { dteOf, ofExpiry, spreadPct } from './chain';
import { analyze, MULT, pnlAt, type Env, type OptLeg } from './strategies';
import { ivInterpolator } from './vol';

export type FinderKind = 'bull_put' | 'bear_call' | 'iron_condor' | 'csp' | 'covered_call' | 'strangle';

export const FINDER_KINDS: Array<{ key: FinderKind; name: string }> = [
  { key: 'bull_put', name: 'Bull put spread' },
  { key: 'bear_call', name: 'Bear call spread' },
  { key: 'iron_condor', name: 'Iron condor' },
  { key: 'csp', name: 'Cash-secured put' },
  { key: 'covered_call', name: 'Covered call' },
  { key: 'strangle', name: 'Short strangle' },
];

export interface FinderCfg {
  kinds: FinderKind[];
  minDte: number;
  maxDte: number;
  /** Short-strike |delta| band. */
  minDelta: number;
  maxDelta: number;
  /** Max wing width in listed strikes. */
  maxWidth: number;
  /** Min credit ÷ width for spreads (0.33 = one third). */
  minCreditPct: number;
  minPop: number;
  minOi: number;
  /** Max bid-ask spread ÷ mid per leg. */
  maxSpreadPct: number;
  /** Max buying power per trade, $ (0 = no limit). */
  maxBp: number;
  fill: 'mid' | 'natural';
  /** Realized vol for the IV-edge term and the realized model (fraction); optional. */
  hv?: number;
  /**
   * Probability model for POP / EV: 'market' = the risk-neutral density of the expiry's own smile (fair-price
   * baseline, EV ≈ 0 at mid), 'realized' = lognormal at realized vol (HV20) — the "if recent movement persists" view.
   */
  model: 'market' | 'realized';
  /** Minimum credit per share, $ (skips penny spreads). */
  minCredit: number;
  limit: number;
}

export const DEFAULT_FINDER: FinderCfg = {
  kinds: ['bull_put', 'bear_call', 'iron_condor', 'csp'],
  minDte: 20,
  maxDte: 50,
  minDelta: 0.1,
  maxDelta: 0.35,
  maxWidth: 4,
  minCreditPct: 0.25,
  minPop: 0.6,
  minOi: 50,
  maxSpreadPct: 0.25,
  maxBp: 0,
  fill: 'mid',
  model: 'market',
  minCredit: 0.2,
  limit: 60,
};

export interface Candidate {
  kind: FinderKind;
  name: string;
  expDate: string;
  dte: number;
  legs: OptLeg[];
  credit: number;
  /** Max loss ($, positive) — Infinity when undefined risk. */
  risk: number;
  maxProfit: number;
  pop: number;
  ev: number;
  bp: number;
  /** Credit ÷ width for spreads. */
  creditPct?: number;
  /** Annualized return on buying power if kept to expiry at max profit. */
  annualized: number;
  /** Short strikes' IV − HV (fraction), when HV is known. */
  ivEdge?: number;
  /** Worst leg spread % (liquidity). */
  liq: number;
  score: number;
  desc: string;
}

function priceFor(c: UsContract, side: 1 | -1, fill: 'mid' | 'natural'): number | undefined {
  if (fill === 'natural') {
    const px = side > 0 ? c.ask : c.bid;
    return px !== undefined && px > 0 ? px : undefined;
  }
  const px = c.fair ?? c.mark;
  return px > 0 ? px : undefined;
}

function leg(c: UsContract, qty: number, fill: 'mid' | 'natural'): OptLeg | undefined {
  const px = priceFor(c, qty > 0 ? 1 : -1, fill);
  if (px === undefined || c.iv === undefined) return undefined;
  return { kind: c.right, qty, strike: c.strike, expiry: c.expiry, expDate: c.expDate, price: px, iv: c.ivs ?? c.iv, occ: c.occ };
}

const fmtK = (k: number) => (Number.isInteger(k) ? String(k) : k.toFixed(1));

/** Finder: ranked candidates (see module comment). */
export function findTrades(chain: UsChain, cfg: FinderCfg, env: Env): Candidate[] {
  const S = chain.spot;
  const out: Candidate[] = [];
  const liquid = (c: UsContract) => c.iv !== undefined && c.greeks !== undefined && c.oi >= cfg.minOi && spreadPct(c) <= cfg.maxSpreadPct;
  const inBand = (c: UsContract) => {
    const d = Math.abs(c.greeks!.delta);
    return d >= cfg.minDelta && d <= cfg.maxDelta;
  };
  for (const e of chain.expiries) {
    const dte = dteOf(e, env.now);
    if (dte < cfg.minDte || dte > cfg.maxDte) continue;
    const puts = ofExpiry(chain, e, 'put').filter(liquid);
    const calls = ofExpiry(chain, e, 'call').filter(liquid);
    const smileFn = cfg.model === 'market' ? ivInterpolator(chain, e) : undefined;
    const aOpts = { points: 220, curve: false, ivAt: smileFn, sigma: cfg.model === 'realized' && cfg.hv ? cfg.hv : undefined };
    const shortPuts = puts.filter((c) => c.strike < S && inBand(c));
    const shortCalls = calls.filter((c) => c.strike > S && inBand(c));
    const push = (kind: FinderKind, name: string, legs: Array<OptLeg | undefined>, width?: number, shortIvs: number[] = []) => {
      if (legs.some((l) => !l)) return;
      const ls = legs as OptLeg[];
      const a = analyze(ls, S, env, aOpts);
      const credit = -a.net;
      if (kind !== 'covered_call' && !(credit >= cfg.minCredit * MULT)) return;
      const risk = a.unlimitedLoss ? Infinity : Math.max(0, -a.maxLoss);
      const creditPct = width ? credit / (width * MULT) : undefined;
      if (creditPct !== undefined && creditPct < cfg.minCreditPct) return;
      if (a.pop < cfg.minPop) return;
      if (cfg.maxBp > 0 && a.buyingPower > cfg.maxBp) return;
      const bp = Math.max(1, a.buyingPower);
      const maxProfit = Number.isFinite(a.maxProfit) ? a.maxProfit : credit;
      const annualized = (maxProfit / bp) * (365 / Math.max(1, dte));
      const ivEdge = cfg.hv !== undefined && shortIvs.length ? shortIvs.reduce((x, y) => x + y, 0) / shortIvs.length - cfg.hv : undefined;
      const liq = Math.max(...ls.map((l) => {
        const c = chain.contracts.find((x) => x.occ === l.occ);
        return c ? Math.min(1, spreadPct(c)) : 0;
      }));
      // Expectancy per $ risked, plus a capped IV-edge bonus, minus liquidity drag (half the worst spread).
      const score = (a.ev / bp) * 100 + (ivEdge !== undefined ? Math.max(-5, Math.min(5, ivEdge * 50)) : 0) + a.pop * 5 - liq * 10;
      out.push({ kind, name, expDate: e, dte, legs: ls, credit, risk, maxProfit, pop: a.pop, ev: a.ev, bp: a.buyingPower, creditPct, annualized, ivEdge, liq, score, desc: '' });
      out[out.length - 1].desc = describe(kind, ls);
    };
    const stepFrom = (cs: UsContract[], c: UsContract, steps: number) => {
      const i = cs.findIndex((x) => x.strike === c.strike);
      const j = i + steps;
      return i >= 0 && j >= 0 && j < cs.length ? cs[j] : undefined;
    };
    for (const kind of cfg.kinds) {
      if (kind === 'bull_put')
        for (const sp of shortPuts)
          for (let w = 1; w <= cfg.maxWidth; w++) {
            const lp = stepFrom(puts, sp, -w);
            if (lp) push(kind, 'Bull put spread', [leg(sp, -1, cfg.fill), leg(lp, 1, cfg.fill)], sp.strike - lp.strike, [sp.iv!]);
          }
      if (kind === 'bear_call')
        for (const sc of shortCalls)
          for (let w = 1; w <= cfg.maxWidth; w++) {
            const lc = stepFrom(calls, sc, w);
            if (lc) push(kind, 'Bear call spread', [leg(sc, -1, cfg.fill), leg(lc, 1, cfg.fill)], lc.strike - sc.strike, [sc.iv!]);
          }
      if (kind === 'iron_condor') {
        // Pair short put / call of similar |delta| (within 0.05).
        for (const sp of shortPuts)
          for (const sc of shortCalls) {
            if (Math.abs(Math.abs(sp.greeks!.delta) - Math.abs(sc.greeks!.delta)) > 0.05) continue;
            for (let w = 1; w <= cfg.maxWidth; w++) {
              // Equal dollar wings (a true condor): the put wing's width, matched exactly on the call side.
              const lp = stepFrom(puts, sp, -w);
              if (!lp) continue;
              const width = sp.strike - lp.strike;
              const lc = calls.find((x) => Math.abs(x.strike - (sc.strike + width)) < 1e-6);
              if (!lc) continue;
              push(kind, 'Iron condor', [leg(lp, 1, cfg.fill), leg(sp, -1, cfg.fill), leg(sc, -1, cfg.fill), leg(lc, 1, cfg.fill)], width, [sp.iv!, sc.iv!]);
            }
          }
      }
      if (kind === 'csp') for (const sp of shortPuts) push(kind, 'Cash-secured put', [leg(sp, -1, cfg.fill)], undefined, [sp.iv!]);
      if (kind === 'covered_call') for (const sc of shortCalls) push(kind, 'Covered call', [{ kind: 'stock', qty: 100, price: S }, leg(sc, -1, cfg.fill)], undefined, [sc.iv!]);
      if (kind === 'strangle')
        for (const sp of shortPuts)
          for (const sc of shortCalls) {
            if (Math.abs(Math.abs(sp.greeks!.delta) - Math.abs(sc.greeks!.delta)) > 0.04) continue;
            push(kind, 'Short strangle', [leg(sp, -1, cfg.fill), leg(sc, -1, cfg.fill)], undefined, [sp.iv!, sc.iv!]);
          }
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, cfg.limit);
}

function describe(kind: FinderKind, legs: OptLeg[]): string {
  const k = (l: OptLeg) => `${fmtK(l.strike ?? 0)}${l.kind === 'call' ? 'C' : 'P'}`;
  const opts = legs.filter((l) => l.kind !== 'stock');
  if (kind === 'iron_condor') return `${k(opts[0])}/${k(opts[1])} · ${k(opts[2])}/${k(opts[3])}`;
  if (kind === 'covered_call') return `100 sh + short ${k(opts[0])}`;
  return opts.map((l) => `${l.qty > 0 ? '+' : '−'}${k(l)}`).join(' ');
}

// ── Flow ───────────────────────────────────────────────────────────────────────

export interface UnusualRow {
  c: UsContract;
  /** Premium traded today, $ (volume × mark × 100). */
  premium: number;
  volOi: number;
}

/** Contracts trading unusually: volume ≥ `minVol` and volume ≥ open interest; by premium traded. */
export function unusualActivity(chain: UsChain, minVol = 500, limit = 40): UnusualRow[] {
  return chain.contracts
    .filter((c) => c.volume >= minVol && c.volume >= Math.max(1, c.oi))
    .map((c) => ({ c, premium: c.volume * c.mark * MULT, volOi: c.volume / Math.max(1, c.oi) }))
    .sort((a, b) => b.premium - a.premium)
    .slice(0, limit);
}

/** Put/call ratios by volume and open interest (whole chain, or one expiry). */
export function putCall(chain: UsChain, expDate?: string): { vol?: number; oi?: number; callPrem: number; putPrem: number } {
  let cv = 0;
  let pv = 0;
  let co = 0;
  let po = 0;
  let callPrem = 0;
  let putPrem = 0;
  for (const c of chain.contracts) {
    if (expDate && c.expDate !== expDate) continue;
    if (c.right === 'call') {
      cv += c.volume;
      co += c.oi;
      callPrem += c.volume * c.mark * MULT;
    } else {
      pv += c.volume;
      po += c.oi;
      putPrem += c.volume * c.mark * MULT;
    }
  }
  return { vol: cv > 0 ? pv / cv : undefined, oi: co > 0 ? po / co : undefined, callPrem, putPrem };
}

// ── Positions / management ───────────────────────────────────────────────────

export interface PaperPosition {
  id: string;
  symbol: string;
  name: string;
  opened: number;
  legs: OptLeg[];
  /** Underlying at entry. */
  spot0: number;
  note?: string;
  closed?: { at: number; pnl: number };
}

export interface MgmtRules {
  /** Take profit at this share of max profit (credit trades). */
  takeProfit: number;
  /** Close / roll at this many DTE. */
  manageDte: number;
  /** Stop when the loss reaches this multiple of the credit received. */
  stopMultiple: number;
}

export const DEFAULT_RULES: MgmtRules = { takeProfit: 0.5, manageDte: 21, stopMultiple: 2 };

export interface Marked {
  /** Mark-to-market P&L, $ (legs at the current mid; missing quotes use the model at their IV). */
  pnl: number;
  /** Share of max profit captured (credit trades), 0–1+. */
  pctMax?: number;
  dte: number;
  credit: number;
  alerts: Array<{ level: 'good' | 'warn' | 'bad'; text: string }>;
}

/** Marks a paper position to the chain and applies the management rules. */
export function markPosition(p: PaperPosition, chain: UsChain | undefined, env: Env, rules: MgmtRules = DEFAULT_RULES): Marked {
  const S = chain && chain.symbol === p.symbol ? chain.spot : p.spot0;
  let pnl = 0;
  /** Without the shares: the credit rules (take profit, stop) are about the options sold. */
  let optPnl = 0;
  const shortsTested: string[] = [];
  for (const l of p.legs) {
    if (l.kind === 'stock') {
      pnl += l.qty * (S - l.price);
      continue;
    }
    const c = chain?.symbol === p.symbol ? chain.contracts.find((x) => x.occ === l.occ) : undefined;
    const value = c && c.mark > 0 ? c.mark : pnlAt([{ ...l, price: 0, qty: 1 }], S, env.now, env) / MULT;
    pnl += l.qty * MULT * (value - l.price);
    optPnl += l.qty * MULT * (value - l.price);
    if (l.qty < 0 && c?.greeks && Math.abs(c.greeks.delta) >= 0.5) shortsTested.push(`${l.strike}${l.kind === 'call' ? 'C' : 'P'}`);
  }
  const opts = p.legs.filter((l) => l.kind !== 'stock');
  const first = opts.length ? Math.min(...opts.map((l) => l.expiry ?? env.now)) : env.now;
  const dte = Math.max(0, (first - env.now) / 86_400_000);
  const credit = -opts.reduce((a, l) => a + l.qty * MULT * l.price, 0);
  const pctMax = credit > 0 ? optPnl / credit : undefined;
  const alerts: Marked['alerts'] = [];
  if (pctMax !== undefined && pctMax >= rules.takeProfit) alerts.push({ level: 'good', text: `Take profit: ${Math.round(pctMax * 100)} % of max profit captured (rule ${Math.round(rules.takeProfit * 100)} %)` });
  if (credit > 0 && optPnl <= -rules.stopMultiple * credit) alerts.push({ level: 'bad', text: `Stop: loss is ${(-optPnl / credit).toFixed(1)}× the credit (rule ${rules.stopMultiple}×)` });
  if (opts.length && dte <= rules.manageDte && dte > 0) alerts.push({ level: 'warn', text: `${Math.ceil(dte)} DTE: manage — close or roll out (rule ${rules.manageDte} DTE; gamma risk grows)` });
  if (shortsTested.length) alerts.push({ level: 'warn', text: `Short strike tested (|Δ| ≥ 0.50): ${shortsTested.join(', ')} — consider rolling the untested side or defending` });
  if (opts.length && dte <= 5) alerts.push({ level: 'bad', text: 'Expiration week: pin / assignment risk on ITM short options' });
  return { pnl, pctMax, dte, credit, alerts };
}
