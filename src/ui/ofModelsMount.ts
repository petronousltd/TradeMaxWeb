/**
 * Order-Flow Models on the chart: Indicators & Strategies → OF Models. Engine: src/indicators/orderflowModels.ts
 * (shared session VWAP / σ and value-area maths from src/indicators/vwapProfile.ts).
 *
 *  - Market-condition badge: the last sessions' value areas overlapping = Balance, value moving = Trend.
 *  - M1 Failed auction (balance): poke beyond pVAH / pVAL + CVD divergence → close back inside → confirmation candle
 *    (delta, aggression at its end) → target pPOC, then the other side of the value area (dashed T2).
 *  - M2 Liquidity sweep (directional day): the run reaches a psychological / previous-session level, CVD turns,
 *    second counter candle → counter-trend to the nearest swing.
 *  - M3 2σ fade (balance): close beyond ±2σ → reversal candle with delta → target ±1σ.
 *  - Draws its own VWAP ±1σ / ±2σ bands, the previous value area, psychological levels (the liquidity stand-in: the
 *    heatmap keeps no history), each setup's entry / stop / target box with R:R, a rules checker (published to the
 *    alerts) and the shared performance panel. Alerts: "OF Models · SYM · BUY @ … · SL … · TP …". Signals only.
 */
import type { OrderflowApp } from '../app';
import { panelPos } from './panelDrag';
import type { FootprintBar } from '../core/types';
import { OF_DEFAULTS, OF_MODEL_LABEL, psychLevels, runOfModels, type OfModel, type OfParams, type OfResult, type OfSetup } from '../indicators/orderflowModels';
import { perfStats } from '../indicators/perfStats';
import { resolveBox, runVwapProfile, vpSessionSpec, VP_SESSION_MODES, VWAP_PROFILE_DEFAULTS, type VpSessionMode, type VwapProfileParams, type VwapProfileResult } from '../indicators/vwapProfile';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.ofModels.v1';
export interface OfModelsUi {
  on: boolean;
  session: VpSessionMode;
  customTz: string;
  customStart: string;
  customHours: number;
  /** Value area % and profile row size (the VWAP σ multiplier is not used: the bands are set in `of`). */
  p: VwapProfileParams;
  of: OfParams;
  showBands: boolean;
  showValue: boolean;
  showPsych: boolean;
  showCondition: boolean;
  showChecklist: boolean;
  alerts: boolean;
  winColor: string;
  lossColor: string;
  bandColor: string;
  valueColor: string;
}
const DEF: OfModelsUi = {
  on: false,
  session: 'feed',
  customTz: 'America/New_York',
  customStart: '09:30',
  customHours: 6.5,
  p: { ...VWAP_PROFILE_DEFAULTS },
  of: { ...OF_DEFAULTS },
  showBands: true,
  showValue: true,
  showPsych: true,
  showCondition: true,
  showChecklist: true,
  alerts: true,
  winColor: '#089981',
  lossColor: '#f23645',
  bandColor: '#f5a623',
  valueColor: '#5b8def',
};
/** What the video claims for each model (shown next to the measured results). */
export const OF_CLAIMS: Record<OfModel, string> = { m1: '60–65 % to POC', m2: '35–40 % at 1:4+', m3: '~70 % to 1σ' };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const condColor = (k: string) => (k === 'balance' ? '#5b8def' : k === 'trendUp' ? '#26a69a' : k === 'trendDown' ? '#ef5350' : '#b0bec5');

