import { HeatMode, HiResHeatmap, percentile } from '../core/heatmapHiRes';

/**
 * Renders a HiResHeatmap into an offscreen surface (WebGL2 R32F texture + colour-ramp fragment shader, or a
 * Canvas 2D ImageData fallback) and blits it onto the chart's 2D context, then draws trade dots and BBO lines.
 *
 * Incremental: the raster is cached in a ring of absolute time columns (column k spans [k·dt, (k+1)·dt) where
 * dt = ms per CSS px). Columns that ended before the model's lastTs are final and never recomputed; each frame
 * only the live edge (and any newly scrolled-in columns) is rasterised and uploaded (texSubImage2D of just those
 * columns). The cache resets when dt (horizontal zoom), mode, the model/epoch changes, or the visible rows leave
 * the cached (padded) row band. Each ring slot is tagged with the absolute column it holds, so several disjoint
 * time runs (session gaps removed by an index-based chart) share one ring.
 */

/** One contiguous time run drawn linearly: [t0, t1] (ms) → [x0, x1] (CSS px). */
export interface HeatmapSegment {
  t0: number;
  t1: number;
  x0: number;
  x1: number;
}

export interface HeatmapView {
  /** Time at x0 and x1 (ms). */
  t0: number;
  t1: number;
  /** Inclusive visible price rows (grid.row units). yTop is the TOP edge of rowHi, yBottom the BOTTOM edge of rowLo. */
  rowLo: number;
  rowHi: number;
  /** CSS-pixel rectangle on the target context. yTop > yBottom for an inverted price scale. */
  x0: number;
  x1: number;
  yTop: number;
  yBottom: number;
  /**
   * The chart's own price → y (CSS px). When it is not linear between yTop and yBottom (log scale), heat rows,
   * best bid/ask and trades follow it; otherwise the linear mapping from yTop/yBottom is used.
   */
  pToY?: (price: number) => number;
  /**
   * Contiguous time runs, ascending (an index-based chart with session gaps removed). Each run maps its own
   * [t0, t1] linearly onto [x0, x1]. Default: one run = [t0, t1] → [x0, x1].
   */
  segments?: ReadonlyArray<HeatmapSegment>;
}

/** Internal per-run column layout. */
interface SegCols extends HeatmapSegment {
  colF: number;
  kS: number;
  kE: number;
  n: number;
  /** Ring slot of absolute column k is mod(k − shift, capW): runs are packed next to each other in the ring. */
  shift: number;
  /** First column of this run in the packed visible column list. */
  off: number;
}

/**
 * Splits visible bars [first, last] into runs of contiguous bars (a new run starts where start(i+1) > end(i), i.e.
 * a closed session / weekend / halt the index-based chart removed). Each run maps its time span onto its slots.
 */
export function heatSegments(
  first: number,
  last: number,
  start: (i: number) => number,
  end: (i: number) => number,
  xLeft: (i: number) => number,
  barW: number,
): HeatmapSegment[] {
  const out: HeatmapSegment[] = [];
  let a = first;
  for (let i = first; i <= last; i++) {
    if (i === last || start(i + 1) > end(i)) {
      out.push({ t0: start(a), t1: end(i), x0: xLeft(a), x1: xLeft(i) + barW });
      a = i + 1;
    }
  }
  return out;
}

let edgeScratch = new Float64Array(0);

/**
 * Pixel row → price row lookup for a monotonic (possibly log and/or inverted) price → y mapping.
 * Pixel i (0 = yMin) has its centre at yMin + (i + 0.5)·(yMax − yMin)/n; out[i] = rowHi − row of the row whose band
 * [edgeY(row), edgeY(row + 1)] contains it (0 = top visible row of a normal scale), or −1 outside every row.
 * edgeY(r) is the y of the lower-price edge of row r (so edgeY(rowHi + 1) is the upper edge of rowHi).
 */
export function rowLookup(
  out: Float32Array,
  n: number,
  yMin: number,
  yMax: number,
  rowLo: number,
  rowHi: number,
  edgeY: (r: number) => number,
): void {
  const rows = rowHi - rowLo + 1;
  if (rows <= 0) {
    out.fill(-1, 0, n);
    return;
  }
  if (edgeScratch.length < rows + 1) edgeScratch = new Float64Array(rows + 1);
  const E = edgeScratch;
  const up = edgeY(rowHi + 1) < edgeY(rowLo); // normal scale: y decreases as price rises
  // E increasing in y; band m = [E[m], E[m+1]).
  for (let m = 0; m <= rows; m++) E[m] = edgeY(up ? rowHi + 1 - m : rowLo + m);
  const step = (yMax - yMin) / n;
  let m = 0;
  for (let i = 0; i < n; i++) {
    const y = yMin + (i + 0.5) * step;
    while (m < rows && y >= E[m + 1]) m++;
    if (m >= rows || !(y >= E[0])) out[i] = -1;
    else out[i] = up ? m : rows - 1 - m;
  }
}

