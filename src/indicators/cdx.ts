/**
 * CDX V3 Pro (rebuild) — a port of the user's Pine v6 script "CDX V3 Pro (Rebuild)" (an independent rebuild of the
 * public CDX feature description; original code). Same maths, bar by bar, on CLOSED bars (the Pine script only signals
 * on barstate.isconfirmed):
 *  - engine: HA Supertrend (ATR of the Heikin Ashi candles × multiplier × scale), classic Supertrend, or an ATR
 *    trailing stop, on Heikin Ashi or regular closes; a flip of its direction = CDX LONG / CDX SHORT;
 *  - filters: chop guard (≥ 4 flips in 30 bars), 15:00–18:30 New York no-trade hours, structure alignment with a
 *    higher timeframe's swing-break bias (the previous completed HTF bar — no look-ahead);
 *  - entry modes: Signals only · Signals + Confluences (zone, no chase, liquidity sweep, inverted FVG, ADX regime,
 *    clear of consolidation — N of 6 while price is in the leg's discount / premium) · Signals + OTE (limit at the
 *    OTE level of the leg: 0 = leg end, 1 = leg origin; stop = leg origin, TP1 = leg end);
 *  - targets: the nearest unswept liquidity pools (pivot highs / lows) beyond the entry, stop mirrors TP1 (capped at
 *    Max Stop × ATR), 1.5 / 3 ATR without a pool;
 *  - trade tracking: R = best excursion in your favour ÷ risk (the script's "live R"); a trade ends at its stop or
 *    at the next entry; win = best R ≥ Target R, loss = stopped below it, void = replaced below it;
 *  - order blocks (body swings closed through), respected ✔ / disrespected ✖, ★ with structure + a fresh FVG;
 *  - session boxes (New York / London / Asia, fixed UTC offsets), RSI 14, volatility (ATR ÷ its 100-bar mean).
 * Pure: the chart layer, the dashboards and the tests use it. Nothing is traded.
 */

export interface CdxBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type CdxEngine = 'HA Supertrend' | 'Supertrend' | 'ATR Trail';
export type CdxMode = 'Signals only' | 'Signals + Confluences' | 'Signals + OTE';

export interface CdxParams {
  sensitive: boolean;
  atrMult: number;
  srcType: 'Heikin Ashi' | 'Regular Candles';
  engine: CdxEngine;
  multScale: number;
  /** 0 = auto (10 when sensitive, else 14). */
  atrLenOv: number;
  legLen: number;
  liqLen: number;
  confReq: number;
  maxStop: number;
  chop: boolean;
  noTrade: boolean;
  structAlign: boolean;
  mode: CdxMode;
  oteLvl: number;
  targetR: number;
  obLen: number;
  obMax: number;
  obHP: boolean;
  obKeep: boolean;
  sessions: Array<{ name: string; sess: string; utcOffset: number; on: boolean }>;
}

export const CDX_DEFAULTS: CdxParams = {
  sensitive: true,
  atrMult: 3.0,
  srcType: 'Heikin Ashi',
  engine: 'HA Supertrend',
  multScale: 1.4,
  atrLenOv: 4,
  legLen: 30,
  liqLen: 5,
  confReq: 4,
  maxStop: 3.0,
  chop: false,
  noTrade: false,
  structAlign: false,
  mode: 'Signals + OTE',
  oteLvl: 0.88,
  targetR: 0.9,
  obLen: 3,
  obMax: 8,
  obHP: true,
  obKeep: true,
  sessions: [
    { name: 'New York', sess: '0930-1600', utcOffset: -5, on: true },
    { name: 'London', sess: '0800-1700', utcOffset: 0, on: true },
    { name: 'Asia', sess: '0900-1800', utcOffset: 9, on: true },
  ],
};

/** The six confluences, in the script's order. */
export interface CdxChecks {
  score: number;
  zone: boolean;
  noChase: boolean;
  sweep: boolean;
  ifvg: boolean;
  regime: boolean;
  clear: boolean;
}

export interface CdxMarker {
  i: number;
  dir: 1 | -1;
  checks: CdxChecks;
}

export interface CdxTrade {
  dir: 1 | -1;
  /** Entry bar (the signal bar, or the OTE / confluence fill bar). */
  i: number;
  entry: number;
  stop: number;
  t1: number;
  t2: number;
  risk: number;
  /** Best price reached in the trade's favour (from the bar after entry). */
  best: number;
  /** Best R so far = (best − entry) × dir ÷ risk. */
  r: number;
  /** Exit bar (stop or replacement); undefined while open. */
  exitI?: number;
  /** 1 win (best R ≥ Target R), −1 loss (stopped below it), 0 void (replaced below it); undefined while open. */
  res?: 1 | -1 | 0;
  stopped?: boolean;
}

