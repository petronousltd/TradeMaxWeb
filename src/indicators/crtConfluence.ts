/**
 * CRT Confluence: Candle Range Theory filtered by a Wyckoff-phase (AMD) context, the session killzones and the key
 * levels where a sweep lands, scored 0–100. A clean-room build of the method taught for Candle Range Theory
 * (a 3-candle range → sweep → return model, read through Wyckoff Accumulation–Manipulation–Distribution); no vendor
 * code or name. Pure, DOM-free, closed-bars-only and causal (a signal at bar i uses no bar after i; the exit may look
 * ahead). The chart layer (src/ui/crtConfluenceMount.ts), the scanner and the Report use it. Nothing is traded.
 *
 *  1. CRT on a reference timeframe (the closed higher candles passed in): mother candle C1 is the range — its high is
 *     CRH, its low CRL. The next candle C2 sweeps one extreme of C1 (takes CRL below for a bullish setup, or CRH above
 *     for bearish) and CLOSES BACK INSIDE C1's range; that close confirms it. A C2 that swept both sides is skipped.
 *     This is the Wyckoff cycle in miniature: C1 is accumulation (Phase B), the sweep is the manipulation / spring or
 *     upthrust (Phase C), the drive to the opposite extreme is distribution (Phase D). Detection and the levels reuse
 *     src/indicators/crt.ts (crtOf).
 *  2. Levels: entry at C2's close; stop below the sweep low ∓ slBufAtr × ATR (reference); the primary target is the
 *     opposite extreme of the range, CRH (bull) / CRL (bear), with intermediate targets at 50 % and tp2Lvl × the range.
 *  3. Three confluence filters, each a toggle and a weighted score factor (0–1):
 *     - Wyckoff-phase bias: a two-EMA cloud on the reference candles. A bullish CRT is taken only in a bullish context
 *       (fast EMA above slow, close above the slow EMA), bearish mirrored, when the bias gate is on.
 *     - Killzones: the session windows (converted from CET to UTC with cetOffset) where the manipulation is most likely
 *       — London Open 08:00–09:00, London 09:00–12:00, NY Open 14:30–15:30, NY 15:30–17:00, London Close 17:00–18:00;
 *       the 12:00–14:00 lunch is avoided. A toggle that scores by the overlap of the sweep candle with a window; it only
 *       hard-rejects outside the windows when "strict" is set.
 *     - Key levels: the sweep lands at a level — the prior day or prior week high / low, or a recent reference swing.
 *       Scored by how close the sweep is to the nearest level; hard-rejects only when "strict" is set.
 *  4. Score = the weighted average of range quality, sweep cleanliness (how far C2 closed back inside), Wyckoff
 *     agreement, in-killzone and at-key-level, 0–100. A setup must reach minScore and the minimum reward : risk to CRH.
 *  5. Tracking: the trade is entered at the close of the reference candle's last chart bar and followed forward on the
 *     chart's candles (so the fill and exit land on real chart bars) to the stop or a target.
 */
import { type Bar, followTrade } from './barTools';
import { crtOf, type CrtBar, CRT_DEFAULTS, type CrtParams } from './crt';
import { atr, ema } from './library';
import { TF_WEEK, tfBucketStart } from '../core/timeframes';

export type Side = 'both' | 'long' | 'short';

export interface CrtConfParams {
  /** Reference timeframe (ms): C1 / C2 are candles of this size. */
  refTf: number;
  /** Stop beyond the sweep extreme, × ATR (reference). */
  slBufAtr: number;
  /** TP2 as a fraction of the range (TP1 is fixed at 0.5, TP3 is the opposite extreme). */
  tp2Lvl: number;
  // ── CRT quality ──
  useQuality: boolean;
  /** C1 range ≥ this × ATR (reference). */
  minRangeAtr: number;
  /** Sweep depth beyond C1 ≤ this × the range. */
  maxSweep: number;
  /** C2 closes back inside by ≥ this × the range. */
  minCloseBack: number;
  // ── Wyckoff-phase bias ──
  useBias: boolean;
  biasFast: number;
  biasSlow: number;
  // ── Killzones ──
  useKill: boolean;
  killStrict: boolean;
  /** Minutes to add to UTC to reach the killzone clock (CET ≈ 60). */
  cetOffset: number;
  // ── Key levels ──
  useKey: boolean;
  keyStrict: boolean;
  /** The sweep is "at" a level within this × ATR (reference). */
  keyTolAtr: number;
  /** Swing pivot length on the reference candles. */
  keyPivot: number;
  // ── Trade & score ──
  side: Side;
  /** Least reward : risk to the primary target (CRH / CRL). */
  minRr: number;
  minScore: number;
  wRange: number;
  wSweep: number;
  wBias: number;
  wKill: number;
  wKey: number;
}

