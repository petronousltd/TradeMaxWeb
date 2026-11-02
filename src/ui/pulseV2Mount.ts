/**
 * Pulse V2 (Beta) (Indicators → Order-flow suite → Pulse V2): background delta heat zones drawn UNDER the bars
 * (chart.underlay). Closed segments are computed once and cached; only the live segment recomputes (≤ 4 Hz).
 * Hover a block for its price band, vol$, delta$, ratio and the segment's time span. Data: src/indicators/pulseV2.ts.
 *
 * Usage (main.ts): mountPulseV2({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { fmtCompact } from '../indicators/printPro';
import { DEFAULT_PULSE, pulseBlocks, PulseParams, PulseSegment } from '../indicators/pulseV2';
import type { ChartView } from './chart';

const KEY = 'trademax.pulseV2.v1';
const CSS = `
.pv-pop{position:absolute;left:8px;top:64px;z-index:7;width:230px;background:rgba(17,19,26,.97);border:1px solid #2a2e3a;border-radius:8px;padding:8px 10px;font:12px system-ui,sans-serif;color:#e6e9ef;display:grid;grid-template-columns:1fr 80px;gap:6px 8px;align-items:center}
.pv-pop h4{grid-column:1/-1;margin:0 0 2px;font-size:12px}
.pv-pop input,.pv-pop select{background:#0e1016;border:1px solid #2a2e3a;color:#e6e9ef;border-radius:5px;padding:3px 5px;font:12px system-ui,sans-serif;width:100%;box-sizing:border-box}
.pv-pop input[type=checkbox]{width:auto;justify-self:start}
.pv-pop .pv-close{grid-column:1/-1;justify-self:end;background:#1b1f2a;border:1px solid #2a2e3a;color:#cfd5e1;border-radius:6px;padding:3px 10px;cursor:pointer}
.pv-tip{position:fixed;z-index:59;pointer-events:none;background:#11131a;border:1px solid #2a2e3a;border-radius:6px;padding:6px 9px;font:12px ui-monospace,Menlo,Consolas,monospace;color:#cfd5e1;white-space:pre}
.pv-leg b{color:#e6e9ef;font-weight:600}
`;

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
    const key = `${p.lookback}|${p.bands}|${p.step}|${p.minPct}|${p.colorMode}|${app.grid.rowSize}`;
    if (key !== cacheKey || (closed.size && ![...closed.values()].some((s) => bs[s.from]?.start !== undefined))) {
      closed.clear();
      liveSeg = undefined;
      cacheKey = key;
    }
    const to = Math.min(bs.length - 1, from + p.step - 1);
    const isClosed = from + p.step - 1 < bs.length - 1;
    if (isClosed) {
      let s = closed.get(bs[from].start);
      if (!s) closed.set(bs[from].start, (s = { from, to, blocks: pulseBlocks(bs, app.grid, to, p) }));
      return { ...s, from, to };
    }
    const now = Date.now();
    if (!liveSeg || liveSeg.from !== from || now - liveAt > 250) {
      liveSeg = { from, to, blocks: pulseBlocks(bs, app.grid, to, p) };
      liveAt = now;
    }
    return liveSeg;
  };
  let lastFp: unknown;

  // ── Underlay ──
  type Drawn = { seg: PulseSegment; x0: number; x1: number };
  let drawn: Drawn[] = [];
  let dead = false;
  const prev = chart.underlay;
  chart.underlay = (g, t) => {
    prev?.(g, t);
    drawn = [];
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
    for (let s0 = Math.floor(iA / step) * step; s0 <= iB; s0 += step) {
      const seg = segment(s0);
      if (!seg) continue;
      const x0 = Math.round(t.tsToX(bs[seg.from].start));
      const last = seg.to >= bs.length - 1;
      const x1 = last && p.extendLast ? Math.round(t.plotRight) : Math.round(t.tsToX(bs[seg.to].start + tf));
      if (x1 <= x0) continue;
      drawn.push({ seg, x0, x1 });
      for (const b of seg.blocks) {
        const yTop = Math.round(t.pToY(b.hi));
        const yBot = Math.round(t.pToY(b.lo));
        g.fillStyle = b.color;
        g.fillRect(x0, Math.min(yTop, yBot), x1 - x0, Math.max(1, Math.abs(yBot - yTop)));
      }
    }
    g.restore();
  };

  // ── Tooltip ──
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);
  const tip = document.createElement('div');
  tip.className = 'pv-tip';
  tip.hidden = true;
  document.body.append(tip);
  const canvas = () => document.getElementById('chart') as HTMLCanvasElement | null;
  const onMove = (ev: MouseEvent) => {
    const t = chart.transform;
    // Print Pro's row tooltip wins while the pointer is on one of its columns.
    if (!enabled || !t || !app.grid || document.body.dataset.ppHover === '1') return void (tip.hidden = true);
    const c = canvas()!;
    const rc = c.getBoundingClientRect();
    const x = ev.clientX - rc.left;
    const price = t.yToP(ev.clientY - rc.top);
    const d = drawn.find((q) => x >= q.x0 && x < q.x1);
    const b = d?.seg.blocks.find((q) => price >= q.lo && price < q.hi);
    if (!d || !b) return void (tip.hidden = true);
    const bs = bars();
    const dec = Math.max(0, -Math.floor(Math.log10(app.grid.rowSize) + 1e-9));
    const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    const col = b.delta$ >= 0 ? '#2ee6a0' : '#ff5c6c';
    tip.innerHTML = `<b style="color:#e6e9ef">${b.lo.toFixed(dec)} – ${b.hi.toFixed(dec)}</b>\nvol    $${fmtCompact(b.vol$, false)}${b.quiet ? '  (quiet)' : ''}\nΔ      <span style="color:${col}">${b.delta$ >= 0 ? '+' : '-'}$${fmtCompact(Math.abs(b.delta$), false)}</span>  ${(b.ratio * 100).toFixed(0)} %\nwindow ${time(bs[d.seg.from].start)}–${time(bs[d.seg.to].start + app.cfg.timeframeMs)} UTC`;
    tip.hidden = false;
    tip.style.left = `${Math.min(window.innerWidth - tip.offsetWidth - 4, ev.clientX + 14)}px`;
    tip.style.top = `${Math.min(window.innerHeight - tip.offsetHeight - 4, ev.clientY + 14)}px`;
  };
  const hide = () => (tip.hidden = true);
  const attach = () => {
    const c = canvas();
    if (!c) return void setTimeout(attach, 500);
    c.addEventListener('mousemove', onMove);
    c.addEventListener('mouseleave', hide);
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
    leg.innerHTML = `<b>Pulse V2 (Beta)</b><span>${p.lookback}</span><span>${p.bands}</span><span>${p.step}</span><span>${p.opacity.toFixed(2)}</span><span>${p.minPct}</span><span data-pv="gear" title="Settings" style="cursor:pointer">⚙</span><span data-pv="off" title="Remove Pulse V2" style="cursor:pointer;opacity:.7">×</span>`;
  };
  const renderPop = () => {
    pop.innerHTML = `<h4>Pulse V2 (Beta)</h4>
      <label>Lookback (bars)</label><input data-k="lookback" type="number" min="10" max="2000" value="${p.lookback}">
      <label>Price bands</label><input data-k="bands" type="number" min="4" max="200" value="${p.bands}">
      <label>Step (bars)</label><input data-k="step" type="number" min="1" max="200" value="${p.step}">
      <label>Opacity</label><input data-k="opacity" type="number" min="0.05" max="1" step="0.05" value="${p.opacity}">
      <label>Quiet below percentile</label><input data-k="minPct" type="number" min="0" max="99" value="${p.minPct}">
      <label>Colour by</label><select data-k="colorMode"><option value="delta"${p.colorMode === 'delta' ? ' selected' : ''}>Delta (buy/sell)</option><option value="volume"${p.colorMode === 'volume' ? ' selected' : ''}>Volume heat</option></select>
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
    if (k === 'colorMode') p = { ...p, colorMode: el.value === 'volume' ? 'volume' : 'delta' };
    else if (k === 'extendLast') p = { ...p, extendLast: el.checked };
    else if (k === 'opacity') p = { ...p, opacity: num(el.value, 0.05, 1, p.opacity) };
    else if (k === 'lookback') p = { ...p, lookback: Math.round(num(el.value, 10, 2000, p.lookback)) };
    else if (k === 'bands') p = { ...p, bands: Math.round(num(el.value, 4, 200, p.bands)) };
    else if (k === 'step') p = { ...p, step: Math.round(num(el.value, 1, 200, p.step)) };
    else if (k === 'minPct') p = { ...p, minPct: Math.round(num(el.value, 0, 99, p.minPct)) };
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
    else if (k === 'gear') {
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
  tog.textContent = 'Pulse V2';
  tog.title = 'Pulse V2 (Beta) — background heat zones: price bands coloured by buy / sell dollar delta and volume, stepping every few bars';
  const gear = document.createElement('button');
  gear.className = 'ofsGear';
  gear.textContent = '⚙';
  gear.title = 'Pulse V2 settings';
  item.append(tog, gear);
  const setEnabled = (on: boolean) => {
    enabled = on;
    item.classList.toggle('on', on);
    if (!on) {
      pop.hidden = true;
      tip.hidden = true;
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

  renderLegend();
  return {
    destroy() {
      dead = true;
      mo.disconnect();
      for (const el of [leg, pop, tip, item, style]) el.remove();
      app.dirty = true;
    },
  };
}
