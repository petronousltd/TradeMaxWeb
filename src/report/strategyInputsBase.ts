import { CANDLE_TIMEFRAMES, TIMEFRAMES } from '../core/timeframes';
import { AF_PAIRS, AMD_FRACTAL_DEFAULTS } from '../indicators/amdFractal';
import { CRT_IRL_DEFAULTS } from '../indicators/crtIrl';
import { ENGULF_DEFAULTS } from '../indicators/engulfingBar';
import { ICC_DEFAULTS } from '../indicators/icc';
import { POI_CISD_DEFAULTS } from '../indicators/poiCisd';
import { SNIPER_DEFAULTS } from '../indicators/sniperDemand';
import { amdFractalUiDefaults } from '../ui/amdFractalMount';
import { CI_HTFS, crtIrlUiDefaults } from '../ui/crtIrlMount';
import { PC_HTFS, PC_MTFS, poiCisdUiDefaults } from '../ui/poiCisdMount';
import { sweepsIfvgUiDefaults } from '../ui/sweepsIfvgMount';
import type { InputField, StrategyInputs } from './strategyInputs';

/*
 * ⚙ Inputs for the seven base Report strategies (src/report/strategies.ts), in the same saved settings (key, path,
 * defaults) their windows and run() use, with the windows' labels. Colours and display-only toggles are left out.
 */

const num = (k: string, label: string, min = 0, step?: number): InputField => ({ k, label, type: 'num', min, ...(step ? { step } : {}) });
const bool = (k: string, label: string): InputField => ({ k, label, type: 'bool' });
const sel = (k: string, label: string, opts: Array<[string | number, string]>): InputField => ({ k, label, type: 'select', opts });
const asRec = <T extends object>(o: T) => o as unknown as Record<string, unknown>;

