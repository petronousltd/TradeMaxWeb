/**
 * Drawing model v2 (pure data, no DOM). Every object is a list of anchor points in price/time space
 * (t = ms since epoch, p = price) plus a style, so it survives zoom, pan and timeframe changes.
 *
 * Storage: "trademax.drawings.v2.<SYMBOL>" → {version: 2, symbol, savedAt, drawings}. The legacy v1 file
 * ("trademax.drawings.<SYMBOL>", written by src/analysis/drawings.ts) is migrated on first load and left in
 * place as a backup.
 */
import { TP, validateDrawing, Drawing as V1Drawing, KeyValueStore, drawingsKey as v1Key, DEFAULT_FIB_RATIOS } from '../analysis/drawings';
import { isDefaultVisibility, validVisibility, type Visibility } from './edit';

export type { TP, KeyValueStore } from '../analysis/drawings';

export type Dash = 'solid' | 'dash' | 'dot';

export interface DStyle {
  color: string;
  width: number;
  dash: Dash;
  /** Fill colour for shapes / zones (undefined = no fill). */
  fill?: string;
  /** 0..1 fill opacity. */
  fillAlpha?: number;
  extendLeft?: boolean;
  extendRight?: boolean;
  /** Price labels at the anchors / levels. */
  showPrice?: boolean;
  textColor?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  /** DRT fib: which lesson model the entry zone follows (continuation = with the leg, reversal = against it). */
  drtModel?: 'continuation' | 'reversal';
  /** DRT Predictor fib: the program's target (50 DRT, 25 / 75 DRT, or the range's other end). */
  drtTarget?: '50' | '25' | 'range';
}

export type ToolKind =
  // lines
  | 'trendline' | 'ray' | 'extended' | 'hline' | 'hray' | 'vline' | 'cross'
  | 'channel' | 'regression' | 'flattop' | 'disjoint' | 'pitchfork' | 'schiff' | 'modschiff'
  | 'trendangle' | 'infoline' | 'pitchfan'
  // fib
  | 'fib' | 'ote' | 'offib' | 'drtfib' | 'drtpredfib' | 'fibext' | 'fibchannel' | 'fibtime' | 'fibcircles' | 'fibarcs' | 'fibfan'
  | 'fibwedge' | 'fibspiral' | 'fibtimetrend'
  // patterns
  | 'xabcd' | 'abcd' | 'hs' | 'tripattern' | 'elliott5' | 'elliott3' | 'cycles' | 'sine'
  | 'cypher' | 'threedrives' | 'elliotttri' | 'elliottdbl' | 'elliotttpl'
  // projection / measure
  | 'long' | 'short' | 'proplong' | 'propshort' | 'pricerange' | 'daterange' | 'dprange' | 'avwap' | 'frvp'
  | 'forecast' | 'barspattern'
  // shapes
  | 'rect' | 'rotrect' | 'circle' | 'ellipse' | 'triangle' | 'polyline' | 'path' | 'arc'
  | 'curve' | 'doublecurve'
  // annotation
  | 'text' | 'note' | 'pricelabel' | 'flag' | 'arrow' | 'arrowup' | 'arrowdown'
  | 'signpost' | 'comment' | 'pricenote'
  // brushes
  | 'brush' | 'highlighter';

