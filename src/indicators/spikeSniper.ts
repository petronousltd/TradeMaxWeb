/**
 * Spike Sniper — key levels where spikes have happened repeatedly, for synthetic markets only (Deriv Boom / Crash,
 * Jump, Step, Volatility …; Weltrade SyntX: GainX / PainX, SFX-Vol, BreakX / SwitchX / TrendX, FX-Vol, FlipX …).
 *  1. Spikes: a closed bar whose move is abnormally large against the recent bars. 'atr' = the move from the previous
 *     close to the bar's extreme ≥ spikeK × the median true range of the previous `win` bars (a median, so earlier
 *     spikes do not inflate the scale as they do an ATR); 'z' = the close-to-close return's robust z-score (median /
 *     MAD of the previous `win` returns) ≥ spikeK. Direction follows the index family: Boom / GainX spike up only,
 *     Crash / PainX down only, the others both ways.
 *  2. Key levels: each spike's origin (the previous close) and its extreme are clustered into price levels (within
 *     tolK × scale). A level is valid once spikes have started or ended there at least `minTouches` times
 *     ("repeatedly"), it held on most retests (Laplace-smoothed hold ratio ≥ minHold) and its recency-weighted
 *     touch score is ≥ minScore. A close beyond it by breakK × scale breaks it and removes it.
 *  3. Signal: a fresh return to a valid level from its own side (support for an up-spike level, resistance for a
 *     down-spike level) flags the next spike: side = the level's spike direction, entry = the NEXT bar's open, stop =
 *     the level ∓ stopK × scale, target = tpR × risk ('r') or tpSpike × the level's median spike size ('spike').
 *     Exit: stop first when a bar touches both (conservative), a gap through the stop fills at the open, timeout at
 *     the close after maxHold bars. One trade at a time.
 *  4. Top-down (optional, topDown > 0): trade only with the higher-timeframe bias — the last COMPLETED HTF candle's
 *     close (HTF = topDown × the chart bar) against the mean of the last tdLen completed HTF closes. The tuner keeps
 *     it only when it beats the same settings without it on the validation part.
 *  5. Honest tuning: walkForwardTune() searches parameters on the oldest part (tune), loops through the best
 *     candidates — refining the grid round after round — until one also has positive expectancy and a spike-hit rate
 *     above the base rate on the next part (validate), then runs it ONCE on the newest, unseen part (test). Only the
 *     test is reported; when nothing passes validation the verdict says "no edge".
 * Causal: everything at bar i uses bars ≤ i (the scale uses bars < i); the trade fills at bar i + 1. Signals only.
 */

import study from './spikeSniperStudy.json';

export interface SpikeBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** boom = up spikes only, crash = down spikes only, jump / vol = both ways. */
export type SpikeFamily = 'boom' | 'crash' | 'jump' | 'vol';

export interface SpikeGroup {
  /** Study / settings key, e.g. 'deriv-boom'. */
  key: string;
  label: string;
  family: SpikeFamily;
  venue: 'Deriv' | 'Weltrade';
}

/**
 * The synthetic group of a symbol (undefined = not a synthetic market: refuse it). Weltrade `_r` codes are its
 * RAW_SPREAD forex / metals / CFDs, not synthetics; its synthetics are the SyntX codes (GainX-400, FX-Vol-60 …).
 */
export function spikeGroup(symbol: string): SpikeGroup | undefined {
  const s = (symbol ?? '').trim();
  if (!s || /_r$/i.test(s)) return undefined;
  const D = 'Deriv' as const;
  const W = 'Weltrade' as const;
  if (/GainX/i.test(s)) return { key: 'wt-gainx', label: 'Weltrade GainX (up spikes)', family: 'boom', venue: W };
  if (/PainX/i.test(s)) return { key: 'wt-painx', label: 'Weltrade PainX (down spikes)', family: 'crash', venue: W };
  if (/^(SFX[-\s]?Vol|BreakX|SwitchX|TrendX)/i.test(s)) return { key: 'wt-jump', label: 'Weltrade SFX-Vol / BreakX / SwitchX / TrendX', family: 'jump', venue: W };
  if (/^(FX[-\s]?Vol|FlipX|FiboX|PlusX|QuadX)/i.test(s)) return { key: 'wt-vol', label: 'Weltrade FX-Vol / FlipX / FiboX', family: 'vol', venue: W };
  if (/^BOOM\d/i.test(s) || /^DEX\d+UP/i.test(s)) return { key: 'deriv-boom', label: 'Deriv Boom (up spikes)', family: 'boom', venue: D };
  if (/^CRASH\d/i.test(s) || /^DEX\d+DN/i.test(s)) return { key: 'deriv-crash', label: 'Deriv Crash (down spikes)', family: 'crash', venue: D };
  if (/^JD\d/i.test(s) || /^RB\d/i.test(s)) return { key: 'deriv-jump', label: 'Deriv Jump / Range Break', family: 'jump', venue: D };
  if (/^stpRNG/i.test(s) || /^STEP/i.test(s) || /^MULTI/i.test(s)) return { key: 'deriv-step', label: 'Deriv Step', family: 'vol', venue: D };
  if (/^(R_\d|1HZ\d|RDBULL|RDBEAR|WLD|DSI|RANGE)/i.test(s)) return { key: 'deriv-vol', label: 'Deriv Volatility', family: 'vol', venue: D };
  return undefined;
}

