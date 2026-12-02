/**
 * VWAP + Session Profile engine (pure, DOM-free). Chart layer: src/ui/vwapProfileMount.ts.
 *
 *  - Session-anchored VWAP of hlc3 with one ± mult·σ band (volume-weighted variance, reset each session),
 *    from the library's `sessionVwap` so it matches the standard VWAP indicator exactly.
 *  - Volume profile of the current and the previous session: footprint volume-at-price where the bar has it,
 *    otherwise the bar's volume spread evenly over its high–low rows. POC / VAH / VAL come from the core
 *    `valueArea` (CBOT method: expand from the POC towards the heavier side until `pct` of the volume).
 *
 * Sessions: the feed's trading day (the app's tz + session start), the UTC day, CME Globex (17:00 CT), US RTH
 * (09:30–16:00 ET, bars outside belong to no session) or a custom tz / start / length.
 */
import type { LevelVolume } from '../core/types';
import { sessionKey, inWindow, type SessionConfig } from '../core/session';
import { VolumeProfile, valueArea } from '../core/volumeProfile';
import { ema, sessionVwap } from './library';

export type VpSessionMode = 'feed' | 'utc' | 'cme' | 'rth' | 'custom';
export const VP_SESSION_MODES: ReadonlyArray<{
  id: VpSessionMode;
  label: string;
}> = [
  { id: 'feed', label: 'Trading day (feed session)' },
  { id: 'utc', label: 'UTC day' },
  { id: 'cme', label: 'CME Globex (17:00 CT)' },
  { id: 'rth', label: 'US RTH (09:30–16:00 ET)' },
  { id: 'custom', label: 'Custom' },
];

/** A session window: starts at local `start` in `tz` and lasts `minutes` (≥ 1440 = the whole day, no gaps). */
export interface VpSessionSpec {
  tz: string;
  start: string;
  minutes: number;
}

export interface VpCustomSession {
  tz: string;
  start: string;
  /** Length in hours (24 = full day). */
  hours: number;
}

export function vpSessionSpec(mode: VpSessionMode, feed: SessionConfig, custom: VpCustomSession): VpSessionSpec {
  switch (mode) {
    case 'utc':
      return { tz: 'UTC', start: '00:00', minutes: 1440 };
    case 'cme':
      return { tz: 'America/Chicago', start: '17:00', minutes: 1440 };
    case 'rth':
      return { tz: 'America/New_York', start: '09:30', minutes: 390 };
    case 'custom': {
      const ok = /^\d{1,2}:\d{2}$/.test(custom.start);
      const h = Number.isFinite(custom.hours) && custom.hours > 0 ? Math.min(24, custom.hours) : 24;
      return {
        tz: custom.tz || 'UTC',
        start: ok ? custom.start : '00:00',
        minutes: Math.round(h * 60),
      };
    }
    default:
      return {
        tz: feed.tz || 'UTC',
        start: feed.sessionStart || '00:00',
        minutes: 1440,
      };
  }
}

const idCache = new Map<string, string | undefined>();

/** Session id per bar open time (undefined = outside the session window). */
export function vpSessionIds(times: readonly number[], spec: VpSessionSpec): Array<string | undefined> {
  const cfg: SessionConfig = { tz: spec.tz, sessionStart: spec.start };
  const full = spec.minutes >= 1440;
  const pre = `${spec.tz}|${spec.start}|${spec.minutes}|`;
  if (idCache.size > 300_000) idCache.clear();
  return times.map((t) => {
    // Bars inside one minute share the answer (Intl formatting is the slow part); kept across calls for live redraws.
    const m = pre + Math.floor(t / 60_000);
    if (idCache.has(m)) return idCache.get(m);
    let id: string | undefined;
    try {
      id = full || inWindow(t, spec.tz, spec.start, spec.minutes) ? sessionKey(t, cfg) : undefined;
    } catch {
      id = undefined; // bad custom time zone
    }
    idCache.set(m, id);
    return id;
  });
}

/** The bar fields the engine reads (a FootprintBar fits). */
export interface VpBar {
  start: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Row (price / rowSize) → volume. Empty / missing = no footprint: the bar volume is spread over high–low. */
  levels?: ReadonlyMap<number, LevelVolume>;
}

/**
 * Volume profile of `bars` on bins of `rowsPerBin` rows (bin = floor(row / rowsPerBin)).
 * Footprint levels are used as they are; a bar without them spreads its volume evenly over the rows
 * between its low and high (half bid, half ask).
 */
