/**
 * Live Studio document (pure, no DOM): scenes made of layers, the scene on air (program) and the one being edited
 * (preview), output format and transition. Every operation returns a NEW document, so undo / redo is a stack of
 * snapshots and nothing is ever edited in place.
 *
 * Layer geometry is in output fractions (0…1 of width / height), so a scene keeps its layout when the output changes
 * between 1080p, 4K, vertical 9:16 and square. Sizes (text, borders, radius) are in px at 1080p and scale with it.
 */

export type LayerKind = 'camera' | 'chart' | 'text' | 'image' | 'ticker' | 'lowerThird' | 'countdown' | 'shape';
export type Fit = 'contain' | 'cover' | 'stretch';

export interface PropsMap {
  camera: { mirror: boolean; zoom: number; shape: 'rect' | 'rounded' | 'circle'; key: boolean; keyColor: string; keyTol: number };
  chart: { source: 'chart' | 'dom' };
  text: { text: string; size: number; color: string; bold: boolean; italic: boolean; align: 'left' | 'center' | 'right'; bg: string; bgOpacity: number; outline: boolean };
  image: { src: string; fit: Fit };
  ticker: { showSymbol: boolean; showPrice: boolean; showChange: boolean; size: number; color: string; bg: string; bgOpacity: number };
  lowerThird: { title: string; subtitle: string; accent: string; bg: string; size: number; animate: boolean };
  countdown: { mode: 'countdown' | 'clock' | 'stopwatch'; minutes: number; label: string; size: number; color: string; bg: string; bgOpacity: number };
  shape: { fill: string; fill2: string; gradient: boolean };
}

export interface LayerCommon {
  id: string;
  name: string;
  /** Position and size as fractions of the output. */
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
  visible: boolean;
  locked: boolean;
  /** Corner radius, border width (px at 1080p). */
  radius: number;
  border: number;
  borderColor: string;
  shadow: boolean;
  /** Picture adjustments (percent). */
  bright: number;
  contrast: number;
  sat: number;
}
export type Layer = { [K in LayerKind]: LayerCommon & { kind: K; p: PropsMap[K] } }[LayerKind];
export type LayerOf<K extends LayerKind> = LayerCommon & { kind: K; p: PropsMap[K] };

export interface Scene {
  id: string;
  name: string;
  /** Background colour behind all layers. */
  bg: string;
  /** Bottom → top. */
  layers: Layer[];
}

export type OutputFormat = '1080p' | '1440p' | '4k' | 'vertical' | 'square';
export type TransitionKind = 'cut' | 'fade' | 'slide' | 'zoom' | 'wipe';

export interface StudioDoc {
  v: 1;
  scenes: Scene[];
  /** On air. */
  programId: string;
  /** Being edited (preview). */
  editId: string;
  format: OutputFormat;
  fps: number;
  transition: { kind: TransitionKind; ms: number };
}

export const OUTPUTS: Array<[OutputFormat, string, number, number]> = [
  ['1080p', '1080p 16:9 (YouTube, Twitch)', 1920, 1080],
  ['1440p', '1440p 16:9', 2560, 1440],
  ['4k', '4K 16:9', 3840, 2160],
  ['vertical', 'Vertical 9:16 (TikTok, Shorts, Reels)', 1080, 1920],
  ['square', 'Square 1:1', 1080, 1080],
];
export const TRANSITIONS: Array<[TransitionKind, string]> = [
  ['cut', 'Cut'],
  ['fade', 'Fade'],
  ['slide', 'Slide'],
  ['zoom', 'Zoom'],
  ['wipe', 'Wipe'],
];
export const LAYER_LABELS: Record<LayerKind, string> = {
  camera: 'Camera',
  chart: 'Chart',
  text: 'Text',
  image: 'Image / logo',
  ticker: 'Price ticker',
  lowerThird: 'Lower third',
  countdown: 'Countdown / clock',
  shape: 'Colour / gradient',
};

