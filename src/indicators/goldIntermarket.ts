/**
 * Gold intermarket strategy (pure): trades gold (XAUUSD) from its two main drivers — silver (XAG) and the US dollar
 * index (DXY) — plus gold's own trend.
 *
 * Factors (each in [−1, 1], + = bullish gold), computed only from closed bars up to i (no look-ahead):
 *   • Dollar: −tanh(z/2) of DXY's momentum z-score, weighted by how inverse gold and DXY currently are
 *     (rolling correlation of returns; no weight when the correlation is ≥ 0).
 *   • Silver: tanh(z/2) of silver's momentum z-score (silver is the higher-beta metal and often turns first).
 *   • Ratio: −tanh(z/2) of the gold/silver ratio's momentum (a falling ratio = metals bid broadly).
 *   • Trend: tanh((EMA fast − EMA slow) / ATR) of gold.
 * Composite = weighted mean of the active factors.
 * SMT: gold makes a new N-bar low while silver does not AND DXY does not make a new high (bull); mirrored (bear).
 * Entries (next bar open): the composite crosses ±entry with the trend agreeing, or an SMT with the composite on its
 * side. Stop = ATR × stopAtr, target = R:R × stop; exit early when the composite flips sign or after maxHold bars.
 * A stop and a target on the same bar count as the stop. Costs per round trip are taken off every trade.
 * A gold-only baseline (trend factor alone, no SMT) runs on the same bars, so the intermarket edge is measured, not
 * assumed.
 */

export interface GBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface GiParams {
  emaFast: number;
  emaSlow: number;
  atrLen: number;
  /** Momentum look-back, bars. */
  momLen: number;
  /** Rolling correlation window (gold vs DXY returns), bars. */
  corrLen: number;
  /** New-extreme look-back for SMT, bars. */
  smtLook: number;
  /** Composite threshold for entries (0–1). */
  entry: number;
  stopAtr: number;
  rr: number;
  maxHold: number;
  /** Round-trip cost, % of price. */
  costPct: number;
  useSmt: boolean;
  wDollar: number;
  wSilver: number;
  wRatio: number;
  wTrend: number;
  /** Max bars a peer value may be carried forward when its bar is missing. */
  maxFill: number;
  /**
   * 'blend' = the weighted composite (tuned on daily bars). 'confirm' = gold leads: a gold breakout is taken only when
   * the dollar (and optionally silver) confirm it on the same bar — the intraday model.
   */
  mode: 'blend' | 'confirm';
  /** Confirm: gold closes beyond the high / low of the previous brkLen bars. */
  brkLen: number;
  /** Confirm: return look-back (bars) for the DXY / silver confirmation z-scores. */
  confK: number;
  /** Confirm: trailing window (bars) the z-scores are measured against (past bars only). */
  confWin: number;
  /** Confirm: the confirming move must exceed this many standard deviations. */
  confZ: number;
  /** Confirm: require the dollar to move against gold's direction (falling DXY for longs). */
  confDxy: boolean;
  /** Confirm: require silver to move with gold. */
  confSilver: boolean;
  /** Exit at the next open once DXY turns against the trade (z > 1) and silver diverges (z > 0.5 the other way). */
  earlyExit: boolean;
  /** Move the stop to the entry once the close is 1R in favour. */
  breakEven: boolean;
}

/** The untuned first version (kept as a preset). */
export const GI_ORIGINAL: GiParams = {
  emaFast: 20,
  emaSlow: 50,
  atrLen: 14,
  momLen: 20,
  corrLen: 60,
  smtLook: 20,
  entry: 0.35,
  stopAtr: 1.5,
  rr: 2,
  maxHold: 60,
  costPct: 0.012,
  useSmt: true,
  wDollar: 0.35,
  wSilver: 0.25,
  wRatio: 0.15,
  wTrend: 0.25,
  maxFill: 3,
  mode: 'blend',
  brkLen: 10,
  confK: 8,
  confWin: 200,
  confZ: 1,
  confDxy: true,
  confSilver: false,
  earlyExit: true,
  breakEven: false,
};

export interface GiPreset {
  id: string;
  label: string;
  /** Timeframe (minutes) it was tuned on; 0 = untuned. */
  tfMin: number;
  p: Partial<GiParams>;
  /** Walk-forward evidence: tuned on the first 70 % of the history, scored on the last 30 % the search never saw. */
  evidence: string;
}

