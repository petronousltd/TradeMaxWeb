/**
 * Webcam for livestreaming (Home / Tools → Webcam): a camera overlay that floats over TradeMax, made for streaming
 * the screen with OBS / Streamlabs / Zoom … or recording straight from TradeMax.
 *
 *  - Camera and resolution / frame rate choice, mirror, digital zoom, brightness / contrast / saturation.
 *  - Shape (rectangle, rounded, circle), border colour and width, shadow, opacity; drag anywhere, resize from the
 *    corner, snap to a corner.
 *  - Green screen: removes a key colour (tolerance adjustable) so you stand over the chart.
 *  - Name tag (name + handle) and an ON AIR badge with a stream timer.
 *  - Pop out: the camera in its own window (window-capture it in OBS); closing it brings it back.
 *  - Record: the TradeMax window (chart + camera + everything on screen), or the chart with the camera drawn in, with
 *    the microphone, saved as a .webm video. Snapshot saves a PNG of the camera.
 *  The camera never starts on its own: only when you turn it on. Nothing is uploaded anywhere.
 */

import { CommandStack } from '../drawing/history';
import { askText } from './askText';

/** The camera for other parts of TradeMax (Live Studio). */
export interface WebcamApi {
  /** The playing camera video, or undefined while the camera is off / starting. */
  video(): HTMLVideoElement | undefined;
  isOn(): boolean;
  on(): void;
  /** Hides the floating overlay without stopping the camera (the Studio shows it in its scenes instead). */
  setOverlayHidden(h: boolean): void;
}
let camApi: WebcamApi | undefined;
export function webcam(): WebcamApi | undefined {
  return camApi;
}

type Shape = 'rect' | 'rounded' | 'circle';
interface Prefs {
  deviceId: string;
  micId: string;
  res: number;
  fps: number;
  shape: Shape;
  mirror: boolean;
  zoom: number;
  border: number;
  borderColor: string;
  shadow: boolean;
  opacity: number;
  bright: number;
  contrast: number;
  sat: number;
  key: boolean;
  keyColor: string;
  keyTol: number;
  name: string;
  handle: string;
  recSource: 'window' | 'chart';
  recMic: boolean;
  /** Studio microphone: no echo cancellation / noise suppression / auto gain (use headphones). */
  studio: boolean;
  stereo: boolean;
  audioKbps: number;
  popBg: string;
  /** Geometry: left / top in px, width in px (height follows 16:9, or 1:1 for a circle). */
  x?: number;
  y?: number;
  w: number;
}

const KEY = 'trademax.webcam.v1';
const DEF: Prefs = {
  deviceId: '',
  micId: '',
  res: 720,
  fps: 30,
  shape: 'rounded',
  mirror: true,
  zoom: 1,
  border: 2,
  borderColor: '#42a5f5',
  shadow: true,
  opacity: 1,
  bright: 100,
  contrast: 100,
  sat: 100,
  key: false,
  keyColor: '#00b140',
  keyTol: 40,
  name: '',
  handle: '',
  recSource: 'window',
  recMic: true,
  studio: false,
  stereo: true,
  audioKbps: 256,
  popBg: '#000000',
  w: 320,
};

function loadPrefs(): Prefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Prefs> | null;
    if (!v || typeof v !== 'object') return { ...DEF };
    const p = { ...DEF, ...v };
    if (!['rect', 'rounded', 'circle'].includes(p.shape)) p.shape = DEF.shape;
    if (!RES_CHOICES.some(([r]) => r === p.res)) p.res = DEF.res;
    if (![15, 24, 30, 60, 120].includes(p.fps)) p.fps = DEF.fps;
    if (![128, 192, 256, 320].includes(p.audioKbps)) p.audioKbps = DEF.audioKbps;
    if (!['window', 'chart'].includes(p.recSource)) p.recSource = DEF.recSource;
    const num = (k: keyof Prefs, lo: number, hi: number) => {
      const n = Number(p[k]);
      (p as unknown as Record<string, number>)[k] = Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : (DEF[k] as number);
    };
    num('zoom', 1, 3);
    num('border', 0, 12);
    num('opacity', 0.2, 1);
    num('bright', 40, 200);
    num('contrast', 40, 200);
    num('sat', 0, 250);
    num('keyTol', 5, 150);
    num('w', 120, 1600);
    for (const k of ['borderColor', 'keyColor', 'popBg'] as const) if (!/^#[0-9a-f]{6}$/i.test(p[k])) p[k] = DEF[k];
    p.name = String(p.name ?? '').slice(0, 60);
    p.handle = String(p.handle ?? '').slice(0, 60);
    return p;
  } catch {
    return { ...DEF };
  }
}

/** Camera quality: height in px (16:9); 0 = the best the camera delivers. */
export const RES_CHOICES: Array<[number, string]> = [
  [480, '480p'],
  [720, '720p HD'],
  [1080, '1080p Full HD'],
  [1440, '1440p 2K'],
  [2160, '2160p 4K UHD'],
  [4320, '4320p 8K'],
  [0, 'Max (camera’s best)'],
];

/** Video bitrate for a recording: ~0.1 bit per pixel per frame (visually lossless for chart + camera), 4–120 Mbps. */
export function recordBitrate(w: number, h: number, fps: number): number {
  const v = w * h * fps * 0.1;
  return Math.round(Math.max(4_000_000, Math.min(120_000_000, Number.isFinite(v) ? v : 0)));
}

