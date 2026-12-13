/**
 * NY 9:00 range + FVG scalp (Casper SMC's "1 Minute Scalping Strategy") — pure, no look-ahead.
 *  1. The range = high / low of the 9:00–9:05 New York candle (built from the chart's bars, 1m–5m).
 *  2. A break of the range that leaves a FAIR VALUE GAP fully outside it (wicks alone don't count).
 *  3. Basic entry: the close of the FVG's 3rd candle; stop at the first candle that closed outside the range.
 *     Bounce rule (default): wait for price to tap the FVG, then an engulfing candle away from it — entry at its
 *     close, stop beyond that candle. The setup fails if a candle closes back through the far side of the gap.
 *  4. Target 2R. One trade per day; entries 9:05–11:00 NY; flat at 16:00 NY.
 * Tested (scripts/casperStudy.ts, 120 days of 1m BTC / ETH / SOL / PAXG): before costs the bounce rule averaged
 * +0.16R (166 trades; gold +0.35R over 49) and the basic entry −0.08R; crypto fees on 1-minute stops (0.7–6R per
 * trade) turn both negative — low-cost markets (futures) only, paper trade first.
 */

export interface OrbBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface OrbParams {
  bounce: boolean;
  rr: number;
  /** New York minutes: range start (9:00 = 540), its length, last entry minute and the flat time. */
  start: number;
  rangeMin: number;
  lastEntry: number;
  flat: number;
}

export const DEFAULT_ORB: OrbParams = { bounce: true, rr: 2, start: 540, rangeMin: 5, lastEntry: 660, flat: 960 };

export interface OrbTrade {
  dir: 1 | -1;
  i: number;
  entry: number;
  stop: number;
  target: number;
  exitI?: number;
  r?: number;
  how?: 'target' | 'stop' | 'time';
}

export interface OrbDay {
  /** New York date, YYYY-MM-DD. */
  day: string;
  /** Bar indexes of the range and its levels. */
  r0: number;
  r1: number;
  hi: number;
  lo: number;
  /** Fair value gap (when one formed outside the range). */
  fvg?: { dir: 1 | -1; i: number; top: number; bot: number };
  trade?: OrbTrade;
  status: 'waiting' | 'fvg' | 'trade' | 'done' | 'no-trade';
}