/**
 * Tuned on COMEX gold (GC=F), silver (SI=F) and ICE DXY (DX-Y.NYB) history, 0.012 % cost per round trip.
 * Grid of 864 sets (entry × stop ATR × R:R × momentum × SMT × dollar weight), ranked on in-sample avg R × √trades
 * (≥ 30 trades, PF > 1). The out-of-sample figures are what the chosen set did afterwards on unseen data.
 */
export const GI_PRESETS: readonly GiPreset[] = [
  {
    id: '1h-confirm',
    label: '1h — gold breakout, DXY confirms (held up out-of-sample)',
    tfMin: 60,
    p: { mode: 'confirm', brkLen: 10, confK: 8, confWin: 200, confZ: 1, confDxy: true, confSilver: false, earlyExit: true, breakEven: false, stopAtr: 1, rr: 3, maxHold: 48 },
    evidence:
      'Hyperliquid xyz:GOLD, xyz:SILVER and DXY rebuilt from xyz:EUR / JPY / GBP, 1h, May → Dec 2026, this engine, 0.012 % cost. In-sample (first 70 %): 90 trades, PF 1.13, +8.3R. Out-of-sample (last ~2 months, unseen): 38 trades, 42 % win, PF 1.76, +17.2R, max DD 7.3R. The same breakouts with no DXY filter: PF 1.15 out-of-sample; the breakouts the filter turned down: PF 0.94 (they lost). In the search, 27 of the 30 best in-sample settings stayed profitable out-of-sample vs 16 of 30 without the filter. On 15m the same rules: 28 trades out-of-sample, PF 1.85, +14.9R (unfiltered PF 0.87). Break-even stop: smaller drawdown, slightly lower out-of-sample R. Small samples — the in-sample edge was thin.',
  },
  {
    id: 'daily',
    label: 'Daily — tuned (held up out-of-sample)',
    tfMin: 1440,
    p: { mode: 'blend', entry: 0.45, stopAtr: 1, rr: 3, momLen: 10, useSmt: true, wDollar: 0.2, maxHold: 60 },
    evidence:
      'Daily 2016–2026. In-sample (to Dec 2023): 73 trades, PF 1.80, +33.2R. Out-of-sample (Dec 2023 → Dec 2026): 31 trades, 55 % win, PF 3.01, +27.7R, max DD 3.0R. All 50 best in-sample sets were profitable out-of-sample (median +0.75R per trade).',
  },
  {
    id: '4h',
    label: '4h — tuned (weak out-of-sample)',
    tfMin: 240,
    p: { mode: 'blend', entry: 0.55, stopAtr: 1, rr: 3, momLen: 40, useSmt: false, wDollar: 0.2, maxHold: 60 },
    evidence:
      '4h 2024–2026. In-sample: 35 trades, PF 2.86, +33.8R. Out-of-sample (May → Dec 2026): only 18 trades, 33 % win, PF 1.41, +5.2R. 29 of the 50 best in-sample sets were profitable out-of-sample: the edge shrinks a lot and the sample is small.',
  },
  {
    id: 'original',
    label: 'Original (untuned)',
    tfMin: 0,
    p: { ...GI_ORIGINAL, mode: 'blend' },
    evidence: 'The first version, before tuning. Daily out-of-sample: 27 trades, PF 2.14, +13.1R. 1h out-of-sample: 133 trades, PF 1.14, +9.7R.',
  },
];

/** On 1h and below no tuned set held up out-of-sample. */
export const GI_INTRADAY_NOTE =
  'Intraday, use the "1h — gold breakout, DXY confirms" preset. The blend did not hold up on 1h (best in-sample set PF 1.79 → 0.94 out-of-sample). DXY and silver move in the same bar as gold (no lead on 15m / 1h: next-bar correlation ≈ 0), so they confirm a gold move rather than predict it. On 15m the DXY filter helped less (21 of the 30 best in-sample sets profitable out-of-sample, median +0.06R; only 52 days of history).';

/** Defaults = the daily walk-forward pick. */
export const GI_DEFAULTS: GiParams = { ...GI_ORIGINAL, ...GI_PRESETS.find((x) => x.id === 'daily')!.p };
/** The intraday preset (gold breakout confirmed by DXY). */
export const GI_INTRADAY: GiParams = { ...GI_ORIGINAL, ...GI_PRESETS.find((x) => x.id === '1h-confirm')!.p };