export interface SpikeParams {
  measure: 'atr' | 'z';
  /** Spike threshold (× median range, or robust z). */
  spikeK: number;
  /** Bars behind each bar for its scale (median range / median + MAD of returns). */
  win: number;
  /** Cluster tolerance and touch distance, × scale. */
  tolK: number;
  /** Spikes that started or ended at a level before it is valid (≥ 2 = repeated). */
  minTouches: number;
  /** Recency half-life of a touch in the score (bars). */
  decay: number;
  /** Minimum recency-weighted touch score. */
  minScore: number;
  /** Minimum hold ratio of past retests, (held + 1) / (tests + 2). */
  minHold: number;
  /** Bars a retest must survive (no break) to count as held. */
  holdBars: number;
  /** A close beyond the level by breakK × scale breaks it. */
  breakK: number;
  /** Stop beyond the level, × scale. */
  stopK: number;
  tpMode: 'r' | 'spike';
  tpR: number;
  /** Target = tpSpike × the level's median spike size ('spike'). */
  tpSpike: number;
  maxHold: number;
  /** Bars between two trades at the same level. */
  cooldown: number;
  /** Count spike extremes (where spikes ended) as touches too. */
  useEnds: boolean;
  /** Top-down filter: HTF = topDown × the chart bar (0 = off). */
  topDown: number;
  /** HTF closes in the bias mean. */
  tdLen: number;
  /**
   * Top-down MTF swing levels (the panel's 1H / 4H / 1D swings, from completed HTF candles only) for the entry:
   * 'discount' = long only in the lower half of the 1H swing range, short only in the upper half (the panel's "good
   * location"); 'confluence' = the spike level must sit within htfTolK × scale of an HTF swing level.
   */
  htfEntry: 'off' | 'discount' | 'confluence';
  /**
   * ... and for the exit: 'target' = the nearest HTF swing level beyond entry + htfMinRR × risk (else the normal
   * target); 'stopTarget' = also the stop beyond the 1H swing (the panel's invalidation) when that risk ≤ htfMaxRisk ×
   * scale and it is wider than the level stop.
   */
  htfExit: 'off' | 'target' | 'stopTarget';
  htfTolK: number;
  htfMinRR: number;
  htfMaxRisk: number;
}

export const SPIKE_DEFAULTS: SpikeParams = {
  measure: 'atr',
  spikeK: 4,
  win: 120,
  tolK: 0.6,
  minTouches: 2,
  decay: 600,
  minScore: 0.8,
  minHold: 0.5,
  holdBars: 10,
  breakK: 1,
  stopK: 1,
  tpMode: 'r',
  tpR: 2,
  tpSpike: 0.5,
  maxHold: 30,
  cooldown: 10,
  useEnds: true,
  topDown: 0,
  tdLen: 10,
  htfEntry: 'off',
  htfExit: 'off',
  htfTolK: 3,
  htfMinRR: 1,
  htfMaxRisk: 40,
};

export interface Spike {
  i: number;
  dir: 1 | -1;
  /** Where it started (the previous close) and ended (the bar's extreme). */
  from: number;
  to: number;
  /** Size in scale units (× median range, or robust z). */
  k: number;
}

export interface SpikeLevel {
  id: number;
  p: number;
  /** Bar indices of the spikes that started / ended here, and their sizes (price). */
  touches: number[];
  sizes: number[];
  /** Sum of the touching spikes' directions: sign = the spike side expected from this level. */
  dirSum: number;
  starts: number;
  ends: number;
  tests: number;
  held: number;
  /** Bar of the retest being watched (resolves after holdBars). */
  testI?: number;
  lastTrade: number;
  born: number;
  broken?: number;
}

export type SpikeStatus = 'win' | 'loss' | 'timeout' | 'open' | 'pending';
export interface SpikeTrade {
  /** Signal bar (closed) and fill bar (= i + 1). */
  i: number;
  iFill: number;
  iExit?: number;
  dir: 1 | -1;
  level: number;
  levelId: number;
  touches: number;
  /** First touch of the level (bar index), for drawings. */
  born: number;
  entry: number;
  stop: number;
  target: number;
  /** Scale at the signal (price per unit). */
  scale: number;
  r?: number;
  status: SpikeStatus;
  /** A spike in the trade's direction came within maxHold bars of the fill (the prediction was right). */
  spikeHit?: boolean;
}

export interface SpikeStats {
  spikes: number;
  levels: number;
  trades: number;
  wins: number;
  winRate: number;
  avgR: number;
  totalR: number;
  /** Share of signals followed by a spike in their direction within maxHold bars, and the same share for any bar. */
  predHit: number;
  baseHit: number;
}

export interface SpikeResult {
  family: SpikeFamily;
  scale: Float64Array;
  spikes: Spike[];
  /** Live levels at the last bar (valid flagged), newest first. */
  levels: Array<SpikeLevel & { valid: boolean; score: number }>;
  /** Levels broken during the run (last 40). */
  broken: SpikeLevel[];
  trades: SpikeTrade[];
  /** Top-down bias per bar (+1 / −1 / 0), when topDown > 0. */
  bias?: Int8Array;
  stats: SpikeStats;
}

const median = (a: readonly number[]): number => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Sorted window kept by insertion (O(win) per step). */
class RollingSorted {
  private buf: number[] = [];
  private q: number[] = [];
  constructor(private readonly n: number) {}
  private at(x: number): number {
    let lo = 0;
    let hi = this.buf.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.buf[m] < x) lo = m + 1;
      else hi = m;
    }
    return lo;
  }
  push(x: number): void {
    if (!Number.isFinite(x)) return;
    this.q.push(x);
    this.buf.splice(this.at(x), 0, x);
    if (this.q.length > this.n) this.buf.splice(this.at(this.q.shift()!), 1);
  }
  get size(): number {
    return this.buf.length;
  }
  median(): number {
    const s = this.buf;
    if (!s.length) return NaN;
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  /** Median absolute deviation around `c`. */
  mad(c: number): number {
    return median(this.buf.map((x) => Math.abs(x - c)));
  }
}

export interface SpikePrep {
  win: number;
  /** Median true range of the previous win bars (NaN in the warm-up). */
  medTr: Float64Array;
  /** Median and MAD (×1.4826) of the previous win close-to-close returns. */
  medR: Float64Array;
  madR: Float64Array;
  /** HTF swing levels (filled on first use). */
  htf?: HtfSwings;
}

