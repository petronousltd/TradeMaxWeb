/**
 * EBP Suite (Pack 28, @train.and.trade3 "How to get funded" + the user's strategy notes): the Engulfing Bar Play with
 * PO3, the H4 candle model, the daily-bias (draw on liquidity) method and the intraday prop-challenge model, for NQ / ES
 * (Vest NQ / ES perps by default: real Vest candles, used to test and tune it).
 *
 *  M1 EBP (shared): on a CLOSED candle of the model's timeframe vs the prior one —
 *     bullish: low < low[1] (sweeps the prior low) and close > open[1] (closes above the prior OPEN);
 *     bearish: high > high[1] and close < open[1]. Options (off): prior candle opposite colour, min body %, min range × ATR.
 *     Fib from the target side: bearish 0 = low, 1 = high; bullish 0 = high, 1 = low; levels 0 · 0.25 · 0.5 · 0.75 · 1.
 *  M2 PO3: after a bullish EBP a long is allowed only once price has traded below the next candle's open (bearish: above).
 *  M3 H4 (NY 4H candles 18 · 22 · 02 · 06 · 10 · 14): the EBP closes, the trade is taken in the next 4H candle if it is a
 *     selected window (pre-NY = 02:00, AM = 06:00, PM = 10:00 [INFERRED mapping]; 9-to-5 mode = AM only). Entry 0.5 (or
 *     0.25 / scale 0.25 + 0.5), stop a few points past 0.75 (or the candle's extreme), fixed 2R, PO3 on. Pin variant:
 *     takes out the prior low, closes inside the prior range, needs an unfilled FVG on the opposite side.
 *  M4 Daily bias: daily EBP → draw on liquidity (DOL) = its low (bearish) / high (bullish). Price should retrace to 0.5
 *     (0.75 less ideal; a close beyond 1 = invalid), then on 4H / 1H: FVG + market-structure shift + retest of the FVG.
 *     Entry at the FVG's near edge, stop beyond the retrace extreme, target the DOL.
 *  M5 Intraday prop (M30 / H1): the EBP must form at a key level (an unfilled FVG its sweep wick trades into, else a
 *     liquidity pool: swing / prior-day / equal highs-lows). Limit at the EBP's 0.5 for the NEXT candle only (no fill =
 *     no trade). Stop a few points beyond the swept (prior) candle's extreme — the notes, and the video's live short (stop ≈ Fib 0.8) — or the EBP's own (option). Target: prop maths — R = profit
 *     target % ÷ risk % (full 6 % DD: 5 % → 0.83R ≈ 0.9R, 10 % → 1.67R ≈ 1.7R), funded 3R (half at 2.8R, needs 4H /
 *     daily bias), or a fixed R.
 * Fills: inside a candle the path is O → L → H → C (up candle) or O → H → L → C (down candle); stop and target in the
 * same leg = the one reached first on that path. Higher-timeframe candles are used only once closed; nothing repaints.
 * Honesty: risking the full drawdown means one loss fails the challenge, so the pass rate equals the one-trade win
 * rate. The video's "87% win rate" is unverified — this engine reports what the bars give.
 */

export interface EbpBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type EbpSide = 'both' | 'bull' | 'bear';
export type EbpModelId = 'M3' | 'M4' | 'M5';

export interface EbpParams {
  /** Models traded (each also runs alone). */
  m3: boolean;
  m4: boolean;
  m5: boolean;
  side: EbpSide;
  priorOpposite: boolean;
  /** Min body, % of the range (0 = off). */
  minBodyPct: number;
  /** Min range × ATR(14) of the model timeframe (0 = off). */
  minRangeAtr: number;
  /** Stop buffer in price points ("a few points"; NQ / ES default 2). */
  slBufferPts: number;
  /** Bars a filled trade may stay open, in model candles. */
  maxHold: number;
  pivotLen: number;
  /** Equal highs / lows tolerance, × ATR(14). */
  eqTolAtr: number;
  /** Model candles back to look for liquidity / FVGs. */
  liqLookback: number;

  // M5 — intraday prop
  m5Tf: number;
  /** Location filter: fvg or liquidity (default) · FVG only · liquidity only · off. */
  m5Loc: 'any' | 'fvg' | 'liq' | 'off';
  m5NeedBias: boolean;
  m5Po3: boolean;
  /** Stop reference: the EBP's own extreme (as on the video's chart) or the prior (swept) candle's. */
  m5SlRef: 'ebp' | 'prior';
  targetMode: 'prop' | 'funded' | 'fixed';
  /** Prop R rounded up to 0.1 (0.83 → 0.9, 1.67 → 1.7, as in the video). */
  propRound: boolean;
  fixedR: number;
  fundedR: number;
  /** Funded: half off here (0 = no partial). */
  fundedPartialR: number;

  // Prop account
  accountSize: number;
  profitTargetPct: number;
  maxDDPct: number;
  ddType: 'static' | 'trailing';
  riskMode: 'full' | 'frac' | 'fixed';
  tradesToPass: number;
  fixedRiskPct: number;
  /** Point value per 1 unit / contract (0 = auto: NQ 20, MNQ 2, ES 50, MES 5, perps / CFDs 1). */
  pointValue: number;
  /** Costs: futures $2.25 / side + 1 tick; perps `perpFeeBps` per side. */
  costs: boolean;
  perpFeeBps: number;

  // M3 — H4
  m3PreNy: boolean;
  m3Am: boolean;
  m3Pm: boolean;
  nineToFive: boolean;
  m3Entry: 'q50' | 'q25' | 'scale';
  m3Sl: 'q75' | 'ext';
  m3Po3: boolean;
  m3Pin: boolean;
  /** The pin's FVG on 4H or one timeframe lower (1H). */
  m3PinFvgTf: 'same' | 'lower';
  m3TargetR: number;

  // M4 — daily bias
  m4EntryTf: number;
  /** Days after the daily EBP to find the entry. */
  m4MaxDays: number;
  m4MinRR: number;
  /** Daily candles: the venue's (Vest: UTC days, 500 of them) or New York 18:00 sessions built from the bars. */
  dailySource: 'venue' | 'ny';
}

const M = 60_000;
const H = 60 * M;
const D = 24 * H;

