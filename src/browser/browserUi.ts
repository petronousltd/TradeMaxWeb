/**
 * TradeMax Browser toolbar (browser.html, loaded in the toolbar view by electron/browser.cjs): tab strip, address bar
 * with suggestions, navigation, bookmarks (bar + panel), history, downloads, find in page, zoom, the ⋮ menu, and
 * Pop out / Dock. Everything that comes from websites (titles, URLs, icons) is escaped or validated.
 */
import './browser.css';

interface Tab {
  id: number;
  title: string;
  url: string;
  favicon: string;
  loading: boolean;
  audible: boolean;
  muted: boolean;
  error: string;
}
interface Bookmark {
  url: string;
  title: string;
  ts: number;
}
interface State {
  inst: number;
  docked: boolean;
  incognito: boolean;
  active: number;
  tabs: Tab[];
  canBack: boolean;
  canForward: boolean;
  zoom: number;
  secure: boolean;
  bookmarked: boolean;
  bookmarks: Bookmark[];
  canReopen: boolean;
}
interface Download {
  id: number;
  name: string;
  url: string;
  received: number;
  total: number;
  state: string;
  ts: number;
}
type Api = { call: (name: string, args?: object) => Promise<unknown>; on: (name: string, cb: (p: unknown) => void) => () => void };

const api = (window as unknown as { tmBrowser?: Api }).tmBrowser;
const bar = document.getElementById('bar')!;
const layer = document.getElementById('layer')!;
const qs = new URLSearchParams(location.search);
if (qs.get('incognito') === '1') document.body.classList.add('incognito');

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** Only http(s) / data:image icons are shown. */
const safeIcon = (u: string) => (/^(https?:\/\/|data:image\/(png|x-icon|vnd\.microsoft\.icon|gif|jpeg|webp|svg\+xml);base64,)/i.test(u) ? u : '');
const iconFor = (url: string) => {
  try {
    const h = new URL(url).hostname;
    return h ? `https://www.google.com/s2/favicons?sz=32&domain=${encodeURIComponent(h)}` : '';
  } catch {
    return '';
  }
};
const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

let st: State = { inst: 0, docked: false, incognito: false, active: 0, tabs: [], canBack: false, canForward: false, zoom: 100, secure: false, bookmarked: false, bookmarks: [], canReopen: false };
let downloads: Download[] = [];
let showBm = (() => {
  try {
    return localStorage.getItem('tmb.bookmarkBar') !== '0';
  } catch {
    return true;
  }
})();
const find = { open: false, text: '', active: 0, matches: 0 };
let omniTyped: string | undefined; // what the user is typing (kept across state updates)
let layerKind: '' | 'menu' | 'history' | 'downloads' | 'bookmarks' | 'sugg' | 'tabmenu' = '';
let suggSel = -1;
let suggItems: Array<{ url: string; title: string; kind?: string }> = [];
let tabMenuId = 0;

const call = (name: string, args?: object) => (api ? api.call(name, args).catch(() => undefined) : Promise.resolve(undefined));
const activeTab = () => st.tabs.find((t) => t.id === st.active);

