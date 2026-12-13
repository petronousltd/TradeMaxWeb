import { AppConfig, OrderflowApp } from '../app';
import { BacktestOptions, BacktestResult, expectancyObjective, monteCarlo, runBacktest, walkForward } from '../backtest';
import { Trade } from '../core/types';
import { Fill } from '../exec/paper';
import { MarketFeed } from '../feeds/feed';
import { parseTradesCsv } from '../feeds/replay';
import { SyntheticFeed } from '../feeds/synthetic';
import { AlertEngine, AlertRule } from '../workflow/alerts';
import { BRACKET_PRESETS, BracketManager, BracketPaperBroker } from '../workflow/brackets';
import { COMMON_MISTAKES, Grade, TradeJournal } from '../workflow/journal';
// Local calendar day, as the journal dashboard uses (the journal's UTC default put trades near midnight on another day).
import { dayKey as localDayKey } from '../journal/journalStats';
import { MarketRecorder, parseRecording, RecordingFeed } from '../workflow/recorder';
import { ChartView, fmt } from './chart';
import { maxOf, minOf } from '../core/arrayStats';

/**
 * Sidebar panels for the Phase 3/6 workflow: manual ATM trading, journal, alerts, backtesting, recorder,
 * plugins. Each panel is self-contained and hooks into the live feed through `onConnect`.
 */
export interface PanelContext {
  config(): AppConfig;
  startFeed(feed: MarketFeed): void;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const r2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : x > 0 ? '∞' : '—');
const cls = (x: number) => (x >= 0 ? 'pos' : 'neg');

