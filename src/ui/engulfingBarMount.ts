/**
 * Engulfing Bar Play on the chart: Indicators & Strategies → EB Play.
 * Engine: src/indicators/engulfingBar.ts. For each engulfing bar (takes out the prior high, closes below the prior
 * open; bullish mirrored) it draws the 4-quadrant Fib (1 · 0.75 · 0.5 · 0.25 · 0 with prices), shades the 0.25–0.5
 * "Enter here" manipulation band, the limit entry, the stop and the "Target this" level 0, the TradingView-style
 * position once the limit fills, and the result with how deep the next candle manipulated. The shared performance
 * panel (× hides it) adds Setups · filled, how often the next candle reached 0.25 / 0.5 / 0.75 / 1 and how often the
 * whole play (manipulation, then expansion) happened. Alerts (live only): EB_BEAR / EB_BULL, ENTER_BAND, FILLED, TP,
 * SL, EXPIRED with an MT5 / webhook JSON payload carrying all 5 levels. Signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import type { AlcBar } from '../indicators/alchemist';
import { ebDepthLabel, ENGULF_DEFAULTS, engulfAlertJson, engulfEventOf, EngulfParams, EngulfResult, EngulfSetup, EngulfStatus, runEngulf } from '../indicators/engulfingBar';
import { priceDecimals, sniperPipFor } from '../indicators/sniperDemand';
import { perfStats, PerfTrade } from '../indicators/perfStats';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

/** Closed EB trades (TP, SL or timeout) for the performance panel. */
export function engulfPerfTrades(setups: readonly EngulfSetup[]): PerfTrade[] {
  return setups.filter((s) => (s.status === 'win' || s.status === 'loss' || s.status === 'timeout') && s.r !== undefined).map((s) => ({ dir: s.dir, r: s.r }));
}

const KEY = 'trademax.engulf.v1';
interface EngulfUi {
  on: boolean;
  alerts: boolean;
  /** Also draw the quadrants of setups the min-RR filter skipped (faint). */
  showSkipped: boolean;
  /** Bars the quadrant lines extend right of the EB (at least to the exit). */
  extend: number;
  /** How many recent setups to draw. */
  maxDraw: number;
  p: EngulfParams;
  /** Settings version: 2 = Strict engulf became the default (older saves had it off by default). */
  rulesV?: number;
}
const DEF: EngulfUi = { on: false, alerts: true, showSkipped: false, extend: 3, maxDraw: 8, p: { ...ENGULF_DEFAULTS }, rulesV: 3 };
/** Only the newest few setups get every label (prices, Enter here); older ones keep the lines, band and result. */
const FULL_LABELS = 3;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');
const f0 = (v: number) => `${Number.isFinite(v) ? v.toFixed(0) : '–'}%`;
export const ENGULF_STATUS_TEXT: Record<EngulfStatus, string> = {
  pending: 'Limit waiting (next candle)',
  open: 'Filled · in trade',
  win: 'TP hit',
  loss: 'SL hit',
  timeout: 'Timed out',
  expired: 'Expired (no manipulation)',
  cancelled: 'Cancelled',
  skipped: 'Skipped (RR filter)',
};
const ENTRY_TEXT: Record<EngulfParams['entryMode'], string> = { q25: '0.25', q50: '0.5', scale: '½ 0.25 + ½ 0.5', mid: '0.375' };
const tfOf = (t: number[]) => {
  const ms = t.length > 1 ? t[t.length - 1] - t[t.length - 2] : 0;
  return ms >= 86_400_000 ? `${Math.round(ms / 86_400_000)}D` : ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)}H` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`;
};

