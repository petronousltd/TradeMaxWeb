/**
 * Session Liquidity + IFVG (Pack 23 — "Use sessions liquidity to become a 6 figure trader", @savvybtrades), from the
 * transcript and frames. Pure, closed bars only, no look-ahead:
 *  1. Sessions: Asia and London highs / lows (AS.H / AS.L, LO.H / LO.L). Asia locks at its close.
 *  2. Liquidity: "Asia high gets swept and that creates our London high. Price then delivers down and takes our Asia
 *     low" — a sell-side sweep (price trades below AS.L) after the buy-side one (above AS.H; option). The draw on
 *     liquidity is then "our London high, our buy-side liquidity" (the highest high since Asia closed).
 *  3. Entry (1m–5m): "a change in state of delivery … this inversion fair value gap — a three bar pattern that gets
 *     invalidated by these candles closing above it": a bearish FVG from the leg into the sweep low, and the first
 *     candle that closes above its top. Long at that close.
 *  4. "Our stop just below the fair value gap", the target the London high; minimum reward : risk; one trade per side a
 *     day; entries until 11:00, flat 15:55 (New York). Shorts are the mirror (AS.L swept first, then AS.H taken, a
 *     bullish FVG inverted down, target the London low).
 */
import { type Orb930Tz, zoneTime } from './orb930';

export interface SliBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface SliParams {
  tz: Orb930Tz;
  /** Minutes after midnight in `tz`. Asia may wrap midnight (20:00 → 00:00 = 1200 → 0). */
  asiaStart: number;
  asiaEnd: number;
  londonStart: number;
  londonEnd: number;
  /** Last sweep / entry minute, and the flat time. */
  lastEntry: number;
  flat: number;
  /** The video's order: the other Asia extreme must be taken first (the London high above AS.H for a long). */
  needOther: boolean;
  /** The sweep candle must close back inside the Asia range (off: a run through counts, as in the video). */
  wickClose: boolean;
  /** FVGs: minimum size (× ATR 14) and how far before the sweep extreme the FVG may have formed (bars). */
  fvgAtr: number;
  lookback: number;
  /** Stop: 'fvg' = just below the FVG (the video), 'candle' = below the inversion candle, 'sweep' = below the sweep low. */
  stopMode: 'fvg' | 'candle' | 'sweep';
  /** Stop buffer as a fraction of the FVG height. */
  stopBuf: number;
  minRR: number;
  dirs: 'both' | 'long' | 'short';
}

export const SLI_DEFAULTS: SliParams = {
  tz: 'America/New_York',
  asiaStart: 1200,
  asiaEnd: 0,
  londonStart: 120,
  londonEnd: 300,
  lastEntry: 660,
  flat: 955,
  needOther: true,
  wickClose: false,
  fvgAtr: 0.5,
  lookback: 30,
  stopMode: 'fvg',
  stopBuf: 0.03,
  minRR: 2,
  dirs: 'both',
};

export interface SliSession {
  i0: number;
  i1: number;
  hi: number;
  lo: number;
  hiI: number;
  loI: number;
}
export interface SliSetup {
  dir: 1 | -1;
  /** The Asia level swept (AS.L for a long) and the sweep. */
  swept: 'AS.L' | 'AS.H';
  level: number;
  sweepI: number;
  /** The sweep extreme (lowest low since the sweep for a long) and its bar. */
  ext: number;
  extI: number;
  /** The FVG that got inverted: candles i1 … i, top / bot. */
  fvg?: { i1: number; i: number; top: number; bot: number };
  invI?: number;
  entry?: number;
  stop?: number;
  target?: number;
  targetName?: 'LO.H' | 'LO.L';
  rr?: number;
  exitI?: number;
  r?: number;
  how?: 'target' | 'stop' | 'time';
  /** 2 swept · 3 FVG tracked · 4 inverted = entry (in trade) · 5 closed. */
  stage: 2 | 3 | 4 | 5;
  status: 'swept' | 'fvg' | 'trade' | 'done' | 'no-trade';
  why?: string;
}
export interface SliDay {
  /** Date of the London session (in `tz`); empty while Asia is still running. */
  day: string;
  asia: SliSession;
  /** London so far (i1 = the last bar seen in it). */
  london?: SliSession;
  /** After Asia: the highest high / lowest low so far (the buy-side / sell-side liquidity created after Asia). */
  postHi: number;
  postHiI: number;
  postLo: number;
  postLoI: number;
  /** When AS.H / AS.L were first taken after Asia. */
  asHSwept?: number;
  asLSwept?: number;
  setups: SliSetup[];
}

const inWin = (m: number, a: number, b: number) => (a < b ? m >= a && m < b : b === 0 ? m >= a : m >= a || m < b);

