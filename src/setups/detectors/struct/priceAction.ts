/** Price action (LIST A §2): S/R bounce & break, candlesticks in context, trendline break & retest, naked HL/LH continuation. */
import { Detector, Dir, Params, SetupSignal } from '../../types';
import {
  P_BUF, Prep, bear, body, bull, clv, confluence, define, emaOf, fmtP, levels, mk, mgmt, nextLevel, nextSwing, num, pending, range, rejects, swings,
} from './core';

const FAM = 'Price action';
const DIRS: Dir[] = ['long', 'short'];

// ── S/R bounce & break ──────────────────────────────────────────────────────────────────────────────────

function srBounce(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const out: Array<SetupSignal | null> = [];
  const L = P.L, A = P.A, buf = num(p, 'buf', 0.25) * A, tol = num(p, 'tol', 0.25) * A;
  const lv = levels(P, 3, num(p, 'tol', 0.25) + 0.05, num(p, 'minTouches', 2));
  for (const dir of DIRS) {
    const s = dir === 'long' ? 1 : -1;
    // nearest level on the "support" side for this direction
    let best: (typeof lv)[number] | undefined;
    for (const x of lv) {
      const away = (P.c[L] - x.price) * s;
      if (away > -tol && (best === undefined || away < (P.c[L] - best.price) * s)) best = x;
    }
    if (!best) continue;
    const lvl = best.price;
    const ext = dir === 'long' ? P.l[L] : P.h[L];
    const touched = (ext - lvl) * s <= tol && (lvl - ext) * s <= 1.0 * A;
    const closedAway = (P.c[L] - lvl) * s > 0 && (P.c[L - 1] - lvl) * s > 0;
    const cf = confluence(P, dir);
    const base = 40 + Math.min(5, best.touches) * 6 + cf.pts;
    const reasons = [`${dir === 'long' ? 'Support' : 'Resistance'} ${fmtP(P, lvl)} from ${best.touches} clustered swing points`, ...cf.reasons];
    const tgt = [nextLevel(P, P.c[L], dir, 0.5 * A), nextSwing(P, P.c[L], dir)].filter((x): x is number => x !== undefined);
    if (touched && closedAway && rejects(P, L, dir)) {
      out.push(mk(id, P, {
        dir, state: 'triggered', anchor: best.t0, score: base + (clv(P, L) > 0.66 || clv(P, L) < 0.34 ? 6 : 0),
        entry: P.c[L], stop: Math.min(ext * s, lvl * s - tol) * s - s * buf, targets: tgt,
        reasons: [...reasons, 'Wick into the level and a rejection close back away from it'],
        how: `Enter ${dir} at the close of the rejection bar (or a limit at ${fmtP(P, lvl)} on a retest).`,
        invalidation: `A close ${dir === 'long' ? 'below' : 'above'} ${fmtP(P, lvl)}.`,
        management: mgmt(dir, { extra: 'Exit early if the next bar closes back through the level.' }),
      }));
    } else if (!touched && (P.c[L] - lvl) * s > 0 && (P.c[L] - lvl) * s <= 1.0 * A) {
      out.push(mk(id, P, {
        dir, state: 'forming', anchor: best.t0, score: base - 10, type: 'limit', entry: lvl + s * tol, zone: [lvl - tol, lvl + tol],
        stop: lvl - s * (tol + buf), targets: tgt, reasons,
        waitingFor: [`price to tag ${fmtP(P, lvl)}`, `a ${dir === 'long' ? 'bullish' : 'bearish'} rejection close`],
        how: `Wait for a tag of the level and a rejection close; enter at that close or work a limit in the zone.`,
        invalidation: `A close through ${fmtP(P, lvl)}.`, management: mgmt(dir), expires: 10,
      }));
    }
  }
  return out;
}

