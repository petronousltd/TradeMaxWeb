/**
 * Mini screens: floating, draggable windows for any side-panel area (every sidebar tab pane, the DOM
 * ladder, the Signals & trades log) plus extra mini screens (Quote board). Each window can be
 * minimised (collapses into a tray at the bottom), maximised, docked back into the side panel
 * (attach) or closed. Panels are MOVED into the window, never cloned, so every control, canvas and
 * listener keeps working; docking puts the node back exactly where it came from.
 *
 * Detach: drag a sidebar tab out of the tab bar, use the ⧉ button at the end of the tab bar, or
 *         View → Mini screens. Attach: ⇲ in the title bar, or drag the window onto the side panel.
 * Layout (position, size, state) is saved per panel and restored on the next start.
 *
 * Usage (after every module that adds sidebar tabs has mounted):
 *   import { mountMiniScreens } from './ui/miniScreens';
 *   mountMiniScreens({ app });
 */
import './miniScreens.css';

interface QuoteHost {
  feed?: { name: string; symbol: string };
  fp?: { bars: Array<{ start: number; open: number; high: number; low: number; close: number; volume: number; delta: number; trades: number }> };
  lastTrade?: { price: number; ts: number };
  status: { state: string; detail?: string };
}

type WinState = 'normal' | 'min' | 'max';

interface Saved {
  x: number;
  y: number;
  w: number;
  h: number;
  state: WinState;
  open: boolean;
}

interface Source {
  key: string;
  title: string;
  /** Element to move into the window (undefined for generated minis). */
  el?: HTMLElement;
  /** Sidebar tab button that owns the pane, when there is one. */
  tab?: HTMLButtonElement;
  /** Builds the body for generated minis; returns a disposer. */
  build?: (body: HTMLElement) => () => void;
}

interface Win {
  src: Source;
  root: HTMLElement;
  body: HTMLElement;
  state: WinState;
  /** Where the moved element came from. */
  marker?: Comment;
  dispose?: () => void;
  observer?: MutationObserver;
  restore?: { x: number; y: number; w: number; h: number };
  /** Separate OS window the body was moved into (drag it to another monitor). */
  external?: Window;
  /** Moves the body back from the separate window. */
  bringBack?: () => void;
}

const STORE = 'trademax.miniScreens.v1';
const wins = new Map<string, Win>();
let zTop = 1200;
let side: HTMLElement | null = null;
let restoring = true;

function load(): Record<string, Saved> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(STORE) ?? '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}; // wrong shape: fall back to the default layout
    const out: Record<string, Saved> = {};
    for (const [k, s] of Object.entries(v)) if (s && typeof s === 'object') out[k] = s as Saved;
    return out;
  } catch {
    return {};
  }
}

function save(): void {
  if (restoring) return;
  const out = load();
  for (const k of Object.keys(out)) out[k].open = wins.has(k);
  for (const [k, w] of wins) {
    const prev = out[k];
    // A minimised window sits in the tray: keep the last normal position.
    const r = w.state === 'max' && w.restore ? w.restore : w.state === 'min' && prev ? prev : rectOf(w.root);
    out[k] = { x: r.x, y: r.y, w: r.w, h: r.h, state: w.state, open: true };
  }
  try {
    localStorage.setItem(STORE, JSON.stringify(out));
  } catch {
    /* storage full or blocked: layout just isn't remembered */
  }
}

function rectOf(el: HTMLElement): { x: number; y: number; w: number; h: number } {
  return { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight };
}

/**
 * Keeps a window usable inside the viewport: never larger than the screen (a layout saved on a laptop shrinks on a
 * tablet / phone) and, on narrow screens, fully on screen; on wide screens only the title bar must stay reachable.
 */
function clamp(root: HTMLElement): void {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const m = 4;
  if (root.offsetWidth > vw - 2 * m) root.style.width = `${Math.max(200, vw - 2 * m)}px`;
  if (root.offsetHeight > vh - 2 * m) root.style.height = `${Math.max(120, vh - 2 * m)}px`;
  if (vw < 1100) {
    root.style.left = `${Math.max(m, Math.min(root.offsetLeft, vw - root.offsetWidth - m))}px`;
    root.style.top = `${Math.max(m, Math.min(root.offsetTop, vh - root.offsetHeight - m))}px`;
    return;
  }
  root.style.left = `${Math.max(0, Math.min(root.offsetLeft, vw - 120))}px`;
  root.style.top = `${Math.max(0, Math.min(root.offsetTop, vh - 32))}px`;
}

