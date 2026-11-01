/**
 * Structure & sessions part of the profile pack — pure computations on FootprintBar[] (no DOM).
 * Original implementation from public functional descriptions only:
 *  - Darvas boxes (box top / bottom confirmed after N bars, breakouts, current box extension);
 *  - Time-range Fibonacci (retracement + extension levels of a daily local-time window, auto reset);
 *  - Failed auctions FA / FAE at swing extremes;
 *  - Untested session highs / lows (NY, London/overnight, Asia) projected until traded through.
 * All detectors are causal: an object exists only from the bar on which it became known (`confirmIdx`).
 */
import { parseHHMM } from '../core/session';
import type { FootprintBar } from '../core/types';
import { addDays, pivots, windowRanges, zonedTs } from './marketplaceSuite';

const fix = (v: number) => Number(v.toFixed(10));

// ───────────────────────────────────────── Darvas box ─────────────────────────────────────────

export interface DarvasConfig {
  /** Bars without a new high (top) / new low (bottom) needed to confirm a box edge. */
  confirm: number;
  /** Breakout on a close beyond the edge, or on any trade beyond it. */
  breakMode: 'close' | 'touch';
  /** Boxes kept (most recent). */
  maxBoxes: number;
}

export const DEFAULT_DARVAS: DarvasConfig = { confirm: 3, breakMode: 'close', maxBoxes: 30 };

export interface DarvasBox {
  topIdx: number;
  top: number;
  topConfirmIdx: number;
  bottom?: number;
  bottomIdx?: number;
  bottomConfirmIdx?: number;
  startTs: number;
  /** 'top' = top confirmed, bottom pending; 'active' = complete, unbroken; 'broken' = breached. */
  state: 'top' | 'active' | 'broken';
  breakDir?: 'up' | 'down';
  breakIdx?: number;
  breakTs?: number;
  breakPrice?: number;
}

export interface DarvasResult {
  boxes: DarvasBox[];
  trend: 'long' | 'short' | 'none';
  /** The box being built or the active (unbroken) box. */
  current?: DarvasBox;
}

/**
 * State machine:
 *  1. seek top: the candidate is the highest high since the search started; it is confirmed once `confirm`
 *     consecutive bars fail to exceed it;
 *  2. seek bottom: candidate = lowest low after the top bar; confirmed once `confirm` bars fail to undercut it.
 *     A trade above the top before that restarts step 1 from that bar (box abandoned);
 *  3. active: a close (or trade, breakMode 'touch') above the top = breakout up (trend long), below the bottom
 *     = breakdown (trend short). The search restarts at the breakout bar.
 */
export function darvasBoxes(bars: readonly FootprintBar[], cfg: DarvasConfig): DarvasResult {
  const N = Math.max(1, Math.round(cfg.confirm));
  const boxes: DarvasBox[] = [];
  let trend: DarvasResult['trend'] = 'none';
  if (!bars.length) return { boxes, trend };
  type St = 'seekTop' | 'seekBottom' | 'active';
  let st: St = 'seekTop';
  let cand = bars[0].high;
  let candIdx = 0;
  let count = 0;
  let box: DarvasBox | undefined;
  const startTop = (j: number) => {
    st = 'seekTop';
    cand = bars[j].high;
    candIdx = j;
    count = 0;
    box = undefined;
  };
  for (let j = 1; j < bars.length; j++) {
    const b = bars[j];
    if (st === 'seekTop') {
      if (b.high > cand) (cand = b.high), (candIdx = j), (count = 0);
      else if (++count >= N) {
        box = { topIdx: candIdx, top: cand, topConfirmIdx: j, startTs: bars[candIdx].start, state: 'top' };
        boxes.push(box);
        // Bottom candidate from the bars that confirmed the top.
        let lo = Infinity;
        let loIdx = candIdx + 1;
        for (let k = candIdx + 1; k <= j; k++) if (bars[k].low < lo) (lo = bars[k].low), (loIdx = k);
        cand = lo;
        candIdx = loIdx;
        count = j - loIdx;
        st = 'seekBottom';
        if (count >= N) {
          Object.assign(box, { bottom: cand, bottomIdx: candIdx, bottomConfirmIdx: j, state: 'active' });
          st = 'active';
        }
      }
      continue;
    }
    if (st === 'seekBottom' && box) {
      if (b.high > box.top) {
        boxes.pop();
        startTop(j);
        continue;
      }
      if (b.low < cand) (cand = b.low), (candIdx = j), (count = 0);
      else if (++count >= N) {
        Object.assign(box, { bottom: cand, bottomIdx: candIdx, bottomConfirmIdx: j, state: 'active' });
        st = 'active';
      }
      continue;
    }
    if (st === 'active' && box && box.bottom !== undefined) {
      const up = cfg.breakMode === 'close' ? b.close > box.top : b.high > box.top;
      const dn = cfg.breakMode === 'close' ? b.close < box.bottom : b.low < box.bottom;
      if (up || dn) {
        Object.assign(box, { state: 'broken', breakDir: up ? 'up' : 'down', breakIdx: j, breakTs: b.start, breakPrice: up ? box.top : box.bottom });
        trend = up ? 'long' : 'short';
        startTop(j);
      }
    }
  }
  const kept = boxes.slice(-Math.max(1, cfg.maxBoxes));
  const last = kept[kept.length - 1];
  return { boxes: kept, trend, current: last && last.state !== 'broken' ? last : undefined };
}

