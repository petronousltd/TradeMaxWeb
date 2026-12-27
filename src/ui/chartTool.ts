/**
 * The shared shell of a simple chart tool: checked settings in localStorage, a settings window built from a list of
 * fields, its ribbon buttons and its place in the layer list. The tool itself only computes and draws.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { TF_WEEK } from '../core/timeframes';
import type { Bar, Trade } from '../indicators/barTools';
import { isSession } from '../indicators/structureOs';
import type { ChartTransform } from './chart';
import { registerChartLayer } from './chartLayers';
import { panelPos } from './panelDrag';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';
import { marketKey, parseMarketRef } from './sourceCandles';

type Key<S> = keyof S & string;
export type ToolField<S> =
  | { k: Key<S>; label: string; num: [min: number, max: number, step: number | 'any'] }
  | { k: Key<S>; label: string; options: ReadonlyArray<readonly [value: string | number, label: string]> }
  | { k: Key<S>; label: string; type: 'check' | 'color' | 'market' | 'session' | 'time' };
export type ToolGroups<S> = ReadonlyArray<readonly [title: string, fields: ReadonlyArray<ToolField<S>>]>;

/** The value when the field accepts it; undefined otherwise. */
function accept<S>(f: ToolField<S>, v: unknown): unknown {
  if ('num' in f) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    const x = Math.max(f.num[0], Math.min(f.num[1], v));
    return f.num[2] === 1 ? Math.round(x) : x;
  }
  if ('options' in f) return f.options.find(([o]) => String(o) === String(v))?.[0];
  if (f.type === 'check') return typeof v === 'boolean' ? v : undefined;
  if (typeof v !== 'string') return undefined;
  return (f.type === 'color' ? /^#[0-9a-f]{6}$/i.test(v) : f.type === 'session' ? isSession(v) : f.type === 'time' ? isSession(`${v}-0000`) : !!parseMarketRef(v)) ? v : undefined;
}

/** Saved settings; anything damaged falls back to the default. */
export function loadTool<S extends { enabled: boolean }>(raw: string | null, defaults: S, groups: ToolGroups<S>): S {
  const out = { ...defaults };
  let v: Record<string, unknown> | null = null;
  try {
    v = JSON.parse(raw ?? '{}') as Record<string, unknown> | null;
  } catch {
    /* corrupt storage */
  }
  if (!v || typeof v !== 'object') return out;
  if (typeof v.enabled === 'boolean') out.enabled = v.enabled;
  for (const [, fields] of groups)
    for (const f of fields) {
      const x = accept(f, v[f.k]);
      if (x !== undefined) (out as Record<string, unknown>)[f.k] = x;
    }
  return out;
}

export interface ToolSpec<S> {
  app: OrderflowApp;
  id: string;
  name: string;
  icon: string;
  tip: string;
  /** What it draws and its limits, shown at the top of its window. */
  note: string;
  defaults: S;
  groups: ToolGroups<S>;
  /** Adds the performance panel's settings, with With / Opposite / Mirror; 'plain' = without them (no stop to turn around). */
  perf?: boolean | 'plain';
}

