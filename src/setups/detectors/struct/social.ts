/**
 * LIST C: social-media strategies, written as rule-based detectors under the same contract (family 'Social media').
 * Popular names are mapped to concrete, testable rules; none of the marketing claims ("never loses") are implied.
 * SMT divergence needs ctx.peer (a correlated market on the same timeframe) and is silent without it.
 */
import { findPivots } from '../../../core/swings';
import { Detector, Dir, Params, SBar, SetupSignal } from '../../types';
import {
  HOUR, MIN, P_BUF, Prep, atrAt, bear, body, bull, confluence, dailyAtr, days, define, emaOf, fmtP, memo, mk, mgmt, nextLevel, nextSwing, num, pivots, rejects, rsiOf,
  structure, swings, tzArr, ymdOf, levels, range, str,
} from './core';
import { bosEvents, fvgs, Gap, killZone, sessionLevels, zoneRetest } from './smc';
import { asiaRangeFor, rangeBreak, todayWin } from './sessions';
import { przState } from './fibHarmonic';

const FAM = 'Social media';
const NY = 'America/New_York';
const LON = 'Europe/London';
const GOLD = /XAU|GOLD/i;
const DAY = 86_400_000;
type Out = Array<SetupSignal | null>;
const sg = (d: Dir) => (d === 'long' ? 1 : -1);
const NP = (key: string, label: string, def: number, min: number, max: number, step: number) => ({ key, label, type: 'number' as const, default: def, min, max, step });

// ── Opening candle / 5-minute ORB / 2 lines / engulfing at key level ────────────────────────────────────

function openingCandle(P: Prep, p: Params, id: string): Out {
  const len = Number(str(p, 'minutes', '15'));
  if (P.ctx.tfMs > len * MIN) return [];
  const w = todayWin(P, NY, 570, len);
  return w ? rangeBreak(P, p, id, w, { tz: NY, validEnd: 570 + 150, label: `First ${len}-minute New York candle (09:30)`, stopMode: 'opposite', rs: [1, 2], score: 50, time: 'flat by 12:00 New York' }) : [];
}

function orb5(P: Prep, p: Params, id: string): Out {
  if (P.ctx.tfMs > 5 * MIN) return [];
  const w = todayWin(P, NY, 570, 5);
  return w ? rangeBreak(P, p, id, w, { tz: NY, validEnd: 720, label: '5-minute opening range (09:30–09:35 New York)', stopMode: str(p, 'stopAt', 'opposite'), rs: [1, 2, 3], score: 50, time: 'flat by 12:00 New York' }) : [];
}

function prevDay(P: Prep) {
  const { list } = days(P, P.ctx.tz);
  return list.length >= 2 ? { today: list[list.length - 1], prev: list[list.length - 2], list } : null;
}

function twoLines(P: Prep, p: Params, id: string): Out {
  const x = prevDay(P);
  if (!x || P.ctx.tfMs >= DAY || x.today.i0 >= P.L) return [];
  const { prev, today } = x, L = P.L, tol = 0.15 * P.A, buf = num(p, 'buf', 0.2) * P.A;
  const out: Out = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = sg(dir), lvl = dir === 'long' ? prev.l : prev.h, opp = dir === 'long' ? prev.h : prev.l;
    const ext = dir === 'long' ? P.l[L] : P.h[L];
    if (!((ext - lvl) * s <= tol && (P.c[L] - lvl) * s > 0 && rejects(P, L, dir))) continue;
    let first = true;
    for (let i = today.i0; i < L; i++) if (((dir === 'long' ? P.l[i] : P.h[i]) - lvl) * s <= tol) { first = false; break; }
    if (!first) continue;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[today.i0], score: 48 + confluence(P, dir).pts, entry: P.c[L], stop: Math.min(ext * s, (lvl - tol) * s) * s - s * buf, targets: [(prev.h + prev.l) / 2, opp],
      reasons: [`"2 lines only": prior-day ${dir === 'long' ? 'low' : 'high'} ${fmtP(P, lvl)} tagged and rejected`, `Opposite line ${fmtP(P, opp)} is the target`], how: 'Enter at the rejection close at the daily line.',
      invalidation: 'Close through the line.', management: mgmt(dir, { trail: 'none', extra: 'TP1 = mid of yesterday, TP2 = the other line.' }) }));
  }
  return out;
}

function engulfKey(P: Prep, p: Params, id: string): Out {
  const L = P.L;
  if (L < 2 || body(P, L) < 0.4 * P.A || body(P, L) <= body(P, L - 1)) return [];
  const dir: Dir | null = bull(P, L) && bear(P, L - 1) && P.c[L] >= P.o[L - 1] && P.o[L] <= P.c[L - 1] ? 'long' : bear(P, L) && bull(P, L - 1) && P.c[L] <= P.o[L - 1] && P.o[L] >= P.c[L - 1] ? 'short' : null;
  if (!dir) return [];
  const s = sg(dir), ext = dir === 'long' ? Math.min(P.l[L], P.l[L - 1]) : Math.max(P.h[L], P.h[L - 1]);
  let key: string | null = null;
  for (const x of levels(P)) if (Math.abs(x.price - ext) <= 0.5 * P.A) { key = `S/R ${fmtP(P, x.price)} (${x.touches} touches)`; break; }
  const pd = prevDay(P);
  if (!key && pd && P.ctx.tfMs < DAY) { const lv = dir === 'long' ? pd.prev.l : pd.prev.h; if (Math.abs(lv - ext) <= 0.5 * P.A) key = `prior-day ${dir === 'long' ? 'low' : 'high'} ${fmtP(P, lv)}`; }
  if (!key) return []; // key level only
  return [mk(id, P, { dir, state: 'triggered', anchor: P.t[L], score: 52 + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * num(p, 'buf', 0.2) * P.A,
    targets: [nextLevel(P, P.c[L], dir, 0.5 * P.A), nextSwing(P, P.c[L], dir)].filter((x): x is number => x !== undefined),
    reasons: [`${dir === 'long' ? 'Bullish' : 'Bearish'} engulfing`, `At key level: ${key}`], how: 'Enter at the close of the engulfing bar.', invalidation: 'Engulfing extreme broken.', management: mgmt(dir) })];
}

// ── Sweep → MSS/displacement → FVG (ICT 2022, Turtle Soup + FVG) ─────────────────────────────────────────

interface Liq { lvl: number; side: 'high' | 'low'; name: string }

