/**
 * 3-D surface chart on a 2-D canvas (no WebGL): a z[y][x] grid drawn as shaded quads, back to front, with a rotatable
 * camera (drag to orbit), a zero plane for P&L surfaces, axis ticks and a colour bar. Used by the Option tab's PDF
 * strategy library (src/ui/optionsPdfMount.ts) for P&L vs price × time, P&L vs price × IV and the RBF V(S, t) surface.
 * (src/ui/domSurface.ts is the separate WebGL order-book surface.) Pure drawing; DPR-aware via prep() of optionsCharts.
 */
import { prep } from './optionsCharts';

export interface SurfaceOpts {
  xs: number[];
  ys: number[];
  /** z[iy][ix]. */
  z: number[][];
  /** Camera yaw / pitch in radians. */
  yaw: number;
  pitch: number;
  xLabel: string;
  yLabel: string;
  zLabel: string;
  fmtX?: (v: number) => string;
  fmtY?: (v: number) => string;
  fmtZ?: (v: number) => string;
  /** Green above / red below zero, with a translucent zero plane (P&L). Otherwise a blue → yellow ramp. */
  pnl?: boolean;
  /** A highlighted x (e.g. spot) drawn as a line across the surface. */
  markX?: number;
}

const css = (name: string, fb: string) => (typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb : fb);

function ramp(t: number): string {
  const c = [
    [30, 60, 140],
    [38, 166, 154],
    [242, 183, 5],
  ];
  const u = Math.max(0, Math.min(1, t)) * 2;
  const i = Math.min(1, Math.floor(u));
  const f = u - i;
  const m = c[i].map((v, k) => Math.round(v + (c[i + 1][k] - v) * f));
  return `rgb(${m[0]},${m[1]},${m[2]})`;
}

const pnlFill = (z: number, amax: number) => {
  const t = Math.min(1, Math.abs(z) / amax);
  return z >= 0 ? `rgba(38,166,154,${(0.25 + 0.65 * t).toFixed(3)})` : `rgba(239,83,80,${(0.25 + 0.65 * t).toFixed(3)})`;
};