export interface GiPoint {
  composite: number;
  dollar: number;
  silver: number;
  ratio: number;
  trend: number;
  /** Rolling correlation of gold and DXY returns. */
  corr: number;
  /** Gold / silver ratio. */
  gsr: number;
  smt: -1 | 0 | 1;
  /** z-score of DXY's confK-bar return vs its trailing confWin window (− = dollar falling = good for gold longs). */
  dxyZ: number;
  /** z-score of silver's confK-bar return. */
  silverZ: number;
  /** Gold closed beyond the brkLen-bar high (1) / low (−1). */
  brk: -1 | 0 | 1;
  /** Direction the dollar / silver filters confirm on this bar (0 = neither side). */
  conf: -1 | 0 | 1;
}

export interface GiTrade {
  dir: 1 | -1;
  /** Signal bar; the entry fills at the next bar's open. */
  i: number;
  entryI: number;
  entry: number;
  stop: number;
  target: number;
  exitI?: number;
  exit?: number;
  r: number;
  outcome: 'win' | 'loss' | 'flip' | 'time' | 'open';
  why: string;
  /** Initial risk (entry − first stop), price units; R is measured in it even after a break-even move. */
  risk?: number;
  /** Best / worst excursion in R while open (MFE ≥ 0, MAE ≤ 0). */
  mfeR?: number;
  maeR?: number;
  /** The stop was moved to break-even. */
  be?: boolean;
}

export interface GiStats {
  n: number;
  win: number;
  pf: number;
  avgR: number;
  netR: number;
  maxDdR: number;
}

/** Deeper statistics on the strategy's trades and the live gold / DXY / silver relationship. */
export interface GiAdvanced {
  /** Standard deviation of trade R. */
  sdR: number;
  /** System quality number: avg R / sd R × √n (Van Tharp; > 2 good, > 3 very good — needs ≥ 30 trades). */
  sqn: number;
  avgBars: number;
  avgMfeR: number;
  avgMaeR: number;
  /** Trades whose MFE reached 1R, and of those the share that still lost (gave the move back). */
  reached1R: number;
  gaveBack: number;
  earlyExits: number;
  earlyExitAvgR: number;
  longs: GiStats;
  shorts: GiStats;
  /** Over the last corrLen bars: correlation and beta of gold's returns on DXY's / silver's. */
  corrDxy: number;
  betaDxy: number;
  corrSilver: number;
  betaSilver: number;
}

export interface GiResult {
  points: Array<GiPoint | undefined>;
  trades: GiTrade[];
  stats: GiStats;
  /** Blend: trend factor only. Confirm: the same gold breakouts with no DXY / silver filter. */
  baseline: { trades: GiTrade[]; stats: GiStats };
  /** Confirm mode: the breakouts the filter turned down, traded anyway — what the filter saved you from. */
  rejected?: { trades: GiTrade[]; stats: GiStats };
  adv: GiAdvanced;
  /** Share of gold bars with both peers aligned. */
  coverage: number;
}

/** Peer closes aligned to the gold bars by timestamp, carried forward up to `maxFill` bars. */
export function alignPeer(gold: readonly GBar[], peer: readonly GBar[], maxFill: number): Array<GBar | undefined> {
  const m = new Map(peer.map((b) => [b.t, b]));
  const out: Array<GBar | undefined> = [];
  let last: GBar | undefined;
  let age = 0;
  for (const g of gold) {
    const p = m.get(g.t);
    if (p) {
      last = p;
      age = 0;
    } else age++;
    out.push(last && age <= maxFill ? (p ?? { t: g.t, o: last.c, h: last.c, l: last.c, c: last.c }) : undefined);
  }
  return out;
}

/** ICE US Dollar Index weights (exponents) of its six component pairs. */
export const DXY_WEIGHTS: Record<string, number> = { EURUSD: -0.576, USDJPY: 0.136, GBPUSD: -0.119, USDCAD: 0.091, USDSEK: 0.042, USDCHF: 0.036 };
export const DXY_CONST = 50.14348112;

/**
 * DXY from its component pairs (ICE formula). With all six it is the index level; with some missing, the available
 * weights are rescaled to sum to the full |weight| total (returns stay DXY-like; the level is then approximate).
 */
