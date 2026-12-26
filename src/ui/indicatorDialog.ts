/**
 * TradingView-like indicator UI (HTML, no framework):
 *  - "Indicators" dialog: search, categories, favourites (★), click to add; a "Custom" category with
 *    New / Upload / Edit / Export / Delete for user scripts.
 *  - Per-instance settings dialog: inputs, output colours / widths / visibility, levels, fills.
 *  - Code editor for custom indicators (textarea, Test / Save).
 *  - Legend rows (name, inputs, values at the hovered bar, 👁 / ⚙ / ✕).
 */
import { CATEGORIES, Category, IndicatorDef, Inputs } from '../indicators/library';
import { IndicatorInstance, IndicatorManager, defaultStyle } from '../indicators/manager';
import { compileCustom, CUSTOM_TEMPLATE, CustomKind, JSON_TEMPLATE } from '../indicators/custom';
import { fmtVal } from './indicatorPanes';
import { timeframeBadge } from './timeframeBadges';
import { timeframeForIndicator } from './timeframeGuide';

const SECURITY_NOTE = 'Custom .js indicators run in an isolated worker: no access to the page, storage, network, orders or the desktop bridge. A script that runs too long is stopped. Still, load only code you understand.';

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: Array<Node | string>): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids);
  return el;
}

/** Modal shell: backdrop + box; Esc / backdrop click closes. Returns the box and a close function. */
function modal(title: string, cls = ''): { box: HTMLDivElement; body: HTMLDivElement; foot: HTMLDivElement; close: () => void } {
  const back = h('div', { class: 'indModalBack' });
  const box = h('div', { class: `indModal ${cls}`, role: 'dialog', 'aria-label': title });
  const head = h('div', { class: 'indModalHead' }, h('span', { text: title }));
  const x = h('button', { class: 'indX', title: 'Close', text: '✕' });
  head.append(x);
  const body = h('div', { class: 'indModalBody' });
  const foot = h('div', { class: 'indModalFoot' });
  box.append(head, body, foot);
  back.append(box);
  document.body.append(back);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };
  const close = () => {
    back.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  x.addEventListener('click', close);
  back.addEventListener('mousedown', (e) => {
    if (e.target === back) close();
  });
  document.addEventListener('keydown', onKey, true);
  return { box, body, foot, close };
}

function errorBox(errors: string[]): HTMLElement {
  return h('div', { class: 'indErrors' }, ...errors.map((e) => h('div', { text: e })));
}

/** Shows a simple message dialog (used for upload/validation errors). */
export function showErrors(title: string, errors: string[]): void {
  const m = modal(title, 'small');
  m.body.append(errorBox(errors));
  const ok = h('button', { class: 'primary', text: 'OK' });
  ok.addEventListener('click', m.close);
  m.foot.append(ok);
}

function download(name: string, text: string, type = 'text/javascript'): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── Indicators dialog ───────────────────────────────────────────────────────

type View = 'Favourites' | 'All' | Category;

/**
 * Panel-style indicators (their own mount, settings and pane — e.g. Stops Tracker) listed in the Indicators dialog
 * next to the library: they show up in search, favourites and their category; clicking one turns it on.
 */
export interface IndicatorLauncher {
  id: string;
  name: string;
  category: Category;
  doc: string;
  placement: 'overlay' | 'pane';
  /** Extra search words. */
  keywords?: string;
  open(): void;
}
const launchers: IndicatorLauncher[] = [];
export function registerIndicatorLauncher(l: IndicatorLauncher): void {
  const i = launchers.findIndex((x) => x.id === l.id);
  if (i >= 0) launchers[i] = l;
  else launchers.push(l);
}

