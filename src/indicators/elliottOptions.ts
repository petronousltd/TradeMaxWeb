/**
 * Elliott wave → options plan (Wayne Gorman, "How to Use the Elliott Wave Principle to Improve Your Options Trading
 * Strategies, Course 1: Vertical Spreads", EWI 2009). Pure math on closed OHLC bars:
 *  - Swings: an ATR zigzag (a reversal of k × ATR confirms the swing; the running extreme is the live, unconfirmed one).
 *  - Hard rules (p4, 13, 19): wave 2 < 100 % of wave 1; wave 4 never in wave 1's territory; zigzag B never beyond the
 *    start of A; plus [default, not in the book] wave 3 is not the shortest.
 *  - The wave state now and the book's trade for it (p38 matrix):
 *      wave 3 starting after a deep wave 2   → with-trend call / put ratio BACKSPREAD (p29–34)      [W3 ratios: default]
 *      wave 5 under way after a shallow 4    → with-trend bear call / bull put LADDER, net credit (p21–27)
 *      wave 5 under way after a deep 4       → with-trend call / put ratio BACKSPREAD (p29–34)
 *      correction starting after a 5-wave impulse → countertrend bull call / bear put SPREAD, early entry (p2–9)
 *      wave C of the correction (A and B done)    → countertrend call / put LADDER, middle entry (p11–16)
 *  - Targets: wave 5 = .382 / .618 / 1.0 / 1.618 × net(1→3) from the end of 4 and the Golden / half divider (p8, 25,
 *    32); C = A and 1.618 × A from B (p15) with the .382–.618 retracement of the impulse; clusters within ½ ATR (p15).
 *  - The "unwind" level on the underlying instead of an option stop (p11, 16): wave 1's end for wave 5 (overlap,
 *    p33), the start of wave 1 for wave 3, the end of B for C, the next wave-5 projection for an early correction (p8).
 *  - Time: wave 5 = .382 / .5 / .618 × the bars of 1→3 (p26, 39); the expiry a little longer than the projection,
 *    never shorter (p4, 7). Channel 2–4 with a parallel through 3; with-trend exits on a close outside it (p36).
 * No option chain is used: strikes are price levels (ATM = the last close rounded to the strike step, OTM = the
 * target). Heuristic counts, not predictions; nothing is traded.
 */

export interface EwBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface EwParams {
  /** ATR length and the swing size in ATRs (2 = the primary degree, 1 = one degree lower). */
  atrLen: number;
  swingK: number;
  /** Strike increment for the strike levels (0 = automatic from the price). */
  strikeStep: number;
  /** Clusters: target levels within this many ATRs count as one (p15). */
  clusterAtr: number;
}
export const EW_DEFAULTS: EwParams = { atrLen: 14, swingK: 2, strikeStep: 0, clusterAtr: 0.5 };

export interface EwPivot {
  i: number;
  p: number;
  kind: 'H' | 'L';
  confirmed: boolean;
  /** Bar that confirmed it (the reversal reached k × ATR). */
  at?: number;
}

export type EwStage = 'w3' | 'w5' | 'corrA' | 'corrC';

export interface EwLevel {
  p: number;
  label: string;
}

export interface EwStrategy {
  name: string;
  /** "Buy 1 ATM call (4850)", "Sell 1 call at the target (4920)" … */
  legs: string[];
  risk: string;
  /** Expiry: at least this many bars (the time projection + a margin). */
  tenorBars: number;
  why: string;
}

export interface EwSetup {
  stage: EwStage;
  /** Direction of the TRADE: 1 = bullish, −1 = bearish. */
  dir: 1 | -1;
  title: string;
  /** Wave labels at pivots (bar index, price, "0" … "5", "A", "B"). */
  labels: Array<{ i: number; p: number; label: string }>;
  /** Ratio facts ("W4 = .38 of W3 — shallow"). */
  facts: string[];
  entry: number;
  unwind: number;
  targets: EwLevel[];
  /** The nearest target cluster (two or more levels within clusterAtr × ATR), if any. */
  cluster?: number;
  /** Projected end bars (bar index) with their ratio labels. */
  time: Array<{ i: number; label: string }>;
  /** Wave-5 channel: the 2–4 line (a → b) and its parallel through 3 (c). */
  channel?: { a: [number, number]; b: [number, number]; c: [number, number] };
  strategy: EwStrategy;
  exit: string;
}

