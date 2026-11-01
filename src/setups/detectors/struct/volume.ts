/**
 * Supply & demand / volume (LIST A §4) and order flow: RBD/DBR zones with fresh/tested status, prior-session volume
 * profile edges, the 80% rule, LVN pass-through, session VWAP bounce / reclaim, TPO open-location rules, delta /
 * CVD divergence and absorption (SBar.delta only; approximate deltas lower the score), plus the futures-style
 * order-flow scalp (absorption + delta flip, LIST B §6).
 */
import { Detector, Dir, Params, SetupSignal } from '../../types';
import {
  P_BUF, Prep, atrAt, bear, body, bull, clv, confluence, days, define, fmtP, levels, memo, mk, mgmt, nextSwing, num, pending, pivots, profile, range, rejects, str, vwap, volSma,
} from './core';

const SDV = 'Supply & demand / volume';
const OF = 'Order flow';

// ── Supply / demand zones ────────────────────────────────────────────────────────────────────────────────

interface SDZone { dir: Dir; top: number; bot: number; out: number; base0: number; kind: string }

function sdZones(P: Prep, legAtr: number): SDZone[] {
  return memo(P, `sd${legAtr}`, () => {
    const out: SDZone[] = [];
    for (let o = Math.max(P.S + 2, 2); o <= P.L; o++) {
      if (body(P, o) < legAtr * atrAt(P, o)) continue;
      const dOut: Dir | null = bull(P, o) ? 'long' : bear(P, o) ? 'short' : null;
      if (!dOut) continue;
      for (let nb = 1; nb <= 4; nb++) {
        const b0 = o - nb, li = b0 - 1;
        if (li < P.S) break;
        let small = true;
        for (let b = b0; b < o; b++) if (body(P, b) > 0.5 * atrAt(P, b)) { small = false; break; }
        if (!small) continue;
        if (body(P, li) < legAtr * atrAt(P, li)) continue;
        const inUp = bull(P, li);
        let top = -Infinity, bot = Infinity;
        for (let b = b0; b < o; b++) {
          if (dOut === 'long') { top = Math.max(top, Math.max(P.o[b], P.c[b])); bot = Math.min(bot, P.l[b]); }
          else { top = Math.max(top, P.h[b]); bot = Math.min(bot, Math.min(P.o[b], P.c[b])); }
        }
        if (!(top > bot)) break;
        const kind = dOut === 'long' ? (inUp ? 'Rally-base-rally' : 'Drop-base-rally') : inUp ? 'Rally-base-drop' : 'Drop-base-drop';
        out.push({ dir: dOut, top, bot, out: o, base0: b0, kind });
        break;
      }
    }
    return out;
  });
}

function sdDet(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const zs = sdZones(P, num(p, 'legAtr', 1));
  const res: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.25) * P.A;
  const count: Record<Dir, number> = { long: 0, short: 0 };
  for (let k = zs.length - 1; k >= 0; k--) {
    const z = zs[k];
    if (count[z.dir] >= 2) continue;
    const s = z.dir === 'long' ? 1 : -1;
    const inside = (i: number) => (z.dir === 'long' ? P.l[i] <= z.top : P.h[i] >= z.bot);
    let touches = 0, broken = false;
    for (let i = z.out + 1; i < P.L; i++) {
      if (z.dir === 'long' ? P.c[i] < z.bot : P.c[i] > z.top) { broken = true; break; }
      if (inside(i) && !inside(i - 1)) touches++;
    }
    if (broken || touches > 1) continue;
    count[z.dir]++;
    const prox = z.dir === 'long' ? z.top : z.bot, dist = z.dir === 'long' ? z.bot : z.top;
    const reversal = z.kind === 'Drop-base-rally' || z.kind === 'Rally-base-drop';
    const status = touches === 0 ? 'fresh' : 'tested once';
    const cf = confluence(P, z.dir);
    const base = (touches === 0 ? 55 : 42) + (reversal ? 6 : 0) + (z.out - z.base0 <= 2 ? 4 : 0) + cf.pts;
    const reasons = [`${z.kind} ${z.dir === 'long' ? 'demand' : 'supply'} zone ${fmtP(P, z.bot)}–${fmtP(P, z.top)} (${status})`, ...cf.reasons];
    const tg = [nextSwing(P, prox, z.dir)].filter((x): x is number => x !== undefined);
    const common = { dir: z.dir, anchor: P.t[z.base0], type: 'limit' as const, entry: prox, zone: [z.bot, z.top] as [number, number], stop: dist - s * buf, targets: tg,
      how: `Limit at the proximal line ${fmtP(P, prox)}; stop beyond the distal line ${fmtP(P, dist)}.`, invalidation: `A close beyond the distal line ${fmtP(P, dist)}.`,
      management: mgmt(z.dir, { extra: 'TP1 = the opposing zone / last swing.' }) };
    if (inside(P.L) && !inside(P.L - 1) && (P.c[P.L] - dist) * s > 0) {
      res.push(mk(id, P, { ...common, state: 'triggered', score: base, reasons: [...reasons, 'Price returned to the zone (limit filled)'] }));
    } else if (!inside(P.L) && (P.c[P.L] - prox) * s > 0 && (P.c[P.L] - prox) * s <= 3 * P.A) {
      res.push(mk(id, P, { ...common, state: 'forming', score: base - 10, reasons, waitingFor: [`price to return to ${fmtP(P, prox)}`], expires: 30 }));
    }
  }
  return res;
}

