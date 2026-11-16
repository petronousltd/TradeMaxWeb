/**
 * Confirmation Entry on the chart (Pack 12) — Indicators & Strategies → CONF ENTRY: "Conf. entry on chart", settings,
 * scan. Draws src/indicators/confEntry.ts on the chart's closed candles:
 *  - the auto Fib of the current leg (0 / 0.5 / 1, optional 0.618 / 0.705 / 0.79) with price tags, the 0.5 in green,
 *    the premium (bearish) or discount (bullish) zone shaded;
 *  - BOS lines and swing labels (HH / HL / LH / LL, optional);
 *  - valid order blocks (grey box, "OB ✓FVG ✓BOS ✓ENG", dashed 50 %), failed candidates with ✗ the failed rule (optional);
 *  - a TradingView-style position box for each trade: red stop area, green target area, "Stop: 0.00090 (0.067%)",
 *    "Target …", "Risk/reward ratio 3.88", the risk amount, and the result;
 *  - a dashboard: trend, Fib, where price is in it, the newest OB and its state, the last 20 trades.
 * Alerts (text or JSON) when a candle closes: structure flips, valid OB, OB touched (= entry), TP2 / SL, invalid.
 * Nothing is traded.
 *
 * Usage (main.ts): mountConfEntry({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { CE_DEFAULTS, CeBar, ceFibLevel, ceLegPos, CeParams, runConfEntry } from '../indicators/confEntry';
import { APA_DEFAULTS, apaHigherTf, ApaParams, ApaResult, runApa } from '../indicators/apa';
import { fetchHistoryBars } from '../feeds/history';
import { CalcMarket, calcCfgOf, calcLines, sizeCalc } from '../exec/sizeCalc';
import type { ChartTransform, ChartView } from './chart';
import { LP } from './labelBoard';

const KEY = 'trademax.confEntry.v1';

export interface ConfEntrySettings extends CeParams {
  enabled: boolean;
  showFib: boolean;
  showExtraFib: boolean;
  shadeZone: boolean;
  showStructure: boolean;
  showSwings: boolean;
  showFailed: boolean;
  showTrades: boolean;
  showDashboard: boolean;
  /** How many of the newest valid OBs / trades to draw. */
  maxObs: number;
  riskAmount: number;
  alerts: boolean;
  alertJson: boolean;
  /** Fibs the user drew, per chart (feed | symbol | timeframe): 1.0 → 0.0 with the candle times of the two points. */
  drawn: Record<string, DrawnFib>;
  // ── APA modules (the book): OB shift entry, areas of liquidity (types 1–3), liquidity engineering ──
  modOb: boolean;
  modAol: boolean;
  modLe: boolean;
  aolT1: boolean;
  aolT2: boolean;
  aolT3: boolean;
  aolMinAtr: number;
  aolWithTrend: boolean;
  leWindow: number;
  /** Timeframe coordination: trade only with the higher timeframe's structure. htfTf 0 = the book's cycle. */
  coordination: boolean;
  htfTf: number;
  showAol: boolean;
  showConsumed: boolean;
  showLe: boolean;
  // ── "LE / FMD on chart": only liquidity engineering (level, thrust, FMD, CHoCH) and its long / short boxes, each box
  // sized live by the small-move calculator (src/exec/sizeCalc.ts) ──
  leOnly: boolean;
  leAccount: number;
  leRiskPct: number;
  /** Profit goal $ (0 = 5 × the risk). */
  leGoal: number;
  leMarket: 'auto' | CalcMarket;
  leMultiplier: number;
  /** Futures commission $ per contract (round trip). */
  leCommission: number;
}

/** The APA engine parameters from the saved settings. */
export const apaParamsOf = (s: ConfEntrySettings): ApaParams => ({
  // "LE / FMD on chart": liquidity engineering only.
  modules: s.leOnly ? { ob: false, aol: false, le: true } : { ob: s.modOb, aol: s.modAol, le: s.modLe },
  aolTypes: { T1: s.aolT1, T2: s.aolT2, T3: s.aolT3 },
  aolMinAtr: s.aolMinAtr,
  aolWithTrend: s.aolWithTrend,
  leWindow: s.leWindow,
  coordination: s.coordination,
});
/** The timeframe that sets the bias for a chart timeframe (the setting, or the book's cycle). */
export const apaBiasTf = (s: ConfEntrySettings, chartTf: number) => (s.htfTf > chartTf ? s.htfTf : apaHigherTf(chartTf));

export interface DrawnFib {
  dir: 1 | -1;
  hi: number;
  lo: number;
  hiT: number;
  loT: number;
}

export const CE_UI_DEFAULTS: ConfEntrySettings = {
  ...CE_DEFAULTS,
  enabled: false,
  showFib: true,
  showExtraFib: false,
  shadeZone: true,
  showStructure: true,
  showSwings: false,
  showFailed: false,
  showTrades: true,
  showDashboard: true,
  maxObs: 6,
  riskAmount: 750,
  alerts: true,
  alertJson: false,
  drawn: {},
  modOb: APA_DEFAULTS.modules.ob,
  modAol: APA_DEFAULTS.modules.aol,
  modLe: APA_DEFAULTS.modules.le,
  aolT1: true,
  aolT2: true,
  aolT3: true,
  aolMinAtr: APA_DEFAULTS.aolMinAtr,
  aolWithTrend: APA_DEFAULTS.aolWithTrend,
  leWindow: APA_DEFAULTS.leWindow,
  coordination: APA_DEFAULTS.coordination,
  htfTf: 0,
  showAol: true,
  leOnly: false,
  leAccount: 10_000,
  leRiskPct: 1,
  leGoal: 0,
  leMarket: 'auto',
  leMultiplier: 100,
  leCommission: 0,
  showConsumed: false,
  showLe: true,
};

/** Saved settings (also read by the scan). */
export function loadConfEntrySettings(): ConfEntrySettings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ConfEntrySettings>;
    return { ...CE_UI_DEFAULTS, ...v, drawn: { ...(v.drawn ?? {}) } };
  } catch {
    return { ...CE_UI_DEFAULTS, drawn: {} };
  }
}

/** Index of the candle that opens at time t (or the last one before it); −1 when t is before the bars. */
export function ceIndexAt(bars: readonly CeBar[], t: number): number {
  let lo = 0, hi = bars.length - 1, k = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].t <= t) {
      k = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return k;
}
export const ceParamsOf = (s: ConfEntrySettings): CeParams => ({ ...s });

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
};
const tfName = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= 3_600_000 ? `${ms / 3_600_000}H` : `${ms / 60_000}m`);
const OB_GREY = '#b0b0b0';