function front(w: Win): void {
  w.root.style.zIndex = String(++zTop);
  for (const o of wins.values()) o.root.classList.toggle('focused', o === w);
}

// ── Sources ────────────────────────────────────────────────────────────────

function sources(app: QuoteHost): Source[] {
  const out: Source[] = [];
  const dom = wins.get('dom')?.src.el ?? document.querySelector<HTMLElement>('.side .domPanel');
  if (dom) out.push({ key: 'dom', title: 'DOM / depth', el: dom });
  const log = wins.get('log')?.src.el ?? document.querySelector<HTMLElement>('.side .logPanel');
  if (log) out.push({ key: 'log', title: 'Signals & trades', el: log });
  for (const tab of document.querySelectorAll<HTMLButtonElement>('nav.tabs .tab')) {
    const id = tab.dataset.tab;
    const el = id ? document.getElementById(id) : null;
    if (id && el) out.push({ key: `tab:${id}`, title: tab.textContent?.trim() || id, el, tab });
  }
  out.push({ key: 'quote', title: 'Quote board', build: (body) => quoteBoard(body, app) });
  out.push(...extraSources);
  return out;
}

/** Generated mini screens registered by other modules (event 'trademax:mini-register'). */
const extraSources: Source[] = [];

function quoteBoard(body: HTMLElement, app: QuoteHost): () => void {
  body.classList.add('mini-quote');
  body.innerHTML = `<div class="mq-sym"></div><div class="mq-px"></div><div class="mq-grid"></div><div class="mq-st"></div>`;
  const [sym, px, grid, st] = Array.from(body.children) as HTMLElement[];
  let prev = NaN;
  const fmt = (x: number) =>
    Math.abs(x) >= 1000 ? x.toLocaleString(undefined, { maximumFractionDigits: 2 }) : Number(x.toPrecision(6)).toString();
  const tick = () => {
    if (!body.isConnected || body.closest('.mini-win')?.classList.contains('min')) return;
    const bars = app.fp?.bars ?? [];
    const last = bars[bars.length - 1];
    const price = app.lastTrade?.price ?? last?.close;
    sym.textContent = app.feed ? `${app.feed.symbol} · ${app.feed.name}` : 'No feed — Home → Connect';
    if (price === undefined || !last) {
      px.textContent = '—';
      grid.innerHTML = '';
    } else {
      px.textContent = fmt(price);
      px.className = `mq-px ${price > prev ? 'up' : price < prev ? 'dn' : ''}`;
      prev = price;
      // Rolling 24h window over the bars in memory.
      const since = last.start - 24 * 3600_000;
      let hi = -Infinity;
      let lo = Infinity;
      let vol = 0;
      let cvd = 0;
      let open = last.open;
      for (let i = bars.length - 1; i >= 0 && bars[i].start >= since; i--) {
        const b = bars[i];
        hi = Math.max(hi, b.high);
        lo = Math.min(lo, b.low);
        vol += b.volume;
        cvd += b.delta;
        open = b.open;
      }
      const chg = ((price - open) / open) * 100;
      const pos = hi > lo ? ((price - lo) / (hi - lo)) * 100 : 50;
      const cell = (k: string, v: string, cls = '') => `<div><span>${k}</span><b class="${cls}">${v}</b></div>`;
      grid.innerHTML =
        cell('24h chg', `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`, chg >= 0 ? 'up' : 'dn') +
        cell('Bar Δ', fmt(last.delta), last.delta >= 0 ? 'up' : 'dn') +
        cell('24h high', fmt(hi)) +
        cell('24h low', fmt(lo)) +
        cell('Range pos', `${pos.toFixed(0)}%`) +
        cell('24h CVD', fmt(cvd), cvd >= 0 ? 'up' : 'dn') +
        cell('24h volume', fmt(vol)) +
        cell('Bar trades', String(last.trades));
    }
    st.textContent = `${app.status.state}${app.status.detail ? ` · ${app.status.detail}` : ''}`;
  };
  tick();
  const t = setInterval(tick, 250);
  return () => clearInterval(t);
}