function sweepMssFvg(P: Prep, p: Params, id: string, liqAt: (s: number) => Liq[], label: string, needDisp: boolean): Out {
  const st = structure(P, 2);
  const gaps = fvgs(P, 0.2);
  const look = num(p, 'look', 40), buf = num(p, 'buf', 0.25) * P.A;
  const out: Out = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = sg(dir);
    for (let sw = P.L - 1; sw >= Math.max(3, P.L - look); sw--) {
      const liq = liqAt(sw).find((x) => (dir === 'long' ? x.side === 'low' && P.l[sw] < x.lvl && P.c[sw] > x.lvl : x.side === 'high' && P.h[sw] > x.lvl && P.c[sw] < x.lvl));
      if (!liq) continue;
      const ext = dir === 'long' ? P.l[sw] : P.h[sw];
      let mss = -1;
      for (let i = sw + 1; i <= Math.min(P.L, sw + 20); i++) {
        if ((dir === 'long' ? P.l[i] < ext : P.h[i] > ext)) break;
        const opp = dir === 'long' ? st.shP[i] : st.slP[i];
        if (Number.isFinite(opp) && (P.c[i] - opp) * s > 0 && (!needDisp || body(P, i) >= atrAt(P, i))) { mss = i; break; }
      }
      if (mss < 0) continue;
      let g: Gap | undefined;
      for (let k = gaps.length - 1; k >= 0; k--) if (gaps[k].dir === dir && gaps[k].i > sw && gaps[k].i <= Math.min(P.L, mss + 2)) { g = gaps[k]; break; }
      if (!g) continue;
      const state = zoneRetest(P, dir, g.top, g.bot, Math.max(g.i, mss), 30);
      if (state) {
        out.push(mk(id, P, { dir, state, anchor: P.t[sw], score: (state === 'triggered' ? 58 : 45) + (killZone(P, P.L) ? 6 : 0), type: 'limit', entry: dir === 'long' ? g.top : g.bot, zone: [g.bot, g.top],
          stop: ext - s * buf, targets: [nextSwing(P, P.c[P.L], dir)].filter((x): x is number => x !== undefined), rs: [1, 2, 3],
          reasons: [`${label}: ${liq.name} ${fmtP(P, liq.lvl)} swept`, `Market-structure shift${needDisp ? ' with displacement (body ≥ 1×ATR)' : ''}`, `FVG ${fmtP(P, g.bot)}–${fmtP(P, g.top)}`],
          waitingFor: [`a retrace into the FVG at ${fmtP(P, dir === 'long' ? g.top : g.bot)}`], how: 'Limit in the FVG left by the displacement; stop beyond the sweep extreme.',
          invalidation: 'Sweep extreme taken out.', management: mgmt(dir, { extra: 'TP1 = opposing liquidity.' }), expires: 30 }));
      }
      break; // most recent sweep only
    }
  }
  return out;
}

function ict2022(P: Prep, p: Params, id: string): Out {
  const st = structure(P, 5);
  const sess = sessionLevels(P);
  return sweepMssFvg(P, p, id, (s) => [
    ...sess.filter((x) => x.at < s).map((x) => ({ lvl: x.lvl, side: x.side, name: x.name })),
    ...(Number.isFinite(st.slP[s - 1]) ? [{ lvl: st.slP[s - 1], side: 'low' as const, name: 'Swing low' }] : []),
    ...(Number.isFinite(st.shP[s - 1]) ? [{ lvl: st.shP[s - 1], side: 'high' as const, name: 'Swing high' }] : []),
  ], 'ICT 2022 model', true);
}

function turtleSoupFvg(P: Prep, p: Params, id: string): Out {
  const n = num(p, 'n', 20);
  return sweepMssFvg(P, p, id, (s) => {
    if (s - n - 2 < 0) return [];
    let hi = -Infinity, lo = Infinity;
    for (let i = s - n - 2; i <= s - 3; i++) { hi = Math.max(hi, P.h[i]); lo = Math.min(lo, P.l[i]); }
    return [{ lvl: hi, side: 'high', name: `${n}-bar high` }, { lvl: lo, side: 'low', name: `${n}-bar low` }];
  }, 'Turtle soup', false);
}

// ── Breaker / mitigation / rejection blocks, Unicorn, Breaker + FVG ─────────────────────────────────────

interface Block { dir: Dir; top: number; bot: number; kind: 'breaker' | 'mitigation'; ev: number; originI: number; j: number }

/** After an MSS in `dir`, the last opposite-close candle before the extreme that started it. Breaker if that extreme swept the prior swing, else mitigation. */
function blocks(P: Prep): Block[] {
  return memo(P, 'blocks', () => {
    const out: Block[] = [];
    const pv = pivots(P, 3);
    for (const e of bosEvents(P, 3)) {
      const s = sg(e.dir);
      let j = -1;
      for (let k = e.originI; k >= Math.max(0, e.originI - 10); k--) if (e.dir === 'long' ? bull(P, k) : bear(P, k)) { j = k; break; }
      if (j < 0 || (P.c[e.i] - (e.dir === 'long' ? P.h[j] : P.l[j])) * s <= 0) continue;
      const kind = e.dir === 'long' ? 'low' : 'high';
      let prior: number | undefined;
      for (const x of pv) if (x.kind === kind && x.i < e.originI - 1 && x.conf <= e.originI) prior = x.p;
      if (prior === undefined) continue;
      const swept = (prior - e.origin) * s > 0;
      out.push({ dir: e.dir, top: P.h[j], bot: P.l[j], kind: swept ? 'breaker' : 'mitigation', ev: e.i, originI: e.originI, j });
    }
    return out;
  });
}

function emitBlock(P: Prep, p: Params, id: string, b: Block, zone: [number, number], label: string[], base: number): SetupSignal | null {
  const [bot, top] = zone;
  const state = zoneRetest(P, b.dir, top, bot, b.ev, num(p, 'maxAge', 60));
  if (!state) return null;
  const s = sg(b.dir), buf = num(p, 'buf', 0.25) * P.A;
  const origin = b.dir === 'long' ? P.l[b.originI] : P.h[b.originI];
  return mk(id, P, { dir: b.dir, state, anchor: P.t[b.j], score: (state === 'triggered' ? base : base - 12) + confluence(P, b.dir).pts, type: 'limit', entry: b.dir === 'long' ? top : bot, zone: [bot, top],
    stop: Math.min((b.dir === 'long' ? bot : top) * s, origin * s) * s - s * buf, targets: [nextSwing(P, P.c[P.L], b.dir)].filter((x): x is number => x !== undefined), rs: [1, 2, 3],
    reasons: label, waitingFor: [`a return into ${fmtP(P, bot)}–${fmtP(P, top)}`], how: 'Limit at the block edge on the first return.', invalidation: 'Close through the block.',
    management: mgmt(b.dir), expires: 60 });
}

function blockDet(P: Prep, p: Params, id: string): Out {
  const out: Out = [];
  const bl = blocks(P);
  const seen = new Set<string>();
  for (let k = bl.length - 1; k >= 0 && seen.size < 4; k--) {
    const b = bl[k], key = b.kind + b.dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(emitBlock(P, p, id, b, [b.bot, b.top], [`${b.kind === 'breaker' ? 'Breaker' : 'Mitigation'} block (${b.dir === 'long' ? 'bullish' : 'bearish'}): ${b.kind === 'breaker' ? 'the swing swept prior liquidity, then structure broke' : 'failure swing (no new extreme), then structure broke'}`], 50));
  }
  // rejection block: long wick at a confirmed swing extreme, retested
  const sw = swings(P, 3);
  for (const x of sw.slice(-2)) {
    const dir: Dir = x.kind === 'high' ? 'short' : 'long';
    const wick = dir === 'short' ? P.h[x.i] - Math.max(P.o[x.i], P.c[x.i]) : Math.min(P.o[x.i], P.c[x.i]) - P.l[x.i];
    if (range(P, x.i) <= 0 || wick < 0.5 * range(P, x.i)) continue;
    const top = dir === 'short' ? P.h[x.i] : Math.min(P.o[x.i], P.c[x.i]), bot = dir === 'short' ? Math.max(P.o[x.i], P.c[x.i]) : P.l[x.i];
    const state = zoneRetest(P, dir, top, bot, x.conf, 60);
    if (!state) continue;
    const s = sg(dir);
    out.push(mk(id, P, { dir, state, anchor: P.t[x.i], score: state === 'triggered' ? 50 : 38, type: 'limit', entry: dir === 'long' ? top : bot, zone: [bot, top], stop: (dir === 'long' ? bot : top) - s * num(p, 'buf', 0.25) * P.A,
      targets: [nextSwing(P, P.c[P.L], dir)].filter((v): v is number => v !== undefined), rs: [1, 2, 3], reasons: [`Rejection block: ${(wick / range(P, x.i) * 100).toFixed(0)}% wick at the swing ${x.kind} ${fmtP(P, x.p)}`],
      waitingFor: ['a return into the wick'], how: 'Limit at the body edge of the wick; stop beyond the wick.', invalidation: 'Close beyond the wick extreme.', management: mgmt(dir), expires: 60, meta: { block: 'rejection' } }));
  }
  return out;
}