export function sessionProfile(bars: readonly VpBar[], rowSize: number, rowsPerBin = 1): VolumeProfile {
  const k = Math.max(1, Math.floor(rowsPerBin));
  const p = new VolumeProfile();
  for (const b of bars) {
    if (b.levels && b.levels.size > 0) {
      for (const [row, l] of b.levels) p.addLevel(Math.floor(row / k), l.bid, l.ask);
      continue;
    }
    const v = b.volume;
    if (!(v > 0) || !Number.isFinite(b.high) || !Number.isFinite(b.low)) continue;
    const r0 = Math.round(Math.min(b.low, b.high) / rowSize);
    const r1 = Math.round(Math.max(b.low, b.high) / rowSize);
    const n = r1 - r0 + 1;
    const b0 = Math.floor(r0 / k);
    const b1 = Math.floor(r1 / k);
    for (let bin = b0; bin <= b1; bin++) {
      const rows = Math.min(r1, bin * k + k - 1) - Math.max(r0, bin * k) + 1;
      const share = (v * rows) / n;
      p.addLevel(bin, share / 2, share / 2);
    }
  }
  return p;
}

export interface VpLevels {
  poc: number;
  vah: number;
  val: number;
  total: number;
  /** Fraction of the volume inside VAL–VAH. */
  enclosed: number;
}

/**
 * POC / VAH / VAL prices of a profile built by `sessionProfile` (bins of `rowsPerBin` rows):
 * POC = the middle of its bin, VAH = the top row of its bin, VAL = the bottom row of its bin.
 */
export function profileLevels(profile: VolumeProfile, rowSize: number, rowsPerBin = 1, pct = 0.7): VpLevels | undefined {
  const va = valueArea(profile, Math.min(1, Math.max(0.01, pct)));
  if (!va) return undefined;
  const k = Math.max(1, Math.floor(rowsPerBin));
  const price = (row: number) => Number((row * rowSize).toPrecision(12));
  return {
    poc: price(va.poc * k + (k - 1) / 2),
    vah: price(va.vah * k + k - 1),
    val: price(va.val * k),
    total: profile.total,
    enclosed: va.enclosed,
  };
}

export interface VwapProfileParams {
  /** Band = VWAP ± mult·σ. */
  mult: number;
  /** Value area, % of the session volume. */
  valueAreaPct: number;
  /** Feed rows per profile row. */
  rowsPerBin: number;
}
export const VWAP_PROFILE_DEFAULTS: VwapProfileParams = {
  mult: 1,
  valueAreaPct: 70,
  rowsPerBin: 1,
};

export interface VpSession {
  id: string;
  /** First / last bar index of the session in the input. */
  i0: number;
  i1: number;
  levels?: VpLevels;
  /** The loaded history starts inside this session: its profile may be incomplete. */
  partial: boolean;
}

export interface VwapProfileResult {
  ids: Array<string | undefined>;
  vwap: number[];
  upper: number[];
  lower: number[];
  sd: number[];
  /** Latest session with bars (the live one while it is open). */
  current?: VpSession;
  previous?: VpSession;
  /** True when the newest bar is inside `current` (false e.g. after the RTH close). */
  live: boolean;
}

/**
 * EMA of the close on the chart timeframe (the library's ta.ema: the first value is the SMA of the first `len` closes,
 * NaN before; not reset by sessions). A period below 1 gives an all-NaN line.
 */
export function vpEma(bars: ReadonlyArray<{ close: number }>, len: number): number[] {
  const n = Math.floor(len);
  if (!(n >= 1)) return bars.map(() => NaN);
  return ema(
    bars.map((b) => b.close),
    n,
  );
}

export function runVwapProfile(bars: readonly VpBar[], spec: VpSessionSpec, rowSize: number, p: VwapProfileParams = VWAP_PROFILE_DEFAULTS): VwapProfileResult {
  const ids = vpSessionIds(
    bars.map((b) => b.start),
    spec,
  );
  const vw = sessionVwap(
    bars.map((b) => (b.high + b.low + b.close) / 3),
    bars.map((b) => b.volume),
    ids,
    p.mult,
  );
  // The last two sessions, newest first.
  const sess: VpSession[] = [];
  for (let i = bars.length - 1; i >= 0; i--) {
    const id = ids[i];
    if (id === undefined) continue;
    const s = sess[sess.length - 1];
    if (s && s.id === id) s.i0 = i;
    else if (sess.length === 2) break;
    else sess.push({ id, i0: i, i1: i, partial: false });
  }
  const [current, previous] = sess;
  for (const s of sess) {
    s.partial = s.i0 === 0;
    s.levels = profileLevels(sessionProfile(bars.slice(s.i0, s.i1 + 1), rowSize, p.rowsPerBin), rowSize, p.rowsPerBin, p.valueAreaPct / 100);
  }
  return {
    ids,
    vwap: vw.vwap,
    upper: vw.upper,
    lower: vw.lower,
    sd: vw.sd,
    current,
    previous,
    live: !!current && current.i1 === bars.length - 1,
  };
}

