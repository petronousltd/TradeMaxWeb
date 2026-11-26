import type { StrategyInputs } from './strategyInputs';
import { BOE_DEFAULTS } from '../indicators/boe';

/**
 * ⚙ Inputs for the 'boe' Report strategy (see strategyInputs.ts): the same store as the BOE window
 * (src/ui/boeMount.ts, localStorage 'trademax.boe.v1') — the timeframes at the top level, the engine's parameters under
 * `p`. run() in strategiesMore.ts reads them through boeStore().
 */
const H = 3_600_000;
const M = 60_000;
export const BOE_INPUTS: StrategyInputs[] = [
  {
    id: 'boe',
    note: 'Use a 1m timeframe on the Report tab (the model’s entry timeframe); the bias and order-flow candles are built from it.',
    groups: [
      {
        title: 'BOE · timeframes',
        key: 'trademax.boe.v1',
        path: '',
        defaults: () => ({ biasTf: 4 * H, ofTf: 15 * M }),
        fields: [
          { k: 'biasTf', label: 'Bias timeframe', type: 'select', opts: [[H, '1H'], [4 * H, '4H'], [24 * H, '1D']] },
          { k: 'ofTf', label: 'Orderflow timeframe', type: 'select', opts: [[5 * M, '5m'], [15 * M, '15m'], [30 * M, '30m'], [H, '1H']] },
        ],
      },
      {
        title: 'B · Bias',
        key: 'trademax.boe.v1',
        path: 'p',
        defaults: () => ({ ...BOE_DEFAULTS }) as Record<string, unknown>,
        fields: [
          { k: 'biasMode', label: 'Bias from', type: 'select', opts: [['irl', 'IRL reaction (the lesson)'], ['bos', 'Market structure (last BOS)'], ['both', 'Both must agree']] },
          { k: 'irlMinAtr', label: 'IRL (FVG) at least (× ATR)', type: 'num', min: 0, max: 5, step: 0.05 },
          { k: 'irlMaxAge', label: 'IRL valid for (bias candles)', type: 'num', min: 1, max: 500, step: 1 },
          { k: 'irlMid', label: 'Tap must reach the IRL midline', type: 'bool' },
          { k: 'biasSweep', label: 'Candle sweep required', type: 'bool' },
          { k: 'biasPivot', label: 'Swing length for the ERL', type: 'num', min: 1, max: 10, step: 1 },
          { k: 'biasMaxH', label: 'Bias expires after (hours, 0 = only at the ERL)', type: 'num', min: 0, max: 1000, step: 4 },
          { k: 'erlToIrl', label: 'ERL → IRL retrace leg', type: 'bool' },
          { k: 'erlIrlFvg', label: 'Retrace leg: its 15m FVGs count', type: 'bool' },
          { k: 'irlTapBias', label: 'IRL tapped → IRL → ERL idea again', type: 'bool' },
        ],
      },
      {
        title: 'O · Orderflow',
        key: 'trademax.boe.v1',
        path: 'p',
        defaults: () => ({ ...BOE_DEFAULTS }) as Record<string, unknown>,
        fields: [
          { k: 'ofPivot', label: 'Swing length (candles each side)', type: 'num', min: 1, max: 10, step: 1 },
          { k: 'ofSweep', label: 'Liquidity sweep before the shift', type: 'bool' },
          { k: 'ofMinAtr', label: 'IRL (FVG) at least (× ATR)', type: 'num', min: 0, max: 5, step: 0.05 },
          { k: 'ofMaxZones', label: 'IRLs kept at once', type: 'num', min: 1, max: 10, step: 1 },
        ],
      },
      {
        title: 'E · Entry',
        key: 'trademax.boe.v1',
        path: 'p',
        defaults: () => ({ ...BOE_DEFAULTS }) as Record<string, unknown>,
        fields: [
          { k: 'entryModel', label: 'Confirmation', type: 'select', opts: [['both', 'BPR or sweep → MSS → FVG'], ['bpr', 'Balanced price range only'], ['mss', 'Sweep → MSS → FVG only']] },
          { k: 'mssSweep', label: 'MSS needs a 1m sweep first', type: 'bool' },
          { k: 'chochAfterTap', label: 'CHoCH swing formed inside the retrace', type: 'bool' },
          { k: 'fvgInZone', label: 'FVG / BPR within the orderflow IRL', type: 'bool' },
          { k: 'entryAt', label: 'Entry', type: 'select', opts: [['edge', 'limit at the near edge'], ['mid', 'limit at the middle'], ['market', 'at market on the confirmation']] },
          { k: 'ltfPivot', label: 'Swing length (bars each side)', type: 'num', min: 1, max: 10, step: 1 },
          { k: 'entryWindow', label: 'Confirmation within (bars of the tap)', type: 'num', min: 5, max: 2000, step: 5 },
          { k: 'entryBars', label: 'Limit valid for (bars)', type: 'num', min: 1, max: 2000, step: 5 },
          { k: 'slMode', label: 'Stop', type: 'select', opts: [['swing', 'beyond the swing high / low'], ['zone', 'beyond the orderflow IRL'], ['irl', 'beyond the bias-TF IRL']] },
          { k: 'slBufPips', label: 'Stop buffer (pips)', type: 'num', min: 0, max: 50, step: 0.5 },
          { k: 'pip', label: 'Pip size (0 = auto)', type: 'num', min: 0, max: 100, step: 0.0001 },
          { k: 'tpMode', label: 'Target', type: 'select', opts: [['rr', 'fixed reward : risk'], ['swing', 'orderflow swing low / high'], ['t1', 'previous bias-TF low / high'], ['erl', 'the ERL'], ['irl', 'next opposite bias-TF IRL']] },
          { k: 'rr', label: 'Reward : risk (fixed target)', type: 'num', min: 0.5, max: 20, step: 0.5 },
          { k: 'minRR', label: 'Minimum reward : risk (level targets)', type: 'num', min: 0, max: 20, step: 0.5 },
          { k: 'partialR', label: 'Partial at (R, 0 = off)', type: 'num', min: 0, max: 20, step: 0.5 },
          { k: 'partialPct', label: 'Partial size (%)', type: 'num', min: 0, max: 100, step: 5 },
          { k: 'maxHold', label: 'Max bars in trade', type: 'num', min: 10, max: 20000, step: 10 },
          { k: 'session', label: 'Sessions', type: 'select', opts: [['all', 'All hours'], ['ldnny', 'London + New York'], ['ldn', 'London only'], ['ny', 'New York only']] },
          { k: 'ldnStart', label: 'London from (UK hour)', type: 'num', min: 0, max: 24, step: 0.5 },
          { k: 'ldnEnd', label: 'London to (UK hour)', type: 'num', min: 0, max: 24, step: 0.5 },
          { k: 'nyStart', label: 'New York from (UK hour)', type: 'num', min: 0, max: 24, step: 0.5 },
          { k: 'nyEnd', label: 'New York to (UK hour)', type: 'num', min: 0, max: 24, step: 0.5 },
          { k: 'dirs', label: 'Direction', type: 'select', opts: [['both', 'Buys and sells'], ['short', 'Sells only'], ['long', 'Buys only']] },
          { k: 'spreadPips', label: 'Spread + commission (pips, 0 = gross)', type: 'num', min: 0, max: 100, step: 0.1 },
        ],
      },
    ],
  },
];