// ── Rendering ──
function render() {
  const focusId = (document.activeElement as HTMLElement | null)?.id;
  const omniEl = document.getElementById('omni') as HTMLInputElement | null;
  const sel = omniEl && focusId === 'omni' ? [omniEl.selectionStart, omniEl.selectionEnd] : undefined;
  const t = activeTab();
  const tabsHtml = st.tabs
    .map((x) => {
      const icon = safeIcon(x.favicon) || (x.url ? iconFor(x.url) : '');
      const lead = x.loading ? '<span class="spin"></span>' : icon ? `<img class="fav" src="${esc(icon)}" alt="" draggable="false">` : '<span class="fav" style="background:rgba(255,255,255,.12)"></span>';
      return `<div class="tab ${x.id === st.active ? 'on' : ''}" data-tab="${x.id}" draggable="true" title="${esc(x.title)}${x.url ? `\n${esc(x.url)}` : ''}">${lead}<span class="title">${esc(x.title || x.url || 'New Tab')}</span>${x.audible || x.muted ? `<button class="snd" data-mute="${x.id}" title="${x.muted ? 'Unmute' : 'Mute'} tab">${x.muted ? '🔇' : '🔊'}</button>` : ''}<button class="x" data-close="${x.id}" title="Close tab (Ctrl+W)">×</button></div>`;
    })
    .join('');
  const running = downloads.filter((d) => d.state === 'progressing').length;
  bar.innerHTML = `
<div class="strip">
  ${st.incognito ? '<span class="incog" title="Incognito: no history; cookies are deleted when this window closes">🕶 Incognito</span>' : ''}
  <div class="tabs" id="tabs">${tabsHtml}</div>
  <button class="newtab" data-a="newtab" title="New tab (Ctrl+T)">+</button>
  <div class="winbtns">
    ${st.docked ? '<button data-a="detach" title="Open the browser in its own window">⧉ Pop out</button>' : st.incognito ? '' : '<button data-a="dock" title="Put the browser back inside TradeMax">⇲ Dock in TradeMax</button>'}
    <button class="close" data-a="close" title="Close the browser">✕</button>
  </div>
</div>
<div class="tools">
  <button class="ib" data-a="back" title="Back (Alt+←)" ${st.canBack ? '' : 'disabled'}>←</button>
  <button class="ib" data-a="forward" title="Forward (Alt+→)" ${st.canForward ? '' : 'disabled'}>→</button>
  ${t?.loading ? '<button class="ib" data-a="stop" title="Stop (Esc)">✕</button>' : '<button class="ib" data-a="reload" title="Reload (F5) · Shift+click: hard reload">⟳</button>'}
  <button class="ib" data-a="home" title="Home (Alt+Home)">⌂</button>
  <div class="omni">
    <span class="lock ${st.secure ? 'sec' : ''}" title="${st.secure ? 'Connection is secure (HTTPS)' : t?.url ? 'Not secure' : ''}">${st.secure ? '🔒' : t?.url ? 'ⓘ' : '🔍'}</span>
    <input id="omni" spellcheck="false" autocomplete="off" placeholder="Search Google or type a URL" aria-label="Address and search bar">
    ${st.zoom !== 100 ? `<button class="zoom" data-a="zoomreset" title="Reset zoom (Ctrl+0)">${st.zoom}%</button>` : ''}
    ${t?.url ? `<button class="star ${st.bookmarked ? 'on' : ''}" data-a="star" title="${st.bookmarked ? 'Remove bookmark' : 'Bookmark this tab (Ctrl+D)'}">${st.bookmarked ? '★' : '☆'}</button>` : ''}
  </div>
  <button class="ib" data-a="downloads" title="Downloads (Ctrl+J)">⬇${running ? `<span class="badge">${running}</span>` : ''}</button>
  <button class="ib" data-a="bookmarks" title="Bookmarks (Ctrl+Shift+O)">☆</button>
  <button class="ib" data-a="menu" title="Customise and control">⋮</button>
</div>
${
  showBm
    ? `<div class="bmbar">${
        st.bookmarks.length
          ? st.bookmarks
              .slice(0, 30)
              .map((b) => `<button data-open="${esc(b.url)}" title="${esc(b.title)}\n${esc(b.url)}"><img src="${esc(iconFor(b.url))}" alt="">  <span>${esc(b.title || host(b.url))}</span></button>`)
              .join('')
          : '<span class="empty">For quick access, bookmark pages with ☆ (Ctrl+D) — they appear here.</span>'
      }</div>`
    : ''
}
${
  find.open
    ? `<div class="find"><input id="findIn" placeholder="Find in page" value="${esc(find.text)}" aria-label="Find in page"><span class="cnt">${find.text ? `${find.active}/${find.matches}` : ''}</span><button class="ib" data-a="findprev" title="Previous (Shift+Enter)">↑</button><button class="ib" data-a="findnext" title="Next (Enter)">↓</button><button class="ib" data-a="findclose" title="Close (Esc)">✕</button></div>`
    : ''
}`;
  const omni = document.getElementById('omni') as HTMLInputElement;
  omni.value = omniTyped ?? t?.url ?? '';
  if (focusId === 'omni') {
    omni.focus();
    if (sel && sel[0] !== null) omni.setSelectionRange(sel[0], sel[1]);
  } else if (focusId === 'findIn') {
    const f = document.getElementById('findIn') as HTMLInputElement | null;
    f?.focus();
    f?.setSelectionRange(f.value.length, f.value.length);
  }
  reportHeight();
}
let lastH = 0;
function reportHeight() {
  const h = Math.ceil(bar.getBoundingClientRect().height);
  if (h && h !== lastH) {
    lastH = h;
    void call('ui-height', { h });
  }
}

