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
 *  - Chart ticket: 📐 Plan buy / sell puts a draggable entry / SL / TP box on the chart; the entry below / above the
 *    price makes it a limit / stop order (Place ▶ or Enter). Open sims' SL / TP (and a pending order's entry) drag too.
 *  - Management: stop to break-even at +R, trailing stop, partial take-profit; BE / ½ / Reverse / Close per sim.
 *  - Sounds and a spoken line on fills and exits ("Trade won, plus 25 dollars"), a WIN / LOSS banner on the chart.
 *
 * Math: src/exec/simTrades.ts. Usage (main.ts): lazyMounts.push(import('./ui/simTradesMount').then((m) => m.mountSimTrades({ app, chart })));
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import type { FootprintBar } from '../core/types';
import type { InstrumentKind } from '../exec/tradeCalc';
import { closeSim, defaultSimMode, roundToTick, SIM_KEY, simBreakeven, simCsv, SimEvent, simExcursions, SimGuardCfg, simGuard, SimMode, simMove, simOrderFor, simPartial, simPlan, SimPlan, simPnlAt, simRiskAt, SimSide, simSizeForRisk, SimSpec, simSpecFor, simStats, simStep, simToBreakeven, SimTrade } from '../exec/simTrades';
import { simCue, spokenUsd, unlockSimAudio } from './simSound';
import { VEST_PASS_KEY, vestSimBlock } from '../exec/vestPass';
import { instrumentKindFor } from './tradeCalcMount';
import { cachedSymbol, symbolLimits } from '../feeds/symbols';
import { registerChartLayer } from './chartLayers';

type KindSel = 'auto' | InstrumentKind;
interface Settings {
  kindSel: KindSel;
  modeSel: 'auto' | SimMode;
  sizeLots: number;
  sizePerp: number;
  /** $ amount (notional) to trade: when > 0 the size is worked out from it (amount ÷ price ÷ point value). */
  amtUsd: number;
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
  /** Management copied onto each new sim (0 = off). */
  beR: number;
  trailTicks: number;
  partR: number;
  partPct: number;
  /** Plan ticket: dragging its stop resizes it to keep the $ SL. */
  fixRisk: boolean;
  sound: boolean;
  voice: boolean;
  vol: number;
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
  amtUsd: 0,
  slUsd: 50,
  tpUsd: 25,
  feePerSide: 0,
  slipTicks: 0,
  levOv: null,
  ov: {},
  invDist: 0,
  guard: { account: 0, dailyLimit: 0, maxDD: 0 },
  lines: true,
  beR: 0,
  trailTicks: 0,
  partR: 0,
  partPct: 50,
  fixRisk: true,
  sound: true,
  voice: true,
  vol: 0.8,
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
const r12 = (x: number) => Number(x.toPrecision(12));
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
    const stepOf = spec.step > 0 ? spec.step : 1e-8;
    const fromAmt = S.amtUsd > 0 && p !== undefined && spec.pv > 0 ? r12(Math.floor(S.amtUsd / (p * spec.pv) / stepOf + 1e-9) * stepOf) : NaN;
    const size = Number.isFinite(fromAmt) ? fromAmt : mode === 'lots' ? S.sizeLots : S.sizePerp;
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
  const sndCfg = () => ({ sound: S.sound, voice: S.voice, vol: S.vol });
  /** Big fading WIN / LOSS banner on the chart. */
  let banner: { text: string; color: string; t: number } | undefined;
  const bannerFor = (text: string, color: string) => {
    banner = { text, color, t: Date.now() };
    app.dirty = true;
  };
  const sideWord = (t: SimTrade) => (t.side === 'long' ? 'BUY' : 'SELL');
  const orderWord = (t: SimTrade) => (t.pending ? (t.order === 'stop' ? ' STOP' : ' LIMIT') : '');
  const mgmt = () => ({ beR: S.beR > 0 ? S.beR : undefined, trailTicks: S.trailTicks > 0 ? Math.round(S.trailTicks) : undefined, partR: S.partR > 0 && S.partPct > 0 ? S.partR : undefined, partPct: S.partR > 0 && S.partPct > 0 ? Math.min(99, S.partPct) : undefined });
  const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const tradeOf = (c: Ctx, side: SimSide, pl: SimPlan, pending: boolean): SimTrade => {
    const now = Date.now();
    return {
      id: newId(),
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
      risk0: pl.lossAtStop,
      stop0: pl.stop,
      openedAt: now,
      placedAt: now,
      best: pl.entry,
      worst: pl.entry,
      pending: pending || undefined,
      order: pending ? 'limit' : 'market',
      ...mgmt(),
    };
  };
  const open = (side: SimSide) => {
    unlockSimAudio();
    const c = context();
    const pl = side === 'long' ? c.buy : c.sell;
    if (!pl.ok) {
      simCue('warn', sndCfg());
      return say(`⚠ ${pl.error ?? 'Cannot size this trade.'}`);
    }
    const vb = vestSimBlock(localStorage.getItem(VEST_PASS_KEY));
    if (vb) {
      simCue('warn', sndCfg(), 'Blocked by the Vest Pass guard');
      return say(`⛔ ${vb}`);
    }
    const g = simGuard(S.guard, store.trades, pl.lossAtStop);
    if (g.block) {
      simCue('warn', sndCfg(), 'Blocked by the prop guard');
      return say(`⛔ ${g.message}`);
    }
    const t = tradeOf(c, side, pl, false);
    store.trades.push(t);
    save();
    app.dirty = true;
    simCue('fill', sndCfg(), `${side === 'long' ? 'Bought' : 'Sold'} ${n(c.size, 4)} ${c.sym.replace(/[_-]/g, ' ')}`);
    say(`SIM ${side === 'long' ? 'BUY' : 'SELL'} ${n(c.size, 4)} ${c.spec.unit} ${c.sym} @ ${pxf(pl.entry, c.spec.tick)} · SL ${pxf(pl.stop, c.spec.tick)} · TP ${pxf(pl.target, c.spec.tick)} · drag the lines on the chart to move them`);
  };

