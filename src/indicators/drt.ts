/**
 * DRT — the Dealing Range Theory model (Ali Khan, Market Maker Trading), pure and without look-ahead.
 *
 * The 5 steps as taught (long side; the short side is the mirror):
 *  1. HTF Type 2 dealing range: price comes off an older swing low, makes a high (DRH) and drops again.
 *  2. RAID on liquidity: the drop trades below that older swing low (sell-side liquidity). The lowest low of the drop
 *     is the range low (DRL); it keeps extending while price keeps falling.
 *  3. SMT vs a correlated asset (optional `smt`, with `peer` bars): the correlated market must NOT have taken its
 *     own matching swing during the raid — one sweeps, the other holds.
 *  4. CLOSE THROUGH the 25DRT (DRL + 25 % of the range): the first candle that closes above it confirms the reversal
 *     ("CID confirmed"). The range is frozen there.
 *  5. ENTRY, target the DRH:
 *       'cid' — at the confirming close;
 *       '25'  — limit at the 25DRT on the pullback (stop below the DRL ⇒ ≈ 3R);
 *       '50'  — once price has closed above the 50DRT, limit at the 50DRT on the pullback; stop below the DRL
 *               ('drl', ≈ 1R) or at the 25DRT ('25', 2R).
 *     The setup dies on a close below the DRL, when the DRH is reached before the fill, or after `expiry` bars.
 * Options: `requireEqual` = the DRH must be a relative equal high (two swing highs within `eqTol` × ATR, the
 * double top drawn in the lesson). Exits: stop, target, or a time stop after `maxHold` bars. A bar touching both stop
 * and target counts as a loss (conservative). One position at a time.
 */

export interface DrtBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface DrtParams {
  /** Fractal strength of swings (bars on each side; a swing is known k bars later). */
  k: number;
  model: 'cid' | '25' | '50';
  /** Stop for the 50DRT entry: below the DRL or at the 25DRT. */
  stop50: 'drl' | '25';
  /** Stop buffer beyond the DRL in ATRs. */
  buf: number;
  requireEqual: boolean;
  /** Relative-equal tolerance in ATRs (only with requireEqual). */
  eqTol: number;
  /** Bars after the confirmation that a limit entry stays valid; also the max bars from raid to confirmation × 2. */
  expiry: number;
  minAtr: number;
  maxAtr: number;
  /** Time stop in bars after entry. */
  maxHold: number;
  /**
   * Step 3 — SMT vs a positively correlated market (`peer` bars, matched by bar time): the raid only counts when
   * the peer did NOT also take its own matching swing (a divergence). Without peer data the range is skipped.
   */
  smt: boolean;
  /** Step 2 trigger: a raid on an old swing, a rebalance into a fair value gap, or either. */
  step2: 'raid' | 'rebalance' | 'either';
  /** Swing strength of the liquidity that can be raided ("old DR low" = a major swing); 0 = same as `k`. */
  liqK: number;
  /** HTF bias: trade only in the direction of the last structure break on bars `htf`× larger (0 = off). */
  htf: number;
}

export const DEFAULT_DRT: DrtParams = { k: 3, model: '25', stop50: 'drl', buf: 0.1, requireEqual: true, eqTol: 0.25, expiry: 24, minAtr: 2, maxAtr: 20, maxHold: 96, smt: false, step2: 'raid', liqK: 0, htf: 0 };

/** Study labels of the lesson's entries (scripts/drtStudy.ts → drtStudy.json `published`). */
export const DRT_LESSON: Record<DrtParams['model'], string> = { '25': 'Entry 1 · 25DRT', '50': 'Entry 2 · 50DRT', cid: 'Entry at the CID close' };

export type DrtDir = 1 | -1;

