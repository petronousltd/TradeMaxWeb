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
import type { FootprintBar } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { MSNR_COLORS, MSNR_DEFAULTS, MSNR_NAMES, MSNR_TYPES, msnrActive, MsnrBar, msnrConfluence, MsnrLevel, msnrNearest, MsnrParams, msnrPriceAt, MsnrResult, MsnrType, runMsnr } from '../indicators/msnr';
import type { ChartTransform, ChartView } from './chart';
import { LP } from './labelBoard';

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
    types: { ...s.show, ...types },
  };
}

/** Saved settings (also read by the MSNR scan). */
export function loadMsnrSettings(): MsnrSettings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<MsnrSettings>;
    return { ...MSNR_UI_DEFAULTS, ...v, show: { ...MSNR_UI_DEFAULTS.show, ...v.show }, colors: { ...MSNR_UI_DEFAULTS.colors, ...v.colors } };
  } catch {
    return { ...MSNR_UI_DEFAULTS, show: { ...MSNR_UI_DEFAULTS.show }, colors: { ...MSNR_UI_DEFAULTS.colors } };
  }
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
    { k: 'oclMode', label: 'OCL filter', t: 'sel', opts: [['impulse', 'Impulse start (next body ≥ k × ATR)'], ['turn', 'Direction change'], ['none', 'None (every junction)']] },
    { k: 'oclImpulse', label: 'OCL impulse body (× ATR)', t: 'num', min: 0.5, step: 0.1 },
    { k: 'ceTf', label: 'CE W 50% timeframe', t: 'sel', opts: [[0, 'Chart timeframe'], [3_600_000, '1H (projected)'], [14_400_000, '4H (projected)']] },
    { k: 'ceMinWick', label: 'CE minimum wick (× body)', t: 'num', min: 0.5, step: 0.1 },
  ]],
  ['Signals & display', [
    { k: 'showSignals', label: 'Rejection markers (▲ BUY / ▼ SELL)', t: 'bool' },
    { k: 'showConfluence', label: 'Highlight confluence (2+ types)', t: 'bool' },
    { k: 'showDashboard', label: 'Dashboard (nearest levels, fresh counts)', t: 'bool' },
    { k: 'alerts', label: 'Alerts to the Signals & Trades log', t: 'bool' },
  ]],
];

/** A level with the bars it indexes into (CE levels may come from 1H / 4H candles). */
interface DL {
  L: MsnrLevel;
  bars: readonly MsnrBar[];
  tf: number;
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
    if (!(tf > ct && tf % ct === 0) || !all.length) return undefined;
    const out: MsnrBar[] = [];
    for (const b of all) {
      const t = Math.floor(b.t / tf) * tf;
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
  type Cache = { key: string; res: MsnrResult; bars: MsnrBar[]; ce?: { res: MsnrResult; bars: MsnrBar[]; tf: number } };
  let cache: Cache | undefined;
  const state = (): Cache | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(0, -1);
    if (closed.length < 30) return undefined;
    const last = closed[closed.length - 1];
    const ceTf = S.ceTf > app.cfg.timeframeMs ? S.ceTf : 0;
    const hb = ceTf && S.show.CE ? htfBars(ceTf) : undefined;
    const key = `${JSON.stringify(S)}|${closed.length}|${closed[0].start}|${last.start}|${last.close}|${hb?.length ?? 0}|${hb?.[hb.length - 1]?.t ?? 0}`;
    if (cache?.key !== key) {
      const bars = toBars(closed);
      const res = runMsnr(bars, msnrParamsOf(S, ceTf ? { CE: false } : {}));
      let ce: Cache['ce'];
      if (ceTf && hb?.length) {
        const only = Object.fromEntries(MSNR_TYPES.map((t) => [t, t === 'CE'])) as Record<MsnrType, boolean>;
        const r = runMsnr(hb, { ...msnrParamsOf(S), types: only, lookback: hb.length });
        for (const L of r.levels) L.tfLabel = `HTF · ${tfName(ceTf)}`;
        ce = { res: r, bars: hb, tf: ceTf };
      }
      const prev = cache;
      cache = { key, res, bars, ce };
      if (prev && prev.bars.length && last.start > prev.bars[prev.bars.length - 1].t) fireAlerts(cache);
    }
    return cache;
  };

