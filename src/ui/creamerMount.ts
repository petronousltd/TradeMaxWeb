/**
 * Indicators & Strategies → Flow & Reversal → TM CREAMER: the TM Creamer process (src/strategy/creamer.ts) as a chart
 * indicator. One button draws all of it on the price chart:
 *   - the Fib 0.705 / 0.786 / 0.886 entry zone of the current leg and the prior session's value area (pVAH / pVAL /
 *     pPOC): the chart's own "Strategy zone" and "Prev. value area" layers, switched on together;
 *   - every step of the process on the chart's history (src/strategy/creamerReplay.ts, the same engine on the closed
 *     bars): zone reached ◆, absorption ●, dominance shift ▲▼, failed retest / leg invalidated ✕, entry with its
 *     stop / target box, exit with its R;
 *   - live: the first-failure line the second test must hold, and a status card (bias, phase, leg, replay results).
 * ⚙ Settings: what to draw, and the strategy's inputs (shared with the Strategy tab, which trades it on paper and
 * sends its alerts). Closed bars only, nothing repaints.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { DEFAULT_CREAMER, type CreamerConfig, type CreamerEngine, type CreamerMark } from '../strategy/creamer';
import { replayCreamer, type CreamerReplay } from '../strategy/creamerReplay';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { panelPos } from './panelDrag';

const KEY = 'trademax.creamerChart.v1';
/** Bars replayed at most (the newest), so a long chart stays fast. */
const MAX_REPLAY = 6000;

/** Inputs only in this window (the Strategy tab has the others); applied to the live engine and the replay. */
type Adv = Pick<
  CreamerConfig,
  'swingStrength' | 'minorStrength' | 'fibShallow' | 'fibMid' | 'fibDeep' | 'minLegRows' | 'requireInternalStructure' | 'armedTimeoutBars' | 'retestTimeoutBars' | 'stopBufferRows' | 'reclaimBars' | 'reclaimFailAction'
>;
const ADV_KEYS: Array<keyof Adv> = ['swingStrength', 'minorStrength', 'fibShallow', 'fibMid', 'fibDeep', 'minLegRows', 'requireInternalStructure', 'armedTimeoutBars', 'retestTimeoutBars', 'stopBufferRows', 'reclaimBars', 'reclaimFailAction'];
const advDefaults = (): Adv => Object.fromEntries(ADV_KEYS.map((k) => [k, DEFAULT_CREAMER[k]])) as unknown as Adv;

interface Ui {
  on: boolean;
  steps: boolean;
  trades: boolean;
  card: boolean;
  /** Most recent trades drawn (0 = all on screen). */
  maxTrades: number;
  adv: Adv;
}
const UI_DEFAULTS: Ui = { on: false, steps: true, trades: true, card: true, maxTrades: 0, adv: advDefaults() };

const NUM_FIELDS: Array<[keyof Adv, string, number, number, number]> = [
  ['swingStrength', 'Swing strength (bars each side)', 2, 20, 1],
  ['minorStrength', 'Internal-structure pivot strength', 1, 10, 1],
  ['fibShallow', 'Fib shallow', 0.5, 0.95, 0.001],
  ['fibMid', 'Fib mid', 0.5, 0.95, 0.001],
  ['fibDeep', 'Fib deep (close beyond = invalid)', 0.5, 0.99, 0.001],
  ['minLegRows', 'Min leg size (price rows)', 1, 2000, 1],
  ['armedTimeoutBars', 'Armed timeout (bars)', 1, 100, 1],
  ['retestTimeoutBars', 'Second-test timeout (bars)', 1, 100, 1],
  ['stopBufferRows', 'Stop buffer (rows beyond the failure)', 0, 100, 1],
  ['reclaimBars', 'Bars to reclaim value', 1, 100, 1],
];

const esc = (x: unknown) => String(x).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rgba = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const LONG = '#26a69a';
const SHORT = '#ef5350';