export interface PositionProps {
  /** Account size in quote currency. */
  account: number;
  /** Risk per trade, % of account. */
  riskPct: number;
  /** Manual quantity; overrides the risk-based size when > 0. */
  qty?: number;
  // ── Small-move size calculator (src/exec/sizeCalc.ts), shown under the box: risk mode and goal mode side by side ──
  /** Show the calculator lines on the chart (default on). */
  calc?: boolean;
  /** auto (from the symbol: forex → MT5 forex lots, synthetics → Deriv MT5 lots) | fx | mt5 | mult (Deriv Multipliers). */
  market?: 'auto' | 'fx' | 'mt5' | 'mult' | 'fut';
  /** Profit goal in $ for the goal mode. */
  goal?: number;
  /** Spread / cost in price units. */
  spread?: number;
  /** Units per lot (0 = the market's default). */
  contract?: number;
  /** Quote → USD rate (0 = automatic). */
  quoteRate?: number;
  /** Account leverage, 1:N (MT5 margin). */
  leverage?: number;
  /** Deriv multiplier ×. */
  multiplier?: number;
  /** Futures: $ per point (0 = from the contract table), commission $ per contract round trip, margin $ per contract. */
  pointValue?: number;
  commission?: number;
  contractMargin?: number;
  /** Amount lock: the stop-loss $ and take-profit $ (both > 0 = on). The size comes from them and dragging one line
   *  moves the other so the stop always loses slAmt and the target always makes tpAmt. */
  slAmt?: number;
  tpAmt?: number;
  /** Prop position: sized by the Prop calc engine (drawdown ÷ N, the Prop calc account) — src/exec/propPosition.ts. */
  prop?: boolean;
  /** Prop positions: the exchange order ticket under the box (src/exec/orderTicket.ts); on unless false. */
  ticket?: boolean;
  /** Ticket size: auto (the stake & leverage plan), the prop risk size, a USD order value, or a % of trading power. */
  tMode?: 'auto' | 'risk' | 'usd' | 'pct';
  /** Stake & leverage (src/exec/stakeCalc.ts): shown unless false; $ risk (0 = the prop ÷N budget), $ target
   *  (0 = what the drawn target pays), the exchange's maximum leverage (default 50). Uses `spread`, tFee and tMm. */
  stake?: boolean;
  sRisk?: number;
  sProfit?: number;
  sMaxLev?: number;
  /** Ticket leverage ×, USD amount, % of trading power, fee % per side, maintenance margin %. */
  tLev?: number;
  tUsd?: number;
  tPct?: number;
  tFee?: number;
  tMm?: number;
}

/** Numeric calculator fields kept when drawings are loaded. */
export const POS_CALC_NUMS = ['goal', 'spread', 'contract', 'quoteRate', 'leverage', 'multiplier', 'pointValue', 'commission', 'contractMargin', 'slAmt', 'tpAmt', 'tLev', 'tUsd', 'tPct', 'tFee', 'tMm', 'sRisk', 'sProfit', 'sMaxLev'] as const;

export interface DObj {
  id: string;
  kind: ToolKind;
  pts: TP[];
  style: DStyle;
  text?: string;
  /** User label (object tree). */
  name?: string;
  locked?: boolean;
  hidden?: boolean;
  /** Fib ratios. */
  levels?: number[];
  /** Long/short position sizing. */
  pos?: PositionProps;
  /** Timeframes it shows on (undefined = all). */
  vis?: Visibility;
}

export type ToolGroup = 'lines' | 'fib' | 'patterns' | 'measure' | 'shapes' | 'annotation' | 'brushes';

export interface ToolDef {
  kind: ToolKind;
  label: string;
  icon: string;
  group: ToolGroup;
  /** Points to place: n ≥ 1 fixed; 0 = open-ended (finish with double-click / Enter); -1 = freehand drag. */
  n: number;
  /** Two-point tools can also be created with a single drag. */
  drag?: boolean;
  /** Alert support: crossing lines and/or a price zone. */
  alert?: 'line' | 'zone' | 'both';
}