/** Builds the tool's window, buttons and storage; returns its settings (always the same object). */
export function chartTool<S extends { enabled: boolean }>(o: ToolSpec<S>): Readonly<S> {
  const { app, id, name, icon, groups } = o;
  const key = `trademax.${id}.v1`;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    /* storage unavailable */
  }
  const S = loadTool(raw, o.defaults, groups);
  const bodies = new Set<HTMLElement>();
  let onBtn: HTMLButtonElement | null = null;
  const field = (f: ToolField<S>) => {
    const v = S[f.k];
    if ('num' in f) return `<label>${f.label} <input type="number" data-ct="${f.k}" min="${f.num[0]}" max="${f.num[1]}" step="${f.num[2]}" value="${String(v)}"></label>`;
    if ('options' in f) return `<label>${f.label} <select data-ct="${f.k}">${f.options.map(([x, l]) => `<option value="${x}"${x === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`;
    if (f.type === 'check') return `<label><input type="checkbox" data-ct="${f.k}"${v ? ' checked' : ''}> ${f.label}</label>`;
    return `<label>${f.label} <input type="${f.type === 'color' ? 'color' : 'text'}" data-ct="${f.k}" value="${String(v)}"${f.type === 'market' ? ' maxlength="65" placeholder="binance:XAUUSDT"' : f.type === 'session' ? ' class="ct-hours" maxlength="9" placeholder="0800-1700"' : f.type === 'time' ? ' class="ct-time" maxlength="4" placeholder="0930"' : ''}></label>`;
  };
  const render = () => {
    const html =
      `<div class="ct-win"><div><button data-ct-act="toggle" class="${S.enabled ? 'ct-on' : ''}">${S.enabled ? '●' : '○'} ${name} ${S.enabled ? 'on chart' : 'off'}</button> <button data-ct-act="reset">Reset to defaults</button> <button data-open-scan="${id}-scan" title="${name} on many markets at once, with these settings">🔎 Scan markets</button></div><div class="ct-note">${o.note}</div>` +
      groups.map(([title, fields]) => `<fieldset class="ct-set"><legend>${title}</legend>${fields.map(field).join('')}</fieldset>`).join('') +
      `${o.perf ? perfPanelSettingsHtml(id) : ''}</div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const changed = () => {
    try {
      localStorage.setItem(key, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
    app.dirty = true;
    onBtn?.classList.toggle('ct-on', S.enabled);
    onBtn?.setAttribute('aria-pressed', String(S.enabled));
    render();
  };
  // The Report's Inputs write the same store: take the new values, keep the window and the chart in step.
  onSettingsChanged(key, () => {
    try {
      Object.assign(S, loadTool(localStorage.getItem(key), o.defaults, groups));
    } catch {
      return;
    }
    app.dirty = true;
    onBtn?.classList.toggle('ct-on', S.enabled);
    onBtn?.setAttribute('aria-pressed', String(S.enabled));
    render();
  });
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    changed();
  };
  const onClick = (e: Event) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-ct-act]')?.dataset.ctAct;
    if (act === 'toggle') setEnabled(!S.enabled);
    else if (act === 'reset') {
      Object.assign(S, o.defaults, { enabled: S.enabled });
      changed();
    }
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const f = groups.flatMap((g) => g[1]).find((x) => x.k === el.dataset.ct);
    if (!f) return;
    const v = accept(f, el.type === 'checkbox' ? el.checked : el.type === 'number' ? (el.value.trim() ? Number(el.value) : undefined) : el.value.trim());
    // A value the field does not accept is refused: the window shows the last good one again.
    if (v !== undefined) (S as Record<string, unknown>)[f.k] = v;
    changed();
  };
  if (!document.getElementById('ct-style')) {
    const st = document.createElement('style');
    st.id = 'ct-style';
    st.textContent = `.ct-win{display:flex;flex-direction:column;gap:8px;font-size:12px;min-width:300px}.ct-win button{cursor:pointer;padding:4px 10px}
.ct-on{outline:1px solid #4db6ac;color:#4db6ac}.ct-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.4}
.ct-set{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;border:1px solid rgba(138,143,156,.3);border-radius:6px;margin:0;padding:6px 10px}
.ct-set label{display:flex;gap:6px;align-items:center}.ct-set input[type=number]{width:64px}.ct-set input[type=text]{width:150px}.ct-set input.ct-hours{width:80px}.ct-set input.ct-time{width:44px}`;
    document.head.append(st);
  }
  if (o.perf) registerPerfPanel(id, { label: name, defPos: 'Bottom Right', redraw: () => (app.dirty = true), noDir: o.perf === 'plain' });
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: id,
        title: `${icon} ${name} settings`,
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onClick);
          body.addEventListener('change', onChange);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onClick);
            body.removeEventListener('change', onChange);
          };
        },
      },
    }),
  );
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: id } }));
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      `<div class="rrow"><button class="rbig" id="ct-${id}" data-ct-btn="${id}" title="${name}: ${o.tip} Right-click: settings."><span>${icon}</span>${name}</button>` +
      `<button class="rbig" data-ct-set="${id}" title="${name} settings"><span>⚙️</span>${name} settings</button></div><div class="rcap">${name}</div>`;
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('[data-ct-btn]');
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    group.querySelector('[data-ct-set]')?.addEventListener('click', open);
  }
  changed();
  registerChartLayer(id, { label: name, isOn: () => S.enabled, off: () => setEnabled(false) });
  return S;
}

