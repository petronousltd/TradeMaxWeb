/**
 * OF Fib Entry on the chart: Indicators & Strategies → 🎯 OF Fib Entry. Engine: src/indicators/ofFibEntry.ts.
 *
 * Draws the "simplified order flow" zones (green buyers / pink sellers / grey contested, the size number with the rank
 * under it, ★ for the stand-out zone), the custom Fibonacci on the ★ zone (0, 0.382, 0.618, 1, 1.272, 1.618 with
 * "1.618 (7,714.25)" labels and the dashed 0 → 1 trend line), the buy / sell stop and each step down the ladder, the
 * absorbed cancels, and each trade as a position box (blue reward to the HOD / LOD target, pink risk to Fib 0) with
 * "Entry · SL · TP HOD · R · contracts". A dashboard, the performance panel, the settings window (every input of the
 * engine, manual zones, results and variant comparison) and alerts for each stage. Signals only.
 */
import type { OrderflowApp } from '../app';
import { panelPos } from './panelDrag';
import type { FootprintBar } from '../core/types';
import { FUT_SPECS, calcFutRoot } from '../exec/sizeCalc';
import { perfStats } from '../indicators/perfStats';
import { groupK } from '../drawing/primitives';
import { OF_CALIBRATED, OF_DEFAULTS, OF_LEVELS, OF_STRICT, ofHm, ofLevName, ofQty, runOfFib, type OfBar, type OfEvent, type OfEventType, type OfManualZone, type OfParams, type OfResult, type OfSetup, type OfStats, type OfZone } from '../indicators/ofFibEntry';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.ofFib.v1';
export const OF_EVENTS: Array<[OfEventType, string]> = [
  ['ZONE_NEW', 'New ★ zone'],
  ['ZONE_TAP', 'Zone tapped (the 1)'],
  ['STOP_PLACED', 'Stop order placed'],
  ['STOP_MOVED', 'Stop moved down the ladder'],
  ['FILLED', 'Filled'],
  ['CANCEL_ABSORBED', 'Absorbed (cancelled)'],
  ['CANCELLED', 'Cancelled (time / session)'],
  ['TP_HOD', 'Target HOD / LOD'],
  ['TP', 'Other target / half off'],
  ['SL', 'Stop loss'],
  ['FLAT', 'Flat at time'],
];
export interface OfFibUi {
  /** Settings version (2 = the prompt's zone inputs). */
  ver?: number;
  on: boolean;
  /** Engine inputs; tickSize 0 = the chart's row size. */
  p: OfParams;
  showZones: boolean;
  /** Most zones drawn (★ first, then the nearest to price). */
  maxZones: number;
  /** Grey contested zones (buy ≈ sell). */
  showNeutral: boolean;
  /** Zones price closed through (absorbed) stay as dotted outlines; off = removed, as the prompt's lifecycle. */
  keepAbsorbed: boolean;
  /** Zone fill opacity, % (the prompt: 40 % transparency = 60 % opacity). */
  zoneOpacity: number;
  showFib: boolean;
  fibBars: number;
  fibLabels: boolean;
  trendLine: boolean;
  showOrders: boolean;
  showTrades: boolean;
  showDash: boolean;
  alerts: boolean;
  alertJson: boolean;
  alertOn: OfEventType[];
  buyColor: string;
  sellColor: string;
  neutralColor: string;
  fibColor: string;
  rewardColor: string;
  riskColor: string;
}
const DEF: OfFibUi = {
  ver: 2,
  on: false,
  p: { ...OF_DEFAULTS, tickSize: 0, manual: [] },
  showZones: true,
  maxZones: 12,
  showNeutral: true,
  keepAbsorbed: false,
  zoneOpacity: 60,
  showFib: true,
  fibBars: 40,
  fibLabels: true,
  trendLine: true,
  showOrders: true,
  showTrades: true,
  showDash: true,
  alerts: true,
  alertJson: false,
  alertOn: ['ZONE_TAP', 'STOP_PLACED', 'STOP_MOVED', 'FILLED', 'CANCEL_ABSORBED', 'TP_HOD', 'TP', 'SL'],
  // The video's TradingView colours: green / pink / grey bands, blue reward, pink risk.
  buyColor: '#c8e6c9',
  sellColor: '#ffcdd2',
  neutralColor: '#e0e0e0',
  fibColor: '#d1d4dc',
  rewardColor: '#90caf9',
  riskColor: '#f8bbd0',
};
/** What the video shows (one trade, ES, 27 Oct 2026). */
export const OF_CLAIM = 'ES 27 Oct 2026: buyer zone 7,709.75–7,712.50 ("592" vs 8, 7, 7), tap of the 1 at ~10:20, buy stop 7,714.25 (1.618) filled, stop 7,709.75 (4.50), target the high of day 7,744.75 hit ~10:56: +30.50 points, 6.78R, 3 ES';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
/** The colour a quarter darker (zone edges). */
const darker = (hex: string) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  const c = (sh: number) => Math.round(((n >> sh) & 255) * 0.75).toString(16).padStart(2, '0');
  return `#${c(16)}${c(8)}${c(0)}`;
};
const tzOk = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
/** 592 · 7 · 0.4 · 12.4K · 1.3M (the zone's big number: whole numbers as in the video). */
export const ofSizeTxt = (x: number): string => (x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : x >= 1e4 ? `${(x / 1e3).toFixed(1)}K` : x >= 10 ? x.toFixed(0) : String(Number(x.toFixed(1))));
const SEL = {
  source: [
    ['volume', 'Volume at price (footprint)'],
    ['delta', 'Delta at price (net side)'],
    ['manual', 'Manual zones (from your DOM / heatmap)'],
  ],
  buyerVol: [
    ['aggressive', 'Buy volume = closed-up candles / lifted the offer (prompt)'],
    ['passive', 'Buyers = volume that hit the bid (resting buyers filled)'],
  ],
  orderType: [
    ['stop', 'Stop'],
    ['stopLimit', 'Stop-limit'],
  ],
  sides: [
    ['both', 'Longs and shorts'],
    ['long', 'Longs only'],
    ['short', 'Shorts only'],
  ],
  slMode: [
    ['fib0', 'Zone far side (Fib 0)'],
    ['buffer', 'Fib 0 + buffer ticks'],
    ['ticks', 'Fixed ticks from entry'],
  ],
  tpMode: [
    ['hod', 'High / low of day (else next zone, else fixed R)'],
    ['zone', 'Next opposite zone'],
    ['fixedR', 'Fixed R'],
    ['partial', 'Half at 1.618 × zone, rest at high / low of day'],
  ],
} as const;
type SelKey = keyof typeof SEL;
const okSel = (k: SelKey, v: unknown) => (SEL[k] as ReadonlyArray<readonly [string, string]>).some(([x]) => x === v);

