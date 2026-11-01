/**
 * Session & time (LIST A §7), index & stock (LIST B §5), futures/prop (LIST B §6), session models (LIST B §2),
 * level plays (LIST B §3) and forex calendar plays (LIST B §4). All session windows are evaluated in the market's
 * own zone through Intl (DST-correct): Asia = Tokyo 09:00–15:00, London = Europe/London, New York = America/New_York.
 * Day boundaries (prior-day levels, gaps, weekdays) use ctx.tz.
 */
import { Detector, Dir, Params, SetupSignal } from '../../types';
import {
  HOUR, MIN, P_BUF, Prep, atrAt, bear, body, bull, confluence, dailyAtr, days, define, fmtP, hhmm, inWin, mk, mgmt, num, rejects, str, tzArr, vwap, ymdOf,
} from './core';

const SESS = 'Session & time';
const IDX = 'Index & stock';
const FUT = 'Futures / prop';
const NY = 'America/New_York';
const LON = 'Europe/London';
const TKY = 'Asia/Tokyo';
const DAY = 86_400_000;

// ── Window helpers ──────────────────────────────────────────────────────────────────────────────────────

export interface Win { i0: number; i1: number; h: number; l: number; D: number; done: boolean }

/** Bars of the current local day (in `tz`) whose open time is in [start, start+len) minutes. */
export function todayWin(P: Prep, tz: string, start: number, len: number): Win | null {
  const z = tzArr(P, tz);
  const D = z.day[P.L];
  let i0 = -1, i1 = -1, h = -Infinity, l = Infinity;
  for (let i = P.L; i >= 0 && z.day[i] === D; i--) {
    if (z.min[i] >= start && z.min[i] < start + len) {
      if (i1 < 0) i1 = i;
      i0 = i;
      h = Math.max(h, P.h[i]);
      l = Math.min(l, P.l[i]);
    }
  }
  if (i0 < 0) return null;
  const tfMin = Math.max(1, Math.round(P.ctx.tfMs / MIN));
  return { i0, i1, h, l, D, done: z.min[P.L] + tfMin >= start + len };
}

interface BreakOpts {
  tz: string;
  /** Local minute until which a break may trigger. */
  validEnd: number;
  label: string;
  stopMode: string;
  only?: Dir;
  rs?: number[];
  time?: string;
  minAtr?: number;
  maxAtr?: number;
  extra?: string[];
  score?: number;
}

/** Range breakout: first close beyond the window range after it completes; forming = two stop orders at the edges. */
export function rangeBreak(P: Prep, p: Params, id: string, w: Win, o: BreakOpts): Array<SetupSignal | null> {
  if (!w.done) return [];
  const z = tzArr(P, o.tz);
  const L = P.L, rng = w.h - w.l, mid = (w.h + w.l) / 2, buf = num(p, 'buf', 0.1) * P.A;
  if (rng <= 0 || (o.minAtr !== undefined && rng < o.minAtr * P.A) || (o.maxAtr !== undefined && rng > o.maxAtr * P.A)) return [];
  if (z.day[L] !== w.D || z.min[L] >= o.validEnd) return [];
  let first = -1, fdir: Dir = 'long';
  for (let i = w.i1 + 1; i <= L; i++) {
    if (P.c[i] > w.h) { first = i; fdir = 'long'; break; }
    if (P.c[i] < w.l) { first = i; fdir = 'short'; break; }
  }
  const reasons = [`${o.label} ${fmtP(P, w.l)}–${fmtP(P, w.h)} (${(rng / P.A).toFixed(1)}×ATR)`, ...(o.extra ?? [])];
  const stopFor = (d: Dir) => (o.stopMode === 'opposite' ? (d === 'long' ? w.l : w.h) : mid) - (d === 'long' ? 1 : -1) * buf;
  const tgFor = (d: Dir) => { const s = d === 'long' ? 1 : -1; const e = d === 'long' ? w.h : w.l; return [e + s * rng, e + s * 2 * rng]; };
  const man = (d: Dir) => mgmt(d, { trail: 'atr', time: o.time ?? 'flat by the session close', extra: 'TP1 = 1× range, TP2 = 2× range.' });
  const out: Array<SetupSignal | null> = [];
  if (first === L) {
    if (o.only && fdir !== o.only) return [];
    const cf = confluence(P, fdir);
    out.push(mk(id, P, { dir: fdir, state: 'triggered', anchor: P.t[w.i0], score: (o.score ?? 52) + cf.pts + (body(P, L) > 0.6 * P.A ? 5 : 0), entry: P.c[L], stop: stopFor(fdir), targets: tgFor(fdir), rs: o.rs,
      reasons: [...reasons, `First close ${fdir === 'long' ? 'above' : 'below'} the range`, ...cf.reasons], how: 'Enter at the close of the first bar outside the range (or a stop order at the edge).',
      invalidation: `A close back inside the range past its midpoint ${fmtP(P, mid)}.`, management: man(fdir) }));
  } else if (first < 0) {
    for (const d of ['long', 'short'] as Dir[]) {
      if (o.only && d !== o.only) continue;
      const e = d === 'long' ? w.h : w.l;
      out.push(mk(id, P, { dir: d, state: 'forming', anchor: P.t[w.i0], score: (o.score ?? 52) - 12, type: 'stop', entry: e, stop: stopFor(d), targets: tgFor(d), rs: o.rs, reasons,
        waitingFor: [`a close ${d === 'long' ? 'above' : 'below'} ${fmtP(P, e)} before the window ends`], how: 'Bracket the range with stop orders (OCO); cancel the other side on fill.',
        invalidation: 'No break before the window closes.', management: man(d), expires: 12 }));
    }
  }
  return out;
}

/** Failed break of a window range: trades beyond an edge, then closes back inside within `maxBars`. */
export function rangeFail(P: Prep, p: Params, id: string, w: Win, tz: string, validEnd: number, label: string, maxBars = 3): Array<SetupSignal | null> {
  if (!w.done) return [];
  const z = tzArr(P, tz);
  const L = P.L;
  if (z.day[L] !== w.D || z.min[L] >= validEnd) return [];
  let j = -1, side: 'high' | 'low' = 'high';
  for (let i = w.i1 + 1; i <= L; i++) {
    if (P.h[i] > w.h) { j = i; side = 'high'; break; }
    if (P.l[i] < w.l) { j = i; side = 'low'; break; }
  }
  if (j < 0) return [];
  const inside = (i: number) => (side === 'high' ? P.c[i] < w.h : P.c[i] > w.l);
  let f = -1;
  for (let i = j; i <= Math.min(L, j + maxBars); i++) if (inside(i)) { f = i; break; }
  if (f !== L) return [];
  const dir: Dir = side === 'high' ? 'short' : 'long';
  const s = dir === 'long' ? 1 : -1;
  let ext = side === 'high' ? -Infinity : Infinity;
  for (let i = j; i <= L; i++) ext = side === 'high' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
  const buf = num(p, 'buf', 0.1) * P.A;
  return [mk(id, P, { dir, state: 'triggered', anchor: P.t[w.i0], score: 52 + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * buf, targets: [(w.h + w.l) / 2, side === 'high' ? w.l : w.h],
    reasons: [`${label} ${fmtP(P, w.l)}–${fmtP(P, w.h)}`, `Broke the ${side} and closed back inside within ${f - j + 1} bar(s)`], how: 'Enter at the close back inside (failed breakout fade).',
    invalidation: `New extreme beyond ${fmtP(P, ext)}.`, management: mgmt(dir, { trail: 'none', extra: 'TP1 = range midpoint, TP2 = opposite edge.' }) })];
}

// ── London breakout / NY open / Asian MR / ORB / IB / NQ-ES scalp ───────────────────────────────────────

export function asiaRangeFor(P: Prep, D: number) {
  const tk = tzArr(P, TKY);
  let i0 = -1, i1 = -1, h = -Infinity, l = Infinity;
  for (let i = P.L; i >= 0 && P.t[P.L] - P.t[i] < 2 * DAY; i--) {
    if (tk.day[i] === D && inWin(tk.min[i], 540, 360)) { if (i1 < 0) i1 = i; i0 = i; h = Math.max(h, P.h[i]); l = Math.min(l, P.l[i]); }
  }
  return i0 < 0 ? null : { i0, i1, h, l };
}

