/**
 * BOE scalping model — Bias (4H) · Orderflow (15m) · Entry (1m). Pure and DOM-free; drawn by src/ui/boeMount.ts,
 * scanned by ./boeScan.ts, backtested by the Report ('boe'). Described for a sell; a buy is mirrored.
 *
 * B — Bias (bias timeframe, default 4H, closed candles):
 *  - 4H IRL (internal range liquidity) = a 4H fair value gap: bearish when a candle's high is below the low two candles
 *    back (zone: that high → that low), ≥ irlMinAtr × ATR 14 (4H). It is valid until a 4H close beyond its far edge or
 *    irlMaxAge candles.
 *  - Bearish bias: price trades into an unfilled bearish 4H IRL (this candle or the one before) and the 4H candle makes a
 *    "candle sweep" — trades above the previous candle's high and closes back below it (biasSweep; off = a close back
 *    below the zone) — without closing above the zone. Known when that 4H candle closes.
 *  - Targets: the previous 4H low (T1), then the external range liquidity (ERL) = the last confirmed 4H swing low below
 *    (biasPivot candles each side; none → the lowest low of the last 30 candles).
 *  - The bias ends when price takes the ERL (bias reached → neutral: the 15m zones it gave stop counting), when a 4H
 *    candle closes above the IRL (invalid), when the opposite bias forms (replaced) or after biasMaxH hours (expired).
 *  - ERL → IRL (erlToIrl): once the ERL is taken, the retrace toward the nearest opposite (bearish) 4H IRL above is a
 *    buy leg of its own until price taps that IRL (then the IRL → ERL sell idea can start again).
 * O — Orderflow (orderflow timeframe, default 15m, closed candles), while a bias is active:
 *  - 15m swings (ofPivot each side). A liquidity sweep (a 15m high above the last confirmed swing high, at or after the
 *    4H sweep candle) followed by a 15m close below the last confirmed swing low is the bearish structure shift
 *    (ofSweep off = no sweep needed). The shift's displacement leaves the 15m IRL(s): its bearish 15m FVGs (≥ ofMinAtr ×
 *    ATR 14, 15m), else the last up-close candle at the sweep (order block).
 *  - While the order flow stays bearish, each new bearish 15m FVG is another IRL (the continuation zones). A close above
 *    the last confirmed swing high ends the bearish order flow; a 15m close above a zone's top disrespects it (✗).
 *    At most ofMaxZones are kept.
 * E — Entry (the chart's candles, default 1m), after price retraces into a 15m IRL (a bar's high reaching its bottom):
 *  - 'bpr': a bullish 1m FVG forms after the tap, then a bearish 1m FVG that overlaps it — the overlap is the balanced
 *    price range (BPR);
 *  - 'mss': a 1m sweep of the last confirmed 1m swing high (ltfPivot), then a 1m close below the last confirmed swing
 *    low (market structure shift) whose displacement leaves a bearish 1m FVG.
 *  - Entry: a sell limit at the BPR / FVG near edge (entryAt 'mid' = its middle); at market when price is already past it.
 *    Stop: the swing high since the tap + slBufPips pips (slMode 'zone': the 15m IRL's top + buffer). Target: rr × risk
 *    (tpMode 'rr', default 1:2), the previous 4H low ('t1') or the ERL ('erl'; both need ≥ minRR).
 *  - One trade per 15m IRL and one trade at a time. A pending limit is cancelled when the target trades first, after
 *    entryBars, when the IRL is disrespected or the bias ends. A bar touching the stop and the target counts the stop;
 *    the target counts from the bar after the fill. No confirmation within entryWindow bars of the tap: no entry.
 * Options from the lesson pack (PROMPT_BOE_Scalping_Model.md), defaults following the lesson's own words:
 *  - biasMode 'irl' (the reaction above) | 'bos' (the bias-TF market structure: the last break of structure) | 'both';
 *    irlMid: the tap must reach the IRL's midline; biasMaxH expiry.
 *  - Entry: mssSweep (a 1m sweep before the shift), chochAfterTap (the 1m swing the CHoCH closes through formed inside
 *    the retracement), fvgInZone (the 1m FVG / BPR overlaps the 15m IRL); entryAt 'edge' | 'mid' | 'market'.
 *  - Stop: slMode 'swing' (the lesson: beyond the swing high + 1–2 pips) | 'zone' (beyond the 15m IRL) | 'irl' (beyond
 *    the 4H IRL). Target: tpMode 'rr' (1:2) | 'swing' (the 15m swing low at signal time) | 't1' | 'erl' | 'irl' (the next
 *    opposite 4H IRL); minRR (2) for level targets; partialPct % off at partialR R.
 *  - Sessions: London ldnStart–ldnEnd / New York nyStart–nyEnd (UK time, BST aware) or all hours; direction; spreadPips
 *    (round-trip spread + commission in pips, taken off each trade's R).
 * Non-repainting: a higher-timeframe candle is used only from the first chart bar after it closes; pivots are known
 * only once their right side has closed; entries fill from the next bar. Signals only.
 */
import { tfBucketStart } from '../core/timeframes';
import { autoPip } from './sniperDemand';

export interface BoeBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type BoeEntryModel = 'both' | 'bpr' | 'mss';
/** rr = fixed R · t1 = previous bias-TF low · erl = the ERL · swing = the orderflow swing low at signal time (sell-side
 *  liquidity) · irl = the next opposite bias-TF IRL. */
