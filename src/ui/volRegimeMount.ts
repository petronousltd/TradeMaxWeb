/**
 * Volatility Regime on the chart — Indicators & Strategies → Reversal & momentum → Volatility Regime. Draws
 * src/indicators/volRegime.ts: the trend SMA(50) and support SMA(200), the volatility-regime strip and label, the
 * long entries / stops / targets, and a dashboard showing the current regime and whether it came from the REAL VIX or
 * the price PROXY. The real-VIX fetch (daily, from Stooq — a non-vendor source that needs no key) and its cache live
 * here; the scanner reuses the same cache (the VIX is symbol-independent). If the fetch fails or is blocked on the host
 * network the tool falls back to the price proxy and says so on the chart.
 *
 * Usage (main.ts): mountVolRegime({ app, chart });
 */
import type { OrderflowApp } from '../app';
import {
  VR_DEFAULTS,
  type VolRegimeParams,
  type VolRegimeResult,
  type VrTrade,
  bucketLabel,
  bucketOf,
  runVolRegime,
  type RegimeBucket,
  type VixBar,
} from '../indicators/volRegime';
import { publicFetch } from '../feeds/publicRest';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, closedBars, cross, curve, drawNotice, drawTable, hLine, inPlot, note, pick, toolCache, type ToolGroups, tradePanel, viewOf } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';

const ID = 'vol-regime', NAME = 'Volatility Regime';

export type VrUi = VolRegimeParams & { enabled: boolean; past: number } & Record<'smaLine' | 'supportLine' | 'levels' | 'regimeBand' | 'table' | 'aSignal', boolean> &
  Record<'cBull' | 'cBear' | 'cTrend' | 'cSupport', string>;

export const VR_UI: VrUi = {
  ...VR_DEFAULTS,
  enabled: false,
  past: 8,
  smaLine: true,
  supportLine: true,
  levels: true,
  regimeBand: true,
  table: true,
  aSignal: true,
  cBull: '#26c281',
  cBear: '#ff4d7d',
  cTrend: '#5aa9ff',
  cSupport: '#b07bff',
};

