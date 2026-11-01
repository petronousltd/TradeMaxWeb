/**
 * Info dock: ONE collapsible, draggable accordion at the chart's top-left that hosts every on-chart HTML stat
 * panel (opening range, IB, key levels / ADR, position size, VWAP trend, correlation, volatility, ATR risk,
 * trade manager…) instead of each suite stacking its own column over the candles.
 *
 * Mounts keep their panel code unchanged; they only hand their container to the dock:
 *   dockPanels(cell, 'mps', 'Levels & sessions', panelsEl);   // instead of cell.appendChild(panelsEl)
 *
 * The dock shows only sections that currently have visible content, remembers collapsed / open sections and
 * its position in localStorage ('trademax.infoDock.v1'), and is hidden together with the overlays by
 * "Hide overlays" (body class `tm-hide-overlays`).
 */

const KEY = 'trademax.infoDock.v1';

interface DockState {
  /** Whole dock folded to its title pill. */
  collapsed: boolean;
  /** Sections folded to their header. */
  closed: Record<string, boolean>;
  /** Offset from the chart's top-left, px (dragged). */
  x: number;
  y: number;
  /** Moved by the user (otherwise it sits just below the indicator legend). */
  moved?: boolean;
}

const DEFAULT_STATE: DockState = { collapsed: true, closed: {}, x: 8, y: 30 };

const CSS = `
.tmDock{position:absolute;z-index:7;min-width:150px;max-width:340px;max-height:calc(100% - 60px);display:flex;flex-direction:column;
  background:rgba(14,10,9,.9);border:1px solid var(--border,#3a2a20);border-radius:6px;box-shadow:0 6px 18px rgba(0,0,0,.45);
  font:11px system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--text,#d8cfc4);pointer-events:auto}
.tmDock[hidden]{display:none}
.tmDock .tmDockHead{display:flex;align-items:center;gap:6px;padding:3px 6px;cursor:grab;user-select:none;border-bottom:1px solid transparent}
.tmDock:not(.collapsed) .tmDockHead{border-bottom-color:var(--border,#3a2a20)}
.tmDock .tmDockHead b{color:var(--accent,#f2b705);font-weight:600;letter-spacing:.3px}
.tmDock .tmDockHead .tmDockCount{min-width:14px;height:14px;padding:0 4px;border-radius:7px;background:var(--accent,#f2b705);color:#1a1000;font-size:9px;font-weight:700;line-height:14px;text-align:center}
.tmDock .tmDockHead button{margin-left:auto;background:none;border:0;color:inherit;cursor:pointer;font-size:12px;padding:0 2px;line-height:1}
.tmDock.collapsed .tmDockBody{display:none}
.tmDock.collapsed{min-width:0}
.tmDock .tmDockBody{overflow:auto;padding:2px 0}
.tmDockSec[hidden]{display:none}
.tmDockSec>h6{margin:0;padding:3px 8px;font-size:10px;font-weight:600;color:var(--muted,#9a8f84);cursor:pointer;user-select:none;text-transform:uppercase;letter-spacing:.3px}
.tmDockSec>h6::before{content:'▾ ';font-size:9px}
.tmDockSec.closed>h6::before{content:'▸ '}
.tmDockSec.closed>.tmDockContent{display:none}
.tmDockSec>.tmDockContent{padding:0 6px 4px}
/* Panels lose their own absolute positioning / columns inside the dock. */
.tmDock .mps-panels,.tmDock .ppk-panels,.tmDock .fpk-panels{position:static !important;max-width:none !important;align-items:stretch !important;
  left:auto !important;right:auto !important;top:auto !important;pointer-events:auto}
body.tm-hide-overlays .tmDock{display:none !important}
`;

function load(): DockState {
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as Partial<DockState>) : {};
    return {
      collapsed: typeof v.collapsed === 'boolean' ? v.collapsed : DEFAULT_STATE.collapsed,
      closed: v.closed && typeof v.closed === 'object' ? { ...v.closed } : {},
      moved: v.moved === true,
      x: Number.isFinite(v.x) ? (v.x as number) : DEFAULT_STATE.x,
      y: Number.isFinite(v.y) ? (v.y as number) : DEFAULT_STATE.y,
    };
  } catch {
    return { ...DEFAULT_STATE, closed: {} };
  }
}

function save(s: DockState): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

/** True when a panel container shows anything (a child that is not hidden / empty). */
export function hasVisibleContent(el: HTMLElement): boolean {
  for (const c of Array.from(el.children) as HTMLElement[]) {
    if (c.hidden || c.style.display === 'none') continue;
    if (c.children.length || (c.textContent ?? '').trim()) return true;
  }
  return false;
}

class InfoDock {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly count: HTMLElement;
  private readonly state = load();
  private readonly sections = new Map<string, { sec: HTMLElement; content: HTMLElement }>();
  private refreshQueued = false;

