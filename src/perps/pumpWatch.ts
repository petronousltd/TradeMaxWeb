/**
 * Perps move watch: early pump / "preparing to pump" and early dump / "preparing to fall" signals for a perpetual
 * market from 1 h candles, open-interest snapshots and funding. Pure; no network. Signals, not predictions: each label
 * carries the facts that triggered it.
 *
 *  - volRatio   last 3 h volume ÷ the average 3 h volume of the prior 48 h.
 *  - squeeze    Bollinger(20, 2) width now, as a percentile of the last 72 widths (low = coiled / compressed).
 *  - breakout   last close above the highest high of the prior 24 h; breakdown: below the lowest low.
 *  - ret1h / ret4h price change.
 *  - oiChg      open-interest change (contracts) since the first snapshot in `oi` (positions being built).
 *  - lean       last close vs the mean close of the last 24 h, plus funding: shorts paying (funding ≤ 0) into a rise
 *               is squeeze fuel; longs paying heavily (≥ 0.005 %/h ≈ 44 % APR) into a drop is long-liquidation fuel.
 *
 * A compressed range, rising volume or OI building while price is flat can break either way, so a "preparing" label
 * needs at least two of those set-up conditions (fuel counts as one) AND a lean in that direction.
 *  🚀 pumping       breakout and volRatio ≥ 2, or ret4h ≥ +8 % with volRatio ≥ 1.5.
 *  📉 dumping       breakdown and volRatio ≥ 2, or ret4h ≤ −8 % with volRatio ≥ 1.5.
 *  🔥 preparing     set-up + upward lean.
 *  ⚠ weakening     set-up + downward lean ("preparing to fall").
 */

export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface OiPoint {
  at: number;
  oi: number;
}

export type MoveLabel = 'pumping' | 'preparing' | 'dumping' | 'weakening' | 'none';
/** @deprecated name kept for callers: same as MoveLabel. */
export type PumpLabel = MoveLabel;

export interface PumpSignal {
  label: MoveLabel;
  /** 0–100 strength of the label's conditions (0 for 'none'). */
  score: number;
  volRatio: number;
  squeezePct: number;
  breakout: boolean;
  breakdown: boolean;
  ret1h: number;
  ret4h: number;
  oiChg: number;
  shortFuel: boolean;
  longFuel: boolean;
  /** +1 up, −1 down, 0 none. */
  lean: number;
  reasons: string[];
}

export const LONG_FUEL_H = 0.00005;

const sum = (xs: readonly number[]) => xs.reduce((s, x) => s + x, 0);

function bbWidths(closes: readonly number[], n = 20): number[] {
  const out: number[] = [];
  for (let i = n - 1; i < closes.length; i++) {
    const w = closes.slice(i - n + 1, i + 1);
    const m = sum(w) / n;
    const sd = Math.sqrt(sum(w.map((x) => (x - m) ** 2)) / n);
    out.push(m > 0 ? (4 * sd) / m : NaN);
  }
  return out;
}

const pctTxt = (x: number) => `${(x * 100).toFixed(1)} %`;

