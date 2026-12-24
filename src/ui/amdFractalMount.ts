/**
 * AMD Fractal / Power of 3 on the chart: Indicators & Strategies → AMD Fractal. Engine: src/indicators/amdFractal.ts.
 * Like the Pack 17 explainer ("4 × 15 min = 1H"): each recent higher-timeframe candle drawn over its own chart bars —
 * dashed High / Open / Low lines, its lower-timeframe segments (#1 … #4, peach bearish / mint bullish) with the red
 * price path through each segment and the manipulation extreme, its class (Bullish / Bearish PO3, No AMD) — and the
 * forming candle projected to the right of the last bar with its live phase ("AMD of the candle"). Power-of-3 trades as
 * entry / exit boxes: the signal bar (▲ / ▼), the risk box entry → stop, the reward box entry → target (or → the exit
 * price when the trade exits at the candle close), the exit (●) with the result in R. Shared performance panel,
 * settings / results window, alerts (live only). Signals only.
 */
import type { OrderflowApp } from '../app';
import { CANDLE_TIMEFRAMES, TIMEFRAMES, tfBucketStart, tfDivides } from '../core/timeframes';
import type { FootprintBar } from '../core/types';
import { AF_CLASS_NAMES, AF_PAIRS, AF_PHASE_NAMES, AfBar, AfCandle, AfParams, AfResult, afLabel, AMD_FRACTAL_DEFAULTS, AmdFractalAlert, amdFractalAlertJson, runAmdFractal } from '../indicators/amdFractal';
import { perfStats, PerfTrade } from '../indicators/perfStats';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.amdFractal.v1';
export interface AmdFractalUi {
  on: boolean;
  alerts: boolean;
  /** Index into AF_PAIRS; AF_PAIRS.length = the custom pairing below. */
  pair: number;
  /** Custom pairing: segment (lower) and candle (higher) timeframe, ms. */
  custom: { ltf: number; htf: number };
  showSegs: boolean;
  showPath: boolean;
  showLevels: boolean;
  showProjected: boolean;
  showTrades: boolean;
  showLabels: boolean;
  /** Which finished candles are drawn, by class. */
  showBull: boolean;
  showBear: boolean;
  showNone: boolean;
  /** Higher-timeframe candles drawn with their segments. */
  history: number;
  /** Projected candle offset, bars right of the last bar. */
  offset: number;
  p: AfParams;
}
const DEF: AmdFractalUi = {
  on: false,
  alerts: true,
  pair: 0,
  custom: { ltf: 30 * 60_000, htf: 2 * 3_600_000 },
  showSegs: true,
  showPath: true,
  showLevels: true,
  showProjected: true,
  showTrades: true,
  showLabels: true,
  showBull: true,
  showBear: true,
  showNone: true,
  history: 6,
  offset: 6,
  p: { ...AMD_FRACTAL_DEFAULTS },
};