/** Recording formats, best first: H.264 (hardware encoded, plays everywhere) in MP4, then WebM. */
export const REC_MIMES = [
  'video/mp4;codecs=avc1.640033,opus',
  'video/mp4;codecs=avc1,opus',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/webm;codecs=h264,opus',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];
export function pickRecMime(ok: (m: string) => boolean): string {
  return REC_MIMES.find((m) => ok(m)) ?? '';
}

const CSS = `
.wc{position:fixed;z-index:2600;touch-action:none}
.wc[hidden]{display:none}
.wc-frame{position:relative;width:100%;height:100%;overflow:hidden;background:#05080d;box-sizing:border-box}
.wc-frame video,.wc-frame canvas{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.wc-frame canvas[hidden],.wc-frame video[hidden]{display:none}
.wc-name{position:absolute;left:8px;bottom:8px;max-width:calc(100% - 16px);background:linear-gradient(90deg,rgba(11,16,24,.88),rgba(11,16,24,.55));
  border-left:3px solid var(--wc-accent,#42a5f5);padding:3px 8px;border-radius:3px;color:#fff;font:600 13px 'Segoe UI',system-ui,sans-serif;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none}
.wc-name span{display:block;font-weight:400;font-size:11px;color:#cfd8e6}
.wc-name[hidden]{display:none}
.wc-badges{position:absolute;left:8px;top:8px;display:flex;gap:4px;pointer-events:none}
.wc-badge{background:#d32f2f;color:#fff;font:700 11px 'Segoe UI',system-ui,sans-serif;padding:2px 7px;border-radius:3px;letter-spacing:.4px}
.wc-badge.rec{background:#b71c1c}.wc-badge[hidden]{display:none}
.wc.wc-hide{opacity:0!important;pointer-events:none}
.wc-meter{position:absolute;right:8px;bottom:8px;display:flex;align-items:center;gap:4px;background:rgba(11,16,24,.75);border-radius:4px;padding:2px 5px;font-size:11px;pointer-events:none}
.wc-meter[hidden]{display:none}
.wc-meter b{display:block;width:46px;height:6px;background:#26324a;border-radius:3px;overflow:hidden}
.wc-meter i{display:block;height:100%;width:0;background:#4caf50;transition:width .06s linear}
.wc-msg{position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:12px;color:#cfd8e6;font:12px 'Segoe UI',system-ui,sans-serif;background:#0b1018}
.wc-msg[hidden]{display:none}
.wc-bar{position:absolute;right:0;bottom:calc(100% + 4px);display:flex;gap:3px;opacity:0;transition:opacity .15s}
.wc:hover .wc-bar,.wc.wc-open .wc-bar{opacity:1}
.wc-bar button{background:rgba(11,16,24,.82);border:1px solid #2f3b50;color:#f1e6d6;border-radius:5px;height:24px;min-width:26px;padding:0 6px;cursor:pointer;
  font:12px 'Segoe UI',system-ui,sans-serif}
.wc-bar button:hover{background:#26324a}.wc-bar button.on{background:#b71c1c;border-color:#ef5350}
.wc-grow{position:absolute;right:0;bottom:0;width:16px;height:16px;cursor:nwse-resize;
  background:linear-gradient(135deg,transparent 50%,rgba(241,230,214,.7) 50%,rgba(241,230,214,.7) 60%,transparent 60%,transparent 72%,rgba(241,230,214,.7) 72%,rgba(241,230,214,.7) 82%,transparent 82%)}
.wc-set{position:fixed;z-index:2700;width:300px;max-height:min(620px,calc(100vh - 24px));overflow:auto;background:#111824;border:1px solid #2f3b50;border-radius:10px;
  padding:10px 12px;color:#f1e6d6;font:12px 'Segoe UI',system-ui,sans-serif;box-shadow:0 10px 32px rgba(0,0,0,.55)}
.wc-set[hidden]{display:none}
.wc-set h4{margin:10px 0 4px;font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:#8d96aa}
.wc-set h4:first-child{margin-top:0}
.wc-set label{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:4px 0}
.wc-set select,.wc-set input[type=text]{background:#0b1018;border:1px solid #2f3b50;color:#f1e6d6;border-radius:5px;height:24px;width:170px;font:inherit}
.wc-set input[type=range]{width:150px;accent-color:#42a5f5}
.wc-set input[type=color]{width:40px;height:22px;padding:0;border:1px solid #2f3b50;background:none}
.wc-set .wc-row{display:flex;gap:4px;flex-wrap:wrap}
.wc-set button{background:#1b2433;border:1px solid #2f3b50;color:#f1e6d6;border-radius:5px;height:26px;padding:0 8px;cursor:pointer;font:inherit}
.wc-set button:hover{background:#26324a}
.wc-set .wc-note{color:#8d96aa;font-size:11px;line-height:1.4;margin:6px 0 0}
.wc-open-btn.on{background:rgba(239,83,80,.22)!important;border-radius:6px}
`;

const pad = (n: number) => String(n).padStart(2, '0');
const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
};
const stamp = () => {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const hexRgb = (h: string): [number, number, number] => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

/**
 * Green screen: pixels within `tol` of the key colour become transparent, with a soft edge band and spill
 * suppression (the key colour's channel is pulled down on the remaining edge pixels).
 */
export function chromaKey(data: Uint8ClampedArray, key: [number, number, number], tol: number): void {
  const [kr, kg, kb] = key;
  const soft = tol * 0.5;
  // The key's dominant channel: green screens spill green, blue screens spill blue.
  const dom = kg >= kr && kg >= kb ? 1 : kb >= kr ? 2 : 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const d = Math.sqrt((r - kr) * (r - kr) + (g - kg) * (g - kg) + (b - kb) * (b - kb));
    if (d < tol) data[i + 3] = 0;
    else if (d < tol + soft) {
      data[i + 3] = Math.round((255 * (d - tol)) / soft);
      const c = i + dom;
      const others = dom === 1 ? Math.max(r, b) : dom === 2 ? Math.max(r, g) : Math.max(g, b);
      if (data[c] > others) data[c] = others;
    }
  }
}

