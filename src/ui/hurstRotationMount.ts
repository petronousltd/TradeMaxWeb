/**
 * Hurst Rotation on the chart: Indicators & Strategies → 🌀 Hurst Rotation. Engine: src/indicators/hurstRotation.ts.
 *
 * The previous 5-bar high (the breakout level), each trade (entry at the breakout close, 5 × ATR target, the 4 × ATR
 * stop trailing the highest high, exit), a Hurst / autocorrelation strip at the bottom of the price pane, a rules
 * checker with the ATR-based position size, the performance panel and — in the settings window — the results on the
 * loaded history next to the video's claims. Alerts: "Hurst Rotation · SYM · BUY @ … · SL … · TP …" when the
 * breakout bar closes (market at that close). Signals only, no orders.
 */
import type { OrderflowApp } from '../app';
import { panelPos } from './panelDrag';
import type { FootprintBar } from '../core/types';
import { HR_DEFAULTS, hrContracts, hrStats, runHurstRotation, type HrBar, type HrParams, type HrResult, type HrSides, type HrTrade } from '../indicators/hurstRotation';
import { perfStats } from '../indicators/perfStats';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.hurstRotation.v1';
export interface HrSizing {
  /** Account size ($) and the most one position may lose (% of it): 1 % in a challenge, 0.5 % funded. */
  account: number;
  riskPct: number;
  /** $ per point per contract (MNQ 2 · NQ 20 · MES 5 · ES 50 · MGC 10 · GC 100). */
  pointValue: number;
  /** Fixed size and round-turn costs per contract for the $ results. */
  contracts: number;
  costPerTrade: number;
}
export interface HurstRotationUi {
  on: boolean;
  p: HrParams;
  sz: HrSizing;
  showLevel: boolean;
  showTrades: boolean;
  showOsc: boolean;
  showChecklist: boolean;
  alerts: boolean;
  upColor: string;
  dnColor: string;
  lvlColor: string;
}
export const HR_SIZING_DEFAULTS: HrSizing = { account: 50_000, riskPct: 1, pointValue: 2, contracts: 1, costPerTrade: 1.5 };
const DEF: HurstRotationUi = {
  on: false,
  p: { ...HR_DEFAULTS },
  sz: { ...HR_SIZING_DEFAULTS },
  showLevel: true,
  showTrades: true,
  showOsc: true,
  showChecklist: true,
  alerts: true,
  upColor: '#26a69a',
  dnColor: '#ef5350',
  lvlColor: '#42a5f5',
};
/** What the video claims: the objective version's backtest (MNQ 15m) and the trader's own discretionary results. */
export const HR_CLAIM = {
  trades: '486',
  win: '44 %',
  pf: '1.381',
  maxDd: '$4 172',
  trader: { trades: '126', pf: '4.03', pnl: '$33 095', days: 22 },
  text: 'Objective version, MNQ 15m: 486 trades · 44 % win · profit factor 1.381 · max drawdown $4 172. The trader himself (discretionary exits, scaling in): $33 095 over 22 days, 126 trades, profit factor 4.03',
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const SIDES: Array<[HrSides, string]> = [
  ['long', 'Longs only (as in the video)'],
  ['both', 'Longs and shorts (mirror)'],
  ['short', 'Shorts only'],
];
const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.round(Math.abs(x)).toLocaleString('en-US')}`;

export function loadHurstRotationUi(): HurstRotationUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<HurstRotationUi>;
    const p = { ...HR_DEFAULTS, ...(raw.p ?? {}) } as HrParams;
    if (!SIDES.some(([s]) => s === p.sides)) p.sides = HR_DEFAULTS.sides;
    return { ...DEF, ...raw, p, sz: { ...HR_SIZING_DEFAULTS, ...(raw.sz ?? {}) } };
  } catch {
    return { ...DEF, p: { ...HR_DEFAULTS }, sz: { ...HR_SIZING_DEFAULTS } };
  }
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountHurstRotation(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: HurstRotationUi = loadHurstRotationUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  const toHr = (b: FootprintBar): HrBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close });
  const riskUsd = () => (S.sz.account * S.sz.riskPct) / 100;

  // ── Engine: rerun when a bar closes (closed bars only) ──
  let cache: { key: string; bars: FootprintBar[]; res: HrResult; closed: number } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 30) return undefined;
    const closed = all.length - 1;
    const key = `${JSON.stringify(S.p)}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${all[closed - 1].start}|${all[closed - 1].close}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const res = runHurstRotation(all.slice(0, closed).map(toHr), S.p);
    cache = { key, bars: all, res, closed };
    fireAlerts(res.trades, all, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  /** A breakout on a bar that just closed (live only); the first run only records. */
  const fireAlerts = (trades: HrTrade[], bars: FootprintBar[], closed: number) => {
    const first = !alerted;
    alerted ??= new Set();
    const sym = app.feed?.symbol ?? '';
    const d = decimals();
    for (const t of trades) {
      const k = `${bars[t.iEntry].start}|${t.dir}`;
      if (alerted.has(k)) continue;
      alerted.add(k);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || t.iEntry < closed - 2) continue;
      const n = hrContracts(riskUsd(), Math.abs(t.entry - t.stop0), S.sz.pointValue);
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: signalLine('Hurst Rotation', sym, t.dir, t.entry, t.stop0, t.target, `market at the close · ${t.dir === 1 ? 'above the 5-bar high' : 'below the 5-bar low'} ${t.level.toFixed(d)} · Hurst ${t.hurst.toFixed(1)} · autocorr ${t.ac.toFixed(2)} · stop trails ${S.p.slAtr} ATR · size ${n} for ${usd(riskUsd())} risk`),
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
    drawChecker(g, tr, c);
    const closedTrades = c.res.trades.filter((t) => t.status !== 'open');
    drawPerfPanel(g, tr, 'hurst-rotation', 'HURST ROTATION', perfStats(closedTrades.map((t) => ({ dir: t.dir, r: t.r, win: t.pnl > 0 }))), {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.trades.map((x) => dirTrade(x.dir, x.iEntry, x.entry, x.stop0, x.target, x.iExit)) },
      visible: () => S.on,
      empty: 'No closed Hurst Rotation trade on this history',
      extra: [['CLAIMED', `PF ${HR_CLAIM.pf} · ${HR_CLAIM.win} win`]],
    });
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, res } = c;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = bars.length - 1;
    const lc = res.hurst.length - 1;
    if (lc < 0) return;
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
    /** A stepped line through vals[k] for bar iFrom + k. */
    const steps = (iFrom: number, vals: ArrayLike<number>, color: string, width: number, dash: number[]) => {
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(dash);
      g.beginPath();
      let pen = false;
      let py = 0;
      for (let k = 0; k < vals.length; k++) {
        const v = vals[k];
        if (!Number.isFinite(v)) {
          pen = false;
          continue;
        }
        const x = xOf(iFrom + k);
        const y = tr.pToY(v);
        if (!pen) g.moveTo(x - half, y);
        else {
          g.lineTo(x - half, py);
          g.lineTo(x - half, y);
        }
        g.lineTo(x + half, y);
        pen = true;
        py = y;
      }
      g.stroke();
      g.setLineDash([]);
    };
    const colOf = (dir: number) => (dir === 1 ? S.upColor : S.dnColor);
    const lastT = res.trades[res.trades.length - 1];
    const openT = lastT?.status === 'open' ? lastT : undefined;
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    const i0 = Math.max(0, Math.min(lc, Math.floor(tr.first) - 1));
    const i1 = Math.max(i0, Math.min(lc, Math.ceil(tr.last) + 1));

    // ── The previous 5-bar high (low for shorts): the breakout level ──
    if (S.showLevel && i1 - i0 < 6000) {
      if (S.p.sides !== 'short') steps(i0, res.hi.subarray(i0, i1 + 1), rgba(S.lvlColor, 0.8), 1, [3, 3]);
      if (S.p.sides !== 'long') steps(i0, res.lo.subarray(i0, i1 + 1), rgba(S.lvlColor, 0.55), 1, [3, 3]);
      const v = S.p.sides === 'short' ? res.lo[lc] : res.hi[lc];
      if (Number.isFinite(v) && !openT) labels.push({ y: tr.pToY(v), text: `5-bar ${S.p.sides === 'short' ? 'low' : 'high'} ${fmt(v)}`, color: S.lvlColor });
    }

    // ── Trades ──
    if (S.showTrades) {
      for (const t of res.trades) {
        const iEnd = t.iExit ?? lc;
        if (iEnd < i0 - 2 || t.iEntry > i1 + 2) continue;
        const xs = xOf(t.iEntry);
        const ys = t.dir === 1 ? tr.pToY(bars[t.iEntry].low) + 6 : tr.pToY(bars[t.iEntry].high) - 6;
        g.fillStyle = colOf(t.dir);
        g.beginPath();
        g.moveTo(xs, ys);
        g.lineTo(xs - 4, ys + (t.dir === 1 ? 7 : -7));
        g.lineTo(xs + 4, ys + (t.dir === 1 ? 7 : -7));
        g.closePath();
        g.fill();
        if (dirFlipped('hurst-rotation')) continue;
        const xb = xs + half;
        const xe = t.status === 'open' ? endX : xOf(iEnd) + half;
        const yE = tr.pToY(t.entry);
        const yP = tr.pToY(t.target);
        g.fillStyle = rgba(S.upColor, 0.1);
        g.fillRect(xb, Math.min(yE, yP), Math.max(2, xe - xb), Math.abs(yP - yE));
        seg(xb, xe, t.entry, '#e8ecf4', 1.2, []);
        seg(xb, xe, t.target, S.upColor, 1.2, [5, 3]);
        // The stop as it trailed, bar by bar after the entry (the open trade's current stop on the forming bar).
        const trail = t.status === 'open' && t.iEntry < lc ? [...t.trail, t.stop] : t.trail;
        if (trail.length) steps(t.iEntry + 1, trail, S.dnColor, 1.4, []);
        else seg(xb, xe, t.stop0, S.dnColor, 1.4, []);
        if (t.status === 'open') {
          labels.push({ y: yE, text: `Entry ${fmt(t.entry)}`, color: '#e8ecf4' });
          labels.push({ y: tr.pToY(t.stop), text: `${t.stop !== t.stop0 ? 'Trail' : 'SL'} ${fmt(t.stop)}`, color: S.dnColor });
          labels.push({ y: yP, text: `TP ${fmt(t.target)}`, color: S.upColor });
        } else if (t.exit !== undefined) {
          const col = t.pnl > 0 ? S.upColor : t.pnl < 0 ? S.dnColor : '#d1d4dc';
          const why = t.status === 'target' ? 'TP' : t.pnl > 0 ? 'TRAIL' : 'SL';
          pill(xb, t.dir === 1 ? Math.min(yE, yP) - 14 : Math.max(yE, yP) + 2, `${t.dir === 1 ? '▲' : '▼'} ${why} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R`, col);
        }
      }
    }

    // ── Hurst / autocorrelation strip (bottom of the price pane) ──
    if (S.showOsc) {
      const H = 30;
      const yA1 = bottom - 4;
      const yA0 = yA1 - H;
      const yH1 = yA0 - 4;
      const yH0 = yH1 - H;
      const x0 = Math.max(0, xOf(i0) - half);
      const x1 = Math.min(right, xOf(i1) + half);
      g.fillStyle = 'rgba(19,23,34,.72)';
      g.fillRect(x0, yH0 - 2, x1 - x0, yA1 - yH0 + 4);
      g.fillStyle = rgba(S.upColor, 0.18);
      for (let i = i0; i <= i1; i++) if (res.hurst[i] > S.p.hurstMin && res.ac[i] <= S.p.acMax) g.fillRect(xOf(i) - half, yH0 - 2, 2 * half, yA1 - yH0 + 4);
      const line = (vals: Float64Array, lo: number, hi: number, ya: number, yb: number, color: string) => {
        const yv = (v: number) => yb - ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * (yb - ya);
        g.strokeStyle = color;
        g.lineWidth = 1.3;
        g.beginPath();
        let pen = false;
        for (let i = i0; i <= i1; i++) {
          const v = vals[i];
          if (!Number.isFinite(v)) {
            pen = false;
            continue;
          }
          const x = xOf(i);
          if (pen) g.lineTo(x, yv(v));
          else g.moveTo(x, yv(v));
          pen = true;
        }
        g.stroke();
        return yv;
      };
      const ref = (y: number, color: string) => {
        g.strokeStyle = color;
        g.lineWidth = 1;
        g.setLineDash([2, 3]);
        g.beginPath();
        g.moveTo(x0, Math.round(y) + 0.5);
        g.lineTo(x1, Math.round(y) + 0.5);
        g.stroke();
        g.setLineDash([]);
      };
      const hy = line(res.hurst, 0, 100, yH0, yH1, '#ef5350');
      ref(hy(S.p.hurstMin), 'rgba(239,83,80,.55)');
      const ay = line(res.ac, -1, 1, yA0, yA1, '#66bb6a');
      ref(ay(S.p.acMax), 'rgba(102,187,106,.55)');
      ref(ay(0), 'rgba(255,255,255,.12)');
      g.font = '10px Inter, system-ui, sans-serif';
      g.textBaseline = 'top';
      const hv = res.hurst[lc];
      const av = res.ac[lc];
      g.fillStyle = '#ef5350';
      g.fillText(`Hurst ${Number.isFinite(hv) ? hv.toFixed(1) : '–'} (> ${S.p.hurstMin})`, x0 + 4, yH0);
      g.fillStyle = '#66bb6a';
      g.fillText(`Autocorr lag ${S.p.acLag} · ${S.p.acLen} bars ${Number.isFinite(av) ? av.toFixed(2) : '–'} (≤ ${S.p.acMax})`, x0 + 4, yA0);
    }

    // ── Stage banner ──
    {
      const txt = `Hurst Rotation · ${res.stage}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const x = Math.max(4, right / 2 - w / 2);
      const y = top + 6;
      const col = openT ? colOf(openT.dir) : res.now?.condH && res.now.condAc ? S.lvlColor : '#8a93a6';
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
    const LH = 14;
    const ys = spreadVertically(
      vis.map((l) => l.y),
      LH,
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
      g.roundRect?.(lx, y - LH / 2 + 1, w, LH - 2, 3);
      g.fill();
      g.strokeStyle = rgba(l.color, 0.9);
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = l.color;
      g.textBaseline = 'middle';
      g.fillText(l.text, lx + 5, y + 0.5);
      tr.labels?.reserve({ x: lx, y: y - LH / 2 + 1, w, h: LH - 2 });
    });
    g.restore();
  };

  /** The rule lines, shared by the chart checker, the alerts' rules and the settings window. */
  const checklist = (c: NonNullable<typeof cache>) => {
    const { res } = c;
    const n = res.now;
    const P = S.p;
    const d = decimals();
    const out: Array<{ t: string; ok: boolean }> = [];
    if (!n) return out;
    const f = (v: number, k: number) => (Number.isFinite(v) ? v.toFixed(k) : '–');
    out.push({ t: `Hurst proxy ${f(n.hurst, 1)} > ${P.hurstMin} (persistent, ${P.hurstLen} bars)`, ok: n.condH });
    out.push({ t: `Autocorrelation lag ${P.acLag} over ${P.acLen} bars ${f(n.ac, 2)} ≤ ${P.acMax} (rotation inside)`, ok: n.condAc });
    const last = res.trades[res.trades.length - 1];
    const open = last?.status === 'open' ? last : undefined;
    if (open) {
      const size = hrContracts(riskUsd(), Math.abs(open.entry - open.stop0), S.sz.pointValue);
      out.push({ t: `In a ${open.dir === 1 ? 'long' : 'short'} from ${open.entry.toFixed(d)} · ${open.stop !== open.stop0 ? 'trailing stop' : 'stop'} ${open.stop.toFixed(d)} · TP ${open.target.toFixed(d)} · ${open.r >= 0 ? '+' : ''}${open.r.toFixed(2)}R`, ok: true });
      out.push({ t: `Size: ${size} contract(s) for ${usd(riskUsd())} at risk (${S.sz.riskPct}% of ${usd(S.sz.account)})`, ok: size > 0 });
    } else {
      const lvl = P.sides === 'short' ? n.lo : n.hi;
      const brk = P.sides === 'short' ? n.close < n.lo : n.close > n.hi;
      out.push({ t: `Close ${n.close.toFixed(d)} ${P.sides === 'short' ? 'below the previous 5-bar low' : 'above the previous 5-bar high'} ${Number.isFinite(lvl) ? lvl.toFixed(d) : '–'}`, ok: brk && n.condH && n.condAc });
      if (Number.isFinite(n.atr)) {
        const stop = P.slAtr * n.atr;
        const size = hrContracts(riskUsd(), stop, S.sz.pointValue);
        out.push({ t: `ATR(${P.atrLen}) ${n.atr.toFixed(d)} → stop ${stop.toFixed(d)} · target ${(P.tpAtr * n.atr).toFixed(d)} · ${size} contract(s) for ${usd(riskUsd())}`, ok: size > 0 });
      }
    }
    out.push({ t: `Stage: ${res.stage}`, ok: !!open || (n.condH && n.condAc) });
    return out;
  };

  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    if (!S.showChecklist) return;
    const head = 'HURST ROTATION · persistent trend → rotation → 5-bar breakout';
    const lines = checklist(c).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'Hurst Rotation',
      head,
      lines.map((l) => l.t),
    );
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(560, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const defX = Math.max(4, tr.plotRight - w - 8);
    const { x, y } = panelPos('hurstRotationMount:rules', defX, checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = S.lvlColor;
    g.textBaseline = 'alphabetic';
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
    const pnum = (k: keyof HrParams, label: string, step: string, min: string) => `<label class="hr-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-hr="p.${k}" value="${P[k]}"></label>`;
    const snum = (k: keyof HrSizing, label: string, step: string) => `<label class="hr-row"><span>${esc(label)}</span><input type="number" step="${step}" min="0" data-hr="sz.${k}" value="${S.sz[k]}"></label>`;
    const chk = (k: keyof HurstRotationUi, label: string) => `<label><input type="checkbox" data-hr="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const col = (k: keyof HurstRotationUi, label: string) => `<label>${esc(label)} <input type="color" data-hr="${k}" value="${esc(String(S[k]))}"></label>`;
    const d = decimals();
    const st = res ? hrStats(res.trades, S.sz.pointValue, S.sz.contracts, S.sz.costPerTrade) : undefined;
    const closed = (res?.trades ?? []).filter((t) => t.status !== 'open');
    const tgt = closed.filter((t) => t.status === 'target').length;
    const trailWins = closed.filter((t) => t.status === 'stop' && t.pnl > 0).length;
    const pfTxt = (x: number) => (x === Infinity ? '∞' : Number.isFinite(x) ? x.toFixed(2) : '–');
    const has = !!st?.trades;
    const resultsTable = `<table class="hr-t"><tr><th></th><th>Trades</th><th>Win</th><th>Profit factor</th><th>Net</th><th>Max drawdown</th><th>Avg R</th></tr>
<tr><td>Measured</td><td>${st?.trades ?? 0}</td><td>${has ? `${(st!.winRate * 100).toFixed(1)}%` : '–'}</td><td>${has ? pfTxt(st!.pf) : '–'}</td><td class="${(st?.netUsd ?? 0) >= 0 ? 'hr-up' : 'hr-dn'}">${has ? usd(st!.netUsd) : '–'}</td><td>${has ? usd(st!.maxDdUsd) : '–'}</td><td>${has ? st!.avgR.toFixed(3) : '–'}</td></tr>
<tr class="hr-muted"><td>Claimed (objective, MNQ 15m)</td><td>${HR_CLAIM.trades}</td><td>${HR_CLAIM.win}</td><td>${HR_CLAIM.pf}</td><td></td><td>${HR_CLAIM.maxDd}</td><td></td></tr>
<tr class="hr-muted"><td>The trader (discretionary, ${HR_CLAIM.trader.days} days)</td><td>${HR_CLAIM.trader.trades}</td><td></td><td>${HR_CLAIM.trader.pf}</td><td>${HR_CLAIM.trader.pnl}</td><td></td><td></td></tr></table>`;
    const recent = c
      ? c.res.trades
          .slice(-12)
          .reverse()
          .map((t) => {
            const day = new Date(c.bars[t.iEntry].start).toISOString().slice(0, 16).replace('T', ' ');
            const why = t.status === 'open' ? 'in trade' : t.status === 'target' ? 'TP' : t.pnl > 0 ? 'trailing stop' : 'SL';
            return `<tr><td>${esc(day)}</td><td class="${t.dir === 1 ? 'hr-up' : 'hr-dn'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${t.entry.toFixed(d)}</td><td>${t.stop.toFixed(d)}</td><td>${t.target.toFixed(d)}</td><td>${t.hurst.toFixed(1)} / ${t.ac.toFixed(2)}</td><td class="${t.pnl > 0 ? 'hr-up' : t.pnl < 0 ? 'hr-dn' : ''}">${why} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R</td></tr>`;
          })
          .join('')
      : '';
    const html = `<div class="hr-win">
<div class="hr-row"><label><input type="checkbox" data-hr="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
<div class="hr-note">Built for the <b>15-minute</b> chart. <b>1</b> Hurst proxy &gt; ${P.hurstMin}: price is moving persistently (trending), not like a random walk. <b>2</b> Autocorrelation of returns at lag ${P.acLag} over ${P.acLen} bars ≤ ${P.acMax}: a slight rotation (pullback) inside that move. <b>3</b> A close ${P.sides === 'short' ? 'below the previous 5-bar low' : 'above the previous 5-bar high'} (the current bar not counted) → market at that close. Target ${P.tpAtr} × ATR(${P.atrLen}), stop ${P.slAtr} × ATR${P.trail ? ' trailing the highest high of the trade' : ''}. One position at a time. The video does not give the Hurst length: ${P.hurstLen} bars here.</div>
<div class="hr-h">FILTERS</div>
<div class="hr-grid2">${pnum('hurstLen', 'Hurst length (bars)', '1', '4')}${pnum('hurstMin', 'Hurst above', '1', '0')}${pnum('acLag', 'Autocorrelation lag (bars)', '1', '1')}${pnum('acLen', 'Autocorrelation window (bars)', '1', '3')}${pnum('acMax', 'Autocorrelation at most', '0.05', '-1')}${pnum('brkLen', 'Breakout of the previous … bars', '1', '1')}<label class="hr-row"><span>Sides</span><select data-hr="p.sides">${SIDES.map(([s, l]) => `<option value="${s}" ${P.sides === s ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label></div>
<div class="hr-h">EXITS (the objective version)</div>
<div class="hr-grid2">${pnum('atrLen', 'ATR length', '1', '1')}${pnum('tpAtr', 'Target (× ATR)', '0.5', '0')}${pnum('slAtr', 'Stop (× ATR)', '0.5', '0')}<label class="hr-row"><span><input type="checkbox" data-hr="p.trail" ${P.trail ? 'checked' : ''}> Trail the stop by the trade's best price</span></label></div>
<div class="hr-h">POSITION SIZE &amp; $ RESULTS</div>
<div class="hr-grid2">${snum('account', 'Account size ($)', '1000')}${snum('riskPct', 'Max loss per position (% · 1 challenge, 0.5 funded)', '0.1')}${snum('pointValue', '$ per point per contract (MNQ 2 · NQ 20 · MES 5 · ES 50)', '0.5')}${snum('contracts', 'Contracts for the $ results', '1')}${snum('costPerTrade', 'Costs per contract, round turn ($)', '0.5')}</div>
<div class="hr-h">DISPLAY</div>
<div class="hr-row hr-chips">${chk('showLevel', '5-bar high / low')}${chk('showTrades', 'Trades')}${chk('showOsc', 'Hurst / autocorrelation strip')}${chk('showChecklist', 'Rules checker')}${col('upColor', 'Long')}${col('dnColor', 'Short / stop')}${col('lvlColor', 'Level')}</div>
<div class="hr-row"><button type="button" data-open-scan="hurst-rotation-scan">🔎 Scan many markets</button></div>
${perfPanelSettingsHtml('hurst-rotation')}
${
  res && c
    ? `<div class="hr-h">NOW</div>${checklist(c)
        .map((l) => `<div class="${l.ok ? 'hr-pass' : 'hr-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
<div class="hr-h">RESULTS · loaded history (${c.closed} bars, ${S.sz.contracts} × $${S.sz.pointValue} per point, after costs)</div>${resultsTable}
<div class="hr-note">${closed.length ? `Exits: ${tgt} at the target, ${trailWins} on the trailing stop in profit, ${closed.length - tgt - trailWins} on the stop at a loss. ` : ''}The claimed backtest covers years of MNQ; a chart's loaded history is far shorter — load as much as you can before comparing. The trader's own numbers come from discretionary exits and adding on pullbacks, which no rule here reproduces.</div>
${recent ? `<table class="hr-t"><tr><th>Entry (UTC)</th><th>Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>Hurst / AC</th><th>Result</th></tr>${recent}</table>` : '<div class="hr-note">No trade on the loaded history yet.</div>'}`
    : `<div class="hr-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="hr-note">Size: higher ATR → wider stop → fewer contracts, so one stop-out never loses more than your limit (5 MNQ = $10 a point: a 40-point stop risks $400, an 80-point stop $800). Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const INT_P = new Set<keyof HrParams>(['hurstLen', 'acLag', 'acLen', 'brkLen', 'atrLen']);
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.hr;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof HrParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (pk === 'sides') O[pk] = SIDES.some(([s]) => s === el.value) ? el.value : 'long';
      else {
        const v = Number(el.value);
        if (!Number.isFinite(v)) return;
        if (pk === 'acMax') O[pk] = Math.max(-1, Math.min(1, v));
        else if (v < 0) return;
        else O[pk] = INT_P.has(pk) ? Math.max(pk === 'hurstLen' ? 4 : pk === 'acLen' ? 3 : 1, Math.floor(v)) : v;
      }
    } else if (k.startsWith('sz.')) {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0) return;
      const sk = k.slice(3) as keyof HrSizing;
      S.sz[sk] = sk === 'contracts' ? Math.max(1, Math.floor(v)) : v;
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else R[k] = el.value;
    changed();
  };
  let btn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    btn?.classList.toggle('hr-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('hr-style')) {
    const stl = document.createElement('style');
    stl.id = 'hr-style';
    stl.textContent = `.hr-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:400px;max-width:720px}
.hr-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.hr-row input[type=number]{width:80px}
.hr-row select{min-width:170px}
.hr-chips{justify-content:flex-start;gap:4px 12px}
.hr-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.hr-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.hr-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.hr-note,.hr-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.hr-pass{color:#d1d4dc;font-size:11px}
.hr-t{border-collapse:collapse;width:100%;font-size:11px}
.hr-t th,.hr-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.hr-t th:first-child,.hr-t td:first-child{text-align:left}
.hr-up{color:#26a69a}.hr-dn{color:#ef5350}
.hr-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'hurst-rotation',
        title: 'Hurst Rotation — persistent trend · rotation inside · 5-bar breakout · ATR exits',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'hurst-rotation' } }));

  // ── Ribbon: Indicators & Strategies → Hurst Rotation (click = on + window, click again = off; right-click = settings) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="hurstRotationBtn" title="Hurst trend with rotation, long on 5-bar breakout. Right-click: settings."><span>🌀</span>Hurst Rotation</button></div>' +
      '<div class="rcap">Hurst Rotation</div>';
    pane.append(group);
    btn = group.querySelector('#hurstRotationBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('hr-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('hr-on', S.on);
  }
  registerPerfPanel('hurst-rotation', { label: 'Hurst Rotation', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('hurst-rotation', {
    label: 'Hurst Rotation',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('hr-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadHurstRotationUi());
    cache = undefined;
    btn?.classList.toggle('hr-on', S.on);
    app.dirty = true;
    render();
  });
}