function download(name: string, data: Blob | string, type = 'text/plain'): void {
  const blob = typeof data === 'string' ? new Blob([data], { type }) : data;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/** Pairs an entry fill with its exits; reports a round trip when the broker is flat again. */
function fillCollector(isFlat: () => boolean, done: (entry: Fill, exits: Fill[]) => void): (f: Fill) => void {
  let entry: Fill | undefined;
  let exits: Fill[] = [];
  return (f) => {
    if (f.kind === 'entry') {
      entry = f;
      exits = [];
      return;
    }
    if (!entry) return;
    exits.push(f);
    if (isFlat()) {
      done(entry, exits);
      entry = undefined;
    }
  };
}

export class Panels {
  private journal?: TradeJournal;
  private manual?: BracketManager;
  private recorder?: MarketRecorder;
  private readonly alerts: AlertEngine;
  private readonly seen = new WeakSet<object>();
  private lastBacktest?: BacktestResult;

  constructor(
    private readonly app: OrderflowApp,
    private readonly chart: ChartView,
    private readonly ctx: PanelContext,
  ) {
    this.alerts = new AlertEngine({
      sound: () => beep(),
      notify: (a) => notify(`TradeMax: ${a.name}`, a.message),
      onFired: (a) => app.pushEvent({ ts: a.ts, level: 'warn', text: `🔔 ${a.name}: ${a.message}` }),
      onWebhookResult: (a, r) => {
        if (!r.ok) app.pushEvent({ ts: a.ts, level: 'warn', text: `Webhook for "${a.name}" failed: ${r.error ?? r.status}` });
      },
    });
    app.onEvent((e) => this.alerts.onStrategyEvent(e));
    this.chart.extraLines = () => this.manualLines();

    void TradeJournal.open(undefined, { pointValue: ctx.config().risk.pointValue, dayKey: localDayKey }).then((j) => {
      this.journal = j;
      this.renderJournal();
    });
    this.mountTrade();
    this.mountJournal();
    this.mountAlerts();
    this.mountBacktest();
    this.mountTools();
    setInterval(() => this.tick(), 250);
  }

  /** Call after every app.connect(feed). */
  onConnect(feed: MarketFeed): void {
    // Manual ATM trading on the same tape (separate from the strategy's paper broker).
    const broker = new BracketPaperBroker(this.app.grid.rowSize, this.app.grid.rowSize * 0.25);
    this.manual = new BracketManager(broker);
    this.manual.onFill(fillCollector(() => !broker.position, (e, x) => this.journalRoundTrip(e, x, 'manual')));
    this.manual.onFill((f) => this.app.pushEvent({ ts: f.ts, level: 'trade', text: `Manual ${f.kind} ${f.side} ${f.qty} @ ${fmt(f.price)}` }));
    feed.onTrade((t) => {
      this.manual?.onTrade(t);
      this.alerts.onTrade(t);
    });
    // Strategy round trips → journal.
    const sb = this.app.broker;
    sb.onFill(fillCollector(() => !sb.position, (e, x) => this.journalRoundTrip(e, x, 'strategy')));
    // Recorder.
    if ($<HTMLInputElement>('recOn').checked) {
      this.recorder = new MarketRecorder({ symbol: feed.symbol, rowSizeHint: this.app.grid.rowSize });
      this.recorder.attach(feed);
    } else this.recorder = undefined;
  }

  // ── Trade (ATM brackets) ────────────────────────────────────────────────
  private mountTrade(): void {
    const sel = $<HTMLSelectElement>('atmTemplate');
    sel.innerHTML = Object.keys(BRACKET_PRESETS)
      .map((k) => `<option value="${k}">${esc(BRACKET_PRESETS[k].name ?? k)}</option>`)
      .join('');
    /** Market entry (or a limit entry at `limit`, from a DOM click) with the selected bracket. */
    const go = (side: 'long' | 'short', limit?: number) => {
      if (!this.manual) return alert('Start a feed first.');
      const qty = Number($<HTMLInputElement>('atmQty').value) || 1;
      const tpl = BRACKET_PRESETS[sel.value];
      // LIVE MANUAL / LIVE AUTO: a real order with the template's first stop/target as bridge-side SL/TP.
      const live = this.app.router?.for('manual');
      if (live?.isLive) {
        const px = limit ?? this.app.lastTrade?.price;
        if (px === undefined) return alert('No last price yet.');
        const tick = this.app.grid.rowSize;
        const dir = side === 'long' ? 1 : -1;
        const r = (x: number) => Number((Math.round(x / tick) * tick).toFixed(10));
        const stop = r(px - dir * tpl.stopTicks * tick);
        const target = tpl.targets[0] ? r(px + dir * tpl.targets[0].ticks * tick) : undefined;
        const err = live.enterChecked(side, qty, stop, target, `${limit !== undefined ? 'LMT' : 'ATM'} ${tpl.name ?? sel.value}`, limit);
        if (err) alert(`LIVE order not sent: ${err}`);
        return;
      }
      if (limit !== undefined) {
        if (this.manual.position || this.manual.working) return this.app.pushEvent({ ts: Date.now(), level: 'info', text: 'Manual: a position or working order is open — flatten or right-click the DOM to cancel first.' });
        this.manual.enterLimit(side, qty, tpl, limit, `LMT ${tpl.name ?? sel.value}`);
        this.app.pushEvent({ ts: Date.now(), level: 'trade', text: `Manual ${side === 'long' ? 'BUY' : 'SELL'} LIMIT ${qty} @ ${fmt(limit)} working (${tpl.name ?? sel.value})` });
        return;
      }
      this.manual.enter(side, qty, tpl);
    };
    $('atmBuy').addEventListener('click', () => go('long'));
    $('atmSell').addEventListener('click', () => go('short'));
    $('atmFlat').addEventListener('click', () => {
      const live = this.app.router?.for('manual');
      if (live?.isLive) live.flatten('manual flatten');
      this.manual?.flatten('manual flatten');
    });
    // DOM click-to-trade: left = limit order at that price (bid side buys, ask side sells), right = cancel the working order.
    document.addEventListener('trademax:dom-click', (e) => {
      const d = (e as CustomEvent<{ price: number; side: 'buy' | 'sell'; button: 'left' | 'right' }>).detail;
      if (!d) return;
      if (d.button === 'right') return this.cancelWorking();
      go(d.side === 'buy' ? 'long' : 'short', d.price);
    });
    this.mountLineDrag();
  }

  /** Cancels the working entry (paper and live). */
  private cancelWorking(): void {
    const lb = this.app.live.broker as { cancelPending?(): boolean } | undefined;
    const liveCancelled = this.app.router?.for('manual').isLive ? !!lb?.cancelPending?.() : false;
    const paperCancelled = this.manual?.cancelWorking() ?? false;
    if (liveCancelled || paperCancelled) this.app.pushEvent({ ts: Date.now(), level: 'info', text: `Manual: working ${liveCancelled ? 'LIVE ' : ''}order cancelled` });
  }

  /** Live (router 'manual') position and working entry, when LIVE is armed. */
  private liveState(): { pos?: { side: 'long' | 'short'; qty: number; entry: number; stop: number; target?: number }; working?: { side: 'long' | 'short'; qty: number; limit?: number } } {
    if (!this.app.router?.for('manual').isLive) return {};
    const lb = this.app.live.broker as { position?: { side: 'long' | 'short'; qty: number; entry: number; stop: number; target?: number }; working?: { side: 'long' | 'short'; qty: number; limit?: number } } | undefined;
    return { pos: lb?.position, working: lb?.working };
  }

  /** Lines a user can drag on the chart: stop and unfilled targets of the manual (paper) and live positions. */
  private dragLines(): Array<{ kind: 'stop' | 'target'; index: number; live: boolean; price: number }> {
    const out: Array<{ kind: 'stop' | 'target'; index: number; live: boolean; price: number }> = [];
    const p = this.manual?.position;
    if (p) {
      out.push({ kind: 'stop', index: 0, live: false, price: p.stop });
      p.targets.forEach((t, i) => !t.filled && out.push({ kind: 'target', index: i, live: false, price: t.price }));
    }
    const lp = this.liveState().pos;
    if (lp) {
      out.push({ kind: 'stop', index: 0, live: true, price: lp.stop });
      if (lp.target !== undefined) out.push({ kind: 'target', index: 0, live: true, price: lp.target });
    }
    return out;
  }

  private drag?: { kind: 'stop' | 'target'; index: number; live: boolean; price: number; from: number };

  /**
   * Drag a stop / target line on the chart to move it (TradingView-style). Paper: applied on release. Live: the
   * modify goes to the platform on release (after the confirmation dialog unless skipped for the session). A stop
   * can't be dragged through the market (it would fill at once); a target must stay on the profit side.
   */
  private mountLineDrag(): void {
    const canvas = document.getElementById('chart') as HTMLCanvasElement | null;
    if (!canvas) return;
    const yOf = (e: MouseEvent) => e.clientY - canvas.getBoundingClientRect().top;
    const near = (e: MouseEvent) => {
      const t = this.chart.transform;
      if (!t) return undefined;
      const x = e.clientX - canvas.getBoundingClientRect().left;
      if (x > t.plotRight) return undefined;
      const y = yOf(e);
      return this.dragLines().find((l) => Math.abs(t.pToY(l.price) - y) <= 5);
    };
    const snap = (p: number) => {
      const tick = this.app.grid.rowSize;
      return Number((Math.round(p / tick) * tick).toFixed(10));
    };
    window.addEventListener(
      'mousedown',
      (e) => {
        if (e.target !== canvas || e.button !== 0) return;
        const l = near(e);
        if (!l) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        this.drag = { ...l, from: l.price };
        this.chart.toolActive = true;
      },
      true,
    );
    window.addEventListener('mousemove', (e) => {
      const t = this.chart.transform;
      if (this.drag && t) {
        this.drag.price = snap(t.yToP(yOf(e)));
        this.app.dirty = true;
        return;
      }
      if (e.target === canvas && !this.chart.toolActive) {
        const hit = near(e);
        if (hit) canvas.style.cursor = 'ns-resize';
        else if (canvas.style.cursor === 'ns-resize') canvas.style.cursor = '';
      }
    });
    window.addEventListener('mouseup', () => {
      const d = this.drag;
      if (!d) return;
      this.drag = undefined;
      this.chart.toolActive = false;
      this.app.dirty = true;
      if (d.price === d.from) return;
      const err = this.applyDrag(d);
      if (err) this.app.pushEvent({ ts: Date.now(), level: 'warn', text: `Line not moved: ${err}` });
    });
  }

  private applyDrag(d: { kind: 'stop' | 'target'; index: number; live: boolean; price: number }): string | undefined {
    const last = this.app.lastTrade?.price;
    const pos = d.live ? this.liveState().pos : this.manual?.position;
    if (!pos || last === undefined) return 'no open position';
    const long = pos.side === 'long';
    if (d.kind === 'stop' && (long ? d.price >= last : d.price <= last)) return `a ${pos.side} stop must stay ${long ? 'below' : 'above'} the market (${fmt(last)})`;
    if (d.kind === 'target' && (long ? d.price <= last : d.price >= last)) return `a ${pos.side} target must stay ${long ? 'above' : 'below'} the market (${fmt(last)})`;
    const what = `${d.kind === 'stop' ? 'stop' : 'target'} → ${fmt(d.price)}`;
    if (d.live) {
      const live = this.app.live;
      if (!live.skipConfirm && !live.confirmFn(`Move the LIVE ${what}?\n\nAccount: ${live.account}\nSymbol: ${live.symbol}`)) return 'not confirmed';
      const r = this.app.router!.for('manual');
      if (d.kind === 'stop') r.moveStop(d.price);
      else r.setTarget(d.price);
    } else if (d.kind === 'stop') this.manual!.moveStop(d.price);
    else this.manual!.moveTarget(d.index, d.price);
    this.app.pushEvent({ ts: Date.now(), level: 'trade', text: `${d.live ? 'LIVE' : 'Manual'} ${what}` });
    return undefined;
  }

  private manualLines(): Array<{ price: number; color: string; label: string }> {
    const out: Array<{ price: number; color: string; label: string }> = [];
    const p = this.manual?.position;
    const d = this.drag;
    const at = (kind: 'stop' | 'target', index: number, live: boolean, price: number) => (d && d.kind === kind && d.index === index && d.live === live ? d.price : price);
    if (p) {
      out.push({ price: p.entry, color: '#90caf9', label: `MANUAL ${p.side.toUpperCase()} ${p.qty} @ ${fmt(p.entry)}` });
      const s = at('stop', 0, false, p.stop);
      out.push({ price: s, color: '#ef5350', label: `M-STOP ${fmt(s)} ⇕` });
      p.targets.forEach((t, i) => {
        if (t.filled) return;
        const v = at('target', i, false, t.price);
        out.push({ price: v, color: '#66bb6a', label: `M-TGT ${t.qty} @ ${fmt(v)} ⇕` });
      });
    }
    const w = this.manual?.working;
    if (w?.limit !== undefined) out.push({ price: w.limit, color: '#ffb74d', label: `${w.side === 'long' ? 'BUY' : 'SELL'} LMT ${w.qty} @ ${fmt(w.limit)}` });
    const { pos: lp, working: lw } = this.liveState();
    if (lp) {
      out.push({ price: lp.entry, color: '#e040fb', label: `LIVE ${lp.side.toUpperCase()} ${lp.qty} @ ${fmt(lp.entry)}` });
      const s = at('stop', 0, true, lp.stop);
      out.push({ price: s, color: '#ff1744', label: `LIVE STOP ${fmt(s)} ⇕` });
      if (lp.target !== undefined) {
        const v = at('target', 0, true, lp.target);
        out.push({ price: v, color: '#00e676', label: `LIVE TGT ${fmt(v)} ⇕` });
      }
    }
    if (lw?.limit !== undefined) out.push({ price: lw.limit, color: '#ff9100', label: `LIVE ${lw.side === 'long' ? 'BUY' : 'SELL'} LMT ${lw.qty} @ ${fmt(lw.limit)}` });
    return out;
  }

  /** Tags for the DOM ladder: working orders, entries, stops and targets (paper + live). */
  domMarks(): Array<{ price: number; label: string; color: string }> {
    return this.manualLines().map((l) => ({ price: l.price, color: l.color, label: l.label.replace(' ⇕', '').split(' @ ')[0].split(' ').slice(0, 2).join(' ') }));
  }

  // ── Journal ─────────────────────────────────────────────────────────────
  private journalRoundTrip(entry: Fill, exits: Fill[], source: string): void {
    if (!this.journal) return;
    void this.journal
      .addFromFills(entry, exits, { symbol: this.app.feed?.symbol ?? '', tags: [source], grade: 'B', pointValue: this.ctx.config().risk.pointValue })
      .then(() => this.renderJournal());
  }

  private mountJournal(): void {
    $('jExport').addEventListener('click', () => this.journal && download('trademax-journal.csv', this.journal.exportCsv(), 'text/csv'));
    $('jSessionSave').addEventListener('click', async () => {
      if (!this.journal) return;
      const date = new Date().toISOString().slice(0, 10);
      await this.journal.reviewSession(date, $<HTMLSelectElement>('jSessionGrade').value as Grade, $<HTMLInputElement>('jSessionNotes').value);
      this.renderJournal();
    });
    $('jList').addEventListener('change', async (e) => {
      const el = e.target as HTMLInputElement | HTMLSelectElement;
      const id = el.dataset.id;
      if (!id || !this.journal) return;
      if (el.dataset.field === 'grade') await this.journal.update(id, { grade: el.value as Grade });
      if (el.dataset.field === 'mistakes')
        await this.journal.update(id, { mistakes: el.value.split(',').map((s) => s.trim()).filter(Boolean) });
      this.renderJournal();
    });
  }

  private renderJournal(): void {
    const j = this.journal;
    if (!j) return;
    const s = j.summary();
    const cost = j.costOfMistakes();
    const byGrade = j.stats('grade');
    $('jSummary').innerHTML = `<table>
      <tr><td>Trades</td><td>${s.count} (${(s.winRate * 100).toFixed(0)}% win)</td></tr>
      <tr><td>Expectancy</td><td class="${cls(s.expectancyR)}">${r2(s.expectancyR)} R</td></tr>
      <tr><td>Total P&amp;L</td><td class="${cls(s.totalPnl)}">${s.totalPnl.toFixed(2)}</td></tr>
      <tr><td>Cost of mistakes</td><td class="${cls(cost.pnl)}">${cost.pnl.toFixed(2)} (${cost.count} trades)</td></tr>
      ${(['A', 'B', 'C'] as const).map((g) => (byGrade[g] ? `<tr><td>Grade ${g}</td><td>${byGrade[g].count} · ${r2(byGrade[g].expectancyR)} R</td></tr>` : '')).join('')}
    </table>`;
    const entries = j.list().slice(-15).reverse();
    $('jList').innerHTML = entries.length
      ? `<table>${entries
          .map(
            (e) => `<tr><td>${new Date(e.ts).toLocaleTimeString()}</td><td>${esc(String(e.side))} ${e.qty}</td><td class="${cls(e.r)}">${r2(e.r)}R</td>
            <td><select data-id="${esc(String(e.id))}" data-field="grade">${(['A', 'B', 'C'] as const).map((g) => `<option${g === e.grade ? ' selected' : ''}>${g}</option>`).join('')}</select></td></tr>
            <tr><td colspan="4"><input data-id="${esc(String(e.id))}" data-field="mistakes" list="mistakeList" placeholder="mistakes (comma separated)" value="${esc(e.mistakes.join(', '))}" style="width:100%" /></td></tr>`,
          )
          .join('')}</table><datalist id="mistakeList">${COMMON_MISTAKES.map((m) => `<option value="${m}">`).join('')}</datalist>`
      : '<div class="muted">Round trips from the strategy and manual trades appear here.</div>';
  }

  // ── Alerts ──────────────────────────────────────────────────────────────
  private mountAlerts(): void {
    try {
      const saved = localStorage.getItem('trademax.alerts');
      if (saved) this.alerts.importRules(saved);
    } catch {
      /* storage unavailable */
    }
    $('alAdd').addEventListener('click', () => {
      const type = $<HTMLSelectElement>('alType').value;
      const v1 = Number($<HTMLInputElement>('alV1').value);
      const v2 = Number($<HTMLInputElement>('alV2').value);
      const text = $<HTMLInputElement>('alText').value.trim();
      const condition: AlertRule['condition'] | undefined =
        type === 'price-cross' ? { type, level: v1, direction: 'any' }
        : type === 'price-zone' ? { type, low: Math.min(v1, v2), high: Math.max(v1, v2) }
        : type === 'absorption' ? { type, minScore: v1 || 0.5 }
        : type === 'large-print' ? { type, minMultiple: v1 || 20, sweepOnly: v2 > 0 }
        : type === 'liquidation' ? { type, minUsd: v1 || 100_000 }
        : type === 'strategy-event' ? { type, pattern: text || 'ENTRY' }
        : undefined;
      if (!condition) return;
      const url = $<HTMLInputElement>('alHook').value.trim();
      const rule: AlertRule = {
        id: `r${Date.now()}`,
        name: `${type} ${text || v1 || ''}`.trim(),
        enabled: true,
        cooldownMs: 60_000,
        condition,
        actions: { sound: $<HTMLInputElement>('alSound').checked, desktop: $<HTMLInputElement>('alDesk').checked, webhook: url ? { url } : undefined },
      };
      try {
        this.alerts.setRule(rule);
        this.saveAlerts();
      } catch (e) {
        alert(String(e));
      }
    });
    $('alRules').addEventListener('click', (e) => {
      const b = e.target as HTMLElement;
      const id = b.dataset.id;
      if (!id) return;
      if (b.dataset.act === 'del') this.alerts.removeRule(id);
      if (b.dataset.act === 'toggle') this.alerts.setEnabled(id, !this.alerts.rules().find((r) => r.id === id)?.enabled);
      this.saveAlerts();
    });
    this.renderAlerts();
  }

  private saveAlerts(): void {
    try {
      localStorage.setItem('trademax.alerts', this.alerts.exportRules());
    } catch {
      /* ignore */
    }
    this.renderAlerts();
  }

  private renderAlerts(): void {
    const rules = this.alerts.rules();
    $('alRules').innerHTML = rules.length
      ? `<table>${rules
          .map(
            (r) => `<tr><td>${esc(r.name ?? r.id)}${r.actions.webhook ? ' 🔗' : ''}</td>
            <td><button data-act="toggle" data-id="${esc(String(r.id))}">${r.enabled ? 'on' : 'off'}</button><button data-act="del" data-id="${esc(String(r.id))}">✕</button></td></tr>`,
          )
          .join('')}</table>`
      : '<div class="muted">No rules yet.</div>';
    const h = this.alerts.history.slice(-6).reverse();
    $('alHistory').innerHTML = h.map((a) => `<div>${new Date(a.ts).toLocaleTimeString()} · ${esc(a.name)} — ${esc(a.message)}</div>`).join('');
  }

  /** Feeds new analytics signals into the alert engine (app arrays are ring buffers, so track identity). */
  private tick(): void {
    let fired = false;
    for (const a of this.app.absorptions.slice(-50))
      if (!this.seen.has(a)) {
        this.seen.add(a);
        fired = this.alerts.onAbsorption(a).length > 0 || fired;
      }
    for (const p of this.app.largePrints.slice(-50))
      if (!this.seen.has(p)) {
        this.seen.add(p);
        fired = this.alerts.onLargePrint(p).length > 0 || fired;
      }
    for (const l of this.app.liquidations.slice(-50))
      if (!this.seen.has(l)) {
        this.seen.add(l);
        fired = this.alerts.onLiquidation(l).length > 0 || fired;
      }
    if (fired) this.renderAlerts();
    const rec = this.recorder;
    $('recInfo').textContent = rec ? `${rec.trades.toLocaleString()} trades · ${rec.books.toLocaleString()} books · ${(rec.bytes / 1e6).toFixed(1)} MB` : 'not recording';
    const pos = this.manual?.position;
    $('atmInfo').textContent = pos
      ? `${pos.side} ${pos.qty}/${pos.initialQty} @ ${fmt(pos.entry)} · stop ${fmt(pos.stop)}${this.manual!.state.breakevenDone ? ' · BE ✔' : ''}`
      : 'flat';
  }

  // ── Backtest ────────────────────────────────────────────────────────────
  private mountBacktest(): void {
    const run = (kind: 'run' | 'mc' | 'wf') => {
      $('btOut').innerHTML = '<div class="muted">Running…</div>';
      setTimeout(async () => {
        try {
          const trades = await this.backtestData();
          if (trades.length === 0) throw new Error('No trades in the selected data source.');
          const opts = this.backtestOptions();
          if (kind === 'run' || !this.lastBacktest) this.lastBacktest = runBacktest(trades, opts);
          const res = this.lastBacktest;
          let html = statsTable(res, trades.length);
          if (kind === 'mc' && res.trades.length === 0) html += '<h4>Monte Carlo</h4><div class="muted">No trades to resample.</div>';
          else if (kind === 'mc') {
            const mc = monteCarlo(res.trades, { runs: 2000, mode: 'bootstrap', startingCapital: opts.startingCapital, seed: 1 });
            html += `<h4>Monte Carlo (2,000 bootstrap runs)</h4><table>
              <tr><th></th><th>p5</th><th>p50</th><th>p95</th></tr>
              <tr><td>Final P&amp;L</td><td>${mc.finalPnl.p5.toFixed(0)}</td><td>${mc.finalPnl.p50.toFixed(0)}</td><td>${mc.finalPnl.p95.toFixed(0)}</td></tr>
              <tr><td>Max DD</td><td>${mc.maxDrawdown.p5.toFixed(0)}</td><td>${mc.maxDrawdown.p50.toFixed(0)}</td><td>${mc.maxDrawdown.p95.toFixed(0)}</td></tr>
              </table><div>P(ruin, DD ≥ ${mc.ruinDrawdown.toFixed(0)}) = <b>${(mc.probabilityOfRuin * 100).toFixed(1)}%</b></div>`;
          }
          if (kind === 'wf') {
            const wf = walkForward(trades, {
              folds: 4,
              inSampleFraction: 0.7,
              base: opts,
              space: { 'strategy.swingStrength': { min: 2, max: 6, step: 1 }, 'strategy.stopBufferRows': { values: [1, 2, 4] } },
              objective: expectancyObjective(3),
            });
            html += `<h4>Walk-forward (4 folds, 70% IS)</h4><table><tr><th>Fold</th><th>IS R</th><th>OOS R</th><th>OOS n</th><th></th></tr>
              ${wf.folds
                .map((f) => {
                  const flag = f.isStats.count === 0 ? 'no IS trades' : f.overfit ? '⚠ overfit' : '';
                  return `<tr><td>${f.index + 1}</td><td>${r2(f.isStats.expectancyR)}</td><td>${r2(f.oosStats.expectancyR)}</td><td>${f.oosStats.count}</td><td>${flag}</td></tr>`;
                })
                .join('')}
              </table>${
                wf.oosStats.count === 0
                  ? '<div class="muted">No out-of-sample trades — nothing to judge.</div>'
                  : `<div>Out-of-sample: <b class="${cls(wf.oosStats.expectancyR)}">${r2(wf.oosStats.expectancyR)} R</b> over ${wf.oosStats.count} trades${wf.overfit ? ' — <span class="neg">overfitting suspected</span>' : ''}</div>`
              }`;
          }
          $('btOut').innerHTML = html;
          drawEquity($<HTMLCanvasElement>('btEquity'), res);
        } catch (e) {
          $('btOut').textContent = String(e);
        }
      }, 20);
    };
    $('btRun').addEventListener('click', () => run('run'));
    $('btMc').addEventListener('click', () => run('mc'));
    $('btWf').addEventListener('click', () => run('wf'));
  }

  async backtestData(): Promise<Trade[]> {
    const src = $<HTMLSelectElement>('btSource').value;
    if (src === 'csv') {
      const f = $<HTMLInputElement>('btFile').files?.[0];
      if (!f) throw new Error('Choose a CSV or recording file.');
      return /\.ndjson/.test(f.name) ? (await parseRecording(f)).trades : parseTradesCsv(await f.text());
    }
    if (src === 'recording') {
      if (!this.recorder) throw new Error('Tick "Record live feed" in Tools, then start a feed.');
      return (await parseRecording(this.recorder.toNdjson())).trades;
    }
    const hours = Number($<HTMLInputElement>('btHours').value) || 36;
    return new SyntheticFeed({ seed: 7, startTs: Date.UTC(2026, 0, 4, 17, 0) }).generate(hours * 3600).trades;
  }

  backtestOptions(): BacktestOptions {
    const cfg = this.ctx.config();
    const relaxed = $<HTMLInputElement>('btRelax').checked;
    const synthetic = $<HTMLSelectElement>('btSource').value === 'synthetic';
    const rowSize = cfg.rowSize > 0 ? cfg.rowSize : synthetic ? 0.5 : (this.app.grid?.rowSize ?? 1);
    return {
      timeframeMs: cfg.timeframeMs,
      rowSize,
      strategy: relaxed
        ? {
            ...cfg.strategy,
            bias: 'both',
            requireOutsideValue: false,
            requireInternalStructure: false,
            swingStrength: 3,
            participationMin: 0,
            tradeWindowStart: '00:00',
            tradeWindowMinutes: 1440,
          }
        : cfg.strategy,
      risk: cfg.risk,
      commissionPerContract: Number($<HTMLInputElement>('btComm').value) || 0,
      slippage: rowSize * (Number($<HTMLInputElement>('btSlip').value) || 0),
      startingCapital: Number($<HTMLInputElement>('btCap').value) || 25_000,
    };
  }

  // ── Tools: recorder, replay, plugins, Python ────────────────────────────
  private mountTools(): void {
    $('recSave').addEventListener('click', async () => {
      if (!this.recorder) return alert('Not recording — tick "Record live feed" and (re)start a feed.');
      const blob = await this.recorder.toBlob();
      const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '');
      download(`trademax-${this.app.feed?.symbol ?? 'feed'}-${stamp}.ndjson${blob.type.includes('gzip') ? '.gz' : ''}`, blob);
    });
    $('recLoad').addEventListener('change', async (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      const rec = await parseRecording(f);
      this.ctx.startFeed(new RecordingFeed(rec, { speed: Number($<HTMLSelectElement>('recSpeed').value), symbol: rec.header?.symbol, rowSizeHint: rec.header?.rowSizeHint }));
    });
    $('plugFile').addEventListener('change', async (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      try {
        await this.app.plugins.load(await f.text(), f.name);
      } catch (err) {
        alert(`Plugin error: ${String(err)}`);
      }
      this.renderPlugins();
    });
    $('plugList').addEventListener('click', (e) => {
      const name = (e.target as HTMLElement).dataset.unload;
      if (name) this.app.plugins.unload(name);
      this.renderPlugins();
    });
    $('pyOn').addEventListener('change', () => this.app.setPythonBridge($<HTMLInputElement>('pyOn').checked, Number($<HTMLInputElement>('pyPort').value) || 8770));
    setInterval(() => ($('pyStatus').textContent = this.app.python ? this.app.python.status : 'off'), 1000);
  }

  private renderPlugins(): void {
    const ps = this.app.plugins.plugins;
    $('plugList').innerHTML = ps.length
      ? ps.map((p) => `<div>${esc(p.name)} ${p.disabled ? `<span class="neg" title="${esc(p.error ?? '')}">(disabled)</span>` : ''} <button data-unload="${esc(p.name)}">✕</button></div>`).join('')
      : '<div class="muted">No plugins loaded.</div>';
  }
}

