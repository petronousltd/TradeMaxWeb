/**
 * Volatility analytics for the Option tab:
 *  - realized vol: close-to-close (annualized √252), Parkinson high-low, and a rolling series for the 1-year range;
 *  - per-expiry ATM IV (interpolated at the forward), straddle-implied expected move, 25-delta put / call IVs,
 *    risk reversal (call − put) and butterfly ((call + put)/2 − ATM) — the term structure and skew;
 *  - constant-maturity IV at N days (linear in total variance between the two bracketing expiries);
 *  - IV rank / percentile against the user's own daily IV30 history (stored by the UI), and against the 1-year
 *    range of realized HV30 when no history exists yet (clearly labelled a proxy);
 *  - volatility risk premium IV30 − HV20.
 */
import type { Bar, UsChain, UsContract } from './chain';
import { dteOf, ofExpiry } from './chain';
import { expectedMove, yearsBetween } from './pricing';

const ANN = Math.sqrt(252);

/** Close-to-close realized vol of the last `n` returns (annualized fraction); undefined with too little data. */
export function hvClose(bars: readonly Bar[], n: number): number | undefined {
  if (bars.length < n + 1 || n < 2) return undefined;
  const rets: number[] = [];
  for (let i = bars.length - n; i < bars.length; i++) rets.push(Math.log(bars[i].close / bars[i - 1].close));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v) * ANN;
}

/** Parkinson high-low realized vol over the last `n` bars. */
export function hvParkinson(bars: readonly Bar[], n: number): number | undefined {
  if (bars.length < n || n < 2) return undefined;
  let s = 0;
  for (let i = bars.length - n; i < bars.length; i++) {
    const b = bars[i];
    if (!(b.high > 0 && b.low > 0)) return undefined;
    s += Math.log(b.high / b.low) ** 2;
  }
  return Math.sqrt(s / (4 * Math.LN2 * n)) * ANN;
}

/** HV(n) at every bar from n onward (for the 1-year range / cone). */
export function hvSeries(bars: readonly Bar[], n: number): number[] {
  const out: number[] = [];
  for (let end = n + 1; end <= bars.length; end++) {
    const v = hvClose(bars.slice(end - n - 1, end), n);
    if (v !== undefined) out.push(v);
  }
  return out;
}

/** Volatility cone: min / median / max of HV(n) over the history for each window, plus the current value. */
export function hvCone(bars: readonly Bar[], windows = [10, 20, 30, 60, 90]): Array<{ n: number; min: number; med: number; max: number; now: number }> {
  const out: Array<{ n: number; min: number; med: number; max: number; now: number }> = [];
  for (const n of windows) {
    const s = hvSeries(bars, n);
    if (s.length < 5) continue;
    const sorted = [...s].sort((a, b) => a - b);
    out.push({ n, min: sorted[0], med: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1], now: s[s.length - 1] });
  }
  return out;
}

export interface ExpiryVol {
  expDate: string;
  dte: number;
  /** ATM IV at the forward (interpolated between the bracketing strikes, call/put averaged). */
  atmIv?: number;
  /** ATM straddle mid (nearest strike). */
  straddle?: number;
  /** ±move implied by the straddle (≈ 0.85 × straddle is the 1-σ move; we report the straddle itself, the market's "expected move"). */
  emStraddle?: number;
  /** ±1-σ move from ATM IV. */
  emIv?: number;
  put25?: number;
  call25?: number;
  /** 25Δ risk reversal: call25 − put25 (negative = puts richer, the usual equity skew). */
  rr25?: number;
  /** 25Δ butterfly: (call25 + put25)/2 − ATM. */
  fly25?: number;
  callOi: number;
  putOi: number;
  callVol: number;
  putVol: number;
}

function ivNearDelta(cs: readonly UsContract[], target: number): number | undefined {
  // Linear interpolation of IV in delta between the two contracts bracketing |Δ| = target.
  const pts = cs.filter((c) => c.iv !== undefined && c.greeks).map((c) => ({ d: Math.abs(c.greeks!.delta), iv: c.iv! })).sort((a, b) => a.d - b.d);
  if (pts.length < 2) return pts[0]?.iv;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i - 1].d <= target && pts[i].d >= target) {
      const w = (target - pts[i - 1].d) / (pts[i].d - pts[i - 1].d || 1);
      return pts[i - 1].iv + w * (pts[i].iv - pts[i - 1].iv);
    }
  }
  return undefined;
}

function atmIvOf(calls: readonly UsContract[], puts: readonly UsContract[], F: number): number | undefined {
  const at = (cs: readonly UsContract[]) => {
    const v = cs.filter((c) => c.iv !== undefined);
    let lo: UsContract | undefined;
    let hi: UsContract | undefined;
    for (const c of v) {
      if (c.strike <= F && (!lo || c.strike > lo.strike)) lo = c;
      if (c.strike >= F && (!hi || c.strike < hi.strike)) hi = c;
    }
    if (lo && hi && hi.strike !== lo.strike) return lo.iv! + ((F - lo.strike) / (hi.strike - lo.strike)) * (hi.iv! - lo.iv!);
    return (lo ?? hi)?.iv;
  };
  const c = at(calls);
  const p = at(puts);
  return c !== undefined && p !== undefined ? (c + p) / 2 : (c ?? p);
}