export const EBP_DEFAULTS: EbpParams = {
  m3: true,
  m4: true,
  m5: true,
  side: 'both',
  priorOpposite: false,
  minBodyPct: 0,
  minRangeAtr: 0,
  slBufferPts: 2,
  maxHold: 12,
  pivotLen: 3,
  eqTolAtr: 0.1,
  liqLookback: 60,
  m5Tf: 30 * M,
  m5Loc: 'any',
  m5NeedBias: false,
  m5Po3: false,
  m5SlRef: 'prior',
  targetMode: 'prop',
  propRound: true,
  fixedR: 2,
  fundedR: 3,
  fundedPartialR: 2.8,
  accountSize: 10_000,
  profitTargetPct: 10,
  maxDDPct: 6,
  ddType: 'static',
  riskMode: 'full',
  tradesToPass: 3,
  fixedRiskPct: 1,
  pointValue: 0,
  costs: true,
  perpFeeBps: 0,
  m3PreNy: false,
  m3Am: true,
  m3Pm: false,
  nineToFive: false,
  m3Entry: 'q50',
  m3Sl: 'q75',
  m3Po3: true,
  m3Pin: true,
  m3PinFvgTf: 'same',
  m3TargetR: 2,
  m4EntryTf: 4 * H,
  m4MaxDays: 5,
  m4MinRR: 1,
  dailySource: 'venue',
};

export type EbpStatus = 'pending' | 'open' | 'win' | 'loss' | 'timeout' | 'nofill' | 'missed' | 'skipped' | 'invalid';

export interface EbpSetup {
  model: EbpModelId;
  kind: 'ebp' | 'pin';
  dir: 1 | -1;
  tf: number;
  /** Open time of the EBP / pin candle. */
  t: number;
  hi: number;
  lo: number;
  /** Fib 0 · 0.25 · 0.5 · 0.75 · 1 from the target side. */
  levels: [number, number, number, number, number];
  /** The prior candle's swept extreme. */
  swept: number;
  location?: 'fvg' | 'liquidity' | 'none';
  /** The FVG / liquidity level (price) and its label. */
  locPrice?: number;
  locLabel?: string;
  window?: 'pre-NY' | 'AM' | 'PM';
  nextOpen?: number;
  /** PO3: when price traded beyond the next candle's open. */
  tPo3?: number;
  /** M4: the draw on liquidity and the FVG / MSS of the entry. */
  dol?: number;
  fvg?: { top: number; bottom: number; t: number };
  mss?: { t: number; price: number };
  entry: number;
  stop: number;
  target: number;
  rr: number;
  partial?: number;
  /** Limit valid until (ms). */
  deadline: number;
  status: EbpStatus;
  why?: string;
  tFill?: number;
  tExit?: number;
  exit?: number;
  /** Net R (after costs) of a closed trade. */
  r?: number;
  costR?: number;
  qty: number;
  riskCash: number;
}

export interface EbpModelStats {
  setups: number;
  filled: number;
  trades: number;
  wins: number;
  winRate: number;
  avgR: number;
  totalR: number;
}

export interface EbpChallenge {
  attempts: number;
  passed: number;
  failed: number;
  /** The live attempt: balance and state. */
  balance: number;
  state: 'IN CHALLENGE' | 'PASSED' | 'FAILED';
  tradesInAttempt: number;
}

export interface EbpResult {
  setups: EbpSetup[];
  byModel: Record<EbpModelId, EbpModelStats>;
  all: EbpModelStats;
  challenge: EbpChallenge;
  riskPct: number;
  propR: number;
  pointValue: number;
  /** Daily / 4H bias at the last bar (+1 / −1 / 0) and the daily DOL. */
  dailyBias: number;
  dailyDol?: number;
  h4Bias: number;
  /** Model candles built (for the "what data" line). */
  counts: Record<string, number>;
}

/* ───────────────────────── time ───────────────────────── */

const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
const offCache = new Map<number, number>();
/** New York's offset from UTC (ms, negative), cached per hour (DST-correct). */
export function nyOffsetMs(t: number): number {
  const k = Math.floor(t / H);
  const c = offCache.get(k);
  if (c !== undefined) return c;
  const p: Record<string, number> = {};
  for (const x of nyFmt.formatToParts(new Date(k * H))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute);
  const off = asUtc - k * H;
  if (offCache.size > 50_000) offCache.clear();
  offCache.set(k, off);
  return off;
}
/** New York hour (0–23) of a time. */
export const nyHour = (t: number): number => Math.floor((((t + nyOffsetMs(t)) % D) + D) % D / H);

/**
 * Bucket start (UTC ms) of a time for a model timeframe: ≤ 1h UTC-aligned; 4H New York candles (02 · 06 · 10 · 14 ·
 * 18 · 22); 1D New York 18:00 sessions; other multiples of an hour from New York midnight.
 */
export function bucketStart(t: number, tf: number): number {
  if (tf <= H) return Math.floor(t / tf) * tf;
  const off = nyOffsetMs(t);
  const local = t + off;
  const anchor = tf === 4 * H ? 2 * H : tf >= D ? 18 * H : 0;
  return Math.floor((local - anchor) / tf) * tf + anchor - off;
}

/** Bars → closed candles of `tf` (the last bucket only when the bars reach its end). */
export function aggregate(bars: readonly EbpBar[], barMs: number, tf: number): EbpBar[] {
  const out: EbpBar[] = [];
  if (!bars.length) return out;
  if (tf === barMs) return bars.slice();
  let cur: EbpBar | undefined;
  let curEnd = 0;
  let lastEnd = 0;
  for (const b of bars) {
    const s = bucketStart(b.t, tf);
    if (!cur || s !== cur.t) {
      if (cur) out.push(cur);
      cur = { t: s, o: b.o, h: b.h, l: b.l, c: b.c };
      curEnd = s + tf;
    } else {
      if (b.h > cur.h) cur.h = b.h;
      if (b.l < cur.l) cur.l = b.l;
      cur.c = b.c;
    }
    lastEnd = b.t + barMs;
  }
  if (cur && lastEnd >= curEnd) out.push(cur);
  return out;
}

/* ───────────────────────── helpers ───────────────────────── */

export const ebpLevel = (dir: 1 | -1, hi: number, lo: number, f: number): number => (dir === -1 ? lo + f * (hi - lo) : hi - f * (hi - lo));
const levelsOf = (dir: 1 | -1, hi: number, lo: number) => [0, 0.25, 0.5, 0.75, 1].map((f) => ebpLevel(dir, hi, lo, f)) as EbpSetup['levels'];

function atr14(b: readonly EbpBar[]): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let a = NaN;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    a = Number.isFinite(a) ? (a * 13 + tr) / 14 : tr;
    out[i] = a;
  }
  return out;
}

