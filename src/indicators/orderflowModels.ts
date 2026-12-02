/**
 * Order-flow models for the VWAP + Session Profile indicator (pure, DOM-free). Chart layer: src/ui/vwapProfileMount.ts.
 *
 * 0. Market condition (gate): the value areas of the last N completed sessions. Overlapping → Balance; value (POC,
 *    VAL and VAH) moving higher / lower every session → Trend ↑ / ↓; otherwise Mixed. Models 1 and 3 trade only in
 *    Balance; Model 2 only on a directional day.
 * 1. Failed auction at the previous session's value area (balance): price pokes beyond pVAH (pVAL for longs), CVD
 *    diverges at the new extreme (price higher high, CVD lower), price closes back inside the value area, and the next
 *    candle confirms with negative delta and sellers at its bottom (mirror for longs). Entry at that candle's close,
 *    stop beyond the poke extreme (conservative) or the close-back candle (aggressive), target 1 = pPOC, target 2 =
 *    the other side of the value area. Skipped below the minimum R:R to the POC (1.2).
 * 2. Liquidity sweep on a directional day: price runs in the day's direction into a "business zone" (a psychological
 *    level or a previous-session level), CVD turns against the move and the second counter candle closes → enter
 *    counter-trend with a small stop beyond the zone (ATR-sized), target the nearest confirmed swing.
 * 3. VWAP 2σ fade (balance): a candle closes beyond the ±2σ band, the next candle reverses with delta on its side →
 *    entry at its close, target the ±1σ band, stop beyond the wick + a share of the candle's range.
 *
 * Delta per bar: the footprint (exact) where the bar has one, a given exact delta (e.g. taker volume), otherwise an
 * estimate from the bar (volume × (close − open) / (high − low)) — flagged. CVD resets with each session. Resting
 * liquidity from a heatmap is not used (no history to detect or backtest on): psychological levels and the previous
 * session's levels stand in for it. Every decision at bar i uses bars ≤ i only (no look-ahead, no repaint).
 */
import type { LevelVolume } from '../core/types';
import { profileLevels, resolveBox, sessionProfile, type RrBox, type VpLevels, type VwapProfileParams } from './vwapProfile';

export type OfModel = 'm1' | 'm2' | 'm3';
export const OF_MODEL_LABEL: Record<OfModel, string> = { m1: 'M1 Failed auction', m2: 'M2 Liquidity sweep', m3: 'M3 2σ fade' };

export interface OfParams {
  m1: boolean;
  m2: boolean;
  m3: boolean;
  /** Trade each model only in its market condition (M1 / M3 balance, M2 directional day). */
  gate: boolean;
  /** Completed sessions compared for the market condition. */
  conditionSessions: number;
  /** Two value areas "overlap" when they share this fraction of the narrower one. */
  overlapMin: number;
  /** Psychological level step (0 = auto from the price: ~1.25 % rounded to 1 / 2.5 / 5 × 10ⁿ). */
  psychStep: number;
  /** Touch / poke tolerance, in feed rows. */
  tolRows: number;
  m1MinRR: number;
  m1Stop: 'conservative' | 'aggressive';
  m1Divergence: boolean;
  /** Bars back to find the earlier high / low CVD is compared with. */
  m1Window: number;
  /** A poke that does not close back inside within this many bars is accepted (no failed auction). */
  m1MaxPoke: number;
  m2MinRR: number;
  /** Stop beyond the zone / reaction extreme, × ATR 14. */
  m2StopAtr: number;
  /** Bars after the zone touch to see the second counter candle. */
  m2Window: number;
  /** Swing pivot: bars on each side (confirmed that many bars later). */
  pivot: number;
  m3Sd: number;
  m3TargetSd: number;
  m3MinRR: number;
  /** Stop beyond the reversal wick, % of the reversal candle's range. */
  m3StopPct: number;
}
export const OF_DEFAULTS: OfParams = {
  m1: true,
  m2: true,
  m3: true,
  gate: true,
  conditionSessions: 3,
  overlapMin: 0.3,
  psychStep: 0,
  tolRows: 2,
  m1MinRR: 1.2,
  m1Stop: 'conservative',
  m1Divergence: true,
  m1Window: 20,
  m1MaxPoke: 30,
  m2MinRR: 3,
  m2StopAtr: 0.2,
  m2Window: 8,
  pivot: 3,
  m3Sd: 2,
  m3TargetSd: 1,
  m3MinRR: 0.3,
  m3StopPct: 25,
};

