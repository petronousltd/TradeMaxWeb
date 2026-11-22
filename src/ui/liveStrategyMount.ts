/**
 * Strategy tab → Creamer process on LIVE data, with alerts and a paper monitor.
 *
 *  - Data status: LIVE (venue, last-trade age) / SIMULATED (synthetic, CSV replay) / STALE / STOPPED, with an
 *    alert when a live feed goes quiet and when it recovers.
 *  - Fits the strategy to the instrument being traded: the participation filter can follow the market
 *    (percentile of recent bar volume, so "high participation" means the same thing on BTC 1m as on MNQ 5m),
 *    and the trade window has session presets (NY open, London open, Asia, all day). Changes apply to the
 *    running strategy at once — no restart.
 *  - Alerts: every Creamer stage (zone armed, absorption, dominance shift, ENTRY, fill, breakeven, exit)
 *    goes through the Setups notifier (toast, sound, desktop notification, optional Discord/Telegram/webhook,
 *    quiet hours) with the instrument in the title.
 *  - Paper monitor: the open paper position marked to the live price ($ and R, distance to stop/target),
 *    today's paper results (trades, win rate, net R / $, drawdown, equity curve) and recent fills, for every
 *    paper source that uses the paper broker (Creamer, Setups "Paper trade", TradingView alerts, exec algos).
 *    PAPER ONLY: fills are simulated on the live trade stream; no order is sent to any exchange or broker.
 *
 * Usage:
 *   import { mountLiveStrategy } from './ui/liveStrategyMount';
 *   mountLiveStrategy({ app });
 */
import './liveStrategy.css';
import type { OrderflowApp } from '../app';
import type { Fill, Position } from '../exec/paper';
import type { StrategyEvent } from '../strategy/creamer';
import { Notifier } from '../setups/notify';
import type { EngineEventType } from '../setups/engine';
import { tfLabel as coreTfLabel } from '../core/timeframes';

// ── Pure helpers (tested) ───────────────────────────────────────────────────

/** p-th quantile (0..1) of the values, linear interpolation; NaN for an empty list. */
export function percentile(values: readonly number[], p: number): number {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const i = Math.min(v.length - 1, Math.max(0, p * (v.length - 1)));
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return v[lo] + (v[hi] - v[lo]) * (i - lo);
}

/**
 * Participation threshold that follows the market: the given percentile of the last `lookback` closed bars'
 * volume. Creamer's 20k-contract MNQ filter keeps roughly the busier ~40% of opening-hour bars; p60 of
 * recent bars is the instrument-neutral equivalent. Rounded to 2 significant digits.
 */
export function autoParticipation(volumes: readonly number[], pct = 0.6, lookback = 100): number {
  const v = percentile(volumes.slice(-lookback), pct);
  if (!Number.isFinite(v) || v <= 0) return NaN;
  return Number(v.toPrecision(2));
}

/** Session presets for the trade window, in New York time (the strategy's time zone). */
export const WINDOW_PRESETS: Array<{ id: string; label: string; start: string; minutes: number }> = [
  { id: 'ny-open', label: 'NY open (09:30 + 90 min)', start: '09:30', minutes: 90 },
  { id: 'ny-session', label: 'NY session (09:30–16:00)', start: '09:30', minutes: 390 },
  { id: 'london-open', label: 'London open (03:00–06:00 NY)', start: '03:00', minutes: 180 },
  { id: 'asia', label: 'Asia (19:00–23:00 NY)', start: '19:00', minutes: 240 },
  { id: 'all', label: 'All day (24 h)', start: '00:00', minutes: 1440 },
];

export function presetFor(start: string, minutes: number): string {
  return WINDOW_PRESETS.find((p) => p.start === start && p.minutes === minutes)?.id ?? 'custom';
}