/** M1: −1 bearish EBP, 1 bullish, 0 none (on candle i vs i−1). */
export function ebpDir(b: readonly EbpBar[], i: number, p: Pick<EbpParams, 'priorOpposite' | 'minBodyPct' | 'minRangeAtr'> = EBP_DEFAULTS, atr?: readonly number[]): 1 | -1 | 0 {
  if (i < 1) return 0;
  const x = b[i];
  const q = b[i - 1];
  const range = x.h - x.l;
  if (!(range > 0)) return 0;
  if (p.minBodyPct > 0 && (Math.abs(x.c - x.o) / range) * 100 < p.minBodyPct) return 0;
  if (p.minRangeAtr > 0 && atr && Number.isFinite(atr[i]) && range < p.minRangeAtr * atr[i]) return 0;
  if (x.h > q.h && x.c < q.o && (!p.priorOpposite || q.c > q.o)) return -1;
  if (x.l < q.l && x.c > q.o && (!p.priorOpposite || q.c < q.o)) return 1;
  return 0;
}

/** M3 pin bar: takes out the prior low (high), closes back inside the prior range. 1 bullish, −1 bearish, 0 none. */
export function pinDir(b: readonly EbpBar[], i: number): 1 | -1 | 0 {
  if (i < 1) return 0;
  const x = b[i];
  const q = b[i - 1];
  const inside = x.c <= q.h && x.c >= q.l;
  if (!inside) return 0;
  if (x.l < q.l && x.h <= q.h) return 1;
  if (x.h > q.h && x.l >= q.l) return -1;
  return 0;
}

interface Fvg {
  dir: 1 | -1;
  top: number;
  bottom: number;
  /** Index of the third candle (the gap is known at its close). */
  k: number;
  t: number;
}
/** Fair value gaps: bullish when low[k] > high[k−2], bearish when high[k] < low[k−2]. */
function fvgs(b: readonly EbpBar[]): Fvg[] {
  const out: Fvg[] = [];
  for (let k = 2; k < b.length; k++) {
    if (b[k].l > b[k - 2].h) out.push({ dir: 1, bottom: b[k - 2].h, top: b[k].l, k, t: b[k - 1].t });
    else if (b[k].h < b[k - 2].l) out.push({ dir: -1, top: b[k - 2].l, bottom: b[k].h, k, t: b[k - 1].t });
  }
  return out;
}
/** Is this FVG still unfilled (not traded fully through) on candles k+1 … i−1? */
function unfilled(b: readonly EbpBar[], f: Fvg, i: number): boolean {
  for (let j = f.k + 1; j < i; j++) if (f.dir === 1 ? b[j].l <= f.bottom : b[j].h >= f.top) return false;
  return true;
}

interface Pivot {
  i: number;
  p: number;
  /** Confirmed at the close of this candle. */
  conf: number;
}
function pivots(b: readonly EbpBar[], len: number): { hi: Pivot[]; lo: Pivot[] } {
  const hi: Pivot[] = [];
  const lo: Pivot[] = [];
  for (let j = len; j + len < b.length; j++) {
    let isH = true;
    let isL = true;
    for (let k = 1; k <= len && (isH || isL); k++) {
      if (!(b[j].h > b[j - k].h && b[j].h >= b[j + k].h)) isH = false;
      if (!(b[j].l < b[j - k].l && b[j].l <= b[j + k].l)) isL = false;
    }
    if (isH) hi.push({ i: j, p: b[j].h, conf: j + len });
    if (isL) lo.push({ i: j, p: b[j].l, conf: j + len });
  }
  return { hi, lo };
}

