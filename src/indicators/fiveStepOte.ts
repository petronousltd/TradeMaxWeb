/**
 * 5-Step OTE (Pack 22 — "5 Steps For The Perfect Trading Set Up", @tomcampcoaching), from the transcript and frames.
 * Pure, closed bars only, no look-ahead (the higher timeframe is built from closed HTF candles, swing points are
 * confirmed pivots):
 *  1. Key level (higher timeframe): an "area of imbalance" — an HTF fair value gap (bearish: HTF candle k's high below
 *     candle k−2's low). Live until a close beyond its far edge or `maxAgeHtf` HTF candles.
 *  2. Liquidity sweep (smaller timeframe): price "sweeps a recent high or low" — a candle takes out the most recent
 *     confirmed swing high (at or below the imbalance) and trades into the imbalance.
 *  3. Break of structure: price "breaks structure to the downside, breaking the trend" — a close below the last swing
 *     low before the sweep high, within `bosBars` of the sweep.
 *  4. Trading range: "the last high and the last low from the liquidity sweep and the break of structure", measured
 *     high (100 %) to low (0 %). The low follows new lows until price retraces half the range (then it is fixed).
 *  5. OTE entry: a limit "at 71 % of this trading range", "stop loss above the high", "take profit at the trading range
 *     low" (≈ 1 : 2.45 at 71 % — the video's "one to two"). Cancelled on a close above the high, when price reaches the
 *     target before the fill, or after `expiryBars`. One setup per imbalance. Bullish is the mirror.
 */

export interface OteBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface OteParams {
  /** Higher timeframe for the key level (ms); 0 = automatic (1m → 15m, ≤ 5m → 1h, ≤ 15m → 4h, else 1D). */
  htf: number;
  /** Minimum imbalance size (× the HTF ATR 14). */
  fvgAtr: number;
  /** An imbalance expires after this many HTF candles. */
  maxAgeHtf: number;
  /** Swing points: bars each side for the swept high / low and for the low the break of structure takes out. */
  sweepLen: number;
  bosLen: number;
  /** The sweep candle must close back on the near side of the swept level (off = a break through counts, as in the video). */
  wickClose: boolean;
  /** Bars after the sweep for the break of structure. */
  bosBars: number;
  /** Entry level of the range (0.71 = 71 %; 0.786 / 0.886 deeper). */
  entry: number;
  /** Target level of the range (0 = the range low; −0.146 / −0.272 extensions) — or a fixed R when `targetR` > 0. */
  target: number;
  targetR: number;
  /** Stop beyond the 100 % level by this fraction of the range (0 = exactly at the high). */
  stopBuf: number;
  /** Skip orders under this reward : risk. */
  minRR: number;
  /** Cancel the order this many bars after the break of structure. */
  expiryBars: number;
  /** Close a filled trade after this many bars. */
  maxHold: number;
  dirs: 'both' | 'long' | 'short';
}

export const OTE_DEFAULTS: OteParams = {
  htf: 0,
  fvgAtr: 0.3,
  maxAgeHtf: 50,
  sweepLen: 3,
  bosLen: 2,
  wickClose: false,
  bosBars: 30,
  entry: 0.71,
  target: 0,
  targetR: 0,
  stopBuf: 0,
  minRR: 1.5,
  expiryBars: 48,
  maxHold: 288,
  dirs: 'both',
};

/** The Fibonacci levels drawn (the video's list). */
export const OTE_FIBS = [1, 0.886, 0.786, 0.71, 0.618, 0.5, 0, -0.146, -0.272, -0.414, -0.618];

export interface OteZone {
  dir: 1 | -1;
  top: number;
  bot: number;
  /** When the HTF imbalance became known (the close of its third HTF candle) and its first HTF candle's time. */
  t: number;
  t0: number;
  /** LTF bar index from which it is live, and where it ended (close beyond / expiry). */
  i: number;
  end?: number;
  /** Why it ended: a close through its far edge, or too old. */
  endWhy?: 'closed through' | 'expired';
  used: boolean;
}