// ── 1:1 RR box: only the best rejection setups at stacked levels ─────────────

/**
 * How a box is entered:
 *  - 'limit' (default, the volume-profile retest): price has been on the far side of a level and comes back to it; a
 *    limit order resting AT the level fills on the touch. Target = the next level in the trade's direction (front-run
 *    by `targetFrontRows`), stop = the same distance on the other side ÷ rr (a 1:1 box by default).
 *    E.g. long: buy limit at POC, TP just under VWAP above, SL mirrored under VAL; or buy the PD VAL retest, TP under
 *    PD POC.
 *  - 'rejection': a candle trades into stacked levels and closes back away from them; entry at that close.
 */
export type VpRrMode = 'limit' | 'rejection';
export const VP_RR_MODES: ReadonlyArray<{ id: VpRrMode; label: string }> = [
  { id: 'limit', label: 'Limit at the level (retest → next level)' },
  { id: 'rejection', label: 'Rejection candle close' },
];

export interface VpRrParams {
  mode: VpRrMode;
  /** Reward : risk (1 = 1:1). */
  rr: number;
  /** Limit mode: the target sits this many rows in front of the next level. */
  targetFrontRows: number;
  /** Limit mode: smallest distance to the target, in rows (no tiny boxes). */
  minRewardRows: number;
  /** Limit mode: smallest stop, in × the average candle range (ATR 14 of closed bars; 0 = off): a box tighter than
   *  one candle's noise is stopped by the fill candle itself. */
  minRiskAtr: number;
  /** Stop beyond the rejection wick, in feed rows. */
  stopRows: number;
  /** Levels within this many rows count as one stacked zone. */
  tolRows: number;
  /** Independent sources that must stack at the rejected price (2 = only A+ confluence). Sources: the session value
   *  area (VAH/VAL/POC), the previous session (pVAH/pVAL/pPOC), VWAP, the σ band; each counts once. */
  minConfluence: number;
  /** Largest stop distance, in σ of the VWAP band (0 = no limit): skips the wide, late entries. */
  maxRiskSd: number;
  /** Skip the trade when any level sits between the entry and the target. */
  requireRoom: boolean;
  /** Bars into the session before the session's own value area is trusted. */
  minSessionBars: number;
  /** Sides taken. */
  longs: boolean;
  shorts: boolean;
  /** Level groups used. */
  useVa: boolean;
  usePrev: boolean;
  useVwap: boolean;
  useBands: boolean;
}
export const VP_RR_DEFAULTS: VpRrParams = {
  mode: 'limit',
  rr: 1,
  targetFrontRows: 1,
  minRewardRows: 4,
  minRiskAtr: 1,
  stopRows: 2,
  tolRows: 2,
  minConfluence: 1,
  maxRiskSd: 1,
  requireRoom: true,
  minSessionBars: 6,
  longs: true,
  shorts: true,
  useVa: true,
  usePrev: true,
  useVwap: true,
  useBands: true,
};

export type RrOutcome = 'open' | 'win' | 'loss';
export interface RrBox {
  dir: 1 | -1;
  /** Index of the entry bar (limit: the bar that touched the level; rejection: entry at its close). */
  i: number;
  /** How it was entered. */
  kind?: VpRrMode;
  /** Limit mode: the level the target sits in front of. */
  targetLevel?: string;
  entry: number;
  stop: number;
  target: number;
  /** Names of the stacked levels ("VAL", "−σ", "pPOC"). */
  levels: string[];
  /** Index of the bar that hit the stop / target (the last bar while open). */
  end: number;
  outcome: RrOutcome;
}

export interface RrBar extends VpBar {
  open: number;
}

interface NamedLevel {
  name: string;
  price: number;
  /** Independent source: levels of one source stacked together count once. */
  src: 'va' | 'prev' | 'vwap' | 'band';
}

