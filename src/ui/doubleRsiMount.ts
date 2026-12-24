/**
 * Double RSI on the chart — Indicators & Strategies → DOUBLE RSI (Pack 13, "direction first, entry second"):
 *  - "Double RSI": adds the pane (yellow RSI 14 = direction, red RSI 8 = timing, the 50 line and the range band;
 *    library.ts id doubleRsi) and the price-chart layer; click again to remove both.
 *  - Price chart: BUY / SELL labels at the signal candles, "Buy Entry / Sell Entry", "SL" and "TP" lines with the
 *    risk / reward box (stop red, target green) until the exit, the result in R; a status bar (bias with the yellow
 *    value, red value and direction, state, last results); alerts to the Signals & Trades log (text or JSON).
 *  - The RULES (lengths, range band, pullback, trigger, target, HTF bias, sessions) are the pane's inputs: click
 *    "Double RSI" in the pane legend to edit them. "Chart settings" holds only the drawing / alert options.
 * Closed candles only; nothing is traded.
 *
 * Usage (main.ts): mountDoubleRsi({ app, chart, indicators: indicatorsHandle.manager });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { DRSI_DEFAULTS, DrsiBar, drsiParamsFromInputs, DrsiParams, DrsiResult, runDoubleRsi } from '../indicators/doubleRsi';
import type { IndicatorManager } from '../indicators/manager';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { dirSuffix } from '../notify/dirAlert';
import { panelPos } from './panelDrag';

const ID = 'doubleRsi';
const KEY = 'trademax.doubleRsi.v1';

interface DrsiUi {
  enabled: boolean;
  labels: boolean;
  boxes: boolean;
  /** Boxes / labels for the newest N signals. */
  maxTrades: number;
  dashboard: boolean;
  alerts: boolean;
  alertJson: boolean;
  biasAlerts: boolean;
}
const UI_DEFAULTS: DrsiUi = { enabled: false, labels: true, boxes: true, maxTrades: 5, dashboard: true, alerts: true, alertJson: false, biasAlerts: false };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
};
const BUY = '#26a69a', SELL = '#ef5350';

/** The rules the chart uses (the Double RSI pane's inputs, else the defaults); also read by the alert scanner. */
let currentParams: (() => DrsiParams) | undefined;
export const doubleRsiParams = (): DrsiParams => currentParams?.() ?? { ...DRSI_DEFAULTS };