export type OteStatus = 'swept' | 'bos' | 'order' | 'filled' | 'done' | 'cancelled';
export interface OteSetup {
  dir: 1 | -1;
  zone: OteZone;
  /** Step 2: the swept swing (price, bar) and the sweep candle; the sweep extreme (100 %) and its bar. */
  swept: { p: number; i: number };
  sweepI: number;
  r100: number;
  r100I: number;
  /** Step 3: the swing taken out (price, bar) and the breaking candle. */
  bos?: { p: number; from: number; i: number };
  /** Step 4: the range's other end (0 %), its bar, and whether it is fixed (half the range retraced). */
  r0?: number;
  r0I?: number;
  frozen?: boolean;
  /** Step 5. */
  entry?: number;
  stop?: number;
  target?: number;
  rr?: number;
  fillI?: number;
  exitI?: number;
  r?: number;
  how?: 'target' | 'stop' | 'time';
  /** The bar where the setup ended (done or cancelled). */
  endI?: number;
  /** While waiting for the break of structure: the swing it has to close through (and that swing's bar). */
  need?: { p: number; i: number };
  status: OteStatus;
  /** 2 swept · 3 BOS · 4 range set + order waiting · 5 filled (OTE entry). */
  stage: 2 | 3 | 4 | 5;
  why?: string;
}

export interface OteResult {
  zones: OteZone[];
  setups: OteSetup[];
  htf: number;
  /** The latest confirmed swing high / low not yet swept (what step 2 has to take out next). */
  lastHigh?: { p: number; i: number };
  lastLow?: { p: number; i: number };
}

/** The automatic higher timeframe for a chart timeframe. */
export function oteHtf(tf: number, htf = 0): number {
  if (htf > tf) return htf;
  return tf <= 60_000 ? 900_000 : tf <= 300_000 ? 3_600_000 : tf <= 900_000 ? 14_400_000 : 86_400_000;
}
/** Price at a range level (1 = 100 % = the sweep extreme, 0 = the range's other end, negative = extensions). */
export const oteLevel = (s: Pick<OteSetup, 'r100'>, r0: number, p: number) => r0 + p * (s.r100 - r0);