// ── Volume profile: prior-session POC / VA edges, 80% rule, LVN ─────────────────────────────────────────

function priorProfile(P: Prep, tpo = false) {
  return memo(P, `pprof${tpo}`, () => {
    const { list } = days(P, P.ctx.tz);
    if (list.length < 2) return null;
    const prev = list[list.length - 2], today = list[list.length - 1];
    if (prev.i1 - prev.i0 < 5) return null;
    const pr = profile(P, prev.i0, prev.i1, 40, tpo);
    return pr ? { pr, prev, today } : null;
  });
}

function vpEdges(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const x = priorProfile(P);
  if (!x || x.today.i0 > P.L - 1) return [];
  const { pr } = x;
  const tol = 0.15 * P.A, buf = num(p, 'buf', 0.25) * P.A, L = P.L;
  const lv: Array<[string, number]> = [['VAH', pr.vah], ['POC', pr.poc], ['VAL', pr.val]];
  const out: Array<SetupSignal | null> = [];
  for (const [name, lvl] of lv) {
    for (const dir of ['long', 'short'] as Dir[]) {
      const s = dir === 'long' ? 1 : -1;
      const ext = dir === 'long' ? P.l[L] : P.h[L];
      if (!((ext - lvl) * s <= tol && (P.c[L] - lvl) * s > 0 && (P.c[L - 1] - lvl) * s > 0 && ((dir === 'long' ? P.l[L - 1] : P.h[L - 1]) - lvl) * s > tol && rejects(P, L, dir))) continue;
      const others = lv.map((y) => y[1]).filter((y) => (y - lvl) * s > 0.5 * P.A);
      const cf = confluence(P, dir);
      out.push(mk(id, P, {
        dir, state: 'triggered', anchor: P.t[L], score: 48 + (name === 'POC' ? 0 : 6) + cf.pts, entry: P.c[L], stop: Math.min(ext * s, (lvl - tol) * s) * s - s * buf,
        targets: [...others, dir === 'long' ? x.prev.h : x.prev.l], reasons: [`Prior-session ${name} ${fmtP(P, lvl)} (POC ${fmtP(P, pr.poc)}, VA ${fmtP(P, pr.val)}–${fmtP(P, pr.vah)})`, 'Tested and rejected', ...cf.reasons],
        how: 'Enter at the close of the rejection bar at the profile level.', invalidation: `Acceptance through ${name} (two closes beyond).`, management: mgmt(dir, { extra: 'TP1 = next profile level.' }),
      }));
    }
  }
  return out;
}

