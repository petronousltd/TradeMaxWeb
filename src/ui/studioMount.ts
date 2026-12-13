import type { OrderflowApp } from '../app';
import { CommandStack } from '../drawing/history';
import {
  addLayer,
  addScene,
  defaultDoc,
  duplicateLayer,
  hitTest,
  LAYER_LABELS,
  Layer,
  LayerKind,
  makeLayer,
  moveLayer,
  moveScene,
  normalizeDoc,
  OutputFormat,
  OUTPUTS,
  removeLayer,
  removeScene,
  renameScene,
  Scene,
  sceneById,
  snap,
  StudioDoc,
  TRANSITIONS,
  TransitionKind,
  updateLayer,
} from '../studio/studioModel';
import { drawProgram, drawScene, RenderSources } from '../studio/studioRender';
import { askText } from './askText';
import { pickRecMime, recordBitrate, webcam } from './webcamMount';

/**
 * Live Studio (Home / Tools → Studio, or 🎬 on the webcam): build scenes from layers — camera, chart, DOM ladder,
 * text, images / logos, live price ticker, lower thirds, countdown / clock, colour or gradient backgrounds — and
 * switch them on air with transitions (cut, fade, slide, zoom, wipe).
 *
 * Studio mode: the left monitor is the PREVIEW (the scene you edit), the right one is the PROGRAM (what viewers see).
 * "Go live" sends the preview to program with the chosen transition. Program output: a clean window to capture in
 * OBS / Streamlabs / TikTok LIVE Studio, and recording to MP4 with the microphone.
 *
 * Everything is undoable (Ctrl+Z / Ctrl+Y): layer moves and resizes, every property, adding / removing / reordering
 * layers and scenes, output and transition settings. Scenes save automatically; export / import a scene collection
 * as a file. Hotkeys: 1–9 preview a scene, Enter takes it live, Ctrl+Alt+1–9 puts a scene on air at once (also with
 * the Studio closed), Delete removes the selected layer, Ctrl+D duplicates it, arrows nudge (Shift = 10×).
 */

const KEY = 'trademax.studio.v1';

const CSS = `
.lvs{position:fixed;inset:14px;z-index:2800;display:flex;flex-direction:column;background:#0b1018;border:1px solid #2a3446;border-radius:12px;
  box-shadow:0 20px 60px rgba(0,0,0,.6);color:#e8edf5;font:12px 'Segoe UI',system-ui,sans-serif;overflow:hidden}
.lvs[hidden]{display:none}
.lvs button{background:#1b2433;border:1px solid #2f3b50;color:#e8edf5;border-radius:6px;height:26px;padding:0 8px;cursor:pointer;font:inherit;white-space:nowrap}
.lvs button:hover:not(:disabled){background:#26324a}.lvs button:disabled{opacity:.4;cursor:default}
.lvs button.live{background:#b71c1c;border-color:#ef5350;font-weight:700}
.lvs select,.lvs input[type=text],.lvs input[type=number],.lvs textarea{background:#111824;border:1px solid #2f3b50;color:#e8edf5;border-radius:6px;height:26px;font:inherit;box-sizing:border-box}
.lvs textarea{height:54px;resize:vertical;width:100%;padding:4px}
.lvs input[type=color]{width:34px;height:24px;padding:0;border:1px solid #2f3b50;background:none;border-radius:4px}
.lvs input[type=range]{accent-color:#42a5f5}
.lvs-top{display:flex;gap:6px;align-items:center;padding:8px 10px;border-bottom:1px solid #1f2836;flex-wrap:wrap}
.lvs-top .lvs-title{font-weight:700;font-size:14px;margin-right:6px}
.lvs-sep{width:1px;height:22px;background:#2a3446;margin:0 2px}
.lvs-body{flex:1;min-height:0;display:grid;grid-template-columns:minmax(180px,220px) minmax(0,1fr) minmax(230px,300px)}
@media (max-width:1300px){.lvs-body{grid-template-columns:180px minmax(0,1fr) 240px}}
.lvs-col{border-right:1px solid #1f2836;overflow:auto;padding:8px;display:flex;flex-direction:column;gap:6px}
.lvs-col:last-child{border-right:0;border-left:1px solid #1f2836}
.lvs-col h4{margin:6px 0 2px;font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:#8d96aa}
.lvs-scenes,.lvs-layers{display:flex;flex-direction:column;gap:3px}
.lvs-row{display:flex;align-items:center;gap:4px;padding:5px 6px;border-radius:6px;background:#111824;border:1px solid transparent;cursor:pointer}
.lvs-row:hover{border-color:#2f3b50}.lvs-row.sel{border-color:#42a5f5;background:#14233a}
.lvs-row .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lvs-row .hk{color:#8d96aa;font-size:10px;min-width:12px}
.lvs-row .on{background:#b71c1c;color:#fff;border-radius:3px;padding:0 5px;font-size:10px;font-weight:700}
.lvs-row button{height:20px;min-width:20px;padding:0 4px;font-size:11px;background:transparent;border-color:transparent}
.lvs-row button:hover{border-color:#2f3b50}
.lvs-row.dim .nm{opacity:.45}
.lvs-row [data-sa]{display:none}.lvs-row:hover [data-sa]{display:inline-block}
.lvs-adds button{white-space:normal;height:auto;min-height:26px;line-height:1.2;padding:4px 6px}
.lvs-adds{display:grid;grid-template-columns:1fr 1fr;gap:4px}
.lvs-center{display:flex;flex-direction:column;min-width:0;min-height:0;padding:10px;gap:8px;overflow:hidden}
.lvs-mons{flex:1;min-height:0;display:flex;gap:12px;align-items:center;justify-content:center}
.lvs-mons.col{flex-direction:column}
.lvs-mons.col .lvs-go{flex-direction:row}
.lvs-mon{display:flex;flex-direction:column;gap:4px;flex:0 0 auto}
.lvs-mon .lab{display:flex;justify-content:space-between;color:#8d96aa;font-size:11px;letter-spacing:.5px}
.lvs-mon .lab b{color:#e8edf5}.lvs-mon.prog .lab b{color:#ef5350}
.lvs-screen{position:relative;width:100%;background:#000;border:2px solid #2a3446;border-radius:6px;overflow:hidden;box-sizing:border-box}
.lvs-mon.prog .lvs-screen{border-color:#b71c1c}
/* Canvases fill the monitor absolutely: their pixel size must never feed back into the layout. */
.lvs-screen canvas{position:absolute;inset:0;display:block;width:100%;height:100%}
.lvs-screen canvas.ov{cursor:default;touch-action:none}
.lvs-go{display:flex;flex-direction:column;gap:6px;align-items:center}
.lvs-go button.live{height:40px;padding:0 16px;font-size:13px}
.lvs-hint{color:#8d96aa;font-size:11px;line-height:1.45;margin:4px 0}
.lvs-insp label{display:flex;align-items:center;justify-content:space-between;gap:6px;margin:3px 0}
.lvs-insp label>span{color:#b8c2d3;flex:0 0 96px}
.lvs-insp label>input[type=text],.lvs-insp label>select,.lvs-insp label>input[type=number]{flex:1;min-width:0}
.lvs-insp label>input[type=range]{flex:1}
.lvs-insp .grid4{display:grid;grid-template-columns:repeat(4,1fr);gap:4px}
.lvs-insp .grid4 input{width:100%}
.lvs-insp .grid4 small{color:#8d96aa;display:block;text-align:center}
.lvs-msg{color:#ffb74d}
.lvs-open-btn.on{background:rgba(66,165,245,.22)!important;border-radius:6px}
`;