function unicorn(P: Prep, p: Params, id: string, needOverlap: boolean): Out {
  const gaps = fvgs(P, 0.2);
  const bl = blocks(P).filter((b) => b.kind === 'breaker');
  for (let k = bl.length - 1; k >= 0; k--) {
    const b = bl[k];
    if (P.L - b.ev > num(p, 'maxAge', 60)) break;
    const g = gaps.find((x) => x.dir === b.dir && x.i > b.originI && x.i <= b.ev + 2);
    if (!g) continue;
    const lo = Math.max(g.bot, b.bot), hi = Math.min(g.top, b.top);
    if (needOverlap) {
      if (!(hi > lo)) continue;
      return [emitBlock(P, p, id, b, [lo, hi], [`Unicorn: ${b.dir === 'long' ? 'bullish' : 'bearish'} breaker overlapping an FVG`, `Overlap ${fmtP(P, lo)}–${fmtP(P, hi)}`], 60)];
    }
    return [emitBlock(P, p, id, b, [b.bot, b.top], [`Breaker block ${fmtP(P, b.bot)}–${fmtP(P, b.top)}`, `FVG ${fmtP(P, g.bot)}–${fmtP(P, g.top)} in the same displacement`], 55)];
  }
  return [];
}

// ── SMT divergence (needs ctx.peer) ─────────────────────────────────────────────────────────────────────

function smt(P: Prep, p: Params, id: string): Out {
  const peer = P.ctx.peer;
  if (!peer || peer.bars.length < 10) return [];
  const k = num(p, 'k', 3);
  const pIdx = memo(P, `peer:${peer.bars.length}:${peer.bars[peer.bars.length - 1]?.t}`, () => {
    const m = new Map<number, SBar>();
    for (const b of peer.bars) if (b.t <= P.t[P.L]) m.set(b.t, b);
    return m;
  });
  const peerExt = (i: number, kind: 'high' | 'low') => {
    let v = kind === 'high' ? -Infinity : Infinity, n = 0;
    for (let j = Math.max(0, i - k); j <= Math.min(P.L, i + k); j++) {
      const b = pIdx.get(P.t[j]);
      if (!b) continue;
      n++;
      v = kind === 'high' ? Math.max(v, b.h) : Math.min(v, b.l);
    }
    return n ? v : NaN;
  };
  const pv = pivots(P, k);
  const out: Out = [];
  for (const kind of ['high', 'low'] as const) {
    const ps = pv.filter((x) => x.kind === kind);
    if (ps.length < 2) continue;
    const a = ps[ps.length - 2], b = ps[ps.length - 1];
    if (b.conf !== P.L) continue;
    const newExt = kind === 'high' ? b.p > a.p : b.p < a.p;
    const pa = peerExt(a.i, kind), pb = peerExt(b.i, kind);
    if (!newExt || !Number.isFinite(pa) || !Number.isFinite(pb)) continue;
    const confirmed = kind === 'high' ? pb > pa : pb < pa;
    if (confirmed) continue;
    const dir: Dir = kind === 'high' ? 'short' : 'long', s = sg(dir);
    let mid = kind === 'high' ? Infinity : -Infinity;
    for (let i = a.i; i <= b.i; i++) mid = kind === 'high' ? Math.min(mid, P.l[i]) : Math.max(mid, P.h[i]);
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[b.i], score: 55 + confluence(P, dir).pts, entry: P.c[P.L], stop: b.p - s * num(p, 'buf', 0.25) * P.A, targets: [mid],
      reasons: [`SMT divergence: ${P.ctx.symbol} made a ${kind === 'high' ? 'higher high' : 'lower low'} (${fmtP(P, a.p)} → ${fmtP(P, b.p)})`, `${peer.symbol} failed to confirm (${pa.toFixed(4)} → ${pb.toFixed(4)})`],
      how: 'Enter at the close that confirms the swing; the unconfirmed sweep is the reversal.', invalidation: `New extreme beyond ${fmtP(P, b.p)}.`, management: mgmt(dir, { extra: 'TP1 = the swing between the two extremes.' }) }));
  }
  return out;
}

// ── CRT and TTrades Model 1 (range candle from ctx.htf or the prior day) ────────────────────────────────

function rangeCandle(P: Prep): { h: number; l: number; from: number; t: number; src: string } | null {
  const htf = P.ctx.htf;
  if (htf && htf.bars.length >= 2) {
    const now = P.t[P.L];
    for (let k = htf.bars.length - 1; k >= 0; k--) {
      const r = htf.bars[k];
      if (r.t + htf.tfMs > now) continue; // not closed yet
      let from = P.L + 1;
      while (from > 0 && P.t[from - 1] >= r.t + htf.tfMs) from--;
      if (from > P.L || P.t[P.L] >= r.t + 2 * htf.tfMs) return null; // only trade the HTF candle that follows it
      return { h: r.h, l: r.l, from, t: r.t, src: 'HTF candle' };
    }
    return null;
  }
  const x = prevDay(P);
  if (!x || P.ctx.tfMs >= DAY) return null;
  return { h: x.prev.h, l: x.prev.l, from: x.today.i0, t: P.t[x.prev.i0], src: 'Prior-day candle' };
}