/** Per-bar scales from bars before each bar only (no look-ahead). Reusable across parameter sets with the same win. */
export function spikePrep(bars: readonly SpikeBar[], win: number): SpikePrep {
  const n = bars.length;
  const medTr = new Float64Array(n).fill(NaN);
  const medR = new Float64Array(n).fill(NaN);
  const madR = new Float64Array(n).fill(NaN);
  const tr = new RollingSorted(win);
  const rr = new RollingSorted(win);
  const minN = Math.max(10, Math.floor(win / 2));
  for (let i = 0; i < n; i++) {
    if (tr.size >= minN) {
      medTr[i] = tr.median();
      const m = rr.median();
      medR[i] = m;
      madR[i] = 1.4826 * rr.mad(m);
    }
    const b = bars[i];
    const pc = i > 0 ? bars[i - 1].c : b.o;
    tr.push(Math.max(b.h, pc) - Math.min(b.l, pc));
    if (i > 0) rr.push(b.c - pc);
  }
  return { win, medTr, medR, madR };
}

export const familyDirs = (f: SpikeFamily): Array<1 | -1> => (f === 'boom' ? [1] : f === 'crash' ? [-1] : [1, -1]);

/** Spikes on closed bars (each from that bar and the scale of the bars before it). */
export function detectSpikes(bars: readonly SpikeBar[], p: Pick<SpikeParams, 'measure' | 'spikeK'>, family: SpikeFamily, prep: SpikePrep): Spike[] {
  const out: Spike[] = [];
  const dirs = familyDirs(family);
  for (let i = 1; i < bars.length; i++) {
    const s = prep.medTr[i];
    if (!(s > 0)) continue;
    const b = bars[i];
    const pc = bars[i - 1].c;
    for (const d of dirs) {
      let k: number;
      if (p.measure === 'z') {
        const sd = Math.max(prep.madR[i], s * 0.05);
        k = (d * (b.c - pc - prep.medR[i])) / sd;
      } else {
        if ((b.c - pc) * d <= 0) continue;
        k = (d === 1 ? b.h - pc : pc - b.l) / s;
      }
      if (k >= p.spikeK) {
        out.push({ i, dir: d, from: pc, to: d === 1 ? b.h : b.l, k });
        break;
      }
    }
  }
  return out;
}

/** Chart bar length (ms): the median gap between bar opens. */
export function barMsOf(bars: readonly SpikeBar[]): number {
  const g: number[] = [];
  for (let i = Math.max(1, bars.length - 200); i < bars.length; i++) g.push(bars[i].t - bars[i - 1].t);
  const m = median(g);
  return m > 0 ? m : 60_000;
}

/**
 * Top-down bias per chart bar: HTF candles of mult × the chart bar (UTC-aligned); bar i sees only the HTF candles that
 * closed before its own HTF candle opened. +1 when the last completed HTF close is above the mean of the last len
 * completed HTF closes, −1 below, 0 while warming up.
 */
export function topDownBias(bars: readonly SpikeBar[], mult: number, len: number): Int8Array {
  const n = bars.length;
  const out = new Int8Array(n);
  if (mult <= 1 || !n) return out;
  const htf = barMsOf(bars) * mult;
  const closes: number[] = [];
  let cur = Math.floor(bars[0].t / htf);
  let lastC = bars[0].c;
  for (let i = 0; i < n; i++) {
    const k = Math.floor(bars[i].t / htf);
    if (k !== cur) {
      closes.push(lastC);
      cur = k;
    }
    lastC = bars[i].c;
    if (closes.length >= len) {
      const w = closes.slice(-len);
      const m = w.reduce((a, b) => a + b, 0) / len;
      const c = closes[closes.length - 1];
      out[i] = c > m ? 1 : c < m ? -1 : 0;
    }
  }
  return out;
}

export interface HtfSwings {
  /** HTF candle lengths (ms), smallest first. */
  tfs: number[];
  /** Per HTF: the last confirmed swing high / low known at each chart bar (NaN = none yet), as the Top-down MTF panel
   *  reads it (pivot = piv candles each side; the high extended by any higher high since, the low likewise). */
  hi: Float64Array[];
  lo: Float64Array[];
}

const H_MS = 3_600_000;
/** The HTFs for a chart bar: 1H / 4H / 1D (the panel's swing levels), keeping those ≥ 4 chart bars. */
export const htfTfsFor = (barMs: number): number[] => [H_MS, 4 * H_MS, 24 * H_MS].filter((t) => t >= 4 * barMs);

/** Complete UTC buckets of `tf` built from the chart bars (the first, possibly partial, bucket and the unfinished last one are left out). */
function bucketsOf(bars: readonly SpikeBar[], tf: number): SpikeBar[] {
  const out: SpikeBar[] = [];
  let cur: SpikeBar | undefined;
  for (const b of bars) {
    const k = Math.floor(b.t / tf) * tf;
    if (!cur || cur.t !== k) {
      if (cur) out.push(cur);
      cur = { t: k, o: b.o, h: b.h, l: b.l, c: b.c };
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
    }
  }
  // cur (the last bucket) may still be forming: it is revealed by the time rule below anyway, so keep it.
  if (cur) out.push(cur);
  return bars.length && out.length && out[0].t < bars[0].t ? out.slice(1) : out;
}

/**
 * HTF swing levels per chart bar from COMPLETED HTF candles only: a candle opening at T counts from the first chart
 * bar opening at or after T + tf, so bar i never sees an unfinished HTF candle. `ext`: real HTF history per tf (e.g.
 * the venue's 1H / 4H / 1D candles, which reach further back than the chart); the chart's own complete buckets
 * replace / extend it for the times the chart covers.
 */
