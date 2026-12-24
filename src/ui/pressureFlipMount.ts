/**
 * Indicators → Reversal engines → Pressure flip: the Candle Pressure Flip engine (src/indicators/pressureFlip.ts) on
 * the chart.
 *
 *  - Crimson spine: EMA spine with five echo bands each side and a soft fill cloud (spacing widens with pressure).
 *  - BULLISH FLIP ▲ / BEARISH FLIP ▼ labels on the signal bars.
 *  - Target (cyan) / risk (orange) boxes with an entry line for the recent trade plans, WIN / LOSS stamps at the exit.
 *  - Mini dashboard (state, mode, auto best, side, score, last result, win rate, net R).
 *  - Alerts on a new flip and on a trade result (Setups notifier: toast / desktop / webhook), never during replay.
 * Recomputed when a bar closes or a setting changes. The same rules also run as the "Candle Pressure Flip" strategy in
 * Tools → Strategies (alerts with entry / stop / target, Rank / backtest, LIVE routing).
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountPressureFlip({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { panelPos } from './panelDrag';
import { DEFAULT_PF, PfBar, PfParams, PfResult, runPressureFlip } from '../indicators/pressureFlip';
import { Notifier } from '../setups/notify';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { dirSuffix } from '../notify/dirAlert';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.pressureFlip.v1';
const NAME = 'Pressure flip';
const HELP =
  'Reversal after an exhaustion move: rejection wick + close pressure + volume burst + RSI turn, scored 0–100. Boxes = target / risk of each signal (stop ATR×4 by default, one target in R). Auto best adapts thresholds from past virtual trades only. Idea: trade_w_samet (TradingView).';

interface Settings {
  enabled: boolean;
  mode: PfParams['mode'];
  slMode: PfParams['slMode'];
  rr: number;
  atrMult: number;
  autoBest: boolean;
  useVolume: boolean;
  useRsi: boolean;
  oneTrade: boolean;
  cooldown: number;
  spine: boolean;
  boxes: boolean;
  labels: boolean;
  dashboard: boolean;
  alerts: boolean;
  maxPlans: number;
}
const DEFAULTS: Settings = {
  enabled: false,
  mode: 'balanced',
  slMode: 'atr',
  rr: DEFAULT_PF.rr,
  atrMult: DEFAULT_PF.atrMult,
  autoBest: true,
  useVolume: true,
  useRsi: true,
  oneTrade: true,
  cooldown: DEFAULT_PF.cooldown,
  spine: true,
  boxes: true,
  labels: true,
  dashboard: true,
  alerts: true,
  maxPlans: 25,
};

const BUY = '#00cde6';
const SELL = '#9b73ff';
const TARGET = '#00d2ff';
const RISK = '#ff9b2d';
const fmt = (p: number) => (Math.abs(p) >= 1000 ? p.toLocaleString(undefined, { maximumFractionDigits: 2 }) : p.toPrecision(6));

export function mountPressureFlip(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  let settings: Settings = { ...DEFAULTS };
  try {
    settings = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>) };
  } catch {
    /* defaults */
  }
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(settings));
    } catch {
      /* per-viewer convenience only */
    }
  };
  const notifier = new Notifier({ pushEvent: (e) => app.pushEvent(e) });

  let res: PfResult | undefined;
  let bars: PfBar[] = [];
  let sig = '';
  let symbolSeen = '';
  const known = new Map<number, string>(); // signal bar time → last seen result (alerts fire once per change)

  function compute(force = false): void {
    if (!settings.enabled) return;
    const closed = (app.fp?.bars ?? []).slice(0, -1);
    const sym = app.feed?.symbol ?? '';
    const key = `${closed.length}|${closed.at(-1)?.start ?? 0}|${sym}`;
    if (!force && key === sig) return;
    sig = key;
    const firstRun = sym !== symbolSeen;
    if (firstRun) {
      symbolSeen = sym;
      known.clear();
    }
    bars = closed.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
    const r = runPressureFlip(bars, {
      mode: settings.mode,
      slMode: settings.slMode,
      rr: settings.rr,
      atrMult: settings.atrMult,
      optimizer: settings.autoBest,
      autoBest: settings.autoBest,
      useVolume: settings.useVolume,
      useRsi: settings.useRsi,
      oneTrade: settings.oneTrade,
      cooldown: settings.cooldown,
      tick: app.grid?.rowSize || DEFAULT_PF.tick,
    });
    res = r;
    // Alerts: only for changes on the newest bar, never for history, after a settings change or during replay.
    const lastT = bars.at(-1)?.t;
    for (const t of r.trades) {
      const prev = known.get(t.t);
      known.set(t.t, t.result);
      if (firstRun || force || app.replaying || !settings.alerts) continue;
      if (prev === undefined && t.t === lastT)
        notifier.custom({
          type: 'triggered',
          title: `${t.dir === 1 ? 'BULLISH' : 'BEARISH'} FLIP · ${sym}`,
          text: `Score ${t.score.toFixed(1)} · entry ${fmt(t.entry)} · risk ${fmt(t.sl)} · target ${fmt(t.tp)} (${t.rr}R)${t.auto ? ' · auto best' : ''}${dirSuffix(dirOf('pressure-flip'), { dir: t.dir, entry: t.entry, stop: t.sl, target: t.tp })}`,
          tag: `pflip-${t.dir}`,
          ts: t.t,
          source: 'TradeMax Pressure flip',
        });
      else if (prev === 'open' && t.result !== 'open')
        notifier.custom({
          type: t.result === 'win' ? 'won' : 'lost',
          title: `${t.result === 'win' ? 'WIN · target hit' : 'LOSS · risk hit'} · ${sym}`,
          text: `${t.dir === 1 ? 'Bullish' : 'Bearish'} flip from ${fmt(t.entry)} · net ${r.stats.netR >= 0 ? '+' : ''}${r.stats.netR}R over ${r.stats.trades} trades`,
          tag: 'pflip-result',
          ts: t.exitT ?? Date.now(),
          source: 'TradeMax Pressure flip',
        });
    }
    app.dirty = true;
  }

  // ── Drawing (chained overlay) ──
  const prev = chart.overlay;
  chart.overlay = (g: CanvasRenderingContext2D, tr: ChartTransform) => {
    prev?.(g, tr);
    const R = res;
    if (!settings.enabled || !R || !bars.length) return;
    const top = tr.priceTop ?? 0;
    const right = tr.plotRight;
    const half = (tr.barW ?? 8) / 2;
    const xOf = (t: number) => tr.tsToX(t) + half;
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();

    let i0 = 0;
    while (i0 < bars.length - 1 && xOf(bars[i0].t) < -20) i0++;
    let i1 = bars.length - 1;
    while (i1 > i0 && xOf(bars[i1].t) > right + 20) i1--;

    if (settings.spine) {
      const band = (k: number, i: number) => R.spine[i] + k * R.echo[i];
      const idx: number[] = [];
      for (let i = i0; i <= i1; i++) if (Number.isFinite(R.spine[i]) && Number.isFinite(R.echo[i])) idx.push(i);
      if (idx.length > 1) {
        const line = (k: number) => {
          g.beginPath();
          idx.forEach((i, n) => (n ? g.lineTo(xOf(bars[i].t), tr.pToY(band(k, i))) : g.moveTo(xOf(bars[i].t), tr.pToY(band(k, i)))));
        };
        const fill = (a: number, b: number, alpha: number) => {
          g.beginPath();
          idx.forEach((i, n) => (n ? g.lineTo(xOf(bars[i].t), tr.pToY(band(a, i))) : g.moveTo(xOf(bars[i].t), tr.pToY(band(a, i)))));
          for (let n = idx.length - 1; n >= 0; n--) g.lineTo(xOf(bars[idx[n]].t), tr.pToY(band(b, idx[n])));
          g.closePath();
          g.fillStyle = `rgba(220,0,32,${alpha})`;
          g.fill();
        };
        fill(-1, 1, 0.16);
        fill(1, 3, 0.1);
        fill(-3, -1, 0.1);
        fill(3, 5, 0.06);
        fill(-5, -3, 0.06);
        const shades = ['255,0,35', '220,0,32', '185,0,28', '145,0,24', '105,0,20', '105,0,20'];
        for (let k = 5; k >= 1; k--) {
          g.strokeStyle = `rgba(${shades[k]},${Math.max(0.15, 0.85 - k * 0.12)})`;
          g.lineWidth = k === 5 ? 1 : 1.5;
          line(k);
          g.stroke();
          line(-k);
          g.stroke();
        }
        g.strokeStyle = 'rgba(255,0,35,0.95)';
        g.lineWidth = 2.5;
        line(0);
        g.stroke();
      }
    }

    const shown = R.trades.slice(-Math.max(1, settings.maxPlans));
    if (settings.boxes && !dirFlipped('pressure-flip'))
      for (const t of shown) {
        const sb = bars[t.i];
        if (!sb) continue;
        const xs = xOf(sb.t) - half;
        const xe = t.exitI !== undefined && bars[t.exitI] ? xOf(bars[t.exitI].t) + half : Math.min(right, xOf(bars.at(-1)!.t) + half + 40 * (tr.barW ?? 8));
        if (xe < 0 || xs > right) continue;
        const yE = tr.pToY(t.entry);
        const yT = tr.pToY(t.tp);
        const yS = tr.pToY(t.sl);
        g.fillStyle = 'rgba(0,210,255,0.14)';
        g.fillRect(xs, Math.min(yE, yT), xe - xs, Math.abs(yT - yE));
        g.fillStyle = 'rgba(255,155,45,0.14)';
        g.fillRect(xs, Math.min(yE, yS), xe - xs, Math.abs(yS - yE));
        g.lineWidth = 1;
        g.strokeStyle = TARGET;
        g.strokeRect(xs + 0.5, Math.min(yE, yT) + 0.5, xe - xs, Math.abs(yT - yE));
        g.strokeStyle = RISK;
        g.strokeRect(xs + 0.5, Math.min(yE, yS) + 0.5, xe - xs, Math.abs(yS - yE));
        g.strokeStyle = 'rgba(200,210,225,0.9)';
        g.beginPath();
        g.moveTo(xs, Math.round(yE) + 0.5);
        g.lineTo(xe, Math.round(yE) + 0.5);
        g.stroke();
        if (t.result !== 'open') {
          const win = t.result === 'win';
          const label = win ? 'WIN · TARGET HIT' : 'LOSS · RISK HIT';
          g.font = '700 10px system-ui, sans-serif';
          const w = g.measureText(label).width + 10;
          const y = win ? yT : yS;
          g.fillStyle = win ? TARGET : RISK;
          g.fillRect(xe + 2, y - 8, w, 16);
          g.fillStyle = '#fff';
          g.textBaseline = 'middle';
          g.textAlign = 'left';
          g.fillText(label, xe + 7, y);
        }
      }

    if (settings.labels)
      for (const t of shown) {
        const b = bars[t.i];
        if (!b) continue;
        const x = xOf(b.t);
        if (x < -40 || x > right + 40) continue;
        const up = t.dir === 1;
        const label = up ? 'BULLISH FLIP ▲' : 'BEARISH FLIP ▼';
        g.font = 'italic 700 10px system-ui, sans-serif';
        const w = g.measureText(label).width + 10;
        const y = up ? tr.pToY(b.l) + 16 : tr.pToY(b.h) - 16;
        g.fillStyle = up ? BUY : SELL;
        g.fillRect(x - w / 2, y - 8, w, 16);
        g.fillStyle = '#fff';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(label, x, y);
        g.strokeStyle = up ? 'rgba(0,205,230,0.7)' : 'rgba(155,115,255,0.7)';
        g.lineWidth = 1;
        g.strokeRect(x - half - 1, tr.pToY(b.h) - 3, half * 2 + 2, tr.pToY(b.l) - tr.pToY(b.h) + 6);
      }

    if (settings.dashboard) {
      const open = R.trades.find((t) => t.result === 'open');
      const last = R.trades.at(-1);
      const done = R.trades.filter((t) => t.result !== 'open').at(-1);
      const side = open ?? last;
      const rows: Array<[string, string, string?]> = [
        ['CPFE', open ? 'ACTIVE' : 'CLEAR', open ? RISK : TARGET],
        ['Mode', settings.mode],
        ['Auto', R.autoReady ? 'AUTO BEST' : settings.autoBest ? 'WAITING' : 'OFF', R.autoReady ? TARGET : undefined],
        ['Side', side ? (side.dir === 1 ? 'BULLISH' : 'BEARISH') : 'WAIT', side ? (side.dir === 1 ? BUY : SELL) : undefined],
        ['Score', last ? last.score.toFixed(1) : 'N/A'],
        ['Last', done ? (done.result === 'win' ? 'WIN' : 'LOSS') : 'N/A', done ? (done.result === 'win' ? TARGET : RISK) : undefined],
        ['Trades', `${R.stats.trades} · ${Math.round(R.stats.winRate * 100)}% · ${R.stats.netR >= 0 ? '+' : ''}${R.stats.netR}R`],
      ];
      g.font = '600 10px system-ui, sans-serif';
      const w = 172;
      const rh = 15;
      const { x: x0, y: y0 } = panelPos('pressureFlipMount:dashboard', 10, top + 26, w, rows.length * rh + 4);
      g.fillStyle = 'rgba(14,10,9,0.88)';
      g.fillRect(x0, y0, w, rows.length * rh + 4);
      g.strokeStyle = 'rgba(242,183,5,0.45)';
      g.strokeRect(x0 + 0.5, y0 + 0.5, w, rows.length * rh + 4);
      g.fillStyle = '#3a2a20';
      g.fillRect(x0, y0, w, rh + 2);
      rows.forEach(([k, v, col], r) => {
        const y = y0 + 2 + r * rh + rh / 2;
        g.textBaseline = 'middle';
        g.textAlign = 'left';
        g.fillStyle = r === 0 ? '#f2b705' : 'rgba(255,255,255,0.68)';
        g.fillText(k, x0 + 6, y);
        g.textAlign = 'right';
        g.fillStyle = col ?? '#fff';
        g.fillText(v, x0 + w - 6, y);
      });
    }
    g.restore();
    drawPerfPanel(g, tr, 'pressure-flip', 'PRESSURE FLIP', perfOf(R, () => R.trades.filter((x) => x.result !== 'open').map((x) => ({ dir: x.dir, r: x.result === 'win' ? x.rr : -1 }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => R.trades.map((x) => dirTrade(x.dir, x.i, x.entry, x.sl, x.tp, x.exitI)) },
      visible: () => settings.enabled,
    });
  };

  // ── Ribbon item: its own "Reversal engines" group in the Indicators pane (collapsed into a dropdown later) ──
  const item = document.createElement('div');
  item.className = 'ofsItem';
  item.dataset.ofs = 'pressureFlip';
  const tog = document.createElement('button');
  tog.className = 'ofsTog';
  tog.textContent = NAME;
  tog.title = `Candle Pressure Flip — ${HELP}`;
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
    if (settings.enabled) compute(true);
    app.dirty = true;
  };
  tog.addEventListener('click', () => setEnabled(!settings.enabled));
  paint();
  registerPerfPanel('pressure-flip', { label: 'Candle Pressure Flip', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('pressure-flip', { label: NAME, isOn: () => settings.enabled, off: () => setEnabled(false) });
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = document.createElement('div');
  group.className = 'rgroup ofsGroup';
  const grid = document.createElement('div');
  grid.className = 'ofsGrid';
  grid.append(item);
  const cap = document.createElement('div');
  cap.className = 'rcap';
  cap.textContent = 'Reversal engines';
  group.append(grid, cap);
  pane?.append(group);

  // ── Settings popover ──
  let pop: HTMLElement | undefined;
  const closePop = () => {
    pop?.remove();
    pop = undefined;
  };
  const onDown = (e: MouseEvent) => {
    if (pop && !pop.contains(e.target as Node) && e.target !== gear) closePop();
  };
  document.addEventListener('mousedown', onDown);
  gear.addEventListener('click', (e) => {
    e.stopPropagation();
    if (pop) return closePop();
    const el = document.createElement('div');
    el.className = 'ofsPop';
    const s = settings as unknown as Record<string, unknown>;
    const rows: Array<[keyof Settings, string, 'bool' | 'num' | string[]]> = [
      ['mode', 'Signal mode', ['aggressive', 'balanced', 'conservative']],
      ['slMode', 'Stop', ['atr', 'wick', 'hybrid']],
      ['atrMult', 'ATR stop multiple', 'num'],
      ['rr', 'Target (R)', 'num'],
      ['autoBest', 'Auto best (81-grid, past results only)', 'bool'],
      ['useVolume', 'Require volume burst', 'bool'],
      ['useRsi', 'Require RSI momentum flip', 'bool'],
      ['oneTrade', 'Only one active trade', 'bool'],
      ['cooldown', 'Cooldown (bars)', 'num'],
      ['spine', 'Crimson spine + echo', 'bool'],
      ['boxes', 'Target / risk boxes + results', 'bool'],
      ['labels', 'BULLISH / BEARISH labels', 'bool'],
      ['dashboard', 'Mini dashboard', 'bool'],
      ['alerts', 'Alerts (flips + results)', 'bool'],
      ['maxPlans', 'Trade plans shown', 'num'],
    ];
    const h = document.createElement('h4');
    h.textContent = NAME;
    const p = document.createElement('p');
    p.style.fontSize = '11px';
    p.textContent = HELP;
    const dirRow = document.createElement('div');
    dirRow.innerHTML = perfPanelSettingsHtml('pressure-flip');
    el.append(h, p, dirRow);
    for (const [k, label, kind] of rows) {
      const l = document.createElement('label');
      l.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin:3px 0;font-size:12px';
      let input: HTMLInputElement | HTMLSelectElement;
      if (kind === 'bool') {
        input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = !!s[k];
      } else if (kind === 'num') {
        input = document.createElement('input');
        input.type = 'number';
        input.step = 'any';
        input.style.width = '70px';
        input.value = String(s[k]);
      } else {
        const sel = document.createElement('select');
        for (const o of kind) sel.add(new Option(o, o, false, o === s[k]));
        input = sel;
      }
      input.addEventListener('change', () => {
        s[k] = kind === 'bool' ? (input as HTMLInputElement).checked : kind === 'num' ? Math.max(0, Number(input.value) || 0) : input.value;
        save();
        compute(true);
      });
      l.append(label, input);
      el.append(l);
    }
    document.body.append(el);
    const r = gear.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(innerWidth - 330, r.left))}px`;
    el.style.top = `${r.bottom + 6}px`;
    pop = el;
  });

  // The Report tab's ⚙ Inputs rewrote the settings: reload them (no save back), recompute and redraw.
  const unsub = onSettingsChanged(KEY, () => {
    try {
      settings = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>) };
    } catch {
      /* keep the current settings */
    }
    closePop();
    paint();
    compute(true);
    app.dirty = true;
  });
  const timer = setInterval(() => compute(), 500);
  return {
    destroy() {
      clearInterval(timer);
      unsub();
      document.removeEventListener('mousedown', onDown);
      closePop();
      group.remove();
    },
  };
}
