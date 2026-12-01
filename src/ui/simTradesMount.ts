/**
 * 🎯 Sim trades ribbon tab — quick-scalp SIMULATOR (paper only; nothing is ever sent to a broker).
 *
 * Set a $ stop loss and a $ target profit; the tab auto-detects the chart's asset (FX lots, futures, perps, CFDs,
 * stocks, synthetics), turns the $ amounts into exact stop / target prices rounded to the tick, and "Buy sim" /
 * "Sell sim" (or B / S while the tab is shown) opens a simulated trade at the current price that closes the moment
 * the target or the stop is touched. Esc flattens every sim. Entry / SL / TP lines are drawn on the chart.
 *
 *  - Sizing toggle: Lots (FX / CFD lots) | Perp / Prop futures (contracts × point value, or a quantity with leverage).
 *  - Pre-trade readout: stop / target prices, distance in ticks / pips / points, $ per tick, R:R, notional, margin at
 *    the venue leverage, break-even after fees, liquidation estimate (perps).
 *  - Prop guard: account size, daily loss limit, max drawdown → warns, and blocks an entry whose stop-out breaks them.
 *  - Blotter (open + closed), session stats, CSV of closed sims. Persisted in localStorage (SIM_KEY).
 *
 * Math: src/exec/simTrades.ts. Usage (main.ts): lazyMounts.push(import('./ui/simTradesMount').then((m) => m.mountSimTrades({ app, chart })));
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import type { FootprintBar } from '../core/types';
import type { InstrumentKind } from '../exec/tradeCalc';
import { closeSim, defaultSimMode, SIM_KEY, simCsv, simExcursions, SimGuardCfg, simGuard, SimMode, simOnPrice, simPlan, SimPlan, simPnlAt, SimSide, simSizeForRisk, SimSpec, simSpecFor, simStats, SimTrade } from '../exec/simTrades';
import { instrumentKindFor } from './tradeCalcMount';
import { cachedSymbol, symbolLimits } from '../feeds/symbols';
import { registerChartLayer } from './chartLayers';

type KindSel = 'auto' | InstrumentKind;
interface Settings {
  kindSel: KindSel;
  modeSel: 'auto' | SimMode;
  sizeLots: number;
  sizePerp: number;
  slUsd: number;
  tpUsd: number;
  feePerSide: number;
  slipTicks: number;
  levOv: number | null;
  /** Point value / tick overrides per symbol. */
  ov: Record<string, { pv?: number; tick?: number }>;
  invDist: number;
  guard: SimGuardCfg;
  lines: boolean;
}
interface Store {
  settings: Settings;
  trades: SimTrade[];
}
const DEFAULTS: Settings = {
  kindSel: 'auto',
  modeSel: 'auto',
  sizeLots: 1,
  sizePerp: 1,
  slUsd: 50,
  tpUsd: 25,
  feePerSide: 0,
  slipTicks: 0,
  levOv: null,
  ov: {},
  invDist: 0,
  guard: { account: 0, dailyLimit: 0, maxDD: 0 },
  lines: true,
};
const KINDS: Array<[KindSel, string]> = [
  ['auto', 'Auto (chart)'],
  ['forex', 'Forex'],
  ['cfd', 'Metals / index CFD'],
  ['futures', 'Futures'],
  ['crypto-perp', 'Crypto perp'],
  ['crypto-spot', 'Crypto spot'],
  ['stock', 'Stock'],
  ['synthetic', 'Synthetic'],
  ['custom', 'Custom'],
];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (v: number, d = 2) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}` : '—');
const sgn = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${usd(v)}` : '—');
const decOf = (tick: number) => (tick > 0 ? Math.min(10, Math.max(0, Math.ceil(-Math.log10(tick) - 1e-9))) : 5);
const pxf = (v: number | undefined, tick: number) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(decOf(tick)));
const n = (v: number, d = 2) => (Number.isFinite(v) ? v.toLocaleString('en-US', { maximumFractionDigits: d }) : '—');
const dur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};
const num = (v: string, d: number) => {
  const x = Number(v);
  return v.trim() !== '' && Number.isFinite(x) ? x : d;
};