export const TOOLS: ToolDef[] = [
  { kind: 'trendline', label: 'Trend line', icon: '╱', group: 'lines', n: 2, drag: true, alert: 'line' },
  { kind: 'ray', label: 'Ray', icon: '↗', group: 'lines', n: 2, drag: true, alert: 'line' },
  { kind: 'extended', label: 'Extended line', icon: '⟷', group: 'lines', n: 2, drag: true, alert: 'line' },
  { kind: 'hline', label: 'Horizontal line', icon: '─', group: 'lines', n: 1, alert: 'line' },
  { kind: 'hray', label: 'Horizontal ray', icon: '→', group: 'lines', n: 1, alert: 'line' },
  { kind: 'vline', label: 'Vertical line', icon: '│', group: 'lines', n: 1 },
  { kind: 'cross', label: 'Cross line', icon: '┼', group: 'lines', n: 1, alert: 'line' },
  { kind: 'channel', label: 'Parallel channel', icon: '▱', group: 'lines', n: 3, alert: 'both' },
  { kind: 'regression', label: 'Regression trend', icon: '≋', group: 'lines', n: 2, drag: true, alert: 'both' },
  { kind: 'flattop', label: 'Flat top/bottom', icon: '⊐', group: 'lines', n: 3, alert: 'both' },
  { kind: 'disjoint', label: 'Disjoint channel', icon: '⋎', group: 'lines', n: 3, alert: 'both' },
  { kind: 'pitchfork', label: "Andrews' pitchfork", icon: 'Ψ', group: 'lines', n: 3, alert: 'line' },
  { kind: 'schiff', label: 'Schiff pitchfork', icon: 'Ψ', group: 'lines', n: 3, alert: 'line' },
  { kind: 'modschiff', label: 'Modified Schiff pitchfork', icon: 'Ψ', group: 'lines', n: 3, alert: 'line' },
  { kind: 'trendangle', label: 'Trend angle', icon: '∠', group: 'lines', n: 2, drag: true },
  { kind: 'infoline', label: 'Info line', icon: 'ⓘ', group: 'lines', n: 2, drag: true },
  { kind: 'pitchfan', label: 'Pitchfan', icon: '⋔', group: 'lines', n: 3 },
  { kind: 'fib', label: 'Fib retracement', icon: '𝐅', group: 'fib', n: 2, drag: true, alert: 'line' },
  { kind: 'ote', label: 'OTE — Fib 62 / 70.5 / 79 % (ICT)', icon: '⌖', group: 'fib', n: 2, drag: true, alert: 'line' },
  { kind: 'drtfib', label: 'DRT — dealing range 25 / 50 / 75 % (DRH → DRL)', icon: '▤', group: 'fib', n: 2, drag: true, alert: 'line' },
  { kind: 'drtpredfib', label: 'DRT Predictor — zones, deviations, program (leg start → end)', icon: '🔮', group: 'fib', n: 2, drag: true, alert: 'line' },
  { kind: 'offib', label: 'OF Fib Entry — zone 0 → 1, buy / sell stop at 1.618 (click Fib 0, then 1)', icon: '🎯', group: 'fib', n: 2, drag: true, alert: 'line' },
  { kind: 'fibext', label: 'Trend-based fib extension', icon: '𝐄', group: 'fib', n: 3, alert: 'line' },
  { kind: 'fibchannel', label: 'Fib channel', icon: '⫽', group: 'fib', n: 3 },
  { kind: 'fibtime', label: 'Fib time zones', icon: '⦀', group: 'fib', n: 2, drag: true },
  { kind: 'fibcircles', label: 'Fib circles', icon: '◎', group: 'fib', n: 2, drag: true },
  { kind: 'fibarcs', label: 'Fib speed resistance arcs', icon: '◠', group: 'fib', n: 2, drag: true },
  { kind: 'fibfan', label: 'Fib speed resistance fan', icon: '⋰', group: 'fib', n: 2, drag: true },
  { kind: 'fibwedge', label: 'Fib wedge', icon: '◺', group: 'fib', n: 3 },
  { kind: 'fibspiral', label: 'Fib spiral', icon: '◍', group: 'fib', n: 2, drag: true },
  { kind: 'fibtimetrend', label: 'Trend-based fib time', icon: '⦙', group: 'fib', n: 3 },
  { kind: 'xabcd', label: 'XABCD pattern', icon: 'W', group: 'patterns', n: 5 },
  { kind: 'abcd', label: 'ABCD pattern', icon: 'N', group: 'patterns', n: 4 },
  { kind: 'hs', label: 'Head and shoulders', icon: '⋀', group: 'patterns', n: 7 },
  { kind: 'tripattern', label: 'Triangle pattern', icon: '◁', group: 'patterns', n: 4 },
  { kind: 'elliott5', label: 'Elliott impulse wave (12345)', icon: '⑤', group: 'patterns', n: 6 },
  { kind: 'elliott3', label: 'Elliott correction wave (ABC)', icon: 'Ⓒ', group: 'patterns', n: 4 },
  { kind: 'cypher', label: 'Cypher pattern', icon: 'Ϲ', group: 'patterns', n: 5 },
  { kind: 'threedrives', label: 'Three drives pattern', icon: '③', group: 'patterns', n: 6 },
  { kind: 'elliotttri', label: 'Elliott triangle wave (ABCDE)', icon: 'Ⓔ', group: 'patterns', n: 6 },
  { kind: 'elliottdbl', label: 'Elliott double combo wave (WXY)', icon: 'Ⓨ', group: 'patterns', n: 4 },
  { kind: 'elliotttpl', label: 'Elliott triple combo wave (WXYXZ)', icon: 'Ⓩ', group: 'patterns', n: 6 },
  { kind: 'cycles', label: 'Cycle lines', icon: '⫼', group: 'patterns', n: 2, drag: true },
  { kind: 'sine', label: 'Sine line', icon: '∿', group: 'patterns', n: 2, drag: true },
  { kind: 'long', label: 'Long position', icon: '⬆', group: 'measure', n: 1 },
  { kind: 'short', label: 'Short position', icon: '⬇', group: 'measure', n: 1 },
  // Created as a long / short with pos.prop (sized by the Prop calc engine); listed here so they can be picked.
  { kind: 'proplong', label: 'Prop long position', icon: '⇈', group: 'measure', n: 1 },
  { kind: 'propshort', label: 'Prop short position', icon: '⇊', group: 'measure', n: 1 },
  { kind: 'pricerange', label: 'Price range', icon: '↕', group: 'measure', n: 2, drag: true, alert: 'zone' },
  { kind: 'daterange', label: 'Date range', icon: '↔', group: 'measure', n: 2, drag: true },
  { kind: 'dprange', label: 'Date & price range', icon: '⤡', group: 'measure', n: 2, drag: true, alert: 'zone' },
  { kind: 'avwap', label: 'Anchored VWAP', icon: '〰', group: 'measure', n: 1 },
  { kind: 'frvp', label: 'Fixed range volume profile', icon: '▤', group: 'measure', n: 2, drag: true },
  { kind: 'forecast', label: 'Forecast', icon: '⇗', group: 'measure', n: 2, drag: true },
  { kind: 'barspattern', label: 'Bars pattern (copy bars)', icon: '⫶', group: 'measure', n: 3 },
  { kind: 'rect', label: 'Rectangle', icon: '▭', group: 'shapes', n: 2, drag: true, alert: 'zone' },
  { kind: 'rotrect', label: 'Rotated rectangle', icon: '◇', group: 'shapes', n: 3 },
  { kind: 'circle', label: 'Circle', icon: '○', group: 'shapes', n: 2, drag: true },
  { kind: 'ellipse', label: 'Ellipse', icon: '⬭', group: 'shapes', n: 2, drag: true },
  { kind: 'triangle', label: 'Triangle', icon: '△', group: 'shapes', n: 3 },
  { kind: 'polyline', label: 'Polyline', icon: '⌇', group: 'shapes', n: 0 },
  { kind: 'path', label: 'Path', icon: '⤳', group: 'shapes', n: 0 },
  { kind: 'arc', label: 'Arc', icon: '⌒', group: 'shapes', n: 3 },
  { kind: 'curve', label: 'Curve', icon: '⌢', group: 'shapes', n: 3 },
  { kind: 'doublecurve', label: 'Double curve', icon: '∽', group: 'shapes', n: 3 },
  { kind: 'text', label: 'Text', icon: 'T', group: 'annotation', n: 1 },
  { kind: 'note', label: 'Note / callout', icon: '🗨', group: 'annotation', n: 2, drag: true },
  { kind: 'pricelabel', label: 'Price label', icon: '🏷', group: 'annotation', n: 1 },
  { kind: 'flag', label: 'Flag', icon: '⚑', group: 'annotation', n: 1 },
  { kind: 'arrow', label: 'Arrow', icon: '➚', group: 'annotation', n: 2, drag: true },
  { kind: 'arrowup', label: 'Arrow marker up', icon: '⇧', group: 'annotation', n: 1 },
  { kind: 'arrowdown', label: 'Arrow marker down', icon: '⇩', group: 'annotation', n: 1 },
  { kind: 'signpost', label: 'Signpost', icon: '⚐', group: 'annotation', n: 1 },
  { kind: 'comment', label: 'Comment', icon: '💬', group: 'annotation', n: 1 },
  { kind: 'pricenote', label: 'Price note', icon: '📌', group: 'annotation', n: 2, drag: true },
  { kind: 'brush', label: 'Brush', icon: '✎', group: 'brushes', n: -1 },
  { kind: 'highlighter', label: 'Highlighter', icon: '🖍', group: 'brushes', n: -1 },
];

