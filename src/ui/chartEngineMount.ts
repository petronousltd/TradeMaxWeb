import { OrderflowApp } from '../app';
import { CHART_TYPES, ChartType, ChartTypeParams, DEFAULT_TYPE_PARAMS, ScaleMode } from '../core/chartTypes';
import { MarketFeed } from '../feeds/feed';
import { chartTz, ChartView, CompareLine, CrosshairMode, tfLabel, tzShort } from './chart';
import { parseBarSpec } from '../core/footprint';
import { registerTemplatePart } from './templateRegistry';

/**
 * TradingView-style chart engine controls, injected into the Chart ribbon pane:
 * chart type (+ box/reversal parameters), price scale (auto/log/%/indexed, invert, lock ratio), crosshair & legend,
 * compare symbols, bar replay, time navigation, timeframe presets, snapshot → clipboard.
 * Settings persist in localStorage ("trademax.chartEngine").
 */
export interface ChartEngineContext {
  app: OrderflowApp;
  chart: ChartView;
  /** Builds a feed for a compare symbol (same factory the app uses). */
  makeFeed: (kind: string, symbol: string) => MarketFeed | undefined;
  /** Called after the timeframe select (#tf) was set to `ms`; should reconnect the primary feed. */
  setTimeframe: (ms: number) => void;
}

interface Persisted {
  chartType: ChartType;
  params: ChartTypeParams;
  scaleMode: ScaleMode;
  invert: boolean;
  lockRatio: boolean;
  crosshair: CrosshairMode;
  legend: boolean;
  /** Empty bars kept right of the live bar (future space). */
  futureBars: number;
  /** Time-axis zone ('' = this computer's). */
  displayTz: string;
}
const TZ_CHOICES: Array<[string, string]> = [
  ['', 'Your computer'],
  ['UTC', 'UTC'],
  ['Africa/Lagos', 'Lagos'],
  ['Africa/Johannesburg', 'Johannesburg'],
  ['Europe/London', 'London'],
  ['Europe/Berlin', 'Frankfurt'],
  ['America/New_York', 'New York'],
  ['America/Chicago', 'Chicago'],
  ['America/Los_Angeles', 'Los Angeles'],
  ['Asia/Dubai', 'Dubai'],
  ['Asia/Kolkata', 'Mumbai'],
  ['Asia/Singapore', 'Singapore'],
  ['Asia/Hong_Kong', 'Hong Kong'],
  ['Asia/Tokyo', 'Tokyo'],
  ['Australia/Sydney', 'Sydney'],
];
const FUTURE_CHOICES = [0, 5, 10, 20, 40, 80, 150];

const KEY = 'trademax.chartEngine';
const CMP_COLORS = ['#ffb74d', '#4fc3f7', '#ba68c8', '#aed581', '#f06292'];
const TF_PRESETS: Array<[number, string]> = [
  [10_000, '10s'],
  [30_000, '30s'],
  [60_000, '1m'],
  [180_000, '3m'],
  [300_000, '5m'],
  [900_000, '15m'],
  [1_800_000, '30m'],
  [3_600_000, '1h'],
  [14_400_000, '4h'],
  [86_400_000, '1D'],
];

/** Parses "45s", "2m", "4h", "1d" (or plain minutes) → ms; undefined if invalid. */
export function parseTimeframe(s: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhdSMHD]?)\s*$/.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = (m[2] || 'm').toLowerCase();
  const ms = n * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[unit];
  return ms >= 1000 ? Math.round(ms) : undefined;
}

export interface ChartEngineHandle {
  dispose(): void;
}

