/**
 * MSNR Levels on the chart — Indicators & Strategies → MSNR: "MSNR on chart" (toggle) and "MSNR settings". Draws
 * src/indicators/msnr.ts on the chart's closed bars (CE W 50 % optionally on 1H / 4H candles, projected):
 *  - every active level as an exact line in its colour (A pink, V purple, QML teal, RBS green, SBR yellow, OCL violet,
 *    Trendline blue, CE red): solid = fresh, dashed = tested; extended right with a `A-Level 2412.35` price tag;
 *  - A / V peaks as dots, the QML's QM box and MSS line, trendline anchors, the CE sweep line;
 *  - ▲ BUY / ▼ SELL rejection markers, trendline 3rd-touch and BREAK tags;
 *  - confluence (two or more types within the tolerance): a thicker line and `A + OCL`;
 *  - a dashboard: nearest level above / below with its distance in ATR, fresh levels per type.
 * Alerts (rejections, retests, trendline 3rd touch / break, QML MSS, CE sweep) go to the Signals & Trades log when a
 * live bar closes. Nothing is traded.
 *
 * Usage (main.ts): mountMsnr({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { panelPos } from './panelDrag';
import type { FootprintBar } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { MSNR_COLORS, MSNR_DEFAULTS, MSNR_NAMES, MSNR_TYPES, msnrActive, MsnrBar, msnrConfluence, msnrDirectionAt, MsnrLevel, msnrMssSignal, msnrNearest, msnrOutcome, MsnrParams, MsnrPlan, msnrPlan, msnrPriceAt, MsnrResult, MsnrSignal, MsnrType, runMsnr } from '../indicators/msnr';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { type DirSource, dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { dirSuffix } from '../notify/dirAlert';
import { LP } from './labelBoard';
import { tfBucketStart, tfDivides, TIMEFRAMES } from '../core/timeframes';

const KEY = 'trademax.msnr.v1';

export interface MsnrSettings {
  enabled: boolean;
  pivot: number;
  bodyMode: MsnrParams['bodyMode'];
  eqTol: number;
  touchTol: number;
  breakTol: number;
  oclMode: MsnrParams['oclMode'];
  oclImpulse: number;
  ceMinWick: number;
  /** CE W 50 % timeframe: 0 = the chart's, else 1H / 4H (closed candles, projected). */
  ceTf: number;
  qmlMssClose: boolean;
  freshOnly: boolean;
  maxPerType: number;
  lookback: number;
  showSignals: boolean;
  showConfluence: boolean;
  showDashboard: boolean;
  alerts: boolean;
  /** Alerts as the guide's JSON messages ({"event":"REJECT_RBS","dir":"BUY",…}) instead of plain text. */
  alertJson: boolean;
  /** Rejection: candle body ≥ this share of its range (0.40; precision mode 0.50). */
  rejectBody: number;
  /** RBS / SBR flip: a close beyond the level by more than this × ATR (the guide: any close = 0). */
  flipTol: number;
  /** ▲ / ▼ signals per type (precision mode: OCL and trendline signals off — confluence only). */
  signals: Record<MsnrType, boolean>;
  /** Broken levels stay on the chart (grey, dotted) for this many bars. */
  keepBroken: number;
  /** A+ checklist: the higher timeframe whose structure sets the direction (0 = the chart's own). */
  dirTf: number;
  /** Only markers with an A+ score at least this high (0 = all). */
  minScore: number;
  /** Trade boxes for triggered setups (entry → stop red, entry → TP2 green, until the trade ends): on / off … */
  boxes: boolean;
  /** … and how many. */
  tradeBoxes: 'newest' | 'last5' | 'all';
  /** Level types that get a trade box (independent of the ▲ / ▼ markers). */
  boxTypes: Record<MsnrType, boolean>;
  /** Precision boxes: only a fresh first touch with a rejection body ≥ 50 % of the candle. */
  boxPrecision: boolean;
  /** Only setups with an A+ score at least this high get a box. */
  boxMinScore: number;
  /** Also a box at the QML's MSS candle close (entry at the close, stop beyond the head). */
  boxMss: boolean;
  /** Performance panel: every setup on this chart replayed with the box plan (per type, A+ ≥ 4 / ≥ 5, all). */
  showPerf: boolean;
  show: Record<MsnrType, boolean>;
  colors: Record<MsnrType, string>;
}

export const MSNR_UI_DEFAULTS: MsnrSettings = {
  enabled: false,
  pivot: MSNR_DEFAULTS.pivot,
  bodyMode: MSNR_DEFAULTS.bodyMode,
  eqTol: MSNR_DEFAULTS.eqTol,
  touchTol: MSNR_DEFAULTS.touchTol,
  breakTol: MSNR_DEFAULTS.breakTol,
  oclMode: MSNR_DEFAULTS.oclMode,
  oclImpulse: MSNR_DEFAULTS.oclImpulse,
  ceMinWick: MSNR_DEFAULTS.ceMinWick,
  ceTf: 3_600_000,
  qmlMssClose: MSNR_DEFAULTS.qmlMssClose,
  freshOnly: false,
  maxPerType: 5,
  lookback: MSNR_DEFAULTS.lookback,
  showSignals: true,
  showConfluence: true,
  showDashboard: true,
  alerts: true,
  alertJson: false,
  rejectBody: MSNR_DEFAULTS.rejectBody,
  flipTol: MSNR_DEFAULTS.flipTol,
  signals: { A: true, V: true, QML: true, RBS: true, SBR: true, OCL: true, TL: true, CE: true },
  keepBroken: 30,
  boxes: true,
  tradeBoxes: 'last5',
  boxTypes: { A: true, V: true, QML: true, RBS: true, SBR: true, OCL: false, TL: false, CE: true },
  boxPrecision: true,
  boxMinScore: 4,
  boxMss: true,
  showPerf: true,
  dirTf: 3_600_000,
  minScore: 0,
  show: { A: true, V: true, QML: true, RBS: true, SBR: true, OCL: true, TL: true, CE: true },
  colors: { ...MSNR_COLORS },
};

export function msnrParamsOf(s: MsnrSettings, types?: Partial<Record<MsnrType, boolean>>): MsnrParams {
  return {
    ...MSNR_DEFAULTS,
    pivot: s.pivot,
    bodyMode: s.bodyMode,
    eqTol: s.eqTol,
    touchTol: s.touchTol,
    breakTol: s.breakTol,
    oclMode: s.oclMode,
    oclImpulse: s.oclImpulse,
    ceMinWick: s.ceMinWick,
    qmlMssClose: s.qmlMssClose,
    lookback: s.lookback,
    rejectBody: s.rejectBody,
    flipTol: s.flipTol,
    types: { ...s.show, ...types },
  };
}

/** Saved settings (also read by the MSNR scan). */
export function loadMsnrSettings(): MsnrSettings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<MsnrSettings>;
    return { ...MSNR_UI_DEFAULTS, ...v, show: { ...MSNR_UI_DEFAULTS.show, ...v.show }, colors: { ...MSNR_UI_DEFAULTS.colors, ...v.colors }, signals: { ...MSNR_UI_DEFAULTS.signals, ...v.signals }, boxTypes: { ...MSNR_UI_DEFAULTS.boxTypes, ...v.boxTypes } };
  } catch {
    return { ...MSNR_UI_DEFAULTS, show: { ...MSNR_UI_DEFAULTS.show }, colors: { ...MSNR_UI_DEFAULTS.colors }, signals: { ...MSNR_UI_DEFAULTS.signals }, boxTypes: { ...MSNR_UI_DEFAULTS.boxTypes } };
  }
}

/** The guide's "Precision mode" (section 8.2): core types with signals, OCL / trendline as confluence only, fresh
 *  levels only, confluence on, CE from 1H, rejection body 0.50, MSS by close, pivot 5, touch 0.05 ATR, any-close flips. */