export function mountEngulfingBar(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const load = (): EngulfUi => {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<EngulfUi>;
      const s: EngulfUi = { ...DEF, ...raw, p: { ...ENGULF_DEFAULTS, ...(raw.p ?? {}) } };
      // One-time: older saves get the slides' rules switched on — v2 Strict engulf, v3 the EB closing in its bottom
      // quadrant (only when the save still had the old "off" default of 1).
      const v = raw.rulesV ?? 0;
      if (v < 3) {
        if (v < 2) s.p.strictEngulf = true;
        if (s.p.closeZone >= 1) s.p.closeZone = ENGULF_DEFAULTS.closeZone;
        s.rulesV = 3;
        try {
          localStorage.setItem(KEY, JSON.stringify(s));
        } catch {
          /* storage unavailable */
        }
      }
      return s;
    } catch {
      return { ...DEF, p: { ...ENGULF_DEFAULTS } };
    }
  };
  const S: EngulfUi = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  let cache: { key: string; t: number[]; r: EngulfResult; bars: AlcBar[] } | undefined;
  let alerted = new Map<string, string>();
  // The Report tab's ⚙ Inputs rewrote the saved settings: reload them and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, load());
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('ebp-on', S.on);
    app.dirty = true;
    render();
  });
  const idOf = (s: EngulfSetup, t: number[]) => `${s.dir}|${t[s.i]}`;
  const stateOf = (s: EngulfSetup) => `${s.status}|${s.deepest >= 0.25 ? 1 : 0}`;

  const result = () => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-3000);
    if (fp.length < 20) return undefined;
    const last = fp[fp.length - 1];
    const sym = app.feed?.symbol ?? '';
    const key = `${JSON.stringify(S.p)}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const t = fp.map((b) => b.start);
    const pip = S.p.pip > 0 ? S.p.pip : sniperPipFor(sym, last.close);
    const bars = fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
    const r = runEngulf(bars, { ...S.p, pip });
    const prev = cache;
    cache = { key, t, r, bars };
    if (prev) fireAlerts(r, t);
    else for (const s of r.setups) alerted.set(idOf(s, t), stateOf(s));
    queueMicrotask(render);
    return cache;
  };
  /** Alerts on a state change that happened on the newest bars (live only). */
  const fireAlerts = (r: EngulfResult, t: number[]) => {
    const li = t.length - 1;
    const sym = app.feed?.symbol ?? '';
    const live = S.alerts && !app.replaying && app.status.state === 'live';
    const tf = tfOf(t);
    const d = priceDecimals(r.pip);
    for (const s of r.setups) {
      const id = idOf(s, t);
      const st = stateOf(s);
      if (alerted.get(id) === st) continue;
      alerted.set(id, st);
      const ev = engulfEventOf(s);
      const at = s.status === 'pending' ? (s.deepest >= 0.25 ? li : s.i) : s.status === 'open' ? s.iFill : s.iExit;
      if (!live || !ev || at === undefined || at < li - 1) continue;
      const side = s.dir === 1 ? 'BUY' : 'SELL';
      const lv = s.levels.map((v) => v.toFixed(d)).join(' / ');
      const head =
        ev === 'EB_BEAR' || ev === 'EB_BULL'
          ? `${ev === 'EB_BEAR' ? 'Bearish' : 'Bullish'} engulfing bar · ${side} limit ${s.entry.toFixed(d)} · SL ${s.stop.toFixed(d)} · TP ${s.target.toFixed(d)} · ${s.rr.toFixed(2)}R · levels 0→1 ${lv}`
          : ev === 'ENTER_BAND'
            ? `price entered the 0.25–0.5 band`
            : ev === 'FILLED'
              ? `${side} limit filled ${s.entry.toFixed(d)}`
              : ev === 'TP'
                ? `TP hit ${fR(s.r)}`
                : ev === 'SL'
                  ? `SL hit ${fR(s.r)}`
                  : `${side} limit ${s.status} (${ENGULF_STATUS_TEXT[s.status]})`;
      app.pushEvent({ ts: Date.now(), level: ev === 'TP' || ev === 'SL' || ev === 'EXPIRED' ? 'info' : 'signal', text: `EB Play · ${sym} ${tf} · ${head} · ${engulfAlertJson(ev, s, r.pip, sym, tf)}` });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (c) draw(g, tr, c.t, c.r, c.bars);
  };
  const line = (g: CanvasRenderingContext2D, x0: number, x1: number, y: number, col: string, dash: number[] = [], w = 1) => {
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
  /** A right-facing "}" from y0 to y1 at x (the slides' manipulation / "Enter here" bracket). */
  const brace = (g: CanvasRenderingContext2D, x: number, y0: number, y1: number, col: string) => {
    const m = (y0 + y1) / 2;
    const r = Math.min(4, Math.max(1, (y1 - y0) / 4));
    g.strokeStyle = col;
    g.lineWidth = 1.2;
    g.beginPath();
    g.moveTo(x, y0);
    g.quadraticCurveTo(x + 5, y0, x + 5, y0 + r);
    g.lineTo(x + 5, m - r);
    g.quadraticCurveTo(x + 5, m, x + 9, m);
    g.quadraticCurveTo(x + 5, m, x + 5, m + r);
    g.lineTo(x + 5, y1 - r);
    g.quadraticCurveTo(x + 5, y1, x, y1);
    g.stroke();
    g.lineWidth = 1;
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, t: number[], r: EngulfResult, c0?: readonly AlcBar[]) => {
    const top = tr.priceTop ?? 0;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const step = Math.max(4, tr.barW ?? 8);
    const d = priceDecimals(r.pip);
    const li = t.length - 1;
    // Bar centre: tsToX(start) is the bar's left edge.
    const bw = tr.barW ?? 8;
    const xOf = (i: number) => (i <= li ? tr.tsToX(t[i]) : tr.tsToX(t[li]) + (i - li) * step) + bw / 2;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    const list = r.setups.filter((s) => S.showSkipped || s.status !== 'skipped').slice(-Math.max(1, S.maxDraw));
    for (let n = 0; n < list.length; n++) {
      const s = list[n];
      const full = n >= list.length - FULL_LABELS;
      const bear = s.dir === -1;
      const faded = s.status === 'skipped';
      const xEb = xOf(s.i);
      const iEnd = Math.max(s.i + Math.max(1, S.extend), s.iExit ?? (s.status === 'open' || s.status === 'pending' ? li + 1 : s.i + 1));
      const x0 = xEb - half;
      const x1 = Math.min(tr.plotRight, xOf(iEnd) + half);
      if (x1 < -20 || x0 > tr.plotRight + 40) continue;
      const lvY = s.levels.map((v) => tr.pToY(v));
      const ink = faded ? 'rgba(160,168,184,.3)' : 'rgba(214,218,226,.85)';
      const xBody = xEb + half; // the EB body's right edge
      // A stop / target sitting on a quadrant level is named in that level's label instead of a second line.
      const near = (a: number, b: number) => Math.abs(a - b) <= s.range * 1e-9;
      const tagOf = (k: number) => (!faded && near(s.stop, s.levels[k]) ? ' · SL' : '');
      // As on the slides: 1 and 0 start at the EB's wick, 0.75 / 0.5 / 0.25 at its body edge; thin lines, the level
      // number at the right end (the price after it on the newest setups).
      for (let k = 0; k < 5; k++) {
        line(g, k === 0 || k === 4 ? xEb : xBody, x1, lvY[k], ink);
        const tg = tagOf(k);
        g.fillStyle = faded ? 'rgba(160,168,184,.45)' : '#d6dae2';
        g.fillText(`${[0, 0.25, 0.5, 0.75, 1][k]}`, x1 + 4, lvY[k] + 3);
        const w0 = g.measureText(`${[0, 0.25, 0.5, 0.75, 1][k]}`).width;
        if (full || tg) {
          g.fillStyle = tg ? '#ef5350' : 'rgba(160,168,184,.8)';
          g.fillText(`${full ? ` ${s.levels[k].toFixed(d)}` : ''}${tg}`, x1 + 4 + w0, lvY[k] + 3);
        }
      }
      // Rules annotations (newest setups): the dotted "high" (bullish: "low") from the prior candle to the EB wick, and
      // the prior candle's "open" the EB closed beyond.
      const pi = s.i - 1;
      if (full && !faded && pi >= 0 && c0) {
        const pb = c0[pi];
        const xp = xOf(pi);
        const yH = tr.pToY(bear ? pb.h : pb.l);
        line(g, xp, xEb, yH, ink, [1, 2]);
        const yO = tr.pToY(pb.o);
        line(g, xp + half, xEb - half, yO, ink);
        g.save();
        g.font = 'italic 10px Inter, system-ui, sans-serif';
        g.fillStyle = 'rgba(214,218,226,.8)';
        const hw = g.measureText(bear ? 'high' : 'low').width;
        g.fillText(bear ? 'high' : 'low', xEb - hw - 3, yH + (bear ? -3 : 11));
        const ow = g.measureText('open').width;
        g.fillText('open', xEb - half - ow - 2, yO + (bear ? 11 : -3));
        g.restore();
      }
      // Mark the engulfing bar.
      g.fillStyle = faded ? 'rgba(160,168,184,.5)' : bear ? '#ef5350' : '#26a69a';
      g.fillText(bear ? 'EB ▼' : 'EB ▲', xEb - 10, bear ? tr.pToY(s.hi) - 6 : tr.pToY(s.lo) + 14);
      if (faded) continue;
      // The manipulation band 0.25–0.5: a "}" brace and "Enter here", as on slides 3 and 4.
      const yb0 = Math.min(lvY[1], lvY[2]);
      const yb1 = Math.max(lvY[1], lvY[2]);
      // At the right end of the lines, between the 0.5 and 0.25 labels (where slide 4 puts it).
      if (yb1 - yb0 >= 8) {
        const xBr = x1 + 4;
        brace(g, xBr, yb0 + 6, yb1 - 6, bear ? '#ff8a80' : '#80cbc4');
        if (full && yb1 - yb0 >= 12) {
          g.save();
          g.font = 'italic 10px Inter, system-ui, sans-serif';
          g.fillStyle = bear ? '#ff8a80' : '#80cbc4';
          g.fillText('Enter here', xBr + 13, (yb0 + yb1) / 2 + 3);
          g.restore();
        }
      }
      // Target: level 0 ("Target this 🎯" under it, slide 4). A stop / target off the levels gets its own thin line.
      if (dirFlipped('engulf')) continue;
      const ye = tr.pToY(s.entry);
      const ys = tr.pToY(s.stop);
      const yt = tr.pToY(s.target);
      if (full) {
        g.save();
        g.font = 'italic 10px Inter, system-ui, sans-serif';
        g.fillStyle = '#26a69a';
        g.fillText('Target this 🎯', xBody + 4, near(s.target, s.levels[0]) ? lvY[0] + (bear ? 12 : -4) : yt + (bear ? 12 : -4));
        g.restore();
      }
      if (!near(s.target, s.levels[0])) line(g, xBody, x1, yt, '#26a69a', [2, 2]);
      if (!s.levels.some((v) => near(v, s.stop))) {
        line(g, xBody, x1, ys, '#ef5350', [2, 2]);
        if (full) {
          g.fillStyle = '#ef5350';
          g.fillText(`SL ${s.stop.toFixed(d)}`, x1 + 4, ys + 3);
        }
      }
      if (!s.levels.some((v) => near(v, s.entry))) line(g, xBody, x1, ye, '#2ea8ff', [4, 3]);
      // Position box once filled (faint, so the slide drawing stays readable).
      if (s.iFill !== undefined) {
        const xp = xOf(s.iFill) - half;
        const xq = s.iExit !== undefined ? xOf(s.iExit) + half : Math.min(tr.plotRight, xOf(li + 1));
        const w = Math.max(4, xq - xp);
        g.fillStyle = 'rgba(239,83,80,.12)';
        g.fillRect(xp, Math.min(ye, ys), w, Math.abs(ys - ye));
        g.fillStyle = 'rgba(38,166,154,.12)';
        g.fillRect(xp, Math.min(ye, yt), w, Math.abs(yt - ye));
      }
      const xa = xBody;
      // Result + how deep the next candle manipulated.
      const depth = !full || s.nextExpanded === undefined ? '' : ` · next:${ebDepthLabel(s.deepestNext)}${s.nextExpanded ? ' → expanded' : ''}`;
      const res =
        s.status === 'win' || s.status === 'loss' || s.status === 'timeout'
          ? `${s.status === 'win' ? 'TP' : s.status === 'loss' ? 'SL' : 'Timeout'} ${fR(s.r)}${depth}`
          : s.status === 'pending'
            ? `${bear ? 'Sell' : 'Buy'} limit ${s.entry.toFixed(d)} · RR ${s.rr.toFixed(2)}`
            : `${ENGULF_STATUS_TEXT[s.status]}${depth}`;
      tag(g, res, xa + 2, bear ? Math.min(ys, tr.pToY(s.hi)) - 14 : Math.max(ys, tr.pToY(s.lo)) + 22, s.status === 'win' ? '#1b7a70' : s.status === 'loss' ? '#a83a38' : 'rgba(40,46,60,.92)');
    }
    g.restore();
    const st = r.stats;
    drawPerfPanel(g, tr, 'engulf', 'EB PLAY', perfStats(engulfPerfTrades(r.setups)), {
      dir: { bars: app.fp?.bars, t: t, trades: () => r.setups.map((x) => dirTrade(x.dir, x.iFill, x.entry, x.stop, x.target, x.iExit, x.status === 'timeout')) },
      visible: () => S.on,
      empty: 'No closed EB trades yet',
      extra: [
        ['SETUPS · FILLED', `${st.setups} · ${f0(st.filledPct)}`],
        ['NEXT → 0.25 · 0.5', `${f0(st.reach25Pct)} · ${f0(st.reach50Pct)}`],
        ['NEXT → 0.75 · 1', `${f0(st.reach75Pct)} · ${f0(st.reach100Pct)}`],
        ['PLAYED OUT', f0(st.playedPct)],
        ['TP AFTER FILL', f0(st.tpAfterFillPct)],
        ['ENTRY · STOP', `${ENTRY_TEXT[S.p.entryMode]} · ${S.p.stopMode === 'q75' ? '0.75' : S.p.stopMode === 'q100' ? '1.0' : 'ATR'}`],
      ],
    });
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const sel = (k: keyof EngulfParams, opts: Array<[string | number, string]>) =>
      `<select data-ebp="${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(p[k]) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const chk = (k: string, label: string, val: boolean) => `<label class="ebp-row"><span>${esc(label)}</span><input type="checkbox" data-ebp="${k}" ${val ? 'checked' : ''}></label>`;
    const num = (k: keyof EngulfParams, label: string) => `<label class="ebp-row"><span>${esc(label)}</span><input type="number" step="any" data-ebp="${k}" value="${p[k]}"></label>`;
    const uiNum = (k: 'extend' | 'maxDraw', label: string) => `<label class="ebp-row"><span>${esc(label)}</span><input type="number" step="1" data-ebp="${k}" value="${S[k]}"></label>`;
    const d = c ? priceDecimals(c.r.pip) : 5;
    const sideRow = (label: string, x: EngulfResult['stats']['bear']) =>
      `<tr><td>${label}</td><td>${x.setups}</td><td>${f0(x.reach25Pct)}</td><td>${f0(x.reach50Pct)}</td><td>${f0(x.reach75Pct)}</td><td>${f0(x.reach100Pct)}</td><td>${f0(x.playedPct)}</td><td>${x.trades ? f0(x.winRate) : '–'}</td><td>${x.trades ? fR(x.avgR) : '–'}</td></tr>`;
    const recent = (c?.r.setups ?? []).slice(-12).reverse();
    const html = `<div class="ebp-win">
<div class="ebp-row"><label><input type="checkbox" data-ebp="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-ebp="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label><label><input type="checkbox" data-ebp="showSkipped" ${S.showSkipped ? 'checked' : ''}> Show skipped setups</label></div>
${perfPanelSettingsHtml('engulf')}
<div class="ebp-note">Engulfing bar (the pack's 2 rules): it takes out the prior candle's high and MUST close below the prior candle's open (bullish mirrored) → Fib on it in 4 equal quadrants → the next candle should manipulate into 0.25–0.5 before the expansion → enter short in that band, target the engulfing bar's low (level 0).</div>
<label class="ebp-row"><span>Direction</span>${sel('side', [['both', 'Bearish + bullish'], ['bear', 'Bearish only (slides)'], ['bull', 'Bullish only (mirror)']])}</label>
<label class="ebp-row"><span>Entry</span>${sel('entryMode', [['q25', 'Limit at 0.25'], ['q50', 'Limit at 0.5'], ['scale', 'Scale in: ½ at 0.25, ½ at 0.5'], ['mid', 'Band midpoint 0.375']])}</label>
<label class="ebp-row"><span>Stop (not on the slides)</span>${sel('stopMode', [['q75', 'Beyond 0.75 (tight)'], ['q100', 'Beyond the EB high / low'], ['atr', 'ATR(14) multiple']])}</label>
${num('stopBufPct', 'Stop buffer, % of the EB range')}${num('stopAtr', 'ATR multiple (ATR stop)')}
<label class="ebp-row"><span>Target</span>${sel('targetMode', [['q0', 'The EB low / high (level 0)'], ['ext25', '−0.25 extension'], ['ext50', '−0.5 extension']])}</label>
${num('validity', 'Limit valid for (candles)')}${num('minRR', 'Minimum reward : risk (0 = off)')}
<table class="ebp-t ebp-rr"><tr><th>RR (target 0)</th><th>stop 0.75</th><th>stop 1.0</th></tr><tr><td>entry 0.25</td><td>0.50</td><td>0.33</td></tr><tr><td>entry 0.375</td><td>1.00</td><td>0.60</td></tr><tr><td>entry 0.5</td><td>2.00</td><td>1.00</td></tr></table>
<details><summary class="ebp-h">Filters and display (all off on the slides)</summary>
${chk('strictEngulf', 'Strict engulf (your rule, on by default): the wick and body cover the prior candle — also below the prior low, body over the prior body. Off = the pack\'s 2 rules only', p.strictEngulf)}${num('closeZone', 'EB closes within (fraction of its range from level 0; 0.25 = bottom quadrant as drawn on the slides, the default; 1 = off)')}${chk('priorOpposite', 'The prior candle must be the opposite colour', p.priorOpposite)}${num('minRangeAtr', 'Minimum EB range, × ATR(14) (0 = off)')}${num('minBodyPct', 'Minimum body, % of the range (0 = off)')}${chk('swingOnly', 'The EB must make the swing high / low', p.swingOnly)}${num('swingBars', 'Swing lookback (bars)')}${chk('cancelBeyond75', 'Cancel the limit on a close beyond 0.75', p.cancelBeyond75)}${num('maxHold', 'Max bars in trade')}${num('pip', 'Pip size (0 = auto from the symbol)')}${uiNum('extend', 'Extend the levels (bars)')}${uiNum('maxDraw', 'Setups drawn')}</details>
${
  c
    ? `<div class="ebp-h">Does the next candle manipulate? ${c.t.length} closed bars · ${esc(tfOf(c.t))}</div>