export function outputSize(f: OutputFormat): { w: number; h: number } {
  const o = OUTPUTS.find(([k]) => k === f) ?? OUTPUTS[0];
  return { w: o[2], h: o[3] };
}

let seq = 0;
export function newId(prefix = 'l'): string {
  seq = (seq + 1) % 1e6;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

const COMMON: Omit<LayerCommon, 'id' | 'name'> = {
  x: 0.1,
  y: 0.1,
  w: 0.3,
  h: 0.2,
  opacity: 1,
  visible: true,
  locked: false,
  radius: 0,
  border: 0,
  borderColor: '#42a5f5',
  shadow: false,
  bright: 100,
  contrast: 100,
  sat: 100,
};

export const DEFAULT_PROPS: PropsMap = {
  camera: { mirror: true, zoom: 1, shape: 'rounded', key: false, keyColor: '#00b140', keyTol: 40 },
  chart: { source: 'chart' },
  text: { text: 'Your text', size: 64, color: '#ffffff', bold: true, italic: false, align: 'center', bg: '#000000', bgOpacity: 0, outline: true },
  image: { src: '', fit: 'contain' },
  ticker: { showSymbol: true, showPrice: true, showChange: true, size: 40, color: '#ffffff', bg: '#0b1018', bgOpacity: 0.75 },
  lowerThird: { title: 'Your Name', subtitle: 'Live trading', accent: '#42a5f5', bg: '#0b1018', size: 44, animate: true },
  countdown: { mode: 'countdown', minutes: 5, label: 'Starting soon', size: 96, color: '#ffffff', bg: '#000000', bgOpacity: 0 },
  shape: { fill: '#0b1018', fill2: '#1e3a5f', gradient: true },
};

const DEFAULT_GEOMETRY: Record<LayerKind, Partial<LayerCommon>> = {
  camera: { x: 0.72, y: 0.62, w: 0.25, h: 0.33, radius: 24, border: 3, shadow: true },
  chart: { x: 0, y: 0, w: 1, h: 1 },
  text: { x: 0.2, y: 0.42, w: 0.6, h: 0.16 },
  image: { x: 0.85, y: 0.04, w: 0.12, h: 0.12 },
  ticker: { x: 0.02, y: 0.03, w: 0.34, h: 0.08, radius: 10 },
  lowerThird: { x: 0.03, y: 0.8, w: 0.4, h: 0.13 },
  countdown: { x: 0.3, y: 0.55, w: 0.4, h: 0.16 },
  shape: { x: 0, y: 0, w: 1, h: 1 },
};

export function makeLayer<K extends LayerKind>(kind: K, over: Partial<LayerCommon> & { p?: Partial<PropsMap[K]> } = {}): LayerOf<K> {
  const { p, ...rest } = over;
  return {
    ...COMMON,
    ...DEFAULT_GEOMETRY[kind],
    id: newId(),
    name: LAYER_LABELS[kind],
    ...rest,
    kind,
    p: { ...DEFAULT_PROPS[kind], ...(p ?? {}) },
  } as LayerOf<K>;
}

export function defaultDoc(): StudioDoc {
  const main: Scene = {
    id: newId('s'),
    name: 'Chart + Cam',
    bg: '#0b1018',
    layers: [makeLayer('chart'), makeLayer('ticker'), makeLayer('lowerThird', { x: 0.03, y: 0.82, w: 0.36, h: 0.12 }), makeLayer('camera')],
  };
  const cam: Scene = {
    id: newId('s'),
    name: 'Full Cam',
    bg: '#000000',
    layers: [makeLayer('camera', { x: 0, y: 0, w: 1, h: 1, radius: 0, border: 0, shadow: false }), makeLayer('lowerThird')],
  };
  const brb: Scene = {
    id: newId('s'),
    name: 'Starting soon',
    bg: '#0b1018',
    layers: [
      makeLayer('shape'),
      makeLayer('text', { y: 0.3, h: 0.16, p: { text: 'Starting soon', size: 110 } }),
      makeLayer('countdown', { y: 0.52, p: { label: '' } }),
    ],
  };
  return { v: 1, scenes: [main, cam, brb], programId: main.id, editId: main.id, format: '1080p', fps: 30, transition: { kind: 'fade', ms: 400 } };
}

// ── Validation (stored / imported documents) ──

const isHex = (v: unknown): v is string => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
const str = (v: unknown, max: number, d: string) => (typeof v === 'string' ? v.slice(0, max) : d);
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const oneOf = <T extends string>(v: unknown, list: readonly T[], d: T): T => (list.includes(v as T) ? (v as T) : d);

function cleanProps<K extends LayerKind>(kind: K, raw: unknown): PropsMap[K] {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_PROPS[kind] as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, dv] of Object.entries(d)) {
    const v = r[k];
    if (typeof dv === 'boolean') out[k] = bool(v, dv);
    else if (typeof dv === 'number') out[k] = num(v, k === 'bgOpacity' ? 0 : k === 'zoom' ? 1 : 0, k === 'bgOpacity' ? 1 : k === 'zoom' ? 4 : k === 'minutes' ? 600 : 1000, dv);
    else if (typeof dv === 'string') {
      if (/^#/.test(dv)) out[k] = isHex(v) ? v : dv;
      else if (k === 'src') out[k] = typeof v === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(v) ? v : '';
      else if (k === 'shape') out[k] = oneOf(v, ['rect', 'rounded', 'circle'] as const, dv as 'rect');
      else if (k === 'source') out[k] = oneOf(v, ['chart', 'dom'] as const, 'chart');
      else if (k === 'align') out[k] = oneOf(v, ['left', 'center', 'right'] as const, dv as 'center');
      else if (k === 'fit') out[k] = oneOf(v, ['contain', 'cover', 'stretch'] as const, dv as 'contain');
      else if (k === 'mode') out[k] = oneOf(v, ['countdown', 'clock', 'stopwatch'] as const, dv as 'countdown');
      else out[k] = str(v, 400, dv);
    }
  }
  return out as unknown as PropsMap[K];
}