export function syntheticDxy(parts: Readonly<Record<string, readonly GBar[]>>, maxFill = 3): { bars: GBar[]; used: string[] } {
  const used = Object.keys(DXY_WEIGHTS).filter((k) => (parts[k]?.length ?? 0) > 0);
  if (!used.length) return { bars: [], used };
  const total = Object.values(DXY_WEIGHTS).reduce((a, w) => a + Math.abs(w), 0);
  const have = used.reduce((a, k) => a + Math.abs(DXY_WEIGHTS[k]), 0);
  const scale = total / have;
  // Union of timestamps of the heaviest component (EURUSD when present), others aligned to it.
  const base = parts[used.reduce((a, k) => (Math.abs(DXY_WEIGHTS[k]) > Math.abs(DXY_WEIGHTS[a]) ? k : a), used[0])]!;
  const al = used.map((k) => alignPeer(base, parts[k]!, maxFill));
  const bars: GBar[] = [];
  const val = (j: number, i: number, f: 'o' | 'h' | 'l' | 'c') => al[j][i]![f];
  for (let i = 0; i < base.length; i++) {
    if (!al.every((a) => a[i] && a[i]!.c > 0)) continue;
    const idx = (f: 'o' | 'c') => DXY_CONST * Math.exp(scale * used.reduce((a, k, j) => a + DXY_WEIGHTS[k] * Math.log(val(j, i, f)), 0));
    const o = idx('o');
    const c = idx('c');
    // Component highs / lows do not happen together: bound the bar by its open / close (no invented extremes).
    bars.push({ t: base[i].t, o, h: Math.max(o, c), l: Math.min(o, c), c });
  }
  return { bars, used };
}

function ema(x: readonly number[], n: number): number[] {
  const a = 2 / (n + 1);
  const out: number[] = [];
  let e = NaN;
  for (const v of x) {
    e = Number.isFinite(e) ? e + a * (v - e) : v;
    out.push(e);
  }
  return out;
}

function atr(b: readonly GBar[], n: number): number[] {
  const out: number[] = [];
  let a = NaN;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    a = Number.isFinite(a) ? a + (tr - a) / n : tr;
    out.push(a);
  }
  return out;
}

/** Momentum z-score: log change over n bars / (s.d. of 1-bar log returns over the last 5n bars × √n). */
function momZ(px: ReadonlyArray<number | undefined>, i: number, n: number): number {
  const a = px[i];
  const b = px[i - n];
  if (!(a! > 0 && b! > 0)) return NaN;
  let s = 0;
  let s2 = 0;
  let k = 0;
  for (let j = Math.max(1, i - 5 * n); j <= i; j++) {
    const p = px[j];
    const q = px[j - 1];
    if (!(p! > 0 && q! > 0)) continue;
    const r = Math.log(p! / q!);
    s += r;
    s2 += r * r;
    k++;
  }
  if (k < n) return NaN;
  const sd = Math.sqrt(Math.max(0, s2 / k - (s / k) ** 2));
  return sd > 0 ? Math.log(a! / b!) / (sd * Math.sqrt(n)) : 0;
}

function corrAt(x: ReadonlyArray<number | undefined>, y: ReadonlyArray<number | undefined>, i: number, n: number): number {
  let k = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let j = Math.max(1, i - n + 1); j <= i; j++) {
    const a = x[j];
    const a0 = x[j - 1];
    const b = y[j];
    const b0 = y[j - 1];
    if (!(a! > 0 && a0! > 0 && b! > 0 && b0! > 0)) continue;
    const u = Math.log(a! / a0!);
    const v = Math.log(b! / b0!);
    k++;
    sx += u;
    sy += v;
    sxx += u * u;
    syy += v * v;
    sxy += u * v;
  }
  if (k < Math.max(10, n / 2)) return NaN;
  const cv = sxy / k - (sx / k) * (sy / k);
  const vx = sxx / k - (sx / k) ** 2;
  const vy = syy / k - (sy / k) ** 2;
  return vx > 0 && vy > 0 ? cv / Math.sqrt(vx * vy) : 0;
}

export function stats(trades: readonly GiTrade[]): GiStats {
  const closed = trades.filter((t) => t.outcome !== 'open');
  const n = closed.length;
  let gp = 0;
  let gl = 0;
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const t of closed) {
    if (t.r > 0) gp += t.r;
    else gl -= t.r;
    eq += t.r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return { n, win: n ? closed.filter((t) => t.r > 0).length / n : NaN, pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN, avgR: n ? eq / n : NaN, netR: eq, maxDdR: dd };
}

interface Rules {
  entry: (i: number) => { dir: 1 | -1; why: string } | undefined;
  /** Close at the next open (outcome 'flip'). */
  exit: (i: number, t: GiTrade) => boolean;
  /** Bars where this is false are skipped for exits and entries (blend: the bar and the one before need a point). */
  ready?: (i: number) => boolean;
}