// ───────────────────────────────────────── Time-range Fibonacci ─────────────────────────────────────────

export interface RangeFibConfig {
  tz: string;
  start: string;
  end: string;
  /** Retracement ratios (0 = range high for an up-swing, 1 = range low). */
  levels: number[];
  /** Extension ratios in the same convention (< 0 beyond the swing end, > 1 beyond the swing start). */
  ext: number[];
  /** 'auto': up-swing when the range low printed before the high. */
  dir: 'auto' | 'up' | 'down';
  /** Days shown. */
  days: number;
}

export const DEFAULT_FIB: RangeFibConfig = {
  tz: 'America/New_York',
  start: '00:00',
  end: '09:30',
  levels: [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1],
  ext: [-0.272, -0.618, 1.272, 1.618],
  dir: 'auto',
  days: 3,
};

export interface FibLevel {
  r: number;
  price: number;
  ext: boolean;
}

export interface RangeFib {
  key: string;
  startTs: number;
  endTs: number;
  /** Next occurrence's start (the day's levels stop here — daily reset). */
  dayEndTs: number;
  high: number;
  low: number;
  up: boolean;
  /** The window has ended (levels fixed). */
  done: boolean;
  levels: FibLevel[];
}

/** price(r) = end − r·(end − start) of the swing: up-swing → high − r·R, down-swing → low + r·R. */
export function fibPrice(high: number, low: number, up: boolean, r: number): number {
  const R = high - low;
  return fix(up ? high - r * R : low + r * R);
}

export function timeRangeFib(bars: readonly FootprintBar[], cfg: RangeFibConfig, nowTs: number): RangeFib[] {
  return windowRanges(bars, cfg.tz, cfg.start, cfg.end, nowTs)
    .slice(-Math.max(1, cfg.days))
    .map((r) => {
      const up = cfg.dir === 'up' ? true : cfg.dir === 'down' ? false : r.lowIdx <= r.highIdx;
      const levels: FibLevel[] = [...cfg.levels.map((x) => ({ r: x, ext: false })), ...cfg.ext.map((x) => ({ r: x, ext: true }))].map((l) => ({ ...l, price: fibPrice(r.high, r.low, up, l.r) }));
      return { key: r.key, startTs: r.startTs, endTs: r.endTs, dayEndTs: zonedTs(addDays(r.key, 1), parseHHMM(cfg.start), cfg.tz), high: r.high, low: r.low, up, done: r.done, levels };
    });
}

// ───────────────────────────────────────── Failed auction (FA / FAE) ─────────────────────────────────────────

export interface FailedAuctionConfig {
  /** Swing strength (bars each side) of the reference highs / lows. */
  pivot: number;
  /** Bars after the probe that must not exceed its extreme (no follow-through). */
  confirm: number;
}

export const DEFAULT_FA: FailedAuctionConfig = { pivot: 3, confirm: 2 };

export interface FailedAuction {
  i: number;
  ts: number;
  side: 'high' | 'low';
  kind: 'FA' | 'FAE';
  /** The failed extreme (probe high / low). */
  price: number;
  /** The level that was probed (prior swing extreme, or the previous FA extreme for an FAE). */
  ref: number;
  confirmIdx: number;
}

/**
 * FA at a high: a bar trades above the latest confirmed swing high but closes back below it, and the next
 * `confirm` bars do not exceed the probe's high (no follow-through). The swing high is consumed; a close above
 * it without failing = accepted breakout (consumed, no mark).
 * FAE: a later bar extends above an active FA extreme, closes back below it and again finds no follow-through;
 * the FA extreme moves to the new probe. A close above the active FA extreme cancels it. Mirror for lows.
 */
