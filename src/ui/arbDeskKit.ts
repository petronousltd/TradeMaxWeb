import { maxOf, minOf } from '../core/arrayStats';
/**
 * Small DOM/canvas kit for the Arb & Vol desk: collapsible sections with status lines, sortable tables and
 * lightweight Canvas 2D charts. No framework; everything is plain elements styled by arbDesk.css.
 */

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: Array<Node | string>): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v);
  }
  for (const c of kids) e.append(c);
  return e;
}

export const pct = (x: number, d = 2): string => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : '–');
export const bpsF = (x: number, d = 1): string => (Number.isFinite(x) ? `${x.toFixed(d)} bp` : '–');
export const num = (x: number, d = 2): string => (Number.isFinite(x) ? x.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
export const usd = (x: number, d = 0): string => (Number.isFinite(x) ? `$${num(x, d)}` : '–');
export const hrs = (x: number): string => (!Number.isFinite(x) ? 'never' : x < 48 ? `${x.toFixed(1)} h` : `${(x / 24).toFixed(1)} d`);
export const dateF = (t: number): string => new Date(t).toISOString().slice(0, 10);
export const signCls = (x: number): string => (x > 0 ? 'pos' : x < 0 ? 'neg' : '');

export type Status = 'idle' | 'loading' | 'ok' | 'error' | 'blocked';

export interface Section {
  root: HTMLDetailsElement;
  body: HTMLDivElement;
  tools: HTMLDivElement;
  status(s: Status, msg?: string): void;
  /** Ms between auto-refreshes while open and visible (0 = manual only). */
  autoMs: number;
  lastRun: number;
  busy: boolean;
  refresh?: () => Promise<void>;
}

/** A collapsible section; `refresh` runs on first open, on the ↻ button and on the auto-refresh tick. */
export function section(parent: HTMLElement, title: string, opts: { autoMs?: number; open?: boolean; refresh?: () => Promise<void>; hint?: string } = {}): Section {
  const root = h('details', { class: 'arbSec' });
  if (opts.open) root.open = true;
  const sum = h('summary', {}, h('span', { class: 'arbSecTitle', text: title }));
  const st = h('span', { class: 'arbStatus', text: '' });
  const btn = h('button', { class: 'arbBtn arbRefresh', title: 'Refresh', text: '↻' });
  sum.append(st, btn);
  if (!opts.refresh) btn.hidden = true;
  const tools = h('div', { class: 'arbTools' });
  const body = h('div', { class: 'arbBody' });
  root.append(sum);
  if (opts.hint) root.append(h('div', { class: 'arbHint', text: opts.hint }));
  root.append(tools, body);
  parent.append(root);
  const s: Section = {
    root,
    body,
    tools,
    autoMs: opts.autoMs ?? 0,
    lastRun: 0,
    busy: false,
    refresh: opts.refresh,
    status(state, msg) {
      st.className = `arbStatus ${state}`;
      st.textContent = state === 'loading' ? 'loading…' : msg ?? (state === 'ok' ? `updated ${new Date().toLocaleTimeString()}` : '');
      st.title = msg ?? '';
    },
  };
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void runSection(s);
  });
  root.addEventListener('toggle', () => {
    if (root.open && !s.lastRun) void runSection(s);
  });
  return s;
}

export async function runSection(s: Section): Promise<void> {
  if (!s.refresh || s.busy) return;
  s.busy = true;
  s.lastRun = Date.now();
  s.status('loading');
  try {
    await s.refresh();
    s.status('ok');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    s.status(/blocked on this network/.test(msg) ? 'blocked' : 'error', msg);
  } finally {
    s.busy = false;
  }
}

/** Per-source status chips ("OKX ✓", "Binance: blocked on this network"). */
export function sourceChips(parent: HTMLElement): (name: string, state: Status, msg?: string) => void {
  const wrap = h('div', { class: 'arbChips' });
  parent.append(wrap);
  const chips = new Map<string, HTMLSpanElement>();
  return (name, state, msg) => {
    let c = chips.get(name);
    if (!c) {
      c = h('span', { class: 'arbChip' });
      chips.set(name, c);
      wrap.append(c);
    }
    c.className = `arbChip ${state}`;
    c.textContent = state === 'ok' ? `${name} ✓` : state === 'loading' ? `${name} …` : state === 'blocked' ? `${name}: blocked on this network` : `${name}: ${msg ?? state}`;
    c.title = msg ?? '';
  };
}

export interface Col<R> {
  key: string;
  label: string;
  /** Sort value. */
  val: (r: R) => number | string;
  /** Cell text (default String(val)). */
  fmt?: (r: R) => string;
  cls?: (r: R) => string;
  title?: string;
}

/** Sortable table: click a header to sort (again to flip). Keeps sort state across `set` calls. */
export class SortTable<R> {
  readonly el: HTMLTableElement;
  private rows: R[] = [];
  private sortKey?: string;
  private desc = true;
  private readonly tbody: HTMLTableSectionElement;

