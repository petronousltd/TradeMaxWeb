/**
 * 🏦 Prop calc — "Drawdown ÷ 7" prop-firm risk sizer and trade plan (Trade ribbon → Trade manager (paper), and
 * Indicators → Trade manager): before every trade, risk = remaining drawdown ÷ 7 (math in src/exec/propCalc.ts).
 *  - The firm's rules in $ or in % of the account: max loss, daily loss, profit target; trailing intraday / end-of-day
 *    / static drawdown with the trailing lock; divisor 3–15.
 *  - Balance from the trade log (peak, floor, remaining and today's P&L recomputed after every trade) or typed in.
 *  - Lot size for the chart's asset (forex lots, metals, crypto, futures, stocks, indices — sized by the Trade
 *    calculator's math, src/exec/tradeCalc.ts) with the spread (live from the book or typed) and commission: lots,
 *    SL and TP prices, cash risk incl. costs, profit at the target, R:R, pip value, margin.
 *  - The plan, recomputed after every trade: what to do now (trade / done for today / take a break / defensive /
 *    target reached / breached), the WIN and LOSS branches, trades left today, wins to the target. "Log WIN / LOSS"
 *    records the trade in one click.
 *  - Cash-stack bar, straight-loss ladder, trade log (CSV) and a Monte-Carlo of ÷N vs a fixed $ risk. Nothing is
 *    traded.
 *
 * Usage (main.ts, after mountTradeCalc, before mountRibbonDropdowns): mountPropCalc({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { futuresPointValue, futuresRoot, futuresTick } from '../feeds/futuresSpecs';
import { accountHealth, cashTargetPrice, qtyForProfit, DrawdownType, existingLossAtStop, failPrices, positionPnlAt, liquidationPrices, LogTrade, lossLadder, MICRO_OF, OpenPosition, openPnl, PROP_CALC_NOTE, propPlan, propSize, replayLog, rulesFromPct, simulate } from '../exec/propCalc';
import { autoQuoteToAccount, CalcInput, calcTrade, InstrumentKind, presetFor, StopMode as CalcStopMode } from '../exec/tradeCalc';
import { instrumentKindFor } from './tradeCalcMount';
import { stakePlan } from '../exec/stakeCalc';
import { symbolLimits } from '../feeds/symbols';
import { atrOf, CalcMiniChart, createCalcMiniChart, MiniLine } from './calcMiniChart';

const KEY = 'trademax.propCalc.v1';
type StopMode = 'points' | 'pips' | 'ticks' | 'price' | 'atr';
type KindSel = 'auto' | InstrumentKind;
interface State {
  startBalance: number;
  /** Rules entered as % of the account (else in $). */
  rulesPct: boolean;
  maxDD: number;
  dailyLimit: number;
  target: number;
  maxLossPct: number;
  dailyPct: number;
  targetPct: number;
  type: DrawdownType;
  lock: boolean;
  divisor: number;
  useLog: boolean;
  balance: number;
  peak: number;
  todayPnl: number;
  kindSel: KindSel;
  side: 'long' | 'short';
  follow: boolean;
  entry: number;
  stopMode: StopMode;
  stop: number;
  atrK: number;
  liveSpread: boolean;
  spread: number;
  /** Round-turn commission per lot; null = the asset's default. */
  commission: number | null;
  rewardR: number;
  /** Leverage ×; null = the asset's default. */
  leverage: number | null;
  /** Size by the drawdown risk, by an order value in $, by a % of the trading power (balance × leverage), by the $ lost
   *  at the stop, or by the $ profit at a TP price ('profit': tpCash at tpPrice — the mini chart's draggable lines). */
  sizeBy: 'risk' | 'amount' | 'pct' | 'loss' | 'profit';
  /** Size by: the $ the WHOLE position loses at the stop (sizeBy 'loss'). */
  wantLoss: number;
  /** Take profit by R multiple, by the $ the whole position makes, or at a price. */
  tpMode: 'r' | 'cash' | 'price';
  tpCash: number;
  tpPrice: number;
  /** A position already open in the same direction (counted in the $ loss / $ profit and the TP price). */
  posQty: number;
  posEntry: number;
  amount: number;
  amountPct: number;
  /** Estimated slippage, ticks per side. */
  slippageTicks: number;
  /** Fee, % of the order value per side; null = the asset's default. */
  feePct: number | null;
  /** Open paper position (unrealized P&L, account health). */
  open: OpenPosition | null;
  log: LogTrade[];
  sim: { trades: number; sims: number; winPct: number; rewardR: number; fixedRisk: number };
}
const PRESETS: Array<[number, number]> = [
  [25_000, 1_500],
  [50_000, 2_000],
  [100_000, 3_000],
  [150_000, 4_500],
];
const DEFAULTS: State = {
  startBalance: 50_000,
  rulesPct: false,
  maxDD: 2_000,
  dailyLimit: 0,
  target: 3_000,
  maxLossPct: 4,
  dailyPct: 2,
  targetPct: 6,
  type: 'trailing-intraday',
  lock: true,
  divisor: 7,
  useLog: true,
  balance: 50_000,
  peak: 50_000,
  todayPnl: 0,
  kindSel: 'auto',
  side: 'long',
  follow: true,
  entry: 0,
  stopMode: 'atr', // any asset sizes straight away from the account and the drawdown; points / pips / ticks / price on request
  stop: 18,
  atrK: 1.5,
  liveSpread: true,
  spread: 0,
  commission: null,
  rewardR: 2,
  leverage: null,
  sizeBy: 'risk',
  wantLoss: 200,
  tpMode: 'r',
  tpCash: 1000,
  tpPrice: 0,
  posQty: 0,
  posEntry: 0,
  amount: 10_000,
  amountPct: 25,
  slippageTicks: 0,
  feePct: null,
  open: null,
  log: [],
  sim: { trades: 60, sims: 2000, winPct: 45, rewardR: 1.5, fixedRisk: 0 },
};
const KINDS: Array<[KindSel, string]> = [
  ['auto', 'Auto (from the chart)'],
  ['forex', 'Forex (lots)'],
  ['cfd', 'Metals / index CFD'],
  ['futures', 'Futures'],
  ['crypto-perp', 'Crypto perp'],
  ['crypto-spot', 'Crypto spot'],
  ['stock', 'Stock'],
  ['synthetic', 'Synthetic'],
  ['custom', 'Custom'],
];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (v: number) => `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sgn = (v: number) => `${v >= 0 ? '+' : ''}${usd(v)}`;
const px = (v: number) => (!Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const num = (v: string, d: number) => {
  const x = Number(v);
  return v.trim() !== '' && Number.isFinite(x) ? x : d;
};
const sameLocalDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

export function mountPropCalc(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const s: State = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<State> & { pointValue?: number };
      const st = { ...DEFAULTS, ...v, sim: { ...DEFAULTS.sim, ...(v.sim ?? {}) }, log: Array.isArray(v.log) ? v.log.filter((x) => Number.isFinite(x?.pnl)) : [] };
      if (!['points', 'pips', 'ticks', 'price', 'atr'].includes(st.stopMode)) st.stopMode = 'points';
      if (typeof st.commission !== 'number') st.commission = null;
      if (typeof st.leverage !== 'number' || !(st.leverage >= 1)) st.leverage = null;
      if (typeof st.feePct !== 'number') st.feePct = null;
      if (!['risk', 'amount', 'pct', 'loss', 'profit'].includes(st.sizeBy)) st.sizeBy = 'risk';
      if (!['r', 'cash', 'price'].includes(st.tpMode)) st.tpMode = 'r';
      if (!st.open || !Number.isFinite(st.open.entry) || !(st.open.qty > 0)) st.open = null;
      return st;
    } catch {
      return { ...DEFAULTS, log: [] };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(s));
    } catch {
      /* storage unavailable */
    }
  };
  const bodies = new Set<HTMLElement>();
  let simOut = '';
  let lastPlan: { risk: number; win: number } | undefined;
  let lastOrder: Omit<OpenPosition, 't'> | undefined;
  let tickNow = 0;

  // ── Chart context ──
  const symbol = () => app.feed?.symbol ?? (document.getElementById('symbol') as HTMLInputElement | null)?.value ?? '';
  const feedKind = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? '';
  const bars = (): FootprintBar[] => (app.fp?.bars ?? []) as FootprintBar[];
  const lastPrice = () => app.lastTrade?.price ?? bars()[bars().length - 1]?.close;
  /** Mini charts (one per open window), keyed by the element the calculator renders into. */
  const charts = new Map<HTMLElement, CalcMiniChart>();
  const firstChart = () => charts.values().next().value as CalcMiniChart | undefined;
  const atr = (): number | undefined => {
    // The mini chart's timeframe sets the ATR (e.g. a 4h ATR stop while the main chart shows 5m).
    const mc = firstChart();
    if (mc && mc.tfMs()) {
      const a = atrOf(mc.candles());
      if (a !== undefined) return a;
    }
    const b = bars().slice(-15);
    if (b.length < 15) return undefined;
    let sum = 0;
    for (let i = 1; i < b.length; i++) sum += Math.max(b[i].high - b[i].low, Math.abs(b[i].high - b[i - 1].close), Math.abs(b[i].low - b[i - 1].close));
    return sum / (b.length - 1);
  };
  const bookSpread = (): number | undefined => {
    const bk = app.dom?.book;
    const a = bk?.asks[0]?.[0];
    const bd = bk?.bids[0]?.[0];
    return a !== undefined && bd !== undefined && a > bd ? a - bd : undefined;
  };

  /** The firm's rules in $ (from the % inputs when the rules are entered in %). */
  const rules = () => {
    const r = s.rulesPct ? rulesFromPct(s.startBalance, { maxLossPct: s.maxLossPct, dailyLossPct: s.dailyPct, targetPct: s.targetPct }) : { maxDD: s.maxDD, dailyLimit: s.dailyLimit, target: s.target };
    // Only a daily limit given (no overall max loss): size from the daily limit as the drawdown.
    return r.maxDD > 0 || !(r.dailyLimit > 0) ? { ...r, dailyOnly: false } : { ...r, maxDD: r.dailyLimit, dailyOnly: true };
  };

  /** Lots, SL / TP prices and the cash at risk for a risk budget on the chart's asset (Trade calculator math). */
  const sizeFor = (budget: number, balance: number) => {
    const sym = symbol();
    const kind: InstrumentKind = s.kindSel === 'auto' ? instrumentKindFor(feedKind(), sym) : s.kindSel;
    const preset = presetFor(kind, sym, app.grid?.rowSize ?? 0, { tick: futuresTick(sym), pointValue: futuresPointValue(sym) });
    const entry = s.follow ? (lastPrice() ?? s.entry) : s.entry;
    const g = s.side === 'long' ? 1 : -1;
    const stop: { mode: CalcStopMode; value: number } =
      s.stopMode === 'points' ? { mode: 'price', value: entry - g * s.stop } : s.stopMode === 'atr' ? { mode: 'atr', value: s.atrK } : { mode: s.stopMode, value: s.stop };
    const live = s.liveSpread ? bookSpread() : undefined;
    const spread = live ?? s.spread;
    const lev = s.leverage ?? preset.leverage;
    const feePct = s.feePct ?? preset.commissionPct;
    const inp: CalcInput = {
      balance,
      riskMode: 'cash',
      riskPct: 0,
      riskCash: budget,
      side: s.side,
      entry,
      stop,
      atr: atr(),
      targets: [{ mode: 'r', value: s.rewardR, closePct: 100 }],
      tickSize: preset.tickSize,
      pipSize: preset.pipSize,
      contractSize: preset.contractSize,
      quoteToAccount: autoQuoteToAccount(sym, entry, 'USD') ?? 1,
      lotStep: preset.lotStep,
      minQty: preset.minQty,
      maxQty: 0,
      leverage: lev,
      maintMarginPct: preset.maintMarginPct,
      commissionPerLot: s.commission ?? preset.commissionPerLot,
      commissionPct: feePct,
      spread,
      slippageTicks: Math.max(0, s.slippageTicks),
      financingPctPerDay: 0,
      holdDays: 0,
      winRate: 0.5,
      maxDailyLossPct: 0,
      projectionTrades: 0,
    };
    const cRisk = entry > 0 ? calcTrade(inp) : undefined;
    // Cash risk of the minimum size (for "below the minimum" and "losses to the minimum").
    const minRisk = cRisk && cRisk.qtyRaw > 0 ? (budget / cRisk.qtyRaw) * Math.max(preset.minQty, preset.lotStep) : NaN;
    // Trading power = balance × leverage; sizing by an order value or a % of it re-runs the math with the cash risk
    // that buys exactly that order value (the loss at the stop then follows from the size, not the other way round).
    const power = balance * Math.max(1, lev);
    const wantValue = s.sizeBy === 'amount' ? Math.max(0, s.amount) : s.sizeBy === 'pct' ? (power * Math.max(0, Math.min(100, s.amountPct))) / 100 : 0;
    let c = cRisk;
    // Per-lot loss at the stop and round-trip costs (from the first pass), for every other sizing mode.
    const pv = cRisk?.pointValuePerLot ?? 0;
    const lossPerLot = cRisk && cRisk.qtyRaw > 0 ? budget / cRisk.qtyRaw : NaN;
    const costPerLot = Number.isFinite(lossPerLot) && cRisk ? Math.max(0, lossPerLot - cRisk.stopDistance * pv) : 0;
    // A position already open in the same direction: what it loses at this stop (exit costs only still to pay).
    const posLeg = s.posQty > 0 && s.posEntry > 0 ? { qty: s.posQty, entry: s.posEntry, costPerLot: costPerLot / 2 } : undefined;
    const exLoss = posLeg && cRisk && pv > 0 ? existingLossAtStop(s.side, posLeg, cRisk.stopPrice, pv) : 0;
    let riskCash = budget;
    if (Number.isFinite(lossPerLot) && entry > 0 && pv > 0) {
      if (s.sizeBy === 'amount' || s.sizeBy === 'pct') riskCash = (wantValue / (entry * pv)) * lossPerLot;
      else if (s.sizeBy === 'loss') riskCash = Math.max(0, s.wantLoss - exLoss);
      if (s.sizeBy !== 'risk' && s.sizeBy !== 'profit') c = calcTrade({ ...inp, riskCash: riskCash * (1 + 1e-9) });
    }
    // Size by the $ profit at a TP price: the TP / SL / entry can move (mini chart), the size gives so the target holds.
    // Rounded UP to the lot step so the target pays at least the $ asked for.
    let profitIssue: string | undefined;
    if (s.sizeBy === 'profit' && cRisk && Number.isFinite(lossPerLot) && entry > 0 && pv > 0) {
      const tp = s.tpPrice > 0 ? s.tpPrice : (cRisk.targets[0]?.price ?? NaN);
      const q = qtyForProfit(s.side, entry, [{ price: tp, share: 1 }], costPerLot, Math.max(0, s.tpCash), pv, posLeg);
      if (q === undefined) profitIssue = `The TP (${px(tp)}) must be ${s.side === 'long' ? 'above' : 'below'} the entry by more than the costs — move it.`;
      else {
        const step = preset.lotStep > 0 ? preset.lotStep : 1e-8;
        riskCash = Math.ceil(q / step - 1e-9) * step * lossPerLot;
        c = calcTrade({ ...inp, riskCash: riskCash * (1 + 1e-9), targets: [{ mode: 'price', value: tp, closePct: 100 }] });
      }
    }
    // Take profit: R multiple (default), the $ the whole position makes, or a price.
    let tpCashPrice: number | undefined;
    if (c && c.qty > 0 && pv > 0 && s.tpMode !== 'r' && s.sizeBy !== 'profit') {
      const legs = [...(posLeg ? [posLeg] : []), { qty: c.qty, entry, costPerLot }];
      if (s.tpMode === 'cash') {
        const raw = cashTargetPrice(s.side, legs, Math.max(0, s.tpCash), pv);
        // Rounded outward to the tick so the target pays at least the $ asked for.
        const t = preset.tickSize > 0 ? preset.tickSize : 0;
        tpCashPrice = raw === undefined ? undefined : t ? Number(((s.side === 'long' ? Math.ceil(raw / t - 1e-9) : Math.floor(raw / t + 1e-9)) * t).toPrecision(12)) : raw;
      }
      const tp = s.tpMode === 'cash' ? tpCashPrice : s.tpPrice;
      if (tp !== undefined && tp > 0) c = calcTrade({ ...inp, riskCash: (s.sizeBy === 'risk' ? budget : riskCash) * (1 + 1e-9), targets: [{ mode: 'price', value: tp, closePct: 100 }] });
    }
    // Whole position (new order + the one already open) at the stop and at the target.
    const legsAll = c && c.qty > 0 ? [...(posLeg ? [posLeg] : []), { qty: c.qty, entry, costPerLot }] : [];
    const tpPx = c?.targets[0]?.price;
    const whole = legsAll.length && pv > 0 && c ? { qty: legsAll.reduce((a, l) => a + l.qty, 0), loss: -positionPnlAt(s.side, legsAll, c.stopPrice, pv), profit: tpPx !== undefined ? positionPnlAt(s.side, legsAll, tpPx, pv) : NaN } : undefined;
    return { kind, preset, entry, spread, liveSpread: live !== undefined, c, profitIssue, minRisk, lev, feePct, power, wantValue, exLoss, posLeg, whole, unit: kind === 'forex' || kind === 'cfd' ? 'lots' : kind === 'futures' ? 'contracts' : 'units' };
  };

  // ── Render ──
  const field = (label: string, html: string, title = '') => `<label class="pc-f"${title ? ` title="${esc(title)}"` : ''}><span>${label}</span>${html}</label>`;
  const inp = (k: string, v: number | null, step = 'any', extra = '') => `<input data-k="${k}" type="number" step="${step}" value="${v ?? ''}"${extra}>`;
  const sel = (k: string, v: string, opts: Array<[string, string]>) => `<select data-k="${k}">${opts.map(([o, l]) => `<option value="${o}"${o === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`;

  const render = (outOnly = false) => {
    const R = rules();
    const acc = { startBalance: s.startBalance, maxDD: R.maxDD, type: s.type, lock: s.lock, divisor: s.divisor };
    const rows = replayLog(acc, s.log);
    const lastRow = rows[rows.length - 1];
    const fromLog = s.useLog && rows.length > 0;
    const balance = fromLog ? lastRow.balance : s.balance;
    const peak = fromLog ? lastRow.peak : Math.max(s.peak, s.balance);
    const now = Date.now();
    const todayPnl = s.useLog ? s.log.filter((t) => t.t !== undefined && sameLocalDay(t.t, now)).reduce((a, t) => a + t.pnl, 0) : s.todayPnl;
    const n = Math.max(3, Math.min(15, Math.round(s.divisor)));
    const base = propSize({ ...acc, balance, peak, stopPoints: 0, pointValue: 0, commission: 0, dailyLimit: R.dailyLimit, todayPnl, rewardR: s.rewardR });
    const z = sizeFor(base.budget, balance);
    tickNow = z.preset.tickSize;
    const c = z.c;
    const ok = !!c && c.ok && c.qty > 0;
    // With a position already open, the plan works on the whole position (its loss at the stop / profit at the target).
    const wholeOn = ok && !!z.posLeg && !!z.whole;
    const risk = ok ? (wholeOn ? z.whole!.loss : c.risk) : 0;
    const win = ok ? (wholeOn && Number.isFinite(z.whole!.profit) ? z.whole!.profit : c.totalProfit) : 0;
    // Losses to the minimum size and the warnings, with the minimum size's cash risk as the unit.
    const minR = Number.isFinite(z.minRisk) ? z.minRisk : 0;
    const sized = propSize({ ...acc, balance, peak, stopPoints: minR, pointValue: 1, commission: 0, dailyLimit: R.dailyLimit, todayPnl, rewardR: s.rewardR });
    const plan = propPlan({ ...acc, balance, peak, target: R.target, dailyLimit: R.dailyLimit, todayPnl, risk, winProfit: win, recent: s.log.map((t) => t.pnl) });
    lastPlan = ok ? { risk, win } : undefined;
    lastOrder = ok ? { side: s.side, symbol: symbol(), entry: z.entry, qty: c.qty, stop: c.stopPrice, target: c.targets[0]?.price ?? NaN, pointValuePerLot: c.pointValuePerLot, costs: c.costs.total } : undefined;
    const sym = symbol();
    const root = futuresRoot(sym);
    const micro = root ? MICRO_OF[root] : undefined;
    const warnings = [
      ...sized.warnings.filter((w) => minR > 0 || !/Enter a stop/.test(w)).map((w) => w.replace('below 1 contract', `below the minimum size (${px(Math.max(z.preset.minQty, z.preset.lotStep))} ${z.unit} risks ${usd(minR)})`)),
      ...(c ? [...c.errors, ...c.warnings.filter((w) => !/risk budget|daily/i.test(w))] : ['Start a feed (or turn off “Follow price” and type an entry) to size the trade.']),
    ];
    if (R.dailyOnly) warnings.push(`No overall max loss entered — the daily limit (${usd(R.dailyLimit)}) is used as the drawdown.`);
    if (!(R.maxDD > 0)) warnings.unshift('Enter the max loss (overall) or the daily loss limit to size the trade.');
    // Sizing by order value / % of trading power: say what that size risks against the ÷N plan.
    if (s.sizeBy !== 'risk' && ok) {
      if (risk > base.remaining) warnings.unshift(`A stop-out at this size (${usd(risk)}) is more than the room left (${usd(Math.max(0, base.remaining))}) — it breaches the max loss.`);
      else if (risk > base.budget * 1.0001) warnings.unshift(`This size risks ${usd(risk)} = ${(risk / Math.max(1e-9, base.budget)).toFixed(1)}× the ÷${n} budget (${usd(base.budget)}).`);
    }
    if (z.profitIssue) warnings.unshift(z.profitIssue);
    else if (s.sizeBy === 'profit' && ok && win < s.tpCash - 0.5) warnings.unshift(`The size is capped (${c.cappedBy ?? 'margin / max size'}), so the TP makes ${sgn(win)}, not the ${usd(s.tpCash)} target — raise the leverage or move the TP further away.`);
    if (s.sizeBy === 'loss' && z.posLeg && z.exLoss >= s.wantLoss) warnings.unshift(`The position already open loses ${usd(z.exLoss)} at this stop — no room left for a $${s.wantLoss} loss. Move the stop or raise the $ loss.`);
    if (s.tpMode === 'price' && s.sizeBy !== 'profit' && ok && c.targets[0] && c.targets[0].r <= 0) warnings.unshift(`The take-profit price is on the wrong side for a ${s.side === 'long' ? 'BUY (it must be above the entry)' : 'SELL (it must be below the entry)'}.`);
    // Stake & leverage for this size: the margin to post and the highest leverage whose liquidation stays 1.5 × the
    // stop distance away (capped by the leverage set above) — not for futures (margin per contract).
    const tp0 = ok ? c.targets[0]?.price : undefined;
    // The feed's own leverage cap / maintenance margin for this market (Vest GC 25×) when it lists one.
    const lim = symbolLimits(symbol(), app.feed?.feedKind);
    const capLev = lim.maxLeverage ? (s.leverage ? Math.min(s.leverage, lim.maxLeverage) : lim.maxLeverage) : Math.max(1, z.lev);
    const stake = ok && z.kind !== 'futures' && tp0 !== undefined ? stakePlan({ side: s.side, entry: z.entry, stop: c.stopPrice, target: tp0, riskUsd: risk, notional: c.notional, spread: z.spread, feePct: z.feePct, mmPct: lim.mmPct ?? 0.5, maxLev: capLev, account: balance }) : undefined;
    const stakeHtml =
      stake && stake.valid
        ? `<div class="pc-ticket" style="border-color:#26a69a"><b>💵 Stake &amp; leverage</b> — stake <b>${usd(stake.stake)}</b> at <b>${stake.lev}×</b> → order value (Amount USD) <b>${usd(stake.notional)}</b><div class="pc-muted">Loses ${usd(risk)} at the SL and makes ${sgn(win)} at the TP whatever the leverage — the leverage only sets the margin tied up. Liquidation ${stake.liq !== undefined ? px(stake.liq) : 'N/A'} (stop ${stake.stopPct.toFixed(2)} % away; max safe ${stake.safeLev}× within ${lim.maxLeverage ? `the exchange's ${capLev}× max` : `the ${capLev}× set above`}). ${stake.alt
            .filter((a) => a.lev < stake.lev && !a.liqBeforeStop)
            .slice(-3)
            .map((a) => `${a.lev}× → ${usd(a.stake)}`)
            .join(' · ')}${stake.warnings.length ? `<br>⚠ ${stake.warnings.map((w) => esc(w)).join(' · ')}` : ''}</div></div>`
        : '';
    // Open paper position → unrealized P&L, account value, leverage used and health (room above the floor).
    const price = lastPrice() ?? NaN;
    const op = s.open;
    const upnl = op ? openPnl(op, price) : 0;
    const equity = balance + upnl;
    const health = accountHealth({ equity, floor: base.floor, maxDD: R.maxDD });
    const levUsed = op && equity > 0 && Number.isFinite(price) ? (op.qty * op.pointValuePerLot * price) / equity : 0;
    const segs = Math.ceil(health.pct * 5 - 1e-9);
    const hCol = health.level === 'good' ? '#2fbf7f' : health.level === 'watch' ? '#f2b705' : '#ff4d5e';
    const fail = ok ? failPrices({ entry: z.entry, qty: c.qty, pointValuePerLot: c.pointValuePerLot, costs: c.costs.total, room: Math.max(0, health.room) }) : {};
    const liq = liquidationPrices(z.entry, z.lev, z.preset.maintMarginPct);
    const ls = (v: { long?: number; short?: number }, none: string) => (v.long === undefined && v.short === undefined ? none : `<span class="pc-g">Long ${v.long === undefined ? 'N/A' : px(v.long)}</span> · <span class="pc-r">Short ${v.short === undefined ? 'N/A' : px(v.short)}</span>`);
    const opHit = op && Number.isFinite(price) ? ((op.side === 'long' ? price <= op.stop : price >= op.stop) ? ' — at the stop' : (op.side === 'long' ? price >= op.target : price <= op.target) ? ' — at the target' : '') : '';
    const healthHtml = `<div class="pc-health">
            <div class="pc-hh"><b>Account health</b><b style="color:${hCol}">${Math.round(health.pct * 100)}%</b></div>
            <div class="pc-segs">${[0, 1, 2, 3, 4].map((i) => `<i style="background:${i < segs ? hCol : '#2c1d14'}"></i>`).join('')}</div>
            <table class="pc-t"><tr><td>Account value</td><td>${usd(equity)}</td></tr><tr><td>Leverage used</td><td>${levUsed.toFixed(2)}×</td></tr><tr><td>Unrealized P&L</td><td class="${upnl >= 0 ? 'pc-g' : 'pc-r'}">${upnl >= 0 ? '+' : ''}${usd(upnl)}</td></tr><tr><td>Room to the max-loss floor</td><td>${usd(health.room)}</td></tr></table>
            ${op ? `<div class="pc-open">OPEN ${op.side === 'long' ? 'BUY' : 'SELL'} ${px(op.qty)} ${esc(op.symbol)} @ ${px(op.entry)} · SL ${px(op.stop)} · TP ${px(op.target)}${esc(opHit)}${op.symbol !== sym ? ' · <span class="pc-muted">price from the chart symbol — switch to it</span>' : ''}<div class="pc-row"><button data-a="close" class="${upnl >= 0 ? 'pc-bw' : 'pc-bl'}">Close &amp; log ${upnl >= 0 ? '+' : ''}${usd(upnl)}</button><button data-a="cancelOpen">Discard</button></div></div>` : ok ? '<div class="pc-row"><button data-a="open">Open paper trade (track unrealized P&amp;L)</button></div>' : ''}
          </div>`;
    const fill = Math.max(0, Math.min(1, base.remaining / Math.max(1, R.maxDD)));
    const ladder = lossLadder(Math.max(0, base.remaining), n, 7);
    const logRows = rows.slice(-12);
    const planCls = plan.status === 'trade' ? 'pc-plan-ok' : plan.status === 'defensive' ? 'pc-plan-warn' : 'pc-plan-stop';
    const html = `<div class="pc">
      <div class="pc-side"><button data-a="side" data-v="long" class="long${s.side === 'long' ? ' on' : ''}">▲ LONG</button><button data-a="side" data-v="short" class="short${s.side === 'short' ? ' on' : ''}">▼ SHORT</button></div>
      <div class="pc-cols">
        <div class="pc-form">
          <div class="pc-h">Prop firm rules</div>
          ${field('Preset', `<select data-k="preset"><option value="">—</option>${PRESETS.map(([a, d]) => `<option value="${a}:${d}">${a / 1000}k · ${usd(d)} max loss</option>`).join('')}</select>`)}
          ${field('Account size $', inp('startBalance', s.startBalance, '1000'))}
          ${field('Enter rules in', sel('rulesPct', s.rulesPct ? 'pct' : 'usd', [['usd', '$ amounts'], ['pct', '% of the account']]))}
          ${s.rulesPct
            ? `${field('Max loss %', inp('maxLossPct', s.maxLossPct, '0.5'), `= ${usd(R.maxDD)}`)}<div class="pc-muted pc-r2">= ${usd(R.maxDD)}</div>${field('Daily loss % (0 = none)', inp('dailyPct', s.dailyPct, '0.5'))}<div class="pc-muted pc-r2">= ${R.dailyLimit ? usd(R.dailyLimit) : 'none'}</div>${field('Profit target % (0 = none)', inp('targetPct', s.targetPct, '0.5'))}<div class="pc-muted pc-r2">= ${R.target ? usd(R.target) : 'none'}</div>`
            : `${field('Max loss (drawdown) $', inp('maxDD', s.maxDD, '100'))}${field('Daily loss limit $ (0 = none)', inp('dailyLimit', s.dailyLimit, '50'))}${field('Profit target $ (0 = none)', inp('target', s.target, '100'))}`}
          ${field('Drawdown type', sel('type', s.type, [['trailing-intraday', 'Trailing (intraday)'], ['trailing-eod', 'Trailing (end of day)'], ['static', 'Static']]))}
          ${field('Trailing lock', `<input data-k="lock" type="checkbox"${s.lock ? ' checked' : ''}>`, 'The limit stops trailing once it reaches the starting balance (the usual prop rule).')}
          ${field('Divide by', inp('divisor', s.divisor, '1', ' min="3" max="15"'))}
          <div class="pc-h">Balance</div>
          ${field('From the trade log', `<input data-k="useLog" type="checkbox"${s.useLog ? ' checked' : ''}>`)}
          ${fromLog ? `<div class="pc-muted">Balance ${usd(balance)} · peak ${usd(peak)} · today ${usd(todayPnl)} (${rows.length} logged trades)</div>` : `${field('Current balance $', inp('balance', s.balance, '50'))}${field('Peak balance $', inp('peak', s.peak, '50'), 'Highest balance so far (the trailing limit follows it).')}${R.dailyLimit > 0 && !s.useLog ? field("Today's P&L $", inp('todayPnl', s.todayPnl, '10')) : ''}`}
          <div class="pc-h">Trade</div>
          ${field('Asset', sel('kindSel', s.kindSel, KINDS as Array<[string, string]>))}
          <div class="pc-muted">${esc(sym || '—')} · ${z.kind}${z.kind === 'forex' ? ` · pip ${z.preset.pipSize}` : ''} · min ${px(z.preset.minQty)} ${z.unit}</div>
          ${field('Entry follows the price', `<input data-k="follow" type="checkbox"${s.follow ? ' checked' : ''}>`)}
          ${s.follow ? `<div class="pc-muted">Entry ${px(z.entry)}</div>` : field('Entry price', inp('entry', s.entry))}
          ${field('Stop', `${sel('stopMode', s.stopMode, [['points', 'points'], ['pips', 'pips'], ['ticks', 'ticks'], ['price', 'price level'], ['atr', 'ATR(14) × k']])}${s.stopMode === 'atr' ? inp('atrK', s.atrK, '0.1') : inp('stop', s.stop)}`)}
          ${s.stopMode === 'atr' ? `<div class="pc-muted">ATR from the mini chart's ${esc(firstChart()?.tfLabel() ?? 'Chart')} candles${atr() !== undefined ? ` = ${px(atr()!)} → stop ${px(atr()! * s.atrK)} away` : ' (not enough bars yet)'}</div>` : ''}
          ${field('Spread from the order book', `<input data-k="liveSpread" type="checkbox"${s.liveSpread ? ' checked' : ''}>`)}
          ${s.liveSpread && z.liveSpread ? `<div class="pc-muted">Spread ${px(z.spread)} (live)</div>` : field(`Spread (price)${s.liveSpread ? ' — no book, typed' : ''}`, inp('spread', s.spread))}
          ${field('Commission / lot (round turn)', inp('commission', s.commission, '0.01', ` placeholder="${z.preset.commissionPerLot}"`), 'Empty = the asset default')}
          ${s.sizeBy === 'profit'
            ? `${field('$ profit target', inp('tpCash', s.tpCash, '50'), 'The whole position makes this at the TP price, costs included — the size follows when the TP, SL or entry moves.')}${field('TP price', inp('tpPrice', s.tpPrice || null), 'Drag the TP line on the mini chart or type it.')}`
            : field(
            'Take profit',
            `${sel('tpMode', s.tpMode, [['r', 'R multiple'], ['cash', '$ profit I want'], ['price', 'at a price']])}${
              s.tpMode === 'cash' ? inp('tpCash', s.tpCash, '50') : s.tpMode === 'price' ? inp('tpPrice', s.tpPrice) : inp('rewardR', s.rewardR, '0.5')
            }`,
            'R multiple of the stop distance, the $ the whole position should make at the target (the TP price is worked out), or a TP price.',
          )}
          <div class="pc-h">Order</div>
          ${field('Leverage ×', inp('leverage', s.leverage, '1', ` min="1" placeholder="${z.preset.leverage}"`), `Empty = the asset default (${z.preset.leverage}×). Trading power = balance × leverage.`)}
          <div class="pc-row pc-chips">${[1, 5, 10, 25, 50, 100].map((v) => `<button data-a="lev" data-v="${v}" class="${z.lev === v ? 'pc-on' : ''}">${v}×</button>`).join('')}<button data-a="lev" data-v="" title="The asset's default leverage">default</button></div>
          ${field('Size by', sel('sizeBy', s.sizeBy, [['risk', `Risk (drawdown ÷ ${n})`], ['loss', '$ loss I accept at SL'], ['profit', '$ profit at the TP (size follows)'], ['amount', 'Order value $'], ['pct', '% of trading power']]))}
          ${s.sizeBy === 'loss' ? field('$ loss at the stop loss', inp('wantLoss', s.wantLoss, '10'), 'The whole position (incl. one already open below) loses this much at the stop, costs included.') : ''}
          ${field('Already open (same side)', `${inp('posQty', s.posQty || null, 'any', ' placeholder="qty"')}${inp('posEntry', s.posEntry || null, 'any', ' placeholder="avg price"')}`, 'A position you already hold in this direction: it is counted in the $ loss at the stop, the $ profit and the TP price. Leave empty for a fresh trade.')}
          ${s.sizeBy === 'amount' ? field('Order value $', inp('amount', s.amount, '100')) : s.sizeBy === 'pct' ? field('% of trading power', inp('amountPct', s.amountPct, '1', ' min="0" max="100"'), `= ${usd(z.wantValue)} of ${usd(z.power)}`) : ''}
          <div class="pc-row pc-chips">${[25, 50, 75, 100].map((v) => `<button data-a="pct" data-v="${v}" class="${s.sizeBy === 'pct' && s.amountPct === v ? 'pc-on' : ''}">${v}%</button>`).join('')}${s.sizeBy !== 'risk' ? `<button data-a="byRisk">÷${n} risk</button>` : ''}</div>
          ${field('Est. slippage (ticks / side)', inp('slippageTicks', s.slippageTicks, '1', ' min="0"'))}
          ${field('Fee % per side', inp('feePct', s.feePct, '0.0005', ` placeholder="${z.preset.commissionPct}"`), 'Of the order value, charged on entry and on exit. Empty = the asset default.')}
        </div>
        <div class="pc-out">
          ${healthHtml}
          <div class="pc-stack" title="Green = remaining drawdown · dashed = max drawdown · red = the max-loss floor">
            <div class="pc-max"><div class="pc-cash" style="height:${(fill * 100).toFixed(1)}%"></div></div>
            <div class="pc-floor"></div>
            <div class="pc-stack-l">${usd(Math.max(0, base.remaining))}<br><span>of ${usd(R.maxDD)}</span></div>
          </div>
          <div class="pc-big">${usd(Math.max(0, base.remaining))} ÷ ${n} = <b>${usd(base.budget)}</b><div class="pc-muted">risk on the next trade${base.dailyCapped ? ' (capped by the daily limit)' : ''}</div></div>
          ${c && c.qty > 0 ? `<div class="pc-trade ${s.side === 'long' ? 'pc-g' : 'pc-r'}">${s.side === 'long' ? 'BUY' : 'SELL'} <b>${px(c.qty)} ${z.unit}</b> ${esc(sym)} @ ${px(z.entry)}</div>` : ''}
          ${
            ok
              ? `<div class="pc-ticket"><b>Broker ticket</b> — ${s.side === 'long' ? 'Buy / Long' : 'Sell / Short'} · amount <b>${px(c.qty)}</b> ${z.unit} (≈ ${usd(c.notional)}) · TP <b>${c.targets[0] ? px(c.targets[0].price) : '—'}</b> · SL <b>${px(c.stopPrice)}</b> · leverage ${px(z.lev)}×<div class="pc-muted">${
                  wholeOn ? `Adds to the ${px(s.posQty)} already open: the TP / SL move to these prices for the whole position. ` : ''
                }Loss at SL ${usd(risk)} · profit at TP ${sgn(win)} (fees, spread and slippage included). Round prices to the market's tick; re-check if the price moved.</div></div>${stakeHtml}`
              : ''
          }
          <table class="pc-t">
            <tr><td>Stop loss</td><td class="pc-r">${c ? `${px(c.stopPrice)} (${px(c.stopDistance)}${z.kind === 'forex' ? ` · ${+c.stopPips.toFixed(1)} pips` : ''})` : '—'}</td></tr>
            ${wholeOn ? `<tr><td>Whole position (${px(z.whole!.qty)} ${z.unit}, incl. ${px(s.posQty)} open @ ${px(s.posEntry)})</td><td>at SL <span class="pc-r">−${usd(z.whole!.loss)}</span> · at TP <span class="pc-g">${Number.isFinite(z.whole!.profit) ? sgn(z.whole!.profit) : '—'}</span></td></tr>` : ''}
            <tr><td>Take profit ${s.sizeBy === 'profit' ? `for ${usd(s.tpCash)} (size follows)` : s.tpMode === 'r' ? `${s.rewardR}R` : s.tpMode === 'cash' ? `for ${usd(s.tpCash)}` : 'price'}${ok && c.targets[0] && (s.tpMode !== 'r' || s.sizeBy === 'profit') ? ` (${c.targets[0].r.toFixed(2)}R)` : ''}</td><td class="pc-g">${c?.targets[0] ? px(c.targets[0].price) : '—'}</td></tr>
            <tr><td>Cash at risk</td><td>${ok ? `${usd(c.risk)} incl. ${usd(c.costs.total)} costs (spread ${usd(c.costs.spread)})` : '—'}</td></tr>
            <tr><td>Profit at TP</td><td class="${ok && c.totalProfit < 0 ? 'pc-r' : 'pc-g'}">${ok ? `${sgn(c.totalProfit)} · R:R ${c.rr.toFixed(2)}` : '—'}</td></tr>
            <tr><td>Value</td><td>${c ? `${usd(c.pipValuePerLot)} per ${z.kind === 'forex' ? 'pip' : 'tick'} per lot · margin ${usd(c.margin)}` : '—'}</td></tr>
            <tr><td>Trading power</td><td>${usd(z.power)} (${px(z.lev)}× leverage)</td></tr>
            <tr><td>Order value</td><td>${ok ? `${usd(c.notional)} · margin ${usd(c.margin)} · ${c.effectiveLeverage.toFixed(2)}× of the balance` : '—'}</td></tr>
            <tr><td>Est. slippage</td><td>${ok ? (s.slippageTicks > 0 ? `${usd(c.costs.slippage)} (${s.slippageTicks} tick${s.slippageTicks === 1 ? '' : 's'} / side)` : '— (set ticks)') : '—'}</td></tr>
            <tr><td>Fee</td><td>${ok ? `${usd(c.costs.commission)} / ${+z.feePct.toFixed(4)}% per side${(s.commission ?? z.preset.commissionPerLot) ? ' + per-lot commission' : ''}` : '—'}</td></tr>
            <tr><td title="Price where this position takes the account to the max-loss floor (costs and open P&L included)">Fail price (max loss)</td><td>${ls(fail, '—')}</td></tr>
            <tr><td title="Isolated-margin liquidation at this leverage">Liquidation (margin)</td><td>${ls(liq, 'N/A (no leverage)')}</td></tr>
            <tr><td>Floor (max-loss level)</td><td>${usd(base.floor)}</td></tr>
            <tr><td>Losses to the minimum</td><td>${sized.lossesToMin > 0 ? `${sized.lossesToMin} straight losses until the budget is below the minimum size` : '—'}</td></tr>
          </table>
          ${warnings.map((w) => `<div class="pc-warn">⚠ ${esc(w)}${/minimum size/.test(w) && micro ? ` Try the micro: <b>${esc(micro)}</b>.` : ''}</div>`).join('')}
          <div class="pc-plan ${planCls}"><b>Plan:</b> ${esc(plan.headline)}${plan.steps.length ? `<ul>${plan.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
            ${ok && plan.status !== 'breached' ? `<div class="pc-row"><button data-a="win" class="pc-bw">Log WIN ${sgn(win)}</button><button data-a="loss" class="pc-bl">Log LOSS −${usd(risk)}</button></div>` : ''}</div>
          <details class="pc-d"><summary>Straight-loss ladder</summary><table class="pc-t">${ladder.map((l) => `<tr><td>${l.losses} loss${l.losses === 1 ? '' : 'es'}</td><td>${usd(l.remaining)}</td><td>→ risk ${usd(l.risk)}</td></tr>`).join('')}</table><div class="pc-muted">After 7 straight losses about ${Math.round(Math.pow((n - 1) / n, 7) * 100)} % of the room is left — a flat ${usd(Math.max(0, base.remaining) / n)} per trade would have used it all.</div></details>
        </div>
      </div>
      <div class="pc-h">Trade log</div>
      <div class="pc-row"><input data-k="logPnl" type="number" step="any" placeholder="Or type the P&L of a closed trade, e.g. -285 or 600"><button data-a="add">Add</button><button data-a="undo"${s.log.length ? '' : ' disabled'}>Undo</button><button data-a="clear"${s.log.length ? '' : ' disabled'}>Clear</button><button data-a="csv"${s.log.length ? '' : ' disabled'}>CSV</button></div>
      ${logRows.length ? `<table class="pc-t pc-log"><tr><th>#</th><th>P&L</th><th>Balance</th><th>Floor</th><th>Room</th><th>Next risk</th></tr>${logRows.map((x, i) => `<tr${x.breached ? ' class="pc-r"' : ''}><td>${rows.length - logRows.length + i + 1}</td><td class="${x.pnl >= 0 ? 'pc-g' : 'pc-r'}">${usd(x.pnl)}</td><td>${usd(x.balance)}</td><td>${usd(x.floor)}</td><td>${usd(x.remaining)}</td><td>${x.breached ? 'breached' : usd(x.nextRisk)}</td></tr>`).join('')}</table>` : '<div class="pc-muted">No trades logged. Log each closed trade (the WIN / LOSS buttons or a P&L) to keep the plan up to date.</div>'}
      <details class="pc-d"><summary>Simulation: ÷${n} vs a fixed $ risk</summary>
        <div class="pc-row">${field('Trades', inp('sim.trades', s.sim.trades, '10'))}${field('Runs', inp('sim.sims', s.sim.sims, '500'))}${field('Win rate %', inp('sim.winPct', s.sim.winPct, '1'))}${field('Win = R', inp('sim.rewardR', s.sim.rewardR, '0.1'))}${field('Fixed risk $ (0 = max ÷ N)', inp('sim.fixedRisk', s.sim.fixedRisk, '10'))}<button data-a="sim">Run</button></div>
        ${simOut}
      </details>
      <div class="pc-note">${esc(PROP_CALC_NOTE)}</div>
    </div>`;
    for (const b of bodies) {
      // While a form field is being typed in, only the results side is replaced (the field keeps focus and caret).
      const act = document.activeElement as HTMLElement | null;
      const out = b.querySelector('.pc-out');
      if (outOnly && act && out && b.querySelector('.pc-form')?.contains(act)) {
        const tmp = document.createElement('div');
        tmp.innerHTML = html;
        const nOut = tmp.querySelector('.pc-out');
        if (nOut) {
          out.innerHTML = nOut.innerHTML;
          continue;
        }
      }
      const open = Array.from(b.querySelectorAll<HTMLDetailsElement>('details')).map((d) => d.open);
      b.innerHTML = html;
      b.querySelectorAll<HTMLDetailsElement>('details').forEach((d, i) => (d.open = open[i] ?? false));
    }
    // Mini chart lines: entry, SL and TP, all draggable.
    const ml: MiniLine[] = [];
    if (z.entry > 0) ml.push({ id: 'entry', price: z.entry, color: '#f2b705', label: `ENTRY ${s.side === 'long' ? 'BUY' : 'SELL'}${ok ? ` ${px(c.qty)} ${z.unit}` : ''}`, drag: true });
    if (c && Number.isFinite(c.stopPrice)) ml.push({ id: 'stop', price: c.stopPrice, color: '#ef5350', label: `SL${ok ? ` −${usd(risk)}` : ''}`, drag: true });
    if (c?.targets[0]) ml.push({ id: 'tp0', price: c.targets[0].price, color: '#26a69a', label: `TP${ok ? ` ${sgn(win)}` : ''}${s.sizeBy === 'profit' ? ' (target)' : ''}`, drag: true });
    for (const mc of charts.values()) mc.setLines(ml);
  };

  /** Switch to "size by the $ profit at the TP": the profit target and TP price start from the plan shown now. */
  const toProfitMode = () => {
    if (s.tpMode !== 'cash' && lastPlan && lastPlan.win > 0) s.tpCash = Math.round(lastPlan.win);
    if (lastOrder && Number.isFinite(lastOrder.target)) s.tpPrice = lastOrder.target;
    s.sizeBy = 'profit';
  };
  /** A line dragged on the mini chart: move that price; the size follows so the $ profit target holds. */
  const onDrag = (id: string, price: number, done: boolean) => {
    if (!(price > 0)) return;
    if (s.sizeBy !== 'profit') toProfitMode();
    if (id === 'entry') {
      s.follow = false;
      s.entry = price;
    } else if (id === 'stop') {
      s.stopMode = 'price';
      s.stop = price;
    } else if (id === 'tp0') s.tpPrice = price;
    if (done) save();
    render();
  };

  const runSim = () => {
    const R = rules();
    const res = simulate({ startBalance: s.startBalance, maxDD: R.maxDD, type: s.type, lock: s.lock, divisor: s.divisor, trades: Math.max(1, Math.round(s.sim.trades)), sims: Math.max(50, Math.min(20_000, Math.round(s.sim.sims))), winRate: Math.max(0, Math.min(1, s.sim.winPct / 100)), rewardR: Math.max(0.1, s.sim.rewardR), fixedRisk: Math.max(0, s.sim.fixedRisk), seed: 12345 });
    const pct = (x: number) => `${(x * 100).toFixed(1)} %`;
    const ev = (s.sim.winPct / 100) * s.sim.rewardR - (1 - s.sim.winPct / 100);
    simOut = `<table class="pc-t"><tr><th></th><th>÷${Math.round(s.divisor)}</th><th>Fixed ${usd(res.fixedRisk)}</th></tr>
      <tr><td>Hit the max-loss limit</td><td>${pct(res.divided.ruin)}</td><td>${pct(res.fixed.ruin)}</td></tr>
      <tr><td>Median room left</td><td>${usd(res.divided.medianRemaining)}</td><td>${usd(res.fixed.medianRemaining)}</td></tr>
      <tr><td>Median ending balance</td><td>${usd(res.divided.medianBalance)}</td><td>${usd(res.fixed.medianBalance)}</td></tr></table>
      <div class="pc-muted">Same win / loss sequences for both. Expectancy per trade: ${ev >= 0 ? '+' : ''}${ev.toFixed(2)}R${ev < 0 ? ' — negative: sizing only slows the loss' : ''}.</div>`;
  };

  // Fields commit on change (blur / Enter / select), so typing is never interrupted by a re-render.
  // Typing in a number field recalculates live (debounced; results side only), the full form re-renders on change.
  let typing: ReturnType<typeof setTimeout> | undefined;
  const onInput = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.type !== 'number' || !t.dataset.k || t.dataset.k === 'logPnl' || t.value.trim() === '' || !Number.isFinite(Number(t.value))) return;
    clearTimeout(typing);
    typing = setTimeout(() => onChange(e, true), 300);
  };
  const onChange = (e: Event, live = false) => {
    if (!live) clearTimeout(typing);
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const k = t.dataset.k;
    if (!k || k === 'logPnl') return;
    const v = t.value;
    const chk = (t as HTMLInputElement).checked;
    if (k === 'preset') {
      if (!v) return;
      const [a, d] = v.split(':').map(Number);
      Object.assign(s, { startBalance: a, maxDD: d, balance: a, peak: a, rulesPct: false });
    } else if (k.startsWith('sim.')) (s.sim as Record<string, number>)[k.slice(4)] = num(v, (DEFAULTS.sim as Record<string, number>)[k.slice(4)]);
    else if (k === 'rulesPct') s.rulesPct = v === 'pct';
    else if (k === 'type') s.type = v as DrawdownType;
    else if (k === 'stopMode') s.stopMode = v as StopMode;
    else if (k === 'kindSel') s.kindSel = v as KindSel;
    else if (k === 'side') s.side = v === 'short' ? 'short' : 'long';
    else if (k === 'commission') s.commission = v.trim() === '' ? null : num(v, 0);
    else if (k === 'leverage') s.leverage = v.trim() === '' ? null : Math.max(1, num(v, 1));
    else if (k === 'feePct') s.feePct = v.trim() === '' ? null : Math.max(0, num(v, 0));
    else if (k === 'sizeBy') {
      if (v === 'profit' && s.sizeBy !== 'profit') toProfitMode();
      s.sizeBy = v === 'amount' || v === 'pct' || v === 'loss' || v === 'profit' ? v : 'risk';
    }
    else if (k === 'tpMode') s.tpMode = v === 'cash' || v === 'price' ? v : 'r';
    else if (k === 'posQty' || k === 'posEntry') s[k] = v.trim() === '' ? 0 : Math.max(0, num(v, 0));
    else if (k === 'lock' || k === 'useLog' || k === 'follow' || k === 'liveSpread') {
      s[k] = chk;
      if (k === 'follow' && !chk) s.entry = lastPrice() ?? s.entry;
    } else if (k in s) (s as unknown as Record<string, number>)[k] = num(v, (DEFAULTS as unknown as Record<string, number>)[k]);
    // A new account size with a fresh log / untouched balance: the balance and peak follow it.
    if (k === 'startBalance' && !s.log.length && s.balance === s.peak) Object.assign(s, { balance: s.startBalance, peak: s.startBalance });
    save();
    render(live);
  };

  const onClick = (e: Event) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (!a) return;
    const body = (e.target as HTMLElement).closest('.pc');
    if (a === 'add') {
      const el = body?.querySelector<HTMLInputElement>('[data-k="logPnl"]');
      const v = Number(el?.value);
      if (!el || el.value.trim() === '' || !Number.isFinite(v)) return;
      s.log.push({ pnl: v, t: Date.now() });
      s.useLog = true;
    } else if (a === 'win' || a === 'loss') {
      if (!lastPlan) return;
      s.log.push({ pnl: a === 'win' ? +lastPlan.win.toFixed(2) : -lastPlan.risk.toFixed(2), t: Date.now() });
      s.useLog = true;
    } else if (a === 'lev') {
      const v = (e.target as HTMLElement).closest<HTMLElement>('[data-v]')?.dataset.v ?? '';
      s.leverage = v === '' ? null : Number(v);
    } else if (a === 'pct') {
      s.sizeBy = 'pct';
      s.amountPct = Number((e.target as HTMLElement).closest<HTMLElement>('[data-v]')?.dataset.v ?? 25);
    } else if (a === 'byRisk') s.sizeBy = 'risk';
    else if (a === 'side') s.side = (e.target as HTMLElement).closest<HTMLElement>('[data-v]')?.dataset.v === 'short' ? 'short' : 'long';
    else if (a === 'open') {
      if (!lastOrder) return;
      s.open = { ...lastOrder, t: Date.now() };
    } else if (a === 'close') {
      if (!s.open) return;
      s.log.push({ pnl: +openPnl(s.open, lastPrice() ?? NaN).toFixed(2), t: Date.now() });
      s.useLog = true;
      s.open = null;
    } else if (a === 'cancelOpen') s.open = null;
    else if (a === 'undo') s.log.pop();
    else if (a === 'clear') {
      if (!confirm(`Clear all ${s.log.length} logged trades?`)) return;
      s.log = [];
    } else if (a === 'csv') {
      const R = rules();
      const rows = replayLog({ startBalance: s.startBalance, maxDD: R.maxDD, type: s.type, lock: s.lock, divisor: s.divisor }, s.log);
      const csv = ['n,time,pnl,balance,peak,floor,remaining,next_risk,breached', ...rows.map((x, i) => [i + 1, new Date(s.log[i].t ?? 0).toISOString(), x.pnl, x.balance.toFixed(2), x.peak.toFixed(2), x.floor.toFixed(2), x.remaining.toFixed(2), x.nextRisk.toFixed(2), x.breached].join(','))].join('\n');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      link.download = `prop-calc-log-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
      return;
    } else if (a === 'sim') runSim();
    else return;
    save();
    render();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.target as HTMLElement).dataset.k === 'logPnl') {
      e.preventDefault();
      (e.target as HTMLElement).closest('.pc')?.querySelector<HTMLButtonElement>('[data-a="add"]')?.click();
    }
  };

  if (!document.getElementById('pc-style')) {
    const st = document.createElement('style');
    st.id = 'pc-style';
    st.textContent = `
.pc{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.pc-cols{display:flex;gap:12px;flex-wrap:wrap}
.pc-form{flex:1 1 240px;display:flex;flex-direction:column;gap:3px;min-width:0}
.pc-out{flex:1 1 280px;display:flex;flex-direction:column;gap:6px;min-width:0}
.pc-h{color:var(--accent,#f2b705);font-weight:600;margin-top:6px}
.pc-f{display:flex;justify-content:space-between;align-items:center;gap:6px}
.pc-f>span{color:var(--muted,#a8957d)}
.pc-f input[type=number],.pc-f select{width:120px}
.pc-f select+input{width:64px}
.pc-r2{text-align:right;margin-top:-2px}
.pc-muted{color:var(--muted,#a8957d);font-size:11px}
.pc-stack{position:relative;height:110px;display:flex;align-items:flex-end;gap:10px;padding:0 4px}
.pc-max{position:relative;width:70px;height:100%;border:1px dashed #6b5a4a;box-sizing:border-box;display:flex;align-items:flex-end}
.pc-cash{width:100%;background:repeating-linear-gradient(0deg,#1f8f5f 0 6px,#23a06a 6px 7px);box-shadow:inset 0 0 0 1px #2fbf7f}
.pc-floor{position:absolute;left:0;bottom:-2px;width:86px;height:3px;background:#ff4d5e}
.pc-stack-l{font-size:15px;font-weight:700;color:#2fbf7f}.pc-stack-l span{font-size:11px;font-weight:400;color:var(--muted,#a8957d)}
.pc-big{font-size:14px}.pc-big b{font-size:18px;color:#2fbf7f}
.pc-trade{font-size:15px;font-weight:600}
.pc-t{width:100%;border-collapse:collapse}
.pc-t td,.pc-t th{border-bottom:1px solid #2c1d14;padding:3px 5px;text-align:left}
.pc-t th{color:var(--muted,#a8957d);font-weight:500}
.pc-log td{font-variant-numeric:tabular-nums}
.pc-g{color:#2fbf7f}.pc-r{color:#ff4d5e}
.pc-warn{background:rgba(255,77,94,.12);border:1px solid #ff4d5e;color:#ffb3ba;border-radius:4px;padding:4px 6px}
.pc-plan{border-radius:4px;padding:6px 8px;border:1px solid}
.pc-plan ul{margin:4px 0 4px 16px;padding:0}
.pc-plan-ok{border-color:#2fbf7f;background:rgba(47,191,127,.08)}
.pc-plan-warn{border-color:#f2b705;background:rgba(242,183,5,.08)}
.pc-plan-stop{border-color:#ff4d5e;background:rgba(255,77,94,.1)}
.pc-bw{background:#1f8f5f;color:#fff;border:0;border-radius:4px;padding:3px 10px;cursor:pointer}
.pc-bl{background:#c0392b;color:#fff;border:0;border-radius:4px;padding:3px 10px;cursor:pointer}
.pc-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.pc-row input[data-k="logPnl"]{flex:1 1 200px}
.pc-d summary{cursor:pointer;color:var(--accent,#f2b705)}
.pc-chips button{padding:2px 8px;border-radius:4px;border:1px solid #3a2a20;background:transparent;color:inherit;cursor:pointer}
.pc-chips .pc-on{border-color:var(--accent,#f2b705);color:var(--accent,#f2b705)}
.pc-ticket{border:1px dashed var(--accent,#f2b705);border-radius:6px;padding:6px 8px;font-size:13px}
.pc-f input[data-k="posQty"],.pc-f input[data-k="posEntry"]{width:58px}
.pc-health{border:1px solid #2c1d14;border-radius:6px;padding:6px 8px;display:flex;flex-direction:column;gap:5px}
.pc-hh{display:flex;justify-content:space-between;font-size:14px}
.pc-segs{display:flex;gap:4px}.pc-segs i{flex:1;height:7px;border-radius:2px}
.pc-open{font-weight:600;display:flex;flex-direction:column;gap:4px}
.pc-note{color:var(--muted,#a8957d);font-size:11px;border-top:1px solid #2c1d14;padding-top:5px}
.pc-side{display:flex;flex-direction:column;gap:4px}
.pc-side button{padding:6px;font-weight:700;font-size:12px;border-radius:4px;border:1px solid #3a2a20;background:transparent;color:inherit;cursor:pointer}
.pc-side .on.long{background:#1b5e20;color:#fff;border-color:#26a69a}
.pc-side .on.short{background:#7f1d1d;color:#fff;border-color:#ef5350}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'prop-calc',
        title: '🏦 Prop firm calc — drawdown ÷ 7',
        build: (outer: HTMLElement) => {
          const body = document.createElement('div');
          const mc = createCalcMiniChart({ app, storeKey: 'trademax.propCalc.chart.v1', onDrag, onTf: () => render(), tick: () => tickNow });
          outer.replaceChildren(mc.el, body);
          charts.set(body, mc);
          bodies.add(body);
          render();
          body.addEventListener('change', onChange);
          body.addEventListener('input', onInput);
          body.addEventListener('click', onClick);
          body.addEventListener('keydown', onKey);
          return () => {
            bodies.delete(body);
            charts.get(body)?.destroy();
            charts.delete(body);
            body.removeEventListener('input', onInput);
            body.removeEventListener('change', onChange);
            body.removeEventListener('click', onClick);
            body.removeEventListener('keydown', onKey);
          };
        },
      },
    }),
  );

  // Follow the chart (instrument, price, spread, ATR) while the window is open — not while a field is being edited.
  let lastKey = '';
  setInterval(() => {
    if (!bodies.size) return;
    const active = document.activeElement as HTMLElement | null;
    if (active && [...bodies].some((b) => b.contains(active)) && (active.tagName === 'INPUT' || active.tagName === 'SELECT')) return;
    const k = `${symbol()}|${bars().length}|${s.follow || s.open ? lastPrice() : ''}|${s.liveSpread ? bookSpread() : ''}`;
    if (k !== lastKey) {
      lastKey = k;
      render();
    }
  }, 1500);

  // ── Ribbon buttons: Trade → Trade manager (paper) and Indicators → Trade manager ──
  const openWin = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'prop-calc' } }));
  const button = () => {
    const w = document.createElement('span');
    w.className = 'fpk-item';
    w.innerHTML = '<button class="rbig" title="Prop firm calc — risk = remaining drawdown ÷ 7: lot size for the asset (spread incl.), SL / TP, and a plan that updates after every win or loss"><span>🏦</span>Prop calc</button>';
    w.querySelector('button')!.addEventListener('click', openWin);
    return w;
  };
  const groupRow = (paneSel: string, caption: string) => {
    const pane = document.querySelector<HTMLElement>(paneSel);
    for (const g of Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? [])) if (g.querySelector('.rcap')?.textContent?.trim() === caption) return g.querySelector<HTMLElement>('.rrow');
    return null;
  };
  groupRow('[data-rpane="tradeR"]', 'Trade manager (paper)')?.append(button());
  groupRow('[data-rpane="indicators"]', 'Trade manager')?.append(button());
}
