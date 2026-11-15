/**
 * APA strategy (the user's "APA Strategy & Trading Physiology", JM Maker) on top of the Confirmation Entry engine
 * (src/indicators/confEntry.ts: structure, Fib premium / discount, order-block "shift" entries). Adds:
 *
 *  - Areas of liquidity (AOL), two-candle formations (bullish shown; bearish mirrors):
 *      Type 1: two bullish candles; candle 2 sweeps below candle 1's low and closes above candle 1's high (engulfing it,
 *              wick included).
 *      Type 2: bearish then bullish; candle 2 sweeps below candle 1's low and closes above candle 1's high
 *              (validation = closing above candle 1's wick; invalidation = candle 2's sweep low).
 *      Type 3: bearish then bullish, no sweep (candle 2's low stays above candle 1's low); closes above candle 1's high.
 *    The zone spans candle 1's body to the invalidation extreme. Liquidity consumption: tapped when price trades into
 *    it, consumed once it trades 50 % into it, invalid on a close beyond the invalidation.
 *  - Liquidity engineering (LE): a swing level; a thrust candle trades above it (sells) and price closes back inside
 *    within 3 candles; then a change of character (a close below the last swing low before the thrust). Entry back at
 *    the level, stop beyond the furthest-most deviation (FMD).
 *  - Timeframe coordination: trade only when the higher timeframe's structure agrees (the caller passes the bias).
 *
 * Every setup is a CeOB (module 'OB' | 'AOL' | 'LE') tracked by ceTrack: the same entry / exit / outcome rules.
 */
import { CeBar, CeLeg, CeOB, CeParams, CeResult, CeRunOpts, ceRR, ceTrack, runConfEntry } from './confEntry';

export type ApaAolType = 'T1' | 'T2' | 'T3';

export interface ApaAol {
  type: ApaAolType;
  /** 1 = bullish (demand: buy on the return), −1 = bearish (supply: sell on the return). */
  dir: 1 | -1;
  /** Candle 2 (the formation is known when it closes). */
  i: number;
  top: number;
  bot: number;
  /** Candle 1's far extreme that candle 2 closed beyond, and the sweep extreme (a close beyond it invalidates). */
  validation: number;
  invalidation: number;
  state: 'fresh' | 'tapped' | 'consumed' | 'invalid';
  tapI?: number;
  consumedI?: number;
  invalidI?: number;
}

export interface ApaLe {
  /** −1 = sell (level above, swept up), 1 = buy (level below, swept down). */
  dir: 1 | -1;
  levelI: number;
  level: number;
  thrustI: number;
  /** Back inside the level. */
  reclaimI: number;
  fmd: number;
  fmdI: number;
  chochI: number;
  chochPrice: number;
}

export interface ApaParams {
  modules: { ob: boolean; aol: boolean; le: boolean };
  aolTypes: Record<ApaAolType, boolean>;
  /** Candle 2 range at least this × ATR (filters noise). */
  aolMinAtr: number;
  /** AOL setups only in the direction of the chart's structure. */
  aolWithTrend: boolean;
  /** Candles to find the thrust after a swing level, and the CHoCH after the reclaim. */
  leWindow: number;
  /** Timeframe coordination: setups only when the higher timeframe's structure agrees (needs htfBiasAt). */
  coordination: boolean;
}

export const APA_DEFAULTS: ApaParams = {
  modules: { ob: true, aol: true, le: true },
  aolTypes: { T1: true, T2: true, T3: true },
  aolMinAtr: 0.5,
  aolWithTrend: true,
  leWindow: 30,
  coordination: true,
};

export interface ApaRunOpts extends CeRunOpts {
  /** Higher-timeframe structure at time t (1 bullish, −1 bearish, 0 none): closed HTF candles only. */
  htfBiasAt?: (t: number) => number;
}

export interface ApaResult extends CeResult {
  aols: ApaAol[];
  les: ApaLe[];
  /** Every tradeable setup (OB shift entries, AOL returns, LE), oldest first. */
  setups: CeOB[];
}