export function htfSwingLevels(bars: readonly SpikeBar[], tfs: readonly number[] = htfTfsFor(barMsOf(bars)), piv = 3, ext?: Readonly<Record<number, readonly SpikeBar[]>>): HtfSwings {
  const n = bars.length;
  const out: HtfSwings = { tfs: [...tfs], hi: [], lo: [] };
  for (const tf of tfs) {
    const own = bucketsOf(bars, tf);
    const byT = new Map<number, SpikeBar>();
    for (const c of ext?.[tf] ?? []) if (Number.isFinite(c.h) && Number.isFinite(c.l)) byT.set(c.t, c);
    for (const c of own) byT.set(c.t, c);
    const candles = [...byT.values()].sort((a, b) => a.t - b.t);
    const hiA = new Float64Array(n).fill(NaN);
    const loA = new Float64Array(n).fill(NaN);
    const hs: number[] = [];
    const ls: number[] = [];
    let swH = NaN;
    let swL = NaN;
    let j = 0;
    for (let i = 0; i < n; i++) {
      while (j < candles.length && candles[j].t + tf <= bars[i].t) {
        const c = candles[j++];
        hs.push(c.h);
        ls.push(c.l);
        if (Number.isFinite(swH)) swH = Math.max(swH, c.h);
        if (Number.isFinite(swL)) swL = Math.min(swL, c.l);
        const k = hs.length - 1 - piv;
        if (k - piv >= 0) {
          let isH = true;
          let isL = true;
          for (let q = 1; q <= piv; q++) {
            if (!(hs[k] > hs[k - q] && hs[k] >= hs[k + q])) isH = false;
            if (!(ls[k] < ls[k - q] && ls[k] <= ls[k + q])) isL = false;
          }
          if (isH) swH = Math.max(...hs.slice(k));
          if (isL) swL = Math.min(...ls.slice(k));
        }
      }
      hiA[i] = swH;
      loA[i] = swL;
    }
    out.hi.push(hiA);
    out.lo.push(loA);
  }
  return out;
}

const MAX_LEVELS = 60;

/** Recency-weighted touch score of a level at bar i. */
const scoreOf = (L: SpikeLevel, i: number, decay: number) => L.touches.reduce((a, t) => a + Math.pow(0.5, (i - t) / Math.max(1, decay)), 0);
const holdOf = (L: SpikeLevel) => (L.held + 1) / (L.tests + 2);
const dirOf = (L: SpikeLevel): 0 | 1 | -1 => (L.dirSum > 0 ? 1 : L.dirSum < 0 ? -1 : 0);
const lastTouch = (L: SpikeLevel) => L.touches[L.touches.length - 1];
const validAt = (L: SpikeLevel, i: number, p: SpikeParams) => L.touches.length >= p.minTouches && holdOf(L) >= p.minHold && scoreOf(L, i, p.decay) >= p.minScore && dirOf(L) !== 0;