export const CRTC_DEFAULTS: CrtConfParams = {
  refTf: 3_600_000,
  slBufAtr: 0.05,
  tp2Lvl: 0.9,
  useQuality: true,
  minRangeAtr: 0.5,
  maxSweep: 0.75,
  minCloseBack: 0.1,
  useBias: true,
  biasFast: 20,
  biasSlow: 50,
  useKill: true,
  killStrict: false,
  cetOffset: 60,
  useKey: true,
  keyStrict: false,
  keyTolAtr: 0.75,
  keyPivot: 5,
  side: 'both',
  minRr: 1.5,
  minScore: 45,
  wRange: 15,
  wSweep: 20,
  wBias: 25,
  wKill: 20,
  wKey: 20,
};

export interface CrtConfSetup {
  dir: 1 | -1;
  /** C1 / C2 open times, and C2's close (the confirmation). */
  t1: number;
  t2: number;
  tConf: number;
  crh: number;
  crl: number;
  /** The sweep extreme (the manipulation) and C2's close. */
  sweep: number;
  c2c: number;
  entry: number;
  stop: number;
  tp1: number;
  tp2: number;
  tp3: number;
  rr: number;
  score: number;
  // confluence read-outs
  biasDir: 1 | -1 | 0;
  biasOk: boolean;
  inKill: boolean;
  killFrac: number;
  atKey: boolean;
  keyDist: number;
  keyLevel?: number;
  // chart mapping (indices into the chart bars)
  /** First chart bar of C1 (box start). */
  iC1: number;
  /** Entry bar: the chart bar whose close is C2's close. */
  i: number;
  // trade outcome (followed on the chart bars; undefined while open)
  exitI?: number;
  win?: boolean;
  r?: number;
  /** Highest target reached before the stop (0 none … 3 = CRH/CRL). */
  reached: number;
  slI?: number;
  tp1I?: number;
  tp2I?: number;
  tp3I?: number;
}

