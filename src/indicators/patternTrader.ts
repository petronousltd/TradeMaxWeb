/**
 * Pattern Trader — chart patterns find the opportunity, a candlestick pattern confirms the entry, fixed 1:R target.
 *
 * Walk-forward and causal: swings are fractal pivots confirmed k bars later, a pattern is evaluated only when its last
 * swing confirms, and every trade is scored only on the bars after its entry. Nothing looks ahead.
 *
 * Chart patterns (on the alternating confirmed swings):
 *   head & shoulders / inverse · double top / bottom · triple top / bottom · ascending / descending / symmetrical
 *   triangle · rising / falling wedge · rectangle · bull / bear flag · cup & handle / inverse
 * Each gives a breakout line, a direction (or both), an invalidation level and a measured move (pattern height).
 *
 * Entry (after a close through the line, within `maxWait` bars of the pattern):
 *   'breakout' — the breakout bar itself is a confirming candle;
 *   'retest'   — price comes back to the line within `retestBars` and prints a confirming candle there;
 *   'both'     — whichever comes first.
 * Stop beyond the confirming candle (and the bar before it), target = entry ± R × risk. Filters: risk between
 * 0.3 and `maxRiskAtr` ATR, measured move must reach the target (`needRoom`), optional EMA trend filter for
 * continuation / two-way patterns, one trade at a time.
 *
 * Statistics: per pattern n, hit rate with a Wilson 95 % interval, average R. `provenOnly` trades a pattern only when
 * its own earlier trades (walk-forward) number ≥ `minN` and average > 0 R — the filter learns from the past only.
 */
import { ALL_CANDLES, candleConfirm, type CandleName } from './candlePatterns';

