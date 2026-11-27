/**
 * 1-Minute Heikin-Ashi Doji Scalper (Pack 24 — "The 1 minute scalping strategy", @blissdgl_), the video's six-step
 * checklist exactly (the on-screen rule card + the transcript). Pure, closed bars only, no look-ahead:
 *  1. Chart setup: Heikin-Ashi candles and a 100 EMA (on the HA chart, "EMA 100 close" = the HA close; option: the
 *     real close). HA is computed here from the real OHLC.
 *  2. Market structure: buys only while price is above the 100 EMA, sells only below it.
 *  3. Clean pullback: at least 2 clean opposite-colour HA candles in the pullback direction — clean = no wick on top
 *     for a buy pullback (red candles), no wick on the bottom for a sell pullback (green candles).
 *  4. Entry: a high-volume doji right after the pullback — a small body with wicks on top and bottom; "high volume" =
 *     the doji is bigger than at least one of the last two candles (transcript; the card says "larger or same size as
 *     the last 1–3": a strict mode and the count are options). Enter as soon as it closes.
 *  5. Stop: below the doji's wick for a buy, above it for a sell.
 *  6. Target: 1:1 minimum — set from the drawn entry (the doji's HA close, "I always draw it as if price closed right
 *     here"), while the real fill is the market close (that is where the video's 1.4 average R comes from).
 * Signals use HA values (as the video); fills, stops and targets are scored on real prices.
 */
import { type Orb930Tz, zoneTime } from './orb930';