function eightyRule(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const x = priorProfile(P);
  if (!x) return [];
  const { pr, today } = x;
  const open = P.o[today.i0];
  const dir: Dir | null = open < pr.val ? 'long' : open > pr.vah ? 'short' : null;
  if (!dir) return [];
  const need = Math.max(2, Math.ceil(3_600_000 / Math.max(60_000, P.ctx.tfMs))); // ≈ two 30-minute TPO periods
  const inVA = (i: number) => P.c[i] >= pr.val && P.c[i] <= pr.vah;
  let run = 0, trigAt = -1, runStart = -1;
  for (let i = today.i0; i <= P.L; i++) {
    run = inVA(i) ? run + 1 : 0;
    if (run === 1) runStart = i;
    if (run === need && trigAt < 0) trigAt = i;
  }
  const s = dir === 'long' ? 1 : -1, buf = num(p, 'buf', 0.25) * P.A;
  let ext = dir === 'long' ? Infinity : -Infinity;
  for (let i = Math.max(today.i0, runStart); i <= P.L; i++) ext = dir === 'long' ? Math.min(ext, P.l[i]) : Math.max(ext, P.h[i]);
  const reasons = [`Opened ${dir === 'long' ? 'below VAL' : 'above VAH'} (${fmtP(P, open)}) of the prior value area ${fmtP(P, pr.val)}–${fmtP(P, pr.vah)}`];
  const tg = [pr.poc, dir === 'long' ? pr.vah : pr.val];
  const edge = dir === 'long' ? pr.val : pr.vah;
  if (trigAt === P.L) {
    return [mk(id, P, { dir, state: 'triggered', anchor: P.t[today.i0], score: 58, entry: P.c[P.L], stop: Math.min(ext * s, edge * s) * s - s * buf, targets: tg,
      reasons: [...reasons, `${need} consecutive closes back inside value (80% rule)`], how: 'Enter at the close that completes acceptance inside value; target the far side of the VA.',
      invalidation: `Close back outside value beyond ${fmtP(P, edge)}.`, management: mgmt(dir, { extra: 'TP1 = POC, TP2 = opposite VA edge.' }) })];
  }
  if (trigAt < 0 && run > 0) {
    return [mk(id, P, { dir, state: 'forming', anchor: P.t[today.i0], score: 44, entry: P.c[P.L], stop: Math.min(ext * s, edge * s) * s - s * buf, targets: tg, reasons,
      waitingFor: [`${need - run} more close(s) inside the value area`], how: 'Wait for acceptance (consecutive closes inside value).', invalidation: 'Close back outside value.', management: mgmt(dir), expires: need })];
  }
  return [];
}

function lvnPass(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const look = num(p, 'look', 200), L = P.L;
  const pr = profile(P, Math.max(P.S, L - look), L - 1, 60);
  if (!pr) return [];
  const sm = pr.vol.map((_, k) => (pr.vol[Math.max(0, k - 1)] + pr.vol[k] + pr.vol[Math.min(pr.vol.length - 1, k + 1)]) / 3);
  const mean = sm.reduce((a, x) => a + x, 0) / sm.length;
  const px = (k: number) => pr.lo + (k + 0.5) * pr.step;
  const hvn: number[] = [], lvn: number[] = [];
  for (let k = 1; k < sm.length - 1; k++) {
    if (sm[k] >= sm[k - 1] && sm[k] >= sm[k + 1] && sm[k] >= 1.3 * mean) hvn.push(px(k));
    if (sm[k] <= sm[k - 1] && sm[k] <= sm[k + 1] && sm[k] <= 0.6 * mean) lvn.push(px(k));
  }
  const out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.25) * P.A;
  for (const x of lvn) {
    for (const dir of ['long', 'short'] as Dir[]) {
      const s = dir === 'long' ? 1 : -1;
      if (!((P.c[L] - x) * s > 0.1 * P.A && (P.c[L - 1] - x) * s <= 0 && (dir === 'long' ? bull(P, L) : bear(P, L)))) continue;
      const next = hvn.filter((y) => (y - x) * s > 0).sort((a, b) => (a - b) * s);
      out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[L], score: 48 + (next.length ? 6 : 0) + confluence(P, dir).pts, entry: P.c[L], stop: x - s * (pr.step + buf), targets: next.slice(0, 2),
        reasons: [`Close through low-volume node ${fmtP(P, x)} (${look}-bar profile)`, ...(next.length ? [`Next high-volume node ${fmtP(P, next[0])}`] : [])],
        how: 'Enter at the close through the LVN: thin volume tends to be crossed quickly toward the next HVN.', invalidation: 'Close back through the LVN.',
        management: mgmt(dir, { extra: 'Exit at the next HVN (acceptance zone).' }) }));
    }
  }
  return out;
}

