/**
 * TradeMax IDE runtime: runs a user script once per bar, oldest to newest, like Pine Script.
 *
 * The script body is plain JavaScript (language A) or the JavaScript the TMScript / Pine compiler emits
 * (languages B and C). Each bar it sees that bar's values (open, high, low, close, … as numbers) and the
 * API (ta, math, plot, strategy, …). Nothing can reach a later bar: history goes through ref(x, k) /
 * bar(k) with k ≥ 0 only, every ta function keeps its own buffer of the values it was given, and the
 * strategy broker fills market orders at the NEXT bar's open (or this bar's close when the script asks
 * for process_orders_on_close). Stops are checked before targets inside a bar, gaps fill at the open.
 *
 * Stateful calls (ta.*, ref, persist, plot, input …) are keyed by their call order inside the bar (JS)
 * or by the call-site id the compiler passes through __c (TMScript / Pine), so a call that runs only on
 * some bars gets its own history — the same caveat Pine documents.
 *
 * Debug runs (opts.debug) also record every watched variable per bar (watch(), and every top-level
 * variable of compiled scripts), how often each source line ran and on which bars (breakpoints), the
 * strategy position per bar and the time spent — the IDE's time-travel debugger replays from these.
 */

/** Captured before a worker's lockdown() removes the global constructor. */
const compileFn = Function;

export type Lang = 'js' | 'tms' | 'pine';

export interface IdeBars {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
  delta?: number[];
}

export type InputType = 'int' | 'float' | 'bool' | 'string' | 'source' | 'color' | 'timeframe';
export interface InputDef {
  id: string;
  title: string;
  type: InputType;
  def: number | boolean | string;
  min?: number;
  max?: number;
  step?: number;
  options?: Array<string | number>;
  tooltip?: string;
  group?: string;
}
export interface PlotOut {
  id: string;
  title: string;
  color: string;
  style: string;
  width: number;
  values: number[];
  colors: Array<string | null>;
}
export interface HLineOut {
  id: string;
  price: number;
  title: string;
  color: string;
  style: string;
}
export interface FillOut {
  a: string;
  b: string;
  color: string;
}
export interface MarkOut {
  i: number;
  kind: 'shape' | 'label';
  shape: string;
  location: string;
  price?: number;
  text: string;
  color: string;
  textColor?: string;
  title?: string;
  id?: number;
}
export interface LineOut {
  id: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
  style: string;
  extend: string;
}
export interface LogOut {
  i: number;
  level: 'info' | 'warn' | 'error';
  msg: string;
}
export interface AlertOut {
  i: number;
  t: number;
  title: string;
  msg: string;
}
export interface TradeOut {
  id: string;
  dir: 1 | -1;
  qty: number;
  entryI: number;
  entryT: number;
  entry: number;
  exitI: number;
  exitT: number;
  exit: number;
  pnl: number;
  pnlPct: number;
  /** P&L in units of the initial stop risk, when a stop was set at entry. */
  r?: number;
  bars: number;
  exitReason: string;
  open?: boolean;
  comment?: string;
}
export interface StrategyStats {
  initial: number;
  net: number;
  netPct: number;
  trades: number;
  wins: number;
  winRate: number;
  profitFactor: number;
  avgTrade: number;
  avgWin: number;
  avgLoss: number;
  largestWin: number;
  largestLoss: number;
  maxDD: number;
  maxDDPct: number;
  expectancyR?: number;
  avgBars: number;
  longs: number;
  shorts: number;
  longNet: number;
  shortNet: number;
  commission: number;
  /** t-statistic of the per-trade returns: mean / stdev × √trades. */
  tStat: number;
}
export interface ScriptMeta {
  kind: 'indicator' | 'strategy' | 'none';
  title: string;
  shorttitle: string;
  overlay: boolean;
  initialCapital: number;
  qtyType: 'fixed' | 'percent_of_equity' | 'cash';
  qtyValue: number;
  commissionPct: number;
  slippage: number;
  pyramiding: number;
  onClose: boolean;
}
export interface ScriptError {
  msg: string;
  line?: number;
  col?: number;
  bar?: number;
}
export type WatchValue = number | string | boolean | null;
export interface IdeDebug {
  /** Variable → value at the end of each bar (watch() calls and compiled top-level variables). */
  watches: Record<string, WatchValue[]>;
  /** Source line → times it ran over the whole run. */
  hits: Record<number, number>;
  /** Source line → the bars it ran on (first 5000). */
  hitBars: Record<number, number[]>;
  /** Strategy position (signed size) at the end of each bar. */
  posSize: number[];
}
export interface IdeResult {
  meta: ScriptMeta;
  inputs: InputDef[];
  plots: PlotOut[];
  hlines: HLineOut[];
  fills: FillOut[];
  marks: MarkOut[];
  lines: LineOut[];
  bg: Array<string | null>;
  barColors: Array<string | null>;
  logs: LogOut[];
  alerts: AlertOut[];
  trades: TradeOut[];
  equity: number[];
  stats?: StrategyStats;
  bars: number;
  ms: number;
  error?: ScriptError;
  debug?: IdeDebug;
}
export interface RunOpts {
  inputs?: Record<string, unknown>;
  symbol?: string;
  tfMs?: number;
  mintick?: number;
  /** Compiled scripts: JS body line → source line (1-based; index 0 unused). */
  lineMap?: number[];
  /** Stop after this many log lines (default 500). */
  maxLogs?: number;
  /** Record watches, line hits and the position per bar for the debugger. */
  debug?: boolean;
  /** Overrides the script's commission (% per side) — the Tester's cost check. */
  commissionPct?: number;
}

// ── Colours (Pine's palette) ──
export const COLORS: Record<string, string> = {
  red: '#F23645',
  green: '#089981',
  blue: '#2962FF',
  orange: '#FF9800',
  yellow: '#FFEB3B',
  purple: '#9C27B0',
  aqua: '#00BCD4',
  lime: '#00E676',
  fuchsia: '#E040FB',
  maroon: '#880E4F',
  navy: '#311B92',
  olive: '#808000',
  teal: '#00897B',
  silver: '#B2B5BE',
  gray: '#787B86',
  white: '#FFFFFF',
  black: '#363A45',
};
function rgbOf(c: string): [number, number, number, number] | undefined {
  let m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(c);
  if (m) {
    const v = parseInt(m[1], 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255, m[2] ? parseInt(m[2], 16) / 255 : 1];
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(c);
  if (m) {
    const p = m[1].split(',').map((x) => parseFloat(x));
    return [p[0], p[1], p[2], p[3] ?? 1];
  }
  return undefined;
}
const rgba = (r: number, g: number, b: number, a: number) => `rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${+Math.max(0, Math.min(1, a)).toFixed(3)})`;

/** Thrown for mistakes in a script (wrong argument, look-ahead …); shown with the script line. */
export class ScriptFault extends Error {}
const fault = (m: string): never => {
  throw new ScriptFault(m);
};

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype;
/** Positional arguments by name, plus a trailing { name: value } object (how named arguments arrive). */
function norm(fn: string, args: unknown[], names: string[]): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  let n = args.length;
  if (n && isObj(args[n - 1])) {
    const last = args[n - 1] as Record<string, unknown>;
    for (const k of Object.keys(last)) if (!names.includes(k)) fault(`${fn}(): unknown argument "${k}" — it takes ${names.join(', ')}`);
    Object.assign(o, last);
    n--;
  }
  if (n > names.length) fault(`${fn}(): too many arguments — it takes ${names.join(', ')}`);
  for (let i = 0; i < n; i++) if (args[i] !== undefined) o[names[i]] = args[i];
  return o;
}
const num = (x: unknown, d = NaN): number => (x === undefined || x === null ? d : typeof x === 'boolean' ? (x ? 1 : 0) : Number(x));
const colorOf = (x: unknown, d: string): string | null => (x === null || (typeof x === 'number' && Number.isNaN(x)) ? null : typeof x === 'string' && x ? x : d);

/** The per-bar values and API objects, in the order the compiled function takes them. */
export const BAR_VARS = ['open', 'high', 'low', 'close', 'volume', 'delta', 'time', 'bar_index', 'last_bar_index', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'hour', 'minute', 'dayofweek', 'dayofmonth', 'month', 'year'] as const;
export const API_OBJECTS = [
  'barstate',
  'syminfo',
  'timeframe',
  'indicator',
  'strategy',
  'input',
  'ta',
  'math',
  'str',
  'color',
  'plot',
  'plotshape',
  'plotchar',
  'hline',
  'fill',
  'bgcolor',
  'barcolor',
  'label',
  'line',
  'alert',
  'alertcondition',
  'log',
  'print',
  'watch',
  'na',
  'nz',
  'isna',
  'fixnan',
  'ref',
  'bar',
  'persist',
  'shape',
  'location',
  'size',
  'plot_style',
  'hline_style',
  'line_style',
  'extend',
  'yloc',
  'display',
  '__c',
  '__v',
  '__f',
] as const;
export const PARAMS: readonly string[] = [...BAR_VARS, ...API_OBJECTS];