export function failedAuctions(bars: readonly FootprintBar[], cfg: FailedAuctionConfig): FailedAuction[] {
  const k = Math.max(1, Math.round(cfg.pivot));
  const c = Math.max(1, Math.round(cfg.confirm));
  const byConfirm = new Map<number, ReturnType<typeof pivots>>();
  for (const p of pivots(bars, k)) {
    const at = p.i + k;
    if (!byConfirm.has(at)) byConfirm.set(at, []);
    byConfirm.get(at)!.push(p);
  }
  const out: FailedAuction[] = [];
  let refHigh: number | undefined;
  let refLow: number | undefined;
  let faHigh: number | undefined;
  let faLow: number | undefined;
  /** Bars of the active FA/FAE probes: their own swing pivots are not new references. */
  let faHighIdx = -1;
  let faLowIdx = -1;
  const noFollow = (j: number, side: 'high' | 'low') => {
    if (j + c >= bars.length) return undefined; // not decidable yet
    for (let q = j + 1; q <= j + c; q++) if (side === 'high' ? bars[q].high > bars[j].high : bars[q].low < bars[j].low) return false;
    return true;
  };
  for (let j = 0; j < bars.length; j++) {
    for (const p of byConfirm.get(j) ?? []) {
      if (p.kind === 'high') {
        if (p.i !== faHighIdx) refHigh = p.price;
      } else if (p.i !== faLowIdx) refLow = p.price;
    }
    const b = bars[j];
    // ── highs ──
    if (faHigh !== undefined && b.close > faHigh) faHigh = undefined;
    if (refHigh !== undefined && b.high > refHigh) {
      if (b.close < refHigh) {
        const nf = noFollow(j, 'high');
        if (nf) {
          out.push({ i: j, ts: b.start, side: 'high', kind: 'FA', price: b.high, ref: refHigh, confirmIdx: j + c });
          faHigh = b.high;
          faHighIdx = j;
          refHigh = undefined;
        }
      } else refHigh = undefined;
    } else if (faHigh !== undefined && b.high > faHigh && b.close < faHigh && noFollow(j, 'high')) {
      out.push({ i: j, ts: b.start, side: 'high', kind: 'FAE', price: b.high, ref: faHigh, confirmIdx: j + c });
      faHigh = b.high;
      faHighIdx = j;
    }
    // ── lows ──
    if (faLow !== undefined && b.close < faLow) faLow = undefined;
    if (refLow !== undefined && b.low < refLow) {
      if (b.close > refLow) {
        const nf = noFollow(j, 'low');
        if (nf) {
          out.push({ i: j, ts: b.start, side: 'low', kind: 'FA', price: b.low, ref: refLow, confirmIdx: j + c });
          faLow = b.low;
          faLowIdx = j;
          refLow = undefined;
        }
      } else refLow = undefined;
    } else if (faLow !== undefined && b.low < faLow && b.close > faLow && noFollow(j, 'low')) {
      out.push({ i: j, ts: b.start, side: 'low', kind: 'FAE', price: b.low, ref: faLow, confirmIdx: j + c });
      faLow = b.low;
      faLowIdx = j;
    }
  }
  return out;
}

// ───────────────────────────────────────── Untested session levels ─────────────────────────────────────────

export interface UntestedSessionDef {
  id: string;
  label: string;
  tz: string;
  start: string;
  end: string;
  color: string;
  on: boolean;
}

export const DEFAULT_UNTESTED: UntestedSessionDef[] = [
  { id: 'ny', label: 'NY', tz: 'America/New_York', start: '09:30', end: '16:00', color: '#ffa726', on: true },
  { id: 'ldn', label: 'LDN/ON', tz: 'America/New_York', start: '03:00', end: '09:30', color: '#42a5f5', on: true },
  { id: 'asia', label: 'Asia', tz: 'America/New_York', start: '18:00', end: '03:00', color: '#ab47bc', on: true },
];

export interface SessionLevel {
  sid: string;
  label: string;
  color: string;
  key: string;
  side: 'high' | 'low';
  price: number;
  /** Session end (the line starts here). */
  fromTs: number;
  /** First later bar trading at / through the level (undefined = untested). */
  testedTs?: number;
}

/** Highs / lows of the last `lookback` finished occurrences of each session, with their first retest. */
export function untestedSessionLevels(bars: readonly FootprintBar[], sessions: readonly UntestedSessionDef[], lookback: number, nowTs: number): SessionLevel[] {
  const out: SessionLevel[] = [];
  for (const s of sessions) {
    if (!s.on) continue;
    const rs = windowRanges(bars, s.tz, s.start, s.end, nowTs).filter((r) => r.done);
    for (const r of rs.slice(-Math.max(1, lookback))) {
      const hi: SessionLevel = { sid: s.id, label: s.label, color: s.color, key: r.key, side: 'high', price: r.high, fromTs: r.endTs };
      const lo: SessionLevel = { ...hi, side: 'low', price: r.low };
      for (let j = r.lastIdx + 1; j < bars.length && (hi.testedTs === undefined || lo.testedTs === undefined); j++) {
        const b = bars[j];
        if (b.start < r.endTs) continue;
        if (hi.testedTs === undefined && b.high >= r.high) hi.testedTs = b.start;
        if (lo.testedTs === undefined && b.low <= r.low) lo.testedTs = b.start;
      }
      out.push(hi, lo);
    }
  }
  return out;
}