type Field =
  | { k: string; label: string; t: 'text' | 'textarea' | 'color' | 'check' | 'file' }
  | { k: string; label: string; t: 'range' | 'number'; min: number; max: number; step: number }
  | { k: string; label: string; t: 'select'; opts: Array<[string, string]> };

const KIND_FIELDS: Record<LayerKind, Field[]> = {
  camera: [
    { k: 'p.shape', label: 'Shape', t: 'select', opts: [['rect', 'Rectangle'], ['rounded', 'Rounded'], ['circle', 'Circle']] },
    { k: 'p.mirror', label: 'Mirror', t: 'check' },
    { k: 'p.zoom', label: 'Zoom', t: 'range', min: 1, max: 4, step: 0.05 },
    { k: 'p.key', label: 'Green screen', t: 'check' },
    { k: 'p.keyColor', label: 'Key colour', t: 'color' },
    { k: 'p.keyTol', label: 'Tolerance', t: 'range', min: 5, max: 150, step: 1 },
  ],
  chart: [{ k: 'p.source', label: 'Source', t: 'select', opts: [['chart', 'Main chart'], ['dom', 'DOM ladder']] }],
  text: [
    { k: 'p.text', label: 'Text', t: 'textarea' },
    { k: 'p.size', label: 'Size', t: 'range', min: 12, max: 300, step: 1 },
    { k: 'p.color', label: 'Colour', t: 'color' },
    { k: 'p.bold', label: 'Bold', t: 'check' },
    { k: 'p.italic', label: 'Italic', t: 'check' },
    { k: 'p.outline', label: 'Outline', t: 'check' },
    { k: 'p.align', label: 'Align', t: 'select', opts: [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']] },
    { k: 'p.bg', label: 'Background', t: 'color' },
    { k: 'p.bgOpacity', label: 'Bg opacity', t: 'range', min: 0, max: 1, step: 0.01 },
  ],
  image: [
    { k: 'p.src', label: 'Image', t: 'file' },
    { k: 'p.fit', label: 'Fit', t: 'select', opts: [['contain', 'Fit inside'], ['cover', 'Fill (crop)'], ['stretch', 'Stretch']] },
  ],
  ticker: [
    { k: 'p.showSymbol', label: 'Symbol', t: 'check' },
    { k: 'p.showPrice', label: 'Price', t: 'check' },
    { k: 'p.showChange', label: 'Change %', t: 'check' },
    { k: 'p.size', label: 'Size', t: 'range', min: 12, max: 120, step: 1 },
    { k: 'p.color', label: 'Colour', t: 'color' },
    { k: 'p.bg', label: 'Background', t: 'color' },
    { k: 'p.bgOpacity', label: 'Bg opacity', t: 'range', min: 0, max: 1, step: 0.01 },
  ],
  lowerThird: [
    { k: 'p.title', label: 'Title', t: 'text' },
    { k: 'p.subtitle', label: 'Subtitle', t: 'text' },
    { k: 'p.size', label: 'Size', t: 'range', min: 16, max: 120, step: 1 },
    { k: 'p.accent', label: 'Accent', t: 'color' },
    { k: 'p.bg', label: 'Background', t: 'color' },
    { k: 'p.animate', label: 'Slide in', t: 'check' },
  ],
  countdown: [
    { k: 'p.mode', label: 'Mode', t: 'select', opts: [['countdown', 'Countdown'], ['stopwatch', 'Stopwatch'], ['clock', 'Clock']] },
    { k: 'p.minutes', label: 'Minutes', t: 'number', min: 0, max: 600, step: 0.5 },
    { k: 'p.label', label: 'Label', t: 'text' },
    { k: 'p.size', label: 'Size', t: 'range', min: 16, max: 300, step: 1 },
    { k: 'p.color', label: 'Colour', t: 'color' },
    { k: 'p.bg', label: 'Background', t: 'color' },
    { k: 'p.bgOpacity', label: 'Bg opacity', t: 'range', min: 0, max: 1, step: 0.01 },
  ],
  shape: [
    { k: 'p.fill', label: 'Colour', t: 'color' },
    { k: 'p.gradient', label: 'Gradient', t: 'check' },
    { k: 'p.fill2', label: 'Colour 2', t: 'color' },
  ],
};
const COMMON_FIELDS: Field[] = [
  { k: 'opacity', label: 'Opacity', t: 'range', min: 0, max: 1, step: 0.01 },
  { k: 'radius', label: 'Corners', t: 'range', min: 0, max: 400, step: 1 },
  { k: 'border', label: 'Border', t: 'range', min: 0, max: 30, step: 1 },
  { k: 'borderColor', label: 'Border colour', t: 'color' },
  { k: 'shadow', label: 'Shadow', t: 'check' },
];
const PICTURE_FIELDS: Field[] = [
  { k: 'bright', label: 'Brightness', t: 'range', min: 30, max: 200, step: 1 },
  { k: 'contrast', label: 'Contrast', t: 'range', min: 30, max: 200, step: 1 },
  { k: 'sat', label: 'Saturation', t: 'range', min: 0, max: 250, step: 1 },
];

/** Ready-made scenes for "+ Scene". */
const TEMPLATES: Array<[string, () => Omit<Scene, 'id'>]> = [
  ['Blank', () => ({ name: 'Scene', bg: '#0b1018', layers: [] })],
  ['Chart + Cam', () => ({ name: 'Chart + Cam', bg: '#0b1018', layers: [makeLayer('chart'), makeLayer('ticker'), makeLayer('camera')] })],
  ['Full Cam', () => ({ name: 'Full Cam', bg: '#000000', layers: [makeLayer('camera', { x: 0, y: 0, w: 1, h: 1, radius: 0, border: 0, shadow: false }), makeLayer('lowerThird')] })],
  [
    'Split: Chart | Cam',
    () => ({
      name: 'Split',
      bg: '#0b1018',
      layers: [makeLayer('chart', { x: 0.02, y: 0.05, w: 0.62, h: 0.9, radius: 12 }), makeLayer('camera', { x: 0.66, y: 0.05, w: 0.32, h: 0.9, radius: 12 })],
    }),
  ],
  [
    'Stacked (vertical)',
    () => ({
      name: 'Stacked',
      bg: '#0b1018',
      layers: [
        makeLayer('camera', { x: 0, y: 0, w: 1, h: 0.45, radius: 0, border: 0, shadow: false }),
        makeLayer('chart', { x: 0, y: 0.45, w: 1, h: 0.55 }),
        makeLayer('ticker', { x: 0.03, y: 0.47, w: 0.6, h: 0.05 }),
      ],
    }),
  ],
  ['Starting soon', () => ({ name: 'Starting soon', bg: '#0b1018', layers: [makeLayer('shape'), makeLayer('text', { y: 0.3, p: { text: 'Starting soon', size: 110 } }), makeLayer('countdown', { y: 0.52, p: { label: '' } })] })],
  ['Be right back', () => ({ name: 'Be right back', bg: '#0b1018', layers: [makeLayer('shape', { p: { fill: '#1a1033', fill2: '#0b1018' } }), makeLayer('text', { y: 0.38, p: { text: 'Be right back', size: 120 } })] })],
  ['Ending', () => ({ name: 'Ending', bg: '#0b1018', layers: [makeLayer('shape'), makeLayer('text', { y: 0.34, p: { text: 'Thanks for watching!\nSee you next session', size: 84 } })] })],
];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const pad2 = (n: number) => String(n).padStart(2, '0');
const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
};
const stamp = () => {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
};
const download = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
};
const getPath = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((a, k) => (a as Record<string, unknown> | undefined)?.[k], obj);