export interface PBar {
  /** Optional: enables the breakout volume filter. */
  volume?: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type PatternName =
  | 'hs'
  | 'ihs'
  | 'dtop'
  | 'dbot'
  | 'ttop'
  | 'tbot'
  | 'asc'
  | 'desc'
  | 'sym'
  | 'rwedge'
  | 'fwedge'
  | 'rect'
  | 'bullflag'
  | 'bearflag'
  | 'cup'
  | 'icup';

export const PATTERN_LABEL: Record<PatternName, string> = {
  hs: 'Head & shoulders',
  ihs: 'Inverse head & shoulders',
  dtop: 'Double top',
  dbot: 'Double bottom',
  ttop: 'Triple top',
  tbot: 'Triple bottom',
  asc: 'Ascending triangle',
  desc: 'Descending triangle',
  sym: 'Symmetrical triangle',
  rwedge: 'Rising wedge',
  fwedge: 'Falling wedge',
  rect: 'Rectangle',
  bullflag: 'Bull flag',
  bearflag: 'Bear flag',
  cup: 'Cup & handle',
  icup: 'Inverse cup & handle',
};
export const ALL_PATTERNS = Object.keys(PATTERN_LABEL) as PatternName[];
/** Patterns that continue a trend or break either way: the EMA trend filter applies to these. */
const CONTINUATION = new Set<PatternName>(['asc', 'desc', 'sym', 'rect', 'bullflag', 'bearflag', 'cup', 'icup']);

export interface PTParams {
  /** 'structure': stop beyond the broken line (and the candle); 'candle': just beyond the confirming candle (tighter). */
  stopMode: 'structure' | 'candle';
  /** Minimum pattern height in ATR (small patterns are noise). */
  minHeightAtr: number;
  /** Breakout bar volume ≥ this × the 20-bar average (0 = off; needs volume). */
  breakVol: number;
  /** Breakout close at least 0.1 ATR past the line with a body ≥ 50 % of its range. */
  strongBreak: boolean;
  swingK: number;
  atrLen: number;
  /** Target in R: 2 or 3 (any value ≥ 1). */
  targetR: number;
  entry: 'breakout' | 'retest' | 'both';
  maxWait: number;
  retestBars: number;
  maxRiskAtr: number;
  needRoom: boolean;
  trendFilter: boolean;
  trendLen: number;
  provenOnly: boolean;
  minN: number;
  horizon: number;
  patterns: PatternName[];
  candles: CandleName[];
}

export const DEFAULT_PT: PTParams = {
  stopMode: 'structure',
  minHeightAtr: 2,
  breakVol: 0,
  strongBreak: true,
  swingK: 3,
  atrLen: 14,
  targetR: 2,
  entry: 'both',
  maxWait: 30,
  retestBars: 12,
  maxRiskAtr: 2.5,
  needRoom: true,
  trendFilter: true,
  trendLen: 50,
  provenOnly: false,
  minN: 5,
  horizon: 120,
  patterns: ALL_PATTERNS,
  candles: ALL_CANDLES,
};

export interface Pt {
  i: number;
  p: number;
}

export interface PatternHit {
  name: PatternName;
  /** +1 long only, −1 short only, 0 either way. */
  dir: 1 | -1 | 0;
  pts: Pt[];
  /** Bar the pattern became known (last swing confirmed). */
  from: number;
  /** Long break line / short break line (price at bar i). */
  up?: (i: number) => number;
  dn?: (i: number) => number;
  /** Invalidation for longs (below) / shorts (above). */
  invLong: number;
  invShort: number;
  height: number;
  /** What happened: traded, broke without a confirmed entry, invalidated, expired, or still waiting. */
  state: 'traded' | 'broken' | 'invalid' | 'expired' | 'waiting';
  /** Bar where the pattern stopped being active. */
  end: number;
  /** Bar of the breakout close, if any. */
  breakAt?: number;
}

export interface PTTrade {
  pattern: PatternName;
  candle: CandleName;
  side: 1 | -1;
  /** 'breakout' bar or 'retest'. */
  how: 'breakout' | 'retest';
  i: number;
  entry: number;
  stop: number;
  target: number;
  outcome: 'win' | 'loss' | 'expired' | 'open';
  /** Bar where it closed (or the last bar). */
  exitAt: number;
  r: number;
}

export interface PTStat {
  name: PatternName | 'all';
  n: number;
  wins: number;
  hit: number;
  lo: number;
  hi: number;
  avgR: number;
}

export interface PTResult {
  patterns: PatternHit[];
  trades: PTTrade[];
  stats: PTStat[];
  /** Hit rate needed to break even at this R (1 / (1 + R)). */
  breakEven: number;
}

/** Wilson 95 % interval for k successes in n. */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(c - m) / d, (c + m) / d];
}

interface Swing {
  i: number;
  p: number;
  hi: boolean;
}

const line = (a: Pt, b: Pt) => {
  const s = b.i === a.i ? 0 : (b.p - a.p) / (b.i - a.i);
  return (i: number) => a.p + s * (i - a.i);
};

