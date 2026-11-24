/**
 * "7 Trading Patterns That Can Make You Rich!" (Charles A. Floyd II, FAPWINNER, 2011) — the seven patterns with the
 * book's entries and stops, on closed OHLC bars:
 *   P1 Pin bar (p7–10)          nose beyond both neighbours; sell stop under the pin low / buy stop over the pin high,
 *                               stop beyond the nose. [quality: nose wick ≥ ⅔ range, body ≤ ⅓, nose ≥ 0.25 ATR out]
 *   P2 Inside bar (p11–12)      a bullish inside bar after a down move = long, bearish after an up move = short.
 *                               [entry beyond the mother bar, stop beyond the pair]
 *   P3 Two-bar reversal (p13–15) two trending bars (HH / HL / HC) then a break of bar 2's low = short (mirror long);
 *                               entry bar 2's low − 1 tick, stop beyond bar 2 [book: bar 3's extreme]
 *   P4 Failure swing (p16–17)   high 1, low 2, lower high 3 → short on the break of 2, stop over 3 (mirror bottom)
 *   P5 Reversed pivot (p18–19)  the middle candle's high over both neighbours → short at the 3rd candle's close, stop
 *                               at the pivot high (mirror). Noisy: off by default.
 *   P6 Naked reversal (p20–22)  a trendline (≥ 2 touches, no body through it) broken on a close; buy stop at the last
 *                               high above the breaking candle's high (mirror) [stop: the breaking candle's extreme]
 *   P7 Closing price reversal (p23–25) in an up move a bearish candle with a higher high and a lower close → short at
 *                               the next open (mirror); a candle > 3 ATR is flagged as news (p31) [stop: its extreme]
 * The book gives no targets or sizing: [default] 1 R (half off, stop to breakeven) and 2 R, a 20-bar time exit, setups
 * with a stop under 0.2 ATR or over 3 ATR skipped. Confluence (p28–32) = patterns on the same bar ±1.
 * Tick = 0.1 ATR [default; the book says 1 pip]. Nothing is traded.
 */

export interface SpBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type SpPattern = 'pin' | 'inside' | 'twobar' | 'failure' | 'pivot' | 'naked' | 'cpr';
export const SP_PATTERNS: SpPattern[] = ['pin', 'inside', 'twobar', 'failure', 'pivot', 'naked', 'cpr'];
export const SP_NAMES: Record<SpPattern, string> = {
  pin: 'Pin bar',
  inside: 'Inside bar',
  twobar: '2-bar reversal',
  failure: 'Failure swing',
  pivot: 'Reversed pivot',
  naked: 'Naked reversal',
  cpr: 'Closing price reversal',
};
export const SP_SHORT: Record<SpPattern, string> = { pin: 'PIN', inside: 'IB', twobar: '2BR', failure: 'FS', pivot: 'PVT', naked: 'NR', cpr: 'CPR' };

export interface SpParams {
  enabled: Record<SpPattern, boolean>;
  /** Tick buffer in ATRs (the book: 1 pip). */
  tickAtr: number;
  /** Stop entries cancelled after this many bars. */
  entryBars: number;
  /** Time exit in bars. */
  maxHold: number;
  /** Only with the EMA-50 trend (the book: "prefer the overall trend"). */
  trendFilter: boolean;
  /** Skip setups whose stop is outside [minStopAtr, maxStopAtr] ATRs. */
  minStopAtr: number;
  maxStopAtr: number;
}
export const SP_DEFAULTS: SpParams = {
  enabled: { pin: true, inside: true, twobar: true, failure: true, pivot: false, naked: true, cpr: true },
  tickAtr: 0.1,
  entryBars: 3,
  maxHold: 20,
  trendFilter: false,
  minStopAtr: 0.2,
  maxStopAtr: 3,
};

export interface SpSignal {
  pat: SpPattern;
  /** The bar the setup completed on (closed). */
  i: number;
  dir: 1 | -1;
  /** 'stop' = a stop order at `entry`, 'market' = the next bar's open. */
  order: 'stop' | 'market';
  entry: number;
  stop: number;
  t1: number;
  t2: number;
  /** Patterns firing within ±1 bar in the same direction (this one included). */
  confluence: number;
  notes: string[];
  fillI?: number;
  cancelled?: boolean;
  outcome?: { exitI: number; how: 't2' | 'stop' | 'be' | 'time'; r: number };
  /** Pattern anchors (bar index, price, label). */
  marks: Array<{ i: number; p: number; label?: string }>;
  /** Naked reversal: the trendline. */
  line?: { i0: number; p0: number; i1: number; p1: number };
}