const INT_P = new Set<keyof OfParams>(['bucketTicks', 'lookbackBars', 'neighbours', 'nearTicks', 'limitTicks', 'stepGap', 'cancelTicks', 'maxBars', 'slBufferTicks', 'slTicks', 'maxContracts', 'slipTicks']);
const POS_P = new Set<keyof OfParams>(['bucketTicks', 'neighbours', 'strengthMult', 'minRatio', 'nearTicks', 'sizeDiv', 'maxBars', 'slTicks', 'fixedR', 'maxContracts']);
/** A numeric engine input as it will be used (whole number where needed), or undefined when it is not allowed. */
function ofNum(k: keyof OfParams, raw: unknown): number | undefined {
  const v0 = Number(raw);
  if (typeof raw === 'boolean' || raw === null || raw === '' || !Number.isFinite(v0) || v0 < 0) return undefined;
  const v = INT_P.has(k) ? Math.floor(v0) : v0;
  return POS_P.has(k) && v <= 0 ? undefined : v;
}

/** The highest-priority setup now: an open trade, then a working order, then a zone waiting for the tap. */
export function ofNowSetup(res: Pick<OfResult, 'now'>): OfSetup | undefined {
  const pr = { filled: 3, live: 2, waiting: 1 } as Record<string, number>;
  return [res.now.long, res.now.short].filter((x): x is OfSetup => !!x).sort((a, b) => (pr[b.state] ?? 0) - (pr[a.state] ?? 0))[0];
}

export function loadOfFibUi(): OfFibUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<OfFibUi>;
    const p = { ...DEF.p, ...(raw.p ?? {}) } as OfParams;
    // Settings v2: the prompt's zone inputs replaced the first release's (1.6× / 1.5×, 390 candles, bid side).
    if ((raw.ver ?? 1) < 2) for (const k of ['strengthMult', 'minRatio', 'lookbackBars', 'buyerVol'] as const) (p as unknown as Record<string, unknown>)[k] = DEF.p[k];
    for (const k of Object.keys(SEL) as SelKey[]) if (!okSel(k, p[k])) (p as unknown as Record<string, unknown>)[k] = DEF.p[k];
    if (typeof p.tz !== 'string' || !tzOk(p.tz)) p.tz = DEF.p.tz;
    const PN = p as unknown as Record<string, unknown>;
    for (const k of Object.keys(DEF.p) as Array<keyof OfParams>) {
      if (typeof DEF.p[k] !== 'number') continue;
      PN[k] = ofNum(k, PN[k]) ?? DEF.p[k];
    }
    if (!Array.isArray(p.levels) || !p.levels.length || !p.levels.every((x) => Number.isFinite(x))) p.levels = [...OF_LEVELS];
    // JSON stores a blank manual field as null.
    p.manual = (Array.isArray(p.manual) ? p.manual : []).map((m) => ({ lo: m?.lo ?? NaN, hi: m?.hi ?? NaN, size: m?.size ?? NaN, side: m?.side === -1 ? -1 : 1 }));
    const alertOn = Array.isArray(raw.alertOn) ? raw.alertOn.filter((e) => OF_EVENTS.some(([x]) => x === e)) : [...DEF.alertOn];
    const zoneOpacity = Number.isFinite(raw.zoneOpacity) ? Math.max(5, Math.min(100, Number(raw.zoneOpacity))) : DEF.zoneOpacity;
    return { ...DEF, ...raw, p, alertOn, zoneOpacity, ver: 2 };
  } catch {
    return { ...DEF, p: { ...DEF.p, manual: [] }, alertOn: [...DEF.alertOn] };
  }
}

