import type { InputField, StoreGroup, StrategyInputs } from './strategyInputs';
import { ALC_DEFAULTS, ALC_ENTRY_NAMES, AlcEntry } from '../indicators/alchemist';
import { DAY_CYCLE_DEFAULTS } from '../indicators/dayCycle';
import { HB_DEFAULTS } from '../indicators/harmonicBook';
import { KEY_LEVELS_DEFAULTS } from '../indicators/keyLevels';
import { VP_RR_DEFAULTS, VP_RR_MODES, VP_SESSION_MODES, VWAP_PROFILE_DEFAULTS } from '../indicators/vwapProfile';
import { SP_NAMES, SP_PATTERNS } from '../indicators/sevenPatterns';
import { AL_DEFAULTS, AL_FAMILIES, AlFamily } from '../indicators/tradingAlchemy';
import { TIMEFRAMES } from '../core/timeframes';
import { EXIT_FIELDS, FAM_FIELDS } from '../ui/alchemyMount';

const num = (k: string, label: string, min?: number, max?: number, step?: number): InputField => ({ k, label, type: 'num', min, max, step });
const bool = (k: string, label: string): InputField => ({ k, label, type: 'bool' });

// ── Key Levels: trademax.keyLevels.v1 → p (loadKeyLevelsUi merges KEY_LEVELS_DEFAULTS). Only the fields that change
// the reject / retest events; minTouches / maxAbove / maxBelow / tick only pick the zones drawn. ──
const KEY_LEVELS: StoreGroup = {
  title: 'Key Levels',
  key: 'trademax.keyLevels.v1',
  path: 'p',
  defaults: () => ({ ...KEY_LEVELS_DEFAULTS }),
  fields: [
    num('pivot', 'Swing length (bars each side)', 1, 50, 1),
    num('zoneAtr', 'Zone width (× ATR)', 0.05, 5, 0.05),
    num('maxZoneAtr', 'Max zone width (× ATR)', 0.1, 10, 0.1),
    num('atrLen', 'ATR length', 1, 200, 1),
    num('htfMult', 'Higher timeframe (× chart TF, 0 = off)', 0, 50, 1),
    num('htfPivot', 'HTF swing length', 1, 50, 1),
    num('maxAge', 'Drop after (bars untouched)', 10, 100000, 10),
    num('breakAtr', 'Break = close beyond by (× ATR)', 0, 5, 0.05),
    num('retestBars', 'Retest within (bars)', 1, 1000, 1),
    num('reactAtr', 'Reaction held at (× ATR)', 0, 10, 0.1),
    num('reactBars', 'Reaction window (bars)', 1, 1000, 1),
  ],
};

// ── VWAP + Session Profile: trademax.vwapProfile.v1 (loadVwapProfileUi merges the defaults; session at the top,
// the VWAP / profile maths under p, the RR box rules under rr). ──
const VP_KEY = 'trademax.vwapProfile.v1';
const VP_SESSION: StoreGroup = {
  title: 'Session',
  key: VP_KEY,
  path: '',
  defaults: () => ({ session: 'feed' }),
  fields: [{ k: 'session', label: 'Session', type: 'select', opts: VP_SESSION_MODES.map((m): [string, string] => [m.id, m.id === 'feed' ? 'Trading day (CME 18:00 NY in the Report)' : m.label]) }],
};
const VP_CALC: StoreGroup = {
  title: 'VWAP + profile',
  key: VP_KEY,
  path: 'p',
  defaults: () => ({ ...VWAP_PROFILE_DEFAULTS }),
  fields: [num('mult', 'Deviation multiplier (σ)', 0, 10, 0.1), num('valueAreaPct', 'Value area (%)', 1, 100, 1), num('rowsPerBin', 'Profile row size (× tick)', 1, 1000, 1)],
};
const VP_RR: StoreGroup = {
  title: 'RR box rules',
  key: VP_KEY,
  path: 'rr',
  defaults: () => ({ ...VP_RR_DEFAULTS }),
  fields: [
    { k: 'mode', label: 'Entry', type: 'select', opts: VP_RR_MODES.map((m): [string, string] => [m.id, m.label]) },
    num('targetFrontRows', 'Limit: target in front of next level (rows)', 0, 100, 1),
    num('minRewardRows', 'Limit: min distance to target (rows)', 0, 1000, 1),
    num('minRiskAtr', 'Limit: min stop (× ATR 14, 0 = off)', 0, 10, 0.25),
    bool('longs', 'Longs'),
    bool('shorts', 'Shorts'),
    num('rr', 'Reward : risk (1 = 1:1)', 0.25, 10, 0.25),
    num('minConfluence', 'Independent levels stacked', 1, 4, 1),
    num('maxRiskSd', 'Max stop (× σ, 0 = no limit)', 0, 10, 0.25),
    bool('requireRoom', 'Clear path to target'),
    num('tolRows', 'Stack / touch tolerance (rows)', 0, 100, 1),
    num('stopRows', 'Stop beyond wick (rows)', 0, 100, 1),
    num('minSessionBars', 'Session bars before VA counts', 1, 500, 1),
    bool('useVa', 'Use VAH / VAL / POC'),
    bool('usePrev', 'Use pVAH / pVAL / pPOC'),
    bool('useVwap', 'Use VWAP'),
    bool('useBands', 'Use ±σ'),
  ],
};