function simulate(g: readonly GBar[], at: readonly number[], p: GiParams, rules: Rules): GiTrade[] {
  const trades: GiTrade[] = [];
  let open: GiTrade | undefined;
  const risk = (t: GiTrade) => t.risk ?? Math.abs(t.entry - t.stop);
  const costR = (t: GiTrade) => ((p.costPct / 100) * t.entry) / risk(t);
  const close = (t: GiTrade, i: number, px: number, outcome: GiTrade['outcome']) => {
    t.exitI = i;
    t.exit = px;
    t.outcome = outcome;
    t.r = (t.dir * (px - t.entry)) / risk(t) - costR(t);
    open = undefined;
  };
  const excursion = (t: GiTrade, b: GBar) => {
    const rk = risk(t);
    t.mfeR = Math.max(t.mfeR ?? 0, (t.dir * ((t.dir === 1 ? b.h : b.l) - t.entry)) / rk);
    t.maeR = Math.min(t.maeR ?? 0, (t.dir * ((t.dir === 1 ? b.l : b.h) - t.entry)) / rk);
  };
  for (let i = 1; i < g.length; i++) {
    // Manage the open trade on bar i (entered at an earlier bar's open).
    if (open && i > open.entryI) {
      const t = open;
      const b = g[i];
      const hitStop = t.dir === 1 ? b.l <= t.stop : b.h >= t.stop;
      const hitTgt = t.dir === 1 ? b.h >= t.target : b.l <= t.target;
      excursion(t, b);
      if (hitStop) close(t, i, t.dir === 1 ? Math.min(t.stop, b.o) : Math.max(t.stop, b.o), 'loss');
      else if (hitTgt) close(t, i, t.dir === 1 ? Math.max(t.target, b.o) : Math.min(t.target, b.o), 'win');
    }
    if (open && i === open.entryI) {
      // Entry bar: only the stop can be hit (unknown order within the bar).
      const t = open;
      const b = g[i];
      excursion(t, b);
      if (t.dir === 1 ? b.l <= t.stop : b.h >= t.stop) close(t, i, t.stop, 'loss');
    }
    if (open && p.breakEven && !open.be && open.dir * (g[i].c - open.entry) >= risk(open)) {
      open.stop = open.entry;
      open.be = true;
    }
    if (i + 1 >= g.length || (rules.ready && !rules.ready(i))) continue;
    if (open) {
      if (rules.exit(i, open)) close(open, i + 1, g[i + 1].o, 'flip');
      else if (i + 1 - open.entryI >= p.maxHold) close(open, i + 1, g[i + 1].o, 'time');
      continue;
    }
    const sig = rules.entry(i);
    if (!sig || !(at[i] > 0)) continue;
    const entry = g[i + 1].o;
    const sd = p.stopAtr * at[i];
    open = { dir: sig.dir, i, entryI: i + 1, entry, stop: entry - sig.dir * sd, target: entry + sig.dir * sd * p.rr, r: 0, outcome: 'open', why: sig.why, risk: sd, mfeR: 0, maeR: 0 };
    trades.push(open);
  }
  if (open) {
    const last = g[g.length - 1];
    open.r = (open.dir * (last.c - open.entry)) / risk(open);
  }
  return trades;
}

/** Blend rules: composite crosses ±entry with the trend, or an SMT; exit on a composite flip. */
function blendRules(pts: ReadonlyArray<GiPoint | undefined>, p: GiParams, smtOn: boolean): Rules {
  return {
    ready: (i) => !!pts[i] && !!pts[i - 1],
    entry: (i) => {
      const pt = pts[i];
      const prev = pts[i - 1];
      if (!pt || !prev) return undefined;
      if (prev.composite <= p.entry && pt.composite > p.entry && pt.trend > 0) return { dir: 1, why: 'composite ↑' };
      if (prev.composite >= -p.entry && pt.composite < -p.entry && pt.trend < 0) return { dir: -1, why: 'composite ↓' };
      if (smtOn && pt.smt === 1 && pt.composite > 0) return { dir: 1, why: 'SMT bull' };
      if (smtOn && pt.smt === -1 && pt.composite < 0) return { dir: -1, why: 'SMT bear' };
      return undefined;
    },
    exit: (i, t) => {
      const pt = pts[i];
      return !!pt && Math.sign(pt.composite) === -t.dir && pt.composite !== 0;
    },
  };
}