export const VR_GROUPS: ToolGroups<VrUi> = [
  ['Regime source', [
    { k: 'regimeSource', label: 'Regime from', options: [['proxy', 'Price proxy (this symbol)'], ['vix', 'Real VIX (daily)']] },
    { k: 'rvLen', label: 'Proxy realised-vol look-back (bars)', num: [5, 400, 1] },
    { k: 'annDays', label: 'Proxy annualisation (periods / year)', num: [1, 100000, 1] },
  ]],
  ['Regime thresholds (VIX points)', [
    { k: 'tLow', label: 'Low / Normal', num: [1, 100, 'any'] },
    { k: 'tHigh', label: 'Momentum / mean-reversion', num: [1, 100, 'any'] },
    { k: 'tCrisis', label: 'Mean-reversion / crisis (no new longs above)', num: [1, 200, 'any'] },
  ]],
  ['Momentum entry (VIX < 20)', [
    { k: 'smaTrend', label: 'Trend SMA length', num: [2, 400, 1] },
    { k: 'rsiLen', label: 'RSI length', num: [2, 100, 1] },
    { k: 'rsiMomMin', label: 'RSI above', num: [1, 99, 'any'] },
    { k: 'breakoutLen', label: 'Breakout high look-back (bars)', num: [2, 1000, 1] },
    { k: 'volLen', label: 'Volume SMA length', num: [2, 400, 1] },
    { k: 'volMult', label: 'Volume breakout (× SMA, green bar)', num: [1, 10, 'any'] },
  ]],
  ['Momentum exit', [
    { k: 'atrLen', label: 'ATR length', num: [2, 100, 1] },
    { k: 'stopPct', label: 'Hard stop below entry (%)', num: [0.1, 20, 'any'] },
    { k: 'trailLowAtr', label: 'Trailing stop × ATR (Low, VIX < 15)', num: [0.2, 10, 'any'] },
    { k: 'trailNormAtr', label: 'Trailing stop × ATR (Normal, 15–20)', num: [0.2, 10, 'any'] },
  ]],
  ['Mean-reversion entry (VIX 20–30)', [
    { k: 'rsiLow', label: 'RSI crosses back above', num: [1, 99, 'any'] },
    { k: 'smaSupport', label: 'Support SMA length', num: [2, 600, 1] },
    { k: 'mrVolMult', label: 'Volume (× SMA, green bar)', num: [1, 10, 'any'] },
    { k: 'mrSwingLook', label: 'Prior swing-low look-back (bars)', num: [2, 400, 1] },
  ]],
  ['Mean-reversion exit', [
    { k: 'mrTargetPct', label: 'Target above entry (%)', num: [0.2, 20, 'any'] },
    { k: 'mrStopR', label: 'Stop size (× ATR = 1R)', num: [0.2, 10, 'any'] },
    { k: 'mrTimeStop', label: 'Time stop (bars)', num: [1, 200, 1] },
    { k: 'mrTimeAtr', label: 'Time stop fires below (× ATR in favour)', num: [0, 5, 'any'] },
  ]],
  ['Alerts', [{ k: 'aSignal', label: 'New long entry', type: 'check' }]],
  ['Show', [
    { k: 'smaLine', label: 'Trend SMA', type: 'check' },
    { k: 'supportLine', label: 'Support SMA', type: 'check' },
    { k: 'levels', label: 'Entry, stop and target', type: 'check' },
    { k: 'regimeBand', label: 'Regime strip', type: 'check' },
    { k: 'table', label: 'Dashboard', type: 'check' },
    { k: 'past', label: 'Trades shown', num: [1, 40, 1] },
    { k: 'cBull', label: 'Long', type: 'color' },
    { k: 'cBear', label: 'Stop', type: 'color' },
    { k: 'cTrend', label: 'Trend SMA', type: 'color' },
    { k: 'cSupport', label: 'Support SMA', type: 'color' },
  ]],
];

const BUCKET_COLOR: Record<RegimeBucket, string> = { low: '#26c281', normal: '#9aa3b5', elevated: '#f0a93b', crisis: '#ff4d4d', na: '#5a6072' };
const modeOf = (b: RegimeBucket): string => (b === 'crisis' ? 'crisis — no new longs' : b === 'elevated' ? 'mean-reversion' : b === 'na' ? '—' : 'momentum');

export const vrEntryText = (t: VrTrade, sym: string, f: (v: number) => string): string =>
  `${NAME} · LONG ${sym} @ ${f(t.entry)} · SL ${f(t.stop)}${Number.isFinite(t.target) ? ` · TP ${f(t.target)}` : ' · trailing'} · ${t.kind === 'momentum' ? 'momentum' : 'mean-reversion'} (${bucketLabel(t.bucket)} vol)`;

// ── Real VIX fetch + cache (daily, Stooq; non-vendor, no key). Shared with the scanner. ──
interface VixCache {
  bars: VixBar[];
  inflight: boolean;
  lastTry: number;
  error?: string;
  loaded: boolean;
}
let vixCache: VixCache = { bars: [], inflight: false, lastTry: 0, loaded: false };

/** Parse Stooq's daily CSV (Date,Open,High,Low,Close,Volume; YYYY-MM-DD, UTC day). */
function parseStooqCsv(csv: string): VixBar[] {
  const out: VixBar[] = [];
  const lines = csv.trim().split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(',');
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(cells[0] ?? '');
    if (!m) continue;
    const o = Number(cells[1]), h = Number(cells[2]), l = Number(cells[3]), c = Number(cells[4]);
    if (![o, h, l, c].every(Number.isFinite) || !(c > 0)) continue;
    out.push({ t: Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])), o, h, l, c });
  }
  return out;
}