export interface HdBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface HaCandle {
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface HdParams {
  emaLen: number;
  /** EMA source: 'ha' = the Heikin-Ashi close (the video's EMA on the HA chart), 'real' = the real close. */
  emaSrc: 'ha' | 'real';
  /** Clean pullback: at least `minPull` clean candles (`maxPull` 0 = no maximum). */
  minPull: number;
  maxPull: number;
  /** "No wick": the wick on the clean side may be at most this fraction of the candle's range. */
  wickTol: number;
  /** Doji: body at most this fraction of the range, each wick at least `dojiWick` of it. */
  dojiBody: number;
  dojiWick: number;
  /** High volume: the doji's range vs the last `sizeN` candles — 'any' = bigger than at least one (transcript), 'all' = than all. */
  sizeN: number;
  sizeRule: 'any' | 'all';
  /** Stop beyond the doji's HA wick (as drawn on the HA chart) or its real wick; buffer as a fraction of the doji range. */
  slSrc: 'ha' | 'real';
  slBuf: number;
  /** Reward : risk and what it is measured from: 'drawn' = the doji's HA close (the video), 'real' = the real fill. */
  rr: number;
  tpBase: 'drawn' | 'real';
  /** Skip a signal whose target is closer than this × risk from the real fill (the HA close can sit far from the real one). 0 = the video. */
  minRR: number;
  /** Close after this many bars if neither stop nor target was hit. */
  maxHold: number;
  /** Optional session filter for the doji (New York time): none, NY AM 09:30–11:30, London 03:00–05:00. */
  session: 'any' | 'nyam' | 'london';
  tz: Orb930Tz;
  dirs: 'both' | 'long' | 'short';
}

export const HD_DEFAULTS: HdParams = {
  emaLen: 100,
  emaSrc: 'ha',
  minPull: 2,
  maxPull: 0,
  wickTol: 0.03,
  dojiBody: 0.3,
  dojiWick: 0.1,
  sizeN: 2,
  sizeRule: 'any',
  slSrc: 'ha',
  slBuf: 0,
  rr: 1,
  tpBase: 'drawn',
  minRR: 0,
  maxHold: 60,
  session: 'any',
  tz: 'America/New_York',
  dirs: 'both',
};

/** Heikin-Ashi candles from real OHLC (the standard formula). */
export function heikinAshi(bars: readonly HdBar[]): HaCandle[] {
  const out: HaCandle[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const c = (b.o + b.h + b.l + b.c) / 4;
    const o = i ? (out[i - 1].o + out[i - 1].c) / 2 : (b.o + b.c) / 2;
    out.push({ o, c, h: Math.max(b.h, o, c), l: Math.min(b.l, o, c) });
  }
  return out;
}
export function ema(src: readonly number[], len: number): number[] {
  const a = 2 / (len + 1);
  const out: number[] = [];
  let e = NaN;
  for (let i = 0; i < src.length; i++) {
    e = i === 0 ? src[0] : a * src[i] + (1 - a) * e;
    out.push(e);
  }
  return out;
}

const range = (x: HaCandle) => x.h - x.l;
/** A clean pullback candle for a trade in `dir`: opposite colour with no wick on the side of the trade. */
export function isClean(x: HaCandle, dir: 1 | -1, tol: number): boolean {
  const r = range(x);
  if (r <= 0) return false;
  return dir === 1 ? x.c < x.o && x.h - x.o <= tol * r : x.c > x.o && x.o - x.l <= tol * r;
}
export function isDoji(x: HaCandle, p: Pick<HdParams, 'dojiBody' | 'dojiWick'>): boolean {
  const r = range(x);
  if (r <= 0) return false;
  const top = x.h - Math.max(x.o, x.c);
  const bot = Math.min(x.o, x.c) - x.l;
  return Math.abs(x.c - x.o) <= p.dojiBody * r && top >= p.dojiWick * r && bot >= p.dojiWick * r;
}
/** "High volume": the doji's size against the last `sizeN` candles. */
export function bigEnough(ha: readonly HaCandle[], i: number, p: Pick<HdParams, 'sizeN' | 'sizeRule'>): { ok: boolean; ratio: number } {
  const prev: number[] = [];
  for (let k = 1; k <= p.sizeN && i - k >= 0; k++) prev.push(range(ha[i - k]));
  if (!prev.length) return { ok: false, ratio: NaN };
  const r = range(ha[i]);
  const ok = p.sizeRule === 'all' ? prev.every((x) => r >= x) : prev.some((x) => r >= x);
  return { ok, ratio: r / Math.max(1e-12, Math.min(...prev)) };
}
/** Clean opposite-colour candles ending at bar `end` (inclusive) for a trade in `dir`. */
export function cleanRun(ha: readonly HaCandle[], end: number, dir: 1 | -1, tol: number): number {
  let k = 0;
  while (end - k >= 0 && isClean(ha[end - k], dir, tol)) k++;
  return k;
}

export interface HdTrade {
  dir: 1 | -1;
  /** The doji (signal) bar and the clean pullback before it (first bar, count). */
  i: number;
  pullFrom: number;
  pullN: number;
  /** Doji size against the previous candles (× the smallest of them). */
  size: number;
  /** Real fill (the doji bar's close), the drawn entry (its HA close), stop and target. */
  entry: number;
  drawn: number;
  stop: number;
  target: number;
  exitI?: number;
  r?: number;
  how?: 'target' | 'stop' | 'time';
}
export interface HdResult {
  ha: HaCandle[];
  ema: number[];
  trades: HdTrade[];
}

const inSession = (t: number, p: HdParams) => {
  if (p.session === 'any') return true;
  const m = zoneTime(t, p.tz).min;
  return p.session === 'nyam' ? m >= 570 && m < 690 : m >= 180 && m < 300;
};

export function runHaDoji(bars: readonly HdBar[], p: HdParams = HD_DEFAULTS): HdResult {
  const ha = heikinAshi(bars);
  const e = ema(p.emaSrc === 'ha' ? ha.map((x) => x.c) : bars.map((b) => b.c), p.emaLen);
  const trades: HdTrade[] = [];
  const allow = (d: 1 | -1) => p.dirs === 'both' || (p.dirs === 'long' ? d === 1 : d === -1);
  let open: HdTrade | undefined;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    // Manage the open trade on real prices (stop first when both are inside one candle).
    if (open && i > open.i) {
      const t = open;
      const risk = Math.abs(t.entry - t.stop);
      if (t.dir === 1 ? b.l <= t.stop : b.h >= t.stop) Object.assign(t, { exitI: i, r: -1, how: 'stop' });
      else if (t.dir === 1 ? b.h >= t.target : b.l <= t.target) Object.assign(t, { exitI: i, r: Math.abs(t.target - t.entry) / risk, how: 'target' });
      else if (i - t.i >= p.maxHold) Object.assign(t, { exitI: i, r: ((b.c - t.entry) * t.dir) / risk, how: 'time' });
      if (t.exitI !== undefined) open = undefined;
      continue;
    }
    if (open || i < p.emaLen || i < p.minPull + 1) continue;
    const x = ha[i];
    if (!isDoji(x, p) || !inSession(b.t, p)) continue;
    // Step 2: which side the EMA allows (the HA close on the HA chart, or the real close).
    const px = p.emaSrc === 'ha' ? x.c : b.c;
    const dir: 1 | -1 | 0 = px > e[i] ? 1 : px < e[i] ? -1 : 0;
    if (!dir || !allow(dir)) continue;
    // Step 3: at least `minPull` clean opposite-colour candles directly before the doji.
    const n = cleanRun(ha, i - 1, dir, p.wickTol);
    if (n < p.minPull || (p.maxPull > 0 && n > p.maxPull)) continue;
    // Step 4: high volume (size).
    const sz = bigEnough(ha, i, p);
    if (!sz.ok) continue;
    // Steps 5–6: stop beyond the doji's wick, target 1:1 (from the drawn entry by default).
    const wick = p.slSrc === 'ha' ? (dir === 1 ? x.l : x.h) : dir === 1 ? b.l : b.h;
    const stop = wick - dir * p.slBuf * range(x);
    const entry = b.c;
    const drawn = x.c;
    const base = p.tpBase === 'drawn' ? drawn : entry;
    const target = base + dir * p.rr * Math.abs(base - stop);
    if ((entry - stop) * dir <= 0 || (target - entry) * dir <= 0 || (target - entry) * dir < p.minRR * (entry - stop) * dir) continue;
    open = { dir, i, pullFrom: i - n, pullN: n, size: sz.ratio, entry, drawn, stop, target };
    trades.push(open);
  }
  return { ha, ema: e, trades };
}