export function loadOfModelsUi(): OfModelsUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<OfModelsUi>;
    const s: OfModelsUi = { ...DEF, ...raw, p: { ...VWAP_PROFILE_DEFAULTS, ...(raw.p ?? {}) }, of: { ...OF_DEFAULTS, ...(raw.of ?? {}) } };
    if (!VP_SESSION_MODES.some((m) => m.id === s.session)) s.session = DEF.session;
    if (s.of.m1Stop !== 'aggressive') s.of.m1Stop = 'conservative';
    return s;
  } catch {
    return { ...DEF, p: { ...VWAP_PROFILE_DEFAULTS }, of: { ...OF_DEFAULTS } };
  }
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountOfModels(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: OfModelsUi = loadOfModelsUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  const spec = () => vpSessionSpec(S.session, { tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart }, { tz: S.customTz, start: S.customStart, hours: S.customHours });

  // ── Engine: the VWAP / profile on every tick (cheap), the models when a bar closes ──
  let cache: { key: string; bars: FootprintBar[]; r: VwapProfileResult; of: OfResult; rowSize: number } | undefined;
  let ofCache: { key: string; res: OfResult } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const bars = (app.fp?.bars ?? []) as FootprintBar[];
    const rowSize = app.grid?.rowSize ?? 0;
    if (bars.length < 3 || !(rowSize > 0)) return undefined;
    const last = bars[bars.length - 1];
    const sp = spec();
    const spKey = `${sp.tz}|${sp.start}|${sp.minutes}`;
    const key = `${JSON.stringify(S.p)}|${JSON.stringify(S.of)}|${spKey}|${app.feed?.symbol ?? ''}|${rowSize}|${bars.length}|${bars[0].start}|${last.start}|${last.close}|${last.volume}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const r = runVwapProfile(bars, sp, rowSize, S.p);
    const li = bars.length - 1;
    const closed = bars[li - 1];
    const ok = `${JSON.stringify(S.p)}|${JSON.stringify(S.of)}|${spKey}|${app.feed?.symbol ?? ''}|${rowSize}|${li}|${bars[0].start}|${closed.start}|${closed.close}`;
    if (ofCache?.key !== ok) {
      ofCache = { key: ok, res: runOfModels(bars, r, rowSize, S.p, S.of, li) };
      fireAlerts(ofCache.res.setups, bars, li);
    }
    const base = ofCache.res;
    // Bands over every bar (the live one too); an open setup is also checked against the forming bar.
    const band = (k: number, sign: 1 | -1) => r.vwap.map((v, i) => v + sign * k * r.sd[i]);
    const of: OfResult = {
      ...base,
      up2: band(S.of.m3Sd, 1),
      lo2: band(S.of.m3Sd, -1),
      up1: band(S.of.m3TargetSd, 1),
      lo1: band(S.of.m3TargetSd, -1),
      setups: base.setups.map((s) => (s.outcome === 'open' ? (resolveBox({ ...s }, bars, li, li) as OfSetup) : s)),
    };
    cache = { key, bars, r, of, rowSize };
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  /** New setups on the bar that just closed (live only); the first run only records the history on screen. */
  const fireAlerts = (setups: OfSetup[], bars: FootprintBar[], closedCount: number) => {
    const first = !alerted;
    alerted ??= new Set();
    for (const s of setups) {
      const id = `${s.model}|${bars[s.i].start}|${s.dir}`;
      if (alerted.has(id)) continue;
      alerted.add(id);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || s.i < closedCount - 1) continue;
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: signalLine('OF Models', app.feed?.symbol ?? '', s.dir, s.entry, s.stop, s.target, `${OF_MODEL_LABEL[s.model]} · 1:${s.rWin.toFixed(1)} · ${s.note}`),
      });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (!c) return;
    draw(g, tr, c);
    drawChecker(g, tr, c.of);
    drawPerfPanel(g, tr, 'of-models', 'OF MODELS', perfStats(c.of.setups.filter((s) => s.outcome !== 'open').map((s) => ({ dir: s.dir, r: s.outcome === 'win' ? s.rWin : -1 }))), {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.of.setups.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.outcome === 'open' ? undefined : x.end)) },
      visible: () => S.on,
      empty: 'No closed model setup on this history',
      extra: [['CONDITION', c.of.condition.text]],
    });
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, r, of } = c;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = bars.length - 1;
    const xOf = (i: number) => tr.tsToX(bars[i].start);
    const endX = Math.min(right - 2, xOf(li) + half + 2);
    if (endX < 0) return;
    const d = decimals();
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : p.toFixed(d));
    const labels: EndLabel[] = [];
    const tag = (name: string, price: number, color: string) => {
      if (!Number.isFinite(price)) return;
      const y = tr.pToY(price);
      if (y < top - 1 || y > bottom + 1) return;
      labels.push({ y, text: `${name} ${fmt(price)}`, color });
    };
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    let i0 = li;
    while (i0 > 0 && xOf(i0) > -half * 2) i0--;

    // ── VWAP ±1σ / ±2σ (session-anchored) ──
    const line = (ys: number[], color: string, width: number, dash: number[]) => {
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(dash);
      g.beginPath();
      let pen = false;
      for (let i = i0; i <= li; i++) {
        const y = ys[i];
        if (!Number.isFinite(y) || (i > 0 && r.ids[i] !== r.ids[i - 1])) pen = false;
        if (!Number.isFinite(y)) continue;
        const x = i === li ? Math.min(endX, xOf(i)) : xOf(i);
        if (pen) g.lineTo(x, tr.pToY(y));
        else g.moveTo(x, tr.pToY(y));
        pen = true;
      }
      g.stroke();
      g.setLineDash([]);
    };
    const end = r.current?.i1;
    if (S.showBands) {
      line(r.vwap, rgba(S.bandColor, 0.9), 1.5, []);
      line(of.up1, rgba(S.bandColor, 0.55), 1, [4, 3]);
      line(of.lo1, rgba(S.bandColor, 0.55), 1, [4, 3]);
      line(of.up2, rgba(S.bandColor, 0.8), 1, [2, 3]);
      line(of.lo2, rgba(S.bandColor, 0.8), 1, [2, 3]);
      if (end !== undefined) {
        tag('VWAP', r.vwap[end], S.bandColor);
        tag(`+${S.of.m3TargetSd}σ`, of.up1[end], S.bandColor);
        tag(`−${S.of.m3TargetSd}σ`, of.lo1[end], S.bandColor);
        tag(`+${S.of.m3Sd}σ`, of.up2[end], S.bandColor);
        tag(`−${S.of.m3Sd}σ`, of.lo2[end], S.bandColor);
      }
    }

    // ── Previous session's value area (Model 1's edges and target) ──
    const pv = r.previous?.levels;
    if (S.showValue && pv && r.current) {
      const x0 = Math.max(-2, xOf(r.current.i0) - half);
      const lvl = (price: number, color: string, name: string) => {
        const y = Math.round(tr.pToY(price)) + 0.5;
        if (y < top - 2 || y > bottom + 2) return;
        g.strokeStyle = color;
        g.lineWidth = 1;
        g.setLineDash([6, 4]);
        g.beginPath();
        g.moveTo(x0, y);
        g.lineTo(endX, y);
        g.stroke();
        g.setLineDash([]);
        tag(name, price, color);
      };
      lvl(pv.vah, S.valueColor, 'pVAH');
      lvl(pv.val, S.valueColor, 'pVAL');
      lvl(pv.poc, '#f0616d', 'pPOC');
    }

    // ── Psychological levels (the liquidity stand-in) ──
    if (S.showPsych) {
      const pA = tr.yToP(top);
      const pB = tr.yToP(bottom);
      const lv = psychLevels(Math.min(pA, pB), Math.max(pA, pB), of.psychStep, 13);
      if (lv.length && lv.length <= 12) {
        g.setLineDash([1, 4]);
        g.strokeStyle = 'rgba(176,190,197,.35)';
        g.lineWidth = 1;
        g.font = LABEL_FONT;
        g.fillStyle = 'rgba(176,190,197,.75)';
        g.textBaseline = 'bottom';
        for (const v of lv) {
          const y = Math.round(tr.pToY(v)) + 0.5;
          g.beginPath();
          g.moveTo(0, y);
          g.lineTo(right, y);
          g.stroke();
          g.fillText(`${fmt(v)} psych`, 4, y - 1);
        }
        g.setLineDash([]);
      }
    }

    // ── Setups: entry → target (green) and stop (red), M1's second target dashed ──
    g.font = LABEL_FONT;
    for (const s of of.setups) {
      if (dirFlipped('of-models')) break;
      const x0 = xOf(s.i) + half;
      const x1 = Math.max(x0 + 6 * half, s.outcome === 'open' ? endX : xOf(s.end) + half);
      if (x1 < 0 || x0 > right) continue;
      const yE = tr.pToY(s.entry);
      const yT = tr.pToY(s.target);
      const yS = tr.pToY(s.stop);
      const open = s.outcome === 'open';
      g.fillStyle = rgba(S.winColor, s.outcome === 'win' ? 0.22 : open ? 0.2 : 0.08);
      g.fillRect(x0, Math.min(yE, yT), x1 - x0, Math.abs(yT - yE));
      g.fillStyle = rgba(S.lossColor, s.outcome === 'loss' ? 0.22 : open ? 0.2 : 0.08);
      g.fillRect(x0, Math.min(yE, yS), x1 - x0, Math.abs(yS - yE));
      g.lineWidth = 1;
      g.strokeStyle = rgba(S.winColor, open ? 0.9 : 0.5);
      g.strokeRect(x0 + 0.5, Math.min(yE, yT) + 0.5, x1 - x0 - 1, Math.abs(yT - yE));
      g.strokeStyle = rgba(S.lossColor, open ? 0.9 : 0.5);
      g.strokeRect(x0 + 0.5, Math.min(yE, yS) + 0.5, x1 - x0 - 1, Math.abs(yS - yE));
      if (s.target2 !== undefined) {
        const y2 = Math.round(tr.pToY(s.target2)) + 0.5;
        g.strokeStyle = rgba(S.winColor, 0.6);
        g.setLineDash([3, 2]);
        g.beginPath();
        g.moveTo(x0, y2);
        g.lineTo(x1, y2);
        g.stroke();
        g.setLineDash([]);
      }
      const res = s.outcome === 'win' ? ' ✓' : s.outcome === 'loss' ? ' ✕' : '';
      const txt = `${OF_MODEL_LABEL[s.model]} ${s.dir === 1 ? '▲' : '▼'} 1:${s.rWin.toFixed(1)}${res}`;
      const w = g.measureText(txt).width + 8;
      const ty = s.dir === 1 ? Math.min(yE, yT) - 14 : Math.max(yE, yT) + 2;
      g.fillStyle = LABEL_BG;
      g.beginPath();
      g.roundRect?.(x0, ty, w, 12, 3);
      g.fill();
      g.fillStyle = s.outcome === 'loss' ? S.lossColor : S.winColor;
      g.textBaseline = 'middle';
      g.fillText(txt, x0 + 4, ty + 6.5);
      tr.labels?.reserve({ x: x0, y: ty, w, h: 12 });
      if (open) {
        const m = s.model.toUpperCase();
        tag(`${m} TP`, s.target, S.winColor);
        if (s.target2 !== undefined) tag(`${m} T2`, s.target2, S.winColor);
        tag(`${m} entry`, s.entry, '#e6eaf2');
        tag(`${m} SL`, s.stop, S.lossColor);
      }
    }

    // ── Market-condition badge ──
    if (S.showCondition) {
      const cn = of.condition;
      const txt = `${cn.text}${of.approxShare > 0.5 ? ' · Δ estimated' : ''}`;
      const col = condColor(cn.kind);
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = g.measureText(txt).width + 16;
      const x = Math.max(4, right / 2 - w / 2);
      const y = top + 6;
      g.fillStyle = 'rgba(19,23,34,.88)';
      g.beginPath();
      g.roundRect?.(x, y, w, 18, 9);
      g.fill();
      g.strokeStyle = col;
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = col;
      g.textBaseline = 'middle';
      g.fillText(txt, x + 8, y + 9.5);
      tr.labels?.reserve({ x, y, w, h: 18 });
    }
    g.restore();

    // ── End-of-line labels, stacked ──
    if (!labels.length) return;
    g.save();
    g.font = LABEL_FONT;
    const H = 14;
    labels.sort((a, b) => a.y - b.y);
    const ys = spreadVertically(
      labels.map((l) => l.y),
      H,
      top,
      bottom,
    );
    const widest = labels.reduce((m, l) => Math.max(m, g.measureText(l.text).width), 0) + 10;
    const lx = Math.max(4, Math.min(endX + 6, right - widest - 2));
    labels.forEach((l, k) => {
      const y = ys[k];
      const w = g.measureText(l.text).width + 10;
      if (Math.abs(y - l.y) > 1.5 || lx < endX) {
        g.strokeStyle = rgba(l.color, 0.7);
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(Math.min(endX, lx), l.y);
        g.lineTo(lx, y);
        g.stroke();
      }
      g.fillStyle = LABEL_BG;
      g.beginPath();
      g.roundRect?.(lx, y - H / 2 + 1, w, H - 2, 3);
      g.fill();
      g.strokeStyle = rgba(l.color, 0.9);
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = l.color;
      g.textBaseline = 'middle';
      g.fillText(l.text, lx + 5, y + 0.5);
      tr.labels?.reserve({ x: lx, y: y - H / 2, w, h: H });
    });
    g.restore();
  };

  /** Rules checker (top right, stacked with the other checklists): the condition and where each model stands. */
  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, of: OfResult) => {
    if (!S.showChecklist) return;
    const head = `OF MODELS · ${of.condition.text}`;
    const lines = of.status.map((st) => ({ t: `${st.ready ? '●' : '○'} ${OF_MODEL_LABEL[st.model]} — ${st.text}`, ok: st.ready }));
    if (!lines.length) lines.push({ t: 'All three models are switched off', ok: false });
    if (of.approxShare > 0.5) lines.push({ t: `Δ / CVD estimated from bar volume on ${Math.round(of.approxShare * 100)} % of bars (no footprint)`, ok: false });
    publishRules(
      'OF Models',
      head,
      lines.map((l) => l.t),
    ); // the rules go with the Telegram / WhatsApp alerts
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(540, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const defX = Math.max(4, tr.plotRight - w - 8);
    const { x, y } = panelPos('ofModelsMount:rules', defX, checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = condColor(of.condition.kind);
    g.fillText(head, x + 8, y + 16, w - 14);
    g.font = '11px Inter, system-ui, sans-serif';
    lines.forEach((l, k) => {
      g.fillStyle = l.ok ? '#d1d4dc' : '#8a93a6';
      g.fillText(l.t, x + 8, y + 30 + k * 14, w - 14);
    });
    tr.labels?.reserve({ x, y, w, h });
    g.restore();
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  let renderQueued = false;
  const scheduleRender = () => {
    if (renderQueued || !bodies.size) return;
    renderQueued = true;
    setTimeout(() => {
      renderQueued = false;
      render();
    }, 1000);
  };
  const modelTable = (setups: OfSetup[]) => {
    const on = (['m1', 'm2', 'm3'] as const).filter((m) => S.of[m]);
    if (!on.length) return '<div class="ofm-note">All three models are switched off.</div>';
    const fR = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}R`;
    const rows = on
      .map((m) => {
        const ss = setups.filter((s) => s.model === m && s.outcome !== 'open');
        const n = ss.length;
        const w = ss.filter((s) => s.outcome === 'win').length;
        const net = ss.reduce((a, s) => a + (s.outcome === 'win' ? s.rWin : -1), 0);
        const avgT = n ? ss.reduce((a, s) => a + s.rWin, 0) / n : NaN;
        return `<tr><td>${esc(OF_MODEL_LABEL[m])}</td><td>${n}</td><td>${n ? `${((w / n) * 100).toFixed(0)}%` : '–'}</td><td>${n ? fR(net / n) : '–'}</td><td class="${net >= 0 ? 'ofm-up' : 'ofm-dn'}">${n ? fR(net) : '–'}</td><td>${n ? `1:${avgT.toFixed(1)}` : '–'}</td><td class="ofm-muted">${OF_CLAIMS[m]}</td></tr>`;
      })
      .join('');
    return `<table class="ofm-t"><tr><th>Model</th><th>Trades</th><th>Win</th><th>Avg R</th><th>Net R</th><th>Avg target</th><th>Claimed</th></tr>${rows}</table>`;
  };
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const ochk = (k: keyof OfParams, label: string) => `<label><input type="checkbox" data-ofm="of.${k}" ${S.of[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const onum = (k: keyof OfParams, label: string, step: string, min: string) =>
      `<label class="ofm-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-ofm="of.${k}" value="${S.of[k]}"></label>`;
    const chk = (k: keyof OfModelsUi, label: string) => `<label><input type="checkbox" data-ofm="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const col = (k: keyof OfModelsUi, label: string) => `<label>${esc(label)} <input type="color" data-ofm="${k}" value="${esc(String(S[k]))}"></label>`;
    const of = c?.of;
    const d = decimals();
    const recent = (of?.setups ?? [])
      .slice(-12)
      .reverse()
      .map(
        (s) =>
          `<tr><td>${esc(OF_MODEL_LABEL[s.model])}</td><td class="${s.dir === 1 ? 'ofm-up' : 'ofm-dn'}">${s.dir === 1 ? 'Long' : 'Short'}</td><td>${s.entry.toFixed(d)}</td><td>${s.stop.toFixed(d)}</td><td>${s.target.toFixed(d)}</td><td>1:${s.rWin.toFixed(1)}</td><td class="${s.outcome === 'win' ? 'ofm-up' : s.outcome === 'loss' ? 'ofm-dn' : ''}">${s.outcome === 'open' ? 'Open' : s.outcome === 'win' ? `+${s.rWin.toFixed(2)}R` : '−1R'}</td><td class="ofm-muted">${esc(s.note)}</td></tr>`,
      )
      .join('');
    const html = `<div class="ofm-win">
