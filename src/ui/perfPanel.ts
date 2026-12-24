/**
 * The shared on-chart PERFORMANCE panel (same look as the CDX performance dashboard) for every
 * signal-producing indicator. Stats: src/indicators/perfStats.ts.
 *
 *   registerPerfPanel('sniper', { label: 'Sniper 50%', defPos: 'Top Left', redraw: () => (app.dirty = true) });
 *   // in the chart.overlay layer, while the indicator is on:
 *   drawPerfPanel(g, tr, 'sniper', 'SNIPER 50%', perfStats(trades), { visible: () => S.on });
 *   // in the indicator's settings window:
 *   html += perfPanelSettingsHtml('sniper');
 *
 * Hide / show, per indicator and remembered (localStorage `trademax.perfPanel.v1`):
 *  - the "Show performance panel" checkbox (+ position and size) in the indicator's settings window,
 *  - × in the panel's header hides it (bring it back with the checkbox),
 *  - clicking the header title folds the panel to its header row (click again to unfold).
 */
import { fmtPF, fmtR, PerfStats } from '../indicators/perfStats';
import { panelPos } from './panelDrag';
import type { ChartTransform } from './chart';

export type PerfPos = 'Top Left' | 'Top Center' | 'Top Right' | 'Middle Left' | 'Middle Right' | 'Bottom Left' | 'Bottom Center' | 'Bottom Right';
export const PERF_POS: readonly PerfPos[] = ['Top Left', 'Top Center', 'Top Right', 'Middle Left', 'Middle Right', 'Bottom Left', 'Bottom Center', 'Bottom Right'];
export type PerfSize = 'Small' | 'Normal' | 'Large';
const SIZES: readonly PerfSize[] = ['Small', 'Normal', 'Large'];

export interface PerfPref {
  show: boolean;
  collapsed: boolean;
  pos: PerfPos;
  size: PerfSize;
}

const KEY = 'trademax.perfPanel.v1';
interface Reg {
  label: string;
  defPos: PerfPos;
  redraw: () => void;
}
const regs = new Map<string, Reg>();
let prefs: Record<string, Partial<PerfPref>> | undefined;

const load = (): Record<string, Partial<PerfPref>> => {
  if (prefs) return prefs;
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown;
    prefs = raw && typeof raw === 'object' ? (raw as Record<string, Partial<PerfPref>>) : {};
  } catch {
    prefs = {};
  }
  return prefs;
};

/** Registers an indicator's panel (label for the settings, default corner, chart redraw). */
export function registerPerfPanel(id: string, reg: { label: string; defPos?: PerfPos; redraw: () => void }): void {
  regs.set(id, { label: reg.label, defPos: reg.defPos ?? 'Bottom Right', redraw: reg.redraw });
  installListeners();
}

export function perfPanelPref(id: string): PerfPref {
  const p = load()[id] ?? {};
  const defPos = regs.get(id)?.defPos ?? 'Bottom Right';
  return {
    show: p.show ?? true,
    collapsed: p.collapsed ?? false,
    pos: p.pos && PERF_POS.includes(p.pos) ? p.pos : defPos,
    size: p.size && SIZES.includes(p.size) ? p.size : 'Normal',
  };
}

export function setPerfPanelPref(id: string, patch: Partial<PerfPref>): void {
  const all = load();
  all[id] = { ...perfPanelPref(id), ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable */
  }
  // Keep every open settings window in step (× on the chart unticks the checkbox).
  if (typeof document !== 'undefined') {
    const p = perfPanelPref(id);
    document.querySelectorAll<HTMLInputElement>(`input[data-perf-show="${id}"]`).forEach((el) => (el.checked = p.show));
    document.querySelectorAll<HTMLSelectElement>(`select[data-perf-pos="${id}"]`).forEach((el) => (el.value = p.pos));
    document.querySelectorAll<HTMLSelectElement>(`select[data-perf-size="${id}"]`).forEach((el) => (el.value = p.size));
    document.dispatchEvent(new CustomEvent('trademax:perf-panel', { detail: { id, pref: p } }));
  }
  regs.get(id)?.redraw();
}

