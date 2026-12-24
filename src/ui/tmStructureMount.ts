/**
 * TM Structure Pro on the chart (Indicators & Strategies → Flow & structure): TM Trend MA, trend ribbon, reversal
 * bands and ◆ diamonds, BOS / CHoCH, swing labels, BUY / SELL signals with SL and TP1–TP3 (the latest one drawn in
 * full), a legend with the tested grade for the chart's timeframe, a ⚙ settings popup and alerts on new signals.
 * Logic: src/indicators/tmStructurePro.ts (closed candles only). Test: scripts/tmStructureStudy.ts.
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountTmStructure({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { Notifier } from '../setups/notify';
import { DEFAULT_SP, runStructurePro, SpBar, SpParams, SpResult, SpSlMode, SpTpMode, SpTrigger, TP_PLAN } from '../indicators/tmStructurePro';
import study from '../indicators/tmStructureStudy.json';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { onSettingsChanged } from './settingsBus';
import { perfStats } from '../indicators/perfStats';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';

const KEY = 'trademax.tmStructure.v1';
const BULL = '#2f7cf6';
const BEAR = '#ef5350';
const GOLD = '#f2b705';

type Stat = { n: number; win: number | null; tp1: number | null; avgR: number | null; t: number | null; grossR: number | null };
type TfStudy = { version: string; params: SpParams; test: Stat; grade: string };
const STUDY = study as unknown as { markets: number; timeframes: Record<string, TfStudy> };

interface Settings {
  enabled: boolean;
  /** Use the version tested best on the chart's timeframe (else the settings below). */
  tested: boolean;
  trigger: SpTrigger;
  pivot: number;
  tpMode: SpTpMode;
  slMode: SpSlMode;
  showMa: boolean;
  showRibbon: boolean;
  showBands: boolean;
  showStructure: boolean;
  showSwings: boolean;
  showDiamonds: boolean;
  showSignals: boolean;
  alerts: boolean;
}
const DEFAULTS: Settings = {
  enabled: false,
  tested: true,
  trigger: DEFAULT_SP.trigger,
  pivot: DEFAULT_SP.pivot,
  tpMode: DEFAULT_SP.tpMode,
  slMode: DEFAULT_SP.slMode,
  showMa: true,
  showRibbon: true,
  showBands: true,
  showStructure: true,
  showSwings: false,
  showDiamonds: true,
  showSignals: true,
  alerts: true,
};

const TF_LABEL: Record<number, string> = { 300_000: '5m', 900_000: '15m', 3_600_000: '1h', 14_400_000: '4h' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pct = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)} %`);
const rr = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)} R`);
const GRADE_COL: Record<string, string> = { 'A+': '#26a69a', A: '#8bc34a', B: GOLD, unproven: '#a8957d' };

const CSS = `
.tsp-leg b{color:${GOLD}}
.tsp-leg .tsp-g{display:inline-block;padding:0 4px;border-radius:3px;font-weight:700;font-size:10px;border:1px solid currentColor;margin-left:4px}
.tsp-pop{position:absolute;left:8px;top:64px;z-index:30;background:#15100e;border:1px solid ${GOLD};border-radius:6px;padding:10px 12px;color:#eadfce;font:12px system-ui,sans-serif;width:330px;max-height:70vh;overflow:auto;box-shadow:0 6px 24px #000a}
.tsp-pop h4{margin:0 0 6px;color:${GOLD};font-size:13px;display:flex;justify-content:space-between}
.tsp-pop label{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:4px 0;color:#eadfce}
.tsp-pop select{background:#241914;color:#eadfce;border:1px solid #3a2a20;border-radius:4px;padding:2px 4px}
.tsp-pop .tsp-sec{color:#a8957d;font-size:11px;margin:8px 0 2px;text-transform:uppercase;letter-spacing:.4px}
.tsp-pop .tsp-note{color:#a8957d;font-size:11px;line-height:1.4;margin-top:6px}
.tsp-pop button{background:none;border:none;color:#a8957d;cursor:pointer;font-size:14px}
`;

