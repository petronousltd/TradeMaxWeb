/**
 * Indicator templates UI (core logic: ./templates.ts, parts: ./templateRegistry.ts).
 *
 *  - Indicators ribbon: a plain "Templates" group ("Templates ▾" menu + "Save template"), kept out of the
 *    overlay dropdowns (ribbonDropdowns KEEP list);
 *  - File ribbon: "Templates…"; keyboard: Ctrl+Shift+T opens the menu;
 *  - menu popover: save current as…, list (name, date, summary, default star), Apply / Merge / ⋯ per row
 *    (rename, duplicate, overwrite, default, per-symbol auto-apply, export, delete), built-in starters,
 *    Import / Export all / Undo apply;
 *  - registers the "views" part (built-in overlay checkboxes + profile select);
 *  - default template applied once on mount; per-symbol templates applied when a feed for that venue/symbol starts.
 *
 * Usage (src/main.ts, after every module that registers a template part, before mountRibbonDropdowns()):
 *   import { mountTemplates } from './ui/templatesMount';
 *   mountTemplates({ app, chart, indicators: indicatorsHandle });
 */
import './templates.css';
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import type { IndicatorsHandle } from './indicatorsMount';
import { ApplyMode, registerTemplatePart, templateParts } from './templateRegistry';
import {
  applyDefaultTemplate,
  ApplyResult,
  BUILTIN_PREFIX,
  BUILTIN_TEMPLATES,
  exportTemplatesJson,
  IndicatorTemplate,
  materializeBuiltin,
  parseTemplatesJson,
  resolveTemplate,
  summarize,
  symbolKey,
  TemplateEngine,
  TemplateStore,
  VIEW_CHECKBOX_IDS,
  VIEW_PROFILES,
} from './templates';

export interface TemplatesHandle {
  store: TemplateStore;
  engine: TemplateEngine;
  /** Opens (or closes) the menu, anchored to an element when given. */
  toggleMenu(anchor?: HTMLElement): void;
  saveCurrent(name: string): IndicatorTemplate;
  apply(id: string, mode?: ApplyMode): ApplyResult | undefined;
  undo(): ApplyResult | undefined;
}

