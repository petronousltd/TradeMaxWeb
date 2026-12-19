/**
 * Report / optimizer strategies for the EBP Suite (src/indicators/ebpSuite.ts, chart window src/ui/ebpSuiteMount.ts,
 * store trademax.ebpSuite.v1 → p): one per model so the Report compares them —
 *   ebp-m5  Intraday prop (M30 / H1 EBP at a key level, 0.5 limit for the next candle, prop-maths target);
 *   ebp-m3  H4 candle (NY windows, 0.25–0.5 entry, past-0.75 stop, 2R; pin-bar variant);
 *   ebp-m4  Daily bias (daily EBP → DOL, 4H / 1H FVG + MSS + retest).
 * Each asks the venue for real 1H and 1D history (needs.htf): Vest gives 500 candles per timeframe, so the 4H and daily
 * models have months of candles even on a short chart. Imports only TYPES from strategies.ts / strategyInputs.ts.
 */
import type { CrtBar } from '../indicators/crt';
import { EBP_DEFAULTS, runEbpSuite, type EbpModelId, type EbpParams, type EbpSetup } from '../indicators/ebpSuite';
import type { BtTrade, SetupDraw } from './metrics';
import type { ReportStrategy } from './strategies';
import type { InputField, StrategyInputs } from './strategyInputs';

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
export const EBP_KEY = 'trademax.ebpSuite.v1';

/** The saved engine settings (the chart window's). */
export function loadEbpParams(): EbpParams {
  try {
    const v = JSON.parse(localStorage.getItem(EBP_KEY) ?? '{}') as { p?: Partial<EbpParams> };
    return { ...EBP_DEFAULTS, ...(v.p ?? {}) };
  } catch {
    return { ...EBP_DEFAULTS };
  }
}

const tfName = (ms: number) => (ms >= D ? `${ms / D}D` : ms >= H ? `${ms / H}H` : `${ms / M}m`);
const tone = (d: number) => (d === 1 ? 'bull' : 'bear') as 'bull' | 'bear';

function draw(s: EbpSetup, tEnd: number): SetupDraw[] {
  const d: SetupDraw[] = [
    { k: 'zone', t0: s.t, t1: s.t + s.tf, p0: s.hi, p1: s.lo, tone: tone(s.dir), label: `${s.model} ${s.kind === 'pin' ? 'PIN' : 'EBP'} ${tfName(s.tf)}` },
    { k: 'line', t0: s.t, t1: tEnd, p0: s.levels[2], tone: 'key', dash: true, label: '0.5' },
    { k: 'line', t0: s.t, t1: tEnd, p0: s.target, tone: 'info', dash: true, label: s.model === 'M4' ? 'DOL' : `${s.rr.toFixed(1)}R` },
  ];
  if (s.locPrice !== undefined) d.push({ k: 'line', t0: s.t - 3 * s.tf, t1: s.t + s.tf, p0: s.locPrice, tone: 'key', label: s.locLabel ?? 'Liquidity / FVG' });
  if (s.fvg) d.push({ k: 'zone', t0: s.fvg.t, t1: tEnd, p0: s.fvg.top, p1: s.fvg.bottom, tone: tone(s.dir), label: 'FVG' });
  if (s.mss) d.push({ k: 'mark', t: s.mss.t, p: s.mss.price, label: 'MSS', tone: 'info', below: s.dir === 1 });
  return d;
}