function crt(P: Prep, p: Params, id: string, model1: boolean): Out {
  const r = rangeCandle(P);
  if (!r || r.from > P.L) return [];
  const L = P.L, buf = num(p, 'buf', 0.2) * P.A;
  let j = -1, side: 'high' | 'low' = 'high';
  for (let i = r.from; i <= L; i++) {
    if (P.h[i] > r.h) { j = i; side = 'high'; break; }
    if (P.l[i] < r.l) { j = i; side = 'low'; break; }
  }
  if (j < 0) return [];
  const dir: Dir = side === 'high' ? 'short' : 'long', s = sg(dir);
  for (let i = j; i <= L; i++) if (side === 'high' ? P.l[i] < r.l : P.h[i] > r.h) return []; // both sides taken
  let x = j;
  for (let i = j; i <= L; i++) if (side === 'high' ? P.h[i] > P.h[x] : P.l[i] < P.l[x]) x = i;
  const ext = side === 'high' ? P.h[x] : P.l[x];
  let level: number, label: string;
  if (model1) {
    let s0 = x;
    while (s0 > r.from && (side === 'high' ? bull(P, s0 - 1) : bear(P, s0 - 1))) s0--;
    if (side === 'high' ? !bull(P, s0) : !bear(P, s0)) { s0 = x; }
    level = P.o[s0];
    label = `CISD: close through the open of the last ${side === 'high' ? 'up' : 'down'}-close series ${fmtP(P, level)}`;
  } else {
    level = side === 'high' ? r.h : r.l;
    label = `Close back inside the ${r.src.toLowerCase()} range`;
  }
  let first = -1;
  for (let i = model1 ? x : j; i <= L; i++) if ((P.c[i] - level) * s > 0) { first = i; break; }
  if (first !== L) return [];
  return [mk(id, P, { dir, state: 'triggered', anchor: r.t, score: 55 + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * buf, targets: [(r.h + r.l) / 2, side === 'high' ? r.l : r.h], rs: [2],
    reasons: [`${r.src} range ${fmtP(P, r.l)}–${fmtP(P, r.h)}`, `Swept the ${side} (${fmtP(P, ext)})`, label], how: 'Enter at the trigger close; target the opposite end of the range candle.',
    invalidation: `New extreme beyond ${fmtP(P, ext)}.`, management: mgmt(dir, { trail: 'none', extra: 'TP1 = range midpoint, TP2 = opposite end.' }) })];
}

// ── MMXM, AMD on any timeframe, IDM ─────────────────────────────────────────────────────────────────────

function mmxm(P: Prep, p: Params, id: string): Out {
  const ev = bosEvents(P, 3);
  const e = ev[ev.length - 1];
  if (!e || e.kind !== 'CHoCH' || P.L - e.i > 30) return [];
  const sw = swings(P, 3).filter((x) => x.i <= e.originI && x.conf <= e.i);
  const kind = e.dir === 'short' ? 'low' : 'high';
  const curve = sw.filter((x) => x.kind === kind).slice(-3);
  if (curve.length < 3) return [];
  const stair = e.dir === 'short' ? curve[0].p < curve[1].p && curve[1].p < curve[2].p : curve[0].p > curve[1].p && curve[1].p > curve[2].p;
  if (!stair) return [];
  const s = sg(e.dir);
  const entry = (e.origin + P.c[e.i]) / 2;
  let state: 'forming' | 'triggered' | null = 'forming';
  for (let i = e.i + 1; i <= P.L; i++) {
    if ((e.dir === 'short' ? P.h[i] >= e.origin : P.l[i] <= e.origin)) { state = null; break; }
    if ((e.dir === 'short' ? P.h[i] >= entry : P.l[i] <= entry)) { state = i === P.L ? 'triggered' : null; break; }
  }
  if (!state) return [];
  return [mk(id, P, { dir: e.dir, state, anchor: P.t[e.originI], score: state === 'triggered' ? 55 : 42, type: 'limit', entry, stop: e.origin - s * num(p, 'buf', 0.25) * P.A, targets: [curve[1].p, curve[0].p],
    reasons: [`Market-maker ${e.dir === 'short' ? 'sell' : 'buy'} model: ${e.dir === 'short' ? 'rising lows' : 'falling highs'} curve ${curve.map((c) => fmtP(P, c.p)).join(' → ')}`, `Smart-money reversal (CHoCH of ${fmtP(P, e.level)})`],
    waitingFor: [`a retrace to 50% of the reversal leg (${fmtP(P, entry)})`], how: 'Limit at 50% of the reversal leg; targets walk back down the curve.', invalidation: 'Reversal origin taken out.',
    management: mgmt(e.dir, { extra: 'TP1/TP2 = the curve lows (highs) in reverse order.' }), expires: 30 })];
}

function amdAny(P: Prep, p: Params, id: string): Out {
  const n = Math.max(6, Math.round(num(p, 'block', 12)));
  const span = n * P.ctx.tfMs;
  const blk = Math.floor(P.t[P.L] / span);
  let i0 = P.L;
  while (i0 > 0 && Math.floor(P.t[i0 - 1] / span) === blk) i0--;
  const third = Math.max(2, Math.floor(n / 3));
  const pos = P.L - i0;
  if (pos < 2 * third) return [];
  let aH = -Infinity, aL = Infinity, mH = -Infinity, mL = Infinity;
  for (let i = i0; i < i0 + third; i++) { aH = Math.max(aH, P.h[i]); aL = Math.min(aL, P.l[i]); }
  for (let i = i0 + third; i < Math.min(P.L, i0 + 2 * third); i++) { mH = Math.max(mH, P.h[i]); mL = Math.min(mL, P.l[i]); }
  const sweptL = mL < aL, sweptH = mH > aH;
  if (sweptL === sweptH || !Number.isFinite(mH)) return [];
  const dir: Dir = sweptL ? 'long' : 'short', s = sg(dir), mid = (aH + aL) / 2;
  let first = -1;
  for (let i = i0 + 2 * third; i <= P.L; i++) if ((P.c[i] - mid) * s > 0 && body(P, i) >= 0.5 * atrAt(P, i) && (dir === 'long' ? bull(P, i) : bear(P, i))) { first = i; break; }
  if (first !== P.L) return [];
  return [mk(id, P, { dir, state: 'triggered', anchor: P.t[i0], score: 50, entry: P.c[P.L], stop: (sweptL ? mL : mH) - s * num(p, 'buf', 0.2) * P.A, targets: [dir === 'long' ? aH : aL, dir === 'long' ? aH + (aH - aL) : aL - (aH - aL)],
    reasons: [`AMD on a ${n}-bar block: accumulation ${fmtP(P, aL)}–${fmtP(P, aH)}`, `Manipulation swept the ${sweptL ? 'low' : 'high'}`, 'Distribution: displacement through the accumulation midpoint'],
    how: 'Enter at the displacement close in the last third of the block.', invalidation: 'Manipulation extreme broken.', management: mgmt(dir, { time: 'exit at the end of the next block' }) })];
}

function idm(P: Prep, p: Params, id: string): Out {
  const ev = bosEvents(P, 3);
  const e = ev[ev.length - 1];
  if (!e || P.L - e.i > num(p, 'maxAge', 60)) return [];
  const s = sg(e.dir);
  let ob = -1;
  for (let j = e.i - 1; j >= Math.max(0, e.i - 8); j--) if (e.dir === 'long' ? bear(P, j) : bull(P, j)) { ob = j; break; }
  if (ob < 0) return [];
  const minor = pivots(P, 1).find((x) => x.i > e.i && x.kind === (e.dir === 'long' ? 'low' : 'high') && x.conf <= P.L);
  if (!minor) return [];
  const top = P.h[ob], bot = P.l[ob];
  if ((minor.p - (e.dir === 'long' ? top : bot)) * s <= 0) return [];
  let taken = -1;
  for (let i = minor.conf; i <= P.L; i++) if ((e.dir === 'long' ? P.l[i] < minor.p : P.h[i] > minor.p)) { taken = i; break; }
  const reasons = [`${e.kind} with order block ${fmtP(P, bot)}–${fmtP(P, top)}`, `Inducement (first minor pullback) at ${fmtP(P, minor.p)}`];
  const stop = (e.dir === 'long' ? bot : top) - s * num(p, 'buf', 0.25) * P.A;
  if (taken < 0) {
    return [mk(id, P, { dir: e.dir, state: 'forming', anchor: P.t[ob], score: 38, type: 'limit', entry: e.dir === 'long' ? top : bot, zone: [bot, top], stop, targets: [], rs: [1, 2, 3], reasons,
      waitingFor: [`the inducement ${fmtP(P, minor.p)} to be swept`, 'then a tap of the order block'], how: 'Do not buy the inducement; wait for it to be taken, then use the OB.', invalidation: 'Close through the OB.', management: mgmt(e.dir), expires: 40 })];
  }
  const state = zoneRetest(P, e.dir, top, bot, taken - 1, 40);
  if (!state) return [];
  return [mk(id, P, { dir: e.dir, state, anchor: P.t[ob], score: state === 'triggered' ? 56 : 44, type: 'limit', entry: e.dir === 'long' ? top : bot, zone: [bot, top], stop, targets: [nextSwing(P, P.c[P.L], e.dir)].filter((x): x is number => x !== undefined), rs: [1, 2, 3],
    reasons: [...reasons, 'Inducement swept'], waitingFor: ['a tap of the order block'], how: 'Limit at the OB after the inducement is taken.', invalidation: 'Close through the OB.', management: mgmt(e.dir), expires: 40 })];
}