/**
 * Walks the latest sessions bar by bar (no look-ahead: each session's value area and the VWAP band are taken as
 * of the bar's close, the previous session's levels are final) and returns the best rejection setups:
 *  - long: a candle opens and closes above a level, trades down into it (low ≤ level + tol) and closes up;
 *    short: the mirror. At least `minConfluence` levels must stack within `tolRows` of the rejected price.
 *  - entry = the close, stop = beyond the wick (and the stacked levels) by `stopRows`, target = entry ± rr·risk.
 *  - with `requireRoom`, no other level may sit between the entry and the target.
 * One box at a time: a new setup is only taken after the last one hit its stop or target. Outcomes are decided
 * on the following closed bars (stop first when one bar touches both). Only bars with index < `closedCount`
 * are read.
 */
export function rrScan(
  bars: readonly RrBar[],
  res: Pick<VwapProfileResult, 'ids' | 'vwap' | 'upper' | 'lower'> & { sd?: readonly number[] },
  rowSize: number,
  vp: VwapProfileParams,
  p: VpRrParams = VP_RR_DEFAULTS,
  closedCount = bars.length,
  sessions = 2,
): { boxes: RrBox[]; check?: [RrSideCheck, RrSideCheck] } {
  const { ids } = res;
  let last: { i: number; lv: NamedLevel[]; maxRisk: number; minRisk: number; busy: boolean } | undefined;
  /** Limit mode: the levels as of the previous bar's close (the orders resting while the next bar trades). */
  let prevCtx: { id: string; i: number; lv: NamedLevel[]; maxRisk: number; minRisk: number; close: number } | undefined;
  /** Ranges of the latest 14 evaluated closed bars (ATR for the smallest stop). */
  const rng: number[] = [];
  let rngSum = 0;
  const limit = p.mode !== 'rejection';
  const n = Math.min(closedCount, bars.length);
  // Session starts, newest first; one extra older session supplies the first evaluated session's "previous" levels.
  const starts: number[] = [];
  for (let i = n - 1; i >= 0; i--) {
    if (ids[i] === undefined) continue;
    if (starts.length === 0 || ids[i] !== ids[starts[starts.length - 1]]) {
      if (starts.length === sessions + 1) break;
      starts.push(i);
    } else starts[starts.length - 1] = i;
  }
  if (!starts.length) return { boxes: [] };
  const from = starts[starts.length - 1];
  const evalFrom = starts[Math.min(starts.length, sessions) - 1];
  const tol = Math.max(0, p.tolRows) * rowSize;
  const buf = Math.max(0, p.stopRows) * rowSize;
  const pct = vp.valueAreaPct / 100;
  const out: RrBox[] = [];
  let prof: VolumeProfile | undefined;
  let curId: string | undefined;
  let prevLv: VpLevels | undefined;
  let nIn = 0;
  let busyUntil = -1;
  for (let i = from; i < n; i++) {
    const id = ids[i];
    if (id === undefined) continue;
    if (id !== curId) {
      prevLv = prof ? profileLevels(prof, rowSize, vp.rowsPerBin, pct) : undefined;
      prof = new VolumeProfile();
      curId = id;
      nIn = 0;
    }
    for (const [row, l] of sessionProfile([bars[i]], rowSize, vp.rowsPerBin).rows) prof!.addLevel(row, l.bid, l.ask);
    nIn++;
    const isLast = i === n - 1;
    const busy = i <= busyUntil;
    if (i < evalFrom || (!limit && busy && !isLast)) continue;
    const lv: NamedLevel[] = [];
    if (p.useVa && nIn >= p.minSessionBars) {
      const cur = profileLevels(prof!, rowSize, vp.rowsPerBin, pct);
      if (cur) lv.push({ name: 'VAH', price: cur.vah, src: 'va' }, { name: 'VAL', price: cur.val, src: 'va' }, { name: 'POC', price: cur.poc, src: 'va' });
    }
    if (p.usePrev && prevLv) lv.push({ name: 'pVAH', price: prevLv.vah, src: 'prev' }, { name: 'pVAL', price: prevLv.val, src: 'prev' }, { name: 'pPOC', price: prevLv.poc, src: 'prev' });
    if (p.useVwap && Number.isFinite(res.vwap[i])) lv.push({ name: 'VWAP', price: res.vwap[i], src: 'vwap' });
    if (p.useBands && Number.isFinite(res.upper[i]) && res.upper[i] > res.vwap[i]) {
      lv.push({ name: '+σ', price: res.upper[i], src: 'band' }, { name: '−σ', price: res.lower[i], src: 'band' });
    }
    const sd = res.sd?.[i];
    rng.push(bars[i].high - bars[i].low);
    rngSum += bars[i].high - bars[i].low;
    if (rng.length > 14) rngSum -= rng.shift()!;
    const minRisk = p.minRiskAtr > 0 && rng.length ? (p.minRiskAtr * rngSum) / rng.length : 0;
    const maxRisk = p.maxRiskSd > 0 && sd !== undefined && Number.isFinite(sd) && sd > 0 ? p.maxRiskSd * sd : Infinity;
    if (isLast) last = { i, lv, maxRisk, minRisk, busy };
    if (limit) {
      const before = prevCtx && prevCtx.id === id && prevCtx.i === i - 1 ? prevCtx : undefined;
      prevCtx = { id, i, lv, maxRisk, minRisk, close: bars[i].close };
      if (busy || !before?.lv.length) continue;
      const box = limitFill(before, bars[i], i, tol, p, rowSize);
      if (!box) continue;
      // The fill bar also reaching the stop counts as a loss (its path after the touch is unknown).
      if (box.dir === 1 ? bars[i].low <= box.stop : bars[i].high >= box.stop) {
        box.outcome = 'loss';
        box.end = i;
      } else resolveBox(box, bars, i + 1, n - 1);
      out.push(box);
      busyUntil = box.outcome === 'open' ? Infinity : box.end;
      continue;
    }
    if (busy || !lv.length) continue;
    const box = bestSetup(bars[i], i, lv, tol, buf, p, maxRisk);
    if (!box) continue;
    resolveBox(box, bars, i + 1, n - 1);
    out.push(box);
    busyUntil = box.outcome === 'open' ? Infinity : box.end;
  }
  const L = last;
  const check = L
    ? (([1, -1] as const).map((dir) =>
        limit ? limitCheck(bars[L.i].close, L.lv, dir, tol, p, L.maxRisk, L.busy, rowSize, L.minRisk) : sideCheck(bars[L.i], L.i, L.lv, dir, tol, buf, p, L.maxRisk, L.busy, rowSize),
      ) as [RrSideCheck, RrSideCheck])
    : undefined;
  return { boxes: out, check };
}

