/**
 * 9:30 Opening Range (Pack 21 — "ONLY strategy you need", @crypto.cobra.btc), from the video's transcript and frames.
 * Pure, closed bars only, no look-ahead:
 *  1. Range: the high and low of the 5-minute candle 9:30–9:35 (built from the chart's 1m–5m bars). "These two levels
 *     become your entire trading roadmap for the day." Times are UTC by default (New York / London selectable).
 *  2. Break: "not a candle close and definitely not just a wick — a fair value gap". A 3-candle FVG whose middle
 *     candle trades through the range level and whose gap reaches beyond it (bearish: c3.high < c1.low, c2 below the
 *     low, c3.high < low). As in the video the gap may start inside the range (its far edge is outside); an option
 *     requires it fully outside. The first such break decides the day's side.
 *  3. Entry: wait for price to "dig into" the FVG (a candle trades into the gap), then for "one final confirmation":
 *     the candle that traded into the gap gets ENGULFED by the next candle (its body). Entry at that candle's close.
 *     A close back through the far side of the gap (into the range) cancels the setup.
 *  4. Stop beyond the high (short) / low (long) of the dig candle and the engulfing candle (the risk box in the video
 *     starts at the dig candle's wick). Target a fixed 3 : 1. One trade a day; entries until 11:00 (the "less than 90
 *     minutes a day"); flat at 16:00. The P&L figures in the video are not verified — the Report tests them.
 */

export interface Orb930Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type Orb930Tz = 'UTC' | 'America/New_York' | 'Europe/London';
export interface Orb930Params {
  /** Timezone of the times below (the user's charts are UTC). */
  tz: Orb930Tz;
  /** Minutes after midnight: range start (9:30 = 570), its length, the last break / entry minute and the flat time. */
  start: number;
  rangeMin: number;
  lastEntry: number;
  flat: number;
  /** Reward : risk (the video: $100 risk, $300 target). */
  rr: number;
  /** The FVG may start inside the range (the video's example); off = the whole gap must be outside the range. */
  overlap: boolean;
  /** Engulfing: the candle also opens at / beyond the dig candle's body (off = its close clears the body). */
  strictEngulf: boolean;
  /** Engulfing: the close must also be back outside the FVG (below its bottom for a short). */
  closeBeyond: boolean;
  /** Stop: 'dig' = beyond the dig + engulfing candles' extreme (the video); 'fvg' = beyond the far side of the gap. */
  stopMode: 'dig' | 'fvg';
  /** Extra stop distance as a fraction of the range height (0 = none). */
  stopBuf: number;
  /** Bars after the FVG to wait for the dig + engulfing. */
  retestBars: number;
  /** After a cancelled side, a later break the other way can still trade (still one trade a day). */
  bothSides: boolean;
  /** Sides traded. */
  dirs: 'both' | 'long' | 'short';
}

export const ORB930_DEFAULTS: Orb930Params = {
  tz: 'UTC',
  start: 570,
  rangeMin: 5,
  lastEntry: 660,
  flat: 960,
  rr: 3,
  overlap: true,
  strictEngulf: false,
  closeBeyond: false,
  stopMode: 'dig',
  stopBuf: 0,
  retestBars: 30,
  bothSides: false,
  dirs: 'both',
};

export interface Orb930Trade {
  dir: 1 | -1;
  i: number;
  entry: number;
  stop: number;
  target: number;
  exitI?: number;
  r?: number;
  how?: 'target' | 'stop' | 'time';
}

/** Rule steps reached: 1 range set · 2 FVG break · 3 dug into the FVG · 4 engulfing entry (in trade) · 5 closed. */
export type Orb930Stage = 0 | 1 | 2 | 3 | 4 | 5;
export interface Orb930Day {
  /** Date in the chosen timezone, YYYY-MM-DD. */
  day: string;
  /** Bar indexes of the range and its levels. */
  r0: number;
  r1: number;
  hi: number;
  lo: number;
  /** The break: FVG of candles i1 (first) … i (third); top / bot are the gap's edges. */
  fvg?: { dir: 1 | -1; i1: number; i: number; top: number; bot: number };
  /** The candle that traded into the gap (the one that got engulfed) and the engulfing candle. */
  dig?: number;
  engulf?: number;
  trade?: Orb930Trade;
  stage: Orb930Stage;
  status: 'waiting' | 'fvg' | 'dig' | 'trade' | 'done' | 'no-trade';
  /** Why there is no trade (for the checklist). */
  why?: string;
}