// ── AMD Cycle: trademax.dayCycle.v1 (loadDayCycleUi: mode at the top, the engine params under p). ──
const DC_KEY = 'trademax.dayCycle.v1';
const AMD_MODE: StoreGroup = {
  title: 'AMD Cycle',
  key: DC_KEY,
  path: '',
  defaults: () => ({ mode: 'both' }),
  fields: [{ k: 'mode', label: 'Cycles', type: 'select', opts: [['both', 'Day + 4H'], ['day', 'Day only'], ['4h', '4H only']] }],
};
const AMD_P: StoreGroup = {
  title: 'Phases & detection',
  key: DC_KEY,
  path: 'p',
  defaults: () => ({ ...DAY_CYCLE_DEFAULTS }),
  fields: [
    { k: 'tz', label: 'Clock', type: 'select', opts: ['America/New_York', 'Europe/London', 'Africa/Lagos', 'UTC', 'Asia/Tokyo'].map((z): [string, string] => [z, z]) },
    num('h4Man', '4H manipulation: first minutes', 1, 239, 1),
    num('h4Dis', '4H distribution until minute', 1, 240, 1),
    num('h4Offset', '4H block offset from UTC (minutes)', -720, 720, 1),
    num('sweepAtr', 'Sweep beyond the range by (× ATR)', 0, 5, 0.05),
    num('dispAtr', 'Displacement body (× ATR)', 0, 5, 0.05),
    num('atrLen', 'ATR length', 1, 200, 1),
  ],
};

// ── Alchemy: trademax.alchemy.v1 (the window merges ALC_DEFAULTS into q, AL_DEFAULTS into p). ──
const ALX_KEY = 'trademax.alchemy.v1';
const ALC: StoreGroup = {
  title: 'Alchemist SMC',
  key: ALX_KEY,
  path: 'q',
  defaults: () => ({ ...ALC_DEFAULTS }),
  fields: [
    { k: 'htfMs', label: 'HTF', type: 'select', opts: TIMEFRAMES.map(([v, l]): [number, string] => [v, l]) },
    bool('bias', 'HTF candle bias'),
    bool('premiumDiscount', 'Premium / discount (buys in discount only)'),
    num('drLen', 'Dealing range (HTF bars)', 2, 500, 1),
    { k: 'entry', label: 'Entry', type: 'select', opts: (Object.keys(ALC_ENTRY_NAMES) as AlcEntry[]).map((k): [string, string] => [k, ALC_ENTRY_NAMES[k]]) },
    { k: 'target', label: 'Target', type: 'select', opts: [['liquidity', 'Opposite liquidity (BSL / SSL / ERL)'], ['rr', 'Fixed R:R']] },
    num('minRR', 'Minimum R:R (liquidity target)', 0, 20, 0.1),
    num('rr', 'Fixed R:R', 0.1, 20, 0.1),
    bool('killzone', 'ICT kill zones only (London 02–05, NY 07–10 New York time)'),
    num('swing', 'LTF swing strength', 1, 20, 1),
    num('htfPivot', 'HTF MSNR pivot', 1, 20, 1),
    num('poiTol', 'POI touch tolerance (× ATR)', 0, 5, 0.05),
    num('poiWindow', 'Bars after the POI for sweep + shift', 1, 1000, 1),
    num('sweepBars', 'Bars to reclaim the swept level', 1, 100, 1),
    num('shiftWindow', 'Bars from sweep to shift', 1, 1000, 1),
    num('fillWindow', 'Limit valid (bars)', 1, 1000, 1),
    num('stopBuf', 'Stop buffer beyond the sweep (× ATR)', 0, 5, 0.05),
    num('maxHold', 'Max bars in trade', 1, 10000, 1),
  ],
};
const ALY_FAM: StoreGroup = {
  title: 'Alchemy strategy',
  key: ALX_KEY,
  path: '',
  defaults: () => ({ fam: 'trendCatcher' }),
  fields: [{ k: 'fam', label: 'Strategy', type: 'select', opts: AL_FAMILIES.map((f): [string, string] => [f.id, `${f.name}${f.grade === 'B' ? ' (approx.)' : ''}`]) }],
};
const savedFam = (): AlFamily => {
  try {
    const f = (JSON.parse(localStorage.getItem(ALX_KEY) ?? '{}') as { fam?: AlFamily }).fam;
    return f && FAM_FIELDS[f] ? f : 'trendCatcher';
  } catch {
    return 'trendCatcher';
  }
};
const alxField = ([k, label, kind]: (typeof EXIT_FIELDS)[number]): InputField =>
  kind === 'num' ? num(k, label) : kind === 'bool' ? bool(k, label) : { k, label, type: 'select', opts: kind.opts.map((o): [string, string] => [o, o]) };