function srBreak(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const out: Array<SetupSignal | null> = [];
  const L = P.L, A = P.A, buf = num(p, 'buf', 0.25) * A, tol = 0.25 * A;
  for (const x of levels(P, 3, 0.3, num(p, 'minTouches', 2))) {
    for (const dir of DIRS) {
      const s = dir === 'long' ? 1 : -1;
      const lvl = x.price;
      const cf = confluence(P, dir);
      const reasons = [`Level ${fmtP(P, lvl)} (${x.touches} touches)`, ...cf.reasons];
      const tgt = [nextLevel(P, lvl, dir, 1.0 * A)].filter((y): y is number => y !== undefined);
      if ((P.c[L] - lvl) * s > 0.1 * A && (P.c[L - 1] - lvl) * s <= 0 && body(P, L) >= num(p, 'minBody', 0.5) * A && (dir === 'long' ? bull(P, L) : bear(P, L))) {
        out.push(mk(id, P, {
          dir, state: 'triggered', anchor: x.t0, score: 45 + Math.min(5, x.touches) * 5 + cf.pts,
          entry: P.c[L], stop: lvl - s * (tol + buf), targets: tgt,
          reasons: [...reasons, `Decisive close ${dir === 'long' ? 'above' : 'below'} the level (body ${(body(P, L) / A).toFixed(1)}×ATR)`],
          how: `Enter at the close of the breakout bar; a retest of ${fmtP(P, lvl)} is a second-chance limit entry.`,
          invalidation: `Close back ${dir === 'long' ? 'below' : 'above'} ${fmtP(P, lvl)} (failed break).`,
          management: mgmt(dir, { extra: 'If the retest fails (close back inside), exit.' }),
        }));
      } else if ((lvl - P.c[L]) * s > 0 && (lvl - P.c[L]) * s <= 0.3 * A && x.touches >= 3) {
        out.push(mk(id, P, {
          dir, state: 'forming', anchor: x.t0, score: 35 + x.touches * 4 + cf.pts, type: 'stop', entry: lvl + s * 0.1 * A,
          stop: lvl - s * (tol + buf), targets: tgt, reasons: [...reasons, 'Price pressing the level'],
          waitingFor: [`a close ${dir === 'long' ? 'above' : 'below'} ${fmtP(P, lvl + s * 0.1 * A)}`],
          how: 'Wait for a decisive close through the level, then enter on the close or on the retest.',
          invalidation: 'Price rejects and moves 1×ATR away from the level.', management: mgmt(dir), expires: 6,
        }));
      }
    }
  }
  return out;
}

// ── Candlesticks in context ──────────────────────────────────────────────────────────────────────────────

interface CandleHit {
  dir: Dir;
  /** Entry-stop trigger price. */
  trig: number;
  /** Pattern extreme (invalidation). */
  inval: number;
  label: string;
}

function candleContext(P: Prep, j: number, dir: Dir): { pts: number; reasons: string[]; has: boolean } {
  const A = P.A, reasons: string[] = [];
  let pts = 0, has = false;
  const ext = dir === 'long' ? P.l[j] : P.h[j];
  for (const x of levels(P)) {
    if (Math.abs(x.price - ext) <= 0.5 * A) { pts += 20; has = true; reasons.push(`At S/R ${fmtP(P, x.price)} (${x.touches} touches)`); break; }
  }
  const e20 = emaOf(P, 20), e50 = emaOf(P, 50);
  if (Number.isFinite(e50[j])) {
    const trendOk = (e20[j] - e50[j]) * (dir === 'long' ? 1 : -1) > 0.05 * A;
    const pulled = dir === 'long' ? P.l[j] <= e20[j] + 0.2 * A : P.h[j] >= e20[j] - 0.2 * A;
    if (trendOk && pulled) { pts += 15; has = true; reasons.push('Pullback to the 20 EMA in a trend'); }
  }
  if (j >= 6) {
    const mv = (P.c[j - 1] - P.c[j - 6]) * (dir === 'long' ? -1 : 1);
    if (mv >= 1.5 * A) { pts += 6; reasons.push('After an opposite swing (reversal context)'); }
  }
  return { pts, reasons, has };
}

function candleDetector(id: string, name: string, summary: string, find: (P: Prep, j: number) => CandleHit | null, maxWait = 3): Detector {
  return define({
    id, name, family: FAM, summary, style: ['scalp', 'day', 'swing'], minBars: 60,
    params: [P_BUF],
    run(P, p) {
      const out: Array<SetupSignal | null> = [];
      const buf = num(p, 'buf', 0.25) * P.A;
      for (let j = Math.max(6, P.L - maxWait); j <= P.L; j++) {
        const hit = find(P, j);
        if (!hit) continue;
        const st = pending(P, j, hit.dir, hit.trig, hit.inval, maxWait);
        if (!st) continue;
        const s = hit.dir === 'long' ? 1 : -1;
        const cx = candleContext(P, j, hit.dir);
        const cf = confluence(P, hit.dir, j);
        let score = 40 + cx.pts + cf.pts;
        const reasons = [hit.label, ...cx.reasons, ...cf.reasons];
        if (!cx.has) { score = Math.min(score, 30); reasons.push('No S/R level or trend context: low score'); }
        const risk = Math.abs(hit.trig - (hit.inval - s * buf));
        out.push(mk(id, P, {
          dir: hit.dir, state: st, anchor: P.t[j], score, type: 'stop', entry: hit.trig, stop: hit.inval - s * buf,
          targets: [nextLevel(P, hit.trig, hit.dir, 0.5 * risk), nextSwing(P, hit.trig, hit.dir)].filter((x): x is number => x !== undefined),
          reasons, waitingFor: [`a break ${hit.dir === 'long' ? 'above' : 'below'} ${fmtP(P, hit.trig)} within ${maxWait} bars`],
          how: `Buy-stop/sell-stop at ${fmtP(P, hit.trig)} (pattern extreme); fill = trigger.`,
          invalidation: `Price trades ${hit.dir === 'long' ? 'below' : 'above'} ${fmtP(P, hit.inval)} before the trigger, or ${maxWait} bars pass.`,
          management: mgmt(hit.dir), expires: maxWait,
        }));
      }
      return out;
    },
  });
}