export function msnrPrecision(s: MsnrSettings): MsnrSettings {
  return {
    ...s,
    show: { A: true, V: true, QML: true, RBS: true, SBR: true, OCL: true, TL: true, CE: true },
    signals: { A: true, V: true, QML: true, RBS: true, SBR: true, OCL: false, TL: false, CE: true },
    boxTypes: { A: true, V: true, QML: true, RBS: true, SBR: true, OCL: false, TL: false, CE: true },
    boxPrecision: true,
    boxMinScore: Math.max(4, s.boxMinScore),
    ceTf: 3_600_000,
    freshOnly: true,
    showConfluence: true,
    rejectBody: 0.5,
    qmlMssClose: true,
    pivot: 5,
    touchTol: 0.05,
    flipTol: 0,
  };
}

/** The guide's alert events. */
export function msnrEvent(type: MsnrType, kind: 'reject' | 'touch3' | 'break' | 'retest'): string {
  if (kind === 'touch3') return 'TRENDLINE_3RD_TOUCH';
  if (kind === 'break') return 'TRENDLINE_BREAK';
  if (kind === 'retest') return `${type}_RETEST`;
  return `REJECT_${type === 'TL' ? 'TRENDLINE' : type}`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number) => (!Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
};
const BUY = '#3b82f6';
const SELL = '#ef4444';
const tfName = (ms: number) => (ms >= 3_600_000 ? `${ms / 3_600_000}H` : `${ms / 60_000}m`);

type Field =
  | { k: string; label: string; t: 'bool' }
  | { k: string; label: string; t: 'num'; min?: number; max?: number; step?: number }
  | { k: string; label: string; t: 'sel'; opts: Array<[string | number, string]> }
  | { k: string; label: string; t: 'color' };

const FORM: Array<[string, Field[]]> = [
  ['Global', [
    { k: 'pivot', label: 'Swing length (bars each side)', t: 'num', min: 2, max: 20, step: 1 },
    { k: 'bodyMode', label: 'Swing body level', t: 'sel', opts: [['junction', 'Bull close / bear open junction'], ['close', 'Bull close only']] },
    { k: 'touchTol', label: 'Touch tolerance (× ATR)', t: 'num', min: 0, step: 0.05 },
    { k: 'eqTol', label: 'Equal-level / confluence tolerance (× ATR)', t: 'num', min: 0.05, step: 0.05 },
    { k: 'breakTol', label: 'Break tolerance, body close beyond (× ATR)', t: 'num', min: 0, step: 0.05 },
    { k: 'flipTol', label: 'RBS / SBR flip: close beyond by (× ATR; 0 = any close)', t: 'num', min: 0, step: 0.05 },
    { k: 'rejectBody', label: 'Rejection body (share of the candle; precision 0.50)', t: 'num', min: 0.1, max: 0.9, step: 0.05 },
    { k: 'keepBroken', label: 'Keep broken levels (grey) for N bars', t: 'num', min: 0, max: 500, step: 5 },
    { k: 'freshOnly', label: 'Fresh (untested) levels only', t: 'bool' },
    { k: 'maxPerType', label: 'Levels per type', t: 'num', min: 1, max: 20, step: 1 },
    { k: 'lookback', label: 'Lookback (bars)', t: 'num', min: 100, max: 3000, step: 100 },
  ]],
  ['Level types', MSNR_TYPES.flatMap((t): Field[] => [
    { k: `show.${t}`, label: `Show ${MSNR_NAMES[t]}${t === 'A' ? ' (Classic A)' : t === 'V' ? ' (Classic V)' : t === 'CE' ? ' (CE W 50%)' : ''}`, t: 'bool' },
    { k: `colors.${t}`, label: `${MSNR_NAMES[t]} colour`, t: 'color' },
  ])],
  ['QML / OCL / CE', [
    { k: 'qmlMssClose', label: 'QML: require the MSS by a close', t: 'bool' },
    { k: 'oclMode', label: 'OCL filter', t: 'sel', opts: [['both', 'Colour change AND impulse (guide default)'], ['either', 'Either colour change or impulse'], ['impulse', 'Impulse only'], ['turn', 'Direction change only'], ['none', 'None (every junction)']] },
    { k: 'oclImpulse', label: 'OCL impulse body (× ATR)', t: 'num', min: 0.5, step: 0.1 },
    { k: 'ceTf', label: 'CE W 50% timeframe', t: 'sel', opts: [[0, 'Chart timeframe'], ...TIMEFRAMES.map(([v, l]): [number, string] => [v, `${l} (projected)`])] },
    { k: 'ceMinWick', label: 'CE minimum wick (× body)', t: 'num', min: 0.5, step: 0.1 },
  ]],
  ['Signals per type', MSNR_TYPES.map((t): Field => ({ k: `signals.${t}`, label: `${MSNR_NAMES[t]} signals (▲ / ▼)`, t: 'bool' }))],
  ['Trade boxes', [
    { k: 'boxes', label: 'Trade boxes on triggered setups (SL red · TP green · result)', t: 'bool' },
    { k: 'tradeBoxes', label: 'How many', t: 'sel', opts: [['newest', 'Newest setup only'], ['last5', 'Last 5 setups'], ['all', 'Every setup on screen']] },
    { k: 'boxPrecision', label: 'Precision: fresh first touch + rejection body ≥ 50 % only', t: 'bool' },
    { k: 'boxMinScore', label: 'Minimum A+ score for a box', t: 'sel', opts: [[0, 'Any'], [3, '3 / 6'], [4, '4 / 6 (tradeable)'], [5, '5 / 6 (A+)'], [6, '6 / 6']] },
    { k: 'boxMss', label: 'Box at the QML\'s MSS candle close (entry at the close, stop beyond the head)', t: 'bool' },
    ...MSNR_TYPES.map((t): Field => ({ k: `boxTypes.${t}`, label: `Box for ${MSNR_NAMES[t]} setups`, t: 'bool' })),
  ]],
  ['A+ checklist', [
    { k: 'dirTf', label: 'Direction from (structure: newest QML / RBS / SBR)', t: 'sel', opts: [[0, 'Chart timeframe'], ...TIMEFRAMES] },
    { k: 'minScore', label: 'Show signals scoring at least', t: 'sel', opts: [[0, 'All'], [4, '4 / 6 (tradeable)'], [5, '5 / 6 (A+)'], [6, '6 / 6']] },
  ]],
  ['Signals & display', [
    { k: 'showSignals', label: 'Rejection markers (▲ BUY / ▼ SELL)', t: 'bool' },
    { k: 'showConfluence', label: 'Highlight confluence (2+ types)', t: 'bool' },
    { k: 'showDashboard', label: 'Dashboard (nearest levels, fresh counts)', t: 'bool' },
    { k: 'showPerf', label: 'Performance panel (this chart: per type, A+ ≥ 4 / ≥ 5, all)', t: 'bool' },
    { k: 'alerts', label: 'Alerts to the Signals & Trades log', t: 'bool' },
    { k: 'alertJson', label: 'Alerts as JSON messages (the guide\'s format)', t: 'bool' },
  ]],
];

/** A level with the bars it indexes into (CE levels may come from 1H / 4H candles). */
interface DL {
  L: MsnrLevel;
  bars: readonly MsnrBar[];
  tf: number;
  res: MsnrResult;
}

/** The structure run that sets the A+ direction (the chart's own, or 1H / 4H candles). */
export interface MsnrDirSrc {
  res: MsnrResult;
  bars: readonly MsnrBar[];
  tf: number;
}

export const msnrOnly = (keep: MsnrType[]) => Object.fromEntries(MSNR_TYPES.map((t) => [t, keep.includes(t)])) as Record<MsnrType, boolean>;