export interface DrtRange {
  dir: DrtDir;
  /** 'reversal' = the 5-step model (raid → close through the 25DRT); 'continuation' = Type 1 retrace in the leg's direction. */
  profile?: 'reversal' | 'continuation';
  /** Step 2 trigger of a reversal. */
  trigger?: 'raid' | 'rebalance';
  /** Raid bar index (first bar through the old swing); for continuation, the leg's origin swing. */
  sweepI: number;
  /** Bar index where the range's leg starts (the DRH of a long reversal, the origin swing of a continuation). */
  originI?: number;
  /** Confirmation bar index (close through the 25DRT / 75DRT). */
  defI: number;
  /** Range low / high (DRL / DRH). */
  lo: number;
  hi: number;
  /** The old swing that was raided (the liquidity). */
  raided: number;
  /** Step 3: true = the correlated market diverged (did not take its matching swing); undefined = not checked. */
  smt?: boolean;
  entry: number;
  stop: number;
  target: number;
  /** For the 50DRT model: price has closed beyond the 50DRT, so the pullback limit is armed. */
  armed?: boolean;
  fillI?: number;
  fill?: number;
  dead?: 'target first' | 'range broken' | 'expired' | 'in a position';
}

export interface DrtTrade {
  dir: DrtDir;
  /** Fill bar index. */
  i: number;
  entry: number;
  stop: number;
  target: number;
  exitI: number;
  exit: number;
  /** Result in R before costs. */
  r: number;
  how: 'target' | 'stop' | 'time' | 'open';
  range: DrtRange;
}

/** Wilder ATR(14); NaN until 14 bars. */
export function drtAtr(b: readonly DrtBar[], n = 14): number[] {
  const out = new Array<number>(b.length).fill(NaN);
  let a = NaN;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    if (i < n) a = Number.isFinite(a) ? a + tr : tr;
    else if (i === n) a = (a + tr) / n;
    else a = (a * (n - 1) + tr) / n;
    if (i >= n) out[i] = a;
  }
  return out;
}

interface Swing {
  i: number;
  p: number;
}

/**
 * SMT at a raid (bar i) of the swing at bar s, direction d: did the peer take ITS matching swing (the extreme of its
 * bars around s, ±k) on the bars after it up to i? Divergence = it did not. undefined = not enough aligned peer bars.
 */
function smtAt(peerAt: Array<DrtBar | undefined>, s: number, i: number, d: DrtDir, k: number): boolean | undefined {
  let lvl = d === 1 ? Infinity : -Infinity;
  let seen = 0;
  for (let x = Math.max(0, s - k); x <= Math.min(i, s + k); x++) {
    const q = peerAt[x];
    if (!q) continue;
    seen++;
    lvl = d === 1 ? Math.min(lvl, q.l) : Math.max(lvl, q.h);
  }
  if (!seen) return undefined;
  let after = 0;
  for (let x = s + k + 1; x <= i; x++) {
    const q = peerAt[x];
    if (!q) continue;
    after++;
    if (d === 1 ? q.l < lvl : q.h > lvl) return false;
  }
  return after ? true : undefined;
}

/** Is bar j a k-fractal high / low (needs bars j−k … j+k). */
function pivotAt(b: readonly DrtBar[], j: number, k: number): { h: boolean; l: boolean } {
  let h = true;
  let l = true;
  for (let d = 1; d <= k; d++) {
    if (!(b[j].h > b[j - d].h && b[j].h >= b[j + d].h)) h = false;
    if (!(b[j].l < b[j - d].l && b[j].l <= b[j + d].l)) l = false;
  }
  return { h, l };
}

/**
 * HTF bias per bar: bars are grouped `mult` at a time (by time), and the bias is the direction of the last close
 * through a 2-fractal HTF swing (+1 up, −1 down, 0 none). Only completed HTF bars count — bar i sees the bias of the
 * HTF bars that closed before its own HTF bar started.
 */