export interface CdxOte {
  dir: 1 | -1;
  org: number;
  orgI: number;
  end: number;
  endI: number;
  /** The limit price: end − oteLvl × (end − org). */
  level: number;
}

export interface CdxOb {
  dir: 1 | -1;
  level: number;
  /** Bar of the body swing the level was marked at. */
  i0: number;
  /** Bar whose close formed the OB. */
  born: number;
  /** Last bar the line reaches (the last bar while active). */
  endI: number;
  state: 'active' | 'dis' | 'retired';
  hp: boolean;
  respected: boolean;
}

export interface CdxSession {
  name: string;
  i0: number;
  i1: number;
  hi: number;
  lo: number;
}

/** What happened on the LAST bar (the script's alertconditions). */
export interface CdxAlerts {
  buy: boolean;
  sell: boolean;
  cfL: boolean;
  cfS: boolean;
  otL: boolean;
  otS: boolean;
  obRespBull: boolean;
  obRespBear: boolean;
  obDisBull: boolean;
  obDisBear: boolean;
}

export interface CdxResult {
  /** Engine direction per bar (1 / −1). */
  dir: Int8Array;
  atr: number[];
  /** Signal markers (Signals only: on the signal bar; other modes: on the fill bar). */
  markers: CdxMarker[];
  trades: CdxTrade[];
  /** The OTE setup waiting for its fill after the last bar (Signals + OTE). */
  ote?: CdxOte;
  obs: CdxOb[];
  sessions: CdxSession[];
  rsi: number;
  volatility: 'High' | 'Low' | 'Normal' | '—';
  alerts: CdxAlerts;
}

// ─────────────────────────────── Pine helpers ───────────────────────────────

const nz = (x: number, y = 0) => (Number.isNaN(x) ? y : x);

/** ta.rma: Wilder average seeded with the SMA of the first `n` values (NaN before). */
export function rma(src: readonly number[], n: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let sum = 0;
  let cnt = 0;
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    if (Number.isNaN(prev)) {
      if (Number.isNaN(v)) continue;
      sum += v;
      cnt++;
      if (cnt === n) {
        prev = sum / n;
        out[i] = prev;
      }
    } else {
      prev = Number.isNaN(v) ? prev : (prev * (n - 1) + v) / n;
      out[i] = prev;
    }
  }
  return out;
}

function sma(src: readonly number[], n: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    sum += nz(v);
    cnt += Number.isNaN(v) ? 0 : 1;
    if (i >= n) {
      const w = src[i - n];
      sum -= nz(w);
      cnt -= Number.isNaN(w) ? 0 : 1;
    }
    if (i >= n - 1 && cnt === n) out[i] = sum / n;
  }
  return out;
}

/** ta.stdev (population, Pine's default biased = true). */
function stdev(src: readonly number[], n: number): number[] {
  const m = sma(src, n);
  return src.map((_, i) => {
    if (Number.isNaN(m[i])) return NaN;
    let s = 0;
    for (let k = i - n + 1; k <= i; k++) s += (src[k] - m[i]) ** 2;
    return Math.sqrt(s / n);
  });
}

/**
 * Pivot: src[p] strictly above (below) the `len` bars before it and not exceeded by the `len` bars after it — the
 * first of equal highs (lows) is the pivot; reported `len` bars later (Pine timing).
 */
function pivots(src: readonly number[], len: number, high: boolean): Array<number | undefined> {
  const out: Array<number | undefined> = new Array(src.length).fill(undefined);
  for (let i = 2 * len; i < src.length; i++) {
    const p = i - len;
    const v = src[p];
    let ok = Number.isFinite(v);
    for (let k = p - len; k < p && ok; k++) if (high ? src[k] >= v : src[k] <= v) ok = false;
    for (let k = p + 1; k <= p + len && ok; k++) if (high ? src[k] > v : src[k] < v) ok = false;
    if (ok) out[i] = v;
  }
  return out;
}

/** f_bias: the last confirmed (3 / 3) swing high or low broken by a close → +1 / −1, state per bar. */
export function cdxBias(b: readonly CdxBar[]): Int8Array {
  const out = new Int8Array(b.length);
  const ph = pivots(b.map((x) => x.h), 3, true);
  const pl = pivots(b.map((x) => x.l), 3, false);
  let sh = NaN, sl = NaN, bias = 0;
  for (let i = 0; i < b.length; i++) {
    if (ph[i] !== undefined) sh = ph[i]!;
    if (pl[i] !== undefined) sl = pl[i]!;
    if (!Number.isNaN(sh) && b[i].c > sh) {
      bias = 1;
      sh = NaN;
    }
    if (!Number.isNaN(sl) && b[i].c < sl) {
      bias = -1;
      sl = NaN;
    }
    out[i] = bias;
  }
  return out;
}