export function surfaceChart(cv: HTMLCanvasElement, o: SurfaceOpts): void {
  const p = prep(cv);
  if (!p || o.xs.length < 2 || o.ys.length < 2) return;
  const { ctx, w, h } = p;
  const text = css('--text', '#ddd');
  const muted = css('--muted', '#999');
  const nx = o.xs.length;
  const ny = o.ys.length;
  let zlo = Infinity;
  let zhi = -Infinity;
  for (const row of o.z)
    for (const v of row)
      if (Number.isFinite(v)) {
        zlo = Math.min(zlo, v);
        zhi = Math.max(zhi, v);
      }
  if (!Number.isFinite(zlo)) return;
  if (o.pnl) {
    zlo = Math.min(zlo, 0);
    zhi = Math.max(zhi, 0);
  }
  if (zhi - zlo < 1e-12) zhi = zlo + 1;
  const x0 = o.xs[0];
  const x1 = o.xs[nx - 1];
  const y0 = o.ys[0];
  const y1 = o.ys[ny - 1];
  const nX = (x: number) => ((x - x0) / (x1 - x0 || 1)) * 2 - 1;
  const nY = (y: number) => ((y - y0) / (y1 - y0 || 1)) * 2 - 1;
  const nZ = (z: number) => ((z - zlo) / (zhi - zlo)) * 1.3 - 0.65;
  const cy = Math.cos(o.yaw);
  const sy = Math.sin(o.yaw);
  const cp = Math.cos(o.pitch);
  const sp = Math.sin(o.pitch);
  const scale = Math.min(w * 0.34, h * 0.4);
  const ox = w / 2 - 18;
  const oy = h / 2 + 4;
  // World: X right, Y depth, Z up → screen x, y and depth (larger = farther from the viewer).
  const proj = (X: number, Y: number, Z: number): [number, number, number] => {
    const rx = X * cy - Y * sy;
    const ry = X * sy + Y * cy;
    return [ox + rx * scale, oy - (Z * cp - ry * sp) * scale, ry * cp + Z * sp];
  };
  const P = o.ys.map((y, j) => o.xs.map((x, i) => proj(nX(x), nY(y), nZ(o.z[j][i]))));
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(255,255,255,.08)';
  for (let k = 0; k <= 4; k++) {
    const t = -1 + k / 2;
    const a = proj(t, -1, -0.65);
    const b = proj(t, 1, -0.65);
    const c = proj(-1, t, -0.65);
    const d = proj(1, t, -0.65);
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.moveTo(c[0], c[1]);
    ctx.lineTo(d[0], d[1]);
    ctx.stroke();
  }
  if (o.pnl && zlo < 0 && zhi > 0) {
    const z0 = nZ(0);
    const c = [proj(-1, -1, z0), proj(1, -1, z0), proj(1, 1, z0), proj(-1, 1, z0)];
    ctx.fillStyle = 'rgba(255,255,255,.05)';
    ctx.strokeStyle = 'rgba(255,255,255,.22)';
    ctx.beginPath();
    c.forEach((q, k) => (k ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])));
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  const quads: Array<{ d: number; pts: Array<[number, number, number]>; z: number }> = [];
  for (let j = 0; j < ny - 1; j++)
    for (let i = 0; i < nx - 1; i++) {
      const pts = [P[j][i], P[j][i + 1], P[j + 1][i + 1], P[j + 1][i]];
      quads.push({ d: pts.reduce((a, q) => a + q[2], 0) / 4, pts, z: (o.z[j][i] + o.z[j][i + 1] + o.z[j + 1][i + 1] + o.z[j + 1][i]) / 4 });
    }
  quads.sort((a, b) => b.d - a.d);
  const amax = Math.max(Math.abs(zlo), Math.abs(zhi)) || 1;
  ctx.strokeStyle = 'rgba(0,0,0,.35)';
  for (const q of quads) {
    ctx.fillStyle = o.pnl ? pnlFill(q.z, amax) : ramp((q.z - zlo) / (zhi - zlo));
    ctx.beginPath();
    q.pts.forEach((pt, k) => (k ? ctx.lineTo(pt[0], pt[1]) : ctx.moveTo(pt[0], pt[1])));
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  if (o.markX !== undefined && o.markX >= Math.min(x0, x1) && o.markX <= Math.max(x0, x1)) {
    const fx = ((o.markX - x0) / (x1 - x0)) * (nx - 1);
    const i = Math.min(nx - 2, Math.floor(fx));
    const f = fx - i;
    ctx.strokeStyle = '#f2b705';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let j = 0; j < ny; j++) {
      const q = proj(nX(o.markX), nY(o.ys[j]), nZ(o.z[j][i] * (1 - f) + o.z[j][i + 1] * f));
      if (j) ctx.lineTo(q[0], q[1]);
      else ctx.moveTo(q[0], q[1]);
    }
    ctx.stroke();
  }
  ctx.font = '10px system-ui, sans-serif';
  ctx.fillStyle = muted;
  const fx = o.fmtX ?? ((v: number) => v.toFixed(0));
  const fy = o.fmtY ?? ((v: number) => v.toFixed(0));
  const fz = o.fmtZ ?? ((v: number) => v.toFixed(0));
  const yEdge = proj(0, -1, -0.65)[2] < proj(0, 1, -0.65)[2] ? -1 : 1;
  const xEdge = proj(-1, 0, -0.65)[2] < proj(1, 0, -0.65)[2] ? -1 : 1;
  ctx.textAlign = 'center';
  for (let k = 0; k <= 4; k++) {
    const t = -1 + k / 2;
    const a = proj(t, yEdge * 1.12, -0.65);
    ctx.fillText(fx(x0 + ((t + 1) / 2) * (x1 - x0)), a[0], a[1] + 10);
    const b = proj(xEdge * 1.14, t, -0.65);
    ctx.fillText(fy(y0 + ((t + 1) / 2) * (y1 - y0)), b[0], b[1] + 10);
  }
  const xl = proj(0, yEdge * 1.38, -0.65);
  const yl = proj(xEdge * 1.42, 0, -0.65);
  ctx.fillStyle = text;
  ctx.fillText(o.xLabel, xl[0], xl[1] + 14);
  ctx.fillText(o.yLabel, yl[0], yl[1] + 14);
  const bx = w - 26;
  const by = 16;
  const bh = Math.max(20, h - 46);
  for (let k = 0; k < bh; k++) {
    const t = 1 - k / bh;
    const z = zlo + t * (zhi - zlo);
    ctx.fillStyle = o.pnl ? pnlFill(z, amax) : ramp(t);
    ctx.fillRect(bx, by + k, 10, 1);
  }
  ctx.fillStyle = muted;
  ctx.textAlign = 'right';
  ctx.fillText(fz(zhi), bx - 3, by + 8);
  ctx.fillText(fz(zlo), bx - 3, by + bh);
  if (o.pnl && zlo < 0 && zhi > 0) ctx.fillText('0', bx - 3, by + bh * (zhi / (zhi - zlo)) + 3);
  ctx.save();
  ctx.translate(w - 4, by + bh / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.fillStyle = text;
  ctx.fillText(o.zLabel, 0, 0);
  ctx.restore();
}

/** Drag to orbit on a canvas; calls redraw with the new camera. Returns a detach function. */
export function orbit(cv: HTMLCanvasElement, cam: { yaw: number; pitch: number }, redraw: () => void): () => void {
  let drag: { x: number; y: number; yaw: number; pitch: number } | undefined;
  const down = (e: PointerEvent) => {
    drag = { x: e.clientX, y: e.clientY, yaw: cam.yaw, pitch: cam.pitch };
    cv.setPointerCapture?.(e.pointerId);
  };
  const move = (e: PointerEvent) => {
    if (!drag) return;
    cam.yaw = drag.yaw + (e.clientX - drag.x) * 0.01;
    cam.pitch = Math.max(0.05, Math.min(1.45, drag.pitch + (e.clientY - drag.y) * 0.01));
    redraw();
  };
  const up = () => (drag = undefined);
  cv.addEventListener('pointerdown', down);
  cv.addEventListener('pointermove', move);
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
  cv.style.touchAction = 'none';
  cv.style.cursor = 'grab';
  return () => {
    cv.removeEventListener('pointerdown', down);
    cv.removeEventListener('pointermove', move);
    cv.removeEventListener('pointerup', up);
    cv.removeEventListener('pointercancel', up);
  };
}
