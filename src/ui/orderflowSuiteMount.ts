/**
 * Mounts the order-flow suite:
 *  - "Order-flow suite" group in the Indicators ribbon pane: one toggle + ⚙ settings popover per indicator;
 *  - settings persisted to localStorage 'trademax.ofSuite.v1';
 *  - wraps app.plugins.onTrade (the plugin host survives reconnects) to feed every trade; a bar is closed
 *    when the footprint aggregator starts a new bar;
 *  - chains chart.overlay (keeps the previous layers);
 *  - alerts → app.pushEvent({ level: 'signal' }) while the feed is live (backfill/replay rebuilds stay quiet);
 *  - resets when the feed / symbol changes (app.fp identity checked on every trade and polled every second).
 *
 * Usage (end of src/main.ts):  mountOrderflowSuite({ app, chart });
 */
import './orderflowSuite.css';
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import type { FootprintAggregator } from '../core/footprint';
import { FootprintBar, PriceGrid, Trade } from '../core/types';
import { defaultSuiteSettings, mergeSuiteSettings, OrderflowSuite, SuiteIndicatorId, SuiteSettings } from '../indicators/orderflowSuite';
import { drawOrderflowSuite } from './orderflowSuiteLayer';
import { registerTemplatePart } from './templateRegistry';
import { catalogEntry } from '../feeds/health';

const STORAGE_KEY = 'trademax.ofSuite.v1';

type Field =
  | { key: string; label: string; type: 'number'; min?: number; max?: number; step?: number }
  | { key: string; label: string; type: 'bool' }
  | { key: string; label: string; type: 'color' }
  | { key: string; label: string; type: 'select'; options: string[] };

interface Meta {
  id: SuiteIndicatorId;
  name: string;
  short: string;
  help: string;
  fields: Field[];
}

const num = (key: string, label: string, min?: number, max?: number, step?: number): Field => ({ key, label, type: 'number', min, max, step });
const bool = (key: string, label: string): Field => ({ key, label, type: 'bool' });
const color = (key: string, label: string): Field => ({ key, label, type: 'color' });
const COLORS = [color('bullColor', 'Bull colour'), color('bearColor', 'Bear colour')];

