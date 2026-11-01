/**
 * Home → Connection + Panels (ATAS-style connection manager).
 *
 *  - Connection group: a status light (green live · amber connecting · red error · grey off) on the Connections
 *    button, a Recent ▾ list of the feeds used before (one click reconnects feed + symbol + timeframe) and an
 *    Auto-connect checkbox: on the next start TradeMax reconnects to the last feed by itself.
 *  - Connections window (mini screen): the Connect form (feed, symbol, feed-specific inputs, Connect / Disconnect —
 *    the controls that used to sit on Home), saved connections with create / edit / delete, recent connections,
 *    every feed grouped like the Feed menu, and a 🔑 button on feeds that need a key, login or API credentials, which
 *    opens that account's settings (Tools → Connections box) as its own mini screen.
 *  - Panels ▾: one drill-down menu (category ▸ panel, Indicators ▸ category ▸ indicator) with search; a panel pops
 *    out as a floating mini screen (the sidebar keeps only the DOM and the signals log), an indicator is toggled.
 *
 * Saved / recent connections and the checkbox are stored in this browser profile (localStorage).
 *
 * Usage (main.ts, after mountMiniScreens): mountConnectionsHub({ app });
 */
import type { OrderflowApp } from '../app';
import type { IndicatorManager } from '../indicators/manager';

/** A Panels ▾ menu entry: a category with children (drill down) or an action. */
interface DdNode {
  label: string;
  ic?: string;
  kids?: DdNode[];
  /** 'tab:<paneId>' pops a panel out, 'ind:<indicatorId>' toggles an indicator, 'connections'. */
  act?: string;
  on?: boolean;
  hint?: string;
}

/** Panels ▾ categories → side-panel tab ids (tabs not listed land in More). */
const PANEL_GROUPS: Array<[string, string, string[]]> = [
  ['Trading', '💹', ['tradeTab', 'strategyTab', 'setupsTab', 'journalTab', 'alertsTab']],
  ['Order flow', '🧾', ['tapeTab', 'vistaTab']],
  ['Research', '🔬', ['backtestTab', 'builderTab', 'scannerTab', 'quantTab', 'arbDeskTab']],
  ['Market context', '🌐', ['positioningTab', 'optionsTab', 'calendarTab', 'onchainTab']],
  ['Tools & learning', '🧰', ['toolsTab', 'lessonsTab']],
];

const K_RECENT = 'trademax.recentFeeds.v1';
const K_AUTO = 'trademax.autoConnect.v1';
const K_SAVED = 'trademax.savedConnections.v1';
const MAX_RECENT = 8;

interface Recent {
  kind: string;
  label: string;
  symbol: string;
  tf: string;
  ts: number;
}

/** A named connection the user saved (feed + symbol + timeframe). */
interface Saved {
  id: string;
  name: string;
  kind: string;
  symbol: string;
  tf: string;
}

/** Feeds whose key / secret is typed in the Connect form itself (stored in this browser). */
const FORM_KEY_FEEDS = new Set(['finnhub', 'alpaca']);

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const read = <T>(k: string, d: T): T => {
  try {
    const v = localStorage.getItem(k);
    return v === null ? d : (JSON.parse(v) as T);
  } catch {
    return d;
  }
};
const write = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* per-viewer convenience only */
  }
};