export function mountChartEngine(ctx: ChartEngineContext): ChartEngineHandle {
  const { app, chart } = ctx;
  const pane = document.querySelector<HTMLElement>('[data-rpane="chartR"]');
  if (!pane) throw new Error('Chart ribbon pane [data-rpane="chartR"] not found');
  const dirty = () => {
    app.dirty = true;
  };

  // ── Restore settings ────────────────────────────────────────────────────
  const saved = load();
  chart.chartType = saved.chartType;
  chart.typeParams = { ...DEFAULT_TYPE_PARAMS, ...saved.params };
  chart.scaleMode = saved.scaleMode;
  chart.invertScale = saved.invert;
  chart.lockRatio = saved.lockRatio;
  chart.crosshair = saved.crosshair;
  chart.legend = saved.legend;
  chart.futureBars = saved.futureBars;
  chart.displayTz = saved.displayTz;
  const persist = () =>
    store({
      chartType: chart.chartType,
      params: chart.typeParams,
      scaleMode: chart.scaleMode,
      invert: chart.invertScale,
      lockRatio: chart.lockRatio,
      crosshair: chart.crosshair,
      legend: chart.legend,
      futureBars: chart.futureBars,
      displayTz: chart.displayTz,
    });

  // ── Markup ──────────────────────────────────────────────────────────────
  const group = (cap: string, inner: string) => {
    const g = document.createElement('div');
    g.className = 'rgroup ce';
    g.innerHTML = `<div class="rrow">${inner}</div><div class="rcap">${cap}</div>`;
    pane.appendChild(g);
    return g;
  };
  const q = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const num = (id: string, value: number, title: string, step = 'any', w = 56) =>
    `<label data-for="${id}" title="${title}">${title.split(' (')[0]}<input id="${id}" type="number" step="${step}" min="0" value="${value}" style="width:${w}px" /></label>`;

  const p = chart.typeParams;
  group(
    'Style',
    `<label>Type <select id="ceType">${CHART_TYPES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
     <span class="ceParams" style="display:flex;gap:6px;align-items:center">
       <label data-for="renko" title="Renko box: ATR-sized or fixed">Box <select id="ceRenkoMode"><option value="atr">ATR</option><option value="fixed">Fixed</option></select></label>
       ${num('ceRenkoBox', p.renkoBox, 'Brick (fixed box size, price)')}
       ${num('ceAtrLen', p.atrLength, 'ATR len (bars for ATR boxes)', '1', 44)}
       ${num('ceRange', p.rangeSize, 'Range (bar size, price; 0 = ATR)')}
       ${num('ceLines', p.lineBreakLines, 'Lines (line-break count)', '1', 40)}
       ${num('ceKagi', p.kagiReversalPct, 'Rev % (Kagi reversal percent)', '0.05', 50)}
       ${num('ceBox', p.pnfBox, 'Box (P&F box size, price; 0 = ATR/2)')}
       ${num('ceRev', p.pnfReversal, 'Rev (P&F reversal, boxes)', '1', 40)}
       <label data-for="ceBase" title="Baseline price (blank = first visible close)">Base<input id="ceBase" type="number" step="any" style="width:70px" /></label>
     </span>`,
  );
  group(
    'Price scale',
    `<div class="rcol"><select id="ceScale" title="Price scale mode">
        <option value="auto">Auto (linear)</option><option value="log">Logarithmic</option><option value="percent">Percent</option><option value="indexed">Indexed to 100</option>
      </select>
      <label><input type="checkbox" id="ceInvert" /> Invert</label></div>
     <div class="rcol"><label title="Keep the price-to-bar ratio while zooming"><input type="checkbox" id="ceLock" /> Lock ratio</label>
      <label><input type="checkbox" id="ceLegend" /> Legend</label></div>`,
  );
  group(
    'Crosshair',
    `<select id="ceCross"><option value="normal">Cross</option><option value="dot">Dot</option><option value="magnet">Magnet (OHLC)</option><option value="off">Off</option></select>`,
  );
  group(
    'Compare',
    `<div class="rcol"><input id="ceCmpSym" placeholder="ETH or hyperliquid:ETH" title="Symbol on the current feed, or kind:symbol" style="width:130px" />
      <span id="ceCmpList" class="muted" style="font-size:10px;max-width:130px;overflow:hidden;white-space:nowrap"></span></div>
     <button class="rbig" id="ceCmpAdd" title="Overlay the symbol as a % line"><span>⇄</span>Add</button>
     <button class="rbig" id="ceCmpClear"><span>✕</span>Clear</button>`,
  );
  group(
    'Bar replay',
    `<button class="rbig" id="ceReplay" title="Click a bar on the chart to start replay from it"><span>⏪</span>Replay</button>
     <button class="rbig" id="ceReplayExit"><span>⏹</span>Exit</button>`,
  );
  group(
    'Time',
    `<div class="rcol"><input id="ceDate" type="datetime-local" step="1" style="width:170px" /><button id="ceGo">Go to date</button></div>
     <div class="rcol"><label title="Empty space right of the live candle — the time axis keeps counting into the future. You can also drag the chart left past the live candle."><input type="checkbox" id="ceFuture" /> Future space</label>
      <select id="ceFutureBars" title="How many empty bars to keep right of the live candle">${FUTURE_CHOICES.filter((n) => n > 0).map((n) => `<option value="${n}">${n} bars</option>`).join('')}</select></div>
     <button class="rbig" id="ceRealtime" title="Scroll to the latest bar"><span>⇥</span>Realtime</button>
     <button class="rbig" id="ceReset" title="Reset zoom and scroll"><span>⟲</span>Reset</button>`,
  );
  group(
    'Timeframe',
    `<div class="rcol"><select id="ceTf">${TF_PRESETS.map(([ms, l]) => `<option value="${ms}">${l}</option>`).join('')}<option value="custom">Custom…</option></select>
      <span style="display:flex;gap:4px"><input id="ceTfCustom" placeholder="45s · 2h · 1d" style="width:80px" /><button id="ceTfApply">Set</button></span></div>`,
  );
  group('Snapshot', `<button class="rbig" id="ceCopy" title="Copy the chart image to the clipboard"><span>📋</span>Copy image</button>`);

  // ── Chart type + parameters ─────────────────────────────────────────────
  const typeSel = q<HTMLSelectElement>('ceType');
  const paramVisibility: Record<string, ChartType[]> = {
    renko: ['renko'],
    ceRenkoBox: ['renko'],
    ceAtrLen: ['renko', 'range', 'pnf'],
    ceRange: ['range'],
    ceLines: ['lineBreak'],
    ceKagi: ['kagi'],
    ceBox: ['pnf'],
    ceRev: ['pnf'],
    ceBase: ['baseline'],
  };
  const syncParams = () => {
    // Document-wide: the Style group may have been moved into a ribbon dropdown menu.
    for (const el of document.querySelectorAll<HTMLElement>('.ceParams [data-for]')) {
      const show = paramVisibility[el.dataset.for!]?.includes(chart.chartType) ?? false;
      el.hidden = !show || (el.dataset.for === 'ceRenkoBox' && chart.typeParams.renkoMode === 'atr');
      el.style.display = el.hidden ? 'none' : '';
    }
  };
  const modeRadio = (v: string) => document.querySelector<HTMLInputElement>(`input[name="mode"][value="${v}"]`);
  const selectCandlesMode = () => {
    const r = modeRadio('candles');
    if (r && !r.checked) {
      r.checked = true;
      r.dispatchEvent(new Event('change', { bubbles: true }));
    }
    chart.opts.mode = 'candles';
  };
  typeSel.value = chart.chartType;
  if (chart.chartType !== 'candles') selectCandlesMode();
  typeSel.addEventListener('change', () => {
    chart.chartType = typeSel.value as ChartType;
    selectCandlesMode();
    syncParams();
    persist();
    dirty();
  });
  modeRadio('footprint')?.addEventListener('change', () => {
    chart.chartType = 'candles';
    typeSel.value = 'candles';
    syncParams();
    persist();
    dirty();
  });
  const renkoMode = q<HTMLSelectElement>('ceRenkoMode');
  renkoMode.value = chart.typeParams.renkoMode;
  renkoMode.addEventListener('change', () => {
    chart.typeParams = { ...chart.typeParams, renkoMode: renkoMode.value as 'atr' | 'fixed' };
    syncParams();
    persist();
    dirty();
  });
  const numInputs: Array<[HTMLInputElement, keyof ChartTypeParams]> = [];
  const bindNum = (id: string, key: keyof ChartTypeParams, optional = false) => {
    const el = q<HTMLInputElement>(id);
    numInputs.push([el, key]);
    const cur = chart.typeParams[key];
    if (typeof cur === 'number') el.value = String(cur);
    el.addEventListener('change', () => {
      const v = el.value.trim() === '' ? undefined : Number(el.value);
      if (v !== undefined && !(v >= 0)) return;
      if (v === undefined && !optional) return;
      chart.typeParams = { ...chart.typeParams, [key]: v };
      persist();
      dirty();
    });
  };
  bindNum('ceRenkoBox', 'renkoBox');
  bindNum('ceAtrLen', 'atrLength');
  bindNum('ceRange', 'rangeSize');
  bindNum('ceLines', 'lineBreakLines');
  bindNum('ceKagi', 'kagiReversalPct');
  bindNum('ceBox', 'pnfBox');
  bindNum('ceRev', 'pnfReversal');
  bindNum('ceBase', 'baseline', true);
  syncParams();

  // ── Indicator templates: chart mode (footprint/candles) + chart type and its parameters ──
  registerTemplatePart('chart', {
    label: 'Chart display',
    kind: 'display',
    get: () => ({
      mode: modeRadio('footprint')?.checked ? 'footprint' : 'candles',
      chartType: chart.chartType,
      params: JSON.parse(JSON.stringify(chart.typeParams)) as ChartTypeParams,
    }),
    apply: (st) => {
      const v = (st && typeof st === 'object' ? st : {}) as { mode?: unknown; chartType?: unknown; params?: unknown };
      if (v.mode === 'footprint') {
        const r = modeRadio('footprint');
        if (r && !r.checked) {
          r.checked = true;
          r.dispatchEvent(new Event('change', { bubbles: true })); // main.ts → chart.opts; the listener above → candles type
        }
        return;
      }
      chart.chartType = CHART_TYPES.some(([t]) => t === v.chartType) ? (v.chartType as ChartType) : 'candles';
      chart.typeParams = { ...DEFAULT_TYPE_PARAMS, ...(v.params && typeof v.params === 'object' ? (v.params as Partial<ChartTypeParams>) : {}) };
      typeSel.value = chart.chartType;
      renkoMode.value = chart.typeParams.renkoMode;
      for (const [el, key] of numInputs) {
        const cur = chart.typeParams[key];
        el.value = typeof cur === 'number' ? String(cur) : '';
      }
      selectCandlesMode();
      syncParams();
      persist();
      dirty();
    },
  });

  // ── Scale / crosshair / legend ──────────────────────────────────────────
  const scaleSel = q<HTMLSelectElement>('ceScale');
  const invert = q<HTMLInputElement>('ceInvert');
  const lock = q<HTMLInputElement>('ceLock');
  const legend = q<HTMLInputElement>('ceLegend');
  const cross = q<HTMLSelectElement>('ceCross');
  const syncScale = () => {
    scaleSel.value = chart.scaleMode;
    invert.checked = chart.invertScale;
    lock.checked = chart.lockRatio;
    legend.checked = chart.legend;
    cross.value = chart.crosshair;
  };
  syncScale();
  scaleSel.addEventListener('change', () => {
    chart.scaleMode = scaleSel.value as ScaleMode;
    persist();
    dirty();
  });
  invert.addEventListener('change', () => {
    chart.invertScale = invert.checked;
    persist();
    dirty();
  });
  lock.addEventListener('change', () => {
    chart.lockRatio = lock.checked;
    persist();
    dirty();
  });
  legend.addEventListener('change', () => {
    chart.legend = legend.checked;
    persist();
    dirty();
  });
  cross.addEventListener('change', () => {
    chart.crosshair = cross.value as CrosshairMode;
    persist();
    dirty();
  });
  // Future space: the switch keeps the last chosen size (default 20 bars).
  const fut = q<HTMLInputElement>('ceFuture');
  const futN = q<HTMLSelectElement>('ceFutureBars');
  let lastFuture = chart.futureBars > 0 ? chart.futureBars : 20;
  fut.checked = chart.futureBars > 0;
  futN.value = String(lastFuture);
  futN.disabled = !fut.checked;
  const applyFuture = () => {
    lastFuture = Number(futN.value) || 20;
    chart.futureBars = fut.checked ? lastFuture : 0;
    futN.disabled = !fut.checked;
    persist();
    dirty();
  };
  fut.addEventListener('change', applyFuture);
  futN.addEventListener('change', applyFuture);
  // Time-zone dropdown: the "UTC+1 ▾" label at the right end of the time axis opens it (above the corner).
  let tzMenu: HTMLDivElement | undefined;
  const closeTz = () => {
    tzMenu?.remove();
    tzMenu = undefined;
  };
  chart.onTzClick = (cx, cy) => {
    if (tzMenu) return closeTz();
    const m = document.createElement('div');
    m.className = 'ce-tzmenu';
    m.innerHTML = TZ_CHOICES.map(([z, name]) => {
      const zone = chartTz(z);
      const on = chart.displayTz === z;
      return `<button data-tz="${z}" class="${on ? 'on' : ''}"><span>${on ? '✓ ' : ''}${name}${z ? '' : ` (${zone})`}</span><span class="ce-tzoff">${tzShort(zone)}</span></button>`;
    }).join('');
    Object.assign(m.style, { position: 'fixed', zIndex: '9999', right: `${Math.max(4, window.innerWidth - cx)}px`, bottom: `${Math.max(4, window.innerHeight - cy + 2)}px` });
    m.addEventListener('mousedown', (e) => e.stopPropagation());
    m.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-tz]');
      if (!b) return;
      chart.displayTz = b.dataset.tz ?? '';
      persist();
      dirty();
      closeTz();
    });
    document.body.appendChild(m);
    tzMenu = m;
    setTimeout(() => document.addEventListener('mousedown', closeTz, { once: true }), 0);
  };
  if (!document.getElementById('ce-tz-style')) {
    const st = document.createElement('style');
    st.id = 'ce-tz-style';
    st.textContent = `.ce-tzmenu{background:#1b1f24;border:1px solid #3a4250;border-radius:6px;padding:4px;display:flex;flex-direction:column;max-height:70vh;overflow:auto;box-shadow:0 6px 18px rgba(0,0,0,.5);min-width:220px}
.ce-tzmenu button{display:flex;justify-content:space-between;gap:14px;background:none;border:0;color:#d0d6de;padding:5px 8px;text-align:left;cursor:pointer;font-size:12px;border-radius:4px}
.ce-tzmenu button:hover{background:#2a313a}.ce-tzmenu button.on{color:#f2b705;font-weight:600}.ce-tzoff{color:#8b95a3}`;
    document.head.append(st);
  }
  // Price-axis A / L / % buttons drawn by the chart.
  chart.onSettingsChange = () => {
    syncScale();
    persist();
  };
  chart.onInvalidate = dirty;

  // ── Compare symbols ─────────────────────────────────────────────────────
  interface CmpEntry {
    feed: MarketFeed;
    line: CompareLine;
  }
  const compares: CmpEntry[] = [];
  const cmpList = q<HTMLElement>('ceCmpList');
  const syncCompares = () => {
    chart.compares = compares.map((c) => c.line);
    cmpList.textContent = compares.map((c) => c.line.label).join(', ');
    dirty();
  };
  q('ceCmpAdd').addEventListener('click', () => {
    const raw = q<HTMLInputElement>('ceCmpSym').value.trim();
    if (!raw) return;
    if (compares.length >= CMP_COLORS.length) return alert(`At most ${CMP_COLORS.length} compare symbols.`);
    const currentKind = (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'synthetic';
    const [kind, symbol] = raw.includes(':') ? (raw.split(':', 2) as [string, string]) : [currentKind, raw];
    const feed = ctx.makeFeed(kind.trim(), symbol.trim());
    if (!feed) return;
    // Last price per second, so any main timeframe can sample it.
    const secs: number[] = [];
    const px: number[] = [];
    feed.onTrade((t) => {
      const s = Math.floor(t.ts / 1000);
      const n = secs.length;
      if (n && secs[n - 1] === s) px[n - 1] = t.price;
      else if (!n || s > secs[n - 1]) {
        secs.push(s);
        px.push(t.price);
        if (secs.length > 300_000) {
          secs.splice(0, 50_000);
          px.splice(0, 50_000);
        }
      }
      dirty();
    });
    feed.onBook(() => undefined);
    feed.onStatus(() => undefined);
    const color = CMP_COLORS[compares.length % CMP_COLORS.length];
    const line: CompareLine = {
      label: `${feed.symbol || symbol}`,
      color,
      closeAt: (ts) => {
        // Close of the main bar [ts, ts+tf): last compare print before the bar ends.
        const end = Math.floor((ts + app.cfg.timeframeMs - 1) / 1000);
        let lo = 0;
        let hi = secs.length - 1;
        if (hi < 0 || secs[0] > end) return undefined;
        while (lo < hi) {
          const m = (lo + hi + 1) >> 1;
          if (secs[m] <= end) lo = m;
          else hi = m - 1;
        }
        return px[lo];
      },
    };
    feed.start();
    compares.push({ feed, line });
    syncCompares();
  });
  const clearCompares = () => {
    for (const c of compares) c.feed.stop();
    compares.length = 0;
    syncCompares();
  };
  q('ceCmpClear').addEventListener('click', clearCompares);

  // ── Bar replay ──────────────────────────────────────────────────────────
  const host = (document.getElementById('chart') as HTMLCanvasElement).parentElement!;
  const bar = document.createElement('div');
  bar.className = 'ceReplayBar';
  bar.hidden = true;
  bar.style.cssText =
    'position:absolute;left:50%;bottom:30px;transform:translateX(-50%);z-index:5;display:flex;gap:4px;align-items:center;' +
    'background:rgba(14,21,32,0.92);border:1px solid #2a3446;border-radius:6px;padding:4px 8px;font-size:12px;color:#f1e6d6';
  bar.innerHTML = `<span style="color:#42a5f5;font-weight:600">REPLAY</span>
    <button data-r="back" title="Step back">◀</button><button data-r="play" title="Play / pause">⏯</button><button data-r="fwd" title="Step forward">▶</button>
    <select data-r="speed" title="Bars per second"><option value="1">1×</option><option value="3">3×</option><option value="10">10×</option></select>
    <span data-r="pos" style="min-width:90px;text-align:center"></span><button data-r="exit" title="Exit replay">✕</button>`;
  host.appendChild(bar);
  const rq = <T extends HTMLElement>(r: string) => bar.querySelector<T>(`[data-r="${r}"]`)!;
  let timer: ReturnType<typeof setInterval> | undefined;
  const total = () => app.fp?.bars.length ?? 0;
  const showPos = () => {
    rq('pos').textContent = chart.replayIndex === undefined ? '' : `bar ${chart.replayIndex + 1} / ${total()}`;
    rq('play').textContent = timer ? '⏸' : '⏯';
  };
  const pause = () => {
    clearInterval(timer);
    timer = undefined;
    showPos();
  };
  const step = (d: number) => {
    if (chart.replayIndex === undefined) return;
    const n = total();
    const next = Math.max(0, Math.min(n - 1, chart.replayIndex + d));
    if (next === chart.replayIndex && d > 0) pause();
    chart.replayIndex = next;
    chart.offset = 0;
    showPos();
    dirty();
  };
  const play = () => {
    if (timer) return pause();
    if (chart.replayIndex === undefined) return;
    timer = setInterval(() => step(1), 1000 / Number(rq<HTMLSelectElement>('speed').value));
    showPos();
  };
  const exitReplay = () => {
    pause();
    chart.pickHandler = undefined;
    chart.replayIndex = undefined;
    bar.hidden = true;
    dirty();
  };
  rq('back').addEventListener('click', () => step(-1));
  rq('fwd').addEventListener('click', () => step(1));
  rq('play').addEventListener('click', play);
  rq('exit').addEventListener('click', exitReplay);
  rq('speed').addEventListener('change', () => {
    if (timer) {
      pause();
      play();
    }
  });
  q('ceReplay').addEventListener('click', () => {
    if (!total()) return alert('Start a feed first — replay runs over the loaded bars.');
    pause();
    chart.replayIndex = undefined;
    chart.pickHandler = (ts) => {
      const bars = app.fp.bars;
      let lo = 0;
      let hi = bars.length - 1;
      while (lo < hi) {
        const m = (lo + hi + 1) >> 1;
        if (bars[m].start <= ts) lo = m;
        else hi = m - 1;
      }
      chart.replayIndex = lo;
      chart.offset = 0;
      bar.hidden = false;
      showPos();
      dirty();
    };
    dirty();
  });
  q('ceReplayExit').addEventListener('click', exitReplay);

  // ── Time navigation ─────────────────────────────────────────────────────
  q('ceGo').addEventListener('click', () => {
    const v = q<HTMLInputElement>('ceDate').value;
    const ts = v ? new Date(v).getTime() : NaN;
    if (!Number.isFinite(ts)) return;
    chart.scrollToTs(ts);
    dirty();
  });
  q('ceRealtime').addEventListener('click', () => {
    chart.offset = 0;
    dirty();
  });
  q('ceReset').addEventListener('click', () => {
    chart.resetView();
    dirty();
  });

  // ── Timeframe ───────────────────────────────────────────────────────────
  const tfSel = q<HTMLSelectElement>('ceTf');
  const homeTf = document.getElementById('tf') as HTMLSelectElement | null;
  const syncTf = () => {
    const ms = app.cfg.timeframeMs;
    const preset = TF_PRESETS.find(([v]) => v === ms);
    tfSel.value = preset ? String(ms) : 'custom';
    if (!preset) q<HTMLInputElement>('ceTfCustom').value = tfLabel(ms);
  };
  syncTf();
  let applying = false;
  const applyTf = (ms: number) => {
    if (homeTf) {
      if (!Array.from(homeTf.options).some((o) => Number(o.value) === ms)) {
        const o = document.createElement('option');
        o.value = String(ms);
        o.textContent = tfLabel(ms);
        homeTf.appendChild(o);
      }
      homeTf.value = String(ms);
      applying = true; // the Home TF listener below must not restart the feed a second time
      homeTf.dispatchEvent(new Event('change', { bubbles: true }));
      applying = false;
    }
    exitReplay();
    ctx.setTimeframe(ms);
    dirty();
  };
  tfSel.addEventListener('change', () => {
    if (tfSel.value === 'custom') return q<HTMLInputElement>('ceTfCustom').focus();
    applyTf(Number(tfSel.value));
  });
  q('ceTfApply').addEventListener('click', () => {
    const ms = parseTimeframe(q<HTMLInputElement>('ceTfCustom').value);
    if (ms === undefined) return alert('Timeframe like 10s, 45s, 2m, 4h or 1d');
    tfSel.value = 'custom';
    applyTf(ms);
  });
  homeTf?.addEventListener('change', () => {
    // Non-time bars ("bars:volume:0:1"): their nominal minutes stand in for the timeframe.
    const bars = parseBarSpec(homeTf.value);
    const ms = bars ? bars.minutes * 60_000 : Number(homeTf.value);
    const preset = TF_PRESETS.find(([v]) => v === ms);
    tfSel.value = preset ? String(ms) : 'custom';
    // Home TF, the legend picker, the command palette … all change #tf: apply it to the running chart right away
    // (it used to take effect only on the next Connect).
    const sameBars = JSON.stringify(bars ?? null) === JSON.stringify(app.cfg.bars ?? null);
    if (!applying && app.feed && ms > 0 && (ms !== app.cfg.timeframeMs || !sameBars)) {
      exitReplay();
      ctx.setTimeframe(ms);
      dirty();
    }
  });

  // ── Snapshot → clipboard ────────────────────────────────────────────────
  const copyBtn = q<HTMLButtonElement>('ceCopy');
  copyBtn.addEventListener('click', () => {
    const c = document.getElementById('chart') as HTMLCanvasElement;
    const label = copyBtn.lastChild!;
    const flash = (t: string) => {
      label.textContent = t;
      setTimeout(() => (label.textContent = 'Copy image'), 1500);
    };
    c.toBlob(async (b) => {
      if (!b) return flash('Failed');
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': b })]);
        flash('Copied ✓');
      } catch (e) {
        console.warn('clipboard write failed', e);
        flash('Not allowed');
      }
    }, 'image/png');
  });

  // Keep the timeframe selector in step with reconnects done elsewhere.
  const tfPoll = setInterval(() => {
    if (document.activeElement !== tfSel) syncTf();
    if (chart.replayIndex !== undefined && !bar.hidden) showPos();
  }, 1000);

  return {
    dispose() {
      exitReplay();
      clearCompares();
      clearInterval(tfPoll);
      bar.remove();
      for (const g of pane.querySelectorAll('.rgroup.ce')) g.remove();
    },
  };
}