const escA = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** The settings-window block: Show performance panel · Position · Size. Works in any window (delegated listener). */
export function perfPanelSettingsHtml(id: string): string {
  const p = perfPanelPref(id);
  const opt = (v: string, cur: string) => `<option value="${escA(v)}"${v === cur ? ' selected' : ''}>${escA(v)}</option>`;
  return (
    `<div class="perf-set" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0">` +
    `<label title="The on-chart performance panel (win rate, net R, profit factor, drawdown, streaks). × on the panel hides it too; its title folds it."><input type="checkbox" data-perf-show="${escA(id)}"${p.show ? ' checked' : ''}> Show performance panel</label>` +
    `<label>Position <select data-perf-pos="${escA(id)}">${PERF_POS.map((v) => opt(v, p.pos)).join('')}</select></label>` +
    `<label>Size <select data-perf-size="${escA(id)}">${SIZES.map((v) => opt(v, p.size)).join('')}</select></label>` +
    `</div>`
  );
}

// ── Hit areas (× and header) of the panels drawn in the last frame ──
interface Hit {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  id: string;
  visible: () => boolean;
  close: { x0: number; y0: number; x1: number; y1: number };
  head: { x0: number; y0: number; x1: number; y1: number };
}
const hits = new Map<string, Hit>();
let installed = false;
const inR = (r: Hit['close'], x: number, y: number) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1;
const hitAt = (ev: MouseEvent): { h: Hit; what: 'close' | 'head' } | undefined => {
  const tgt = ev.target as HTMLCanvasElement | null;
  if (!tgt || tgt.tagName !== 'CANVAS') return undefined;
  const rc = tgt.getBoundingClientRect();
  const x = ev.clientX - rc.left, y = ev.clientY - rc.top;
  for (const h of hits.values()) {
    if (h.canvas !== tgt) continue;
    let vis = false;
    try {
      vis = h.visible() && perfPanelPref(h.id).show;
    } catch {
      vis = false;
    }
    if (!vis) continue;
    if (inR(h.close, x, y)) return { h, what: 'close' };
    if (inR(h.head, x, y)) return { h, what: 'head' };
  }
  return undefined;
};
function installListeners(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  // Capture phase on the window: the chart's own pan / drag handling would otherwise take the press.
  const onDown = (ev: MouseEvent) => {
    if (ev.button !== 0) return;
    const hit = hitAt(ev);
    if (!hit) return;
    ev.stopPropagation();
    ev.preventDefault();
    if (ev.type !== 'pointerdown') return; // act once (pointerdown); mousedown is only swallowed
    if (hit.what === 'close') setPerfPanelPref(hit.h.id, { show: false });
    else setPerfPanelPref(hit.h.id, { collapsed: !perfPanelPref(hit.h.id).collapsed });
  };
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('mousedown', onDown, true);
  window.addEventListener(
    'mousemove',
    (ev) => {
      const tgt = ev.target as HTMLElement | null;
      if (!tgt || tgt.tagName !== 'CANVAS' || !hits.size) return;
      const hit = hitAt(ev);
      if (hit) {
        tgt.style.cursor = 'pointer';
        tgt.title = hit.what === 'close' ? 'Hide this performance panel (settings → Show performance panel brings it back)' : 'Fold / unfold the performance panel';
        (tgt as HTMLElement & { _perfCur?: boolean })._perfCur = true;
      } else if ((tgt as HTMLElement & { _perfCur?: boolean })._perfCur) {
        (tgt as HTMLElement & { _perfCur?: boolean })._perfCur = false;
        tgt.style.cursor = '';
        tgt.title = '';
      }
    },
    true,
  );
  // Settings-window controls, wherever they are rendered.
  document.addEventListener(
    'change',
    (ev) => {
      const el = ev.target as HTMLInputElement | HTMLSelectElement;
      const d = el?.dataset;
      if (!d) return;
      if (d.perfShow) setPerfPanelPref(d.perfShow, { show: (el as HTMLInputElement).checked, collapsed: false });
      else if (d.perfPos) setPerfPanelPref(d.perfPos, { pos: el.value as PerfPos });
      else if (d.perfSize) setPerfPanelPref(d.perfSize, { size: el.value as PerfSize });
      else return;
      ev.stopPropagation(); // not an indicator setting: keep the indicator's own change handler out of it
    },
    true,
  );
}

