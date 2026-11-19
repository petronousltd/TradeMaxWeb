/**
 * Print Pro (Indicators → Order-flow suite → Print Pro): a dollar-delta footprint column per candle.
 *  - Column: one compact label per price row (Δ$, vol$ or bid × ask), red / green by sign, on a dark strip; thin
 *    candle line at the column's left edge; yellow POC tick; labels give way to coloured row ticks when rows get short.
 *  - Big prints: rows at or above the $ threshold get a pill; the bar's max-|Δ$| row a lavender pill.
 *  - Row tooltip (80 ms, anchored to the row): price, Δ, Bid, Ask in $ and units.
 *  - Loupe: click a bar → inspector panel re-aggregated at about range / 16 rows; ← → step bars, + − change the row
 *    size, Esc closes.
 *  - Settings card (bottom-left, collapsible): [Loupe] Follow|Fixed · Big prints $ · Classic/Delta/Volume (hover = help)
 *    · ✎ Draw (drag on the candles — or Shift+drag any time — to highlight an area as the frame) · Hover · Δ hist;
 *    legend line "Print Pro 200 1.00 Ticks [opacity] 1 ⚙ ×".
 *  - Zoomed in (bars ≥ 34 px) Print Pro owns the bar area (the chart's own candles / footprint yield). Zoomed out it is
 *    the candle view: the chart's candles with markers (yellow POC square, lavender largest big print, sign-coloured
 *    other big prints), the cyan Loupe Frame (drag to move, corner / wheel to resize, [ ] zoom, Esc off; Follow tracks
 *    the live bar, Fixed stays) magnified in a docked panel (one footprint column per bar in the frame), and a mini
 *    footprint screen for the candle under the cursor (Hover).
 *  - Delta histogram sub-pane (chart.lowerPane): totalDelta$ per candle, shared x-axis and crosshair.
 * Data: src/indicators/printPro.ts, frame maths src/indicators/loupeFrame.ts.
 *
 * Usage (main.ts): mountPrintPro({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { autoLoupeTicks, barClock, bigValue, buildPrintBar, diagonalImbalance, fmtCompact, parseThreshold, PrintBar, PrintMode, PrintRow } from '../indicators/printPro';
import { frameForZoom, frameFromRect, frameRange, followFrame, LoupeFrame, stepZoom, zoomFactor } from '../indicators/loupeFrame';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';

const KEY = 'trademax.printPro.v1';
const RED = '#ff5c6c';
const GREEN = '#2ee6a0';
const POC = '#f5c542';
const LAV = '#c9b8ff';
const CYAN = '#35b6f0';
/** The app accent (styles.css --accent), for canvas text that matches the card. */
const ACCENT = '#f2b705';
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const MARK_LAV = '#b9a6ff';
/** Bar width (px) from which the number columns are drawn; narrower → candle view. */
const COL_MIN_W = 34;
const MODE_HELP: Record<PrintMode, string> = {
  classic: 'Classic — bid × ask per price row',
  delta: 'Delta — one bar per row: ask minus bid, green when buyers led',
  volume: 'Volume — total traded per price row',
};

interface SymbolSettings {
  mode: PrintMode;
  big: boolean;
  threshold: string;
  loupe: boolean;
  rowTicks: number;
  lookback: number;
  opacity: number;
  units: string;
  collapsed: boolean;
  /** Loupe Frame: true = Follow (tracks the live bar), false = Fixed. */
  follow: boolean;
  /** Mini footprint screen for the candle under the cursor (candle view). */
  hover: boolean;
  /** Delta histogram pane. */
  hist: boolean;
}
const DEFAULTS: SymbolSettings = { mode: 'delta', big: true, threshold: '1M', loupe: true, rowTicks: 1, lookback: 200, opacity: 1, units: '', collapsed: false, follow: false, hover: true, hist: true };

const CSS = `
.pp-card{position:absolute;left:8px;bottom:34px;z-index:6;width:272px;background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:6px;font:12px system-ui,sans-serif;color:var(--text);display:flex;flex-direction:column;gap:6px;box-shadow:0 6px 20px rgba(0,0,0,.45)}
.pp-card.collapsed>:not(.pp-head){display:none}
.pp-head{display:flex;align-items:center;gap:6px;font-weight:600;padding:2px 4px;cursor:grab;user-select:none}
.pp-card.dragging .pp-head{cursor:grabbing}
.pp-head .pp-caret{margin-left:auto;opacity:.7}
.pp-btn{background:#110c0a;border:1px solid var(--border);color:var(--text);border-radius:6px;padding:4px 10px;cursor:pointer;font:12px system-ui,sans-serif}
.pp-btn.on{background:var(--accent);border-color:var(--accent);color:#1a1000}
.pp-row{display:flex;align-items:center;gap:6px}
.pp-row input{width:70px;background:#110c0a;border:1px solid var(--border);color:var(--text);border-radius:6px;padding:4px 6px;font:12px ${MONO};text-align:right}
.pp-seg{display:flex;gap:4px}
.pp-help{width:100%;background:#110c0a;border:1px solid var(--border);border-radius:6px;padding:8px 10px;font:12px system-ui,sans-serif;color:var(--text);line-height:1.45}
.pp-tip{position:fixed;z-index:60;pointer-events:none;background:#15100e;border:1px solid #3a2a20;border-radius:6px;padding:6px 9px;font:12px ${MONO};color:#eadfce;white-space:pre;box-shadow:0 6px 18px rgba(0,0,0,.5)}
.pp-loupe{position:fixed;z-index:55;width:260px;height:420px;background:#15100e;border:1px solid #3a2a20;border-radius:8px;box-shadow:0 10px 28px rgba(0,0,0,.55)}
.pp-loupe canvas{display:block;border-radius:8px}
.pp-leg input[type=range]{width:64px;vertical-align:middle;accent-color:var(--accent)}
.pp-leg b{color:var(--accent);font-weight:600}
.pp-leg .pp-x{cursor:pointer;opacity:.7}
.pp-seg2{display:flex;border:1px solid var(--border);border-radius:6px;overflow:hidden}
.pp-seg2 button{background:#110c0a;border:0;color:var(--text);padding:4px 10px;cursor:pointer;font:12px system-ui,sans-serif}
.pp-seg2 button.on{background:var(--accent);color:#1a1000}
.pp-mtip{position:fixed;z-index:61;pointer-events:none;background:var(--panel);border:1px solid var(--border);border-radius:6px;padding:5px 8px;font:12px system-ui,sans-serif;color:var(--text);max-width:280px}
.pp-dock{position:fixed;z-index:7;background:var(--panel);border:1px solid var(--border);border-radius:8px;box-shadow:0 10px 28px rgba(0,0,0,.55);overflow:hidden}
.pp-dock canvas{display:block}
.pp-hov{position:fixed;z-index:56;pointer-events:none;background:#15100e;border:1px solid #3a2a20;border-radius:8px;box-shadow:0 10px 28px rgba(0,0,0,.55)}
.pp-hov canvas{display:block;border-radius:8px}
`;

