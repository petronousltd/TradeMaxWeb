/**
 * ERL/IRL version of the TradeSaber pack. The pack has no combined signal: it is a set of library indicators, each with
 * its own "signal" output. This adapter runs every TradeSaber signal indicator you have on the chart, with that
 * instance's inputs (none on the chart: the Advanced Trading Signal with its defaults):
 *   Advanced Trading Signal, Candle MACD, Inside Bar, Reversal Bar, Pullback Trigger: signal ±1;
 *   Opening Range Breakout: ±1 (outer breakout of the range high / low); TTM Squeeze: ±1 entry; TS SuperTrend: a flip.
 * None has a stop or a target: market at the signal close, stop beyond the signal bar's extreme ∓ 0.1 ATR, 2R target.
 */
import type { EiSignal } from '../../../indicators/erlIrl';
import { defaultInputs, IndicatorDef, Inputs, SeriesOut } from '../../../indicators/library';
import { TRADESABER_INDICATORS } from '../../../indicators/tradeSaber';
import { eiAtr, EiAdapter, marketSignal } from '../types';
import { ohlcvOf, savedInstanceInputs } from './eiShared';

/** Signal indicators and how their output turns into a direction per bar (0 = none). */
const SIGNALS: Record<string, { label: string; dirAt: (o: SeriesOut, i: number) => number }> = {
  ts_advsignal: { label: 'ATS', dirAt: (o, i) => Math.sign(o.signal?.[i] ?? 0) },
  ts_candlemacd: { label: 'Candle MACD', dirAt: (o, i) => Math.sign(o.signal?.[i] ?? 0) },
  ts_insidebar: { label: 'Inside bar', dirAt: (o, i) => Math.sign(o.signal?.[i] ?? 0) },
  ts_reversal: { label: 'Reversal bar', dirAt: (o, i) => Math.sign(o.signal?.[i] ?? 0) },
  ts_pullback: { label: 'Pullback', dirAt: (o, i) => Math.sign(o.signal?.[i] ?? 0) },
  ts_orb: { label: 'ORB', dirAt: (o, i) => (Math.abs(o.signal?.[i] ?? 0) === 1 ? o.signal[i] : 0) },
  ts_ttm: { label: 'TTM', dirAt: (o, i) => (Math.abs(o.signal?.[i] ?? 0) === 1 ? o.signal[i] : 0) },
  ts_supertrend: {
    label: 'SuperTrend',
    dirAt: (o, i) => {
      const d = o.dir?.[i];
      const p = o.dir?.[i - 1];
      return i > 0 && (d === 1 || d === -1) && (p === 1 || p === -1) && d !== p ? d : 0;
    },
  },
};

export const tradeSaberAdapter: EiAdapter = {
  id: 'tradesaber',
  name: 'TradeSaber signals',
  group: 'Momentum & other',
  note: 'Each signal of the TradeSaber indicators on your chart (their inputs; none: Advanced Trading Signal): no native stop / target, so market at the close, stop beyond the bar ∓ 0.1 ATR, 2R.',
  minBars: 60,
  signals: ({ bars, fp }) => {
    if (!bars.length) return [];
    const defs = TRADESABER_INDICATORS.filter((d) => SIGNALS[d.id]);
    let runs: Array<{ def: IndicatorDef; inp: Inputs; k: number }> = [];
    for (const def of defs) savedInstanceInputs(def).forEach((inp, k) => runs.push({ def, inp, k }));
    if (!runs.length) {
      const ats = defs.find((d) => d.id === 'ts_advsignal');
      runs = ats ? [{ def: ats, inp: defaultInputs(ats), k: 0 }] : [];
    }
    const d = ohlcvOf(bars, fp);
    const atr = eiAtr(bars);
    const out: EiSignal[] = [];
    for (const { def, inp, k } of runs) {
      const spec = SIGNALS[def.id];
      let o: SeriesOut;
      try {
        o = def.compute(d, inp);
      } catch {
        continue;
      }
      for (let i = 0; i < bars.length; i++) {
        const dir = spec.dirAt(o, i);
        if (dir !== 1 && dir !== -1) continue;
        const s = marketSignal(bars, atr, i, dir, `ts|${dir}|${bars[i].t}|${def.id}${k ? `#${k}` : ''}`, spec.label);
        if (s) out.push(s);
      }
    }
    return out.sort((a, b) => a.i - b.i);
  },
};