/**
 * Bias of a higher timeframe at a chart time the way the script reads it for structure alignment
 * (request.security(…, f_bias1(), lookahead_on)): the bias of the PREVIOUS completed HTF bar. 0 before any.
 */
export function htfBiasAt(htf: readonly CdxBar[], bias: Int8Array, t: number): number {
  let lo = 0, hi = htf.length - 1, k = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (htf[m].t <= t) {
      k = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return k >= 1 ? bias[k - 1] : 0;
}

/** RSI 14 (Wilder) of the last bar. */
function rsiLast(c: readonly number[], n = 14): number {
  const up: number[] = [], dn: number[] = [];
  for (let i = 0; i < c.length; i++) {
    const d = i ? c[i] - c[i - 1] : NaN;
    up.push(Number.isNaN(d) ? NaN : Math.max(d, 0));
    dn.push(Number.isNaN(d) ? NaN : Math.max(-d, 0));
  }
  const u = rma(up, n), w = rma(dn, n);
  const i = c.length - 1;
  if (i < 0 || Number.isNaN(u[i]) || Number.isNaN(w[i])) return NaN;
  return w[i] === 0 ? 100 : u[i] === 0 ? 0 : 100 - 100 / (1 + u[i] / w[i]);
}

/** ADX (ta.dmi(14, 14)). */
function adx(b: readonly CdxBar[], n = 14): number[] {
  const pdm: number[] = [], mdm: number[] = [], tr: number[] = [];
  for (let i = 0; i < b.length; i++) {
    if (!i) {
      pdm.push(NaN);
      mdm.push(NaN);
      tr.push(NaN);
      continue;
    }
    const upMove = b[i].h - b[i - 1].h, downMove = b[i - 1].l - b[i].l;
    pdm.push(upMove > downMove && upMove > 0 ? upMove : 0);
    mdm.push(downMove > upMove && downMove > 0 ? downMove : 0);
    tr.push(Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)));
  }
  const trR = rma(tr, n), pR = rma(pdm, n), mR = rma(mdm, n);
  const dx = b.map((_, i) => {
    const p = (100 * pR[i]) / trR[i], m = (100 * mR[i]) / trR[i];
    const s = p + m;
    return Number.isFinite(s) ? (s === 0 ? 0 : (100 * Math.abs(p - m)) / s) : NaN;
  });
  return rma(dx, n);
}

/** Minutes after midnight in New York (DST aware). */
const nyFmt = typeof Intl !== 'undefined' ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }) : undefined;
export function nyMinutes(t: number): number {
  if (!nyFmt) return NaN;
  const parts = nyFmt.formatToParts(new Date(t));
  const h = Number(parts.find((p) => p.type === 'hour')?.value);
  const m = Number(parts.find((p) => p.type === 'minute')?.value);
  return h * 60 + m;
}