// ── Malaysian SnR, session raid, pump & dump, daily bias, weekly profile ────────────────────────────────

function malaysianSnr(P: Prep, p: Params, id: string): Out {
  const k = num(p, 'k', 3);
  const cs = P.c.slice(P.S);
  const pv = memo(P, `msnr${k}`, () => findPivots(cs, cs, k).map((x) => ({ i: x.index + P.S, p: x.price, kind: x.kind, conf: x.index + P.S + k })));
  const L = P.L, tol = 0.1 * P.A, out: Out = [];
  for (const x of pv.slice(-6)) {
    const dir: Dir = x.kind === 'high' ? 'short' : 'long', s = sg(dir);
    let fresh = true;
    for (let i = x.conf; i < L; i++) if ((P.c[i] - x.p) * s < 0 || ((dir === 'short' ? P.h[i] : P.l[i]) - x.p) * s <= tol) { fresh = false; break; }
    if (!fresh) continue;
    const ext = dir === 'short' ? P.h[L] : P.l[L];
    if (!((ext - x.p) * s <= tol && (P.c[L] - x.p) * s > 0 && rejects(P, L, dir))) continue;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[x.i], score: 50 + confluence(P, dir).pts, entry: P.c[L], stop: Math.min(ext * s, (x.p - tol) * s) * s - s * num(p, 'buf', 0.25) * P.A, targets: [], rs: [1, 2, 3],
      reasons: [`Malaysian SnR ${x.kind === 'high' ? 'A-level' : 'V-level'} (line-chart close ${fmtP(P, x.p)})`, 'Fresh level: first wick test, close back away'], how: 'Enter at the rejection close of the first test.',
      invalidation: 'Close through the level.', management: mgmt(dir) }));
  }
  return out;
}

function sessionRaid(P: Prep, p: Params, id: string): Out {
  const ln = tzArr(P, LON), D = ln.day[P.L];
  if (!(ln.min[P.L] >= 420 && ln.min[P.L] < 660)) return [];
  const a = asiaRangeFor(P, D);
  if (!a) return [];
  let j = -1, side: 'high' | 'low' = 'high';
  for (let i = a.i1 + 1; i <= P.L; i++) {
    if (ln.day[i] !== D || ln.min[i] < 420) continue;
    if (P.h[i] > a.h) { j = i; side = 'high'; break; }
    if (P.l[i] < a.l) { j = i; side = 'low'; break; }
  }
  if (j < 0 || P.L - j > 6) return [];
  const dir: Dir = side === 'high' ? 'short' : 'long', s = sg(dir), lvl = side === 'high' ? a.h : a.l;
  let f = -1, ext = lvl;
  for (let i = j; i <= P.L; i++) { ext = side === 'high' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]); if (f < 0 && (P.c[i] - lvl) * s > 0) f = i; }
  if (f !== P.L) return [];
  return [mk(id, P, { dir, state: 'triggered', anchor: P.t[a.i0], score: 56, entry: P.c[P.L], stop: ext - s * num(p, 'buf', 0.2) * P.A, targets: [(a.h + a.l) / 2, side === 'high' ? a.l : a.h], rs: [2],
    reasons: [`Asian range ${fmtP(P, a.l)}–${fmtP(P, a.h)}`, `London (07:00–11:00 London) raided the Asian ${side} and closed back inside`], how: 'Enter at the close back inside the Asian range.',
    invalidation: 'Raid extreme exceeded.', management: mgmt(dir, { time: 'flat by the New York lunch' }) })];
}

function pumpDump(P: Prep, p: Params, id: string): Out {
  const x = prevDay(P);
  if (!x || P.ctx.tfMs >= DAY) return [];
  const { today, prev } = x, L = P.L, dA = dailyAtr(P, P.ctx.tz), k = num(p, 'k', 0.8);
  const open = P.o[today.i0];
  const out: Out = [];
  for (const dir of ['short', 'long'] as Dir[]) {
    const s = sg(dir);
    let ext = open, extI = today.i0;
    for (let i = today.i0; i <= L; i++) if (((dir === 'short' ? P.h[i] : P.l[i]) - ext) * -s > 0) { ext = dir === 'short' ? P.h[i] : P.l[i]; extI = i; }
    if (Math.abs(ext - open) < k * dA) continue;
    let first = -1;
    for (let i = extI; i <= L; i++) if ((P.c[i] - open) * s > 0) { first = i; break; }
    if (first !== L) continue;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[today.i0], score: 52, entry: P.c[L], stop: ext - s * num(p, 'buf', 0.25) * P.A, targets: [dir === 'short' ? prev.l : prev.h], rs: [1, 2, 3],
      reasons: [`${dir === 'short' ? 'Pump' : 'Dump'} ${fmtP(P, Math.abs(ext - open))} (${(Math.abs(ext - open) / dA).toFixed(1)}× daily range) from the open`, `Close back ${dir === 'short' ? 'below' : 'above'} the day open ${fmtP(P, open)} (${dir === 'short' ? 'dump' : 'pump'})`],
      how: 'Enter at the close back through the day open.', invalidation: 'New day extreme.', management: mgmt(dir, { time: 'flat by the session close' }) }));
  }
  return out;
}

