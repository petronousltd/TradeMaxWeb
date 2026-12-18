/**
 * Report / optimizer strategies for the APA window (src/ui/confEntryMount.ts, Indicators → ICT/SMC → APA):
 *  - 'apa'    — "APA on chart": every APA setup the window trades (OB shift entries, area-of-liquidity returns,
 *               liquidity engineering), as your module ticks choose;
 *  - 'le-fmd' — "LE / FMD on chart": liquidity engineering only (the window's leOnly mode: apaParamsOf forces
 *               modules { ob: false, aol: false, le: true }).
 *
 * Both run runApa (src/indicators/apa.ts) on the chart's closed candles with the window's saved settings
 * (localStorage 'trademax.confEntry.v1': ceParamsOf / apaParamsOf), and count each setup's own outcome R exactly as the
 * window's dashboard and the APA scan do (setups with an `outcome` → outcome.r; fill = entryI, exit = outcome.exitI).
 * Timeframe coordination: the bias timeframe's structure (runConfEntry trend) from real higher-timeframe candles
 * (needs → ctx.ext, as the window fetches them), else candles resampled from the chart bars; only HTF candles closed
 * by the setup bar's close count, as in the window. The user's drawn Fib is chart-only and not used here.
 *
 * Imports only types from strategies.ts (it imports this file).
 */
import type { CrtBar } from '../indicators/crt';
import { resampleCrt } from '../indicators/crt';
import { CeBar, CeOB, runConfEntry } from '../indicators/confEntry';
import { ApaResult, runApa } from '../indicators/apa';
import { barAfter, TIMEFRAMES } from '../core/timeframes';
import { apaBiasTf, apaParamsOf, CE_UI_DEFAULTS, ceParamsOf, ConfEntrySettings, loadConfEntrySettings } from '../ui/confEntryMount';
import type { BtTrade, DrawTone, SetupDraw } from './metrics';
import type { ReportStrategy, RunCtx } from './strategies';
import type { InputField, StoreGroup, StrategyInputs } from './strategyInputs';

const M = 60_000;
const H = 60 * M;
/** The APA window's store (confEntryMount.ts KEY). */
export const APA_STORE_KEY = 'trademax.confEntry.v1';
/** HTF candles the window loads for the bias (fetchHistoryBars(…, 400)). */
const HTF_COUNT = 400;

const tfName = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= H ? `${ms / H}H` : `${ms / M}m`);
const toneOf = (dir: number): DrawTone => (dir === 1 ? 'bull' : 'bear');