<table class="ebp-t"><tr><th></th><th>EBs</th><th>→0.25</th><th>→0.5</th><th>→0.75</th><th>→1</th><th>Played</th><th>Win</th><th>Avg</th></tr>${sideRow('Bearish', c.r.stats.bear)}${sideRow('Bullish', c.r.stats.bull)}${sideRow('All', c.r.stats)}</table>
<div class="ebp-grid"><span>Traded</span><b>${c.r.stats.traded}</b><span>Filled</span><b>${f0(c.r.stats.filledPct)}</b><span>TP after fill</span><b>${f0(c.r.stats.tpAfterFillPct)}</b><span>Total</span><b>${fR(c.r.stats.totalR)}</b><span>Expectancy</span><b>${fR(c.r.stats.avgR)}</b><span>Skipped (RR)</span><b>${c.r.stats.skippedRR}</b></div>
<table class="ebp-t"><tr><th>Side</th><th>EB</th><th>High</th><th>Low</th><th>Entry</th><th>Stop</th><th>Next</th><th>Status</th><th>R</th></tr>${recent
        .map(
          (s) =>
            `<tr><td>${s.dir === 1 ? 'Bull' : 'Bear'}</td><td>${new Date(c.t[s.i]).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>${s.hi.toFixed(d)}</td><td>${s.lo.toFixed(d)}</td><td>${s.entry.toFixed(d)}</td><td>${s.stop.toFixed(d)}</td><td>${s.nextExpanded === undefined ? '–' : `${ebDepthLabel(s.deepestNext)}${s.nextExpanded ? ' ↘' : ''}`}</td><td>${esc(ENGULF_STATUS_TEXT[s.status])}</td><td class="${(s.r ?? 0) >= 0 ? 'ebp-up' : 'ebp-dn'}">${fR(s.r)}</td></tr>`,
        )
        .join('')}</table>`
    : `<div class="ebp-note">${S.on ? 'Connect a chart with at least 20 closed bars.' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="ebp-note">Engulfing Bar Play — Omar Agag (@OmarAgag6). "→0.25" = the next candle(s) in the validity window retraced at least to 0.25; "Played" = the next candle manipulated into 0.25–0.75 and then broke level 0. Inside a bar, events follow its likely path (red O→H→L→C, green O→L→H→C); entry and stop on the same leg is a loss. The stop is not on the slides. Results are gross (no spread). Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.ebp;
    if (!k) return;
    if (k === 'on') S.on = el.checked;
    else if (k === 'alerts') S.alerts = el.checked;
    else if (k === 'showSkipped') S.showSkipped = el.checked;
    else if (k === 'extend' || k === 'maxDraw') {
      const v = Math.floor(Number(el.value));
      if (!(Number.isFinite(v) && v >= 1)) return;
      S[k] = v;
    } else {
      const cur = (S.p as unknown as Record<string, unknown>)[k];
      const v = el.type === 'checkbox' ? el.checked : typeof cur === 'number' ? Number(el.value) : el.value;
      if (typeof v === 'number' && !(Number.isFinite(v) && v >= 0)) return;
      (S.p as unknown as Record<string, unknown>)[k] = v;
    }
    save();
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('ebp-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('ebp-style')) {
    const stl = document.createElement('style');
    stl.id = 'ebp-style';
    stl.textContent = `.ebp-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:640px}
.ebp-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.ebp-row input[type=number]{width:90px}
.ebp-h{font-weight:700;margin-top:6px;cursor:pointer}
.ebp-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.ebp-grid{display:grid;grid-template-columns:auto auto auto auto;gap:2px 10px}
.ebp-grid span{color:var(--muted,#8a93a6)}
.ebp-t{border-collapse:collapse;width:100%;font-size:11px}
.ebp-t th,.ebp-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06)}
.ebp-t th:first-child,.ebp-t td:first-child{text-align:left}
.ebp-rr{width:auto}
.ebp-up{color:#26a69a}.ebp-dn{color:#ef5350}
.ebp-on{background:#2ea8ff !important;color:#000 !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'engulf',
        title: 'Engulfing Bar Play — 4 quadrants · manipulation 0.25–0.5 · target the EB low',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'engulf' } }));

  // ── Ribbon: Indicators & Strategies → EB Play (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="engulfBtn" title="Engulfing bar Fib-quadrant entry. Right-click: settings."><span>🕯️</span>EB Play</button></div>' +
      '<div class="rcap">Engulfing Bar</div>';
    pane.append(group);
    btn = group.querySelector('#engulfBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('ebp-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('ebp-on', S.on);
  }
  registerPerfPanel('engulf', { label: 'EB Play', defPos: 'Top Left', redraw: () => (app.dirty = true) });
  registerChartLayer('engulf', {
    label: 'Engulfing Bar Play',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('ebp-on');
      app.dirty = true;
      render();
    },
  });
}