  constructor(private readonly cell: HTMLElement) {
    if (!document.getElementById('tmDockStyle')) {
      const st = document.createElement('style');
      st.id = 'tmDockStyle';
      st.textContent = CSS;
      document.head.append(st);
    }
    this.el = document.createElement('div');
    this.el.className = 'tmDock';
    this.el.hidden = true;
    const head = document.createElement('div');
    head.className = 'tmDockHead';
    head.title = 'Indicator info panels — click to expand / collapse, drag to move';
    const title = document.createElement('b');
    title.textContent = 'ⓘ Info';
    this.count = document.createElement('span');
    this.count.className = 'tmDockCount';
    const fold = document.createElement('button');
    fold.type = 'button';
    head.append(title, this.count, fold);
    this.body = document.createElement('div');
    this.body.className = 'tmDockBody';
    this.el.append(head, this.body);
    cell.appendChild(this.el);
    this.applyState();

    // Click = collapse / expand; drag = move (position remembered).
    let drag: { x: number; y: number; ox: number; oy: number; moved: boolean } | undefined;
    head.addEventListener('pointerdown', (e) => {
      drag = { x: e.clientX, y: e.clientY, ox: this.state.x, oy: this.state.y, moved: false };
      head.setPointerCapture(e.pointerId);
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      const maxX = Math.max(0, this.cell.clientWidth - 60);
      const maxY = Math.max(0, this.cell.clientHeight - 24);
      this.state.x = Math.max(0, Math.min(maxX, drag.ox + dx));
      this.state.y = Math.max(0, Math.min(maxY, drag.oy + dy));
      this.state.moved = true;
      this.place();
    });
    head.addEventListener('pointerup', () => {
      if (drag && !drag.moved) this.toggle();
      else if (drag) {
        this.state.moved = true;
        save(this.state);
      }
      drag = undefined;
    });
  }

  /** Collapse / expand the whole dock. */
  toggle(force?: boolean): void {
    this.state.collapsed = force === undefined ? !this.state.collapsed : !force;
    save(this.state);
    this.applyState();
  }

  get expanded(): boolean {
    return !this.state.collapsed;
  }

  private place(): void {
    let y = this.state.y;
    if (!this.state.moved) {
      // Default spot: top-left, just under the OHLC line and the indicator legend.
      const legend = this.cell.querySelector<HTMLElement>('.indMainLegend');
      const lb = legend && !legend.hidden && legend.offsetHeight ? legend.offsetTop + legend.offsetHeight + 4 : 0;
      y = Math.max(DEFAULT_STATE.y, lb);
      this.state.x = DEFAULT_STATE.x;
    }
    this.el.style.left = `${this.state.x}px`;
    this.el.style.top = `${y}px`;
  }

  private applyState(): void {
    this.el.classList.toggle('collapsed', this.state.collapsed);
    const btn = this.el.querySelector<HTMLButtonElement>('.tmDockHead button')!;
    btn.textContent = this.state.collapsed ? '▸' : '▾';
    btn.title = this.state.collapsed ? 'Expand' : 'Collapse';
    this.place();
  }

  /** Adds a section hosting `panel` (moved, not cloned). */
  add(id: string, title: string, panel: HTMLElement): void {
    const sec = document.createElement('section');
    sec.className = 'tmDockSec';
    sec.dataset.dock = id;
    const h = document.createElement('h6');
    h.textContent = title;
    const content = document.createElement('div');
    content.className = 'tmDockContent';
    content.append(panel);
    sec.append(h, content);
    sec.classList.toggle('closed', !!this.state.closed[id]);
    h.addEventListener('click', () => {
      this.state.closed[id] = !sec.classList.contains('closed');
      sec.classList.toggle('closed', this.state.closed[id]);
      save(this.state);
    });
    this.body.append(sec);
    this.sections.set(id, { sec, content });
    // Panels rewrite their innerHTML / toggle `hidden` freely; keep the section visibility in sync.
    new MutationObserver(() => this.queueRefresh()).observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style'] });
    this.queueRefresh();
  }

  private queueRefresh(): void {
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    queueMicrotask(() => {
      this.refreshQueued = false;
      this.refresh();
    });
  }

  refresh(): void {
    let n = 0;
    for (const { sec, content } of this.sections.values()) {
      const panel = content.firstElementChild as HTMLElement | null;
      const vis = !!panel && hasVisibleContent(panel);
      sec.hidden = !vis;
      if (vis) n++;
    }
    this.count.textContent = String(n);
    this.place();
    this.el.hidden = n === 0;
  }
}

const docks = new WeakMap<HTMLElement, InfoDock>();

function dockFor(cell: HTMLElement): InfoDock {
  let d = docks.get(cell);
  if (!d) {
    d = new InfoDock(cell);
    docks.set(cell, d);
  }
  return d;
}

/** Puts a mount's panel container into the chart cell's shared Info dock (call instead of cell.appendChild). */
export function dockPanels(cell: HTMLElement, id: string, title: string, panel: HTMLElement): void {
  dockFor(cell).add(id, title, panel);
}

/** Collapses / expands the Info dock of the main chart (View ribbon button). Returns the new expanded state. */
export function toggleInfoDock(cell: HTMLElement | null = document.querySelector<HTMLElement>('.cell.main')): boolean {
  if (!cell) return false;
  const d = dockFor(cell);
  d.toggle();
  return d.expanded;
}