export function mountWebcam(): void {
  const prefs = loadPrefs();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(prefs));
    } catch {
      /* storage blocked */
    }
  };
  if (!document.getElementById('wc-style')) {
    const s = document.createElement('style');
    s.id = 'wc-style';
    s.textContent = CSS;
    document.head.append(s);
  }
  const media = navigator.mediaDevices;

  // ── Overlay ──
  const root = document.createElement('div');
  root.className = 'wc';
  root.hidden = true;
  root.innerHTML = `
    <div class="wc-frame">
      <video muted playsinline autoplay></video>
      <canvas hidden></canvas>
      <div class="wc-badges"><span class="wc-badge" data-w="live" hidden>● ON AIR</span><span class="wc-badge rec" data-w="rec" hidden>⏺ REC</span></div>
      <div class="wc-meter" data-w="meter" title="Microphone level" hidden>🎤<b><i></i></b></div>
      <div class="wc-name" data-w="name" hidden><b></b><span></span></div>
      <div class="wc-msg" data-w="msg">Starting the camera…</div>
    </div>
    <div class="wc-bar">
      <button data-w="set" title="Camera settings">⚙</button>
      <button data-w="studio" title="Live Studio: scenes, layers, transitions">Studio</button>
      <button data-w="air" title="ON AIR badge with a stream timer">● Live</button>
      <button data-w="recbtn" title="Record a video (MP4 / WebM)">⏺ Rec</button>
      <button data-w="snap" title="Save a snapshot (PNG)">📷</button>
      <button data-w="pop" title="Pop out: the camera in its own window (capture it in OBS)">⧉</button>
      <button data-w="close" title="Turn the camera off">✕</button>
    </div>
    <div class="wc-grow" title="Drag to resize"></div>`;
  document.body.append(root);
  const frame = root.querySelector<HTMLDivElement>('.wc-frame')!;
  // The badges and name tag live in the frame, which moves into the pop-out window: look there too.
  const w = <T extends HTMLElement>(k: string) => (root.querySelector<T>(`[data-w="${k}"]`) ?? frame.querySelector<T>(`[data-w="${k}"]`))!;
  const video = root.querySelector('video')!;
  const keyCanvas = root.querySelector('canvas')!;
  const msg = w('msg');

  // ── Settings panel ──
  const panel = document.createElement('div');
  panel.className = 'wc-set';
  panel.hidden = true;
  const range = (k: keyof Prefs, label: string, min: number, max: number, step: number) =>
    `<label>${label}<input type="range" data-p="${k}" min="${min}" max="${max}" step="${step}" /></label>`;
  panel.innerHTML = `
    <div class="wc-row"><button data-a="undo" title="Undo (Ctrl+Z)" disabled>↶ Undo</button><button data-a="redo" title="Redo (Ctrl+Y)" disabled>↷ Redo</button>
      <button data-a="resetall" title="Every setting back to the defaults (undoable)">Reset all</button></div>
    <h4>Presets</h4>
    <label>Look<select data-x="preset"></select></label>
    <div class="wc-row"><button data-a="papply">Apply</button><button data-a="psave">Save current as…</button><button data-a="pdel">Delete</button></div>
    <h4>Camera</h4>
    <label>Camera<select data-p="deviceId"></select></label>
    <label>Quality<select data-p="res">${RES_CHOICES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
    <label>Frame rate<select data-p="fps"><option value="15">15 fps</option><option value="24">24 fps</option><option value="30">30 fps</option><option value="60">60 fps</option><option value="120">120 fps</option></select></label>
    <p class="wc-note" data-info="cam">Camera off.</p>
    <label>Mirror<input type="checkbox" data-p="mirror" /></label>
    ${range('zoom', 'Zoom', 1, 3, 0.05)}
    <h4>Picture</h4>
    ${range('bright', 'Brightness', 40, 200, 1)}
    ${range('contrast', 'Contrast', 40, 200, 1)}
    ${range('sat', 'Saturation', 0, 250, 1)}
    <div class="wc-row"><button data-a="resetpic">Reset picture</button></div>
    <h4>Frame</h4>
    <label>Shape<select data-p="shape"><option value="rect">Rectangle</option><option value="rounded">Rounded</option><option value="circle">Circle</option></select></label>
    ${range('border', 'Border', 0, 12, 1)}
    <label>Border colour<input type="color" data-p="borderColor" /></label>
    <label>Shadow<input type="checkbox" data-p="shadow" /></label>
    ${range('opacity', 'Opacity', 0.2, 1, 0.01)}
    <div class="wc-row"><button data-a="tl">↖</button><button data-a="tr">↗</button><button data-a="bl">↙</button><button data-a="br">↘</button>
      <button data-a="small">S</button><button data-a="medium">M</button><button data-a="large">L</button></div>
    <h4>Green screen</h4>
    <label>Remove background colour<input type="checkbox" data-p="key" /></label>
    <label>Key colour<input type="color" data-p="keyColor" /></label>
    ${range('keyTol', 'Tolerance', 5, 150, 1)}
    <h4>Name tag</h4>
    <label>Name<input type="text" data-p="name" maxlength="60" placeholder="Your name" /></label>
    <label>Handle / title<input type="text" data-p="handle" maxlength="60" placeholder="@channel · Day trader" /></label>
    <h4>Recording &amp; pop-out</h4>
    <label>Record<select data-p="recSource"><option value="window">TradeMax window</option><option value="chart">Chart + camera</option></select></label>
    <label>Microphone<input type="checkbox" data-p="recMic" /></label>
    <label>Mic<select data-p="micId"></select></label>
    <p class="wc-note" data-info="mic">Microphone off.</p>
    <label title="No echo cancellation, noise suppression or auto gain: the microphone exactly as it sounds. Use headphones.">Studio sound<input type="checkbox" data-p="studio" /></label>
    <label>Stereo<input type="checkbox" data-p="stereo" /></label>
    <label>Audio quality<select data-p="audioKbps"><option value="128">128 kbps</option><option value="192">192 kbps</option><option value="256">256 kbps</option><option value="320">320 kbps (studio)</option></select></label>
    <label>Pop-out background<input type="color" data-p="popBg" /></label>
    <p class="wc-note">To stream: add TradeMax (or the popped-out camera window) as a Window Capture in OBS / Streamlabs. Recordings are saved as MP4 (H.264) when this PC supports it, otherwise WebM, on this computer; nothing is uploaded.</p>`;
  document.body.append(panel);
  const field = <T extends HTMLElement>(k: string) => panel.querySelector<T>(`[data-p="${k}"]`)!;

  // ── Look ──
  const height = () => (prefs.shape === 'circle' ? prefs.w : Math.round((prefs.w * 9) / 16));
  const place = () => {
    const h = height();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    prefs.w = Math.max(120, Math.min(prefs.w, vw - 8));
    const x = prefs.x ?? vw - prefs.w - 24;
    const y = prefs.y ?? vh - h - 48;
    root.style.left = `${Math.max(0, Math.min(vw - prefs.w, x))}px`;
    // Room above for the toolbar, which sits over the top edge.
    root.style.top = `${Math.max(32, Math.min(vh - h, y))}px`;
    root.style.width = `${prefs.w}px`;
    root.style.height = `${h}px`;
    placePanel();
  };
  const filterCss = () => `brightness(${prefs.bright}%) contrast(${prefs.contrast}%) saturate(${prefs.sat}%)`;
  const look = () => {
    const radius = prefs.shape === 'circle' ? '50%' : prefs.shape === 'rounded' ? '14px' : '2px';
    frame.style.borderRadius = radius;
    frame.style.border = prefs.border ? `${prefs.border}px solid ${prefs.borderColor}` : 'none';
    frame.style.boxShadow = prefs.shadow ? '0 8px 28px rgba(0,0,0,.55)' : 'none';
    root.style.opacity = String(prefs.opacity);
    frame.style.setProperty('--wc-accent', prefs.borderColor);
    const tf = `scale(${prefs.mirror ? -prefs.zoom : prefs.zoom}, ${prefs.zoom})`;
    video.style.transform = tf;
    keyCanvas.style.transform = tf;
    video.style.filter = filterCss();
    keyCanvas.style.filter = filterCss();
    if (popVideo) {
      popVideo.style.transform = tf;
      popVideo.style.filter = filterCss();
      popVideo.hidden = prefs.key;
    }
    // The chroma-keyed picture replaces the video; the frame turns see-through so the chart shows behind.
    video.hidden = prefs.key;
    keyCanvas.hidden = !prefs.key;
    frame.style.background = prefs.key ? 'transparent' : '#05080d';
    const tag = w('name');
    tag.hidden = !prefs.name && !prefs.handle;
    tag.querySelector('b')!.textContent = prefs.name;
    tag.querySelector('span')!.textContent = prefs.handle;
    tag.querySelector('span')!.hidden = !prefs.handle;
    // A circle has little room at the bottom: the tag sits centred.
    tag.style.left = prefs.shape === 'circle' ? '50%' : '8px';
    tag.style.transform = prefs.shape === 'circle' ? 'translateX(-50%)' : '';
    tag.style.bottom = prefs.shape === 'circle' ? '14%' : '8px';
    // Same for the ON AIR / REC badges: a circle would clip the top-left corner.
    const badges = root.querySelector<HTMLElement>('.wc-badges') ?? frame.querySelector<HTMLElement>('.wc-badges')!;
    badges.style.left = prefs.shape === 'circle' ? '50%' : '8px';
    badges.style.top = prefs.shape === 'circle' ? '9%' : '8px';
    badges.style.transform = prefs.shape === 'circle' ? 'translateX(-50%)' : '';
    place();
    if (popWin && !popWin.closed) popWin.document.body.style.background = prefs.popBg;
  };

  // ── Camera ──
  let stream: MediaStream | undefined;
  let keyRaf = 0;
  const stopStream = () => {
    for (const t of stream?.getTracks() ?? []) t.stop();
    stream = undefined;
    video.srcObject = null;
  };
  const explain = (e: unknown): string => {
    const n = (e as { name?: string })?.name ?? '';
    if (n === 'NotAllowedError' || n === 'SecurityError')
      return 'Camera access is blocked. Allow it in Windows Settings → Privacy & security → Camera ("Let desktop apps access your camera"), then try again.';
    if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'No camera found. Plug one in (or pick another in ⚙ settings) and try again.';
    if (n === 'NotReadableError' || n === 'AbortError') return 'The camera is busy in another app (Zoom, Teams, OBS…). Close it there or use OBS’s virtual camera, then try again.';
    return `The camera could not start${(e as Error)?.message ? `: ${(e as Error).message}` : ''}.`;
  };
  const listDevices = async () => {
    if (!media?.enumerateDevices) return;
    try {
      const all = await media.enumerateDevices();
      const fill = (sel: HTMLSelectElement, kind: MediaDeviceKind, cur: string, none: string) => {
        const list = all.filter((d) => d.kind === kind);
        sel.innerHTML =
          `<option value="">${none}</option>` +
          list.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `${kind === 'videoinput' ? 'Camera' : 'Microphone'} ${i + 1}`)}</option>`).join('');
        sel.value = list.some((d) => d.deviceId === cur) ? cur : '';
      };
      fill(field<HTMLSelectElement>('deviceId'), 'videoinput', prefs.deviceId, 'Default camera');
      fill(field<HTMLSelectElement>('micId'), 'audioinput', prefs.micId, 'Default microphone');
    } catch {
      /* no device list: the defaults still work */
    }
  };
  /** Shows a message over the camera, optionally with a Retry button. */
  const showMsg = (text: string, retry = false) => {
    msg.textContent = text;
    if (retry) {
      const b = document.createElement('button');
      b.textContent = 'Retry';
      b.dataset.w = 'retry';
      b.style.cssText = 'display:block;margin:8px auto 0;height:26px;padding:0 14px;border-radius:6px;border:1px solid #42a5f5;background:#1e4f8a;color:#fff;cursor:pointer';
      b.addEventListener('click', () => {
        reconnects = 0;
        void start();
      });
      msg.append(b);
    }
    msg.hidden = false;
  };
  let startSeq = 0;
  let reconnects = 0;
  /**
   * Opens the camera. Laptop cameras often cannot hold a mode they advertise (4K / 8K / "Max", or a frame rate the
   * light does not allow): the quality steps down 1080p → 720p → 480p until one works, a remembered camera that is
   * gone falls back to the default one, and a stream that Windows drops reconnects by itself.
   */
  const start = async () => {
    if (!media?.getUserMedia) return showMsg('This build has no camera support.');
    const seq = ++startSeq;
    stopStream();
    showMsg(reconnects ? `Camera stopped — reconnecting (${reconnects}/3)…` : 'Starting the camera…');
    const want = prefs.res || 4320;
    const ladder = [want, ...[1080, 720, 480].filter((h) => h < want)];
    const open = (h: number) =>
      media.getUserMedia({
        audio: false,
        video: {
          ...(prefs.deviceId ? { deviceId: { exact: prefs.deviceId } } : {}),
          width: { ideal: Math.round((h * 16) / 9) },
          height: { ideal: h },
          frameRate: { ideal: prefs.fps },
          // Max: native frames (no rescaling = sharpest, least lag) — only on the first try.
          ...(prefs.res === 0 && h === want ? { resizeMode: 'none' } : {}),
        } as MediaTrackConstraints,
      });
    let s: MediaStream | undefined;
    let lastErr: unknown;
    for (const h of ladder) {
      try {
        s = await open(h);
        break;
      } catch (e) {
        lastErr = e;
        const n = (e as { name?: string })?.name;
        if (n === 'NotAllowedError' || n === 'SecurityError') break; // blocked: lower quality will not help
        if (n === 'OverconstrainedError' && prefs.deviceId) {
          prefs.deviceId = ''; // a remembered camera that is gone
          save();
          try {
            s = await open(h);
            break;
          } catch (e2) {
            lastErr = e2;
          }
        }
      }
      if (seq !== startSeq) return;
    }
    // A newer start (setting changed meanwhile) or the camera was turned off: drop this one.
    if (seq !== startSeq || root.hidden) {
      for (const t of s?.getTracks() ?? []) t.stop();
      return;
    }
    if (!s) return showMsg(explain(lastErr), true);
    stream = s;
    const track = s.getVideoTracks()[0];
    // A talking head moves: favour smooth motion over per-frame sharpness when the encoder has to choose.
    if (track) track.contentHint = 'motion';
    video.srcObject = s;
    if (popVideo) popVideo.srcObject = s;
    void live().play().catch(() => undefined);
    msg.hidden = true;
    showCamInfo();
    track?.addEventListener('ended', () => {
      if (stream !== s || root.hidden) return;
      // Windows closed the camera (another app took it, privacy switch, driver reset, sleep): reconnect.
      if (reconnects >= 3) {
        stream = undefined;
        return showMsg('The camera stopped and could not reconnect. Another app may be using it, or the camera privacy switch / Windows camera access is off.', true);
      }
      reconnects++;
      setTimeout(() => {
        if (stream === s && !root.hidden) void start();
      }, 700 * reconnects);
    });
    // Stable for 15 s: later drops get a fresh set of reconnect attempts.
    setTimeout(() => {
      if (stream === s) reconnects = 0;
    }, 15_000);
    void listDevices();
    void startMic();
    runKey();
  };

  // ── Microphone (kept open with the camera so you can see it picks you up; recordings use it) ──
  let micStream: MediaStream | undefined;
  let audioCtx: AudioContext | undefined;
  let meterRaf = 0;
  const micConstraints = (): MediaTrackConstraints => {
    // 48 kHz, stereo when the mic has it; "Studio sound" turns the voice-call processing off.
    const clean = !prefs.studio;
    return {
      ...(prefs.micId ? { deviceId: { exact: prefs.micId } } : {}),
      sampleRate: { ideal: 48_000 },
      channelCount: { ideal: prefs.stereo ? 2 : 1 },
      echoCancellation: clean,
      noiseSuppression: clean,
      autoGainControl: clean,
    };
  };
  function stopMic() {
    cancelAnimationFrame(meterRaf);
    for (const t of micStream?.getTracks() ?? []) t.stop();
    micStream = undefined;
    void audioCtx?.close().catch(() => undefined);
    audioCtx = undefined;
    const m = w('meter');
    m.hidden = true;
  }
  async function startMic(): Promise<void> {
    stopMic();
    const info = panel.querySelector<HTMLElement>('[data-info="mic"]');
    if (!prefs.recMic || root.hidden) {
      if (info) info.textContent = 'Microphone off.';
      return;
    }
    try {
      micStream = await media.getUserMedia({ audio: micConstraints() });
    } catch (e) {
      const n = (e as { name?: string })?.name;
      // A remembered mic that is gone: the default one.
      if (prefs.micId && n === 'OverconstrainedError') {
        prefs.micId = '';
        save();
        return startMic();
      }
      if (info)
        info.textContent =
          n === 'NotAllowedError' ? 'Microphone blocked: allow it in Windows Settings → Privacy & security → Microphone.' : n === 'NotFoundError' ? 'No microphone found.' : `Microphone could not start (${n || 'error'}).`;
      return;
    }
    if (root.hidden) return stopMic();
    const tr = micStream.getAudioTracks()[0];
    const st = tr?.getSettings();
    if (info) info.textContent = `Mic: ${tr?.label || 'default'} · ${st?.sampleRate ? `${Math.round(st.sampleRate / 1000)} kHz` : ''} ${st?.channelCount === 2 ? 'stereo' : 'mono'}`;
    // Level meter (the preview stays muted so your speakers do not echo).
    try {
      audioCtx = new AudioContext();
      const an = audioCtx.createAnalyser();
      an.fftSize = 512;
      audioCtx.createMediaStreamSource(micStream).connect(an);
      const buf = new Float32Array(an.fftSize);
      const m = w('meter');
      const bar = m.querySelector<HTMLElement>('i')!;
      m.hidden = false;
      let peak = 0;
      const tick = () => {
        meterRaf = requestAnimationFrame(tick);
        an.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += v * v;
        const db = 20 * Math.log10(Math.sqrt(sum / buf.length) || 1e-6);
        const lvl = Math.max(0, Math.min(1, (db + 60) / 60));
        peak = Math.max(lvl, peak - 0.02);
        bar.style.width = `${Math.round(peak * 100)}%`;
        bar.style.background = peak > 0.9 ? '#ef5350' : peak > 0.7 ? '#ffb74d' : '#4caf50';
      };
      tick();
    } catch {
      /* no meter: recording still works */
    }
  }
  media?.addEventListener?.('devicechange', () => {
    void listDevices();
    // A camera plugged back in while it was lost: pick it up again.
    if (!root.hidden && (!stream || stream.getVideoTracks()[0]?.readyState === 'ended')) {
      reconnects = 0;
      void start();
    }
  });

  /** What the camera actually delivers (a 4K / 8K choice gives the camera's best when it cannot do more). */
  const showCamInfo = () => {
    const el = panel.querySelector<HTMLElement>('[data-info="cam"]');
    if (!el) return;
    const s = stream?.getVideoTracks()[0]?.getSettings();
    if (!s?.width) {
      el.textContent = 'Camera off.';
      return;
    }
    const fr = Math.round(s.frameRate ?? 0);
    const wantH = prefs.res;
    const short = wantH > 0 && (s.height ?? 0) < wantH;
    el.textContent =
      `Live: ${s.width}×${s.height} at ${fr} fps.` +
      (short ? ` This camera’s best is ${s.height}p — ${wantH >= 2160 ? (wantH === 4320 ? '8K needs an 8K camera (or a capture card).' : '4K needs a 4K camera (or a capture card).') : 'pick a lower quality or another camera.'}` : '') +
      (fr && fr < prefs.fps - 1 ? ` Asked for ${prefs.fps} fps: more light helps cameras keep the frame rate.` : '');
  };

  // Green screen loop (only while keying). Runs once per NEW camera frame when the browser can tell (no wasted
  // work, no extra frame of delay), otherwise once per screen refresh.
  let keyGen = 0;
  const runKey = () => {
    cancelAnimationFrame(keyRaf);
    const gen = ++keyGen;
    if (!prefs.key) return;
    const g = keyCanvas.getContext('2d', { willReadFrequently: true });
    if (!g) return;
    type FrameCb = (cb: () => void) => number;
    const next = (fn: () => void) => {
      const src = live() as HTMLVideoElement & { requestVideoFrameCallback?: FrameCb };
      if (src.requestVideoFrameCallback && src.readyState >= 2) src.requestVideoFrameCallback(fn);
      else keyRaf = requestAnimationFrame(fn);
    };
    const tick = () => {
      if (gen !== keyGen) return;
      next(tick);
      const src = live();
      if (!prefs.key || !stream || src.readyState < 2) return;
      // Work at display size (≤ 1280 px wide): sharp on the overlay, still cheap per frame.
      const cw = Math.min(1280, Math.round(frame.clientWidth * (window.devicePixelRatio || 1)));
      const ch = Math.max(1, Math.round((cw * (frame.clientHeight || 1)) / (frame.clientWidth || 1)));
      if (keyCanvas.width !== cw || keyCanvas.height !== ch) {
        keyCanvas.width = cw;
        keyCanvas.height = ch;
      }
      drawCover(g, src, cw, ch);
      const img = g.getImageData(0, 0, cw, ch);
      chromaKey(img.data, hexRgb(prefs.keyColor), prefs.keyTol);
      g.putImageData(img, 0, 0);
    };
    tick();
  };

  const turnOn = () => {
    root.hidden = false;
    setBtns(true);
    look();
    void start();
  };
  const turnOff = () => {
    if (rec) stopRec();
    closePop();
    cancelAnimationFrame(keyRaf);
    keyGen++;
    startSeq++; // a start still in progress is dropped
    stopStream();
    stopMic();
    root.hidden = true;
    panel.hidden = true;
    root.classList.remove('wc-open');
    setAir(false);
    setBtns(false);
  };
  const setBtns = (on: boolean) => {
    for (const b of document.querySelectorAll('.wc-open-btn')) b.classList.toggle('on', on);
  };

  // ── Drag / resize ──
  const drag = (e: PointerEvent, resize: boolean) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    const sx = e.clientX;
    const sy = e.clientY;
    const ox = root.offsetLeft;
    const oy = root.offsetTop;
    const ow = prefs.w;
    const move = (ev: PointerEvent) => {
      if (resize) prefs.w = Math.max(120, Math.min(window.innerWidth - ox, ow + ev.clientX - sx));
      else {
        prefs.x = ox + ev.clientX - sx;
        prefs.y = oy + ev.clientY - sy;
      }
      place();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      save();
      commit(resize ? 'Resize' : 'Move');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  frame.addEventListener('pointerdown', (e) => drag(e, false));
  root.querySelector<HTMLElement>('.wc-grow')!.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    drag(e, true);
  });

  // ── Settings wiring ──
  function placePanel() {
    if (panel.hidden) return;
    const r = root.getBoundingClientRect();
    const pw = panel.offsetWidth || 300;
    const ph = panel.offsetHeight || 400;
    let x = r.left - pw - 10;
    if (x < 8) x = Math.min(window.innerWidth - pw - 8, r.right + 10);
    const y = Math.max(8, Math.min(window.innerHeight - ph - 8, r.bottom - ph));
    panel.style.left = `${Math.max(8, x)}px`;
    panel.style.top = `${y}px`;
  }
  const syncFields = () => {
    for (const el of panel.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-p]')) {
      const k = el.dataset.p as keyof Prefs;
      const v = prefs[k];
      if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = !!v;
      else if (k !== 'deviceId' && k !== 'micId') el.value = String(v ?? '');
    }
  };
  panel.addEventListener('input', (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.p as keyof Prefs | undefined;
    if (!k) return;
    const p = prefs as unknown as Record<string, unknown>;
    if (el instanceof HTMLInputElement && el.type === 'checkbox') p[k] = el.checked;
    else if (el.type === 'range' || k === 'res' || k === 'fps' || k === 'audioKbps') p[k] = Number(el.value);
    else p[k] = el.value;
    save();
    look();
    if (k === 'deviceId' || k === 'res' || k === 'fps') {
      reconnects = 0;
      void start();
    }
    if (k === 'recMic' || k === 'micId' || k === 'studio' || k === 'stereo') void startMic();
    if (k === 'key') runKey();
  });
  // ── Undo / redo, reset, presets: every setting, move and resize can be taken back ──
  const history = new CommandStack<Prefs>(150);
  const snap = (): Prefs => JSON.parse(JSON.stringify(prefs)) as Prefs;
  let committed = snap();
  const same = (a: Prefs, b: Prefs) => JSON.stringify(a) === JSON.stringify(b);
  const updateUndo = () => {
    const u = panel.querySelector<HTMLButtonElement>('[data-a="undo"]');
    const r = panel.querySelector<HTMLButtonElement>('[data-a="redo"]');
    if (u) u.disabled = !history.canUndo;
    if (r) r.disabled = !history.canRedo;
  };
  function commit(label: string) {
    const now = snap();
    if (same(now, committed)) return;
    history.push(label, committed, now);
    committed = now;
    updateUndo();
  }
  /** Puts every setting back to `st` and applies it (restarting the camera only when the camera choice changed). */
  const restore = (st: Prefs) => {
    const before = snap();
    const p = prefs as unknown as Record<string, unknown>;
    for (const k of new Set([...Object.keys(prefs), ...Object.keys(st)])) p[k] = (st as unknown as Record<string, unknown>)[k];
    committed = snap();
    save();
    syncFields();
    look();
    if (before.deviceId !== prefs.deviceId || before.res !== prefs.res || before.fps !== prefs.fps) void start();
    if (before.key !== prefs.key) runKey();
    updateUndo();
  };
  const undo = () => {
    const r = history.undo();
    if (r) restore(r.state);
  };
  const redo = () => {
    const r = history.redo();
    if (r) restore(r.state);
  };
  // Sliders: one undo step per drag (the change event fires on release); other fields on each change.
  panel.addEventListener('change', (e) => {
    const k = (e.target as HTMLElement).dataset.p;
    if (k) commit(k);
  });

  /** Looks you can save and re-apply (camera / mic choice and position are not part of a look). */
  type Look = Omit<Prefs, 'deviceId' | 'micId' | 'x' | 'y'>;
  const PRESET_KEY = 'trademax.webcam.presets.v1';
  const BUILT_IN: Array<[string, Partial<Look>]> = [
    ['Streamer — circle', { shape: 'circle', w: 260, border: 3, shadow: true, opacity: 1, key: false }],
    ['Podcast — large', { shape: 'rounded', w: 560, border: 2, shadow: true, opacity: 1, key: false }],
    ['Minimal — small', { shape: 'rounded', w: 200, border: 0, shadow: false, opacity: 0.95, key: false }],
    ['Green screen — over the chart', { shape: 'rect', w: 420, border: 0, shadow: false, key: true }],
  ];
  const loadPresets = (): Array<{ name: string; look: Look }> => {
    try {
      const v = JSON.parse(localStorage.getItem(PRESET_KEY) ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x) => x && typeof x.name === 'string' && x.look && typeof x.look === 'object') : [];
    } catch {
      return [];
    }
  };
  const savePresets = (list: Array<{ name: string; look: Look }>) => {
    try {
      localStorage.setItem(PRESET_KEY, JSON.stringify(list));
    } catch {
      /* storage blocked */
    }
  };
  const lookOf = (): Look => {
    const { deviceId: _d, micId: _m, x: _x, y: _y, ...rest } = snap();
    return rest;
  };
  const presetSel = () => panel.querySelector<HTMLSelectElement>('[data-x="preset"]')!;
  const fillPresets = (pick?: string) => {
    const sel = presetSel();
    const mine = loadPresets();
    sel.innerHTML =
      `<optgroup label="Built in">${BUILT_IN.map(([n]) => `<option value="b:${esc(n)}">${esc(n)}</option>`).join('')}</optgroup>` +
      (mine.length ? `<optgroup label="My presets">${mine.map((p) => `<option value="u:${esc(p.name)}">${esc(p.name)}</option>`).join('')}</optgroup>` : '');
    if (pick) sel.value = pick;
  };
  const applyPresetUndoable = () => {
    const v = presetSel().value;
    const name = v.slice(2);
    const look = v.startsWith('b:') ? BUILT_IN.find(([n]) => n === name)?.[1] : loadPresets().find((p) => p.name === name)?.look;
    if (!look) return;
    const before = snap();
    restore({ ...before, ...look });
    const after = snap();
    if (!same(before, after)) {
      history.push(`Preset ${name}`, before, after);
      updateUndo();
    }
  };

  window.addEventListener(
    'keydown',
    (e) => {
      if (panel.hidden || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      const inPanel = panel.contains(document.activeElement) || panel.matches(':hover') || root.matches(':hover');
      if (!inPanel) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) undo();
      else if (k === 'y' || (k === 'z' && e.shiftKey)) redo();
      else return;
      // The camera's settings own the shortcut while you work on them (drawings keep theirs elsewhere).
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );

  panel.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (!a) return;
    if (a === 'undo') return undo();
    if (a === 'redo') return redo();
    if (a === 'papply') return applyPresetUndoable();
    if (a === 'resetall') {
      const before = snap();
      restore({ ...DEF, deviceId: prefs.deviceId, micId: prefs.micId });
      const after = snap();
      if (!same(before, after)) {
        history.push('Reset all', before, after);
        updateUndo();
      }
      return;
    }
    if (a === 'psave') {
      const cur = presetSel().value;
      void askText('Save this look as a preset', cur.startsWith('u:') ? cur.slice(2) : '', { okLabel: 'Save' }).then((name) => {
        const n = name?.trim().slice(0, 40);
        if (!n) return;
        savePresets([...loadPresets().filter((p) => p.name !== n), { name: n, look: lookOf() }]);
        fillPresets(`u:${n}`);
      });
      return;
    }
    if (a === 'pdel') {
      const cur = presetSel().value;
      if (!cur.startsWith('u:')) return alert('Built-in presets cannot be deleted.');
      if (!confirm(`Delete preset "${cur.slice(2)}"?`)) return;
      savePresets(loadPresets().filter((p) => p.name !== cur.slice(2)));
      fillPresets();
      return;
    }
    const m = 16;
    const h = height();
    if (a === 'resetpic') Object.assign(prefs, { bright: 100, contrast: 100, sat: 100, zoom: 1 });
    else if (a === 'tl') Object.assign(prefs, { x: m, y: 120 });
    else if (a === 'tr') Object.assign(prefs, { x: window.innerWidth - prefs.w - m, y: 120 });
    else if (a === 'bl') Object.assign(prefs, { x: m, y: window.innerHeight - h - 40 });
    else if (a === 'br') Object.assign(prefs, { x: window.innerWidth - prefs.w - m, y: window.innerHeight - h - 40 });
    else if (a === 'small' || a === 'medium' || a === 'large') {
      const r = root.getBoundingClientRect();
      prefs.w = a === 'small' ? 220 : a === 'medium' ? 320 : 480;
      // Keep the corner nearest the window edge where it is.
      if (r.left + r.width / 2 > window.innerWidth / 2) prefs.x = r.right - prefs.w;
    }
    save();
    syncFields();
    look();
    commit(a);
  });
  w('set').addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    root.classList.toggle('wc-open', !panel.hidden);
    if (!panel.hidden) {
      fillPresets(presetSel().value || undefined);
      updateUndo();
      syncFields();
      void listDevices();
      placePanel();
    }
  });
  w('close').addEventListener('click', turnOff);
  w('studio').addEventListener('click', () => window.dispatchEvent(new Event('tm-open-studio')));
  // Shared with the Live Studio: it draws this camera into its scenes (one camera, opened once).
  camApi = {
    video: () => {
      const v = live();
      return stream && v.readyState >= 2 ? v : undefined;
    },
    isOn: () => !root.hidden,
    on: () => {
      if (root.hidden) turnOn();
    },
    setOverlayHidden: (h: boolean) => root.classList.toggle('wc-hide', h),
  };
  window.addEventListener('resize', () => {
    if (!root.hidden) place();
  });

  // ── ON AIR badge ──
  let airStart = 0;
  let airTimer = 0;
  const setAir = (on: boolean) => {
    window.clearInterval(airTimer);
    airStart = on ? Date.now() : 0;
    w('air').classList.toggle('on', on);
    w('live').hidden = !on;
    if (on) {
      const upd = () => (w('live').textContent = `● ON AIR ${clock(Date.now() - airStart)}`);
      upd();
      airTimer = window.setInterval(upd, 1000);
    }
  };
  w('air').addEventListener('click', () => setAir(!airStart));

  // ── Snapshot ──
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
  w('snap').addEventListener('click', () => {
    const src = live();
    if (!stream || src.readyState < 2) return;
    const c = document.createElement('canvas');
    c.width = src.videoWidth;
    c.height = src.videoHeight;
    const g = c.getContext('2d')!;
    g.filter = filterCss();
    if (prefs.mirror) {
      g.translate(c.width, 0);
      g.scale(-1, 1);
    }
    g.drawImage(src, 0, 0);
    c.toBlob((b) => b && download(b, `TradeMax-camera-${stamp()}.png`), 'image/png');
  });

  // ── Recording ──
  let rec: { mr: MediaRecorder; stop: () => void; started: number; timer: number } | undefined;
  const pickMime = () => (typeof MediaRecorder === 'undefined' ? '' : pickRecMime((m) => MediaRecorder.isTypeSupported(m)));
  /** Chart + camera composed on a canvas (works without screen capture). */
  const chartComposite = (): { stream: MediaStream; stop: () => void } | undefined => {
    const chart = document.getElementById('chart') as HTMLCanvasElement | null;
    if (!chart) return undefined;
    const out = document.createElement('canvas');
    out.width = chart.width;
    out.height = chart.height;
    const g = out.getContext('2d')!;
    const draw = () => {
      g.drawImage(chart, 0, 0, out.width, out.height);
      if (root.hidden || popWin || !stream || video.readyState < 2) return;
      const cr = chart.getBoundingClientRect();
      const fr = frame.getBoundingClientRect();
      const sx = out.width / (cr.width || 1);
      const sy = out.height / (cr.height || 1);
      const x = (fr.left - cr.left) * sx;
      const y = (fr.top - cr.top) * sy;
      const fw = fr.width * sx;
      const fh = fr.height * sy;
      g.save();
      g.globalAlpha = prefs.opacity;
      g.beginPath();
      if (prefs.shape === 'circle') g.ellipse(x + fw / 2, y + fh / 2, fw / 2, fh / 2, 0, 0, Math.PI * 2);
      else if (prefs.shape === 'rounded' && 'roundRect' in g) g.roundRect(x, y, fw, fh, 14 * sx);
      else g.rect(x, y, fw, fh);
      g.clip();
      g.translate(x + fw / 2, y + fh / 2);
      g.scale(prefs.mirror ? -prefs.zoom : prefs.zoom, prefs.zoom);
      g.filter = filterCss();
      if (prefs.key) g.drawImage(keyCanvas, -fw / 2, -fh / 2, fw, fh);
      else drawCover(g, video, fw, fh, -fw / 2, -fh / 2);
      g.restore();
      if (prefs.border) {
        g.save();
        g.globalAlpha = prefs.opacity;
        g.strokeStyle = prefs.borderColor;
        g.lineWidth = prefs.border * sx;
        g.beginPath();
        if (prefs.shape === 'circle') g.ellipse(x + fw / 2, y + fh / 2, fw / 2, fh / 2, 0, 0, Math.PI * 2);
        else if (prefs.shape === 'rounded' && 'roundRect' in g) g.roundRect(x, y, fw, fh, 14 * sx);
        else g.rect(x, y, fw, fh);
        g.stroke();
        g.restore();
      }
      if (prefs.name || prefs.handle) {
        const fs = 13 * sx;
        g.font = `600 ${fs}px 'Segoe UI', system-ui, sans-serif`;
        const tw = Math.max(g.measureText(prefs.name).width, prefs.handle ? (g.measureText(prefs.handle).width * 11) / 13 : 0) + 20 * sx;
        const th = (prefs.handle ? 36 : 22) * sy;
        const tx = prefs.shape === 'circle' ? x + fw / 2 - tw / 2 : x + 8 * sx;
        const ty = prefs.shape === 'circle' ? y + fh * 0.86 - th : y + fh - th - 8 * sy;
        g.fillStyle = 'rgba(11,16,24,0.82)';
        g.fillRect(tx, ty, tw, th);
        g.fillStyle = prefs.borderColor;
        g.fillRect(tx, ty, 3 * sx, th);
        g.fillStyle = '#fff';
        g.fillText(prefs.name, tx + 10 * sx, ty + 16 * sy);
        if (prefs.handle) {
          g.font = `400 ${11 * sx}px 'Segoe UI', system-ui, sans-serif`;
          g.fillStyle = '#cfd8e6';
          g.fillText(prefs.handle, tx + 10 * sx, ty + 30 * sy);
        }
      }
    };
    const t = window.setInterval(draw, 1000 / prefs.fps);
    draw();
    const s = out.captureStream(prefs.fps);
    return { stream: s, stop: () => window.clearInterval(t) };
  };
  const startRec = async () => {
    if (typeof MediaRecorder === 'undefined') return alert('Recording is not available in this build.');
    let cap: MediaStream | undefined;
    let stopSource = () => undefined as void;
    try {
      if (prefs.recSource === 'window') {
        cap = await media.getDisplayMedia({ video: { frameRate: prefs.fps }, audio: false });
      } else {
        const c = chartComposite();
        if (!c) return alert('No chart to record.');
        cap = c.stream;
        stopSource = c.stop;
      }
    } catch (e) {
      const n = (e as { name?: string })?.name;
      if (n !== 'NotAllowedError' && n !== 'AbortError') alert(`Recording could not start: ${(e as Error)?.message ?? e}`);
      return;
    }
    const tracks = [...cap.getVideoTracks()];
    if (prefs.recMic) {
      // The microphone already open with the camera (a copy, so stopping the recording leaves it running).
      if (!micStream) await startMic();
      if (micStream) tracks.push(...micStream.getAudioTracks().map((t) => t.clone()));
    }
    const mixed = new MediaStream(tracks);
    const mime = pickMime();
    // Bitrate follows what is actually recorded (pixels × frame rate), up to 120 Mbps for 8K.
    const vs = cap.getVideoTracks()[0]?.getSettings() ?? {};
    const vbps = recordBitrate(vs.width ?? 1920, vs.height ?? 1080, vs.frameRate ?? prefs.fps);
    const mr = new MediaRecorder(mixed, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: vbps, audioBitsPerSecond: prefs.audioKbps * 1000 });
    const chunks: Blob[] = [];
    mr.ondataavailable = (ev) => {
      if (ev.data.size) chunks.push(ev.data);
    };
    mr.onstop = () => {
      for (const t of tracks) t.stop();
      stopSource();
      if (chunks.length) download(new Blob(chunks, { type: (mime || 'video/webm').split(';')[0] }), `TradeMax-recording-${stamp()}.${mime.startsWith('video/mp4') ? 'mp4' : 'webm'}`);
    };
    // The capture ended from outside (window closed, permission revoked): finish the file.
    cap.getVideoTracks()[0]?.addEventListener('ended', () => stopRec());
    const started = Date.now();
    const timer = window.setInterval(() => (w('rec').textContent = `⏺ REC ${clock(Date.now() - started)}`), 1000);
    rec = { mr, stop: () => mr.state !== 'inactive' && mr.stop(), started, timer };
    mr.start(1000);
    w('rec').hidden = false;
    w('rec').textContent = '⏺ REC 00:00:00';
    w('recbtn').classList.add('on');
    w('recbtn').textContent = '■ Stop';
  };
  function stopRec() {
    if (!rec) return;
    window.clearInterval(rec.timer);
    rec.stop();
    rec = undefined;
    w('rec').hidden = true;
    w('recbtn').classList.remove('on');
    w('recbtn').textContent = '⏺ Rec';
  }
  w('recbtn').addEventListener('click', () => (rec ? stopRec() : void startRec()));

  // ── Pop out ──
  let popWin: Window | undefined;
  let popVideo: HTMLVideoElement | undefined;
  /** The video that is playing: the pop-out's while popped out (a detached element is paused). */
  function live(): HTMLVideoElement {
    return popVideo ?? video;
  }
  let popPoll = 0;
  function closePop() {
    if (popWin && !popWin.closed) popWin.close();
    bringBack();
  }
  function bringBack() {
    if (!popWin) return;
    window.clearInterval(popPoll);
    popWin = undefined;
    root.insertBefore(document.adoptNode(frame), root.firstChild);
    if (popVideo) {
      popVideo.srcObject = null;
      frame.replaceChild(video, popVideo);
      popVideo = undefined;
    }
    frame.style.width = '';
    frame.style.height = '';
    root.style.visibility = '';
    video.srcObject = stream ?? null;
    void video.play().catch(() => undefined);
    look();
  }
  w('pop').addEventListener('click', () => {
    if (popWin && !popWin.closed) return popWin.focus();
    const child = window.open('', 'tm-pop-webcam', `popup=yes,width=${Math.round(Math.max(320, prefs.w * 1.5))},height=${Math.round(Math.max(200, height() * 1.5))}`);
    if (!child) return alert('The pop-out window was blocked.');
    const d = child.document;
    d.open();
    d.write('<!doctype html><html><head><meta charset="utf-8"><title>TradeMax — Camera</title></head><body></body></html>');
    d.close();
    const st = d.createElement('style');
    st.textContent = `html,body{margin:0;height:100%;overflow:hidden}body{display:grid;place-items:center}${CSS}
      .wc-frame{width:100vw!important;height:100vh!important;border:0!important;border-radius:0!important;box-shadow:none!important}`;
    d.head.append(st);
    d.body.style.background = prefs.popBg;
    // A <video> moved into another window stops playing: the pop-out gets its own video on the same camera stream
    // (the main one stays behind, still feeding the green-screen canvas), swapped back on close.
    const pv = d.createElement('video');
    pv.muted = true;
    pv.autoplay = true;
    pv.playsInline = true;
    pv.style.cssText = video.style.cssText;
    pv.hidden = video.hidden;
    frame.replaceChild(pv, video);
    d.body.append(d.adoptNode(frame));
    pv.srcObject = stream ?? null;
    void pv.play().catch(() => undefined);
    popVideo = pv;
    popWin = child;
    root.style.visibility = 'hidden';
    child.addEventListener('pagehide', bringBack);
    popPoll = window.setInterval(() => {
      if (child.closed) bringBack();
    }, 700);
  });
  window.addEventListener('beforeunload', () => {
    if (popWin && !popWin.closed) popWin.close();
    stopRec();
    stopStream();
  });

  // ── Ribbon buttons: Home and Tools ──
  const add = (paneSel: string) => {
    const pane = document.querySelector<HTMLElement>(paneSel);
    if (!pane || pane.querySelector('.wc-open-btn')) return;
    const g = document.createElement('div');
    g.className = 'rgroup';
    g.dataset.rfitPin = '1';
    g.innerHTML = `<div class="rrow"><button class="rbig wc-open-btn" title="Webcam for livestreaming: camera overlay over the chart (drag, resize, circle / rounded frame, green screen, name tag, ON AIR timer), pop-out window for OBS, and recording of TradeMax with your camera and microphone. Click again to turn the camera off."><span>🎥</span>Webcam</button></div><div class="rcap">Stream</div>`;
    pane.append(g);
    g.querySelector('button')!.addEventListener('click', () => (root.hidden ? turnOn() : turnOff()));
  };
  add('[data-rpane="home"]');
  add('[data-rpane="toolsR"]');
}

/** Draws `src` covering (w × h) at (x, y), cropping the overflow like object-fit: cover. */
export function drawCover(g: CanvasRenderingContext2D, src: HTMLVideoElement, w: number, h: number, x = 0, y = 0): void {
  const vw = src.videoWidth || w;
  const vh = src.videoHeight || h;
  const s = Math.max(w / vw, h / vh);
  const cw = w / s;
  const ch = h / s;
  g.drawImage(src, (vw - cw) / 2, (vh - ch) / 2, cw, ch, x, y, w, h);
}