const CSS = `
.cx-dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#6b6058;box-shadow:0 0 0 2px rgba(0,0,0,.35)}
.cx-dot.live{background:#26a69a;box-shadow:0 0 6px #26a69a}
.cx-dot.wait{background:#f2b705;box-shadow:0 0 6px #f2b705}
.cx-dot.err{background:#ef5350;box-shadow:0 0 6px #ef5350}
#cxBtn{position:relative}
#cxBtn .cx-dot{position:absolute;top:4px;right:6px}
#cxBtn .cx-cur{display:block;font-size:10px;color:var(--muted);max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cx-check{display:flex;align-items:center;gap:6px;font-size:12px;line-height:1.2;padding:0 4px}
.cx-menu{position:fixed;z-index:70;min-width:280px;max-width:420px;max-height:60vh;overflow:auto;background:var(--panel);border:1px solid var(--border);border-radius:8px;box-shadow:0 10px 30px rgba(0,0,0,.55);padding:6px;font-size:12px}
.cx-menu[hidden]{display:none}
.cx-row{display:grid;grid-template-columns:1fr auto auto auto;gap:6px;align-items:center;padding:4px 6px;border-radius:4px}
.cx-row:hover{background:rgba(242,183,5,.08)}
.cx-row .sub{color:var(--muted);font-size:11px}
.cx-row button{font-size:11px;padding:2px 8px}
.cx-row.editing{outline:1px solid var(--accent)}
.cx-h{color:var(--accent);font-weight:600;margin:8px 4px 4px;font-size:12px}
.cx-win{padding:8px;font-size:12px;display:flex;flex-direction:column;gap:8px;height:100%;overflow:auto;box-sizing:border-box}
.cx-status{display:flex;align-items:center;gap:8px;padding:8px;border:1px solid var(--border);border-radius:6px;background:rgba(0,0,0,.2)}
.cx-status b{font-size:13px}
.cx-status .sub{color:var(--muted)}
.cx-grp>summary{cursor:pointer;color:var(--accent);font-weight:600;padding:4px 2px}
.cx-btnrow{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.cx-form{border:1px solid var(--border);border-radius:6px;padding:8px;display:flex;flex-direction:column;gap:6px;background:rgba(0,0,0,.15)}
.cx-fields{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}
.cx-fields>label{display:flex;align-items:center;gap:6px}
.cx-fields>label[hidden]{display:none}
.cx-fields #feed{max-width:280px}
.cx-form .rbig{flex-direction:row;gap:6px;min-width:0;padding:4px 12px;height:auto}
.cx-form .rbig span{font-size:13px}
.cx-name{width:150px}
#cxHold{display:none}
#cxPanelsBtn{position:relative}
#cxPanelsBtn .cx-count{position:absolute;top:2px;right:3px;min-width:14px;height:14px;padding:0 3px;border-radius:7px;background:var(--accent);color:#1a1000;font-size:9px;line-height:14px}
#cxPanelsBtn .cx-count:empty{display:none}
.cx-dd{position:fixed;z-index:1500;background:var(--panel);border:1px solid var(--border);border-top:2px solid var(--accent);border-radius:0 0 8px 8px;box-shadow:0 12px 30px rgba(0,0,0,.55);padding:6px;font-size:12px;max-width:calc(100vw - 16px)}
.cx-dd[hidden]{display:none}
.cx-ddq{width:100%;box-sizing:border-box;margin-bottom:6px;background:#0e0a09;color:inherit;border:1px solid var(--border);border-radius:4px;padding:5px 7px}
.cx-ddcols{display:flex;gap:4px;max-height:60vh}
.cx-ddcol{display:flex;flex-direction:column;min-width:170px;max-height:60vh;overflow:auto;border-right:1px solid var(--border);padding-right:4px}
.cx-ddcol:last-child{border-right:0}
.cx-ddcol.wide{min-width:340px}
.cx-ddi{display:flex;align-items:center;gap:6px;text-align:left;background:none;border:0;border-radius:4px;color:inherit;padding:5px 8px;cursor:pointer;white-space:nowrap}
.cx-ddi:hover,.cx-ddi.sel{background:rgba(242,183,5,.12)}
.cx-ddi.on .lb{color:var(--accent)}
.cx-ddi .ic{width:18px;text-align:center;flex:none}
.cx-ddi .lb{flex:1;overflow:hidden;text-overflow:ellipsis}
.cx-ddi .ar,.cx-ddi .tr{color:var(--muted);font-size:11px}
.cx-ddnone{color:var(--muted);padding:6px 8px}
body.tabs-home .side nav.tabs{display:none}
body.tabs-home .side .tabPane:not(.in-mini){display:none!important}
`;

