/** Advanced price action (LIST B §3): Quasimodo, NR4/NR7 compression, inside-bar breakout, mother-bar fakeout, 2B, traps, SFP. */
import { Detector, Dir, Params, SetupSignal } from '../../types';
import { P_BUF, Prep, bear, bull, confluence, define, fmtP, mk, mgmt, nextSwing, num, pending, range, structure, swings } from './core';

const FAM = 'Price action';
const tk = (P: Prep) => (P.tick > 0 ? P.tick : 0.01 * P.A);

function quasimodo(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const sw = swings(P, num(p, 'k', 3));
  if (sw.length < 4) return [];
  const [a, b, c, d] = sw.slice(-4);
  const dir: Dir = a.kind === 'high' ? 'short' : 'long';
  const s = dir === 'long' ? 1 : -1;
  // short: H1(a) < H2(c) higher high, then L2(d) < L1(b) lower low → sell the return to H1
  if (!((a.p - c.p) * s > 0 && (b.p - d.p) * s < 0)) return [];
  if (Math.abs(c.p - d.p) < 2 * P.A) return [];
  const qm = a.p, head = c.p;
  const buf = num(p, 'buf', 0.25) * P.A;
  let state: 'forming' | 'triggered' | null = 'forming';
  for (let i = d.i + 1; i <= P.L; i++) {
    if ((dir === 'short' ? P.h[i] >= head : P.l[i] <= head)) { state = null; break; }
    if ((dir === 'short' ? P.h[i] >= qm : P.l[i] <= qm)) { state = i === P.L ? 'triggered' : null; break; }
  }
  if (!state || P.L - d.i > num(p, 'maxAge', 40)) return [];
  return [mk(id, P, { dir, state, anchor: P.t[a.i], score: (state === 'triggered' ? 55 : 42) + confluence(P, dir).pts, type: 'limit', entry: qm, stop: head - s * buf, targets: [d.p],
    reasons: [`Quasimodo: ${dir === 'short' ? 'higher high' : 'lower low'} ${fmtP(P, head)} then a break of the ${dir === 'short' ? 'low' : 'high'} ${fmtP(P, b.p)} → ${fmtP(P, d.p)}`, `QM level (left shoulder) ${fmtP(P, qm)}`],
    waitingFor: [`a return to the QM level ${fmtP(P, qm)}`], how: 'Limit at the left shoulder (over-and-under level); stop beyond the head.', invalidation: `Price beyond the head ${fmtP(P, head)}.`,
    management: mgmt(dir, { extra: 'TP1 = the new extreme (lower low / higher high).' }), expires: 40 })];
}

function nrBreakout(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const n = num(p, 'n', 7), maxWait = num(p, 'maxWait', 3), buf = num(p, 'buf', 0.1) * P.A;
  for (let j = P.L; j >= Math.max(n, P.L - maxWait); j--) {
    let nr = true;
    for (let i = j - n + 1; i < j; i++) if (range(P, i) <= range(P, j)) { nr = false; break; }
    if (!nr || range(P, j) <= 0) continue;
    const out: Array<SetupSignal | null> = [];
    for (const dir of ['long', 'short'] as Dir[]) {
      const s = dir === 'long' ? 1 : -1;
      const trig = (dir === 'long' ? P.h[j] : P.l[j]) + s * tk(P), inval = dir === 'long' ? P.l[j] : P.h[j];
      const st = pending(P, j, dir, trig, inval, maxWait);
      if (!st) continue;
      out.push(mk(id, P, { dir, state: st, anchor: P.t[j], score: 45 + (n >= 7 ? 5 : 0) + confluence(P, dir).pts, type: 'stop', entry: trig, stop: inval - s * buf, targets: [], rs: [1, 2, 3],
        reasons: [`NR${n}: narrowest range of the last ${n} bars (${fmtP(P, range(P, j))})`, 'Volatility compression → expansion'], waitingFor: [`a break of ${fmtP(P, trig)}`],
        how: 'OCO stop orders above and below the narrow bar.', invalidation: `Opposite side of the NR bar trades first, or ${maxWait} bars pass.`, management: mgmt(dir, { trail: 'atr' }), expires: maxWait }));
    }
    return out;
  }
  return [];
}