export const TOOL_BY_KIND = new Map<ToolKind, ToolDef>(TOOLS.map((t) => [t.kind, t]));

export const GROUPS: Array<{ id: ToolGroup; label: string }> = [
  { id: 'lines', label: 'Lines' },
  { id: 'fib', label: 'Fib & Gann' },
  { id: 'patterns', label: 'Patterns' },
  { id: 'measure', label: 'Projection' },
  { id: 'shapes', label: 'Shapes' },
  { id: 'annotation', label: 'Annotation' },
  { id: 'brushes', label: 'Brushes' },
];

export const FIB_RETRACE_LEVELS = DEFAULT_FIB_RATIOS;
export const FIB_EXT_LEVELS = [0, 0.382, 0.618, 1, 1.272, 1.618, 2, 2.618];
export const FIB_CHANNEL_LEVELS = [0, 0.382, 0.5, 0.618, 1, 1.618];
export const FIB_CIRCLE_LEVELS = [0.382, 0.5, 0.618, 1, 1.618, 2.618];
export const FIB_ARC_LEVELS = [0.382, 0.5, 0.618, 1];
export const FIB_FAN_LEVELS = [0, 0.25, 0.382, 0.5, 0.618, 0.75, 1];
export const FIB_WEDGE_LEVELS = [0.236, 0.382, 0.5, 0.618, 0.786, 1];
export const FIB_TIME_TREND_LEVELS = [0, 0.382, 0.5, 0.618, 1, 1.382, 1.618, 2, 2.618, 3.618, 4.236];