// ── VWAP ─────────────────────────────────────────────────────────────────────────────────────────────────

function vwapFor(P: Prep, p: Params) {
  return str(p, 'anchor', 'session') === 'ny-rth' ? vwap(P, 'America/New_York', 570) : vwap(P, P.ctx.tz, 0);
}

function vwapBounce(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const { vw, sd } = vwapFor(P, p);
  const L = P.L, tol = 0.15 * P.A, n = num(p, 'trendBars', 10), buf = num(p, 'buf', 0.25) * P.A;
  if (L < n + 1) return [];
  const out: Array<SetupSignal | null> = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    let side = 0;
    for (let i = L - n; i < L; i++) if ((P.c[i] - vw[i]) * s > 0) side++;
    if (side < 0.7 * n) continue;
    const ext = dir === 'long' ? P.l[L] : P.h[L];
    const prevExt = dir === 'long' ? P.l[L - 1] : P.h[L - 1];
    if (!((ext - vw[L]) * s <= tol && (P.c[L] - vw[L]) * s > 0 && (prevExt - vw[L - 1]) * s > tol && rejects(P, L, dir))) continue;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[L], score: 50 + confluence(P, dir).pts, entry: P.c[L], stop: Math.min(ext * s, (vw[L] - tol) * s) * s - s * buf,
      targets: [vw[L] + s * sd[L], vw[L] + s * 2 * sd[L]], reasons: [`Trend ${dir === 'long' ? 'above' : 'below'} session VWAP (${side}/${n} closes)`, `Pullback to VWAP ${fmtP(P, vw[L])} rejected`],
      how: 'Enter at the close of the VWAP rejection bar.', invalidation: 'A close through VWAP.', management: mgmt(dir, { extra: 'TP1 = +1σ band, TP2 = +2σ band.' }) }));
  }
  return out;
}

function vwapReclaim(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const { vw, sd } = vwapFor(P, p);
  const L = P.L, m = num(p, 'below', 5), buf = num(p, 'buf', 0.25) * P.A;
  const out: Array<SetupSignal | null> = [];
  for (const dir of ['long', 'short'] as Dir[]) {
    const s = dir === 'long' ? 1 : -1;
    const crossAt = (j: number) => {
      if (j - m < 0) return false;
      if (!((P.c[j] - vw[j]) * s > 0)) return false;
      for (let i = j - m; i < j; i++) if ((P.c[i] - vw[i]) * s > 0) return false;
      return true;
    };
    const label = dir === 'long' ? 'VWAP reclaim' : 'VWAP loss / rejection';
    const tg = [vw[L] + s * sd[L], vw[L] + s * 2 * sd[L]];
    if (crossAt(L - 1) && (P.c[L] - vw[L]) * s > 0 && ((dir === 'long' ? P.l[L] : P.h[L]) - vw[L]) * s > -0.2 * P.A) {
      const ext = dir === 'long' ? Math.min(P.l[L], P.l[L - 1]) : Math.max(P.h[L], P.h[L - 1]);
      out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[L - 1], score: 52 + confluence(P, dir).pts, entry: P.c[L], stop: ext - s * buf, targets: tg,
        reasons: [`${label}: ${m}+ closes on the other side, then a close through VWAP ${fmtP(P, vw[L - 1])}`, 'Next bar held'], how: 'Enter at the close of the hold bar.',
        invalidation: 'A close back through VWAP.', management: mgmt(dir, { extra: 'TP1 = 1σ band.' }) }));
    } else if (crossAt(L)) {
      out.push(mk(id, P, { dir, state: 'forming', anchor: P.t[L], score: 40, entry: P.c[L], stop: (dir === 'long' ? P.l[L] : P.h[L]) - s * buf, targets: tg,
        reasons: [`${label} close through VWAP ${fmtP(P, vw[L])}`], waitingFor: ['the next bar to hold on this side of VWAP'], how: 'Enter if the next bar holds VWAP.',
        invalidation: 'Next bar closes back through VWAP.', management: mgmt(dir), expires: 1 }));
    }
  }
  return out;
}

