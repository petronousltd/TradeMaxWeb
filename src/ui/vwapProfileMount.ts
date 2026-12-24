/**
 * VWAP + Session Profile on the chart: Indicators & Strategies → VWAP + VP. Engine: src/indicators/vwapProfile.ts.
 *
 *  - Session VWAP with one ± k·σ band (volume-weighted, reset each session), drawn like a normal VWAP.
 *  - Current session VAH / VAL (blue) and POC (red), solid; previous session pVAH / pVAL / pPOC, dashed.
 *    Each level runs from its session's first bar to the live bar and carries a label at its right end
 *    ("VAH 1.0850", "pPOC 1.0832", "VWAP …", "+1σ …", "−1σ …"); labels that would collide are stacked with a
 *    leader tick back to the true price. The current session's levels update with every tick.
 * Settings (ribbon right-click or the window): session, σ multiplier, value area %, profile row size, colours,
 * line styles. Saved to localStorage like the other indicators.
 * 1:1 RR box (on by default, A+ only): when a closed candle rejects two or more stacked levels and the path to the
 * target is clear, a long / short position box (entry = close, stop beyond the wick, target = 1R) is drawn and
 * followed to its stop or target; one box at a time; longs and shorts can each be switched off.
 * Engine: rrScan in src/indicators/vwapProfile.ts.
 * Rules checker (top right, the shared checklist slot): ✓ / ✕ for each rule on the latest closed candle, long and
 * short; published to the alerts (Telegram / WhatsApp carry it). Performance panel: the shared on-chart panel over the
 * last N sessions, plus a breakdown by side and by level combination in the window. Alerts: signalLine format
 * ("VWAP + VP · SYM · BUY @ … · SL … · TP …"), listed as "VWAP + VP" in Notifications. Signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { perfStats } from '../indicators/perfStats';
import { publishRules, signalLine } from '../notify/rules';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { panelPos } from './panelDrag';
import {
  resolveBox,
  rrScan,
  rrStats,
  type RrSideCheck,
  runVwapProfile,
  vpEma,
  vpSessionSpec,
  VP_RR_DEFAULTS,
  VP_RR_MODES,
  VP_SESSION_MODES,
  VWAP_PROFILE_DEFAULTS,
  type RrBox,
  type VpRrParams,
  type VpSession,
  type VpSessionMode,
  type VwapProfileParams,
  type VwapProfileResult,
} from '../indicators/vwapProfile';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.vwapProfile.v1';
export type VpLineStyle = 'solid' | 'dashed' | 'dotted';
export interface VwapProfileUi {
  on: boolean;
  session: VpSessionMode;
  customTz: string;
  customStart: string;
  customHours: number;
  p: VwapProfileParams;
  showVwap: boolean;
  showBands: boolean;
  bandFill: boolean;
  showCurrent: boolean;
  showPrevious: boolean;
  showLabels: boolean;
  labelPrices: boolean;
  vwapColor: string;
  bandColor: string;
  vaColor: string;
  pocColor: string;
  prevVaColor: string;
  prevPocColor: string;
  vwapWidth: number;
  levelWidth: number;
  vwapStyle: VpLineStyle;
  bandStyle: VpLineStyle;
  curStyle: VpLineStyle;
  prevStyle: VpLineStyle;
  /** 1:1 RR box on the best rejection setups. */
  rrOn: boolean;
  rrAlerts: boolean;
  rr: VpRrParams;
  rrWinColor: string;
  rrLossColor: string;
  /** Sessions the boxes and the performance cover. */
  rrSessions: number;
  /** The rules checker on the chart. */
  showChecklist: boolean;
  /** EMA lines of the close (chart timeframe), each with an end label. */
  ema1On: boolean;
  ema1Len: number;
  ema1Color: string;
  ema2On: boolean;
  ema2Len: number;
  ema2Color: string;
  emaWidth: number;
}
const DEF: VwapProfileUi = {
  on: false,
  session: 'feed',
  customTz: 'America/New_York',
  customStart: '09:30',
  customHours: 6.5,
  p: { ...VWAP_PROFILE_DEFAULTS },
  showVwap: true,
  showBands: true,
  bandFill: true,
  showCurrent: true,
  showPrevious: true,
  showLabels: true,
  labelPrices: true,
  vwapColor: '#f5a623',
  bandColor: '#f5a623',
  vaColor: '#2962ff',
  pocColor: '#f23645',
  prevVaColor: '#5b8def',
  prevPocColor: '#f0616d',
  vwapWidth: 2,
  levelWidth: 1.5,
  vwapStyle: 'solid',
  bandStyle: 'solid',
  curStyle: 'solid',
  prevStyle: 'dashed',
  rrOn: true,
  rrAlerts: true,
  rr: { ...VP_RR_DEFAULTS },
  rrWinColor: '#089981',
  rrLossColor: '#f23645',
  rrSessions: 10,
  showChecklist: true,
  ema1On: true,
  ema1Len: 9,
  ema1Color: '#26c6da',
  ema2On: true,
  ema2Len: 20,
  ema2Color: '#ab47bc',
  emaWidth: 1.5,
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const DASH: Record<VpLineStyle, number[]> = {
  solid: [],
  dashed: [6, 4],
  dotted: [2, 3],
};
const isStyle = (v: unknown): v is VpLineStyle => v === 'solid' || v === 'dashed' || v === 'dotted';

export function loadVwapProfileUi(): VwapProfileUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<VwapProfileUi>;
    const s: VwapProfileUi = {
      ...DEF,
      ...raw,
      p: { ...VWAP_PROFILE_DEFAULTS, ...(raw.p ?? {}) },
      rr: raw.rr && raw.rr.mode !== undefined ? { ...VP_RR_DEFAULTS, ...raw.rr } : { ...VP_RR_DEFAULTS },
    };
    if (!VP_SESSION_MODES.some((m) => m.id === s.session)) s.session = DEF.session;
    for (const k of ['vwapStyle', 'bandStyle', 'curStyle', 'prevStyle'] as const) if (!isStyle(s[k])) s[k] = DEF[k];
    return s;
  } catch {
    return { ...DEF, p: { ...VWAP_PROFILE_DEFAULTS }, rr: { ...VP_RR_DEFAULTS } };
  }
}