export function runSpikeSniper(bars: readonly SpikeBar[], p: SpikeParams, family: SpikeFamily, prep?: SpikePrep): SpikeResult {
  const n = bars.length;
  const pr = prep && prep.win === p.win && prep.medTr.length === n ? prep : spikePrep(bars, p.win);
  const spikes = detectSpikes(bars, p, family, pr);
  const spikeAt = new Map<number, Spike>();
  for (const s of spikes) spikeAt.set(s.i, s);
  const bias = p.topDown > 1 ? topDownBias(bars, p.topDown, Math.max(2, p.tdLen)) : undefined;
  const useHtf = p.htfEntry !== 'off' || p.htfExit !== 'off';
  const htf = useHtf ? (pr.htf ??= htfSwingLevels(bars)) : undefined;
  /** HTF swing levels known at bar i (every HTF, highs and lows). */
  const htfAt = (i: number): number[] => {
    const o: number[] = [];
    if (htf) for (let k = 0; k < htf.tfs.length; k++) for (const v of [htf.hi[k][i], htf.lo[k][i]]) if (Number.isFinite(v)) o.push(v);
    return o;
  };
  /** Entry filter from the HTF swings (true = take it). */
  const htfOkEntry = (i: number, d: 1 | -1, lvl: number, s: number): boolean => {
    if (!htf || p.htfEntry === 'off') return true;
    if (p.htfEntry === 'confluence') return htfAt(i).some((v) => Math.abs(v - lvl) <= p.htfTolK * s);
    const hi = htf.hi[0]?.[i];
    const lo = htf.lo[0]?.[i];
    if (!(hi > lo)) return false;
    const pos = (bars[i].c - lo) / (hi - lo);
    return d === 1 ? pos <= 0.5 : pos >= 0.5;
  };
  /** Stop and target with the HTF exit (stop / target as given when off or not usable). */
  const htfExit = (i: number, d: 1 | -1, entry: number, stop: number, target: number, s: number): [number, number] => {
    if (!htf || p.htfExit === 'off') return [stop, target];
    let st = stop;
    if (p.htfExit === 'stopTarget') {
      const sw = d === 1 ? htf.lo[0]?.[i] : htf.hi[0]?.[i];
      const cand = Number.isFinite(sw) ? sw - d * 0.2 * s : NaN;
      const risk = (entry - cand) * d;
      if (risk > (entry - stop) * d && risk <= p.htfMaxRisk * s) st = cand;
    }
    const risk = (entry - st) * d;
    const beyond = htfAt(i)
      .filter((v) => (v - entry) * d >= p.htfMinRR * risk)
      .sort((a, b) => (a - b) * d);
    const tg = beyond.length ? beyond[0] : entry + ((target - entry) / ((entry - stop) * d)) * risk;
    return [st, tg];
  };
  let levels: SpikeLevel[] = [];
  const broken: SpikeLevel[] = [];
  const trades: SpikeTrade[] = [];
  let nextId = 1;
  let busyUntil = -1;

  const addPoint = (x: number, i: number, dir: 1 | -1, size: number, start: boolean, s: number) => {
    const tol = p.tolK * s;
    let best: SpikeLevel | undefined;
    let bd = Infinity;
    for (const L of levels) {
      const d = Math.abs(L.p - x);
      if (d <= tol && d < bd) {
        bd = d;
        best = L;
      }
    }
    if (best) {
      const m = best.touches.length;
      best.p = (best.p * m + x) / (m + 1);
      best.touches.push(i);
      best.sizes.push(size);
      best.dirSum += dir;
      if (start) best.starts++;
      else best.ends++;
      return;
    }
    levels.push({ id: nextId++, p: x, touches: [i], sizes: [size], dirSum: dir, starts: start ? 1 : 0, ends: start ? 0 : 1, tests: 0, held: 0, lastTrade: -1e9, born: i });
    if (levels.length > MAX_LEVELS) {
      let k = 0;
      for (let j = 1; j < levels.length; j++) if (lastTouch(levels[j]) < lastTouch(levels[k])) k = j;
      levels.splice(k, 1);
    }
  };

  const close = (T: SpikeTrade, j: number, px: number, st: SpikeStatus) => {
    T.iExit = j;
    T.status = st;
    T.r = ((px - T.entry) * T.dir) / Math.abs(T.entry - T.stop);
    return j;
  };
  /** Walks the trade forward from its fill; returns the exit bar (or the last bar while still open). */
  const simulate = (T: SpikeTrade): number => {
    const last = Math.min(n - 1, T.iFill + p.maxHold - 1);
    for (let j = T.iFill; j <= last; j++) {
      const b = bars[j];
      if (T.dir === 1) {
        if (b.l <= T.stop) return close(T, j, j > T.iFill && b.o < T.stop ? b.o : T.stop, 'loss');
        if (b.h >= T.target) return close(T, j, T.target, 'win');
      } else {
        if (b.h >= T.stop) return close(T, j, j > T.iFill && b.o > T.stop ? b.o : T.stop, 'loss');
        if (b.l <= T.target) return close(T, j, T.target, 'win');
      }
      if (j === T.iFill + p.maxHold - 1) return close(T, j, b.c, 'timeout');
    }
    // Ran out of bars: still open (unrealised R at the last close, never in the statistics).
    T.status = 'open';
    T.r = ((bars[n - 1].c - T.entry) * T.dir) / Math.abs(T.entry - T.stop);
    return n - 1;
  };

  for (let i = 1; i < n; i++) {
    const s = pr.medTr[i];
    if (!(s > 0)) continue;
    const b = bars[i];
    const pb = bars[i - 1];
    const tol = p.tolK * s;
    const brk = p.breakK * s;
    const keep: SpikeLevel[] = [];
    for (const L of levels) {
      const d = dirOf(L);
      // Break: a close beyond the level on the side it should hold.
      if (d !== 0 && (d === 1 ? b.c < L.p - brk : b.c > L.p + brk)) {
        if (L.testI !== undefined) L.tests++;
        L.broken = i;
        broken.push(L);
        if (broken.length > 40) broken.shift();
        continue;
      }
      if (L.testI !== undefined && i - L.testI >= p.holdBars) {
        L.tests++;
        L.held++;
        L.testI = undefined;
      }
      keep.push(L);
      if (d === 0) continue;
      // A fresh return to the level from its own side (the previous bar stayed clear of it).
      const touch = d === 1 ? b.l <= L.p + tol && pb.l > L.p + tol : b.h >= L.p - tol && pb.h < L.p - tol;
      if (!touch) continue;
      const valid = validAt(L, i, p);
      if (L.testI === undefined) L.testI = i;
      if (!valid || spikeAt.has(i) || i <= busyUntil || i - L.lastTrade < p.cooldown) continue;
      if (bias && bias[i] !== d) continue;
      if (!htfOkEntry(i, d, L.p, s)) continue;
      const stop = L.p - d * p.stopK * s;
      const base = { i, iFill: i + 1, dir: d, level: L.p, levelId: L.id, touches: L.touches.length, born: L.born, stop, scale: s };
      if (i + 1 >= n) {
        // Signal on the last closed bar: the fill is the next bar's open (not here yet). Shown, never counted.
        const risk = (b.c - stop) * d;
        const tgt = p.tpMode === 'spike' ? p.tpSpike * median(L.sizes) : p.tpR * risk;
        if (risk > 0 && tgt > 0) {
          const [st2, tg2] = htfExit(i, d, b.c, stop, b.c + d * tgt, s);
          trades.push({ ...base, stop: st2, entry: b.c, target: tg2, status: 'pending' });
        }
        continue;
      }
      const entry = bars[i + 1].o;
      const risk = (entry - stop) * d;
      if (!(risk > 0)) continue;
      const tgtDist = p.tpMode === 'spike' ? p.tpSpike * median(L.sizes) : p.tpR * risk;
      if (!(tgtDist > 0)) continue;
      const [st2, tg2] = htfExit(i, d, entry, stop, entry + d * tgtDist, s);
      if (!((entry - st2) * d > 0 && (tg2 - entry) * d > 0)) continue;
      const T: SpikeTrade = { ...base, stop: st2, entry, target: tg2, status: 'open' };
      busyUntil = simulate(T);
      L.lastTrade = i;
      trades.push(T);
    }
    levels = keep;
    const sp = spikeAt.get(i);
    if (sp) {
      const size = Math.abs(sp.to - sp.from);
      addPoint(sp.from, i, sp.dir, size, true, s);
      if (p.useEnds) addPoint(sp.to, i, sp.dir, size, false, s);
    }
  }

  // Prediction check (outcome only, never used for a signal): a spike in the trade's direction within maxHold bars.
  const byDir = new Map<number, number[]>();
  for (const d of [1, -1]) byDir.set(d, spikes.filter((x) => x.dir === d).map((x) => x.i));
  for (const T of trades) {
    if (T.status === 'pending' || T.status === 'open') continue;
    const idx = byDir.get(T.dir)!;
    const x = idx.find((k) => k >= T.iFill);
    T.spikeHit = x !== undefined && x < T.iFill + p.maxHold;
  }
  const closed = trades.filter((t) => t.status === 'win' || t.status === 'loss' || t.status === 'timeout');
  const wins = closed.filter((t) => (t.r ?? 0) > 0).length;
  const totalR = closed.reduce((a, t) => a + (t.r ?? 0), 0);
  const nLast = n - 1;
  const lvOut = levels.map((L) => ({ ...L, valid: validAt(L, nLast, p), score: scoreOf(L, nLast, p.decay) })).sort((a, b) => lastTouch(b) - lastTouch(a));
  return {
    family,
    scale: pr.medTr,
    spikes,
    levels: lvOut,
    broken,
    trades,
    bias,
    stats: {
      spikes: spikes.length,
      levels: lvOut.filter((l) => l.valid).length,
      trades: closed.length,
      wins,
      winRate: closed.length ? (100 * wins) / closed.length : 0,
      avgR: closed.length ? totalR / closed.length : 0,
      totalR,
      predHit: closed.length ? (100 * closed.filter((t) => t.spikeHit).length) / closed.length : 0,
      baseHit: baseSpikeRate(spikes, n, p.maxHold, familyDirs(family), 0, n),
    },
  };
}