function londonBreakout(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ln = tzArr(P, LON);
  const D = ln.day[P.L];
  const a = asiaRangeFor(P, D);
  if (!a || a.i1 - a.i0 < 2) return [];
  const start = hhmm(str(p, 'londonOpen', '08:00'));
  if (!inWin(ln.min[P.L], start, num(p, 'window', 180))) return [];
  const w: Win = { i0: a.i0, i1: a.i1, h: a.h, l: a.l, D, done: true };
  return rangeBreak(P, p, id, w, { tz: LON, validEnd: start + num(p, 'window', 180), label: 'Asian range (Tokyo 09:00–15:00)', stopMode: str(p, 'stopAt', 'mid'),
    minAtr: num(p, 'minAtr', 1), maxAtr: num(p, 'maxAtr', 12), time: 'close by 16:00 London', extra: ['London open window (London time)'] });
}

function nyOpenMomentum(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const len = num(p, 'minutes', 15);
  const w = todayWin(P, NY, 570, len);
  if (!w) return [];
  const move = P.c[w.i1] - P.o[w.i0];
  if (Math.abs(move) < 0.5 * (w.h - w.l) || w.h - w.l < atrAt(P, w.i0)) return [];
  const only: Dir = move > 0 ? 'long' : 'short';
  return rangeBreak(P, p, id, w, { tz: NY, validEnd: 660, label: `New York open ${len}-minute drive`, stopMode: 'mid', only, time: 'exit by 11:30 New York', score: 54,
    extra: [`Opening move ${move > 0 ? 'up' : 'down'} ${fmtP(P, Math.abs(move))}`] }).filter((s) => s?.state === 'triggered' || s?.dir === only);
}

function asiaMeanRev(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const tk = tzArr(P, TKY);
  const L = P.L;
  if (!inWin(tk.min[L], 660, 240)) return []; // 11:00–15:00 Tokyo, after 2h of range
  const w = todayWin(P, TKY, 540, tk.min[L] - 540);
  if (!w || w.i1 - w.i0 < 3) return [];
  const rng = w.h - w.l;
  if (rng > num(p, 'maxAtr', 4) * P.A || rng < 0.8 * P.A) return [];
  const out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.15) * P.A;
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    const edge = dir === 'long' ? w.l : w.h;
    const ext = dir === 'long' ? P.l[L] : P.h[L];
    if (!((ext - edge) * s <= 0.1 * P.A && (P.c[L] - edge) * s > 0 && rejects(P, L, dir))) continue;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[w.i0], score: 48, entry: P.c[L], stop: Math.min(ext * s, edge * s) * s - s * buf, targets: [(w.h + w.l) / 2, dir === 'long' ? w.h : w.l],
      reasons: [`Asian session range ${fmtP(P, w.l)}–${fmtP(P, w.h)} (${(rng / P.A).toFixed(1)}×ATR, quiet)`, `Rejection at the range ${dir === 'long' ? 'low' : 'high'}`],
      how: 'Fade the range edge at the rejection close.', invalidation: 'A close outside the Asian range.', management: mgmt(dir, { trail: 'none', time: 'flat before the London open (08:00 London)', extra: 'TP1 = mid, TP2 = opposite edge.' }) }));
  }
  return out;
}

function orb(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const zoneP = str(p, 'zone', NY);
  const tz = zoneP === 'ctx' ? P.ctx.tz : zoneP;
  const start = hhmm(str(p, 'open', '09:30')), len = num(p, 'minutes', 15);
  if (P.ctx.tfMs > len * MIN) return [];
  const w = todayWin(P, tz, start, len);
  if (!w) return [];
  return rangeBreak(P, p, id, w, { tz, validEnd: start + len + num(p, 'validMin', 120), label: `${len}-minute opening range`, stopMode: str(p, 'stopAt', 'mid'), minAtr: 0.5 });
}

function nqEsScalp(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const len = num(p, 'minutes', 5);
  if (P.ctx.tfMs > len * MIN) return [];
  const w = todayWin(P, NY, 570, len);
  if (!w) return [];
  return rangeBreak(P, p, id, w, { tz: NY, validEnd: 570 + len + 55, label: `NY ${len}-minute opening range`, stopMode: 'mid', rs: [1, 2], time: 'flat by 10:30 New York', score: 50 });
}

function ibDet(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const len = num(p, 'minutes', 60);
  if (P.ctx.tfMs > 30 * MIN) return [];
  const w = todayWin(P, NY, 570, len);
  if (!w) return [];
  const mode = str(p, 'mode', 'both');
  const out: Array<SetupSignal | null> = [];
  if (mode !== 'fade') out.push(...rangeBreak(P, p, id + '', w, { tz: NY, validEnd: 900, label: 'Initial balance (09:30–10:30 NY)', stopMode: 'mid', time: 'flat by 16:00 New York', extra: ['Range extension'] }));
  if (mode !== 'breakout') out.push(...rangeFail(P, p, id, w, NY, 900, 'Initial balance (09:30–10:30 NY)'));
  return out;
}

// ── Overnight high/low (Globex 18:00 → 09:30 NY) ────────────────────────────────────────────────────────

function overnight(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ny = tzArr(P, NY);
  const L = P.L;
  if (!inWin(ny.min[L], 570, 390)) return [];
  const { list, of } = days(P, NY, 1080);
  const sess = list[of[L]];
  let h = -Infinity, l = Infinity, i0 = -1, i1 = -1;
  for (let i = sess.i0; i <= L; i++) if (!inWin(ny.min[i], 570, 390)) { h = Math.max(h, P.h[i]); l = Math.min(l, P.l[i]); if (i0 < 0) i0 = i; i1 = i; }
  if (i0 < 0 || i1 - i0 < 3) return [];
  const out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.15) * P.A;
  for (const [lvl, side] of [[h, 'high'], [l, 'low']] as const) {
    const dirRej: Dir = side === 'high' ? 'short' : 'long';
    const s = dirRej === 'long' ? 1 : -1;
    let touchedBefore = false;
    for (let i = i1 + 1; i < L; i++) if (side === 'high' ? P.h[i] > lvl : P.l[i] < lvl) { touchedBefore = true; break; }
    // rejection: first poke beyond ON extreme closes back inside
    if (!touchedBefore && (side === 'high' ? P.h[L] > lvl && P.c[L] < lvl : P.l[L] < lvl && P.c[L] > lvl)) {
      out.push(mk(id, P, { dir: dirRej, state: 'triggered', anchor: P.t[i0], score: 52, entry: P.c[L], stop: (side === 'high' ? P.h[L] : P.l[L]) - s * buf, targets: [(h + l) / 2, side === 'high' ? l : h],
        reasons: [`Overnight ${side} ${fmtP(P, lvl)} (Globex 18:00–09:30 NY) swept in RTH`, 'Closed back inside the overnight range'], how: 'Enter at the close back inside.',
        invalidation: 'Acceptance beyond the overnight extreme.', management: mgmt(dirRej, { trail: 'none', extra: 'TP1 = overnight midpoint.' }) }));
    }
    // break and hold: close beyond at L-1 (first), L holds
    const dirB: Dir = side === 'high' ? 'long' : 'short';
    const sb = dirB === 'long' ? 1 : -1;
    let firstClose = -1;
    for (let i = i1 + 1; i <= L; i++) if ((P.c[i] - lvl) * sb > 0) { firstClose = i; break; }
    if (firstClose === L - 1 && (P.c[L] - lvl) * sb > 0 && ((dirB === 'long' ? P.l[L] : P.h[L]) - lvl) * sb > -0.2 * P.A) {
      out.push(mk(id, P, { dir: dirB, state: 'triggered', anchor: P.t[i0], score: 50 + confluence(P, dirB).pts, entry: P.c[L], stop: lvl - sb * (0.3 * P.A + buf), targets: [lvl + sb * (h - l)],
        reasons: [`Overnight ${side} ${fmtP(P, lvl)} broken and held for a second bar`], how: 'Enter at the close of the hold bar.', invalidation: 'Close back inside the overnight range.',
        management: mgmt(dirB, { time: 'flat by 16:00 New York' }) }));
    }
  }
  return out;
}

