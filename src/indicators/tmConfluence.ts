/**
 * TM Confluence — the rule behind the TM XRay + TM Pulse V2 + TM Print Pro scanner. One closed candle at a time:
 *
 *  1. Location (TM XRay): an ACTIVE pressure zone (not broken) measured on the candles BEFORE this one.
 *  2. Context (TM Pulse V2): whether that zone sits inside a high-volume node of the rolling profile, and which way the
 *     profile's point of control is moving.
 *  3. Trigger (TM Print Pro): this candle's reaction at the zone — for a fade, it pierces the zone and closes back out
 *     with a rejection wick (and, when strict, above-median volume = absorption); for a break, it closes through the
 *     zone with a strong body. With real trades the candle's delta must agree; with candle-history bars (delta guessed
 *     from the candle) it is not required.
 *  4. Risk: stop beyond the zone and the candle extreme (+ buffer), target a fixed R or the next zone.
 *
 * Pure and causal: `confluenceSetup` decides from candles up to and including `i` (closed) and the zones / profile
 * measured up to `i − 1`. The study (scripts/tmConfluenceStudy.ts) and the scanner call the same code.
 */
import type { FootprintBar, PriceGrid } from '../core/types';
import { DEFAULT_PULSE, pulseWindow, PulseCluster } from './pulseV2';
import { atr as xAtr, DEFAULT_XRAY, xrayZones, XRayZone } from './xray';

export type ConfluenceMode = 'fade' | 'break';
export type PulseFilter = 'none' | 'hvn' | 'slope' | 'both';

export interface ConfluenceParams {
  mode: ConfluenceMode;
  pulse: PulseFilter;
  /** Stricter trigger: bigger rejection wick / body and volume ≥ 1.2 × the 20-candle median. */
  strict: boolean;
  /** Target in R, or 'zone' = the next active zone beyond the entry (2 R when there is none). */
  target: number | 'zone';
  /** Stop buffer beyond the zone / candle extreme, × ATR. */
  bufferAtr: number;
  /** Candles a trade is held at most. */
  maxHold: number;
}

export const DEFAULT_CONFLUENCE: ConfluenceParams = { mode: 'fade', pulse: 'both', strict: true, target: 1.5, bufferAtr: 0.25, maxHold: 48 };

export interface ConfluenceContext {
  zones: XRayZone[];
  clusters: PulseCluster[];
  /** Profile POC now and `SLOPE_BARS` candles earlier (for the slope). */
  poc?: number;
  pocBefore?: number;
  atr: number;
}

export interface ConfluenceSetup {
  i: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number;
  zone: XRayZone;
  inHvn: boolean;
  pocSlope: -1 | 0 | 1;
  /** Real trades (false) or candle-history bars (true: delta and per-price volume are estimates). */
  estimated: boolean;
  reasons: string[];
}

const SLOPE_BARS = 8;

/** Zones, profile clusters and POC slope measured on candles [.., end] (call with end = i − 1). */
export function confluenceContext(bars: readonly FootprintBar[], grid: PriceGrid, end: number): ConfluenceContext {
  const zones = xrayZones(bars, grid, end, { ...DEFAULT_XRAY, showBroken: false }).filter((z) => z.brokenAt === undefined);
  const w = pulseWindow(bars, grid, end, DEFAULT_PULSE);
  const before = end - SLOPE_BARS >= 0 ? pulseWindow(bars, grid, end - SLOPE_BARS, DEFAULT_PULSE) : undefined;
  return { zones, clusters: w.clusters ?? [], poc: w.poc, pocBefore: before?.poc, atr: xAtr(bars, end) };
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1];
}