const tk = (P: Prep) => (P.tick > 0 ? P.tick : P.A * 0.01);

export const pinBar = candleDetector('pa_pin_bar', 'Pin bar', 'Wick ≥ 60% of the range, small body at the other end; entry on a break of the pin extreme. Scored up at S/R or on a trend pullback.', (P, j) => {
  const r = range(P, j);
  if (r < 0.5 * P.A || body(P, j) > r / 3) return null;
  const lw = Math.min(P.o[j], P.c[j]) - P.l[j], uw = P.h[j] - Math.max(P.o[j], P.c[j]);
  if (lw >= 0.6 * r) return { dir: 'long', trig: P.h[j] + tk(P), inval: P.l[j], label: 'Bullish pin bar (long lower wick)' };
  if (uw >= 0.6 * r) return { dir: 'short', trig: P.l[j] - tk(P), inval: P.h[j], label: 'Bearish pin bar (long upper wick)' };
  return null;
});

export const engulfing = candleDetector('pa_engulfing', 'Engulfing', 'Body engulfs the previous opposite body (≥ 0.4×ATR); entry on a break of the engulfing bar.', (P, j) => {
  if (j < 1 || body(P, j) < 0.4 * P.A || body(P, j) <= body(P, j - 1)) return null;
  if (bull(P, j) && bear(P, j - 1) && P.c[j] >= P.o[j - 1] && P.o[j] <= P.c[j - 1]) return { dir: 'long', trig: P.h[j] + tk(P), inval: Math.min(P.l[j], P.l[j - 1]), label: 'Bullish engulfing' };
  if (bear(P, j) && bull(P, j - 1) && P.c[j] <= P.o[j - 1] && P.o[j] >= P.c[j - 1]) return { dir: 'short', trig: P.l[j] - tk(P), inval: Math.max(P.h[j], P.h[j - 1]), label: 'Bearish engulfing' };
  return null;
});

export const insideBarCandle = candleDetector('pa_inside_bar', 'Inside bar (trend)', 'Inside bar in the EMA20/50 trend direction; entry on a break of the mother bar, stop beyond the mother bar.', (P, j) => {
  if (j < 1 || !(P.h[j] <= P.h[j - 1] && P.l[j] >= P.l[j - 1]) || range(P, j - 1) < 0.6 * P.A) return null;
  const e20 = emaOf(P, 20), e50 = emaOf(P, 50);
  if (!Number.isFinite(e50[j])) return null;
  if (e20[j] - e50[j] > 0.05 * P.A) return { dir: 'long', trig: P.h[j - 1] + tk(P), inval: P.l[j - 1], label: 'Inside bar in an uptrend' };
  if (e50[j] - e20[j] > 0.05 * P.A) return { dir: 'short', trig: P.l[j - 1] - tk(P), inval: P.h[j - 1], label: 'Inside bar in a downtrend' };
  return null;
});

export const star = candleDetector('pa_star', 'Morning / evening star', 'Big body, small star, then a close past the first body midpoint; entry on a break of bar 3.', (P, j) => {
  if (j < 2) return null;
  const b1 = body(P, j - 2);
  if (b1 < 0.6 * P.A || body(P, j - 1) > 0.35 * b1) return null;
  const mid = (P.o[j - 2] + P.c[j - 2]) / 2;
  const lo = Math.min(P.l[j - 2], P.l[j - 1], P.l[j]), hi = Math.max(P.h[j - 2], P.h[j - 1], P.h[j]);
  if (bear(P, j - 2) && bull(P, j) && P.c[j] > mid) return { dir: 'long', trig: P.h[j] + tk(P), inval: lo, label: 'Morning star' };
  if (bull(P, j - 2) && bear(P, j) && P.c[j] < mid) return { dir: 'short', trig: P.l[j] - tk(P), inval: hi, label: 'Evening star' };
  return null;
});

