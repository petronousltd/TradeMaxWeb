/**
 * XRay (Indicators → Order-flow suite → XRay): pressure zones from src/indicators/xray.ts drawn as glowing light
 * streaks UNDER the bars (chart.underlay, chained after Pulse V2 so it sits above its heat bands) — brightest at the
 * bar where the zone's volume peaked, fading left over `fadeBars` and along its length to the right; broken zones dim
 * to 25 % and stop. Above the bars (chart.overlay): a dashed guide to the price axis and a pill per zone
 * (`▼ 4097.61` sell, `▲` buy, yellow when selected). Hover → light callout; click → selected zone + callout with ×.
 * Legend: `XRay 0.80 Filter [slider] ⚙ ×`. Optional alert when the live price touches a zone.
 *
 * Usage (main.ts, after mountPulseV2): mountXRay({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { DEFAULT_XRAY, XRayParams, XRayZone, xrayZones } from '../indicators/xray';
import { fmtPrice } from '../setups/notify';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';

const KEY = 'trademax.xray.v1';
const SEL = '#f5c542';
const SIDE: Record<XRayZone['side'], { line: string; pill: string; ink: string; text: string; label: string; mark: string }> = {
  sell: { line: '#ff7a1a', pill: '#ff3b47', ink: '#ffffff', text: '#ff8a3d', label: 'Sell pressure zone', mark: '▼ ' },
  buy: { line: '#2ee6a0', pill: '#1fc98a', ink: '#04140d', text: '#2ee6a0', label: 'Buy pressure zone', mark: '▲ ' },
  balanced: { line: '#ffb02e', pill: '#ffb02e', ink: '#1a1203', text: '#ffb02e', label: 'Balanced zone', mark: '' },
};
const CSS = `
.xr-leg b{color:var(--accent);font-weight:600}
.xr-leg input[type=range]{width:90px;vertical-align:middle;accent-color:var(--accent);margin:0 2px}
.xr-pop{position:absolute;left:8px;top:64px;z-index:7;width:240px;background:rgba(21,16,14,.97);border:1px solid #3a2a20;border-radius:8px;padding:8px 10px;font:12px system-ui,sans-serif;color:#eadfce;display:grid;grid-template-columns:1fr 80px;gap:6px 8px;align-items:center}
.xr-pop h4{grid-column:1/-1;margin:0 0 2px;font-size:12px}
.xr-pop input{background:#0e0a09;border:1px solid #3a2a20;color:#eadfce;border-radius:5px;padding:3px 5px;font:12px system-ui,sans-serif;width:100%;box-sizing:border-box}
.xr-pop input[type=checkbox]{width:auto;justify-self:start}
.xr-pop .xr-close{grid-column:1/-1;justify-self:end;background:#241914;border:1px solid #3a2a20;color:#eadfce;border-radius:6px;padding:3px 10px;cursor:pointer}
.xr-call{position:fixed;z-index:58;min-width:170px;background:#15100e;border:1px solid var(--accent);border-radius:6px;padding:7px 28px 7px 10px;font:12px ui-monospace,Menlo,Consolas,monospace;color:#eadfce;pointer-events:none;transform:translate(-50%,-100%)}
.xr-call::after{content:'';position:absolute;left:50%;bottom:-6px;margin-left:-6px;width:10px;height:10px;background:#15100e;border-right:1px solid var(--accent);border-bottom:1px solid var(--accent);transform:rotate(45deg)}
.xr-call.light{border-color:rgba(242,183,5,.45);opacity:.9}
.xr-call.light::after{border-color:rgba(242,183,5,.45)}
.xr-call.pinned{pointer-events:auto}
.xr-call b{display:block;color:#eadfce;font-size:13px;margin-bottom:3px}
.xr-call .xr-row{display:flex;justify-content:space-between;gap:16px}
.xr-call .xr-x{position:absolute;right:8px;top:5px;cursor:pointer;color:#a8957d}
.xr-toast{position:fixed;z-index:60;right:16px;bottom:16px;background:#15100e;border:1px solid var(--accent);border-radius:6px;padding:8px 12px;font:12px system-ui,sans-serif;color:#eadfce}
`;
const rgba = (hex: string, a: number) => `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${Math.max(0, Math.min(1, a))})`;
const money2 = (x: number) => {
  const a = Math.abs(x);
  return a >= 1e9 ? `$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `$${(a / 1e3).toFixed(2)}k` : `$${a.toFixed(0)}`;
};

export function mountXRay(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  const stored = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<XRayParams> & { enabled?: boolean; v?: number };
      // Settings saved before v2 carry the old defaults — fixed 10-tick bins / break (far too fine on BTC-like ticks) and
      // broken zones hidden (an empty chart on ranging markets): move them to the new defaults once.
      if (!v.v) {
        if (v.binTicks === 10) v.binTicks = 0;
        if (v.breakTicks === 10) v.breakTicks = 0;
        if (v.showBroken === false) v.showBroken = true;
      }
      return v;
    } catch {
      return {};
    }
  })();
  let enabled = !!stored.enabled;
  let p: XRayParams = { ...DEFAULT_XRAY, ...stored };
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ ...p, enabled, v: 2 }));
    } catch {
      /* storage unavailable */
    }
  };
  if ((stored as { v?: number }).v !== 2 && localStorage.getItem(KEY) !== null) save(); // persist the one-time migration
  const bars = (): FootprintBar[] => (app.fp?.bars ?? []) as FootprintBar[];
  const tick = () => app.grid?.rowSize ?? 0.01;

  // ── Touch alert ──
  let lastPx: number | undefined;
  const touched = new Map<string, number>();
  const toastEl = document.createElement('div');
  toastEl.className = 'xr-toast';
  toastEl.hidden = true;
  document.body.append(toastEl);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let zones: XRayZone[] = [];
  /** Zones that passed the Filter but a close went through (hidden while Show broken is off). */
  let brokenHidden = 0;
  const checkTouch = (bs: FootprintBar[]) => {
    const px = bs[bs.length - 1]?.close;
    if (px === undefined) return;
    const prevPx = lastPx;
    lastPx = px;
    if (!p.alertTouch || prevPx === undefined || prevPx === px) return;
    for (const z of zones) {
      if (z.brokenAt !== undefined) continue;
      const crossed = (prevPx - z.price) * (px - z.price) <= 0;
      const k = z.price.toFixed(6);
      if (!crossed || Date.now() - (touched.get(k) ?? 0) < 60_000) continue;
      touched.set(k, Date.now());
      const text = `${app.feed?.symbol ?? ''} touched TM XRay ${SIDE[z.side].label.toLowerCase()} ${fmtPrice(z.price, tick())} (${money2(z.vol$)})`.trim();
      toastEl.textContent = text;
      toastEl.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => (toastEl.hidden = true), 6000);
      try {
        if ('Notification' in window && Notification.permission === 'granted') new Notification('TradeMax — TM XRay zone touched', { body: text, silent: true });
      } catch {
        /* notifications unavailable */
      }
    }
  };

  // ── Zones (recomputed on a new bar or new params; the live bar at ≤ 4 Hz) ──
  let zKey = '';
  let zAt = 0;
  const compute = () => {
    const bs = bars();
    if (!app.grid || !bs.length) return (zones = []);
    const key = `${JSON.stringify(p)}|${bs.length}|${bs[0].start}|${app.grid.rowSize}`;
    const now = Date.now();
    if (key !== zKey || now - zAt > 250) {
      const all = xrayZones(bs, app.grid, bs.length - 1, { ...p, showBroken: true, maxZones: 1000 });
      // Active zones first (strongest first), then — with Show broken — the broken ones, dimmed, in the slots left.
      const keep = p.showBroken ? all : all.filter((z) => z.brokenAt === undefined);
      brokenHidden = p.showBroken ? 0 : all.length - keep.length;
      zones = keep.slice(0, Math.max(1, Math.round(p.maxZones)));
      zKey = key;
      updateCount();
      zAt = now;
      checkTouch(bs);
    }
    return zones;
  };

  // ── Underlay: glowing zone lines ──
  type Drawn = { z: XRayZone; y: number; xL: number; xA: number; xR: number; core: number; color: string };
  let drawn: Drawn[] = [];
  let selected: number | undefined; // price of the selected zone
  let dead = false;
  const isSel = (z: XRayZone) => selected !== undefined && Math.abs(z.price - selected) < Math.max(tick(), Math.abs(z.hi - z.lo) / 2);
  const colorOf = (z: XRayZone) => (isSel(z) ? SEL : p.colorBySide ? SIDE[z.side].line : z.strength > 0.5 ? '#ff7a1a' : '#ffb02e');
  const prevU = chart.underlay;
  chart.underlay = (g, t) => {
    prevU?.(g, t);
    drawn = [];
    if (dead || !enabled || !app.fp || !app.grid || t.priceBased) return;
    const bs = bars();
    if (!bs.length) return;
    compute();
    const tf = app.cfg.timeframeMs;
    const top = t.priceTop ?? 0;
    const xEnd = Math.min(t.plotRight, t.tsToX(bs[bs.length - 1].start + tf));
    g.save();
    g.beginPath();
    g.rect(0, top, t.plotRight, t.priceBottom - top);
    g.clip();
    g.globalCompositeOperation = 'lighter';
    g.lineCap = 'butt';
    for (const z of zones) {
      const anc = bs[z.anchor];
      if (!anc) continue;
      const xA = t.tsToX(anc.start + tf / 2);
      const xL = t.tsToX(anc.start - p.fadeBars * tf);
      const xR = z.brokenAt !== undefined && bs[z.brokenAt] ? t.tsToX(bs[z.brokenAt].start + tf / 2) : xEnd;
      const y = Math.round(t.pToY(z.price)) + 0.5;
      if (xR < 0 || xL > t.plotRight || y < top || y > t.priceBottom || xR <= xL) continue;
      const core = 4 + 6 * z.strength;
      const color = colorOf(z);
      const dim = z.brokenAt !== undefined ? 0.25 : 1;
      drawn.push({ z, y, xL, xA, xR, core, color });
      const tA = Math.min(1, Math.max(0, (xA - xL) / (xR - xL)));
      const grad = (a: number) => {
        const gr = g.createLinearGradient(xL, 0, xR, 0);
        gr.addColorStop(0, rgba(color, 0));
        gr.addColorStop(tA, rgba(color, a * dim));
        gr.addColorStop(1, rgba(color, a * dim * 0.3));
        return gr;
      };
      // Bloom (≈ 14–20 px), body, then a hot thin centre.
      for (const [w, a] of [
        [core + 10, 0.1],
        [core + 5, 0.18],
        [core, 0.55],
      ] as const) {
        g.strokeStyle = grad(a);
        g.lineWidth = w;
        g.beginPath();
        g.moveTo(xL, y);
        g.lineTo(xR, y);
        g.stroke();
      }
      const hot = g.createLinearGradient(xL, 0, xR, 0);
      hot.addColorStop(0, 'rgba(255,255,240,0)');
      hot.addColorStop(tA, `rgba(255,250,225,${0.55 * dim})`);
      hot.addColorStop(1, 'rgba(255,250,225,0)');
      g.strokeStyle = hot;
      g.lineWidth = Math.max(1, core / 4);
      g.beginPath();
      g.moveTo(xL, y);
      g.lineTo(xR, y);
      g.stroke();
    }
    g.restore();
  };

  // ── Overlay: dashed guide to the axis; axis layer: the price pills (drawn after the axis labels) ──
  const byPillOrder = () => [...drawn].sort((a, b) => Number(isSel(a.z)) - Number(isSel(b.z))); // selected wins overlaps
  const prevO = chart.overlay;
  chart.overlay = (g, t) => {
    prevO?.(g, t);
    if (dead || !enabled || t.priceBased || !drawn.length) return;
    g.save();
    g.setLineDash([3, 3]);
    g.lineWidth = 1;
    for (const d of byPillOrder()) {
      g.globalAlpha = d.z.brokenAt !== undefined ? 0.35 : 1;
      g.strokeStyle = rgba(isSel(d.z) ? SEL : d.color, 0.6);
      g.beginPath();
      g.moveTo(d.xR, d.y);
      g.lineTo(t.plotRight, d.y);
      g.stroke();
    }
    g.restore();
  };
  const prevA = chart.axisLayer;
  chart.axisLayer = (g, t, axisX, axisW) => {
    prevA?.(g, t, axisX, axisW);
    if (dead || !enabled || t.priceBased || !drawn.length) return;
    g.font = '600 11px ui-monospace, Menlo, Consolas, monospace';
    g.textBaseline = 'middle';
    for (const d of byPillOrder()) {
      const sel = isSel(d.z);
      const side = SIDE[d.z.side];
      g.globalAlpha = d.z.brokenAt !== undefined ? 0.35 : 1;
      const label = `${sel ? '' : side.mark}${fmtPrice(d.z.price, tick())}`;
      const x = axisX + 1;
      g.fillStyle = sel ? SEL : p.colorBySide ? side.pill : d.color;
      g.beginPath();
      g.roundRect(x, d.y - 8, Math.min(g.measureText(label).width + 10, axisW - 2), 16, 3);
      g.fill();
      g.fillStyle = sel || !p.colorBySide ? '#1a1203' : side.ink;
      g.fillText(label, x + 5, d.y + 0.5);
    }
  };

  // ── Hover / click callout ──
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);
  const call = document.createElement('div');
  call.className = 'xr-call';
  call.hidden = true;
  document.body.append(call);
  let pinned = false;
  const canvas = () => document.getElementById('chart') as HTMLCanvasElement | null;
  const showCall = (d: Drawn, clientX: number, light: boolean) => {
    const c = canvas();
    if (!c) return;
    const rc = c.getBoundingClientRect();
    const side = SIDE[d.z.side];
    call.className = `xr-call${light ? ' light' : ' pinned'}`;
    call.innerHTML = `<b>${fmtPrice(d.z.price, tick())}</b><div class="xr-row"><span>Volume</span><span>${money2(d.z.vol$)}</span></div><div style="color:${side.text};margin-top:2px">${side.label}${d.z.brokenAt !== undefined ? ' · broken' : ''}</div>${d.z.estimated >= 0.5 ? `<div style="opacity:.6;font-size:11px;margin-top:2px">${Math.round(d.z.estimated * 100)} % from candle history (estimate)</div>` : ''}${light ? '' : '<span class="xr-x" data-xr="close" title="Close">×</span>'}`;
    call.hidden = false;
    call.style.left = `${Math.max(rc.left + 90, Math.min(rc.left + d.xR - 10, clientX))}px`;
    call.style.top = `${rc.top + d.y - d.core / 2 - 10}px`;
  };
  const hitAt = (ev: MouseEvent): Drawn | undefined => {
    const c = canvas();
    if (!c) return undefined;
    const rc = c.getBoundingClientRect();
    const x = ev.clientX - rc.left;
    const y = ev.clientY - rc.top;
    let best: Drawn | undefined;
    for (const d of drawn) {
      const dy = Math.abs(y - d.y);
      if (x >= d.xL && x <= d.xR && dy <= Math.max(6, d.core / 2 + 3) && (!best || dy < Math.abs(y - best.y))) best = d;
    }
    return best;
  };
  const closeCall = () => {
    pinned = false;
    selected = undefined;
    call.hidden = true;
    app.dirty = true;
  };
  call.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).dataset.xr === 'close') closeCall();
  });
  // Capture phase, mounted before Print Pro: a zone line under the pointer wins over its mini screen / row tooltip
  // and over Pulse V2 (both read body.dataset.xrHover).
  const onMove = (ev: MouseEvent) => {
    const d = enabled ? hitAt(ev) : undefined;
    document.body.dataset.xrHover = d ? '1' : '';
    if (pinned) return;
    if (d) showCall(d, ev.clientX, true);
    else call.hidden = true;
  };
  const onClick = (ev: MouseEvent) => {
    if (!enabled) return;
    const d = hitAt(ev);
    if (d) {
      selected = d.z.price;
      pinned = true;
      app.dirty = true;
      // After the redraw the zone is yellow; open the callout on its new geometry.
      requestAnimationFrame(() => showCall(drawn.find((q) => isSel(q.z)) ?? d, ev.clientX, false));
    } else if (pinned) closeCall();
  };
  const onLeave = () => {
    document.body.dataset.xrHover = '';
    if (!pinned) call.hidden = true;
  };
  const attach = () => {
    const c = canvas();
    if (!c) return void setTimeout(attach, 500);
    c.addEventListener('mousemove', onMove, true);
    c.addEventListener('mouseleave', onLeave);
    c.addEventListener('click', onClick);
  };
  attach();

  // ── Legend: XRay 0.80 Filter [slider] ⚙ × ──
  const leg = document.createElement('div');
  leg.className = 'indLegRow xr-leg';
  const pop = document.createElement('div');
  pop.className = 'xr-pop';
  pop.hidden = true;
  /** Zone count after the slider; says why nothing is drawn (all broken, or no bin reaches the Filter). */
  const updateCount = () => {
    const el = leg.querySelector<HTMLElement>('[data-xr="count"]');
    if (!el) return;
    const n = zones.length;
    if (n) {
      const dimmed = zones.filter((z) => z.brokenAt !== undefined).length;
      el.textContent = `${n} zone${n === 1 ? '' : 's'}${dimmed ? ` (${dimmed} broken, dimmed)` : ''}${brokenHidden ? ` · ${brokenHidden} broken hidden` : ''}`;
      el.title = brokenHidden ? 'Zones a close went through are hidden (⚙ Show broken zones)' : '';
      el.removeAttribute('style');
      el.style.opacity = '.75';
    } else if (brokenHidden) {
      el.innerHTML = `0 active · ${brokenHidden} broken — <u data-xr="showbroken" style="cursor:pointer">show</u>`;
      el.title = 'Every zone that reached the Filter has been broken by a close. Show them dimmed, or lower the Filter.';
      el.style.color = 'var(--accent)';
      el.style.opacity = '1';
    } else {
      el.textContent = 'no zones — lower the Filter';
      el.title = 'No price bin reaches this volume percentile in the lookback.';
      el.style.color = 'var(--accent)';
      el.style.opacity = '1';
    }
  };
  const renderLegend = () => {
    leg.hidden = !enabled;
    leg.innerHTML = `<b>TM XRay</b><span data-xr="val">${p.filter.toFixed(2)}</span><span>Filter</span><input data-xr="filter" type="range" min="0.5" max="0.99" step="0.01" value="${p.filter}" title="Volume percentile a price bin must reach"><span data-xr="count"></span><span data-xr="gear" title="Settings" style="cursor:pointer">⚙</span><span data-xr="off" title="Remove TM XRay" style="cursor:pointer;opacity:.7">×</span>`;
    updateCount();
  };
  leg.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement;
    if (el.dataset.xr !== 'filter') return;
    p = { ...p, filter: Math.min(0.99, Math.max(0.5, Number(el.value) || p.filter)) };
    const v = leg.querySelector<HTMLElement>('[data-xr="val"]');
    if (v) v.textContent = p.filter.toFixed(2);
    save();
    app.dirty = true;
  });
  leg.addEventListener('click', (ev) => {
    const k = (ev.target as HTMLElement).dataset.xr;
    if (k === 'showbroken') {
      p = { ...p, showBroken: true };
      save();
      renderLegend();
      if (!pop.hidden) renderPop();
      app.dirty = true;
      return;
    }
    if (k === 'off') setEnabled(false);
    else if (k === 'gear') {
      renderPop();
      pop.hidden = !pop.hidden;
    }
  });
  const renderPop = () => {
    pop.innerHTML = `<h4>TM XRay</h4>
      <label>Filter (percentile)</label><input data-k="filter" type="number" min="0.5" max="0.99" step="0.01" value="${p.filter}">
      <label>Lookback (bars)</label><input data-k="lookback" type="number" min="20" max="5000" value="${p.lookback}">
      <label>Bin size (ticks, 0 = auto)</label><input data-k="binTicks" type="number" min="0" max="1000" value="${p.binTicks}">
      <label>Max zones</label><input data-k="maxZones" type="number" min="1" max="30" value="${p.maxZones}">
      <label>Fade bars</label><input data-k="fadeBars" type="number" min="0" max="500" value="${p.fadeBars}">
      <label>Break (ticks, 0 = auto)</label><input data-k="breakTicks" type="number" min="0" max="1000" value="${p.breakTicks}">
      <label>Show broken zones</label><input data-k="showBroken" type="checkbox"${p.showBroken ? ' checked' : ''}>
      <label>Colour by side</label><input data-k="colorBySide" type="checkbox"${p.colorBySide ? ' checked' : ''}>
      <label>Alert when price touches</label><input data-k="alertTouch" type="checkbox"${p.alertTouch ? ' checked' : ''}>
      <button class="xr-close" data-xr="close">Close</button>`;
  };
  pop.addEventListener('change', (ev) => {
    const el = ev.target as HTMLInputElement;
    const k = el.dataset.k as keyof XRayParams | undefined;
    if (!k) return;
    const num = (lo: number, hi: number, d: number) => {
      const x = Number(el.value);
      return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d;
    };
    if (k === 'showBroken' || k === 'colorBySide' || k === 'alertTouch') {
      p = { ...p, [k]: el.checked };
      if (k === 'alertTouch' && el.checked && 'Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
    } else if (k === 'filter') p = { ...p, filter: num(0.5, 0.99, p.filter) };
    else if (k === 'lookback') p = { ...p, lookback: Math.round(num(20, 5000, p.lookback)) };
    else if (k === 'binTicks') p = { ...p, binTicks: Math.round(num(0, 1000, p.binTicks)) };
    else if (k === 'maxZones') p = { ...p, maxZones: Math.round(num(1, 30, p.maxZones)) };
    else if (k === 'fadeBars') p = { ...p, fadeBars: Math.round(num(0, 500, p.fadeBars)) };
    else if (k === 'breakTicks') p = { ...p, breakTicks: Math.round(num(0, 1000, p.breakTicks)) };
    save();
    renderLegend();
    app.dirty = true;
  });
  pop.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).dataset.xr === 'close') pop.hidden = true;
  });
  const place = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (!ml) return;
    // After the Print Pro / Pulse V2 lines when they are there, else first.
    const after = ml.querySelector(':scope > .pv-leg') ?? ml.querySelector(':scope > .pp-leg');
    if (leg.parentElement !== ml || (after ? leg.previousSibling !== after : ml.firstChild !== leg)) {
      if (after) after.after(leg);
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
  item.dataset.ofs = 'xray';
  const tog = document.createElement('button');
  tog.className = 'ofsTog';
  tog.textContent = 'TM XRay';
  tog.title = 'TM XRay — glowing pressure-zone lines where unusually large volume traded (sell / buy / balanced), until price trades through';
  const gear = document.createElement('button');
  gear.className = 'ofsGear';
  gear.textContent = '⚙';
  gear.title = 'TM XRay settings';
  item.append(tog, gear);
  const setEnabled = (on: boolean) => {
    enabled = on;
    item.classList.toggle('on', on);
    if (!on) {
      pop.hidden = true;
      closeCall();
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
  registerChartLayer('xray', { label: 'TM XRay', isOn: () => enabled && !dead, off: () => setEnabled(false) });

  renderLegend();
  return {
    destroy() {
      dead = true;
      mo.disconnect();
      clearTimeout(toastTimer);
      for (const el of [leg, pop, call, toastEl, item, style]) el.remove();
      app.dirty = true;
    },
  };
}