/** Band label: "+1σ" / "−1.5σ". */
export function sigmaLabel(mult: number, sign: 1 | -1): string {
  const m = Number(mult.toFixed(2));
  return `${sign === 1 ? '+' : '−'}${m}σ`;
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountVwapProfile(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: VwapProfileUi = loadVwapProfileUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  let cache:
    | {
        key: string;
        bars: FootprintBar[];
        r: VwapProfileResult;
        rowSize: number;
        /** RR boxes; an open one is also resolved against the forming bar. */
        boxes: RrBox[];
        /** Rules checker of the latest closed candle (long, short). */
        check?: [RrSideCheck, RrSideCheck];
        /** EMA lines (NaN-filled when switched off). */
        ema1: number[];
        ema2: number[];
      }
    | undefined;
  /** Setup detection on closed bars only (recomputed when a bar closes, not on every tick). */
  let rrCache: { key: string; boxes: RrBox[]; check?: [RrSideCheck, RrSideCheck] } | undefined;
  let alerted: Set<string> | undefined;
  const spec = () => vpSessionSpec(S.session, { tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart }, { tz: S.customTz, start: S.customStart, hours: S.customHours });

  const result = () => {
    const bars = (app.fp?.bars ?? []) as FootprintBar[];
    const rowSize = app.grid?.rowSize ?? 0;
    if (bars.length < 2 || !(rowSize > 0)) return undefined;
    const last = bars[bars.length - 1];
    const sp = spec();
    const key = `${JSON.stringify(S.p)}|${sp.tz}|${sp.start}|${sp.minutes}|${app.feed?.symbol ?? ''}|${rowSize}|${bars.length}|${bars[0].start}|${last.start}|${last.close}|${last.volume}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const r = runVwapProfile(bars, sp, rowSize, S.p);
    const rr = S.rrOn ? liveBoxes(bars, r, rowSize, `${sp.tz}|${sp.start}|${sp.minutes}`) : { boxes: [] };
    const off = () => bars.map(() => NaN);
    cache = { key, bars, r, rowSize, ...rr, ema1: S.ema1On ? vpEma(bars, S.ema1Len) : off(), ema2: S.ema2On ? vpEma(bars, S.ema2Len) : off() };
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };

  const liveBoxes = (bars: FootprintBar[], r: VwapProfileResult, rowSize: number, spKey: string): { boxes: RrBox[]; check?: [RrSideCheck, RrSideCheck] } => {
    const li = bars.length - 1;
    const closed = bars[li - 1];
    const sessions = Math.max(1, Math.floor(S.rrSessions) || 10);
    const rk = `${JSON.stringify(S.rr)}|${JSON.stringify(S.p)}|${sessions}|${spKey}|${app.feed?.symbol ?? ''}|${rowSize}|${li}|${bars[0].start}|${closed.start}|${closed.close}`;
    if (rrCache?.key !== rk) {
      rrCache = { key: rk, ...rrScan(bars, r, rowSize, S.p, S.rr, li, sessions) };
      fireAlerts(rrCache.boxes, bars, li);
      firePlanAlerts(rrCache.check, r.current?.id ?? '');
    }
    return { boxes: rrCache.boxes.map((b) => (b.outcome === 'open' ? resolveBox({ ...b }, bars, li, li) : b)), check: rrCache.check };
  };
  const rrText = () => `1:${Number(S.rr.rr.toFixed(2))}`;
  /** New setups on the bar that just closed (live only); the first run only records what is already there. */
  const fireAlerts = (boxes: RrBox[], bars: FootprintBar[], closedCount: number) => {
    const first = !alerted;
    alerted ??= new Set();
    for (const b of boxes) {
      const id = `${bars[b.i].start}|${b.dir}`;
      if (alerted.has(id)) continue;
      alerted.add(id);
      if (first || !S.rrAlerts || app.replaying || app.status.state !== 'live' || b.i < closedCount - 1) continue;
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: signalLine('VWAP + VP', app.feed?.symbol ?? '', b.dir, b.entry, b.stop, b.target, `${rrText()} · ${b.levels.join(' + ')}`),
      });
    }
  };

  /** The A+ limit order to rest now (limit mode, live only): once per side, level and session; first run only records. */
  let planned: Set<string> | undefined;
  const firePlanAlerts = (check: [RrSideCheck, RrSideCheck] | undefined, session: string) => {
    if (S.rr.mode !== 'limit' || !check) return;
    const first = !planned;
    planned ??= new Set();
    for (const sc of check) {
      if (!sc.ok || !sc.plan) continue;
      const id = `${session}|${sc.dir}|${sc.plan.level}`;
      if (planned.has(id)) continue;
      planned.add(id);
      if (first || !S.rrAlerts || app.replaying || app.status.state !== 'live') continue;
      const pl = sc.plan;
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: signalLine(
          'VWAP + VP',
          app.feed?.symbol ?? '',
          sc.dir,
          pl.entry,
          pl.stop,
          pl.target,
          `${sc.dir === 1 ? 'buy' : 'sell'} limit at ${pl.level} → ${pl.targetLevel} · ${rrText()} · pending`,
        ),
      });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (c) {
      draw(g, tr, c.bars, c.r, c.boxes);
      drawRules(g, tr, c.check);
    }
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: FootprintBar[], r: VwapProfileResult, boxes: RrBox[]) => {
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = bars.length - 1;
    const xOf = (i: number) => tr.tsToX(bars[i].start);
    const endX = Math.min(right - 2, xOf(li) + half + 2);
    if (endX < 0) return;
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : p.toFixed(Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))))));
    const labels: EndLabel[] = [];
    const tag = (name: string, price: number, color: string) => {
      if (!S.showLabels || !Number.isFinite(price)) return;
      const y = tr.pToY(price);
      if (y < top - 1 || y > bottom + 1) return;
      labels.push({
        y,
        text: S.labelPrices ? `${name} ${fmt(price)}` : name,
        color,
      });
    };

    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();

    // Visible bar range (walk back from the live bar until left of the plot).
    let i0 = li;
    while (i0 > 0 && xOf(i0) > -half * 2) i0--;

    // ── VWAP + band ──
    const series = (ys: number[], color: string, width: number, style: VpLineStyle) => {
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(DASH[style]);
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
    if (S.showVwap) {
      if (S.showBands && S.bandFill) {
        // One closed polygon per session run between the upper and lower band.
        g.fillStyle = rgba(S.bandColor, 0.06);
        let a = i0;
        while (a <= li) {
          if (!Number.isFinite(r.upper[a])) {
            a++;
            continue;
          }
          let b = a;
          while (b + 1 <= li && Number.isFinite(r.upper[b + 1]) && r.ids[b + 1] === r.ids[a]) b++;
          g.beginPath();
          for (let i = a; i <= b; i++) g.lineTo(xOf(i), tr.pToY(r.upper[i]));
          for (let i = b; i >= a; i--) g.lineTo(xOf(i), tr.pToY(r.lower[i]));
          g.closePath();
          g.fill();
          a = b + 1;
        }
      }
      if (S.showBands) {
        series(r.upper, rgba(S.bandColor, 0.75), 1, S.bandStyle);
        series(r.lower, rgba(S.bandColor, 0.75), 1, S.bandStyle);
      }
      series(r.vwap, S.vwapColor, S.vwapWidth, S.vwapStyle);
      // Labels at the end of the VWAP run that reaches the newest bar of the latest session.
      const end = r.current?.i1;
      if (end !== undefined) {
        tag('VWAP', r.vwap[end], S.vwapColor);
        if (S.showBands) {
          tag(sigmaLabel(S.p.mult, 1), r.upper[end], S.bandColor);
          tag(sigmaLabel(S.p.mult, -1), r.lower[end], S.bandColor);
        }
      }
    }

    // ── EMA lines ──
    const emaLine = (ys: number[], color: string, name: string) => {
      g.strokeStyle = color;
      g.lineWidth = S.emaWidth;
      g.beginPath();
      let pen = false;
      for (let i = i0; i <= li; i++) {
        const y = ys[i];
        if (!Number.isFinite(y)) {
          pen = false;
          continue;
        }
        const x = i === li ? Math.min(endX, xOf(i)) : xOf(i);
        if (pen) g.lineTo(x, tr.pToY(y));
        else g.moveTo(x, tr.pToY(y));
        pen = true;
      }
      g.stroke();
      tag(name, ys[li], color);
    };
    const emas = cache;
    if (emas && S.ema1On) emaLine(emas.ema1, S.ema1Color, `EMA ${Math.floor(S.ema1Len)}`);
    if (emas && S.ema2On) emaLine(emas.ema2, S.ema2Color, `EMA ${Math.floor(S.ema2Len)}`);

    // ── Session profile levels: horizontal from the session start to the live bar ──
    const level = (s: VpSession, price: number, color: string, style: VpLineStyle, width: number) => {
      const x0 = Math.max(-2, xOf(s.i0) - half);
      if (x0 >= endX) return;
      const y = Math.round(tr.pToY(price)) + 0.5;
      if (y < top - 2 || y > bottom + 2) return;
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(DASH[style]);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(endX, y);
      g.stroke();
      g.setLineDash([]);
    };
    const prev = r.previous;
    if (S.showPrevious && prev?.levels) {
      const L = prev.levels;
      const w = Math.max(1, S.levelWidth - 0.5);
      level(prev, L.vah, S.prevVaColor, S.prevStyle, w);
      level(prev, L.val, S.prevVaColor, S.prevStyle, w);
      level(prev, L.poc, S.prevPocColor, S.prevStyle, w);
      tag('pVAH', L.vah, S.prevVaColor);
      tag('pVAL', L.val, S.prevVaColor);
      tag('pPOC', L.poc, S.prevPocColor);
    }
    const cur = r.current;
    if (S.showCurrent && cur?.levels) {
      const L = cur.levels;
      level(cur, L.vah, S.vaColor, S.curStyle, S.levelWidth);
      level(cur, L.val, S.vaColor, S.curStyle, S.levelWidth);
      level(cur, L.poc, S.pocColor, S.curStyle, S.levelWidth);
      tag('VAH', L.vah, S.vaColor);
      tag('VAL', L.val, S.vaColor);
      tag('POC', L.poc, S.pocColor);
    }

    // ── 1:1 RR boxes: target zone (green) and stop zone (red) from the entry bar to the bar that decided it ──
    if (S.rrOn) {
      g.font = LABEL_FONT;
      for (const b of boxes) {
        if (dirFlipped('vwap-profile')) break;
        const x0 = xOf(b.i) + half;
        const x1 = Math.max(x0 + 6 * half, b.outcome === 'open' ? endX : xOf(b.end) + half);
        if (x1 < 0 || x0 > right) continue;
        const yE = tr.pToY(b.entry);
        const yT = tr.pToY(b.target);
        const yS = tr.pToY(b.stop);
        const open = b.outcome === 'open';
        const a = open ? 0.2 : 0.1;
        g.fillStyle = rgba(S.rrWinColor, b.outcome === 'win' ? 0.2 : a);
        g.fillRect(x0, Math.min(yE, yT), x1 - x0, Math.abs(yT - yE));
        g.fillStyle = rgba(S.rrLossColor, b.outcome === 'loss' ? 0.2 : a);
        g.fillRect(x0, Math.min(yE, yS), x1 - x0, Math.abs(yS - yE));
        g.lineWidth = 1;
        g.strokeStyle = rgba(S.rrWinColor, open ? 0.9 : 0.5);
        g.strokeRect(x0 + 0.5, Math.min(yE, yT) + 0.5, x1 - x0 - 1, Math.abs(yT - yE));
        g.strokeStyle = rgba(S.rrLossColor, open ? 0.9 : 0.5);
        g.strokeRect(x0 + 0.5, Math.min(yE, yS) + 0.5, x1 - x0 - 1, Math.abs(yS - yE));
        g.strokeStyle = open ? 'rgba(230,234,242,.9)' : 'rgba(230,234,242,.45)';
        g.beginPath();
        g.moveTo(x0, Math.round(yE) + 0.5);
        g.lineTo(x1, Math.round(yE) + 0.5);
        g.stroke();
        // Tag on the target side of the box.
        const res = b.outcome === 'win' ? ' ✓' : b.outcome === 'loss' ? ' ✕' : '';
        const txt = `${b.dir === 1 ? '▲ Long' : '▼ Short'} ${rrText()} · ${b.levels.join('+')}${b.targetLevel ? ` → ${b.targetLevel}` : ''}${res}`;
        const w = g.measureText(txt).width + 8;
        const ty = b.dir === 1 ? Math.min(yE, yT) - 14 : Math.max(yE, yT) + 2;
        g.fillStyle = LABEL_BG;
        g.beginPath();
        g.roundRect?.(x0, ty, w, 12, 3);
        g.fill();
        g.fillStyle = b.outcome === 'loss' ? S.rrLossColor : S.rrWinColor;
        g.textBaseline = 'middle';
        g.fillText(txt, x0 + 4, ty + 6.5);
        tr.labels?.reserve({ x: x0, y: ty, w, h: 12 });
        if (open) {
          tag('TP', b.target, S.rrWinColor);
          tag('Entry', b.entry, '#e6eaf2');
          tag('SL', b.stop, S.rrLossColor);
        }
      }
      const check = cache?.check;
      if (S.rr.mode === 'limit' && check && !boxes.some((b) => b.outcome === 'open')) {
        for (const sc of check) {
          const pl = sc.plan;
          if (!sc.ok || !pl) continue;
          const x0 = Math.max(0, xOf(li) - 8 * half);
          const x1 = endX;
          if (x1 - x0 < 4) continue;
          const yE = tr.pToY(pl.entry);
          const yT = tr.pToY(pl.target);
          const yS = tr.pToY(pl.stop);
          g.setLineDash([4, 3]);
          g.fillStyle = rgba(S.rrWinColor, 0.08);
          g.fillRect(x0, Math.min(yE, yT), x1 - x0, Math.abs(yT - yE));
          g.fillStyle = rgba(S.rrLossColor, 0.08);
          g.fillRect(x0, Math.min(yE, yS), x1 - x0, Math.abs(yS - yE));
          g.strokeStyle = rgba(S.rrWinColor, 0.8);
          g.strokeRect(x0 + 0.5, Math.min(yE, yT) + 0.5, x1 - x0 - 1, Math.abs(yT - yE));
          g.strokeStyle = rgba(S.rrLossColor, 0.8);
          g.strokeRect(x0 + 0.5, Math.min(yE, yS) + 0.5, x1 - x0 - 1, Math.abs(yS - yE));
          g.setLineDash([]);
          tag(sc.dir === 1 ? 'Buy limit' : 'Sell limit', pl.entry, '#e6eaf2');
          tag(`TP ${pl.targetLevel}`, pl.target, S.rrWinColor);
          tag('SL', pl.stop, S.rrLossColor);
        }
      }
    }
    g.restore();

    // ── End-of-line labels: stacked so none overlap, leader tick to the true price when nudged ──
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
    // Right after the line end; pulled left when the live bar sits at the plot's right edge.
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

  /** "✓ Wick into the level — low 19801 vs VAL 19802" lines of one side. */
  const ruleLines = (sc: RrSideCheck) => sc.rules.map((r) => `${r.pass ? '✓' : '✕'} ${r.label} — ${r.detail}`);
  const sideHead = (sc: RrSideCheck) => {
    const side = sc.dir === 1 ? '▲ LONG' : '▼ SHORT';
    if (sc.plan && !Number.isFinite(sc.plan.target)) return `${side} · ${sc.dir === 1 ? 'buy' : 'sell'} limit at ${sc.plan.level} · no level ${sc.dir === 1 ? 'above' : 'below'} to target`;
    if (sc.plan) {
      const d = Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
      const pl = sc.plan;
      return `${side} · ${sc.dir === 1 ? 'buy' : 'sell'} limit ${pl.entry.toFixed(d)} at ${pl.level} → TP ${pl.target.toFixed(d)} (${pl.targetLevel}) · SL ${pl.stop.toFixed(d)}${sc.ok ? ' — A+' : ''}`;
    }
    return `${side}${sc.level ? ` at ${sc.level}` : ''}${sc.ok ? ' — A+ setup' : ''}`;
  };
  const rulesHead = (check: [RrSideCheck, RrSideCheck]) => {
    const ready = check.filter((c) => c.ok).map((c) => (c.dir === 1 ? 'LONG' : 'SHORT'));
    return `VWAP + VP · ${rrText()} RR · ${ready.length ? `${ready.join(' + ')} READY` : 'waiting for an A+ setup'}`;
  };

  /** Rules checker (top right, stacked with the other indicators' checklists) + the shared performance panel. */
  const drawRules = (g: CanvasRenderingContext2D, tr: ChartTransform, check: [RrSideCheck, RrSideCheck] | undefined) => {
    if (!S.rrOn) return;
    const boxes = cache?.boxes ?? [];
    if (S.showChecklist && check) {
      const sides = check.filter((c) => (c.dir === 1 ? S.rr.longs : S.rr.shorts));
      const head = rulesHead(check);
      const lines: Array<{ t: string; ok?: boolean; head?: boolean; dir?: 1 | -1 }> = [];
      for (const sc of sides) {
        lines.push({ t: sideHead(sc), head: true, dir: sc.dir, ok: sc.ok });
        for (const r of sc.rules) lines.push({ t: `${r.pass ? '✓' : '✕'} ${r.label} — ${r.detail}`, ok: r.pass });
      }
      if (!sides.length) lines.push({ t: 'Longs and shorts are both switched off', ok: false });
      publishRules(
        'VWAP + VP',
        head,
        sides.flatMap((sc) => [`${sc.dir === 1 ? 'LONG' : 'SHORT'}${sc.level ? ` at ${sc.level}` : ''}`, ...ruleLines(sc)]),
      );
      g.save();
      g.font = '11px Inter, system-ui, sans-serif';
      const w = Math.min(460, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      const top = tr.priceTop ?? 0;
      const { x, y } = panelPos('vwapProfileMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, top, h), w, h);
      g.fillStyle = 'rgba(19,23,34,.86)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.font = '600 11px Inter, system-ui, sans-serif';
      g.fillStyle = check.some((c) => c.ok) ? (check[0].ok ? S.rrWinColor : S.rrLossColor) : '#b0bec5';
      g.fillText(head, x + 8, y + 16, w - 14);
      lines.forEach((l, k) => {
        g.font = l.head ? '600 11px Inter, system-ui, sans-serif' : '11px Inter, system-ui, sans-serif';
        g.fillStyle = l.head ? (l.dir === 1 ? S.rrWinColor : S.rrLossColor) : l.ok ? '#d1d4dc' : '#8a93a6';
        g.fillText(l.t, x + 8, y + 30 + k * 14, w - 14);
      });
      tr.labels?.reserve({ x, y, w, h });
      g.restore();
    }
    const closed = boxes.filter((b) => b.outcome !== 'open');
    const open = boxes.find((b) => b.outcome === 'open');
    const extra: Array<[string, string]> = [['SESSIONS', String(S.rrSessions)]];
    if (open) extra.push(['OPEN', `${open.dir === 1 ? 'Long' : 'Short'} · ${open.levels.join('+')}`]);
    drawPerfPanel(g, tr, 'vwap-profile', `VWAP + VP ${rrText()}`, perfStats(closed.map((b) => ({ dir: b.dir, r: b.outcome === 'win' ? S.rr.rr : -1 }))), {
      dir: { bars: app.fp?.bars, t: cache?.bars ?? [], trades: () => boxes.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.outcome === 'open' ? undefined : x.end)) },
      visible: () => S.on && S.rrOn,
      empty: `No closed A+ box in the last ${S.rrSessions} sessions`,
      extra,
    });
  };

  // ── Settings window ──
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
    const p = S.p;
    const num = (k: keyof VwapProfileParams, label: string, step = 'any', min = '0') =>
      `<label class="vpw-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-vpw="p.${k}" value="${p[k]}"></label>`;
    const chk = (k: keyof VwapProfileUi, label: string) => `<label><input type="checkbox" data-vpw="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const col = (k: keyof VwapProfileUi, label: string) => `<label>${esc(label)} <input type="color" data-vpw="${k}" value="${esc(String(S[k]))}"></label>`;
    const sty = (k: 'vwapStyle' | 'bandStyle' | 'curStyle' | 'prevStyle', label: string) =>
      `<label class="vpw-row"><span>${esc(label)}</span><select data-vpw="${k}">${(['solid', 'dashed', 'dotted'] as const).map((s) => `<option value="${s}" ${S[k] === s ? 'selected' : ''}>${s[0].toUpperCase() + s.slice(1)}</option>`).join('')}</select></label>`;
    const rnum = (k: keyof VpRrParams, label: string, step: string, min: string) =>
      `<label class="vpw-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-vpw="rr.${k}" value="${S.rr[k]}"></label>`;
    const rchk = (k: keyof VpRrParams, label: string) => `<label><input type="checkbox" data-vpw="rr.${k}" ${S.rr[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const rowSize = c?.rowSize ?? app.grid?.rowSize;
    const fmt = (x: number) => (rowSize ? x.toFixed(Math.max(0, Math.min(8, -Math.floor(Math.log10(rowSize))))) : String(x));
    const row = (name: string, s: VpSession | undefined) => {
      const L = s?.levels;
      if (!s || !L) return `<tr><td>${name}</td><td colspan="4" class="vpw-muted">no data</td></tr>`;
      return `<tr><td>${name}${s.partial ? ' <span class="vpw-muted" title="The loaded history starts inside this session">(partial)</span>' : ''}</td><td>${esc(s.id)}</td><td class="vpw-va">${fmt(L.vah)}</td><td class="vpw-poc">${fmt(L.poc)}</td><td class="vpw-va">${fmt(L.val)}</td></tr>`;
    };
    const li = c ? c.bars.length - 1 : -1;
    const vw = c && c.r.current ? c.r.vwap[c.r.current.i1] : NaN;
    const sd = c && c.r.current ? c.r.sd[c.r.current.i1] : NaN;
    const html = `<div class="vpw-win">
<div class="vpw-row"><label><input type="checkbox" data-vpw="on" ${S.on ? 'checked' : ''}> Show on the chart</label><button type="button" data-open-scan="vwap-profile-scan">🔎 Open the VWAP + VP scanner (many assets)</button></div>
<div class="vpw-note">Session VWAP with one ±σ band, plus the value area of the current session (VAH / VAL blue, POC red) and the previous session (pVAH / pVAL / pPOC, dashed). Every line runs to the live bar with its label at the end.</div>
<div class="vpw-h">SESSION</div>
<label class="vpw-row"><span>Session</span><select data-vpw="session">${VP_SESSION_MODES.map((m) => `<option value="${m.id}" ${S.session === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
${
  S.session === 'custom'
    ? `<label class="vpw-row"><span>Time zone (IANA)</span><input type="text" data-vpw="customTz" value="${esc(S.customTz)}"></label>
<label class="vpw-row"><span>Start (HH:MM)</span><input type="text" data-vpw="customStart" value="${esc(S.customStart)}"></label>
<label class="vpw-row"><span>Length (hours, 24 = full day)</span><input type="number" step="0.5" min="0.5" max="24" data-vpw="customHours" value="${S.customHours}"></label>`
    : S.session === 'feed'
      ? `<div class="vpw-note">Feed session: ${esc(app.cfg.strategy.tz)} from ${esc(app.cfg.strategy.sessionStart)}.</div>`
      : ''
}
<div class="vpw-h">CALCULATION</div>
${num('mult', 'Deviation multiplier (σ)', '0.1', '0')}${num('valueAreaPct', 'Value area (%)', '1', '1')}${num('rowsPerBin', `Profile row size (× ${rowSize ?? 'feed row'})`, '1', '1')}
<div class="vpw-h">DISPLAY</div>
<div class="vpw-row vpw-chips">${chk('showVwap', 'VWAP')}${chk('showBands', '±σ band')}${chk('bandFill', 'Band fill')}${chk('showCurrent', 'Current session')}${chk('showPrevious', 'Previous session')}${chk('showLabels', 'Labels')}${chk('labelPrices', 'Prices in labels')}</div>
<div class="vpw-grid2"><div class="vpw-row">${chk('ema1On', 'EMA')}<input type="number" step="1" min="1" max="500" data-vpw="ema1Len" value="${S.ema1Len}">${col('ema1Color', '')}</div><div class="vpw-row">${chk('ema2On', 'EMA')}<input type="number" step="1" min="1" max="500" data-vpw="ema2Len" value="${S.ema2Len}">${col('ema2Color', '')}</div>
<label class="vpw-row"><span>EMA width</span><input type="number" step="0.5" min="0.5" max="6" data-vpw="emaWidth" value="${S.emaWidth}"></label></div>
<div class="vpw-row vpw-chips">${col('vwapColor', 'VWAP')}${col('bandColor', 'Band')}${col('vaColor', 'VAH / VAL')}${col('pocColor', 'POC')}${col('prevVaColor', 'pVAH / pVAL')}${col('prevPocColor', 'pPOC')}</div>
<div class="vpw-grid2">${sty('vwapStyle', 'VWAP line')}${sty('bandStyle', 'Band lines')}${sty('curStyle', 'Current levels')}${sty('prevStyle', 'Previous levels')}
<label class="vpw-row"><span>VWAP width</span><input type="number" step="0.5" min="0.5" max="6" data-vpw="vwapWidth" value="${S.vwapWidth}"></label>
<label class="vpw-row"><span>Level width</span><input type="number" step="0.5" min="0.5" max="6" data-vpw="levelWidth" value="${S.levelWidth}"></label></div>
<div class="vpw-h">${esc(rrText())} RR BOX — BEST SETUPS ONLY</div>
<div class="vpw-row vpw-chips">${chk('rrOn', 'Show RR box')}${rchk('longs', 'Longs')}${rchk('shorts', 'Shorts')}${chk('rrAlerts', 'Alerts')}${rchk('requireRoom', 'Clear path to target')}${chk('showChecklist', 'Rules checker')}</div>
<label class="vpw-row"><span>Boxes &amp; performance over (sessions)</span><input type="number" step="1" min="1" max="200" data-vpw="rrSessions" value="${S.rrSessions}"></label>
${perfPanelSettingsHtml('vwap-profile')}
<label class="vpw-row"><span>Entry</span><select data-vpw="rr.mode">${VP_RR_MODES.map((m) => `<option value="${m.id}" ${S.rr.mode === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>
${
  S.rr.mode === 'limit'
    ? `<div class="vpw-note">Price has been on the far side of a level and comes back to it: a limit order rests AT the level (POC, VAL, PD VAL, VWAP…). Target = the next level in the trade's direction, ${S.rr.targetFrontRows} row(s) in front of it; stop = the same distance on the other side (${esc(rrText())}). The order to rest now is drawn dashed at the live bar. One box at a time.</div>
<div class="vpw-grid2">${rnum('targetFrontRows', 'Target in front of next level (rows)', '1', '0')}${rnum('minRewardRows', 'Min distance to target (rows)', '1', '0')}${rnum('minRiskAtr', 'Min stop (× ATR 14, 0 = off)', '0.25', '0')}</div>`
    : ''
}
<div class="vpw-note"${S.rr.mode === 'limit' ? ' style="display:none"' : ''}>Drawn when a closed candle trades into ${S.rr.minConfluence}+ independent levels stacked together (session value area, previous session, VWAP, σ band — each counts once) and closes back away from them in its own direction, with the stop no wider than the max. Entry = that close, stop = beyond the wick, target = ${esc(rrText())}. One box at a time.</div>
<div class="vpw-grid2">${rnum('rr', 'Reward : risk (1 = 1:1)', '0.25', '0.25')}${rnum('minConfluence', 'Independent levels stacked', '1', '1')}${rnum('maxRiskSd', 'Max stop (× σ, 0 = no limit)', '0.25', '0')}${rnum('tolRows', 'Stack / touch tolerance (rows)', '1', '0')}${rnum('stopRows', 'Stop beyond wick (rows)', '1', '0')}${rnum('minSessionBars', 'Session bars before VA counts', '1', '1')}</div>
<div class="vpw-row vpw-chips">${rchk('useVa', 'VAH / VAL / POC')}${rchk('usePrev', 'pVAH / pVAL / pPOC')}${rchk('useVwap', 'VWAP')}${rchk('useBands', '±σ')}${col('rrWinColor', 'Target')}${col('rrLossColor', 'Stop')}</div>
${
  c
    ? `<div class="vpw-h">NOW · ${c.bars.length} bars${c.r.live ? '' : ' · session closed'}</div>
<div class="vpw-grid"><span>VWAP</span><b>${Number.isFinite(vw) ? fmt(vw) : '–'}</b><span>σ</span><b>${Number.isFinite(sd) ? fmt(sd) : '–'}</b><span>Last</span><b>${li >= 0 ? fmt(c.bars[li].close) : '–'}</b></div>
<table class="vpw-t"><tr><th>Session</th><th>Date</th><th>VAH</th><th>POC</th><th>VAL</th></tr>${row('Current', c.r.current)}${row('Previous', c.r.previous)}</table>${rulesHtml(c.check)}${rrTable(c.boxes, fmt)}`
    : `<div class="vpw-note">${S.on ? 'Connect a chart to compute the levels.' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="vpw-note">Profile from footprint volume-at-price where the feed has it, otherwise each bar's volume spread over its high–low. Value area: CBOT method from the POC. σ = volume-weighted standard deviation of hlc3 around the session VWAP. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const rrTable = (boxes: RrBox[], fmt: (x: number) => string) => {
    if (!S.rrOn) return '';
    const res = (b: RrBox) => (b.outcome === 'open' ? 'Open' : b.outcome === 'win' ? `+${Number(S.rr.rr.toFixed(2))}R` : '−1R');
    const rows = boxes
      .slice()
      .reverse()
      .map(
        (b) =>
          `<tr><td class="${b.dir === 1 ? 'vpw-up' : 'vpw-dn'}">${b.dir === 1 ? 'Long' : 'Short'}</td><td>${esc(b.levels.join(' + '))}</td><td>${fmt(b.entry)}</td><td>${fmt(b.stop)}</td><td>${fmt(b.target)}</td><td class="${b.outcome === 'win' ? 'vpw-up' : b.outcome === 'loss' ? 'vpw-dn' : ''}">${res(b)}</td></tr>`,
      )
      .join('');
    const st = rrStats(boxes, S.rr.rr);
    const fR = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${Number(x.toFixed(2))}R` : '–');
    const side = (g: { wins: number; losses: number; netR: number }) => (g.wins + g.losses ? `${g.wins}W / ${g.losses}L · ${fR(g.netR)}` : '–');
    // Equity curve of the cumulative R (inline SVG).
    const eq = [0, ...st.equity];
    const lo = Math.min(...eq);
    const hi = Math.max(...eq);
    const W = 300;
    const Hh = 46;
    const yOf = (v: number) => (Hh - 3 - ((v - lo) / (hi - lo || 1)) * (Hh - 6)).toFixed(1);
    const pts = eq.map((v, k) => `${((k / Math.max(1, eq.length - 1)) * W).toFixed(1)},${yOf(v)}`).join(' ');
    const curve = st.equity.length
      ? `<svg class="vpw-eq" viewBox="0 0 ${W} ${Hh}" preserveAspectRatio="none"><line x1="0" x2="${W}" y1="${yOf(0)}" y2="${yOf(0)}" class="vpw-eq0"/><polyline points="${pts}" class="${st.netR >= 0 ? 'vpw-equp' : 'vpw-eqdn'}"/></svg>`
      : '';
    const combos = st.byLevels
      .slice(0, 6)
      .map((g) => `<tr><td>${esc(g.key)}</td><td>${g.wins}W / ${g.losses}L</td><td class="${g.netR >= 0 ? 'vpw-up' : 'vpw-dn'}">${fR(g.netR)}</td></tr>`)
      .join('');
    const perf =
      st.wins + st.losses
        ? `<div class="vpw-grid"><span>Win rate</span><b>${(st.winRate * 100).toFixed(0)}%</b><span>Net</span><b class="${st.netR >= 0 ? 'vpw-up' : 'vpw-dn'}">${fR(st.netR)}</b><span>Profit factor</span><b>${st.profitFactor === Infinity ? '∞' : st.profitFactor.toFixed(2)}</b>
<span>Avg / trade</span><b>${fR(st.avgR)}</b><span>Max drawdown</span><b>${fR(-st.maxDrawdownR)}</b><span>Streaks</span><b>${st.longestWinStreak}W · ${st.longestLossStreak}L</b>
<span>Longs</span><b>${side(st.bySide.long)}</b><span>Shorts</span><b>${side(st.bySide.short)}</b></div>${curve}
<table class="vpw-t"><tr><th>Levels stacked</th><th>Result</th><th>Net</th></tr>${combos}</table>`
        : '<div class="vpw-note">No closed box yet: the statistics fill in as setups hit their stop or target.</div>';
    return `<div class="vpw-h">PERFORMANCE · last ${S.rrSessions} sessions · ${st.wins}W / ${st.losses}L${st.open ? ` · ${st.open} open` : ''}</div>
${perf}
<div class="vpw-h">RR BOXES · newest first</div>
${boxes.length ? `<table class="vpw-t"><tr><th>Side</th><th>Levels</th><th>Entry</th><th>Stop</th><th>Target</th><th>Result</th></tr>${rows}</table>` : `<div class="vpw-note">No A+ setup yet in the last ${S.rrSessions} sessions.</div>`}`;
  };
  const rulesHtml = (check: [RrSideCheck, RrSideCheck] | undefined) => {
    if (!S.rrOn || !check) return '';
    const col = (sc: RrSideCheck) =>
      `<div class="vpw-rules"><div class="${sc.dir === 1 ? 'vpw-up' : 'vpw-dn'}"><b>${esc(sideHead(sc).replace(/ — A\+( setup)?$/, ''))}</b>${sc.ok ? ' <span class="vpw-ready">A+ READY</span>' : ''}</div>${sc.rules
        .map((r) => `<div class="${r.pass ? 'vpw-pass' : 'vpw-fail'}">${r.pass ? '✓' : '✕'} ${esc(r.label)} <span class="vpw-muted">${esc(r.detail)}</span></div>`)
        .join('')}</div>`;
    return `<div class="vpw-h">RULES CHECK · latest closed candle</div><div class="vpw-grid2">${col(check[0])}${col(check[1])}</div>`;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.vpw;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof VwapProfileParams;
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0) return;
      if (pk === 'valueAreaPct' && (v < 1 || v > 100)) return;
      if (pk === 'rowsPerBin' && v < 1) return;
      S.p[pk] = pk === 'rowsPerBin' ? Math.floor(v) : v;
    } else if (k.startsWith('rr.')) {
      const rk = k.slice(3) as keyof VpRrParams;
      const RR = S.rr as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') RR[rk] = el.checked;
      else if (rk === 'mode') RR[rk] = el.value === 'rejection' ? 'rejection' : 'limit';
      else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        if ((rk === 'rr' && v <= 0) || ((rk === 'minConfluence' || rk === 'minSessionBars') && v < 1)) return;
        RR[rk] = rk === 'rr' || rk === 'maxRiskSd' || rk === 'minRiskAtr' ? v : Math.floor(v);
      }
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else if (el instanceof HTMLInputElement && el.type === 'number') {
      const v = Number(el.value);
      if (!(Number.isFinite(v) && v > 0)) return;
      R[k] = k === 'rrSessions' ? Math.max(1, Math.min(200, Math.floor(v))) : k === 'ema1Len' || k === 'ema2Len' ? Math.max(1, Math.min(500, Math.floor(v))) : v;
    } else R[k] = el.value;
    save();
    cache = undefined;
    rrCache = undefined;
    btn?.classList.toggle('vpw-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('vpw-style')) {
    const stl = document.createElement('style');
    stl.id = 'vpw-style';
    stl.textContent = `.vpw-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:560px}
.vpw-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.vpw-row input[type=number]{width:90px}
.vpw-row input[type=text]{width:150px}
.vpw-row select{min-width:150px}
.vpw-chips{justify-content:flex-start;gap:4px 12px}
.vpw-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.vpw-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.vpw-grid2 select{min-width:90px}
.vpw-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.vpw-note,.vpw-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.vpw-grid{display:grid;grid-template-columns:repeat(6,auto);gap:2px 8px;justify-content:start}
.vpw-grid span{color:var(--muted,#8a93a6)}
.vpw-t{border-collapse:collapse;width:100%;font-size:11px}
.vpw-t th,.vpw-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.vpw-t th:first-child,.vpw-t td:first-child{text-align:left}
.vpw-va{color:#5b8def}.vpw-poc{color:#f0616d}.vpw-up{color:#26a69a}.vpw-dn{color:#ef5350}
.vpw-rules{display:flex;flex-direction:column;gap:2px;font-size:11px}
.vpw-pass{color:#d1d4dc}.vpw-fail{color:#8a93a6}
.vpw-ready{background:#089981;color:#fff;border-radius:3px;padding:0 4px;font-size:10px;font-weight:700}
.vpw-eq{width:100%;height:46px;margin:4px 0;background:rgba(255,255,255,.02);border-radius:4px}
.vpw-eq polyline{fill:none;stroke-width:1.5;vector-effect:non-scaling-stroke}
.vpw-equp{stroke:#26a69a}.vpw-eqdn{stroke:#ef5350}.vpw-eq0{stroke:rgba(255,255,255,.15);stroke-dasharray:3 3;vector-effect:non-scaling-stroke}
.vpw-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'vwap-profile',
        title: 'VWAP + Session Profile — VWAP ±σ · VAH / VAL / POC · previous session',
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
  const open = () =>
    document.dispatchEvent(
      new CustomEvent('trademax:mini-open', {
        detail: { key: 'vwap-profile' },
      }),
    );

  // ── Ribbon: Indicators & Strategies → VWAP + VP (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="vwapProfileBtn" title="Session VWAP ±1σ with current and previous VAH/VAL/POC. Right-click: settings."><span>〽️</span>VWAP + VP</button></div>' +
      '<div class="rcap">VWAP + VP</div>';
    pane.append(group);
    btn = group.querySelector('#vwapProfileBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('vpw-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('vpw-on', S.on);
  }
  registerPerfPanel('vwap-profile', { label: 'VWAP + VP', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('vwap-profile', {
    label: 'VWAP + Session Profile',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('vpw-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadVwapProfileUi());
    cache = undefined;
    btn?.classList.toggle('vpw-on', S.on);
    app.dirty = true;
    render();
  });
}