// ── News fade / straddle ────────────────────────────────────────────────────────────────────────────────

function news(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ny = tzArr(P, NY);
  const L = P.L, k = num(p, 'k', 2.5), mode = str(p, 'mode', 'fade'), buf = num(p, 'buf', 0.2) * P.A;
  const times = str(p, 'times', '08:30,10:00,14:00').split(',').map((x) => hhmm(x.trim())).filter((x) => Number.isFinite(x));
  const out: Array<SetupSignal | null> = [];
  for (const t0 of times) {
    // spike bar: within [t0, t0+15) today, range ≥ k × ATR before it
    let j = -1;
    for (let i = L; i >= Math.max(1, L - 30) && ny.day[i] === ny.day[L]; i--) if (inWin(ny.min[i], t0, 15) && P.h[i] - P.l[i] >= k * atrAt(P, i - 1)) j = i;
    if (mode !== 'straddle' && j >= 0 && j < L && L - j <= 3) {
      const up = P.c[j] > P.o[j];
      const mid = (P.h[j] + P.l[j]) / 2;
      let f = -1;
      for (let i = j + 1; i <= L; i++) if (up ? P.c[i] < mid : P.c[i] > mid) { f = i; break; }
      if (f === L) {
        const dir: Dir = up ? 'short' : 'long';
        const s = dir === 'long' ? 1 : -1;
        let ext = up ? -Infinity : Infinity;
        for (let i = j; i <= L; i++) ext = up ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
        out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[j], score: 48, entry: P.c[L], stop: ext - s * buf, targets: [P.o[j]],
          reasons: [`News-time spike at ${String(Math.floor(t0 / 60)).padStart(2, '0')}:${String(t0 % 60).padStart(2, '0')} NY: ${((P.h[j] - P.l[j]) / atrAt(P, j - 1)).toFixed(1)}×ATR`, 'Close back through the spike midpoint (fade)'],
          how: 'Fade at the close back through the spike midpoint; spreads are wide right after releases.', invalidation: 'New spike extreme.',
          management: mgmt(dir, { trail: 'none', time: 'exit within 30 minutes', extra: 'TP1 = pre-release price.' }), meta: { release: t0 } }));
      }
    }
    if (mode !== 'fade') {
      const tfMin = Math.max(1, Math.round(P.ctx.tfMs / MIN));
      const pre = ny.min[L] >= t0 - 10 && ny.min[L] + tfMin <= t0;
      if (pre && L >= 5) {
        let h = -Infinity, l = Infinity;
        for (let i = L - 4; i <= L; i++) { h = Math.max(h, P.h[i]); l = Math.min(l, P.l[i]); }
        const anchorT = P.t[L] + (t0 - ny.min[L]) * MIN;
        for (const dir of ['long', 'short'] as Dir[]) {
          const s = dir === 'long' ? 1 : -1, e = (dir === 'long' ? h : l) + s * 0.1 * P.A;
          out.push(mk(id, P, { dir, state: 'forming', anchor: anchorT, score: 35, type: 'stop', entry: e, stop: (h + l) / 2 - s * buf, targets: [e + s * k * P.A], reasons: [`Straddle before the ${String(Math.floor(t0 / 60)).padStart(2, '0')}:${String(t0 % 60).padStart(2, '0')} NY release`],
            waitingFor: ['the release spike to close beyond the bracket'], how: 'OCO stop orders above/below the pre-release range; expect slippage.', invalidation: 'No move within 15 minutes of the release.',
            management: mgmt(dir, { trail: 'atr', time: 'exit within 30 minutes' }), expires: 4 }));
        }
      }
      if (j === L) {
        let h = -Infinity, l = Infinity;
        for (let i = Math.max(0, L - 5); i < L; i++) { h = Math.max(h, P.h[i]); l = Math.min(l, P.l[i]); }
        const dir: Dir | null = P.c[L] > h + 0.1 * P.A ? 'long' : P.c[L] < l - 0.1 * P.A ? 'short' : null;
        if (dir) {
          const s = dir === 'long' ? 1 : -1;
          const anchorT = P.t[L] - (ny.min[L] - t0) * MIN;
          out.push(mk(id, P, { dir, state: 'triggered', anchor: anchorT, score: 42, entry: P.c[L], stop: (h + l) / 2 - s * buf, targets: [], reasons: ['Release spike closed beyond the straddle bracket'],
            how: 'Straddle leg filled; hold only while momentum persists.', invalidation: 'Close back inside the pre-release range.', management: mgmt(dir, { trail: 'atr', time: 'exit within 30 minutes' }) }));
        }
      }
    }
  }
  return out;
}

// ── Gaps ────────────────────────────────────────────────────────────────────────────────────────────────

function gapFill(P: Prep, p: Params, id: string, weekendOnly: boolean): Array<SetupSignal | null> {
  const { list } = days(P, P.ctx.tz);
  if (list.length < 2) return [];
  const today = list[list.length - 1], prev = list[list.length - 2];
  const weekend = P.t[today.i0] - P.t[prev.i1] >= 36 * HOUR;
  if (weekendOnly && !weekend) return [];
  const gap = P.o[today.i0] - prev.c;
  const dA = dailyAtr(P, P.ctx.tz);
  if (Math.abs(gap) < num(p, 'minGap', 0.25) * dA) return [];
  const dir: Dir = gap > 0 ? 'short' : 'long';
  const s = dir === 'long' ? 1 : -1;
  const L = P.L;
  let filled = false;
  for (let i = today.i0; i < L; i++) if (dir === 'short' ? P.l[i] <= prev.c : P.h[i] >= prev.c) { filled = true; break; }
  if (filled) return [];
  const orEdge = dir === 'short' ? P.l[today.i0] : P.h[today.i0];
  let first = -1;
  for (let i = today.i0 + 1; i <= L; i++) if ((P.c[i] - orEdge) * s > 0) { first = i; break; }
  let ext = dir === 'short' ? -Infinity : Infinity;
  for (let i = today.i0; i <= L; i++) ext = dir === 'short' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
  const buf = num(p, 'buf', 0.15) * P.A;
  const reasons = [`${weekend ? 'Weekend gap' : 'Session gap'} ${gap > 0 ? 'up' : 'down'} ${fmtP(P, Math.abs(gap))} (${(Math.abs(gap) / dA).toFixed(2)}× daily range) vs prior close ${fmtP(P, prev.c)}`];
  const tg = [prev.c + gap / 2, prev.c];
  if (first === L) {
    return [mk(id, P, { dir, state: 'triggered', anchor: P.t[today.i0], score: 50 + (weekend ? 6 : 0), entry: P.c[L], stop: ext - s * buf, targets: tg,
      reasons: [...reasons, `Close ${dir === 'short' ? 'below' : 'above'} the opening bar ${dir === 'short' ? 'low' : 'high'} (gap failing)`],
      how: 'Enter at the close that breaks the opening bar against the gap.', invalidation: 'New extreme in the gap direction.',
      management: mgmt(dir, { trail: 'none', time: 'exit by the session close', extra: 'TP1 = half-gap fill, TP2 = full fill (prior close).' }), meta: { weekend: weekend ? 1 : 0 } })];
  }
  if (first < 0 && L - today.i0 < Math.max(4, Math.round((2 * HOUR) / Math.max(MIN, P.ctx.tfMs)))) {
    return [mk(id, P, { dir, state: 'forming', anchor: P.t[today.i0], score: 38, type: 'stop', entry: orEdge, stop: ext - s * buf, targets: tg, reasons,
      waitingFor: [`a close ${dir === 'short' ? 'below' : 'above'} ${fmtP(P, orEdge)} (opening bar)`], how: 'Stop order beyond the opening bar against the gap.',
      invalidation: 'Gap extends further without failing.', management: mgmt(dir, { trail: 'none' }), expires: 8, meta: { weekend: weekend ? 1 : 0 } })];
  }
  return [];
}