/** Does the dollar / silver filter confirm direction d on point pt? */
function confirms(pt: GiPoint, d: 1 | -1, p: GiParams): boolean {
  const dOk = !p.confDxy || -d * pt.dxyZ > p.confZ;
  const sOk = !p.confSilver || d * pt.silverZ > p.confZ;
  return dOk && sOk;
}

/** Confirm rules: gold breakout, filtered by DXY / silver ('take' = confirmed, 'reject' = turned down, 'all' = no filter). */
function confirmRules(pts: ReadonlyArray<GiPoint | undefined>, p: GiParams, which: 'take' | 'reject' | 'all'): Rules {
  const tag = [p.confDxy && 'DXY', p.confSilver && 'silver'].filter(Boolean).join(' + ') || 'no filter';
  return {
    entry: (i) => {
      const pt = pts[i];
      if (!pt || !pt.brk) return undefined;
      const ok = confirms(pt, pt.brk, p);
      if (which === 'take' && !ok) return undefined;
      if (which === 'reject' && ok) return undefined;
      return { dir: pt.brk, why: `${p.brkLen}-bar ${pt.brk === 1 ? 'high' : 'low'} break${which === 'all' ? '' : ok ? ` · ${tag} confirm` : ` · ${tag} against`}` };
    },
    exit: (i, t) => {
      const pt = pts[i];
      return !!pt && p.earlyExit && t.dir * pt.dxyZ > 1 && -t.dir * pt.silverZ > 0.5;
    },
  };
}

/** z-score of the k-bar log return at i against the k-bar returns of the previous win bars (past only). */
function retZ(px: ReadonlyArray<number | undefined>, i: number, k: number, win: number): number {
  const r = (j: number) => (px[j]! > 0 && px[j - k]! > 0 ? Math.log(px[j]! / px[j - k]!) : NaN);
  const now = r(i);
  if (!Number.isFinite(now)) return NaN;
  let s = 0;
  let s2 = 0;
  let n = 0;
  for (let j = Math.max(k, i - win); j < i; j++) {
    const v = r(j);
    if (!Number.isFinite(v)) continue;
    s += v;
    s2 += v * v;
    n++;
  }
  if (n < win / 2) return NaN;
  const m = s / n;
  const sd = Math.sqrt(Math.max(0, s2 / n - m * m));
  return sd > 0 ? (now - m) / sd : 0;
}

/** Correlation and beta of x's 1-bar returns on y's over the last n bars. */
function relAt(x: ReadonlyArray<number | undefined>, y: ReadonlyArray<number | undefined>, i: number, n: number): { corr: number; beta: number } {
  let k = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let j = Math.max(1, i - n + 1); j <= i; j++) {
    const a = x[j];
    const a0 = x[j - 1];
    const b = y[j];
    const b0 = y[j - 1];
    if (!(a! > 0 && a0! > 0 && b! > 0 && b0! > 0)) continue;
    const u = Math.log(a! / a0!);
    const v = Math.log(b! / b0!);
    k++;
    sx += u;
    sy += v;
    sxx += u * u;
    syy += v * v;
    sxy += u * v;
  }
  if (k < 10) return { corr: NaN, beta: NaN };
  const cv = sxy / k - (sx / k) * (sy / k);
  const vx = sxx / k - (sx / k) ** 2;
  const vy = syy / k - (sy / k) ** 2;
  return { corr: vx > 0 && vy > 0 ? cv / Math.sqrt(vx * vy) : NaN, beta: vy > 0 ? cv / vy : NaN };
}