let probeOffset: number | undefined;
/** Lines the Function constructor adds above the body (the "use strict" line included). */
function headerLines(): number {
  if (probeOffset !== undefined) return probeOffset;
  try {
    (compileFn('a', '"use strict";\nthrow new Error("probe")') as () => void)();
  } catch (e) {
    const m = /<anonymous>:(\d+):\d+/.exec(String((e as Error).stack ?? ''));
    probeOffset = m ? +m[1] - 1 : 3;
  }
  return probeOffset ?? 3;
}
function errorLine(e: unknown, map?: number[]): { line?: number; col?: number } {
  const m = /<anonymous>:(\d+):(\d+)/.exec(String((e as Error)?.stack ?? ''));
  if (!m) return {};
  const jsLine = +m[1] - headerLines();
  if (jsLine < 1) return {};
  if (map) return { line: map[jsLine] ?? undefined };
  return { line: jsLine, col: +m[2] };
}

/** Compiles a script body once (syntax errors surface here). */
export function compileScript(js: string): { fn?: (...a: unknown[]) => unknown; error?: ScriptError } {
  try {
    const fn = compileFn(...PARAMS, `"use strict";\n${js}`) as (...a: unknown[]) => unknown;
    return { fn };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    return { error: { msg: `Syntax error: ${msg}`, line: syntaxLine(js) } };
  }
}
/** Best-effort line of a syntax error: the first line whose brackets / quotes stop balancing. */
export function syntaxLine(js: string): number | undefined {
  const stack: Array<{ c: string; line: number }> = [];
  const lines = js.split('\n');
  const pair: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  for (let l = 0; l < lines.length; l++) {
    const s = lines[l];
    let q = '';
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (q) {
        if (c === '\\') k++;
        else if (c === q) q = '';
        continue;
      }
      if (c === '/' && s[k + 1] === '/') break;
      if (c === '"' || c === "'" || c === '`') q = c;
      else if (c === '(' || c === '[' || c === '{') stack.push({ c, line: l + 1 });
      else if (pair[c]) {
        const t = stack.pop();
        if (!t || t.c !== pair[c]) return l + 1;
      }
    }
    if (q && q !== '`') return l + 1;
  }
  return stack.length ? stack[stack.length - 1].line : undefined;
}

// ── Indicator maths (incremental; each call site owns one state) ──
interface Hist {
  a: number[];
}
const tail = (h: Hist, len: number) => h.a.slice(Math.max(0, h.a.length - len));
const anyNa = (w: number[]) => w.some((v) => Number.isNaN(v));
const meanOf = (w: number[]) => w.reduce((s, v) => s + v, 0) / w.length;
function smaOf(h: Hist, len: number): number {
  if (h.a.length < len || len < 1) return NaN;
  const w = tail(h, len);
  return anyNa(w) ? NaN : meanOf(w);
}
function stdevOf(h: Hist, len: number): number {
  if (h.a.length < len || len < 1) return NaN;
  const w = tail(h, len);
  if (anyNa(w)) return NaN;
  const m = meanOf(w);
  return Math.sqrt(w.reduce((s, v) => s + (v - m) ** 2, 0) / len);
}
function wmaOf(h: Hist, len: number): number {
  if (h.a.length < len || len < 1) return NaN;
  const w = tail(h, len);
  if (anyNa(w)) return NaN;
  let s = 0;
  let ws = 0;
  for (let k = 0; k < len; k++) {
    s += w[k] * (k + 1);
    ws += k + 1;
  }
  return s / ws;
}
/** EMA-family smoother seeded with the SMA of its first `len` values (Pine's ta.ema / ta.rma). */
class Smoother {
  h: Hist = { a: [] };
  v = NaN;
  constructor(private alphaOf: (len: number) => number) {}
  next(x: number, len: number): number {
    if (Number.isNaN(this.v)) {
      this.h.a.push(x);
      if (Number.isNaN(x)) return this.v;
      const s = smaOf(this.h, len);
      if (!Number.isNaN(s)) this.v = s;
      return this.v;
    }
    if (Number.isNaN(x)) return this.v;
    const a = this.alphaOf(len);
    this.v = a * x + (1 - a) * this.v;
    return this.v;
  }
}
const emaS = () => new Smoother((l) => 2 / (l + 1));
const rmaS = () => new Smoother((l) => 1 / l);

interface PendingOrder {
  kind: 'entry' | 'close' | 'closeAll';
  id: string;
  dir: 1 | -1;
  qty?: number;
  limit?: number;
  stop?: number;
  comment?: string;
  placedI: number;
}
interface ExitOrder {
  id: string;
  from: string;
  stop?: number;
  limit?: number;
  profit?: number;
  loss?: number;
  trailPoints?: number;
  trailOffset?: number;
  comment?: string;
}
interface Position {
  id: string;
  dir: 1 | -1;
  qty: number;
  avg: number;
  entryI: number;
  entryT: number;
  risk?: number;
  best: number;
  comment?: string;
  /** Same-direction entries in this position (1 + adds), capped by meta.pyramiding. */
  entries: number;
}

export function strategyStats(trades: TradeOut[], equity: number[], initial: number, commission: number): StrategyStats {
  const closed = trades.filter((t) => !t.open);
  const wins = closed.filter((t) => t.pnl > 0);
  const losses = closed.filter((t) => t.pnl <= 0);
  const gp = wins.reduce((s, t) => s + t.pnl, 0);
  const gl = -losses.reduce((s, t) => s + t.pnl, 0);
  const net = closed.reduce((s, t) => s + t.pnl, 0);
  let peak = -Infinity;
  let maxDD = 0;
  let maxDDPct = 0;
  for (const e of equity) {
    if (!Number.isFinite(e)) continue;
    if (e > peak) peak = e;
    const dd = peak - e;
    if (dd > maxDD) maxDD = dd;
    if (peak > 0 && dd / peak > maxDDPct) maxDDPct = dd / peak;
  }
  const rs = closed.map((t) => t.r).filter((r): r is number => r !== undefined && Number.isFinite(r));
  const rets = closed.map((t) => t.pnlPct);
  const m = rets.length ? meanOf(rets) : 0;
  const sd = rets.length > 1 ? Math.sqrt(rets.reduce((s, v) => s + (v - m) ** 2, 0) / (rets.length - 1)) : 0;
  const longs = closed.filter((t) => t.dir === 1);
  const shorts = closed.filter((t) => t.dir === -1);
  return {
    initial,
    net,
    netPct: (net / initial) * 100,
    trades: closed.length,
    wins: wins.length,
    winRate: closed.length ? wins.length / closed.length : 0,
    profitFactor: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
    avgTrade: closed.length ? net / closed.length : 0,
    avgWin: wins.length ? gp / wins.length : 0,
    avgLoss: losses.length ? -gl / losses.length : 0,
    largestWin: wins.length ? Math.max(...wins.map((t) => t.pnl)) : 0,
    largestLoss: losses.length ? Math.min(...losses.map((t) => t.pnl)) : 0,
    maxDD,
    maxDDPct: maxDDPct * 100,
    expectancyR: rs.length ? meanOf(rs) : undefined,
    avgBars: closed.length ? meanOf(closed.map((t) => t.bars)) : 0,
    longs: longs.length,
    shorts: shorts.length,
    longNet: longs.reduce((s, t) => s + t.pnl, 0),
    shortNet: shorts.reduce((s, t) => s + t.pnl, 0),
    commission,
    tStat: sd > 0 ? (m / sd) * Math.sqrt(rets.length) : 0,
  };
}

const SOURCES = ['open', 'high', 'low', 'close', 'volume', 'delta', 'hl2', 'hlc3', 'ohlc4', 'hlcc4'];