export interface SpResult {
  atr: number[];
  ema: number[];
  signals: SpSignal[];
}

export function spAtr(bars: readonly SpBar[], n = 14): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  let a = NaN, sum = 0;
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

function emaOf(src: number[], n: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  const k = 2 / (n + 1);
  let e = NaN;
  for (let i = 0; i < src.length; i++) {
    e = Number.isNaN(e) ? src[i] : src[i] * k + e * (1 - k);
    if (i >= n - 1) out[i] = e;
  }
  return out;
}

/** Fractal swing high / low with n bars each side (only known n bars later). */
const isHigh = (b: readonly SpBar[], j: number, n: number) => {
  if (j - n < 0 || j + n >= b.length) return false;
  for (let k = 1; k <= n; k++) if (!(b[j].h > b[j - k].h && b[j].h >= b[j + k].h)) return false;
  return true;
};
const isLow = (b: readonly SpBar[], j: number, n: number) => {
  if (j - n < 0 || j + n >= b.length) return false;
  for (let k = 1; k <= n; k++) if (!(b[j].l < b[j - k].l && b[j].l <= b[j + k].l)) return false;
  return true;
};

/** Pin bar test on bar j (dir −1 = bearish, nose up). */
export function spIsPin(b: readonly SpBar[], j: number, dir: 1 | -1, atr: number): boolean {
  if (j < 1 || j + 1 >= b.length) return false;
  const x = b[j], r = x.h - x.l;
  if (!(r > 0)) return false;
  const body = Math.abs(x.c - x.o);
  if (dir === -1) {
    const nose = x.h - Math.max(x.o, x.c);
    return x.h > b[j - 1].h && x.h > b[j + 1].h && nose >= (2 / 3) * r && body <= r / 3 && x.h - Math.max(b[j - 1].h, b[j + 1].h) >= 0.25 * atr;
  }
  const nose = Math.min(x.o, x.c) - x.l;
  return x.l < b[j - 1].l && x.l < b[j + 1].l && nose >= (2 / 3) * r && body <= r / 3 && Math.min(b[j - 1].l, b[j + 1].l) - x.l >= 0.25 * atr;
}

