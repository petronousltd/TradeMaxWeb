/**
 * Kumo Plan on the chart — 🧭 button on the chart (top right) and Indicators → Institutional → 🧭 Kumo trade plan.
 *
 * Kumo reads what is on the chart (every indicator layer switched on and the rules checker each one draws), reads
 * back the levels, labels and markers those indicators draw (src/ui/chartLevelCapture.ts) and adds them to the
 * confluence next to its own key levels (src/ai/tradePlan.ts: prior day's value area, VWAP ± σ, day high / low, POC, swings), finds
 * where they stack up and keeps only the A+ entries. The plan is drawn like a desk trader's marked-up chart:
 *   - a title bar with the bias ("BULLISH — buy pullbacks, don't chase");
 *   - A+ entry zones (green) in the space right of price, each with its stop (red) and its targets;
 *   - "NO CHASE" when price is stretched from VWAP, a scenario path into the A+ zone and on to the last target;
 *   - today's missed A+ (circled) with how far it ran, and the invalidation rule.
 * "Ask Kumo AI" sends the plan, the active indicators with their checklists and what each one means
 * (src/ai/indicatorKnowledge.ts), and the calendar to the NVIDIA chat model set up in the Kumo AI window (the key
 * stays in the main process). It writes the technical + fundamental read and confirms or downgrades each setup.
 * Every number comes from the code, not from the model.
 * Alerts: "Kumo Plan · SYM · BUY @ … · SL …" when price first trades into an A+ zone live. Nothing is traded.
 *
 * Usage (main.ts): mountKumoPlan({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { fetchCalendar, type CalendarEvent } from '../analysis/calendar';
import { assetCurrencies, isSynthetic } from '../analysis/newsImpact';
import { knowledgeFor } from '../ai/indicatorKnowledge';
import { buildTradePlan, memberName, planNarrative, planPrompt, TP_DEFAULTS, tpFmt, type TpParams, type TpPlan, type TpSetup } from '../ai/tradePlan';
import { backtestPlans, btPlanStats, type BtPlanStats, type BtPlanTrade } from '../ai/tradePlanBacktest';
import { tfLabel } from '../core/timeframes';
import type { FootprintBar } from '../core/types';
import { activeRules, signalLine } from '../notify/rules';
import { mdLite } from '../report/ai';
import type { ChartTransform, ChartView } from './chart';
import { levelsFromCapture, startCapture, startTextCapture, type CapturedText, type ChartLevel, type ChartMarker } from './chartLevelCapture';
import { chartLayers, registerChartLayer } from './chartLayers';

const KEY = 'trademax.kumoPlan.v2';
interface Ui {
  on: boolean;
  alerts: boolean;
  showPath: boolean;
  showMissed: boolean;
  p: TpParams;
  /** Backtest: grades tested, exit target, order life, stop to break-even after T1, draw past setups. */
  btExit: 1 | 2 | 3;
  btExpiry: number;
  btBe: boolean;
  showBt: boolean;
}
const DEF: Ui = { on: false, alerts: true, showPath: true, showMissed: true, p: { ...TP_DEFAULTS }, btExit: 2, btExpiry: 36, btBe: true, showBt: false };
export function loadKumoPlanUi(): Ui {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Ui>;
    return { ...DEF, ...raw, p: { ...TP_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...DEF, p: { ...TP_DEFAULTS } };
  }
}
type AiApi = { status(): Promise<{ hasKey: boolean; model: string }>; forecast(r: { system: string; user: string; maxTokens?: number }): Promise<{ text?: string; error?: string; model?: string }> };

