/**
 * BOE scalping model on the chart: Indicators & Strategies → BOE. Engine: src/indicators/boe.ts.
 * Draws, as the lesson marks it: the 4H IRLs (salmon / mint boxes with a dashed midline, "4hr IRL"), the 4H candle sweep
 * (✕) with the previous 4H low and the ERL ($$, ending where taken), the 15m sweep and structure shift, the 15m IRLs
 * ("15m", ✗ when disrespected), the 1m entry zone (BPR / FVG, darker) with the MSS level, and each trade as a position
 * box. A top-down checklist (BOE · 4H → 15m → 1m) says where the current bias stands. Real 4H / 15m history is loaded
 * (the chart alone is too short for 4H context on 1m). Alerts (live only): BOE_BIAS, BOE_SHIFT, BOE_TAP, BOE_ENTRY,
 * BOE_FILLED, BOE_TP, BOE_SL, BOE_NEUTRAL. Signals only.
 */
import { publishRules } from '../notify/rules';
import type { OrderflowApp } from '../app';
import { HOUR } from '../core/timeframes';
import type { FootprintBar } from '../core/types';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { BOE_DEFAULTS, BoeAlert, boeAlertJson, BoeBar, boeBarMs, boeChecklist, BoeParams, BoeResult, BoeTrade, BoeZone, runBoe } from '../indicators/boe';
import { perfStats } from '../indicators/perfStats';
import { sniperPipFor } from '../indicators/sniperDemand';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { tfShort } from './poiCisdMount';
import { onSettingsChanged } from './settingsBus';
import { panelPos } from './panelDrag';

export const BOE_KEY = 'trademax.boe.v1';
export interface BoeUi {
  on: boolean;
  alerts: boolean;
  biasTf: number;
  ofTf: number;
  showIrl4h: boolean;
  showOf: boolean;
  showEntry: boolean;
  showTrades: boolean;
  showPanel: boolean;
  showLabels: boolean;
  maxBiases: number;
  p: BoeParams;
}
const DEF: BoeUi = {
  on: false,
  alerts: true,
  biasTf: 4 * HOUR,
  ofTf: 15 * 60_000,
  showIrl4h: true,
  showOf: true,
  showEntry: true,
  showTrades: true,
  showPanel: true,
  showLabels: true,
  maxBiases: 3,
  p: { ...BOE_DEFAULTS },
};
export const BOE_BIAS_TFS: Array<[number, string]> = [
  [HOUR, '1H'],
  [4 * HOUR, '4H'],
  [24 * HOUR, '1D'],
];
export const BOE_OF_TFS: Array<[number, string]> = [
  [5 * 60_000, '5m'],
  [15 * 60_000, '15m'],
  [30 * 60_000, '30m'],
  [HOUR, '1H'],
];