// ── Overlay layer (menus / panels); the toolbar view covers the page while it is open ──
function openLayer(kind: typeof layerKind, html: string) {
  layerKind = kind;
  layer.innerHTML = html;
  layer.classList.add('on');
  void call('expand', { on: true });
}
function closeLayer() {
  if (!layerKind) return;
  layerKind = '';
  layer.classList.remove('on');
  layer.innerHTML = '';
  suggItems = [];
  suggSel = -1;
  void call('expand', { on: false });
}
const top = () => Math.ceil(bar.getBoundingClientRect().height) + 4;

function menu() {
  const z = st.zoom;
  openLayer(
    'menu',
    `<div class="pop menu" style="top:${top()}px">
<button class="it" data-m="newtab">New tab<kbd>Ctrl+T</kbd></button>
<button class="it" data-m="newwin">New window<kbd>Ctrl+N</kbd></button>
<button class="it" data-m="incognito">New incognito window<kbd>Ctrl+Shift+N</kbd></button>
<hr>
<button class="it" data-m="history">History<kbd>Ctrl+H</kbd></button>
<button class="it" data-m="downloads">Downloads<kbd>Ctrl+J</kbd></button>
<button class="it" data-m="bookmarks">Bookmarks<kbd>Ctrl+Shift+O</kbd></button>
<button class="it" data-m="bmbar">${showBm ? '✓ ' : ''}Show bookmarks bar<kbd>Ctrl+Shift+B</kbd></button>
<hr>
<div class="zoomrow"><span>Zoom</span><button data-m="zoomout" title="Zoom out (Ctrl+−)">−</button><b>${z}%</b><button data-m="zoomin" title="Zoom in (Ctrl+=)">+</button><button data-m="zoomreset" title="Reset (Ctrl+0)">⟲</button></div>
<hr>
<button class="it" data-m="find">Find…<kbd>Ctrl+F</kbd></button>
<button class="it" data-m="print">Print…<kbd>Ctrl+P</kbd></button>
${st.canReopen ? '<button class="it" data-m="reopen">Reopen closed tab<kbd>Ctrl+Shift+T</kbd></button>' : ''}
<button class="it" data-m="external">Open this page in your default browser</button>
<button class="it" data-m="clear">Clear browsing data…</button>
<button class="it" data-m="devtools">Developer tools<kbd>F12</kbd></button>
<hr>
${st.docked ? '<button class="it" data-m="detach">⧉ Pop out into its own window</button>' : st.incognito ? '' : '<button class="it" data-m="dock">⇲ Dock inside TradeMax</button>'}
<button class="it" data-m="close">Close browser</button>
</div>`,
  );
}