const COLOR: Partial<Record<ToolGroup, string>> = {
  lines: '#ffd54f',
  fib: '#80deea',
  patterns: '#b39ddb',
  measure: '#64b5f6',
  shapes: '#42a5f5',
  annotation: '#ffcc80',
  brushes: '#ef9a9a',
};

/** Default style + extras for a new object of `kind`. */
export function defaultsFor(kind: ToolKind): Pick<DObj, 'style' | 'levels' | 'pos' | 'text'> {
  const def = TOOL_BY_KIND.get(kind);
  const style: DStyle = { color: COLOR[def?.group ?? 'lines'] ?? '#ffd54f', width: 1, dash: 'solid' };
  const out: Pick<DObj, 'style' | 'levels' | 'pos' | 'text'> = { style };
  switch (kind) {
    case 'ray':
      style.extendRight = true;
      break;
    case 'extended':
      style.extendLeft = style.extendRight = true;
      break;
    case 'hline':
    case 'hray':
    case 'pricelabel':
      style.showPrice = true;
      break;
    case 'channel':
    case 'regression':
    case 'flattop':
    case 'disjoint':
    case 'rect':
    case 'rotrect':
    case 'circle':
    case 'ellipse':
    case 'triangle':
    case 'xabcd':
    case 'cypher':
    case 'pricerange':
    case 'daterange':
    case 'dprange':
      style.fill = style.color;
      style.fillAlpha = 0.1;
      break;
    case 'pitchfork':
    case 'schiff':
    case 'modschiff':
      style.extendRight = true;
      break;
    case 'fib':
      out.levels = [...FIB_RETRACE_LEVELS];
      style.showPrice = true;
      break;
    case 'ote':
      // Draw from the impulse origin to its extreme: 1 = origin (stop), 0 = extreme (TP1), negatives = targets.
      out.levels = [1, 0.79, 0.705, 0.62, 0.5, 0, -0.272, -0.618];
      style.color = '#ce93d8';
      style.fill = '#ce93d8';
      style.fillAlpha = 0.15;
      style.showPrice = true;
      break;
    case 'offib':
      // OF Fib Entry (Pack 26): first click = Fib 0 (the zone's far side, the stop), second = Fib 1 (the side price
      // taps). The 1.618 is the stop entry; the order steps down to 1.272 / 1 / 0.618 as price goes deeper.
      // Lines in the chart's text colour: the video's black lines on its white chart.
      // The video's settings: these six levels, Trend line on, "Don't extend", no background.
      out.levels = [0, 0.382, 0.618, 1, 1.272, 1.618];
      style.color = '#d1d4dc';
      style.showPrice = true;
      break;
    case 'drtfib':
      // Dealing Range Theory: drawn from one end of the range to the other; 1 / 0 = the two ends (DRH / DRL by price).
      out.levels = [1, 0.75, 0.5, 0.25, 0];
      style.color = '#4f8cff';
      style.fillAlpha = 0.07;
      style.showPrice = true;
      style.drtModel = 'continuation';
      break;
    case 'drtpredfib':
      // DRT Predictor (Pack 9): 1 / 0 = the range ends; eighths dotted.
      out.levels = [1, 0.875, 0.75, 0.625, 0.5, 0.375, 0.25, 0.125, 0];
      style.color = '#b388ff';
      style.fillAlpha = 0.07;
      style.showPrice = true;
      style.drtTarget = '50';
      break;
    case 'fibext':
      out.levels = [...FIB_EXT_LEVELS];
      style.showPrice = true;
      break;
    case 'fibchannel':
      out.levels = [...FIB_CHANNEL_LEVELS];
      style.extendRight = true;
      break;
    case 'fibcircles':
      out.levels = [...FIB_CIRCLE_LEVELS];
      break;
    case 'fibarcs':
      out.levels = [...FIB_ARC_LEVELS];
      break;
    case 'fibfan':
      out.levels = [...FIB_FAN_LEVELS];
      style.extendRight = true;
      break;
    case 'fibwedge':
      out.levels = [...FIB_WEDGE_LEVELS];
      break;
    case 'fibtimetrend':
      out.levels = [...FIB_TIME_TREND_LEVELS];
      break;
    case 'pitchfan':
      style.extendRight = true;
      break;
    case 'barspattern':
      style.color = '#90caf9';
      break;
    case 'long':
    case 'short':
    case 'proplong':
    case 'propshort':
      out.pos = { account: 10_000, riskPct: 1, ...(kind === 'proplong' || kind === 'propshort' ? { prop: true } : {}) };
      style.color = kind === 'long' || kind === 'proplong' ? '#26a69a' : '#ef5350';
      style.fillAlpha = 0.2;
      break;
    case 'text':
    case 'note':
    case 'flag':
    case 'signpost':
    case 'comment':
      out.text = kind === 'flag' ? '' : 'Text';
      style.fontSize = 13;
      break;
    case 'highlighter':
      style.color = '#ffeb3b';
      style.width = 14;
      break;
    case 'brush':
      style.width = 2;
      break;
    case 'avwap':
      style.color = '#ffd54f';
      break;
    case 'frvp':
      style.color = '#64b5f6';
      style.fill = '#64b5f6';
      style.fillAlpha = 0.45;
      break;
    case 'arrowup':
      style.color = '#26a69a';
      break;
    case 'arrowdown':
      style.color = '#ef5350';
      break;
    default:
      break;
  }
  return out;
}

