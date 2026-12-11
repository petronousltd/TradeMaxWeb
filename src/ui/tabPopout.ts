/**
 * Tab pop-out — any ribbon tab moves into its own OS window, to put it on another screen.
 *   - ⧉ at the end of the tab row pops out the active tab; right-click any tab → "Open in its own window".
 *   - The tab's ribbon pane (and its full-page view, for Stats / News / Report / TradMax / IDE) is MOVED into a
 *     same-origin window, never cloned, so every control, timer and listener keeps working on live data.
 *   - Closing that window (or ⇲ Bring back) puts everything back where it came from.
 * In the window, sections (ribbon groups, Stats cards) get mini-window controls: see sectionWindows.ts.
 *
 * Usage (main.ts, after the tab modules have mounted): mountTabPopout();
 */
import { enableSectionWindows } from './sectionWindows';

/** Tabs with a full-page view: the view's id and the pane button that opens (renders) it. */
const VIEWS: Record<string, { view: string; open: string }> = {
  stats: { view: 'stView', open: 'stOpenBtn' },
  news: { view: 'nwView', open: 'nwDashBtn' },
  report: { view: 'rpView', open: 'rpOpen' },
  tradmax: { view: 'tmView', open: 'tmLabBtn' },
  ide: { view: 'ideView', open: 'ideOpenBtn' },
};

interface Popped {
  child: Window;
  pane: HTMLElement;
  holder: HTMLElement;
  view?: HTMLElement;
  viewParent?: Node;
  poll: number;
  back: () => void;
}
const popped = new Map<string, Popped>();

const tabTitle = (name: string) => document.querySelector<HTMLElement>(`.rtab[data-rtab="${CSS.escape(name)}"]`)?.textContent?.trim() || name;

function prepareChild(child: Window, title: string): Document {
  const d = child.document;
  d.open();
  d.write('<!doctype html><html><head><meta charset="utf-8"><title></title></head><body></body></html>');
  d.close();
  d.title = `TradeMax — ${title}`;
  const base = d.createElement('base');
  base.href = location.href;
  d.head.append(base);
  for (const a of Array.from(document.documentElement.attributes)) d.documentElement.setAttribute(a.name, a.value);
  for (const n of Array.from(document.querySelectorAll('style, link[rel="stylesheet"]'))) d.head.append(d.importNode(n, true));
  const st = d.createElement('style');
  st.textContent = `html,body{margin:0;height:100%;background:var(--bg);color:var(--text);overflow:hidden}
body.tp-win{display:flex;flex-direction:column}
.tp-bar{display:flex;align-items:center;gap:8px;padding:4px 10px;border-bottom:1px solid var(--border);background:var(--panel);font-size:12px}
.tp-bar b{flex:1}.tp-bar button{font-size:11px;cursor:pointer}
body.tp-win>.rpane{display:flex!important;flex-wrap:wrap;overflow:auto!important;max-height:45vh;flex:0 0 auto;border-bottom:1px solid var(--border)}
body.tp-win.tp-paneonly>.rpane{max-height:none;flex:1;align-content:flex-start}
body.tp-win>.tp-view{position:relative!important;inset:auto!important;top:auto!important;left:auto!important;right:auto!important;bottom:auto!important;flex:1;min-height:0;width:auto!important;height:auto!important;z-index:auto!important}`;
  d.head.append(st);
  d.body.className = 'tp-win';
  return d;
}