export function mountDoubleRsi(ctx: { app: OrderflowApp; chart: ChartView; indicators: IndicatorManager }): void {
  const { app, chart, indicators } = ctx;
  const S: DrsiUi = (() => {
    try {
      return { ...UI_DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DrsiUi>) };
    } catch {
      return { ...UI_DEFAULTS };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const inst = () => indicators.instances.find((x) => x.indicatorId === ID);
  /** The rules: the pane's inputs (the same numbers as the pane), else the defaults. */
  const params = (): DrsiParams => {
    const i = inst();
    return i ? drsiParamsFromInputs(i.inputs as Record<string, number | string | boolean>) : { ...DRSI_DEFAULTS };
  };
  currentParams = params;

  type Cache = { key: string; bars: DrsiBar[]; res: DrsiResult; p: DrsiParams };
  let cache: Cache | undefined;
  let alertedT = 0;
  let lastBias = 0;
  const state = (): Cache | undefined => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 30) return undefined;
    const last = closed[closed.length - 1];
    const p = params();
    const key = `${JSON.stringify(p)}|${app.feed?.symbol ?? ''}|${app.cfg.timeframeMs}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = closed.slice(-2000).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
      const prev = cache;
      cache = { key, bars, res: runDoubleRsi(bars, p), p };
      if (prev && prev.bars.length && last.start > prev.bars[prev.bars.length - 1].t) fireAlerts(cache);
    }
    return cache;
  };

  // ── Alerts: once per closed live candle ──
  const fireAlerts = (cs: Cache) => {
    const li = cs.bars.length - 1;
    const t = cs.bars[li]?.t ?? 0;
    if (!S.alerts || !S.enabled || t <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = t;
    const sym = app.feed?.symbol ?? '';
    const tfMin = Math.round((app.cfg.timeframeMs || 60_000) / 60_000);
    const { res } = cs;
    const b = res.bias[li];
    if (S.biasAlerts && b !== lastBias)
      app.pushEvent({ ts: Date.now(), level: 'info', text: S.alertJson ? JSON.stringify({ event: 'BIAS', bias: b === 1 ? 'BULL' : b === -1 ? 'BEAR' : 'RANGE', ticker: sym, tf: tfMin, rsi14: Number(res.slow[li].toFixed(1)) }) : `Double RSI · bias ${b === 1 ? 'BULL' : b === -1 ? 'BEAR' : 'RANGE'} (yellow ${res.slow[li].toFixed(1)}) · ${sym}` });
    lastBias = b;
    for (const tr of res.trades) {
      if (tr.i !== li) continue;
      const side = tr.dir === 1 ? 'BUY' : 'SELL';
      const j = { event: side, ticker: sym, tf: tfMin, rsi14: Number(tr.rsiSlow.toFixed(1)), rsi8: Number(tr.rsiFast.toFixed(1)), entry: tr.entry, sl: tr.stop, tp: Number.isFinite(tr.tp) ? tr.tp : null };
      app.pushEvent({ ts: Date.now(), level: 'signal', text: S.alertJson ? JSON.stringify(j) : `Double RSI · ${side} ${sym} @ ${fmtP(tr.entry)} · SL ${fmtP(tr.stop)} · TP ${Number.isFinite(tr.tp) ? fmtP(tr.tp) : 'RSI exit'} · yellow ${tr.rsiSlow.toFixed(1)} · red ${tr.rsiFast.toFixed(1)}${dirSuffix(dirOf('double-rsi'), { dir: tr.dir, entry: tr.entry, stop: tr.stop, target: tr.tp })}` });
    }
  };

  // ── Price-chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const cs = state();
    if (cs) draw(g, tr, cs);
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, cs: Cache) => {
    const tf = app.cfg.timeframeMs || 60_000;
    const { bars, res } = cs;
    const li = bars.length - 1;
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const xT = (i: number) => tr.tsToX(i < bars.length ? bars[Math.max(0, i)].t : bars[li].t + (i - li) * tf);
    const xC = (i: number) => xT(i) + (xT(i + 1) - xT(i)) / 2;
    const yOf = (p: number) => tr.pToY(p);
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : fmtP(p));
    const firstT = (app.fp?.bars ?? [])[Math.max(0, tr.first)]?.start ?? 0;
    const tag = (txt: string, x: number, y: number, col: string, bg = '#0d1117') => {
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(txt).width + 8;
      const yy = Math.max(top + 8, Math.min(tr.priceBottom - 8, y));
      g.fillStyle = rgba(bg, 0.88);
      g.fillRect(x, yy - 7, w, 14);
      g.strokeStyle = col;
      g.strokeRect(x + 0.5, yy - 6.5, w - 1, 13);
      g.fillStyle = col;
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, x + 4, yy + 0.5);
    };
    const dash = (x0: number, x1: number, y: number, col: string) => {
      g.strokeStyle = col;
      g.lineWidth = 1;
      g.setLineDash([5, 4]);
      g.beginPath();
      g.moveTo(x0, Math.round(y) + 0.5);
      g.lineTo(x1, Math.round(y) + 0.5);
      g.stroke();
      g.setLineDash([]);
    };
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();

    const shown = res.trades.slice(-Math.max(1, S.maxTrades)).filter((t) => bars[Math.min(li, t.outcome?.exitI ?? li)].t >= firstT);
    for (const t of shown) {
      const col = t.dir === 1 ? BUY : SELL;
      const x = xC(t.i);
      // BUY label under the candle / SELL label over it.
      if (S.labels) {
        const y = t.dir === 1 ? yOf(bars[t.i].l) + 14 : yOf(bars[t.i].h) - 14;
        g.font = '700 10px system-ui, sans-serif';
        const txt = t.dir === 1 ? 'BUY' : 'SELL';
        const w = g.measureText(txt).width + 8;
        g.fillStyle = col;
        g.fillRect(x - w / 2, y - 7, w, 14);
        g.fillStyle = '#ffffff';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(txt, x, y + 0.5);
      }
      if (!S.boxes || dirFlipped('double-rsi')) continue;
      // The risk / reward box from the signal to the exit (or the right edge while open).
      const x0 = xT(t.i + 1);
      const x1 = t.outcome ? xT(t.outcome.exitI + 1) : xR;
      const w = Math.max(8, Math.min(xR, x1) - x0);
      const yE = yOf(t.entry), yS = yOf(t.stop);
      const hasTp = Number.isFinite(t.tp);
      const yG = hasTp ? yOf(t.tp) : yE + (yE - yS) * 2;
      g.fillStyle = 'rgba(239,68,68,0.16)';
      g.fillRect(x0, Math.min(yE, yS), w, Math.abs(yS - yE));
      g.fillStyle = 'rgba(38,166,154,0.16)';
      g.fillRect(x0, Math.min(yE, yG), w, Math.abs(yG - yE));
      dash(x0, x0 + w, yE, '#ffffff');
      dash(x0, x0 + w, yS, '#ffffff');
      if (hasTp) dash(x0, x0 + w, yG, '#ffffff');
      const risk = Math.abs(t.entry - t.stop);
      const lx = x0 + w + 4 > xR - 120 ? x0 + 2 : x0 + w + 4;
      tag(`${t.dir === 1 ? 'Buy Entry' : 'Sell Entry'} ${fmt(t.entry)}`, lx, yE, '#ffffff');
      tag(`SL ${fmt(t.stop)}`, lx, yS + (t.dir === 1 ? 8 : -8), '#ffffff', '#7f1d1d');
      if (hasTp) tag(`TP ${fmt(t.tp)} (${(Math.abs(t.tp - t.entry) / risk).toFixed(1)}R)`, lx, yG + (t.dir === 1 ? -8 : 8), '#ffffff', '#1b5e20');
      const o = t.outcome;
      const rNow = ((bars[li].c - t.entry) * t.dir) / risk;
      const resTxt = o ? `${o.r >= 0 ? '+' : ''}${o.r.toFixed(2)}R · ${o.how === 'tp' ? 'target' : o.how === 'sl' ? 'stop' : o.how === 'rsi' ? 'RSI exit' : 'time'}` : `open · ${rNow >= 0 ? '+' : ''}${rNow.toFixed(2)}R`;
      tag(resTxt, x0 + 2, yE + (t.dir === 1 ? 10 : -10), o ? (o.r > 0 ? BUY : o.r < 0 ? SELL : '#9e9e9e') : '#f2b705');
    }
    g.restore();

    // Status bar (top centre): Bias: BULL (Y 58.3) | Fast 49.1 ↑ | State | Last 50: Win % · Avg R.
    if (S.dashboard) {
      const y = res.slow[li], f = res.fast[li], fp = res.fast[li - 1];
      const b = res.bias[li];
      const done = res.trades.filter((t) => t.outcome).slice(-50);
      const wins = done.filter((t) => t.outcome!.r > 0).length;
      const avg = done.length ? done.reduce((s, t) => s + t.outcome!.r, 0) / done.length : 0;
      const st = res.state === 'in-trade' ? 'In trade' : res.state === 'range' ? 'Range — no trade' : res.state === 'pullback' ? 'Pullback — armed' : 'Waiting for a pullback';
      const parts = [
        'Double RSI',
        `Bias: ${b === 1 ? 'BULL' : b === -1 ? 'BEAR' : 'RANGE'} (Y ${Number.isFinite(y) ? y.toFixed(1) : '—'})`,
        cs.p.htfMin ? `HTF ${cs.p.htfMin}m: ${res.htfBias[li] === 1 ? 'BULL' : res.htfBias[li] === -1 ? 'BEAR' : 'RANGE'}` : '',
        `Fast ${Number.isFinite(f) ? f.toFixed(1) : '—'} ${f > fp ? '↑' : f < fp ? '↓' : '→'}`,
        `State: ${st}`,
        done.length ? `Last ${done.length}: Win ${Math.round((wins / done.length) * 100)}% · Avg ${avg >= 0 ? '+' : ''}${avg.toFixed(2)}R` : 'No closed signals yet',
      ].filter(Boolean);
      g.save();
      g.font = '600 11px system-ui, sans-serif';
      const txt = parts.join('  |  ');
      const w = g.measureText(txt).width + 16;
      const { x: x0, y: y0 } = panelPos('doubleRsiMount:status', Math.max(8, (xR - w) / 2), top + 48, w, 18);
      tr.labels?.reserve({ x: x0, y: y0, w, h: 18 });
      g.fillStyle = rgba('#0d1117', 0.88);
      g.fillRect(x0, y0, w, 18);
      g.strokeStyle = b === 1 ? rgba(BUY, 0.7) : b === -1 ? rgba(SELL, 0.7) : 'rgba(158,158,158,0.6)';
      g.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, 17);
      g.fillStyle = '#e6e6e6';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, x0 + 8, y0 + 9.5);
      g.restore();
    }
  };

  // ── On / off: the pane and the chart layer together ──
  let onBtn: HTMLButtonElement | null = null;
  const bodies = new Set<HTMLElement>();
  const FIELDS: Array<[keyof DrsiUi, string]> = [
    ['labels', 'BUY / SELL labels on the candles'],
    ['boxes', 'Entry / SL / TP lines and the risk / reward box'],
    ['dashboard', 'Status bar (bias, red RSI, state, last results)'],
    ['alerts', 'Alerts to the Signals & Trades log'],
    ['alertJson', 'Alerts as JSON'],
    ['biasAlerts', 'Also alert bias changes (BULL / BEAR / RANGE)'],
  ];
  const render = () => {
    const html =
      `<div class="drsi-win"><div class="drsi-top"><button data-drsi="toggle" class="${S.enabled ? 'drsi-on' : ''}">${S.enabled ? '● Double RSI on' : '○ Double RSI off'}</button></div>` +
      '<div class="drsi-note">Direction first, entry second: yellow RSI 14 above 50 = buys only, below 50 = sells only, around 50 = no trade. Red RSI 8 times the entry: a pullback across 50 and back (not red crossing yellow). The rules (lengths, range band, pullback depth, trigger, target, HTF bias, London + New York) are the pane\'s inputs — click "Double RSI" in the RSI pane\'s legend. Closed candles only; nothing is traded.</div>' +
      FIELDS.map(([k, l]) => `<label class="drsi-row"><input type="checkbox" data-drsi-f="${k}"${S[k] ? ' checked' : ''}> ${esc(l)}</label>`).join('') +
      `<label class="drsi-row">Boxes for the newest <input type="number" data-drsi-n="maxTrades" min="1" max="50" value="${S.maxTrades}" style="width:60px"> signals</label></div>`;
    for (const b of bodies) b.innerHTML = html + perfPanelSettingsHtml('double-rsi');
  };
  const changed = () => {
    save();
    cache = undefined;
    app.dirty = true;
    onBtn?.classList.toggle('drsi-on', S.enabled);
    render();
  };
  const toggle = () => {
    S.enabled = !S.enabled;
    if (S.enabled && !inst()) indicators.add(ID);
    if (!S.enabled) for (const x of indicators.instances.filter((i) => i.indicatorId === ID)) indicators.remove(x.id);
    changed();
  };
  // The pane removed from its legend: the chart layer goes too; edited inputs: recompute.
  indicators.onChange(() => {
    if (S.enabled && !inst()) {
      S.enabled = false;
      changed();
    } else {
      cache = undefined;
      app.dirty = true;
    }
  });
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    if (e.type === 'click' && el.closest('[data-drsi="toggle"]')) return toggle();
    if (e.type !== 'change') return;
    const f = el.dataset.drsiF as keyof DrsiUi | undefined;
    if (f) (S as unknown as Record<string, unknown>)[f] = el.checked;
    if (el.dataset.drsiN === 'maxTrades') S.maxTrades = Math.max(1, Math.min(50, Math.round(Number(el.value) || 5)));
    changed();
  };
  if (!document.getElementById('drsi-style')) {
    const st = document.createElement('style');
    st.id = 'drsi-style';
    st.textContent = `.drsi-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:300px}
.drsi-top button{cursor:pointer;padding:3px 10px}.drsi-on{background:#f5d742;color:#000;border:0;border-radius:4px;font-weight:600}
.drsi-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}.drsi-row{display:flex;gap:6px;align-items:center}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'double-rsi',
        title: '🟡 Double RSI — chart settings',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );

  // ── Ribbon: Indicators & Strategies → DOUBLE RSI ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="drsiBtn" title="Double RSI pane with BUY/SELL, entry, SL and TP"><span>🟡</span>Double RSI</button>' +
      '<button class="rbig" id="drsiSettingsBtn" title="Double RSI — chart settings (labels, boxes, status bar, alerts)"><span>⚙️</span>Chart settings</button></div>' +
      '<div class="rcap">DOUBLE RSI</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#drsiBtn');
    // Right-click = this strategy's settings window (the settings are saved and shared with the chart and its scanners).
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'double-rsi' } }));
    });
    onBtn?.classList.toggle('drsi-on', S.enabled);
    onBtn?.addEventListener('click', toggle);
    group.querySelector('#drsiSettingsBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'double-rsi' } })));
  }
  // Saved "on" but the pane is gone (removed while the app was closed): add it back.
  if (S.enabled && !inst()) indicators.add(ID);
  // Off = the same as clicking "Double RSI" while on (the pane and the chart layer go together).
  registerPerfPanel('double-rsi', { label: 'Double RSI', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    const cs = S.enabled && !tr.priceBased ? state() : undefined;
    if (!cs) return;
    const { res, bars } = cs;
    drawPerfPanel(g, tr, 'double-rsi', 'DOUBLE RSI', perfOf(res, () => res.trades.filter((x) => x.outcome).map((x) => ({ dir: x.dir, r: x.outcome!.r }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.tp, x.outcome?.exitI, x.outcome?.how === 'time')) },
      visible: () => S.enabled,
    });
  };
  registerChartLayer('double-rsi', {
    label: 'Double RSI',
    isOn: () => S.enabled,
    off: () => {
      if (S.enabled) toggle();
    },
  });
}
