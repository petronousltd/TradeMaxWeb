/**
 * TradingView-style chart display options and colours (Chart ribbon → Display ▾ / Colours ▾), plus Export CSV.
 *
 *  - Bar-close countdown under the last-price label, previous-day close line (PDC), high / low labels of the
 *    visible range, session breaks (day boundaries in the chosen time zone) and a symbol watermark.
 *  - Colours: background, grid, axis text, up / down candles (live; Reset restores the theme).
 *  - Export CSV: the bars on the chart (time, open, high, low, close, volume).
 *
 * Settings persist in localStorage "trademax.chartDisplay.v1". Drawing is an overlay chained after the existing ones.
 * Usage (main.ts, after mountChartEngine, before the Chart ribbon is turned into dropdowns): mountChartDisplay({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { zoned } from '../indicators/tradeSaber';
import { ChartColorKey, ChartTransform, ChartView, DEFAULT_CHART_COLORS, setChartColors } from './chart';
import { barAfter, tfLabel as coreTfLabel } from '../core/timeframes';
import { registerTemplatePart } from './templateRegistry';

const KEY = 'trademax.chartDisplay.v1';
const TZS = ['America/New_York', 'America/Chicago', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Australia/Sydney', 'UTC'];

interface DisplaySettings {
  countdown: boolean;
  pdc: boolean;
  hilo: boolean;
  sessions: boolean;
  watermark: boolean;
  tz: string;
  colors: Partial<Record<ChartColorKey, string>>;
}
const DEFAULTS: DisplaySettings = { countdown: true, pdc: false, hilo: true, sessions: false, watermark: false, tz: 'America/New_York', colors: {} };

function load(): DisplaySettings {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DisplaySettings>;
    return { ...DEFAULTS, ...s, colors: { ...(s.colors ?? {}) }, tz: TZS.includes(String(s.tz)) ? String(s.tz) : DEFAULTS.tz };
  } catch {
    return { ...DEFAULTS, colors: {} };
  }
}

/** mm:ss (h:mm:ss; "6d 23:59" past a day) until the bar that started at `start` closes (1W / 1M: calendar end). */
export function countdownText(start: number, tfMs: number, now: number): string {
  const left = Math.max(0, barAfter(start, tfMs) - now);
  const s = Math.floor(left / 1000);
  const dd = Math.floor(s / 86_400);
  if (dd) return `${dd}d ${String(Math.floor((s % 86_400) / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n: number) => String(n).padStart(2, '0');
  return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
}

/** Close of the last bar of the previous day (in `tz`) before bar `i`; undefined on the first day. */
export function previousDayClose(bars: ReadonlyArray<{ start: number; close: number }>, tz: string): number | undefined {
  if (!bars.length) return undefined;
  const today = zoned(bars[bars.length - 1].start, tz).day;
  for (let i = bars.length - 1; i >= 0; i--) if (zoned(bars[i].start, tz).day !== today) return bars[i].close;
  return undefined;
}

/** Bars → CSV (ISO time, open, high, low, close, volume). */
export function barsToCsv(bars: ReadonlyArray<{ start: number; open: number; high: number; low: number; close: number; volume: number }>): string {
  return ['time,open,high,low,close,volume', ...bars.map((b) => `${new Date(b.start).toISOString()},${b.open},${b.high},${b.low},${b.close},${b.volume}`)].join('\n');
}

export function mountChartDisplay(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  const pane = document.querySelector<HTMLElement>('[data-rpane="chartR"]');
  let st = load();
  setChartColors({ ...DEFAULT_CHART_COLORS, ...st.colors });
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(st));
    } catch {
      /* per-viewer setting */
    }
    app.dirty = true;
  };

  // ── Ribbon: Display ▾ and Colours ▾ (the Chart ribbon turns these groups into dropdowns) ──
  if (pane && !document.getElementById('cdDisplay')) {
    const chk = (k: keyof DisplaySettings, label: string, title: string) => `<label title="${title}"><input type="checkbox" data-cd="${k}"${st[k] ? ' checked' : ''}> ${label}</label>`;
    const disp = document.createElement('div');
    disp.className = 'rgroup';
    disp.id = 'cdDisplay';
    disp.innerHTML =
      `<div class="rcol2">` +
      chk('countdown', 'Bar countdown', 'Time left in the current bar, under the last price') +
      chk('pdc', 'Previous day close', 'Line at the previous session’s close') +
      chk('hilo', 'High / low labels', 'Highest high and lowest low of the visible bars') +
      chk('sessions', 'Session breaks', 'Dashed line at each new day') +
      chk('watermark', 'Symbol watermark', 'Large symbol and timeframe behind the bars') +
      `<label title="Time zone for sessions and the previous day">Time zone <select data-cd="tz">${TZS.map((z) => `<option${z === st.tz ? ' selected' : ''}>${z}</option>`).join('')}</select></label>` +
      `</div><div class="rcap">Display</div>`;
    const col = document.createElement('div');
    col.className = 'rgroup';
    col.id = 'cdColours';
    const colours: Array<[ChartColorKey, string]> = [
      ['up', 'Up candles'],
      ['down', 'Down candles'],
      ['bg', 'Background'],
      ['grid', 'Grid'],
      ['text', 'Scale text'],
    ];
    col.innerHTML =
      `<div class="rcol2">${colours.map(([k, l]) => `<label><input type="color" data-cc="${k}" value="${st.colors[k] ?? DEFAULT_CHART_COLORS[k]}"> ${l}</label>`).join('')}<button type="button" data-cc-reset>Reset colours</button></div>` +
      `<div class="rcap">Colours</div>`;
    const snap = Array.from(pane.querySelectorAll<HTMLElement>(':scope > .rgroup')).find((g) => g.querySelector(':scope > .rcap')?.textContent?.trim() === 'Snapshot');
    pane.insertBefore(disp, snap ?? null);
    pane.insertBefore(col, snap ?? null);
    // Listeners sit on the inner column: the Chart ribbon moves it into a dropdown menu and drops the group element.
    const dispBody = disp.querySelector<HTMLElement>('.rcol2')!;
    const colBody = col.querySelector<HTMLElement>('.rcol2')!;
    dispBody.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement | HTMLSelectElement;
      const k = el.dataset.cd as keyof DisplaySettings | undefined;
      if (!k) return;
      st = { ...st, [k]: k === 'tz' ? el.value : (el as HTMLInputElement).checked };
      save();
    });
    colBody.addEventListener('input', (e) => {
      const el = e.target as HTMLInputElement;
      const k = el.dataset.cc as ChartColorKey | undefined;
      if (!k) return;
      st.colors[k] = el.value;
      setChartColors({ [k]: el.value });
      save();
    });
    // Templates / layouts carry the chart colours.
    registerTemplatePart('colors', {
      label: 'Chart colours',
      kind: 'display',
      get: () => ({ ...st.colors }),
      apply: (v) => {
        const c: Partial<Record<ChartColorKey, string>> = {};
        if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (k in DEFAULT_CHART_COLORS && typeof x === 'string' && /^#[0-9a-f]{6}$/i.test(x)) c[k as ChartColorKey] = x;
        st.colors = c;
        setChartColors({ ...DEFAULT_CHART_COLORS, ...c });
        for (const el of colBody.querySelectorAll<HTMLInputElement>('[data-cc]')) el.value = c[el.dataset.cc as ChartColorKey] ?? DEFAULT_CHART_COLORS[el.dataset.cc as ChartColorKey];
        save();
      },
    });
    colBody.addEventListener('click', (e) => {
      if (!(e.target as HTMLElement).closest('[data-cc-reset]')) return;
      st.colors = {};
      setChartColors(DEFAULT_CHART_COLORS);
      for (const el of colBody.querySelectorAll<HTMLInputElement>('[data-cc]')) el.value = DEFAULT_CHART_COLORS[el.dataset.cc as ChartColorKey];
      save();
    });
    // Export CSV next to Copy image.
    if (snap && !document.getElementById('cdCsv')) {
      const b = document.createElement('button');
      b.className = 'rbig';
      b.id = 'cdCsv';
      b.title = 'Save the bars on the chart as a CSV file';
      b.innerHTML = '<span>⬇</span>Export CSV';
      snap.querySelector('.rrow')?.append(b);
      b.addEventListener('click', () => {
        const bars = app.fp?.bars ?? [];
        if (!bars.length) return app.pushEvent({ ts: Date.now(), level: 'info', text: 'Export CSV: no bars on the chart yet.' });
        const blob = new Blob([barsToCsv(bars)], { type: 'text/csv' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${(app.feed?.symbol ?? 'chart').replace(/[^\w.-]+/g, '_')}_${coreTfLabel(app.cfg.timeframeMs)}.csv`;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      });
    }
  }

  // ── Overlay ──
  const label = (g: CanvasRenderingContext2D, text: string, x: number, y: number, bg: string, fg = '#fff', align: CanvasTextAlign = 'left') => {
    g.font = '11px system-ui, sans-serif';
    const w = g.measureText(text).width + 8;
    const x0 = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
    g.fillStyle = bg;
    g.fillRect(x0, y - 8, w, 16);
    g.fillStyle = fg;
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillText(text, x0 + 4, y);
  };
  const draw = (g: CanvasRenderingContext2D, t: ChartTransform) => {
    const bars = app.fp?.bars ?? [];
    chart.ownWatermark = st.watermark;
    if (!bars.length) return;
    const top = t.priceTop ?? 0;
    const tf = app.cfg.timeframeMs;
    g.save();
    if (st.watermark && app.feed) {
      g.font = '700 46px system-ui, sans-serif';
      g.fillStyle = 'rgba(255,255,255,0.05)';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      const mid = (top + t.priceBottom) / 2;
      g.fillText(app.feed.symbol, t.plotRight / 2, mid - 16);
      g.font = '600 20px system-ui, sans-serif';
      g.fillText(tf >= 86_400_000 ? `${tf / 86_400_000}D` : tf >= 3_600_000 ? `${tf / 3_600_000}h` : tf >= 60_000 ? `${tf / 60_000}m` : `${tf / 1000}s`, t.plotRight / 2, mid + 22);
    }
    if (st.sessions && !t.priceBased) {
      g.strokeStyle = 'rgba(160,160,160,0.25)';
      g.setLineDash([4, 4]);
      let day = '';
      for (let i = Math.max(0, t.first); i <= Math.min(bars.length - 1, t.last); i++) {
        const d = zoned(bars[i].start, st.tz).day;
        if (day && d !== day) {
          const x = Math.round(t.tsToX(bars[i].start)) + 0.5;
          g.beginPath();
          g.moveTo(x, top);
          g.lineTo(x, t.priceBottom);
          g.stroke();
        }
        day = d;
      }
      g.setLineDash([]);
    }
    if (st.pdc) {
      const pdc = previousDayClose(bars, st.tz);
      if (pdc !== undefined) {
        const y = Math.round(t.pToY(pdc)) + 0.5;
        if (y > top && y < t.priceBottom) {
          g.strokeStyle = 'rgba(255,213,79,0.7)';
          g.setLineDash([6, 4]);
          g.beginPath();
          g.moveTo(0, y);
          g.lineTo(t.plotRight, y);
          g.stroke();
          g.setLineDash([]);
          label(g, `PDC ${pdc}`, 4, y, 'rgba(255,213,79,0.85)', '#1a1000');
        }
      }
    }
    const series = t.series && t.series.length ? t.series : bars;
    if (st.hilo && series.length) {
      let hi = -Infinity, lo = Infinity, hiI = -1, loI = -1;
      for (let i = Math.max(0, t.first); i <= Math.min(series.length - 1, t.last); i++) {
        if (series[i].high > hi) [hi, hiI] = [series[i].high, i];
        if (series[i].low < lo) [lo, loI] = [series[i].low, i];
      }
      if (hiI >= 0) {
        const xh = t.barIndexToX(hiI);
        const xl = t.barIndexToX(loI);
        label(g, `H ${t.fmtPrice?.(hi) ?? hi}`, xh, t.pToY(hi) - 12, 'rgba(38,166,154,0.85)', '#fff', 'center');
        label(g, `L ${t.fmtPrice?.(lo) ?? lo}`, xl, t.pToY(lo) + 12, 'rgba(239,83,80,0.85)', '#fff', 'center');
      }
    }
    g.restore();
  };
  /**
   * Bar countdown on the price axis, right under the blue last-price tag (drawn in the axis layer, after the axis
   * labels — the plot overlay is covered by the axis). Only while the last bar is the one forming now.
   */
  const drawCountdown = (g: CanvasRenderingContext2D, t: ChartTransform, axisX: number, axisW: number) => {
    const bars = app.fp?.bars ?? [];
    const lastBar = bars[bars.length - 1];
    const tf = app.cfg.timeframeMs;
    if (!st.countdown || !app.feed || !lastBar || t.priceBased || !(tf > 0)) return;
    // Wall clock for live feeds; the feed's own clock (its latest trade) when they disagree — replays and the
    // synthetic demo run on simulated time.
    const lt = app.lastTrade?.ts;
    let now = Date.now();
    if ((app.replaying || now - lastBar.start >= tf || now < lastBar.start) && lt !== undefined) now = lt;
    if (now - lastBar.start >= tf || now < lastBar.start) return;
    const y = Math.round(t.pToY(t.lastPrice ?? lastBar.close)) + 8; // the last-price tag spans ±8 px
    if (y < (t.priceTop ?? 0) || y + 15 > t.priceBottom) return;
    g.save();
    g.fillStyle = '#0d47a1';
    g.fillRect(axisX, y, axisW, 15);
    g.fillStyle = '#e3f2fd';
    g.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    g.fillText(countdownText(lastBar.start, tf, now), axisX + 6, y + 8);
    g.restore();
  };
  const prevAxis = chart.axisLayer;
  chart.axisLayer = (g, t, axisX, axisW) => {
    prevAxis?.(g, t, axisX, axisW);
    if (!dead) drawCountdown(g, t, axisX, axisW);
  };
  // Destroy marks the layer dead instead of restoring the old chain head: a layer chained after this one
  // would otherwise be silently unhooked.
  let dead = false;
  const prev = chart.overlay;
  chart.overlay = (g, t) => {
    if (dead) return void prev?.(g, t);
    prev?.(g, t);
    draw(g, t);
  };
  // The countdown ticks every second.
  const timer = setInterval(() => {
    if (st.countdown && app.feed) app.dirty = true;
  }, 1000);

  return {
    destroy() {
      clearInterval(timer);
      dead = true;
      app.dirty = true;
      document.getElementById('cdDisplay')?.remove();
      document.getElementById('cdColours')?.remove();
      document.getElementById('cdCsv')?.remove();
    },
  };
}