/** Ids end up in HTML attributes and selectors: imported ones must be plain tokens. */
const safeId = (v: unknown, prefix: string): string => (typeof v === 'string' && /^[\w-]{1,40}$/.test(v) ? v : newId(prefix));

function cleanLayer(raw: unknown): Layer | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const kind = r.kind as LayerKind;
  if (!(kind in DEFAULT_PROPS)) return undefined;
  return {
    id: safeId(r.id, 'l'),
    name: str(r.name, 60, LAYER_LABELS[kind]),
    x: num(r.x, -1, 2, 0.1),
    y: num(r.y, -1, 2, 0.1),
    w: num(r.w, 0.01, 3, 0.3),
    h: num(r.h, 0.01, 3, 0.2),
    opacity: num(r.opacity, 0, 1, 1),
    visible: bool(r.visible, true),
    locked: bool(r.locked, false),
    radius: num(r.radius, 0, 2000, 0),
    border: num(r.border, 0, 60, 0),
    borderColor: isHex(r.borderColor) ? r.borderColor : '#42a5f5',
    shadow: bool(r.shadow, false),
    bright: num(r.bright, 0, 300, 100),
    contrast: num(r.contrast, 0, 300, 100),
    sat: num(r.sat, 0, 300, 100),
    kind,
    p: cleanProps(kind, r.p),
  } as Layer;
}

