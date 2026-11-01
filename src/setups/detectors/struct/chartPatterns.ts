/**
 * Chart patterns (LIST A §2) on alternating confirmed fractal swings: head & shoulders (and inverse), double
 * top/bottom, triangles, flags/pennants, wedges, cup & handle. Each has a breakout level (neckline / line / rim),
 * a measured-move target and a stop beyond the pattern. 'forming' once the pattern is complete but unbroken.
 */
import { Detector, Dir, Params, SetupSignal } from '../../types';
import { P_BUF, Prep, Swing, confluence, define, fmtP, mk, mgmt, num, swings } from './core';

const FAM = 'Chart pattern';

interface Pat {
  dir: Dir;
  /** Breakout level at bar i. */
  line: (i: number) => number;
  /** From this bar on the breakout is valid. */
  from: number;
  stop: number;
  /** Measured-move height. */
  height: number;
  anchor: number;
  label: string;
  bonus?: number;
}

/** Emits triggered on the first close beyond the line (last bar), else forming while price is still inside. */
function emitBreak(P: Prep, p: Params, id: string, pat: Pat, maxAge = 40): SetupSignal | null {
  const s = pat.dir === 'long' ? 1 : -1;
  const A = P.A, buf = num(p, 'buf', 0.25) * A;
  if (P.L - pat.from > maxAge) return null;
  for (let i = pat.from; i < P.L; i++) if ((P.c[i] - pat.line(i)) * s > 0) return null; // already broke earlier
  if ((P.c[P.L] - pat.stop) * s <= 0) return null;
  const cf = confluence(P, pat.dir);
  const lvl = pat.line(P.L);
  const stop = pat.stop - s * buf;
  const reasons = [pat.label, `Breakout level ${fmtP(P, lvl)}, measured move ${fmtP(P, pat.height)}`, ...cf.reasons];
  const how = `Enter on a close beyond ${fmtP(P, lvl)} (or a retest of it); measured-move target = breakout ± pattern height.`;
  const inval = `Price trades ${pat.dir === 'long' ? 'below' : 'above'} ${fmtP(P, pat.stop)} (beyond the pattern).`;
  if ((P.c[P.L] - lvl) * s > 0) {
    return mk(id, P, {
      dir: pat.dir, state: 'triggered', anchor: pat.anchor, score: 55 + (pat.bonus ?? 0) + cf.pts, entry: P.c[P.L], stop,
      targets: [lvl + s * pat.height * 0.5, lvl + s * pat.height], rs: [2], reasons: [...reasons, 'Closed through the breakout level'],
      how, invalidation: inval, management: mgmt(pat.dir, { extra: 'TP1 = half the measured move, TP2 = full measured move.' }),
    });
  }
  const nl = pat.line(P.L + 1);
  return mk(id, P, {
    dir: pat.dir, state: 'forming', anchor: pat.anchor, score: 42 + (pat.bonus ?? 0) + cf.pts, type: 'stop', entry: nl + s * 0.05 * A, stop,
    targets: [nl + s * pat.height * 0.5, nl + s * pat.height], rs: [2], reasons,
    waitingFor: [`a close ${pat.dir === 'long' ? 'above' : 'below'} ${fmtP(P, nl)}`], how, invalidation: inval, management: mgmt(pat.dir), expires: 10,
  });
}

const lineThrough = (a: Swing, b: Swing) => (i: number) => a.p + ((b.p - a.p) / (b.i - a.i || 1)) * (i - a.i);
const lastN = (P: Prep, k: number, n: number) => {
  const sw = swings(P, k);
  return sw.length >= n ? sw.slice(sw.length - n) : null;
};

// ── Head & shoulders / inverse ───────────────────────────────────────────────────────────────────────────