/** The 1:1 RR boxes of the latest `sessions` sessions (see rrScan). */
export function rrBoxes(
  bars: readonly RrBar[],
  res: Pick<VwapProfileResult, 'ids' | 'vwap' | 'upper' | 'lower'> & { sd?: readonly number[] },
  rowSize: number,
  vp: VwapProfileParams,
  p: VpRrParams = VP_RR_DEFAULTS,
  closedCount = bars.length,
  sessions = 2,
): RrBox[] {
  return rrScan(bars, res, rowSize, vp, p, closedCount, sessions).boxes;
}

// ── Rules: one evaluator for the boxes and the rules checker ─────────────────

export type RrRuleId = 'side' | 'free' | 'touch' | 'close' | 'conf' | 'risk' | 'room' | 'armed' | 'target' | 'zone';
export interface RrRule {
  id: RrRuleId;
  label: string;
  pass: boolean;
  detail: string;
}
export interface RrSideCheck {
  dir: 1 | -1;
  /** The level the check was made against (the best candidate), if any. */
  level?: string;
  rules: RrRule[];
  /** Every rule passes: an A+ setup on this bar (limit mode: the order to rest now). */
  ok: boolean;
  /** Limit mode: the resting order the rules were checked for. */
  plan?: { entry: number; stop: number; target: number; level: string; targetLevel: string };
}

interface Candidate {
  rules: RrRule[];
  box?: RrBox;
  conf: number;
  dist: number;
  level: string;
}

const RULE_LABEL: Record<RrRuleId, string> = {
  side: 'Side switched on',
  free: 'No box already open',
  touch: 'Wick into the level',
  close: 'Rejection close',
  conf: 'Stacked levels',
  risk: 'Stop size within limits',
  room: 'Clear path to target',
  armed: 'Price on the far side',
  target: 'Next level as target',
  zone: 'Stop beyond the level zone',
};

// ── Limit mode: the order resting at a level, target the next level, 1:1 stop ──

interface LimitPlan {
  rules: RrRule[];
  ok: boolean;
  entry: number;
  stop: number;
  target: number;
  stack: NamedLevel[];
  targetLevel?: NamedLevel;
}

