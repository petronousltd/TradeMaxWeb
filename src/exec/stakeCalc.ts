/**
 * Stake & leverage for a drawn long / short (pure): from the $ you want to risk at the stop and (optionally) the $ you
 * want at the target, constrained by the box's entry / stop / target, the spread and the asset's contract — the
 * order value to type in an exchange's "Amount (USD)", the margin to stake, and the leverage to set.
 *
 *   loss per unit at the stop   = quote→USD × (|entry − stop| + spread + fee% × (entry + stop))
 *   gain per unit at the target = quote→USD × (|target − entry| − spread − fee% × (entry + target))
 *   size = risk ÷ loss per unit; with a $ target as well, the smaller of that and target ÷ gain per unit
 *   (the box fixes the reward : risk, so both can only be met together when the box's R:R allows it — otherwise the
 *   target price that would pay it at this risk, and the stop that would allow it, are given instead).
 *   leverage = the highest whole × whose liquidation (1 / leverage − maintenance margin) is at least `buffer` × the stop
 *   distance away, capped by the exchange maximum; stake (margin) = order value ÷ leverage. The stake changes with the
 *   leverage, the $ risk does not: the stop decides the loss, the leverage only decides how much margin is tied up.
 * Used by src/drawing/primitives.ts and src/ui/drawingTools.ts (Prop long / short) and src/ui/propCalcMount.ts.
 */

export interface StakeInput {
  side: 'long' | 'short';
  entry: number;
  stop: number;
  target: number;
  /** $ lost at the stop (spread and fees included). */
  riskUsd: number;
  /** $ wanted at the target (0 = whatever the box's target pays at this risk). */
  profitUsd?: number;
  /** Spread in price units (paid once: entry at the ask for a long, the bid for a short). */
  spread?: number;
  /** Fee per side, % of the order value. */
  feePct?: number;
  /** Maintenance margin, % of the order value. */
  mmPct?: number;
  /** Exchange maximum leverage. */
  maxLev?: number;
  /** Liquidation at least this many stop distances away (default 1.5). */
  buffer?: number;
  /** Account value: the stake cannot be more. */
  account?: number;
  /** Quote currency → USD (1 for USD-quoted pairs, crypto, indices, synthetics). */
  quoteRate?: number;
  /** Units per lot (100 000 forex, 100 gold oz, 1 crypto / synthetics) — for the lots figure only. */
  unitsPerLot?: number;
  /** Fixed order value (USD): skip the sizing and only work out the leverage and the stake. */
  notional?: number;
}

export interface StakeResult {
  valid: boolean;
  /** Units (coins, oz, currency units) and lots. */
  qty: number;
  lots: number;
  /** Order value in USD = the "Amount (USD)" on an exchange ticket. */
  notional: number;
  /** $ lost at the stop and made at the target for this size (spread and fees included). */
  risk: number;
  profit: number;
  rr: number;
  /** Which constraint set the size. */
  sizedBy: 'risk' | 'profit' | 'fixed';
  /** Recommended leverage and the margin (stake) to post at it. */
  lev: number;
  stake: number;
  /** Highest leverage with the liquidation `buffer` × the stop distance away / with it just past the stop. */
  safeLev: number;
  edgeLev: number;
  liq?: number;
  /** Stake at other leverages (same $ risk). */
  alt: Array<{ lev: number; stake: number; liqBeforeStop: boolean }>;
  /** When the $ target is out of reach at this risk: the target price that pays it, and the stop that would allow it. */
  needTarget?: number;
  needStop?: number;
  /** Stop distance as a % of the entry (spread included). */
  stopPct: number;
  warnings: string[];
}