// ── Index & stock intraday ──────────────────────────────────────────────────────────────────────────────

function openingDrive(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const len = num(p, 'minutes', 10);
  if (P.ctx.tfMs > len * MIN) return [];
  const w = todayWin(P, NY, 570, len);
  if (!w || w.i1 !== P.L || !w.done) return [];
  const move = P.c[w.i1] - P.o[w.i0], rng = w.h - w.l;
  const loc = rng > 0 ? (P.c[w.i1] - w.l) / rng : 0.5;
  if (Math.abs(move) < num(p, 'minAtr', 1.5) * P.A || (move > 0 ? loc < 0.75 : loc > 0.25)) return [];
  const dir: Dir = move > 0 ? 'long' : 'short';
  const s = dir === 'long' ? 1 : -1;
  const buf = num(p, 'buf', 0.1) * P.A;
  return [mk(id, P, { dir, state: 'triggered', anchor: P.t[w.i0], score: 54 + confluence(P, dir).pts, entry: P.c[P.L], stop: (w.h + w.l) / 2 - s * buf, targets: [],
    reasons: [`Opening drive: first ${len} minutes moved ${fmtP(P, Math.abs(move))} (${(Math.abs(move) / P.A).toFixed(1)}×ATR)`, `Closed in the ${dir === 'long' ? 'top' : 'bottom'} quarter of the opening range`],
    how: 'Enter at the close of the drive window; drives rarely revisit the opening print.', invalidation: 'Price back through the drive midpoint.', management: mgmt(dir, { trail: 'atr', time: 'exit by 11:30 New York' }) })];
}

function orFade(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const len = num(p, 'minutes', 15);
  if (P.ctx.tfMs > len * MIN) return [];
  const w = todayWin(P, NY, 570, len);
  return w ? rangeFail(P, p, id, w, NY, 570 + len + 90, `${len}-minute opening range`) : [];
}

function premarketHigh(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ny = tzArr(P, NY);
  const L = P.L;
  if (!inWin(ny.min[L], 570, 390) || P.ctx.tfMs > 15 * MIN) return [];
  const pm = todayWin(P, NY, 240, 330);
  if (!pm || pm.i1 - pm.i0 < 3) return []; // extended-hours bars required
  const out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.15) * P.A;
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    const lvl = dir === 'long' ? pm.h : pm.l;
    let first = -1;
    for (let i = pm.i1 + 1; i <= L; i++) if (ny.min[i] >= 570 && (P.c[i] - lvl) * s > 0) { first = i; break; }
    const reasons = [`Pre-market ${dir === 'long' ? 'high' : 'low'} ${fmtP(P, lvl)} (04:00–09:30 NY)`];
    if (first === L) {
      out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[pm.i0], score: 52 + confluence(P, dir).pts, entry: P.c[L], stop: Math.min((dir === 'long' ? P.l[L] : P.h[L]) * s, (lvl - s * 0.25 * P.A) * s) * s - s * buf, targets: [],
        reasons: [...reasons, 'First regular-session close beyond it'], how: 'Enter on the close; the retest of the pre-market level is the add.', invalidation: 'Close back below the level.',
        management: mgmt(dir, { time: 'flat by 16:00 New York' }) }));
    } else if (first < 0 && (lvl - P.c[L]) * s > 0 && (lvl - P.c[L]) * s <= 0.5 * P.A) {
      out.push(mk(id, P, { dir, state: 'forming', anchor: P.t[pm.i0], score: 40, type: 'stop', entry: lvl + s * 0.05 * P.A, stop: lvl - s * (0.75 * P.A + buf), targets: [], reasons,
        waitingFor: [`a regular-session close ${dir === 'long' ? 'above' : 'below'} ${fmtP(P, lvl)}`], how: 'Stop order just beyond the pre-market extreme.', invalidation: 'Rejection 1×ATR away.', management: mgmt(dir), expires: 6 }));
    }
  }
  return out;
}

function powerHour(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const ny = tzArr(P, NY);
  const L = P.L;
  if (!inWin(ny.min[L], 900, 55) || P.ctx.tfMs > 15 * MIN) return [];
  const rth = todayWin(P, NY, 570, 390);
  if (!rth || L - rth.i0 < 6) return [];
  const { vw } = vwap(P, NY, 570);
  const dayOpen = P.o[rth.i0];
  const dir: Dir | null = P.c[L] > vw[L] && P.c[L] > dayOpen ? 'long' : P.c[L] < vw[L] && P.c[L] < dayOpen ? 'short' : null;
  if (!dir) return [];
  const s = dir === 'long' ? 1 : -1;
  let ext = dir === 'long' ? -Infinity : Infinity;
  for (let i = rth.i0; i < L; i++) ext = dir === 'long' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
  if (!((P.c[L] - ext) * s > 0)) return [];
  for (let i = rth.i0; i < L; i++) if (inWin(ny.min[i], 900, 60) && (P.c[i] - ext) * s > 0) return [];
  let sw = dir === 'long' ? Infinity : -Infinity;
  for (let i = Math.max(0, L - 6); i <= L; i++) sw = dir === 'long' ? Math.min(sw, P.l[i]) : Math.max(sw, P.h[i]);
  return [mk(id, P, { dir, state: 'triggered', anchor: P.t[L], score: 50 + confluence(P, dir).pts, entry: P.c[L], stop: sw - s * num(p, 'buf', 0.15) * P.A, targets: [], rs: [1, 2],
    reasons: [`Power hour (15:00–16:00 NY): close at a new session ${dir === 'long' ? 'high' : 'low'}`, `${dir === 'long' ? 'Above' : 'Below'} VWAP and the day open`],
    how: 'Enter at the close of the breakout bar.', invalidation: 'Close back through VWAP.', management: mgmt(dir, { trail: 'atr', time: 'flat at 15:59 New York' }) })];
}

// ── Day-of-week / calendar ──────────────────────────────────────────────────────────────────────────────

const dn = (y: number, m: number, d: number) => Math.floor(Date.UTC(y, m - 1, d) / DAY);
function nthWeekday(y: number, m: number, dow: number, n: number): number {
  const first = dn(y, m, 1);
  const fd = ymdOf(first).dow;
  return first + ((dow - fd + 7) % 7) + (n - 1) * 7;
}
function lastWeekday(y: number, m: number, dow: number): number {
  const last = dn(y, m + 1, 1) - 1;
  return last - ((ymdOf(last).dow - dow + 7) % 7);
}
function easter(y: number): number {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return dn(y, month, day);
}
const observed = (d: number) => { const w = ymdOf(d).dow; return w === 6 ? d - 1 : w === 0 ? d + 1 : d; };
const holCache = new Map<number, Set<number>>();
/** NYSE full-day holidays of year y as local day numbers. */
export function usHolidays(y: number): Set<number> {
  let s = holCache.get(y);
  if (s) return s;
  s = new Set<number>();
  const nyd = dn(y, 1, 1);
  if (ymdOf(nyd).dow !== 6) s.add(observed(nyd));
  s.add(nthWeekday(y, 1, 1, 3)).add(nthWeekday(y, 2, 1, 3)).add(easter(y) - 2).add(lastWeekday(y, 5, 1));
  if (y >= 2022) s.add(observed(dn(y, 6, 19)));
  s.add(observed(dn(y, 7, 4))).add(nthWeekday(y, 9, 1, 1)).add(nthWeekday(y, 11, 4, 4)).add(observed(dn(y, 12, 25)));
  holCache.set(y, s);
  return s;
}
export const isTradingDay = (d: number) => { const x = ymdOf(d); return x.dow !== 0 && x.dow !== 6 && !usHolidays(x.y).has(d); };
const nextTD = (d: number) => { let x = d + 1; while (!isTradingDay(x)) x++; return x; };