function limitPlan(L: NamedLevel, lv: NamedLevel[], dir: 1 | -1, refClose: number, tol: number, p: VpRrParams, maxRisk: number, rowSize: number, minRisk = 0): LimitPlan {
  const d = decimals(rowSize);
  const f = (x: number) => x.toFixed(d);
  const rule = (id: RrRuleId, pass: boolean, detail: string): RrRule => ({ id, label: RULE_LABEL[id], pass, detail });
  const entry = L.price;
  const stack = lv.filter((o) => Math.abs(o.price - entry) <= tol);
  const srcs = new Set(stack.map((o) => o.src)).size;
  // The nearest level beyond the entry zone in the trade's direction.
  let next: NamedLevel | undefined;
  for (const o of lv) if ((o.price - entry) * dir > tol && (!next || (o.price - next.price) * dir < 0)) next = o;
  const target = next ? next.price - dir * Math.max(0, p.targetFrontRows) * rowSize : NaN;
  const reward = next ? (target - entry) * dir : 0;
  const risk = reward / Math.max(0.01, p.rr);
  const stop = entry - dir * risk;
  const edge = dir === 1 ? Math.min(...stack.map((o) => o.price)) : Math.max(...stack.map((o) => o.price));
  const minReward = Math.max(0, p.minRewardRows) * rowSize;
  const where = dir === 1 ? 'above' : 'below';
  const rules = [
    rule('armed', (refClose - entry) * dir > tol, `close ${f(refClose)} ${where} ${L.name} ${f(entry)}`),
    rule('conf', srcs >= p.minConfluence, `${srcs} / ${p.minConfluence} · ${[...new Set(stack.map((o) => o.name))].join(' + ')}`),
    rule('target', !!next && reward >= minReward && reward > 0, next ? `${next.name} ${f(next.price)} → TP ${f(target)} (${f(reward)})` : `no level ${dir === 1 ? 'above' : 'below'}`),
    rule('zone', !!next && (edge - stop) * dir > 0, next ? `SL ${f(stop)} ${dir === 1 ? 'under' : 'over'} ${f(edge)}` : '–'),
    rule(
      'risk',
      !!next && risk > 0 && risk >= minRisk && risk <= maxRisk,
      `risk ${f(Math.max(0, risk))}${minRisk > 0 ? ` ≥ ${f(minRisk)} (ATR)` : ''}${Number.isFinite(maxRisk) ? ` ≤ ${f(maxRisk)}` : ''}`,
    ),
  ];
  return { rules, ok: rules.every((r) => r.pass), entry, stop, target, stack, targetLevel: next };
}

/** The level a resting limit order fills at on bar `b` (the one nearest the open first), with its plan. */
function limitFill(before: { lv: NamedLevel[]; maxRisk: number; minRisk: number; close: number }, b: RrBar, i: number, tol: number, p: VpRrParams, rowSize: number): RrBox | undefined {
  const touched: Array<{ L: NamedLevel; dir: 1 | -1 }> = [];
  for (const L of before.lv) {
    if (p.longs && b.open > L.price && b.low <= L.price) touched.push({ L, dir: 1 });
    if (p.shorts && b.open < L.price && b.high >= L.price) touched.push({ L, dir: -1 });
  }
  touched.sort((a, c) => Math.abs(b.open - a.L.price) - Math.abs(b.open - c.L.price));
  for (const { L, dir } of touched) {
    const pl = limitPlan(L, before.lv, dir, before.close, tol, p, before.maxRisk, rowSize, before.minRisk);
    if (!pl.ok) continue;
    return {
      dir,
      i,
      kind: 'limit',
      entry: pl.entry,
      stop: pl.stop,
      target: pl.target,
      levels: [...new Set(pl.stack.map((o) => o.name))],
      targetLevel: pl.targetLevel?.name,
      end: i,
      outcome: 'open',
    };
  }
  return undefined;
}

/** Rules checker in limit mode: the order to rest now on this side (the nearest level that passes, else the nearest). */
function limitCheck(close: number, lv: NamedLevel[], dir: 1 | -1, tol: number, p: VpRrParams, maxRisk: number, busy: boolean, rowSize: number, minRisk = 0): RrSideCheck {
  const head: RrRule[] = [
    { id: 'side', label: RULE_LABEL.side, pass: dir === 1 ? p.longs : p.shorts, detail: dir === 1 ? 'Longs' : 'Shorts' },
    { id: 'free', label: RULE_LABEL.free, pass: !busy, detail: busy ? 'waiting for the open box' : 'ready' },
  ];
  const cands = lv.filter((o) => (close - o.price) * dir > tol).sort((a, b) => Math.abs(close - a.price) - Math.abs(close - b.price));
  const plans = cands.map((L) => ({ L, pl: limitPlan(L, lv, dir, close, tol, p, maxRisk, rowSize, minRisk) }));
  const pick = plans.find((x) => x.pl.ok) ?? plans[0];
  if (!pick) return { dir, rules: [...head, { id: 'armed', label: RULE_LABEL.armed, pass: false, detail: `no level ${dir === 1 ? 'below' : 'above'} the price` }], ok: false };
  const rules = [...head, ...pick.pl.rules];
  return {
    dir,
    level: pick.L.name,
    rules,
    ok: rules.every((r) => r.pass),
    plan: { entry: pick.pl.entry, stop: pick.pl.stop, target: pick.pl.target, level: pick.L.name, targetLevel: pick.pl.targetLevel?.name ?? '' },
  };
}

