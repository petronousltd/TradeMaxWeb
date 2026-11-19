/**
 * 🎯 Flip calculator — Indicators & Strategies → FLIP: plans "small balance → goal in ONE move" (default $50 → $10,000)
 * by stacking positions (a pyramid) on the selected indicator's trade (MSNR by default; DRT, DRT predictor, CDX,
 * DRT × CDX, CRT, NY 9AM FVG). Math in src/exec/flipCalc.ts, signals in src/exec/flipSignals.ts.
 *  - The asset from the chart (contract size, lot step, minimum lot, leverage, fees, quote → account rate) and the
 *    spread (or the live book spread), all editable.
 *  - The plan: every leg's price, lots, trailed stop, margin, the equity if stopped after it, the goal price, the move
 *    it needs (R and %), the flips in a row needed when one move does not reach the goal.
 *  - Its own chart (any timeframe) with the entry / stop / adds / exit; drag entry / stop / exit to plan by hand.
 *  - The record: the same plan replayed on every past signal of that indicator on the chart's candles (costs
 *    included) and a bootstrap journey: chance of reaching the goal vs. busting, flips needed, sample paths.
 *  - Opportunity watch: a new signal on a closed candle → an alert with its plan in Signals & Trades.
 * PAPER planning only: nothing is traded.
 *
 * Usage (main.ts, after mountMsnr, before mountRibbonDropdowns): mountFlipCalc({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { FLIP_DEFAULTS, FlipAsset, FlipBar, flipJourney, FlipJourney, flipMinBalance, FlipParams, FlipPlan, flipPlan, FlipRun, FlipSignal, simulateFlip } from '../exec/flipCalc';
import { FLIP_SOURCES, FlipSource, flipSignals } from '../exec/flipSignals';
import { FlipAutoTrade, flipAutoOpen, flipAutoStep, flipBrokerQty } from '../exec/flipAuto';
import { autoQuoteToAccount, presetFor } from '../exec/tradeCalc';
import { futuresPointValue, futuresTick } from '../feeds/futuresSpecs';
import { createCalcMiniChart, CalcMiniChart, MiniLine } from './calcMiniChart';
import { instrumentKindFor } from './tradeCalcMount';
import { loadMsnrSettings, msnrParamsOf } from './msnrMount';
import { registerChartLayer } from './chartLayers';

const KEY = 'trademax.flipCalc.v1';

interface Manual {
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number;
}

interface FlipState {
  source: FlipSource;
  /** MSNR: minimum A+ score (0 = every signal). */
  msnrMinScore: number;
  p: FlipParams;
  asset: FlipAsset & { commissionPct: number };
  /** Asset fields follow the chart's market. */
  auto: boolean;
  liveSpread: boolean;
  /** Plan the newest signal, or a trade set by hand (fields / dragging the lines). */
  mode: 'signal' | 'manual';
  manual: Manual;
  watch: boolean;
  showOnChart: boolean;
  /** Auto-trade sizes each new trade from the running balance (start + the flip's closed P&L), else from the start. */
  compound: boolean;
  /** Running balance of the auto-trader. */
  bal: number;
}

const DEFAULTS: FlipState = {
  source: 'msnr',
  msnrMinScore: 0,
  p: { ...FLIP_DEFAULTS },
  asset: { contractSize: 1, quoteToAccount: 1, lotStep: 0.01, minQty: 0.01, maxQty: 0, leverage: 100, commissionPerLot: 0, commissionPct: 0, spread: 0, slippage: 0 },
  auto: true,
  liveSpread: true,
  mode: 'signal',
  manual: { dir: 1, entry: 0, stop: 0, target: 0 },
  watch: true,
  showOnChart: true,
  compound: true,
  bal: FLIP_DEFAULTS.start,
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (v: number) => (!Number.isFinite(v) ? '—' : `$${Math.abs(v) >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v.toLocaleString(undefined, { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`);
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const px = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 1 ? v.toFixed(4) : Number(v.toPrecision(6)).toString());
const lots = (v: number) => Number(v.toPrecision(8)).toString();