/** True when bar L is the first bar of its ctx.tz day (or a daily bar). */
function firstBarOfDay(P: Prep): { today: ReturnType<typeof days>['list'][number]; prev?: ReturnType<typeof days>['list'][number] } | null {
  const { list } = days(P, P.ctx.tz);
  const today = list[list.length - 1];
  return today.i0 === P.L ? { today, prev: list[list.length - 2] } : null;
}

function turnaroundTuesday(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const { list } = days(P, P.ctx.tz);
  if (list.length < 3) return [];
  const tue = list[list.length - 1], mon = list[list.length - 2], fri = list[list.length - 3];
  if (ymdOf(tue.key).dow !== 2 || ymdOf(mon.key).dow !== 1) return [];
  if (!(mon.c < mon.o && mon.c < fri.c)) return [];
  let first = -1;
  for (let i = tue.i0; i <= P.L; i++) if (P.c[i] > mon.c) { first = i; break; }
  if (first !== P.L) return [];
  let lo = mon.l;
  for (let i = tue.i0; i <= P.L; i++) lo = Math.min(lo, P.l[i]);
  return [mk(id, P, { dir: 'long', state: 'triggered', anchor: P.t[tue.i0], score: 45 + confluence(P, 'long').pts, entry: P.c[P.L], stop: lo - num(p, 'buf', 0.25) * P.A, targets: [mon.o, fri.c],
    reasons: [`Monday closed down (${fmtP(P, mon.c)} < open ${fmtP(P, mon.o)} and < Friday ${fmtP(P, fri.c)})`, "Tuesday trades back above Monday's close"],
    how: "Buy the first Tuesday close above Monday's close.", invalidation: "Tuesday breaks Monday's low.", management: mgmt('long', { trail: 'none', time: 'exit at the Wednesday close' }) })];
}

function seasonality(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const fb = firstBarOfDay(P);
  if (!fb || !fb.prev) return [];
  const d = fb.today.key;
  if (!isTradingDay(d)) return [];
  const nx = nextTD(d);
  const flags: string[] = [];
  let dir: Dir = 'long';
  const ym = ymdOf(d), ymn = ymdOf(nx), ymnn = ymdOf(nextTD(nx));
  if (ymn.m !== ym.m) flags.push('turn-of-month (last trading day → 3rd trading day)');
  if (nx - d > 1 && [...Array(nx - d - 1).keys()].some((k) => usHolidays(ymdOf(d + k + 1).y).has(d + k + 1))) flags.push('pre-holiday (US market holiday next)');
  const dA = dailyAtr(P, P.ctx.tz);
  if (ymn.m === ym.m && ymnn.m !== ym.m) {
    const { list } = days(P, P.ctx.tz);
    const mStart = list.find((x) => ymdOf(x.key).m === ym.m && ymdOf(x.key).y === ym.y);
    if (mStart) {
      const mtd = fb.prev.c - mStart.o;
      if (Math.abs(mtd) >= 2 * dA) { flags.push(`month-end rebalancing against a ${mtd > 0 ? 'strong' : 'weak'} month`); dir = mtd > 0 ? 'short' : 'long'; }
    }
  }
  if (!flags.length) return [];
  const s = dir === 'long' ? 1 : -1;
  const risk = num(p, 'stopDaily', 1) * dA;
  return [mk(id, P, { dir, state: 'triggered', anchor: P.t[P.L], score: 38 + flags.length * 6 + confluence(P, dir).pts, entry: P.c[P.L], stop: P.c[P.L] - s * risk, targets: [], rs: [1, 2],
    reasons: flags.map((f) => `Seasonality flag: ${f}`), how: 'Small-size calendar bias entry at the first bar of the flagged day.', invalidation: 'Stop at 1× average daily range.',
    management: mgmt(dir, { trail: 'none', time: 'exit at the end of the seasonal window (3rd trading day of the month / day after the holiday)' }), meta: { flags: flags.length } })];
}

function eomReversal(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const { list } = days(P, P.ctx.tz);
  if (list.length < 5) return [];
  const today = list[list.length - 1], prev = list[list.length - 2];
  const wk = (d: number) => { let x = d + 1; while ([0, 6].includes(ymdOf(x).dow)) x++; return x; };
  const ym = ymdOf(today.key);
  const n1 = wk(today.key), n2 = wk(n1);
  if (!(ymdOf(n1).m !== ym.m || ymdOf(n2).m !== ym.m)) return []; // last two weekdays of the month
  const mStart = list.find((x) => ymdOf(x.key).m === ym.m && ymdOf(x.key).y === ym.y);
  if (!mStart) return [];
  const mtd = prev.c - mStart.o, dA = dailyAtr(P, P.ctx.tz);
  if (Math.abs(mtd) < num(p, 'minMove', 2) * dA) return [];
  const dir: Dir = mtd > 0 ? 'short' : 'long';
  const s = dir === 'long' ? 1 : -1;
  const lvl = dir === 'short' ? prev.l : prev.h;
  let first = -1;
  for (let i = today.i0; i <= P.L; i++) if ((P.c[i] - lvl) * s > 0) { first = i; break; }
  if (first !== P.L) return [];
  let ext = dir === 'short' ? -Infinity : Infinity;
  for (let i = today.i0; i <= P.L; i++) ext = dir === 'short' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
  return [mk(id, P, { dir, state: 'triggered', anchor: P.t[today.i0], score: 45, entry: P.c[P.L], stop: ext - s * num(p, 'buf', 0.25) * P.A, targets: [],
    reasons: [`Month-to-date ${mtd > 0 ? 'up' : 'down'} ${(Math.abs(mtd) / dA).toFixed(1)}× daily range: month-end rebalancing flows lean ${dir === 'long' ? 'buying' : 'selling'}`, `Close through the prior day ${dir === 'short' ? 'low' : 'high'}`],
    how: 'Enter at the close through the prior-day extreme in the last two days of the month (London 16:00 fix is the usual flow time).', invalidation: "New extreme beyond today's.",
    management: mgmt(dir, { trail: 'none', time: 'exit at the first close of the new month' }) })];
}