export function drtHtfBias(b: readonly DrtBar[], mult: number): Int8Array {
  const out = new Int8Array(b.length);
  if (mult <= 1 || b.length < 3) return out;
  const gaps = b.slice(1, 200).map((x, i) => x.t - b[i].t).filter((x) => x > 0).sort((x, y) => x - y);
  const step = (gaps[Math.floor(gaps.length / 2)] ?? 1) * mult;
  const H: DrtBar[] = [];
  let cur: DrtBar | null = null;
  let key = NaN;
  let bias = 0;
  let lastH = NaN;
  let lastL = NaN;
  const closeHtf = () => {
    if (!cur) return;
    H.push(cur);
    const j = H.length - 3;
    if (j >= 2) {
      const pv = pivotAt(H, j, 2);
      if (pv.h) lastH = H[j].h;
      if (pv.l) lastL = H[j].l;
    }
    if (Number.isFinite(lastH) && cur.c > lastH) {
      bias = 1;
      lastH = NaN;
    } else if (Number.isFinite(lastL) && cur.c < lastL) {
      bias = -1;
      lastL = NaN;
    }
  };
  for (let i = 0; i < b.length; i++) {
    const g = Math.floor(b[i].t / step);
    if (g !== key) {
      closeHtf();
      key = g;
      cur = { ...b[i] };
    } else if (cur) {
      cur.h = Math.max(cur.h, b[i].h);
      cur.l = Math.min(cur.l, b[i].l);
      cur.c = b[i].c;
    }
    out[i] = bias;
  }
  return out;
}

/**
 * Ranges and trades over the bars. Pure: what is known at bar i only depends on bars[0..i] (and peer bars up to the
 * same time). `peer` = a positively correlated market (EURUSD↔GBPUSD, NQ↔ES, BTC↔ETH), matched by bar time.
 */