export function findHS(P: Prep, k = 3): Pat | null {
  const w = lastN(P, k, 5);
  if (!w) return null;
  const [s1, n1, hd, n2, s2] = w;
  const top = s1.kind === 'high';
  const sg = top ? 1 : -1;
  if (!((hd.p - s1.p) * sg > 0 && (hd.p - s2.p) * sg > 0)) return null;
  const neck = lineThrough(n1, n2);
  const height = Math.abs(hd.p - neck(hd.i));
  if (height < 1.5 * P.A) return null;
  if (Math.abs(s1.p - s2.p) > 0.35 * height) return null; // shoulders roughly level
  if ((s1.p - neck(s1.i)) * sg < 0.25 * height || (s2.p - neck(s2.i)) * sg < 0.25 * height) return null;
  return { dir: top ? 'short' : 'long', line: neck, from: s2.conf, stop: s2.p, height, anchor: P.t[hd.i], label: top ? 'Head & shoulders top' : 'Inverse head & shoulders' };
}

// ── Double top / bottom ─────────────────────────────────────────────────────────────────────────────────

export function findDouble(P: Prep, k = 3): Pat | null {
  const w = lastN(P, k, 3);
  if (!w) return null;
  const [a, mid, b] = w;
  const top = a.kind === 'high';
  const height = top ? Math.max(a.p, b.p) - mid.p : mid.p - Math.min(a.p, b.p);
  if (height < 1.5 * P.A || b.i - a.i < 5) return null;
  if (Math.abs(a.p - b.p) > Math.max(0.3 * P.A, 0.12 * height)) return null;
  const ext = top ? Math.max(a.p, b.p) : Math.min(a.p, b.p);
  return { dir: top ? 'short' : 'long', line: () => mid.p, from: b.conf, stop: ext, height, anchor: P.t[a.i], label: top ? 'Double top' : 'Double bottom' };
}

// ── Triangles & wedges (two lines through the last two highs and two lows) ──────────────────────────────

export function findConverging(P: Prep, k: number, kind: 'triangle' | 'wedge'): Pat[] {
  const w = lastN(P, k, 4);
  if (!w) return [];
  const hs = w.filter((x) => x.kind === 'high'), ls = w.filter((x) => x.kind === 'low');
  if (hs.length !== 2 || ls.length !== 2) return [];
  const [h1, h2] = hs, [l1, l2] = ls;
  const A = P.A, flat = 0.35 * A;
  const dh = h2.p - h1.p, dl = l2.p - l1.p;
  const upper = lineThrough(h1, h2), lower = lineThrough(l1, l2);
  const start = Math.min(h1.i, l1.i), lastSw = w[3];
  const height = upper(start) - lower(start);
  if (height < 1.5 * A || upper(P.L) - lower(P.L) <= 0) return [];
  const anchor = P.t[start];
  const out: Pat[] = [];
  if (kind === 'triangle') {
    let label = '';
    let bias: Dir | null = null;
    if (Math.abs(dh) <= flat && dl > flat) { label = 'Ascending triangle'; bias = 'long'; }
    else if (Math.abs(dl) <= flat && dh < -flat) { label = 'Descending triangle'; bias = 'short'; }
    else if (dh < -flat && dl > flat) label = 'Symmetrical triangle';
    if (!label) return [];
    for (const dir of ['long', 'short'] as Dir[]) {
      out.push({ dir, line: dir === 'long' ? upper : lower, from: lastSw.conf, stop: dir === 'long' ? l2.p : h2.p, height, anchor, label, bonus: bias === dir ? 8 : bias ? -10 : 0 });
    }
  } else {
    // rising wedge: both rising, lows faster → bearish; falling wedge: both falling, highs faster → bullish
    if (dh > flat && dl > flat && dl > dh) out.push({ dir: 'short', line: lower, from: lastSw.conf, stop: h2.p, height: Math.abs(lower(P.L) - l1.p) || height, anchor, label: 'Rising wedge (bearish)' });
    if (dh < -flat && dl < -flat && dh < dl) out.push({ dir: 'long', line: upper, from: lastSw.conf, stop: l2.p, height: Math.abs(h1.p - upper(P.L)) || height, anchor, label: 'Falling wedge (bullish)' });
  }
  return out;
}