/** AOL formations and their consumption. */
export function apaAols(b: readonly CeBar[], atr: readonly number[], ap: ApaParams = APA_DEFAULTS): ApaAol[] {
  const out: ApaAol[] = [];
  for (let k = 1; k < b.length; k++) {
    const c1 = b[k - 1], c2 = b[k];
    if (c2.h - c2.l < ap.aolMinAtr * (atr[k] || 0)) continue;
    const bull1 = c1.c > c1.o, bear1 = c1.c < c1.o, bull2 = c2.c > c2.o, bear2 = c2.c < c2.o;
    let type: ApaAolType | undefined, dir: 1 | -1 = 1;
    if (bull2 && c2.c > c1.h) {
      dir = 1;
      if (bull1 && c2.l < c1.l) type = 'T1';
      else if (bear1 && c2.l < c1.l) type = 'T2';
      else if (bear1 && c2.l >= c1.l) type = 'T3';
    } else if (bear2 && c2.c < c1.l) {
      dir = -1;
      if (bear1 && c2.h > c1.h) type = 'T1';
      else if (bull1 && c2.h > c1.h) type = 'T2';
      else if (bull1 && c2.h <= c1.h) type = 'T3';
    }
    if (!type || !ap.aolTypes[type]) continue;
    const a: ApaAol =
      dir === 1
        ? { type, dir, i: k, top: Math.max(c1.o, c1.c), bot: Math.min(c1.l, c2.l), validation: c1.h, invalidation: Math.min(c1.l, c2.l), state: 'fresh' }
        : { type, dir, i: k, top: Math.max(c1.h, c2.h), bot: Math.min(c1.o, c1.c), validation: c1.l, invalidation: Math.max(c1.h, c2.h), state: 'fresh' };
    if (!(a.top > a.bot)) continue;
    const half = (a.top + a.bot) / 2;
    for (let j = k + 1; j < b.length; j++) {
      const x = b[j];
      if (dir === 1 ? x.c < a.invalidation : x.c > a.invalidation) {
        a.state = 'invalid';
        a.invalidI = j;
        break;
      }
      if (a.state === 'fresh' && (dir === 1 ? x.l <= a.top : x.h >= a.bot)) {
        a.state = 'tapped';
        a.tapI = j;
      }
      if (a.state !== 'consumed' && (dir === 1 ? x.l <= half : x.h >= half)) {
        a.state = 'consumed';
        a.consumedI = j;
        a.tapI ??= j;
      }
    }
    out.push(a);
  }
  return out;
}

/** Liquidity engineering: swept swing levels that closed back inside and then changed character. */
export function apaLes(b: readonly CeBar[], res: CeResult, ap: ApaParams = APA_DEFAULTS): ApaLe[] {
  const out: ApaLe[] = [];
  const n = b.length;
  for (const s of res.swings) {
    const dir: 1 | -1 = s.kind === 'H' ? -1 : 1;
    const level = s.price;
    // The thrust: the first candle through the level after it is known.
    let thrustI = -1;
    for (let j = s.conf + 1; j < n && j <= s.conf + ap.leWindow; j++)
      if (dir === -1 ? b[j].h > level : b[j].l < level) {
        thrustI = j;
        break;
      }
    if (thrustI < 0) continue;
    // Back inside within 3 candles.
    let reclaimI = -1;
    for (let j = thrustI; j < n && j <= thrustI + 3; j++)
      if (dir === -1 ? b[j].c < level : b[j].c > level) {
        reclaimI = j;
        break;
      }
    if (reclaimI < 0) continue;
    // CHoCH: a close beyond the last opposite swing confirmed before the thrust (below the level for a sell).
    let ref: number | undefined;
    for (const t of res.swings)
      if (t.conf <= thrustI && t.kind === (dir === -1 ? 'L' : 'H') && (dir === -1 ? t.price < level : t.price > level)) ref = t.price;
    if (ref === undefined) continue;
    let fmd = dir === -1 ? -Infinity : Infinity, fmdI = thrustI;
    for (let j = thrustI; j <= reclaimI; j++)
      if (dir === -1 ? b[j].h > fmd : b[j].l < fmd) {
        fmd = dir === -1 ? b[j].h : b[j].l;
        fmdI = j;
      }
    let chochI = -1;
    for (let j = reclaimI + 1; j < n && j <= reclaimI + ap.leWindow; j++) {
      if (dir === -1 ? b[j].h > fmd : b[j].l < fmd) break; // a new extreme beyond the FMD: no engineering
      if (dir === -1 ? b[j].c < ref : b[j].c > ref) {
        chochI = j;
        break;
      }
    }
    if (chochI < 0) continue;
    out.push({ dir, levelI: s.i, level, thrustI, reclaimI, fmd, fmdI, chochI, chochPrice: ref });
  }
  return out;
}