/** `bars` oldest → newest, hourly; ≥ 72 for every signal (fewer → the missing signals stay neutral). */
export function pumpSignal(bars: readonly Candle[], oi: readonly OiPoint[] = [], fundingH = 0): PumpSignal {
  const n = bars.length;
  const c = bars.map((b) => b.c);
  const last = c[n - 1] ?? NaN;
  const ret = (k: number) => (n > k && c[n - 1 - k] > 0 ? last / c[n - 1 - k] - 1 : 0);
  const ret1h = ret(1);
  const ret4h = ret(4);
  const v3 = sum(bars.slice(-3).map((b) => b.v));
  const prior = bars.slice(-51, -3).map((b) => b.v);
  const volRatio = prior.length >= 12 ? v3 / ((sum(prior) / prior.length) * 3 || NaN) : NaN;
  const widths = bbWidths(c).slice(-72).filter(Number.isFinite);
  const wNow = widths[widths.length - 1];
  const squeezePct = widths.length >= 30 ? widths.filter((w) => w <= wNow).length / widths.length : NaN;
  const win = bars.slice(-25, -1);
  const breakout = n >= 25 && last > Math.max(...win.map((b) => b.h));
  const breakdown = n >= 25 && last < Math.min(...win.map((b) => b.l));
  const oiChg = oi.length >= 2 && oi[0].oi > 0 ? oi[oi.length - 1].oi / oi[0].oi - 1 : 0;
  const shortFuel = fundingH <= 0 && ret4h > 0.01;
  const longFuel = fundingH >= LONG_FUEL_H && ret4h < -0.01;
  const mean24 = n >= 24 ? sum(c.slice(-24)) / 24 : NaN;
  const lean = shortFuel ? 1 : longFuel ? -1 : !(mean24 > 0) ? 0 : last > mean24 * 1.005 ? 1 : last < mean24 * 0.995 ? -1 : 0;

  const pumping = (breakout && volRatio >= 2) || (ret4h >= 0.08 && volRatio >= 1.5);
  const dumping = (breakdown && volRatio >= 2) || (ret4h <= -0.08 && volRatio >= 1.5);
  const setup = { squeeze: squeezePct <= 0.2, vol: volRatio >= 1.3, oiBuild: oiChg >= 0.05 && Math.abs(ret4h) < 0.03, fuel: shortFuel || longFuel };
  const hits = Object.values(setup).filter(Boolean).length;

  const reasons: string[] = [];
  if (breakout) reasons.push('broke the 24 h high');
  if (breakdown) reasons.push('broke the 24 h low');
  if (volRatio >= 1.3) reasons.push(`volume ${volRatio.toFixed(1)}× normal`);
  if (Math.abs(ret4h) >= 0.03) reasons.push(`${ret4h > 0 ? '+' : '−'}${pctTxt(Math.abs(ret4h))} in 4 h`);
  if (setup.squeeze) reasons.push(`range compressed (band width at the ${Math.round(squeezePct * 100)}th percentile of 72 h)`);
  if (setup.oiBuild) reasons.push(`open interest +${pctTxt(oiChg)} while price is flat`);
  else if (Math.abs(oiChg) >= 0.05) reasons.push(`open interest ${oiChg > 0 ? '+' : '−'}${pctTxt(Math.abs(oiChg))}`);
  if (shortFuel) reasons.push('funding ≤ 0 while price rises (shorts paying, squeeze fuel)');
  if (longFuel) reasons.push(`longs paying ${pctTxt(fundingH * 24 * 365)} APR funding while price drops (long-liquidation fuel)`);
  if (lean && !shortFuel && !longFuel) reasons.push(`price ${lean > 0 ? 'above' : 'below'} its 24 h average`);

  const label: MoveLabel = pumping && !dumping ? 'pumping' : dumping && !pumping ? 'dumping' : hits >= 2 && lean > 0 ? 'preparing' : hits >= 2 && lean < 0 ? 'weakening' : 'none';
  const volPts = Math.min(15, Math.max(0, (volRatio - 1) * 10) || 0);
  const score =
    label === 'none'
      ? 0
      : Math.round(Math.min(100, (label === 'pumping' || label === 'dumping' ? 50 : 0) + hits * 12.5 + ((label === 'pumping' && breakout) || (label === 'dumping' && breakdown) ? 10 : 0) + volPts));
  return { label, score, volRatio, squeezePct, breakout, breakdown, ret1h, ret4h, oiChg, shortFuel, longFuel, lean, reasons };
}

export interface LabelRecord {
  /** Signals counted (a label repeating on consecutive bars counts once, at its first bar). */
  n: number;
  /** Share followed by a move in the label's direction over the next `fwd` bars. */
  hit: number;
  /** Mean forward return (signed, not direction-adjusted). */
  avgFwd: number;
}

export interface TrackRecord {
  fwd: number;
  labels: Record<Exclude<MoveLabel, 'none'>, LabelRecord>;
  /** Every bar: share up over the next `fwd` bars, and the mean forward return (the no-skill baseline). */
  base: { n: number; up: number; avgFwd: number };
}

type Acc = { n: number; hit: number; sum: number };
const acc = (): Acc => ({ n: 0, hit: 0, sum: 0 });

/** Running tally for `replay`; merge several markets by passing the same tally. */
export function newTally(): { labels: Record<Exclude<MoveLabel, 'none'>, Acc>; base: Acc } {
  return { labels: { pumping: acc(), preparing: acc(), dumping: acc(), weakening: acc() }, base: acc() };
}

/**
 * Walk-forward replay: at each bar the signal sees only the 96 bars up to it (no look-ahead); the result is the
 * close `fwd` bars later. Open interest is not replayed (no history from the venue): OI-based set-ups only count live.
 * Funding is taken as `fundingH` throughout (current rate), so funding fuel is approximate in the replay.
 */
export function replay(bars: readonly Candle[], fwd = 12, fundingH = 0, tally = newTally()): typeof tally {
  let prev: MoveLabel = 'none';
  for (let i = 96; i + fwd < bars.length; i++) {
    const win = bars.slice(i - 95, i + 1);
    const r = bars[i + fwd].c / bars[i].c - 1;
    if (!Number.isFinite(r)) continue;
    tally.base.n++;
    tally.base.sum += r;
    if (r > 0) tally.base.hit++;
    const l = pumpSignal(win, [], fundingH).label;
    if (l !== 'none' && l !== prev) {
      const a = tally.labels[l];
      a.n++;
      a.sum += r;
      if (l === 'pumping' || l === 'preparing' ? r > 0 : r < 0) a.hit++;
    }
    prev = l;
  }
  return tally;
}

export function trackRecord(tally: ReturnType<typeof newTally>, fwd = 12): TrackRecord {
  const rec = (a: Acc): LabelRecord => ({ n: a.n, hit: a.n ? a.hit / a.n : NaN, avgFwd: a.n ? a.sum / a.n : NaN });
  const L = tally.labels;
  return {
    fwd,
    labels: { pumping: rec(L.pumping), preparing: rec(L.preparing), dumping: rec(L.dumping), weakening: rec(L.weakening) },
    base: { n: tally.base.n, up: tally.base.n ? tally.base.hit / tally.base.n : NaN, avgFwd: tally.base.n ? tally.base.sum / tally.base.n : NaN },
  };
}
