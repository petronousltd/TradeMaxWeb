import { panelDecorate, panelFrame } from './panelDrag';
import { setChartEmpty } from './chartEmptyState';
import { OrderflowApp } from '../app';
import { barPoc, barSpecLabel } from '../core/footprint';
import { findImbalances, stackedImbalances } from '../core/imbalance';
import { VwapPoint } from '../core/institutional';
import { HeatmapLayer, heatSegments } from './heatmapLayer';
import { ChartDensity, DENSITY, DensityLevel, formatPrice, LabelBoard, LABEL_FONT, LP, makeDensity, textTick } from './labelBoard';
import { localTime } from '../core/session';
import { FootprintBar, LevelVolume } from '../core/types';
import {
  buildSeries,
  ChartType,
  ChartTypeParams,
  DEFAULT_TYPE_PARAMS,
  isPriceBased,
  OhlcBar,
  priceScale,
  PriceScale,
  ScaleMode,
  SeriesBar,
} from '../core/chartTypes';
import { maxOf } from '../core/arrayStats';
import { dexPoolLabel, dexPoolName } from '../feeds/dexPool';
import { revealedBars } from '../replay/replayCore';
import { barAfter, isCalendarTf, TF_MONTH, tfBarLength, tfLabel as coreTfLabel } from '../core/timeframes';

export type CrosshairMode = 'normal' | 'dot' | 'magnet' | 'off';

/** Another symbol overlaid as a line, normalised to % from the first visible bar. */
export interface CompareLine {
  label: string;
  color: string;
  /** Close of the compare symbol for the main bar starting at `ts` (undefined = no data). */
  closeAt(ts: number): number | undefined;
}

export interface ChartOptions {
  mode: 'footprint' | 'candles';
  heatmap: boolean;
  profile: 'volume' | 'tpo' | 'off';
  cvd: boolean;
  nodes: boolean;
  vwap: boolean;
  prints: boolean;
  liqs: boolean;
  /** Iceberg / stop-run / power-trade markers (plugin markers with source 'detectors'). */
  detMarks: boolean;
  /** Text labels next to chart markers. */
  markLabels: boolean;
  /** Creamer strategy's Fibonacci entry zone (0.705 / 0.786 / 0.886 of the current leg). */
  stratZone?: boolean;
  /** Previous session's value area lines (pVAH / pVAL / pPOC); undefined = shown. */
  prevVA?: boolean;
}

const C = {
  // Deep navy to match the glass theme (src/ui/glass.css); Chart → Colours still overrides it.
  bg: '#0a0c13',
  grid: '#232c40',
  text: '#8b9bb4',
  textBright: '#eef1f6',
  // Refined institutional pair (teal / coral); Chart → Colours still overrides them.
  up: '#22ab94',
  down: '#f7525f',
  buy: '#2bd99f',
  sell: '#ff5d73',
  poc: '#ffd54f',
  va: 'rgba(120,160,255,0.07)',
  hvn: 'rgba(43,217,159,0.10)',
  lvn: 'rgba(255,183,77,0.85)',
  zoneValid: 'rgba(0,188,212,0.16)',
  zoneBlocked: 'rgba(140,140,140,0.12)',
  zoneDead: 'rgba(239,83,80,0.10)',
  absBull: '#00e5ff',
  absBear: '#ff4fd8',
  div: '#ffa726',
  entry: '#90caf9',
  stop: '#ef5350',
  target: '#66bb6a',
};

/** Chart colour settings (Chart → Colours): applied on the next redraw. */
export type ChartColorKey = 'bg' | 'grid' | 'text' | 'up' | 'down';
export const DEFAULT_CHART_COLORS: Readonly<Record<ChartColorKey, string>> = { bg: C.bg, grid: C.grid, text: C.text, up: C.up, down: C.down };
/** Current chart colours (sub-panes follow them). */
export function chartColors(): Readonly<Record<ChartColorKey, string>> {
  return C;
}
export function setChartColors(p: Partial<Record<ChartColorKey, string>>): void {
  for (const [k, v] of Object.entries(p)) if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) C[k as ChartColorKey] = v;
}

/** Chart typography: Segoe UI / Inter digits are tabular, so axis numbers line up. */
const UI_FONT = '"Segoe UI", Inter, system-ui, sans-serif';
const AXIS_FONT = `10px ${UI_FONT}`;

/** Rounded-rect path (beginPath included). */
function rrect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + rr, y);
  g.arcTo(x + w, y, x + w, y + h, rr);
  g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr);
  g.arcTo(x, y, x + w, y, rr);
  g.closePath();
}

/** A small frosted-glass tag (crosshair labels, chips): translucent fill, hairline rim, top highlight. */
function glassTag(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, fill = 'rgba(30,38,54,0.92)'): void {
  rrect(g, x, y, w, h, 3);
  g.fillStyle = fill;
  g.fill();
  g.strokeStyle = 'rgba(255,255,255,0.13)';
  g.lineWidth = 1;
  g.stroke();
  g.fillStyle = 'rgba(255,255,255,0.07)';
  g.fillRect(x + 2, y + 1, w - 4, 1);
}

/** Pixel ↔ time/price mapping of the last render (price pane only). */
export interface ChartTransform {
  plotRight: number;
  priceBottom: number;
  tsToX(ts: number): number;
  xToTs(x: number): number;
  pToY(p: number): number;
  yToP(y: number): number;
  barIndexToX(i: number): number;
  first: number;
  last: number;
  msPerPx: number;
  pricePerPx: number;
  // ── Added by the chart engine (optional so hand-built transforms stay valid) ──
  /** Top of the price pane, px. */
  priceTop?: number;
  /** Bar width, px. */
  barW?: number;
  /** Displayed series (footprint bars, Heikin-Ashi, or a synthetic price-based series). */
  series?: readonly SeriesBar[];
  chartType?: ChartType;
  /** True for Renko / range / line break / Kagi / P&F: x is not linear in time. */
  priceBased?: boolean;
  scaleMode?: ScaleMode;
  invertScale?: boolean;
  /** Axis value of a price in the current scale mode (price, % or index). */
  displayPrice?(p: number): number;
  /** Displayed-series index under an x pixel (clamped to the series). */
  xToIndex?(x: number): number;
  /** Shared per-frame label layout: queue labels here instead of drawing text (see labelBoard.ts). */
  labels?: LabelBoard;
  /** Chart density (Clean / Normal / Detailed) with per-frame helpers. */
  density?: ChartDensity;
  /** Instrument tick used to round displayed prices. */
  tick?: number;
  /** Price → label text rounded to the tick. */
  fmtPrice?(p: number): string;
  /** Last (live) price of the displayed series. */
  lastPrice?: number;
}

const AXIS_W = 72;
const TIME_H = 22;
const PAD_RIGHT = 12;

/** Canvas 2D chart. Redraws only when the app is dirty; heavy layers are bounded by what is visible. */
export class ChartView {
  barW = 9;
  /** Horizontal zoom remembered per display mode (see render). */
  private readonly barWByMode: Record<'footprint' | 'standard', number> = { footprint: 110, standard: 9 };
  private zoomKey?: 'footprint' | 'standard';
  /** Footprint mode, but its numbers can't be shown at the current vertical zoom: use the normal width. */
  private fpFallback = false;
  private lastMode?: ChartOptions['mode'];
  offset = 0; // bars scrolled back from the live edge
  vZoom = 1;
  /** Pick a readable footprint zoom on the next render (set on start). */
  autoFit = true;
  lastRenderMs = 0;
  /** Vertical time markers (economic events). */
  timeMarkers?: () => Array<{ ts: number; color: string; label: string }>;
  /** Extra horizontal lines from other modules (manual ATM position, GEX walls…). */
  extraLines?: () => Array<{ price: number; color: string; label: string }>;
  /** Estimated liquidation clusters (model output) drawn as a heat strip on the left. */
  liqRows?: Array<{ price: number; longUsd: number; shortUsd: number; total: number }>;
  /** Custom layer drawn last inside the price pane (patterns, drawings). Mounts chain onto it
   *  (`const prev = chart.overlay; chart.overlay = (g, t) => { prev?.(g, t); … }`); every assigned layer is
   *  isolated, so one throwing layer cannot blank the layers chained after it or leak canvas state. */
  get overlay(): ((g: CanvasRenderingContext2D, t: ChartTransform) => void) | undefined {
    return this.overlayFn;
  }
  set overlay(fn: ((g: CanvasRenderingContext2D, t: ChartTransform) => void) | undefined) {
    if (!fn) {
      this.overlayFn = undefined;
      return;
    }
    let reported = false;
    const safe = (g: CanvasRenderingContext2D, t: ChartTransform): void => {
      g.save();
      try {
        fn(g, t);
      } catch (e) {
        if (!reported) {
          reported = true;
          console.error('chart overlay layer failed', e);
        }
      } finally {
        g.restore();
      }
    };
    this.overlayFn = safe;
  }
  private overlayFn?: (g: CanvasRenderingContext2D, t: ChartTransform) => void;
  /** Background layer drawn above the grid / heatmap and under the bars (one owner; chain like `overlay`). */
  underlay?: (g: CanvasRenderingContext2D, t: ChartTransform) => void;
  private underlayErr?: unknown;
  /** Optional sub-pane between the price pane and the CVD pane, sharing the x-axis (one owner, e.g. Print Pro's
   *  delta histogram). `height(H)` returns its height in px (0 = hidden); `draw` gets the visible range, the bar
   *  under the mouse anywhere over the plot, and the mouse when it is inside the pane. */
  lowerPane?: {
    height(H: number): number;
    draw(g: CanvasRenderingContext2D, p: { bars: readonly SeriesBar[]; first: number; last: number; xLeft(i: number): number; barW: number; plotR: number; top: number; bottom: number; hover?: number; mouse?: { x: number; y: number } }): void;
  };
  private lowerErr?: unknown;
  /** Layer drawn on top of the price axis (after its labels), e.g. per-level axis pills. Chain like `underlay`
   *  (`const prev = chart.axisLayer; chart.axisLayer = (g, t, x, w) => { prev?.(g, t, x, w); … }`). */
  axisLayer?: (g: CanvasRenderingContext2D, t: ChartTransform, axisX: number, axisW: number) => void;
  private axisErr?: unknown;
  /** Mapping of the last render, for mouse tools. */
  transform?: ChartTransform;
  /** A drawing tool owns the mouse (disables drag-to-pan). */
  toolActive = false;
  /** Chart density (View ribbon): how many labels / zones / prints the layers may show. */
  density: DensityLevel = 'normal';
  /** "Hide overlays" (H): skips the overlay chain for a clean look without touching any setting. */
  hideOverlays = false;
  /**
   * Concepts a more specific indicator currently draws ('vwap', 'nodes'): the chart's generic version yields
   * so the same thing is not drawn twice. Mounts register a predicate (checked every frame).
   */
  readonly claims = new Map<string, () => boolean>();
  /** Right gutter reserved for the price-label column (from the previous frame's labels). */
  private gutter = 0;
  /** Frames in a row the label column wanted less room than the gutter (it shrinks only after ~1 s). */
  private gutterShrink = 0;
  /** Sub-bar pan in px (0 ≤ panPx < barW): dragging moves the bars pixel by pixel, not a whole bar at a time. */
  private panPx = 0;
  /** Steady auto-scale: the price range in use (eased toward the visible bars' range). */
  private fitLo?: number;
  private fitHi?: number;
  private fitKey = '';
  /** Labels shown last frame: kept in preference when labels compete for room (no flicker). */
  private prevColumn: ReadonlySet<string> = new Set();
  private prevInline: ReadonlySet<string> = new Set();
  private padR = PAD_RIGHT;
  /** Price formatting tick of the last render. */
  private tick = 0;
  private tickKey = '';

  // ── Chart engine state (driven by chartEngineMount; defaults keep the classic chart) ──
  /** Bar style. 'candles' + opts.mode 'footprint' renders the footprint. */
  chartType: ChartType = 'candles';
  typeParams: ChartTypeParams = { ...DEFAULT_TYPE_PARAMS };
  scaleMode: ScaleMode = 'auto';
  invertScale = false;
  /** Keep price-units-per-pixel proportional to bar width while zooming. */
  lockRatio = false;
  crosshair: CrosshairMode = 'normal';
  /** Show the top-left OHLC legend. */
  legend = true;
  /** Empty bar slots kept after the live bar (future space; the time axis keeps counting into it). */
  futureBars = 0;
  /** Time zone of the time axis and the crosshair time ('' = this computer's zone). Sessions keep the strategy zone. */
  displayTz = '';
  /** Click on the time-zone label at the right end of the time axis (client coords of the corner's top-right). */
  onTzClick?: (clientX: number, clientY: number) => void;
  /** That label's box (CSS px), set on each draw. */
  private tzBox?: { x0: number; x1: number; y0: number; y1: number };
  /** Lowest scroll offset allowed (negative = dragged past the live bar into the future), from the last render. */
  private minOffset = 0;
  /** Crosshair sync (multi-chart): called with the hovered bar's open time when it changes (undefined = left). */
  onCursorTs?: (ts: number | undefined) => void;
  /** Crosshair sync: time line drawn when the mouse is on ANOTHER chart. */
  syncCursorTs?: number;
  private lastCursorTs?: number;
  /** Canvas box (CSS px) of the legend's "symbol · timeframe · type" part, set on each draw (market dropdown hit area). */
  legendBox?: { x0: number; x1: number; y0: number; y1: number };
  /** Bar replay: index into the footprint bars of the last revealed bar (undefined = live). */
  replayIndex?: number;
  /** Bar replay: the forming bar at `replayIndex` as it stands mid-bar (intrabar replay); undefined = whole bar. */
  replayPartial?: FootprintBar;
  /** Bar replay practice trading: price lines (position entry) drawn across the price pane. */
  replayLines: Array<{ price: number; color: string; label: string }> = [];
  compares: CompareLine[] = [];
  /** One-shot click handler on the price pane (replay start picking). Receives the bar start time under the click. */
  pickHandler?: (ts: number) => void;
  /** Fired when the chart itself changes engine settings (price-axis scale buttons). */
  onSettingsChange?: () => void;
  /** Fired when the chart needs a redraw for UI-only reasons (crosshair moves). */
  onInvalidate?: () => void;