function insideBreak(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const maxWait = num(p, 'maxWait', 3), buf = num(p, 'buf', 0.1) * P.A;
  for (let j = P.L; j >= Math.max(2, P.L - maxWait); j--) {
    const m = j - 1;
    if (!(P.h[j] <= P.h[m] && P.l[j] >= P.l[m]) || range(P, m) < 0.8 * P.A) continue;
    const out: Array<SetupSignal | null> = [];
    for (const dir of ['long', 'short'] as Dir[]) {
      const s = dir === 'long' ? 1 : -1;
      const trig = (dir === 'long' ? P.h[m] : P.l[m]) + s * tk(P), inval = dir === 'long' ? P.l[m] : P.h[m];
      const st = pending(P, j, dir, trig, inval, maxWait);
      if (!st) continue;
      out.push(mk(id, P, { dir, state: st, anchor: P.t[m], score: 44 + confluence(P, dir).pts, type: 'stop', entry: trig, stop: (dir === 'long' ? P.l[j] : P.h[j]) - s * buf, targets: [], rs: [1, 2, 3],
        reasons: [`Mother bar ${fmtP(P, P.l[m])}–${fmtP(P, P.h[m])} with an inside bar`], waitingFor: [`a break of the mother bar ${dir === 'long' ? 'high' : 'low'} ${fmtP(P, trig)}`],
        how: 'OCO stops beyond the mother bar; stop beyond the inside bar.', invalidation: 'The opposite mother-bar extreme breaks first (see mother-bar fakeout).', management: mgmt(dir), expires: maxWait }));
    }
    return out;
  }
  return [];
}

function fakey(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const L = P.L, buf = num(p, 'buf', 0.15) * P.A;
  for (let m = L - 2; m >= Math.max(1, L - 5); m--) {
    const ib = m + 1;
    if (!(P.h[ib] <= P.h[m] && P.l[ib] >= P.l[m]) || range(P, m) < 0.8 * P.A) continue;
    let first = -1, side: 'high' | 'low' = 'high';
    for (let i = ib + 1; i <= L; i++) {
      if (P.h[i] > P.h[m]) { first = i; side = 'high'; break; }
      if (P.l[i] < P.l[m]) { first = i; side = 'low'; break; }
    }
    if (first !== L) return [];
    const back = side === 'high' ? P.c[L] < P.h[m] && P.c[L] > P.l[m] : P.c[L] > P.l[m] && P.c[L] < P.h[m];
    if (!back) return [];
    const dir: Dir = side === 'high' ? 'short' : 'long';
    const s = dir === 'long' ? 1 : -1;
    return [mk(id, P, { dir, state: 'triggered', anchor: P.t[m], score: 52 + confluence(P, dir).pts, entry: P.c[L], stop: (side === 'high' ? P.h[L] : P.l[L]) - s * buf, targets: [side === 'high' ? P.l[m] : P.h[m]],
      reasons: [`Mother bar ${fmtP(P, P.l[m])}–${fmtP(P, P.h[m])} + inside bar`, `False break of the mother ${side} and a close back inside (fakey)`], how: 'Enter at the close back inside the mother bar.',
      invalidation: 'New extreme beyond the fakeout bar.', management: mgmt(dir, { extra: 'TP1 = opposite mother-bar extreme.' }) })];
  }
  return [];
}