export function mountPrintPro(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  // ── Settings (per symbol) ──
  const store = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '{}') as { enabled?: boolean; bySymbol?: Record<string, Partial<SymbolSettings>>; cardPos?: { x: number; y: number } };
    } catch {
      return {};
    }
  })();
  let enabled = !!store.enabled;
  const bySymbol = store.bySymbol ?? {};
  /** Where the settings card was dragged to (px from its host's top-left); unset = docked bottom-left. */
  let cardPos = store.cardPos && Number.isFinite(store.cardPos.x) && Number.isFinite(store.cardPos.y) ? store.cardPos : undefined;
  const sym = () => app.feed?.symbol ?? '_';
  const S = (): SymbolSettings => ({ ...DEFAULTS, ...(bySymbol[sym()] ?? {}) });
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ enabled, bySymbol, cardPos }));
    } catch {
      /* storage unavailable */
    }
  };
  const set = (patch: Partial<SymbolSettings>) => {
    bySymbol[sym()] = { ...S(), ...patch };
    save();
    render();
    app.dirty = true;
  };
  const unitsLabel = () => S().units || (/XA[UG]/i.test(sym()) ? 'oz' : /BTC/i.test(sym()) ? 'BTC' : /ETH/i.test(sym()) ? 'ETH' : 'units');
  const decimals = () => (app.grid ? Math.max(0, -Math.floor(Math.log10(app.grid.rowSize) + 1e-9)) : 2);

  // ── Data: Print bars per footprint bar (closed bars cached; the live bar rebuilt each frame) ──
  let cacheFp: unknown;
  let cacheTicks = 0;
  const cache = new Map<number, PrintBar>();
  /** Tick rows per label row in use: the setting, raised (1, 2, 3, 4, 5, 10, 20…) until a row is ≥ 11 px tall. */
  let effTicks = 1;
  const NICE = [1, 2, 3, 4, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
  const printOf = (b: FootprintBar, live: boolean): PrintBar => {
    const k = effTicks;
    if (cacheFp !== app.fp || cacheTicks !== k) {
      cache.clear();
      cacheFp = app.fp;
      cacheTicks = k;
    }
    if (live) return buildPrintBar(b, app.grid!, k);
    let p = cache.get(b.start);
    if (!p) cache.set(b.start, (p = buildPrintBar(b, app.grid!, k)));
    return p;
  };
  /** Print bars at a given row size (markers, histogram totals, docked panel); closed bars cached by start + size. */
  let tickFp: unknown;
  const tickCache = new Map<string, PrintBar>();
  const printAt = (b: FootprintBar, k: number, live: boolean): PrintBar => {
    if (tickFp !== app.fp) {
      tickCache.clear();
      tickFp = app.fp;
    }
    if (live) return buildPrintBar(b, app.grid!, k);
    const key = `${b.start}|${k}`;
    let p = tickCache.get(key);
    if (!p) {
      if (tickCache.size > 4000) tickCache.clear();
      tickCache.set(key, (p = buildPrintBar(b, app.grid!, k)));
    }
    return p;
  };
  const fpBars = (): FootprintBar[] => (app.fp?.bars ?? []) as FootprintBar[];
  let startsCache: { n: number; first: number; last: number; starts: number[] } | undefined;
  const startsOf = (): number[] => {
    const bs = fpBars();
    const c = startsCache;
    if (c && c.n === bs.length && c.first === bs[0]?.start && c.last === bs[bs.length - 1]?.start) return c.starts;
    const starts = bs.map((b) => b.start);
    startsCache = { n: bs.length, first: bs[0]?.start, last: bs[bs.length - 1]?.start, starts };
    return starts;
  };
  const fpIndexByStart = (t: number): number => {
    const bs = fpBars();
    let lo = 0;
    let hi = bs.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (bs[m].start === t) return m;
      if (bs[m].start < t) lo = m + 1;
      else hi = m - 1;
    }
    return -1;
  };

  // ── Overlay: the columns ──
  type Hit = { fpIndex: number; x0: number; x1: number; rows: Array<{ r: PrintRow; y0: number; y1: number }>; approx: boolean };
  let hits: Hit[] = [];
  let dead = false;
  // Columns own the bar area only when zoomed in enough for numbers (last frame's bar width).
  let viewCols = true;
  chart.claim('footprint', 'printPro', () => enabled && !dead && !!app.fp && !!app.grid && (chart.transform?.barW ?? COL_MIN_W) >= COL_MIN_W);
  const prev = chart.overlay;
  chart.overlay = (g, t) => {
    prev?.(g, t);
    hits = [];
    if (dead || !enabled || !app.fp || !app.grid || t.priceBased) return;
    const s = S();
    const series = t.series ?? [];
    const bs = fpBars();
    if (!series.length || !bs.length) return;
    const thr = parseThreshold(s.threshold) ?? 1e6;
    const bw = t.barW ?? Math.max(1, t.barIndexToX(t.first + 1) - t.barIndexToX(t.first));
    viewCols = bw >= COL_MIN_W;
    if (!viewCols) {
      drawCandleView(g, t, s, thr);
      syncDock(t);
      return;
    }
    frameRect = undefined;
    syncDock(t);
    // Readable rows like the reference: merge tick rows until a label row is at least 11 px tall.
    const ref = (series[Math.min(series.length - 1, t.last)] as { close?: number }).close ?? 0;
    const tickPx = Math.abs(t.pToY(ref) - t.pToY(ref + app.grid.rowSize));
    const needK = tickPx > 0 ? NICE.find((n) => n >= s.rowTicks && n * tickPx >= 11) ?? NICE[NICE.length - 1] : s.rowTicks;
    if (needK !== effTicks) {
      effTicks = needK;
      renderLegend();
    }
    const top = t.priceTop ?? 0;
    g.save();
    g.beginPath();
    g.rect(0, top, t.plotRight, t.priceBottom - top);
    g.clip();
    const minIdx = Math.max(t.first, series.length - Math.max(1, s.lookback));
    for (let i = minIdx; i <= t.last; i++) {
      const fi = fpIndexByStart((series[i] as { start: number }).start);
      if (fi < 0) continue;
      const pb = printOf(bs[fi], fi === bs.length - 1);
      const cx = t.barIndexToX(i);
      const x0 = cx - bw / 2 + 1;
      const x1 = cx + bw / 2 - 1;
      const w = x1 - x0;
      // Candle line at the left edge: wick high→low 1 px, body open→close 2 px.
      g.fillStyle = pb.close >= pb.open ? GREEN : RED;
      const yH = t.pToY(pb.high);
      const yL = t.pToY(pb.low);
      g.fillRect(Math.round(x0), Math.min(yH, yL), 1, Math.max(1, Math.abs(yL - yH)));
      const yO = t.pToY(pb.open);
      const yC = t.pToY(pb.close);
      g.fillRect(Math.round(x0) - 0.5, Math.min(yO, yC), 2, Math.max(1, Math.abs(yC - yO)));
      if (!pb.rows.length) continue;
      const half = app.grid.rowSize / 2;
      const rowsGeo = pb.rows.map((r) => ({ r, y0: t.pToY(r.hi + half), y1: t.pToY(r.lo - half) }));
      hits.push({ fpIndex: fi, x0, x1, rows: rowsGeo, approx: pb.approx });
      const rowH = Math.abs(rowsGeo[0].y1 - rowsGeo[0].y0);
      // Candle-history bars (no trades: volume spread over the range, buy / sell estimated) are drawn dimmed.
      g.globalAlpha = s.opacity * (pb.approx ? 0.45 : 1);
      const maxVol = Math.max(...pb.rows.map((r) => r.vol$), 1);
      const imb = s.mode === 'classic' ? diagonalImbalance(pb.rows) : [];
      const small = rowH < 9 || w < 26;
      const fs = Math.max(7, Math.min(11, Math.floor(rowH * 0.8)));
      g.font = `${fs}px ${MONO}`;
      g.textBaseline = 'middle';
      g.textAlign = 'left';
      // Reference layout: numbers left-aligned just right of the candle line, on a narrow strip that hugs them.
      const label = (r: PrintRow) =>
        s.mode === 'volume' ? fmtCompact(r.vol$, false) : s.mode === 'classic' ? `${fmtCompact(r.bid$, false)}×${fmtCompact(r.ask$, false)}` : fmtCompact(r.delta$);
      const textW = small ? 6 : Math.max(...pb.rows.map((r) => g.measureText(label(r)).width));
      const colW = Math.min(w - 3, textW + 16);
      const xt = x0 + 9;
      g.fillStyle = 'rgba(21,16,14,0.75)';
      g.fillRect(x0 + 3, Math.min(yH, yL) - 1, colW, Math.abs(yL - yH) + 2);
      rowsGeo.forEach(({ r, y0, y1 }, k) => {
        const yt = Math.min(y0, y1);
        const h = Math.max(1, Math.abs(y1 - y0));
        const ym = yt + h / 2;
        const neg = s.mode !== 'volume' && r.delta$ < 0;
        const signCol = s.mode === 'volume' ? '#eadfce' : neg ? RED : GREEN;
        if (k === pb.poc) {
          g.fillStyle = POC;
          g.fillRect(x0 + 3, ym - 1.5, 3, 3);
        }
        if (small) {
          g.fillStyle = s.mode === 'volume' ? `rgba(220,226,236,${0.2 + 0.8 * (r.vol$ / maxVol)})` : signCol;
          g.fillRect(x0 + 7, yt + (h > 3 ? 0.5 : 0), Math.max(2, Math.min(4, w * 0.15)), Math.max(1, h - 1));
          return;
        }
        if (s.mode === 'classic' && imb[k]) {
          g.fillStyle = imb[k] === 'buy' ? 'rgba(46,230,160,0.18)' : 'rgba(255,92,108,0.18)';
          g.fillRect(x0 + 6, yt + 0.5, colW - 3, h - 1);
        }
        const big = !pb.approx && s.big && s.mode !== 'classic' && bigValue(r, s.mode) >= thr;
        const isMax = k === pb.maxAbs;
        if (s.mode === 'classic') {
          const b = fmtCompact(r.bid$, false);
          const a = fmtCompact(r.ask$, false);
          const tb = g.measureText(b).width;
          const tx = g.measureText('×').width;
          g.fillStyle = RED;
          g.fillText(b, xt, ym + 0.5);
          g.fillStyle = '#7d6b57';
          g.fillText('×', xt + tb, ym + 0.5);
          g.fillStyle = GREEN;
          g.fillText(a, xt + tb + tx, ym + 0.5);
          return;
        }
        const text = label(r);
        if (big) {
          const tw = g.measureText(text).width + 8;
          const ph = Math.min(h - 1, fs + 4);
          g.fillStyle = isMax ? LAV : neg ? 'rgba(255,92,108,0.85)' : 'rgba(46,230,160,0.85)';
          g.beginPath();
          g.roundRect(xt - 4, ym - ph / 2, tw, ph, 3);
          g.fill();
          g.strokeStyle = isMax ? '#e5dcff' : neg ? RED : GREEN;
          g.lineWidth = 1;
          g.stroke();
          g.fillStyle = isMax ? (neg ? '#9b1023' : '#05603f') : '#0e0a09';
        } else g.fillStyle = s.mode === 'volume' ? `rgba(220,226,236,${0.35 + 0.65 * (r.vol$ / maxVol)})` : signCol;
        g.fillText(text, xt, ym + 0.5);
      });
      g.globalAlpha = 1;
    }
    g.restore();
  };

  // ── Candle view: markers + Loupe Frame ──
  const drawCandleView = (g: CanvasRenderingContext2D, t: ChartTransform, s: SymbolSettings, thr: number) => {
    const series = t.series ?? [];
    const bs = fpBars();
    const top = t.priceTop ?? 0;
    g.save();
    g.beginPath();
    g.rect(0, top, t.plotRight, t.priceBottom - top);
    g.clip();
    const bw = t.barW ?? 6;
    const sz = Math.max(2, Math.min(4, Math.floor(bw * 0.6)));
    const sq = (x: number, y: number, size: number, color: string) => {
      g.fillStyle = color;
      g.fillRect(Math.round(x - size / 2), Math.round(y - size / 2), size, size);
    };
    const mode: PrintMode = s.mode === 'volume' ? 'volume' : 'delta';
    const minIdx = Math.max(t.first, series.length - Math.max(1, s.lookback));
    for (let i = minIdx; i <= t.last; i++) {
      const fi = fpIndexByStart((series[i] as { start: number }).start);
      if (fi < 0 || bs[fi].approx) continue; // candle-history bars have no real prints
      const pb = printAt(bs[fi], 1, fi === bs.length - 1);
      if (pb.poc < 0) continue;
      const cx = t.barIndexToX(i);
      let bigMax = -1;
      const bigs: number[] = [];
      if (s.big)
        pb.rows.forEach((r, k) => {
          const v = bigValue(r, mode);
          if (v < thr) return;
          bigs.push(k);
          if (bigMax < 0 || v > bigValue(pb.rows[bigMax], mode)) bigMax = k;
        });
      for (const k of bigs) if (k !== bigMax) sq(cx, t.pToY(pb.rows[k].price), Math.max(2, sz - 1), pb.rows[k].delta$ < 0 ? RED : GREEN);
      sq(cx, t.pToY(pb.rows[pb.poc].price), sz, POC);
      if (bigMax >= 0) sq(cx, t.pToY(pb.rows[bigMax].price), sz, MARK_LAV);
    }
    if (s.loupe) drawFrame(g, t);
    else frameRect = undefined;
    g.restore();
  };

  let frame: LoupeFrame | undefined;
  let frameBars = 6;
  /** Set once the user drags / resizes / zooms the frame; until then it sits on the live bar (history may still load). */
  let framePlaced = false;
  let frameRect: { x0: number; y0: number; x1: number; y1: number } | undefined;
  let lastT: ChartTransform | undefined;
  type FDrag = { mode: 'move' | 'tl' | 'tr' | 'bl' | 'br' | 'draw'; sx: number; sy: number; f0?: LoupeFrame; r0: { x0: number; y0: number; x1: number; y1: number } };
  /** Draw armed (card ✎ Draw): the next left-drag on the candles draws a new frame. Shift+drag draws any time. */
  let drawArmed = false;
  /** Pointer inside the price pane of the candle view (where a frame can be drawn). */
  const inPricePlot = (x: number, y: number) => {
    const t = chart.transform;
    return !!t && !viewCols && x >= 0 && x < t.plotRight && y >= (t.priceTop ?? 0) && y <= t.priceBottom;
  };
  let fdrag: FDrag | undefined;
  const drawFrame = (g: CanvasRenderingContext2D, t: ChartTransform) => {
    const bs = fpBars();
    if (!bs.length || !app.grid) return void (frameRect = undefined);
    lastT = t;
    const starts = startsOf();
    const live = bs.length - 1;
    if (!frame) {
      const px = bs[live].close;
      const half = 30 * t.pricePerPx;
      frame = followFrame({ t0: starts[Math.max(0, live - frameBars + 1)], bars: frameBars, hi: px + half, lo: px - half }, starts, live, px);
    } else if ((S().follow || !framePlaced) && !fdrag) frame = followFrame({ ...frame, bars: frameBars }, starts, live, bs[live].close);
    const rg = frameRange(frame, starts);
    if (!rg) return void (frameRect = undefined);
    const tf = app.cfg.timeframeMs;
    const xa = t.tsToX(bs[rg[0]].start);
    const xb = t.tsToX(bs[rg[1]].start + tf);
    const ya = t.pToY(frame.hi);
    const yb = t.pToY(frame.lo);
    frameRect = { x0: xa, y0: Math.min(ya, yb), x1: xb, y1: Math.max(ya, yb) };
    const { x0: a, y0: b, x1: c, y1: d } = frameRect;
    g.fillStyle = 'rgba(53,182,240,0.12)';
    g.fillRect(a, b, c - a, d - b);
    g.strokeStyle = CYAN;
    g.lineWidth = 3;
    g.lineCap = 'square';
    const arm = Math.max(3, Math.min(10, (c - a) / 2, (d - b) / 2));
    g.beginPath();
    g.moveTo(a, b + arm);
    g.lineTo(a, b);
    g.lineTo(a + arm, b);
    g.moveTo(c - arm, b);
    g.lineTo(c, b);
    g.lineTo(c, b + arm);
    g.moveTo(c, d - arm);
    g.lineTo(c, d);
    g.lineTo(c - arm, d);
    g.moveTo(a + arm, d);
    g.lineTo(a, d);
    g.lineTo(a, d - arm);
    g.stroke();
  };
  const framePart = (x: number, y: number): FDrag['mode'] | undefined => {
    const r = frameRect;
    if (!r || viewCols || !enabled || !S().loupe) return undefined;
    const near = (a: number, b: number) => Math.abs(a - b) <= 7;
    if (near(x, r.x0) && near(y, r.y0)) return 'tl';
    if (near(x, r.x1) && near(y, r.y0)) return 'tr';
    if (near(x, r.x0) && near(y, r.y1)) return 'bl';
    if (near(x, r.x1) && near(y, r.y1)) return 'br';
    return x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1 ? 'move' : undefined;
  };
  /** Keeps a frame at least 1 bar × 2 ticks. */
  const sane = (f: LoupeFrame): LoupeFrame => {
    const minSpan = 2 * (app.grid?.rowSize ?? 0.01);
    if (f.hi - f.lo >= minSpan) return f;
    const mid = (f.hi + f.lo) / 2;
    return { ...f, hi: mid + minSpan / 2, lo: mid - minSpan / 2 };
  };

  // ── Docked loupe panel ──
  const dock = document.createElement('div');
  dock.className = 'pp-dock';
  dock.hidden = true;
  const dc = document.createElement('canvas');
  dock.append(dc);
  document.body.append(dock);
  /** Height reserved under the price pane (chart.lowerPane) for the Δ histogram; height of the floating dock. */
  let histH = 0;
  let dockH = 0;
  const D_HEAD = 26;
  const D_FOOT = 20;
  const D_GUT = 62;
  let dockSig = '';
  let dockHover: { x: number; y: number } | undefined;
  let dockRows: Array<{ r: PrintRow; fi: number; x0: number; x1: number; y0: number; y1: number }> = [];
  let dockZoom = 1;
  let dockBodyH = 180;
  /** The panel floats next to the frame and shows only while the frame is in use: pointer on the frame or the panel,
   *  a drag / resize / draw, or a short linger after (so you can move onto it). */
  let frameHot = false;
  let dockUntil = 0;
  let lingerT: ReturnType<typeof setTimeout> | undefined;
  const dockWanted = () => !!fdrag || !!dockHover || frameHot || Date.now() < dockUntil;
  const linger = (ms = 1500) => {
    dockUntil = Date.now() + ms;
    clearTimeout(lingerT);
    lingerT = setTimeout(() => lastT && syncDock(lastT), ms + 30);
    if (lastT) syncDock(lastT);
  };
  const syncDock = (t: ChartTransform) => {
    const c = canvas();
    const show = enabled && !dead && S().loupe && !viewCols && !!frameRect && !!frame && !!c && !!app.grid && dockH > 0 && dockWanted();
    if (!show) {
      if (!dock.hidden) (dock.hidden = true), hideTip();
      return;
    }
    // Floats beside the frame: under it when there is room in the price pane, else above it, else at the pane's foot.
    const cr = c!.getBoundingClientRect();
    const fr = frameRect!;
    const w = Math.max(240, Math.min(760, Math.round(t.plotRight - 8)));
    const left = cr.left + Math.max(4, Math.min(Math.min(fr.x0, fr.x1), t.plotRight - 4 - w));
    const paneTop = cr.top + (t.priceTop ?? 0);
    const paneBot = cr.top + t.priceBottom;
    const below = cr.top + Math.max(fr.y0, fr.y1) + 10;
    const above = cr.top + Math.min(fr.y0, fr.y1) - 10 - dockH;
    const topPx = Math.round(below + dockH <= paneBot ? below : above >= paneTop ? above : Math.max(paneTop, paneBot - dockH - 4));
    dock.style.left = `${Math.round(left)}px`;
    dock.style.top = `${topPx}px`;
    dock.style.width = `${w}px`;
    dock.style.height = `${dockH}px`;
    dock.hidden = false;
    const bs = fpBars();
    const lb = bs[bs.length - 1];
    const sig = [w, dockH, JSON.stringify(frame), frameRect!.y1 - frameRect!.y0, lb?.start, lb?.close, lb?.levels.size, (lb as { volume?: number } | undefined)?.volume, dockHover?.x, dockHover?.y, S().mode, S().threshold, S().big].join('|');
    if (sig === dockSig) return;
    dockSig = sig;
    requestAnimationFrame(() => drawDock(w));
  };
  const drawDock = (w: number) => {
    if (dock.hidden || !frame || !frameRect || !app.grid) return;
    const grid = app.grid;
    const s = S();
    const bs = fpBars();
    const rg = frameRange(frame, startsOf());
    if (!rg) return;
    const [i0, i1] = rg;
    const d = window.devicePixelRatio || 1;
    const W = w - 2;
    const H = dockH - 2;
    dc.width = Math.round(W * d);
    dc.height = Math.round(H * d);
    dc.style.width = `${W}px`;
    dc.style.height = `${H}px`;
    const g = dc.getContext('2d')!;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    const bodyTop = D_HEAD;
    const bodyBot = H - D_FOOT;
    const BH = bodyBot - bodyTop;
    // Rows: the frame's tick rows, merged (NICE steps) until a panel row is at least 13 px.
    const rHi = grid.row(frame.hi);
    const rLo = grid.row(frame.lo);
    const n = Math.max(1, rHi - rLo + 1);
    const k = NICE.find((q) => BH / Math.ceil(n / q) >= 13) ?? NICE[NICE.length - 1];
    const mHi = Math.floor(rHi / k);
    const mLo = Math.floor(rLo / k);
    const m = mHi - mLo + 1;
    const rh = BH / m;
    const framePx = Math.max(1, frameRect.y1 - frameRect.y0);
    dockZoom = zoomFactor(rh, framePx / m);
    dockBodyH = BH;
    const pTop = grid.price(mHi * k + k - 1) + grid.rowSize / 2;
    const pBot = grid.price(mLo * k) - grid.rowSize / 2;
    const yOf = (p: number) => bodyTop + ((pTop - p) / Math.max(1e-12, pTop - pBot)) * BH;
    const nb = i1 - i0 + 1;
    const colW = Math.min(150, (W - D_GUT - 6) / nb);
    const thr = parseThreshold(s.threshold) ?? 1e6;
    dockRows = [];
    let hovRow: PrintRow | undefined;
    let hovFi = i1;
    const fs = Math.max(9, Math.min(12, Math.floor(rh * 0.62)));
    g.textBaseline = 'middle';
    g.save();
    g.beginPath();
    g.rect(D_GUT - 2, bodyTop, W - D_GUT + 2, BH);
    g.clip();
    for (let j = 0; j < nb; j++) {
      const fi = i0 + j;
      const b = bs[fi];
      const pb = printAt(b, k, fi === bs.length - 1);
      const x0 = D_GUT + j * colW;
      const x1 = x0 + colW - 4;
      if (dockHover && dockHover.x >= x0 && dockHover.x < x0 + colW) hovFi = fi;
      g.globalAlpha = pb.approx ? 0.45 : 1;
      g.fillStyle = 'rgba(21,16,14,0.8)';
      g.fillRect(x0, bodyTop, colW - 4, BH);
      // Candle line on the column's left edge.
      g.fillStyle = b.close >= b.open ? GREEN : RED;
      g.fillRect(Math.round(x0 + 3), Math.min(yOf(b.high), yOf(b.low)), 1, Math.max(1, Math.abs(yOf(b.low) - yOf(b.high))));
      g.fillRect(Math.round(x0 + 2), Math.min(yOf(b.open), yOf(b.close)), 3, Math.max(1, Math.abs(yOf(b.close) - yOf(b.open))));
      g.font = `${fs}px ${MONO}`;
      g.textAlign = 'left';
      const xt = x0 + 10;
      pb.rows.forEach((r, ri) => {
        if (r.row > mHi || r.row < mLo) return;
        const yt = bodyTop + (mHi - r.row) * rh;
        const ym = yt + rh / 2;
        dockRows.push({ r, fi, x0, x1, y0: yt, y1: yt + rh });
        const hot = !!dockHover && dockHover.x >= x0 && dockHover.x < x0 + colW && dockHover.y >= yt && dockHover.y < yt + rh;
        if (hot) hovRow = r;
        const neg = s.mode !== 'volume' && r.delta$ < 0;
        const text = s.mode === 'volume' ? fmtCompact(r.vol$, false) : s.mode === 'classic' ? `${fmtCompact(r.bid$, false)}×${fmtCompact(r.ask$, false)}` : fmtCompact(r.delta$);
        const isMax = ri === pb.maxAbs && !pb.approx;
        const big = !pb.approx && s.big && s.mode !== 'classic' && bigValue(r, s.mode) >= thr;
        if (ri === pb.poc) {
          g.fillStyle = POC;
          g.fillRect(x0 + 6, ym - 1.5, 3, 3);
        }
        if (isMax || big) {
          const tw = g.measureText(text).width + 10;
          const ph = Math.min(rh - 2, fs + 5);
          g.fillStyle = isMax ? LAV : neg ? 'rgba(255,92,108,0.85)' : 'rgba(46,230,160,0.85)';
          g.beginPath();
          g.roundRect(xt - 5, ym - ph / 2, Math.min(tw, x1 - xt + 5), ph, 3);
          g.fill();
          g.fillStyle = isMax ? (neg ? '#9b1023' : '#05603f') : '#0e0a09';
        } else g.fillStyle = s.mode === 'volume' ? '#eadfce' : neg ? RED : GREEN;
        g.fillText(text, xt, ym + 0.5);
        if (hot) {
          g.strokeStyle = CYAN;
          g.lineWidth = 1.5;
          g.strokeRect(x0 + 1, yt + 1, colW - 6, rh - 2);
        }
      });
      g.globalAlpha = 1;
    }
    if (!dockRows.length) {
      g.fillStyle = '#a8957d';
      g.font = '12px system-ui, sans-serif';
      g.textAlign = 'center';
      g.fillText('No prints inside the frame — drag it onto the candles (or switch to Follow)', (D_GUT + W) / 2, bodyTop + BH / 2);
    }
    g.restore();
    // Header: bar clock + price under the cursor · zoom.
    const hb = bs[hovFi];
    const isLive = hovFi === bs.length - 1;
    const elapsed = isLive ? Math.min(Date.now(), hb.start + app.cfg.timeframeMs) - hb.start : app.cfg.timeframeMs;
    const dec = decimals();
    const curP = dockHover && dockHover.y >= bodyTop && dockHover.y <= bodyBot ? pTop - ((dockHover.y - bodyTop) / BH) * (pTop - pBot) : (frame.hi + frame.lo) / 2;
    g.font = `600 12px ${MONO}`;
    g.textAlign = 'left';
    g.fillStyle = '#eadfce';
    g.fillText(barClock(elapsed), 10, D_HEAD / 2 + 1);
    g.fillStyle = '#eadfce';
    g.fillText(curP.toFixed(dec), 68, D_HEAD / 2 + 1);
    g.textAlign = 'right';
    g.fillStyle = ACCENT;
    g.fillText(`${dockZoom.toFixed(1)}x`, W - 10, D_HEAD / 2 + 1);
    // Left gutter: the hovered row's Δ in $ and units.
    g.textAlign = 'left';
    g.font = `11px ${MONO}`;
    const hr = hovRow as PrintRow | undefined;
    if (hr) {
      g.fillStyle = hr.delta$ >= 0 ? GREEN : RED;
      g.fillText(fmtCompact(hr.delta$), 8, bodyTop + 10);
      g.fillText(fmtCompact(hr.deltaU), 8, bodyTop + 26);
      g.fillStyle = '#a8957d';
      g.fillText(hr.price.toFixed(dec), 8, bodyTop + 42);
    } else {
      g.fillStyle = '#7d6b57';
      g.fillText(`${+(k * grid.rowSize).toFixed(dec)}/row`, 8, bodyTop + 10);
    }
    g.fillStyle = '#a8957d';
    g.font = '11px system-ui, sans-serif';
    g.fillText('drag frame · corner / wheel resize · [ ] zoom · Esc off', 10, H - D_FOOT / 2);
  };
  dc.addEventListener('mousemove', (ev) => {
    const rc = dc.getBoundingClientRect();
    const hp = { x: ev.clientX - rc.left, y: ev.clientY - rc.top };
    dockHover = hp;
    chartHot = true;
    const row = dockRows.find((q) => hp.x >= q.x0 && hp.x < q.x1 + 4 && hp.y >= q.y0 && hp.y < q.y1);
    if (lastT) syncDock(lastT);
    if (!row) return hideTip();
    showTip(row.r, rc.left + row.x1 + 4, rc.top + (row.y0 + row.y1) / 2, `D${row.fi}:${row.r.row}`, !!fpBars()[row.fi]?.approx);
  });
  dc.addEventListener('mouseleave', () => {
    dockHover = undefined;
    hideTip();
    linger();
  });

  // ── Hover mini screen (candle view): the footprint of the candle under the cursor ──
  const hov = document.createElement('div');
  hov.className = 'pp-hov';
  hov.hidden = true;
  const hc = document.createElement('canvas');
  hov.append(hc);
  document.body.append(hov);
  const HV_W = 210;
  const HV_H = 290;
  let hovKey = '';
  const hideHover = () => {
    hovKey = '';
    hov.hidden = true;
  };
  const showHover = (fi: number, price: number, cx: number, cy: number) => {
    const bs = fpBars();
    const b = bs[fi];
    if (!b || !app.grid) return hideHover();
    const k = autoLoupeTicks(b, app.grid, 18);
    const key = `${fi}|${Math.floor(app.grid.row(price) / k)}|${b.close}|${b.levels.size}`;
    if (key !== hovKey) {
      hovKey = key;
      paintInspector(hc, HV_W, HV_H, b, k, fi === bs.length - 1, { highlight: price, footer: `${new Date(b.start).toISOString().slice(11, 16)} UTC · ${+(k * app.grid.rowSize).toFixed(decimals())}/row` });
    }
    hov.hidden = false;
    const left = cx + 18 + HV_W > window.innerWidth ? cx - HV_W - 18 : cx + 18;
    hov.style.left = `${Math.max(4, left)}px`;
    hov.style.top = `${Math.max(4, Math.min(window.innerHeight - HV_H - 4, cy - HV_H / 2))}px`;
  };

  // ── Delta histogram pane ──
  chart.lowerPane = {
    height: (H) => {
      const on = enabled && !dead && !!app.fp && !!app.grid;
      const s = S();
      histH = on && s.hist ? Math.round(Math.min(96, Math.max(50, H * 0.11))) : 0;
      dockH = on && s.loupe && !viewCols ? Math.round(Math.min(210, Math.max(140, H * 0.24))) : 0;
      return histH; // the loupe panel floats over the chart: no space reserved for it
    },
    draw: (g, pane) => {
      if (lastT) syncDock(lastT);
      const bs = fpBars();
      if (!histH || !app.grid || !bs.length) return;
      const p = { ...pane, bottom: pane.top + histH };
      g.fillStyle = '#0e0a09';
      g.fillRect(0, p.top, p.plotR, p.bottom - p.top);
      const vals: Array<{ i: number; d: number; v: number; approx: boolean }> = [];
      let maxAbs = 0;
      for (let i = p.first; i <= p.last; i++) {
        const fi = fpIndexByStart(p.bars[i].start);
        if (fi < 0) continue;
        const pb = printAt(bs[fi], 1, fi === bs.length - 1);
        vals.push({ i, d: pb.totalDelta$, v: pb.totalVol$, approx: pb.approx });
        maxAbs = Math.max(maxAbs, Math.abs(pb.totalDelta$));
      }
      const mid = Math.round((p.top + p.bottom) / 2) + 0.5;
      const half = (p.bottom - p.top) / 2 - 4;
      g.strokeStyle = '#3a2a20';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0, mid);
      g.lineTo(p.plotR, mid);
      g.stroke();
      const bw = Math.max(1, p.barW * 0.7);
      for (const q of vals) {
        const h = maxAbs > 0 ? (Math.abs(q.d) / maxAbs) * half : 0;
        g.globalAlpha = q.approx ? 0.45 : 1;
        g.fillStyle = q.d >= 0 ? '#2ee6a0' : '#ff4d79';
        const x = p.xLeft(q.i) + (p.barW - bw) / 2;
        g.fillRect(x, q.d >= 0 ? mid - h : mid, bw, Math.max(q.d === 0 ? 0 : 1, h));
      }
      g.globalAlpha = 1;
      g.font = '10px system-ui, sans-serif';
      g.textBaseline = 'top';
      g.fillStyle = '#a8957d';
      g.textAlign = 'left';
      const hv = p.hover !== undefined ? vals.find((q) => q.i === p.hover) : undefined;
      if (p.hover !== undefined) {
        const x = Math.round(p.xLeft(p.hover) + p.barW / 2) + 0.5;
        g.strokeStyle = 'rgba(200,210,230,0.55)';
        g.setLineDash([4, 4]);
        g.beginPath();
        g.moveTo(x, p.top);
        g.lineTo(x, p.bottom);
        g.stroke();
        g.setLineDash([]);
      }
      if (hv) {
        const pct = hv.v > 0 ? (hv.d / hv.v) * 100 : 0;
        const parts: Array<[string, string]> = [
          ['Δ ', '#a8957d'],
          [`${hv.d >= 0 ? '+' : '-'}$${fmtCompact(Math.abs(hv.d), false)}`, hv.d >= 0 ? '#2ee6a0' : '#ff4d79'],
          ['   Vol ', '#a8957d'],
          [`$${fmtCompact(hv.v, false)}`, '#eadfce'],
          ['   Δ/Vol ', '#a8957d'],
          [`${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`, pct >= 0 ? '#2ee6a0' : '#ff4d79'],
        ];
        let x = 6;
        for (const [txt, col] of parts) {
          g.fillStyle = col;
          g.fillText(txt, x, p.top + 3);
          x += g.measureText(txt).width;
        }
      } else g.fillText('Δ$ per bar', 6, p.top + 3);
    },
  };

  // ── Row tooltip ──
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);
  const tip = document.createElement('div');
  tip.className = 'pp-tip';
  tip.hidden = true;
  document.body.append(tip);
  const money = (x: number, signed = false) => `${signed ? (x >= 0 ? '+' : '-') : ''}$${fmtCompact(Math.abs(x), false)}`;
  const tipHtml = (r: PrintRow, approx = false) => {
    const u = unitsLabel();
    const col = r.delta$ >= 0 ? GREEN : RED;
    const d = decimals();
    const price = Math.abs(r.hi - r.lo) < 1e-12 ? r.price.toFixed(d) : `${r.lo.toFixed(d)}–${r.hi.toFixed(d)}`;
    const lab = (s: string) => `<span style="color:#a8957d">${s}</span>`;
    return [
      `<b style="color:#eadfce">${price}</b>  ${lab('price level')}`,
      `${lab('Δ  ')}  <span style="color:${col}">${money(r.delta$, true).padEnd(8)} (${r.deltaU >= 0 ? '+' : ''}${r.deltaU.toFixed(2)} ${u})</span>`,
      `${lab('Bid')}  <span style="color:${RED}">${money(r.bid$).padEnd(8)} (${r.bidU.toFixed(2)} ${u})</span>`,
      `${lab('Ask')}  <span style="color:${GREEN}">${money(r.ask$).padEnd(8)} (${r.askU.toFixed(2)} ${u})</span>`,
      ...(approx ? [`<span style="color:#f5c542">≈ estimated from candle history (no trades)</span>`] : []),
    ].join('\n');
  };
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  let tipKey = '';
  const showTip = (r: PrintRow, anchorX: number, anchorY: number, key: string, approx = false) => {
    if (key === tipKey) return;
    tipKey = key;
    clearTimeout(tipTimer);
    tip.hidden = true;
    tipTimer = setTimeout(() => {
      tip.innerHTML = tipHtml(r, approx);
      tip.hidden = false;
      const w = tip.offsetWidth;
      const h = tip.offsetHeight;
      tip.style.left = `${Math.min(window.innerWidth - w - 4, anchorX + 8)}px`;
      tip.style.top = `${Math.max(4, Math.min(window.innerHeight - h - 4, anchorY - h / 2))}px`;
    }, 80);
  };
  const hideTip = () => {
    clearTimeout(tipTimer);
    tipKey = '';
    tip.hidden = true;
  };
  const canvas = () => document.getElementById('chart') as HTMLCanvasElement | null;
  const hitAt = (ev: MouseEvent) => {
    const c = canvas();
    if (!c) return undefined;
    const rc = c.getBoundingClientRect();
    const x = ev.clientX - rc.left;
    const y = ev.clientY - rc.top;
    const h = hits.find((b) => x >= b.x0 && x <= b.x1);
    if (!h) return undefined;
    const row = h.rows.find((q) => y >= Math.min(q.y0, q.y1) && y <= Math.max(q.y0, q.y1));
    return { h, row, rc };
  };
  let cursorSet = false;
  /** Frame cursor, from a window bubble listener: runs after the canvas handlers (drawing tools reset the cursor). */
  const onCursor = (ev: MouseEvent) => {
    const c = canvas();
    if (!c) return;
    let cur = '';
    if (fdrag) cur = fdrag.mode === 'draw' ? 'crosshair' : fdrag.mode === 'move' ? 'move' : fdrag.mode === 'tl' || fdrag.mode === 'br' ? 'nwse-resize' : 'nesw-resize';
    else if (ev.target === c) {
      const rc = c.getBoundingClientRect();
      const x = ev.clientX - rc.left;
      const y = ev.clientY - rc.top;
      const part = framePart(x, y);
      cur = part === 'move' ? 'move' : part === 'tl' || part === 'br' ? 'nwse-resize' : part ? 'nesw-resize' : '';
      if (!cur && enabled && (drawArmed || ev.shiftKey) && inPricePlot(x, y)) cur = 'crosshair';
    }
    if (cur || cursorSet) {
      c.style.cursor = cur;
      cursorSet = !!cur;
    }
  };
  window.addEventListener('mousemove', onCursor);
  let chartHot = false;
  const onMove = (ev: MouseEvent) => {
    if (!enabled) return;
    chartHot = true;
    const c = canvas()!;
    const rc = c.getBoundingClientRect();
    const lx = ev.clientX - rc.left;
    const ly = ev.clientY - rc.top;
    // Candle view: the Loupe Frame wins (move / resize cursor), then an XRay line, then the hover mini screen.
    const part = viewCols || fdrag ? undefined : framePart(lx, ly);
    if (!fdrag && !!part !== frameHot) {
      frameHot = !!part;
      if (frameHot && lastT) syncDock(lastT);
      else linger();
    }
    if (part || fdrag || document.body.dataset.xrHover === '1') {
      document.body.dataset.ppHover = part || fdrag ? '1' : '';
      hideHover();
      return hideTip();
    }
    if (!viewCols) {
      const t = chart.transform;
      const series = t?.series ?? [];
      let shown = false;
      if (t && S().hover && !part && !fdrag && lx < t.plotRight && ly >= (t.priceTop ?? 0) && ly <= t.priceBottom && t.xToIndex) {
        const i = t.xToIndex(lx);
        const sb = series[i] as { start: number; high: number; low: number } | undefined;
        if (sb && ly >= t.pToY(sb.high) - 6 && ly <= t.pToY(sb.low) + 6) {
          const fi = fpIndexByStart(sb.start);
          if (fi >= 0) {
            showHover(fi, t.yToP(ly), ev.clientX, ev.clientY);
            shown = true;
          }
        }
      }
      if (!shown) hideHover();
      document.body.dataset.ppHover = shown ? '1' : '';
      return hideTip();
    }
    hideHover();
    const hit = hitAt(ev);
    // Tells Pulse V2 to keep its block tooltip away while the pointer is on a Print Pro column.
    document.body.dataset.ppHover = hit ? '1' : '';
    if (!hit?.row) return hideTip();
    const { h, row } = hit;
    showTip(row.r, rc.left + h.x1, rc.top + (row.y0 + row.y1) / 2, `${h.fpIndex}:${row.r.row}`, h.approx);
  };
  let downAt: { x: number; y: number } | undefined;
  const onDown = (ev: MouseEvent) => (downAt = { x: ev.clientX, y: ev.clientY });
  const onUp = (ev: MouseEvent) => {
    if (!enabled || !S().loupe || !downAt || Math.hypot(ev.clientX - downAt.x, ev.clientY - downAt.y) > 4) return;
    const hit = hitAt(ev);
    if (hit) openLoupe(hit.h.fpIndex, hit.rc.left + hit.h.x1, ev.clientY);
  };
  const attach = () => {
    const c = canvas();
    if (!c) return void setTimeout(attach, 500);
    // Capture phase: runs before Pulse V2's handler so it sees this event's ppHover.
    c.addEventListener('mousemove', onMove, true);
    c.addEventListener('mouseleave', () => {
      document.body.dataset.ppHover = '';
      chartHot = false;
      if (frameHot) {
        frameHot = false;
        linger();
      }
      hideTip();
      hideHover();
    });
    // Loupe Frame: drag / resize / wheel. Capture phase on the window so the chart's own pan / zoom never sees them.
    window.addEventListener('mousedown', onFrameDown, true);
    window.addEventListener('mousemove', onFrameMove, true);
    window.addEventListener('mouseup', onFrameUp, true);
    window.addEventListener('wheel', onFrameWheel, { capture: true, passive: false });
    // Capture phase on the window: the chart's own drag handling consumes the canvas's mouse events.
    window.addEventListener('pointerdown', (ev) => ev.target === c && onDown(ev), true);
    window.addEventListener('pointerup', (ev) => ev.target === c && onUp(ev), true);
  };
  const localXY = (ev: MouseEvent) => {
    const rc = canvas()!.getBoundingClientRect();
    return { x: ev.clientX - rc.left, y: ev.clientY - rc.top };
  };
  const onFrameDown = (ev: MouseEvent) => {
    const c = canvas();
    if (!enabled || !c || ev.target !== c || ev.button !== 0) return;
    const { x, y } = localXY(ev);
    const part = frame && frameRect ? framePart(x, y) : undefined;
    if (part) {
      ev.stopImmediatePropagation();
      ev.preventDefault();
      if (S().follow) set({ follow: false }); // a placed frame stays put
      fdrag = { mode: part, sx: x, sy: y, f0: { ...frame! }, r0: { ...frameRect! } };
      framePlaced = true;
      hideHover();
      if (lastT) syncDock(lastT);
      return;
    }
    // Highlight an area with the pointer: drag a new frame (Draw armed, or Shift held).
    if ((drawArmed || ev.shiftKey) && inPricePlot(x, y)) {
      ev.stopImmediatePropagation();
      ev.preventDefault();
      fdrag = { mode: 'draw', sx: x, sy: y, f0: frame ? { ...frame } : undefined, r0: { x0: x, y0: y, x1: x, y1: y } };
      hideHover();
    }
  };
  const onFrameMove = (ev: MouseEvent) => {
    const t = fdrag?.mode === 'draw' ? chart.transform ?? lastT : lastT;
    if (!fdrag || !t) return;
    const { x, y } = localXY(ev);
    const starts = startsOf();
    if (fdrag.mode === 'draw') {
      if (Math.hypot(x - fdrag.sx, y - fdrag.sy) < 4) return void ev.stopImmediatePropagation();
      frame = sane(frameFromRect(fdrag.sx, fdrag.sy, x, y, t, starts, app.cfg.timeframeMs));
      frameBars = frame.bars;
      framePlaced = true;
      if (!S().loupe || S().follow) set({ loupe: true, follow: false });
    } else if (fdrag.mode === 'move' && fdrag.f0) {
      const dBars = Math.round((x - fdrag.sx) / (t.barW ?? 6));
      const i0 = frameRange(fdrag.f0, starts)?.[0] ?? 0;
      const ni = Math.min(starts.length - 1, Math.max(0, i0 + dBars));
      const dp = (y - fdrag.sy) * t.pricePerPx;
      frame = { ...fdrag.f0, t0: starts[ni], hi: fdrag.f0.hi - dp, lo: fdrag.f0.lo - dp };
    } else {
      const r = { ...fdrag.r0 };
      if (fdrag.mode.includes('l')) r.x0 = x;
      else r.x1 = x;
      if (fdrag.mode.includes('t')) r.y0 = y;
      else r.y1 = y;
      frame = sane(frameFromRect(r.x0, r.y0, r.x1, r.y1, t, starts, app.cfg.timeframeMs));
      frameBars = frame.bars;
    }
    ev.stopImmediatePropagation();
    app.dirty = true;
  };
  const onFrameUp = (ev: MouseEvent) => {
    if (!fdrag) return;
    if (fdrag.mode === 'draw') {
      const { x, y } = localXY(ev);
      // A click without a drag draws nothing: keep the previous frame.
      if (Math.hypot(x - fdrag.sx, y - fdrag.sy) < 4) frame = fdrag.f0 ?? frame;
      else if (drawArmed) {
        drawArmed = false;
        render();
      }
      ev.stopImmediatePropagation();
    }
    fdrag = undefined;
    linger(2500);
    app.dirty = true;
  };
  const zoomFrame = (dir: 1 | -1) => {
    if (!frame || !lastT || !frameRect) return;
    frame = sane(frameForZoom(frame, stepZoom(dockZoom, dir), dockBodyH, lastT.pricePerPx));
    framePlaced = true;
    linger(2000);
    app.dirty = true;
  };
  const onFrameWheel = (ev: WheelEvent) => {
    const c = canvas();
    if (!c || ev.target !== c || !frameRect) return;
    const { x, y } = localXY(ev);
    if (!framePart(x, y)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    zoomFrame((ev.deltaY || ev.deltaX) < 0 ? 1 : -1);
  };
  const onFrameKey = (ev: KeyboardEvent) => {
    if (drawArmed && ev.key === 'Escape') {
      drawArmed = false;
      render();
      return void ev.stopPropagation();
    }
    if (!enabled || viewCols || !S().loupe || !frameRect || !chartHot || !loupe.hidden) return;
    const el = ev.target as HTMLElement | null;
    const tag = el?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
    if (ev.key === '[') zoomFrame(-1);
    else if (ev.key === ']') zoomFrame(1);
    else if (ev.key === 'Escape') set({ loupe: false });
    else return;
    ev.preventDefault();
    ev.stopPropagation();
  };
  window.addEventListener('keydown', onFrameKey, true);
  dock.addEventListener('mouseenter', () => (chartHot = true));
  attach();

  // ── Loupe ──
  const loupe = document.createElement('div');
  loupe.className = 'pp-loupe';
  loupe.hidden = true;
  const lc = document.createElement('canvas');
  loupe.append(lc);
  document.body.append(loupe);
  let loupeIdx = -1;
  let loupeTicks = 0; // 0 = auto (≈ range / 16 rows)
  let loupeRows: Array<{ r: PrintRow; y0: number; y1: number }> = [];
  const W = 260;
  const H = 420;
  const openLoupe = (fi: number, ax: number, ay: number) => {
    loupeIdx = fi;
    loupeTicks = 0;
    loupe.hidden = false;
    // Beside the bar; flips to the left at the screen's right edge.
    const left = ax + 10 + W > window.innerWidth ? ax - W - 40 : ax + 10;
    loupe.style.left = `${Math.max(4, left)}px`;
    loupe.style.top = `${Math.max(4, Math.min(window.innerHeight - H - 4, ay - H / 2))}px`;
    drawLoupe();
  };
  const closeLoupe = () => {
    loupe.hidden = true;
    loupeIdx = -1;
    hideTip();
  };
  /** Paints one bar's footprint (header time · Δ · Vol, rows with Δ bars, lavender max, POC, right gutter) into `cv`;
   *  `highlight` outlines the row holding that price in cyan. Returns the row geometry for hover. */
  const paintInspector = (cv: HTMLCanvasElement, W: number, H: number, b: FootprintBar, k: number, isLive: boolean, opts: { highlight?: number; footer: string }) => {
    const grid = app.grid!;
    const pb = buildPrintBar(b, grid, k);
    const d = window.devicePixelRatio || 1;
    cv.width = W * d;
    cv.height = H * d;
    cv.style.width = `${W}px`;
    cv.style.height = `${H}px`;
    const g = cv.getContext('2d')!;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    const elapsed = isLive ? Math.min(Date.now(), b.start + app.cfg.timeframeMs) - b.start : app.cfg.timeframeMs;
    // Header: time · Δ · Vol.
    g.textBaseline = 'middle';
    g.font = `600 12px ${MONO}`;
    g.textAlign = 'left';
    g.fillStyle = '#eadfce';
    g.fillText(barClock(elapsed), 12, 18);
    g.textAlign = 'right';
    const volTxt = `Vol ${fmtCompact(pb.totalVol$, false)}`;
    g.fillText(volTxt, W - 10, 18);
    g.fillStyle = pb.totalDelta$ >= 0 ? GREEN : RED;
    g.fillText(`Δ ${fmtCompact(pb.totalDelta$)}`, W - 18 - g.measureText(volTxt).width, 18);
    // Body.
    const bodyTop = 34;
    const bodyBot = H - 30;
    const left = 22;
    const right = W - 58;
    const n = Math.max(1, pb.rows.length);
    const rh = Math.min(22, (bodyBot - bodyTop) / n);
    const y0 = bodyTop + (bodyBot - bodyTop - rh * n) / 2;
    const span = Math.max(1e-12, pb.high - pb.low);
    const py = (p: number) => y0 + ((pb.high - p) / span) * rh * n;
    g.fillStyle = pb.close >= pb.open ? GREEN : RED;
    g.fillRect(9, Math.min(py(pb.high), py(pb.low)), 1, Math.abs(py(pb.low) - py(pb.high)));
    g.fillRect(7, Math.min(py(pb.open), py(pb.close)), 5, Math.max(2, Math.abs(py(pb.close) - py(pb.open))));
    const maxAbs = Math.max(...pb.rows.map((r) => Math.abs(r.delta$)), 1);
    const rows: Array<{ r: PrintRow; y0: number; y1: number }> = [];
    const hiRow = opts.highlight !== undefined ? Math.floor(grid.row(opts.highlight) / k) : undefined;
    const base = pb.approx ? 0.55 : 1;
    g.font = `${Math.max(9, Math.min(12, Math.floor(rh * 0.6)))}px ${MONO}`;
    g.globalAlpha = base;
    pb.rows.forEach((r, i) => {
      const yt = y0 + i * rh;
      rows.push({ r, y0: yt, y1: yt + rh });
      if (i === pb.maxAbs) {
        g.fillStyle = LAV;
        g.globalAlpha = 0.9 * base;
        g.fillRect(left - 4, yt + 1, right - left + 4, rh - 2);
        g.globalAlpha = base;
      }
      g.fillStyle = r.delta$ >= 0 ? 'rgba(46,230,160,0.55)' : 'rgba(255,92,108,0.55)';
      g.beginPath();
      g.roundRect(left, yt + 3, Math.max(2, ((right - left - 8) * Math.abs(r.delta$)) / maxAbs), Math.max(2, rh - 6), 4);
      g.fill();
      if (i === pb.poc) {
        g.fillStyle = POC;
        g.fillRect(left - 8, yt + rh / 2 - 2, 4, 4);
      }
      g.textAlign = 'center';
      g.fillStyle = i === pb.maxAbs ? (r.delta$ >= 0 ? '#05603f' : '#9b1023') : r.delta$ >= 0 ? GREEN : RED;
      g.fillText(fmtCompact(r.delta$), (left + right) / 2, yt + rh / 2 + 0.5);
      if (r.row === hiRow) {
        g.globalAlpha = 1;
        g.strokeStyle = CYAN;
        g.lineWidth = 1.5;
        g.strokeRect(left - 5, yt + 1, right - left + 6, rh - 2);
        g.globalAlpha = base;
      }
    });
    g.globalAlpha = 1;
    // Right gutter: high, row size, the max-|Δ| row's price (yellow), low.
    const dec = decimals();
    g.textAlign = 'right';
    g.font = `11px ${MONO}`;
    g.fillStyle = '#eadfce';
    g.fillText(pb.high.toFixed(dec), W - 8, y0 + 6);
    g.fillStyle = '#a8957d';
    g.fillText(`${+(k * grid.rowSize).toFixed(dec)}/row`, W - 8, y0 + 20);
    g.fillStyle = '#eadfce';
    g.fillText(pb.low.toFixed(dec), W - 8, y0 + rh * n - 6);
    if (pb.maxAbs >= 0) {
      g.fillStyle = POC;
      g.fillText(pb.rows[pb.maxAbs].price.toFixed(dec), W - 8, y0 + pb.maxAbs * rh + rh / 2);
    }
    g.textAlign = 'left';
    g.fillStyle = pb.approx ? '#f5c542' : '#a8957d';
    g.font = '11px system-ui, sans-serif';
    g.fillText(pb.approx ? '≈ estimated from candle history' : opts.footer, 12, H - 14);
    return rows;
  };
  const drawLoupe = () => {
    if (loupe.hidden || !app.grid) return;
    const bs = fpBars();
    const b = bs[loupeIdx];
    if (!b) return closeLoupe();
    const k = loupeTicks || autoLoupeTicks(b, app.grid);
    loupeRows = paintInspector(lc, W, H, b, k, loupeIdx === bs.length - 1, { footer: `← → bar · + − rows${loupeTicks ? '' : ' (auto)'} · Esc closes` });
  };
  lc.addEventListener('mousemove', (ev) => {
    const rc = lc.getBoundingClientRect();
    const y = ev.clientY - rc.top;
    const row = loupeRows.find((q) => y >= q.y0 && y < q.y1);
    if (!row) return hideTip();
    showTip(row.r, rc.right, rc.top + (row.y0 + row.y1) / 2, `L${loupeIdx}:${row.r.row}`, !!fpBars()[loupeIdx]?.approx);
  });
  lc.addEventListener('mouseleave', hideTip);
  const onKey = (ev: KeyboardEvent) => {
    if (loupe.hidden || !app.grid) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return; // Ctrl/⌘+= / − zoom and app shortcuts stay with their owners
    const el = ev.target as HTMLElement | null;
    const tag = el?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
    const cur = () => loupeTicks || autoLoupeTicks(fpBars()[loupeIdx], app.grid!);
    if (ev.key === 'Escape') closeLoupe();
    else if (ev.key === 'ArrowLeft') loupeIdx = Math.max(0, loupeIdx - 1);
    else if (ev.key === 'ArrowRight') loupeIdx = Math.min(fpBars().length - 1, loupeIdx + 1);
    else if (ev.key === '+' || ev.key === '=') loupeTicks = Math.max(1, cur() - 1);
    else if (ev.key === '-' || ev.key === '_') loupeTicks = cur() + 1;
    else return;
    ev.preventDefault();
    ev.stopPropagation();
    drawLoupe();
  };
  window.addEventListener('keydown', onKey, true);
  const liveTimer = setInterval(() => {
    if (!loupe.hidden && loupeIdx === fpBars().length - 1) drawLoupe();
  }, 250);

  // ── Settings card ──
  const card = document.createElement('div');
  card.className = 'pp-card';
  card.hidden = true;
  let help = false;
  const leg = document.createElement('div');
  leg.className = 'indLegRow pp-leg';
  const renderLegend = () => {
    const s = S();
    leg.hidden = !enabled;
    leg.innerHTML = `<b>TM Print Pro</b><span>${s.lookback}</span><span title="Tick rows per label row (raised automatically when zoomed out)">${Math.max(s.rowTicks, effTicks).toFixed(2)} Ticks</span><input type="range" min="0.2" max="1" step="0.05" value="${s.opacity}" data-pp="op" title="Label / strip opacity"><span>1</span><span data-pp="gear" title="Settings" style="cursor:pointer">⚙</span><span class="pp-x" data-pp="off" title="Remove TM Print Pro">×</span>`;
  };
  const render = () => {
    const s = S();
    card.hidden = !enabled;
    card.classList.toggle('collapsed', s.collapsed);
    card.innerHTML = `
      <div class="pp-head" data-pp="collapse"><span>☰</span>TM Print Pro<span class="pp-caret">${s.collapsed ? '▸' : '▾'}</span></div>
      <div class="pp-row"><button class="pp-btn${s.loupe ? ' on' : ''}" data-pp="loupe" title="Loupe: the frame + docked panel when zoomed out, click a column when zoomed in">Loupe</button><div class="pp-seg2"><button class="${s.follow ? 'on' : ''}" data-pp="follow" title="The frame tracks the live bar">Follow</button><button class="${s.follow ? '' : 'on'}" data-pp="fixed" title="The frame stays where you put it">Fixed</button></div><button class="pp-btn${drawArmed ? ' on' : ''}" data-pp="draw" title="Drag on the candles to highlight an area with the pointer (Shift+drag works any time)">✎ Draw</button></div>
      <div class="pp-row"><button class="pp-btn${s.big ? ' on' : ''}" data-pp="big">Big prints</button><span>$</span><input data-pp="thr" value="${s.threshold}" title="500k, 1M, 2.5M …"></div>
      <div class="pp-row"><div class="pp-seg">${(['classic', 'delta', 'volume'] as const).map((m) => `<button class="pp-btn${s.mode === m ? ' on' : ''}" data-pp="mode" data-m="${m}" data-help="${m}">${m[0].toUpperCase() + m.slice(1)}</button>`).join('')}</div><button class="pp-btn" data-pp="help">?</button></div>
      <div class="pp-row"><button class="pp-btn${s.hover ? ' on' : ''}" data-pp="hover" title="Hover a candle for its footprint in a mini screen (zoomed out)">Hover</button><button class="pp-btn${s.hist ? ' on' : ''}" data-pp="hist" title="Delta histogram pane under the chart">Δ hist</button></div>
      ${help ? `<div class="pp-help"><b>TM Print Pro</b> — dollar delta per price row (buy − sell aggressor $).<br>Delta: net Δ$ · Volume: traded $ · Classic: bid × ask $, diagonal imbalances tinted.<br>Big prints: rows at or above the $ threshold get a pill; the bar's largest |Δ$| row is lavender.<br>Hover a row for Bid / Ask / Δ in $ and ${unitsLabel()}. Zoomed in: click a column for the loupe (← → bar · + − rows · Esc).<br>Zoomed out: candle markers (yellow POC, lavender largest print), the cyan Loupe Frame (drag · corner / wheel resize · [ ] zoom · Esc off; Follow = live bar) and a mini footprint when you hover a candle.<br>Needs real trades with sides (crypto, Kraken FX, futures); candle-history bars are estimates.</div>` : ''}`;
    renderLegend();
  };
  card.addEventListener('click', (ev) => {
    const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-pp]');
    if (!el) return;
    const s = S();
    const k = el.dataset.pp;
    if (k === 'collapse') {
      if (swallowCardClick) return void (swallowCardClick = false);
      set({ collapsed: !s.collapsed });
    }
    else if (k === 'loupe') {
      if (s.loupe) closeLoupe();
      set({ loupe: !s.loupe });
    } else if (k === 'follow') set({ follow: true });
    else if (k === 'fixed') set({ follow: false });
    else if (k === 'draw') {
      drawArmed = !drawArmed;
      render();
    }
    else if (k === 'hover') {
      if (s.hover) hideHover();
      set({ hover: !s.hover });
    } else if (k === 'hist') set({ hist: !s.hist });
    else if (k === 'big') set({ big: !s.big });
    else if (k === 'mode') set({ mode: el.dataset.m as PrintMode });
    else if (k === 'help') {
      help = !help;
      render();
    }
  });
  // Mode help tooltips.
  const mtip = document.createElement('div');
  mtip.className = 'pp-mtip';
  mtip.hidden = true;
  document.body.append(mtip);
  card.addEventListener('mouseover', (ev) => {
    const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-help]');
    if (!el) return void (mtip.hidden = true);
    mtip.textContent = MODE_HELP[el.dataset.help as PrintMode];
    mtip.hidden = false;
    const r = el.getBoundingClientRect();
    mtip.style.left = `${Math.max(4, Math.min(window.innerWidth - mtip.offsetWidth - 4, r.left))}px`;
    mtip.style.top = `${r.top - mtip.offsetHeight - 6}px`;
  });
  card.addEventListener('mouseleave', () => (mtip.hidden = true));
  card.addEventListener('change', (ev) => {
    const el = ev.target as HTMLInputElement;
    if (el.dataset.pp !== 'thr') return;
    if (parseThreshold(el.value)) set({ threshold: el.value.trim() });
    else el.value = S().threshold;
  });
  leg.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement;
    if (el.dataset.pp !== 'op') return;
    bySymbol[sym()] = { ...S(), opacity: Number(el.value) };
    save();
    app.dirty = true;
  });
  leg.addEventListener('click', (ev) => {
    const k = (ev.target as HTMLElement).dataset.pp;
    if (k === 'off') setEnabled(false);
    else if (k === 'gear') openGear();
  });
  // ── Floating card: drag it by its header anywhere on the chart (double-click the header to dock it back) ──
  const placeCard = () => {
    const host = card.parentElement;
    if (!cardPos || !host) {
      card.style.left = card.style.top = card.style.bottom = '';
      return;
    }
    const x = Math.max(0, Math.min(cardPos.x, host.clientWidth - card.offsetWidth));
    const y = Math.max(0, Math.min(cardPos.y, host.clientHeight - card.offsetHeight));
    card.style.left = `${x}px`;
    card.style.top = `${y}px`;
    card.style.bottom = 'auto';
  };
  let cardDrag: { sx: number; sy: number; x0: number; y0: number; moved: boolean } | undefined;
  let swallowCardClick = false;
  card.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || !(ev.target as HTMLElement).closest('.pp-head')) return;
    cardDrag = { sx: ev.clientX, sy: ev.clientY, x0: card.offsetLeft, y0: card.offsetTop, moved: false };
    ev.preventDefault();
  });
  const onCardMove = (ev: MouseEvent) => {
    if (!cardDrag) return;
    const dx = ev.clientX - cardDrag.sx;
    const dy = ev.clientY - cardDrag.sy;
    if (!cardDrag.moved && Math.hypot(dx, dy) < 4) return;
    cardDrag.moved = true;
    card.classList.add('dragging');
    cardPos = { x: cardDrag.x0 + dx, y: cardDrag.y0 + dy };
    placeCard();
  };
  const onCardUp = () => {
    if (!cardDrag) return;
    if (cardDrag.moved) {
      swallowCardClick = true; // the click that ends a drag must not collapse the card
      cardPos = { x: card.offsetLeft, y: card.offsetTop };
      save();
    }
    card.classList.remove('dragging');
    cardDrag = undefined;
  };
  window.addEventListener('mousemove', onCardMove);
  window.addEventListener('mouseup', onCardUp);
  window.addEventListener('resize', placeCard);
  card.addEventListener('dblclick', (ev) => {
    if (!(ev.target as HTMLElement).closest('.pp-head')) return;
    cardPos = undefined;
    save();
    placeCard();
  });
  // The main legend rebuilds its rows: keep this line first in it.
  const placeLegend = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (ml && ml.firstChild !== leg) ml.prepend(leg);
    const host = ml?.parentElement;
    if (host && card.parentElement !== host) host.append(card);
    placeCard();
  };
  const mo = new MutationObserver(placeLegend);
  const watch = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (!ml) return void setTimeout(watch, 500);
    mo.observe(ml, { childList: true });
    placeLegend();
  };
  watch();
  // ⚙: lookback, row size, units.
  const openGear = () => {
    const s = S();
    const lb = prompt('TM Print Pro — bars to draw (lookback)', String(s.lookback));
    if (lb === null) return;
    const rt = prompt('TM Print Pro — tick rows per label', String(s.rowTicks));
    if (rt === null) return;
    const un = prompt(`TM Print Pro — units label (blank = auto: ${unitsLabel()})`, s.units);
    set({ lookback: Math.max(10, Math.min(2000, Math.round(Number(lb)) || s.lookback)), rowTicks: Math.max(1, Math.min(500, Math.round(Number(rt)) || s.rowTicks)), units: (un ?? '').trim().slice(0, 12) });
  };
  // Settings follow the symbol.
  let lastSym = sym();
  const symTimer = setInterval(() => {
    if (sym() !== lastSym) {
      lastSym = sym();
      closeLoupe();
      frame = undefined;
      framePlaced = false;
      hideHover();
      render();
    }
  }, 1000);

  // ── Ribbon item (Order-flow suite) ──
  const item = document.createElement('div');
  item.className = 'ofsItem';
  item.dataset.ofs = 'printPro';
  const tog = document.createElement('button');
  tog.className = 'ofsTog';
  tog.textContent = 'TM Print Pro';
  tog.title = 'TM Print Pro — dollar-delta footprint: Δ$ per price row, big-print pills, row tooltip and a bar loupe';
  const gearBtn = document.createElement('button');
  gearBtn.className = 'ofsGear';
  gearBtn.textContent = '⚙';
  gearBtn.title = 'TM Print Pro settings';
  item.append(tog, gearBtn);
  const setEnabled = (on: boolean) => {
    enabled = on;
    item.classList.toggle('on', on);
    if (!on) {
      closeLoupe();
      hideHover();
      dock.hidden = true;
      document.body.dataset.ppHover = '';
    }
    save();
    render();
    placeLegend();
    app.dirty = true;
  };
  tog.addEventListener('click', () => setEnabled(!enabled));
  gearBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!enabled) setEnabled(true);
    set({ collapsed: false });
  });
  item.classList.toggle('on', enabled);
  registerChartLayer('print-pro', { label: 'TM Print Pro', isOn: () => enabled && !dead, off: () => setEnabled(false) });
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const ofsGroup = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup.ofsGroup') ?? []).find((g) => g.querySelector(':scope > .rcap')?.textContent?.trim() === 'Order-flow suite');
  const menu = Array.from(document.querySelectorAll<HTMLElement>('.rdd-menu')).find((m) => m.querySelector(':scope > h5')?.textContent?.trim() === 'Order-flow suite');
  (ofsGroup?.querySelector<HTMLElement>('.ofsGrid') ?? menu?.querySelector<HTMLElement>('.ofsGrid') ?? menu ?? pane)?.append(item);

  render();
  return {
    destroy() {
      dead = true;
      clearInterval(liveTimer);
      clearInterval(symTimer);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keydown', onFrameKey, true);
      window.removeEventListener('mousedown', onFrameDown, true);
      window.removeEventListener('mousemove', onFrameMove, true);
      window.removeEventListener('mouseup', onFrameUp, true);
      window.removeEventListener('wheel', onFrameWheel, true);
      window.removeEventListener('mousemove', onCursor);
      chart.lowerPane = undefined;
      mo.disconnect();
      for (const el of [card, leg, tip, loupe, dock, hov, mtip, item, style]) el.remove();
      app.dirty = true;
    },
  };
}