// ── Flags / pennants ────────────────────────────────────────────────────────────────────────────────────

function flag(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const A = P.A, buf = num(p, 'buf', 0.25) * A, poleAtr = num(p, 'poleAtr', 3), poleBars = num(p, 'poleBars', 8);
  const out: Array<SetupSignal | null> = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    // triggered: consolidation = [L-cs, L-1], breakout on L. forming: consolidation = [L-cs+1, L].
    for (const mode of ['triggered', 'forming'] as const) {
      const endC = mode === 'triggered' ? P.L - 1 : P.L;
      let found = false;
      for (let cs = 3; cs <= 15 && !found; cs++) {
        const c0 = endC - cs + 1, pe = c0 - 1;
        if (pe - poleBars < 1) break;
        let cHi = -Infinity, cLo = Infinity;
        for (let i = c0; i <= endC; i++) { cHi = Math.max(cHi, P.h[i]); cLo = Math.min(cLo, P.l[i]); }
        const tip = dir === 'long' ? P.h[pe] : P.l[pe];
        let base = tip;
        for (let i = pe - poleBars; i <= pe; i++) base = dir === 'long' ? Math.min(base, P.l[i]) : Math.max(base, P.h[i]);
        const pole = (tip - base) * s;
        if (pole < poleAtr * A) continue;
        const tipOk = dir === 'long' ? cHi <= tip + 0.2 * A : cLo >= tip - 0.2 * A;
        const retr = dir === 'long' ? (tip - cLo) / pole : (cHi - tip) / pole;
        if (!tipOk || retr > 0.5 || cHi - cLo > 0.6 * pole) continue;
        const edge = dir === 'long' ? cHi : cLo;
        const firstSlope = (P.c[endC] - P.c[c0]) * s;
        const label = `${Math.abs(firstSlope) < 0.3 * A ? 'Pennant' : 'Flag'} after a ${(pole / A).toFixed(1)}×ATR pole`;
        const cf = confluence(P, dir);
        if (mode === 'triggered') {
          if (!((P.c[P.L] - edge) * s > 0)) continue;
          out.push(mk(id, P, {
            dir, state: 'triggered', anchor: P.t[pe], score: 55 + cf.pts + (retr < 0.382 ? 6 : 0), entry: P.c[P.L], stop: (dir === 'long' ? cLo : cHi) - s * buf,
            targets: [edge + s * pole * 0.5, edge + s * pole], rs: [2], reasons: [label, `Shallow pullback (${(retr * 100).toFixed(0)}% of pole)`, ...cf.reasons],
            how: 'Enter at the close of the breakout bar from the flag.', invalidation: 'Price back inside the flag below its midpoint.',
            management: mgmt(dir, { extra: 'Measured move = pole length from the breakout.' }),
          }));
        } else {
          if (!((P.c[P.L] - edge) * s <= 0)) continue;
          out.push(mk(id, P, {
            dir, state: 'forming', anchor: P.t[pe], score: 45 + cf.pts, type: 'stop', entry: edge + s * 0.05 * A, stop: (dir === 'long' ? cLo : cHi) - s * buf,
            targets: [edge + s * pole * 0.5, edge + s * pole], rs: [2], reasons: [label, ...cf.reasons],
            waitingFor: [`a close ${dir === 'long' ? 'above' : 'below'} the flag at ${fmtP(P, edge)}`],
            how: 'Stop order just beyond the flag edge.', invalidation: 'Pullback exceeds 50% of the pole.', management: mgmt(dir), expires: 8,
          }));
        }
        found = true;
      }
    }
  }
  return out;
}

// ── Cup & handle ────────────────────────────────────────────────────────────────────────────────────────