export function loadBoeUi(): BoeUi {
  try {
    const raw = JSON.parse(localStorage.getItem(BOE_KEY) ?? '{}') as Partial<BoeUi>;
    return { ...DEF, ...raw, p: { ...BOE_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...DEF, p: { ...BOE_DEFAULTS } };
  }
}
/** The window's defaults (what loadBoeUi merges the saved settings over). */
export const boeUiDefaults = (): BoeUi => ({ ...DEF, p: { ...BOE_DEFAULTS } });

const BULL = '#26a69a';
const BEAR = '#ef5350';
const SALMON = '#f08a76';
const MINT = '#4fc3a1';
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

export function mountBoe(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: BoeUi = loadBoeUi();
  const save = () => {
    try {
      localStorage.setItem(BOE_KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  interface Run {
    key: string;
    t: number[];
    r: BoeResult;
    barMs: number;
    dec: number;
  }
  let cache: Run | undefined;
  let alerted = new Set<string>();
  let btn: HTMLButtonElement | null = null;
  const bodies = new Set<HTMLElement>();
  onSettingsChanged(BOE_KEY, () => {
    Object.assign(S, loadBoeUi());
    cache = undefined;
    alerted = new Set();
    btn?.classList.toggle('boe-on', S.on);
    app.dirty = true;
    render();
  });

  // ── Real bias / orderflow history (closed candles), per feed · symbol, refreshed every 10 min ──
  let htf: { key: string; at: number; bias: BoeBar[]; of: BoeBar[] } | undefined;
  let htfBusy = '';
  const loadHtf = () => {
    const feed = app.feed;
    const grid = app.grid;
    if (!feed || !grid || !hasHistory(feed)) return;
    const key = `${feed.feedKind}|${feed.symbol}|${S.biasTf}|${S.ofTf}`;
    if (htfBusy === key || (htf?.key === key && Date.now() - htf.at < 600_000)) return;
    htfBusy = key;
    void (async () => {
      const get = async (tf: number, count: number): Promise<BoeBar[]> => {
        try {
          const now = Date.now();
          return (await fetchHistoryBars(feed, tf, grid, count)).filter((b) => b.start + tf <= now).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
        } catch {
          return [];
        }
      };
      const bias = await get(S.biasTf, 200);
      const of = await get(S.ofTf, 600);
      if (app.feed !== feed) {
        htfBusy = '';
        return;
      }
      htf = { key, at: Date.now(), bias, of };
      htfBusy = '';
      cache = undefined;
      app.dirty = true;
      render();
    })();
  };

  const result = (): Run | undefined => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-6000);
    if (fp.length < 60) return undefined;
    const last = fp[fp.length - 1];
    // Median step, not the last gap: one weekend gap must not blank the indicator.
    const barMs = boeBarMs(fp.slice(-201).map((b) => ({ t: b.start })));
    if (!(barMs > 0 && barMs < S.ofTf && S.ofTf < S.biasTf)) return undefined;
    loadHtf();
    const sym = app.feed?.symbol ?? '';
    const ext = htf && htf.key.startsWith(`${app.feed?.feedKind}|${sym}|`) ? htf : undefined;
    const key = `${JSON.stringify(S.p)}|${S.biasTf}|${S.ofTf}|${ext?.key ?? ''}|${ext?.at ?? 0}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const bars = fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
    const pip = S.p.pip > 0 ? S.p.pip : sniperPipFor(sym, last.close);
    const r = runBoe(bars, { ...S.p, pip }, { biasTf: S.biasTf, ofTf: S.ofTf, extBias: ext?.bias, extOf: ext?.of });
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

  /** One alert per step reached by the latest biases, on the newest bars (live only); the first run only records. */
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
    for (const B of r.biases.slice(-2)) {
      const id = `${B.tSweep}|${B.dir}|${B.kind}`;
      const side = B.dir === -1 ? 'SELL' : 'BUY';
      const ev: Array<[string, BoeAlert, number, string, BoeTrade | undefined]> = [
        ['bias', B.dir === -1 ? 'BIAS_BEAR' : 'BIAS_BULL', idx(B.tStart), `${tfShort(S.biasTf)} ${B.dir === -1 ? 'bearish' : 'bullish'} bias · IRL ${f(B.irl.bot)}–${f(B.irl.top)} · ERL ${f(B.target)}`, undefined],
      ];
      if (B.shift) ev.push(['shift', 'OF_SHIFT_15M', idx(B.shift.t + S.ofTf), `${tfShort(S.ofTf)} structure shift ${f(B.shift.level)}`, undefined]);
      for (const z of B.zones) {
        ev.push([`zone${z.t}`, 'OF_ZONE_15M', idx(z.tKnown), `${tfShort(S.ofTf)} IRL ${f(z.bot)}–${f(z.top)}${z.kind === 'ob' ? ' (OB)' : ''}`, undefined]);
        if (z.tapI !== undefined) ev.push([`tap${z.t}`, 'PRICE_IN_15M_ZONE', z.tapI, `Price in the ${tfShort(S.ofTf)} IRL ${f(z.bot)}–${f(z.top)} · watch ${tf} for the BPR / MSS`, undefined]);
      }
      for (const T of B.trades) {
        if (T.status === 'skipped') continue;
        const k = `${T.iArm}`;
        ev.push([`entry${k}`, 'ENTRY_1M_CONFIRMED', T.iArm, `${side} ${T.from === 'market' ? 'at market' : 'limit'} ${f(T.entry)} · SL ${f(T.sl)} · TP ${f(T.tp)} · ${T.rr.toFixed(1)}R · ${T.pips.toFixed(1)} pips (${T.model.toUpperCase()})`, T]);
        if (T.iFill !== undefined && T.from !== 'market') ev.push([`fill${k}`, 'FILLED', T.iFill, `${side} filled ${f(T.entry)}`, T]);
        if (T.status === 'closed' && T.iExit !== undefined) ev.push([`exit${k}`, T.how === 'sl' ? 'SL' : 'TP', T.iExit, `${T.how === 'tp' ? 'TP' : T.how === 'sl' ? 'Stop' : 'Timed out'} ${fR(T.r)}`, T]);
        if ((T.status === 'cancelled' || T.status === 'expired' || T.status === 'missed') && T.tExit !== undefined)
          ev.push([`cancel${k}`, 'CANCEL', idx(T.tExit), `${side} limit ${f(T.entry)} cancelled (${T.status === 'missed' ? 'target first' : T.status === 'expired' ? 'not filled in time' : 'IRL disrespected / bias ended'})`, T]);
      }
      if (B.state === 'reached' && B.reachedT !== undefined) ev.push(['neutral', 'NEUTRAL', idx(B.reachedT), B.kind === 'irl-erl' ? `ERL ${f(B.target)} taken · bias neutral` : `${tfShort(S.biasTf)} IRL reached`, undefined]);
      for (const [k, e, at, text, T] of ev) {
        const kk = `${id}|${k}`;
        if (alerted.has(kk)) continue;
        alerted.add(kk);
        if (!live || at < li - 1) continue;
        app.pushEvent({ ts: Date.now(), level: e === 'SL' || e === 'TP' || e === 'NEUTRAL' || e === 'CANCEL' ? 'info' : 'signal', text: `BOE · ${sym} ${tf} · ${text} · ${boeAlertJson(e, B, T, sym, tf, t[at] ?? Date.now())}` });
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
    else drawIdle(g, tr);
  };
  /** Why BOE is not running on this chart (wrong timeframe, too few bars): the checklist says so and the performance
   *  panel stays visible, so the user is never left with nothing on the chart. */
  const idleReason = (): string => {
    const fp = (app.fp?.bars ?? []) as FootprintBar[];
    const barMs = boeBarMs(fp.slice(-202, -1).map((b) => ({ t: b.start })));
    if (!(S.ofTf < S.biasTf)) return `The order-flow timeframe must be below the bias timeframe (settings).`;
    if (barMs > 0 && barMs >= S.ofTf) return `This chart is ${tfShort(barMs)}: BOE enters on a chart below ${tfShort(S.ofTf)}.\nSwitch the chart to 1m (the model's entry timeframe).`;
    return `Waiting for at least 60 closed bars on this chart.`;
  };
  const drawIdle = (g: CanvasRenderingContext2D, tr: ChartTransform) => {
    const top = tr.priceTop ?? 0;
    const reason = idleReason();
    if (S.showPanel) {
      g.save();
      const head = `BOE · ${tfShort(S.biasTf)} → ${tfShort(S.ofTf)} → 1m · NOT RUNNING`;
      const lines = reason.split('\n').map((s, k) => `${k ? '   ' : '○ '}${s}`);
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(500, Math.max(g.measureText(head).width, ...lines.map((s) => g.measureText(s).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      publishRules('BOE scalp', head, lines); // the rules checker goes with its Telegram / WhatsApp alerts
      const { x, y } = panelPos('boeMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, top, h), w, h);
      g.fillStyle = 'rgba(19,23,34,.86)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.fillStyle = '#ffb74d';
      g.fillText(head, x + 8, y + 16);
      g.font = '11px Inter, system-ui, sans-serif';
      g.fillStyle = '#d1d4dc';
      lines.forEach((s, k) => g.fillText(s, x + 8, y + 30 + k * 14, w - 14));
      g.restore();
    }
    drawPerfPanel(g, tr, 'boe', 'BOE', perfStats([]), { visible: () => S.on, empty: reason.includes('\n') ? 'Not running on this timeframe (use 1m)' : reason });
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
  const tag = (g: CanvasRenderingContext2D, txt: string, x: number, y: number, bg: string) => {
    const w = g.measureText(txt).width + 8;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x, y - 10, w, 14, 3);
    g.fill();
    g.fillStyle = '#fff';
    g.fillText(txt, x + 4, y);
  };
  const cross = (g: CanvasRenderingContext2D, x: number, y: number, col: string) => {
    g.strokeStyle = col;
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(x - 4, y - 4);
    g.lineTo(x + 4, y + 4);
    g.moveTo(x + 4, y - 4);
    g.lineTo(x - 4, y + 4);
    g.stroke();
    g.lineWidth = 1;
  };
  /** A zone as in the lesson: a filled box with a dashed midline and its label at the right end. */
  const zoneBox = (g: CanvasRenderingContext2D, tr: ChartTransform, z: BoeZone, x0: number, x1: number, label: string, alpha: number, strong = false) => {
    if (x1 < 0 || x0 > tr.plotRight) return;
    const yT = tr.pToY(z.top);
    const yB = tr.pToY(z.bot);
    const col = z.dir === -1 ? SALMON : MINT;
    const failed = z.failT !== undefined;
    g.fillStyle = rgba(col, (failed ? 0.06 : strong ? 0.32 : 0.18) * alpha);
    g.fillRect(x0, yT, x1 - x0, Math.max(1, yB - yT));
    g.strokeStyle = rgba(col, (failed ? 0.35 : 0.7) * alpha);
    g.setLineDash(failed ? [2, 3] : []);
    g.strokeRect(x0, yT, x1 - x0, Math.max(1, yB - yT));
    g.setLineDash([]);
    hline(g, x0, x1, (yT + yB) / 2, rgba(col, 0.6 * alpha), [3, 3]);
    if (S.showLabels) {
      g.fillStyle = rgba(col, alpha);
      g.font = 'italic 10px Inter, system-ui, sans-serif';
      const txt = `${label}${failed ? ' ✗' : ''}`;
      const w = g.measureText(txt).width;
      g.fillText(txt, Math.max(x0 + 2, x1 - w - 4), (yT + yB) / 2 - 3);
      g.font = '10px Inter, system-ui, sans-serif';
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
    const bTf = tfShort(S.biasTf);
    const oTf = tfShort(S.ofTf);
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    const shown = r.biases.slice(-Math.max(1, S.maxBiases));
    // Bias-TF IRLs: the ones still valid, and those the drawn biases used.
    if (S.showIrl4h) {
      const used = new Set(shown.map((B) => B.irl));
      for (const z of r.irls) {
        if (z.failT !== undefined && !used.has(z)) continue;
        const x1 = z.failT !== undefined ? xT(z.failT + S.biasTf) : right;
        zoneBox(g, tr, z, xT(z.t), x1, `${bTf.toLowerCase()} IRL`, used.has(z) ? 1 : 0.7);
      }
    }
    for (const B of shown) {
      const isCur = B === r.current;
      const fade = isCur ? 1 : 0.55;
      const col = B.dir === 1 ? BULL : BEAR;
      const xEnd = B.tEnd !== undefined ? Math.min(right, xT(B.tEnd) + 4 * step) : right;
      // The bias candle sweep and the targets.
      const xs = xT(B.tSweep + (B.kind === 'irl-erl' ? S.biasTf / 2 : 0));
      const ysw = tr.pToY(B.sweepPrice);
      cross(g, xs, ysw, rgba('#ffd54f', fade));
      if (S.showLabels) tag(g, B.kind === 'irl-erl' ? `${bTf} candle sweep · ${B.dir === -1 ? 'sells' : 'buys'}` : `ERL swept → ${B.dir === -1 ? 'sell' : 'buy'} to the ${bTf} IRL`, xs + 6, ysw + (B.dir === -1 ? -6 : 14), rgba(col, 0.9 * fade));
      if (B.kind === 'irl-erl') {
        const y1 = tr.pToY(B.t1);
        hline(g, xT(B.tSweep), B.t1T !== undefined ? xT(B.t1T) : xEnd, y1, rgba(col, 0.6 * fade), [2, 3]);
        if (S.showLabels) {
          g.fillStyle = rgba(col, fade);
          g.fillText(`prev ${bTf} ${B.dir === -1 ? 'low' : 'high'}${B.t1T !== undefined ? ' ✓' : ''}`, xT(B.tSweep) + 3, y1 + (B.dir === -1 ? 11 : -3));
        }
      }
      const yE = tr.pToY(B.target);
      const xE = B.reachedT !== undefined ? xT(B.reachedT) + half : xEnd;
      hline(g, xT(B.tSweep), xE, yE, rgba(col, 0.9 * fade), [6, 3], 1.5);
      if (S.showLabels) {
        g.fillStyle = rgba(col, fade);
        g.fillText(`$$ ${B.kind === 'irl-erl' ? 'ERL' : `${bTf} IRL`} ${f(B.target)}${B.reachedT !== undefined ? ' ✓ taken' : ''}`, Math.max(xT(B.tSweep) + 3, Math.min(xE - 110, right - 110)), yE + (B.dir === -1 ? 11 : -3));
      }
      if (S.showOf) {
        // Orderflow sweep and structure shift (the broken range as a thin rectangle, as in the lesson), then its IRLs.
        if (B.ofSweep) cross(g, xT(B.ofSweep.t + S.ofTf / 2), tr.pToY(B.ofSweep.price), rgba(col, fade));
        if (B.shift) {
          const y = tr.pToY(B.shift.level);
          const x0 = B.ofSweep ? xT(B.ofSweep.t) : xT(B.shift.t) - 6 * step;
          const x1 = xT(B.shift.t + S.ofTf);
          if (B.ofSweep) {
            const yS = tr.pToY(B.ofSweep.price);
            g.strokeStyle = rgba('#b0bec5', 0.55 * fade);
            g.strokeRect(x0, Math.min(y, yS), Math.max(2, x1 - x0), Math.abs(y - yS));
          }
          hline(g, x0, x1 + 6 * step, y, rgba(col, fade), [], 1.2);
          if (S.showLabels) tag(g, `${oTf} shift`, x1 + 6 * step + 2, y + 4, rgba(col, 0.85 * fade));
        }
        for (const z of B.zones) {
          const x0 = xT(z.t);
          const T = B.trades.find((x) => x.of === z);
          const x1 =
            z.failT !== undefined
              ? xT(z.failT + S.ofTf)
              : T?.iExit !== undefined
                ? xI(T.iExit) + half
                : z.done && z.done !== 'traded' && B.tEnd !== undefined
                  ? xT(B.tEnd)
                  : z.done === 'no-entry' && z.tapI !== undefined
                    ? xI(z.tapI) + 4 * step
                    : B.tEnd !== undefined
                      ? xT(B.tEnd)
                      : right;
          zoneBox(g, tr, z, x0, Math.min(right, Math.max(x0 + 2, x1)), `${oTf}${z.kind === 'ob' ? ' OB' : ''}`, fade, z.tapI !== undefined);
        }
      }
      for (const T of B.trades) {
        if (S.showEntry) {
          // The 1m entry zone (BPR / FVG), darker, from where it formed to the fill.
          const xa = xI(T.zone.i - 2) - half;
          const xb = T.iFill !== undefined ? xI(T.iFill) + half : xI(T.iArm) + 6 * step;
          const yT = tr.pToY(T.zone.top);
          const yB = tr.pToY(T.zone.bot);
          g.fillStyle = rgba(B.dir === -1 ? '#e2553f' : '#1f9e86', 0.5 * fade);
          g.fillRect(xa, yT, Math.max(3, xb - xa), Math.max(1, yB - yT));
          if (S.showLabels) {
            g.fillStyle = rgba('#ffffff', 0.9 * fade);
            g.fillText(T.model === 'bpr' ? 'BPR' : 'FVG', xa + 2, yT - 2);
          }
          if (T.mss) hline(g, xI(T.mss.i) - 10 * step, xI(T.mss.i) + half, tr.pToY(T.mss.level), rgba(col, 0.9 * fade), [2, 2]);
          if (T.sweep) cross(g, xI(T.sweep.i), tr.pToY(T.sweep.price), rgba('#ffd54f', fade));
        }
        if (S.showTrades && T.status !== 'skipped' && !dirFlipped('boe')) {
          const a = xI(T.iFill ?? T.iArm) - half;
          const b = T.iExit !== undefined ? xI(T.iExit) + half : T.status === 'open' || T.status === 'pending' ? Math.min(right, Math.max(xI(li) + step, a + 6 * step)) : a + 4 * step;
          const ye = tr.pToY(T.entry);
          const ys = tr.pToY(T.sl);
          const yt = tr.pToY(T.tp);
          const w = Math.max(6, b - a);
          const faded = T.status === 'expired' || T.status === 'missed' || T.status === 'cancelled';
          g.fillStyle = `rgba(242,54,69,${faded ? 0.07 : 0.22})`;
          g.fillRect(a, Math.min(ye, ys), w, Math.abs(ys - ye));
          g.fillStyle = `rgba(0,188,212,${faded ? 0.07 : 0.24})`;
          g.fillRect(a, Math.min(ye, yt), w, Math.abs(yt - ye));
          hline(g, a, a + w, ye, faded ? 'rgba(160,168,184,.5)' : '#d1d4dc', T.status === 'pending' ? [5, 3] : []);
          if (S.showLabels) {
            const res =
              T.status === 'closed'
                ? `${T.how === 'tp' ? 'TP' : T.how === 'sl' ? 'SL' : 'Time'} ${fR(T.r)} · ${T.pips.toFixed(1)} pips risk`
                : T.status === 'open'
                  ? `${B.dir === 1 ? 'Long' : 'Short'} ${f(T.entry)} · ${T.rr.toFixed(1)}R · ${T.pips.toFixed(1)} pips · open`
                  : T.status === 'pending'
                    ? `${B.dir === 1 ? 'Buy' : 'Sell'} limit ${f(T.entry)} · ${T.rr.toFixed(1)}R · ${T.pips.toFixed(1)} pips`
                    : T.status === 'missed'
                      ? 'Target first (no fill)'
                      : T.status === 'cancelled'
                        ? 'Cancelled'
                        : 'Limit expired';
            tag(g, res, a + w + 4, ye + 4, T.r !== undefined ? (T.r > 0 ? '#1b7a70' : '#a83a38') : 'rgba(40,46,60,.92)');
          }
        }
      }
    }
    g.restore();

    if (S.showPanel) {
      g.save();
      g.font = '11px Inter, system-ui, sans-serif';
      const rows = boeChecklist(r, f, when, tfShort(S.biasTf), tfShort(S.ofTf), tfShort(c.barMs), t[li]);
      const C = r.current;
      const head = `BOE · ${tfShort(S.biasTf)} → ${tfShort(S.ofTf)} → ${tfShort(c.barMs)}${C ? ` · ${C.state === 'active' ? (C.dir === -1 ? 'SELLS' : 'BUYS') : 'NEUTRAL'}` : ''}`;
      const lines = rows.map(([s, ok]) => `${ok ? '✓' : '○'} ${s}`);
      const w = Math.min(500, Math.max(g.measureText(head).width, ...lines.map((s) => g.measureText(s).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      publishRules('BOE scalp', head, lines); // the rules checker goes with its Telegram / WhatsApp alerts
      const { x, y } = panelPos('boeMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, top, h), w, h);
      g.fillStyle = 'rgba(19,23,34,.86)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.fillStyle = !C || C.state !== 'active' ? '#b0bec5' : C.dir === 1 ? BULL : BEAR;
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
    drawPerfPanel(
      g,
      tr,
      'boe',
      'BOE',
      perfStats(r.trades.filter((T) => T.status === 'closed' && T.r !== undefined).map((T) => ({ dir: T.of.dir, r: T.r }))),
      { dir: { bars: app.fp?.bars, t: c.t, trades: () => r.trades.map((x) => dirTrade(x.of.dir, x.iFill, x.entry, x.sl, x.tp, x.iExit, x.how === 'timeout')) }, visible: () => S.on, empty: 'No closed BOE trades yet', extra: [['BIASES · SHIFTS · IRL TAPS', `${st.biases} · ${st.shifts} · ${st.taps}`]] },
    );
  };

  // ── Settings / results window ──
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const num = (k: keyof BoeParams, label: string, hint = '') => `<label class="boe-row"${hint ? ` title="${esc(hint)}"` : ''}><span>${esc(label)}</span><input type="number" step="any" data-boe="p.${k}" value="${p[k]}"></label>`;
    const pchk = (k: keyof BoeParams, label: string, hint = '') => `<label${hint ? ` title="${esc(hint)}"` : ''}><input type="checkbox" data-boe="p.${k}" ${p[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const psel = (k: keyof BoeParams, label: string, opts: Array<[string, string]>) => `<label class="boe-row"><span>${esc(label)}</span><select data-boe="p.${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(p[k]) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    const chk = (k: keyof BoeUi, label: string) => `<label><input type="checkbox" data-boe="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const sel = (k: 'biasTf' | 'ofTf', list: Array<[number, string]>) => `<select data-boe="${k}">${list.map(([v, l]) => `<option value="${v}" ${S[k] === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    const f = (x: number) => (c ? x.toFixed(c.dec) : String(x));
    const bTf = esc(tfShort(S.biasTf));
    const oTf = esc(tfShort(S.ofTf));
    const rows = (c?.r.biases ?? [])
      .slice(-12)
      .reverse()
      .map((B) => {
        const done = B.trades.filter((T) => T.status === 'closed');
        const sum = done.reduce((s, T) => s + (T.r ?? 0), 0);
        return `<tr><td>${esc(when(B.tStart))}</td><td class="${B.dir === 1 ? 'boe-up' : 'boe-dn'}">${B.dir === 1 ? 'Buy' : 'Sell'}${B.kind === 'erl-irl' ? ' (ERL→IRL)' : ''}</td><td>${f(B.irl.bot)}–${f(B.irl.top)}</td><td>${f(B.target)}${B.reachedT ? ' ✓' : ''}</td><td>${B.shift ? '✓' : '–'}</td><td>${B.zones.length}</td><td>${B.zones.filter((z) => z.tapI !== undefined).length}</td><td>${B.trades.filter((T) => T.status !== 'skipped').length}</td><td>${done.length ? fR(sum) : '–'}</td><td>${esc(B.state)}${B.note ? `: ${esc(B.note)}` : ''}</td></tr>`;
      })
      .join('');
    const st = c?.r.stats;
    const html = `<div class="boe-win">
<div class="boe-row"><label><input type="checkbox" data-boe="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-boe="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label></div>
${perfPanelSettingsHtml('boe')}
<div class="boe-row"><button type="button" data-open-scan="boe-scan">🔎 Open the BOE scanner (many assets)</button></div>
<div class="boe-note"><b>B</b>ias · <b>O</b>rderflow · <b>E</b>ntry. Bias: price trades into a ${bTf} IRL (fair value gap) and the ${bTf} candle sweeps the previous candle's high (low) and closes back — targets the previous ${bTf} low (high), then the ERL; once the ERL is taken the bias is neutral and its ${oTf} IRLs stop counting. Orderflow: a ${oTf} liquidity sweep and structure shift leave the ${oTf} IRL to sell (buy) from. Entry: when price is back in that IRL, a balanced price range or a sweep → shift → FVG on this chart; stop beyond the swing, target 1:${p.rr}.</div>
<div class="boe-row"><span>Bias → orderflow</span><span>${sel('biasTf', BOE_BIAS_TFS)} → ${sel('ofTf', BOE_OF_TFS)} → this chart (1m)</span></div>
<div class="boe-h">B · BIAS</div>
${psel('biasMode', 'Bias from', [
  ['irl', `${tfShort(S.biasTf)} IRL reaction (the lesson)`],
  ['bos', `${tfShort(S.biasTf)} market structure (last break of structure)`],
  ['both', 'Both must agree'],
])}
${num('irlMinAtr', 'IRL (FVG) at least (× ATR 14)')}${num('irlMaxAge', 'IRL valid for (bias candles)')}${num('biasPivot', 'Swing length for the ERL / structure (candles each side)')}${num('biasMaxH', 'Bias expires after (hours, 0 = only at the ERL)')}
<div class="boe-row boe-chips">${pchk('biasSweep', 'Candle sweep required', 'The bias candle must trade beyond the previous candle and close back (off: a close back out of the IRL is enough)')}${pchk('irlMid', 'Tap must reach the IRL midline', 'Price must trade to the IRL’s midline (consequent encroachment), not only its near edge')}${pchk('erlToIrl', 'ERL → IRL retrace leg', 'Once the ERL is taken, trade the retrace toward the opposite IRL')}${pchk('erlIrlFvg', 'Retrace leg: its 15m FVGs count', 'The lesson: after the ERL, look for bullish (bearish) 15m FVGs of the push toward the IRL — no new structure shift needed')}${pchk('irlTapBias', 'IRL tapped → look for the IRL → ERL move again', 'When the retrace reaches its IRL, a new sell (buy) idea starts at once; entries still need the 15m sweep + shift')}</div>
<div class="boe-h">O · ORDERFLOW</div>
${num('ofPivot', 'Swing length (candles each side)')}${num('ofMinAtr', 'IRL (FVG) at least (× ATR 14)')}${num('ofMaxZones', 'IRLs kept at once (stacked)')}
<div class="boe-row boe-chips">${pchk('ofSweep', 'Liquidity sweep before the shift')}</div>
<div class="boe-h">E · ENTRY (this chart)</div>
${psel('entryModel', 'Confirmation', [
  ['both', 'BPR or sweep → MSS → FVG'],
  ['bpr', 'Balanced price range only'],
  ['mss', 'Sweep → MSS (CHoCH) → FVG only'],
])}
<div class="boe-row boe-chips">${pchk('mssSweep', 'MSS needs a 1m sweep first', 'The lesson: “price swept liquidity, shifted structure, then the expansion left an FVG”')}${pchk('chochAfterTap', 'CHoCH swing formed inside the retrace', 'The 1m swing the shift closes through must have formed after price entered the IRL')}${pchk('fvgInZone', `FVG / BPR within the ${tfShort(S.ofTf)} IRL`, 'The entry zone must overlap the order-flow IRL')}</div>
${psel('entryAt', 'Entry', [
  ['edge', 'limit at the near edge'],
  ['mid', 'limit at the middle'],
  ['market', 'at market on the confirmation close'],
])}${num('ltfPivot', 'Swing length (bars each side)')}${num('entryWindow', 'Confirmation within (bars of the tap)')}${num('entryBars', 'Limit valid for (bars)')}
${psel('slMode', 'Stop', [
  ['swing', 'beyond the swing high / low (the lesson)'],
  ['zone', `beyond the ${tfShort(S.ofTf)} IRL`],
  ['irl', `beyond the ${tfShort(S.biasTf)} IRL`],
])}${num('slBufPips', 'Stop buffer (pips)')}${num('pip', 'Pip size (0 = auto)')}
${psel('tpMode', 'Target', [
  ['rr', 'fixed reward : risk (the lesson: 1:2)'],
  ['swing', `the ${tfShort(S.ofTf)} swing low / high (sell / buy-side liquidity)`],
  ['t1', `previous ${tfShort(S.biasTf)} low / high`],
  ['erl', 'the ERL'],
  ['irl', `the next opposite ${tfShort(S.biasTf)} IRL`],
])}${num('rr', 'Reward : risk (fixed target)')}${num('minRR', 'Minimum reward : risk (level targets)')}${num('partialR', 'Partial at (R, 0 = off)')}${num('partialPct', 'Partial size (%)')}${num('maxHold', 'Max bars in trade')}
${psel('session', 'Sessions', [
  ['all', 'All hours'],
  ['ldnny', 'London + New York'],
  ['ldn', 'London only'],
  ['ny', 'New York only'],
])}${num('ldnStart', 'London from (UK hour)')}${num('ldnEnd', 'London to (UK hour)')}${num('nyStart', 'New York from (UK hour)')}${num('nyEnd', 'New York to (UK hour)')}
${psel('dirs', 'Direction', [
  ['both', 'Buys and sells'],
  ['short', 'Sells only'],
  ['long', 'Buys only'],
])}${num('spreadPips', 'Spread + commission (pips per trade, 0 = gross)')}
<div class="boe-h">DISPLAY</div>
<div class="boe-row boe-chips">${chk('showIrl4h', `${tfShort(S.biasTf)} IRLs`)}${chk('showOf', `${tfShort(S.ofTf)} shift / IRLs`)}${chk('showEntry', 'Entry zones')}${chk('showTrades', 'Trades')}${chk('showPanel', 'Checklist')}${chk('showLabels', 'Labels')}</div>
<label class="boe-row"><span>Biases drawn</span><input type="number" step="1" data-boe="maxBiases" value="${S.maxBiases}"></label>
${
  c && st
    ? `<div class="boe-h">RESULTS · ${c.t.length} bars · ${bTf} → ${oTf} → ${esc(tfShort(c.barMs))}</div>
<div class="boe-grid"><span>Biases</span><b>${st.biases}</b><span>Shifts</span><b>${st.shifts}</b><span>IRLs</span><b>${st.zones}</b><span>Taps</span><b>${st.taps}</b><span>Trades</span><b>${st.trades}</b><span>Win</span><b>${st.trades ? `${st.winRate.toFixed(0)}%` : '–'}</b><span>Total</span><b>${st.trades ? fR(st.totalR) : '–'}</b></div>
<table class="boe-t"><tr><th>Bias</th><th>Side</th><th>${bTf} IRL</th><th>Target</th><th>Shift</th><th>IRLs</th><th>Taps</th><th>Trades</th><th>R</th><th>State</th></tr>${rows}</table>`
    : `<div class="boe-note">${S.on ? `Needs a chart timeframe below ${oTf} (1m is the model's) with at least 60 closed bars.` : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="boe-note">Each step uses only closed candles of its timeframe (the ${bTf} and ${oTf} history is loaded from the venue), so nothing repaints. One trade per ${oTf} IRL, one at a time; a bar touching the stop and the target counts the stop. Results are gross (no spread). Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.boe;
    if (!k) return;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof BoeParams;
      const def = BOE_DEFAULTS[pk];
      const P = S.p as unknown as Record<string, unknown>;
      if (typeof def === 'boolean') P[pk] = el.checked;
      else if (typeof def === 'string') P[pk] = el.value;
      else {
        const v = Number(el.value);
        if (!(Number.isFinite(v) && v >= 0)) return;
        if (['biasPivot', 'ofPivot', 'ltfPivot', 'entryWindow', 'entryBars', 'ofMaxZones', 'maxHold', 'irlMaxAge'].includes(pk) && v < 1) return;
        if (['ldnStart', 'ldnEnd', 'nyStart', 'nyEnd'].includes(pk) && v > 24) return;
        if (pk === 'partialPct' && v > 100) return;
        if (pk === 'rr' && v <= 0) return;
        P[pk] = v;
      }
    } else if (k === 'biasTf' || k === 'ofTf') S[k] = Number(el.value);
    else if (k === 'maxBiases') {
      const v = Math.floor(Number(el.value));
      if (!(v >= 1)) return;
      S.maxBiases = v;
    } else if (el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    save();
    cache = undefined;
    alerted = new Set();
    btn?.classList.toggle('boe-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('boe-style')) {
    const stl = document.createElement('style');
    stl.id = 'boe-style';
    stl.textContent = `.boe-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:380px;max-width:760px}
.boe-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.boe-row input[type=number]{width:90px}
.boe-chips{justify-content:flex-start}
.boe-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.boe-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.boe-grid{display:grid;grid-template-columns:repeat(14,auto);gap:2px 8px}.boe-grid span{color:var(--muted,#8a93a6)}
.boe-t{border-collapse:collapse;width:100%;font-size:11px}
.boe-t th,.boe-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.boe-t th:first-child,.boe-t td:first-child{text-align:left}
.boe-up{color:#26a69a}.boe-dn{color:#ef5350}
.boe-on{background:#5c6bc0 !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'boe',
        title: 'BOE scalping model — Bias 4H · Orderflow 15m · Entry 1m',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'boe' } }));

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="boeBtn" title="BOE 4H/15m/1m scalping model (use a 1m chart). Right-click: settings."><span>🎯</span>BOE</button></div>' +
      '<div class="rcap">BOE scalp</div>';
    pane.append(group);
    btn = group.querySelector('#boeBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('boe-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('boe-on', S.on);
  }
  registerPerfPanel('boe', { label: 'BOE', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('boe', {
    label: 'BOE scalping model',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('boe-on');
      app.dirty = true;
      render();
    },
  });
}