type Field =
  | { k: keyof ConfEntrySettings; label: string; t: 'bool' }
  | { k: keyof ConfEntrySettings; label: string; t: 'num'; min?: number; max?: number; step?: number }
  | { k: keyof ConfEntrySettings; label: string; t: 'sel'; opts: Array<[string | number, string]> };

const FORM: Array<[string, Field[]]> = [
  ['Structure', [
    { k: 'pivot', label: 'Swing length (bars each side; 5 on 15m, 3 on 1H in the videos)', t: 'num', min: 2, max: 20, step: 1 },
    { k: 'bosByClose', label: 'BOS by a close (off = a wick)', t: 'bool' },
    { k: 'showStructure', label: 'Show BOS lines', t: 'bool' },
    { k: 'showSwings', label: 'Show HH / HL / LH / LL', t: 'bool' },
  ]],
  ['Fibonacci', [
    { k: 'showFib', label: 'Auto Fib of the current leg (0 / 0.5 / 1)', t: 'bool' },
    { k: 'showExtraFib', label: 'Also 0.618 / 0.705 / 0.79', t: 'bool' },
    { k: 'shadeZone', label: 'Shade premium (sell) / discount (buy)', t: 'bool' },
  ]],
  ['Order block', [
    { k: 'obBody', label: 'OB from the candle body (off = wick to wick)', t: 'bool' },
    { k: 'fvgLook', label: 'FVG within the first … candles', t: 'num', min: 1, max: 10, step: 1 },
    { k: 'minFvgAtr', label: 'Minimum FVG (× ATR)', t: 'num', min: 0, step: 0.05 },
    { k: 'bosWindow', label: 'BOS within … candles', t: 'num', min: 2, max: 100, step: 1 },
    { k: 'engulf', label: 'Engulf', t: 'sel', opts: [['strict', 'Strict: closes beyond the OB low / high'], ['loose', 'Loose: closes beyond the OB open']] },
    { k: 'inZone', label: 'In premium / discount', t: 'sel', opts: [['edge', 'The whole OB'], ['mid', 'The OB 50 %']] },
    { k: 'showFailed', label: 'Show failed candidates (✗ the rule)', t: 'bool' },
    { k: 'maxObs', label: 'OBs / trades on the chart', t: 'num', min: 1, max: 50, step: 1 },
  ]],
  ['Entry & targets', [
    { k: 'entry', label: 'Entry', t: 'sel', opts: [['edge', 'Limit at the OB edge (first touch)'], ['mid', 'OB 50 % (mean threshold)']] },
    { k: 'bufAtr', label: 'Stop buffer beyond the OB (× ATR)', t: 'num', min: 0, step: 0.05 },
    { k: 'tpMode', label: 'Target', t: 'sel', opts: [['fib0', 'Fib 0 (the leg low / high)'], ['r', 'A fixed R']] },
    { k: 'fixedR', label: 'Fixed R', t: 'num', min: 0.5, step: 0.5 },
    { k: 'minRR', label: 'Skip trades with RR below', t: 'num', min: 0, step: 0.5 },
    { k: 'expiry', label: 'A valid OB waits … candles for its touch', t: 'num', min: 5, max: 1000, step: 5 },
    { k: 'maxHold', label: 'Time exit after … candles', t: 'num', min: 5, max: 1000, step: 5 },
    { k: 'riskAmount', label: 'Risk amount per trade (for the box labels)', t: 'num', min: 0, step: 50 },
  ]],
  ['APA entry modules', [
    { k: 'modOb', label: 'Shift entry: valid order block after the break (FVG + BOS + engulf, in premium / discount)', t: 'bool' },
    { k: 'modAol', label: 'Area of liquidity: buy / sell the first return to a fresh AOL', t: 'bool' },
    { k: 'aolT1', label: 'AOL type 1 (same colour, sweep, engulfing close)', t: 'bool' },
    { k: 'aolT2', label: 'AOL type 2 (opposite colour, sweep, close beyond candle 1)', t: 'bool' },
    { k: 'aolT3', label: 'AOL type 3 (opposite colour, no sweep, close beyond candle 1)', t: 'bool' },
    { k: 'aolMinAtr', label: 'AOL candle 2 at least … × ATR', t: 'num', min: 0, step: 0.1 },
    { k: 'aolWithTrend', label: 'AOL only with the chart structure', t: 'bool' },
    { k: 'modLe', label: 'Liquidity engineering: level → thrust → back inside → CHoCH → sell / buy the level, stop beyond the FMD', t: 'bool' },
    { k: 'leWindow', label: 'LE: thrust / CHoCH within … candles', t: 'num', min: 5, max: 200, step: 5 },
    { k: 'showAol', label: 'Show AOL boxes (fresh / tapped)', t: 'bool' },
    { k: 'showConsumed', label: 'Also consumed AOLs (≥ 50 %)', t: 'bool' },
    { k: 'showLe', label: 'Show LE (level, FMD, CHoCH)', t: 'bool' },
  ]],
  ['LE / FMD on chart — box sizing', [
    { k: 'leOnly', label: 'LE / FMD only (hide the Fib, structure, OBs and AOLs)', t: 'bool' },
    { k: 'leAccount', label: 'Account $', t: 'num', min: 0, step: 100 },
    { k: 'leRiskPct', label: 'Risk % per trade (RISK size)', t: 'num', min: 0, step: 0.1 },
    { k: 'leGoal', label: 'Profit goal $ (GOAL size; 0 = 5 × the risk)', t: 'num', min: 0, step: 50 },
    { k: 'leMarket', label: 'Size in', t: 'sel', opts: [['auto', 'Auto (futures → contracts, forex → lots, synthetics → Deriv MT5 lots)'], ['fx', 'Forex — MT5 lots'], ['mt5', 'Synthetics — Deriv MT5 lots'], ['mult', 'Deriv Multipliers (stake)'], ['fut', 'Futures — contracts']] },
    { k: 'leMultiplier', label: 'Deriv multiplier ×', t: 'num', min: 1, step: 1 },
    { k: 'leCommission', label: 'Futures commission $ / contract', t: 'num', min: 0, step: 0.5 },
  ]],
  ['Timeframe coordination', [
    { k: 'coordination', label: 'Trade only when the higher timeframe agrees (two timeframes, same language)', t: 'bool' },
    { k: 'htfTf', label: 'Higher timeframe', t: 'sel', opts: [[0, "The book's cycle (3m→15m, 15m→1H, 1H→1D, 5m→30m, 30m→4H, 4H→1W)"], [900_000, '15m'], [3_600_000, '1H'], [14_400_000, '4H'], [86_400_000, '1D']] },
  ]],
  ['Display & alerts', [
    { k: 'showTrades', label: 'Position boxes (stop red · target green · result)', t: 'bool' },
    { k: 'showDashboard', label: 'Dashboard', t: 'bool' },
    { k: 'alerts', label: 'Alerts to the Signals & Trades log', t: 'bool' },
    { k: 'alertJson', label: 'Alerts as JSON', t: 'bool' },
  ]],
];