const C = { aplus: '#22c55e', bplus: '#3b82f6', stop: '#ef4444', tgt: '#34d399', gold: '#fbbf24', bull: '#22c55e', bear: '#ef4444', neu: '#f59e0b', ink: '#e5e7eb', mute: '#94a3b8', panel: 'rgba(11,15,25,.92)' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rgba = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

export function mountKumoPlan(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = loadKumoPlanUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const api = (): AiApi | undefined => (window as unknown as { trademaxAi?: AiApi }).trademaxAi;
  const sym = () => app.feed?.symbol ?? '';

  // ── Calendar (fundamentals), refreshed at most every 10 minutes ──
  let events: CalendarEvent[] = [];
  let evAt = 0;
  const loadEvents = () => {
    if (Date.now() - evAt < 10 * 60_000) return;
    evAt = Date.now();
    fetchCalendar()
      .then((e) => {
        events = e;
        cache = undefined;
        app.dirty = true;
      })
      .catch(() => undefined);
  };

  // ── What is on the chart ──
  const active = () => {
    const names = [...chartLayers()]
      .filter(([id, l]) => {
        if (id === 'kumo-plan') return false;
        try {
          return l.isOn();
        } catch {
          return false;
        }
      })
      .map(([, l]) => l.label);
    const rules = activeRules().filter((r) => r.strategy !== 'Kumo Plan');
    const out: Array<{ name: string; head?: string; lines?: string[] }> = rules.map((r) => ({ name: r.strategy, head: r.head, lines: r.lines }));
    for (const n of names) if (!out.some((o) => o.name.toLowerCase() === n.toLowerCase())) out.push({ name: n });
    return out;
  };

  // What the indicators on the chart draw (read each frame; the plan is rebuilt when it changes).
  let chartLv: ChartLevel[] = [];
  let chartMk: ChartMarker[] = [];
  let lvSig = '';
  let cache: { key: string; plan?: TpPlan; bars: FootprintBar[]; closed: number; tfMs: number } | undefined;
  const plan = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 22) return undefined;
    const closed = all.length - 1;
    const last = all[closed - 1];
    // Volumes change when tick history backfills the same candles: include their total so the plan is rebuilt.
    let vol = 0;
    for (let i = 0; i < closed; i++) vol += all[i].volume;
    const key = `${JSON.stringify(S.p)}|${sym()}|${closed}|${all[0].start}|${last.start}|${last.close}|${vol}|${events.length}|${lvSig}`;
    if (cache?.key === key) return cache;
    loadEvents();
    const bars = all.slice(0, closed);
    const s = sym();
    const p = buildTradePlan(bars, app.grid?.rowSize ?? 0, { p: S.p, events, currencies: assetCurrencies(s).map((c) => c.cur), synthetic: isSynthetic(s), now: Date.now(), extra: chartLv });
    cache = { key, plan: p, bars: all, closed, tfMs: all.length > 2 ? all[all.length - 1].start - all[all.length - 2].start : 60_000 };
    if (p) fireAlerts(p);
    scheduleRender();
    return cache;
  };

  const alerted = new Set<string>();
  let primed = false;
  const fireAlerts = (p: TpPlan) => {
    const live = !app.replaying && app.status.state === 'live';
    for (const s of p.setups) {
      if (s.grade !== 'A+' || s.status !== 'in zone') continue;
      const k = `${sym()}|${s.dir}|${s.zone.lo.toFixed(6)}`;
      if (alerted.has(k)) continue;
      alerted.add(k);
      if (!primed || !S.alerts || !live) continue;
      app.pushEvent({ ts: Date.now(), level: 'signal', text: signalLine('Kumo Plan', sym(), s.dir, s.entry, s.stop, s.targets[0]?.price, `A+ zone ${tpFmt(s.zone.lo)}–${tpFmt(s.zone.hi)} · ${s.why[0]} · wait for the rejection / reclaim candle`) });
    }
    primed = true;
  };

  // ── Backtest: how past setups played out (walk-forward, no look-ahead) ──
  let bt: { trades: BtPlanTrade[]; stats: BtPlanStats; sym: string; first: number; bars: FootprintBar[]; ms: number } | undefined;
  let btBusy = false;
  const runBacktest = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 120) {
      bt = undefined;
      btErr = 'Load more history first (at least two days of candles).';
      return render();
    }
    btBusy = true;
    btErr = '';
    render();
    setTimeout(() => {
      const t0 = performance.now();
      const bars = all.slice(0, all.length - 1);
      const trades = backtestPlans(bars, app.grid?.rowSize ?? 0, {
        p: S.p,
        synthetic: isSynthetic(sym()),
        bt: { grades: ['A+'], exitAt: S.btExit, expiryBars: S.btExpiry, beAfterT1: S.btBe, stepBars: bars.length > 4000 ? 2 : 1 },
      });
      bt = { trades, stats: btPlanStats(trades), sym: sym(), first: bars[0].start, bars, ms: performance.now() - t0 };
      // Asked for: show the replayed setups on the chart (untick to hide them).
      S.showBt = true;
      save();
      btBusy = false;
      app.dirty = true;
      render();
    }, 30);
  };
  let btErr = '';
  const btHtml = () => {
    if (!bt) return '<div class="kp-note">Replays the loaded history candle by candle: at each candle Kumo builds the plan from the candles closed so far (no look-ahead), every new A+ zone becomes a limit order at its entry, and the trade is followed to the stop or the chosen target. Click a row to jump the chart there.</div>';
    if (bt.sym !== sym()) return '<div class="kp-note">The last backtest was on another market: run it again.</div>';
    const st = bt.stats;
    const f = (x: number, d = 2) => (x === Infinity ? '∞' : Number.isFinite(x) ? x.toFixed(d) : '–');
    const pc = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : '–');
    const days = (bt.bars[bt.bars.length - 1].start - bt.first) / 86_400_000;
    const rows = bt.trades
      .slice()
      .reverse()
      .slice(0, 60)
      .map((t) => {
        const ts = bt!.bars[t.iSignal].start;
        const res = t.iFill === undefined ? (t.outcome === 'open' ? 'waiting' : 'not filled') : t.outcome === 'open' ? 'running' : `${t.outcome === 'be' ? 'BE' : t.outcome} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R`;
        const cls = t.iFill === undefined || t.outcome === 'open' ? '' : t.r > 0 ? 'kp-up' : t.r < 0 ? 'kp-dn' : '';
        return `<tr class="kp-jump" data-kp-jump="${ts}"><td>${esc(new Date(ts).toISOString().slice(5, 16).replace('T', ' '))}</td><td class="${t.dir === 1 ? 'kp-up' : 'kp-dn'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${tpFmt(t.zoneLo)}–${tpFmt(t.zoneHi)}</td><td>${tpFmt(t.stop)}</td><td>${t.targets.map((x) => tpFmt(x.price)).join(' / ')}</td><td>${t.reached ? `T${t.reached}` : '–'}</td><td>${t.mfeR.toFixed(1)}R</td><td class="${cls}">${res}</td></tr>`;
      })
      .join('');
    return `<table class="kp-t"><tr><th>A+ setups</th><th>Filled</th><th>Win</th><th>Avg R</th><th>Net R</th><th>Profit factor</th><th>Max DD</th><th>Reached T1 / T2 / T3</th></tr>
<tr><td>${st.setups}</td><td>${st.filled}</td><td>${pc(st.winRate)}</td><td>${f(st.avgR)}</td><td class="${st.sumR >= 0 ? 'kp-up' : 'kp-dn'}">${st.sumR >= 0 ? '+' : ''}${f(st.sumR, 1)}R</td><td>${f(st.pf)}</td><td>${f(st.maxDdR, 1)}R</td><td>${pc(st.t1Rate)} / ${pc(st.t2Rate)} / ${pc(st.t3Rate)}</td></tr></table>
<div class="kp-muted">${days.toFixed(1)} days · ${bt.bars.length} candles · exit at T${S.btExit}${S.btBe ? ', stop to break-even after T1' : ''} · orders valid ${S.btExpiry} candles · stop counted first when a candle reaches both · before costs · ${Math.round(bt.ms)} ms</div>
${rows ? `<div class="kp-scroll"><table class="kp-t"><tr><th>Signal (UTC)</th><th>Side</th><th>Zone</th><th>Stop</th><th>T1 / T2 / T3</th><th>Reached</th><th>Best</th><th>Result</th></tr>${rows}</table></div>` : '<div class="kp-note">Kumo found no A+ setup on this history.</div>'}`;
  };

  const drawBacktest = (g: CanvasRenderingContext2D, tr: ChartTransform) => {
    if (!bt || bt.sym !== sym()) return;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const bars = bt.bars;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, bottom - top);
    g.clip();
    for (const t of bt.trades) {
      if (t.iFill === undefined) continue;
      const iEnd = t.iExit ?? bars.length - 1;
      const xa = tr.tsToX(bars[t.iFill].start) - half;
      const xb = tr.tsToX(bars[Math.min(iEnd, bars.length - 1)].start) + half;
      if (xb < 0 || xa > tr.plotRight) continue;
      const ye = tr.pToY(t.entry);
      const ys = tr.pToY(t.stop);
      const tgt = t.targets[Math.min(S.btExit, t.targets.length) - 1]?.price ?? t.entry;
      const yt = tr.pToY(tgt);
      const w = Math.max(6, xb - xa);
      g.fillStyle = 'rgba(239,68,68,.13)';
      g.fillRect(xa, Math.min(ye, ys), w, Math.abs(ys - ye));
      g.fillStyle = 'rgba(34,197,94,.13)';
      g.fillRect(xa, Math.min(ye, yt), w, Math.abs(yt - ye));
      g.strokeStyle = 'rgba(229,231,235,.7)';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(xa, Math.round(ye) + 0.5);
      g.lineTo(xa + w, Math.round(ye) + 0.5);
      g.stroke();
      const xs = tr.tsToX(bars[t.iSignal].start);
      g.fillStyle = t.grade === 'A+' ? C.aplus : C.bplus;
      g.beginPath();
      g.arc(xs, t.dir === 1 ? tr.pToY(bars[t.iSignal].low) + 8 : tr.pToY(bars[t.iSignal].high) - 8, 3, 0, Math.PI * 2);
      g.fill();
      if (t.outcome !== 'open') {
        const col = t.r > 0 ? C.aplus : t.r < 0 ? C.stop : C.mute;
        pill(g, tr, xa + w + 2, (t.exit !== undefined ? tr.pToY(t.exit) : ye) , `${t.grade} ${t.outcome === 'be' ? 'BE' : t.outcome} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(1)}R`, col, C.panel, col, '600 10px Inter, system-ui, sans-serif');
      }
    }
    g.restore();
  };

  // ── Drawing ──
  const prevO = chart.overlay;
  // Room for the plan: while it is on, keep about a third of the chart empty right of the live candle (like a desk
  // trader's chart); the user's own future-space setting comes back when it is switched off.
  let savedFuture: number | undefined;
  const ensureRoom = (tr?: ChartTransform) => {
    if (!S.on) {
      if (savedFuture !== undefined) {
        chart.futureBars = savedFuture;
        savedFuture = undefined;
        app.dirty = true;
      }
      return;
    }
    if (!tr?.barW) return;
    const want = Math.max(30, Math.ceil((tr.plotRight / tr.barW) * 0.35));
    if (chart.futureBars < want) {
      if (savedFuture === undefined) savedFuture = chart.futureBars;
      chart.futureBars = want;
      app.dirty = true;
    }
  };
  // Kumo draws last, over the whole overlay chain: while the indicators draw it reads back their levels, labels and
  // markers, then plans with them. Modules that chain on later are wrapped again (checked every 2 s).
  void prevO;
  let busy0 = false;
  let installed: typeof chart.overlay;
  const install = () => {
    if (installed && chart.overlay === installed) return;
    const inner = chart.overlay;
    chart.overlay = (g, tr) => {
      if (busy0) return inner?.(g, tr);
      busy0 = true;
      try {
        const on = S.on && !tr.priceBased;
        const cap = on ? startCapture(g, tr) : undefined;
        let got: ReturnType<NonNullable<typeof cap>['stop']> | undefined;
        try {
          inner?.(g, tr);
        } finally {
          got = cap?.stop();
        }
        if (got) {
          let extra: Array<{ price: number; label: string }> = [];
          try {
            extra = (chart.extraLines?.() ?? []).map((l) => ({ price: l.price, label: l.label }));
          } catch {
            /* a broken provider must not stop the plan */
          }
          // Price-axis pills drawn last frame (pVAH 3050.0, VWAP 3107.0…) are read as text at their own height.
          const r = levelsFromCapture({ ...got, texts: [...got.texts, ...axisTexts] }, tr, extra);
          const sig = r.levels.map((l) => `${l.label}@${l.price.toPrecision(8)}`).join('|');
          chartMk = r.markers;
          if (sig !== lvSig) {
            lvSig = sig;
            chartLv = r.levels;
          }
        }
        ensureRoom(tr);
        if (!on) return;
        if (S.showBt) drawBacktest(g, tr);
        const c = plan();
        if (c?.plan) draw(g, tr, c.plan, c.bars, c.tfMs);
      } finally {
        busy0 = false;
      }
    };
    installed = chart.overlay;
  };
  // The price-axis layer (after the overlays): its pills are levels too.
  let axisTexts: CapturedText[] = [];
  let axisInstalled: typeof chart.axisLayer;
  let busyAx = false;
  const installAxis = () => {
    if (axisInstalled && chart.axisLayer === axisInstalled) return;
    const innerAx = chart.axisLayer;
    chart.axisLayer = (g, tr, x, w) => {
      if (busyAx || !S.on) return innerAx?.(g, tr, x, w);
      busyAx = true;
      const cap = startTextCapture(g);
      try {
        innerAx?.(g, tr, x, w);
      } finally {
        axisTexts = cap.stop();
        busyAx = false;
      }
    };
    axisInstalled = chart.axisLayer;
  };
  install();
  installAxis();
  setTimeout(() => (install(), installAxis()), 0);
  setInterval(() => (install(), installAxis()), 2000);

  const pill = (g: CanvasRenderingContext2D, tr: ChartTransform, x: number, y: number, txt: string, fg: string, bg: string, border?: string, font = '600 11px Inter, system-ui, sans-serif', align: 'left' | 'right' | 'center' = 'left') => {
    g.font = font;
    const w = g.measureText(txt).width + 12;
    const h = 18;
    const x0 = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x0, y - h / 2, w, h, 4);
    g.fill();
    if (border) {
      g.strokeStyle = border;
      g.lineWidth = 1;
      g.stroke();
    }
    g.fillStyle = fg;
    g.textBaseline = 'middle';
    g.fillText(txt, x0 + 6, y + 0.5);
    tr.labels?.reserve({ x: x0, y: y - h / 2, w, h });
    return w;
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, p: TpPlan, bars: FootprintBar[], tfMs: number) => {
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const li = bars.length - 1;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const xLast = tr.tsToX(bars[li].start) + half;
    // The plan lives in the empty space right of price; when there is little room it overlaps the last candles.
    let x0 = Math.max(xLast + 12, 0);
    const x1 = right - 8;
    if (x1 - x0 < 220) x0 = Math.max(4, x1 - 300);
    const y = (v: number) => tr.pToY(v);
    const inView = (v: number) => y(v) >= top - 40 && y(v) <= bottom + 40;
    const biasCol = p.bias === 'bullish' ? C.bull : p.bias === 'bearish' ? C.bear : C.neu;
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();

    // Setups: zone box, label, stop, targets (the reference layout: plan boxes in the space right of price).
    // The forward plan belongs to the live candle: when the chart is scrolled back in history it is not drawn.
    const live = xLast <= right - 40;
    const shown = live ? p.setups.filter((s) => s.grade === 'A+') : [];
    const tPill = '700 12px Inter, system-ui, sans-serif';
    const hline = (v: number, col: string, w: number, dash: number[]) => {
      const yy = Math.round(y(v)) + 0.5;
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, yy);
      g.lineTo(x1, yy);
      g.stroke();
      g.setLineDash([]);
      return yy;
    };
    /** Right-aligned text on a line: above it, or below it when `below` (the stop of a long sits under its zone). */
    const label = (txt: string, xr: number, yy: number, col: string, font = tPill, below = false) => {
      g.font = font;
      g.fillStyle = col;
      g.textBaseline = below ? 'top' : 'bottom';
      const w = g.measureText(txt).width;
      g.fillText(txt, xr - w, below ? yy + 3 : yy - 2);
      tr.labels?.reserve({ x: xr - w, y: below ? yy + 2 : yy - 16, w, h: 16 });
    };
    for (const s of shown) {
      const col = C.aplus;
      const yh = y(s.zone.hi);
      const yl = y(s.zone.lo);
      const h = Math.max(14, Math.abs(yl - yh));
      const yb = Math.min(yh, yl) + Math.abs(yl - yh) / 2 - h / 2;
      if (inView(s.zone.mid)) {
        g.fillStyle = rgba(col, s.status === 'in zone' ? 0.28 : 0.14);
        g.fillRect(x0, yb, x1 - x0, h);
        g.strokeStyle = col;
        g.lineWidth = 1.6;
        g.strokeRect(Math.round(x0) + 0.5, Math.round(yb) + 0.5, x1 - x0, h);
        const title = `A+ ${s.dir === 1 ? 'LONG' : 'SHORT'} ${tpFmt(s.zone.lo)}-${tpFmt(s.zone.hi)}${s.status === 'in zone' ? ' · IN ZONE' : ''}`;
        pill(g, tr, x0 + (x1 - x0) * 0.6, yb + h / 2, title, '#04120a', col, undefined, '800 13px Inter, system-ui, sans-serif', 'center');
        // What stacks here: on the left, past the stop line (the STOP label sits on the right).
        const names = [...new Set(s.zone.members.map(memberName))].filter((k) => k !== 'round');
        const sub = `${names.slice(0, 4).join(' + ')}${names.length > 4 ? ` +${names.length - 4}` : ''} ${s.dir === 1 ? 'retest' : 'rally'} · ${s.rr.toFixed(1)}R to T2`;
        pill(g, tr, x0 + 4, s.dir === 1 ? Math.max(yb + h + 12, y(s.stop) + 13) : Math.min(yb - 12, y(s.stop) - 13), sub, rgba(col, 0.95), C.panel, undefined, '600 11px Inter, system-ui, sans-serif');
      }
      if (s !== shown[0]) continue;
      if (inView(s.stop)) {
        const ys = hline(s.stop, C.stop, 1.6, []);
        label(`STOP ${tpFmt(s.stop)}`, x1, ys, C.stop, '800 12.5px Inter, system-ui, sans-serif', s.dir === 1);
      }
      s.targets.forEach((t, k) => {
        if (!inView(t.price)) return;
        const last = k === s.targets.length - 1;
        if (last && t.lo !== undefined && t.hi !== undefined) {
          // The last target is an area (the next zone or the extension): a box like the entry zone.
          const ya = y(t.hi);
          const yb2 = y(t.lo);
          const hh = Math.max(10, Math.abs(yb2 - ya));
          const top2 = Math.min(ya, yb2) + Math.abs(yb2 - ya) / 2 - hh / 2;
          g.fillStyle = rgba(C.tgt, 0.12);
          g.fillRect(x0 + (x1 - x0) * 0.62, top2, (x1 - x0) * 0.38, hh);
          g.strokeStyle = C.tgt;
          g.lineWidth = 1.4;
          g.strokeRect(Math.round(x0 + (x1 - x0) * 0.62) + 0.5, Math.round(top2) + 0.5, (x1 - x0) * 0.38, hh);
          label(`T${k + 1} ${tpFmt(Math.min(t.lo, t.hi))}-${tpFmt(Math.max(t.lo, t.hi))}`, x1, s.dir === 1 ? top2 : top2 + hh + 18, C.tgt, '800 13px Inter, system-ui, sans-serif');
          return;
        }
        const yt = Math.round(y(t.price)) + 0.5;
        g.strokeStyle = C.tgt;
        g.lineWidth = 1.3;
        g.setLineDash([6, 4]);
        g.beginPath();
        g.moveTo(x0 + (x1 - x0) * 0.45, yt);
        g.lineTo(x1, yt);
        g.stroke();
        g.setLineDash([]);
        label(`T${k + 1} ${tpFmt(t.price)}  ${t.label}`, x1, yt, C.tgt, '600 11.5px Inter, system-ui, sans-serif');
      });
    }

    // Scenario path: into the A+ zone, a bounce, a higher low (lower high), then on to the last target with an arrow.
    if (live && S.showPath && p.path) {
      const xs = [xLast, x0 + (x1 - x0) * 0.12, x0 + (x1 - x0) * 0.3, x0 + (x1 - x0) * 0.43, x0 + (x1 - x0) * 0.82];
      g.strokeStyle = 'rgba(229,231,235,.9)';
      g.lineWidth = 2.2;
      g.lineJoin = 'round';
      g.setLineDash([]);
      g.beginPath();
      p.path.forEach((v, k) => (k ? g.lineTo(xs[k], y(v)) : g.moveTo(xs[k], y(v))));
      g.stroke();
      const xa = xs[4];
      const ya = y(p.path[4]);
      const ang = Math.atan2(ya - y(p.path[3]), xa - xs[3]);
      g.fillStyle = 'rgba(243,244,246,.98)';
      g.beginPath();
      g.moveTo(xa + 4 * Math.cos(ang), ya + 4 * Math.sin(ang));
      g.lineTo(xa - 16 * Math.cos(ang - 0.35), ya - 16 * Math.sin(ang - 0.35));
      g.lineTo(xa - 10 * Math.cos(ang), ya - 10 * Math.sin(ang));
      g.lineTo(xa - 16 * Math.cos(ang + 0.35), ya - 16 * Math.sin(ang + 0.35));
      g.closePath();
      g.fill();
    }

    // No chase: over the last candle, on the stretched side.
    if (live && p.noChase) {
      const ext = p.stretch >= 0 ? bars[li].high : bars[li].low;
      const yp = y(ext) + (p.stretch >= 0 ? -24 : 24);
      pill(g, tr, Math.max(8, xLast - 150), Math.max(top + 64, Math.min(bottom - 12, yp)), `NO CHASE  (~${Math.abs(p.stretch).toFixed(2)}σ ${p.stretch >= 0 ? 'above' : 'below'} VWAP)`, '#fff', 'rgba(239,68,68,.95)', undefined, '800 12.5px Inter, system-ui, sans-serif');
    }

    // Missed A+ today: the retest circled, with its plan underneath.
    let missBox: { x: number; y0: number; y1: number } | undefined;
    if (S.showMissed && p.missed && p.missed.i < bars.length) {
      const m = p.missed;
      const xm = tr.tsToX(bars[m.i].start);
      const ym = y(m.dir === 1 ? bars[m.i].low : bars[m.i].high);
      if (xm > -20 && xm < right && ym > top && ym < bottom) {
        g.strokeStyle = C.gold;
        g.lineWidth = 2;
        g.beginPath();
        g.ellipse(xm, ym, Math.max(18, half * 6), 12, 0, 0, Math.PI * 2);
        g.stroke();
        const ly = m.dir === 1 ? ym + 34 : ym - 52;
        const t1 = `MISSED A+: ${tpFmt(m.entry)} retest  (${m.members.join(' + ')})`;
        g.font = '800 13px Inter, system-ui, sans-serif';
        const lx = Math.min(Math.max(4, xm - 180), right - g.measureText(t1).width - 20);
        pill(g, tr, lx, ly, t1, '#1a1000', C.gold, undefined, '800 13px Inter, system-ui, sans-serif');
        missBox = { x: lx, y0: Math.min(ly, ly + 23) - 12, y1: Math.max(ly, ly + 23) + 12 };
        pill(g, tr, lx, ly + 23, `entry ~${tpFmt(m.entry)}   stop ${tpFmt(m.stop)}   target ${m.targetLabel} ${tpFmt(m.target)}   ≈ ${m.achievedR.toFixed(0)}R`, '#1a1000', 'rgba(251,191,36,.85)', undefined, '600 11.5px Inter, system-ui, sans-serif');
      }
    }

    // Today's story under (over) the day's extreme.
    if (p.story && p.story.i < bars.length) {
      const xs = tr.tsToX(bars[p.story.i].start);
      let ys = y(p.story.price) + (p.bias === 'bearish' ? -40 : 40);
      // Keep clear of the MISSED A+ labels (the base of the story is often that very retest).
      if (missBox && ys > missBox.y0 - 14 && ys < missBox.y1 + 14) ys = p.bias === 'bearish' ? missBox.y0 - 16 : missBox.y1 + 16;
      if (xs > -200 && xs < right + 200 && ys > top && ys < bottom) pill(g, tr, Math.min(Math.max(8, xs), right - 20), ys, p.story.text, '#111827', 'rgba(229,231,235,.92)', undefined, '600 12px Inter, system-ui, sans-serif', 'center');
    }

    // Invalidation, pinned on the right at the level it hands over to.
    if (shown[0] && p.invalidShort && p.invalidAt !== undefined) {
      const yi = Math.min(bottom - 10, Math.max(top + 70, y(p.invalidAt)));
      g.font = '500 11.5px Inter, system-ui, sans-serif';
      g.fillStyle = 'rgba(203,213,225,.9)';
      g.textBaseline = 'bottom';
      const w = g.measureText(p.invalidShort).width;
      g.fillText(p.invalidShort, Math.max(4, x1 - w), yi - 3);
      g.strokeStyle = 'rgba(203,213,225,.45)';
      g.lineWidth = 1;
      g.setLineDash([3, 4]);
      g.beginPath();
      g.moveTo(Math.max(4, x1 - w), Math.round(yi) + 0.5);
      g.lineTo(x1, Math.round(yi) + 0.5);
      g.stroke();
      g.setLineDash([]);
    }

    // Title bar.
    {
      const nA = p.setups.filter((s) => s.grade === 'A+').length;
      const head = `${sym()} · ${tfLabel(tfMs)} · Trade Plan  |  Bias: ${p.headline}`;
      g.font = '700 14px Inter, system-ui, sans-serif';
      const w = Math.min(right - 16, g.measureText(head).width + 28);
      const xh = Math.max(8, right / 2 - w / 2);
      const yh = top + 8;
      g.fillStyle = C.panel;
      g.beginPath();
      g.roundRect?.(xh, yh, w, 26, 6);
      g.fill();
      g.strokeStyle = biasCol;
      g.lineWidth = 1.5;
      g.stroke();
      g.fillStyle = C.ink;
      g.textBaseline = 'middle';
      g.fillText(head, xh + 14, yh + 13.5, w - 28);
      tr.labels?.reserve({ x: xh, y: yh, w, h: 26 });
      const sub = `${nA} A+ setup${nA === 1 ? '' : 's'} · price ${p.stretch >= 0 ? '+' : ''}${p.stretch.toFixed(2)}σ vs VWAP ${tpFmt(p.vwap)} · ${p.news.blocking ? '⚠ news window' : p.news.text.startsWith('Synthetic') ? 'synthetic: technicals only' : 'news clear'}`;
      pill(g, tr, right / 2, yh + 40, sub, C.mute, C.panel, undefined, '500 10.5px Inter, system-ui, sans-serif', 'center');
    }
    g.restore();
  };

  // ── Window ──
  const bodies = new Set<HTMLElement>();
  let ai: { text?: string; error?: string; model?: string; at?: number; sym?: string } = {};
  let busy = false;
  let hasKey: boolean | undefined;
  let renderQueued = false;
  const scheduleRender = () => {
    if (renderQueued || !bodies.size) return;
    renderQueued = true;
    setTimeout(() => {
      renderQueued = false;
      render();
    }, 800);
  };
  const askAi = async () => {
    const a = api();
    if (!a) {
      ai = { error: 'Kumo AI needs the desktop app (the NVIDIA key is kept in its main process).' };
      return render();
    }
    const c = plan();
    if (!c?.plan) {
      ai = { error: 'Not enough candles on the chart yet.' };
      return render();
    }
    busy = true;
    render();
    const act = active().map((x) => ({ ...x, meaning: knowledgeFor(x.name) }));
    const pr = planPrompt(c.plan, { symbol: sym(), tf: tfLabel(c.tfMs), active: act, chart: { levels: chartLv.map((l) => ({ label: l.label, price: l.price })), markers: chartMk.map((m) => m.text) } });
    try {
      const r = await a.forecast({ ...pr, maxTokens: 1800 });
      ai = { ...r, at: Date.now(), sym: sym() };
    } catch (e) {
      ai = { error: String((e as Error).message ?? e) };
    }
    busy = false;
    render();
  };
  const render = () => {
    if (!bodies.size) return;
    const c = plan();
    const p = c?.plan;
    const act = active();
    const num = (k: keyof TpParams, label: string, stp: string) => `<label class="kp-f"><span>${esc(label)}</span><input type="number" step="${stp}" min="0" data-kp="p.${k}" value="${S.p[k]}"></label>`;
    const chk = (k: keyof Ui, label: string) => `<label><input type="checkbox" data-kp="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const setupRow = (s: TpSetup) =>
      `<tr><td><b class="${s.grade === 'A+' ? 'kp-a' : 'kp-b'}">${s.grade}</b> ${s.dir === 1 ? 'Long' : 'Short'}</td><td>${tpFmt(s.zone.lo)}–${tpFmt(s.zone.hi)}</td><td class="kp-dn">${tpFmt(s.stop)}</td><td>${s.targets.map((t) => tpFmt(t.price)).join(' / ')}</td><td>${s.rr.toFixed(1)}R</td><td>${esc(s.status)}</td></tr><tr class="kp-why"><td colspan="6">${esc(s.why.join(' · '))}${s.downgrade.length ? ` · <span class="kp-dn">not A+: ${esc(s.downgrade.join('; '))}</span>` : ''}</td></tr>`;
    const biasCls = p?.bias === 'bullish' ? 'kp-up' : p?.bias === 'bearish' ? 'kp-dn' : 'kp-neu';
    const actHtml = act.length
      ? `<ul class="kp-ul">${act
          .map((a) => {
            const k = knowledgeFor(a.name);
            return `<li><b>${esc(a.name)}</b>${a.head ? ` — ${esc(a.head)}` : ''}${k ? `<div class="kp-muted"><i>${esc(k.measures)}</i></div>` : ''}${a.lines?.length ? `<div class="kp-muted">${a.lines.slice(0, 4).map(esc).join('<br>')}</div>` : ''}</li>`;
          })
          .join('')}</ul>`
      : '<div class="kp-note">No other indicator is switched on. Kumo still uses its own levels (value area, VWAP bands, day high / low, POC, swings).</div>';
    const lvHtml = (pl: TpPlan) => {
      if (!chartLv.length && !chartMk.length) return '<div class="kp-note">No indicator levels on screen yet: switch on indicators (VP Suite, MSNR, key levels, liquidity…) and keep their lines in view.</div>';
      const key = (label: string, price: number) => `${label.toLowerCase()}@${price.toPrecision(8)}`;
      const inZone = new Set(pl.setups.flatMap((s) => s.zone.members.filter((m) => m.kind === 'ind').map((m) => key(m.label, m.price))));
      const used = new Set(pl.levels.filter((l) => l.kind === 'ind').map((l) => key(l.label, l.price)));
      const rows = chartLv
        .slice()
        .sort((a, b) => Math.abs(a.price - pl.price) - Math.abs(b.price - pl.price))
        .slice(0, 24)
        .map((l) => {
          const k = key(l.label, Number(l.price.toPrecision(10)));
          const st = inZone.has(k) ? '<b class="kp-a">in the A+ zone</b>' : used.has(k) ? 'used' : '<span class="kp-muted">same as a Kumo level / out of reach</span>';
          return `<tr><td>${esc(l.label)}</td><td>${tpFmt(l.price)}</td><td>${l.w}</td><td>${st}</td></tr>`;
        })
        .join('');
      return `${rows ? `<table class="kp-t"><tr><th>Indicator level</th><th>Price</th><th>Weight</th><th>In the plan</th></tr>${rows}</table>` : ''}${chartMk.length ? `<div class="kp-muted">Markers on the chart: ${chartMk.map((m) => esc(m.text)).join(' · ')}</div>` : ''}`;
    };
    const html = `<div class="kp">
<div class="kp-bar"><button class="kp-btn ${S.on ? 'kp-on' : ''}" data-kp-act="toggle">${S.on ? '✓ Plan on chart' : 'Draw plan on chart'}</button><button class="kp-btn kp-ai" data-kp-act="ai" ${busy ? 'disabled' : ''}>${busy ? 'Kumo is thinking…' : '🧠 Ask Kumo AI'}</button>${chk('alerts', 'Alert when price enters an A+ zone')}</div>
${hasKey === false ? '<div class="kp-note">Add your NVIDIA key in 🔮 TM Kumo AI forecast to get Kumo’s written analysis. The plan below works without it.</div>' : ''}
${
  p && c
    ? `<div class="kp-card"><div class="kp-head ${biasCls}">${esc(p.headline)}</div>
<div class="kp-muted">${esc(sym())} · ${tfLabel(c.tfMs)} · price ${tpFmt(p.price)} · VWAP ${tpFmt(p.vwap)} · ${p.stretch >= 0 ? '+' : ''}${p.stretch.toFixed(2)}σ · ATR ${tpFmt(p.atr)}${p.noChase ? ' · <b class="kp-dn">no chase</b>' : ''}</div>
<div class="kp-muted">Bias score ${p.biasScore >= 0 ? '+' : ''}${p.biasScore}: ${esc(p.biasWhy.join(', ') || 'mixed')}</div></div>
<div class="kp-h">ENTRIES</div>${p.setups.length ? `<table class="kp-t"><tr><th>Grade</th><th>Zone</th><th>Stop</th><th>T1 / T2 / T3</th><th>R:R</th><th>Now</th></tr>${p.setups.map(setupRow).join('')}</table>` : '<div class="kp-note">No A+ setup near price: stay flat until price comes to a level where several levels stack up.</div>'}
${p.missed ? `<div class="kp-miss">Missed today: ${p.missed.dir === 1 ? 'long' : 'short'} retest of ${esc(p.missed.members.join(' + '))} at ${tpFmt(p.missed.entry)} · stop ${tpFmt(p.missed.stop)} · target ${esc(p.missed.targetLabel)} ${tpFmt(p.missed.target)} reached ≈ ${p.missed.achievedR.toFixed(1)}R</div>` : ''}
<div class="kp-note">${esc(p.invalidation)}</div>
<div class="kp-h">FUNDAMENTALS</div><div class="kp-note">${esc(p.news.text)}</div>
<div class="kp-h">INDICATORS KUMO SEES ON THIS CHART (${act.length})</div>${actHtml}
<div class="kp-h">LEVELS READ FROM THE INDICATORS’ DRAWINGS (${chartLv.length})</div>${lvHtml(p)}
<div class="kp-h">KUMO AI ANALYSIS</div>${ai.error ? `<div class="kp-err">${esc(ai.error)}</div>` : ai.text && ai.sym === sym() ? `<div class="kp-ai-out">${mdLite(ai.text)}</div><div class="kp-muted">${esc(ai.model ?? '')} · ${new Date(ai.at ?? 0).toLocaleTimeString()}</div>` : `<div class="kp-note">${planNarrative(p, act.map((a) => a.name)).map(esc).join('<br>')}</div>`}`
    : '<div class="kp-note">Load a chart with at least a day of candles to build the plan.</div>'
}
<div class="kp-h">BACKTEST — HOW KUMO’S PAST SETUPS PLAYED OUT</div>
<div class="kp-row"><label>Exit at <select data-kp="btExit">${[1, 2, 3].map((k) => `<option value="${k}" ${S.btExit === k ? 'selected' : ''}>T${k}</option>`).join('')}</select></label><label class="kp-f"><span>Order valid (candles)</span><input type="number" min="1" step="1" data-kp="btExpiry" value="${S.btExpiry}"></label>${chk('btBe', 'Stop to break-even after T1')}${chk('showBt', 'Show past setups on the chart')}<button class="kp-btn" data-kp-act="bt" ${btBusy ? 'disabled' : ''}>${btBusy ? 'Replaying…' : '▶ Run backtest on loaded history'}</button></div>
${btErr ? `<div class="kp-err">${esc(btErr)}</div>` : ''}${btHtml()}
<div class="kp-h">RULES</div>
<div class="kp-grid">${num('minScore', 'A+ needs confluence score', '0.5')}${num('minRr', 'A+ needs R:R to T2', '0.25')}${num('clusterAtr', 'Levels merge within (× ATR)', '0.05')}${num('stopAtr', 'Stop beyond zone (× ATR)', '0.05')}${num('chaseSigma', 'No chase beyond (σ from VWAP)', '0.25')}${num('maxZoneAtr', 'Zones within (× ATR of price)', '0.5')}${num('newsMin', 'News blackout (min)', '5')}</div>
<div class="kp-row">${chk('showPath', 'Scenario path')}${chk('showMissed', 'Missed A+ of today')}</div>
<div class="kp-muted">Levels and grades are computed from the candles, never by the AI. Signals only — nothing is traded. Not financial advice.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const setOn = (v: boolean) => {
    S.on = v;
    save();
    ensureRoom();
    cache = undefined;
    syncBtns();
    app.dirty = true;
    render();
  };
  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = (t.closest('[data-kp-act]') as HTMLElement | null)?.dataset.kpAct;
    if (e.type === 'click' && act === 'toggle') return setOn(!S.on);
    if (e.type === 'click' && act === 'ai') return void askAi();
    if (e.type === 'click' && act === 'bt') return runBacktest();
    const jump = (t.closest('[data-kp-jump]') as HTMLElement | null)?.dataset.kpJump;
    if (e.type === 'click' && jump) {
      chart.scrollToTs(Number(jump));
      app.dirty = true;
      return;
    }
    if (e.type !== 'change') return;
    const el = t as HTMLInputElement;
    const k = el.dataset.kp;
    if (!k) return;
    if (k.startsWith('p.')) {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0) return;
      (S.p as unknown as Record<string, number>)[k.slice(2)] = k === 'p.minScore' ? Math.max(2, v) : v;
    } else if (k === 'btExit') S.btExit = (Math.min(3, Math.max(1, Number(el.value))) || 2) as 1 | 2 | 3;
    else if (k === 'btExpiry') {
      const v = Math.floor(Number(el.value));
      if (!(v >= 1)) return;
      S.btExpiry = v;
    } else (S as unknown as Record<string, unknown>)[k] = el.checked;
    save();
    cache = undefined;
    app.dirty = true;
    render();
  };

  const style = document.createElement('style');
  style.textContent = `.kp{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:420px;max-width:760px}
.kp-bar,.kp-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.kp-btn{padding:5px 12px;border-radius:5px;border:1px solid var(--border,#3a2a20);background:transparent;color:inherit;cursor:pointer;font-weight:600}
.kp-btn.kp-on{background:#14532d;border-color:#22c55e;color:#dcfce7}
.kp-btn.kp-ai{background:var(--accent,#f2b705);color:#1a1000;border:0}
.kp-btn:disabled{opacity:.55;cursor:default}
.kp-card{border:1px solid var(--border,#3a2a20);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:3px}
.kp-head{font-size:15px;font-weight:800;letter-spacing:.01em}
.kp-up{color:#22c55e}.kp-dn{color:#ef4444}.kp-neu{color:#f59e0b}.kp-a{color:#22c55e}.kp-b{color:#3b82f6}
.kp-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.05em;color:var(--muted,#94a3b8)}
.kp-note,.kp-muted{color:var(--muted,#94a3b8);font-size:11px;line-height:1.4}
.kp-err{color:#ef4444}
.kp-miss{color:#fbbf24;font-size:11.5px}
.kp-t{border-collapse:collapse;width:100%;font-size:11.5px}
.kp-t th,.kp-t td{padding:3px 6px;text-align:left;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.kp-why td{white-space:normal;color:var(--muted,#94a3b8);font-size:10.5px;padding-top:0}
.kp-ul{margin:2px 0 0 16px;padding:0;display:flex;flex-direction:column;gap:3px}
.kp-scroll{max-height:260px;overflow:auto}
.kp-jump{cursor:pointer}.kp-jump:hover td{background:rgba(255,255,255,.04)}
.kp-grid{display:grid;grid-template-columns:1fr 1fr;gap:4px 14px}
.kp-f{display:flex;justify-content:space-between;align-items:center;gap:6px}
.kp-f input{width:70px}
.kp-ai-out{border-left:3px solid var(--accent,#f2b705);padding:4px 10px;line-height:1.45}
.kp-ai-out h2,.kp-ai-out h3{font-size:12.5px;margin:8px 0 2px}
#kumoPlanChartBtn{position:absolute;top:8px;right:84px;z-index:6;display:flex;align-items:center;gap:6px;padding:4px 10px;border-radius:14px;border:1px solid rgba(148,163,184,.35);background:rgba(11,15,25,.85);color:#e5e7eb;font:600 12px Inter,system-ui,sans-serif;cursor:pointer;backdrop-filter:blur(4px)}
#kumoPlanChartBtn:hover{border-color:#22c55e}
#kumoPlanChartBtn.kp-on{border-color:#22c55e;box-shadow:0 0 0 1px rgba(34,197,94,.35) inset}
#kumoPlanChartBtn .kp-badge{min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:#22c55e;color:#04120a;font-size:10px;line-height:16px;text-align:center}
#kumoPlanChartBtn .kp-gear{opacity:.7;padding-left:6px;border-left:1px solid rgba(148,163,184,.35)}`;
  document.head.append(style);

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'kumo-plan',
        title: '🧭 Kumo trade plan — active indicators · confluence · A+ entries only',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          void api()
            ?.status()
            .then((s) => {
              hasKey = s.hasKey;
              render();
            })
            .catch(() => undefined);
          render();
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'kumo-plan' } }));

  // On-chart button: click = plan on / off, ⚙ (or right-click) = the window.
  let chartBtn: HTMLButtonElement | null = null;
  const cell = document.querySelector<HTMLElement>('#charts .cell.main');
  if (cell) {
    if (getComputedStyle(cell).position === 'static') cell.style.position = 'relative';
    chartBtn = document.createElement('button');
    chartBtn.id = 'kumoPlanChartBtn';
    chartBtn.type = 'button';
    chartBtn.title = 'Kumo trade plan: reads the indicators on this chart, marks the A+ entries, stops and targets. Click to show / hide; ⚙ or right-click for the analysis and Ask Kumo AI.';
    chartBtn.innerHTML = '<span>🧭 Kumo Plan</span><span class="kp-badge" hidden></span><span class="kp-gear" data-kp-gear>⚙</span>';
    chartBtn.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-kp-gear]')) return open();
      setOn(!S.on);
      if (S.on) open();
    });
    chartBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    cell.append(chartBtn);
  }
  // Ribbon: Indicators → Institutional, next to TM Kumo AI.
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  if (col) {
    const ribBtn = document.createElement('button');
    ribBtn.id = 'kumoPlanBtn';
    ribBtn.textContent = '🧭 Kumo trade plan';
    ribBtn.title = 'Kumo reads the active indicators and the key levels, then marks the A+ entries with stops and targets';
    ribBtn.addEventListener('click', () => {
      if (!S.on) setOn(true);
      open();
    });
    col.append(ribBtn);
  }
  function syncBtns() {
    chartBtn?.classList.toggle('kp-on', S.on);
    const n = cache?.plan?.setups.filter((s) => s.grade === 'A+').length ?? 0;
    const badge = chartBtn?.querySelector<HTMLElement>('.kp-badge');
    if (badge) {
      badge.hidden = !S.on || n === 0;
      badge.textContent = `${n} A+`;
    }
  }
  setInterval(() => {
    if (S.on) {
      plan();
      syncBtns();
    }
  }, 2000);
  syncBtns();

  registerChartLayer('kumo-plan', { label: 'Kumo trade plan', isOn: () => S.on, off: () => setOn(false) });
}