export const doji = candleDetector('pa_doji', 'Doji', 'Body ≤ 10% of range (range ≥ 0.3×ATR); direction from the level / prior move; entry on a break of the doji.', (P, j) => {
  const r = range(P, j);
  if (j < 6 || r < 0.3 * P.A || body(P, j) > 0.1 * r) return null;
  const mv = P.c[j - 1] - P.c[j - 6];
  let dir: Dir = mv < 0 ? 'long' : 'short';
  for (const x of levels(P)) {
    if (Math.abs(x.price - P.l[j]) <= 0.5 * P.A && x.price < P.c[j]) { dir = 'long'; break; }
    if (Math.abs(x.price - P.h[j]) <= 0.5 * P.A && x.price > P.c[j]) { dir = 'short'; break; }
  }
  return dir === 'long' ? { dir, trig: P.h[j] + tk(P), inval: P.l[j], label: 'Doji (indecision) after a decline / at support' } : { dir, trig: P.l[j] - tk(P), inval: P.h[j], label: 'Doji (indecision) after a rally / at resistance' };
});

// ── Trendline break & retest ─────────────────────────────────────────────────────────────────────────────

function trendlineRetest(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const out: Array<SetupSignal | null> = [];
  const A = P.A, buf = num(p, 'buf', 0.25) * A, maxRetest = num(p, 'maxRetest', 12);
  const sw = swings(P, 3);
  // short: break of a rising support line through two swing lows; long: break of a falling line through two swing highs
  for (const dir of DIRS) {
    const kind = dir === 'short' ? 'low' : 'high';
    const pts = sw.filter((x) => x.kind === kind);
    if (pts.length < 2) continue;
    const a = pts[pts.length - 2], b = pts[pts.length - 1];
    const s = dir === 'long' ? 1 : -1;
    if (dir === 'short' ? !(b.p > a.p) : !(b.p < a.p)) continue;
    const slope = (b.p - a.p) / (b.i - a.i);
    const line = (i: number) => a.p + slope * (i - a.i);
    let brk = -1;
    for (let i = b.conf; i <= P.L; i++) {
      if ((P.c[i] - line(i)) * s > 0.1 * A) { brk = i; break; }
    }
    if (brk < 0 || P.L - brk > maxRetest) continue;
    // after the break: first retest bar that tags the line and closes back on the break side
    let state: 'forming' | 'triggered' | null = 'forming';
    let rt = -1;
    for (let i = brk + 1; i <= P.L; i++) {
      if ((P.c[i] - line(i)) * s < 0) { state = null; break; } // closed back through: failed break
      const tag = dir === 'short' ? P.h[i] >= line(i) - 0.2 * A : P.l[i] <= line(i) + 0.2 * A;
      if (tag && rejects(P, i, dir)) { rt = i; state = i === P.L ? 'triggered' : null; break; }
    }
    if (!state) continue;
    const cf = confluence(P, dir);
    const reasons = [`${dir === 'short' ? 'Rising support' : 'Falling resistance'} line through swings ${fmtP(P, a.p)} → ${fmtP(P, b.p)} broken`, ...cf.reasons];
    const tg = [nextSwing(P, P.c[P.L], dir), nextLevel(P, P.c[P.L], dir, 0.5 * A)].filter((x): x is number => x !== undefined);
    if (state === 'triggered') {
      out.push(mk(id, P, {
        dir, state, anchor: P.t[brk], score: 55 + cf.pts, entry: P.c[rt],
        stop: (dir === 'short' ? Math.max(P.h[rt], line(rt)) : Math.min(P.l[rt], line(rt))) - s * buf, targets: tg,
        reasons: [...reasons, 'Retest of the broken line rejected'],
        how: 'Enter at the close of the retest rejection bar.', invalidation: 'A close back through the trendline.', management: mgmt(dir),
      }));
    } else {
      const lp = line(P.L + 1);
      out.push(mk(id, P, {
        dir, state, anchor: P.t[brk], score: 45 + cf.pts, type: 'limit', entry: lp, stop: lp - s * (0.5 * A + buf), targets: tg, reasons,
        waitingFor: [`a retest of the broken line near ${fmtP(P, lp)}`, 'a rejection close away from the line'],
        how: 'Wait for price to come back to the broken line and reject it; enter on that close.',
        invalidation: 'A close back through the line before the retest.', management: mgmt(dir), expires: maxRetest - (P.L - brk),
      }));
    }
  }
  return out;
}

