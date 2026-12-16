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
    id: 'daily',
    label: 'Daily — tuned (held up out-of-sample)',
    tfMin: 1440,
    p: { entry: 0.45, stopAtr: 1, rr: 3, momLen: 10, useSmt: true, wDollar: 0.2 },
    evidence:
      'Daily 2016–2026. In-sample (to Dec 2023): 73 trades, PF 1.80, +33.2R. Out-of-sample (Dec 2023 → Dec 2026): 31 trades, 55 % win, PF 3.01, +27.7R, max DD 3.0R. All 50 best in-sample sets were profitable out-of-sample (median +0.75R per trade).',
  },
  {
    id: '4h',
    label: '4h — tuned (weak out-of-sample)',
    tfMin: 240,
    p: { entry: 0.55, stopAtr: 1, rr: 3, momLen: 40, useSmt: false, wDollar: 0.2 },
    evidence:
      '4h 2024–2026. In-sample: 35 trades, PF 2.86, +33.8R. Out-of-sample (May → Dec 2026): only 18 trades, 33 % win, PF 1.41, +5.2R. 29 of the 50 best in-sample sets were profitable out-of-sample: the edge shrinks a lot and the sample is small.',
  },
  {
    id: 'original',
    label: 'Original (untuned)',
    tfMin: 0,
    p: { ...GI_ORIGINAL },
    evidence: 'The first version, before tuning. Daily out-of-sample: 27 trades, PF 2.14, +13.1R. 1h out-of-sample: 133 trades, PF 1.14, +9.7R.',
  },
];

/** On 1h and below no tuned set held up out-of-sample. */
export const GI_INTRADAY_NOTE =
  'On 1h bars no tuned setting held up out-of-sample: the best in-sample set (PF 1.79) lost money on the unseen months (PF 0.94), and only 31 of the 50 best were profitable. Prefer the daily (or 4h) chart for this strategy.';

/** Defaults = the daily walk-forward pick. */
export const GI_DEFAULTS: GiParams = { ...GI_ORIGINAL, ...GI_PRESETS[0].p };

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
}

export interface GiStats {
  n: number;
  win: number;
  pf: number;
  avgR: number;
  netR: number;
  maxDdR: number;
}

export interface GiResult {
  points: Array<GiPoint | undefined>;
  trades: GiTrade[];
  stats: GiStats;
  baseline: { trades: GiTrade[]; stats: GiStats };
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

function simulate(g: readonly GBar[], pts: ReadonlyArray<GiPoint | undefined>, at: readonly number[], p: GiParams, smtOn: boolean): GiTrade[] {
  const trades: GiTrade[] = [];
  let open: GiTrade | undefined;
  const costR = (t: GiTrade) => ((p.costPct / 100) * t.entry) / Math.abs(t.entry - t.stop);
  const close = (t: GiTrade, i: number, px: number, outcome: GiTrade['outcome']) => {
    t.exitI = i;
    t.exit = px;
    t.outcome = outcome;
    t.r = (t.dir * (px - t.entry)) / Math.abs(t.entry - t.stop) - costR(t);
    open = undefined;
  };
  for (let i = 1; i < g.length; i++) {
    // Manage the open trade on bar i (entered at an earlier bar's open).
    if (open && i > open.entryI) {
      const t = open;
      const b = g[i];
      const hitStop = t.dir === 1 ? b.l <= t.stop : b.h >= t.stop;
      const hitTgt = t.dir === 1 ? b.h >= t.target : b.l <= t.target;
      if (hitStop) close(t, i, t.dir === 1 ? Math.min(t.stop, b.o) : Math.max(t.stop, b.o), 'loss');
      else if (hitTgt) close(t, i, t.dir === 1 ? Math.max(t.target, b.o) : Math.min(t.target, b.o), 'win');
    }
    if (open && i === open.entryI) {
      // Entry bar: only the stop can be hit (unknown order within the bar).
      const t = open;
      const b = g[i];
      if (t.dir === 1 ? b.l <= t.stop : b.h >= t.stop) close(t, i, t.stop, 'loss');
    }
    const pt = pts[i];
    const prev = pts[i - 1];
    if (!pt || !prev || i + 1 >= g.length) continue;
    if (open) {
      if (Math.sign(pt.composite) === -open.dir && pt.composite !== 0) close(open, i + 1, g[i + 1].o, 'flip');
      else if (i + 1 - open.entryI >= p.maxHold) close(open, i + 1, g[i + 1].o, 'time');
      continue;
    }
    let dir: 0 | 1 | -1 = 0;
    let why = '';
    if (prev.composite <= p.entry && pt.composite > p.entry && pt.trend > 0) (dir = 1), (why = 'composite ↑');
    else if (prev.composite >= -p.entry && pt.composite < -p.entry && pt.trend < 0) (dir = -1), (why = 'composite ↓');
    else if (smtOn && pt.smt === 1 && pt.composite > 0) (dir = 1), (why = 'SMT bull');
    else if (smtOn && pt.smt === -1 && pt.composite < 0) (dir = -1), (why = 'SMT bear');
    if (!dir || !(at[i] > 0)) continue;
    const entry = g[i + 1].o;
    const sd = p.stopAtr * at[i];
    open = { dir, i, entryI: i + 1, entry, stop: entry - dir * sd, target: entry + dir * sd * p.rr, r: 0, outcome: 'open', why };
    trades.push(open);
  }
  if (open) {
    const last = g[g.length - 1];
    open.r = (open.dir * (last.c - open.entry)) / Math.abs(open.entry - open.stop);
  }
  return trades;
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
  const warm = Math.max(p.emaSlow, p.corrLen, 5 * p.momLen, p.smtLook) + 1;
  const points: Array<GiPoint | undefined> = [];
  const basePts: Array<GiPoint | undefined> = [];
  let covered = 0;
  for (let i = 0; i < gold.length; i++) {
    if (s[i] && d[i]) covered++;
    const trend = at[i] > 0 ? Math.tanh((ef[i] - es[i]) / at[i]) : 0;
    basePts.push(i >= warm ? { composite: trend, dollar: 0, silver: 0, ratio: 0, trend, corr: NaN, gsr: NaN, smt: 0 } : undefined);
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
    points.push({ composite, dollar, silver: silverF, ratio, trend, corr, gsr: gsr[i] ?? NaN, smt });
  }
  const trades = simulate(gold, points, at, p, p.useSmt);
  const bt = simulate(gold, basePts, at, p, false);
  return { points, trades, stats: stats(trades), baseline: { trades: bt, stats: stats(bt) }, coverage: gold.length ? covered / gold.length : 0 };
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
  if (/^xyz:/i.test(s)) return ['xyz:DXY'];
  if (/^frx/i.test(s)) return [];
  if (/_/.test(s)) return [];
  return ['DXY', 'xyz:DXY', 'USDX', 'DX', 'UUP'];
}

/** The six DXY component pairs written the way the gold symbol's feed writes pairs. */
export function dxyComponentsFor(goldSym: string): Record<string, string> {
  const s = goldSym.trim();
  const out: Record<string, string> = {};
  for (const k of Object.keys(DXY_WEIGHTS)) {
    const a = k.slice(0, 3);
    const b = k.slice(3);
    out[k] = /^frx/i.test(s) ? `frx${k}` : /_/.test(s) ? `${a}_${b}` : /\//.test(s) ? `${a}/${b}` : k;
  }
  return out;
}

export function isGoldSymbol(sym: string): boolean {
  return /XAU|GOLD|^M?GC|^GLD$|^IAU$/i.test(sym.trim());
}