export interface EwResult {
  pivots: EwPivot[];
  atr: number[];
  setup?: EwSetup;
}

/** Wilder ATR per bar (NaN before the first full value). */
export function ewAtr(bars: readonly EwBar[], n: number): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  let sum = 0;
  let a = NaN;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
    if (i <= n) {
      sum += tr;
      if (i === n) a = sum / n;
    } else a = (a * (n - 1) + tr) / n;
    if (i >= n) out[i] = a;
  }
  return out;
}

/**
 * ATR zigzag: a swing high is confirmed when price falls k × ATR below it (and vice versa). Pivots alternate; the
 * last one is the running extreme (confirmed = false).
 */
export function ewSwings(bars: readonly EwBar[], atrLen: number, k: number): EwPivot[] {
  const atr = ewAtr(bars, atrLen);
  const out: EwPivot[] = [];
  let dir: 0 | 1 | -1 = 0;
  let hi = 0, lo = 0;
  for (let i = 1; i < bars.length; i++) {
    const a = atr[i];
    if (dir === 0 || !(a > 0)) {
      if (bars[i].h > bars[hi].h) hi = i;
      if (bars[i].l < bars[lo].l) lo = i;
      if (a > 0 && bars[hi].h - bars[lo].l >= k * a) {
        if (lo < hi) {
          out.push({ i: lo, p: bars[lo].l, kind: 'L', confirmed: true });
          dir = 1;
        } else {
          out.push({ i: hi, p: bars[hi].h, kind: 'H', confirmed: true });
          dir = -1;
        }
      }
      continue;
    }
    if (dir === 1) {
      if (bars[i].h >= bars[hi].h) hi = i;
      else if (bars[hi].h - bars[i].l >= k * a) {
        out.push({ i: hi, p: bars[hi].h, kind: 'H', confirmed: true, at: i });
        dir = -1;
        lo = i;
      }
    } else {
      if (bars[i].l <= bars[lo].l) lo = i;
      else if (bars[i].h - bars[lo].l >= k * a) {
        out.push({ i: lo, p: bars[lo].l, kind: 'L', confirmed: true, at: i });
        dir = 1;
        hi = i;
      }
    }
  }
  if (dir === 1) out.push({ i: hi, p: bars[hi].h, kind: 'H', confirmed: false });
  else if (dir === -1) out.push({ i: lo, p: bars[lo].l, kind: 'L', confirmed: false });
  return out;
}

/** A "nice" strike step for a price (≈ 0.5 % rounded to 1 / 2.5 / 5 × 10^n). */
export function ewStrikeStep(price: number): number {
  if (!(price > 0)) return 1;
  const raw = price * 0.005;
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / e;
  return Number(((m < 1.75 ? 1 : m < 3.75 ? 2.5 : m < 7.5 ? 5 : 10) * e).toPrecision(6));
}

const r2 = (x: number) => x.toFixed(2);
export const ewFmt = (x: number) => (Math.abs(x) >= 1000 ? x.toFixed(2) : Math.abs(x) >= 10 ? x.toFixed(3) : Number(x.toPrecision(6)).toString());
const fmt = ewFmt;

/** The nearest cluster ahead of `from` in the trade direction: the mean of ≥ 2 levels within `tol`. */
function clusterOf(levels: number[], tol: number, from: number, dir: 1 | -1): number | undefined {
  const ahead = levels.filter((p) => (p - from) * dir > 0).sort((a, b) => (a - b) * dir);
  for (const x of ahead) {
    const grp = ahead.filter((p) => Math.abs(p - x) <= tol);
    if (grp.length >= 2) return grp.reduce((s, p) => s + p, 0) / grp.length;
  }
  return undefined;
}

/** Hard impulse rules on 0..4 or 0..5 values mirrored so "up" reads the same for both directions. */
export function ewImpulseOk(v: number[]): boolean {
  if (!(v[1] > v[0] && v[2] > v[0] && v[2] < v[1] && v[3] > v[1] && v[4] < v[3] && v[4] > v[1])) return false;
  if (v.length >= 6) {
    const w1 = v[1] - v[0], w3 = v[3] - v[2], w5 = v[5] - v[4];
    if (!(w5 > 0) || (w3 < w1 && w3 < w5)) return false;
  }
  return true;
}