// ── ⚙ Inputs (the window's own store, top level) ──
const MODULE_FIELDS: InputField[] = [
  { k: 'modOb', label: 'Shift entry: valid order block (FVG + BOS + engulf, in premium / discount)', type: 'bool' },
  { k: 'modAol', label: 'Area of liquidity: the first return to a fresh AOL', type: 'bool' },
  { k: 'aolT1', label: 'AOL type 1 (same colour, sweep, engulfing close)', type: 'bool' },
  { k: 'aolT2', label: 'AOL type 2 (opposite colour, sweep)', type: 'bool' },
  { k: 'aolT3', label: 'AOL type 3 (opposite colour, no sweep)', type: 'bool' },
  { k: 'aolMinAtr', label: 'AOL candle 2 at least (× ATR)', type: 'num', min: 0, max: 3, step: 0.1 },
  { k: 'aolWithTrend', label: 'AOL only with the chart structure', type: 'bool' },
  { k: 'modLe', label: 'Liquidity engineering (level → thrust → back inside → CHoCH)', type: 'bool' },
];
const LE_FIELDS: InputField[] = [{ k: 'leWindow', label: 'LE: thrust / CHoCH within (candles)', type: 'num', min: 5, max: 200, step: 5 }];
const STRUCTURE_FIELDS: InputField[] = [
  { k: 'pivot', label: 'Swing length (bars each side)', type: 'num', min: 2, max: 20, step: 1 },
  { k: 'bosByClose', label: 'BOS by a close (off = a wick)', type: 'bool' },
];
const OB_FIELDS: InputField[] = [
  { k: 'obBody', label: 'OB from the candle body (off = wick to wick)', type: 'bool' },
  { k: 'fvgLook', label: 'FVG within the first … candles', type: 'num', min: 1, max: 10, step: 1 },
  { k: 'minFvgAtr', label: 'Minimum FVG (× ATR)', type: 'num', min: 0, max: 2, step: 0.05 },
  { k: 'bosWindow', label: 'BOS within … candles', type: 'num', min: 2, max: 100, step: 1 },
  { k: 'engulf', label: 'Engulf', type: 'select', opts: [['strict', 'Strict: closes beyond the OB low / high'], ['loose', 'Loose: closes beyond the OB open']] },
  { k: 'inZone', label: 'In premium / discount', type: 'select', opts: [['edge', 'The whole OB'], ['mid', 'The OB 50 %']] },
  { k: 'entry', label: 'Entry (OB / AOL)', type: 'select', opts: [['edge', 'Limit at the edge (first touch)'], ['mid', '50 % (mean threshold)']] },
];
const EXIT_FIELDS: InputField[] = [
  { k: 'bufAtr', label: 'Stop buffer beyond the zone / FMD (× ATR)', type: 'num', min: 0, max: 2, step: 0.05 },
  { k: 'tpMode', label: 'Target', type: 'select', opts: [['fib0', 'Fib 0 (the leg low / high)'], ['r', 'A fixed R']] },
  { k: 'fixedR', label: 'Fixed R', type: 'num', min: 0.5, max: 10, step: 0.5 },
  { k: 'minRR', label: 'Skip trades with RR below', type: 'num', min: 0, max: 10, step: 0.5 },
  { k: 'expiry', label: 'A setup waits … candles for its touch', type: 'num', min: 5, max: 500, step: 5 },
  { k: 'maxHold', label: 'Time exit after … candles', type: 'num', min: 5, max: 500, step: 5 },
];
const HTF_FIELDS: InputField[] = [
  { k: 'coordination', label: 'Trade only when the higher timeframe agrees', type: 'bool' },
  { k: 'htfTf', label: 'Higher timeframe', type: 'select', opts: [[0, "The book's cycle (3m→15m, 15m→1H, 1H→1D, 5m→30m, 30m→4H, 4H→1W)"], ...TIMEFRAMES] },
];
const defaults = () => ({ ...CE_UI_DEFAULTS }) as unknown as Record<string, unknown>;
const grp = (title: string, fields: InputField[]): StoreGroup => ({ title, key: APA_STORE_KEY, path: '', defaults, fields });

export const APA_INPUTS: StrategyInputs[] = [
  {
    id: 'apa',
    note: 'The APA window’s own settings (APA settings). The Fib you draw on the chart is chart-only and not used by the backtest.',
    groups: [grp('APA · entry modules', [...MODULE_FIELDS, ...LE_FIELDS]), grp('Structure', STRUCTURE_FIELDS), grp('Order block & entry', OB_FIELDS), grp('Stop, target & timing', EXIT_FIELDS), grp('Timeframe coordination', HTF_FIELDS)],
  },
  {
    id: 'le-fmd',
    note: 'The APA window’s own settings (shared with APA on chart); only liquidity engineering is traded. The Fib you draw on the chart is chart-only.',
    groups: [grp('Liquidity engineering', [...STRUCTURE_FIELDS, ...LE_FIELDS]), grp('Stop, target & timing', EXIT_FIELDS), grp('Timeframe coordination', HTF_FIELDS)],
  },
];

/** The window's own number ranges (confEntryMount FORM): it clamps saved values into them when it mounts. */
const WINDOW_RANGE: Record<string, [number, number, boolean]> = {
  pivot: [2, 20, true], fvgLook: [1, 10, true], minFvgAtr: [0, Infinity, false], bosWindow: [2, 100, true], bufAtr: [0, Infinity, false],
  fixedR: [0.5, Infinity, false], minRR: [0, Infinity, false], expiry: [5, 1000, true], maxHold: [5, 1000, true], aolMinAtr: [0, Infinity, false], leWindow: [5, 200, true],
};
/** The saved settings as the window uses them (numbers clamped into the window's ranges). */
export function apaStore(): ConfEntrySettings {
  const S = loadConfEntrySettings();
  const rec = S as unknown as Record<string, unknown>;
  for (const [k, [lo, hi, int]] of Object.entries(WINDOW_RANGE)) {
    const v = rec[k];
    if (typeof v !== 'number') continue;
    let x = Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
    if (int) x = Math.round(x);
    rec[k] = x;
  }
  return S;
}

