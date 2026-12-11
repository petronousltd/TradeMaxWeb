/**
 * Section windows — every section of a page (a Stats card, a ribbon group in a popped-out tab) behaves like a
 * mini window:
 *   ▁  minimise to its title bar (or double-click the title)       ⧉  float it: drag by the title, resize from the corner
 *   ⇲  dock it back into the page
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
.sw-float.sw-min{resize:none;overflow:hidden}`;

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
}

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
      c.innerHTML = '<button type="button" data-sw="min" title="Minimise / restore (or double-click the title)">▁</button><button type="button" data-sw="float" title="Float as a movable window / dock back">⧉</button>';
      title.append(c);
    }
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