export const BASE_INPUTS: StrategyInputs[] = [
  {
    id: 'poi-cisd',
    groups: [
      {
        title: 'Timeframes',
        key: 'trademax.poiCisd.v1',
        path: '',
        defaults: () => asRec(poiCisdUiDefaults()),
        fields: [sel('htf', 'Structure timeframe', PC_HTFS), sel('mtf', 'Mitigation timeframe', PC_MTFS)],
      },
      {
        title: 'Structure & mitigation · entry (this chart)',
        key: 'trademax.poiCisd.v1',
        path: 'p',
        defaults: () => ({ ...POI_CISD_DEFAULTS }),
        fields: [
          num('htfPivot', 'Structure swing length (candles each side)', 1, 1),
          num('mtfPivot', 'Mitigation high confirmed after (candles)', 0, 1),
          num('maxWait', 'Wait for a mitigation (mitigation candles)', 1, 1),
          bool('premium', 'Sell POIs only in premium / buy POIs only in discount'),
          num('cisdBars', 'CISD within (bars of the sweep)', 1, 1),
          num('entryBars', 'Limit valid for (bars)', 1, 1),
          num('slBufAtr', 'Stop buffer (× ATR)', 0, 0.05),
          num('minRR', 'Minimum reward : risk', 0, 0.1),
          num('maxHold', 'Max bars in trade', 1, 1),
        ],
      },
    ],
  },
  {
    id: 'crt-irl',
    groups: [
      {
        title: 'Timeframe',
        key: 'trademax.crtIrl.v1',
        path: '',
        defaults: () => asRec(crtIrlUiDefaults()),
        fields: [sel('htf', 'Higher timeframe (CRT, IRL, ERL)', CI_HTFS)],
      },
      {
        title: 'Context · entry (this chart)',
        key: 'trademax.crtIrl.v1',
        path: 'p',
        defaults: () => ({ ...CRT_IRL_DEFAULTS }),
        fields: [
          num('htfPivot', 'HTF swing length (candles each side)', 1, 1),
          num('fvgMinAtr', 'HTF FVG at least (× ATR)', 0, 0.05),
          bool('requireBias', 'Model 1 only with the structure bias'),
          num('ltfPivot', 'Swing length for the shift', 1, 1),
          num('mssBars', 'Shift within (bars)', 1, 1),
          num('entryBars', 'Limit valid for (bars)', 1, 1),
          sel('stopMode', 'Stop', [
            ['auto', 'Beyond the sweep; tight if that misses the min R:R'],
            ['sweep', 'Beyond the sweep'],
            ['tight', 'Beyond the entry FVG'],
          ]),
          num('slBufAtr', 'Sweep stop buffer (× HTF ATR)', 0, 0.01),
          num('minRR', 'Minimum reward : risk', 0, 0.1),
          num('partial', 'Share closed at TP1 (stop to BE)', 0, 0.1),
          num('maxHold', 'Max bars in trade', 1, 1),
        ],
      },
    ],
  },
  {
    id: 'amd-fractal',
    note: 'The custom segment / candle timeframes apply only when the pairing is "Custom…".',
    groups: [
      {
        title: 'Pairing',
        key: 'trademax.amdFractal.v1',
        path: '',
        defaults: () => asRec(amdFractalUiDefaults()),
        fields: [sel('pair', 'Pairing (segments → candle)', [...AF_PAIRS.map(([, , l], i): [number, string] => [i, l]), [AF_PAIRS.length, 'Custom…']])],
      },
      {
        title: 'Custom pairing',
        key: 'trademax.amdFractal.v1',
        path: 'custom',
        defaults: () => ({ ...amdFractalUiDefaults().custom }),
        fields: [sel('ltf', 'Segment timeframe (the small candles)', CANDLE_TIMEFRAMES), sel('htf', 'Candle timeframe (the big candle)', CANDLE_TIMEFRAMES)],
      },
      {
        title: 'Phases (× ATR of the higher-timeframe candles) · entries',
        key: 'trademax.amdFractal.v1',
        path: 'p',
        defaults: () => ({ ...AMD_FRACTAL_DEFAULTS }),
        fields: [
          num('accTol', 'Accumulation band ±', 0, 0.05),
          num('manTol', 'Manipulation beyond the open', 0, 0.05),
          num('disTol', 'Distribution beyond the open', 0, 0.05),
          num('atrLen', 'ATR length (candles)', 1, 1),
          bool('entries', 'Power-of-3 entries'),
          bool('longs', 'Longs (bullish PO3)'),
          bool('shorts', 'Shorts (bearish PO3)'),
          bool('reverse', 'Reverse (trade the opposite side)'),
          bool('needSegSweep', 'Sweep must take the previous segment'),
          bool('bias', 'Only with the HTF bias (close vs EMA)'),
          sel('entryMode', 'Entry', [
            ['close', 'At the close back through the open'],
            ['retest', 'Limit at the open after that close'],
          ]),
          sel('tpMode', 'Target', [
            ['ext', 'Open + k × the sweep'],
            ['prev', 'Previous candle high / low (else k × sweep)'],
            ['close', 'None, exit at the candle close'],
          ]),
          num('k', 'k (target = open + k × sweep)', 0, 0.1),
          num('maxSeg', 'Entry no later than segment #', 1, 1),
          num('minSweep', 'Minimum sweep (× ATR)', 0, 0.05),
          num('slBufAtr', 'Stop buffer (× ATR)', 0, 0.01),
          num('minRR', 'Minimum reward : risk', 0, 0.1),
          num('hold', 'Hold for (candles; 1 = exit at its close)', 1, 1),
          num('biasLen', 'Bias EMA length', 1, 1),
          num('costBps', 'Costs per round trip (bps)', 0, 0.5),
        ],
      },
    ],
  },
  {
    id: 'sniper',
    groups: [
      {
        title: 'Sniper 50 %',
        key: 'trademax.sniper.v1',
        path: 'p',
        defaults: () => asRec({ ...SNIPER_DEFAULTS }),
        fields: [
          sel('dir', 'Direction', [
            ['both', 'Long + short'],
            ['long', 'Long only (demand)'],
            ['short', 'Short only (supply)'],
          ]),
          sel('entryMode', 'Get in', [
            ['limit', 'Limit at the sniper, wait for the pullback (video)'],
            ['limitOrMarket', 'Limit, or market if the pullback was missed'],
            ['market', 'Market on the confirmed high (no pullback)'],
            ['breakout', 'Market on the break of structure (earliest, TP in R)'],
          ]),
          sel('rounding', 'Sniper price', [
            ['creator', 'Creator: +1 pip, +5'],
            ['plain', 'Plain 50 %'],
            ['offset', 'Custom offset (pips)'],
          ]),
          num('offsetPips', 'Custom offset, pips', 0, 0.5),
          num('pip', 'Pip size (0 = auto from the symbol)', 0),
          sel('slMode', 'Stop', [
            ['keyLow', 'Key low / high (video)'],
            ['candle', 'Demand-candle wick'],
            ['swing', 'Swing low / high'],
          ]),
          num('slBufPips', 'Stop buffer, pips', 0, 0.5),
          sel('tpMode', 'Target', [
            ['waveHigh', 'The higher high (wave high)'],
            ['fixedR', 'Fixed R multiple'],
          ]),
          num('rMult', 'R multiple (fixed R target)', 0, 0.5),
          num('minRR', 'Minimum reward : risk', 0, 0.1),
          num('expiry', 'Limit expires after (bars)', 0, 1),
          num('pivot', 'Swing size (bars each side)', 1, 1),
          num('minWaveAtr', 'Minimum wave, × ATR(14)', 0, 0.5),
          bool('requireBos', 'The wave must break the previous high / low by close'),
          num('maxBack', 'Look back for the opposite colour (bars)', 0, 1),
          bool('merge', 'Merge consecutive opposite-colour candles'),
          num('maxHold', 'Max bars in trade', 1, 1),
        ],
      },
    ],
  },
  {
    id: 'sweeps-ifvg',
    note: 'The MSNR filters are not applied in the Report (it runs the plain sweep → IFVG engine).',
    groups: [
      {
        title: 'Session',
        key: 'trademax.sweepsIfvg.v1',
        path: '',
        defaults: () => asRec(sweepsIfvgUiDefaults()),
        fields: [
          sel('session', 'Session', [
            ['auto', 'Auto: NY RTH for index futures intraday'],
            ['on', 'NY RTH 09:30–16:00 only'],
            ['off', 'Any time'],
          ]),
        ],
      },
      {
        title: 'Liquidity sweeps · inverse FVGs · signals',
        key: 'trademax.sweepsIfvg.v1',
        path: 'p',
        defaults: () => asRec(sweepsIfvgUiDefaults().p),
        fields: [
          num('swings', 'Swings', 1, 1),
          sel('sweepMode', 'Sweep options', [
            ['wicks', 'Only Wicks'],
            ['retest', 'Only Outbreaks & Retest'],
            ['both', 'Wicks + Outbreaks & Retest'],
          ]),
          num('retestBars', 'Retest within (bars)', 1, 1),
          num('maxBars', 'Max bars (box extension)', 1, 1),
          num('maxLevels', 'Max live levels per side', 1, 1),
          sel('filter', 'Volatility filter', [
            ['atr', 'Gap ≥ k × ATR'],
            ['pct', 'Gap ≥ % of price'],
            ['stdev', 'Gap ≥ k × stdev(close)'],
            ['off', 'Off'],
          ]),
          num('atrLen', 'ATR length', 1, 1),
          num('volMult', 'ATR multiple', 0, 0.05),
          num('pctMin', 'Minimum gap, % of price', 0, 0.01),
          num('stdevLen', 'Stdev length', 1, 1),
          num('stdevMult', 'Stdev multiple', 0, 0.05),
          bool('allowFilled', 'Let fully filled gaps still invert'),
          num('fvgMaxAge', 'FVG waits for its inversion (bars)', 1, 1),
          bool('signals', 'Sweep → IFVG trades'),
          num('sweepLookback', 'Sweep look-back (bars)', 1, 1),
          sel('entry', 'Entry', [
            ['edge', 'IFVG edge (first touch)'],
            ['mid', 'IFVG 50%'],
          ]),
          num('slTicks', 'Stop buffer beyond the sweep (ticks)', 0, 1),
          num('minRiskAtr', 'Skip stops closer than × ATR (0 = off)', 0, 0.05),
          sel('target', 'Target', [
            ['swing', 'Next swing (≥ 1R), else R'],
            ['rr', 'Fixed R multiple'],
          ]),
          num('rr', 'R multiple', 0, 0.1),
          num('entryBars', 'Limit valid for (bars)', 1, 1),
          num('maxHold', 'Max bars in trade', 1, 1),
          num('tick', 'Tick size (0 = from the prices)', 0),
        ],
      },
    ],
  },
  {
    id: 'engulf',
    groups: [
      {
        title: 'Engulfing bar',
        key: 'trademax.engulf.v1',
        path: 'p',
        defaults: () => asRec({ ...ENGULF_DEFAULTS }),
        fields: [
          sel('side', 'Direction', [
            ['both', 'Bearish + bullish'],
            ['bear', 'Bearish only (slides)'],
            ['bull', 'Bullish only (mirror)'],
          ]),
          sel('entryMode', 'Entry', [
            ['q25', 'Limit at 0.25'],
            ['q50', 'Limit at 0.5'],
            ['scale', 'Scale in: ½ at 0.25, ½ at 0.5'],
            ['mid', 'Band midpoint 0.375'],
          ]),
          sel('stopMode', 'Stop (not on the slides)', [
            ['q75', 'Beyond 0.75 (tight)'],
            ['q100', 'Beyond the EB high / low'],
            ['atr', 'ATR(14) multiple'],
          ]),
          num('stopBufPct', 'Stop buffer, % of the EB range', 0, 1),
          num('stopAtr', 'ATR multiple (ATR stop)', 0, 0.1),
          sel('targetMode', 'Target', [
            ['q0', 'The EB low / high (level 0)'],
            ['ext25', '−0.25 extension'],
            ['ext50', '−0.5 extension'],
          ]),
          num('validity', 'Limit valid for (candles)', 1, 1),
          num('minRR', 'Minimum reward : risk (0 = off)', 0, 0.1),
          bool('strictEngulf', 'Strict engulf: the wick and body cover the prior candle'),
          num('closeZone', 'EB closes within (fraction of its range from level 0; 1 = off)', 0, 0.05),
          bool('priorOpposite', 'The prior candle must be the opposite colour'),
          num('minRangeAtr', 'Minimum EB range, × ATR(14) (0 = off)', 0, 0.1),
          num('minBodyPct', 'Minimum body, % of the range (0 = off)', 0, 1),
          bool('swingOnly', 'The EB must make the swing high / low'),
          num('swingBars', 'Swing lookback (bars)', 1, 1),
          bool('cancelBeyond75', 'Cancel the limit on a close beyond 0.75'),
          num('maxHold', 'Max bars in trade', 1, 1),
        ],
      },
    ],
  },
  {
    id: 'icc',
    note: 'The news blackouts are off in the Report.',
    groups: [
      {
        title: 'ICC',
        key: 'trademax.icc.v1',
        path: 'p',
        defaults: () => {
          const { blackouts: _b, ...def } = ICC_DEFAULTS;
          return asRec(def);
        },
        fields: [
          sel('structMs', 'Mark the phases on', TIMEFRAMES),
          sel('htfMs', 'Must agree with', TIMEFRAMES),
          sel('align', 'Alignment', [
            ['strict', 'Same trend (video)'],
            ['notAgainst', 'Not against'],
            ['off', 'Off'],
          ]),
          sel('level', 'Level of interest', [
            ['body', 'Candle body (video default)'],
            ['wick', 'Wick'],
          ]),
          bool('ltfConfirm', 'Wait for the small-TF break of structure'),
          sel('entry', 'Entry', [
            ['break', 'On the break (no close needed)'],
            ['close', 'On a candle close'],
          ]),
          sel('stop', 'Stop', [
            ['swing', 'Below the correction swing'],
            ['half', 'Halfway point'],
          ]),
          bool('partial', 'Take part off at the halfway point'),
          num('partialPct', 'Part off at halfway, %', 0, 5),
          bool('london', 'London session'),
          bool('newYork', 'New York session'),
          bool('asia', 'Asia session'),
          num('pivot', 'Swing size (bars each side)', 1, 1),
          num('stopBuf', 'Stop buffer (× ATR)', 0, 0.05),
          num('minRR', 'Minimum reward : risk (target ÷ stop distance)', 0, 0.1),
          num('maxWait', 'Wait for the continuation (phase-TF bars)', 1, 1),
          num('maxHold', 'Max bars in trade', 1, 1),
        ],
      },
    ],
  },
];