export function mountConfEntry(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = loadConfEntrySettings();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const toBars = (bs: readonly FootprintBar[]): CeBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  const chartKey = () => `${app.feed?.feedKind ?? ''}|${app.feed?.symbol ?? ''}|${app.cfg.timeframeMs}`;

  // ── Draw your own Fib: "✏️ Draw Fib", then click point 1 (1.0) and point 2 (0.0) on the chart. High → low =
  // bearish (sell in the premium), low → high = bullish (buy in the discount). Points snap to the candle's high / low. ──
  let drawStep = 0;
  let firstPt: { t: number; price: number; bar: CeBar } | undefined;
  const canvas = document.getElementById('chart') as HTMLCanvasElement | null;
  const startDraw = () => {
    drawStep = 1;
    firstPt = undefined;
    if (!S.enabled) S.enabled = true;
    canvas?.classList.add('ce-drawing');
    app.pushEvent({ ts: Date.now(), level: 'info', text: 'APA · Draw Fib: click the swing HIGH then the LOW for a sell Fib (or the LOW then the HIGH for a buy Fib). Esc cancels.' });
    changed();
  };
  const stopDraw = () => {
    drawStep = 0;
    firstPt = undefined;
    canvas?.classList.remove('ce-drawing');
    app.dirty = true;
  };
  const barAtX = (x: number): CeBar | undefined => {
    const tr = chart.transform;
    const bars = toBars(((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1));
    if (!tr || !bars.length) return undefined;
    let best: CeBar | undefined, bd = Infinity;
    for (let i = bars.length - 1; i >= 0; i--) {
      const cx = tr.tsToX(bars[i].t);
      const d = Math.abs(cx - x);
      if (d < bd) {
        bd = d;
        best = bars[i];
      }
      if (cx < x - 400) break;
    }
    return best;
  };
  canvas?.addEventListener(
    'click',
    (e) => {
      if (!drawStep) return;
      const tr = chart.transform;
      if (!tr || e.offsetX >= tr.plotRight || e.offsetY >= tr.priceBottom) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      const b = barAtX(e.offsetX);
      if (!b) return;
      const price = tr.yToP(e.offsetY);
      if (drawStep === 1) {
        firstPt = { t: b.t, price, bar: b };
        drawStep = 2;
        app.dirty = true;
        return;
      }
      const p1 = firstPt!;
      // Point 1 above point 2 → bearish (1.0 at the high); below → bullish (1.0 at the high, 0.0 at the low).
      const dir: 1 | -1 = p1.price > price ? -1 : 1;
      const hiBar = dir === -1 ? p1.bar : b, loBar = dir === -1 ? b : p1.bar;
      const hi = hiBar.h, lo = loBar.l;
      if (hi > lo) {
        S.drawn[chartKey()] = { dir, hi, lo, hiT: hiBar.t, loT: loBar.t };
        app.pushEvent({ ts: Date.now(), level: 'info', text: `APA · drawn ${dir === -1 ? 'sell' : 'buy'} Fib ${fmtP(dir === -1 ? hi : lo)} → ${fmtP(dir === -1 ? lo : hi)} (0.5 = ${fmtP((hi + lo) / 2)}) on ${app.feed?.symbol ?? ''}` });
      }
      stopDraw();
      changed();
    },
    true,
  );
  document.addEventListener('keydown', (e) => {
    if (drawStep && e.key === 'Escape') stopDraw();
  });
  const clearDrawn = () => {
    delete S.drawn[chartKey()];
    changed();
  };

  // ── Timeframe coordination: the higher timeframe's structure (closed HTF candles, refreshed every minute) ──
  type Htf = { tf: number; bars: CeBar[]; trend: Int8Array; at: number; loading?: boolean };
  const htf = new Map<string, Htf>();
  let htfVer = 0;
  const htfFor = (): Htf | undefined => {
    const chartTf = app.cfg.timeframeMs || 60_000;
    const tf = apaBiasTf(S, chartTf);
    const own = `${app.feed?.feedKind ?? ''}|${app.feed?.symbol ?? ''}|${tf}`;
    const e = htf.get(own);
    if (S.coordination && app.feed && !e?.loading && (!e || Date.now() - e.at > 60_000)) {
      const feed = app.feed;
      htf.set(own, { tf, bars: e?.bars ?? [], trend: e?.trend ?? new Int8Array(0), at: e?.at ?? 0, loading: true });
      fetchHistoryBars(feed, tf, app.grid, 400)
        .then((bs) => {
          const hb = toBars(bs.slice(0, -1));
          htf.set(own, { tf, bars: hb, trend: hb.length >= 30 ? runConfEntry(hb, ceParamsOf(S)).trend : new Int8Array(0), at: Date.now() });
        })
        .catch(() => htf.set(own, { tf, bars: [], trend: new Int8Array(0), at: Date.now() }))
        .finally(() => {
          htfVer++;
          cache = undefined;
          app.dirty = true;
        });
    }
    const got = htf.get(own);
    return got && got.trend.length ? got : undefined;
  };
  /** The HTF structure at time t: from the last HTF candle that had closed by t. */
  const biasAtOf = (h: Htf) => (t: number): number => {
    let lo = 0, hi = h.bars.length - 1, k = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (h.bars[m].t + h.tf <= t) {
        k = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    return k >= 0 ? h.trend[k] : 0;
  };

  type Cache = { key: string; bars: CeBar[]; res: ApaResult; htf?: Htf };
  let cache: Cache | undefined;
  const state = (): Cache | undefined => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 40) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(S)}|${chartKey()}|${closed.length}|${closed[0].start}|${last.start}|${last.close}|${htfVer}`;
    if (cache?.key !== key) {
      const bars = toBars(closed.slice(-1500));
      const prev = cache;
      // The user's drawn Fib for this chart (when both points are still on the loaded candles).
      const dw = S.drawn[chartKey()];
      const hiI = dw ? ceIndexAt(bars, dw.hiT) : -1, loI = dw ? ceIndexAt(bars, dw.loT) : -1;
      const drawn = dw && hiI >= 0 && loI >= 0 ? { dir: dw.dir, hi: dw.hi, lo: dw.lo, hiI, loI } : undefined;
      const h = S.coordination ? htfFor() : undefined;
      cache = { key, bars, htf: h, res: runApa(bars, ceParamsOf(S), apaParamsOf(S), { drawn, htfBiasAt: h ? biasAtOf(h) : undefined }) };
      if (prev && prev.bars.length && last.start > prev.bars[prev.bars.length - 1].t) fireAlerts(cache);
    }
    return cache;
  };

  // ── Alerts: once per closed live candle ──
  let alertedT = 0;
  const fireAlerts = (cs: Cache) => {
    const li = cs.bars.length - 1;
    const lastT = cs.bars[li]?.t ?? 0;
    if (!S.alerts || !S.enabled || lastT <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = lastT;
    const sym = app.feed?.symbol ?? '';
    const tf = tfName(app.cfg.timeframeMs || 60_000);
    const say = (text: string, j: Record<string, unknown>) =>
      app.pushEvent({ ts: Date.now(), level: 'signal', text: S.alertJson ? JSON.stringify({ ...j, ticker: sym, tf }) : `APA · ${text} · ${sym}` });
    const t = cs.res.trend;
    if (li > 0 && t[li] !== t[li - 1] && t[li]) say(`structure ${t[li] === -1 ? 'BEARISH' : 'BULLISH'}`, { event: t[li] === -1 ? 'STRUCTURE_BEARISH' : 'STRUCTURE_BULLISH' });
    for (const ob of cs.res.setups) {
      if (!ob.valid) continue;
      const side = ob.dir === -1 ? 'SELL' : 'BUY';
      const mod = ob.module ?? 'OB';
      const name = ob.tag ?? 'OB';
      const plan = { dir: side, module: mod, setup: name, entry: ob.entry, sl: ob.stop, tp1: ob.tp1, tp2: ob.tp2, rr: Number(ob.rr.toFixed(2)) };
      const what = mod === 'OB' ? `VALID ${side} OB ${fmtP(ob.bot)}–${fmtP(ob.top)} ✓FVG ✓BOS ✓ENG` : mod === 'AOL' ? `${side} ${name} ${fmtP(ob.bot)}–${fmtP(ob.top)}` : `${side} liquidity engineering at ${fmtP(ob.entry)} (CHoCH ${fmtP(ob.bosPrice ?? ob.entry)})`;
      if (ob.vI === li) say(`${what} · entry ${fmtP(ob.entry)} · SL ${fmtP(ob.stop)} · TP ${fmtP(ob.tp2)} · RR ${ob.rr.toFixed(2)}${ob.state === 'lowrr' ? ` (skipped: ${ob.reason})` : ''}`, { event: `${mod === 'OB' ? 'VALID_OB' : mod}_FORMED`, ...plan, checks: mod === 'OB' ? ob.checks : undefined });
      if (ob.entryI === li) say(`${name} TOUCHED → ${side} @ ${fmtP(ob.fill)} · SL ${fmtP(ob.stop)} · TP ${fmtP(ob.tp2)} · RR ${ob.rr.toFixed(2)}`, { event: `${mod}_TOUCHED`, ...plan, entry: ob.fill });
      if (ob.state === 'invalid' && ob.stateI === li) say(`${name} invalidated (${ob.reason})`, { event: `${mod}_INVALIDATED`, dir: side });
      const o = ob.outcome;
      if (o && o.exitI === li) say(`${side} closed: ${o.how === 'tp2' ? 'TP2' : o.how === 'sl' ? 'SL' : o.how === 'be' ? 'break-even after TP1' : 'time exit'} · ${o.r >= 0 ? '+' : ''}${o.r.toFixed(2)}R`, { event: o.how === 'tp2' ? 'TP2' : o.how === 'sl' ? 'SL' : o.how === 'be' ? 'TP1' : 'TIME', dir: side, r: Number(o.r.toFixed(2)) });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const cs = state();
    if (cs) draw(g, tr, cs);
  };

  /** The LE box sized by the small-move calculator: RISK (account × risk %) and GOAL side by side, for the chart's
   *  symbol (auto: futures contracts / forex lots / Deriv MT5 lots, or the chosen market), plus $ per 1.0 price move
   *  of the RISK size for the live P/L. */
  const leSize = (side: 'long' | 'short', entry: number, stop: number, target: number) => {
    const cfg = calcCfgOf({ account: S.leAccount, riskPct: S.leRiskPct, market: S.leMarket, multiplier: S.leMultiplier, commission: S.leCommission }, app.feed?.symbol ?? '', entry);
    const riskAmt = (S.leAccount * S.leRiskPct) / 100;
    const goal = S.leGoal > 0 ? S.leGoal : riskAmt * 5;
    const res = sizeCalc(side, entry, stop, target, S.leAccount, riskAmt, goal, cfg);
    if (!res.valid) return undefined;
    // profit + |loss| = size × $/point × (target distance + stop distance): costs cancel out.
    const perPoint = (res.risk.profit - res.risk.loss) / Math.max(1e-12, Math.abs(target - entry) + Math.abs(entry - stop));
    return { res, lines: calcLines(res, cfg, riskAmt, goal), perPoint };
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, cs: Cache) => {
    const tf = app.cfg.timeframeMs || 60_000;
    const { bars, res } = cs;
    const li = bars.length - 1;
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const xT = (i: number) => tr.tsToX(i < bars.length ? bars[Math.max(0, i)].t : bars[li].t + (i - li) * tf);
    const xC = (i: number) => xT(i) + tf * 0 + (xT(i + 1) - xT(i)) / 2;
    const yOf = (p: number) => tr.pToY(p);
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : fmtP(p));
    const firstT = (app.fp?.bars ?? [])[Math.max(0, tr.first)]?.start ?? 0;
    const visI = Math.max(0, bars.findIndex((b) => b.t >= firstT));
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();
    g.textBaseline = 'middle';
    const line = (x0: number, y0: number, x1: number, y1: number, col: string, w: number, dash: number[]) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, Math.round(y0) + 0.5);
      g.lineTo(x1, Math.round(y1) + 0.5);
      g.stroke();
      g.setLineDash([]);
      g.lineWidth = 1;
    };
    const tag = (txt: string, x: number, y: number, col: string, bg = '#0d1117') => {
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(txt).width + 8;
      const yy = Math.max(top + 8, Math.min(tr.priceBottom - 8, y));
      g.fillStyle = rgba(bg, 0.88);
      g.fillRect(x, yy - 7, w, 14);
      g.strokeStyle = col;
      g.strokeRect(x + 0.5, yy - 6.5, w - 1, 13);
      g.fillStyle = col;
      g.textAlign = 'left';
      g.fillText(txt, x + 4, yy + 0.5);
    };
    const text = (s: string, x: number, y: number, col: string, align: CanvasTextAlign = 'left') => {
      if (tr.labels) {
        tr.labels.text({ x, y, text: s, color: col, align: align === 'center' ? 'center' : align === 'right' ? 'right' : 'left', baseline: 'middle', priority: LP.marker });
        return;
      }
      g.font = '600 9px system-ui, sans-serif';
      g.fillStyle = col;
      g.textAlign = align;
      g.fillText(s, x, y);
    };

    // Draw mode: the hint and the first point.
    if (drawStep) {
      tag(drawStep === 1 ? '✏️ APA Fib: click point 1 — the swing HIGH (sell Fib) or LOW (buy Fib) · Esc cancels' : '✏️ APA Fib: click point 2 — the other end of the leg', 8, top + 50, '#f2b705');
      if (firstPt) {
        g.fillStyle = '#f2b705';
        g.beginPath();
        g.arc(tr.tsToX(firstPt.t) + (tr.tsToX(firstPt.t + tf) - tr.tsToX(firstPt.t)) / 2, yOf(firstPt.price), 4, 0, Math.PI * 2);
        g.fill();
      }
    }
    // Fib of the current leg (the drawn one when there is one) + the premium / discount zone.
    const leg = res.legAt(li);
    const leMode = S.leOnly;
    if (S.showFib && leg && !leMode) {
      const x0 = xT(Math.min(leg.hiI, leg.loI));
      const lv = (f: number) => ceFibLevel(leg.hi, leg.lo, f);
      if (S.shadeZone) {
        const [a, b] = leg.dir === -1 ? [lv(0.5), lv(1)] : [lv(0), lv(0.5)];
        g.fillStyle = leg.dir === -1 ? 'rgba(239,68,68,0.08)' : 'rgba(34,197,94,0.08)';
        g.fillRect(x0, yOf(b), xR - x0, yOf(a) - yOf(b));
        text(leg.dir === -1 ? 'PREMIUM (sell zone)' : 'DISCOUNT (buy zone)', x0 + 4, (yOf(a) + yOf(b)) / 2, leg.dir === -1 ? '#ef9a9a' : '#a5d6a7');
      }
      const levels: Array<[number, string, number[]]> = [[1, '#9e9e9e', []], [0.5, '#22c55e', []], [0, '#9e9e9e', []]];
      if (S.showExtraFib) levels.push([0.618, '#9e9e9e', [4, 3]], [0.705, '#9e9e9e', [4, 3]], [0.79, '#9e9e9e', [4, 3]]);
      for (const [f, col, dash] of levels) {
        const y = yOf(lv(f));
        line(x0, y, xR, y, col, f === 0.5 ? 1.4 : 1, dash);
        text(`${f} (${fmt(lv(f))})${leg.manual && f === 1 ? ' ✏️ drawn' : ''}`, x0 + 4, y - 7, col);
      }
      line(xC(leg.hiI), yOf(leg.hi), xC(leg.loI), yOf(leg.lo), 'rgba(158,158,158,0.5)', 1, [2, 3]);
    }

    // Structure: BOS lines, swing labels.
    if (S.showStructure && !leMode)
      for (const bo of res.bos) {
        if (bo.i < visI) continue;
        const y = yOf(bo.price);
        const col = bo.dir === -1 ? '#ef5350' : '#26a69a';
        line(xC(bo.fromI), y, xC(bo.i), y, col, 1, [5, 3]);
        text('BOS', (xC(bo.fromI) + xC(bo.i)) / 2, y + (bo.dir === -1 ? 8 : -8), col, 'center');
      }
    if (S.showSwings && !leMode) {
      let pH: number | undefined, pL: number | undefined;
      for (const s of res.swings) {
        const lab = s.kind === 'H' ? (pH === undefined ? 'H' : s.price > pH ? 'HH' : 'LH') : pL === undefined ? 'L' : s.price > pL ? 'HL' : 'LL';
        if (s.kind === 'H') pH = s.price;
        else pL = s.price;
        if (s.i >= visI) text(lab, xC(s.i), yOf(s.price) + (s.kind === 'H' ? -8 : 8), '#8a8f9c', 'center');
      }
    }

    // APA areas of liquidity: demand (green) / supply (red) from candle 1 to where they were consumed / invalidated.
    if (S.showAol && !leMode)
      for (const a of res.aols.slice(-Math.max(6, S.maxObs * 3))) {
        if (a.state === 'invalid' || (a.state === 'consumed' && !S.showConsumed)) continue;
        const end = a.invalidI ?? (a.state === 'consumed' ? a.consumedI : undefined);
        if ((end ?? li) < visI) continue;
        const x0 = xT(a.i - 1), x1 = end !== undefined ? xT(end + 1) : xR;
        const yT = yOf(a.top), yB = yOf(a.bot);
        const col = a.dir === 1 ? '34,197,94' : '239,68,68';
        const faded = a.state === 'consumed';
        g.fillStyle = `rgba(${col},${faded ? 0.05 : 0.12})`;
        g.fillRect(x0, Math.min(yT, yB), Math.max(4, x1 - x0), Math.abs(yB - yT));
        g.strokeStyle = `rgba(${col},${faded ? 0.3 : 0.65})`;
        g.setLineDash(faded ? [2, 3] : []);
        g.strokeRect(x0 + 0.5, Math.min(yT, yB) + 0.5, Math.max(4, x1 - x0), Math.abs(yB - yT));
        g.setLineDash([]);
        // 50 %: once price trades through it the area is consumed (the book's rule).
        line(x0, yOf((a.top + a.bot) / 2), x1, yOf((a.top + a.bot) / 2), `rgba(${col},0.35)`, 1, [2, 4]);
        text(`AOL ${a.type} · ${a.state}`, x0 + 3, a.dir === 1 ? yB + 8 : yT - 8, `rgb(${col})`);
      }
    // Liquidity engineering: the level, the thrust beyond it (FMD) and the CHoCH that confirmed it.
    if (S.showLe || leMode)
      for (const le of res.les.slice(-S.maxObs)) {
        if (le.chochI < visI) continue;
        const col = le.dir === -1 ? '#ff8a65' : '#4dd0e1';
        line(xC(le.levelI), yOf(le.level), xC(le.chochI) + 40, yOf(le.level), col, 1.2, []);
        text(`LE level ${fmt(le.level)}`, xC(le.levelI) + 3, yOf(le.level) + (le.dir === -1 ? -8 : 8), col);
        g.fillStyle = col;
        g.beginPath();
        g.arc(xC(le.fmdI), yOf(le.fmd), 3, 0, Math.PI * 2);
        g.fill();
        text('FMD', xC(le.fmdI), yOf(le.fmd) + (le.dir === -1 ? -9 : 9), col, 'center');
        line(xC(le.reclaimI), yOf(le.chochPrice), xC(le.chochI), yOf(le.chochPrice), col, 1, [4, 3]);
        text('CHoCH', xC(le.chochI) + 3, yOf(le.chochPrice), col);
      }

    // Setups from every enabled module (OB shift entries, AOL returns, LE), the newest maxObs per module; failed
    // OB candidates on request; and their trades.
    const perMod = (m: string) => res.setups.filter((o) => o.valid && (o.module ?? 'OB') === m).slice(-S.maxObs);
    const valid = [...perMod('OB'), ...perMod('AOL'), ...perMod('LE')].sort((u, v) => u.vI - v.vI);
    if (S.showFailed && !leMode)
      for (const o of res.obs.filter((x) => !x.valid).slice(-S.maxObs)) {
        if (o.vI < visI) continue;
        const x0 = xT(o.i), x1 = xT(o.vI + 1);
        g.strokeStyle = 'rgba(138,143,156,0.6)';
        g.setLineDash([2, 3]);
        g.strokeRect(x0 + 0.5, Math.min(yOf(o.top), yOf(o.bot)) + 0.5, Math.max(4, x1 - x0), Math.abs(yOf(o.bot) - yOf(o.top)));
        g.setLineDash([]);
        text(`✗ ${o.reason}`, x0, o.dir === -1 ? yOf(o.top) - 8 : yOf(o.bot) + 8, '#8a8f9c');
      }
    for (const o of valid) {
      const end = o.state === 'waiting' ? li : (o.outcome?.exitI ?? o.stateI ?? li);
      if (end < visI) continue;
      const x0 = xT(o.i), x1 = o.state === 'waiting' ? xR : xT(Math.min(end, li) + 1);
      const yT = yOf(o.top), yB = yOf(o.bot);
      const dead = o.state === 'invalid' || o.state === 'expired';
      const isOb = (o.module ?? 'OB') === 'OB';
      if (isOb) {
        g.fillStyle = rgba(OB_GREY, dead ? 0.08 : 0.25);
        g.fillRect(x0, Math.min(yT, yB), Math.max(4, x1 - x0), Math.abs(yB - yT));
        g.strokeStyle = rgba(OB_GREY, dead ? 0.3 : 0.7);
        g.strokeRect(x0 + 0.5, Math.min(yT, yB) + 0.5, Math.max(4, x1 - x0), Math.abs(yB - yT));
        line(x0, yOf(o.mid), x1, yOf(o.mid), rgba(OB_GREY, 0.7), 1, [4, 3]);
      }
      const st = o.state === 'waiting' ? 'waiting for the touch' : o.state === 'entered' ? 'touched' : o.state === 'lowrr' ? `skipped (${o.reason})` : (o.reason ?? o.state);
      const name = isOb ? 'OB ✓FVG ✓BOS ✓ENG' : (o.tag ?? o.module ?? '');
      const lx = isOb ? x0 + 3 : xT(o.vI) + 3;
      const ly = isOb ? (o.dir === -1 ? yT - 8 : yB + 8) : yOf(o.entry) + (o.dir === -1 ? -18 : 18);
      // AOL / LE: the label only for a live setup (its box carries the rest); skipped ones with "show failed".
      if (isOb || (o.state === 'lowrr' ? S.showFailed : S.showTrades)) text(`${o.dir === -1 ? 'SELL' : 'BUY'} ${name} · ${st}`, lx, ly, dead ? '#8a8f9c' : '#e6e6e6');
      if (!(S.showTrades || leMode) || (o.state !== 'entered' && o.state !== 'waiting')) continue;
      // Position box: from the entry (or the validation, dashed, while waiting) to the exit / right edge.
      const e = o.entryI ?? o.vI + 1;
      const px0 = xT(e), px1 = o.outcome ? xT(o.outcome.exitI + 1) : xR;
      const w = Math.max(6, Math.min(xR, px1) - px0);
      const entry = o.fill ?? o.entry;
      const yE = yOf(entry), yS = yOf(o.stop), yG = yOf(o.tp2);
      const alpha = o.state === 'waiting' ? 0.5 : 1;
      g.fillStyle = `rgba(239,68,68,${0.18 * alpha})`;
      g.fillRect(px0, Math.min(yE, yS), w, Math.abs(yS - yE));
      g.fillStyle = `rgba(38,166,154,${0.18 * alpha})`;
      g.fillRect(px0, Math.min(yE, yG), w, Math.abs(yG - yE));
      if (o.tp1 !== undefined) line(px0, yOf(o.tp1), px0 + w, yOf(o.tp1), 'rgba(38,166,154,0.7)', 1, [4, 3]);
      line(px0, yE, px0 + w, yE, 'rgba(242,183,5,0.9)', 1.2, o.state === 'waiting' ? [3, 3] : []);
      const stopD = Math.abs(entry - o.stop), tgtD = Math.abs(o.tp2 - entry);
      const pct = (d: number) => `${((d / entry) * 100).toFixed(3)}%`;
      const rr = tgtD / Math.max(1e-12, stopD);
      tag(`Stop: ${fmt(stopD)} (${pct(stopD)})${S.riskAmount ? ` · Amount ${S.riskAmount}` : ''}`, px0 + 2, o.dir === -1 ? Math.min(yS, yE) - 9 : Math.max(yS, yE) + 9, '#ffffff', '#c62828');
      tag(`Target: ${fmt(tgtD)} (${pct(tgtD)})${S.riskAmount ? ` · Amount ${Math.round(S.riskAmount * rr)}` : ''}`, px0 + 2, o.dir === -1 ? Math.max(yG, yE) + 9 : Math.min(yG, yE) - 9, '#ffffff', '#00897b');
      const out = o.outcome;
      const resTxt =
        o.state === 'waiting'
          ? `${o.dir === -1 ? 'SHORT' : 'LONG'} ${o.tag ?? 'OB'} · limit ${fmt(o.entry)} · waiting · Risk/reward ratio ${rr.toFixed(2)}`
          : out
            ? `Closed ${out.r >= 0 ? '+' : ''}${out.r.toFixed(2)}R (${out.how === 'tp2' ? 'target' : out.how === 'sl' ? 'stop' : out.how === 'be' ? 'TP1 + break-even' : 'time'}) · Risk/reward ratio ${rr.toFixed(2)}`
            : `${o.dir === -1 ? 'SHORT' : 'LONG'} ${o.tag ?? 'OB'} · open · Risk/reward ratio ${rr.toFixed(2)}`;
      tag(resTxt, px0 + 2, yE + (o.dir === -1 ? 9 : -9), out ? (out.r > 0 ? '#26a69a' : out.r < 0 ? '#ef5350' : '#9e9e9e') : '#f2b705');
      // LE / FMD mode: the box sized live (RISK and GOAL side by side) and, while open, the live P/L of the RISK size.
      if (leMode && !out) {
        const z = leSize(o.dir === 1 ? 'long' : 'short', entry, o.stop, o.tp2);
        if (z) {
          const yb = o.dir === -1 ? Math.max(yS, yE) + 9 + 16 : Math.min(yS, yE) - 9 - 16;
          const step = o.dir === -1 ? 15 : -15;
          tag(`🧮 ${z.lines.head}`, px0 + 2, yb, '#e0e0e0', '#263238');
          tag(z.lines.risk, px0 + 2, yb + step, '#ffffff', z.res.risk.warn.length ? '#8d6e00' : '#1e3a5f');
          tag(z.lines.goal, px0 + 2, yb + 2 * step, '#ffffff', z.res.goal.warn.length ? '#8d6e00' : '#4a148c');
          if (o.state === 'entered') {
            const live = z.perPoint * (bars[li].c - entry) * o.dir;
            tag(`Live ${live >= 0 ? '+' : '−'}$${Math.abs(live).toFixed(2)} at ${fmt(bars[li].c)} (RISK size)`, px0 + 2, yb + 3 * step, '#ffffff', live >= 0 ? '#00695c' : '#b71c1c');
          }
        }
      }
    }
    g.restore();

    // Dashboard (top centre).
    if (S.showDashboard) {
      const price = bars[li].c;
      const tnow = res.trend[li];
      const pos = leg ? ceLegPos(leg, price) : undefined;
      const newest = valid[valid.length - 1];
      const done = res.setups.filter((o) => o.outcome).slice(-20);
      const wins = done.filter((o) => o.outcome!.r > 0).length;
      const avg = done.length ? done.reduce((s, o) => s + o.outcome!.r, 0) / done.length : 0;
      const status = !newest
        ? ''
        : newest.state === 'waiting'
          ? 'WAITING'
          : newest.state === 'entered'
            ? newest.outcome
              ? newest.outcome.how === 'sl'
                ? 'SL'
                : newest.outcome.how === 'tp2'
                  ? 'TP2'
                  : newest.outcome.how === 'be'
                    ? 'TP1 → BE'
                    : 'TIME EXIT'
              : 'IN TRADE'
            : newest.state.toUpperCase();
      const lesNow = res.setups.filter((o) => o.module === 'LE' && (o.state === 'waiting' || (o.state === 'entered' && !o.outcome)));
      const parts = leMode
        ? [
            'LE / FMD',
            S.coordination ? `HTF ${tfName(apaBiasTf(S, tf))}: ${!cs.htf ? 'loading…' : ((b) => (b === 1 ? 'BULLISH' : b === -1 ? 'BEARISH' : '—'))(biasAtOf(cs.htf)(bars[li].t + tf))}` : '',
            `${lesNow.filter((o) => o.state === 'waiting').length} waiting · ${lesNow.filter((o) => o.state === 'entered').length} in trade`,
            newest ? `Newest: ${newest.dir === -1 ? 'SHORT' : 'LONG'} at ${fmt(newest.entry)} · SL ${fmt(newest.stop)} · ${status}` : 'No LE yet',
            `Risk ${S.leRiskPct}% of $${S.leAccount.toLocaleString('en-US')}`,
            done.length ? `Last ${done.length}: Win ${Math.round((wins / done.length) * 100)}% · Avg ${avg >= 0 ? '+' : ''}${avg.toFixed(2)}R` : 'No closed LE yet',
          ]
        : [
        `Trend: ${tnow === -1 ? 'BEARISH' : tnow === 1 ? 'BULLISH' : '—'}`,
        leg ? `Fib ${fmt(leg.dir === -1 ? leg.hi : leg.lo)} → ${fmt(leg.dir === -1 ? leg.lo : leg.hi)}` : 'Fib —',
        pos !== undefined ? `Price at ${Math.round(pos * 100)}% (${pos >= 0.5 ? 'PREMIUM' : 'DISCOUNT'})` : '',
        S.coordination ? `HTF ${tfName(apaBiasTf(S, tf))}: ${!cs.htf ? 'loading…' : ((b) => (b === 1 ? 'BULLISH' : b === -1 ? 'BEARISH' : '—'))(biasAtOf(cs.htf)(bars[li].t + tf))}` : '',
        S.modAol && S.showAol ? `AOL fresh: ${res.aols.filter((a) => a.state === 'fresh' || a.state === 'tapped').length}` : '',
        newest ? `${(newest.module ?? 'OB') === 'OB' ? 'OB ✓✓✓' : newest.tag} ${newest.dir === -1 ? 'SELL' : 'BUY'} ${fmt(newest.entry)} · ${status}` : 'Setup: none yet',
        done.length ? `Last ${done.length}: Win ${Math.round((wins / done.length) * 100)}% · Avg ${avg >= 0 ? '+' : ''}${avg.toFixed(2)}R` : 'No trades yet',
      ].filter(Boolean);
      g.save();
      g.font = '600 11px system-ui, sans-serif';
      const txt = parts.join('  |  ');
      const w = g.measureText(txt).width + 16;
      const x0 = Math.max(8, (xR - w) / 2), y0 = top + 26;
      tr.labels?.reserve({ x: x0, y: y0, w, h: 18 });
      g.fillStyle = rgba('#0d1117', 0.88);
      g.fillRect(x0, y0, w, 18);
      g.strokeStyle = rgba('#f2b705', 0.5);
      g.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, 17);
      g.fillStyle = '#e6e6e6';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, x0 + 8, y0 + 9.5);
      g.restore();
    }
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const fieldHtml = (f: Field): string => {
    const v = S[f.k];
    const id = `data-ce="${f.k}"`;
    if (f.t === 'bool') return `<label class="ce-row ce-chk"><input type="checkbox" ${id}${v ? ' checked' : ''}> ${esc(f.label)}</label>`;
    if (f.t === 'num') return `<label class="ce-row"><span>${esc(f.label)}</span><input type="number" ${id} value="${v}"${f.min !== undefined ? ` min="${f.min}"` : ''}${f.max !== undefined ? ` max="${f.max}"` : ''} step="${f.step ?? 1}"></label>`;
    return `<label class="ce-row"><span>${esc(f.label)}</span><select ${id}>${f.opts.map(([val, lab]) => `<option value="${esc(String(val))}"${String(val) === String(v) ? ' selected' : ''}>${esc(lab)}</option>`).join('')}</select></label>`;
  };
  const render = () => {
    const html =
      `<div class="ce-win"><div class="ce-top"><button data-ce-act="toggle" class="${S.enabled ? 'ce-on' : ''}">${S.enabled ? (S.leOnly ? '● LE / FMD on chart' : '● APA on chart') : '○ APA off'}</button><button data-ce-act="draw" title="Draw your own Fib: click the swing high then the low (sell) or the low then the high (buy); APA uses it instead of the auto Fib">✏️ Draw Fib</button>${S.drawn[chartKey()] ? '<button data-ce-act="clear" title="Back to the auto Fib on this chart">✕ Clear drawn Fib</button>' : ''}<button data-ce-act="tf3" title="The 3-minute XAU/USD 1H video: swing length 3, stop buffer 0.2 ATR">3-minute variant</button><button data-ce-act="reset">Reset</button></div>` +
      '<div class="ce-note">APA (confirmation entry): trend from swings → Fib of the last leg (sell only in the premium 0.5–1, buy only in the discount 0–0.5) → a VALID order block in that zone (an FVG, a break of structure and an engulfing candle) → enter when price comes back to the OB. Stop beyond the OB, target Fib 0. Plus the APA book: areas of liquidity (types 1–3; consumed once price trades through 50 %), liquidity engineering (level → thrust → back inside → CHoCH; stop beyond the FMD) and timeframe coordination (only when the higher timeframe agrees). Closed candles only; nothing is traded.</div>' +
      FORM.map(([grp, fs]) => `<details class="ce-grp"${grp === 'Structure' || grp === 'APA entry modules' ? ' open' : ''}><summary>${esc(grp)}</summary>${fs.map(fieldHtml).join('')}</details>`).join('') +
      '</div>';
    for (const b of bodies) {
      const open = Array.from(b.querySelectorAll('details')).map((d) => d.open);
      b.innerHTML = html;
      if (open.length) b.querySelectorAll('details').forEach((d, k) => (d.open = open[k] ?? d.open));
    }
  };
  let onBtn: HTMLButtonElement | null = null;
  let leBtn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    app.dirty = true;
    onBtn?.classList.toggle('ce-on', S.enabled && !S.leOnly);
    leBtn?.classList.toggle('ce-on', S.enabled && S.leOnly);
    render();
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLElement;
    const act = el.closest<HTMLElement>('[data-ce-act]')?.dataset.ceAct;
    if (e.type === 'click' && act) {
      if (act === 'toggle') S.enabled = !S.enabled;
      else if (act === 'reset') Object.assign(S, { ...CE_UI_DEFAULTS, enabled: S.enabled });
      else if (act === 'tf3') Object.assign(S, { pivot: 3, bufAtr: 0.2 });
      else if (act === 'draw') return startDraw();
      else if (act === 'clear') return clearDrawn();
      changed();
      return;
    }
    if (e.type !== 'change') return;
    const k = el.dataset.ce as keyof ConfEntrySettings | undefined;
    if (!k) return;
    const f = FORM.flatMap(([, fs]) => fs).find((x) => x.k === k);
    if (!f) return;
    const inp = el as HTMLInputElement;
    const rec = S as unknown as Record<string, unknown>;
    if (f.t === 'bool') rec[k] = inp.checked;
    else if (f.t === 'num') {
      const n = Number(inp.value);
      if (Number.isFinite(n)) rec[k] = n;
    } else rec[k] = typeof S[k] === 'number' ? Number(inp.value) : inp.value;
    changed();
  };
  if (!document.getElementById('ce-style')) {
    const st = document.createElement('style');
    st.id = 'ce-style';
    st.textContent = `.ce-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:300px}