export function mountConnectionsHub(ctx: { app: OrderflowApp; indicators?: IndicatorManager }): { destroy(): void } {
  const { app } = ctx;
  const home = document.querySelector<HTMLElement>('[data-rpane="home"]');
  const feedSel = document.getElementById('feed') as HTMLSelectElement | null;
  if (!home || !feedSel) return { destroy() {} };
  if (!document.getElementById('cx-style')) {
    const st = document.createElement('style');
    st.id = 'cx-style';
    st.textContent = CSS;
    document.head.append(st);
  }
  const symbolEl = () => document.getElementById('symbol') as HTMLInputElement | null;
  const tfEl = () => document.getElementById('tf') as HTMLSelectElement | null;
  const recents = () => read<Recent[]>(K_RECENT, []);
  const saved = () => read<Saved[]>(K_SAVED, []);
  const labelOf = (kind: string) => Array.from(feedSel.options).find((o) => o.value === kind)?.textContent?.replace(/ — blocked on this network$/, '') ?? kind;
  const tfLabel = (ms: string) => Array.from(tfEl()?.options ?? []).find((o) => o.value === ms)?.textContent ?? ms;
  const startBtn = document.getElementById('start') as HTMLButtonElement | null;
  const stopBtn = document.getElementById('stop') as HTMLButtonElement | null;

  // ── The old Home feed bar (Feed, Symbol, TV, feed-specific inputs) and Start / Stop move into the Connections
  //    window's Connect form. Between openings they wait in a hidden holder, so every id and handler keeps working. ──
  const hold = document.createElement('div');
  hold.id = 'cxHold';
  document.body.append(hold);
  const feedGroup = feedSel.closest<HTMLElement>('.rgroup');
  const formFields = feedGroup ? (Array.from(feedGroup.querySelector('.rrow')?.children ?? []) as HTMLElement[]) : [];
  const fieldBox = document.createElement('div');
  fieldBox.className = 'cx-fields';
  fieldBox.append(...formFields);
  const startGroup = startBtn?.closest<HTMLElement>('.rgroup');
  hold.append(fieldBox, ...[startBtn, stopBtn].filter((b): b is HTMLButtonElement => !!b));
  if (startBtn) startBtn.innerHTML = '<span>▶</span>Connect';
  if (stopBtn) stopBtn.innerHTML = '<span>■</span>Disconnect';
  feedGroup?.remove();

  // ── Remember every connection the user starts ──
  const remember = () => {
    const kind = feedSel.value;
    if (!kind || kind === 'csv') return;
    const r: Recent = { kind, label: labelOf(kind), symbol: symbolEl()?.value.trim() ?? '', tf: tfEl()?.value ?? '', ts: Date.now() };
    write(K_RECENT, [r, ...recents().filter((x) => !(x.kind === r.kind && x.symbol === r.symbol))].slice(0, MAX_RECENT));
    renderAll();
  };
  startBtn?.addEventListener('click', remember, true);

  /** Puts a feed (+ symbol, timeframe) into the Connect form. */
  const select = (r: { kind: string; symbol?: string; tf?: string }) => {
    if (!Array.from(feedSel.options).some((o) => o.value === r.kind)) return false;
    feedSel.value = r.kind;
    feedSel.dispatchEvent(new Event('change', { bubbles: true }));
    const s = symbolEl();
    if (s && r.symbol) {
      s.value = r.symbol;
      s.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const t = tfEl();
    if (t && r.tf && Array.from(t.options).some((o) => o.value === r.tf)) {
      t.value = r.tf;
      t.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  };
  /** Selects a feed (+ symbol, timeframe) and (re)connects. */
  const connect = (r: { kind: string; symbol?: string; tf?: string }) => {
    if (app.feed) stopBtn?.click();
    if (select(r)) startBtn?.click();
  };

  // ── Home → Connection group ──
  const group = document.createElement('div');
  group.className = 'rgroup';
  group.innerHTML =
    `<div class="rrow">` +
    `<button class="rbig" id="cxBtn" title="Connect / disconnect, saved connections, keys & logins"><span>🔌</span>Connect<i class="cx-dot"></i><em class="cx-cur"></em></button>` +
    `<button class="rbig" id="cxRecentBtn" title="Reconnect to a feed you used before (feed + symbol + timeframe)"><span>🕘</span>Recent ▾</button>` +
    `<label class="cx-check" title="On start, TradeMax reconnects to the last feed you used"><input type="checkbox" id="cxAuto"><span>Auto-connect<br>last feed</span></label>` +
    `</div><div class="rcap">Connection</div>`;
  if (startGroup) startGroup.replaceWith(group);
  else home.prepend(group);
  if (group.parentElement === home && home.firstElementChild !== group) home.prepend(group);
  const dot = group.querySelector<HTMLElement>('#cxBtn .cx-dot')!;
  const cur = group.querySelector<HTMLElement>('#cxBtn .cx-cur')!;
  const auto = group.querySelector<HTMLInputElement>('#cxAuto')!;
  auto.checked = read<boolean>(K_AUTO, false);
  auto.addEventListener('change', () => {
    write(K_AUTO, auto.checked);
    renderAll();
  });

  // Recent ▾ menu.
  const menu = document.createElement('div');
  menu.className = 'cx-menu';
  menu.hidden = true;
  document.body.append(menu);
  const sub = (kind: string, symbol: string, tf: string) => `${esc(labelOf(kind))} · ${esc(symbol || 'default symbol')} · ${esc(tfLabel(tf))}`;
  const keyBtn = (kind: string) => (needsKeys(kind) ? `<button data-cxkey="${esc(kind)}" title="Keys / login for this feed">🔑</button>` : '<span></span>');
  const recentRows = (withTime: boolean) =>
    recents()
      .map(
        (r, i) =>
          `<div class="cx-row"><div>${esc(r.label)}<div class="sub">${esc(r.symbol || 'default symbol')} · ${esc(tfLabel(r.tf))}${withTime ? ` · ${esc(new Date(r.ts).toLocaleString())}` : ''}</div></div>${withTime ? keyBtn(r.kind) : '<span></span>'}<button data-cx="connect" data-i="${i}">Connect</button><button data-cx="forget" data-i="${i}" title="Remove from the list">✕</button></div>`,
      )
      .join('');
  const renderMenu = () => {
    const sv = saved();
    const rows = recentRows(false);
    menu.innerHTML =
      (sv.length ? `<div class="cx-h">Saved connections</div>${sv.map((c) => `<div class="cx-row"><div>${esc(c.name)}<div class="sub">${sub(c.kind, c.symbol, c.tf)}</div></div><span></span><span></span><button data-cxs="connect" data-id="${esc(c.id)}">Connect</button></div>`).join('')}` : '') +
      (rows
        ? `<div class="cx-h">Recent connections</div>${rows}`
        : '<div class="cx-h">No recent connections yet</div><div class="cx-row"><div class="sub">Open Connect, pick a feed and press Connect — it appears here.</div></div>');
  };
  group.querySelector('#cxRecentBtn')!.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
    if (menu.hidden) return;
    renderMenu();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(innerWidth - 300, r.left))}px`;
    menu.style.top = `${r.bottom + 6}px`;
  });
  const onRecentAction = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-cx]');
    if (!b) return;
    const list = recents();
    const i = Number(b.dataset.i);
    const r = list[i];
    if (!r) return;
    if (b.dataset.cx === 'connect') {
      menu.hidden = true;
      connect(r);
    } else {
      list.splice(i, 1);
      write(K_RECENT, list);
      renderAll();
    }
  };
  menu.addEventListener('click', (e) => {
    const s = (e.target as HTMLElement).closest<HTMLElement>('[data-cxs="connect"]');
    const c = s && saved().find((x) => x.id === s.dataset.id);
    if (c) {
      menu.hidden = true;
      return connect(c);
    }
    onRecentAction(e);
  });
  const outside = (e: MouseEvent) => {
    if (!menu.hidden && !menu.contains(e.target as Node) && !(e.target as HTMLElement).closest('#cxRecentBtn')) menu.hidden = true;
  };
  document.addEventListener('mousedown', outside);

  // ── Keys / logins: the Tools → Connections box of a feed, opened as its own mini screen ──
  const credBox = (kind: string) =>
    Array.from(document.querySelectorAll<HTMLDetailsElement>('#vendorConnections details[data-feeds]')).find((d) => (d.dataset.feeds ?? '').split(' ').includes(kind));
  function needsKeys(kind: string): boolean {
    return FORM_KEY_FEEDS.has(kind) || !!credBox(kind);
  }
  const registered = new Set<string>();
  const openKeys = (kind: string) => {
    if (FORM_KEY_FEEDS.has(kind)) {
      // Finnhub / Alpaca data keys live in the Connect form (shown when that feed is selected).
      select({ kind });
      return openConnections();
    }
    const box = credBox(kind);
    if (!box) return openTools();
    const key = `keys:${box.dataset.broker ?? box.dataset.feeds}`;
    if (!registered.has(key)) {
      registered.add(key);
      const title = box.querySelector('summary')?.textContent?.trim() || labelOf(kind);
      document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title: `🔑 ${title}`, el: box } }));
    }
    box.open = true;
    document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
  };
  const openTools = () => {
    document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'tab:toolsTab' } }));
    setTimeout(() => document.getElementById('vendorConnections')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };

  // ── Connections window (mini screen) ──
  const winBodies = new Set<HTMLElement>();
  let editing: string | undefined; // id of the saved connection being edited
  const renderWin = (body: HTMLElement) => {
    const sv = saved();
    const rows = recentRows(true);
    const groups = Array.from(feedSel.querySelectorAll('optgroup'));
    const ed = editing ? sv.find((c) => c.id === editing) : undefined;
    body.innerHTML = `<div class="cx-win">
      <div class="cx-status"><i class="cx-dot"></i><div><b class="cx-name"></b><div class="sub cx-detail"></div></div></div>
      <div class="cx-form">
        <div class="cx-slot"></div>
        <div class="cx-btnrow cx-actions">
          <button data-cxw="keys" title="Keys / login for the selected feed">🔑 Keys / login</button>
          <label class="cx-check"><input type="checkbox" data-cxw="auto"${auto.checked ? ' checked' : ''}> Auto-connect last feed on start</label>
        </div>
        <div class="cx-btnrow">
          <input class="cx-name" data-cxw="name" placeholder="Connection name" maxlength="40" value="${esc(ed?.name ?? '')}">
          ${ed ? `<button data-cxw="update">Update “${esc(ed.name)}”</button><button data-cxw="cancel">Cancel</button>` : '<button data-cxw="save" title="Save feed + symbol + timeframe as a named connection">＋ Save connection</button>'}
          <button data-cxw="accounts" title="All broker / data-vendor accounts and bridges (Tools → Connections)">Accounts & bridges…</button>
        </div>
      </div>
      <div class="cx-h">Saved connections</div>
      ${
        sv.length
          ? sv
              .map(
                (c) =>
                  `<div class="cx-row${c.id === editing ? ' editing' : ''}"><div>${esc(c.name)}<div class="sub">${sub(c.kind, c.symbol, c.tf)}</div></div>${keyBtn(c.kind)}<button data-cxs="connect" data-id="${esc(c.id)}">Connect</button><button data-cxs="edit" data-id="${esc(c.id)}" title="Edit">✎</button><button data-cxs="delete" data-id="${esc(c.id)}" title="Delete">🗑</button></div>`,
              )
              .join('')
          : '<div class="sub" style="padding:0 6px">None yet — pick a feed above, name it and press ＋ Save connection.</div>'
      }
      <div class="cx-h">Recent connections</div>
      ${rows || '<div class="sub" style="padding:0 6px">None yet.</div>'}
      <div class="cx-h">All feeds</div>
      ${groups
        .map(
          (g) =>
            `<details class="cx-grp"><summary>${esc(g.label)} (${g.children.length})</summary>${Array.from(g.querySelectorAll('option'))
              .map((o) => `<div class="cx-row"><div>${esc(o.textContent ?? o.value)}</div>${keyBtn(o.value)}<span></span><button data-cxk="${esc(o.value)}"${o.disabled ? ' disabled' : ''}>Connect</button></div>`)
              .join('')}</details>`,
        )
        .join('')}
    </div>`;
    // The real Feed / Symbol / inputs and Connect / Disconnect live in the first open window.
    if (!fieldBox.isConnected || hold.contains(fieldBox)) {
      body.querySelector('.cx-slot')!.append(fieldBox);
      body.querySelector('.cx-actions')!.prepend(...[startBtn, stopBtn].filter((b): b is HTMLButtonElement => !!b));
    }
    updateStatus();
  };
  const formOf = (body: HTMLElement) => ({ name: body.querySelector<HTMLInputElement>('[data-cxw="name"]')?.value.trim() ?? '' });
  const current = () => ({ kind: feedSel.value, symbol: symbolEl()?.value.trim() ?? '', tf: tfEl()?.value ?? '' });
  const onWinClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const body = (e.currentTarget as HTMLElement) ?? t.closest('.mini-body');
    const k = t.closest<HTMLElement>('[data-cxk]')?.dataset.cxk;
    if (k) return connect({ kind: k });
    const kk = t.closest<HTMLElement>('[data-cxkey]')?.dataset.cxkey;
    if (kk) return openKeys(kk);
    const s = t.closest<HTMLElement>('[data-cxs]');
    if (s) {
      const list = saved();
      const c = list.find((x) => x.id === s.dataset.id);
      if (!c) return;
      if (s.dataset.cxs === 'connect') return connect(c);
      if (s.dataset.cxs === 'edit') {
        editing = c.id;
        select(c);
        return renderAll();
      }
      if (s.dataset.cxs === 'delete' && confirm(`Delete the saved connection “${c.name}”?`)) {
        write(K_SAVED, list.filter((x) => x.id !== c.id));
        if (editing === c.id) editing = undefined;
        return renderAll();
      }
      return;
    }
    const a = t.closest<HTMLElement>('[data-cxw]')?.dataset.cxw;
    if (a === 'keys') openKeys(feedSel.value);
    else if (a === 'accounts') openTools();
    else if (a === 'save' || a === 'update') {
      const sel = current();
      if (!sel.kind) return;
      const name = formOf(body).name || `${labelOf(sel.kind)}${sel.symbol ? ` · ${sel.symbol}` : ''}`;
      const list = saved();
      if (a === 'update' && editing) {
        const i = list.findIndex((x) => x.id === editing);
        if (i >= 0) list[i] = { ...list[i], name, ...sel };
        editing = undefined;
      } else list.push({ id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, ...sel });
      write(K_SAVED, list);
      renderAll();
    } else if (a === 'cancel') {
      editing = undefined;
      renderAll();
    } else onRecentAction(e);
  };
  const onWinChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.cxw !== 'auto') return;
    auto.checked = el.checked;
    write(K_AUTO, el.checked);
  };
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'connections',
        title: 'Connections',
        build: (body: HTMLElement) => {
          winBodies.add(body);
          renderWin(body);
          body.addEventListener('click', onWinClick);
          body.addEventListener('change', onWinChange);
          return () => {
            winBodies.delete(body);
            body.removeEventListener('click', onWinClick);
            body.removeEventListener('change', onWinChange);
            // Park the form again (next window, or the hidden holder).
            if (body.contains(fieldBox)) {
              hold.append(fieldBox, ...[startBtn, stopBtn].filter((b): b is HTMLButtonElement => !!b));
              for (const b of winBodies) renderWin(b);
            }
          };
        },
      },
    }),
  );
  const openConnections = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'connections' } }));
  group.querySelector('#cxBtn')!.addEventListener('click', openConnections);

  function renderAll(): void {
    // Re-render keeps the form: move it back to the holder first so innerHTML does not destroy it.
    if (!hold.contains(fieldBox)) hold.append(fieldBox, ...[startBtn, stopBtn].filter((b): b is HTMLButtonElement => !!b));
    for (const b of winBodies) renderWin(b);
    if (!menu.hidden) renderMenu();
  }

  // ── Status light ──
  function updateStatus(): void {
    const st = app.feed ? app.status.state : 'stopped';
    const cls = !app.feed || st === 'stopped' ? '' : st === 'live' ? 'live' : st === 'error' ? 'err' : 'wait';
    const age = app.lastTrade ? Math.round((Date.now() - app.lastTrade.ts) / 1000) : undefined;
    const name = app.feed ? `${app.feed.name} · ${app.feed.symbol}` : 'Not connected';
    const first = recents()[0];
    const detail = app.feed
      ? `${st}${app.status.detail ? ` — ${app.status.detail}` : ''}${age !== undefined ? ` · last trade ${age}s ago` : ''}`
      : auto.checked && first
        ? `Auto-connect: ${first.label}`
        : 'Pick a feed below and press Connect.';
    dot.className = `cx-dot ${cls}`;
    cur.textContent = app.feed ? app.feed.symbol : 'off';
    for (const b of winBodies) {
      const d = b.querySelector<HTMLElement>('.cx-status .cx-dot');
      if (d) d.className = `cx-dot ${cls}`;
      const n = b.querySelector('.cx-name');
      const dd = b.querySelector('.cx-detail');
      if (n) n.textContent = name;
      if (dd) dd.textContent = detail;
    }
    group.querySelector<HTMLElement>('#cxBtn')!.title = `Connect — ${name}: ${detail}`;
    const open = document.querySelectorAll('nav.tabs .tab.floated').length;
    panelsBtn.querySelector('.cx-count')!.textContent = open ? String(open) : '';
  }

  // ── Home → Panels ▾: one drill-down menu (category ▸ panel, Indicators ▸ category ▸ indicator) with search ──
  document.body.classList.add('tabs-home');
  const nav = document.querySelector<HTMLElement>('nav.tabs');
  const panels = document.createElement('div');
  panels.className = 'rgroup';
  panels.innerHTML = `<div class="rrow"><button class="rbig" id="cxPanelsBtn" title="Every panel and indicator: pick a category, then the item (it pops out / is added to the chart)"><span>🗂</span>Panels ▾<b class="cx-count"></b></button></div><div class="rcap">Panels & indicators</div>`;
  home.append(panels);
  const panelsBtn = panels.querySelector<HTMLElement>('#cxPanelsBtn')!;
  const openTab = (id: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: `tab:${id}` } }));
  const dd = document.createElement('div');
  dd.className = 'cx-dd';
  dd.hidden = true;
  document.body.append(dd);
  const tabsNow = () => Array.from(nav?.querySelectorAll<HTMLButtonElement>('.tab') ?? []).map((t) => ({ id: t.dataset.tab ?? '', label: t.textContent?.trim() ?? '', open: t.classList.contains('floated') }));
  const tree = (): DdNode[] => {
    const tabs = tabsNow();
    const used = new Set<string>();
    const nodes: DdNode[] = PANEL_GROUPS.map(([label, ic, ids]) => ({
      label,
      ic,
      kids: ids
        .map((id) => tabs.find((t) => t.id === id))
        .filter((t): t is NonNullable<typeof t> => !!t && !used.has(t.id) && !!used.add(t.id))
        .map((t) => ({ label: t.label, act: `tab:${t.id}`, on: t.open })),
    }));
    const rest = tabs.filter((t) => !used.has(t.id));
    if (rest.length) nodes.push({ label: 'More', ic: '⋯', kids: rest.map((t) => ({ label: t.label, act: `tab:${t.id}`, on: t.open })) });
    const mgr = ctx.indicators;
    if (mgr) {
      const active = new Set(mgr.instances.map((i) => i.indicatorId));
      const defs = mgr.allDefs();
      const cats = [...new Set(defs.map((d) => d.category))];
      nodes.push({
        label: 'Indicators',
        ic: '📈',
        kids: cats.map((c) => ({ label: c, kids: defs.filter((d) => d.category === c).map((d) => ({ label: d.name, act: `ind:${d.id}`, on: active.has(d.id), hint: d.short })) })),
      });
    }
    nodes.push({ label: 'Connections', ic: '🔌', act: 'connections' });
    return nodes;
  };
  let path: number[] = [];
  let query = '';
  const renderDd = () => {
    const root = tree();
    const cols: DdNode[][] = [root];
    for (const i of path) {
      const n = cols[cols.length - 1][i];
      if (!n?.kids) break;
      cols.push(n.kids);
    }
    const leaves: Array<{ n: DdNode; trail: string }> = [];
    const walk = (ns: DdNode[], trail: string) => ns.forEach((n) => (n.kids ? walk(n.kids, trail ? `${trail} › ${n.label}` : n.label) : leaves.push({ n, trail })));
    const q = query.trim().toLowerCase();
    if (q) walk(root, '');
    const item = (n: DdNode, ci: number, i: number) =>
      `<button class="cx-ddi${n.on ? ' on' : ''}${n.kids && path[ci] === i ? ' sel' : ''}" ${n.kids ? `data-dd="${ci}:${i}"` : `data-act="${esc(n.act ?? '')}"`} title="${esc(n.hint ? `${n.label} (${n.hint})` : n.label)}">` +
      `<span class="ic">${esc(n.ic ?? (n.on ? '●' : ''))}</span><span class="lb">${esc(n.label)}</span>${n.kids ? `<span class="ar">${n.kids.length} ▸</span>` : n.on ? '<span class="ar">✓</span>' : ''}</button>`;
    dd.innerHTML =
      `<input class="cx-ddq" placeholder="Search panels & indicators…" value="${esc(query)}">` +
      (q
        ? `<div class="cx-ddcols"><div class="cx-ddcol wide">${
            leaves
              .filter(({ n, trail }) => `${n.label} ${n.hint ?? ''} ${trail}`.toLowerCase().includes(q))
              .slice(0, 60)
              .map(({ n, trail }) => item({ ...n, hint: trail }, 0, 0).replace('</span></button>', `</span><span class="tr">${esc(trail)}</span></button>`))
              .join('') || '<div class="cx-ddnone">Nothing found</div>'
          }</div></div>`
        : `<div class="cx-ddcols">${cols.map((c, ci) => `<div class="cx-ddcol">${c.map((n, i) => item(n, ci, i)).join('')}</div>`).join('')}</div>`);
  };
  const placeDd = () => {
    const r = panelsBtn.getBoundingClientRect();
    dd.style.left = `${Math.max(8, Math.min(innerWidth - dd.offsetWidth - 8, r.left))}px`;
    dd.style.top = `${r.bottom + 4}px`;
  };
  panelsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    dd.hidden = !dd.hidden;
    if (dd.hidden) return;
    path = [];
    query = '';
    renderDd();
    placeDd();
    dd.querySelector<HTMLInputElement>('.cx-ddq')?.focus();
  });
  dd.addEventListener('mousedown', (e) => e.stopPropagation());
  const drill = (key: string) => {
    const [ci, i] = key.split(':').map(Number);
    path = [...path.slice(0, ci), i];
    renderDd();
    placeDd();
  };
  dd.addEventListener('mouseover', (e) => {
    const k = (e.target as HTMLElement).closest<HTMLElement>('[data-dd]')?.dataset.dd;
    if (k && !query) {
      const [ci, i] = k.split(':').map(Number);
      if (path[ci] !== i) drill(k);
    }
  });
  dd.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const k = t.closest<HTMLElement>('[data-dd]')?.dataset.dd;
    if (k) return drill(k);
    const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'connections') openConnections();
    else if (act.startsWith('tab:')) openTab(act.slice(4));
    else if (act.startsWith('ind:') && ctx.indicators) {
      const id = act.slice(4);
      if (ctx.indicators.instances.some((x) => x.indicatorId === id)) ctx.indicators.removeIndicator(id);
      else ctx.indicators.add(id);
      app.dirty = true;
      return renderDd(); // stays open: tick several indicators in one go
    }
    dd.hidden = true;
  });
  dd.addEventListener('input', (e) => {
    const q = e.target as HTMLInputElement;
    if (!q.classList.contains('cx-ddq')) return;
    query = q.value;
    const pos = q.selectionStart;
    renderDd();
    const nq = dd.querySelector<HTMLInputElement>('.cx-ddq')!;
    nq.focus();
    nq.setSelectionRange(pos, pos);
  });
  dd.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') dd.hidden = true;
    else if (e.key === 'Enter') dd.querySelector<HTMLElement>('[data-act]')?.click();
  });
  const outsideDd = (e: MouseEvent) => {
    if (!dd.hidden && !(e.target as HTMLElement).closest('#cxPanelsBtn')) dd.hidden = true;
  };
  document.addEventListener('mousedown', outsideDd);
  const renderPanels = () => {
    if (!dd.hidden) renderDd();
    updateStatus();
  };
  // Code that "switches the sidebar" to a tab (tab.click()) now pops that panel out instead.
  const onNav = (e: Event) => {
    const t = (e.target as HTMLElement).closest<HTMLButtonElement>('.tab');
    if (!t?.dataset.tab || t.classList.contains('floated')) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    openTab(t.dataset.tab);
  };
  nav?.addEventListener('click', onNav, true);
  const navObs = nav ? new MutationObserver(renderPanels) : undefined;
  if (nav) navObs!.observe(nav, { childList: true });
  renderPanels();
  const timer = setInterval(updateStatus, 1000);

  // ── Startup: restore the last connection; connect by itself when Auto-connect is on ──
  const last = recents()[0];
  if (last && !app.feed) {
    if (auto.checked) setTimeout(() => !app.feed && connect(last), 1200);
    // Preselect it, so Connect reconnects to it.
    else setTimeout(() => !app.feed && select(last), 600);
  }
  updateStatus();

  return {
    destroy() {
      clearInterval(timer);
      navObs?.disconnect();
      nav?.removeEventListener('click', onNav, true);
      document.body.classList.remove('tabs-home');
      startBtn?.removeEventListener('click', remember, true);
      document.removeEventListener('mousedown', outside);
      group.remove();
      panels.remove();
      menu.remove();
      dd.remove();
      document.removeEventListener('mousedown', outsideDd);
    },
  };
}
