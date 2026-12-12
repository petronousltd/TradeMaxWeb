/**
 * Section windows — every section of a page (a Stats card, a ribbon group in a popped-out tab) behaves like a
 * mini window:
 *   ▁  minimise to its title bar (or double-click the title)       ⧉  float it: drag by the title, resize from the corner
 *   ⇲  dock it back into the page                                   ⧈  open it in its own window (move it to another monitor)
 * State (minimised / floating + position and size) is remembered per section title (localStorage).
 * Safe to call again after the page re-renders: it re-applies the saved state to the new nodes.
 *
 * Usage: enableSectionWindows(root, { section: '.stx-card', title: 'h4', key: 'stats' });
 */
const KEY = 'trademax.sectionWin.v1';

interface SecState {
  min?: boolean;
  float?: { x: number; y: number; w: number; h: number };
}
type Store = Record<string, SecState>;

const load = (): Store => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Store;
  } catch {
    return {};
  }
};
const save = (s: Store) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage full */
  }
};

const CSS_TEXT = `.sw-ctl{float:right;display:inline-flex;gap:2px;margin-left:8px}
.sw-ctl button{background:none;border:1px solid transparent;border-radius:4px;color:var(--muted);cursor:pointer;font-size:11px;line-height:1;padding:2px 5px}
.sw-ctl button:hover{border-color:var(--border);color:var(--text)}
.sw-min>:not(.sw-head){display:none!important}
.sw-min{min-height:0!important;height:auto!important}
.sw-float{position:fixed!important;z-index:9500;overflow:auto;resize:both;box-shadow:0 10px 30px rgba(0,0,0,.45);margin:0!important;max-width:none!important}
.sw-float>.sw-head{cursor:move;user-select:none}
.sw-float.sw-min{resize:none;overflow:hidden}
.sw-ph{border:1px dashed var(--border);border-radius:10px;padding:8px 12px;color:var(--muted);font-size:12px;display:flex;gap:8px;align-items:center}
.sw-ph button{background:none;border:1px solid var(--border);border-radius:4px;color:var(--text);cursor:pointer;padding:2px 8px}
.sw-popped{position:static!important;width:auto!important;height:auto!important;margin:0!important;resize:none!important;box-shadow:none!important}`;

function ensureStyle(doc: Document): void {
  if (doc.getElementById('sw-style')) return;
  const st = doc.createElement('style');
  st.id = 'sw-style';
  st.textContent = CSS_TEXT;
  doc.head.append(st);
}

interface Opts {
  /** Selector for the sections, relative to root. */
  section: string;
  /** Selector for a section's title element, relative to the section. */
  title: string;
  /** Namespace for the saved state. */
  key: string;
  /** Page-level handler for clicks / changes inside a section that is in its own window (events do not bubble across windows). */
  forward?: (e: Event) => void;
}

/** Sections open in their own window: id → the window and the latest options. */
const pops = new Map<string, { win: Window; o: Opts; host: HTMLElement }>();

const slug = (id: string) => id.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 50);

const idOf = (key: string, title: HTMLElement) =>
  `${key}|${(title.firstChild?.textContent ?? title.textContent ?? '').replace(/\s[—–-]\s.*$|\s*\(.*$/, '').replace(/\s+/g, ' ').trim().slice(0, 60)}`;