export const SUITE_META: Meta[] = [
  {
    id: 'bigPrints',
    name: 'Big Print Absorption',
    short: 'Big prints',
    help: 'Prints ≥ mean + k·σ of all prints in the last N closed bars. One circle per side per bar at the price of the largest qualifying print; size ∝ √volume; label = total qualifying volume. Auto k (default): with k left at 2, crypto venues use k = 2.5 (their many small prints would flood the chart at 2) and futures / bridges keep 2; type another k, or untick Auto k, to override. The Chart density setting (View ribbon) also thins overlapping bubbles on screen — detection and alerts are unaffected.',
    fields: [bool('kAuto', 'Auto k (2 futures · 2.5 crypto)'), num('k', 'k (σ multiple; 2 = auto)', 0.5, 10, 0.1), num('lookback', 'Lookback bars', 5, 2000, 1), num('minVolume', 'Min print volume', 0, undefined, 0.001), num('minSamples', 'Min population', 2, 100000, 1), { key: 'source', label: 'Print source', type: 'select', options: ['parent', 'trades'] }, num('parentWindowMs', 'Parent merge window ms', 1, 1000, 1), ...COLORS],
  },
  {
    id: 'deltaSurge',
    name: 'Delta Surge',
    short: 'Δ surge',
    help: 'Arrow when bar delta rises (or falls) for N consecutive bars; optional minimum |delta| and sign requirement.',
    fields: [num('bars', 'Consecutive bars', 1, 20, 1), num('minDelta', 'Min |delta|', 0, undefined, 0.001), bool('requireSign', 'Require matching sign'), ...COLORS],
  },
  {
    id: 'hvnLevels',
    name: 'HVN Levels',
    short: 'HVN',
    help: 'High-volume nodes of the session or rolling profile as S/R. Reaction = bar opens on one side, trades into the level and closes ≥ X rows back away.',
    fields: [{ key: 'mode', label: 'Profile', type: 'select', options: ['session', 'rolling'] }, num('rollingBars', 'Rolling bars', 5, 3000, 1), num('maxLevels', 'Max levels', 1, 30, 1), num('rejectRows', 'Reject rows', 0, 100, 1), num('cooldownBars', 'Alert cooldown bars', 0, 500, 1), color('bullColor', 'Level / support colour'), color('bearColor', 'Resistance colour')],
  },
  {
    id: 'imbZones',
    name: 'Imbalance Zones',
    short: 'Imb zones',
    help: 'Stacked diagonal imbalances (≥ stack rows at ≥ ratio) become zones extended right until price trades back into them. Label = mean ratio · volume; opacity = strength.',
    fields: [num('ratio', 'Ratio (3 = 300%)', 1.1, 50, 0.1), num('stack', 'Min stack rows', 2, 20, 1), num('minVolume', 'Min cell volume', 0, undefined, 0.001), bool('keepTouched', 'Keep touched zones'), num('maxZones', 'Max zones', 5, 1000, 1), ...COLORS],
  },
  {
    id: 'dirPoc',
    name: 'Directional POC Pivots',
    short: 'Dir POC',
    help: 'Extreme: POC at the bar high (low) with POC delta ≥ min and bar delta in the same direction. Pivot: bar POC is a swing high/low of POCs (confirmed N bars later). Levels project right until revisited.',
    fields: [bool('useExtreme', 'Extreme POC'), bool('usePivots', 'POC pivots'), num('edgeRows', 'Edge rows', 0, 20, 1), num('minRangeRows', 'Min bar range rows', 1, 100, 1), num('minPocDelta', 'Min POC delta ratio', 0, 1, 0.05), num('minPocShare', 'Min POC volume share', 0, 1, 0.01), num('pivotStrength', 'Pivot strength', 1, 20, 1), ...COLORS],
  },
  {
    id: 'pressure',
    name: 'Pressure Toolkit',
    short: 'Pressure',
    help: 'Pressure bubbles (cells ≥ percentile of the window), absorption dots with lines until broken, big trades (from Big Print Absorption) and round-number levels with cross alerts.',
    fields: [bool('bubbles', 'Pressure bubbles'), num('percentile', 'Bubble percentile', 50, 100, 0.5), num('bubbleLookback', 'Bubble window bars', 2, 1000, 1), num('bubblesPerBar', 'Max bubbles per bar', 1, 20, 1), bool('absorption', 'Absorption dots/lines'), num('absBreakRows', 'Break rows', 1, 100, 1), bool('bigTrades', 'Big trades'), bool('roundLevels', 'Round numbers'), num('roundStep', 'Round step (0 = auto)', 0, undefined, 0.0001), ...COLORS, color('roundColor', 'Round-number colour')],
  },
  {
    id: 'pulse',
    name: 'Pulse Arrows',
    short: 'Pulse',
    help: 'D = delta flip, S = stacked imbalance, A = absorption at the extreme, C = CVD divergence. Higher sensitivity = more arrows. Opposite signals on one bar cancel.',
    fields: [bool('deltaFlip', 'D: delta flip'), bool('stackedImb', 'S: stacked imbalance'), bool('absorption', 'A: absorption'), bool('cvdDiv', 'C: CVD divergence'), num('sensitivity', 'Sensitivity', 0.25, 4, 0.05), num('divLookback', 'Divergence lookback', 2, 200, 1), ...COLORS],
  },
  {
    id: 'nakedSwings',
    name: 'Naked Swing Levels',
    short: 'Naked swings',
    help: 'Fractal swing highs/lows (strength N each side, confirmed N bars later) that price has not traded back to. Alerts on breakout (close beyond) and retest (trade back, close holds).',
    fields: [num('strength', 'Fractal strength', 1, 20, 1), { key: 'onTouch', label: 'When touched', type: 'select', options: ['fade', 'remove'] }, num('maxLevels', 'Max levels per side', 1, 200, 1), color('bullColor', 'Swing-low colour'), color('bearColor', 'Swing-high colour')],
  },
];

function loadSettings(): SuiteSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? mergeSuiteSettings(JSON.parse(raw)) : defaultSuiteSettings();
  } catch {
    return defaultSuiteSettings();
  }
}

export interface OrderflowSuiteHandle {
  suite: OrderflowSuite;
  settings: SuiteSettings;
  save(): void;
  /** Indicator-template state (deep copy of the settings). */
  getState(): unknown;
  /** Replaces the settings (sanitised), repaints the toggles, closes the popover, persists and rebuilds. */
  applyState(state: unknown): void;
  /**
   * First bar start whose big-print statistic was built from real trade prints (enough samples) since the last reset;
   * undefined when the suite has seen no real prints (candle history, Hyperliquid, …). Read by the setup engine.
   */
  realFrom(): number | undefined;
}