async function historyPanel(q = '') {
  const list = ((await call('history', { q })) as Array<{ url: string; title: string; ts: number }>) ?? [];
  const html = `<div class="pop panel" style="top:${top()}px"><header>History <input id="histQ" placeholder="Search history" value="${esc(q)}"><button class="row act" data-h="clear" title="Delete all history">Clear</button></header><div class="list">${
    list.length
      ? list
          .map(
            (x) =>
              `<div class="row" data-open="${esc(x.url)}"><img src="${esc(iconFor(x.url))}" alt=""><div class="txt"><div class="t1">${esc(x.title || x.url)}</div><div class="t2">${esc(new Date(x.ts).toLocaleString())} · ${esc(host(x.url))}</div></div></div>`,
          )
          .join('')
      : `<div class="muted">${q ? 'No matches.' : st.incognito ? 'Incognito windows keep no history.' : 'No history yet.'}</div>`
  }</div></div>`;
  if (layerKind === 'history') {
    const listEl = layer.querySelector('.list');
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    if (listEl) listEl.innerHTML = tmp.querySelector('.list')!.innerHTML;
  } else {
    openLayer('history', html);
    (document.getElementById('histQ') as HTMLInputElement | null)?.focus();
  }
}
const fmtBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`);
function downloadsPanel() {
  const html = `<div class="pop panel" style="top:${top()}px"><header>Downloads</header><div class="list">${
    downloads.length
      ? downloads
          .map((d) => {
            const pct = d.total > 0 ? Math.min(100, (d.received / d.total) * 100) : 0;
            const status = d.state === 'completed' ? fmtBytes(d.received) : d.state === 'progressing' ? `${fmtBytes(d.received)}${d.total ? ` of ${fmtBytes(d.total)}` : ''}` : d.state;
            const acts =
              d.state === 'completed'
                ? `<button class="act" data-d="open" data-id="${d.id}">Open</button><button class="act" data-d="show" data-id="${d.id}">Show in folder</button>`
                : d.state === 'progressing' || d.state === 'paused'
                  ? `<button class="act" data-d="${d.state === 'paused' ? 'resume' : 'pause'}" data-id="${d.id}">${d.state === 'paused' ? 'Resume' : 'Pause'}</button><button class="act" data-d="cancel" data-id="${d.id}">Cancel</button>`
                  : '';
            return `<div class="row" style="cursor:default"><span class="dot"></span><div class="txt"><div class="t1">${esc(d.name)}</div><div class="t2">${esc(status)} · ${esc(host(d.url))}</div>${d.state === 'progressing' || d.state === 'paused' ? `<div class="prog"><i style="width:${pct.toFixed(1)}%"></i></div>` : ''}</div>${acts}</div>`;
          })
          .join('')
      : '<div class="muted">Files you download appear here. They are saved to your Downloads folder.</div>'
  }</div></div>`;
  if (layerKind === 'downloads') layer.innerHTML = html;
  else openLayer('downloads', html);
}
function bookmarksPanel() {
  openLayer(
    'bookmarks',
    `<div class="pop panel" style="top:${top()}px"><header>Bookmarks</header><div class="list">${
      st.bookmarks.length
        ? st.bookmarks
            .map((b) => `<div class="row" data-open="${esc(b.url)}"><img src="${esc(iconFor(b.url))}" alt=""><div class="txt"><div class="t1">${esc(b.title || b.url)}</div><div class="t2">${esc(b.url)}</div></div><button class="act" data-bmdel="${esc(b.url)}" title="Remove bookmark">✕</button></div>`)
            .join('')
        : '<div class="muted">No bookmarks yet — click ☆ in the address bar (Ctrl+D).</div>'
    }</div></div>`,
  );
}
function tabMenu(id: number, x: number) {
  tabMenuId = id;
  const t = st.tabs.find((v) => v.id === id);
  openLayer(
    'tabmenu',
    `<div class="pop menu tabmenu" style="top:40px;left:${Math.min(x, window.innerWidth - 230)}px;right:auto">