/**
 * The higher timeframe's structure at time t (1 / −1 / 0), from the last HTF candle closed by t. `ext`: the venue's
 * real candles (as the window fetches them); else the chart bars resampled (closed candles only).
 */
export function apaHtfBias(bars: readonly CrtBar[], chartTf: number, S: ConfEntrySettings, ext?: readonly CrtBar[]): ((t: number) => number) | undefined {
  if (!S.coordination || !bars.length) return undefined;
  const htfTf = apaBiasTf(S, chartTf);
  const end = bars[bars.length - 1].t + chartTf;
  const src: CeBar[] = (ext?.length ? ext.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c })) : resampleCrt(bars, htfTf)).filter((c) => barAfter(c.t, htfTf) <= end);
  // As the window and the scan: under 30 closed HTF candles there is no HTF structure and no coordination gate.
  if (src.length < 30) return undefined;
  const trend = runConfEntry(src, ceParamsOf(S)).trend;
  const close = src.map((c) => barAfter(c.t, htfTf));
  return (t: number) => {
    let lo = 0, hi = src.length - 1, k = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (close[m] <= t) {
        k = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    return k >= 0 ? trend[k] : 0;
  };
}

/** runApa as the window runs it ('le' = the "LE / FMD on chart" mode). No drawn Fib (chart-only). */
export function apaRun(bars: readonly CrtBar[], tf: number, mode: 'apa' | 'le', ctx?: RunCtx, S: ConfEntrySettings = apaStore()): ApaResult {
  const htfBiasAt = apaHtfBias(bars, tf, S, ctx?.ext?.[apaBiasTf(S, tf)]);
  const ce: CeBar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  return runApa(ce, ceParamsOf(S), apaParamsOf({ ...S, leOnly: mode === 'le' }), htfBiasAt ? { htfBiasAt } : {});
}

const tAt = (bars: readonly CrtBar[], i: number | undefined): number => bars[Math.max(0, Math.min(bars.length - 1, i ?? bars.length - 1))].t;

/** What the window draws for a setup: its zone (OB / AOL box, LE level → FMD), the CHoCH / FMD for LE, SL / TP. */
function apaDraw(bars: readonly CrtBar[], res: ApaResult, o: CeOB): SetupDraw[] {
  const tone = toneOf(o.dir);
  const tEnd = tAt(bars, o.outcome?.exitI);
  const tIn = tAt(bars, o.entryI ?? o.vI);
  const d: SetupDraw[] = [];
  if (o.module === 'LE') {
    const le = res.les.find((x) => x.chochI === o.vI && x.level === o.entry);
    d.push({ k: 'line', t0: tAt(bars, le?.levelI ?? o.i), t1: tEnd, p0: o.entry, tone: 'key', label: 'LE level' });
    if (le) {
      d.push({ k: 'mark', t: tAt(bars, le.fmdI), p: le.fmd, label: 'FMD', tone: 'info', below: le.dir === 1 });
      d.push({ k: 'line', t0: tAt(bars, le.thrustI), t1: tAt(bars, le.chochI), p0: le.chochPrice, tone, dash: true, label: 'CHoCH' });
    }
  } else d.push({ k: 'zone', t0: tAt(bars, o.i), t1: tIn, p0: o.top, p1: o.bot, tone, label: o.module === 'AOL' ? (o.tag ?? 'AOL') : 'OB ✓FVG ✓BOS ✓ENG' });
  d.push({ k: 'line', t0: tIn, t1: tEnd, p0: o.stop, tone: 'bear', dash: true, label: 'SL' });
  if (o.tp1 !== undefined) d.push({ k: 'line', t0: tIn, t1: tEnd, p0: o.tp1, tone: 'bull', dash: true, label: 'TP1' });
  d.push({ k: 'line', t0: tIn, t1: tEnd, p0: o.tp2, tone: 'bull', dash: true, label: 'TP2' });
  return d;
}