// ── Windows ────────────────────────────────────────────────────────────────

function open(src: Source, at?: { x: number; y: number }): Win {
  const existing = wins.get(src.key);
  if (existing) {
    if (existing.state === 'min') setState(existing, 'normal');
    front(existing);
    return existing;
  }
  const saved = load()[src.key];
  const root = document.createElement('div');
  root.className = 'mini-win';
  root.dataset.key = src.key;
  root.innerHTML =
    `<div class="mini-title"><span class="mini-name"></span>` +
    `<button data-act="window" title="Open in a separate window">⇱</button>` +
    `<button data-act="min" title="Minimise">–</button>` +
    `<button data-act="max" title="Maximise / restore (double-click title)">□</button>` +
    (src.el ? `<button data-act="dock" title="Attach back to the side panel">⇲</button>` : '') +
    `<button data-act="close" class="mini-x" title="${src.el ? 'Close (docks it back)' : 'Close'}">✕</button></div><div class="mini-body"></div>` +
    `<div class="mini-grip" title="Drag to resize" aria-hidden="true"></div>`;
  root.querySelector('.mini-name')!.textContent = src.title;
  const body = root.querySelector<HTMLElement>('.mini-body')!;
  document.body.append(root);

  const w: Win = { src, root, body, state: 'normal' };
  const def = { w: src.key === 'quote' ? 270 : src.key === 'dom' ? 340 : 440, h: src.key === 'quote' ? 230 : 480 };
  // Phones / small tablets: open near full width, ~60% high, stacked a little, so the window can still be dragged.
  const narrow = window.innerWidth < 760;
  if (narrow && !saved) {
    def.w = window.innerWidth - 8;
    def.h = Math.min(def.h, Math.round(window.innerHeight * 0.62));
  }
  const x = at?.x ?? saved?.x ?? (narrow ? 4 : Math.max(20, window.innerWidth - def.w - 440 - wins.size * 28));
  const y = at?.y ?? saved?.y ?? (narrow ? 56 + wins.size * 24 : 130 + wins.size * 28);
  root.style.left = `${x}px`;
  root.style.top = `${y}px`;
  root.style.width = `${saved?.w ?? def.w}px`;
  root.style.height = `${saved?.h ?? def.h}px`;

  if (src.el) {
    const el = src.el;
    // Leave a marker where the panel lived so docking restores the exact position.
    w.marker = document.createComment(`mini:${src.key}`);
    el.before(w.marker);
    body.append(el);
    el.hidden = false;
    el.classList.add('in-mini');
    // The sidebar tab handler hides every pane that isn't the clicked tab; a floating pane stays visible.
    w.observer = new MutationObserver(() => {
      if (el.hidden) el.hidden = false;
    });
    w.observer.observe(el, { attributes: true, attributeFilter: ['hidden'] });
    if (src.tab) {
      src.tab.classList.add('floated');
      if (src.tab.classList.contains('active')) showFirstDockedTab();
    }
  } else if (src.build) {
    w.dispose = src.build(body);
  }

  wins.set(src.key, w);
  wireWindow(w);
  front(w);
  clamp(root);
  // Widen to the content's own width so it does not scroll sideways, never past the screen: on first open
  // everywhere; on tablets / small laptops (< 1100 px) also over a saved size (often saved on a bigger screen).
  if ((!saved && !at) || window.innerWidth < 1100)
    requestAnimationFrame(() => {
      if (!root.isConnected || w.state !== 'normal') return;
      const need = body.scrollWidth - body.clientWidth;
      if (need > 4) {
        root.style.width = `${Math.min(root.offsetWidth + need + 2, window.innerWidth - 8)}px`;
        if (root.offsetLeft + root.offsetWidth > window.innerWidth - 4) root.style.left = `${Math.max(4, window.innerWidth - root.offsetWidth - 4)}px`;
        clamp(root);
      }
    });
  if (saved?.state === 'min' || saved?.state === 'max') setState(w, saved.state);
  save();
  return w;
}