  private readonly ctx: CanvasRenderingContext2D;
  private readonly heatCanvas = document.createElement('canvas');
  private readonly heatLayer = new HeatmapLayer();
  /** Bookmap view: candles hidden (trade bubbles + best bid/ask over the heatmap), a right strip of stripW px reserved. */
  bookmapView = { on: false, stripW: 0, candles: true };
  /** Where the Bookmap strip sits this frame (CSS px); x1 = x0 = 0 when off. */
  bookmapStrip = { x0: 0, x1: 0 };
  /** Liquidity heatmap look (palette, opacity, contrast); set by the heatmap settings window. */
  heatOpts: { palette: 'classic' | 'bookmap'; opacity: number; gamma: number; percentile: number } = { palette: 'bookmap', opacity: 0.6, gamma: 0.9, percentile: 0.98 };
  private dragX?: number;
  private dragY?: number;
  /** The drag started on the price scale (stretch / squeeze instead of pan). */
  private dragAxis = false;
  /** The drag started on the time scale (stretch / squeeze the bars horizontally, like TradingView). */
  private dragTime = false;
  /** Vertical pan in scale units (0 = auto-centred). */
  vShift = 0;
  /** Scale type vShift was measured in: a linear↔log switch resets it (a price shift added to ln(price) blows up). */
  private vShiftLog?: boolean;
  /** Feed + symbol last drawn (a change resets the view). */
  private lastInstrument?: string;
  /** Zoomed-in vertical centre (scale units), moved only when the live bar nears the edge — see render(). */
  private followMid?: number;
  private followKey?: boolean;
  /** Visible price range of the last render [min, max]. */
  viewRange?: [number, number];
  /** Scale units per pixel in the last frame (for converting drag distance). */
  private pxToScale = 0;
  private mouse?: { x: number; y: number };
  private lastApp?: OrderflowApp;
  private lockK?: number;
  private lockKey?: string;
  private visibleCount = 100;
  private series: SeriesBar[] = [];
  private seriesCache?: { key: string; value: SeriesBar[] };
  private scaleBtns: Array<{ x: number; y: number; w: number; h: number; mode: ScaleMode }> = [];

  /** The chart canvas (for mounts that show hover tooltips). */
  get element(): HTMLCanvasElement {
    return this.canvas;
  }