export function mountFlipCalc(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: FlipState = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<FlipState>;
      return { ...DEFAULTS, ...v, p: { ...DEFAULTS.p, ...v.p }, asset: { ...DEFAULTS.asset, ...v.asset }, manual: { ...DEFAULTS.manual, ...v.manual } };
    } catch {
      return { ...DEFAULTS, p: { ...DEFAULTS.p }, asset: { ...DEFAULTS.asset }, manual: { ...DEFAULTS.manual } };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Market: closed candles, last price, spread, asset preset ──
  const closed = (): FlipBar[] => (app.fp?.bars ?? []).slice(0, -1).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  const lastPrice = () => app.lastTrade?.price ?? app.fp?.bars[app.fp.bars.length - 1]?.close;
  const bookSpread = (): number | undefined => {
    const bk = app.dom?.book;
    const a = bk?.asks[0]?.[0];
    const b = bk?.bids[0]?.[0];
    return a !== undefined && b !== undefined && a > b ? a - b : undefined;
  };
  const feedKind = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? '';
  let instKey = '';
  const syncAsset = (force = false) => {
    if (!S.auto || !app.feed) return;
    const key = `${feedKind()}|${app.feed.symbol}`;
    if (!force && key === instKey) return;
    instKey = key;
    const sym = app.feed.symbol;
    const pr = presetFor(instrumentKindFor(feedKind(), sym), sym, app.grid?.rowSize ?? 0, { tick: futuresTick(sym), pointValue: futuresPointValue(sym) });
    Object.assign(S.asset, { contractSize: pr.contractSize, lotStep: pr.lotStep, minQty: pr.minQty, leverage: pr.leverage, commissionPerLot: pr.commissionPerLot, commissionPct: pr.commissionPct });
    S.asset.quoteToAccount = autoQuoteToAccount(sym, lastPrice() ?? 0, 'USD') ?? 1;
  };
  /** The asset as the engine uses it: live spread, % commission folded into the per-lot round turn at `price`. */
  const assetAt = (price: number): FlipAsset => {
    const a = S.asset;
    const spread = S.liveSpread ? (bookSpread() ?? a.spread) : a.spread;
    const pctFee = (a.commissionPct / 100) * 2 * a.contractSize * price * a.quoteToAccount;
    return { ...a, spread, commissionPerLot: a.commissionPerLot + pctFee };
  };

  // ── Signals, plans and the record (cached per candle set and settings) ──
  type Calc = {
    key: string;
    bars: FlipBar[];
    sigs: FlipSignal[];
    runs: Array<{ s: FlipSignal; plan: FlipPlan; run: FlipRun }>;
    journey: FlipJourney;
    minBal: number;
  };
  let calc: Calc | undefined;
  const compute = (): Calc | undefined => {
    const bars = closed();
    if (bars.length < 30) return undefined;
    const tf = app.cfg.timeframeMs || 60_000;
    const ms = loadMsnrSettings();
    const key = `${bars.length}|${bars[0].t}|${bars[bars.length - 1].t}|${bars[bars.length - 1].c}|${S.source}|${S.msnrMinScore}|${JSON.stringify(S.p)}|${JSON.stringify(S.asset)}|${S.liveSpread}|${JSON.stringify(ms)}`;
    if (calc?.key === key) return calc;
    let sigs: FlipSignal[] = [];
    try {
      sigs = flipSignals(S.source, bars, { tfMs: tf, msnr: msnrParamsOf(ms), msnrMinScore: S.msnrMinScore });
    } catch (e) {
      console.error('[flip calculator]', e);
    }
    const runs = sigs.map((s) => {
      const a = assetAt(s.entry);
      const plan = flipPlan(s, a, S.p);
      return { s, plan, run: simulateFlip(plan, bars, s.i, a, S.p) };
    });
    const done = runs.filter((r) => r.run.how !== 'open' && r.plan.legs.length);
    const last = sigs[sigs.length - 1];
    const minBal = last ? flipMinBalance(last, assetAt(last.entry), S.p) : 0;
    const journey = flipJourney(done.map((r) => r.run.multiple), S.p.start, S.p.goal, minBal, { runs: 3000, maxFlips: 60 });
    calc = { key, bars, sigs, runs, journey, minBal };
    return calc;
  };

  /** The trade being planned: the newest signal (open or not), or the manual one. */
  const current = (c: Calc | undefined): { sig: FlipSignal; plan: FlipPlan; run?: FlipRun; ago?: number } | undefined => {
    if (S.mode === 'manual') {
      const m = S.manual;
      if (!(m.entry > 0) || !(m.stop > 0)) return undefined;
      const sig: FlipSignal = { i: (c?.bars.length ?? 1) - 1, dir: m.dir, entry: m.entry, stop: m.stop, target: m.target > 0 ? m.target : undefined, label: 'Manual' };
      return { sig, plan: flipPlan(sig, assetAt(sig.entry), S.p) };
    }
    const r = c?.runs[c.runs.length - 1];
    if (!r || !c) return undefined;
    return { sig: r.s, plan: r.plan, run: r.run, ago: c.bars.length - 1 - r.s.i };
  };

  // ── Opportunity watch: a new signal on the newest closed candle ──
  let watchedT = 0;
  const watch = (c: Calc) => {
    const lastT = c.bars[c.bars.length - 1].t;
    if (!S.watch || lastT <= watchedT || app.replaying || app.status.state !== 'live') return;
    const first = watchedT === 0;
    watchedT = lastT;
    if (first) return; // not the history on connect
    const r = c.runs[c.runs.length - 1];
    if (!r || r.s.i !== c.bars.length - 1) return;
    const pl = r.plan;
    const side = r.s.dir === 1 ? 'BUY' : 'SELL';
    app.pushEvent({
      ts: Date.now(),
      level: 'signal',
      text: `🎯 FLIP opportunity · ${r.s.label} · ${side} ${app.feed?.symbol ?? ''} @ ${px(pl.entry)} · SL ${px(pl.stop)} · ${pl.legs.length} legs every ${S.p.addEveryR}R · ${money(S.p.start)} → ${money(pl.finalEquity)}${pl.exit !== undefined ? ` at ${px(pl.exit)} (${pl.moveR.toFixed(1)}R)` : ''} · record: ${pct(c.journey.pGoal)} reach ${money(S.p.goal)}`,
    });
  };

  // ── Auto-trader (source 'flip'): PAPER unless LIVE AUTO is armed and this source is allowed. Off at every start. ──
  const SOURCE = 'flip';
  let autoOn = false;
  let autoTr: FlipAutoTrade | undefined;
  /** Open time of the newest signal already acted on (or present when auto-trade was switched on). */
  let takenT = Infinity;
  const autoLog: string[] = [];
  const say = (level: 'info' | 'warn' | 'signal', text: string) => {
    autoLog.unshift(`${new Date().toLocaleTimeString()} ${text}`);
    autoLog.length = Math.min(autoLog.length, 8);
    app.pushEvent({ ts: Date.now(), level, text: `🎯 FLIP auto · ${text}` });
  };
  const broker = () => app.router?.for(SOURCE);
  const isDeriv = () => app.feed?.feedKind === 'deriv';
  const routeText = (): string => {
    const b = broker();
    if (!b) return 'no feed';
    return b.isLive ? `LIVE → ${isDeriv() ? 'Deriv' : 'broker'} · ${app.live.account ?? ''}` : 'PAPER (simulated fills)';
  };
  /** On a live Deriv link the margin is the stake: the plan's leverage = the Deriv multiplier. */
  const syncDerivLeverage = () => {
    const b = broker();
    const p = lastPrice();
    if (!b?.isLive || !isDeriv() || !p) return;
    const mult = Math.round(app.live.pointValue(p) * p);
    if (mult > 0 && mult !== S.asset.leverage) {
      S.asset.leverage = mult;
      S.auto = false;
      save();
      calc = undefined;
      renderForm();
      say('info', `leverage set to the Deriv multiplier ×${mult} (the stake is the margin)`);
    }
  };
  const qtyFor = (lots: number, price: number): number => {
    const b = broker();
    if (b?.isLive) return flipBrokerQty(lots, S.asset.contractSize, S.asset.quoteToAccount, app.live.pointValue(price), isDeriv() ? 0.01 : S.asset.lotStep);
    return Number((lots * S.asset.contractSize).toPrecision(10));
  };
  // Closed P&L of the flip's own exits → the running balance (sizes the next trade when compounding).
  let hooked: ReturnType<typeof broker>;
  const hookFills = () => {
    const b = broker();
    if (!b || b === hooked) return;
    hooked = b;
    b.onFill((f) => {
      // Only the flip's own trade (the paper broker is shared by the app's sources: one position at a time).
      if (!autoTr || f.kind === 'entry' || f.points === undefined) return;
      const pnl = b.isLive ? f.points * app.live.pointValue(f.price) : f.points * S.asset.quoteToAccount;
      if (!Number.isFinite(pnl)) return;
      S.bal = Math.max(0, S.bal + pnl);
      save();
      say('info', `${f.kind} ${f.side} @ ${px(f.price)} · ${pnl >= 0 ? '+' : ''}${money(pnl)} · balance ${money(S.bal)}`);
      const last = calc?.sigs[calc.sigs.length - 1];
      const minBal = last ? flipMinBalance(last, assetAt(last.entry), S.p) : 0;
      if (S.compound && autoOn && S.bal < minBal) {
        autoOn = false;
        say('warn', `balance ${money(S.bal)} is below the smallest position (${money(minBal)}) — auto-trade OFF`);
      }
    });
  };
  const autoTick = () => {
    hookFills();
    const b = broker();
    const c = calc;
    const price = lastPrice();
    if (!b || !c || price === undefined) return;
    const tf = app.cfg.timeframeMs || 60_000;
    const tr = autoTr;
    if (tr) {
      const side = tr.plan.dir === 1 ? 'long' : 'short';
      for (const a of flipAutoStep(tr, price, !!b.position, Date.now(), tf, S.p.maxHold, S.p.beAtR)) {
        if (a.t === 'add') {
          const q = qtyFor(a.lots, price);
          const ok = q > 0 && b.marketChild(side, q, `flip add ${a.k}`);
          say(ok ? 'signal' : 'warn', ok ? `ADD ${a.k} ${side} ${q} @ ~${px(price)} · stop → ${px(a.stop)}` : `add ${a.k} refused (size ${q}) — the stack keeps ${tr.filled - 1} leg(s)`);
          if (!ok) tr.filled = tr.plan.legs.length; // no more adds for this trade
        } else if (a.t === 'move-stop') b.moveStop(a.stop);
        else if (a.t === 'flatten') {
          b.flatten(`flip: ${a.why}`);
          say('signal', `FLATTEN (${a.why}) @ ~${px(price)}`);
        } else if (a.t === 'done') {
          say('info', `trade over: ${a.why}`);
          autoTr = undefined;
        }
      }
      return;
    }
    if (!autoOn) return;
    // A new signal on the newest closed candle, not acted on yet.
    const r = c.runs[c.runs.length - 1];
    if (!r || r.s.i !== c.bars.length - 1) return;
    const sigT = c.bars[r.s.i].t;
    if (sigT <= takenT) return;
    takenT = sigT;
    if (b.position) return say('warn', `signal skipped: the ${SOURCE} broker already holds a position`);
    syncDerivLeverage();
    const balance = S.compound ? S.bal : S.p.start;
    if (balance >= S.p.goal) {
      autoOn = false;
      return say('signal', `goal ${money(S.p.goal)} reached (balance ${money(balance)}) — auto-trade OFF`);
    }
    const plan = flipPlan(r.s, assetAt(r.s.entry), { ...S.p, start: balance });
    const next = flipAutoOpen(plan, sigT, Date.now());
    if (!next) return say('warn', `signal skipped: ${plan.warnings[plan.warnings.length - 1] ?? 'no position fits'}`);
    const side = plan.dir === 1 ? 'long' : 'short';
    const q = qtyFor(plan.legs[0].lots, price);
    if (!(q > 0)) return say('warn', 'signal skipped: the order size rounds to 0');
    const err = b.enterChecked(side, q, plan.stop, plan.exit, `flip ${r.s.label}`.slice(0, 40));
    if (err) return say('warn', `entry refused: ${err}`);
    autoTr = next;
    say('signal', `ENTRY ${side} ${q}${b.isLive && isDeriv() ? ' USD stake' : ''} · ${r.s.label} @ ~${px(price)} · SL ${px(plan.stop)} · ${plan.legs.length} legs · exit ${px(plan.exit)} (${b.isLive ? 'LIVE' : 'PAPER'})`);
  };
  setInterval(() => {
    if (!autoOn && !autoTr) return;
    if (autoOn) compute();
    autoTick();
  }, 1000);
  /** Auto-trade off when the chart changes market (the trade's symbol is gone) — the open position stays at the broker. */
  let autoKey = '';
  setInterval(() => {
    const k = `${app.feed?.feedKind ?? ''}|${app.feed?.symbol ?? ''}|${app.cfg.timeframeMs}`;
    if (autoKey && k !== autoKey && (autoOn || autoTr)) {
      autoOn = false;
      autoTr = undefined;
      say('warn', 'auto-trade OFF: the chart changed market or timeframe (any open position stays at the broker)');
      renderForm();
    }
    autoKey = k;
  }, 1000);

  // ── Chart overlay: the planned trade on the main chart ──
  let open = false;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.showOnChart || !open || tr.priceBased) return;
    const cur = current(calc);
    if (!cur || !cur.plan.legs.length) return;
    const pl = cur.plan;
    const marks: Array<[number | undefined, string, string, number[]]> = [
      [pl.stop, '#ef5350', `FLIP SL ${px(pl.stop)}`, []],
      ...pl.legs.map((L): [number, string, string, number[]] => [L.price, L.k === 0 ? '#f2b705' : '#60a5fa', `${L.k === 0 ? 'FLIP ENTRY' : `ADD ${L.k}`} ${lots(L.lots)} lots`, L.k === 0 ? [] : [5, 3]]),
      [pl.exit, '#22c55e', `FLIP ${pl.reachesGoal ? 'GOAL' : 'EXIT'} ${money(pl.finalEquity)}`, []],
    ];
    g.save();
    g.font = '600 10px system-ui, sans-serif';
    for (const [p, col, lab, dash] of marks) {
      if (p === undefined || !Number.isFinite(p)) continue;
      const y = Math.round(tr.pToY(p)) + 0.5;
      if (y < (tr.priceTop ?? 0) || y > tr.priceBottom) continue;
      g.strokeStyle = col;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(tr.plotRight, y);
      g.stroke();
      g.setLineDash([]);
      const w = g.measureText(lab).width + 8;
      g.fillStyle = col;
      g.fillRect(8, y - 7, w, 14);
      g.fillStyle = '#111';
      g.fillText(lab, 12, y + 4);
    }
    g.restore();
  };

  // ── Window ──
  const bodies = new Map<HTMLElement, { form: HTMLElement; out: HTMLElement; mini: CalcMiniChart }>();
  const get = (k: string): unknown => k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown>)?.[p], S);
  const set = (k: string, v: unknown) => {
    const parts = k.split('.');
    const last = parts.pop()!;
    const o = parts.reduce<Record<string, unknown>>((acc, p) => acc[p] as Record<string, unknown>, S as unknown as Record<string, unknown>);
    o[last] = v;
  };
  const num = (k: string, label: string, step = 'any', title = '') => {
    const v = get(k) as number;
    return `<label${title ? ` title="${esc(title)}"` : ''}><span>${label}</span><input type="number" step="${step}" data-k="${k}" value="${Number.isFinite(v) ? v : ''}"></label>`;
  };
  const sel = (k: string, label: string, opts: Array<[string | number, string]>) =>
    `<label><span>${esc(label)}</span><select data-k="${k}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === String(get(k)) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
  const chk = (k: string, label: string) => `<label class="fc-chk"><input type="checkbox" data-k="${k}"${get(k) ? ' checked' : ''}> ${label}</label>`;

  const formHtml = () => {
    const sp = bookSpread();
    return `