function advanced(trades: readonly GiTrade[], gc: ReadonlyArray<number | undefined>, dc: ReadonlyArray<number | undefined>, sc: ReadonlyArray<number | undefined>, n: number): GiAdvanced {
  const cl = trades.filter((t) => t.outcome !== 'open');
  const st = stats(cl);
  const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
  const sdR = cl.length > 1 ? Math.sqrt(cl.reduce((s, t) => s + (t.r - st.avgR) ** 2, 0) / (cl.length - 1)) : NaN;
  const r1 = cl.filter((t) => (t.mfeR ?? 0) >= 1);
  const early = cl.filter((t) => t.outcome === 'flip');
  const last = gc.length - 1;
  const rd = relAt(gc, dc, last, n);
  const rs = relAt(gc, sc, last, n);
  return {
    sdR,
    sqn: sdR > 0 ? (st.avgR / sdR) * Math.sqrt(cl.length) : NaN,
    avgBars: mean(cl.map((t) => (t.exitI ?? t.entryI) - t.entryI)),
    avgMfeR: mean(cl.map((t) => t.mfeR ?? 0)),
    avgMaeR: mean(cl.map((t) => t.maeR ?? 0)),
    reached1R: r1.length,
    gaveBack: r1.length ? r1.filter((t) => t.r <= 0).length / r1.length : NaN,
    earlyExits: early.length,
    earlyExitAvgR: mean(early.map((t) => t.r)),
    longs: stats(cl.filter((t) => t.dir === 1)),
    shorts: stats(cl.filter((t) => t.dir === -1)),
    corrDxy: rd.corr,
    betaDxy: rd.beta,
    corrSilver: rs.corr,
    betaSilver: rs.beta,
  };
}

export function runGoldIntermarket(gold: readonly GBar[], silver: readonly GBar[], dxy: readonly GBar[], p: GiParams = GI_DEFAULTS): GiResult {
  const s = alignPeer(gold, silver, p.maxFill);
  const d = alignPeer(gold, dxy, p.maxFill);
  const gc = gold.map((b) => b.c);
  const sc = s.map((b) => b?.c);
  const dc = d.map((b) => b?.c);
  const gsr = gold.map((b, i) => (sc[i]! > 0 ? b.c / sc[i]! : undefined));
  const ef = ema(gc, p.emaFast);
  const es = ema(gc, p.emaSlow);
  const at = atr(gold, p.atrLen);
  const warm = Math.max(p.emaSlow, p.corrLen, 5 * p.momLen, p.smtLook, p.brkLen, p.mode === 'confirm' ? p.confK + Math.ceil(p.confWin / 2) : 0) + 1;
  const points: Array<GiPoint | undefined> = [];
  const basePts: Array<GiPoint | undefined> = [];
  let covered = 0;
  for (let i = 0; i < gold.length; i++) {
    if (s[i] && d[i]) covered++;
    const trend = at[i] > 0 ? Math.tanh((ef[i] - es[i]) / at[i]) : 0;
    basePts.push(i >= warm ? { composite: trend, dollar: 0, silver: 0, ratio: 0, trend, corr: NaN, gsr: NaN, smt: 0, dxyZ: NaN, silverZ: NaN, brk: 0, conf: 0 } : undefined);
    if (i < warm || !s[i] || !d[i]) {
      points.push(undefined);
      continue;
    }
    const corr = corrAt(gc, dc, i, p.corrLen);
    const zd = momZ(dc, i, p.momLen);
    const zs = momZ(sc, i, p.momLen);
    const zr = momZ(gsr, i, p.momLen);
    const act = Number.isFinite(corr) ? Math.min(1, Math.max(0, -corr / 0.5)) : 0;
    const dollar = Number.isFinite(zd) ? -Math.tanh(zd / 2) : 0;
    const silverF = Number.isFinite(zs) ? Math.tanh(zs / 2) : 0;
    const ratio = Number.isFinite(zr) ? -Math.tanh(zr / 2) : 0;
    const wd = p.wDollar * act;
    const wsum = wd + p.wSilver + p.wRatio + p.wTrend;
    const composite = wsum > 0 ? (wd * dollar + p.wSilver * silverF + p.wRatio * ratio + p.wTrend * trend) / wsum : 0;
    // SMT on bar i against the previous smtLook bars.
    let smt: -1 | 0 | 1 = 0;
    let gl = Infinity;
    let gh = -Infinity;
    let sl = Infinity;
    let sh = -Infinity;
    let dl = Infinity;
    let dh = -Infinity;
    let ok = true;
    for (let j = i - p.smtLook; j < i; j++) {
      const sb = s[j];
      const db = d[j];
      if (!sb || !db) {
        ok = false;
        break;
      }
      gl = Math.min(gl, gold[j].l);
      gh = Math.max(gh, gold[j].h);
      sl = Math.min(sl, sb.l);
      sh = Math.max(sh, sb.h);
      dl = Math.min(dl, db.l);
      dh = Math.max(dh, db.h);
    }
    if (ok) {
      if (gold[i].l < gl && s[i]!.l >= sl && d[i]!.h <= dh) smt = 1;
      else if (gold[i].h > gh && s[i]!.h <= sh && d[i]!.l >= dl) smt = -1;
    }
    // Gold breakout and the DXY / silver confirmation z-scores.
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - p.brkLen; j < i; j++) (hi = Math.max(hi, gold[j].h)), (lo = Math.min(lo, gold[j].l));
    const brk: -1 | 0 | 1 = gold[i].c > hi ? 1 : gold[i].c < lo ? -1 : 0;
    const dxyZ = retZ(dc, i, p.confK, p.confWin);
    const silverZ = retZ(sc, i, p.confK, p.confWin);
    const pt: GiPoint = { composite, dollar, silver: silverF, ratio, trend, corr, gsr: gsr[i] ?? NaN, smt, dxyZ, silverZ, brk, conf: 0 };
    pt.conf = Number.isFinite(dxyZ) || Number.isFinite(silverZ) ? (confirms(pt, 1, p) && (p.confDxy || p.confSilver) ? 1 : confirms(pt, -1, p) && (p.confDxy || p.confSilver) ? -1 : 0) : 0;
    points.push(pt);
  }
  const confirm = p.mode === 'confirm';
  const trades = simulate(gold, at, p, confirm ? confirmRules(points, p, 'take') : blendRules(points, p, p.useSmt));
  const bt = simulate(gold, at, p, confirm ? confirmRules(points, p, 'all') : blendRules(basePts, p, false));
  const rj = confirm ? simulate(gold, at, p, confirmRules(points, p, 'reject')) : undefined;
  return {
    points,
    trades,
    stats: stats(trades),
    baseline: { trades: bt, stats: stats(bt) },
    rejected: rj && { trades: rj, stats: stats(rj) },
    adv: advanced(trades, gc, dc, sc, p.corrLen),
    coverage: gold.length ? covered / gold.length : 0,
  };
}

