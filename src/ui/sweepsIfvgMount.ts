/**
 * Liquidity Sweeps + Inverse FVGs on the chart: Indicators & Strategies → Sweeps + IFVG (Pack 16).
 * Engine: src/indicators/sweepsIfvg.ts. Draws
 *  - the swing levels (thin lines; live ones run to the right edge, used ones stop at the sweep / break),
 *  - each sweep: a thin vertical line on the sweeping wick and a box from the level to the wick extreme (purple bearish,
 *    yellow bullish), extended until a close beyond the extreme or Max bars,
 *  - each inverse FVG from where the ORIGINAL gap was (its left bar and range), red "IFVG (Bear)" / teal "IFVG", with a
 *    faint outline of the original gap's colour up to the inversion; ended IFVGs dotted (or hidden),
 *  - the sweep → IFVG trades as TradingView-style position boxes with stop / target in points and %.
 * The shared performance panel (× hides it) adds sweeps, IFVGs and fills. Alerts (live only): BULL_SWEEP / BEAR_SWEEP,
 * BULL_IFVG / BEAR_IFVG, SHORT_SIGNAL / LONG_SIGNAL, FILLED, TP, SL with a webhook / MT5 JSON payload. Signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { perfStats, PerfTrade } from '../indicators/perfStats';
import {
  Ifvg,
  IfvgSignal,
  IfvgSignalStatus,
  ptsPct,
  SWEEPS_IFVG_DEFAULTS,
  SweepsIfvgEvent,
  sweepsIfvgAlertJson,
  SweepsIfvgParams,
  SweepsIfvgResult,
  tickDecimals,
} from '../indicators/sweepsIfvg';
import { MSNR_NAMES, MSNR_TYPES, type MsnrType } from '../indicators/msnr';
import { runSweepsIfvgMsnr } from '../indicators/sweepsIfvgMsnr';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

/** Closed sweep → IFVG trades (TP, SL or timeout) for the performance panel. */
export function sweepsIfvgPerfTrades(signals: readonly IfvgSignal[]): PerfTrade[] {
  return signals.filter((s) => (s.status === 'win' || s.status === 'loss' || s.status === 'timeout') && s.r !== undefined).map((s) => ({ dir: s.dir, r: s.r }));
}

/** Index futures whose examples were traded in NY RTH (the session filter's "auto"). */
export function isIndexFuture(symbol: string): boolean {
  return /^(M?NQ|M?ES|M?YM|RTY|M2K|NAS100|US100|US500|SPX500|US30)/i.test(symbol.replace(/^[^A-Za-z]+/, ''));
}