<div class="fc-top">${sel('source', 'Indicator', FLIP_SOURCES)}${S.source === 'msnr' ? sel('msnrMinScore', 'MSNR A+ score ≥', [[0, 'any'], [4, '4 / 6'], [5, '5 / 6'], [6, '6 / 6']]) : ''}
  ${num('p.start', 'Start balance $')}${num('p.goal', 'Goal $')}</div>
<details class="fc-grp" open><summary>Positions (the pyramid)</summary><div class="fc-grid">
  ${num('p.allocPct', 'Use per trade (% of balance)', '5', 'Only this share of the balance goes into a trade (sizes, margin and its worst loss); the rest stays in reserve.')}
  ${num('p.legs', 'Positions', '1', 'How many positions are stacked (1 = a single trade).')}
  ${num('p.addEveryR', 'Add every … R in profit', '0.25', 'R = the distance entry → stop of the first position.')}
  ${num('p.riskPct', 'Risk per position (% of open equity)', '1')}
  ${num('p.beAtR', 'Stop to break-even at … R in profit (0 = off)', '0.25')}
  ${sel('p.trail', 'Stop after each add', [['prev', 'To the previous position (locks profit)'], ['be', 'To the entry (break-even)'], ['none', 'Unchanged (all-in)']])}
  ${sel('p.targetMode', 'Exit at', [['goal', 'The goal price (one move)'], ['signal', "The indicator's target"], ['r', 'A fixed R']])}
  ${S.p.targetMode === 'r' ? num('p.targetR', 'Exit R', '0.5') : ''}${num('p.maxHold', 'Time exit after … candles (0 = none)', '1')}