export function runSessionIfvg(bars: readonly SliBar[], p: SliParams = SLI_DEFAULTS): SliDay[] {
  const days: SliDay[] = [];
  const n = bars.length;
  if (n < 5) return days;
  const z = bars.map((b) => zoneTime(b.t, p.tz));
  const allow = (d: 1 | -1) => p.dirs === 'both' || (p.dirs === 'long' ? d === 1 : d === -1);
  // ATR 14 of the chart bars, as of each bar.
  const atr: number[] = [];
  let a = 0;
  for (let i = 0; i < n; i++) {
    const tr = i ? Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c)) : bars[i].h - bars[i].l;
    a = i < 14 ? (a * i + tr) / (i + 1) : (a * 13 + tr) / 14;
    atr.push(a);
  }
  let cur: SliDay | undefined;
  let asiaOpen = false;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const m = z[i].min;
    const inAsia = inWin(m, p.asiaStart, p.asiaEnd);
    // ── 1. A new Asia session starts a new day; Asia locks when it ends.
    if (inAsia) {
      if (!asiaOpen) {
        cur = { day: '', asia: { i0: i, i1: i, hi: b.h, lo: b.l, hiI: i, loI: i }, postHi: -Infinity, postHiI: -1, postLo: Infinity, postLoI: -1, setups: [] };
        days.push(cur);
        asiaOpen = true;
      } else if (cur) {
        const s = cur.asia;
        s.i1 = i;
        if (b.h > s.hi) Object.assign(s, { hi: b.h, hiI: i });
        if (b.l < s.lo) Object.assign(s, { lo: b.l, loI: i });
      }
      continue;
    }
    asiaOpen = false;
    const d = cur;
    if (!d) continue;
    if (!d.day) d.day = z[i].day;
    const A = d.asia;
    const sameDay = z[i].day === d.day;
    // London session high / low. As in the video, London's high / low include the run from the Asia close (the rally
    // that takes AS.H right before London is the LO.H; the London box top sits on it).
    if (sameDay && inWin(m, p.londonStart, p.londonEnd)) {
      if (!d.london) {
        d.london = { i0: i, i1: i, hi: b.h, lo: b.l, hiI: i, loI: i };
        if (d.postHi > b.h) Object.assign(d.london, { hi: d.postHi, hiI: d.postHiI });
        if (d.postLo < b.l) Object.assign(d.london, { lo: d.postLo, loI: d.postLoI });
      }
      else {
        const L = d.london;
        L.i1 = i;
        if (b.h > L.hi) Object.assign(L, { hi: b.h, hiI: i });
        if (b.l < L.lo) Object.assign(L, { lo: b.l, loI: i });
      }
    }
    const entryWin = sameDay && m < p.lastEntry;
    // ── Open trades: stop first when both are inside one candle; flat at the flat time.
    for (const s of d.setups) {
      if (s.status !== 'trade' || i <= s.invI!) continue;
      const risk = Math.abs(s.entry! - s.stop!);
      if (s.dir === 1 ? b.l <= s.stop! : b.h >= s.stop!) Object.assign(s, { exitI: i, r: -1, how: 'stop', status: 'done', stage: 5 });
      else if (s.dir === 1 ? b.h >= s.target! : b.l <= s.target!) Object.assign(s, { exitI: i, r: Math.abs(s.target! - s.entry!) / risk, how: 'target', status: 'done', stage: 5 });
      else if (!sameDay || m >= p.flat) Object.assign(s, { exitI: i, r: ((b.c - s.entry!) * s.dir) / risk, how: 'time', status: 'done', stage: 5 });
    }
    // ── 3–4. Setups waiting for their inversion: the FVG of the leg into the sweep extreme, then a close through it.
    for (const s of d.setups) {
      if (s.status !== 'swept' && s.status !== 'fvg') continue;
      if (!entryWin) {
        Object.assign(s, { status: 'no-trade', why: s.why ?? 'no inversion before the entry window closed' });
        continue;
      }
      const dir = s.dir;
      if (dir === 1 ? b.l < s.ext : b.h > s.ext) Object.assign(s, { ext: dir === 1 ? b.l : b.h, extI: i });
      // The most recent unbroken FVG against the trade (bearish for a long), formed from `lookback` bars before the
      // sweep extreme up to the previous bar.
      let best: SliSetup['fvg'];
      for (let k = i - 1; k >= Math.max(2, s.extI - p.lookback); k--) {
        const c1 = bars[k - 2];
        const c3 = bars[k];
        const gap = dir === 1 ? c1.l - c3.h : c3.l - c1.h;
        if (gap <= 0 || gap < p.fvgAtr * atr[k]) continue;
        const top = dir === 1 ? c1.l : c3.l;
        const bot = dir === 1 ? c3.h : c1.h;
        // Already inverted before this bar (a close through its far side)? Then it is spent.
        let broken = false;
        for (let j = k + 1; j < i && !broken; j++) if (dir === 1 ? bars[j].c > top : bars[j].c < bot) broken = true;
        if (broken) continue;
        best = { i1: k - 2, i: k, top, bot };
        break;
      }
      if (best) Object.assign(s, { fvg: best, status: 'fvg', stage: 3 });
      if (!s.fvg || i <= s.sweepI) continue;
      const f = s.fvg;
      // The inversion: a candle closing through the far side of the FVG (above its top for a long).
      if (dir === 1 ? b.c > f.top : b.c < f.bot) {
        const entry = b.c;
        const h = Math.abs(f.top - f.bot);
        const stop = p.stopMode === 'fvg' ? (dir === 1 ? f.bot : f.top) - dir * p.stopBuf * h : p.stopMode === 'candle' ? (dir === 1 ? b.l : b.h) - dir * p.stopBuf * h : s.ext - dir * p.stopBuf * h;
        // The draw on liquidity: the London high (the high made since Asia) for a long.
        const target = dir === 1 ? d.postHi : d.postLo;
        const risk = (entry - stop) * dir;
        const reward = (target - entry) * dir;
        if (risk <= 0 || reward <= 0) {
          s.why = reward <= 0 ? 'entry already beyond the target' : 'no room for a stop';
          continue;
        }
        const rr = reward / risk;
        if (rr < p.minRR) {
          s.why = `reward : risk ${rr.toFixed(2)} under ${p.minRR}`;
          continue;
        }
        Object.assign(s, { invI: i, entry, stop, target, targetName: dir === 1 ? 'LO.H' : 'LO.L', rr, status: 'trade', stage: 4, why: undefined });
      }
    }
    // ── 2. Sweeps of the Asia range after it closed (within the entry window).
    if (entryWin) {
      if (b.h > A.hi && d.asHSwept === undefined) d.asHSwept = i;
      if (b.l < A.lo && d.asLSwept === undefined) d.asLSwept = i;
      for (const dir of [1, -1] as const) {
        if (!allow(dir) || d.setups.some((s) => s.dir === dir)) continue;
        // A sweep takes liquidity that is still there: the first time this Asia level is traded through.
        const swept = dir === 1 ? d.asLSwept === i && (!p.wickClose || b.c > A.lo) : d.asHSwept === i && (!p.wickClose || b.c < A.hi);
        if (!swept) continue;
        // The video's order: the other Asia extreme was taken first (that move made the London high / low).
        if (p.needOther && (dir === 1 ? d.asHSwept === undefined || d.asHSwept >= i : d.asLSwept === undefined || d.asLSwept >= i)) continue;
        d.setups.push({ dir, swept: dir === 1 ? 'AS.L' : 'AS.H', level: dir === 1 ? A.lo : A.hi, sweepI: i, ext: dir === 1 ? b.l : b.h, extI: i, stage: 2, status: 'swept' });
      }
    }
    // The liquidity made after Asia (after the setups used the values as of the previous bar).
    if (sameDay) {
      if (b.h > d.postHi) Object.assign(d, { postHi: b.h, postHiI: i });
      if (b.l < d.postLo) Object.assign(d, { postLo: b.l, postLoI: i });
    }
  }
  return days;
}