/** Peer symbol guesses for a gold chart symbol on its own feed (first that has history wins). */
export function silverFor(goldSym: string): string[] {
  const s = goldSym.trim();
  const out = new Set<string>();
  const rep: Array<[RegExp, string]> = [
    [/XAU/i, 'XAG'],
    [/GOLD/i, 'SILVER'],
    [/^MGC/i, 'SIL'],
    [/^GC/i, 'SI'],
    [/^GLD$/i, 'SLV'],
    [/^IAU$/i, 'SLV'],
  ];
  for (const [re, to] of rep) if (re.test(s)) out.add(s.replace(re, (m) => (m === m.toLowerCase() ? to.toLowerCase() : to)));
  return [...out];
}

/** DXY candidates on the same feed: the index itself, its future and ETF proxy. */
export function dxyFor(goldSym: string): string[] {
  const s = goldSym.trim();
  // xyz:DXY is delisted on Hyperliquid (no candles): kept in case it trades again; the mount then falls back.
  if (/^xyz:/i.test(s)) return ['xyz:DXY'];
  if (/^frx/i.test(s)) return [];
  // Weltrade symbols carry an account suffix (_r raw spread, .c cent, _i pro).
  const wt = /(_r|\.c|_i)$/i.exec(s);
  if (wt) return [`DXYUSD${wt[1]}`];
  if (/_/.test(s)) return [];
  return ['DXY', 'xyz:DXY', 'USDX', 'DX', 'UUP'];
}

/** The six DXY component pairs written the way the gold symbol's feed writes pairs. */
export function dxyComponentsFor(goldSym: string): Record<string, string> {
  const s = goldSym.trim();
  // Hyperliquid HIP-3 (xyz:) lists xyz:DXY without candle history, but has the three biggest DXY components
  // (83 % of the index weight): xyz:EUR = EURUSD, xyz:JPY = USDJPY, xyz:GBP = GBPUSD.
  if (/^xyz:/i.test(s)) return { EURUSD: 'xyz:EUR', USDJPY: 'xyz:JPY', GBPUSD: 'xyz:GBP' };
  const out: Record<string, string> = {};
  const wt = /(_r|\.c|_i)$/i.exec(s);
  for (const k of Object.keys(DXY_WEIGHTS)) {
    const a = k.slice(0, 3);
    const b = k.slice(3);
    out[k] = wt ? `${k}${wt[1]}` : /^frx/i.test(s) ? `frx${k}` : /_/.test(s) ? `${a}_${b}` : /\//.test(s) ? `${a}/${b}` : k;
  }
  return out;
}

export function isGoldSymbol(sym: string): boolean {
  return /XAU|GOLD|^M?GC|^GLD$|^IAU$/i.test(sym.trim());
}