/** Which notification a Creamer event is (undefined = log only). */
export function classifyCreamer(e: Pick<StrategyEvent, 'level' | 'text'>): { type: EngineEventType; title: string } | undefined {
  const t = e.text;
  if (e.level === 'signal') {
    if (/zone reached/i.test(t)) return { type: 'forming', title: 'Zone reached — armed' };
    if (/^Absorption/i.test(t)) return { type: 'forming', title: 'Absorption at the zone' };
    if (/Dominance shifted/i.test(t)) return { type: 'forming', title: 'Dominance shifted — entry next' };
    return undefined;
  }
  if (e.level === 'trade') {
    if (/^ENTRY/.test(t)) return { type: 'triggered', title: /LONG/.test(t) ? 'ENTRY LONG' : 'ENTRY SHORT' };
    if (/^Filled/.test(t)) return { type: 'filled', title: 'Paper fill' };
    if (/^EXIT/.test(t)) {
      const r = Number(/(-?\d+(?:\.\d+)?)R/.exec(t)?.[1]);
      return { type: Number.isFinite(r) && r < 0 ? 'lost' : 'won', title: Number.isFinite(r) ? `EXIT ${r >= 0 ? '+' : ''}${r.toFixed(2)}R` : 'EXIT' };
    }
    if (/breakeven/i.test(t)) return { type: 'be', title: 'Stop → breakeven' };
    if (/Failed to reclaim/i.test(t)) return { type: 'closed', title: 'Value not reclaimed — exiting' };
    return undefined;
  }
  if (e.level === 'warn' && /Trading locked/i.test(t)) return { type: 'lost', title: 'Trading locked' };
  return undefined;
}

export interface Mark {
  /** Unrealised P&L in currency. */
  pnl: number;
  /** Unrealised R multiple. */
  r: number;
  /** Price distance to the stop / target (positive = room left). */
  toStop: number;
  toTarget?: number;
}

/** Marks an open position to `price`. */
export function markToMarket(pos: Pick<Position, 'side' | 'qty' | 'entry' | 'stop' | 'target' | 'risk'>, price: number, pointValue: number): Mark {
  const dir = pos.side === 'long' ? 1 : -1;
  const pts = (price - pos.entry) * dir;
  return {
    pnl: pts * pos.qty * pointValue,
    r: pos.risk > 0 ? pts / pos.risk : 0,
    toStop: (price - pos.stop) * dir,
    toTarget: pos.target === undefined ? undefined : (pos.target - price) * dir,
  };
}

export interface LedgerEntry {
  ts: number;
  kind: Fill['kind'];
  side: Fill['side'];
  price: number;
  qty: number;
  r?: number;
  pnl?: number;
  symbol: string;
  source: string;
}

export interface DayStats {
  trades: number;
  wins: number;
  netR: number;
  netPnl: number;
  maxDd: number;
  equity: number[];
}

/** Results of the exits in `entries` (in time order). */
export function dayStats(entries: readonly LedgerEntry[]): DayStats {
  let peak = 0;
  let eq = 0;
  const s: DayStats = { trades: 0, wins: 0, netR: 0, netPnl: 0, maxDd: 0, equity: [0] };
  for (const e of entries) {
    if (e.kind === 'entry') continue;
    s.trades++;
    if ((e.pnl ?? 0) > 0) s.wins++;
    s.netR += e.r ?? 0;
    s.netPnl += e.pnl ?? 0;
    eq += e.pnl ?? 0;
    peak = Math.max(peak, eq);
    s.maxDd = Math.max(s.maxDd, peak - eq);
    s.equity.push(eq);
  }
  return s;
}

// ── Mount ───────────────────────────────────────────────────────────────────

const K_LEDGER = 'trademax.paperLedger.v1';
const K_PREFS = 'trademax.liveStrategy.v1';
const SIM = /synthetic|replay|csv/i;

interface Prefs {
  autoPart: boolean;
  alerts: boolean;
  staleSec: number;
}

function loadJson<T extends object>(k: string, d: T): T {
  try {
    const v = localStorage.getItem(k);
    return v ? { ...d, ...(JSON.parse(v) as T) } : d;
  } catch {
    return d;
  }
}