/** True once for each bar that closes while the feed is live (never for history, replays or a market change). */
export function liveBarGate(app: OrderflowApp): (market: string, t: number) => boolean {
  let seen: { market: string; t: number } | undefined;
  return (market, t) => {
    const p = seen;
    const same = p?.market === market;
    seen = { market, t: same ? Math.max(p!.t, t) : t };
    return same && t > p!.t && !app.replaying && app.status.state === 'live';
  };
}

/** #rrggbb with an opacity. */
export const alpha = (hex: string, a: number): string => hex + Math.round(a * 255).toString(16).padStart(2, '0');

/** Notices already on this frame, without the tool's name: several tools often wait for the same data. */
const said = new Set<string>();
/** A one-line movable notice at the top right (loading, or why nothing is drawn). */
export function drawNotice(g: CanvasRenderingContext2D, tr: ChartTransform, id: string, text: string): void {
  const what = text.slice(text.indexOf(': ') + 1);
  if (said.has(what)) return;
  if (!said.size) queueMicrotask(() => said.clear());
  said.add(what);
  g.save();
  g.font = '600 11px system-ui, sans-serif';
  const w = g.measureText(text).width + 14;
  const { x, y } = panelPos(`${id}:note`, tr.plotRight - w - 8, checklistTop(g.canvas, tr.priceTop ?? 0, 20), w, 20);
  g.fillStyle = 'rgba(0,0,0,0.8)';
  g.fillRect(x, y, w, 20);
  g.fillStyle = '#ffb74d';
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  g.fillText(text, x + 7, y + 10.5);
  g.restore();
}

/** Runs `draw` clipped to the price area. */
export function inPlot(g: CanvasRenderingContext2D, tr: ChartTransform, draw: () => void): void {
  g.save();
  g.beginPath();
  g.rect(0, tr.priceTop ?? 0, tr.plotRight, tr.priceBottom - (tr.priceTop ?? 0));
  g.clip();
  draw();
  g.restore();
}

export const HTF_OPTIONS: ReadonlyArray<readonly [number, string]> = [[300_000, '5m'], [900_000, '15m'], [1_800_000, '30m'], [3_600_000, '1h'], [7_200_000, '2h'], [14_400_000, '4h'], [86_400_000, '1D'], [TF_WEEK, '1W']];
export const toBar = (b: FootprintBar): Bar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });
/** The chart's closed bars and a key that changes with them. */
export function closedBars(app: OrderflowApp): { key: string; bars: () => Bar[] } | undefined {
  const all = (app.fp?.bars ?? []) as FootprintBar[];
  const n = all.length - 1;
  if (n < 2) return undefined;
  const last = all[n - 1];
  return { key: `${marketKey(app)}|${n}|${all[0].start}|${last.start}|${last.close}`, bars: () => all.slice(0, n).map(toBar) };
}

/** Repaints one candle in a colour of its own. */
export function paintBar(g: CanvasRenderingContext2D, tr: ChartTransform, x: Bar, col: string): void {
  const bw = tr.barW ?? 8;
  const cx = tr.tsToX(x.t) + bw / 2;
  const y = tr.pToY(Math.max(x.o, x.c));
  g.fillStyle = col;
  g.fillRect(cx - bw * 0.35, y, bw * 0.7, Math.max(1, tr.pToY(Math.min(x.o, x.c)) - y));
  g.fillRect(cx - 0.5, tr.pToY(x.h), 1, tr.pToY(x.l) - tr.pToY(x.h));
}