</div></details>
<details class="fc-grp"><summary>Asset · ${esc(app.feed?.symbol ?? 'no feed')}</summary><div class="fc-grid">
  ${chk('auto', 'Fill from the chart\'s market')}${chk('liveSpread', `Live book spread${sp !== undefined ? ` (now ${px(sp)})` : ' (no book: the field below)'}`)}
  ${num('asset.contractSize', 'Contract size (units / lot)')}${num('asset.quoteToAccount', 'Quote → USD rate')}
  ${num('asset.lotStep', 'Lot step')}${num('asset.minQty', 'Minimum lot')}${num('asset.maxQty', 'Maximum lot (0 = none)')}
  ${num('asset.leverage', 'Leverage (×)', '1')}${num('asset.spread', 'Spread (price)')}${num('asset.slippage', 'Slippage / side (price)')}
  ${num('asset.commissionPerLot', 'Commission / lot round turn $')}${num('asset.commissionPct', 'Commission % / side')}
</div></details>
<details class="fc-grp"${S.mode === 'manual' ? ' open' : ''}><summary>Trade</summary><div class="fc-grid">
  ${sel('mode', 'Plan', [['signal', "The indicator's newest signal"], ['manual', 'My own entry / stop / exit']])}
  ${S.mode === 'manual' ? `${sel('manual.dir', 'Side', [[1, '▲ Buy'], [-1, '▼ Sell']])}${num('manual.entry', 'Entry')}${num('manual.stop', 'Stop')}${num('manual.target', 'Target (0 = none)')}<button data-act="last">Entry = last price</button>` : ''}
  ${chk('showOnChart', 'Show the plan on the main chart')}${chk('watch', 'Alert new opportunities (Signals & Trades)')}