function dailyBiasDet(P: Prep, p: Params, id: string): Out {
  const x = prevDay(P);
  if (!x || x.list.length < 3 || P.ctx.tfMs >= DAY) return [];
  const { today, prev, list } = x, pp = list[list.length - 3], L = P.L;
  const bull1 = prev.c > pp.h || (prev.l < pp.l && prev.c > pp.l);
  const bear1 = prev.c < pp.l || (prev.h > pp.h && prev.c < pp.h);
  if (bull1 === bear1) return [];
  const dir: Dir = bull1 ? 'long' : 'short', s = sg(dir), draw = bull1 ? prev.h : prev.l, open = P.o[today.i0];
  if ((draw - P.c[L]) * s <= 0) return [];
  let ext = open, dipped = false, first = -1;
  for (let i = today.i0; i <= L; i++) {
    ext = dir === 'long' ? Math.min(ext, P.l[i]) : Math.max(ext, P.h[i]);
    if ((open - (dir === 'long' ? P.l[i] : P.h[i])) * s > 0.25 * P.A) dipped = true;
    if (dipped && first < 0 && i > today.i0 && (P.c[i] - open) * s > 0 && (P.c[i - 1] - open) * s <= 0) first = i;
  }
  const reasons = [`Prior-day candle ${bull1 ? 'bullish' : 'bearish'} → draw on liquidity at ${dir === 'long' ? 'PDH' : 'PDL'} ${fmtP(P, draw)}`];
  const stop = ext - s * num(p, 'buf', 0.25) * P.A;
  if (first === L) return [mk(id, P, { dir, state: 'triggered', anchor: P.t[today.i0], score: 52, entry: P.c[L], stop, targets: [draw], rs: [2], reasons: [...reasons, `Traded ${dir === 'long' ? 'below' : 'above'} the open and reclaimed it`],
    how: `${dir === 'long' ? 'Buy' : 'Sell'} the reclaim of the day open.`, invalidation: 'New low (high) of the day.', management: mgmt(dir, { trail: 'none', extra: 'Target = the draw on liquidity.' }) })];
  if (first < 0 && dipped && (P.c[L] - open) * s <= 0) return [mk(id, P, { dir, state: 'forming', anchor: P.t[today.i0], score: 40, type: 'stop', entry: open, stop, targets: [draw], rs: [2], reasons,
    waitingFor: [`a close back ${dir === 'long' ? 'above' : 'below'} the day open ${fmtP(P, open)}`], how: 'Wait for the open to be reclaimed.', invalidation: 'Bias day fails.', management: mgmt(dir), expires: 24 })];
  return [];
}

function weeklyProfile(P: Prep, p: Params, id: string): Out {
  const { list } = days(P, P.ctx.tz);
  if (list.length < 8 || P.ctx.tfMs >= 7 * DAY) return [];
  const wk = (d: number) => Math.floor((d + 4) / 7);
  const today = list[list.length - 1], dow = ymdOf(today.key).dow;
  if (dow !== 2 && dow !== 3) return [];
  const thisWeek = list.filter((d) => wk(d.key) === wk(today.key));
  const lastWeek = list.filter((d) => wk(d.key) === wk(today.key) - 1);
  const mon = thisWeek.find((d) => ymdOf(d.key).dow === 1);
  if (!mon || !lastWeek.length) return [];
  const out: Out = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = sg(dir);
    let ext = dir === 'long' ? Infinity : -Infinity, extDow = -1;
    for (const d of thisWeek) { const v = dir === 'long' ? d.l : d.h; if ((v - ext) * s < 0 || extDow < 0) { if ((v - ext) * s < 0) { ext = v; extDow = ymdOf(d.key).dow; } } }
    if (extDow !== 1 && extDow !== 2) continue;
    const lvl = dir === 'long' ? mon.h : mon.l;
    let first = -1;
    for (let i = today.i0; i <= P.L; i++) if ((P.c[i] - lvl) * s > 0) { first = i; break; }
    if (first !== P.L) continue;
    const lwExt = dir === 'long' ? Math.max(...lastWeek.map((d) => d.h)) : Math.min(...lastWeek.map((d) => d.l));
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[mon.i0], score: 42, entry: P.c[P.L], stop: ext - s * num(p, 'buf', 0.25) * P.A, targets: [lwExt], rs: [1, 2],
      reasons: [`Weekly profile: ${extDow === 1 ? 'Monday' : 'Tuesday'} ${dir === 'long' ? 'low' : 'high'} of the week so far (${fmtP(P, ext)})`, `Price closed ${dir === 'long' ? 'above Monday\'s high' : 'below Monday\'s low'} → expansion toward last week's ${dir === 'long' ? 'high' : 'low'}`, 'Context / filter template: favour trades in this direction this week'],
      how: 'Use as a weekly bias filter; this entry is the first close beyond Monday\'s range.', invalidation: `The ${dir === 'long' ? 'low' : 'high'} of the week breaks.`, management: mgmt(dir, { time: 'reassess on Thursday' }) }));
  }
  return out;
}

// ── Gold presets ────────────────────────────────────────────────────────────────────────────────────────

function goldNyScalp(P: Prep, p: Params, id: string): Out {
  const ny = tzArr(P, NY), L = P.L;
  if (!(ny.min[L] >= 480 && ny.min[L] < 660)) return [];
  const e9 = emaOf(P, 9), e21 = emaOf(P, 21);
  if (!Number.isFinite(e21[L])) return [];
  const out: Out = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = sg(dir);
    if (!((e9[L] - e21[L]) * s > 0.05 * P.A)) continue;
    const ext = dir === 'long' ? P.l[L] : P.h[L];
    if (!((ext - e21[L]) * s <= 0.1 * P.A && (P.c[L] - e21[L]) * s > 0 && rejects(P, L, dir))) continue;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[L], score: 48 + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * num(p, 'buf', 0.3) * P.A, targets: [], rs: [1, 2, 3],
      reasons: ['Gold New York session (08:00–11:00 NY)', `EMA9 ${dir === 'long' ? 'above' : 'below'} EMA21; pullback to EMA21 rejected`], how: 'Enter at the rejection close.', invalidation: 'Close through the EMA21.',
      management: mgmt(dir, { trail: 'ema', extra: 'TP ladder: TP1 1R (close 1/3), TP2 2R (1/3), TP3 3R.' }) }));
  }
  return out;
}

function goldAsiaBreakout(P: Prep, p: Params, id: string): Out {
  const ln = tzArr(P, LON), D = ln.day[P.L];
  const a = asiaRangeFor(P, D);
  if (!a || a.i1 - a.i0 < 2) return [];
  return rangeBreak(P, p, id, { i0: a.i0, i1: a.i1, h: a.h, l: a.l, D, done: true }, { tz: LON, validEnd: 15 * 60, label: 'Gold Asian range (Tokyo 09:00–15:00)', stopMode: 'mid', rs: [1, 2, 3], minAtr: 1, score: 52, time: 'flat by the New York close' });
}

// ── Golden pocket, deviation, V75 sniper ────────────────────────────────────────────────────────────────

function goldenPocket(P: Prep, p: Params, id: string): Out {
  const sw = swings(P, num(p, 'k', 5));
  if (sw.length < 2) return [];
  const a = sw[sw.length - 2], b = sw[sw.length - 1];
  const dir: Dir = b.kind === 'high' ? 'long' : 'short', s = sg(dir), leg = Math.abs(b.p - a.p);
  if (leg < 3 * P.A) return [];
  for (let i = b.i + 1; i <= P.L; i++) if ((dir === 'long' ? P.h[i] > b.p : P.l[i] < b.p)) return [];
  const lvl = (r: number) => b.p - s * r * leg;
  const z1 = lvl(0.618), z2 = lvl(0.65);
  const { st } = przState(P, dir, Math.min(z1, z2), Math.max(z1, z2), b.i);
  if (!st) return [];
  return [mk(id, P, { dir, state: st, anchor: P.t[b.i], score: st === 'triggered' ? 54 : 40, type: st === 'triggered' ? 'market' : 'limit', entry: st === 'triggered' ? P.c[P.L] : z1, zone: [Math.min(z1, z2), Math.max(z1, z2)],
    stop: lvl(0.786) - s * num(p, 'buf', 0.25) * P.A, targets: [b.p, a.p + s * 1.272 * leg, a.p + s * 1.618 * leg],
    reasons: [`Leg ${fmtP(P, a.p)} → ${fmtP(P, b.p)}`, `Golden pocket 0.618–0.65: ${fmtP(P, Math.min(z1, z2))}–${fmtP(P, Math.max(z1, z2))}`], waitingFor: ['a rejection close inside the golden pocket'],
    how: 'Buy (sell) the rejection inside the golden pocket; stop past 0.786.', invalidation: 'Close beyond 0.786.', management: mgmt(dir, { extra: 'TP1 swing extreme, TP2 1.272, TP3 1.618.' }), expires: 20 })];
}