/** A small filled label centred on (x, y). */
export function tag(g: CanvasRenderingContext2D, x: number, y: number, text: string, col: string): void {
  g.font = '600 10px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const w = g.measureText(text).width + 8;
  g.fillStyle = col;
  g.fillRect(x - w / 2, y - 7, w, 14);
  g.fillStyle = '#ffffff';
  g.fillText(text, x, y + 0.5);
}

/** A movable two-column table: top right by default, below the tables of other tools; `left` puts it at the left edge. */
export function drawTable(g: CanvasRenderingContext2D, tr: ChartTransform, id: string, title: string, rows: ReadonlyArray<readonly [name: string, value: string, colour?: string]>, left = false): void {
  g.save();
  g.font = '600 11px system-ui, sans-serif';
  const w = Math.max(150, ...rows.map(([a, b]) => g.measureText(a).width + g.measureText(b).width + 32)), h = 20 + rows.length * 16;
  const { x, y } = panelPos(`${id}:table`, left ? 36 : tr.plotRight - w - 8, checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
  g.fillStyle = 'rgba(0,0,0,0.8)';
  g.fillRect(x, y, w, h);
  g.textBaseline = 'middle';
  g.textAlign = 'left';
  g.fillStyle = '#ffffff';
  g.fillText(title, x + 8, y + 11);
  rows.forEach(([name, value, colour], k) => {
    const cy = y + 27 + k * 16;
    g.textAlign = 'left';
    g.fillStyle = '#b8bcc8';
    g.fillText(name, x + 8, cy);
    g.textAlign = 'right';
    g.fillStyle = colour ?? '#ffffff';
    g.fillText(value, x + w - 8, cy);
  });
  g.restore();
}

/** The engine's own settings out of a tool's settings. */
export const pick = <P extends object>(S: P, defaults: P): P => Object.fromEntries(Object.keys(defaults).map((k) => [k, S[k as keyof P]])) as P;

/** Runs an engine once per closed bar or settings change; `onBar` when that bar closed live. */
export function toolCache<R>(app: OrderflowApp) {
  const newBar = liveBarGate(app);
  let c: { key: string; bars: Bar[]; res: R } | undefined;
  return (key: string, bars: () => Bar[], run: (b: Bar[]) => R, onBar: (res: R, bars: Bar[], li: number) => void): { bars: Bar[]; res: R } => {
    if (c?.key !== key) {
      const b = bars();
      c = { key, bars: b, res: run(b) };
      const li = b.length - 1;
      if (newBar(marketKey(app), b[li].t)) onBar(c.res, b, li);
    }
    return c;
  };
}

/** Bars in view and the x of a bar's middle (future bars included); the bars may start later than the chart's. */
export function viewOf(app: OrderflowApp, tr: ChartTransform, bars: readonly Bar[]) {
  const bw = tr.barW ?? 8;
  const n = bars.length;
  const off = Math.max(0, ((app.fp?.bars ?? []) as FootprintBar[]).findIndex((b) => b.start === bars[0]?.t));
  const i0 = Math.max(0, Math.floor(tr.first) - 1 - off), i1 = Math.min(n - 1, Math.ceil(tr.last) + 1 - off);
  const X = (i: number) => (i < n ? tr.tsToX(bars[i].t) : tr.tsToX(bars[n - 1].t) + (i - n + 1) * bw) + bw / 2;
  return { bw, i0, i1, X, inView: (i: number) => i >= i0 && i <= i1 };
}
type View = ReturnType<typeof viewOf>;

export function hLine(g: CanvasRenderingContext2D, tr: ChartTransform, x0: number, x1: number, p: number, col: string, w = 1, dash: number[] = []): void {
  if (!Number.isFinite(p) || x1 < 0 || x0 > tr.plotRight) return;
  const y = Math.round(tr.pToY(p)) + 0.5;
  g.strokeStyle = col;
  g.lineWidth = w;
  g.setLineDash(dash);
  g.beginPath();
  g.moveTo(Math.max(-10, x0), y);
  g.lineTo(Math.min(tr.plotRight + 10, x1), y);
  g.stroke();
  g.setLineDash([]);
}
/** A price series over the bars in view, broken where it is empty or `cut` says so. */
export function curve(g: CanvasRenderingContext2D, tr: ChartTransform, w: View, v: readonly number[], col: string, width = 1, cut?: (i: number) => boolean): void {
  g.strokeStyle = col;
  g.lineWidth = width;
  g.beginPath();
  let on = false;
  for (let i = w.i0; i <= w.i1; i++) {
    if (!Number.isFinite(v[i])) on = false;
    else {
      if (on && !cut?.(i)) g.lineTo(w.X(i), tr.pToY(v[i]));
      else g.moveTo(w.X(i), tr.pToY(v[i]));
      on = true;
    }
  }
  g.stroke();
}
export function zone(g: CanvasRenderingContext2D, tr: ChartTransform, x0: number, x1: number, hi: number, lo: number, col: string, fill = 0.15, border = 0): void {
  if (x1 < 0 || x0 > tr.plotRight) return;
  const y = tr.pToY(hi), hgt = Math.max(1, tr.pToY(lo) - y);
  g.fillStyle = alpha(col, fill);
  g.fillRect(x0, y, x1 - x0, hgt);
  if (!border) return;
  g.strokeStyle = alpha(col, border);
  g.lineWidth = 1;
  g.strokeRect(x0, y, x1 - x0, hgt);
}
/** Plain text beside a price; `side` 1 = above it, −1 = below. */
export function note(g: CanvasRenderingContext2D, text: string, x: number, y: number, col: string, align: CanvasTextAlign = 'right', side = 1): void {
  g.font = '600 10px system-ui, sans-serif';
  g.textAlign = align;
  g.textBaseline = side === 1 ? 'bottom' : 'top';
  g.fillStyle = col;
  g.fillText(text, x, y - side * 2);
}
export function cross(g: CanvasRenderingContext2D, x: number, y: number, col: string): void {
  g.strokeStyle = col;
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(x - 4, y - 4);
  g.lineTo(x + 4, y + 4);
  g.moveTo(x + 4, y - 4);
  g.lineTo(x - 4, y + 4);
  g.stroke();
}
export const biasWord = (d: number): string => (d > 0 ? 'Bullish' : d < 0 ? 'Bearish' : 'Neutral');

/** Two series with the space between them filled; each step has its own colour. */
export function ribbon(g: CanvasRenderingContext2D, tr: ChartTransform, w: View, a: readonly number[], z: readonly number[], col: (i: number) => string, fill: number, wa: number, wz: number, az = 1): void {
  for (let i = Math.max(1, w.i0); i <= w.i1; i++) {
    if (![a[i - 1], z[i - 1], a[i], z[i]].every(Number.isFinite)) continue;
    const [x0, x1] = [w.X(i - 1), w.X(i)];
    const [a0, a1, z0, z1] = [a[i - 1], a[i], z[i - 1], z[i]].map(tr.pToY);
    g.fillStyle = alpha(col(i), fill);
    g.beginPath();
    g.moveTo(x0, a0);
    g.lineTo(x1, a1);
    g.lineTo(x1, z1);
    g.lineTo(x0, z0);
    g.fill();
    for (const [y0, y1, lw, op] of [[a0, a1, wa, 1], [z0, z1, wz, az]]) {
      g.strokeStyle = alpha(col(i), op);
      g.lineWidth = lw;
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
    }
  }
}
/** ▲ below a bar (dir 1) or ▼ above it. */
export function arrow(g: CanvasRenderingContext2D, tr: ChartTransform, w: View, bars: readonly Bar[], i: number, dir: 1 | -1, col: string, gap = 9): void {
  if (!w.inView(i)) return;
  const x = w.X(i), y = tr.pToY(dir === 1 ? bars[i].l : bars[i].h) + dir * gap;
  g.fillStyle = col;
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(x - 5, y + dir * 8);
  g.lineTo(x + 5, y + dir * 8);
  g.fill();
}
/** A dot below a bar (dir 1) or above it. */
export function dotAt(g: CanvasRenderingContext2D, tr: ChartTransform, w: View, bars: readonly Bar[], i: number, dir: 1 | -1, col: string, gap = 7, r = 2.5): void {
  if (!w.inView(i)) return;
  g.fillStyle = col;
  g.beginPath();
  g.arc(w.X(i), tr.pToY(dir === 1 ? bars[i].l : bars[i].h) + dir * gap, r, 0, Math.PI * 2);
  g.fill();
}
/** Entry, stop and target lines of one trade, up to its exit or bar `li`. */
export function bracket(g: CanvasRenderingContext2D, tr: ChartTransform, w: View, t: Trade, li: number, cBull: string, cBear: string): void {
  const x0 = w.X(t.i), x1 = w.X(t.exitI ?? li) + w.bw / 2;
  hLine(g, tr, x0, x1, t.entry, '#9e9e9e', 1, [2, 3]);
  hLine(g, tr, x0, x1, t.stop, cBear, 1, [6, 4]);
  hLine(g, tr, x0, x1, t.target, cBull, 1, [6, 4]);
}
/** The performance panel with its Direction button, for trades on these bars. */
export function tradePanel(g: CanvasRenderingContext2D, tr: ChartTransform, app: OrderflowApp, id: string, title: string, res: object, bars: Bar[], trades: Trade[], visible: () => boolean, extra?: Array<[string, string]>): void {
  drawPerfPanel(g, tr, id, title, perfOf(res, () => trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
    dir: { bars: app.fp?.bars, t: bars, trades: () => trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, Number.isFinite(t.target) ? t.target : undefined, t.exitI, t.timed)) },
    visible,
    extra,
  });
}
export const tradeText = (name: string, t: Pick<Trade, 'dir' | 'entry' | 'stop' | 'target'>, sym: string, f: (v: number) => string, tail: string): string =>
  `${name} · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP ${f(t.target)} · ${tail}`;