// ── The six-step checker for the latest closed candle ──

export interface HdCheck {
  mark: '✓' | '…' | '✗';
  text: string;
}
const fmtN = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());

export function hdChecklist(r: HdResult, bars: readonly HdBar[], p: HdParams): { head: string; stage: number; dir?: 1 | -1; checks: HdCheck[] } {
  const n = bars.length;
  const i = n - 1;
  const c: HdCheck[] = [];
  if (i < p.emaLen) return { head: `HA DOJI SCALPER · needs ${p.emaLen} candles for the EMA`, stage: 0, checks: [{ mark: '…', text: `① Heikin-Ashi + ${p.emaLen} EMA: ${n} of ${p.emaLen} candles loaded` }] };
  const last = r.trades[r.trades.length - 1];
  const live = last && last.exitI === undefined ? last : undefined;
  const x = r.ha[i];
  const px = p.emaSrc === 'ha' ? x.c : bars[i].c;
  const dir: 1 | -1 | 0 = live ? live.dir : px > r.ema[i] ? 1 : px < r.ema[i] ? -1 : 0;
  c.push({ mark: '✓', text: `① Heikin-Ashi candles · ${p.emaLen} EMA ${fmtN(r.ema[i])}` });
  if (!dir) {
    c.push({ mark: '…', text: '② Price on the EMA — no side yet' });
    return { head: 'HA DOJI SCALPER · waiting', stage: 1, checks: c };
  }
  const B = dir === 1;
  c.push({ mark: '✓', text: `② ${B ? 'Above' : 'Below'} the ${p.emaLen} EMA → ${B ? 'BUYS' : 'SELLS'} only` });
  if (live) {
    c.push({ mark: '✓', text: `③ Clean pullback: ${live.pullN} ${B ? 'red' : 'green'} candles with no ${B ? 'top' : 'bottom'} wick` });
    c.push({ mark: '✓', text: `④ High-volume doji (${live.size.toFixed(2)}× the smaller of the last ${p.sizeN}) → ${B ? 'BUY' : 'SELL'} at the close ${fmtN(live.entry)}` });
    c.push({ mark: '✓', text: `⑤ SL ${fmtN(live.stop)} ${B ? 'below' : 'above'} the doji wick` });
    c.push({ mark: '…', text: `⑥ TP ${fmtN(live.target)} (${p.rr}:1 from the drawn entry ${fmtN(live.drawn)}) · in trade` });
    return { head: `HA DOJI SCALPER · ${B ? 'LONG' : 'SHORT'} · in trade`, stage: 5, dir, checks: c };
  }
  // No trade: the pullback so far (ending at the last candle, or before a doji on it).
  const doji = isDoji(x, p);
  const run = cleanRun(r.ha, doji ? i - 1 : i, dir, p.wickTol);
  const pullOk = run >= p.minPull && (p.maxPull <= 0 || run <= p.maxPull);
  c.push({ mark: pullOk ? '✓' : '…', text: `③ Clean pullback: ${run} of ${p.minPull}+ clean ${B ? 'red (no top wick)' : 'green (no bottom wick)'} candles${pullOk ? '' : ' — waiting'}` });
  if (pullOk && doji) {
    const sz = bigEnough(r.ha, i, p);
    c.push({ mark: sz.ok ? '✓' : '✗', text: `④ Doji on the last candle — size ${sz.ratio.toFixed(2)}× ${sz.ok ? '(high volume)' : `(too small: needs ≥ ${p.sizeRule === 'all' ? 'all' : 'one'} of the last ${p.sizeN})`}` });
  } else c.push({ mark: '…', text: `④ ${pullOk ? `Waiting for a high-volume doji (small body, wicks top and bottom, bigger than one of the last ${p.sizeN})` : 'Then a high-volume doji'}` });
  c.push({ mark: '…', text: `⑤ Stop ${B ? 'below' : 'above'} the doji wick · ⑥ target ${p.rr}:1` });
  const done = r.trades.filter((t) => t.exitI !== undefined).slice(-1)[0];
  if (done && i - done.exitI! <= 30) c.push({ mark: (done.r ?? 0) > 0 ? '✓' : '✗', text: `Last trade: ${done.dir === 1 ? 'BUY' : 'SELL'} ${fmtN(done.entry)} → ${done.how === 'target' ? 'TP' : done.how === 'stop' ? 'SL' : 'closed'} ${(done.r ?? 0) >= 0 ? '+' : ''}${(done.r ?? 0).toFixed(2)}R` });
  return { head: `HA DOJI SCALPER · ${B ? 'BUYS' : 'SELLS'} only · step ${pullOk ? 3 : 2}/6`, stage: pullOk ? 3 : 2, dir, checks: c };
}
