/**
 * Shared contract for the setup monitor: detectors (pure functions over closed bars) emit SetupSignals
 * that tell the user WHAT is setting up, WHEN it triggers, HOW to enter, WHERE the stop and targets
 * are, and HOW to manage / exit. The engine (src/setups/engine.ts) sizes the risk, tracks state,
 * dedupes, notifies and backtests. Detector modules only depend on this file and src/core|indicators.
 *
 * Rules every detector must follow:
 *  - No look-ahead: a 'triggered' signal may only use bars[0..last closed]; a 'forming' signal may also
 *    read ctx.forming (the live, unfinished bar) but must not claim the trigger happened.
 *  - Stable ids: `${detector}:${dir}:${anchorBarTime}` so the engine can dedupe and track state.
 *  - Every signal has a concrete entry, stop and at least one target, all in price units, with the stop
 *    on the losing side of the entry. Use structure (swing, zone edge) or ATR for stops — never "none".
 */

import type { FootprintBar } from '../core/types';

export interface SBar {
  /** Bar open time, ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  /** Ask − bid volume when the feed has aggressor side (footprint), else undefined. */
  delta?: number;
  /** True when the per-price split / delta is estimated (history backfill). */
  approx?: boolean;
}

export type Dir = 'long' | 'short';
export type SetupState = 'forming' | 'triggered' | 'invalidated' | 'expired' | 'won' | 'lost' | 'closed';
export type Style = 'scalp' | 'day' | 'swing' | 'position';
/** 'account-killer' detectors are never enabled by default and always carry a warning. */
export type RiskClass = 'normal' | 'elevated' | 'account-killer';

export interface SetupContext {
  symbol: string;
  /** Feed kind (binance, hyperliquid, energy, tradingview, deriv, …) — some detectors only apply to some markets. */
  venue: string;
  tfMs: number;
  /** Closed bars, oldest → newest. */
  bars: SBar[];
  /** The forming (unfinished) bar, if any. */
  forming?: SBar;
  /** Minimum price increment used for rounding (footprint row size if unknown). */
  tick: number;
  /** IANA time zone for session logic (e.g. 'America/New_York'). */
  tz: string;
  /** Optional higher-timeframe closed bars for multi-timeframe filters (engine supplies when enabled). */
  htf?: { tfMs: number; bars: SBar[] };
  /**
   * Optional correlated market on the same timeframe, time-aligned to `bars` where possible (engine
   * supplies it for configured pairs, e.g. NQ↔ES, EURUSD↔GBPUSD, BTC↔ETH). Used by SMT divergence.
   */
  peer?: { symbol: string; bars: SBar[] };
  /**
   * Optional footprint bars aligned 1:1 with `bars` (same length, fp[i].start === bars[i].t), closed bars only.
   * Supplied by the live chart stream and by backtests that replay footprint data; detectors needing per-price
   * volume must check it exists and treat `approx` bars as estimates.
   */
  fp?: ReadonlyArray<FootprintBar>;
  /**
   * Optional real big-print markers (order-flow suite, computed from actual trade prints at each bar close).
   * Only bars with barTime ≥ `bigPrintsFrom` were covered by real prints; earlier bars have no information.
   */
  bigPrints?: ReadonlyArray<BigPrintMark>;
  /** First bar time covered by real trade prints for `bigPrints` (undefined = all bars in `bigPrints`' span). */
  bigPrintsFrom?: number;
}

/** A statistically large print (or the largest qualifying print of one side in a bar). */
export interface BigPrintMark {
  /** Bar open time, ms. */
  barTime: number;
  price: number;
  /** Total qualifying volume of that side in the bar. */
  volume: number;
  /** Aggressor side: 'sell' = hit the bid (absorbed by passive buyers), 'buy' = lifted the offer. */
  side: 'buy' | 'sell';
  /** Largest single print and the size threshold it beat (for size scoring), when known. */
  maxPrint?: number;
  threshold?: number;
}

export interface SetupSignal {
  /** `${detector}:${dir}:${anchorBarTime}` */
  id: string;
  detector: string;
  dir: Dir;
  state: 'forming' | 'triggered';
  /** 0–100 quality / confluence score (detector-specific, documented in the detector). */
  score: number;
  entry: {
    /** market = enter at close of trigger bar; limit = wait for pullback to price; stop = enter on break of price. */
    type: 'market' | 'limit' | 'stop';
    price: number;
    /** Optional zone (e.g. order block, FVG) the limit can be worked in. */
    zone?: [number, number];
  };
  stop: number;
  /** Price targets, nearest first (structure or R multiples). */
  targets: number[];
  /** Checklist of the conditions that are met (shown to the user). */
  reasons: string[];
  /** Conditions still missing while state = 'forming' (what to wait for). */
  waitingFor?: string[];
  /** Plain-language "how to enter". */
  how: string;
  /** What cancels the setup before entry. */
  invalidation: string;
  /** Management / exit plan after entry (partials, breakeven, trailing, time stop). */
  management: string;
  /** Bar time the setup is anchored to (usually the trigger bar's open time). */
  barTime: number;
  /** Forming setups expire after this many bars if not triggered (engine default 5). */
  expiresInBars?: number;
  /** Extra numbers for the UI (e.g. { rsi: 27.4, adx: 31 }). */
  meta?: Record<string, number | string>;
}

export interface ParamDef {
  key: string;
  label: string;
  type: 'number' | 'boolean' | 'select';
  default: number | boolean | string;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
}

export type Params = Record<string, number | boolean | string>;

export interface Detector {
  id: string;
  name: string;
  /** Group label matching the user's playbook headings (e.g. 'Technical indicator', 'Price action', 'SMC / ICT'). */
  family: string;
  /** One-line description of the rules. */
  summary: string;
  style: Style[];
  risk: RiskClass;
  /** Venues it applies to; undefined = all. */
  venues?: string[];
  /** Minimum closed bars needed. */
  minBars: number;
  params: ParamDef[];
  detect(ctx: SetupContext, p: Params): SetupSignal[];
}

/** Default parameters of a detector. */
export function defaults(d: Detector): Params {
  const out: Params = {};
  for (const p of d.params) out[p.key] = p.default;
  return out;
}