/** After a pane leaves the sidebar, show another docked tab so the sidebar is never blank. */
function showFirstDockedTab(): void {
  // Panels on Home (no sidebar tabs): clicking another tab would pop that one out too.
  if (document.body.classList.contains('tabs-home')) return;
  const next = Array.from(document.querySelectorAll<HTMLButtonElement>('nav.tabs .tab')).find((t) => !t.classList.contains('floated'));
  next?.click();
}

function dock(w: Win): void {
  if (w.external) {
    const child = w.external;
    w.bringBack?.();
    child.close();
  }
  const el = w.src.el;
  w.observer?.disconnect();
  w.dispose?.();
  if (el && w.marker) {
    w.marker.replaceWith(el);
    el.classList.remove('in-mini');
    if (w.src.tab) {
      w.src.tab.classList.remove('floated');
      // Back in the sidebar: visible only if its tab is the active one.
      el.hidden = !w.src.tab.classList.contains('active');
    }
  }
  w.root.remove();
  wins.delete(w.src.key);
  layoutTray();
  save();
}

function setState(w: Win, s: WinState): void {
  const r = w.root;
  if (s === w.state) return;
  if (s === 'max') w.restore = w.state === 'normal' ? rectOf(r) : w.restore;
  if (w.state === 'normal' && s === 'min') w.restore = rectOf(r);
  if (s === 'normal' && w.restore) {
    Object.assign(r.style, { left: `${w.restore.x}px`, top: `${w.restore.y}px`, width: `${w.restore.w}px`, height: `${w.restore.h}px` });
  }
  w.state = s;
  r.classList.toggle('min', s === 'min');
  r.classList.toggle('max', s === 'max');
  if (s !== 'min') front(w);
  layoutTray();
  save();
}

/** Minimised windows line up along the bottom edge. */
function layoutTray(): void {
  // Left to right, wrapping upward into a new row when the screen is too narrow (phones / tablets).
  let x = 8;
  let row = 0;
  for (const w of wins.values()) {
    if (w.state !== 'min') continue;
    const ww = w.root.offsetWidth;
    const hh = w.root.offsetHeight || 30;
    if (x > 8 && x + ww > window.innerWidth - 4) {
      x = 8;
      row++;
    }
    w.root.style.left = `${x}px`;
    w.root.style.top = `${window.innerHeight - (hh + 4) * (row + 1)}px`;
    x += ww + 6;
  }
}

