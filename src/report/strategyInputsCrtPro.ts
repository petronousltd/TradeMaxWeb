import type { InputField, StrategyInputs } from './strategyInputs';
import { CRT_UI_DEFAULTS } from '../ui/crtMount';
import { TIMEFRAMES } from '../core/timeframes';

/**
 * ⚙ Inputs for the Report strategy crt-pro ("CRT on chart (CRT Pro)", strategiesMore.ts): the CRT on chart window's
 * own saved settings (src/ui/crtMount.ts, key trademax.crt.v1, top level, merged over CRT_UI_DEFAULTS as crtProStore
 * does). Only the inputs its run() reads are listed: the CRT timeframes, the quality filter, levels and entry models
 * (crtParamsOf). Display-only settings (history, tables, alerts) are left to the window.
 */
const TF = TIMEFRAMES as Array<[number, string]>;
const FIELDS: InputField[] = [
  { k: 'tf1', label: 'TF 1', type: 'select', opts: TF },
  { k: 'show1', label: 'Use TF 1', type: 'bool' },
  { k: 'tf2', label: 'TF 2', type: 'select', opts: TF },
  { k: 'show2', label: 'Use TF 2', type: 'bool' },
  { k: 'tf3', label: 'TF 3', type: 'select', opts: TF },
  { k: 'show3', label: 'Use TF 3', type: 'bool' },
  { k: 'quality', label: 'Quality CRT only', type: 'bool' },
  { k: 'qMinRangeAtr', label: 'Mother candle range ≥ × ATR 14', type: 'num', min: 0, max: 5, step: 0.1 },
  { k: 'qMaxSweep', label: 'Sweep depth ≤ × range', type: 'num', min: 0.05, max: 2, step: 0.05 },
  { k: 'qMinCloseBack', label: 'Close back inside ≥ × range', type: 'num', min: 0, max: 1, step: 0.05 },
  { k: 'qCloseHalf', label: 'Sweep candle closes in its own right half', type: 'bool' },
  { k: 'tp2Lvl', label: 'TP2 level (× range from the swept end)', type: 'num', min: 0.5, max: 1, step: 0.005 },
  { k: 'slBufAtr', label: 'SL buffer beyond the sweep (× ATR)', type: 'num', min: 0, max: 3, step: 0.05 },
  { k: 'partial', label: 'Share closed at TP1', type: 'num', min: 0, max: 1, step: 0.1 },
  { k: 'fibo', label: 'Entry 1: CRT Fibo zone', type: 'bool' },
  { k: 'fibExt', label: 'Also the Fibo zone beyond the swept end', type: 'bool' },
  { k: 'fibExtA', label: 'Fibo zone beyond CRL / CRH from (× range)', type: 'num', min: 0, max: 2, step: 0.01 },
  { k: 'fibExtB', label: 'Fibo zone beyond CRL / CRH to (× range)', type: 'num', min: 0, max: 2, step: 0.01 },
  { k: 'fibA', label: 'Fibo retrace zone from', type: 'num', min: 0, max: 1, step: 0.005 },
  { k: 'fibB', label: 'Fibo retrace zone to', type: 'num', min: 0, max: 1, step: 0.005 },
  { k: 'ifvg', label: 'Entry 2: iFVG', type: 'bool' },
  { k: 'ifvgMinAtr', label: 'iFVG min size (× ATR)', type: 'num', min: 0, max: 3, step: 0.05 },
  { k: 'demand', label: 'Entry 3: Demand / Supply zone', type: 'bool' },
  { k: 'dzMinAtr', label: 'Demand / Supply min size (× ATR)', type: 'num', min: 0, max: 3, step: 0.05 },
  { k: 'golden', label: 'Entry 4: Golden Zone', type: 'bool' },
  { k: 'gzA', label: 'Golden Zone from', type: 'num', min: 0, max: 1, step: 0.005 },
  { k: 'gzB', label: 'Golden Zone to', type: 'num', min: 0, max: 1, step: 0.005 },
];

export const CRTPRO_INPUTS: StrategyInputs[] = [
  {
    id: 'crt-pro',
    groups: [{ title: 'CRT on chart', key: 'trademax.crt.v1', path: '', defaults: () => ({ ...CRT_UI_DEFAULTS }) as Record<string, unknown>, fields: FIELDS }],
  },
];
