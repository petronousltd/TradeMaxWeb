/**
 * 🧮 Trade calculator — Indicators ribbon → Trade manager ▾ (and Trade ribbon → Trade manager): a professional,
 * live position-size / risk / reward calculator (math in src/exec/tradeCalc.ts).
 *  - Instrument auto-filled from the chart (class, tick / pip, contract size, lot step, leverage, fees, quote →
 *    account rate for forex pairs) and editable; the entry can follow the last price.
 *  - Stop by price, ticks, pips, % or ATR (ATR(14) from the chart), "Swing" stop from the recent low / high,
 *    up to 5 targets by price, R, ticks, pips or % with scale-out shares; "Pick" any level by clicking the chart.
 *  - Every cost: commission per lot and %, spread (or the live book spread), slippage, swap / funding × days.
 *  - Results: size in lots / units, risk incl. costs, each target's net profit, R:R, breakeven after costs, margin,
 *    leverage, liquidation, pip / tick value, EV, breakeven win rate, Kelly, risk of ruin, losing streak, daily limit,
 *    compounding; warnings. Levels drawn on the chart; copy the plan; place it as a PAPER bracket (never live).
 *
 * Usage (main.ts, after mountFlowPack, before mountRibbonDropdowns): mountTradeCalc({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { autoQuoteToAccount, CalcInput, CalcResult, calcTrade, conversionProblem, InstrumentKind, presetFor, StopMode, TargetMode } from '../exec/tradeCalc';
import { futuresPointValue, futuresTick } from '../feeds/futuresSpecs';
import { cashTargetPrice, existingLossAtStop, PositionLeg, positionPnlAt, qtyForProfit } from '../exec/propCalc';
import { atrOf, CalcMiniChart, createCalcMiniChart, MiniLine } from './calcMiniChart';
import { categoryOf } from '../setups/quantStudy';
import { candleExpansion } from '../indicators/expansion';
import { registerChartLayer } from './chartLayers';

const KEY = 'trademax.tradeCalc.v1';

/** A target by R / price / ticks / pips / %, or by the $ it should make ('cash': the price is worked out). */
type TcTarget = { mode: TargetMode | 'cash'; value: number; closePct: number };

interface State extends Omit<CalcInput, 'atr' | 'winRate' | 'targets' | 'riskMode'> {
  /** Risk as a % of the balance, as the $ lost at the stop, or 'profit': size so the targets make wantProfit (the
   *  mini chart's draggable lines move the prices, the size follows). */
  riskMode: 'pct' | 'cash' | 'profit';
  wantProfit: number;
  targets: TcTarget[];
  /** A position already open in the same direction (lots, average price): counted in the risk, $ targets and ticket. */
  posQty: number;
  posEntry: number;
  /** Never size above the balance (order value ≤ balance, i.e. no leverage). */
  capBalance: boolean;
  accountCcy: string;
  winRatePct: number;
  kind: InstrumentKind;
  /** Instrument fields follow the chart's market. */
  auto: boolean;
  /** Entry follows the last price. */
  follow: boolean;
  /** Draw the levels on the chart. */
  show: boolean;
  /** Spread follows the live order book. */
  liveSpread: boolean;
}

const DEFAULTS: State = {
  balance: 10_000,
  accountCcy: 'USD',
  riskMode: 'pct',
  riskPct: 1,
  riskCash: 100,
  wantProfit: 500,
  side: 'long',
  entry: 0,
  stop: { mode: 'atr', value: 1.5 },
  targets: [
    { mode: 'r', value: 1, closePct: 50 },
    { mode: 'r', value: 2, closePct: 30 },
    { mode: 'r', value: 3, closePct: 20 },
  ],
  kind: 'custom',
  auto: true,
  follow: true,
  show: true,
  liveSpread: false,
  tickSize: 0.01,
  pipSize: 0.01,
  contractSize: 1,
  quoteToAccount: 1,
  lotStep: 0.01,
  minQty: 0,
  maxQty: 0,
  leverage: 1,
  maintMarginPct: 0,
  commissionPerLot: 0,
  commissionPct: 0,
  spread: 0,
  slippageTicks: 0,
  financingPctPerDay: 0,
  holdDays: 0,
  winRatePct: 50,
  posQty: 0,
  posEntry: 0,
  capBalance: false,
  maxDailyLossPct: 3,
  projectionTrades: 100,
};

const KINDS: Array<[InstrumentKind, string]> = [
  ['forex', 'Forex (lots of 100k)'],
  ['crypto-perp', 'Crypto / perpetual'],
  ['crypto-spot', 'Crypto spot'],
  ['futures', 'Futures contract'],
  ['stock', 'Stock / ETF'],
  ['cfd', 'CFD / index / metal'],
  ['synthetic', 'Synthetic index'],
  ['custom', 'Custom'],
];
const STOP_MODES: Array<[StopMode, string]> = [
  ['price', 'Price'],
  ['ticks', 'Ticks'],
  ['pips', 'Pips / points'],
  ['pct', '%'],
  ['atr', '× ATR'],
];
const TARGET_MODES: Array<[TargetMode | 'cash', string]> = [
  ['r', 'R'],
  ['cash', '$ profit'],
  ['price', 'Price'],
  ['ticks', 'Ticks'],
  ['pips', 'Pips'],
  ['pct', '%'],
];
const PERP_KINDS = /^(binance|bybit|okx|bitget|hyperliquid|energy|deribit|kraken|bitmex|phemex)$/;

/** The instrument kind of a feed + symbol (futures, forex, crypto spot / perp, stock, CFD, synthetic) — shared with the Prop calc. */
export function instrumentKindFor(feedKind: string, sym: string): InstrumentKind {
  if (futuresTick(sym) !== undefined && !/USDT?$/.test(sym)) return 'futures';
  const cat = categoryOf(feedKind, sym);
  if (cat === 'forex') return 'forex';
  if (cat === 'crypto') return PERP_KINDS.test(feedKind) || /:/.test(sym) ? 'crypto-perp' : 'crypto-spot';
  if (cat === 'synthetic') return 'synthetic';
  if (cat === 'stocks') return PERP_KINDS.test(feedKind) ? 'crypto-perp' : 'stock';
  if (cat === 'gold' || cat === 'commodities' || cat === 'indices') return PERP_KINDS.test(feedKind) ? 'crypto-perp' : 'cfd';
  return 'custom';
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const money = (x: number, ccy: string) =>
  Number.isFinite(x) ? `${x < 0 ? '−' : ''}${ccy === 'USD' ? '$' : ''}${Math.abs(x).toLocaleString(undefined, { maximumFractionDigits: Math.abs(x) >= 100 ? 0 : 2 })}${ccy === 'USD' ? '' : ` ${ccy}`}` : '—';
const px = (x: number | undefined, tick: number) => {
  if (x === undefined || !Number.isFinite(x)) return '—';
  const d = tick > 0 ? Math.min(10, Math.max(0, Math.ceil(-Math.log10(tick) - 1e-9))) : 5;
  return x.toFixed(d);
};
const n2 = (x: number, d = 2) => (Number.isFinite(x) ? x.toLocaleString(undefined, { maximumFractionDigits: d }) : '—');
const pct = (x: number, d = 1) => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : '—');