export type SessionMode = 'auto' | 'on' | 'off';
const KEY = 'trademax.sweepsIfvg.v1';
export interface SweepsIfvgUi {
  on: boolean;
  alerts: boolean;
  showLevels: boolean;
  showSweeps: boolean;
  showIfvgs: boolean;
  /** Faint outline of the original gap up to the inversion. */
  showOrigin: boolean;
  /** Also outline the filtered FVGs still waiting (not inverted yet). */
  showFvgs: boolean;
  showTrades: boolean;
  showLabels: boolean;
  /** Ended IFVGs: dotted borders, or hidden. */
  ifvgEnd: 'dotted' | 'delete';
  /** IFVGs drawn per side. */
  maxIfvg: number;
  bullColor: string;
  bearColor: string;
  bullIfvgColor: string;
  bearIfvgColor: string;
  session: SessionMode;
  p: Omit<SweepsIfvgParams, 'rth'>;
}
const P_DEF: Omit<SweepsIfvgParams, 'rth'> = (() => {
  const o: Partial<SweepsIfvgParams> = { ...SWEEPS_IFVG_DEFAULTS };
  delete o.rth;
  return o as Omit<SweepsIfvgParams, 'rth'>;
})();
const DEF: SweepsIfvgUi = {
  on: false,
  alerts: true,
  showLevels: true,
  showSweeps: true,
  showIfvgs: true,
  showOrigin: true,
  showFvgs: false,
  showTrades: true,
  showLabels: true,
  ifvgEnd: 'dotted',
  maxIfvg: 10,
  bullColor: '#ffeb3b',
  bearColor: '#9c27b0',
  bullIfvgColor: '#089981',
  bearIfvgColor: '#f23645',
  session: 'auto',
  p: { ...P_DEF },
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');
const f0 = (v: number) => `${Number.isFinite(v) ? v.toFixed(0) : '–'}%`;
/** '#rrggbb' + alpha → rgba(). */
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
export const SWEEPS_STATUS_TEXT: Record<IfvgSignalStatus, string> = {
  pending: 'Limit waiting at the IFVG',
  open: 'Filled · in trade',
  win: 'TP hit',
  loss: 'SL hit',
  timeout: 'Timed out',
  expired: 'Expired (no retrace)',
  cancelled: 'Cancelled',
  skipped: 'Skipped (no room / stop too tight)',
};
const tfOf = (t: number[]) => {
  const ms = t.length > 1 ? t[t.length - 1] - t[t.length - 2] : 0;
  return ms >= 86_400_000 ? `${Math.round(ms / 86_400_000)}D` : ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)}H` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`;
};
/** The engine parameters for a symbol: the UI params + the session rule (auto = NY RTH for index futures intraday). */
export function sweepsIfvgParamsFor(ui: Pick<SweepsIfvgUi, 'p' | 'session'>, symbol: string, barMs: number): SweepsIfvgParams {
  const rth = ui.session === 'on' || (ui.session === 'auto' && isIndexFuture(symbol) && barMs > 0 && barMs < 3_600_000);
  return { ...SWEEPS_IFVG_DEFAULTS, ...ui.p, rth };
}
/** The window's defaults (what loadSweepsIfvgUi merges the saved settings over). */
export const sweepsIfvgUiDefaults = (): SweepsIfvgUi => ({ ...DEF, p: { ...P_DEF } });
export function loadSweepsIfvgUi(): SweepsIfvgUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<SweepsIfvgUi>;
    return { ...DEF, ...raw, p: { ...P_DEF, ...(raw.p ?? {}) } };
  } catch {
    return { ...DEF, p: { ...P_DEF } };
  }
}