const PEACH = '#f9dcc0';
const PEACH_B = '#b5733c';
const MINT = '#d6ebe3';
const MINT_B = '#2e7d5b';
const PATH = '#e0524f';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');
const tfOf = (ms: number) =>
  TIMEFRAMES.find(([v]) => v === ms)?.[1].replace(/h$/, 'H') ??
  (ms >= 7 * 86_400_000 ? '1W' : ms >= 86_400_000 ? `${Math.round(ms / 86_400_000)}D` : ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)}H` : `${Math.round(ms / 60_000)}m`);
/** Segment / candle timeframes offered for the custom pairing. */
const CUSTOM_TFS = CANDLE_TIMEFRAMES;
const HOW: Record<string, string> = { tp: 'TP', sl: 'SL', time: 'Close' };

export function loadAmdFractalUi(): AmdFractalUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<AmdFractalUi>;
    const ui = { ...DEF, ...raw, custom: { ...DEF.custom, ...(raw.custom ?? {}) }, p: { ...AMD_FRACTAL_DEFAULTS, ...(raw.p ?? {}) } };
    if (!(ui.pair >= 0 && ui.pair <= AF_PAIRS.length)) ui.pair = 0;
    return ui;
  } catch {
    return { ...DEF, custom: { ...DEF.custom }, p: { ...AMD_FRACTAL_DEFAULTS } };
  }
}
/** The window's defaults (what loadAmdFractalUi merges the saved settings over). */
export const amdFractalUiDefaults = (): AmdFractalUi => ({ ...DEF, custom: { ...DEF.custom }, p: { ...AMD_FRACTAL_DEFAULTS } });
export const afIsCustom = (ui: AmdFractalUi): boolean => ui.pair === AF_PAIRS.length;
/** [ltf, htf] of the saved pairing (preset or custom). */
export const afPairOf = (ui: AmdFractalUi): [number, number] => (afIsCustom(ui) ? [ui.custom.ltf, ui.custom.htf] : [AF_PAIRS[ui.pair][0], AF_PAIRS[ui.pair][1]]);
/** "15m → 1H"; custom pairings say so. */
export const afPairLabel = (ui: AmdFractalUi): string => {
  const [l, h] = afPairOf(ui);
  return afIsCustom(ui) ? `${tfOf(l)} → ${tfOf(h)} (custom)` : AF_PAIRS[ui.pair][2];
};
/** Why a pairing cannot run, or '' when it can: the candle must be a whole number of segments (at least 2). */
export function afPairProblem(ltf: number, htf: number): string {
  if (!(htf > ltf)) return 'the candle timeframe must be larger than the segment timeframe';
  if (!tfDivides(ltf, htf)) return `${tfOf(htf)} is not a whole number of ${tfOf(ltf)} segments`;
  return '';
}

export function amdFractalPerfTrades(candles: readonly AfCandle[]): PerfTrade[] {
  return candles.filter((c) => c.trade?.status === 'closed' && c.trade.r !== undefined).map((c) => ({ dir: c.trade!.dir, r: c.trade!.r, t: c.t }));
}

export function mountAmdFractal(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = loadAmdFractalUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  interface Run {
    key: string;
    b: AfBar[];
    r: AfResult;
    barMs: number;
    dec: number;
  }
  let cache: Run | undefined;
  let alerted = new Map<number, Set<string>>();
  // The Report tab's ⚙ Inputs rewrote the saved settings: reload them and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadAmdFractalUi());
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('af-on', S.on);
    app.dirty = true;
    render();
  });
  let why = '';

  const result = (): Run | undefined => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-5000);
    if (fp.length < 30) {
      why = 'Needs at least 30 closed bars.';
      return undefined;
    }
    const [ltf, htf] = afPairOf(S);
    const bad = afPairProblem(ltf, htf);
    if (bad) {
      why = `Custom pairing: ${bad} — pick other timeframes.`;
      return undefined;
    }
    const last = fp[fp.length - 1];
    const barMs = fp[fp.length - 1].start - fp[fp.length - 2].start;
    if (!(barMs > 0 && barMs <= ltf && tfDivides(barMs, ltf))) {
      why = `Needs a chart timeframe of ${tfOf(ltf)} or lower that divides ${tfOf(ltf)} (the ${afPairLabel(S)} pairing) — change the chart timeframe or the pairing.`;
      return undefined;
    }
    why = '';
    const sym = app.feed?.symbol ?? '';
    const key = `${JSON.stringify(S.p)}|${S.pair}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const b = fp.map((x) => ({ t: x.start, o: x.open, h: x.high, l: x.low, c: x.close }));
    const r = runAmdFractal(b, ltf, htf, S.p, barMs);
    let dec = 0;
    for (const x of fp.slice(-200)) {
      const s = String(+x.close.toFixed(5));
      dec = Math.max(dec, s.includes('.') ? s.length - s.indexOf('.') - 1 : 0);
    }
    const prev = cache;
    cache = { key, b, r, barMs, dec: Math.min(5, dec) };
    fireAlerts(cache, !prev);
    queueMicrotask(render);
    return cache;
  };

  /** Alerts on the newest candles (live only); the first run only records what is already there. */
  const fireAlerts = (c: Run, first: boolean) => {
    const sym = app.feed?.symbol ?? '';
    const live = !first && S.alerts && !app.replaying && app.status.state === 'live';
    const tf = tfOf(c.barMs);
    const htf = tfOf(c.r.htf);
    const f = (x: number) => x.toFixed(c.dec);
    for (const k of c.r.candles.slice(-3)) {
      const seen = alerted.get(k.t) ?? new Set<string>();
      alerted.set(k.t, seen);
      const T = k.trade;
      const evs: Array<[AmdFractalAlert, string]> = [['HTF_OPEN', `${htf} open ${f(k.o)}`]];
      if (k.iMan !== undefined)
        evs.push(k.phases.includes('MD') ? ['MANIPULATION_DOWN', `Manipulation ↓ below the ${htf} open ${f(k.o)} · low ${f(k.l)}`] : ['MANIPULATION_UP', `Manipulation ↑ above the ${htf} open ${f(k.o)} · high ${f(k.h)}`]);
      if (k.iDis !== undefined) evs.push(k.phases.includes('DU') ? ['DISTRIBUTION_UP', `Distribution ↑ · the ${htf} candle turns bullish`] : ['DISTRIBUTION_DOWN', `Distribution ↓ · the ${htf} candle turns bearish`]);
      if (T) {
        const side = T.dir === 1 ? 'BUY' : 'SELL';
        evs.push([T.dir === 1 ? 'PO3_LONG' : 'PO3_SHORT', `${side}${T.iFill === T.iSig ? '' : ' limit'} ${f(T.entry)} · SL ${f(T.sl)} · ${T.tp !== undefined ? `TP ${f(T.tp)} · ${(T.rr ?? 0).toFixed(2)}R` : `exit at the ${htf} close`}`]);
        if (T.iFill !== undefined && T.iFill !== T.iSig) evs.push(['PO3_FILLED', `${side} filled ${f(T.entry)}`]);
        if (T.status === 'closed') evs.push(['PO3_EXIT', `${HOW[T.how ?? ''] ?? 'Exit'} ${f(T.exit ?? NaN)} · ${fR(T.r)}`]);
      }
      if (k.complete) evs.push(['HTF_CLOSE_SUMMARY', `${htf} closed: ${afLabel(k)} · O ${f(k.o)} H ${f(k.h)} L ${f(k.l)} C ${f(k.c)}`]);
      for (const [ev, text] of evs) {
        if (seen.has(ev)) continue;
        seen.add(ev);
        if (!live) continue;
        app.pushEvent({
          ts: Date.now(),
          level: ev === 'PO3_LONG' || ev === 'PO3_SHORT' || ev === 'PO3_FILLED' ? 'signal' : 'info',
          text: `AMD Fractal · ${sym} ${tf} · ${text} · ${amdFractalAlertJson(ev, k, sym, tf, htf, Date.now())}`,
        });
      }
    }
    if (alerted.size > 50) alerted = new Map([...alerted].slice(-20));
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
  const tag = (g: CanvasRenderingContext2D, txt: string, x: number, y: number, bg: string) => {
    const w = g.measureText(txt).width + 8;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x, y - 10, w, 14, 3);
    g.fill();
    g.fillStyle = '#fff';
    g.fillText(txt, x + 4, y);
  };
  const tri = (g: CanvasRenderingContext2D, x: number, y: number, up: boolean, col: string) => {
    g.fillStyle = col;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x - 5, y + (up ? 8 : -8));
    g.lineTo(x + 5, y + (up ? 8 : -8));
    g.closePath();
    g.fill();
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: Run) => {
    const { b: bars, r } = c;
    const top = tr.priceTop ?? 0;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const step = Math.max(4, tr.barW ?? 8);
    const li = bars.length - 1;
    const right = tr.plotRight;
    const xI = (i: number) => tr.tsToX(bars[Math.min(i, li)].t);
    const f = (x: number) => x.toFixed(c.dec);
    const htfName = tfOf(r.htf);
    const ltfName = tfOf(r.ltf);
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';

    for (const k of r.candles.slice(-Math.max(1, S.history))) {
      if (k.complete && k.cls && !(k.cls === 'bull' ? S.showBull : k.cls === 'bear' ? S.showBear : S.showNone)) continue;
      const x0 = xI(k.i0) - half;
      const x1 = k.complete ? xI(k.i1) + half : Math.max(xI(k.i1) + half, Math.min(right, tr.tsToX(k.tEnd) - half));
      if (x1 < 0 || x0 > right) continue;
      const warm = Number.isFinite(k.atr);
      if (S.showLevels) {
        hline(g, x0, x1, tr.pToY(k.h), 'rgba(150,156,170,.75)', [4, 3]);
        hline(g, x0, x1, tr.pToY(k.l), 'rgba(150,156,170,.75)', [4, 3]);
        hline(g, x0, x1, tr.pToY(k.o), 'rgba(150,156,170,.45)', [1, 3]);
        if (S.showLabels) {
          g.fillStyle = 'rgba(150,156,170,.9)';
          g.fillText(`${htfName} high`, x0 + 2, tr.pToY(k.h) - 3);
          g.fillText(`${htfName} low`, x0 + 2, tr.pToY(k.l) + 11);
          g.fillText('open', x0 + 2, tr.pToY(k.o) - 3);
        }
      }
      if (S.showSegs) {
        for (const s of k.segs) {
          const a = xI(s.i0) - half + 1;
          const bx = xI(s.i1) + half - 1;
          const up = s.c >= s.o;
          const yT = tr.pToY(s.h);
          const yB = tr.pToY(s.l);
          g.fillStyle = rgba(up ? MINT : PEACH, 0.14);
          g.fillRect(a, yT, bx - a, Math.max(1, yB - yT));
          g.strokeStyle = rgba(up ? MINT_B : PEACH_B, 0.6);
          g.strokeRect(a, yT, bx - a, Math.max(1, yB - yT));
          if (S.showLabels && bx - a > 18) {
            g.fillStyle = rgba(up ? MINT_B : PEACH_B, 0.95);
            g.fillText(`#${s.n}`, a + 2, yB + 10);
          }
        }
      }
      if (S.showPath) {
        g.strokeStyle = rgba(PATH, 0.85);
        g.lineWidth = 1.2;
        g.beginPath();
        let started = false;
        for (const s of k.segs) {
          const hiFirst = s.iH < s.iL || (s.iH === s.iL && s.c < s.o);
          const mid: Array<[number, number]> = hiFirst
            ? [
                [xI(s.iH), s.h],
                [xI(s.iL), s.l],
              ]
            : [
                [xI(s.iL), s.l],
                [xI(s.iH), s.h],
              ];
          for (const [x, p] of [[xI(s.i0) - half, s.o] as [number, number], ...mid, [xI(s.i1) + half, s.c] as [number, number]]) {
            if (!started) {
              g.moveTo(x, tr.pToY(p));
              started = true;
            } else g.lineTo(x, tr.pToY(p));
          }
        }
        g.stroke();
        g.lineWidth = 1;
        // The manipulation extreme (the candle's low for a manipulation down, high for up).
        if (warm && k.iMan !== undefined) {
          const dn = k.phases.includes('MD');
          g.fillStyle = PATH;
          g.beginPath();
          g.arc(xI(dn ? k.iL : k.iH), tr.pToY(dn ? k.l : k.h), 3.5, 0, Math.PI * 2);
          g.fill();
        }
      }
      if (S.showLabels && warm) {
        const txt = k.complete ? afLabel(k) : `${AF_PHASE_NAMES[k.phase]} · ${ltfName} #${k.segs.length}`;
        const col = k.complete ? (k.cls === 'bull' ? '#1b7a5a' : k.cls === 'bear' ? '#b23c3a' : 'rgba(110,118,134,.9)') : 'rgba(40,46,60,.92)';
        tag(g, txt, x0, tr.pToY(k.l) + 26, col);
      }
    }

    // Entry / exit boxes.
    if (S.showTrades && !dirFlipped('amd-fractal')) {
      const hold = Math.max(1, Math.round(S.p.hold));
      const list = r.candles.slice(-Math.max(S.history, 12));
      for (const k of list) {
        const T = k.trade;
        if (!T) continue;
        const long = T.dir === 1;
        const a = xI(T.iFill ?? T.iSig) - half;
        const endTs = r.candles[r.candles.indexOf(k) + hold - 1]?.tEnd ?? k.t + hold * r.htf;
        const bx = T.iExit !== undefined ? xI(T.iExit) + half : T.status === 'expired' ? xI(k.i1) + half : Math.min(right, Math.max(xI(li) + step, tr.tsToX(endTs) - half));
        if (bx < 0 || a > right) continue;
        const w = Math.max(6, bx - a);
        const ye = tr.pToY(T.entry);
        const ys = tr.pToY(T.sl);
        const faded = T.status === 'expired';
        g.fillStyle = `rgba(242,54,69,${faded ? 0.06 : 0.2})`;
        g.fillRect(a, Math.min(ye, ys), w, Math.abs(ys - ye));
        g.strokeStyle = `rgba(242,54,69,${faded ? 0.2 : 0.65})`;
        g.strokeRect(a, Math.min(ye, ys), w, Math.abs(ys - ye));
        const goal = T.tp ?? (T.exit !== undefined && (T.exit - T.entry) * T.dir > 0 ? T.exit : undefined);
        if (goal !== undefined) {
          const yt = tr.pToY(goal);
          g.fillStyle = `rgba(8,153,129,${faded ? 0.06 : 0.2})`;
          g.fillRect(a, Math.min(ye, yt), w, Math.abs(yt - ye));
          g.strokeStyle = `rgba(8,153,129,${faded ? 0.2 : 0.65})`;
          g.strokeRect(a, Math.min(ye, yt), w, Math.abs(yt - ye));
        }
        hline(g, a, a + w, ye, faded ? 'rgba(160,168,184,.5)' : '#d1d4dc', T.status === 'pending' || faded ? [5, 3] : [], 1.5);
        const sb = bars[T.iSig];
        tri(g, xI(T.iSig), long ? tr.pToY(sb.l) + 4 : tr.pToY(sb.h) - 4, long, long ? '#26a69a' : '#ef5350');
        if (T.iExit !== undefined && T.exit !== undefined) {
          g.fillStyle = (T.r ?? 0) > 0 ? '#26a69a' : (T.r ?? 0) < 0 ? '#ef5350' : '#9aa0ad';
          g.beginPath();
          g.arc(xI(T.iExit), tr.pToY(T.exit), 4, 0, Math.PI * 2);
          g.fill();
          g.strokeStyle = '#fff';
          g.stroke();
        }
        if (S.showLabels) {
          const res =
            T.status === 'closed'
              ? `${HOW[T.how ?? '']} ${f(T.exit!)} · ${fR(T.r)}`
              : T.status === 'open'
                ? `open · exit by the ${htfName} close`
                : T.status === 'pending'
                  ? 'limit waiting'
                  : 'limit expired';
          tag(g, `${long ? 'Long' : 'Short'} ${f(T.entry)} · ${res}`, Math.min(a + w + 4, right - 190), ye + 4, T.r !== undefined ? (T.r > 0 ? '#1b7a70' : T.r < 0 ? '#a83a38' : 'rgba(40,46,60,.92)') : 'rgba(40,46,60,.92)');
          g.fillStyle = 'rgba(242,54,69,.95)';
          g.fillText(`SL ${f(T.sl)}`, a + 2, long ? Math.max(ye, ys) - 3 : Math.min(ye, ys) + 10);
          if (T.tp !== undefined) {
            const yt = tr.pToY(T.tp);
            g.fillStyle = 'rgba(8,153,129,.95)';
            g.fillText(`TP ${f(T.tp)}${T.rr !== undefined ? ` · ${T.rr.toFixed(1)}R` : ''}`, a + 2, long ? Math.min(ye, yt) + 10 : Math.max(ye, yt) - 3);
          }
        }
      }
    }
    g.restore();

    if (S.showProjected) drawProjected(g, tr, c, half, step);

    const st = r.stats;
    drawPerfPanel(g, tr, 'amd-fractal', `AMD Fractal ${afPairLabel(S)}`, perfStats(amdFractalPerfTrades(r.candles)), {
      dir: { bars: app.fp?.bars, t: c.b, trades: () => r.candles.map((k) => k.trade && dirTrade(k.trade.dir, k.trade.iFill, k.trade.entry, k.trade.sl, k.trade.tp, k.trade.iExit, k.trade.how === 'time')) },
      visible: () => S.on,
      empty: 'No closed PO3 trades yet',
      extra: [
        ['BULL · BEAR PO3', `${st.bullPct.toFixed(0)} % · ${st.bearPct.toFixed(0)} %`],
        ['MANIP. SEGMENT · HELD', st.avgManSeg ? `#${st.avgManSeg.toFixed(1)} · ${st.heldPct.toFixed(0)} %` : '–'],
      ],
    });
  };

  /** The forming higher-timeframe candle (closed bars + the live bar) to the right of the last bar, like the video. */
  const drawProjected = (g: CanvasRenderingContext2D, tr: ChartTransform, c: Run, half: number, step: number) => {
    const { r } = c;
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const forming = all[all.length - 1];
    if (!forming) return;
    const htfName = tfOf(r.htf);
    const last = r.candles.at(-1);
    const k = last && !last.complete && forming.start < last.tEnd ? last : undefined;
    let o = forming.open;
    let h = forming.high;
    let l = forming.low;
    let phase = 'Accumulation';
    let segN = 1;
    if (k) {
      o = k.o;
      h = Math.max(k.h, forming.high);
      l = Math.min(k.l, forming.low);
      phase = Number.isFinite(k.atr) ? AF_PHASE_NAMES[k.phase] : 'Warming up';
      segN = k.segs.length + (tfBucketStart(forming.start, r.ltf) !== k.segs[k.segs.length - 1].t ? 1 : 0);
    }
    const cl = forming.close;
    const right = tr.plotRight;
    const xL = tr.tsToX(forming.start) + half + S.offset * step;
    const w = Math.max(14, step * 3);
    if (xL + w > right - 4) return;
    const xR = xL + w;
    const xm = xL + w / 2;
    const up = cl >= o;
    const yO = tr.pToY(o);
    const yC = tr.pToY(cl);
    const yH = tr.pToY(h);
    const yLo = tr.pToY(l);
    const xStart = k ? tr.tsToX(c.b[k.i0].t) - half : tr.tsToX(forming.start) - half;
    g.save();
    g.beginPath();
    g.rect(0, tr.priceTop ?? 0, right, tr.priceBottom - (tr.priceTop ?? 0));
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    // Right-side labels, pushed apart so close levels stay readable.
    const lab = (
      [
        [yH, 'High'],
        [yO, 'Open'],
        [yC, 'Close'],
        [yLo, 'Low'],
      ] as Array<[number, string]>
    )
      .map(([y, name]) => ({ y, name, ty: y + 3 }))
      .sort((a, b) => a.y - b.y);
    for (let i = 1; i < lab.length; i++) lab[i].ty = Math.max(lab[i].ty, lab[i - 1].ty + 10);
    for (const { y, name, ty } of lab) {
      hline(g, xStart, xL, y, name === 'Close' ? 'rgba(150,156,170,.45)' : 'rgba(150,156,170,.8)', [4, 3]);
      g.fillStyle = 'rgba(150,156,170,.95)';
      g.fillText(name, xR + 4, ty);
    }
    g.strokeStyle = up ? MINT_B : PEACH_B;
    g.beginPath();
    g.moveTo(xm, yH);
    g.lineTo(xm, yLo);
    g.stroke();
    const yT = Math.min(yO, yC);
    const bh = Math.max(2, Math.abs(yC - yO));
    g.fillStyle = up ? MINT : PEACH;
    g.fillRect(xL, yT, w, bh);
    g.strokeRect(xL, yT, w, bh);
    g.fillStyle = bh >= 12 ? (up ? MINT_B : PEACH_B) : 'rgba(150,156,170,.95)';
    g.fillText(htfName, xm - g.measureText(htfName).width / 2, bh >= 12 ? yT + bh / 2 + 4 : yH - 4);
    if (S.showLabels) {
      const xT = Math.max(0, xL - 20);
      g.fillStyle = 'rgba(150,156,170,.95)';
      g.fillText('AMD of the candle', xT, yLo + 16);
      g.font = 'bold 12px Inter, system-ui, sans-serif';
      g.fillStyle = phase.startsWith('Distribution') ? (phase.endsWith('↑') ? '#26a69a' : '#ef5350') : phase.startsWith('Manipulation') ? PATH : '#d1d4dc';
      g.fillText(phase, xT, yLo + 31);
      g.font = '10px Inter, system-ui, sans-serif';
      g.fillStyle = 'rgba(150,156,170,.95)';
      g.fillText(`${tfOf(r.ltf)} #${segN} of ${Math.round(r.htf / r.ltf)}`, xT, yLo + 44);
    }
    g.restore();
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const num = (k: keyof AfParams, label: string) => `<label class="af-row"><span>${esc(label)}</span><input type="number" step="any" data-af="p.${k}" value="${p[k]}"></label>`;
    const chk = (k: string, label: string, v: boolean) => `<label><input type="checkbox" data-af="${k}" ${v ? 'checked' : ''}> ${esc(label)}</label>`;
    const sel = (k: string, cur: string, opts: Array<[string, string]>) => `<select data-af="${k}">${opts.map(([v, l]) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const f = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? '–' : c ? x.toFixed(c.dec) : String(x));
    const rows = (c?.r.candles ?? [])
      .filter((k) => Number.isFinite(k.atr))
      .slice(-16)
      .reverse()
      .map((k) => {
        const T = k.trade;
        const res = !T
          ? k.skip
            ? `No trade: ${k.skip}`
            : '–'
          : T.status === 'closed'
            ? `${HOW[T.how ?? '']} ${f(T.exit)} · ${fR(T.r)}`
            : T.status === 'open'
              ? 'In trade'
              : T.status === 'pending'
                ? 'Limit waiting'
                : 'Limit expired';
        const cls = k.complete ? AF_CLASS_NAMES[k.cls ?? 'none'] : `${AF_PHASE_NAMES[k.phase]} (forming)`;
        const tone = k.cls === 'bull' || (!k.complete && k.phase === 'DU') ? 'af-up' : k.cls === 'bear' || (!k.complete && k.phase === 'DD') ? 'af-dn' : '';
        return `<tr><td>${new Date(k.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>${f(k.o)} / ${f(k.h)} / ${f(k.l)} / ${f(k.c)}</td><td class="${tone}">${esc(cls)}</td><td>${k.manSeg ? `#${k.manSeg}` : '–'}</td><td>${T ? `${T.dir === 1 ? 'Long' : 'Short'} ${f(T.entry)} · SL ${f(T.sl)} · ${T.tp !== undefined ? `TP ${f(T.tp)}` : 'exit at close'}` : '–'}</td><td>${esc(res)}</td></tr>`;
      })
      .join('');
    const st = c?.r.stats;
    const html = `<div class="af-win">
<div class="af-row"><label><input type="checkbox" data-af="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-af="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label></div>
${perfPanelSettingsHtml('amd-fractal')}
<div class="af-row"><button type="button" data-open-scan="amd-fractal-scan">🔎 Open the AMD Fractal scanner (many assets)</button></div>
<div class="af-note">Fractal: every higher-timeframe candle is built from lower-timeframe candles (4 × 15m = 1H). They accumulate near the open, manipulate against the true direction (the sweep that makes the candle's low / high), then distribute the other way. Entry: the first close back through the open after the manipulation; stop beyond the manipulation extreme; target an extension of the sweep or the previous candle's high / low; exit by the candle close.</div>
<label class="af-row"><span>Pairing (segments → candle)</span>${sel('pair', String(S.pair), [...AF_PAIRS.map(([, , l], i): [string, string] => [String(i), l]), [String(AF_PAIRS.length), 'Custom…']])}</label>
${
  afIsCustom(S)
    ? `<label class="af-row"><span>Segment timeframe (the small candles)</span>${sel('cltf', String(S.custom.ltf), CUSTOM_TFS.map(([v, l]): [string, string] => [String(v), l]))}</label>
<label class="af-row"><span>Candle timeframe (the big candle)</span>${sel('chtf', String(S.custom.htf), CUSTOM_TFS.map(([v, l]): [string, string] => [String(v), l]))}</label>
<div class="af-note">${(() => {
        const bad = afPairProblem(S.custom.ltf, S.custom.htf);
        return bad
          ? `⚠ ${esc(bad)}.`
          : `${esc(afPairLabel(S))}: each ${esc(tfOf(S.custom.htf))} candle holds ${S.custom.htf === 7 * 86_400_000 || S.custom.htf === 2_629_746_000 ? 'its' : Math.round(S.custom.htf / S.custom.ltf)} ${esc(tfOf(S.custom.ltf))} segments. Put the chart on ${esc(tfOf(S.custom.ltf))} or lower.`;
      })()}</div>`
    : ''
}
<div class="af-h">PHASES (× ATR of the higher-timeframe candles)</div>
${num('accTol', 'Accumulation band ±')}${num('manTol', 'Manipulation beyond the open')}${num('disTol', 'Distribution beyond the open')}${num('atrLen', 'ATR length (candles)')}
<div class="af-h">ENTRIES</div>
<div class="af-row af-chips">${chk('p.entries', 'Power-of-3 entries', p.entries)}${chk('p.longs', 'Longs (bullish PO3)', p.longs)}${chk('p.shorts', 'Shorts (bearish PO3)', p.shorts)}${chk('p.reverse', 'Reverse (trade the opposite side)', p.reverse)}</div>
${p.reverse ? '<div class="af-note">Reverse: each signal is traded the other way at the same entry — stop at the PO3 target, target at the PO3 stop. Longs / Shorts, the minimum R:R and the bias filter apply to the side actually traded (lower the minimum R:R: a reversed 2R setup is 0.5R).</div>' : ''}
<div class="af-row af-chips">${chk('p.needSegSweep', 'Sweep must take the previous segment', p.needSegSweep)}${chk('p.bias', 'Only with the HTF bias (close vs EMA)', p.bias)}</div>
<label class="af-row"><span>Entry</span>${sel('p.entryMode', p.entryMode, [
      ['close', 'At the close back through the open'],
      ['retest', 'Limit at the open after that close'],
    ])}</label>
<label class="af-row"><span>Target</span>${sel('p.tpMode', p.tpMode, [
      ['ext', 'Open + k × the sweep'],
      ['prev', 'Previous candle high / low (else k × sweep)'],
      ['close', 'None, exit at the candle close'],
    ])}</label>
${num('k', 'k (target = open + k × sweep)')}${num('maxSeg', 'Entry no later than segment #')}${num('minSweep', 'Minimum sweep (× ATR)')}${num('slBufAtr', 'Stop buffer (× ATR)')}${num('minRR', 'Minimum reward : risk')}${num('hold', 'Hold for (candles; 1 = exit at its close)')}${num('biasLen', 'Bias EMA length')}${num('costBps', 'Costs per round trip (bps)')}
<div class="af-h">DISPLAY</div>
<div class="af-row af-chips">${chk('showSegs', 'Segments', S.showSegs)}${chk('showPath', 'Price path', S.showPath)}${chk('showLevels', 'High / Open / Low', S.showLevels)}${chk('showProjected', 'Projected candle', S.showProjected)}${chk('showTrades', 'Entry / exit boxes', S.showTrades)}${chk('showLabels', 'Labels', S.showLabels)}</div>
<div class="af-row af-chips"><span>Candles drawn:</span>${chk('showBull', 'Bullish PO3', S.showBull)}${chk('showBear', 'Bearish PO3', S.showBear)}${chk('showNone', 'No AMD', S.showNone)}</div>
<label class="af-row"><span>Candles drawn</span><input type="number" step="1" data-af="history" value="${S.history}"></label>
<label class="af-row"><span>Projected candle offset (bars)</span><input type="number" step="1" data-af="offset" value="${S.offset}"></label>
${
  c && st
    ? `<div class="af-h">RESULTS · ${c.b.length} bars · ${esc(tfOf(c.barMs))} chart · ${esc(afPairLabel(S))}</div>
<div class="af-grid"><span>Candles</span><b>${st.candles}</b><span>Bull PO3</span><b>${st.bullPct.toFixed(0)}%</b><span>Bear PO3</span><b>${st.bearPct.toFixed(0)}%</b><span>Manip. in seg.</span><b>${st.avgManSeg ? `#${st.avgManSeg.toFixed(1)}` : '–'}</b><span>Extreme held</span><b>${st.heldPct.toFixed(0)}%</b><span>Seg #1 accum.</span><b>${st.acc1Pct.toFixed(0)}%</b></div>
<div class="af-grid"><span>Trades</span><b>${st.trades}</b><span>Win</span><b>${st.trades ? `${st.winRate.toFixed(0)}%` : '–'}</b><span>Total</span><b>${st.trades ? fR(st.totalR) : '–'}</b><span>Per trade</span><b>${st.trades ? fR(st.avgR) : '–'}</b></div>
<table class="af-t"><tr><th>Candle</th><th>O / H / L / C</th><th>AMD</th><th>Manip.</th><th>Trade</th><th>Result</th></tr>${rows}</table>`
    : `<div class="af-note">${S.on ? esc(why || 'Waiting for bars.') : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="af-note">Phases and entries are decided on this chart's closed bars only, so nothing repaints; the projected candle also shows the live bar. A bar touching the stop and the target counts the stop; a limit's fill bar can stop it; targets count from the bar after the fill. The concept is fractal but its edge differs by pairing — compare the results per pairing. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.af;
    if (!k) return;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof AfParams;
      const cur = S.p[pk];
      const P = S.p as unknown as Record<string, unknown>;
      if (typeof cur === 'boolean') P[pk] = el.checked;
      else if (typeof cur === 'number') {
        const v = Number(el.value);
        if (!(Number.isFinite(v) && v >= 0)) return;
        if ((pk === 'atrLen' || pk === 'maxSeg' || pk === 'hold' || pk === 'biasLen') && v < 1) return;
        P[pk] = v;
      } else P[pk] = el.value;
    } else if (k === 'pair') S.pair = Number(el.value);
    else if (k === 'cltf') S.custom.ltf = Number(el.value);
    else if (k === 'chtf') S.custom.htf = Number(el.value);
    else if (k === 'history' || k === 'offset') {
      const v = Math.floor(Number(el.value));
      if (!(v >= (k === 'history' ? 1 : 0))) return;
      S[k] = v;
    } else if (el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    save();
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('af-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('af-style')) {
    const stl = document.createElement('style');
    stl.id = 'af-style';
    stl.textContent = `.af-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:760px}
.af-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.af-row input[type=number]{width:90px}
.af-chips{justify-content:flex-start}
.af-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.af-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.af-grid{display:grid;grid-template-columns:repeat(12,auto);gap:2px 8px}.af-grid span{color:var(--muted,#8a93a6)}
.af-t{border-collapse:collapse;width:100%;font-size:11px}
.af-t th,.af-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.af-t th:first-child,.af-t td:first-child{text-align:left}
.af-up{color:#26a69a}.af-dn{color:#ef5350}
.af-on{background:#00897b !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'amd-fractal',
        title: 'AMD Fractal — Power of 3 inside each candle (4 × 15m = 1H), entries and exits',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'amd-fractal' } }));

  // ── Ribbon: Indicators & Strategies → AMD Fractal (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="amdFractalBtn" title="AMD Fractal (Power of 3) on higher-timeframe candles. Right-click: settings."><span>🕯️</span>AMD Fractal</button></div>' +
      '<div class="rcap">AMD Fractal</div>';
    pane.append(group);
    btn = group.querySelector('#amdFractalBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('af-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('af-on', S.on);
  }
  registerPerfPanel('amd-fractal', { label: 'AMD Fractal', defPos: 'Top Left', redraw: () => (app.dirty = true) });
  registerChartLayer('amd-fractal', {
    label: 'AMD Fractal',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('af-on');
      app.dirty = true;
      render();
    },
  });
}
