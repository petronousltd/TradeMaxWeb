import type { StrategyInputs } from './strategyInputs';
import { SPIKE_DEFAULTS } from '../indicators/spikeSniper';

/**
 * ⚙ Inputs for the 'spike-sniper' Report strategy (see strategyInputs.ts). Same store as the Spike Sniper window
 * (src/ui/spikeSniperMount.ts): localStorage 'trademax.spikeSniper.v1' — `tested` at the top level, the engine's
 * parameters under `p`. run() in strategiesMore.ts reads them through spikeParamsFor(): with "Tuned settings" on and a
 * walk-forward study row for the symbol's group, the tuned parameters win over the ones below.
 * Registered by adding `...SPIKE_INPUTS` to STRATEGY_INPUTS in strategyInputs.ts.
 */
export const SPIKE_INPUTS: StrategyInputs[] = [
  {
    id: 'spike-sniper',
    note: 'Synthetic markets only. With “Tuned settings” on, each family uses its walk-forward tuned parameters (spikeSniperStudy.json); the fields below apply to families without a study row.',
    groups: [
      {
        title: 'Spike Sniper',
        key: 'trademax.spikeSniper.v1',
        path: '',
        defaults: () => ({ tested: true }),
        fields: [{ k: 'tested', label: 'Tuned settings for the symbol’s family (walk-forward study)', type: 'bool' }],
      },
      {
        title: 'Spike Sniper — spikes and levels',
        key: 'trademax.spikeSniper.v1',
        path: 'p',
        defaults: () => ({ ...SPIKE_DEFAULTS }) as Record<string, unknown>,
        fields: [
          { k: 'measure', label: 'Spike measure', type: 'select', opts: [['atr', 'Move ÷ median bar range'], ['z', 'Robust z-score of the return']] },
          { k: 'spikeK', label: 'Spike threshold (× range or z)', type: 'num', min: 1, max: 50, step: 0.5 },
          { k: 'win', label: 'Scale window (bars)', type: 'num', min: 20, max: 1000, step: 10 },
          { k: 'tolK', label: 'Level tolerance (× range)', type: 'num', min: 0.05, max: 5, step: 0.05 },
          { k: 'minTouches', label: 'Spikes at a level to be valid', type: 'num', min: 2, max: 20, step: 1 },
          { k: 'minHold', label: 'Min hold ratio of retests', type: 'num', min: 0, max: 1, step: 0.05 },
          { k: 'breakK', label: 'Break: close beyond by (× range)', type: 'num', min: 0, max: 10, step: 0.1 },
          { k: 'useEnds', label: 'Count spike ends as touches', type: 'bool' },
        ],
      },
      {
        title: 'Spike Sniper — trade',
        key: 'trademax.spikeSniper.v1',
        path: 'p',
        defaults: () => ({ ...SPIKE_DEFAULTS }) as Record<string, unknown>,
        fields: [
          { k: 'stopK', label: 'Stop beyond the level (× range)', type: 'num', min: 0.1, max: 10, step: 0.1 },
          { k: 'tpMode', label: 'Target', type: 'select', opts: [['r', 'R multiple'], ['spike', 'Share of the level’s median spike']] },
          { k: 'tpR', label: 'Target, R', type: 'num', min: 0.25, max: 20, step: 0.25 },
          { k: 'tpSpike', label: 'Target, share of the spike', type: 'num', min: 0.05, max: 2, step: 0.05 },
          { k: 'maxHold', label: 'Max bars in trade', type: 'num', min: 1, max: 1000, step: 1 },
          { k: 'cooldown', label: 'Bars between trades at a level', type: 'num', min: 0, max: 500, step: 1 },
          { k: 'topDown', label: 'Top-down HTF (× chart bar, 0 = off)', type: 'num', min: 0, max: 240, step: 1 },
          { k: 'tdLen', label: 'Top-down mean length (HTF closes)', type: 'num', min: 2, max: 100, step: 1 },
        ],
      },
    ],
  },
];