function load(): Persisted {
  const d: Persisted = { chartType: 'candles', params: { ...DEFAULT_TYPE_PARAMS }, scaleMode: 'auto', invert: false, lockRatio: false, crosshair: 'normal', legend: true, futureBars: 20, displayTz: '' };
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return d;
    const v = JSON.parse(raw) as Partial<Persisted>;
    return {
      chartType: CHART_TYPES.some(([t]) => t === v.chartType) ? v.chartType! : d.chartType,
      params: { ...d.params, ...(v.params ?? {}) },
      scaleMode: (['auto', 'log', 'percent', 'indexed'] as const).includes(v.scaleMode as ScaleMode) ? v.scaleMode! : d.scaleMode,
      invert: !!v.invert,
      lockRatio: !!v.lockRatio,
      crosshair: (['normal', 'dot', 'magnet', 'off'] as const).includes(v.crosshair as CrosshairMode) ? v.crosshair! : d.crosshair,
      legend: v.legend !== false,
      futureBars: typeof v.futureBars === 'number' && FUTURE_CHOICES.includes(v.futureBars) ? v.futureBars : d.futureBars,
      displayTz: typeof v.displayTz === 'string' && TZ_CHOICES.some(([z]) => z === v.displayTz) ? v.displayTz : d.displayTz,
    };
  } catch {
    return d;
  }
}

function store(v: Persisted): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}