// ── Naked structure: higher-low / lower-high continuation ───────────────────────────────────────────────

function nakedHL(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const out: Array<SetupSignal | null> = [];
  const sw = swings(P, num(p, 'k', 3));
  if (sw.length < 4) return out;
  const A = P.A, buf = num(p, 'buf', 0.25) * A;
  const last = sw[sw.length - 1], hp = sw[sw.length - 2], lp = sw[sw.length - 3], hpp = sw[sw.length - 4];
  const dir: Dir = last.kind === 'low' ? 'long' : 'short';
  const s = dir === 'long' ? 1 : -1;
  if (!((last.p - lp.p) * s > 0)) return out; // higher low / lower high
  const hh = (hp.p - hpp.p) * s > 0;
  let trig = dir === 'long' ? -Infinity : Infinity;
  for (let i = last.i; i <= last.conf && i <= P.L; i++) trig = dir === 'long' ? Math.max(trig, P.h[i]) : Math.min(trig, P.l[i]);
  trig += s * (P.tick > 0 ? P.tick : 0.01 * A);
  const st = pending(P, last.conf, dir, trig, last.p, num(p, 'maxWait', 6));
  if (!st) return out;
  const cf = confluence(P, dir);
  out.push(mk(id, P, {
    dir, state: st, anchor: P.t[last.i], score: 45 + (hh ? 12 : 0) + cf.pts, type: 'stop', entry: trig, stop: last.p - s * buf,
    targets: [hp.p, hp.p + (hp.p - last.p)],
    reasons: [`${dir === 'long' ? 'Higher low' : 'Lower high'} ${fmtP(P, last.p)} vs ${fmtP(P, lp.p)}`, ...(hh ? [`${dir === 'long' ? 'Higher high' : 'Lower low'} before it`] : []), ...cf.reasons],
    waitingFor: [`a break of ${fmtP(P, trig)} (top of the ${dir === 'long' ? 'higher-low' : 'lower-high'} bars)`],
    how: `Stop order at ${fmtP(P, trig)}: the continuation is confirmed when price leaves the pivot area.`,
    invalidation: `Price trades through the pivot ${fmtP(P, last.p)}.`, management: mgmt(dir, { extra: `TP1 = prior ${dir === 'long' ? 'high' : 'low'}, TP2 = measured leg.` }), expires: 6,
  }));
  return out;
}

export const PRICE_ACTION: Detector[] = [
  define({ id: 'pa_sr_bounce', name: 'S/R bounce', family: FAM, summary: 'Clustered swing-point level; wick into it and a rejection close away. Forming while price approaches within 1×ATR.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, { key: 'tol', label: 'Level tolerance (×ATR)', type: 'number', default: 0.25, min: 0.05, max: 1, step: 0.05 }, { key: 'minTouches', label: 'Min touches', type: 'number', default: 2, min: 2, max: 6, step: 1 }], run: srBounce }),
  define({ id: 'pa_sr_break', name: 'S/R break', family: FAM, summary: 'Close through a clustered level with a body ≥ 0.5×ATR; stop back beyond the level; retest = second entry.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, { key: 'minTouches', label: 'Min touches', type: 'number', default: 2, min: 2, max: 6, step: 1 }, { key: 'minBody', label: 'Min breakout body (×ATR)', type: 'number', default: 0.5, min: 0, max: 3, step: 0.1 }], run: srBreak }),
  pinBar, engulfing, insideBarCandle, star, doji,
  define({ id: 'pa_trendline_retest', name: 'Trendline break & retest', family: FAM, summary: 'Line through the last two swing lows (highs) broken by a close; entry on the first retest that rejects.', style: ['day', 'swing'], minBars: 60,
    params: [P_BUF, { key: 'maxRetest', label: 'Max bars to retest', type: 'number', default: 12, min: 2, max: 50, step: 1 }], run: trendlineRetest }),
  define({ id: 'pa_naked_hl', name: 'Naked HL / LH continuation', family: FAM, summary: 'Confirmed higher low (lower high) in structure; stop entry above the pivot bars, stop under the pivot.', style: ['day', 'swing'], minBars: 40,
    params: [P_BUF, { key: 'k', label: 'Swing strength', type: 'number', default: 3, min: 2, max: 8, step: 1 }, { key: 'maxWait', label: 'Max bars to trigger', type: 'number', default: 6, min: 1, max: 20, step: 1 }], run: nakedHL }),
];