export function runDrt(b: readonly DrtBar[], p: DrtParams = DEFAULT_DRT, peer?: readonly DrtBar[]): { ranges: DrtRange[]; trades: DrtTrade[] } {
  const n = b.length;
  const atr = drtAtr(b);
  const k = p.k;
  const peerByT = new Map<number, DrtBar>();
  if (peer) for (const q of peer) peerByT.set(q.t, q);
  const peerAt: Array<DrtBar | undefined> = peer ? b.map((x) => peerByT.get(x.t)) : [];
  const liqK = p.liqK > 0 ? p.liqK : k;
  const bias = p.htf > 1 ? drtHtfBias(b, p.htf) : null;
  const useRaid = p.step2 !== 'rebalance';
  const useFvg = p.step2 !== 'raid';
  // Unfilled fair value gaps (step 2 "rebalance"): bull gaps below price for longs, bear gaps above for shorts.
  type Gap = { i: number; top: number; bot: number };
  let bullGaps: Gap[] = [];
  let bearGaps: Gap[] = [];
  const ranges: DrtRange[] = [];
  const trades: DrtTrade[] = [];
  const highs: Swing[] = [];
  const lows: Swing[] = [];
  // Unraided swings (liquidity) per side.
  let poolLows: Swing[] = [];
  let poolHighs: Swing[] = [];
  // A raid in progress per side (waiting for the close through the 25 / 75DRT).
  type Raid = { dir: DrtDir; i: number; far: number; ext: number; raided: number; s: number; o: number; trigger: 'raid' | 'rebalance' };
  const raid: { [d: number]: Raid | null } = { 1: null, [-1]: null };
  let waiting: DrtRange[] = [];
  let pos: DrtTrade | null = null;

  const maxIn = (from: number, to: number) => {
    let m = -Infinity;
    for (let x = from; x <= to; x++) m = Math.max(m, b[x].h);
    return m;
  };
  const minIn = (from: number, to: number) => {
    let m = Infinity;
    for (let x = from; x <= to; x++) m = Math.min(m, b[x].l);
    return m;
  };
  const argMax = (from: number, to: number) => {
    let m = from;
    for (let x = from; x <= to; x++) if (b[x].h > b[m].h) m = x;
    return m;
  };
  const argMin = (from: number, to: number) => {
    let m = from;
    for (let x = from; x <= to; x++) if (b[x].l < b[m].l) m = x;
    return m;
  };
  const equalAt = (side: Swing[], price: number, from: number, to: number, tol: number) =>
    side.filter((s) => s.i >= from && s.i <= to && Math.abs(s.p - price) <= tol).length >= 2;

  const open = (r: DrtRange, i: number, fill: number) => {
    r.fillI = i;
    r.fill = fill;
    const t: DrtTrade = { dir: r.dir, i, entry: fill, stop: r.stop, target: r.target, exitI: i, exit: fill, r: 0, how: 'open', range: r };
    trades.push(t);
    pos = t;
    return t;
  };

  for (let i = 0; i < n; i++) {
    const A = atr[i];
    const bar = b[i];

    // Swings confirmed on this bar (pivot at i − k); liquidity = swings of strength liqK (pivot at i − liqK).
    const j = i - k;
    if (j >= k) {
      const pv = pivotAt(b, j, k);
      if (pv.h) highs.push({ i: j, p: b[j].h });
      if (pv.l) lows.push({ i: j, p: b[j].l });
    }
    const jl = i - liqK;
    if (jl >= liqK) {
      const pv = pivotAt(b, jl, liqK);
      if (pv.h) poolHighs.push({ i: jl, p: b[jl].h });
      if (pv.l) poolLows.push({ i: jl, p: b[jl].l });
    }

    // Open position.
    const held = pos as DrtTrade | null;
    if (held && i > held.i) {
      const t = held;
      const hitStop = t.dir === 1 ? bar.l <= t.stop : bar.h >= t.stop;
      const hitTgt = t.dir === 1 ? bar.h >= t.target : bar.l <= t.target;
      const risk = Math.abs(t.entry - t.stop);
      if (hitStop || hitTgt) {
        const px = hitStop ? (t.dir === 1 ? Math.min(t.stop, bar.o) : Math.max(t.stop, bar.o)) : t.target;
        Object.assign(t, { exitI: i, exit: px, r: ((px - t.entry) * t.dir) / risk, how: hitStop ? 'stop' : 'target' });
        pos = null;
      } else if (i - t.i >= p.maxHold) {
        Object.assign(t, { exitI: i, exit: bar.c, r: ((bar.c - t.entry) * t.dir) / risk, how: 'time' });
        pos = null;
      }
    }

    // Confirmed ranges waiting for a pullback entry.
    if (waiting.length) {
      const keep: DrtRange[] = [];
      for (const r of waiting) {
        if (i <= r.defI) {
          keep.push(r);
          continue;
        }
        const d = r.dir;
        const broken = d === 1 ? bar.c < r.lo : bar.c > r.hi;
        const tgt = d === 1 ? bar.h >= r.target : bar.l <= r.target;
        const touched = d === 1 ? bar.l <= r.entry : bar.h >= r.entry;
        if (p.model === '50' && !r.armed) {
          if (broken) {
            r.dead = 'range broken';
            continue;
          }
          if (tgt) {
            r.dead = 'target first';
            continue;
          }
          if (d === 1 ? bar.c > r.entry : bar.c < r.entry) r.armed = true;
        } else if (touched) {
          const fill = d === 1 ? Math.min(r.entry, bar.o) : Math.max(r.entry, bar.o);
          if ((fill - r.stop) * d > 0) {
            if (pos) {
              r.dead = 'in a position';
              continue;
            }
            const t = open(r, i, fill);
            // The fill bar itself may reach the stop (conservative: stop first) or close beyond the target.
            const risk = Math.abs(fill - r.stop);
            if (d === 1 ? bar.l <= r.stop : bar.h >= r.stop) {
              Object.assign(t, { exitI: i, exit: r.stop, r: -1, how: 'stop' });
              pos = null;
            } else if (d === 1 ? bar.c >= r.target : bar.c <= r.target) {
              Object.assign(t, { exitI: i, exit: r.target, r: ((r.target - fill) * d) / risk, how: 'target' });
              pos = null;
            }
            continue;
          }
          r.dead = 'range broken';
          continue;
        } else if (tgt) {
          r.dead = 'target first';
          continue;
        }
        if (i - r.defI >= p.expiry) {
          r.dead = 'expired';
          continue;
        }
        keep.push(r);
      }
      waiting = keep;
    }

    if (!Number.isFinite(A) || A <= 0) continue;

    // Raids in progress: extend the DRL / DRH, or confirm with a close through the 25DRT / 75DRT.
    for (const d of [1, -1] as DrtDir[]) {
      const rd = raid[d];
      if (!rd || i <= rd.i) continue;
      if (d === 1) rd.ext = Math.min(rd.ext, bar.l);
      else rd.ext = Math.max(rd.ext, bar.h);
      const lo = d === 1 ? rd.ext : rd.far;
      const hi = d === 1 ? rd.far : rd.ext;
      const h = hi - lo;
      if (h > p.maxAtr * A || i - rd.i > 2 * p.expiry) {
        raid[d] = null;
        continue;
      }
      if (d === 1 ? bar.h >= hi : bar.l <= lo) {
        raid[d] = null;
        continue;
      }
      const q = (f: number) => lo + f * h;
      const confirmed = d === 1 ? bar.c > q(0.25) : bar.c < q(0.75);
      if (!confirmed) continue;
      raid[d] = null;
      if (h < p.minAtr * A) continue;
      // HTF bias: the reversal must point the HTF way.
      if (bias && bias[i] !== d) continue;
      // Step 3: SMT — checked over the whole raid, from the old swing to the confirming close.
      const smt = peer ? smtAt(peerAt, rd.s, i, d, k) : undefined;
      if (p.smt && smt !== true) continue;
      const buf = p.buf * A;
      const stopFar = d === 1 ? lo - buf : hi + buf;
      const entry = p.model === 'cid' ? bar.c : p.model === '25' ? q(d === 1 ? 0.25 : 0.75) : q(0.5);
      const stop = p.model === '50' && p.stop50 === '25' ? q(d === 1 ? 0.25 : 0.75) : stopFar;
      const r: DrtRange = { dir: d, profile: 'reversal', trigger: rd.trigger, sweepI: rd.i, originI: rd.o, defI: i, lo, hi, raided: rd.raided, entry, stop, target: d === 1 ? hi : lo, ...(smt !== undefined ? { smt } : {}) };
      ranges.push(r);
      if (p.model === 'cid') {
        if (pos) {
          r.dead = 'in a position';
          continue;
        }
        if ((bar.c - stop) * d > 0 && (r.target - bar.c) * d > 0) open(r, i, bar.c);
        continue;
      }
      if (p.model === '50' && (d === 1 ? bar.c > r.entry : bar.c < r.entry)) r.armed = true;
      waiting.push(r);
    }

    // New raids: a bar trades through an unraided swing (the liquidity). The leg's far end is the extreme between
    // that swing and now; the raid needs the leg to exist (far end beyond the swing) and, optionally, equal highs/lows.
    let startedL = false;
    let startedS = false;
    const lowHit = poolLows.filter((s) => bar.l < s.p && i - s.i > k);
    if (lowHit.length) {
      poolLows = poolLows.filter((s) => !lowHit.includes(s));
      const s = lowHit.reduce((a, x) => (x.p < a.p ? x : a));
      const far = maxIn(s.i, i);
      const ok = !p.requireEqual || equalAt(highs, far, s.i, i, p.eqTol * A);
      if (useRaid && ok && far > s.p) {
        raid[1] = { dir: 1, i, far, ext: bar.l, raided: s.p, s: s.i, o: argMax(s.i, i), trigger: 'raid' };
        startedL = true;
      }
    }
    const highHit = poolHighs.filter((s) => bar.h > s.p && i - s.i > k);
    if (highHit.length) {
      poolHighs = poolHighs.filter((s) => !highHit.includes(s));
      const s = highHit.reduce((a, x) => (x.p > a.p ? x : a));
      const far = minIn(s.i, i);
      const ok = !p.requireEqual || equalAt(lows, far, s.i, i, p.eqTol * A);
      if (useRaid && ok && far < s.p) {
        raid[-1] = { dir: -1, i, far, ext: bar.h, raided: s.p, s: s.i, o: argMin(s.i, i), trigger: 'raid' };
        startedS = true;
      }
    }

    // Rebalance: the drop trades into an unfilled bullish FVG (the rally's imbalance) — or the rally into a bearish one.
    if (useFvg) {
      const inBull = bullGaps.filter((g) => g.i < i && bar.l <= g.top);
      if (inBull.length) {
        bullGaps = bullGaps.filter((g) => !inBull.includes(g));
        const g = inBull.reduce((a, x) => (x.top > a.top ? x : a));
        const far = maxIn(g.i - 2, i);
        const ok = !p.requireEqual || equalAt(highs, far, g.i - 2, i, p.eqTol * A);
        if (!startedL && ok && far > g.top) raid[1] = { dir: 1, i, far, ext: bar.l, raided: g.top, s: g.i - 1, o: argMax(g.i - 2, i), trigger: 'rebalance' };
      }
      const inBear = bearGaps.filter((g) => g.i < i && bar.h >= g.bot);
      if (inBear.length) {
        bearGaps = bearGaps.filter((g) => !inBear.includes(g));
        const g = inBear.reduce((a, x) => (x.bot < a.bot ? x : a));
        const far = minIn(g.i - 2, i);
        const ok = !p.requireEqual || equalAt(lows, far, g.i - 2, i, p.eqTol * A);
        if (!startedS && ok && far < g.bot) raid[-1] = { dir: -1, i, far, ext: bar.h, raided: g.bot, s: g.i - 1, o: argMin(g.i - 2, i), trigger: 'rebalance' };
      }
      // New gaps formed by this bar (3-bar imbalance ≥ 0.25 ATR); old ones expire after 200 bars.
      if (i >= 2) {
        if (bar.l - b[i - 2].h >= 0.25 * A) bullGaps.push({ i, top: bar.l, bot: b[i - 2].h });
        if (b[i - 2].l - bar.h >= 0.25 * A) bearGaps.push({ i, top: b[i - 2].l, bot: bar.h });
      }
      if (bullGaps.length > 30) bullGaps = bullGaps.filter((g) => i - g.i <= 200);
      if (bearGaps.length > 30) bearGaps = bearGaps.filter((g) => i - g.i <= 200);
    }
  }
  return { ranges, trades };
}

