import type { StrategyInputs } from './strategyInputs';
import { CRTLOC_DEFAULTS } from '../indicators/crtLoc';

/**
 * ⚙ Inputs for the 'crt-loc' Report strategy (see strategyInputs.ts): the same store as the CRT·Loc window
 * (src/ui/crtLocMount.ts, localStorage 'trademax.crtLoc.v1') — the timeframes at the top level, the engine's parameters
 * under `p`. run() in strategiesMore.ts reads them through crtLocStore().
 */
const H = 3_600_000;
const M = 60_000;
const KEY = 'trademax.crtLoc.v1';
const P = () => ({ ...CRTLOC_DEFAULTS }) as Record<string, unknown>;
export const CRTLOC_INPUTS: StrategyInputs[] = [
  {
    id: 'crt-loc',
    note: 'Use a timeframe below the CRT candle on the Report tab (5m for 1H, the lessons’ pair). The news filter needs the live calendar and is not applied here.',
    groups: [
      {
        title: 'CRT · timeframes',
        key: KEY,
        path: '',
        defaults: () => ({ tf: H, ctxTf: H }),
        fields: [
          { k: 'tf', label: 'CRT candle timeframe', type: 'select', opts: [[15 * M, '15m'], [30 * M, '30m'], [H, '1H'], [4 * H, '4H'], [24 * H, '1D']] },
          { k: 'ctxTf', label: 'Zones / levels timeframe', type: 'select', opts: [[H, '1H'], [4 * H, '4H'], [24 * H, '1D']] },
        ],
      },
      {
        title: '1 · CRT',
        key: KEY,
        path: 'p',
        defaults: P,
        fields: [
          { k: 'waitClose', label: 'Wait for the sweep candle to close', type: 'bool' },
          { k: 'minRangeAtr', label: 'Range at least (× ATR, 0 = off)', type: 'num', min: 0, max: 5, step: 0.1 },
          { k: 'maxSweepAtr', label: 'Sweep at most (× ATR, 0 = off)', type: 'num', min: 0, max: 5, step: 0.1 },
        ],
      },
      {
        title: '2 · Where to use',
        key: KEY,
        path: 'p',
        defaults: P,
        fields: [
          { k: 'rangeMode', label: 'Which candles', type: 'select', opts: [['poi', 'Points of interest'], ['any', 'Any candle'], ['ny', 'Candle before the NY open']] },
          { k: 'useSD', label: 'Supply & demand zones', type: 'bool' },
          { k: 'usePB', label: 'End of a pullback (Fib)', type: 'bool' },
          { k: 'useML', label: 'Major structure level', type: 'bool' },
          { k: 'minLoc', label: 'At least this many locations', type: 'num', min: 0, max: 3, step: 1 },
          { k: 'dispAtr', label: 'Zone displacement (× ATR)', type: 'num', min: 0.5, max: 5, step: 0.1 },
          { k: 'baseMax', label: 'Zone base candles at most', type: 'num', min: 1, max: 6, step: 1 },
          { k: 'baseBody', label: 'Zone base body at most', type: 'num', min: 0.1, max: 1, step: 0.05 },
          { k: 'minReact', label: 'Zone pushed price away (times)', type: 'num', min: 1, max: 6, step: 1 },
          { k: 'zoneMaxAge', label: 'Zone valid for (candles)', type: 'num', min: 10, max: 2000, step: 10 },
          { k: 'fibMin', label: 'Pullback from Fib', type: 'num', min: 0, max: 1, step: 0.01 },
          { k: 'fibMax', label: 'Pullback to Fib', type: 'num', min: 0, max: 1, step: 0.01 },
          { k: 'lvlPivot', label: 'Level pivot length', type: 'num', min: 1, max: 10, step: 1 },
          { k: 'lvlTol', label: 'Level tolerance (× ATR)', type: 'num', min: 0.05, max: 2, step: 0.05 },
          { k: 'lvlTouches', label: 'Level touches at least', type: 'num', min: 1, max: 10, step: 1 },
          { k: 'lvlFlip', label: 'Level was support and resistance', type: 'bool' },
          { k: 'lvlRecent', label: 'Level respected within (candles)', type: 'num', min: 5, max: 500, step: 5 },
        ],
      },
      {
        title: '3 · Market direction',
        key: KEY,
        path: 'p',
        defaults: P,
        fields: [
          { k: 'trendMode', label: 'Trend', type: 'select', opts: [['with', 'With the trend only'], ['any', 'Both, counter-trend tagged'], ['off', 'Ignore']] },
          { k: 'swingLen', label: 'Swing length', type: 'num', min: 1, max: 10, step: 1 },
          { k: 'pullbackCandle', label: 'Range = counter-trend candle', type: 'bool' },
          { k: 'pdFilter', label: 'Sells from premium, buys from discount', type: 'bool' },
        ],
      },
      {
        title: '4 · Mistakes',
        key: KEY,
        path: 'p',
        defaults: P,
        fields: [
          { k: 'chop', label: 'No trades in choppy markets', type: 'bool' },
          { k: 'chopAdx', label: 'Choppy: ADX below', type: 'num', min: 0, max: 60, step: 1 },
          { k: 'chopAlt', label: 'Choppy: alternating candles (0 = off)', type: 'num', min: 0, max: 20, step: 1 },
          { k: 'breakout', label: 'No CRT on a breakout candle', type: 'bool' },
          { k: 'consBars', label: 'Breakout: consolidation candles', type: 'num', min: 3, max: 50, step: 1 },
          { k: 'consAtr', label: 'Breakout: consolidation (× ATR)', type: 'num', min: 0.5, max: 10, step: 0.5 },
          { k: 'htfLevel', label: 'Strong HTF level', type: 'select', opts: [['stop', 'Beyond the stop'], ['path', 'In the way'], ['both', 'Both'], ['off', 'Off']] },
          { k: 'htfGapAtr', label: 'HTF level within (× ATR)', type: 'num', min: 0, max: 5, step: 0.1 },
        ],
      },
      {
        title: '5 · Entry · 6 · Stop & target',
        key: KEY,
        path: 'p',
        defaults: P,
        fields: [
          { k: 'entryMode', label: 'Entry', type: 'select', opts: [['fvg', 'First FVG after the sweep'], ['deepest', 'Deepest FVG'], ['wick', 'Wick rejection from the FVG'], ['market', 'Market on the sweep close']] },
          { k: 'stack', label: 'Stack an order per new FVG', type: 'bool' },
          { k: 'stackMax', label: 'Stacked orders at most', type: 'num', min: 1, max: 10, step: 1 },
          { k: 'skipHalf', label: 'Half the range filled: no market entry', type: 'bool' },
          { k: 'needShift', label: 'Structure shift first', type: 'bool' },
          { k: 'wickMin', label: 'Rejection wick at least', type: 'num', min: 0.1, max: 1, step: 0.05 },
          { k: 'entryWindow', label: 'Order placed within (bars)', type: 'num', min: 1, max: 2000, step: 1 },
          { k: 'entryBars', label: 'Limit valid for (bars)', type: 'num', min: 1, max: 2000, step: 1 },
          { k: 'slMode', label: 'Stop', type: 'select', opts: [['fvg', 'Beyond the FVG (lesson 2)'], ['sweep', 'Beyond the sweep (lesson 1)'], ['zone', 'Beyond the zone / level']] },
          { k: 'slBufPips', label: 'Stop buffer (pips)', type: 'num', min: 0, max: 100, step: 0.5 },
          { k: 'pip', label: 'Pip size (0 = auto)', type: 'num', min: 0, max: 100, step: 0.0001 },
          { k: 'tpMode', label: 'Target', type: 'select', opts: [['range', 'Opposite end of the range'], ['liq', 'Next liquidity beyond it']] },
          { k: 'minRR', label: 'Minimum reward : risk', type: 'num', min: 0, max: 20, step: 0.5 },
          { k: 'partial', label: 'Close part at 1:1', type: 'bool' },
          { k: 'partialR', label: 'Partial at (R)', type: 'num', min: 0.25, max: 10, step: 0.25 },
          { k: 'partialPct', label: 'Partial size (%)', type: 'num', min: 0, max: 100, step: 5 },
          { k: 'beAfter', label: 'Then stop to break-even', type: 'bool' },
          { k: 'maxHold', label: 'Max bars in trade', type: 'num', min: 10, max: 20000, step: 10 },
          { k: 'session', label: 'Sessions', type: 'select', opts: [['all', 'All hours'], ['ldnny', 'London + New York'], ['ldn', 'London only'], ['ny', 'New York only']] },
          { k: 'ldnStart', label: 'London from (UK hour)', type: 'num', min: 0, max: 24, step: 0.5 },
          { k: 'ldnEnd', label: 'London to (UK hour)', type: 'num', min: 0, max: 24, step: 0.5 },
          { k: 'nyStart', label: 'New York open (UK hour)', type: 'num', min: 0, max: 24, step: 0.5 },
          { k: 'nyEnd', label: 'New York to (UK hour)', type: 'num', min: 0, max: 24, step: 0.5 },
          { k: 'dirs', label: 'Direction', type: 'select', opts: [['both', 'Buys and sells'], ['short', 'Sells only'], ['long', 'Buys only']] },
          { k: 'spreadPips', label: 'Spread + commission (pips)', type: 'num', min: 0, max: 100, step: 0.1 },
        ],
      },
    ],
  },
];