function firstRedDay(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const { list } = days(P, P.ctx.tz);
  const n = num(p, 'run', 3);
  if (list.length < n + 3) return [];
  const today = list[list.length - 1], r = list[list.length - 2];
  const dA = dailyAtr(P, P.ctx.tz);
  const out: Array<SetupSignal | null> = [];
  for (const dir of ['short', 'long'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    // short: green run then first red day; long: red run then first green day
    const isRev = dir === 'short' ? r.c < r.o : r.c > r.o;
    if (!isRev) continue;
    let ok = true;
    for (let k = 3; k < 3 + n; k++) { const d = list[list.length - k]; if (dir === 'short' ? !(d.c > d.o) : !(d.c < d.o)) { ok = false; break; } }
    if (!ok) continue;
    const runStart = list[list.length - 2 - n], runEnd = list[list.length - 3];
    if (Math.abs(runEnd.c - runStart.c) < num(p, 'minRun', 3) * dA) continue;
    const lvl = dir === 'short' ? r.l : r.h;
    let first = -1;
    for (let i = today.i0; i <= P.L; i++) if ((dir === 'short' ? P.l[i] <= lvl : P.h[i] >= lvl)) { first = i; break; }
    const stop = (dir === 'short' ? r.h : r.l) + -s * num(p, 'buf', 0.25) * P.A;
    const reasons = [`${n} ${dir === 'short' ? 'green' : 'red'} days (${fmtP(P, Math.abs(runEnd.c - runStart.c))}, ${(Math.abs(runEnd.c - runStart.c) / dA).toFixed(1)}× daily range)`, `First ${dir === 'short' ? 'red' : 'green'} day closed`];
    const common = { dir, anchor: P.t[r.i0], type: 'stop' as const, entry: lvl - s * 0, stop, targets: [], how: `Stop order at the first ${dir === 'short' ? 'red' : 'green'} day's ${dir === 'short' ? 'low' : 'high'} ${fmtP(P, lvl)}.`,
      invalidation: `Price ${dir === 'short' ? 'above' : 'below'} the ${dir === 'short' ? 'red' : 'green'} day's ${dir === 'short' ? 'high' : 'low'}.`, management: mgmt(dir, { trail: 'swing', time: 'reassess after 3 days' }) };
    if (first === P.L) out.push(mk(id, P, { ...common, state: 'triggered', score: 50 + confluence(P, dir).pts, reasons: [...reasons, `Broke the ${dir === 'short' ? 'low' : 'high'} today`] }));
    else if (first < 0) out.push(mk(id, P, { ...common, state: 'forming', score: 40, reasons, waitingFor: [`a break of ${fmtP(P, lvl)} today`], expires: Math.max(4, Math.round(DAY / Math.max(MIN, P.ctx.tfMs))) }));
  }
  return out;
}

function firstPullback(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const L = P.L, out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.2) * P.A;
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    const ext = (i: number) => (dir === 'long' ? P.h[i] : P.l[i]);
    const opp = (i: number) => (dir === 'long' ? P.l[i] : P.h[i]);
    let tI = L - 1;
    for (let i = L - 1; i >= Math.max(1, L - 8); i--) if ((ext(i) - ext(tI)) * s > 0) tI = i;
    const pb = L - tI; // bars since the extreme, incl. L
    if (pb < 2 || pb > 6) continue;
    let bI = tI;
    for (let i = tI; i >= Math.max(0, tI - 8); i--) if ((opp(i) - opp(bI)) * s < 0) bI = i;
    const leg = (ext(tI) - opp(bI)) * s;
    if (leg < num(p, 'legAtr', 3) * P.A || tI - bI < 2) continue;
    let clean = true;
    for (let i = bI + 2; i <= tI; i++) if ((ext(i) - ext(i - 1)) * s < 0 && (ext(i - 1) - ext(i - 2)) * s < 0) { clean = false; break; }
    let pbExt = ext(tI);
    for (let i = tI + 1; i <= L; i++) pbExt = dir === 'long' ? Math.min(pbExt, P.l[i]) : Math.max(pbExt, P.h[i]);
    const retr = (ext(tI) - pbExt) * s / leg;
    if (!clean || retr > 0.5) continue;
    const trig = (P.c[L] - ext(L - 1)) * s > 0 && (dir === 'long' ? bull(P, L) : bear(P, L));
    const common = { dir, anchor: P.t[tI], stop: pbExt - s * buf, targets: [ext(tI), ext(tI) + s * leg],
      reasons: [`Impulse ${fmtP(P, leg)} (${(leg / P.A).toFixed(1)}×ATR) without a prior pullback`, `First pullback ${(retr * 100).toFixed(0)}% of the leg`],
      how: 'Enter when a bar closes beyond the prior bar (pullback over).', invalidation: 'Pullback exceeds 50% of the impulse.', management: mgmt(dir, { extra: 'TP1 = impulse extreme, TP2 = measured leg.' }) };
    if (trig) out.push(mk(id, P, { ...common, state: 'triggered', score: 55 + confluence(P, dir).pts, entry: P.c[L] }));
    else out.push(mk(id, P, { ...common, state: 'forming', score: 40, type: 'stop', entry: ext(L) + s * 0.02 * P.A, waitingFor: [`a close beyond the prior bar ${dir === 'long' ? 'high' : 'low'}`], expires: 4 }));
  }
  return out;
}

// ── Levels: PDH/PDL, weekly/monthly open, round numbers ─────────────────────────────────────────────────

function pdhPdl(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const { list } = days(P, P.ctx.tz);
  if (list.length < 2 || P.ctx.tfMs >= DAY) return [];
  const today = list[list.length - 1], prev = list[list.length - 2], L = P.L;
  if (today.i0 >= L) return [];
  const buf = num(p, 'buf', 0.2) * P.A, out: Array<SetupSignal | null> = [];
  for (const [lvl, side] of [[prev.h, 'high'], [prev.l, 'low']] as const) {
    const bd: Dir = side === 'high' ? 'long' : 'short', sb = bd === 'long' ? 1 : -1;
    let fc = -1, poke = -1;
    for (let i = today.i0; i <= L; i++) {
      if (fc < 0 && (P.c[i] - lvl) * sb > 0) fc = i;
      if (poke < 0 && ((side === 'high' ? P.h[i] : P.l[i]) - lvl) * sb > 0) poke = i;
    }
    const nm = side === 'high' ? 'PDH' : 'PDL';
    if (fc === L - 1 && (P.c[L] - lvl) * sb > 0 && ((bd === 'long' ? P.l[L] : P.h[L]) - lvl) * sb > -0.2 * P.A) {
      out.push(mk(id, P, { dir: bd, state: 'triggered', anchor: P.t[L - 1], score: 50 + confluence(P, bd).pts, entry: P.c[L], stop: Math.min((bd === 'long' ? P.l[L - 1] : P.h[L - 1]) * sb, (lvl - sb * 0.3 * P.A) * sb) * sb - sb * buf, targets: [],
        reasons: [`${nm} ${fmtP(P, lvl)} broken on a close and held`], how: 'Enter at the close of the hold bar.', invalidation: `Close back ${bd === 'long' ? 'below' : 'above'} ${nm}.`, management: mgmt(bd) }));
    } else if (fc === L) {
      out.push(mk(id, P, { dir: bd, state: 'forming', anchor: P.t[L], score: 40, entry: P.c[L], stop: lvl - sb * (0.3 * P.A + buf), targets: [], reasons: [`Close through ${nm} ${fmtP(P, lvl)}`],
        waitingFor: ['the next bar to hold beyond the level'], how: 'Enter if the next bar holds.', invalidation: 'Next bar closes back inside.', management: mgmt(bd), expires: 1 }));
    }
    const rd: Dir = side === 'high' ? 'short' : 'long', sr = rd === 'long' ? 1 : -1;
    if (poke === L && fc < 0 && (P.c[L] - lvl) * sr > 0) {
      out.push(mk(id, P, { dir: rd, state: 'triggered', anchor: P.t[L], score: 50 + confluence(P, rd).pts, entry: P.c[L], stop: (side === 'high' ? P.h[L] : P.l[L]) - sr * buf, targets: [(prev.h + prev.l) / 2],
        reasons: [`First poke through ${nm} ${fmtP(P, lvl)} rejected (close back inside)`], how: 'Enter at the rejection close.', invalidation: `Close beyond ${nm}.`, management: mgmt(rd, { extra: 'TP1 = prior-day midpoint.' }) }));
    }
  }
  return out;
}

function openReactions(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const z = tzArr(P, P.ctx.tz);
  const L = P.L;
  const weekOf = (d: number) => Math.floor((d + 4) / 7); // weeks start Sunday (FX opens Sunday evening)
  const monthOf = (d: number) => { const x = ymdOf(d); return x.y * 12 + x.m; };
  const out: Array<SetupSignal | null> = [];
  const tol = 0.1 * P.A, buf = num(p, 'buf', 0.2) * P.A;
  for (const [name, keyOf] of [['Weekly open', weekOf], ['Monthly open', monthOf]] as const) {
    const k = keyOf(z.day[L]);
    let i0 = L;
    while (i0 > 0 && keyOf(z.day[i0 - 1]) === k) i0--;
    if (i0 === 0 || L - i0 < 5) continue;
    const lvl = P.o[i0];
    for (const dir of ['long', 'short'] as Dir[]) {
      const s = dir === 'long' ? 1 : -1;
      const ext = dir === 'long' ? P.l[L] : P.h[L];
      if (!((ext - lvl) * s <= tol && (P.c[L] - lvl) * s > 0 && rejects(P, L, dir))) continue;
      let away = false;
      for (let i = Math.max(i0, L - 10); i < L; i++) if ((P.c[i] - lvl) * s >= P.A) away = true;
      if (!away) continue;
      out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[L], score: 46 + (name === 'Monthly open' ? 6 : 0) + confluence(P, dir).pts, entry: P.c[L], stop: Math.min(ext * s, (lvl - tol) * s) * s - s * buf, targets: [],
        reasons: [`${name} ${fmtP(P, lvl)} retested from ${dir === 'long' ? 'above' : 'below'} and rejected`], how: 'Enter at the rejection close.', invalidation: `Close through the ${name.toLowerCase()}.`,
        management: mgmt(dir) }));
    }
  }
  return out;
}