/** Engine setups → Report trades: closed ones for the statistics, open / waiting ones chart-only. */
export function ebpTrades(setups: readonly EbpSetup[], symbol: string, venue: string, lastT: number): BtTrade[] {
  const out: BtTrade[] = [];
  for (const s of setups) {
    const closed = s.r !== undefined && s.tFill !== undefined && s.tExit !== undefined && (s.status === 'win' || s.status === 'loss' || s.status === 'timeout');
    const how = `${s.model}${s.window ? ` ${s.window}` : ''}${s.location && s.location !== 'none' ? ` · ${s.locLabel}` : ''} · ${s.status}`;
    if (closed) out.push({ symbol, venue, dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: s.r!, how, tFill: s.tFill!, tExit: s.tExit!, draw: draw(s, s.tExit!) });
    else if (s.status === 'open' || s.status === 'pending')
      out.push({ symbol, venue, dir: s.dir, entry: s.entry, sl: s.stop, tp: s.target, r: 0, how, tFill: s.tFill ?? lastT, tExit: lastT, open: true, pending: s.tFill === undefined, draw: draw(s, lastT) });
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}

const modelTf = (m: EbpModelId, p: EbpParams) => (m === 'M5' ? p.m5Tf : m === 'M3' ? 4 * H : p.m4EntryTf);
const only = (m: EbpModelId): Partial<EbpParams> => ({ m3: m === 'M3', m4: m === 'M4', m5: m === 'M5' });

function strategy(m: EbpModelId, id: string, name: string, about: () => string, defaultTf: number): ReportStrategy {
  return {
    id,
    name,
    group: 'Patterns',
    warmDays: m === 'M5' ? 5 : 20,
    about,
    defaultTf,
    tfProblem: (tf) => {
      const need = modelTf(m, loadEbpParams());
      return tf <= need && need % tf === 0 ? '' : `needs ${tfName(need)} or a timeframe that divides it`;
    },
    // Real venue candles: 1H (→ NY 4H candles, the 1H entry), 1D (the daily EBP / bias) and the M5 timeframe.
    needs: () => {
      const p = loadEbpParams();
      return { htf: [{ tf: H, count: 1000 }, { tf: D, count: 400 }, ...(m === 'M5' && p.m5Tf < H ? [{ tf: p.m5Tf, count: 1000 }] : []), ...(m === 'M4' && p.m4EntryTf === 4 * H ? [{ tf: 4 * H, count: 600 }] : [])] };
    },
    run: (bars: CrtBar[], symbol, venue, tf, ctx) => {
      const p = { ...loadEbpParams(), ...only(m) };
      const r = runEbpSuite({ bars, barMs: tf, ext: ctx?.ext, symbol }, p);
      return ebpTrades(r.setups, symbol, venue, bars[bars.length - 1]?.t ?? 0);
    },
  };
}

export const EBP_STRATEGIES: ReportStrategy[] = [
  strategy('M5', 'ebp-m5', 'EBP Suite · M5 intraday prop (M30 / H1)', () => {
    const p = loadEbpParams();
    return `${tfName(p.m5Tf)} EBP at an FVG / liquidity, 0.5 limit for the next candle; target ${p.targetMode === 'prop' ? `prop maths (${p.profitTargetPct}% target)` : p.targetMode}. Your EBP Suite settings.`;
  }, 30 * M),
  strategy('M3', 'ebp-m3', 'EBP Suite · M3 H4 candle (NY windows)', () => 'NY 4H EBP / pin bar → the next 4H window, 0.25–0.5 entry, stop past 0.75, 2R. Your EBP Suite settings.', H),
  strategy('M4', 'ebp-m4', 'EBP Suite · M4 daily bias → DOL', () => `Daily EBP → DOL, ${tfName(loadEbpParams().m4EntryTf)} FVG + MSS + retest entry. Your EBP Suite settings.`, H),
];

/* ── ⚙ Inputs (optimizer) ── */
const num = (k: keyof EbpParams, label: string, min: number, max: number, step: number): InputField => ({ k, label, type: 'num', min, max, step });
const bool = (k: keyof EbpParams, label: string): InputField => ({ k, label, type: 'bool' });
const sel = (k: keyof EbpParams, label: string, opts: Array<[string | number, string]>): InputField => ({ k, label, type: 'select', opts });
const P = () => ({ ...EBP_DEFAULTS }) as unknown as Record<string, unknown>;
const common = (title: string): StrategyInputs['groups'][number] => ({
  title,
  key: EBP_KEY,
  path: 'p',
  defaults: P,
  fields: [
    sel('side', 'Direction', [['both', 'Both'], ['bull', 'Longs only'], ['bear', 'Shorts only']]),
    bool('priorOpposite', 'Prior candle must be the opposite colour'),
    num('minBodyPct', 'Min EBP body, % of range (0 = off)', 0, 80, 5),
    num('minRangeAtr', 'Min EBP range × ATR (0 = off)', 0, 2, 0.1),
    num('slBufferPts', 'Stop buffer (points)', 0, 20, 0.5),
    num('maxHold', 'Max candles in trade', 2, 48, 1),
  ],
});
const prop = (): StrategyInputs['groups'][number] => ({
  title: 'Prop account',
  key: EBP_KEY,
  path: 'p',
  defaults: P,
  fields: [
    sel('profitTargetPct', 'Profit target', [[5, '5 %'], [10, '10 %'], [20, '20 %']]),
    num('maxDDPct', 'Max drawdown %', 2, 12, 1),
    sel('riskMode', 'Risk per trade', [['full', 'Full DD (as in the video)'], ['frac', 'DD ÷ trades to pass'], ['fixed', 'Fixed %']]),
    num('tradesToPass', 'Trades to pass (DD ÷)', 1, 10, 1),
    num('fixedRiskPct', 'Fixed risk %', 0.25, 3, 0.25),
  ],
});
export const EBP_INPUTS: StrategyInputs[] = [
  {
    id: 'ebp-m5',
    note: 'Same settings as the EBP Suite window (trademax.ebpSuite.v1). Real venue candles: on Vest 500 per timeframe (30m ≈ 10 days, 1H ≈ 3 weeks).',
    groups: [
      {
        title: 'M5 · intraday prop',
        key: EBP_KEY,
        path: 'p',
        defaults: P,
        fields: [
          sel('m5Tf', 'EBP timeframe', [[30 * M, 'M30'], [H, 'H1']]),
          sel('m5Loc', 'Key level required', [['any', 'FVG or liquidity'], ['fvg', 'FVG only'], ['liq', 'Liquidity only'], ['off', 'Off']]),
          bool('m5NeedBias', 'Also require the daily / 4H bias'),
          bool('m5Po3', 'PO3: only after price trades past the next open'),
          sel('m5SlRef', 'Stop beyond', [['prior', 'The swept (prior) candle — notes & video'], ['ebp', 'The EBP extreme']]),
          sel('targetMode', 'Target', [['prop', 'Prop maths (target % ÷ risk %)'], ['funded', 'Funded 3R (½ at 2.8R, needs bias)'], ['fixed', 'Fixed R']]),
          bool('propRound', 'Round the prop R up (0.9 / 1.7)'),
          num('fixedR', 'Fixed R', 0.5, 5, 0.1),
          num('eqTolAtr', 'Equal highs / lows tolerance × ATR', 0, 0.5, 0.05),
          num('liqLookback', 'Liquidity / FVG lookback (candles)', 10, 200, 10),
          num('pivotLen', 'Swing length', 2, 6, 1),
        ],
      },
      common('EBP rules'),
      prop(),
    ],
  },
  {
    id: 'ebp-m3',
    note: 'Same settings as the EBP Suite window. 4H candles are New York candles built from the venue’s 1H history.',
    groups: [
      {
        title: 'M3 · H4 candle',
        key: EBP_KEY,
        path: 'p',
        defaults: P,
        fields: [
          bool('m3PreNy', 'Pre-NY window (02:00 candle)'),
          bool('m3Am', 'AM window (06:00 candle)'),
          bool('m3Pm', 'PM window (10:00 candle)'),
          sel('m3Entry', 'Entry', [['q50', 'Limit at 0.5'], ['q25', 'Limit at 0.25'], ['scale', 'Scale 0.25 + 0.5']]),
          sel('m3Sl', 'Stop', [['q75', 'Past 0.75'], ['ext', 'Past the candle extreme']]),
          bool('m3Po3', 'PO3 gate'),
          bool('m3Pin', 'Pin-bar variant (needs an FVG)'),
          sel('m3PinFvgTf', 'Pin FVG on', [['same', '4H'], ['lower', '1H']]),
          num('m3TargetR', 'Target R', 1, 4, 0.25),
        ],
      },
      common('EBP rules'),
    ],
  },
  {
    id: 'ebp-m4',
    note: 'Same settings as the EBP Suite window. Daily candles: the venue’s (Vest: UTC days) or New York 18:00 sessions.',
    groups: [
      {
        title: 'M4 · daily bias → DOL',
        key: EBP_KEY,
        path: 'p',
        defaults: P,
        fields: [
          sel('m4EntryTf', 'Entry timeframe', [[4 * H, '4H'], [H, '1H']]),
          num('m4MaxDays', 'Days to find the entry', 1, 10, 1),
          num('m4MinRR', 'Min reward : risk to the DOL', 0.5, 4, 0.25),
          sel('dailySource', 'Daily candles', [['venue', 'The venue’s'], ['ny', 'New York 18:00 sessions']]),
          num('pivotLen', 'MSS swing length', 2, 6, 1),
        ],
      },
      common('EBP rules'),
    ],
  },
];