export type BoeTpMode = 'rr' | 't1' | 'erl' | 'swing' | 'irl';
export type BoeSession = 'all' | 'ldnny' | 'ldn' | 'ny';
/** irl = the IRL reaction (default) · bos = the bias-TF market structure (last BOS direction) · both = both must agree. */
export type BoeBiasMode = 'irl' | 'bos' | 'both';
export interface BoeParams {
  biasMode: BoeBiasMode;
  irlMinAtr: number;
  irlMaxAge: number;
  /** The tap must reach the IRL's midline (consequent encroachment), not only its near edge. */
  irlMid: boolean;
  /** ERL → IRL leg: the order flow is the push away from the swept ERL — its 15m FVGs count without a new shift. */
  erlIrlFvg: boolean;
  /** When the retrace leg taps its 4H IRL, a new IRL → ERL idea starts at once (the lesson: "start looking for bearish
   *  order flow again"); entries still need the 15m sweep + shift. */
  irlTapBias: boolean;
  biasSweep: boolean;
  biasPivot: number;
  biasMaxH: number;
  erlToIrl: boolean;
  ofPivot: number;
  ofSweep: boolean;
  ofMinAtr: number;
  ofMaxZones: number;
  entryModel: BoeEntryModel;
  /** MSS model: a 1m sweep of a swing before the shift (the lesson's "swept liquidity, shifted structure"). */
  mssSweep: boolean;
  /** The 1m swing the CHoCH / MSS closes through must have formed inside the retracement (after the tap). */
  chochAfterTap: boolean;
  /** The 1m FVG / BPR must sit within (overlap) the orderflow IRL. */
  fvgInZone: boolean;
  ltfPivot: number;
  entryWindow: number;
  entryBars: number;
  /** Limit at the zone's near edge, its middle, or at market on the confirmation close. */
  entryAt: 'edge' | 'mid' | 'market';
  /** Stop beyond the 1m swing (the lesson), the orderflow IRL, or the bias-TF IRL. */
  slMode: 'swing' | 'zone' | 'irl';
  slBufPips: number;
  /** Pip size (0 = from the price). */
  pip: number;
  tpMode: BoeTpMode;
  rr: number;
  minRR: number;
  /** Take partialPct % off at partialR R (0 = off); the rest runs to the target with the same stop. */
  partialR: number;
  partialPct: number;
  maxHold: number;
  session: BoeSession;
  /** Session hours, UK time. */
  ldnStart: number;
  ldnEnd: number;
  nyStart: number;
  nyEnd: number;
  dirs: 'both' | 'long' | 'short';
  /** Round-trip spread / commission in pips, taken off each trade's R (0 = gross). */
  spreadPips: number;
}

export const BOE_DEFAULTS: BoeParams = {
  biasMode: 'irl',
  irlMinAtr: 0.3,
  irlMaxAge: 30,
  irlMid: false,
  erlIrlFvg: true,
  irlTapBias: true,
  biasSweep: true,
  biasPivot: 2,
  biasMaxH: 0,
  erlToIrl: true,
  ofPivot: 3,
  ofSweep: true,
  ofMinAtr: 0.15,
  ofMaxZones: 3,
  entryModel: 'both',
  mssSweep: true,
  chochAfterTap: true,
  fvgInZone: false,
  ltfPivot: 2,
  entryWindow: 120,
  entryBars: 90,
  entryAt: 'edge',
  slMode: 'swing',
  slBufPips: 1.5,
  pip: 0,
  tpMode: 'rr',
  rr: 2,
  minRR: 2,
  partialR: 0,
  partialPct: 50,
  maxHold: 1440,
  session: 'all',
  ldnStart: 7,
  ldnEnd: 10,
  nyStart: 12,
  nyEnd: 16,
  dirs: 'both',
  spreadPips: 0,
};

export interface BoeZone {
  dir: 1 | -1;
  top: number;
  bot: number;
  /** Candle start of the gap's middle candle (or the order block). */
  t: number;
  /** When it became known (its third candle's close). */
  tKnown: number;
  kind: 'fvg' | 'ob';
  /** A close beyond its far edge (disrespected / filled). */
  failT?: number;
  /** Chart bar index price first traded back into it (15m IRLs). */
  tapI?: number;
  /** The 15m IRL got its trade, found no confirmation, or stopped counting (bias ended). */
  done?: 'traded' | 'no-entry' | 'bias-ended';
}

export type BoeTradeStatus = 'pending' | 'open' | 'closed' | 'expired' | 'missed' | 'cancelled' | 'skipped';
export interface BoeTrade {
  status: BoeTradeStatus;
  skip?: string;
  entry: number;
  sl: number;
  tp: number;
  rr: number;
  model: 'bpr' | 'mss';
  from: 'limit' | 'market';
  /** The 1m entry zone (BPR or FVG) and the swing the stop sits beyond. */
  zone: { top: number; bot: number; i: number };
  swing: { i: number; price: number };
  /** 'mss': the 1m sweep and the broken swing level. */
  sweep?: { i: number; price: number };
  mss?: { i: number; level: number };
  /** The 15m IRL it came from. */
  of: BoeZone;
  iTap: number;
  iArm: number;
  /** When it was armed / closed (bar open times). */
  tArm: number;
  tExit?: number;
  iFill?: number;
  iExit?: number;
  how?: 'tp' | 'sl' | 'timeout';
  /** Net R (after the partial and the spread). */
  r?: number;
  /** Risk in pips (entry → stop). */
  pips: number;
  /** The partial taken at partialR (bar index), and the spread / commission charged in R. */
  partialI?: number;
  costR?: number;
}

export type BoeBiasState = 'active' | 'reached' | 'invalid' | 'expired' | 'replaced';
export interface BoeBias {
  dir: 1 | -1;
  /** 'irl-erl': the 4H IRL reaction toward the ERL; 'erl-irl': after the ERL, the retrace toward the opposite 4H IRL. */
  kind: 'irl-erl' | 'erl-irl';
  /** What started it: the 4H candle sweep in an IRL, a 4H break of structure, the tap of the retrace leg's IRL, or the
   *  ERL sweep (the retrace leg). */
  from: 'sweep' | 'bos' | 'tap' | 'erl';
  /** The 4H IRL it reacted from ('irl-erl') or targets ('erl-irl'). */
  irl: BoeZone;
  /** The 4H sweep candle (start) and its extreme; 'erl-irl': the ERL sweep. */
  tSweep: number;
  sweepPrice: number;
  /** Chart bar index from which the bias counts (the first bar after the 4H close). */
  iStart: number;
  tStart: number;
  /** Previous 4H low (high) and the external range liquidity / the target IRL edge. */
  t1: number;
  target: number;
  t1T?: number;
  reachedT?: number;
  state: BoeBiasState;
  note?: string;
  tEnd?: number;
  /** Orderflow: the 15m sweep and structure shift that started it, and every 15m IRL it gave. */
  ofSweep?: { t: number; price: number };
  shift?: { t: number; level: number };
  zones: BoeZone[];
  trades: BoeTrade[];
}

export interface BoeResult {
  biasTf: number;
  ofTf: number;
  /** 4H IRL zones (all, for drawing). */
  irls: BoeZone[];
  biases: BoeBias[];
  /** The latest bias (the checklist's). */
  current?: BoeBias;
  trades: BoeTrade[];
  pip: number;
  stats: { biases: number; shifts: number; zones: number; taps: number; trades: number; wins: number; losses: number; winRate: number; totalR: number; avgR: number };
}

interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Chart bar index at whose close the candle is complete (−1 = before the chart). */
  k: number;
}

/** Chart bar length (ms): the median positive gap over the last 200 bars, so a weekend / session gap before the last bar
 *  does not change it (the last gap alone would make a forming higher-TF candle look complete). */