/** Runs a compiled script body over the bars. Never throws: script errors come back in `error`. */
export function runScript(js: string, bars: IdeBars, opts: RunOpts = {}): IdeResult {
  const t0 = Date.now();
  const n = bars.close.length;
  const meta: ScriptMeta = {
    kind: 'none',
    title: 'Untitled',
    shorttitle: '',
    overlay: false,
    initialCapital: 10_000,
    qtyType: 'percent_of_equity',
    qtyValue: 100,
    commissionPct: 0,
    slippage: 0,
    pyramiding: 1,
    onClose: false,
  };
  const res: IdeResult = { meta, inputs: [], plots: [], hlines: [], fills: [], marks: [], lines: [], bg: new Array(n).fill(null), barColors: new Array(n).fill(null), logs: [], alerts: [], trades: [], equity: [], bars: n, ms: 0 };
  const dbg: IdeDebug | undefined = opts.debug ? { watches: {}, hits: {}, hitBars: {}, posSize: [] } : undefined;
  if (dbg) res.debug = dbg;
  const comp = compileScript(js);
  if (!comp.fn) {
    res.error = comp.error ? { ...comp.error, line: comp.error.line && opts.lineMap ? (opts.lineMap[comp.error.line] ?? comp.error.line) : comp.error.line } : { msg: 'compile failed' };
    res.ms = Date.now() - t0;
    return res;
  }
  const fn = comp.fn;
  const given = opts.inputs ?? {};
  const maxLogs = opts.maxLogs ?? 500;
  const delta = bars.delta ?? new Array(n).fill(0);
  let i = 0;

  // ── Call-site state ──
  let forced: number | undefined;
  let counter = 0;
  const occ = new Map<number, number>();
  const states = new Map<string, unknown>();
  const slot = (): string => {
    let id: number;
    if (forced !== undefined) {
      id = forced;
      forced = undefined;
    } else id = counter++;
    const k = occ.get(id) ?? 0;
    occ.set(id, k + 1);
    return k ? `${id}.${k}` : `${id}`;
  };
  const st = <T>(init: () => T): T => {
    const k = slot();
    let s = states.get(k) as T | undefined;
    if (s === undefined) {
      s = init();
      states.set(k, s);
    }
    return s;
  };
  const hist = (x: unknown): Hist => {
    const h = st<Hist>(() => ({ a: [] }));
    h.a.push(num(x));
    return h;
  };
  const __c = (id: number, f: (...a: unknown[]) => unknown, ...args: unknown[]) => {
    forced = id + 1_000_000;
    try {
      return f(...args);
    } finally {
      forced = undefined;
    }
  };
  const __v: Record<string, unknown> = {};
  /** Named series of compiled scripts (x[1] on a user variable). */
  const series = new Map<string, number[]>();
  const watchVal = (v: unknown): WatchValue => (typeof v === 'number' ? (Number.isFinite(v) ? +v.toPrecision(10) : null) : typeof v === 'boolean' || typeof v === 'string' ? v : v === null || v === undefined ? null : Array.isArray(v) ? String(v.map((x) => (typeof x === 'number' ? +x.toPrecision(6) : x))) : String(v));
  const watch = (name: unknown, v: unknown) => {
    if (dbg) {
      const k = String(name);
      let a = dbg.watches[k];
      if (!a) {
        a = new Array(n).fill(null);
        dbg.watches[k] = a;
      }
      a[i] = watchVal(v);
    }
    return v;
  };
  const __f = {
    push(name: string, v: unknown) {
      let a = series.get(name);
      if (!a) {
        a = new Array(n).fill(NaN);
        series.set(name, a);
      }
      a[i] = typeof v === 'boolean' ? (v ? 1 : 0) : num(v);
    },
    get(name: string, k: number, cur?: unknown) {
      k = Math.round(num(k, 0));
      if (k < 0) fault(`${name}[${k}]: a negative offset would read the future`);
      if (k === 0) return cur;
      const a = series.get(name);
      return a && i - k >= 0 ? a[i - k] : NaN;
    },
    hist(v: unknown, k: unknown) {
      const kk = Math.round(num(k, 0));
      if (kk < 0) fault(`[${kk}]: a negative offset would read the future`);
      const h = hist(v);
      const j = h.a.length - 1 - kk;
      return j >= 0 ? h.a[j] : NaN;
    },
    src: (name: string, k: unknown) => {
      const kk = Math.round(num(k, 0));
      if (kk < 0) fault(`${name}[${kk}]: a negative offset would read the future`);
      return src(name, i - kk);
    },
    /** Line breakpoint / coverage marker (compiled scripts). */
    hit(line: number) {
      if (!dbg) return;
      dbg.hits[line] = (dbg.hits[line] ?? 0) + 1;
      const b = (dbg.hitBars[line] ??= []);
      if (b[b.length - 1] !== i && b.length < 5000) b.push(i);
    },
    /** End-of-bar snapshot of compiled top-level variables. */
    dbg(o: Record<string, unknown>) {
      if (dbg) for (const k of Object.keys(o)) watch(k, o[k]);
    },
    time: {
      hour: (t: unknown) => new Date(num(t)).getUTCHours(),
      minute: (t: unknown) => new Date(num(t)).getUTCMinutes(),
      dayofweek: (t: unknown) => new Date(num(t)).getUTCDay() + 1,
      dayofmonth: (t: unknown) => new Date(num(t)).getUTCDate(),
      month: (t: unknown) => new Date(num(t)).getUTCMonth() + 1,
      year: (t: unknown) => new Date(num(t)).getUTCFullYear(),
    },
  };

  // ── Bar access ──
  function src(name: string, j: number): number {
    if (j < 0 || j >= n) return NaN;
    switch (name) {
      case 'open':
        return bars.open[j];
      case 'high':
        return bars.high[j];
      case 'low':
        return bars.low[j];
      case 'close':
        return bars.close[j];
      case 'volume':
        return bars.volume[j];
      case 'delta':
        return delta[j];
      case 'hl2':
        return (bars.high[j] + bars.low[j]) / 2;
      case 'hlc3':
        return (bars.high[j] + bars.low[j] + bars.close[j]) / 3;
      case 'ohlc4':
        return (bars.open[j] + bars.high[j] + bars.low[j] + bars.close[j]) / 4;
      case 'hlcc4':
        return (bars.high[j] + bars.low[j] + 2 * bars.close[j]) / 4;
      case 'time':
        return bars.time[j];
      default:
        return fault(`unknown source "${name}" — use ${SOURCES.join(', ')}`);
    }
  }
  const bar = (k: unknown = 0) => {
    const kk = Math.round(num(k, 0));
    if (kk < 0) fault('bar(k): k must be 0 or more — a negative k would read the future');
    const j = i - kk;
    return { open: src('open', j), high: src('high', j), low: src('low', j), close: src('close', j), volume: src('volume', j), delta: src('delta', j), time: src('time', j) };
  };
  const ref = (x: unknown, k: unknown = 1) => __f.hist(x, k);
  const trAt = (j: number) => (j <= 0 ? bars.high[j] - bars.low[j] : Math.max(bars.high[j] - bars.low[j], Math.abs(bars.high[j] - bars.close[j - 1]), Math.abs(bars.low[j] - bars.close[j - 1])));

  // ── Precomputed cumulative series (the value at j uses bars ≤ j only) ──
  let obvArr: number[] | undefined;
  let vwapArr: number[] | undefined;
  const obvAt = () => {
    if (!obvArr) {
      obvArr = new Array(n);
      let v = 0;
      for (let j = 0; j < n; j++) {
        if (j > 0) v += bars.close[j] > bars.close[j - 1] ? bars.volume[j] : bars.close[j] < bars.close[j - 1] ? -bars.volume[j] : 0;
        obvArr[j] = v;
      }
    }
    return obvArr[i];
  };
  const vwapAt = () => {
    if (!vwapArr) {
      vwapArr = new Array(n);
      let pv = 0;
      let vv = 0;
      let day = -1;
      for (let j = 0; j < n; j++) {
        const d = Math.floor(bars.time[j] / 86_400_000);
        if (d !== day) {
          day = d;
          pv = 0;
          vv = 0;
        }
        const p = (bars.high[j] + bars.low[j] + bars.close[j]) / 3;
        pv += p * bars.volume[j];
        vv += bars.volume[j];
        vwapArr[j] = vv > 0 ? pv / vv : p;
      }
    }
    return vwapArr[i];
  };

  // ── ta ──
  const L = (fn: string, x: unknown) => {
    const v = Math.round(num(x));
    if (!(v >= 1)) fault(`${fn}: length must be 1 or more (got ${String(x)})`);
    return v;
  };
  const highLowArgs = (fn: string, args: unknown[], def: 'high' | 'low'): [number, number] => (args.length >= 2 ? [num(args[0]), L(fn, args[1])] : [src(def, i), L(fn, args[0])]);
  const pivotArgs = (a: unknown[], def: 'high' | 'low'): [number, number, number] => (a.length >= 3 ? [num(a[0]), Math.round(num(a[1])), Math.round(num(a[2]))] : [src(def, i), Math.round(num(a[0])), Math.round(num(a[1]))]);
  const ta = {
    sma: (x: unknown, len: unknown) => smaOf(hist(x), L('ta.sma', len)),
    ema: (x: unknown, len: unknown) => st(emaS).next(num(x), L('ta.ema', len)),
    rma: (x: unknown, len: unknown) => st(rmaS).next(num(x), L('ta.rma', len)),
    wma: (x: unknown, len: unknown) => wmaOf(hist(x), L('ta.wma', len)),
    vwma: (x: unknown, len: unknown) => {
      const s = st(() => ({ pv: { a: [] } as Hist, v: { a: [] } as Hist }));
      const l = L('ta.vwma', len);
      s.pv.a.push(num(x) * bars.volume[i]);
      s.v.a.push(bars.volume[i]);
      const d = smaOf(s.v, l);
      return d ? smaOf(s.pv, l) / d : NaN;
    },
    hma: (x: unknown, len: unknown) => {
      const l = L('ta.hma', len);
      const s = st(() => ({ a: { a: [] } as Hist, c: { a: [] } as Hist }));
      s.a.a.push(num(x));
      s.c.a.push(2 * wmaOf(s.a, Math.max(1, Math.floor(l / 2))) - wmaOf(s.a, l));
      return wmaOf(s.c, Math.max(1, Math.floor(Math.sqrt(l))));
    },
    alma: (x: unknown, len: unknown, offset: unknown = 0.85, sigma: unknown = 6) => {
      const l = L('ta.alma', len);
      const h = hist(x);
      if (h.a.length < l) return NaN;
      const w = tail(h, l);
      const m = num(offset) * (l - 1);
      const s = l / num(sigma);
      let a = 0;
      let ws = 0;
      for (let k = 0; k < l; k++) {
        const wt = Math.exp(-((k - m) ** 2) / (2 * s * s));
        a += w[k] * wt;
        ws += wt;
      }
      return a / ws;
    },
    rsi: (x: unknown, len: unknown) => {
      const l = L('ta.rsi', len);
      const s = st(() => ({ prev: NaN, up: rmaS(), dn: rmaS() }));
      const v = num(x);
      const ch = v - s.prev;
      s.prev = v;
      if (Number.isNaN(ch)) return NaN;
      const u = s.up.next(Math.max(ch, 0), l);
      const d = s.dn.next(Math.max(-ch, 0), l);
      if (Number.isNaN(u) || Number.isNaN(d)) return NaN;
      return d === 0 ? 100 : u === 0 ? 0 : 100 - 100 / (1 + u / d);
    },
    get tr() {
      return trAt(i);
    },
    trOf: (_handleNa?: unknown) => trAt(i),
    atr: (len: unknown) => st(rmaS).next(trAt(i), L('ta.atr', len)),
    stdev: (x: unknown, len: unknown) => stdevOf(hist(x), L('ta.stdev', len)),
    variance: (x: unknown, len: unknown) => stdevOf(hist(x), L('ta.variance', len)) ** 2,
    dev: (x: unknown, len: unknown) => {
      const l = L('ta.dev', len);
      const h = hist(x);
      if (h.a.length < l) return NaN;
      const w = tail(h, l);
      const m = meanOf(w);
      return meanOf(w.map((v) => Math.abs(v - m)));
    },
    highest: (...a: unknown[]) => {
      const [v, l] = highLowArgs('ta.highest', a, 'high');
      const h = hist(v);
      return h.a.length < l ? NaN : Math.max(...tail(h, l));
    },
    lowest: (...a: unknown[]) => {
      const [v, l] = highLowArgs('ta.lowest', a, 'low');
      const h = hist(v);
      return h.a.length < l ? NaN : Math.min(...tail(h, l));
    },
    highestbars: (...a: unknown[]) => {
      const [v, l] = highLowArgs('ta.highestbars', a, 'high');
      const h = hist(v);
      if (h.a.length < l) return NaN;
      const w = tail(h, l);
      return w.lastIndexOf(Math.max(...w)) - (l - 1);
    },
    lowestbars: (...a: unknown[]) => {
      const [v, l] = highLowArgs('ta.lowestbars', a, 'low');
      const h = hist(v);
      if (h.a.length < l) return NaN;
      const w = tail(h, l);
      return w.lastIndexOf(Math.min(...w)) - (l - 1);
    },
    change: (x: unknown, len: unknown = 1) => {
      const l = Math.round(num(len, 1));
      const h = hist(x);
      const j = h.a.length - 1 - l;
      return j >= 0 ? h.a[h.a.length - 1] - h.a[j] : NaN;
    },
    mom: (x: unknown, len: unknown) => ta.change(x, len),
    roc: (x: unknown, len: unknown) => {
      const l = L('ta.roc', len);
      const h = hist(x);
      const j = h.a.length - 1 - l;
      return j >= 0 && h.a[j] !== 0 ? (100 * (h.a[h.a.length - 1] - h.a[j])) / h.a[j] : NaN;
    },
    crossover: (a: unknown, b: unknown) => {
      const s = st(() => ({ a: NaN, b: NaN }));
      const x = num(a);
      const y = num(b);
      const r = x > y && s.a <= s.b;
      s.a = x;
      s.b = y;
      return r;
    },
    crossunder: (a: unknown, b: unknown) => {
      const s = st(() => ({ a: NaN, b: NaN }));
      const x = num(a);
      const y = num(b);
      const r = x < y && s.a >= s.b;
      s.a = x;
      s.b = y;
      return r;
    },
    cross: (a: unknown, b: unknown) => {
      const s = st(() => ({ a: NaN, b: NaN }));
      const x = num(a);
      const y = num(b);
      const r = (x > y && s.a <= s.b) || (x < y && s.a >= s.b);
      s.a = x;
      s.b = y;
      return r;
    },
    rising: (x: unknown, len: unknown) => {
      const l = L('ta.rising', len);
      const h = hist(x);
      if (h.a.length <= l) return false;
      const w = tail(h, l + 1);
      for (let k = 1; k < w.length; k++) if (!(w[k] > w[k - 1])) return false;
      return true;
    },
    falling: (x: unknown, len: unknown) => {
      const l = L('ta.falling', len);
      const h = hist(x);
      if (h.a.length <= l) return false;
      const w = tail(h, l + 1);
      for (let k = 1; k < w.length; k++) if (!(w[k] < w[k - 1])) return false;
      return true;
    },
    macd: (x: unknown, fast: unknown = 12, slow: unknown = 26, sig: unknown = 9) => {
      const s = st(() => ({ f: emaS(), s: emaS(), g: emaS() }));
      const v = num(x);
      const m = s.f.next(v, L('ta.macd', fast)) - s.s.next(v, L('ta.macd', slow));
      const g = s.g.next(m, L('ta.macd', sig));
      return [m, g, m - g];
    },
    bb: (x: unknown, len: unknown, mult: unknown = 2) => {
      const l = L('ta.bb', len);
      const h = hist(x);
      const mid = smaOf(h, l);
      const dv = stdevOf(h, l) * num(mult, 2);
      return [mid, mid + dv, mid - dv];
    },
    bbw: (x: unknown, len: unknown, mult: unknown = 2) => {
      const [m, u, d] = ta.bb(x, len, mult);
      return m ? ((u - d) / m) * 100 : NaN;
    },
    kc: (x: unknown, len: unknown, mult: unknown = 1.5) => {
      const l = L('ta.kc', len);
      const s = st(() => ({ e: emaS(), r: emaS() }));
      const mid = s.e.next(num(x), l);
      const rng = s.r.next(trAt(i), l) * num(mult, 1.5);
      return [mid, mid + rng, mid - rng];
    },
    stoch: (x: unknown, hi: unknown, lo: unknown, len: unknown) => {
      const l = L('ta.stoch', len);
      const s = st(() => ({ h: { a: [] } as Hist, l: { a: [] } as Hist }));
      s.h.a.push(num(hi));
      s.l.a.push(num(lo));
      if (s.h.a.length < l) return NaN;
      const H = Math.max(...tail(s.h, l));
      const Lo = Math.min(...tail(s.l, l));
      return H === Lo ? 50 : (100 * (num(x) - Lo)) / (H - Lo);
    },
    cci: (x: unknown, len: unknown) => {
      const l = L('ta.cci', len);
      const h = hist(x);
      if (h.a.length < l) return NaN;
      const w = tail(h, l);
      const m = meanOf(w);
      const md = meanOf(w.map((v) => Math.abs(v - m)));
      return md ? (num(x) - m) / (0.015 * md) : 0;
    },
    mfi: (x: unknown, len: unknown) => {
      const l = L('ta.mfi', len);
      const s = st(() => ({ prev: NaN, up: { a: [] } as Hist, dn: { a: [] } as Hist }));
      const v = num(x);
      const mf = v * bars.volume[i];
      s.up.a.push(v > s.prev ? mf : 0);
      s.dn.a.push(v < s.prev ? mf : 0);
      s.prev = v;
      if (s.up.a.length < l) return NaN;
      const u = tail(s.up, l).reduce((a, b) => a + b, 0);
      const d = tail(s.dn, l).reduce((a, b) => a + b, 0);
      return d === 0 ? 100 : 100 - 100 / (1 + u / d);
    },
    wpr: (len: unknown) => {
      const l = L('ta.wpr', len);
      const s = st(() => ({ h: { a: [] } as Hist, l: { a: [] } as Hist }));
      s.h.a.push(bars.high[i]);
      s.l.a.push(bars.low[i]);
      if (s.h.a.length < l) return NaN;
      const H = Math.max(...tail(s.h, l));
      const Lo = Math.min(...tail(s.l, l));
      return H === Lo ? -50 : (-100 * (H - bars.close[i])) / (H - Lo);
    },
    get obv() {
      return obvAt();
    },
    get vwap() {
      return vwapAt();
    },
    vwapOf: (x: unknown) => {
      const s = st(() => ({ day: -1, pv: 0, v: 0 }));
      const d = Math.floor(bars.time[i] / 86_400_000);
      if (d !== s.day) {
        s.day = d;
        s.pv = 0;
        s.v = 0;
      }
      s.pv += num(x) * bars.volume[i];
      s.v += bars.volume[i];
      return s.v > 0 ? s.pv / s.v : num(x);
    },
    /** [line, direction]: direction −1 = up-trend (line below price), +1 = down-trend — Pine's convention. */
    supertrend: (factor: unknown, atrPeriod: unknown) => {
      const s = st(() => ({ atr: rmaS(), up: NaN, dn: NaN, st: NaN }));
      const a = s.atr.next(trAt(i), L('ta.supertrend', atrPeriod));
      const hl2 = (bars.high[i] + bars.low[i]) / 2;
      const f = num(factor, 3);
      let up = hl2 - f * a;
      let dn = hl2 + f * a;
      const pc = i > 0 ? bars.close[i - 1] : NaN;
      if (!Number.isNaN(s.up) && pc > s.up) up = Math.max(up, s.up);
      if (!Number.isNaN(s.dn) && pc < s.dn) dn = Math.min(dn, s.dn);
      let dir: number;
      if (Number.isNaN(s.st)) dir = 1;
      else if (s.st === s.dn) dir = bars.close[i] > dn ? -1 : 1;
      else dir = bars.close[i] < up ? 1 : -1;
      s.up = up;
      s.dn = dn;
      s.st = Number.isNaN(a) ? NaN : dir === -1 ? up : dn;
      return [s.st, dir];
    },
    dmi: (diLen: unknown, adxSmooth: unknown) => {
      const s = st(() => ({ tr: rmaS(), p: rmaS(), m: rmaS(), adx: rmaS() }));
      const l = L('ta.dmi', diLen);
      const upMove = i > 0 ? bars.high[i] - bars.high[i - 1] : NaN;
      const dnMove = i > 0 ? bars.low[i - 1] - bars.low[i] : NaN;
      const pdm = upMove > dnMove && upMove > 0 ? upMove : 0;
      const mdm = dnMove > upMove && dnMove > 0 ? dnMove : 0;
      const tr = s.tr.next(trAt(i), l);
      const p = (100 * s.p.next(i > 0 ? pdm : NaN, l)) / tr;
      const m = (100 * s.m.next(i > 0 ? mdm : NaN, l)) / tr;
      const dx = p + m ? (100 * Math.abs(p - m)) / (p + m) : NaN;
      return [p, m, s.adx.next(dx, L('ta.dmi', adxSmooth))];
    },
    sar: (start: unknown = 0.02, inc: unknown = 0.02, max: unknown = 0.2) => {
      const s = st(() => ({ sar: NaN, ep: NaN, af: 0, long: true }));
      const h = bars.high[i];
      const l = bars.low[i];
      if (i === 0 || Number.isNaN(s.sar)) {
        if (i > 0) {
          s.long = bars.close[i] >= bars.close[i - 1];
          s.sar = s.long ? Math.min(l, bars.low[i - 1]) : Math.max(h, bars.high[i - 1]);
          s.ep = s.long ? h : l;
          s.af = num(start);
        }
        return s.sar;
      }
      let sar = s.sar + s.af * (s.ep - s.sar);
      if (s.long) {
        sar = Math.min(sar, bars.low[i - 1], i > 1 ? bars.low[i - 2] : bars.low[i - 1]);
        if (l < sar) {
          s.long = false;
          sar = s.ep;
          s.ep = l;
          s.af = num(start);
        } else if (h > s.ep) {
          s.ep = h;
          s.af = Math.min(s.af + num(inc), num(max));
        }
      } else {
        sar = Math.max(sar, bars.high[i - 1], i > 1 ? bars.high[i - 2] : bars.high[i - 1]);
        if (h > sar) {
          s.long = true;
          sar = s.ep;
          s.ep = h;
          s.af = num(start);
        } else if (l < s.ep) {
          s.ep = l;
          s.af = Math.min(s.af + num(inc), num(max));
        }
      }
      s.sar = sar;
      return sar;
    },
    /** Pivot high confirmed `right` bars later: the value appears on the confirming bar (no look-ahead). */
    pivothigh: (...a: unknown[]) => {
      const [v, left, right] = pivotArgs(a, 'high');
      const h = hist(v);
      const w = left + right + 1;
      if (h.a.length < w) return NaN;
      const win = tail(h, w);
      const c = win[left];
      for (let k = 0; k < w; k++) if (k !== left && (k < left ? !(win[k] < c) : !(win[k] < c))) return NaN;
      return c;
    },
    pivotlow: (...a: unknown[]) => {
      const [v, left, right] = pivotArgs(a, 'low');
      const h = hist(v);
      const w = left + right + 1;
      if (h.a.length < w) return NaN;
      const win = tail(h, w);
      const c = win[left];
      for (let k = 0; k < w; k++) if (k !== left && !(win[k] > c)) return NaN;
      return c;
    },
    barssince: (cond: unknown) => {
      const s = st(() => ({ last: -1 }));
      if (cond) s.last = i;
      return s.last < 0 ? NaN : i - s.last;
    },
    valuewhen: (cond: unknown, x: unknown, occurrence: unknown = 0) => {
      const s = st(() => ({ v: [] as number[] }));
      if (cond) s.v.push(num(x));
      const k = s.v.length - 1 - Math.round(num(occurrence, 0));
      return k >= 0 ? s.v[k] : NaN;
    },
    cum: (x: unknown) => {
      const s = st(() => ({ v: 0 }));
      const v = num(x);
      if (!Number.isNaN(v)) s.v += v;
      return s.v;
    },
    linreg: (x: unknown, len: unknown, offset: unknown = 0) => {
      const l = L('ta.linreg', len);
      const h = hist(x);
      if (h.a.length < l) return NaN;
      const w = tail(h, l);
      let sx = 0;
      let sy = 0;
      let sxy = 0;
      let sxx = 0;
      for (let k = 0; k < l; k++) {
        sx += k;
        sy += w[k];
        sxy += k * w[k];
        sxx += k * k;
      }
      const slope = (l * sxy - sx * sy) / (l * sxx - sx * sx || 1);
      const icpt = (sy - slope * sx) / l;
      return icpt + slope * (l - 1 - num(offset, 0));
    },
    correlation: (a: unknown, b: unknown, len: unknown) => {
      const l = L('ta.correlation', len);
      const s = st(() => ({ a: { a: [] } as Hist, b: { a: [] } as Hist }));
      s.a.a.push(num(a));
      s.b.a.push(num(b));
      if (s.a.a.length < l) return NaN;
      const x = tail(s.a, l);
      const y = tail(s.b, l);
      const mx = meanOf(x);
      const my = meanOf(y);
      let c = 0;
      let vx = 0;
      let vy = 0;
      for (let k = 0; k < l; k++) {
        c += (x[k] - mx) * (y[k] - my);
        vx += (x[k] - mx) ** 2;
        vy += (y[k] - my) ** 2;
      }
      return vx && vy ? c / Math.sqrt(vx * vy) : NaN;
    },
    percentrank: (x: unknown, len: unknown) => {
      const l = L('ta.percentrank', len);
      const h = hist(x);
      if (h.a.length <= l) return NaN;
      const w = tail(h, l + 1);
      const cur = w[l];
      return (100 * w.slice(0, l).filter((v) => v <= cur).length) / l;
    },
    median: (x: unknown, len: unknown) => {
      const l = L('ta.median', len);
      const h = hist(x);
      if (h.a.length < l) return NaN;
      const w = tail(h, l).sort((p, q) => p - q);
      return l % 2 ? w[(l - 1) / 2] : (w[l / 2 - 1] + w[l / 2]) / 2;
    },
  };

  const math = {
    abs: Math.abs,
    max: (...a: unknown[]) => Math.max(...a.map((x) => num(x))),
    min: (...a: unknown[]) => Math.min(...a.map((x) => num(x))),
    avg: (...a: unknown[]) => meanOf(a.map((x) => num(x))),
    round: (x: unknown, prec?: unknown) => {
      const f = 10 ** Math.round(num(prec, 0));
      return Math.round(num(x) * f) / f;
    },
    floor: Math.floor,
    ceil: Math.ceil,
    sqrt: Math.sqrt,
    pow: Math.pow,
    log: Math.log,
    log10: Math.log10,
    exp: Math.exp,
    sign: Math.sign,
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    atan: Math.atan,
    pi: Math.PI,
    e: Math.E,
    sum: (x: unknown, len: unknown) => {
      const l = L('math.sum', len);
      const h = hist(x);
      return h.a.length < l ? NaN : tail(h, l).reduce((a, b) => a + b, 0);
    },
    todegrees: (x: unknown) => (num(x) * 180) / Math.PI,
    toradians: (x: unknown) => (num(x) * Math.PI) / 180,
  };
  const str = {
    tostring: (x: unknown, fmt?: unknown): string => {
      if (typeof x === 'number') {
        if (Number.isNaN(x)) return 'NaN';
        if (typeof fmt === 'number') return x.toFixed(fmt);
        if (typeof fmt === 'string' && fmt.includes('.') && /^[#0]*\.[#0]+$/.test(fmt)) return x.toFixed(fmt.split('.')[1].length);
        if (fmt === 'percent') return `${(x * 100).toFixed(2)}%`;
        return String(+x.toFixed(8));
      }
      return String(x);
    },
    length: (s: unknown) => String(s).length,
    contains: (s: unknown, t: unknown) => String(s).includes(String(t)),
    upper: (s: unknown) => String(s).toUpperCase(),
    lower: (s: unknown) => String(s).toLowerCase(),
    replace_all: (s: unknown, a: unknown, b: unknown) => String(s).split(String(a)).join(String(b)),
    format: (f: unknown, ...a: unknown[]) => String(f).replace(/\{(\d+)\}/g, (_, k) => str.tostring(a[+k])),
  };
  const color = {
    ...COLORS,
    new: (c: unknown, transp: unknown = 0) => {
      const p = rgbOf(String(c));
      return p ? rgba(p[0], p[1], p[2], p[3] * (1 - num(transp, 0) / 100)) : String(c);
    },
    rgb: (r: unknown, g: unknown, b: unknown, transp: unknown = 0) => rgba(num(r), num(g), num(b), 1 - num(transp, 0) / 100),
    from_gradient: (v: unknown, lo: unknown, hi: unknown, c1: unknown, c2: unknown) => {
      const a = rgbOf(String(c1));
      const b = rgbOf(String(c2));
      if (!a || !b) return String(c1);
      const t = Math.max(0, Math.min(1, (num(v) - num(lo)) / (num(hi) - num(lo) || 1)));
      return rgba(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t);
    },
  };

  // ── Declarations and inputs ──
  const declared = { done: false };
  const indicator = (...a: unknown[]) => {
    if (declared.done) return;
    declared.done = true;
    const o = norm('indicator', a, ['title', 'shorttitle', 'overlay', 'format', 'precision', 'max_bars_back', 'max_labels_count', 'max_lines_count', 'timeframe']);
    meta.kind = 'indicator';
    meta.title = String(o.title ?? 'Untitled');
    meta.shorttitle = String(o.shorttitle ?? '');
    meta.overlay = !!o.overlay;
  };
  const inputIds = new Set<string>();
  const mkInput = (type: InputType, fnName: string, a: unknown[]) => {
    const s = st(() => {
      const o = norm(fnName, a, ['defval', 'title', 'minval', 'maxval', 'step', 'tooltip', 'inline', 'group', 'confirm', 'options', 'display']);
      const title = String(o.title ?? (type === 'source' ? 'Source' : 'Input'));
      let id = title;
      for (let k = 2; inputIds.has(id); k++) id = `${title} ${k}`;
      inputIds.add(id);
      const def = o.defval ?? (type === 'bool' ? false : type === 'string' || type === 'timeframe' ? '' : type === 'source' ? 'close' : type === 'color' ? COLORS.blue : 0);
      const d: InputDef = {
        id,
        title,
        type,
        def: type === 'int' ? Math.round(num(def)) : type === 'float' ? num(def) : type === 'bool' ? !!def : String(def),
        min: o.minval === undefined ? undefined : num(o.minval),
        max: o.maxval === undefined ? undefined : num(o.maxval),
        step: o.step === undefined ? undefined : num(o.step),
        options: Array.isArray(o.options) ? (o.options as Array<string | number>) : undefined,
        tooltip: o.tooltip === undefined ? undefined : String(o.tooltip),
        group: o.group === undefined ? undefined : String(o.group),
      };
      if (type === 'source' && !SOURCES.includes(String(d.def))) fault(`input.source: "${String(d.def)}" is not a source — use ${SOURCES.join(', ')}`);
      res.inputs.push(d);
      let v: unknown = given[id] ?? d.def;
      if (type === 'int') v = Math.round(num(v, num(d.def)));
      else if (type === 'float') v = num(v, num(d.def));
      else if (type === 'bool') v = v === true || v === 'true';
      else v = String(v);
      if ((type === 'int' || type === 'float') && d.min !== undefined) v = Math.max(d.min, v as number);
      if ((type === 'int' || type === 'float') && d.max !== undefined) v = Math.min(d.max, v as number);
      if (type === 'source' && !SOURCES.includes(v as string)) v = d.def;
      return { d, v };
    });
    return type === 'source' ? src(String(s.v), i) : s.v;
  };
  /**
   * Inputs take (defval, title, …) like Pine. JavaScript scripts may write (title, defval, …): when the first
   * argument is text and the second is not, the two are swapped.
   */
  const swapTitle = (a: unknown[], isText: (x: unknown) => boolean) => (typeof a[0] === 'string' && a.length >= 2 && !isObj(a[1]) && (!isText(a[0]) || typeof a[1] !== 'string') ? [a[1], a[0], ...a.slice(2)] : a);
  const notText = () => false;
  const input = Object.assign(
    (...a: unknown[]) => {
      const b = typeof a[0] === 'string' && a.length >= 2 && typeof a[1] !== 'string' && !isObj(a[1]) ? [a[1], a[0], ...a.slice(2)] : a;
      const d = b[0];
      return mkInput(typeof d === 'boolean' ? 'bool' : typeof d === 'string' ? (SOURCES.includes(d) ? 'source' : 'string') : Number.isInteger(num(d)) ? 'int' : 'float', 'input', b);
    },
    {
      int: (...a: unknown[]) => mkInput('int', 'input.int', swapTitle(a, notText)),
      float: (...a: unknown[]) => mkInput('float', 'input.float', swapTitle(a, notText)),
      bool: (...a: unknown[]) => mkInput('bool', 'input.bool', swapTitle(a, notText)),
      /** (defval, title) — both text: the Pine order; a title first is recognised when the second is a source / option. */
      string: (...a: unknown[]) => mkInput('string', 'input.string', a),
      source: (...a: unknown[]) => mkInput('source', 'input.source', typeof a[0] === 'string' && !SOURCES.includes(a[0]) && typeof a[1] === 'string' ? [a[1], a[0], ...a.slice(2)] : a),
      color: (...a: unknown[]) => mkInput('color', 'input.color', typeof a[0] === 'string' && !/^(#|rgb)/i.test(a[0]) && typeof a[1] === 'string' ? [a[1], a[0], ...a.slice(2)] : a),
      timeframe: (...a: unknown[]) => mkInput('timeframe', 'input.timeframe', a),
    },
  );

  // ── Output ──
  const plot = (...a: unknown[]) => {
    const o = norm('plot', a, ['series', 'title', 'color', 'linewidth', 'style', 'trackprice', 'histbase', 'offset', 'join', 'editable', 'show_last', 'display', 'overlay']);
    const p = st(() => {
      const q: PlotOut = { id: `p${res.plots.length}`, title: String(o.title ?? `Plot ${res.plots.length + 1}`), color: colorOf(o.color, COLORS.blue) ?? COLORS.blue, style: String(o.style ?? 'line'), width: Math.max(1, Math.min(6, num(o.linewidth, 1))), values: new Array(n).fill(NaN), colors: new Array(n).fill(null) };
      res.plots.push(q);
      return q;
    });
    p.values[i] = num(o.series);
    p.colors[i] = o.color === undefined ? p.color : colorOf(o.color, p.color);
    return p.id;
  };
  const shapeAt = (fnName: string, a: unknown[], isChar: boolean) => {
    const o = norm(fnName, a, ['series', 'title', isChar ? 'char' : 'style', 'location', 'color', 'offset', 'text', 'textcolor', 'editable', 'size', 'display']);
    st(() => true);
    const v = o.series;
    if (!v || (typeof v === 'number' && Number.isNaN(v))) return;
    const loc = String(o.location ?? 'abovebar');
    res.marks.push({
      i,
      kind: 'shape',
      shape: isChar ? `char:${String(o.char ?? '★')}` : String(o.style ?? 'circle'),
      location: loc,
      price: loc === 'absolute' && typeof v === 'number' ? v : undefined,
      text: o.text === undefined ? '' : String(o.text),
      color: colorOf(o.color, COLORS.blue) ?? COLORS.blue,
      textColor: o.textcolor === undefined ? undefined : String(o.textcolor),
      title: o.title === undefined ? undefined : String(o.title),
    });
    if (res.marks.length > 20_000) res.marks.splice(0, res.marks.length - 20_000);
  };
  Object.assign(plot, { style_line: 'line', style_linebr: 'linebr', style_stepline: 'stepline', style_histogram: 'histogram', style_columns: 'columns', style_circles: 'circles', style_cross: 'cross', style_area: 'area' });
  const plotshape = (...a: unknown[]) => shapeAt('plotshape', a, false);
  const plotchar = (...a: unknown[]) => shapeAt('plotchar', a, true);
  const hline = (...a: unknown[]) => {
    const o = norm('hline', a, ['price', 'title', 'color', 'linestyle', 'linewidth', 'editable', 'display']);
    const h = st(() => {
      const q: HLineOut = { id: `h${res.hlines.length}`, price: num(o.price), title: String(o.title ?? ''), color: colorOf(o.color, COLORS.gray) ?? COLORS.gray, style: String(o.linestyle ?? 'dashed') };
      res.hlines.push(q);
      return q;
    });
    return h.id;
  };
  Object.assign(hline, { style_solid: 'solid', style_dashed: 'dashed', style_dotted: 'dotted' });
  const fill = (...a: unknown[]) => {
    const o = norm('fill', a, ['plot1', 'plot2', 'color', 'title', 'editable', 'fillgaps', 'display']);
    st(() => {
      res.fills.push({ a: String(o.plot1), b: String(o.plot2), color: colorOf(o.color, 'rgba(41,98,255,0.15)') ?? 'rgba(41,98,255,0.15)' });
      return true;
    });
  };
  const bgcolor = (...a: unknown[]) => {
    const o = norm('bgcolor', a, ['color', 'offset', 'editable', 'show_last', 'title', 'display']);
    res.bg[i] = colorOf(o.color, '') || null;
  };
  const barcolor = (...a: unknown[]) => {
    const o = norm('barcolor', a, ['color', 'offset', 'editable', 'show_last', 'title', 'display']);
    res.barColors[i] = colorOf(o.color, '') || null;
  };
  let objId = 0;
  const label = {
    new: (...a: unknown[]) => {
      const o = norm('label.new', a, ['x', 'y', 'text', 'xloc', 'yloc', 'color', 'style', 'textcolor', 'size', 'textalign', 'tooltip']);
      const x = Math.round(num(o.x, i));
      if (x > i) fault('label.new: x is a future bar — a label can only be placed on this bar or an earlier one');
      const id = ++objId;
      const yl = String(o.yloc ?? 'price');
      res.marks.push({ i: Math.max(0, x), kind: 'label', shape: String(o.style ?? 'label_down'), location: yl === 'abovebar' ? 'abovebar' : yl === 'belowbar' ? 'belowbar' : 'absolute', price: num(o.y), text: String(o.text ?? ''), color: colorOf(o.color, COLORS.blue) ?? COLORS.blue, textColor: o.textcolor === undefined ? '#ffffff' : String(o.textcolor), id });
      if (res.marks.length > 20_000) res.marks.splice(0, res.marks.length - 20_000);
      return id;
    },
    delete: (id: unknown) => {
      const k = res.marks.findIndex((m) => m.id === id);
      if (k >= 0) res.marks.splice(k, 1);
    },
    set_text: (id: unknown, t: unknown) => {
      const m = res.marks.find((x) => x.id === id);
      if (m) m.text = String(t);
    },
    set_xy: (id: unknown, x: unknown, y: unknown) => {
      const m = res.marks.find((q) => q.id === id);
      if (m) {
        m.i = Math.min(i, Math.round(num(x)));
        m.price = num(y);
      }
    },
    style_label_up: 'label_up',
    style_label_down: 'label_down',
    style_label_left: 'label_left',
    style_label_right: 'label_right',
    style_none: 'none',
  };
  const line = {
    new: (...a: unknown[]) => {
      const o = norm('line.new', a, ['x1', 'y1', 'x2', 'y2', 'xloc', 'extend', 'color', 'style', 'width']);
      const x1 = Math.round(num(o.x1));
      const x2 = Math.round(num(o.x2));
      if (x1 > i || x2 > i) fault('line.new: an x is a future bar — draw to this bar or earlier (use extend for a ray)');
      const id = ++objId;
      res.lines.push({ id, x1, y1: num(o.y1), x2, y2: num(o.y2), color: colorOf(o.color, COLORS.blue) ?? COLORS.blue, width: num(o.width, 1), style: String(o.style ?? 'solid'), extend: String(o.extend ?? 'none') });
      if (res.lines.length > 2000) res.lines.splice(0, res.lines.length - 2000);
      return id;
    },
    delete: (id: unknown) => {
      const k = res.lines.findIndex((l) => l.id === id);
      if (k >= 0) res.lines.splice(k, 1);
    },
    set_xy2: (id: unknown, x: unknown, y: unknown) => {
      const l = res.lines.find((q) => q.id === id);
      if (l) {
        l.x2 = Math.min(i, Math.round(num(x)));
        l.y2 = num(y);
      }
    },
    style_solid: 'solid',
    style_dashed: 'dashed',
    style_dotted: 'dotted',
  };
  const logAt =
    (level: LogOut['level']) =>
    (...a: unknown[]) => {
      if (res.logs.length >= maxLogs) return;
      res.logs.push({ i, level, msg: a.map((x) => (typeof x === 'number' ? str.tostring(x) : typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ') });
    };
  const log = { info: logAt('info'), warning: logAt('warn'), warn: logAt('warn'), error: logAt('error') };
  const print = logAt('info');
  const alert = (...a: unknown[]) => {
    const o = norm('alert', a, ['message', 'freq']);
    res.alerts.push({ i, t: bars.time[i], title: 'alert()', msg: String(o.message ?? '') });
  };
  const alertcondition = (...a: unknown[]) => {
    const o = norm('alertcondition', a, ['condition', 'title', 'message']);
    st(() => true);
    if (o.condition && !(typeof o.condition === 'number' && Number.isNaN(o.condition))) res.alerts.push({ i, t: bars.time[i], title: String(o.title ?? 'Alert'), msg: String(o.message ?? o.title ?? '') });
  };

  // ── Strategy broker ──
  let cash = meta.initialCapital;
  let commissionPaid = 0;
  let pos: Position | undefined;
  let pending: PendingOrder[] = [];
  let working: PendingOrder[] = [];
  const exits = new Map<string, ExitOrder>();
  const slip = (p: number, dir: number) => p + dir * meta.slippage * (opts.mintick ?? 0);
  const equityAt = (price: number) => cash + (pos ? pos.dir * pos.qty * (price - pos.avg) : 0);
  const sizeFor = (price: number, qty?: number) => {
    if (qty !== undefined && Number.isFinite(qty)) return Math.abs(qty);
    if (meta.qtyType === 'fixed') return meta.qtyValue;
    if (meta.qtyType === 'cash') return meta.qtyValue / price;
    return (Math.max(0, equityAt(price)) * meta.qtyValue) / 100 / price;
  };
  const closePos = (j: number, price: number, reason: string) => {
    if (!pos) return;
    const px = slip(price, -pos.dir);
    const fee = (pos.qty * px * meta.commissionPct) / 100;
    const gross = pos.dir * pos.qty * (px - pos.avg);
    const entryFee = (pos.qty * pos.avg * meta.commissionPct) / 100;
    cash += gross - fee;
    commissionPaid += fee;
    const pnl = gross - fee - entryFee;
    res.trades.push({
      id: pos.id,
      dir: pos.dir,
      qty: pos.qty,
      entryI: pos.entryI,
      entryT: pos.entryT,
      entry: pos.avg,
      exitI: j,
      exitT: bars.time[j],
      exit: px,
      pnl,
      pnlPct: ((pos.dir * (px - pos.avg)) / pos.avg) * 100 - meta.commissionPct * 2,
      r: pos.risk ? pnl / pos.risk : undefined,
      bars: j - pos.entryI,
      exitReason: reason,
      comment: pos.comment,
    });
    pos = undefined;
    exits.clear();
  };
  const openPos = (j: number, o: PendingOrder, price: number) => {
    if (pos && pos.dir === o.dir) {
      if (pos.entries >= meta.pyramiding) return;
      const add = sizeFor(price, o.qty);
      const px = slip(price, o.dir);
      const fee = (add * px * meta.commissionPct) / 100;
      cash -= fee;
      commissionPaid += fee;
      pos.avg = (pos.avg * pos.qty + px * add) / (pos.qty + add);
      pos.qty += add;
      pos.entries++;
      return;
    }
    if (pos) closePos(j, price, `reverse → ${o.id}`);
    const px = slip(price, o.dir);
    const qty = sizeFor(px, o.qty);
    if (!(qty > 0)) return;
    const fee = (qty * px * meta.commissionPct) / 100;
    cash -= fee;
    commissionPaid += fee;
    pos = { id: o.id, dir: o.dir, qty, avg: px, entryI: j, entryT: bars.time[j], best: px, comment: o.comment, entries: 1 };
  };
  /** Exit levels of the open position from its strategy.exit order (absolute, or ticks from the entry). */
  const exitLevels = () => {
    if (!pos) return undefined;
    const e = exits.get(pos.id) ?? exits.get('');
    if (!e) return undefined;
    const tick = opts.mintick ?? 0;
    let stop = e.stop;
    let limit = e.limit;
    if (stop === undefined && e.loss !== undefined && tick) stop = pos.avg - pos.dir * e.loss * tick;
    if (limit === undefined && e.profit !== undefined && tick) limit = pos.avg + pos.dir * e.profit * tick;
    if (e.trailOffset !== undefined && tick) {
      const act = e.trailPoints === undefined ? true : pos.dir * (pos.best - pos.avg) >= e.trailPoints * tick;
      if (act) {
        const tr = pos.best - pos.dir * e.trailOffset * tick;
        stop = stop === undefined ? tr : pos.dir === 1 ? Math.max(stop, tr) : Math.min(stop, tr);
      }
    }
    return { stop, limit, e };
  };
  const processOrders = (j: number, at: number) => {
    for (const o of pending) {
      if (o.kind === 'closeAll') closePos(j, at, o.comment ?? 'close all');
      else if (o.kind === 'close') {
        if (pos && (pos.id === o.id || o.id === '')) closePos(j, at, o.comment ?? `close ${o.id}`);
      } else if (o.limit === undefined && o.stop === undefined) openPos(j, o, at);
      else working.push(o);
    }
    pending = [];
  };
  const processIntrabar = (j: number) => {
    const h = bars.high[j];
    const l = bars.low[j];
    const o0 = bars.open[j];
    const still: PendingOrder[] = [];
    for (const o of working) {
      let fillAt: number | undefined;
      if (o.limit !== undefined) {
        if (o.dir === 1 && l <= o.limit) fillAt = Math.min(o0, o.limit);
        if (o.dir === -1 && h >= o.limit) fillAt = Math.max(o0, o.limit);
      } else if (o.stop !== undefined) {
        if (o.dir === 1 && h >= o.stop) fillAt = Math.max(o0, o.stop);
        if (o.dir === -1 && l <= o.stop) fillAt = Math.min(o0, o.stop);
      }
      if (fillAt !== undefined) openPos(j, o, fillAt);
      else still.push(o);
    }
    working = still;
    const lv = exitLevels();
    if (pos && lv) {
      if (pos.risk === undefined && lv.stop !== undefined) pos.risk = Math.abs(pos.avg - lv.stop) * pos.qty || undefined;
      const d = pos.dir;
      if (lv.stop !== undefined && (d === 1 ? l <= lv.stop : h >= lv.stop)) closePos(j, d === 1 ? Math.min(o0, lv.stop) : Math.max(o0, lv.stop), lv.e.comment ?? `stop ${lv.e.id}`);
      else if (lv.limit !== undefined && (d === 1 ? h >= lv.limit : l <= lv.limit)) closePos(j, d === 1 ? Math.max(o0, lv.limit) : Math.min(o0, lv.limit), lv.e.comment ?? `target ${lv.e.id}`);
    }
    if (pos) pos.best = pos.dir === 1 ? Math.max(pos.best, h) : Math.min(pos.best, l);
  };
  const DIR = (x: unknown): 1 | -1 => (x === -1 || x === 'short' || x === false ? -1 : 1);
  const optNum = (x: unknown) => (x === undefined || x === null || Number.isNaN(num(x)) ? undefined : num(x));
  const strategy = Object.assign(
    (...a: unknown[]) => {
      if (declared.done) return;
      declared.done = true;
      const o = norm('strategy', a, [
        'title',
        'shorttitle',
        'overlay',
        'format',
        'precision',
        'scale',
        'pyramiding',
        'calc_on_order_fills',
        'calc_on_every_tick',
        'max_bars_back',
        'backtest_fill_limits_assumption',
        'default_qty_type',
        'default_qty_value',
        'initial_capital',
        'currency',
        'slippage',
        'commission_type',
        'commission_value',
        'process_orders_on_close',
        'close_entries_rule',
        'margin_long',
        'margin_short',
        'max_lines_count',
        'max_labels_count',
      ]);
      meta.kind = 'strategy';
      meta.title = String(o.title ?? 'Untitled strategy');
      meta.shorttitle = String(o.shorttitle ?? '');
      meta.overlay = o.overlay === undefined ? true : !!o.overlay;
      meta.initialCapital = num(o.initial_capital, 10_000);
      const qt = String(o.default_qty_type ?? 'percent_of_equity');
      meta.qtyType = qt === 'fixed' || qt === 'cash' ? qt : 'percent_of_equity';
      meta.qtyValue = num(o.default_qty_value, meta.qtyType === 'fixed' ? 1 : 100);
      meta.commissionPct = num(o.commission_value, 0);
      meta.slippage = num(o.slippage, 0);
      meta.pyramiding = Math.max(1, num(o.pyramiding, 1));
      meta.onClose = !!o.process_orders_on_close;
      if (opts.commissionPct !== undefined) meta.commissionPct = opts.commissionPct;
      cash = meta.initialCapital;
    },
    {
      long: 1 as const,
      short: -1 as const,
      fixed: 'fixed',
      percent_of_equity: 'percent_of_equity',
      cash: 'cash',
      commission: { percent: 'percent' },
      entry: (...a: unknown[]) => {
        const o = norm('strategy.entry', a, ['id', 'direction', 'qty', 'limit', 'stop', 'oca_name', 'oca_type', 'comment', 'alert_message', 'disable_alert']);
        if (meta.kind !== 'strategy') fault('strategy.entry: declare the script with strategy(…) first');
        const ord: PendingOrder = { kind: 'entry', id: String(o.id ?? 'entry'), dir: DIR(o.direction), qty: optNum(o.qty), limit: optNum(o.limit), stop: optNum(o.stop), comment: o.comment === undefined ? undefined : String(o.comment), placedI: i };
        working = working.filter((w) => w.id !== ord.id);
        pending = pending.filter((p) => !(p.kind === 'entry' && p.id === ord.id));
        pending.push(ord);
      },
      close: (...a: unknown[]) => {
        const o = norm('strategy.close', a, ['id', 'comment', 'qty', 'qty_percent', 'alert_message', 'immediately', 'disable_alert']);
        pending.push({ kind: 'close', id: String(o.id ?? ''), dir: 1, comment: o.comment === undefined ? undefined : String(o.comment), placedI: i });
      },
      close_all: (...a: unknown[]) => {
        const o = norm('strategy.close_all', a, ['comment', 'alert_message', 'immediately', 'disable_alert']);
        pending.push({ kind: 'closeAll', id: '', dir: 1, comment: o.comment === undefined ? undefined : String(o.comment), placedI: i });
      },
      cancel: (id: unknown) => {
        working = working.filter((w) => w.id !== String(id));
        pending = pending.filter((p) => p.id !== String(id));
      },
      cancel_all: () => {
        working = [];
        pending = pending.filter((p) => p.kind !== 'entry');
      },
      exit: (...a: unknown[]) => {
        const o = norm('strategy.exit', a, ['id', 'from_entry', 'qty', 'qty_percent', 'profit', 'limit', 'loss', 'stop', 'trail_price', 'trail_points', 'trail_offset', 'oca_name', 'comment', 'comment_profit', 'comment_loss', 'comment_trailing', 'alert_message', 'disable_alert']);
        const e: ExitOrder = { id: String(o.id ?? 'exit'), from: String(o.from_entry ?? ''), stop: optNum(o.stop), limit: optNum(o.limit), profit: optNum(o.profit), loss: optNum(o.loss), trailPoints: optNum(o.trail_points), trailOffset: optNum(o.trail_offset), comment: o.comment === undefined ? undefined : String(o.comment) };
        exits.set(e.from, e);
      },
    },
  );
  Object.defineProperties(strategy, {
    position_size: { get: () => (pos ? pos.dir * pos.qty : 0) },
    position_avg_price: { get: () => (pos ? pos.avg : NaN) },
    position_entry_name: { get: () => pos?.id ?? '' },
    equity: { get: () => equityAt(bars.close[i]) },
    netprofit: { get: () => cash - meta.initialCapital },
    openprofit: { get: () => (pos ? pos.dir * pos.qty * (bars.close[i] - pos.avg) : 0) },
    initial_capital: { get: () => meta.initialCapital },
    closedtrades: { get: () => res.trades.length },
    opentrades: { get: () => (pos ? 1 : 0) },
    wintrades: { get: () => res.trades.filter((t) => t.pnl > 0).length },
    losstrades: { get: () => res.trades.filter((t) => t.pnl <= 0).length },
  });

  const persist = <T>(init: T): T => st(() => (typeof init === 'object' && init !== null ? (JSON.parse(JSON.stringify(init)) as T) : init));
  const fixnan = (x: unknown) => {
    const s = st(() => ({ v: NaN }));
    const v = num(x);
    if (!Number.isNaN(v)) s.v = v;
    return s.v;
  };
  const nz = (x: unknown, d: unknown = 0) => (x === undefined || x === null || (typeof x === 'number' && Number.isNaN(x)) ? d : x);
  const isna = (x: unknown) => x === undefined || x === null || (typeof x === 'number' && Number.isNaN(x));
  const barstate = { isfirst: false, islast: false, isconfirmed: true, isnew: true, ishistory: true, isrealtime: false };
  const syminfo = { ticker: opts.symbol ?? '', tickerid: opts.symbol ?? '', mintick: opts.mintick ?? 0.01, type: '' };
  const tfMs = opts.tfMs ?? 60_000;
  const timeframe = { period: tfMs >= 86_400_000 ? `${tfMs / 86_400_000}D` : tfMs >= 60_000 ? `${tfMs / 60_000}` : `${tfMs / 1000}S`, in_seconds: tfMs / 1000, isintraday: tfMs < 86_400_000, isdaily: tfMs === 86_400_000, multiplier: tfMs / 60_000 };
  const shape = { triangleup: 'triangleup', triangledown: 'triangledown', circle: 'circle', cross: 'cross', xcross: 'xcross', arrowup: 'arrowup', arrowdown: 'arrowdown', labelup: 'labelup', labeldown: 'labeldown', square: 'square', diamond: 'diamond', flag: 'flag' };
  const location = { abovebar: 'abovebar', belowbar: 'belowbar', top: 'top', bottom: 'bottom', absolute: 'absolute' };
  const size = { auto: 'auto', tiny: 'tiny', small: 'small', normal: 'normal', large: 'large', huge: 'huge' };
  const plot_style = { line: 'line', linebr: 'linebr', stepline: 'stepline', histogram: 'histogram', columns: 'columns', circles: 'circles', cross: 'cross', area: 'area' };
  const hline_style = { solid: 'solid', dashed: 'dashed', dotted: 'dotted' };
  const extend = { none: 'none', left: 'left', right: 'right', both: 'both' };
  const yloc = { price: 'price', abovebar: 'abovebar', belowbar: 'belowbar' };
  const display = { all: 'all', none: 'none' };

  const api: Record<(typeof API_OBJECTS)[number], unknown> = {
    barstate,
    syminfo,
    timeframe,
    indicator,
    strategy,
    input,
    ta,
    math,
    str,
    color,
    plot,
    plotshape,
    plotchar,
    hline,
    fill,
    bgcolor,
    barcolor,
    label,
    line,
    alert,
    alertcondition,
    log,
    print,
    watch,
    na: NaN,
    nz,
    isna,
    fixnan,
    ref,
    bar,
    persist,
    shape,
    location,
    size,
    plot_style,
    hline_style,
    line_style: hline_style,
    extend,
    yloc,
    display,
    __c,
    __v,
    __f,
  };
  const apiArgs = API_OBJECTS.map((k) => api[k]);
  try {
    for (i = 0; i < n; i++) {
      counter = 0;
      occ.clear();
      if (meta.kind === 'strategy') {
        processOrders(i, bars.open[i]);
        processIntrabar(i);
      }
      barstate.isfirst = i === 0;
      barstate.islast = i === n - 1;
      const o = bars.open[i];
      const h = bars.high[i];
      const l = bars.low[i];
      const c = bars.close[i];
      const t = bars.time[i];
      const d = new Date(t);
      fn(o, h, l, c, bars.volume[i], delta[i], t, i, n - 1, (h + l) / 2, (h + l + c) / 3, (o + h + l + c) / 4, (h + l + 2 * c) / 4, d.getUTCHours(), d.getUTCMinutes(), d.getUTCDay() + 1, d.getUTCDate(), d.getUTCMonth() + 1, d.getUTCFullYear(), ...apiArgs);
      if (meta.kind === 'strategy') {
        // process_orders_on_close: market orders fill at this bar's close.
        if (meta.onClose && pending.length) processOrders(i, c);
        res.equity.push(equityAt(c));
      }
      if (dbg) dbg.posSize.push(pos ? pos.dir * pos.qty : 0);
    }
  } catch (e) {
    const where = errorLine(e, opts.lineMap);
    res.error = { msg: e instanceof ScriptFault ? e.message : `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`, ...where, bar: i };
  }
  if (meta.kind === 'strategy') {
    const p = pos as Position | undefined;
    if (p && n) {
      const c = bars.close[n - 1];
      res.trades.push({ id: p.id, dir: p.dir, qty: p.qty, entryI: p.entryI, entryT: p.entryT, entry: p.avg, exitI: n - 1, exitT: bars.time[n - 1], exit: c, pnl: p.dir * p.qty * (c - p.avg), pnlPct: ((p.dir * (c - p.avg)) / p.avg) * 100, bars: n - 1 - p.entryI, exitReason: 'open', open: true, comment: p.comment });
    }
    res.stats = strategyStats(res.trades, res.equity, meta.initialCapital, commissionPaid);
  }
  res.ms = Date.now() - t0;
  return res;
}