export function openIndicatorsDialog(mgr: IndicatorManager, initial: View = 'All'): void {
  const m = modal('Indicators', 'wide');
  let view: View = initial;
  const search = h('input', { type: 'search', class: 'indSearch', placeholder: 'Search (e.g. RSI, bands, delta)…' }) as HTMLInputElement;
  const side = h('div', { class: 'indSide' });
  const list = h('div', { class: 'indList' });
  const toast = h('div', { class: 'indToast' });
  m.body.append(search, h('div', { class: 'indCols' }, side, list), toast);
  m.box.classList.add('indDialog');

  const flash = (msg: string) => {
    toast.textContent = msg;
    toast.classList.add('on');
    setTimeout(() => toast.classList.remove('on'), 1400);
  };

  const renderSide = () => {
    side.replaceChildren();
    for (const v of ['Favourites', 'All', ...CATEGORIES] as View[]) {
      const b = h('button', { class: `indCat${v === view ? ' active' : ''}`, text: v === 'Favourites' ? '★ Favourites' : v === 'Custom' ? '{ } Custom' : v });
      b.addEventListener('click', () => {
        view = v;
        search.value = '';
        renderSide();
        renderList();
      });
      side.append(b);
    }
  };

  const renderList = () => {
    list.replaceChildren();
    const q = search.value.trim().toLowerCase();
    if (view === 'Custom' && !q) {
      const bar = h('div', { class: 'indCustomBar' });
      const nw = h('button', { text: '+ New indicator' });
      nw.addEventListener('click', () => openCodeEditor(mgr, { source: CUSTOM_TEMPLATE, kind: 'js' }, () => renderList()));
      const up = h('button', { text: '⤒ Upload .js / .json' });
      up.addEventListener('click', () => uploadIndicatorFile(mgr, () => renderList()));
      bar.append(nw, up);
      list.append(h('div', { class: 'indWarn', text: '⚠ ' + SECURITY_NOTE }), bar);
      for (const src of mgr.custom.list()) {
        const res = mgr.custom.result(src.id);
        const row = h('div', { class: 'indRow custom' });
        const name = h('span', { class: 'indName', text: src.name });
        const tag = h('span', { class: 'indTag', text: res?.def ? res.def.placement : res ? 'error' : 'loading…' });
        const add = h('button', { class: 'indSmall', text: 'Add', title: 'Add to chart' });
        const edit = h('button', { class: 'indSmall', text: '✎', title: 'Edit code' });
        const exp = h('button', { class: 'indSmall', text: '⬇', title: 'Export' });
        const del = h('button', { class: 'indSmall', text: '🗑', title: 'Delete' });
        add.disabled = !res?.def;
        add.addEventListener('click', () => {
          if (mgr.add(src.id)) flash(`Added ${src.name}`);
        });
        edit.addEventListener('click', () => openCodeEditor(mgr, { source: src.source, kind: src.kind, replaceId: src.id }, () => renderList()));
        exp.addEventListener('click', () => download(`${src.id.replace(/^custom:/, '')}.${src.kind}`, src.source, src.kind === 'json' ? 'application/json' : 'text/javascript'));
        del.addEventListener('click', () => {
          if (!confirm(`Delete custom indicator "${src.name}"? Its instances are removed from the chart.`)) return;
          mgr.removeIndicator(src.id);
          mgr.custom.remove(src.id);
          renderList();
        });
        row.append(name, tag, add, edit, exp, del);
        if (res && !res.def) row.title = res.errors.join('\n');
        list.append(row);
      }
      if (!mgr.custom.list().length) list.append(h('div', { class: 'muted indEmpty', text: 'No custom indicators yet — start from the template or upload a file.' }));
      return;
    }
    let defs = mgr.allDefs();
    let ls = [...launchers];
    if (q) {
      defs = defs.filter((d) => `${d.name} ${d.short} ${d.id} ${d.category}`.toLowerCase().includes(q));
      ls = ls.filter((l) => `${l.name} ${l.id} ${l.category} ${l.keywords ?? ''}`.toLowerCase().includes(q));
    } else if (view === 'Favourites') {
      defs = defs.filter((d) => mgr.favourites.has(d.id));
      ls = ls.filter((l) => mgr.favourites.has(l.id));
    } else if (view !== 'All') {
      defs = defs.filter((d) => d.category === view);
      ls = ls.filter((l) => l.category === view);
    }
    const rows: Array<{ name: string; el: HTMLElement }> = [...defs.map((d) => ({ name: d.name, el: defRow(d) })), ...ls.map((l) => ({ name: l.name, el: launcherRow(l) }))];
    rows.sort((a, b) => a.name.localeCompare(b.name));
    for (const r of rows) list.append(r.el);
    if (!rows.length) list.append(h('div', { class: 'muted indEmpty', text: view === 'Favourites' ? 'Star (★) indicators to keep them here and in the ribbon.' : 'Nothing found.' }));
  };

  const defRow = (d: IndicatorDef) => {
    const row = h('div', { class: 'indRow', title: d.doc });
    const star = h('button', { class: `indStar${mgr.favourites.has(d.id) ? ' on' : ''}`, text: '★', title: 'Favourite' });
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      mgr.toggleFavourite(d.id);
      star.classList.toggle('on', mgr.favourites.has(d.id));
    });
    row.append(star, h('span', { class: 'indName', text: d.name }), h('span', { class: 'indTag', text: d.category }), h('span', { class: 'indTag dim', text: d.placement === 'overlay' ? 'on chart' : 'pane' }), timeframeBadge(timeframeForIndicator(d.id, d.name, d.doc)));
    row.addEventListener('click', () => {
      if (mgr.add(d.id)) flash(`Added ${d.name}`);
    });
    return row;
  };

  const launcherRow = (l: IndicatorLauncher) => {
    const row = h('div', { class: 'indRow', title: l.doc });
    const star = h('button', { class: `indStar${mgr.favourites.has(l.id) ? ' on' : ''}`, text: '★', title: 'Favourite' });
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      mgr.toggleFavourite(l.id);
      star.classList.toggle('on', mgr.favourites.has(l.id));
    });
    row.append(star, h('span', { class: 'indName', text: l.name }), h('span', { class: 'indTag', text: l.category }), h('span', { class: 'indTag dim', text: l.placement === 'overlay' ? 'on chart' : 'pane' }), timeframeBadge(timeframeForIndicator(l.id, l.name, l.doc)));
    row.addEventListener('click', () => {
      l.open();
      flash(`Added ${l.name}`);
    });
    return row;
  };

  search.addEventListener('input', renderList);
  renderSide();
  renderList();
  setTimeout(() => search.focus(), 0);
  const done = h('button', { class: 'primary', text: 'Done' });
  done.addEventListener('click', m.close);
  m.foot.append(h('span', { class: 'muted', text: `${mgr.allDefs().length} indicators · click a row to add` }), done);
}

