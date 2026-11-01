import type { LiquidityHeatmap } from '../core/heatmap';
import type { PriceGrid } from '../core/types';

/*
 * DOM Surface: recent order-book history as a 3D surface (Quantower-style depth history).
 *
 *   world X = time   (-X_EXT oldest … +X_EXT newest)
 *   world Z = price  (+Z_EXT lowest row … -Z_EXT highest row, i.e. higher prices recede)
 *   world Y = height (resting size, sqrt-compressed exactly like LiquidityHeatmap.intensity())
 *
 * WebGL1 with hand-written shaders and matrix maths (no dependencies); falls back to a
 * Canvas-2D ridge-line rendering through the same camera when WebGL is unavailable.
 * All geometry/maths that does not need a GPU is exported as pure functions for unit tests.
 */

// ───────────────────────────── 4×4 matrix helpers (column-major, like WebGL) ─────────────────────────────

export type Mat4 = Float32Array;
export type Vec3 = [number, number, number];

export function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

/** out = a × b (apply b first, then a). Column-major: m[col * 4 + row]. */
export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = s;
    }
  }
  return out;
}

/** OpenGL-style perspective projection (right-handed eye space, camera looks down −Z, NDC z ∈ [−1, 1]). */
export function mat4Perspective(fovyRad: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovyRad / 2);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

/** View matrix placing the camera at `eye`, looking at `center`. */
export function mat4LookAt(eye: Vec3, center: Vec3, up: Vec3): Mat4 {
  const z = normalize3([eye[0] - center[0], eye[1] - center[1], eye[2] - center[2]]);
  const x = normalize3(cross3(up, z));
  const y = cross3(z, x);
  const m = new Float32Array(16);
  m[0] = x[0];
  m[4] = x[1];
  m[8] = x[2];
  m[1] = y[0];
  m[5] = y[1];
  m[9] = y[2];
  m[2] = z[0];
  m[6] = z[1];
  m[10] = z[2];
  m[12] = -dot3(x, eye);
  m[13] = -dot3(y, eye);
  m[14] = -dot3(z, eye);
  m[15] = 1;
  return m;
}

/** m × [x, y, z, 1] → homogeneous [x, y, z, w]. */
export function mat4TransformPoint(m: Mat4, p: Vec3): [number, number, number, number] {
  const [x, y, z] = p;
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    m[3] * x + m[7] * y + m[11] * z + m[15],
  ];
}