export function boeBarMs(bars: readonly { t: number }[]): number {
  const g: number[] = [];
  for (let i = Math.max(1, bars.length - 200); i < bars.length; i++) if (bars[i].t > bars[i - 1].t) g.push(bars[i].t - bars[i - 1].t);
  g.sort((x, y) => x - y);
  return g.length ? g[g.length >> 1] : 0;
}

/**
 * Closed candles of `tf`: the given history (`ext`, e.g. the venue's own 4H candles, reaching further back) for the times
 * before the chart's first complete bucket, then the chart's own complete buckets. Each is processed at the close of the
 * last chart bar ending at or before the candle's close (k), so nothing sees an unfinished candle.
 */
export function boeCandles(bars: readonly BoeBar[], tf: number, ext?: readonly BoeBar[]): Candle[] {
  const n = bars.length;
  if (!n) return [];
  const barMs = boeBarMs(bars) || tf;
  const own: Array<Candle & { i0: number }> = [];
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const t = tfBucketStart(b.t, tf);
    const g = own[own.length - 1];
    if (g && g.t === t) {
      g.h = Math.max(g.h, b.h);
      g.l = Math.min(g.l, b.l);
      g.c = b.c;
      g.k = i;
    } else own.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, k: i, i0: i });
  }
  // Complete buckets only: the first must start with the bucket (else it is partial), the last must have ended.
  let list = own.slice(own.length && bars[own[0].i0].t === own[0].t ? 0 : 1);
  const last = list[list.length - 1];
  if (last && bars[last.k].t + barMs < last.t + tf) list = list.slice(0, -1);
  const mine: Candle[] = list.map(({ t, o, h, l, c, k }) => ({ t, o, h, l, c, k }));
  const from = mine.length ? mine[0].t : Infinity;
  const end = bars[n - 1].t + barMs;
  // The last chart bar whose end ≤ close (−1 = before the chart).
  const lastIdxBefore = (close: number) => {
    let lo = 0;
    let hi = n - 1;
    let ans = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (bars[m].t + barMs <= close) {
        ans = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    return ans;
  };
  const pre: Candle[] = (ext ?? [])
    .filter((x) => x.t < from && x.t + tf <= end && Number.isFinite(x.c))
    .sort((a, b) => a.t - b.t)
    .map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, k: lastIdxBefore(x.t + tf) }));
  const seen = new Set<number>();
  return [...pre, ...mine].filter((x) => (seen.has(x.t) ? false : (seen.add(x.t), true)));
}

function atrSeries(c: readonly { h: number; l: number; c: number }[], n = 14): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < c.length; i++) {
    const tr = i ? Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)) : c[i].h - c[i].l;
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}

const pivHi = (b: readonly { h: number }[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].h >= b[i].h : b[j].h > b[i].h)) return false;
  return true;
};
const pivLo = (b: readonly { l: number }[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].l <= b[i].l : b[j].l < b[i].l)) return false;
  return true;
};

/** UK local hour (London time, with British Summer Time: last Sunday of March → last Sunday of October, 01:00 UTC). */
function ukHour(t: number): number {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const lastSun = (m: number) => {
    const x = new Date(Date.UTC(y, m + 1, 0, 1));
    x.setUTCDate(x.getUTCDate() - x.getUTCDay());
    return x.getTime();
  };
  const bst = t >= lastSun(2) && t < lastSun(9);
  return (d.getUTCHours() + (bst ? 1 : 0) + d.getUTCMinutes() / 60) % 24;
}
/** Inside the chosen session(s): London ldnStart–ldnEnd and / or New York nyStart–nyEnd, UK time ('all' = always). */
export const inBoeSession = (t: number, p: Pick<BoeParams, 'session' | 'ldnStart' | 'ldnEnd' | 'nyStart' | 'nyEnd'>): boolean => {
  if (p.session === 'all') return true;
  const h = ukHour(t);
  const ldn = h >= p.ldnStart && h < p.ldnEnd;
  const ny = h >= p.nyStart && h < p.nyEnd;
  return p.session === 'ldn' ? ldn : p.session === 'ny' ? ny : ldn || ny;
};

export interface BoeRunOpts {
  biasTf?: number;
  ofTf?: number;
  /** Real higher-timeframe history (reaches further back than the chart). */
  extBias?: readonly BoeBar[];
  extOf?: readonly BoeBar[];
}