<button class="it" data-tm="reload">Reload</button><button class="it" data-tm="duplicate">Duplicate</button>
<button class="it" data-tm="mute">${t?.muted ? 'Unmute site' : 'Mute site'}</button><hr>
<button class="it" data-tm="close">Close</button><button class="it" data-tm="others">Close other tabs</button><button class="it" data-tm="right">Close tabs to the right</button></div>`,
  );
}

// ── Omnibox suggestions ──
let suggTimer = 0;
function suggest(q: string) {
  clearTimeout(suggTimer);
  if (!q.trim()) return closeLayer();
  suggTimer = window.setTimeout(async () => {
    const hits = ((await call('suggest', { q })) as Array<{ url: string; title: string }>) ?? [];
    const looksUrl = /^(https?:\/\/|[^\s]+\.[a-z]{2,}(\/|$))/i.test(q.trim());
    suggItems = [{ url: q.trim(), title: looksUrl ? `Go to ${q.trim()}` : `Search Google for “${q.trim()}”`, kind: looksUrl ? 'go' : 'search' }, ...hits.map((h) => ({ ...h, kind: 'hit' }))];
    suggSel = -1;
    const omni = (document.getElementById('omni') as HTMLElement).getBoundingClientRect();
    const html = `<div class="pop sugg" style="top:${top()}px;left:${Math.max(8, omni.left - 8)}px;width:${Math.max(300, omni.width + 16)}px;right:auto">${suggItems
      .map(
        (s, i) =>
          `<div class="row" data-sugg="${i}">${s.kind === 'hit' ? `<img src="${esc(iconFor(s.url))}" alt="">` : `<span class="dot" style="background:none;text-align:center">${s.kind === 'go' ? '🌐' : '🔍'}</span>`}<div class="txt"><div class="t1">${esc(s.title)}</div>${s.kind === 'hit' ? `<div class="t2">${esc(s.url)}</div>` : ''}</div></div>`,
      )
      .join('')}</div>`;
    if (layerKind === 'sugg' || !layerKind) {
      layer.innerHTML = html;
      if (!layerKind) {
        layerKind = 'sugg';
        layer.classList.add('on');
        void call('expand', { on: true });
      }
    }
  }, 60);
}
function paintSugg() {
  layer.querySelectorAll('.row[data-sugg]').forEach((r, i) => r.classList.toggle('sel', i === suggSel));
}
function go(text: string, newTab = false) {
  omniTyped = undefined;
  closeLayer();
  if (newTab) void call('new-tab', { url: text });
  else void call('navigate', { text });
}

// ── Events ──
bar.addEventListener('click', (ev) => {
  const el = ev.target as HTMLElement;
  const b = el.closest<HTMLElement>('[data-a],[data-close],[data-mute],[data-open],[data-tab]');
  if (!b) return;
  if (b.dataset.close) {
    ev.stopPropagation();
    return void call('close-tab', { id: Number(b.dataset.close) });
  }
  if (b.dataset.mute) {
    ev.stopPropagation();
    return void call('mute', { id: Number(b.dataset.mute) });
  }
  if (b.dataset.open) return go(b.dataset.open, ev.ctrlKey || ev.button === 1);
  if (b.dataset.tab) return void call('activate', { id: Number(b.dataset.tab) });
  switch (b.dataset.a) {
    case 'newtab':
      return void call('new-tab', {});
    case 'back':
      return void call('back');
    case 'forward':
      return void call('forward');
    case 'reload':
      return void call('reload', { hard: ev.shiftKey });
    case 'stop':
      return void call('stop');
    case 'home':
      return void call('home');
    case 'star':
      return void call('bookmark-toggle');
    case 'zoomreset':
      return void call('zoom', { delta: 0 });
    case 'menu':
      return layerKind === 'menu' ? closeLayer() : menu();
    case 'downloads':
      return layerKind === 'downloads' ? closeLayer() : downloadsPanel();
    case 'bookmarks':
      return layerKind === 'bookmarks' ? closeLayer() : bookmarksPanel();
    case 'detach':
      return void call('detach');
    case 'dock':
      return void call('dock');
    case 'close':
      return void call('close');
    case 'findnext':
      return void call('find', { text: find.text, forward: true, next: true });
    case 'findprev':
      return void call('find', { text: find.text, forward: false, next: true });
    case 'findclose':
      return closeFind();
  }
});
// Middle-click closes a tab; right-click opens the tab menu; double-click on the empty strip opens a tab.
bar.addEventListener('auxclick', (ev) => {
  const t = (ev.target as HTMLElement).closest<HTMLElement>('[data-tab]');
  if (ev.button === 1 && t) void call('close-tab', { id: Number(t.dataset.tab) });
  const o = (ev.target as HTMLElement).closest<HTMLElement>('[data-open]');
  if (ev.button === 1 && o) go(o.dataset.open!, true);
});
bar.addEventListener('contextmenu', (ev) => {
  const t = (ev.target as HTMLElement).closest<HTMLElement>('[data-tab]');
  if (!t) return;
  ev.preventDefault();
  tabMenu(Number(t.dataset.tab), ev.clientX);
});
bar.addEventListener('dblclick', (ev) => {
  if ((ev.target as HTMLElement).id === 'tabs') void call('new-tab', {});
});
// Drag to reorder tabs.
let dragId = 0;
bar.addEventListener('dragstart', (ev) => {
  const t = (ev.target as HTMLElement).closest<HTMLElement>('[data-tab]');
  if (!t) return;
  dragId = Number(t.dataset.tab);
  t.classList.add('drag');
  ev.dataTransfer?.setData('text/plain', String(dragId));
});
bar.addEventListener('dragover', (ev) => {
  if (dragId) ev.preventDefault();
});
bar.addEventListener('drop', (ev) => {
  const t = (ev.target as HTMLElement).closest<HTMLElement>('[data-tab]');
  if (!dragId || !t) return;
  ev.preventDefault();
  const idx = st.tabs.findIndex((x) => x.id === Number(t.dataset.tab));
  void call('move-tab', { id: dragId, index: idx });
  dragId = 0;
});
bar.addEventListener('dragend', () => {
  dragId = 0;
  bar.querySelectorAll('.drag').forEach((e) => e.classList.remove('drag'));
});
bar.addEventListener('input', (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.id === 'omni') {
    omniTyped = el.value;
    suggest(el.value);
  } else if (el.id === 'findIn') {
    find.text = el.value;
    void call('find', { text: find.text, forward: true, next: false });
    if (!find.text) {
      find.active = find.matches = 0;
      updFindCount();
    }
  }
});
bar.addEventListener('focusin', (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.id === 'omni') setTimeout(() => el.select(), 0);
});
bar.addEventListener('focusout', (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.id === 'omni' && layerKind !== 'sugg') {
    omniTyped = undefined;
    el.value = activeTab()?.url ?? '';
  }
});
bar.addEventListener('keydown', (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.id === 'omni') {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const pick = suggSel >= 0 ? suggItems[suggSel] : undefined;
      go(pick && pick.kind === 'hit' ? pick.url : el.value, ev.altKey);
      el.blur();
    } else if (ev.key === 'Escape') {
      omniTyped = undefined;
      el.value = activeTab()?.url ?? '';
      closeLayer();
      el.select();
    } else if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && suggItems.length) {
      ev.preventDefault();
      suggSel = (suggSel + (ev.key === 'ArrowDown' ? 1 : -1) + suggItems.length) % suggItems.length;
      paintSugg();
      const s = suggItems[suggSel];
      if (s.kind === 'hit') el.value = s.url;
    }
  } else if (el.id === 'findIn') {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void call('find', { text: find.text, forward: !ev.shiftKey, next: true });
    } else if (ev.key === 'Escape') closeFind();
  }
});
function openFind() {
  find.open = true;
  render();
  const f = document.getElementById('findIn') as HTMLInputElement | null;
  f?.focus();
  f?.select();
}
function closeFind() {
  find.open = false;
  find.text = '';
  find.active = find.matches = 0;
  void call('find-stop');
  render();
}
function updFindCount() {
  const c = bar.querySelector('.find .cnt');
  if (c) c.textContent = find.text ? `${find.active}/${find.matches}` : '';
}

layer.addEventListener('mousedown', (ev) => {
  if (ev.target === layer) {
    ev.preventDefault();
    closeLayer();
  }
});
layer.addEventListener('click', (ev) => {
  const el = ev.target as HTMLElement;
  const m = el.closest<HTMLElement>('[data-m]')?.dataset.m;
  if (m) {
    const keep = m === 'zoomin' || m === 'zoomout' || m === 'zoomreset';
    if (!keep) closeLayer();
    switch (m) {
      case 'newtab':
        return void call('new-tab', {});
      case 'newwin':
        return void call('new-window', {});
      case 'incognito':
        return void call('new-window', { incognito: true });
      case 'history':
        return void historyPanel();
      case 'downloads':
        return downloadsPanel();
      case 'bookmarks':
        return bookmarksPanel();
      case 'bmbar':
        showBm = !showBm;
        try {
          localStorage.setItem('tmb.bookmarkBar', showBm ? '1' : '0');
        } catch {
          /* ignore */
        }
        return render();
      case 'zoomin':
        return void call('zoom', { delta: 0.1 });
      case 'zoomout':
        return void call('zoom', { delta: -0.1 });
      case 'zoomreset':
        return void call('zoom', { delta: 0 });
      case 'find':
        return openFind();
      case 'print':
        return void call('print');
      case 'reopen':
        return void call('reopen');
      case 'external':
        return void call('open-external');
      case 'clear':
        if (confirm('Clear browsing data?\n\nDeletes history, cookies, site data and the cache for this browser. Bookmarks are kept. You will be signed out of websites.')) void call('clear-data');
        return;
      case 'devtools':
        return void call('devtools');
      case 'detach':
        return void call('detach');
      case 'dock':
        return void call('dock');
      case 'close':
        return void call('close');
    }
    return;
  }
  const tm = el.closest<HTMLElement>('[data-tm]')?.dataset.tm;
  if (tm) {
    closeLayer();
    const id = tabMenuId;
    if (tm === 'reload') void call('reload', { id });
    else if (tm === 'duplicate') void call('duplicate', { id });
    else if (tm === 'mute') void call('mute', { id });
    else if (tm === 'close') void call('close-tab', { id });
    else if (tm === 'others') {
      for (const t of st.tabs) if (t.id !== id) void call('close-tab', { id: t.id });
    } else if (tm === 'right') {
      const i = st.tabs.findIndex((t) => t.id === id);
      for (const t of st.tabs.slice(i + 1)) void call('close-tab', { id: t.id });
    }
    return;
  }
  const s = el.closest<HTMLElement>('[data-sugg]')?.dataset.sugg;
  if (s !== undefined) {
    const item = suggItems[Number(s)];
    if (item) go(item.kind === 'hit' ? item.url : item.url, ev.ctrlKey);
    return;
  }
  const del = el.closest<HTMLElement>('[data-bmdel]')?.dataset.bmdel;
  if (del) {
    ev.stopPropagation();
    void call('bookmark-remove', { url: del }).then(() => setTimeout(bookmarksPanel, 50));
    return;
  }
  const d = el.closest<HTMLElement>('[data-d]');
  if (d) return void call('download-action', { id: Number(d.dataset.id), action: d.dataset.d });
  if (el.closest('[data-h="clear"]')) {
    if (confirm('Delete all browsing history?')) void call('history-clear').then(() => historyPanel());
    return;
  }
  const o = el.closest<HTMLElement>('[data-open]')?.dataset.open;
  if (o) go(o, ev.ctrlKey);
});
layer.addEventListener('input', (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.id === 'histQ') void historyPanel(el.value);
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && layerKind && (ev.target as HTMLElement).id !== 'omni') closeLayer();
});
window.addEventListener('resize', () => {
  lastH = 0;
  reportHeight();
});

// ── From the main process ──
if (api) {
  api.on('state', (p) => {
    const prevActive = st.active;
    st = p as State;
    const t = activeTab();
    if (st.active !== prevActive) omniTyped = undefined;
    // A page loading in the active tab replaces what the user had not submitted only when the box is not focused.
    if (document.activeElement?.id !== 'omni') omniTyped = undefined;
    document.title = t?.title ? `${t.title} — TradeMax Browser` : 'TradeMax Browser';
    render();
    if (layerKind === 'bookmarks') bookmarksPanel();
  });
  api.on('downloads', (p) => {
    const before = downloads.filter((d) => d.state === 'progressing').length;
    downloads = p as Download[];
    render();
    if (layerKind === 'downloads') downloadsPanel();
    else if (downloads.filter((d) => d.state === 'progressing').length > before && !layerKind) downloadsPanel();
  });
  api.on('find-result', (p) => {
    const r = p as { active: number; matches: number };
    find.active = r.active;
    find.matches = r.matches;
    updFindCount();
  });
  api.on('find-open', () => openFind());
  api.on('focus-omnibox', () => {
    const o = document.getElementById('omni') as HTMLInputElement | null;
    o?.focus();
    o?.select();
  });
  api.on('panel', (p) => {
    if (p === 'history') void historyPanel();
    else if (p === 'downloads') downloadsPanel();
    else if (p === 'bookmarks') bookmarksPanel();
  });
  api.on('toggle-bookmark-bar', () => {
    showBm = !showBm;
    try {
      localStorage.setItem('tmb.bookmarkBar', showBm ? '1' : '0');
    } catch {
      /* ignore */
    }
    render();
  });
  void (async () => {
    const s = (await call('state')) as State | undefined;
    if (s) st = s;
    downloads = ((await call('downloads')) as Download[]) ?? [];
    render();
  })();
} else {
  render();
}