/** The A+ plan of a signal (entry, stop, TP1 / TP2, score), with the direction read from `dir` at the signal's close. */
export function msnrSignalPlan(res: MsnrResult, bars: readonly MsnrBar[], tf: number, L: MsnrLevel, s: MsnrSignal, dir?: MsnrDirSrc): MsnrPlan {
  const tClose = bars[s.i].t + tf;
  const src = dir ?? { res, bars, tf };
  // A QML's MSS-candle entry: the stop goes beyond the QM head (where the pattern is wrong), not the candle's wick.
  const head = MSS_SIGNALS.has(s) ? L.qm?.head : undefined;
  return msnrPlan(res, bars, L, s, msnrDirectionAt(src.res, src.bars, src.tf, tClose), 0.15, head);
}

/** Synthetic MSS-candle signals (one per QML level, kept so the plan cache stays stable). */
const MSS_SIGNALS = new WeakSet<MsnrSignal>();
const MSS_OF = new WeakMap<MsnrLevel, MsnrSignal>();
function mssSignalOf(L: MsnrLevel, bars: readonly MsnrBar[]): MsnrSignal | undefined {
  let s = MSS_OF.get(L);
  if (!s) {
    s = msnrMssSignal(L, bars);
    if (!s) return undefined;
    MSS_SIGNALS.add(s);
    MSS_OF.set(L, s);
  }
  return s;
}