</div></details>
<div class="fc-autobox">${autoHtml()}</div>`;
  };
  const autoHtml = () => {
    const b = broker();
    const live = app.live;
    const allowed = live.mode === 'live-auto' && live.armed && live.routesLive(SOURCE);
    const tr = autoTr;
    const liveHint =
      live.mode === 'live-auto' && live.armed
        ? `<button data-act="live-src" class="${allowed ? 'fc-danger' : ''}">${allowed ? '■ Stop LIVE orders for the flip' : '⚡ Allow the flip to place LIVE orders'}</button>`
        : `<div class="fc-note">Real orders on Deriv: Trade → Send orders to: <b>Deriv</b> (API token with the Trade scope) → ⚡ Go LIVE → <b>LIVE AUTO</b>, start on a <b>demo</b> account; then allow the flip here. Until then every order is PAPER.</div>`;
    return `<details class="fc-grp" open><summary>Auto-trade ${autoOn ? '● ON' : '○ off'}</summary><div class="fc-auto">
  <div class="fc-route ${b?.isLive ? 'fc-livebg' : ''}">Orders: <b>${esc(routeText())}</b></div>
  <label class="fc-chk"><input type="checkbox" data-act="auto"${autoOn ? ' checked' : ''}> Auto-trade new ${esc(FLIP_SOURCES.find(([v]) => v === S.source)?.[1] ?? '')} signals on ${esc(app.feed?.symbol ?? 'the chart')} with this plan</label>
  <label class="fc-chk"><input type="checkbox" data-act="compound"${S.compound ? ' checked' : ''}> Compound: size each trade from the running balance <b>${money(S.bal)}</b> (the stake / lots grow as it grows)</label>
  <button data-act="reset-bal">Reset the balance to ${money(S.p.start)}</button>
  ${liveHint}
  ${tr ? `<div class="fc-sub">Open: ${tr.plan.dir === 1 ? '▲ long' : '▼ short'} · legs ${tr.filled}/${tr.plan.legs.length} · stop ${px(tr.stop)} · exit ${px(tr.plan.exit)}${tr.closing ? ` · closing (${esc(tr.closing)})` : ''} <button data-act="flat">Flatten now</button></div>` : ''}
  ${autoLog.length ? `<div class="fc-log">${autoLog.map(esc).join('<br>')}</div>` : ''}
  <div class="fc-note">One trade at a time, on the newest closed candle's signal; adds at each leg price, stop trailed and enforced by the app (broker stops stay as the backstop), exit at the goal / target, time exit. Off at every app start and when the chart changes market. The live risk limits, daily-loss lock and kill switch (Ctrl+Shift+K) apply.</div>