export function popOutTab(name: string): void {
  const have = popped.get(name);
  if (have && !have.child.closed) {
    have.child.focus();
    return;
  }
  const pane = document.querySelector<HTMLElement>(`.rpane[data-rpane="${CSS.escape(name)}"]:not([data-popped])`);
  if (!pane) return;
  const v = VIEWS[name];
  const view = v ? (document.getElementById(v.view) ?? undefined) : undefined;
  const title = tabTitle(name);
  const w = view ? 1280 : 1000;
  const h = view ? 860 : 460;
  const child = window.open('', `tm-pop-tab-${name.replace(/[^\w:-]/g, '-')}`.slice(0, 87), `popup=yes,width=${w},height=${h}`);
  if (!child) {
    alert('The window could not open: allow pop-ups for TradeMax.');
    return;
  }
  const d = prepareChild(child, title);

  // Placeholder in the ribbon, so the tab still shows where its content went.
  const holder = document.createElement('section');
  holder.className = 'rpane';
  holder.dataset.rpane = name;
  holder.dataset.popped = '1';
  holder.hidden = pane.hidden;
  holder.innerHTML = `<div class="rgroup"><div class="rrow" style="align-items:center;gap:8px;padding:8px 4px"><span>⧉ <b></b> is open in its own window.</span><button type="button" data-tp="focus">Show it</button><button type="button" data-tp="back">⇲ Bring back</button></div><div class="rcap">Popped out</div></div>`;
  holder.querySelector('b')!.textContent = title;
  pane.replaceWith(holder);

  const bar = d.createElement('div');
  bar.className = 'tp-bar';
  bar.innerHTML = `<b></b><span style="color:var(--muted)">Drag this window to any screen · sections: ▁ minimise · ⧉ float · double-click a title</span><button type="button">⇲ Bring back into the main window</button>`;
  bar.querySelector('b')!.textContent = `⧉ ${title}`;
  d.body.append(bar);
  d.body.append(d.adoptNode(pane));
  pane.hidden = false;
  let viewParent: Node | undefined;
  if (view) {
    viewParent = view.parentNode ?? document.body;
    d.body.append(d.adoptNode(view));
    view.classList.add('tp-view');
    const wasHidden = view.hidden;
    view.hidden = false;
    // Render it: the pane's open button builds the page (it lives in this window now, click() still works).
    if (wasHidden) pane.querySelector<HTMLElement>(`#${CSS.escape(v!.open)}`)?.click();
    view.hidden = false;
  } else d.body.classList.add('tp-paneonly');
  enableSectionWindows(pane, { section: ':scope > .rgroup', title: ':scope > .rcap', key: `tab.${name}` });

  const back = () => {
    const p = popped.get(name);
    if (!p) return;
    popped.delete(name);
    window.clearInterval(p.poll);
    const pn = document.adoptNode(p.pane);
    pn.hidden = holder.hidden;
    holder.replaceWith(pn);
    if (p.view) {
      p.view.classList.remove('tp-view');
      p.view.hidden = true;
      (p.viewParent ?? document.body).appendChild(document.adoptNode(p.view));
    }
    if (!p.child.closed) p.child.close();
    window.dispatchEvent(new Event('resize'));
  };
  bar.querySelector('button')!.addEventListener('click', back);
  holder.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-tp]')?.dataset.tp;
    if (a === 'back') back();
    else if (a === 'focus') child.focus();
  });
  child.addEventListener('pagehide', back);
  child.addEventListener('resize', () => window.dispatchEvent(new Event('resize')));
  const poll = window.setInterval(() => {
    if (child.closed) back();
  }, 700);
  popped.set(name, { child, pane, holder, view, viewParent, poll, back });
}

export function mountTabPopout(): void {
  const tabs = document.querySelectorAll<HTMLElement>('.rtab');
  const row = tabs[0]?.parentElement;
  if (!row || row.querySelector('#tpPopBtn')) return;
  const btn = document.createElement('button');
  btn.id = 'tpPopBtn';
  btn.type = 'button';
  btn.textContent = '⧉';
  btn.title = 'Open the active tab in its own window (drag it to another screen). Right-click any tab to pick one.';
  btn.style.cssText = 'background:none;border:0;color:var(--muted);cursor:pointer;padding:0 10px;font-size:14px';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const active = document.querySelector<HTMLElement>('.rtab.active')?.dataset.rtab;
    if (active) popOutTab(active);
  });
  row.append(btn);

  let menu: HTMLElement | undefined;
  const closeMenu = () => {
    menu?.remove();
    menu = undefined;
  };
  row.addEventListener('contextmenu', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('.rtab[data-rtab]');
    if (!t) return;
    e.preventDefault();
    closeMenu();
    const name = t.dataset.rtab!;
    const isOut = popped.has(name);
    const m = document.createElement('div');
    m.style.cssText = `position:fixed;left:${e.clientX}px;top:${e.clientY}px;z-index:10050;background:var(--panel);border:1px solid var(--border);border-radius:6px;padding:4px;box-shadow:0 6px 20px rgba(0,0,0,.4);font-size:12px`;
    const b = document.createElement('button');
    b.type = 'button';
    b.style.cssText = 'display:block;width:100%;text-align:left;padding:5px 10px;background:none;border:0;color:var(--text);cursor:pointer';
    b.textContent = isOut ? '⇲ Bring back into the main window' : '⧉ Open in its own window';
    b.addEventListener('click', () => {
      closeMenu();
      if (isOut) popped.get(name)?.back();
      else popOutTab(name);
    });
    m.append(b);
    document.body.append(m);
    menu = m;
  });
  addEventListener('pointerdown', (e) => {
    if (menu && !menu.contains(e.target as Node)) closeMenu();
  });
  addEventListener('beforeunload', () => {
    for (const p of popped.values()) p.child.close();
  });
}
