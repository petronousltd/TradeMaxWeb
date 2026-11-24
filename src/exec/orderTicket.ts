/**
 * Exchange order ticket for the Prop long / Prop short position tools (pure): what an exchange's order panel shows
 * for the drawn trade — leverage, trading power, order value, quantity, margin, fee, liquidation price — with the
 * P&L at the target and the stop after fees, and the account's health (account value, maintenance margin,
 * effective leverage, unrealized P&L at the current price, margin ratio). Linear (USD-margined) perpetuals,
 * isolated margin: liquidation when the adverse move reaches 1 / leverage − maintenance margin (the same formula as
 * src/exec/tradeCalc.ts, which sizes from risk; this ticket sizes like an exchange: USD amount or % of trading power).
 * Used by src/drawing/primitives.ts (labels under the box) and src/ui/drawingTools.ts (settings).
 */

export type TicketMode = 'risk' | 'usd' | 'pct';
export interface TicketInput {
  side: 'long' | 'short';
  entry: number;
  stop: number;
  target: number;
  /** Last price, for the unrealized P&L (optional). */
  price?: number;
  accountValue: number;
  leverage: number;
  /** 'risk' = the prop engine's size (riskQty units); 'usd' = order value in USD; 'pct' = % of trading power. */
  mode: TicketMode;
  riskQty?: number;
  amountUsd?: number;
  pct?: number;
  /** Fee per side, % of the order value. */
  feePct: number;
  /** Maintenance margin, % of the order value. */
  mmPct: number;
}
export interface Ticket {
  valid: boolean;
  accountValue: number;
  tradingPower: number;
  orderValue: number;
  qty: number;
  margin: number;
  /** Fee for the entry, and for the round trip at the target. */
  fee: number;
  feeRound: number;
  liq?: number;
  /** The liquidation price comes before the stop. */
  liqBeforeStop: boolean;
  pnlTarget: number;
  pnlStop: number;
  rr: number;
  upnl?: number;
  maintMargin: number;
  effLeverage: number;
  /** Maintenance margin ÷ (account value + unrealized P&L), %: liquidation risk at 100 %. */
  marginRatio: number;
  warnings: string[];
}

export function orderTicket(x: TicketInput): Ticket {
  const dir = x.side === 'long' ? 1 : -1;
  const lev = Math.max(1, x.leverage || 1);
  const tradingPower = Math.max(0, x.accountValue) * lev;
  const orderValue =
    x.mode === 'usd' ? Math.max(0, x.amountUsd ?? 0) : x.mode === 'pct' ? (tradingPower * Math.max(0, Math.min(100, x.pct ?? 0))) / 100 : Math.max(0, (x.riskQty ?? 0) * x.entry);
  const valid = x.entry > 0 && (x.target - x.entry) * dir > 0 && (x.entry - x.stop) * dir > 0;
  const qty = x.entry > 0 ? orderValue / x.entry : 0;
  const margin = orderValue / lev;
  const fee = (orderValue * x.feePct) / 100;
  const mm = x.mmPct / 100;
  const liqMove = 1 / lev - mm;
  const liq = orderValue > 0 && liqMove > 0 ? x.entry * (1 - dir * liqMove) : undefined;
  const liqBeforeStop = liq !== undefined && (x.stop - liq) * dir < 0;
  const exitFee = (p: number) => (qty * p * x.feePct) / 100;
  const pnlTarget = qty * (x.target - x.entry) * dir - fee - exitFee(x.target);
  const pnlStop = liqBeforeStop ? -margin - fee : qty * (x.stop - x.entry) * dir - fee - exitFee(x.stop);
  const upnl = x.price !== undefined && Number.isFinite(x.price) && orderValue > 0 ? qty * (x.price - x.entry) * dir : undefined;
  const maintMargin = orderValue * mm;
  const equity = x.accountValue + (upnl ?? 0);
  const warnings: string[] = [];
  if (margin > x.accountValue) warnings.push(`the margin ($${margin.toFixed(2)}) is more than the account value`);
  if (liqBeforeStop) warnings.push('liquidation comes before your stop: lower the leverage or tighten the stop');
  if (liqMove <= 0) warnings.push('maintenance margin ≥ 1 / leverage: it would be liquidated at once');
  return {
    valid,
    accountValue: x.accountValue,
    tradingPower,
    orderValue,
    qty,
    margin,
    fee,
    feeRound: fee + exitFee(x.target),
    liq,
    liqBeforeStop,
    pnlTarget,
    pnlStop,
    rr: pnlStop < 0 ? pnlTarget / -pnlStop : 0,
    upnl,
    maintMargin,
    effLeverage: x.accountValue > 0 ? orderValue / x.accountValue : 0,
    marginRatio: equity > 0 ? (maintMargin / equity) * 100 : 100,
    warnings,
  };
}

const m = (v: number) => `$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const q = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(2) : Math.abs(v) >= 1 ? v.toFixed(4) : v.toPrecision(4));

/** The ticket as chart lines: order, liquidation, outcome, account health. */
export function ticketLines(t: Ticket, x: Pick<TicketInput, 'side' | 'leverage' | 'mode' | 'pct' | 'feePct'>, fmtP: (p: number) => string): string[] {
  const side = x.side === 'long' ? 'Long' : 'Short';
  const size = x.mode === 'pct' ? ` (${x.pct ?? 0} % of ${m(t.tradingPower)} trading power)` : x.mode === 'risk' ? ' (prop risk size)' : '';
  return [
    `🎟 ${side} ${x.leverage}× · Order value ${m(t.orderValue)}${size} · Qty ${q(t.qty)} · Margin ${m(t.margin)} · Fee ${m(t.fee)} (${x.feePct} %)`,
    `Liq. price (${side}) ${t.liq !== undefined ? fmtP(t.liq) : 'N/A'}${t.liqBeforeStop ? ' · ⚠ before your stop' : ''}`,
    `At target ${t.pnlTarget >= 0 ? '+' : '−'}${m(t.pnlTarget)} · at stop ${t.pnlStop >= 0 ? '+' : '−'}${m(t.pnlStop)} (after fees) · R:R ${t.rr.toFixed(2)}`,
    `Account value ${m(t.accountValue)} · Maint. margin ${m(t.maintMargin)} · Leverage ${t.effLeverage.toFixed(2)}× · Unrealized ${t.upnl === undefined ? '—' : `${t.upnl >= 0 ? '+' : '−'}${m(t.upnl)}`} · Margin ratio ${t.marginRatio.toFixed(1)} %`,
  ];
}