const LEVS = [1, 2, 3, 5, 10, 20, 25, 50, 100];
const usd = (v: number) => `$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pTxt = (v: number) => String(Number(v.toPrecision(8)));

export function stakePlan(x: StakeInput): StakeResult {
  const d = x.side === 'long' ? 1 : -1;
  const q = x.quoteRate && x.quoteRate > 0 ? x.quoteRate : 1;
  const sp = Math.max(0, x.spread ?? 0);
  const f = Math.max(0, x.feePct ?? 0) / 100;
  const mm = Math.max(0, x.mmPct ?? 0.5) / 100;
  const maxLev = Math.max(1, Math.floor(x.maxLev ?? 50));
  const buffer = Math.max(1, x.buffer ?? 1.5);
  const stopD = (x.entry - x.stop) * d, tgtD = (x.target - x.entry) * d;
  const lossU = q * (stopD + sp + f * (x.entry + x.stop));
  const gainU = q * (tgtD - sp - f * (x.entry + x.target));
  const stopPct = x.entry > 0 ? ((stopD + sp) / x.entry) * 100 : 0;
  const out: StakeResult = { valid: false, qty: 0, lots: 0, notional: 0, risk: 0, profit: 0, rr: 0, sizedBy: 'risk', lev: 1, stake: 0, safeLev: 1, edgeLev: 1, alt: [], stopPct, warnings: [] };
  if (!(x.entry > 0) || !(stopD > 0) || !(tgtD > 0)) {
    out.warnings.push('the stop and the target must be on opposite sides of the entry');
    return out;
  }
  if (!(gainU > 0)) {
    out.warnings.push('the target is inside the spread + fees: nothing to make — move the target further away');
    return out;
  }
  out.valid = true;
  const want = Math.max(0, x.profitUsd ?? 0);
  let qty: number;
  if (x.notional !== undefined) {
    qty = Math.max(0, x.notional) / (x.entry * q);
    out.sizedBy = 'fixed';
  } else {
    const qRisk = Math.max(0, x.riskUsd) / lossU;
    qty = qRisk;
    if (want > 0) {
      const qProfit = want / gainU;
      if (qProfit <= qRisk) {
        qty = qProfit;
        out.sizedBy = 'profit';
      } else if (qRisk > 0) {
        // Out of reach: the target price that pays `want` at the risk size, and the stop that allows `want` at its size.
        const g = want / qRisk;
        out.needTarget = x.entry + d * ((g / q + sp + 2 * f * x.entry) / (1 - d * f));
        const l = Math.max(0, x.riskUsd) / qProfit;
        const sd = (l / q - sp - 2 * f * x.entry) / (1 - d * f);
        if (sd > 0) out.needStop = x.entry - d * sd;
        out.warnings.push(
          `this box pays ${usd(qRisk * gainU)} at the target for ${usd(x.riskUsd)} risk (R:R ${(gainU / lossU).toFixed(2)}) — for ${usd(want)} move the target to ${pTxt(out.needTarget)}${out.needStop !== undefined ? `, or tighten the stop to ${pTxt(out.needStop)}` : ''}, or risk ${usd(want * (lossU / gainU))}`,
        );
      }
    }
  }
  out.qty = qty;
  out.lots = qty / Math.max(1e-12, x.unitsPerLot ?? 1);
  out.notional = qty * x.entry * q;
  out.risk = qty * lossU;
  out.profit = qty * gainU;
  out.rr = gainU / lossU;
  // Leverage: liquidation move (1 / L − mm) ≥ buffer × stop move.
  const s = stopPct / 100;
  const safe = Math.max(1, Math.min(maxLev, Math.floor(1 / (s * buffer + mm) + 1e-9)));
  const edge = Math.max(1, Math.min(maxLev, Math.floor(1 / (s + mm) + 1e-9)));
  out.safeLev = safe;
  out.edgeLev = edge;
  let lev = safe;
  const acct = x.account && x.account > 0 ? x.account : Infinity;
  if (out.notional > 0 && out.notional / lev > acct) {
    const need = Math.ceil(out.notional / acct - 1e-9);
    if (need <= edge) {
      lev = need;
      out.warnings.push(`the account (${usd(acct)}) only covers this size at ${need}× — the liquidation is closer than ${buffer}× the stop distance`);
    } else {
      lev = edge;
      out.warnings.push(`the stake ${usd(out.notional / edge)} at ${edge}× is more than the account (${usd(acct)}) — lower the risk: this stop is too wide for the account`);
    }
  }
  if (1 - mm <= s) out.warnings.push(`no leverage can hold this stop — it is ${stopPct.toFixed(2)} % away`);
  out.lev = lev;
  out.stake = out.notional / lev;
  const liqMove = 1 / lev - mm;
  out.liq = liqMove > 0 ? x.entry * (1 - d * liqMove) : undefined;
  if (out.liq !== undefined && (x.stop - out.liq) * d <= 0) out.warnings.push(`the liquidation (${pTxt(out.liq)}) comes before the stop at ${lev}× — use a lower leverage`);
  out.alt = LEVS.filter((L) => L <= maxLev && L !== lev).map((L) => ({ lev: L, stake: out.notional / L, liqBeforeStop: 1 / L - mm <= s }));
  return out;
}

const qtyTxt = (v: number) => (v >= 100 ? v.toFixed(2) : v >= 1 ? v.toFixed(4) : v.toPrecision(4));

/** Chart / panel lines: the ticket to type, then the outcome and the other leverage choices. */
export function stakeLines(r: StakeResult, side: 'long' | 'short', fmtP: (p: number) => string, unitName = 'units', showLots = false): string[] {
  if (!r.valid) return [`💵 Stake: ${r.warnings[0] ?? 'invalid box'}`];
  const by = r.sizedBy === 'profit' ? 'sized by your $ target' : r.sizedBy === 'fixed' ? 'fixed order value' : 'sized by your $ risk';
  const safer = r.alt.filter((a) => a.lev < r.lev && !a.liqBeforeStop).slice(-2).map((a) => `${a.lev}× → ${usd(a.stake)}`);
  return [
    `💵 ${side === 'long' ? 'LONG' : 'SHORT'}: stake ${usd(r.stake)} at ${r.lev}× leverage → Amount (order value) ${usd(r.notional)} · ${qtyTxt(r.qty)} ${unitName}${showLots ? ` (${Number(r.lots.toFixed(3))} lots)` : ''} · ${by}`,
    `At stop −${usd(r.risk)} · at target +${usd(r.profit)} (spread + fees in) · R:R ${r.rr.toFixed(2)} · stop ${r.stopPct.toFixed(2)} % away · liq ${r.liq !== undefined ? fmtP(r.liq) : 'N/A'} (max safe ${r.safeLev}×)${safer.length ? ` · same risk: ${safer.join(', ')}` : ''}`,
  ];
}