export function findCup(P: Prep, k = 3): Pat | null {
  const w = lastN(P, k, 4);
  if (!w) return null;
  const [r1, bot, r2, hnd] = w;
  if (r1.kind !== 'high') return null;
  const rim = Math.max(r1.p, r2.p);
  const depth = rim - bot.p;
  if (depth < 2 * P.A || r2.i - r1.i < 15) return null;
  if (Math.abs(r1.p - r2.p) > 0.3 * depth) return null;
  const pos = (bot.i - r1.i) / (r2.i - r1.i);
  if (pos < 0.25 || pos > 0.75) return null; // rounded, roughly symmetric
  if (rim - hnd.p > 0.5 * depth || hnd.i - r2.i > 0.5 * (r2.i - r1.i)) return null;
  return { dir: 'long', line: () => rim, from: hnd.conf, stop: hnd.p, height: depth, anchor: P.t[r1.i], label: `Cup & handle (depth ${fmtP(P, depth)}, handle ${(((rim - hnd.p) / depth) * 100).toFixed(0)}%)`, bonus: rim - hnd.p < depth / 3 ? 6 : 0 };
}

const K = { key: 'k', label: 'Swing strength', type: 'number' as const, default: 3, min: 2, max: 10, step: 1 };

export const CHART_PATTERNS: Detector[] = [
  define({ id: 'cp_head_shoulders', name: 'Head & shoulders / inverse', family: FAM, summary: 'Five alternating swings, head beyond level shoulders; neckline through the two troughs; target = head-to-neck height; stop beyond the right shoulder.', style: ['day', 'swing'], minBars: 60, params: [P_BUF, K],
    run: (P, p, id) => { const x = findHS(P, num(p, 'k', 3)); return x ? [emitBreak(P, p, id, x)] : []; } }),
  define({ id: 'cp_double', name: 'Double top / bottom', family: FAM, summary: 'Two equal swing extremes (≤ max(0.3×ATR, 12% of height)) ≥ 5 bars apart; neckline = middle swing; target = height.', style: ['day', 'swing'], minBars: 40, params: [P_BUF, K],
    run: (P, p, id) => { const x = findDouble(P, num(p, 'k', 3)); return x ? [emitBreak(P, p, id, x)] : []; } }),
  define({ id: 'cp_triangle', name: 'Triangle (asc / desc / sym)', family: FAM, summary: 'Lines through the last two swing highs and lows; flat top + rising lows = ascending, etc. Close beyond a line triggers; target = height at the start.', style: ['day', 'swing'], minBars: 40, params: [P_BUF, K],
    run: (P, p, id) => findConverging(P, num(p, 'k', 3), 'triangle').map((x) => emitBreak(P, p, id, x)) }),
  define({ id: 'cp_flag', name: 'Flag / pennant', family: FAM, summary: 'Pole ≥ 3×ATR within 8 bars, 3–15 bar consolidation retracing ≤ 50%; breakout close; target = pole length.', style: ['scalp', 'day', 'swing'], minBars: 30,
    params: [P_BUF, { key: 'poleAtr', label: 'Min pole (×ATR)', type: 'number', default: 3, min: 1, max: 10, step: 0.5 }, { key: 'poleBars', label: 'Max pole bars', type: 'number', default: 8, min: 2, max: 30, step: 1 }], run: flag }),
  define({ id: 'cp_wedge', name: 'Rising / falling wedge', family: FAM, summary: 'Both lines sloping the same way and converging; rising wedge breaks down, falling wedge breaks up; target = back to the wedge start.', style: ['day', 'swing'], minBars: 40, params: [P_BUF, K],
    run: (P, p, id) => findConverging(P, num(p, 'k', 3), 'wedge').map((x) => emitBreak(P, p, id, x)) }),
  define({ id: 'cp_cup_handle', name: 'Cup & handle', family: FAM, summary: 'Rim–bottom–rim (rims within 30% of depth, bottom centred) then a handle retracing ≤ 50%; close above the rim; target = depth.', style: ['swing', 'day'], minBars: 60, params: [P_BUF, K],
    run: (P, p, id) => { const x = findCup(P, num(p, 'k', 3)); return x ? [emitBreak(P, p, id, x, 60)] : []; } }),
];