function candidate(b: RrBar, i: number, L: NamedLevel, lv: NamedLevel[], dir: 1 | -1, tol: number, buf: number, p: VpRrParams, maxRisk: number, d: number): Candidate {
  const f = (x: number) => x.toFixed(d);
  const rule = (id: RrRuleId, pass: boolean, detail: string): RrRule => ({ id, label: RULE_LABEL[id], pass, detail });
  const touch = dir === 1 ? b.low <= L.price + tol : b.high >= L.price - tol;
  const sideOk = dir === 1 ? b.open > L.price : b.open < L.price;
  const closeOk = dir === 1 ? b.close > b.open && b.close > L.price : b.close < b.open && b.close < L.price;
  const stack = lv.filter((o) => Math.abs(o.price - L.price) <= tol);
  const srcs = new Set(stack.map((s) => s.src)).size;
  const entry = b.close;
  // Every stacked level must be on the right side of the entry (support below a long, resistance above a short).
  const stackSide = stack.every((s) => (entry - s.price) * dir > 0);
  const stop = dir === 1 ? Math.min(b.low, ...stack.map((s) => s.price)) - buf : Math.max(b.high, ...stack.map((s) => s.price)) + buf;
  const risk = (entry - stop) * dir;
  const target = entry + dir * p.rr * Math.max(0, risk);
  const blocker = lv.find((o) => !stack.includes(o) && (o.price - entry) * dir > 0 && (target - o.price) * dir > 0);
  const names = [...new Set(stack.map((s) => s.name))];
  const rules = [
    rule('touch', touch && sideOk, `${dir === 1 ? 'low' : 'high'} ${f(dir === 1 ? b.low : b.high)} vs ${L.name} ${f(L.price)}${sideOk ? '' : ' · opened on the wrong side'}`),
    rule('close', closeOk && stackSide, `close ${f(b.close)} ${dir === 1 ? '>' : '<'} open ${f(b.open)}${stackSide ? '' : ' · back through the level'}`),
    rule('conf', srcs >= p.minConfluence, `${srcs} / ${p.minConfluence} · ${names.join(' + ')}`),
    rule('risk', risk > 0 && risk <= maxRisk, `stop ${f(Math.max(0, risk))}${Number.isFinite(maxRisk) ? ` ≤ ${f(maxRisk)}` : ''}`),
    rule('room', !p.requireRoom || !blocker, blocker ? `${blocker.name} ${f(blocker.price)} before ${f(target)}` : `clear to ${f(target)}`),
  ];
  const ok = rules.every((r) => r.pass);
  return {
    rules,
    box: ok ? { dir, i, entry, stop, target, levels: names, end: i, outcome: 'open' } : undefined,
    conf: srcs,
    dist: Math.abs((dir === 1 ? b.low : b.high) - L.price),
    level: L.name,
  };
}

const decimals = (rowSize: number) => Math.max(0, Math.min(8, -Math.floor(Math.log10(rowSize || 0.01))));

function bestSetup(b: RrBar, i: number, lv: NamedLevel[], tol: number, buf: number, p: VpRrParams, maxRisk = Infinity): RrBox | undefined {
  let best: Candidate | undefined;
  for (const dir of [1, -1] as const) {
    if (dir === 1 ? !p.longs : !p.shorts) continue;
    for (const L of lv) {
      const c = candidate(b, i, L, lv, dir, tol, buf, p, maxRisk, 2);
      if (!c.box) continue;
      if (!best || c.conf > best.conf || (c.conf === best.conf && c.dist < best.dist)) best = c;
    }
  }
  return best?.box;
}