const CSS = `
.tc{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));align-items:start;gap:10px;padding:8px;font-size:12px;height:100%;overflow:auto;box-sizing:border-box}
.tc .tcTicket{border:1px dashed var(--accent);border-radius:6px;padding:6px 8px;margin-bottom:6px;font-size:13px}
.tc .tcBal{margin-bottom:6px}
.tc fieldset{border:1px solid var(--border);border-radius:6px;padding:6px 8px;margin:0 0 8px}
.tc legend{color:var(--accent);font-size:11px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;padding:0 4px}
.tc .g2{display:grid;grid-template-columns:1fr 1fr;gap:4px 8px}
.tc label{display:flex;flex-direction:column;gap:2px;color:var(--muted);font-size:11px}
.tc label.inl{flex-direction:row;align-items:center;gap:5px;color:var(--text);margin:3px 0}
.tc input[type=number],.tc input[type=text],.tc select{width:100%;box-sizing:border-box;font-size:12px;padding:2px 4px}
.tc .row{display:flex;gap:4px;align-items:flex-end}
.tc .row>label{flex:1}
.tc button{font-size:11px;padding:2px 7px;white-space:nowrap}
.tc .side{display:flex;gap:4px;margin-bottom:6px}
.tc .side button{flex:1;padding:5px;font-weight:700;font-size:12px}
.tc .side .on.long{background:#1b5e20;color:#fff;border-color:#26a69a}
.tc .side .on.short{background:#7f1d1d;color:#fff;border-color:#ef5350}
.tc .tgt{display:grid;grid-template-columns:70px 1fr 60px auto;gap:4px;align-items:center;margin-bottom:3px}
.tc .res{display:flex;flex-direction:column;gap:8px}
.tc .big{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.tc .card{background:rgba(255,255,255,.03);border:1px solid var(--border);border-radius:6px;padding:6px}
.tc .card b{display:block;font-size:17px;color:var(--text)}
.tc .card b.pos{color:#26a69a}.tc .card b.neg{color:#ef5350}
.tc .card span{color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.3px}
.tc table{width:100%;border-collapse:collapse}
.tc td,.tc th{padding:3px 5px;border-bottom:1px solid var(--border);text-align:right;white-space:nowrap}
.tc td:first-child,.tc th:first-child{text-align:left;color:var(--muted);white-space:normal}
.tc th{color:var(--accent);font-weight:600;font-size:11px}
.tc .pos{color:#26a69a}.tc .neg{color:#ef5350}
.tc .msg{border-radius:5px;padding:5px 7px;font-size:11px}
.tc .err{background:rgba(239,83,80,.12);color:#ef9a9a}
.tc .warn{background:rgba(242,183,5,.1);color:#f2c94c}
.tc .acts{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:3px}
.tc .note{color:var(--muted);font-size:10px}
canvas.tcPicking{cursor:crosshair}
`;