  // ── Chart ticket (plan): draggable entry / SL / TP before the order is placed ──
  let plan: SimTrade | undefined;
  let planStep = 0;
  const planNew = (side: SimSide) => {
    unlockSimAudio();
    const c = context();
    const pl = side === 'long' ? c.buy : c.sell;
    if (!pl.ok) {
      simCue('warn', sndCfg());
      return say(`⚠ ${pl.error ?? 'Cannot size this trade.'}`);
    }
    plan = tradeOf(c, side, pl, true);
    plan.order = 'market';
    planStep = c.spec.step;
    app.dirty = true;
    simCue('move', sndCfg());
    say(`📐 Plan ${side === 'long' ? 'BUY' : 'SELL'} on the chart: drag ENTRY (below the price = limit, above = stop for a buy), SL and TP, then ▶ Place (Enter) or ✕ (Esc).`);
  };
  const planCancel = () => {
    if (!plan) return;
    plan = undefined;
    app.dirty = true;
    simCue('cancel', sndCfg());
    say('Plan cancelled.');
  };
  const planPlace = () => {
    if (!plan) return;
    unlockSimAudio();
    const p = plan;
    const last = price();
    if (p.symbol !== symbol()) {
      plan = undefined;
      return say('The chart changed symbol: plan dropped.');
    }
    const vb = vestSimBlock(localStorage.getItem(VEST_PASS_KEY));
    if (vb) {
      simCue('warn', sndCfg(), 'Blocked by the Vest Pass guard');
      return say(`⛔ ${vb}`);
    }
    const g = simGuard(S.guard, store.trades, Math.max(0, p.risk));
    if (g.block) {
      simCue('warn', sndCfg(), 'Blocked by the prop guard');
      return say(`⛔ ${g.message}`);
    }
    const order = simOrderFor(p.side, p.entry, last, p.tick);
    const now = Date.now();
    const t: SimTrade = { ...p, id: newId(), openedAt: now, placedAt: now };
    if (order === 'market') {
      if (last === undefined) return say('No price yet.');
      const slip = t.slipTicks * t.tick * (t.side === 'long' ? 1 : -1);
      const fill = roundToTick(last + slip, t.tick);
      const d = fill - t.entry;
      t.entry = fill;
      t.stop = roundToTick(t.stop + d, t.tick);
      t.target = roundToTick(t.target + d, t.tick);
      t.best = t.worst = fill;
      t.pending = undefined;
      t.order = 'market';
      t.risk = t.risk0 = simRiskAt(t, t.stop);
      t.stop0 = t.stop;
    } else {
      t.pending = true;
      t.order = order;
    }
    store.trades.push(t);
    plan = undefined;
    save();
    app.dirty = true;
    if (t.pending) {
      simCue('place', sndCfg(), `${t.side === 'long' ? 'Buy' : 'Sell'} ${order} order placed`);
      say(`📌 ${sideWord(t)}${orderWord(t)} ${n(t.size, 4)} ${t.symbol} @ ${pxf(t.entry, t.tick)} · SL ${pxf(t.stop, t.tick)} · TP ${pxf(t.target, t.tick)} — fills when the price touches it`);
    } else {
      simCue('fill', sndCfg(), `${t.side === 'long' ? 'Bought' : 'Sold'} ${n(t.size, 4)}`);
      say(`SIM ${sideWord(t)} ${n(t.size, 4)} ${t.symbol} @ ${pxf(t.entry, t.tick)} (market) · SL ${pxf(t.stop, t.tick)} · TP ${pxf(t.target, t.tick)}`);
    }
  };

  const exitPx = (t: SimTrade): number | undefined => {
    const p = t.symbol === symbol() ? price() : lastPx.get(t.symbol);
    if (p === undefined) return undefined;
    const slip = t.slipTicks * t.tick;
    return t.side === 'long' ? p - slip : p + slip;
  };
  const lastOf = (t: SimTrade) => (t.symbol === symbol() ? price() : lastPx.get(t.symbol));
  const cancelOne = (t: SimTrade) => {
    store.trades = store.trades.filter((x) => x !== t);
  };
  const closeOne = (t: SimTrade) => {
    if (t.pending) {
      cancelOne(t);
      return true;
    }
    const p = exitPx(t);
    if (p === undefined) return false;
    closeSim(t, p, Date.now(), 'manual');
    return true;
  };
  /** Win / loss cue, voice line and chart banner for a closed sim. */
  const announce = (t: SimTrade) => {
    const pnl = t.pnl ?? 0;
    const money = spokenUsd(pnl);
    const why = t.reason === 'TP' ? 'Target hit' : t.reason === 'TP1' ? 'Partial profit' : t.reason === 'BE' ? 'Break even stop hit' : t.reason === 'TS' ? 'Trailing stop hit' : t.reason === 'SL' ? 'Stop loss hit' : 'Closed';
    const won = pnl > 0.004;
    const lost = pnl < -0.004;
    simCue(t.reason === 'TP1' ? 'part' : won ? 'win' : lost ? 'loss' : 'flat', sndCfg(), `${t.reason === 'TP1' ? why : won ? 'Trade won' : lost ? 'Trade lost' : 'Break even'}. ${why === 'Closed' || t.reason === 'TP1' ? '' : `${why}. `}${money}.`);
    bannerFor(`${t.reason === 'TP1' ? '◐ PARTIAL' : won ? '✔ WIN' : lost ? '✖ LOSS' : '■ BREAK-EVEN'}  ${sgn(pnl)}  (${(t.r ?? 0) >= 0 ? '+' : ''}${(t.r ?? 0).toFixed(2)}R)`, won ? '#26a69a' : lost ? '#ef5350' : '#f2b705');
  };
  const flatten = () => {
    const openT = store.trades.filter((t) => t.closedAt === undefined);
    if (!openT.length && !plan) return say('No open sims.');
    if (plan) plan = undefined;
    let done = 0;
    let net = 0;
    let filled = 0;
    for (const t of openT) {
      const wasPending = !!t.pending;
      if (closeOne(t)) {
        done++;
        if (!wasPending) {
          filled++;
          net += t.pnl ?? 0;
        }
      }
    }
    save();
    app.dirty = true;
    if (filled) {
      simCue(net > 0 ? 'win' : net < 0 ? 'loss' : 'flat', sndCfg(), `Flat. ${spokenUsd(net)}.`);
      bannerFor(`⏹ FLAT  ${sgn(net)}`, net > 0 ? '#26a69a' : net < 0 ? '#ef5350' : '#f2b705');
    } else simCue('cancel', sndCfg());
    say(`Flattened ${done} sim${done === 1 ? '' : 's'}${filled ? ` · ${sgn(net)}` : ''}${done < openT.length ? ` (${openT.length - done} without a price — switch to their symbol)` : ''}.`);
  };
  const onEvents = (ev: SimEvent[]) => {
    if (!ev.length) return;
    save();
    app.dirty = true;
    let msg = '';
    for (const e of ev) {
      const t = e.trade;
      if (e.kind === 'fill') {
        simCue('fill', sndCfg(), `${t.side === 'long' ? 'Buy' : 'Sell'} order filled`);
        msg = `✅ Filled ${sideWord(t)} ${n(t.size, 4)} ${t.symbol} @ ${pxf(t.entry, t.tick)}`;
      } else if (e.kind === 'be') {
        simCue('be', sndCfg(), 'Stop moved to break even');
        msg = `🛡 ${t.symbol} stop → break-even ${pxf(t.stop, t.tick)}`;
      } else if (e.kind === 'trail') {
        if (e.first) {
          simCue('trail', sndCfg(), 'Trailing stop on');
          msg = `〽 ${t.symbol} trailing stop on: ${pxf(t.stop, t.tick)}`;
        }
      } else {
        announce(t);
        msg = `${t.reason === 'TP' ? '✅ TP' : t.reason === 'TP1' ? '◐ TP1' : t.reason === 'BE' ? '🛡 BE' : t.reason === 'TS' ? '〽 TS' : '🛑 SL'} ${t.symbol} ${sideWord(t)} ${sgn(t.pnl ?? 0)} (${(t.r ?? 0).toFixed(2)}R) in ${dur((t.closedAt ?? 0) - t.openedAt)}`;
      }
    }
    if (msg) say(msg);
    else render();
  };