function twoB(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const st = structure(P, num(p, 'k', 5)), L = P.L, out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.2) * P.A, n = num(p, 'maxBars', 3);
  for (const dir of ['short', 'long'] as Dir[]) {
    const lvl = dir === 'short' ? st.shP[L] : st.slP[L], li = dir === 'short' ? st.shI[L] : st.slI[L];
    if (!Number.isFinite(lvl)) continue;
    const beyond = (i: number) => (dir === 'short' ? P.c[i] > lvl : P.c[i] < lvl);
    let b = -1;
    for (let i = li + 1; i < L; i++) if (beyond(i)) { b = i; break; }
    if (b < 0 || L - b > n) continue;
    if (dir === 'short' ? !(P.c[L] < lvl) : !(P.c[L] > lvl)) continue;
    for (let i = b + 1; i < L; i++) if (!beyond(i)) { b = -1; break; } // must be the first close back
    if (b < 0) continue;
    const s = dir === 'long' ? 1 : -1;
    let ext = dir === 'short' ? -Infinity : Infinity;
    for (let i = b; i <= L; i++) ext = dir === 'short' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[li], score: 52 + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * buf, targets: [nextSwing(P, P.c[L], dir)].filter((x): x is number => x !== undefined),
      reasons: [`2B: closed beyond swing ${dir === 'short' ? 'high' : 'low'} ${fmtP(P, lvl)} then back inside within ${L - b} bar(s)`], how: 'Enter at the close back inside the prior swing.',
      invalidation: `New extreme beyond ${fmtP(P, ext)}.`, management: mgmt(dir) }));
  }
  return out;
}

function sfp(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const st = structure(P, num(p, 'k', 5)), L = P.L, out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.15) * P.A;
  for (const dir of ['short', 'long'] as Dir[]) {
    const lvl = dir === 'short' ? st.shP[L] : st.slP[L], li = dir === 'short' ? st.shI[L] : st.slI[L];
    if (!Number.isFinite(lvl)) continue;
    let clean = true;
    for (let i = li + 1; i < L; i++) if (dir === 'short' ? P.h[i] > lvl : P.l[i] < lvl) { clean = false; break; }
    if (!clean) continue;
    const swept = dir === 'short' ? P.h[L] > lvl && P.c[L] < lvl : P.l[L] < lvl && P.c[L] > lvl;
    if (!swept) continue;
    const s = dir === 'long' ? 1 : -1;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[li], score: 52 + ((dir === 'short' ? bear(P, L) : bull(P, L)) ? 6 : 0) + confluence(P, dir).pts, entry: P.c[L], stop: (dir === 'short' ? P.h[L] : P.l[L]) - s * buf,
      targets: [nextSwing(P, P.c[L], dir)].filter((x): x is number => x !== undefined), reasons: [`Swing failure: wick beyond swing ${dir === 'short' ? 'high' : 'low'} ${fmtP(P, lvl)}, close back inside on the same bar`],
      how: 'Enter at the close of the SFP bar.', invalidation: 'Price beyond the SFP wick.', management: mgmt(dir) }));
  }
  return out;
}

function trap(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const L = P.L, n = num(p, 'range', 20), buf = num(p, 'buf', 0.15) * P.A;
  if (L < n + 4) return [];
  let hi = -Infinity, lo = Infinity;
  for (let i = L - n - 2; i <= L - 3; i++) { hi = Math.max(hi, P.h[i]); lo = Math.min(lo, P.l[i]); }
  const out: Array<SetupSignal | null> = [];
  for (const [lvl, kind] of [[hi, 'bull'], [lo, 'bear']] as const) {
    const dir: Dir = kind === 'bull' ? 'short' : 'long';
    const s = dir === 'long' ? 1 : -1;
    let b = -1;
    for (let i = L - 2; i <= L - 1; i++) if ((P.c[i] - lvl) * -s > 0.2 * P.A) { b = i; break; }
    if (b < 0 || !((P.c[L] - lvl) * s > 0)) continue;
    let ext = kind === 'bull' ? -Infinity : Infinity;
    for (let i = b; i <= L; i++) ext = kind === 'bull' ? Math.max(ext, P.h[i]) : Math.min(ext, P.l[i]);
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[b], score: 50 + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * buf, targets: [(hi + lo) / 2, kind === 'bull' ? lo : hi],
      reasons: [`${kind === 'bull' ? 'Bull' : 'Bear'} trap: ${n}-bar range ${kind === 'bull' ? 'high' : 'low'} ${fmtP(P, lvl)} broken by a close, then closed back inside`], how: 'Enter at the close back inside the range: breakout traders are trapped.',
      invalidation: 'Breakout extreme exceeded.', management: mgmt(dir, { extra: 'TP1 = range midpoint, TP2 = opposite side.' }) }));
  }
  return out;
}