function wireWindow(w: Win): void {
  const { root } = w;
  const title = root.querySelector<HTMLElement>('.mini-title')!;
  root.addEventListener('pointerdown', () => front(w));
  title.addEventListener('dblclick', (e) => {
    if ((e.target as HTMLElement).closest('button')) return;
    setState(w, w.state === 'max' ? 'normal' : 'max');
  });
  title.addEventListener('click', (e) => {
    const act = (e.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.act;
    if (act === 'window') popOut(w);
    else if (act === 'min') setState(w, w.state === 'min' ? 'normal' : 'min');
    else if (act === 'max') setState(w, w.state === 'max' ? 'normal' : 'max');
    else if (act === 'dock' || act === 'close') dock(w);
    else if (w.state === 'min') setState(w, 'normal');
  });

  // Drag by the title bar; dropping over the side panel docks it.
  title.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('button') || e.button !== 0 || w.state !== 'normal') return;
    const dx = e.clientX - root.offsetLeft;
    const dy = e.clientY - root.offsetTop;
    try {
      title.setPointerCapture(e.pointerId);
    } catch {
      /* pointer already released: the drag still follows move events on title */
    }
    root.classList.add('dragging');
    const overSide = (x: number, y: number) => {
      if (!w.src.el || !side || getComputedStyle(side).display === 'none') return false;
      const r = side.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };
    const narrow = window.innerWidth < 1100;
    const move = (ev: PointerEvent) => {
      ev.preventDefault();
      let x = ev.clientX - dx;
      let y = Math.max(0, ev.clientY - dy);
      // Touch screens: keep the whole title bar under the finger's reach (never lost off an edge).
      if (narrow) {
        x = Math.max(-root.offsetWidth + 80, Math.min(x, window.innerWidth - 80));
        y = Math.min(y, window.innerHeight - 40);
      }
      root.style.left = `${x}px`;
      root.style.top = `${y}px`;
      side?.classList.toggle('mini-drop', overSide(ev.clientX, ev.clientY));
    };
    const up = (ev: PointerEvent) => {
      title.removeEventListener('pointermove', move);
      title.removeEventListener('pointerup', up);
      title.removeEventListener('pointercancel', up);
      root.classList.remove('dragging');
      side?.classList.remove('mini-drop');
      if (overSide(ev.clientX, ev.clientY)) return dock(w);
      clamp(root);
      save();
    };
    title.addEventListener('pointermove', move);
    title.addEventListener('pointerup', up);
    title.addEventListener('pointercancel', up);
  });

  // Corner grip: resize with a finger or pen (CSS `resize` is mouse-only and is switched off on touch screens).
  const grip = root.querySelector<HTMLElement>('.mini-grip');
  grip?.addEventListener('pointerdown', (e) => {
    if (w.state !== 'normal') return;
    e.preventDefault();
    e.stopPropagation();
    const sx = e.clientX;
    const sy = e.clientY;
    const sw = root.offsetWidth;
    const sh = root.offsetHeight;
    try {
      grip.setPointerCapture(e.pointerId);
    } catch {
      /* pointer already released: the drag still follows move events on grip */
    }
    root.classList.add('dragging');
    const move = (ev: PointerEvent) => {
      ev.preventDefault();
      root.style.width = `${Math.max(200, Math.min(sw + ev.clientX - sx, window.innerWidth - root.offsetLeft - 2))}px`;
      root.style.height = `${Math.max(120, Math.min(sh + ev.clientY - sy, window.innerHeight - root.offsetTop - 2))}px`;
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      root.classList.remove('dragging');
      save();
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  });

  // CSS `resize` handles resizing; persist the new size.
  new ResizeObserver(() => {
    if (w.state === 'normal' && root.isConnected) save();
  }).observe(root);
}

// ── Mount ──────────────────────────────────────────────────────────────────