// ── TPO open location ─────────────────────────────────────────────────────────────────────────────────────

function tpoOpen(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  const x = priorProfile(P, true);
  if (!x || x.today.i0 > P.L - 1) return [];
  const { pr, today } = x;
  const open = P.o[today.i0], L = P.L, tol = 0.15 * P.A, buf = num(p, 'buf', 0.25) * P.A;
  const loc = open > pr.vah ? 'above' : open < pr.val ? 'below' : 'inside';
  const plays: Array<{ dir: Dir; lvl: number; tg: number[]; why: string }> = [];
  if (loc === 'above') plays.push({ dir: 'long', lvl: pr.vah, tg: [], why: 'Open above value: initiative buying; buy the VAH retest that holds' });
  if (loc === 'below') plays.push({ dir: 'short', lvl: pr.val, tg: [], why: 'Open below value: initiative selling; sell the VAL retest that holds' });
  if (loc === 'inside') {
    plays.push({ dir: 'short', lvl: pr.vah, tg: [pr.poc, pr.val], why: 'Open inside value: responsive trade, fade VAH toward POC' });
    plays.push({ dir: 'long', lvl: pr.val, tg: [pr.poc, pr.vah], why: 'Open inside value: responsive trade, fade VAL toward POC' });
  }
  const out: Array<SetupSignal | null> = [];
  for (const pl of plays) {
    const s = pl.dir === 'long' ? 1 : -1;
    const ext = pl.dir === 'long' ? P.l[L] : P.h[L];
    // long at VAH from above (loc above) or VAL from above (inside); short mirror
    if (!((ext - pl.lvl) * s <= tol && (P.c[L] - pl.lvl) * s > 0 && rejects(P, L, pl.dir))) continue;
    let first = true;
    for (let i = today.i0; i < L; i++) if (((pl.dir === 'long' ? P.l[i] : P.h[i]) - pl.lvl) * s <= tol) { first = false; break; }
    out.push(mk(id, P, { dir: pl.dir, state: 'triggered', anchor: P.t[today.i0], score: 50 + (first ? 8 : 0) + confluence(P, pl.dir).pts, entry: P.c[L],
      stop: Math.min(ext * s, (pl.lvl - tol) * s) * s - s * buf, targets: pl.tg, reasons: [pl.why, `Prior TPO value ${fmtP(P, pr.val)}–${fmtP(P, pr.vah)}, POC ${fmtP(P, pr.poc)}`, ...(first ? ['First test today'] : [])],
      how: 'Enter at the close of the rejection bar at the value-area edge.', invalidation: 'Acceptance through the edge (two closes).', management: mgmt(pl.dir), meta: { open: loc } }));
  }
  return out;
}

// ── Order flow (SBar.delta only) ────────────────────────────────────────────────────────────────────────

function deltaInfo(P: Prep): { ok: boolean; approx: boolean } {
  return memo(P, 'dinfo', () => {
    let have = 0, ap = 0;
    const from = Math.max(0, P.L - 49);
    for (let i = from; i <= P.L; i++) { if (P.b[i].delta !== undefined && Number.isFinite(P.b[i].delta)) have++; if (P.b[i].approx) ap++; }
    const n = P.L - from + 1;
    return { ok: have >= 0.8 * n, approx: ap > 0.2 * n };
  });
}
const dl = (P: Prep, i: number) => P.b[i].delta ?? 0;
const approxNote = (P: Prep) => (deltaInfo(P).approx ? { pen: -20, r: ['Delta is estimated (approx bars): lower confidence'] } : { pen: 0, r: [] as string[] });