export function runBoe(bars: readonly BoeBar[], params: Partial<BoeParams> = {}, o: BoeRunOpts = {}): BoeResult {
  const p: BoeParams = { ...BOE_DEFAULTS, ...params };
  const biasTf = o.biasTf ?? 4 * 3_600_000;
  const ofTf = o.ofTf ?? 15 * 60_000;
  const n = bars.length;
  const H = boeCandles(bars, biasTf, o.extBias);
  const M = boeCandles(bars, ofTf, o.extOf);
  const AH = atrSeries(H);
  const AM = atrSeries(M);
  const pip = p.pip > 0 ? p.pip : autoPip(bars[n - 1]?.c ?? 1);
  const buf = p.slBufPips * pip;
  const barMs = boeBarMs(bars) || 60_000;
  const allow = (d: 1 | -1) => p.dirs === 'both' || (p.dirs === 'long' ? d === 1 : d === -1);
  const biasName = biasTf >= 86_400_000 ? `${Math.round(biasTf / 86_400_000)}D` : `${Math.round(biasTf / 3_600_000)}H`;

  // Candles grouped by the chart bar at whose close they complete (−1: before the first bar).
  const hAt = new Map<number, number[]>();
  H.forEach((c, j) => hAt.set(c.k, [...(hAt.get(c.k) ?? []), j]));
  const mAt = new Map<number, number[]>();
  M.forEach((c, q) => mAt.set(c.k, [...(mAt.get(c.k) ?? []), q]));

  const irls: BoeZone[] = [];
  const biases: BoeBias[] = [];
  const trades: BoeTrade[] = [];
  let cur: BoeBias | undefined;
  const hHighs: Array<{ j: number; price: number }> = [];
  const hLows: Array<{ j: number; price: number }> = [];
  const hBroken = new Set<{ j: number; price: number }>();
  let hBos: 0 | 1 | -1 = 0;
  /** The last bias-TF candle closed so far. */
  let lastH = -1;
  /** Confirmed orderflow-TF swing highs / lows (targets 'swing'). */
  const mHighs: number[] = [];
  const mLows: number[] = [];
  const irlAge = new Map<BoeZone, number>();
  let mSH: { q: number; price: number; broken: boolean } | undefined;
  let mSL: { q: number; price: number; broken: boolean } | undefined;
  let mSweepHi: { q: number; t: number; price: number } | undefined;
  let mSweepLo: { q: number; t: number; price: number } | undefined;
  let ofState: 0 | 1 | -1 = 0;
  let lSH: { i: number; price: number } | undefined;
  let lSL: { i: number; price: number } | undefined;
  /** The tapped 15m IRL whose 1m confirmation is being watched. */
  interface Watch {
    z: BoeZone;
    b: BoeBias;
    i0: number;
    ext: number;
    extI: number;
    opp: Array<{ top: number; bot: number; i: number }>;
    sweep?: { i: number; price: number };
  }
  let watch: Watch | undefined;
  let pendingBias: BoeBias | undefined;

  const live = () => trades.some((t) => t.status === 'pending' || t.status === 'open');
  /** Close a trade: net R = the partial's share at partialR + the rest at rFinal, minus the spread in R. */
  const closeT = (T: BoeTrade, i: number, how: 'tp' | 'sl' | 'timeout', rFinal: number) => {
    T.status = 'closed';
    T.iExit = i;
    T.tExit = bars[i].t;
    T.how = how;
    const share = T.partialI !== undefined ? Math.min(1, Math.max(0, p.partialPct / 100)) : 0;
    const risk = Math.abs(T.entry - T.sl);
    T.costR = p.spreadPips > 0 && risk > 0 ? (p.spreadPips * pip) / risk : 0;
    T.r = share * p.partialR + (1 - share) * rFinal - T.costR;
  };
  const endBias = (B: BoeBias, st: BoeBiasState, t: number, note?: string) => {
    if (B.state !== 'active') return;
    B.state = st;
    B.tEnd = t;
    if (note) B.note = note;
    for (const z of B.zones) if (!z.done) z.done = 'bias-ended';
    for (const T of B.trades)
      if (T.status === 'pending') {
        T.status = 'cancelled';
        T.tExit = t;
      }
    if (watch?.b === B) watch = undefined;
  };
  const fvgAt = (C: readonly Candle[], x: number, d: 1 | -1, tf: number, a: number, minAtr: number): BoeZone | undefined => {
    if (x < 2) return undefined;
    const c = C[x];
    const y = C[x - 2];
    if (d === -1 && c.h < y.l && y.l - c.h >= minAtr * a) return { dir: -1, top: y.l, bot: c.h, t: C[x - 1].t, tKnown: c.t + tf, kind: 'fvg' };
    if (d === 1 && c.l > y.h && c.l - y.h >= minAtr * a) return { dir: 1, top: c.l, bot: y.h, t: C[x - 1].t, tKnown: c.t + tf, kind: 'fvg' };
    return undefined;
  };
  const addZone = (B: BoeBias, z: BoeZone) => {
    if (B.zones.some((x) => x.t === z.t && x.top === z.top && x.bot === z.bot)) return;
    B.zones.push(z);
    const act = B.zones.filter((x) => x.failT === undefined && !x.done && x.tapI === undefined);
    if (act.length > p.ofMaxZones) act[0].done = 'no-entry';
  };

  /** One bias-TF candle closed (at the close of chart bar k; it counts from bar k + 1). */
  const onBiasCandle = (j: number, k: number) => {
    lastH = j;
    const c = H[j];
    const a = AH[j] > 0 ? AH[j] : c.h - c.l;
    const tClose = c.t + biasTf;
    const pk = Math.max(1, Math.floor(p.biasPivot));
    if (j - pk >= 0) {
      if (pivHi(H, j - pk, pk)) hHighs.push({ j: j - pk, price: H[j - pk].h });
      if (pivLo(H, j - pk, pk)) hLows.push({ j: j - pk, price: H[j - pk].l });
    }
    for (const z of irls) {
      if (z.failT !== undefined) continue;
      if (z.dir === -1 ? c.c > z.top : c.c < z.bot) z.failT = c.t;
      else {
        const ag = (irlAge.get(z) ?? 0) + 1;
        irlAge.set(z, ag);
        if (ag > p.irlMaxAge) z.failT = c.t;
      }
    }
    if (cur && cur.state === 'active') {
      const d = cur.dir;
      if (cur.kind === 'irl-erl' && (d === -1 ? c.c > cur.irl.top : c.c < cur.irl.bot)) endBias(cur, 'invalid', tClose, `${biasName} close beyond the IRL`);
      else if (cur.kind === 'erl-irl' && (d === 1 ? c.c < cur.sweepPrice : c.c > cur.sweepPrice)) endBias(cur, 'invalid', tClose, `${biasName} close beyond the swept ERL`);
      else if (p.biasMaxH > 0 && tClose - cur.tStart > p.biasMaxH * 3_600_000) endBias(cur, 'expired', tClose, `no target after ${p.biasMaxH} h`);
    }
    // Bias-TF market structure: a close beyond the last confirmed swing is a break of structure (biasMode 'bos' / 'both').
    let bosNow: 0 | 1 | -1 = 0;
    const lh = hHighs[hHighs.length - 1];
    const ll = hLows[hLows.length - 1];
    if (lh && !hBroken.has(lh) && c.c > lh.price) {
      hBroken.add(lh);
      hBos = 1;
      bosNow = 1;
    }
    if (ll && !hBroken.has(ll) && c.c < ll.price) {
      hBroken.add(ll);
      hBos = -1;
      bosNow = -1;
    }
    if (j >= 1) {
      const pv = H[j - 1];
      for (const d of [-1, 1] as const) {
        if (!allow(d)) continue;
        let z: BoeZone | undefined;
        if (p.biasMode === 'bos') {
          // Structure mode: the break of structure itself sets the bias; the reaction zone is the newest unfilled IRL of
          // that direction above (below) the close, else the BOS candle's range.
          if (bosNow !== d) continue;
          z =
            irls.filter((x) => x.dir === d && x.failT === undefined && x.tKnown <= c.t && (d === -1 ? x.bot > c.c : x.top < c.c)).pop() ??
            ({ dir: d, top: c.h, bot: c.l, t: c.t, tKnown: tClose, kind: 'ob' } as BoeZone);
        } else {
          if (p.biasMode === 'both' && hBos !== d) continue;
          const reach = (x: BoeZone) => (p.irlMid ? (x.top + x.bot) / 2 : d === -1 ? x.bot : x.top);
          const tapped = irls.filter((x) => x.dir === d && x.failT === undefined && x.tKnown <= c.t && (d === -1 ? Math.max(c.h, pv.h) >= reach(x) && c.c <= x.top : Math.min(c.l, pv.l) <= reach(x) && c.c >= x.bot));
          if (!tapped.length) continue;
          z = tapped.reduce((x, y) => ((y.top - x.top) * -d > 0 ? y : x));
          const swept = d === -1 ? c.h > pv.h && c.c < pv.h : c.l < pv.l && c.c > pv.l;
          const back = d === -1 ? c.c < z.bot : c.c > z.top;
          if (!(p.biasSweep ? swept : back)) continue;
        }
        if (!z) continue;
        if (cur && cur.state === 'active' && cur.dir === d && cur.kind === 'irl-erl') continue;
        const t1 = d === -1 ? Math.min(pv.l, c.l) : Math.max(pv.h, c.h);
        let erl: number | undefined;
        const sw = d === -1 ? hLows : hHighs;
        for (let x = sw.length - 1; x >= 0; x--)
          if (d === -1 ? sw[x].price < c.c : sw[x].price > c.c) {
            erl = sw[x].price;
            break;
          }
        if (erl === undefined) {
          erl = d === -1 ? Infinity : -Infinity;
          for (let x = Math.max(0, j - 30); x <= j; x++) erl = d === -1 ? Math.min(erl, H[x].l) : Math.max(erl, H[x].h);
        }
        erl = d === -1 ? Math.min(erl, t1) : Math.max(erl, t1);
        if (cur && cur.state === 'active') endBias(cur, 'replaced', tClose, `${biasName} ${d === -1 ? 'bearish' : 'bullish'} candle sweep`);
        if (pendingBias) pendingBias = undefined;
        const B: BoeBias = { dir: d, kind: 'irl-erl', from: p.biasMode === 'bos' ? 'bos' : 'sweep', irl: z, tSweep: c.t, sweepPrice: d === -1 ? c.h : c.l, iStart: k + 1, tStart: tClose, t1, target: erl, state: 'active', zones: [], trades: [] };
        biases.push(B);
        cur = B;
        ofState = 0;
        break;
      }
    }
    if (j >= 2) {
      for (const d of [-1, 1] as const) {
        const z = fvgAt(H, j, d, biasTf, a, p.irlMinAtr);
        if (z) {
          irls.push(z);
          irlAge.set(z, 0);
        }
      }
    }
  };

  /** One orderflow-TF candle closed. */
  const onOfCandle = (q: number) => {
    const c = M[q];
    const a = AM[q] > 0 ? AM[q] : c.h - c.l;
    const tClose = c.t + ofTf;
    const B = cur && cur.state === 'active' && cur.tStart <= tClose ? cur : undefined;
    if (B) for (const z of B.zones) if (z.failT === undefined && (z.dir === -1 ? c.c > z.top : c.c < z.bot)) z.failT = c.t;
    if (mSH && !mSH.broken && c.h > mSH.price && (!mSweepHi || mSweepHi.q < mSH.q || c.h > mSweepHi.price)) mSweepHi = { q, t: c.t, price: c.h };
    if (mSL && !mSL.broken && c.l < mSL.price && (!mSweepLo || mSweepLo.q < mSL.q || c.l < mSweepLo.price)) mSweepLo = { q, t: c.t, price: c.l };
    for (const d of [-1, 1] as const) {
      const s = d === -1 ? mSL : mSH;
      if (!s || s.broken || !(d === -1 ? c.c < s.price : c.c > s.price)) continue;
      s.broken = true;
      if (ofState === -d) ofState = 0;
      if (!B || B.dir !== d) continue;
      const sw = d === -1 ? mSweepHi : mSweepLo;
      const swOk = !!sw && sw.t + ofTf > B.tSweep && sw.q < q;
      if (p.ofSweep && !swOk) continue;
      ofState = d;
      if (!B.shift) {
        B.shift = { t: c.t, level: s.price };
        if (sw && swOk) B.ofSweep = { t: sw.t, price: sw.price };
      }
      // The displacement's FVGs (from the sweep candle to this one), else the order block at the sweep.
      const q0 = sw && swOk ? sw.q : Math.max(0, q - 6);
      const found: BoeZone[] = [];
      for (let x = Math.max(q0 + 2, 2); x <= q; x++) {
        const g = fvgAt(M, x, d, ofTf, AM[x] > 0 ? AM[x] : a, p.ofMinAtr);
        if (g) found.push(g);
      }
      if (!found.length)
        for (let x = q0; x >= Math.max(0, q0 - 3); x--)
          if (d === -1 ? M[x].c > M[x].o : M[x].c < M[x].o) {
            found.push({ dir: d, top: M[x].h, bot: M[x].l, t: M[x].t, tKnown: tClose, kind: 'ob' });
            break;
          }
      // Already-closed-through zones of the leg do not count.
      for (const z of found) {
        let ok = true;
        for (let x = q0; x <= q; x++) if (M[x].t + ofTf > z.tKnown && (d === -1 ? M[x].c > z.top : M[x].c < z.bot)) ok = false;
        if (ok) addZone(B, { ...z, tKnown: Math.max(z.tKnown, tClose) });
      }
    }
    // While the order flow agrees with the bias: each new FVG in its direction is another 15m IRL.
    if (B && ((ofState === B.dir && B.shift && c.t > B.shift.t) || (B.kind === 'erl-irl' && p.erlIrlFvg && c.t + ofTf > B.tSweep))) {
      const g = fvgAt(M, q, B.dir, ofTf, a, p.ofMinAtr);
      if (g) addZone(B, g);
    }
    const k = Math.max(1, Math.floor(p.ofPivot));
    if (q - k >= 0) {
      if (pivHi(M, q - k, k)) {
        mSH = { q: q - k, price: M[q - k].h, broken: false };
        mHighs.push(M[q - k].h);
      }
      if (pivLo(M, q - k, k)) {
        mSL = { q: q - k, price: M[q - k].l, broken: false };
        mLows.push(M[q - k].l);
      }
    }
  };

  for (const j of hAt.get(-1) ?? []) onBiasCandle(j, -1);
  for (const q of mAt.get(-1) ?? []) onOfCandle(q);

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    if (pendingBias && pendingBias.iStart <= i) {
      biases.push(pendingBias);
      cur = pendingBias;
      ofState = 0;
      pendingBias = undefined;
    }

    // 1) Trades. Stop first when a bar touches both; the partial and the target count from the bar after the fill.
    for (const T of trades) {
      const d = T.of.dir;
      if (i <= T.iArm) continue;
      if (T.status === 'pending') {
        if (d === -1 ? b.h >= T.entry : b.l <= T.entry) {
          T.status = 'open';
          T.iFill = i;
          if (d === -1 ? b.h >= T.sl : b.l <= T.sl) closeT(T, i, 'sl', -1);
        } else if (d === -1 ? b.l <= T.tp : b.h >= T.tp) {
          T.status = 'missed';
          T.tExit = b.t;
        } else if (i - T.iArm >= p.entryBars) {
          T.status = 'expired';
          T.tExit = b.t;
        }
      } else if (T.status === 'open' && T.iFill !== undefined && i > T.iFill) {
        const risk = (T.entry - T.sl) * d;
        if (d === -1 ? b.h >= T.sl : b.l <= T.sl) closeT(T, i, 'sl', -1);
        else {
          if (p.partialR > 0 && p.partialR < T.rr && T.partialI === undefined) {
            const lvl = T.entry + d * p.partialR * risk;
            if (d === -1 ? b.l <= lvl : b.h >= lvl) T.partialI = i;
          }
          if (d === -1 ? b.l <= T.tp : b.h >= T.tp) closeT(T, i, 'tp', T.rr);
          else if (i - T.iFill >= p.maxHold) closeT(T, i, 'timeout', ((b.c - T.entry) * d) / risk);
        }
      }
    }

    // 2) Targets: the previous 4H low, then the ERL (bias reached → neutral; ERL → IRL leg from the next bar).
    const B = cur && cur.state === 'active' && cur.iStart <= i ? cur : undefined;
    if (B) {
      const d = B.dir;
      if (B.t1T === undefined && (d === -1 ? b.l <= B.t1 : b.h >= B.t1)) B.t1T = b.t;
      if (d === -1 ? b.l <= B.target : b.h >= B.target) {
        B.reachedT = b.t;
        endBias(B, 'reached', b.t, B.kind === 'irl-erl' ? 'ERL taken — neutral' : `${biasName} IRL reached`);
        if (B.kind === 'erl-irl' && p.irlTapBias && allow(-d as 1 | -1)) {
          // Previous bias-TF low (high) and the ERL = the extreme the retrace started from.
          const pv = lastH >= 0 ? H[lastH] : undefined;
          const nd = -d as 1 | -1;
          const ext = B.sweepPrice;
          const t1 = pv ? (nd === -1 ? Math.min(pv.l, b.c) : Math.max(pv.h, b.c)) : ext;
          if ((b.c - ext) * nd < 0)
            pendingBias = { dir: nd, kind: 'irl-erl', from: 'tap', irl: B.irl, tSweep: b.t, sweepPrice: nd === -1 ? b.h : b.l, iStart: i + 1, tStart: b.t + barMs, t1: nd === -1 ? Math.max(t1, ext) : Math.min(t1, ext), target: ext, state: 'active', zones: [], trades: [] };
        }
        if (B.kind === 'irl-erl' && p.erlToIrl && allow(-d as 1 | -1)) {
          const near = irls
            .filter((z) => z.dir === d && z.failT === undefined && z.tKnown <= b.t && (d === -1 ? z.bot > b.c : z.top < b.c))
            .sort((x, y) => (d === -1 ? x.bot - y.bot : y.top - x.top))[0];
          if (near) {
            const edge = d === -1 ? near.bot : near.top;
            pendingBias = { dir: -d as 1 | -1, kind: 'erl-irl', from: 'erl', irl: near, tSweep: b.t, sweepPrice: d === -1 ? b.l : b.h, iStart: i + 1, tStart: b.t + barMs, t1: edge, target: edge, state: 'active', zones: [], trades: [] };
          }
        }
      }
    }

    // 3) Entry on this bar's close: the tapped 15m IRL's 1m confirmation.
    const A = B && B.state === 'active' ? B : undefined;
    if (A) {
      const d = A.dir;
      if (!watch)
        for (const z of A.zones)
          if (z.failT === undefined && !z.done && z.tapI === undefined && z.tKnown <= b.t && (d === -1 ? b.h >= z.bot : b.l <= z.top)) {
            z.tapI = i;
            watch = { z, b: A, i0: i, ext: d === -1 ? b.h : b.l, extI: i, opp: [] };
            break;
          }
      const w = watch;
      if (w && w.b === A) {
        const z = w.z;
        if (z.failT !== undefined) {
          if (!z.done) z.done = 'no-entry';
          watch = undefined;
        } else {
          if (d === -1 ? b.h > w.ext : b.l < w.ext) {
            w.ext = d === -1 ? b.h : b.l;
            w.extI = i;
          }
          // Opposite 1m FVGs after the tap (for the BPR) and the FVG in the trade's direction at this bar.
          let fvg: { top: number; bot: number } | undefined;
          if (i >= 2 && i - 2 >= w.i0) {
            const c0 = bars[i - 2];
            if (d === -1 && b.l > c0.h) w.opp.push({ top: b.l, bot: c0.h, i });
            if (d === 1 && b.h < c0.l) w.opp.push({ top: c0.l, bot: b.h, i });
            if (d === -1 && b.h < c0.l) fvg = { top: c0.l, bot: b.h };
            if (d === 1 && b.l > c0.h) fvg = { top: b.l, bot: c0.h };
          }
          // 1m sweep of the last confirmed swing (for the MSS model).
          const s = d === -1 ? lSH : lSL;
          if (s && i > w.i0 && (d === -1 ? b.h > s.price : b.l < s.price) && (!w.sweep || w.sweep.i <= s.i)) w.sweep = { i, price: d === -1 ? b.h : b.l };
          let conf: { model: 'bpr' | 'mss'; zone: { top: number; bot: number }; mss?: number } | undefined;
          // Option: the 1m FVG / BPR must sit within (overlap) the orderflow IRL.
          const inZone = (g: { top: number; bot: number }) => !p.fvgInZone || (g.top > z.bot && g.bot < z.top);
          if (fvg && p.entryModel !== 'mss')
            for (let x = w.opp.length - 1; x >= 0; x--) {
              const g = w.opp[x];
              if (g.i >= i) continue;
              const top = Math.min(g.top, fvg.top);
              const bot = Math.max(g.bot, fvg.bot);
              if (top > bot && inZone({ top, bot })) {
                conf = { model: 'bpr', zone: { top, bot } };
                break;
              }
            }
          if (!conf && p.entryModel !== 'bpr' && (!p.mssSweep || (w.sweep && i > w.sweep.i))) {
            const ls = d === -1 ? lSL : lSH;
            // The CHoCH / MSS: a close through the last confirmed 1m swing (formed inside the retracement by default).
            if (ls && ls.i < i && (!p.chochAfterTap || ls.i >= w.i0) && (d === -1 ? b.c < ls.price : b.c > ls.price)) {
              let g: { top: number; bot: number } | undefined;
              const from0 = p.mssSweep && w.sweep ? w.sweep.i : w.i0;
              for (let x = i; x >= Math.max(from0 + 2, 2); x--) {
                const c0 = bars[x - 2];
                const c2 = bars[x];
                if (d === -1 && c2.h < c0.l) {
                  g = { top: c0.l, bot: c2.h };
                  break;
                }
                if (d === 1 && c2.l > c0.h) {
                  g = { top: c2.l, bot: c0.h };
                  break;
                }
              }
              if (g && inZone(g)) conf = { model: 'mss', zone: g, mss: ls.price };
            }
          }
          if (conf && !live() && inBoeSession(b.t, p)) {
            const ez = conf.zone;
            let entry = p.entryAt === 'mid' ? (ez.top + ez.bot) / 2 : d === -1 ? ez.bot : ez.top;
            let from: BoeTrade['from'] = 'limit';
            if (p.entryAt === 'market' || (entry - b.c) * d >= 0) {
              entry = b.c;
              from = 'market';
            }
            const sl =
              p.slMode === 'zone'
                ? (d === -1 ? Math.max(z.top, w.ext) + buf : Math.min(z.bot, w.ext) - buf)
                : p.slMode === 'irl'
                  ? A.kind === 'irl-erl'
                    ? (d === -1 ? Math.max(A.irl.top, w.ext) + buf : Math.min(A.irl.bot, w.ext) - buf)
                    : A.sweepPrice - d * buf
                  : w.ext - d * buf;
            const risk = (entry - sl) * d;
            let tp: number;
            if (p.tpMode === 'rr') tp = entry + d * p.rr * risk;
            else if (p.tpMode === 't1') tp = A.t1;
            else if (p.tpMode === 'erl') tp = A.target;
            else if (p.tpMode === 'swing') {
              // The orderflow swing low (high) at signal time beyond the entry: the sell-side (buy-side) liquidity.
              const list = d === -1 ? mLows : mHighs;
              let v = NaN;
              for (let x = list.length - 1; x >= 0; x--)
                if (d === -1 ? list[x] < entry : list[x] > entry) {
                  v = list[x];
                  break;
                }
              tp = v;
            } else {
              // The next opposite bias-TF IRL beyond the entry (its near edge).
              const opp = irls.filter((x) => x.dir === -d && x.failT === undefined && x.tKnown <= b.t && (d === -1 ? x.top < entry : x.bot > entry));
              tp = opp.length ? (d === -1 ? Math.max(...opp.map((x) => x.top)) : Math.min(...opp.map((x) => x.bot))) : NaN;
            }
            const rr = risk > 0 && Number.isFinite(tp) ? ((tp - entry) * d) / risk : 0;
            const T: BoeTrade = {
              status: 'pending',
              entry,
              sl,
              tp,
              rr,
              model: conf.model,
              from,
              zone: { ...ez, i },
              swing: { i: w.extI, price: w.ext },
              ...(w.sweep && conf.model === 'mss' ? { sweep: { ...w.sweep } } : {}),
              ...(conf.mss !== undefined ? { mss: { i, level: conf.mss } } : {}),
              of: z,
              iTap: w.i0,
              iArm: i,
              tArm: b.t,
              pips: Math.abs(entry - sl) / pip,
            };
            if (!(risk > 0)) {
              T.status = 'skipped';
              T.skip = 'the stop is not beyond the entry';
            } else if (!Number.isFinite(tp)) {
              T.status = 'skipped';
              T.skip = p.tpMode === 'swing' ? 'no orderflow swing beyond the entry' : 'no opposite IRL beyond the entry';
            } else if ((tp - entry) * d <= 0) {
              T.status = 'skipped';
              T.skip = 'price already at the target';
            } else if (p.tpMode !== 'rr' && rr < p.minRR) {
              T.status = 'skipped';
              T.skip = `reward : risk ${rr.toFixed(2)} < ${p.minRR}`;
            } else if (from === 'market') {
              T.status = 'open';
              T.iFill = i;
            }
            z.done = 'traded';
            A.trades.push(T);
            if (T.status !== 'skipped') trades.push(T);
            watch = undefined;
          } else if (i - w.i0 >= p.entryWindow) {
            z.done = 'no-entry';
            watch = undefined;
          }
        }
      }
    }
    // A pending limit stops when its 15m IRL is disrespected.
    for (const T of trades)
      if (T.status === 'pending' && T.of.failT !== undefined && T.of.failT + ofTf <= b.t + barMs) {
        T.status = 'cancelled';
        T.tExit = b.t;
      }

    // 4) Chart-TF swings (confirmed at this close).
    const k = Math.max(1, Math.floor(p.ltfPivot));
    if (i - k >= 0) {
      if (pivHi(bars, i - k, k)) lSH = { i: i - k, price: bars[i - k].h };
      if (pivLo(bars, i - k, k)) lSL = { i: i - k, price: bars[i - k].l };
    }
    // 5) Higher-timeframe candles closing with this bar (they count from the next bar).
    for (const j of hAt.get(i) ?? []) onBiasCandle(j, i);
    for (const q of mAt.get(i) ?? []) onOfCandle(q);
  }
  if (pendingBias) {
    biases.push(pendingBias);
    cur = pendingBias;
  }

  const closed = trades.filter((t) => t.status === 'closed' && t.r !== undefined);
  const wins = closed.filter((t) => (t.r ?? 0) > 0).length;
  const losses = closed.filter((t) => (t.r ?? 0) < 0).length;
  const totalR = closed.reduce((s, t) => s + (t.r ?? 0), 0);
  return {
    biasTf,
    ofTf,
    irls,
    biases,
    current: biases[biases.length - 1],
    trades,
    pip,
    stats: {
      biases: biases.length,
      shifts: biases.filter((x) => x.shift).length,
      zones: biases.reduce((s, x) => s + x.zones.length, 0),
      taps: biases.reduce((s, x) => s + x.zones.filter((z) => z.tapI !== undefined).length, 0),
      trades: closed.length,
      wins,
      losses,
      winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0,
      totalR,
      avgR: closed.length ? totalR / closed.length : 0,
    },
  };
}