// ── Continuation profile (Type 1 dealing range) ─────────────────────────────────────────────────────────────

export interface DrtContParams {
  /** Fractal strength of swings. */
  k: number;
  /** The leg's origin must have swept the previous swing (Type 1: new high above the last high, then the break). */
  sweep: boolean;
  /** Retrace entry: 25 / 50 / 75 % of the leg back from its end (75 = deep premium for shorts / discount for longs). */
  level: '25' | '50' | '75';
  /** Target: the leg's end (DRL / DRH) or half a range beyond it (the next liquidity). */
  target: 'end' | 'ext';
  buf: number;
  /** Bars after the structure break that the retrace entry stays valid. */
  expiry: number;
  minAtr: number;
  maxAtr: number;
  maxHold: number;
  /** HTF bias filter (bars `htf`× larger; 0 = off). */
  htf: number;
}

/** Study labels of the continuation entries (drtStudy.json `published`). */
export const DRT_CONT_LESSON: Record<DrtContParams['level'], string> = { '25': 'Continuation · 25DRT', '50': 'Continuation · 50DRT', '75': 'Continuation · 75DRT' };

export const DEFAULT_DRT_CONT: DrtContParams ={ k: 3, sweep: true, level: '50', target: 'end', buf: 0.1, expiry: 24, minAtr: 2, maxAtr: 20, maxHold: 96, htf: 0 };