function deltaDiv(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  if (!deltaInfo(P).ok) return [];
  const n = num(p, 'look', 10), L = P.L, buf = num(p, 'buf', 0.25) * P.A;
  let hh = -Infinity, ll = Infinity;
  for (let i = L - n; i < L; i++) { hh = Math.max(hh, P.h[i]); ll = Math.min(ll, P.l[i]); }
  const ap = approxNote(P), out: Array<SetupSignal | null> = [];
  if (P.h[L] > hh && dl(P, L) < 0 && clv(P, L) < 0.5) {
    out.push(mk(id, P, { dir: 'short', state: 'triggered', anchor: P.t[L], score: 52 + ap.pen + Math.min(10, (-dl(P, L) / Math.max(1, P.v[L])) * 30), entry: P.c[L], stop: P.h[L] + buf, targets: [ll],
      reasons: [`New ${n}-bar high with negative delta (${dl(P, L).toFixed(0)})`, 'Close in the lower half', ...ap.r], how: 'Enter at the close: buyers failed to lift the new high.',
      invalidation: 'A new high above the divergence bar.', management: mgmt('short') }));
  }
  if (P.l[L] < ll && dl(P, L) > 0 && clv(P, L) > 0.5) {
    out.push(mk(id, P, { dir: 'long', state: 'triggered', anchor: P.t[L], score: 52 + ap.pen + Math.min(10, (dl(P, L) / Math.max(1, P.v[L])) * 30), entry: P.c[L], stop: P.l[L] - buf, targets: [hh],
      reasons: [`New ${n}-bar low with positive delta (+${dl(P, L).toFixed(0)})`, 'Close in the upper half', ...ap.r], how: 'Enter at the close: sellers failed to push the new low.',
      invalidation: 'A new low below the divergence bar.', management: mgmt('long') }));
  }
  return out;
}

function isAbsorption(P: Prep, j: number, dir: Dir, volX: number): boolean {
  const vs = volSma(P, 20);
  if (j < 4 || !Number.isFinite(vs[j]) || P.v[j] < volX * vs[j] || range(P, j) > 0.8 * atrAt(P, j)) return false;
  const d = dl(P, j);
  // long = aggressive sellers absorbed at support after a decline; short = buyers absorbed at resistance
  return dir === 'long' ? d < -0.15 * P.v[j] && P.c[j - 3] > P.c[j] && clv(P, j) >= 0.35 : d > 0.15 * P.v[j] && P.c[j - 3] < P.c[j] && clv(P, j) <= 0.65;
}

function atLevel(P: Prep, j: number, dir: Dir): string | null {
  const ext = dir === 'long' ? P.l[j] : P.h[j];
  for (const x of levels(P)) if (Math.abs(x.price - ext) <= 0.5 * P.A) return `S/R ${fmtP(P, x.price)}`;
  let e = ext;
  for (let i = Math.max(0, j - 20); i < j; i++) e = dir === 'long' ? Math.min(e, P.l[i]) : Math.max(e, P.h[i]);
  return Math.abs(e - ext) <= 0.25 * P.A ? `20-bar ${dir === 'long' ? 'low' : 'high'}` : null;
}

function absorption(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  if (!deltaInfo(P).ok) return [];
  const out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.25) * P.A, ap = approxNote(P);
  for (let j = Math.max(4, P.L - 3); j <= P.L; j++) {
    for (const dir of ['long', 'short'] as Dir[]) {
      if (!isAbsorption(P, j, dir, num(p, 'volX', 1.8))) continue;
      const lv = atLevel(P, j, dir);
      if (!lv) continue;
      const s = dir === 'long' ? 1 : -1;
      const trig = dir === 'long' ? P.h[j] : P.l[j], inval = dir === 'long' ? P.l[j] : P.h[j];
      const st = pending(P, j, dir, trig, inval, 3);
      if (!st) continue;
      out.push(mk(id, P, { dir, state: st, anchor: P.t[j], score: 55 + ap.pen + confluence(P, dir, j).pts, type: 'stop', entry: trig, stop: inval - s * buf,
        targets: [nextSwing(P, trig, dir)].filter((x): x is number => x !== undefined),
        reasons: [`Absorption at ${lv}: ${(P.v[j] / Math.max(1e-9, volSma(P, 20)[j])).toFixed(1)}× volume, small range, delta ${dl(P, j).toFixed(0)} against the move`, ...ap.r],
        waitingFor: [`a break of the absorption bar ${dir === 'long' ? 'high' : 'low'} ${fmtP(P, trig)}`], how: 'Stop order beyond the absorption bar.',
        invalidation: 'Price breaks the other side of the absorption bar.', management: mgmt(dir), expires: 3 }));
    }
  }
  return out;
}