function fieldHtml(f: Field, v: unknown): string {
  const id = `data-f="${f.k}"`;
  switch (f.t) {
    case 'text':
      return `<label><span>${f.label}</span><input type="text" ${id} value="${esc(String(v ?? ''))}" /></label>`;
    case 'textarea':
      return `<label style="flex-direction:column;align-items:stretch"><span>${f.label}</span><textarea ${id}>${esc(String(v ?? ''))}</textarea></label>`;
    case 'color':
      return `<label><span>${f.label}</span><input type="color" ${id} value="${esc(String(v))}" /></label>`;
    case 'check':
      return `<label><span>${f.label}</span><input type="checkbox" ${id} ${v ? 'checked' : ''} /></label>`;
    case 'range':
      return `<label><span>${f.label}</span><input type="range" ${id} min="${f.min}" max="${f.max}" step="${f.step}" value="${v}" /></label>`;
    case 'number':
      return `<label><span>${f.label}</span><input type="number" ${id} min="${f.min}" max="${f.max}" step="${f.step}" value="${v}" /></label>`;
    case 'select':
      return `<label><span>${f.label}</span><select ${id}>${f.opts.map(([o, l]) => `<option value="${o}" ${o === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`;
    case 'file':
      return `<label><span>${f.label}</span><button data-a="pickimg">Choose image…</button></label><input type="file" data-c="imgfile" accept="image/png,image/jpeg,image/webp,image/gif" hidden />`;
  }
}

export function mountStudio(o: { app: OrderflowApp }): void {
  const { app } = o;
  if (!document.getElementById('lvs-style')) {
    const s = document.createElement('style');
    s.id = 'lvs-style';
    s.textContent = CSS;
    document.head.append(s);
  }

  // ── Document + history ──
  let doc: StudioDoc = (() => {
    try {
      return normalizeDoc(JSON.parse(localStorage.getItem(KEY) ?? 'null')) ?? defaultDoc();
    } catch {
      return defaultDoc();
    }
  })();
  const history = new CommandStack<StudioDoc>(200);
  let committed = doc;
  let saveTimer = 0;
  let storageMsg = '';
  let selId: string | undefined;
  const editScene = () => sceneById(doc, doc.editId) ?? doc.scenes[0];
  const progScene = () => sceneById(doc, doc.programId) ?? doc.scenes[0];
  const selLayer = () => editScene().layers.find((l) => l.id === selId);

  const persist = () => {
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      try {
        localStorage.setItem(KEY, JSON.stringify(doc));
        storageMsg = '';
      } catch {
        storageMsg = 'Could not save: storage is full — remove a large image.';
      }
      if (!root.hidden) q('msg').textContent = storageMsg;
    }, 400);
  };
  /** Applies a change; with a label it is also one undo step. */
  const setDoc = (next: StudioDoc, label?: string) => {
    doc = next;
    persist();
    if (label) commit(label);
    refresh();
  };
  function commit(label: string) {
    if (doc === committed) return;
    history.push(label, committed, doc);
    committed = doc;
    updateUndo();
  }
  /** Undo / redo restore everything except what is on air: undo never cuts the live scene. */
  const restore = (st: StudioDoc) => {
    doc = { ...st, programId: sceneById(st, doc.programId) ? doc.programId : st.programId };
    committed = doc;
    if (selId && !editScene().layers.some((l) => l.id === selId)) selId = undefined;
    persist();
    refresh();
  };
  const undo = () => {
    const r = history.undo();
    if (r) restore(r.state);
    updateUndo();
  };
  const redo = () => {
    const r = history.redo();
    if (r) restore(r.state);
    updateUndo();
  };
  /** Moves the preview to another scene (not an edit: no undo step). */
  const setEdit = (id: string) => {
    if (doc.editId === id) return;
    selId = undefined;
    editShown.set(id, Date.now());
    doc = { ...doc, editId: id };
    committed = { ...committed, editId: id };
    persist();
    refresh();
  };

  // ── Runtime sources ──
  const images = new Map<string, HTMLImageElement>();
  const scratch = new Map<string, HTMLCanvasElement>();
  const timers = new Map<string, number>();
  const progShown = new Map<string, number>();
  const editShown = new Map<string, number>();
  const tickerNow = () => {
    const sym = app.feed?.symbol;
    const bars = app.fp?.bars ?? [];
    const price = app.lastTrade?.price ?? bars[bars.length - 1]?.close;
    if (!sym || price === undefined) return undefined;
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    const ref = (bars.find((b) => b.start >= day.getTime()) ?? bars[0])?.open;
    return { symbol: sym, price, change: ref ? ((price - ref) / ref) * 100 : NaN };
  };
  const sources = (shown: Map<string, number>, now: number): RenderSources => ({
    camera: () => webcam()?.video(),
    canvas: (s) => document.getElementById(s === 'dom' ? 'dom' : 'chart') as HTMLCanvasElement | null,
    image: (src) => {
      let im = images.get(src);
      if (!im) {
        im = new Image();
        im.src = src;
        images.set(src, im);
      }
      return im.complete && im.naturalWidth ? im : undefined;
    },
    ticker: tickerNow,
    timerStart: (id) => {
      let t = timers.get(id);
      if (t === undefined) {
        t = now;
        timers.set(id, t);
      }
      return t;
    },
    shownAt: (id) => shown.get(id) ?? 0,
    scratch: (id) => {
      let c = scratch.get(id);
      if (!c) {
        c = document.createElement('canvas');
        scratch.set(id, c);
      }
      return c;
    },
    now,
  });
  const outSize = () => {
    const f = OUTPUTS.find(([k]) => k === doc.format) ?? OUTPUTS[0];
    return { w: f[2], h: f[3] };
  };

  // ── Program (rendered whenever the Studio, the output window or a recording needs it) ──
  const progCanvas = document.createElement('canvas');
  const progG = progCanvas.getContext('2d')!;
  let trans: { from: string; start: number; ms: number; kind: TransitionKind } | undefined;
  const takeLive = (sceneId = doc.editId, instant = false) => {
    if (sceneId === doc.programId || !sceneById(doc, sceneId)) return;
    trans = instant || doc.transition.kind === 'cut' || doc.transition.ms <= 0 ? undefined : { from: doc.programId, start: performance.now(), ms: doc.transition.ms, kind: doc.transition.kind };
    progShown.set(sceneId, Date.now());
    // Countdowns on the scene going live start now (a "Starting soon" timer counts from when it is on air).
    for (const l of sceneById(doc, sceneId)?.layers ?? []) if (l.kind === 'countdown') timers.set(l.id, Date.now());
    doc = { ...doc, programId: sceneId };
    committed = { ...committed, programId: sceneId };
    persist();
    refresh();
  };

  // ── UI ──
  const root = document.createElement('div');
  root.className = 'lvs';
  root.hidden = true;
  root.innerHTML = `
    <div class="lvs-top">
      <span class="lvs-title">🎬 Live Studio</span>
      <button data-a="undo" title="Undo (Ctrl+Z)" disabled>↶ Undo</button><button data-a="redo" title="Redo (Ctrl+Y)" disabled>↷ Redo</button>
      <span class="lvs-sep"></span>
      <label title="Output size">Output <select data-c="format">${OUTPUTS.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></label>
      <select data-c="fps" title="Frame rate"><option value="24">24 fps</option><option value="30">30 fps</option><option value="60">60 fps</option></select>
      <span class="lvs-sep"></span>
      <label title="Transition used by Go live">Transition <select data-c="trans">${TRANSITIONS.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></label>
      <input data-c="ms" type="number" min="0" max="3000" step="50" style="width:64px" title="Transition length (ms)" />ms
      <span class="lvs-sep"></span>
      <button data-a="output" title="Clean program window: capture it in OBS / Streamlabs / TikTok LIVE Studio">🖥 Output window</button>
      <button data-a="rec" title="Record the program with your microphone (MP4)">⏺ Record</button>
      <button data-a="snap" title="Save the program as a PNG">📷</button>
      <span class="lvs-sep"></span>
      <label title="Hide the floating webcam (the camera keeps running for the Studio)"><input type="checkbox" data-c="hidecam" /> Hide floating cam</label>
      <span data-c="cam"></span>
      <span style="flex:1"></span>
      <span class="lvs-msg" data-c="msg"></span>
      <button data-a="export" title="Save the scene collection to a file">Export</button>
      <button data-a="import" title="Load a scene collection file">Import</button>
      <button data-a="reset" title="Back to the starter scenes (undoable)">Reset</button>
      <button data-a="close" title="Close the Studio (output window and recording keep running)">✕</button>
      <input type="file" data-c="importfile" accept="application/json,.json" hidden />
    </div>
    <div class="lvs-body">
      <div class="lvs-col">
        <h4>Scenes</h4>
        <div class="lvs-scenes" data-c="scenes"></div>
        <div style="display:flex;gap:4px"><select data-c="tpl" style="flex:1;min-width:0">${TEMPLATES.map(([n], i) => `<option value="${i}">${n}</option>`).join('')}</select><button data-a="addscene">+ Scene</button></div>
        <h4>Add layer</h4>
        <div class="lvs-adds">${(Object.keys(LAYER_LABELS) as LayerKind[]).map((k) => `<button data-add="${k}">${LAYER_LABELS[k]}</button>`).join('')}</div>
        <p class="lvs-hint">1–9 preview a scene · Enter = Go live · Ctrl+Alt+1–9 = straight on air (also with the Studio closed) · Delete · Ctrl+D duplicate · arrows nudge (Shift = 10×) · Ctrl+Z / Ctrl+Y</p>
      </div>
      <div class="lvs-center">
        <div class="lvs-mons">
          <div class="lvs-mon"><div class="lab"><span>PREVIEW — <b data-c="editname"></b></span><span>edit here</span></div><div class="lvs-screen" data-c="editscreen"><canvas data-c="edit"></canvas><canvas class="ov" data-c="ov"></canvas></div></div>
          <div class="lvs-go"><button class="live" data-a="golive" title="Send the preview on air with the transition (Enter)">GO LIVE ⇨</button><button data-a="cut" title="Cut straight on air">Cut</button></div>
          <div class="lvs-mon prog"><div class="lab"><span>PROGRAM — <b data-c="progname"></b></span><span data-c="rectime">on air</span></div><div class="lvs-screen" data-c="progscreen"></div></div>
        </div>
        <p class="lvs-hint">Drag layers to move them; drag the white handles to resize (Shift keeps the shape). Edges snap to the middle, thirds and borders. Double-click a scene to put it on air.</p>
      </div>
      <div class="lvs-col">
        <h4>Layers <span style="text-transform:none;letter-spacing:0;color:#8d96aa">(top first)</span></h4>
        <div class="lvs-layers" data-c="layers"></div>
        <div style="display:flex;gap:4px;flex-wrap:wrap"><button data-a="lup" title="Bring forward">▲</button><button data-a="ldown" title="Send backward">▼</button><button data-a="ltop" title="To front">⤒</button><button data-a="lbottom" title="To back">⤓</button><button data-a="ldup" title="Duplicate (Ctrl+D)">⧉</button><button data-a="ldel" title="Delete (Del)">🗑</button></div>
        <h4 data-c="insptitle">Scene</h4>
        <div class="lvs-insp" data-c="insp"></div>
      </div>
    </div>`;
  document.body.append(root);
  const q = <T extends HTMLElement>(k: string) => root.querySelector<T>(`[data-c="${k}"]`)!;
  const editCanvas = q<HTMLCanvasElement>('edit');
  const editG = editCanvas.getContext('2d')!;
  const ov = q<HTMLCanvasElement>('ov');
  const ovG = ov.getContext('2d')!;
  q('progscreen').append(progCanvas);

  function updateUndo() {
    root.querySelector<HTMLButtonElement>('[data-a="undo"]')!.disabled = !history.canUndo;
    root.querySelector<HTMLButtonElement>('[data-a="redo"]')!.disabled = !history.canRedo;
  }
  /**
   * Fits preview and program into the space there is: side by side or stacked, whichever gives bigger monitors
   * for this output shape and window size (16:9 on a wide window → side by side; 9:16 or a narrow window → stacked
   * when that is larger).
   */
  const sizeScreens = () => {
    const { w, h } = outSize();
    const a = w / h;
    for (const k of ['editscreen', 'progscreen']) q(k).style.aspectRatio = `${w} / ${h}`;
    const mons = root.querySelector<HTMLElement>('.lvs-mons')!;
    const go = root.querySelector<HTMLElement>('.lvs-go')!;
    const hint = root.querySelector<HTMLElement>('.lvs-center > .lvs-hint');
    const W = mons.parentElement!.clientWidth - 20;
    const H = mons.parentElement!.clientHeight - 20 - (hint?.offsetHeight ?? 0) - 8;
    if (W <= 0 || H <= 0) return;
    const LAB = 22; // monitor label row
    const GAP = 12;
    // Side by side: the Go-live column in the middle (~120 px).
    const rowW = Math.max(0, Math.min((W - 120 - GAP * 2) / 2, (H - LAB) * a));
    // Stacked: the Go-live row in the middle (~44 px).
    const colW = Math.max(0, Math.min(W, ((H - 44 - GAP * 2) / 2 - LAB) * a));
    const stacked = colW > rowW * 1.05;
    mons.classList.toggle('col', stacked);
    go.style.flexDirection = stacked ? 'row' : 'column';
    const mw = Math.floor(stacked ? colW : rowW);
    for (const m of root.querySelectorAll<HTMLElement>('.lvs-mon')) m.style.width = `${Math.max(160, mw)}px`;
  };
  // The centre column changes size with the window and the side columns: refit then.
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => !root.hidden && sizeScreens()).observe(root.querySelector('.lvs-center')!);
  const renderScenes = () => {
    q('scenes').innerHTML = doc.scenes
      .map(
        (s, i) => `<div class="lvs-row${s.id === doc.editId ? ' sel' : ''}" data-scene="${esc(s.id)}" title="Click: edit in preview · double-click: put on air">
          <span class="hk">${i < 9 ? i + 1 : ''}</span><span class="nm">${esc(s.name)}</span>${s.id === doc.programId ? '<span class="on">LIVE</span>' : ''}
          <button data-sa="up" title="Move up">↑</button><button data-sa="down" title="Move down">↓</button><button data-sa="dup" title="Duplicate">⧉</button><button data-sa="ren" title="Rename">✎</button><button data-sa="del" title="Delete">🗑</button></div>`,
      )
      .join('');
  };
  const renderLayers = () => {
    const s = editScene();
    q('layers').innerHTML = s.layers.length
      ? s.layers
          .slice()
          .reverse()
          .map(
            (l) => `<div class="lvs-row${l.id === selId ? ' sel' : ''}${l.visible ? '' : ' dim'}" data-layer="${esc(l.id)}">
            <button data-la="vis" title="${l.visible ? 'Hide' : 'Show'}">${l.visible ? '👁' : '◌'}</button><span class="nm">${esc(l.name)}</span>
            <button data-la="lock" title="${l.locked ? 'Unlock' : 'Lock (cannot be moved on the preview)'}">${l.locked ? '🔒' : '🔓'}</button></div>`,
          )
          .join('')
      : '<p class="lvs-hint">No layers yet — add one from the left.</p>';
  };
  const renderInspector = () => {
    const l = selLayer();
    const box = q('insp');
    if (!l) {
      q('insptitle').textContent = 'Scene';
      const s = editScene();
      box.innerHTML = `<label><span>Name</span><input type="text" data-s="name" value="${esc(s.name)}" /></label><label><span>Background</span><input type="color" data-s="bg" value="${s.bg}" /></label><p class="lvs-hint">Select a layer on the preview or in the list to edit it.</p>`;
      return;
    }
    q('insptitle').textContent = LAYER_LABELS[l.kind];
    const pct = (v: number) => Math.round(v * 1000) / 10;
    const media = l.kind === 'camera' || l.kind === 'chart' || l.kind === 'image';
    box.innerHTML =
      `<label><span>Name</span><input type="text" data-f="name" value="${esc(l.name)}" /></label>` +
      `<div class="grid4"><div><input type="number" step="0.5" data-g="x" value="${pct(l.x)}" /><small>X %</small></div><div><input type="number" step="0.5" data-g="y" value="${pct(l.y)}" /><small>Y %</small></div><div><input type="number" step="0.5" min="1" data-g="w" value="${pct(l.w)}" /><small>W %</small></div><div><input type="number" step="0.5" min="1" data-g="h" value="${pct(l.h)}" /><small>H %</small></div></div>` +
      `<div style="display:flex;gap:4px;margin:4px 0"><button data-a="fill" title="Fill the whole output">Full screen</button><button data-a="center" title="Centre on the output">Centre</button></div>` +
      KIND_FIELDS[l.kind].map((f) => fieldHtml(f, getPath(l, f.k))).join('') +
      '<h4>Look</h4>' +
      COMMON_FIELDS.map((f) => fieldHtml(f, getPath(l, f.k))).join('') +
      (media ? PICTURE_FIELDS.map((f) => fieldHtml(f, getPath(l, f.k))).join('') : '');
  };
  const renderGeometry = () => {
    const l = selLayer();
    if (!l) return;
    for (const k of ['x', 'y', 'w', 'h'] as const) {
      const el = q('insp').querySelector<HTMLInputElement>(`[data-g="${k}"]`);
      if (el && document.activeElement !== el) el.value = String(Math.round(l[k] * 1000) / 10);
    }
  };
  const syncTop = () => {
    q<HTMLSelectElement>('format').value = doc.format;
    q<HTMLSelectElement>('fps').value = String(doc.fps);
    q<HTMLSelectElement>('trans').value = doc.transition.kind;
    if (document.activeElement !== q('ms')) q<HTMLInputElement>('ms').value = String(doc.transition.ms);
    q('editname').textContent = editScene().name;
    q('progname').textContent = progScene().name;
    q('msg').textContent = storageMsg;
    q('cam').innerHTML = webcam()?.isOn() ? '<span style="color:#4caf50">● Camera on</span>' : '<button data-a="camon" title="Turn the webcam on">🎥 Turn camera on</button>';
  };
  /** Lists, inspector and labels (not every frame). */
  function refresh() {
    if (root.hidden) return;
    sizeScreens();
    syncTop();
    renderScenes();
    renderLayers();
    const ae = document.activeElement as HTMLElement | null;
    // Keep the field being typed in (rebuilding the inspector would steal the caret).
    const typing = !!ae && q('insp').contains(ae) && (ae.tagName === 'TEXTAREA' || ['text', 'number'].includes((ae as HTMLInputElement).type));
    if (!typing) renderInspector();
    updateUndo();
  }

  // ── Frame loop ──
  let outputWin: Window | undefined;
  let rec: { mr: MediaRecorder; started: number } | undefined;
  let loop = 0;
  let guides: { x?: number; y?: number } = {};
  const needLoop = () => !root.hidden || !!(outputWin && !outputWin.closed) || !!rec;
  const frame = () => {
    const now = Date.now();
    const { w, h } = outSize();
    if (progCanvas.width !== w || progCanvas.height !== h) {
      progCanvas.width = w;
      progCanvas.height = h;
    }
    const t = trans ? Math.min(1, (performance.now() - trans.start) / trans.ms) : 1;
    drawProgram(progG, trans ? sceneById(doc, trans.from) : undefined, progScene(), t, trans?.kind ?? 'cut', w, h, sources(progShown, now));
    if (trans && t >= 1) trans = undefined;
    if (root.hidden) return;
    if (editCanvas.width !== w || editCanvas.height !== h) {
      editCanvas.width = w;
      editCanvas.height = h;
    }
    drawScene(editG, editScene(), w, h, sources(editShown, now));
    drawOverlay();
    q('rectime').textContent = rec ? `⏺ REC ${clock(now - rec.started)}` : 'on air';
  };
  const ensureLoop = () => {
    if (needLoop() && !loop) loop = window.setInterval(frame, 1000 / doc.fps);
    else if (!needLoop() && loop) {
      window.clearInterval(loop);
      loop = 0;
    }
  };
  const restartLoop = () => {
    window.clearInterval(loop);
    loop = 0;
    ensureLoop();
  };

  // ── Preview editing: select, move, resize, snap ──
  const HANDLE = 8;
  const ovRect = () => {
    const r = ov.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(r.width * dpr);
    const H = Math.round(r.height * dpr);
    if (ov.width !== W || ov.height !== H) {
      ov.width = W;
      ov.height = H;
    }
    return { r, dpr };
  };
  const handles = (l: Layer, W: number, H: number): Array<[string, number, number]> => {
    const x0 = l.x * W;
    const y0 = l.y * H;
    const x1 = (l.x + l.w) * W;
    const y1 = (l.y + l.h) * H;
    const xm = (x0 + x1) / 2;
    const ym = (y0 + y1) / 2;
    return [
      ['nw', x0, y0],
      ['n', xm, y0],
      ['ne', x1, y0],
      ['e', x1, ym],
      ['se', x1, y1],
      ['s', xm, y1],
      ['sw', x0, y1],
      ['w', x0, ym],
    ];
  };
  function drawOverlay() {
    const { r, dpr } = ovRect();
    const W = r.width;
    const H = r.height;
    ovG.setTransform(dpr, 0, 0, dpr, 0, 0);
    ovG.clearRect(0, 0, W, H);
    ovG.strokeStyle = 'rgba(255,183,77,.85)';
    ovG.lineWidth = 1;
    ovG.setLineDash([4, 4]);
    if (guides.x !== undefined) {
      ovG.beginPath();
      ovG.moveTo(guides.x * W, 0);
      ovG.lineTo(guides.x * W, H);
      ovG.stroke();
    }
    if (guides.y !== undefined) {
      ovG.beginPath();
      ovG.moveTo(0, guides.y * H);
      ovG.lineTo(W, guides.y * H);
      ovG.stroke();
    }
    ovG.setLineDash([]);
    const l = selLayer();
    if (!l) return;
    ovG.strokeStyle = l.locked ? '#8d96aa' : '#42a5f5';
    ovG.lineWidth = 1.5;
    ovG.setLineDash(l.locked ? [3, 3] : []);
    ovG.strokeRect(l.x * W, l.y * H, l.w * W, l.h * H);
    ovG.setLineDash([]);
    if (l.locked) return;
    ovG.fillStyle = '#ffffff';
    ovG.strokeStyle = '#42a5f5';
    for (const [, hx, hy] of handles(l, W, H)) {
      ovG.fillRect(hx - HANDLE / 2, hy - HANDLE / 2, HANDLE, HANDLE);
      ovG.strokeRect(hx - HANDLE / 2, hy - HANDLE / 2, HANDLE, HANDLE);
    }
  }
  const CURSOR: Record<string, string> = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' };
  const handleAt = (px: number, py: number, W: number, H: number) => {
    const l = selLayer();
    if (!l || l.locked) return undefined;
    return handles(l, W, H).find(([, hx, hy]) => Math.abs(px - hx) <= HANDLE && Math.abs(py - hy) <= HANDLE)?.[0];
  };
  ov.addEventListener('pointermove', (e) => {
    if (e.buttons) return;
    const { r } = ovRect();
    const hd = handleAt(e.clientX - r.left, e.clientY - r.top, r.width, r.height);
    const over = hitTest(editScene(), (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
    ov.style.cursor = hd ? CURSOR[hd] : over ? 'move' : 'default';
  });
  ov.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const { r } = ovRect();
    const px = e.clientX - r.left;
    const py = e.clientY - r.top;
    const hd = handleAt(px, py, r.width, r.height);
    if (!hd) {
      const hit = hitTest(editScene(), px / r.width, py / r.height);
      selId = hit?.id;
      refresh();
      if (!hit) return;
    }
    const l0 = selLayer();
    if (!l0) return;
    ov.setPointerCapture(e.pointerId);
    const aspect = l0.w / l0.h;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - e.clientX) / r.width;
      const dy = (ev.clientY - e.clientY) / r.height;
      let { x, y, w, h } = l0;
      guides = {};
      if (!hd) {
        x = l0.x + dx;
        y = l0.y + dy;
        // Left / centre / right and top / middle / bottom snap to the guides.
        for (const off of [0, w / 2, w]) {
          const s = snap(x + off);
          if (s !== x + off) {
            x = s - off;
            guides.x = s;
            break;
          }
        }
        for (const off of [0, h / 2, h]) {
          const s = snap(y + off);
          if (s !== y + off) {
            y = s - off;
            guides.y = s;
            break;
          }
        }
      } else {
        const min = 0.02;
        if (hd.includes('e')) w = Math.max(min, snap(l0.x + l0.w + dx) - l0.x);
        if (hd.includes('s')) h = Math.max(min, snap(l0.y + l0.h + dy) - l0.y);
        if (hd.includes('w')) {
          x = Math.min(l0.x + l0.w - min, snap(l0.x + dx));
          w = l0.x + l0.w - x;
        }
        if (hd.includes('n')) {
          y = Math.min(l0.y + l0.h - min, snap(l0.y + dy));
          h = l0.y + l0.h - y;
        }
        // Corner + Shift (always for a circle camera): keep the shape.
        const circle = l0.kind === 'camera' && l0.p.shape === 'circle';
        if ((ev.shiftKey || circle) && hd.length === 2) {
          const { w: OW, h: OH } = outSize();
          h = w / (circle ? OH / OW : aspect);
          if (hd.includes('n')) y = l0.y + l0.h - h;
        }
      }
      doc = updateLayer(doc, doc.editId, l0.id, { x, y, w, h });
      renderGeometry();
    };
    const up = () => {
      ov.removeEventListener('pointermove', move);
      ov.removeEventListener('pointerup', up);
      ov.removeEventListener('pointercancel', up);
      guides = {};
      persist();
      commit(hd ? 'Resize' : 'Move');
      refresh();
    };
    ov.addEventListener('pointermove', move);
    ov.addEventListener('pointerup', up);
    ov.addEventListener('pointercancel', up);
  });
  ov.addEventListener('dblclick', () => {
    q('insp').querySelector<HTMLElement>('[data-f="p.text"], [data-f="p.title"], [data-f="p.label"]')?.focus();
  });

  // ── Inspector edits: live while dragging / typing, one undo step per change ──
  const parseField = (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): unknown => {
    if (el instanceof HTMLInputElement && el.type === 'checkbox') return el.checked;
    if (el instanceof HTMLInputElement && (el.type === 'range' || el.type === 'number')) return Number(el.value);
    return el.value;
  };
  q('insp').addEventListener('input', (e) => {
    const el = e.target as HTMLInputElement;
    const s = editScene();
    if (el.dataset.s) {
      const key = el.dataset.s;
      doc = { ...doc, scenes: doc.scenes.map((sc) => (sc.id === s.id ? { ...sc, [key]: el.value } : sc)) };
      persist();
      if (key === 'name') {
        renderScenes();
        q('editname').textContent = el.value;
      }
      return;
    }
    const l = selLayer();
    if (!l) return;
    if (el.dataset.g) {
      const v = Number(el.value) / 100;
      if (Number.isFinite(v)) doc = updateLayer(doc, s.id, l.id, { [el.dataset.g]: el.dataset.g === 'w' || el.dataset.g === 'h' ? Math.max(0.01, v) : v });
      persist();
      return;
    }
    const k = el.dataset.f;
    if (!k) return;
    const v = parseField(el);
    doc = k.startsWith('p.') ? updateLayer(doc, s.id, l.id, { p: { [k.slice(2)]: v } }) : updateLayer(doc, s.id, l.id, { [k]: v });
    persist();
    if (k === 'name') renderLayers();
  });
  q('insp').addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.c === 'imgfile') return loadImage(el);
    commit(el.dataset.f ?? el.dataset.g ?? el.dataset.s ?? 'Edit');
    if (el.type === 'checkbox' || el.tagName === 'SELECT') refresh();
  });
  const pickImage = () => q('insp').querySelector<HTMLInputElement>('[data-c="imgfile"]')?.click();
  /** Images are downscaled to ≤ 1920 px and kept in the scene (WebP keeps transparency and stays small). */
  const loadImage = (el: HTMLInputElement) => {
    const file = el.files?.[0];
    const l = selLayer();
    if (!file || !l) return;
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      const s = Math.min(1, 1920 / Math.max(im.naturalWidth, im.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(im.naturalWidth * s));
      c.height = Math.max(1, Math.round(im.naturalHeight * s));
      c.getContext('2d')!.drawImage(im, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      let data = c.toDataURL('image/webp', 0.9);
      if (!data.startsWith('data:image/webp')) data = c.toDataURL('image/png');
      // The layer takes the picture's shape.
      const { w: OW, h: OH } = outSize();
      const h = (l.w * OW * c.height) / c.width / OH;
      setDoc(updateLayer(doc, doc.editId, l.id, { h: Math.min(1, h), name: file.name.slice(0, 40), p: { src: data } }), 'Image');
    };
    im.onerror = () => {
      URL.revokeObjectURL(url);
      alert('That file is not an image TradeMax can read.');
    };
    im.src = url;
  };

  // ── Buttons ──
  root.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const add = t.closest<HTMLElement>('[data-add]')?.dataset.add as LayerKind | undefined;
    if (add) {
      const l = makeLayer(add) as Layer;
      selId = l.id;
      if (add === 'camera') webcam()?.on();
      setDoc(addLayer(doc, doc.editId, l), `Add ${LAYER_LABELS[add]}`);
      if (add === 'image') setTimeout(pickImage, 50);
      return;
    }
    const sceneRow = t.closest<HTMLElement>('[data-scene]');
    if (sceneRow) {
      const id = sceneRow.dataset.scene!;
      const sa = t.closest<HTMLElement>('[data-sa]')?.dataset.sa;
      if (sa === 'up' || sa === 'down') setDoc(moveScene(doc, id, sa === 'up' ? -1 : 1), 'Move scene');
      else if (sa === 'dup') {
        const r = addScene(doc, `${sceneById(doc, id)?.name ?? 'Scene'} copy`, id);
        selId = undefined;
        setDoc({ ...r.doc, editId: r.id }, 'Duplicate scene');
      } else if (sa === 'ren')
        void askText('Scene name', sceneById(doc, id)?.name ?? '', { okLabel: 'Rename' }).then((n) => {
          if (n?.trim()) setDoc(renameScene(doc, id, n.trim()), 'Rename scene');
        });
      else if (sa === 'del') {
        if (doc.scenes.length <= 1) return alert('Keep at least one scene.');
        selId = undefined;
        setDoc(removeScene(doc, id), 'Delete scene');
      } else setEdit(id);
      return;
    }
    const layerRow = t.closest<HTMLElement>('[data-layer]');
    if (layerRow) {
      const id = layerRow.dataset.layer!;
      const la = t.closest<HTMLElement>('[data-la]')?.dataset.la;
      const l = editScene().layers.find((x) => x.id === id);
      if (la === 'vis' && l) setDoc(updateLayer(doc, doc.editId, id, { visible: !l.visible }), l.visible ? 'Hide layer' : 'Show layer');
      else if (la === 'lock' && l) setDoc(updateLayer(doc, doc.editId, id, { locked: !l.locked }), l.locked ? 'Unlock layer' : 'Lock layer');
      else {
        selId = id;
        refresh();
      }
      return;
    }
    const a = t.closest<HTMLElement>('[data-a]')?.dataset.a;
    if (!a) return;
    const sel = selLayer();
    switch (a) {
      case 'undo':
        return undo();
      case 'redo':
        return redo();
      case 'golive':
        return takeLive();
      case 'cut':
        return takeLive(doc.editId, true);
      case 'close':
        return close();
      case 'camon':
        webcam()?.on();
        return void setTimeout(syncTop, 400);
      case 'addscene': {
        const tpl = TEMPLATES[Number(q<HTMLSelectElement>('tpl').value)] ?? TEMPLATES[0];
        const base = tpl[1]();
        const r = addScene(doc, base.name);
        selId = undefined;
        if (base.layers.some((l) => l.kind === 'camera')) webcam()?.on();
        return setDoc({ ...r.doc, editId: r.id, scenes: r.doc.scenes.map((s) => (s.id === r.id ? { ...s, bg: base.bg, layers: base.layers } : s)) }, `Add scene ${tpl[0]}`);
      }
      case 'lup':
      case 'ldown':
      case 'ltop':
      case 'lbottom':
        if (sel) setDoc(moveLayer(doc, doc.editId, sel.id, a === 'lup' ? 'up' : a === 'ldown' ? 'down' : a === 'ltop' ? 'top' : 'bottom'), 'Reorder layer');
        return;
      case 'ldup':
        if (sel) {
          const r = duplicateLayer(doc, doc.editId, sel.id);
          selId = r.id;
          setDoc(r.doc, 'Duplicate layer');
        }
        return;
      case 'ldel':
        if (sel) {
          selId = undefined;
          setDoc(removeLayer(doc, doc.editId, sel.id), 'Delete layer');
        }
        return;
      case 'fill':
        if (sel) setDoc(updateLayer(doc, doc.editId, sel.id, { x: 0, y: 0, w: 1, h: 1 }), 'Full screen');
        return;
      case 'center':
        if (sel) setDoc(updateLayer(doc, doc.editId, sel.id, { x: (1 - sel.w) / 2, y: (1 - sel.h) / 2 }), 'Centre');
        return;
      case 'pickimg':
        return pickImage();
      case 'reset':
        if (!confirm('Replace all scenes with the starter scenes? (Undo brings them back.)')) return;
        selId = undefined;
        return setDoc({ ...defaultDoc(), format: doc.format, fps: doc.fps }, 'Reset scenes');
      case 'export':
        return download(new Blob([JSON.stringify(doc, null, 1)], { type: 'application/json' }), 'TradeMax-studio-scenes.json');
      case 'import':
        return q<HTMLInputElement>('importfile').click();
      case 'output':
        return openOutput();
      case 'rec':
        return rec ? stopRec() : void startRec();
      case 'snap':
        frame();
        return void progCanvas.toBlob((b) => b && download(b, `TradeMax-studio-${stamp()}.png`), 'image/png');
    }
  });
  root.addEventListener('dblclick', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-scene]');
    if (row && !(e.target as HTMLElement).closest('button')) takeLive(row.dataset.scene!);
  });
  q<HTMLInputElement>('importfile').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    try {
      const next = normalizeDoc(JSON.parse(await f.text()));
      if (!next) throw new Error('not a TradeMax Studio file');
      selId = undefined;
      setDoc({ ...next, programId: sceneById(next, doc.programId) ? doc.programId : next.programId }, 'Import scenes');
    } catch (err) {
      alert(`Import failed: ${(err as Error).message ?? err}`);
    }
  });
  const topChange = (k: string, fn: (v: string) => StudioDoc) => {
    const el = q<HTMLInputElement>(k);
    el.addEventListener('change', () => {
      setDoc(fn(el.value), k);
      if (k === 'fps') restartLoop();
    });
  };
  topChange('format', (v) => ({ ...doc, format: v as OutputFormat }));
  topChange('fps', (v) => ({ ...doc, fps: Number(v) }));
  topChange('trans', (v) => ({ ...doc, transition: { ...doc.transition, kind: v as TransitionKind } }));
  topChange('ms', (v) => ({ ...doc, transition: { ...doc.transition, ms: Math.max(0, Math.min(3000, Number(v) || 0)) } }));
  q<HTMLInputElement>('hidecam').addEventListener('change', (e) => webcam()?.setOverlayHidden((e.target as HTMLInputElement).checked));

  // ── Program output window (capture it in OBS / Streamlabs / TikTok LIVE Studio) ──
  function openOutput() {
    if (outputWin && !outputWin.closed) return outputWin.focus();
    const { w, h } = outSize();
    const scale = Math.min(1, 960 / Math.max(w, h));
    const child = window.open('', 'tm-pop-studio-output', `popup=yes,width=${Math.round(w * scale)},height=${Math.round(h * scale)}`);
    if (!child) return alert('The output window was blocked.');
    const d = child.document;
    d.open();
    d.write('<!doctype html><html><head><meta charset="utf-8"><title>TradeMax — Studio Output</title></head><body></body></html>');
    d.close();
    const st = d.createElement('style');
    st.textContent = 'html,body{margin:0;height:100%;background:#000;overflow:hidden}video{width:100vw;height:100vh;object-fit:contain;display:block;background:#000}';
    d.head.append(st);
    const v = d.createElement('video');
    v.muted = true;
    v.autoplay = true;
    v.playsInline = true;
    v.srcObject = progCanvas.captureStream(doc.fps);
    d.body.append(v);
    void v.play().catch(() => undefined);
    outputWin = child;
    ensureLoop();
    const poll = window.setInterval(() => {
      if (!child.closed) return;
      window.clearInterval(poll);
      outputWin = undefined;
      ensureLoop();
    }, 800);
  }

  // ── Recording the program ──
  async function startRec() {
    if (typeof MediaRecorder === 'undefined') return alert('Recording is not available in this build.');
    const recBtn = root.querySelector<HTMLButtonElement>('[data-a="rec"]')!;
    recBtn.disabled = true;
    const tracks = [...progCanvas.captureStream(doc.fps).getVideoTracks()];
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { sampleRate: { ideal: 48_000 }, channelCount: { ideal: 2 }, echoCancellation: true, noiseSuppression: true } });
      tracks.push(...mic.getAudioTracks());
    } catch {
      /* no microphone: video only */
    }
    const mime = pickRecMime((m) => MediaRecorder.isTypeSupported(m));
    const { w, h } = outSize();
    const mr = new MediaRecorder(new MediaStream(tracks), { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: recordBitrate(w, h, doc.fps), audioBitsPerSecond: 256_000 });
    const chunks: Blob[] = [];
    mr.ondataavailable = (ev) => {
      if (ev.data.size) chunks.push(ev.data);
    };
    mr.onstop = () => {
      for (const tr of tracks) tr.stop();
      if (chunks.length) download(new Blob(chunks, { type: (mime || 'video/webm').split(';')[0] }), `TradeMax-studio-${stamp()}.${mime.startsWith('video/mp4') ? 'mp4' : 'webm'}`);
    };
    mr.start(1000);
    rec = { mr, started: Date.now() };
    recBtn.disabled = false;
    recBtn.classList.add('live');
    recBtn.textContent = '■ Stop recording';
    ensureLoop();
  }
  function stopRec() {
    if (!rec) return;
    if (rec.mr.state !== 'inactive') rec.mr.stop();
    rec = undefined;
    const b = root.querySelector<HTMLButtonElement>('[data-a="rec"]')!;
    b.classList.remove('live');
    b.textContent = '⏺ Record';
    ensureLoop();
  }

  // ── Keyboard ──
  window.addEventListener(
    'keydown',
    (e) => {
      const tgt = e.target as HTMLElement | null;
      const typing = !!tgt && (tgt.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(tgt.tagName));
      // Ctrl+Alt+1–9: a scene straight on air — also with the Studio closed while its output / recording runs.
      if (e.ctrlKey && e.altKey && /^[1-9]$/.test(e.key) && needLoop()) {
        const s = doc.scenes[Number(e.key) - 1];
        if (s) {
          e.preventDefault();
          takeLive(s.id);
        }
        return;
      }
      if (root.hidden) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && !e.altKey && (key === 'z' || key === 'y')) {
        // In a text box the box's own undo applies; everywhere else the Studio's.
        if (typing && (tgt!.tagName === 'TEXTAREA' || ['text', 'number'].includes((tgt as HTMLInputElement).type))) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (key === 'y' || e.shiftKey) redo();
        else undo();
        return;
      }
      if (typing) return;
      const sel = selLayer();
      if (e.key === 'Escape') {
        if (selId) {
          selId = undefined;
          refresh();
        } else close();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && sel) {
        selId = undefined;
        setDoc(removeLayer(doc, doc.editId, sel.id), 'Delete layer');
      } else if (mod && key === 'd' && sel) {
        const r = duplicateLayer(doc, doc.editId, sel.id);
        selId = r.id;
        setDoc(r.doc, 'Duplicate layer');
      } else if (e.key.startsWith('Arrow') && sel && !sel.locked) {
        const st = e.shiftKey ? 0.05 : 0.005;
        const dx = e.key === 'ArrowLeft' ? -st : e.key === 'ArrowRight' ? st : 0;
        const dy = e.key === 'ArrowUp' ? -st : e.key === 'ArrowDown' ? st : 0;
        setDoc(updateLayer(doc, doc.editId, sel.id, { x: sel.x + dx, y: sel.y + dy }), 'Nudge');
      } else if (e.key === 'Enter') takeLive();
      else if (/^[1-9]$/.test(e.key) && !mod && !e.altKey) {
        const s = doc.scenes[Number(e.key) - 1];
        if (s) setEdit(s.id);
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );

  // ── Open / close ──
  const setBtns = (on: boolean) => {
    for (const b of document.querySelectorAll('.lvs-open-btn')) b.classList.toggle('on', on);
  };
  const open = () => {
    root.hidden = false;
    setBtns(true);
    if ([editScene(), progScene()].some((s) => s.layers.some((l) => l.kind === 'camera'))) webcam()?.on();
    if (!progShown.has(doc.programId)) progShown.set(doc.programId, Date.now());
    editShown.set(doc.editId, Date.now());
    refresh();
    ensureLoop();
  };
  function close() {
    root.hidden = true;
    setBtns(false);
    selId = undefined;
    ensureLoop();
  }
  window.addEventListener('tm-open-studio', () => (root.hidden ? open() : close()));
  window.addEventListener('resize', () => {
    if (!root.hidden) refresh();
  });
  window.addEventListener('beforeunload', () => {
    if (outputWin && !outputWin.closed) outputWin.close();
    stopRec();
  });

  // ── Ribbon buttons: Home and Tools ──
  const addBtn = (paneSel: string) => {
    const pane = document.querySelector<HTMLElement>(paneSel);
    if (!pane || pane.querySelector('.lvs-open-btn')) return;
    const g = document.createElement('div');
    g.className = 'rgroup';
    g.dataset.rfitPin = '1';
    g.innerHTML = `<div class="rrow"><button class="rbig lvs-open-btn" title="Live Studio: scenes and layers (camera, chart, text, logos, live price ticker, lower thirds, countdown), transitions, a program output window for OBS / TikTok LIVE Studio, and recording. Everything can be undone."><span>🎬</span>Studio</button></div><div class="rcap">Stream</div>`;
    pane.append(g);
    g.querySelector('button')!.addEventListener('click', () => (root.hidden ? open() : close()));
  };
  addBtn('[data-rpane="home"]');
  addBtn('[data-rpane="toolsR"]');
}