.ce-top{display:flex;gap:6px;flex-wrap:wrap}.ce-top button{cursor:pointer;padding:3px 10px}.ce-on{background:#f2b705;color:#000;border:0;border-radius:4px;font-weight:600}
.ce-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}
.ce-grp{border:1px solid var(--border,#2a2e39);border-radius:4px;padding:2px 8px}.ce-grp summary{cursor:pointer;font-weight:600;padding:4px 0;color:#f2b705}
.ce-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:3px 0}.ce-row input[type=number]{width:80px}.ce-chk{justify-content:flex-start}
#chart.ce-drawing{cursor:crosshair}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'conf-entry',
        title: '🎯 APA — settings',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );

  // ── Ribbon: Indicators & Strategies → CONF ENTRY (the scan adds its button here) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="ceChartBtn" title="APA on the chart: structure, Fib premium / discount (auto or drawn), valid order blocks (FVG + BOS + engulf), entry on the return with a position box"><span>🎯</span>APA on chart</button>' +
      '<button class="rbig" id="ceDrawBtn" title="Draw your own APA Fib: click the swing high then the low (sell) or the low then the high (buy); right-click it to go back to the auto Fib"><span>✏️</span>Draw Fib</button>' +
      '<button class="rbig" id="ceLeBtn" title="Only liquidity engineering on the chart: the level, the thrust beyond it (FMD), the CHoCH and a long / short box for each LE, sized live (RISK and GOAL side by side, live P/L while open). Click again to hide."><span>📍</span>LE / FMD on chart</button>' +
      '<button class="rbig" id="ceSettingsBtn" title="APA settings"><span>⚙️</span>APA settings</button></div>' +
      '<div class="rcap">APA</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#ceChartBtn');
    onBtn?.classList.toggle('ce-on', S.enabled && !S.leOnly);
    onBtn?.addEventListener('click', () => {
      // From the LE-only view, "APA on chart" switches to the full APA layer.
      if (S.enabled && S.leOnly) S.leOnly = false;
      else S.enabled = !S.enabled;
      changed();
    });
    leBtn = group.querySelector<HTMLButtonElement>('#ceLeBtn');
    leBtn?.classList.toggle('ce-on', S.enabled && S.leOnly);
    leBtn?.addEventListener('click', () => {
      if (S.enabled && S.leOnly) {
        S.leOnly = false;
        S.enabled = false;
      } else {
        S.enabled = true;
        S.leOnly = true;
      }
      changed();
    });
    const drawBtn = group.querySelector<HTMLButtonElement>('#ceDrawBtn');
    drawBtn?.addEventListener('click', () => (drawStep ? stopDraw() : startDraw()));
    drawBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      clearDrawn();
    });
    group.querySelector('#ceSettingsBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'conf-entry' } })));
  }
}