const fmts = new Map<string, Intl.DateTimeFormat>();
/** Date and minute of the day in a timezone (DST-correct; UTC computed directly). */
export function zoneTime(t: number, tz: Orb930Tz): { day: string; min: number } {
  if (tz === 'UTC') {
    const d = new Date(t);
    return { day: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
  }
  let f = fmts.get(tz);
  if (!f) fmts.set(tz, (f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })));
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(t))) p[x.type] = x.value;
  return { day: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}
export const hhmm = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;

/** Every day in the bars with its range, break FVG, dig, engulfing and trade. Pass closed bars only. */
export function runOrb930(bars: readonly Orb930Bar[], p: Orb930Params = ORB930_DEFAULTS): Orb930Day[] {
  const out: Orb930Day[] = [];
  if (bars.length < 3) return out;
  const z = bars.map((b) => zoneTime(b.t, p.tz));
  // Bar length: the smallest positive gap of the first bars (the very first gap may span a weekend / missing data).
  let stepMs = Infinity;
  for (let k = 1; k < Math.min(bars.length, 50); k++) if (bars[k].t > bars[k - 1].t) stepMs = Math.min(stepMs, bars[k].t - bars[k - 1].t);
  const step = Number.isFinite(stepMs) ? Math.max(1, Math.round(stepMs / 60_000)) : 1;
  const allow = (dir: 1 | -1) => p.dirs === 'both' || (p.dirs === 'long' ? dir === 1 : dir === -1);
  let d = 0;
  while (d < bars.length) {
    const day = z[d].day;
    let e = d;
    while (e + 1 < bars.length && z[e + 1].day === day) e++;
    const idx: number[] = [];
    for (let i = d; i <= e; i++) idx.push(i);
    d = e + 1;
    const rIdx = idx.filter((i) => z[i].min >= p.start && z[i].min < p.start + p.rangeMin);
    if (!rIdx.length) continue;
    // Complete by time, not bar count (a missing minute must not skip the day): a bar after the window exists, or the
    // last range bar ends at the window end; and the window start is not cut off (bars before it, or one at its start).
    const rEnd = p.start + p.rangeMin;
    const done = idx.some((i) => z[i].min >= rEnd) || z[rIdx[rIdx.length - 1]].min + step >= rEnd;
    const started = idx[0] < rIdx[0] || z[rIdx[0]].min < p.start + step;
    if (!done || !started) continue; // the range is not complete (yet)
    const hi = Math.max(...rIdx.map((i) => bars[i].h));
    const lo = Math.min(...rIdx.map((i) => bars[i].l));
    const rec: Orb930Day = { day, r0: rIdx[0], r1: rIdx[rIdx.length - 1], hi, lo, stage: 1, status: 'waiting' };
    out.push(rec);
    const scan = idx.filter((i) => z[i].min >= p.start + p.rangeMin && z[i].min < p.lastEntry);
    const lastIdx = idx[idx.length - 1];
    const flatIdx = idx.filter((i) => z[i].min < p.flat);
    const endIdx = flatIdx[flatIdx.length - 1] ?? lastIdx;
    const buf = p.stopBuf * (hi - lo);
    let used: 1 | -1 | 0 = 0;
    let n = 2;
    while (n < scan.length && !rec.trade) {
      const c1 = bars[scan[n - 2]];
      const c2 = bars[scan[n - 1]];
      const c3 = bars[scan[n]];
      let dir: 1 | -1 | 0 = 0;
      // Bearish break: a gap (c3 high under c1 low) left by the candle that trades THROUGH the low (from at / above it
      // to below it), the gap reaching below the low. A gap later in a move already outside the range is not a break.
      if (c3.h < c1.l && c2.h >= lo && c2.l < lo && c3.h < lo && (p.overlap || c1.l <= lo)) dir = -1;
      else if (c3.l > c1.h && c2.l <= hi && c2.h > hi && c3.l > hi && (p.overlap || c1.h >= hi)) dir = 1;
      if (!dir || dir === used || !allow(dir)) {
        n++;
        continue;
      }
      const fvg = { dir, i1: scan[n - 2], i: scan[n], top: dir === -1 ? c1.l : c3.l, bot: dir === -1 ? c3.h : c1.h };
      // For a short, price comes back UP into the gap: `near` is the edge it enters first (the gap's bottom), `far`
      // the edge towards the range (its top). Mirror for a long.
      const near = dir === -1 ? fvg.bot : fvg.top;
      const far = dir === -1 ? fvg.top : fvg.bot;
      Object.assign(rec, { fvg, dig: undefined, engulf: undefined, stage: 2, status: 'fvg', why: undefined });
      let dig = -1;
      let m = n + 1;
      let failed = '';
      for (; m < scan.length && m <= n + p.retestBars; m++) {
        const b = bars[scan[m]];
        // Back through the far side of the gap (into the range): the break failed.
        if (dir === -1 ? b.c > far : b.c < far) {
          failed = 'price closed back through the FVG';
          break;
        }
        // The engulfing: this candle engulfs the previous one, and that one traded into the gap.
        if (dig === scan[m - 1]) {
          const db = bars[dig];
          const bodyHi = Math.max(db.o, db.c);
          const bodyLo = Math.min(db.o, db.c);
          const engulf =
            dir === -1
              ? b.c < b.o && b.c < bodyLo && (!p.strictEngulf || b.o >= bodyHi) && (!p.closeBeyond || b.c < fvg.bot)
              : b.c > b.o && b.c > bodyHi && (!p.strictEngulf || b.o <= bodyLo) && (!p.closeBeyond || b.c > fvg.top);
          if (engulf) {
            const ext = dir === -1 ? Math.max(db.h, b.h) : Math.min(db.l, b.l);
            const stop = (p.stopMode === 'fvg' ? far : ext) - dir * buf;
            const entry = b.c;
            if ((entry - stop) * dir > 0) {
              rec.trade = { dir, i: scan[m], entry, stop, target: entry + dir * p.rr * Math.abs(entry - stop) };
              Object.assign(rec, { dig, engulf: scan[m], stage: 4, status: 'trade' });
            } else failed = 'no room for a stop';
            break;
          }
        }
        // Digging into the gap: the candle trades into the FVG.
        if (dir === -1 ? b.h >= near : b.l <= near) {
          dig = scan[m];
          Object.assign(rec, { dig, stage: 3, status: 'dig' });
        }
      }
      if (rec.trade) break;
      if (!failed && m < scan.length) failed = `no engulfing within ${p.retestBars} bars`;
      if (failed) {
        rec.why = failed;
        rec.status = 'no-trade';
        used = dir;
        if (!p.bothSides) break;
        n = m + 1;
        continue;
      }
      break; // still waiting (the entry window or the data is not over)
    }
    if (rec.trade) {
      const t = rec.trade;
      const risk = Math.abs(t.entry - t.stop);
      for (let i = t.i + 1; i <= endIdx; i++) {
        const b = bars[i];
        // Stop first when both are inside one candle (the order inside a candle is unknown).
        if (t.dir === 1 ? b.l <= t.stop : b.h >= t.stop) {
          Object.assign(t, { exitI: i, r: -1, how: 'stop' });
          break;
        }
        if (t.dir === 1 ? b.h >= t.target : b.l <= t.target) {
          Object.assign(t, { exitI: i, r: p.rr, how: 'target' });
          break;
        }
      }
      if (t.exitI === undefined && z[lastIdx].min >= p.flat) Object.assign(t, { exitI: endIdx, r: ((bars[endIdx].c - t.entry) * t.dir) / risk, how: 'time' });
      if (t.exitI !== undefined) Object.assign(rec, { stage: 5, status: 'done' });
    } else if (rec.status !== 'no-trade' && z[lastIdx].min >= p.lastEntry) {
      rec.why ??= rec.fvg ? `no engulfing entry by ${hhmm(p.lastEntry)}` : `no FVG break by ${hhmm(p.lastEntry)}`;
      rec.status = 'no-trade';
    }
  }
  return out;
}