  // Live prints run the book: fills, TP / SL, break-even, trailing, partials (history replays are ignored).
  app.tradeTaps.add((t, replay) => {
    if (replay) return;
    const sym = symbol();
    lastPx.set(sym, t.price);
    if (!store.trades.some((x) => x.closedAt === undefined && x.symbol === sym)) return;
    // Wall-clock time (replayed / delayed feeds stamp prints in the past).
    onEvents(simStep(store.trades, sym, t.price, t.price, Date.now()));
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
    const tone = (v: number) => (v >= 0 ? 'smt-g' : 'smt-r');
    const has = today.trades > 0;
    const streak = today.streak > 0 ? `${today.streak}W` : today.streak < 0 ? `${-today.streak}L` : '—';
    return `${cell('Trades', String(today.trades))}${cell('Win rate', has ? `${Math.round(today.winRate * 100)}%` : '—')}${cell('Expectancy', has ? `${today.expectancyR >= 0 ? '+' : ''}${n(today.expectancyR, 2)}R` : '—', tone(today.expectancyR))}${cell('Net', sgn(today.net), tone(today.net))}${cell('Profit factor', has ? pf(today.profitFactor) : '—')}${cell('Avg win / loss', has ? `${usd(today.avgWin)} / ${usd(today.avgLoss)}` : '—')}${cell('Best / worst', has ? `${sgn(today.best)} / ${sgn(today.worst)}` : '—')}${cell('Max DD', has ? usd(today.maxDD) : '—', today.maxDD < 0 ? 'smt-r' : '')}${cell('Streak', streak, today.streak > 0 ? 'smt-g' : today.streak < 0 ? 'smt-r' : '')}${cell('Avg hold', has ? dur(today.avgHoldMs) : '—')}${cell('All time', `${all.trades} · ${sgn(all.net)}`, tone(all.net))}${cell('All-time max DD', all.trades ? usd(all.maxDD) : '—')}${spark(all.equity)}`;
  };
  /** Closed-sim equity curve (all time, last 200). */
  const spark = (eq: number[]) => {
    const v = [0, ...eq.slice(-200)];
    if (v.length < 3) return '';
    const W = 220;
    const H = 38;
    const lo = Math.min(...v);
    const hi = Math.max(...v);
    const k = hi - lo || 1;
    const pts = v.map((y, i) => `${((i / (v.length - 1)) * W).toFixed(1)},${(H - 2 - ((y - lo) / k) * (H - 4)).toFixed(1)}`).join(' ');
    const z = H - 2 - ((0 - lo) / k) * (H - 4);
    const end = v[v.length - 1];
    return `<div class="smt-spark"><span>Equity (closed sims)</span><svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><line x1="0" x2="${W}" y1="${z.toFixed(1)}" y2="${z.toFixed(1)}" stroke="#555" stroke-dasharray="3 3"/><polyline fill="none" stroke="${end >= 0 ? '#2fbf7f' : '#ff4d5e'}" stroke-width="1.5" points="${pts}"/></svg></div>`;
  };

  const openHtml = () => {
    const openT = store.trades.filter((t) => t.closedAt === undefined);
    const planRow = plan ? `<div class="smt-planrow">📐 Plan ${sideWord(plan)} ${n(plan.size, 4)} ${esc(plan.symbol)} @ ${pxf(plan.entry, plan.tick)} · SL ${pxf(plan.stop, plan.tick)} · TP ${pxf(plan.target, plan.tick)} <button data-a="planPlace">▶ Place (Enter)</button><button data-a="planCancel">✕ (Esc)</button></div>` : '';
    if (!openT.length) return `${planRow}<div class="smt-mut">No open sims. Buy sim / Sell sim (B / S) opens at market; 📐 Plan buy / sell puts a draggable ticket on the chart for limit / stop orders.</div>`;
    const now = Date.now();
    return `${planRow}<table class="smt-t smt-bl"><tr><th>Symbol</th><th>Side</th><th>Type</th><th>Size</th><th>Entry</th><th>SL</th><th>TP</th><th>Last</th><th>uP&amp;L</th><th>R</th><th>MAE / MFE</th><th>Mgmt</th><th>Time</th><th></th></tr>${openT
      .map((t) => {
        const p = lastOf(t);
        const u = p !== undefined && !t.pending ? simPnlAt(t, p) : NaN;
        const { mfe, mae } = simExcursions(t);
        const r1 = t.risk0 ?? t.risk;
        const mg = [t.beR ? `BE ${t.beR}R${t.beDone ? '✓' : ''}` : '', t.trailTicks ? `TS ${t.trailTicks}t${t.stopTag === 'trail' ? '✓' : ''}` : '', t.partR ? `${t.partPct}%@${t.partR}R${t.partDone ? '✓' : ''}` : ''].filter(Boolean).join(' · ') || '—';
        const noPx = p === undefined ? ' disabled title="No price for this symbol — switch the chart to it"' : '';
        const btns = t.pending
          ? `<button data-a="close" data-id="${t.id}">Cancel</button>`
          : `<button data-a="be" data-id="${t.id}"${noPx} title="Stop to break-even (after fees)">BE</button><button data-a="half" data-id="${t.id}"${noPx} title="Close half at market">½</button><button data-a="rev" data-id="${t.id}"${noPx} title="Close and open the opposite side with the current $ SL / $ TP">Rev</button><button data-a="close" data-id="${t.id}"${noPx}>Close</button>`;
        return `<tr><td>${esc(t.symbol)} <span class="smt-badge sm">${esc(t.badge)}</span></td><td class="${t.side === 'long' ? 'smt-g' : 'smt-r'}">${sideWord(t)}</td><td>${t.pending ? `<span class="smt-rsn smt-pend">${t.order === 'stop' ? 'STOP' : 'LIMIT'}</span>` : 'filled'}</td><td>${n(t.size, 4)} ${esc(t.unit)}</td><td>${pxf(t.entry, t.tick)}</td><td class="smt-r">${pxf(t.stop, t.tick)}${t.stopTag === 'trail' ? ' 〽' : t.stopTag === 'be' ? ' 🛡' : ''}</td><td class="smt-g">${pxf(t.target, t.tick)}</td><td>${pxf(p, t.tick)}</td><td class="${u >= 0 ? 'smt-g' : 'smt-r'}">${t.pending ? '—' : sgn(u)}</td><td>${Number.isFinite(u) && r1 > 0 ? n(u / r1, 2) : '—'}</td><td>${t.pending ? '—' : `<span class="smt-r">${usd(mae)}</span> / <span class="smt-g">${usd(mfe)}</span>`}</td><td class="smt-mut">${mg}</td><td>${dur(now - (t.pending ? (t.placedAt ?? t.openedAt) : t.openedAt))}</td><td class="smt-btns">${btns}</td></tr>`;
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
    const u = p === undefined ? 0 : openT.filter((t) => t.symbol === sym && !t.pending).reduce((a, t) => a + simPnlAt(t, p), 0);
    const pend = openT.filter((t) => t.pending).length;
    const day = new Date().toDateString();
    const st = simStats(store.trades.filter((t) => t.closedAt !== undefined && new Date(t.closedAt).toDateString() === day));
    const fl = flash && Date.now() - flashT < 15_000 ? `<div class="smt-l smt-flash">${esc(flash)}</div>` : '';
    return `<div class="smt-l">Open <b>${openT.length - pend}</b>${pend ? ` · pending <b>${pend}</b>` : ''}${plan ? ' · 📐 plan' : ''} · uP&amp;L <b class="${u >= 0 ? 'smt-g' : 'smt-r'}">${sgn(u)}</b></div><div class="smt-l">Today <b>${st.trades}</b> · ${st.trades ? `${Math.round(st.winRate * 100)}% win · ` : ''}<b class="${st.net >= 0 ? 'smt-g' : 'smt-r'}">${sgn(st.net)}</b></div>${fl}`;
  };

  const set = (root: HTMLElement, key: string, html: string) => {
    for (const el of Array.from(root.querySelectorAll<HTMLElement>(`[data-o="${key}"]`))) if (el.innerHTML !== html) el.innerHTML = html;
  };
  const inputVal = (k: string, c: Ctx): string => {
    const ov = S.ov[c.sym] ?? {};
    switch (k) {
      case 'size':
        return String(c.size);
      case 'amtUsd':
        return S.amtUsd > 0 ? String(S.amtUsd) : '';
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
      set(r, 'snd', S.sound || S.voice ? '🔊 Sound on' : '🔇 Sound off');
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
    } else if (k === 'amtUsd') {
      S.amtUsd = Math.max(0, num(v, 0));
    } else if (k === 'size') {
      const x = Math.max(0, num(v, 0));
      S.amtUsd = 0; // typing a size switches the $ amount off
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
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      (S as unknown as Record<string, boolean>)[k] = el.checked;
      app.dirty = true;
    } else if (k === 'vol') S.vol = Math.min(1, Math.max(0, num(v, 0.8)));
    else if (k in S) (S as unknown as Record<string, number>)[k] = Math.max(0, num(v, 0));
    save();
    render();
  };
  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-a]');
    const a = b?.dataset.a;
    if (!a || (b as HTMLButtonElement).disabled) return;
    unlockSimAudio();
    const byId = () => store.trades.find((x) => x.id === b!.dataset.id && x.closedAt === undefined);
    if (a === 'buy') open('long');
    else if (a === 'planBuy') planNew('long');
    else if (a === 'planSell') planNew('short');
    else if (a === 'planPlace') planPlace();
    else if (a === 'planCancel') planCancel();
    else if (a === 'sndWin') simCue('win', { ...sndCfg(), sound: true }, `Trade won. Target hit. ${spokenUsd(S.tpUsd)}.`);
    else if (a === 'sndLoss') simCue('loss', { ...sndCfg(), sound: true }, `Trade lost. Stop loss hit. ${spokenUsd(-S.slUsd)}.`);
    else if (a === 'sndToggle') {
      const on = !(S.sound || S.voice);
      S.sound = on;
      S.voice = on;
      save();
      render(true);
      if (on) simCue('fill', sndCfg(), 'Sound on');
    } else if (a === 'be') {
      const t = byId();
      const last = t && lastOf(t);
      if (!t || last === undefined) return;
      const r = simToBreakeven(t, last);
      simCue(r.ok ? 'be' : 'warn', sndCfg(), r.ok ? 'Stop moved to break even' : undefined);
      if (r.ok) save();
      app.dirty = true;
      say(r.ok ? `🛡 ${t.symbol} stop → break-even ${pxf(t.stop, t.tick)}` : `⚠ ${r.error}`);
    } else if (a === 'half') {
      const t = byId();
      const px = t && exitPx(t);
      if (!t || px === undefined) return;
      const part = simPartial(t, 0.5, px, Date.now(), 'manual');
      if (part !== t) store.trades.push(part);
      save();
      app.dirty = true;
      announce(part);
      say(`◐ Closed half of ${t.symbol} ${sideWord(t)}: ${sgn(part.pnl ?? 0)}`);
    } else if (a === 'rev') {
      const t = byId();
      if (!t || t.symbol !== symbol() || !closeOne(t)) return say('Reverse works on the chart\'s symbol.');
      save();
      announce(t);
      open(t.side === 'long' ? 'short' : 'long');
    }
    else if (a === 'sell') open('short');
    else if (a === 'flat') flatten();
    else if (a === 'win') openWin();
    else if (a === 'mode') {
      S.modeSel = b!.dataset.v === 'lots' ? 'lots' : 'perp';
      save();
      render(true);
    } else if (a === 'close') {
      const t = byId();
      const wasPending = !!t?.pending;
      if (t && closeOne(t)) {
        save();
        app.dirty = true;
        if (wasPending) {
          simCue('cancel', sndCfg(), 'Order cancelled');
          say(`Cancelled ${sideWord(t)} order ${t.symbol}.`);
        } else {
          announce(t);
          say(`Closed ${t.symbol} ${sideWord(t)} ${sgn(t.pnl ?? 0)} (${(t.r ?? 0).toFixed(2)}R)`);
        }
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
.smt-TP1{background:#2e7d32;color:#fff}.smt-BE{background:#8d6e00;color:#fff}.smt-TS{background:#00695c;color:#fff}.smt-pend{background:#3949ab;color:#fff}
.smt-sm{padding:2px 8px;font-size:11px;border-radius:4px;border:1px solid var(--border,#3a2a20);background:transparent;color:inherit;cursor:pointer;white-space:nowrap;text-align:left}
.smt-pb{border-color:#26a69a}.smt-ps{border-color:#ef5350}
.smt-btns{white-space:nowrap}.smt-btns button{margin-left:2px}
.smt-planrow{border:1px dashed var(--accent,#f2b705);border-radius:4px;padding:4px 6px;margin-bottom:4px;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.smt-spark{display:flex;flex-direction:column}.smt-spark svg{display:block}
.smt-note{color:var(--muted,#a8957d);font-size:11px;border-top:1px solid #2c1d14;padding-top:5px}`;
    document.head.append(st);
  }

  // ── Ribbon tab ──
  const kindOpts = KINDS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  const pane = document.querySelector<HTMLElement>('[data-rpane="simTrades"]');
  if (pane) {
    pane.innerHTML = `<div class="rgroup"><div class="rcol"><div class="smt-mk"><b data-o="sym"></b><span class="smt-badge" data-o="badge"></span></div><div class="smt-mut smt-l" data-o="venue"></div><select data-k="kindSel" title="Asset type — Auto detects it from the chart's feed and symbol">${kindOpts}</select></div><div class="rcap">Market (auto-detected)</div></div>
      <div class="rgroup"><div class="rcol"><div class="smt-seg" title="Sizing type"><button data-a="mode" data-v="lots">Lots</button><button data-a="mode" data-v="perp">Perp / Prop futures</button></div><label class="smt-in">Size <input data-k="size" type="number" step="any" min="0"> <span data-o="unit"></span></label><label class="smt-in" title="Or trade a $ amount (notional): the size is worked out from it. Typing a size switches it off.">$ Amt <input data-k="amtUsd" type="number" step="any" min="0" placeholder="off"></label></div><div class="rcap">Sizing</div></div>
      <div class="rgroup"><div class="rcol"><label class="smt-in" title="$ lost if the stop is hit (fees included)">$ SL <input data-k="slUsd" type="number" step="any" min="0"></label><label class="smt-in" title="$ made when the target is hit (fees included) — the sim closes there">$ TP <input data-k="tpUsd" type="number" step="any" min="0"></label></div><div class="rcap">$ stop / $ target</div></div>
      <div class="rgroup"><div class="smt-ro" data-o="ro"></div><div class="rcap">Pre-trade risk</div></div>
      <div class="rgroup"><div class="rrow"><button class="rbig buy" data-a="buy"><span>▲</span>Buy sim</button><button class="rbig sell" data-a="sell"><span>▼</span>Sell sim</button><button class="rbig" data-a="flat" title="Close every open sim at market (Esc)"><span>⏹</span>Flatten</button><button class="rbig" data-a="win" title="Full ticket, prop guard, blotter, stats and CSV"><span>📋</span>Blotter</button></div><div class="rcap">Sim entries · B / S / Esc (paper only)</div></div>
      <div class="rgroup"><div class="rcol"><button class="smt-sm smt-pb" data-a="planBuy" title="Draggable BUY ticket on the chart: move entry (limit / stop), SL and TP, then ▶ Place or Enter">📐 Plan buy</button><button class="smt-sm smt-ps" data-a="planSell" title="Draggable SELL ticket on the chart">📐 Plan sell</button><button class="smt-sm" data-a="sndToggle" data-o="snd" title="Sounds and voice on fills, wins and losses"></button></div><div class="rcap">Chart ticket · drag lines</div></div>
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
        ${field('or $ amount (notional)', ni('amtUsd'), 'Size worked out from a $ amount: amount ÷ price ÷ point value (rounded down to the size step). Empty / 0 = use Size')}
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
        <div class="smt-h">Trade management (new sims)</div>
        ${field('Stop → break-even at +R', ni('beR', '0.25'), 'Once the sim is this many R in profit the stop moves to break-even after fees (0 = off)')}
        ${field('Trailing stop (ticks)', ni('trailTicks', '1'), 'Once in profit by this many ticks the stop trails the best price by them (0 = off)')}
        ${field('Partial take-profit at +R', ni('partR', '0.25'), 'Close part of the sim at this many R (0 = off)')}
        ${field('Partial size %', ni('partPct', '5'), 'Share of the sim closed at the partial (1–99)')}
        ${field('Plan: keep $ SL when the stop moves', '<input data-k="fixRisk" type="checkbox">', 'Dragging the plan\'s stop resizes it so a stop-out still loses the $ SL')}
        <div class="smt-h">Sound &amp; voice</div>
        ${field('Sounds (fill, win, loss, BE…)', '<input data-k="sound" type="checkbox">')}
        ${field('Voice ("Trade won, plus 25 dollars")', '<input data-k="voice" type="checkbox">')}
        ${field('Volume', '<input data-k="vol" type="range" min="0" max="1" step="0.05">')}
        <div class="smt-f"><span>Test</span><span><button data-a="sndWin">🔊 Win</button> <button data-a="sndLoss">🔊 Loss</button></span></div>
      </div>
      <div class="smt-out">
        <div data-o="ticket"></div>
        <div data-o="guard"></div>
        <div class="smt-act"><button class="smt-b" data-a="buy">▲ BUY SIM (B)</button><button class="smt-s" data-a="sell">▼ SELL SIM (S)</button><button class="smt-x" data-a="flat">Flatten all (Esc)</button></div>
        <div class="smt-act"><button class="smt-x" data-a="planBuy">📐 Plan buy on chart</button><button class="smt-x" data-a="planSell">📐 Plan sell on chart</button></div>
        <div class="smt-mut">Drag the SL / TP lines of an open sim on the chart (and a pending order's entry). ✕ on the line closes / cancels; BE moves the stop to break-even.</div>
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
    else if (e.key === 'Enter' && plan) planPlace();
    else if (e.key === 'Escape') {
      if (plan) planCancel();
      else if (!store.trades.some((t) => t.closedAt === undefined)) return;
      else flatten();
    } else return;
    e.preventDefault();
  });

  // ── Chart: position boxes for open / pending sims and the plan, with draggable entry / SL / TP ──
  type Which = 'entry' | 'stop' | 'target';
  interface Grab {
    y: number;
    t: SimTrade;
    which: Which;
  }
  interface Pill {
    x: number;
    y: number;
    w: number;
    h: number;
    act: 'close' | 'place' | 'cancelPlan' | 'be';
    t?: SimTrade;
  }
  let grabs: Grab[] = [];
  /** Box bodies of the plan / pending orders: grabbed inside, the whole bracket moves. */
  let bodies3d: Array<{ x0: number; y0: number; y1: number; t: SimTrade }> = [];
  let pills: Pill[] = [];
  let drag: { g: Grab; snap: SimTrade; err?: string; moved: boolean; from?: number } | undefined;
  let hoverGrab: Grab | undefined;
  const chartTrades = (): SimTrade[] => {
    const sym = symbol();
    const list = store.trades.filter((x) => x.closedAt === undefined && x.symbol === sym);
    return plan && plan.symbol === sym ? [...list, plan] : list;
  };
  const rOf = (t: SimTrade, px: number) => {
    const r1 = t.risk0 ?? t.risk;
    return r1 > 0 ? simPnlAt(t, px) / r1 : NaN;
  };
  const fmtR = (r: number) => (Number.isFinite(r) ? `${r >= 0 ? '+' : ''}${r.toFixed(2)}R` : '');
  const pill = (g: CanvasRenderingContext2D, x: number, y: number, text: string, bg: string, fg: string, act: Pill['act'], t?: SimTrade) => {
    const w = g.measureText(text).width + 10;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x, y - 8, w, 16, 3);
    if (!g.roundRect) g.rect(x, y - 8, w, 16);
    g.fill();
    g.fillStyle = fg;
    g.fillText(text, x + 5, y + 4);
    pills.push({ x, y: y - 8, w, h: 16, act, t });
    return w;
  };
  /** Solid, bevelled (3D) profit / loss box with its $ amount in the middle. */
  const box3d = (g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, rgb: [number, number, number], amount: string, caption: string) => {
    if (!(w > 2) || !(h > 1)) return;
    const [r, gg, b] = rgb;
    const c = (a: number, k = 1) => `rgba(${Math.round(r * k)},${Math.round(gg * k)},${Math.round(b * k)},${a})`;
    const grd = g.createLinearGradient(x, y, x, y + h);
    grd.addColorStop(0, c(0.42, 1.15));
    grd.addColorStop(0.5, c(0.3));
    grd.addColorStop(1, c(0.4, 0.6));
    g.fillStyle = grd;
    g.fillRect(x, y, w, h);
    // Depth: a lit top / left edge, a dark bottom / right edge and an extruded side face.
    const d = Math.min(6, h / 4, w / 10);
    g.fillStyle = c(0.55, 0.45);
    g.fillRect(x + w - d, y + d, d, h - d);
    g.fillStyle = c(0.5, 0.4);
    g.fillRect(x + d, y + h - d, w - d, d);
    g.fillStyle = 'rgba(255,255,255,0.18)';
    g.fillRect(x, y, w, Math.max(1, d / 2));
    g.fillRect(x, y, Math.max(1, d / 2), h);
    g.strokeStyle = c(0.9);
    g.lineWidth = 1;
    g.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    // The amount, big, when the box is tall enough.
    if (h >= 18 && w >= 70) {
      g.save();
      const fs = Math.max(11, Math.min(24, h * 0.42));
      g.font = `bold ${fs}px ui-sans-serif, system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      const cx = x + w * 0.42;
      const cy = y + h / 2 + (h >= 40 ? -6 : 0);
      g.fillStyle = 'rgba(0,0,0,0.55)';
      g.fillText(amount, cx + 1.5, cy + 1.5);
      g.fillStyle = '#fff';
      g.fillText(amount, cx, cy);
      if (h >= 40) {
        g.font = 'bold 10px ui-sans-serif, system-ui, sans-serif';
        g.fillStyle = 'rgba(255,255,255,0.85)';
        g.fillText(caption, cx, cy + fs / 2 + 8);
      }
      g.restore();
    }
  };
  const prevOverlay = chart.overlay;
  chart.overlay = (g, t) => {
    prevOverlay?.(g, t);
    grabs = [];
    pills = [];
    bodies3d = [];
    const list = S.lines ? chartTrades() : plan ? [plan] : [];
    const p = price();
    const top = t.priceTop ?? 0;
    g.save();
    g.font = '11px ui-monospace, Consolas, monospace';
    for (const tr of list) {
      const isPlan = tr === plan;
      const long = tr.side === 'long';
      const yE = t.pToY(tr.entry);
      const yS = t.pToY(tr.stop);
      const yT = t.pToY(tr.target);
      if (![yE, yS, yT].every(Number.isFinite)) continue;
      // Box: from the fill (or the last 30 % of the plot for a plan / pending order) to the right edge.
      let x0 = isPlan || tr.pending ? t.plotRight * 0.7 : t.tsToX(tr.openedAt);
      if (!Number.isFinite(x0) || x0 > t.plotRight - 40) x0 = t.plotRight - 40;
      x0 = Math.max(0, x0);
      const clipY = (y: number) => Math.max(top, Math.min(t.priceBottom, y));
      if (isPlan || tr.pending) bodies3d.push({ x0, y0: clipY(Math.min(yS, yT)), y1: clipY(Math.max(yS, yT)), t: tr });
      const win = simPnlAt(tr, tr.target);
      const loss = tr.risk;
      box3d(g, x0, clipY(Math.min(yE, yT)), t.plotRight - x0, Math.abs(clipY(yT) - clipY(yE)), [38, 166, 154], `+${usd(win)}`, `TARGET  ${fmtR(rOf(tr, tr.target))}`);
      box3d(g, x0, clipY(Math.min(yE, yS)), t.plotRight - x0, Math.abs(clipY(yS) - clipY(yE)), loss >= 0 ? [239, 83, 80] : [242, 183, 5], `${loss >= 0 ? '−' : '+'}${usd(Math.abs(loss))}`, loss >= 0 ? (tr.stopTag === 'trail' ? 'TRAIL STOP' : tr.stopTag === 'be' ? 'BREAK-EVEN' : 'STOP LOSS') : 'LOCKED IN');
      // Open sims: shade the running P&L between the entry and the price.
      if (!isPlan && !tr.pending && p !== undefined) {
        const yP = t.pToY(p);
        const up = simPnlAt(tr, p) >= 0;
        g.fillStyle = up ? 'rgba(38,166,154,0.22)' : 'rgba(239,83,80,0.22)';
        g.fillRect(x0, clipY(Math.min(yE, yP)), t.plotRight - x0, Math.abs(clipY(yP) - clipY(yE)));
      }
      const u = p !== undefined && !isPlan && !tr.pending ? simPnlAt(tr, p) : NaN;
      const kind = isPlan ? `PLAN ${sideWord(tr)} ${simOrderFor(tr.side, tr.entry, p, tr.tick).toUpperCase()}` : `SIM ${sideWord(tr)}${orderWord(tr)}`;
      const rr = tr.risk > 0 ? simPnlAt(tr, tr.target) / tr.risk : NaN;
      const lines: Array<[Which, number, string, string, boolean]> = [
        ['entry', yE, '#f2b705', `${kind} ${n(tr.size, 4)} @ ${pxf(tr.entry, tr.tick)}${Number.isFinite(u) ? `  ${sgn(u)} ${fmtR(rOf(tr, p!))}` : `  R:R ${n(rr, 2)}`}`, false],
        ['stop', yS, '#ef5350', `${tr.stopTag === 'trail' ? 'TRAIL' : tr.stopTag === 'be' ? 'BE' : 'SL'} ${pxf(tr.stop, tr.tick)}  ${tr.risk >= 0 ? '−' : '+'}${usd(Math.abs(tr.risk))}${tr.risk0 && Math.abs(tr.risk - tr.risk0) > 0.005 ? ` (${fmtR(-tr.risk / tr.risk0)})` : ''}`, true],
        ['target', yT, '#26a69a', `TP ${pxf(tr.target, tr.tick)}  +${usd(simPnlAt(tr, tr.target))}  ${fmtR(rOf(tr, tr.target))}`, true],
      ];
      for (const [which, yy, color, label, dashed] of lines) {
        const y = Math.round(yy) + 0.5;
        if (y < top || y > t.priceBottom) continue;
        const movable = which !== 'entry' || isPlan || !!tr.pending;
        const hot = (drag && drag.g.t === tr && drag.g.which === which) || (hoverGrab && hoverGrab.t === tr && hoverGrab.which === which);
        g.strokeStyle = color;
        g.setLineDash(dashed ? [6, 4] : []);
        g.lineWidth = hot ? 2 : 1;
        g.beginPath();
        g.moveTo(isPlan || tr.pending ? x0 : 0, y);
        g.lineTo(t.plotRight, y);
        g.stroke();
        g.setLineDash([]);
        const text = `${movable ? '⇕ ' : ''}${label}`;
        const w = g.measureText(text).width + 8;
        const lx = Math.max(2, t.plotRight - w - 4);
        g.fillStyle = color;
        g.fillRect(lx, y - 8, w, 16);
        g.fillStyle = '#111';
        g.fillText(text, lx + 4, y + 4);
        if (movable) grabs.push({ y, t: tr, which });
        if (which === 'entry') {
          // Buttons left of the entry label.
          let px = lx - 4;
          const put = (txt: string, bg: string, fg: string, act: Pill['act']) => {
            const pw = g.measureText(txt).width + 10;
            px -= pw + 3;
            pill(g, px, y, txt, bg, fg, act, tr);
          };
          if (isPlan) {
            put('✕', '#444', '#fff', 'cancelPlan');
            put('▶ Place', long ? '#1b5e20' : '#7f1d1d', '#fff', 'place');
          } else {
            put('✕', '#444', '#fff', 'close');
            if (!tr.pending && !tr.beDone && p !== undefined && (long ? 1 : -1) * (p - simBreakeven(tr)) > 0) put('BE', '#f2b705', '#111', 'be');
          }
        }
      }
    }
    // WIN / LOSS banner (fades over 3 s).
    if (banner) {
      const age = Date.now() - banner.t;
      if (age > 3000) banner = undefined;
      else {
        const a = age < 2200 ? 1 : 1 - (age - 2200) / 800;
        g.globalAlpha = Math.max(0, a);
        g.font = 'bold 22px ui-sans-serif, system-ui, sans-serif';
        const w = g.measureText(banner.text).width + 28;
        const x = Math.max(4, (t.plotRight - w) / 2);
        const y = top + 18;
        g.fillStyle = 'rgba(0,0,0,0.72)';
        g.fillRect(x, y, w, 36);
        g.strokeStyle = banner.color;
        g.lineWidth = 2;
        g.strokeRect(x + 1, y + 1, w - 2, 34);
        g.fillStyle = banner.color;
        g.fillText(banner.text, x + 14, y + 25);
        g.globalAlpha = 1;
        app.dirty = true; // keep repainting while it fades
      }
    }
    g.restore();
  };