// ── Settings dialog ─────────────────────────────────────────────────────────

/** Converts any CSS colour to #rrggbb for <input type=color> (alpha is kept separately). */
function toHex(c: string): { hex: string; alpha: number } {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(c);
  if (m) return { hex: `#${m[1]}`, alpha: m[2] ? parseInt(m[2], 16) / 255 : 1 };
  const r = /^rgba?\(([^)]+)\)$/i.exec(c);
  if (r) {
    const p = r[1].split(',').map((x) => parseFloat(x));
    const hx = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    return { hex: `#${hx(p[0])}${hx(p[1])}${hx(p[2])}`, alpha: p[3] ?? 1 };
  }
  return { hex: '#2962ff', alpha: 1 };
}
function fromHex(hex: string, alpha: number): string {
  if (alpha >= 0.999) return hex;
  return `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${alpha})`;
}

export function openSettingsDialog(mgr: IndicatorManager, instId: string): void {
  const inst = mgr.get(instId);
  const def = inst && mgr.defOf(inst.indicatorId);
  if (!inst || !def) return;
  const m = modal(`${def.name} — settings`);
  const inputs: Inputs = { ...inst.inputs };
  const style = JSON.parse(JSON.stringify(inst.style)) as IndicatorInstance['style'];
  let visible = inst.visible;

  const render = () => {
    m.body.replaceChildren();
    if (inst.error) m.body.append(errorBox([inst.error]));
    if (def.inputs.length) m.body.append(h('h4', { text: 'Inputs' }));
    const grid = h('div', { class: 'indForm' });
    for (const i of def.inputs) {
      let field: HTMLInputElement | HTMLSelectElement;
      if (i.type === 'select' || i.type === 'source') {
        field = h('select') as HTMLSelectElement;
        for (const o of i.options ?? []) field.append(h('option', { value: o, text: o }));
        field.value = String(inputs[i.id]);
        field.addEventListener('change', () => (inputs[i.id] = field.value));
      } else if (i.type === 'bool') {
        const cb = h('input', { type: 'checkbox' }) as HTMLInputElement;
        cb.checked = Boolean(inputs[i.id]);
        cb.addEventListener('change', () => (inputs[i.id] = cb.checked));
        field = cb;
      } else {
        const nf = h('input', { type: 'number' }) as HTMLInputElement;
        if (i.min !== undefined) nf.min = String(i.min);
        if (i.max !== undefined) nf.max = String(i.max);
        nf.step = String(i.step ?? (i.type === 'int' ? 1 : 'any'));
        nf.value = String(inputs[i.id]);
        nf.addEventListener('change', () => (inputs[i.id] = Number(nf.value)));
        field = nf;
      }
      grid.append(h('label', { text: i.label }), field);
    }
    m.body.append(grid, h('h4', { text: 'Style' }));
    const sg = h('div', { class: 'indForm style' });
    for (const o of def.outputs) {
      const s = style.outputs[o.id];
      if (!s) continue;
      const vis = h('input', { type: 'checkbox' }) as HTMLInputElement;
      vis.checked = s.visible;
      vis.addEventListener('change', () => (s.visible = vis.checked));
      const { hex, alpha } = toHex(s.color);
      const col = h('input', { type: 'color', value: hex }) as HTMLInputElement;
      col.addEventListener('input', () => (s.color = fromHex(col.value, alpha)));
      const w = h('select') as HTMLSelectElement;
      for (const k of [1, 2, 3, 4]) w.append(h('option', { value: String(k), text: `${k}px` }));
      w.value = String(Math.min(4, Math.max(1, Math.round(s.width))));
      w.addEventListener('change', () => (s.width = Number(w.value)));
      sg.append(h('label', {}, vis, ` ${o.title}`), h('span', { class: 'indInline' }, col, w));
    }
    m.body.append(sg);
    const extras = h('div', { class: 'indChecks' });
    const chk = (label: string, get: () => boolean, set: (v: boolean) => void) => {
      const cb = h('input', { type: 'checkbox' }) as HTMLInputElement;
      cb.checked = get();
      cb.addEventListener('change', () => set(cb.checked));
      extras.append(h('label', {}, cb, ` ${label}`));
    };
    if (def.levels?.length) chk(`Levels (${def.levels.map((l) => l.value).join(', ')})`, () => style.showLevels, (v) => (style.showLevels = v));
    if (def.fills?.length || def.draw) chk('Background fills', () => style.showFills, (v) => (style.showFills = v));
    chk('Visible', () => visible, (v) => (visible = v));
    m.body.append(extras, h('details', {}, h('summary', { text: 'Formula' }), h('div', { class: 'indDoc', text: def.doc })));
  };
  render();

  const defaults = h('button', { text: 'Defaults' });
  defaults.addEventListener('click', () => {
    for (const i of def.inputs) inputs[i.id] = i.default;
    Object.assign(style, defaultStyle(def));
    render();
  });
  const cancel = h('button', { text: 'Cancel' });
  cancel.addEventListener('click', m.close);
  const ok = h('button', { class: 'primary', text: 'OK' });
  ok.addEventListener('click', () => {
    mgr.update(instId, { inputs, style, visible });
    m.close();
  });
  m.foot.append(defaults, h('span', { class: 'grow' }), cancel, ok);
}

