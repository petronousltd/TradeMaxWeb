/**
 * Drift VWAP Pullback on the chart: Indicators & Strategies → 🧭 Drift VWAP. Engine: src/indicators/driftVwap.ts.
 *
 * The 15-minute VWAP anchored at the 09:30 New York open (coloured by the drift: green = price above a rising VWAP
 * with ≥ 0.1 % up over the past hour, red = the mirror), × marks at the 15m closes where the drift is on, the
 * no-trade first hour, each trade (signal candle, market entry at the next open, fixed stop / target, exit), a rules
 * checker, the performance panel and — in the settings window — the prop-firm challenge simulation (claimed vs
 * measured). Alerts: "Drift VWAP · SYM · BUY @ … · SL … · TP …" when the pullback candle closes (market order at the
 * next open). Signals only, no orders.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { DV_DEFAULTS, DV_NQ_POINTS, DV_PROP_DEFAULTS, dvPropSim, dvYardstick, runDriftVwap, type DvBar, type DvParams, type DvPropOpts, type DvPropResult, type DvResult, type DvTrade, type DvUnit, type DvYardstick } from '../indicators/driftVwap';
import { perfStats } from '../indicators/perfStats';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';
import { panelPos } from './panelDrag';

const KEY = 'trademax.driftVwap.v1';
export interface DriftVwapUi {
  on: boolean;
  p: DvParams;
  prop: DvPropOpts;
  /** Trades per window of the Monte Carlo drawdown yardstick. */
  ddTrades: number;
  showVwap: boolean;
  showCrosses: boolean;
  showWindow: boolean;
  showChecklist: boolean;
  alerts: boolean;
  upColor: string;
  dnColor: string;
  flatColor: string;
}
const DEF: DriftVwapUi = {
  on: false,
  p: { ...DV_DEFAULTS },
  prop: { ...DV_PROP_DEFAULTS },
  ddTrades: 10,
  showVwap: true,
  showCrosses: true,
  showWindow: true,
  showChecklist: true,
  alerts: true,
  upColor: '#26a69a',
  dnColor: '#ef5350',
  flatColor: '#f5a623',
};
/** What the video claims (shown next to the measured results). */
export const DV_CLAIM = {
  win: '64 %',
  pass1: '49.8 %',
  pass2: '74.8 %',
  pass3: '87.3 %',
  pass4: '93.6 %',
  days: '3.4',
  avgWin: '$866',
  avgLoss: '$1 300',
  text: '64 % win · avg win $866 / loss $1 300 (1 NQ) · pass 49.8 % in one challenge, 74.8 % / 87.3 % / 93.6 % within 2 / 3 / 4 · 3.4 days to pass · 20 000 simulations',
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const fmtMin = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const hhmm = (s: string): number | undefined => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return undefined;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 1440 ? v : undefined;
};
const STATUS_TXT: Record<DvTrade['status'], string> = { pending: 'market order at the next open', open: 'in trade', win: 'TP', loss: 'SL', flat: 'flat 15:55' };
const UNITS: Array<[DvUnit, string]> = [
  ['pct', '% of the entry price'],
  ['points', 'Points (price units)'],
  ['atr', '× ATR(14) of the chart'],
];