  // ── Alerts: once per closed live bar ──
  let alertedT = 0;
  const fireAlerts = (cs: Cache) => {
    const lastI = cs.bars.length - 1;
    const lastT = cs.bars[lastI]?.t ?? 0;
    if (!S.alerts || !S.enabled || lastT <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = lastT;
    const sym = app.feed?.symbol ?? '';
    const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'signal', text: `MSNR · ${text} · ${sym}` });
    for (const L of cs.res.levels) {
      for (const s of L.signals)
        if (s.i === lastI) {
          const side = s.dir === 1 ? 'BUY' : 'SELL';
          if (s.kind === 'break') say(`${MSNR_NAMES[L.type]} BREAK (${s.dir === 1 ? 'up' : 'down'}) @ ${fmtP(s.price)}`);
          else if (s.kind === 'touch3') say(`Trendline 3rd touch → ${side} @ ${fmtP(s.price)}`);
          else if (s.kind === 'retest') say(`${L.type} retest → ${side} @ ${fmtP(s.price)}`);
          else say(`Rejection at ${MSNR_NAMES[L.type]} → ${side} @ ${fmtP(s.price)}`);
        }
      if (L.type === 'QML' && L.iAct === lastI && L.qm) say(`QML MSS: ${L.side === -1 ? 'sell' : 'buy'} level ${fmtP(L.price)} (MSS ${fmtP(L.qm.mssPrice)})`);
      if (L.type === 'CE' && L.iAct === lastI) say(`CE sweep: Wick 50% ${fmtP(L.price)}`);
    }
  };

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

    const main: DL[] = cs.res.levels.map((L) => ({ L, bars: cs.bars, tf }));
    const ceList: DL[] = cs.ce ? cs.ce.res.levels.map((L) => ({ L, bars: cs.ce!.bars, tf: cs.ce!.tf })) : [];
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
      if (L.type === 'RBS' || L.type === 'SBR') text(L.type === 'RBS' ? 'now support' : 'now resistance', xT(tOf(d, L.iAct)) + 4, y + (L.type === 'RBS' ? 9 : -9), rgba(col, 0.9), 'left', 9);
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
    if (S.showSignals)
      for (const d of all) {
        if (!showSigs(d.L)) continue;
        for (const s of d.L.signals) {
          const t = tOf(d, s.i);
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
          text(`${s.dir === 1 ? 'BUY' : 'SELL'}${s.kind === 'touch3' ? ' · TL 3rd' : ''}`, x, s.dir === 1 ? y + 12 : y - 12, col, 'center', 9);
        }
      }
    g.restore();

    // Dashboard (top left of the plot): nearest level above / below, fresh counts.
    if (S.showDashboard) {
      const near = msnrNearest(active.map((d) => d.L), lastI, lastClose);
      const fresh = MSNR_TYPES.filter((t) => S.show[t]).map((t) => `${t} ${active.filter((d) => d.L.type === t && d.L.state === 'fresh').length}`);
      const row = (lab: string, n?: { L: MsnrLevel; p: number }) =>
        n ? `${lab} ${MSNR_NAMES[n.L.type]} ${fmt(n.p)} · ${atr > 0 ? (Math.abs(n.p - lastClose) / atr).toFixed(1) : '—'} ATR${n.L.state === 'fresh' ? ' · fresh' : ''}` : `${lab} —`;
      const lines = ['MSNR', row('▲ above', near.above), row('▼ below', near.below), `fresh: ${fresh.join(' · ')}`];
      g.save();
      g.font = '11px ui-monospace, Consolas, monospace';
      const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 16;
      // Bottom left of the price pane (the top left holds the chart's legend); its box is reserved on the label board.
      const h = lines.length * 16 + 6;
      const x0 = 8, y0 = Math.max(top + 8, tr.priceBottom - h - 8);
      tr.labels?.reserve({ x: x0, y: y0, w, h });
      g.fillStyle = rgba('#0d1117', 0.88);
      g.fillRect(x0, y0, w, h);
      g.strokeStyle = rgba('#8a8f9c', 0.35);
      g.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, h - 1);
      lines.forEach((l, k) => {
        g.fillStyle = k === 0 ? '#f2b705' : k === 1 ? '#ef9a9a' : k === 2 ? '#90caf9' : '#8a8f9c';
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
      `<div class="ms-win"><div class="ms-top"><button data-ms-act="toggle" class="${S.enabled ? 'ms-on' : ''}">${S.enabled ? '● MSNR on chart' : '○ MSNR off'}</button><button data-ms-act="reset">Reset to defaults</button></div>` +
      '<div class="ms-note">Malaysian Support &amp; Resistance: exact LINES from candle opens and closes, not wicks. Solid = fresh, dashed = tested; a body close through a level breaks it. ▲ BUY / ▼ SELL = a touch plus a close back on the level\'s side (body ≥ 40 % of the candle). ★ = two or more level types at the same price. Closed candles only; nothing is traded.</div>' +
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
        Object.assign(S, { ...MSNR_UI_DEFAULTS, show: { ...MSNR_UI_DEFAULTS.show }, colors: { ...MSNR_UI_DEFAULTS.colors }, enabled: en });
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
      if (Number.isFinite(n)) set(k, n);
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
      '<button class="rbig" id="msnrSettingsBtn" title="MSNR settings: swings, tolerances, the 8 level types and their colours, QML / OCL / CE options, signals, confluence, dashboard, alerts"><span>⚙️</span>MSNR settings</button></div>' +
      '<div class="rcap">MSNR</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#msnrChartBtn');
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    group.querySelector('#msnrSettingsBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'msnr' } })));
  }
  onBtn?.classList.toggle('ms-on', S.enabled);
}