export interface SpikeForecast {
  levelId: number;
  dir: 1 | -1;
  /** The zone to watch: level ± tolerance. */
  p: number;
  lo: number;
  hi: number;
  /** Distance from the last close in scale units (≥ 0 = price still has to travel to it). */
  away: number;
  touches: number;
  /** Median size of the spikes recorded at the level (price) and its spike bars' mean volume (when given). */
  size: number;
  volume?: number;
  /** Past signals at this level: how many and the share followed by a spike within maxHold bars. */
  signals: number;
  hitRate?: number;
  score: number;
}

/**
 * Where the next spike is expected: the valid levels on their own side of the last close (support below for up
 * spikes, resistance above for down spikes), nearest first. From closed bars only. `vol` = per-bar volume, if any.
 */
export function spikeForecast(bars: readonly SpikeBar[], r: SpikeResult, p: SpikeParams, volIn?: readonly number[], max = 3): SpikeForecast[] {
  let vol = volIn;
  const n = bars.length;
  if (!n) return [];
  const last = bars[n - 1].c;
  const s = r.scale[n - 1] > 0 ? r.scale[n - 1] : NaN;
  if (!(s > 0)) return [];
  const tol = p.tolK * s;
  // A volume series that never changes (e.g. Deriv / Weltrade candles: one unit per second) carries no information.
  if (vol) {
    const v0 = vol.find((v) => Number.isFinite(v));
    if (v0 === undefined || vol.every((v) => !Number.isFinite(v) || v === v0)) vol = undefined;
  }
  const out: SpikeForecast[] = [];
  for (const L of r.levels) {
    if (!L.valid) continue;
    const d = dirOf(L);
    if (d === 0) continue;
    const away = d === 1 ? (last - L.p) / s : (L.p - last) / s;
    if (away < -p.breakK) continue;
    const past = r.trades.filter((t) => t.levelId === L.id && t.spikeHit !== undefined);
    const vs = vol ? L.touches.map((i) => vol[i]).filter((v) => Number.isFinite(v) && v > 0) : [];
    out.push({
      levelId: L.id,
      dir: d,
      p: L.p,
      lo: L.p - tol,
      hi: L.p + tol,
      away,
      touches: L.touches.length,
      size: median(L.sizes),
      volume: vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : undefined,
      signals: past.length,
      hitRate: past.length ? (100 * past.filter((t) => t.spikeHit).length) / past.length : undefined,
      score: L.score,
    });
  }
  return out.sort((a, b) => Math.abs(a.away) - Math.abs(b.away)).slice(0, max);
}

/**
 * % of bars k in [a, b) followed by a spike (in one of `dirs`, each its own trial) within bars k + 1 … k + h: what a
 * random entry would "predict" (the bar to beat).
 */
export function baseSpikeRate(spikes: readonly Spike[], n: number, h: number, dirs: ReadonlyArray<1 | -1>, a: number, b: number): number {
  let hit = 0;
  let tot = 0;
  for (const d of dirs) {
    const idx = spikes.filter((s) => s.dir === d).map((s) => s.i);
    let q = 0;
    for (let k = a; k < Math.min(b, n - h); k++) {
      while (q < idx.length && idx[q] <= k) q++;
      tot++;
      if (q < idx.length && idx[q] <= k + h) hit++;
    }
  }
  return tot ? (100 * hit) / tot : 0;
}

// ── Walk-forward tuning ─────────────────────────────────────────────────────────────────────────────────────────

export interface SegStats {
  trades: number;
  winRate: number;
  /** 95 % Wilson interval of the win rate (%). */
  winLo: number;
  winHi: number;
  /** Mean R after costs, its t-statistic, profit factor, total R. */
  avgR: number;
  t: number;
  pf: number;
  totalR: number;
  /** Spike-hit rate of the signals vs a random bar's (%). */
  predHit: number;
  baseHit: number;
}

export interface TuneOpts {
  /** Segment ends as fractions of each series: tune [0, a), validate [a, b), test [b, 1). */
  split?: [number, number];
  /** Round-trip cost per trade, × the scale (median bar range) at the signal; charged in R. */
  costScale?: number;
  minTrades?: number;
  /** Refinement rounds ("loop until accurate") and candidates checked on validate per round. */
  rounds?: number;
  perRound?: number;
  /** Starting grid (each key's values). */
  grid?: Partial<Record<keyof SpikeParams, ReadonlyArray<number | string | boolean>>>;
  /** Top-down HTF multiples tried on the chosen set (kept only if validation improves). */
  topDowns?: number[];
  /** HTF swing entry / exit variants tried (kept only if validation passes and improves). [] = skip. */
  htfVariants?: Array<Partial<SpikeParams>>;
  base?: SpikeParams;
}

export interface TuneResult {
  family: SpikeFamily;
  params: SpikeParams;
  /** 'edge' = test mean R > 0 with t ≥ 1.65 and ≥ minTrades; 'weak' = positive but not significant; 'none'. */
  verdict: 'edge' | 'weak' | 'none';
  /** A candidate passed validation (else params = the best on tune, shown for information). */
  passed: boolean;
  /** The top-down filter improved validation and is part of params. */
  topDownKept: boolean;
  /** The HTF swing entry / exit (Top-down MTF levels) improved validation and is part of params. */
  htfKept: boolean;
  rounds: number;
  tried: number;
  tune: SegStats;
  validate: SegStats;
  test: SegStats;
  note: string;
}

export const DEFAULT_GRID: NonNullable<TuneOpts['grid']> = {
  measure: ['atr', 'z'],
  spikeK: [3, 5, 8],
  tolK: [0.4, 1],
  minTouches: [2, 3],
  stopK: [0.7, 1.5],
  tpR: [1, 2, 4],
  maxHold: [20, 60],
};

