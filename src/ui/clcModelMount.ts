/**
 * CLC Model on the chart: Indicators & Strategies → 🎯 CLC Model. Engine: src/indicators/clcModel.ts.
 *
 * "Context · Location · Confirmation" (an order-flow / auction-market-theory model from a trader's video): the
 * session's developing volume profile (value area, POC) with a TPO count per row; no trades inside value; a trade only
 * when price leaves balance through VAH / VAL and closes through the extreme delta row at that edge on above-average
 * volume without absorption. Entry at that close, stop beyond the candle's high-volume row (footprint) or its extreme,
 * target the next earlier-session POC (1:rr otherwise). Draws the value area, the delta rows, the earlier POCs and
 * TPO low-volume nodes, each trade (or why a break was not confirmed), a rules checker and the performance panel.
 * Alerts: "CLC Model · SYM · SELL @ … · SL … · TP …" on a confirmed break. Signals only, no orders.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { CLC_DEFAULTS, runClcModel, type ClcBar, type ClcParams, type ClcResult, type ClcSetup } from '../indicators/clcModel';
import { perfStats } from '../indicators/perfStats';
import { vpSessionSpec, type VpSessionMode, type VpSessionSpec } from '../indicators/vwapProfile';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';
import { panelPos } from './panelDrag';

const KEY = 'trademax.clcModel.v1';
export type ClcSessionMode = Exclude<VpSessionMode, 'custom'>;
export interface ClcModelUi {
  on: boolean;
  p: ClcParams;
  session: ClcSessionMode;
  showVa: boolean;
  showDelta: boolean;
  showPocs: boolean;
  showLvns: boolean;
  showSkips: boolean;
  showChecklist: boolean;
  alerts: boolean;
  winColor: string;
  lossColor: string;
  vaColor: string;
  pocColor: string;
}
const DEF: ClcModelUi = {
  on: false,
  p: { ...CLC_DEFAULTS },
  session: 'feed',
  showVa: true,
  showDelta: true,
  showPocs: true,
  showLvns: true,
  showSkips: false,
  showChecklist: true,
  alerts: true,
  winColor: '#089981',
  lossColor: '#f23645',
  vaColor: '#5c8dff',
  pocColor: '#ffb74d',
};
/** What the video claims (shown next to the measured results). */
export const CLC_CLAIM = '“every loss is my mistake” · 1:1.5–1:2';
const SESSIONS: Array<[ClcSessionMode, string]> = [
  ['feed', 'Trading day (feed session)'],
  ['utc', 'UTC day'],
  ['cme', 'CME Globex (17:00 CT)'],
  ['rth', 'US RTH (09:30–16:00 ET)'],
];

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const STATUS_TXT: Record<ClcSetup['status'], string> = { open: 'in trade', win: 'TP', loss: 'SL', be: 'BE', flat: 'flat (session over)', skip: 'not confirmed' };

