/**
 * Print Pro (Indicators → Order-flow suite → Print Pro): a dollar-delta footprint column per candle.
 *  - Column: one compact label per price row (Δ$, vol$ or bid × ask), red / green by sign, on a dark strip; thin
 *    candle line at the column's left edge; yellow POC tick; labels give way to coloured row ticks when rows get short.
 *  - Big prints: rows at or above the $ threshold get a pill; the bar's max-|Δ$| row a lavender pill.
 *  - Row tooltip (80 ms, anchored to the row): price, Δ, Bid, Ask in $ and units.
 *  - Loupe: click a bar → inspector panel re-aggregated at about range / 16 rows; ← → step bars, + − change the row
 *    size, Esc closes.
 *  - Settings card (bottom-left, collapsible) and legend line "Print Pro 200 1.00 Ticks [opacity] 1 ⚙ ×".
 * While on, Print Pro owns the bar area (the chart's own candles / footprint yield). Data: src/indicators/printPro.ts.
 *
 * Usage (main.ts): mountPrintPro({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { autoLoupeTicks, barClock, bigValue, buildPrintBar, diagonalImbalance, fmtCompact, parseThreshold, PrintBar, PrintMode, PrintRow } from '../indicators/printPro';
import type { ChartView } from './chart';

const KEY = 'trademax.printPro.v1';
const RED = '#ff5c6c';
const GREEN = '#2ee6a0';
const POC = '#f5c542';
const LAV = '#c9b8ff';
const CYAN = '#35b6f0';
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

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
}
const DEFAULTS: SymbolSettings = { mode: 'delta', big: true, threshold: '1M', loupe: true, rowTicks: 1, lookback: 200, opacity: 1, units: '', collapsed: false };

const CSS = `
.pp-card{position:absolute;left:8px;bottom:34px;z-index:6;width:236px;background:rgba(17,19,26,.96);border:1px solid #2a2e3a;border-radius:8px;padding:6px;font:12px system-ui,sans-serif;color:#e6e9ef;display:flex;flex-direction:column;gap:6px;box-shadow:0 6px 20px rgba(0,0,0,.45)}
.pp-card.collapsed>:not(.pp-head){display:none}
.pp-head{display:flex;align-items:center;gap:6px;font-weight:600;padding:2px 4px;cursor:pointer}
.pp-head .pp-caret{margin-left:auto;opacity:.7}
.pp-btn{background:#1b1f2a;border:1px solid #2a2e3a;color:#cfd5e1;border-radius:6px;padding:4px 10px;cursor:pointer;font:12px system-ui,sans-serif}
.pp-btn.on{background:${CYAN};border-color:${CYAN};color:#fff}
.pp-row{display:flex;align-items:center;gap:6px}
.pp-row input{width:70px;background:#0e1016;border:1px solid #2a2e3a;color:#e6e9ef;border-radius:6px;padding:4px 6px;font:12px ${MONO};text-align:right}
.pp-seg{display:flex;gap:4px}
.pp-help{width:100%;background:#0e1016;border:1px solid #2a2e3a;border-radius:6px;padding:8px 10px;font:12px system-ui,sans-serif;color:#cfd5e1;line-height:1.45}
.pp-tip{position:fixed;z-index:60;pointer-events:none;background:#11131a;border:1px solid #2a2e3a;border-radius:6px;padding:6px 9px;font:12px ${MONO};color:#cfd5e1;white-space:pre;box-shadow:0 6px 18px rgba(0,0,0,.5)}
.pp-loupe{position:fixed;z-index:55;width:260px;height:420px;background:#11131a;border:1px solid #2a2e3a;border-radius:8px;box-shadow:0 10px 28px rgba(0,0,0,.55)}
.pp-loupe canvas{display:block;border-radius:8px}
.pp-leg input[type=range]{width:64px;vertical-align:middle;accent-color:#5b7cfa}
.pp-leg b{color:#e6e9ef;font-weight:600}
.pp-leg .pp-x{cursor:pointer;opacity:.7}
`;

export function mountPrintPro(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  // ── Settings (per symbol) ──
  const store = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '{}') as { enabled?: boolean; bySymbol?: Record<string, Partial<SymbolSettings>> };
    } catch {
      return {};
    }
  })();
  let enabled = !!store.enabled;
  const bySymbol = store.bySymbol ?? {};
  const sym = () => app.feed?.symbol ?? '_';
  const S = (): SymbolSettings => ({ ...DEFAULTS, ...(bySymbol[sym()] ?? {}) });
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ enabled, bySymbol }));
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
  const fpBars = (): FootprintBar[] => (app.fp?.bars ?? []) as FootprintBar[];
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
  chart.claim('footprint', 'printPro', () => enabled && !dead && !!app.fp && !!app.grid);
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
      g.fillStyle = 'rgba(20,24,36,0.75)';
      g.fillRect(x0 + 3, Math.min(yH, yL) - 1, colW, Math.abs(yL - yH) + 2);
      rowsGeo.forEach(({ r, y0, y1 }, k) => {
        const yt = Math.min(y0, y1);
        const h = Math.max(1, Math.abs(y1 - y0));
        const ym = yt + h / 2;
        const neg = s.mode !== 'volume' && r.delta$ < 0;
        const signCol = s.mode === 'volume' ? '#cfd5e1' : neg ? RED : GREEN;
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
          g.fillStyle = '#6b7385';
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
          g.fillStyle = isMax ? (neg ? '#9b1023' : '#05603f') : '#0b0e14';
        } else g.fillStyle = s.mode === 'volume' ? `rgba(220,226,236,${0.35 + 0.65 * (r.vol$ / maxVol)})` : signCol;
        g.fillText(text, xt, ym + 0.5);
      });
      g.globalAlpha = 1;
    }
    g.restore();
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
    const lab = (s: string) => `<span style="color:#8a90a0">${s}</span>`;
    return [
      `<b style="color:#e6e9ef">${price}</b>  ${lab('price level')}`,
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
  const onMove = (ev: MouseEvent) => {
    if (!enabled) return;
    const hit = hitAt(ev);
    // Tells Pulse V2 to keep its block tooltip away while the pointer is on a Print Pro column.
    document.body.dataset.ppHover = hit ? '1' : '';
    if (!hit?.row) return hideTip();
    const { h, row, rc } = hit;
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
    c.addEventListener('mousemove', onMove);
    c.addEventListener('mouseleave', () => {
      document.body.dataset.ppHover = '';
      hideTip();
    });
    // Capture phase on the window: the chart's own drag handling consumes the canvas's mouse events.
    window.addEventListener('pointerdown', (ev) => ev.target === c && onDown(ev), true);
    window.addEventListener('pointerup', (ev) => ev.target === c && onUp(ev), true);
  };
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
  const drawLoupe = () => {
    if (loupe.hidden || !app.grid) return;
    const bs = fpBars();
    const b = bs[loupeIdx];
    if (!b) return closeLoupe();
    const k = loupeTicks || autoLoupeTicks(b, app.grid);
    const pb = buildPrintBar(b, app.grid, k);
    const d = window.devicePixelRatio || 1;
    lc.width = W * d;
    lc.height = H * d;
    lc.style.width = `${W}px`;
    lc.style.height = `${H}px`;
    const g = lc.getContext('2d')!;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    const isLive = loupeIdx === bs.length - 1;
    const elapsed = isLive ? Math.min(Date.now(), b.start + app.cfg.timeframeMs) - b.start : app.cfg.timeframeMs;
    // Header: time · Δ · Vol.
    g.textBaseline = 'middle';
    g.font = `600 12px ${MONO}`;
    g.textAlign = 'left';
    g.fillStyle = '#e6e9ef';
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
    loupeRows = [];
    g.font = `${Math.max(9, Math.min(12, Math.floor(rh * 0.6)))}px ${MONO}`;
    pb.rows.forEach((r, i) => {
      const yt = y0 + i * rh;
      loupeRows.push({ r, y0: yt, y1: yt + rh });
      if (i === pb.maxAbs) {
        g.fillStyle = LAV;
        g.globalAlpha = 0.9;
        g.fillRect(left - 4, yt + 1, right - left + 4, rh - 2);
        g.globalAlpha = 1;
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
    });
    // Right gutter: high, row size, the max-|Δ| row's price (yellow), low.
    const dec = decimals();
    g.textAlign = 'right';
    g.font = `11px ${MONO}`;
    g.fillStyle = '#cfd5e1';
    g.fillText(pb.high.toFixed(dec), W - 8, y0 + 6);
    g.fillStyle = '#8a90a0';
    g.fillText(`${+(k * app.grid.rowSize).toFixed(dec)}/row`, W - 8, y0 + 20);
    g.fillStyle = '#cfd5e1';
    g.fillText(pb.low.toFixed(dec), W - 8, y0 + rh * n - 6);
    if (pb.maxAbs >= 0) {
      g.fillStyle = POC;
      g.fillText(pb.rows[pb.maxAbs].price.toFixed(dec), W - 8, y0 + pb.maxAbs * rh + rh / 2);
    }
    g.textAlign = 'left';
    g.fillStyle = '#8a90a0';
    g.font = '11px system-ui, sans-serif';
    g.fillText(`← → bar · + − rows${loupeTicks ? '' : ' (auto)'} · Esc closes`, 12, H - 14);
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
    const tag = (ev.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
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
    leg.innerHTML = `<b>Print Pro</b><span>${s.lookback}</span><span title="Tick rows per label row (raised automatically when zoomed out)">${Math.max(s.rowTicks, effTicks).toFixed(2)} Ticks</span><input type="range" min="0.2" max="1" step="0.05" value="${s.opacity}" data-pp="op" title="Label / strip opacity"><span>1</span><span data-pp="gear" title="Settings" style="cursor:pointer">⚙</span><span class="pp-x" data-pp="off" title="Remove Print Pro">×</span>`;
  };
  const render = () => {
    const s = S();
    card.hidden = !enabled;
    card.classList.toggle('collapsed', s.collapsed);
    card.innerHTML = `
      <div class="pp-head" data-pp="collapse"><span>☰</span>Print Pro<span class="pp-caret">${s.collapsed ? '▸' : '▾'}</span></div>
      <div class="pp-row"><button class="pp-btn${s.loupe ? ' on' : ''}" data-pp="loupe" title="Click a bar to open the loupe">Loupe</button></div>
      <div class="pp-row"><button class="pp-btn${s.big ? ' on' : ''}" data-pp="big">Big prints</button><span>$</span><input data-pp="thr" value="${s.threshold}" title="500k, 1M, 2.5M …"></div>
      <div class="pp-row"><div class="pp-seg">${(['classic', 'delta', 'volume'] as const).map((m) => `<button class="pp-btn${s.mode === m ? ' on' : ''}" data-pp="mode" data-m="${m}">${m[0].toUpperCase() + m.slice(1)}</button>`).join('')}</div><button class="pp-btn" data-pp="help">?</button></div>
      ${help ? `<div class="pp-help"><b>Print Pro</b> — dollar delta per price row (buy − sell aggressor $).<br>Delta: net Δ$ · Volume: traded $ · Classic: bid × ask $, diagonal imbalances tinted.<br>Big prints: rows at or above the $ threshold get a pill; the bar's largest |Δ$| row is lavender.<br>Hover a row for Bid / Ask / Δ in $ and ${unitsLabel()}. Loupe: click a bar · ← → bar · + − rows · Esc closes.<br>Needs real trades with sides (crypto, Kraken FX, futures); candle-history bars show the candle line only.</div>` : ''}`;
    renderLegend();
  };
  card.addEventListener('click', (ev) => {
    const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-pp]');
    if (!el) return;
    const s = S();
    const k = el.dataset.pp;
    if (k === 'collapse') set({ collapsed: !s.collapsed });
    else if (k === 'loupe') {
      if (s.loupe) closeLoupe();
      set({ loupe: !s.loupe });
    } else if (k === 'big') set({ big: !s.big });
    else if (k === 'mode') set({ mode: el.dataset.m as PrintMode });
    else if (k === 'help') {
      help = !help;
      render();
    }
  });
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
  // The main legend rebuilds its rows: keep this line first in it.
  const placeLegend = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (ml && ml.firstChild !== leg) ml.prepend(leg);
    const host = ml?.parentElement;
    if (host && card.parentElement !== host) host.append(card);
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
    const lb = prompt('Print Pro — bars to draw (lookback)', String(s.lookback));
    if (lb === null) return;
    const rt = prompt('Print Pro — tick rows per label', String(s.rowTicks));
    if (rt === null) return;
    const un = prompt(`Print Pro — units label (blank = auto: ${unitsLabel()})`, s.units);
    set({ lookback: Math.max(10, Math.min(2000, Math.round(Number(lb)) || s.lookback)), rowTicks: Math.max(1, Math.min(500, Math.round(Number(rt)) || s.rowTicks)), units: (un ?? '').trim().slice(0, 12) });
  };
  // Settings follow the symbol.
  let lastSym = sym();
  const symTimer = setInterval(() => {
    if (sym() !== lastSym) {
      lastSym = sym();
      closeLoupe();
      render();
    }
  }, 1000);

  // ── Ribbon item (Order-flow suite) ──
  const item = document.createElement('div');
  item.className = 'ofsItem';
  item.dataset.ofs = 'printPro';
  const tog = document.createElement('button');
  tog.className = 'ofsTog';
  tog.textContent = 'Print Pro';
  tog.title = 'Print Pro — dollar-delta footprint: Δ$ per price row, big-print pills, row tooltip and a bar loupe';
  const gearBtn = document.createElement('button');
  gearBtn.className = 'ofsGear';
  gearBtn.textContent = '⚙';
  gearBtn.title = 'Print Pro settings';
  item.append(tog, gearBtn);
  const setEnabled = (on: boolean) => {
    enabled = on;
    item.classList.toggle('on', on);
    if (!on) closeLoupe();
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
      mo.disconnect();
      for (const el of [card, leg, tip, loupe, item, style]) el.remove();
      app.dirty = true;
    },
  };
}
