import type { StoreGroup, StrategyInputs } from './strategyInputs';
import { ORB930_DEFAULTS } from '../indicators/orb930';
import { OTE_DEFAULTS } from '../indicators/fiveStepOte';
import { SLI_DEFAULTS } from '../indicators/sessionIfvg';
import { HD_DEFAULTS } from '../indicators/haDoji';
import { DEFAULT_PF } from '../indicators/pressureFlip';
import { DEFAULT_SP } from '../indicators/tmStructurePro';
import { DRT_UI_DEFAULTS } from '../ui/drtMount';
import { DRT_HHLL_DEFAULTS } from '../ui/drtHhLlMount';
import { DRT_PRED_DEFAULTS } from '../ui/drtPredictorMount';

/**
 * ⚙ Inputs for these Report strategies (see strategyInputs.ts): bs-trading, pristine, double-rsi, drt / drt-cont,
 * drt-hhll, drt-predictor, ny-orb, tm-structure, pressure-flip. Each store group is the same localStorage key, path and
 * defaults merge that the strategy's run() in strategiesMore.ts reads; only inputs run() reads are listed.
 */
const obj = (x: object) => ({ ...x }) as Record<string, unknown>;
const HTF_DRT: Array<[number, string]> = [[0, 'No HTF bias'], [4, 'HTF bias ×4'], [6, 'HTF bias ×6']];

const drtGroup = (profile: 'reversal' | 'continuation'): StoreGroup => ({
  title: profile === 'reversal' ? 'DRT reversal' : 'DRT continuation',
  key: 'trademax.drt.v1',
  path: '',
  defaults: () => obj(DRT_UI_DEFAULTS),
  fields: [
    profile === 'reversal'
      ? { k: 'model', label: 'Entry', type: 'select', opts: [['25', 'Entry 1 · 25DRT'], ['50', 'Entry 2 · 50DRT'], ['cid', 'CID close']] }
      : { k: 'contLevel', label: 'Entry', type: 'select', opts: [['75', '75DRT entry'], ['50', '50DRT entry'], ['25', '25DRT entry']] },
    { k: 'htf', label: 'HTF bias', type: 'select', opts: HTF_DRT },
  ],
});

