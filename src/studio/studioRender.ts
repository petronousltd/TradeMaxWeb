import type { Layer, LayerOf, Scene, TransitionKind } from './studioModel';
import { timerText, transitionStyle } from './studioModel';
import { chromaKey, drawCover } from '../ui/webcamMount';

/** What the renderer draws from: live camera, app canvases, loaded images, market data, timers. */
export interface RenderSources {
  camera(): HTMLVideoElement | undefined;
  canvas(source: 'chart' | 'dom'): HTMLCanvasElement | null;
  /** A decoded image for a data URL, or undefined while it loads. */
  image(src: string): HTMLImageElement | undefined;
  ticker(): { symbol: string; price: number; change: number } | undefined;
  /** When a countdown / stopwatch layer started counting. */
  timerStart(layerId: string): number;
  /** When the scene appeared on this output (lower thirds slide in from then). */
  shownAt(sceneId: string): number;
  /** Scratch canvas per layer (green screen). */
  scratch(layerId: string): HTMLCanvasElement;
  now: number;
}

const FONT = "'Segoe UI', system-ui, -apple-system, sans-serif";
const hexA = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const ease = (t: number) => (t >= 1 ? 1 : 1 - (1 - t) ** 3);

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + rr, y);
  g.arcTo(x + w, y, x + w, y + h, rr);
  g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr);
  g.arcTo(x, y, x + w, y, rr);
  g.closePath();
}

/** Path of the layer frame (rounded rect, or ellipse for a circle camera). */
function framePath(g: CanvasRenderingContext2D, l: Layer, x: number, y: number, w: number, h: number, k: number): void {
  if (l.kind === 'camera' && l.p.shape === 'circle') {
    g.beginPath();
    g.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
  } else {
    const r = l.kind === 'camera' && l.p.shape === 'rect' ? 0 : l.radius * k;
    roundRect(g, x, y, w, h, r);
  }
}

function fitRect(sw: number, sh: number, w: number, h: number, fit: 'contain' | 'cover' | 'stretch') {
  if (fit === 'stretch' || !sw || !sh) return { x: 0, y: 0, w, h };
  const s = fit === 'cover' ? Math.max(w / sw, h / sh) : Math.min(w / sw, h / sh);
  return { x: (w - sw * s) / 2, y: (h - sh * s) / 2, w: sw * s, h: sh * s };
}

function wrapLines(g: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/);
    let line = '';
    for (const wd of words) {
      const t = line ? `${line} ${wd}` : wd;
      if (line && g.measureText(t).width > maxW) {
        out.push(line);
        line = wd;
      } else line = t;
    }
    out.push(line);
  }
  return out;
}

function textBlock(g: CanvasRenderingContext2D, lines: string[], x: number, y: number, w: number, h: number, size: number, color: string, align: 'left' | 'center' | 'right', outline: boolean): void {
  const lh = size * 1.18;
  const top = y + (h - lh * lines.length) / 2 + size * 0.88;
  g.textAlign = align;
  const tx = align === 'left' ? x : align === 'right' ? x + w : x + w / 2;
  lines.forEach((ln, i) => {
    const ty = top + i * lh;
    if (outline) {
      g.lineJoin = 'round';
      g.lineWidth = Math.max(2, size / 9);
      g.strokeStyle = 'rgba(0,0,0,0.85)';
      g.strokeText(ln, tx, ty);
    }
    g.fillStyle = color;
    g.fillText(ln, tx, ty);
  });
  g.textAlign = 'left';
}

const fmtPrice = (p: number) => (Number.isFinite(p) ? p.toLocaleString(undefined, { maximumFractionDigits: p >= 1000 ? 2 : p >= 1 ? 4 : 8 }) : '—');