function deviation(P: Prep, p: Params, id: string): Out {
  const n = num(p, 'range', 50), L = P.L;
  if (L < n + 6) return [];
  let hi = -Infinity, lo = Infinity;
  for (let i = L - n - 5; i <= L - 6; i++) { hi = Math.max(hi, P.h[i]); lo = Math.min(lo, P.l[i]); }
  if (hi - lo < 3 * P.A) return [];
  const out: Out = [];
  for (const [lvl, side] of [[hi, 'high'], [lo, 'low']] as const) {
    const dir: Dir = side === 'high' ? 'short' : 'long', s = sg(dir);
    let j = -1;
    for (let i = L - 5; i <= L; i++) if (side === 'high' ? P.h[i] > lvl : P.l[i] < lvl) { j = i; break; }
    if (j < 0) continue;
    let f = -1, ext = lvl;
    for (let i = j; i <= L; i++) { ext = side === 'high' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]); if (f < 0 && (P.c[i] - lvl) * s > 0) f = i; }
    if (f !== L) continue;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[j], score: 52 + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * num(p, 'buf', 0.2) * P.A, targets: [(hi + lo) / 2, side === 'high' ? lo : hi],
      reasons: [`Range ${fmtP(P, lo)}–${fmtP(P, hi)} (${n} bars)`, `Deviation ${side === 'high' ? 'above' : 'below'} the range ${side} and a close back inside (SFP)`], how: `${dir === 'short' ? 'Short' : 'Long'} the deviation at the close back inside.`,
      invalidation: 'Deviation extreme exceeded.', management: mgmt(dir, { trail: 'none', extra: 'TP1 = range mid, TP2 = opposite range edge.' }) }));
  }
  return out;
}

function v75Sniper(P: Prep, p: Params, id: string): Out {
  const e = emaOf(P, 50), r = rsiOf(P, 14), L = P.L;
  if (!Number.isFinite(e[L - 10]) || !Number.isFinite(r[L - 1])) return [];
  const out: Out = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = sg(dir), th = dir === 'long' ? 40 : 60;
    if (!((P.c[L] - e[L]) * s > 0 && (e[L] - e[L - 10]) * s > 0)) continue;
    if (!((r[L] - th) * s > 0 && (r[L - 1] - th) * s <= 0)) continue;
    let ext = P.c[L];
    for (let i = L - 5; i <= L; i++) ext = dir === 'long' ? Math.min(ext, P.l[i]) : Math.max(ext, P.h[i]);
    let atStruct: string | null = Math.abs(ext - e[L]) <= 0.5 * P.A ? 'EMA50' : null;
    if (!atStruct) for (const x of levels(P)) if (Math.abs(x.price - ext) <= 0.5 * P.A) { atStruct = `level ${fmtP(P, x.price)}`; break; }
    if (!atStruct) continue;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[L], score: 45, entry: P.c[L], stop: ext - s * num(p, 'buf', 0.3) * P.A, targets: [], rs: [1, 2, 3],
      reasons: [`V75 sniper: trend with a ${dir === 'long' ? 'rising' : 'falling'} EMA50`, `RSI pulled back past ${th} and turned`, `Pullback held at ${atStruct}`, 'RNG-driven synthetic, no proven edge'],
      how: 'Enter at the RSI turn close at structure.', invalidation: 'Close back across the EMA50.', management: mgmt(dir, { extra: 'TP ladder 1R / 2R / 3R.' }) }));
  }
  return out;
}

const BUF = (d: number) => ({ ...P_BUF, default: d });