/** The setups → Report trades: closed ones with the engine's R; live / waiting ones as chart-only opportunities. */
export function apaTrades(bars: readonly CrtBar[], symbol: string, venue: string, res: ApaResult): BtTrade[] {
  const out: BtTrade[] = [];
  const last = bars[bars.length - 1];
  if (!last) return out;
  for (const o of res.setups) {
    if (!o.valid) continue;
    const name = o.module === 'OB' || !o.module ? 'OB shift' : (o.tag ?? o.module);
    if (o.state === 'entered' && o.entryI !== undefined && o.fill !== undefined) {
      if (!((o.fill - o.stop) * o.dir > 0)) continue;
      const f = bars[o.entryI];
      if (o.outcome) {
        const e = bars[Math.min(o.outcome.exitI, bars.length - 1)];
        out.push({ symbol, venue, dir: o.dir, entry: o.fill, sl: o.stop, tp: o.tp2, r: o.outcome.r, how: `${name} · ${o.outcome.how}`, tFill: f.t, tExit: e.t, draw: apaDraw(bars, res, o) });
      } else {
        const risk = Math.abs(o.fill - o.stop);
        out.push({ symbol, venue, dir: o.dir, entry: o.fill, sl: o.stop, tp: o.tp2, r: ((last.c - o.fill) * o.dir) / risk, how: 'open', tFill: f.t, tExit: last.t, open: true, draw: apaDraw(bars, res, o) });
      }
    } else if (o.state === 'waiting' && (o.entry - o.stop) * o.dir > 0) {
      out.push({ symbol, venue, dir: o.dir, entry: o.entry, sl: o.stop, tp: o.tp2, r: 0, how: 'waiting', tFill: last.t, tExit: last.t, open: true, pending: true, draw: apaDraw(bars, res, o) });
    }
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}

const needs = (tf: number) => {
  const S = apaStore();
  return S.coordination ? { htf: [{ tf: apaBiasTf(S, tf), count: HTF_COUNT }] } : {};
};
const htfText = (S: ConfEntrySettings) =>
  S.coordination ? `only with the ${S.htfTf > 0 ? tfName(S.htfTf) : "book's cycle"} higher timeframe's structure (real HTF candles, closed only)` : 'no timeframe coordination';
const exitText = (S: ConfEntrySettings) =>
  `target ${S.tpMode === 'fib0' ? 'Fib 0 of the leg' : `${S.fixedR}R`} (50 % at TP1 = the nearest swing, then break-even), RR ≥ ${S.minRR}, time exit after ${S.maxHold} candles`;

export const APA_STRATEGIES: ReportStrategy[] = [
  {
    id: 'apa',
    name: 'APA (OB shift · AOL · liquidity engineering)',
    group: 'Liquidity & SMC',
    warmDays: 5,
    about: () => {
      const S = apaStore();
      const mods = [S.modOb && 'valid OB shift entries in premium / discount', S.modAol && `AOL returns (${(['T1', 'T2', 'T3'] as const).filter((k) => S[`aol${k}`]).join('/') || 'no types'})`, S.modLe && 'liquidity engineering'].filter(Boolean).join(' · ');
      return `APA on chart: ${mods || 'no modules on'}; limit at the ${S.entry === 'mid' ? '50 %' : 'edge'} on the first return, stop beyond the zone / FMD + ${S.bufAtr} ATR, ${exitText(S)}; ${htfText(S)}. Your APA settings; R per setup exactly as the window's and the scan's stats count it. The Fib you draw on the chart is chart-only (not used).`;
    },
    defaultTf: 15 * M,
    tfProblem: () => '',
    needs,
    run: (bars, symbol, venue, tf, ctx) => (bars.length < 40 ? [] : apaTrades(bars, symbol, venue, apaRun(bars, tf, 'apa', ctx))),
  },
  {
    id: 'le-fmd',
    name: 'LE / FMD (liquidity engineering: level → thrust → CHoCH)',
    group: 'Liquidity & SMC',
    warmDays: 5,
    about: () => {
      const S = apaStore();
      return `LE / FMD on chart: a swing level, a thrust through it (FMD) and a close back inside within 3 candles, then a CHoCH within ${S.leWindow} candles → limit back at the level, stop beyond the FMD + ${S.bufAtr} ATR, ${exitText(S)}; ${htfText(S)}. Your APA settings; R per setup as the window counts it. The Fib you draw on the chart is chart-only (not used).`;
    },
    defaultTf: 15 * M,
    tfProblem: () => '',
    needs,
    run: (bars, symbol, venue, tf, ctx) => (bars.length < 40 ? [] : apaTrades(bars, symbol, venue, apaRun(bars, tf, 'le', ctx))),
  },
];