function drawLayer(g: CanvasRenderingContext2D, l: Layer, W: number, H: number, k: number, src: RenderSources, sceneId: string): void {
  let x = l.x * W;
  const y = l.y * H;
  const w = l.w * W;
  const h = l.h * H;
  if (w < 1 || h < 1) return;
  // Lower third: slides in when its scene appears.
  if (l.kind === 'lowerThird' && l.p.animate) {
    const t = ease(Math.min(1, (src.now - src.shownAt(sceneId)) / 600));
    x -= (1 - t) * (x + w + 20);
  }
  const media = l.kind === 'camera' || l.kind === 'chart' || l.kind === 'image';
  g.save();
  g.globalAlpha *= l.opacity;
  if (l.shadow) {
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.55)';
    g.shadowBlur = 28 * k;
    g.shadowOffsetY = 8 * k;
    framePath(g, l, x, y, w, h, k);
    g.fillStyle = 'rgba(0,0,0,0.6)';
    g.fill();
    g.restore();
  }
  g.save();
  framePath(g, l, x, y, w, h, k);
  g.clip();
  if (media && (l.bright !== 100 || l.contrast !== 100 || l.sat !== 100)) g.filter = `brightness(${l.bright}%) contrast(${l.contrast}%) saturate(${l.sat}%)`;
  switch (l.kind) {
    case 'camera':
      drawCamera(g, l, x, y, w, h, k, src);
      break;
    case 'chart': {
      const c = src.canvas(l.p.source);
      if (c && c.width && c.height) {
        g.fillStyle = '#0b1018';
        g.fillRect(x, y, w, h);
        const f = fitRect(c.width, c.height, w, h, 'contain');
        g.drawImage(c, x + f.x, y + f.y, f.w, f.h);
      } else placeholder(g, x, y, w, h, k, l.p.source === 'dom' ? 'DOM ladder not shown' : 'No chart yet — start a feed');
      break;
    }
    case 'image': {
      const im = l.p.src ? src.image(l.p.src) : undefined;
      if (im) {
        const f = fitRect(im.naturalWidth, im.naturalHeight, w, h, l.p.fit);
        g.drawImage(im, x + f.x, y + f.y, f.w, f.h);
      } else placeholder(g, x, y, w, h, k, l.p.src ? 'Loading…' : 'Choose an image');
      break;
    }
    case 'text': {
      const p = l.p;
      if (p.bgOpacity > 0) {
        g.fillStyle = hexA(p.bg, p.bgOpacity);
        g.fillRect(x, y, w, h);
      }
      const size = p.size * k;
      g.font = `${p.italic ? 'italic ' : ''}${p.bold ? 700 : 400} ${size}px ${FONT}`;
      const pad = size * 0.3;
      textBlock(g, wrapLines(g, p.text, w - pad * 2), x + pad, y, w - pad * 2, h, size, p.color, p.align, p.outline);
      break;
    }
    case 'ticker': {
      const p = l.p;
      g.fillStyle = hexA(p.bg, p.bgOpacity);
      g.fillRect(x, y, w, h);
      const t = src.ticker();
      const size = p.size * k;
      g.font = `600 ${size}px ${FONT}`;
      let cx = x + size * 0.5;
      const cy = y + h / 2 + size * 0.35;
      const part = (s: string, color: string) => {
        g.fillStyle = color;
        g.fillText(s, cx, cy);
        cx += g.measureText(s).width + size * 0.5;
      };
      if (!t) part('No market data', '#8d96aa');
      else {
        if (p.showSymbol) part(t.symbol, p.color);
        if (p.showPrice) part(fmtPrice(t.price), p.color);
        if (p.showChange && Number.isFinite(t.change)) part(`${t.change >= 0 ? '▲ +' : '▼ '}${t.change.toFixed(2)}%`, t.change >= 0 ? '#4caf50' : '#ef5350');
      }
      break;
    }
    case 'lowerThird': {
      const p = l.p;
      g.fillStyle = hexA(p.bg, 0.86);
      g.fillRect(x, y, w, h);
      g.fillStyle = p.accent;
      g.fillRect(x, y, 10 * k, h);
      const size = p.size * k;
      const pad = 26 * k;
      g.fillStyle = '#ffffff';
      g.font = `700 ${size}px ${FONT}`;
      const sub = p.subtitle.trim();
      g.fillText(p.title, x + pad, y + (sub ? h * 0.48 : h / 2 + size * 0.35));
      if (sub) {
        g.fillStyle = '#cfd8e6';
        g.font = `400 ${size * 0.62}px ${FONT}`;
        g.fillText(sub, x + pad, y + h * 0.8);
      }
      break;
    }
    case 'countdown': {
      const p = l.p;
      if (p.bgOpacity > 0) {
        g.fillStyle = hexA(p.bg, p.bgOpacity);
        g.fillRect(x, y, w, h);
      }
      const size = p.size * k;
      const label = p.label.trim();
      g.font = `700 ${size}px ${FONT}`;
      const lines = label ? [label, timerText(p, src.timerStart(l.id), src.now)] : [timerText(p, src.timerStart(l.id), src.now)];
      if (label) {
        g.font = `600 ${size * 0.45}px ${FONT}`;
        textBlock(g, [label], x, y, w, h * 0.4, size * 0.45, p.color, 'center', true);
        g.font = `700 ${size}px ${FONT}`;
        textBlock(g, [lines[1]], x, y + h * 0.3, w, h * 0.7, size, p.color, 'center', true);
      } else textBlock(g, lines, x, y, w, h, size, p.color, 'center', true);
      break;
    }
    case 'shape': {
      const p = l.p;
      if (p.gradient) {
        const gr = g.createLinearGradient(x, y, x + w, y + h);
        gr.addColorStop(0, p.fill);
        gr.addColorStop(1, p.fill2);
        g.fillStyle = gr;
      } else g.fillStyle = p.fill;
      g.fillRect(x, y, w, h);
      break;
    }
  }
  g.restore();
  if (l.border > 0) {
    framePath(g, l, x, y, w, h, k);
    g.lineWidth = l.border * k;
    g.strokeStyle = l.borderColor;
    g.stroke();
  }
  g.restore();
}