/** Point value per contract / unit from the symbol: CME NQ 20 · MNQ 2 · ES 50 · MES 5; perps, CFDs, spot 1. */
export function ebpPointValue(symbol: string): number {
  const s = symbol.toUpperCase();
  if (/PERP|USD|-|\//.test(s)) return 1;
  if (/^MNQ/.test(s)) return 2;
  if (/^MES/.test(s)) return 5;
  if (/^NQ/.test(s)) return 20;
  if (/^ES/.test(s)) return 50;
  return 1;
}

/** Risk per trade (% of the account) and the prop target in R. */
export function propMaths(p: Pick<EbpParams, 'riskMode' | 'maxDDPct' | 'tradesToPass' | 'fixedRiskPct' | 'profitTargetPct' | 'propRound'>): { riskPct: number; propR: number } {
  const riskPct = p.riskMode === 'full' ? p.maxDDPct : p.riskMode === 'frac' ? p.maxDDPct / Math.max(1, p.tradesToPass) : p.fixedRiskPct;
  const raw = riskPct > 0 ? p.profitTargetPct / riskPct : 0;
  const propR = p.propRound ? Math.ceil(raw * 10 - 1e-9) / 10 : raw;
  return { riskPct, propR };
}

/* ───────────────────────── fills ───────────────────────── */

interface SimOut {
  status: EbpStatus;
  tFill?: number;
  tExit?: number;
  exit?: number;
  r?: number;
  tArm?: number;
}
/**
 * Walks `ser` from index `from`: the limit fills while bar.t < deadline (after PO3 when `arm` is given: price must first
 * trade beyond it against the trade), then stop / target / partial along each candle's path. Timeout at `maxEnd`.
 * `cancelAtTarget`: the target reached before the fill = missed.
 */
function simulate(
  ser: readonly EbpBar[],
  from: number,
  dir: 1 | -1,
  entry: number,
  stop: number,
  target: number,
  deadline: number,
  maxEnd: number,
  o: { arm?: number; partial?: number; cancelAtTarget?: boolean } = {},
): SimOut {
  const risk = Math.abs(entry - stop);
  let armed = o.arm === undefined;
  let tArm: number | undefined;
  let filled = false;
  let tFill: number | undefined;
  let partDone = false;
  const rOf = (px: number) => {
    const rr = ((px - entry) * dir) / risk;
    return partDone && o.partial !== undefined ? 0.5 * (((o.partial - entry) * dir) / risk) + 0.5 * rr : rr;
  };
  for (let i = from; i < ser.length; i++) {
    const b = ser[i];
    if (!filled && b.t >= deadline) return { status: 'nofill', tArm };
    if (filled && b.t >= maxEnd) {
      const px = ser[i - 1].c;
      return { status: 'timeout', tFill, tExit: ser[i - 1].t, exit: px, r: rOf(px), tArm };
    }
    const path = b.c >= b.o ? [b.o, b.l, b.h, b.c] : [b.o, b.h, b.l, b.c];
    for (let s = 0; s < 3; s++) {
      const a = path[s];
      const z = path[s + 1];
      const lo = Math.min(a, z);
      const hi = Math.max(a, z);
      // Levels crossed on this leg, in the order the price meets them.
      const ev: Array<[number, string]> = [];
      const add = (px: number | undefined, k: string) => {
        if (px !== undefined && px >= lo && px <= hi) ev.push([px, k]);
      };
      if (!armed) add(dir === 1 ? o.arm! - 1e-12 : o.arm! + 1e-12, 'arm');
      if (!filled) {
        add(entry, 'fill');
        if (o.cancelAtTarget) add(target, 'tgt0');
      } else {
        add(stop, 'stop');
        add(target, 'tgt');
        if (!partDone) add(o.partial, 'part');
      }
      ev.sort((x, y) => (z >= a ? x[0] - y[0] : y[0] - x[0]));
      // A level the leg opens beyond (gap) counts at the leg's start.
      for (const [, k] of ev) {
        if (k === 'arm' && !armed) {
          armed = true;
          tArm = b.t;
        } else if (k === 'tgt0' && !filled) return { status: 'missed', tArm };
        else if (k === 'fill' && !filled && armed) {
          filled = true;
          tFill = b.t;
          // The stop / target on the rest of this leg.
          if (dir === 1 ? z <= stop : z >= stop) return { status: 'loss', tFill, tExit: b.t, exit: stop, r: rOf(stop), tArm };
          if (dir === 1 ? z >= target : z <= target) return { status: 'win', tFill, tExit: b.t, exit: target, r: rOf(target), tArm };
          if (o.partial !== undefined && (dir === 1 ? z >= o.partial : z <= o.partial)) partDone = true;
        } else if (filled && k === 'stop') return { status: rOf(stop) > 0 ? 'win' : 'loss', tFill, tExit: b.t, exit: stop, r: rOf(stop), tArm };
        else if (filled && k === 'tgt') return { status: 'win', tFill, tExit: b.t, exit: target, r: rOf(target), tArm };
        else if (filled && k === 'part') partDone = true;
      }
      // Arming and the fill in the same leg after the arm level (the fill level lies before the arm level on it).
      if (!filled && armed && (dir === 1 ? Math.min(a, z) <= entry && z <= entry : Math.max(a, z) >= entry && z >= entry) && b.t < deadline) {
        filled = true;
        tFill = b.t;
      }
    }
  }
  return filled ? { status: 'open', tFill, tArm } : { status: 'pending', tArm };
}

/* ───────────────────────── engine ───────────────────────── */

export interface EbpInput {
  /** The chart's closed bars (ascending) and their timeframe. */
  bars: readonly EbpBar[];
  barMs: number;
  /** Real venue history by timeframe (closed candles): 1h for the 4H / 1H models, 1D for the daily model, … */
  ext?: Record<number, readonly EbpBar[]>;
  symbol?: string;
}

/** The finest bars that build `tf`: venue history before the chart's first bar, then the chart's bars. */
function seriesFor(inp: EbpInput, tf: number): { ser: EbpBar[]; ms: number } {
  const chartOk = inp.barMs > 0 && inp.barMs <= tf && tf % inp.barMs === 0;
  const t0 = chartOk && inp.bars.length ? inp.bars[0].t : Infinity;
  let best: { ms: number; bars: readonly EbpBar[] } | undefined;
  for (const [k, v] of Object.entries(inp.ext ?? {})) {
    const ms = Number(k);
    if (!(ms > 0 && ms <= tf && tf % ms === 0 && v.length)) continue;
    // The venue's own 4H / 1D candles are UTC-aligned: never used to build New York 4H candles / sessions.
    if ((ms === 4 * H || ms === D) && ms > H) continue;
    if (!best || ms < best.ms) best = { ms, bars: v };
  }
  if (!chartOk) return best ? { ser: best.bars.slice(), ms: best.ms } : { ser: [], ms: tf };
  const pre = best ? best.bars.filter((b) => b.t + best!.ms <= t0) : [];
  // Mixed resolutions: the series' "bar size" is the chart's (used only to close the last bucket).
  return { ser: [...pre, ...inp.bars], ms: inp.barMs };
}

/** First series index at or after time t. */
function idxAt(ser: readonly EbpBar[], t: number): number {
  let lo = 0;
  let hi = ser.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (ser[m].t < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

interface BiasSpan {
  dir: 1 | -1;
  from: number;
  to: number;
  dol: number;
}
/** EBP bias spans of a candle series: from the EBP's close until its DOL trades or a candle closes beyond its extreme. */
function biasSpans(b: readonly EbpBar[], tf: number, p: EbpParams): BiasSpan[] {
  const out: BiasSpan[] = [];
  const atr = atr14(b);
  for (let i = 1; i < b.length; i++) {
    const dir = ebpDir(b, i, p, atr);
    if (!dir) continue;
    const dol = dir === 1 ? b[i].h : b[i].l;
    const ext = dir === 1 ? b[i].l : b[i].h;
    let to = Infinity;
    for (let j = i + 1; j < b.length; j++) {
      if (dir === 1 ? b[j].h >= dol || b[j].c < ext : b[j].l <= dol || b[j].c > ext) {
        to = b[j].t + tf;
        break;
      }
    }
    out.push({ dir, from: b[i].t + tf, to, dol });
  }
  return out;
}
const biasAt = (spans: readonly BiasSpan[], t: number): BiasSpan | undefined => {
  for (let k = spans.length - 1; k >= 0; k--) if (spans[k].from <= t && t < spans[k].to) return spans[k];
  return undefined;
};

export function runEbpSuite(inp: EbpInput, pIn: Partial<EbpParams> = {}): EbpResult {
  const p: EbpParams = { ...EBP_DEFAULTS, ...pIn };
  const { riskPct, propR } = propMaths(p);
  const pv = p.pointValue > 0 ? p.pointValue : ebpPointValue(inp.symbol ?? '');
  const riskCash = (p.accountSize * riskPct) / 100;
  const buf = Math.max(0, p.slBufferPts);
  const sideOk = (d: number) => p.side === 'both' || (p.side === 'bull' ? d === 1 : d === -1);
  const setups: EbpSetup[] = [];
  const counts: Record<string, number> = {};

  // Daily and 4H candles (bias, M4, M3).
  const daily = (() => {
    const v = inp.ext?.[D];
    if (p.dailySource === 'venue' && v && v.length >= 3) return v.slice();
    const s = seriesFor(inp, D);
    return aggregate(s.ser, s.ms, D);
  })();
  const s4 = seriesFor(inp, 4 * H);
  const h4 = aggregate(s4.ser, s4.ms, 4 * H);
  counts.D = daily.length;
  counts['4H'] = h4.length;
  const dSpans = biasSpans(daily, D, p);
  const hSpans = biasSpans(h4, 4 * H, p);
  const biasOk = (dir: number, t: number) => biasAt(dSpans, t)?.dir === dir || biasAt(hSpans, t)?.dir === dir;

  const costR = (entry: number, stop: number): number => {
    if (!p.costs) return 0;
    const dist = Math.abs(entry - stop);
    if (!(dist > 0)) return 0;
    if (pv > 1) {
      const tick = 0.25;
      return (2 * 2.25) / (dist * pv) + (2 * tick) / dist; // per contract: commission both sides + 1 tick each side
    }
    return (2 * p.perpFeeBps * entry) / 10_000 / dist;
  };
  const push = (s: Omit<EbpSetup, 'qty' | 'riskCash'>, sim?: SimOut) => {
    const dist = Math.abs(s.entry - s.stop);
    const full: EbpSetup = { ...s, qty: dist > 0 ? riskCash / (dist * pv) : 0, riskCash };
    if (sim) {
      full.status = sim.status;
      full.tFill = sim.tFill;
      full.tExit = sim.tExit;
      full.exit = sim.exit;
      if (sim.tArm !== undefined) full.tPo3 = sim.tArm;
      if (sim.r !== undefined) {
        const c = costR(s.entry, s.stop);
        full.costR = c;
        full.r = sim.r - c;
      }
    }
    setups.push(full);
  };

  /* ── M5 intraday prop ── */
  if (p.m5) {
    const tf = p.m5Tf;
    const { ser, ms } = seriesFor(inp, tf);
    const b = aggregate(ser, ms, tf);
    counts[`M5 ${tf / M}m`] = b.length;
    const atr = atr14(b);
    const gaps = fvgs(b);
    const pv3 = pivots(b, p.pivotLen);
    // Prior New York day high / low per candle.
    const dayKey = (t: number) => Math.floor((t + nyOffsetMs(t) - 18 * H) / D);
    const dayHL = new Map<number, { h: number; l: number }>();
    for (const x of b) {
      const k = dayKey(x.t);
      const v = dayHL.get(k);
      if (!v) dayHL.set(k, { h: x.h, l: x.l });
      else {
        v.h = Math.max(v.h, x.h);
        v.l = Math.min(v.l, x.l);
      }
    }
    // Sessions (New York time): Asia 18:00–02:00, London 02:00–07:00.
    const sessions: Array<{ name: 'Asia' | 'London'; h: number; l: number; end: number; id: number }> = [];
    for (const x of b) {
      const hr = nyHour(x.t);
      const name = hr >= 18 || hr < 2 ? 'Asia' : hr < 7 ? 'London' : undefined;
      if (!name) continue;
      const id = dayKey(x.t);
      const last = sessions[sessions.length - 1];
      if (last && last.name === name && last.id === id) {
        last.h = Math.max(last.h, x.h);
        last.l = Math.min(last.l, x.l);
        last.end = x.t + tf;
      } else sessions.push({ name, h: x.h, l: x.l, end: x.t + tf, id });
    }
    for (let i = 1; i < b.length; i++) {
      const dir = ebpDir(b, i, p, atr);
      if (!dir || !sideOk(dir)) continue;
      const x = b[i];
      const q = b[i - 1];
      const levels = levelsOf(dir, x.h, x.l);
      const swept = dir === 1 ? q.l : q.h;
      // Location: an unfilled opposite FVG the sweep wick trades into, else a liquidity pool it swept.
      let location: EbpSetup['location'] = 'none';
      let locPrice: number | undefined;
      let locLabel: string | undefined;
      const lb = i - p.liqLookback;
      for (let g = gaps.length - 1; g >= 0 && location === 'none'; g--) {
        const f = gaps[g];
        if (f.k >= i - 1 || f.k < lb) continue;
        if (f.dir !== dir) continue;
        const into = dir === 1 ? x.l <= f.top && x.l >= f.bottom - (f.top - f.bottom) : x.h >= f.bottom && x.h <= f.top + (f.top - f.bottom);
        if (into && unfilled(b, f, i)) {
          location = 'fvg';
          locPrice = dir === 1 ? f.top : f.bottom;
          locLabel = 'FVG';
        }
      }
      if (location === 'none') {
        const tol = p.eqTolAtr * (Number.isFinite(atr[i]) ? atr[i] : x.h - x.l);
        const cands: Array<[number, string]> = [];
        const piv = dir === 1 ? pv3.lo : pv3.hi;
        const recent = piv.filter((v) => v.conf < i && v.i >= lb);
        for (const v of recent) {
          // Not already taken before the EBP.
          let taken = false;
          for (let j = v.conf + 1; j < i && !taken; j++) if (dir === 1 ? b[j].l < v.p : b[j].h > v.p) taken = true;
          if (taken) continue;
          const eq = recent.some((w) => w !== v && Math.abs(w.p - v.p) <= tol);
          cands.push([v.p, eq ? (dir === 1 ? 'EQL' : 'EQH') : dir === 1 ? 'Swing low' : 'Swing high']);
        }
        const pd = dayHL.get(dayKey(x.t) - 1);
        if (pd) cands.push([dir === 1 ? pd.l : pd.h, dir === 1 ? 'PDL' : 'PDH']);
        // The last completed Asia / London session high / low within a day [INFERRED session times, New York].
        for (const name of ['Asia', 'London'] as const) {
          for (let k = sessions.length - 1; k >= 0; k--) {
            const z = sessions[k];
            if (z.end > x.t || z.name !== name) continue;
            if (z.end >= x.t - D) cands.push([dir === 1 ? z.l : z.h, `${name} ${dir === 1 ? 'low' : 'high'}`]);
            break;
          }
        }
        for (const [lv, lab] of cands) {
          const sweptIt = dir === 1 ? x.l < lv && x.c > lv : x.h > lv && x.c < lv;
          if (sweptIt) {
            location = 'liquidity';
            locPrice = lv;
            locLabel = lab;
            break;
          }
        }
      }
      const nxt = b[i + 1];
      const tNext = x.t + tf;
      const base = { model: 'M5' as const, kind: 'ebp' as const, dir, tf, t: x.t, hi: x.h, lo: x.l, levels, swept, location, locPrice, locLabel, nextOpen: nxt?.o };
      const entry = levels[2];
      const ref = p.m5SlRef === 'ebp' ? (dir === 1 ? x.l : x.h) : swept;
      const stop = ref - dir * buf;
      const risk = Math.abs(entry - stop);
      const funded = p.targetMode === 'funded';
      const R = p.targetMode === 'prop' ? propR : funded ? p.fundedR : p.fixedR;
      const target = entry + dir * R * risk;
      const partial = funded && p.fundedPartialR > 0 && p.fundedPartialR < R ? entry + dir * p.fundedPartialR * risk : undefined;
      const s0: Omit<EbpSetup, 'qty' | 'riskCash'> = { ...base, entry, stop, target, rr: R, partial, deadline: tNext + tf, status: 'skipped' };
      const locOk = p.m5Loc === 'off' || (p.m5Loc === 'any' ? location !== 'none' : p.m5Loc === 'fvg' ? location === 'fvg' : location === 'liquidity');
      if (!locOk) {
        push({ ...s0, why: 'not at a key level' });
        continue;
      }
      if ((p.m5NeedBias || funded) && !biasOk(dir, tNext)) {
        push({ ...s0, why: funded ? 'no 4H / daily bias (funded)' : 'no daily bias' });
        continue;
      }
      if (!(risk > 0)) continue;
      const from = idxAt(ser, tNext);
      const sim = simulate(ser, from, dir, entry, stop, target, tNext + tf, tNext + p.maxHold * tf, { arm: p.m5Po3 ? (nxt?.o ?? ser[from]?.o) : undefined, partial });
      push(s0, sim);
    }
  }

  /* ── M3 H4 candle model ── */
  if (p.m3) {
    const tf = 4 * H;
    const b = h4;
    const ser = s4.ser;
    const atr = atr14(b);
    const lowerSer = seriesFor(inp, H);
    const lower = p.m3PinFvgTf === 'lower' ? aggregate(lowerSer.ser, lowerSer.ms, H) : b;
    const gaps = fvgs(lower);
    const windows: Array<[number, 'pre-NY' | 'AM' | 'PM', boolean]> = [
      [2, 'pre-NY', p.m3PreNy && !p.nineToFive],
      [6, 'AM', p.m3Am || p.nineToFive],
      [10, 'PM', p.m3Pm && !p.nineToFive],
    ];
    for (let i = 1; i < b.length; i++) {
      const x = b[i];
      const tNext = x.t + tf;
      const w = windows.find(([hr]) => nyHour(tNext) === hr);
      if (!w || !w[2]) continue;
      let kind: 'ebp' | 'pin' = 'ebp';
      let dir = ebpDir(b, i, p, atr);
      let fvgOk = true;
      if (!dir && p.m3Pin) {
        dir = pinDir(b, i);
        kind = 'pin';
        if (dir) {
          const q = b[i - 1];
          const lo = q.l;
          const hiZ = Math.max(q.h, x.c + 0.5 * (x.h - x.l));
          const loZ = Math.min(q.l, x.c - 0.5 * (x.h - x.l));
          fvgOk = gaps.some((f) => f.dir === dir && lower[f.k].t + (lower === b ? tf : H) <= tNext && (dir === 1 ? f.top >= lo && f.bottom <= hiZ : f.bottom <= q.h && f.top >= loZ) && unfilled(lower, f, idxAtBars(lower, tNext)));
        }
      }
      if (!dir || !sideOk(dir)) continue;
      const levels = levelsOf(dir, x.h, x.l);
      const legs = p.m3Entry === 'q50' ? [levels[2]] : p.m3Entry === 'q25' ? [levels[1]] : [levels[1], levels[2]];
      const entry = legs.reduce((a, c) => a + c, 0) / legs.length;
      const stop = (p.m3Sl === 'q75' ? levels[3] : dir === 1 ? x.l : x.h) - dir * buf;
      const risk = Math.abs(entry - stop);
      if (!(risk > 0) || legs.some((e) => (e - stop) * dir <= 0)) continue;
      const target = entry + dir * p.m3TargetR * risk;
      const nxt = b[i + 1];
      const base: Omit<EbpSetup, 'qty' | 'riskCash'> = {
        model: 'M3', kind, dir, tf, t: x.t, hi: x.h, lo: x.l, levels, swept: dir === 1 ? b[i - 1].l : b[i - 1].h, window: w[1], nextOpen: nxt?.o,
        entry, stop, target, rr: p.m3TargetR, deadline: tNext + tf, status: 'skipped',
      };
      if (kind === 'pin' && !fvgOk) {
        push({ ...base, why: 'pin bar without an opposite FVG' });
        continue;
      }
      const from = idxAt(ser, tNext);
      const arm = p.m3Po3 ? (nxt?.o ?? ser[from]?.o) : undefined;
      if (legs.length === 1) push(base, simulate(ser, from, dir, entry, stop, target, tNext + tf, tNext + p.maxHold * tf, { arm }));
      else {
        // Scale-in: two half-size limits; R of the whole position (only the 0.25 leg filled = half the risk).
        const sims = legs.map((e) => simulate(ser, from, dir, e, stop, target, tNext + tf, tNext + p.maxHold * tf, { arm }));
        const filled = sims.filter((s) => s.tFill !== undefined);
        const closed = sims.every((s) => s.status !== 'open' && s.status !== 'pending');
        if (!filled.length) push(base, sims[0]);
        else {
          const r = closed ? sims.reduce((a, s, k) => a + (s.r !== undefined ? 0.5 * s.r * (Math.abs(legs[k] - stop) / risk) : 0), 0) : undefined;
          const lastExit = Math.max(...filled.map((s) => s.tExit ?? 0));
          push(base, { status: !closed ? 'open' : (r ?? 0) > 0 ? 'win' : 'loss', tFill: Math.min(...filled.map((s) => s.tFill!)), tExit: closed ? lastExit : undefined, exit: filled[filled.length - 1].exit, r, tArm: sims[0].tArm });
        }
      }
    }
  }

  /* ── M4 daily bias → DOL ── */
  if (p.m4) {
    const etf = p.m4EntryTf;
    const base0 = seriesFor(inp, etf);
    let ser = base0.ser;
    let eb = aggregate(ser, base0.ms, etf);
    // Older entry candles: the venue's own ones of the entry timeframe (Vest 4H: 500 ≈ 80 days, UTC-aligned — fine for
    // an FVG / MSS / retest; M3's window times use only New York 4H candles).
    const own = inp.ext?.[etf];
    if (own?.length) {
      const t0 = eb.length ? eb[0].t : Infinity;
      const pre = own.filter((b) => b.t + etf <= t0);
      eb = [...pre, ...eb];
      ser = [...pre, ...ser.filter((b) => b.t >= t0)];
    }
    counts[`M4 entry ${etf / H}H`] = eb.length;
    const ebFrom = eb.length ? eb[0].t : Infinity;
    const datr = atr14(daily);
    const pv4 = pivots(eb, p.pivotLen);
    for (let i = 1; i < daily.length; i++) {
      const dir = ebpDir(daily, i, p, datr);
      if (!dir || !sideOk(dir)) continue;
      const x = daily[i];
      const levels = levelsOf(dir, x.h, x.l);
      const dol = levels[0];
      const L50 = levels[2];
      const ext = levels[4];
      const tStart = x.t + D;
      const tEnd = tStart + p.m4MaxDays * D;
      // No entry-timeframe candles for this day: not testable (not counted).
      if (tStart < ebFrom) continue;
      const base = { model: 'M4' as const, kind: 'ebp' as const, dir, tf: D, t: x.t, hi: x.h, lo: x.l, levels, swept: dir === 1 ? daily[i - 1].l : daily[i - 1].h, dol };
      let j = idxAtBars(eb, tStart);
      if (j >= eb.length) {
        push({ ...base, entry: L50, stop: ext - dir * buf, target: dol, rr: 0, deadline: tEnd, status: 'pending', why: 'waiting for the retrace' });
        continue;
      }
      let touch = -1;
      let extreme = NaN;
      let fvg: Fvg | undefined;
      let mss: { t: number; price: number; k: number } | undefined;
      let done: Omit<EbpSetup, 'qty' | 'riskCash'> | undefined;
      let sim: SimOut | undefined;
      for (; j < eb.length && eb[j].t < tEnd; j++) {
        const c = eb[j];
        if (touch < 0) {
          if (dir === -1 ? c.l <= dol : c.h >= dol) {
            done = { ...base, entry: L50, stop: ext, target: dol, rr: 0, deadline: tEnd, status: 'missed', why: 'DOL traded before a retrace' };
            break;
          }
          if (dir === -1 ? c.h >= L50 : c.l <= L50) {
            touch = j;
            extreme = dir === -1 ? c.h : c.l;
          }
        } else extreme = dir === -1 ? Math.max(extreme, c.h) : Math.min(extreme, c.l);
        if (dir === -1 ? c.c > ext : c.c < ext) {
          done = { ...base, entry: L50, stop: ext, target: dol, rr: 0, deadline: tEnd, status: 'invalid', why: 'closed beyond 100%' };
          break;
        }
        if (touch < 0) continue;
        // FVG in the trade's direction formed after the touch.
        if (j >= 2 && j - 1 >= touch) {
          if (dir === -1 && eb[j].h < eb[j - 2].l) fvg = { dir: -1, top: eb[j - 2].l, bottom: eb[j].h, k: j, t: eb[j - 1].t };
          if (dir === 1 && eb[j].l > eb[j - 2].h) fvg = { dir: 1, bottom: eb[j - 2].h, top: eb[j].l, k: j, t: eb[j - 1].t };
        }
        // MSS: a close through the last confirmed swing low (shorts) / high (longs).
        if (!mss) {
          const piv = dir === -1 ? pv4.lo : pv4.hi;
          let last: Pivot | undefined;
          for (const v of piv) if (v.conf < j) last = v;
          if (last && (dir === -1 ? c.c < last.p : c.c > last.p)) mss = { t: c.t, price: last.p, k: j };
        }
        if (fvg && mss) {
          const entry = dir === -1 ? fvg.bottom : fvg.top;
          const stop = extreme - dir * buf;
          const risk = Math.abs(entry - stop);
          const rr = risk > 0 ? ((dol - entry) * dir) / risk : 0;
          const tArm = eb[j].t + etf;
          const s0 = { ...base, fvg: { top: fvg.top, bottom: fvg.bottom, t: fvg.t }, mss: { t: mss.t, price: mss.price }, entry, stop, target: dol, rr, deadline: tEnd, status: 'skipped' as EbpStatus };
          if (!(risk > 0) || rr < p.m4MinRR) {
            done = { ...s0, why: `reward : risk ${rr.toFixed(2)} below ${p.m4MinRR}` };
            break;
          }
          // The video: ~50 % is the ideal retrace, 75 % less ideal.
          done = (dir === -1 ? extreme > levels[3] : extreme < levels[3]) ? { ...s0, why: 'retrace past 0.75 — less ideal' } : s0;
          sim = simulate(ser, idxAt(ser, tArm), dir, entry, stop, dol, tEnd, tArm + p.maxHold * etf * 2, { cancelAtTarget: true });
          break;
        }
      }
      if (!done) {
        const live = j >= eb.length;
        done = { ...base, entry: L50, stop: ext, target: dol, rr: 0, deadline: tEnd, status: live ? 'pending' : 'nofill', why: touch < 0 ? 'no retrace to 0.5' : 'no FVG + MSS' };
      }
      push(done, sim);
    }
  }

  setups.sort((a, b) => a.t - b.t || a.model.localeCompare(b.model));

  // Stats.
  const stat = (list: EbpSetup[]): EbpModelStats => {
    const closed = list.filter((s) => s.r !== undefined && (s.status === 'win' || s.status === 'loss' || s.status === 'timeout'));
    const wins = closed.filter((s) => (s.r ?? 0) > 0).length;
    const tot = closed.reduce((a, s) => a + (s.r ?? 0), 0);
    return {
      setups: list.length,
      filled: list.filter((s) => s.tFill !== undefined).length,
      trades: closed.length,
      wins,
      winRate: closed.length ? (wins / closed.length) * 100 : 0,
      avgR: closed.length ? tot / closed.length : 0,
      totalR: tot,
    };
  };
  const byModel = { M3: stat(setups.filter((s) => s.model === 'M3')), M4: stat(setups.filter((s) => s.model === 'M4')), M5: stat(setups.filter((s) => s.model === 'M5')) };

  // Challenge replay: closed trades in exit order, a new attempt after each pass / fail.
  const closed = ebpClosed(setups);
  const challenge = replayChallenge(closed.map((s) => s.r!), riskPct, p);

  const now = inp.bars.length ? inp.bars[inp.bars.length - 1].t + inp.barMs : Date.now();
  const db = biasAt(dSpans, now);
  return {
    setups,
    byModel,
    all: stat(setups),
    challenge,
    riskPct,
    propR,
    pointValue: pv,
    dailyBias: db?.dir ?? 0,
    dailyDol: db?.dol,
    h4Bias: biasAt(hSpans, now)?.dir ?? 0,
    counts,
  };
}

function idxAtBars(b: readonly EbpBar[], t: number): number {
  return idxAt(b, t);
}

/** Closed trades (win / loss / timeout with an R), in exit order. */
export const ebpClosed = (setups: readonly EbpSetup[]): EbpSetup[] =>
  setups.filter((s) => s.r !== undefined && (s.status === 'win' || s.status === 'loss' || s.status === 'timeout')).sort((a, b) => (a.tExit ?? 0) - (b.tExit ?? 0));

/** Replays R-multiples through a challenge (static or trailing drawdown from the account size). */
export function replayChallenge(rs: readonly number[], riskPct: number, p: Pick<EbpParams, 'accountSize' | 'profitTargetPct' | 'maxDDPct' | 'ddType'>): EbpChallenge {
  const start = p.accountSize;
  const goal = start * (1 + p.profitTargetPct / 100);
  const dd = (start * p.maxDDPct) / 100;
  const out: EbpChallenge = { attempts: 1, passed: 0, failed: 0, balance: start, state: 'IN CHALLENGE', tradesInAttempt: 0 };
  let peak = start;
  for (const r of rs) {
    if (out.state !== 'IN CHALLENGE') {
      out.attempts++;
      out.balance = start;
      out.state = 'IN CHALLENGE';
      out.tradesInAttempt = 0;
      peak = start;
    }
    out.balance += (r * riskPct * start) / 100;
    out.tradesInAttempt++;
    peak = Math.max(peak, out.balance);
    const floor = p.ddType === 'trailing' ? Math.min(start, peak - dd) : start - dd;
    if (out.balance >= goal - 1e-9) {
      out.state = 'PASSED';
      out.passed++;
    } else if (out.balance <= floor + 1e-9) {
      out.state = 'FAILED';
      out.failed++;
    }
  }
  return out;
}

export interface McCell {
  risk: string;
  riskPct: number;
  targetPct: number;
  trades: number;
  passRate: number;
  avgTrades: number;
  /** Expected attempts per funded account (1 / pass rate). */
  attempts: number;
}

/** Monte Carlo pass rate: trades drawn at random (with replacement) from `rs` until the challenge passes or fails. */
export function ebpMonteCarlo(rs: readonly number[], riskPct: number, p: Pick<EbpParams, 'accountSize' | 'profitTargetPct' | 'maxDDPct' | 'ddType'>, paths = 2000, seed = 7): { passRate: number; avgTrades: number } {
  if (!rs.length || !(riskPct > 0)) return { passRate: 0, avgTrades: 0 };
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
  let pass = 0;
  let n = 0;
  for (let k = 0; k < paths; k++) {
    let bal = 0;
    let peak = 0;
    for (let t = 1; t <= 500; t++) {
      bal += rs[Math.floor(rnd() * rs.length)] * riskPct;
      peak = Math.max(peak, bal);
      const floor = p.ddType === 'trailing' ? Math.min(0, peak - p.maxDDPct) : -p.maxDDPct;
      if (bal >= p.profitTargetPct - 1e-9) {
        pass++;
        n += t;
        break;
      }
      if (bal <= floor + 1e-9) {
        n += t;
        break;
      }
      if (t === 500) n += t;
    }
  }
  return { passRate: (pass / paths) * 100, avgTrades: n / paths };
}

/**
 * The Monte-Carlo grid: Full DD vs ⅓ DD vs 1 % risk × 5 % vs 10 % targets. The engine is re-run for each cell (the
 * prop target R depends on both), then its trades are resampled.
 */
export function ebpMcGrid(inp: EbpInput, pIn: Partial<EbpParams>, paths = 1500): McCell[] {
  const out: McCell[] = [];
  const risks: Array<[string, Partial<EbpParams>]> = [
    ['Full DD', { riskMode: 'full' }],
    ['⅓ DD', { riskMode: 'frac', tradesToPass: 3 }],
    ['1 %', { riskMode: 'fixed', fixedRiskPct: 1 }],
  ];
  for (const targetPct of [5, 10]) {
    for (const [label, r] of risks) {
      const p = { ...EBP_DEFAULTS, ...pIn, ...r, profitTargetPct: targetPct };
      const res = runEbpSuite(inp, p);
      const rs = ebpClosed(res.setups).map((s) => s.r!);
      const mc = ebpMonteCarlo(rs, res.riskPct, p, paths);
      out.push({ risk: label, riskPct: res.riskPct, targetPct, trades: rs.length, passRate: mc.passRate, avgTrades: mc.avgTrades, attempts: mc.passRate > 0 ? 100 / mc.passRate : Infinity });
    }
  }
  return out;
}

export type EbpEvent = 'EBP_BULL' | 'EBP_BEAR' | 'PIN_BULL' | 'PIN_BEAR' | 'PO3_ARMED' | 'ENTRY_SET' | 'FILLED' | 'NO_FILL_CANCEL' | 'TP' | 'SL' | 'DOL_HIT';

/** Alert payload (JSON) for one setup and event. */
export function ebpAlertJson(s: EbpSetup, event: EbpEvent | 'CHALLENGE_PASSED' | 'CHALLENGE_FAILED', ticker: string): string {
  return JSON.stringify({
    event,
    model: s.model,
    tf: s.tf / M,
    high: s.hi,
    low: s.lo,
    q25: s.levels[1],
    q50: s.levels[2],
    q75: s.levels[3],
    entry: s.entry,
    sl: s.stop,
    tp: s.target,
    r: Math.round(s.rr * 100) / 100,
    qty: Math.round(s.qty * 1000) / 1000,
    risk_cash: Math.round(s.riskCash * 100) / 100,
    location: s.location === 'fvg' ? 'fvg' : s.location === 'liquidity' ? 'liquidity' : 'none',
    ticker,
  });
}