/** Footprint candle → engine candle (rows at their prices). */
export function ofBarOf(b: FootprintBar, rowSize: number): OfBar {
  const rows: Array<[number, number, number]> = [];
  if (rowSize > 0) for (const [k, lv] of b.levels) rows.push([k * rowSize, lv.bid, lv.ask]);
  return { t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, rows };
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountOfFib(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: OfFibUi = loadOfFibUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const rowSize = () => (app.grid?.rowSize && app.grid.rowSize > 0 ? app.grid.rowSize : 0.25);
  /** The instrument tick when the setting is 0: the futures contract's (ES / NQ 0.25 …), else the chart's row size. */
  const autoTick = () => {
    const root = calcFutRoot(app.feed?.symbol ?? '');
    return root ? FUT_SPECS[root].tick : rowSize();
  };
  /** Engine inputs with the tick resolved. */
  const params = (): OfParams => ({ ...S.p, tickSize: S.p.tickSize > 0 ? S.p.tickSize : autoTick() });
  /** Decimals of the tick the last run worked in (autoScale may raise it above the setting). */
  const decimals = () => {
    const t = cache?.res.tick ?? params().tickSize;
    const s = String(Number(t.toPrecision(6)));
    return Math.min(8, s.includes('.') ? s.split('.')[1].length : 0);
  };

  let cache: { key: string; bars: FootprintBar[]; res: OfResult; closed: number; ob: OfBar[] } | undefined;
  let alerted: Set<string> | undefined;
  let cmp: { key: string; rows: Array<[string, OfStats]> } | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 20) return undefined;
    const closed = all.length - 1;
    const lb = all[closed - 1];
    const key = `${JSON.stringify(S.p)}|${rowSize()}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${lb.start}|${lb.close}|${lb.volume}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const rs = rowSize();
    const ob = all.slice(0, closed).map((b) => ofBarOf(b, rs));
    const res = runOfFib(ob, params());
    cache = { key, bars: all, res, closed, ob };
    fireAlerts(res, all, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };

  const payload = (e: OfEvent, s: OfSetup | undefined) => ({
    event: e.type,
    ticker: app.feed?.symbol ?? '',
    side: e.dir === 1 ? 'long' : 'short',
    zone: s ? { top: s.zone.hi, bottom: s.zone.lo, size: Number(s.zone.size.toFixed(2)) } : undefined,
    fib: s ? Object.fromEntries(s.levels.map((l, k) => [ofLevName(l), s.fib[k]])) : undefined,
    order: e.type === 'STOP_PLACED' || e.type === 'STOP_MOVED' ? e.price : s?.order,
    entry: s?.entry,
    sl: s?.sl,
    tp: s?.tp,
    qty: s?.qty,
    price: e.price,
  });
  const setupOfEvent = (res: OfResult, e: OfEvent) =>
    [...res.setups, res.now.long, res.now.short].find((s) => s && s.dir === e.dir && s.iZone <= e.i && (s.iExit === undefined || s.iExit >= e.i) && (e.type === 'ZONE_NEW' ? s.iZone === e.i : s.iTap !== undefined && s.iTap <= e.i));
  const fireAlerts = (res: OfResult, bars: FootprintBar[], closed: number) => {
    const first = !alerted;
    const seen = (alerted ??= new Set());
    const sym = app.feed?.symbol ?? '';
    for (const e of res.events) {
      const k = `${bars[e.i]?.start}|${e.dir}|${e.type}|${e.price ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || e.i < closed - 2 || !S.alertOn.includes(e.type)) continue;
      const s = setupOfEvent(res, e);
      const text = S.alertJson
        ? `OF Fib Entry · ${sym} · ${JSON.stringify(payload(e, s))}`
        : e.type === 'FILLED' && s?.entry !== undefined && s.sl !== undefined
          ? signalLine('OF Fib Entry', sym, e.dir, s.entry, s.sl, s.tp, e.text)
          : `OF Fib Entry · ${sym} · ${e.type.replace(/_/g, ' ')} · ${e.dir === 1 ? 'long' : 'short'} · ${e.text}`;
      app.pushEvent({ ts: Date.now(), level: e.type === 'FILLED' ? 'signal' : 'info', text });
    }
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (!c) return;
    draw(g, tr, c);
    drawDash(g, tr, c);
    const closedT = c.res.setups.filter((s) => s.state === 'closed' && s.r !== undefined);
    drawPerfPanel(g, tr, 'of-fib', 'OF FIB ENTRY', perfStats(closedT.map((s) => ({ dir: s.dir, r: s.r, win: s.r! > 0 }))), {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.setups.map((x) => dirTrade(x.dir, x.iFill, x.entry, x.sl, x.tp, x.iExit)) },
      visible: () => S.on,
      empty: 'No closed OF Fib trade on this history',
      extra: [
        ['FILL RATE', `${(c.res.stats.fillRate * 100).toFixed(0)}% of ${c.res.stats.taps} taps`],
        ['ABSORBED', `${(c.res.stats.cancelRate * 100).toFixed(0)}%`],
      ],
    });
  };

  const stageOf = (res: OfResult): string => {
    const s = ofNowSetup(res);
    const d = decimals();
    if (!s) return res.zones.some((z) => z.star) ? 'no ★ zone on the trade side of price' : 'no ★ zone (no level stands out from its neighbours)';
    const side = s.dir === 1 ? 'BUY' : 'SELL';
    if (s.state === 'waiting') return `${side} zone ${s.zone.lo.toFixed(d)}–${s.zone.hi.toFixed(d)} ★ · waiting for the tap of 1 @ ${s.fib1.toFixed(d)}`;
    if (s.state === 'live') return `ORDER LIVE · ${side} stop ${s.order!.toFixed(d)} (${ofLevName(s.levels[s.stopIdx!])})`;
    return `IN TRADE · ${side} ${s.entry!.toFixed(d)} · SL ${s.sl!.toFixed(d)} · TP ${s.tpLabel} ${s.tp!.toFixed(d)}`;
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, res } = c;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const bw = Math.max(2, tr.barW ?? 8);
    const half = bw / 2;
    const li = bars.length - 1;
    const lc = c.closed - 1;
    const xOf = (i: number) => tr.tsToX(bars[Math.max(0, Math.min(i, li))].start);
    /** x of candle i, past the last candle in bar widths (future slots). */
    const xAt = (i: number) => (i <= li ? xOf(i) : xOf(li) + (i - li) * bw);
    const endX = Math.min(right - 2, xOf(li) + half + 2);
    if (lc < 0) return;
    const d = decimals();
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : p.toFixed(d));
    const labels: EndLabel[] = [];
    const pill = (x: number, y: number, txt: string, color: string) => {
      g.font = LABEL_FONT;
      const w = g.measureText(txt).width + 8;
      g.fillStyle = LABEL_BG;
      g.beginPath();
      g.roundRect?.(x, y, w, 12, 3);
      g.fill();
      g.fillStyle = color;
      g.textBaseline = 'middle';
      g.fillText(txt, x + 4, y + 6.5);
      tr.labels?.reserve({ x, y, w, h: 12 });
    };
    const hline = (x0: number, x1: number, price: number, color: string, width: number, dash: number[]) => {
      const y = Math.round(tr.pToY(price)) + 0.5;
      if (y < top - 2 || y > bottom + 2 || x1 < 0 || x0 > right) return;
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(Math.max(-2, x0), y);
      g.lineTo(Math.min(right, x1), y);
      g.stroke();
      g.setLineDash([]);
    };
    const i0 = Math.max(0, Math.floor(tr.first) - 1);
    const i1 = Math.min(li, Math.ceil(tr.last) + 1);
    const vis = (a: number, b: number) => b >= i0 - 2 && a <= i1 + 2;
    const colOf = (side: number) => (side === 1 ? S.buyColor : side === -1 ? S.sellColor : S.neutralColor);
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();

    // ── Zones (the histogram after the last closed candle) ──
    if (S.showZones && res.zones.length) {
      const price = bars[lc].close;
      // Lifecycle (prompt §A): a buyer zone price has closed below, or a seller zone it has closed above, is absorbed.
      const absorbed = (z: OfZone) => (z.side === 1 && price < z.lo) || (z.side === -1 && price > z.hi);
      const zs = [...res.zones]
        .filter((z) => tr.pToY(z.lo) >= top - 2 && tr.pToY(z.hi) <= bottom + 2)
        .filter((z) => (S.showNeutral || z.side !== 0) && (S.keepAbsorbed || !absorbed(z)))
        .sort((a, b) => Number(b.star) - Number(a.star) || Math.abs((a.lo + a.hi) / 2 - price) - Math.abs((b.lo + b.hi) / 2 - price))
        .slice(0, Math.max(1, Math.floor(S.maxZones)));
      const xn = Math.max(40, Math.min(right - 60, endX + 30));
      for (const z of zs) {
        const yh = tr.pToY(z.hi);
        const yl = tr.pToY(z.lo);
        const col = colOf(z.side);
        const gone = absorbed(z);
        const op = Math.max(0.05, Math.min(1, S.zoneOpacity / 100));
        g.fillStyle = rgba(col, gone ? op * 0.25 : op);
        g.fillRect(0, yh, right, yl - yh);
        // The band's edges a shade darker than its fill, as in the video; absorbed zones dotted.
        g.strokeStyle = gone ? rgba(col, 0.7) : rgba(darker(col), 0.95);
        g.lineWidth = 1;
        g.setLineDash(gone ? [2, 3] : []);
        g.beginPath();
        g.moveTo(0, Math.round(yh) + 0.5);
        g.lineTo(right, Math.round(yh) + 0.5);
        g.moveTo(0, Math.round(yl) + 0.5);
        g.lineTo(right, Math.round(yl) + 0.5);
        g.stroke();
        g.setLineDash([]);
        const ym = (yh + yl) / 2;
        // Dark numbers on a solid pastel band (the video), light ones on a faint band.
        const ink = !gone && op >= 0.45 ? '#1f2430' : '#e8ecf4';
        // As in the video: the size number with the rank under it ("592" / "◆ 1"), the ◆ on the stand-out zone.
        const big = ofSizeTxt(z.size);
        const small = `${z.star && z.rank === 1 ? '◆ ' : ''}${z.rank}`;
        const two = yl - yh >= 22;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.font = '600 12px Inter, system-ui, sans-serif';
        g.fillStyle = ink;
        g.fillText(big, xn, two ? ym - 6 : ym);
        const bigW = g.measureText(big).width;
        g.font = '10px Inter, system-ui, sans-serif';
        g.fillStyle = ink;
        g.fillText(small, two ? xn : xn + bigW / 2 + 12, two ? ym + 7 : ym);
        g.textAlign = 'left';
      }
    }

    // ── Setups: Fib, order ladder, cancels, position boxes ──
    const all = [...res.setups, ...[res.now.long, res.now.short].filter((s): s is OfSetup => !!s && s.state === 'waiting')];
    for (const s of all) {
      const waiting = s.state === 'waiting';
      const iA = s.iTap ?? lc;
      const iB = s.iExit ?? (waiting || s.state === 'live' || s.state === 'filled' ? lc : iA);
      if (!vis(iA - 10, Math.max(iB, iA + S.fibBars))) continue;
      if (S.showFib) {
        const xa = waiting ? xOf(lc) - 10 * bw : xOf(iA) - 6 * bw;
        const xb = waiting ? endX : Math.min(right, xAt(iA + S.fibBars));
        const alpha = waiting ? 0.8 : 0.95;
        g.font = '10px Inter, system-ui, sans-serif';
        s.levels.forEach((lv, k) => {
          const px = s.fib[k];
          const y = tr.pToY(px);
          if (y < top - 2 || y > bottom + 2) return;
          // The video's levels: thin solid lines, all alike ("Levels line" solid, "Don't extend").
          hline(xa, xb, px, rgba(S.fibColor, alpha), 1, []);
          if (S.fibLabels) {
            g.font = '10px Inter, system-ui, sans-serif';
            g.fillStyle = rgba(S.fibColor, alpha);
            g.textAlign = 'right';
            g.textBaseline = 'middle';
            g.fillText(`${ofLevName(lv)} (${groupK(fmt(px))})`, xa - 4, y);
            g.textAlign = 'left';
          }
        });
        if (S.trendLine) {
          g.strokeStyle = rgba(S.fibColor, alpha * 0.7);
          g.setLineDash([5, 4]);
          g.lineWidth = 1;
          g.beginPath();
          g.moveTo(xa, tr.pToY(s.fib0));
          g.lineTo(xb, tr.pToY(s.fib1));
          g.stroke();
          g.setLineDash([]);
        }
        if (waiting) labels.push({ y: tr.pToY(s.fib1), text: `${s.dir === 1 ? 'Buy' : 'Sell'} zone ★ · tap of 1 @ ${fmt(s.fib1)} arms the stop at ${fmt(s.fib[s.fib.length - 1])}`, color: colOf(s.dir) });
      }
      // The stop order, stepping down the ladder.
      if (S.showOrders && s.iTap !== undefined && s.moves.length) {
        const iEnd = s.iFill ?? s.iExit ?? lc;
        // TradingView's working-order line: solid blue, the "qty · Buy stop" chip at the right.
        const col = '#5b8def';
        g.strokeStyle = col;
        g.lineWidth = 1;
        g.beginPath();
        s.moves.forEach(([iFrom, px], k) => {
          const lastMove = k === s.moves.length - 1;
          const xa = xOf(iFrom) - half;
          const xb = lastMove ? (s.state === 'live' ? endX : xOf(iEnd) + half) : xOf(s.moves[k + 1][0]) - half;
          const y = Math.round(tr.pToY(px)) + 0.5;
          if (k) g.lineTo(xa, y);
          else g.moveTo(xa, y);
          g.lineTo(Math.max(xa, xb), y);
        });
        g.stroke();
        g.setLineDash([]);
        if (s.state === 'live') {
          // The size the engine will trade: risk to the stop loss its SL mode will set at this order price.
          const tk = res.tick;
          const sl = S.p.slMode === 'ticks' ? s.order! - s.dir * S.p.slTicks * tk : S.p.slMode === 'buffer' ? s.fib0 - s.dir * S.p.slBufferTicks * tk : s.fib0;
          const q = ofQty({ ...S.p, tickSize: tk }, Math.abs(s.order! - sl));
          labels.push({ y: tr.pToY(s.order!), text: `${q}  ${s.dir === 1 ? 'Buy' : 'Sell'} stop  ${fmt(s.order!)}`, color: col });
        }
        if (s.state === 'cancelled' && s.iExit !== undefined) {
          const x = xOf(s.iExit);
          const y = tr.pToY(s.fib0);
          g.strokeStyle = '#ef5350';
          g.lineWidth = 2;
          g.beginPath();
          g.moveTo(x - 4, y - 4);
          g.lineTo(x + 4, y + 4);
          g.moveTo(x + 4, y - 4);
          g.lineTo(x - 4, y + 4);
          g.stroke();
          pill(x + 6, y + (s.dir === 1 ? 4 : -16), s.why === 'absorbed' ? 'absorbed · no trade' : `cancelled · ${s.why}`, '#ef9a9a');
        }
      }
      // Position: blue reward box to the target, pink risk box to the stop.
      if (S.showTrades && !dirFlipped('of-fib') && s.iFill !== undefined && s.entry !== undefined && s.sl !== undefined && s.tp !== undefined) {
        const xa = xOf(s.iFill) - half;
        const xb = s.iExit !== undefined ? xOf(s.iExit) + half : endX;
        const ye = tr.pToY(s.entry);
        const yt = tr.pToY(s.tp);
        const ys = tr.pToY(s.sl);
        g.fillStyle = rgba(S.rewardColor, 0.22);
        g.fillRect(xa, Math.min(ye, yt), xb - xa, Math.abs(yt - ye));
        g.fillStyle = rgba(S.riskColor, 0.28);
        g.fillRect(xa, Math.min(ye, ys), xb - xa, Math.abs(ys - ye));
        hline(xa, xb, s.entry, '#e8ecf4', 1.2, []);
        if (s.tp1 !== undefined) hline(xa, xb, s.tp1, rgba(S.rewardColor, 0.9), 1, [3, 3]);
        // Prompt §D: "Entry 7,714.25 · SL 7,709.75 (−4.50) · TP 7,744.75 HOD (+30.50) · 6.78R · 3 ES" on the box.
        {
          const risk = Math.abs(s.entry - s.sl);
          const sym = (app.feed?.symbol ?? '').replace(/[^A-Za-z0-9!]/g, '') || 'contracts';
          const sgn = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(decimals())}`;
          const txt = `Entry ${fmt(s.entry)} · SL ${fmt(s.sl)} (${sgn(s.sl - s.entry)}) · TP ${fmt(s.tp)} ${s.tpLabel} (${sgn(s.tp - s.entry)}) · ${(Math.abs(s.tp - s.entry) / Math.max(risk, 1e-12)).toFixed(2)}R · ${s.qty} ${sym}`;
          g.font = '10px Inter, system-ui, sans-serif';
          g.fillStyle = '#e8ecf4';
          g.textAlign = 'left';
          g.textBaseline = s.dir === 1 ? 'top' : 'bottom';
          const yTxt = s.dir === 1 ? Math.min(ye, yt) + 3 : Math.max(ye, yt) - 3;
          g.fillText(txt, xa + 4, yTxt, Math.max(40, Math.max(xb - xa, 260) - 8));
        }
        if (s.state === 'filled') {
          labels.push({ y: ye, text: `${s.dir === 1 ? 'Long' : 'Short'} ${s.qty} @ ${fmt(s.entry)}`, color: '#e8ecf4' });
          labels.push({ y: yt, text: `TP ${s.tpLabel} ${fmt(s.tp)}`, color: S.rewardColor });
          labels.push({ y: ys, text: `SL ${fmt(s.sl)}`, color: S.riskColor });
        }
      }
    }

    if (!S.showDash) {
      const txt = `OF Fib Entry · ${stageOf(res)}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const x = Math.max(4, right / 2 - w / 2);
      const y = top + 6;
      const live = ofNowSetup(res);
      const col = live?.state === 'filled' ? (live.dir === 1 ? '#26a69a' : '#ef5350') : live?.state === 'live' ? '#ffb74d' : live ? colOf(live.dir) : '#8a93a6';
      g.fillStyle = 'rgba(19,23,34,.88)';
      g.beginPath();
      g.roundRect?.(x, y, w, 18, 9);
      g.fill();
      g.strokeStyle = col;
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = col;
      g.textBaseline = 'middle';
      g.fillText(txt, x + 8, y + 9.5, w - 16);
      tr.labels?.reserve({ x, y, w, h: 18 });
    }
    g.restore();

    const vl = labels.filter((l) => l.y >= top && l.y <= bottom).sort((a, b) => a.y - b.y);
    if (!vl.length) return;
    g.save();
    g.font = LABEL_FONT;
    const LH = 14;
    const ys = spreadVertically(
      vl.map((l) => l.y),
      LH,
      top,
      bottom,
    );
    const widest = vl.reduce((m, l) => Math.max(m, g.measureText(l.text).width), 0) + 10;
    const lx = Math.max(4, Math.min(endX + 6, right - widest - 2));
    vl.forEach((l, k) => {
      const y = ys[k];
      const w = g.measureText(l.text).width + 10;
      g.fillStyle = LABEL_BG;
      g.beginPath();
      g.roundRect?.(lx, y - LH / 2 + 1, w, LH - 2, 3);
      g.fill();
      g.strokeStyle = rgba(l.color, 0.9);
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = l.color;
      g.textBaseline = 'middle';
      g.fillText(l.text, lx + 5, y + 0.5);
      tr.labels?.reserve({ x: lx, y: y - LH / 2 + 1, w, h: LH - 2 });
    });
    g.restore();
  };

  /** The dashboard lines (prompt §E): strongest zone, Fib 1 / 1.618, state, SL, TP, R. */
  const dash = (c: NonNullable<typeof cache>) => {
    const { res, bars } = c;
    const P = params();
    const d = decimals();
    const out: Array<{ t: string; ok: boolean }> = [];
    const price = bars[c.closed - 1].close;
    const s = ofNowSetup(res);
    const z = s?.zone ?? [...res.zones].filter((x) => x.side !== 0).sort((a, b) => Number(b.star) - Number(a.star) || b.size - a.size)[0];
    if (z) {
      const rat = !Number.isFinite(z.ratio) ? 'manual' : z.alone ? '★ alone — no other zone nearby' : `${z.star ? '★ ' : ''}${z.ratio.toFixed(1)}× neighbours`;
      out.push({ t: `Strongest zone: ${z.side === 1 ? 'BUY' : 'SELL'} ${z.lo.toFixed(d)}–${z.hi.toFixed(d)} · ${ofSizeTxt(z.size)} (${rat}; ★ needs ${P.minRatio}×)`, ok: z.star });
    } else out.push({ t: `No zone yet (${P.source === 'manual' ? 'enter manual zones in the settings' : `no level ≥ ${P.strengthMult}× its neighbours`})`, ok: false });
    if (s) {
      const kTop = s.levels.length - 1;
      out.push({ t: `Fib 0 = ${s.fib0.toFixed(d)} · 1 = ${s.fib1.toFixed(d)} · ${ofLevName(s.levels[kTop])} = ${s.fib[kTop].toFixed(d)}`, ok: true });
      if (s.state === 'waiting') out.push({ t: `State: WAITING for price (${price.toFixed(d)}) to tap the 1`, ok: false });
      else if (s.state === 'live') out.push({ t: `State: ORDER_LIVE ${s.dir === 1 ? 'buy' : 'sell'} stop ${s.order!.toFixed(d)} · deepest ${s.deepest!.toFixed(d)} · ${c.closed - 1 - s.iTap!}/${P.maxBars} candles`, ok: true });
      else if (s.entry !== undefined && s.sl !== undefined && s.tp !== undefined) {
        const risk = Math.abs(s.entry - s.sl);
        out.push({ t: `State: FILLED ${s.dir === 1 ? 'long' : 'short'} ${s.qty} @ ${s.entry.toFixed(d)} (${s.fillLevel})`, ok: true });
        out.push({ t: `SL ${s.sl.toFixed(d)} · TP ${s.tpLabel} ${s.tp.toFixed(d)} · ${(Math.abs(s.tp - s.entry) / Math.max(risk, 1e-12)).toFixed(1)}R · open ${(((price - s.entry) * s.dir) / Math.max(risk, 1e-12)).toFixed(2)}R (${usd((price - s.entry) * s.dir * P.pointValue * (s.qty ?? 1))})`, ok: true });
      }
    }
    out.push({ t: `Session ${P.useSession ? `${P.sessStart}–${P.sessEnd} ${P.tz}` : 'off (any time)'} · ${P.sides === 'both' ? 'longs and shorts' : P.sides === 'long' ? 'longs only' : 'shorts only'} · ${P.source} zones · tick ${res.tick} · bucket ${Number(res.bucket.toPrecision(6))}`, ok: true });
    const st = res.stats;
    out.push({ t: `History: ${st.taps} taps · ${st.fills} filled · ${st.absorbed} absorbed · ${st.trades} closed · ${st.trades ? `${(st.winRate * 100).toFixed(0)}% win · ${st.sumR >= 0 ? '+' : ''}${st.sumR.toFixed(1)}R` : 'no result yet'}`, ok: st.trades > 0 });
    return out;
  };

  const drawDash = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    if (!S.showDash) return;
    const head = 'OF FIB ENTRY · order-flow zone → tap of 1 → stop at 1.618';
    const lines = dash(c).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'OF Fib Entry',
      head,
      lines.map((l) => l.t),
    );
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(580, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const defX = Math.max(4, tr.plotRight - w - 8);
    const { x, y } = panelPos('ofFibEntryMount:dashboard', defX, checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = S.buyColor;
    g.textBaseline = 'alphabetic';
    g.fillText(head, x + 8, y + 16, w - 14);
    g.font = '11px Inter, system-ui, sans-serif';
    lines.forEach((l, k) => {
      g.fillStyle = l.ok ? '#d1d4dc' : '#8a93a6';
      g.fillText(l.t, x + 8, y + 30 + k * 14, w - 14);
    });
    tr.labels?.reserve({ x, y, w, h });
    g.restore();
  };

  /** Results per zone source, step gap and target mode on the loaded history (the prompt's strategy-twin report). */
  const compare = (c: NonNullable<typeof cache>) => {
    if (cmp?.key === c.key) return cmp.rows;
    const base = params();
    const runs: Array<[string, Partial<OfParams>]> = [
      ['Zones: volume', { source: 'volume' }],
      ['Zones: delta', { source: 'delta' }],
      ['Step gap 1', { stepGap: 1 }],
      ['Step gap 2', { stepGap: 2 }],
      ['Step gap 3', { stepGap: 3 }],
      ['Target HOD / LOD', { tpMode: 'hod' }],
      ['Target 2R', { tpMode: 'fixedR', fixedR: 2 }],
    ];
    const rows = runs.map(([name, o]) => [name, runOfFib(c.ob, { ...base, ...o }).stats] as [string, OfStats]);
    cmp = { key: c.key, rows };
    return rows;
  };
  let wantCompare = false;

  const bodies = new Set<HTMLElement>();
  let renderQueued = false;
  const scheduleRender = () => {
    if (renderQueued || !bodies.size) return;
    renderQueued = true;
    setTimeout(() => {
      renderQueued = false;
      render();
    }, 1000);
  };
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const res = c?.res;
    const P = S.p;
    const pnum = (k: keyof OfParams, label: string, step: string, min = '0') => `<label class="of-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-of="p.${k}" value="${P[k] as number}"></label>`;
    const ptxt = (k: keyof OfParams, label: string, w = 90) => `<label class="of-row"><span>${esc(label)}</span><input type="text" data-of="p.${k}" value="${esc(String(P[k]))}" style="width:${w}px"></label>`;
    const pchk = (k: keyof OfParams, label: string) => `<label class="of-row"><span><input type="checkbox" data-of="p.${k}" ${P[k] ? 'checked' : ''}> ${esc(label)}</span></label>`;
    const psel = (k: SelKey, label: string) => `<label class="of-row"><span>${esc(label)}</span><select data-of="p.${k}">${SEL[k].map(([v, l]) => `<option value="${v}" ${P[k] === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    const unum = (k: keyof OfFibUi, label: string, step: string) => `<label class="of-row"><span>${esc(label)}</span><input type="number" step="${step}" min="1" data-of="${k}" value="${S[k] as number}"></label>`;
    const chk = (k: keyof OfFibUi, label: string) => `<label><input type="checkbox" data-of="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const col = (k: keyof OfFibUi, label: string) => `<label>${esc(label)} <input type="color" data-of="${k}" value="${esc(String(S[k]))}"></label>`;
    const d = decimals();
    const fin = (x: number) => (Number.isFinite(x) ? String(x) : '');
    const man: OfManualZone[] = Array.from({ length: 6 }, (_, k) => P.manual[k] ?? { lo: NaN, hi: NaN, size: NaN, side: 1 });
    const manRows = man
      .map(
        (m, k) =>
          `<tr><td>${k + 1}</td><td><input type="number" step="any" data-of="m.${k}.hi" value="${fin(m.hi)}"></td><td><input type="number" step="any" data-of="m.${k}.lo" value="${fin(m.lo)}"></td><td><input type="number" step="any" data-of="m.${k}.size" value="${fin(m.size)}"></td><td><select data-of="m.${k}.side"><option value="1" ${m.side === 1 ? 'selected' : ''}>Buyers</option><option value="-1" ${m.side === -1 ? 'selected' : ''}>Sellers</option></select></td></tr>`,
      )
      .join('');
    const f2 = (x: number) => (x === Infinity ? '∞' : Number.isFinite(x) ? x.toFixed(2) : '–');
    const statRow = (name: string, s: OfStats) =>
      `<tr><td>${esc(name)}</td><td>${s.taps}</td><td>${s.taps ? `${(s.fillRate * 100).toFixed(0)}%` : '–'}</td><td>${s.taps ? `${(s.cancelRate * 100).toFixed(0)}%` : '–'}</td><td>${s.trades}</td><td>${s.trades ? `${(s.winRate * 100).toFixed(0)}%` : '–'}</td><td>${s.trades ? `${s.avgR >= 0 ? '+' : ''}${s.avgR.toFixed(2)}R` : '–'}</td><td>${s.trades ? f2(s.pf) : '–'}</td><td>${s.trades ? `${s.maxDdR.toFixed(1)}R` : '–'}</td><td class="${s.usd >= 0 ? 'of-up' : 'of-dn'}">${s.trades ? usd(s.usd) : '–'}</td></tr>`;
    const head = '<tr><th></th><th>Taps</th><th>Filled</th><th>Absorbed</th><th>Trades</th><th>Win</th><th>Avg</th><th>PF</th><th>Max DD</th><th>Net $</th></tr>';
    const cmpRows = c && wantCompare ? compare(c) : undefined;
    const recent = c
      ? c.res.setups
          .slice(-14)
          .reverse()
          .map((s) => {
            const t = new Date(c.bars[s.iTap ?? s.iZone].start).toISOString().slice(0, 16).replace('T', ' ');
            const out = s.state === 'cancelled' ? `<td>${esc(s.why ?? '')}</td>` : s.state === 'closed' && s.r !== undefined ? `<td class="${s.r > 0 ? 'of-up' : s.r < 0 ? 'of-dn' : ''}">${esc(s.why ?? '')} ${s.r >= 0 ? '+' : ''}${s.r.toFixed(2)}R · ${usd(s.usd ?? 0)}</td>` : `<td>${s.state}</td>`;
            return `<tr><td>${esc(t)}</td><td class="${s.dir === 1 ? 'of-up' : 'of-dn'}">${s.dir === 1 ? 'Long' : 'Short'}</td><td>${s.zone.lo.toFixed(d)}–${s.zone.hi.toFixed(d)}</td><td>${s.entry !== undefined ? `${s.entry.toFixed(d)} (${s.fillLevel})` : '–'}</td><td>${s.sl?.toFixed(d) ?? '–'}</td><td>${s.tp !== undefined ? `${s.tp.toFixed(d)} ${esc(s.tpLabel ?? '')}` : '–'}</td><td>${s.qty ?? '–'}</td>${out}</tr>`;
          })
          .join('')
      : '';
    const evChips = OF_EVENTS.map(([e, l]) => `<label><input type="checkbox" data-of="ev.${e}" ${S.alertOn.includes(e) ? 'checked' : ''}> ${esc(l)}</label>`).join('');
    const html = `<div class="of-win">
<div class="of-row"><label><input type="checkbox" data-of="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
<div class="of-note">Bottom-tick entries without a candle close or an iFVG. <b>1</b> Find the strongest order-flow area — far more size than its neighbours (the video's 592 vs 8, 7, 7). <b>2</b> Long: Fib from the bottom of the buyer area (0) to its top (1); short: from the top of the seller area to its bottom. <b>3</b> Wait for price to tap the 1. <b>4</b> Then a buy stop at the top of the Fib, 1.618. <b>5</b> If price reaches a lower level first, move the stop down the ladder until filled. <b>6</b> If price keeps going and absorbs the buyers, no entry. <b>7</b> Final target the high of day. The video's numbers are live resting liquidity from an order-flow tool; chart history has no order book, so zones here come from the footprint's traded volume at price (or delta) — an approximation. Use <b>Manual zones</b> to type in the levels from your own DOM / heatmap.</div>
<div class="of-h">ZONES</div>
<div class="of-grid2">${psel('source', 'Zone source')}${psel('buyerVol', 'Buyer side')}${pnum('tickSize', 'Tick size (0 = chart row size)', '0.01')}${pchk('autoScale', `Scale the tick to the candles (now ${res ? res.tick : '–'})`)}${pnum('bucketTicks', 'Bucket (ticks)', '1', '1')}${pnum('lookbackBars', 'Lookback candles (0 = today)', '10')}${pnum('strengthMult', 'Strong level ≥ × neighbour median', '0.5', '1')}${pnum('neighbours', 'Neighbour buckets each side', '1', '1')}${pnum('minRatio', '★ needs × the 3 largest nearby', '0.5', '1')}${pnum('nearTicks', 'Nearby = within (ticks)', '4', '1')}${pnum('sizeDiv', 'Size number = volume ÷', '1', '1')}${pnum('neutralPct', 'Contested when sides within (%)', '1')}</div>
<div class="of-row"><span class="of-note">Thresholds: <b>${P.strengthMult}×</b> / ★ <b>${P.minRatio}×</b>. The prompt's numbers are 5× / 10× ("592 vs 8, 7, 7": resting liquidity). Traded volume at price rarely stands out that much: if no zone shows, try the looser preset or type the zones in (manual).</span><span><button type="button" data-of-act="strict">Prompt (5× / 10×)</button> <button type="button" data-of-act="calibrated">Looser (1.6× / 1.5×)</button></span></div>
<details class="of-man"${P.source === 'manual' ? ' open' : ''}><summary>Manual zones (up to 6, used when the source is Manual)</summary><table class="of-t"><tr><th>#</th><th>Top</th><th>Bottom</th><th>Size</th><th>Side</th></tr>${manRows}</table></details>
<div class="of-h">FIBONACCI</div>
<div class="of-grid2"><label class="of-row"><span>Levels (video: 0, 0.382, 0.618, 1, 1.272, 1.618)</span><input type="text" data-of="levels" value="${esc(P.levels.join(', '))}" style="width:170px"></label>${unum('fibBars', 'Line length (candles)', '5')}<label class="of-row"><span>${chk('fibLabels', 'Level labels')}</span></label><label class="of-row"><span>${chk('trendLine', 'Dashed 0 → 1 trend line')}</span></label></div>
<div class="of-h">ENTRY</div>
<div class="of-grid2">${psel('orderType', 'Order type')}${pnum('limitTicks', 'Stop-limit offset (ticks)', '1')}${pnum('stepGap', 'Step gap (rungs above the deepest level)', '1')}${pnum('cancelTicks', 'Absorbed when this many ticks beyond 0', '1')}${pnum('maxBars', 'Cancel after (candles without a fill)', '1', '1')}${psel('sides', 'Sides')}${pchk('useSession', 'Only taps inside the session window')}${ptxt('tz', 'Time zone', 140)}${ptxt('sessStart', 'Session from (HH:MM)')}${ptxt('sessEnd', 'Session to (HH:MM)')}</div>
<div class="of-h">RISK &amp; TARGET</div>
<div class="of-grid2">${psel('slMode', 'Stop loss')}${pnum('slBufferTicks', 'Buffer (ticks)', '1')}${pnum('slTicks', 'Fixed stop (ticks)', '1', '1')}${psel('tpMode', 'Take profit')}${pnum('minRR', 'HOD must be ≥ (R), else next zone / fixed R', '0.25')}${pnum('fixedR', 'Fixed R', '0.25', '0.25')}${ptxt('rthStart', 'Day high / low counts from (HH:MM)')}${ptxt('flatTime', 'Flat at (HH:MM, empty = hold)')}${pnum('riskCash', 'Risk per trade ($)', '25')}${pnum('maxContracts', 'Max contracts', '1', '1')}${pnum('pointValue', '$ per point (ES 50 · MES 5 · NQ 20 · MNQ 2)', '0.5')}${pnum('commission', 'Commission per side ($)', '0.25')}${pnum('slipTicks', 'Slippage on stop fills (ticks)', '1')}</div>
<div class="of-h">DISPLAY</div>
<div class="of-row of-chips">${chk('showZones', 'Zones + numbers')}${chk('showFib', 'Fibonacci')}${chk('showOrders', 'Stop order + step-downs')}${chk('showTrades', 'Position boxes')}${chk('showDash', 'Dashboard')}</div>
<div class="of-row of-chips">${chk('showNeutral', 'Grey contested zones')}${chk('keepAbsorbed', 'Keep absorbed zones (dotted)')}</div>
<div class="of-grid2">${unum('maxZones', 'Most zones drawn', '1')}${unum('zoneOpacity', 'Zone opacity % (prompt: 60)', '5')}</div>
<div class="of-row of-chips">${col('buyColor', 'Buyers')}${col('sellColor', 'Sellers')}${col('neutralColor', 'Contested')}${col('fibColor', 'Fib')}${col('rewardColor', 'Reward')}${col('riskColor', 'Risk')}</div>
<div class="of-h">ALERTS</div>
<div class="of-row of-chips">${evChips}</div>
<div class="of-row of-chips">${chk('alertJson', 'JSON payload (zone, Fib levels, order, SL, TP, qty, ticker) for a broker bridge')}</div>
<div class="of-row"><button type="button" data-open-scan="of-fib-scan">🔎 Scan many markets</button></div>
${perfPanelSettingsHtml('of-fib')}
${
  res && c
    ? `<div class="of-h">NOW</div>${dash(c)
        .map((l) => `<div class="${l.ok ? 'of-pass' : 'of-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
<div class="of-h">RESULTS · loaded history (${c.closed} candles, ${res.zones.length} zones now, ${res.zones.filter((z) => z.star).length} ★)</div>
<table class="of-t">${head}${statRow('Your settings', res.stats)}${cmpRows ? cmpRows.map(([n, s]) => statRow(n, s)).join('') : ''}</table>
<div class="of-row"><button type="button" data-of-act="compare">${cmpRows ? 'Recompute comparison' : 'Compare zone source / step gap / target'}</button></div>
<div class="of-note">After ${usd(P.commission)} a side and ${P.slipTicks} tick(s) slippage on stop fills and stops. Filled = taps that filled; absorbed = taps price went straight through.</div>
${recent ? `<table class="of-t"><tr><th>Tap (UTC)</th><th>Side</th><th>Zone</th><th>Entry</th><th>SL</th><th>TP</th><th>Qty</th><th>Result</th></tr>${recent}</table>` : '<div class="of-note">No tap on the loaded history yet.</div>'}`
    : `<div class="of-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="of-note">The video: ${esc(OF_CLAIM)}. One example, not a track record. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };

  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.of;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof OfParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (pk in SEL) {
        if (!okSel(pk as SelKey, el.value)) return;
        O[pk] = el.value;
      } else if (pk === 'tz') {
        if (!tzOk(el.value.trim())) return;
        O[pk] = el.value.trim();
      } else if (pk === 'sessStart' || pk === 'sessEnd' || pk === 'rthStart' || pk === 'flatTime') {
        const v = el.value.trim();
        if (!(pk === 'flatTime' && v === '') && ofHm(v, -1) < 0) return;
        O[pk] = v;
      } else {
        const v = ofNum(pk, el.value);
        if (v === undefined) return;
        O[pk] = v;
      }
    } else if (k.startsWith('m.')) {
      const [, idx, f] = k.split('.');
      const m: OfManualZone[] = Array.from({ length: 6 }, (_, j) => S.p.manual[j] ?? { lo: NaN, hi: NaN, size: NaN, side: 1 });
      const z = { ...m[Number(idx)] };
      if (f === 'side') z.side = el.value === '-1' ? -1 : 1;
      else if (f === 'lo' || f === 'hi' || f === 'size') z[f] = el.value === '' ? NaN : Number(el.value);
      m[Number(idx)] = z;
      S.p.manual = m;
    } else if (k === 'levels') {
      const lv = el.value
        .split(/[,\s]+/)
        .filter(Boolean)
        .map(Number)
        .filter((x) => Number.isFinite(x) && x >= 0);
      if (!lv.length) return;
      S.p.levels = [...new Set(lv)].sort((a, b) => a - b);
    } else if (k.startsWith('ev.')) {
      const ev = k.slice(3) as OfEventType;
      S.alertOn = (el as HTMLInputElement).checked ? [...new Set([...S.alertOn, ev])] : S.alertOn.filter((x) => x !== ev);
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else if (el instanceof HTMLInputElement && el.type === 'number') {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 1) return;
      R[k] = Math.floor(v);
    } else R[k] = el.value;
    changed();
  };
  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-of-act]');
    if (b?.dataset.ofAct === 'strict' || b?.dataset.ofAct === 'calibrated') {
      Object.assign(S.p, b.dataset.ofAct === 'strict' ? OF_STRICT : OF_CALIBRATED);
      changed();
      return;
    }
    if (b?.dataset.ofAct !== 'compare') return;
    wantCompare = true;
    cmp = undefined;
    b.textContent = 'Computing…';
    setTimeout(render, 20);
  };
  let btn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    cmp = undefined;
    btn?.classList.toggle('of-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('of-style')) {
    const stl = document.createElement('style');
    stl.id = 'of-style';
    stl.textContent = `.of-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:420px;max-width:820px}
.of-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.of-row input[type=number]{width:80px}
.of-row select{min-width:150px;max-width:260px}
.of-chips{justify-content:flex-start;gap:4px 12px}
.of-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.of-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.of-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.of-note,.of-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.of-pass{color:#d1d4dc;font-size:11px}
.of-man summary{cursor:pointer;font-size:11px;color:var(--muted,#8a93a6)}
.of-man input{width:90px}
.of-t{border-collapse:collapse;width:100%;font-size:11px}
.of-t th,.of-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.of-t th:first-child,.of-t td:first-child{text-align:left}
.of-up{color:#26a69a}.of-dn{color:#ef5350}
.of-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'of-fib',
        title: 'OF Fib Entry — order-flow zone · Fib 0 → 1 · tap → stop at 1.618 · step down · target the high / low of day',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          body.addEventListener('click', onClick);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'of-fib' } }));
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="ofFibBtn" title="Fib from an order-flow zone, buy stop at 1.618 (ES/NQ). Right-click: settings."><span>🎯</span>OF Fib Entry</button></div>' +
      '<div class="rcap">OF Fib Entry</div>';
    pane.append(group);
    btn = group.querySelector('#ofFibBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('of-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('of-on', S.on);
  }
  registerPerfPanel('of-fib', { label: 'OF Fib Entry', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('of-fib', {
    label: 'OF Fib Entry',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('of-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadOfFibUi());
    cache = undefined;
    cmp = undefined;
    btn?.classList.toggle('of-on', S.on);
    app.dirty = true;
    render();
  });
}