/** Term structure / skew row for every expiry of the chain. */
export function expiryVols(chain: UsChain, now = chain.asOf): ExpiryVol[] {
  const S = chain.spot;
  return chain.expiries.map((e) => {
    const calls = ofExpiry(chain, e, 'call');
    const puts = ofExpiry(chain, e, 'put');
    const T = yearsBetween(now, calls[0]?.expiry ?? puts[0]?.expiry ?? now);
    const F = S * Math.exp((chain.r - chain.q) * T);
    const atmIv = atmIvOf(calls, puts, F);
    // Straddle at the strike nearest spot with both sides quoted.
    let best: { k: number; px: number } | undefined;
    for (const c of calls) {
      const p = puts.find((x) => x.strike === c.strike);
      if (!p || !(c.mark > 0) || !(p.mark > 0)) continue;
      if (!best || Math.abs(c.strike - S) < Math.abs(best.k - S)) best = { k: c.strike, px: c.mark + p.mark };
    }
    const put25 = ivNearDelta(puts, 0.25);
    const call25 = ivNearDelta(calls, 0.25);
    return {
      expDate: e,
      dte: dteOf(e, now),
      atmIv,
      straddle: best?.px,
      emStraddle: best?.px,
      emIv: atmIv !== undefined ? expectedMove(S, atmIv, T) : undefined,
      put25,
      call25,
      rr25: put25 !== undefined && call25 !== undefined ? call25 - put25 : undefined,
      fly25: put25 !== undefined && call25 !== undefined && atmIv !== undefined ? (put25 + call25) / 2 - atmIv : undefined,
      callOi: calls.reduce((a, c) => a + c.oi, 0),
      putOi: puts.reduce((a, c) => a + c.oi, 0),
      callVol: calls.reduce((a, c) => a + c.volume, 0),
      putVol: puts.reduce((a, c) => a + c.volume, 0),
    };
  });
}

/** Constant-maturity ATM IV at `days` (linear in total variance σ²T between the bracketing expiries; flat outside). */
export function ivAtDays(rows: readonly ExpiryVol[], days: number): number | undefined {
  const pts = rows.filter((r) => r.atmIv !== undefined && r.dte > 0.5).map((r) => ({ t: r.dte, v: r.atmIv! }));
  if (!pts.length) return undefined;
  if (days <= pts[0].t) return pts[0].v;
  const last = pts[pts.length - 1];
  if (days >= last.t) return last.v;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (days >= a.t && days <= b.t) {
      const w = (days - a.t) / (b.t - a.t);
      const tv = a.v * a.v * a.t + w * (b.v * b.v * b.t - a.v * a.v * a.t);
      return Math.sqrt(Math.max(0, tv) / days);
    }
  }
  return undefined;
}

/** IV rank = (now − min)/(max − min) and percentile = share of days below now, both 0–100. */
export function ivRank(history: readonly number[], current: number): { rank: number; percentile: number; min: number; max: number } | undefined {
  const h = history.filter((x) => Number.isFinite(x) && x > 0);
  if (h.length < 2 || !(current > 0)) return undefined;
  const min = Math.min(...h, current);
  const max = Math.max(...h, current);
  const rank = max > min ? ((current - min) / (max - min)) * 100 : 50;
  const percentile = (h.filter((x) => x < current).length / h.length) * 100;
  return { rank, percentile, min, max };
}

/** Term-structure shape: contango (back > front, calm) or backwardation (front > back, stress). */
export function termShape(rows: readonly ExpiryVol[]): 'contango' | 'backwardation' | 'flat' | undefined {
  const front = ivAtDays(rows, 7);
  const back = ivAtDays(rows, 60);
  if (front === undefined || back === undefined) return undefined;
  if (front > back * 1.03) return 'backwardation';
  if (back > front * 1.03) return 'contango';
  return 'flat';
}

/** Smile points of one expiry: OTM side only (puts below the forward, calls above), the market convention. */
export function smile(chain: UsChain, expDate: string): Array<{ strike: number; iv: number; right: 'call' | 'put' }> {
  const S = chain.spot;
  return ofExpiry(chain, expDate)
    .filter((c) => (c.ivs ?? c.iv) !== undefined && c.iv !== undefined && (c.right === 'put' ? c.strike <= S : c.strike >= S))
    .map((c) => ({ strike: c.strike, iv: c.ivs ?? c.iv!, right: c.right }));
}

/**
 * K → IV for one expiry: linear interpolation in strike over the OTM smile (puts below spot, calls above),
 * flat beyond the last quoted strikes. Undefined when the expiry has fewer than two usable IVs.
 */
export function ivInterpolator(chain: UsChain, expDate: string): ((K: number) => number) | undefined {
  const pts = smile(chain, expDate).sort((a, b) => a.strike - b.strike);
  if (pts.length < 2) return undefined;
  const ks = pts.map((p) => p.strike);
  const vs = pts.map((p) => p.iv);
  return (K: number) => {
    if (K <= ks[0]) return vs[0];
    if (K >= ks[ks.length - 1]) return vs[vs.length - 1];
    let lo = 0;
    let hi = ks.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (ks[m] <= K) lo = m;
      else hi = m;
    }
    const w = (K - ks[lo]) / (ks[hi] - ks[lo] || 1);
    return vs[lo] + w * (vs[hi] - vs[lo]);
  };
}
