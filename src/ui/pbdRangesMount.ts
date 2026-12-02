/**
 * P·b·D Ranges on the chart: Indicators & Strategies → 🧱 P·b·D Ranges. Engine: src/indicators/pbdRanges.ts.
 *
 * Each zone (a range with 3 touches on an edge) as a box labelled P / b / D with its touch counts, where the move into
 * it began (P / b), the edge bands where range trades rest, the breakout candle being waited on, each trade (entry,
 * stop, first target, final target, exit), a rules checker, the performance panel and — in the settings window — the
 * results on the loaded history next to the trader's claims (win rate, profit factor, longest losing run). Alerts:
 * "PbD Ranges · SYM · BUY @ … · SL … · TP …" when a trade opens on a bar that just closed. Signals only, no orders.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { hrContracts } from '../indicators/hurstRotation';
import { PBD_DEFAULTS, pbdStats, runPbdRanges, type PbdBar, type PbdParams, type PbdResult, type PbdSides, type PbdTrade } from '../indicators/pbdRanges';
import { perfStats } from '../indicators/perfStats';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.pbdRanges.v1';
export interface PbdSizing {
  account: number;
  riskPct: number;
  /** $ per point per contract (FDXM 5 · FDAX 25 · MCL 100 · CL 1000 · MNQ 2). */
  pointValue: number;
  contracts: number;
  costPerTrade: number;
}
export interface PbdRangesUi {
  on: boolean;
  p: PbdParams;
  sz: PbdSizing;
  showZones: boolean;
  showOld: boolean;
  showTrades: boolean;
  showChecklist: boolean;
  alerts: boolean;
  upColor: string;
  dnColor: string;
  zoneColor: string;
}
export const PBD_SIZING_DEFAULTS: PbdSizing = { account: 100_000, riskPct: 0.5, pointValue: 5, contracts: 1, costPerTrade: 2 };
const DEF: PbdRangesUi = {
  on: false,
  p: { ...PBD_DEFAULTS },
  sz: { ...PBD_SIZING_DEFAULTS },
  showZones: true,
  showOld: true,
  showTrades: true,
  showChecklist: true,
  alerts: true,
  upColor: '#26a69a',
  dnColor: '#ef5350',
  zoneColor: '#ab47bc',
};
/** What the interview claims (a world-cup trader, discretionary; his exact zone rules are private). */
export const PBD_CLAIM = {
  win: '60–75 %',
  pf: '≈ 2',
  rr: '≥ 1:3',
  maxRun: 15,
  usualRun: 4,
  text: 'Win rate 60–75 % every year · aims for a profit factor around 2 · reward : risk at least 1:3 · worst run 15 losses in a row, usually about 4 · a break after 3 losses in a day · 15-minute chart (4-hour for the big picture) · DAX and oil',
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const SIDES: Array<[PbdSides, string]> = [
  ['both', 'Longs and shorts'],
  ['long', 'Longs only'],
  ['short', 'Shorts only'],
];
const KIND: Record<PbdTrade['kind'], string> = { range: 'Range', breakout: 'Breakout', reclaim: 'False break' };
const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.round(Math.abs(x)).toLocaleString('en-US')}`;
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const tzOk = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

export function loadPbdRangesUi(): PbdRangesUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<PbdRangesUi>;
    const p = { ...PBD_DEFAULTS, ...(raw.p ?? {}) } as PbdParams;
    if (!SIDES.some(([s]) => s === p.sides)) p.sides = PBD_DEFAULTS.sides;
    if (typeof p.tz !== 'string' || !tzOk(p.tz)) p.tz = PBD_DEFAULTS.tz;
    return { ...DEF, ...raw, p, sz: { ...PBD_SIZING_DEFAULTS, ...(raw.sz ?? {}) } };
  } catch {
    return { ...DEF, p: { ...PBD_DEFAULTS }, sz: { ...PBD_SIZING_DEFAULTS } };
  }
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountPbdRanges(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: PbdRangesUi = loadPbdRangesUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  const toBar = (b: FootprintBar): PbdBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close });
  const riskUsd = () => (S.sz.account * S.sz.riskPct) / 100;

  // ── Engine: rerun when a bar closes (closed bars only) ──
  let cache: { key: string; bars: FootprintBar[]; res: PbdResult; closed: number } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 40) return undefined;
    const closed = all.length - 1;
    const key = `${JSON.stringify(S.p)}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${all[closed - 1].start}|${all[closed - 1].close}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const res = runPbdRanges(all.slice(0, closed).map(toBar), S.p);
    cache = { key, bars: all, res, closed };
    fireAlerts(res.trades, all, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  const fireAlerts = (trades: PbdTrade[], bars: FootprintBar[], closed: number) => {
    const first = !alerted;
    alerted ??= new Set();
    const sym = app.feed?.symbol ?? '';
    for (const t of trades) {
      const k = `${bars[t.iEntry].start}|${t.dir}|${t.kind}`;
      if (alerted.has(k)) continue;
      alerted.add(k);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || t.iEntry < closed - 2) continue;
      const n = hrContracts(riskUsd(), Math.abs(t.entry - t.stop0), S.sz.pointValue);
      const how = t.kind === 'range' ? 'limit at the zone edge (filled)' : 'market at the close';
      const rr = Math.abs(t.target - t.entry) / Math.abs(t.entry - t.stop0);
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: signalLine('PbD Ranges', sym, t.dir, t.entry, t.stop0, t.target, `${KIND[t.kind].toLowerCase()} · ${how} · ${t.why} · 1:${rr.toFixed(1)}${t.tp1 !== undefined ? ` · first target ${t.tp1} (${Math.round(S.p.partial * 100)} %, stop to entry)` : ''} · never widen the stop · size ${n} for ${usd(riskUsd())} risk`),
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
    drawPerfPanel(g, tr, 'pbd-ranges', 'P·b·D RANGES', perfStats(closedTrades.map((t) => ({ dir: t.dir, r: t.r, win: t.r > 0 }))), {
      visible: () => S.on,
      empty: 'No closed P·b·D trade on this history',
      extra: [['CLAIMED', `${PBD_CLAIM.win} win · PF ${PBD_CLAIM.pf}`]],
    });
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, res } = c;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = bars.length - 1;
    const lc = c.closed - 1;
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
    const colOf = (dir: number) => (dir === 1 ? S.upColor : S.dnColor);
    const lastT = res.trades[res.trades.length - 1];
    const openT = lastT?.status === 'open' ? lastT : undefined;
    const i0 = Math.max(0, Math.floor(tr.first) - 1);
    const i1 = Math.min(lc, Math.ceil(tr.last) + 1);
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();

    // ── Zones ──
    if (S.showZones) {
      const active = res.now.zone;
      for (const z of res.zones) {
        const iE = z.iEnd ?? lc;
        if (iE < i0 - 2 || z.iStart > i1 + 2) continue;
        const isActive = z === active;
        if (!isActive && !S.showOld) continue;
        const xa = xOf(z.iStart) - half;
        const xb = isActive ? endX : xOf(iE) + half;
        const ya = tr.pToY(z.hi);
        const yb = tr.pToY(z.lo);
        g.fillStyle = rgba(S.zoneColor, isActive ? 0.13 : 0.06);
        g.fillRect(xa, ya, Math.max(2, xb - xa), yb - ya);
        // Edge bands (where the range trades rest) on the active zone.
        if (isActive && res.now.state === 'in') {
          const band = S.p.touchTol * (z.hi - z.lo);
          g.fillStyle = rgba(S.zoneColor, 0.12);
          const xc = xOf(z.iConf);
          g.fillRect(xc, ya, Math.max(2, xb - xc), tr.pToY(z.hi - band) - ya);
          g.fillRect(xc, tr.pToY(z.lo + band), Math.max(2, xb - xc), yb - tr.pToY(z.lo + band));
        }
        g.strokeStyle = rgba(S.zoneColor, isActive ? 0.9 : 0.45);
        g.lineWidth = 1;
        g.strokeRect(Math.round(xa) + 0.5, Math.round(ya) + 0.5, Math.max(2, xb - xa), yb - ya);
        // Confirmation tick.
        const xc = xOf(z.iConf);
        g.setLineDash([2, 3]);
        g.beginPath();
        g.moveTo(xc + 0.5, ya);
        g.lineTo(xc + 0.5, yb);
        g.stroke();
        g.setLineDash([]);
        pill(xa + 2, ya - 14, `${z.shape} · ${z.lowTouches}↓ ${z.highTouches}↑${z.endWhy && !isActive ? ` · ${z.endWhy}` : ''}`, isActive ? S.zoneColor : rgba(S.zoneColor, 0.75));
        if (z.origin !== undefined && isActive) {
          seg(xa - 40, endX, z.origin, rgba(S.zoneColor, 0.6), 1, [4, 4]);
          labels.push({ y: tr.pToY(z.origin), text: `${z.shape} origin ${fmt(z.origin)}`, color: S.zoneColor });
        }
        if (isActive && !openT) {
          labels.push({ y: ya, text: `${z.shape} high ${fmt(z.hi)}`, color: S.zoneColor });
          labels.push({ y: yb, text: `${z.shape} low ${fmt(z.lo)}`, color: S.zoneColor });
        }
      }
      // Breakout candle being waited on.
      const n = res.now;
      if (active && (n.state === 'up' || n.state === 'down') && !openT) {
        const lvl = n.state === 'up' ? n.breakHigh! : n.breakLow!;
        seg(xOf(active.iConf), endX, lvl, '#42a5f5', 1.2, [5, 3]);
        labels.push({ y: tr.pToY(lvl), text: `${n.retest ? 'Confirm' : 'Breakout'} ${n.state === 'up' ? '>' : '<'} ${fmt(lvl)}`, color: '#42a5f5' });
      }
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
        const xb = xs - half;
        const xe = t.status === 'open' ? endX : xOf(iEnd) + half;
        const yE = tr.pToY(t.entry);
        const yP = tr.pToY(t.target);
        const yS = tr.pToY(t.stop0);
        g.fillStyle = rgba(S.upColor, 0.1);
        g.fillRect(xb, Math.min(yE, yP), Math.max(2, xe - xb), Math.abs(yP - yE));
        g.fillStyle = rgba(S.dnColor, 0.1);
        g.fillRect(xb, Math.min(yE, yS), Math.max(2, xe - xb), Math.abs(yS - yE));
        seg(xb, xe, t.entry, '#e8ecf4', 1.2, []);
        seg(xb, xe, t.target, S.upColor, 1.2, [5, 3]);
        seg(xb, xe, t.stop0, S.dnColor, 1.4, []);
        if (t.tp1 !== undefined) seg(xb, xe, t.tp1, rgba(S.upColor, 0.7), 1, [2, 3]);
        if (t.status === 'open') {
          labels.push({ y: yE, text: `${KIND[t.kind]} ${fmt(t.entry)}`, color: '#e8ecf4' });
          labels.push({ y: tr.pToY(t.stop), text: `${t.stop === t.entry ? 'BE' : 'SL'} ${fmt(t.stop)}`, color: S.dnColor });
          labels.push({ y: yP, text: `TP ${fmt(t.target)}`, color: S.upColor });
          if (t.tp1 !== undefined) labels.push({ y: tr.pToY(t.tp1), text: `TP1 ${fmt(t.tp1)}${t.tp1Hit ? ' ✓' : ''}`, color: S.upColor });
        } else if (t.exit !== undefined) {
          const col = t.r > 0 ? S.upColor : t.r < 0 ? S.dnColor : '#d1d4dc';
          const why = t.status === 'target' ? 'TP' : t.status === 'be' ? 'BE' : 'SL';
          pill(xb, t.dir === 1 ? Math.min(yE, yP) - 14 : Math.max(yE, yP) + 2, `${t.dir === 1 ? '▲' : '▼'} ${KIND[t.kind]} ${why} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R`, col);
        }
      }
    }

    // ── Stage banner ──
    {
      const txt = `P·b·D Ranges · ${res.stage}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const x = Math.max(4, right / 2 - w / 2);
      const y = top + 6;
      const col = openT ? colOf(openT.dir) : res.now.zone ? S.zoneColor : '#8a93a6';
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
    const z = n.zone;
    out.push({ t: z ? `${z.shape} zone ${z.lo.toFixed(d)}–${z.hi.toFixed(d)} (${z.iConf - z.iStart + 1} bars, ${z.lowTouches} touches low / ${z.highTouches} high, ≥ ${P.touches} needed)` : `No zone: ≥ ${P.minBars} bars within ${P.maxWidthAtr} ATR and ${P.touches} touches on an edge`, ok: !!z });
    out.push({ t: `Trading hours ${hhmm(P.tradeFrom)}–${hhmm(P.tradeTo)} ${P.tz} (zones finished after ${hhmm(P.lateMin)} skipped)`, ok: n.inHours });
    out.push({ t: `Losses today ${n.lossesToday} of ${P.maxLossesDay} (then a break)`, ok: n.lossesToday < P.maxLossesDay });
    const last = res.trades[res.trades.length - 1];
    const open = last?.status === 'open' ? last : undefined;
    if (open) {
      const size = hrContracts(riskUsd(), Math.abs(open.entry - open.stop0), S.sz.pointValue);
      const rr = Math.abs(open.target - open.entry) / Math.abs(open.entry - open.stop0);
      out.push({ t: `In a ${KIND[open.kind].toLowerCase()} ${open.dir === 1 ? 'long' : 'short'} from ${open.entry.toFixed(d)} · stop ${open.stop.toFixed(d)}${open.stop === open.entry ? ' (break-even)' : ''} · TP ${open.target.toFixed(d)} · 1:${rr.toFixed(1)}`, ok: true });
      out.push({ t: `Size: ${size} contract(s) for ${usd(riskUsd())} at risk · never widen the stop`, ok: size > 0 });
    } else if (z && n.state === 'in') {
      out.push({ t: `Range trades: ${n.buyLimit !== undefined ? `buy limit ${n.buyLimit.toFixed(d)}` : 'no buy'} · ${n.sellLimit !== undefined ? `sell limit ${n.sellLimit.toFixed(d)}` : 'no sell'} (RR ≥ ${P.minRrRange})`, ok: n.buyLimit !== undefined || n.sellLimit !== undefined });
      out.push({ t: `Breakout: a close outside, a pullback to the edge, then a close beyond the breakout candle (RR ≥ ${P.minRr})`, ok: false });
    } else if (z) {
      const up = n.state === 'up';
      out.push({ t: `Closed ${up ? 'above' : 'below'} the zone · pullback to the edge ${n.retest ? 'done' : 'pending'}`, ok: n.retest });
      out.push({ t: `Confirmation: a close ${up ? 'above' : 'below'} ${(up ? n.breakHigh! : n.breakLow!).toFixed(d)} · a close back inside = false break the other way`, ok: false });
    }
    out.push({ t: `Stage: ${res.stage}`, ok: !!open || !!z });
    return out;
  };

  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    if (!S.showChecklist) return;
    const head = 'P·b·D RANGES · zone → range trade / confirmed breakout / false break';
    const lines = checklist(c).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'PbD Ranges',
      head,
      lines.map((l) => l.t),
    );
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(560, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const x = Math.max(4, tr.plotRight - w - 8);
    const y = checklistTop(g.canvas, tr.priceTop ?? 0, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = S.zoneColor;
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
    const pnum = (k: keyof PbdParams, label: string, step: string, min: string) => `<label class="pbd-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-pbd="p.${k}" value="${P[k]}"></label>`;
    const phour = (k: 'tradeFrom' | 'tradeTo' | 'lateMin', label: string) => `<label class="pbd-row"><span>${esc(label)}</span><input type="number" step="0.25" min="0" max="24" data-pbd="h.${k}" value="${P[k] / 60}"></label>`;
    const pchk = (k: keyof PbdParams, label: string) => `<label><input type="checkbox" data-pbd="p.${k}" ${P[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const snum = (k: keyof PbdSizing, label: string, step: string) => `<label class="pbd-row"><span>${esc(label)}</span><input type="number" step="${step}" min="0" data-pbd="sz.${k}" value="${S.sz[k]}"></label>`;
    const chk = (k: keyof PbdRangesUi, label: string) => `<label><input type="checkbox" data-pbd="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const col = (k: keyof PbdRangesUi, label: string) => `<label>${esc(label)} <input type="color" data-pbd="${k}" value="${esc(String(S[k]))}"></label>`;
    const d = decimals();
    const st = res ? pbdStats(res.trades) : undefined;
    const closed = (res?.trades ?? []).filter((t) => t.status !== 'open');
    const net = closed.reduce((a, t) => a + t.pnl * S.sz.pointValue * S.sz.contracts - S.sz.costPerTrade * S.sz.contracts, 0);
    const pfTxt = (x: number) => (x === Infinity ? '∞' : Number.isFinite(x) ? x.toFixed(2) : '–');
    const has = !!st?.trades;
    const kindRow = (k: PbdTrade['kind']) => {
      const b = st?.byKind[k];
      return b?.n ? `${KIND[k]}: ${b.n} trades, ${((b.win / b.n) * 100).toFixed(0)} % win, ${b.sumR >= 0 ? '+' : ''}${b.sumR.toFixed(1)}R` : `${KIND[k]}: none`;
    };
    const resultsTable = `<table class="pbd-t"><tr><th></th><th>Trades</th><th>Win</th><th>Profit factor (R)</th><th>Net R</th><th>Net $</th><th>Longest losing run</th></tr>
<tr><td>Measured</td><td>${st?.trades ?? 0}</td><td>${has ? `${(st!.winRate * 100).toFixed(1)}%` : '–'}</td><td>${has ? pfTxt(st!.pfR) : '–'}</td><td class="${(st?.sumR ?? 0) >= 0 ? 'pbd-up' : 'pbd-dn'}">${has ? `${st!.sumR >= 0 ? '+' : ''}${st!.sumR.toFixed(1)}R` : '–'}</td><td class="${net >= 0 ? 'pbd-up' : 'pbd-dn'}">${has ? usd(net) : '–'}</td><td>${has ? st!.maxLossRun : '–'}</td></tr>
<tr class="pbd-muted"><td>Claimed (the trader, every year)</td><td></td><td>${PBD_CLAIM.win}</td><td>${PBD_CLAIM.pf}</td><td></td><td></td><td>${PBD_CLAIM.maxRun} worst · ~${PBD_CLAIM.usualRun} usual</td></tr></table>`;
    const recent = c
      ? c.res.trades
          .slice(-12)
          .reverse()
          .map((t) => {
            const day = new Date(c.bars[t.iEntry].start).toISOString().slice(0, 16).replace('T', ' ');
            const why = t.status === 'open' ? 'in trade' : t.status === 'target' ? 'TP' : t.status === 'be' ? 'BE' : 'SL';
            return `<tr><td>${esc(day)}</td><td>${KIND[t.kind]} · ${t.shape}</td><td class="${t.dir === 1 ? 'pbd-up' : 'pbd-dn'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${t.entry.toFixed(d)}</td><td>${t.stop0.toFixed(d)}</td><td>${t.target.toFixed(d)}</td><td class="${t.r > 0 ? 'pbd-up' : t.r < 0 ? 'pbd-dn' : ''}">${why} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R</td></tr>`;
          })
          .join('')
      : '';
    const skipN = res?.skips.length ?? 0;
    const html = `<div class="pbd-win">
<div class="pbd-row"><label><input type="checkbox" data-pbd="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
<div class="pbd-note">Built for the <b>15-minute</b> chart (use the 4-hour for the big picture). <b>Zone</b>: ≥ ${P.minBars} candles within ${P.maxWidthAtr} × ATR(${P.atrLen}) and ${P.touches} touches of one edge. <b>P</b> = a strong move up into it (≥ ${P.impulseAtr} ATR over ${P.impulseBars} bars), <b>b</b> = a strong move down into it, <b>D</b> = no strong move. <b>1 Range trade</b>: limit at the edge band (${Math.round(P.touchTol * 100)} % of the height), target the other side. <b>2 Confirmed breakout</b>: a close outside, a pullback to the edge, then a close beyond the breakout candle → market; stop beyond the pullback. <b>3 False break</b>: a close back inside after breaking out → the other way, first target the far side (${Math.round(P.partial * 100)} % off, stop to entry), the rest to the next target. Targets: the next zone, where the move began (a P breaking down, a b breaking up) or the move copied from the zone — the nearest paying 1:${P.minRr}. The trader keeps his exact zone rules private; this is an objective approximation.</div>
<div class="pbd-h">ZONES</div>
<div class="pbd-grid2">${pnum('minBars', 'Shortest range (bars)', '1', '4')}${pnum('maxBars', 'Longest look-back (bars)', '1', '8')}${pnum('maxWidthAtr', 'Widest range (× ATR)', '0.5', '0.5')}${pnum('touches', 'Touches of one edge', '1', '1')}${pnum('touchTol', 'Edge band (× height)', '0.05', '0')}${pnum('atrLen', 'ATR length', '1', '1')}${pnum('impulseAtr', 'Strong move for P / b (× ATR)', '0.5', '0')}${pnum('impulseBars', 'Look back for the move (bars)', '1', '1')}${pnum('expiryBars', 'Drop a zone after (bars)', '1', '1')}</div>
<div class="pbd-h">TRADES</div>
<div class="pbd-row pbd-chips">${pchk('range', 'Range trades')}${pchk('breakout', 'Confirmed breakouts')}${pchk('reclaim', 'False breaks')}${pchk('beAfterTp1', 'Stop to entry after the first target')}</div>
<div class="pbd-grid2"><label class="pbd-row"><span>Sides</span><select data-pbd="p.sides">${SIDES.map(([s, l]) => `<option value="${s}" ${P.sides === s ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>${pnum('minRr', 'Least reward : risk (breakout / false break)', '0.5', '0')}${pnum('minRrRange', 'Least reward : risk (range trade)', '0.5', '0')}${pnum('stopBuf', 'Stop beyond the edge (× height)', '0.05', '0')}${pnum('breakWait', 'Bars to wait for the confirmation', '1', '1')}${pnum('partial', 'Share at the first target (0–1)', '0.1', '0')}</div>
<div class="pbd-h">TIME &amp; LIMITS</div>
<div class="pbd-grid2"><label class="pbd-row"><span>Time zone</span><input type="text" data-pbd="p.tz" value="${esc(P.tz)}" style="width:130px"></label>${phour('tradeFrom', 'Entries from (hour)')}${phour('tradeTo', 'Entries until (hour)')}${phour('lateMin', 'Skip zones finished after (hour)')}${pnum('maxLossesDay', 'Break after … losses in a day', '1', '1')}</div>
<div class="pbd-h">POSITION SIZE &amp; $ RESULTS</div>
<div class="pbd-grid2">${snum('account', 'Account size ($)', '1000')}${snum('riskPct', 'Max loss per trade (% of the account)', '0.1')}${snum('pointValue', '$ per point per contract (FDXM 5 · FDAX 25 · MCL 100 · MNQ 2)', '0.5')}${snum('contracts', 'Contracts for the $ results', '1')}${snum('costPerTrade', 'Costs per contract, round turn ($)', '0.5')}</div>
<div class="pbd-h">DISPLAY</div>
<div class="pbd-row pbd-chips">${chk('showZones', 'Zones')}${chk('showOld', 'Earlier zones')}${chk('showTrades', 'Trades')}${chk('showChecklist', 'Rules checker')}${col('upColor', 'Long / target')}${col('dnColor', 'Short / stop')}${col('zoneColor', 'Zone')}</div>
<div class="pbd-row"><button type="button" data-open-scan="pbd-ranges-scan">🔎 Scan many markets</button></div>
${perfPanelSettingsHtml('pbd-ranges')}
${
  res && c
    ? `<div class="pbd-h">NOW</div>${checklist(c)
        .map((l) => `<div class="${l.ok ? 'pbd-pass' : 'pbd-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
<div class="pbd-h">RESULTS · loaded history (${c.closed} bars, ${res.zones.length} zones, ${S.sz.contracts} × $${S.sz.pointValue} per point, after costs)</div>${resultsTable}
<div class="pbd-note">${kindRow('range')} · ${kindRow('breakout')} · ${kindRow('reclaim')}. ${skipN ? `${skipN} setups skipped for a reward : risk below the minimum. ` : ''}The trader's numbers are his own discretionary record over years; a chart's loaded history is far shorter — load as much as you can before comparing.</div>
${recent ? `<table class="pbd-t"><tr><th>Entry (UTC)</th><th>Type</th><th>Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>Result</th></tr>${recent}</table>` : '<div class="pbd-note">No trade on the loaded history yet.</div>'}`
    : `<div class="pbd-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="pbd-note">Claims: ${esc(PBD_CLAIM.text)}. Never widen a stop. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const INT_P = new Set<keyof PbdParams>(['atrLen', 'minBars', 'maxBars', 'touches', 'impulseBars', 'breakWait', 'maxLossesDay', 'expiryBars']);
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.pbd;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof PbdParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (pk === 'sides') O[pk] = SIDES.some(([s]) => s === el.value) ? el.value : 'both';
      else if (pk === 'tz') {
        if (!tzOk(el.value.trim())) return;
        O[pk] = el.value.trim();
      } else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        O[pk] = INT_P.has(pk) ? Math.max(1, Math.floor(v)) : pk === 'partial' ? Math.min(1, v) : v;
      }
    } else if (k.startsWith('h.')) {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0 || v > 24) return;
      (S.p as unknown as Record<string, number>)[k.slice(2)] = Math.round(v * 60);
    } else if (k.startsWith('sz.')) {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0) return;
      const sk = k.slice(3) as keyof PbdSizing;
      S.sz[sk] = sk === 'contracts' ? Math.max(1, Math.floor(v)) : v;
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else R[k] = el.value;
    changed();
  };
  let btn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    btn?.classList.toggle('pbd-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('pbd-style')) {
    const stl = document.createElement('style');
    stl.id = 'pbd-style';
    stl.textContent = `.pbd-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:400px;max-width:760px}
.pbd-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.pbd-row input[type=number]{width:80px}
.pbd-row select{min-width:150px}
.pbd-chips{justify-content:flex-start;gap:4px 12px}
.pbd-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.pbd-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.pbd-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.pbd-note,.pbd-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.pbd-pass{color:#d1d4dc;font-size:11px}
.pbd-t{border-collapse:collapse;width:100%;font-size:11px}
.pbd-t th,.pbd-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.pbd-t th:first-child,.pbd-t td:first-child{text-align:left}
.pbd-up{color:#26a69a}.pbd-dn{color:#ef5350}
.pbd-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'pbd-ranges',
        title: 'P·b·D Ranges — zones · range trades · confirmed breakouts · false breaks',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'pbd-ranges' } }));

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="pbdRangesBtn" title="P·b·D Ranges (15m): ranges with 3 touches on an edge, shaped P (after a move up), b (after a move down) or D. Range trades at the edges, confirmed breakouts (close outside, pullback, close beyond the breakout candle) and false breaks (close back inside); targets the next zone, the start of the move or the measured move at 1:3 or better; no zones finished in the evening; a break after 3 losses a day. Click again to remove; right-click for settings."><span>🧱</span>P·b·D Ranges</button></div>' +
      '<div class="rcap">P·b·D Ranges</div>';
    pane.append(group);
    btn = group.querySelector('#pbdRangesBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('pbd-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('pbd-on', S.on);
  }
  registerPerfPanel('pbd-ranges', { label: 'P·b·D Ranges', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('pbd-ranges', {
    label: 'P·b·D Ranges',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('pbd-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadPbdRangesUi());
    cache = undefined;
    btn?.classList.toggle('pbd-on', S.on);
    app.dirty = true;
    render();
  });
}