export interface OfBar {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Ask − bid volume (exact unless `approx`). */
  delta?: number;
  /** The bar's order flow is estimated (history backfill). */
  approx?: boolean;
  /** Footprint: row (price / rowSize) → volume. */
  levels?: ReadonlyMap<number, LevelVolume>;
}

export type OfConditionKind = 'balance' | 'trendUp' | 'trendDown' | 'mixed' | 'unknown';
export interface OfCondition {
  kind: OfConditionKind;
  /** Completed sessions compared. */
  sessions: number;
  text: string;
}

export interface OfSetup extends RrBox {
  model: OfModel;
  /** M1: the other side of the value area. */
  target2?: number;
  /** Reward ÷ risk to the target (the R a win is worth). */
  rWin: number;
  note: string;
}

export interface OfStatus {
  model: OfModel;
  /** The model could trigger on the next candle. */
  ready: boolean;
  text: string;
  /** The side of the forming setup (the trade's direction), when one is forming. */
  dir?: 1 | -1;
  /** Index of the bar the forming setup started on (poke / zone touch / close beyond the band): a stable key. */
  at?: number;
}

export interface OfResult {
  setups: OfSetup[];
  delta: number[];
  cvd: number[];
  /** Share of bars whose delta is estimated (0 = all from footprint / exact). */
  approxShare: number;
  /** Condition of the latest session. */
  condition: OfCondition;
  psychStep: number;
  /** ±m3Sd and ±m3TargetSd bands. */
  up2: number[];
  lo2: number[];
  up1: number[];
  lo1: number[];
  status: OfStatus[];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Auto psychological step: ~1.25 % of the price rounded to 1 / 2.5 / 5 × 10ⁿ (gold 4,100 → 50; NQ 20,000 → 250; BTC 90,000 → 1,000). */
export function psychStepFor(price: number): number {
  const x = Math.abs(price) * 0.0125;
  if (!(x > 0)) return 1;
  const mag = 10 ** Math.floor(Math.log10(x));
  const m = x / mag;
  return (m < 1.5 ? 1 : m < 3.5 ? 2.5 : m < 7.5 ? 5 : 10) * mag;
}

/** Psychological levels (multiples of `step`) between lo and hi. */
export function psychLevels(lo: number, hi: number, step: number, max = 40): number[] {
  if (!(step > 0) || !(hi >= lo)) return [];
  const out: number[] = [];
  for (let k = Math.ceil(lo / step); k * step <= hi && out.length < max; k++) out.push(Number((k * step).toPrecision(12)));
  return out;
}

/** Bar delta: footprint / exact when known, else volume × (close − open) / (high − low) (flagged). */
export function barDelta(b: OfBar): { d: number; approx: boolean } {
  if (!b.approx && b.levels && b.levels.size > 0) {
    if (b.delta !== undefined && Number.isFinite(b.delta)) return { d: b.delta, approx: false };
    let s = 0;
    for (const l of b.levels.values()) s += l.ask - l.bid;
    return { d: s, approx: false };
  }
  if (!b.approx && b.delta !== undefined && Number.isFinite(b.delta)) return { d: b.delta, approx: false };
  const r = b.high - b.low;
  return { d: r > 0 ? (b.volume * (b.close - b.open)) / r : 0, approx: true };
}

/**
 * Aggression at the far end of the bar: for a short (dir −1), sellers (bid > ask) in the lowest third of the bar;
 * for a long, buyers in the highest third. Without a footprint: the close in the outer 40 % of the range.
 */
export function aggressionAtEnd(b: OfBar, dir: 1 | -1, rowSize: number): boolean {
  const r = b.high - b.low;
  if (!b.approx && b.levels && b.levels.size > 0 && r > 0) {
    let net = 0;
    for (const [row, l] of b.levels) {
      const px = row * rowSize;
      if (dir === -1 ? px <= b.low + r / 3 : px >= b.high - r / 3) net += dir === -1 ? l.bid - l.ask : l.ask - l.bid;
    }
    return net > 0;
  }
  if (!(r > 0)) return false;
  return dir === -1 ? b.close <= b.low + 0.4 * r : b.close >= b.high - 0.4 * r;
}

/** Market condition from completed sessions' value areas (oldest first). */
export function classifyCondition(vas: readonly VpLevels[], overlapMin = OF_DEFAULTS.overlapMin): OfCondition {
  const n = vas.length;
  if (n < 2) return { kind: 'unknown', sessions: n, text: 'Condition: needs 2+ completed sessions' };
  let up = true;
  let down = true;
  let overlapAll = true;
  for (let k = 1; k < n; k++) {
    const a = vas[k - 1];
    const b = vas[k];
    up &&= b.poc > a.poc && b.val > a.val && b.vah > a.vah;
    down &&= b.poc < a.poc && b.val < a.val && b.vah < a.vah;
    const inter = Math.min(a.vah, b.vah) - Math.max(a.val, b.val);
    const w = Math.min(a.vah - a.val, b.vah - b.val);
    overlapAll &&= w > 0 ? inter / w >= overlapMin : inter >= 0;
  }
  if (up) return { kind: 'trendUp', sessions: n, text: `Trend ↑ (value higher ${n} sessions)` };
  if (down) return { kind: 'trendDown', sessions: n, text: `Trend ↓ (value lower ${n} sessions)` };
  if (overlapAll) return { kind: 'balance', sessions: n, text: `Balance (${n} sessions)` };
  return { kind: 'mixed', sessions: n, text: 'Mixed (no clear balance or trend)' };
}

// ── The models ───────────────────────────────────────────────────────────────

interface Poke {
  start: number;
  ext: number;
  div: boolean;
  /** Index of the first close back inside the value area. */
  back?: number;
  backExt: number;
}
interface Touch {
  i: number;
  z: number;
  name: string;
  ext: number;
  counter: number;
  cvd0: number;
}

export function runOfModels(
  bars: readonly OfBar[],
  res: { ids: ReadonlyArray<string | undefined>; vwap: readonly number[]; sd: readonly number[] },
  rowSize: number,
  vp: VwapProfileParams,
  p: OfParams = OF_DEFAULTS,
  closedCount = bars.length,
): OfResult {
  const n = Math.min(closedCount, bars.length);
  const { ids } = res;
  const d = Math.max(0, Math.min(8, -Math.floor(Math.log10(rowSize || 0.01))));
  const f = (x: number) => x.toFixed(d);
  const tol = Math.max(0, p.tolRows) * rowSize;
  // Delta + session CVD.
  const delta: number[] = new Array(bars.length).fill(NaN);
  const cvd: number[] = new Array(bars.length).fill(NaN);
  let approx = 0;
  let run = 0;
  for (let i = 0; i < n; i++) {
    const bd = barDelta(bars[i]);
    if (bd.approx) approx++;
    if (i === 0 || ids[i] !== ids[i - 1]) run = 0;
    run += bd.d;
    delta[i] = bd.d;
    cvd[i] = run;
  }
  // ATR 14 (closed bars).
  const atr: number[] = new Array(bars.length).fill(NaN);
  let trSum = 0;
  const trs: number[] = [];
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const pc = i > 0 ? bars[i - 1].close : b.close;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    trs.push(tr);
    trSum += tr;
    if (trs.length > 14) trSum -= trs.shift()!;
    atr[i] = trSum / trs.length;
  }
  // Swing pivots (a pivot at j is only used from bar j + pivot on).
  const pv = Math.max(1, Math.floor(p.pivot));
  const isPH = new Array<boolean>(bars.length).fill(false);
  const isPL = new Array<boolean>(bars.length).fill(false);
  for (let j = pv; j + pv < n; j++) {
    let hi = true;
    let lo = true;
    for (let k = j - pv; k <= j + pv && (hi || lo); k++) {
      if (k === j) continue;
      if (bars[k].high >= bars[j].high) hi = false;
      if (bars[k].low <= bars[j].low) lo = false;
    }
    isPH[j] = hi;
    isPL[j] = lo;
  }
  // Sessions and their final value areas (a session's levels are used only once it is complete).
  const sess: Array<{ id: string; i0: number; i1: number; lv?: VpLevels }> = [];
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    if (id === undefined) continue;
    const s = sess[sess.length - 1];
    if (s && s.id === id) s.i1 = i;
    else sess.push({ id, i0: i, i1: i });
  }
  for (const s of sess.slice(0, -1)) s.lv = profileLevels(sessionProfile(bars.slice(s.i0, s.i1 + 1), rowSize, vp.rowsPerBin), rowSize, vp.rowsPerBin, vp.valueAreaPct / 100);
  const K = Math.max(2, Math.floor(p.conditionSessions));
  const condOf = (si: number): OfCondition => {
    const vas = sess
      .slice(Math.max(0, si - K), si)
      .map((s) => s.lv)
      .filter((v): v is VpLevels => !!v);
    return classifyCondition(vas, p.overlapMin);
  };
  const step = p.psychStep > 0 ? p.psychStep : psychStepFor(bars[0]?.close ?? 0);
  const band = (k: number, sign: 1 | -1) => res.vwap.map((v, i) => (Number.isFinite(v) && Number.isFinite(res.sd[i]) ? v + sign * k * res.sd[i] : NaN));
  const up2 = band(p.m3Sd, 1);
  const lo2 = band(p.m3Sd, -1);
  const up1 = band(p.m3TargetSd, 1);
  const lo1 = band(p.m3TargetSd, -1);

  const setups: OfSetup[] = [];
  const busy: Record<OfModel, number> = { m1: -1, m2: -1, m3: -1 };
  const push = (s: OfSetup, i: number) => {
    resolveBox(s, bars, i + 1, n - 1);
    setups.push(s);
    busy[s.model] = s.outcome === 'open' ? Infinity : s.end;
  };
  let si = -1;
  let cond: OfCondition = { kind: 'unknown', sessions: 0, text: '' };
  let pL: VpLevels | undefined;
  let poke: Record<1 | -1, Poke | undefined> = { 1: undefined, [-1]: undefined };
  let touch: Record<1 | -1, Touch | undefined> = { 1: undefined, [-1]: undefined };
  let dayBias: 1 | -1 | 0 = 0;
  let sessStart = 0;

  /** CVD divergence at extreme bar e: for a short (dir −1) price made a higher high with a lower CVD; mirror for a long. */
  const divAt = (e: number, dir: 1 | -1): boolean => {
    let h0 = -1;
    for (let k = Math.max(sessStart, e - Math.max(2, p.m1Window)); k < e; k++) {
      const better = dir === -1 ? h0 < 0 || bars[k].high > bars[h0].high : h0 < 0 || bars[k].low < bars[h0].low;
      if (better) h0 = k;
    }
    if (h0 < 0) return false;
    return dir === -1 ? bars[h0].high < bars[e].high && cvd[h0] > cvd[e] : bars[h0].low > bars[e].low && cvd[h0] < cvd[e];
  };

  for (let i = 0; i < n; i++) {
    const id = ids[i];
    if (id === undefined) continue;
    if (si < 0 || sess[si].id !== id) {
      si = sess.findIndex((s, k) => k > si && s.id === id);
      sessStart = sess[si].i0;
      cond = condOf(si);
      pL = si > 0 ? sess[si - 1].lv : undefined;
      poke = { 1: undefined, [-1]: undefined };
      touch = { 1: undefined, [-1]: undefined };
    }
    const b = bars[i];
    const balanceOk = !p.gate || cond.kind === 'balance';
    // Directional day: beyond the previous value area with VWAP sloping the same way (or a value trend).
    const vw = res.vwap[i];
    const vwBack = res.vwap[Math.max(sessStart, i - 6)];
    dayBias = 0;
    if (pL && Number.isFinite(vw) && Number.isFinite(vwBack)) {
      if ((b.close > pL.vah && vw > vwBack) || (cond.kind === 'trendUp' && b.close > vw)) dayBias = 1;
      else if ((b.close < pL.val && vw < vwBack) || (cond.kind === 'trendDown' && b.close < vw)) dayBias = -1;
    }

    // ── Model 1: failed auction at the previous value area (dir = the trade: −1 short at pVAH, +1 long at pVAL) ──
    if (p.m1 && pL) {
      for (const dir of [-1, 1] as const) {
        const edge = dir === -1 ? pL.vah : pL.val;
        const pk = poke[dir];
        // The candle after the close back inside confirms (or the auction is dropped).
        if (pk && pk.back !== undefined && pk.back === i - 1) {
          poke[dir] = undefined;
          const inside = b.close < pL.vah && b.close > pL.val;
          const flowOk = (dir === -1 ? delta[i] < 0 : delta[i] > 0) && aggressionAtEnd(b, dir, rowSize);
          if (inside && flowOk && (!p.m1Divergence || pk.div) && balanceOk && i > busy.m1) {
            const ref = p.m1Stop === 'aggressive' ? pk.backExt : pk.ext;
            const stop = ref - dir * tol;
            const entry = b.close;
            const t1 = pL.poc;
            const risk = (entry - stop) * dir;
            const reward = (t1 - entry) * dir;
            if (risk > 0 && reward > 0 && reward / risk >= p.m1MinRR) {
              push(
                {
                  model: 'm1',
                  dir,
                  i,
                  entry,
                  stop,
                  target: t1,
                  target2: dir === -1 ? pL.val : pL.vah,
                  levels: [OF_MODEL_LABEL.m1],
                  end: i,
                  outcome: 'open',
                  rWin: reward / risk,
                  note: `${dir === -1 ? 'pVAH' : 'pVAL'} ${f(edge)} poke ${f(pk.ext)} · CVD divergence ${pk.div ? '✓' : '–'}`,
                },
                i,
              );
            }
          }
        }
        // Track the poke: beyond the edge, then a close back inside.
        const beyond = dir === -1 ? b.high > edge + tol : b.low < edge - tol;
        let cur = poke[dir];
        if (beyond) {
          const x = dir === -1 ? b.high : b.low;
          if (!cur || cur.back !== undefined) cur = poke[dir] = { start: i, ext: x, div: divAt(i, dir), backExt: x };
          else if (dir === -1 ? x > cur.ext : x < cur.ext) {
            cur.ext = x;
            cur.div = divAt(i, dir);
          }
        }
        if (cur && cur.back === undefined && (dir === -1 ? b.close < edge : b.close > edge)) {
          cur.back = i;
          cur.backExt = dir === -1 ? b.high : b.low;
        }
        if (cur && cur.back === undefined && i - cur.start > p.m1MaxPoke) poke[dir] = undefined;
      }
    }

    // ── Model 2: liquidity sweep at a business zone on a directional day (enter against the run; trend = the run) ──
    if (p.m2 && i > 0) {
      for (const trend of [1, -1] as const) {
        const t = touch[trend];
        if (t && t.i < i) {
          // Counter candles after the zone touch; the second one with CVD turned against the run triggers.
          t.ext = trend === 1 ? Math.max(t.ext, b.high) : Math.min(t.ext, b.low);
          if (trend === 1 ? b.close < b.open : b.close > b.open) t.counter++;
          if (t.counter >= 2) {
            touch[trend] = undefined;
            const cvdTurned = trend === 1 ? cvd[i] < t.cvd0 : cvd[i] > t.cvd0;
            if (cvdTurned && i > busy.m2) {
              const dir = (trend === 1 ? -1 : 1) as 1 | -1;
              const entry = b.close;
              const stop = (trend === 1 ? Math.max(t.ext, t.z) : Math.min(t.ext, t.z)) + trend * p.m2StopAtr * atr[i];
              // Target: the nearest confirmed swing in the trade's direction.
              let tgt = NaN;
              for (let q = i - pv; q >= sessStart; q--) {
                if (dir === -1 ? isPL[q] && bars[q].low < entry : isPH[q] && bars[q].high > entry) {
                  const x = dir === -1 ? bars[q].low : bars[q].high;
                  if (!Number.isFinite(tgt) || (dir === -1 ? x > tgt : x < tgt)) tgt = x;
                }
              }
              const risk = (stop - entry) * trend;
              const reward = (entry - tgt) * trend;
              if (Number.isFinite(tgt) && risk > 0 && reward > 0 && reward / risk >= p.m2MinRR) {
                push({ model: 'm2', dir, i, entry, stop, target: tgt, levels: [OF_MODEL_LABEL.m2], end: i, outcome: 'open', rWin: reward / risk, note: `${t.name} ${f(t.z)} swept · CVD turned` }, i);
              }
            }
          } else if (i - t.i >= p.m2Window) touch[trend] = undefined;
        }
        // A new touch: the run reaches a zone from the trend side on a directional day.
        if (!touch[trend] && (!p.gate || dayBias === trend)) {
          const prevC = bars[i - 1].close;
          const zones: Array<{ z: number; name: string }> = [];
          for (const z of psychLevels(Math.min(prevC, b.low) - step, Math.max(prevC, b.high) + step, step)) zones.push({ z, name: 'psych' });
          if (pL) zones.push({ z: pL.vah, name: 'pVAH' }, { z: pL.val, name: 'pVAL' }, { z: pL.poc, name: 'pPOC' });
          let hit: { z: number; name: string } | undefined;
          for (const zz of zones) {
            const reached = trend === 1 ? prevC < zz.z - tol && b.high >= zz.z - tol : prevC > zz.z + tol && b.low <= zz.z + tol;
            if (reached && (!hit || (trend === 1 ? zz.z < hit.z : zz.z > hit.z))) hit = zz;
          }
          if (hit) {
            touch[trend] = {
              i,
              z: hit.z,
              name: hit.name,
              ext: trend === 1 ? b.high : b.low,
              counter: (trend === 1 ? b.close < b.open : b.close > b.open) ? 1 : 0,
              cvd0: i > sessStart ? cvd[i - 1] : 0,
            };
          }
        }
      }
    }

    // ── Model 3: VWAP 2σ fade ──
    if (p.m3 && i > sessStart && balanceOk && i > busy.m3) {
      const k = i - 1;
      for (const dir of [-1, 1] as const) {
        const outside = dir === -1 ? bars[k].close > up2[k] : bars[k].close < lo2[k];
        if (!outside) continue;
        const reversal = dir === -1 ? b.close < b.open && delta[i] < 0 : b.close > b.open && delta[i] > 0;
        if (!reversal) continue;
        const entry = b.close;
        const r = b.high - b.low;
        const wick = dir === -1 ? Math.max(bars[k].high, b.high) : Math.min(bars[k].low, b.low);
        const stop = wick - dir * (p.m3StopPct / 100) * r;
        const target = dir === -1 ? up1[i] : lo1[i];
        const risk = (entry - stop) * dir;
        const reward = (target - entry) * dir;
        if (Number.isFinite(target) && risk > 0 && reward > 0 && reward / risk >= p.m3MinRR) {
          push(
            {
              model: 'm3',
              dir,
              i,
              entry,
              stop,
              target,
              levels: [OF_MODEL_LABEL.m3],
              end: i,
              outcome: 'open',
              rWin: reward / risk,
              note: `close ${dir === -1 ? 'above +' : 'below −'}${p.m3Sd}σ → ${p.m3TargetSd}σ`,
            },
            i,
          );
          break;
        }
      }
    }
  }

  // ── Status of each model on the latest closed bar ──
  const li = n - 1;
  const status: OfStatus[] = [];
  const offText = (why: string) => `off — ${why}`;
  if (p.m1) {
    const side = poke[-1] ? -1 : 1;
    const pk = poke[side];
    let text: string;
    let ready = false;
    if (!pL) text = 'needs a completed previous session';
    else if (p.gate && cond.kind !== 'balance') text = offText(`${cond.text}; balance only`);
    else if (li >= 0 && busy.m1 >= li) text = 'a box is open';
    else if (pk) {
      ready = pk.back === li;
      text = `poke ${side === -1 ? `above pVAH ${f(pL.vah)}` : `below pVAL ${f(pL.val)}`} to ${f(pk.ext)} · CVD divergence ${pk.div ? '✓' : '✕'} · ${pk.back !== undefined ? 'closed back inside — next candle confirms' : 'waiting for a close back inside'}`;
    } else text = `waiting for a poke above pVAH ${f(pL.vah)} or below pVAL ${f(pL.val)}`;
    status.push({ model: 'm1', ready, text, ...(pk ? { dir: side as 1 | -1, at: pk.start } : {}) });
  }
  if (p.m2) {
    const trend = touch[1] ? 1 : -1;
    const t = touch[trend];
    let text: string;
    if (li >= 0 && busy.m2 >= li) text = 'a box is open';
    else if (t) text = `${t.name} ${f(t.z)} reached · counter candles ${t.counter}/2 · CVD ${(trend === 1 ? cvd[li] < t.cvd0 : cvd[li] > t.cvd0) ? 'turning ✓' : 'not turning yet'}`;
    else if (p.gate && dayBias === 0) text = offText('not a directional day');
    else text = `${dayBias === 1 ? 'up' : dayBias === -1 ? 'down' : 'no'} day · waiting for a zone (psych every ${step}${pL ? ', previous-session levels' : ''})`;
    status.push({ model: 'm2', ready: !!t && t.counter === 1, text, ...(t ? { dir: (trend === 1 ? -1 : 1) as 1 | -1, at: t.i } : {}) });
  }
  if (p.m3) {
    let text: string;
    let ready = false;
    let m3dir: 1 | -1 | undefined;
    if (p.gate && cond.kind !== 'balance') text = offText(`${cond.text}; balance only`);
    else if (li >= 0 && busy.m3 >= li) text = 'a box is open';
    else if (li >= 0 && bars[li].close > up2[li]) {
      ready = true;
      m3dir = -1;
      text = `closed above +${p.m3Sd}σ ${f(up2[li])} — next candle must reverse with sellers`;
    } else if (li >= 0 && bars[li].close < lo2[li]) {
      ready = true;
      m3dir = 1;
      text = `closed below −${p.m3Sd}σ ${f(lo2[li])} — next candle must reverse with buyers`;
    } else text = `waiting for a close outside ±${p.m3Sd}σ`;
    status.push({ model: 'm3', ready, text, ...(m3dir ? { dir: m3dir, at: li } : {}) });
  }
  const lastCond = sess.length ? condOf(sess.length - 1) : { kind: 'unknown' as const, sessions: 0, text: 'Condition: no session yet' };
  return { setups, delta, cvd, approxShare: n ? approx / n : 0, condition: lastCond, psychStep: step, up2, lo2, up1, lo1, status };
}