export function runSevenPatterns(bars: readonly SpBar[], params: Partial<SpParams> = {}): SpResult {
  const P: SpParams = { ...SP_DEFAULTS, ...params, enabled: { ...SP_DEFAULTS.enabled, ...(params.enabled ?? {}) } };
  const n = bars.length;
  const atr = spAtr(bars, 14);
  const ema = emaOf(bars.map((b) => b.c), 50);
  const sigs: SpSignal[] = [];
  const trendAt = (i: number) => (i >= 55 && Number.isFinite(ema[i]) && Number.isFinite(ema[i - 5]) ? (bars[i].c > ema[i] && ema[i] > ema[i - 5] ? 1 : bars[i].c < ema[i] && ema[i] < ema[i - 5] ? -1 : 0) : 0);
  /** The 5-bar move into bar j, in ATRs (the "prior trend" of a reversal pattern). */
  const priorMove = (j: number) => (j >= 6 && atr[j] > 0 ? (bars[j - 1].c - bars[j - 6].c) / atr[j] : 0);
  const usedLine = new Set<string>();

  const add = (s: Omit<SpSignal, 't1' | 't2' | 'confluence' | 'notes'> & { notes?: string[] }) => {
    const a = atr[s.i];
    if (!(a > 0) || (s.entry - s.stop) * s.dir <= 0) return;
    const risk = Math.abs(s.entry - s.stop);
    // The max-stop cap is for the bar patterns; swing structures (failure swing, naked reversal) carry the book's
    // structural stop beyond point 3 / the breaking candle.
    const structural = s.pat === 'failure' || s.pat === 'naked';
    if (risk < P.minStopAtr * a || (!structural && risk > P.maxStopAtr * a)) return;
    const tr = trendAt(s.i);
    if (P.trendFilter && tr !== s.dir) return;
    const notes = [...(s.notes ?? [])];
    if (tr === s.dir) notes.push('with the EMA-50 trend');
    else if (tr === -s.dir) notes.push('against the EMA-50 trend');
    sigs.push({ ...s, t1: s.entry + s.dir * risk, t2: s.entry + s.dir * 2 * risk, confluence: 1, notes });
  };

  for (let i = 2; i < n; i++) {
    const a = atr[i];
    if (!(a > 0)) continue;
    const tick = P.tickAtr * a;
    const b = bars[i], p1 = bars[i - 1], p2 = bars[i - 2];

    // P1 Pin bar: the pin is bar i − 1, bar i confirms it.
    if (P.enabled.pin)
      for (const dir of [1, -1] as const)
        if (spIsPin(bars, i - 1, dir, a))
          add({ pat: 'pin', i, dir, order: 'stop', entry: dir === 1 ? p1.h + tick : p1.l - tick, stop: dir === 1 ? p1.l - tick : p1.h + tick, marks: [{ i: i - 1, p: dir === 1 ? p1.l : p1.h, label: 'nose' }] });

    // P5 Reversed pivot: middle bar i − 1, the 3rd candle (i) closes the other way → market at the next open.
    if (P.enabled.pivot) {
      if (p1.h > p2.h && p1.h > b.h && b.c < b.o) add({ pat: 'pivot', i, dir: -1, order: 'market', entry: b.c, stop: p1.h + tick, marks: [{ i: i - 1, p: p1.h }] });
      if (p1.l < p2.l && p1.l < b.l && b.c > b.o) add({ pat: 'pivot', i, dir: 1, order: 'market', entry: b.c, stop: p1.l - tick, marks: [{ i: i - 1, p: p1.l }] });
    }

    // P2 Inside bar: bar i inside the mother bar i − 1; its colour against the prior move.
    if (P.enabled.inside && b.h < p1.h && b.l > p1.l) {
      const pm = priorMove(i - 1);
      if (b.c > b.o && pm <= -1) add({ pat: 'inside', i, dir: 1, order: 'stop', entry: p1.h + tick, stop: Math.min(b.l, p1.l) - tick, marks: [{ i: i - 1, p: p1.h, label: 'mother' }] });
      if (b.c < b.o && pm >= 1) add({ pat: 'inside', i, dir: -1, order: 'stop', entry: p1.l - tick, stop: Math.max(b.h, p1.h) + tick, marks: [{ i: i - 1, p: p1.l, label: 'mother' }] });
    }

    // P3 Two-bar reversal: bars i − 1 (bar 1) and i (bar 2) trend with HH / HL / HC; the break of bar 2 reverses.
    if (P.enabled.twobar) {
      const up = p1.h > p2.h && p1.l > p2.l && p1.c > p2.c && p1.c > p1.o && b.h > p1.h && b.l > p1.l && b.c > p1.c && b.c > b.o;
      const dn = p1.h < p2.h && p1.l < p2.l && p1.c < p2.c && p1.c < p1.o && b.h < p1.h && b.l < p1.l && b.c < p1.c && b.c < b.o;
      if (up) add({ pat: 'twobar', i, dir: -1, order: 'stop', entry: b.l - tick, stop: b.h + tick, marks: [{ i: i - 1, p: p1.h, label: '1' }, { i, p: b.h, label: '2' }] });
      if (dn) add({ pat: 'twobar', i, dir: 1, order: 'stop', entry: b.h + tick, stop: b.l - tick, marks: [{ i: i - 1, p: p1.l, label: '1' }, { i, p: b.l, label: '2' }] });
    }

    // P7 Closing price reversal: a higher high and a lower close after an up move (mirror) → market at the next open.
    if (P.enabled.cpr) {
      const pm = priorMove(i);
      const news = b.h - b.l > 3 * a ? ['news-size candle (> 3 ATR) — careful (p31)'] : [];
      if (b.c < b.o && b.h > p1.h && b.c < p1.c && pm >= 1) add({ pat: 'cpr', i, dir: -1, order: 'market', entry: b.c, stop: b.h + tick, notes: news, marks: [{ i, p: b.h }] });
      if (b.c > b.o && b.l < p1.l && b.c > p1.c && pm <= -1) add({ pat: 'cpr', i, dir: 1, order: 'market', entry: b.c, stop: b.l - tick, notes: news, marks: [{ i, p: b.l }] });
    }

    // P4 Failure swing: fractals (3 each side); the 3rd point is known at bar i = its bar + 3.
    if (P.enabled.failure && i >= 10) {
      const j3 = i - 3;
      for (const dir of [1, -1] as const) {
        if (!(dir === -1 ? isHigh(bars, j3, 3) : isLow(bars, j3, 3))) continue;
        let j2 = -1, j1 = -1;
        for (let j = j3 - 1; j >= Math.max(3, j3 - 60); j--) {
          if (j2 < 0 && (dir === -1 ? isLow(bars, j, 3) : isHigh(bars, j, 3))) j2 = j;
          else if (j2 >= 0 && (dir === -1 ? isHigh(bars, j, 3) : isLow(bars, j, 3))) {
            j1 = j;
            break;
          }
        }
        if (j1 < 0 || j2 < 0) continue;
        const P1 = dir === -1 ? bars[j1].h : bars[j1].l, P2 = dir === -1 ? bars[j2].l : bars[j2].h, P3 = dir === -1 ? bars[j3].h : bars[j3].l;
        if (!(dir === -1 ? P3 < P1 : P3 > P1) || Math.abs(P1 - P2) < a) continue;
        let broken = false;
        for (let j = j3 + 1; j <= i; j++) if (dir === -1 ? bars[j].l < P2 : bars[j].h > P2) broken = true;
        if (broken) continue;
        add({ pat: 'failure', i, dir, order: 'stop', entry: P2 + dir * tick, stop: P3 - dir * tick, marks: [{ i: j1, p: P1, label: '1' }, { i: j2, p: P2, label: '2' }, { i: j3, p: P3, label: '3' }] });
      }
    }

    // P6 Naked reversal: a down-line from the highest fractal high through a later lower fractal high with no body
    // above it, broken on a close at bar i → buy stop at the last high above the breaking candle's high (mirror).
    if (P.enabled.naked && i >= 20) {
      for (const dir of [1, -1] as const) {
        const from = Math.max(2, i - 100);
        let A = -1;
        for (let j = from; j <= i - 6; j++) {
          const ok = dir === 1 ? isHigh(bars, j, 2) : isLow(bars, j, 2);
          if (ok && (A < 0 || (dir === 1 ? bars[j].h > bars[A].h : bars[j].l < bars[A].l))) A = j;
        }
        if (A < 0) continue;
        const pA = dir === 1 ? bars[A].h : bars[A].l;
        let best: { B: number; slope: number; touches: number } | undefined;
        for (let B = A + 3; B <= i - 3; B++) {
          if (!(dir === 1 ? isHigh(bars, B, 2) : isLow(bars, B, 2))) continue;
          const pB = dir === 1 ? bars[B].h : bars[B].l;
          if (!(dir === 1 ? pB < pA : pB > pA)) continue;
          const slope = (pB - pA) / (B - A);
          let ok = true, touches = 1;
          for (let j = A + 1; j <= i - 1 && ok; j++) {
            const ln = pA + slope * (j - A);
            const bodyEdge = dir === 1 ? Math.max(bars[j].o, bars[j].c) : Math.min(bars[j].o, bars[j].c);
            if (dir === 1 ? bodyEdge > ln + 0.05 * a : bodyEdge < ln - 0.05 * a) ok = false;
            if ((dir === 1 ? isHigh(bars, j, 2) : isLow(bars, j, 2)) && Math.abs((dir === 1 ? bars[j].h : bars[j].l) - ln) <= 0.1 * (atr[j] || a)) touches++;
          }
          if (!ok || touches < 2) continue;
          if (!best || (dir === 1 ? slope < best.slope : slope > best.slope)) best = { B, slope, touches };
        }
        if (!best) continue;
        const lnI = pA + best.slope * (i - A);
        const lnP = pA + best.slope * (i - 1 - A);
        const brk = dir === 1 ? b.c > lnI && p1.c <= lnP : b.c < lnI && p1.c >= lnP;
        const key = `${dir}:${A}`;
        if (!brk || usedLine.has(key)) continue;
        usedLine.add(key);
        let k = i - 1;
        while (k > A && !(dir === 1 ? bars[k].h > b.h : bars[k].l < b.l)) k--;
        const lvl = k > A ? (dir === 1 ? bars[k].h : bars[k].l) : dir === 1 ? b.h : b.l;
        add({
          pat: 'naked',
          i,
          dir,
          order: 'stop',
          entry: lvl + dir * tick,
          stop: (dir === 1 ? b.l : b.h) - dir * tick,
          notes: [`${best.touches} touches`],
          marks: [{ i: A, p: pA }, { i: best.B, p: pA + best.slope * (best.B - A) }],
          line: { i0: A, p0: pA, i1: i, p1: lnI },
        });
      }
    }
  }

  // Confluence: patterns within ±1 bar in the same direction (p28–32).
  for (const s of sigs) s.confluence = new Set(sigs.filter((x) => x.dir === s.dir && Math.abs(x.i - s.i) <= 1).map((x) => x.pat)).size;

  // Fills and outcomes: stop orders within entryBars (a stop touch first cancels), market orders at the next open;
  // half off at 1 R with the stop to breakeven, the rest at 2 R or the time exit (a bar hitting both = the stop).
  for (const s of sigs) {
    if (s.i + 1 >= n) continue;
    if (s.order === 'market') {
      s.fillI = s.i + 1;
      s.entry = bars[s.i + 1].o;
      if ((s.entry - s.stop) * s.dir <= 0) {
        s.cancelled = true;
        continue;
      }
      const r0 = Math.abs(s.entry - s.stop);
      s.t1 = s.entry + s.dir * r0;
      s.t2 = s.entry + s.dir * 2 * r0;
    } else {
      // Swing structures stay armed until point 2 / the level breaks (or the time limit); bar patterns for entryBars.
      const win = s.pat === 'failure' || s.pat === 'naked' ? P.maxHold : P.entryBars;
      for (let j = s.i + 1; j <= Math.min(n - 1, s.i + win); j++) {
        const bj = bars[j];
        if (s.dir === 1 ? bj.h >= s.entry : bj.l <= s.entry) {
          s.fillI = j;
          s.entry = s.dir === 1 ? Math.max(bj.o, s.entry) : Math.min(bj.o, s.entry);
          break;
        }
        if (s.dir === 1 ? bj.l <= s.stop : bj.h >= s.stop) {
          s.cancelled = true;
          break;
        }
      }
      if (s.fillI === undefined) {
        if (s.i + win <= n - 1) s.cancelled = true;
        continue;
      }
    }
    const risk = Math.abs(s.entry - s.stop) || 1e-9;
    // R from the actual fill: a stop order filled past its level (price already beyond it at the open) has a larger
    // risk and smaller rewards than the book's 1 R / 2 R, so they are not hard-coded.
    const r1 = ((s.t1 - s.entry) * s.dir) / risk;
    const r2 = ((s.t2 - s.entry) * s.dir) / risk;
    let half = false, st = s.stop;
    for (let j = s.fillI!; j < n; j++) {
      const bj = bars[j];
      if (s.dir === 1 ? bj.l <= st : bj.h >= st) {
        s.outcome = half ? { exitI: j, how: 'be', r: 0.5 * r1 } : { exitI: j, how: 'stop', r: ((st - s.entry) * s.dir) / risk };
        break;
      }
      if (!half && (s.dir === 1 ? bj.h >= s.t1 : bj.l <= s.t1)) {
        half = true;
        st = s.entry;
      }
      if (s.dir === 1 ? bj.h >= s.t2 : bj.l <= s.t2) {
        s.outcome = { exitI: j, how: 't2', r: half ? 0.5 * r1 + 0.5 * r2 : r2 };
        break;
      }
      if (j - s.fillI! >= P.maxHold) {
        const rest = ((bj.c - s.entry) * s.dir) / risk;
        s.outcome = { exitI: j, how: 'time', r: half ? 0.5 * r1 + 0.5 * rest : rest };
        break;
      }
    }
  }
  return { atr, ema, signals: sigs };
}