/** "0930-1600" at a fixed UTC offset (hours): is `t` inside (start inclusive, end exclusive, overnight wraps)? */
export function inSession(t: number, sess: string, utcOffset: number): boolean {
  const m = /^(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(sess.trim());
  if (!m) return false;
  const a = Number(m[1]) * 60 + Number(m[2]);
  const z = Number(m[3]) * 60 + Number(m[4]);
  const local = (((Math.floor(t / 60_000) + utcOffset * 60) % 1440) + 1440) % 1440;
  return a <= z ? local >= a && local < z : local >= a || local < z;
}

// ─────────────────────────────── The script ───────────────────────────────

export interface CdxRunOpts {
  /** Chart bar duration (sessions are drawn on intraday charts only). */
  tfMs: number;
  /** Structure alignment: HTF bias at a chart time (htfBiasAt over the structure timeframe's bars). */
  structBiasAt?: (t: number) => number;
}

export function runCdx(b: readonly CdxBar[], p: CdxParams = CDX_DEFAULTS, opts: CdxRunOpts = { tfMs: 60_000 }): CdxResult {
  const n = b.length;
  const o_ = b.map((x) => x.o), h_ = b.map((x) => x.h), l_ = b.map((x) => x.l), c_ = b.map((x) => x.c);
  const atrLen = p.atrLenOv > 0 ? p.atrLenOv : p.sensitive ? 10 : 14;
  const tr = b.map((x, i) => (i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l));
  const atrR = rma(tr, atrLen);

  // Heikin Ashi.
  const haC = b.map((x) => (x.o + x.h + x.l + x.c) / 4);
  const haO: number[] = [];
  for (let i = 0; i < n; i++) haO.push(i ? (haO[i - 1] + haC[i - 1]) / 2 : (o_[i] + c_[i]) / 2);
  const isHA = p.srcType === 'Heikin Ashi';
  const sSrc = isHA ? haC : c_;
  const haH = b.map((x, i) => Math.max(x.h, haO[i], haC[i]));
  const haL = b.map((x, i) => Math.min(x.l, haO[i], haC[i]));
  const mid2 = b.map((x, i) => (isHA ? (haH[i] + haL[i]) / 2 : (x.h + x.l) / 2));
  const haTR = b.map((_, i) => (i ? Math.max(haH[i] - haL[i], Math.abs(haH[i] - haC[i - 1]), Math.abs(haL[i] - haC[i - 1])) : haH[i] - haL[i]));
  const haAtr = rma(haTR, atrLen);
  const isHaST = p.engine === 'HA Supertrend';
  const bMult = isHaST ? p.atrMult * p.multScale : p.atrMult;

  const eDir = new Int8Array(n);
  let stUp = NaN, stDn = NaN, stDir = 1, trail = NaN;
  for (let i = 0; i < n; i++) {
    const bAtr = isHaST ? haAtr[i] : atrR[i];
    const upB = mid2[i] - bMult * bAtr, dnB = mid2[i] + bMult * bAtr;
    const pUp = nz(stUp, upB), pDn = nz(stDn, dnB);
    const s1 = i ? nz(sSrc[i - 1]) : 0;
    stUp = s1 > pUp ? Math.max(upB, pUp) : upB;
    stDn = s1 < pDn ? Math.min(dnB, pDn) : dnB;
    if (!Number.isNaN(atrR[i])) {
      if (stDir === -1 && sSrc[i] > pDn) stDir = 1;
      else if (stDir === 1 && sSrc[i] < pUp) stDir = -1;
    }
    // ATR trailing stop.
    const prevT = nz(trail, sSrc[i]);
    const nLoss = p.atrMult * atrR[i];
    if (!Number.isNaN(nLoss)) {
      const s = sSrc[i];
      trail = s > prevT && s1 > prevT ? Math.max(prevT, s - nLoss) : s < prevT && s1 < prevT ? Math.min(prevT, s + nLoss) : s > prevT ? s - nLoss : s + nLoss;
    }
    const trDir = sSrc[i] > trail ? 1 : -1;
    eDir[i] = p.engine === 'ATR Trail' ? trDir : stDir;
  }

  // Confluence inputs.
  const lowest = (src: readonly number[], i: number, len: number) => {
    let m = Infinity;
    for (let k = Math.max(0, i - len + 1); k <= i; k++) m = Math.min(m, src[k]);
    return m;
  };
  const highest = (src: readonly number[], i: number, len: number) => {
    let m = -Infinity;
    for (let k = Math.max(0, i - len + 1); k <= i; k++) m = Math.max(m, src[k]);
    return m;
  };
  const sweepL: boolean[] = [], sweepS: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const lo20p = i >= 20 ? lowest(l_, i - 1, 20) : NaN;
    const hi20p = i >= 20 ? highest(h_, i - 1, 20) : NaN;
    sweepL.push(l_[i] < lo20p && c_[i] > lo20p);
    sweepS.push(h_[i] > hi20p && c_[i] < hi20p);
  }
  const adxV = adx(b);
  const bbw = (() => {
    const sd = stdev(c_, 20), m = sma(c_, 20);
    return c_.map((_, i) => sd[i] / m[i]);
  })();
  const bbwAvg = sma(bbw, 50);
  const chartBias = cdxBias(b);

  // Running state.
  let lastSig = 0;
  let lastSweepL = -1e9, lastSweepS = -1e9, lastIfvgBull = -1e9, lastIfvgBear = -1e9;
  let bearFvgTop = NaN, bullFvgBot = NaN;
  const liqH: number[] = [], liqL: number[] = [];
  const phLiq = pivots(h_, p.liqLen, true), plLiq = pivots(l_, p.liqLen, false);
  let cfDir = 0, cfDone = true, cfLo = NaN, cfHi = NaN;
  let otDir: 1 | -1 = 1, otPend = false, otOrg = NaN, otEnd = NaN, otOrgBar = 0, otEndBar = 0;
  let segLo = NaN, segLoBar = 0, segHi = NaN, segHiBar = 0;
  const markers: CdxMarker[] = [];
  const trades: CdxTrade[] = [];
  let cur: CdxTrade | undefined;
  const flipsWin: number[] = [];
  let flipCount = 0;
  // Order blocks.
  const bodyTop = b.map((x) => Math.max(x.o, x.c)), bodyBot = b.map((x) => Math.min(x.o, x.c));
  const obPH = pivots(bodyTop, p.obLen, true), obPL = pivots(bodyBot, p.obLen, false);
  let pendHi = NaN, pendHiBar = 0, pendLo = NaN, pendLoBar = 0;
  const active: CdxOb[] = [];
  const obs: CdxOb[] = [];
  const alerts: CdxAlerts = { buy: false, sell: false, cfL: false, cfS: false, otL: false, otS: false, obRespBull: false, obRespBear: false, obDisBull: false, obDisBear: false };

  const conf = (i: number, d: number, lo: number, hi: number): CdxChecks => {
    const mid = (hi + lo) / 2;
    const zone = d === 1 ? c_[i] <= mid : c_[i] >= mid;
    const noChase = Math.abs(c_[i] - o_[i]) <= 1.2 * atrR[i];
    const sweep = i - (d === 1 ? lastSweepL : lastSweepS) <= 5;
    const ifvg = i - (d === 1 ? lastIfvgBull : lastIfvgBear) <= 10;
    const regime = adxV[i] > 20;
    const clear = bbw[i] > bbwAvg[i] * 0.8;
    const score = [zone, noChase, sweep, ifvg, regime, clear].filter(Boolean).length;
    return { score, zone, noChase, sweep, ifvg, regime, clear };
  };
  const targets = (d: number, ref: number, minD: number): [number, number] => {
    let t1 = NaN, t2 = NaN;
    if (d === 1) {
      for (const lv of liqH) if (lv >= ref + minD && (Number.isNaN(t1) || lv < t1)) t1 = lv;
      if (!Number.isNaN(t1)) for (const lv of liqH) if (lv > t1 && (Number.isNaN(t2) || lv < t2)) t2 = lv;
    } else {
      for (const lv of liqL) if (lv <= ref - minD && (Number.isNaN(t1) || lv > t1)) t1 = lv;
      if (!Number.isNaN(t1)) for (const lv of liqL) if (lv < t1 && (Number.isNaN(t2) || lv > t2)) t2 = lv;
    }
    return [t1, t2];
  };
  const plan = (d: number, entry: number, a: number): [number, number, number] => {
    let [t1, t2] = targets(d, entry, a * 0.5);
    let risk: number;
    if (Number.isNaN(t1)) {
      risk = a * 1.5;
      t1 = entry + d * risk;
      t2 = entry + d * risk * 2;
    } else {
      risk = Math.min(Math.abs(t1 - entry), p.maxStop * a);
      if (Number.isNaN(t2)) t2 = entry + d * Math.abs(t1 - entry) * 2;
    }
    return [entry - d * risk, t1, t2];
  };

  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    const flipped = i > 0 && eDir[i] !== eDir[i - 1];
    // Filters.
    flipsWin.push(flipped ? 1 : 0);
    flipCount += flipped ? 1 : 0;
    if (flipsWin.length > 30) flipCount -= flipsWin.shift()!;
    const chopBlock = p.chop && i >= 29 && flipCount >= 4;
    const et = nyMinutes(b[i].t);
    const timeBlock = p.noTrade && et >= 900 && et < 1110;
    const sb = p.structAlign && opts.structBiasAt ? opts.structBiasAt(b[i].t) : 0;
    const alignL = !p.structAlign || sb === 1;
    const alignS = !p.structAlign || sb === -1;
    const rawBuy = i > 0 && eDir[i] === 1 && eDir[i - 1] === -1;
    const rawSell = i > 0 && eDir[i] === -1 && eDir[i - 1] === 1;
    const buySig = rawBuy && !chopBlock && !timeBlock && alignL && lastSig !== 1;
    const sellSig = rawSell && !chopBlock && !timeBlock && alignS && lastSig !== -1;
    if (buySig) lastSig = 1;
    if (sellSig) lastSig = -1;

    // Sweeps / inverted FVGs.
    if (sweepL[i]) lastSweepL = i;
    if (sweepS[i]) lastSweepS = i;
    if (i >= 2 && h_[i] < l_[i - 2]) bearFvgTop = l_[i - 2];
    if (i >= 2 && l_[i] > h_[i - 2]) bullFvgBot = h_[i - 2];
    const ifvgBull = !Number.isNaN(bearFvgTop) && c_[i] > bearFvgTop && i > 0 && c_[i - 1] <= bearFvgTop;
    const ifvgBear = !Number.isNaN(bullFvgBot) && c_[i] < bullFvgBot && i > 0 && c_[i - 1] >= bullFvgBot;
    if (ifvgBull) {
      bearFvgTop = NaN;
      lastIfvgBull = i;
    }
    if (ifvgBear) {
      bullFvgBot = NaN;
      lastIfvgBear = i;
    }
    const legLo = lowest(l_, i, p.legLen), legHi = highest(h_, i, p.legLen);

    // Liquidity pools: swept levels leave, then the newly confirmed pivot joins.
    for (let k = liqH.length - 1; k >= 0; k--) if (h_[i] > liqH[k]) liqH.splice(k, 1);
    for (let k = liqL.length - 1; k >= 0; k--) if (l_[i] < liqL[k]) liqL.splice(k, 1);
    if (phLiq[i] !== undefined) {
      liqH.push(phLiq[i]!);
      if (liqH.length > 80) liqH.shift();
    }
    if (plLiq[i] !== undefined) {
      liqL.push(plLiq[i]!);
      if (liqL.length > 80) liqL.shift();
    }

    // Mode 2: confluences.
    let cfL = false, cfS = false;
    if (buySig) {
      cfDir = 1;
      cfDone = false;
      cfLo = legLo;
      cfHi = h_[i];
    } else if (sellSig) {
      cfDir = -1;
      cfDone = false;
      cfHi = legHi;
      cfLo = l_[i];
    } else if (cfDir !== 0 && !cfDone) {
      if (cfDir === 1) {
        cfHi = Math.max(cfHi, h_[i]);
        if (l_[i] < cfLo) cfDone = true;
      } else {
        cfLo = Math.min(cfLo, l_[i]);
        if (h_[i] > cfHi) cfDone = true;
      }
      if (!cfDone) {
        const k = conf(i, cfDir, cfLo, cfHi);
        if (k.zone && k.score >= p.confReq) {
          cfL = cfDir === 1;
          cfS = cfDir === -1;
          cfDone = true;
        }
      }
    }

    // Mode 3: OTE. Swing extremes of the current engine segment.
    if (Number.isNaN(segLo) || l_[i] < segLo) {
      segLo = l_[i];
      segLoBar = i;
    }
    if (Number.isNaN(segHi) || h_[i] > segHi) {
      segHi = h_[i];
      segHiBar = i;
    }
    const capLo = segLo, capLoBar = segLoBar, capHi = segHi, capHiBar = segHiBar;
    if (flipped) {
      segLo = l_[i];
      segLoBar = i;
      segHi = h_[i];
      segHiBar = i;
    }
    let otL = false, otS = false, otPx = NaN, otStopPx = NaN, otEndPx = NaN;
    if (!(buySig || sellSig) && otPend) {
      const lv = otEnd - p.oteLvl * (otEnd - otOrg);
      const hit = otDir === 1 ? l_[i] <= lv : h_[i] >= lv;
      if (hit) {
        otPx = otDir === 1 ? Math.min(o_[i], lv) : Math.max(o_[i], lv);
        otStopPx = otOrg;
        otEndPx = otEnd;
        otL = otDir === 1;
        otS = otDir === -1;
        otPend = false;
      } else if (otDir === 1 ? h_[i] > otEnd : l_[i] < otEnd) {
        otEnd = otDir === 1 ? h_[i] : l_[i];
        otEndBar = i;
      }
    }
    if (buySig || sellSig) {
      otDir = buySig ? 1 : -1;
      otPend = true;
      otOrg = buySig ? capLo : capHi;
      otOrgBar = buySig ? capLoBar : capHiBar;
      const back = Math.min(i - Math.min(otOrgBar, i), 900);
      let ext = buySig ? h_[i] : l_[i];
      let extBar = i;
      for (let k = 0; k <= back; k++) {
        const j = i - k;
        if (buySig ? h_[j] > ext : l_[j] < ext) {
          ext = buySig ? h_[j] : l_[j];
          extBar = j;
        }
      }
      otEnd = ext;
      otEndBar = extBar;
    }

    // Selected mode.
    const selL = p.mode === 'Signals only' ? buySig : p.mode === 'Signals + Confluences' ? cfL : otL;
    const selS = p.mode === 'Signals only' ? sellSig : p.mode === 'Signals + Confluences' ? cfS : otS;
    const isOTE = p.mode === 'Signals + OTE';
    const selPx = isOTE ? otPx : c_[i];

    // Trade tracking.
    if (cur) {
      if (i > cur.i) cur.best = cur.dir === 1 ? Math.max(cur.best, h_[i]) : Math.min(cur.best, l_[i]);
      cur.r = ((cur.best - cur.entry) * cur.dir) / cur.risk;
      const stopped = i > cur.i && (cur.dir === 1 ? l_[i] <= cur.stop : h_[i] >= cur.stop);
      if (stopped || selL || selS) {
        const r = nz(cur.r);
        cur.res = r >= p.targetR ? 1 : stopped ? -1 : 0;
        cur.stopped = stopped;
        cur.exitI = i;
        cur = undefined;
      }
    }
    if (selL || selS) {
      const d: 1 | -1 = selL ? 1 : -1;
      const entry = selPx;
      let [stop, t1, t2] = plan(d, entry, atrR[i]);
      if (isOTE) {
        stop = otStopPx;
        t1 = otEndPx;
        const [q1] = targets(d, otEndPx, atrR[i] * 0.25);
        t2 = Number.isNaN(q1) ? otEndPx + d * Math.abs(otEndPx - otStopPx) * 0.5 : q1;
      }
      let risk = Math.abs(entry - stop);
      if (!(risk > 0)) {
        risk = nz(atrR[i], Math.abs(entry) * 1e-4 || 1e-9);
        stop = entry - d * risk;
      }
      cur = { dir: d, i, entry, stop, t1, t2, risk, best: entry, r: 0 };
      trades.push(cur);
    }

    // Markers.
    const markL = p.mode === 'Signals only' ? buySig : selL;
    const markS = p.mode === 'Signals only' ? sellSig : selS;
    if (markL) markers.push({ i, dir: 1, checks: conf(i, 1, legLo, h_[i]) });
    if (markS) markers.push({ i, dir: -1, checks: conf(i, -1, l_[i], legHi) });

    // Order blocks.
    if (obPH[i] !== undefined) {
      pendHi = obPH[i]!;
      pendHiBar = i - p.obLen;
    }
    if (obPL[i] !== undefined) {
      pendLo = obPL[i]!;
      pendLoBar = i - p.obLen;
    }
    let obRespBull = false, obRespBear = false, obDisBull = false, obDisBear = false;
    for (let k = active.length - 1; k >= 0; k--) {
      const ob = active[k];
      if (i <= ob.born) continue;
      const dis = ob.dir === 1 ? c_[i] < ob.level : c_[i] > ob.level;
      if (dis) {
        obDisBull ||= ob.dir === 1;
        obDisBear ||= ob.dir === -1;
        ob.endI = i;
        ob.state = 'dis';
        if (!p.obKeep) obs.splice(obs.indexOf(ob), 1);
        active.splice(k, 1);
      } else {
        ob.endI = i;
        const resp = ob.dir === 1 ? l_[i] <= ob.level && c_[i] > ob.level : h_[i] >= ob.level && c_[i] < ob.level;
        if (resp) {
          obRespBull ||= ob.dir === 1;
          obRespBear ||= ob.dir === -1;
          ob.respected = true;
        }
      }
    }
    const fvgBullRecent = (i >= 2 && l_[i] > h_[i - 2]) || (i >= 3 && l_[i - 1] > h_[i - 3]) || (i >= 4 && l_[i - 2] > h_[i - 4]);
    const fvgBearRecent = (i >= 2 && h_[i] < l_[i - 2]) || (i >= 3 && h_[i - 1] < l_[i - 3]) || (i >= 4 && h_[i - 2] < l_[i - 4]);
    if (!Number.isNaN(pendHi) && c_[i] > pendHi) {
      const ob: CdxOb = { dir: 1, level: pendHi, i0: pendHiBar, born: i, endI: i, state: 'active', hp: p.obHP && chartBias[i] === 1 && fvgBullRecent, respected: false };
      active.push(ob);
      obs.push(ob);
      pendHi = NaN;
    }
    if (!Number.isNaN(pendLo) && c_[i] < pendLo) {
      const ob: CdxOb = { dir: -1, level: pendLo, i0: pendLoBar, born: i, endI: i, state: 'active', hp: p.obHP && chartBias[i] === -1 && fvgBearRecent, respected: false };
      active.push(ob);
      obs.push(ob);
      pendLo = NaN;
    }
    while (active.length > p.obMax) active.shift()!.state = 'retired'; // the script stops tracking it; its line stays

    if (last) Object.assign(alerts, { buy: buySig, sell: sellSig, cfL, cfS, otL, otS, obRespBull, obRespBear, obDisBull, obDisBear });
  }

  // Sessions (intraday charts).
  const sessions: CdxSession[] = [];
  if (opts.tfMs < 86_400_000)
    for (const s of p.sessions) {
      if (!s.on) continue;
      let box: CdxSession | undefined;
      let was = false;
      for (let i = 0; i < n; i++) {
        const inS = inSession(b[i].t, s.sess, s.utcOffset);
        if (inS && !was) sessions.push((box = { name: s.name, i0: i, i1: i, hi: h_[i], lo: l_[i] }));
        else if (inS && box) {
          box.i1 = i;
          box.hi = Math.max(box.hi, h_[i]);
          box.lo = Math.min(box.lo, l_[i]);
        }
        was = inS;
      }
    }

  const ote: CdxOte | undefined = otPend && p.mode === 'Signals + OTE' ? { dir: otDir, org: otOrg, orgI: otOrgBar, end: otEnd, endI: otEndBar, level: otEnd - p.oteLvl * (otEnd - otOrg) } : undefined;
  const atrMean = sma(atrR, 100);
  const volR = n ? atrR[n - 1] / atrMean[n - 1] : NaN;
  return {
    dir: eDir,
    atr: atrR,
    markers,
    trades,
    ote,
    obs: obs.slice(-200),
    sessions: sessions.slice(-120),
    rsi: rsiLast(c_),
    volatility: Number.isNaN(volR) ? '—' : volR > 1.25 ? 'High' : volR < 0.8 ? 'Low' : 'Normal',
    alerts,
  };
}