export function runFiveStepOte(bars: readonly OteBar[], p: OteParams = OTE_DEFAULTS): OteResult {
  const zones: OteZone[] = [];
  const setups: OteSetup[] = [];
  const n = bars.length;
  if (n < 10) return { zones, setups, htf: p.htf };
  const tf = Math.max(1, Math.min(...[1, 2, 3].map((k) => bars[k].t - bars[k - 1].t).filter((x) => x > 0)));
  const htf = oteHtf(tf, p.htf);
  const allow = (d: 1 | -1) => p.dirs === 'both' || (p.dirs === 'long' ? d === 1 : d === -1);
  // HTF candles, closed as the LTF bars move into the next HTF bucket.
  const H: Array<{ t: number; o: number; h: number; l: number; c: number }> = [];
  let cur: { t: number; o: number; h: number; l: number; c: number } | undefined;
  const trs: number[] = [];
  // Confirmed LTF swing points (for the sweep).
  const highs: Array<{ p: number; i: number }> = [];
  const lows: Array<{ p: number; i: number }> = [];
  /** A pivot at j with `len` bars each side (left strictly beaten, right not exceeded). Call only for j + len ≤ i. */
  const pivot = (j: number, len: number, hi: boolean) => {
    if (j - len < 0 || j + len >= n) return false;
    const v = hi ? bars[j].h : bars[j].l;
    for (let k = j - len; k <= j + len; k++) {
      if (k === j) continue;
      const w = hi ? bars[k].h : bars[k].l;
      if (k < j ? (hi ? w >= v : w <= v) : hi ? w > v : w < v) return false;
    }
    return true;
  };
  let active: OteSetup | undefined;
  let curI = 0;
  const close = (s: OteSetup, status: OteStatus, why?: string) => {
    s.endI = curI;
    s.status = status;
    if (why) s.why = why;
    s.zone.used = true;
    active = undefined;
  };
  for (let i = 0; i < n; i++) {
    curI = i;
    const b = bars[i];
    // ── Step 1: when a new HTF bucket starts the previous HTF candle is closed — an imbalance ending on it?
    const bucket = Math.floor(b.t / htf) * htf;
    if (!cur || bucket !== cur.t) {
      if (cur) {
        H.push(cur);
        const k = H.length - 1;
        if (k >= 1) trs.push(Math.max(H[k].h - H[k].l, Math.abs(H[k].h - H[k - 1].c), Math.abs(H[k].l - H[k - 1].c)));
        if (k >= 2) {
          const atr = trs.length ? trs.slice(-14).reduce((a, x) => a + x, 0) / Math.min(14, trs.length) : 0;
          const c1 = H[k - 2];
          const c3 = H[k];
          const min = p.fvgAtr * atr;
          if (c3.h < c1.l && c1.l - c3.h >= min) zones.push({ dir: -1, top: c1.l, bot: c3.h, t: bucket, t0: c1.t, i, used: false });
          else if (c3.l > c1.h && c3.l - c1.h >= min) zones.push({ dir: 1, top: c3.l, bot: c1.h, t: bucket, t0: c1.t, i, used: false });
        }
      }
      cur = { t: bucket, o: b.o, h: b.h, l: b.l, c: b.c };
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
    }
    // Swing points confirmed by this bar.
    if (pivot(i - p.sweepLen, p.sweepLen, true)) highs.push({ p: bars[i - p.sweepLen].h, i: i - p.sweepLen });
    if (pivot(i - p.sweepLen, p.sweepLen, false)) lows.push({ p: bars[i - p.sweepLen].l, i: i - p.sweepLen });
    /** The last confirmed swing low (short) / high (long) before the sweep extreme — the structure the BOS breaks. */
    const structure = (wantLow: boolean, before: number, after: number) => {
      const from = Math.min(before - 1, i - p.bosLen);
      for (let j = from; j > after; j--) if (pivot(j, p.bosLen, !wantLow)) return { p: wantLow ? bars[j].l : bars[j].h, i: j };
      for (let j = Math.min(from, after); j >= Math.max(0, before - 200); j--) if (pivot(j, p.bosLen, !wantLow)) return { p: wantLow ? bars[j].l : bars[j].h, i: j };
      return undefined;
    };
    // Live imbalances: a close beyond the far edge, or old age, ends them.
    for (const z of zones) {
      if (z.end !== undefined || z.i > i) continue;
      if (z.dir === -1 ? b.c > z.top : b.c < z.bot) Object.assign(z, { end: i, endWhy: 'closed through' });
      else if (b.t - z.t > p.maxAgeHtf * htf) Object.assign(z, { end: i, endWhy: 'expired' });
    }
    // ── The setup in progress.
    const s = active;
    if (s) {
      const d = s.dir;
      if (s.status === 'swept') {
        if (d === -1 ? b.h > s.r100 : b.l < s.r100) {
          s.r100 = d === -1 ? b.h : b.l;
          s.r100I = i;
        }
        if (d === -1 ? b.c > s.zone.top : b.c < s.zone.bot) close(s, 'cancelled', 'price closed through the imbalance');
        else {
          // Step 3: a close through the last swing low (short) before the sweep high.
          const sw = structure(d === -1, s.r100I, s.swept.i);
          s.need = sw;
          if (sw && (d === -1 ? b.c < sw.p : b.c > sw.p)) {
            s.bos = { p: sw.p, from: sw.i, i };
            // Step 4: the range — the sweep extreme (100 %) to the extreme since (0 %).
            let r0 = d === -1 ? Infinity : -Infinity;
            let r0I = i;
            for (let k = s.r100I; k <= i; k++)
              if (d === -1 ? bars[k].l < r0 : bars[k].h > r0) {
                r0 = d === -1 ? bars[k].l : bars[k].h;
                r0I = k;
              }
            Object.assign(s, { r0, r0I, frozen: false, status: 'bos', stage: 3 });
          } else if (i - s.sweepI > p.bosBars) close(s, 'cancelled', `no break of structure within ${p.bosBars} bars`);
        }
      } else if (s.status === 'bos' || s.status === 'order') {
        const levels = () => {
          const entry = oteLevel(s, s.r0!, p.entry);
          // Beyond the 100 % level: above the high for a short, below the low for a long.
          const stop = s.r100 - d * p.stopBuf * Math.abs(s.r100 - s.r0!);
          const target = p.targetR > 0 ? entry + d * p.targetR * Math.abs(stop - entry) : oteLevel(s, s.r0!, p.target);
          return { entry, stop, target, rr: Math.abs(target - entry) / Math.max(1e-12, Math.abs(stop - entry)) };
        };
        // Step 5: the order rests at the range's levels as they stood when this bar opened.
        const L = levels();
        if (s.status === 'bos') {
          Object.assign(s, L, { status: 'order', stage: 4 });
          if (L.rr < p.minRR) close(s, 'cancelled', `reward : risk ${L.rr.toFixed(2)} under ${p.minRR}`);
        }
        if (active === s && i > s.bos!.i) {
          Object.assign(s, L);
          if (d === -1 ? b.h >= L.entry : b.l <= L.entry) {
            // Filled at the OTE level (a gap through it fills at the open — never worse than the order).
            s.entry = d === -1 ? Math.max(L.entry, Math.min(b.o, L.stop)) : Math.min(L.entry, Math.max(b.o, L.stop));
            s.fillI = i;
            Object.assign(s, { status: 'filled', stage: 5 });
            // A stop inside the fill candle counts (the order inside a candle is unknown).
            if (d === -1 ? b.h >= L.stop : b.l <= L.stop) {
              Object.assign(s, { exitI: i, r: -1, how: 'stop' });
              close(s, 'done');
            }
          } else if (d === -1 ? b.c > s.r100 : b.c < s.r100) close(s, 'cancelled', 'price closed beyond the range high');
          else if (s.frozen && (d === -1 ? b.l <= L.target : b.h >= L.target)) close(s, 'cancelled', 'price reached the target before the entry');
          else if (i - s.bos!.i > p.expiryBars) close(s, 'cancelled', `no fill within ${p.expiryBars} bars`);
          else {
            if (!s.frozen && (d === -1 ? b.l < s.r0! : b.h > s.r0!)) {
              s.r0 = d === -1 ? b.l : b.h;
              s.r0I = i;
            }
            if (d === -1 ? b.h >= oteLevel(s, s.r0!, 0.5) : b.l <= oteLevel(s, s.r0!, 0.5)) s.frozen = true;
          }
        }
      } else if (s.status === 'filled' && i > s.fillI!) {
        const risk = Math.abs(s.entry! - s.stop!);
        if (d === -1 ? b.h >= s.stop! : b.l <= s.stop!) {
          Object.assign(s, { exitI: i, r: -1, how: 'stop' });
          close(s, 'done');
        } else if (d === -1 ? b.l <= s.target! : b.h >= s.target!) {
          Object.assign(s, { exitI: i, r: Math.abs(s.target! - s.entry!) / risk, how: 'target' });
          close(s, 'done');
        } else if (i - s.fillI! >= p.maxHold) {
          Object.assign(s, { exitI: i, r: ((b.c - s.entry!) * d) / risk, how: 'time' });
          close(s, 'done');
        }
      }
    }
    // ── Step 2: no setup running — a liquidity sweep into a live, unused imbalance starts one.
    if (!active) {
      const lastHigh = highs[highs.length - 1];
      const lastLow = lows[lows.length - 1];
      for (let k = zones.length - 1; k >= 0; k--) {
        const z = zones[k];
        if (z.used || z.end !== undefined || z.i > i || !allow(z.dir)) continue;
        const sw = z.dir === -1 ? lastHigh : lastLow;
        // The recent high / low must have formed after the imbalance's displacement (from its third HTF candle on):
        // the video's swing is in the LTF rally back up into the imbalance, not one from before it.
        if (!sw || bars[sw.i].t < z.t - htf) continue;
        const swept =
          z.dir === -1
            ? b.h > sw.p && sw.p <= z.top && b.h >= z.bot && (!p.wickClose || b.c < sw.p)
            : b.l < sw.p && sw.p >= z.bot && b.l <= z.top && (!p.wickClose || b.c > sw.p);
        if (!swept) continue;
        active = { dir: z.dir, zone: z, swept: { p: sw.p, i: sw.i }, sweepI: i, r100: z.dir === -1 ? b.h : b.l, r100I: i, status: 'swept', stage: 2 };
        setups.push(active);
        // The swing is used up: a later sweep needs a new swing.
        if (z.dir === -1) highs.length = 0;
        else lows.length = 0;
        break;
      }
    }
  }
  return { zones, setups, htf, lastHigh: highs[highs.length - 1], lastLow: lows[lows.length - 1] };
}