/** Gives each section mini-window controls and applies the saved state. */
export function enableSectionWindows(root: HTMLElement, o: Opts): void {
  const doc = root.ownerDocument;
  ensureStyle(doc);
  const store = load();
  for (const sec of Array.from(root.querySelectorAll<HTMLElement>(o.section))) {
    const title = sec.querySelector<HTMLElement>(o.title);
    if (!title) continue;
    const id = idOf(o.key, title);
    sec.dataset.swId = id;
    title.classList.add('sw-head');
    if (!title.querySelector(':scope > .sw-ctl')) {
      const c = doc.createElement('span');
      c.className = 'sw-ctl';
      c.innerHTML = '<button type="button" data-sw="min" title="Minimise / restore (or double-click the title)">▁</button><button type="button" data-sw="float" title="Float as a movable window / dock back">⧉</button><button type="button" data-sw="pop" title="Open in its own window (drag it to another monitor); close that window to bring it back">⧈</button>';
      title.append(c);
    }
    // A section that lives in its own window: the fresh render goes there, the page keeps a placeholder.
    const p = pops.get(id);
    if (p && !p.win.closed) {
      p.o = o;
      placeIn(p, sec, id);
      continue;
    }
    if (p) pops.delete(id);
    apply(sec, store[id]);
  }
  if (root.dataset.swOn) return;
  root.dataset.swOn = '1';

  const secOf = (t: EventTarget | null) => (t as HTMLElement | null)?.closest?.<HTMLElement>('[data-sw-id]') ?? undefined;
  root.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-sw]');
    const sec = secOf(b);
    if (!b || !sec) return;
    e.stopPropagation();
    if (b.dataset.sw === 'pop') return void popOut(sec, o);
    const s = load();
    const cur = (s[sec.dataset.swId!] ??= {});
    if (b.dataset.sw === 'min') cur.min = !cur.min;
    else if (cur.float) delete cur.float;
    else {
      const r = sec.getBoundingClientRect();
      cur.float = { x: Math.max(8, r.left + 24), y: Math.max(8, r.top + 24), w: Math.max(260, r.width), h: Math.max(120, r.height) };
      cur.min = false;
    }
    save(s);
    apply(sec, cur);
  });
  // "Bring back" on a placeholder.
  root.addEventListener('click', (e) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>('[data-sw-back]')?.dataset.swBack;
    if (id) pops.get(id)?.win.close();
  });
  root.addEventListener('dblclick', (e) => {
    const head = (e.target as HTMLElement).closest('.sw-head');
    const sec = secOf(head);
    if (!head || !sec || (e.target as HTMLElement).closest('button,input,select')) return;
    const s = load();
    const cur = (s[sec.dataset.swId!] ??= {});
    cur.min = !cur.min;
    save(s);
    apply(sec, cur);
  });
  // Drag a floating section by its title (pointer capture: works in a popped-out window too).
  root.addEventListener('pointerdown', (e) => {
    const head = (e.target as HTMLElement).closest<HTMLElement>('.sw-head');
    const sec = secOf(head);
    if (!head || !sec || !sec.classList.contains('sw-float') || (e.target as HTMLElement).closest('button,input,select,a')) return;
    e.preventDefault();
    e.stopPropagation();
    const r = sec.getBoundingClientRect();
    const dx = e.clientX - r.left;
    const dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    const vw = doc.defaultView!;
    const move = (ev: PointerEvent) => {
      sec.style.left = `${Math.min(vw.innerWidth - 60, Math.max(0, ev.clientX - dx))}px`;
      sec.style.top = `${Math.min(vw.innerHeight - 30, Math.max(0, ev.clientY - dy))}px`;
    };
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
      remember(sec);
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
  });
  // Native corner resize: remember the size when the pointer is released on a floating section.
  root.addEventListener('pointerup', (e) => {
    const sec = secOf(e.target);
    if (sec?.classList.contains('sw-float')) remember(sec);
  });
}

function remember(sec: HTMLElement): void {
  const s = load();
  const cur = s[sec.dataset.swId!];
  if (!cur?.float) return;
  const r = sec.getBoundingClientRect();
  cur.float = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: cur.min ? cur.float.h : Math.round(r.height) };
  save(s);
}

function apply(sec: HTMLElement, st: SecState | undefined): void {
  sec.classList.toggle('sw-min', !!st?.min);
  const f = st?.float;
  sec.classList.toggle('sw-float', !!f);
  const fl = sec.querySelector<HTMLElement>('[data-sw="float"]');
  if (fl) fl.textContent = f ? '⇲' : '⧉';
  if (f) {
    const vw = sec.ownerDocument.defaultView!;
    sec.style.left = `${Math.min(Math.max(0, f.x), vw.innerWidth - 80)}px`;
    sec.style.top = `${Math.min(Math.max(0, f.y), vw.innerHeight - 40)}px`;
    sec.style.width = `${f.w}px`;
    sec.style.height = st?.min ? '' : `${f.h}px`;
  } else {
    sec.style.left = sec.style.top = sec.style.width = sec.style.height = '';
  }
}