/** Kick a one-off daily VIX fetch from Stooq; safe to call repeatedly (no-op while in flight or already loaded). */
export function fetchVix(onDone?: () => void): void {
  const c = vixCache;
  if (c.inflight || (c.loaded && c.bars.length)) return;
  const now = Date.now();
  if (now - c.lastTry < (c.error ? 300_000 : 20_000)) return;
  if (typeof fetch === 'undefined') return; // no network available (e.g. a plain script context)
  vixCache = { ...c, inflight: true, lastTry: now };
  void (async () => {
    try {
      const r = await publicFetch('https://stooq.com/q/d/l/?s=%5Evix&i=d');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const bars = parseStooqCsv(await r.text());
      if (bars.length < 30) throw new Error('no VIX history returned');
      vixCache = { bars, inflight: false, lastTry: now, loaded: true };
    } catch (e) {
      vixCache = { ...vixCache, inflight: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      onDone?.();
    }
  })();
}

/** The cached daily VIX candles (empty until a fetch succeeds). The scanner reads this without triggering a fetch. */
export const vixCached = (): VixBar[] => vixCache.bars;
export const vixStatus = (): { loaded: boolean; inflight: boolean; error?: string; count: number } => ({ loaded: vixCache.loaded, inflight: vixCache.inflight, error: vixCache.error, count: vixCache.bars.length });

export function mountVolRegime(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<VrUi>({
    app, id: ID, name: NAME, icon: '🌡️', defaults: VR_UI, groups: VR_GROUPS, perf: true,
    tip: 'A VIX-regime strategy for the S&P 500 that runs on any symbol: trend-following longs in calm regimes, mean-reversion longs when volatility is elevated, nothing new in a crisis.',
    note: 'A long-only plan that switches with the volatility regime. The regime is read from the real VIX (daily) or, by default, from a PRICE PROXY — this symbol\'s own annualised realised volatility, which is in the VIX ballpark on a daily chart but is NOT the VIX and will call regimes differently, especially around shocks. Momentum regime (VIX < 20): a long when the close is above a rising SMA(50), RSI(14) > 50, and price breaks a 52-week high or a green volume breakout; stop below the SMA(50) or −2 %, then a 1.5 / 2 × ATR trailing stop, and out if the regime rises above 20. Mean-reversion regime (VIX 20–30): a long when RSI(14) crosses back above 40 in a rising-SMA(50) pullback that holds above SMA(200) on a green volume bar; target +3 %, out if the regime falls below 20 or rises above 30, a prior-swing-low / ATR stop and a 14-bar time stop. No new longs above 30. Entries are modelled at the next bar\'s open. A clean-room build of the written method; no vendor code or name. The per-symbol entry / exit mechanics only — not the plan\'s position sizing, hedging or portfolio parts. Closed bars only; the record carries no spread or commission. Small samples are noisy. Not advice.',
  });
  const run = toolCache<VolRegimeResult>(app);
  let fmtP = String as (v: number) => string;

  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app), tf = app.cfg.timeframeMs || 60_000;
    if (!cb) return undefined;
    const p = pick<VolRegimeParams>(S, VR_DEFAULTS), sym = app.feed?.symbol ?? '', c = cb.bars();
    if (!c.length) return undefined;
    let vix: VixBar[] = [];
    let vixNote = '';
    if (p.regimeSource === 'vix') {
      fetchVix(() => { app.dirty = true; });
      const st = vixStatus();
      vix = vixCached();
      if (!vix.length) vixNote = st.inflight ? 'fetching the real VIX (daily, Stooq)…' : st.error ? `real VIX unavailable (${st.error}) — using the price proxy` : 'real VIX not loaded yet — using the price proxy';
    }
    const vixKey = `${vix.length}@${vix[vix.length - 1]?.t ?? 0}`;
    const got = run(`${JSON.stringify(p)}|${vixKey}|${cb.key}`, () => c, (b) => runVolRegime(b, p, tf, vix), (r, _b, li) => {
      if (!S.aSignal) return;
      const s = r.trades[r.trades.length - 1];
      if (s && s.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: vrEntryText(s, sym, fmtP) + dirSuffix(dirOf(ID), { dir: s.dir, entry: s.entry, stop: s.stop, target: Number.isFinite(s.target) ? s.target : s.entry }) });
    });
    return { note: vixNote, p, tf, ...got };
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    if (d.note) drawNotice(g, tr, ID, `${NAME}: ${d.note}`);
    if (!('res' in d)) return;
    const { res } = d, bars = d.bars, flipped = dirFlipped(ID);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      // Regime strip along the top of the price area.
      if (S.regimeBand) {
        const y = (tr.priceTop ?? 0) + 2;
        for (let i = w.i0; i <= w.i1; i++) {
          const b = bucketOf(res.regime[i], d.p);
          if (b === 'na') continue;
          g.fillStyle = BUCKET_COLOR[b];
          g.globalAlpha = 0.7;
          g.fillRect(w.X(i) - w.bw / 2, y, Math.max(1, w.bw), 3);
        }
        g.globalAlpha = 1;
      }
      if (S.smaLine) curve(g, tr, w, res.smaTrend, S.cTrend, 1.2);
      if (S.supportLine) curve(g, tr, w, res.smaSupport, S.cSupport, 1.2);
      const trades = res.trades.slice(-S.past);
      for (const t of trades) {
        if ((t.exitI ?? bars.length - 1) < w.i0 || t.i > w.i1) continue;
        const c = t.dir === 1 ? S.cBull : S.cBear;
        if (S.levels && !flipped) {
          const end = w.X(t.exitI ?? bars.length - 1) + w.bw / 2;
          hLine(g, tr, w.X(t.i), end, t.entry, '#9aa3b5', 1.2, [2, 3]);
          hLine(g, tr, w.X(t.i), end, t.stop, S.cBear, 1.2, [6, 4]);
          if (Number.isFinite(t.target)) hLine(g, tr, w.X(t.i), end, t.target, c, 1, [5, 4]);
          if (w.inView(t.i)) note(g, t.kind === 'momentum' ? 'LONG mom' : 'LONG mr', w.X(t.i), tr.pToY(bars[t.i].l), c, 'center', -1);
          if (t.exitI !== undefined && w.inView(t.exitI)) {
            const ey = tr.pToY(Number.isFinite(t.target) && t.how === 'target' ? t.target : t.how === 'stop' ? t.stop : bars[t.exitI].c);
            cross(g, w.X(t.exitI), ey, t.win ? S.cBull : S.cBear);
            note(g, `${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(1)}R`, w.X(t.exitI) + 7, ey, t.win ? S.cBull : S.cBear, 'left');
          }
        }
      }
    });
    if (S.table) {
      const closed = res.wins + res.losses, last = res.last;
      drawTable(g, tr, ID, 'VOLATILITY REGIME', [
        ['Regime', `${bucketLabel(res.bucketNow)}${Number.isFinite(res.regimeNow) ? ` · ${res.regimeNow.toFixed(1)}` : ''}`, BUCKET_COLOR[res.bucketNow]],
        ['Mode', modeOf(res.bucketNow), BUCKET_COLOR[res.bucketNow]],
        ['Source', res.source === 'vix' ? 'Real VIX (daily)' : d.p.regimeSource === 'vix' ? 'Price proxy (VIX not loaded)' : 'Price proxy', res.source === 'vix' ? '#ffffff' : '#f0a93b'],
        ['Last entry', !last ? '–' : `LONG ${last.kind === 'momentum' ? 'momentum' : 'mean-rev'}`, !last ? '#808692' : last.win === false && last.exitI !== undefined ? S.cBear : S.cBull],
        ['Trades', `${res.trades.length}`, '#ffffff'],
        ['Target before stop', closed === 0 ? '–' : `${((100 * res.wins) / closed).toFixed(0)}% of ${closed}`, '#ffffff'],
      ]);
    }
    tradePanel(g, tr, app, ID, 'VOLATILITY REGIME', res, bars, res.trades.map((t) => ({ i: t.i, dir: t.dir, entry: t.entry, stop: t.stop, target: t.target, exitI: t.exitI, win: t.win, r: t.r })), () => S.enabled);
  };
}