// ── The rules checker: each step met (✓), waiting (… with what it waits for) or failed (✗ with the reason) ──

export interface OteCheck {
  mark: '✓' | '…' | '✗';
  text: string;
}
export interface OteChecklist {
  head: string;
  /** Steps met so far (0–5). */
  stage: number;
  dir?: 1 | -1;
  checks: OteCheck[];
  setup?: OteSetup;
}
const fmtN = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const hm = (t: number) => new Date(t).toISOString().slice(11, 16);
const tfLabel = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= 3_600_000 ? `${ms / 3_600_000}H` : `${ms / 60_000}m`);
const lvl = (x: number) => `${Number((x * 100).toFixed(1))} %`;

/**
 * The five rules for the latest bar: the setup in progress (or one that ended in the last `recentBars`), otherwise
 * what the next setup is waiting for at the live imbalance price is in or nearest to. Times are UTC.
 */
export function oteChecklist(r: OteResult, bars: readonly OteBar[], p: OteParams, recentBars = 30): OteChecklist {
  const n = bars.length;
  const HTF = tfLabel(r.htf);
  const T = (i: number) => hm(bars[Math.max(0, Math.min(i, n - 1))].t);
  const word = (d: 1 | -1) => (d === -1 ? 'bearish' : 'bullish');
  const tgt = p.targetR > 0 ? `${p.targetR}R` : p.target === 0 ? 'the range low (0 %)' : lvl(p.target);
  const s = r.setups[r.setups.length - 1];
  const showSetup = s && (s.endI === undefined || n - 1 - s.endI <= recentBars);
  if (s && showSetup) {
    const d = s.dir;
    const ext = d === -1 ? 'high' : 'low';
    const z = s.zone;
    const side = d === -1 ? 'sell' : 'buy';
    const c: OteCheck[] = [];
    c.push({ mark: '✓', text: `① Key level: ${word(d)} imbalance ${fmtN(z.bot)}–${fmtN(z.top)} (${HTF}, from ${T(z.i)})` });
    c.push({ mark: '✓', text: `② Liquidity sweep: took the recent ${ext} ${fmtN(s.swept.p)} (${T(s.swept.i)}) at ${T(s.sweepI)} → sweep ${ext} ${fmtN(s.r100)} in the imbalance` });
    if (s.bos) c.push({ mark: '✓', text: `③ Break of structure: closed ${d === -1 ? 'below the last higher low' : 'above the last lower high'} ${fmtN(s.bos.p)} (${T(s.bos.from)}) at ${T(s.bos.i)}` });
    else if (s.status === 'swept') c.push({ mark: '…', text: `③ Break of structure: waiting for a close ${d === -1 ? 'below' : 'above'} ${s.need ? `${fmtN(s.need.p)} (${T(s.need.i)})` : 'the last swing'} — ${Math.max(0, p.bosBars - (n - 1 - s.sweepI))} bars left` });
    else c.push({ mark: '✗', text: `③ Break of structure: ${s.why ?? 'not made'}` });
    if (s.bos && s.r0 !== undefined) c.push({ mark: '✓', text: `④ Trading range: 100 % ${fmtN(s.r100)} → 0 % ${fmtN(s.r0)}${s.frozen || s.fillI !== undefined ? ' · fixed (half the range retraced)' : ` · 0 % follows new ${d === -1 ? 'lows' : 'highs'} until half the range is retraced`}` });
    else c.push({ mark: s.status === 'cancelled' ? '✗' : '…', text: '④ Trading range: after the break of structure' });
    if (s.fillI !== undefined) {
      c.push({ mark: '✓', text: `⑤ OTE entry: filled ${side} ${fmtN(s.entry)} (${lvl(p.entry)}) at ${T(s.fillI)} · SL ${fmtN(s.stop)} · TP ${fmtN(s.target)} · ${s.rr?.toFixed(2)}R` });
      if (s.exitI !== undefined) c.push({ mark: (s.r ?? 0) > 0 ? '✓' : '✗', text: `Result: ${s.how === 'target' ? 'target hit' : s.how === 'stop' ? 'stop hit' : 'closed (max hold)'} at ${T(s.exitI)} · ${(s.r ?? 0) >= 0 ? '+' : ''}${(s.r ?? 0).toFixed(2)}R` });
      else c.push({ mark: '…', text: `In trade · SL ${fmtN(s.stop)} · TP ${fmtN(s.target)}` });
    } else if (s.status === 'order') c.push({ mark: '…', text: `⑤ OTE entry: ${side} limit ${fmtN(s.entry)} (${lvl(p.entry)}) waiting · SL ${fmtN(s.stop)} · TP ${fmtN(s.target)} · ${s.rr?.toFixed(2)}R · ${Math.max(0, p.expiryBars - (n - 1 - s.bos!.i))} bars left` });
    else if (s.status === 'cancelled' && s.bos) c.push({ mark: '✗', text: `⑤ OTE entry: cancelled — ${s.why ?? ''}` });
    else c.push({ mark: '…', text: `⑤ OTE entry: then a ${side} limit at ${lvl(p.entry)}, stop beyond the ${ext}, target ${tgt}` });
    const stage = s.fillI !== undefined ? 5 : s.bos ? 4 : 2;
    const state = s.status === 'cancelled' ? 'cancelled' : s.status === 'done' ? 'done' : s.status === 'filled' ? 'in trade' : `step ${stage}/5`;
    return { head: `5-STEP OTE · ${d === -1 ? 'SHORT' : 'LONG'} · ${state} · key level ${HTF}`, stage, dir: d, checks: c, setup: s };
  }
  // No setup: what the next one waits for, at the live imbalance price is in (or the nearest one).
  const last = bars[n - 1];
  const live = r.zones.filter((z) => z.end === undefined && !z.used && z.i <= n - 1);
  const inside = last ? [...live].reverse().find((z) => last.h >= z.bot && last.l <= z.top) : undefined;
  const dist = (z: OteZone) => (last ? (last.c > z.top ? last.c - z.top : last.c < z.bot ? z.bot - last.c : 0) : Infinity);
  const near = inside ?? [...live].sort((a, b) => dist(a) - dist(b))[0];
  const c: OteCheck[] = [];
  if (inside) c.push({ mark: '✓', text: `① Key level: price is inside a ${word(inside.dir)} imbalance ${fmtN(inside.bot)}–${fmtN(inside.top)} (${HTF})` });
  else if (near) c.push({ mark: '…', text: `① Key level: nearest live ${word(near.dir)} imbalance ${fmtN(near.bot)}–${fmtN(near.top)} (${HTF}) — price ${fmtN(dist(near))} ${last && last.c < near.bot ? 'below' : 'above'} it` });
  else {
    const ended = [...r.zones].reverse().find((z) => z.end !== undefined);
    c.push({ mark: '✗', text: `① Key level: no live ${HTF} imbalance${ended ? ` (last: ${word(ended.dir)} ${fmtN(ended.bot)}–${fmtN(ended.top)}, ${ended.used ? 'used by a setup' : ended.endWhy} at ${T(ended.end!)})` : ''}` });
  }
  if (near) {
    const d = near.dir;
    const sw = d === -1 ? r.lastHigh : r.lastLow;
    const ok = !!sw && bars[sw.i].t >= near.t - r.htf && (d === -1 ? sw.p <= near.top : sw.p >= near.bot);
    c.push({
      mark: '…',
      text: ok
        ? `② Liquidity sweep: waiting for a candle ${d === -1 ? 'above the recent high' : 'below the recent low'} ${fmtN(sw!.p)} (${T(sw!.i)}) reaching into the imbalance (${d === -1 ? '≥' : '≤'} ${fmtN(d === -1 ? near.bot : near.top)})`
        : `② Liquidity sweep: waiting for a recent swing ${d === -1 ? 'high' : 'low'} to form ${d === -1 ? 'under' : 'over'} the imbalance, then a candle taking it into the imbalance`,
    });
    c.push({ mark: '…', text: `③ Break of structure: then a close ${d === -1 ? 'below the last higher low' : 'above the last lower high'} (within ${p.bosBars} bars)` });
    c.push({ mark: '…', text: `④ Trading range: sweep ${d === -1 ? 'high' : 'low'} = 100 %, the ${d === -1 ? 'low' : 'high'} after the break = 0 %` });
    c.push({ mark: '…', text: `⑤ OTE entry: a ${d === -1 ? 'sell' : 'buy'} limit at ${lvl(p.entry)}, stop beyond the ${d === -1 ? 'high' : 'low'}, target ${tgt}` });
  } else {
    c.push({ mark: '…', text: '② Liquidity sweep: needs a key level first' });
    c.push({ mark: '…', text: '③ Break of structure: —' });
    c.push({ mark: '…', text: '④ Trading range: —' });
    c.push({ mark: '…', text: '⑤ OTE entry: —' });
  }
  return { head: `5-STEP OTE · ${inside ? `${inside.dir === -1 ? 'SHORT' : 'LONG'} side · step 1/5` : 'waiting'} · key level ${HTF}`, stage: inside ? 1 : 0, dir: near?.dir, checks: c };
}