export function mountTradeCalc(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  if (document.getElementById('tcStyle')) return { destroy() {} };
  const style = document.createElement('style');
  style.id = 'tcStyle';
  style.textContent = CSS;
  document.head.append(style);

  const fresh = (): State => ({ ...DEFAULTS, stop: { ...DEFAULTS.stop }, targets: DEFAULTS.targets.map((t) => ({ ...t })) });
  let s = fresh();
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<State> | null;
    if (saved) s = { ...s, ...saved, stop: { ...s.stop, ...(saved.stop ?? {}) }, targets: saved.targets?.length ? saved.targets : s.targets };
  } catch {
    /* defaults */
  }
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(s));
    } catch {
      /* private mode: the calculator still works */
    }
  };

  // ── Live market data ──
  const last = () => app.lastTrade?.price ?? app.fp?.last?.close;
  const closedBars = () => (app.fp?.bars ?? []).slice(0, -1);
  /** Mini charts (one per open window), keyed by the window body. */
  const charts = new Map<HTMLElement, CalcMiniChart>();
  const atr14 = (): number | undefined => {
    // The mini chart's timeframe sets the ATR (e.g. a 4h ATR stop while the main chart shows 5m).
    const mc = charts.values().next().value as CalcMiniChart | undefined;
    if (mc && mc.tfMs()) {
      const a = atrOf(mc.candles());
      if (a !== undefined) return a;
    }
    const b = closedBars().slice(-15);
    if (b.length < 15) return undefined;
    let sum = 0;
    for (let i = 1; i < b.length; i++) sum += Math.max(b[i].high - b[i].low, Math.abs(b[i].high - b[i - 1].close), Math.abs(b[i].low - b[i - 1].close));
    return sum / 14;
  };
  /** Candle expansion forecast for the next bar: probability of a big move and its expected size in ATR. */
  const expansion = (): { p: number; moveAtr: number } | undefined => {
    const b = closedBars();
    if (b.length < 150) return undefined;
    const r = candleExpansion(b.map((x) => ({ t: x.start, o: x.open, h: x.high, l: x.low, c: x.close, v: x.volume })));
    const i = b.length - 1;
    return Number.isFinite(r.pBig[i]) ? { p: r.pBig[i], moveAtr: r.expMoveAtr[i] } : undefined;
  };
  const bookSpread = (): number | undefined => {
    const bk = app.dom?.book;
    const a = bk?.asks[0]?.[0];
    const bd = bk?.bids[0]?.[0];
    return a !== undefined && bd !== undefined && a > bd ? a - bd : undefined;
  };
  const feedKind = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? '';
  const kindForChart = (): InstrumentKind => instrumentKindFor(feedKind(), app.feed?.symbol ?? '');
  const applyPreset = (kind: InstrumentKind) => {
    const sym = app.feed?.symbol ?? '';
    const p = presetFor(kind, sym, app.grid?.rowSize ?? 0, { tick: futuresTick(sym), pointValue: futuresPointValue(sym) });
    Object.assign(s, { kind, tickSize: p.tickSize, pipSize: p.pipSize, contractSize: p.contractSize, lotStep: p.lotStep, minQty: p.minQty, leverage: p.leverage, maintMarginPct: p.maintMarginPct, commissionPerLot: p.commissionPerLot, commissionPct: p.commissionPct, financingPctPerDay: p.financingPctPerDay });
  };
  let instKey = '';
  /** Refills the instrument when the chart's market changes (auto mode). Returns true when it did. */
  const syncInstrument = (force = false): boolean => {
    if (!s.auto || !app.feed) return false;
    const key = `${feedKind()}|${app.feed.symbol}`;
    if (!force && key === instKey) return false;
    instKey = key;
    applyPreset(kindForChart());
    const lp = last();
    if (lp) s.entry = lp;
    return true;
  };
  const conversion = (): number | undefined => autoQuoteToAccount(app.feed?.symbol ?? '', s.entry, s.accountCcy);

  const input = (): CalcInput => ({
    ...s,
    // Sizing by the $ profit: a first pass with a nominal $100 risk gives the per-lot loss and costs (recalc re-sizes).
    riskMode: s.riskMode === 'profit' ? 'cash' : s.riskMode,
    riskCash: s.riskMode === 'profit' ? 100 : s.riskCash,
    targets: s.targets.map((tg) => (tg.mode === 'cash' ? { ...tg, mode: 'r' as const, value: 1 } : { ...tg, mode: tg.mode as TargetMode })),
    quoteToAccount: s.auto ? (conversion() ?? s.quoteToAccount) : s.quoteToAccount,
    spread: s.liveSpread ? (bookSpread() ?? s.spread) : s.spread,
    atr: atr14(),
    winRate: s.winRatePct / 100,
  });
  let result: CalcResult | undefined;
  /** The whole position (open + this order) at the stop / last target, when a position is already open. */
  let whole: { qty: number; loss: number; profit: number; exLoss: number } | undefined;
  let open = false;
  let profitIssue: string | undefined;

  // ── Levels on the chart (chained after every other overlay) ──
  // Destroy marks the layer dead instead of restoring the old chain head: a layer chained after this one
  // would otherwise be silently unhooked.
  let dead = false;
  const prevOverlay = chart.overlay;
  chart.overlay = (g, t) => {
    if (dead) return void prevOverlay?.(g, t);
    prevOverlay?.(g, t);
    const r = result;
    if (!s.show || !r || !open || !(s.entry > 0) || !(r.qty > 0)) return;
    const ccy = s.accountCcy;
    const lines: Array<[number | undefined, string, string, boolean]> = [
      [s.entry, '#f2b705', `ENTRY ${s.side.toUpperCase()} ${n2(r.qty, 4)} lots`, false],
      [r.stopPrice, '#ef5350', `STOP −${money(r.risk, ccy)}`, false],
      [r.breakeven, '#9e9e9e', 'BREAKEVEN (costs)', true],
      [r.liquidation, '#ff9800', 'LIQUIDATION', true],
      ...r.targets.map((tg, i): [number, string, string, boolean] => [tg.price, '#26a69a', `TP${i + 1} ${tg.closePct}% +${money(tg.profit, ccy)} (${n2(tg.r)}R)`, false]),
    ];
    g.save();
    g.font = '11px system-ui, sans-serif';
    for (const [price, color, label, dashed] of lines) {
      if (price === undefined || !Number.isFinite(price)) continue;
      const y = Math.round(t.pToY(price)) + 0.5;
      if (y < (t.priceTop ?? 0) || y > t.priceBottom) continue;
      g.strokeStyle = color;
      g.setLineDash(dashed ? [5, 4] : []);
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(t.plotRight, y);
      g.stroke();
      const w = g.measureText(label).width + 8;
      g.fillStyle = color;
      g.fillRect(t.plotRight - w - 60, y - 8, w, 15);
      g.fillStyle = '#111';
      g.fillText(label, t.plotRight - w - 56, y + 4);
    }
    g.restore();
  };

  // ── Pick a level by clicking the chart ──
  let picking: string | undefined;
  const canvas = document.getElementById('chart') as HTMLCanvasElement | null;
  const onPick = (e: MouseEvent) => {
    const t = chart.transform;
    if (!picking || !t || e.offsetX >= t.plotRight || e.offsetY >= t.priceBottom) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    const raw = t.yToP(e.offsetY);
    const price = s.tickSize > 0 ? Number((Math.round(raw / s.tickSize) * s.tickSize).toPrecision(12)) : raw;
    if (picking === 'entry') {
      s.entry = price;
      s.follow = false;
    } else if (picking === 'stop') s.stop = { mode: 'price', value: price };
    else if (picking.startsWith('tp')) {
      const k = Number(picking.slice(2));
      if (s.targets[k]) s.targets[k] = { ...s.targets[k], mode: 'price', value: price };
    }
    picking = undefined;
    canvas?.classList.remove('tcPicking');
    save();
    renderForm();
    recalc();
  };
  canvas?.addEventListener('click', onPick, true);

  // ── Window ──
  const bodies = new Set<HTMLElement>();
  const num = (k: string, label: string, v: number, step = 'any', title = '') =>
    `<label${title ? ` title="${esc(title)}"` : ''}>${label}<input type="number" step="${step}" data-k="${k}" value="${Number.isFinite(v) ? v : ''}"></label>`;
  const sel = (k: string, label: string, v: string, opts: Array<[string, string]>) =>
    `<label>${esc(label)}<select data-k="${k}">${opts.map(([o, l]) => `<option value="${o}"${o === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
  const chk = (k: string, label: string, v: boolean, title = '') => `<label class="inl"${title ? ` title="${esc(title)}"` : ''}><input type="checkbox" data-k="${k}"${v ? ' checked' : ''}>${label}</label>`;

  const formHtml = () => {
    const conv = conversion();
    const tick = s.tickSize;
    const atr = atr14();
    const spread = bookSpread();
    const ccy = esc(s.accountCcy);
    return `
<div class="side"><button data-act="side" data-v="long" class="long${s.side === 'long' ? ' on' : ''}">▲ LONG</button><button data-act="side" data-v="short" class="short${s.side === 'short' ? ' on' : ''}">▼ SHORT</button></div>
<fieldset><legend>Trade${app.feed ? ` · ${esc(app.feed.symbol)}` : ''}</legend>
  <div class="row">${num('entry', 'Entry', s.entry)}<button data-act="last" title="Last traded price">Last</button><button data-act="pick" data-v="entry" title="Click a price on the chart">Pick</button></div>
  ${chk('follow', 'Entry follows the live price', s.follow)}
  <div class="row">${sel('stop.mode', 'Stop by', s.stop.mode, STOP_MODES)}${num('stop.value', s.stop.mode === 'atr' ? `× ATR(14, ${esc((charts.values().next().value as CalcMiniChart | undefined)?.tfLabel() ?? 'Chart')})${atr !== undefined ? ` = ${px(atr, tick)}` : ' (no bars yet)'}` : 'Stop value', s.stop.value)}</div>
  ${(() => {
    const ex = expansion();
    return ex
      ? `<div class="note">Next bar: ${Math.round(ex.p * 100)} % chance of a bigger-than-usual move${Number.isFinite(ex.moveAtr) ? `, expected ≈ ${ex.moveAtr.toFixed(2)}× ATR` : ''} (candle expansion forecast).</div>`
      : '<div class="note">Expansion forecast: needs 150+ chart bars.</div>';
  })()}
  <div class="acts"><button data-act="expstop" title="Stop at 1.5× the forecast next-bar move (min 1× ATR): wider before big moves, tighter before quiet bars">Expansion stop</button><button data-act="pick" data-v="stop">Pick stop</button><button data-act="swing" title="Beyond the low / high of the last 10 closed bars">Swing stop</button><button data-act="atrstop" data-v="1">1× ATR</button><button data-act="atrstop" data-v="1.5">1.5×</button><button data-act="atrstop" data-v="2">2×</button></div>
</fieldset>
<fieldset><legend>Targets (scale out)</legend>
  ${s.targets
    .map(
      (t, k) =>
        `<div class="tgt"><select data-k="t${k}.mode" title="TP${k + 1} by">${TARGET_MODES.map(([o, l]) => `<option value="${o}"${o === t.mode ? ' selected' : ''}>${l}</option>`).join('')}</select><input type="number" step="any" data-k="t${k}.value" value="${t.value}" title="TP${k + 1} value"><input type="number" step="1" min="0" max="100" data-k="t${k}.closePct" value="${t.closePct}" title="% of the position closed at TP${k + 1}"><span><button data-act="pick" data-v="tp${k}" title="Pick TP${k + 1} on the chart">Pick</button><button data-act="deltp" data-v="${k}" title="Remove TP${k + 1}">✕</button></span></div>`,
    )
    .join('')}
  <div class="acts">${s.targets.length < 5 ? '<button data-act="addtp">+ Target</button>' : ''}<button data-act="tprr" data-v="1,2,3">1R / 2R / 3R</button><button data-act="tprr" data-v="1.5,3">1.5R / 3R</button><button data-act="tprr" data-v="2">2R</button></div>
  <div class="note">By · value · % closed there. The last target takes whatever is left. "$ profit": the price where that share makes this much after costs (with one target and a position already open: the whole position).</div>
</fieldset>
<fieldset><legend>Account &amp; risk</legend><div class="g2">
  ${num('balance', 'Balance', s.balance)}<label>Account currency<input type="text" data-k="accountCcy" value="${ccy}"></label>
  ${sel('riskMode', 'Size by', s.riskMode, [['pct', 'Risk % of balance'], ['cash', '$ loss at the stop'], ['profit', '$ profit at the targets (size follows)']])}${s.riskMode === 'pct' ? num('riskPct', 'Risk %', s.riskPct) : s.riskMode === 'profit' ? num('wantProfit', `$ profit target (${ccy})`, s.wantProfit, 'any', 'What the whole position makes across the targets, costs included. Drag Entry / SL / TP on the mini chart: the size changes, this stays.') : num('riskCash', `$ loss at SL (${ccy})`, s.riskCash, 'any', 'What the whole position loses if the stop is hit, costs included')}
  ${num('posQty', 'Already open, same side (lots)', s.posQty, 'any', 'A position you already hold in this direction: counted in the risk, the $ targets and the ticket. 0 = a fresh trade.')}${num('posEntry', 'Its average price', s.posEntry)}
  ${num('winRatePct', 'Win rate % (stats)', s.winRatePct, '1', 'Your expected / historical win rate — for expectancy, Kelly and risk of ruin')}${num('maxDailyLossPct', 'Max daily loss %', s.maxDailyLossPct)}
  ${num('projectionTrades', 'Projection (trades)', s.projectionTrades, '1')}
</div>${chk('capBalance', 'Cap size at my balance (order value ≤ balance, no leverage)', s.capBalance, 'With leverage the order value can be several times your balance; this keeps it at or below the balance (the risk at the stop may then be smaller than set).')}</fieldset>
<fieldset><legend>Instrument</legend>
  ${chk('auto', 'Fill from the chart market', s.auto, 'Tick / pip, contract size, leverage, fees and the currency conversion follow the chart')}
  <div class="g2">
  ${sel('kind', 'Type', s.kind, KINDS)}${num('contractSize', 'Contract size (units / lot)', s.contractSize, 'any', 'Metals: XAU 100 oz / lot, XAG 5,000 oz / lot (MT5 standard). Set 1 to size in ounces.')}
  ${num('tickSize', 'Tick size', s.tickSize)}${num('pipSize', 'Pip / point size', s.pipSize)}
  ${num('lotStep', 'Lot step', s.lotStep)}${num('minQty', 'Min lots', s.minQty)}
  ${num('maxQty', 'Max lots (0 = none)', s.maxQty)}${s.auto && conv !== undefined ? `<label>Quote → ${ccy}<input type="text" value="${n2(conv, 6)} (auto)" disabled></label>` : num('quoteToAccount', `1 quote unit = ? ${ccy}${conv === undefined && s.quoteToAccount === 1 ? ' ⚠ enter the rate' : ''}`, s.quoteToAccount, 'any', 'e.g. EUR/GBP on a USD account: the GBP/USD rate')}
  ${num('leverage', 'Leverage ×', s.leverage)}${num('maintMarginPct', 'Maintenance margin %', s.maintMarginPct)}
  </div>
</fieldset>
<fieldset><legend>Costs</legend><div class="g2">
  ${num('commissionPerLot', `Commission / lot (${ccy}, round trip)`, s.commissionPerLot)}${num('commissionPct', 'Commission % per side', s.commissionPct)}
  ${num('spread', 'Spread (price)', s.spread)}${num('slippageTicks', 'Slippage ticks / side', s.slippageTicks)}
  ${num('financingPctPerDay', 'Swap / funding % per day', s.financingPctPerDay)}${num('holdDays', 'Days held', s.holdDays)}
  </div>${chk('liveSpread', `Spread from the live order book${spread !== undefined ? ` (now ${px(spread, tick)})` : ''}`, s.liveSpread)}
</fieldset>`;
  };

  const resultHtml = () => {
    const r = result;
    if (!r) return '';
    const ccy = s.accountCcy;
    const tick = s.tickSize;
    const e = r.expectancy;
    const forex = s.kind === 'forex';
    const card = (label: string, value: string, cls = '') => `<div class="card"><span>${label}</span><b class="${cls}">${value}</b></div>`;
    return `
${r.errors.map((x) => `<div class="msg err">✖ ${esc(x)}</div>`).join('')}
${
  r.qty > 0
    ? `<div class="tcTicket"><b>Broker ticket</b> — ${s.side === 'long' ? 'Buy / Long' : 'Sell / Short'} <b>${n2(r.qty, 4)}</b> ${s.kind === 'futures' ? 'contracts' : 'lots'} (${n2(r.units, 4)} units) · <b>amount to stake ≈ ${money(r.notional, ccy)}</b> order value · SL <b>${px(r.stopPrice, tick)}</b>${r.targets.map((tg, i) => ` · TP${r.targets.length > 1 ? i + 1 : ''} <b>${px(tg.price, tick)}</b>${r.targets.length > 1 ? ` (${tg.closePct}%)` : ''}`).join('')} · leverage ${n2(s.leverage)}×
       <div class="note">${whole ? `Adds to the ${n2(s.posQty, 4)} already open @ ${px(s.posEntry, tick)}: whole position ${n2(whole.qty, 4)} — at SL −${money(whole.loss, ccy)} · at TP +${money(whole.profit, ccy)}. Move the open position's TP / SL to these prices. ` : ''}Brokers that size in units take ${n2(r.units, 4)}; in USD, the order value.</div></div>
       <div class="note tcBal">${
         r.notional > s.balance * 1.0001
           ? `Order value ${money(r.notional, ccy)} = ${n2(r.notional / Math.max(1e-9, s.balance))}× your ${money(s.balance, ccy)} balance — that is leverage, not money spent: ${money(r.margin, ccy)} margin is set aside and you lose ${money(whole ? whole.loss : r.risk, ccy)} at the stop. A gap of 1% through the stop would cost about ${money(r.notional * 0.01, ccy)} more. Tick "Cap size at my balance" to keep it ≤ ${money(s.balance, ccy)}.`
           : `Order value ${money(r.notional, ccy)} is within your ${money(s.balance, ccy)} balance (${n2(r.notional / Math.max(1e-9, s.balance))}×).`
       }</div>`
    : ''
}
<div class="big">
  ${card('Position size', `${n2(r.qty, 4)} ${s.kind === 'futures' ? 'contracts' : `lots${s.contractSize !== 1 && s.kind !== 'forex' ? ` × ${n2(s.contractSize)} = ${n2(r.units, 2)} units` : ''}`}`)}
  ${card(whole ? 'Risk, whole position' : 'Risk incl. costs', money(whole ? whole.loss : r.risk, ccy), 'neg')}
  ${card('Risk % of balance', `${n2(r.riskPctOfBalance, 2)}%`)}
  ${card('Reward, all targets', money(r.totalProfit, ccy), 'pos')}
  ${card('Reward : risk', `${n2(r.rr)} R`, r.rr >= 1 ? 'pos' : 'neg')}
  ${card('Margin', money(r.margin, ccy))}
</div>
<table>
  <tr><td>Units</td><td>${n2(r.units, 4)}${forex ? ` · ${n2(r.qty * 10, 3)} mini · ${n2(r.qty * 100, 2)} micro` : ''}</td></tr>
  <tr><td>Notional · effective leverage</td><td>${money(r.notional, ccy)} · ${n2(r.effectiveLeverage)}×</td></tr>
  <tr><td>Stop</td><td>${px(r.stopPrice, tick)} · ${n2(r.stopTicks, 1)} ticks · ${n2(r.stopPips, 1)} ${forex ? 'pips' : 'points'} · ${n2(r.stopPct, 3)}%</td></tr>
  <tr><td>Breakeven after costs</td><td>${px(r.breakeven, tick)}</td></tr>
  ${r.liquidation !== undefined ? `<tr><td>Liquidation (isolated margin)</td><td class="${r.stopBeyondLiquidation ? 'neg' : ''}">${px(r.liquidation, tick)}</td></tr>` : ''}
  <tr><td>Value per lot: pip · tick · 1.0 move</td><td>${money(r.pipValuePerLot, ccy)} · ${money(r.tickValuePerLot, ccy)} · ${money(r.pointValuePerLot, ccy)}</td></tr>
  <tr><td>Size from risk (unrounded) · max by margin</td><td>${n2(r.qtyRaw, 4)} · ${n2(r.maxQtyByMargin, 3)}${r.cappedBy ? ` <span class="neg">(${r.cappedBy === 'min' ? 'below minimum' : `capped by ${r.cappedBy}`})</span>` : ''}</td></tr>
  <tr><td>Costs: commission · spread · slippage · swap</td><td>${money(r.costs.commission, ccy)} · ${money(r.costs.spread, ccy)} · ${money(r.costs.slippage, ccy)} · ${money(r.costs.financing, ccy)} = <b>${money(r.costs.total, ccy)}</b></td></tr>
</table>
<table>
  <tr><th>Target</th><th>Price</th><th>Move</th><th>R</th><th>Close</th><th>Net profit</th><th>Running</th></tr>
  ${r.targets.map((t, i) => `<tr><td>TP${i + 1}</td><td>${px(t.price, tick)}</td><td>${n2(t.distancePct, 3)}%</td><td>${n2(t.r)}</td><td>${t.closePct}% · ${n2(t.qty, 4)}</td><td class="${t.profit >= 0 ? 'pos' : 'neg'}">${money(t.profit, ccy)}</td><td>${money(t.cumulative, ccy)}</td></tr>`).join('') || '<tr><td colspan="7">Add a target.</td></tr>'}
</table>
<table>
  <tr><th>Expectancy at ${n2(s.winRatePct, 0)}% winners</th><th></th></tr>
  <tr><td>Expected value per trade</td><td class="${e.evR >= 0 ? 'pos' : 'neg'}">${n2(e.evR)} R · ${money(e.evCash, ccy)}</td></tr>
  <tr><td>Breakeven win rate for this R:R</td><td>${pct(e.breakevenWinRate)}</td></tr>
  <tr><td>Kelly fraction (full · half)</td><td>${e.kelly > 0 ? `${pct(e.kelly)} · ${pct(e.kelly / 2)} of balance at risk` : '<span class="neg">no edge</span>'}</td></tr>
  <tr><td>Chance of a 50% drawdown</td><td class="${e.riskOfRuin50 > 0.05 ? 'neg' : 'pos'}">${e.riskOfRuin50 >= 0.9995 ? '≈ 100%' : pct(e.riskOfRuin50, 2)}</td></tr>
  <tr><td>Longest losing streak expected in 100 trades</td><td>${n2(e.longestLosingStreak100, 1)}</td></tr>
  <tr><td>Losing trades until the daily loss limit</td><td>${e.tradesToDailyLimit || '—'}</td></tr>
  <tr><td>Balance after ${s.projectionTrades} trades at this edge</td><td>${money(e.projected, ccy)}</td></tr>
</table>
${r.warnings.map((x) => `<div class="msg warn">⚠ ${esc(x)}</div>`).join('')}
<div class="acts">${chk('show', 'Show levels on the chart', s.show)}<button data-act="copy">Copy plan</button><button data-act="paper" title="Simulated fills only — never sent to a live account">Place PAPER bracket</button><button data-act="reset">Reset</button></div>
<div class="note">Sizes round down to the lot step. Liquidation assumes isolated margin on a linear contract — check your broker's exact rules. Risk of ruin uses a diffusion approximation.</div>`;
  };

  const renderForm = () => {
    for (const b of bodies) {
      const f = b.querySelector<HTMLElement>('.tcForm');
      if (f) f.innerHTML = formHtml();
    }
  };
  const recalc = () => {
    let inp = input();
    let r = calcTrade(inp);
    const pv = r.pointValuePerLot;
    // Round-trip costs per lot (from the first pass): what each lot loses at the stop beyond the price move.
    const costPerLot = r.qtyRaw > 0 ? Math.max(0, r.riskBudget / r.qtyRaw - r.stopDistance * pv) : 0;
    // A position already open in this direction: the risk set above is for the WHOLE position.
    const posLeg: PositionLeg | undefined = s.posQty > 0 && s.posEntry > 0 ? { qty: s.posQty, entry: s.posEntry, costPerLot: costPerLot / 2 } : undefined;
    const exLoss = posLeg && pv > 0 && Number.isFinite(r.stopPrice) ? existingLossAtStop(s.side, posLeg, r.stopPrice, pv) : 0;
    if (posLeg && s.riskMode !== 'profit') {
      inp = { ...inp, riskMode: 'cash', riskCash: Math.max(0, r.riskBudget - exLoss) };
      r = calcTrade(inp);
    }
    // Size by the $ profit at the targets: the prices stay where they are (dragged on the mini chart), the size gives —
    // rounded UP to the lot step so the targets pay at least the $ asked for.
    profitIssue = undefined;
    if (s.riskMode === 'profit' && r.qtyRaw > 0 && pv > 0) {
      const lossPerLot = r.riskBudget / r.qtyRaw;
      const tg = r.targets.map((x) => ({ price: x.price, share: x.closePct / 100 }));
      const q = qtyForProfit(s.side, s.entry, tg, costPerLot, Math.max(0, s.wantProfit), pv, posLeg);
      if (q === undefined) profitIssue = `The targets must be ${s.side === 'long' ? 'above' : 'below'} the entry by more than the costs — move the TP.`;
      else {
        const step = s.lotStep > 0 ? s.lotStep : 1e-8;
        inp = { ...inp, riskMode: 'cash', riskCash: Math.ceil(q / step - 1e-9) * step * lossPerLot * (1 + 1e-9) };
        r = calcTrade(inp);
      }
      if (s.targets.some((x) => x.mode === 'cash')) profitIssue = (profitIssue ? `${profitIssue} ` : '') + 'With "Size by $ profit" a "$ profit" target counts as 1R — set the targets by price, R, ticks or pips.';
    }
    // Cap at the balance: order value never above the account (no leverage).
    if (s.capBalance && pv > 0 && s.entry > 0) {
      const step = s.lotStep > 0 ? s.lotStep : 1e-8;
      const cap = Math.floor((s.balance / (s.entry * pv)) / step + 1e-9) * step;
      inp = { ...inp, maxQty: s.maxQty > 0 ? Math.min(s.maxQty, cap) : cap > 0 ? cap : 1e-12 };
      r = calcTrade(inp);
    }
    // $ profit targets → prices (rounded outward to the tick so the target pays at least that much). With a single
    // target and a position already open, the $ is for the whole position.
    if (s.riskMode !== 'profit' && s.targets.some((tg) => tg.mode === 'cash') && r.qty > 0 && pv > 0) {
      const single = s.targets.length === 1;
      inp = {
        ...inp,
        targets: s.targets.map((tg, k) => {
          if (tg.mode !== 'cash') return { ...tg, mode: tg.mode as TargetMode };
          const share = r.targets[k]?.closePct ?? tg.closePct;
          const legs: PositionLeg[] = [...(single && posLeg ? [posLeg] : []), { qty: (r.qty * share) / 100, entry: s.entry, costPerLot }];
          const raw = cashTargetPrice(s.side, legs, Math.max(0, tg.value), pv);
          const tk = s.tickSize > 0 ? s.tickSize : 0;
          const price = raw === undefined ? NaN : tk ? Number(((s.side === 'long' ? Math.ceil(raw / tk - 1e-9) : Math.floor(raw / tk + 1e-9)) * tk).toPrecision(12)) : raw;
          return { mode: 'price' as const, value: price, closePct: tg.closePct };
        }),
      };
      r = calcTrade(inp);
    }
    result = r;
    whole = undefined;
    if (posLeg && r.qty > 0 && pv > 0) {
      const legs = [posLeg, { qty: r.qty, entry: s.entry, costPerLot }];
      const lastTp = r.targets[r.targets.length - 1]?.price;
      whole = { qty: posLeg.qty + r.qty, loss: -positionPnlAt(s.side, legs, r.stopPrice, pv), profit: lastTp !== undefined ? positionPnlAt(s.side, legs, lastTp, pv) : NaN, exLoss };
    } else if (posLeg && exLoss >= r.riskBudget) result.errors.unshift(`The position already open loses ${money(exLoss, s.accountCcy)} at this stop — no risk left for a new order. Move the stop or raise the risk.`);
    // No quote → account rate from the symbol and none entered: sizing with 1 would be silently wrong — block it.
    const conv = conversionProblem(app.feed?.symbol ?? '', s.entry, s.accountCcy, s.quoteToAccount);
    if (conv) {
      result.errors.unshift(conv);
      result.ok = false;
    }
    if (profitIssue) result.errors.unshift(profitIssue);
    else if (s.riskMode === 'profit' && r.qty > 0) {
      const got = whole && Number.isFinite(whole.profit) ? whole.profit : r.totalProfit;
      if (got < s.wantProfit - 0.5) result.warnings.unshift(`The size is capped (${r.cappedBy ?? 'margin / max size'}${s.capBalance ? ' / at the balance' : ''}), so the targets make ${money(got, s.accountCcy)}, not the ${money(s.wantProfit, s.accountCcy)} target — raise the leverage or move the TP further away.`);
    }
    for (const b of bodies) {
      const r = b.querySelector<HTMLElement>('.tcRes');
      if (r) r.innerHTML = resultHtml();
    }
    // Mini chart lines: entry, SL and every TP draggable; breakeven after costs dashed.
    const rr = result;
    const ccy = s.accountCcy;
    const has = rr.qty > 0;
    const ml: MiniLine[] = [];
    if (s.entry > 0) ml.push({ id: 'entry', price: s.entry, color: '#f2b705', label: `ENTRY ${s.side === 'long' ? 'BUY' : 'SELL'}${has ? ` ${n2(rr.qty, 4)} ${s.kind === 'futures' ? 'contracts' : 'lots'}` : ''}`, drag: true });
    if (Number.isFinite(rr.stopPrice)) ml.push({ id: 'stop', price: rr.stopPrice, color: '#ef5350', label: `SL${has ? ` −${money(whole ? whole.loss : rr.risk, ccy)}` : ''}`, drag: true });
    if (has && Number.isFinite(rr.breakeven)) ml.push({ id: 'be', price: rr.breakeven, color: '#9e9e9e', label: 'BE', drag: false, dashed: true });
    rr.targets.forEach((x, k) => ml.push({ id: `tp${k}`, price: x.price, color: '#26a69a', label: `TP${rr.targets.length > 1 ? k + 1 : ''}${has ? ` +${money(x.profit, ccy)}${rr.targets.length > 1 ? ` (${x.closePct}%)` : ''}` : ''}`, drag: true }));
    for (const mc of charts.values()) mc.setLines(ml);
    app.dirty = true;
  };

  /** Switch to "size by the $ profit": the target starts from the plan shown now; $-targets become their prices. */
  const toProfitMode = () => {
    const r = result;
    if (r && r.qty > 0) s.wantProfit = Math.round(whole && Number.isFinite(whole.profit) ? whole.profit : r.totalProfit);
    s.targets = s.targets.map((x, k) => (x.mode === 'cash' && r?.targets[k] ? { ...x, mode: 'price' as const, value: r.targets[k].price } : x));
    s.riskMode = 'profit';
  };
  /** A line dragged on the mini chart: move that price; the size follows so the $ profit target holds. */
  const onDrag = (id: string, price: number, done: boolean) => {
    if (!(price > 0)) return;
    if (s.riskMode !== 'profit') {
      toProfitMode();
      renderForm();
    }
    if (id === 'entry') {
      s.entry = price;
      s.follow = false;
    } else if (id === 'stop') s.stop = { mode: 'price', value: price };
    else if (id.startsWith('tp')) {
      const k = Number(id.slice(2));
      if (s.targets[k]) s.targets[k] = { ...s.targets[k], mode: 'price', value: price };
    }
    if (done) {
      save();
      renderForm();
    }
    recalc();
  };

  const setPath = (k: string, el: HTMLInputElement | HTMLSelectElement) => {
    const v = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el instanceof HTMLInputElement && el.type === 'number' ? Number(el.value) : el.value;
    const tm = /^t(\d+)\.(mode|value|closePct)$/.exec(k);
    if (tm) {
      const t = s.targets[Number(tm[1])];
      if (t) (t as unknown as Record<string, unknown>)[tm[2]] = v;
    } else if (k === 'stop.mode') s.stop = { ...s.stop, mode: v as StopMode };
    else if (k === 'stop.value') s.stop = { ...s.stop, value: Number(v) };
    else (s as unknown as Record<string, unknown>)[k] = v;
    if (k === 'entry') s.follow = false;
  };

  const onInput = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.k;
    if (!k) return;
    setPath(k, el);
    if (k === 'auto' && s.auto) syncInstrument(true);
    if (k === 'kind' && e.type === 'change') applyPreset(s.kind);
    save();
    // Selects / checkboxes can change the form's shape; typed numbers only change the results (focus is kept).
    if (e.type === 'change' && (el instanceof HTMLSelectElement || (el as HTMLInputElement).type === 'checkbox')) renderForm();
    recalc();
  };

  const planText = () => {
    const r = result;
    if (!r) return '';
    const tick = s.tickSize;
    const ccy = s.accountCcy;
    return [
      `${app.feed?.symbol ?? ''} ${s.side.toUpperCase()} ${n2(r.qty, 4)} lots (${n2(r.units, 4)} units) · order value ${money(r.notional, ccy)} · margin ${money(r.margin, ccy)}`,
      `Entry ${px(s.entry, tick)} · Stop ${px(r.stopPrice, tick)} (risk ${money(r.risk, ccy)}, ${n2(r.riskPctOfBalance, 2)}%)`,
      ...r.targets.map((t, i) => `TP${i + 1} ${px(t.price, tick)} · close ${t.closePct}% · +${money(t.profit, ccy)} (${n2(t.r)}R)`),
      `R:R ${n2(r.rr)} · breakeven ${px(r.breakeven, tick)} · margin ${money(r.margin, ccy)}${r.liquidation !== undefined ? ` · liquidation ${px(r.liquidation, tick)}` : ''}`,
    ].join('\n');
  };

  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    const v = b.dataset.v ?? '';
    if (act === 'side') s.side = v === 'short' ? 'short' : 'long';
    else if (act === 'last') {
      const lp = last();
      if (lp) s.entry = lp;
    } else if (act === 'pick') {
      picking = v;
      canvas?.classList.add('tcPicking');
      app.pushEvent({ ts: Date.now(), level: 'info', text: `Trade calculator: click a price on the chart for ${v === 'entry' ? 'the entry' : v === 'stop' ? 'the stop' : `TP${Number(v.slice(2)) + 1}`}.` });
      return;
    } else if (act === 'swing') {
      const bars = closedBars().slice(-10);
      if (!bars.length) return;
      const pad = s.tickSize > 0 ? s.tickSize : 0;
      s.stop = { mode: 'price', value: s.side === 'long' ? Math.min(...bars.map((x) => x.low)) - pad : Math.max(...bars.map((x) => x.high)) + pad };
    } else if (act === 'atrstop') s.stop = { mode: 'atr', value: Number(v) };
    else if (act === 'expstop') {
      const ex = expansion();
      if (!ex) return app.pushEvent({ ts: Date.now(), level: 'info', text: 'Trade calculator: the expansion forecast needs 150+ chart bars.' });
      const m = Number.isFinite(ex.moveAtr) ? ex.moveAtr : 0.5 + ex.p;
      s.stop = { mode: 'atr', value: Number(Math.max(1, 1.5 * m).toFixed(2)) };
    }
    else if (act === 'addtp') s.targets.push({ mode: 'r', value: s.targets.length + 1, closePct: 0 });
    else if (act === 'deltp') s.targets.splice(Number(v), 1);
    else if (act === 'tprr') {
      const rs = v.split(',').map(Number);
      const share = Math.floor(100 / rs.length);
      s.targets = rs.map((r, i) => ({ mode: 'r' as const, value: r, closePct: i === rs.length - 1 ? 100 - share * (rs.length - 1) : share }));
    } else if (act === 'copy') {
      void navigator.clipboard?.writeText(planText());
      app.pushEvent({ ts: Date.now(), level: 'info', text: 'Trade calculator: plan copied to the clipboard.' });
      return;
    } else if (act === 'paper') {
      const r = result;
      if (!r?.ok || !(r.qty > 0)) return app.pushEvent({ ts: Date.now(), level: 'warn', text: 'Trade calculator: fix the errors first — nothing placed.' });
      if (!app.broker) return app.pushEvent({ ts: Date.now(), level: 'warn', text: 'Trade calculator: start a feed first — the paper broker runs on live prices.' });
      if (app.broker.position) return app.pushEvent({ ts: Date.now(), level: 'warn', text: 'Trade calculator: a PAPER position is already open — flatten it first.' });
      app.broker.enter(s.side, r.units, r.stopPrice, r.targets[0]?.price, 'calc');
      app.pushEvent({ ts: Date.now(), level: 'signal', text: `[PAPER] calculator ${s.side} ${n2(r.units, 4)} units, SL ${px(r.stopPrice, s.tickSize)}${r.targets[0] ? `, TP ${px(r.targets[0].price, s.tickSize)}` : ''} (simulated, never live).` });
      return;
    } else if (act === 'reset') {
      s = fresh();
      syncInstrument(true);
    } else return;
    save();
    renderForm();
    recalc();
  };

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'trade-calc',
        title: '🧮 Trade calculator',
        build: (body: HTMLElement) => {
          bodies.add(body);
          open = true;
          syncInstrument(!instKey);
          body.innerHTML = '<div class="tc"><div class="tcForm"></div><div class="res tcRes"></div></div>';
          const mc = createCalcMiniChart({ app, storeKey: 'trademax.tradeCalc.chart.v1', onDrag, onTf: () => { renderForm(); recalc(); }, tick: () => s.tickSize });
          body.querySelector('.tc')!.prepend(mc.el);
          charts.set(body, mc);
          renderForm();
          recalc();
          body.addEventListener('input', onInput);
          body.addEventListener('change', onInput);
          body.addEventListener('click', onClick);
          return () => {
            bodies.delete(body);
            charts.get(body)?.destroy();
            charts.delete(body);
            open = bodies.size > 0;
            app.dirty = true;
            body.removeEventListener('input', onInput);
            body.removeEventListener('change', onInput);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );

  // Live: follow the chart's market and price while the window is open.
  const timer = setInterval(() => {
    if (!open) return;
    const switched = syncInstrument();
    let changed = switched;
    if (s.follow) {
      const lp = last();
      if (lp && lp !== s.entry) {
        s.entry = lp;
        changed = true;
        for (const b of bodies) {
          const el = b.querySelector<HTMLInputElement>('[data-k="entry"]');
          if (el && document.activeElement !== el) el.value = String(lp);
        }
      }
    }
    if (switched) renderForm();
    if (changed || s.liveSpread || s.stop.mode === 'atr') recalc();
  }, 1000);

  // ── Ribbon buttons: Indicators → Trade manager ▾ (folded later by mountRibbonDropdowns) and Trade → Trade manager ──
  const openWin = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'trade-calc' } }));
  const button = () => {
    const w = document.createElement('span');
    w.className = 'fpk-item';
    w.innerHTML = '<button class="rbig" title="Professional trade calculator: size, risk, targets, costs, margin, liquidation, expectancy — live from the chart"><span>🧮</span>Trade calc</button>';
    w.querySelector('button')!.addEventListener('click', openWin);
    return w;
  };
  const groupRow = (paneSel: string, caption: string) => {
    const pane = document.querySelector<HTMLElement>(paneSel);
    for (const g of Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? [])) if (g.querySelector('.rcap')?.textContent?.trim() === caption) return g.querySelector<HTMLElement>('.rrow');
    return null;
  };
  groupRow('[data-rpane="indicators"]', 'Trade manager')?.prepend(button());
  groupRow('[data-rpane="tradeR"]', 'Trade manager (paper)')?.append(button());
  // The levels draw only while the window is open with "Show levels on the chart" ticked.
  registerChartLayer('trade-calc', {
    label: 'Trade calculator levels',
    isOn: () => !dead && s.show && open,
    off: () => {
      s.show = false;
      save();
      renderForm();
      recalc();
      app.dirty = true;
    },
  });

  return {
    destroy() {
      clearInterval(timer);
      canvas?.removeEventListener('click', onPick, true);
      dead = true;
      app.dirty = true;
    },
  };
}