/** Width already taken in each corner during the current frame (cleared right after the synchronous paint). */
const corners = new Map<unknown, Map<PerfPos, { w: number }>>();
/**
 * The top-right checklist panels (POI·CISD, BOE, CRT·Loc …) stack downwards instead of drawing over each other: call with
 * the panel's height before drawing it; returns its top y. Reset every frame.
 */
const checkUse = new Map<unknown, { h: number }>();
export function checklistTop(canvas: unknown, top: number, h: number): number {
  let u = checkUse.get(canvas);
  if (!u) {
    checkUse.set(canvas, (u = { h: 0 }));
    queueMicrotask(() => checkUse.delete(canvas));
  }
  const y = top + 36 + u.h;
  u.h += h + 6;
  return y;
}

function cornerUse(canvas: unknown, pos: PerfPos): { w: number } {
  let m = corners.get(canvas);
  if (!m) {
    m = new Map();
    corners.set(canvas, m);
    queueMicrotask(() => corners.delete(canvas));
  }
  let u = m.get(pos);
  if (!u) m.set(pos, (u = { w: 0 }));
  return u;
}

type Cell = { t: string; c: string; b?: boolean; big?: boolean; right?: boolean };
const C = { bull: '#00d18f', bear: '#ff4d6a', accent: '#2ea8ff', panel: 'rgba(13,17,23,0.96)', head: 'rgba(19,26,36,0.98)', text: '#d1d4dc', muted: '#8a8f9c' };
const fontPx = (s: PerfSize) => (s === 'Small' ? 10 : s === 'Large' ? 13 : 11);

export interface PerfPanelOpts {
  /** The indicator is drawing (its on-flag); the × / header clicks only act while true. */
  visible: () => boolean;
  /** Extra rows under the standard ones, e.g. ['FILLED', '62 %']. */
  extra?: Array<[string, string]>;
  /** Text when there are no closed trades yet. */
  empty?: string;
}

/** The standard rows: win rate, trades, R figures (when the indicator has R), streaks, long / short. */
export function perfRows(st: PerfStats): Array<[string, string, string?]> {
  const rows: Array<[string, string, string?]> = [
    ['WIN RATE', `${st.winRate.toFixed(1)}%`, st.wins + st.losses ? (st.winRate >= 50 ? C.bull : C.bear) : C.muted],
    ['TRADES', `${st.trades}  (${st.wins}W · ${st.losses}L${st.breakeven ? ` · ${st.breakeven}BE` : ''})`],
  ];
  if (st.hasR) {
    rows.push(
      ['NET R', fmtR(st.totalR), st.totalR >= 0 ? C.bull : C.bear],
      ['AVG R / TRADE', fmtR(st.avgR), st.avgR >= 0 ? C.bull : C.bear],
      ['PROFIT FACTOR', fmtPF(st.profitFactor)],
      ['AVG WIN / LOSS', `${fmtR(st.avgWinR)} / ${fmtR(st.avgLossR)}`],
      ['MAX DRAWDOWN', `${st.maxDrawdownR.toFixed(2)}R`, st.maxDrawdownR > 0 ? C.bear : C.text],
    );
  }
  rows.push(
    ['STREAK (MAX W / L)', `${st.streak > 0 ? `${st.streak}W` : st.streak < 0 ? `${-st.streak}L` : '–'}  (${st.maxWinStreak} / ${st.maxLossStreak})`],
    ['LONG / SHORT WIN', `${st.long.trades ? `${st.long.winRate.toFixed(0)}%` : '–'} / ${st.short.trades ? `${st.short.winRate.toFixed(0)}%` : '–'}`],
  );
  return rows;
}