export interface CrtConfResult {
  /** Confirmed setups that passed every gate (one trade each), oldest first. */
  setups: CrtConfSetup[];
  /** Confirmed CRTs rejected by a gate (for the dashboard's "last look"); not traded. */
  rejected: CrtConfSetup[];
  wins: number;
  losses: number;
  /** Bias at the last reference candle, for the dashboard. */
  biasNow: 1 | -1 | 0;
  /** The newest setup (passed or rejected), for the dashboard. */
  last?: CrtConfSetup;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
const DAYMS = 86_400_000;

/** Killzone windows in killzone-clock minutes since midnight (CET): overlap scores, the lunch is a no-go. */
const KILLZONES: ReadonlyArray<readonly [number, number]> = [
  [8 * 60, 9 * 60], // London Open
  [9 * 60, 12 * 60], // London
  [14 * 60 + 30, 15 * 60 + 30], // NY Open
  [15 * 60 + 30, 17 * 60], // NY
  [17 * 60, 18 * 60], // London Close
];

/** ATR (14) over the reference candles. */
function refAtr(b: readonly CrtBar[]): number[] {
  return atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
}

/** Share of the candle [t, t + dur) that overlaps any killzone window, on the killzone clock. */
function killOverlap(t: number, dur: number, offsetMin: number): number {
  const base = (((t + offsetMin * 60_000) % DAYMS) + DAYMS) % DAYMS;
  const m0 = base / 60_000;
  const m1 = m0 + dur / 60_000;
  let best = 0;
  // Compare against windows on this day and the next (the candle may cross midnight).
  for (const shift of [0, 24 * 60]) {
    for (const [a, b] of KILLZONES) {
      const lo = a + shift, hi = b + shift;
      const ov = Math.min(m1, hi) - Math.max(m0, lo);
      if (ov > best) best = ov;
    }
  }
  return clamp01(best / (dur / 60_000));
}

/** The swing pivot confirmed at index i on `v` (len bars each side), or NaN. dir 1 = high, −1 = low. */
function pivot(v: readonly number[], i: number, len: number, dir: 1 | -1): number {
  const m = i - len;
  if (m < len) return NaN;
  for (let k = 1; k <= len; k++) if (v[m + k] * dir >= v[m] * dir) return NaN;
  for (let k = 1; k <= len; k++) if (v[m - k] * dir > v[m] * dir) return NaN;
  return v[m];
}

/**
 * `bars` = the chart's candles; `p` the settings; `chartTf` their size (ms); `ref` the closed reference-timeframe
 * candles (from the chart's higher-candle mechanism). Returns the confirmed, filtered CRTs as trades followed on the
 * chart's candles.
 */
export function runCrtConfluence(bars: readonly Bar[], p: CrtConfParams, chartTf: number, ref: readonly CrtBar[]): CrtConfResult {
  const res: CrtConfResult = { setups: [], rejected: [], wins: 0, losses: 0, biasNow: 0 };
  const refTf = p.refTf;
  if (ref.length < 3 || bars.length < 2 || !(refTf > 0) || !(chartTf > 0)) return res;

  const A = refAtr(ref);
  const close = ref.map((x) => x.c);
  const maFast = ema(close, Math.max(1, Math.round(p.biasFast)));
  const maSlow = ema(close, Math.max(1, Math.round(p.biasSlow)));
  const high = ref.map((x) => x.h), low = ref.map((x) => x.l);
  const keyLen = Math.max(1, Math.round(p.keyPivot));
  const pivHi = ref.map((_, i) => pivot(high, i, keyLen, 1));
  const pivLo = ref.map((_, i) => pivot(low, i, keyLen, -1));

  // Prior completed day / week high-low, known at each reference candle (causal).
  const pDayHi: number[] = [], pDayLo: number[] = [], pWeekHi: number[] = [], pWeekLo: number[] = [];
  let dayKey = NaN, weekKey = NaN, dHi = -Infinity, dLo = Infinity, wHi = -Infinity, wLo = Infinity;
  let pdHi = NaN, pdLo = NaN, pwHi = NaN, pwLo = NaN;
  for (let k = 0; k < ref.length; k++) {
    const dk = Math.floor(ref[k].t / DAYMS);
    if (dk !== dayKey) {
      if (!Number.isNaN(dayKey)) { pdHi = dHi; pdLo = dLo; }
      dayKey = dk; dHi = ref[k].h; dLo = ref[k].l;
    } else { dHi = Math.max(dHi, ref[k].h); dLo = Math.min(dLo, ref[k].l); }
    const wk = tfBucketStart(ref[k].t, TF_WEEK);
    if (wk !== weekKey) {
      if (!Number.isNaN(weekKey)) { pwHi = wHi; pwLo = wLo; }
      weekKey = wk; wHi = ref[k].h; wLo = ref[k].l;
    } else { wHi = Math.max(wHi, ref[k].h); wLo = Math.min(wLo, ref[k].l); }
    pDayHi[k] = pdHi; pDayLo[k] = pdLo; pWeekHi[k] = pwHi; pWeekLo[k] = pwLo;
  }

  const crtP: CrtParams = { ...CRT_DEFAULTS, quality: p.useQuality, qMinRangeAtr: p.minRangeAtr, qMaxSweep: p.maxSweep, qMinCloseBack: p.minCloseBack, qCloseHalf: false, tp2Lvl: p.tp2Lvl, slBufAtr: p.slBufAtr };

  // Chart bar open time → index (bars are contiguous on their timeframe).
  const at = new Map<number, number>();
  for (let i = 0; i < bars.length; i++) at.set(bars[i].t, i);
  const first = bars[0].t, lastClose = bars[bars.length - 1].t + chartTf;

  const wSum = p.wRange + p.wSweep + p.wBias + p.wKill + p.wKey;

  for (let k = 1; k < ref.length; k++) {
    const s = crtOf(ref[k - 1], ref[k], refTf, A[k - 1], crtP);
    if (!s) continue;
    const dir = s.dir, c2 = ref[k], c1 = ref[k - 1];
    const tConf = s.tConf; // c2.t + refTf
    if (tConf < first || tConf > lastClose) continue; // outside the chart's history
    const iEntry = at.get(tConf - chartTf);
    if (iEntry === undefined) continue; // no chart bar closes exactly here
    const a = A[k] > 0 ? A[k] : A[k - 1];
    const range = s.crh - s.crl;

    // Bias (Wyckoff phase context) on the reference cloud at C2.
    const biasDir: 1 | -1 | 0 = Number.isFinite(maFast[k]) && Number.isFinite(maSlow[k])
      ? (maFast[k] > maSlow[k] && c2.c > maSlow[k] ? 1 : maFast[k] < maSlow[k] && c2.c < maSlow[k] ? -1 : 0)
      : 0;
    const biasOk = biasDir === dir;

    // Killzone of the sweep candle.
    const killFrac = killOverlap(c2.t, refTf, p.cetOffset);
    const inKill = killFrac > 0;

    // Key level nearest the sweep.
    let keyDist = Infinity, keyLevel: number | undefined;
    const consider = (lvl: number) => {
      if (!Number.isFinite(lvl)) return;
      const d = Math.abs(s.sweep - lvl);
      if (d < keyDist) { keyDist = d; keyLevel = lvl; }
    };
    consider(pDayHi[k]); consider(pDayLo[k]); consider(pWeekHi[k]); consider(pWeekLo[k]);
    for (let j = Math.max(keyLen, k - 60); j <= k; j++) { consider(pivHi[j]); consider(pivLo[j]); }
    const atKey = Number.isFinite(keyDist) && keyDist <= p.keyTolAtr * a;

    // Score factors.
    const fRange = clamp01((a > 0 ? range / a : 0) / 2.5);
    const closeBackFrac = range > 0 ? (dir === 1 ? s.c2c - s.crl : s.crh - s.c2c) / range : 0;
    const fSweep = clamp01(closeBackFrac / 0.5);
    const fBias = p.useBias ? (biasOk ? clamp01(a > 0 ? Math.abs(c2.c - maSlow[k]) / a : 0) : 0) : 0.5;
    const fKill = p.useKill ? killFrac : 0.5;
    const fKey = p.useKey ? (Number.isFinite(keyDist) ? clamp01(1 - keyDist / Math.max(1e-9, p.keyTolAtr * a)) : 0) : 0.5;
    const score = wSum > 0 ? (100 * (p.wRange * fRange + p.wSweep * fSweep + p.wBias * fBias + p.wKill * fKill + p.wKey * fKey)) / wSum : 0;

    const entry = bars[iEntry].c;
    const stop = s.sl;
    const risk = (entry - stop) * dir;
    const rr = risk > 0 ? ((s.tp3 - entry) * dir) / risk : 0;
    const iC1 = at.get(c1.t) ?? iEntry;

    const setup: CrtConfSetup = {
      dir, t1: c1.t, t2: c2.t, tConf, crh: s.crh, crl: s.crl, sweep: s.sweep, c2c: s.c2c,
      entry, stop, tp1: s.tp1, tp2: s.tp2, tp3: s.tp3, rr, score,
      biasDir, biasOk, inKill, killFrac, atKey, keyDist: Number.isFinite(keyDist) ? keyDist : NaN, keyLevel,
      iC1, i: iEntry, reached: 0,
    };

    // Gates.
    const sideOk = p.side === 'both' || (p.side === 'long' && dir === 1) || (p.side === 'short' && dir === -1);
    const pass = sideOk && risk > 0 && rr >= p.minRr && score >= p.minScore
      && (!p.useBias || biasOk) && (!p.killStrict || inKill) && (!p.keyStrict || atKey);
    if (!pass) { res.rejected.push(setup); continue; }

    const ex = followTrade(bars, iEntry, dir, entry, stop, s.tp3);
    if (ex.exitI !== undefined) {
      setup.exitI = ex.exitI; setup.win = ex.win; setup.r = ex.r;
      ex.win ? res.wins++ : res.losses++;
      // Which targets / the stop were reached, and where.
      for (let m = iEntry + 1; m <= ex.exitI; m++) {
        const b = bars[m];
        if (setup.slI === undefined && (dir === 1 ? b.l <= stop : b.h >= stop)) setup.slI = m;
        if (setup.tp1I === undefined && (dir === 1 ? b.h >= s.tp1 : b.l <= s.tp1)) { setup.tp1I = m; setup.reached = Math.max(setup.reached, 1); }
        if (setup.tp2I === undefined && (dir === 1 ? b.h >= s.tp2 : b.l <= s.tp2)) { setup.tp2I = m; setup.reached = Math.max(setup.reached, 2); }
        if (setup.tp3I === undefined && (dir === 1 ? b.h >= s.tp3 : b.l <= s.tp3)) { setup.tp3I = m; setup.reached = Math.max(setup.reached, 3); }
        if (setup.slI === m) break; // the stop ends the trade
      }
    }
    res.setups.push(setup);
  }

  res.biasNow = Number.isFinite(maFast[ref.length - 1]) && Number.isFinite(maSlow[ref.length - 1])
    ? (maFast[ref.length - 1] > maSlow[ref.length - 1] ? 1 : maFast[ref.length - 1] < maSlow[ref.length - 1] ? -1 : 0)
    : 0;
  const all = [...res.setups, ...res.rejected].sort((x, y) => y.tConf - x.tConf);
  res.last = all[0];
  return res;
}
