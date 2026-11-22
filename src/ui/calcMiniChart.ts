/**
 * Mini chart for the Prop calc and the Trade calc: the chart's market on a timeframe picked in the window
 * (Chart / 1m … 1D), with the trade's Entry, SL and TP lines drawn on it. The lines can be dragged; the calculator
 * then moves that price and re-sizes the order so the $ profit target stays the same (math in src/exec/propCalc.ts,
 * qtyForProfit). The candles of the picked timeframe also feed the calculators' ATR stop.
 *
 * Usage: const mc = createCalcMiniChart({ app, storeKey, onDrag, tick }); body.prepend(mc.el); mc.setLines([...]);
 */
import type { OrderflowApp } from '../app';
import { Candle, fetchHistoryBars, resample } from '../feeds/history';
import { fillBarGaps } from '../core/footprint';
import { gapFillMs } from '../feeds/gapPolicy';
import { barAfter, tfBucketStart, tfDivides, TIMEFRAMES } from '../core/timeframes';

export interface MiniLine {
  /** 'entry' | 'stop' | 'tp0' … — handed back to onDrag. */
  id: string;
  price: number;
  color: string;
  label: string;
  drag: boolean;
  dashed?: boolean;
}
export const MINI_TFS: ReadonlyArray<readonly [number, string]> = [[0, 'Chart'], ...TIMEFRAMES];

// ── Pure helpers (tests/calcMiniChart.test.ts) ──

/** Low / high of the candles and the lines together. */
export function priceRange(candles: Array<Pick<Candle, 'h' | 'l'>>, prices: number[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const k of candles) {
    if (k.l < lo) lo = k.l;
    if (k.h > hi) hi = k.h;
  }
  for (const p of prices) {
    if (!Number.isFinite(p)) continue;
    if (p < lo) lo = p;
    if (p > hi) hi = p;
  }
  if (!Number.isFinite(lo)) return [0, 1];
  if (hi === lo) {
    const d = Math.abs(hi) * 0.001 || 1;
    return [lo - d, hi + d];
  }
  return [lo, hi];
}

/** Price ↔ y for a range drawn between `top` and `bottom` px, with 6 % headroom either side. */
export function miniScale(lo: number, hi: number, top: number, bottom: number) {
  const pad = (hi - lo) * 0.06;
  const a = lo - pad;
  const b = hi + pad;
  const h = Math.max(1, bottom - top);
  return {
    pToY: (p: number) => top + ((b - p) / (b - a)) * h,
    yToP: (y: number) => b - ((y - top) / h) * (b - a),
  };
}

/** The draggable line nearest to y, within `tol` px. */
export function pickLine(lines: MiniLine[], y: number, pToY: (p: number) => number, tol = 6): MiniLine | undefined {
  let best: MiniLine | undefined;
  let bd = tol + 1e-9;
  for (const l of lines) {
    if (!l.drag || !Number.isFinite(l.price)) continue;
    const d = Math.abs(pToY(l.price) - y);
    if (d <= bd) {
      bd = d;
      best = l;
    }
  }
  return best;
}

export const snapTick = (p: number, tick: number) => (tick > 0 ? Number((Math.round(p / tick) * tick).toPrecision(12)) : p);

/** Simple ATR(n) of the closed candles (the last, still-forming candle is left out). */
export function atrOf(candles: Array<Pick<Candle, 'h' | 'l' | 'c'>>, n = 14): number | undefined {
  const b = candles.slice(-(n + 2), -1);
  if (b.length < n + 1) return undefined;
  let sum = 0;
  for (let i = 1; i < b.length; i++) sum += Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
  return sum / (b.length - 1);
}

// ── Component ──

export interface CalcMiniChart {
  el: HTMLElement;
  setLines(lines: MiniLine[]): void;
  /** Candles of the picked timeframe (for the ATR stop). */
  candles(): Candle[];
  /** Picked timeframe in ms (0 = the chart's own). */
  tfMs(): number;
  tfLabel(): string;
  destroy(): void;
}