export function mountSweepsIfvg(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: SweepsIfvgUi = loadSweepsIfvgUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  let cache: { key: string; t: number[]; r: SweepsIfvgResult; rth: boolean } | undefined;
  let alerted = new Map<string, string>();
  // The Report tab's ⚙ Inputs rewrote the saved settings: reload them and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadSweepsIfvgUi());
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('sif-on', S.on);
    app.dirty = true;
    render();
  });

  const result = () => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-3000);
    if (fp.length < 20) return undefined;
    const last = fp[fp.length - 1];
    const sym = app.feed?.symbol ?? '';
    const key = `${JSON.stringify(S.p)}|${S.session}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const t = fp.map((b) => b.start);
    const params = sweepsIfvgParamsFor(S, sym, t.length > 1 ? t[t.length - 1] - t[t.length - 2] : 0);
    const r = runSweepsIfvgMsnr(
      fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close })),
      params,
    );
    const prev = cache;
    cache = { key, t, r, rth: params.rth };
    fireAlerts(r, t, !prev);
    queueMicrotask(render);
    return cache;
  };

  /** Alerts on events stamped on the newest bars (live only); the first run only records what exists. */
  const fireAlerts = (r: SweepsIfvgResult, t: number[], first: boolean) => {
    const li = t.length - 1;
    const sym = app.feed?.symbol ?? '';
    const live = !first && S.alerts && !app.replaying && app.status.state === 'live';
    const tf = tfOf(t);
    const d = tickDecimals(r.tick);
    const tOf = (i: number) => t[i];
    const emit = (id: string, state: string, at: number | undefined, ev: SweepsIfvgEvent, text: string, x: Parameters<typeof sweepsIfvgAlertJson>[1]) => {
      if (alerted.get(id) === state) return;
      alerted.set(id, state);
      if (!live || at === undefined || at < li - 1) return;
      const level = ev === 'TP' || ev === 'SL' ? 'info' : 'signal';
      app.pushEvent({ ts: Date.now(), level, text: `Sweeps + IFVG · ${sym} ${tf} · ${text} · ${sweepsIfvgAlertJson(ev, x, r.tick, sym, tf, tOf)}` });
    };
    for (const s of r.sweeps.slice(-20)) {
      const ev = s.dir === -1 ? 'BEAR_SWEEP' : 'BULL_SWEEP';
      emit(`sw|${s.dir}|${t[s.i]}`, '1', s.i, ev, `${s.dir === -1 ? 'Bearish' : 'Bullish'} sweep of ${s.level.toFixed(d)} (wick ${s.extreme.toFixed(d)}, ${s.mode === 'wick' ? 'wick' : 'outbreak & retest'})`, { sweep: s });
    }
    for (const f of r.ifvgs.slice(-20)) {
      const ev = f.dir === -1 ? 'BEAR_IFVG' : 'BULL_IFVG';
      emit(`if|${f.dir}|${t[f.iOrigin]}|${t[f.iInv]}`, '1', f.iInv, ev, `${f.dir === -1 ? 'Bearish' : 'Bullish'} IFVG ${f.bottom.toFixed(d)}–${f.top.toFixed(d)}`, { ifvg: f });
    }
    for (const s of r.signals.slice(-20)) {
      if (s.status === 'skipped') continue;
      const id = `sg|${s.dir}|${t[s.i]}`;
      const side = s.dir === 1 ? 'BUY' : 'SELL';
      const ev: SweepsIfvgEvent | undefined =
        s.status === 'pending' ? (s.dir === -1 ? 'SHORT_SIGNAL' : 'LONG_SIGNAL') : s.status === 'open' ? 'FILLED' : s.status === 'win' ? 'TP' : s.status === 'loss' ? 'SL' : undefined;
      const at = s.status === 'pending' ? s.i : s.status === 'open' ? s.iFill : s.iExit;
      if (!ev) {
        alerted.set(id, s.status);
        continue;
      }
      const text =
        ev === 'SHORT_SIGNAL' || ev === 'LONG_SIGNAL'
          ? `${side} limit ${s.entry.toFixed(d)} · SL ${s.stop.toFixed(d)} · TP ${s.target.toFixed(d)} · ${s.rr.toFixed(2)}R`
          : ev === 'FILLED'
            ? `${side} limit filled ${s.entry.toFixed(d)}`
            : `${ev} hit ${fR(s.r)}`;
      emit(id, s.status, at, ev, text, { signal: s });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (c) draw(g, tr, c.t, c.r);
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
  const tag = (g: CanvasRenderingContext2D, txt: string, x: number, y: number, bg: string, fg = '#fff') => {
    const w = g.measureText(txt).width + 8;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x, y - 10, w, 14, 3);
    g.fill();
    g.fillStyle = fg;
    g.fillText(txt, x + 4, y);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, t: number[], r: SweepsIfvgResult) => {
    const top = tr.priceTop ?? 0;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const step = Math.max(4, tr.barW ?? 8);
    const d = tickDecimals(r.tick);
    const li = t.length - 1;
    const xOf = (i: number) => (i <= li ? tr.tsToX(t[i]) : tr.tsToX(t[li]) + (i - li) * step);
    const right = tr.plotRight;
    const visible = (x0: number, x1: number) => x1 >= -20 && x0 <= right + 40;
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';

    // Swing levels.
    if (S.showLevels) {
      for (const lv of r.levels.slice(-200)) {
        const x0 = xOf(lv.i);
        const x1 = lv.iEnd === undefined ? right : xOf(lv.iEnd);
        if (!visible(x0, x1)) continue;
        const col = lv.kind === 'high' ? S.bearColor : S.bullColor;
        hline(g, x0, x1, tr.pToY(lv.price), rgba(col, lv.iEnd === undefined ? 0.55 : lv.end === 'sweep' ? 0.4 : 0.18), lv.end === 'break' || lv.end === 'dropped' ? [2, 3] : []);
      }
    }

    // Sweeps: vertical wick line + box from the level to the extreme.
    if (S.showSweeps) {
      for (const s of r.sweeps.slice(-40)) {
        const col = s.dir === -1 ? S.bearColor : S.bullColor;
        const x = xOf(s.i);
        const live = !s.mitigated && s.iEnd === li && li - s.i < S.p.maxBars;
        const x1 = live ? right : xOf(s.iEnd) + half;
        if (!visible(x - half, x1)) continue;
        const y0 = tr.pToY(s.level);
        const y1 = tr.pToY(s.extreme);
        g.fillStyle = rgba(col, s.dir === -1 ? 0.3 : 0.25);
        g.fillRect(x - half, Math.min(y0, y1), Math.max(2, x1 - x + half), Math.max(1, Math.abs(y1 - y0)));
        g.strokeStyle = rgba(col, 0.95);
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(x, y0);
        g.lineTo(x, y1 + (s.dir === -1 ? -6 : 6));
        g.stroke();
        if (S.showLabels) {
          g.fillStyle = rgba(col, 0.95);
          g.fillText(s.dir === -1 ? 'Sweep ▼' : 'Sweep ▲', x + half + 2, s.dir === -1 ? Math.min(y0, y1) - 3 : Math.max(y0, y1) + 11);
        }
      }
    }

    // FVGs still waiting (optional outline).
    if (S.showFvgs) {
      for (const f of r.fvgs.slice(-80)) {
        if (f.state !== 'active') continue;
        const x0 = xOf(f.iOrigin) - half;
        if (!visible(x0, right)) continue;
        g.strokeStyle = rgba(f.dir === 1 ? S.bullIfvgColor : S.bearIfvgColor, 0.45);
        g.setLineDash([3, 3]);
        g.strokeRect(x0, tr.pToY(f.top), right - x0, tr.pToY(f.bottom) - tr.pToY(f.top));
        g.setLineDash([]);
      }
    }

    // Inverse FVGs from the original gap.
    if (S.showIfvgs) {
      const keep = (dir: 1 | -1) => r.ifvgs.filter((f) => f.dir === dir && (S.ifvgEnd === 'dotted' || f.iEnd === undefined)).slice(-Math.max(1, S.maxIfvg));
      for (const f of [...keep(-1), ...keep(1)] as Ifvg[]) {
        const col = f.dir === -1 ? S.bearIfvgColor : S.bullIfvgColor;
        const x0 = xOf(f.iOrigin) - half;
        const x1 = f.iEnd === undefined ? right : xOf(f.iEnd) + half;
        if (!visible(x0, x1)) continue;
        const yT = tr.pToY(f.top);
        const yB = tr.pToY(f.bottom);
        const ended = f.iEnd !== undefined;
        g.fillStyle = rgba(col, ended ? 0.1 : 0.3);
        g.fillRect(x0, yT, Math.max(2, x1 - x0), Math.max(1, yB - yT));
        g.strokeStyle = rgba(col, ended ? 0.6 : 0.85);
        g.setLineDash(ended ? [2, 3] : []);
        g.strokeRect(x0, yT, Math.max(2, x1 - x0), Math.max(1, yB - yT));
        g.setLineDash([]);
        if (S.showOrigin) {
          // Where the original gap was, in its own colour, up to the inversion.
          const xi = xOf(f.iInv) + half;
          g.strokeStyle = rgba(f.dir === -1 ? S.bullIfvgColor : S.bearIfvgColor, 0.7);
          g.setLineDash([4, 3]);
          g.strokeRect(x0 + 1, yT + 1, Math.max(2, xi - x0 - 2), Math.max(1, yB - yT - 2));
          g.setLineDash([]);
        }
        if (S.showLabels && yB - yT >= 9) {
          g.fillStyle = rgba(col, 1);
          g.fillText(f.dir === -1 ? 'IFVG (Bear)' : 'IFVG', Math.max(x0 + 4, 4), (yT + yB) / 2 + 3);
        }
      }
    }

    // Trades as position boxes.
    if (S.showTrades && !dirFlipped('sweeps-ifvg')) {
      for (const s of r.signals.slice(-20)) {
        if (s.status === 'skipped') continue;
        const bear = s.dir === -1;
        const xs = xOf(s.iFill ?? s.i + 1) - half;
        const xe = s.iExit !== undefined ? xOf(s.iExit) + half : s.status === 'open' || s.status === 'pending' ? Math.min(right, Math.max(xOf(li + 1), xs + 6 * step)) : xs + 4 * step;
        if (!visible(xs, xe)) continue;
        const ye = tr.pToY(s.entry);
        const ys = tr.pToY(s.stop);
        const yt = tr.pToY(s.target);
        const w = Math.max(6, xe - xs);
        const faded = s.status === 'expired' || s.status === 'cancelled';
        g.fillStyle = `rgba(242,54,69,${faded ? 0.08 : 0.25})`;
        g.fillRect(xs, Math.min(ye, ys), w, Math.abs(ys - ye));
        g.fillStyle = `rgba(8,153,129,${faded ? 0.08 : 0.25})`;
        g.fillRect(xs, Math.min(ye, yt), w, Math.abs(yt - ye));
        hline(g, xs, xs + w, ye, faded ? 'rgba(160,168,184,.5)' : '#d1d4dc', s.status === 'pending' ? [5, 3] : []);
        if (faded) {
          if (S.showLabels) {
            g.fillStyle = 'rgba(160,168,184,.8)';
            g.fillText(SWEEPS_STATUS_TEXT[s.status], xs + 2, ye + (bear ? 11 : -3));
          }
          continue;
        }
        if (S.showLabels) {
          const ref = s.entry;
          tag(g, `Stop ${ptsPct(s.stop - s.entry, ref, d)}`, xs, bear ? ys - 4 : ys + 14, '#d43a46');
          tag(g, `Target ${ptsPct(s.target - s.entry, ref, d)} · RR ${s.rr.toFixed(2)}`, xs, bear ? yt + 14 : yt - 4, '#0b7d6a');
          const res = s.status === 'pending' ? `${bear ? 'Sell' : 'Buy'} limit ${s.entry.toFixed(d)}` : s.status === 'open' ? `${bear ? 'Short' : 'Long'} ${s.entry.toFixed(d)} · open` : `${SWEEPS_STATUS_TEXT[s.status]} ${fR(s.r)}`;
          tag(g, res, xs + w + 4, ye + 4, s.status === 'win' ? '#1b7a70' : s.status === 'loss' ? '#a83a38' : 'rgba(40,46,60,.92)');
        }
      }
    }
    g.restore();
    const st = r.stats;
    drawPerfPanel(g, tr, 'sweeps-ifvg', 'SWEEPS + IFVG', perfStats(sweepsIfvgPerfTrades(r.signals)), {
      dir: { bars: app.fp?.bars, t: t, trades: () => r.signals.map((x) => dirTrade(x.dir, x.iFill, x.entry, x.stop, x.target, x.iExit, x.status === 'timeout')) },
      visible: () => S.on,
      empty: 'No closed sweep → IFVG trades yet',
      extra: [
        ['SWEEPS ▼ · ▲', `${st.bear.sweeps} · ${st.bull.sweeps}`],
        ['IFVGs BEAR · BULL', `${st.bear.ifvgs} · ${st.bull.ifvgs}`],
        ['SIGNALS · FILLED', `${st.signals} · ${f0(st.filledPct)}`],
        ['FVGs KEPT · FILTERED', `${st.fvgs} · ${st.filtered}`],
        ...(S.p.msnrRequire || S.p.msnrVeto ? ([['MSNR FILTER · SKIPPED', `${S.p.msnrRequire ? 'on level' : ''}${S.p.msnrRequire && S.p.msnrVeto ? ' + ' : ''}${S.p.msnrVeto ? 'veto' : ''} · ${st.skippedMsnr}`]] as Array<[string, string]>) : []),
      ],
    });
  };

  // ── Settings / results window (grouped like the original dialog) ──
  const bodies = new Set<HTMLElement>();
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const sel = (k: string, cur: string, opts: Array<[string, string]>) => `<select data-sif="${k}">${opts.map(([v, l]) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const chk = (k: string, label: string, val: boolean) => `<label class="sif-row"><span>${esc(label)}</span><input type="checkbox" data-sif="${k}" ${val ? 'checked' : ''}></label>`;
    const num = (k: keyof SweepsIfvgUi['p'], label: string) => `<label class="sif-row"><span>${esc(label)}</span><input type="number" step="any" data-sif="p.${k}" value="${p[k]}"></label>`;
    const col = (k: 'bullColor' | 'bearColor' | 'bullIfvgColor' | 'bearIfvgColor') => `<input type="color" data-sif="${k}" value="${esc(S[k])}">`;
    const typeRow = (list: 'msnrShort' | 'msnrLong' | 'msnrVetoShort' | 'msnrVetoLong', label: string, cur: readonly MsnrType[]) =>
      `<div class="sif-row"><span>${esc(label)}</span><span class="sif-types">${MSNR_TYPES.map((t) => `<label title="${esc(MSNR_NAMES[t])}"><input type="checkbox" data-sif="t.${list}.${t}" ${cur.includes(t) ? 'checked' : ''}>${t}</label>`).join('')}</span></div>`;
    const d = c ? tickDecimals(c.r.tick) : 2;
    const sideRow = (label: string, x: SweepsIfvgResult['stats']['bear']) =>
      `<tr><td>${label}</td><td>${x.sweeps}</td><td>${x.ifvgs}</td><td>${x.signals}</td><td>${x.trades}</td><td>${x.trades ? f0(x.winRate) : '–'}</td><td>${x.trades ? fR(x.avgR) : '–'}</td><td>${x.trades ? fR(x.totalR) : '–'}</td></tr>`;
    const recent = (c?.r.signals ?? []).slice(-12).reverse();
    const html = `<div class="sif-win">
<div class="sif-row"><label><input type="checkbox" data-sif="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-sif="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label></div>
${perfPanelSettingsHtml('sweeps-ifvg')}
<div class="sif-note">A wick through a swing high that closes back below sweeps its liquidity (purple); a bullish FVG that price then CLOSES below turns into a bearish IFVG (red), drawn from where the original gap was. Sell the retrace into it, stop above the sweep, target the next swing low. Longs mirrored (yellow sweep, teal IFVG).</div>
<div class="sif-h">LIQUIDITY SWEEPS</div>
${num('swings', 'Swings')}
<label class="sif-row"><span>Sweep options</span>${sel('p.sweepMode', p.sweepMode, [['wicks', 'Only Wicks'], ['retest', 'Only Outbreaks & Retest'], ['both', 'Wicks + Outbreaks & Retest']])}</label>
${num('retestBars', 'Retest within (bars)')}
<label class="sif-row"><span>Bullish sweep · Bearish sweep</span><span>${col('bullColor')} ${col('bearColor')}</span></label>
${num('maxBars', 'Max bars (box extension)')}${num('maxLevels', 'Max live levels per side')}
<div class="sif-h">INVERSE FVGs</div>
<label class="sif-row"><span>Volatility filter</span>${sel('p.filter', p.filter, [['atr', 'Gap ≥ k × ATR'], ['pct', 'Gap ≥ % of price'], ['stdev', 'Gap ≥ k × stdev(close)'], ['off', 'Off']])}</label>
${p.filter === 'atr' ? `${num('atrLen', 'ATR length')}${num('volMult', 'ATR multiple')}` : p.filter === 'pct' ? num('pctMin', 'Minimum gap, % of price') : p.filter === 'stdev' ? `${num('stdevLen', 'Stdev length')}${num('stdevMult', 'Stdev multiple')}` : ''}
${chk('p.allowFilled', 'Let fully filled gaps still invert', p.allowFilled)}${num('fvgMaxAge', 'FVG waits for its inversion (bars)')}
<label class="sif-row"><span>Bull IFVG · Bear IFVG</span><span>${col('bullIfvgColor')} ${col('bearIfvgColor')}</span></label>
<label class="sif-row"><span>Ended IFVGs</span>${sel('ifvgEnd', S.ifvgEnd, [['dotted', 'Dotted borders'], ['delete', 'Delete']])}</label>
<label class="sif-row"><span>IFVGs drawn per side</span><input type="number" step="1" data-sif="maxIfvg" value="${S.maxIfvg}"></label>
<div class="sif-h">SIGNALS</div>
${chk('p.signals', 'Sweep → IFVG trades', p.signals)}${num('sweepLookback', 'Sweep look-back (bars)')}
<label class="sif-row"><span>Entry</span>${sel('p.entry', p.entry, [['edge', 'IFVG edge (first touch)'], ['mid', 'IFVG 50%']])}</label>
${num('slTicks', 'Stop buffer beyond the sweep (ticks)')}${num('minRiskAtr', 'Skip stops closer than × ATR (0 = off)')}
<label class="sif-row"><span>Target</span>${sel('p.target', p.target, [['swing', 'Next swing (≥ 1R), else R'], ['rr', 'Fixed R multiple']])}</label>
${num('rr', 'R multiple')}${num('entryBars', 'Limit valid for (bars)')}${num('maxHold', 'Max bars in trade')}
<label class="sif-row"><span>Session</span>${sel('session', S.session, [['auto', 'Auto: NY RTH for index futures intraday'], ['on', 'NY RTH 09:30–16:00 only'], ['off', 'Any time']])}</label>
${num('tick', 'Tick size (0 = from the prices)')}
<div class="sif-h">MSNR FILTERS</div>
<div class="sif-note">From a study of ~1000 trades (10 coins, 1m / 5m / 15m): IFVGs sitting on an SBR or OCL level did best (+0.2 to +0.4R per trade vs ≈ 0R off a level); longs whose swept low was an RBS or wick-50 % level did worst (−0.3 to −0.55R). In-sample and crypto only — check it on your market. Uses the MSNR levels of these bars (pivot 5), only those already confirmed and not broken.</div>
${chk('p.msnrRequire', 'Only trade an IFVG sitting on an MSNR level', p.msnrRequire)}
${typeRow('msnrShort', 'Shorts: resistance types', p.msnrShort)}${typeRow('msnrLong', 'Longs: support types', p.msnrLong)}
${chk('p.msnrVeto', 'Skip when the swept swing is an MSNR level of', p.msnrVeto)}
${typeRow('msnrVetoShort', 'Shorts: veto types', p.msnrVetoShort)}${typeRow('msnrVetoLong', 'Longs: veto types', p.msnrVetoLong)}
${num('msnrTol', '“On a level” within × ATR')}
<div class="sif-h">DISPLAY</div>
<div class="sif-row sif-chips">${[
      ['showLevels', 'Swing levels'],
      ['showSweeps', 'Sweeps'],
      ['showIfvgs', 'IFVGs'],
      ['showOrigin', 'Original gap outline'],
      ['showFvgs', 'Waiting FVGs'],
      ['showTrades', 'Trades'],
      ['showLabels', 'Labels'],
    ]
      .map(([k, l]) => `<label><input type="checkbox" data-sif="${k}" ${S[k as keyof SweepsIfvgUi] ? 'checked' : ''}> ${esc(l)}</label>`)
      .join('')}</div>
${
  c
    ? `<div class="sif-h">Results · ${c.t.length} closed bars · ${esc(tfOf(c.t))}${c.rth ? ' · NY RTH only' : ''} · tick ${c.r.tick}</div>
<table class="sif-t"><tr><th></th><th>Sweeps</th><th>IFVGs</th><th>Signals</th><th>Trades</th><th>Win</th><th>Avg</th><th>Total</th></tr>${sideRow('Short (bear)', c.r.stats.bear)}${sideRow('Long (bull)', c.r.stats.bull)}${sideRow('All', c.r.stats)}</table>
<div class="sif-grid"><span>FVGs kept</span><b>${c.r.stats.fvgs}</b><span>Filtered out</span><b>${c.r.stats.filtered}</b><span>Filled</span><b>${f0(c.r.stats.filledPct)}</b></div>
<table class="sif-t"><tr><th>Side</th><th>IFVG</th><th>Entry</th><th>Stop</th><th>Target</th><th>RR</th><th>MSNR</th><th>Status</th><th>R</th></tr>${recent
        .map(
          (s) =>
            `<tr><td>${s.dir === 1 ? 'Long' : 'Short'}</td><td>${new Date(c.t[s.i]).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td><td>${s.entry.toFixed(d)}</td><td>${s.stop.toFixed(d)}</td><td>${s.target.toFixed(d)}${s.targetKind === 'swing' ? ' ◆' : ''}</td><td>${s.rr.toFixed(2)}</td><td>${s.msnr ? esc(`${s.msnr.on.join('/') || '–'}${s.msnr.swept.length ? ` · swept ${s.msnr.swept.join('/')}` : ''}`) : ''}</td><td>${esc(s.skipReason === 'msnr' ? 'Skipped (MSNR filter)' : s.skipReason === 'tight' ? 'Skipped (stop too tight)' : SWEEPS_STATUS_TEXT[s.status])}</td><td class="${(s.r ?? 0) >= 0 ? 'sif-up' : 'sif-dn'}">${fR(s.r)}</td></tr>`,
        )
        .join('')}</table>`
    : `<div class="sif-note">${S.on ? 'Connect a chart with at least 20 closed bars.' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="sif-note">Swings are confirmed Swings bars late and everything is decided on candle closes, so nothing repaints. "Outbreaks & Retest": a close through the level, then a wick back that closes on the breakout side (a retested swing high is a bullish sweep). ◆ = target at the next swing. A bar touching the entry and the stop is a loss; the target counts from the bar after the fill. Results are gross (no commission or slippage). Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.sif;
    if (!k) return;
    const U = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2);
      const Pr = S.p as unknown as Record<string, unknown>;
      const cur = Pr[pk];
      const v = el.type === 'checkbox' ? el.checked : typeof cur === 'number' ? Number(el.value) : el.value;
      if (typeof v === 'number' && !(Number.isFinite(v) && v >= 0)) return;
      if ((pk === 'swings' || pk === 'atrLen' || pk === 'stdevLen' || pk === 'maxLevels') && typeof v === 'number' && v < 1) return;
      Pr[pk] = v;
    } else if (k.startsWith('t.')) {
      // MSNR type chip: t.<list>.<type>
      const [, list, type] = k.split('.') as [string, 'msnrShort' | 'msnrLong' | 'msnrVetoShort' | 'msnrVetoLong', MsnrType];
      const cur = new Set(S.p[list]);
      if (el.checked) cur.add(type);
      else cur.delete(type);
      S.p[list] = MSNR_TYPES.filter((t) => cur.has(t));
    } else if (k === 'maxIfvg') {
      const v = Math.floor(Number(el.value));
      if (!(Number.isFinite(v) && v >= 1)) return;
      S.maxIfvg = v;
    } else if (el.type === 'checkbox') U[k] = el.checked;
    else U[k] = el.value;
    save();
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('sif-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('sif-style')) {
    const stl = document.createElement('style');
    stl.id = 'sif-style';
    stl.textContent = `.sif-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:640px}
.sif-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.sif-row input[type=number]{width:90px}
.sif-row input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer}
.sif-chips{justify-content:flex-start}
.sif-types{display:flex;flex-wrap:wrap;gap:2px 8px}.sif-types label{display:flex;align-items:center;gap:2px;font-size:11px}
.sif-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.sif-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.sif-grid{display:grid;grid-template-columns:auto auto auto auto auto auto;gap:2px 10px}
.sif-grid span{color:var(--muted,#8a93a6)}
.sif-t{border-collapse:collapse;width:100%;font-size:11px}
.sif-t th,.sif-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06)}
.sif-t th:first-child,.sif-t td:first-child{text-align:left}
.sif-up{color:#26a69a}.sif-dn{color:#ef5350}
.sif-on{background:#9c27b0 !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'sweeps-ifvg',
        title: 'Sweeps & IFVGs — liquidity sweeps · inverse FVGs from the original gap · sweep → IFVG trades',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'sweeps-ifvg' } }));

  // ── Ribbon: Indicators & Strategies → Sweeps + IFVG (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="sweepsIfvgBtn" title="Liquidity sweeps and inverse FVG trades. Right-click: settings."><span>💧</span>Sweeps+IFVG</button></div>' +
      '<div class="rcap">Sweeps &amp; IFVGs</div>';
    pane.append(group);
    btn = group.querySelector('#sweepsIfvgBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('sif-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('sif-on', S.on);
  }
  registerPerfPanel('sweeps-ifvg', { label: 'Sweeps + IFVG', defPos: 'Top Left', redraw: () => (app.dirty = true) });
  registerChartLayer('sweeps-ifvg', {
    label: 'Sweeps + IFVG',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('sif-on');
      app.dirty = true;
      render();
    },
  });
}