/** The setup this closed candle `i` makes, if any (see module comment). */
export function confluenceSetup(bars: readonly FootprintBar[], i: number, ctx: ConfluenceContext, p: ConfluenceParams): ConfluenceSetup | undefined {
  const b = bars[i];
  const a = ctx.atr;
  if (!b || !(a > 0) || !ctx.zones.length) return undefined;
  const range = b.high - b.low;
  if (!(range > 0)) return undefined;
  const vols: number[] = [];
  for (let k = Math.max(0, i - 20); k < i; k++) vols.push(bars[k].volume);
  const volOk = !p.strict || b.volume >= 1.2 * median(vols);
  const slope: -1 | 0 | 1 = ctx.poc !== undefined && ctx.pocBefore !== undefined ? (ctx.poc > ctx.pocBefore + 0.1 * a ? 1 : ctx.poc < ctx.pocBefore - 0.1 * a ? -1 : 0) : 0;
  const estimated = !!b.approx;
  const lowerWick = (Math.min(b.open, b.close) - b.low) / range;
  const upperWick = (b.high - Math.max(b.open, b.close)) / range;
  const body = Math.abs(b.close - b.open) / range;
  const pos = (b.close - b.low) / range; // 0 = closed at the low, 1 = at the high
  const wickMin = p.strict ? 0.4 : 0.25;
  const posMin = p.strict ? 2 / 3 : 0.5;

  let best: ConfluenceSetup | undefined;
  for (const z of ctx.zones) {
    let dir: 1 | -1 | undefined;
    let stop = 0;
    const why: string[] = [];
    if (p.mode === 'fade') {
      if (b.low <= z.hi && b.low >= z.lo - 0.5 * a && b.close > z.hi && lowerWick >= wickMin && pos >= posMin) {
        dir = 1;
        stop = Math.min(z.lo, b.low) - p.bufferAtr * a;
        why.push(`swept into TM XRay zone ${z.lo.toPrecision(6)}–${z.hi.toPrecision(6)} and closed back above it`);
      } else if (b.high >= z.lo && b.high <= z.hi + 0.5 * a && b.close < z.lo && upperWick >= wickMin && pos <= 1 - posMin) {
        dir = -1;
        stop = Math.max(z.hi, b.high) + p.bufferAtr * a;
        why.push(`pushed into TM XRay zone ${z.lo.toPrecision(6)}–${z.hi.toPrecision(6)} and closed back below it`);
      }
    } else {
      const bodyMin = p.strict ? 0.6 : 0.45;
      if (b.open <= z.hi && b.close > z.hi + 0.1 * a && body >= bodyMin && pos >= posMin) {
        dir = 1;
        stop = Math.min(z.lo, b.low) - p.bufferAtr * a;
        why.push(`closed up through TM XRay zone ${z.lo.toPrecision(6)}–${z.hi.toPrecision(6)}`);
      } else if (b.open >= z.lo && b.close < z.lo - 0.1 * a && body >= bodyMin && pos <= 1 - posMin) {
        dir = -1;
        stop = Math.max(z.hi, b.high) + p.bufferAtr * a;
        why.push(`closed down through TM XRay zone ${z.lo.toPrecision(6)}–${z.hi.toPrecision(6)}`);
      }
    }
    if (!dir || !volOk) continue;
    // TM Print Pro: with real trades the candle's delta must agree with the trade.
    if (!estimated && Math.sign(b.delta) !== dir) continue;
    const inHvn = ctx.clusters.some((c) => c.lo < z.hi && z.lo < c.hi);
    if ((p.pulse === 'hvn' || p.pulse === 'both') && !inHvn) continue;
    if ((p.pulse === 'slope' || p.pulse === 'both') && slope !== dir) continue;
    const entry = b.close;
    const risk = Math.abs(entry - stop);
    if (risk < 0.3 * a || risk > 3 * a) continue;
    let target: number;
    if (p.target === 'zone') {
      const next = ctx.zones
        .filter((o) => o !== z && (dir === 1 ? o.lo > entry + 0.5 * risk : o.hi < entry - 0.5 * risk))
        .sort((x, y) => (dir === 1 ? x.lo - y.lo : y.hi - x.hi))[0];
      target = next ? (dir === 1 ? next.lo : next.hi) : entry + dir * 2 * risk;
    } else target = entry + dir * p.target * risk;
    if (inHvn) why.push('the zone sits in a TM Pulse V2 high-volume node');
    if (slope === dir) why.push(`TM Pulse V2 point of control is moving ${dir > 0 ? 'up' : 'down'}`);
    if (p.strict) why.push('TM Print Pro: above-median volume on the reaction candle');
    if (!estimated) why.push(`TM Print Pro: candle delta ${dir > 0 ? 'positive' : 'negative'}`);
    const s: ConfluenceSetup = { i, dir, entry, stop, target, zone: z, inHvn, pocSlope: slope, estimated, reasons: why };
    if (!best || z.peak$ > best.zone.peak$) best = s;
  }
  return best;
}

export interface ConfluenceTrade {
  setup: ConfluenceSetup;
  exitIdx: number;
  exit: number;
  outcome: 'won' | 'lost' | 'timeout';
  /** Gross R (no costs). */
  r: number;
}

/** Walks the candles after the setup: stop first when a candle touches both, gap through the stop exits at the open. */
export function simulateConfluence(bars: readonly FootprintBar[], s: ConfluenceSetup, maxHold: number): ConfluenceTrade | undefined {
  const risk = Math.abs(s.entry - s.stop);
  if (!(risk > 0)) return undefined;
  const up = s.dir > 0;
  for (let k = s.i + 1; k < bars.length && k <= s.i + maxHold; k++) {
    const b = bars[k];
    if (up ? b.low <= s.stop : b.high >= s.stop) {
      const x = up ? Math.min(s.stop, b.open) : Math.max(s.stop, b.open);
      return { setup: s, exitIdx: k, exit: x, outcome: 'lost', r: (s.dir * (x - s.entry)) / risk };
    }
    if (up ? b.high >= s.target : b.low <= s.target) {
      const x = up ? Math.max(s.target, b.open) : Math.min(s.target, b.open);
      return { setup: s, exitIdx: k, exit: x, outcome: 'won', r: (s.dir * (x - s.entry)) / risk };
    }
    if (k === s.i + maxHold) return { setup: s, exitIdx: k, exit: b.close, outcome: 'timeout', r: (s.dir * (b.close - s.entry)) / risk };
  }
  return undefined;
}