  constructor(
    private readonly canvas: HTMLCanvasElement,
    public opts: ChartOptions,
  ) {
    this.ctx = canvas.getContext('2d', { alpha: false })!;
    canvas.addEventListener('mousemove', (e) => {
      this.mouse = { x: e.offsetX, y: e.offsetY };
      this.invalidate();
    });
    canvas.addEventListener('mouseleave', () => {
      this.mouse = undefined;
      this.invalidate();
    });
    canvas.addEventListener('mousedown', (e) => {
      const btn = this.scaleBtns.find((b) => e.offsetX >= b.x && e.offsetX <= b.x + b.w && e.offsetY >= b.y && e.offsetY <= b.y + b.h);
      if (btn) {
        e.stopImmediatePropagation();
        if (btn.mode === 'auto') {
          this.scaleMode = 'auto';
          this.vZoom = 1;
          this.lockK = undefined;
        } else this.scaleMode = this.scaleMode === btn.mode ? 'auto' : btn.mode;
        this.onSettingsChange?.();
        this.invalidate();
        return;
      }
      const t = this.transform;
      if (this.pickHandler && t && e.offsetX < t.plotRight && e.offsetY < t.priceBottom) {
        e.stopImmediatePropagation();
        const s = t.series ?? [];
        const i = t.xToIndex ? t.xToIndex(e.offsetX) : -1;
        const ts = i >= 0 && s[i] ? s[i].start : t.xToTs(e.offsetX);
        const h = this.pickHandler;
        this.pickHandler = undefined;
        h(ts);
        this.invalidate();
      }
    });
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        // Shift+wheel is delivered as horizontal scroll (deltaX) by most browsers.
        const delta = e.deltaY || e.deltaX;
        if (!delta) return;
        const f = delta > 0 ? 1 / 1.12 : 1.12;
        const overPriceAxis = e.offsetX > canvas.clientWidth - AXIS_W;
        if (e.shiftKey || overPriceAxis) {
          this.autoFit = false;
          this.vZoom = clamp(this.vZoom * f, 0.2, 40);
        }
        else {
          const w0 = this.barW;
          this.barW = clamp(this.barW * f, 3, 240);
          this.panPx = Math.min(this.barW * 0.999, (this.panPx * this.barW) / w0);
        }
        this.invalidate();
      },
      { passive: false },
    );
    // Drag the chart freely (time and price); drag the price scale to stretch / squeeze it.
    canvas.addEventListener('mousedown', (e) => {
      if (this.toolActive || e.button !== 0) return;
      // The time-zone label at the right end of the time axis opens the zone dropdown.
      const z = this.tzBox;
      if (z && this.onTzClick && e.offsetX >= z.x0 && e.offsetX <= z.x1 && e.offsetY >= z.y0 && e.offsetY <= z.y1) {
        const r = canvas.getBoundingClientRect();
        this.onTzClick(r.left + z.x1, r.top + z.y0);
        return;
      }
      this.dragX = e.clientX;
      this.dragY = e.clientY;
      this.dragAxis = e.offsetX > canvas.clientWidth - AXIS_W;
      this.dragTime = !this.dragAxis && this.overTimeAxis(e.offsetX, e.offsetY);
      canvas.style.cursor = this.dragAxis ? 'ns-resize' : this.dragTime ? 'ew-resize' : 'grabbing';
    });
    window.addEventListener('mouseup', () => {
      if (this.dragX === undefined) return;
      this.dragX = this.dragY = undefined;
      this.dragTime = false;
      canvas.style.cursor = '';
    });
    window.addEventListener('mousemove', (e) => {
      if (this.dragX === undefined || this.dragY === undefined) {
        // ↔ cursor over the time scale (window listener: runs after the canvas' own hover handlers).
        const over = e.target === canvas && !this.toolActive && this.overTimeAxis(e.offsetX, e.offsetY);
        if (over) canvas.style.cursor = 'ew-resize';
        else if (canvas.style.cursor === 'ew-resize') canvas.style.cursor = '';
        return;
      }
      if (this.dragTime) {
        // Time scale: drag right stretches the bars (zoom in), left squeezes them; the right edge stays put.
        const dx = e.clientX - this.dragX;
        if (dx !== 0) {
          const w0 = this.barW;
          this.barW = clamp(this.barW * Math.exp(dx / 120), 3, 240);
          this.panPx = Math.min(this.barW * 0.999, (this.panPx * this.barW) / w0);
          this.dragX = e.clientX;
          this.invalidate();
        }
        return;
      }
      const dy = e.clientY - this.dragY;
      if (this.dragAxis) {
        if (dy !== 0) {
          // Down squeezes (zoom out), up stretches (zoom in).
          this.autoFit = false;
          this.vZoom = clamp(this.vZoom * Math.exp(-dy / 150), 0.2, 40);
          this.dragY = e.clientY;
          this.invalidate();
        }
        return;
      }
      // Pixel-exact pan: whole bars go to `offset`, the remainder shifts the bars by `panPx`.
      const acc = this.panPx + (e.clientX - this.dragX);
      this.dragX = e.clientX;
      let dBars = Math.floor(acc / this.barW);
      let rest = acc - dBars * this.barW;
      // Past the live bar into the future space, down to the last render's limit.
      if (this.offset + dBars < this.minOffset) {
        dBars = this.minOffset - this.offset;
        rest = 0;
      }
      this.offset += dBars;
      this.panPx = rest;
      if (dy !== 0 && this.pxToScale > 0) {
        // Content follows the mouse: dragging down shows higher prices.
        this.vShift += dy * this.pxToScale * (this.invertScale ? -1 : 1);
        this.autoFit = false;
        this.dragY = e.clientY;
      }
      this.invalidate();
    });
    canvas.addEventListener('dblclick', (e) => {
      if (this.overTimeAxis(e.offsetX, e.offsetY)) {
        // Double-click the time scale: back to the default bar spacing only.
        this.barW = this.zoomKey === 'footprint' ? 110 : 9;
        this.panPx = 0;
        this.invalidate();
        return;
      }
      this.offset = 0;
      this.panPx = 0;
      this.vZoom = 1;
      this.vShift = 0;
      this.autoFit = false;
      this.invalidate();
    });
  }

  /** True over the time scale strip at the bottom (left of the price scale, outside the time-zone label). */
  private overTimeAxis(x: number, y: number): boolean {
    const c = this.canvas;
    if (!(y >= c.clientHeight - TIME_H && y <= c.clientHeight && x >= 0 && x < c.clientWidth - AXIS_W)) return false;
    const z = this.tzBox;
    return !(z && x >= z.x0 && x <= z.x1 && y >= z.y0 && y <= z.y1);
  }

  /** Registers a predicate that, while true, makes the chart's own drawing of `concept` yield. */
  claim(concept: 'vwap' | 'nodes' | 'footprint', owner: string, active: () => boolean): void {
    this.claims.set(`${concept}:${owner}`, active);
  }

  /** True when another layer currently draws `concept`. */
  claimed(concept: 'vwap' | 'nodes' | 'footprint'): boolean {
    for (const [k, f] of this.claims)
      if (k.startsWith(concept + ':')) {
        try {
          if (f()) return true;
        } catch {
          /* a broken predicate never hides the chart's own layer */
        }
      }
    return false;
  }

  /** Price text rounded to the instrument tick. */
  fmtPrice(p: number): string {
    return formatPrice(p, this.tick);
  }

  /** Requests a redraw (the render loop draws when app.dirty is set). */
  invalidate(): void {
    if (this.lastApp) this.lastApp.dirty = true;
    this.onInvalidate?.();
  }

  /** Series shown by the last render (for navigation / replay). */
  currentSeries(): readonly SeriesBar[] {
    return this.series;
  }

  /** Scrolls so the bar containing `ts` sits in the middle of the view. */
  scrollToTs(ts: number): void {
    const s = this.series;
    if (!s.length) return;
    const i = barIndexAt(s, ts, 0, s.length - 1) ?? 0;
    this.offset = Math.max(0, s.length - 1 - i - Math.floor(this.visibleCount / 2));
    this.panPx = 0;
    this.invalidate();
  }

  /** Back to the live edge with default zoom. */
  resetView(): void {
    this.offset = 0;
    this.panPx = 0;
    this.vShift = 0;
    this.barWByMode.footprint = 110;
    this.barWByMode.standard = 9;
    this.fpFallback = false;
    this.barW = this.barWByMode[this.zoomKey ?? 'standard'];
    this.vZoom = 1;
    this.autoFit = true;
    this.lockK = undefined;
    this.followMid = undefined;
    this.invalidate();
  }

  /** Builds (and caches) the displayed series for the current chart type. */
  private seriesFor(raw: FootprintBar[], tf: number): SeriesBar[] {
    const type = this.chartType;
    if (type !== 'heikinAshi' && !isPriceBased(type)) return raw as SeriesBar[];
    const lb = raw[raw.length - 1];
    const key = lb ? `${type}|${tf}|${raw.length}|${raw[0].start}|${lb.start}|${lb.open}|${lb.high}|${lb.low}|${lb.close}|${JSON.stringify(this.typeParams)}` : '';
    if (this.seriesCache?.key === key) return this.seriesCache.value;
    const value = raw.length ? buildSeries(type, raw, tf, this.typeParams) : [];
    this.seriesCache = { key, value };
    return value;
  }

  /** Glass sheen over the background, cached per canvas height (no per-frame gradient allocation). */
  private sheen?: { h: number; grad: CanvasGradient };

  render(app: OrderflowApp): void {
    this.lastApp = app;
    // A new instrument starts auto-fitted at the live edge: the vertical shift is in PRICE units, so a shift dragged
    // on one symbol put the next one's candles off-screen (e.g. R_75 at 39 950 shown on a 32 900–33 700 axis).
    // A timeframe change re-fits too: a pan sized for big higher-timeframe candles left small ones off-screen.
    // A plain reconnect on the same symbol and timeframe keeps the user's view.
    const instrument = app.feed ? `${app.feed.name}|${app.feed.symbol}|${app.cfg.timeframeMs}|${app.cfg.bars ? barSpecLabel(app.cfg.bars) : ''}` : '';
    if (instrument && instrument !== this.lastInstrument) {
      if (this.lastInstrument !== undefined) this.resetView();
      this.lastInstrument = instrument;
    }
    const t0 = performance.now();
    const dpr = window.devicePixelRatio || 1;
    const W = this.canvas.clientWidth;
    const H = this.canvas.clientHeight;
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) {
      this.canvas.width = Math.round(W * dpr);
      this.canvas.height = Math.round(H * dpr);
    }
    const g = this.ctx;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    panelFrame(W, H);
    g.fillStyle = C.bg;
    g.fillRect(0, 0, W, H);
    // Glass: a faint top highlight fading into a slightly deeper floor.
    if (!this.sheen || this.sheen.h !== H) {
      const grad = g.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, 'rgba(255,255,255,0.035)');
      grad.addColorStop(0.35, 'rgba(255,255,255,0.008)');
      grad.addColorStop(1, 'rgba(0,0,0,0.16)');
      this.sheen = { h: H, grad };
    }
    g.fillStyle = this.sheen.grad;
    g.fillRect(0, 0, W, H);

    const allRaw = app.fp?.bars ?? [];
    // Bar replay: only bars up to replayIndex exist, the last one possibly still forming (synthetic types are
    // rebuilt from revealed data only).
    const raw = revealedBars(allRaw, this.replayIndex, this.replayPartial);
    const tf = app.cfg.timeframeMs;
    const type = this.chartType;
    const priceBased = isPriceBased(type);
    // Footprint cells need wide bars; candles and the other chart types read best narrow. Each keeps its own
    // horizontal zoom, so a footprint visit no longer leaves candles stuck at ~10 bars per screen.
    if (this.opts.mode !== this.lastMode) {
      this.lastMode = this.opts.mode;
      this.fpFallback = false;
    }
    const zoomKey = this.opts.mode === 'footprint' && type === 'candles' && !this.fpFallback ? 'footprint' : 'standard';
    if (zoomKey !== this.zoomKey) {
      if (this.zoomKey) this.barWByMode[this.zoomKey] = this.barW;
      this.barW = this.barWByMode[zoomKey];
      this.zoomKey = zoomKey;
    }
    const bars = raw.length ? this.seriesFor(raw, tf) : [];
    this.series = bars;
    if (bars.length === 0) {
      // Animated glass card over the chart (src/ui/chartEmptyState.ts); gone once bars arrive.
      if (raw.length) setChartEmpty(this.canvas, 'sparse', `Not enough movement for ${type} bars. Lower the box / reversal size.`);
      else if (app.feed) setChartEmpty(this.canvas, 'waiting', app.status.state === 'live' ? '' : app.status.state);
      else setChartEmpty(this.canvas, 'nofeed');
      return;
    }
    setChartEmpty(this.canvas, null);
    /** Duration of displayed bar i (synthetic bars last until the next one starts). */
    const dur = (i: number): number => (priceBased && i + 1 < bars.length ? Math.max(1, bars[i + 1].start - bars[i].start) : isCalendarTf(tf) && !priceBased ? tfBarLength(bars[i].start, tf) : tf);

    const d = app.derived();
    const grid = app.grid;
    const profileW = this.opts.profile === 'off' ? 0 : Math.min(160, W * 0.14);
    const cvdH = this.opts.cvd && !priceBased ? Math.round(H * 0.2) : 0;
    const plotR = W - AXIS_W - profileW;
    const priceTop = 6;
    let lowerH = 0;
    try {
      lowerH = this.lowerPane && !priceBased ? Math.max(0, Math.round(this.lowerPane.height(H))) : 0;
    } catch {
      lowerH = 0;
    }
    const priceBottom = H - TIME_H - cvdH - (cvdH ? 6 : 0) - lowerH - (lowerH ? 6 : 0);
    const paneH = priceBottom - priceTop;

    // Visible bars.
    // The same right margin at the live edge and scrolled back: returning to the live bar no longer shifts every bar.
    this.padR = PAD_RIGHT + this.gutter + (this.bookmapView.on ? this.bookmapView.stripW : 0);
    const padR = this.padR;
    // Bookmap view: a strip right of the live bar for the current order book (COB) and session volume (SVP).
    this.bookmapStrip = this.bookmapView.on ? { x0: plotR - padR + PAD_RIGHT / 2, x1: plotR - padR + PAD_RIGHT / 2 + this.bookmapView.stripW } : { x0: 0, x1: 0 };
    const count = Math.max(1, Math.floor((plotR - padR) / this.barW));
    this.visibleCount = count;
    // Future space: `futureBars` empty slots after the live bar at the live edge (offset 0); dragging further left
    // (negative offset) shows more, keeping at least 5 real bars on screen.
    const maxFuture = Math.max(0, count - 5);
    const fb = Math.min(Math.max(0, Math.round(this.futureBars)), maxFuture);
    this.minOffset = fb - maxFuture;
    this.offset = Math.max(this.minOffset, Math.min(this.offset, Math.max(0, bars.length - 1)));
    /** The rightmost slot on screen (may be past the last bar = future). */
    const lastSlot = bars.length - 1 - (this.offset - fb);
    const last = Math.min(bars.length - 1, lastSlot);
    if (this.offset === 0 && this.panPx > 0 && this.dragX === undefined) this.panPx = 0;
    const panPx = Math.min(this.panPx, this.barW);
    const first = Math.max(0, Math.min(last, lastSlot - count + 1 - (panPx > 0 ? 1 : 0)));
    const xLeft = (i: number) => plotR - padR - (lastSlot - i + 1) * this.barW + panPx;

    // Compare symbols, normalised to the main close at the first bar where both exist.
    const cmpVals: Array<Array<number | undefined>> = [];
    const cmpPct: Array<Array<number | undefined>> = [];
    for (const c of this.compares) {
      const vals: Array<number | undefined> = [];
      const pct: Array<number | undefined> = [];
      let cBase: number | undefined;
      let mBase = 0;
      for (let i = first; i <= last; i++) {
        const v = c.closeAt(bars[i].start);
        if (v === undefined || !(v > 0)) {
          vals.push(undefined);
          pct.push(undefined);
          continue;
        }
        if (cBase === undefined) {
          cBase = v;
          mBase = bars[i].close;
        }
        vals.push((mBase * v) / cBase);
        pct.push((v / cBase - 1) * 100);
      }
      cmpVals.push(vals);
      cmpPct.push(pct);
    }

    // Price range (auto-fit + vertical zoom). Line-style charts fit the closes only.
    const closeOnly = type === 'line' || type === 'lineMarkers' || type === 'step' || type === 'area' || type === 'baseline' || type === 'columns';
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = first; i <= last; i++) {
      const pad = type === 'pnf' ? (bars[i].box ?? 0) / 2 : 0;
      lo = Math.min(lo, (closeOnly ? bars[i].close : bars[i].low) - pad);
      hi = Math.max(hi, (closeOnly ? bars[i].close : bars[i].high) + pad);
    }
    for (const vals of cmpVals)
      for (const v of vals)
        if (v !== undefined) {
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
    if (type === 'baseline' && this.typeParams.baseline !== undefined) {
      lo = Math.min(lo, this.typeParams.baseline);
      hi = Math.max(hi, this.typeParams.baseline);
    }
    // Steady auto-scale: keep the range in use while the visible bars still fit comfortably inside it, and ease to
    // a new one over a few frames instead of snapping (each tick / each new bar used to rescale the whole chart).
    // New highs / lows are always shown at once: the range never cuts a visible bar off.
    {
      const fk = `${type}|${grid.rowSize}|${this.scaleMode}|${bars[0]?.start ?? 0}`;
      if (fk !== this.fitKey || this.fitLo === undefined || this.fitHi === undefined || !Number.isFinite(lo) || !Number.isFinite(hi) || !Number.isFinite(this.fitLo) || !Number.isFinite(this.fitHi)) {
        this.fitKey = fk;
        this.fitLo = lo;
        this.fitHi = hi;
      } else {
        const span = Math.max(hi - lo, 1e-12);
        const cur = this.fitHi - this.fitLo;
        const fits = lo >= this.fitLo && hi <= this.fitHi && span >= 0.75 * cur;
        const tLo = fits ? this.fitLo : lo - span * 0.02;
        const tHi = fits ? this.fitHi : hi + span * 0.02;
        // A new high / low expands in one step to the padded range (no two-step jump); shrinking eases.
        let nLo = lo < this.fitLo ? tLo : Math.min(this.fitLo + (tLo - this.fitLo) * 0.35, lo);
        let nHi = hi > this.fitHi ? tHi : Math.max(this.fitHi + (tHi - this.fitHi) * 0.35, hi);
        if (Math.abs(nLo - tLo) <= span * 0.002 && Math.abs(nHi - tHi) <= span * 0.002) {
          nLo = tLo;
          nHi = tHi;
        } else this.invalidate();
        this.fitLo = nLo;
        this.fitHi = nHi;
      }
      lo = this.fitLo;
      hi = this.fitHi;
    }
    const minSpan = grid.rowSize * 12;
    if (hi - lo < minSpan) {
      const m = (hi + lo) / 2;
      lo = m - minSpan / 2;
      hi = m + minSpan / 2;
    }
    const footprintMode = this.opts.mode === 'footprint' && type === 'candles';
    // First footprint render: zoom until rows are readable (~13 px) instead of showing an unreadable cluster.
    // Stays on until the user zooms vertically, so it keeps up as the visible range grows.
    if (this.autoFit && footprintMode && !this.lockRatio) {
      const rowH0 = (grid.rowSize * paneH) / ((hi - lo) * 1.08);
      const want = rowH0 < 12 ? clamp(13 / rowH0, 1, 40) : 1;
      // Only re-zoom on a real change (> 15 %): recomputing it every tick as the range moved made the chart shake.
      if (Math.abs(want / this.vZoom - 1) > 0.15) this.vZoom = want;
      this.barW = Math.max(this.barW, 110);
    } else if (this.autoFit && !footprintMode && !this.lockRatio) this.vZoom = 1; // footprint zoom does not carry over
    // Scale space: ln(price) for log, price otherwise (percent / indexed are relabelings of price).
    const useLog = this.scaleMode === 'log' && lo > 0;
    const sf = useLog ? Math.log : (p: number) => p;
    const sfi = useLog ? Math.exp : (s: number) => s;
    const sLo = sf(lo);
    const sHi = sf(hi);
    // Zoomed in: follow the latest visible bar; zoomed out: centre on the visible range.
    const lastBar = bars[last];
    let half = (((sHi - sLo) / 2) * 1.08) / this.vZoom;
    let sMid: number;
    if (this.vZoom > 1.5) {
      // Keep the centre while the live bar stays in the middle 70 % of the view: re-centring on its mid every tick
      // made the whole chart shake with each price change.
      const bHi = sf(lastBar.high);
      const bLo = sf(lastBar.low);
      const f = this.followMid;
      if (f === undefined || this.followKey !== useLog || bHi > f + half * 0.92 || bLo < f - half * 0.92) this.followMid = (bHi + bLo) / 2;
      this.followKey = useLog;
      sMid = this.followMid!;
    } else {
      this.followMid = undefined;
      sMid = (sLo + sHi) / 2;
    }
    const lockKey = useLog ? 'log' : 'lin';
    if (this.lockRatio) {
      if (this.lockK === undefined || this.lockKey !== lockKey) {
        this.lockK = ((2 * half) / paneH) * this.barW;
        this.lockKey = lockKey;
      } else half = ((this.lockK / this.barW) * paneH) / 2;
    } else this.lockK = undefined;
    // Vertical pan from dragging (scale units: price, or ln(price) on a log scale).
    if (this.vShiftLog !== useLog) {
      this.vShift = 0;
      this.vShiftLog = useLog;
    }
    this.pxToScale = paneH > 0 ? (2 * half) / paneH : 0;
    const pMin = sfi(sMid + this.vShift - half);
    const pMax = sfi(sMid + this.vShift + half);
    this.viewRange = [pMin, pMax];
    const scale: PriceScale = priceScale({
      mode: useLog ? 'log' : this.scaleMode === 'log' ? 'auto' : this.scaleMode,
      pMin,
      pMax,
      top: priceTop,
      bottom: priceBottom,
      invert: this.invertScale,
      base: bars[first].close,
    });
    const y = scale.toY;
    const pMidAll = (pMin + pMax) / 2;
    const rowH = Math.abs(y(pMidAll + grid.rowSize / 2) - y(pMidAll - grid.rowSize / 2));
    // Footprint numbers need ~9 px rows; when rows are shorter the bar loop below merges several ticks per row,
    // so the wide footprint bars stay (no fall back to the candle width).

    // Per-frame label board + density, shared with every overlay layer through the transform.
    const tickKey = `${instrument}|${grid.rowSize}|${raw.length}`;
    if (tickKey !== this.tickKey) {
      this.tickKey = tickKey;
      this.tick = textTick(grid.rowSize, raw.slice(-300).flatMap((b) => [b.open, b.high, b.low, b.close]));
    }
    const liveBar = bars[bars.length - 1];
    const density = makeDensity(DENSITY[this.density] ?? DENSITY.normal, { refPrice: liveBar.close, span: Math.abs(pMax - pMin), lastTs: liveBar.start });
    const board = new LabelBoard({
      measure: (s) => {
        g.font = LABEL_FONT;
        return g.measureText(s).width;
      },
      toY: y,
      top: priceTop,
      bottom: priceBottom,
      right: plotR,
      tick: grid.rowSize,
      fmt: (p) => this.fmtPrice(p),
      maxPriceLabels: density.maxPriceLabels,
      maxInlineLabels: density.maxInlineLabels,
      prevColumn: this.prevColumn,
      prevInline: this.prevInline,
    });
    board.live(liveBar.close);
    const fp = (p: number) => this.fmtPrice(p);

    g.save();
    g.beginPath();
    g.rect(0, 0, plotR, priceBottom);
    g.clip();

    const ticks = scale.ticks();
    this.drawGrid(g, ticks, y, plotR);
    this.drawWatermark(g, app, plotR, priceTop, priceBottom);
    if (priceBased) {
      // Heatmap / index-based layers assume time-linear x; skipped for price-based series.
    } else if (this.opts.heatmap && app.heatHi?.changeCount) {
      // Tick-by-tick heatmap: exact time-weighted liquidity per pixel column (+ trade dots, best bid/ask).
      const rs = grid.rowSize;
      const rowHi = grid.row(pMax) + 1;
      const rowLo = grid.row(pMin) - 1;
      // Bars are index-based (closed sessions / weekends / halts take no space): one linear time run per
      // contiguous stretch of bars. y is the chart's own price scale (log and/or inverted).
      const segments = heatSegments(first, last, (i) => bars[i].start, (i) => barAfter(bars[i].start, tf), xLeft, this.barW);
      this.heatLayer.draw(
        g,
        app.heatHi,
        {
          t0: bars[first].start,
          t1: barAfter(bars[last].start, app.cfg.timeframeMs),
          x0: xLeft(first),
          x1: xLeft(last) + this.barW,
          rowLo,
          rowHi,
          yTop: y(grid.price(rowHi) + rs / 2),
          yBottom: y(grid.price(rowLo) - rs / 2),
          pToY: y,
          segments,
        },
        {
          mode: 'avg',
          showTrades: this.opts.mode === 'candles' || this.bookmapView.on,
          showBbo: true,
          ...this.heatOpts,
          ...(this.bookmapView.on ? { maxDotRadius: 14 } : {}),
        },
      );
    } else if (this.opts.heatmap && app.heatmap.columns.length) this.drawHeatmap(g, app, first, last, xLeft, plotR, y, scale.fromY);

    // Transform for mouse tools, the underlay and the custom overlay layer (built before the bars so the underlay
    // can draw behind them).
    const xToIndex = (x: number) => clamp(Math.floor(first + (x - xLeft(first)) / this.barW), 0, bars.length - 1);
    this.transform = {
      plotRight: plotR,
      priceBottom,
      tsToX: (ts) => {
        const i = barIndexAt(bars, ts, 0, bars.length - 1);
        if (i === undefined) return xLeft(0) - ((bars[0].start - ts) / tf) * this.barW;
        const f = (ts - bars[i].start) / dur(i);
        return xLeft(i) + (priceBased && i < bars.length - 1 ? Math.min(1, f) : f) * this.barW;
      },
      xToTs: (x) => {
        const fi = first + (x - xLeft(first)) / this.barW;
        const i = Math.max(0, Math.min(bars.length - 1, Math.floor(fi)));
        return bars[i].start + (fi - i) * dur(i);
      },
      pToY: y,
      yToP: scale.fromY,
      barIndexToX: (i) => xLeft(i) + this.barW / 2,
      first,
      last,
      msPerPx: tf / this.barW,
      pricePerPx: (pMax - pMin) / paneH,
      priceTop,
      barW: this.barW,
      series: bars,
      chartType: type,
      priceBased,
      scaleMode: scale.mode,
      invertScale: this.invertScale,
      displayPrice: scale.display,
      xToIndex,
      labels: board,
      density,
      tick: this.tick,
      fmtPrice: fp,
      lastPrice: liveBar.close,
    };
    // Background layers (e.g. Pulse V2 heat zones): above the grid / heatmap, under everything else.
    if (!this.hideOverlays && this.underlay) {
      g.save();
      try {
        this.underlay(g, this.transform);
      } catch (e) {
        if (!this.underlayErr) console.error('chart underlay failed', (this.underlayErr = e));
      } finally {
        g.restore();
      }
    }

    // Session value area + HVN/LVN bands.
    if (d.va) {
      g.fillStyle = C.va;
      const top = y(grid.price(d.va.vah) + grid.rowSize / 2);
      g.fillRect(0, top, plotR, y(grid.price(d.va.val) - grid.rowSize / 2) - top);
    }
    // Generic HVN/LVN bands yield when the HVN suite / HVN Profile draws the same nodes.
    const showNodes = this.opts.nodes && !this.claimed('nodes');
    if (showNodes) {
      for (const n of d.nodes) {
        if (n.kind === 'HVN') {
          const top = y(grid.price(n.to) + grid.rowSize / 2);
          g.fillStyle = C.hvn;
          g.fillRect(0, top, plotR, y(grid.price(n.from) - grid.rowSize / 2) - top);
        } else {
          g.strokeStyle = C.lvn;
          g.globalAlpha = 0.6;
          g.setLineDash([4, 4]);
          hline(g, Math.round(y(grid.price(n.row))) + 0.5, 0, plotR);
          g.setLineDash([]);
          g.globalAlpha = 1;
        }
      }
    }

    if (!priceBased) this.drawStrategyContext(g, app, first, xLeft, plotR, y, board);

    // Bars.
    // Zoomed out, price rows get too short for numbers: merge k rows per cell (1, 2, 3, 5, 10, 20, 50… ticks) so a
    // footprint cell stays ≥ 9 px (cluster cells ≥ 3 px) instead of turning every bar into an unreadable stripe.
    const mergeFor = (minPx: number) => {
      if (rowH >= minPx || rowH <= 0) return 1;
      const need = minPx / rowH;
      return [2, 3, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000].find((k) => k >= need) ?? Math.ceil(need);
    };
    const kFp = mergeFor(9);
    const footprint = footprintMode && this.barW >= 46 && rowH * kFp >= 9 && kFp <= 1000;
    const kCl = footprint ? kFp : mergeFor(3);
    const cluster = footprintMode && !footprint && this.barW >= 5;
    // A footprint indicator (Print Pro) that draws its own columns and candle lines owns the bar area.
    if (!priceBased && this.claimed('footprint')) {
      // nothing: the claiming layer draws the bars
    } else if (footprint || cluster) {
      const k = footprint ? kFp : kCl;
      const rs = grid.rowSize * k;
      // Merged row m covers rows m·k … m·k + k − 1; its centre price keeps the cell edges on the tick grid.
      const price = (m: number) => grid.price(m * k) + ((k - 1) * grid.rowSize) / 2;
      for (let i = first; i <= last; i++) {
        const b = raw[i];
        const x = xLeft(i);
        // Candle-history bars have no real per-price buy/sell split (volume is spread evenly): show them as candles
        // marked ≈ instead of made-up cells. Bars built from real trades get the full footprint.
        if (b.approx) {
          this.drawApproxBar(g, b, x, y);
          continue;
        }
        const mb = k === 1 ? b : mergeLevels(b, k);
        if (footprint) this.drawFootprint(g, mb, x, y, rowH * k, price, rs);
        else this.drawCluster(g, mb, x, y, rowH * k, price, rs);
      }
      if (k > 1) {
        g.font = '10px system-ui, sans-serif';
        g.fillStyle = C.text;
        g.textAlign = 'left';
        g.textBaseline = 'bottom';
        g.fillText(`Footprint: ${k} ticks / row (zoom in for single ticks)`, 8, priceBottom - 4);
      }
    } else if (!this.bookmapView.on || this.bookmapView.candles) this.drawSeries(g, bars, first, last, xLeft, y, priceTop, priceBottom);

    // Absorption markers.
    for (const a of priceBased ? [] : app.absorptions) {
      const i = barIndexAt(bars, a.barStart, first, last);
      if (i === undefined) continue;
      const b = bars[i];
      const cx = xLeft(i) + this.barW / 2;
      const s = 5 + a.score * 5;
      g.fillStyle = a.bias === 'bullish' ? C.absBull : C.absBear;
      g.beginPath();
      if (a.bias === 'bullish') {
        const yy = y(b.low) + 8;
        g.moveTo(cx, yy);
        g.lineTo(cx - s, yy + s * 1.4);
        g.lineTo(cx + s, yy + s * 1.4);
      } else {
        const yy = y(b.high) - 8;
        g.moveTo(cx, yy);
        g.lineTo(cx - s, yy - s * 1.4);
        g.lineTo(cx + s, yy - s * 1.4);
      }
      g.closePath();
      g.fill();
      if (a.source === 'book') {
        g.strokeStyle = '#fff';
        g.stroke();
      }
    }

    // Delta divergences: a CVD concept, so only with the CVD pane on; thin, and only the most recent few.
    if (cvdH && !priceBased) {
      const divs = d.divergences.filter((dv) => dv.from >= first && dv.to <= last).slice(-density.maxDivergences);
      g.strokeStyle = C.div;
      g.globalAlpha = 0.7;
      g.lineWidth = 1;
      for (const dv of divs) {
        const bear = dv.kind === 'bearish';
        const p1 = bear ? bars[dv.from].high : bars[dv.from].low;
        const p2 = bear ? bars[dv.to].high : bars[dv.to].low;
        const off = bear ? -4 : 4;
        g.beginPath();
        g.moveTo(xLeft(dv.from) + this.barW / 2, y(p1) + off);
        g.lineTo(xLeft(dv.to) + this.barW / 2, y(p2) + off);
        g.stroke();
        board.text({ x: xLeft(dv.to) + this.barW / 2 + 4, y: y(p2) + off * 3, text: bear ? 'Δdiv ▼' : 'Δdiv ▲', color: C.div, priority: LP.marker, baseline: 'middle' });
      }
      g.globalAlpha = 1;
    }

    const xAt = (ts: number): number | undefined => {
      const i = barIndexAt(bars, ts, first, last);
      if (i === undefined) return undefined;
      const f = (ts - bars[i].start) / dur(i);
      // Past the last visible bar (future bars during replay, or off-screen right): not drawn.
      if (i === last && f >= 1) return undefined;
      return xLeft(i) + Math.min(1, f) * this.barW;
    };
    // Session VWAP yields to Multi VWAP / VWAP trend when those draw the session VWAP themselves.
    if (this.opts.vwap && !priceBased && !this.claimed('vwap')) this.drawVwap(g, d.vwap, first, last, xLeft, y, board);

    // Large prints / sweeps: bubble area ∝ size multiple. Thinned like the suite's big prints: biggest first,
    // a bubble mostly covered by one already kept is skipped, at most density.maxPrints.
    if (this.opts.prints) {
      const kept: Array<{ x: number; y: number; r: number; p: (typeof app.largePrints)[number] }> = [];
      const cands = app.largePrints
        .map((p) => ({ p, x: xAt(p.ts) }))
        .filter((c): c is { p: (typeof app.largePrints)[number]; x: number } => c.x !== undefined)
        .sort((a, b) => b.p.multiple - a.p.multiple);
      for (const c of cands) {
        if (kept.length >= density.maxPrints) break;
        const yy = y(c.p.price);
        const r = Math.min(18, 3 + 2 * Math.sqrt(c.p.multiple));
        if (kept.some((k) => Math.hypot(k.x - c.x, k.y - yy) < (k.r + r) * 0.75 * density.printThin)) continue;
        kept.push({ x: c.x, y: yy, r, p: c.p });
      }
      for (const { x, r, p } of kept) {
        g.beginPath();
        g.arc(x, y(p.price), r, 0, Math.PI * 2);
        g.fillStyle = p.side === 'buy' ? 'rgba(43,217,159,0.35)' : 'rgba(255,93,115,0.35)';
        g.fill();
        g.strokeStyle = p.sweep ? '#ffffff' : p.side === 'buy' ? C.buy : C.sell;
        g.lineWidth = p.sweep ? 1.5 : 1;
        g.stroke();
      }
      g.lineWidth = 1;
    }

    // Liquidations: diamonds (orange = longs flushed, violet = shorts squeezed), size ∝ log notional.
    if (this.opts.liqs) {
      for (const l of app.liquidations) {
        const x = xAt(l.ts);
        if (x === undefined) continue;
        const s = Math.min(12, 2 + Math.log10(Math.max(10, l.usd)) * 1.5);
        const yy = y(l.price);
        g.fillStyle = l.liquidated === 'longs' ? '#ff9800' : '#b388ff';
        g.beginPath();
        g.moveTo(x, yy - s);
        g.lineTo(x + s, yy);
        g.lineTo(x, yy + s);
        g.lineTo(x - s, yy);
        g.closePath();
        g.fill();
      }
    }

    // Estimated liquidation clusters (labelled model output).
    if (this.liqRows?.length) {
      const max = maxOf(this.liqRows.map((r) => r.total));
      const hRow = Math.max(2, rowH);
      for (const r of this.liqRows) {
        const yy = y(r.price);
        if (yy < priceTop || yy > priceBottom) continue;
        const w = 60 * (r.total / max);
        g.fillStyle = r.longUsd >= r.shortUsd ? 'rgba(255,152,0,0.55)' : 'rgba(179,136,255,0.55)';
        g.fillRect(0, yy - hRow / 2, w, hRow);
      }
      board.text({ x: 4, y: priceBottom - 6, text: 'Liq levels: ESTIMATE (model)', color: C.text, priority: LP.key, bg: true });
    }

    // Vertical event markers (only within the loaded bar range): thin and quiet, label rotated along the line.
    const markers = this.timeMarkers?.() ?? [];
    if (markers.length) {
      const t0 = bars[first].start;
      const t1 = bars[last].start + dur(last);
      g.font = LABEL_FONT;
      g.lineWidth = 1;
      for (const m of markers) {
        if (m.ts < t0 || m.ts > t1) continue;
        const x0 = xAt(m.ts);
        if (x0 === undefined) continue;
        const x = Math.round(x0) + 0.5;
        g.strokeStyle = g.fillStyle = m.color;
        g.globalAlpha = 0.45;
        g.setLineDash([1, 3]);
        g.beginPath();
        g.moveTo(x, priceTop);
        g.lineTo(x, priceBottom);
        g.stroke();
        g.setLineDash([]);
        g.globalAlpha = 0.75;
        g.save();
        g.translate(x + 3, priceTop + 4);
        g.rotate(Math.PI / 2);
        g.fillText(m.label, 0, 0);
        g.restore();
        g.globalAlpha = 1;
      }
    }

    // Lines from other modules (manual ATM position, GEX walls…): line here, label in the right column.
    for (const l of this.extraLines?.() ?? []) {
      g.strokeStyle = l.color;
      g.setLineDash([8, 3]);
      hline(g, Math.round(y(l.price)) + 0.5, 0, plotR);
      g.setLineDash([]);
      board.price({ price: l.price, text: l.label, color: l.color, priority: LP.key, showPrice: false });
    }

    // Plugin / Python overlays. Dots always; text through the label board (newest first, skipped on overlap).
    const plugMarks = app.plugins.markers;
    for (let i = plugMarks.length - 1; i >= 0; i--) {
      const m = plugMarks[i];
      if (!this.opts.detMarks && m.source === 'detectors') continue;
      const x = xAt(m.ts);
      if (x === undefined) continue;
      const my = y(m.price);
      g.fillStyle = m.color;
      g.beginPath();
      g.arc(x, my, 4, 0, Math.PI * 2);
      g.fill();
      if (!m.label || !this.opts.markLabels) continue;
      // Queued newest first; equal priorities resolve in queue order, so newer labels win a collision.
      board.text({ x: x + 6, y: my - 4, text: m.label, color: m.color, priority: LP.marker });
    }
    for (const l of app.plugins.allLines()) {
      g.strokeStyle = l.color;
      g.setLineDash([3, 3]);
      hline(g, Math.round(y(l.price)) + 0.5, 0, plotR);
      g.setLineDash([]);
      if (l.label) board.price({ price: l.price, text: l.label, color: l.color, priority: LP.other });
    }

    // Position lines (labels: top priority in the column).
    const pos = app.broker.position;
    if (pos) {
      const line = (p: number, color: string, label: string) => {
        g.strokeStyle = color;
        g.setLineDash([6, 3]);
        hline(g, Math.round(y(p)) + 0.5, 0, plotR);
        g.setLineDash([]);
        board.price({ price: p, text: label, color, priority: LP.position });
      };
      line(pos.entry, C.entry, `${pos.side.toUpperCase()} ${pos.qty} @`);
      line(pos.stop, C.stop, 'STOP');
      if (pos.target !== undefined) line(pos.target, C.target, 'TARGET');
    }

    // Compare symbols (% lines mapped onto the main price axis).
    const CMP_COLORS = ['#ffb74d', '#4fc3f7', '#ba68c8', '#aed581', '#f06292'];
    this.compares.forEach((c, k) => {
      const vals = cmpVals[k];
      g.strokeStyle = c.color || CMP_COLORS[k % CMP_COLORS.length];
      g.lineWidth = 1.5;
      g.beginPath();
      let pen = false;
      for (let i = first; i <= last; i++) {
        const v = vals[i - first];
        if (v === undefined) {
          pen = false;
          continue;
        }
        const px = xLeft(i) + this.barW / 2;
        if (pen) g.lineTo(px, y(v));
        else g.moveTo(px, y(v));
        pen = true;
      }
      g.stroke();
      g.lineWidth = 1;
    });

    if (!this.hideOverlays) this.overlay?.(g, this.transform!);
    // Every queued label (chart + overlays) is laid out and painted once, on top.
    board.flush(g);
    panelDecorate(g);
    this.prevColumn = board.shownColumn;
    this.prevInline = board.shownInline;
    // Next frame reserves a gutter for the label column (hysteresis so bars don't jitter).
    const want = board.columnWidth > 0 ? Math.min(160, Math.ceil((board.columnWidth + 6) / 8) * 8) : 0;
    // Grow at once (labels must fit); shrink only after ~1 s of needing less, so labels that come and go no longer
    // push every bar sideways and back.
    if (want > this.gutter) {
      this.gutter = want;
      this.gutterShrink = 0;
      this.invalidate();
    } else if (want <= this.gutter - 8) {
      if (++this.gutterShrink > 60) {
        this.gutter = want;
        this.gutterShrink = 0;
      }
      this.invalidate();
    } else this.gutterShrink = 0;

    // Last price: a soft glow line across the plot in the live bar's colour.
    {
      const ly = Math.round(y(liveBar.close)) + 0.5;
      if (ly >= priceTop && ly <= priceBottom) {
        g.save();
        g.strokeStyle = liveBar.close >= liveBar.open ? C.up : C.down;
        g.globalAlpha = 0.16;
        g.lineWidth = 3;
        hline(g, ly, 0, plotR);
        g.globalAlpha = 0.75;
        g.lineWidth = 1;
        g.setLineDash([1, 3]);
        hline(g, ly, 0, plotR);
        g.restore();
      }
    }
    // Crosshair (snapped to the bar centre; magnet also snaps to the nearest O/H/L/C).
    const m = this.mouse;
    const inPlot = !!m && m.x >= 0 && m.x < plotR && m.y >= priceTop && m.y <= priceBottom;
    const hov = inPlot ? clamp(xToIndex(m!.x), first, last) : undefined;
    // Crosshair sync: report our hovered time; draw the other chart's time when the mouse is elsewhere.
    const curTs = hov !== undefined ? bars[hov]?.start : undefined;
    if (curTs !== this.lastCursorTs) {
      this.lastCursorTs = curTs;
      this.onCursorTs?.(curTs);
    }
    if (hov === undefined && this.syncCursorTs !== undefined && !priceBased) {
      const si = barIndexAt(bars, this.syncCursorTs, first, last);
      if (si !== undefined) {
        const sx = Math.round(xLeft(si) + this.barW / 2) + 0.5;
        g.strokeStyle = 'rgba(242,183,5,0.55)';
        g.setLineDash([3, 3]);
        g.beginPath();
        g.moveTo(sx, priceTop);
        g.lineTo(sx, priceBottom);
        g.stroke();
        g.setLineDash([]);
      }
    }
    // Replay practice position: entry line(s) with a label at the right edge.
    if (this.replayIndex !== undefined && this.replayLines.length) {
      g.font = '10px system-ui, sans-serif';
      for (const ln of this.replayLines) {
        const ly = Math.round(y(ln.price)) + 0.5;
        if (!(ly >= priceTop && ly <= priceBottom)) continue;
        g.strokeStyle = ln.color;
        g.setLineDash([6, 3]);
        g.beginPath();
        g.moveTo(0, ly);
        g.lineTo(plotR, ly);
        g.stroke();
        g.setLineDash([]);
        const tw = g.measureText(ln.label).width + 10;
        g.fillStyle = ln.color;
        g.fillRect(plotR - tw - 4, ly - 8, tw, 16);
        g.fillStyle = '#0b1018';
        g.fillText(ln.label, plotR - tw + 1, ly + 4);
      }
    }
    // Picking the replay start: everything right of the cursor is "the future" (TradingView's shaded area).
    if (this.pickHandler && inPlot && hov !== undefined) {
      const fx = Math.round(xLeft(hov) + this.barW);
      g.fillStyle = 'rgba(66,165,245,0.10)';
      g.fillRect(fx, priceTop, Math.max(0, plotR - fx), priceBottom - priceTop);
    }
    let cross: { x: number; y: number } | undefined;
    if (inPlot && hov !== undefined && (this.crosshair !== 'off' || this.pickHandler)) {
      const b = bars[hov];
      let cy = m!.y;
      if (this.crosshair === 'magnet') {
        cy = [b.open, b.high, b.low, b.close].map(y).reduce((best, v) => (Math.abs(v - m!.y) < Math.abs(best - m!.y) ? v : best));
      }
      const cx = Math.round(xLeft(hov) + this.barW / 2) + 0.5;
      cross = { x: cx, y: cy };
      g.strokeStyle = this.pickHandler ? '#42a5f5' : 'rgba(205,214,232,0.38)';
      g.setLineDash(this.pickHandler ? [] : this.crosshair === 'dot' ? [1, 3] : [3, 4]);
      g.beginPath();
      g.moveTo(cx, priceTop);
      g.lineTo(cx, priceBottom);
      if (!this.pickHandler) {
        g.moveTo(0, Math.round(cy) + 0.5);
        g.lineTo(plotR, Math.round(cy) + 0.5);
      }
      g.stroke();
      g.setLineDash([]);
      if (this.crosshair === 'dot' || this.crosshair === 'magnet') {
        g.fillStyle = '#f1e6d6';
        g.beginPath();
        g.arc(cx, cy, 3, 0, Math.PI * 2);
        g.fill();
      }
      if (this.pickHandler) {
        g.fillStyle = '#42a5f5';
        g.font = '11px system-ui, sans-serif';
        g.fillText('Click to start replay here', cx + 6, priceBottom - 10);
      }
    }
    g.restore();

    if (profileW > 0) this.drawProfile(g, app, plotR, profileW, priceTop, priceBottom, y, rowH);
    this.drawPriceAxis(g, W, scale, ticks, priceBottom, liveBar.close, liveBar.close >= liveBar.open);
    if (this.axisLayer && this.transform && !this.hideOverlays) {
      g.save();
      try {
        g.beginPath();
        g.rect(W - AXIS_W, priceTop, AXIS_W, priceBottom - priceTop);
        g.clip();
        this.axisLayer(g, this.transform, W - AXIS_W, AXIS_W);
      } catch (e) {
        if (!this.axisErr) console.error('chart axis layer failed', (this.axisErr = e));
      } finally {
        g.restore();
      }
    }
    if (cvdH) this.drawCvd(g, app, first, last, xLeft, plotR, H - TIME_H - cvdH, H - TIME_H);
    if (lowerH && this.lowerPane) {
      const lt = priceBottom + 6;
      const lm = this.mouse;
      const overPlot = !!lm && lm.x >= 0 && lm.x < plotR && lm.y >= priceTop && lm.y <= lt + lowerH;
      g.save();
      try {
        this.lowerPane.draw(g, {
          bars,
          first,
          last,
          xLeft,
          barW: this.barW,
          plotR,
          top: lt,
          bottom: lt + lowerH,
          hover: overPlot ? clamp(xToIndex(lm!.x), first, last) : undefined,
          mouse: overPlot && lm!.y >= lt ? lm : undefined,
        });
      } catch (e) {
        if (!this.lowerErr) console.error('chart lower pane failed', (this.lowerErr = e));
      } finally {
        g.restore();
      }
    }

    // Time axis (dates once the view spans more than a day or the bars are daily), in the chart's display zone.
    const tz = chartTz(this.displayTz);
    const showDate = tf >= 86_400_000 || bars[last].start - bars[first].start > 86_400_000;
    // Time-axis band: a hairline separator and a whisper of glass.
    g.fillStyle = 'rgba(255,255,255,0.018)';
    g.fillRect(0, H - TIME_H, W - AXIS_W, TIME_H);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fillRect(0, H - TIME_H, W - AXIS_W, 1);
    g.fillStyle = C.text;
    g.font = AXIS_FONT;
    const every = Math.max(1, Math.ceil((showDate ? 90 : 70) / this.barW));
    // Real bars, then the future slots (live bar's open + k × timeframe; time-based bars only).
    const lastI = bars.length - 1;
    const slotEnd = priceBased ? last : lastSlot;
    for (let i = first; i <= slotEnd; i++) {
      if (i % every) continue;
      let ts = bars[Math.min(i, lastI)].start;
      if (i > lastI) {
        if (isCalendarTf(tf)) for (let k = lastI; k < i; k++) ts = barAfter(ts, tf);
        else ts += (i - lastI) * tf;
      }
      // 1W / 1M bars start at 00:00 UTC: label them by their UTC date ("Mar '25" / "03 Mar '25"), not the display zone.
      g.fillText(isCalendarTf(tf) && !priceBased ? calendarLabel(ts, tf) : timeLabel(ts, tz, showDate, tf < 60_000 && !showDate), xLeft(i) + 2, H - 7);
    }
    // The zone at the right end of the time axis (under the price scale), e.g. "UTC+1 ▾" — click for the dropdown.
    {
      const zl = `${tzShort(tz)} ▾`;
      g.save();
      g.font = `600 10px ${UI_FONT}`;
      const w = Math.min(AXIS_W - 4, g.measureText(zl).width + 12);
      const x0 = W - AXIS_W + (AXIS_W - w) / 2, y0 = H - TIME_H + 2;
      glassTag(g, x0, y0, w, TIME_H - 4, 'rgba(255,255,255,0.05)');
      g.fillStyle = C.textBright;
      g.textAlign = 'center';
      g.fillText(zl, x0 + w / 2, H - 7);
      g.restore();
      this.tzBox = { x0, x1: x0 + w, y0, y1: H };
    }

    // Crosshair axis labels.
    if (cross && hov !== undefined && !this.pickHandler) {
      g.font = `500 10px ${UI_FONT}`;
      const pl = scale.label(scale.fromY(cross.y));
      glassTag(g, W - AXIS_W + 1, cross.y - 8, AXIS_W - 3, 16);
      g.fillStyle = C.textBright;
      g.fillText(pl, W - AXIS_W + 6, cross.y + 4);
      const tl = timeLabel(bars[hov].start, tz, true, tf < 60_000);
      const tw = g.measureText(tl).width + 12;
      const tx = clamp(cross.x - tw / 2, 0, plotR - tw);
      glassTag(g, tx, H - TIME_H + 2, tw, TIME_H - 4);
      g.fillStyle = C.textBright;
      g.fillText(tl, tx + 6, H - 7);
    }

    if (this.legend) this.drawLegend(g, app, bars, hov ?? last, cmpPct, hov === undefined ? last - first : hov - first);
    this.drawScaleButtons(g, W, priceBottom);
    this.lastRenderMs = performance.now() - t0;
  }

  /** Top-left legend: symbol · timeframe · type · OHLC · change % · volume, plus compare lines. */
  private drawLegend(g: CanvasRenderingContext2D, app: OrderflowApp, bars: readonly SeriesBar[], i: number, cmpPct: Array<Array<number | undefined>>, ci: number): void {
    const b = bars[i];
    const prev = i > 0 ? bars[i - 1].close : b.open;
    const chg = prev ? ((b.close - prev) / prev) * 100 : 0;
    const up = b.close >= b.open;
    const typeName = this.chartType === 'candles' ? (this.opts.mode === 'footprint' ? 'Footprint' : 'Candles') : this.chartType;
    const parts: Array<[string, string]> = [
      [`${this.feedLabel(app)} · ${app.cfg.bars ? barSpecLabel({ ...app.cfg.bars, size: app.fp?.barSize ?? 0 }) : tfLabel(app.cfg.timeframeMs)} · ${typeName}${this.replayIndex !== undefined ? ' · REPLAY' : ''}  `, C.textBright],
      ['O ', C.text],
      [`${this.fmtPrice(b.open)} `, up ? C.up : C.down],
      ['H ', C.text],
      [`${this.fmtPrice(b.high)} `, up ? C.up : C.down],
      ['L ', C.text],
      [`${this.fmtPrice(b.low)} `, up ? C.up : C.down],
      ['C ', C.text],
      [`${this.fmtPrice(b.close)} `, up ? C.up : C.down],
      [`${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%  `, chg >= 0 ? C.up : C.down],
      ['Vol ', C.text],
      [compact(b.volume), C.textBright],
    ];
    // "▾" after the symbol: clicking the symbol part opens the market / symbol dropdown (legendPickerMount).
    parts[0][0] = parts[0][0].replace(' · ', ' ▾ · ');
    g.font = `500 11px ${UI_FONT}`;
    let w = 0;
    for (const [t] of parts) w += g.measureText(t).width;
    const lines = 1 + this.compares.length;
    // Frosted card: translucent fill, soft drop shadow, hairline rim and a top highlight.
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.45)';
    g.shadowBlur = 14;
    g.shadowOffsetY = 3;
    rrect(g, 4, 4, w + 12, 16 * lines + 4, 6);
    g.fillStyle = 'rgba(16,21,32,0.66)';
    g.fill();
    g.restore();
    g.strokeStyle = 'rgba(255,255,255,0.10)';
    g.lineWidth = 1;
    rrect(g, 4.5, 4.5, w + 11, 16 * lines + 3, 6);
    g.stroke();
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fillRect(9, 5, w + 2, 1);
    let x = 10;
    this.legendBox = { x0: 6, x1: 10 + g.measureText(parts[0][0]).width, y0: 4, y1: 21 };
    for (const [t, c] of parts) {
      g.fillStyle = c;
      g.fillText(t, x, 17);
      x += g.measureText(t).width;
    }
    this.compares.forEach((c, k) => {
      const v = cmpPct[k]?.[ci];
      g.fillStyle = c.color;
      g.fillText(`${c.label}  ${v === undefined ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`}`, 10, 17 + 16 * (k + 1));
    });
  }

  /** A · L · % buttons at the bottom-right corner of the price axis. */
  private drawScaleButtons(g: CanvasRenderingContext2D, W: number, bottom: number): void {
    const defs: Array<[string, ScaleMode]> = [
      ['A', 'auto'],
      ['L', 'log'],
      ['%', 'percent'],
    ];
    const bw = 20;
    const bh = 16;
    const y0 = bottom - bh - 3;
    this.scaleBtns = [];
    g.font = `600 10px ${UI_FONT}`;
    g.textAlign = 'center';
    defs.forEach(([label, mode], k) => {
      const x = W - AXIS_W + 4 + k * (bw + 2);
      const on = this.scaleMode === mode || (mode === 'percent' && this.scaleMode === 'indexed');
      glassTag(g, x, y0, bw, bh, on ? 'rgba(41,121,255,0.82)' : 'rgba(255,255,255,0.045)');
      g.fillStyle = on ? '#fff' : C.text;
      g.fillText(mode === 'percent' && this.scaleMode === 'indexed' ? '100' : label, x + bw / 2, y0 + 12);
      this.scaleBtns.push({ x, y: y0, w: bw, h: bh, mode });
    });
    if (this.invertScale || this.lockRatio) {
      g.fillStyle = C.text;
      g.font = '9px system-ui, sans-serif';
      g.fillText(`${this.invertScale ? 'INV ' : ''}${this.lockRatio ? 'LOCK' : ''}`.trim(), W - AXIS_W / 2, y0 - 4);
    }
    g.textAlign = 'left';
  }

  /** Every non-footprint chart type. */
  private drawSeries(
    g: CanvasRenderingContext2D,
    bars: readonly SeriesBar[],
    first: number,
    last: number,
    xLeft: (i: number) => number,
    y: (p: number) => number,
    top: number,
    bottom: number,
  ): void {
    const bw = this.barW;
    const cx = (i: number) => Math.round(xLeft(i) + bw / 2) + 0.5;
    const type = this.chartType;
    const linePath = (step: boolean) => {
      g.beginPath();
      for (let i = first; i <= last; i++) {
        const py = y(bars[i].close);
        if (i === first) g.moveTo(step ? xLeft(i) : cx(i), py);
        else if (step) {
          g.lineTo(xLeft(i), y(bars[i - 1].close));
          g.lineTo(xLeft(i), py);
        } else g.lineTo(cx(i), py);
        if (step) g.lineTo(xLeft(i) + bw, py);
      }
    };
    switch (type) {
      case 'line':
      case 'lineMarkers':
      case 'step': {
        g.strokeStyle = '#42a5f5';
        g.lineWidth = 1.5;
        linePath(type === 'step');
        g.stroke();
        g.lineWidth = 1;
        if (type === 'lineMarkers') {
          g.fillStyle = '#42a5f5';
          const r = clamp(bw * 0.18, 1.5, 3.5);
          for (let i = first; i <= last; i++) {
            g.beginPath();
            g.arc(cx(i), y(bars[i].close), r, 0, Math.PI * 2);
            g.fill();
          }
        }
        return;
      }
      case 'area': {
        linePath(false);
        g.lineTo(cx(last), bottom);
        g.lineTo(cx(first), bottom);
        g.closePath();
        const grad = g.createLinearGradient(0, top, 0, bottom);
        grad.addColorStop(0, 'rgba(66,165,245,0.40)');
        grad.addColorStop(1, 'rgba(66,165,245,0.02)');
        g.fillStyle = grad;
        g.fill();
        g.strokeStyle = '#42a5f5';
        g.lineWidth = 1.5;
        linePath(false);
        g.stroke();
        g.lineWidth = 1;
        return;
      }
      case 'baseline': {
        const base = this.typeParams.baseline ?? bars[first].close;
        const yb = y(base);
        const aboveTop = Math.min(top, bottom);
        for (const [above, fill, stroke] of [
          [true, 'rgba(38,166,154,0.25)', C.up],
          [false, 'rgba(239,83,80,0.25)', C.down],
        ] as const) {
          g.save();
          g.beginPath();
          // "Above" = higher price, which is up on screen unless the scale is inverted.
          const upScreen = above !== this.invertScale;
          if (upScreen) g.rect(0, aboveTop - 1000, 1e5, yb - aboveTop + 1000);
          else g.rect(0, yb, 1e5, 1e5);
          g.clip();
          linePath(false);
          g.lineTo(cx(last), yb);
          g.lineTo(cx(first), yb);
          g.closePath();
          g.fillStyle = fill;
          g.fill();
          g.strokeStyle = stroke;
          g.lineWidth = 1.5;
          linePath(false);
          g.stroke();
          g.restore();
        }
        g.strokeStyle = 'rgba(200,210,230,0.5)';
        g.setLineDash([4, 4]);
        hline(g, Math.round(yb) + 0.5, 0, xLeft(last) + bw);
        g.setLineDash([]);
        g.lineWidth = 1;
        return;
      }
      case 'columns': {
        const w = Math.max(1, bw * 0.7);
        for (let i = first; i <= last; i++) {
          const b = bars[i];
          const upc = i === 0 ? b.close >= b.open : b.close >= bars[i - 1].close;
          g.fillStyle = upc ? 'rgba(38,166,154,0.7)' : 'rgba(239,83,80,0.7)';
          const yy = y(b.close);
          const base = this.invertScale ? top : bottom;
          g.fillRect(cx(i) - w / 2, Math.min(yy, base), w, Math.abs(base - yy));
        }
        return;
      }
      case 'highLow': {
        const w = Math.max(1, bw * 0.7);
        g.fillStyle = '#5c8ee6';
        for (let i = first; i <= last; i++) {
          const a = y(bars[i].high);
          const b = y(bars[i].low);
          g.fillRect(cx(i) - w / 2, Math.min(a, b), w, Math.max(1, Math.abs(b - a)));
        }
        return;
      }
      case 'bars': {
        const t = Math.max(1, Math.min(bw * 0.35, 8));
        g.lineWidth = bw > 8 ? 1.5 : 1;
        for (let i = first; i <= last; i++) {
          const b = bars[i];
          const x = cx(i);
          g.strokeStyle = b.close >= b.open ? C.up : C.down;
          g.beginPath();
          g.moveTo(x, y(b.high));
          g.lineTo(x, y(b.low));
          g.moveTo(x - t, y(b.open));
          g.lineTo(x, y(b.open));
          g.moveTo(x, y(b.close));
          g.lineTo(x + t, y(b.close));
          g.stroke();
        }
        g.lineWidth = 1;
        return;
      }
      case 'hollow': {
        const w = Math.max(1, bw * 0.7);
        for (let i = first; i <= last; i++) {
          const b = bars[i];
          const prev = i > 0 ? bars[i - 1].close : b.open;
          g.strokeStyle = g.fillStyle = b.close >= prev ? C.up : C.down;
          const x = cx(i);
          const yt = y(Math.max(b.open, b.close));
          const yb = y(Math.min(b.open, b.close));
          const t = Math.min(yt, yb);
          const h = Math.max(1, Math.abs(yb - yt));
          g.beginPath();
          g.moveTo(x, y(b.high));
          g.lineTo(x, t === yt ? yt : yb);
          g.moveTo(x, t === yt ? yb : yt);
          g.lineTo(x, y(b.low));
          g.stroke();
          if (b.close >= b.open) g.strokeRect(Math.round(x - w / 2) + 0.5, Math.round(t) + 0.5, Math.max(1, Math.round(w) - 1), Math.max(1, Math.round(h) - 1));
          else g.fillRect(x - w / 2, t, w, h);
        }
        return;
      }
      case 'kagi': {
        for (let i = first; i <= last; i++) {
          const s = bars[i];
          const x = cx(i);
          const prevYang = i > 0 ? !!bars[i - 1].yang : !!s.yang;
          const setW = (yang: boolean) => {
            g.lineWidth = yang ? 3 : 1;
            g.strokeStyle = yang ? C.up : C.down;
          };
          if (i > first) {
            setW(prevYang);
            g.beginPath();
            g.moveTo(cx(i - 1), y(s.open));
            g.lineTo(x, y(s.open));
            g.stroke();
          }
          const split = s.switchAt;
          if (split !== undefined && Number.isFinite(split)) {
            setW(prevYang);
            g.beginPath();
            g.moveTo(x, y(s.open));
            g.lineTo(x, y(split));
            g.stroke();
            setW(!!s.yang);
            g.beginPath();
            g.moveTo(x, y(split));
            g.lineTo(x, y(s.close));
            g.stroke();
          } else {
            setW(!!s.yang);
            g.beginPath();
            g.moveTo(x, y(s.open));
            g.lineTo(x, y(s.close));
            g.stroke();
          }
        }
        g.lineWidth = 1;
        return;
      }
      case 'pnf': {
        g.lineWidth = 1.5;
        for (let i = first; i <= last; i++) {
          const c = bars[i];
          const box = c.box ?? 1;
          const isX = c.close > c.open;
          const x = cx(i);
          const half = Math.max(1.5, Math.min(bw * 0.4, 10));
          const n = Math.round((c.high - c.low) / box);
          for (let k = 0; k <= n; k++) {
            const p = c.low + k * box;
            const ya = y(p + box / 2);
            const yb = y(p - box / 2);
            const hh = Math.max(1, Math.abs(yb - ya) / 2 - 1);
            const ym = (ya + yb) / 2;
            g.strokeStyle = isX ? C.up : C.down;
            g.beginPath();
            if (isX) {
              g.moveTo(x - half, ym - hh);
              g.lineTo(x + half, ym + hh);
              g.moveTo(x + half, ym - hh);
              g.lineTo(x - half, ym + hh);
            } else g.ellipse(x, ym, half, hh, 0, 0, Math.PI * 2);
            g.stroke();
          }
        }
        g.lineWidth = 1;
        return;
      }
      default: {
        // candles, heikinAshi, renko, range, lineBreak
        for (let i = first; i <= last; i++) this.drawCandle(g, bars[i], xLeft(i), y);
      }
    }
  }

  private drawVwap(
    g: CanvasRenderingContext2D,
    vwap: Array<VwapPoint | undefined>,
    first: number,
    last: number,
    xLeft: (i: number) => number,
    y: (p: number) => number,
    board: LabelBoard,
  ): void {
    const series: Array<[number, string, number[]]> = [
      [0, '#e040fb', []],
      [1, 'rgba(224,64,251,0.55)', [4, 3]],
      [-1, 'rgba(224,64,251,0.55)', [4, 3]],
      [2, 'rgba(224,64,251,0.35)', [2, 4]],
      [-2, 'rgba(224,64,251,0.35)', [2, 4]],
    ];
    for (const [k, color, dash] of series) {
      g.strokeStyle = color;
      g.setLineDash(dash);
      g.lineWidth = k === 0 ? 1.5 : 1;
      g.beginPath();
      let pen = false;
      for (let i = first; i <= last; i++) {
        const v = vwap[i];
        if (!v) {
          pen = false;
          continue;
        }
        if (v.reset) pen = false;
        const px = xLeft(i) + this.barW / 2;
        const py = y(v.vwap + k * v.sd);
        if (pen) g.lineTo(px, py);
        else g.moveTo(px, py);
        pen = true;
      }
      g.stroke();
    }
    g.setLineDash([]);
    g.lineWidth = 1;
    const lastV = vwap[last];
    if (lastV) board.price({ price: lastV.vwap, text: 'VWAP', color: '#e040fb', priority: LP.session });
  }

  private drawGrid(g: CanvasRenderingContext2D, ticks: number[], y: (p: number) => number, plotR: number): void {
    // Muted dotted grid: structure without noise.
    g.strokeStyle = C.grid;
    g.setLineDash([2, 4]);
    for (const p of ticks) hline(g, Math.round(y(p)) + 0.5, 0, plotR);
    g.setLineDash([]);
  }

  /** Legend symbol text: DEX pools by name ("BONK / SOL · Solana"), every other feed by its symbol. */
  private feedLabel(app: OrderflowApp): string {
    const s = app.feed?.symbol ?? '';
    return s && app.feed?.name.startsWith('DEX pool') ? dexPoolLabel(s) : s;
  }

  /** A very faint symbol watermark centred in the price pane (two fillText calls per frame). */
  /** Another part of the app draws its own symbol watermark: skip this one. */
  ownWatermark = false;
  private drawWatermark(g: CanvasRenderingContext2D, app: OrderflowApp, plotR: number, top: number, bottom: number): void {
    const raw = app.feed?.symbol;
    if (!raw || this.hideOverlays || this.ownWatermark) return;
    // DEX pool: the coin name ("BONK / SOL"), not the pool address.
    const sym = (app.feed?.name.startsWith('DEX pool') && dexPoolName(raw)) || raw;
    const size = Math.round(clamp(Math.min(plotR * 0.1, (bottom - top) * 0.2), 18, 80));
    const cx = plotR / 2;
    const cy = top + (bottom - top) / 2;
    g.save();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = C.textBright;
    g.globalAlpha = 0.04;
    g.font = `700 ${size}px ${UI_FONT}`;
    g.fillText(sym, cx, cy);
    g.globalAlpha = 0.035;
    g.font = `500 ${Math.max(10, Math.round(size * 0.28))}px ${UI_FONT}`;
    g.fillText(app.cfg.bars ? barSpecLabel({ ...app.cfg.bars, size: app.fp?.barSize ?? 0 }) : tfLabel(app.cfg.timeframeMs), cx, cy + size * 0.68);
    g.restore();
  }

  /**
   * Heatmap is rasterised into a small ImageData (≤480 px wide, one pixel per price row) and
   * scaled up with smoothing off — cost is O(width × book depth) per frame, independent of history length.
   */
  private drawHeatmap(
    g: CanvasRenderingContext2D,
    app: OrderflowApp,
    first: number,
    last: number,
    xLeft: (i: number) => number,
    plotR: number,
    y: (p: number) => number,
    yToP: (y: number) => number,
  ): void {
    const bars = app.fp.bars;
    const cols = app.heatmap.columns;
    const grid = app.grid;
    const x0 = Math.max(0, xLeft(first));
    const widthPx = Math.max(1, Math.floor(plotR - this.padR - x0));
    const w = Math.min(widthPx, 480);
    // Visible row span from the y mapping (clipping hides anything past the price pane).
    const pa = yToP(0);
    const pb = yToP(g.canvas.clientHeight);
    const rowTop = grid.row(Math.max(pa, pb));
    const rowBot = grid.row(Math.min(pa, pb));
    const h = Math.min(800, rowTop - rowBot + 1);
    if (h <= 0) return;
    const img = new ImageData(w, h);
    const data = img.data;
    const tf = app.cfg.timeframeMs;
    let ci = 0;
    for (let px = 0; px < w; px++) {
      const xs = x0 + ((px + 0.5) / w) * widthPx;
      const fi = first + (xs - xLeft(first)) / this.barW;
      const bi = Math.floor(fi);
      if (bi > last || bi < 0) continue;
      const ts = bars[bi].start + (fi - bi) * tf;
      while (ci + 1 < cols.length && cols[ci + 1].ts <= ts) ci++;
      const col = cols[ci];
      if (!col || col.ts > ts || ts - col.ts > 5_000) continue;
      for (const [row, size] of col.liquidity) {
        const j = rowTop - row;
        if (j < 0 || j >= h) continue;
        const [r, gg, b] = heat(app.heatmap.intensity(size));
        const k = (j * w + px) * 4;
        data[k] = r;
        data[k + 1] = gg;
        data[k + 2] = b;
        data[k + 3] = 255;
      }
    }
    this.heatCanvas.width = w;
    this.heatCanvas.height = h;
    this.heatCanvas.getContext('2d')!.putImageData(img, 0, 0);
    g.imageSmoothingEnabled = false;
    const yTop = y(grid.price(rowTop) + grid.rowSize / 2);
    const yBot = y(grid.price(rowTop - h + 1) - grid.rowSize / 2);
    g.globalAlpha = 0.45;
    g.drawImage(this.heatCanvas, x0, yTop, widthPx, yBot - yTop);
    g.globalAlpha = 1;
  }

  private drawStrategyContext(
    g: CanvasRenderingContext2D,
    app: OrderflowApp,
    first: number,
    xLeft: (i: number) => number,
    plotR: number,
    y: (p: number) => number,
    board: LabelBoard,
  ): void {
    const s = app.strategy;
    if (s.prevVA && this.opts.prevVA !== false) {
      g.setLineDash([2, 4]);
      g.strokeStyle = '#7986cb';
      g.fillStyle = '#7986cb';
      for (const [p, label] of [
        [s.prevVA.vah, 'pVAH'],
        [s.prevVA.val, 'pVAL'],
        [s.prevVA.poc, 'pPOC'],
      ] as const) {
        hline(g, Math.round(y(p)) + 0.5, 0, plotR);
        board.price({ price: p, text: label, color: '#7986cb', priority: LP.key });
      }
      g.setLineDash([]);
    }
    const leg = s.leg;
    if (!leg || !this.opts.stratZone) return;
    const startIdx = Math.max(first, leg.lowIdx, leg.highIdx);
    const x = Math.max(0, xLeft(startIdx));
    const top = y(Math.max(leg.shallow, leg.deep));
    const bot = y(Math.min(leg.shallow, leg.deep));
    g.fillStyle = leg.invalidated ? C.zoneDead : leg.valid ? C.zoneValid : C.zoneBlocked;
    g.fillRect(x, top, plotR - x, bot - top);
    const color = leg.valid && !leg.invalidated ? '#00bcd4' : '#777';
    g.strokeStyle = color;
    g.fillStyle = color;
    for (const [p, f] of [
      [leg.shallow, app.cfg.strategy.fibShallow],
      [leg.mid, app.cfg.strategy.fibMid],
      [leg.deep, app.cfg.strategy.fibDeep],
    ] as const) {
      hline(g, Math.round(y(p)) + 0.5, x, plotR);
      board.text({ x: x + 4, y: y(p) - 2, text: `${f}  ${this.fmtPrice(p)}`, color, priority: LP.other });
    }
    const label = leg.invalidated
      ? 'INVALIDATED (close beyond 0.886)'
      : leg.valid
        ? `${leg.dir === 'up' ? 'DISCOUNT' : 'PREMIUM'} ZONE · ${s.phase}`
        : `BLOCKED: ${leg.reasons[0]}`;
    board.text({ x: x + 4, y: top - 5, text: label, color, priority: LP.other });
  }

  private drawCandle(g: CanvasRenderingContext2D, b: OhlcBar, x: number, y: (p: number) => number): void {
    const up = b.close >= b.open;
    const cx = Math.round(x + this.barW / 2) + 0.5;
    const hasWick = b.high > Math.max(b.open, b.close) || b.low < Math.min(b.open, b.close);
    const bw = Math.max(1, this.barW * 0.7);
    const ya = y(Math.max(b.open, b.close));
    const yb = y(Math.min(b.open, b.close));
    const top = Math.min(ya, yb);
    const h = Math.max(1, Math.abs(yb - ya));
    // Over the liquidity heatmap: a dark halo and a thicker wick so the candles stay readable on bright heat.
    const halo = this.opts.heatmap;
    if (halo) {
      g.strokeStyle = g.fillStyle = 'rgba(0,0,0,0.9)';
      if (hasWick) {
        g.lineWidth = 4;
        g.beginPath();
        g.moveTo(cx, y(b.high) - 1);
        g.lineTo(cx, y(b.low) + 1);
        g.stroke();
      }
      g.fillRect(cx - bw / 2 - 1.5, top - 1.5, bw + 3, h + 3);
    }
    g.strokeStyle = g.fillStyle = up ? C.up : C.down;
    if (hasWick) {
      g.lineWidth = halo ? 2 : 1;
      // Wicks a touch softer than the body (full strength over the heatmap).
      if (!halo) g.globalAlpha = 0.78;
      g.beginPath();
      g.moveTo(cx, y(b.high));
      g.lineTo(cx, y(b.low));
      g.stroke();
      g.globalAlpha = 1;
      g.lineWidth = 1;
    }
    g.fillRect(cx - bw / 2, top, bw, h);
    // Gradient-like body: a lit top edge and a shaded bottom edge (two 1 px rects, no gradient objects).
    if (bw >= 3 && h >= 4) {
      g.fillStyle = 'rgba(255,255,255,0.18)';
      g.fillRect(cx - bw / 2, top, bw, 1);
      g.fillStyle = 'rgba(0,0,0,0.22)';
      g.fillRect(cx - bw / 2, top + h - 1, bw, 1);
    }
  }

  /** A candle-history bar in footprint mode: plain candle, dimmed, with a ≈ mark (no per-price data exists for it). */
  private drawApproxBar(g: CanvasRenderingContext2D, b: FootprintBar, x: number, y: (p: number) => number): void {
    const up = b.close >= b.open;
    const cx = Math.round(x + this.barW / 2) + 0.5;
    const bw = Math.max(1, Math.min(this.barW * 0.6, 14));
    g.globalAlpha = 0.55;
    g.strokeStyle = g.fillStyle = up ? C.up : C.down;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(cx, y(b.high));
    g.lineTo(cx, y(b.low));
    g.stroke();
    const top = y(Math.max(b.open, b.close));
    g.fillRect(cx - bw / 2, top, bw, Math.max(1, y(Math.min(b.open, b.close)) - top));
    g.globalAlpha = 1;
    if (this.barW >= 14) {
      g.font = '10px system-ui, sans-serif';
      g.fillStyle = C.text;
      g.textAlign = 'center';
      g.textBaseline = 'top';
      g.fillText('≈', cx, y(b.low) + 3);
      g.textAlign = 'left';
    }
  }

  private drawCluster(g: CanvasRenderingContext2D, b: FootprintBar, x: number, y: (p: number) => number, rowH: number, price: (r: number) => number, rs: number): void {
    let max = 0;
    for (const l of b.levels.values()) max = Math.max(max, l.bid + l.ask);
    const w = this.barW * 0.8;
    g.fillStyle = C.bg;
    g.fillRect(x + this.barW * 0.1, y(b.high + rs / 2), w, y(b.low - rs / 2) - y(b.high + rs / 2));
    for (const [row, l] of b.levels) {
      const v = l.bid + l.ask;
      const d = (l.ask - l.bid) / Math.max(v, 1e-9);
      const a = 0.15 + 0.85 * (v / max);
      g.fillStyle = d >= 0 ? `rgba(43,217,159,${a})` : `rgba(255,93,115,${a})`;
      g.fillRect(x + this.barW * 0.1, Math.min(y(price(row) + rs / 2), y(price(row) - rs / 2)), w, Math.max(1, rowH - 0.5));
    }
    const poc = barPoc(b);
    if (poc !== undefined) {
      g.strokeStyle = C.poc;
      g.strokeRect(x + this.barW * 0.1, Math.min(y(price(poc) + rs / 2), y(price(poc) - rs / 2)), w, Math.max(1, rowH));
    }
  }

  private drawFootprint(g: CanvasRenderingContext2D, b: FootprintBar, x: number, y: (p: number) => number, rowH: number, price: (r: number) => number, rs: number): void {
    const imbs = findImbalances(b, { ratio: 4, minVolume: 1 });
    const buyImb = new Set(imbs.filter((i) => i.side === 'buy').map((i) => i.row));
    const sellImb = new Set(imbs.filter((i) => i.side === 'sell').map((i) => i.row));
    let max = 0;
    for (const l of b.levels.values()) max = Math.max(max, l.bid + l.ask);
    const poc = barPoc(b);

    // Candle spine on the left edge.
    const up = b.close >= b.open;
    g.fillStyle = up ? C.up : C.down;
    g.fillRect(x + 2, y(b.high), 1, y(b.low) - y(b.high));
    const bt = y(Math.max(b.open, b.close));
    g.fillRect(x + 1, bt, 3, Math.max(1, y(Math.min(b.open, b.close)) - bt));

    const cx = x + 6;
    const cw = this.barW - 12;
    // Opaque backing: the heatmap stays visible between bars but never under the numbers.
    g.fillStyle = C.bg;
    g.fillRect(cx, y(b.high + rs / 2), cw, y(b.low - rs / 2) - y(b.high + rs / 2));
    const fs = Math.min(11, Math.floor(rowH * 0.8));
    const font = (bold: boolean) => `${bold ? 'bold ' : ''}${fs}px ui-monospace, Consolas, monospace`;
    g.textBaseline = 'middle';
    for (const [row, l] of b.levels) {
      const top = Math.min(y(price(row) + rs / 2), y(price(row) - rs / 2)); // inverted scale: + rs/2 is the lower edge
      const v = l.bid + l.ask;
      const d = (l.ask - l.bid) / Math.max(v, 1e-9);
      const a = 0.08 + 0.45 * (v / max);
      g.fillStyle = d >= 0 ? `rgba(43,217,159,${a})` : `rgba(255,93,115,${a})`;
      g.fillRect(cx, top + 0.5, cw, rowH - 1);
      const midY = top + rowH / 2;
      g.textAlign = 'right';
      g.font = font(sellImb.has(row));
      g.fillStyle = sellImb.has(row) ? C.sell : C.textBright;
      g.fillText(compact(l.bid), cx + cw / 2 - 3, midY);
      g.textAlign = 'left';
      g.font = font(buyImb.has(row));
      g.fillStyle = buyImb.has(row) ? C.buy : C.textBright;
      g.fillText(compact(l.ask), cx + cw / 2 + 3, midY);
      if (row === poc) {
        g.strokeStyle = C.poc;
        g.strokeRect(cx + 0.5, top + 0.5, cw - 1, rowH - 1);
      }
    }
    g.fillStyle = '#2a3446';
    g.fillRect(cx + cw / 2, y(b.high + rs / 2), 1, y(b.low - rs / 2) - y(b.high + rs / 2));

    // Stacked imbalances: bracket on the right edge of the bar.
    for (const st of stackedImbalances(imbs, 3)) {
      g.fillStyle = st.side === 'buy' ? C.buy : C.sell;
      g.fillRect(cx + cw + 1, Math.min(y(price(st.to) + rs / 2), y(price(st.from) - rs / 2)), 3, (st.to - st.from + 1) * rowH);
    }

    // Delta / volume footer.
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';
    g.font = '10px system-ui, sans-serif';
    g.fillStyle = b.delta >= 0 ? C.buy : C.sell;
    g.fillText(`Δ${compact(b.delta)}`, x + this.barW / 2, y(b.low - rs / 2) + 12);
    g.fillStyle = C.text;
    g.fillText(compact(b.volume), x + this.barW / 2, y(b.low - rs / 2) + 24);
    g.textAlign = 'left';
  }

  private drawProfile(
    g: CanvasRenderingContext2D,
    app: OrderflowApp,
    x0: number,
    w: number,
    top: number,
    bottom: number,
    y: (p: number) => number,
    rowH: number,
  ): void {
    const d = app.derived();
    const grid = app.grid;
    g.fillStyle = '#120d0b';
    g.fillRect(x0, top, w, bottom - top);
    g.save();
    g.beginPath();
    g.rect(x0, top, w, bottom - top);
    g.clip();
    const h = Math.max(1, rowH - (rowH > 3 ? 1 : 0));
    g.font = '10px system-ui, sans-serif';

    if (this.opts.profile === 'volume') {
      // Rows thinner than a pixel (tiny tick against a wide range) are merged per pixel row, and off-screen rows are
      // skipped — drawing every row cost thousands of rects per frame on MT5 indices.
      const merge = rowH < 1;
      const cells = new Map<number, { bid: number; ask: number; inVa: boolean; poc: boolean }>();
      for (const [row, l] of d.profile.rows) {
        const yy = Math.min(y(grid.price(row) + grid.rowSize / 2), y(grid.price(row) - grid.rowSize / 2));
        if (yy > bottom || yy + h < top) continue;
        const key = merge ? Math.floor(yy) : yy;
        const inVa = d.va !== undefined && row <= d.va.vah && row >= d.va.val;
        const poc = d.va !== undefined && row === d.va.poc;
        const c = cells.get(key);
        if (c) {
          c.bid += l.bid;
          c.ask += l.ask;
          c.inVa ||= inVa;
          c.poc ||= poc;
        } else cells.set(key, { bid: l.bid, ask: l.ask, inVa, poc });
      }
      let max = 0;
      for (const c of cells.values()) max = Math.max(max, c.bid + c.ask);
      for (const [yy, c] of cells) {
        const v = c.bid + c.ask;
        const len = (v / max) * (w - 8);
        const sellLen = len * (c.bid / Math.max(v, 1e-9));
        g.fillStyle = c.inVa ? 'rgba(255,93,115,0.75)' : 'rgba(255,93,115,0.35)';
        g.fillRect(x0 + 4, yy, sellLen, h);
        g.fillStyle = c.inVa ? 'rgba(43,217,159,0.75)' : 'rgba(43,217,159,0.35)';
        g.fillRect(x0 + 4 + sellLen, yy, len - sellLen, h);
        if (c.poc) {
          g.strokeStyle = C.poc;
          g.strokeRect(x0 + 3.5, yy, len + 1, h);
        }
      }
      // HVN/LVN tags (only with the HVN / LVN overlay on and not drawn by a more specific layer); a tag that
      // would overlap the previous one is skipped.
      if (this.opts.nodes && !this.claimed('nodes')) {
        const tags = d.nodes.map((n) => ({ n, yy: y(grid.price(n.row)) })).sort((a, b) => a.yy - b.yy);
        let prevY = -Infinity;
        for (const { n, yy } of tags) {
          if (yy - prevY < 12 || yy < top + 30 || yy > bottom - 2) continue;
          prevY = yy;
          g.fillStyle = n.kind === 'HVN' ? C.buy : C.lvn;
          g.fillText(n.kind, x0 + w - 30, yy + 3);
        }
      }
      // Header: POC and value area, rounded to the tick, on two lines so it never clips.
      g.fillStyle = C.text;
      if (d.va) {
        g.fillText(`POC ${this.fmtPrice(grid.price(d.va.poc))}`, x0 + 4, top + 12);
        g.fillText(`VA ${this.fmtPrice(grid.price(d.va.val))}–${this.fmtPrice(grid.price(d.va.vah))}`, x0 + 4, top + 25);
      }
    } else if (this.opts.profile === 'tpo' && d.tpo) {
      const fs = Math.max(6, Math.min(11, rowH));
      g.font = `${fs}px ui-monospace, Consolas, monospace`;
      for (const [row, letters] of d.tpo.tpos) {
        const inVa = row <= d.tpo.vah && row >= d.tpo.val;
        g.fillStyle = row === d.tpo.poc ? C.poc : inVa ? C.textBright : C.text;
        g.fillText(letters, x0 + 6, y(grid.price(row)) + fs / 3);
      }
      g.fillStyle = '#7986cb';
      const ibTop = y(grid.price(d.tpo.ibHigh) + grid.rowSize / 2);
      g.fillRect(x0 + 1, ibTop, 2, y(grid.price(d.tpo.ibLow) - grid.rowSize / 2) - ibTop);
      g.font = '10px system-ui, sans-serif';
      g.fillStyle = C.text;
      g.fillText(`TPO POC ${this.fmtPrice(grid.price(d.tpo.poc))}`, x0 + 4, top + 12);
      g.fillText(`IB ${this.fmtPrice(grid.price(d.tpo.ibLow))}–${this.fmtPrice(grid.price(d.tpo.ibHigh))}`, x0 + 4, top + 25);
    }
    g.restore();
  }

  private drawPriceAxis(g: CanvasRenderingContext2D, W: number, scale: PriceScale, ticks: number[], bottom: number, last: number, up = true): void {
    const x = W - AXIS_W;
    const y = scale.toY;
    // Glass rail: the chart background, a faint lift and a hairline separator.
    g.fillStyle = C.bg;
    g.fillRect(x, 0, AXIS_W, bottom);
    g.fillStyle = 'rgba(255,255,255,0.022)';
    g.fillRect(x, 0, AXIS_W, bottom);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fillRect(x, 0, 1, bottom);
    g.fillStyle = C.text;
    g.font = AXIS_FONT;
    g.globalAlpha = 0.9;
    for (const p of ticks) g.fillText(scale.label(p), x + 6, y(p) + 3);
    g.globalAlpha = 1;
    // Last price: a rounded tag in the live bar's colour with a soft glow.
    const ly = y(last);
    const col = up ? C.up : C.down;
    g.save();
    g.shadowColor = col;
    g.shadowBlur = 10;
    rrect(g, x + 1, ly - 8, AXIS_W - 3, 16, 3);
    g.fillStyle = col;
    g.fill();
    g.restore();
    g.fillStyle = 'rgba(255,255,255,0.22)';
    g.fillRect(x + 3, ly - 7, AXIS_W - 7, 1);
    g.fillStyle = '#fff';
    g.font = `600 10px ${UI_FONT}`;
    g.fillText(scale.label(last), x + 6, ly + 4);
  }

  private drawCvd(g: CanvasRenderingContext2D, app: OrderflowApp, first: number, last: number, xLeft: (i: number) => number, plotR: number, top: number, bottom: number): void {
    const cvd = app.derived().cvd;
    if (!cvd[last]) return;
    g.fillStyle = '#110c0a';
    g.fillRect(0, top, plotR, bottom - top);
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = first; i <= last; i++) {
      lo = Math.min(lo, cvd[i].low);
      hi = Math.max(hi, cvd[i].high);
    }
    if (hi === lo) hi = lo + 1;
    const y = (v: number) => bottom - 4 - ((v - lo) / (hi - lo)) * (bottom - top - 18);
    g.strokeStyle = C.grid;
    if (lo < 0 && hi > 0) hline(g, y(0), 0, plotR);
    for (let i = first; i <= last; i++) {
      const c = cvd[i];
      const cx = Math.round(xLeft(i) + this.barW / 2) + 0.5;
      g.strokeStyle = g.fillStyle = c.close >= c.open ? C.up : C.down;
      g.beginPath();
      g.moveTo(cx, y(c.high));
      g.lineTo(cx, y(c.low));
      g.stroke();
      const bw = Math.max(1, this.barW * 0.5);
      const t = y(Math.max(c.open, c.close));
      g.fillRect(cx - bw / 2, t, bw, Math.max(1, y(Math.min(c.open, c.close)) - t));
    }
    g.fillStyle = C.text;
    g.font = '10px system-ui, sans-serif';
    g.fillText(`Cumulative delta ${compact(cvd[last].close)}`, 6, top + 12);
  }
}

/** "14:35", "14:35:20", "Oct 29 14:35" or "2026-10-29" (daily bars). */
/** This computer's IANA time zone (falls back to UTC). */
export function localTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}
/** The zone the chart shows: the chosen one, or this computer's ('' / 'local'). */
export function chartTz(choice: string): string {
  return !choice || choice === 'local' ? localTz() : choice;
}
const tzShortCache = new Map<string, string>();
/** "UTC+1", "UTC−5", "UTC" for a zone right now. */
export function tzShort(tz: string): string {
  const hit = tzShortCache.get(tz);
  if (hit) return hit;
  let s = 'UTC';
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName');
    s = (part?.value ?? 'GMT').replace('GMT', 'UTC').replace('-', '−').replace(/^UTC[+−]0$/, 'UTC');
  } catch {
    /* unknown zone */
  }
  tzShortCache.set(tz, s);
  return s;
}

function timeLabel(ts: number, tz: string, withDate: boolean, withSec: boolean): string {
  const lt = localTime(ts, tz);
  const hhmm = `${String(Math.floor(lt.minutes / 60)).padStart(2, '0')}:${String(lt.minutes % 60).padStart(2, '0')}`;
  const ss = withSec ? `:${String(new Date(ts).getUTCSeconds()).padStart(2, '0')}` : '';
  if (!withDate) return hhmm + ss;
  const [yy, mo, dd] = lt.date.split('-');
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(mo) - 1] ?? mo;
  return lt.minutes === 0 && !ss ? `${dd} ${mon} '${yy.slice(2)}` : `${dd} ${mon} ${hhmm}${ss}`;
}

/** 10000 → "10s", 300000 → "5m", 3600000 → "1h", 86400000 → "1D", 1W, 1M (core/timeframes). */
export const tfLabel = coreTfLabel;

/** Time-axis label of a 1W / 1M bar, by its UTC date: "Mar '25" (month), "03 Mar '25" (week). */
export function calendarLabel(ts: number, tf: number): string {
  const d = new Date(ts);
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  const yy = String(d.getUTCFullYear()).slice(2);
  return tf === TF_MONTH ? `${mon} '${yy}` : `${String(d.getUTCDate()).padStart(2, '0')} ${mon} '${yy}`;
}

function barIndexAt(bars: readonly { start: number }[], ts: number, lo: number, hi: number): number | undefined {
  if (hi < lo || ts < bars[lo].start) return undefined;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (bars[m].start <= ts) lo = m;
    else hi = m - 1;
  }
  return lo;
}