  constructor(parent: HTMLElement, private readonly cols: Array<Col<R>>, opts: { sortKey?: string; desc?: boolean; maxRows?: number; onRow?: (r: R) => void } = {}) {
    this.sortKey = opts.sortKey;
    this.desc = opts.desc ?? true;
    this.max = opts.maxRows ?? 200;
    this.onRow = opts.onRow;
    this.el = h('table', { class: 'arbTable' });
    const tr = h('tr');
    for (const c of cols) {
      const th = h('th', { text: c.label, title: c.title ?? 'Click to sort' });
      th.addEventListener('click', () => {
        if (this.sortKey === c.key) this.desc = !this.desc;
        else {
          this.sortKey = c.key;
          this.desc = true;
        }
        this.render();
      });
      tr.append(th);
    }
    this.tbody = h('tbody');
    this.el.append(h('thead', {}, tr), this.tbody);
    parent.append(h('div', { class: 'arbTableWrap' }, this.el));
  }

  private readonly max: number;
  private readonly onRow?: (r: R) => void;

  set(rows: R[]): void {
    this.rows = rows;
    this.render();
  }

  private render(): void {
    const c = this.cols.find((x) => x.key === this.sortKey);
    const rows = c
      ? [...this.rows].sort((a, b) => {
          const x = c.val(a);
          const y = c.val(b);
          const xs = typeof x === 'number' && !Number.isFinite(x);
          const ys = typeof y === 'number' && !Number.isFinite(y);
          if (xs || ys) return xs && ys ? 0 : xs ? 1 : -1; // NaN/∞ last
          const d = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
          return this.desc ? -d : d;
        })
      : this.rows;
    this.tbody.replaceChildren(
      ...rows.slice(0, this.max).map((r) => {
        const tr = h('tr');
        if (this.onRow) {
          tr.classList.add('click');
          tr.addEventListener('click', () => this.onRow!(r));
        }
        for (const col of this.cols) tr.append(h('td', { class: col.cls?.(r) ?? '', text: col.fmt ? col.fmt(r) : String(col.val(r)) }));
        return tr;
      }),
    );
    for (const [i, th] of [...this.el.tHead!.rows[0].cells].entries()) th.className = this.cols[i].key === this.sortKey ? (this.desc ? 'desc' : 'asc') : '';
  }
}

// ── Canvas charts ───────────────────────────────────────────────────────────

export function canvas(parent: HTMLElement, height = 140): HTMLCanvasElement {
  const c = h('canvas', { class: 'arbCanvas' });
  c.style.height = `${height}px`;
  parent.append(c);
  return c;
}

function prep(c: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; hgt: number } | undefined {
  const w = c.clientWidth || 600;
  const hgt = c.clientHeight || 140;
  const dpr = window.devicePixelRatio || 1;
  c.width = Math.round(w * dpr);
  c.height = Math.round(hgt * dpr);
  const ctx = c.getContext('2d');
  if (!ctx) return undefined;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, hgt);
  ctx.font = '10px system-ui, sans-serif';
  return { ctx, w, hgt };
}

const css = (name: string, fb: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb;

export interface Series {
  pts: Array<[number, number]>;
  color: string;
  label?: string;
  dash?: number[];
  bars?: boolean;
}

/** Multi-series line/bar chart with min/max y labels, optional zero line and x labels. */
export function lineChart(c: HTMLCanvasElement, series: Series[], o: { yFmt?: (y: number) => string; xFmt?: (x: number) => string; zero?: boolean; empty?: string } = {}): void {
  const p = prep(c);
  if (!p) return;
  const { ctx, w, hgt } = p;
  const all = series.flatMap((s) => s.pts).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  const muted = css('--muted', '#a8957d');
  if (!all.length) {
    ctx.fillStyle = muted;
    ctx.fillText(o.empty ?? 'no data', 8, hgt / 2);
    return;
  }
  let x0 = minOf(all.map((q) => q[0]));
  let x1 = maxOf(all.map((q) => q[0]));
  let y0 = minOf(all.map((q) => q[1]));
  let y1 = maxOf(all.map((q) => q[1]));
  if (o.zero || series.some((s) => s.bars)) {
    y0 = Math.min(y0, 0);
    y1 = Math.max(y1, 0);
  }
  if (x1 === x0) x1 = x0 + 1;
  if (y1 === y0) {
    y1 += Math.abs(y1) * 0.05 || 1;
    y0 -= Math.abs(y0) * 0.05 || 1;
  }
  const L = 52;
  const R = 8;
  const T = 8;
  const B = 16;
  const X = (x: number) => L + ((x - x0) / (x1 - x0)) * (w - L - R);
  const Y = (y: number) => T + (1 - (y - y0) / (y1 - y0)) * (hgt - T - B);
  ctx.strokeStyle = css('--border', '#3a2a20');
  ctx.strokeRect(L, T, w - L - R, hgt - T - B);
  ctx.fillStyle = muted;
  const yf = o.yFmt ?? ((y: number) => y.toFixed(2));
  ctx.textAlign = 'right';
  ctx.fillText(yf(y1), L - 4, T + 8);
  ctx.fillText(yf(y0), L - 4, hgt - B);
  if (o.xFmt) {
    ctx.textAlign = 'left';
    ctx.fillText(o.xFmt(x0), L, hgt - 3);
    ctx.textAlign = 'right';
    ctx.fillText(o.xFmt(x1), w - R, hgt - 3);
  }
  if (y0 < 0 && y1 > 0) {
    ctx.strokeStyle = muted;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(L, Y(0));
    ctx.lineTo(w - R, Y(0));
    ctx.stroke();
    ctx.setLineDash([]);
  }
  let lx = L + 6;
  for (const s of series) {
    const pts = s.pts.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    if (s.bars) {
      const bw = Math.max(1, ((w - L - R) / Math.max(1, pts.length)) * 0.7);
      for (const [x, y] of pts) ctx.fillRect(X(x) - bw / 2, Math.min(Y(0), Y(y)), bw, Math.abs(Y(y) - Y(0)) || 1);
    } else {
      ctx.lineWidth = 1.4;
      ctx.setLineDash(s.dash ?? []);
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y))));
      ctx.stroke();
      ctx.setLineDash([]);
      if (pts.length < 40) for (const [x, y] of pts) ctx.fillRect(X(x) - 1.5, Y(y) - 1.5, 3, 3);
    }
    if (s.label) {
      ctx.textAlign = 'left';
      ctx.fillRect(lx, T + 4, 8, 3);
      ctx.fillText(s.label, lx + 11, T + 9);
      lx += 16 + ctx.measureText(s.label).width;
    }
  }
}