/**
 * Type 1 continuation, bearish (bullish = mirror): a swing high that took the previous swing high, then a CLOSE below
 * the swing low that came before it (structure break). The leg from that high to the lowest low is the dealing range
 * (DRL extends while price keeps falling). Entry = a limit at the 25 / 50 / 75DRT on the retrace (premium), stop above
 * the DRH, target the DRL (or half a range beyond). A close above the DRH, an opposite break, or `expiry` bars end it.
 */
export function runDrtContinuation(b: readonly DrtBar[], c: DrtContParams = DEFAULT_DRT_CONT): { ranges: DrtRange[]; trades: DrtTrade[] } {
  const n = b.length;
  const atr = drtAtr(b);
  const k = c.k;
  const f = c.level === '25' ? 0.25 : c.level === '50' ? 0.5 : 0.75;
  const bias = c.htf > 1 ? drtHtfBias(b, c.htf) : null;
  const highs: Swing[] = [];
  const lows: Swing[] = [];
  const ranges: DrtRange[] = [];
  const trades: DrtTrade[] = [];
  const used = new Set<string>();
  type Leg = { r: DrtRange; bos: number };
  const leg: { [d: number]: Leg | null } = { 1: null, [-1]: null };
  let pos: DrtTrade | null = null;

  for (let i = 0; i < n; i++) {
    const A = atr[i];
    const bar = b[i];
    const j = i - k;
    if (j >= k) {
      const pv = pivotAt(b, j, k);
      if (pv.h) highs.push({ i: j, p: b[j].h });
      if (pv.l) lows.push({ i: j, p: b[j].l });
    }

    const held = pos as DrtTrade | null;
    if (held && i > held.i) {
      const t = held;
      const hitStop = t.dir === 1 ? bar.l <= t.stop : bar.h >= t.stop;
      const hitTgt = t.dir === 1 ? bar.h >= t.target : bar.l <= t.target;
      const risk = Math.abs(t.entry - t.stop);
      if (hitStop || hitTgt) {
        const px = hitStop ? (t.dir === 1 ? Math.min(t.stop, bar.o) : Math.max(t.stop, bar.o)) : t.target;
        Object.assign(t, { exitI: i, exit: px, r: ((px - t.entry) * t.dir) / risk, how: hitStop ? 'stop' : 'target' });
        pos = null;
      } else if (i - t.i >= c.maxHold) {
        Object.assign(t, { exitI: i, exit: bar.c, r: ((bar.c - t.entry) * t.dir) / risk, how: 'time' });
        pos = null;
      }
    }

    // Active legs: extend, fill on the retrace, or end.
    for (const d of [1, -1] as DrtDir[]) {
      const L = leg[d];
      if (!L || i <= L.bos) continue;
      const r = L.r;
      // Extension: a new extreme moves the leg's end (no fill on that bar).
      if (d === -1 ? bar.l < r.lo : bar.h > r.hi) {
        if (d === -1) r.lo = bar.l;
        else r.hi = bar.h;
        continue;
      }
      const h = r.hi - r.lo;
      const entry = d === -1 ? r.lo + f * h : r.hi - f * h;
      const stop = d === -1 ? r.hi + c.buf * (Number.isFinite(A) ? A : 0) : r.lo - c.buf * (Number.isFinite(A) ? A : 0);
      const target = c.target === 'end' ? (d === -1 ? r.lo : r.hi) : d === -1 ? r.lo - 0.5 * h : r.hi + 0.5 * h;
      Object.assign(r, { entry, stop, target });
      if (d === -1 ? bar.c > r.hi : bar.c < r.lo) {
        r.dead = 'range broken';
        leg[d] = null;
        continue;
      }
      const touched = d === -1 ? bar.h >= entry : bar.l <= entry;
      if (touched) {
        leg[d] = null;
        if (!Number.isFinite(A) || h < c.minAtr * A || h > c.maxAtr * A || (bias && bias[i] !== d)) {
          r.dead = 'expired';
          continue;
        }
        const fill = d === -1 ? Math.max(entry, bar.o) : Math.min(entry, bar.o);
        if ((fill - stop) * d <= 0) {
          r.dead = 'range broken';
          continue;
        }
        if (pos) {
          r.dead = 'in a position';
          continue;
        }
        r.fillI = i;
        r.fill = fill;
        const t: DrtTrade = { dir: d, i, entry: fill, stop, target, exitI: i, exit: fill, r: 0, how: 'open', range: r };
        trades.push(t);
        pos = t;
        if (d === -1 ? bar.h >= stop : bar.l <= stop) {
          Object.assign(t, { exitI: i, exit: stop, r: -1, how: 'stop' });
          pos = null;
        }
        continue;
      }
      if (i - L.bos >= c.expiry) {
        r.dead = 'expired';
        leg[d] = null;
      }
    }

    // New structure breaks.
    const H = highs[highs.length - 1];
    const Lw = lows[lows.length - 1];
    if (H) {
      // Bearish: the low before the last high is closed through.
      const before = lows.filter((s) => s.i < H.i);
      const L0 = before[before.length - 1];
      const prevH = highs.filter((s) => s.i < H.i);
      const swept = !c.sweep || (prevH.length > 0 && H.p > prevH[prevH.length - 1].p);
      if (L0 && swept && !used.has(`s${L0.i}`) && bar.c < L0.p && i > H.i) {
        used.add(`s${L0.i}`);
        let lo = Infinity;
        let hi = -Infinity;
        for (let x = H.i; x <= i; x++) {
          lo = Math.min(lo, b[x].l);
          hi = Math.max(hi, b[x].h);
        }
        const r: DrtRange = { dir: -1, profile: 'continuation', sweepI: H.i, originI: H.i, defI: i, lo, hi, raided: swept && c.sweep ? prevH[prevH.length - 1].p : NaN, entry: NaN, stop: NaN, target: NaN };
        ranges.push(r);
        const up = leg[1];
        if (up) {
          up.r.dead = 'range broken';
          leg[1] = null;
        }
        const dn = leg[-1];
        if (dn && dn.r.fillI === undefined) dn.r.dead = 'expired';
        leg[-1] = { r, bos: i };
      }
    }
    if (Lw) {
      const before = highs.filter((s) => s.i < Lw.i);
      const H0 = before[before.length - 1];
      const prevL = lows.filter((s) => s.i < Lw.i);
      const swept = !c.sweep || (prevL.length > 0 && Lw.p < prevL[prevL.length - 1].p);
      if (H0 && swept && !used.has(`l${H0.i}`) && bar.c > H0.p && i > Lw.i) {
        used.add(`l${H0.i}`);
        let lo = Infinity;
        let hi = -Infinity;
        for (let x = Lw.i; x <= i; x++) {
          lo = Math.min(lo, b[x].l);
          hi = Math.max(hi, b[x].h);
        }
        const r: DrtRange = { dir: 1, profile: 'continuation', sweepI: Lw.i, originI: Lw.i, defI: i, lo, hi, raided: swept && c.sweep ? prevL[prevL.length - 1].p : NaN, entry: NaN, stop: NaN, target: NaN };
        ranges.push(r);
        const dn = leg[-1];
        if (dn) {
          dn.r.dead = 'range broken';
          leg[-1] = null;
        }
        const up = leg[1];
        if (up && up.r.fillI === undefined) up.r.dead = 'expired';
        leg[1] = { r, bos: i };
      }
    }
  }
  return { ranges, trades };
}