/** Camera position on a sphere around `target`. yaw 0 = looking from +Z toward −Z; pitch > 0 = above. */
export function orbitEye(yaw: number, pitch: number, distance: number, target: Vec3): Vec3 {
  const cp = Math.cos(pitch);
  return [
    target[0] + distance * cp * Math.sin(yaw),
    target[1] + distance * Math.sin(pitch),
    target[2] + distance * cp * Math.cos(yaw),
  ];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function normalize3(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

// ───────────────────────────── surface grid (pure) ─────────────────────────────

/** Side flag of a surface cell. */
export const SIDE_NONE = 0;
export const SIDE_BID = -1;
export const SIDE_ASK = 1;

export interface SurfaceGrid {
  /** Price rows = 2 × rowsEachSide + 1. Row r ↔ grid row (centerRow − rowsEachSide + r); r = 0 is the lowest price. */
  rows: number;
  /** Time columns; c = cols − 1 is the newest heatmap column. */
  cols: number;
  rowsEachSide: number;
  /** PriceGrid row of the current mid (last known mid), at r = rowsEachSide. */
  centerRow: number;
  /** Heights 0..1 (= heatmap.intensity(size)), index r * cols + c. Missing rows/columns are 0. */
  heights: Float32Array;
  /** SIDE_BID / SIDE_ASK / SIDE_NONE (empty cell), index r * cols + c. */
  sides: Int8Array;
  /** Per column: fractional surface row r of that column's mid price, NaN if unknown or off the surface. */
  midTrace: Float32Array;
  /** First column that holds history (> 0 when history is shorter than `cols`; older columns are empty padding). */
  filledFrom: number;
  /** Number of heatmap columns the surface was sampled from. */
  sourceColumns: number;
}

export interface BuildSurfaceOptions {
  /** Only consider the most recent N heatmap columns (default: all stored history). */
  history?: number;
  /** Reuse the arrays of a previous result when the shape matches (avoids per-frame allocation). */
  reuse?: SurfaceGrid;
}

type HeatmapLike = Pick<LiquidityHeatmap, 'columns' | 'intensity'>;
type ColumnLike = HeatmapLike['columns'][number];

function columnMid(col: ColumnLike): number | undefined {
  const { bestBid: bb, bestAsk: ba } = col;
  if (bb !== undefined && ba !== undefined) return (bb + ba) / 2;
  return bb ?? ba;
}

/**
 * Sample the heatmap history into a rows × cols height field centred on the current mid.
 *
 * Columns: if history (H) ≥ cols, output column c takes the newest source column of its bucket
 * [c·H/cols, (c+1)·H/cols) — resting liquidity is a state, so the latest snapshot represents the bucket.
 * If H < cols the history is right-aligned (newest at the right edge) and older columns are left empty.
 *
 * Sides: a non-empty cell is an ask if row ≥ row(bestAsk), a bid if row ≤ row(bestBid); cells strictly
 * inside the spread (or with a missing best price) are classified against that column's mid
 * (or the current mid if the column has none): above → ask, at/below → bid.
 */
export function buildSurfaceGrid(
  heatmap: HeatmapLike,
  grid: PriceGrid,
  rowsEachSide: number,
  cols: number,
  opts: BuildSurfaceOptions = {},
): SurfaceGrid {
  rowsEachSide = Math.max(0, Math.floor(rowsEachSide));
  cols = Math.max(1, Math.floor(cols));
  const rows = 2 * rowsEachSide + 1;
  const all = heatmap.columns;
  const take = opts.history !== undefined ? Math.max(0, Math.min(all.length, Math.floor(opts.history))) : all.length;
  const start = all.length - take;
  const H = take;

  // Current mid → centre row.
  let centerRow = 0;
  let found = false;
  for (let i = all.length - 1; i >= start && !found; i--) {
    const m = columnMid(all[i]);
    if (m !== undefined) {
      centerRow = grid.row(m);
      found = true;
    }
  }
  if (!found) {
    for (let i = all.length - 1; i >= start && !found; i--) {
      const liq = all[i].liquidity;
      if (liq.size) {
        let s = 0;
        for (const r of liq.keys()) s += r;
        centerRow = Math.round(s / liq.size);
        found = true;
      }
    }
  }
  const baseRow = centerRow - rowsEachSide;

  const r0 = opts.reuse;
  const reuse = r0 && r0.rows === rows && r0.cols === cols;
  const heights = reuse ? r0.heights : new Float32Array(rows * cols);
  const sides = reuse ? r0.sides : new Int8Array(rows * cols);
  const midTrace = reuse ? r0.midTrace : new Float32Array(cols);
  if (reuse) {
    heights.fill(0);
    sides.fill(0);
  }
  midTrace.fill(NaN);

  const filledFrom = H >= cols ? 0 : cols - H;
  for (let c = filledFrom; c < cols; c++) {
    const src = H >= cols ? start + Math.floor(((c + 1) * H) / cols) - 1 : start + (c - filledFrom);
    const col = all[src];
    const mid = columnMid(col);
    const midRowF = mid !== undefined ? mid / grid.rowSize : centerRow;
    if (mid !== undefined) {
      const rf = midRowF - baseRow;
      if (rf >= 0 && rf <= rows - 1) midTrace[c] = rf;
    }
    const bbRow = col.bestBid !== undefined ? grid.row(col.bestBid) : undefined;
    const baRow = col.bestAsk !== undefined ? grid.row(col.bestAsk) : undefined;
    for (const [row, size] of col.liquidity) {
      const r = row - baseRow;
      if (r < 0 || r >= rows || !(size > 0)) continue;
      const i = r * cols + c;
      heights[i] = heatmap.intensity(size);
      let side: number;
      if (baRow !== undefined && row >= baRow) side = SIDE_ASK;
      else if (bbRow !== undefined && row <= bbRow) side = SIDE_BID;
      else side = row > midRowF ? SIDE_ASK : SIDE_BID;
      sides[i] = side;
    }
  }

  return { rows, cols, rowsEachSide, centerRow, heights, sides, midTrace, filledFrom, sourceColumns: H };
}

// ───────────────────────────── colours (chart.ts visual language) ─────────────────────────────

const RGB = (r: number, g: number, b: number): Vec3 => [r / 255, g / 255, b / 255];
/** Floor colour: chart.ts background lifted slightly so the empty surface stays readable. */
const FLOOR = RGB(18, 25, 38);
const BG = RGB(11, 16, 24); // chart.ts C.bg
const GRID_LINE: [number, number, number, number] = [0x2a / 255, 0x34 / 255, 0x46 / 255, 1];
const MID_LINE: [number, number, number, number] = [1, 0xd5 / 255, 0x4f / 255, 1]; // chart.ts C.poc
const CENTER_LINE: [number, number, number, number] = [0x79 / 255, 0x86 / 255, 0xcb / 255, 0.7];
/** Bids: the blue/cyan half of chart.ts heat() ramp. */
const BID_STOPS: Vec3[] = [FLOOR, RGB(13, 71, 161), RGB(0, 188, 212), RGB(205, 250, 255)];
/** Asks: red-ish counterpart (chart.ts C.down / C.sell). */
const ASK_STOPS: Vec3[] = [FLOOR, RGB(110, 22, 38), RGB(239, 83, 80), RGB(255, 200, 190)];

/** Colour (0..1 floats) of a surface cell from its side and height t ∈ [0, 1]. */
export function surfaceColor(side: number, t: number): Vec3 {
  if (side === SIDE_NONE || !(t > 0)) return [FLOOR[0], FLOOR[1], FLOOR[2]];
  const stops = side === SIDE_ASK ? ASK_STOPS : BID_STOPS;
  const x = Math.max(0, Math.min(0.9999, t)) * (stops.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  const a = stops[i];
  const b = stops[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

// ───────────────────────────── world layout / camera ─────────────────────────────

const X_EXT = 1.2;
const Z_EXT = 0.85;
const HEIGHT = 0.7;
const TARGET: Vec3 = [0, 0.18, 0];
const DEFAULT_CAM = { yaw: 0.55, pitch: 0.6, distance: 3.6 };
const PITCH_MIN = 0.05;
const PITCH_MAX = 1.5;
const DIST_MIN = 1.2;
const DIST_MAX = 12;
const FOVY = (40 * Math.PI) / 180;

/** World X of surface column c. */
export function surfaceX(c: number, cols: number): number {
  return cols <= 1 ? X_EXT : -X_EXT + (2 * X_EXT * c) / (cols - 1);
}
/** World Z of (fractional) surface row r (r = 0 lowest price → nearest at default yaw 0). */
export function surfaceZ(r: number, rows: number): number {
  return rows <= 1 ? 0 : Z_EXT - (2 * Z_EXT * r) / (rows - 1);
}

/** Camera view-projection for an orbit camera. */
export function orbitViewProjection(yaw: number, pitch: number, distance: number, aspect: number): Mat4 {
  const eye = orbitEye(yaw, pitch, distance, TARGET);
  const proj = mat4Perspective(FOVY, aspect > 0 ? aspect : 1, 0.05, 100);
  return mat4Multiply(proj, mat4LookAt(eye, TARGET, [0, 1, 0]));
}

// ───────────────────────────── shaders ─────────────────────────────

const SURF_VS = `
attribute vec2 aGrid;
attribute vec4 aDyn;
uniform mat4 uMvp;
uniform float uHeight;
varying vec3 vColor;
void main() {
  gl_Position = uMvp * vec4(aGrid.x, aDyn.x * uHeight, aGrid.y, 1.0);
  vColor = aDyn.yzw;
}`;
const SURF_FS = `
precision mediump float;
varying vec3 vColor;
void main() { gl_FragColor = vec4(vColor, 1.0); }`;
const LINE_VS = `
attribute vec3 aPos;
uniform mat4 uMvp;
void main() { gl_Position = uMvp * vec4(aPos, 1.0); }`;
const LINE_FS = `
precision mediump float;
uniform vec4 uColor;
void main() { gl_FragColor = uColor; }`;

interface GlRes {
  surf: WebGLProgram;
  surfMvp: WebGLUniformLocation;
  surfHeight: WebGLUniformLocation;
  aGrid: number;
  aDyn: number;
  line: WebGLProgram;
  lineMvp: WebGLUniformLocation;
  lineColor: WebGLUniformLocation;
  aPos: number;
  gridBuf: WebGLBuffer;
  dynBuf: WebGLBuffer;
  idxBuf: WebGLBuffer;
  lineBuf: WebGLBuffer;
  uint32: boolean;
  /** Topology the buffers were allocated for (rebuilt when rows/cols change). */
  rows: number;
  cols: number;
  indexCount: number;
  indexType: number;
}

/** Light direction for CPU-side Lambert shading (baked into vertex colours). */
const LIGHT = normalize3([-0.45, 0.8, 0.4]);

// ───────────────────────────── view ─────────────────────────────

export interface DomSurfaceRenderOptions {
  /** Price rows above and below the current mid (default 60). */
  rowsEachSide?: number;
  /** Time columns on the surface (default 240). */
  columns?: number;
  /** Only show the most recent N heatmap columns (default: the whole stored history). */
  history?: number;
}

/** 3D order-book history surface. Call render() whenever the heatmap changes (e.g. from the UI frame loop). */
export class DomSurfaceView {
  readonly mode: 'webgl' | 'canvas2d' | 'none';
  private gl: WebGLRenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private res: GlRes | null = null;
  private surface: SurfaceGrid | null = null;
  private dyn = new Float32Array(0);
  private lines = new Float32Array(0);
  private yaw = DEFAULT_CAM.yaw;
  private pitch = DEFAULT_CAM.pitch;
  private distance = DEFAULT_CAM.distance;
  private raf = 0;
  private drag: { id: number; x: number; y: number } | null = null;
  private disposed = false;
  private readonly listeners: Array<[EventTarget, string, EventListener, AddEventListenerOptions?]> = [];

  constructor(private readonly canvas: HTMLCanvasElement) {
    let gl: WebGLRenderingContext | null = null;
    try {
      gl = canvas.getContext('webgl', { antialias: true, alpha: false, depth: true, premultipliedAlpha: false }) as WebGLRenderingContext | null;
    } catch {
      gl = null;
    }
    if (gl) {
      this.gl = gl;
      try {
        this.res = this.initGl(gl);
        this.mode = 'webgl';
      } catch (e) {
        console.warn('DomSurfaceView: WebGL init failed', e);
        this.gl = null;
        this.mode = 'none';
      }
    } else {
      this.ctx2d = canvas.getContext('2d', { alpha: false });
      this.mode = this.ctx2d ? 'canvas2d' : 'none';
    }

    this.on(canvas, 'pointerdown', (e) => {
      const p = e as PointerEvent;
      if (p.button !== 0) return;
      this.drag = { id: p.pointerId, x: p.clientX, y: p.clientY };
      canvas.setPointerCapture?.(p.pointerId);
    });
    this.on(canvas, 'pointermove', (e) => {
      const p = e as PointerEvent;
      if (!this.drag || p.pointerId !== this.drag.id) return;
      const dx = p.clientX - this.drag.x;
      const dy = p.clientY - this.drag.y;
      this.drag.x = p.clientX;
      this.drag.y = p.clientY;
      this.yaw = wrapAngle(this.yaw - dx * 0.008);
      this.pitch = clamp(this.pitch + dy * 0.008, PITCH_MIN, PITCH_MAX);
      this.scheduleDraw();
    });
    const endDrag = (e: Event): void => {
      const p = e as PointerEvent;
      if (this.drag && p.pointerId === this.drag.id) {
        canvas.releasePointerCapture?.(p.pointerId);
        this.drag = null;
      }
    };
    this.on(canvas, 'pointerup', endDrag);
    this.on(canvas, 'pointercancel', endDrag);
    this.on(
      canvas,
      'wheel',
      (e) => {
        const w = e as WheelEvent;
        w.preventDefault();
        const unit = w.deltaMode === 1 ? 16 : w.deltaMode === 2 ? 400 : 1;
        this.distance = clamp(this.distance * Math.exp(w.deltaY * unit * 0.0015), DIST_MIN, DIST_MAX);
        this.scheduleDraw();
      },
      { passive: false },
    );
    this.on(canvas, 'dblclick', () => this.resetView());
    this.on(canvas, 'webglcontextlost', (e) => {
      e.preventDefault();
      this.res = null;
    });
    this.on(canvas, 'webglcontextrestored', () => {
      if (!this.gl || this.disposed) return;
      try {
        this.res = this.initGl(this.gl);
        this.scheduleDraw();
      } catch (err) {
        console.warn('DomSurfaceView: WebGL restore failed', err);
      }
    });
  }

  /** Rebuild the surface from the heatmap and draw it. Cheap enough to call every UI frame. */
  render(heatmap: LiquidityHeatmap, grid: PriceGrid, opts: DomSurfaceRenderOptions = {}): void {
    if (this.disposed) return;
    const rowsEachSide = Math.max(1, Math.floor(opts.rowsEachSide ?? 60));
    let columns = Math.max(2, Math.floor(opts.columns ?? 240));
    const rows = 2 * rowsEachSide + 1;
    // Without 32-bit indices a WebGL1 mesh is limited to 65 536 vertices.
    if (this.res && !this.res.uint32 && rows * columns > 65536) columns = Math.max(2, Math.floor(65536 / rows));
    this.surface = buildSurfaceGrid(heatmap, grid, rowsEachSide, columns, {
      history: opts.history,
      reuse: this.surface ?? undefined,
    });
    this.draw();
  }

  /** Back to the default camera (also bound to double-click). */
  resetView(): void {
    this.yaw = DEFAULT_CAM.yaw;
    this.pitch = DEFAULT_CAM.pitch;
    this.distance = DEFAULT_CAM.distance;
    this.scheduleDraw();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    for (const [t, type, fn, o] of this.listeners) t.removeEventListener(type, fn, o);
    this.listeners.length = 0;
    const gl = this.gl;
    const r = this.res;
    if (gl && r && !gl.isContextLost()) {
      gl.deleteBuffer(r.gridBuf);
      gl.deleteBuffer(r.dynBuf);
      gl.deleteBuffer(r.idxBuf);
      gl.deleteBuffer(r.lineBuf);
      gl.deleteProgram(r.surf);
      gl.deleteProgram(r.line);
    }
    this.res = null;
    this.surface = null;
  }

  // ───────── internals ─────────

  private on(t: EventTarget, type: string, fn: EventListener, o?: AddEventListenerOptions): void {
    t.addEventListener(type, fn, o);
    this.listeners.push([t, type, fn, o]);
  }

  private scheduleDraw(): void {
    if (this.raf || this.disposed) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  /** Match the backing store to CSS size × devicePixelRatio. Returns CSS size, or null when hidden. */
  private fitCanvas(): { W: number; H: number; dpr: number } | null {
    const dpr = window.devicePixelRatio || 1;
    const W = this.canvas.clientWidth;
    const H = this.canvas.clientHeight;
    if (W <= 0 || H <= 0) return null;
    const bw = Math.round(W * dpr);
    const bh = Math.round(H * dpr);
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
    return { W, H, dpr };
  }

  private draw(): void {
    if (this.disposed) return;
    const size = this.fitCanvas();
    if (!size) return;
    if (this.gl) this.drawGl(this.gl, size.W / size.H);
    else if (this.ctx2d) this.draw2d(this.ctx2d, size.W, size.H, size.dpr);
  }

  private initGl(gl: WebGLRenderingContext): GlRes {
    const surf = linkProgram(gl, SURF_VS, SURF_FS);
    const line = linkProgram(gl, LINE_VS, LINE_FS);
    const buf = (): WebGLBuffer => {
      const b = gl.createBuffer();
      if (!b) throw new Error('createBuffer failed');
      return b;
    };
    const uni = (p: WebGLProgram, n: string): WebGLUniformLocation => {
      const u = gl.getUniformLocation(p, n);
      if (!u) throw new Error(`missing uniform ${n}`);
      return u;
    };
    return {
      surf,
      surfMvp: uni(surf, 'uMvp'),
      surfHeight: uni(surf, 'uHeight'),
      aGrid: gl.getAttribLocation(surf, 'aGrid'),
      aDyn: gl.getAttribLocation(surf, 'aDyn'),
      line,
      lineMvp: uni(line, 'uMvp'),
      lineColor: uni(line, 'uColor'),
      aPos: gl.getAttribLocation(line, 'aPos'),
      gridBuf: buf(),
      dynBuf: buf(),
      idxBuf: buf(),
      lineBuf: buf(),
      uint32: !!gl.getExtension('OES_element_index_uint'),
      rows: 0,
      cols: 0,
      indexCount: 0,
      indexType: gl.UNSIGNED_SHORT,
    };
  }

  /** (Re)allocate static grid/index buffers and the dynamic buffers when the surface shape changes. */
  private ensureTopology(gl: WebGLRenderingContext, r: GlRes, rows: number, cols: number): void {
    if (r.rows === rows && r.cols === cols) return;
    const n = rows * cols;
    const xz = new Float32Array(n * 2);
    for (let i = 0; i < rows; i++) {
      const z = surfaceZ(i, rows);
      for (let c = 0; c < cols; c++) {
        const k = (i * cols + c) * 2;
        xz[k] = surfaceX(c, cols);
        xz[k + 1] = z;
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, r.gridBuf);
    gl.bufferData(gl.ARRAY_BUFFER, xz, gl.STATIC_DRAW);

    const big = n > 65536;
    const idx = big ? new Uint32Array((rows - 1) * (cols - 1) * 6) : new Uint16Array((rows - 1) * (cols - 1) * 6);
    let k = 0;
    for (let i = 0; i < rows - 1; i++) {
      for (let c = 0; c < cols - 1; c++) {
        const a = i * cols + c;
        const b = a + 1;
        const d = a + cols;
        const e = d + 1;
        idx[k++] = a;
        idx[k++] = d;
        idx[k++] = b;
        idx[k++] = b;
        idx[k++] = d;
        idx[k++] = e;
      }
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, r.idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    r.indexCount = idx.length;
    r.indexType = big ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;

    this.dyn = new Float32Array(n * 4);
    gl.bindBuffer(gl.ARRAY_BUFFER, r.dynBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.dyn.byteLength, gl.DYNAMIC_DRAW);

    this.lines = new Float32Array(frameVertexCount() * 3 + 2 * 3 + cols * 3);
    gl.bindBuffer(gl.ARRAY_BUFFER, r.lineBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.lines.byteLength, gl.DYNAMIC_DRAW);

    r.rows = rows;
    r.cols = cols;
  }

  private drawGl(gl: WebGLRenderingContext, aspect: number): void {
    const r = this.res;
    const s = this.surface;
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(BG[0], BG[1], BG[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!r || !s || gl.isContextLost() || s.rows < 2 || s.cols < 2) return;
    this.ensureTopology(gl, r, s.rows, s.cols);

    fillDynamic(s, this.dyn);
    gl.bindBuffer(gl.ARRAY_BUFFER, r.dynBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.dyn);
    const lineInfo = fillLines(s, this.lines);
    gl.bindBuffer(gl.ARRAY_BUFFER, r.lineBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.lines);

    const mvp = orbitViewProjection(this.yaw, this.pitch, this.distance, aspect);

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);

    // Surface (pushed slightly back so lines on it win the depth test).
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1, 1);
    gl.useProgram(r.surf);
    gl.uniformMatrix4fv(r.surfMvp, false, mvp);
    gl.uniform1f(r.surfHeight, HEIGHT);
    gl.bindBuffer(gl.ARRAY_BUFFER, r.gridBuf);
    gl.enableVertexAttribArray(r.aGrid);
    gl.vertexAttribPointer(r.aGrid, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, r.dynBuf);
    gl.enableVertexAttribArray(r.aDyn);
    gl.vertexAttribPointer(r.aDyn, 4, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, r.idxBuf);
    gl.drawElements(gl.TRIANGLES, r.indexCount, r.indexType, 0);
    gl.disableVertexAttribArray(r.aGrid);
    gl.disableVertexAttribArray(r.aDyn);
    gl.disable(gl.POLYGON_OFFSET_FILL);

    // Lines: frame, current-mid reference line, mid-price trace.
    gl.useProgram(r.line);
    gl.uniformMatrix4fv(r.lineMvp, false, mvp);
    gl.bindBuffer(gl.ARRAY_BUFFER, r.lineBuf);
    gl.enableVertexAttribArray(r.aPos);
    gl.vertexAttribPointer(r.aPos, 3, gl.FLOAT, false, 0, 0);
    gl.uniform4fv(r.lineColor, GRID_LINE);
    gl.drawArrays(gl.LINES, 0, lineInfo.frameCount);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform4fv(r.lineColor, CENTER_LINE);
    gl.drawArrays(gl.LINES, lineInfo.frameCount, 2);
    gl.uniform4fv(r.lineColor, MID_LINE);
    for (const [first, count] of lineInfo.midRuns) gl.drawArrays(gl.LINE_STRIP, first, count);
    // Faint copy without depth so the trace stays traceable behind liquidity walls.
    gl.disable(gl.DEPTH_TEST);
    gl.uniform4fv(r.lineColor, [MID_LINE[0], MID_LINE[1], MID_LINE[2], 0.3]);
    for (const [first, count] of lineInfo.midRuns) gl.drawArrays(gl.LINE_STRIP, first, count);
    gl.disableVertexAttribArray(r.aPos);
    gl.disable(gl.BLEND);
  }

  /** Canvas-2D fallback: ridge lines through the same orbit camera, painted back to front. */
  private draw2d(g: CanvasRenderingContext2D, W: number, H: number, dpr: number): void {
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#0e0a09';
    g.fillRect(0, 0, W, H);
    const s = this.surface;
    if (!s || s.rows < 2 || s.cols < 2) return;
    const mvp = orbitViewProjection(this.yaw, this.pitch, this.distance, W / H);
    const proj = (x: number, y: number, z: number): [number, number] | null => {
      const p = mat4TransformPoint(mvp, [x, y, z]);
      if (p[3] <= 1e-4) return null;
      return [(p[0] / p[3] * 0.5 + 0.5) * W, (0.5 - (p[1] / p[3]) * 0.5) * H];
    };
    const eye = orbitEye(this.yaw, this.pitch, this.distance, TARGET);
    const alongTime = Math.abs(eye[2]) >= Math.abs(eye[0]); // ridges = price rows when viewed from the front/back
    const nRidgeSrc = alongTime ? s.rows : s.cols;
    const nSampleSrc = alongTime ? s.cols : s.rows;
    const ridgeStep = Math.max(1, Math.ceil(nRidgeSrc / 60));
    const sampleStep = Math.max(1, Math.ceil(nSampleSrc / 160));
    const ridges: number[] = [];
    for (let i = 0; i < nRidgeSrc; i += ridgeStep) ridges.push(i);
    // Far first: rows with larger r have smaller z; columns with smaller c have smaller x.
    const farFirstAscending = alongTime ? eye[2] > 0 : eye[0] > 0;
    if (!farFirstAscending) ridges.reverse();

    g.lineWidth = 1;
    g.lineJoin = 'round';
    for (const ridge of ridges) {
      const top: Array<[number, number] | null> = [];
      const base: Array<[number, number] | null> = [];
      const colors: string[] = [];
      for (let j = 0; j < nSampleSrc; j += sampleStep) {
        let bestT = 0;
        let bestSide = SIDE_NONE;
        for (let k = j; k < Math.min(nSampleSrc, j + sampleStep); k++) {
          const idx = alongTime ? ridge * s.cols + k : k * s.cols + ridge;
          if (s.heights[idx] > bestT) {
            bestT = s.heights[idx];
            bestSide = s.sides[idx];
          }
        }
        const x = alongTime ? surfaceX(j, s.cols) : surfaceX(ridge, s.cols);
        const z = alongTime ? surfaceZ(ridge, s.rows) : surfaceZ(j, s.rows);
        top.push(proj(x, bestT * HEIGHT, z));
        base.push(proj(x, 0, z));
        const [cr, cg, cb] = surfaceColor(bestSide, Math.round(bestT * 8) / 8);
        colors.push(`rgb(${(cr * 255) | 0},${(cg * 255) | 0},${(cb * 255) | 0})`);
      }
      if (top.some((p) => !p)) continue;
      const T = top as Array<[number, number]>;
      const B = base as Array<[number, number]>;
      g.beginPath();
      g.moveTo(T[0][0], T[0][1]);
      for (let i = 1; i < T.length; i++) g.lineTo(T[i][0], T[i][1]);
      for (let i = B.length - 1; i >= 0; i--) g.lineTo(B[i][0], B[i][1]);
      g.closePath();
      g.fillStyle = 'rgba(11,16,24,0.92)';
      g.fill();
      // Stroke segments grouped by (quantised) colour.
      const groups = new Map<string, number[]>();
      for (let i = 0; i < T.length - 1; i++) {
        const c = colors[i];
        let arr = groups.get(c);
        if (!arr) groups.set(c, (arr = []));
        arr.push(i);
      }
      for (const [c, segs] of groups) {
        g.strokeStyle = c;
        g.beginPath();
        for (const i of segs) {
          g.moveTo(T[i][0], T[i][1]);
          g.lineTo(T[i + 1][0], T[i + 1][1]);
        }
        g.stroke();
      }
    }

    // Mid-price trace on top.
    g.strokeStyle = '#ffd54f';
    g.lineWidth = 1.5;
    g.beginPath();
    let pen = false;
    for (let c = 0; c < s.cols; c++) {
      const m = s.midTrace[c];
      const p = Number.isNaN(m) ? null : proj(surfaceX(c, s.cols), 0.005, surfaceZ(m, s.rows));
      if (!p) {
        pen = false;
        continue;
      }
      if (pen) g.lineTo(p[0], p[1]);
      else g.moveTo(p[0], p[1]);
      pen = true;
    }
    g.stroke();
  }
}

// ───────────────────────────── buffer fillers (pure) ─────────────────────────────

/** Per-vertex [height, r, g, b] with baked Lambert shading; vertex order r * cols + c. */
export function fillDynamic(s: SurfaceGrid, out: Float32Array): void {
  const { rows, cols, heights, sides } = s;
  const dx = (2 * X_EXT) / Math.max(1, cols - 1);
  const dz = (2 * Z_EXT) / Math.max(1, rows - 1);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const h = heights[i];
      const hl = heights[r * cols + Math.max(0, c - 1)];
      const hr = heights[r * cols + Math.min(cols - 1, c + 1)];
      const hd = heights[Math.max(0, r - 1) * cols + c];
      const hu = heights[Math.min(rows - 1, r + 1) * cols + c];
      // Surface y = h·HEIGHT; x grows with c, z shrinks with r.
      const dydx = ((hr - hl) * HEIGHT) / (2 * dx);
      const dydz = -((hu - hd) * HEIGHT) / (2 * dz);
      const n = normalize3([-dydx, 1, -dydz]);
      const shade = 0.45 + 0.55 * Math.max(0, dot3(n, LIGHT));
      const col = surfaceColor(sides[i], h);
      const o = i * 4;
      out[o] = h;
      out[o + 1] = col[0] * shade;
      out[o + 2] = col[1] * shade;
      out[o + 3] = col[2] * shade;
    }
  }
}

function frameVertexCount(): number {
  return 4 * 2 + 3 * 2; // floor rectangle + three vertical posts
}

/** Frame + centre line + mid trace into `out`; returns vertex counts and the contiguous valid mid-trace runs. */
function fillLines(s: SurfaceGrid, out: Float32Array): { frameCount: number; midRuns: Array<[number, number]> } {
  let k = 0;
  const v = (x: number, y: number, z: number): void => {
    out[k++] = x;
    out[k++] = y;
    out[k++] = z;
  };
  const x0 = -X_EXT;
  const x1 = X_EXT;
  const z0 = Z_EXT;
  const z1 = -Z_EXT;
  v(x0, 0, z0), v(x1, 0, z0);
  v(x1, 0, z0), v(x1, 0, z1);
  v(x1, 0, z1), v(x0, 0, z1);
  v(x0, 0, z1), v(x0, 0, z0);
  v(x0, 0, z1), v(x0, HEIGHT, z1);
  v(x1, 0, z1), v(x1, HEIGHT, z1);
  v(x0, 0, z0), v(x0, HEIGHT, z0);
  const frameCount = frameVertexCount();
  const zc = surfaceZ(s.rowsEachSide, s.rows);
  v(x0, 0.002, zc);
  v(x1, 0.002, zc);
  const midStart = frameCount + 2;
  const midRuns: Array<[number, number]> = [];
  let runStart = -1;
  for (let c = 0; c < s.cols; c++) {
    const m = s.midTrace[c];
    if (Number.isNaN(m)) {
      v(0, 0, 0);
      if (runStart >= 0 && c - runStart > 1) midRuns.push([midStart + runStart, c - runStart]);
      runStart = -1;
      continue;
    }
    // Sit on top of whatever liquidity is at the mid row (normally ~0 inside the spread).
    const r = Math.min(s.rows - 1, Math.max(0, Math.round(m)));
    v(surfaceX(c, s.cols), s.heights[r * s.cols + c] * HEIGHT + 0.006, surfaceZ(m, s.rows));
    if (runStart < 0) runStart = c;
  }
  if (runStart >= 0 && s.cols - runStart > 1) midRuns.push([midStart + runStart, s.cols - runStart]);
  return { frameCount, midRuns };
}

function linkProgram(gl: WebGLRenderingContext, vs: string, fs: string): WebGLProgram {
  const compile = (type: number, src: string): WebGLShader => {
    const sh = gl.createShader(type);
    if (!sh) throw new Error('createShader failed');
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(`shader compile failed: ${log}`);
    }
    return sh;
  };
  const p = gl.createProgram();
  if (!p) throw new Error('createProgram failed');
  const v = compile(gl.VERTEX_SHADER, vs);
  const f = compile(gl.FRAGMENT_SHADER, fs);
  gl.attachShader(p, v);
  gl.attachShader(p, f);
  gl.linkProgram(p);
  gl.deleteShader(v);
  gl.deleteShader(f);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(p)}`);
  }
  return p;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
function wrapAngle(a: number): number {
  const t = Math.PI * 2;
  return ((((a + Math.PI) % t) + t) % t) - Math.PI;
}