function wilson(w: number, n: number): [number, number] {
  if (!n) return [0, 0];
  const z = 1.96;
  const ph = w / n;
  const den = 1 + (z * z) / n;
  const c = ph + (z * z) / (2 * n);
  const m = z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n));
  return [(100 * (c - m)) / den, (100 * (c + m)) / den];
}

/** Net R of a closed trade (cost × scale, in R). */
export const spikeNetR = (t: SpikeTrade, cost: number): number => (t.r ?? 0) - (cost * t.scale) / Math.abs(t.entry - t.stop);

export function segStats(trades: readonly SpikeTrade[], cost: number, baseHit: number): SegStats {
  const rs = trades.map((t) => spikeNetR(t, cost));
  const n = rs.length;
  const wins = rs.filter((r) => r > 0).length;
  const sum = rs.reduce((a, b) => a + b, 0);
  const mean = n ? sum / n : 0;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const gw = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0);
  const gl = -rs.filter((r) => r < 0).reduce((a, b) => a + b, 0);
  const [lo, hi] = wilson(wins, n);
  return {
    trades: n,
    winRate: n ? (100 * wins) / n : 0,
    winLo: lo,
    winHi: hi,
    avgR: mean,
    t: sd > 0 ? (mean / sd) * Math.sqrt(n) : 0,
    pf: gl > 0 ? gw / gl : gw > 0 ? 99 : 0,
    totalR: sum,
    predHit: n ? (100 * trades.filter((t) => t.spikeHit).length) / n : 0,
    baseHit,
  };
}

interface Seg {
  trades: SpikeTrade[];
  base: number[];
}

/** One parameter set over every series, split into the three segments (a trade must fill AND exit inside its segment). */
function evalSplit(series: readonly SpikeBar[][], preps: Map<string, SpikePrep>, p: SpikeParams, fam: SpikeFamily, split: [number, number]): [Seg, Seg, Seg] {
  const segs: [Seg, Seg, Seg] = [
    { trades: [], base: [] },
    { trades: [], base: [] },
    { trades: [], base: [] },
  ];
  series.forEach((bars, si) => {
    const key = `${si}|${p.win}`;
    let pr = preps.get(key);
    if (!pr) preps.set(key, (pr = spikePrep(bars, p.win)));
    const r = runSpikeSniper(bars, p, fam, pr);
    const n = bars.length;
    const cut = [0, Math.floor(n * split[0]), Math.floor(n * split[1]), n];
    for (let k = 0; k < 3; k++) {
      const a = cut[k];
      const b = cut[k + 1];
      for (const t of r.trades) if (t.iFill >= a && t.iExit !== undefined && t.iExit < b && (t.status === 'win' || t.status === 'loss' || t.status === 'timeout')) segs[k].trades.push(t);
      segs[k].base.push(baseSpikeRate(r.spikes, n, p.maxHold, familyDirs(fam), a, b));
    }
  });
  return segs;
}

const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

function expand(base: SpikeParams, grid: NonNullable<TuneOpts['grid']>): SpikeParams[] {
  let out: SpikeParams[] = [{ ...base }];
  for (const [k, vals] of Object.entries(grid)) {
    if (!vals?.length) continue;
    const next: SpikeParams[] = [];
    for (const p of out) for (const v of vals) next.push({ ...p, [k]: v } as SpikeParams);
    out = next;
  }
  return out;
}

const INT_KEYS = new Set(['minTouches', 'maxHold', 'win', 'cooldown', 'holdBars', 'topDown', 'tdLen']);
/** Grid around p: each numeric key × 0.7 and × 1.4 (one at a time), for the next round. */
function neighbours(p: SpikeParams, keys: string[]): SpikeParams[] {
  const out: SpikeParams[] = [];
  for (const k of keys) {
    const v = (p as unknown as Record<string, unknown>)[k];
    if (typeof v !== 'number') continue;
    for (const f of [0.7, 1.4]) {
      let x: number = v * f;
      if (INT_KEYS.has(k)) x = Math.max(k === 'minTouches' ? 2 : 1, Math.round(x));
      else x = Math.round(x * 100) / 100;
      if (x !== v) out.push({ ...p, [k]: x } as SpikeParams);
    }
  }
  return out;
}

/**
 * Walk-forward search for one synthetic family over one or more series of closed bars (oldest first). The test
 * segment is evaluated once, with the single chosen parameter set; tune and validate never see it.
 */