export function mountMiniScreens(ctx: { app: QuoteHost }): void {
  const { app } = ctx;
  side = document.querySelector<HTMLElement>('.side');
  const byKey = (k: string) => sources(app).find((s) => s.key === k);
  // Other modules: register a generated mini screen / open any panel (key 'tab:<paneId>', 'dom', 'log', 'quote', …).
  document.addEventListener('trademax:mini-register', (e) => {
    // build: generated body; el: an existing element moved into the window (and back when it closes).
    const d = (e as CustomEvent<{ key: string; title: string; build?: (body: HTMLElement) => () => void; el?: HTMLElement }>).detail;
    if (d?.key && (d.build || d.el) && !extraSources.some((s) => s.key === d.key)) extraSources.push({ key: d.key, title: d.title, build: d.build, el: d.el });
  });
  document.addEventListener('trademax:mini-open', (e) => {
    const k = (e as CustomEvent<{ key: string }>).detail?.key;
    const w = k ? wins.get(k) : undefined;
    if (w) {
      if (w.state === 'min') setState(w, 'normal');
      return front(w);
    }
    const s = k ? byKey(k) : undefined;
    if (s) open(s);
  });
  const nav = document.querySelector<HTMLElement>('nav.tabs');

  if (nav) {
    // A floating pane's sidebar tab focuses its window instead of switching the sidebar.
    nav.addEventListener(
      'click',
      (e) => {
        const t = (e.target as HTMLElement).closest<HTMLButtonElement>('.tab');
        const w = t?.dataset.tab ? wins.get(`tab:${t.dataset.tab}`) : undefined;
        if (!w) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        if (w.state === 'min') setState(w, 'normal');
        front(w);
      },
      true,
    );

    // Detach by dragging a tab out of the tab bar (tabs added later are picked up too).
    const makeDraggable = () => nav.querySelectorAll<HTMLButtonElement>('.tab').forEach((t) => (t.draggable = true));
    makeDraggable();
    new MutationObserver(makeDraggable).observe(nav, { childList: true });
    let dragKey: string | undefined;
    nav.addEventListener('dragstart', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLButtonElement>('.tab');
      dragKey = t?.dataset.tab ? `tab:${t.dataset.tab}` : undefined;
      e.dataTransfer?.setData('text/plain', t?.textContent ?? '');
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    });
    nav.addEventListener('dragend', () => (dragKey = undefined));
    document.addEventListener('dragover', (e) => {
      if (dragKey) e.preventDefault();
    });
    document.addEventListener('drop', (e) => {
      if (!dragKey) return;
      e.preventDefault();
      const k = dragKey;
      dragKey = undefined;
      const r = nav.getBoundingClientRect();
      if (e.clientY >= r.top && e.clientY <= r.bottom && e.clientX >= r.left && e.clientX <= r.right) return;
      const s = byKey(k);
      if (s) open(s, { x: Math.max(0, e.clientX - 60), y: Math.max(0, e.clientY - 12) });
    });

    // ⧉ at the end of the tab bar pops out the active tab.
    const pop = document.createElement('button');
    pop.className = 'mini-popbtn';
    pop.title = 'Pop the active panel out into a mini screen (or drag any tab out)';
    pop.textContent = '⧉';
    pop.addEventListener('click', (e) => {
      e.stopPropagation();
      const t = nav.querySelector<HTMLButtonElement>('.tab.active:not(.floated)');
      const s = t?.dataset.tab ? byKey(`tab:${t.dataset.tab}`) : undefined;
      if (s) open(s);
    });
    nav.append(pop);
  }

  // Small ⧉ buttons on the DOM and Signals panel headers.
  for (const [sel, key] of [['.side .domPanel > h3', 'dom'], ['.side .logPanel > h3', 'log']] as const) {
    const h = document.querySelector<HTMLElement>(sel);
    if (!h) continue;
    const b = document.createElement('button');
    b.className = 'mini-hpop';
    b.title = 'Pop out into a mini screen';
    b.textContent = '⧉';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const w = wins.get(key);
      if (w) dock(w);
      else {
        const s = byKey(key);
        if (s) open(s);
      }
    });
    h.append(b);
  }

  // View ribbon → Mini screens group.
  const view = document.querySelector<HTMLElement>('[data-rpane="view"]');
  if (view) {
    const g = document.createElement('div');
    g.className = 'rgroup';
    g.innerHTML =
      `<div class="rrow">` +
      `<button class="rbig" data-mini="quote" title="Floating quote board for the current feed"><span>💹</span>Quote</button>` +
      `<button class="rbig" data-mini="dom" title="Float the DOM ladder"><span>📶</span>DOM</button>` +
      `<button class="rbig" data-mini="log" title="Float the signals &amp; trades log"><span>🧾</span>Signals</button>` +
      `<button class="rbig" data-mini="cascade" title="Arrange the open mini screens"><span>🗗</span>Cascade</button>` +
      `<button class="rbig" data-mini="minall" title="Minimise all mini screens"><span>▁</span>Min all</button>` +
      `<button class="rbig" data-mini="dockall" title="Attach every floating panel back (Ctrl+Shift+D)"><span>⇲</span>Dock all</button>` +
      `</div><div class="rcap">Mini screens · drag a tab out to detach, back to attach</div>`;
    view.append(g);
    const menu = document.createElement('div');
    menu.className = 'mini-menu';
    menu.hidden = true;
    document.body.append(menu);
    document.addEventListener('mousedown', (e) => {
      const t = e.target as HTMLElement;
      if (!menu.hidden && !menu.contains(t) && !t.closest('[data-mini="menu"]')) menu.hidden = true;
    });
    g.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-mini]');
      if (!b) return;
      const act = b.dataset.mini!;
      if (act === 'menu') {
        if (!menu.hidden) {
          menu.hidden = true;
          return;
        }
        menu.innerHTML = '<h5>Pop out / attach</h5>';
        for (const s of sources(app)) {
          const item = document.createElement('label');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = wins.has(s.key);
          cb.addEventListener('change', () => {
            const w = wins.get(s.key);
            if (cb.checked && !w) open(s);
            else if (!cb.checked && w) dock(w);
          });
          item.append(cb, ` ${s.title}`);
          menu.append(item);
        }
        const r = b.getBoundingClientRect();
        menu.hidden = false;
        menu.style.left = `${Math.min(r.left, window.innerWidth - menu.offsetWidth - 6)}px`;
        menu.style.top = `${r.bottom + 2}px`;
      } else if (act === 'cascade') {
        let i = 0;
        for (const w of wins.values()) {
          setState(w, 'normal');
          w.root.style.left = `${60 + i * 32}px`;
          w.root.style.top = `${120 + i * 32}px`;
          front(w);
          i++;
        }
        save();
      } else if (act === 'minall') for (const w of wins.values()) setState(w, 'min');
      else if (act === 'dockall') for (const w of [...wins.values()]) dock(w);
      else {
        const w = wins.get(act);
        if (w && w.state !== 'min') front(w);
        else {
          const s = byKey(act);
          if (s) open(s);
        }
      }
    });
  }

  window.addEventListener('resize', () => {
    for (const w of wins.values()) if (w.state === 'normal') clamp(w.root);
    layoutTray();
  });
  document.addEventListener('keydown', (e) => {
    // Ctrl+Shift+D docks every mini screen (quick layout reset).
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'd') for (const w of [...wins.values()]) dock(w);
  });

  // Restore the previous session's mini screens once late-mounted tabs exist.
  setTimeout(() => {
    for (const [k, s] of Object.entries(load())) {
      if (!s.open) continue;
      const src = byKey(k);
      if (src) open(src);
    }
    restoring = false;
    save();
  }, 600);
}