function cvdDiv(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  if (!deltaInfo(P).ok) return [];
  const cvd = memo(P, 'cvd', () => { const a = new Float64Array(P.n); let s = 0; for (let i = 0; i < P.n; i++) { s += dl(P, i); a[i] = s; } return a; });
  const pv = pivots(P, num(p, 'k', 3)).filter((x) => x.conf <= P.L);
  const out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.25) * P.A, ap = approxNote(P);
  for (const kind of ['low', 'high'] as const) {
    const ps = pv.filter((x) => x.kind === kind);
    if (ps.length < 2) continue;
    const a = ps[ps.length - 2], b = ps[ps.length - 1];
    if (b.conf !== P.L) continue;
    const dir: Dir = kind === 'low' ? 'long' : 'short';
    const div = kind === 'low' ? b.p < a.p && cvd[b.i] > cvd[a.i] : b.p > a.p && cvd[b.i] < cvd[a.i];
    if (!div) continue;
    let mid = kind === 'low' ? -Infinity : Infinity;
    for (let i = a.i; i <= b.i; i++) mid = kind === 'low' ? Math.max(mid, P.h[i]) : Math.min(mid, P.l[i]);
    const s = dir === 'long' ? 1 : -1;
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[b.i], score: 52 + ap.pen + confluence(P, dir).pts, entry: P.c[P.L], stop: b.p - s * buf, targets: [mid],
      reasons: [`Price ${kind === 'low' ? 'lower low' : 'higher high'} (${fmtP(P, a.p)} → ${fmtP(P, b.p)}) but CVD ${kind === 'low' ? 'higher' : 'lower'}`, ...ap.r],
      how: 'Enter at the close of the bar that confirms the swing.', invalidation: `Price beyond ${fmtP(P, b.p)}.`, management: mgmt(dir, { extra: 'TP1 = the swing between the two extremes.' }) }));
  }
  return out;
}

function ofScalp(P: Prep, p: Params, id: string): Array<SetupSignal | null> {
  if (!deltaInfo(P).ok) return [];
  const L = P.L, j = L - 1, out: Array<SetupSignal | null> = [];
  const buf = num(p, 'buf', 0.15) * P.A, ap = approxNote(P);
  for (const dir of ['long', 'short'] as Dir[]) {
    if (!isAbsorption(P, j, dir, num(p, 'volX', 1.8))) continue;
    const s = dir === 'long' ? 1 : -1;
    const flip = dl(P, L) * s > 0.1 * P.v[L] && (P.c[L] - P.c[j]) * s > 0 && (dir === 'long' ? bull(P, L) : bear(P, L));
    if (!flip) continue;
    const lv = atLevel(P, j, dir);
    out.push(mk(id, P, { dir, state: 'triggered', anchor: P.t[j], score: 50 + (lv ? 10 : 0) + ap.pen, entry: P.c[L], stop: (dir === 'long' ? Math.min(P.l[j], P.l[L]) : Math.max(P.h[j], P.h[L])) - s * buf,
      targets: [], rs: [1, 2], reasons: ['Absorption bar (high volume, small range, delta against the move)', `Delta flipped ${dir === 'long' ? 'positive' : 'negative'} on the next bar`, ...(lv ? [`At ${lv}`] : []), ...ap.r],
      how: 'Enter at the close of the delta-flip bar.', invalidation: 'Absorption extreme broken.', management: mgmt(dir, { trail: 'none', time: 'exit after 10 bars if TP1 is not reached', extra: 'Scalp: 1R then 2R.' }) }));
  }
  return out;
}

const NP = (key: string, label: string, def: number, min: number, max: number, step: number) => ({ key, label, type: 'number' as const, default: def, min, max, step });
const ANCHOR = { key: 'anchor', label: 'VWAP anchor', type: 'select' as const, default: 'session', options: ['session', 'ny-rth'] };
const H = 3_600_000;