// ── Status of the newest setup (chart layer + scanner) ──────────────────────────────────────────────────────

export interface DrtStatus {
  /** 'trade' = filled and still open; 'setup' = range confirmed, waiting for the entry; 'recent' = closed / ended within `recentBars`; 'none'. */
  kind: 'trade' | 'setup' | 'recent' | 'none';
  range?: DrtRange;
  trade?: DrtTrade;
  /** Bars since the fill (trade / recent) or since the confirmation (setup). */
  barsAgo?: number;
}

/** The newest DRT state at the last bar: an open trade beats a waiting setup beats a recent one. */
export function drtStatus(res: { ranges: DrtRange[]; trades: DrtTrade[] }, n: number, expiry: number, recentBars = 10): DrtStatus {
  const L = n - 1;
  const open = [...res.trades].reverse().find((t) => t.how === 'open');
  if (open) return { kind: 'trade', range: open.range, trade: open, barsAgo: L - open.i };
  const waiting = [...res.ranges].reverse().find((r) => r.fillI === undefined && !r.dead && L - r.defI < expiry && Number.isFinite(r.entry));
  if (waiting) return { kind: 'setup', range: waiting, barsAgo: L - waiting.defI };
  const last = res.trades[res.trades.length - 1];
  if (last && L - last.i <= recentBars) return { kind: 'recent', range: last.range, trade: last, barsAgo: L - last.i };
  return { kind: 'none' };
}