function hline(g: CanvasRenderingContext2D, y: number, x0: number, x1: number): void {
  g.beginPath();
  g.moveTo(x0, y);
  g.lineTo(x1, y);
  g.stroke();
}

function heat(t: number): [number, number, number] {
  // dark blue → blue → cyan → yellow → white
  const stops: Array<[number, number, number]> = [
    [11, 16, 24],
    [13, 71, 161],
    [0, 188, 212],
    [255, 235, 59],
    [255, 255, 255],
  ];
  const x = Math.max(0, Math.min(0.9999, t)) * (stops.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  const a = stops[i];
  const b = stops[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

export function niceStep(raw: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / p;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * p;
}

export function compact(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (a >= 1e4) return (v / 1e3).toFixed(0) + 'k';
  if (a >= 1000) return (v / 1e3).toFixed(1) + 'k';
  return Number.isInteger(v) ? String(v) : v.toFixed(a < 10 ? 2 : 1);
}

/**
 * Price text. $1 and up: 2 decimals (unchanged). Below $1: 4 significant digits, so a $0.00001855 meme coin reads
 * 0.00001855 instead of 0.00 (DOGE 0.08123, a 0.5 FX cross 0.5000). Never scientific notation; at most 12 decimals.
 */
export function fmt(p: number): string {
  const a = Math.abs(p);
  if (!Number.isFinite(p) || a >= 1 || a === 0) return p.toFixed(2);
  return p.toFixed(Math.min(12, Math.ceil(-Math.log10(a)) + 3));
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/** The bar with its price rows merged k at a time (row m covers rows m·k … m·k + k − 1); totals are unchanged. */
export function mergeLevels(b: FootprintBar, k: number): FootprintBar {
  const levels = new Map<number, LevelVolume>();
  for (const [row, l] of b.levels) {
    const m = Math.floor(row / k);
    const cur = levels.get(m);
    if (cur) {
      cur.bid += l.bid;
      cur.ask += l.ask;
    } else levels.set(m, { bid: l.bid, ask: l.ask });
  }
  return { ...b, levels };
}