// ── Own window (another monitor) ──

function placeIn(p: { win: Window; host: HTMLElement }, sec: HTMLElement, id: string): void {
  const doc = sec.ownerDocument;
  const ph = doc.createElement('div');
  ph.className = 'sw-ph';
  ph.dataset.swPh = id;
  const name = id.split('|')[1] ?? 'This section';
  ph.innerHTML = `<span>⧈ <b></b> is open in its own window.</span><button type="button" data-sw-back="${id.replace(/"/g, '&quot;')}">Bring back</button>`;
  ph.querySelector('b')!.textContent = name;
  sec.replaceWith(ph);
  const node = p.win.document.adoptNode(sec);
  node.classList.remove('sw-float', 'sw-min');
  node.classList.add('sw-popped');
  node.style.left = node.style.top = node.style.width = node.style.height = '';
  const pop = node.querySelector<HTMLElement>('[data-sw="pop"]');
  if (pop) pop.title = 'Close this window and put the section back in the page';
  p.host.replaceChildren(node);
  p.win.document.title = `${name} — TradeMax`;
}

function popOut(sec: HTMLElement, o: Opts): void {
  const id = sec.dataset.swId!;
  const open = pops.get(id);
  if (open && !open.win.closed) return void open.win.close();
  const doc = sec.ownerDocument;
  const r = sec.getBoundingClientRect();
  // The 'tm-pop-' prefix is what the desktop app allows to open as a real window.
  const win = doc.defaultView!.open('', `tm-pop-sec-${slug(id)}`, `popup,width=${Math.round(Math.max(420, r.width + 40))},height=${Math.round(Math.min(900, Math.max(260, r.height + 60)))}`);
  if (!win) return;
  const wd = win.document;
  wd.open();
  wd.write('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
  wd.close();
  for (const n of Array.from(doc.querySelectorAll('link[rel="stylesheet"], style'))) wd.head.append(wd.importNode(n, true));
  wd.documentElement.className = doc.documentElement.className;
  const rootStyle = doc.documentElement.getAttribute('style');
  if (rootStyle) wd.documentElement.setAttribute('style', rootStyle);
  for (const a of Array.from(doc.documentElement.attributes)) if (a.name.startsWith('data-')) wd.documentElement.setAttribute(a.name, a.value);
  wd.body.className = doc.body.className;
  wd.body.style.cssText = 'margin:0;padding:10px;background:var(--bg);color:var(--text);font-size:12px;font-family:Inter,system-ui,sans-serif;overflow:auto';
  const host = wd.createElement('div');
  wd.body.append(host);
  const p = { win, o, host };
  pops.set(id, p);
  placeIn(p, sec, id);
  // Page handlers for the section's own buttons and inputs (events do not cross windows).
  const fwd = (e: Event) => {
    const b = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-sw]');
    if (b) {
      e.stopPropagation();
      if (b.dataset.sw === 'pop') win.close();
      else if (b.dataset.sw === 'min') host.firstElementChild?.classList.toggle('sw-min');
      return;
    }
    p.o.forward?.(e);
  };
  wd.addEventListener('click', fwd);
  wd.addEventListener('change', fwd);
  // Closed (button, OS close or the page going away): the section returns to the page.
  const back = () => {
    if (pops.get(id)?.win !== win) return;
    pops.delete(id);
    const node = host.firstElementChild as HTMLElement | null;
    const ph = doc.querySelector<HTMLElement>(`[data-sw-ph="${CSS.escape(id)}"]`);
    if (node && ph) {
      const n = doc.adoptNode(node);
      n.classList.remove('sw-popped');
      ph.replaceWith(n);
      apply(n, load()[id]);
    } else ph?.remove();
  };
  win.addEventListener('pagehide', back);
  const t = setInterval(() => {
    if (win.closed) {
      clearInterval(t);
      back();
    }
  }, 1000);
  doc.defaultView!.addEventListener('pagehide', () => win.close(), { once: true });
}