export const VOLUME_DETECTORS: Detector[] = [
  define({ id: 'sd_zones', name: 'Supply / demand zone', family: SDV, summary: 'Leg-in ≥ 1×ATR, 1–4 small-body base bars, leg-out ≥ 1×ATR (RBD/DBR, also RBR/DBD). Limit at the proximal line on the first (fresh) or second (tested) return.', style: ['day', 'swing'], minBars: 40,
    params: [P_BUF, NP('legAtr', 'Leg body (×ATR)', 1, 0.5, 4, 0.1)], run: sdDet }),
  define({ id: 'vp_value_edges', name: 'Volume profile POC / VA reaction', family: SDV, summary: 'Prior-session volume profile (70% VA); first tag of VAH/VAL/POC from one side and a rejection close.', style: ['day'], minBars: 60, maxTf: H, params: [P_BUF], run: vpEdges }),
  define({ id: 'vp_80_rule', name: 'Value area 80% rule', family: SDV, summary: 'Open outside the prior value area, then consecutive closes back inside (≈ two 30-minute periods) → target the far side of value.', style: ['day'], minBars: 60, maxTf: 30 * 60_000, params: [P_BUF], run: eightyRule }),
  define({ id: 'vp_lvn', name: 'HVN / LVN pass-through', family: SDV, summary: 'Close through a low-volume node of the 200-bar profile → toward the next high-volume node.', style: ['day', 'scalp'], minBars: 80,
    params: [P_BUF, NP('look', 'Profile bars', 200, 50, 500, 10)], run: lvnPass }),
  define({ id: 'vwap_bounce', name: 'VWAP bounce / rejection', family: SDV, summary: 'Trend on one side of session VWAP (≥ 70% of 10 closes); pullback tags VWAP and rejects. Targets at the σ bands.', style: ['scalp', 'day'], minBars: 30, maxTf: H,
    params: [P_BUF, ANCHOR, NP('trendBars', 'Trend bars', 10, 3, 50, 1)], run: vwapBounce }),
  define({ id: 'vwap_reclaim', name: 'VWAP reclaim / loss', family: SDV, summary: '≥ 5 closes on one side, a close through VWAP (forming), then the next bar holds (triggered).', style: ['scalp', 'day'], minBars: 30, maxTf: H,
    params: [P_BUF, ANCHOR, NP('below', 'Bars on the other side first', 5, 2, 30, 1)], run: vwapReclaim }),
  define({ id: 'tpo_open_location', name: 'TPO open location', family: SDV, summary: 'Prior-session TPO (time) value area. Open above/below value → trade the retest of the edge with the open; open inside → fade the edges toward POC.', style: ['day'], minBars: 60, maxTf: H,
    params: [P_BUF], run: tpoOpen }),
  define({ id: 'of_delta_divergence', name: 'Delta divergence', family: OF, summary: 'New 10-bar high with negative bar delta and a weak close (or the low mirror). Needs SBar.delta; approx bars score lower.', style: ['scalp', 'day'], minBars: 30,
    params: [P_BUF, NP('look', 'Lookback bars', 10, 3, 50, 1)], run: deltaDiv }),
  define({ id: 'of_absorption', name: 'Absorption at a level', family: OF, summary: '≥ 1.8× volume, range ≤ 0.8×ATR, delta against the approach, at S/R or a 20-bar extreme; stop entry beyond the bar.', style: ['scalp', 'day'], minBars: 30,
    params: [P_BUF, NP('volX', 'Volume multiple', 1.8, 1, 6, 0.1)], run: absorption }),
  define({ id: 'of_cvd_divergence', name: 'CVD divergence', family: OF, summary: 'Lower swing low with a higher cumulative delta (or the high mirror); triggered on the bar that confirms the swing.', style: ['day', 'scalp'], minBars: 40,
    params: [P_BUF, NP('k', 'Swing strength', 3, 2, 8, 1)], run: cvdDiv }),
  define({ id: 'fut_of_scalp', name: 'Order-flow scalp (absorption + delta flip)', family: 'Futures / prop', summary: 'Absorption bar followed by a bar whose delta flips with the trade direction; 1R/2R scalp targets.', style: ['scalp'], minBars: 30, maxTf: 15 * 60_000,
    params: [{ ...P_BUF, default: 0.15 }, NP('volX', 'Volume multiple', 1.8, 1, 6, 0.1)], run: ofScalp }),
];