/** Pattern checks on the alternating swing list (last element = the swing that just confirmed). */
function detect(sw: Swing[], atr: number, conf: number, allow: ReadonlySet<PatternName>): PatternHit[] {
  const out: PatternHit[] = [];
  const n = sw.length;
  const at = (k: number) => sw[n - k];
  const mk = (name: PatternName, dir: 1 | -1 | 0, pts: Swing[], o: Partial<PatternHit> & { invLong?: number; invShort?: number; height: number }) => {
    if (!allow.has(name)) return;
    out.push({ name, dir, pts: pts.map((s) => ({ i: s.i, p: s.p })), from: conf, invLong: o.invLong ?? -Infinity, invShort: o.invShort ?? Infinity, height: o.height, up: o.up, dn: o.dn, state: 'waiting', end: conf });
  };
  // ── 5 swings: head & shoulders, triple top / bottom ──
  if (n >= 5) {
    const [s1, n1, hd, n2, s2] = [at(5), at(4), at(3), at(2), at(1)];
    const top = s1.hi;
    const sg = top ? 1 : -1;
    const neck = line(n1, n2);
    const hH = Math.abs(hd.p - neck(hd.i));
    // H&S: head beyond both shoulders, shoulders roughly level, each shoulder clearly beyond the neck.
    if ((hd.p - s1.p) * sg > 0 && (hd.p - s2.p) * sg > 0 && hH >= 1.5 * atr && Math.abs(s1.p - s2.p) <= 0.35 * hH && (s1.p - neck(s1.i)) * sg >= 0.25 * hH && (s2.p - neck(s2.i)) * sg >= 0.25 * hH) {
      if (top) mk('hs', -1, [s1, n1, hd, n2, s2], { dn: neck, invShort: s2.p, height: hH });
      else mk('ihs', 1, [s1, n1, hd, n2, s2], { up: neck, invLong: s2.p, height: hH });
    }
    // Triple: three extremes within tolerance, flat neckline at the two inner swings' extreme.
    const ext = [s1.p, hd.p, s2.p];
    const span = Math.max(...ext) - Math.min(...ext);
    const neckP = top ? Math.min(n1.p, n2.p) : Math.max(n1.p, n2.p);
    const h3 = top ? Math.max(...ext) - neckP : neckP - Math.min(...ext);
    if (h3 >= 1.5 * atr && span <= Math.max(0.3 * atr, 0.12 * h3) && s2.i - s1.i >= 10) {
      if (top) mk('ttop', -1, [s1, n1, hd, n2, s2], { dn: () => neckP, invShort: Math.max(...ext), height: h3 });
      else mk('tbot', 1, [s1, n1, hd, n2, s2], { up: () => neckP, invLong: Math.min(...ext), height: h3 });
    }
  }
  // ── 3 swings: double top / bottom ──
  if (n >= 3) {
    const [a, m, b] = [at(3), at(2), at(1)];
    const top = a.hi;
    const h = top ? Math.max(a.p, b.p) - m.p : m.p - Math.min(a.p, b.p);
    if (h >= 1.5 * atr && b.i - a.i >= 5 && Math.abs(a.p - b.p) <= Math.max(0.3 * atr, 0.1 * h)) {
      if (top) mk('dtop', -1, [a, m, b], { dn: () => m.p, invShort: Math.max(a.p, b.p), height: h });
      else mk('dbot', 1, [a, m, b], { up: () => m.p, invLong: Math.min(a.p, b.p), height: h });
    }
  }
  // ── 4 swings: cup & handle, converging / parallel lines ──
  if (n >= 4) {
    const [A, B, C, D] = [at(4), at(3), at(2), at(1)];
    // Cup & handle: rim A ≈ rim C, deep cup B, shallow handle D (< 40 % of the depth), wide enough.
    if (A.hi) {
      const depth = Math.min(A.p, C.p) - B.p;
      if (depth >= 2 * atr && Math.abs(A.p - C.p) <= 0.15 * depth && C.i - A.i >= 15 && C.p - D.p <= 0.4 * depth && D.p > B.p + 0.5 * depth)
        mk('cup', 1, [A, B, C, D], { up: () => Math.max(A.p, C.p), invLong: D.p, height: depth });
    } else {
      const depth = B.p - Math.max(A.p, C.p);
      if (depth >= 2 * atr && Math.abs(A.p - C.p) <= 0.15 * depth && C.i - A.i >= 15 && D.p - C.p <= 0.4 * depth && D.p < B.p - 0.5 * depth)
        mk('icup', -1, [A, B, C, D], { dn: () => Math.min(A.p, C.p), invShort: D.p, height: depth });
    }
    const highs = [A, B, C, D].filter((s) => s.hi);
    const lows = [A, B, C, D].filter((s) => !s.hi);
    if (highs.length === 2 && lows.length === 2) {
      const U = line(highs[0], highs[1]);
      const L = line(lows[0], lows[1]);
      const first = Math.min(A.i, B.i);
      const wStart = U(first) - L(first);
      const wEnd = U(conf) - L(conf);
      const span = Math.max(1, D.i - A.i);
      // Slope per pattern span in ATR: |move over the span| < 0.6 ATR = flat.
      const su = (U(D.i) - U(A.i)) / atr;
      const sl = (L(D.i) - L(A.i)) / atr;
      const flat = (x: number) => Math.abs(x) < 0.6;
      if (wStart >= 1.5 * atr && wEnd >= 0.8 * atr && span >= 8) {
        const h = wStart;
        if (flat(su) && sl > 0.6) mk('asc', 1, [A, B, C, D], { up: U, invLong: lows[1].p, height: h });
        else if (flat(sl) && su < -0.6) mk('desc', -1, [A, B, C, D], { dn: L, invShort: highs[1].p, height: h });
        else if (su < -0.6 && sl > 0.6) mk('sym', 0, [A, B, C, D], { up: U, dn: L, invLong: lows[1].p, invShort: highs[1].p, height: h });
        else if (su > 0.6 && sl > su && wEnd < wStart) mk('rwedge', -1, [A, B, C, D], { dn: L, invShort: highs[1].p, height: h });
        else if (su < -0.6 && sl < -0.6 && su < sl && wEnd < wStart) mk('fwedge', 1, [A, B, C, D], { up: U, invLong: lows[1].p, height: h });
        else if (flat(su) && flat(sl)) mk('rect', 0, [A, B, C, D], { up: U, dn: L, invLong: lows[1].p, invShort: highs[1].p, height: h });
      }
    }
  }
  // ── Flags: a sharp pole, then a shallow counter-swing (≤ 50 % of the pole) ──
  if (n >= 3) {
    const [p0, p1, p2] = [at(3), at(2), at(1)];
    const pole = Math.abs(p1.p - p0.p);
    if (pole >= 3 * atr && p1.i - p0.i <= 15) {
      if (!p0.hi && p1.hi && !p2.hi && p1.p - p2.p <= 0.5 * pole && p2.p > p0.p) mk('bullflag', 1, [p0, p1, p2], { up: () => p1.p, invLong: p2.p, height: pole });
      if (p0.hi && !p1.hi && p2.hi && p2.p - p1.p <= 0.5 * pole && p2.p < p0.p) mk('bearflag', -1, [p0, p1, p2], { dn: () => p1.p, invShort: p2.p, height: pole });
    }
  }
  return out;
}

