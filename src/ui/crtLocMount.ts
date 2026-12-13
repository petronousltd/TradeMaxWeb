/**
 * CRT Model + Location on the chart: Indicators & Strategies → CRT·Loc. Engine: src/indicators/crtLoc.ts (the two
 * @cyforex2 CRT lessons). Draws as the lessons mark it: the range candle's CRH / CRL lines and grey range box ("Range"),
 * the sweep with an arrow ("Sweep"), the entry-TF FVG box, each trade as a position box (red risk, teal reward) with
 * "Close 50% at 1:1" at the 1R line; when on: the supply / demand zone ("Supply" light blue, "Demand" mint), the pullback
 * Fibonacci (50 / 61.8 / 78.6 in yellow), the major structure level (grey band, touches), the Premium / Discount split of
 * the swing leg, the NY-session box, invalid sweeps (✗) and filtered setups (✗ reason). A top-down checklist
 * (CRT · 1H → 5m) says where the latest setup stands. Real CRT-TF / context-TF / daily history is loaded, and high-impact
 * news from the economic calendar blocks new orders (when on). Alerts (live only) use the pack's events. Signals only.
 */
import { publishRules } from '../notify/rules';
import type { OrderflowApp } from '../app';
import { blackoutWindows, CalendarEvent, fetchCalendar, filterEvents } from '../analysis/calendar';
import { HOUR } from '../core/timeframes';
import type { FootprintBar } from '../core/types';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { CRTLOC_DEFAULTS, CrtLocAlert, crtLocAlertJson, CrtLocBar, crtLocChecklist, crtLocLocName, crtLocMajorLevels, CrtLocParams, CrtLocResult, CrtLocSetup, CrtLocTrade, crtLocBarMs, isNyRangeCandle, runCrtLoc, ukHour } from '../indicators/crtLoc';
import { perfStats } from '../indicators/perfStats';
import { sniperPipFor } from '../indicators/sniperDemand';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { checklistTop, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { tfShort } from './poiCisdMount';
import { onSettingsChanged } from './settingsBus';

export const CRTLOC_KEY = 'trademax.crtLoc.v1';
export interface CrtLocUi {
  on: boolean;
  alerts: boolean;
  tf: number;
  ctxTf: number;
  newsMin: number;
  showZone: boolean;
  showFib: boolean;
  showLevel: boolean;
  showPD: boolean;
  showNy: boolean;
  showFvg: boolean;
  showTrades: boolean;
  showInvalid: boolean;
  showRejected: boolean;
  showPanel: boolean;
  showLabels: boolean;
  maxSetups: number;
  p: CrtLocParams;
}
const DEF: CrtLocUi = {
  on: false,
  alerts: true,
  tf: HOUR,
  ctxTf: HOUR,
  newsMin: 30,
  showZone: true,
  showFib: true,
  showLevel: true,
  showPD: true,
  showNy: true,
  showFvg: true,
  showTrades: true,
  showInvalid: true,
  showRejected: false,
  showPanel: true,
  showLabels: true,
  maxSetups: 3,
  p: { ...CRTLOC_DEFAULTS },
};
export const CRTLOC_TFS: Array<[number, string]> = [
  [15 * 60_000, '15m'],
  [30 * 60_000, '30m'],
  [HOUR, '1H'],
  [4 * HOUR, '4H'],
  [24 * HOUR, '1D'],
];
export const CRTLOC_CTX_TFS: Array<[number, string]> = [
  [HOUR, '1H'],
  [4 * HOUR, '4H'],
  [24 * HOUR, '1D'],
];

/** Settings version: 2 = the lesson-2 transcript defaults (stop beyond the FVG, zones on the CRT timeframe). */
const CRTLOC_VER = 2;
export function loadCrtLocUi(): CrtLocUi {
  try {
    const raw = JSON.parse(localStorage.getItem(CRTLOC_KEY) ?? '{}') as Partial<CrtLocUi> & { v?: number };
    if (Object.keys(raw).length && raw.v !== CRTLOC_VER) {
      // Older saves stored every default; let the corrected defaults apply.
      delete raw.ctxTf;
      if (raw.p) delete (raw.p as Partial<CrtLocParams>).slMode;
      raw.v = CRTLOC_VER;
      try {
        localStorage.setItem(CRTLOC_KEY, JSON.stringify(raw));
      } catch {
        /* storage unavailable */
      }
    }
    return { ...DEF, ...raw, p: { ...CRTLOC_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...DEF, p: { ...CRTLOC_DEFAULTS } };
  }
}
export const crtLocUiDefaults = (): CrtLocUi => ({ ...DEF, p: { ...CRTLOC_DEFAULTS } });

const BULL = '#26a69a';
const BEAR = '#ef5350';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');
const when = (ts: number) => {
  const d = new Date(ts);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
};
/** The two currencies of an FX symbol (e.g. frxEURUSD → EUR, USD); USD when none. */
export const crtLocCcys = (sym: string): string[] => {
  const m = /([A-Z]{3})([A-Z]{3})$/.exec(sym.toUpperCase().replace(/[^A-Z]/g, ''));
  return m ? [m[1], m[2]] : ['USD'];
};

export function mountCrtLoc(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: CrtLocUi = loadCrtLocUi();
  const save = () => {
    try {
      localStorage.setItem(CRTLOC_KEY, JSON.stringify({ ...S, v: CRTLOC_VER }));
    } catch {
      /* storage unavailable */
    }
  };
  interface Run {
    key: string;
    t: number[];
    r: CrtLocResult;
    barMs: number;
    dec: number;
  }
  let cache: Run | undefined;
  let alerted = new Set<string>();
  let btn: HTMLButtonElement | null = null;
  const bodies = new Set<HTMLElement>();
  onSettingsChanged(CRTLOC_KEY, () => {
    Object.assign(S, loadCrtLocUi());
    cache = undefined;
    alerted = new Set();
    btn?.classList.toggle('crtl-on', S.on);
    app.dirty = true;
    render();
  });

  // ── News blackouts (high-impact, the symbol's currencies, ±newsMin) from the economic calendar ──
  let news: CalendarEvent[] = [];
  const loadNews = async () => {
    try {
      news = filterEvents(await fetchCalendar(false), 'High');
    } catch {
      news = [];
    }
    cache = undefined;
    app.dirty = true;
  };
  void loadNews();
  setInterval(() => void loadNews(), 3_600_000);
  const blackoutsFor = (sym: string) => {
    const cc = crtLocCcys(sym);
    return blackoutWindows(
      news.filter((e) => cc.includes(e.currency)),
      S.newsMin,
      S.newsMin,
    ).map((w) => ({ from: w.from, to: w.to }));
  };

  // ── Real CRT-TF / context-TF / daily history (closed candles), per feed · symbol, refreshed every 10 min ──
  let htf: { key: string; at: number; tf: CrtLocBar[]; ctx: CrtLocBar[]; day: CrtLocBar[] } | undefined;
  let htfBusy = '';
  const loadHtf = () => {
    const feed = app.feed;
    const grid = app.grid;
    if (!feed || !grid || !hasHistory(feed)) return;
    const key = `${feed.feedKind}|${feed.symbol}|${S.tf}|${S.ctxTf}`;
    if (htfBusy === key || (htf?.key === key && Date.now() - htf.at < 600_000)) return;
    htfBusy = key;
    void (async () => {
      const get = async (tf: number, count: number): Promise<CrtLocBar[]> => {
        try {
          const now = Date.now();
          return (await fetchHistoryBars(feed, tf, grid, count)).filter((b) => b.start + tf <= now).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
        } catch {
          return [];
        }
      };
      const tfB = await get(S.tf, 400);
      const ctxB = S.ctxTf === S.tf ? tfB : await get(S.ctxTf, 300);
      const day = await get(24 * HOUR, 60);
      if (app.feed !== feed) {
        htfBusy = '';
        return;
      }
      htf = { key, at: Date.now(), tf: tfB, ctx: ctxB, day };
      htfBusy = '';
      cache = undefined;
      app.dirty = true;
      render();
    })();
  };

  const result = (): Run | undefined => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-8000);
    if (fp.length < 60) return undefined;
    const last = fp[fp.length - 1];
    // Median step, not the last gap: one weekend gap must not blank the indicator.
    const barMs = crtLocBarMs(fp.slice(-201).map((b) => ({ t: b.start })));
    if (!(barMs > 0 && barMs < S.tf)) return undefined;
    loadHtf();
    const sym = app.feed?.symbol ?? '';
    const ext = htf && htf.key.startsWith(`${app.feed?.feedKind}|${sym}|`) ? htf : undefined;
    const blk = S.p.news ? blackoutsFor(sym) : [];
    const key = `${JSON.stringify(S.p)}|${S.tf}|${S.ctxTf}|${S.newsMin}|${blk.length}|${ext?.key ?? ''}|${ext?.at ?? 0}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const bars = fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
    const pip = S.p.pip > 0 ? S.p.pip : sniperPipFor(sym, last.close);
    const r = runCrtLoc(bars, { ...S.p, pip }, { tf: S.tf, ctxTf: S.ctxTf, ext: ext?.tf, extCtx: ext?.ctx, extDaily: ext?.day, blackouts: blk });
    let dec = 0;
    for (const b of fp.slice(-200)) {
      const s = String(+b.close.toFixed(5));
      dec = Math.max(dec, s.includes('.') ? s.length - s.indexOf('.') - 1 : 0);
    }
    const prev = cache;
    cache = { key, t: bars.map((b) => b.t), r, barMs, dec: Math.min(5, dec) };
    fireAlerts(cache, !prev);
    queueMicrotask(render);
    return cache;
  };

  /** One alert per step of the latest setups, on the newest bars (live only); the first run only records. */
  const fireAlerts = (c: Run, first: boolean) => {
    const { t, r } = c;
    const li = t.length - 1;
    const sym = app.feed?.symbol ?? '';
    const live = !first && S.alerts && !app.replaying && app.status.state === 'live';
    const tf = tfShort(c.barMs);
    const f = (x: number) => x.toFixed(c.dec);
    const idx = (ts: number) => {
      let k = t.length - 1;
      while (k > 0 && t[k] > ts) k--;
      return k;
    };
    for (const X of r.setups.slice(-3)) {
      const id = `${X.tRange}|${X.dir}`;
      const side = X.dir === -1 ? 'SELL' : 'BUY';
      const at0 = Math.max(0, X.iArm - 1);
      const ev: Array<[string, CrtLocAlert, number, string, CrtLocTrade | undefined]> = [
        ['sweep', X.dir === -1 ? 'CRT_SWEEP_HIGH' : 'CRT_SWEEP_LOW', at0, `${tfShort(S.tf)} CRT ${X.dir === -1 ? 'swept the CRH' : 'swept the CRL'} ${f(X.sweepPrice)} · range ${f(X.crl)}–${f(X.crh)}${X.ct ? ' · CT' : ''}`, undefined],
      ];
      if (X.status === 'rejected') ev.push(['rej', 'REJECTED', at0, `filtered: ${X.rejects.join(' · ')}`, undefined]);
      else if (X.locs.length) ev.push(['loc', 'LOCATION_OK', at0, `at ${X.locs.map((l) => crtLocLocName(l, X.dir)).join(' + ')}`, undefined]);
      for (const T of X.trades) {
        if (T.status === 'skipped') continue;
        const k = `${T.iArm}`;
        ev.push([`entry${k}`, 'FVG_ENTRY_SET', T.iArm, `${side} ${T.from === 'market' ? 'at market' : 'limit'} ${f(T.entry)} · SL ${f(T.sl)} · TP1 ${f(T.oneR)} · TP2 ${f(T.tp)} · ${T.rr.toFixed(1)}R`, T]);
        if (T.iFill !== undefined && T.from !== 'market') ev.push([`fill${k}`, 'FILLED', T.iFill, `${side} filled ${f(T.entry)}`, T]);
        if (T.partialI !== undefined) ev.push([`tp1${k}`, 'TP1_BE', T.partialI, `${S.p.partialPct}% closed at 1:${S.p.partialR}${S.p.beAfter ? ' · stop to break-even' : ''}`, T]);
        if (T.status === 'closed' && T.iExit !== undefined) ev.push([`exit${k}`, T.how === 'sl' ? 'SL' : 'TP2', T.iExit, `${T.how === 'tp' ? 'Target' : T.how === 'sl' ? 'Stop' : T.how === 'be' ? 'Break-even' : 'Timed out'} ${fR(T.r)}`, T]);
        if ((T.status === 'cancelled' || T.status === 'expired' || T.status === 'missed') && T.tExit !== undefined) ev.push([`cancel${k}`, 'CANCEL', idx(T.tExit), `${side} limit ${f(T.entry)} ${T.status}${T.skip ? ` (${T.skip})` : ''}`, T]);
      }
      for (const [k, e, at, text, T] of ev) {
        const kk = `${id}|${k}`;
        if (alerted.has(kk)) continue;
        alerted.add(kk);
        if (!live || at < li - 1) continue;
        app.pushEvent({ ts: Date.now(), level: e === 'SL' || e === 'TP2' || e === 'CANCEL' || e === 'REJECTED' ? 'info' : 'signal', text: `CRT·Loc · ${sym} ${tf} · ${text} · ${crtLocAlertJson(e, X, T, sym, tf, t[at] ?? Date.now())}` });
      }
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (c) draw(g, tr, c);
  };
  const hline = (g: CanvasRenderingContext2D, x0: number, x1: number, y: number, col: string, dash: number[] = [], w = 1) => {
    g.strokeStyle = col;
    g.lineWidth = w;
    g.setLineDash(dash);
    g.beginPath();
    g.moveTo(x0, y);
    g.lineTo(x1, y);
    g.stroke();
    g.setLineDash([]);
    g.lineWidth = 1;
  };
  const text = (g: CanvasRenderingContext2D, s: string, x: number, y: number, col: string, font = '10px Inter, system-ui, sans-serif') => {
    if (!S.showLabels) return;
    g.font = font;
    g.fillStyle = col;
    g.fillText(s, x, y);
    g.font = '10px Inter, system-ui, sans-serif';
  };
  const tag = (g: CanvasRenderingContext2D, txt: string, x: number, y: number, bg: string) => {
    if (!S.showLabels) return;
    const w = g.measureText(txt).width + 8;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x, y - 10, w, 14, 3);
    g.fill();
    g.fillStyle = '#fff';
    g.fillText(txt, x + 4, y);
  };
  /** A curved arrow pointing at (x, y) from the right, as the lessons draw "Sweep" (from above for a high). */
  const arrow = (g: CanvasRenderingContext2D, x: number, y: number, fromAbove: boolean, col: string) => {
    const s = fromAbove ? -1 : 1;
    g.strokeStyle = col;
    g.lineWidth = 1.6;
    g.beginPath();
    g.moveTo(x + 26, y + s * 16);
    g.quadraticCurveTo(x + 10, y + s * 16, x + 4, y + s * 4);
    g.stroke();
    g.beginPath();
    g.moveTo(x + 4, y + s * 4);
    g.lineTo(x + 3, y + s * 11);
    g.moveTo(x + 4, y + s * 4);
    g.lineTo(x + 10, y + s * 8);
    g.stroke();
    g.lineWidth = 1;
  };
  const box = (g: CanvasRenderingContext2D, x0: number, x1: number, y0: number, y1: number, fill: string, stroke?: string, dash: number[] = []) => {
    const x = Math.min(x0, x1);
    const y = Math.min(y0, y1);
    const w = Math.max(2, Math.abs(x1 - x0));
    const h = Math.max(1, Math.abs(y1 - y0));
    g.fillStyle = fill;
    g.fillRect(x, y, w, h);
    if (stroke) {
      g.strokeStyle = stroke;
      g.setLineDash(dash);
      g.strokeRect(x, y, w, h);
      g.setLineDash([]);
    }
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: Run) => {
    const { t, r } = c;
    const top = tr.priceTop ?? 0;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const step = Math.max(4, tr.barW ?? 8);
    const li = t.length - 1;
    const right = tr.plotRight;
    const xT = (ts: number) => tr.tsToX(ts);
    const xI = (i: number) => tr.tsToX(t[Math.min(Math.max(0, i), li)]);
    const f = (x: number) => x.toFixed(c.dec);
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';

    // Major structure levels (grey bands): the ones that qualify now.
    if (S.showLevel && S.p.useML)
      for (const L of crtLocMajorLevels(r, S.p)) {
        const y = tr.pToY(L.price);
        const lx = Math.max(0, xT(L.tFirst));
        g.fillStyle = 'rgba(189,189,189,.16)';
        g.fillRect(lx, y - 3, right - lx, 6);
        hline(g, lx, right, y, 'rgba(189,189,189,.6)');
        text(g, `Major level · ${L.touches} touches${L.flip ? ' · S/R flip' : ''}`, right - 190, y - 5, 'rgba(210,210,210,.9)');
      }
    const pool = S.showRejected ? r.setups : r.setups.filter((X) => X.status !== 'rejected');
    const shown = pool.slice(-Math.max(1, S.maxSetups));
    // Invalid sweeps (closed beyond the range: the next candle is the range to watch).
    if (S.showInvalid)
      for (const X of r.invalids.slice(-6)) {
        const x = xT(X.tSweep + S.tf / 2);
        const y = tr.pToY(X.close);
        g.strokeStyle = 'rgba(176,190,197,.8)';
        g.beginPath();
        g.moveTo(x - 4, y - 4);
        g.lineTo(x + 4, y + 4);
        g.moveTo(x + 4, y - 4);
        g.lineTo(x - 4, y + 4);
        g.stroke();
        text(g, 'closed beyond ✗', x + 6, y + 3, 'rgba(176,190,197,.8)');
      }

    for (const X of shown) {
      const isCur = X === r.current;
      const fade = X.status === 'rejected' ? 0.35 : isCur ? 1 : 0.6;
      const col = X.dir === 1 ? BULL : BEAR;
      let lastT: number | undefined;
      for (const T of X.trades) {
        if (T.iExit !== undefined) lastT = Math.max(lastT ?? 0, t[T.iExit]);
        else if (T.status === 'open' || T.status === 'pending') lastT = t[li];
        else if (T.tExit !== undefined) lastT = Math.max(lastT ?? 0, T.tExit);
      }
      const tEnd = lastT ?? X.tEnd ?? (X.status === 'watching' ? t[li] : X.tSweep + 3 * S.tf);
      const x0 = xT(X.tRange);
      const x1 = Math.min(right, Math.max(xT(X.tSweep + S.tf), xT(tEnd) + half));
      const yH = tr.pToY(X.crh);
      const yL = tr.pToY(X.crl);
      // Location context first (behind).
      if (S.showZone && X.sd) {
        const z = X.sd;
        const zx0 = xT(z.t);
        const yT = tr.pToY(z.top);
        const yB = tr.pToY(z.bot);
        box(g, zx0, x1, yT, yB, rgba(X.dir === -1 ? '#bbdefb' : '#b2f2e5', 0.26 * fade), rgba(X.dir === -1 ? '#90caf9' : '#80e0c8', 0.7 * fade));
        text(g, `${X.dir === -1 ? 'Supply' : 'Demand'} · pushed away ${z.reacts.length}×`, zx0 + 4, (yT + yB) / 2 + 4, rgba(X.dir === -1 ? '#64b5f6' : '#4fc3a1', fade), '600 11px Inter, system-ui, sans-serif');
      }
      if (S.showFib && X.fib) {
        const F = X.fib;
        const fx0 = Math.min(xT(F.tHi), xT(F.tLo));
        const lv: Array<[number, string, string]> = [
          [0, '0.00%', '#d1d4dc'],
          [0.5, '50.0%', '#e6c229'],
          [0.618, '61.8%', '#e6c229'],
          [0.786, '78.6%', '#e6c229'],
          [1, '100.0%', '#d1d4dc'],
        ];
        for (const [v, lab, cl] of lv) {
          const price = X.dir === 1 ? F.hi - v * (F.hi - F.lo) : F.lo + v * (F.hi - F.lo);
          const y = tr.pToY(price);
          hline(g, fx0, x1, y, rgba(cl, 0.75 * fade));
          text(g, lab, x1 + 3, y + 3, rgba(cl, fade));
        }
      }
      if (S.showLevel && X.level) {
        const y = tr.pToY(X.level.price);
        g.fillStyle = rgba('#bdbdbd', 0.25 * fade);
        g.fillRect(x0 - 20 * step, y - 3, x1 - x0 + 20 * step, 6);
        text(g, `Level · ${X.level.touches} touches${X.level.flip ? ' · S/R' : ''}`, x0 - 20 * step + 3, y - 5, rgba('#bdbdbd', fade));
      }
      if (S.showPD && X.pd && isCur) {
        const yHi = tr.pToY(X.pd.hi);
        const yLo = tr.pToY(X.pd.lo);
        const ym = (yHi + yLo) / 2;
        const px0 = x0 - 12 * step;
        hline(g, px0, x1, yHi, rgba('#d1d4dc', 0.5), [2, 3]);
        hline(g, px0, x1, ym, rgba('#d1d4dc', 0.7));
        hline(g, px0, x1, yLo, rgba('#d1d4dc', 0.5), [2, 3]);
        text(g, 'Premium', px0 + 3, (yHi + ym) / 2 + 4, 'rgba(239,83,80,.85)', '600 11px Inter, system-ui, sans-serif');
        text(g, 'Discount', px0 + 3, (ym + yLo) / 2 + 4, 'rgba(38,166,154,.9)', '600 11px Inter, system-ui, sans-serif');
      }
      if (S.showNy && (X.ny || S.p.rangeMode === 'ny' || S.p.session === 'ny')) {
        // The New York session after the range candle (UK hours), dashed.
        const t0 = X.tRange + S.tf;
        const nyStartT = t0 + (((S.p.nyStart - ukHour(t0) + 24) % 24) * HOUR);
        const nyEndT = nyStartT + (((S.p.nyEnd - S.p.nyStart + 24) % 24) * HOUR);
        const yT = Math.min(yH, tr.pToY(X.sweepPrice)) - 30;
        const yB = Math.max(yL, tr.pToY(X.sweepPrice)) + 40;
        box(g, xT(nyStartT), xT(nyEndT), yT, yB, 'rgba(0,0,0,0)', rgba('#d1d4dc', 0.55 * fade), [4, 4]);
        text(g, 'NY Session', (xT(nyStartT) + xT(nyEndT)) / 2 - 28, yT + 14, rgba('#d1d4dc', fade), '600 11px Inter, system-ui, sans-serif');
        if (S.p.rangeMode === 'ny' && !isNyRangeCandle(X.tRange, S.tf, S.p.nyStart)) text(g, '(not the pre-NY candle)', xT(nyStartT), yT + 26, 'rgba(176,190,197,.8)');
      }
      // The range: grey box from the range candle, CRH / CRL lines and labels.
      box(g, x0, x1, yH, yL, `rgba(158,158,158,${0.1 * fade})`);
      hline(g, x0, x1, yH, rgba('#d1d4dc', 0.9 * fade));
      hline(g, x0, x1, yL, rgba('#d1d4dc', 0.9 * fade));
      text(g, 'CRH', x1 - 26, yH - 4, rgba('#d1d4dc', fade), 'italic 11px Inter, system-ui, sans-serif');
      text(g, 'CRL', x1 - 24, yL + 12, rgba('#d1d4dc', fade), 'italic 11px Inter, system-ui, sans-serif');
      const xr = xT(X.tRange + S.tf / 2);
      text(g, 'Range', xr - 14, X.dir === -1 ? yL + 24 : yH - 14, rgba('#e0e0e0', fade), 'italic 11px Inter, system-ui, sans-serif');
      // The sweep, with an arrow at the wick.
      const xs = xT(X.tSweep + S.tf / 2);
      const ys = tr.pToY(X.sweepPrice);
      arrow(g, xs, ys, X.dir === -1, rgba('#ffd54f', fade));
      text(g, X.confirmed ? 'Sweep' : X.note ? 'Sweep ✗' : 'Sweep (live)', xs + 28, ys + (X.dir === -1 ? -14 : 24), rgba('#ffd54f', fade), '600 11px Inter, system-ui, sans-serif');
      if (X.ct) tag(g, 'CT', xs + 76, ys + (X.dir === -1 ? -14 : 24), 'rgba(255,152,0,.85)');
      if (X.status === 'rejected') tag(g, `✗ ${X.rejects[0]}`, x0, X.dir === -1 ? yH - 22 : yL + 30, 'rgba(90,96,110,.9)');
      // FVG(s) after the sweep.
      if (S.showFvg) {
        for (const gp of X.fvgs.slice(0, 4)) {
          const T = X.trades.find((y) => y.zone?.i === gp.i);
          const fx0 = xI(gp.i0) - half;
          const fx1 = T?.iFill !== undefined ? xI(T.iFill) + half : gp.failI !== undefined ? xI(gp.failI) + half : Math.min(right, xI(gp.i) + 8 * step);
          const yT = tr.pToY(gp.top);
          box(g, fx0, fx1, yT, tr.pToY(gp.bot), rgba(X.dir === -1 ? '#f8bbd0' : '#b2f2e5', (T ? 0.55 : 0.25) * fade), rgba(X.dir === -1 ? '#f48fb1' : '#80e0c8', 0.8 * fade));
          text(g, 'FVG', fx0 + 2, yT - 2, rgba(X.dir === -1 ? '#f48fb1' : '#80e0c8', fade));
        }
        if (X.shift) hline(g, xI(X.shift.i) - 8 * step, xI(X.shift.i) + half, tr.pToY(X.shift.level), rgba(col, 0.9 * fade), [2, 2]);
      }
      // Trades: position boxes (red risk, teal reward) and "Close 50% at 1:1".
      if (S.showTrades)
        for (const T of X.trades) {
          if (T.status === 'skipped') continue;
          const a = xI(T.iFill ?? T.iArm) - half;
          const b = T.iExit !== undefined ? xI(T.iExit) + half : T.status === 'open' || T.status === 'pending' ? Math.min(right, Math.max(xI(li) + step, a + 8 * step)) : a + 6 * step;
          const ye = tr.pToY(T.entry);
          const ysl = tr.pToY(T.sl);
          const ytp = tr.pToY(T.tp);
          const w = Math.max(8, b - a);
          const faded = T.status === 'expired' || T.status === 'missed' || T.status === 'cancelled';
          g.fillStyle = `rgba(242,54,69,${(faded ? 0.07 : 0.24) * fade})`;
          g.fillRect(a, Math.min(ye, ysl), w, Math.abs(ysl - ye));
          g.fillStyle = `rgba(0,188,212,${(faded ? 0.07 : 0.26) * fade})`;
          g.fillRect(a, Math.min(ye, ytp), w, Math.abs(ytp - ye));
          hline(g, a, a + w, ye, faded ? 'rgba(160,168,184,.5)' : '#d1d4dc', T.status === 'pending' ? [5, 3] : []);
          if (S.p.partial && !faded) {
            const y1 = tr.pToY(T.oneR);
            hline(g, a, a + w, y1, rgba('#ffffff', 0.7 * fade), [3, 3]);
            text(g, `Close ${S.p.partialPct}% at 1:${S.p.partialR}${T.partialI !== undefined ? ' ✓' : ''}`, a + 3, y1 + (T.dir === -1 ? 11 : -3), rgba('#ffffff', 0.9 * fade), 'italic 10px Inter, system-ui, sans-serif');
          }
          const res =
            T.status === 'closed'
              ? `${T.how === 'tp' ? 'TP' : T.how === 'sl' ? 'SL' : T.how === 'be' ? 'BE' : 'Time'} ${fR(T.r)} · ${T.pips.toFixed(1)} pips risk`
              : T.status === 'open'
                ? `${T.dir === 1 ? 'Long' : 'Short'} ${f(T.entry)} · ${T.rr.toFixed(1)}R · open`
                : T.status === 'pending'
                  ? `${T.dir === 1 ? 'Buy' : 'Sell'} limit ${f(T.entry)} · ${T.rr.toFixed(1)}R · ${T.pips.toFixed(1)} pips`
                  : T.status === 'missed'
                    ? 'Target first (missed)'
                    : T.status === 'cancelled'
                      ? `Cancelled${T.skip ? ` · ${T.skip}` : ''}`
                      : 'Limit expired';
          tag(g, res, a + w + 4, ye + 4, T.r !== undefined ? (T.r > 0 ? '#1b7a70' : T.r < 0 ? '#a83a38' : '#5c6478') : 'rgba(40,46,60,.92)');
        }
    }
    g.restore();

    if (S.showPanel) {
      g.save();
      g.font = '11px Inter, system-ui, sans-serif';
      const rows = crtLocChecklist(r, S.p, f, when, tfShort(S.tf), tfShort(c.barMs), t[li]);
      const C = r.current;
      const head = `CRT · ${tfShort(S.tf)} → ${tfShort(c.barMs)}${C && C.status !== 'rejected' ? ` · ${C.dir === -1 ? 'SELL' : 'BUY'} · ${C.status}` : ''}`;
      const lines = rows.map(([s, ok]) => `${ok ? '✓' : '○'} ${s}`);
      const w = Math.min(520, Math.max(g.measureText(head).width, ...lines.map((s) => g.measureText(s).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      const x = Math.max(4, tr.plotRight - w - 8);
      publishRules('CRT lessons', head, lines); // the rules checker goes with its Telegram / WhatsApp alerts
      const y = checklistTop(g.canvas, top, h);
      g.fillStyle = 'rgba(19,23,34,.86)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.fillStyle = !C || C.status === 'rejected' ? '#b0bec5' : C.dir === 1 ? BULL : BEAR;
      g.font = '600 11px Inter, system-ui, sans-serif';
      g.fillText(head, x + 8, y + 16);
      g.font = '11px Inter, system-ui, sans-serif';
      lines.forEach((s, k) => {
        g.fillStyle = rows[k][1] ? '#d1d4dc' : '#8a93a6';
        g.fillText(s, x + 8, y + 30 + k * 14, w - 14);
      });
      g.restore();
    }
    const st = r.stats;
    drawPerfPanel(g, tr, 'crt-loc', 'CRT·Loc', perfStats(r.trades.filter((T) => T.status === 'closed' && T.r !== undefined).map((T) => ({ dir: T.dir, r: T.r }))), {
      visible: () => S.on,
      empty: 'No closed CRT·Loc trades yet',
      extra: [['SETUPS · FILTERED · INVALID', `${st.setups} · ${st.rejected} · ${st.invalid}`]],
    });
  };

  // ── Settings / results window ──
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const num = (k: keyof CrtLocParams, label: string, hint = '') => `<label class="crtl-row"${hint ? ` title="${esc(hint)}"` : ''}><span>${esc(label)}</span><input type="number" step="any" data-crtl="p.${k}" value="${p[k]}"></label>`;
    const pchk = (k: keyof CrtLocParams, label: string, hint = '') => `<label${hint ? ` title="${esc(hint)}"` : ''}><input type="checkbox" data-crtl="p.${k}" ${p[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const psel = (k: keyof CrtLocParams, label: string, opts: Array<[string, string]>) => `<label class="crtl-row"><span>${esc(label)}</span><select data-crtl="p.${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(p[k]) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    const chk = (k: keyof CrtLocUi, label: string) => `<label><input type="checkbox" data-crtl="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const sel = (k: 'tf' | 'ctxTf', list: Array<[number, string]>) => `<select data-crtl="${k}">${list.map(([v, l]) => `<option value="${v}" ${S[k] === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    const f = (x: number) => (c ? x.toFixed(c.dec) : String(x));
    const tfC = esc(tfShort(S.tf));
    const rows = (c?.r.setups ?? [])
      .filter((X) => S.showRejected || X.status !== 'rejected')
      .slice(-14)
      .reverse()
      .map((X: CrtLocSetup) => {
        const done = X.trades.filter((T) => T.status === 'closed');
        const sum = done.reduce((s, T) => s + (T.r ?? 0), 0);
        const T = X.trades[X.trades.length - 1];
        return `<tr><td>${esc(when(X.tKnown))}</td><td class="${X.dir === 1 ? 'crtl-up' : 'crtl-dn'}">${X.dir === 1 ? 'Buy' : 'Sell'}${X.ct ? ' CT' : ''}</td><td>${f(X.crl)}–${f(X.crh)}</td><td>${f(X.sweepPrice)}</td><td>${esc(X.locs.map((l) => crtLocLocName(l, X.dir)).join(' + ') || '–')}</td><td>${T && T.status !== 'skipped' ? `${f(T.entry)} / ${f(T.sl)} / ${f(T.tp)}` : '–'}</td><td>${done.length ? fR(sum) : '–'}</td><td>${esc(X.status)}${X.rejects.length ? `: ${esc(X.rejects.join(', '))}` : X.note ? `: ${esc(X.note)}` : ''}</td></tr>`;
      })
      .join('');
    const st = c?.r.stats;
    const byLoc = st
      ? Object.entries(st.byLoc)
          .map(([k, v]) => `<span>${esc(k === 'sd' ? 'S/D zone' : k === 'level' ? 'Major level' : k === 'pullback' ? 'Pullback' : 'No location')}</span><b>${v.n} · ${v.n ? Math.round((v.wins / v.n) * 100) : 0}% · avg ${fR(v.n ? v.r / v.n : 0)}</b>`)
          .join('')
      : '';
    const html = `<div class="crtl-win">
<div class="crtl-row"><label><input type="checkbox" data-crtl="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-crtl="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label></div>
${perfPanelSettingsHtml('crt-loc')}
<div class="crtl-row"><button type="button" data-open-scan="crt-loc-scan">🔎 Open the CRT·Loc scanner (many assets)</button></div>
<div class="crtl-note">Candle Range Theory as the two lessons teach it. Every ${tfC} candle is a range (CRH / CRL). The next candle sweeps one end and <b>closes back inside</b> (a close beyond = invalid; the next candle becomes the range). Only where it matters: a supply / demand zone that pushed price away at least twice, the end of a pullback (Fib 50–78.6 %, CRT on the pullback candles) or a major level, with the trend. Wait for the sweep candle to close, then wait for a pullback: a limit at the start of the first FVG on this chart after the sweep (or a long-wick rejection from it); stop beyond the gap, not too close; target the opposite end. Once price has filled half the range it is too late to enter at market. Close ${p.partialPct}% at 1:${p.partialR} and the rest runs risk-free.</div>
<div class="crtl-row"><span>CRT candle → entry</span><span>${sel('tf', CRTLOC_TFS)} → this chart (1H → 5m or 15m · 4H → 15m · 1D → 1H · 15m → 1m)</span></div>
<div class="crtl-h">1 · CRT</div>
<div class="crtl-row crtl-chips">${pchk('waitClose', 'Wait for the sweep candle to close (no entry before)', 'Off = live mode: the setup starts when the forming candle has swept and a chart bar closed back inside; invalid if it then closes beyond')}</div>
${num('minRangeAtr', 'Range at least (× ATR 14, 0 = off)')}${num('maxSweepAtr', 'Sweep beyond the end at most (× ATR, 0 = off)')}
<div class="crtl-h">2 · WHERE TO USE</div>
${psel('rangeMode', 'Which candles', [
  ['poi', 'Only at points of interest (lesson 2)'],
  ['any', 'Any candle'],
  ['ny', 'The candle before the New York open (counter-trend)'],
])}
<div class="crtl-row crtl-chips">${pchk('useSD', 'Supply & demand zones')}${pchk('usePB', 'End of a pullback (Fib)')}${pchk('useML', 'Major structure level')}</div>
${num('minLoc', 'At least this many locations')}<div class="crtl-row"><span>Zones and levels on</span>${sel('ctxTf', CRTLOC_CTX_TFS)}</div>
${num('dispAtr', 'Zone: displacement candle at least (× ATR)')}${num('baseMax', 'Zone: base candles at most')}${num('baseBody', 'Zone: base body at most (× its range)')}${num('minReact', 'Zone: pushed price away at least (times)')}${num('zoneMaxAge', 'Zone valid for (candles)')}
${num('fibMin', 'Pullback: from Fib level')}${num('fibMax', 'Pullback: to Fib level')}
${num('lvlPivot', 'Level: pivot length (candles each side)')}${num('lvlTol', 'Level: cluster tolerance (× ATR)')}${num('lvlTouches', 'Level: rejected at least (touches)')}${num('lvlRecent', 'Level: respected within (candles)')}
<div class="crtl-row crtl-chips">${pchk('lvlFlip', 'Level acted as both support and resistance')}</div>
<div class="crtl-h">3 · MARKET DIRECTION</div>
${psel('trendMode', 'Trend', [
  ['with', 'With the trend only (lesson 1)'],
  ['any', 'Both ways, counter-trend tagged CT'],
  ['off', 'Ignore the trend'],
])}${num('swingLen', 'Swing length (candles each side)')}
<div class="crtl-row crtl-chips">${pchk('pullbackCandle', 'Range must be a counter-trend (pullback) candle', 'Uptrend: CRT only on bearish candles (their low swept → buy); downtrend: only on bullish candles')}${pchk('pdFilter', 'Sells from premium, buys from discount')}</div>
<div class="crtl-h">4 · MISTAKES TO AVOID</div>
<div class="crtl-row crtl-chips">${pchk('chop', 'No trades in choppy markets')}${pchk('breakout', 'No CRT on a breakout candle')}${pchk('news', 'No new orders around high-impact news')}</div>
${num('chopAdx', 'Choppy: ADX 14 below')}${num('chopAlt', 'Choppy: alternating overlapping candles (0 = off)')}${num('consBars', 'Breakout: consolidation candles')}${num('consAtr', 'Breakout: consolidation at most (× ATR)')}
${psel('htfLevel', 'Strong higher-TF level', [
  ['stop', 'Avoid one just beyond the stop (price is drawn through it)'],
  ['path', 'Avoid one in the way of the target'],
  ['both', 'Avoid both'],
  ['off', 'Off'],
])}${num('htfGapAtr', 'HTF level: within (× ATR) of the sweep')}
<label class="crtl-row"><span>News window (± minutes)</span><input type="number" step="5" data-crtl="newsMin" value="${S.newsMin}"></label>
<div class="crtl-h">5 · ENTRY (this chart)</div>
${psel('entryMode', 'Entry', [
  ['fvg', 'Limit at the first FVG after the sweep (near edge)'],
  ['deepest', 'Limit at the deepest FVG (premium / discount)'],
  ['wick', 'Long-wick rejection from the FVG (at market)'],
  ['market', 'At market on the sweep candle close'],
])}
<div class="crtl-row crtl-chips">${pchk('stack', 'Stack: each new FVG adds an order')}${pchk('skipHalf', 'Half the range filled: no market entry, wait for the FVG')}${pchk('needShift', 'Structure shift first')}</div>
${num('stackMax', 'Stacked orders at most')}${num('wickMin', 'Rejection wick at least (× candle)')}${num('ltfPivot', 'Shift: swing length (bars each side)')}${num('entryWindow', 'Order placed within (bars)')}${num('entryBars', 'Limit valid for (bars)')}
<div class="crtl-h">6 · STOP & TARGET</div>
${psel('slMode', 'Stop', [
  ['fvg', 'Beyond the FVG (lesson 2: above / below the gap)'],
  ['sweep', 'Beyond the sweep (lesson 1)'],
  ['zone', 'Beyond the zone / level'],
])}${num('slBufPips', 'Stop buffer — not too close (pips)')}${num('pip', 'Pip size (0 = auto)')}
${psel('tpMode', 'Target', [
  ['range', 'The opposite end of the range (CRL / CRH)'],
  ['liq', 'The next liquidity beyond it (swing low / high)'],
])}${num('minRR', 'Minimum reward : risk')}
<div class="crtl-row crtl-chips">${pchk('partial', 'Close part at 1:1 (lesson 1)')}${pchk('beAfter', 'Then stop to break-even (risk-free)')}</div>
${num('partialR', 'Partial at (R)')}${num('partialPct', 'Partial size (%)')}${num('maxHold', 'Max bars in trade')}
${psel('session', 'Sessions', [
  ['all', 'All hours'],
  ['ldnny', 'London + New York'],
  ['ldn', 'London only'],
  ['ny', 'New York only'],
])}${num('ldnStart', 'London from (UK hour)')}${num('ldnEnd', 'London to (UK hour)')}${num('nyStart', 'New York open (UK hour)')}${num('nyEnd', 'New York to (UK hour)')}
${psel('dirs', 'Direction', [
  ['both', 'Buys and sells'],
  ['short', 'Sells only'],
  ['long', 'Buys only'],
])}${num('spreadPips', 'Spread + commission (pips per trade, 0 = gross)')}
<div class="crtl-h">DISPLAY</div>
<div class="crtl-row crtl-chips">${chk('showZone', 'Supply / demand')}${chk('showFib', 'Fibonacci')}${chk('showLevel', 'Major levels')}${chk('showPD', 'Premium / discount')}${chk('showNy', 'NY session')}${chk('showFvg', 'FVGs')}${chk('showTrades', 'Trades')}${chk('showInvalid', 'Invalid sweeps')}${chk('showRejected', 'Filtered setups')}${chk('showPanel', 'Checklist')}${chk('showLabels', 'Labels')}</div>
<label class="crtl-row"><span>Setups drawn</span><input type="number" step="1" data-crtl="maxSetups" value="${S.maxSetups}"></label>
${
  c && st
    ? `<div class="crtl-h">RESULTS · ${c.t.length} bars · ${tfC} → ${esc(tfShort(c.barMs))}</div>
<div class="crtl-grid"><span>${tfC} candles</span><b>${st.candles}</b><span>Valid sweeps</span><b>${st.setups + st.rejected}</b><span>Invalid</span><b>${st.invalid}</b><span>Setups</span><b>${st.setups}</b><span>Filtered</span><b>${st.rejected}</b><span>Trades</span><b>${st.trades}</b><span>Win</span><b>${st.trades ? `${st.winRate.toFixed(0)}%` : '–'}</b><span>Avg</span><b>${st.trades ? fR(st.avgR) : '–'}</b><span>Total</span><b>${st.trades ? fR(st.totalR) : '–'}</b></div>
${byLoc ? `<div class="crtl-grid">${byLoc}</div>` : ''}
${Object.keys(st.rejectBy).length ? `<div class="crtl-note">Filtered by: ${Object.entries(st.rejectBy).map(([k, v]) => `${esc(k)} ${v}`).join(' · ')}</div>` : ''}
<table class="crtl-t"><tr><th>Known</th><th>Side</th><th>Range</th><th>Sweep</th><th>Where</th><th>Entry / SL / TP</th><th>R</th><th>State</th></tr>${rows}</table>`
    : `<div class="crtl-note">${S.on ? `Needs a chart timeframe below ${tfC} with at least 60 closed bars.` : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="crtl-note">Each ${tfC} candle counts only once it has closed (real ${tfC}, ${esc(tfShort(S.ctxTf))} and daily history is loaded from the venue), so nothing repaints; orders fill from the next bar and a bar touching the stop and the target counts the stop. News uses this week's economic calendar (high impact, the pair's currencies), so older history and the Report run without it. Results are gross unless a spread is set. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const INTS = ['swingLen', 'lvlPivot', 'ltfPivot', 'entryWindow', 'entryBars', 'maxHold', 'zoneMaxAge', 'baseMax', 'stackMax', 'consBars'];
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.crtl;
    if (!k) return;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof CrtLocParams;
      const def = CRTLOC_DEFAULTS[pk];
      const P = S.p as unknown as Record<string, unknown>;
      if (typeof def === 'boolean') P[pk] = el.checked;
      else if (typeof def === 'string') P[pk] = el.value;
      else {
        const v = Number(el.value);
        if (!(Number.isFinite(v) && v >= 0)) return;
        if (INTS.includes(pk) && v < 1) return;
        if (['ldnStart', 'ldnEnd', 'nyStart', 'nyEnd'].includes(pk) && v > 24) return;
        if (pk === 'partialPct' && v > 100) return;
        if ((pk === 'fibMin' || pk === 'fibMax') && v > 1) return;
        P[pk] = v;
      }
    } else if (k === 'tf' || k === 'ctxTf') S[k] = Number(el.value);
    else if (k === 'maxSetups' || k === 'newsMin') {
      const v = Math.floor(Number(el.value));
      if (!(v >= (k === 'newsMin' ? 0 : 1))) return;
      S[k] = v;
    } else if (el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    save();
    cache = undefined;
    alerted = new Set();
    btn?.classList.toggle('crtl-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('crtl-style')) {
    const stl = document.createElement('style');
    stl.id = 'crtl-style';
    stl.textContent = `.crtl-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:380px;max-width:780px}
.crtl-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.crtl-row input[type=number]{width:90px}
.crtl-chips{justify-content:flex-start}
.crtl-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.crtl-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.crtl-grid{display:grid;grid-template-columns:repeat(6,auto);gap:2px 8px}.crtl-grid span{color:var(--muted,#8a93a6)}
.crtl-t{border-collapse:collapse;width:100%;font-size:11px}
.crtl-t th,.crtl-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.crtl-t th:first-child,.crtl-t td:first-child{text-align:left}
.crtl-up{color:#26a69a}.crtl-dn{color:#ef5350}
.crtl-on{background:#5c6bc0 !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'crt-loc',
        title: 'CRT Model + Location — range · sweep · FVG entry (the two CRT lessons)',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'crt-loc' } }));

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="crtLocBtn" title="CRT Model + Location (the two CRT lessons): a 1H candle is the range (CRH / CRL); the next candle sweeps one end and closes back inside — at a supply / demand zone, the end of a pullback or a major level, with the trend; entry at the first 5m FVG after the sweep, stop beyond the sweep, 50 % at 1:1, target the other end. Use on a 5m chart. Click again to remove; right-click for settings."><span>🕯️</span>CRT·Loc</button></div>' +
      '<div class="rcap">CRT lessons</div>';
    pane.append(group);
    btn = group.querySelector('#crtLocBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('crtl-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('crtl-on', S.on);
  }
  registerPerfPanel('crt-loc', { label: 'CRT·Loc', defPos: 'Top Left', redraw: () => (app.dirty = true) });
  registerChartLayer('crt-loc', {
    label: 'CRT Model + Location',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('crtl-on');
      app.dirty = true;
      render();
    },
  });
}