/** Where the latest bias stands, for the scanner: a short stage and how actionable it is (higher = more). */
export function boeStage(r: BoeResult): { stage: string; rank: number } {
  const B = r.current;
  if (!B) return { stage: 'No 4H bias', rank: 0 };
  const T = B.trades[B.trades.length - 1];
  if (T?.status === 'open') return { stage: 'In trade', rank: 7 };
  if (T?.status === 'pending') return { stage: 'Limit waiting', rank: 6 };
  if (B.state !== 'active') return { stage: B.state === 'reached' ? (B.kind === 'irl-erl' ? 'ERL taken · neutral' : 'IRL reached') : `Bias ${B.state}`, rank: 0 };
  const act = B.zones.filter((z) => z.failT === undefined && !z.done);
  if (act.some((z) => z.tapI !== undefined)) return { stage: 'In the 15m IRL · waiting for the 1m confirmation', rank: 5 };
  if (act.length) return { stage: 'Waiting for the retrace into the 15m IRL', rank: 4 };
  if (B.shift || B.kind === 'erl-irl') return { stage: B.shift ? 'Waiting for a new 15m IRL' : 'Waiting for a 15m FVG toward the IRL', rank: 3 };
  return { stage: 'Bias set · waiting for the 15m shift', rank: 2 };
}