/** Draws the panel (if the user has not hidden it) in its corner of the price pane. */
export function drawPerfPanel(g: CanvasRenderingContext2D, tr: ChartTransform, id: string, title: string, st: PerfStats, opts: PerfPanelOpts): void {
  const pref = perfPanelPref(id);
  if (!pref.show) {
    hits.delete(id);
    const el = g.canvas as HTMLCanvasElement;
    if (el.dataset) delete el.dataset[`perf${id.replace(/[^a-zA-Z0-9]/g, '')}`];
    return;
  }
  const px = fontPx(pref.size);
  const head: Cell[] = [
    { t: `${pref.collapsed ? '▸' : '▾'} ${title}`, c: C.accent, b: true },
    { t: 'PERFORMANCE   ×', c: C.muted, right: true },
  ];
  const rows: Cell[][] = [head];
  if (!pref.collapsed) {
    if (!st.trades) rows.push([{ t: opts.empty ?? 'No closed trades yet', c: C.muted }, { t: '', c: C.muted }]);
    else for (const [k, v, col] of perfRows(st)) rows.push([{ t: k, c: C.muted }, { t: v, c: col ?? C.text, right: true, big: k === 'WIN RATE' || k === 'NET R' }]);
    for (const [k, v] of opts.extra ?? []) rows.push([{ t: k, c: C.muted }, { t: v, c: C.text, right: true }]);
  }
  g.save();
  const fontOf = (c: Cell) => `${c.b ? '700 ' : ''}${c.big ? px + 2 : px}px ui-monospace, Consolas, monospace`;
  const colW = [0, 0];
  for (const r of rows)
    r.forEach((c, k) => {
      g.font = fontOf(c);
      colW[k] = Math.max(colW[k], g.measureText(c.t).width + 16);
    });
  const rowH = px + 8;
  const W = colW[0] + colW[1];
  const H = rows.length * rowH + (rows.length > 1 ? 3 : 0);
  const pad = 8;
  const top = tr.priceTop ?? 0;
  const xR = tr.plotRight;
  const pos = pref.pos;
  // Several panels in one corner sit side by side (inwards from the corner) instead of on top of each other.
  const used = cornerUse(g.canvas, pos);
  const shift = used.w;
  used.w += W + 6;
  const defLeft = pos.endsWith('Left') ? pad + shift : pos.endsWith('Right') ? xR - W - pad - shift : (xR - W) / 2 + shift;
  // Top corners start under the chart's symbol / OHLC legend line so the header stays clickable.
  const defTop = pos.startsWith('Top') ? top + 26 : pos.startsWith('Bottom') ? tr.priceBottom - H - pad : (top + tr.priceBottom - H) / 2;
  // Dragged by the body only: the header keeps its own clicks (fold / ×).
  const at = panelPos(`perfPanel:${id}`, defLeft, defTop + rowH, W, H - rowH);
  const left = at.x;
  const topY = Math.max(0, at.y - rowH);
  g.fillStyle = C.panel;
  g.fillRect(left, topY, W, H);
  g.fillStyle = C.head;
  g.fillRect(left, topY, W, rowH);
  if (rows.length > 1) {
    g.fillStyle = C.accent;
    g.fillRect(left, topY + rowH, W, 2);
  }
  g.strokeStyle = 'rgba(138,143,156,0.3)';
  g.lineWidth = 1;
  g.setLineDash([]);
  g.strokeRect(left + 0.5, topY + 0.5, W - 1, H - 1);
  g.textBaseline = 'middle';
  rows.forEach((r, ri) => {
    let x = left;
    const y = topY + ri * rowH + rowH / 2 + (ri ? 3 : 0);
    r.forEach((c, k) => {
      g.font = fontOf(c);
      g.fillStyle = c.c;
      g.textAlign = c.right ? 'right' : 'left';
      g.fillText(c.t, c.right ? x + colW[k] - 8 : x + 8, y);
      x += colW[k];
    });
  });
  g.restore();
  const cx1 = left + W - 2;
  const hit: Hit = {
    canvas: g.canvas,
    id,
    visible: opts.visible,
    close: { x0: cx1 - px - 6, y0: topY, x1: cx1 + 2, y1: topY + rowH },
    head: { x0: left, y0: topY, x1: cx1 - px - 6, y1: topY + rowH },
  };
  hits.set(id, hit);
  // Where the × and the header are (CSS px of the canvas), for automated UI checks.
  const el = g.canvas as HTMLCanvasElement;
  if (el.dataset) el.dataset[`perf${id.replace(/[^a-zA-Z0-9]/g, '')}`] = JSON.stringify({ close: hit.close, head: hit.head, w: W, h: H });
}

/** Test hook. */
export function _resetPerfPanelForTests(): void {
  prefs = undefined;
  hits.clear();
}