// ── Custom code editor / upload ─────────────────────────────────────────────

export function openCodeEditor(mgr: IndicatorManager, init: { source: string; kind: CustomKind; replaceId?: string }, onSaved?: () => void): void {
  const m = modal(init.replaceId ? `Edit ${init.replaceId.replace(/^custom:/, '')}` : 'New custom indicator', 'wide');
  let kind: CustomKind = init.kind;
  const warn = h('div', { class: 'indWarn', text: '⚠ ' + SECURITY_NOTE });
  const kindSel = h('select') as HTMLSelectElement;
  kindSel.append(h('option', { value: 'js', text: 'JavaScript (.js)' }), h('option', { value: 'json', text: 'JSON formulas (.json)' }));
  kindSel.value = kind;
  const tpl = h('button', { text: 'Insert template' });
  const ta = h('textarea', { class: 'indCode', spellcheck: 'false' }) as HTMLTextAreaElement;
  ta.value = init.source;
  const msg = h('div', { class: 'indMsg' });
  kindSel.addEventListener('change', () => (kind = kindSel.value as CustomKind));
  tpl.addEventListener('click', () => {
    if (ta.value.trim() && !confirm('Replace the editor content with the template?')) return;
    ta.value = kind === 'json' ? JSON_TEMPLATE : CUSTOM_TEMPLATE;
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = ta.selectionStart;
      ta.setRangeText('  ', s, ta.selectionEnd, 'end');
    }
  });
  m.body.append(warn, h('div', { class: 'indInline' }, kindSel, tpl), ta, msg);

  const show = (ok: boolean, lines: string[]) => {
    msg.className = `indMsg ${ok ? 'ok' : 'bad'}`;
    msg.replaceChildren(...lines.map((l) => h('div', { text: l })));
  };
  const test = h('button', { text: 'Test' });
  test.addEventListener('click', async () => {
    test.disabled = true;
    const r = await compileCustom(ta.value, kind);
    r.dispose();
    test.disabled = false;
    if (!r.def) return show(false, r.errors);
    if (r.testError) return show(false, [`Test run failed: ${r.testError}`]);
    show(true, [`OK — "${r.def.name}" (${r.def.placement}), outputs: ${r.def.outputs.map((o) => o.id).join(', ')}. Test run on 300 synthetic bars passed.`]);
  });
  const save = h('button', { class: 'primary', text: 'Save' });
  save.addEventListener('click', async () => {
    save.disabled = true;
    const r = await mgr.custom.save(ta.value, kind, init.replaceId);
    save.disabled = false;
    if (!r.def) return show(false, r.errors);
    if (init.replaceId && init.replaceId !== r.def.id) mgr.removeIndicator(init.replaceId);
    mgr.invalidateIndicator(r.def.id);
    if (!init.replaceId && !mgr.instances.some((i) => i.indicatorId === r.def!.id)) mgr.add(r.def.id);
    onSaved?.();
    m.close();
  });
  const exp = h('button', { text: 'Export' });
  exp.addEventListener('click', () => download(`indicator.${kind}`, ta.value, kind === 'json' ? 'application/json' : 'text/javascript'));
  const cancel = h('button', { text: 'Cancel' });
  cancel.addEventListener('click', m.close);
  m.foot.append(test, exp, h('span', { class: 'grow' }), cancel, save);
}

