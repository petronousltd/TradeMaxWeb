import { footprintAbsorption } from '../core/absorption';
import { findImbalances, stackedImbalances } from '../core/imbalance';
import { inWindow, sessionKey } from '../core/session';
import { FootprintBar, PriceGrid } from '../core/types';
import { Broker, Fill } from '../exec/paper';
import { StrategyEvent } from './creamer';
import { RiskConfig, RiskManager } from './risk';

/**
 * Declarative, no-code rule strategies (the equivalent of Sierra Chart "spreadsheet studies" / a strategy builder).
 *
 *   Operand    = constant | $param | series[offset] | operand (+ − × ÷) operand
 *   series     = bar field (open … trades) | derived series (sma, ema, highest, lowest, cvd, vwap, atr, …)
 *   Condition  = operand comparator operand | operand (truthy, ≠ 0) | AND / OR / NOT groups
 *
 * Every series is computed incrementally on *closed* footprint bars only, so a rule can never see the future:
 * `close[1]` is the previous closed bar, `close` (= `close[0]`) the bar that just closed. Values that are not
 * defined yet (warm-up) are NaN and make every comparison false.
 *
 * Text syntax (round-trips through parseCondition / printCondition):
 *   close crossesAbove vwap AND deltaPct > 0.2
 *   (low < lowest(low, 20)[1] OR absorption(bullish)) AND NOT barsSinceSessionOpen < 3
 *   close > vwapUpper(2) - atr(14) * 0.5 AND sma(delta, $len) > 0
 */

// ── Model ───────────────────────────────────────────────────────────────────

export const BAR_FIELDS = ['open', 'high', 'low', 'close', 'volume', 'delta', 'maxDelta', 'minDelta', 'trades'] as const;
export type BarField = (typeof BAR_FIELDS)[number];

export type Comparator = '>' | '<' | '>=' | '<=' | 'crossesAbove' | 'crossesBelow';
export const COMPARATORS: readonly Comparator[] = ['>=', '<=', '>', '<', 'crossesAbove', 'crossesBelow'];

/** Number, a strategy parameter reference ("$len"), or an identifier argument (source series, side, bias). */
export type Arg = number | string;

export type Operand =
  | { kind: 'const'; value: number | string }
  | { kind: 'series'; fn: string; args: Arg[]; offset: number }
  | { kind: 'math'; op: '+' | '-' | '*' | '/'; a: Operand; b: Operand };

export type Condition =
  | { kind: 'cmp'; left: Operand; op: Comparator; right: Operand }
  | { kind: 'truthy'; operand: Operand }
  | { kind: 'and'; all: Condition[] }
  | { kind: 'or'; any: Condition[] }
  | { kind: 'not'; cond: Condition };

export interface SideRules {
  entry: Condition;
  exit?: Condition;
}

export interface StopRule {
  /**
   * atr:     value × ATR(atrPeriod) from the signal close
   * ticks:   value × rowSize (one row = one tick on the footprint grid)
   * percent: value % of the signal close
   * swing:   beyond the lowest low / highest high of the last `value` closed bars, plus `buffer` ticks
   */
  type: 'atr' | 'ticks' | 'percent' | 'swing';
  value: number;
  /** ATR period for type 'atr'. Default 14. */
  atrPeriod?: number;
  /** Extra ticks beyond the swing for type 'swing'. Default 0. */
  buffer?: number;
}

export interface TargetRule {
  /** r: value × initial risk · ticks: value × rowSize · atr: value × ATR(atrPeriod) · none: exit by rule/stop only. */
  type: 'r' | 'ticks' | 'atr' | 'none';
  value: number;
  atrPeriod?: number;
}

export interface RuleSession {
  /** IANA zone, e.g. "America/New_York". */
  tz: string;
  /** Entry window start, local "HH:MM". */
  start: string;
  /** Entry window length in minutes. */
  minutes: number;
  /** Local "HH:MM" at which cvd / vwap / barsSinceSessionOpen and the risk session reset. Default = start. */
  resetAt?: string;
  /** Flatten an open position on the first closed bar outside the window. Default false. */
  flatOutside?: boolean;
}

export interface RuleStrategy {
  name: string;
  /** Bar timeframe the rules were designed for (backtests use it when no timeframe is passed). */
  timeframeMs?: number;
  /** Named numeric parameters referenced as $name in conditions (optimisable via "params.name"). */
  params?: Record<string, number>;
  long?: SideRules;
  short?: SideRules;
  stop: StopRule;
  target: TargetRule;
  risk: Partial<RiskConfig>;
  session?: RuleSession;
  /** Flatten after this many closed bars in the trade (0/undefined = off). */
  maxBarsInTrade?: number;
}

/** Same as RuleStrategy, but conditions may be given as text (normalised by validateStrategy). */
export type RuleStrategyInput = Omit<RuleStrategy, 'long' | 'short'> & {
  long?: { entry: Condition | string; exit?: Condition | string };
  short?: { entry: Condition | string; exit?: Condition | string };
};

// ── Series catalogue ────────────────────────────────────────────────────────

type ArgKind = 'source' | 'int' | 'num' | 'side' | 'bias';

/** Zero-argument series usable as the source of sma/ema/highest/lowest. */
export const SOURCE_SERIES = [...BAR_FIELDS, 'deltaPct', 'cvd', 'vwap', 'barsSinceSessionOpen'] as const;

