/**
 * Mounts the HVN Profile indicator:
 *  - toggle + ⚙ settings popover added to the "Order-flow suite" ribbon dropdown menu (fallback: its own
 *    group in the Indicators pane);
 *  - settings persisted to localStorage 'trademax.hvnProfile.v1';
 *  - chained chart.overlay (the previous layer is always called first);
 *  - incremental engine polled every 250 ms: closed periods are cached, only new bars and the forming bar
 *    are processed; a full rebuild happens when app.fp is replaced (history load / reconnect), when the
 *    grid, bar timeframe, session config or a computation setting changes, or when replay steps back;
 *  - live zone touches → app.pushEvent(level 'signal') + toast/sound via the shared Notifier. Never during
 *    rebuilds, replay, or while the feed is not live.
 *
 * Usage (end of src/main.ts, after mountRibbonDropdowns()):
 *   import { mountHvnProfile } from './ui/hvnProfileMount';
 *   mountHvnProfile({ app, chart });
 */
import './orderflowSuite.css';
import './hvnProfile.css';
import type { OrderflowApp } from '../app';
import type { FootprintAggregator } from '../core/footprint';
import { FootprintBar, PriceGrid } from '../core/types';
import { DEFAULT_HVN_PARAMS, HVN_TIMEFRAMES, HvnEngine, HvnParams, HvnTouch } from '../indicators/hvnProfile';
import { Notifier } from '../setups/notify';
import { ChartView, fmt } from './chart';
import { revealedBars } from '../replay/replayCore';
import { DEFAULT_HVN_STYLE, drawHvnProfile, HvnStyle } from './hvnProfileLayer';
import { registerTemplatePart } from './templateRegistry';

const STORAGE_KEY = 'trademax.hvnProfile.v1';
const NAME = 'HVN Profile';

export interface HvnSettings extends HvnParams, HvnStyle {
  enabled: boolean;
  alerts: boolean;
}

export function defaultHvnSettings(): HvnSettings {
  return { enabled: false, alerts: true, ...DEFAULT_HVN_PARAMS, ...DEFAULT_HVN_STYLE };
}

/** Keeps only known keys with the default's type. */
export function mergeHvnSettings(raw: unknown): HvnSettings {
  const out = defaultHvnSettings();
  if (!raw || typeof raw !== 'object') return out;
  const o = out as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k in o && typeof v === typeof o[k] && (typeof v !== 'number' || Number.isFinite(v))) o[k] = v;
  }
  if (!HVN_TIMEFRAMES.includes(out.timeframe)) out.timeframe = DEFAULT_HVN_PARAMS.timeframe;
  if (out.widthMode !== 'px' && out.widthMode !== 'fraction') out.widthMode = 'fraction';
  return out;
}

type Field =
  | { key: keyof HvnSettings; label: string; type: 'number'; min: number; max: number; step: number; rebuild: boolean }
  | { key: keyof HvnSettings; label: string; type: 'bool'; rebuild: boolean }
  | { key: keyof HvnSettings; label: string; type: 'color' }
  | { key: keyof HvnSettings; label: string; type: 'select'; options: Array<[string, string]>; rebuild: boolean }
  | { type: 'section'; label: string };

const TF_LABEL: Record<string, string> = { '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1h', '4h': '4h', session: 'Session', day: 'Day', week: 'Week' };