/** One scanner row: what CDX says about an asset right now (last closed bar). */
export interface CdxStatus {
  /** Engine trend now. */
  trend: 1 | -1;
  /** The last signal marker (bars ago from the last closed bar) and its confluence score. */
  last?: { dir: 1 | -1; barsAgo: number; score: number };
  /** The open trade, if any. */
  open?: { dir: 1 | -1; entry: number; stop: number; t1: number; t2: number; r: number; barsIn: number };
  /** The OTE setup waiting for its fill: limit level and its distance from the last close in ATR. */
  ote?: { dir: 1 | -1; level: number; stop: number; target: number; distAtr: number };
  /** Fresh signal, a pending OTE within 1 ATR, or a trade opened within the fresh window. */
  hot: boolean;
  /** Sort key: lower = more actionable. */
  rank: number;
}

export function cdxStatus(res: CdxResult, bars: readonly CdxBar[], recent = 3): CdxStatus {
  const n = bars.length;
  const lastI = n - 1;
  const close = bars[lastI]?.c ?? NaN;
  const atr = res.atr[lastI];
  const m = res.markers[res.markers.length - 1];
  const t = res.trades[res.trades.length - 1];
  const st: CdxStatus = { trend: (res.dir[lastI] || 1) as 1 | -1, hot: false, rank: 1e9 };
  if (m) st.last = { dir: m.dir, barsAgo: lastI - m.i, score: m.checks.score };
  if (t && t.res === undefined) st.open = { dir: t.dir, entry: t.entry, stop: t.stop, t1: t.t1, t2: t.t2, r: t.r, barsIn: lastI - t.i };
  if (res.ote) st.ote = { dir: res.ote.dir, level: res.ote.level, stop: res.ote.org, target: res.ote.end, distAtr: atr > 0 ? Math.abs(close - res.ote.level) / atr : NaN };
  const freshSig = st.last && st.last.barsAgo <= recent;
  const freshTrade = st.open && st.open.barsIn <= recent;
  const nearOte = st.ote && st.ote.distAtr <= 1;
  st.hot = !!(freshSig || freshTrade || nearOte);
  st.rank = freshTrade ? st.open!.barsIn : freshSig ? 10 + st.last!.barsAgo : nearOte ? 100 + st.ote!.distAtr : st.ote ? 200 + Math.min(st.ote.distAtr, 99) : st.open ? 1000 - Math.max(-99, Math.min(99, st.open.r)) : 5000;
  return st;
}

/** The performance panel: closed trades entered at or after `fromT` (the chart's left edge). */
export function cdxStats(trades: readonly CdxTrade[], bars: readonly CdxBar[], fromT: number): { trades: number; wins: number; losses: number; voids: number; winRate: number; avgR: number } {
  let nT = 0, nW = 0, nL = 0, nV = 0, sum = 0;
  for (const t of trades) {
    if (t.res === undefined || bars[t.i].t < fromT) continue;
    nT++;
    sum += t.r;
    if (t.res === 1) nW++;
    else if (t.res === -1) nL++;
    else nV++;
  }
  return { trades: nT, wins: nW, losses: nL, voids: nV, winRate: nW + nL ? (nW * 100) / (nW + nL) : 0, avgR: nT ? sum / nT : 0 };
}