/** Alert text for a closed trade. */
export const tradeOutText = (name: string, t: Trade, sym: string, price: string): string =>
  `${name} · ${t.dir === 1 ? 'long' : 'short'} closed (${t.timed ? 'closing time' : t.win ? 'target' : 'stop'}) · ${sym} ${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(2)}R · price ${price}`;
/** Entry tags, stop / target lines and exit crosses. With the direction turned round, the panel draws the lines itself. */
export function tradeMarks(g: CanvasRenderingContext2D, tr: ChartTransform, w: View, id: string, trades: readonly Trade[], bars: readonly Bar[], cBull: string, cBear: string, gap = 0): void {
  const li = bars.length - 1, flipped = dirFlipped(id);
  for (const t of trades) {
    if ((t.exitI ?? li) < w.i0 || t.i > w.i1) continue;
    if (!flipped) {
      bracket(g, tr, w, t, li, cBull, cBear);
      if (t.exitI !== undefined) cross(g, w.X(t.exitI), tr.pToY(t.timed ? bars[t.exitI].c : t.win ? t.target : t.stop), t.win ? cBull : cBear);
    }
    if (w.inView(t.i)) tag(g, w.X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * (14 + gap), t.dir === 1 ? 'LONG' : 'SHORT', t.dir === 1 ? cBull : cBear);
  }
}
/** Remembers a calculation per candle list (a list is replaced, never changed, when new candles come). */
export function perList<T>(fn: (b: Bar[]) => T): (b: Bar[]) => T {
  const seen = new WeakMap<Bar[], T>();
  return (b) => {
    if (!seen.has(b)) seen.set(b, fn(b));
    return seen.get(b)!;
  };
}
/** A table row for a direction read from another timeframe. */
export const trendRow = (label: string, v: number | string, cBull: string, cBear: string): [string, string, string] => [label, typeof v === 'string' ? v : biasWord(v), v === 1 ? cBull : v === -1 ? cBear : '#9e9e9e'];