/** File picker → validate → save (+ add to chart). Invalid files open in the editor with the errors. */
export function uploadIndicatorFile(mgr: IndicatorManager, onDone?: () => void): void {
  const input = h('input', { type: 'file', accept: '.js,.json,.mjs,.txt,application/javascript,application/json' }) as HTMLInputElement;
  input.style.display = 'none';
  document.body.append(input);
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    if (file.size > 512 * 1024) return showErrors('Upload failed', ['File is larger than 512 KB.']);
    const text = await file.text();
    const kind: CustomKind = /\.json$/i.test(file.name) || /^\s*\{/.test(text) ? 'json' : 'js';
    if (!confirm(`Load "${file.name}"?\n\n${SECURITY_NOTE}`)) return;
    const r = await mgr.custom.save(text, kind);
    if (!r.def) {
      openCodeEditor(mgr, { source: text, kind });
      showErrors(`"${file.name}" is not a valid indicator`, r.errors);
      return;
    }
    mgr.invalidateIndicator(r.def.id);
    if (!mgr.instances.some((i) => i.indicatorId === r.def!.id)) mgr.add(r.def.id);
    onDone?.();
  });
  input.click();
}

// ── Legend rows ─────────────────────────────────────────────────────────────

export function inputsSummary(def: IndicatorDef, inst: IndicatorInstance): string {
  const vals = def.inputs.filter((i) => i.type !== 'bool').map((i) => String(inst.inputs[i.id]));
  return vals.length ? ` ${vals.join(' ')}` : '';
}

