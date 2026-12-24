/**
 * BOOK PATTERNS on the chart — Indicators & Strategies → BOOK PATTERNS, three separate tools (each its own button):
 *  - "🕯 7 Patterns" (Floyd, "7 Trading Patterns That Can Make You Rich!"): pin bar, inside bar, 2-bar reversal,
 *    failure swing, reversed pivot, naked reversal (trendline), closing price reversal → labels (PIN / IB / 2BR / FS /
 *    PVT / NR / CPR, ×n = confluence), entry / stop / 1 R / 2 R boxes, the failure-swing 1-2-3 and the trendline.
 *    Math: src/indicators/sevenPatterns.ts.
 *  - "🦋 Harmonics" ("Harmonic Trading": AB=CD, Gartley, Bat, Crab, Deep Crab, Butterfly, 5-0, Three Drives, ±3 %):
 *    the X-A-B-C-D legs, the PRZ box (forming = projected, done = reached), ratios + score, entry / stop / T1 .382 AD
 *    / T2 .618 AD. Math: src/indicators/harmonicBook.ts.
 *  - "📐 GUNNER24" (Altmann, GUNNER24 manual): the current setup from the last impulse — origin (Fibonacci count),
 *    5 × 5 squares, time lines every ½ square, 1×1 / 1×2 / 2×1, the blue arc and the five double arcs (Up: 3rd / 5th
 *    red = targets) — with the signals (arc break, recapture, square line break, 1×1 recapture). The square uses the
 *    chart's screen scale frozen per setup (squares look square, p4). Math: src/indicators/gunner24.ts.
 * Each tool has a status card (bottom left, stacked) and alerts to the Signals & Trades log. Closed candles only;
 * nothing is traded.
 *
 * Usage (main.ts): mountBookPatterns({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { G24_ANGLES, G24_ARCS, g24AngleAt, g24ArcAt, G24Result, runGunner24 } from '../indicators/gunner24';
import { HB_NAMES, HbResult, runHarmonics } from '../indicators/harmonicBook';
import { runSevenPatterns, SP_NAMES, SP_PATTERNS, SP_SHORT, SpPattern, SpResult } from '../indicators/sevenPatterns';
import { bsActiveZones, BsResult, runBsTrading, BS_TYPE_NAMES } from '../indicators/bsTrading';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { type DirSource, dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { dirSuffix } from '../notify/dirAlert';
import { onSettingsChanged } from './settingsBus';
import { panelPos } from './panelDrag';

const KEY = 'trademax.bookPatterns.v1';

interface BpUi {
  seven: boolean;
  harm: boolean;
  g24: boolean;
  sp: Record<SpPattern, boolean>;
  spBoxes: number;
  spTrend: boolean;
  spMinConf: number;
  hbSwing: number;
  hbShow: number;
  g24Swing: number;
  g24Minor: boolean;
  /** BS Trading (supply & demand): on, and how many live zones to draw (nearest to price). */
  bs: boolean;
  bsZones: number;
  cards: boolean;
  alerts: boolean;
}
const UI_DEFAULTS: BpUi = {
  seven: false,
  harm: false,
  g24: false,
  sp: { pin: true, inside: true, twobar: true, failure: true, pivot: false, naked: true, cpr: true },
  spBoxes: 2,
  spTrend: false,
  spMinConf: 1,
  hbSwing: 2,
  hbShow: 3,
  g24Swing: 3,
  g24Minor: false,
  bs: false,
  bsZones: 8,
  cards: true,
  alerts: true,
};

/** Each book tool has its own performance panel and trade direction. */
const BP_PANELS = [
  ['bp-seven', '7 Patterns', 'Bottom Right'],
  ['bp-harm', 'Harmonics', 'Middle Right'],
  ['bp-g24', 'GUNNER24', 'Top Right'],
  ['bp-bs', 'BS Trading', 'Bottom Center'],
] as const;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
};
const BUY = '#26a69a', SELL = '#ef5350', GOLD = '#f2b705', BLUE = '#42a5f5', VIOLET = '#ba68c8';
const f2 = (x: number) => (Math.abs(x) >= 1000 ? x.toFixed(2) : Math.abs(x) >= 10 ? x.toFixed(3) : Number(x.toPrecision(6)).toString());

type Bar = { t: number; o: number; h: number; l: number; c: number };