function roundStep(P: Prep, p: Params): number {
  const fixed = num(p, 'step', 0);
  if (fixed > 0) return fixed;
  const raw = dailyAtr(P, P.ctx.tz) / 2;
  if (!(raw > 0)) return 0;
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * e >= raw) return m * e;
  return 10 * e;
}

function roundNumbers(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const step = roundStep(P, p);
  if (!(step > 0)) return [];
  const L = P.L, tol = 0.1 * P.A, buf = num(p, 'buf', 0.2) * P.A;
  const out: Array<SetupSignal | null> = [];
  const base = Math.round(P.c[L] / step);
  for (let k = base - 1; k <= base + 1; k++) {
    const lvl = +(k * step).toPrecision(12);
    for (const dir of ['long', 'short'] as Dir[]) {
      const s = dir === 'long' ? 1 : -1;
      const ext = dir === 'long' ? P.l[L] : P.h[L];
      const prevExt = dir === 'long' ? P.l[L - 1] : P.h[L - 1];
      if (!((ext - lvl) * s <= tol && (P.c[L] - lvl) * s > 0 && (prevExt - lvl) * s > tol && rejects(P, L, dir))) continue;
      out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[L], score: 44 + (k % 2 === 0 ? 4 : 0) + confluence(P, dir).pts, entry: P.c[L], stop: Math.min(ext * s, (lvl - tol) * s) * s - s * buf, targets: [lvl + s * step],
        reasons: [`Round number ${fmtP(P, lvl)} (step ${fmtP(P, step)}) tested and rejected`], how: 'Enter at the rejection close; stops cluster just beyond round numbers.', invalidation: 'Close through the round number.',
        management: mgmt(dir, { extra: 'TP = next round number.' }) }));
    }
  }
  return out;
}

// ── Stacey Burke three-day cycle ────────────────────────────────────────────────────────────────────────

function burke3Day(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const { list } = days(P, P.ctx.tz);
  if (list.length < 4 || P.ctx.tfMs >= DAY) return [];
  const today = list[list.length - 1], d2 = list[list.length - 2], d1 = list[list.length - 3], d0 = list[list.length - 4];
  const L = P.L, out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.2) * P.A;
  for (const dir of ['short', 'long'] as Dir[]) {
    const up = dir === 'short';
    const run = up ? d1.h > d0.h && d2.h > d1.h && d1.c > d0.c && d2.c > d1.c : d1.l < d0.l && d2.l < d1.l && d1.c < d0.c && d2.c < d1.c;
    if (!run) continue;
    const lvl = up ? d2.h : d2.l, s = up ? -1 : 1;
    let poked = -1, ext = up ? -Infinity : Infinity;
    for (let i = today.i0; i <= L; i++) {
      ext = up ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
      if (poked < 0 && (up ? P.h[i] > lvl : P.l[i] < lvl)) poked = i;
    }
    if (poked < 0) continue;
    let back = -1;
    for (let i = poked; i <= L; i++) if (up ? P.c[i] < lvl : P.c[i] > lvl) { if (i > poked || (up ? P.h[i] > lvl : P.l[i] < lvl)) { back = i; break; } }
    const reasons = [`Three-day ${up ? 'push up' : 'push down'} (higher ${up ? 'highs and closes' : 'lows and closes'} for 2 days, today = day 3)`, `Day 3 traded ${up ? 'above' : 'below'} the prior day ${up ? 'high' : 'low'} ${fmtP(P, lvl)}`];
    const tg = [today.o, up ? d2.l : d2.h];
    if (back === L) {
      out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[today.i0], score: 55 + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * buf, targets: tg, reasons: [...reasons, 'Closed back inside the prior-day range (failed day-3 extension)'],
        how: 'Enter at the close back inside; this is the day-3 reversal at the session extreme.', invalidation: `New day-3 extreme beyond ${fmtP(P, ext)}.`, management: mgmt(dir, { time: 'flat by the session close' }) }));
    } else if (back < 0) {
      out.push(mk(id, P, { dir, state: 'forming', anchor: P.t[today.i0], score: 42, type: 'stop', entry: lvl, stop: ext - s * buf, targets: tg, reasons,
        waitingFor: [`a close back ${up ? 'below' : 'above'} ${fmtP(P, lvl)}`], how: 'Wait for the failed extension close.', invalidation: 'Acceptance beyond the prior-day extreme.', management: mgmt(dir), expires: 12 }));
    }
  }
  return out;
}

const NP = (key: string, label: string, def: number, min: number, max: number, step: number) => ({ key, label, type: 'number' as const, default: def, min, max, step });
const SEL = (key: string, label: string, def: string, options: string[]) => ({ key, label, type: 'select' as const, default: def, options });
const BUF10 = { ...P_BUF, default: 0.1 };

