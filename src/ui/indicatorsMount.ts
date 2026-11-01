/**
 * Wires the indicator library into the app:
 *  - injects "Indicators" / "Upload indicator" / "My indicators" + favourites quick-add into the
 *    Indicators ribbon pane ([data-rpane="indicators"]);
 *  - chains the chart's overlay hook (keeps whatever was there) to draw overlays and, in the same
 *    render, the sub-panes below the chart;
 *  - keeps HTML legends (values at the hovered bar) for the main chart and every pane.
 *
 * Usage (src/main.ts, after every other module that sets chart.overlay):
 *   import { mountIndicators } from './ui/indicatorsMount';
 *   mountIndicators({ app, chart });
 */
import './indicators.css';
import type { OrderflowApp } from '../app';
import type { ChartTransform, ChartView } from './chart';
import { IndicatorManager, BarLike } from '../indicators/manager';
import { drawIndicator, IndicatorPanes, indexAtX, barWidthOf } from './indicatorPanes';
import { legendRow, openIndicatorsDialog, openSettingsDialog, updateLegendValues, uploadIndicatorFile } from './indicatorDialog';
import { registerTemplatePart } from './templateRegistry';

export interface IndicatorsHandle {
  manager: IndicatorManager;
  openDialog(): void;
  /** Indicator-template state: the instances (deep copy). */
  getState(): unknown;
  /** Replaces every instance; returns notes for entries whose (custom) indicator no longer exists. */
  applyState(state: unknown): string[];
}