export function mountMsnr(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: MsnrSettings = loadMsnrSettings();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const toBars = (bs: readonly FootprintBar[]): MsnrBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));

  // ── Higher-timeframe candles for CE W 50 % (refreshed every minute; resampled from the chart as a fallback) ──
  const htf = new Map<string, { bars: MsnrBar[]; at: number; loading?: boolean }>();
  const htfBars = (tf: number): MsnrBar[] | undefined => {
    const own = `${app.feed?.name ?? ''}|${app.feed?.symbol ?? ''}|${tf}`;
    const e = htf.get(own);
    if (app.feed && !e?.loading && (!e || Date.now() - e.at > 60_000)) {
      const feed = app.feed;
      htf.set(own, { bars: e?.bars ?? [], at: e?.at ?? 0, loading: true });
      fetchHistoryBars(feed, tf, app.grid, 500)
        .then((bs) => htf.set(own, { bars: toBars(bs.slice(0, -1)), at: Date.now() }))
        .catch(() => htf.set(own, { bars: [], at: Date.now() }))
        .finally(() => {
          cache = undefined;
          app.dirty = true;
        });
    }
    const got = htf.get(own)?.bars;
    if (got?.length) return got;
    const ct = app.cfg.timeframeMs;
    const all = toBars((app.fp?.bars ?? []).slice(0, -1) as FootprintBar[]);
    if (!(tf > ct && tfDivides(ct, tf)) || !all.length) return undefined;
    const out: MsnrBar[] = [];
    for (const b of all) {
      const t = tfBucketStart(b.t, tf);
      const last = out[out.length - 1];
      if (last && last.t === t) {
        last.h = Math.max(last.h, b.h);
        last.l = Math.min(last.l, b.l);
        last.c = b.c;
      } else out.push({ ...b, t });
    }
    return out.slice(0, -1); // the newest is still forming
  };

  // ── Engine run (closed bars; recomputed when the bars or the settings change) ──
  type PerfRow = { name: string; color: string; r: number[] };
  type Perf = { rows: PerfRow[]; open: number; preset: string };
  /** The box setups as trades for With / Opposite / Mirror; `t` = each trade's entry and exit candle on the chart. */
  type MsnrDirTrades = { t: number[]; trades: ReturnType<DirSource['trades']>; done: Array<{ dir: 1 | -1; r: number }> };
  type Cache = { key: string; res: MsnrResult; bars: MsnrBar[]; ce?: { res: MsnrResult; bars: MsnrBar[]; tf: number }; dir: MsnrDirSrc; plans: WeakMap<MsnrSignal, MsnrPlan>; perf?: Perf; dir2?: MsnrDirTrades };
  let cache: Cache | undefined;
  const state = (): Cache | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(0, -1);
    if (closed.length < 30) return undefined;
    const last = closed[closed.length - 1];
    const ceTf = S.ceTf > app.cfg.timeframeMs ? S.ceTf : 0;
    const hb = ceTf && S.show.CE ? htfBars(ceTf) : undefined;
    const dirTf = S.dirTf > app.cfg.timeframeMs ? S.dirTf : 0;
    const db = dirTf ? htfBars(dirTf) : undefined;
    const key = `${JSON.stringify(S)}|${closed.length}|${closed[0].start}|${last.start}|${last.close}|${hb?.length ?? 0}|${hb?.[hb.length - 1]?.t ?? 0}|${db?.length ?? 0}|${db?.[db.length - 1]?.t ?? 0}`;
    if (cache?.key !== key) {
      const bars = toBars(closed);
      const res = runMsnr(bars, msnrParamsOf(S, ceTf ? { CE: false } : {}));
      let ce: Cache['ce'];
      if (ceTf && hb?.length) {
        const r = runMsnr(hb, { ...msnrParamsOf(S), types: msnrOnly(['CE']), lookback: hb.length });
        for (const L of r.levels) L.tfLabel = `HTF · ${tfName(ceTf)}`;
        ce = { res: r, bars: hb, tf: ceTf };
      }
      // The A+ direction: the newest QML / RBS / SBR on the chosen timeframe (closed candles only).
      let dir: MsnrDirSrc = { res, bars, tf: app.cfg.timeframeMs || 60_000 };
      if (dirTf && db?.length) dir = { res: runMsnr(db, { ...msnrParamsOf(S), types: msnrOnly(['QML', 'RBS', 'SBR']), lookback: db.length }), bars: db, tf: dirTf };
      const prev = cache;
      cache = { key, res, bars, ce, dir, plans: new WeakMap() };
      if (prev && prev.bars.length && last.start > prev.bars[prev.bars.length - 1].t) fireAlerts(cache);
    }
    return cache;
  };

  const planOf = (cs: Cache, d: DL, s: MsnrSignal): MsnrPlan => {
    let pl = cs.plans.get(s);
    if (!pl) {
      pl = msnrSignalPlan(d.res, d.bars, d.tf, d.L, s, cs.dir);
      cs.plans.set(s, pl);
    }
    return pl;
  };
  /** Does this signal pass the per-type switch and the minimum A+ score? */
  const passes = (cs: Cache, d: DL, s: MsnrSignal) => S.signals[d.L.type] && (s.kind === 'break' || S.minScore <= 0 || planOf(cs, d, s).score >= S.minScore);

  // ── Alerts: once per closed live bar (the guide's events; text or JSON) ──
  let alertedT = 0;
  const fireAlerts = (cs: Cache) => {
    const lastI = cs.bars.length - 1;
    const lastT = cs.bars[lastI]?.t ?? 0;
    if (!S.alerts || !S.enabled || lastT <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = lastT;
    const sym = app.feed?.symbol ?? '';
    const tf = app.cfg.timeframeMs || 60_000;
    const say = (text: string, j: Record<string, unknown>) =>
      app.pushEvent({ ts: Date.now(), level: 'signal', text: S.alertJson ? JSON.stringify({ ...j, symbol: sym, tf: tfName(tf) }) : `MSNR · ${text} · ${sym}` });
    const atr = cs.res.atr[lastI] || 0;
    for (const L of cs.res.levels) {
      if (!S.show[L.type]) continue;
      const d: DL = { L, bars: cs.bars, tf, res: cs.res };
      for (const s of L.signals)
        if (s.i === lastI && passes(cs, d, s)) {
          const side = s.dir === 1 ? 'BUY' : 'SELL';
          const ev = msnrEvent(L.type, s.kind);
          if (s.kind === 'break') {
            say(`${MSNR_NAMES[L.type]} BREAK (${s.dir === 1 ? 'up' : 'down'}) @ ${fmtP(s.price)}`, { event: ev, dir: side, price: s.price });
            continue;
          }
          const pl = planOf(cs, d, s);
          const extra = `${pl.score}/6 · SL ${fmtP(pl.stop)} · TP1 ${fmtP(pl.tp1)} · TP2 ${fmtP(pl.tp2)}${s.strong ? ' · ★ strong setup' : ''}${s.conf?.length ? ` · + ${s.conf.join(' + ')}` : ''}${dirSuffix(dirOf('msnr'), { dir: pl.dir, entry: pl.entry, stop: pl.stop, target: pl.tp2 })}`;
          const what = s.kind === 'touch3' ? 'Trendline 3rd touch' : s.kind === 'retest' ? `${L.type} retest` : `Rejection at ${MSNR_NAMES[L.type]}`;
          say(`${what} → ${side} @ ${fmtP(s.price)} · ${extra}`, {
            event: ev, dir: side, level: L.type, price: s.price, score: pl.score, entry: pl.entry, sl: pl.stop, tp1: pl.tp1, tp2: pl.tp2,
            fresh: !!s.fresh, confluence: s.conf ?? [], strong: !!s.strong,
          });
        }
      if (L.type === 'QML' && L.iAct === lastI && L.qm)
        say(`QML MSS: ${L.side === -1 ? 'sell' : 'buy'} level ${fmtP(L.price)} (MSS ${fmtP(L.qm.mssPrice)})`, { event: 'QML_MSS', dir: L.side === 1 ? 'BUY' : 'SELL', price: L.price, mss: L.qm.mssPrice });
      if (L.type === 'CE' && L.iAct === lastI) say(`CE sweep: Wick 50% ${fmtP(L.price)}`, { event: 'CE_SWEEP', price: L.price });
      // CONFLUENCE: a level confirmed on this bar lands on another type already in force.
      if (S.showConfluence && L.iAct === lastI && L.type !== 'TL' && atr > 0) {
        const others = new Set(cs.res.levels.filter((M) => M !== L && M.type !== L.type && S.show[M.type] && M.iAct < lastI && M.state !== 'broken' && Math.abs(msnrPriceAt(M, lastI) - L.price) <= S.eqTol * atr).map((M) => M.type));
        if (others.size) say(`CONFLUENCE ${[L.type, ...others].join(' + ')} @ ${fmtP(L.price)}`, { event: 'CONFLUENCE', types: [L.type, ...others], price: L.price });
      }
    }
  };

  // ── Performance panel: ✕ hides it, the "▸ MSNR performance" tab shows it again (clicks on the chart canvas) ──
  let perfBtn: { x: number; y: number; w: number; h: number } | undefined;
  const setPerf = (on: boolean) => {
    S.showPerf = on;
    save();
    app.dirty = true;
    perfRibbonBtn?.classList.toggle('ms-on', on);
    render();
  };
  document.getElementById('chart')?.addEventListener(
    'click',
    (e) => {
      const r = perfBtn;
      if (!S.enabled || !r) return;
      if (e.offsetX < r.x || e.offsetX > r.x + r.w || e.offsetY < r.y || e.offsetY > r.y + r.h) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      setPerf(!S.showPerf);
    },
    true,
  );
  let perfRibbonBtn: HTMLButtonElement | null = null;

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const cs = state();
    if (!cs) return;
    draw(g, tr, cs);
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, cs: Cache) => {
    const tf = app.cfg.timeframeMs || 60_000;
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const lastI = cs.bars.length - 1;
    const lastT = cs.bars[lastI].t;
    const lastClose = cs.bars[lastI].c;
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : fmtP(p));
    const yOf = (p: number) => tr.pToY(p);
    const xT = (t: number) => tr.tsToX(t);
    const tOf = (d: DL, i: number) => (i < d.bars.length ? d.bars[Math.max(0, i)].t : d.bars[d.bars.length - 1].t + (i - d.bars.length + 1) * d.tf);
    const visT = cs.bars[Math.max(0, Math.min(lastI, tr.first))]?.t ?? 0;
    const atr = cs.res.atr[lastI] || 0;

    const main: DL[] = cs.res.levels.map((L) => ({ L, bars: cs.bars, tf, res: cs.res }));
    const ceList: DL[] = cs.ce ? cs.ce.res.levels.map((L) => ({ L, bars: cs.ce!.bars, tf: cs.ce!.tf, res: cs.ce!.res })) : [];
    const all = [...main, ...ceList].filter((d) => S.show[d.L.type]);
    const activeSet = new Set(msnrActive(all.map((d) => d.L), S.maxPerType, S.freshOnly));
    const active = all.filter((d) => activeSet.has(d.L));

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
    const dot = (x: number, y: number, col: string, r = 3.5) => {
      g.fillStyle = col;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
    };
    // Inline text goes through the chart's shared label board when there is one (it skips text that would overlap
    // other layers' labels); otherwise it is drawn directly.
    const text = (s: string, x: number, y: number, col: string, align: CanvasTextAlign = 'left', px = 10, priority: number = LP.marker) => {
      if (tr.labels) {
        tr.labels.text({ x, y, text: s, color: col, align: align === 'center' ? 'center' : align === 'right' ? 'right' : 'left', baseline: 'middle', priority });
        return;
      }
      g.font = `600 ${px}px system-ui, sans-serif`;
      g.fillStyle = col;
      g.textAlign = align;
      g.fillText(s, x, y);
    };

    // Confluence groups among the active levels (at the last bar).
    const groups = S.showConfluence ? msnrConfluence(active.map((d) => d.L), lastI, S.eqTol * atr) : [];
    const inGroup = new Set(groups.flatMap((gr) => gr.levels));

    // Broken levels: grey and dotted for `keepBroken` bars after the break (trendlines only if they earned a 3rd touch).
    if (S.keepBroken > 0)
      for (const d of all) {
        const L = d.L;
        if (L.state !== 'broken' || L.iBroken === undefined) continue;
        if (L.type === 'TL' && !L.signals.some((s) => s.kind === 'touch3')) continue;
        const tB = tOf(d, L.iBroken);
        if (tB < lastT - S.keepBroken * tf) continue;
        const xB = xT(tB + d.tf);
        const grey = 'rgba(138,143,156,0.55)';
        if (L.type === 'TL') {
          const a0 = L.anchors![0];
          line(xT(tOf(d, a0.i) + d.tf / 2), yOf(a0.p), xB, yOf(msnrPriceAt(L, L.iBroken)), grey, 1, [2, 3]);
          continue;
        }
        const y = yOf(L.price);
        line(xT(tOf(d, L.i0)), y, xR, y, grey, 1, [2, 3]);
        text(`${L.type} broken`, xB + 4, y + (L.side === 1 ? 9 : -9), 'rgba(138,143,156,0.9)', 'left', 9);
      }

    // QML boxes + MSS lines (drawn first, under the lines).
    for (const d of active)
      if (d.L.type === 'QML' && d.L.qm) {
        const q = d.L.qm;
        const col = d.L.side === -1 ? S.colors.QML : '#ff5c8a';
        const xh = xT(tOf(d, q.h2)) - 6;
        const x1 = xT(tOf(d, q.mss) + d.tf);
        const y0 = yOf(d.L.price), y1 = yOf(q.head);
        const w = Math.max(12, x1 - xh);
        g.fillStyle = rgba(col, 0.12);
        g.fillRect(xh, Math.min(y0, y1), w, Math.abs(y1 - y0));
        g.strokeStyle = rgba(col, 0.6);
        g.strokeRect(xh + 0.5, Math.min(y0, y1) + 0.5, w, Math.abs(y1 - y0));
        text('QM', xh + 8, (y0 + y1) / 2, col, 'left', 10);
        const yM = yOf(q.mssPrice);
        line(xT(tOf(d, q.l1)), yM, x1, yM, '#facc15', 1.2, []);
        dot(x1, yM, '#facc15', 3);
        text('MSS', xT(tOf(d, q.l1)) + 2, yM + (d.L.side === -1 ? 9 : -9), '#facc15', 'left', 9);
      }

    // Level lines + right-edge tags (stacked so they never overlap).
    const tags: Array<{ y: number; txt: string; col: string; bold: boolean; price: number }> = [];
    for (const d of active) {
      const L = d.L;
      const col = S.colors[L.type];
      const conf = inGroup.has(L);
      const w = conf ? 2.6 : 1.4;
      const dash = L.state === 'tested' ? [6, 4] : [];
      if (L.type === 'TL') {
        const a0 = L.anchors![0];
        const xA = xT(tOf(d, a0.i) + d.tf / 2);
        const iEnd = lastI + 12;
        line(xA, yOf(a0.p), Math.min(xR, xT(lastT + 12 * tf)), yOf(msnrPriceAt(L, iEnd)), col, w, dash);
        for (const a of L.anchors!) dot(xT(tOf(d, a.i) + d.tf / 2), yOf(a.p), '#ff5c8a', 3);
        tags.push({ y: yOf(msnrPriceAt(L, lastI)), txt: `Trendline ${fmt(msnrPriceAt(L, lastI))}`, col, bold: conf, price: msnrPriceAt(L, lastI) });
        continue;
      }
      const x0 = xT(tOf(d, L.i0));
      const y = yOf(L.price);
      line(x0, y, xR, y, col, w, dash);
      if (L.type === 'A' || L.type === 'V') for (const pk of L.peaks ?? []) dot(xT(tOf(d, pk) + d.tf / 2), y, col, 3.5);
      if (L.type === 'CE' && L.swept !== undefined) {
        const ys = yOf(L.swept);
        line(x0 - 30, ys, x0 + 40, ys, rgba(col, 0.7), 1, [2, 3]);
        text('Sweep', x0 + 42, ys, rgba(col, 0.9), 'left', 9);
      }
      // The guide: the flip is confirmed by the first retest — "now support / resistance" appears there.
      if ((L.type === 'RBS' || L.type === 'SBR') && L.retestI !== undefined) text(L.type === 'RBS' ? 'now support' : 'now resistance', xT(tOf(d, L.retestI)) + 4, y + (L.type === 'RBS' ? 9 : -9), rgba(col, 0.9), 'left', 9);
      tags.push({ y, txt: `${MSNR_NAMES[L.type]}${L.tfLabel ? ` · ${L.tfLabel}` : ''} ${fmt(L.price)}`, col, bold: conf, price: L.price });
    }
    for (const gr of groups) tags.push({ y: yOf(gr.price), txt: `★ ${gr.types.join(' + ')}`, col: '#ffffff', bold: true, price: gr.price });
    // The chart's shared right-edge column: merged / nudged with the other layers' price labels (VWAP, pPOC …).
    if (tr.labels) {
      for (const t of tags) tr.labels.price({ price: t.price, text: t.txt, color: t.col, priority: t.bold ? LP.key + 5 : LP.key, showPrice: false });
      tags.length = 0;
    }
    tags.sort((a, b) => a.y - b.y);
    let lastY = -Infinity;
    for (const t of tags) {
      const y = Math.max(t.y, lastY + 14);
      lastY = y;
      g.font = `${t.bold ? 700 : 600} 10px system-ui, sans-serif`;
      const w = g.measureText(t.txt).width + 8;
      g.fillStyle = rgba('#0d1117', 0.85);
      g.fillRect(xR - w - 2, y - 7, w, 14);
      g.strokeStyle = rgba(t.col, 0.8);
      g.strokeRect(xR - w - 2 + 0.5, y - 7 + 0.5, w - 1, 13);
      g.fillStyle = t.col;
      g.textAlign = 'left';
      g.fillText(t.txt, xR - w + 2, y + 0.5);
    }

    // Signals: ▲ BUY / ▼ SELL (blue / red), trendline 3rd touch and BREAK. A trendline is drawn through every pair
    // of swings, so only lines that earned a 3rd touch (or the newest line each side) show their signals.
    const tls = all.filter((d) => d.L.type === 'TL');
    const newestTl = new Set([-1, 1].map((side) => tls.filter((d) => d.L.side === side).pop()?.L));
    const showSigs = (L: MsnrLevel) => L.type !== 'TL' || newestTl.has(L) || L.signals.some((s) => s.kind === 'touch3');
    let newest: { d: DL; s: MsnrSignal; t: number } | undefined;
    const setups: Array<{ d: DL; s: MsnrSignal; t: number }> = [];
    if (S.showSignals)
      for (const d of all) {
        if (!showSigs(d.L) || !S.signals[d.L.type]) continue;
        for (const s of d.L.signals) {
          if (!passes(cs, d, s)) continue;
          const t = tOf(d, s.i);
          if (s.kind !== 'break' && (!newest || t > newest.t)) newest = { d, s, t };
          if (t < visT) continue;
          const b = d.bars[s.i];
          const x = xT(t + d.tf / 2);
          if (s.kind === 'break') {
            text('BREAK', x, yOf(s.dir === 1 ? b.h : b.l) + (s.dir === 1 ? -12 : 12), S.colors.TL, 'center', 9);
            continue;
          }
          const col = s.dir === 1 ? BUY : SELL;
          const y = s.dir === 1 ? yOf(b.l) + 10 : yOf(b.h) - 10;
          g.fillStyle = col;
          g.beginPath();
          if (s.dir === 1) {
            g.moveTo(x, y - 5);
            g.lineTo(x - 5, y + 4);
            g.lineTo(x + 5, y + 4);
          } else {
            g.moveTo(x, y + 5);
            g.lineTo(x - 5, y - 4);
            g.lineTo(x + 5, y - 4);
          }
          g.closePath();
          g.fill();
          const sc = planOf(cs, d, s).score;
          text(`${s.dir === 1 ? 'BUY' : 'SELL'} ${sc}/6${s.kind === 'touch3' ? ' · TL 3rd' : ''}`, x, s.dir === 1 ? y + 12 : y - 12, sc >= 5 ? '#f2b705' : col, 'center', 9);
          if (s.strong) text('★ strong setup', x, s.dir === 1 ? y + 23 : y - 23, '#f2b705', 'center', 9);
        }
      }

    // Trade boxes: each triggered setup's plan as a position box — entry → stop red, entry → TP2 green (TP1 dashed),
    // from the signal candle until the trade ended (stop / break-even / TP2 / 20-candle time exit) or to the right edge.
    // Box setups: their own type selection and precision rules (independent of the marker switches).
    if (S.boxes)
      for (const d of all) {
        if (!S.boxTypes[d.L.type] || !showSigs(d.L)) continue;
        for (const s of d.L.signals) {
          if (s.kind === 'break') continue;
          if (S.boxPrecision) {
            const b = d.bars[s.i];
            const range = b.h - b.l;
            if (!s.fresh || !(range > 0) || Math.abs(b.c - b.o) < 0.5 * range) continue;
          }
          if (S.boxMinScore > 0 && planOf(cs, d, s).score < S.boxMinScore) continue;
          setups.push({ d, s, t: tOf(d, s.i) });
        }
        // The QML's MSS candle: an entry at its close (the precision candle rule does not apply; the score does).
        if (S.boxMss && d.L.type === 'QML') {
          const s = mssSignalOf(d.L, d.bars);
          if (s && !(S.boxMinScore > 0 && planOf(cs, d, s).score < S.boxMinScore)) setups.push({ d, s, t: tOf(d, s.i) });
        }
      }
    if (S.boxes) {
      if (!cs.dir2) {
        const t: number[] = [];
        const done: Array<{ dir: 1 | -1; r: number }> = [];
        const ct = app.cfg.timeframeMs || 60_000;
        const trades = [...setups].sort((u, v) => u.t + u.d.tf - v.t - v.d.tf).map(({ d, s, t: at }) => {
          const pl = planOf(cs, d, s);
          const o = msnrOutcome(pl, d.bars, s.i, 20);
          if (o.r !== undefined) done.push({ dir: s.dir, r: o.r });
          // Entry at the signal candle's close = the close of the chart candle that ends with it.
          const i = t.push(at + d.tf - ct) - 1;
          const exitI = o.exitI !== undefined ? t.push(tOf(d, o.exitI) + d.tf - ct) - 1 : undefined;
          return dirTrade(pl.dir, i, pl.entry, pl.stop, pl.tp2, exitI, o.how === 'time' || o.how === 'tp1-time');
        });
        cs.dir2 = { t, trades, done };
      }
      const own = cs.dir2;
      drawPerfPanel(g, tr, 'msnr', 'MSNR BOXES', perfOf(own, () => own.done), { dir: { bars: app.fp?.bars, t: own.t, trades: () => own.trades }, visible: () => S.enabled && S.boxes });
    }
    if (S.boxes && setups.length && !dirFlipped('msnr')) {
      setups.sort((u, v) => u.t - v.t);
      const pick = S.tradeBoxes === 'newest' ? setups.slice(-1) : S.tradeBoxes === 'last5' ? setups.slice(-5) : setups.filter((x) => x.t >= visT).slice(-40);
      for (const { d, s, t } of pick) {
        const pl = planOf(cs, d, s);
        const out = msnrOutcome(pl, d.bars, s.i, 20);
        const x0 = xT(t + d.tf);
        const x1 = out.exitI !== undefined ? xT(tOf(d, out.exitI) + d.tf) : xR;
        if (x1 < 0 || x0 > xR) continue;
        const w = Math.max(6, Math.min(xR, x1) - x0);
        const yE = yOf(pl.entry), yS = yOf(pl.stop), yT = yOf(pl.tp2), y1 = yOf(pl.tp1);
        g.fillStyle = 'rgba(239,68,68,0.16)';
        g.fillRect(x0, Math.min(yE, yS), w, Math.abs(yS - yE));
        g.fillStyle = 'rgba(34,197,94,0.14)';
        g.fillRect(x0, Math.min(yE, yT), w, Math.abs(yT - yE));
        g.strokeStyle = 'rgba(239,68,68,0.6)';
        g.strokeRect(x0 + 0.5, Math.min(yE, yS) + 0.5, w, Math.abs(yS - yE));
        g.strokeStyle = 'rgba(34,197,94,0.55)';
        g.strokeRect(x0 + 0.5, Math.min(yE, yT) + 0.5, w, Math.abs(yT - yE));
        line(x0, y1, x0 + w, y1, 'rgba(34,197,94,0.7)', 1, [4, 3]);
        line(x0, yE, x0 + w, yE, 'rgba(242,183,5,0.9)', 1.2, []);
        const rr = ((pl.tp2 - pl.entry) * pl.dir) / pl.risk;
        const res = out.r === undefined ? 'open' : `${out.r >= 0 ? '+' : ''}${out.r.toFixed(2)}R ${out.how === 'sl' ? 'stop' : out.how === 'be' ? 'break-even' : out.how === 'tp2' ? 'TP2' : 'time exit'}`;
        const resCol = out.r === undefined ? '#f2b705' : out.r > 0 ? '#22c55e' : out.r < 0 ? '#ef4444' : '#8a8f9c';
        // A solid tag just inside the box on the entry line (always on screen, never dropped by the label board).
        const tag = (txt: string, x: number, y: number, col: string) => {
          g.font = '600 10px system-ui, sans-serif';
          const tw = g.measureText(txt).width + 8;
          const yy = Math.max(top + 8, Math.min(tr.priceBottom - 8, y));
          g.fillStyle = rgba('#0d1117', 0.85);
          g.fillRect(x, yy - 7, tw, 14);
          g.strokeStyle = col;
          g.strokeRect(x + 0.5, yy - 6.5, tw - 1, 13);
          g.fillStyle = col;
          g.textAlign = 'left';
          g.textBaseline = 'middle';
          g.fillText(txt, x + 4, yy + 0.5);
        };
        tag(`${s.dir === 1 ? 'BUY' : 'SELL'} ${MSS_SIGNALS.has(s) ? 'QML MSS' : d.L.type} ${pl.score}/6 · R:R ${rr.toFixed(1)} · ${res}`, x0 + 2, yE + (s.dir === 1 ? -9 : 9), resCol);
        tag(`SL ${fmt(pl.stop)}`, x0 + 2, yE + (s.dir === 1 ? 9 : -9), '#ef4444');
      }
    }

    // The newest signal's plan while it is open: SL, TP1 (close 50 %, stop to break-even), TP2; time stop 20 candles.
    let planRow = '';
    if (newest) {
      const { d, s } = newest;
      const pl = planOf(cs, d, s);
      const out = msnrOutcome(pl, d.bars, s.i, 20);
      planRow = `last: ${s.dir === 1 ? 'BUY' : 'SELL'} ${d.L.type} ${pl.score}/6 · ${out.r === undefined ? 'open' : `${out.r >= 0 ? '+' : ''}${out.r.toFixed(2)}R ${out.how}`}`;
      // With trade boxes on, the box already shows the open plan.
      if (out.r === undefined && !S.boxes) {
        const x0 = xT(newest.t + d.tf / 2);
        const rr = (p: number) => (((p - pl.entry) * pl.dir) / pl.risk).toFixed(1);
        const marks: Array<[number, string, string]> = [[pl.stop, 'SL', SELL], [pl.tp1, `TP1 ${rr(pl.tp1)}R · 50%`, '#22c55e'], [pl.tp2, `TP2 ${rr(pl.tp2)}R`, '#22c55e']];
        for (const [p, lab, c] of marks) {
          line(x0, yOf(p), xR, yOf(p), rgba(c, 0.75), 1, [5, 3]);
          text(`${lab} ${fmt(p)}`, x0 + 4, yOf(p) - 7, c, 'left', 9);
        }
        line(x0, yOf(pl.entry), xR, yOf(pl.entry), 'rgba(242,183,5,0.6)', 1, [1, 3]);
      }
    }
    g.restore();

    let perfRect: { x: number; y: number; w: number; h: number } | undefined;
    perfBtn = undefined;
    // Hidden: a small tab that brings the panel back.
    if (!S.showPerf) {
      const txt = '▸ MSNR performance';
      g.save();
      g.font = '600 11px system-ui, sans-serif';
      const w = g.measureText(txt).width + 14;
      const r = { x: 8, y: top + 24, w, h: 18 };
      g.fillStyle = rgba('#0d1117', 0.85);
      g.fillRect(r.x, r.y, r.w, r.h);
      g.strokeStyle = rgba('#f2b705', 0.6);
      g.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
      g.fillStyle = '#f2b705';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, r.x + 7, r.y + 9.5);
      g.restore();
      tr.labels?.reserve(r);
      perfBtn = r;
    }
    // Performance (top left): every setup on this chart's candles replayed with the box plan and exits — per level
    // type, A+ ≥ 4 / ≥ 5 and all; precision rules as for the boxes. Before costs; computed once per candle set.
    if (S.showPerf) {
      if (!cs.perf) {
        const rows: PerfRow[] = MSNR_TYPES.map((t) => ({ name: MSNR_NAMES[t], color: S.colors[t], r: [] }));
        const a4: PerfRow = { name: 'A+ score ≥ 4', color: '#f2b705', r: [] };
        const a5: PerfRow = { name: 'A+ score ≥ 5', color: '#f2b705', r: [] };
        const allR: PerfRow = { name: 'All signals', color: '#ffffff', r: [] };
        let open = 0;
        const take = (d: DL, s: MsnrSignal) => {
          const pl = planOf(cs, d, s);
          const out = msnrOutcome(pl, d.bars, s.i, 20);
          if (out.r === undefined) {
            open++;
            return;
          }
          rows[MSNR_TYPES.indexOf(d.L.type)].r.push(out.r);
          allR.r.push(out.r);
          if (pl.score >= 4) a4.r.push(out.r);
          if (pl.score >= 5) a5.r.push(out.r);
        };
        for (const d of all) {
          if (!showSigs(d.L)) continue;
          for (const s of d.L.signals) {
            if (s.kind === 'break') continue;
            if (S.boxPrecision) {
              const b = d.bars[s.i];
              const range = b.h - b.l;
              if (!s.fresh || !(range > 0) || Math.abs(b.c - b.o) < 0.5 * range) continue;
            }
            take(d, s);
          }
          if (S.boxMss && d.L.type === 'QML') {
            const s = mssSignalOf(d.L, d.bars);
            if (s) take(d, s);
          }
        }
        cs.perf = { rows: [...rows, a4, a5, allR], open, preset: S.boxPrecision ? 'Precision' : 'All setups' };
      }
      const perf = { ...cs.perf, rows: cs.perf.rows.filter((r) => r.r.length || r.name.startsWith('A+') || r.name === 'All signals') };
      const stat = (r: number[]) => {
        const n = r.length;
        const win = n ? r.filter((x) => x > 0).length / n : 0;
        const gp = r.filter((x) => x > 0).reduce((s, x) => s + x, 0);
        const gl = -r.filter((x) => x < 0).reduce((s, x) => s + x, 0);
        const exp = n ? r.reduce((s, x) => s + x, 0) / n : 0;
        const pf = gl > 0 ? gp / gl : gp > 0 ? Infinity : 0;
        // Graded only with enough trades: A = clearly positive, B = positive, C = losing.
        const tier = n < 10 ? '—' : exp > 0.2 && pf > 1.5 ? 'A' : exp > 0 ? 'B' : 'C';
        return { n, win, pf, exp, tier };
      };
      const cols = [130, 46, 42, 44, 56, 34, 16];
      const W = cols.reduce((s, x) => s + x, 0) + 12;
      const lineH = 15;
      const H = (perf.rows.length + 3) * lineH + 8;
      // Top left, under the chart's legend (the right edge holds the price labels, the bottom left the dashboard).
      // Dragged by the body only: the header holds the ✕ button.
      const at = panelPos('msnrMount:performance', 8, top + 24 + 20, W, H - 20);
      const x0 = at.x, y0 = at.y - 20;
      perfRect = { x: 8, y: top + 24, w: W, h: H }; // its default spot: the dashboard keeps clear of this
      tr.labels?.reserve({ x: x0, y: y0, w: W, h: H });
      g.save();
      g.fillStyle = rgba('#0d1117', 0.9);
      g.fillRect(x0, y0, W, H);
      g.strokeStyle = rgba('#8a8f9c', 0.35);
      g.strokeRect(x0 + 0.5, y0 + 0.5, W - 1, H - 1);
      g.textBaseline = 'middle';
      const cell = (txt: string, k: number, y: number, col: string, bold = false) => {
        const x = x0 + 6 + cols.slice(0, k).reduce((s, v) => s + v, 0);
        g.font = `${bold ? 700 : 500} 11px system-ui, sans-serif`;
        g.fillStyle = col;
        g.textAlign = k === 0 ? 'left' : 'right';
        g.fillText(txt, k === 0 ? x : x + cols[k] - 4, y);
      };
      let y = y0 + 12;
      ['MSNR performance', 'Trades', 'Win', 'PF', 'Exp', 'Tier'].forEach((h, k) => cell(h, k, y, '#e6e6e6', true));
      // ✕ (hide) in the header's top-right corner.
      perfBtn = { x: x0 + W - 18, y: y0 + 2, w: 16, h: 16 };
      g.font = '700 12px system-ui, sans-serif';
      g.fillStyle = '#8a8f9c';
      g.textAlign = 'center';
      g.fillText('✕', perfBtn.x + 8, perfBtn.y + 8.5);
      g.strokeStyle = rgba('#8a8f9c', 0.3);
      g.beginPath();
      g.moveTo(x0 + 4, y + 8.5);
      g.lineTo(x0 + W - 4, y + 8.5);
      g.stroke();
      for (const row of perf.rows) {
        y += lineH;
        const st = stat(row.r);
        const few = st.n < 10;
        const dim = (c: string) => (few ? rgba(c.startsWith('#') ? c : '#e6e6e6', 0.55) : c);
        const expCol = st.n === 0 ? '#8a8f9c' : st.exp > 0 ? '#22c55e' : st.exp < 0 ? '#ef4444' : '#8a8f9c';
        cell(row.name, 0, y, dim(row.color), row.name.startsWith('A+') || row.name === 'All signals');
        cell(String(st.n), 1, y, dim('#e6e6e6'));
        cell(st.n ? `${Math.round(st.win * 100)}%` : '—', 2, y, dim('#e6e6e6'));
        cell(st.n ? (Number.isFinite(st.pf) ? st.pf.toFixed(2) : '∞') : '—', 3, y, dim('#e6e6e6'));
        cell(st.n ? `${st.exp >= 0 ? '+' : ''}${st.exp.toFixed(2)}R` : '—', 4, y, dim(expCol));
        cell(st.tier, 5, y, st.tier === 'A' ? '#22c55e' : st.tier === 'B' ? '#f2b705' : st.tier === 'C' ? '#ef4444' : '#8a8f9c', true);
      }
      y += lineH;
      g.font = '500 10px system-ui, sans-serif';
      g.fillStyle = '#8a8f9c';
      g.textAlign = 'left';
      g.fillText(`${app.feed?.symbol ?? ''} ${tfName(tf)} · ${cs.bars.length} candles · open trades: ${perf.open} · preset: ${perf.preset}`, x0 + 6, y);
      g.fillText('Before costs · graded from 10 trades · past results, not a promise', x0 + 6, y + lineH);
      g.restore();
    }

    // Dashboard (top left of the plot): nearest level above / below, fresh counts.
    if (S.showDashboard) {
      const near = msnrNearest(active.map((d) => d.L), lastI, lastClose);
      const fresh = MSNR_TYPES.filter((t) => S.show[t]).map((t) => `${t} ${active.filter((d) => d.L.type === t && d.L.state === 'fresh').length}`);
      const row = (lab: string, n?: { L: MsnrLevel; p: number }) =>
        n ? `${lab} ${MSNR_NAMES[n.L.type]} ${fmt(n.p)} · ${fmt(Math.abs(n.p - lastClose))} pts · ${atr > 0 ? (Math.abs(n.p - lastClose) / atr).toFixed(1) : '—'} ATR${n.L.state === 'fresh' ? ' · fresh' : ''}` : `${lab} —`;
      const dNow = msnrDirectionAt(cs.dir.res, cs.dir.bars, cs.dir.tf, lastT + tf);
      const dirRow = `A+ direction ${tfName(cs.dir.tf)}: ${dNow === 1 ? 'up (buys)' : dNow === -1 ? 'down (sells)' : '—'}${S.minScore ? ` · score ≥ ${S.minScore}` : ''}`;
      const lines = ['MSNR', row('▲ above', near.above), row('▼ below', near.below), `fresh: ${fresh.join(' · ')}`, dirRow, ...(planRow ? [planRow] : [])];
      g.save();
      g.font = '11px ui-monospace, Consolas, monospace';
      const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 16;
      // Bottom left of the price pane (the top left holds the chart's legend); its box is reserved on the label board.
      const h = lines.length * 16 + 6;
      let defX = 8;
      const defY = Math.max(top + 8, tr.priceBottom - h - 8);
      // A short price pane: beside the performance panel instead of on top of it.
      if (perfRect && defY < perfRect.y + perfRect.h + 4) defX = perfRect.x + perfRect.w + 8;
      const { x: x0, y: y0 } = panelPos('msnrMount:dashboard', defX, defY, w, h);
      tr.labels?.reserve({ x: x0, y: y0, w, h });
      g.fillStyle = rgba('#0d1117', 0.88);
      g.fillRect(x0, y0, w, h);
      g.strokeStyle = rgba('#8a8f9c', 0.35);
      g.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, h - 1);
      lines.forEach((l, k) => {
        g.fillStyle = k === 0 ? '#f2b705' : k === 1 ? '#ef9a9a' : k === 2 ? '#90caf9' : k >= 4 ? '#e6e6e6' : '#8a8f9c';
        g.textAlign = 'left';
        g.textBaseline = 'middle';
        g.fillText(l, x0 + 8, y0 + 11 + k * 16);
      });
      g.restore();
    }
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const get = (k: string): unknown => k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown>)?.[p], S);
  const set = (k: string, v: unknown) => {
    const parts = k.split('.');
    const last = parts.pop()!;
    const o = parts.reduce<Record<string, unknown>>((acc, p) => acc[p] as Record<string, unknown>, S as unknown as Record<string, unknown>);
    o[last] = v;
  };
  // Numbers stay inside each field's range (an out-of-range swing length used to throw on every frame and was saved).
  const clampNum = (f: Extract<Field, { t: 'num' }>, n: number): number => {
    let v = n;
    if (f.min !== undefined) v = Math.max(f.min, v);
    if (f.max !== undefined) v = Math.min(f.max, v);
    if (f.step !== undefined && Number.isInteger(f.step)) v = Math.round(v);
    return v;
  };
  for (const f of FORM.flatMap(([, fs]) => fs)) {
    if (f.t !== 'num') continue;
    const v = get(f.k);
    if (typeof v === 'number') set(f.k, Number.isFinite(v) ? clampNum(f, v) : (f.min ?? 0));
  }
  const fieldHtml = (f: Field): string => {
    const v = get(f.k);
    const id = `data-msnr="${f.k}"`;
    if (f.t === 'bool') return `<label class="ms-row ms-chk"><input type="checkbox" ${id}${v ? ' checked' : ''}> ${esc(f.label)}</label>`;
    if (f.t === 'num') return `<label class="ms-row"><span>${esc(f.label)}</span><input type="number" ${id} value="${v}"${f.min !== undefined ? ` min="${f.min}"` : ''}${f.max !== undefined ? ` max="${f.max}"` : ''} step="${f.step ?? 1}"></label>`;
    if (f.t === 'color') return `<label class="ms-row"><span>${esc(f.label)}</span><input type="color" ${id} value="${esc(String(v))}"></label>`;
    return `<label class="ms-row"><span>${esc(f.label)}</span><select ${id}>${f.opts.map(([val, lab]) => `<option value="${esc(String(val))}"${String(val) === String(v) ? ' selected' : ''}>${esc(lab)}</option>`).join('')}</select></label>`;
  };
  const render = () => {
    const html =
      `<div class="ms-win"><div class="ms-top"><button data-ms-act="toggle" class="${S.enabled ? 'ms-on' : ''}">${S.enabled ? '● MSNR on chart' : '○ MSNR off'}</button><label class="ms-chk" title="Trade boxes on triggered setups (SL red · TP green · result)"><input type="checkbox" data-msnr="boxes"${S.boxes ? ' checked' : ''}> Trade boxes</label><button data-ms-act="precision" title="Precision setup: A, V, QML, RBS, SBR and CE with signals">🎯 Precision mode</button><button data-ms-act="reset">Reset to defaults</button></div>` +
      `<div class="ms-note">Malaysian Support &amp; Resistance: exact LINES from candle opens and closes, not wicks. Solid = fresh, dashed = tested, grey dotted = broken (kept ${S.keepBroken} bars). ▲ BUY / ▼ SELL = a touch plus a close back on the level's side (body ≥ ${Math.round(S.rejectBody * 100)} % of the candle), labelled with the guide's A+ score out of 6 (fresh · with the ${tfName(S.dirTf || app.cfg.timeframeMs || 60_000)} direction · confluence · rejection · QML / first RBS-SBR retest · room ≥ 2R; take ≥ 4, A+ = 5–6). The newest signal shows its SL / TP1 / TP2 while open. ★ = two or more level types at the same price. Closed candles only; nothing is traded.</div>` +
      perfPanelSettingsHtml('msnr') +
      FORM.map(([grp, fs]) => `<details class="ms-grp"${grp === 'Global' || grp === 'Level types' ? ' open' : ''}><summary>${esc(grp)}</summary>${fs.map(fieldHtml).join('')}</details>`).join('') +
      '</div>';
    for (const b of bodies) {
      const open = Array.from(b.querySelectorAll('details')).map((d) => d.open);
      b.innerHTML = html;
      if (open.length) b.querySelectorAll('details').forEach((d, k) => (d.open = open[k] ?? d.open));
    }
  };
  const changed = () => {
    save();
    cache = undefined;
    app.dirty = true;
    render();
  };
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    onBtn?.classList.toggle('ms-on', on);
    if (onBtn) onBtn.title = `MSNR on chart: ${on ? 'ON' : 'off'} — Classic A / V, QML, RBS, SBR, OCL, trendlines and CE W 50 % as exact open / close levels, with rejection signals`;
    changed();
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLElement;
    const act = el.closest<HTMLElement>('[data-ms-act]')?.dataset.msAct;
    if (e.type === 'click' && act) {
      if (act === 'toggle') setEnabled(!S.enabled);
      else if (act === 'reset') {
        const en = S.enabled;
        Object.assign(S, { ...MSNR_UI_DEFAULTS, show: { ...MSNR_UI_DEFAULTS.show }, colors: { ...MSNR_UI_DEFAULTS.colors }, signals: { ...MSNR_UI_DEFAULTS.signals }, boxTypes: { ...MSNR_UI_DEFAULTS.boxTypes }, enabled: en });
        changed();
      } else if (act === 'precision') {
        Object.assign(S, msnrPrecision(S));
        changed();
      }
      return;
    }
    if (e.type !== 'change') return;
    const k = el.dataset.msnr;
    if (!k) return;
    const f = FORM.flatMap(([, fs]) => fs).find((x) => x.k === k);
    if (!f) return;
    const inp = el as HTMLInputElement;
    if (f.t === 'bool') set(k, inp.checked);
    else if (f.t === 'num') {
      const n = Number(inp.value);
      if (Number.isFinite(n)) set(k, clampNum(f, n));
    } else if (f.t === 'sel') set(k, typeof get(k) === 'number' ? Number(inp.value) : inp.value);
    else set(k, inp.value);
    changed();
  };
  if (!document.getElementById('ms-style')) {
    const st = document.createElement('style');
    st.id = 'ms-style';
    st.textContent = `.ms-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:300px}
.ms-top{display:flex;gap:6px}.ms-top button{cursor:pointer;padding:3px 10px}.ms-on{background:#f2b705;color:#000;border:0;border-radius:4px;font-weight:600}
.ms-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}
.ms-grp{border:1px solid var(--border,#2a2e39);border-radius:4px;padding:2px 8px}.ms-grp summary{cursor:pointer;font-weight:600;padding:4px 0;color:#f2b705}
.ms-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:3px 0}.ms-row input[type=number]{width:80px}.ms-chk{justify-content:flex-start}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'msnr',
        title: '📏 MSNR Levels — settings',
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

  // ── Ribbon: Indicators & Strategies → MSNR (becomes a dropdown like the other groups) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="msnrChartBtn"><span>📏</span>MSNR on chart</button>' +
      '<button class="rbig" id="msnrPerfBtn" title="Show / hide the MSNR performance panel"><span>📊</span>Performance</button>' +
      '<button class="rbig" id="msnrSettingsBtn" title="MSNR settings"><span>⚙️</span>MSNR settings</button></div>' +
      '<div class="rcap">MSNR</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#msnrChartBtn');
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    if (onBtn) onBtn.title = 'MSNR on chart (right-click: settings)';
    // Right-click on the ribbon button: the MSNR settings window.
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'msnr' } }));
    });
    perfRibbonBtn =group.querySelector<HTMLButtonElement>('#msnrPerfBtn');
    perfRibbonBtn?.classList.toggle('ms-on', S.showPerf);
    perfRibbonBtn?.addEventListener('click', () => setPerf(!S.showPerf));
    group.querySelector('#msnrSettingsBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'msnr' } })));
  }
  onBtn?.classList.toggle('ms-on', S.enabled);
  // The performance panel is part of this layer (drawn only while MSNR is on).
  registerPerfPanel('msnr', { label: 'MSNR levels', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('msnr', { label: 'MSNR levels', isOn: () => S.enabled, off: () => setEnabled(false) });
}
