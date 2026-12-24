/**
 * SZS Model on the chart: Indicators & Strategies → 📖 SZS Model. Engine: src/indicators/szsModel.ts.
 *
 * "Story · Zone · Strat" (from a trader's video): the session bias from the previous daily + 4H candle (mixed → the
 * weekly / daily structure), daily / 4H body support & resistance ("come back tomorrow" when price is at one), and the
 * intra-session entry — a range with ≥ 2 opposing candles, a convicting close beyond it (≤ 50 % of the range), a dip
 * (the "rubber band"), then the buy / sell stop at the breakout candle's high / low; stop beyond the breakout candle,
 * 1:1 target (or the next 15m / 1H level). Draws the levels, each setup (range box, stop order, entry / SL / TP and
 * the result, or why it was skipped), the session windows, a rules checker and the shared performance panel.
 * Alerts: "SZS Model · SYM · BUY @ … · SL … · TP …" when the stop order fills, and "SZS Model · SYM · LONG setup ·
 * buy stop …" when a breakout closes. Signals only, no orders.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { perfStats } from '../indicators/perfStats';
import { runSzsModel, SZS_DEFAULTS, SZS_WINDOWS, type SzBar, type SzsParams, type SzsResult, type SzsSetup, type SzsWindow } from '../indicators/szsModel';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { panelPos } from './panelDrag';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.szsModel.v1';
export interface SzsModelUi {
  on: boolean;
  p: SzsParams;
  showLevels: boolean;
  /** Daily / 4H level lines drawn (nearest first, each side). */
  maxLevels: number;
  showIntra: boolean;
  showWindows: boolean;
  showSkips: boolean;
  showChecklist: boolean;
  alerts: boolean;
  winColor: string;
  lossColor: string;
  resColor: string;
  supColor: string;
  rangeColor: string;
}
const DEF: SzsModelUi = {
  on: false,
  p: { ...SZS_DEFAULTS, windows: SZS_DEFAULTS.windows.map((w) => ({ ...w })) },
  showLevels: true,
  maxLevels: 3,
  showIntra: false,
  showWindows: true,
  showSkips: false,
  showChecklist: true,
  alerts: true,
  winColor: '#089981',
  lossColor: '#f23645',
  resColor: '#ef9a9a',
  supColor: '#80cbc4',
  rangeColor: '#ffb74d',
};
/** What the video claims (shown next to the measured results). */
export const SZS_CLAIM = '70 %+ win · mostly 1:1';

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
const STATUS_TXT: Record<SzsSetup['status'], string> = {
  waiting: 'stop order waiting',
  open: 'in trade',
  win: 'TP',
  loss: 'SL',
  be: 'BE',
  flat: 'flat (session over)',
  invalid: 'closed back in range',
  expired: 'expired',
  nipple: 'no dip (nipple)',
  skip: 'skipped',
};