/** A stored or imported document made safe (unknown fields dropped, values clamped); undefined if unusable. */
export function normalizeDoc(raw: unknown): StudioDoc | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.scenes)) return undefined;
  const scenes: Scene[] = [];
  const ids = new Set<string>();
  for (const s of r.scenes.slice(0, 40)) {
    if (!s || typeof s !== 'object') continue;
    const so = s as Record<string, unknown>;
    let id = safeId(so.id, 's');
    if (ids.has(id)) id = newId('s');
    ids.add(id);
    const layers = Array.isArray(so.layers) ? (so.layers.slice(0, 60).map(cleanLayer).filter(Boolean) as Layer[]) : [];
    scenes.push({ id, name: str(so.name, 60, 'Scene'), bg: isHex(so.bg) ? so.bg : '#0b1018', layers });
  }
  if (!scenes.length) return undefined;
  const has = (id: unknown) => typeof id === 'string' && scenes.some((s) => s.id === id);
  const t = (r.transition ?? {}) as Record<string, unknown>;
  return {
    v: 1,
    scenes,
    programId: has(r.programId) ? (r.programId as string) : scenes[0].id,
    editId: has(r.editId) ? (r.editId as string) : scenes[0].id,
    format: oneOf(r.format, OUTPUTS.map(([k]) => k), '1080p'),
    fps: [24, 30, 60].includes(r.fps as number) ? (r.fps as number) : 30,
    transition: { kind: oneOf(t.kind, TRANSITIONS.map(([k]) => k), 'fade'), ms: num(t.ms, 0, 3000, 400) },
  };
}

// ── Operations (each returns a new document) ──

export function sceneById(doc: StudioDoc, id: string): Scene | undefined {
  return doc.scenes.find((s) => s.id === id);
}

const mapScene = (doc: StudioDoc, sceneId: string, fn: (s: Scene) => Scene): StudioDoc => ({ ...doc, scenes: doc.scenes.map((s) => (s.id === sceneId ? fn(s) : s)) });

export function addLayer(doc: StudioDoc, sceneId: string, layer: Layer): StudioDoc {
  return mapScene(doc, sceneId, (s) => ({ ...s, layers: [...s.layers, layer] }));
}

export function updateLayer(doc: StudioDoc, sceneId: string, layerId: string, patch: Partial<LayerCommon> & { p?: Record<string, unknown> }): StudioDoc {
  return mapScene(doc, sceneId, (s) => ({
    ...s,
    layers: s.layers.map((l) => (l.id === layerId ? ({ ...l, ...patch, p: patch.p ? { ...l.p, ...patch.p } : l.p } as Layer) : l)),
  }));
}

export function removeLayer(doc: StudioDoc, sceneId: string, layerId: string): StudioDoc {
  return mapScene(doc, sceneId, (s) => ({ ...s, layers: s.layers.filter((l) => l.id !== layerId) }));
}

export function duplicateLayer(doc: StudioDoc, sceneId: string, layerId: string): { doc: StudioDoc; id?: string } {
  const s = sceneById(doc, sceneId);
  const i = s?.layers.findIndex((l) => l.id === layerId) ?? -1;
  if (!s || i < 0) return { doc };
  const src = s.layers[i];
  const copy = { ...src, id: newId(), name: `${src.name} copy`, x: src.x + 0.02, y: src.y + 0.02, p: { ...src.p } } as Layer;
  const layers = [...s.layers.slice(0, i + 1), copy, ...s.layers.slice(i + 1)];
  return { doc: mapScene(doc, sceneId, (sc) => ({ ...sc, layers })), id: copy.id };
}

/** Reorders a layer: up / down one step, or to the top / bottom of the stack. */
export function moveLayer(doc: StudioDoc, sceneId: string, layerId: string, to: 'up' | 'down' | 'top' | 'bottom'): StudioDoc {
  return mapScene(doc, sceneId, (s) => {
    const i = s.layers.findIndex((l) => l.id === layerId);
    if (i < 0) return s;
    const layers = s.layers.slice();
    const [l] = layers.splice(i, 1);
    const j = to === 'top' ? layers.length : to === 'bottom' ? 0 : to === 'up' ? Math.min(layers.length, i + 1) : Math.max(0, i - 1);
    layers.splice(j, 0, l);
    return { ...s, layers };
  });
}

export function addScene(doc: StudioDoc, name: string, copyOf?: string): { doc: StudioDoc; id: string } {
  const src = copyOf ? sceneById(doc, copyOf) : undefined;
  const id = newId('s');
  const scene: Scene = src
    ? { id, name, bg: src.bg, layers: src.layers.map((l) => ({ ...l, id: newId(), p: { ...l.p } }) as Layer) }
    : { id, name, bg: '#0b1018', layers: [] };
  const at = src ? doc.scenes.indexOf(src) + 1 : doc.scenes.length;
  return { doc: { ...doc, scenes: [...doc.scenes.slice(0, at), scene, ...doc.scenes.slice(at)] }, id };
}