<div class="ofm-row"><label><input type="checkbox" data-ofm="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}<button data-ofm-act="scan" title="Scan many markets with these settings">🔎 OF Models scan</button></div>
<div class="ofm-note">Three order-flow models gated by the market condition. <b>Balance</b> (the last sessions' value areas overlap): M1 failed auction at the previous value area → POC; M3 close beyond ±${S.of.m3Sd}σ → ±${S.of.m3TargetSd}σ. <b>Directional day</b> (beyond the previous value with VWAP sloping, or value trending): M2 sweep of a business zone, counter-trend to the nearest swing.</div>
<div class="ofm-note">Liquidity: psychological levels${of ? ` (every ${of.psychStep})` : ''} and the previous session's levels stand in for resting liquidity — the order-book heatmap keeps no history, so it cannot be detected or tested on. Δ / CVD: from the footprint where the feed has one, else estimated from each bar${of ? ` (${Math.round(of.approxShare * 100)} % of bars now)` : ''}.</div>
<div class="ofm-h">MODELS</div>
<div class="ofm-row ofm-chips">${ochk('m1', 'M1 Failed auction')}${ochk('m2', 'M2 Liquidity sweep')}${ochk('m3', 'M3 2σ fade')}${ochk('gate', 'Market-condition gate')}${ochk('m1Divergence', 'M1 needs CVD divergence')}</div>
<div class="ofm-grid2">${onum('m1MinRR', 'M1 min R:R to POC', '0.1', '0')}<label class="ofm-row"><span>M1 stop</span><select data-ofm="of.m1Stop"><option value="conservative" ${S.of.m1Stop === 'conservative' ? 'selected' : ''}>Beyond the poke</option><option value="aggressive" ${S.of.m1Stop === 'aggressive' ? 'selected' : ''}>Close-back candle</option></select></label>${onum('m2MinRR', 'M2 min R:R', '0.5', '0')}${onum('m2StopAtr', 'M2 stop beyond zone (× ATR)', '0.05', '0')}${onum('m2Window', 'M2 bars to the 2nd counter candle', '1', '2')}${onum('m3Sd', 'M3 entry band (σ)', '0.25', '0.5')}${onum('m3TargetSd', 'M3 target band (σ)', '0.25', '0')}${onum('m3StopPct', 'M3 stop beyond wick (% of candle)', '5', '0')}${onum('m3MinRR', 'M3 min R:R', '0.1', '0')}${onum('m1Window', 'M1 CVD look-back (bars)', '1', '2')}${onum('m1MaxPoke', 'M1 poke accepted after (bars)', '1', '1')}${onum('pivot', 'M2 swing pivot (bars each side)', '1', '1')}${onum('tolRows', 'Touch tolerance (rows)', '1', '0')}</div>
<div class="ofm-h">MARKET CONDITION &amp; LEVELS</div>
<label class="ofm-row"><span>Session</span><select data-ofm="session">${VP_SESSION_MODES.map((m) => `<option value="${m.id}" ${S.session === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
${
  S.session === 'custom'
    ? `<label class="ofm-row"><span>Time zone (IANA)</span><input type="text" data-ofm="customTz" value="${esc(S.customTz)}"></label><label class="ofm-row"><span>Start (HH:MM)</span><input type="text" data-ofm="customStart" value="${esc(S.customStart)}"></label><label class="ofm-row"><span>Length (hours)</span><input type="number" step="0.5" min="0.5" max="24" data-ofm="customHours" value="${S.customHours}"></label>`
    : ''
}
<div class="ofm-grid2">${onum('conditionSessions', 'Sessions compared', '1', '2')}${onum('overlapMin', 'Value areas overlap by (0–1)', '0.05', '0')}${onum('psychStep', 'Psych step (0 = auto)', 'any', '0')}<label class="ofm-row"><span>Value area (%)</span><input type="number" step="1" min="1" max="100" data-ofm="p.valueAreaPct" value="${S.p.valueAreaPct}"></label><label class="ofm-row"><span>Profile row size (× chart row)</span><input type="number" step="1" min="1" data-ofm="p.rowsPerBin" value="${S.p.rowsPerBin}"></label></div>
<div class="ofm-note">The indicator runs on the chart's timeframe; the scanner has its own timeframe (🔎 OF scan).</div>
<div class="ofm-h">DISPLAY</div>
<div class="ofm-row ofm-chips">${chk('showBands', 'VWAP ±σ bands')}${chk('showValue', 'Previous value area')}${chk('showPsych', 'Psych levels')}${chk('showCondition', 'Condition badge')}${chk('showChecklist', 'Rules checker')}</div>
<div class="ofm-row ofm-chips">${col('winColor', 'Target')}${col('lossColor', 'Stop')}${col('bandColor', 'Bands')}${col('valueColor', 'Value area')}</div>
${perfPanelSettingsHtml('of-models')}
${
  of && c
    ? `<div class="ofm-h">NOW · ${esc(of.condition.text)}</div>
${of.status.map((st) => `<div class="${st.ready ? 'ofm-pass' : 'ofm-muted'}">${st.ready ? '●' : '○'} <b>${esc(OF_MODEL_LABEL[st.model])}</b> — ${esc(st.text)}</div>`).join('')}
<div class="ofm-h">RESULTS · loaded history (${c.bars.length} bars, gross, no costs)</div>${modelTable(of.setups)}
${recent ? `<table class="ofm-t"><tr><th>Model</th><th>Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>R:R</th><th>Result</th><th>Why</th></tr>${recent}</table>` : '<div class="ofm-note">No setup on the loaded history yet.</div>'}`
    : `<div class="ofm-note">${S.on ? 'Connect a chart to run the models.' : 'Tick “Show on the chart” to run the models on the current chart.'}</div>`
}
<div class="ofm-note">Entries are decided on closed candles only (no repaint). A stop and a target touched by the same candle count as a loss. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onClick = (e: Event) => {
    if ((e.target as HTMLElement).closest<HTMLElement>('[data-ofm-act]')?.dataset.ofmAct === 'scan')
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'of-models-scan' } }));
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.ofm;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('of.')) {
      const ok = k.slice(3) as keyof OfParams;
      const O = S.of as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[ok] = el.checked;
      else if (ok === 'm1Stop') O[ok] = el.value === 'aggressive' ? 'aggressive' : 'conservative';
      else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        O[ok] = ok === 'conditionSessions' || ok === 'm2Window' || ok === 'm1Window' ? Math.max(2, Math.floor(v)) : ok === 'pivot' || ok === 'm1MaxPoke' ? Math.max(1, Math.floor(v)) : v;
      }
    } else if (k.startsWith('p.')) {
      const v = Number(el.value);
      if (k === 'p.rowsPerBin') {
        if (!(Number.isFinite(v) && v >= 1)) return;
        S.p.rowsPerBin = Math.floor(v);
      } else {
        if (!(Number.isFinite(v) && v >= 1 && v <= 100)) return;
        S.p.valueAreaPct = v;
      }
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else if (el instanceof HTMLInputElement && el.type === 'number') {
      const v = Number(el.value);
      if (!(Number.isFinite(v) && v > 0)) return;
      R[k] = v;
    } else R[k] = el.value;
    save();
    cache = undefined;
    ofCache = undefined;
    btn?.classList.toggle('ofm-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('ofm-style')) {
    const stl = document.createElement('style');
    stl.id = 'ofm-style';
    stl.textContent = `.ofm-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:380px;max-width:640px}
.ofm-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.ofm-row input[type=number]{width:90px}
.ofm-row input[type=text]{width:150px}
.ofm-row select{min-width:150px}
.ofm-chips{justify-content:flex-start;gap:4px 12px}
.ofm-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.ofm-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.ofm-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.ofm-note,.ofm-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.ofm-pass{color:#d1d4dc;font-size:11px}
.ofm-t{border-collapse:collapse;width:100%;font-size:11px}
.ofm-t th,.ofm-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.ofm-t th:first-child,.ofm-t td:first-child{text-align:left}
.ofm-t td:last-child{white-space:normal;text-align:left}
.ofm-up{color:#26a69a}.ofm-dn{color:#ef5350}
.ofm-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'of-models',
        title: 'Order-Flow Models — market condition · failed auction · liquidity sweep · 2σ fade',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          body.addEventListener('click', onClick);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'of-models' } }));

  // ── Ribbon: Indicators & Strategies → OF Models (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="ofModelsBtn" title="Market condition plus three order-flow setups. Right-click: settings."><span>⚖️</span>OF Models</button></div>' +
      '<div class="rcap">OF Models</div>';
    pane.append(group);
    btn = group.querySelector('#ofModelsBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('ofm-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('ofm-on', S.on);
  }
  registerPerfPanel('of-models', { label: 'OF Models', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('of-models', {
    label: 'Order-Flow Models',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('ofm-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadOfModelsUi());
    cache = undefined;
    ofCache = undefined;
    btn?.classList.toggle('ofm-on', S.on);
    app.dirty = true;
    render();
  });
}