/** Longest stretch of history seeding before the page gets to draw and handle input. */
const SEED_SLICE_MS = 8;
/**
 * Closed bars replayed into a new suite: the same depth rebuild() replays (OrderflowSuite maxHistory, 2000), so
 * a settings change gives the same picture. Every marker list is capped at 2000 or fewer; seeding all 20 000
 * bars of a deep chart cost about 1 ms a bar (about 20 s of work, mostly the HVN profile) for nothing visible.
 */
const SEED_MAX_BARS = 2000;
/** Bars per seed() call inside a slice (the clock is checked between calls). */
const SEED_CHUNK = 4; // ~1 ms a bar on a busy 1m chart
/** Runs `f` as a new task right away (a MessageChannel message: not clamped like nested timers). */
const nextTask = (() => {
  if (typeof MessageChannel === 'undefined') return (f: () => void) => void setTimeout(f, 0);
  const ch = new MessageChannel();
  const q: Array<() => void> = [];
  ch.port1.onmessage = () => q.shift()?.();
  return (f: () => void) => {
    q.push(f);
    ch.port2.postMessage(0);
  };
})();

export function mountOrderflowSuite(ctx: { app: OrderflowApp; chart: ChartView }): OrderflowSuiteHandle {
  const { app, chart } = ctx;
  const settings = loadSettings();
  const suite = new OrderflowSuite(app.grid ?? new PriceGrid(1), settings, {
    sessionKeyOf: (b) => app.sessionOf(b),
    isCrypto: () => catalogEntry(app.feed?.feedKind ?? '')?.group === 'crypto',
  });
  suite.onAlert = (a) => {
    if (app.status.state !== 'live') return;
    const name = SUITE_META.find((m) => m.id === a.source)?.name ?? a.source;
    app.pushEvent({ ts: a.ts, level: 'signal', text: `[${name}] ${a.text}` });
  };
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      /* storage unavailable */
    }
  };

  let fp: FootprintAggregator | undefined;
  let realFrom: number | undefined;
  // app.tradeFp = the aggregator trades are being added to: during a trade-history replay that is the
  // replay target (app.fp still holds the candle bars until the replay swaps it in), so the suite resets
  // once onto the replayed bars and receives every historical print.
  // History is seeded in slices of SEED_SLICE_MS so a new chart (20 000 bars) never freezes the page: the
  // whole replay used to run in one go (about 3 s on 1m). Live prints that arrive meanwhile wait in `queued`
  // and are applied, in order, right after the last closed bar, so the results are the same as a one-shot seed.
  let seedJob = 0;
  let queued: Array<[Trade, FootprintBar]> | undefined;
  const applyTrade = (t: Trade, bar: FootprintBar) => {
    suite.onTrade(t, bar);
    if (realFrom === undefined && suite.bigPrints.stats.n >= settings.bigPrints.minSamples) realFrom = bar.start;
  };
  const seedSliced = (bars: FootprintBar[]) => {
    const job = ++seedJob;
    queued = [];
    let i = 0;
    let lastPaint = performance.now();
    const step = () => {
      if (job !== seedJob) return; // the chart changed again: a newer job owns the suite
      const t0 = performance.now();
      try {
        while (i < bars.length && performance.now() - t0 < SEED_SLICE_MS) {
          const end = Math.min(bars.length, i + SEED_CHUNK);
          suite.seed(bars.slice(i, end));
          i = end;
        }
      } catch (e) {
        console.error('[orderflow suite]', e);
        i = bars.length;
      }
      if (i < bars.length) {
        if (t0 - lastPaint > 250) {
          lastPaint = t0;
          app.dirty = true; // markers fill in as the history is read
        }
        nextTask(step);
        return;
      }
      const q = queued ?? [];
      queued = undefined;
      for (const [t, bar] of q) {
        try {
          applyTrade(t, bar);
        } catch (e) {
          console.error('[orderflow suite]', e);
        }
      }
      app.dirty = true;
    };
    step();
  };
  const sync = (): boolean => {
    const cur = app.fp ? app.tradeFp : undefined;
    if (cur === fp) return false;
    fp = cur;
    realFrom = undefined;
    seedJob++;
    queued = undefined;
    suite.reset(app.grid ?? new PriceGrid(1));
    if (fp) seedSliced(fp.bars.slice(Math.max(0, fp.bars.length - 1 - SEED_MAX_BARS), -1));
    app.dirty = true;
    return true;
  };
  sync();
  setInterval(sync, 1000);
  // Replay finished (still quiet; app.fp is now the replayed aggregator, the same object): resync + repaint.
  window.addEventListener('trademax:history-replayed', () => {
    sync();
    app.dirty = true;
  });

  const host = app.plugins;
  const orig = host.onTrade.bind(host);
  host.onTrade = (t: Trade) => {
    orig(t);
    try {
      sync();
      const bar = fp?.last;
      if (bar) {
        if (queued) queued.push([t, bar]);
        else applyTrade(t, bar);
      }
    } catch (e) {
      console.error('[orderflow suite]', e); // never break the trade pipeline
    }
  };

  // The chart's generic HVN/LVN bands yield while the HVN Levels indicator draws the nodes.
  chart.claim('nodes', 'hvnLevels', () => suite.settings.hvnLevels.enabled);
  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    try {
      drawOrderflowSuite(g, tr, suite);
      drawWaitingHints(g, suite, app.fp?.bars ?? []);
    } catch (e) {
      console.error('[orderflow suite]', e);
    }
  };

  // ── Ribbon group ──
  const paints: Array<() => void> = [];
  let rebuildTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleRebuild = () => {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      suite.rebuild();
      app.dirty = true;
    }, 250);
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup ofsGroup';
    const grid = document.createElement('div');
    grid.className = 'ofsGrid';
    for (const m of SUITE_META) {
      const item = document.createElement('div');
      item.className = 'ofsItem';
      item.dataset.ofs = m.id;
      const tog = document.createElement('button');
      tog.className = 'ofsTog';
      tog.textContent = m.short;
      tog.title = `${m.name} — ${m.help}`;
      const gear = document.createElement('button');
      gear.className = 'ofsGear';
      gear.textContent = '⚙';
      gear.title = `${m.name} settings`;
      const paint = () => item.classList.toggle('on', settings[m.id].enabled);
      tog.addEventListener('click', () => {
        settings[m.id].enabled = !settings[m.id].enabled;
        paint();
        save();
        app.dirty = true;
      });
      gear.addEventListener('click', (e) => {
        e.stopPropagation();
        openPopover(m, gear, () => {
          paint();
          save();
          app.dirty = true;
        }, (needsRebuild) => {
          save();
          if (needsRebuild) scheduleRebuild();
          app.dirty = true;
        });
      });
      paint();
      paints.push(paint);
      item.append(tog, gear);
      grid.append(item);
    }
    const capEl = document.createElement('div');
    capEl.className = 'rcap';
    capEl.textContent = 'Order-flow suite';
    group.append(grid, capEl);
    pane.append(group);
  }

  let pop: HTMLElement | undefined;
  const closePop = () => {
    pop?.remove();
    pop = undefined;
  };
  document.addEventListener('mousedown', (e) => {
    if (pop && !pop.contains(e.target as Node)) closePop();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePop();
  });

  function openPopover(m: Meta, anchor: HTMLElement, onToggle: () => void, onChange: (rebuild: boolean) => void): void {
    closePop();
    const s = settings[m.id] as unknown as Record<string, unknown>;
    const el = document.createElement('div');
    el.className = 'ofsPop';
    const h = document.createElement('h4');
    h.textContent = m.name;
    const p = document.createElement('p');
    p.textContent = m.help;
    el.append(h, p);
    const row = (label: string, input: HTMLElement) => {
      const l = document.createElement('label');
      l.append(label, input);
      el.append(l);
    };
    const check = (key: string, label: string, rebuild: boolean, after?: () => void) => {
      const i = document.createElement('input');
      i.type = 'checkbox';
      i.checked = !!s[key];
      i.addEventListener('change', () => {
        s[key] = i.checked;
        after?.();
        onChange(rebuild);
      });
      row(label, i);
    };
    check('enabled', 'Show on chart', false, onToggle);
    check('alerts', 'Alerts', false);
    for (const f of m.fields) {
      if (f.type === 'bool') {
        check(f.key, f.label, true);
      } else if (f.type === 'number') {
        const i = document.createElement('input');
        i.type = 'number';
        if (f.min !== undefined) i.min = String(f.min);
        if (f.max !== undefined) i.max = String(f.max);
        i.step = String(f.step ?? 1);
        i.value = String(s[f.key]);
        i.addEventListener('change', () => {
          let v = Number(i.value);
          if (!Number.isFinite(v)) return;
          if (f.min !== undefined) v = Math.max(f.min, v);
          if (f.max !== undefined) v = Math.min(f.max, v);
          i.value = String(v);
          s[f.key] = v;
          onChange(true);
        });
        row(f.label, i);
      } else if (f.type === 'color') {
        const i = document.createElement('input');
        i.type = 'color';
        i.value = String(s[f.key]);
        i.addEventListener('input', () => {
          s[f.key] = i.value;
          onChange(false);
        });
        row(f.label, i);
      } else {
        const sel = document.createElement('select');
        for (const o of f.options) sel.append(new Option(o, o, false, s[f.key] === o));
        sel.addEventListener('change', () => {
          s[f.key] = sel.value;
          onChange(true);
        });
        row(f.label, sel);
      }
    }
    const btns = document.createElement('div');
    btns.className = 'ofsRow';
    const reset = document.createElement('button');
    reset.textContent = 'Defaults';
    reset.addEventListener('click', () => {
      const d = defaultSuiteSettings()[m.id] as unknown as Record<string, unknown>;
      const keepEnabled = s.enabled;
      Object.assign(s, d, { enabled: keepEnabled });
      onChange(true);
      openPopover(m, anchor, onToggle, onChange);
    });
    const close = document.createElement('button');
    close.textContent = 'Close';
    close.addEventListener('click', closePop);
    btns.append(reset, close);
    el.append(btns);
    document.body.append(el);
    const r = anchor.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(window.innerWidth - el.offsetWidth - 8, r.left))}px`;
    el.style.top = `${Math.min(window.innerHeight - el.offsetHeight - 8, r.bottom + 4)}px`;
    pop = el;
  }

  const getState = (): unknown => JSON.parse(JSON.stringify(settings));
  const applyState = (state: unknown): void => {
    closePop();
    const next = mergeSuiteSettings(state);
    for (const m of SUITE_META) Object.assign(settings[m.id], next[m.id]);
    for (const p of paints) p();
    save();
    suite.rebuild();
    app.dirty = true;
  };
  registerTemplatePart('ofSuite', {
    label: 'Order-flow suite',
    kind: 'overlays',
    get: getState,
    apply: applyState,
    toggles: { ids: SUITE_META.map((m) => m.id), flag: 'enabled' },
  });

  const handle: OrderflowSuiteHandle = { suite, settings, save, getState, applyState, realFrom: () => realFrom };
  (window as unknown as { __ofSuite?: OrderflowSuiteHandle }).__ofSuite = handle;
  return handle;
}

/**
 * Trade-level indicators are blank until real prints exist (candle-derived history has none; some venues,
 * e.g. Hyperliquid, publish no trade history at all). Say so on the chart instead of showing nothing.
 */
function drawWaitingHints(g: CanvasRenderingContext2D, suite: OrderflowSuite, bars: ReadonlyArray<{ approx?: boolean }>): void {
  const s = suite.settings;
  const exactBars = bars.reduce((n, b) => n + (b.approx ? 0 : 1), 0);
  const noHistory = exactBars <= 2;
  const why = noHistory ? ' — no trade history from this exchange, so it fills in as live bars complete' : '';
  const lines: string[] = [];
  if (s.bigPrints.enabled && !suite.bigPrints.markers.length) {
    const n = suite.bigPrints.stats.n;
    lines.push(`Big prints: collecting real trades (${Math.min(n, s.bigPrints.minSamples)}/${s.bigPrints.minSamples} in closed bars)${why}`);
  }
  if (s.dirPoc.enabled && !suite.dirPoc.levels.length) lines.push(`Dir POC: needs real buy/sell volume per price (${exactBars} exact bars so far)${why}`);
  if (s.imbZones.enabled && !suite.imbZones.zones.length) lines.push(`Imb zones: needs real buy/sell volume per price (${exactBars} exact bars so far)${why}`);
  if (!lines.length) return;
  const H = g.canvas.clientHeight || g.canvas.height;
  g.save();
  g.font = '11px system-ui, sans-serif';
  const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 16;
  const h = lines.length * 15 + 8;
  const y0 = H - 22 - h - 8;
  g.fillStyle = 'rgba(21,16,14,0.88)';
  g.strokeStyle = 'rgba(242,183,5,0.5)';
  g.fillRect(8, y0, w, h);
  g.strokeRect(8.5, y0 + 0.5, w - 1, h - 1);
  g.fillStyle = '#f2b705';
  lines.forEach((l, i) => g.fillText(l, 16, y0 + 16 + i * 15));
  g.restore();
}