export function removeScene(doc: StudioDoc, sceneId: string): StudioDoc {
  if (doc.scenes.length <= 1) return doc;
  const i = doc.scenes.findIndex((s) => s.id === sceneId);
  if (i < 0) return doc;
  const scenes = doc.scenes.filter((s) => s.id !== sceneId);
  const near = scenes[Math.min(i, scenes.length - 1)].id;
  return { ...doc, scenes, programId: doc.programId === sceneId ? near : doc.programId, editId: doc.editId === sceneId ? near : doc.editId };
}

export function renameScene(doc: StudioDoc, sceneId: string, name: string): StudioDoc {
  return mapScene(doc, sceneId, (s) => ({ ...s, name: name.slice(0, 60) || s.name }));
}

export function moveScene(doc: StudioDoc, sceneId: string, dir: -1 | 1): StudioDoc {
  const i = doc.scenes.findIndex((s) => s.id === sceneId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= doc.scenes.length) return doc;
  const scenes = doc.scenes.slice();
  [scenes[i], scenes[j]] = [scenes[j], scenes[i]];
  return { ...doc, scenes };
}

/** Topmost visible, unlocked layer under (x, y) in output fractions. */
export function hitTest(scene: Scene, x: number, y: number, includeLocked = false): Layer | undefined {
  for (let i = scene.layers.length - 1; i >= 0; i--) {
    const l = scene.layers[i];
    if (!l.visible || (l.locked && !includeLocked)) continue;
    if (x >= l.x && x <= l.x + l.w && y >= l.y && y <= l.y + l.h) return l;
  }
  return undefined;
}

/** Snaps an edge / centre value to the output edges, centre and thirds when within `tol` (fractions). */
export function snap(v: number, tol = 0.012): number {
  for (const t of [0, 1 / 3, 0.5, 2 / 3, 1]) if (Math.abs(v - t) <= tol) return t;
  return v;
}

/**
 * How the outgoing (A) and incoming (B) scenes are drawn at transition progress t (0 → 1).
 * dx / dy are output fractions; scale is around the centre; clip is the visible fraction of B from the left (wipe).
 */
export function transitionStyle(kind: TransitionKind, t: number): { aAlpha: number; bAlpha: number; bDx: number; bDy: number; bScale: number; bClip: number } {
  const e = t <= 0 ? 0 : t >= 1 ? 1 : t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2; // ease-in-out
  switch (kind) {
    case 'cut':
      return { aAlpha: t >= 1 ? 0 : 1, bAlpha: t >= 1 ? 1 : 0, bDx: 0, bDy: 0, bScale: 1, bClip: 1 };
    case 'fade':
      return { aAlpha: 1, bAlpha: e, bDx: 0, bDy: 0, bScale: 1, bClip: 1 };
    case 'slide':
      return { aAlpha: 1, bAlpha: 1, bDx: 1 - e, bDy: 0, bScale: 1, bClip: 1 };
    case 'zoom':
      return { aAlpha: 1, bAlpha: e, bDx: 0, bDy: 0, bScale: 0.6 + 0.4 * e, bClip: 1 };
    case 'wipe':
      return { aAlpha: 1, bAlpha: 1, bDx: 0, bDy: 0, bScale: 1, bClip: e };
  }
}

/** Countdown / clock / stopwatch text at `now` for a layer whose timer started at `startedAt`. */
export function timerText(p: PropsMap['countdown'], startedAt: number, now: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  if (p.mode === 'clock') {
    const d = new Date(now);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  const elapsed = Math.max(0, now - startedAt);
  const ms = p.mode === 'stopwatch' ? elapsed : Math.max(0, p.minutes * 60_000 - elapsed);
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  return h ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}