/** APA on closed candles: the Confirmation Entry engine + AOL + LE setups, with timeframe coordination. */
export function runApa(b: readonly CeBar[], p: CeParams, ap: ApaParams = APA_DEFAULTS, opts: ApaRunOpts = {}): ApaResult {
  const ce = runConfEntry(b, p, opts);
  const n = b.length;
  const atr = ce.atr;
  const tf = n > 1 ? b[n - 1].t - b[n - 2].t : 60_000;
  const aols = ap.modules.aol ? apaAols(b, atr, ap) : [];
  const les = ap.modules.le ? apaLes(b, ce, ap) : [];
  const setups: CeOB[] = [];

  const targetOf = (dir: 1 | -1, vI: number, entry: number, risk: number): { tp2: number; leg?: CeLeg } => {
    const leg = ce.legAt(vI);
    const ext = leg && leg.dir === dir ? (dir === -1 ? leg.lo : leg.hi) : undefined;
    if (p.tpMode === 'fib0' && ext !== undefined && (ext - entry) * dir > 0) return { tp2: ext, leg: { ...leg! } };
    return { tp2: entry + dir * p.fixedR * risk };
  };
  const tp1Of = (dir: 1 | -1, vI: number, entry: number, risk: number, tp2: number) => {
    let tp1: number | undefined;
    for (const s of ce.swings) {
      if (s.conf > vI || s.kind !== (dir === -1 ? 'L' : 'H')) continue;
      if ((entry - s.price) * -dir >= 0.5 * risk && (s.price - tp2) * -dir > 0 && (tp1 === undefined || (s.price - tp1) * -dir < 0)) tp1 = s.price;
    }
    return tp1;
  };
  /** The common gates: min RR, the chart's trend (AOL), the higher timeframe. Returns why it is skipped. */
  const gate = (s: CeOB, needTrend: boolean): string | undefined => {
    if (!((s.tp2 - s.entry) * s.dir > 0)) return 'target behind the entry';
    if (s.rr < p.minRR) return `RR ${s.rr.toFixed(2)} < ${p.minRR}`;
    if (needTrend && ce.trend[s.vI] !== s.dir) return 'against the chart structure';
    if (ap.coordination && opts.htfBiasAt) {
      const bias = opts.htfBiasAt(b[s.vI].t + tf);
      if (bias !== s.dir) return bias ? 'against the higher-timeframe bias' : 'no higher-timeframe bias yet';
    }
    return undefined;
  };

  if (ap.modules.ob)
    for (const o of ce.obs) {
      if (!o.valid) continue;
      o.module = 'OB';
      o.tag = 'OB';
      // The OB was tracked by the engine; the higher-timeframe gate can still veto it.
      if (o.state !== 'lowrr' && ap.coordination && opts.htfBiasAt) {
        const bias = opts.htfBiasAt(b[o.vI].t + tf);
        if (bias !== o.dir) {
          Object.assign(o, { state: 'lowrr', reason: bias ? 'against the higher-timeframe bias' : 'no higher-timeframe bias yet', entryI: undefined, fill: undefined, outcome: undefined, stateI: undefined });
        }
      }
      setups.push(o);
    }

  for (const a of aols) {
    const d = a.dir;
    const a0 = atr[a.i] || 0;
    const entry = p.entry === 'mid' ? (a.top + a.bot) / 2 : d === 1 ? a.top : a.bot;
    const stop = d === 1 ? a.bot - p.bufAtr * a0 : a.top + p.bufAtr * a0;
    const risk = Math.abs(entry - stop);
    const { tp2, leg } = targetOf(d, a.i, entry, risk);
    const s: CeOB = {
      module: 'AOL', tag: `AOL ${a.type}`, dir: d, i: a.i - 1, vI: a.i, top: a.top, bot: a.bot, mid: (a.top + a.bot) / 2,
      checks: { fvg: true, bos: true, engulf: true, zone: true }, valid: true, leg, state: 'waiting', entry, stop, tp2, rr: ceRR(entry, stop, tp2),
    };
    s.tp1 = tp1Of(d, a.i, entry, risk, tp2);
    const why = gate(s, ap.aolWithTrend);
    if (why) Object.assign(s, { state: 'lowrr', reason: why });
    else ceTrack(b, s, p);
    setups.push(s);
  }

  for (const le of les) {
    const d = le.dir;
    const a0 = atr[le.chochI] || 0;
    const entry = le.level;
    const stop = d === -1 ? le.fmd + p.bufAtr * a0 : le.fmd - p.bufAtr * a0;
    const risk = Math.abs(entry - stop);
    const { tp2, leg } = targetOf(d, le.chochI, entry, risk);
    const s: CeOB = {
      module: 'LE', tag: 'LE', dir: d, i: le.levelI, vI: le.chochI, top: d === -1 ? le.fmd : le.level, bot: d === -1 ? le.level : le.fmd, mid: (le.level + le.fmd) / 2,
      checks: { fvg: true, bos: true, engulf: true, zone: true }, valid: true, leg, state: 'waiting', entry, stop, tp2, rr: ceRR(entry, stop, tp2),
      bosI: le.chochI, bosPrice: le.chochPrice,
    };
    s.tp1 = tp1Of(d, le.chochI, entry, risk, tp2);
    const why = gate(s, false);
    if (why) Object.assign(s, { state: 'lowrr', reason: why });
    else ceTrack(b, s, p);
    setups.push(s);
  }

  setups.sort((u, v) => u.vI - v.vI);
  return { ...ce, aols, les, setups };
}

/** The book's timeframe cycles: the next timeframe up that sets the bias (Monthly → 1D → 1H → 15m → 3m; Weekly → H4 → 30m → 5m → 3m). */
export function apaHigherTf(tfMs: number): number {
  const M = 60_000, H = 60 * M, D = 24 * H;
  const map: Array<[number, number]> = [
    [M, 3 * M],
    [3 * M, 15 * M],
    [5 * M, 30 * M],
    [15 * M, H],
    [30 * M, 4 * H],
    [H, D],
    [4 * H, 7 * D],
    [D, 30 * D],
  ];
  return map.find(([a]) => a === tfMs)?.[1] ?? (tfMs < 15 * M ? 15 * M : tfMs < H ? 4 * H : tfMs < D ? D : 7 * D);
}