export const SOCIAL_DETECTORS: Detector[] = [
  define({ id: 'soc_opening_candle', name: '9 AM / opening candle break', family: FAM, summary: 'First 5- or 15-minute New York candle from 09:30; first close beyond it until 12:00 NY; stop at the other side.', style: ['day', 'scalp'], minBars: 20, maxTf: 15 * MIN,
    params: [BUF(0.1), { key: 'minutes', label: 'Candle', type: 'select', default: '15', options: ['5', '15'] }], run: openingCandle }),
  define({ id: 'soc_orb_5m', name: '5-minute ORB (NQ/ES/gold)', family: FAM, summary: '09:30–09:35 New York range; close beyond it until 12:00; stop at the opposite side; 1R/2R/3R.', style: ['scalp', 'day'], minBars: 20, maxTf: 5 * MIN,
    params: [BUF(0.1), { key: 'stopAt', label: 'Stop at', type: 'select', default: 'opposite', options: ['opposite', 'mid'] }], run: orb5 }),
  define({ id: 'soc_engulfing_key_level', name: 'Engulfing at key level only', family: FAM, summary: 'Engulfing bar entered at its close only when its extreme sits at a clustered S/R level or the prior-day high/low; otherwise silent.', style: ['day', 'swing'], minBars: 40,
    params: [BUF(0.2)], run: engulfKey }),
  define({ id: 'soc_two_lines', name: '"2 lines only" daily high/low', family: FAM, summary: 'Only the prior-day high and low: first rejection at one line today, target the other.', style: ['day'], minBars: 30, params: [BUF(0.2)], run: twoLines }),
  define({ id: 'soc_ict_2022', name: 'ICT 2022 mentorship model', family: FAM, summary: 'Session/PD/swing liquidity swept → MSS with displacement (body ≥ 1×ATR) → limit in the FVG; stop beyond the sweep.', style: ['scalp', 'day'], minBars: 60,
    params: [BUF(0.25), NP('look', 'Sweep lookback', 40, 10, 200, 5)], run: ict2022 }),
  define({ id: 'soc_unicorn', name: 'ICT Unicorn (breaker ∩ FVG)', family: FAM, summary: 'Breaker block (swept-liquidity swing, then MSS) overlapping an FVG of the same displacement; limit at the overlap.', style: ['scalp', 'day'], minBars: 60,
    params: [BUF(0.25), NP('maxAge', 'Max bars since MSS', 60, 5, 300, 5)], run: (P, p, id) => unicorn(P, p, id, true) }),
  define({ id: 'soc_breaker_fvg', name: 'Breaker + FVG', family: FAM, summary: 'Breaker block with an FVG in the same displacement; limit at the breaker on the first return.', style: ['scalp', 'day'], minBars: 60,
    params: [BUF(0.25), NP('maxAge', 'Max bars since MSS', 60, 5, 300, 5)], run: (P, p, id) => unicorn(P, p, id, false) }),
  define({ id: 'soc_turtle_soup_fvg', name: 'Turtle Soup + FVG', family: FAM, summary: '20-bar high/low swept and closed back inside → structure shift → limit in the FVG.', style: ['scalp', 'day'], minBars: 40,
    params: [BUF(0.25), NP('n', 'Donchian bars', 20, 5, 100, 1), NP('look', 'Sweep lookback', 40, 10, 200, 5)], run: turtleSoupFvg }),
  define({ id: 'soc_smt_divergence', name: 'SMT divergence', family: FAM, summary: 'Needs ctx.peer: this market makes a new swing high/low that the correlated peer fails to confirm → reversal on swing confirmation. Silent without a peer.', style: ['scalp', 'day'], minBars: 30,
    params: [BUF(0.25), NP('k', 'Swing strength', 3, 2, 8, 1)], run: smt }),
  define({ id: 'soc_crt', name: 'CRT (candle range theory)', family: FAM, summary: 'Range candle = last closed ctx.htf candle (else the prior day); sweep beyond one end, close back inside → target the opposite end.', style: ['day', 'scalp'], minBars: 30,
    params: [BUF(0.2)], run: (P, p, id) => crt(P, p, id, false) }),
  define({ id: 'soc_ttrades_model1', name: 'TTrades fractal Model 1', family: FAM, summary: 'HTF range candle swept, then a CISD (close through the open of the last opposite-close series) → toward the other end.', style: ['day', 'scalp'], minBars: 30,
    params: [BUF(0.2)], run: (P, p, id) => crt(P, p, id, true) }),
  define({ id: 'soc_mmxm', name: 'MMXM (market maker model)', family: FAM, summary: 'Three-step curve of rising lows (sell model) or falling highs (buy model), then a CHoCH; limit at 50% of the reversal leg; targets back down the curve.', style: ['day', 'swing'], minBars: 60,
    params: [BUF(0.25)], run: mmxm }),
  define({ id: 'soc_amd_any_tf', name: 'AMD on any timeframe', family: FAM, summary: 'Blocks of N bars (default 12): first third = accumulation, second third sweeps one side, last third displaces through the midpoint the other way.', style: ['scalp', 'day', 'swing'], minBars: 30,
    params: [BUF(0.2), NP('block', 'Block bars', 12, 6, 96, 3)], run: amdAny }),
  define({ id: 'soc_idm_inducement', name: 'IDM / inducement', family: FAM, summary: 'After a BOS, the first minor pullback is inducement; wait for it to be swept, then buy (sell) the order block.', style: ['day', 'scalp'], minBars: 60,
    params: [BUF(0.25), NP('maxAge', 'Max bars since BOS', 60, 5, 300, 5)], run: idm }),
  define({ id: 'soc_blocks', name: 'Mitigation / breaker / rejection blocks', family: FAM, summary: 'Breaker (swing swept liquidity then MSS), mitigation (failure swing then MSS) and rejection (≥ 50% wick at a swing) blocks; limit on the first return.', style: ['day', 'swing'], minBars: 60,
    params: [BUF(0.25), NP('maxAge', 'Max bars since MSS', 60, 5, 300, 5)], run: blockDet }),
  define({ id: 'soc_malaysian_snr', name: 'Malaysian SnR (A/V levels)', family: FAM, summary: 'Levels from line-chart (close) swing points; first wick test of a fresh level and a close back away. QML is covered by pa_quasimodo.', style: ['day', 'swing'], minBars: 40,
    params: [BUF(0.25), NP('k', 'Swing strength', 3, 2, 8, 1)], run: malaysianSnr }),
  define({ id: 'soc_session_raid', name: 'Session liquidity raid (Asia → London)', family: FAM, summary: 'London 07:00–11:00 (London time) raids the Asian (Tokyo 09–15) high/low and closes back inside within 6 bars → reversal to the other side.', style: ['day', 'scalp'], minBars: 60, maxTf: HOUR,
    params: [BUF(0.2)], run: sessionRaid }),
  define({ id: 'soc_burke_pump_dump', name: 'Stacey Burke pump & dump days', family: FAM, summary: 'Move ≥ 0.8× daily range away from the day open, then the first close back through the open → reversal toward the prior-day extreme. (Three-day cycle: sess_burke_3day.)', style: ['day'], minBars: 60, maxTf: HOUR,
    params: [BUF(0.25), NP('k', 'Pump size (× daily range)', 0.8, 0.3, 3, 0.1)], run: pumpDump }),
  define({ id: 'soc_daily_bias', name: 'Daily bias from the previous-day candle', family: FAM, summary: 'Prior day closed beyond (or swept and rejected) the day before → draw on PDH/PDL; buy (sell) the reclaim of today\'s open.', style: ['day'], minBars: 60, maxTf: HOUR,
    params: [BUF(0.25)], run: dailyBiasDet }),
  define({ id: 'soc_weekly_profile', name: 'Weekly profile template (Tuesday low/high)', family: FAM, summary: 'Context/filter: low (high) of the week made Mon/Tue and a close beyond Monday\'s range on Tue/Wed → expansion toward last week\'s extreme.', style: ['swing', 'day'], minBars: 30,
    params: [BUF(0.25)], run: weeklyProfile }),
  define({ id: 'soc_gold_ny_scalp', name: 'Gold NY-session 1m/5m scalp', family: FAM, summary: 'XAU/GOLD only, 08:00–11:00 NY: EMA9/21 trend, pullback to EMA21 rejected; TP1/TP2/TP3 at 1R/2R/3R.', style: ['scalp'], minBars: 40, maxTf: 5 * MIN, symbol: GOLD,
    params: [BUF(0.3)], run: goldNyScalp }),
  define({ id: 'soc_gold_asia_breakout', name: 'Gold Asian range breakout', family: FAM, summary: 'XAU/GOLD only: Tokyo 09–15 range; first close beyond it until 15:00 London; stop at mid; TP ladder.', style: ['day'], minBars: 60, maxTf: HOUR, symbol: GOLD,
    params: [BUF(0.1)], run: goldAsiaBreakout }),
  define({ id: 'soc_golden_pocket', name: 'Golden pocket (0.618–0.65)', family: FAM, summary: 'Last swing leg ≥ 3×ATR; rejection close inside 0.618–0.65; stop past 0.786; TP swing extreme / 1.272 / 1.618.', style: ['day', 'swing'], minBars: 60,
    params: [BUF(0.25), NP('k', 'Swing strength', 5, 2, 10, 1)], run: goldenPocket }),
  define({ id: 'soc_short_deviation', name: 'Short (long) the deviation', family: FAM, summary: '50-bar range (≥ 3×ATR); price deviates beyond the range high/low and closes back inside within 5 bars → fade to mid / other edge.', style: ['day', 'swing'], minBars: 60,
    params: [BUF(0.2), NP('range', 'Range bars', 50, 10, 300, 5)], run: deviation }),
  define({ id: 'soc_v75_sniper', name: 'Deriv V75 sniper', family: FAM, summary: 'Volatility 75 only: EMA50 trend, RSI pullback past 40/60 turning, at EMA50 or an S/R level; 1R/2R/3R.', style: ['scalp'], venues: ['deriv'], risk: 'elevated', minBars: 70, symbol: /^(R_75|1HZ75V)$|volatility\s*75|V75/i,
    params: [BUF(0.3)], run: v75Sniper }),
];

export const SOCIAL_INFO = [
  { id: 'soc_funding_flip_squeeze', kind: 'info' as const, family: FAM, summary: 'Funding flip short squeeze: needs funding-rate data that SetupContext does not carry; information only, no signals.' },
];