// ── The rules checker: each rule met (✓), waiting (… with what for) or failed (✗ with the reason) ──

export interface SliCheck {
  mark: '✓' | '…' | '✗';
  text: string;
}
const fmtN = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const hm = (t: number) => new Date(t).toISOString().slice(11, 16);

/** The rules for the latest day: sessions, the sweep (and its order), the FVG, the inversion entry and the result. Times UTC. */
export function sliChecklist(days: readonly SliDay[], bars: readonly SliBar[], p: SliParams): { head: string; stage: number; dir?: 1 | -1; checks: SliCheck[] } {
  const d = days[days.length - 1];
  const n = bars.length;
  const T = (i: number) => hm(bars[Math.max(0, Math.min(i, n - 1))].t);
  if (!d) return { head: 'SESSION LIQUIDITY · waiting for the Asia session', stage: 0, checks: [{ mark: '…', text: '① Sessions: no Asia session in the chart yet' }] };
  const A = d.asia;
  const asiaDone = !!d.day;
  const c: SliCheck[] = [];
  c.push({ mark: asiaDone ? '✓' : '…', text: `① Asia ${asiaDone ? 'closed' : 'running'}: AS.H ${fmtN(A.hi)} · AS.L ${fmtN(A.lo)}${d.london ? ` · London LO.H ${fmtN(d.london.hi)} · LO.L ${fmtN(d.london.lo)}` : ''}` });
  if (!asiaDone) {
    c.push({ mark: '…', text: '② Liquidity: after Asia closes — AS.H then AS.L taken (long) or AS.L then AS.H (short)' });
    c.push({ mark: '…', text: '③ FVG of the leg into the sweep · ④ inversion close → entry · ⑤ target the London high / low' });
    return { head: 'SESSION LIQUIDITY · Asia session running', stage: 0, checks: c };
  }
  // The setup to show: a live one first, else the latest.
  const s = [...d.setups].reverse().find((x) => x.status === 'trade' || x.status === 'fvg' || x.status === 'swept') ?? d.setups[d.setups.length - 1];
  if (!s) {
    const hs = d.asHSwept !== undefined;
    const ls = d.asLSwept !== undefined;
    const next = !p.needOther ? '' : hs && !ls ? ' → long once AS.L is taken' : ls && !hs ? ' → short once AS.H is taken' : !hs && !ls ? ' — waiting for one side, then the other' : '';
    c.push({ mark: '…', text: `② Liquidity: AS.H ${hs ? `taken ${T(d.asHSwept!)}` : `not taken (${fmtN(A.hi)})`} · AS.L ${ls ? `taken ${T(d.asLSwept!)}` : `not taken (${fmtN(A.lo)})`}${next}` });
    c.push({ mark: '…', text: '③ FVG: after the sweep, the FVG of the leg into the sweep extreme' });
    c.push({ mark: '…', text: '④ Inversion: a candle closing through that FVG → entry' });
    c.push({ mark: '…', text: `⑤ Stop just beyond the FVG · target the London high / low · min ${p.minRR}R` });
    return { head: 'SESSION LIQUIDITY · waiting for the sweep', stage: 1, checks: c };
  }
  const L = s.dir === 1;
  c.push({ mark: '✓', text: `② Liquidity: ${p.needOther ? `${L ? 'AS.H' : 'AS.L'} taken ${T(L ? d.asHSwept! : d.asLSwept!)} (made the London ${L ? 'high' : 'low'}), then ` : ''}${s.swept} ${fmtN(s.level)} swept at ${T(s.sweepI)} → ${L ? 'low' : 'high'} ${fmtN(s.ext)}` });
  if (s.fvg) c.push({ mark: '✓', text: `③ FVG: ${L ? 'bearish' : 'bullish'} ${fmtN(Math.min(s.fvg.top, s.fvg.bot))}–${fmtN(Math.max(s.fvg.top, s.fvg.bot))} (${T(s.fvg.i)})` });
  else c.push({ mark: s.status === 'no-trade' ? '✗' : '…', text: `③ FVG: waiting for a ${L ? 'bearish' : 'bullish'} FVG in the leg into the sweep ${L ? 'low' : 'high'}` });
  if (s.invI !== undefined) c.push({ mark: '✓', text: `④ Inversion: closed ${L ? 'above' : 'below'} the FVG at ${T(s.invI)} → ${L ? 'LONG' : 'SHORT'} ${fmtN(s.entry)}` });
  else if (s.status === 'no-trade') c.push({ mark: '✗', text: `④ Inversion: ${s.why ?? 'none'}` });
  else c.push({ mark: '…', text: `④ Inversion: waiting for a close ${L ? 'above' : 'below'} ${s.fvg ? fmtN(L ? s.fvg.top : s.fvg.bot) : 'the FVG'}${s.why ? ` (last one skipped: ${s.why})` : ''}` });
  if (s.entry !== undefined)
    c.push({ mark: s.exitI !== undefined ? ((s.r ?? 0) > 0 ? '✓' : '✗') : '…', text: `⑤ SL ${fmtN(s.stop)} (just ${L ? 'below' : 'above'} the FVG) · TP ${s.targetName} ${fmtN(s.target)} · ${s.rr?.toFixed(2)}R${s.exitI !== undefined ? ` → ${s.how === 'target' ? 'TP hit' : s.how === 'stop' ? 'SL hit' : 'flat'} ${T(s.exitI)} ${(s.r ?? 0) >= 0 ? '+' : ''}${(s.r ?? 0).toFixed(2)}R` : ' · in trade'}` });
  else c.push({ mark: s.status === 'no-trade' ? '✗' : '…', text: `⑤ Target the London ${L ? 'high' : 'low'} ${fmtN(L ? d.postHi : d.postLo)} · stop just ${L ? 'below' : 'above'} the FVG · min ${p.minRR}R` });
  const stage = s.exitI !== undefined ? 5 : s.invI !== undefined ? 4 : s.fvg ? 3 : 2;
  return { head: `SESSION LIQUIDITY · ${L ? 'LONG' : 'SHORT'} · ${s.status === 'no-trade' ? 'no trade' : s.status === 'done' ? 'done' : s.status === 'trade' ? 'in trade' : `step ${stage}/5`}`, stage, dir: s.dir, checks: c };
}