export function mountIndicators(ctx: { app: OrderflowApp; chart: ChartView }): IndicatorsHandle {
  const { app, chart } = ctx;
  const mgr = new IndicatorManager();
  const canvas = (document.querySelector('.cell.main canvas') ?? document.getElementById('chart')) as HTMLCanvasElement;
  const cell = (canvas.closest('.cell') ?? canvas.parentElement) as HTMLElement;
  const markDirty = () => (app.dirty = true);
  // Custom .js indicators compute in sandbox workers; redraw when a result lands.
  mgr.onRedraw(markDirty);

  let lastT: ChartTransform | undefined;
  let hover: number | undefined;
  const openSettings = (id: string) => openSettingsDialog(mgr, id);

  // Main-chart legend (overlay indicators).
  const mainLegend = document.createElement('div');
  mainLegend.className = 'indLegend indMainLegend';
  cell.appendChild(mainLegend);

  const panes = new IndicatorPanes(cell, canvas, mgr, {
    onSettings: openSettings,
    legendRow: (inst) => legendRow(mgr, inst, openSettings),
    hoverIndex: () => hover,
    setHover: (x) => setHover(x),
    markDirty,
  });

  const rebuildLegends = () => {
    mainLegend.replaceChildren(...mgr.overlays().map((i) => legendRow(mgr, i, openSettings)));
    panes.rebuild();
    refreshLegendValues();
  };

  const refreshLegendValues = () => {
    const n = mgr.ohlcv.close.length;
    if (!n) return;
    const idx = hover !== undefined ? Math.max(0, Math.min(n - 1, hover)) : n - 1;
    updateLegendValues(mgr, mainLegend, idx);
    for (const l of panes.legends) updateLegendValues(mgr, l, idx);
  };

  function setHover(x: number | undefined): void {
    const next = x === undefined || !lastT ? undefined : indexAtX(lastT, x);
    if (next === hover) return;
    hover = next;
    if (lastT) panes.render(lastT);
    refreshLegendValues();
  }
  cell.addEventListener('mousemove', (e) => {
    const r = cell.getBoundingClientRect();
    const x = e.clientX - r.left;
    setHover(lastT && x <= lastT.plotRight ? x : undefined);
  });
  cell.addEventListener('mouseleave', () => setHover(undefined));

  // Chain the overlay hook: previous layers first, then indicators (overlays + panes).
  const prev = chart.overlay;
  chart.overlay = (g, t) => {
    prev?.(g, t);
    try {
      drawAll(g, t);
    } catch (e) {
      console.error('[indicators]', e);
    }
  };

  function drawAll(g: CanvasRenderingContext2D, t: ChartTransform): void {
    const series = (t as unknown as { series?: readonly BarLike[] }).series;
    const bars: readonly BarLike[] = series ?? app.fp?.bars ?? [];
    mgr.setBars(bars);
    lastT = t;
    const data = mgr.ohlcv;
    const n = data.close.length;
    if (n) {
      const barW = barWidthOf(t);
      for (const inst of mgr.overlays()) {
        if (!inst.visible) continue;
        const def = mgr.defOf(inst.indicatorId);
        const out = def && mgr.result(inst.id);
        if (!def || !out) continue;
        g.save();
        drawIndicator({ g, def, style: inst.style, inputs: inst.inputs, out, data, x: (i) => t.barIndexToX(i), y: (v) => t.pToY(v), barW, first: t.first, last: Math.min(t.last, n - 1), left: 0, right: t.plotRight });
        g.restore();
      }
    }
    panes.render(t);
    refreshLegendValues();
  }

  mgr.onChange(() => {
    rebuildLegends();
    renderFavs();
    markDirty();
  });

  // ── Ribbon ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const favRow = document.createElement('div');
  favRow.className = 'rrow indFavRow';
  function renderFavs(): void {
    favRow.replaceChildren();
    const favs = mgr.allDefs().filter((d) => mgr.favourites.has(d.id));
    for (const d of favs.slice(0, 8)) {
      const b = document.createElement('button');
      b.className = 'indFavBtn';
      b.textContent = d.short;
      b.title = `Add ${d.name}`;
      b.addEventListener('click', () => mgr.add(d.id));
      favRow.append(b);
    }
    if (!favs.length) favRow.append(Object.assign(document.createElement('span'), { className: 'muted', textContent: 'Star indicators in the dialog' }));
  }
  if (pane) {
    const big = (icon: string, label: string, title: string, fn: () => void) => {
      const b = document.createElement('button');
      b.className = 'rbig';
      b.title = title;
      const s = document.createElement('span');
      s.textContent = icon;
      b.append(s, label);
      b.addEventListener('click', fn);
      return b;
    };
    const g1 = document.createElement('div');
    g1.className = 'rgroup';
    const r1 = document.createElement('div');
    r1.className = 'rrow';
    r1.append(
      big('ƒx', 'Indicators', 'Indicators library (search, categories, favourites)', () => openIndicatorsDialog(mgr)),
      big('⤒', 'Upload', 'Upload a custom indicator (.js / .json). Custom .js code runs in an isolated worker without access to the page, storage, network or orders.', () => uploadIndicatorFile(mgr)),
      big('{ }', 'My indicators', 'Create, edit, export or delete your custom indicators', () => openIndicatorsDialog(mgr, 'Custom')),
    );
    const cap1 = document.createElement('div');
    cap1.className = 'rcap';
    cap1.textContent = 'Indicators';
    g1.append(r1, cap1);
    const g2 = document.createElement('div');
    g2.className = 'rgroup';
    const cap2 = document.createElement('div');
    cap2.className = 'rcap';
    cap2.textContent = 'Favourites';
    g2.append(favRow, cap2);
    pane.prepend(g1, g2);
  }
  renderFavs();
  rebuildLegends();
  markDirty();

  const getState = () => mgr.snapshot();
  const applyState = (state: unknown): string[] =>
    mgr.restore(Array.isArray(state) ? state : []).missing.map((m) => `Missing indicator (deleted custom indicator?): ${m}`);
  registerTemplatePart('indicators', {
    label: 'Library indicators',
    kind: 'indicators',
    get: getState,
    apply: applyState,
    count: (s) => (Array.isArray(s) ? s.length : 0),
    merge: (cur, inc) => [...(Array.isArray(cur) ? cur : []), ...(Array.isArray(inc) ? inc : [])],
  });

  return { manager: mgr, openDialog: () => openIndicatorsDialog(mgr), getState, applyState };
}