export interface HeatmapDrawOptions {
  mode?: HeatMode;
  /** Intensity = (v / scale)^gamma. Default 0.6. */
  gamma?: number;
  showTrades?: boolean;
  showBbo?: boolean;
  /** Quantile used by the robust normaliser. Default 0.98. */
  percentile?: number;
  /** Fixed scale (size that maps to full intensity); overrides the normaliser. */
  scale?: number;
  /** Heat opacity 0..1. Default 0.9. */
  opacity?: number;
  /** Largest trade-dot radius, px. Default 12. */
  maxDotRadius?: number;
  /** Force the Canvas 2D path. */
  forceCpu?: boolean;
  /** Colour ramp. Default 'classic'. */
  palette?: HeatPalette;
}

export interface HeatmapLayerStats {
  backend: 'webgl2' | 'canvas2d' | 'none';
  /** Wall time of the last draw(), ms. */
  ms: number;
  /** Columns rasterised in the last draw (0 when fully cached). */
  computedCols: number;
  scale: number;
  trades: number;
}

const BID_LINE = '#3ddc84';
const ASK_LINE = '#ff4d4d';
/** Sphere shading: highlight, body, rim. */
const BUY_3D = ['#c8ffd9', '#2fd06a', '#0f6b32'] as const;
const SELL_3D = ['#ffd0c8', '#f0473a', '#7a1710'] as const;
const MAX_ROWS = 4096;
const NORM_INTERVAL_MS = 250;

/** Same palette as chart.ts heat(): dark blue → blue → cyan → yellow → white. */
export const HEAT_STOPS: ReadonlyArray<readonly [number, number, number]> = [
  [11, 16, 24],
  [13, 71, 161],
  [0, 188, 212],
  [255, 235, 59],
  [255, 255, 255],
];

/** Bookmap-style palette: thin liquidity dark navy / blue, building liquidity cyan, large walls yellow → orange → red. */
export const BOOKMAP_STOPS: ReadonlyArray<readonly [number, number, number]> = [
  [10, 16, 28],
  [14, 38, 72],
  [18, 70, 125],
  [30, 120, 175],
  [215, 200, 100],
  [240, 145, 40],
  [225, 50, 30],
];

export type HeatPalette = 'classic' | 'bookmap';

/** 256-entry RGBA ramp (non-premultiplied). Alpha fades in over the bottom of the range so thin liquidity stays subtle. */
export function buildRamp(opacity = 0.9, palette: HeatPalette = 'classic'): Uint8Array {
  const STOPS = palette === 'bookmap' ? BOOKMAP_STOPS : HEAT_STOPS;
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    const x = Math.min(0.9999, t) * (STOPS.length - 1);
    const s = Math.floor(x);
    const f = x - s;
    const a = STOPS[s];
    const b = STOPS[s + 1];
    out[i * 4] = Math.round(a[0] + (b[0] - a[0]) * f);
    out[i * 4 + 1] = Math.round(a[1] + (b[1] - a[1]) * f);
    out[i * 4 + 2] = Math.round(a[2] + (b[2] - a[2]) * f);
    out[i * 4 + 3] = i === 0 ? 0 : Math.round(255 * opacity * (palette === 'bookmap' ? Math.min(1, 0.12 + t * 1.6) : Math.min(1, 0.35 + t * 4)));
  }
  return out;
}

const VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uData;
uniform sampler2D uRamp;
uniform vec2 uViewSize;
uniform sampler2D uRowLut;
uniform int uUseLut;
uniform float uX0;
uniform float uSegW;
uniform float uColStart;
uniform float uViewCols;
uniform float uCapW;
uniform float uRowOff;
uniform float uViewRows;
uniform float uInvScale;
uniform float uGamma;
out vec4 o;
void main() {
  float px = (gl_FragCoord.x - uX0) / uSegW;
  float py = gl_FragCoord.y / uViewSize.y;
  float c = mod(floor(uColStart + px * uViewCols), uCapW);
  float r;
  if (uUseLut == 1) {
    // Non-linear / inverted price scale: per device row texture row (top of the image = LUT index 0).
    r = texelFetch(uRowLut, ivec2(int(uViewSize.y) - 1 - int(gl_FragCoord.y), 0), 0).r;
    if (r < 0.0) { o = vec4(0.0); return; }
  } else {
    r = uRowOff + min(floor((1.0 - py) * uViewRows), uViewRows - 1.0);
  }
  float v = texelFetch(uData, ivec2(int(c), int(r)), 0).r;
  if (v <= 0.0) { o = vec4(0.0); return; }
  float t = pow(clamp(v * uInvScale, 0.0, 1.0), uGamma);
  vec4 col = texture(uRamp, vec2(t * (255.0 / 256.0) + 0.5 / 256.0, 0.5));
  o = vec4(col.rgb * col.a, col.a);
}`;

interface GlState {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  prog: WebGLProgram;
  dataTex: WebGLTexture;
  rampTex: WebGLTexture;
  lutTex: WebGLTexture;
  u: Record<string, WebGLUniformLocation | null>;
  maxTex: number;
  texW: number;
  texH: number;
  rampKey: string;
  lost: boolean;
}

interface Cache {
  model: HiResHeatmap;
  epoch: number;
  dt: number;
  mode: HeatMode;
  /** Cached row band (padded around the visible rows). */
  cLo: number;
  cHi: number;
  rows: number;
  /** Ring width in columns (power of two). */
  capW: number;
  data: Float32Array;
  /** Absolute column held by each ring slot (NaN = none). */
  tag: Float64Array;
  /** 1 when the slot's column ended at or before the model's lastTs (final, never recomputed). */
  fin: Uint8Array;
  /** Columns that need a GPU upload: list of [ringCol, count]. */
  dirty: Array<[number, number]>;
  /** Columns from the cache that the GPU texture is missing entirely (after a reset). */
  gpuStale: boolean;
}

export class HeatmapLayer {
  stats: HeatmapLayerStats = { backend: 'none', ms: 0, computedCols: 0, scale: 0, trades: 0 };

  private cache: Cache | null = null;
  private glState: GlState | null = null;
  private glTried = false;
  private cpuCanvas: HTMLCanvasElement | null = null;
  private cpuImg: ImageData | null = null;
  private lut = new Uint32Array(1024);
  private lutKey = '';
  private palette: HeatPalette = 'classic';
  private scale = 0;
  private scaleAt = -Infinity;
  private scaleKey = '';
  private samples = new Float32Array(0);
  /** Ring slot of each visible column, all runs packed left to right. */
  private slots = new Int32Array(0);
  private glLut = new Float32Array(0);
  private cpuLut = new Float32Array(0);
  private bboBid = new Float64Array(0);
  private bboAsk = new Float64Array(0);
  private dotKeys = new Map<number, number>();
  private dotX: number[] = [];
  private dotY: number[] = [];
  private dotS: number[] = [];
  private dotB: boolean[] = [];

  /** Drop cached raster (e.g. after the caller mutates history in a way the epoch doesn't capture). */
  invalidate(): void {
    this.cache = null;
  }

  dispose(): void {
    const s = this.glState;
    if (s && !s.lost) {
      s.gl.deleteTexture(s.dataTex);
      s.gl.deleteTexture(s.rampTex);
      s.gl.deleteTexture(s.lutTex);
      s.gl.deleteProgram(s.prog);
      s.gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    this.glState = null;
    this.cache = null;
    this.cpuCanvas = null;
    this.cpuImg = null;
  }

  draw(g: CanvasRenderingContext2D, model: HiResHeatmap, view: HeatmapView, opts: HeatmapDrawOptions = {}): void {
    const tStart = now();
    const mode = opts.mode ?? 'avg';
    const gamma = opts.gamma ?? 0.6;
    const opacity = opts.opacity ?? 0.9;
    this.palette = opts.palette ?? 'classic';
    const yMin = Math.min(view.yTop, view.yBottom);
    const hPx = Math.abs(view.yBottom - view.yTop);
    const vRows = view.rowHi - view.rowLo + 1;
    this.stats.computedCols = 0;
    this.stats.trades = 0;
    const segs: SegCols[] = [];
    let wSum = 0;
    let tSum = 0;
    for (const s of view.segments ?? [view]) {
      const w = s.x1 - s.x0;
      const span = s.t1 - s.t0;
      if (!(w > 0) || !(span > 0)) continue;
      segs.push({ t0: s.t0, t1: s.t1, x0: s.x0, x1: s.x1, colF: 0, kS: 0, kE: 0, n: 0, shift: 0, off: 0 });
      wSum += w;
      tSum += span;
    }
    if (segs.length === 0 || !(wSum >= 1) || !(hPx >= 1) || vRows <= 0 || !Number.isFinite(model.lastTs)) {
      this.stats.ms = now() - tStart;
      return;
    }

    // Price → y: the chart's own mapping when it is not linear (log scale); the linear one from yTop/yBottom
    // otherwise (also correct when inverted, yTop > yBottom).
    const rs = model.grid.rowSize;
    const linear = !view.pToY || isLinearMap(view.pToY, view, rs);
    const yOf = linear || !view.pToY ? priceToY(model, view) : view.pToY;
    // Rows are resampled per pixel row when the scale is non-linear or inverted; otherwise the raster is stretched.
    const edgeY = linear && view.yTop < view.yBottom ? null : (r: number) => yOf((r - 0.5) * rs);

    if (vRows <= MAX_ROWS) {
      const dt = tSum / wSum; // ms per CSS px
      let nTot = 0;
      for (const s of segs) {
        s.colF = s.t0 / dt;
        s.kS = Math.floor(s.colF);
        s.kE = Math.ceil(s.t1 / dt);
        s.n = Math.max(1, s.kE - s.kS);
        s.off = nTot;
        nTot += s.n;
      }
      // Pack runs next to each other in the ring, anchored at the last (usually live) run.
      for (let i = segs.length - 2; i >= 0; i--) segs[i].shift = segs[i + 1].shift - Math.max(0, segs[i + 1].kS - segs[i].kE);
      const c = this.update(model, dt, mode, view.rowLo, view.rowHi, segs, nTot);
      if (this.slots.length < nTot) this.slots = new Int32Array(Math.ceil(nTot * 1.25));
      const slots = this.slots;
      const mask = c.capW - 1;
      for (const s of segs) {
        const r0 = mod(s.kS - s.shift, c.capW);
        for (let col = 0; col < s.n; col++) slots[s.off + col] = (r0 + col) & mask;
      }

      // Normaliser (robust quantile over the visible window), refreshed on structural change or every 250 ms.
      const key = `${c.cLo}|${c.cHi}|${segs[0].kS}|${segs.length}|${view.rowLo}|${view.rowHi}|${mode}|${dt}`;
      let scale = opts.scale ?? 0;
      if (!(scale > 0)) {
        const structural = key !== this.scaleKey;
        if (structural || tStart - this.scaleAt > NORM_INTERVAL_MS || !(this.scale > 0)) {
          const s = this.visibleQuantile(c, nTot, view.rowLo, view.rowHi, opts.percentile ?? 0.98);
          this.scale = structural || !(this.scale > 0) ? s : this.scale * 0.6 + s * 0.4;
          this.scaleAt = tStart;
          this.scaleKey = key;
        }
        scale = this.scale > 0 ? this.scale : 1;
      }
      this.stats.scale = scale;

      let drawn = false;
      if (!opts.forceCpu) drawn = this.drawGl(g, c, view, segs, yMin, hPx, edgeY, scale, gamma, opacity);
      if (!drawn) this.drawCpu(g, c, view, segs, nTot, yMin, hPx, edgeY, scale, gamma, opacity);
    }

    if (opts.showBbo ?? true) this.drawBbo(g, model, segs, yOf);
    if (opts.showTrades ?? true) this.drawTrades(g, model, view, segs, yOf, yMin, yMin + hPx, opts.maxDotRadius ?? 12);
    this.stats.ms = now() - tStart;
  }

  // ───────────────────────────── raster cache ─────────────────────────────

  private update(
    model: HiResHeatmap,
    dt: number,
    mode: HeatMode,
    rowLo: number,
    rowHi: number,
    segs: ReadonlyArray<SegCols>,
    nTot: number,
  ): Cache {
    let c = this.cache;
    const compatible =
      c !== null &&
      c.model === model &&
      c.epoch === model.epoch &&
      c.mode === mode &&
      Math.abs(c.dt - dt) <= dt * 1e-9 &&
      rowLo >= c.cLo &&
      rowHi <= c.cHi &&
      nTot <= c.capW;
    if (!compatible || c === null) {
      const vr = rowHi - rowLo + 1;
      const pad = Math.max(8, Math.round(vr * 0.15));
      const cLo = rowLo - pad;
      const cHi = rowHi + pad;
      const rows = cHi - cLo + 1;
      const capW = nextPow2(Math.ceil(nTot * 1.25) + 64);
      const old = this.cache;
      const data = old && old.data.length === capW * rows ? old.data : new Float32Array(capW * rows);
      const tag = old && old.tag.length === capW ? old.tag : new Float64Array(capW);
      const fin = old && old.fin.length === capW ? old.fin : new Uint8Array(capW);
      tag.fill(NaN);
      fin.fill(0);
      c = { model, epoch: model.epoch, dt, mode, cLo, cHi, rows, capW, data, tag, fin, dirty: [], gpuStale: true };
      this.cache = c;
    }

    // Recompute every visible column whose slot doesn't hold it as a final column (the live edge, newly
    // scrolled-in columns, slots another run used before).
    c.dirty.length = 0;
    const finalHi = Math.floor(model.lastTs / dt); // columns k < finalHi ended at or before lastTs
    const mask = c.capW - 1;
    const tag = c.tag;
    const fin = c.fin;
    for (const s of segs) {
      const r0 = mod(s.kS - s.shift, c.capW);
      const n = s.kE - s.kS;
      let i = 0;
      while (i < n) {
        let r = (r0 + i) & mask;
        if (fin[r] === 1 && tag[r] === s.kS + i) {
          i++;
          continue;
        }
        const a = i;
        i++;
        while (i < n) {
          r = (r0 + i) & mask;
          if (r === 0 || (fin[r] === 1 && tag[r] === s.kS + i)) break; // ring wrap or cached
          i++;
        }
        this.compute(c, s.kS + a, (r0 + a) & mask, i - a, finalHi);
      }
    }
    return c;
  }

  /** Rasterises absolute columns [k, k + n) into ring slots [r, r + n) (no wrap). */
  private compute(c: Cache, k: number, r: number, n: number, finalHi: number): void {
    this.stats.computedCols += n;
    c.model.rasterizeInto(c.data, c.capW, r, k * c.dt, c.dt, n, c.cLo, c.cHi, c.mode);
    c.dirty.push([r, n]);
    for (let j = 0; j < n; j++) {
      c.tag[r + j] = k + j;
      c.fin[r + j] = k + j < finalHi ? 1 : 0;
    }
  }

  private visibleQuantile(c: Cache, nCols: number, rowLo: number, rowHi: number, p: number): number {
    const rows = rowHi - rowLo + 1;
    const total = rows * nCols;
    const step = Math.max(1, Math.floor(total / 150_000));
    const cap = Math.ceil(total / step) + 1;
    if (this.samples.length < cap) this.samples = new Float32Array(cap);
    const s = this.samples;
    const data = c.data;
    const capW = c.capW;
    const slots = this.slots;
    let n = 0;
    for (let idx = 0; idx < total; idx += step) {
      const j = (idx / nCols) | 0;
      const col = idx - j * nCols;
      const v = data[(c.cHi - rowHi + j) * capW + slots[col]];
      if (v > 0) s[n++] = v;
    }
    return percentile(s, n, p);
  }

  // ───────────────────────────── WebGL2 path ─────────────────────────────

  private initGl(): GlState | null {
    if (typeof document === 'undefined') return null;
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
      }) as WebGL2RenderingContext | null;
      if (!gl) return null;
      const prog = linkProgram(gl, VS, FS);
      const mkTex = (): WebGLTexture => {
        const t = gl.createTexture();
        if (!t) throw new Error('createTexture failed');
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return t;
      };
      const dataTex = mkTex();
      const lutTex = mkTex();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 1, 1, 0, gl.RED, gl.FLOAT, new Float32Array([-1])); // never incomplete
      const rampTex = mkTex();
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      const u: Record<string, WebGLUniformLocation | null> = {};
      for (const n of [
        'uData',
        'uRamp',
        'uRowLut',
        'uUseLut',
        'uX0',
        'uSegW',
        'uViewSize',
        'uColStart',
        'uViewCols',
        'uCapW',
        'uRowOff',
        'uViewRows',
        'uInvScale',
        'uGamma',
      ]) {
        u[n] = gl.getUniformLocation(prog, n);
      }
      const st: GlState = {
        canvas,
        gl,
        prog,
        dataTex,
        rampTex,
        lutTex,
        u,
        maxTex: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
        texW: 0,
        texH: 0,
        rampKey: '',
        lost: false,
      };
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        st.lost = true;
      });
      return st;
    } catch (e) {
      console.warn('HeatmapLayer: WebGL2 unavailable, using Canvas 2D', e);
      return null;
    }
  }

  private drawGl(
    g: CanvasRenderingContext2D,
    c: Cache,
    view: HeatmapView,
    segs: ReadonlyArray<SegCols>,
    yMin: number,
    hPx: number,
    edgeY: ((r: number) => number) | null,
    scale: number,
    gamma: number,
    opacity: number,
  ): boolean {
    if (!this.glTried) {
      this.glTried = true;
      this.glState = this.initGl();
    }
    const st = this.glState;
    if (!st || st.lost || st.gl.isContextLost()) return false;
    if (c.capW > st.maxTex || c.rows > st.maxTex) return false;
    const gl = st.gl;

    // Data texture: (re)allocate on cache reset, then upload only dirty columns.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, st.dataTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, c.capW);
    if (c.gpuStale || st.texW !== c.capW || st.texH !== c.rows) {
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, c.capW, c.rows, 0, gl.RED, gl.FLOAT, c.data);
      st.texW = c.capW;
      st.texH = c.rows;
      c.gpuStale = false;
    } else {
      for (const [r, n] of c.dirty) {
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, r);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, r, 0, n, c.rows, gl.RED, gl.FLOAT, c.data);
      }
    }
    c.dirty.length = 0;
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, st.rampTex);
    if (st.rampKey !== `${opacity}|${this.palette}`) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, buildRamp(opacity, this.palette));
      st.rampKey = `${opacity}|${this.palette}`;
    }

    const dpr = (globalThis as { devicePixelRatio?: number }).devicePixelRatio || 1;
    const X0 = segs[0].x0;
    const wPx = segs[segs.length - 1].x1 - X0;
    const W = Math.max(1, Math.round(wPx * dpr));
    const H = Math.max(1, Math.round(hPx * dpr));
    if (edgeY && H > st.maxTex) return false;

    // Non-linear / inverted price scale: per device pixel row → texture row (−1 = no row).
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, st.lutTex);
    if (edgeY) {
      if (this.glLut.length < H) this.glLut = new Float32Array(H);
      const lut = this.glLut;
      rowLookup(lut, H, yMin, yMin + hPx, view.rowLo, view.rowHi, edgeY);
      const off = c.cHi - view.rowHi;
      for (let i = 0; i < H; i++) if (lut[i] >= 0) lut[i] += off;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, H, 1, 0, gl.RED, gl.FLOAT, lut, 0);
    }

    if (st.canvas.width !== W) st.canvas.width = W;
    if (st.canvas.height !== H) st.canvas.height = H;
    gl.viewport(0, 0, W, H);
    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(st.prog);
    const u = st.u;
    gl.uniform1i(u.uData, 0);
    gl.uniform1i(u.uRamp, 1);
    gl.uniform1i(u.uRowLut, 2);
    gl.uniform1i(u.uUseLut, edgeY ? 1 : 0);
    gl.uniform2f(u.uViewSize, W, H);
    gl.uniform1f(u.uCapW, c.capW);
    gl.uniform1f(u.uRowOff, c.cHi - view.rowHi);
    gl.uniform1f(u.uViewRows, view.rowHi - view.rowLo + 1);
    gl.uniform1f(u.uInvScale, 1 / scale);
    gl.uniform1f(u.uGamma, gamma);
    // One draw per contiguous time run, each in its own horizontal slice of the canvas.
    for (const s of segs) {
      const xd0 = Math.round((s.x0 - X0) * dpr);
      const xd1 = Math.round((s.x1 - X0) * dpr);
      if (xd1 <= xd0) continue;
      gl.viewport(xd0, 0, xd1 - xd0, H);
      gl.uniform1f(u.uX0, xd0);
      gl.uniform1f(u.uSegW, xd1 - xd0);
      gl.uniform1f(u.uColStart, mod(s.kS - s.shift, c.capW) + (s.colF - s.kS));
      gl.uniform1f(u.uViewCols, (s.t1 - s.t0) / c.dt);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    g.save();
    g.imageSmoothingEnabled = false;
    g.drawImage(st.canvas, X0, yMin, wPx, hPx);
    g.restore();
    this.stats.backend = 'webgl2';
    return true;
  }

  // ───────────────────────────── Canvas 2D path ─────────────────────────────

  private drawCpu(
    g: CanvasRenderingContext2D,
    c: Cache,
    view: HeatmapView,
    segs: ReadonlyArray<SegCols>,
    nCols: number,
    yMin: number,
    hPx: number,
    edgeY: ((r: number) => number) | null,
    scale: number,
    gamma: number,
    opacity: number,
  ): void {
    if (typeof document === 'undefined') return;
    c.dirty.length = 0;
    c.gpuStale = true; // the GPU path (if it comes back) must re-upload everything
    const lutKey = `${gamma}|${opacity}|${this.palette}`;
    if (lutKey !== this.lutKey) {
      const ramp = buildRamp(opacity, this.palette);
      for (let i = 0; i < 1024; i++) {
        const t = i === 0 ? 0 : Math.pow(i / 1023, gamma);
        const ri = i === 0 ? 0 : Math.max(1, Math.min(255, Math.round(t * 255)));
        // ImageData is RGBA bytes; on little-endian a Uint32 is ABGR.
        this.lut[i] = ((ramp[ri * 4 + 3] << 24) | (ramp[ri * 4 + 2] << 16) | (ramp[ri * 4 + 1] << 8) | ramp[ri * 4]) >>> 0;
      }
      this.lutKey = lutKey;
    }
    // Image rows: one per price row (stretched), or one per CSS pixel row through a row lookup when the price
    // scale is non-linear / inverted.
    const rows = edgeY ? Math.max(1, Math.round(hPx)) : view.rowHi - view.rowLo + 1;
    let lutRows: Float32Array | null = null;
    if (edgeY) {
      if (this.cpuLut.length < rows) this.cpuLut = new Float32Array(rows);
      lutRows = this.cpuLut;
      rowLookup(lutRows, rows, yMin, yMin + hPx, view.rowLo, view.rowHi, edgeY);
    }
    const w = nCols;
    if (!this.cpuCanvas) this.cpuCanvas = document.createElement('canvas');
    const cv = this.cpuCanvas;
    if (cv.width !== w || cv.height !== rows) {
      cv.width = w;
      cv.height = rows;
      this.cpuImg = null;
    }
    const cx = cv.getContext('2d');
    if (!cx) return;
    if (!this.cpuImg || this.cpuImg.width !== w || this.cpuImg.height !== rows) this.cpuImg = cx.createImageData(w, rows);
    const px = new Uint32Array(this.cpuImg.data.buffer);
    const data = c.data;
    const capW = c.capW;
    const slots = this.slots;
    const k = 1023 / scale;
    const lut = this.lut;
    for (let j = 0; j < rows; j++) {
      const dst = j * w;
      let jr = j;
      if (lutRows) {
        jr = lutRows[j];
        if (jr < 0) {
          px.fill(0, dst, dst + w);
          continue;
        }
      }
      const src = (c.cHi - view.rowHi + jr) * capW;
      for (let col = 0; col < w; col++) {
        const v = data[src + slots[col]];
        px[dst + col] = v > 0 ? lut[v * k >= 1023 ? 1023 : Math.max(1, (v * k) | 0)] : 0;
      }
    }
    cx.putImageData(this.cpuImg, 0, 0);
    const multi = segs.length > 1;
    g.save();
    g.imageSmoothingEnabled = false;
    for (const s of segs) {
      const colPx = (s.x1 - s.x0) / ((s.t1 - s.t0) / c.dt);
      if (multi) {
        // Each run's raster overhangs its slots by < 1 column; keep it off the neighbouring run.
        g.save();
        g.beginPath();
        g.rect(s.x0, yMin, s.x1 - s.x0, hPx);
        g.clip();
      }
      g.drawImage(cv, s.off, 0, s.n, rows, s.x0 - (s.colF - s.kS) * colPx, yMin, s.n * colPx, hPx);
      if (multi) g.restore();
    }
    g.restore();
    this.stats.backend = 'canvas2d';
  }

  // ───────────────────────────── overlays ─────────────────────────────

  private drawBbo(g: CanvasRenderingContext2D, model: HiResHeatmap, segs: ReadonlyArray<HeatmapSegment>, yOf: (p: number) => number): void {
    g.save();
    g.lineWidth = 2.25;
    g.lineJoin = 'miter';
    for (const s of segs) {
      const w = Math.max(1, Math.ceil(s.x1 - s.x0));
      if (this.bboBid.length < w) {
        this.bboBid = new Float64Array(w);
        this.bboAsk = new Float64Array(w);
      }
      const dt = (s.t1 - s.t0) / (s.x1 - s.x0);
      model.bboInto(this.bboBid, this.bboAsk, s.t0, dt, w);
      for (const [arr, color] of [
        [this.bboBid, BID_LINE],
        [this.bboAsk, ASK_LINE],
      ] as const) {
        g.strokeStyle = color;
        g.beginPath();
        let pen = false;
        let prevY = 0;
        for (let i = 0; i < w; i++) {
          const p = arr[i];
          if (!Number.isFinite(p)) {
            pen = false;
            continue;
          }
          const yy = Math.round(yOf(p)) + 0.5;
          const x = s.x0 + i;
          if (!pen) {
            g.moveTo(x, yy);
            pen = true;
          } else if (yy !== prevY) {
            g.lineTo(x, prevY);
            g.lineTo(x, yy);
          }
          prevY = yy;
          if (i === w - 1 || !Number.isFinite(arr[i + 1])) g.lineTo(x + 1, yy);
        }
        g.stroke();
      }
    }
    g.restore();
  }

  private drawTrades(
    g: CanvasRenderingContext2D,
    model: HiResHeatmap,
    view: HeatmapView,
    segs: ReadonlyArray<HeatmapSegment>,
    yOf: (p: number) => number,
    yMin: number,
    yMax: number,
    maxR: number,
  ): void {
    const keys = this.dotKeys;
    keys.clear();
    const X = this.dotX;
    const Y = this.dotY;
    const S = this.dotS;
    const B = this.dotB;
    X.length = Y.length = S.length = B.length = 0;
    const X0 = segs[0].x0;
    const rowSpan = view.rowHi - view.rowLo + 5;
    let n = 0;
    for (const s of segs) {
      const kx = (s.x1 - s.x0) / (s.t1 - s.t0);
      // Cluster prints into 3-px time buckets per price row and side so dense tape stays O(visible clusters).
      n += model.forEachTrade(s.t0, s.t1, (ts, price, size, isBuy) => {
        const x = s.x0 + (ts - s.t0) * kx;
        const y = yOf(price);
        if (y < yMin || y > yMax) return;
        const key = (Math.floor((x - X0) / 3) * 2 + (isBuy ? 1 : 0)) * rowSpan + (view.rowHi + 2 - model.grid.row(price));
        const idx = keys.get(key);
        if (idx === undefined) {
          keys.set(key, X.length);
          X.push(x);
          Y.push(y);
          S.push(size);
          B.push(isBuy);
        } else S[idx] += size;
      });
    }
    this.stats.trades = n;
    if (X.length === 0) return;
    let maxS = 0;
    for (let i = 0; i < S.length; i++) if (S[i] > maxS) maxS = S[i];
    const k = maxR / Math.sqrt(maxS);
    // Solid 3D spheres: a light spot up-left fading to the full colour and a darker rim, with a thin dark outline.
    g.save();
    g.globalAlpha = 1;
    const order = X.map((_, i) => i).sort((a, b) => S[b] - S[a]); // big first, small on top
    for (const i of order) {
      const r = Math.max(1.5, Math.sqrt(S[i]) * k);
      const x = X[i];
      const y = Y[i];
      const [hi, mid, rim] = B[i] ? BUY_3D : SELL_3D;
      const gr = r < 3 ? undefined : g.createRadialGradient?.(x - r * 0.35, y - r * 0.35, r * 0.1, x, y, r);
      if (!gr) g.fillStyle = mid;
      else {
        gr.addColorStop(0, hi);
        gr.addColorStop(0.55, mid);
        gr.addColorStop(1, rim);
        g.fillStyle = gr;
      }
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
      if (r >= 3) {
        g.lineWidth = 1;
        g.strokeStyle = 'rgba(0,0,0,0.55)';
        g.stroke();
      }
    }
    g.restore();
  }
}

/**
 * True when pToY is (within 0.25 px) the linear map through the view's yTop/yBottom row edges — then the cheap
 * stretched raster and the linear priceToY are exact enough.
 */
export function isLinearMap(pToY: (p: number) => number, view: HeatmapView, rowSize: number): boolean {
  const pTop = (view.rowHi + 0.5) * rowSize;
  const pBot = (view.rowLo - 0.5) * rowSize;
  const tol = 0.25;
  for (let i = 0; i <= 4; i++) {
    const f = i / 4;
    const y = pToY(pBot + (pTop - pBot) * f);
    if (!(Math.abs(y - (view.yBottom + (view.yTop - view.yBottom) * f)) <= tol)) return false;
  }
  return true;
}

/** Linear price → y for a view whose yTop/yBottom are the outer edges of rows rowHi/rowLo (yTop > yBottom = inverted). */
function priceToY(model: HiResHeatmap, view: HeatmapView): (p: number) => number {
  const rs = model.grid.rowSize;
  const top = (view.rowHi + 0.5) * rs;
  const k = (view.yBottom - view.yTop) / ((view.rowHi - view.rowLo + 1) * rs);
  return (p) => view.yTop + (top - p) * k;
}

function mod(k: number, m: number): number {
  return k - Math.floor(k / m) * m;
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function linkProgram(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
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
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`link failed: ${gl.getProgramInfoLog(p)}`);
  return p;
}