export function walkForwardTune(series: readonly SpikeBar[][], family: SpikeFamily, o: TuneOpts = {}): TuneResult {
  const split = o.split ?? [0.5, 0.7];
  const cost = o.costScale ?? 0.1;
  const minTrades = o.minTrades ?? 30;
  const rounds = o.rounds ?? 3;
  const perRound = o.perRound ?? 12;
  const grid = o.grid ?? DEFAULT_GRID;
  const preps = new Map<string, SpikePrep>();
  const seen = new Map<string, { p: SpikeParams; score: number; segs: [Seg, Seg, Seg] }>();
  const st = (s: Seg) => segStats(s.trades, cost, avg(s.base));
  const minSeg = Math.max(10, Math.round(minTrades / 2));
  // Tune score: mean net R shrunk toward 0 for few trades (n / (n + 30)), so tiny samples do not win.
  const tuneScore = (s: Seg) => {
    const x = st(s);
    return x.trades < minSeg ? -Infinity : x.avgR * (x.trades / (x.trades + 30));
  };
  const passes = (s: Seg) => {
    const x = st(s);
    return x.trades >= minSeg && x.avgR > 0 && x.predHit > x.baseHit;
  };
  const evalP = (p: SpikeParams) => {
    const k = JSON.stringify(p);
    let e = seen.get(k);
    if (!e) {
      const segs = evalSplit(series, preps, p, family, split);
      seen.set(k, (e = { p, score: tuneScore(segs[0]), segs }));
    }
    return e;
  };
  let cands = expand({ ...(o.base ?? SPIKE_DEFAULTS), topDown: 0, htfEntry: 'off', htfExit: 'off' }, grid);
  let chosen: { p: SpikeParams; segs: [Seg, Seg, Seg] } | undefined;
  let round = 0;
  let tried = 0;
  for (; round < rounds && !chosen; ) {
    round++;
    for (const p of cands) evalP(p);
    const ranked = [...seen.values()].filter((x) => Number.isFinite(x.score)).sort((a, b) => b.score - a.score);
    for (const c of ranked.slice(0, perRound)) {
      tried++;
      if (passes(c.segs[1])) {
        chosen = c;
        break;
      }
    }
    if (!chosen) cands = ranked.slice(0, 4).flatMap((c) => neighbours(c.p, ['spikeK', 'tolK', 'stopK', 'tpR', 'maxHold', 'minTouches']));
  }
  // Top-down: only when it improves the validation result of the chosen set (and still passes).
  let topDownKept = false;
  if (chosen) {
    const v0 = st(chosen.segs[1]);
    let bestV = v0.avgR;
    for (const m of o.topDowns ?? [5, 15, 60]) {
      const e = evalP({ ...chosen.p, topDown: m });
      const v = st(e.segs[1]);
      if (passes(e.segs[1]) && v.avgR > bestV && v.trades >= minSeg) {
        bestV = v.avgR;
        chosen = e;
        topDownKept = true;
      }
    }
  }
  // HTF swing entry / exit (the Top-down MTF panel's 1H / 4H / 1D swings): variants of the chosen set (or, when none
  // passed, of the best sets on tune), ranked on tune; the first that passes validation AND beats the plain set's
  // validation is kept. The test part is still untouched.
  let htfKept = false;
  const plain = [...seen.values()].filter((x) => x.p.topDown === 0 && x.p.htfEntry === 'off' && x.p.htfExit === 'off' && Number.isFinite(x.score)).sort((a, b) => b.score - a.score);
  const variants = o.htfVariants ?? [
    { htfEntry: 'discount' },
    { htfEntry: 'confluence' },
    { htfExit: 'target' },
    { htfExit: 'stopTarget' },
    { htfEntry: 'discount', htfExit: 'target' },
    { htfEntry: 'discount', htfExit: 'stopTarget' },
    { htfEntry: 'confluence', htfExit: 'target' },
  ];
  if (variants.length) {
    const seeds = chosen ? [chosen] : plain.slice(0, 4);
    const v0 = chosen ? st(chosen.segs[1]).avgR : -Infinity;
    const vs = seeds.flatMap((c) => variants.map((v) => evalP({ ...c.p, ...v } as SpikeParams))).filter((x) => Number.isFinite(x.score)).sort((a, b) => b.score - a.score);
    for (const e of vs) {
      tried++;
      const v = st(e.segs[1]);
      if (passes(e.segs[1]) && v.avgR > v0) {
        chosen = e;
        htfKept = true;
        break;
      }
    }
  }
  const best = chosen ?? plain[0] ?? [...seen.values()][0];
  const test = st(best.segs[2]);
  const verdict: TuneResult['verdict'] = !chosen || test.avgR <= 0 || test.trades < 5 ? 'none' : test.t >= 1.65 && test.trades >= minTrades ? 'edge' : 'weak';
  const td =
    (topDownKept ? ` Top-down ${best.p.topDown}× kept (it improved validation).` : chosen ? ' Top-down left off (it did not improve validation).' : '') +
    (htfKept ? ` HTF swings kept (entry ${best.p.htfEntry}, exit ${best.p.htfExit}): they improved validation.` : chosen ? ' HTF swing entry / exit left off (no improvement on validation).' : ' HTF swing entry / exit did not pass validation either.');
  const note = !chosen
    ? `No parameter set passed validation in ${round} round(s) (${seen.size} sets tried): no edge.${td} The test row is the best set on the tune part, for information only.`
    : verdict === 'edge'
      ? `Passed validation in round ${round}; the unseen test is positive and significant (t ${test.t.toFixed(2)}).${td}`
      : verdict === 'weak'
        ? `Passed validation in round ${round}; the unseen test is positive but not significant (t ${test.t.toFixed(2)}, ${test.trades} trades): no proven edge.${td}`
        : `Passed validation in round ${round}, but the unseen test lost (${test.avgR.toFixed(3)} R a trade): no edge.${td}`;
  return { family, params: best.p, verdict, passed: !!chosen, topDownKept, htfKept, rounds: round, tried, tune: st(best.segs[0]), validate: st(best.segs[1]), test, note };
}

// ── Tuned settings per synthetic group (scripts/spikeSniperStudy.ts writes spikeSniperStudy.json) ───────────────────


export interface SpikeStudyRow {
  label: string;
  symbols: string[];
  bars: number;
  params: SpikeParams;
  verdict: TuneResult['verdict'];
  passed: boolean;
  topDownKept: boolean;
  /** Absent in studies written before the HTF swing options. */
  htfKept?: boolean;
  tune: SegStats;
  validate: SegStats;
  test: SegStats;
  note: string;
}
export interface SpikeStudy {
  generated: string | null;
  tf: number;
  costScale?: number;
  groups: Record<string, SpikeStudyRow>;
}
export const SPIKE_STUDY = study as unknown as SpikeStudy;

/** Saved indicator settings (localStorage 'trademax.spikeSniper.v1'). */
export interface SpikeUiSaved {
  p?: Partial<SpikeParams>;
  /** Use the walk-forward tuned settings of the symbol's group when the study has them (default on). */
  tested?: boolean;
}

/** The parameters for a group: its tuned ones (when `tested` and the study has the group), else the saved ones. */
export function spikeParamsFor(groupKey: string | undefined, saved: SpikeUiSaved = {}): SpikeParams {
  const row = groupKey ? SPIKE_STUDY.groups?.[groupKey] : undefined;
  if (saved.tested !== false && row?.params) return { ...SPIKE_DEFAULTS, ...row.params };
  return { ...SPIKE_DEFAULTS, ...(saved.p ?? {}) };
}