function statsTable(res: BacktestResult, ticks: number): string {
  const s = res.stats;
  return `<table>
    <tr><td>Data</td><td>${ticks.toLocaleString()} prints · ${res.bars} bars</td></tr>
    <tr><td>Trades</td><td>${s.count} (${(s.winRate * 100).toFixed(0)}% win)</td></tr>
    <tr><td>Net P&amp;L</td><td class="${cls(s.netPnl)}">${s.netPnl.toFixed(2)}</td></tr>
    <tr><td>Expectancy</td><td class="${cls(s.expectancyR)}">${r2(s.expectancyR)} R</td></tr>
    <tr><td>Profit factor</td><td>${r2(s.profitFactor)}</td></tr>
    <tr><td>Avg win / loss</td><td>${r2(s.avgWinR)} R / ${r2(s.avgLossR)} R</td></tr>
    <tr><td>Max drawdown</td><td>${s.maxDrawdown.toFixed(0)} (${(s.maxDrawdownPct * 100).toFixed(1)}%)</td></tr>
    <tr><td>Sharpe / Sortino (per trade)</td><td>${r2(s.sharpe)} / ${r2(s.sortino)}</td></tr>
    <tr><td>Longest losing streak</td><td>${s.longestLosingStreak}</td></tr>
  </table>${s.count < 30 ? '<div class="muted">Fewer than 30 trades — not statistically meaningful.</div>' : ''}`;
}