const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
/** New York date and minute of the day (DST-correct). */
export function nyTime(t: number): { day: string; min: number } {
  const p: Record<string, string> = {};
  for (const x of nyFmt.formatToParts(new Date(t))) p[x.type] = x.value;
  return { day: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

/** Every New York day in the bars with its range, FVG and trade. Pass closed bars only. */
export function runOrb(bars: readonly OrbBar[], p: OrbParams = DEFAULT_ORB): OrbDay[] {
  const out: OrbDay[] = [];
  if (bars.length < 3) return out;
  const ny = bars.map((b) => nyTime(b.t));
  // Bar length: the smallest positive gap of the first bars (the very first gap may span a weekend / missing data).
  let stepMs = Infinity;
  for (let k = 1; k < Math.min(bars.length, 50); k++) if (bars[k].t > bars[k - 1].t) stepMs = Math.min(stepMs, bars[k].t - bars[k - 1].t);
  const step = Number.isFinite(stepMs) ? Math.max(1, Math.round(stepMs / 60_000)) : 1;
  const open = (rec: OrbDay, dir: 1 | -1, i: number, entry: number, stop: number) => {
    if ((entry - stop) * dir <= 0) {
      rec.status = 'no-trade';
      return;
    }
    rec.trade = { dir, i, entry, stop, target: entry + dir * p.rr * Math.abs(entry - stop) };
  };
  let d = 0;
  while (d < bars.length) {
    const day = ny[d].day;
    let e = d;
    while (e + 1 < bars.length && ny[e + 1].day === day) e++;
    const idx: number[] = [];
    for (let i = d; i <= e; i++) idx.push(i);
    d = e + 1;
    const rIdx = idx.filter((i) => ny[i].min >= p.start && ny[i].min < p.start + p.rangeMin);
    if (!rIdx.length) continue;
    // Complete by time, not bar count (a missing minute must not skip the day): a bar after the window exists, or the
    // last range bar ends at the window end; and the window start is not cut off (bars before it, or one at its start).
    const rEnd = p.start + p.rangeMin;
    const done = idx.some((i) => ny[i].min >= rEnd) || ny[rIdx[rIdx.length - 1]].min + step >= rEnd;
    const started = idx[0] < rIdx[0] || ny[rIdx[0]].min < p.start + step;
    if (!done || !started) continue; // the range is not complete (yet)
    const hi = Math.max(...rIdx.map((i) => bars[i].h));
    const lo = Math.min(...rIdx.map((i) => bars[i].l));
    const rec: OrbDay = { day, r0: rIdx[0], r1: rIdx[rIdx.length - 1], hi, lo, status: 'waiting' };
    out.push(rec);
    const scan = idx.filter((i) => ny[i].min >= p.start + p.rangeMin && ny[i].min < p.lastEntry);
    const flatIdx = idx.filter((i) => ny[i].min < p.flat);
    const endIdx = flatIdx[flatIdx.length - 1];
    const lastIdx = idx[idx.length - 1];
    let decided = false;
    for (let n = 2; n < scan.length && !decided; n++) {
      const c1 = bars[scan[n - 2]];
      const c3 = bars[scan[n]];
      for (const dir of [1, -1] as const) {
        const gap = dir === 1 ? c3.l > c1.h && c1.h >= hi : c3.h < c1.l && c1.l <= lo;
        if (!gap) continue;
        let outside = -1;
        for (let m = 0; m <= n; m++)
          if (dir === 1 ? bars[scan[m]].c > hi : bars[scan[m]].c < lo) {
            outside = scan[m];
            break;
          }
        if (outside < 0) continue;
        const fvg = { dir, i: scan[n], top: dir === 1 ? c3.l : c1.l, bot: dir === 1 ? c1.h : c3.h };
        rec.fvg = fvg;
        rec.status = 'fvg';
        decided = true;
        if (!p.bounce) {
          open(rec, dir, scan[n], c3.c, dir === 1 ? bars[outside].l : bars[outside].h);
          break;
        }
        let tapped = false;
        for (let m = n + 1; m < scan.length; m++) {
          const b = bars[scan[m]];
          const pr = bars[scan[m - 1]];
          if (dir === 1 ? b.c < fvg.bot : b.c > fvg.top) {
            rec.status = 'no-trade';
            break;
          }
          if (!tapped) {
            tapped = dir === 1 ? b.l <= fvg.top : b.h >= fvg.bot;
            continue;
          }
          const engulf = dir === 1 ? b.c > b.o && b.c > Math.max(pr.o, pr.c) : b.c < b.o && b.c < Math.min(pr.o, pr.c);
          if (engulf) {
            open(rec, dir, scan[m], b.c, dir === 1 ? b.l : b.h);
            break;
          }
        }
        break;
      }
    }
    if (rec.trade) {
      const t = rec.trade;
      const risk = Math.abs(t.entry - t.stop);
      for (let i = t.i + 1; i <= endIdx; i++) {
        const b = bars[i];
        if (t.dir === 1 ? b.l <= t.stop : b.h >= t.stop) {
          Object.assign(t, { exitI: i, r: -1, how: 'stop' });
          break;
        }
        if (t.dir === 1 ? b.h >= t.target : b.l <= t.target) {
          Object.assign(t, { exitI: i, r: p.rr, how: 'target' });
          break;
        }
      }
      if (t.exitI === undefined && ny[lastIdx].min >= p.flat) Object.assign(t, { exitI: endIdx, r: ((bars[endIdx].c - t.entry) * t.dir) / risk, how: 'time' });
      rec.status = t.exitI === undefined ? 'trade' : 'done';
    } else if (rec.status !== 'no-trade' && ny[lastIdx].min >= p.lastEntry) rec.status = 'no-trade';
  }
  return out;
}