export function loadDriftVwapUi(): DriftVwapUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DriftVwapUi>;
    const p = { ...DV_DEFAULTS, ...(raw.p ?? {}) } as DvParams;
    if (!UNITS.some(([u]) => u === p.unit)) p.unit = DV_DEFAULTS.unit;
    return { ...DEF, ...raw, p, prop: { ...DV_PROP_DEFAULTS, ...(raw.prop ?? {}) } };
  } catch {
    return { ...DEF, p: { ...DV_DEFAULTS }, prop: { ...DV_PROP_DEFAULTS } };
  }
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountDriftVwap(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: DriftVwapUi = loadDriftVwapUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  const toDv = (b: FootprintBar): DvBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });

  // ── Engine: rerun when a bar closes ──
  let cache: { key: string; bars: FootprintBar[]; res: DvResult; closed: number; prop?: DvPropResult; propKey?: string; dd?: DvYardstick; ddKey?: string } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 30) return undefined;
    const closed = all.length - 1;
    const key = `${JSON.stringify(S.p)}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${all[closed - 1].start}|${all[closed - 1].close}|${all[closed - 1].volume}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const res = runDriftVwap(all.slice(0, closed).map(toDv), S.p);
    cache = { key, bars: all, res, closed };
    fireAlerts(res.trades, all, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  /** The prop simulation (only for the open settings window; cached per result + settings). */
  const propOf = (c: NonNullable<typeof cache>) => {
    const k = `${c.key}|${JSON.stringify(S.prop)}`;
    if (c.propKey !== k) {
      c.prop = dvPropSim(c.res.trades, c.res.days, S.prop);
      c.propKey = k;
    }
    return c.prop;
  };
  /** The Monte Carlo drawdown yardstick (cached like the prop simulation). */
  const ddOf = (c: NonNullable<typeof cache>) => {
    const k = `${c.key}|${JSON.stringify(S.prop)}|${S.ddTrades}`;
    if (c.ddKey !== k) {
      c.dd = dvYardstick(c.res.trades, { ...S.prop, n: S.ddTrades });
      c.ddKey = k;
    }
    return c.dd;
  };
  /** A pullback signal on the bar that just closed (live only); the first run only records. */
  const fireAlerts = (trades: DvTrade[], bars: FootprintBar[], closed: number) => {
    const first = !alerted;
    alerted ??= new Set();
    const sym = app.feed?.symbol ?? '';
    for (const t of trades) {
      const k = `${bars[t.iSignal].start}|${t.dir}`;
      if (alerted.has(k)) continue;
      alerted.add(k);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || t.iSignal < closed - 2) continue;
      const d = t.drift;
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: signalLine('Drift VWAP', sym, t.dir, t.entry, t.stop, t.target, `market at the next open · ${t.dir === 1 ? 'up' : 'down'} drift (VWAP ${d.vwap.toFixed(decimals())}, 1h ${d.chg >= 0 ? '+' : ''}${d.chg.toFixed(2)}%) · first ${t.dir === 1 ? 'red' : 'green'} candle`),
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
    const closedTrades = c.res.trades.filter((t) => t.status !== 'open' && t.status !== 'pending');
    drawPerfPanel(g, tr, 'drift-vwap', 'DRIFT VWAP', perfStats(closedTrades.map((t) => ({ dir: t.dir, r: t.r, win: t.pnl > 0 }))), {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.trades.map((x) => dirTrade(x.dir, x.iEntry, x.entry, x.stop, x.target, x.iExit, x.status === 'flat')) },
      visible: () => S.on,
      empty: 'No closed Drift VWAP trade on this history',
      extra: [['CLAIMED', `${DV_CLAIM.win} win`]],
    });
  };

  const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  const nyMin = (t: number) => {
    const p = nyFmt.formatToParts(new Date(t));
    return (Number(p.find((x) => x.type === 'hour')?.value ?? 0) % 24) * 60 + Number(p.find((x) => x.type === 'minute')?.value ?? 0);
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, res } = c;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = bars.length - 1;
    const lc = res.vwap.length - 1;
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
    const colOf = (dir: number) => (dir === 1 ? S.upColor : dir === -1 ? S.dnColor : S.flatColor);
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    const i0 = Math.max(0, Math.min(lc, Math.floor(tr.first) - 1));
    const i1 = Math.max(i0, Math.min(lc, Math.ceil(tr.last) + 1));

    // ── First hour (no trades) and after the last entry: shaded ──
    if (S.showWindow && i1 - i0 < 5000) {
      g.fillStyle = 'rgba(120,144,156,0.07)';
      const P = S.p;
      let start = -1;
      for (let i = i0; i <= i1 + 1; i++) {
        let on = false;
        if (i <= i1 && Number.isFinite(res.vwap[i])) {
          const m = nyMin(bars[i].start);
          on = m < P.openMin + P.noTradeMin || m + res.barMs / 60_000 > P.lastEntryMin;
        }
        if (on && start < 0) start = i;
        if (!on && start >= 0) {
          const x0 = xOf(start) - half;
          g.fillRect(x0, top, xOf(i - 1) + half - x0, bottom - top);
          start = -1;
        }
      }
    }

    // ── The 15m VWAP (stepped, coloured by the drift known at each bar) ──
    if (S.showVwap) {
      let si = 0;
      const states = res.states;
      const dirAt = (t: number) => {
        while (si + 1 < states.length && states[si + 1].t <= t) si++;
        return states[si] && states[si].t <= t ? states[si].dir : 0;
      };
      g.lineWidth = 2;
      let prev: { x: number; y: number } | undefined;
      for (let i = i0; i <= i1; i++) {
        const v = res.vwap[i];
        if (!Number.isFinite(v)) {
          prev = undefined;
          continue;
        }
        const x = xOf(i);
        const y = tr.pToY(v);
        g.strokeStyle = colOf(dirAt(bars[i].start + res.barMs));
        g.beginPath();
        if (prev) {
          g.moveTo(prev.x, prev.y);
          g.lineTo(x - half, prev.y);
          g.lineTo(x - half, y);
        } else g.moveTo(x - half, y);
        g.lineTo(x + half, y);
        g.stroke();
        prev = { x: x + half, y };
      }
      const v = res.vwap[lc];
      if (Number.isFinite(v)) labels.push({ y: tr.pToY(v), text: `VWAP 15m ${fmt(v)}`, color: colOf(res.now.dir) });
    }

    // ── × at each 15m close with the drift on ──
    if (S.showCrosses) {
      const t0 = bars[i0].start;
      const t1 = bars[Math.min(li, i1)].start + res.barMs;
      g.lineWidth = 1.5;
      for (const s of res.states) {
        if (s.dir === 0 || s.t < t0 || s.t > t1) continue;
        const x = tr.tsToX(s.t - res.barMs) + half;
        const y = tr.pToY(s.vwap) + (s.dir === 1 ? 10 : -10);
        if (y < top || y > bottom) continue;
        g.strokeStyle = colOf(s.dir);
        g.beginPath();
        g.moveTo(x - 3, y - 3);
        g.lineTo(x + 3, y + 3);
        g.moveTo(x + 3, y - 3);
        g.lineTo(x - 3, y + 3);
        g.stroke();
      }
    }

    // ── Trades ──
    for (const t of res.trades) {
      const iEnd = t.iExit ?? (t.status === 'open' || t.status === 'pending' ? li : (t.iEntry ?? t.iSignal));
      if (iEnd < i0 - 2 || t.iSignal > i1 + 2) continue;
      // Signal marker under (long) / over (short) the pullback candle.
      const xs = xOf(t.iSignal);
      const ys = t.dir === 1 ? tr.pToY(bars[t.iSignal].low) + 6 : tr.pToY(bars[t.iSignal].high) - 6;
      g.fillStyle = colOf(t.dir);
      g.beginPath();
      g.moveTo(xs, ys);
      g.lineTo(xs - 4, ys + (t.dir === 1 ? 7 : -7));
      g.lineTo(xs + 4, ys + (t.dir === 1 ? 7 : -7));
      g.closePath();
      g.fill();
      if (dirFlipped('drift-vwap')) continue;
      const xb = xOf(t.iEntry ?? t.iSignal + 1) - half;
      const xe = t.status === 'pending' ? endX : xOf(iEnd) + half;
      const yE = tr.pToY(t.entry);
      const yS = tr.pToY(t.stop);
      const yP = tr.pToY(t.target);
      g.fillStyle = rgba(S.dnColor, 0.13);
      g.fillRect(xb, Math.min(yE, yS), Math.max(2, xe - xb), Math.abs(yS - yE));
      g.fillStyle = rgba(S.upColor, 0.13);
      g.fillRect(xb, Math.min(yE, yP), Math.max(2, xe - xb), Math.abs(yP - yE));
      seg(xb, xe, t.entry, '#e8ecf4', 1.2, t.status === 'pending' ? [4, 3] : []);
      if (t.status === 'open' || t.status === 'pending') {
        labels.push({ y: yE, text: `${t.status === 'pending' ? `${t.dir === 1 ? 'Buy' : 'Sell'} at the open ≈` : 'Entry'} ${fmt(t.entry)}`, color: '#e8ecf4' });
        labels.push({ y: yS, text: `SL ${fmt(t.stop)}`, color: S.dnColor });
        labels.push({ y: yP, text: `TP ${fmt(t.target)}`, color: S.upColor });
      } else if (t.exit !== undefined) {
        const col = t.pnl > 0 ? S.upColor : t.pnl < 0 ? S.dnColor : '#d1d4dc';
        pill(xb, t.dir === 1 ? Math.min(yE, yS, yP) - 14 : Math.max(yE, yS, yP) + 2, `${t.dir === 1 ? '▲' : '▼'} ${t.status === 'flat' ? 'flat' : t.status.toUpperCase()} ${t.pnl >= 0 ? '+' : ''}${fmt(t.pnl)}`, col);
      }
    }

    // ── Stage banner ──
    {
      const txt = `Drift VWAP · ${res.stage}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const { x, y } = panelPos('driftVwapMount:stage', Math.max(4, right / 2 - w / 2), top + 6, w, 18);
      const col = colOf(res.now.dir);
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
    const n = res.now;
    const s = n.state;
    const d = decimals();
    const P = S.p;
    const out: Array<{ t: string; ok: boolean }> = [];
    if (res.unsupported) return [{ t: 'Use a 1m / 3m / 5m / 15m chart (built for NQ 5m)', ok: false }];
    const wantUp = s ? s.close >= s.vwap : true;
    out.push({ t: s ? `15m close ${s.close.toFixed(d)} ${s.close > s.vwap ? 'above' : 'below'} the VWAP ${s.vwap.toFixed(d)}` : 'Waiting for the first 15m close of the session', ok: !!s && s.close !== s.vwap });
    out.push({ t: s ? `VWAP ${s.rising ? 'rising' : s.falling ? 'falling' : 'flat'} over the last 15 minutes` : 'VWAP slope: –', ok: !!s && (wantUp ? s.rising : s.falling) });
    out.push({ t: s ? `Price ${s.chg >= 0 ? '+' : ''}${s.chg.toFixed(2)}% over the past hour (needs ${wantUp ? '≥ +' : '≤ −'}${P.minMovePct}%)` : '1h move: –', ok: !!s && Math.abs(s.chg) >= P.minMovePct });
    out.push({ t: `Window ${fmtMin(P.openMin + P.noTradeMin)}–${fmtMin(P.lastEntryMin)} NY (flat ${fmtMin(P.flatMin)}) · ${n.inWindow ? 'open' : 'closed'}`, ok: n.inWindow });
    out.push({ t: `Today: ${n.tradesToday}/${P.maxTrades} trades · ${P.lossesInRow ? `${n.lossRun}/${P.maxLosses} losses in a row` : `${n.lossesToday}/${P.maxLosses} losses`}${n.blocked ? ' · done for today' : ''}`, ok: !n.blocked });
    const last = res.trades[res.trades.length - 1];
    if (last) out.push({ t: `Last: ${last.dir === 1 ? 'BUY' : 'SELL'} ${last.entry.toFixed(d)} · SL ${last.stop.toFixed(d)} · TP ${last.target.toFixed(d)} · ${STATUS_TXT[last.status]}${last.status === 'win' || last.status === 'loss' || last.status === 'flat' ? ` (${last.pnl >= 0 ? '+' : ''}${last.pnl.toFixed(d)})` : ''}`, ok: last.status === 'open' || last.status === 'pending' || last.pnl > 0 });
    out.push({ t: `Stage: ${res.stage}`, ok: /^(Signal|In trade|Up drift|Down drift)/.test(res.stage) });
    if (res.noVolume) out.push({ t: 'No volume on this feed: the VWAP is a time average (TWAP)', ok: false });
    return out;
  };

  /** Rules checker (top right, stacked with the other checklists). */
  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    if (!S.showChecklist) return;
    const head = 'DRIFT VWAP PULLBACK · 15m VWAP drift → first pullback candle';
    const lines = checklist(c).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'Drift VWAP',
      head,
      lines.map((l) => l.t),
    ); // the rules go with the Telegram / WhatsApp alerts
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(560, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const { x, y } = panelPos('driftVwapMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = S.flatColor;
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
    const pnum = (k: keyof DvParams, label: string, step: string, min: string) => `<label class="dv-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-dv="p.${k}" value="${P[k]}"></label>`;
    const ptime = (k: keyof DvParams, label: string) => `<label class="dv-row"><span>${esc(label)}</span><input type="text" data-dv="t.${k}" value="${fmtMin(P[k] as number)}"></label>`;
    const prn = (k: keyof DvPropOpts, label: string, step: string) => `<label class="dv-row"><span>${esc(label)}</span><input type="number" step="${step}" min="0" data-dv="prop.${k}" value="${S.prop[k]}"></label>`;
    const chk = (k: keyof DriftVwapUi, label: string) => `<label><input type="checkbox" data-dv="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const col = (k: keyof DriftVwapUi, label: string) => `<label>${esc(label)} <input type="color" data-dv="${k}" value="${esc(String(S[k]))}"></label>`;
    const d = decimals();
    const closed = (res?.trades ?? []).filter((t) => t.status !== 'open' && t.status !== 'pending');
    const nT = closed.length;
    const won = closed.filter((t) => t.pnl > 0).length;
    const net = closed.reduce((a, t) => a + t.pnl, 0);
    const avgW = won ? closed.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0) / won : NaN;
    const avgL = nT - won ? closed.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0) / (nT - won) : NaN;
    const prop = c && nT ? propOf(c) : undefined;
    const pct = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? '–' : `${(x * 100).toFixed(1)}%`);
    const resultsTable = `<table class="dv-t"><tr><th></th><th>Trades</th><th>Win</th><th>Avg win</th><th>Avg loss</th><th>Net (price)</th><th>Pass 1</th><th>≤ 2</th><th>≤ 3</th><th>≤ 4</th><th>Days to pass</th></tr>
<tr><td>Measured</td><td>${nT}</td><td>${nT ? `${((won / nT) * 100).toFixed(1)}%` : '–'}</td><td>${Number.isFinite(avgW) ? avgW.toFixed(d) : '–'}</td><td>${Number.isFinite(avgL) ? avgL.toFixed(d) : '–'}</td><td class="${net >= 0 ? 'dv-up' : 'dv-dn'}">${nT ? `${net >= 0 ? '+' : ''}${net.toFixed(d)}` : '–'}</td><td>${pct(prop?.pass)}</td><td>${pct(prop?.attempts[1])}</td><td>${pct(prop?.attempts[2])}</td><td>${pct(prop?.attempts[3])}</td><td>${prop && Number.isFinite(prop.avgDaysToPass) ? prop.avgDaysToPass.toFixed(1) : '–'}</td></tr>
<tr class="dv-muted"><td>Claimed</td><td>4 000+</td><td>${DV_CLAIM.win}</td><td>${DV_CLAIM.avgWin}</td><td>${DV_CLAIM.avgLoss}</td><td></td><td>${DV_CLAIM.pass1}</td><td>${DV_CLAIM.pass2}</td><td>${DV_CLAIM.pass3}</td><td>${DV_CLAIM.pass4}</td><td>${DV_CLAIM.days}</td></tr></table>`;
    const dd = c && nT ? ddOf(c) : undefined;
    const usd = (x: number) => `$${Math.round(x).toLocaleString('en-US')}`;
    const ddTxt = dd
      ? `Over ${dd.n} trades, 95 % of ${S.prop.sims} resampled sequences lose at most ${usd(dd.p95)} from a peak (99 %: ${usd(dd.p99)}). Your last ${dd.n} trades: ${Number.isFinite(dd.current) ? `${usd(dd.current)}${dd.breach ? ' — beyond the 95 % line: stop the strategy and check what changed' : ' — inside the expected range'}` : 'not enough trades yet'}. From ${dd.trades} closed trades at ${S.prop.contracts} × $${S.prop.pointValue} per point, after costs.`
      : 'Needs at least 5 closed trades on the loaded history.';
    const propTxt = prop
      ? `Pass one challenge ${pct(prop.pass)} (failed ${pct(prop.fail)}, out of time ${pct(prop.timeout)}) · avg ${Number.isFinite(prop.avgDaysToPass) ? prop.avgDaysToPass.toFixed(1) : '–'} days to pass · at least one of 2 / 3 / 4 attempts: ${prop.attempts
          .slice(1)
          .map((x) => pct(x))
          .join(' / ')} · resampled from ${prop.daysUsed} sessions${prop.daysUsed < 120 ? ' — a short history, treat it as a rough guide' : ''}`
      : 'Needs closed trades on the loaded history.';
    const recent = (res?.trades ?? [])
      .slice(-12)
      .reverse()
      .map(
        (t) =>
          `<tr><td>${esc(t.day)}</td><td class="${t.dir === 1 ? 'dv-up' : 'dv-dn'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${t.entry.toFixed(d)}</td><td>${t.stop.toFixed(d)}</td><td>${t.target.toFixed(d)}</td><td class="${t.pnl > 0 ? 'dv-up' : t.pnl < 0 ? 'dv-dn' : ''}">${t.status === 'open' || t.status === 'pending' ? esc(STATUS_TXT[t.status]) : `${esc(STATUS_TXT[t.status])} ${t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(d)}`}</td></tr>`,
      )
      .join('');
    const html = `<div class="dv-win">
<div class="dv-row"><label><input type="checkbox" data-dv="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
<div class="dv-note">VWAP of the <b>15-minute</b> candles anchored at the 09:30 New York open. Every 15 minutes: <b>long drift</b> = close above the VWAP, VWAP rising, price up ≥ ${P.minMovePct}% over the past hour (short = the mirror). After the first hour, the <b>first red candle</b> in a long drift (first green in a short drift) → market order at the next open; fixed stop, smaller fixed target. One position at a time · ${P.maxTrades} trades / ${P.maxLosses} losses a day · no entries after ${fmtMin(P.lastEntryMin)} · flat ${fmtMin(P.flatMin)}.</div>
<div class="dv-h">DRIFT</div>
<div class="dv-grid2">${pnum('minMovePct', 'Min move over the lookback (%)', '0.01', '0')}${pnum('lookbackMin', 'Lookback (minutes)', '15', '15')}${ptime('openMin', 'Session open (NY)')}${pnum('noTradeMin', 'No trades after the open (min)', '15', '0')}${ptime('lastEntryMin', 'No new entries after (NY)')}${ptime('flatMin', 'Flat at (NY)')}</div>
<div class="dv-row dv-chips"><label><input type="checkbox" data-dv="p.freshPullback" ${P.freshPullback ? 'checked' : ''}> Only the first candle of each pullback</label></div>
<div class="dv-h">EXITS &amp; GUARDRAILS</div>
<div class="dv-grid2"><label class="dv-row"><span>Stop / target in</span><select data-dv="p.unit">${UNITS.map(([u, l]) => `<option value="${u}" ${P.unit === u ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>${pnum('stop', 'Stop', '0.01', '0')}${pnum('tpLong', 'Target long', '0.01', '0')}${pnum('tpShort', 'Target short', '0.01', '0')}${pnum('maxTrades', 'Max trades a day', '1', '1')}${pnum('maxLosses', P.lossesInRow ? 'Max losses in a row' : 'Max losses a day', '1', '1')}</div>
<div class="dv-row dv-chips"><label><input type="checkbox" data-dv="p.lossesInRow" ${P.lossesInRow ? 'checked' : ''}> Count losses in a row (a win resets it) instead of losses in the day</label></div>
<div class="dv-row"><button type="button" data-dv-preset="nq">NQ video numbers: 80 / 40 / 45 points</button><button type="button" data-dv-preset="pct">Default: 0.32 / 0.16 / 0.18 %</button></div>
<div class="dv-h">PROP-FIRM CHALLENGE SIMULATION</div>
<div class="dv-grid2">${prn('pointValue', '$ per point per contract (NQ 20 · MNQ 2 · ES 50 · GC 100)', '0.5')}${prn('contracts', 'Contracts', '1')}${prn('costPerTrade', 'Costs per contract, round turn ($)', '0.5')}${prn('target', 'Profit target ($)', '100')}${prn('maxDd', 'Trailing max drawdown ($)', '100')}${prn('maxDays', 'Max trading days', '1')}${prn('sims', 'Simulations', '500')}<label class="dv-row"><span>Drawdown yardstick: trades per window</span><input type="number" step="1" min="2" data-dv="ddTrades" value="${S.ddTrades}"></label></div>
<div class="dv-h">DISPLAY</div>
<div class="dv-row dv-chips">${chk('showVwap', '15m VWAP')}${chk('showCrosses', 'Drift ×')}${chk('showWindow', 'No-trade times')}${chk('showChecklist', 'Rules checker')}${col('upColor', 'Up drift')}${col('dnColor', 'Down drift')}${col('flatColor', 'No drift')}</div>
<div class="dv-row"><button type="button" data-open-scan="drift-vwap-scan">🔎 Scan many markets</button></div>
${perfPanelSettingsHtml('drift-vwap')}
${
  res && c
    ? `<div class="dv-h">NOW</div>${checklist(c)
        .map((l) => `<div class="${l.ok ? 'dv-pass' : 'dv-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
<div class="dv-h">RESULTS · loaded history (${c.closed} bars, ${res.days.length} sessions, gross)</div>${resultsTable}
<div class="dv-note">${esc(propTxt)}</div>
<div class="dv-h">DRAWDOWN YARDSTICK · Monte Carlo</div>
<div class="${dd?.breach ? 'dv-dn' : 'dv-note'}">${esc(ddTxt)}</div>
${recent ? `<table class="dv-t"><tr><th>Day</th><th>Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>Result</th></tr>${recent}</table>` : '<div class="dv-note">No trade on the loaded history yet.</div>'}`
    : `<div class="dv-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="dv-note">The small target with a wide stop is why the win rate is high and the average trade small: it is built to pass a challenge's profit target before its drawdown, not to grow your own money (the video says so too). The simulation resamples the loaded history's days — load as much history as you can. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const INT_P = new Set<keyof DvParams>(['lookbackMin', 'noTradeMin', 'maxTrades', 'maxLosses']);
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.dv;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof DvParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (pk === 'unit') O[pk] = UNITS.some(([u]) => u === el.value) ? el.value : 'pct';
      else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        O[pk] = INT_P.has(pk) ? Math.max(pk === 'maxTrades' || pk === 'maxLosses' ? 1 : 0, Math.floor(v)) : v;
      }
    } else if (k.startsWith('t.')) {
      const v = hhmm(el.value);
      if (v === undefined) return;
      (S.p as unknown as Record<string, unknown>)[k.slice(2)] = v;
    } else if (k.startsWith('prop.')) {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0) return;
      const pk = k.slice(5) as keyof DvPropOpts;
      (S.prop as unknown as Record<string, unknown>)[pk] = pk === 'sims' || pk === 'maxDays' || pk === 'contracts' ? Math.max(1, Math.floor(v)) : v;
    } else if (k === 'ddTrades') {
      const v = Number(el.value);
      if (!Number.isFinite(v)) return;
      S.ddTrades = Math.max(2, Math.min(500, Math.floor(v)));
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else R[k] = el.value;
    changed();
  };
  let btn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    btn?.classList.toggle('dv-on', S.on);
    app.dirty = true;
    render();
  };
  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-dv-preset]');
    if (!b) return;
    Object.assign(S.p, b.dataset.dvPreset === 'nq' ? DV_NQ_POINTS : { unit: DV_DEFAULTS.unit, stop: DV_DEFAULTS.stop, tpLong: DV_DEFAULTS.tpLong, tpShort: DV_DEFAULTS.tpShort });
    changed();
  };
  if (!document.getElementById('dv-style')) {
    const stl = document.createElement('style');
    stl.id = 'dv-style';
    stl.textContent = `.dv-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:400px;max-width:700px}
.dv-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.dv-row input[type=number]{width:80px}
.dv-row input[type=text]{width:56px}
.dv-row select{min-width:150px}
.dv-chips{justify-content:flex-start;gap:4px 12px}
.dv-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.dv-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.dv-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.dv-note,.dv-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.dv-pass{color:#d1d4dc;font-size:11px}
.dv-t{border-collapse:collapse;width:100%;font-size:11px}
.dv-t th,.dv-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.dv-t th:first-child,.dv-t td:first-child{text-align:left}
.dv-up{color:#26a69a}.dv-dn{color:#ef5350}
.dv-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'drift-vwap',
        title: 'Drift VWAP Pullback — 15m VWAP drift · first pullback candle · prop-firm simulation',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'drift-vwap' } }));

  // ── Ribbon: Indicators & Strategies → Drift VWAP (click = on + window, click again = off; right-click = settings) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="driftVwapBtn" title="Buy the first pullback to a rising session VWAP. Right-click: settings."><span>🧭</span>Drift VWAP</button></div>' +
      '<div class="rcap">Drift VWAP</div>';
    pane.append(group);
    btn = group.querySelector('#driftVwapBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('dv-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('dv-on', S.on);
  }
  registerPerfPanel('drift-vwap', { label: 'Drift VWAP', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('drift-vwap', {
    label: 'Drift VWAP',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('dv-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadDriftVwapUi());
    cache = undefined;
    btn?.classList.toggle('dv-on', S.on);
    app.dirty = true;
    render();
  });
}