const alyParams = (title: string, fields: InputField[]): StoreGroup => ({ title, key: ALX_KEY, path: 'p', defaults: () => ({ ...AL_DEFAULTS }), fields });

// ── Book patterns: trademax.bookPatterns.v1 (7 Patterns + Harmonics share it; sp = the pattern switches). ──
const BP_KEY = 'trademax.bookPatterns.v1';
const SP_ON: Record<string, boolean> = { pin: true, inside: true, twobar: true, failure: true, pivot: false, naked: true, cpr: true };

export const MORE_INPUTS_A: StrategyInputs[] = [
  { id: 'vwap-profile-rr', groups: [VP_SESSION, VP_CALC, VP_RR], note: 'Custom session hours and the colours are edited in the VWAP + VP window.' },
  { id: 'key-levels', groups: [KEY_LEVELS], note: 'Confluence with PDH / PDL and the opens is not used by the Report (it only ranks the zones drawn).' },
  { id: 'amd-cycle', groups: [AMD_MODE, AMD_P], note: 'The day phase clock times (Asia / London / NY from…) are edited in the AMD Cycle window.' },
  { id: 'mtf-topdown', groups: [], note: 'No inputs: the fixed 1D + 4H swing structure of the Top-down MTF panel.' },
  { id: 'alchemist', groups: [ALC], note: 'The POI types (V, A, QML, RBS…) are switched in the Alchemist SMC window.' },
  {
    id: 'alchemy',
    // Getter: the strategy fields follow the family saved now (the window shows the same per-family list).
    get groups() {
      const fam = savedFam();
      const name = AL_FAMILIES.find((f) => f.id === fam)?.name ?? fam;
      const famFields = FAM_FIELDS[fam].map(alxField);
      return [ALY_FAM, ...(famFields.length ? [alyParams(name, famFields)] : []), alyParams('Exit layer (Alchemy exits)', EXIT_FIELDS.map(alxField))];
    },
  },
  {
    id: 'seven-patterns',
    groups: [
      { title: '7 Patterns', key: BP_KEY, path: '', defaults: () => ({ spTrend: false, spMinConf: 1 }), fields: [bool('spTrend', 'Only with the EMA-50 trend'), num('spMinConf', 'Minimum confluence (patterns on the same bar ±1)', 1, 7, 1)] },
      { title: 'Patterns', key: BP_KEY, path: 'sp', defaults: () => ({ ...SP_ON }), fields: SP_PATTERNS.map((p) => bool(p, `${SP_NAMES[p]}${p === 'pivot' ? ' (noisy)' : ''}`)) },
      { section: 'seven' },
    ],
  },
  {
    id: 'harmonics',
    groups: [
      { title: 'Harmonics', key: BP_KEY, path: '', defaults: () => ({ hbSwing: HB_DEFAULTS.swingK }), fields: [num('hbSwing', 'Swing size in ATRs (smaller = more, smaller patterns)', 0.5, 8, 0.5)] },
      { section: 'harm' },
    ],
  },
];