let seq = 0;
export function newId(): string {
  return `d${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Fresh object of `kind` with defaults. */
export function makeObj(kind: ToolKind, pts: TP[], extra: Partial<DObj> = {}): DObj {
  const d = defaultsFor(kind);
  return { id: newId(), kind, pts: pts.map((p) => ({ ...p })), ...d, style: { ...d.style, ...(extra.style ?? {}) }, ...omit(extra, 'style') };
}

function omit<T extends object, K extends keyof T>(o: T, k: K): Omit<T, K> {
  const c = { ...o };
  delete c[k];
  return c;
}

export function cloneObj(d: DObj): DObj {
  return JSON.parse(JSON.stringify(d)) as DObj;
}

export function displayName(d: DObj): string {
  return d.name || (d.text && ['text', 'note', 'flag', 'signpost', 'comment'].includes(d.kind) ? `${TOOL_BY_KIND.get(d.kind)?.label}: ${d.text}` : TOOL_BY_KIND.get(d.kind)?.label ?? d.kind);
}

// ── Serialisation ────────────────────────────────────────────────────────────

export const DRAWINGS_V2 = 2;

export interface DrawingsFileV2 {
  version: number;
  symbol: string;
  savedAt: number;
  drawings: DObj[];
}

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isTP = (x: unknown): x is TP => !!x && typeof x === 'object' && isNum((x as TP).t) && isNum((x as TP).p);
const DASHES: Dash[] = ['solid', 'dash', 'dot'];

/** Structural validation of an untrusted v2 object; repairs a missing/invalid style. */
export function validateObj(x: unknown): DObj | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const d = x as Record<string, unknown>;
  if (typeof d.id !== 'string' || typeof d.kind !== 'string') return undefined;
  const def = TOOL_BY_KIND.get(d.kind as ToolKind);
  if (!def) return undefined;
  if (!Array.isArray(d.pts) || !d.pts.length || !d.pts.every(isTP)) return undefined;
  if (def.n > 0 && d.pts.length < def.n) return undefined;
  const base = defaultsFor(def.kind);
  const s = (d.style && typeof d.style === 'object' ? d.style : {}) as Record<string, unknown>;
  const style: DStyle = {
    ...base.style,
    ...(typeof s.color === 'string' ? { color: s.color } : {}),
    ...(isNum(s.width) && s.width > 0 && s.width <= 40 ? { width: s.width } : {}),
    ...(DASHES.includes(s.dash as Dash) ? { dash: s.dash as Dash } : {}),
    ...(typeof s.fill === 'string' ? { fill: s.fill } : {}),
    ...(isNum(s.fillAlpha) ? { fillAlpha: Math.max(0, Math.min(1, s.fillAlpha)) } : {}),
    ...(typeof s.extendLeft === 'boolean' ? { extendLeft: s.extendLeft } : {}),
    ...(typeof s.extendRight === 'boolean' ? { extendRight: s.extendRight } : {}),
    ...(typeof s.showPrice === 'boolean' ? { showPrice: s.showPrice } : {}),
    ...(typeof s.textColor === 'string' ? { textColor: s.textColor } : {}),
    ...(isNum(s.fontSize) ? { fontSize: s.fontSize } : {}),
    ...(s.bold === true ? { bold: true } : {}),
    ...(s.italic === true ? { italic: true } : {}),
    ...(s.drtModel === 'continuation' || s.drtModel === 'reversal' ? { drtModel: s.drtModel } : {}),
    ...(s.drtTarget === '25' || s.drtTarget === '50' || s.drtTarget === 'range' ? { drtTarget: s.drtTarget } : {}),
  };
  const out: DObj = { id: d.id, kind: def.kind, pts: (d.pts as TP[]).map((p) => ({ t: p.t, p: p.p })), style };
  if (typeof d.text === 'string') out.text = d.text;
  if (typeof d.name === 'string') out.name = d.name;
  if (d.locked === true) out.locked = true;
  if (d.hidden === true) out.hidden = true;
  const vis = validVisibility(d.vis);
  if (vis && !isDefaultVisibility(vis)) out.vis = vis;
  if (Array.isArray(d.levels) && d.levels.every(isNum)) out.levels = d.levels as number[];
  else if (base.levels) out.levels = base.levels;
  const pos = d.pos as Record<string, unknown> | undefined;
  if (pos && isNum(pos.account) && isNum(pos.riskPct)) {
    out.pos = { account: pos.account, riskPct: pos.riskPct, ...(isNum(pos.qty) ? { qty: pos.qty } : {}) };
    if (typeof pos.calc === 'boolean') out.pos.calc = pos.calc;
    if (pos.prop === true) out.pos.prop = true;
    if (typeof pos.ticket === 'boolean') out.pos.ticket = pos.ticket;
    if (pos.tMode === 'auto' || pos.tMode === 'risk' || pos.tMode === 'usd' || pos.tMode === 'pct') out.pos.tMode = pos.tMode;
    if (typeof pos.stake === 'boolean') out.pos.stake = pos.stake;
    if (pos.market === 'auto' || pos.market === 'fx' || pos.market === 'mt5' || pos.market === 'mult' || pos.market === 'fut') out.pos.market = pos.market;
    for (const k of POS_CALC_NUMS) {
      const v = pos[k];
      if (isNum(v)) out.pos[k] = v;
    }
  }
  else if (base.pos) out.pos = base.pos;
  return out;
}

/** v1 drawing (src/analysis/drawings.ts) → v2 object. */
export function migrateV1(d: V1Drawing): DObj {
  const s = d.style ?? {};
  const kind: ToolKind = d.kind;
  const base = defaultsFor(kind);
  const style: DStyle = {
    ...base.style,
    ...(s.color ? { color: s.color } : {}),
    ...(s.width ? { width: s.width } : {}),
    ...(s.dash && s.dash.length ? { dash: 'dash' as Dash } : {}),
    ...(s.fill ? { fill: s.fill } : {}),
  };
  const common = { id: d.id, ...(d.locked ? { locked: true } : {}), ...(d.hidden ? { hidden: true } : {}) };
  switch (d.kind) {
    case 'trendline':
      return { ...common, kind, pts: [d.a, d.b], style: { ...style, extendLeft: !!d.extendLeft, extendRight: !!d.extendRight } };
    case 'hline':
      return { ...common, kind, pts: [{ t: 0, p: d.p }], style };
    case 'rect':
      return { ...common, kind, pts: [d.a, d.b], style: { ...style, fill: style.fill ?? style.color, fillAlpha: 0.08 } };
    case 'fib':
      return { ...common, kind, pts: [d.a, d.b], style, levels: [...d.ratios] };
    case 'avwap':
      return { ...common, kind, pts: [d.anchor], style };
    case 'text':
      return { ...common, kind, pts: [d.at], style, text: d.text };
  }
}

export function serializeV2(symbol: string, drawings: DObj[], now = Date.now()): string {
  const f: DrawingsFileV2 = { version: DRAWINGS_V2, symbol, savedAt: now, drawings };
  return JSON.stringify(f);
}

/**
 * Parses a drawings file of any known version: v1 entries are migrated, invalid entries dropped. Throws on
 * malformed JSON, a non-drawings payload or a newer version.
 */
export function parseAnyVersion(json: string): DrawingsFileV2 {
  const raw = JSON.parse(json) as Partial<DrawingsFileV2>;
  if (!raw || typeof raw !== 'object' || typeof raw.symbol !== 'string' || !Array.isArray(raw.drawings)) throw new Error('not a drawings file');
  const v = raw.version ?? 1;
  if (v > DRAWINGS_V2) throw new Error(`drawings file version ${v} is newer than supported`);
  const drawings =
    v < 2
      ? raw.drawings.map(validateDrawing).filter((d): d is V1Drawing => !!d).map(migrateV1)
      : raw.drawings.map(validateObj).filter((d): d is DObj => !!d);
  return { version: DRAWINGS_V2, symbol: raw.symbol, savedAt: isNum(raw.savedAt) ? raw.savedAt : 0, drawings };
}

export const drawingsKeyV2 = (symbol: string) => `trademax.drawings.v2.${symbol.toUpperCase()}`;

export function saveObjs(store: KeyValueStore, symbol: string, drawings: DObj[]): void {
  // An empty list is still written, so a cleared chart does not re-migrate the old v1 file.
  store.setItem(drawingsKeyV2(symbol), serializeV2(symbol, drawings));
}

/** Loads v2 drawings; falls back to migrating the v1 file. Missing/corrupt → []. */
export function loadObjs(store: KeyValueStore, symbol: string): DObj[] {
  const s2 = store.getItem(drawingsKeyV2(symbol));
  if (s2) {
    try {
      return parseAnyVersion(s2).drawings;
    } catch {
      return [];
    }
  }
  const s1 = store.getItem(v1Key(symbol));
  if (!s1) return [];
  try {
    return parseAnyVersion(s1).drawings;
  } catch {
    return [];
  }
}