const FIELDS: Field[] = [
  { key: 'alerts', label: 'Alert on touch', type: 'bool', rebuild: false },
  { type: 'section', label: 'Periods' },
  { key: 'timeframe', label: 'Period', type: 'select', options: HVN_TIMEFRAMES.map((t) => [t, TF_LABEL[t]]), rebuild: true },
  { key: 'maxBarsBack', label: 'Max bars back', type: 'number', min: 50, max: 20000, step: 50, rebuild: true },
  { type: 'section', label: 'HVN detection' },
  { key: 'thresholdPct', label: 'HVN threshold %', type: 'number', min: 1, max: 100, step: 1, rebuild: true },
  { key: 'sensitivity', label: 'Cluster sensitivity', type: 'number', min: 0, max: 100, step: 5, rebuild: true },
  { key: 'minClusterRows', label: 'Min cluster rows', type: 'number', min: 1, max: 200, step: 1, rebuild: true },
  { key: 'gapRows', label: 'Gap tolerance rows', type: 'number', min: 0, max: 50, step: 1, rebuild: true },
  { key: 'smoothPasses', label: 'Smoothing passes', type: 'number', min: 0, max: 20, step: 1, rebuild: true },
  { key: 'graceBars', label: 'Touch grace bars', type: 'number', min: 0, max: 500, step: 1, rebuild: true },
  { type: 'section', label: 'Drawing' },
  { key: 'showProfile', label: 'Histograms', type: 'bool', rebuild: false },
  { key: 'widthMode', label: 'Width unit', type: 'select', options: [['fraction', 'Fraction of period'], ['px', 'Pixels']], rebuild: false },
  { key: 'widthFrac', label: 'Width (fraction)', type: 'number', min: 0.05, max: 3, step: 0.05, rebuild: false },
  { key: 'widthPx', label: 'Width (px)', type: 'number', min: 5, max: 600, step: 5, rebuild: false },
  { key: 'showZones', label: 'Zones', type: 'bool', rebuild: false },
  { key: 'showPoc', label: 'POC extension line', type: 'bool', rebuild: false },
  { type: 'section', label: 'Colours & opacity' },
  { key: 'profileColor', label: 'Profile colour', type: 'color' },
  { key: 'profileOpacity', label: 'Profile opacity', type: 'number', min: 0, max: 1, step: 0.05, rebuild: false },
  { key: 'liveOpacity', label: 'Live profile opacity', type: 'number', min: 0, max: 1, step: 0.05, rebuild: false },
  { key: 'hvnColor', label: 'HVN rows colour', type: 'color' },
  { key: 'zoneColor', label: 'Zone colour', type: 'color' },
  { key: 'zoneOpacity', label: 'Zone opacity', type: 'number', min: 0, max: 1, step: 0.02, rebuild: false },
  { key: 'touchedOpacity', label: 'Touched zone opacity', type: 'number', min: 0, max: 1, step: 0.02, rebuild: false },
  { key: 'pocColor', label: 'POC colour', type: 'color' },
  { key: 'pocOpacity', label: 'POC opacity', type: 'number', min: 0, max: 1, step: 0.05, rebuild: false },
];

const HELP =
  'Volume profile per period with high-volume-node clusters (smoothed profile ≥ threshold % of the period max, merged across small gaps). ' +
  'Each cluster becomes a zone extended from the period end until price trades back into it.';

export interface HvnProfileHandle {
  engine: HvnEngine;
  settings: HvnSettings;
  save(): void;
  rebuild(): void;
  /** Indicator-template state (deep copy of the settings). */
  getState(): unknown;
  /** Replaces the settings (sanitised), repaints the toggle, closes the popover, persists and rebuilds. */
  applyState(state: unknown): void;
}

function loadSettings(): HvnSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? mergeHvnSettings(JSON.parse(raw)) : defaultHvnSettings();
  } catch {
    return defaultHvnSettings();
  }
}