function saveJson(k: string, v: unknown): void {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;


/** HTML-escapes text inserted with innerHTML (symbols and account ids come from feeds / brokers). */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export function mountLiveStrategy(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const pane = $('strategyTab');
  if (!pane) return;
  const notifier = new Notifier({ pushEvent: (e) => app.pushEvent(e) });
  const prefs = loadJson<Prefs>(K_PREFS, { autoPart: true, alerts: true, staleSec: 45 });
  let ledger = loadJson<{ v: LedgerEntry[] }>(K_LEDGER, { v: [] }).v;
  // LIVE fills (Live trading panel) arrive as events with source 'LIVE …' and share this ledger.
  window.addEventListener('trademax:ledger-append', (ev) => {
    const e = (ev as CustomEvent<LedgerEntry>).detail;
    if (!e || typeof e.ts !== 'number') return;
    ledger = loadJson<{ v: LedgerEntry[] }>(K_LEDGER, { v: [] }).v;
    ledger.push(e);
    if (ledger.length > 1000) ledger = ledger.slice(-1000);
    saveJson(K_LEDGER, { v: ledger });
  });

  const h3 = pane.querySelector('h3')!;
  h3.textContent = 'Strategy — TM Creamer process (paper, live data)';

  // ── Data status ──
  const status = document.createElement('div');
  status.className = 'ls-data';
  h3.after(status);

  // ── Extra controls under the form ──
  const form = pane.querySelector<HTMLElement>('.form')!;
  const extra = document.createElement('div');
  extra.className = 'form ls-extra';
  extra.innerHTML = `
    <label>Session <select id="lsWindow">${WINDOW_PRESETS.map((p) => `<option value="${p.id}">${p.label}</option>`).join('')}<option value="custom">Custom (Window fields)</option></select></label>
    <label title="Participation follows the market: 60th percentile of the last 100 bars' volume (instrument-neutral version of Creamer's 20k-contract filter)">
      <span><input type="checkbox" id="lsAutoPart" ${prefs.autoPart ? 'checked' : ''}/> Auto participation</span><span class="ls-note" id="lsPartNote"></span></label>
    <label><span><input type="checkbox" id="lsAlerts" ${prefs.alerts ? 'checked' : ''}/> Alerts &amp; notifications</span>
      <span><button id="lsDesktop" title="Allow Windows desktop notifications">🔔 Desktop</button> <button id="lsTest" title="Send a test alert">Test</button></span></label>`;
  form.after(extra);

  // ── Paper monitor ──
  const mon = document.createElement('div');
  mon.className = 'ls-mon';
  mon.innerHTML = `<h4>Paper monitor <span class="ls-note">live mark-to-market · all paper trades</span></h4>
    <div id="lsPos" class="ls-pos"></div>
    <div id="lsDay" class="ls-day"></div>
    <canvas id="lsEq" class="ls-eq"></canvas>
    <table class="ls-fills" id="lsFills"></table>
    <div class="ls-foot">Paper only — fills are simulated on the live trade stream; no order is sent to any exchange or broker.
      <button id="lsClear" title="Clear the paper ledger">Clear ledger</button></div>`;
  ($('stats') ?? extra).after(mon);

  const winSel = $<HTMLSelectElement>('lsWindow')!;
  const winStart = $<HTMLInputElement>('winStart')!;
  const winMin = $<HTMLInputElement>('winMin')!;
  const part = $<HTMLInputElement>('participation')!;
  const autoCb = $<HTMLInputElement>('lsAutoPart')!;
  const partNote = $('lsPartNote')!;
  let lastPartBars = -1;

  const savePrefs = () => saveJson(K_PREFS, prefs);
  const syncWinSel = () => (winSel.value = presetFor(winStart.value, Number(winMin.value)));

  /** Pushes the form's strategy settings into the running engine (they used to apply only on the next Start). */
  const applyLive = () => {
    const s = app.strategy;
    if (!s) return;
    s.cfg.tradeWindowStart = winStart.value;
    s.cfg.tradeWindowMinutes = Number(winMin.value) || 90;
    if (!autoCb.checked) s.cfg.participationMin = Number(part.value) || 0;
    s.cfg.requireOutsideValue = $<HTMLInputElement>('outsideVa')!.checked;
    s.cfg.bias = $<HTMLSelectElement>('bias')!.value as typeof s.cfg.bias;
    s.cfg.gamma = $<HTMLSelectElement>('gamma')!.value as typeof s.cfg.gamma;
  };
  for (const id of ['winStart', 'winMin', 'outsideVa', 'bias', 'gamma'])
    $(id)?.addEventListener('change', () => {
      syncWinSel();
      applyLive();
    });
  part.addEventListener('change', () => {
    autoCb.checked = prefs.autoPart = false;
    savePrefs();
    partNote.textContent = 'manual';
    applyLive();
  });
  winSel.addEventListener('change', () => {
    const p = WINDOW_PRESETS.find((x) => x.id === winSel.value);
    if (!p) return;
    winStart.value = p.start;
    winMin.value = String(p.minutes);
    applyLive();
  });
  autoCb.addEventListener('change', () => {
    prefs.autoPart = autoCb.checked;
    savePrefs();
    lastPartBars = -1;
    if (!autoCb.checked) applyLive();
  });
  $<HTMLInputElement>('lsAlerts')!.addEventListener('change', (e) => {
    prefs.alerts = (e.target as HTMLInputElement).checked;
    savePrefs();
  });
  $('lsDesktop')!.addEventListener('click', async () => {
    const r = await notifier.requestDesktop();
    if (r === 'granted') {
      notifier.settings.desktop = true;
      notifier.save();
    }
    $('lsDesktop')!.textContent = r === 'granted' ? '🔔 On' : '🔕 Blocked';
  });
  $('lsTest')!.addEventListener('click', () =>
    notifier.custom({ type: 'triggered', title: `TM Creamer · ${app.feed?.symbol ?? '—'}`, text: 'test alert', tag: 'creamer-test', ts: Date.now(), source: 'TM Creamer' }),
  );
  $('lsClear')!.addEventListener('click', () => {
    ledger = [];
    saveJson(K_LEDGER, { v: ledger });
  });

  // 24/7 venues default to the all-day window; session markets (futures bridges, stocks, the NQ demo) to the NY open.
  const feedSel = $<HTMLSelectElement>('feed');
  const defaultWindow = () => {
    const k = feedSel?.value ?? '';
    const p = WINDOW_PRESETS.find((x) => x.id === (/^(synthetic|csv|ninja|apex|mt5|finnhub|alpaca)$/.test(k) ? 'ny-open' : 'all'))!;
    winStart.value = p.start;
    winMin.value = String(p.minutes);
    syncWinSel();
    applyLive();
  };
  feedSel?.addEventListener('change', defaultWindow);
  defaultWindow();

  // ── Strategy events → alerts; broker fills → ledger (re-bound when Start rebuilds them) ──
  let boundStrategy: unknown;
  let boundBroker: unknown;
  const label = () => `${app.feed?.symbol ?? '—'} ${coreTfLabel(app.cfg.timeframeMs)}`;

  const rebind = () => {
    if (app.strategy && app.strategy !== boundStrategy) {
      const strat = app.strategy;
      boundStrategy = strat;
      applyLive();
      lastPartBars = -1;
      strat.onEvent((e) => {
        if (!prefs.alerts || app.strategy !== strat) return;
        const c = classifyCreamer(e);
        if (!c) return;
        const sim = SIM.test(app.feed?.name ?? '') ? ' (simulated data)' : '';
        notifier.custom({ type: c.type, title: `TM Creamer · ${label()} · ${c.title}${sim}`, text: e.text, tag: `creamer-${c.type}`, ts: e.ts, source: 'TM Creamer' });
      });
    }
    if (app.broker && app.broker !== boundBroker) {
      const broker = app.broker;
      boundBroker = broker;
      broker.onFill((f) => {
        if (app.broker !== broker) return;
        const pv = app.cfg.risk.pointValue || 1;
        ledger = loadJson<{ v: LedgerEntry[] }>(K_LEDGER, { v: [] }).v; // other writers (LIVE fills) share the ledger
        ledger.push({
          ts: f.ts,
          kind: f.kind,
          side: f.side,
          price: f.price,
          qty: f.qty,
          r: f.r,
          pnl: f.points === undefined ? undefined : f.points * pv,
          symbol: app.feed?.symbol ?? '',
          source: f.reason ?? broker.position?.tag ?? 'paper',
        });
        if (ledger.length > 1000) ledger = ledger.slice(-1000);
        saveJson(K_LEDGER, { v: ledger });
      });
    }
  };

  // ── Live loop ──
  let staleWarned = false;
  const fmt = (x: number) => (Math.abs(x) >= 1000 ? x.toLocaleString(undefined, { maximumFractionDigits: 2 }) : Number(x.toPrecision(6)).toString());
  const money = (x: number) => `${x >= 0 ? '+' : '−'}$${Math.abs(x).toFixed(2)}`;

  let lastMonitorSig = '';
  const renderMonitor = () => {
    const pos = app.broker?.position;
    const px = app.lastTrade?.price;
    const pv = app.cfg?.risk?.pointValue || 1;
    const posEl = $('lsPos')!;
    if (pos && px !== undefined) {
      const m = markToMarket(pos, px, pv);
      const mins = Math.max(0, (Date.now() - pos.openedAt) / 60000);
      posEl.className = `ls-pos ${m.pnl >= 0 ? 'up' : 'dn'}`;
      posEl.innerHTML =
        `<b>${pos.side.toUpperCase()} ${pos.qty} ${esc(app.feed?.symbol ?? '')}</b> @ ${fmt(pos.entry)} · now ${fmt(px)} · ` +
        `<b>${money(m.pnl)}</b> (${m.r >= 0 ? '+' : ''}${m.r.toFixed(2)}R)<br>` +
        `SL ${fmt(pos.stop)} (${fmt(m.toStop)} away)${pos.target !== undefined ? ` · TP ${fmt(pos.target)} (${fmt(m.toTarget!)} to go)` : ''} · ${mins.toFixed(0)} min · ${esc(pos.tag || 'paper')}`;
    } else {
      posEl.className = 'ls-pos';
      posEl.textContent = 'Flat — no open paper position';
    }
    const day0 = new Date();
    day0.setHours(0, 0, 0, 0);
    // The day summary, equity curve and fills table only change with the ledger / gate / size: skip the redraw (and
    // its forced layout) on the ticks where nothing changed.
    const eqEl = $<HTMLCanvasElement>('lsEq')!;
    const lastE = ledger[ledger.length - 1];
    const sig = `${day0.getTime()}|${ledger.length}|${lastE?.ts ?? 0}|${lastE?.pnl ?? ''}|${app.risk?.blocked() ?? 'open'}|${eqEl.clientWidth}x${eqEl.clientHeight}`;
    if (sig === lastMonitorSig) return;
    lastMonitorSig = sig;
    const s = dayStats(ledger.filter((e) => e.ts >= day0.getTime()));
    $('lsDay')!.innerHTML =
      `Today: <b>${s.trades}</b> trades · win ${s.trades ? Math.round((s.wins / s.trades) * 100) : 0}% · ` +
      `<b class="${s.netPnl >= 0 ? 'up' : 'dn'}">${money(s.netPnl)}</b> (${s.netR >= 0 ? '+' : ''}${s.netR.toFixed(2)}R) · max DD $${s.maxDd.toFixed(2)}` +
      ` · risk gate ${app.risk?.blocked() ?? 'open'}`;
    drawEquity($<HTMLCanvasElement>('lsEq')!, s.equity);
    const recent = ledger.slice(-8).reverse();
    $('lsFills')!.innerHTML = recent.length
      ? `<tr><th>Time</th><th>Fill</th><th>Price</th><th>Qty</th><th>Result</th><th>Source</th></tr>` +
        recent
          .map(
            (e) =>
              `<tr><td>${new Date(e.ts).toLocaleTimeString()}</td><td>${esc(`${e.kind} ${e.side}`)}</td><td>${fmt(e.price)}</td><td>${esc(String(e.qty))}</td>` +
              `<td class="${(e.pnl ?? 0) >= 0 ? 'up' : 'dn'}">${e.pnl === undefined ? '' : `${money(e.pnl)}${e.r !== undefined ? ` ${e.r.toFixed(2)}R` : ''}`}</td><td>${esc(`${e.symbol} · ${e.source}`)}</td></tr>`,
          )
          .join('')
      : '<tr><td class="ls-note">No paper fills yet.</td></tr>';
  };

  const tick = () => {
    rebind();
    const feed = app.feed;
    const age = app.lastTrade ? (Date.now() - app.lastTrade.ts) / 1000 : Infinity;
    let cls = 'off';
    let text = 'Not connected';
    if (feed && app.status.state === 'live') {
      if (SIM.test(feed.name)) {
        cls = 'sim';
        text = `SIMULATED · ${feed.symbol}`;
      } else if (Number.isFinite(age) && age > prefs.staleSec) {
        cls = 'stale';
        text = `STALE · ${feed.symbol} · ${Math.round(age)}s`;
      } else {
        cls = 'live';
        text = `● LIVE · ${feed.symbol}${Number.isFinite(age) ? ` · ${Math.max(0, age).toFixed(0)}s` : ''}`;
      }
    } else if (feed && app.status.state === 'closed') {
      // Weekend / holiday: expected silence, not an outage — no stale alert.
      cls = 'closed';
      text = `CLOSED · ${feed.symbol}`;
    } else if (feed) {
      cls = app.status.state === 'error' ? 'stale' : 'off';
      text = `${app.status.state.toUpperCase()} — ${feed.name}${app.status.detail ? ` · ${app.status.detail}` : ''}`;
    }
    status.className = `ls-data ls-${cls}`;
    status.textContent = text;

    // Feed-quality alerts (once per outage).
    if (cls === 'stale' && !staleWarned) {
      staleWarned = true;
      if (prefs.alerts) notifier.custom({ type: 'lost', title: `Data feed stale · ${feed?.symbol ?? ''}`, text, tag: 'feed-stale', ts: Date.now(), source: 'TradeMax' });
    } else if (cls === 'live' && staleWarned) {
      staleWarned = false;
      if (prefs.alerts) notifier.custom({ type: 'filled', title: `Data feed back · ${feed?.symbol ?? ''}`, text, tag: 'feed-stale', ts: Date.now(), source: 'TradeMax' });
    }

    // Participation follows the market (recomputed once per closed bar).
    const bars = app.fp?.bars ?? [];
    if (autoCb.checked && app.strategy && bars.length > 20 && bars.length - 1 !== lastPartBars) {
      lastPartBars = bars.length - 1;
      const v = autoParticipation(bars.slice(0, -1).map((b) => b.volume));
      if (Number.isFinite(v)) {
        app.strategy.cfg.participationMin = v;
        part.value = String(v);
        partNote.textContent = `p60 of last ${Math.min(100, bars.length - 1)} bars`;
      }
    }
    renderMonitor();
  };

  setInterval(tick, 500);
  tick();
}

function drawEquity(c: HTMLCanvasElement, eq: number[]): void {
  const w = c.clientWidth;
  const h = c.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  if (c.width !== Math.round(w * dpr)) c.width = Math.round(w * dpr);
  if (c.height !== Math.round(h * dpr)) c.height = Math.round(h * dpr);
  const g = c.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  if (eq.length < 2) {
    g.fillStyle = '#a8957d';
    g.font = '10px system-ui, sans-serif';
    g.fillText('equity curve (today, $)', 6, h / 2 + 3);
    return;
  }
  const lo = Math.min(0, ...eq);
  const hi = Math.max(0, ...eq);
  const y = (v: number) => h - 4 - ((v - lo) / (hi - lo || 1)) * (h - 8);
  const x = (i: number) => (i / (eq.length - 1)) * (w - 4) + 2;
  g.strokeStyle = '#3a2a20';
  g.beginPath();
  g.moveTo(0, y(0));
  g.lineTo(w, y(0));
  g.stroke();
  g.strokeStyle = eq[eq.length - 1] >= 0 ? '#26a69a' : '#ef5350';
  g.lineWidth = 1.5;
  g.beginPath();
  eq.forEach((v, i) => (i ? g.lineTo(x(i), y(v)) : g.moveTo(x(i), y(v))));
  g.stroke();
}