function drawEquity(c: HTMLCanvasElement, res: BacktestResult): void {
  const dpr = window.devicePixelRatio || 1;
  const W = c.clientWidth;
  const H = c.clientHeight;
  c.width = W * dpr;
  c.height = H * dpr;
  const g = c.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#110c0a';
  g.fillRect(0, 0, W, H);
  const eq = res.equity.map((p) => p.equity);
  if (eq.length < 2) return;
  const lo = minOf(eq);
  const hi = maxOf(eq);
  const y = (v: number) => H - 4 - ((v - lo) / (hi - lo || 1)) * (H - 8);
  g.strokeStyle = eq[eq.length - 1] >= eq[0] ? '#2bd99f' : '#ff5d73';
  g.beginPath();
  eq.forEach((v, i) => (i ? g.lineTo((i / (eq.length - 1)) * W, y(v)) : g.moveTo(0, y(v))));
  g.stroke();
}

let audio: AudioContext | undefined;
function beep(): void {
  try {
    audio ??= new AudioContext();
    const o = audio.createOscillator();
    const gain = audio.createGain();
    o.frequency.value = 880;
    gain.gain.value = 0.08;
    o.connect(gain).connect(audio.destination);
    o.start();
    o.stop(audio.currentTime + 0.15);
  } catch {
    /* audio unavailable */
  }
}

function notify(title: string, body: string): void {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'granted') new Notification(title, { body });
  else if (Notification.permission !== 'denied')
    void Notification.requestPermission().then((p) => {
      if (p === 'granted') new Notification(title, { body });
    });
}