export function loadSzsModelUi(): SzsModelUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<SzsModelUi>;
    const p = { ...SZS_DEFAULTS, ...(raw.p ?? {}) } as SzsParams;
    // Windows: keep the four named ones (saved times / switches apply).
    const saved: SzsWindow[] = Array.isArray(raw.p?.windows) ? raw.p!.windows : [];
    p.windows = SZS_WINDOWS.map((w) => {
      const s = saved.find((x) => x?.name === w.name);
      return s && Number.isFinite(s.start) && Number.isFinite(s.end) ? { name: w.name, start: s.start, end: s.end, on: !!s.on } : { ...w };
    });
    if (p.target !== 'level' && p.target !== 'first') p.target = '1r';
    if (p.mixed !== 'skip') p.mixed = 'story';
    if (!Array.isArray(p.levelTfs)) p.levelTfs = [...SZS_DEFAULTS.levelTfs];
    return { ...DEF, ...raw, p };
  } catch {
    return { ...DEF, p: { ...SZS_DEFAULTS, windows: SZS_DEFAULTS.windows.map((w) => ({ ...w })) } };
  }
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountSzsModel(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: SzsModelUi = loadSzsModelUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  const toSz = (b: FootprintBar): SzBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close });

  // ── Engine: rerun when a bar closes ──
  let cache: { key: string; bars: FootprintBar[]; res: SzsResult; closed: number } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 40) return undefined;
    const closed = all.length - 1;
    const key = `${JSON.stringify(S.p)}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${all[closed - 1].start}|${all[closed - 1].close}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const res = runSzsModel(all.slice(0, closed).map(toSz), S.p);
    cache = { key, bars: all, res, closed };
    fireAlerts(res.setups, all, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  /** A breakout (stop order placed) or a fill on the bar that just closed (live only); the first run only records. */
  const fireAlerts = (setups: SzsSetup[], bars: FootprintBar[], closed: number) => {
    const first = !alerted;
    alerted ??= new Set();
    const sym = app.feed?.symbol ?? '';
    const d = decimals();
    for (const s of setups) {
      if (s.status === 'skip') continue;
      const id = `${bars[s.iBreak].start}|${s.dir}`;
      const stages: Array<[string, number]> = [['setup', s.iBreak]];
      if (s.iFill !== undefined) stages.push(['fill', s.iFill]);
      for (const [stage, at] of stages) {
        const k = `${id}|${stage}`;
        if (alerted.has(k)) continue;
        alerted.add(k);
        if (first || !S.alerts || app.replaying || app.status.state !== 'live' || at < closed - 2) continue;
        const text =
          stage === 'fill'
            ? signalLine('SZS Model', sym, s.dir, s.entry, s.stop0, s.target, `${s.window} · 1:${s.rr.toFixed(1)} (${s.targetWhy}) · ${s.bias}`)
            : `SZS Model · ${sym} · ${s.dir === 1 ? 'LONG' : 'SHORT'} setup · ${s.dir === 1 ? 'buy' : 'sell'} stop ${s.trigger.toFixed(d)} · SL ${s.stop0.toFixed(d)} · TP ${s.target.toFixed(d)} · waiting for the dip + break · ${s.window}`;
        app.pushEvent({ ts: Date.now(), level: 'signal', text });
      }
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
    drawChecker(g, tr, c.res);
    const closedTrades = c.res.trades.filter((t) => t.status !== 'open');
    drawPerfPanel(g, tr, 'szs-model', 'SZS MODEL', perfStats(closedTrades.map((t) => ({ dir: t.dir, r: t.r, win: t.status === 'be' ? undefined : t.r > 0 }))), {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.setups.map((x) => dirTrade(x.dir, x.iFill, x.entry, x.stop0, x.target, x.iExit, x.status === 'flat')) },
      visible: () => S.on,
      empty: 'No closed SZS trade on this history',
      extra: [['CLAIMED', SZS_CLAIM]],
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
    const xOf = (i: number) => tr.tsToX(bars[Math.min(i, li)].start);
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

    // ── Session windows (vertical bands over the visible bars) ──
    if (S.showWindows) {
      const wins = S.p.windows.filter((w) => w.on);
      const i0 = Math.max(0, Math.floor(tr.first) - 1);
      const i1 = Math.min(li, Math.ceil(tr.last) + 1);
      g.fillStyle = 'rgba(120,144,156,0.07)';
      if (wins.length && i1 - i0 < 3000) {
        let bandStart = -1;
        for (let i = i0; i <= i1 + 1; i++) {
          let on = false;
          if (i <= i1) {
            const m = nyMin(bars[i].start);
            on = wins.some((w) => m >= w.start && m < w.end);
          }
          if (on && bandStart < 0) bandStart = i;
          if (!on && bandStart >= 0) {
            const x0 = xOf(bandStart) - half;
            const x1 = xOf(i - 1) + half;
            g.fillRect(x0, top, x1 - x0, bottom - top);
            bandStart = -1;
          }
        }
      }
    }

    // ── Daily / 4H (and 15m / 1H) body levels, nearest first ──
    if (S.showLevels) {
      const px = bars[li].close;
      const pick = (tf: number, side: 1 | -1) =>
        res.levels
          .filter((l) => l.tf === tf && l.side === side)
          .sort((a, b) => Math.abs(a.price - px) - Math.abs(b.price - px))
          .slice(0, S.maxLevels);
      const tfs: Array<[number, string, number, number[]]> = [
        [1440, 'D', 1.4, []],
        [240, '4H', 1.1, [6, 3]],
      ];
      if (S.showIntra) for (const m of S.p.levelTfs) tfs.push([m, m >= 60 ? `${m / 60}H` : `${m}m`, 0.8, [2, 3]]);
      for (const [tf, name, w, dash] of tfs)
        for (const side of [1, -1] as const)
          for (const l of pick(tf, side)) {
            const col = side === 1 ? S.resColor : S.supColor;
            seg(tr.tsToX(l.t0), endX, l.price, rgba(col, tf >= 240 ? 0.85 : 0.5), w, dash);
            if (tf >= 240) labels.push({ y: tr.pToY(l.price), text: `${name}${side === 1 ? 'R' : 'S'} ${fmt(l.price)}`, color: col });
          }
    }

    // ── Setups ──
    const firstVis = Math.max(0, Math.floor(tr.first) - 50);
    for (const s of res.setups) {
      if (s.iBreak < firstVis) continue;
      if (s.status === 'skip' && !S.showSkips) continue;
      const xr = xOf(s.iRange) - half;
      const xb = xOf(s.iBreak) + half;
      if (xb < 0 || xr > right) continue;
      const faint = s.status === 'skip' || s.status === 'invalid' || s.status === 'expired' || s.status === 'nipple';
      const yT = tr.pToY(s.rangeTop);
      const yB = tr.pToY(s.rangeBot);
      g.fillStyle = rgba(S.rangeColor, faint ? 0.05 : 0.1);
      g.fillRect(xr, Math.min(yT, yB), xb - xr, Math.abs(yB - yT));
      g.strokeStyle = rgba(S.rangeColor, faint ? 0.35 : 0.8);
      g.lineWidth = 1;
      g.setLineDash(faint ? [2, 3] : []);
      g.strokeRect(xr + 0.5, Math.min(yT, yB) + 0.5, xb - xr - 1, Math.abs(yB - yT));
      g.setLineDash([]);
      const iEnd = s.iExit ?? (s.status === 'waiting' || s.status === 'open' ? li : (s.iFill ?? s.iBreak));
      const xe = xOf(iEnd) + half;
      const yLab = s.dir === 1 ? Math.min(yT, yB) - 14 : Math.max(yT, yB) + 2;
      if (faint) {
        pill(xr, yLab, `${s.dir === 1 ? '▲' : '▼'} ${STATUS_TXT[s.status]}${s.why ? ` — ${s.why}` : ''}`, '#8a93a6');
        seg(xb, xe, s.trigger, 'rgba(176,190,197,.6)', 1, [3, 3]);
        continue;
      }
      if (s.iFill === undefined) {
        // Stop order waiting.
        seg(xb, endX, s.trigger, '#e8ecf4', 1.2, [4, 3]);
        seg(xb, endX, s.stop0, S.lossColor, 1, [4, 3]);
        seg(xb, endX, s.target, S.winColor, 1, [4, 3]);
        labels.push({ y: tr.pToY(s.trigger), text: `${s.dir === 1 ? 'Buy' : 'Sell'} stop ${fmt(s.trigger)}`, color: '#e8ecf4' });
        labels.push({ y: tr.pToY(s.stop0), text: `SL ${fmt(s.stop0)}`, color: S.lossColor });
        labels.push({ y: tr.pToY(s.target), text: `TP ${fmt(s.target)}`, color: S.winColor });
        pill(xr, yLab, `${s.dir === 1 ? '▲' : '▼'} ${s.window} breakout · waiting for the dip + break`, S.rangeColor);
        continue;
      }
      if (dirFlipped('szs-model')) continue;
      // Trade: risk / reward boxes.
      const xf = xOf(s.iFill) - half;
      const yE = tr.pToY(s.entry);
      const yS = tr.pToY(s.stop0);
      const yP = tr.pToY(s.target);
      g.fillStyle = rgba(S.lossColor, 0.14);
      g.fillRect(xf, Math.min(yE, yS), xe - xf, Math.abs(yS - yE));
      g.fillStyle = rgba(S.winColor, 0.14);
      g.fillRect(xf, Math.min(yE, yP), xe - xf, Math.abs(yP - yE));
      seg(xf, xe, s.entry, '#e8ecf4', 1.2, []);
      const out = s.status === 'open' ? 'open' : s.status === 'be' ? 'BE' : `${s.r >= 0 ? '+' : ''}${s.r.toFixed(2)}R`;
      const col = s.r > 0 ? S.winColor : s.r < 0 ? S.lossColor : '#d1d4dc';
      pill(xr, yLab, `${s.dir === 1 ? '▲ Long' : '▼ Short'} · ${s.window} · 1:${s.rr.toFixed(1)} · ${out}${s.sweep ? ' · swept' : ''}`, col);
      if (s.status === 'open') {
        labels.push({ y: yE, text: `Entry ${fmt(s.entry)}`, color: '#e8ecf4' });
        labels.push({ y: yS, text: `SL ${fmt(s.stop0)}`, color: S.lossColor });
        labels.push({ y: yP, text: `TP ${fmt(s.target)}`, color: S.winColor });
      }
    }

    // ── Stage banner ──
    {
      const txt = `SZS · ${res.bias.kind === 'none' ? 'no bias' : `${res.bias.kind} bias`} · ${res.stage}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const x = Math.max(4, right / 2 - w / 2);
      const y = top + 6;
      const col = res.bias.dir === 1 ? S.winColor : res.bias.dir === -1 ? S.lossColor : '#8a93a6';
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
  const checklist = (res: SzsResult): Array<{ t: string; ok: boolean }> => {
    const out: Array<{ t: string; ok: boolean }> = [];
    const b = res.bias;
    out.push({ t: `Story / bias: ${b.text}`, ok: b.dir !== 0 });
    const live = [...res.setups].reverse().find((s) => s.status === 'open' || s.status === 'waiting');
    const last = live ?? [...res.setups].reverse().find((s) => s.status !== 'skip');
    const lastSkip = [...res.setups].reverse().find((s) => s.status === 'skip');
    const d = decimals();
    if (last) {
      out.push({ t: `Range ${last.rangeBot.toFixed(d)}–${last.rangeTop.toFixed(d)} → close ${last.dir === 1 ? 'above' : 'below'} (${last.window} ${last.day})${last.sweep ? ' · range swept first' : ''}`, ok: true });
      out.push({
        t: `${last.dir === 1 ? 'Buy' : 'Sell'} stop ${last.trigger.toFixed(d)} · SL ${last.stop0.toFixed(d)} · TP ${last.target.toFixed(d)} (${last.targetWhy}) · ${STATUS_TXT[last.status]}${last.why && last.status !== 'open' ? ` — ${last.why}` : ''}`,
        ok: last.status === 'open' || last.status === 'waiting' || last.status === 'win',
      });
    }
    if (lastSkip && (!last || lastSkip.iBreak > last.iBreak)) out.push({ t: `Last breakout skipped: ${lastSkip.why}`, ok: false });
    out.push({ t: `Stage: ${res.stage}`, ok: /In trade|Breakout closed/.test(res.stage) });
    out.push({
      t: `Windows (NY): ${
        S.p.windows
          .filter((w) => w.on)
          .map((w) => `${w.name} ${fmtMin(w.start)}–${fmtMin(w.end)}`)
          .join(' · ') || 'none'
      } · zone filter ${S.p.zoneFilter ? 'on' : 'off'}`,
      ok: S.p.windows.some((w) => w.on),
    });
    const tfMin = res.barMs / 60_000;
    if (tfMin > 15) out.push({ t: `Built for 5m / 15m charts (this one is ${tfMin >= 60 ? `${tfMin / 60}H` : `${tfMin}m`})`, ok: false });
    return out;
  };

  /** Rules checker (top right, stacked with the other checklists). */
  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, res: SzsResult) => {
    if (!S.showChecklist) return;
    const head = 'SZS MODEL · Story · Zone · Strat';
    const lines = checklist(res).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'SZS Model',
      head,
      lines.map((l) => l.t),
    ); // the rules go with the Telegram / WhatsApp alerts
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(560, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const { x, y } = panelPos('szsModelMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = S.rangeColor;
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
    const pchk = (k: keyof SzsParams, label: string) => `<label><input type="checkbox" data-szs="p.${k}" ${P[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const pnum = (k: keyof SzsParams, label: string, step: string, min: string, title = '') =>
      `<label class="szs-row"${title ? ` title="${esc(title)}"` : ''}><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-szs="p.${k}" value="${P[k]}"></label>`;
    const psel = (k: keyof SzsParams, label: string, opts: Array<[string, string]>) =>
      `<label class="szs-row"><span>${esc(label)}</span><select data-szs="p.${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(P[k]) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    const chk = (k: keyof SzsModelUi, label: string) => `<label><input type="checkbox" data-szs="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const num = (k: keyof SzsModelUi, label: string, step: string, min: string) => `<label class="szs-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-szs="${k}" value="${S[k]}"></label>`;
    const col = (k: keyof SzsModelUi, label: string) => `<label>${esc(label)} <input type="color" data-szs="${k}" value="${esc(String(S[k]))}"></label>`;
    const wins = P.windows
      .map(
        (w, k) =>
          `<div class="szs-row"><label><input type="checkbox" data-szs="w.${k}.on" ${w.on ? 'checked' : ''}> ${esc(w.name)}</label><span><input type="text" data-szs="w.${k}.start" value="${fmtMin(w.start)}"> – <input type="text" data-szs="w.${k}.end" value="${fmtMin(w.end)}"> NY</span></div>`,
      )
      .join('');
    const d = decimals();
    const fR = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}R`;
    const closed = (res?.trades ?? []).filter((t) => t.status !== 'open');
    const nT = closed.length;
    const won = closed.filter((t) => t.r > 1e-9).length;
    const bes = closed.filter((t) => t.status === 'be').length;
    const net = closed.reduce((a, t) => a + t.r, 0);
    const skipped = (res?.setups ?? []).filter((s) => s.status === 'skip').length;
    const cancelled = (res?.setups ?? []).filter((s) => s.status === 'invalid' || s.status === 'expired' || s.status === 'nipple').length;
    const resultsTable = `<table class="szs-t"><tr><th>Breakouts</th><th>Skipped</th><th>Cancelled</th><th>Trades</th><th>Win</th><th>BE</th><th>Avg R</th><th>Net R</th><th>Claimed</th></tr><tr><td>${res?.setups.length ?? 0}</td><td>${skipped}</td><td>${cancelled}</td><td>${nT}</td><td>${nT ? `${((won / nT) * 100).toFixed(0)}%` : '–'}</td><td>${bes}</td><td>${nT ? fR(net / nT) : '–'}</td><td class="${net >= 0 ? 'szs-up' : 'szs-dn'}">${nT ? fR(net) : '–'}</td><td class="szs-muted">${SZS_CLAIM}</td></tr></table>`;
    const recent = (res?.setups ?? [])
      .filter((s) => s.status !== 'skip')
      .slice(-12)
      .reverse()
      .map(
        (s) =>
          `<tr><td>${esc(s.day)} ${esc(s.window)}</td><td class="${s.dir === 1 ? 'szs-up' : 'szs-dn'}">${s.dir === 1 ? 'Long' : 'Short'}</td><td>${s.entry.toFixed(d)}</td><td>${s.stop0.toFixed(d)}</td><td>${s.target.toFixed(d)}</td><td>1:${s.rr.toFixed(1)}</td><td class="${s.r > 0 ? 'szs-up' : s.r < 0 ? 'szs-dn' : ''}">${s.iFill !== undefined && s.status !== 'open' ? (s.status === 'be' ? 'BE' : fR(s.r)) : esc(STATUS_TXT[s.status])}</td><td class="szs-muted">${esc(s.why ?? s.targetWhy)}</td></tr>`,
      )
      .join('');
    const html = `<div class="szs-win">
<div class="szs-row"><label><input type="checkbox" data-szs="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
<div class="szs-note"><b>Story</b>: previous daily + 4H candle both bullish → longs only (both bearish → shorts); mixed → the weekly structure decides. <b>Zone</b>: support / resistance on candle bodies; no buys at an unbroken daily / 4H resistance (it must close above first). <b>Strat</b> (5m / 15m, in a session window): a range with ≥ 2 opposing candles → a strong close beyond it (≤ 50 % of the range) → a dip → buy stop at the breakout candle's high, stop below its low, 1:1. A close back inside the range cancels it. Mirrored for shorts.</div>
<div class="szs-h">SESSION WINDOWS (breakouts inside)</div>${wins}
<div class="szs-grid2">${pnum('flatAfterMin', 'Flat after the window (min)', '15', '0')}${psel('mixed', 'Mixed bias', [
      ['story', 'Story decides (weekly → daily structure)'],
      ['skip', 'No trade'],
    ])}</div>
<div class="szs-h">STRAT</div>
<div class="szs-grid2">${pnum('minOpp', 'Opposing candles in the range', '1', '1')}${pnum('minRangeBars', 'Range: min candles', '1', '2')}${pnum('maxRangeBars', 'Range: max candles', '1', '3')}${pnum('bodyMin', 'Breakout body (share of candle)', '0.05', '0')}${pnum('maxBreakRange', 'Breakout ≤ × range height (0 = off)', '0.05', '0', 'The video: no more than 50 % of the range')}${pnum('wickMinAtr', 'Dip wick ≥ × ATR (nipple filter)', '0.05', '0')}${pnum('maxWait', 'Candles to wait for the dip + break', '1', '1')}${pnum('stopBufAtr', 'Stop buffer (× ATR)', '0.05', '0')}${pnum('maxRiskAtr', 'Skip stops wider than × ATR (0 = off)', '0.5', '0')}</div>
<div class="szs-h">TARGET &amp; ZONE</div>
<div class="szs-grid2">${psel('target', 'Target', [
      ['1r', '1:1 (R multiple below)'],
      ['level', 'Next 15m / 1H level'],
      ['first', 'Whichever comes first'],
    ])}${pnum('rr', 'R multiple', '0.25', '0.25')}${pnum('minLevelR', 'Level target: at least (R)', '0.25', '0')}${pnum('atLevelAtr', '“At” a daily / 4H level: within × ATR', '0.05', '0')}</div>
<div class="szs-row szs-chips">${pchk('beAt1R', 'Breakeven at 1R (targets beyond 1R)')}${pchk('zoneFilter', 'Zone filter (daily)')}${pchk('useH4Zone', '…and 4H')}</div>
<div class="szs-h">DISPLAY</div>
<div class="szs-row szs-chips">${chk('showLevels', 'Daily / 4H levels')}${chk('showIntra', '15m / 1H levels')}${chk('showWindows', 'Session windows')}${chk('showSkips', 'Skipped breakouts (why)')}${chk('showChecklist', 'Rules checker')}</div>
<div class="szs-grid2">${num('maxLevels', 'Level lines per side / timeframe', '1', '0')}</div>
<div class="szs-row szs-chips">${col('resColor', 'Resistance')}${col('supColor', 'Support')}${col('rangeColor', 'Range')}${col('winColor', 'Target')}${col('lossColor', 'Stop')}</div>
<div class="szs-row"><button type="button" data-open-scan="szs-scan">🔎 Scan many markets</button></div>
${perfPanelSettingsHtml('szs-model')}
${
  res && c
    ? `<div class="szs-h">NOW</div>${checklist(res)
        .map((l) => `<div class="${l.ok ? 'szs-pass' : 'szs-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
<div class="szs-h">RESULTS · loaded history (${c.closed} bars, gross, no costs)</div>${resultsTable}
${recent ? `<table class="szs-t"><tr><th>Session</th><th>Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>R:R</th><th>Result</th><th>Note</th></tr>${recent}</table>` : '<div class="szs-note">No breakout on the loaded history yet.</div>'}`
    : `<div class="szs-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="szs-note">Not automated: the weekly fundamentals, the trader's judgement of a "real" bottom wick (here: ≥ the ATR share above), and partials / trailing. On the fill candle the dip is assumed to come before the break. Daily / 4H candles are UTC-aligned. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.szs;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('w.')) {
      const [, idx, f] = k.split('.');
      const w = S.p.windows[Number(idx)];
      if (!w) return;
      if (f === 'on') w.on = (el as HTMLInputElement).checked;
      else {
        const v = hhmm(el.value);
        if (v === undefined) return;
        if (f === 'start') w.start = v;
        else w.end = v;
      }
    } else if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof SzsParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (pk === 'target') O[pk] = el.value === 'level' || el.value === 'first' ? el.value : '1r';
      else if (pk === 'mixed') O[pk] = el.value === 'skip' ? 'skip' : 'story';
      else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        O[pk] = pk === 'minOpp' || pk === 'minRangeBars' || pk === 'maxRangeBars' || pk === 'maxWait' ? Math.max(1, Math.floor(v)) : v;
      }
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else if (el instanceof HTMLInputElement && el.type === 'number') {
      const v = Number(el.value);
      if (!(Number.isFinite(v) && v >= 0)) return;
      R[k] = v;
    } else R[k] = el.value;
    save();
    cache = undefined;
    btn?.classList.toggle('szs-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('szs-style')) {
    const stl = document.createElement('style');
    stl.id = 'szs-style';
    stl.textContent = `.szs-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:400px;max-width:680px}
.szs-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.szs-row input[type=number]{width:80px}
.szs-row input[type=text]{width:56px}
.szs-row select{min-width:150px}
.szs-chips{justify-content:flex-start;gap:4px 12px}
.szs-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.szs-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.szs-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.szs-note,.szs-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.szs-pass{color:#d1d4dc;font-size:11px}
.szs-t{border-collapse:collapse;width:100%;font-size:11px}
.szs-t th,.szs-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.szs-t th:first-child,.szs-t td:first-child{text-align:left}
.szs-t td:last-child{white-space:normal;text-align:left}
.szs-up{color:#26a69a}.szs-dn{color:#ef5350}
.szs-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'szs-model',
        title: 'SZS Model — Story · Zone · Strat (bias · daily / 4H zones · range breakout + dip)',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'szs-model' } }));

  // ── Ribbon: Indicators & Strategies → SZS Model (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="szsModelBtn" title="SZS: session bias, zones and breakout entry. Right-click: settings."><span>📖</span>SZS Model</button></div>' +
      '<div class="rcap">SZS Model</div>';
    pane.append(group);
    btn = group.querySelector('#szsModelBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('szs-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('szs-on', S.on);
  }
  registerPerfPanel('szs-model', { label: 'SZS Model', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('szs-model', {
    label: 'SZS Model',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('szs-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadSzsModelUi());
    cache = undefined;
    btn?.classList.toggle('szs-on', S.on);
    app.dirty = true;
    render();
  });
}