export function loadClcModelUi(): ClcModelUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ClcModelUi>;
    const p = { ...CLC_DEFAULTS, ...(raw.p ?? {}) } as ClcParams;
    if (p.stopMode !== 'extreme') p.stopMode = 'node';
    if (p.target !== 'rr') p.target = 'poc';
    const session = SESSIONS.some(([k]) => k === raw.session) ? (raw.session as ClcSessionMode) : DEF.session;
    return { ...DEF, ...raw, p, session };
  } catch {
    return { ...DEF, p: { ...CLC_DEFAULTS } };
  }
}
/** The session window of the saved settings on this app's feed session. */
export function clcSpec(app: OrderflowApp, ui: ClcModelUi = loadClcModelUi()): VpSessionSpec {
  return vpSessionSpec(ui.session, { tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart }, { tz: 'UTC', start: '00:00', hours: 24 });
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountClcModel(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: ClcModelUi = loadClcModelUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  const toClc = (b: FootprintBar): ClcBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta, ...(b.approx ? {} : { levels: b.levels }) });

  // ── Engine: rerun when a bar closes ──
  let cache: { key: string; bars: FootprintBar[]; res: ClcResult; closed: number; approx: number } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 40) return undefined;
    const closed = all.length - 1;
    const spec = clcSpec(app, S);
    const key = `${JSON.stringify(S.p)}|${JSON.stringify(spec)}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${all[closed - 1].start}|${all[closed - 1].close}|${all[closed - 1].volume}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const src = all.slice(0, closed);
    const res = runClcModel(src.map(toClc), S.p, { spec, rowSize: app.grid?.rowSize });
    cache = { key, bars: all, res, closed, approx: src.filter((b) => b.approx).length / Math.max(1, src.length) };
    fireAlerts(res.setups, all, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  /** A confirmed break on the bar that just closed (live only); the first run only records. */
  const fireAlerts = (setups: ClcSetup[], bars: FootprintBar[], closed: number) => {
    const first = !alerted;
    alerted ??= new Set();
    const sym = app.feed?.symbol ?? '';
    for (const s of setups) {
      if (s.status === 'skip') continue;
      const k = `${bars[s.iBreak].start}|${s.dir}`;
      if (alerted.has(k)) continue;
      alerted.add(k);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || s.iBreak < closed - 2) continue;
      const text = signalLine('CLC Model', sym, s.dir, s.entry, s.stop0, s.target, `${s.dir === 1 ? 'broke VAH' : 'broke VAL'} + delta row · 1:${s.rr.toFixed(1)} (${s.targetWhy}) · stop ${s.stopWhy}`);
      app.pushEvent({ ts: Date.now(), level: 'signal', text });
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
    drawChecker(g, tr, c);
    const closedTrades = c.res.trades.filter((t) => t.status !== 'open');
    drawPerfPanel(g, tr, 'clc-model', 'CLC MODEL', perfStats(closedTrades.map((t) => ({ dir: t.dir, r: t.r, win: t.status === 'be' ? undefined : t.r > 0 }))), {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.setups.map((x) => (x.status === 'skip' ? undefined : dirTrade(x.dir, x.iBreak, x.entry, x.stop0, x.target, x.iExit, x.status === 'flat'))) },
      visible: () => S.on,
      empty: 'No closed CLC trade on this history',
      extra: [['CLAIMED', CLC_CLAIM]],
    });
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, res } = c;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = bars.length - 1;
    const xOf = (i: number) => tr.tsToX(bars[Math.max(0, Math.min(i, li))].start);
    const endX = Math.min(right - 2, xOf(li) + half + 2);
    if (endX < 0) return;
    const d = decimals();
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : p.toFixed(d));
    const labels: EndLabel[] = [];
    const pill = (x: number, y: number, txt: string, color: string) => {
      g.font = LABEL_FONT;
      const w = g.measureText(txt).width + 8;
      g.fillStyle = LABEL_BG;
      g.beginPath();
      g.roundRect?.(x, y, w, 12, 3);
      g.fill();
      g.fillStyle = color;
      g.textBaseline = 'middle';
      g.fillText(txt, x + 4, y + 6.5);
      tr.labels?.reserve({ x, y, w, h: 12 });
    };
    const seg = (x0: number, x1: number, price: number, color: string, width: number, dash: number[]) => {
      const y = Math.round(tr.pToY(price)) + 0.5;
      if (y < top - 2 || y > bottom + 2 || x1 < 0 || x0 > right) return;
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(Math.max(-2, x0), y);
      g.lineTo(Math.min(endX, x1), y);
      g.stroke();
      g.setLineDash([]);
    };
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();

    const firstVis = Math.max(0, Math.floor(tr.first) - 2);
    // ── Finished sessions: value area band, POC; the last few POCs extend to now (targets), TPO LVNs dotted ──
    const recent = res.sessions.slice(-Math.max(1, S.p.pocSessions));
    for (const s of res.sessions) {
      const isRecent = recent.includes(s);
      if (s.i1 < firstVis && !isRecent) continue;
      const x0 = xOf(s.i0) - half;
      const x1 = xOf(s.i1) + half;
      if (x0 > right) continue;
      if (S.showVa) {
        const yH = tr.pToY(s.vah);
        const yL = tr.pToY(s.val);
        g.fillStyle = rgba(S.vaColor, 0.06);
        g.fillRect(x0, Math.min(yH, yL), x1 - x0, Math.abs(yL - yH));
        seg(x0, x1, s.vah, rgba(S.vaColor, 0.6), 1, [4, 3]);
        seg(x0, x1, s.val, rgba(S.vaColor, 0.6), 1, [4, 3]);
      }
      if (S.showPocs) seg(x0, isRecent ? endX : x1, s.poc, rgba(S.pocColor, isRecent ? 0.85 : 0.5), isRecent ? 1.2 : 1, isRecent ? [] : [6, 3]);
      if (S.showLvns) for (const p of s.lvns) seg(x0, isRecent ? endX : x1, p, 'rgba(179,157,219,.55)', 1, [1, 3]);
    }
    if (S.showPocs) for (const s of recent) labels.push({ y: tr.pToY(s.poc), text: `POC ${s.id.slice(5)} ${fmt(s.poc)}`, color: S.pocColor });

    // ── The developing session: value area, POC, delta rows ──
    const n = res.now;
    if (n.session !== undefined && n.vah !== undefined && n.val !== undefined && n.poc !== undefined) {
      const x0 = xOf(n.i0) - half;
      if (S.showVa) {
        const yH = tr.pToY(n.vah);
        const yL = tr.pToY(n.val);
        g.fillStyle = rgba(S.vaColor, n.balanced ? 0.1 : 0.05);
        g.fillRect(x0, Math.min(yH, yL), endX - x0, Math.abs(yL - yH));
        seg(x0, endX, n.vah, S.vaColor, 1.2, []);
        seg(x0, endX, n.val, S.vaColor, 1.2, []);
        seg(x0, endX, n.poc, S.pocColor, 1.4, []);
        labels.push({ y: tr.pToY(n.vah), text: `VAH ${fmt(n.vah)}`, color: S.vaColor });
        labels.push({ y: tr.pToY(n.val), text: `VAL ${fmt(n.val)}`, color: S.vaColor });
        labels.push({ y: tr.pToY(n.poc), text: `dPOC ${fmt(n.poc)}`, color: S.pocColor });
      }
      if (S.showDelta) {
        if (n.bullLevel !== undefined) {
          seg(x0, endX, n.bullLevel, S.winColor, 2, [8, 3]);
          labels.push({ y: tr.pToY(n.bullLevel), text: `Δ+ row ${fmt(n.bullLevel)} (+${Math.round(n.bullDelta ?? 0)})`, color: S.winColor });
        }
        if (n.bearLevel !== undefined) {
          seg(x0, endX, n.bearLevel, S.lossColor, 2, [8, 3]);
          labels.push({ y: tr.pToY(n.bearLevel), text: `Δ− row ${fmt(n.bearLevel)} (${Math.round(n.bearDelta ?? 0)})`, color: S.lossColor });
        }
      }
    }

    // ── Trades and (optionally) breaks that were not confirmed ──
    for (const s of res.setups) {
      const iEnd = s.iExit ?? (s.status === 'open' ? li : s.iBreak);
      if (iEnd < firstVis) continue;
      const xb = xOf(s.iBreak) - half;
      if (xb > right) continue;
      if (s.status === 'skip') {
        if (!S.showSkips) continue;
        const yb = s.dir === 1 ? tr.pToY(bars[s.iBreak].high) - 14 : tr.pToY(bars[s.iBreak].low) + 2;
        pill(xb, yb, `${s.dir === 1 ? '▲' : '▼'} break not confirmed — ${s.why ?? ''}`, '#8a93a6');
        continue;
      }
      if (dirFlipped('clc-model')) continue;
      const xe = xOf(iEnd) + half;
      const yE = tr.pToY(s.entry);
      const yS = tr.pToY(s.stop0);
      const yP = tr.pToY(s.target);
      g.fillStyle = rgba(S.lossColor, 0.14);
      g.fillRect(xb, Math.min(yE, yS), xe - xb, Math.abs(yS - yE));
      g.fillStyle = rgba(S.winColor, 0.14);
      g.fillRect(xb, Math.min(yE, yP), xe - xb, Math.abs(yP - yE));
      seg(xb, xe, s.entry, '#e8ecf4', 1.2, []);
      const out = s.status === 'open' ? 'open' : s.status === 'be' ? 'BE' : `${s.r >= 0 ? '+' : ''}${s.r.toFixed(2)}R`;
      const col = s.r > 0 ? S.winColor : s.r < 0 ? S.lossColor : '#d1d4dc';
      const yLab = s.dir === 1 ? Math.min(yE, yS, yP) - 14 : Math.max(yE, yS, yP) + 2;
      pill(xb, yLab, `${s.dir === 1 ? '▲ Long · VAH break' : '▼ Short · VAL break'} · 1:${s.rr.toFixed(1)} · ${out}`, col);
      if (s.status === 'open') {
        labels.push({ y: yE, text: `Entry ${fmt(s.entry)}`, color: '#e8ecf4' });
        labels.push({ y: yS, text: `SL ${fmt(s.stop0)}`, color: S.lossColor });
        labels.push({ y: yP, text: `TP ${fmt(s.target)}`, color: S.winColor });
      }
    }

    // ── Stage banner ──
    {
      const txt = `CLC · ${res.stage}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const { x, y } = panelPos('clcModelMount:stage', Math.max(4, right / 2 - w / 2), top + 6, w, 18);
      const open = res.trades.find((t) => t.status === 'open');
      const col = open ? (open.dir === 1 ? S.winColor : S.lossColor) : n.balanced ? S.vaColor : '#8a93a6';
      g.fillStyle = 'rgba(19,23,34,.88)';
      g.beginPath();
      g.roundRect?.(x, y, w, 18, 9);
      g.fill();
      g.strokeStyle = col;
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = col;
      g.textBaseline = 'middle';
      g.fillText(txt, x + 8, y + 9.5, w - 16);
      tr.labels?.reserve({ x, y, w, h: 18 });
    }
    g.restore();

    // ── End-of-line labels, stacked ──
    const vis = labels.filter((l) => l.y >= top && l.y <= bottom).sort((a, b) => a.y - b.y);
    if (!vis.length) return;
    g.save();
    g.font = LABEL_FONT;
    const H = 14;
    const ys = spreadVertically(
      vis.map((l) => l.y),
      H,
      top,
      bottom,
    );
    const widest = vis.reduce((m, l) => Math.max(m, g.measureText(l.text).width), 0) + 10;
    const lx = Math.max(4, Math.min(endX + 6, right - widest - 2));
    vis.forEach((l, k) => {
      const y = ys[k];
      const w = g.measureText(l.text).width + 10;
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

  /** Checklist lines: where the model stands now. */
  const checklist = (c: NonNullable<typeof cache>): Array<{ t: string; ok: boolean }> => {
    const { res } = c;
    const out: Array<{ t: string; ok: boolean }> = [];
    const n = res.now;
    const d = decimals();
    const f = (x: number | undefined) => (x === undefined ? '–' : x.toFixed(d));
    out.push({
      t: n.vah !== undefined ? `Context: value area ${f(n.val)}–${f(n.vah)} · POC ${f(n.poc)} · ${n.inside}/${n.look} recent closes inside → ${n.balanced ? 'balance' : 'not balanced'}` : `Context: building the session profile (${n.bars}/${S.p.minSessionBars} bars)`,
      ok: n.balanced,
    });
    out.push({
      t: `Delta rows at the edges: ${n.bullLevel !== undefined ? `buying ${f(n.bullLevel)} (+${Math.round(n.bullDelta ?? 0)})` : 'no extreme buying'} · ${n.bearLevel !== undefined ? `selling ${f(n.bearLevel)} (${Math.round(n.bearDelta ?? 0)})` : 'no extreme selling'}`,
      ok: n.bullLevel !== undefined || n.bearLevel !== undefined,
    });
    out.push({ t: `Location: ${n.longTrigger !== undefined ? `long on a close above ${f(n.longTrigger)}` : 'no long trigger'} · ${n.shortTrigger !== undefined ? `short on a close below ${f(n.shortTrigger)}` : 'no short trigger'}`, ok: n.longTrigger !== undefined || n.shortTrigger !== undefined });
    const last = res.setups[res.setups.length - 1];
    if (last) {
      const fail = last.checks.filter((x) => !x.ok).map((x) => x.txt);
      out.push({
        t: `Last break (${last.dir === 1 ? 'up' : 'down'}, ${new Date(c.bars[last.iBreak].start).toISOString().slice(5, 16).replace('T', ' ')} UTC): ${last.status === 'skip' ? `not confirmed — ${fail.join('; ')}` : `${last.dir === 1 ? 'BUY' : 'SELL'} ${f(last.entry)} · SL ${f(last.stop0)} · TP ${f(last.target)} (${last.targetWhy}) · ${STATUS_TXT[last.status]}`}`,
        ok: last.status !== 'skip',
      });
    }
    out.push({ t: `Stage: ${res.stage}`, ok: /^In trade|^Balance · (long|short)/.test(res.stage) });
    if (c.approx > 0.5 || res.timeProfile) out.push({ t: res.timeProfile ? 'No volume on this feed: time (TPO) profile and candle-estimated delta' : 'Mostly candle history (no footprint): delta estimated from the candles, stop beyond the candle', ok: false });
    return out;
  };

  /** Rules checker (top right, stacked with the other checklists). */
  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    if (!S.showChecklist) return;
    const head = 'CLC MODEL · Context · Location · Confirmation';
    const lines = checklist(c).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'CLC Model',
      head,
      lines.map((l) => l.t),
    ); // the rules go with the Telegram / WhatsApp alerts
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(600, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const { x, y } = panelPos('clcModelMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = S.vaColor;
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
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const res = c?.res;
    const P = S.p;
    const pchk = (k: keyof ClcParams, label: string) => `<label><input type="checkbox" data-clc="p.${k}" ${P[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const pnum = (k: keyof ClcParams, label: string, step: string, min: string) =>
      `<label class="clc-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-clc="p.${k}" value="${P[k]}"></label>`;
    const psel = (k: keyof ClcParams, label: string, opts: Array<[string, string]>) =>
      `<label class="clc-row"><span>${esc(label)}</span><select data-clc="p.${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(P[k]) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    const chk = (k: keyof ClcModelUi, label: string) => `<label><input type="checkbox" data-clc="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const col = (k: keyof ClcModelUi, label: string) => `<label>${esc(label)} <input type="color" data-clc="${k}" value="${esc(String(S[k]))}"></label>`;
    const d = decimals();
    const fR = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}R`;
    const closed = (res?.trades ?? []).filter((t) => t.status !== 'open');
    const nT = closed.length;
    const won = closed.filter((t) => t.r > 1e-9).length;
    const net = closed.reduce((a, t) => a + t.r, 0);
    const skipped = (res?.setups ?? []).filter((s) => s.status === 'skip');
    const why: Record<string, number> = {};
    for (const s of skipped) {
      const k = s.checks.find((x) => !x.ok)?.name ?? '?';
      why[k] = (why[k] ?? 0) + 1;
    }
    const whyTxt = Object.entries(why)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k} ${v}`)
      .join(' · ');
    const resultsTable = `<table class="clc-t"><tr><th>Breaks</th><th>Not confirmed</th><th>Trades</th><th>Win</th><th>Avg R:R</th><th>Avg R</th><th>Net R</th><th>Claimed</th></tr><tr><td>${res?.setups.length ?? 0}</td><td>${skipped.length}</td><td>${nT}</td><td>${nT ? `${((won / nT) * 100).toFixed(0)}%` : '–'}</td><td>${nT ? `1:${(closed.reduce((a, t) => a + t.rr, 0) / nT).toFixed(2)}` : '–'}</td><td>${nT ? fR(net / nT) : '–'}</td><td class="${net >= 0 ? 'clc-up' : 'clc-dn'}">${nT ? fR(net) : '–'}</td><td class="clc-muted">${esc(CLC_CLAIM)}</td></tr></table>${whyTxt ? `<div class="clc-note">Not confirmed because: ${esc(whyTxt)}</div>` : ''}`;
    const recent = (res?.trades ?? [])
      .slice(-12)
      .reverse()
      .map(
        (s) =>
          `<tr><td>${esc(s.session)}</td><td class="${s.dir === 1 ? 'clc-up' : 'clc-dn'}">${s.dir === 1 ? 'Long' : 'Short'}</td><td>${s.entry.toFixed(d)}</td><td>${s.stop0.toFixed(d)}</td><td>${s.target.toFixed(d)}</td><td>1:${s.rr.toFixed(1)}</td><td class="${s.r > 0 ? 'clc-up' : s.r < 0 ? 'clc-dn' : ''}">${s.status === 'open' ? 'open' : s.status === 'be' ? 'BE' : fR(s.r)}</td><td class="clc-muted">${esc(s.targetWhy)}</td></tr>`,
      )
      .join('');
    const html = `<div class="clc-win">
<div class="clc-row"><label><input type="checkbox" data-clc="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
<div class="clc-note"><b>Context</b>: the session's volume profile (value area, POC) — balance when most recent closes sit inside value. <b>Location</b>: no trades inside value; only when price leaves balance through VAH / VAL. <b>Confirmation</b>: the close goes through the extreme delta row at that edge, on above-average volume, candle and delta on the same side (opposite delta = absorption), closing in the outer part of the candle. Entry at that close · stop beyond the candle's high-volume row · target the next earlier-session POC (1:rr otherwise).</div>
<label class="clc-row"><span>Session profile</span><select data-clc="session">${SESSIONS.map(([k, l]) => `<option value="${k}" ${S.session === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
<div class="clc-h">CONTEXT</div>
<div class="clc-grid2">${pnum('minSessionBars', 'Session bars before trading', '1', '2')}${pnum('vaPct', 'Value area share', '0.05', '0.3')}${pnum('balanceLook', 'Balance: last N closes', '1', '1')}${pnum('balancePct', '…share inside value (0 = off)', '0.05', '0')}${pnum('binAtr', 'Profile row (× typical bar range)', '0.05', '0.02')}</div>
<div class="clc-h">CONFIRMATION</div>
<div class="clc-grid2">${pnum('deltaMult', 'Delta row ≥ × average row delta', '0.25', '0')}${pnum('edgePct', 'Edge zone (share of the value area)', '0.05', '0')}${pnum('volMult', 'Volume ≥ × average (0 = off)', '0.1', '0')}${pnum('volLen', 'Volume average: bars', '1', '1')}${pnum('closeLoc', 'Close in the outer share of the candle (1 = off)', '0.05', '0')}${pnum('cvdLook', 'Session CVD agrees over N bars (0 = off)', '1', '0')}</div>
<div class="clc-row clc-chips">${pchk('needDelta', 'Need the extreme delta row')}${pchk('needCandleDelta', 'Absorption filter (candle delta on the trade side)')}</div>
<div class="clc-h">STOP &amp; TARGET</div>
<div class="clc-grid2">${psel('stopMode', 'Stop', [
      ['node', 'Beyond the candle’s high-volume row (footprint)'],
      ['extreme', 'Beyond the candle’s high / low'],
    ])}${pnum('stopBufAtr', 'Stop buffer (× ATR)', '0.05', '0')}${pnum('minStopAtr', 'Min stop (× ATR)', '0.05', '0')}${pnum('maxRiskAtr', 'Skip stops wider than × ATR (0 = off)', '0.5', '0')}${psel('target', 'Target', [
      ['poc', 'Next earlier-session POC'],
      ['rr', 'R multiple'],
    ])}${pnum('rr', 'R multiple (fallback)', '0.25', '0.25')}${pnum('minR', 'POC target: at least (R)', '0.25', '0')}${pnum('maxR', 'POC target: at most (R)', '0.5', '0.5')}${pnum('tgtBufAtr', 'Exit before the POC (× ATR)', '0.05', '0')}${pnum('pocSessions', 'Earlier sessions for POCs', '1', '1')}${pnum('maxPerSession', 'Trades per session', '1', '1')}</div>
<div class="clc-row clc-chips">${pchk('beAt1R', 'Breakeven at 1R (targets beyond 1R)')}</div>
<div class="clc-h">DISPLAY</div>
<div class="clc-row clc-chips">${chk('showVa', 'Value areas')}${chk('showDelta', 'Delta rows')}${chk('showPocs', 'Earlier POCs')}${chk('showLvns', 'TPO low-volume nodes')}${chk('showSkips', 'Breaks not confirmed (why)')}${chk('showChecklist', 'Rules checker')}</div>
<div class="clc-row clc-chips">${col('vaColor', 'Value area')}${col('pocColor', 'POC')}${col('winColor', 'Target / Δ+')}${col('lossColor', 'Stop / Δ−')}</div>
<div class="clc-row"><button type="button" data-open-scan="clc-scan">🔎 Scan many markets</button></div>
${perfPanelSettingsHtml('clc-model')}
${
  res && c
    ? `<div class="clc-h">NOW</div>${checklist(c)
        .map((l) => `<div class="${l.ok ? 'clc-pass' : 'clc-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
<div class="clc-h">RESULTS · loaded history (${c.closed} bars, gross, no costs)</div>${resultsTable}
${recent ? `<table class="clc-t"><tr><th>Session</th><th>Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>R:R</th><th>Result</th><th>Target from</th></tr>${recent}</table>` : '<div class="clc-note">No confirmed break on the loaded history yet.</div>'}`
    : `<div class="clc-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="clc-note">Not automated: the level-2 heat map (liquidity at the target), big-trade bubbles, news days, partials and scaling in. Live footprint gives the real delta per price row; candle history only an estimate. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const INT_KEYS = new Set<keyof ClcParams>(['minSessionBars', 'balanceLook', 'volLen', 'cvdLook', 'pocSessions', 'maxPerSession']);
  const MIN1_KEYS = new Set<keyof ClcParams>(['minSessionBars', 'balanceLook', 'volLen', 'pocSessions', 'maxPerSession']);
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.clc;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof ClcParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (pk === 'stopMode') O[pk] = el.value === 'extreme' ? 'extreme' : 'node';
      else if (pk === 'target') O[pk] = el.value === 'rr' ? 'rr' : 'poc';
      else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        O[pk] = INT_KEYS.has(pk) ? Math.floor(v) : v;
        if (MIN1_KEYS.has(pk) && (O[pk] as number) < 1) O[pk] = 1;
      }
    } else if (k === 'session') S.session = SESSIONS.some(([s]) => s === el.value) ? (el.value as ClcSessionMode) : 'feed';
    else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else R[k] = el.value;
    save();
    cache = undefined;
    btn?.classList.toggle('clc-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('clc-style')) {
    const stl = document.createElement('style');
    stl.id = 'clc-style';
    stl.textContent = `.clc-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:400px;max-width:700px}
.clc-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.clc-row input[type=number]{width:80px}
.clc-row select{min-width:150px}
.clc-chips{justify-content:flex-start;gap:4px 12px}
.clc-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.clc-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.clc-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.clc-note,.clc-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.clc-pass{color:#d1d4dc;font-size:11px}
.clc-t{border-collapse:collapse;width:100%;font-size:11px}
.clc-t th,.clc-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.clc-t th:first-child,.clc-t td:first-child{text-align:left}
.clc-t td:last-child{white-space:normal;text-align:left}
.clc-up{color:#26a69a}.clc-dn{color:#ef5350}
.clc-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'clc-model',
        title: 'CLC Model — Context · Location · Confirmation (value area · delta rows · break of balance)',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'clc-model' } }));

  // ── Ribbon: Indicators & Strategies → CLC Model (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="clcModelBtn" title="CLC: trade closes out of balance at VAH/VAL. Right-click: settings."><span>🎯</span>CLC Model</button></div>' +
      '<div class="rcap">CLC Model</div>';
    pane.append(group);
    btn = group.querySelector('#clcModelBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('clc-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('clc-on', S.on);
  }
  registerPerfPanel('clc-model', { label: 'CLC Model', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('clc-model', {
    label: 'CLC Model',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('clc-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadClcModelUi());
    cache = undefined;
    btn?.classList.toggle('clc-on', S.on);
    app.dirty = true;
    render();
  });
}