/**
 * Legend row: name + inputs, one value span per visible output (data-out), and eye / gear / close buttons.
 * Values are filled by `updateLegendValues`.
 */
export function legendRow(mgr: IndicatorManager, inst: IndicatorInstance, onSettings: (id: string) => void): HTMLElement {
  const def = mgr.defOf(inst.indicatorId);
  const row = h('div', { class: `indLegRow${inst.visible ? '' : ' off'}`, 'data-inst': inst.id });
  const name = h('span', { class: 'indLegName', text: def ? `${def.short}${inputsSummary(def, inst)}` : `${inst.indicatorId} (missing)` });
  name.title = def?.name ?? 'Definition not found (deleted custom indicator?)';
  name.addEventListener('dblclick', () => onSettings(inst.id));
  row.append(name);
  if (inst.error) row.append(h('span', { class: 'indLegErr', text: '⚠', title: inst.error }));
  const vals = h('span', { class: 'indLegVals' });
  if (def)
    for (const o of def.outputs) {
      if (!inst.style.outputs[o.id]?.visible) continue;
      const s = h('span', { 'data-out': o.id, text: '' });
      s.style.color = inst.style.outputs[o.id].color;
      vals.append(s);
    }
  const btn = (txt: string, title: string, fn: () => void) => {
    const b = h('button', { class: 'indLegBtn', text: txt, title });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      fn();
    });
    return b;
  };
  row.append(
    vals,
    h(
      'span',
      { class: 'indLegBtns' },
      btn(inst.visible ? '👁' : '◌', inst.visible ? 'Hide' : 'Show', () => mgr.update(inst.id, { visible: !inst.visible })),
      btn('⚙', 'Settings', () => onSettings(inst.id)),
      btn('✕', 'Remove', () => mgr.remove(inst.id)),
    ),
  );
  return row;
}

/** Writes values at `index` into every legend row under `root`. */
export function updateLegendValues(mgr: IndicatorManager, root: HTMLElement, index: number): void {
  for (const row of root.querySelectorAll<HTMLElement>('.indLegRow')) {
    const inst = mgr.get(row.dataset.inst ?? '');
    if (!inst) continue;
    const out = inst.visible ? mgr.result(inst.id) : undefined;
    const def = mgr.defOf(inst.indicatorId);
    for (const s of row.querySelectorAll<HTMLElement>('[data-out]')) {
      const id = s.dataset.out!;
      const o = def?.outputs.find((x) => x.id === id);
      const off = o?.offset ? Math.round(o.offset(inst.inputs)) : 0;
      const v = out?.[id]?.[index - off];
      const txt = v === undefined ? '' : fmtVal(v, def?.placement === 'overlay');
      if (s.textContent !== txt) s.textContent = txt;
    }
  }
}