/**
 * Moves a mini screen's content into its own OS window (same-origin blank window, so the panel's live
 * code, canvases and listeners keep working). Drag that window to another monitor; closing it brings the
 * content back into the mini screen.
 */
function popOut(w: Win): void {
  if (w.external && !w.external.closed) {
    w.external.focus();
    return;
  }
  const r = w.root.getBoundingClientRect();
  const name = `tm-pop-${w.src.key.replace(/[^\w:-]/g, '-')}`.slice(0, 87);
  const child = window.open('', name, `popup=yes,width=${Math.round(Math.max(360, r.width))},height=${Math.round(Math.max(240, r.height))}`);
  if (!child) {
    w.root.querySelector('.mini-name')!.textContent = `${w.src.title} — pop-up blocked`;
    return;
  }
  const d = child.document;
  d.open();
  d.write('<!doctype html><html><head><meta charset="utf-8"><title></title></head><body></body></html>');
  d.close();
  d.title = `TradeMax — ${w.src.title}`;
  const base = d.createElement('base');
  base.href = location.href;
  d.head.append(base);
  // Same look: copy the theme attributes and every stylesheet (including ones modules injected).
  for (const a of Array.from(document.documentElement.attributes)) d.documentElement.setAttribute(a.name, a.value);
  for (const n of Array.from(document.querySelectorAll('style, link[rel="stylesheet"]'))) d.head.append(d.importNode(n, true));
  const st = d.createElement('style');
  st.textContent =
    'html,body{margin:0;height:100%;background:var(--bg);color:var(--text);overflow:hidden}' +
    'body.mini-external{display:flex;flex-direction:column}' +
    '.mini-external>.mini-body{flex:1;min-height:0;display:flex;flex-direction:column;overflow:auto}';
  d.head.append(st);
  d.body.className = 'mini-external';
  d.body.append(d.adoptNode(w.body));
  w.external = child;
  w.root.style.display = 'none';
  let poll = 0;
  const bringBack = () => {
    if (!w.external) return;
    window.clearInterval(poll);
    w.external = undefined;
    w.bringBack = undefined;
    w.root.querySelector('.mini-title')!.after(document.adoptNode(w.body));
    w.root.style.display = '';
    front(w);
    window.dispatchEvent(new Event('resize'));
  };
  w.bringBack = bringBack;
  child.addEventListener('pagehide', bringBack);
  poll = window.setInterval(() => {
    if (child.closed) bringBack();
  }, 700);
  // Rendering follows the new window's size.
  child.addEventListener('resize', () => window.dispatchEvent(new Event('resize')));
}

// Separate windows close with the main window (their content belongs to it).
window.addEventListener('beforeunload', () => {
  for (const w of wins.values()) w.external?.close();
});