export const MORE_INPUTS_B: StrategyInputs[] = [
  {
    id: 'bs-trading',
    groups: [{ section: 'bs' }],
  },
  {
    id: 'pristine',
    groups: [
      {
        title: 'Pristine (Option tactics)',
        key: 'trademax.optionTactics.v1',
        path: '',
        defaults: () => ({ htfMult: 5 }),
        fields: [{ k: 'htfMult', label: 'Grade A: chart bars per higher-timeframe bar for the 20 / 40 SMA trend (0 = off)', type: 'num', min: 0, max: 50, step: 1 }],
      },
      { section: 'pristine' },
    ],
  },
  {
    id: 'double-rsi',
    groups: [{ section: 'drsi' }],
    note: 'The RSI lengths, bias, pullback, trigger, stop and target are the Double RSI pane inputs (chart → indicator settings); they are not editable here.',
  },
  {
    id: 'drt',
    groups: [drtGroup('reversal'), { section: 'drt' }],
  },
  {
    id: 'drt-cont',
    groups: [drtGroup('continuation'), { section: 'drtCont' }],
  },
  {
    id: 'drt-hhll',
    groups: [
      {
        title: 'DRT HH / LL',
        key: 'trademax.drtHhLl.v1',
        path: '',
        defaults: () => obj(DRT_HHLL_DEFAULTS),
        fields: [
          { k: 'level', label: 'Entry depth', type: 'select', opts: [['50', 'Entry at the 50DRT (equilibrium)'], ['25', 'Shallow entry: 75DRT for buys · 25DRT for sells'], ['75', 'Deep entry: 25DRT for buys · 75DRT for sells']] },
          { k: 'exitOnFlip', label: 'Exit on opposite LL / HH', type: 'bool' },
          { k: 'target', label: 'Target', type: 'select', opts: [['end', 'TP at the HH / LL'], ['ext', 'TP ½ range beyond']] },
          { k: 'htf', label: 'HTF filter', type: 'select', opts: [['off', 'No HTF filter'], ['4h', 'HTF 4h agrees'], ['1d', 'HTF 1D agrees'], ['both', 'HTF 4h + 1D agree']] },
        ],
      },
      { section: 'hhll' },
    ],
  },
  {
    id: 'drt-predictor',
    groups: [
      {
        title: 'DRT Predictor',
        key: 'trademax.drtPredictor.v1',
        path: '',
        defaults: () => obj(DRT_PRED_DEFAULTS),
        fields: [
          { k: 'pivot', label: 'Swing', type: 'select', opts: [[5, 'Swing 5'], [10, 'Swing 10'], [20, 'Swing 20']] },
          { k: 'target', label: 'Target', type: 'select', opts: [['50', 'TP 50 DRT'], ['25', 'TP 25 / 75 DRT'], ['range', 'TP range extreme']] },
          { k: 'require9am', label: '9 AM only', type: 'bool' },
        ],
      },
      { section: 'pred' },
    ],
  },
  {
    id: 'ny-orb',
    groups: [
      {
        title: 'NY 9:00 FVG scalp',
        key: 'trademax.nyOrb.v1',
        path: '',
        defaults: () => ({ bounce: true }),
        fields: [{ k: 'bounce', label: 'Bounce rule (tap + engulfing); off = Basic (FVG close)', type: 'bool' }],
      },
      { section: 'orb' },
    ],
  },
  {
    id: 'orb-930',
    groups: [
      {
        title: '9:30 Opening Range (minutes after midnight in the timezone)',
        key: 'trademax.orb930.v1',
        path: 'p',
        defaults: () => obj(ORB930_DEFAULTS),
        fields: [
          { k: 'tz', label: 'Timezone', type: 'select', opts: [['UTC', 'UTC'], ['America/New_York', 'New York'], ['Europe/London', 'London']] },
          { k: 'start', label: 'Range start (570 = 9:30)', type: 'num', min: 0, max: 1439, step: 5 },
          { k: 'rangeMin', label: 'Range length (minutes)', type: 'num', min: 1, max: 120, step: 1 },
          { k: 'lastEntry', label: 'Last entry (660 = 11:00)', type: 'num', min: 0, max: 1439, step: 5 },
          { k: 'flat', label: 'Flat at (960 = 16:00)', type: 'num', min: 0, max: 1439, step: 5 },
          { k: 'rr', label: 'Reward : risk', type: 'num', min: 0.5, max: 10, step: 0.5 },
          { k: 'stopMode', label: 'Stop', type: 'select', opts: [['dig', 'Beyond the dig / engulfing candle'], ['fvg', 'Beyond the far side of the FVG']] },
          { k: 'stopBuf', label: 'Stop buffer (× range height)', type: 'num', min: 0, max: 1, step: 0.01 },
          { k: 'retestBars', label: 'Bars to wait for the dig + engulfing', type: 'num', min: 1, max: 300, step: 1 },
          { k: 'dirs', label: 'Sides', type: 'select', opts: [['both', 'Long and short'], ['long', 'Long only'], ['short', 'Short only']] },
          { k: 'overlap', label: 'FVG may start inside the range (as in the video)', type: 'bool' },
          { k: 'strictEngulf', label: 'Strict engulfing (opens beyond the body too)', type: 'bool' },
          { k: 'closeBeyond', label: 'Engulfing closes back outside the FVG', type: 'bool' },
          { k: 'bothSides', label: 'Other side after a cancelled break', type: 'bool' },
        ],
      },
    ],
  },
  {
    id: 'ote-5step',
    groups: [
      {
        title: '5-Step OTE',
        key: 'trademax.ote5.v1',
        path: 'p',
        defaults: () => obj(OTE_DEFAULTS),
        fields: [
          { k: 'htf', label: '1 · Key level timeframe', type: 'select', opts: [[0, 'Auto (1m→15m, 5m→1H, 15m→4H)'], [900_000, '15m'], [3_600_000, '1H'], [14_400_000, '4H'], [86_400_000, '1D']] },
          { k: 'fvgAtr', label: 'Imbalance min size (× HTF ATR)', type: 'num', min: 0, max: 5, step: 0.05 },
          { k: 'maxAgeHtf', label: 'Imbalance max age (HTF candles)', type: 'num', min: 1, max: 500, step: 1 },
          { k: 'sweepLen', label: '2 · Swept swing: bars each side', type: 'num', min: 1, max: 20, step: 1 },
          { k: 'wickClose', label: 'Sweep candle must close back (wick only)', type: 'bool' },
          { k: 'bosLen', label: '3 · Structure swing: bars each side', type: 'num', min: 1, max: 20, step: 1 },
          { k: 'bosBars', label: 'BOS within (bars of the sweep)', type: 'num', min: 1, max: 500, step: 1 },
          { k: 'entry', label: '5 · Entry level', type: 'select', opts: [[0.71, '71% (the video)'], [0.786, '78.6%'], [0.886, '88.6%'], [0.618, '61.8%']] },
          { k: 'target', label: 'Target level', type: 'select', opts: [[0, 'Range low 0% (the video)'], [-0.146, '−14.6%'], [-0.272, '−27.2%'], [-0.414, '−41.4%']] },
          { k: 'targetR', label: 'Fixed R target instead (0 = off)', type: 'num', min: 0, max: 20, step: 0.5 },
          { k: 'stopBuf', label: 'Stop beyond the high (× range)', type: 'num', min: 0, max: 1, step: 0.01 },
          { k: 'minRR', label: 'Min reward : risk', type: 'num', min: 0, max: 20, step: 0.1 },
          { k: 'expiryBars', label: 'Order expires after (bars)', type: 'num', min: 1, max: 1000, step: 1 },
          { k: 'maxHold', label: 'Close a trade after (bars)', type: 'num', min: 1, max: 5000, step: 1 },
          { k: 'dirs', label: 'Sides', type: 'select', opts: [['both', 'Long and short'], ['long', 'Long only'], ['short', 'Short only']] },
        ],
      },
    ],
  },
  {
    id: 'session-ifvg',
    groups: [
      {
        title: 'Session Liquidity + IFVG (minutes after midnight in the timezone)',
        key: 'trademax.sli.v1',
        path: 'p',
        defaults: () => obj(SLI_DEFAULTS),
        fields: [
          { k: 'tz', label: 'Timezone', type: 'select', opts: [['America/New_York', 'New York (the video)'], ['UTC', 'UTC'], ['Europe/London', 'London']] },
          { k: 'asiaStart', label: 'Asia start (1200 = 20:00)', type: 'num', min: 0, max: 1439, step: 5 },
          { k: 'asiaEnd', label: 'Asia end (0 = 24:00)', type: 'num', min: 0, max: 1439, step: 5 },
          { k: 'londonStart', label: 'London start (120 = 02:00)', type: 'num', min: 0, max: 1439, step: 5 },
          { k: 'londonEnd', label: 'London end (300 = 05:00)', type: 'num', min: 0, max: 1439, step: 5 },
          { k: 'lastEntry', label: 'Last sweep / entry (660 = 11:00)', type: 'num', min: 0, max: 1439, step: 5 },
          { k: 'flat', label: 'Flat at (955 = 15:55)', type: 'num', min: 0, max: 1439, step: 5 },
          { k: 'needOther', label: 'The other Asia extreme first (the video’s order)', type: 'bool' },
          { k: 'wickClose', label: 'Sweep candle must close back inside Asia', type: 'bool' },
          { k: 'fvgAtr', label: 'FVG min size (× ATR)', type: 'num', min: 0, max: 5, step: 0.05 },
          { k: 'lookback', label: 'FVG formed up to (bars before the sweep extreme)', type: 'num', min: 1, max: 300, step: 1 },
          { k: 'stopMode', label: 'Stop', type: 'select', opts: [['fvg', 'Just beyond the FVG (the video)'], ['candle', 'Beyond the inversion candle'], ['sweep', 'Beyond the sweep extreme']] },
          { k: 'stopBuf', label: 'Stop buffer (× FVG height)', type: 'num', min: 0, max: 2, step: 0.01 },
          { k: 'minRR', label: 'Min reward : risk', type: 'num', min: 0, max: 50, step: 0.1 },
          { k: 'dirs', label: 'Sides', type: 'select', opts: [['both', 'Long and short'], ['long', 'Long only'], ['short', 'Short only']] },
        ],
      },
    ],
  },
  {
    id: 'ha-doji',
    groups: [
      {
        title: '1m Heikin-Ashi Doji Scalper (the six steps)',
        key: 'trademax.hadoji.v1',
        path: 'p',
        defaults: () => obj(HD_DEFAULTS),
        fields: [
          { k: 'emaLen', label: '1 · EMA length', type: 'num', min: 2, max: 500, step: 1 },
          { k: 'emaSrc', label: 'EMA of', type: 'select', opts: [['ha', 'Heikin-Ashi close (the video)'], ['real', 'Real close']] },
          { k: 'minPull', label: '3 · Clean pullback candles at least', type: 'num', min: 1, max: 20, step: 1 },
          { k: 'maxPull', label: 'Clean pullback candles at most (0 = any)', type: 'num', min: 0, max: 50, step: 1 },
          { k: 'wickTol', label: '"No wick" tolerance (× candle)', type: 'num', min: 0, max: 0.5, step: 0.01 },
          { k: 'dojiBody', label: '4 · Doji body at most (× range)', type: 'num', min: 0.05, max: 0.8, step: 0.05 },
          { k: 'dojiWick', label: 'Doji wicks each at least (× range)', type: 'num', min: 0, max: 0.45, step: 0.05 },
          { k: 'sizeRule', label: 'High volume: bigger than', type: 'select', opts: [['any', 'One of the last candles (the video)'], ['all', 'All of the last candles']] },
          { k: 'sizeN', label: '… of the last (candles)', type: 'num', min: 1, max: 5, step: 1 },
          { k: 'slSrc', label: '5 · Stop beyond', type: 'select', opts: [['ha', 'The Heikin-Ashi wick (the video)'], ['real', 'The real wick']] },
          { k: 'slBuf', label: 'Stop buffer (× doji range)', type: 'num', min: 0, max: 2, step: 0.05 },
          { k: 'rr', label: '6 · Reward : risk', type: 'num', min: 0.5, max: 10, step: 0.25 },
          { k: 'tpBase', label: 'Target measured from', type: 'select', opts: [['drawn', 'The drawn entry (the video)'], ['real', 'The real fill']] },
          { k: 'minRR', label: 'Min reward : risk on the real fill (0 = the video)', type: 'num', min: 0, max: 5, step: 0.1 },
          { k: 'maxHold', label: 'Close a trade after (bars)', type: 'num', min: 1, max: 1000, step: 1 },
          { k: 'session', label: 'Session', type: 'select', opts: [['any', 'Any time (the video)'], ['nyam', 'NY AM 09:30–11:30'], ['london', 'London 03:00–05:00 NY']] },
          { k: 'dirs', label: 'Sides', type: 'select', opts: [['both', 'Long and short'], ['long', 'Long only'], ['short', 'Short only']] },
        ],
      },
    ],
  },
  {
    id: 'tm-structure',
    groups: [
      {
        title: 'TM Structure Pro',
        key: 'trademax.tmStructure.v1',
        path: '',
        defaults: () => ({ tested: true, trigger: DEFAULT_SP.trigger, pivot: DEFAULT_SP.pivot, tpMode: DEFAULT_SP.tpMode, slMode: DEFAULT_SP.slMode }),
        fields: [
          { k: 'tested', label: 'Use the tested version for the timeframe (5m / 15m / 1h / 4h)', type: 'bool' },
          { k: 'trigger', label: 'Trigger', type: 'select', opts: [['bos', 'BOS with the trend'], ['choch', 'CHoCH (reversal)'], ['any', 'Any break with the trend']] },
          { k: 'pivot', label: 'Swing strength', type: 'select', opts: [[3, '3 candles'], [5, '5 candles']] },
          { k: 'tpMode', label: 'Take-profit mode', type: 'select', opts: [['traditional', 'Traditional 1R / 2R / 3R'], ['minimal', 'Minimal 0.75R / 1.25R / 2R'], ['hybrid', 'Hybrid 1R / 2R / trail']] },
          { k: 'slMode', label: 'Stop loss', type: 'select', opts: [['swing', 'Beyond the last swing'], ['atr', '1.5 × ATR']] },
        ],
      },
      { section: 'tms' },
    ],
    note: 'With "Use the tested version" on and a tested timeframe, the tested parameters replace trigger / swing / TP / stop.',
  },
  {
    id: 'pressure-flip',
    groups: [
      {
        title: 'Pressure flip (CPFE)',
        key: 'trademax.pressureFlip.v1',
        path: '',
        defaults: () => ({ mode: 'balanced', slMode: 'atr', rr: DEFAULT_PF.rr, atrMult: DEFAULT_PF.atrMult, autoBest: true, useVolume: true, useRsi: true, oneTrade: true, cooldown: DEFAULT_PF.cooldown }),
        fields: [
          { k: 'mode', label: 'Signal mode', type: 'select', opts: [['aggressive', 'aggressive'], ['balanced', 'balanced'], ['conservative', 'conservative']] },
          { k: 'slMode', label: 'Stop', type: 'select', opts: [['atr', 'atr'], ['wick', 'wick'], ['hybrid', 'hybrid']] },
          { k: 'atrMult', label: 'ATR stop multiple', type: 'num', min: 0, step: 0.1 },
          { k: 'rr', label: 'Target (R)', type: 'num', min: 0, step: 0.1 },
          { k: 'autoBest', label: 'Auto best (81-grid, past results only)', type: 'bool' },
          { k: 'useVolume', label: 'Require volume burst', type: 'bool' },
          { k: 'useRsi', label: 'Require RSI momentum flip', type: 'bool' },
          { k: 'oneTrade', label: 'Only one active trade', type: 'bool' },
          { k: 'cooldown', label: 'Cooldown (bars)', type: 'num', min: 0, step: 1 },
        ],
      },
      { section: 'pf' },
    ],
  },
];