export function mountTemplates(ctx: { app: OrderflowApp; chart: ChartView; indicators?: IndicatorsHandle }): TemplatesHandle {
  const { app } = ctx;
  registerViewsPart(app);
  if (ctx.indicators && !templateParts().has('indicators')) {
    const h = ctx.indicators;
    registerTemplatePart('indicators', { label: 'Library indicators', kind: 'indicators', get: h.getState, apply: h.applyState, count: (s) => (Array.isArray(s) ? s.length : 0) });
  }

  // Desktop app: every save is also written to a file (userData/store-templates.json) — localStorage alone could lose
  // the last templates when the app was closed or killed right after saving.
  const fileStore = (window as unknown as { trademaxDesktop?: { store?: { get(k: string): Promise<string | null>; set(k: string, v: string): Promise<boolean> } } }).trademaxDesktop?.store;
  const store = new TemplateStore(undefined, undefined, fileStore ? (json) => void fileStore.set('templates', json).catch(() => undefined) : undefined);
  const engine = new TemplateEngine(templateParts);
  const log = (text: string, level: 'info' | 'warn' = 'info') => app.pushEvent({ ts: Date.now(), level, text: `[Templates] ${text}` });

  // ── Actions ──
  let msg = { text: '', err: false };
  const say = (text: string, err = false) => {
    msg = { text, err };
  };
  const layoutNote = () => {
    const layout = (document.getElementById('layout') as HTMLSelectElement | null)?.value ?? '1';
    return layout !== '1' ? '\nMulti-chart layout: applied to the main chart (the overlay checkboxes are shared by every chart).' : '';
  };
  const report = (what: string, r: ApplyResult) => {
    const parts = [`${what}.`];
    if (r.skipped.length) parts.push(`Unchanged by merge: ${r.skipped.join(', ')}.`);
    if (r.notes.length) parts.push(r.notes.join('\n'));
    say(parts.join('\n') + layoutNote(), false);
    log(`${what}${r.notes.length ? ` — ${r.notes.join('; ')}` : ''}`, r.notes.length ? 'warn' : 'info');
  };

  const apply = (id: string, mode: ApplyMode = 'replace'): ApplyResult | undefined => {
    const t = resolveTemplate(id, store, templateParts());
    if (!t) {
      say('Template not found', true);
      return undefined;
    }
    const r = engine.apply(t, mode);
    report(`${mode === 'merge' ? 'Merged' : 'Applied'} "${t.name}"`, r);
    return r;
  };
  const undo = (): ApplyResult | undefined => {
    const r = engine.undo();
    if (r) report('Undid the last apply', r);
    else say('Nothing to undo', true);
    return r;
  };
  const saveCurrent = (name: string): IndicatorTemplate => store.create(name, engine.capture());

  const currentSymbolKey = (): string => {
    const feed = app.feed;
    const kind = feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? '';
    const sym = feed?.symbol ?? (document.getElementById('symbol') as HTMLInputElement | null)?.value ?? '';
    return symbolKey(kind, sym);
  };

  // ── Menu ──
  let pop: HTMLDivElement | undefined;
  let anchorEl: HTMLElement | undefined;
  let moreFor: string | undefined;
  let renaming: string | undefined;
  let confirmDel: string | undefined;
  const fileIn = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json', hidden: true });
  document.body.append(fileIn);
  fileIn.addEventListener('change', async () => {
    const f = fileIn.files?.[0];
    fileIn.value = '';
    if (!f) return;
    const parsed = parseTemplatesJson(await f.text(), new Set(templateParts().keys()));
    const added = parsed.templates.length ? store.importTemplates(parsed.templates) : [];
    const lines = [added.length ? `Imported ${added.length} template${added.length === 1 ? '' : 's'}: ${added.map((t) => t.name).join(', ')}` : 'Nothing imported', ...parsed.errors, ...parsed.notes];
    say(lines.join('\n'), !added.length);
    render();
  });

  const closeMenu = () => {
    pop?.remove();
    pop = undefined;
    anchorEl?.classList.remove('open');
    anchorEl = undefined;
    moreFor = renaming = confirmDel = undefined;
  };
  const toggleMenu = (anchor?: HTMLElement) => {
    if (pop) return closeMenu();
    msg = { text: '', err: false };
    anchorEl = anchor;
    anchor?.classList.add('open');
    pop = document.createElement('div');
    pop.className = 'tplPop';
    document.body.append(pop);
    render();
    place();
  };
  const place = () => {
    if (!pop) return;
    const r = anchorEl?.getBoundingClientRect();
    const visible = r && r.width > 0;
    const left = visible ? r.left : (window.innerWidth - pop.offsetWidth) / 2;
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, left))}px`;
    pop.style.top = `${visible ? r.bottom + 2 : 80}px`;
  };
  document.addEventListener('mousedown', (e) => {
    const t = e.target as HTMLElement | null;
    if (!pop || !t) return;
    if (pop.contains(t) || t.closest('.tplBtn')) return;
    closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pop) closeMenu();
  });
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.ctrlKey && e.shiftKey && !e.altKey && (e.code === 'KeyT' || e.key === 'T' || e.key === 't')) {
        e.preventDefault();
        const vis = Array.from(document.querySelectorAll<HTMLElement>('.tplBtn')).find((b) => b.getBoundingClientRect().width > 0);
        toggleMenu(vis);
      }
    },
    true,
  );

  const el = <T extends HTMLElement = HTMLElement>(tag: string, props: Record<string, unknown> = {}, ...kids: Array<Node | string>): T => {
    const n = Object.assign(document.createElement(tag), props) as T;
    n.append(...kids);
    return n;
  };
  const btn = (label: string, title: string, fn: () => void, cls = '') => {
    const b = el<HTMLButtonElement>('button', { textContent: label, title, className: cls });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      try {
        fn();
      } catch (err) {
        say((err as Error).message, true);
      }
      render();
    });
    return b;
  };
  const download = (name: string, text: string) => {
    const a = el<HTMLAnchorElement>('a', { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  const fileName = (name: string) => `${name.replace(/[^\w-]+/g, '_') || 'template'}.trademax-template.json`;
  const fmtDate = (ms: number) => new Date(ms).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  function row(t: IndicatorTemplate): HTMLElement {
    const parts = templateParts();
    const isDefault = store.defaultId === t.id;
    const symKey = currentSymbolKey();
    const bound = store.boundTo(symKey) === t.id;
    const r = el('div', { className: 'tplRow' });
    r.dataset.tpl = t.id;
    const star = btn(isDefault ? '★' : '☆', isDefault ? 'Default template (applied on startup) — click to clear' : 'Set as the default template (applied on startup)', () => {
      store.setDefault(isDefault ? undefined : t.id);
      say(isDefault ? 'No default template' : `"${t.name}" is applied on startup`);
    }, `tplStar${isDefault ? ' on' : ''}`);

    const info = el('div');
    if (renaming === t.id) {
      const input = el<HTMLInputElement>('input', { type: 'text', value: t.name, maxLength: 80 });
      const ok = () => {
        store.rename(t.id, input.value);
        renaming = undefined;
        say(`Renamed to "${store.get(t.id)?.name}"`);
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          try {
            ok();
          } catch (err) {
            say((err as Error).message, true);
          }
          render();
        } else if (e.key === 'Escape') {
          e.stopPropagation();
          renaming = undefined;
          render();
        }
      });
      info.append(el('div', { className: 'tplEdit' }, input, btn('OK', 'Rename', ok, 'primary'), btn('Cancel', '', () => (renaming = undefined))));
      queueMicrotask(() => input.select());
    } else {
      const name = el('div', { className: 'tplName', title: t.name }, t.name);
      if (t.builtin) name.append(el('span', { className: 'tplBadge', textContent: 'built-in' }));
      if (bound) name.append(el('span', { className: 'tplBadge auto', textContent: 'auto', title: `Applied when ${symKey} starts` }));
      const when = t.builtin ? (BUILTIN_TEMPLATES.find((b) => BUILTIN_PREFIX + b.id === t.id)?.description ?? '') : fmtDate(t.updatedAt ?? t.createdAt);
      info.append(name, el('div', { className: 'tplMeta', title: when }, `${when} · ${summarize(t, parts).text}`));
    }

    const acts = el('div', { className: 'tplActs' });
    if (confirmDel === t.id) {
      acts.append(
        btn('Delete', `Delete "${t.name}"`, () => {
          store.remove(t.id);
          confirmDel = undefined;
          say(`Deleted "${t.name}"`);
        }, 'danger'),
        btn('Cancel', '', () => (confirmDel = undefined)),
      );
    } else if (renaming !== t.id) {
      acts.append(
        btn('Apply', 'Replace the current setup with this template', () => apply(t.id, 'replace'), 'primary'),
        btn('Merge', 'Add this template’s indicators and overlays on top of the current setup', () => apply(t.id, 'merge')),
        btn('⋯', 'More actions', () => (moreFor = moreFor === t.id ? undefined : t.id)),
      );
    }
    r.append(star, info, acts);

    if (moreFor === t.id) {
      const m = el('div', { className: 'tplMore' });
      const item = (label: string, fn: () => void, cls = '', disabled = false) => {
        const b = btn(label, '', () => {
          moreFor = undefined;
          fn();
        }, cls);
        b.disabled = disabled;
        m.append(b);
      };
      if (!t.builtin) item('Rename…', () => (renaming = t.id));
      item('Duplicate', () => {
        const d = store.duplicate(t);
        say(`Duplicated as "${d.name}"`);
      });
      if (!t.builtin)
        item('Overwrite with current', () => {
          store.overwrite(t.id, engine.capture());
          say(`"${t.name}" now holds the current setup`);
        });
      item(isDefault ? 'Clear default' : 'Set as default', () => store.setDefault(isDefault ? undefined : t.id));
      item(bound ? `Stop auto-apply for ${symKey}` : `Auto-apply for ${symKey}`, () => {
        store.bindSymbol(symKey, bound ? undefined : t.id);
        say(bound ? `${symKey}: no auto-apply` : `"${t.name}" is applied whenever ${symKey} starts`);
      });
      item('Export…', () => download(fileName(t.name), exportTemplatesJson([t])));
      if (!t.builtin) item('Delete…', () => (confirmDel = t.id), 'danger');
      r.append(m);
    }
    return r;
  }

  function render(): void {
    if (!pop) return;
    const parts = templateParts();
    const head = el('h4', {}, 'Indicator templates', btn('✕', 'Close (Esc)', () => closeMenu()));

    const name = el<HTMLInputElement>('input', { type: 'text', placeholder: 'Template name', maxLength: 80 });
    name.className = 'tplNameIn';
    const doSave = () => {
      const t = saveCurrent(name.value);
      say(`Saved "${t.name}" (${summarize(t, parts).text})`);
    };
    name.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      try {
        doSave();
      } catch (err) {
        say((err as Error).message, true);
      }
      render();
    });
    const save = el('div', { className: 'tplSave' }, name, btn('Save current as…', 'Save everything switched on / configured on the chart (not drawings) as a new template', doSave, 'primary'));

    const mine = el('div', { className: 'tplList' });
    const user = store.list();
    if (user.length) for (const t of user) mine.append(row(t));
    else mine.append(el('div', { className: 'tplEmpty', textContent: 'No saved templates yet — name the current setup above.' }));

    const builtins = el('div', { className: 'tplList' });
    for (const spec of BUILTIN_TEMPLATES) builtins.append(row(materializeBuiltin(spec, parts)));

    const foot = el(
      'div',
      { className: 'tplFoot' },
      btn('Import…', 'Import templates from a JSON file', () => fileIn.click()),
      btn('Export all', 'Download every saved template as one JSON file', () => {
        if (!store.list().length) throw new Error('No saved templates to export');
        download('trademax-templates.json', exportTemplatesJson(store.list()));
      }),
    );
    const undoB = btn('Undo apply', 'Restore the setup from just before the last apply', () => undo());
    undoB.disabled = !engine.canUndo;
    foot.append(undoB);

    const m = el('div', { className: `tplMsg${msg.err ? ' err' : ''}`, textContent: msg.text });
    const note = el('div', { className: 'tplNote', textContent: 'Templates hold indicators, overlays, suites and chart type — never drawings. Ctrl+Shift+T opens this menu.' });
    pop.replaceChildren(head, save, el('h5', {}, 'My templates'), mine, el('h5', {}, 'Built-in (read-only)'), builtins, foot, m, note);
    place();
  }

  // ── Ribbon: Indicators pane group + File pane entry ──
  const rbig = (glyph: string, label: string, title: string, fn: (b: HTMLButtonElement) => void, caret = false) => {
    const b = el<HTMLButtonElement>('button', { className: 'rbig tplBtn', title });
    b.append(el('span', { textContent: glyph }), label);
    if (caret) b.append(el('i', { className: 'tplCaret', textContent: '▾' }));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      fn(b);
    });
    return b;
  };
  const group = (cap: string, ...kids: HTMLElement[]) => el('div', { className: 'rgroup tplGroup' }, el('div', { className: 'rrow' }, ...kids), el('div', { className: 'rcap', textContent: cap }));
  const focusSave = () => queueMicrotask(() => pop?.querySelector<HTMLInputElement>('.tplNameIn')?.focus());

  const indPane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (indPane) {
    const g = group(
      'Templates',
      rbig('▤', 'Templates', 'Indicator templates: apply, merge, manage (Ctrl+Shift+T)', (b) => toggleMenu(b), true),
      rbig('💾', 'Save template', 'Save the current indicators and overlays as a template', (b) => {
        if (!pop) toggleMenu(b);
        focusSave();
      }),
    );
    const groups = Array.from(indPane.querySelectorAll<HTMLElement>(':scope > .rgroup'));
    const fav = groups.find((x) => x.querySelector(':scope > .rcap')?.textContent?.trim() === 'Favourites');
    if (fav) fav.after(g);
    else indPane.prepend(g);
  }
  const filePane = document.querySelector<HTMLElement>('[data-rpane="file"]');
  filePane?.append(group('Indicator templates', rbig('▤', 'Templates…', 'Indicator templates (Ctrl+Shift+T)', (b) => toggleMenu(b))));

  // ── Default template on startup ──
  let defaultApplied = false;
  const applyDefault = () => {
    try {
      const d = applyDefaultTemplate(store, engine, templateParts());
      if (d) {
        defaultApplied = true;
        log(`Default template "${d.template.name}" applied${d.result.notes.length ? ` — ${d.result.notes.join('; ')}` : ''}`, d.result.notes.length ? 'warn' : 'info');
      }
    } catch (e) {
      console.error('[templates] default', e);
    }
  };
  applyDefault();

  // ── Durable file copy: restore templates localStorage lost, seed the file on first run ──
  if (fileStore)
    void fileStore
      .get('templates')
      .then((raw) => {
        const added = store.mergeFrom(raw);
        if (added) {
          log(`Restored ${added} saved template${added === 1 ? '' : 's'} from the backup file`);
          if (!defaultApplied) applyDefault();
          render();
        } else if (!raw && store.list().length) store.saveNow();
      })
      .catch(() => undefined);

  // ── Per-symbol auto-apply: when a feed for a bound venue/symbol starts ──
  let lastFeed = app.feed;
  let lastKey = '';
  setInterval(() => {
    if (app.feed === lastFeed) return;
    lastFeed = app.feed;
    if (!app.feed) return;
    const key = currentSymbolKey();
    if (key === lastKey) return; // same venue/symbol restarted (timeframe change, bridge hello): keep the user's edits
    lastKey = key;
    const id = store.boundTo(key);
    const t = resolveTemplate(id, store, templateParts());
    if (!t) return;
    const r = engine.apply(t, 'replace');
    log(`Auto-applied "${t.name}" for ${key}${r.notes.length ? ` — ${r.notes.join('; ')}` : ''}`, r.notes.length ? 'warn' : 'info');
    if (pop) render();
  }, 1000);

  return { store, engine, toggleMenu, saveCurrent, apply, undo };
}

/** Built-in overlay checkboxes of the Indicators ribbon + the profile select, applied through 'change' events. */
function registerViewsPart(app: OrderflowApp): void {
  const input = (id: string) => document.getElementById(id) as HTMLInputElement | null;
  const profile = () => document.getElementById('profile') as HTMLSelectElement | null;
  const fire = (e: HTMLElement) => e.dispatchEvent(new Event('change', { bubbles: true })); // main.ts → chart.opts; dropdown badges
  registerTemplatePart('views', {
    label: 'Overlay checkboxes',
    kind: 'overlays',
    toggles: { ids: VIEW_CHECKBOX_IDS },
    get: () => {
      const out: Record<string, unknown> = {};
      for (const id of VIEW_CHECKBOX_IDS) out[id] = !!input(id)?.checked;
      out.profile = profile()?.value ?? 'volume';
      return out;
    },
    apply: (st) => {
      const v = (st && typeof st === 'object' ? st : {}) as Record<string, unknown>;
      for (const id of VIEW_CHECKBOX_IDS) {
        const el = input(id);
        if (!el || typeof v[id] !== 'boolean' || el.checked === v[id]) continue;
        el.checked = v[id] as boolean;
        fire(el);
      }
      const p = profile();
      if (p && typeof v.profile === 'string' && (VIEW_PROFILES as readonly string[]).includes(v.profile) && p.value !== v.profile) {
        p.value = v.profile;
        fire(p);
      }
      app.dirty = true;
    },
  });
  // Remember the overlay checkboxes across restarts (they used to reset to the HTML defaults on every launch).
  const VIEWS_KEY = 'trademax.views.v1';
  try {
    const saved = JSON.parse(localStorage.getItem(VIEWS_KEY) ?? 'null') as Record<string, unknown> | null;
    if (saved && typeof saved === 'object')
      for (const id of VIEW_CHECKBOX_IDS) {
        const el = input(id);
        if (el && typeof saved[id] === 'boolean' && el.checked !== saved[id]) {
          el.checked = saved[id] as boolean;
          fire(el);
        }
      }
  } catch {
    /* corrupt / unavailable storage → HTML defaults */
  }
  const saveViews = () => {
    const out: Record<string, boolean> = {};
    for (const id of VIEW_CHECKBOX_IDS) out[id] = !!input(id)?.checked;
    try {
      localStorage.setItem(VIEWS_KEY, JSON.stringify(out));
    } catch {
      /* storage unavailable */
    }
  };
  for (const id of VIEW_CHECKBOX_IDS) input(id)?.addEventListener('change', saveViews);
}