export function mountSimTrades(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;

  // ── Store ──
  const load = (): Store => {
    try {
      const v = JSON.parse(localStorage.getItem(SIM_KEY) ?? '{}') as Partial<Store>;
      const st = { ...DEFAULTS, ...(v.settings ?? {}) } as Settings;
      st.guard = { ...DEFAULTS.guard, ...(st.guard ?? {}) };
      st.ov = st.ov && typeof st.ov === 'object' ? st.ov : {};
      const trades = Array.isArray(v.trades) ? v.trades.filter((t) => t && Number.isFinite(t.entry) && t.size > 0) : [];
      return { settings: st, trades };
    } catch {
      return { settings: { ...DEFAULTS, guard: { ...DEFAULTS.guard }, ov: {} }, trades: [] };
    }
  };
  let store = load();
  let S = store.settings;
  const save = () => {
    try {
      // Keep the book bounded: every open sim + the last 1,000 closed ones.
      const open = store.trades.filter((t) => t.closedAt === undefined);
      const closed = store.trades.filter((t) => t.closedAt !== undefined).slice(-1000);
      store.trades = [...closed, ...open].sort((a, b) => a.openedAt - b.openedAt);
      localStorage.setItem(SIM_KEY, JSON.stringify(store));
    } catch {
      /* storage unavailable */
    }
  };
  // The web build syncs localStorage from the server: re-read when our key changes there.
  window.addEventListener('trademax:state', (e) => {
    const keys = (e as CustomEvent<{ keys?: string[] }>).detail?.keys ?? [];
    if (!keys.includes(SIM_KEY)) return;
    store = load();
    S = store.settings;
    render(true);
  });

  // ── Chart context ──
  const symbol = () => app.feed?.symbol ?? (document.getElementById('symbol') as HTMLInputElement | null)?.value ?? '';
  const feedKind = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? '';
  const venue = () => {
    const sel = document.getElementById('feed') as HTMLSelectElement | null;
    const o = sel?.selectedOptions?.[0];
    return (o?.textContent ?? feedKind()).trim() || '—';
  };
  const bars = (): FootprintBar[] => (app.fp?.bars ?? []) as FootprintBar[];
  const lastPx = new Map<string, number>();
  const price = (): number | undefined => {
    const p = app.lastTrade?.price ?? bars()[bars().length - 1]?.close;
    return p !== undefined && p > 0 ? p : undefined;
  };

  interface Ctx {
    sym: string;
    kind: InstrumentKind;
    detected: InstrumentKind;
    mode: SimMode;
    spec: SimSpec;
    price?: number;
    size: number;
    buy: SimPlan;
    sell: SimPlan;
  }
  const context = (): Ctx => {
    const sym = symbol();
    const fk = feedKind();
    const detected = instrumentKindFor(fk, sym);
    const kind = S.kindSel === 'auto' ? detected : S.kindSel;
    const mode = S.modeSel === 'auto' ? defaultSimMode(kind) : S.modeSel;
    const p = price();
    const lim = symbolLimits(sym, fk);
    const ov = S.ov[sym] ?? {};
    const spec = simSpecFor(kind, sym, p ?? 0, mode, { rowSize: app.grid?.rowSize ?? 0, venueTick: cachedSymbol(fk, sym)?.pip, venueLeverage: lim.maxLeverage, venueMmPct: lim.mmPct }, { pv: ov.pv, tick: ov.tick, leverage: S.levOv ?? undefined });
    const size = mode === 'lots' ? S.sizeLots : S.sizePerp;
    const slip = Math.max(0, S.slipTicks) * spec.tick;
    const plan = (side: SimSide) => simPlan({ side, entry: p === undefined ? NaN : p + (side === 'long' ? slip : -slip), size, slUsd: S.slUsd, tpUsd: S.tpUsd, spec, feePerSide: S.feePerSide, slippageTicks: S.slipTicks });
    return { sym, kind, detected, mode, spec, price: p, size, buy: plan('long'), sell: plan('short') };
  };

  // ── Actions ──
  let flash = '';
  let flashT = 0;
  const say = (msg: string) => {
    flash = msg;
    flashT = Date.now();
    render();
  };
  const open = (side: SimSide) => {
    const c = context();
    const pl = side === 'long' ? c.buy : c.sell;
    if (!pl.ok) return say(`⚠ ${pl.error ?? 'Cannot size this trade.'}`);
    const g = simGuard(S.guard, store.trades, pl.lossAtStop);
    if (g.block) return say(`⛔ ${g.message}`);
    const t: SimTrade = {
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      symbol: c.sym,
      feed: feedKind(),
      badge: c.spec.badge,
      unit: c.spec.unit,
      side,
      size: c.size,
      entry: pl.entry,
      stop: pl.stop,
      target: pl.target,
      pv: c.spec.pv,
      tick: c.spec.tick,
      fees: pl.fees,
      slipTicks: Math.max(0, S.slipTicks),
      risk: pl.lossAtStop,
      openedAt: Date.now(),
      best: pl.entry,
      worst: pl.entry,
    };
    store.trades.push(t);
    save();
    app.dirty = true;
    say(`SIM ${side === 'long' ? 'BUY' : 'SELL'} ${n(c.size, 4)} ${c.spec.unit} ${c.sym} @ ${pxf(pl.entry, c.spec.tick)} · SL ${pxf(pl.stop, c.spec.tick)} · TP ${pxf(pl.target, c.spec.tick)}`);
  };
  const exitPx = (t: SimTrade): number | undefined => {
    const p = t.symbol === symbol() ? price() : lastPx.get(t.symbol);
    if (p === undefined) return undefined;
    const slip = t.slipTicks * t.tick;
    return t.side === 'long' ? p - slip : p + slip;
  };
  const closeOne = (t: SimTrade) => {
    const p = exitPx(t);
    if (p === undefined) return false;
    closeSim(t, p, Date.now(), 'manual');
    return true;
  };
  const flatten = () => {
    const openT = store.trades.filter((t) => t.closedAt === undefined);
    if (!openT.length) return say('No open sims.');
    let done = 0;
    for (const t of openT) if (closeOne(t)) done++;
    save();
    app.dirty = true;
    say(`Flattened ${done} sim${done === 1 ? '' : 's'}${done < openT.length ? ` (${openT.length - done} without a price — switch to their symbol)` : ''}.`);
  };
  const onClosed = (closed: SimTrade[]) => {
    if (!closed.length) return;
    save();
    app.dirty = true;
    const t = closed[closed.length - 1];
    say(`${t.reason === 'TP' ? '✅ TP' : '🛑 SL'} ${t.symbol} ${t.side === 'long' ? 'BUY' : 'SELL'} ${sgn(t.pnl ?? 0)} (${(t.r ?? 0).toFixed(2)}R) in ${dur((t.closedAt ?? 0) - t.openedAt)}`);
  };

  // Live prints close sims at TP / SL (history replays are ignored).
  app.tradeTaps.add((t, replay) => {
    if (replay) return;
    const sym = symbol();
    lastPx.set(sym, t.price);
    if (!store.trades.some((x) => x.closedAt === undefined && x.symbol === sym)) return;
    // Wall-clock time (replayed / delayed feeds stamp prints in the past).
    onClosed(simOnPrice(store.trades, sym, t.price, t.price, Date.now()));
  });

  // ── Render ──
  const ribbonEls: HTMLElement[] = [];
  const bodies = new Set<HTMLElement>();
  const roots = () => [...ribbonEls, ...bodies];

  const unitLabel = (c: Ctx) => (c.spec.kind === 'futures' && c.mode === 'lots' ? 'lots (= contracts)' : c.spec.unit);
  const distTxt = (c: Ctx, pl: SimPlan, which: 'stop' | 'target') => {
    const d = which === 'stop' ? pl.stopDist : pl.targetDist;
    const ticks = which === 'stop' ? pl.stopTicks : pl.targetTicks;
    const pips = which === 'stop' ? pl.stopPips : pl.targetPips;
    return `${ticks} ticks${c.kind === 'forex' ? ` · ${n(pips, 1)} pips` : ''} · ${n(d, decOf(c.spec.tick))} pts`;
  };

  const ribbonReadout = (c: Ctx) => {
    const t = c.spec.tick;
    const b = c.buy;
    const s = c.sell;
    if (!b.ok) return `<div class="smt-l smt-warn">${esc(b.error ?? '')}</div>`;
    return `<div class="smt-l"><span class="smt-g">BUY </span> SL <b class="smt-r">${pxf(b.stop, t)}</b> TP <b class="smt-g">${pxf(b.target, t)}</b></div>
      <div class="smt-l"><span class="smt-r">SELL</span> SL <b class="smt-r">${pxf(s.stop, t)}</b> TP <b class="smt-g">${pxf(s.target, t)}</b></div>
      <div class="smt-l smt-mut">${b.stopTicks}/${b.targetTicks} ticks · ${usd(b.perTick)}/tick · R:R ${n(b.rr, 2)} · −${usd(b.lossAtStop)} / +${usd(b.profitAtTarget)}</div>`;
  };

  const ticketHtml = (c: Ctx) => {
    const t = c.spec.tick;
    const b = c.buy;
    const s = c.sell;
    const row = (k: string, v: string, cls = '') => `<tr><td>${k}</td><td class="${cls}">${v}</td></tr>`;
    if (!b.ok) return `<div class="smt-warnbox">⚠ ${esc(b.error ?? '')}</div>`;
    return `<table class="smt-t smt-tk">
      <tr><th></th><th class="smt-g">BUY</th><th class="smt-r">SELL</th></tr>
      <tr><td>Entry (fill)</td><td>${pxf(b.entry, t)}</td><td>${pxf(s.entry, t)}</td></tr>
      <tr><td>Stop</td><td class="smt-r">${pxf(b.stop, t)}</td><td class="smt-r">${pxf(s.stop, t)}</td></tr>
      <tr><td>Target</td><td class="smt-g">${pxf(b.target, t)}</td><td class="smt-g">${pxf(s.target, t)}</td></tr>
      <tr><td>Break-even (fees)</td><td>${pxf(b.breakeven, t)}</td><td>${pxf(s.breakeven, t)}</td></tr>
      ${b.liquidation !== undefined ? `<tr><td>Liquidation ≈</td><td>${pxf(b.liquidation, t)}</td><td>${pxf(s.liquidation, t)}</td></tr>` : ''}
    </table>
    <table class="smt-t">
      ${row('Stop distance', distTxt(c, b, 'stop'))}
      ${row('Target distance', distTxt(c, b, 'target'))}
      ${row('Loss at SL', `−${usd(b.lossAtStop)}`, 'smt-r')}
      ${row('Profit at TP', `+${usd(b.profitAtTarget)}`, 'smt-g')}
      ${row('R:R', n(b.rr, 2))}
      ${row('$ per tick', `${usd(b.perTick)} (${n(c.size, 4)} ${esc(c.spec.unit)})`)}
      ${row('Fees (round turn)', `${usd(b.fees)}${b.stopSlip ? ` · stop slippage ${usd(b.stopSlip)}` : ''}`)}
      ${row('Notional', usd(b.notional))}
      ${row('Margin used', c.kind === 'futures' && c.mode === 'perp' ? `${usd(b.margin)} at ${n(c.spec.leverage, 0)}× (prop: firm margin)` : `${usd(b.margin)} at ${n(c.spec.leverage, 0)}×`)}
      ${row('Point value', `${usd(c.spec.pv, c.spec.pv < 1 ? 4 : 2)} per 1.0 / ${esc(c.spec.unit === 'qty' ? 'unit' : c.spec.unit.replace(/s$/, ''))} · ${esc(c.spec.source)}`)}
    </table>`;
  };

  const guardHtml = (c: Ctx) => {
    const g = simGuard(S.guard, store.trades, c.buy.ok ? c.buy.lossAtStop : 0);
    if (!g.on) return '<div class="smt-mut">Prop guard off — set an account size and a daily loss limit or max drawdown.</div>';
    const fin = (v: number) => (Number.isFinite(v) ? usd(v) : '—');
    return `<div class="smt-guard ${g.block ? 'smt-blk' : g.warn ? 'smt-wrn' : 'smt-okb'}">
      <div class="smt-grid4"><span>Balance</span><b>${usd(g.balance)}</b><span>Today</span><b class="${g.todayPnl >= 0 ? 'smt-g' : 'smt-r'}">${sgn(g.todayPnl)}</b>
      <span>Room today</span><b>${fin(g.roomToday)}</b><span>Room to floor</span><b>${fin(g.roomDD)}</b>
      <span>Open risk</span><b>${usd(g.openRisk)}</b><span>Floor</span><b>${Number.isFinite(g.floor) ? usd(g.floor) : '—'}</b></div>
      ${g.message ? `<div>${esc(g.message)}</div>` : '<div class="smt-g">Within the rules.</div>'}</div>`;
  };

  const statsHtml = () => {
    const day = new Date().toDateString();
    const closed = store.trades.filter((t) => t.closedAt !== undefined);
    const today = simStats(closed.filter((t) => new Date(t.closedAt!).toDateString() === day));
    const all = simStats(closed);
    const pf = (x: number) => (x === Infinity ? '∞' : n(x, 2));
    const cell = (k: string, v: string, cls = '') => `<div><span>${k}</span><b class="${cls}">${v}</b></div>`;
    return `${cell('Trades', String(today.trades))}${cell('Win rate', today.trades ? `${Math.round(today.winRate * 100)}%` : '—')}${cell('Expectancy', today.trades ? `${today.expectancyR >= 0 ? '+' : ''}${n(today.expectancyR, 2)}R` : '—', today.expectancyR >= 0 ? 'smt-g' : 'smt-r')}${cell('Net', sgn(today.net), today.net >= 0 ? 'smt-g' : 'smt-r')}${cell('Profit factor', today.trades ? pf(today.profitFactor) : '—')}${cell('Avg hold', today.trades ? dur(today.avgHoldMs) : '—')}${cell('All time', `${all.trades} · ${sgn(all.net)}`, all.net >= 0 ? 'smt-g' : 'smt-r')}`;
  };

  const openHtml = () => {
    const openT = store.trades.filter((t) => t.closedAt === undefined);
    if (!openT.length) return '<div class="smt-mut">No open sims. Buy sim / Sell sim (or B / S) opens one at the current price.</div>';
    const now = Date.now();
    return `<table class="smt-t smt-bl"><tr><th>Symbol</th><th>Side</th><th>Size</th><th>Entry</th><th>SL</th><th>TP</th><th>Last</th><th>uP&amp;L</th><th>R</th><th>MAE / MFE</th><th>Time</th><th></th></tr>${openT
      .map((t) => {
        const p = t.symbol === symbol() ? price() : lastPx.get(t.symbol);
        const u = p !== undefined ? simPnlAt(t, p) : NaN;
        const { mfe, mae } = simExcursions(t);
        return `<tr><td>${esc(t.symbol)} <span class="smt-badge sm">${esc(t.badge)}</span></td><td class="${t.side === 'long' ? 'smt-g' : 'smt-r'}">${t.side === 'long' ? 'BUY' : 'SELL'}</td><td>${n(t.size, 4)} ${esc(t.unit)}</td><td>${pxf(t.entry, t.tick)}</td><td class="smt-r">${pxf(t.stop, t.tick)}</td><td class="smt-g">${pxf(t.target, t.tick)}</td><td>${pxf(p, t.tick)}</td><td class="${u >= 0 ? 'smt-g' : 'smt-r'}">${sgn(u)}</td><td>${Number.isFinite(u) && t.risk > 0 ? n(u / t.risk, 2) : '—'}</td><td><span class="smt-r">${usd(mae)}</span> / <span class="smt-g">${usd(mfe)}</span></td><td>${dur(now - t.openedAt)}</td><td><button data-a="close" data-id="${t.id}"${p === undefined ? ' disabled title="No price for this symbol — switch the chart to it"' : ''}>Close</button></td></tr>`;
      })
      .join('')}</table>`;
  };

  const closedHtml = () => {
    const closed = store.trades.filter((t) => t.closedAt !== undefined).slice(-60).reverse();
    if (!closed.length) return '<div class="smt-mut">No closed sims yet.</div>';
    return `<table class="smt-t smt-bl"><tr><th>Closed</th><th>Symbol</th><th>Side</th><th>Size</th><th>Entry</th><th>Exit</th><th>Reason</th><th>P&amp;L</th><th>R</th><th>MAE / MFE</th><th>Hold</th></tr>${closed
      .map((t) => {
        const { mfe, mae } = simExcursions(t);
        const pnl = t.pnl ?? 0;
        return `<tr><td>${new Date(t.closedAt!).toLocaleTimeString()}</td><td>${esc(t.symbol)}</td><td class="${t.side === 'long' ? 'smt-g' : 'smt-r'}">${t.side === 'long' ? 'BUY' : 'SELL'}</td><td>${n(t.size, 4)}</td><td>${pxf(t.entry, t.tick)}</td><td>${pxf(t.exit, t.tick)}</td><td><span class="smt-rsn smt-${t.reason}">${t.reason}</span></td><td class="${pnl >= 0 ? 'smt-g' : 'smt-r'}">${sgn(pnl)}</td><td>${n(t.r ?? 0, 2)}</td><td><span class="smt-r">${usd(mae)}</span> / <span class="smt-g">${usd(mfe)}</span></td><td>${dur(t.closedAt! - t.openedAt)}</td></tr>`;
      })
      .join('')}</table>`;
  };

  const sessHtml = () => {
    const openT = store.trades.filter((t) => t.closedAt === undefined);
    const sym = symbol();
    const p = price();
    const u = p === undefined ? 0 : openT.filter((t) => t.symbol === sym).reduce((a, t) => a + simPnlAt(t, p), 0);
    const day = new Date().toDateString();
    const st = simStats(store.trades.filter((t) => t.closedAt !== undefined && new Date(t.closedAt).toDateString() === day));
    const fl = flash && Date.now() - flashT < 15_000 ? `<div class="smt-l smt-flash">${esc(flash)}</div>` : '';
    return `<div class="smt-l">Open <b>${openT.length}</b> · uP&amp;L <b class="${u >= 0 ? 'smt-g' : 'smt-r'}">${sgn(u)}</b></div><div class="smt-l">Today <b>${st.trades}</b> · ${st.trades ? `${Math.round(st.winRate * 100)}% win · ` : ''}<b class="${st.net >= 0 ? 'smt-g' : 'smt-r'}">${sgn(st.net)}</b></div>${fl}`;
  };

  const set = (root: HTMLElement, key: string, html: string) => {
    for (const el of Array.from(root.querySelectorAll<HTMLElement>(`[data-o="${key}"]`))) if (el.innerHTML !== html) el.innerHTML = html;
  };
  const inputVal = (k: string, c: Ctx): string => {
    const ov = S.ov[c.sym] ?? {};
    switch (k) {
      case 'size':
        return String(c.size);
      case 'levOv':
        return S.levOv === null ? '' : String(S.levOv);
      case 'pvOv':
        return ov.pv === undefined ? '' : String(ov.pv);
      case 'tickOv':
        return ov.tick === undefined ? '' : String(ov.tick);
      case 'g.account':
      case 'g.dailyLimit':
      case 'g.maxDD':
        return String(S.guard[k.slice(2) as keyof SimGuardCfg] || '');
      default:
        return String((S as unknown as Record<string, unknown>)[k] ?? '');
    }
  };

  const render = (forceInputs = false) => {
    if (!roots().length) return;
    const c = context();
    const active = document.activeElement;
    const blk = simGuard(S.guard, store.trades, c.buy.ok ? c.buy.lossAtStop : 0).block;
    for (const r of roots()) {
      set(r, 'sym', esc(c.sym || '—'));
      set(r, 'badge', esc(c.spec.badge));
      set(r, 'venue', `${esc(venue())}${S.kindSel === 'auto' ? '' : ` · detected ${esc(c.detected)}`}`);
      set(r, 'price', c.price === undefined ? 'no price' : pxf(c.price, c.spec.tick));
      set(r, 'unit', esc(unitLabel(c)));
      set(r, 'ro', ribbonReadout(c));
      set(r, 'sess', sessHtml());
      set(r, 'warn', c.spec.warning ? `⚠ ${esc(c.spec.warning)}` : '');
      for (const el of Array.from(r.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-k]'))) {
        if (el === active && !forceInputs) continue;
        const k = el.dataset.k!;
        if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = !!(S as unknown as Record<string, unknown>)[k];
        else {
          const v = inputVal(k, c);
          if (el.value !== v) el.value = v;
        }
        if (k === 'pvOv') (el as HTMLInputElement).placeholder = `auto ${n(c.spec.pv, 6)}`;
        if (k === 'tickOv') (el as HTMLInputElement).placeholder = `auto ${c.spec.tick}`;
        if (k === 'levOv') (el as HTMLInputElement).placeholder = `venue ${c.spec.leverage}×`;
      }
      for (const b of Array.from(r.querySelectorAll<HTMLElement>('[data-a="mode"]'))) b.classList.toggle('on', b.dataset.v === c.mode);
      for (const b of Array.from(r.querySelectorAll<HTMLButtonElement>('[data-a="buy"],[data-a="sell"]'))) {
        b.disabled = !c.buy.ok || blk;
        b.title = blk ? 'Blocked by the prop guard' : !c.buy.ok ? (c.buy.error ?? '') : `${b.dataset.a === 'buy' ? 'Buy' : 'Sell'} sim at market (${b.dataset.a === 'buy' ? 'B' : 'S'}) — simulation only`;
      }
      if (!r.classList.contains('smt-win')) continue;
      set(r, 'ticket', ticketHtml(c));
      set(r, 'guard', guardHtml(c));
      set(r, 'stats', statsHtml());
      set(r, 'open', openHtml());
      set(r, 'closed', closedHtml());
      set(r, 'inv', (() => {
        const sz = simSizeForRisk(S.slUsd, S.invDist, c.spec.pv, c.spec.step, S.feePerSide);
        return S.invDist > 0 ? `→ <b>${n(sz, 4)}</b> ${esc(c.spec.unit)}` : '';
      })());
    }
  };

  // ── Input / click handling (shared by the ribbon and the window) ──
  const onInput = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.k;
    if (!k) return;
    const v = el.value;
    const c = context();
    if (k === 'kindSel') {
      S.kindSel = v as KindSel;
      S.modeSel = 'auto';
    } else if (k === 'size') {
      const x = Math.max(0, num(v, 0));
      if (c.mode === 'lots') S.sizeLots = x;
      else S.sizePerp = x;
    } else if (k === 'levOv') S.levOv = v.trim() === '' ? null : Math.max(1, num(v, 1));
    else if (k === 'pvOv' || k === 'tickOv') {
      const cur = { ...(S.ov[c.sym] ?? {}) };
      const x = num(v, NaN);
      const f = k === 'pvOv' ? 'pv' : 'tick';
      if (Number.isFinite(x) && x > 0) cur[f] = x;
      else delete cur[f];
      S.ov = { ...S.ov, [c.sym]: cur };
    } else if (k.startsWith('g.')) (S.guard as unknown as Record<string, number>)[k.slice(2)] = Math.max(0, num(v, 0));
    else if (k === 'lines') {
      S.lines = (el as HTMLInputElement).checked;
      app.dirty = true;
    } else if (k in S) (S as unknown as Record<string, number>)[k] = Math.max(0, num(v, 0));
    save();
    render();
  };
  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-a]');
    const a = b?.dataset.a;
    if (!a || (b as HTMLButtonElement).disabled) return;
    if (a === 'buy') open('long');
    else if (a === 'sell') open('short');
    else if (a === 'flat') flatten();
    else if (a === 'win') openWin();
    else if (a === 'mode') {
      S.modeSel = b!.dataset.v === 'lots' ? 'lots' : 'perp';
      save();
      render(true);
    } else if (a === 'close') {
      const t = store.trades.find((x) => x.id === b!.dataset.id && x.closedAt === undefined);
      if (t && closeOne(t)) {
        save();
        app.dirty = true;
        say(`Closed ${t.symbol} ${t.side === 'long' ? 'BUY' : 'SELL'} ${sgn(t.pnl ?? 0)} (${(t.r ?? 0).toFixed(2)}R)`);
      }
    } else if (a === 'invApply') {
      const c = context();
      const sz = simSizeForRisk(S.slUsd, S.invDist, c.spec.pv, c.spec.step, S.feePerSide);
      if (sz > 0) {
        if (c.mode === 'lots') S.sizeLots = sz;
        else S.sizePerp = sz;
        save();
        render(true);
      }
    } else if (a === 'csv') {
      const csv = simCsv(store.trades);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      link.download = `sim-trades-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    } else if (a === 'clear') {
      const nClosed = store.trades.filter((t) => t.closedAt !== undefined).length;
      if (!nClosed || !confirm(`Delete the ${nClosed} closed sim trades? Open sims are kept.`)) return;
      store.trades = store.trades.filter((t) => t.closedAt === undefined);
      save();
      render();
    }
  };
  const wire = (el: HTMLElement) => {
    el.addEventListener('input', onInput);
    el.addEventListener('change', onInput);
    el.addEventListener('click', onClick);
  };

  // ── Styles ──
  if (!document.getElementById('sim-trades-style')) {
    const st = document.createElement('style');
    st.id = 'sim-trades-style';
    st.textContent = `
.smt-num,.smt-ro,.smt-t td,.smt-stats b,.smt-grid4 b,.smt-win input{font-variant-numeric:tabular-nums;font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace}
.smt-ro{font-size:11px;line-height:15px;white-space:nowrap;min-width:250px}
.smt-l{white-space:nowrap}
.smt-mut{color:var(--muted,#a8957d);font-size:11px}
.smt-g{color:#2fbf7f}.smt-r{color:#ff4d5e}.smt-warn{color:#f2b705}
.smt-flash{color:var(--accent,#f2b705);max-width:320px;overflow:hidden;text-overflow:ellipsis}
.smt-badge{display:inline-block;padding:1px 6px;border-radius:3px;border:1px solid var(--accent,#f2b705);color:var(--accent,#f2b705);font-size:10px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;vertical-align:middle}
.smt-badge.sm{font-size:9px;padding:0 4px}
.smt-mk{display:flex;gap:6px;align-items:center;white-space:nowrap}
.smt-seg{display:inline-flex;border:1px solid var(--border,#3a2a20);border-radius:4px;overflow:hidden}
.smt-seg button{border:0;border-radius:0;background:transparent;color:inherit;padding:3px 8px;font-size:11px;cursor:pointer;white-space:nowrap}
.smt-seg button.on{background:var(--accent,#f2b705);color:#1a1000;font-weight:700}
.smt-in{display:flex;align-items:center;gap:4px;font-size:11px;white-space:nowrap;color:var(--muted,#a8957d)}
.smt-in input{width:72px}
.smt-win{display:flex;flex-direction:column;gap:8px;font-size:12px;min-width:0}
.smt-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:13px}
.smt-cols{display:flex;gap:14px;flex-wrap:wrap}
.smt-form{flex:1 1 230px;display:flex;flex-direction:column;gap:4px;min-width:0}
.smt-out{flex:1 1 320px;display:flex;flex-direction:column;gap:6px;min-width:0}
.smt-f{display:flex;justify-content:space-between;align-items:center;gap:6px}
.smt-f>span{color:var(--muted,#a8957d)}
.smt-f input,.smt-f select{width:110px}
.smt-h{color:var(--accent,#f2b705);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.4px;margin-top:4px;display:flex;gap:8px;align-items:center}
.smt-t{width:100%;border-collapse:collapse}
.smt-t td,.smt-t th{border-bottom:1px solid #2c1d14;padding:2px 6px;text-align:right;white-space:nowrap}
.smt-t td:first-child,.smt-t th:first-child{text-align:left}
.smt-t th{color:var(--muted,#a8957d);font-weight:500;font-size:11px}
.smt-tk td,.smt-tk th{font-size:13px}
.smt-bl{font-size:11px}
.smt-bl button{padding:1px 8px;font-size:11px}
.smt-act{display:flex;gap:6px;flex-wrap:wrap}
.smt-act button{flex:1;padding:8px;font-weight:700;border-radius:4px;border:1px solid var(--border,#3a2a20);cursor:pointer;color:#fff}
.smt-act .smt-b{background:#1b5e20;border-color:#26a69a}.smt-act .smt-s{background:#7f1d1d;border-color:#ef5350}.smt-act .smt-x{background:transparent;color:inherit}
.smt-act button:disabled,.rbig:disabled{opacity:.45;cursor:not-allowed}
.smt-stats{display:flex;flex-wrap:wrap;gap:4px 14px;border:1px solid #2c1d14;border-radius:6px;padding:6px 8px}
.smt-stats div{display:flex;flex-direction:column}.smt-stats span{color:var(--muted,#a8957d);font-size:10px;text-transform:uppercase}.smt-stats b{font-size:14px}
.smt-guard{border:1px solid;border-radius:6px;padding:6px 8px;display:flex;flex-direction:column;gap:4px}
.smt-okb{border-color:#2fbf7f;background:rgba(47,191,127,.06)}.smt-wrn{border-color:#f2b705;background:rgba(242,183,5,.08)}.smt-blk{border-color:#ff4d5e;background:rgba(255,77,94,.1)}
.smt-grid4{display:grid;grid-template-columns:auto 1fr auto 1fr;gap:2px 8px}.smt-grid4 span{color:var(--muted,#a8957d)}.smt-grid4 b{text-align:right}
.smt-warnbox{background:rgba(255,77,94,.12);border:1px solid #ff4d5e;color:#ffb3ba;border-radius:4px;padding:4px 6px}
.smt-rsn{font-weight:700;font-size:10px;padding:0 4px;border-radius:3px}.smt-TP{background:#1b5e20;color:#fff}.smt-SL{background:#7f1d1d;color:#fff}.smt-manual{background:#444;color:#fff}
.smt-note{color:var(--muted,#a8957d);font-size:11px;border-top:1px solid #2c1d14;padding-top:5px}`;
    document.head.append(st);
  }

  // ── Ribbon tab ──
  const kindOpts = KINDS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  const pane = document.querySelector<HTMLElement>('[data-rpane="simTrades"]');
  if (pane) {
    pane.innerHTML = `<div class="rgroup"><div class="rcol"><div class="smt-mk"><b data-o="sym"></b><span class="smt-badge" data-o="badge"></span></div><div class="smt-mut smt-l" data-o="venue"></div><select data-k="kindSel" title="Asset type — Auto detects it from the chart's feed and symbol">${kindOpts}</select></div><div class="rcap">Market (auto-detected)</div></div>
      <div class="rgroup"><div class="rcol"><div class="smt-seg" title="Sizing type"><button data-a="mode" data-v="lots">Lots</button><button data-a="mode" data-v="perp">Perp / Prop futures</button></div><label class="smt-in">Size <input data-k="size" type="number" step="any" min="0"> <span data-o="unit"></span></label></div><div class="rcap">Sizing</div></div>
      <div class="rgroup"><div class="rcol"><label class="smt-in" title="$ lost if the stop is hit (fees included)">$ SL <input data-k="slUsd" type="number" step="any" min="0"></label><label class="smt-in" title="$ made when the target is hit (fees included) — the sim closes there">$ TP <input data-k="tpUsd" type="number" step="any" min="0"></label></div><div class="rcap">$ stop / $ target</div></div>
      <div class="rgroup"><div class="smt-ro" data-o="ro"></div><div class="rcap">Pre-trade risk</div></div>
      <div class="rgroup"><div class="rrow"><button class="rbig buy" data-a="buy"><span>▲</span>Buy sim</button><button class="rbig sell" data-a="sell"><span>▼</span>Sell sim</button><button class="rbig" data-a="flat" title="Close every open sim at market (Esc)"><span>⏹</span>Flatten</button><button class="rbig" data-a="win" title="Full ticket, prop guard, blotter, stats and CSV"><span>📋</span>Blotter</button></div><div class="rcap">Sim entries · B / S / Esc (paper only)</div></div>
      <div class="rgroup"><div class="smt-ro" data-o="sess" style="min-width:200px"></div><div class="rcap">Session (sim)</div></div>`;
    // Keep the group elements (ribbonFit may move some of them into a "More" panel later).
    for (const g of Array.from(pane.querySelectorAll<HTMLElement>('.rgroup'))) {
      ribbonEls.push(g);
      wire(g);
    }
  }

  // ── Mini window: full ticket, prop guard, blotter, stats ──
  const field = (label: string, html: string, title = '') => `<label class="smt-f"${title ? ` title="${esc(title)}"` : ''}><span>${label}</span>${html}</label>`;
  const ni = (k: string, step = 'any') => `<input data-k="${k}" type="number" step="${step}" min="0">`;
  const winHtml = `<div class="smt-win">
    <div class="smt-head"><span class="smt-badge" data-o="badge"></span><b data-o="sym"></b><span class="smt-mut" data-o="venue"></span><span class="smt-num" data-o="price"></span></div>
    <div class="smt-cols">
      <div class="smt-form">
        ${field('Asset type', `<select data-k="kindSel">${kindOpts}</select>`)}
        <div class="smt-f"><span>Sizing</span><div class="smt-seg"><button data-a="mode" data-v="lots">Lots</button><button data-a="mode" data-v="perp">Perp / Prop futures</button></div></div>
        ${field('Size <span data-o="unit"></span>', ni('size'))}
        ${field('$ stop loss', ni('slUsd'), 'Lost at the stop, fees and stop slippage included')}
        ${field('$ target profit', ni('tpUsd'), 'Made at the target, fees included — the sim closes there')}
        ${field('Fee $ / side / unit', ni('feePerSide'), 'Commission per side per lot / contract / unit (0 = none)')}
        ${field('Slippage (ticks)', ni('slipTicks', '1'), 'Market fills (entry, stop, manual close) are this many ticks worse')}
        ${field('Leverage ×', ni('levOv', '1'), "Empty = the venue's / asset's default")}
        ${field('Point value $', ni('pvOv'), '$ per 1.0 price move per size unit — empty = auto-detected (saved per symbol)')}
        ${field('Tick', ni('tickOv'), 'Price increment — empty = auto-detected (saved per symbol)')}
        <div class="smt-f smt-mut" data-o="warn"></div>
        <div class="smt-h">Size from $ SL</div>
        <div class="smt-f"><span>Stop distance (price)</span><span>${ni('invDist')} <span data-o="inv"></span> <button data-a="invApply">Use</button></span></div>
        <div class="smt-h">Prop guard</div>
        ${field('Account size $', ni('g.account', '1000'))}
        ${field('Daily loss limit $', ni('g.dailyLimit', '50'))}
        ${field('Max drawdown $', ni('g.maxDD', '100'), 'Trailing on the closed sim balance, locked at the account size')}
        ${field('Lines on the chart', '<input data-k="lines" type="checkbox">')}
      </div>
      <div class="smt-out">
        <div data-o="ticket"></div>
        <div data-o="guard"></div>
        <div class="smt-act"><button class="smt-b" data-a="buy">▲ BUY SIM (B)</button><button class="smt-s" data-a="sell">▼ SELL SIM (S)</button><button class="smt-x" data-a="flat">Flatten all (Esc)</button></div>
        <div class="smt-ro" data-o="sess"></div>
      </div>
    </div>
    <div class="smt-h">Session (today)</div>
    <div class="smt-stats" data-o="stats"></div>
    <div class="smt-h">Open sims</div>
    <div data-o="open"></div>
    <div class="smt-h">Closed sims <button data-a="csv">CSV</button><button data-a="clear">Clear</button></div>
    <div data-o="closed"></div>
    <div class="smt-note">Simulation only — no order is ever sent to a broker. Targets fill on a touch at their price; stops at the worse of the stop and the print, minus the slippage ticks.</div>
  </div>`;
  const openWin = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'sim-trades' } }));
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'sim-trades',
        title: '🎯 Sim trades — quick scalp simulator',
        build: (outer: HTMLElement) => {
          const body = document.createElement('div');
          body.innerHTML = winHtml;
          const root = body.firstElementChild as HTMLElement;
          outer.replaceChildren(body);
          bodies.add(root);
          wire(root);
          render(true);
          return () => {
            bodies.delete(root);
          };
        },
      },
    }),
  );

  // ── Hotkeys (Sim trades tab shown, or focus in the sim window): B / S / Esc ──
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    const tgt = e.target as HTMLElement | null;
    if (tgt && (tgt instanceof HTMLInputElement || tgt instanceof HTMLTextAreaElement || tgt instanceof HTMLSelectElement || tgt.isContentEditable)) return;
    const shown = (pane && !pane.hidden) || [...bodies].some((b) => tgt && b.contains(tgt));
    if (!shown) return;
    const k = e.key.toLowerCase();
    if (k === 'b') open('long');
    else if (k === 's') open('short');
    else if (e.key === 'Escape') {
      if (!store.trades.some((t) => t.closedAt === undefined)) return;
      flatten();
    } else return;
    e.preventDefault();
  });

  // ── Chart lines for open sims on the chart's symbol ──
  const prevOverlay = chart.overlay;
  chart.overlay = (g, t) => {
    prevOverlay?.(g, t);
    if (!S.lines) return;
    const sym = symbol();
    const openT = store.trades.filter((x) => x.closedAt === undefined && x.symbol === sym);
    if (!openT.length) return;
    const p = price();
    g.save();
    g.font = '11px ui-monospace, Consolas, monospace';
    for (const tr of openT) {
      const u = p !== undefined ? simPnlAt(tr, p) : NaN;
      const side = tr.side === 'long' ? 'BUY' : 'SELL';
      const lines: Array<[number, string, string, boolean]> = [
        [tr.entry, '#f2b705', `SIM ${side} ${n(tr.size, 4)} @ ${pxf(tr.entry, tr.tick)}${Number.isFinite(u) ? ` ${sgn(u)}` : ''}`, false],
        [tr.stop, '#ef5350', `SIM SL ${pxf(tr.stop, tr.tick)} −${usd(tr.risk)}`, true],
        [tr.target, '#26a69a', `SIM TP ${pxf(tr.target, tr.tick)} +${usd(simPnlAt(tr, tr.target))}`, true],
      ];
      for (const [pr, color, label, dashed] of lines) {
        const y = Math.round(t.pToY(pr)) + 0.5;
        if (!Number.isFinite(y) || y < (t.priceTop ?? 0) || y > t.priceBottom) continue;
        g.strokeStyle = color;
        g.setLineDash(dashed ? [6, 4] : []);
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(0, y);
        g.lineTo(t.plotRight, y);
        g.stroke();
        const w = g.measureText(label).width + 8;
        g.fillStyle = color;
        g.fillRect(t.plotRight - w - 4, y - 8, w, 15);
        g.fillStyle = '#111';
        g.fillText(label, t.plotRight - w, y + 4);
      }
    }
    g.restore();
  };
  registerChartLayer('sim-trades', {
    label: 'Sim trade lines',
    isOn: () => S.lines && store.trades.some((x) => x.closedAt === undefined),
    off: () => {
      S.lines = false;
      save();
      render(true);
      app.dirty = true;
    },
  });

  // ── Refresh: live readout, unrealised P&L, time in trade (not while a field is being typed in) ──
  let lastKey = '';
  setInterval(() => {
    // A sim whose print arrived between taps (or a quiet feed) still closes on the last price.
    const sym = symbol();
    const p = price();
    if (p !== undefined && store.trades.some((x) => x.closedAt === undefined && x.symbol === sym)) onClosed(simOnPrice(store.trades, sym, p, p, Date.now()));
    const visible = (pane && !pane.hidden) || bodies.size > 0;
    if (!visible) return;
    const anyOpen = store.trades.some((x) => x.closedAt === undefined);
    const k = `${sym}|${feedKind()}|${p}|${anyOpen ? Date.now() >> 10 : ''}|${flash}`;
    if (k === lastKey) return;
    lastKey = k;
    render();
  }, 700);
  render(true);
}