function placeholder(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, k: number, text: string): void {
  g.fillStyle = '#111824';
  g.fillRect(x, y, w, h);
  g.fillStyle = '#8d96aa';
  g.font = `500 ${Math.max(12, Math.min(28 * k, h / 6))}px ${FONT}`;
  g.textAlign = 'center';
  g.fillText(text, x + w / 2, y + h / 2);
  g.textAlign = 'left';
}

function drawCamera(g: CanvasRenderingContext2D, l: LayerOf<'camera'>, x: number, y: number, w: number, h: number, k: number, src: RenderSources): void {
  const v = src.camera();
  if (!v) return placeholder(g, x, y, w, h, k, '🎥 Camera off — Webcam → turn on');
  const p = l.p;
  if (p.key) {
    // Green screen at up to 1280 px wide, then scaled into the layer.
    const sc = src.scratch(l.id);
    const cw = Math.max(2, Math.min(1280, Math.round(w)));
    const ch = Math.max(2, Math.round((cw * h) / w));
    if (sc.width !== cw || sc.height !== ch) {
      sc.width = cw;
      sc.height = ch;
    }
    const sg = sc.getContext('2d', { willReadFrequently: true })!;
    sg.setTransform(1, 0, 0, 1, 0, 0);
    sg.clearRect(0, 0, cw, ch);
    sg.translate(cw / 2, ch / 2);
    sg.scale(p.mirror ? -p.zoom : p.zoom, p.zoom);
    drawCover(sg, v, cw, ch, -cw / 2, -ch / 2);
    const img = sg.getImageData(0, 0, cw, ch);
    const n = parseInt(p.keyColor.slice(1), 16);
    chromaKey(img.data, [(n >> 16) & 255, (n >> 8) & 255, n & 255], p.keyTol);
    sg.putImageData(img, 0, 0);
    g.drawImage(sc, x, y, w, h);
    return;
  }
  g.translate(x + w / 2, y + h / 2);
  g.scale(p.mirror ? -p.zoom : p.zoom, p.zoom);
  drawCover(g, v, w, h, -w / 2, -h / 2);
}

/** Draws one scene (background + layers bottom → top) at output size W × H. */
export function drawScene(g: CanvasRenderingContext2D, scene: Scene, W: number, H: number, src: RenderSources, alpha = 1): void {
  if (alpha <= 0) return;
  const k = Math.min(W, H) / 1080;
  g.save();
  g.globalAlpha = alpha;
  g.fillStyle = scene.bg;
  g.fillRect(0, 0, W, H);
  for (const l of scene.layers) if (l.visible) drawLayer(g, l, W, H, k, src, scene.id);
  g.restore();
}

/** Draws the program: scene `to`, or a transition from `from` to `to` at progress t (0 → 1). */
export function drawProgram(g: CanvasRenderingContext2D, from: Scene | undefined, to: Scene, t: number, kind: TransitionKind, W: number, H: number, src: RenderSources): void {
  if (!from || t >= 1 || from === to) {
    drawScene(g, to, W, H, src);
    return;
  }
  const s = transitionStyle(kind, t);
  drawScene(g, from, W, H, src, s.aAlpha);
  if (s.bAlpha <= 0) return;
  g.save();
  if (s.bClip < 1) {
    g.beginPath();
    g.rect(0, 0, W * s.bClip, H);
    g.clip();
  }
  g.translate(W / 2 + s.bDx * W, H / 2 + s.bDy * H);
  g.scale(s.bScale, s.bScale);
  g.translate(-W / 2, -H / 2);
  drawScene(g, to, W, H, src, s.bAlpha);
  g.restore();
}