export const SERIES_SPECS: Readonly<Record<string, { args: ArgKind[]; help: string }>> = {
  open: { args: [], help: 'bar open' },
  high: { args: [], help: 'bar high' },
  low: { args: [], help: 'bar low' },
  close: { args: [], help: 'bar close' },
  volume: { args: [], help: 'bar volume' },
  delta: { args: [], help: 'ask − bid volume' },
  maxDelta: { args: [], help: 'highest running delta inside the bar' },
  minDelta: { args: [], help: 'lowest running delta inside the bar' },
  trades: { args: [], help: 'number of prints' },
  deltaPct: { args: [], help: 'delta / volume (0 when volume is 0)' },
  cvd: { args: [], help: 'cumulative delta, reset each session' },
  vwap: { args: [], help: 'session VWAP from footprint levels' },
  barsSinceSessionOpen: { args: [], help: '0 on the first bar of the session' },
  sma: { args: ['source', 'int'], help: 'sma(source, n)' },
  ema: { args: ['source', 'int'], help: 'ema(source, n), seeded with the SMA of the first n values' },
  highest: { args: ['source', 'int'], help: 'highest(source, n) over the last n bars incl. the current' },
  lowest: { args: ['source', 'int'], help: 'lowest(source, n)' },
  vwapUpper: { args: ['num'], help: 'vwapUpper(k) = vwap + k·σ' },
  vwapLower: { args: ['num'], help: 'vwapLower(k) = vwap − k·σ' },
  atr: { args: ['int'], help: 'atr(n), Wilder smoothing seeded with the SMA of the first n true ranges' },
  imbalanceCount: { args: ['side', 'num'], help: 'imbalanceCount(buy|sell, ratio): diagonal imbalances in the bar' },
  stackedImbalance: { args: ['side', 'num'], help: 'stackedImbalance(buy|sell, ratio): longest run of consecutive imbalance rows' },
  absorption: { args: ['bias'], help: 'absorption(bullish|bearish): 1 when footprint absorption fires on the bar, else 0' },
};

// ── Parser / printer ────────────────────────────────────────────────────────

export class RuleParseError extends Error {
  constructor(
    message: string,
    readonly pos: number,
  ) {
    super(`${message} (at ${pos + 1})`);
  }
}