const CSS = `
.cmc{border:1px solid var(--border,#2c1d14);border-radius:6px;padding:4px 6px;margin:0 0 8px;display:flex;flex-direction:column;gap:3px;grid-column:1/-1}
.cmc-h{display:flex;gap:6px;align-items:center;font-size:11px;color:var(--muted,#a8957d);flex-wrap:wrap}
.cmc-h b{color:var(--accent,#f2b705)}
.cmc-h select{font-size:11px;padding:1px 3px;width:auto}
.cmc-h .cmc-sp{flex:1}
.cmc-h button{font-size:11px;padding:1px 7px}
.cmc canvas{width:100%;height:220px;display:block;touch-action:none}
.cmc.cmc-off canvas{display:none}`;

export function createCalcMiniChart(o: { app: OrderflowApp; storeKey: string; onDrag: (id: string, price: number, done: boolean) => void; onTf?: () => void; tick: () => number }): CalcMiniChart {
  const { app } = o;
  if (!document.getElementById('cmc-style')) {
    const st = document.createElement('style');
    st.id = 'cmc-style';
    st.textContent = CSS;
    document.head.append(st);
  }
  const pref = (() => {
    try {
      return { tf: 0, on: true, ...(JSON.parse(localStorage.getItem(o.storeKey) ?? '{}') as { tf?: number; on?: boolean }) };
    } catch {
      return { tf: 0, on: true };
    }
  })();
  if (!MINI_TFS.some(([v]) => v === pref.tf)) pref.tf = 0;
  const savePref = () => {
    try {
      localStorage.setItem(o.storeKey, JSON.stringify(pref));
    } catch {
      /* storage unavailable */
    }
  };

  const el = document.createElement('div');
  el.className = `cmc${pref.on ? '' : ' cmc-off'}`;
  el.innerHTML = `<div class="cmc-h"><b>Chart</b><select data-cmc="tf" title="Timeframe of the mini chart (its candles also set the ATR stop)">${MINI_TFS.map(([v, l]) => `<option value="${v}"${v === pref.tf ? ' selected' : ''}>${l}</option>`).join('')}</select><span class="cmc-msg"></span><span class="cmc-sp"></span><button data-cmc="toggle">${pref.on ? 'Hide' : 'Show'}</button></div><canvas></canvas>`;
  const canvas = el.querySelector('canvas')!;
  const msg = el.querySelector<HTMLElement>('.cmc-msg')!;
  const sel = el.querySelector<HTMLSelectElement>('[data-cmc="tf"]')!;
  const toggle = el.querySelector<HTMLButtonElement>('[data-cmc="toggle"]')!;
  // The calculators listen for change / click on their body: keep the chart's own controls to itself.
  const stop = (e: Event) => e.stopPropagation();
  for (const ev of ['change', 'input', 'click', 'keydown']) el.addEventListener(ev, stop);
  sel.addEventListener('change', () => {
    pref.tf = Number(sel.value);
    savePref();
    void load(true);
    draw();
    o.onTf?.();
  });
  toggle.addEventListener('click', () => {
    pref.on = !pref.on;
    savePref();
    el.classList.toggle('cmc-off', !pref.on);
    toggle.textContent = pref.on ? 'Hide' : 'Show';
    draw();
  });

  // ── Candles ──
  let fetched: Candle[] = [];
  let fetchedKey = '';
  let fetchedAt = 0;
  let loading = false;
  let note = '';
  const chartTf = () => app.cfg?.timeframeMs ?? 60_000;
  const chartCandles = (): Candle[] => (app.fp?.bars ?? []).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
  const keyNow = () => `${app.feed?.feedKind ?? ''}|${app.feed?.symbol ?? ''}|${pref.tf}`;
  const load = async (force = false) => {
    const tf = pref.tf;
    if (!tf || !app.feed || loading) return;
    const key = keyNow();
    if (!force && key === fetchedKey && Date.now() - fetchedAt < 60_000) return;
    loading = true;
    try {
      const bars = fillBarGaps(await fetchHistoryBars(app.feed, tf, app.grid, 150), tf, gapFillMs(app.feed));
      if (key !== keyNow()) return;
      fetched = bars.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
      note = fetched.length ? '' : 'No history for this timeframe — built from the chart bars.';
    } catch {
      if (key === keyNow()) {
        fetched = [];
        note = 'History request failed — built from the chart bars.';
      }
    } finally {
      fetchedKey = key;
      fetchedAt = Date.now();
      loading = false;
      draw();
      o.onTf?.();
    }
  };
  const candles = (): Candle[] => {
    const tf = pref.tf;
    if (!tf) return chartCandles();
    let out: Candle[];
    if (fetched.length && fetchedKey === keyNow()) out = fetched.map((k) => ({ ...k }));
    else {
      const ct = chartTf();
      out = tf >= ct && tfDivides(ct, tf) ? resample(chartCandles(), tf, ct) : chartCandles();
    }
    // The live price moves the newest candle (or opens the next one).
    const p = app.lastTrade?.price;
    const lastK = out[out.length - 1];
    if (p !== undefined && Number.isFinite(p) && lastK) {
      const now = Date.now();
      if (now >= barAfter(lastK.t, tf)) out.push({ t: tfBucketStart(now, tf), o: lastK.c, h: Math.max(lastK.c, p), l: Math.min(lastK.c, p), c: p, v: 0 });
      else Object.assign(lastK, { c: p, h: Math.max(lastK.h, p), l: Math.min(lastK.l, p) });
    }
    return out;
  };

  // ── Drawing ──
  let lines: MiniLine[] = [];
  let frozen: ReturnType<typeof miniScale> | undefined;
  let scale: ReturnType<typeof miniScale> | undefined;
  let dragging: { id: string; price: number } | undefined;
  const AXIS = 62;
  const draw = () => {
    if (!pref.on || !canvas.isConnected) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(50, canvas.clientWidth);
    const h = Math.max(50, canvas.clientHeight);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const plotW = w - AXIS;
    const step = 7;
    const view = candles().slice(-Math.max(5, Math.floor(plotW / step)));
    const [lo, hi] = priceRange(view, lines.map((l) => l.price));
    scale = frozen ?? miniScale(lo, hi, 6, h - 6);
    const sc = scale;
    const tick = o.tick();
    const dec = tick > 0 ? Math.min(8, Math.max(0, Math.ceil(-Math.log10(tick) - 1e-9))) : 5;
    const fmt = (p: number) => p.toFixed(dec);
    // Shaded reward / risk zones between the entry and the first TP / the stop.
    const en = lines.find((l) => l.id === 'entry');
    const sl = lines.find((l) => l.id === 'stop');
    const tp = lines.find((l) => l.id.startsWith('tp'));
    const zone = (a: MiniLine | undefined, b: MiniLine | undefined, c: string) => {
      if (!a || !b || !Number.isFinite(a.price) || !Number.isFinite(b.price)) return;
      const y1 = sc.pToY(a.price);
      const y2 = sc.pToY(b.price);
      g.fillStyle = c;
      g.fillRect(0, Math.min(y1, y2), plotW, Math.abs(y2 - y1));
    };
    zone(en, tp, 'rgba(38,166,154,.10)');
    zone(en, sl, 'rgba(239,83,80,.10)');
    // Candles.
    const x0 = plotW - view.length * step;
    view.forEach((k, i) => {
      const x = Math.round(x0 + i * step + step / 2);
      g.strokeStyle = g.fillStyle = k.c >= k.o ? '#26a69a' : '#ef5350';
      g.beginPath();
      g.moveTo(x + 0.5, sc.pToY(k.h));
      g.lineTo(x + 0.5, sc.pToY(k.l));
      g.stroke();
      const yo = sc.pToY(k.o);
      const yc = sc.pToY(k.c);
      g.fillRect(x - 2, Math.min(yo, yc), 5, Math.max(1, Math.abs(yc - yo)));
    });
    // Price axis.
    g.fillStyle = 'rgba(255,255,255,.03)';
    g.fillRect(plotW, 0, AXIS, h);
    g.font = '10px system-ui, sans-serif';
    g.fillStyle = '#8a7a68';
    for (let i = 0; i <= 4; i++) {
      const y = 10 + ((h - 20) * i) / 4;
      g.fillText(fmt(sc.yToP(y)), plotW + 4, y + 3);
    }
    // Lines with their labels.
    g.font = '11px system-ui, sans-serif';
    for (const l of lines) {
      if (!Number.isFinite(l.price)) continue;
      const y = Math.round(sc.pToY(l.price)) + 0.5;
      if (y < -2 || y > h + 2) continue;
      g.strokeStyle = l.color;
      g.lineWidth = dragging?.id === l.id ? 2 : 1;
      g.setLineDash(l.dashed ? [5, 4] : []);
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(plotW, y);
      g.stroke();
      g.setLineDash([]);
      g.lineWidth = 1;
      const text = `${l.drag ? '⇕ ' : ''}${l.label}`;
      const tw = g.measureText(text).width + 8;
      // Draggable lines are labelled on the left, fixed ones (breakeven) on the right, so they never cover each other.
      const lx = l.drag ? 4 : plotW - tw - 4;
      g.fillStyle = l.color;
      g.fillRect(lx, y - 8, tw, 15);
      g.fillRect(plotW, y - 8, AXIS, 15);
      g.fillStyle = '#111';
      g.fillText(text, lx + 4, y + 4);
      g.fillText(fmt(l.price), plotW + 4, y + 4);
    }
    msg.textContent = note || (view.length ? 'Drag Entry / SL / TP — the size changes, the $ profit target stays.' : 'Start a feed to see the chart.');
  };

  // ── Dragging ──
  const yOf = (e: PointerEvent) => e.clientY - canvas.getBoundingClientRect().top;
  let raf = 0;
  canvas.addEventListener('pointerdown', (e) => {
    if (!scale) return;
    const l = pickLine(lines, yOf(e), scale.pToY);
    if (!l) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    frozen = scale; // the scale stays still while dragging, so the line follows the mouse
    dragging = { id: l.id, price: l.price };
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!scale) return;
    if (!dragging) {
      canvas.style.cursor = pickLine(lines, yOf(e), scale.pToY) ? 'ns-resize' : 'default';
      return;
    }
    dragging.price = snapTick(scale.yToP(yOf(e)), o.tick());
    if (!raf)
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (dragging) o.onDrag(dragging.id, dragging.price, false);
      });
  });
  const end = (e: PointerEvent) => {
    if (!dragging) return;
    const d = dragging;
    dragging = undefined;
    frozen = undefined;
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    cancelAnimationFrame(raf);
    raf = 0;
    o.onDrag(d.id, d.price, true);
    draw();
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => draw()) : undefined;
  ro?.observe(canvas);
  const timer = setInterval(() => {
    void load();
    if (!dragging) draw();
  }, 1000);
  void load();

  return {
    el,
    setLines(next) {
      lines = next;
      // While a line is dragged it stays under the mouse even if the calculator snapped or rejected the price.
      const d = dragging;
      if (d) lines = lines.map((l) => (l.id === d.id ? { ...l, price: d.price } : l));
      draw();
    },
    candles,
    tfMs: () => pref.tf,
    tfLabel: () => MINI_TFS.find(([v]) => v === pref.tf)?.[1] ?? 'Chart',
    destroy() {
      clearInterval(timer);
      ro?.disconnect();
      el.remove();
    },
  };
}