</div></details>`;
  };

  const journeySvg = (j: FlipJourney, start: number, goal: number) => {
    if (!j.paths.length) return '';
    const W = 300, H = 110;
    const lo = Math.log(Math.max(1, start / 20)), hi = Math.log(goal * 3);
    const maxN = Math.max(2, ...j.paths.map((p) => p.length));
    const x = (k: number) => (k / (maxN - 1)) * (W - 6) + 3;
    const y = (v: number) => H - 4 - ((Math.log(Math.max(Math.exp(lo), v)) - lo) / (hi - lo)) * (H - 8);
    const lines = j.paths.map((p) => `<polyline fill="none" stroke="${p[p.length - 1] >= goal ? '#22c55e' : '#ef5350'}" stroke-opacity=".75" stroke-width="1.2" points="${p.map((v, k) => `${x(k).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}"/>`).join('');
    return `<svg class="fc-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line x1="0" x2="${W}" y1="${y(goal)}" y2="${y(goal)}" stroke="#f2b705" stroke-dasharray="4 3"/><text x="4" y="${y(goal) - 3}" fill="#f2b705" font-size="9">goal ${money(goal)}</text><line x1="0" x2="${W}" y1="${y(start)}" y2="${y(start)}" stroke="#8a8f9c" stroke-dasharray="2 3"/>${lines}</svg>`;
  };

  const outHtml = () => {
    const c = compute();
    const cur = current(c);
    if (!app.feed) return '<div class="fc-note">Start a feed: the calculator uses the chart\'s candles and market.</div>';
    if (!c) return '<div class="fc-note">Waiting for at least 30 closed candles…</div>';
    const parts: string[] = [];
    if (!cur) parts.push(`<div class="fc-note">${S.mode === 'manual' ? 'Set an entry and a stop.' : `No ${esc(FLIP_SOURCES.find(([v]) => v === S.source)?.[1] ?? '')} signal on these candles yet.`}</div>`);
    else {
      const pl = cur.plan;
      const side = cur.sig.dir === 1 ? '▲ BUY' : '▼ SELL';
      const status = cur.run ? (cur.run.how === 'open' ? `<b class="fc-live">LIVE · ${cur.ago} candle${cur.ago === 1 ? '' : 's'} ago</b>` : `ended: ${cur.run.how} (${money(cur.run.equity)})`) : '<b>manual</b>';
      parts.push(`<div class="fc-card"><div class="fc-h">${side} · ${esc(cur.sig.label)} · ${status}</div>
<div class="fc-kpis"><div><span>Entry</span><b>${px(pl.entry)}</b></div><div><span>Stop</span><b>${px(pl.stop)}</b></div><div><span>${pl.reachesGoal ? 'Goal price' : 'Exit'}</span><b>${px(pl.exit)}</b></div>
<div><span>${money(S.p.start)} →</span><b class="${pl.reachesGoal ? 'fc-up' : ''}">${money(pl.finalEquity)}</b></div><div><span>Move needed</span><b>${Number.isFinite(pl.moveR) ? `${pl.moveR.toFixed(1)}R · ${pl.movePct.toFixed(2)}%` : '—'}</b></div>
<div><span>Flips in a row</span><b>${Number.isFinite(pl.flipsNeeded) ? pl.flipsNeeded : '—'}</b></div></div>
<table class="fc-t"><tr><th>#</th><th>Price</th><th>Lots</th><th>Stop after</th><th>Margin</th><th>If stopped</th></tr>${pl.legs
        .map((L) => `<tr><td>${L.k === 0 ? 'Entry' : `Add ${L.k}`}</td><td>${px(L.price)}</td><td>${lots(L.lots)}${L.note ? ` <i title="${esc(L.note)}">⚠</i>` : ''}</td><td>${px(L.stopAfter)}</td><td>${money(L.margin)}</td><td class="${L.equityIfStopped < S.p.start ? 'fc-dn' : 'fc-up'}">${money(L.equityIfStopped)}</td></tr>`)
        .join('')}</table>
<div class="fc-sub">This trade uses <b>${money(pl.base)}</b> of ${money(S.p.start)} · reserve ${money(pl.reserve)} untouched · costs at the exit ${money(pl.costs)} · a reversal after an add gives back the stack down to the trailed stop${pl.warnings.length ? `<div class="fc-warn">${pl.warnings.map(esc).join('<br>')}</div>` : ''}</div></div>`);
    }
    // The record: the same plan on every past signal.
    const done = c.runs.filter((r) => r.run.how !== 'open' && r.plan.legs.length);
    const goalHits = done.filter((r) => r.run.equity >= S.p.goal - 1e-9).length;
    const wins = done.filter((r) => r.run.multiple > 1).length;
    const busts = done.filter((r) => r.run.multiple < 0.1).length;
    const avgM = done.length ? done.reduce((s, r) => s + r.run.multiple, 0) / done.length : 0;
    const j = c.journey;
    parts.push(`<div class="fc-card"><div class="fc-h">Record on this chart · ${done.length} past signal${done.length === 1 ? '' : 's'} replayed with this plan (costs in)</div>
<div class="fc-kpis"><div><span>Goal in one move</span><b>${done.length ? pct(goalHits / done.length) : '—'}</b></div><div><span>Grew the balance</span><b>${done.length ? pct(wins / done.length) : '—'}</b></div><div><span>Lost ≥ 90%</span><b class="fc-dn">${done.length ? pct(busts / done.length) : '—'}</b></div><div><span>Average ×</span><b>${done.length ? avgM.toFixed(2) : '—'}</b></div></div>
<div class="fc-h2">Journey (flips in a row, drawn from this record · ${j.paths.length ? '3,000 runs' : 'no record yet'})</div>
<div class="fc-kpis"><div><span>Reach ${money(S.p.goal)}</span><b class="fc-up">${pct(j.pGoal)}</b></div><div><span>Bust (below ${money(c.minBal)})</span><b class="fc-dn">${pct(j.pBust)}</b></div><div><span>Median flips</span><b>${j.medianFlips ?? '—'}</b></div></div>
${journeySvg(j, S.p.start, S.p.goal)}
<table class="fc-t"><tr><th>Signal</th><th>Side</th><th>Legs</th><th>Result</th><th>${money(S.p.start)} →</th></tr>${c.runs
      .slice(-8)
      .reverse()
      .map((r) => `<tr><td>${esc(r.s.label)} · ${new Date(c.bars[r.s.i].t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>${r.s.dir === 1 ? '▲' : '▼'}</td><td>${r.run.legsFilled}/${r.plan.legs.length}</td><td>${r.run.how}</td><td class="${r.run.multiple >= 1 ? 'fc-up' : 'fc-dn'}">${money(r.run.equity)}</td></tr>`)
      .join('')}</table></div>`);
    parts.push('<div class="fc-note">Planning only — nothing is traded. Stacking positions multiplies the gain AND the loss: one reversal after an add takes back most of the stack. The record above is this chart\'s history with costs; it is not a promise, and past studies of these indicators found no edge after costs.</div>');
    return parts.join('');
  };

  const lineSet = (): MiniLine[] => {
    const cur = current(calc);
    if (!cur || !cur.plan.legs.length) return [];
    const pl = cur.plan;
    const manual = S.mode === 'manual';
    return [
      { id: 'entry', price: pl.entry, color: '#f2b705', label: `Entry ${lots(pl.legs[0].lots)} lots`, drag: manual },
      { id: 'stop', price: pl.stop, color: '#ef5350', label: 'Stop', drag: manual },
      ...pl.legs.slice(1).map((L): MiniLine => ({ id: `add${L.k}`, price: L.price, color: '#60a5fa', label: `Add ${L.k} · ${lots(L.lots)}`, drag: false, dashed: true })),
      ...(pl.exit !== undefined ? [{ id: 'tp0', price: pl.exit, color: '#22c55e', label: `${pl.reachesGoal ? 'Goal' : 'Exit'} ${money(pl.finalEquity)}`, drag: manual }] : []),
    ];
  };

  const refresh = () => {
    for (const v of bodies.values()) {
      v.out.innerHTML = outHtml();
      v.mini.setLines(lineSet());
      const box = v.form.querySelector<HTMLElement>('.fc-autobox');
      if (box && !box.contains(document.activeElement)) box.innerHTML = autoHtml();
    }
  };
  const renderForm = () => {
    for (const v of bodies.values()) v.form.innerHTML = formHtml();
  };
  const changed = (form = true) => {
    save();
    calc = undefined;
    if (form) renderForm();
    refresh();
    app.dirty = true;
  };
  const onDrag = (id: string, price: number, done: boolean) => {
    if (S.mode !== 'manual') return;
    if (id === 'entry') S.manual.entry = price;
    else if (id === 'stop') S.manual.stop = price;
    else if (id === 'tp0') {
      S.manual.target = price;
      S.p.targetMode = 'signal';
    }
    changed(done);
  };
  const onEvent = (e: Event) => {
    const el = e.target as HTMLElement;
    const act = el.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'auto' && e.type === 'change') {
      autoOn = (el as HTMLInputElement).checked;
      if (autoOn) {
        // Only signals from now on: never the one already on the chart.
        const c = compute();
        const r = c?.runs[c.runs.length - 1];
        takenT = r && c ? c.bars[r.s.i].t : -Infinity;
        syncDerivLeverage();
        say('info', `auto-trade ON · ${routeText()} · waiting for the next signal`);
      } else say('info', `auto-trade OFF${autoTr ? ' (the open trade keeps being managed until it ends)' : ''}`);
      renderForm();
      return;
    }
    if (act === 'compound' && e.type === 'change') {
      S.compound = (el as HTMLInputElement).checked;
      save();
      renderForm();
      return;
    }
    if (e.type === 'click' && act === 'reset-bal') {
      S.bal = S.p.start;
      save();
      say('info', `balance reset to ${money(S.bal)}`);
      renderForm();
      return;
    }
    if (e.type === 'click' && act === 'live-src') {
      const on = !app.live.routesLive(SOURCE);
      app.live.setSource(SOURCE, on);
      say(on ? 'warn' : 'info', on ? `LIVE orders ALLOWED for the flip on ${app.live.account ?? ''}` : 'LIVE orders stopped for the flip (PAPER)');
      renderForm();
      return;
    }
    if (e.type === 'click' && act === 'flat') {
      broker()?.flatten('flip: flatten now');
      if (autoTr) autoTr.closing = 'flattened by hand';
      say('signal', 'FLATTEN (by hand)');
      renderForm();
      return;
    }
    if (e.type === 'click') {
      if (el.closest('[data-act="last"]')) {
        const lp = lastPrice();
        if (lp) {
          S.manual.entry = lp;
          if (!(S.manual.stop > 0)) S.manual.stop = lp * (1 - 0.005 * S.manual.dir);
          changed();
        }
      }
      return;
    }
    const k = el.dataset.k;
    if (!k) return;
    const inp = el as HTMLInputElement;
    const prev = get(k);
    let v: unknown = inp.type === 'checkbox' ? inp.checked : typeof prev === 'number' ? Number(inp.value) : inp.value;
    if (typeof v === 'number' && !Number.isFinite(v)) return;
    if (k === 'p.legs') v = Math.max(1, Math.min(20, Math.round(v as number)));
    set(k, v);
    if (k === 'auto' && v) syncAsset(true);
    if (k === 'mode' && v === 'manual' && !(S.manual.entry > 0)) {
      const cur = current(compute());
      const lp = lastPrice();
      if (cur) Object.assign(S.manual, { dir: cur.sig.dir, entry: cur.sig.entry, stop: cur.sig.stop, target: cur.sig.target ?? 0 });
      else if (lp) Object.assign(S.manual, { entry: lp, stop: lp * 0.995 });
    }
    // Hand-edited asset fields stop following the chart.
    if (k.startsWith('asset.')) S.auto = false;
    changed(inp.tagName === 'SELECT' || inp.type === 'checkbox');
  };

  if (!document.getElementById('fc-style')) {
    const st = document.createElement('style');
    st.id = 'fc-style';
    st.textContent = `.fc-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:340px}
.fc-top,.fc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:4px 10px}
.fc-win label{display:flex;flex-direction:column;gap:1px;color:var(--muted,#a8957d);font-size:11px}.fc-win input[type=number],.fc-win select{width:100%}
.fc-win .fc-chk{flex-direction:row;align-items:center;gap:5px;grid-column:span 2}
.fc-grp{border:1px solid var(--border,#2a2e39);border-radius:4px;padding:2px 8px}.fc-grp summary{cursor:pointer;font-weight:600;padding:4px 0;color:#f2b705}
.fc-card{border:1px solid var(--border,#2a2e39);border-radius:6px;padding:6px 8px;display:flex;flex-direction:column;gap:5px}
.fc-h{font-weight:700;color:#f2b705}.fc-h2{font-weight:600;color:#e6e6e6;margin-top:4px}.fc-live{color:#22c55e}
.fc-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(95px,1fr));gap:4px}.fc-kpis div{display:flex;flex-direction:column;background:rgba(255,255,255,.03);border-radius:4px;padding:3px 6px}
.fc-kpis span{font-size:10px;color:var(--muted,#a8957d)}.fc-kpis b{font-size:13px}
.fc-up{color:#22c55e}.fc-dn{color:#ef5350}.fc-t{width:100%;border-collapse:collapse;font-size:11px}.fc-t th,.fc-t td{padding:2px 4px;text-align:right;border-bottom:1px solid rgba(255,255,255,.05)}.fc-t th:first-child,.fc-t td:first-child{text-align:left}
.fc-sub{font-size:11px;color:var(--muted,#a8957d)}.fc-warn{color:#f59e0b;margin-top:3px}.fc-note{font-size:11px;color:var(--muted,#a8957d);line-height:1.35}
.fc-svg{width:100%;height:110px;background:rgba(255,255,255,.02);border-radius:4px}
.fc-auto{display:flex;flex-direction:column;gap:5px;padding-bottom:6px}.fc-route{padding:3px 6px;border-radius:4px;background:rgba(255,255,255,.04)}
.fc-livebg{background:#3a1010;border:1px solid #ef5350}.fc-danger{background:#b71c1c;color:#fff;border-color:#ff5252}
.fc-log{font:11px ui-monospace,Consolas,monospace;color:#cfc4b4;max-height:90px;overflow:auto}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'flip-calc',
        title: '🎯 Flip calculator',
        build: (body: HTMLElement) => {
          syncAsset();
          const win = document.createElement('div');
          win.className = 'fc-win';
          const form = document.createElement('div');
          form.className = 'fc-form';
          const mini = createCalcMiniChart({ app, storeKey: 'trademax.flipCalc.mini', onDrag, tick: () => app.grid?.rowSize ?? 0.01 });
          const out = document.createElement('div');
          out.className = 'fc-out';
          win.append(form, mini.el, out);
          body.append(win);
          bodies.set(body, { form, out, mini });
          open = true;
          form.innerHTML = formHtml();
          refresh();
          body.addEventListener('change', onEvent);
          body.addEventListener('click', onEvent);
          return () => {
            bodies.delete(body);
            open = bodies.size > 0;
            mini.destroy();
            body.removeEventListener('change', onEvent);
            body.removeEventListener('click', onEvent);
            app.dirty = true;
          };
        },
      },
    }),
  );

  // Results follow the market (every 2 s while open); the watch runs on every new closed candle.
  setInterval(() => {
    const before = instKey;
    syncAsset();
    if (instKey !== before) renderForm();
    const c = open || S.watch ? compute() : undefined;
    if (c) watch(c);
    if (open) refresh();
  }, 2000);

  // ── Ribbon: Indicators & Strategies → FLIP ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="flipCalcBtn" title="Flip calculator: plan a small balance → goal in one move by stacking positions on MSNR (or DRT, CDX, CRT, NY 9AM FVG) signals — sizes, stops, goal price, the record and the odds on this chart"><span>🎯</span>Flip calculator</button></div>' +
      '<div class="rcap">FLIP</div>';
    pane.append(group);
    group.querySelector('#flipCalcBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'flip-calc' } })));
  }
  // The planned trade draws only while the window is open with "Show the plan on the main chart" ticked.
  registerChartLayer('flip-calc', {
    label: 'Flip calculator plan',
    isOn: () => S.showOnChart && open,
    off: () => {
      S.showOnChart = false;
      changed();
    },
  });
}