const NP = (key: string, label: string, def: number, min: number, max: number, step: number) => ({ key, label, type: 'number' as const, default: def, min, max, step });

export const ADVANCED_PA: Detector[] = [
  define({ id: 'pa_quasimodo', name: 'Quasimodo / over-and-under', family: FAM, summary: 'Higher high then a lower low (or mirror); limit at the left-shoulder (QM) level, stop beyond the head.', style: ['day', 'swing'], minBars: 40,
    params: [P_BUF, NP('k', 'Swing strength', 3, 2, 10, 1), NP('maxAge', 'Max bars', 40, 5, 200, 5)], run: quasimodo }),
  define({ id: 'pa_nr_breakout', name: 'NR4 / NR7 compression breakout', family: FAM, summary: 'Narrowest range of the last 7 (or 4) bars; OCO stops beyond it; first side to trade triggers.', style: ['day', 'swing', 'scalp'], minBars: 20,
    params: [{ ...P_BUF, default: 0.1 }, NP('n', 'NR length (4 or 7)', 7, 4, 10, 3), NP('maxWait', 'Max bars to trigger', 3, 1, 10, 1)], run: nrBreakout }),
  define({ id: 'pa_inside_bar_breakout', name: 'Inside-bar breakout', family: FAM, summary: 'Mother bar ≥ 0.8×ATR with an inside bar; OCO stops beyond the mother bar.', style: ['day', 'swing'], minBars: 20,
    params: [{ ...P_BUF, default: 0.1 }, NP('maxWait', 'Max bars to trigger', 3, 1, 10, 1)], run: insideBreak }),
  define({ id: 'pa_mother_bar_fakeout', name: 'Mother-bar fakeout (fakey)', family: FAM, summary: 'Inside bar, then a false break of the mother bar that closes back inside → trade the other way.', style: ['day', 'swing'], minBars: 20,
    params: [{ ...P_BUF, default: 0.15 }], run: fakey }),
  define({ id: 'pa_2b_reversal', name: '2B reversal', family: FAM, summary: 'Close beyond a confirmed swing (k=5), then the first close back inside within 3 bars.', style: ['day', 'swing'], minBars: 40,
    params: [{ ...P_BUF, default: 0.2 }, NP('k', 'Swing strength', 5, 2, 10, 1), NP('maxBars', 'Max bars beyond', 3, 1, 10, 1)], run: twoB }),
  define({ id: 'pa_trap', name: 'Bull / bear trap', family: FAM, summary: '20-bar range edge broken by a close ≥ 0.2×ATR beyond, then a close back inside within 2 bars.', style: ['day', 'scalp'], minBars: 30,
    params: [{ ...P_BUF, default: 0.15 }, NP('range', 'Range bars', 20, 5, 100, 1)], run: trap }),
  define({ id: 'pa_sfp', name: 'Swing failure pattern', family: FAM, summary: 'Same-bar wick beyond an untouched confirmed swing (k=5) and a close back inside.', style: ['day', 'scalp', 'swing'], minBars: 40,
    params: [{ ...P_BUF, default: 0.15 }, NP('k', 'Swing strength', 5, 2, 10, 1)], run: sfp }),
];