const nearestAhead = (lv: EwLevel[], from: number, dir: 1 | -1) => [...lv].filter((x) => (x.p - from) * dir > 0).sort((x, y) => (x.p - y.p) * dir)[0]?.p;

/**
 * The current wave state and the book's options plan for it, from the confirmed swings plus the live leg.
 * Checks, most specific first: wave C, the start of a correction, wave 5, wave 3.
 */
export function ewAnalyze(bars: readonly EwBar[], params: Partial<EwParams> = {}): EwResult {
  const P = { ...EW_DEFAULTS, ...params };
  const atr = ewAtr(bars, P.atrLen);
  const pivots = ewSwings(bars, P.atrLen, P.swingK);
  const res: EwResult = { pivots, atr };
  const li = bars.length - 1;
  if (li < P.atrLen + 5 || pivots.length < 3) return res;
  const live = pivots[pivots.length - 1];
  if (live.confirmed) return res;
  const conf = pivots.filter((p) => p.confirmed);
  const c = bars[li].c;
  const a = atr[li] > 0 ? atr[li] : Math.abs(bars[li].h - bars[li].l) || c * 0.001;
  const step = P.strikeStep > 0 ? P.strikeStep : ewStrikeStep(c);
  const strike = (p: number) => Math.round(p / step) * step;
  const legDir: 1 | -1 = live.kind === 'H' ? 1 : -1; // the live leg is heading to a high = up
  const tail = (n: number) => (conf.length >= n ? conf.slice(-n) : undefined);
  const mirror = (ps: EwPivot[], s: number) => ps.map((p) => p.p * s);
  const callPut = (dir: 1 | -1) => (dir === 1 ? 'call' : 'put');

  // ── 1. Wave C: impulse 0-5, then A and B confirmed, the live leg running in A's direction ──
  const c8 = tail(8);
  if (c8) {
    const s = c8[0].kind === 'L' ? 1 : -1;
    const v = mirror(c8, s);
    const tradeDir = -s as 1 | -1;
    const A = v[5] - v[6], B = v[7] - v[6];
    if (ewImpulseOk(v.slice(0, 6)) && A > 0 && B > 0 && B / A <= 0.786 && v[7] < v[5] && legDir === tradeDir) {
      const pB = c8[7].p;
      const lenA = Math.abs(c8[6].p - c8[5].p);
      const span = c8[5].p - c8[0].p;
      const lv: EwLevel[] = [
        { p: pB + tradeDir * lenA, label: 'C = A' },
        { p: pB + tradeDir * 1.618 * lenA, label: 'C = 1.618 A' },
        { p: c8[5].p - 0.382 * span, label: '.382 of 0→5' },
        { p: c8[5].p - 0.5 * span, label: '.5 of 0→5' },
        { p: c8[5].p - 0.618 * span, label: '.618 of 0→5' },
      ].filter((x) => (x.p - c) * tradeDir > 0);
      const cl = clusterOf(lv.map((x) => x.p), P.clusterAtr * a, c, tradeDir);
      const tgt = cl ?? nearestAhead(lv, c, tradeDir);
      if (tgt !== undefined) {
        const beyond = c8[5].p - 0.786 * span; // the 2nd breakeven goes beyond the .786 boundary (p11–16)
        const k = callPut(tradeDir);
        const barsA = Math.max(1, c8[6].i - c8[5].i);
        res.setup = {
          stage: 'corrC',
          dir: tradeDir,
          title: `Wave C ${tradeDir === 1 ? 'up' : 'down'} — countertrend ${k} ladder (middle entry)`,
          labels: [...c8.slice(0, 6).map((p, j) => ({ i: p.i, p: p.p, label: String(j) })), { i: c8[6].i, p: c8[6].p, label: 'A' }, { i: c8[7].i, p: c8[7].p, label: 'B' }],
          facts: [`B retraced ${r2(B / A)} of A (zigzag: B never beyond the start of A)`, `A = ${fmt(lenA)} in ${barsA} bars`],
          entry: c,
          unwind: pB,
          targets: lv,
          cluster: cl,
          time: [
            { i: c8[7].i + barsA, label: 'C time = A time' },
            { i: c8[7].i + Math.round(barsA * 1.618), label: '1.618 × A time' },
          ],
          strategy: {
            name: tradeDir === 1 ? 'Bull call ladder' : 'Bear put ladder',
            legs: [`Buy 1 ATM ${k} (${fmt(strike(c))})`, `Sell 1 ${k} at the target (${fmt(strike(tgt))})`, `Sell 1 further-OTM ${k} beyond the .786 retracement (${fmt(strike(beyond))})`],
            risk: 'Net debit; risk is UNCAPPED past the 2nd breakeven — keep it short (≈ 1 month) and respect the unwind',
            tenorBars: Math.round(barsA * 1.3) + 2,
            why: 'A and B are done: the C leg is the middle entry (p13–16). Ladder = a debit spread to the target plus a further short strike beyond the hard-rule boundary.',
          },
          exit: `Exit at the target ${fmt(tgt)} even with time left; unwind if price passes the end of B (${fmt(pB)}).`,
        };
        return res;
      }
    }
  }

  // ── 2. A correction starting: a valid 0-5 impulse confirmed, the live leg going against it (early entry) ──
  const c6 = tail(6);
  if (c6) {
    const s = c6[0].kind === 'L' ? 1 : -1;
    const v = mirror(c6, s);
    const tradeDir = -s as 1 | -1;
    if (ewImpulseOk(v) && legDir === tradeDir) {
      const p = c6.map((x) => x.p);
      const net13 = Math.abs(p[3] - p[0]);
      const w1 = Math.abs(p[1] - p[0]), w3 = Math.abs(p[3] - p[2]), w5 = Math.abs(p[5] - p[4]);
      const truncated = v[5] <= v[3];
      const extended = w5 >= 1.618 * net13 * 0.95 || (w5 > w1 && w5 > w3);
      const span = p[5] - p[0];
      const lv: EwLevel[] = [
        { p: p[4], label: 'end of wave 4' },
        { p: p[5] - 0.382 * span, label: '.382 of 0→5' },
        { p: p[5] - 0.5 * span, label: '.5 of 0→5' },
      ].filter((x) => (x.p - c) * tradeDir > 0);
      const cl = clusterOf(lv.map((x) => x.p), P.clusterAtr * a, c, tradeDir);
      const tgt = cl ?? nearestAhead(lv, c, tradeDir);
      if (tgt !== undefined) {
        // Unwind: the next wave-5 projection beyond the end of 5 (p8–9) — price there means wave 5 is not over.
        const projs = [0.618, 1, 1.618].map((r) => p[4] + s * r * net13).filter((x) => (x - p[5]) * s > 0);
        const unwind = projs.length ? projs[0] : p[5] + s * a;
        const k = callPut(tradeDir);
        const bars13 = Math.max(1, c6[3].i - c6[0].i);
        const proj = Math.max(3, Math.round(bars13 * 0.382));
        res.setup = {
          stage: 'corrA',
          dir: tradeDir,
          title: `5 waves done — countertrend ${tradeDir === 1 ? 'bull call' : 'bear put'} spread (early entry)`,
          labels: c6.map((x, j) => ({ i: x.i, p: x.p, label: String(j) })),
          facts: [
            `W2 = ${r2(Math.abs(p[2] - p[1]) / w1)} of W1 · W4 = ${r2(Math.abs(p[4] - p[3]) / w3)} of W3`,
            truncated ? 'Truncated fifth — an ending pattern: a sharp reversal is likely (p4–5)' : extended ? 'Extended fifth — dramatic reversals follow (p28, 37)' : 'No ending pattern (truncation / extension / diagonal) — lower conviction',
          ],
          entry: c,
          unwind,
          targets: lv,
          cluster: cl,
          time: [
            { i: c6[5].i + proj, label: '.382 × bars of 1→3' },
            { i: c6[5].i + Math.round(bars13 * 0.618), label: '.618 × bars of 1→3' },
          ],
          strategy: {
            name: tradeDir === 1 ? 'Bull call spread' : 'Bear put spread',
            legs: [`Buy 1 ATM ${k} (${fmt(strike(c))})`, `Sell 1 OTM ${k} at the target (${fmt(strike(tgt))})`],
            risk: 'Net debit = the most you can lose',
            tenorBars: Math.round(bars13 * 0.618 * 1.3) + 2,
            why: 'A finished 5-wave move: its correction is traded early with a capped-risk debit spread (p2–9).',
          },
          exit: `Exit at the target ${fmt(tgt)} even with time left (p9); unwind if price passes ${fmt(unwind)}.`,
        };
        return res;
      }
    }
  }

  // ── 3. Wave 5 under way: 0-4 valid, the live leg in the impulse direction ──
  const c5 = tail(5);
  if (c5) {
    const s = c5[0].kind === 'L' ? 1 : -1;
    const v = mirror(c5, s);
    const tradeDir = s as 1 | -1;
    if (ewImpulseOk(v) && legDir === tradeDir) {
      const p = c5.map((x) => x.p);
      const net13 = Math.abs(p[3] - p[0]);
      const w1 = Math.abs(p[1] - p[0]), w3 = Math.abs(p[3] - p[2]);
      const r4 = Math.abs(p[4] - p[3]) / w3;
      const deep = r4 >= 0.5;
      let lv: EwLevel[] = [
        { p: p[4] + s * 0.382 * net13, label: 'W5 = .382 × 1→3' },
        { p: p[4] + s * 0.618 * net13, label: 'W5 = .618 × 1→3' },
        { p: p[4] + s * 1.0 * net13, label: 'W5 = 1.0 × 1→3' },
        { p: p[4] + s * 1.618 * net13, label: 'W5 = 1.618 × 1→3 (extension)' },
        { p: p[0] + (p[4] - p[0]) / 0.618, label: 'Golden divider (end of 4)' },
        { p: p[0] + 2 * (p[4] - p[0]), label: 'Half divider (end of 4)' },
      ];
      // Wave 3 shorter than wave 1 → wave 5 must stay shorter than wave 3 (wave 3 never the shortest).
      if (w3 < w1) lv = lv.filter((x) => Math.abs(x.p - p[4]) < w3);
      lv = lv.filter((x) => (x.p - c) * tradeDir > 0);
      const cl = clusterOf(lv.map((x) => x.p), P.clusterAtr * a, c, tradeDir);
      const minT = nearestAhead(lv, c, tradeDir);
      if (minT !== undefined) {
        const k = callPut(tradeDir);
        const bars13 = Math.max(1, c5[3].i - c5[0].i);
        const t382 = Math.max(2, Math.round(bars13 * 0.382)), t618 = Math.max(3, Math.round(bars13 * 0.618));
        // Channel: the 2–4 line and a parallel through 3 (p7, 36).
        const slope = (p[4] - p[2]) / Math.max(1, c5[4].i - c5[2].i);
        const ext = Math.max(li, c5[4].i + t618) + 3;
        const channel = { a: [c5[2].i, p[2]] as [number, number], b: [ext, p[2] + slope * (ext - c5[2].i)] as [number, number], c: [c5[3].i, p[3]] as [number, number] };
        const strat: EwStrategy = deep
          ? {
              name: tradeDir === 1 ? 'Call ratio backspread' : 'Put ratio backspread',
              legs: [`Sell 1 ITM ${k} (${fmt(strike(c - tradeDir * step * 2))})`, `Buy 2 OTM ${k}s (${fmt(strike(c + tradeDir * step * 2))}) — strikes picked so the breakeven sits close to the minimum target ${fmt(minT)}`],
              risk: 'Net debit; the worst loss is at the long strike if price stalls there — unwind ≥ 1 month before expiry',
              tenorBars: Math.round(t618 * 1.5) + 2,
              why: `Deep wave 4 (${r2(r4)} of W3): a clear, finished correction and wave 5 may extend → backspread (p29–34).`,
            }
          : {
              name: tradeDir === 1 ? 'Bear call ladder (bullish, credit)' : 'Bull put ladder (bearish, credit)',
              legs: [`Sell 1 ATM ${k} (${fmt(strike(c))})`, `Buy 1 OTM ${k} (${fmt(strike(c + tradeDir * step * 2))})`, `Buy 1 further-OTM ${k} at / near the minimum target (${fmt(strike(minT))})`],
              risk: 'Must be put on for a net CREDIT; the most you can lose = strike gap − credit',
              tenorBars: Math.round(t382 * 1.3) + 2,
              why: `Shallow wave 4 (${r2(r4)} of W3): it may not be over → the credit ladder pays even if price stalls (p21–27).`,
            };
        res.setup = {
          stage: 'w5',
          dir: tradeDir,
          title: `Wave 5 ${tradeDir === 1 ? 'up' : 'down'} — with-trend ${strat.name}`,
          labels: c5.map((x, j) => ({ i: x.i, p: x.p, label: String(j) })),
          facts: [`W2 = ${r2(Math.abs(p[2] - p[1]) / w1)} of W1`, `W4 = ${r2(r4)} of W3 — ${deep ? 'deep' : r4 <= 0.382 ? 'shallow' : 'normal'}`, w3 < w1 ? 'W3 < W1 → wave 5 is capped below W3 (W3 never the shortest)' : `W3 = ${r2(w3 / w1)} × W1`],
          entry: c,
          unwind: p[1],
          targets: lv,
          cluster: cl,
          time: [
            { i: c5[4].i + t382, label: '.382 × bars of 1→3' },
            { i: c5[4].i + Math.round(bars13 * 0.5), label: '.5 × bars of 1→3' },
            { i: c5[4].i + t618, label: '.618 × bars of 1→3' },
          ],
          channel,
          strategy: strat,
          exit: `Take it at ${fmt(cl ?? minT)}; if an extension is possible, hold and exit on a close outside the 2–4 channel (p27–37). Unwind if price enters wave 1's territory (${fmt(p[1])}).`,
        };
        return res;
      }
    }
  }

  // ── 4. Wave 3 starting: 0-1-2 with a deep wave 2 (.5–.99), the live leg in wave 1's direction ──
  const c3 = tail(3);
  if (c3) {
    const s = c3[0].kind === 'L' ? 1 : -1;
    const p = c3.map((x) => x.p);
    const w1 = Math.abs(p[1] - p[0]);
    const r2v = Math.abs(p[2] - p[1]) / w1;
    const tradeDir = s as 1 | -1;
    if (r2v >= 0.5 && r2v < 1 && legDir === tradeDir) {
      const lv: EwLevel[] = [
        { p: p[1], label: 'end of wave 1' },
        { p: p[2] + s * w1, label: 'W3 = W1 [default]' },
        { p: p[2] + s * 1.618 * w1, label: 'W3 = 1.618 × W1 [default]' },
        { p: p[2] + s * 2.618 * w1, label: 'W3 = 2.618 × W1 [default]' },
      ].filter((x) => (x.p - c) * tradeDir > 0);
      const minT = nearestAhead(lv, c, tradeDir);
      if (minT !== undefined) {
        const k = callPut(tradeDir);
        const bars1 = Math.max(1, c3[1].i - c3[0].i);
        res.setup = {
          stage: 'w3',
          dir: tradeDir,
          title: `Wave 3 ${tradeDir === 1 ? 'up' : 'down'} after a deep wave 2 — with-trend ${k} ratio backspread`,
          labels: c3.map((x, j) => ({ i: x.i, p: x.p, label: String(j) })),
          facts: [`W2 = ${r2(r2v)} of W1 — deep`, 'Wave-3 ratios are standard Elliott defaults, not from the book'],
          entry: c,
          unwind: p[0],
          targets: lv,
          cluster: clusterOf(lv.map((x) => x.p), P.clusterAtr * a, c, tradeDir),
          time: [{ i: c3[2].i + Math.round(bars1 * 1.618), label: '1.618 × bars of W1' }],
          strategy: {
            name: tradeDir === 1 ? 'Call ratio backspread' : 'Put ratio backspread',
            legs: [`Sell 1 ITM ${k} (${fmt(strike(c - tradeDir * step * 2))})`, `Buy 2 OTM ${k}s (${fmt(strike(c + tradeDir * step * 2))}) — breakeven near the first target ${fmt(minT)}`],
            risk: 'Net debit; unwind ≥ 1 month before expiry',
            tenorBars: Math.round(bars1 * 1.618 * 1.5) + 2,
            why: 'A deep wave 2 is a clear correction: the actionary wave 3 is traded with the backspread (p29–31).',
          },
          exit: `Exit at the targets; unwind if price passes the start of wave 1 (${fmt(p[0])}) — wave 2 never retraces 100 %.`,
        };
      }
    }
  }
  return res;
}

/** "≥ 12 bars (≈ 3 days)" for a bar count on a timeframe. */
export function ewTenorText(barsN: number, tfMs: number): string {
  const days = (barsN * tfMs) / 86_400_000;
  const d = days >= 1 ? `${Math.ceil(days)} day${Math.ceil(days) === 1 ? '' : 's'}` : `${Math.max(1, Math.round(days * 24))} h`;
  return `≥ ${barsN} bars (≈ ${d}) — a little more time than the projection, never less`;
}