/** Rules checker for one side on one bar: the candidate level with the most rules passing (then the nearest). */
function sideCheck(b: RrBar, i: number, lv: NamedLevel[], dir: 1 | -1, tol: number, buf: number, p: VpRrParams, maxRisk: number, busy: boolean, rowSize: number): RrSideCheck {
  const d = decimals(rowSize);
  const head: RrRule[] = [
    { id: 'side', label: RULE_LABEL.side, pass: dir === 1 ? p.longs : p.shorts, detail: dir === 1 ? 'Longs' : 'Shorts' },
    { id: 'free', label: RULE_LABEL.free, pass: !busy, detail: busy ? 'waiting for the open box' : 'ready' },
  ];
  let best: Candidate | undefined;
  for (const L of lv) {
    const c = candidate(b, i, L, lv, dir, tol, buf, p, maxRisk, d);
    const score = c.rules.filter((r) => r.pass).length;
    const bestScore = best ? best.rules.filter((r) => r.pass).length : -1;
    if (!best || score > bestScore || (score === bestScore && c.dist < best.dist)) best = c;
  }
  const rules = best ? [...head, ...best.rules] : [...head, { id: 'touch' as const, label: RULE_LABEL.touch, pass: false, detail: 'no level yet' }];
  return { dir, level: best?.level, rules, ok: rules.every((r) => r.pass) };
}

// ── Performance ──────────────────────────────────────────────────────────────

export interface RrStatsGroup {
  key: string;
  wins: number;
  losses: number;
  netR: number;
}
export interface RrStats {
  trades: number;
  wins: number;
  losses: number;
  open: number;
  /** Wins / closed trades (0..1, NaN when none closed). */
  winRate: number;
  netR: number;
  /** Gross won R / gross lost R (Infinity with no losses, NaN with no trades). */
  profitFactor: number;
  /** Net R per closed trade. */
  avgR: number;
  /** Largest peak-to-trough drop of the cumulative R, ≥ 0. */
  maxDrawdownR: number;
  longestWinStreak: number;
  longestLossStreak: number;
  /** Cumulative R after each closed trade, in time order. */
  equity: number[];
  bySide: { long: RrStatsGroup; short: RrStatsGroup };
  /** By stacked-level combination ("VAL + −σ"), best net R first. */
  byLevels: RrStatsGroup[];
}

/** Performance of closed boxes (each win = +rr R, each loss = −1R; open boxes only counted in `open`). */
export function rrStats(boxes: readonly RrBox[], rr: number): RrStats {
  const closed = boxes.filter((b) => b.outcome !== 'open').sort((a, b) => a.end - b.end || a.i - b.i);
  const g = (key: string): RrStatsGroup => ({ key, wins: 0, losses: 0, netR: 0 });
  const long = g('Long');
  const short = g('Short');
  const combos = new Map<string, RrStatsGroup>();
  let eq = 0;
  let peak = 0;
  let dd = 0;
  let ws = 0;
  let ls = 0;
  let bestW = 0;
  let bestL = 0;
  const equity: number[] = [];
  for (const b of closed) {
    const win = b.outcome === 'win';
    const r = win ? rr : -1;
    eq += r;
    equity.push(eq);
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
    ws = win ? ws + 1 : 0;
    ls = win ? 0 : ls + 1;
    bestW = Math.max(bestW, ws);
    bestL = Math.max(bestL, ls);
    const key = [...b.levels].sort().join(' + ');
    for (const grp of [b.dir === 1 ? long : short, combos.get(key) ?? combos.set(key, g(key)).get(key)!]) {
      if (win) grp.wins++;
      else grp.losses++;
      grp.netR += r;
    }
  }
  const wins = closed.filter((b) => b.outcome === 'win').length;
  const losses = closed.length - wins;
  return {
    trades: boxes.length,
    wins,
    losses,
    open: boxes.length - closed.length,
    winRate: closed.length ? wins / closed.length : NaN,
    netR: eq,
    profitFactor: closed.length ? (losses ? (wins * rr) / losses : Infinity) : NaN,
    avgR: closed.length ? eq / closed.length : NaN,
    maxDrawdownR: dd,
    longestWinStreak: bestW,
    longestLossStreak: bestL,
    equity,
    bySide: { long, short },
    byLevels: [...combos.values()].sort((a, b) => b.netR - a.netR || b.wins - a.wins),
  };
}

/** Walks bars [from, to] until the stop or the target is hit (stop first on a bar that touches both). */
export function resolveBox(box: RrBox, bars: readonly VpBar[], from: number, to: number): RrBox {
  box.outcome = 'open';
  box.end = Math.max(box.i, Math.min(to, bars.length - 1));
  for (let k = from; k <= to && k < bars.length; k++) {
    const b = bars[k];
    const hitStop = box.dir === 1 ? b.low <= box.stop : b.high >= box.stop;
    const hitTarget = box.dir === 1 ? b.high >= box.target : b.low <= box.target;
    if (hitStop || hitTarget) {
      box.outcome = hitStop ? 'loss' : 'win';
      box.end = k;
      break;
    }
  }
  return box;
}