type Tok = { t: 'num' | 'id' | 'param' | 'op' | 'end'; v: string; pos: number };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const rest = src.slice(i);
    let m = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(rest);
    if (m) {
      out.push({ t: 'num', v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    m = /^\$[A-Za-z_]\w*/.exec(rest);
    if (m) {
      out.push({ t: 'param', v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    m = /^[A-Za-z_]\w*/.exec(rest);
    if (m) {
      out.push({ t: 'id', v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    m = /^(>=|<=|&&|\|\||[><()[\],+\-*/!])/.exec(rest);
    if (m) {
      out.push({ t: 'op', v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    throw new RuleParseError(`Unexpected character '${c}'`, i);
  }
  out.push({ t: 'end', v: '', pos: src.length });
  return out;
}

const KW = (tok: Tok, word: string) => tok.t === 'id' && tok.v.toUpperCase() === word;

/** Parse the compact text syntax into a Condition. Throws RuleParseError with a 1-based column. */
export function parseCondition(src: string): Condition {
  const toks = lex(src);
  let p = 0;
  const peek = () => toks[p];
  const next = () => toks[p++];
  const isOp = (v: string) => peek().t === 'op' && peek().v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new RuleParseError(`Expected '${v}' but found '${peek().v || 'end of input'}'`, peek().pos);
    next();
  };

  const comparator = (): Comparator | undefined => {
    const t = peek();
    if (t.t === 'op' && (t.v === '>' || t.v === '<' || t.v === '>=' || t.v === '<=')) return t.v;
    if (t.t === 'id') {
      const l = t.v.toLowerCase();
      if (l === 'crossesabove') return 'crossesAbove';
      if (l === 'crossesbelow') return 'crossesBelow';
    }
    return undefined;
  };

  const isAnd = () => KW(peek(), 'AND') || isOp('&&');
  const isOr = () => KW(peek(), 'OR') || isOp('||');
  const isNot = () => KW(peek(), 'NOT') || isOp('!');

  function orExpr(): Condition {
    const first = andExpr();
    if (!isOr()) return first;
    const any = [first];
    while (isOr()) {
      next();
      any.push(andExpr());
    }
    return { kind: 'or', any };
  }

  function andExpr(): Condition {
    const first = unary();
    if (!isAnd()) return first;
    const all = [first];
    while (isAnd()) {
      next();
      all.push(unary());
    }
    return { kind: 'and', all };
  }

  function unary(): Condition {
    if (isNot()) {
      next();
      return { kind: 'not', cond: unary() };
    }
    if (isOp('(')) {
      // Either a parenthesised condition or an arithmetic group that starts a comparison: try the condition first.
      const save = p;
      let first: RuleParseError | undefined;
      try {
        next();
        const c = orExpr();
        expect(')');
        if (!comparator() && !isArith()) return c;
      } catch (e) {
        if (!(e instanceof RuleParseError)) throw e;
        first = e;
      }
      p = save;
      try {
        return comparison();
      } catch (e) {
        // Report whichever interpretation got further into the input.
        if (first && e instanceof RuleParseError && first.pos >= e.pos) throw first;
        throw e;
      }
    }
    return comparison();
  }

  const isArith = () => isOp('+') || isOp('-') || isOp('*') || isOp('/');

  function comparison(): Condition {
    const left = expr();
    const op = comparator();
    if (!op) {
      const t = peek();
      if (t.t !== 'end' && !isAnd() && !isOr() && !isOp(')'))
        throw new RuleParseError(`Expected a comparator (>, <, >=, <=, crossesAbove, crossesBelow), AND/OR or end, found '${t.v}'`, t.pos);
      return { kind: 'truthy', operand: left };
    }
    next();
    return { kind: 'cmp', left, op, right: expr() };
  }

  function expr(): Operand {
    let a = term();
    while (isOp('+') || isOp('-')) {
      const op = next().v as '+' | '-';
      a = { kind: 'math', op, a, b: term() };
    }
    return a;
  }

  function term(): Operand {
    let a = factor();
    while (isOp('*') || isOp('/')) {
      const op = next().v as '*' | '/';
      a = { kind: 'math', op, a, b: factor() };
    }
    return a;
  }

  function factor(): Operand {
    const t = peek();
    if (t.t === 'op' && t.v === '-') {
      next();
      const n = peek();
      if (n.t === 'num') {
        next();
        return { kind: 'const', value: -Number(n.v) };
      }
      return { kind: 'math', op: '*', a: { kind: 'const', value: -1 }, b: factor() };
    }
    if (t.t === 'num') {
      next();
      return { kind: 'const', value: Number(t.v) };
    }
    if (t.t === 'param') {
      next();
      return { kind: 'const', value: t.v };
    }
    if (t.t === 'op' && t.v === '(') {
      next();
      const e = expr();
      expect(')');
      return e;
    }
    if (t.t === 'id') {
      if (['AND', 'OR', 'NOT'].includes(t.v.toUpperCase()) || comparatorWord(t.v))
        throw new RuleParseError(`Expected a value but found '${t.v}'`, t.pos);
      next();
      const fn = canonicalSeries(t.v);
      if (!fn) throw new RuleParseError(`Unknown series '${t.v}'`, t.pos);
      const args: Arg[] = [];
      if (isOp('(')) {
        next();
        if (!isOp(')')) {
          for (;;) {
            const a = peek();
            if (a.t === 'num') args.push(Number(next().v));
            else if (a.t === 'op' && a.v === '-' && toks[p + 1].t === 'num') {
              next();
              args.push(-Number(next().v));
            } else if (a.t === 'param' || a.t === 'id') args.push(canonicalArg(next().v));
            else throw new RuleParseError(`Bad argument '${a.v || 'end of input'}' to ${fn}()`, a.pos);
            if (isOp(',')) next();
            else break;
          }
        }
        expect(')');
      }
      let offset = 0;
      if (isOp('[')) {
        next();
        const n = peek();
        if (n.t !== 'num' || !/^\d+$/.test(n.v)) throw new RuleParseError('Offset must be a non-negative integer, e.g. close[1]', n.pos);
        offset = Number(next().v);
        expect(']');
      }
      const spec = SERIES_SPECS[fn];
      if (args.length !== spec.args.length)
        throw new RuleParseError(`${fn} takes ${spec.args.length} argument(s): ${spec.help}`, t.pos);
      return { kind: 'series', fn, args, offset };
    }
    throw new RuleParseError(`Expected a value but found '${t.v || 'end of input'}'`, t.pos);
  }

  const c = orExpr();
  if (peek().t !== 'end') throw new RuleParseError(`Unexpected '${peek().v}'`, peek().pos);
  return c;
}

function comparatorWord(v: string): boolean {
  const l = v.toLowerCase();
  return l === 'crossesabove' || l === 'crossesbelow';
}

const SERIES_LOWER = new Map(Object.keys(SERIES_SPECS).map((k) => [k.toLowerCase(), k]));
function canonicalSeries(id: string): string | undefined {
  return SERIES_LOWER.get(id.toLowerCase());
}
function canonicalArg(id: string): string {
  if (id.startsWith('$')) return id;
  return canonicalSeries(id) ?? id.toLowerCase();
}

/** Canonical text for a condition. parseCondition(printCondition(c)) deep-equals c for any parser output. */
export function printCondition(c: Condition): string {
  switch (c.kind) {
    case 'cmp':
      return `${printOperand(c.left)} ${c.op} ${printOperand(c.right)}`;
    case 'truthy':
      return printOperand(c.operand);
    case 'not':
      return `NOT ${c.cond.kind === 'cmp' || c.cond.kind === 'truthy' || c.cond.kind === 'not' ? printCondition(c.cond) : `(${printCondition(c.cond)})`}`;
    case 'and':
      return c.all.map((x) => (x.kind === 'and' || x.kind === 'or' ? `(${printCondition(x)})` : printCondition(x))).join(' AND ');
    case 'or':
      return c.any.map((x) => (x.kind === 'or' ? `(${printCondition(x)})` : printCondition(x))).join(' OR ');
  }
}

const PREC = { '+': 1, '-': 1, '*': 2, '/': 2 } as const;

export function printOperand(o: Operand): string {
  switch (o.kind) {
    case 'const':
      return String(o.value);
    case 'series': {
      const a = o.args.length ? `(${o.args.map(String).join(', ')})` : '';
      return `${o.fn}${a}${o.offset ? `[${o.offset}]` : ''}`;
    }
    case 'math': {
      const pr = PREC[o.op];
      const wrap = (x: Operand, right: boolean) => {
        if (x.kind !== 'math') return printOperand(x);
        const xp = PREC[x.op];
        return xp < pr || (right && xp === pr) ? `(${printOperand(x)})` : printOperand(x);
      };
      return `${wrap(o.a, false)} ${o.op} ${wrap(o.b, true)}`;
    }
  }
}

// ── Validation ──────────────────────────────────────────────────────────────

export type ValidationResult = { ok: true; strategy: RuleStrategy; errors: [] } | { ok: false; errors: string[] };

const RISK_KEYS: Array<keyof RiskConfig> = ['riskPerTrade', 'pointValue', 'qtyStep', 'maxQty', 'maxConsecutiveLosses', 'maxTradesPerSession', 'dailyLossLimit'];
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Validate (and normalise) a strategy: text conditions are parsed, every series/argument/parameter/offset is
 * checked. Errors carry a JSON path, e.g. "long.entry.all[1].left: unknown series 'smaa'".
 */
export function validateStrategy(input: unknown): ValidationResult {
  const errors: string[] = [];
  const err = (path: string, msg: string) => errors.push(`${path}: ${msg}`);
  if (!isObj(input)) return { ok: false, errors: ['strategy: must be an object'] };
  const s = input;

  if (typeof s.name !== 'string' || !s.name.trim()) err('name', 'required non-empty string');
  if (s.timeframeMs !== undefined && !(isNum(s.timeframeMs) && s.timeframeMs > 0)) err('timeframeMs', 'must be a positive number');

  const params: Record<string, number> = {};
  if (s.params !== undefined) {
    if (!isObj(s.params)) err('params', 'must be an object of numbers');
    else
      for (const [k, v] of Object.entries(s.params)) {
        if (!/^[A-Za-z_]\w*$/.test(k)) err(`params.${k}`, 'invalid name (letters, digits, _)');
        if (!isNum(v)) err(`params.${k}`, 'must be a finite number');
        else params[k] = v;
      }
  }

  const sides: Partial<Record<'long' | 'short', SideRules>> = {};
  for (const side of ['long', 'short'] as const) {
    const raw = s[side];
    if (raw === undefined || raw === null) continue;
    if (!isObj(raw)) {
      err(side, 'must be an object {entry, exit?}');
      continue;
    }
    const entry = normCond(raw.entry, `${side}.entry`, params, errors, true);
    const exit = raw.exit === undefined || raw.exit === '' || raw.exit === null ? undefined : normCond(raw.exit, `${side}.exit`, params, errors, false);
    if (entry) sides[side] = exit ? { entry, exit } : { entry };
  }
  if (s.long == null && s.short == null) err('long/short', 'define at least one side');

  const stop = s.stop;
  if (!isObj(stop)) err('stop', 'required {type, value}');
  else {
    if (!['atr', 'ticks', 'percent', 'swing'].includes(stop.type as string)) err('stop.type', "must be 'atr' | 'ticks' | 'percent' | 'swing'");
    if (!(isNum(stop.value) && stop.value > 0)) err('stop.value', 'must be > 0');
    if (stop.type === 'swing' && isNum(stop.value) && !Number.isInteger(stop.value)) err('stop.value', 'swing lookback must be an integer number of bars');
    if (stop.atrPeriod !== undefined && !(Number.isInteger(stop.atrPeriod) && (stop.atrPeriod as number) > 0)) err('stop.atrPeriod', 'must be a positive integer');
    if (stop.buffer !== undefined && !(isNum(stop.buffer) && stop.buffer >= 0)) err('stop.buffer', 'must be ≥ 0');
  }
  const target = s.target;
  if (!isObj(target)) err('target', "required {type, value} (use {type:'none', value:0} for no target)");
  else {
    if (!['r', 'ticks', 'atr', 'none'].includes(target.type as string)) err('target.type', "must be 'r' | 'ticks' | 'atr' | 'none'");
    if (target.type !== 'none' && !(isNum(target.value) && target.value > 0)) err('target.value', 'must be > 0');
    if (target.atrPeriod !== undefined && !(Number.isInteger(target.atrPeriod) && (target.atrPeriod as number) > 0)) err('target.atrPeriod', 'must be a positive integer');
  }

  if (s.risk !== undefined && !isObj(s.risk)) err('risk', 'must be an object');
  else if (isObj(s.risk))
    for (const [k, v] of Object.entries(s.risk)) {
      if (!RISK_KEYS.includes(k as keyof RiskConfig)) err(`risk.${k}`, `unknown field (allowed: ${RISK_KEYS.join(', ')})`);
      else if (!(isNum(v) && v >= 0)) err(`risk.${k}`, 'must be a number ≥ 0');
      else if ((k === 'pointValue' || k === 'qtyStep') && v <= 0) err(`risk.${k}`, 'must be > 0');
    }

  if (s.session !== undefined && s.session !== null) {
    const ses = s.session;
    if (!isObj(ses)) err('session', 'must be {tz, start, minutes}');
    else {
      if (typeof ses.tz !== 'string' || !validTz(ses.tz)) err('session.tz', `unknown time zone '${String(ses.tz)}'`);
      if (typeof ses.start !== 'string' || !HHMM.test(ses.start)) err('session.start', "must be 'HH:MM'");
      if (!(isNum(ses.minutes) && ses.minutes > 0 && ses.minutes <= 1440)) err('session.minutes', 'must be in (0, 1440]');
      if (ses.resetAt !== undefined && (typeof ses.resetAt !== 'string' || !HHMM.test(ses.resetAt))) err('session.resetAt', "must be 'HH:MM'");
    }
  }
  if (s.maxBarsInTrade !== undefined && !(Number.isInteger(s.maxBarsInTrade) && (s.maxBarsInTrade as number) >= 0))
    err('maxBarsInTrade', 'must be an integer ≥ 0');

  if (errors.length) return { ok: false, errors };
  const out: RuleStrategy = {
    name: (s.name as string).trim(),
    stop: { ...(stop as unknown as StopRule) },
    target: { ...(target as unknown as TargetRule) },
    risk: { ...((s.risk as Partial<RiskConfig>) ?? {}) },
  };
  if (s.timeframeMs !== undefined) out.timeframeMs = s.timeframeMs as number;
  if (s.params !== undefined) out.params = { ...params };
  if (sides.long) out.long = sides.long;
  if (sides.short) out.short = sides.short;
  if (s.session) out.session = { ...(s.session as unknown as RuleSession) };
  if (s.maxBarsInTrade !== undefined) out.maxBarsInTrade = s.maxBarsInTrade as number;
  return { ok: true, strategy: out, errors: [] };
}

/** validateStrategy that throws one Error listing every problem. */
export function assertStrategy(input: unknown): RuleStrategy {
  const v = validateStrategy(input);
  if (!v.ok) throw new Error(`Invalid strategy:\n  ${v.errors.join('\n  ')}`);
  return v.strategy;
}

function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function normCond(raw: unknown, path: string, params: Record<string, number>, errors: string[], required: boolean): Condition | undefined {
  if (raw === undefined || raw === null || raw === '') {
    if (required) errors.push(`${path}: required`);
    return undefined;
  }
  let c: Condition;
  if (typeof raw === 'string') {
    try {
      c = parseCondition(raw);
    } catch (e) {
      errors.push(`${path}: ${(e as Error).message}`);
      return undefined;
    }
  } else c = raw as Condition;
  const before = errors.length;
  checkCond(c, path, params, errors);
  return errors.length === before ? structuredCloneCond(c) : undefined;
}

function structuredCloneCond(c: Condition): Condition {
  return JSON.parse(JSON.stringify(c)) as Condition;
}

function checkCond(c: unknown, path: string, params: Record<string, number>, errors: string[]): void {
  if (!isObj(c)) return void errors.push(`${path}: condition must be an object`);
  switch (c.kind) {
    case 'cmp':
      if (!COMPARATORS.includes(c.op as Comparator)) errors.push(`${path}.op: unknown comparator '${String(c.op)}'`);
      checkOperand(c.left, `${path}.left`, params, errors);
      checkOperand(c.right, `${path}.right`, params, errors);
      return;
    case 'truthy':
      return checkOperand(c.operand, `${path}.operand`, params, errors);
    case 'not':
      return checkCond(c.cond, `${path}.cond`, params, errors);
    case 'and':
    case 'or': {
      const key = c.kind === 'and' ? 'all' : 'any';
      const list = c[key];
      if (!Array.isArray(list) || list.length === 0) return void errors.push(`${path}.${key}: must be a non-empty array`);
      list.forEach((x, i) => checkCond(x, `${path}.${key}[${i}]`, params, errors));
      return;
    }
    default:
      errors.push(`${path}.kind: unknown condition kind '${String(c.kind)}'`);
  }
}

function checkOperand(o: unknown, path: string, params: Record<string, number>, errors: string[]): void {
  if (!isObj(o)) return void errors.push(`${path}: operand must be an object`);
  switch (o.kind) {
    case 'const':
      if (typeof o.value === 'string') {
        if (!(o.value.slice(1) in params) || !o.value.startsWith('$')) errors.push(`${path}: unknown parameter '${o.value}'`);
      } else if (!isNum(o.value)) errors.push(`${path}.value: must be a finite number or $param`);
      return;
    case 'math':
      if (!['+', '-', '*', '/'].includes(o.op as string)) errors.push(`${path}.op: must be + - * /`);
      checkOperand(o.a, `${path}.a`, params, errors);
      checkOperand(o.b, `${path}.b`, params, errors);
      return;
    case 'series': {
      const spec = SERIES_SPECS[o.fn as string];
      if (!spec) return void errors.push(`${path}: unknown series '${String(o.fn)}'`);
      if (!(Number.isInteger(o.offset) && (o.offset as number) >= 0)) errors.push(`${path}.offset: must be an integer ≥ 0`);
      const args = o.args;
      if (!Array.isArray(args) || args.length !== spec.args.length)
        return void errors.push(`${path}: ${String(o.fn)} takes ${spec.args.length} argument(s) — ${spec.help}`);
      spec.args.forEach((kind, i) => {
        const msg = argError(kind, args[i], params);
        if (msg) errors.push(`${path}.args[${i}]: ${msg}`);
      });
      return;
    }
    default:
      errors.push(`${path}.kind: unknown operand kind '${String(o.kind)}'`);
  }
}

function argError(kind: ArgKind, a: unknown, params: Record<string, number>): string | undefined {
  let v = a;
  if (typeof a === 'string' && a.startsWith('$')) {
    if (kind === 'source' || kind === 'side' || kind === 'bias') return `expected a ${kind}, not a parameter`;
    if (!(a.slice(1) in params)) return `unknown parameter '${a}'`;
    v = params[a.slice(1)];
  }
  switch (kind) {
    case 'source':
      return (SOURCE_SERIES as readonly string[]).includes(a as string) ? undefined : `source must be one of ${SOURCE_SERIES.join(', ')}`;
    case 'side':
      return a === 'buy' || a === 'sell' ? undefined : "side must be 'buy' or 'sell'";
    case 'bias':
      return a === 'bullish' || a === 'bearish' ? undefined : "bias must be 'bullish' or 'bearish'";
    case 'int':
      return Number.isInteger(v) && (v as number) >= 1 ? undefined : `must be a positive integer (got ${String(v)})`;
    case 'num':
      return isNum(v) && v > 0 ? undefined : `must be a number > 0 (got ${String(v)})`;
  }
}

// ── Series computation (incremental, closed bars only) ─────────────────────

export interface SeriesContext {
  grid: PriceGrid;
  /** Session for resets of cvd / vwap / barsSinceSessionOpen. Default UTC days. */
  session?: { tz: string; resetAt: string };
}

type Calc = (bar: FootprintBar) => number;

/**
 * Incremental store of every series a strategy uses. `push(bar)` appends one closed bar to every series;
 * `value(key, offset)` reads `offset` bars back (NaN outside the history or during warm-up).
 */
export class SeriesBook {
  private readonly calcs: Calc[] = [];
  private readonly hist: number[][] = [];
  private readonly index = new Map<string, number>();
  private sessionId?: string;
  /** True when the last pushed bar opened a new session (always true for the first bar). */
  newSession = false;
  length = 0;

  constructor(readonly ctx: SeriesContext) {}

  /** Register a resolved series (fn + numeric/identifier args) and its dependencies; returns its key. */
  ensure(fn: string, args: Array<number | string>): string {
    const key = args.length ? `${fn}(${args.join(',')})` : fn;
    if (this.index.has(key)) return key;
    if (this.length > 0) throw new Error('SeriesBook: series must be registered before the first bar');
    const calc = this.makeCalc(fn, args);
    this.index.set(key, this.calcs.length);
    this.calcs.push(calc);
    this.hist.push([]);
    return key;
  }

  has(key: string): boolean {
    return this.index.has(key);
  }

  push(bar: FootprintBar): void {
    const ses = this.ctx.session ?? { tz: 'UTC', resetAt: '00:00' };
    const id = sessionKey(bar.start, { tz: ses.tz, sessionStart: ses.resetAt });
    this.newSession = id !== this.sessionId;
    this.sessionId = id;
    for (let i = 0; i < this.calcs.length; i++) this.hist[i].push(this.calcs[i](bar));
    this.length++;
  }

  value(key: string, offset = 0): number {
    const h = this.hist[this.index.get(key)!];
    const i = h.length - 1 - offset;
    return i >= 0 ? h[i] : NaN;
  }

  /** Full history of a series (NaN = undefined). */
  history(key: string): readonly number[] {
    return this.hist[this.index.get(key)!];
  }

  private makeCalc(fn: string, args: Array<number | string>): Calc {
    const grid = this.ctx.grid;
    switch (fn) {
      case 'open':
      case 'high':
      case 'low':
      case 'close':
      case 'volume':
      case 'delta':
      case 'maxDelta':
      case 'minDelta':
      case 'trades':
        return (b) => b[fn];
      case 'deltaPct':
        return (b) => (b.volume > 0 ? b.delta / b.volume : 0);
      case 'cvd': {
        let cum = 0;
        return (b) => {
          if (this.newSession) cum = 0;
          cum += b.delta;
          return cum;
        };
      }
      case 'barsSinceSessionOpen': {
        let n = -1;
        return () => (this.newSession ? (n = 0) : ++n);
      }
      case 'vwap':
      case 'vwapUpper':
      case 'vwapLower': {
        const k = fn === 'vwap' ? 0 : (args[0] as number) * (fn === 'vwapUpper' ? 1 : -1);
        let pv = 0, p2v = 0, v = 0;
        return (b) => {
          if (this.newSession) pv = p2v = v = 0;
          for (const [row, l] of b.levels) {
            const p = grid.price(row);
            const vol = l.bid + l.ask;
            pv += p * vol;
            p2v += p * p * vol;
            v += vol;
          }
          if (v <= 0) return NaN;
          const vw = pv / v;
          return k === 0 ? vw : vw + k * Math.sqrt(Math.max(0, p2v / v - vw * vw));
        };
      }
      case 'sma':
      case 'ema':
      case 'highest':
      case 'lowest': {
        const src = this.ensure(args[0] as string, []);
        const n = args[1] as number;
        const srcHist = () => this.hist[this.index.get(src)!];
        if (fn === 'sma') {
          let sum = 0;
          let valid = 0; // count of finite values in the window
          return () => {
            const h = srcHist();
            const x = h[h.length - 1];
            if (Number.isFinite(x)) {
              sum += x;
              valid++;
            }
            if (h.length > n) {
              const old = h[h.length - 1 - n];
              if (Number.isFinite(old)) {
                sum -= old;
                valid--;
              }
            }
            return h.length >= n && valid === n ? sum / n : NaN;
          };
        }
        if (fn === 'ema') {
          const alpha = 2 / (n + 1);
          let e = NaN;
          let seed = 0;
          let count = 0;
          return () => {
            const h = srcHist();
            const x = h[h.length - 1];
            if (!Number.isFinite(x)) return e;
            if (count < n) {
              seed += x;
              count++;
              if (count === n) e = seed / n;
              return e;
            }
            e = e + alpha * (x - e);
            return e;
          };
        }
        const max = fn === 'highest';
        return () => {
          const h = srcHist();
          if (h.length < n) return NaN;
          let best = max ? -Infinity : Infinity;
          for (let i = h.length - n; i < h.length; i++) {
            const x = h[i];
            if (!Number.isFinite(x)) return NaN;
            if (max ? x > best : x < best) best = x;
          }
          return best;
        };
      }
      case 'atr': {
        const n = args[0] as number;
        let prevClose = NaN;
        let atr = NaN;
        let sum = 0;
        let count = 0;
        return (b) => {
          const tr = Number.isFinite(prevClose)
            ? Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose))
            : b.high - b.low;
          prevClose = b.close;
          if (count < n) {
            sum += tr;
            count++;
            if (count === n) atr = sum / n;
            return atr;
          }
          atr = (atr * (n - 1) + tr) / n;
          return atr;
        };
      }
      case 'imbalanceCount': {
        const side = args[0] as 'buy' | 'sell';
        const ratio = args[1] as number;
        return (b) => findImbalances(b, { ratio, minVolume: 1 }).filter((i) => i.side === side).length;
      }
      case 'stackedImbalance': {
        const side = args[0] as 'buy' | 'sell';
        const ratio = args[1] as number;
        return (b) => {
          const runs = stackedImbalances(findImbalances(b, { ratio, minVolume: 1 }), 1).filter((r) => r.side === side);
          return runs.reduce((m, r) => Math.max(m, r.count), 0);
        };
      }
      case 'absorption': {
        const bias = args[0] as 'bullish' | 'bearish';
        return (b) => (footprintAbsorption(b, grid)?.bias === bias ? 1 : 0);
      }
    }
    throw new Error(`Unknown series '${fn}'`);
  }
}

function resolveArg(a: Arg, params: Record<string, number>): number | string {
  return typeof a === 'string' && a.startsWith('$') ? params[a.slice(1)] : a;
}

type NumFn = (extraOffset: number) => number;

function compileOperand(o: Operand, book: SeriesBook, params: Record<string, number>): NumFn {
  switch (o.kind) {
    case 'const': {
      const v = typeof o.value === 'string' ? params[o.value.slice(1)] : o.value;
      return () => v;
    }
    case 'series': {
      const key = book.ensure(o.fn, o.args.map((a) => resolveArg(a, params)));
      const off = o.offset;
      return (extra) => book.value(key, off + extra);
    }
    case 'math': {
      const a = compileOperand(o.a, book, params);
      const b = compileOperand(o.b, book, params);
      switch (o.op) {
        case '+':
          return (x) => a(x) + b(x);
        case '-':
          return (x) => a(x) - b(x);
        case '*':
          return (x) => a(x) * b(x);
        case '/':
          return (x) => {
            const d = b(x);
            return d === 0 ? NaN : a(x) / d;
          };
      }
    }
  }
}

/** Compile a condition against a SeriesBook (registers the series it needs). Call before the first push. */
export function compileCondition(c: Condition, book: SeriesBook, params: Record<string, number> = {}): () => boolean {
  switch (c.kind) {
    case 'cmp': {
      const l = compileOperand(c.left, book, params);
      const r = compileOperand(c.right, book, params);
      const fin = Number.isFinite;
      switch (c.op) {
        case '>':
          return () => l(0) > r(0);
        case '<':
          return () => l(0) < r(0);
        case '>=':
          return () => l(0) >= r(0);
        case '<=':
          return () => l(0) <= r(0);
        case 'crossesAbove':
          return () => {
            const l0 = l(0), r0 = r(0), l1 = l(1), r1 = r(1);
            return fin(l0) && fin(r0) && fin(l1) && fin(r1) && l0 > r0 && l1 <= r1;
          };
        case 'crossesBelow':
          return () => {
            const l0 = l(0), r0 = r(0), l1 = l(1), r1 = r(1);
            return fin(l0) && fin(r0) && fin(l1) && fin(r1) && l0 < r0 && l1 >= r1;
          };
      }
      break;
    }
    case 'truthy': {
      const v = compileOperand(c.operand, book, params);
      return () => {
        const x = v(0);
        return Number.isFinite(x) && x !== 0;
      };
    }
    case 'not': {
      const inner = compileCondition(c.cond, book, params);
      return () => !inner();
    }
    case 'and': {
      const parts = c.all.map((x) => compileCondition(x, book, params));
      return () => parts.every((f) => f());
    }
    case 'or': {
      const parts = c.any.map((x) => compileCondition(x, book, params));
      return () => parts.some((f) => f());
    }
  }
  throw new Error('unreachable');
}

/** Values of one operand on every bar (NaN where undefined). Convenience for charts and tests. */
export function computeOperand(bars: readonly FootprintBar[], o: Operand | string, ctx: SeriesContext, params: Record<string, number> = {}): number[] {
  const op = typeof o === 'string' ? parseOperand(o) : o;
  const book = new SeriesBook(ctx);
  const f = compileOperand(op, book, params);
  return bars.map((b) => {
    book.push(b);
    return f(0);
  });
}

/** Condition truth on every bar. */
export function evaluateCondition(bars: readonly FootprintBar[], c: Condition | string, ctx: SeriesContext, params: Record<string, number> = {}): boolean[] {
  const cond = typeof c === 'string' ? parseCondition(c) : c;
  const book = new SeriesBook(ctx);
  const f = compileCondition(cond, book, params);
  return bars.map((b) => {
    book.push(b);
    return f();
  });
}

/** Parse a single operand expression (e.g. "sma(close, 20)[1] + atr(14)"). */
export function parseOperand(src: string): Operand {
  const c = parseCondition(src);
  if (c.kind !== 'truthy') throw new RuleParseError('Expected a single value expression', 0);
  return c.operand;
}

// ── Engine ──────────────────────────────────────────────────────────────────

/**
 * Runs a RuleStrategy on closed footprint bars. Same contract as CreamerEngine: feed every closed bar in order
 * with onBarClose; orders go to the Broker (market entries fill on the next print); fills come back via onFill.
 *
 * Per closed bar:
 *   1. update every series (closed data only)          4. else if flat and no entry pending: gates (window, risk lock)
 *   2. session change → risk.newSession()              5. evaluate long/short entry (both true → ambiguous, skipped)
 *   3. in a position: exit rule / time exit / window   6. stop/target from the signal close, size by RiskManager, enter
 */
export class RuleEngine {
  readonly bars: FootprintBar[] = [];
  readonly strategy: RuleStrategy;
  readonly book: SeriesBook;
  private readonly entry: Partial<Record<'long' | 'short', () => boolean>> = {};
  private readonly exit: Partial<Record<'long' | 'short', () => boolean>> = {};
  private readonly stopAtr?: string;
  private readonly targetAtr?: string;
  private readonly listeners: Array<(e: StrategyEvent) => void> = [];
  private pending = false;
  private entryBar = 0;
  private lastTs = 0;
  private firstBar = true;

  constructor(
    strategy: RuleStrategy | RuleStrategyInput,
    readonly grid: PriceGrid,
    readonly risk: RiskManager,
    readonly broker: Broker,
  ) {
    this.strategy = assertStrategy(strategy);
    const s = this.strategy;
    const ses = s.session;
    this.book = new SeriesBook({ grid, session: ses ? { tz: ses.tz, resetAt: ses.resetAt ?? ses.start } : undefined });
    const params = s.params ?? {};
    for (const side of ['long', 'short'] as const) {
      const r = s[side];
      if (!r) continue;
      this.entry[side] = compileCondition(r.entry, this.book, params);
      if (r.exit) this.exit[side] = compileCondition(r.exit, this.book, params);
    }
    if (s.stop.type === 'atr') this.stopAtr = this.book.ensure('atr', [s.stop.atrPeriod ?? 14]);
    if (s.stop.type === 'swing') {
      this.book.ensure('lowest', ['low', s.stop.value]);
      this.book.ensure('highest', ['high', s.stop.value]);
    }
    if (s.target.type === 'atr') this.targetAtr = this.book.ensure('atr', [s.target.atrPeriod ?? 14]);
    broker.onFill((f) => this.onFill(f));
  }

  onEvent(cb: (e: StrategyEvent) => void): void {
    this.listeners.push(cb);
  }

  /** Feed every *closed* bar, in order. */
  onBarClose(bar: FootprintBar): void {
    const idx = this.bars.length;
    this.bars.push(bar);
    this.lastTs = bar.start;
    this.book.push(bar);
    if (this.book.newSession && !this.firstBar) this.risk.newSession();
    this.firstBar = false;

    const s = this.strategy;
    const inSession = !s.session || inWindow(bar.start, s.session.tz, s.session.start, s.session.minutes);
    const pos = this.broker.position;
    if (pos) {
      if (s.session?.flatOutside && !inSession) return this.flatten('outside session window');
      if (s.maxBarsInTrade && idx - this.entryBar + 1 >= s.maxBarsInTrade) return this.flatten(`time exit (${s.maxBarsInTrade} bars)`);
      if (this.exit[pos.side]?.()) return this.flatten(`${pos.side} exit rule`);
      return;
    }
    if (this.pending || !inSession) return;

    const longSig = this.entry.long?.() ?? false;
    const shortSig = this.entry.short?.() ?? false;
    if (!longSig && !shortSig) return;
    if (longSig && shortSig) return this.emit('warn', 'Long and short entry both true — skipped');
    const blocked = this.risk.blocked();
    if (blocked) return this.emit('info', `Signal ignored: ${blocked}`);
    this.enter(bar, longSig ? 'long' : 'short');
  }

  private enter(bar: FootprintBar, side: 'long' | 'short'): void {
    const s = this.strategy;
    const dir = side === 'long' ? 1 : -1;
    const px = bar.close;
    const tick = this.grid.rowSize;
    let stop: number;
    switch (s.stop.type) {
      case 'atr':
        stop = px - dir * s.stop.value * this.book.value(this.stopAtr!);
        break;
      case 'ticks':
        stop = px - dir * s.stop.value * tick;
        break;
      case 'percent':
        stop = px * (1 - (dir * s.stop.value) / 100);
        break;
      case 'swing': {
        const n = s.stop.value;
        const ext = side === 'long' ? this.book.value(`lowest(low,${n})`) : this.book.value(`highest(high,${n})`);
        stop = ext - dir * (s.stop.buffer ?? 0) * tick;
        break;
      }
    }
    if (!Number.isFinite(stop) || dir * (px - stop) <= 0) return this.emit('info', `Signal skipped: stop not defined or on the wrong side (${round(stop)})`);
    const riskPts = Math.abs(px - stop);
    let target: number | undefined;
    switch (s.target.type) {
      case 'r':
        target = px + dir * s.target.value * riskPts;
        break;
      case 'ticks':
        target = px + dir * s.target.value * tick;
        break;
      case 'atr':
        target = px + dir * s.target.value * this.book.value(this.targetAtr!);
        break;
      case 'none':
        target = undefined;
    }
    if (target !== undefined && !Number.isFinite(target)) return this.emit('info', 'Signal skipped: target not defined yet (warm-up)');
    const qty = this.risk.size(px, stop);
    if (qty <= 0) return this.emit('info', 'Signal skipped: stop too wide for risk per trade');
    this.broker.enter(side, qty, stop, target, `rule:${s.name}:${side}`);
    this.risk.onEntry();
    this.pending = true;
    this.emit('trade', `ENTRY ${side.toUpperCase()} ${qty} @ ~${round(px)}, stop ${round(stop)}${target !== undefined ? `, target ${round(target)}` : ''}`);
  }

  private flatten(reason: string): void {
    this.broker.flatten(reason);
    this.emit('trade', `Exit signal: ${reason}`);
  }

  private onFill(f: Fill): void {
    if (f.kind === 'entry') {
      this.pending = false;
      this.entryBar = this.bars.length;
      this.emit('trade', `Filled ${f.side} ${f.qty} @ ${round(f.price)}`);
      return;
    }
    const pnl = (f.points ?? 0) * this.risk.cfg.pointValue;
    this.risk.onExit(pnl);
    this.emit('trade', `EXIT (${f.kind}${f.reason ? `: ${f.reason}` : ''}) @ ${round(f.price)}  ${(f.r ?? 0).toFixed(2)}R  ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`);
    const lock = this.risk.blocked();
    if (lock) this.emit('warn', `Trading locked: ${lock}`);
  }

  private emit(level: StrategyEvent['level'], text: string): void {
    const e = { ts: this.lastTs, level, text };
    for (const l of this.listeners) l(e);
  }
}

function round(x: number): number {
  return Math.round(x * 100) / 100;
}

// ── Presets ─────────────────────────────────────────────────────────────────

const PRESET_RISK: Partial<RiskConfig> = { maxTradesPerSession: 6, maxConsecutiveLosses: 3, dailyLossLimit: 1000 };

function preset(s: RuleStrategyInput): RuleStrategy {
  return assertStrategy(s);
}

/** Price reclaims session VWAP with net aggression behind it; exit when it loses VWAP with opposite delta. */
export const PRESET_VWAP_RECLAIM: RuleStrategy = preset({
  name: 'VWAP reclaim',
  timeframeMs: 180_000,
  params: { minDeltaPct: 0.1 },
  long: { entry: 'close crossesAbove vwap AND deltaPct > $minDeltaPct', exit: 'close < vwap AND delta < 0' },
  short: { entry: 'close crossesBelow vwap AND -1 * deltaPct > $minDeltaPct', exit: 'close > vwap AND delta > 0' },
  stop: { type: 'atr', value: 1.5, atrPeriod: 14 },
  target: { type: 'r', value: 2 },
  risk: PRESET_RISK,
});

/** New price extreme that CVD does not confirm, with the bar closing back the other way: fade it. */
export const PRESET_DELTA_DIVERGENCE: RuleStrategy = preset({
  name: 'Delta divergence fade',
  timeframeMs: 180_000,
  params: { lookback: 20 },
  long: { entry: 'low < lowest(low, $lookback)[1] AND cvd > lowest(cvd, $lookback)[1] AND close > open', exit: 'close > vwapUpper(1)' },
  short: { entry: 'high > highest(high, $lookback)[1] AND cvd < highest(cvd, $lookback)[1] AND close < open', exit: 'close < vwapLower(1)' },
  stop: { type: 'swing', value: 3, buffer: 2 },
  target: { type: 'r', value: 1.5 },
  risk: PRESET_RISK,
});

/** Stacked imbalances in the trend direction on the right side of VWAP: join the continuation. */
export const PRESET_STACKED_IMBALANCE: RuleStrategy = preset({
  name: 'Stacked imbalance continuation',
  timeframeMs: 180_000,
  params: { stack: 3, ratio: 3 },
  long: { entry: 'stackedImbalance(buy, $ratio) >= $stack AND close > vwap AND delta > 0' },
  short: { entry: 'stackedImbalance(sell, $ratio) >= $stack AND close < vwap AND delta < 0' },
  stop: { type: 'atr', value: 1, atrPeriod: 14 },
  target: { type: 'r', value: 2 },
  risk: PRESET_RISK,
  maxBarsInTrade: 20,
});

export const RULE_PRESETS: Readonly<Record<string, RuleStrategy>> = {
  'vwap-reclaim': PRESET_VWAP_RECLAIM,
  'delta-divergence-fade': PRESET_DELTA_DIVERGENCE,
  'stacked-imbalance-continuation': PRESET_STACKED_IMBALANCE,
};