export function mountHvnProfile(ctx: { app: OrderflowApp; chart: ChartView }): HvnProfileHandle {
  const { app, chart } = ctx;
  const settings = loadSettings();
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      /* storage unavailable */
    }
  };
  const session = () => ({ tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart });
  const engine = new HvnEngine({ grid: app.grid ?? new PriceGrid(1), barMs: app.cfg.timeframeMs, session: session(), params: { ...settings } });
  let notifier: Notifier | undefined;

  // ── Computation ──
  let fp: FootprintAggregator | undefined;
  let envSig = '';
  let replay: number | undefined;
  let barSig = '';
  let needRebuild = true;

  const barsNow = (): readonly FootprintBar[] => {
    const all = app.fp?.bars ?? [];
    return revealedBars(all, chart.replayIndex, chart.replayPartial);
  };

  const fire = (touches: HvnTouch[]) => {
    if (!settings.alerts || app.status.state !== 'live' || chart.replayIndex !== undefined) return;
    const grid = engine.opts.grid;
    for (const t of touches) {
      const z = t.zone;
      const lo = fmt(grid.price(z.loRow));
      const hi = fmt(grid.price(z.hiRow));
      const text = `${TF_LABEL[settings.timeframe]} HVN ${lo}–${hi} touched (POC ${fmt(grid.price(z.pocRow))})${z.approx ? ' ≈' : ''}`;
      const ts = app.lastTrade?.ts ?? t.bar.start;
      app.pushEvent({ ts, level: 'signal', text: `[${NAME}] ${text}` });
      try {
        notifier ??= new Notifier({ pushEvent: (e) => app.pushEvent(e) }); // custom() only toasts/sounds/forwards
        notifier.custom({ type: 'triggered', title: NAME, text, tag: `hvn-${z.id}`, ts, source: NAME });
      } catch (e) {
        console.error('[hvn profile] notifier', e);
      }
    }
  };

  const tick = () => {
    if (!settings.enabled) return;
    try {
      const grid = app.grid;
      if (!grid) return;
      const s = session();
      const nextEnv = `${grid.rowSize}|${app.cfg.timeframeMs}|${s.tz}|${s.sessionStart}`;
      if (app.fp !== fp || nextEnv !== envSig) {
        fp = app.fp;
        envSig = nextEnv;
        needRebuild = true;
      }
      const ri = chart.replayIndex;
      if (ri !== replay) {
        if (ri === undefined || replay === undefined || ri < replay) needRebuild = true;
        replay = ri;
      }
      const bars = barsNow();
      const last = bars[bars.length - 1];
      const sig = last ? `${bars.length}|${last.start}|${last.volume}|${last.high}|${last.low}` : '';
      if (needRebuild) {
        needRebuild = false;
        engine.reset({ grid, barMs: app.cfg.timeframeMs, session: s, params: { ...settings } });
        engine.update(bars); // history rebuild: silent
        barSig = sig;
        app.dirty = true;
        return;
      }
      if (sig === barSig) return;
      barSig = sig;
      fire(engine.update(bars));
      app.dirty = true;
    } catch (e) {
      console.error('[hvn profile]', e);
    }
  };
  setInterval(tick, 250);

  let rebuildTimer: ReturnType<typeof setTimeout> | undefined;
  const rebuild = () => {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      needRebuild = true;
      tick();
    }, 200);
  };

  // The chart's generic HVN/LVN bands yield while the HVN profile draws the nodes.
  chart.claim('nodes', 'hvnProfile', () => settings.enabled);
  // ── Overlay (chained) ──
  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    if (!settings.enabled || !app.grid || needRebuild) return;
    try {
      drawHvnProfile(g, tr, { periods: engine.periods, live: engine.live(), grid: engine.opts.grid, barMs: engine.opts.barMs, style: settings });
    } catch (e) {
      console.error('[hvn profile]', e);
    }
  };

  // ── Ribbon item ──
  const item = document.createElement('div');
  item.className = 'ofsItem hvnItem';
  item.dataset.ofs = 'hvnProfile';
  const tog = document.createElement('button');
  tog.className = 'ofsTog';
  tog.textContent = 'HVN profile';
  tog.title = `${NAME} — ${HELP}`;
  const gear = document.createElement('button');
  gear.className = 'ofsGear';
  gear.textContent = '⚙';
  gear.title = `${NAME} settings`;
  item.append(tog, gear);
  const paint = () => item.classList.toggle('on', settings.enabled);
  const setEnabled = (on: boolean) => {
    settings.enabled = on;
    paint();
    save();
    if (on) rebuild();
    app.dirty = true;
  };
  tog.addEventListener('click', () => setEnabled(!settings.enabled));
  gear.addEventListener('click', (e) => {
    e.stopPropagation();
    openPopover(gear);
  });
  paint();

  // Startup: mountRibbonDropdowns() runs after us, so join the plain Order-flow suite group in the pane
  // (it is then collapsed into the "Order-flow suite" dropdown). Console mounts after page load find the
  // dropdown menu instead. Last resort: an own group in the Indicators pane.
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const groups = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup.ofsGroup') ?? []);
  const ofsGroup = groups.find((g) => g.querySelector(':scope > .rcap')?.textContent?.trim() === 'Order-flow suite');
  const menu = Array.from(document.querySelectorAll<HTMLElement>('.rdd-menu')).find((m) => m.querySelector(':scope > h5')?.textContent?.trim() === 'Order-flow suite');
  const target = ofsGroup?.querySelector<HTMLElement>('.ofsGrid') ?? menu?.querySelector<HTMLElement>('.ofsGrid') ?? menu;
  if (target) target.append(item);
  else {
    if (pane) {
      const group = document.createElement('div');
      group.className = 'rgroup ofsGroup';
      const g2 = document.createElement('div');
      g2.className = 'ofsGrid';
      g2.append(item);
      const cap = document.createElement('div');
      cap.className = 'rcap';
      cap.textContent = NAME;
      group.append(g2, cap);
      pane.append(group);
    }
  }

  // ── Settings popover ──
  let pop: HTMLElement | undefined;
  const closePop = () => {
    pop?.remove();
    pop = undefined;
  };
  document.addEventListener('mousedown', (e) => {
    if (pop && !pop.contains(e.target as Node) && e.target !== gear) closePop();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePop();
  });

  function openPopover(anchor: HTMLElement): void {
    closePop();
    const s = settings as unknown as Record<string, unknown>;
    const el = document.createElement('div');
    el.className = 'ofsPop hvnPop';
    const h = document.createElement('h4');
    h.textContent = NAME;
    const p = document.createElement('p');
    p.textContent = HELP;
    el.append(h, p);
    const row = (label: string, input: HTMLElement) => {
      const l = document.createElement('label');
      l.append(label, input);
      el.append(l);
    };
    const changed = (rebuildNeeded: boolean) => {
      save();
      if (rebuildNeeded) rebuild();
      app.dirty = true;
    };
    const en = document.createElement('input');
    en.type = 'checkbox';
    en.checked = settings.enabled;
    en.addEventListener('change', () => setEnabled(en.checked));
    row('Show on chart', en);
    for (const f of FIELDS) {
      if (f.type === 'section') {
        const sec = document.createElement('div');
        sec.className = 'hvnSec';
        sec.textContent = f.label;
        el.append(sec);
      } else if (f.type === 'bool') {
        const i = document.createElement('input');
        i.type = 'checkbox';
        i.checked = !!s[f.key];
        i.addEventListener('change', () => {
          s[f.key] = i.checked;
          changed(f.rebuild);
        });
        row(f.label, i);
      } else if (f.type === 'number') {
        const i = document.createElement('input');
        i.type = 'number';
        i.min = String(f.min);
        i.max = String(f.max);
        i.step = String(f.step);
        i.value = String(s[f.key]);
        i.addEventListener('change', () => {
          let v = Number(i.value);
          if (!Number.isFinite(v)) return;
          v = Math.max(f.min, Math.min(f.max, v));
          i.value = String(v);
          s[f.key] = v;
          changed(f.rebuild);
        });
        row(f.label, i);
      } else if (f.type === 'color') {
        const i = document.createElement('input');
        i.type = 'color';
        i.value = String(s[f.key]);
        i.addEventListener('input', () => {
          s[f.key] = i.value;
          changed(false);
        });
        row(f.label, i);
      } else {
        const sel = document.createElement('select');
        for (const [v, label] of f.options) sel.append(new Option(label, v, false, s[f.key] === v));
        sel.addEventListener('change', () => {
          s[f.key] = sel.value;
          changed(f.rebuild);
        });
        row(f.label, sel);
      }
    }
    const btns = document.createElement('div');
    btns.className = 'ofsRow';
    const reset = document.createElement('button');
    reset.textContent = 'Defaults';
    reset.addEventListener('click', () => {
      Object.assign(settings, defaultHvnSettings(), { enabled: settings.enabled });
      changed(true);
      openPopover(anchor);
    });
    const close = document.createElement('button');
    close.textContent = 'Close';
    close.addEventListener('click', closePop);
    btns.append(reset, close);
    el.append(btns);
    document.body.append(el);
    const r = anchor.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(window.innerWidth - el.offsetWidth - 8, r.left))}px`;
    el.style.top = `${Math.max(8, Math.min(window.innerHeight - el.offsetHeight - 8, r.bottom + 4))}px`;
    pop = el;
  }

  const rebuildNow = () => {
    needRebuild = true;
    tick();
  };
  const getState = (): unknown => JSON.parse(JSON.stringify(settings));
  const applyState = (state: unknown): void => {
    closePop();
    Object.assign(settings, mergeHvnSettings(state));
    paint();
    save();
    rebuildNow();
    app.dirty = true;
  };
  registerTemplatePart('hvnProfile', { label: 'HVN profile', kind: 'overlays', get: getState, apply: applyState, toggles: { ids: [], flag: 'enabled', single: true } });

  const handle: HvnProfileHandle = { engine, settings, save, rebuild: rebuildNow, getState, applyState };
  (window as unknown as { __hvnProfile?: HvnProfileHandle }).__hvnProfile = handle;
  tick();
  return handle;
}
