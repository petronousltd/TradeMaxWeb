/**
 * TM VP Suite scanner — turns Pattern Callout ENTRY signals (src/indicators/vpCallouts.ts) into tradeable opportunities
 * under a fixed rule (direction / location / pattern filters + exit). Pure and causal: an opportunity at bar `at` uses
 * only bars 0…at (all closed), so the result for a bar never changes when later bars arrive. The rule and its
 * out-of-sample numbers come from scripts/vpScannerStudy.ts (src/indicators/vpScannerStudy.json).
 *
 * Feed it callouts from detectCallouts(…, { requireExhaustion: false }) — the superset; `pattern: 'full'` keeps only
 * entries that also carry an Exhaustion (identical to requireExhaustion: true).
 */
import type { CBar, CLevels, Callout, LevelName } from './vpCallouts';
import { atrOf } from './vpCallouts';

/** Direction filter: none, with the EMA slope, or with price vs the UTC-session VWAP. */
export type ScanTrend = 'none' | 'ema' | 'vwap';
/** Location filter: anywhere, or only when the setup level is a value-area edge / prior POC (VAH, VAL, pPOC). */
export type ScanLocation = 'any' | 'edge';
/** Pattern requirement: 'full' = setup + take control + exhaustion; 'two' = setup + take control (≥ 2 patterns). */
export type ScanPattern = 'full' | 'two';
/**
 * Exit: 'callout' = the callout's own stop / target; 'va' = callout stop, target = opposite prior value-area edge
 * (skipped when < 1 R away); '1R' / '1.5R' / '2R' = stop beyond the callout extreme + stopAtr × ATR, fixed R target.
 */
export type ScanExit = 'callout' | 'va' | '1R' | '1.5R' | '2R';

export interface ScanRule {
  pattern: ScanPattern;
  trend: ScanTrend;
  location: ScanLocation;
  exit: ScanExit;
  /** EMA length (bars) and slope look-back for trend 'ema'. */
  emaLen: number;
  emaSlopeBars: number;
  /** Extra stop distance beyond the callout extreme for fixed-R exits, in ATR(14). */
  stopAtr: number;
  /** Skip when the stop is more than this many ATR away. */
  maxRiskAtr: number;
  /** Time exit (bars) used by simulateScan. */
  maxBars: number;
}

export const DEFAULT_SCAN_RULE: ScanRule = {
  pattern: 'full',
  trend: 'none',
  location: 'any',
  exit: 'callout',
  emaLen: 16,
  emaSlopeBars: 4,
  stopAtr: 0.1,
  maxRiskAtr: 3,
  maxBars: 48,
};

export interface ScanEntry {
  /** Bar index of the (closed) signal bar; entry at its close. */
  at: number;
  t: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number;
  targetName: string;
  risk: number;
  rr: number;
  level?: { name: LevelName; price: number };
  /** Distinct pattern kinds behind the entry, e.g. ['absorption', 'exhaustion', 'control']. */
  patterns: string[];
  /** Why the rule accepted it (human-readable). */
  reasons: string[];
}

const EDGE_LEVELS: ReadonlySet<string> = new Set(['VAH', 'VAL', 'pPOC']);

/** EMA of closes (seeded with the first close). */
export function emaOf(bars: readonly CBar[], n: number): number[] {
  const out: number[] = [];
  const a = 2 / (n + 1);
  let e = NaN;
  for (const b of bars) {
    e = Number.isFinite(e) ? e + a * (b.c - e) : b.c;
    out.push(e);
  }
  return out;
}

/** Developing VWAP of the UTC day, including the bar (typical price × volume). */
export function sessionVwap(bars: readonly CBar[]): number[] {
  const out: number[] = [];
  let day = NaN;
  let pv = 0;
  let vol = 0;
  for (const b of bars) {
    const d = Math.floor(b.t / 86_400_000);
    if (d !== day) {
      day = d;
      pv = 0;
      vol = 0;
    }
    pv += ((b.h + b.l + b.c) / 3) * b.v;
    vol += b.v;
    out.push(vol > 0 ? pv / vol : b.c);
  }
  return out;
}