/** Heat grid (rows × cols) with values printed in cells; colour scaled between min and max. */
export function heatGrid(c: HTMLCanvasElement, rowLabels: string[], colLabels: string[], values: number[][], fmt: (v: number) => string): void {
  const p = prep(c);
  if (!p) return;
  const { ctx, w, hgt } = p;
  const flat = values.flat().filter(Number.isFinite);
  if (!flat.length) {
    ctx.fillStyle = css('--muted', '#a8957d');
    ctx.fillText('no data', 8, hgt / 2);
    return;
  }
  const lo = minOf(flat);
  const hi = maxOf(flat);
  const L = 62;
  const T = 14;
  const cw = (w - L) / Math.max(1, colLabels.length);
  const ch = (hgt - T) / Math.max(1, rowLabels.length);
  ctx.textAlign = 'center';
  ctx.fillStyle = css('--muted', '#a8957d');
  colLabels.forEach((l, j) => ctx.fillText(l, L + cw * (j + 0.5), 10));
  ctx.textAlign = 'right';
  rowLabels.forEach((l, i) => ctx.fillText(l, L - 4, T + ch * (i + 0.5) + 3));
  for (let i = 0; i < rowLabels.length; i++)
    for (let j = 0; j < colLabels.length; j++) {
      const v = values[i]?.[j];
      if (!Number.isFinite(v)) continue;
      const f = hi > lo ? (v - lo) / (hi - lo) : 0.5;
      // warm ramp: dark brown → gold → red
      const r = Math.round(60 + 180 * f);
      const g = Math.round(40 + 140 * (1 - Math.abs(f - 0.55) * 1.5));
      const b = Math.round(20 + 20 * (1 - f));
      ctx.fillStyle = `rgb(${r},${Math.max(30, g)},${b})`;
      ctx.fillRect(L + cw * j + 1, T + ch * i + 1, cw - 2, ch - 2);
      ctx.fillStyle = f > 0.6 ? '#1a1000' : '#f5ead8';
      ctx.textAlign = 'center';
      ctx.fillText(fmt(v), L + cw * (j + 0.5), T + ch * (i + 0.5) + 3);
    }
}

/** Labelled numeric/select input row helpers. */
export function field(parent: HTMLElement, label: string, input: HTMLInputElement | HTMLSelectElement): HTMLInputElement | HTMLSelectElement {
  parent.append(h('label', { class: 'arbField' }, label, input));
  return input;
}

export function numInput(value: number, step = 'any', width = 64): HTMLInputElement {
  const i = h('input', { type: 'number', step, value: String(value) });
  i.style.width = `${width}px`;
  return i;
}

export function select(options: Array<[string, string]>, value?: string): HTMLSelectElement {
  const s = h('select');
  for (const [v, l] of options) s.append(h('option', { value: v, text: l }));
  if (value !== undefined) s.value = value;
  return s;
}

export function button(label: string, onClick: () => void, cls = ''): HTMLButtonElement {
  const b = h('button', { class: `arbBtn ${cls}`.trim(), text: label });
  b.addEventListener('click', onClick);
  return b;
}

export function kv(parent: HTMLElement): (pairs: Array<[string, string, string?]>) => void {
  const box = h('div', { class: 'arbKv' });
  parent.append(box);
  return (pairs) => box.replaceChildren(...pairs.map(([k, v, cls]) => h('div', {}, h('span', { text: k }), h('b', { class: cls ?? '', text: v }))));
}

export const note = (parent: HTMLElement, text: string): HTMLDivElement => {
  const d = h('div', { class: 'arbNote', text });
  parent.append(d);
  return d;
};