export function mountBookPatterns(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const load = (): BpUi => {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<BpUi>;
      return { ...UI_DEFAULTS, ...raw, sp: { ...UI_DEFAULTS.sp, ...(raw.sp ?? {}) } };
    } catch {
      return { ...UI_DEFAULTS, sp: { ...UI_DEFAULTS.sp } };
    }
  };
  const S: BpUi = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  /** GUNNER24 price-per-bar frozen per setup (symbol | timeframe | impulse end time). */
  const frozenK = new Map<string, number>();
  type Cache = { key: string; bars: Bar[]; sp?: SpResult; hb?: HbResult; g?: G24Result; bs?: BsResult };
  let cache: Cache | undefined;
  let alertedT = 0;
  let lastG24 = '';
  const closedBars = (): Bar[] | undefined => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 40) return undefined;
    return closed.slice(-1500).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  };
  const state = (kScreen: number): Cache | undefined => {
    // Cheap signature from the raw bars first: the 1500-bar copy is only built when something changed.
    const fp = (app.fp?.bars ?? []) as FootprintBar[];
    const nClosed = fp.length - 1;
    if (nClosed < 40) return undefined;
    const lastRaw = fp[nClosed - 1];
    const firstRaw = fp[Math.max(0, nClosed - 1500)];
    const sym = app.feed?.symbol ?? '';
    const tf = app.cfg.timeframeMs;
    const base = `${JSON.stringify(S)}|${sym}|${tf}|${Math.min(1500, nClosed)}|${firstRaw.start}|${lastRaw.start}|${lastRaw.close}`;
    if (!S.g24 && cache?.key === `${base}|0`) return cache;
    const bars = closedBars();
    if (!bars) return undefined;
    const last = bars[bars.length - 1];
    // GUNNER24's k: the frozen value for the current impulse if any, else the screen scale now.
    let gk = 0;
    if (S.g24) {
      const probe = runGunner24(bars, { swingK: S.g24Swing, k: kScreen });
      if (probe.setup) {
        const fk = `${sym}|${tf}|${bars[probe.setup.impulseTo].t}`;
        const k = frozenK.get(fk);
        if (k === undefined) frozenK.set(fk, kScreen);
        gk = k ?? kScreen;
      }
    }
    const key = `${base}|${gk}`;
    if (cache?.key === key) return cache;
    const prev = cache;
    cache = {
      key,
      bars,
      sp: S.seven ? runSevenPatterns(bars, { enabled: S.sp, trendFilter: S.spTrend }) : undefined,
      hb: S.harm ? runHarmonics(bars, { swingK: S.hbSwing }) : undefined,
      g: S.g24 ? runGunner24(bars, { swingK: S.g24Swing, k: gk || kScreen }) : undefined,
      bs: S.bs ? runBsTrading(bars) : undefined,
    };
    if (prev && prev.bars.length && last.t > prev.bars[prev.bars.length - 1].t) fireAlerts(cache);
    return cache;
  };

  // ── Alerts: once per closed live candle ──
  const fireAlerts = (cs: Cache) => {
    const li = cs.bars.length - 1;
    const t = cs.bars[li].t;
    if (!S.alerts || t <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = t;
    const sym = app.feed?.symbol ?? '';
    for (const s of cs.sp?.signals ?? [])
      if (s.i === li && s.confluence >= S.spMinConf)
        app.pushEvent({ ts: Date.now(), level: 'signal', text: `7 Patterns · ${SP_NAMES[s.pat]} ${s.dir === 1 ? 'LONG' : 'SHORT'} · ${sym} · ${s.order === 'stop' ? `stop entry ${f2(s.entry)}` : 'at the next open'} · stop ${f2(s.stop)}${s.confluence > 1 ? ` · confluence ×${s.confluence}` : ''}${dirSuffix(dirOf('bp-seven'), { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2 })}` });
    for (const h of cs.hb?.signals ?? [])
      if (h.entryI === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: `Harmonics · ${h.dir === 1 ? 'bullish' : 'bearish'} ${HB_NAMES[h.pat]} · ${sym} · entry ${f2(h.entry!)} · stop ${f2(h.stop!)} · T1 ${f2(h.t1!)} · T2 ${f2(h.t2!)} · score ${h.score}${dirSuffix(dirOf('bp-harm'), { dir: h.dir, entry: h.entry!, stop: h.stop!, target: h.t2 })}` });
    const g = cs.g;
    for (const s of g?.signals ?? []) if (s.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: `GUNNER24 · ${s.dir === 1 ? 'LONG' : 'SHORT'} · ${sym} · ${s.text} · entry ${f2(s.entry)} · stop ${f2(s.stop)} · target ${f2(s.target)}${dirSuffix(dirOf('bp-g24'), { dir: s.dir, entry: s.entry, stop: s.stop, target: s.target })}` });
    for (const t of cs.bs?.trades ?? [])
      if (t.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: `BS Trading · ${t.side === 1 ? 'BUY at demand' : 'SELL at supply'} · ${sym} · ${t.mode === 'limit' ? 'limit' : 'confirmation'} entry ${f2(t.entry)} · stop ${f2(t.stop)} · T1 ${f2(t.t1)} · score ${t.score}/10${dirSuffix(dirOf('bp-bs'), { dir: t.side, entry: t.entry, stop: t.stop, target: t.withTrend ? t.t2 : t.t1 })}` });
    const gk = g?.setup ? `${g.setup.dir}|${g.setup.oi}` : '';
    if (S.g24 && g?.setup && gk !== lastG24 && lastG24) app.pushEvent({ ts: Date.now(), level: 'info', text: `GUNNER24 · new ${g.setup.dir === 1 ? 'Up' : 'Down'} setup on ${sym} (impulse ${g.setup.nFib} candles)` });
    lastG24 = gk;
  };

  // ── Price-chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if ((!S.seven && !S.harm && !S.g24 && !S.bs) || tr.priceBased) return;
    const fp = (app.fp?.bars ?? []) as FootprintBar[];
    if (fp.length < 3) return;
    // Screen scale: the price per bar that makes a square look square.
    const pxBar = Math.abs(tr.tsToX(fp[fp.length - 1].start) - tr.tsToX(fp[fp.length - 2].start)) || 6;
    const p0 = fp[fp.length - 1].close;
    const pxPrice = Math.abs(tr.pToY(p0) - tr.pToY(p0 + 1)) || 1;
    const cs = state(pxBar / pxPrice);
    if (cs) draw(g, tr, cs);
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, cs: Cache) => {
    const tf = app.cfg.timeframeMs || 60_000;
    const { bars } = cs;
    const li = bars.length - 1;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const xR = tr.plotRight;
    const xT = (i: number) => tr.tsToX(i <= li ? bars[Math.max(0, Math.round(i))].t : bars[li].t + (i - li) * tf);
    const xF = (i: number) => {
      const a = Math.floor(i);
      return xT(a) + (xT(a + 1) - xT(a)) * (i - a);
    };
    const xC = (i: number) => xT(i) + (xT(i + 1) - xT(i)) / 2;
    const yOf = (p: number) => tr.pToY(p);
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : f2(p));
    const firstT = (app.fp?.bars ?? [])[Math.max(0, tr.first)]?.start ?? 0;
    const tag = (txt: string, x: number, y: number, col: string, bg = '#0d1117', align: 'left' | 'right' | 'center' = 'left') => {
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(txt).width + 8;
      const x0 = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
      const yy = Math.max(top + 8, Math.min(bottom - 8, y));
      g.fillStyle = rgba(bg, 0.88);
      g.fillRect(x0, yy - 7, w, 14);
      g.strokeStyle = col;
      g.strokeRect(x0 + 0.5, yy - 6.5, w - 1, 13);
      g.fillStyle = col;
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, x0 + 4, yy + 0.5);
    };
    const line = (x0: number, y0: number, x1: number, y1: number, col: string, dashArr: number[] = [], w = 1) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dashArr);
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
      g.setLineDash([]);
    };
    /** Entry / stop / targets box from x0 to x1. */
    const tradeBox = (id: string, x0: number, x1: number, dir: number, entry: number, stop: number, tg: Array<[number, string]>, result: string, resCol: string) => {
      if (dirFlipped(id)) return;
      const w = Math.max(8, Math.min(xR, x1) - x0);
      const yE = yOf(entry), yS = yOf(stop);
      const yT = yOf(tg[tg.length - 1][0]);
      g.fillStyle = 'rgba(239,68,68,0.14)';
      g.fillRect(x0, Math.min(yE, yS), w, Math.abs(yS - yE));
      g.fillStyle = 'rgba(38,166,154,0.14)';
      g.fillRect(x0, Math.min(yE, yT), w, Math.abs(yT - yE));
      for (const yy of [yE, yS, ...tg.map(([p]) => yOf(p))]) line(x0, Math.round(yy) + 0.5, x0 + w, Math.round(yy) + 0.5, 'rgba(255,255,255,0.65)', [5, 4]);
      const lx = x0 + w + 4 > xR - 120 ? x0 + 2 : x0 + w + 4;
      tag(`Entry ${fmt(entry)}`, lx, yE, '#ffffff');
      tag(`Stop ${fmt(stop)}`, lx, yS + (dir === 1 ? 8 : -8), '#ffffff', '#7f1d1d');
      for (const [p, l] of tg) tag(`${l} ${fmt(p)}`, lx, yOf(p), '#ffffff', '#1b5e20');
      tag(result, x0 + 2, yE + (dir === 1 ? 11 : -11), resCol);
    };
    const resTxt = (o: { r: number; how: string } | undefined, filled: boolean, entry: number, dir: number, stop: number): [string, string] => {
      if (o) return [`${o.r >= 0 ? '+' : ''}${o.r.toFixed(2)}R · ${o.how}`, o.r > 0 ? BUY : o.r < 0 ? SELL : '#9e9e9e'];
      if (!filled) return ['waiting for the entry', GOLD];
      const r = ((bars[li].c - entry) * dir) / (Math.abs(entry - stop) || 1e-9);
      return [`open · ${r >= 0 ? '+' : ''}${r.toFixed(2)}R`, GOLD];
    };
    g.save();
    g.beginPath();
    g.rect(0, top, xR, bottom - top);
    g.clip();
    const cards: Array<{ key: string; rows: Array<[string, string]>; edge: string }> = [];

    // ── GUNNER24 (drawn first: the grid sits under the other layers) ──
    const gr = cs.g;
    if (S.g24 && gr?.setup) {
      const s = gr.setup;
      const pAt = (row: number) => s.op + s.dir * row * s.P;
      const xs = xF(s.oi), xe = xF(s.oi + 5 * s.T);
      for (let r = 0; r <= 5; r++) line(xs, yOf(pAt(r)) + 0.5, xe, yOf(pAt(r)) + 0.5, 'rgba(158,158,158,0.45)');
      for (let c2 = 0; c2 <= 10; c2++) {
        const x = xF(s.oi + (c2 / 2) * s.T);
        line(x + 0.5, yOf(pAt(0)), x + 0.5, yOf(pAt(5)), c2 % 2 ? 'rgba(242,183,5,0.35)' : 'rgba(158,158,158,0.45)', c2 % 2 ? [3, 3] : []);
      }
      g.strokeStyle = 'rgba(158,158,158,0.18)';
      g.lineWidth = 1;
      g.beginPath();
      for (let c2 = 0; c2 < 5; c2++)
        for (let r = 0; r < 5; r++) {
          const x0 = xF(s.oi + c2 * s.T), x1 = xF(s.oi + (c2 + 1) * s.T), y0 = yOf(pAt(r)), y1 = yOf(pAt(r + 1));
          g.moveTo(x0, y0);
          g.lineTo(x1, y1);
          g.moveTo(x0, y1);
          g.lineTo(x1, y0);
        }
      g.stroke();
      for (const an of G24_ANGLES) {
        if (an.minor && !S.g24Minor) continue;
        const iTo = s.oi + Math.min(5, 5 / an.slope) * s.T;
        const col = an.label === '1×1' ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.45)';
        line(xs, yOf(s.op), xF(iTo), yOf(g24AngleAt(s, an.slope, iTo)), col, an.minor ? [2, 3] : [], an.label === '1×1' ? 1.5 : 1);
        tag(an.label, xF(iTo) - 2, yOf(g24AngleAt(s, an.slope, iTo)), col, '#0d1117', 'right');
      }
      G24_ARCS.forEach((arc, ai) => {
        const col = ai === 0 ? BLUE : (ai % 2 === 1) === (s.dir === 1) ? SELL : BUY;
        for (const r of arc.r) {
          g.strokeStyle = rgba(col, ai === 3 || ai === 5 ? 0.95 : 0.6);
          g.lineWidth = ai === 3 || ai === 5 ? 1.8 : 1.2;
          g.beginPath();
          let on = false;
          for (let k = 0; k <= 60; k++) {
            const i = s.oi + (r * s.T * k) / 60;
            const p = g24ArcAt(s, r, i);
            if (p === undefined) continue;
            const x = xF(i), y = yOf(p);
            if (on) g.lineTo(x, y);
            else g.moveTo(x, y);
            on = true;
          }
          g.stroke();
        }
        if (ai > 0) {
          const iL = s.oi + arc.r[0] * s.T * 0.25;
          const pk = g24ArcAt(s, arc.r[0], iL);
          if (pk !== undefined) tag(ai === 3 || ai === 5 ? `${ai} 🎯` : String(ai), xF(iL), yOf(pk), col);
        }
      });
      line(xC(s.oi), yOf(s.op), xC(s.impulseTo), yOf(s.dir === 1 ? bars[s.impulseTo].h : bars[s.impulseTo].l), GOLD, [], 2);
      tag(`G24 ${s.dir === 1 ? 'Up' : 'Down'} start (${s.nFib} candles)`, xC(s.oi) + 4, yOf(s.op) + (s.dir === 1 ? 12 : -12), GOLD);
      for (const sg of gr.signals.slice(-6)) {
        if (bars[Math.min(li, sg.outcome?.exitI ?? li)].t < firstT) continue;
        const col = sg.dir === 1 ? BUY : SELL;
        const y = sg.dir === 1 ? yOf(bars[sg.i].l) + 14 : yOf(bars[sg.i].h) - 14;
        tag(`${sg.dir === 1 ? '▲' : '▼'} ${sg.kind === 'arc-break' ? 'ARC' : sg.kind === 'arc-recapture' ? 'RECAP' : sg.kind === 'horizontal' ? 'LINE' : '1×1'}`, xC(sg.i), y, col, '#0d1117', 'center');
      }
      const last = gr.signals[gr.signals.length - 1];
      if (last && (!last.outcome || last.outcome.exitI >= li - 1)) {
        const [rt, rc] = resTxt(last.outcome, true, last.entry, last.dir, last.stop);
        tradeBox('bp-g24', xT(last.i + 1), last.outcome ? xT(last.outcome.exitI + 1) : xR, last.dir, last.entry, last.stop, [[last.target, 'Target']], rt, rc);
      }
      if (S.cards) {
        const now = gr.now;
        const rows: Array<[string, string]> = [[`📐 GUNNER24 ${s.dir === 1 ? 'Up' : 'Down'} setup · impulse ${s.m} → ${s.nFib} candles (Fibonacci) · square ${s.T.toFixed(1)} bars × ${f2(s.P)}`, s.dir === 1 ? BUY : SELL]];
        if (gr.invalid) rows.push(['   Price came back to the starting point — the setup is INVALID (G9); wait for a new one', SELL]);
        else if (now) rows.push([`   Now: square ${now.col}/${now.row} · ${now.arc} · ${now.above11 ? 'bull' : 'bear'} side of 1×1${now.timeLine ? ' · ON A TIME LINE (turn possible)' : ''}`, '#c9d1d9']);
        if (last) rows.push([`   Last: ${last.text} · entry ${f2(last.entry)} · stop ${f2(last.stop)} · target ${f2(last.target)}${last.outcome ? ` · ${last.outcome.r >= 0 ? '+' : ''}${last.outcome.r.toFixed(2)}R` : ''}`, '#e6e6e6']);
        rows.push([`   Stop of the setup = the starting point ${f2(s.op)} · main targets: the 3rd / 5th double arc on the 1×1`, GOLD]);
        cards.push({ key: 'gunner', rows, edge: GOLD });
      }
    }

    // ── Harmonics ──
    const hb = cs.hb;
    if (S.harm && hb) {
      for (const h of hb.signals.filter((x) => !x.invalidated).slice(-Math.max(1, S.hbShow))) {
        const pts = h.points;
        const lastP = pts[pts.length - 1];
        if (bars[Math.min(li, h.outcome?.exitI ?? li)].t < firstT && bars[lastP.i].t < firstT) continue;
        const col = h.dir === 1 ? BUY : SELL;
        g.fillStyle = rgba(VIOLET, 0.1);
        for (const [a, b, c] of [[0, 1, 2], [2, 3, 4]]) {
          if (pts.length <= c) continue;
          g.beginPath();
          g.moveTo(xC(pts[a].i), yOf(pts[a].p));
          g.lineTo(xC(pts[b].i), yOf(pts[b].p));
          g.lineTo(xC(pts[c].i), yOf(pts[c].p));
          g.closePath();
          g.fill();
        }
        g.strokeStyle = VIOLET;
        g.lineWidth = 1.6;
        g.beginPath();
        pts.forEach((p, k) => (k ? g.lineTo(xC(p.i), yOf(p.p)) : g.moveTo(xC(p.i), yOf(p.p))));
        g.stroke();
        for (let k = 0; k < pts.length; k++) {
          const p = pts[k];
          const nb = pts[k + 1] ?? pts[k - 1];
          tag(p.label, xC(p.i), yOf(p.p) + (p.p >= nb.p ? -10 : 10), VIOLET, '#0d1117', 'center');
        }
        const cI = [...pts].reverse().find((p) => p.label === 'C' || p.label === 'B')?.i ?? lastP.i;
        const x0 = xC(cI), x1 = h.state === 'forming' ? xR : Math.min(xR, xC((h.entryI ?? lastP.i) + 15));
        const y0 = yOf(h.prz[1]), y1 = yOf(h.prz[0]);
        g.fillStyle = rgba(col, h.state === 'forming' ? 0.12 : 0.2);
        g.fillRect(x0, Math.min(y0, y1), x1 - x0, Math.max(2, Math.abs(y1 - y0)));
        g.strokeStyle = rgba(col, 0.8);
        g.setLineDash(h.state === 'forming' ? [4, 3] : []);
        g.strokeRect(x0 + 0.5, Math.min(y0, y1) + 0.5, x1 - x0, Math.max(2, Math.abs(y1 - y0)));
        g.setLineDash([]);
        tag(`${h.dir === 1 ? 'Bullish' : 'Bearish'} ${HB_NAMES[h.pat]}${h.perfect ? ' ★' : ''} · ${h.state === 'forming' ? 'PRZ ahead' : 'PRZ'} ${fmt(h.prz[0])}–${fmt(h.prz[1])} · ${h.score}`, x0 + 2, h.dir === 1 ? Math.max(y0, y1) + 10 : Math.min(y0, y1) - 10, col);
        if (h.entryI !== undefined && h.entry !== undefined && h.stop !== undefined) {
          const [rt, rc] = resTxt(h.outcome, true, h.entry, h.dir, h.stop);
          tradeBox('bp-harm', xT(h.entryI + 1), h.outcome ? xT(h.outcome.exitI + 1) : xR, h.dir, h.entry, h.stop, [[h.t1!, 'T1 .382 AD'], [h.t2!, 'T2 .618 AD']], rt, rc);
        }
      }
      if (S.cards) {
        const cur = [...hb.signals].reverse().find((h) => !h.invalidated);
        const rows: Array<[string, string]> = [];
        if (cur) {
          rows.push([`🦋 ${cur.dir === 1 ? 'Bullish' : 'Bearish'} ${HB_NAMES[cur.pat]}${cur.perfect ? ' ★' : ''} · ${cur.state === 'forming' ? 'forming — PRZ ahead' : 'D in the PRZ'} ${f2(cur.prz[0])}–${f2(cur.prz[1])} · score ${cur.score}`, cur.dir === 1 ? BUY : SELL]);
          rows.push([`   ${cur.ratios}`, '#c9d1d9']);
          if (cur.entry !== undefined) rows.push([`   ${cur.dir === 1 ? 'BUY' : 'SELL'} ${f2(cur.entry)} · stop ${f2(cur.stop!)} · T1 ${f2(cur.t1!)} (.382 AD) · T2 ${f2(cur.t2!)} (.618 AD)${cur.outcome ? ` · ${cur.outcome.r >= 0 ? '+' : ''}${cur.outcome.r.toFixed(2)}R` : ''}`, '#e6e6e6']);
          else rows.push(['   Entry: the first reversal-bar close inside the PRZ (bullish: close > open and > the prior high)', GOLD]);
        } else rows.push(['🦋 Harmonics: no pattern within ±3 % at this swing size — try a smaller swing size in Settings', '#9aa4b2']);
        cards.push({ key: 'harmonics', rows, edge: VIOLET });
      }
    }

    // ── BS Trading: live supply / demand zones (nearest to price), their score, and the trades ──
    const bsr = cs.bs;
    if (S.bs && bsr) {
      const live = bsActiveZones(bsr, bars).slice(0, Math.max(1, S.bsZones));
      for (const z of live) {
        const col = z.side === 1 ? BUY : SELL;
        const x0 = xT(z.baseStart);
        const yP = yOf(z.proximal), yD = yOf(z.distal);
        g.fillStyle = rgba(col, z.fresh ? 0.16 : 0.08);
        g.fillRect(x0, Math.min(yP, yD), xR - x0, Math.max(2, Math.abs(yD - yP)));
        line(x0, Math.round(yP) + 0.5, xR, Math.round(yP) + 0.5, rgba(col, 0.95), [], 1.5);
        line(x0, Math.round(yD) + 0.5, xR, Math.round(yD) + 0.5, rgba(col, 0.6), [4, 3]);
        const sc = z.score ? `${z.score.total}/10` : 'not tested yet';
        const mode = z.entryMode === 'limit' ? ' · LIMIT' : z.entryMode === 'confirm' ? ' · confirm' : '';
        tag(`${z.side === 1 ? 'DEMAND' : 'SUPPLY'} ${z.type}${z.fresh ? ' · fresh' : ` · tested ${z.tests}×`} · ${sc}${mode}`, xR - 4, z.side === 1 ? Math.max(yP, yD) + 9 : Math.min(yP, yD) - 9, col, '#0d1117', 'right');
      }
      const tr = bsr.trades[bsr.trades.length - 1];
      if (tr && bars[Math.min(li, tr.outcome?.exitI ?? li)].t >= firstT) {
        const [rt, rc] = resTxt(tr.outcome, true, tr.entry, tr.side, tr.stop);
        tradeBox('bp-bs', xT(tr.i + 1), tr.outcome ? xT(tr.outcome.exitI + 1) : xR, tr.side, tr.entry, tr.stop, [[tr.t1, 'T1 zone'], ...(tr.withTrend ? ([[tr.t2, 'T2 zone']] as Array<[number, string]>) : [])], rt, rc);
      }
      if (S.cards) {
        const c = bars[li].c;
        const fresh = live.filter((z) => z.fresh);
        const near = fresh[0] ?? live[0];
        const rows: Array<[string, string]> = [];
        if (near) {
          const a = bsr.atr[li] || 1;
          rows.push([`⚖ BS Trading · nearest ${near.side === 1 ? 'DEMAND' : 'SUPPLY'} (${BS_TYPE_NAMES[near.type]}) ${f2(near.proximal)}–${f2(near.distal)} · ${(Math.abs(c - near.proximal) / a).toFixed(1)} ATR away · ${near.fresh ? 'fresh' : `tested ${near.tests}×`} · departure ${near.departure.toFixed(1)}× width`, near.side === 1 ? BUY : SELL]);
          if (near.score) {
            const s = near.score;
            rows.push([`   Score ${s.total}/10 — strength ${s.strength}/2 · R:R ${s.rr}/2 · big picture ${s.bigPicture}/2 · tests ${s.tests}/2 · time ${s.time}/1 · arrival ${s.arrival}/1 → ${near.entryMode === 'limit' ? 'LIMIT order at the proximal line' : near.entryMode === 'confirm' ? 'confirmation entry only' : 'no trade (< 7)'}`, '#c9d1d9']);
          } else rows.push([`   Fresh: ${near.side === 1 ? 'buy limit' : 'sell limit'} at ${f2(near.proximal)}, stop ${f2(near.stop)} beyond the distal — graded (10-point odds enhancers) when price first returns`, GOLD]);
        } else rows.push(['⚖ BS Trading: no live supply / demand zone that left at 2× its width — try a higher timeframe', '#9aa4b2']);
        const done = bsr.trades.filter((t) => t.outcome);
        if (done.length) rows.push([`   Trades on this chart: ${done.length} · win ${Math.round((done.filter((t) => t.outcome!.r > 0).length / done.length) * 100)}% · avg ${(done.reduce((s, t) => s + t.outcome!.r, 0) / done.length).toFixed(2)}R`, '#c9d1d9']);
        cards.push({ key: 'bs', rows, edge: '#26a69a' });
      }
    }

    // ── 7 Patterns ──
    const sp = cs.sp;
    if (S.seven && sp) {
      const vis = sp.signals.filter((s) => s.confluence >= S.spMinConf && bars[s.i].t >= firstT);
      const byBar = new Map<number, typeof vis>();
      for (const s of vis) {
        const k = s.i * 2 + (s.dir === 1 ? 1 : 0);
        byBar.set(k, [...(byBar.get(k) ?? []), s]);
      }
      for (const group of byBar.values()) {
        const s = group[0];
        const col = s.dir === 1 ? BUY : SELL;
        const txt = `${s.dir === 1 ? '▲' : '▼'} ${group.map((x) => SP_SHORT[x.pat]).join('+')}${s.confluence > 1 ? ` ×${s.confluence}` : ''}`;
        tag(txt, xC(s.i), s.dir === 1 ? yOf(bars[s.i].l) + 14 : yOf(bars[s.i].h) - 14, col, '#0d1117', 'center');
        for (const x of group) {
          if (x.pat === 'failure') {
            g.strokeStyle = rgba(col, 0.7);
            g.lineWidth = 1.2;
            g.beginPath();
            x.marks.forEach((m, k) => (k ? g.lineTo(xC(m.i), yOf(m.p)) : g.moveTo(xC(m.i), yOf(m.p))));
            g.stroke();
            for (const m of x.marks) tag(m.label ?? '', xC(m.i), yOf(m.p) + (m.label === '2' ? (x.dir === 1 ? -10 : 10) : x.dir === 1 ? 10 : -10), col, '#0d1117', 'center');
          }
          if (x.line) line(xC(x.line.i0), yOf(x.line.p0), xC(x.line.i1), yOf(x.line.p1), rgba(col, 0.8), [6, 3], 1.4);
        }
      }
      for (const s of sp.signals.filter((x) => !x.cancelled && x.confluence >= S.spMinConf).slice(-Math.max(1, S.spBoxes))) {
        if (bars[Math.min(li, s.outcome?.exitI ?? li)].t < firstT) continue;
        const [rt, rc] = resTxt(s.outcome, s.fillI !== undefined, s.entry, s.dir, s.stop);
        tradeBox('bp-seven', xT(s.fillI ?? s.i + 1), s.outcome ? xT(s.outcome.exitI + 1) : xR, s.dir, s.entry, s.stop, [[s.t1, '1R'], [s.t2, '2R']], rt, rc);
      }
      if (S.cards) {
        const done = sp.signals.filter((s) => s.outcome);
        const per = SP_PATTERNS.filter((p) => S.sp[p])
          .map((p) => {
            const d = done.filter((s) => s.pat === p);
            return d.length ? `${SP_SHORT[p]} ${d.length}× ${(d.reduce((a, s) => a + s.outcome!.r, 0) / d.length).toFixed(2)}R` : '';
          })
          .filter(Boolean);
        const cur = [...sp.signals].reverse().find((s) => !s.cancelled && s.confluence >= S.spMinConf);
        const rows: Array<[string, string]> = [
          [
            `🕯 7 Patterns${cur ? ` · last: ${SP_NAMES[cur.pat]} ${cur.dir === 1 ? 'LONG' : 'SHORT'}${cur.confluence > 1 ? ` (confluence ×${cur.confluence})` : ''} · ${cur.order === 'stop' ? `stop entry ${f2(cur.entry)}` : `at the open ${f2(cur.entry)}`} · stop ${f2(cur.stop)} · 1R ${f2(cur.t1)} · 2R ${f2(cur.t2)}${cur.notes.length ? ` · ${cur.notes.join(' · ')}` : ''}` : ' · no setup yet'}`,
            cur ? (cur.dir === 1 ? BUY : SELL) : '#9aa4b2',
          ],
        ];
        if (per.length) rows.push([`   Results on this chart (avg R; half at 1R, rest at 2R): ${per.join(' · ')}`, '#c9d1d9']);
        cards.push({ key: 'seven', rows, edge: BUY });
      }
    }
    g.restore();

    // ── Status cards: bottom left, stacked upward; long rows wrap ──
    if (cards.length) {
      g.save();
      g.font = '600 10px system-ui, sans-serif';
      const x0 = 56;
      const maxW = Math.max(200, Math.min(xR - x0 - 12, 640)) - 16;
      let yBottom = bottom - 34;
      for (const card of cards) {
        const rows: Array<[string, string]> = [];
        for (const [t, c] of card.rows) {
          const indent = t.startsWith('   ') ? '      ' : '';
          let cur = '';
          for (const word of t.split(' ')) {
            const next = cur ? `${cur} ${word}` : word;
            if (cur && g.measureText(next).width > maxW) {
              rows.push([cur, c]);
              cur = indent + word;
            } else cur = next;
          }
          rows.push([cur, c]);
        }
        const w = Math.min(maxW, Math.max(...rows.map(([t]) => g.measureText(t).width))) + 16;
        const h = rows.length * 13 + 8;
        const yDef = yBottom - h;
        const { x: bx, y: y0 } = panelPos(`bookPatternsMount:${card.key}`, x0, yDef, w, h);
        tr.labels?.reserve({ x: bx, y: y0, w, h });
        g.fillStyle = rgba('#0d1117', 0.9);
        g.fillRect(bx, y0, w, h);
        g.strokeStyle = rgba(card.edge, 0.6);
        g.strokeRect(bx + 0.5, y0 + 0.5, w - 1, h - 1);
        g.textAlign = 'left';
        g.textBaseline = 'middle';
        rows.forEach(([t, c], k) => {
          g.fillStyle = c;
          g.fillText(t, bx + 8, y0 + 10 + k * 13);
        });
        yBottom = yDef - 6; // stacking follows the default spot, not the dragged one
      }
      g.restore();
    }
  };

  // ── Settings window ──
  let bS: HTMLButtonElement | null = null, bH: HTMLButtonElement | null = null, bG: HTMLButtonElement | null = null, bB: HTMLButtonElement | null = null;
  const bodies = new Set<HTMLElement>();
  const render = () => {
    const chk = (k: string, l: string, on: boolean) => `<label class="bp-row"><span>${esc(l)}</span><input type="checkbox" data-bp-f="${k}"${on ? ' checked' : ''}></label>`;
    const numr = (k: string, l: string, v: number, mn: number, mx: number, st: number) => `<label class="bp-row"><span>${esc(l)}</span><input type="number" data-bp-n="${k}" min="${mn}" max="${mx}" step="${st}" value="${v}" style="width:70px"></label>`;
    const html =
      '<div class="bp-win">' +
      '<div class="bp-note">Three separate tools from three books — each button turns its own tool on and off. Where a book is silent (targets, buffers, swing sizes) the defaults are marked in the code. Closed candles only; nothing is traded.</div>' +
      `<div class="bp-h">🕯 7 Patterns (Floyd)</div>${chk('seven', 'On', S.seven)}` +
      SP_PATTERNS.map((p) => chk(`sp.${p}`, `   ${SP_NAMES[p]}${p === 'pivot' ? ' (noisy)' : ''}`, S.sp[p])).join('') +
      chk('spTrend', 'Only with the EMA-50 trend', S.spTrend) +
      numr('spMinConf', 'Minimum confluence (patterns on the same bar ±1)', S.spMinConf, 1, 7, 1) +
      numr('spBoxes', 'Entry / stop boxes for the newest N setups', S.spBoxes, 1, 30, 1) +
      `<div class="bp-h">🦋 Harmonics</div>${chk('harm', 'On', S.harm)}` +
      numr('hbSwing', 'Swing size in ATRs (smaller = more, smaller patterns)', S.hbSwing, 0.5, 8, 0.5) +
      numr('hbShow', 'Show the newest N patterns', S.hbShow, 1, 20, 1) +
      `<div class="bp-h">📐 GUNNER24</div>${chk('g24', 'On', S.g24)}` +
      numr('g24Swing', 'Impulse swing size in ATRs', S.g24Swing, 1, 10, 0.5) +
      chk('g24Minor', 'Also draw the 1×4 and 1×8 angles', S.g24Minor) +
      `<div class="bp-h">⚖ BS Trading (supply &amp; demand)</div>${chk('bs', 'On', S.bs)}` +
      numr('bsZones', 'Draw the nearest N live zones', S.bsZones, 1, 40, 1) +
      '<div class="bp-note">Base + leg-out zones that left at ≥ 2× their width; graded on the first return with the 10-point odds enhancers (9–10 limit, 7–8 confirmation, &lt; 7 no trade); T1 = the nearest opposing zone (≥ 3R). Its numbers are in Indicators → Settings.</div>' +
      '<div class="bp-note">The GUNNER24 square takes the chart scale when the setup is first drawn and keeps it (zooming does not move the squares). Turn GUNNER24 off and on to re-measure.</div>' +
      `<div class="bp-h">All</div>${chk('cards', 'Status cards (bottom left)', S.cards)}${chk('alerts', 'Alerts to the Signals & Trades log', S.alerts)}` +
      '</div>';
    const dirs = BP_PANELS.map(([id, label]) => `<div class="bp-h">${esc(label)}: performance and direction</div>${perfPanelSettingsHtml(id)}`).join('');
    for (const b of bodies) b.innerHTML = html + dirs;
  };
  const changed = () => {
    save();
    cache = undefined;
    app.dirty = true;
    bS?.classList.toggle('bp-on', S.seven);
    bH?.classList.toggle('bp-on', S.harm);
    bG?.classList.toggle('bp-on', S.g24);
    bB?.classList.toggle('bp-on', S.bs);
    render();
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const f = el.dataset.bpF;
    if (f) {
      if (f.startsWith('sp.')) S.sp[f.slice(3) as SpPattern] = el.checked;
      else (S as unknown as Record<string, unknown>)[f] = el.checked;
      if (f === 'g24' && !el.checked) frozenK.clear();
    }
    const n = el.dataset.bpN as keyof BpUi | undefined;
    if (n) {
      const v = Number(el.value);
      if (Number.isFinite(v) && v > 0) (S as unknown as Record<string, unknown>)[n] = v;
    }
    changed();
  };
  if (!document.getElementById('bp-style')) {
    const stl = document.createElement('style');
    stl.id = 'bp-style';
    stl.textContent = `.bp-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:320px;max-width:460px}
.bp-on{background:#26a69a !important;color:#000 !important;border-radius:4px}
.bp-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}.bp-h{font-weight:700;margin-top:6px}
.bp-row{display:flex;gap:6px;align-items:center;justify-content:space-between}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'book-patterns',
        title: '📚 Book patterns — settings',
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

  // ── Ribbon: Indicators & Strategies → BOOK PATTERNS ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="bpSevenBtn" title="Floyd’s 7 trading patterns with entries and stops"><span>🕯</span>7 Patterns</button>' +
      '<button class="rbig" id="bpHarmBtn" title="Harmonic patterns with PRZ, entry, stop and targets"><span>🦋</span>Harmonics</button>' +
      '<button class="rbig" id="bpG24Btn" title="GUNNER24 squares, Gann angles and arcs with signals"><span>📐</span>GUNNER24</button>' +
      '<button class="rbig" id="bpBsBtn" title="Supply &amp; demand zones with odds-enhancer score and targets"><span>⚖</span>BS Trading</button>' +
      '<button class="rbig" id="bpSettingsBtn" title="Book patterns — settings"><span>⚙️</span>Settings</button></div>' +
      '<div class="rcap">BOOK PATTERNS</div>';
    pane.append(group);
    bS = group.querySelector<HTMLButtonElement>('#bpSevenBtn');
    bH = group.querySelector<HTMLButtonElement>('#bpHarmBtn');
    bG = group.querySelector<HTMLButtonElement>('#bpG24Btn');
    bS?.addEventListener('click', () => {
      S.seven = !S.seven;
      changed();
    });
    bH?.addEventListener('click', () => {
      S.harm = !S.harm;
      changed();
    });
    bG?.addEventListener('click', () => {
      S.g24 = !S.g24;
      if (!S.g24) frozenK.clear();
      changed();
    });
    bB = group.querySelector<HTMLButtonElement>('#bpBsBtn');
    bB?.addEventListener('click', () => {
      S.bs = !S.bs;
      changed();
    });
    bB?.classList.toggle('bp-on', S.bs);
    group.querySelector('#bpSettingsBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'book-patterns' } })));
    bS?.classList.toggle('bp-on', S.seven);
    bH?.classList.toggle('bp-on', S.harm);
    bG?.classList.toggle('bp-on', S.g24);
  }
  for (const [id, label, defPos] of BP_PANELS) registerPerfPanel(id, { label, defPos, redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    // The overlay above has just brought the cache up to date.
    if ((!S.seven && !S.harm && !S.g24 && !S.bs) || tr.priceBased || !cache) return;
    const { bars, sp, hb, g: gn, bs } = cache;
    const dir = (trades: DirSource['trades']): DirSource => ({ bars: app.fp?.bars, t: bars, trades });
    if (S.seven && sp) {
      const list = sp.signals.filter((x) => !x.cancelled && x.confluence >= S.spMinConf);
      drawPerfPanel(g, tr, 'bp-seven', '7 PATTERNS', perfOf(sp, () => list.filter((x) => x.outcome).map((x) => ({ dir: x.dir, r: x.outcome!.r }))), {
        dir: dir(() => list.map((x) => dirTrade(x.dir, x.fillI, x.entry, x.stop, x.t2, x.outcome?.exitI, x.outcome?.how === 'time'))),
        visible: () => S.seven,
      });
    }
    if (S.harm && hb) {
      const list = hb.signals.filter((x) => !x.invalidated && x.entryI !== undefined);
      drawPerfPanel(g, tr, 'bp-harm', 'HARMONICS', perfOf(hb, () => list.filter((x) => x.outcome).map((x) => ({ dir: x.dir, r: x.outcome!.r }))), {
        dir: dir(() => list.map((x) => dirTrade(x.dir, x.entryI, x.entry, x.stop, x.t2, x.outcome?.exitI, x.outcome?.how === 'time'))),
        visible: () => S.harm,
      });
    }
    if (S.g24 && gn)
      drawPerfPanel(g, tr, 'bp-g24', 'GUNNER24', perfOf(gn, () => gn.signals.filter((x) => x.outcome).map((x) => ({ dir: x.dir, r: x.outcome!.r }))), {
        dir: dir(() => gn.signals.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.outcome?.exitI, x.outcome?.how === 'time'))),
        visible: () => S.g24,
      });
    if (S.bs && bs)
      drawPerfPanel(g, tr, 'bp-bs', 'BS TRADING', perfOf(bs, () => bs.trades.filter((x) => x.outcome).map((x) => ({ dir: x.side, r: x.outcome!.r }))), {
        dir: dir(() => bs.trades.map((x) => dirTrade(x.side, x.i, x.entry, x.stop, x.withTrend ? x.t2 : x.t1, x.outcome?.exitI, x.outcome?.how === 'time'))),
        visible: () => S.bs,
      });
  };
  registerChartLayer('bookPatterns', {
    label: 'Book patterns (7 Patterns, Harmonics, GUNNER24, BS Trading)',
    isOn: () => S.seven || S.harm || S.g24 || S.bs,
    off: () => {
      S.seven = S.harm = S.g24 = S.bs = false;
      frozenK.clear();
      changed();
    },
  });
  // The Report's ⚙ Inputs rewrote the saved settings (7 Patterns, Harmonics…): reload them in place and redraw, without
  // saving them back.
  onSettingsChanged(KEY, () => {
    Object.assign(S, load());
    cache = undefined;
    app.dirty = true;
    bS?.classList.toggle('bp-on', S.seven);
    bH?.classList.toggle('bp-on', S.harm);
    bG?.classList.toggle('bp-on', S.g24);
    bB?.classList.toggle('bp-on', S.bs);
    render();
  });
}
