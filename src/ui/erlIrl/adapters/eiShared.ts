/** Helpers shared by the ERL/IRL adapters of library (pane) indicators: their saved inputs and the Ohlcv they take. */
import type { FootprintBar } from '../../../core/types';
import type { EiBar } from '../../../indicators/erlIrl';
import { defaultInputs, IndicatorDef, Inputs, Ohlcv, sanitizeInputs } from '../../../indicators/library';

/** The indicator manager's localStorage key (src/indicators/manager.ts). */
const INDICATORS_KEY = 'trademax.indicators.v1';

/** Inputs of every saved chart instance of `def` (the indicator manager's store), sanitised like the manager does. */
export function savedInstanceInputs(def: IndicatorDef): Inputs[] {
  try {
    const arr = JSON.parse(localStorage.getItem(INDICATORS_KEY) ?? '[]') as Array<{ indicatorId?: unknown; inputs?: Inputs }>;
    if (!Array.isArray(arr)) return [];
    return arr.filter((x) => x && x.indicatorId === def.id).map((x) => sanitizeInputs(def, x.inputs));
  } catch {
    return [];
  }
}

/** The inputs of the first saved chart instance of `def`, else its defaults. */
export function savedInputs(def: IndicatorDef): Inputs {
  return savedInstanceInputs(def)[0] ?? defaultInputs(def);
}

/**
 * The bars as the indicator manager's Ohlcv (volume / delta from the footprint bars when aligned). `padMs` > 0 appends
 * one flat copy of the last close one bar later: engines that publish a signal's levels on the bar AFTER the signal can
 * then be read for the last real bar (the extra bar never changes values at earlier bars — the engines are causal).
 */
export function ohlcvOf(bars: readonly EiBar[], fp: readonly FootprintBar[], padMs = 0): Ohlcv {
  const aligned = fp.length === bars.length;
  const d: Ohlcv = { time: [], open: [], high: [], low: [], close: [], volume: [], delta: [] };
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    d.time.push(b.t);
    d.open.push(b.o);
    d.high.push(b.h);
    d.low.push(b.l);
    d.close.push(b.c);
    d.volume.push(aligned ? fp[i].volume : (b.v ?? 0));
    d.delta.push(aligned ? fp[i].delta : 0);
  }
  if (padMs > 0 && bars.length) {
    const c = bars[bars.length - 1].c;
    d.time.push(bars[bars.length - 1].t + padMs);
    d.open.push(c);
    d.high.push(c);
    d.low.push(c);
    d.close.push(c);
    d.volume.push(0);
    d.delta.push(0);
  }
  return d;
}
