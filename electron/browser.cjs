// TradeMax Browser: a Chromium web browser inside the app (main process).
//
// One instance = one toolbar view (dist/browser.html, preload browserPreload.cjs) + one WebContentsView per tab.
// An instance is either DOCKED inside the main TradeMax window (laid out in the rectangle the app page reports) or
// DETACHED in its own window; "Pop out" / "Dock" move the very same views between windows, so tabs keep their
// pages, scroll positions, logins and media.
//
// Security: website tabs run in their own session partition ("persist:tm-browser"; incognito windows get an
// in-memory one) — never the app's session — with sandbox + context isolation, no preload and no IPC. They cannot
// navigate to file:, chrome: or javascript: URLs. Pop-ups become tabs, except real pop-up windows (OAuth sign-in
// windows), which open as separate sandboxed windows in the same partition. Camera, microphone, location, MIDI and
// notification requests are refused; fullscreen and clipboard writes are allowed.
const { BrowserWindow, WebContentsView, session, Menu, clipboard, shell, app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const NEWTAB = path.join(__dirname, 'browser-newtab.html');
const NEWTAB_URL = require('node:url').pathToFileURL(NEWTAB).href;
const SEARCH = 'https://www.google.com/search?q=';
const HOME = 'tm://newtab';
const PARTITION = 'persist:tm-browser';
const MAX_TABS = 60;
const MAX_HISTORY = 5000;

function createBrowserManager({ uiPage, preload, icon, mainWindow, signedIn }) {
  const dir = path.join(app.getPath('userData'), 'browser');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* read-only profile */
  }
  const store = (name, fallback) => {
    const f = path.join(dir, name);
    return {
      read() {
        try {
          const v = JSON.parse(fs.readFileSync(f, 'utf8'));
          return v ?? fallback;
        } catch {
          return fallback;
        }
      },
      write(v) {
        try {
          fs.writeFileSync(`${f}.tmp`, JSON.stringify(v));
          fs.renameSync(`${f}.tmp`, f);
        } catch {
          /* disk full / read-only */
        }
      },
    };
  };
  const bookmarksStore = store('bookmarks.json', []);
  const historyStore = store('history.json', []);
  const sessionStore = store('session.json', null);
  let bookmarks = sanitizeList(bookmarksStore.read());
  let history = sanitizeList(historyStore.read());
  let historyDirty = false;
  setInterval(() => {
    if (historyDirty) {
      historyDirty = false;
      historyStore.write(history);
    }
  }, 5000).unref?.();

  const instances = new Map(); // id → Instance
  const uiOwner = new Map(); // toolbar webContents id → Instance
  let seq = 0;
  let tabSeq = 0;
  const downloads = []; // {id, file, name, url, received, total, state, path}
  const preparedSessions = new Set();

  // ── Sessions (partition setup once) ──
  function prepareSession(partition) {
    const ses = session.fromPartition(partition);
    if (preparedSessions.has(partition)) return ses;
    preparedSessions.add(partition);
    // A plain Chrome user agent: drop the Electron / app tokens some sites refuse or treat as an old browser.
    ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|trademax|TradeMax)\/\S+/gi, ''));
    const allowed = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
    ses.on('will-download', (_e, item) => {
      const id = ++tabSeq;
      const name = item.getFilename().replace(/[\\/:*?"<>|]/g, '_') || 'download';
      const target = uniquePath(app.getPath('downloads'), name);
      item.setSavePath(target);
      const d = { id, name: path.basename(target), url: item.getURL(), received: 0, total: item.getTotalBytes(), state: 'progressing', path: target, ts: Date.now() };
      downloads.unshift(d);
      if (downloads.length > 100) downloads.length = 100;
      d.item = item;
      item.on('updated', (_ev, state) => {
        d.state = state === 'interrupted' ? 'interrupted' : item.isPaused() ? 'paused' : 'progressing';
        d.received = item.getReceivedBytes();
        d.total = item.getTotalBytes();
        broadcastDownloads();
      });
      item.once('done', (_ev, state) => {
        d.state = state; // completed / cancelled / interrupted
        d.received = item.getReceivedBytes();
        delete d.item;
        broadcastDownloads();
      });
      broadcastDownloads();
    });
    return ses;
  }
  function uniquePath(folder, name) {
    const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
    let p = path.join(folder, name);
    for (let k = 1; fs.existsSync(p) && k < 1000; k++) p = path.join(folder, `${base} (${k})${ext}`);
    return p;
  }
  function broadcastDownloads() {
    for (const inst of instances.values()) inst.send('tmb:downloads', publicDownloads());
  }
  const publicDownloads = () => downloads.map(({ id, name, url, received, total, state, ts }) => ({ id, name, url, received, total, state, ts }));

  // ── URL rules ──
  function allowedUrl(u) {
    if (u === HOME || u === 'about:blank' || u === NEWTAB_URL || u.startsWith(`${NEWTAB_URL}?`)) return true;
    if (/^view-source:https?:\/\//i.test(u)) return true;
    try {
      const p = new URL(u);
      return p.protocol === 'http:' || p.protocol === 'https:' || (p.protocol === 'data:' && /^data:(text\/html|image\/)/i.test(u));
    } catch {
      return false;
    }
  }
  /** Omnibox text → URL: an address (scheme or something that looks like a host) or a Google search. */
  function toUrl(text) {
    const t = String(text || '').trim();
    if (!t) return HOME;
    if (/^(https?):\/\//i.test(t)) return t;
    if (/^about:blank$/i.test(t)) return 'about:blank';
    if (/^(localhost|(\d{1,3}\.){3}\d{1,3})(:\d+)?(\/.*)?$/i.test(t)) return `http://${t}`;
    if (!/\s/.test(t) && /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(t)) return `https://${t}`;
    return SEARCH + encodeURIComponent(t);
  }

  // ── Instance ──
  class Instance {
    constructor({ incognito = false, docked = false, rect, restore = true }) {
      this.id = ++seq;
      this.incognito = incognito;
      this.partition = incognito ? `tm-incognito-${this.id}` : PARTITION;
      this.ses = prepareSession(this.partition);
      this.tabs = new Map();
      this.order = [];
      this.active = 0;
      this.closed = [];
      this.uiH = 84;
      this.expanded = false;
      this.fullscreen = false;
      this.dockRect = rect || { x: 0, y: 0, width: 800, height: 600 };
      this.docked = false;
      this.window = undefined;
      this.ui = new WebContentsView({ webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false } });
      this.ui.setBackgroundColor('#00000000');
      uiOwner.set(this.ui.webContents.id, this);
      this.ui.webContents.loadFile(uiPage, { query: { inst: String(this.id), incognito: incognito ? '1' : '0' } });
      this.ui.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      this.ui.webContents.on('will-navigate', (e) => e.preventDefault());
      this.ui.webContents.on('before-input-event', (e, input) => this.shortcut(e, input));
      instances.set(this.id, this);
      if (docked && mainWindow()) this.dockInto(mainWindow());
      else this.detach();
      const saved = !incognito && restore ? sessionStore.read() : null;
      if (saved && Array.isArray(saved.tabs) && saved.tabs.length) {
        for (const u of saved.tabs.slice(0, 20)) if (typeof u === 'string' && allowedUrl(u)) this.newTab(u, false);
        const act = this.order[Math.max(0, Math.min(this.order.length - 1, Number(saved.active) || 0))];
        if (act) this.activate(act);
      }
      if (!this.order.length) this.newTab(HOME, true);
    }

    get host() {
      return this.docked ? mainWindow() : this.window;
    }
    send(ch, payload) {
      if (!this.ui.webContents.isDestroyed()) this.ui.webContents.send(ch, payload);
    }

    // ── Hosting ──
    attachViews(win) {
      win.contentView.addChildView(this.ui);
      for (const id of this.order) {
        const t = this.tabs.get(id);
        win.contentView.addChildView(t.view);
      }
      this.raiseUi();
    }
    detachViews(win) {
      if (!win || win.isDestroyed()) return;
      try {
        win.contentView.removeChildView(this.ui);
        for (const t of this.tabs.values()) win.contentView.removeChildView(t.view);
      } catch {
        /* window already gone */
      }
    }
    raiseUi() {
      const win = this.host;
      if (!win || win.isDestroyed()) return;
      // Active tab above the others, the toolbar above all (it overlays the page while a menu / panel is open).
      const act = this.tabs.get(this.active);
      if (act) {
        win.contentView.removeChildView(act.view);
        win.contentView.addChildView(act.view);
      }
      win.contentView.removeChildView(this.ui);
      win.contentView.addChildView(this.ui);
    }
    dockInto(win) {
      if (!win || win.isDestroyed()) return;
      const old = this.window;
      if (old && !old.isDestroyed()) {
        this.detachViews(old);
        old.removeAllListeners('close');
        old.destroy();
      }
      this.window = undefined;
      this.docked = true;
      this.attachViews(win);
      this.layout();
      win.webContents.send('browser-dock', { docked: true, inst: this.id });
      this.update();
    }
    detach(bounds) {
      const main = mainWindow();
      if (this.docked && main && !main.isDestroyed()) {
        this.detachViews(main);
        main.webContents.send('browser-dock', { docked: false, inst: this.id });
      }
      this.docked = false;
      const w = new BrowserWindow({
        width: bounds?.width ?? 1280,
        height: bounds?.height ?? 840,
        ...(bounds?.x !== undefined ? { x: bounds.x, y: bounds.y } : {}),
        minWidth: 480,
        minHeight: 320,
        title: this.incognito ? 'TradeMax Browser — Incognito' : 'TradeMax Browser',
        icon,
        backgroundColor: this.incognito ? '#1d1f24' : '#0f131c',
        autoHideMenuBar: true,
        show: false,
      });
      w.setMenu(null);
      // The window's own page is never used (the views draw everything); keep it inert.
      w.webContents.on('will-navigate', (e) => e.preventDefault());
      w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      this.window = w;
      this.attachViews(w);
      w.on('resize', () => this.layout());
      w.on('enter-full-screen', () => this.layout());
      w.on('leave-full-screen', () => this.layout());
      w.on('close', () => this.destroy());
      w.once('ready-to-show', () => w.show());
      w.loadURL('about:blank');
      setTimeout(() => !w.isDestroyed() && !w.isVisible() && w.show(), 400);
      this.layout();
      this.update();
    }
    setDockRect(r) {
      this.dockRect = r;
      if (this.docked) this.layout();
    }
    area() {
      if (this.docked) return { ...this.dockRect };
      const w = this.window;
      if (!w || w.isDestroyed()) return { x: 0, y: 0, width: 0, height: 0 };
      const [width, height] = w.getContentSize();
      return { x: 0, y: 0, width, height };
    }
    layout() {
      const a = this.area();
      const r = (x) => Math.max(0, Math.round(x));
      const act = this.tabs.get(this.active);
      if (this.fullscreen && act) {
        // HTML5 fullscreen (video): the page fills the window / dock, the toolbar hides.
        this.ui.setVisible(false);
        act.view.setBounds({ x: r(a.x), y: r(a.y), width: r(a.width), height: r(a.height) });
        return;
      }
      this.ui.setVisible(true);
      const uiH = Math.min(this.uiH, a.height);
      this.ui.setBounds({ x: r(a.x), y: r(a.y), width: r(a.width), height: r(this.expanded ? a.height : uiH) });
      for (const [id, t] of this.tabs) {
        const on = id === this.active;
        t.view.setVisible(on);
        if (on) t.view.setBounds({ x: r(a.x), y: r(a.y + uiH), width: r(a.width), height: r(a.height - uiH) });
      }
    }

    // ── Tabs ──
    newTab(url = HOME, activate = true, afterId) {
      if (this.tabs.size >= MAX_TABS) return undefined;
      const id = ++tabSeq;
      const view = new WebContentsView({
        webPreferences: { partition: this.partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: true, safeDialogs: true },
      });
      view.setBackgroundColor('#ffffff');
      const t = { id, view, title: 'New Tab', url: '', favicon: '', loading: false, audible: false, muted: false, error: '' };
      this.tabs.set(id, t);
      const at = afterId !== undefined ? this.order.indexOf(afterId) + 1 : this.order.length;
      this.order.splice(at > 0 ? at : this.order.length, 0, id);
      const host = this.host;
      if (host && !host.isDestroyed()) host.contentView.addChildView(view);
      this.wire(t);
      this.load(t, url);
      if (activate || !this.active) this.activate(id);
      else {
        view.setVisible(false);
        this.raiseUi();
        this.update();
      }
      return id;
    }
    load(t, url) {
      const u = url === HOME ? NEWTAB_URL : url;
      if (!allowedUrl(u)) {
        t.error = 'This address is blocked in the TradeMax browser.';
        return this.update();
      }
      t.error = '';
      t.view.webContents.loadURL(u).catch(() => undefined);
    }
    wire(t) {
      const wc = t.view.webContents;
      wc.on('page-title-updated', (_e, title) => {
        t.title = title || t.url;
        this.update();
        this.saveSession();
      });
      wc.on('page-favicon-updated', (_e, icons) => {
        t.favicon = (icons || []).find((u) => /^https?:|^data:image\//.test(u)) || '';
        this.update();
      });
      wc.on('did-start-loading', () => {
        t.loading = true;
        this.update();
      });
      wc.on('did-stop-loading', () => {
        t.loading = false;
        this.update();
      });
      const nav = () => {
        t.url = wc.getURL();
        if (t.url.startsWith(NEWTAB_URL)) {
          t.title = 'New Tab';
          t.favicon = '';
        }
        this.update();
        this.saveSession();
      };
      wc.on('did-navigate', (_e, url) => {
        nav();
        if (!this.incognito && /^https?:/.test(url)) {
          history.unshift({ url, title: wc.getTitle() || url, ts: Date.now() });
          if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
          historyDirty = true;
        }
      });
      wc.on('did-navigate-in-page', nav);
      wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
        if (!isMain || code === -3) return; // -3 = aborted (a new navigation started)
        t.error = `${desc || 'Load failed'} (${code})`;
        t.loading = false;
        wc.loadURL(
          `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>Can't reach this page</title><style>body{font:15px system-ui;background:#fff;color:#202124;display:grid;place-items:center;height:90vh}div{max-width:560px}h1{font-size:22px;font-weight:500}code{color:#5f6368}</style><div><h1>This site can't be reached</h1><p><code>${escapeHtml(url)}</code></p><p>${escapeHtml(desc || '')} (${code})</p><p>Check the connection or the address, then reload (F5).</p></div>`)}`,
        );
      });
      wc.on('will-navigate', (e, url) => {
        if (!allowedUrl(url)) e.preventDefault();
      });
      wc.on('will-redirect', (e, url) => {
        if (!allowedUrl(url)) e.preventDefault();
      });
      wc.setWindowOpenHandler(({ url, disposition, features }) => {
        if (!allowedUrl(url) && url !== 'about:blank') return { action: 'deny' };
        // Real pop-ups (OAuth / payment windows with window features) keep window.opener and stay small windows.
        if (disposition === 'new-window' && features) {
          return {
            action: 'allow',
            overrideBrowserWindowOptions: { width: 520, height: 680, autoHideMenuBar: true, icon, webPreferences: { partition: this.partition, sandbox: true, contextIsolation: true, nodeIntegration: false } },
          };
        }
        this.newTab(url, disposition !== 'background-tab', t.id);
        return { action: 'deny' };
      });
      wc.on('did-create-window', (child) => {
        child.setMenu(null);
        child.webContents.on('will-navigate', (e, url) => {
          if (!allowedUrl(url)) e.preventDefault();
        });
        child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      });
      wc.on('found-in-page', (_e, r) => this.send('tmb:find-result', { active: r.activeMatchOrdinal, matches: r.matches }));
      wc.on('enter-html-full-screen', () => {
        this.fullscreen = true;
        if (!this.docked && this.window) this.window.setFullScreen(true);
        this.layout();
      });
      wc.on('leave-html-full-screen', () => {
        this.fullscreen = false;
        if (!this.docked && this.window) this.window.setFullScreen(false);
        this.layout();
      });
      wc.on('audio-state-changed', () => {
        t.audible = wc.isCurrentlyAudible();
        this.update();
      });
      wc.on('zoom-changed', (_e, dir) => this.zoom(t, dir === 'in' ? 0.1 : -0.1));
      wc.on('before-input-event', (e, input) => this.shortcut(e, input));
      wc.on('context-menu', (_e, p) => this.contextMenu(t, p));
      wc.on('render-process-gone', () => {
        t.error = 'This tab crashed. Reload to try again.';
        t.loading = false;
        this.update();
      });
    }
    activate(id) {
      if (!this.tabs.has(id)) return;
      this.active = id;
      this.fullscreen = false;
      this.raiseUi();
      this.layout();
      this.update();
      const t = this.tabs.get(id);
      if (!this.expanded) t.view.webContents.focus();
      this.saveSession();
    }
    closeTab(id) {
      const t = this.tabs.get(id);
      if (!t) return;
      const idx = this.order.indexOf(id);
      if (t.url && !t.url.startsWith(NEWTAB_URL)) this.closed.unshift({ url: t.url, index: idx });
      if (this.closed.length > 25) this.closed.length = 25;
      this.tabs.delete(id);
      this.order.splice(idx, 1);
      const host = this.host;
      try {
        if (host && !host.isDestroyed()) host.contentView.removeChildView(t.view);
      } catch {
        /* gone */
      }
      t.view.webContents.close();
      if (!this.order.length) {
        if (this.docked) this.newTab(HOME, true);
        else return this.window?.close();
      } else if (this.active === id) this.activate(this.order[Math.min(idx, this.order.length - 1)]);
      this.update();
      this.saveSession();
    }
    reopenClosed() {
      const c = this.closed.shift();
      if (!c) return;
      const id = this.newTab(c.url, true);
      if (id) this.moveTab(id, c.index);
    }
    moveTab(id, index) {
      const i = this.order.indexOf(id);
      if (i < 0) return;
      this.order.splice(i, 1);
      this.order.splice(Math.max(0, Math.min(this.order.length, index)), 0, id);
      this.update();
      this.saveSession();
    }
    zoom(t, delta) {
      if (!t) return;
      const wc = t.view.webContents;
      const z = delta === 0 ? 1 : Math.max(0.25, Math.min(5, Math.round((wc.getZoomFactor() + delta) * 100) / 100));
      wc.setZoomFactor(z);
      this.update();
    }

    // ── Keyboard shortcuts (Chrome's) ──
    shortcut(e, input) {
      if (input.type !== 'keyDown') return;
      const ctrl = input.control || input.meta, k = input.key, t = this.tabs.get(this.active);
      const run = (fn) => {
        e.preventDefault();
        fn();
      };
      const lower = (k || '').toLowerCase();
      if (ctrl && !input.shift && lower === 't') return run(() => this.newTab(HOME, true));
      if (ctrl && input.shift && lower === 't') return run(() => this.reopenClosed());
      if (ctrl && !input.shift && lower === 'n') return run(() => manager.open({ detached: true }));
      if (ctrl && input.shift && lower === 'n') return run(() => manager.open({ detached: true, incognito: true }));
      if (ctrl && (lower === 'w' || k === 'F4')) return run(() => this.closeTab(this.active));
      if (ctrl && k === 'Tab') return run(() => this.cycle(input.shift ? -1 : 1));
      if (ctrl && (k === 'PageDown' || k === 'PageUp')) return run(() => this.cycle(k === 'PageDown' ? 1 : -1));
      if (ctrl && /^[1-8]$/.test(k)) return run(() => this.order[Number(k) - 1] && this.activate(this.order[Number(k) - 1]));
      if (ctrl && k === '9') return run(() => this.activate(this.order[this.order.length - 1]));
      if ((ctrl && lower === 'l') || (input.alt && lower === 'd') || k === 'F6') return run(() => this.focusOmnibox());
      if ((ctrl && lower === 'r') || k === 'F5') return run(() => t && (input.shift || ctrl && k === 'F5' ? t.view.webContents.reloadIgnoringCache() : t.view.webContents.reload()));
      if (input.alt && k === 'ArrowLeft') return run(() => this.back());
      if (input.alt && k === 'ArrowRight') return run(() => this.forward());
      if (input.alt && k === 'Home') return run(() => t && this.load(t, HOME));
      if (ctrl && lower === 'f') return run(() => this.send('tmb:find-open', {}));
      if (ctrl && (k === '=' || k === '+')) return run(() => this.zoom(t, 0.1));
      if (ctrl && k === '-') return run(() => this.zoom(t, -0.1));
      if (ctrl && k === '0') return run(() => this.zoom(t, 0));
      if (ctrl && lower === 'p') return run(() => t && t.view.webContents.print());
      if (k === 'F12' || (ctrl && input.shift && lower === 'i')) return run(() => t && t.view.webContents.toggleDevTools());
      if (ctrl && lower === 'u') return run(() => t && /^https?:/.test(t.url) && this.newTab(`view-source:${t.url}`, true, t.id));
      if (ctrl && lower === 'd') return run(() => this.toggleBookmark());
      if (ctrl && lower === 'h') return run(() => this.send('tmb:panel', 'history'));
      if (ctrl && lower === 'j') return run(() => this.send('tmb:panel', 'downloads'));
      if (ctrl && input.shift && lower === 'o') return run(() => this.send('tmb:panel', 'bookmarks'));
      if (ctrl && input.shift && lower === 'b') return run(() => this.send('tmb:toggle-bookmark-bar', {}));
      if (k === 'F11' && !this.docked && this.window) return run(() => this.window.setFullScreen(!this.window.isFullScreen()));
      if (k === 'Escape' && t && t.loading && this.expanded === false) t.view.webContents.stop();
    }
    cycle(dir) {
      const i = this.order.indexOf(this.active);
      const n = this.order.length;
      if (n) this.activate(this.order[(i + dir + n) % n]);
    }
    focusOmnibox() {
      this.ui.webContents.focus();
      this.send('tmb:focus-omnibox', {});
    }
    back() {
      const wc = this.tabs.get(this.active)?.view.webContents;
      if (wc && canBack(wc)) (wc.navigationHistory?.goBack ? wc.navigationHistory.goBack() : wc.goBack());
    }
    forward() {
      const wc = this.tabs.get(this.active)?.view.webContents;
      if (wc && canFwd(wc)) (wc.navigationHistory?.goForward ? wc.navigationHistory.goForward() : wc.goForward());
    }
    toggleBookmark() {
      const t = this.tabs.get(this.active);
      if (!t || !/^https?:/.test(t.url)) return;
      const i = bookmarks.findIndex((b) => b.url === t.url);
      if (i >= 0) bookmarks.splice(i, 1);
      else bookmarks.unshift({ url: t.url, title: t.title || t.url, ts: Date.now() });
      bookmarksStore.write(bookmarks);
      for (const inst of instances.values()) inst.update();
    }

    // ── Context menu ──
    contextMenu(t, p) {
      const wc = t.view.webContents;
      const items = [];
      if (p.linkURL && allowedUrl(p.linkURL)) {
        items.push({ label: 'Open link in new tab', click: () => this.newTab(p.linkURL, false, t.id) });
        items.push({ label: 'Open link in new window', click: () => manager.open({ detached: true, url: p.linkURL, incognito: this.incognito }) });
        if (!this.incognito) items.push({ label: 'Open link in incognito window', click: () => manager.open({ detached: true, url: p.linkURL, incognito: true }) });
        items.push({ label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
      }
      if (p.mediaType === 'image' && p.srcURL) {
        items.push({ label: 'Open image in new tab', click: () => allowedUrl(p.srcURL) && this.newTab(p.srcURL, false, t.id) });
        items.push({ label: 'Save image as…', click: () => wc.downloadURL(p.srcURL) });
        items.push({ label: 'Copy image', click: () => wc.copyImageAt(p.x, p.y) });
        items.push({ label: 'Copy image address', click: () => clipboard.writeText(p.srcURL) }, { type: 'separator' });
      }
      if (p.isEditable) {
        items.push({ label: 'Undo', role: 'undo', enabled: p.editFlags.canUndo }, { label: 'Redo', role: 'redo', enabled: p.editFlags.canRedo }, { type: 'separator' });
        items.push({ label: 'Cut', role: 'cut', enabled: p.editFlags.canCut }, { label: 'Copy', role: 'copy', enabled: p.editFlags.canCopy }, { label: 'Paste', role: 'paste', enabled: p.editFlags.canPaste }, { label: 'Select all', role: 'selectAll' }, { type: 'separator' });
        for (const s of (p.dictionarySuggestions || []).slice(0, 4)) items.unshift({ label: s, click: () => wc.replaceMisspelling(s) });
      } else if (p.selectionText) {
        const sel = p.selectionText.trim().slice(0, 60);
        items.push({ label: 'Copy', role: 'copy' }, { label: `Search Google for “${sel}${p.selectionText.length > 60 ? '…' : ''}”`, click: () => this.newTab(SEARCH + encodeURIComponent(p.selectionText.trim()), true, t.id) }, { type: 'separator' });
      }
      if (!p.linkURL && !p.isEditable && !p.selectionText && p.mediaType === 'none') {
        items.push({ label: 'Back', enabled: canBack(wc), click: () => this.back() }, { label: 'Forward', enabled: canFwd(wc), click: () => this.forward() }, { label: 'Reload', click: () => wc.reload() }, { type: 'separator' });
        items.push({ label: 'Save page as…', click: () => /^https?:/.test(t.url) && wc.downloadURL(t.url) }, { label: 'Print…', click: () => wc.print() });
        if (/^https?:/.test(t.url)) items.push({ label: 'View page source', click: () => this.newTab(`view-source:${t.url}`, true, t.id) });
        items.push({ type: 'separator' });
      }
      items.push({ label: 'Inspect', click: () => wc.inspectElement(p.x, p.y) });
      Menu.buildFromTemplate(items).popup({ window: this.host });
    }

    // ── State for the toolbar ──
    update() {
      clearTimeout(this.updTimer);
      this.updTimer = setTimeout(() => this.send('tmb:state', this.state()), 16);
    }
    state() {
      const act = this.tabs.get(this.active);
      const wc = act?.view.webContents;
      return {
        inst: this.id,
        docked: this.docked,
        incognito: this.incognito,
        active: this.active,
        tabs: this.order.map((id) => {
          const t = this.tabs.get(id);
          return { id, title: t.title, url: t.url.startsWith(NEWTAB_URL) ? '' : t.url, favicon: t.favicon, loading: t.loading, audible: t.audible, muted: t.muted, error: t.error };
        }),
        canBack: !!wc && canBack(wc),
        canForward: !!wc && canFwd(wc),
        zoom: wc ? Math.round(wc.getZoomFactor() * 100) : 100,
        secure: !!act && /^https:/.test(act.url),
        bookmarked: !!act && bookmarks.some((b) => b.url === act.url),
        bookmarks: bookmarks.slice(0, 60),
        canReopen: this.closed.length > 0,
      };
    }
    saveSession(now = false) {
      if (this.incognito) return;
      clearTimeout(this.sessTimer);
      const write = () => {
        const urls = this.order.map((id) => this.tabs.get(id)?.url).filter((u) => u && /^https?:/.test(u));
        sessionStore.write({ tabs: urls, active: Math.max(0, this.order.indexOf(this.active)) });
      };
      if (now) write();
      else if (!this.destroyed) this.sessTimer = setTimeout(write, 500);
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.saveSession(true); // now: the tabs are gone in a moment
      const host = this.host;
      this.detachViews(host);
      for (const t of this.tabs.values()) if (!t.view.webContents.isDestroyed()) t.view.webContents.close();
      this.tabs.clear();
      uiOwner.delete(this.ui.webContents.id);
      if (!this.ui.webContents.isDestroyed()) this.ui.webContents.close();
      instances.delete(this.id);
      if (this.docked) {
        const m = mainWindow();
        if (m && !m.isDestroyed()) m.webContents.send('browser-dock', { docked: false, closed: true, inst: this.id });
      }
      if (this.incognito) session.fromPartition(this.partition).clearStorageData().catch(() => undefined);
      if (this.window && !this.window.isDestroyed()) {
        this.window.removeAllListeners('close');
        this.window.destroy();
      }
    }
  }

  const canBack = (wc) => (wc.navigationHistory?.canGoBack ? wc.navigationHistory.canGoBack() : wc.canGoBack());
  const canFwd = (wc) => (wc.navigationHistory?.canGoForward ? wc.navigationHistory.canGoForward() : wc.canGoForward());

  // ── Manager API ──
  const docked = () => [...instances.values()].find((i) => i.docked);
  const manager = {
    /** From the app page: show the browser docked in `rect` (or bring the detached one forward). */
    open({ rect, detached = false, incognito = false, url } = {}) {
      if (!signedIn()) return { error: 'Sign in first.' };
      if (!detached) {
        const d = docked();
        if (d) {
          if (rect) d.setDockRect(rect);
          if (url) d.newTab(url, true);
          return { ok: true, inst: d.id, docked: true };
        }
        const det = [...instances.values()].find((i) => !i.docked && !i.incognito);
        if (det && !url) {
          det.window?.show();
          det.window?.focus();
          return { ok: true, inst: det.id, docked: false };
        }
      }
      const inst = new Instance({ incognito, docked: !detached && !incognito, rect, restore: !url && ![...instances.values()].some((i) => !i.incognito) }); // a second window starts empty
      if (url && allowedUrl(toUrl(url))) inst.newTab(toUrl(url), true);
      return { ok: true, inst: inst.id, docked: inst.docked };
    },
    setDockRect(rect) {
      const d = docked();
      if (d && rect) d.setDockRect(rect);
    },
    closeDocked() {
      docked()?.destroy();
    },
    /** The main window is closing: docked browsers go with it, detached ones stay open. */
    mainClosing() {
      const d = docked();
      if (d) d.destroy();
    },
    closeAll() {
      for (const i of [...instances.values()]) i.destroy();
    },
    /** Toolbar IPC: the instance that owns the calling toolbar, or undefined. */
    instFor(e) {
      return uiOwner.get(e.sender.id);
    },
    toUrl,
    downloads,
    publicDownloads,
    bookmarks: () => bookmarks,
    setBookmarks(list) {
      bookmarks = sanitizeList(list);
      bookmarksStore.write(bookmarks);
      for (const i of instances.values()) i.update();
    },
    history: () => history,
    clearHistory() {
      history = [];
      historyStore.write(history);
    },
    flush() {
      if (historyDirty) historyStore.write(history);
    },
    mainWindow,
  };
  return manager;

  function sanitizeList(v) {
    return Array.isArray(v) ? v.filter((x) => x && typeof x.url === 'string' && /^https?:/.test(x.url)).map((x) => ({ url: x.url.slice(0, 2000), title: String(x.title ?? x.url).slice(0, 300), ts: Number(x.ts) || 0 })) : [];
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * Toolbar IPC (channels "tmb:*"). Every handler resolves the calling toolbar's instance; anything else is refused.
 */
function registerBrowserIpc(ipcMain, manager) {
  const h = (ch, fn) =>
    ipcMain.handle(ch, (e, a) => {
      const inst = manager.instFor(e);
      if (!inst) throw new Error('refused');
      return fn(inst, a && typeof a === 'object' ? a : {});
    });
  const tab = (inst, a) => inst.tabs.get(Number(a.id) || inst.active);
  h('tmb:state', (inst) => inst.state());
  h('tmb:new-tab', (inst, a) => inst.newTab(typeof a.url === 'string' ? manager.toUrl(a.url) : 'tm://newtab', a.background !== true));
  h('tmb:close-tab', (inst, a) => inst.closeTab(Number(a.id)));
  h('tmb:activate', (inst, a) => inst.activate(Number(a.id)));
  h('tmb:move-tab', (inst, a) => inst.moveTab(Number(a.id), Number(a.index)));
  h('tmb:duplicate', (inst, a) => {
    const t = tab(inst, a);
    if (t?.url) inst.newTab(t.url, true, t.id);
  });
  h('tmb:reopen', (inst) => inst.reopenClosed());
  h('tmb:navigate', (inst, a) => {
    const t = tab(inst, a);
    if (t) inst.load(t, manager.toUrl(String(a.text ?? '')));
    t?.view.webContents.focus();
  });
  h('tmb:back', (inst) => inst.back());
  h('tmb:forward', (inst) => inst.forward());
  h('tmb:reload', (inst, a) => {
    const wc = tab(inst, a)?.view.webContents;
    if (wc) a.hard ? wc.reloadIgnoringCache() : wc.reload();
  });
  h('tmb:stop', (inst) => tab(inst, {})?.view.webContents.stop());
  h('tmb:home', (inst) => {
    const t = tab(inst, {});
    if (t) inst.load(t, 'tm://newtab');
  });
  h('tmb:zoom', (inst, a) => inst.zoom(tab(inst, {}), Number(a.delta) || 0));
  h('tmb:find', (inst, a) => {
    const wc = tab(inst, {})?.view.webContents;
    const text = String(a.text ?? '');
    if (!wc) return;
    if (!text) return wc.stopFindInPage('clearSelection');
    wc.findInPage(text, { forward: a.forward !== false, findNext: !!a.next, matchCase: !!a.matchCase });
  });
  h('tmb:find-stop', (inst) => tab(inst, {})?.view.webContents.stopFindInPage('keepSelection'));
  h('tmb:print', (inst) => tab(inst, {})?.view.webContents.print());
  h('tmb:devtools', (inst) => tab(inst, {})?.view.webContents.toggleDevTools());
  h('tmb:mute', (inst, a) => {
    const t = tab(inst, a);
    if (!t) return;
    t.muted = !t.muted;
    t.view.webContents.setAudioMuted(t.muted);
    inst.update();
  });
  h('tmb:bookmark-toggle', (inst) => inst.toggleBookmark());
  h('tmb:bookmark-remove', (_inst, a) => manager.setBookmarks(manager.bookmarks().filter((b) => b.url !== a.url)));
  h('tmb:history', (_inst, a) => {
    const q = String(a.q ?? '').toLowerCase();
    return manager
      .history()
      .filter((x) => !q || x.url.toLowerCase().includes(q) || x.title.toLowerCase().includes(q))
      .slice(0, 300);
  });
  h('tmb:history-clear', () => manager.clearHistory());
  h('tmb:suggest', (_inst, a) => {
    const q = String(a.q ?? '').toLowerCase().trim();
    if (!q) return [];
    const seen = new Set();
    const out = [];
    for (const x of [...manager.bookmarks(), ...manager.history()]) {
      if (out.length >= 8) break;
      if (seen.has(x.url) || !(x.url.toLowerCase().includes(q) || x.title.toLowerCase().includes(q))) continue;
      seen.add(x.url);
      out.push({ url: x.url, title: x.title });
    }
    return out;
  });
  h('tmb:downloads', () => manager.publicDownloads());
  h('tmb:download-action', (_inst, a) => {
    const d = manager.downloads.find((x) => x.id === Number(a.id));
    if (!d) return;
    if (a.action === 'open' && d.state === 'completed') shell.openPath(d.path);
    else if (a.action === 'show') shell.showItemInFolder(d.path);
    else if (a.action === 'cancel') d.item?.cancel();
    else if (a.action === 'pause') d.item?.pause();
    else if (a.action === 'resume') d.item?.canResume() && d.item.resume();
  });
  h('tmb:ui-height', (inst, a) => {
    const v = Math.max(40, Math.min(400, Number(a.h) || 84));
    if (v !== inst.uiH) {
      inst.uiH = v;
      inst.layout();
    }
  });
  h('tmb:expand', (inst, a) => {
    inst.expanded = !!a.on;
    if (inst.expanded) inst.raiseUi();
    inst.layout();
    if (!inst.expanded) inst.tabs.get(inst.active)?.view.webContents.focus();
  });
  h('tmb:dock', (inst) => {
    if (inst.incognito) return { error: 'Incognito windows stay separate.' };
    const main = manager.mainWindow();
    if (!main || main.isDestroyed()) return { error: 'The TradeMax window is not open.' };
    if (!inst.docked) {
      manager.closeDocked(); // one docked browser at a time
      inst.dockInto(main);
      main.show();
      main.focus();
    }
    return { ok: true };
  });
  h('tmb:detach', (inst) => {
    if (inst.docked) inst.detach();
    return { ok: true };
  });
  h('tmb:close', (inst) => inst.destroy());
  h('tmb:new-window', (_inst, a) => manager.open({ detached: true, incognito: !!a.incognito }));
  h('tmb:clear-data', async (inst) => {
    await inst.ses.clearStorageData();
    await inst.ses.clearCache();
    manager.clearHistory();
    return { ok: true };
  });
  h('tmb:open-external', (inst) => {
    const t = tab(inst, {});
    if (t && /^https?:\/\//.test(t.url)) shell.openExternal(t.url);
  });
}

module.exports = { createBrowserManager, registerBrowserIpc };