/** The top-down checklist of the latest bias: [text, done]. */
export function boeChecklist(r: BoeResult, f: (x: number) => string, w: (t: number) => string, tfB: string, tfO: string, tfE: string, today?: number): Array<[string, boolean]> {
  const B = r.current;
  if (!B) return [[`${tfB}: waiting for a candle sweep inside a ${tfB} IRL`, false]];
  const bear = B.dir === -1;
  const out: Array<[string, boolean]> = [];
  if (B.from === 'tap') out.push([`${tfB} IRL ${f(B.irl.bot)}–${f(B.irl.top)} tapped · ${bear ? 'bearish' : 'bullish'} order flow again (IRL → ERL) · ${w(B.tStart)}`, true]);
  else if (B.from === 'bos') out.push([`${tfB} ${bear ? 'bearish' : 'bullish'}: break of structure · reaction zone ${f(B.irl.bot)}–${f(B.irl.top)} · ${w(B.tStart)}`, true]);
  else if (B.kind === 'irl-erl') out.push([`${tfB} ${bear ? 'bearish' : 'bullish'}: candle sweep ${f(B.sweepPrice)} in ${tfB} IRL ${f(B.irl.bot)}–${f(B.irl.top)} · ${w(B.tStart)}`, true]);
  else out.push([`${tfB} ERL swept ${f(B.sweepPrice)} → ${bear ? 'sell' : 'buy'} the retrace to the ${tfB} IRL ${f(B.irl.bot)}–${f(B.irl.top)}`, true]);
  out.push([B.kind === 'irl-erl' ? `Targets: previous ${tfB} ${bear ? 'low' : 'high'} ${f(B.t1)}${B.t1T ? ' ✓' : ''} · ERL ${f(B.target)}` : `Target: ${tfB} IRL ${f(B.target)}`, true]);
  if (B.kind === 'erl-irl' && !B.shift) out.push([`${tfO}: ${bear ? 'bearish' : 'bullish'} FVGs of the push away from the ERL`, B.zones.length > 0]);
  else out.push([B.shift ? `${tfO}: sweep${B.ofSweep ? ` ${f(B.ofSweep.price)}` : ''} → structure shift ${bear ? 'below' : 'above'} ${f(B.shift.level)} · ${w(B.shift.t)}` : `${tfO}: waiting for a liquidity sweep + structure shift`, !!B.shift]);
  const act = B.zones.filter((z) => z.failT === undefined && !z.done);
  const z = act[act.length - 1] ?? B.zones[B.zones.length - 1];
  out.push([z ? `${tfO} IRL ${f(z.bot)}–${f(z.top)}${z.kind === 'ob' ? ' (OB)' : ''}${z.failT !== undefined ? ' ✗ disrespected' : ''} · ${act.length} valid` : `${tfO} IRL`, act.length > 0 || B.trades.length > 0]);
  const tapped = B.zones.some((x) => x.tapI !== undefined);
  out.push([tapped ? `Price back in the ${tfO} IRL` : `Retrace into the ${tfO} IRL`, tapped]);
  const T = B.trades[B.trades.length - 1];
  out.push([T ? `${tfE}: ${T.model === 'bpr' ? `BPR ${f(T.zone.bot)}–${f(T.zone.top)}` : `sweep → MSS ${T.mss ? f(T.mss.level) : ''} → FVG ${f(T.zone.bot)}–${f(T.zone.top)}`}` : `${tfE}: BPR, or sweep → MSS → FVG`, !!T]);
  if (T) {
    const res =
      T.status === 'closed'
        ? ` → ${T.how === 'tp' ? 'TP' : T.how === 'sl' ? 'SL' : 'time'}${T.r !== undefined ? ` ${T.r >= 0 ? '+' : ''}${T.r.toFixed(2)}R` : ''}`
        : T.status === 'open'
          ? ' · open'
          : T.status === 'pending'
            ? ' · waiting for the fill'
            : ` · ${T.status}`;
    out.push([T.status === 'skipped' ? `No trade: ${T.skip}` : `${bear ? 'Sell' : 'Buy'} ${T.from === 'market' ? 'at market' : 'limit'} ${f(T.entry)} · SL ${f(T.sl)} · TP ${f(T.tp)} · ${T.rr.toFixed(1)}R · ${T.pips.toFixed(1)} pips${res}`, T.status !== 'skipped']);
  }
  if (B.state !== 'active') out.push([`Bias ${B.state}${B.note ? `: ${B.note}` : ''}`, B.state === 'reached']);
  // Today (UTC day of the latest trade activity): trades closed · wins / losses.
  if (today !== undefined) {
    const d0 = today - (today % 86_400_000);
    const tt = r.trades.filter((x) => x.status === 'closed' && x.tExit !== undefined && x.tExit >= d0);
    const w = tt.filter((x) => (x.r ?? 0) > 0).length;
    out.push([`Today: ${tt.length} trade${tt.length === 1 ? '' : 's'} · ${w}W / ${tt.length - w}L · ${tt.reduce((s, x) => s + (x.r ?? 0), 0) >= 0 ? '+' : ''}${tt.reduce((s, x) => s + (x.r ?? 0), 0).toFixed(2)}R`, true]);
  }
  return out;
}

/** The lesson pack's alert events (+ FILLED and NEUTRAL). */
export type BoeAlert = 'BIAS_BEAR' | 'BIAS_BULL' | 'OF_SHIFT_15M' | 'OF_ZONE_15M' | 'PRICE_IN_15M_ZONE' | 'ENTRY_1M_CONFIRMED' | 'FILLED' | 'TP' | 'SL' | 'CANCEL' | 'NEUTRAL';

/** Webhook / MT5 JSON payload (signals only). */
export function boeAlertJson(ev: BoeAlert, B: BoeBias, T: BoeTrade | undefined, symbol: string, tf: string, ts: number): string {
  return JSON.stringify({
    event: ev,
    symbol,
    tf,
    time: new Date(ts).toISOString(),
    side: B.dir === 1 ? 'buy' : 'sell',
    irl4h: { top: B.irl.top, bot: B.irl.bot },
    t1: B.t1,
    target: B.target,
    ...(T && T.status !== 'skipped' ? { entry: T.entry, sl: T.sl, tp: T.tp, rr: T.rr, model: T.model, zone15m: { top: T.of.top, bot: T.of.bot } } : {}),
    ...(T?.r !== undefined ? { r: T.r } : {}),
  });
}