export function mountCreamer(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const load = (): Ui => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Ui>;
      return { ...UI_DEFAULTS, ...v, adv: { ...advDefaults(), ...(v.adv ?? {}) } };
    } catch {
      return { ...UI_DEFAULTS, adv: advDefaults() };
    }
  };
  const S = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── The strategy's inputs: this window's ones go onto the live engine (rebuilt on every connect) ──
  let applied: CreamerEngine | undefined;
  const applyAdv = (force = false) => {
    const s = app.strategy;
    if (!s || (!force && s === applied)) return;
    applied = s;
    Object.assign(s.cfg, S.adv);
  };

  // ── Replay of the chart's closed bars, cached until a bar closes or an input changes ──
  let cache: { key: string; rep: CreamerReplay } | undefined;
  const replay = (): CreamerReplay | undefined => {
    const s = app.strategy;
    const bars = app.fp?.bars;
    if (!s || !bars || bars.length < 3) return undefined;
    const closed = bars.length - 1; // the forming bar is never used
    const from = Math.max(0, closed - MAX_REPLAY);
    const key = `${bars[from]?.start}|${bars[closed - 1]?.start}|${closed - from}|${app.grid.rowSize}|${JSON.stringify(s.cfg)}|${JSON.stringify(app.risk.cfg)}`;
    if (cache?.key === key) return cache.rep;
    const slice: FootprintBar[] = bars.slice(from, closed);
    cache = { key, rep: replayCreamer(slice, s.cfg, app.risk.cfg, app.grid.rowSize) };
    return cache.rep;
  };

  // ── The chart's own zone / prior-value layers go on and off with the indicator ──
  const ownLayers: Record<string, boolean> = {};
  const setBox = (id: string, on: boolean) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) return;
    if (on) {
      if (el.checked) return;
      ownLayers[id] = true;
    } else {
      if (!ownLayers[id] || !el.checked) return;
      delete ownLayers[id];
    }
    el.checked = on;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };

  let onBtn: HTMLButtonElement | null = null;
  const toggle = () => {
    S.on = !S.on;
    save();
    setBox('stratZone', S.on);
    setBox('prevVA', S.on);
    onBtn?.classList.toggle('crm-on', S.on);
    app.dirty = true;
    render();
  };

  // ── Price-chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    applyAdv();
    if (!S.on || tr.priceBased) return;
    const rep = replay();
    if (rep) draw(g, tr, rep);
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, rep: CreamerReplay) => {
    const s = app.strategy;
    const bars = app.fp?.bars ?? [];
    const tf = app.cfg.timeframeMs || 60_000;
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const bw = Math.max(2, tr.barW ?? 6);
    const xMid = (ts: number) => tr.tsToX(ts) + bw / 2;
    const yOf = (p: number) => tr.pToY(p);
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : String(Math.round(p * 100) / 100));
    const t0 = bars[Math.max(0, tr.first)]?.start ?? 0;
    const t1 = (bars[Math.min(bars.length - 1, tr.last)]?.start ?? Infinity) + tf;
    const tag = (txt: string, x: number, y: number, col: string, bg = '#0d1117') => {
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(txt).width + 8;
      const yy = Math.max(top + 8, Math.min(tr.priceBottom - 8, y));
      const xx = Math.min(x, xR - w - 2);
      g.fillStyle = rgba(bg, 0.9);
      g.fillRect(xx, yy - 7, w, 14);
      g.strokeStyle = col;
      g.lineWidth = 1;
      g.strokeRect(xx + 0.5, yy - 6.5, w - 1, 13);
      g.fillStyle = col;
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, xx + 4, yy + 0.5);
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

    // Trades: the entry → exit box (stop red, target green), the side tag and the result.
    if (S.trades) {
      const list = rep.trades.filter((t) => t.exitTs >= t0 && t.entryTs <= t1);
      for (const t of S.maxTrades > 0 ? list.slice(-S.maxTrades) : list) {
        const x0 = tr.tsToX(t.entryTs);
        const x1 = Math.min(xR, Math.max(x0 + 8, tr.tsToX(t.exitTs) + bw));
        const yE = yOf(t.entry);
        const yS = yOf(t.stop);
        g.fillStyle = 'rgba(239,68,68,0.15)';
        g.fillRect(x0, Math.min(yE, yS), x1 - x0, Math.abs(yS - yE));
        if (t.target !== undefined) {
          const yT = yOf(t.target);
          g.fillStyle = 'rgba(38,166,154,0.15)';
          g.fillRect(x0, Math.min(yE, yT), x1 - x0, Math.abs(yT - yE));
          dash(x0, x1, yT, LONG);
        }
        dash(x0, x1, yE, '#ffffff');
        dash(x0, x1, yS, SHORT);
        const col = t.side === 'long' ? LONG : SHORT;
        tag(`${t.side === 'long' ? 'LONG' : 'SHORT'} ${fmt(t.entry)}`, x0, t.side === 'long' ? yE + 10 : yE - 10, col);
        const rc = t.r >= 0 ? LONG : SHORT;
        tag(`${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R · ${t.how}`, x1 + 3, yOf(t.exit), rc);
      }
    }

    // Steps of the process.
    if (S.steps) {
      for (const m of rep.marks) {
        if (m.ts < t0 || m.ts > t1 || m.kind === 'entry' || m.kind === 'exit') continue;
        drawMark(g, m, xMid(m.ts), yOf(m.price), bw);
      }
    }

    // Live: the first failure the second test must hold.
    const ff = s?.firstFailure;
    if (ff !== undefined && Number.isFinite(ff)) {
      dash(0, xR, yOf(ff), '#ffd54f');
      tag(`1st failure ${fmt(ff)} · ${s!.phase}`, xR - 170, yOf(ff) - 9, '#ffd54f');
    }

    // Status card.
    if (S.card && s) {
      const wins = rep.trades.filter((t) => t.r > 0).length;
      const net = rep.trades.reduce((x, t) => x + t.r, 0);
      const leg = s.leg;
      const lines = [
        `TM Creamer · bias ${s.cfg.bias === 'auto' ? `${s.bias} (auto)` : s.cfg.bias} · ${s.phase}`,
        leg ? `Leg ${leg.dir} ${fmt(leg.low)} → ${fmt(leg.high)} ${leg.invalidated ? '✖ invalid' : leg.valid ? '✔ tradable' : `⛔ ${leg.reasons[0] ?? ''}`}` : 'No swing leg yet',
        `${rep.trades.length} trades on this chart · ${rep.trades.length ? `${Math.round((wins / rep.trades.length) * 100)}% win · ${net >= 0 ? '+' : ''}${net.toFixed(1)}R` : 'none yet'}`,
        `Real prints on ${rep.withFootprint} of ${rep.bars} bars (only these can confirm)`,
      ];
      g.font = '600 10px system-ui, sans-serif';
      const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 12;
      const { x, y } = panelPos('creamerMount:card', 8, top + 60, w, lines.length * 13 + 8);
      g.fillStyle = 'rgba(13,17,23,0.82)';
      g.fillRect(x, y, w, lines.length * 13 + 8);
      g.strokeStyle = '#00bcd4';
      g.strokeRect(x + 0.5, y + 0.5, w - 1, lines.length * 13 + 7);
      g.textAlign = 'left';
      g.textBaseline = 'top';
      lines.forEach((l, i) => {
        g.fillStyle = i === 0 ? '#00bcd4' : '#d0d4dc';
        g.fillText(l, x + 6, y + 5 + i * 13);
      });
    }
    g.restore();
  };

  // ── ⚙ Settings window ──
  const bodies = new Set<HTMLElement>();
  const formVal = (id: string) => (document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null)?.value ?? '';
  const formChecked = (id: string) => !!(document.getElementById(id) as HTMLInputElement | null)?.checked;
  const html = () => {
    const chk = (k: keyof Ui, label: string) => `<label><input type="checkbox" data-crm="${k}" ${S[k] ? 'checked' : ''}> ${label}</label>`;
    const sel = (id: string, opts: Array<[string, string]>) => `<select data-crm-form="${id}">${opts.map(([v, l]) => `<option value="${v}" ${formVal(id) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const adv = NUM_FIELDS.map(([k, label, min, max, step]) => `<label>${esc(label)} <input type="number" data-crm-adv="${k}" value="${S.adv[k]}" min="${min}" max="${max}" step="${step}"></label>`).join('');
    return `<div class="crm-win">
      <div class="crm-row"><button type="button" class="${S.on ? 'crm-on' : ''}" data-crm-act="toggle">${S.on ? 'On — click to hide' : 'Off — click to draw'}</button><button type="button" data-crm-act="panel" title="The Strategy tab trades this on paper with live data and sends its alerts">Open Strategy panel</button></div>
      <b>Draw</b>
      ${chk('steps', 'Process steps (zone ◆ · absorption ● · shift ▲▼ · failed retest ✕)')}
      ${chk('trades', 'Trades: entry, stop / target box and result')}
      ${chk('card', 'Status card (bias, phase, leg, results on this chart)')}
      <label>Trades drawn <input type="number" data-crm-num="maxTrades" value="${S.maxTrades}" min="0" max="500" step="1"> (0 = all)</label>
      <b>Environment &amp; filters (shared with the Strategy tab)</b>
      <label>Bias ${sel('bias', [['auto', 'Auto (value migration)'], ['long', 'Long only'], ['short', 'Short only'], ['both', 'Both']])}</label>
      <label>Gamma regime ${sel('gamma', [['unknown', 'Unknown'], ['positive', 'Positive (dampened)'], ['negative', 'Negative (amplified)']])}</label>
      <label>Min bar volume <input type="number" data-crm-form="participation" value="${esc(formVal('participation'))}" min="0"></label>
      <label>Trade window (NY) <input data-crm-form="winStart" value="${esc(formVal('winStart'))}" size="5"> + <input type="number" data-crm-form="winMin" value="${esc(formVal('winMin'))}" style="width:56px"> min</label>
      <label><input type="checkbox" data-crm-form="outsideVa" ${formChecked('outsideVa') ? 'checked' : ''}> Zone must sit outside prior value</label>
      <b>Structure, zone &amp; execution</b>
      ${adv}
      <label><input type="checkbox" data-crm-adv="requireInternalStructure" ${S.adv.requireInternalStructure ? 'checked' : ''}> Leg needs internal structure</label>
      <label>If value is not reclaimed <select data-crm-adv="reclaimFailAction"><option value="breakeven" ${S.adv.reclaimFailAction === 'breakeven' ? 'selected' : ''}>Stop to breakeven</option><option value="exit" ${S.adv.reclaimFailAction === 'exit' ? 'selected' : ''}>Exit</option></select></label>
      <div class="crm-row"><button type="button" data-crm-act="reset" title="Structure, zone and execution inputs back to the defaults">⟲ Reset inputs</button></div>
      <div class="crm-note">Signals use closed bars only. Absorption and imbalances need real prints (footprint); candles loaded without trades cannot confirm a setup, so history further back shows fewer steps. Paper only: the Strategy tab trades it and sends its alerts.</div>
    </div>`;
  };
  const render = () => {
    for (const b of bodies) b.innerHTML = html();
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const act = (el as HTMLElement).dataset?.crmAct;
    if (e.type === 'click') {
      if (act === 'toggle') toggle();
      else if (act === 'panel') (document.querySelector('[data-tab="strategyTab"]') as HTMLButtonElement | null)?.click();
      else if (act === 'reset') {
        S.adv = advDefaults();
        save();
        applyAdv(true);
        app.dirty = true;
        render();
      }
      return;
    }
    const ui = el.dataset.crm as keyof Ui | undefined;
    if (ui) {
      (S as unknown as Record<string, unknown>)[ui] = (el as HTMLInputElement).checked;
      save();
      app.dirty = true;
      return;
    }
    if (el.dataset.crmNum === 'maxTrades') {
      S.maxTrades = Math.max(0, Math.round(Number(el.value) || 0));
      save();
      app.dirty = true;
      return;
    }
    const f = el.dataset.crmForm;
    if (f) {
      // The Strategy tab's own field: set it there, its listener updates the live engine.
      const target = document.getElementById(f) as HTMLInputElement | HTMLSelectElement | null;
      if (!target) return;
      if (target instanceof HTMLInputElement && target.type === 'checkbox') target.checked = (el as HTMLInputElement).checked;
      else target.value = el.value;
      target.dispatchEvent(new Event('change', { bubbles: true }));
      target.dispatchEvent(new Event('input', { bubbles: true }));
      if (app.strategy && f === 'participation') app.strategy.cfg.participationMin = Number(el.value) || 0;
      app.dirty = true;
      return;
    }
    const k = el.dataset.crmAdv as keyof Adv | undefined;
    if (k) {
      const adv = S.adv as unknown as Record<string, unknown>;
      if (k === 'requireInternalStructure') adv[k] = (el as HTMLInputElement).checked;
      else if (k === 'reclaimFailAction') adv[k] = el.value;
      else {
        const n = Number(el.value);
        if (!Number.isFinite(n)) return;
        adv[k] = n;
      }
      save();
      applyAdv(true);
      app.dirty = true;
    }
  };
  if (!document.getElementById('crm-style')) {
    const st = document.createElement('style');
    st.id = 'crm-style';
    st.textContent = `.crm-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:320px}
.crm-win input[type=number]{width:70px}.crm-win b{margin-top:4px;color:var(--accent,#ff9800)}
.crm-row{display:flex;gap:6px;flex-wrap:wrap}.crm-win button{cursor:pointer;padding:3px 10px}
.crm-on{background:#00bcd4!important;color:#001014!important;border-color:#00bcd4!important;font-weight:600}
.crm-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'tm-creamer',
        title: '◆ TM Creamer — chart settings',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.innerHTML = html();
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
  const openSettings = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'tm-creamer' } }));

  // ── Ribbon: Indicators & Strategies → TM CREAMER (moved into Flow & Reversal by ribbonCategories) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="crmBtn" title="TM Creamer process on the chart: Fib zone, prior value, absorption, dominance shift, entries, stops, targets and results (right-click: settings)"><span>◆</span>TM Creamer</button>' +
      '<button class="rbig" id="crmSettingsBtn" title="TM Creamer — what to draw and the strategy inputs"><span>⚙️</span>Creamer settings</button></div>' +
      '<div class="rcap">TM CREAMER</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#crmBtn');
    onBtn?.classList.toggle('crm-on', S.on);
    onBtn?.addEventListener('click', toggle);
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openSettings();
    });
    group.querySelector('#crmSettingsBtn')?.addEventListener('click', openSettings);
  }
  // Saved "on": the zone and prior-value layers come back with it.
  if (S.on) {
    setBox('stratZone', true);
    setBox('prevVA', true);
  }
  registerChartLayer('tm-creamer', {
    label: 'TM Creamer',
    isOn: () => S.on,
    off: () => {
      if (S.on) toggle();
    },
  });
}

/** One step of the process at its bar. */
function drawMark(g: CanvasRenderingContext2D, m: CreamerMark, x: number, y: number, bw: number): void {
  const r = Math.max(3.5, Math.min(7, bw * 0.45));
  const col = m.side === 'long' ? LONG : SHORT;
  g.lineWidth = 1.5;
  switch (m.kind) {
    case 'armed': {
      g.fillStyle = '#ffb300';
      g.beginPath();
      g.moveTo(x, y - r);
      g.lineTo(x + r, y);
      g.lineTo(x, y + r);
      g.lineTo(x - r, y);
      g.closePath();
      g.fill();
      return;
    }
    case 'absorb': {
      g.strokeStyle = '#00bcd4';
      g.fillStyle = 'rgba(0,188,212,0.35)';
      g.beginPath();
      g.arc(x, y, r + 1, 0, Math.PI * 2);
      g.fill();
      g.stroke();
      return;
    }
    case 'shift': {
      const d = m.side === 'long' ? 1 : -1;
      const yy = y + d * (r + 6);
      g.fillStyle = col;
      g.beginPath();
      g.moveTo(x, yy - d * r * 1.4);
      g.lineTo(x + r, yy + d * r * 0.4);
      g.lineTo(x - r, yy + d * r * 0.4);
      g.closePath();
      g.fill();
      return;
    }
    case 'retest-fail':
    case 'invalid': {
      g.strokeStyle = m.kind === 'invalid' ? SHORT : '#9e9e9e';
      g.beginPath();
      g.moveTo(x - r, y - r);
      g.lineTo(x + r, y + r);
      g.moveTo(x + r, y - r);
      g.lineTo(x - r, y + r);
      g.stroke();
      return;
    }
    default:
      return;
  }
}