/** Distinct pattern kinds referenced by an entry callout (recursively through take-control refs). */
export function patternsOf(c: Callout): string[] {
  const kinds = new Set<string>();
  const walk = (x: Callout, depth: number) => {
    if (x.kind !== 'entry') kinds.add(x.kind);
    if (depth < 3) for (const r of x.evidence.refs ?? []) walk(r, depth + 1);
  };
  walk(c, 0);
  const order = ['absorption', 'trapped', 'exhaustion', 'control'];
  return [...kinds].sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

export interface ScanCache {
  atr?: number[];
  ema?: number[];
  vwap?: number[];
}

/**
 * Opportunities from the ENTRY callouts that pass `rule`. `bars` must be closed bars only (live: drop the forming
 * bar); `levels[i]` as from computeLevels on the same bars. Precomputed series may be passed in `cache`.
 */
export function scanVpEntries(bars: readonly CBar[], callouts: readonly Callout[], levels: readonly CLevels[], rule: ScanRule = DEFAULT_SCAN_RULE, cache: ScanCache = {}): ScanEntry[] {
  const atr = cache.atr ?? atrOf(bars);
  const ema = rule.trend === 'ema' ? (cache.ema ?? emaOf(bars, rule.emaLen)) : undefined;
  const vwap = rule.trend === 'vwap' ? (cache.vwap ?? sessionVwap(bars)) : undefined;
  const out: ScanEntry[] = [];
  for (const c of callouts) {
    if (c.kind !== 'entry' || !c.entry) continue;
    const j = c.at;
    if (j < 0 || j >= bars.length || !(atr[j] > 0)) continue;
    const dir = c.dir;
    const patterns = patternsOf(c);
    const reasons: string[] = [];
    // Pattern requirement.
    if (rule.pattern === 'full' && !patterns.includes('exhaustion')) continue;
    if (patterns.length < 2) continue;
    reasons.push(`patterns: ${patterns.join(' + ')}`);
    // Location.
    const lvName = c.level?.name;
    if (rule.location === 'edge') {
      if (!lvName || !EDGE_LEVELS.has(lvName)) continue;
      reasons.push(`at value-area edge ${lvName}`);
    } else if (lvName) reasons.push(`at ${lvName}`);
    // Direction.
    if (rule.trend === 'ema') {
      const k = j - rule.emaSlopeBars;
      if (k < rule.emaLen || !ema) continue;
      const slope = ema[j] - ema[k];
      if (!(Math.sign(slope) === dir)) continue;
      reasons.push(`with EMA${rule.emaLen} slope (${dir > 0 ? 'up' : 'down'})`);
    } else if (rule.trend === 'vwap') {
      if (!vwap) continue;
      const side = Math.sign(bars[j].c - vwap[j]);
      if (side !== dir) continue;
      reasons.push(`price ${dir > 0 ? 'above' : 'below'} session VWAP`);
    }
    // Exit.
    const entry = c.entry.price;
    let stop = c.entry.stop;
    let target = c.entry.target;
    let targetName = c.entry.targetName;
    if (rule.exit === 'va') {
      const L = levels[j];
      const edge = dir < 0 ? L?.pval : L?.pvah;
      const risk = Math.abs(entry - stop);
      if (!Number.isFinite(edge) || !(((edge as number) - entry) * dir >= risk)) continue;
      target = edge as number;
      targetName = dir < 0 ? 'VAL' : 'VAH';
    } else if (rule.exit !== 'callout') {
      const k = parseFloat(rule.exit);
      const from = Math.min(...(c.evidence.bars ?? [j]), j);
      let ext = dir < 0 ? -Infinity : Infinity;
      for (let i = Math.max(0, from); i <= j; i++) ext = dir < 0 ? Math.max(ext, bars[i].h) : Math.min(ext, bars[i].l);
      stop = ext - dir * rule.stopAtr * atr[j];
      if (!((entry - stop) * dir > 0)) continue;
      target = entry + dir * k * Math.abs(entry - stop);
      targetName = `${k}R`;
    }
    const risk = Math.abs(entry - stop);
    if (!(risk > 0) || risk > rule.maxRiskAtr * atr[j]) continue;
    const rr = Math.abs(target - entry) / risk;
    reasons.push(`stop ${+stop.toPrecision(8)}, target ${targetName} ${+target.toPrecision(8)} (R:R ${rr.toFixed(1)})`);
    out.push({ at: j, t: bars[j].t, dir, entry, stop, target, targetName, risk, rr, level: c.level, patterns, reasons });
  }
  return out;
}

export interface ScanResult {
  /** R after costs. */
  r: number;
  /** R before costs. */
  gross: number;
  exit: 'target' | 'stop' | 'time';
  bars: number;
}

/**
 * Plays a scanner entry forward from the next bar (same rules as simulateEntry): a bar touching both stop and target
 * counts as the stop; out at the close after `maxBars`; `costFrac` round trip charged in R. Undefined = not resolved
 * (data ended).
 */
export function simulateScan(bars: readonly CBar[], e: ScanEntry, maxBars = 48, costFrac = 0.0008): ScanResult | undefined {
  const cost = (e.entry * costFrac) / e.risk;
  for (let k = e.at + 1; k < bars.length && k <= e.at + maxBars; k++) {
    const b = bars[k];
    const hitStop = e.dir < 0 ? b.h >= e.stop : b.l <= e.stop;
    const hitTgt = e.dir < 0 ? b.l <= e.target : b.h >= e.target;
    if (hitStop) return { r: -1 - cost, gross: -1, exit: 'stop', bars: k - e.at };
    if (hitTgt) return { r: e.rr - cost, gross: e.rr, exit: 'target', bars: k - e.at };
    if (k === e.at + maxBars) {
      const g = ((b.c - e.entry) * e.dir) / e.risk;
      return { r: g - cost, gross: g, exit: 'time', bars: maxBars };
    }
  }
  return undefined;
}

/** Short label of a rule, e.g. "full · trend ema · loc edge · exit 2R". */
export function ruleLabel(r: Pick<ScanRule, 'pattern' | 'trend' | 'location' | 'exit'>): string {
  return `${r.pattern} · trend ${r.trend} · loc ${r.location} · exit ${r.exit}`;
}
