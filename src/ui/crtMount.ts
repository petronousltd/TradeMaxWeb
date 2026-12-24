/**
 * CRT Pro on the chart — Indicators & Strategies → CRT: "CRT on chart" (toggle) and "CRT settings". Draws
 * src/indicators/crt.ts for up to three higher timeframes (default 30m / 1H / 4H; only timeframes above the chart's):
 *  - each CRT: CRH / CRL dashed (`CRH 1H | TP3`, `CRL 1H ▲`), TP1 / TP2 lines, the SL, the manipulation box over the
 *    sweep (`▲ Manipulation`) and a ✔ / ✖ result marker; the newest CRT per timeframe also shows its entry models
 *    (CRT Fibo `1H Entry a – b` blue box, `iFVG` line, `DM 1H` / `SP 1H` box, `GD 1H` orange box);
 *  - the unconfirmed layer (the forming candle has swept and is back inside) with its entry-zone preview;
 *  - the last N candles of each timeframe drawn to the right of price, with the TF label;
 *  - the live status rows (Waiting / Unconfirmed / Confirmed / Entry hit / TP1 / TP2 / TP3 / SL), the
 *    "% of past CRT setups where price reached each TP" table (confirmed CRTs only, last 100) and the order results
 *    of the entry models on this chart (orders · ±RR · Win % · Avg RR of the wins).
 * Alerts go to the Signals & Trades log when a live bar closes. Nothing is traded.
 *
 * Usage (main.ts): mountCrt({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { CRT_DEFAULTS, CrtBar, CrtEntry, CrtModel, CrtParams, CrtSetup, crtOrders, crtState, CrtTfResult, crtTpRates, resampleCrt, runCrtTf } from '../indicators/crt';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { type DirSource, dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { dirSuffix } from '../notify/dirAlert';
import { panelPos } from './panelDrag';
import { barAfter, tfBucketStart, tfDivides, TIMEFRAMES } from '../core/timeframes';

const KEY = 'trademax.crt.v1';

export interface CrtSettings {
  enabled: boolean;
  tf1: number;
  tf2: number;
  tf3: number;
  show1: boolean;
  show2: boolean;
  show3: boolean;
  showUnconf: boolean;
  showPreview: boolean;
  quality: boolean;
  qMinRangeAtr: number;
  qMaxSweep: number;
  qMinCloseBack: number;
  qCloseHalf: boolean;
  tp2Lvl: number;
  slBufAtr: number;
  partial: number;
  fibo: boolean;
  ifvg: boolean;
  demand: boolean;
  golden: boolean;
  fibExt: boolean;
  fibExtA: number;
  fibExtB: number;
  fibA: number;
  fibB: number;
  ifvgMinAtr: number;
  dzMinAtr: number;
  gzA: number;
  gzB: number;
  history: boolean;
  lookback: number;
  htfCandles: boolean;
  htfCount: number;
  showStatus: boolean;
  showRates: boolean;
  alerts: boolean;
}

export const CRT_UI_DEFAULTS: CrtSettings = {
  enabled: false,
  tf1: 1_800_000,
  tf2: 3_600_000,
  tf3: 14_400_000,
  show1: true,
  show2: true,
  show3: true,
  showUnconf: true,
  showPreview: true,
  quality: CRT_DEFAULTS.quality,
  qMinRangeAtr: CRT_DEFAULTS.qMinRangeAtr,
  qMaxSweep: CRT_DEFAULTS.qMaxSweep,
  qMinCloseBack: CRT_DEFAULTS.qMinCloseBack,
  qCloseHalf: CRT_DEFAULTS.qCloseHalf,
  tp2Lvl: CRT_DEFAULTS.tp2Lvl,
  slBufAtr: CRT_DEFAULTS.slBufAtr,
  partial: CRT_DEFAULTS.partial,
  fibo: true,
  ifvg: true,
  demand: true,
  golden: true,
  // Off = the original retrace zone only (default); on = also the zone below the swept low (both zones traded).
  fibExt: CRT_DEFAULTS.fibMode !== 'retrace',
  fibExtA: CRT_DEFAULTS.fibExtA,
  fibExtB: CRT_DEFAULTS.fibExtB,
  fibA: CRT_DEFAULTS.fibA,
  fibB: CRT_DEFAULTS.fibB,
  ifvgMinAtr: CRT_DEFAULTS.ifvgMinAtr,
  dzMinAtr: CRT_DEFAULTS.dzMinAtr,
  gzA: CRT_DEFAULTS.gzA,
  gzB: CRT_DEFAULTS.gzB,
  history: true,
  lookback: 100,
  htfCandles: true,
  htfCount: 3,
  showStatus: true,
  showRates: true,
  alerts: true,
};

export function crtParamsOf(s: CrtSettings): CrtParams {
  return {
    ...CRT_DEFAULTS,
    tp2Lvl: s.tp2Lvl,
    slBufAtr: s.slBufAtr,
    partial: s.partial,
    quality: s.quality,
    qMinRangeAtr: s.qMinRangeAtr,
    qMaxSweep: s.qMaxSweep,
    qMinCloseBack: s.qMinCloseBack,
    qCloseHalf: s.qCloseHalf,
    fibMode: s.fibExt ? 'both' : 'retrace',
    fibExtA: s.fibExtA,
    fibExtB: s.fibExtB,
    fibA: s.fibA,
    fibB: s.fibB,
    ifvgMinAtr: s.ifvgMinAtr,
    dzMinAtr: s.dzMinAtr,
    gzA: s.gzA,
    gzB: s.gzB,
    models: { fibo: s.fibo, ifvg: s.ifvg, demand: s.demand, golden: s.golden },
  };
}

type Field =
  | { k: keyof CrtSettings; label: string; t: 'bool' }
  | { k: keyof CrtSettings; label: string; t: 'num'; min?: number; max?: number; step?: number }
  | { k: keyof CrtSettings; label: string; t: 'sel'; opts: Array<[number, string]> };
const TF_OPTS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
const FORM: Array<[string, Field[]]> = [
  ['Timeframes', [
    { k: 'tf1', label: 'TF 1', t: 'sel', opts: TF_OPTS },
    { k: 'show1', label: 'Show TF 1', t: 'bool' },
    { k: 'tf2', label: 'TF 2', t: 'sel', opts: TF_OPTS },
    { k: 'show2', label: 'Show TF 2', t: 'bool' },
    { k: 'tf3', label: 'TF 3', t: 'sel', opts: TF_OPTS },
    { k: 'show3', label: 'Show TF 3', t: 'bool' },
  ]],
  ['Unconfirmed CRT', [
    { k: 'showUnconf', label: 'Show Unconfirmed CRT + HTF Candles', t: 'bool' },
    { k: 'showPreview', label: 'Show Entry Zone Preview', t: 'bool' },
  ]],
  ['Quality filter', [
    { k: 'quality', label: 'Quality CRT only (high conviction)', t: 'bool' },
    { k: 'qMinRangeAtr', label: 'Mother candle range ≥ × ATR 14', t: 'num', min: 0, step: 0.1 },
    { k: 'qMaxSweep', label: 'Sweep depth ≤ × range', t: 'num', min: 0.05, max: 2, step: 0.05 },
    { k: 'qMinCloseBack', label: 'Close back inside ≥ × range', t: 'num', min: 0, max: 1, step: 0.05 },
    { k: 'qCloseHalf', label: 'Sweep candle closes in its own right half', t: 'bool' },
  ]],
  ['Levels', [
    { k: 'tp2Lvl', label: 'TP2 level (× range from the swept end)', t: 'num', min: 0.5, max: 1, step: 0.005 },
    { k: 'slBufAtr', label: 'SL buffer beyond the sweep (× ATR)', t: 'num', min: 0, step: 0.05 },
    { k: 'partial', label: 'Share closed at TP1 (stop to break-even)', t: 'num', min: 0, max: 1, step: 0.1 },
  ]],
  ['Entry models', [
    { k: 'fibo', label: 'Entry 1: CRT Fibo zone', t: 'bool' },
    { k: 'fibExt', label: 'Also the Fibo zone below the swept low / above the swept high (new zone; the retrace zone stays)', t: 'bool' },
    { k: 'fibExtA', label: 'Fibo zone beyond CRL / CRH from (× range)', t: 'num', min: 0, max: 2, step: 0.01 },
    { k: 'fibExtB', label: 'Fibo zone beyond CRL / CRH to (× range)', t: 'num', min: 0, max: 2, step: 0.01 },
    { k: 'fibA', label: 'Fibo retrace zone from', t: 'num', min: 0, max: 1, step: 0.005 },
    { k: 'fibB', label: 'Fibo retrace zone to', t: 'num', min: 0, max: 1, step: 0.005 },
    { k: 'ifvg', label: 'Entry 2: iFVG', t: 'bool' },
    { k: 'ifvgMinAtr', label: 'iFVG min size (× ATR)', t: 'num', min: 0, step: 0.05 },
    { k: 'demand', label: 'Entry 3: Demand / Supply zone', t: 'bool' },
    { k: 'dzMinAtr', label: 'Demand / Supply min size (× ATR)', t: 'num', min: 0, step: 0.05 },
    { k: 'golden', label: 'Entry 4: Golden Zone', t: 'bool' },
    { k: 'gzA', label: 'Golden Zone from', t: 'num', min: 0, max: 1, step: 0.005 },
    { k: 'gzB', label: 'Golden Zone to', t: 'num', min: 0, max: 1, step: 0.005 },
  ]],
  ['History and tables', [
    { k: 'history', label: 'Show past CRTs with their result', t: 'bool' },
    { k: 'lookback', label: 'TP-rate lookback (setups)', t: 'num', min: 10, max: 500, step: 10 },
    { k: 'htfCandles', label: 'HTF candles next to price', t: 'bool' },
    { k: 'htfCount', label: 'HTF candles per timeframe', t: 'num', min: 1, max: 8, step: 1 },
    { k: 'showStatus', label: 'Live status dashboard', t: 'bool' },
    { k: 'showRates', label: 'TP-rate table + order results', t: 'bool' },
  ]],
  ['Alerts', [{ k: 'alerts', label: 'CRT confirmed, entry zones, fills, TP / SL in the Signals & Trades log', t: 'bool' }]],
];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const tfName = (ms: number) => TF_OPTS.find(([v]) => v === ms)?.[1] ?? (ms >= 3_600_000 ? `${ms / 3_600_000}H` : `${ms / 60_000}m`);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
};
const C = { bull: '#139a7a', bear: '#f2364a', line: '#8a8f9c', tp: '#26a69a', sl: '#f2364a', fibo: '#4a7dff', ifvg: '#26c6da', dz: '#26a69a', gd: '#ff9800', manip: '#9e9e9e', text: '#d1d4dc' };
const MODEL_COL: Record<CrtModel, string> = { fibo: C.fibo, ifvg: C.ifvg, demand: C.dz, golden: C.gd };
const MODEL_NAME: Record<CrtModel, string> = { fibo: 'Fibo Zone', ifvg: 'iFVG', demand: 'Demand / Supply', golden: 'Golden Zone' };
const fmtR = (r: number) => `${r >= 0 ? '+' : ''}${r.toFixed(1)}`;

export function mountCrt(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: CrtSettings = (() => {
    try {
      return { ...CRT_UI_DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<CrtSettings>) };
    } catch {
      return { ...CRT_UI_DEFAULTS };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Timeframe candles: the venue's own (refreshed every minute), else built from the chart's bars ──
  const toBars = (bs: readonly FootprintBar[]): CrtBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  const htf = new Map<number, { bars: CrtBar[]; at: number; loading?: boolean }>();
  let owner = '';
  const ownerKey = () => `${app.feed?.name ?? ''}|${app.feed?.symbol ?? ''}`;
  const tfBars = (tf: number, chartBars: CrtBar[]): CrtBar[] => {
    if (ownerKey() !== owner) {
      htf.clear();
      owner = ownerKey();
    }
    const e = htf.get(tf);
    if (app.feed && !e?.loading && (!e || Date.now() - e.at > 60_000)) {
      const feed = app.feed;
      const own = owner;
      htf.set(tf, { bars: e?.bars ?? [], at: e?.at ?? 0, loading: true });
      fetchHistoryBars(feed, tf, app.grid, 400)
        .then((bs) => {
          if (ownerKey() === own) htf.set(tf, { bars: toBars(bs), at: Date.now() });
        })
        .catch(() => {
          if (ownerKey() === own) htf.set(tf, { bars: [], at: Date.now() });
        })
        .finally(() => {
          cache = undefined;
          app.dirty = true;
        });
    }
    const got = htf.get(tf)?.bars;
    if (got?.length) return got;
    const ct = app.cfg.timeframeMs;
    return ct > 0 && tfDivides(ct, tf) ? resampleCrt(chartBars, tf) : [];
  };

  // ── Engine run per enabled timeframe (closed chart bars; recomputed when bars or settings change) ──
  interface Run {
    tf: number;
    res: CrtTfResult;
    /** Last N TF candles incl. the forming one (HTF candles next to price). */
    recent: CrtBar[];
  }
  let cache: { key: string; runs: Run[]; bars: CrtBar[] } | undefined;
  const enabledTfs = (): number[] => {
    const ct = app.cfg.timeframeMs || 60_000;
    const out: number[] = [];
    for (const [tf, on] of [[S.tf1, S.show1], [S.tf2, S.show2], [S.tf3, S.show3]] as Array<[number, boolean]>) if (on && tf > ct && !out.includes(tf)) out.push(tf);
    return out.sort((a, b) => a - b);
  };
  const state = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 30) return undefined;
    const live = all[all.length - 1];
    const tfs = enabledTfs();
    const key = `${JSON.stringify(S)}|${all.length}|${all[0].start}|${live.start}|${live.close}|${tfs.map((tf) => `${tf}:${htf.get(tf)?.bars.length ?? 0}:${htf.get(tf)?.at ?? 0}`).join(',')}`;
    if (cache?.key === key) return cache;
    const allBars = toBars(all);
    const closed = allBars.slice(0, -1);
    const p = crtParamsOf(S);
    const runs: Run[] = [];
    for (const tf of tfs) {
      const src = tfBars(tf, allBars);
      const start = tfBucketStart(live.start, tf); // the forming TF candle
      const closedTf = src.filter((b) => barAfter(b.t, tf) <= start);
      const formingSrc = allBars.filter((b) => b.t >= start);
      const forming = formingSrc.length ? resampleCrt(formingSrc, tf)[0] : undefined;
      const res = runCrtTf(tf, closedTf, closed, p, S.showUnconf ? forming : undefined);
      const recent = [...closedTf.slice(-(Math.max(1, S.htfCount) - (forming ? 1 : 0))), ...(forming ? [forming] : [])];
      runs.push({ tf, res, recent });
    }
    const prev = cache;
    cache = { key, runs, bars: closed };
    if (prev && closed.length && prev.bars.length && closed[closed.length - 1].t > prev.bars[prev.bars.length - 1].t) fireAlerts(runs);
    else seedAlerts(runs);
    return cache;
  };

  // ── Alerts: new events once, when a live bar closes (history is seeded silently) ──
  const alerted = new Set<string>();
  let fmtP = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
  const events = (runs: Run[]): Array<{ key: string; text: string }> => {
    const sym = app.feed?.symbol ?? '';
    const out: Array<{ key: string; text: string }> = [];
    for (const { tf, res } of runs) {
      const s = res.setups[res.setups.length - 1];
      if (!s || !s.tracked) continue;
      const tn = tfName(tf);
      const id = `${tf}:${s.tConf}`;
      out.push({ key: `${id}:conf`, text: `📢 TradeMax CRT ${tn} ${s.dir === 1 ? 'BULL 🟢' : 'BEAR 🔴'} | ${sym}\n⚖️ TP1 (50%): ${fmtP(s.tp1)}\n🎯 TP2: ${fmtP(s.tp2)}\n🏆 TP3: ${fmtP(s.tp3)}` });
      for (const e of s.entries) {
        if (e.dropped && e.tFill === undefined) continue;
        const risk = Math.abs(e.limit - s.sl);
        const rr = risk > 0 ? Math.abs(s.tp2 - e.limit) / risk : NaN;
        out.push({ key: `${id}:${e.model}:zone`, text: `📍 CRT ${tn} ${sym} (${MODEL_NAME[e.model]})\n🔹 ${s.dir === 1 ? 'BUY' : 'SELL'} LIMIT: ${fmtP(e.limit)}\n🔴 SL: ${fmtP(s.sl)}\n🎯 Target: ${fmtP(s.tp2)}\n📐 RR: ${Number.isFinite(rr) ? rr.toFixed(1) : '—'}${dirSuffix(dirOf('crt'), { dir: s.dir, entry: e.limit, stop: s.sl, target: s.tp2 })}` });
        if (e.tFill !== undefined) out.push({ key: `${id}:${e.model}:fill`, text: `✅ CRT ${tn} ${sym}: ${MODEL_NAME[e.model]} filled @ ${fmtP(e.limit)}` });
        if (e.how) out.push({ key: `${id}:${e.model}:end`, text: `CRT ${tn} ${sym}: ${MODEL_NAME[e.model]} ${e.how === 'tp2' ? 'closed at TP2' : e.how === 'be' ? 'stopped at break-even after TP1' : 'stopped out'} (${fmtR(e.r ?? 0)}R)` });
      }
      for (const k of ['tp1', 'tp2', 'tp3', 'sl'] as const) if (s.hit[k] !== undefined) out.push({ key: `${id}:${k}`, text: `CRT ${tn} ${sym}: ${k.toUpperCase()} hit @ ${fmtP(k === 'sl' ? s.sl : s[k])}` });
    }
    return out;
  };
  const seedAlerts = (runs: Run[]) => {
    for (const e of events(runs)) alerted.add(e.key);
  };
  const fireAlerts = (runs: Run[]) => {
    const ok = S.alerts && S.enabled && !app.replaying && app.status.state === 'live';
    for (const e of events(runs)) {
      if (alerted.has(e.key)) continue;
      alerted.add(e.key);
      if (ok) app.pushEvent({ ts: Date.now(), level: 'signal', text: e.text });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const cs = state();
    if (!cs) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    draw(g, tr, cs.runs, cs.bars);
    // Every filled entry model is one trade: limit → SL, TP2.
    const own = perfOrders(cs.runs);
    drawPerfPanel(g, tr, 'crt', 'CRT ENTRIES', perfOf(cs.runs, () => own.done), { dir: { bars: app.fp?.bars, t: own.t, trades: () => own.trades }, visible: () => S.enabled });
  };
  const orderCache = new WeakMap<Run[], { t: number[]; trades: ReturnType<DirSource['trades']>; done: Array<{ dir: 1 | -1; r: number }> }>();
  const perfOrders = (runs: Run[]) => {
    let o = orderCache.get(runs);
    if (!o) {
      const t: number[] = [];
      const done: Array<{ t: number; dir: 1 | -1; r: number }> = [];
      const trades = runs.flatMap((run) =>
        run.res.setups.filter((s) => s.tracked).flatMap((s) =>
          s.entries.map((e) => {
            if (e.tFill === undefined) return undefined;
            if (e.r !== undefined) done.push({ t: e.tFill, dir: s.dir, r: e.r });
            const i = t.push(e.tFill) - 1;
            return dirTrade(s.dir, i, e.limit, s.sl, s.tp2, e.how !== undefined && e.tEnd !== undefined ? t.push(e.tEnd) - 1 : undefined);
          }),
        ),
      );
      orderCache.set(runs, (o = { t, trades, done: done.sort((a, b) => a.t - b.t) }));
    }
    return o;
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, runs: Run[], bars: CrtBar[]) => {
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const ct = app.cfg.timeframeMs || 60_000;
    const lastT = bars[bars.length - 1]?.t ?? 0;
    const nowT = lastT + 2 * ct; // the live bar's end
    const visT = bars[Math.max(0, Math.min(bars.length - 1, tr.first))]?.t ?? 0;
    const X = (t: number) => tr.tsToX(t);
    const Y = (p: number) => tr.pToY(p);
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();
    g.textBaseline = 'middle';
    const hline = (t0: number, t1: number, p: number, col: string, dash: number[], w = 1) => {
      const y = Math.round(Y(p)) + 0.5;
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(X(t0), y);
      g.lineTo(X(t1), y);
      g.stroke();
      g.setLineDash([]);
      g.lineWidth = 1;
    };
    const text = (x: number, y: number, s: string, col: string, align: CanvasTextAlign = 'left', px = 9) => {
      g.font = `600 ${px}px system-ui, sans-serif`;
      g.fillStyle = col;
      g.textAlign = align;
      g.fillText(s, x, y);
    };
    const zone = (t0: number, t1: number, a: number, b: number, col: string, label: string, border?: string) => {
      const x0 = X(t0), x1 = X(t1), y0 = Y(Math.max(a, b)), y1 = Y(Math.min(a, b));
      g.fillStyle = rgba(col, 0.16);
      g.fillRect(x0, y0, x1 - x0, Math.max(1, y1 - y0));
      g.strokeStyle = border ?? rgba(col, 0.7);
      g.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0 - 1, Math.max(1, y1 - y0) - 1);
      text(x0 + 3, (y0 + y1) / 2, label, col);
    };

    const drawEntry = (e: CrtEntry, s: CrtSetup, end: number, tn: string) => {
      const col = MODEL_COL[e.model];
      const t1 = e.tEnd !== undefined ? e.tEnd + ct : end;
      const active = e.tFill !== undefined;
      if (e.model === 'fibo') zone(e.tShown, t1, e.top, e.bot, col, `${tn} Entry${e.fiboExt ? ' (ext)' : ''} ${fmtP(e.bot)} – ${fmtP(e.top)}`, active ? C.gd : undefined);
      else if (e.model === 'ifvg') {
        hline(e.tShown, t1, e.limit, col, [], 1.5);
        text(X(e.tShown) + 3, Y(e.limit) + (s.dir === 1 ? -7 : 7), `iFVG ${s.dir === 1 ? '▲' : '▼'}`, col);
      } else if (e.model === 'demand') zone(e.tShown, t1, e.top, e.bot, col, `${s.dir === 1 ? 'DM' : 'SP'} ${tn}`, active ? C.gd : undefined);
      else zone(e.tShown, t1, e.top, e.bot, col, `GD ${tn}`, active ? '#ffd180' : undefined);
      if (active && !dirFlipped('crt')) text(X(e.tFill!), Y(e.limit) + (s.dir === 1 ? 10 : -10), e.how === 'sl' ? '✖' : e.how ? '✔' : '●', e.how === 'sl' ? C.bear : C.bull, 'center', 10);
    };
    const drawSetup = (s: CrtSetup, newest: boolean) => {
      const tn = tfName(s.tf);
      const end = s.tEnd !== undefined ? s.tEnd + ct : nowT;
      if (end < visT) return;
      const bull = s.dir === 1;
      g.globalAlpha = s.confirmed ? 1 : 0.55;
      // Range lines from the mother candle.
      hline(s.t1, end, s.crh, C.line, [5, 4]);
      hline(s.t1, end, s.crl, C.line, [5, 4]);
      text(X(end) + 3, Y(s.crh), bull ? `CRH ${tn} | TP3` : `CRH ${tn} ▼`, C.line);
      text(X(end) + 3, Y(s.crl), bull ? `CRL ${tn} ▲` : `CRL ${tn} | TP3`, C.line);
      // Manipulation (the sweep) box.
      const x0 = X(s.t2), x1 = X(s.t2 + s.tf), from = bull ? s.crl : s.crh;
      g.fillStyle = rgba(C.manip, 0.13);
      g.fillRect(x0, Math.min(Y(from), Y(s.sweep)), x1 - x0, Math.abs(Y(s.sweep) - Y(from)));
      text(x0 + 2, Y(s.sweep) + (bull ? 8 : -8), bull ? '▲ Manipulation' : '▼ Manipulation', C.manip, 'left', 8);
      if ((s.confirmed || S.showPreview) && !dirFlipped('crt')) {
        hline(s.tConf, end, s.tp1, C.tp, [2, 3]);
        hline(s.tConf, end, s.tp2, C.tp, [2, 3]);
        hline(s.tConf, end, s.sl, C.sl, [2, 3]);
        text(X(end) + 3, Y(s.tp1), `TP1 ${tn}`, C.tp);
        text(X(end) + 3, Y(s.tp2), `TP2 ${tn}`, C.tp);
        text(X(end) + 3, Y(s.sl), `SL ${tn}`, C.sl);
      }
      // Entry models: the newest CRT per timeframe (and the unconfirmed preview).
      if (newest && (s.confirmed || S.showPreview)) for (const e of s.entries) drawEntry(e, s, end, tn);
      // Result marker.
      if (s.tEnd !== undefined && s.endHow !== 'replaced' && !dirFlipped('crt')) {
        const won = s.endHow === 'tp3' || s.hit.tp1 !== undefined;
        text(X(s.tEnd), Y(s.endHow === 'sl' ? s.sl : s.tp3) + (bull === (s.endHow === 'sl') ? 10 : -10), won ? '✔' : '✖', won ? C.bull : C.bear, 'center', 11);
      }
      g.globalAlpha = 1;
    };

    for (const run of runs) {
      const list = S.history ? run.res.setups.filter((s) => s.tracked) : run.res.setups.slice(-1);
      list.forEach((s, k) => drawSetup(s, k === list.length - 1));
      if (run.res.unconfirmed && S.showUnconf) drawSetup(run.res.unconfirmed, true);
    }

    // HTF candles next to price.
    if (S.htfCandles && S.showUnconf) {
      const barW = Math.max(5, Math.min(12, (tr.barW ?? 6) * 1.2));
      let x = X(nowT) + 60;
      for (const run of runs) {
        if (!run.recent.length) continue;
        const x0 = x;
        for (const b of run.recent) {
          const col = b.c >= b.o ? C.bull : C.bear;
          g.strokeStyle = col;
          g.beginPath();
          g.moveTo(x + barW / 2, Y(b.h));
          g.lineTo(x + barW / 2, Y(b.l));
          g.stroke();
          g.fillStyle = col;
          const y0 = Y(Math.max(b.o, b.c)), y1 = Y(Math.min(b.o, b.c));
          g.fillRect(x, y0, barW, Math.max(1, y1 - y0));
          x += barW + 3;
        }
        const lo = Math.min(...run.recent.map((b) => b.l));
        text((x0 + x - 3) / 2, Y(lo) + 12, tfName(run.tf), C.text, 'center');
        x += 14;
      }
    }
    g.restore();

    // Live status rows (bottom right).
    if (S.showStatus && runs.length) {
      g.save();
      g.textBaseline = 'middle';
      g.font = '600 10px system-ui, sans-serif';
      const status = [...runs].reverse().map((run) => {
        const st = crtState(run.res, nowT);
        const col = st.state === 'SL' ? C.bear : st.state === 'Waiting' ? '#8a8f9c' : st.state === 'Unconfirmed' ? '#ffb74d' : C.bull;
        const side = st.dir === 1 ? 'BULL' : st.dir === -1 ? 'BEAR' : '';
        const tick = st.state.startsWith('TP') ? ' ✔' : st.state === 'SL' ? ' ✖' : '';
        // Reference rows: `30m Waiting ○`, `1H BULL ●` (confirmed), `1H TP1 ✔ ●`; the unconfirmed row keeps its side.
        const word = st.state === 'Confirmed' ? side : st.state === 'Unconfirmed' ? `${side} Unconfirmed` : st.state;
        const label = `${tfName(run.tf)} ${word}${tick} ${st.state === 'Waiting' ? '○' : '●'}`;
        return { col, label, w: g.measureText(label).width + 16 };
      });
      // Rows are right-aligned and stacked upward from the bottom; they move together.
      const boxW = Math.max(...status.map((s) => s.w));
      const boxH = (status.length - 1) * 22 + 18;
      const bx0 = xR - 8 - boxW, by0 = tr.priceBottom - 14 - 9 - (status.length - 1) * 22;
      const at = panelPos('crtMount:status', bx0, by0, boxW, boxH);
      let y = tr.priceBottom - 14 + at.y - by0;
      const right = xR + at.x - bx0;
      for (const { col, label, w } of status) {
        g.fillStyle = 'rgba(19,23,34,0.92)';
        g.fillRect(right - 8 - w, y - 9, w, 18);
        g.fillStyle = col;
        g.textAlign = 'left';
        g.fillText(label, right - w, y + 0.5);
        y -= 22;
      }
      g.restore();
    }

    // TP-rate table + order results (bottom left).
    if (S.showRates && runs.length) {
      const rows = runs.map((run) => {
        const r = crtTpRates(run.res, S.lookback);
        const cell = (v: number) => (r.n ? `${Math.round(v)}%${r.n < S.lookback ? ` (${r.n})` : ''}` : '—');
        return [tfName(run.tf), cell(r.tp1), cell(r.tp2), cell(r.tp3)];
      });
      const o = crtOrders(runs.map((r) => r.res));
      const title = '% of past CRT setups where price reached each TP';
      const foot = `Order results on this chart (${tfName(ct)}): ${o.orders} orders · ${fmtR(o.totalR)} RR · Win ${Math.round(o.win)}% · Avg ${o.avgWinR.toFixed(1)} RR`;
      const day = new Date(lastT).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
      const cap = `${app.feed?.symbol ?? ''} · ${tfName(ct)} chart · ${day} · confirmed CRTs only, last ${S.lookback}`;
      g.save();
      g.textBaseline = 'middle';
      g.font = '10px system-ui, sans-serif';
      const colW = [44, 76, 76, 76];
      const tableW = colW.reduce((a, b) => a + b, 0);
      const W = Math.max(tableW, ...[title, foot, cap].map((l) => g.measureText(l).width)) + 16;
      const rowH = 16;
      const H = rowH * (rows.length + 2) + 36;
      const { x: x0, y: y0 } = panelPos('crtMount:rates', 8, tr.priceBottom - H - 8, W, H);
      g.fillStyle = 'rgba(250,250,252,0.96)';
      g.fillRect(x0, y0, W, H);
      g.strokeStyle = '#c9ccd4';
      g.strokeRect(x0 + 0.5, y0 + 0.5, W - 1, H - 1);
      g.textAlign = 'center';
      g.fillStyle = '#131722';
      g.font = '600 10px system-ui, sans-serif';
      g.fillText(title, x0 + W / 2, y0 + 10);
      [['TF', 'TP1', 'TP2', 'TP3'], ...rows].forEach((r, ri) => {
        let x = x0 + (W - tableW) / 2;
        const y = y0 + 26 + ri * rowH;
        if (ri === 0) {
          g.fillStyle = '#5d606b';
          g.fillRect(x0 + 6, y - rowH / 2, W - 12, rowH);
        }
        r.forEach((c, k) => {
          g.fillStyle = ri === 0 ? '#ffffff' : '#131722';
          g.font = `${ri === 0 ? '600 ' : ''}10px system-ui, sans-serif`;
          g.fillText(c, x + colW[k] / 2, y);
          x += colW[k];
        });
      });
      g.fillStyle = '#5d606b';
      g.font = '10px system-ui, sans-serif';
      g.fillText(foot, x0 + W / 2, y0 + 26 + (rows.length + 1) * rowH);
      g.font = '9px system-ui, sans-serif';
      g.fillStyle = '#8a8f9c';
      g.fillText(cap, x0 + W / 2, y0 + H - 9);
      g.restore();
    }
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const fieldHtml = (f: Field): string => {
    const v = S[f.k];
    const id = `data-crt="${f.k}"`;
    if (f.t === 'bool') return `<label class="crt-row crt-chk"><input type="checkbox" ${id}${v ? ' checked' : ''}> ${esc(f.label)}</label>`;
    if (f.t === 'num') return `<label class="crt-row"><span>${esc(f.label)}</span><input type="number" ${id} value="${v}"${f.min !== undefined ? ` min="${f.min}"` : ''}${f.max !== undefined ? ` max="${f.max}"` : ''} step="${f.step ?? 1}"></label>`;
    return `<label class="crt-row"><span>${esc(f.label)}</span><select ${id}>${f.opts.map(([val, lab]) => `<option value="${val}"${val === v ? ' selected' : ''}>${esc(lab)}</option>`).join('')}</select></label>`;
  };
  const render = () => {
    const html =
      `<div class="crt-win"><div class="crt-top"><button data-crt-act="toggle" class="${S.enabled ? 'crt-on' : ''}">${S.enabled ? '● CRT on chart' : '○ CRT off'}</button><button data-crt-act="reset">Reset to defaults</button></div>` +
      "<div class=\"crt-note\">Candle Range Theory on up to three higher timeframes (only those above the chart's). A CRT is confirmed when the sweep candle closes back inside the mother candle; the TP table and the order results count confirmed CRTs only. Entry models are limit orders on the chart's candles: half off at TP1 with the stop to break-even, the rest at TP2. Closed bars only; nothing is traded.</div>" +
      perfPanelSettingsHtml('crt') +
      FORM.map(([grp, fs]) => `<details class="crt-grp"${grp === 'Timeframes' || grp === 'Entry models' ? ' open' : ''}><summary>${esc(grp)}</summary>${fs.map(fieldHtml).join('')}</details>`).join('') +
      '</div>';
    for (const b of bodies) {
      const open = Array.from(b.querySelectorAll('details')).map((d) => d.open);
      b.innerHTML = html;
      if (open.length) b.querySelectorAll('details').forEach((d, k) => (d.open = open[k] ?? d.open));
    }
  };
  let onBtn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    app.dirty = true;
    onBtn?.classList.toggle('crt-on', S.enabled);
    if (onBtn) onBtn.title = `CRT on chart: ${S.enabled ? 'ON' : 'off'} — Candle Range Theory on 3 higher timeframes: CRH / CRL, TP1–TP3, 4 entry models, HTF candles, status and TP-rate tables`;
    render();
  };
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    changed();
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLElement;
    const act = el.closest<HTMLElement>('[data-crt-act]')?.dataset.crtAct;
    if (e.type === 'click' && act) {
      if (act === 'toggle') setEnabled(!S.enabled);
      else if (act === 'reset') {
        Object.assign(S, { ...CRT_UI_DEFAULTS, enabled: S.enabled });
        changed();
      }
      return;
    }
    if (e.type !== 'change') return;
    const k = el.dataset.crt as keyof CrtSettings | undefined;
    if (!k) return;
    const input = el as HTMLInputElement;
    const val = typeof S[k] === 'boolean' ? input.checked : Number(input.value);
    if (typeof val === 'number' && !Number.isFinite(val)) return;
    (S as unknown as Record<string, unknown>)[k] = val;
    changed();
  };
  if (!document.getElementById('crt-style')) {
    const st = document.createElement('style');
    st.id = 'crt-style';
    st.textContent = `.crt-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:300px}
.crt-top{display:flex;gap:6px}.crt-top button{cursor:pointer;padding:3px 10px}.crt-on{background:#139a7a;color:#fff;border:0;border-radius:4px}
.crt-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}
.crt-grp{border:1px solid var(--border,#2a2e39);border-radius:4px;padding:2px 8px}.crt-grp summary{cursor:pointer;font-weight:600;padding:4px 0;color:#4a7dff}
.crt-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:3px 0}.crt-row input[type=number]{width:80px}.crt-chk{justify-content:flex-start}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'crt',
        title: '📐 CRT Pro — settings',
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

  // ── Ribbon: Indicators & Strategies → CRT (becomes a dropdown like the other groups) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="crtChartBtn"><span>📐</span>CRT on chart</button>' +
      '<button class="rbig" id="crtSettingsBtn" title="CRT Pro settings"><span>⚙️</span>CRT settings</button></div>' +
      '<div class="rcap">CRT</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#crtChartBtn');
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    if (onBtn) onBtn.title = 'CRT on chart (right-click: settings)';
    // Right-click on the ribbon button: the CRT settings window.
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'crt' } }));
    });
    group.querySelector('#crtSettingsBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'crt' } })));
  }
  changed();
  registerPerfPanel('crt', { label: 'CRT', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('crt', { label: 'CRT', isOn: () => S.enabled, off: () => setEnabled(false) });
}