export function patternTrader(bars: readonly PBar[], p: PTParams = DEFAULT_PT): PTResult {
  const n = bars.length;
  const allowP = new Set(p.patterns);
  const allowC = new Set(p.candles);
  const atr: number[] = new Array(n).fill(NaN);
  const ema: number[] = new Array(n).fill(NaN);
  let a = NaN;
  let e = NaN;
  const ke = 2 / (p.trendLen + 1);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const tr = i ? Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)) : b.high - b.low;
    a = i < p.atrLen ? (Number.isNaN(a) ? tr : a + (tr - a) / (i + 1)) : a + (tr - a) / p.atrLen;
    atr[i] = a;
    e = Number.isNaN(e) ? b.close : e + ke * (b.close - e);
    ema[i] = e;
  }
  const volAvg: number[] = new Array(n).fill(NaN);
  const hasVol = n > 0 && bars.some((b) => (b.volume ?? 0) > 0);
  if (hasVol) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += bars[i].volume ?? 0;
      if (i >= 20) sum -= bars[i - 20].volume ?? 0;
      volAvg[i] = sum / Math.min(20, i + 1);
    }
  }
  const k = p.swingK;
  const sw: Swing[] = [];
  const patterns: PatternHit[] = [];
  const active: PatternHit[] = [];
  const trades: PTTrade[] = [];
  const hist = new Map<PatternName, number[]>();
  let busyUntil = -1;

  const score = (t: Omit<PTTrade, 'outcome' | 'exitAt' | 'r'>): PTTrade => {
    const risk = Math.abs(t.entry - t.stop);
    for (let j = t.i + 1; j < n && j <= t.i + p.horizon; j++) {
      const b = bars[j];
      if (t.side === 1 ? b.low <= t.stop : b.high >= t.stop) return { ...t, outcome: 'loss', exitAt: j, r: -1 };
      if (t.side === 1 ? b.high >= t.target : b.low <= t.target) return { ...t, outcome: 'win', exitAt: j, r: p.targetR };
      if (j === t.i + p.horizon) return { ...t, outcome: 'expired', exitAt: j, r: (t.side * (b.close - t.entry)) / risk };
    }
    return { ...t, outcome: 'open', exitAt: n - 1, r: (t.side * (bars[n - 1].close - t.entry)) / risk };
  };
  /** Walk-forward record of this pattern: only trades already closed before bar i. */
  const proven = (name: PatternName, i: number) => {
    const rs = trades.filter((t) => t.pattern === name && t.outcome !== 'open' && t.exitAt < i).map((t) => t.r);
    return rs.length >= p.minN && rs.reduce((x, y) => x + y, 0) / rs.length > 0;
  };

  const tryEnter = (pat: PatternHit, i: number, side: 1 | -1, how: 'breakout' | 'retest', level: number): boolean => {
    if (i <= busyUntil) return false;
    const A = atr[i];
    const candle = candleConfirm(bars, i, side, A, allowC);
    if (!candle) return false;
    if (p.trendFilter && CONTINUATION.has(pat.name) && (side === 1 ? bars[i].close < ema[i] : bars[i].close > ema[i])) return false;
    if (p.provenOnly && !proven(pat.name, i)) return false;
    const b = bars[i];
    const pb = bars[i - 1];
    const entry = b.close;
    const candleStop = side === 1 ? Math.min(b.low, pb.low) - 0.1 * A : Math.max(b.high, pb.high) + 0.1 * A;
    // Structure: beyond the broken line by 0.5 ATR as well, so a normal retest does not stop the trade out.
    const stop = p.stopMode === 'structure' ? (side === 1 ? Math.min(candleStop, level - 0.5 * A) : Math.max(candleStop, level + 0.5 * A)) : candleStop;
    const risk = Math.abs(entry - stop);
    if (risk < 0.3 * A || risk > p.maxRiskAtr * A) return false;
    const target = entry + side * p.targetR * risk;
    // Room: the measured move (break level ± pattern height) must reach the target.
    if (p.needRoom && (side === 1 ? level + pat.height < target : level - pat.height > target)) return false;
    const t = score({ pattern: pat.name, candle, side, how, i, entry, stop, target });
    trades.push(t);
    const arr = hist.get(pat.name) ?? [];
    arr.push(t.r);
    hist.set(pat.name, arr);
    busyUntil = t.exitAt;
    pat.state = 'traded';
    pat.end = i;
    return true;
  };

  for (let i = 0; i < n; i++) {
    // 1. A pivot at j = i − k confirms now.
    const j = i - k;
    if (j >= k) {
      let isH = true;
      let isL = true;
      // Strictly beyond the bars before, at least equal to the bars after (equal highs: the first one is the pivot).
      for (let q = j - k; q <= j + k; q++) {
        if (q === j) continue;
        if (q < j ? bars[q].high >= bars[j].high : bars[q].high > bars[j].high) isH = false;
        if (q < j ? bars[q].low <= bars[j].low : bars[q].low < bars[j].low) isL = false;
      }
      const add = (s: Swing) => {
        const last = sw[sw.length - 1];
        if (last && last.hi === s.hi) {
          if (s.hi ? s.p > last.p : s.p < last.p) sw[sw.length - 1] = s;
          else return false;
        } else sw.push(s);
        return true;
      };
      let changed = false;
      if (isH) changed = add({ i: j, p: bars[j].high, hi: true }) || changed;
      if (isL) changed = add({ i: j, p: bars[j].low, hi: false }) || changed;
      if (changed && Number.isFinite(atr[i])) {
        for (const pat of detect(sw.slice(-6), atr[i], i, allowP)) {
          if (pat.height < p.minHeightAtr * atr[i]) continue;
          // Same pattern on the same swings already active: skip.
          if (active.some((x) => x.name === pat.name && x.pts[x.pts.length - 1].i === pat.pts[pat.pts.length - 1].i)) continue;
          patterns.push(pat);
          active.push(pat);
        }
      }
    }
    // 2. Advance active patterns.
    for (let q = active.length - 1; q >= 0; q--) {
      const pat = active[q];
      if (i <= pat.from) continue;
      const b = bars[i];
      const done = (st: PatternHit['state']) => {
        pat.state = st;
        pat.end = i;
        active.splice(q, 1);
      };
      if (pat.breakAt === undefined) {
        if (i - pat.from > p.maxWait) {
          done('expired');
          continue;
        }
        const upL = pat.up?.(i);
        const dnL = pat.dn?.(i);
        const A0 = atr[i];
        const firm = !p.strongBreak || Math.abs(b.close - b.open) >= 0.5 * (b.high - b.low);
        const volOk = !(p.breakVol > 0) || !hasVol || (b.volume ?? 0) >= p.breakVol * volAvg[i - 1 >= 0 ? i - 1 : 0];
        const pad = p.strongBreak ? 0.1 * A0 : 0;
        const brokeUp = upL !== undefined && pat.dir !== -1 && b.close > upL + pad && b.close > b.open && firm && volOk;
        const brokeDn = dnL !== undefined && pat.dir !== 1 && b.close < dnL - pad && b.close < b.open && firm && volOk;
        if (!brokeUp && !brokeDn && ((pat.dir === 1 && b.close < pat.invLong) || (pat.dir === -1 && b.close > pat.invShort))) {
          done('invalid');
          continue;
        }
        if (brokeUp || brokeDn) {
          pat.breakAt = i;
          pat.dir = brokeUp ? 1 : -1;
          if (p.entry !== 'retest' && tryEnter(pat, i, pat.dir, 'breakout', (brokeUp ? upL : dnL)!)) {
            active.splice(q, 1);
            continue;
          }
          if (p.entry === 'breakout') done('broken');
        }
        continue;
      }
      // Broken: wait for a retest with a confirming candle.
      const side = pat.dir as 1 | -1;
      const lvl = (side === 1 ? pat.up : pat.dn)!(pat.breakAt);
      const A = atr[i];
      if (i - pat.breakAt > p.retestBars || (side === 1 ? b.close < lvl - 0.5 * A : b.close > lvl + 0.5 * A)) {
        done('broken');
        continue;
      }
      const touched = side === 1 ? b.low <= lvl + 0.3 * A : b.high >= lvl - 0.3 * A;
      if (touched && (side === 1 ? b.close > lvl : b.close < lvl) && tryEnter(pat, i, side, 'retest', lvl)) active.splice(q, 1);
    }
  }
  for (const pat of active) pat.end = n - 1;

  const stat = (name: PTStat['name'], ts: PTTrade[]): PTStat => {
    const d = ts.filter((t) => t.outcome !== 'open');
    const wins = d.filter((t) => t.outcome === 'win').length;
    const [lo, hi] = wilson(wins, d.length);
    return { name, n: d.length, wins, hit: d.length ? wins / d.length : 0, lo, hi, avgR: d.length ? d.reduce((x, t) => x + t.r, 0) / d.length : 0 };
  };
  const stats = [stat('all', trades), ...ALL_PATTERNS.map((nm) => stat(nm, trades.filter((t) => t.pattern === nm))).filter((s) => s.n > 0)];
  return { patterns, trades, stats, breakEven: 1 / (1 + p.targetR) };
}