  // Drag: mouse, pen and touch (pointer events). Captured before the chart's own pan / the touch pan.
  const cv = chart.element;
  const local = (e: { clientX: number; clientY: number }) => {
    const r = cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const grabAt = (x: number, y: number, slop: number): Grab | undefined => {
    const tr = chart.transform;
    if (!tr || x > tr.plotRight) return undefined;
    let best: Grab | undefined;
    for (const gr of grabs) if (Math.abs(gr.y - y) <= slop && (!best || Math.abs(gr.y - y) < Math.abs(best.y - y))) best = gr;
    return best;
  };
  const bodyAt = (x: number, y: number) => {
    const tr = chart.transform;
    if (!tr || x > tr.plotRight) return undefined;
    return bodies3d.find((b) => x >= b.x0 && y >= b.y0 && y <= b.y1);
  };
  const pillAt = (x: number, y: number) => pills.find((q) => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h);
  const levelFields = (t: SimTrade) => ({ entry: t.entry, stop: t.stop, target: t.target, best: t.best, worst: t.worst, risk: t.risk, risk0: t.risk0, stop0: t.stop0, order: t.order, stopTag: t.stopTag, size: t.size, fees: t.fees });
  cv.addEventListener(
    'pointerdown',
    (e) => {
      if (chart.toolActive || e.button !== 0) return;
      const { x, y } = local(e);
      unlockSimAudio();
      const pl = pillAt(x, y);
      if (pl) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (pl.act === 'place') planPlace();
        else if (pl.act === 'cancelPlan') planCancel();
        else if (pl.act === 'be' && pl.t) {
          const last = lastOf(pl.t);
          const r = last === undefined ? { ok: false, error: 'No price.' } : simToBreakeven(pl.t, last);
          simCue(r.ok ? 'be' : 'warn', sndCfg(), r.ok ? 'Stop moved to break even' : undefined);
          save();
          say(r.ok ? `🛡 ${pl.t.symbol} stop → break-even ${pxf(pl.t.stop, pl.t.tick)}` : `⚠ ${r.error}`);
        } else if (pl.act === 'close' && pl.t) {
          const t = pl.t;
          const wasPending = !!t.pending;
          if (closeOne(t)) {
            save();
            if (wasPending) {
              simCue('cancel', sndCfg(), 'Order cancelled');
              say(`Cancelled ${sideWord(t)} order ${t.symbol}.`);
            } else {
              announce(t);
              say(`Closed ${t.symbol} ${sideWord(t)} ${sgn(t.pnl ?? 0)} (${(t.r ?? 0).toFixed(2)}R)`);
            }
          }
        }
        app.dirty = true;
        return;
      }
      const gr = grabAt(x, y, e.pointerType === 'touch' ? 14 : 6);
      const tf = chart.transform;
      const body = !gr && tf ? bodyAt(x, y) : undefined;
      if (!gr && !body) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      drag = gr ? { g: gr, snap: { ...gr.t }, moved: false } : { g: { y, t: body!.t, which: 'entry' }, snap: { ...body!.t }, moved: false, from: tf!.yToP(y) };
      try {
        cv.setPointerCapture(e.pointerId);
      } catch {
        /* not capturable */
      }
      cv.style.cursor = 'ns-resize';
      app.dirty = true;
    },
    true,
  );
  // The chart pans on mousedown and touch.ts on touchstart: keep both off while a line is held.
  const swallow = (e: Event) => {
    if (!drag) return;
    e.stopImmediatePropagation();
    if (e.cancelable) e.preventDefault();
  };
  cv.addEventListener('mousedown', swallow, true);
  cv.addEventListener('touchstart', swallow, { capture: true, passive: false });
  cv.addEventListener('touchmove', swallow, { capture: true, passive: false });
  window.addEventListener(
    'pointermove',
    (e) => {
      const { x, y } = local(e);
      if (!drag) {
        if (e.target !== cv || chart.toolActive) return;
        const h = pillAt(x, y) ? undefined : grabAt(x, y, 6);
        const overPill = !!pillAt(x, y);
        const overBody = !h && !overPill && !!bodyAt(x, y);
        if (h !== hoverGrab) {
          hoverGrab = h;
          app.dirty = true;
        }
        if (h || overPill || overBody) {
          cv.style.cursor = overPill ? 'pointer' : overBody ? 'move' : 'ns-resize';
          cv.dataset.simCur = '1';
        } else if (cv.dataset.simCur) {
          cv.style.cursor = '';
          delete cv.dataset.simCur;
        }
        return;
      }
      const tr = chart.transform;
      if (!tr) return;
      e.preventDefault();
      const t = drag.g.t;
      const tmp: SimTrade = { ...drag.snap };
      const yp = tr.yToP(Math.max(tr.priceTop ?? 0, Math.min(tr.priceBottom, y)));
      // Box body: the bracket moves by how far the pointer moved.
      const to = drag.from !== undefined ? drag.snap.entry + (yp - drag.from) : yp;
      const r = simMove(tmp, drag.g.which, to, t === plan || t.pending ? price() : lastOf(t));
      if (!r.ok) {
        drag.err = r.error;
        return;
      }
      drag.err = undefined;
      // The plan keeps its $ risk while its stop moves: the size follows the stop distance.
      if (t === plan && S.fixRisk && drag.g.which === 'stop') {
        const sz = simSizeForRisk(S.slUsd, Math.abs(tmp.entry - tmp.stop), tmp.pv, planStep, S.feePerSide);
        if (sz > 0) {
          tmp.size = sz;
          tmp.fees = r12(2 * Math.max(0, S.feePerSide) * sz);
          tmp.risk = tmp.risk0 = simRiskAt(tmp, tmp.stop);
        }
      }
      const before = levelFields(t);
      Object.assign(t, levelFields(tmp));
      if (JSON.stringify(before) !== JSON.stringify(levelFields(t))) {
        drag.moved = true;
        app.dirty = true;
        chart.invalidate();
      }
    },
    { passive: false },
  );
  const endDrag = () => {
    if (!drag) return;
    const d = drag;
    drag = undefined;
    cv.style.cursor = '';
    const t = d.g.t;
    app.dirty = true;
    if (d.err && !d.moved) {
      simCue('warn', sndCfg());
      return say(`⚠ ${d.err}`);
    }
    if (!d.moved) return;
    if (t !== plan) save();
    simCue('move', sndCfg());
    const what = d.from !== undefined ? `box moved · entry ${pxf(t.entry, t.tick)} · SL ${pxf(t.stop, t.tick)} · TP ${pxf(t.target, t.tick)}` : d.g.which === 'entry' ? `entry ${pxf(t.entry, t.tick)}` : d.g.which === 'stop' ? `stop ${pxf(t.stop, t.tick)} (${t.risk >= 0 ? 'risk' : 'locks'} ${usd(Math.abs(t.risk))})` : `target ${pxf(t.target, t.tick)} (+${usd(simPnlAt(t, t.target))})`;
    say(`${t === plan ? '📐 Plan' : `${t.symbol} ${sideWord(t)}${orderWord(t)}`}: ${what}${t === plan && S.fixRisk && d.g.which === 'stop' ? ` · size ${n(t.size, 4)}` : ''}${d.err ? ` · ⚠ ${d.err}` : ''}`);
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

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
    if (p !== undefined && store.trades.some((x) => x.closedAt === undefined && x.symbol === sym)) onEvents(simStep(store.trades, sym, p, p, Date.now()));
    // A plan follows the chart: dropped when the symbol changes.
    if (plan && plan.symbol !== sym) {
      plan = undefined;
      app.dirty = true;
    }
    const visible = (pane && !pane.hidden) || bodies.size > 0;
    if (!visible) return;
    const anyOpen = store.trades.some((x) => x.closedAt === undefined);
    const k = `${sym}|${feedKind()}|${p}|${anyOpen ? Date.now() >> 10 : ''}|${flash}|${plan ? `${plan.entry}|${plan.stop}|${plan.target}|${plan.size}` : ''}`;
    if (k === lastKey) return;
    lastKey = k;
    render();
  }, 700);
  // Audio starts suspended until a gesture: any click / key on the page unlocks the sim sounds.
  document.addEventListener('pointerdown', unlockSimAudio, { capture: true, passive: true });
  document.addEventListener('keydown', unlockSimAudio, { capture: true, passive: true });
  render(true);
}