const fmt = (p: number) => (Math.abs(p) >= 1000 ? p.toFixed(2) : Math.abs(p) >= 10 ? p.toFixed(3) : Number(p.toPrecision(6)).toString());

export function mountTmStructure(ctx: { app: OrderflowApp; chart: ChartView }): { setEnabled(on: boolean): void } {
  const { app, chart } = ctx;
  let S: Settings = { ...DEFAULTS };
  try {
    S = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>) };
  } catch {
    /* defaults */
  }
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  if (!document.getElementById('tsp-css')) {
    const st = document.createElement('style');
    st.id = 'tsp-css';
    st.textContent = CSS;
    document.head.append(st);
  }
  const notifier = new Notifier({ pushEvent: (e) => app.pushEvent(e) });

  const tfName = () => TF_LABEL[app.cfg.timeframeMs];
  const tested = (): TfStudy | undefined => {
    const tf = tfName();
    return tf ? STUDY.timeframes?.[tf] : undefined;
  };
  /** Parameters in use: the tested version for this timeframe (when on and available) or the user's settings. */
  const params = (): SpParams => {
    const t = tested();
    if (S.tested && t) return { ...DEFAULT_SP, ...t.params };
    return { ...DEFAULT_SP, trigger: S.trigger, pivot: S.pivot, tpMode: S.tpMode, slMode: S.slMode };
  };
  const gradeNow = () => (S.tested ? (tested()?.grade ?? 'unproven') : 'unproven');

  let res: SpResult | undefined;
  let bars: SpBar[] = [];
  let sig = '';
  let symSeen = '';
  const alerted = new Set<number>();

  const compute = (force = false) => {
    if (!S.enabled) return;
    const closed = (app.fp?.bars ?? []).slice(0, -1);
    const sym = app.feed?.symbol ?? '';
    const p = params();
    const key = `${closed.length}|${closed.at(-1)?.start ?? 0}|${closed.at(-1)?.close ?? 0}|${sym}|${JSON.stringify(p)}`;
    if (!force && key === sig) return;
    sig = key;
    const first = sym !== symSeen;
    if (first) {
      symSeen = sym;
      alerted.clear();
    }
    bars = closed.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
    res = bars.length > 40 ? runStructurePro(bars, p) : undefined;
    // Alert once on a new signal on the newest closed candle (never for history or right after a change).
    const s = res?.signals.at(-1);
    if (s && s.i === bars.length - 1 && !alerted.has(bars[s.i].t)) {
      alerted.add(bars[s.i].t);
      if (!first && !force && !app.replaying && S.alerts)
        notifier.custom({
          type: 'triggered',
          title: `TM Structure Pro ${s.dir > 0 ? 'BUY' : 'SELL'} · ${sym}`,
          text: `Entry ${fmt(s.entry)} · SL ${fmt(s.sl)} · TP1 ${fmt(s.tp[0])} · TP2 ${fmt(s.tp[1])} · TP3 ${fmt(s.tp[2])} — ${s.why} (grade ${gradeNow().toUpperCase()}, paper first)`,
          tag: 'tm-structure',
          ts: bars[s.i].t,
          source: 'TradeMax TM Structure Pro',
        });
    }
    for (const q of res?.signals ?? []) alerted.add(bars[q.i].t);
    renderLegend();
    app.dirty = true;
  };
  setInterval(() => compute(), 1000);

  // ── Drawing ──
  const prev = chart.overlay;
  chart.overlay = (g: CanvasRenderingContext2D, tr: ChartTransform) => {
    prev?.(g, tr);
    if (!S.enabled) return;
    compute();
    const R = res;
    if (!R || !bars.length || tr.priceBased) return;
    const top = tr.priceTop ?? 0;
    const right = tr.plotRight;
    const half = (tr.barW ?? 8) / 2;
    const xOf = (i: number) => tr.tsToX(bars[i].t) + half;
    let i0 = 0;
    while (i0 < bars.length - 1 && xOf(i0) < -20) i0++;
    let i1 = bars.length - 1;
    while (i1 > i0 && xOf(i1) > right + 20) i1--;
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    // Ribbon: a band around the TM Trend MA (± 0.35 ATR), blue / red by trend.
    if (S.showRibbon) {
      for (let i = Math.max(1, i0); i <= i1; i++) {
        const d = R.ribbon[i];
        if (!d) continue;
        const w = 0.35 * R.atr[i];
        g.fillStyle = d > 0 ? 'rgba(47,124,246,0.22)' : 'rgba(239,83,80,0.22)';
        const xa = xOf(i - 1);
        const xb = xOf(i);
        g.beginPath();
        g.moveTo(xa, tr.pToY(R.ma[i - 1] + w));
        g.lineTo(xb, tr.pToY(R.ma[i] + w));
        g.lineTo(xb, tr.pToY(R.ma[i] - w));
        g.lineTo(xa, tr.pToY(R.ma[i - 1] - w));
        g.closePath();
        g.fill();
      }
    }
    // Reversal bands.
    if (S.showBands) {
      const p = params();
      for (const [k, alpha] of [
        [p.bandInner, 0.35],
        [p.bandOuter, 0.6],
      ] as const)
        for (const sgn of [1, -1]) {
          g.strokeStyle = `rgba(242,183,5,${alpha})`;
          g.setLineDash(k === p.bandOuter ? [4, 3] : [2, 4]);
          g.lineWidth = 1;
          g.beginPath();
          for (let i = i0; i <= i1; i++) {
            const y = tr.pToY(R.ma[i] + sgn * k * R.atr[i]);
            if (i === i0) g.moveTo(xOf(i), y);
            else g.lineTo(xOf(i), y);
          }
          g.stroke();
        }
      g.setLineDash([]);
    }
    // TM Trend MA, coloured by the ribbon.
    if (S.showMa) {
      g.lineWidth = 2.2;
      for (let i = Math.max(1, i0); i <= i1; i++) {
        g.strokeStyle = R.ribbon[i] > 0 ? BULL : R.ribbon[i] < 0 ? BEAR : '#a8957d';
        g.beginPath();
        g.moveTo(xOf(i - 1), tr.pToY(R.ma[i - 1]));
        g.lineTo(xOf(i), tr.pToY(R.ma[i]));
        g.stroke();
      }
      g.lineWidth = 1;
    }
    g.font = '600 10px system-ui, sans-serif';
    g.textAlign = 'center';
    // Structure breaks.
    if (S.showStructure) {
      for (const b of R.breaks) {
        if (b.i < i0 || b.from > i1) continue;
        const col = b.dir > 0 ? BULL : BEAR;
        const y = tr.pToY(b.level) + 0.5;
        g.strokeStyle = col;
        g.setLineDash(b.kind === 'CHoCH' ? [5, 3] : []);
        g.beginPath();
        g.moveTo(xOf(b.from), y);
        g.lineTo(xOf(b.i), y);
        g.stroke();
        g.setLineDash([]);
        g.fillStyle = col;
        g.textBaseline = b.dir > 0 ? 'bottom' : 'top';
        g.fillText(b.kind, (xOf(b.from) + xOf(b.i)) / 2, y + (b.dir > 0 ? -2 : 2));
      }
    }
    if (S.showSwings) {
      g.fillStyle = '#cfd5e1';
      for (const s of R.swings) {
        if (s.i < i0 || s.i > i1 || !s.label) continue;
        g.textBaseline = s.kind === 'high' ? 'bottom' : 'top';
        g.fillText(s.label, xOf(s.i), tr.pToY(s.price) + (s.kind === 'high' ? -3 : 3));
      }
    }
    if (S.showDiamonds) {
      g.font = '700 12px system-ui, sans-serif';
      for (const d of R.diamonds) {
        if (d.i < i0 || d.i > i1) continue;
        g.fillStyle = GOLD;
        g.textBaseline = d.dir < 0 ? 'bottom' : 'top';
        g.fillText('◆', xOf(d.i), tr.pToY(d.price) + (d.dir < 0 ? -2 : 2));
      }
    }
    // Signals: a tag on each (with its result once closed); the latest drawn in full.
    if (S.showSignals) {
      g.font = '700 10px system-ui, sans-serif';
      for (const s of R.signals) {
        if (s.i < i0 || s.i > i1) continue;
        const x = xOf(s.i);
        const below = s.dir > 0;
        const y = tr.pToY(below ? bars[s.i].l : bars[s.i].h) + (below ? 16 : -16);
        const out = s.result;
        const txt = s.dir > 0 ? 'BUY' : 'SELL';
        const w = g.measureText(txt).width + 8;
        g.fillStyle = s.dir > 0 ? BULL : BEAR;
        g.fillRect(x - w / 2, y - 7, w, 14);
        g.fillStyle = '#fff';
        g.textBaseline = 'middle';
        g.fillText(txt, x, y);
        if (out && !out.open) {
          g.fillStyle = out.r > 0 ? '#26a69a' : '#a8957d';
          g.font = '600 9px system-ui, sans-serif';
          g.fillText(`${out.r >= 0 ? '+' : ''}${out.r.toFixed(1)}R`, x, y + (below ? 12 : -12));
          g.font = '700 10px system-ui, sans-serif';
        }
      }
      const last = R.signals.at(-1);
      if (last && !dirFlipped('tm-structure') && (last.result?.open || last.i >= bars.length - 5)) {
        const x0 = Math.max(0, xOf(last.i));
        const lines: Array<[number, string, string, number[]]> = [
          [last.entry, `Entry ${fmt(last.entry)}`, GOLD, []],
          [last.sl, `SL ${fmt(last.sl)}`, BEAR, [6, 4]],
          [last.tp[0], `TP1 ${fmt(last.tp[0])}`, '#26a69a', [6, 4]],
          [last.tp[1], `TP2 ${fmt(last.tp[1])}`, '#26a69a', [6, 4]],
          [last.tp[2], params().tpMode === 'hybrid' ? `TP3 ${fmt(last.tp[2])} (trail)` : `TP3 ${fmt(last.tp[2])}`, '#26a69a', [3, 3]],
        ];
        g.fillStyle = 'rgba(239,83,80,0.12)';
        g.fillRect(x0, Math.min(tr.pToY(last.entry), tr.pToY(last.sl)), right - x0, Math.abs(tr.pToY(last.sl) - tr.pToY(last.entry)));
        g.fillStyle = 'rgba(38,166,154,0.10)';
        g.fillRect(x0, Math.min(tr.pToY(last.entry), tr.pToY(last.tp[2])), right - x0, Math.abs(tr.pToY(last.tp[2]) - tr.pToY(last.entry)));
        for (const [p, label, col, dash] of lines) {
          const y = Math.round(tr.pToY(p)) + 0.5;
          g.strokeStyle = col;
          g.lineWidth = p === last.entry ? 2 : 1.2;
          g.setLineDash(dash);
          g.beginPath();
          g.moveTo(x0, y);
          g.lineTo(right, y);
          g.stroke();
          g.setLineDash([]);
          tr.labels?.price({ price: p, text: label, color: col, priority: 96 });
        }
        g.lineWidth = 1;
      }
    }
    g.restore();
  };

  // ── Legend, settings popup ──
  const leg = document.createElement('div');
  leg.className = 'indLegRow tsp-leg';
  leg.hidden = true;
  const pop = document.createElement('div');
  pop.className = 'tsp-pop';
  pop.hidden = true;
  const testedText = () => {
    const t = tested();
    if (!t) return `No test for this timeframe (tested: 5m, 15m, 1h, 4h on ${STUDY.markets} markets) — unproven.`;
    return `${tfName()}: ${t.test.n} out-of-sample trades on ${STUDY.markets} markets · win ${pct(t.test.win)} · TP1 reached ${pct(t.test.tp1)} · ${rr(t.test.avgR)} per trade after costs (t ${t.test.t ?? '—'}; before costs ${rr(t.test.grossR)}) — ${t.version}`;
  };
  function renderLegend(): void {
    leg.hidden = !S.enabled;
    if (!S.enabled) return;
    const R = res;
    const p = params();
    const last = R?.signals.at(-1);
    const grade = gradeNow();
    const ribbon = R?.ribbon.at(-1);
    const state = last && last.result?.open ? `${last.dir > 0 ? 'BUY' : 'SELL'} open · TP hits ${last.result.hits}/3` : ribbon ? (ribbon > 0 ? 'trend up' : 'trend down') : '';
    const html = `<b>TM Structure Pro</b><span>${esc(p.trigger.toUpperCase())} · ${esc(p.tpMode)}</span><span style="opacity:.8">${esc(state)}</span><span class="tsp-g" style="color:${GRADE_COL[grade] ?? '#a8957d'}" title="${esc(testedText())}">${grade === 'unproven' ? 'UNPROVEN' : esc(grade)}</span><span data-tsp="gear" title="Settings and tested record" style="cursor:pointer">⚙</span><span data-tsp="off" title="Remove TM Structure Pro" style="cursor:pointer;opacity:.7">×</span>`;
    if (leg.innerHTML !== html) leg.innerHTML = html;
  }
  const opt = (key: keyof Settings, vals: ReadonlyArray<readonly [string | number, string]>) =>
    `<select data-tsk="${key}">${vals.map(([v, l]) => `<option value="${v}"${String(S[key]) === String(v) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
  const chk = (key: keyof Settings, label: string) => `<label>${label}<input type="checkbox" data-tsk="${key}"${S[key] ? ' checked' : ''}></label>`;
  const renderPop = () => {
    const t = tested();
    const plan = TP_PLAN[params().tpMode];
    pop.innerHTML = `<h4>TM Structure Pro <button data-tsp="close" title="Close">×</button></h4>
      <label>Use the tested version for ${esc(tfName() ?? 'this timeframe')}<input type="checkbox" data-tsk="tested"${S.tested ? ' checked' : ''}${t ? '' : ' disabled'}></label>
      <div class="tsp-sec">Signals${S.tested && t ? ' (tested version in use)' : ''}</div>
      <label>Trigger ${opt('trigger', [['bos', 'BOS with the trend'], ['choch', 'CHoCH (reversal)'], ['any', 'Any break with the trend']])}</label>
      <label>Swing strength ${opt('pivot', [[3, '3 candles'], [5, '5 candles']])}</label>
      <label>Take-profit mode ${opt('tpMode', [['traditional', 'Traditional 1R / 2R / 3R'], ['minimal', 'Minimal 0.75R / 1.25R / 2R'], ['hybrid', 'Hybrid 1R / 2R / trail']])}</label>
      <label>Stop loss ${opt('slMode', [['swing', 'Beyond the last swing'], ['atr', '1.5 × ATR']])}</label>
      <div class="tsp-note">Scale-out in use: ${plan.share.map((s, i) => `${Math.round(s * 100)} % at ${i === 2 && plan.trail ? 'a close through the TM Trend MA' : `${plan.r[i]}R`}`).join(', ')}; stop to break-even after TP1.</div>
      <div class="tsp-sec">Show</div>
      ${chk('showMa', 'TM Trend MA')}${chk('showRibbon', 'Trend ribbon')}${chk('showBands', 'Reversal bands')}${chk('showDiamonds', 'Reversal diamonds ◆')}${chk('showStructure', 'BOS / CHoCH')}${chk('showSwings', 'Swing labels (HH / HL / LH / LL)')}${chk('showSignals', 'BUY / SELL with SL and TP1–TP3')}${chk('alerts', 'Alert on a new signal')}
      <div class="tsp-sec">Tested out of sample</div>
      ${perfPanelSettingsHtml('tm-structure')}
      <div class="tsp-note">${esc(testedText())}</div>
      <div class="tsp-note">Grades: <b>A+</b> positive after costs, t ≥ 2, ≥ 30 unseen trades, both halves positive · <b>A</b> positive, t ≥ 1 · <b>B</b> positive but weak · <b>UNPROVEN</b> not positive after costs. Your own settings are always unproven. A high win rate alone is not an edge. Paper trade first; not financial advice.</div>`;
  };
  leg.addEventListener('click', (e) => {
    const k = (e.target as HTMLElement).dataset.tsp;
    if (k === 'off') setEnabled(false);
    else if (k === 'gear') {
      renderPop();
      pop.hidden = !pop.hidden;
    }
  });
  pop.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).dataset.tsp === 'close') pop.hidden = true;
  });
  pop.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.tsk as keyof Settings | undefined;
    if (!k) return;
    const v = el.type === 'checkbox' ? el.checked : k === 'pivot' ? Number(el.value) : el.value;
    S = { ...S, [k]: v } as Settings;
    save();
    compute(true);
    renderPop();
    app.dirty = true;
  });
  // The Report tab's ⚙ Inputs rewrote the settings: reload them (no save back), recompute and redraw.
  onSettingsChanged(KEY, () => {
    try {
      S = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>) };
    } catch {
      /* keep the current settings */
    }
    compute(true);
    if (!pop.hidden) renderPop();
    renderLegend();
    app.dirty = true;
  });
  const place = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (!ml) return;
    if (leg.parentElement !== ml) ml.append(leg);
    const host = ml.parentElement;
    if (host && pop.parentElement !== host) host.append(pop);
  };
  new MutationObserver(place).observe(document.body, { childList: true, subtree: true });
  place();

  // ── Ribbon button: Indicators & Strategies → Flow & structure ──
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.title = 'TM Structure Pro — TM Trend MA, trend ribbon, BOS / CHoCH, reversal bands and diamonds, BUY / SELL with SL and TP1–TP3 (graded out of sample)';
  btn.innerHTML = '<span>🧭</span>TM Structure Pro';
  btn.addEventListener('click', () => setEnabled(!S.enabled));
  const gear = document.createElement('button');
  gear.className = 'mps-gear';
  gear.textContent = '⚙';
  gear.title = 'TM Structure Pro settings';
  gear.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!S.enabled) setEnabled(true);
    renderPop();
    pop.hidden = false;
  });
  const wrap = document.createElement('span');
  wrap.className = 'mps-item';
  wrap.append(btn, gear);
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Flow & structure');
  (group?.querySelector<HTMLElement>('.rrow') ?? group)?.prepend(wrap);

  function setEnabled(on: boolean): void {
    S.enabled = on;
    btn.classList.toggle('active', on);
    if (!on) pop.hidden = true;
    save();
    sig = '';
    if (on) compute(true);
    renderLegend();
    app.dirty = true;
  }
  btn.classList.toggle('active', S.enabled);
  renderLegend();
  // Performance panel over every closed signal on this chart (shared; × hides it, the title folds it).
  registerPerfPanel('tm-structure', { label: 'TM Structure Pro', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    if (!S.enabled || tr.priceBased || !res) return;
    const closed = res.signals.flatMap((q) => (q.result && !q.result.open ? [{ dir: q.dir, r: q.result.r }] : []));
    drawPerfPanel(g, tr, 'tm-structure', 'TM STRUCTURE PRO', perfStats(closed), { dir: { bars: app.fp?.bars, t: bars, trades: () => (res?.signals ?? []).map((x) => dirTrade(x.dir, x.i, x.entry, x.sl, x.tp[2], x.result && !x.result.open ? x.result.exitI : undefined)) }, visible: () => S.enabled });
  };
  registerChartLayer('tm-structure', { label: 'TM Structure Pro', isOn: () => S.enabled, off: () => setEnabled(false) });
  return { setEnabled };
}