export const SESSION_DETECTORS: Detector[] = [
  define({ id: 'sess_london_breakout', name: 'London breakout (Asian range)', family: SESS, summary: 'Asian range = Tokyo 09:00–15:00; first close beyond it in the London 08:00–11:00 window (London time); stop at the range mid.', style: ['day'], minBars: 60, maxTf: HOUR,
    params: [BUF10, SEL('londonOpen', 'London window start', '08:00', ['07:00', '08:00']), NP('window', 'Window (min)', 180, 30, 480, 15), SEL('stopAt', 'Stop at', 'mid', ['mid', 'opposite']), NP('minAtr', 'Min range (×ATR)', 1, 0, 10, 0.5), NP('maxAtr', 'Max range (×ATR)', 12, 2, 40, 1)], run: londonBreakout }),
  define({ id: 'sess_ny_open_momentum', name: 'New York open momentum', family: SESS, summary: 'First 15 minutes after 09:30 NY move decisively; enter on the break of that range in the same direction until 11:00 NY.', style: ['day', 'scalp'], minBars: 30, maxTf: 15 * MIN,
    params: [BUF10, NP('minutes', 'Drive window (min)', 15, 5, 60, 5)], run: nyOpenMomentum }),
  define({ id: 'sess_asia_mean_reversion', name: 'Asian range mean reversion', family: SESS, summary: 'Quiet Tokyo session (range ≤ 4×ATR after 2 h); fade rejections at the range edges toward the midpoint, flat before London.', style: ['scalp', 'day'], minBars: 30, maxTf: 30 * MIN,
    params: [{ ...P_BUF, default: 0.15 }, NP('maxAtr', 'Max range (×ATR)', 4, 1, 15, 0.5)], run: asiaMeanRev }),
  define({ id: 'sess_orb', name: 'Opening range breakout', family: SESS, summary: 'Configurable zone/open/minutes (default 09:30 NY, 15 min); first close beyond the range within 2 h; stop at mid; targets 1× and 2× range.', style: ['day', 'scalp'], minBars: 20, maxTf: HOUR,
    params: [BUF10, SEL('zone', 'Session zone', NY, [NY, LON, TKY, 'ctx']), { key: 'open', label: 'Open (HH:MM)', type: 'select', default: '09:30', options: ['08:00', '09:00', '09:30', '10:00'] }, NP('minutes', 'Range minutes', 15, 1, 120, 1), NP('validMin', 'Valid for (min)', 120, 15, 480, 15), SEL('stopAt', 'Stop at', 'mid', ['mid', 'opposite'])], run: orb }),
  define({ id: 'sess_news_fade', name: 'News spike fade / straddle', family: SESS, summary: 'Release times (NY, default 08:30/10:00/14:00): spike ≥ 2.5×ATR then a close back through its midpoint = fade; straddle mode brackets the pre-release range.', style: ['scalp'], minBars: 30, maxTf: 15 * MIN, risk: 'elevated',
    params: [{ ...P_BUF, default: 0.2 }, { key: 'times', label: 'Release times NY (comma list)', type: 'select', default: '08:30,10:00,14:00', options: ['08:30,10:00,14:00', '08:30', '10:00', '14:00'] }, NP('k', 'Spike (×ATR)', 2.5, 1, 10, 0.5), SEL('mode', 'Mode', 'fade', ['fade', 'straddle', 'both'])], run: news }),
  define({ id: 'sess_gap_fill', name: 'Gap fill', family: SESS, summary: 'Session open gaps ≥ 0.25× daily range from the prior close (weekend gaps flagged); fade once price closes back through the opening bar; targets half and full fill.', style: ['day'], minBars: 30, maxTf: HOUR,
    params: [{ ...P_BUF, default: 0.15 }, NP('minGap', 'Min gap (× daily range)', 0.25, 0.05, 3, 0.05)], run: (P, p, id) => gapFill(P, p, id, false) }),
  define({ id: 'sess_burke_3day', name: 'Stacey Burke 3-day cycle', family: SESS, summary: 'Two days of higher highs/closes (lower for shorts); on day 3 the push beyond the prior-day high fails and closes back inside → reversal.', style: ['day'], minBars: 100, maxTf: HOUR,
    params: [{ ...P_BUF, default: 0.2 }], run: burke3Day }),
  define({ id: 'idx_opening_drive', name: 'Opening drive', family: IDX, summary: 'First 10 minutes after 09:30 NY move ≥ 1.5×ATR and close in the extreme quarter; enter at the end of the drive, stop at its midpoint.', style: ['day', 'scalp'], minBars: 30, maxTf: 10 * MIN,
    params: [BUF10, NP('minutes', 'Drive minutes', 10, 2, 30, 1), NP('minAtr', 'Min move (×ATR)', 1.5, 0.5, 6, 0.1)], run: openingDrive }),
  define({ id: 'idx_or_fade', name: 'Opening range fade', family: IDX, summary: 'Break of the 15-minute opening range that closes back inside within 3 bars → fade to the mid/opposite side.', style: ['day', 'scalp'], minBars: 30, maxTf: 15 * MIN,
    params: [BUF10, NP('minutes', 'Range minutes', 15, 5, 60, 5)], run: orFade }),
  define({ id: 'idx_first_pullback', name: 'First pullback', family: IDX, summary: 'Clean impulse ≥ 3×ATR with no prior pullback; first 2–6 bar pullback holding ≤ 50%; enter on a close beyond the prior bar.', style: ['day', 'swing'], minBars: 30,
    params: [{ ...P_BUF, default: 0.2 }, NP('legAtr', 'Min impulse (×ATR)', 3, 1, 10, 0.5)], run: firstPullback }),
  define({ id: 'idx_first_red_day', name: 'First red day / first green day', family: IDX, summary: '3+ green days (≥ 3× daily range) then the first red day; short the break of its low (mirror for longs).', style: ['swing', 'day'], minBars: 30,
    params: [P_BUF, NP('run', 'Run days', 3, 2, 8, 1), NP('minRun', 'Min run (× daily range)', 3, 1, 10, 0.5)], run: firstRedDay }),
  define({ id: 'idx_premarket_high', name: 'Pre-market high / low break', family: IDX, summary: 'Only when extended-hours bars (04:00–09:30 NY) exist; first regular-session close beyond the pre-market high (or low).', style: ['day', 'scalp'], minBars: 30, maxTf: 15 * MIN,
    params: [{ ...P_BUF, default: 0.15 }], run: premarketHigh }),
  define({ id: 'idx_power_hour', name: 'Power hour momentum', family: IDX, summary: '15:00–16:00 NY: first close at a new session high (low) while above (below) VWAP and the open; flat at 15:59.', style: ['scalp', 'day'], minBars: 30, maxTf: 15 * MIN,
    params: [{ ...P_BUF, default: 0.15 }], run: powerHour }),
  define({ id: 'idx_turnaround_tuesday', name: 'Turnaround Tuesday', family: IDX, summary: "Monday closes down (below its open and Friday's close); buy Tuesday's first close back above Monday's close; exit Wednesday.", style: ['swing', 'day'], minBars: 10,
    params: [P_BUF], run: turnaroundTuesday }),
  define({ id: 'idx_seasonality', name: 'Seasonality flags', family: IDX, summary: 'Turn-of-month (last trading day), pre-holiday (NYSE holidays) and month-end rebalancing flags; small long bias entry at the first bar of the flagged day.', style: ['swing'], minBars: 10,
    params: [NP('stopDaily', 'Stop (× daily range)', 1, 0.3, 4, 0.1)], run: seasonality }),
  define({ id: 'fut_ib', name: 'Initial balance breakout / fade', family: FUT, summary: 'IB = 09:30–10:30 NY. Breakout: first close beyond it (valid to 15:00). Fade: break that closes back inside within 3 bars.', style: ['day'], minBars: 30, maxTf: 30 * MIN,
    params: [BUF10, NP('minutes', 'IB minutes', 60, 30, 120, 15), SEL('mode', 'Mode', 'both', ['both', 'breakout', 'fade'])], run: ibDet }),
  define({ id: 'fut_overnight_hl', name: 'Overnight high / low plays', family: FUT, summary: 'Globex overnight (18:00–09:30 NY) high/low: RTH sweep and close back inside (fade) or a close beyond that holds a second bar (go).', style: ['day', 'scalp'], minBars: 60, maxTf: 30 * MIN,
    params: [{ ...P_BUF, default: 0.15 }], run: overnight }),
  define({ id: 'fut_nq_es_orb', name: 'NQ/ES opening-range scalp', family: FUT, summary: 'Time-window ORB: 09:30–09:35 NY range, break valid until 10:30, stop at mid, 1R/2R scalp targets.', style: ['scalp'], minBars: 20, maxTf: 5 * MIN,
    params: [BUF10, NP('minutes', 'Range minutes', 5, 1, 15, 1)], run: nqEsScalp }),
  define({ id: 'pa_pdh_pdl', name: 'PDH / PDL plays', family: 'Price action', summary: 'Prior-day high/low: close through and a second bar holding (break) or a first poke that closes back inside (rejection).', style: ['day', 'scalp'], minBars: 30,
    params: [{ ...P_BUF, default: 0.2 }], run: pdhPdl }),
  define({ id: 'pa_open_reactions', name: 'Weekly / monthly open reactions', family: 'Price action', summary: 'Price returns to the weekly (Sunday-start) or monthly open after being ≥ 1×ATR away and rejects it.', style: ['day', 'swing'], minBars: 30,
    params: [{ ...P_BUF, default: 0.2 }], run: openReactions }),
  define({ id: 'pa_round_numbers', name: 'Round-number reactions', family: 'Price action', summary: 'Psychological levels (step auto = nice number ≥ half the daily range, or fixed); first tag and rejection.', style: ['scalp', 'day'], minBars: 30,
    params: [{ ...P_BUF, default: 0.2 }, NP('step', 'Step (0 = auto)', 0, 0, 1e6, 0.0001)], run: roundNumbers }),
  define({ id: 'fx_weekend_gap', name: 'Friday close / Monday gap', family: 'Forex', summary: 'Weekend gap between the Friday close and the Sunday/Monday open; fade it once the opening bar fails; target the Friday close.', style: ['day'], minBars: 30, maxTf: HOUR,
    params: [{ ...P_BUF, default: 0.15 }, NP('minGap', 'Min gap (× daily range)', 0.15, 0.05, 3, 0.05)], run: (P, p, id) => gapFill(P, p, id, true) }),
  define({ id: 'fx_eom_reversal', name: 'End-of-month reversal', family: 'Forex', summary: 'Last two weekdays of the month after a ≥ 2× daily-range month-to-date move: close through the prior-day extreme against the move.', style: ['day', 'swing'], minBars: 30,
    params: [P_BUF, NP('minMove', 'Min MTD move (× daily range)', 2, 0.5, 10, 0.5)], run: eomReversal }),
];
