/**
 * Pulse V2 (Beta) (Indicators → Order-flow suite → Pulse V2): rolling-profile heat bands drawn UNDER the bars
 * (chart.underlay, with a scan-line texture) and a glowing POC glide line ABOVE them (chart.overlay). Closed segments
 * are computed once and cached; only the live segment recomputes (≤ 4 Hz). Hover an HVN cluster for its outline and
 * card (`$68.67M / 3 bins · 6.2% of profile · lo – hi · 1h 15m`, click pins it); elsewhere a band shows its vol$ / Δ.
 * Highlight any area with the pointer (legend ✎, or Ctrl+drag any time): the dragged box gets the same card.
 * Data: src/indicators/pulseV2.ts.
 *
 * Usage (main.ts): mountPulseV2({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { fmtCompact } from '../indicators/printPro';
import { areaStats, DEFAULT_PULSE, fmtDuration, linkClusters, pocColor, pocGlide, PulseCluster, PulseParams, PulseSegment, pulseWindow } from '../indicators/pulseV2';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';

const KEY = 'trademax.pulseV2.v1';
const CSS = `
.pv-pop{position:absolute;left:8px;top:64px;z-index:7;width:250px;background:rgba(21,16,14,.97);border:1px solid #3a2a20;border-radius:8px;padding:8px 10px;font:12px system-ui,sans-serif;color:#eadfce;display:grid;grid-template-columns:1fr 90px;gap:6px 8px;align-items:center}
.pv-pop h4{grid-column:1/-1;margin:0 0 2px;font-size:12px}
.pv-pop input,.pv-pop select{background:#0e0a09;border:1px solid #3a2a20;color:#eadfce;border-radius:5px;padding:3px 5px;font:12px system-ui,sans-serif;width:100%;box-sizing:border-box}
.pv-pop input[type=checkbox]{width:auto;justify-self:start}
.pv-pop .pv-close{grid-column:1/-1;justify-self:end;background:#241914;border:1px solid #3a2a20;color:#eadfce;border-radius:6px;padding:3px 10px;cursor:pointer}
.pv-tip{position:fixed;z-index:59;pointer-events:none;background:#15100e;border:1px solid #3a2a20;border-radius:6px;padding:6px 9px;font:12px ui-monospace,Menlo,Consolas,monospace;color:#eadfce;white-space:pre}
.pv-leg b{color:var(--accent);font-weight:600}
.pv-card{position:fixed;z-index:58;background:#15100e;border:1px solid #3a2a20;border-left:3px solid var(--accent);border-radius:6px;padding:6px 26px 6px 10px;font:12px ui-monospace,Menlo,Consolas,monospace;color:#eadfce;white-space:nowrap;pointer-events:none}
.pv-card.pinned{pointer-events:auto}
.pv-card b{display:block;color:var(--accent);font-size:14px;font-weight:700;margin-bottom:2px}
.pv-card .pv-x{position:absolute;right:7px;top:5px;cursor:pointer;color:#a8957d;pointer-events:auto}
`;
/** $68.67M / $412.50k / $1.20B */
const money2 = (x: number) => {
  const a = Math.abs(x);
  return a >= 1e9 ? `$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `$${(a / 1e3).toFixed(2)}k` : `$${a.toFixed(0)}`;
};
/** Cached scan-line pattern: one darker 1px line every 3px. */
let scan: HTMLCanvasElement | undefined;
const scanCanvas = () => {
  if (scan) return scan;
  scan = document.createElement('canvas');
  scan.width = 4;
  scan.height = 3;
  const g = scan.getContext('2d')!;
  g.fillStyle = 'rgba(5,7,14,0.55)';
  g.fillRect(0, 0, 4, 1);
  return scan;
};

export function mountPulseV2(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  const stored = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<PulseParams> & { enabled?: boolean };
    } catch {
      return {};
    }
  })();
  let enabled = !!stored.enabled;
  // Settings saved by the first Pulse V2 (delta colours, percentile cut) predate pocSmooth: keep only the shared ones.
  if (stored.pocSmooth === undefined) for (const k of ['colorMode', 'opacity', 'minPct'] as const) delete stored[k];
  let p: PulseParams = { ...DEFAULT_PULSE, ...stored };
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ ...p, enabled }));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Segment cache ──
  let cacheKey = '';
  const closed = new Map<number, PulseSegment>();
  let liveSeg: PulseSegment | undefined;
  let liveAt = 0;
  const bars = (): FootprintBar[] => (app.fp?.bars ?? []) as FootprintBar[];
  const segment = (from: number): PulseSegment | undefined => {
    const bs = bars();
    if (!app.grid || from >= bs.length) return undefined;
    const key = `${p.lookback}|${p.bands}|${p.step}|${p.minPct}|${p.colorMode}|${p.intensity}|${p.hvnPct}|${app.grid.rowSize}`;
    if (key !== cacheKey || (closed.size && ![...closed.values()].some((s) => bs[s.from]?.start !== undefined))) {
      closed.clear();
      liveSeg = undefined;
      cacheKey = key;
    }
    const step = Math.max(1, Math.round(p.step));
    const to = Math.min(bs.length - 1, from + step - 1);
    const isClosed = from + step - 1 < bs.length - 1;
    const build = (): PulseSegment => {
      const seg: PulseSegment = { from, to, ...pulseWindow(bs, app.grid!, to, p) };
      // Cluster age: carried over from the previous segment's overlapping nodes (when that one is cached).
      const before = from >= step ? closed.get(bs[from - step].start) : undefined;
      if (seg.clusters) linkClusters(before?.clusters, seg.clusters);
      return seg;
    };
    if (isClosed) {
      let s = closed.get(bs[from].start);
      if (!s) closed.set(bs[from].start, (s = build()));
      return { ...s, from, to };
    }
    const now = Date.now();
    if (!liveSeg || liveSeg.from !== from || now - liveAt > 250) {
      liveSeg = build();
      liveAt = now;
    }
    return liveSeg;
  };
  let lastFp: unknown;

  // ── Underlay: heat bands ──
  type Drawn = { seg: PulseSegment; x0: number; x1: number };
  let drawn: Drawn[] = [];
  let glide: Array<{ bar: number; price: number; intensity: number }> = [];
  let dead = false;
  const prev = chart.underlay;
  chart.underlay = (g, t) => {
    prev?.(g, t);
    drawn = [];
    glide = [];
    if (dead || !enabled || !app.fp || !app.grid || t.priceBased) return;
    if (lastFp !== app.fp) {
      closed.clear();
      liveSeg = undefined;
      lastFp = app.fp;
    }
    const bs = bars();
    const series = t.series ?? [];
    if (!bs.length || !series.length) return;
    const firstStart = (series[Math.max(0, t.first)] as { start: number }).start;
    const lastStart = (series[Math.min(series.length - 1, t.last)] as { start: number }).start;
    // fp index range on screen (binary searches by start time).
    const idx = (ts: number) => {
      let lo = 0;
      let hi = bs.length - 1;
      while (lo < hi) {
        const m = (lo + hi + 1) >> 1;
        if (bs[m].start <= ts) lo = m;
        else hi = m - 1;
      }
      return lo;
    };
    const iA = idx(firstStart);
    const iB = idx(lastStart);
    const step = Math.max(1, Math.round(p.step));
    const tf = app.cfg.timeframeMs;
    const top = t.priceTop ?? 0;
    g.save();
    g.beginPath();
    g.rect(0, top, t.plotRight, t.priceBottom - top);
    g.clip();
    g.globalAlpha = p.opacity;
    // A few segments before the screen warm the glide EMA (and age the clusters) so the line enters already settled.
    const warmBars = Math.ceil(3 / Math.max(0.05, p.pocSmooth));
    const warm = Math.max(0, (Math.floor(iA / step) - Math.ceil(warmBars / step)) * step);
    const segs: PulseSegment[] = [];
    for (let s0 = warm; s0 <= iB; s0 += step) {
      const seg = segment(s0);
      if (!seg) continue;
      segs.push(seg);
      if (seg.to < iA) continue;
      const x0 = Math.round(t.tsToX(bs[seg.from].start));
      const last = seg.to >= bs.length - 1;
      const x1 = last && p.extendLast ? Math.round(t.plotRight) : Math.round(t.tsToX(bs[seg.to].start + tf));
      if (x1 <= x0) continue;
      drawn.push({ seg, x0, x1 });
      let yMin = Infinity;
      let yMax = -Infinity;
      for (const b of seg.blocks) {
        const yTop = Math.round(t.pToY(b.hi));
        const yBot = Math.round(t.pToY(b.lo));
        g.fillStyle = b.color;
        g.fillRect(x0, Math.min(yTop, yBot), x1 - x0, Math.max(1, Math.abs(yBot - yTop)));
        yMin = Math.min(yMin, yTop, yBot);
        yMax = Math.max(yMax, yTop, yBot);
      }
      if (p.texture && Number.isFinite(yMin)) {
        const pat = g.createPattern(scanCanvas(), 'repeat');
        if (pat) {
          g.save();
          g.globalAlpha = 1;
          g.fillStyle = pat;
          g.fillRect(x0, yMin, x1 - x0, yMax - yMin);
          g.restore();
        }
      }
    }
    g.restore();
    if (p.pocLine) glide = pocGlide(segs, p.pocSmooth).filter((q) => q.bar >= iA - 1 && q.bar <= iB + 1);
  };

  // ── Overlay: POC glide line + hovered / pinned cluster outline ──
  type Hit = { seg: PulseSegment; c: PulseCluster; x0: number; x1: number };
  let hover: Hit | undefined;
  let pinned: Hit | undefined;
  const prevOv = chart.overlay;
  chart.overlay = (g, t) => {
    prevOv?.(g, t);
    if (dead || !enabled || !app.fp || t.priceBased) return;
    const bs = bars();
    const top = t.priceTop ?? 0;
    g.save();
    g.beginPath();
    g.rect(0, top, t.plotRight, t.priceBottom - top);
    g.clip();
    if (glide.length > 1) {
      const half = app.cfg.timeframeMs / 2;
      const pts = glide.filter((q) => bs[q.bar]).map((q) => ({ x: t.tsToX(bs[q.bar].start + half), y: t.pToY(q.price), c: pocColor(q.intensity) }));
      g.lineJoin = 'round';
      g.lineCap = 'round';
      // Bloom: wide soft orange passes with a red glow under the core.
      for (const [w, a] of [
        [11, 0.12],
        [6, 0.24],
      ] as const) {
        g.globalAlpha = a;
        g.lineWidth = w;
        g.strokeStyle = '#ff8a00';
        g.shadowColor = '#ff3b30';
        g.shadowBlur = 8;
        g.beginPath();
        pts.forEach((q, k) => (k ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y)));
        g.stroke();
      }
      g.shadowBlur = 0;
      g.globalAlpha = 1;
      g.lineWidth = 2.5;
      for (let k = 1; k < pts.length; k++) {
        g.strokeStyle = pts[k].c;
        g.beginPath();
        g.moveTo(pts[k - 1].x, pts[k - 1].y);
        g.lineTo(pts[k].x, pts[k].y);
        g.stroke();
      }
    }
    for (const h of [pinned, hover]) {
      if (!h) continue;
      const y0 = Math.round(t.pToY(h.c.hi)) + 0.5;
      const y1 = Math.round(t.pToY(h.c.lo)) + 0.5;
      g.lineWidth = 2;
      g.strokeStyle = h.c.poc ? '#ff6a3d' : '#f5b342';
      g.strokeRect(h.x0 + 0.5, Math.min(y0, y1), h.x1 - h.x0 - 1, Math.abs(y1 - y0));
    }
    const ab = areaBox(t);
    if (ab) {
      g.fillStyle = 'rgba(245,179,66,0.08)';
      g.fillRect(ab.x0, ab.y0, ab.x1 - ab.x0, ab.y1 - ab.y0);
      g.lineWidth = 2;
      g.strokeStyle = '#f5b342';
      g.strokeRect(Math.round(ab.x0) + 0.5, Math.round(ab.y0) + 0.5, Math.round(ab.x1 - ab.x0) - 1, Math.round(ab.y1 - ab.y0));
    }
    g.restore();
  };

  // ── Pointer-highlighted area (✎ in the legend, or Ctrl+drag) ──
  type Area = { i0: number; i1: number; hi: number; lo: number };
  let area: Area | undefined;
  let selArmed = false;
  let sel: { sx: number; sy: number; moved: boolean } | undefined;
  let swallowClick = false;
  /** fp index of the last bar starting at or before ts. */
  const barAt = (ts: number) => {
    const bs = bars();
    let lo = 0;
    let hi = bs.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (bs[m].start <= ts) lo = m;
      else hi = m - 1;
    }
    return lo;
  };
  const areaBox = (t: NonNullable<ChartView['transform']>) => {
    const bs = bars();
    if (!area || !bs[area.i0] || !bs[area.i1]) return undefined;
    const ya = t.pToY(area.hi);
    const yb = t.pToY(area.lo);
    return { x0: t.tsToX(bs[area.i0].start), x1: t.tsToX(bs[area.i1].start + app.cfg.timeframeMs), y0: Math.min(ya, yb), y1: Math.max(ya, yb) };
  };
  const areaFrom = (x0: number, y0: number, x1: number, y1: number): Area | undefined => {
    const t = chart.transform;
    if (!t || !bars().length) return undefined;
    const a = barAt(t.xToTs(Math.min(x0, x1)));
    const b = barAt(t.xToTs(Math.max(x0, x1)));
    const pa = t.yToP(y0);
    const pb = t.yToP(y1);
    return { i0: Math.min(a, b), i1: Math.max(a, b), hi: Math.max(pa, pb), lo: Math.min(pa, pb) };
  };
  const inPlot = (x: number, y: number) => {
    const t = chart.transform;
    return !!t && !t.priceBased && x >= 0 && x < t.plotRight && y >= (t.priceTop ?? 0) && y <= t.priceBottom;
  };
  const showArea = () => {
    const t = chart.transform;
    const c = canvas();
    if (!area || !t || !c || !app.grid) return void (acard.hidden = true);
    const bs = bars();
    const st = areaStats(bs, app.grid, area.i0, area.i1, area.lo, area.hi);
    const dec = Math.max(0, -Math.floor(Math.log10(app.grid.rowSize) + 1e-9));
    // Bins as Pulse counts them: the band height of the segment under the area's middle bar.
    const mid = drawn.find((q) => q.seg.from <= (area!.i0 + area!.i1) >> 1 && q.seg.to >= (area!.i0 + area!.i1) >> 1);
    const band = mid?.seg.blocks[0] ? mid.seg.blocks[0].hi - mid.seg.blocks[0].lo : app.grid.rowSize;
    const nb = Math.max(1, Math.round((area.hi - area.lo) / band));
    const dur = fmtDuration((area.i1 - area.i0 + 1) * app.cfg.timeframeMs);
    const dc = st.delta$ >= 0 ? '#2ee6a0' : '#ff5c6c';
    acard.innerHTML = `<b>${money2(st.vol$)}</b>${nb} bin${nb === 1 ? '' : 's'} · ${(st.share * 100).toFixed(1)}% of profile · ${area.lo.toFixed(dec)} – ${area.hi.toFixed(dec)} · ${dur} · Δ <span style="color:${dc}">${st.delta$ >= 0 ? '+' : '-'}${money2(st.delta$)}</span><span class="pv-x" data-pv="unarea" title="Close">×</span>`;
    acard.hidden = false;
    const ab = areaBox(t)!;
    const rc = c.getBoundingClientRect();
    acard.style.left = `${Math.max(4, Math.min(window.innerWidth - acard.offsetWidth - 4, rc.left + ab.x0))}px`;
    acard.style.top = `${Math.max(4, rc.top + ab.y0 - acard.offsetHeight - 8)}px`;
  };
  const clearArea = () => {
    area = undefined;
    acard.hidden = true;
    app.dirty = true;
  };
  const localXY = (ev: MouseEvent) => {
    const rc = canvas()!.getBoundingClientRect();
    return { x: ev.clientX - rc.left, y: ev.clientY - rc.top };
  };
  const onSelDown = (ev: MouseEvent) => {
    const c = canvas();
    if (!enabled || dead || !c || ev.target !== c || ev.button !== 0 || !(selArmed || ev.ctrlKey)) return;
    const { x, y } = localXY(ev);
    if (!inPlot(x, y)) return;
    ev.stopImmediatePropagation();
    ev.preventDefault();
    sel = { sx: x, sy: y, moved: false };
  };
  const onSelMove = (ev: MouseEvent) => {
    if (!sel) return;
    const { x, y } = localXY(ev);
    if (!sel.moved && Math.hypot(x - sel.sx, y - sel.sy) < 4) return;
    sel.moved = true;
    area = areaFrom(sel.sx, sel.sy, x, y);
    acard.hidden = true;
    ev.stopImmediatePropagation();
    app.dirty = true;
  };
  const onSelUp = (ev: MouseEvent) => {
    if (!sel) return;
    const moved = sel.moved;
    sel = undefined;
    swallowClick = true;
    setTimeout(() => (swallowClick = false), 0);
    ev.stopImmediatePropagation();
    if (!moved) return;
    if (selArmed) {
      selArmed = false;
      renderLegend();
    }
    // Card once the outline is on screen (the box geometry comes from the next frame's transform).
    requestAnimationFrame(showArea);
  };
  const onSelCursor = (ev: MouseEvent) => {
    const c = canvas();
    if (!c || ev.target !== c || !enabled) return;
    const { x, y } = localXY(ev);
    if (sel || ((selArmed || ev.ctrlKey) && inPlot(x, y))) c.style.cursor = 'crosshair';
    else if (c.style.cursor === 'crosshair' && !ev.shiftKey) c.style.cursor = '';
  };
  window.addEventListener('mousedown', onSelDown, true);
  window.addEventListener('mousemove', onSelMove, true);
  window.addEventListener('mouseup', onSelUp, true);
  window.addEventListener('mousemove', onSelCursor);
  const onSelKey = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape' || (!selArmed && !area)) return;
    const tag = (ev.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (selArmed) {
      selArmed = false;
      renderLegend();
    } else clearArea();
  };
  window.addEventListener('keydown', onSelKey);

  // ── Tooltip + cluster card ──
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);
  const tip = document.createElement('div');
  tip.className = 'pv-tip';
  tip.hidden = true;
  document.body.append(tip);
  const card = document.createElement('div');
  card.className = 'pv-card';
  card.hidden = true;
  document.body.append(card);
  const acard = document.createElement('div');
  acard.className = 'pv-card pinned';
  acard.hidden = true;
  document.body.append(acard);
  acard.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).dataset.pv === 'unarea') clearArea();
  });
  const canvas = () => document.getElementById('chart') as HTMLCanvasElement | null;
  const showCard = (h: Hit, cx: number, cy: number, pin: boolean) => {
    const bs = bars();
    const dec = Math.max(0, -Math.floor(Math.log10(app.grid!.rowSize) + 1e-9));
    const age = fmtDuration((bs[h.seg.to]?.start ?? h.c.firstSeen) + app.cfg.timeframeMs - h.c.firstSeen);
    card.classList.toggle('pinned', pin);
    card.innerHTML = `<b>${money2(h.c.vol$)}</b>${h.c.bins} bin${h.c.bins === 1 ? '' : 's'} · ${(h.c.share * 100).toFixed(1)}% of profile · ${h.c.lo.toFixed(dec)} – ${h.c.hi.toFixed(dec)} · ${age}${h.c.poc ? ' · POC' : ''}<span class="pv-x" data-pv="unpin" title="Close">×</span>`;
    card.hidden = false;
    card.style.left = `${Math.max(4, Math.min(window.innerWidth - card.offsetWidth - 4, cx + 14))}px`;
    card.style.top = `${Math.max(4, Math.min(window.innerHeight - card.offsetHeight - 4, cy - card.offsetHeight - 10))}px`;
  };
  card.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).dataset.pv !== 'unpin') return;
    pinned = undefined;
    card.hidden = true;
    app.dirty = true;
  });
  const at = (ev: MouseEvent) => {
    const t = chart.transform!;
    const rc = canvas()!.getBoundingClientRect();
    const x = ev.clientX - rc.left;
    return { x, price: t.yToP(ev.clientY - rc.top), d: drawn.find((q) => x >= q.x0 && x < q.x1) };
  };
  const hitAt = (ev: MouseEvent): Hit | undefined => {
    if (!chart.transform || !p.clusters) return undefined;
    const { price, d } = at(ev);
    const c = d?.seg.clusters?.find((q) => price >= q.lo && price < q.hi);
    return d && c ? { seg: d.seg, c, x0: d.x0, x1: d.x1 } : undefined;
  };
  const onMove = (ev: MouseEvent) => {
    const t = chart.transform;
    // Print Pro's row tooltip wins while the pointer is on one of its columns.
    if (!enabled || !t || !app.grid || document.body.dataset.ppHover === '1' || document.body.dataset.xrHover === '1') {
      tip.hidden = true;
      if (hover) (hover = undefined), (app.dirty = true);
      if (!pinned) card.hidden = true;
      return;
    }
    const h = hitAt(ev);
    if (h?.c !== hover?.c) {
      hover = h;
      app.dirty = true;
    }
    if (h) {
      tip.hidden = true;
      if (!pinned) showCard(h, ev.clientX, ev.clientY, false);
      return;
    }
    if (!pinned) card.hidden = true;
    const { price, d } = at(ev);
    const b = d?.seg.blocks.find((q) => price >= q.lo && price < q.hi);
    if (!d || !b) return void (tip.hidden = true);
    const bs = bars();
    const dec = Math.max(0, -Math.floor(Math.log10(app.grid.rowSize) + 1e-9));
    const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    const col = b.delta$ >= 0 ? '#2ee6a0' : '#ff5c6c';
    tip.innerHTML = `<b style="color:#eadfce">${b.lo.toFixed(dec)} – ${b.hi.toFixed(dec)}</b>\nvol    $${fmtCompact(b.vol$, false)}  ${(b.intensity * 100).toFixed(0)} % of max\nΔ      <span style="color:${col}">${b.delta$ >= 0 ? '+' : '-'}$${fmtCompact(Math.abs(b.delta$), false)}</span>  ${(b.ratio * 100).toFixed(0)} %\nwindow ${time(bs[d.seg.from].start)}–${time(bs[d.seg.to].start + app.cfg.timeframeMs)} UTC`;
    tip.hidden = false;
    tip.style.left = `${Math.min(window.innerWidth - tip.offsetWidth - 4, ev.clientX + 14)}px`;
    tip.style.top = `${Math.min(window.innerHeight - tip.offsetHeight - 4, ev.clientY + 14)}px`;
  };
  const onClick = (ev: MouseEvent) => {
    if (swallowClick) return;
    if (!enabled || document.body.dataset.ppHover === '1' || document.body.dataset.xrHover === '1') return;
    const h = hitAt(ev);
    if (h) {
      pinned = h;
      showCard(h, ev.clientX, ev.clientY, true);
    } else if (pinned) {
      pinned = undefined;
      card.hidden = true;
    } else return;
    app.dirty = true;
  };
  const hide = () => {
    tip.hidden = true;
    if (hover) (hover = undefined), (app.dirty = true);
    if (!pinned) card.hidden = true;
  };
  const attach = () => {
    const c = canvas();
    if (!c) return void setTimeout(attach, 500);
    c.addEventListener('mousemove', onMove);
    c.addEventListener('mouseleave', hide);
    c.addEventListener('click', onClick);
  };
  attach();

  // ── Legend line + settings popover ──
  const leg = document.createElement('div');
  leg.className = 'indLegRow pv-leg';
  const pop = document.createElement('div');
  pop.className = 'pv-pop';
  pop.hidden = true;
  const renderLegend = () => {
    leg.hidden = !enabled;
    leg.innerHTML = `<b>TM Pulse V2 (Beta)</b><span>${p.lookback}</span><span>${p.bands}</span><span>${p.step}</span><span>${p.pocSmooth.toFixed(2)}</span><span>${p.hvnPct}</span><span data-pv="sel" title="Highlight an area with the pointer (or Ctrl+drag any time)" style="cursor:pointer;${selArmed ? 'color:#f5b342' : ''}">✎</span><span data-pv="gear" title="Settings" style="cursor:pointer">⚙</span><span data-pv="off" title="Remove TM Pulse V2" style="cursor:pointer;opacity:.7">×</span>`;
  };
  const renderPop = () => {
    pop.innerHTML = `<h4>TM Pulse V2 (Beta)</h4>
      <label>Lookback (bars)</label><input data-k="lookback" type="number" min="10" max="2000" value="${p.lookback}">
      <label>Bins</label><input data-k="bands" type="number" min="4" max="200" value="${p.bands}">
      <label>Step (bars)</label><input data-k="step" type="number" min="1" max="200" value="${p.step}">
      <label>POC smooth (EMA α)</label><input data-k="pocSmooth" type="number" min="0.05" max="1" step="0.05" value="${p.pocSmooth}">
      <label>HVN top %</label><input data-k="hvnPct" type="number" min="1" max="100" value="${p.hvnPct}">
      <label>Colour by</label><select data-k="colorMode"><option value="volume"${p.colorMode === 'volume' ? ' selected' : ''}>Volume heat</option><option value="delta"${p.colorMode === 'delta' ? ' selected' : ''}>Delta (buy/sell)</option></select>
      <label>Intensity</label><select data-k="intensity"><option value="max"${p.intensity === 'max' ? ' selected' : ''}>vol ÷ max</option><option value="pct"${p.intensity === 'pct' ? ' selected' : ''}>Percentile rank</option></select>
      <label>Opacity</label><input data-k="opacity" type="number" min="0.05" max="1" step="0.05" value="${p.opacity}">
      <label>Quiet below percentile</label><input data-k="minPct" type="number" min="0" max="99" value="${p.minPct}">
      <label>Scan-line texture</label><input data-k="texture" type="checkbox"${p.texture ? ' checked' : ''}>
      <label>POC glide line</label><input data-k="pocLine" type="checkbox"${p.pocLine ? ' checked' : ''}>
      <label>Cluster tooltips</label><input data-k="clusters" type="checkbox"${p.clusters ? ' checked' : ''}>
      <label>Extend last segment</label><input data-k="extendLast" type="checkbox"${p.extendLast ? ' checked' : ''}>
      <button class="pv-close" data-pv="close">Close</button>`;
  };
  pop.addEventListener('change', (ev) => {
    const el = ev.target as HTMLInputElement;
    const k = el.dataset.k as keyof PulseParams | undefined;
    if (!k) return;
    const num = (v: string, lo: number, hi: number, d: number) => {
      const x = Number(v);
      return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d;
    };
    if (k === 'colorMode') p = { ...p, colorMode: el.value === 'delta' ? 'delta' : 'volume' };
    else if (k === 'intensity') p = { ...p, intensity: el.value === 'pct' ? 'pct' : 'max' };
    else if (k === 'extendLast' || k === 'texture' || k === 'pocLine' || k === 'clusters') p = { ...p, [k]: el.checked };
    else if (k === 'opacity') p = { ...p, opacity: num(el.value, 0.05, 1, p.opacity) };
    else if (k === 'pocSmooth') p = { ...p, pocSmooth: num(el.value, 0.05, 1, p.pocSmooth) };
    else if (k === 'hvnPct') p = { ...p, hvnPct: Math.round(num(el.value, 1, 100, p.hvnPct)) };
    else if (k === 'lookback') p = { ...p, lookback: Math.round(num(el.value, 10, 2000, p.lookback)) };
    else if (k === 'bands') p = { ...p, bands: Math.round(num(el.value, 4, 200, p.bands)) };
    else if (k === 'step') p = { ...p, step: Math.round(num(el.value, 1, 200, p.step)) };
    else if (k === 'minPct') p = { ...p, minPct: Math.round(num(el.value, 0, 99, p.minPct)) };
    if (!p.clusters) {
      hover = pinned = undefined;
      card.hidden = true;
    }
    save();
    renderLegend();
    app.dirty = true;
  });
  pop.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).dataset.pv === 'close') pop.hidden = true;
  });
  leg.addEventListener('click', (ev) => {
    const k = (ev.target as HTMLElement).dataset.pv;
    if (k === 'off') setEnabled(false);
    else if (k === 'sel') {
      selArmed = !selArmed;
      renderLegend();
    } else if (k === 'gear') {
      renderPop();
      pop.hidden = !pop.hidden;
    }
  });
  const place = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (!ml) return;
    // Print Pro keeps its line first; Pulse V2 goes right after it (or first without Print Pro).
    const pp = ml.querySelector(':scope > .pp-leg');
    const want = pp ? pp.nextSibling : ml.firstChild;
    if (leg.parentElement !== ml || (want !== leg && leg.previousSibling !== pp)) {
      if (pp) pp.after(leg);
      else ml.prepend(leg);
    }
    const host = ml.parentElement;
    if (host && pop.parentElement !== host) host.append(pop);
  };
  const mo = new MutationObserver(place);
  const watch = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (!ml) return void setTimeout(watch, 500);
    mo.observe(ml, { childList: true });
    place();
  };
  watch();

  // ── Ribbon item (Order-flow suite) ──
  const item = document.createElement('div');
  item.className = 'ofsItem';
  item.dataset.ofs = 'pulseV2';
  const tog = document.createElement('button');
  tog.className = 'ofsTog';
  tog.textContent = 'TM Pulse V2';
  tog.title = 'TM Pulse V2 (Beta) — rolling volume-profile heat bands, a gliding POC line and HVN cluster cards';
  const gear = document.createElement('button');
  gear.className = 'ofsGear';
  gear.textContent = '⚙';
  gear.title = 'TM Pulse V2 settings';
  item.append(tog, gear);
  const setEnabled = (on: boolean) => {
    enabled = on;
    item.classList.toggle('on', on);
    if (!on) {
      pop.hidden = true;
      tip.hidden = true;
      card.hidden = true;
      hover = pinned = undefined;
      selArmed = false;
      area = undefined;
      acard.hidden = true;
    }
    save();
    renderLegend();
    place();
    app.dirty = true;
  };
  tog.addEventListener('click', () => setEnabled(!enabled));
  gear.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!enabled) setEnabled(true);
    renderPop();
    pop.hidden = false;
  });
  item.classList.toggle('on', enabled);
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const ofsGroup = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup.ofsGroup') ?? []).find((g) => g.querySelector(':scope > .rcap')?.textContent?.trim() === 'Order-flow suite');
  const menu = Array.from(document.querySelectorAll<HTMLElement>('.rdd-menu')).find((m) => m.querySelector(':scope > h5')?.textContent?.trim() === 'Order-flow suite');
  (ofsGroup?.querySelector<HTMLElement>('.ofsGrid') ?? menu?.querySelector<HTMLElement>('.ofsGrid') ?? menu ?? pane)?.append(item);
  registerChartLayer('pulseV2', { label: 'TM Pulse V2', isOn: () => enabled && !dead, off: () => setEnabled(false) });

  renderLegend();
  return {
    destroy() {
      dead = true;
      mo.disconnect();
      window.removeEventListener('mousedown', onSelDown, true);
      window.removeEventListener('mousemove', onSelMove, true);
      window.removeEventListener('mouseup', onSelUp, true);
      window.removeEventListener('mousemove', onSelCursor);
      window.removeEventListener('keydown', onSelKey);
      for (const el of [leg, pop, tip, card, acard, item, style]) el.remove();
      app.dirty = true;
    },
  };
}
