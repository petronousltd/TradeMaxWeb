/**
 * OF Sniper HVN on the chart — Indicators & Strategies → Flow & Reversal → OF Sniper HVN. Draws
 * src/indicators/ofSniperHvn.ts (the user's Pine script "Orderflow Sniper HVN"): the previous day's high-volume nodes,
 * their peaks and the POC; LONG / SHORT entries (ABS, FADE) with stop, TP1 and TP2; the result of each trade; a small
 * status table and the shared performance panel (which also holds With / Opposite / Mirror).
 * Volume: the chart's own, or another market's candles of the same length where the feed has none (Auto: gold, silver,
 * BTC and ETH read Binance's perpetual); a bar is then judged once that candle is in.
 * Alerts go to the Signals & Trades log when a live bar closes. Closed bars only; nothing is traded.
 *
 * Usage (main.ts): mountOfSniperHvn({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { HVN_DEFAULTS, HVN_MIN_BARS, type HvnBar, type HvnParams, type HvnResult, type HvnTrade, parseHvnWindow, runOfSniperHvn } from '../indicators/ofSniperHvn';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { panelPos } from './panelDrag';
import { checklistTop, dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { chartVolume, dayKindOf, marketKey, parseMarketRef, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const KEY = 'trademax.ofSniperHvn.v1';
const ID = 'of-sniper-hvn';
type NumKey = { [K in keyof HvnParams]: HvnParams[K] extends number ? K : never }[keyof HvnParams];
export interface HvnUi {
  enabled: boolean;
  p: HvnParams;
  /** 'feed' = the app's buy / sell volume; 'bar' = the whole bar to its direction (the script's fallback). */
  flow: 'feed' | 'bar';
  /** Where the volume comes from; `custom` = "feed:SYMBOL". */
  src: VolumeSource;
  custom: string;
  day: 'auto' | 'utc' | 'cme';
  nodes: boolean;
  status: boolean;
  alerts: boolean;
  maxTrades: number;
}
const defaults = (): HvnUi => ({ enabled: false, p: { ...HVN_DEFAULTS }, flow: 'feed', src: 'auto', custom: 'binance:XAUUSDT', day: 'auto', nodes: true, status: true, alerts: true, maxTrades: 5 });

type Field = [key: NumKey, label: string, min: number, max: number, step: number];
const GROUPS: Array<[string, Field[]]> = [
  ['Volume profile (previous day)', [['bins', 'Profile bins', 20, 200, 1], ['hvnK', 'Node threshold (mean + k × stdev)', -2, 5, 0.1], ['lvnK', 'Thin gap (× mean)', 0, 3, 0.1]]],
  ['Setup 1: absorption at a node edge (ABS)', [['tolA', 'Edge tolerance (× ATR)', 0, 5, 0.05], ['volMult', 'Min bar volume (× 20-bar average)', 0, 20, 0.1], ['rngMax', 'Max bar range (× ATR)', 0.1, 20, 0.1], ['shareMin', 'Min share absorbed', 0, 1, 0.05]]],
  ['Setup 2: weak breakout fade (FADE)', [['brkA', 'Breakout distance (× ATR)', 0, 5, 0.05], ['taper', 'Max 3-bar volume (× 20-bar average)', 0, 20, 0.1], ['waitBars', 'Bars to come back inside', 1, 200, 1]]],
  ['Strong-flow filter', [['initThr', 'Min |delta| ÷ volume (5 bars)', 0, 1, 0.05], ['initVol', 'Min volume (× average)', 0, 20, 0.1], ['initMove', 'Min move (× ATR)', 0, 20, 0.1]]],
  ['Trade plan', [['stopMin', 'Min stop distance (× ATR)', 0.1, 20, 0.1], ['cushion', 'Stop cushion (price points)', 0, 1e6, 0.0001], ['minRR', 'Min reward : risk to TP1', 0, 20, 0.1], ['minTp1', 'Min TP1 distance (× ATR)', 0, 20, 0.05], ['tp1Pct', 'Fraction closed at TP1', 0, 1, 0.1]]],
];
const FIELD = new Map(GROUPS.flatMap(([, f]) => f).map((f) => [f[0], f]));
const clampField = (k: NumKey, v: number) => {
  const [, , lo, hi, step] = FIELD.get(k)!;
  const x = Math.max(lo, Math.min(hi, v));
  return step === 1 ? Math.round(x) : x;
};

/** Saved settings; anything damaged falls back to the script's default. */
export function loadHvnUi(raw: string | null): HvnUi {
  const S = defaults();
  let v: Partial<HvnUi> | null = null;
  try {
    v = JSON.parse(raw ?? '{}') as Partial<HvnUi> | null;
  } catch {
    /* corrupt storage */
  }
  if (!v || typeof v !== 'object') return S;
  for (const k of ['enabled', 'nodes', 'status', 'alerts'] as const) if (typeof v[k] === 'boolean') S[k] = v[k];
  if (v.flow === 'bar') S.flow = 'bar';
  if (v.src === 'chart' || v.src === 'custom') S.src = v.src;
  if (typeof v.custom === 'string' && parseMarketRef(v.custom)) S.custom = v.custom;
  if (v.day === 'utc' || v.day === 'cme') S.day = v.day;
  if (Number.isFinite(v.maxTrades)) S.maxTrades = Math.max(1, Math.min(100, Math.round(v.maxTrades!)));
  for (const k of FIELD.keys()) if (Number.isFinite(v.p?.[k])) S.p[k] = clampField(k, v.p![k]);
  if (typeof v.p?.useWin === 'boolean') S.p.useWin = v.p.useWin;
  if (typeof v.p?.window === 'string' && parseHvnWindow(v.p.window)) S.p.window = v.p.window;
  return S;
}

export const hvnAlertText = (t: HvnTrade, sym: string, f: (v: number) => string): string =>
  `OF Sniper HVN · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP1 ${f(t.tp1)} · TP2 ${f(t.tp2)} · ${t.type === 'ABS' ? 'absorption at a node edge' : 'weak breakout fade'}`;

/** Why there can be no trades right now, if so. */
export function hvnNotice(r: HvnResult, S: Pick<HvnUi, 'p'>, tfMs: number): string {
  if (tfMs >= 86_400_000) return 'Needs an intraday chart';
  if (!r.profile) return r.priorBars ? `Previous day has ${r.priorBars} bars, needs over ${HVN_MIN_BARS}: use a smaller timeframe` : 'Needs a full previous day of bars';
  if (r.profile.nodes.length < 2) return 'Only one node: no trades today';
  if (S.p.cushion > r.atr) return `Stop cushion ${S.p.cushion} is larger than ATR: lower it for this market`;
  return '';
}

export function mountOfSniperHvn(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(KEY);
  } catch {
    /* storage unavailable */
  }
  let S = loadHvnUi(stored);
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const tfMs = () => app.cfg.timeframeMs || 60_000;
  let fmtP = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(2) : String(Number(v.toPrecision(6))));
  const dayKind = () => (S.day === 'auto' ? dayKindOf(app) : S.day);
  const toBar = (b: FootprintBar): HvnBar => {
    const up = b.close >= b.open;
    const buy = S.flow === 'bar' ? (up ? b.volume : 0) : (b.volume + b.delta) / 2;
    return { t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, buy, sell: b.volume - buy };
  };

  // ── Engine run: once per closed bar or settings change ──
  let cache: { key: string; market: string; bars: HvnBar[]; res: HvnResult; flow: string } | undefined;
  let note = '';
  const volume = chartVolume(app);
  let alertedT = 0;
  const state = () => {
    const vb = volume(S.src, S.custom);
    note = vb?.note ?? '';
    if (!vb?.bars.length) return undefined;
    const market = marketKey(app);
    const key = `${JSON.stringify(S.p)}|${S.flow}|${dayKind()}|${vb.key}`;
    if (cache?.key !== key) {
      const bars = vb.bars.map(toBar);
      const est = !vb.other && vb.bars.slice(-100).some((b) => b.approx);
      const flow = `${vb.other ? `${vb.other.symbol}, ` : ''}${S.flow === 'bar' ? 'bar direction' : est ? 'buy / sell estimated' : 'real buy / sell'}`;
      const prev = cache;
      cache = { key, market, bars, res: runOfSniperHvn(bars, S.p, dayKind()), flow };
      if (prev?.market === market && bars[bars.length - 1].t > prev.bars[prev.bars.length - 1].t) fireAlert();
    }
    return cache;
  };
  const fireAlert = () => {
    const { bars, res } = cache!;
    const li = bars.length - 1;
    if (!S.alerts || bars[li].t <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = bars[li].t;
    const t = res.open;
    if (t?.i !== li) return;
    app.pushEvent({ ts: Date.now(), level: 'signal', text: hvnAlertText(t, app.feed?.symbol ?? '', fmtP) + dirSuffix(dirOf(ID), { dir: t.dir, entry: t.entry, stop: t.stop, target: t.tp1 }) });
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cs = state();
    if (!cs) return;
    draw(g, tr, cs.bars, cs.res, cs.flow);
    drawPerfPanel(g, tr, ID, 'OF SNIPER HVN', perfOf(cs.res, () => cs.res.trades.filter((t) => t.how).map((t) => ({ dir: t.dir, r: t.r! }))), {
      dir: { bars: app.fp?.bars, t: cs.bars, trades: () => cs.res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.tp1, t.exitI, t.how === 'SESS')) },
      visible: () => S.enabled,
    });
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: HvnBar[], res: HvnResult, flow: string) => {
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const bw = tr.barW ?? 8;
    const Y = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    const line = (x0: number, x1: number, p: number, col: string, w = 1, dash: number[] = []) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, Y(p));
      g.lineTo(x1, Y(p));
      g.stroke();
      g.setLineDash([]);
    };
    const tag = (txt: string, x: number, y: number, bg: string, center = false) => {
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(txt).width + 8;
      const x0 = Math.max(2, Math.min(xR - w - 2, center ? x - w / 2 : x));
      g.fillStyle = bg;
      g.fillRect(x0, y - 7, w, 14);
      g.fillStyle = '#ffffff';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, x0 + 4, y + 0.5);
    };
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();
    if (S.nodes && res.profile) {
      const x0 = Math.max(0, tr.tsToX(bars[res.from].t));
      for (const z of res.profile.nodes) {
        g.fillStyle = 'rgba(255,152,0,0.13)';
        g.fillRect(x0, Y(z.hi), xR - x0, Y(z.lo) - Y(z.hi));
        line(x0, xR, z.hi, 'rgba(255,152,0,0.55)');
        line(x0, xR, z.lo, 'rgba(255,152,0,0.55)');
        line(x0, xR, z.peak, 'rgba(255,152,0,0.8)', 1, [2, 3]);
      }
      line(x0, xR, res.profile.poc, '#fdd835', 2);
    }
    // Opposite / Mirror draw their own boxes (perfPanel) in place of these.
    if (!dirFlipped(ID))
      for (const t of res.trades.slice(-S.maxTrades)) {
        const x0 = tr.tsToX(bars[t.i].t) + bw / 2;
        const x1 = t.exitI === undefined ? xR : tr.tsToX(bars[t.exitI].t) + bw / 2;
        if (x1 < 0 || x0 > xR) continue;
        line(x0, x1, t.tp1I === undefined ? t.stop : t.entry, '#f23645');
        line(x0, x1, t.tp1, '#4caf50');
        line(x0, x1, t.tp2, '#26a69a');
        const long = t.dir === 1;
        tag(`${long ? 'LONG' : 'SHORT'} ${t.type}`, x0, long ? Y(bars[t.i].l) + 14 : Y(bars[t.i].h) - 14, long ? '#2e7d32' : '#c62828', true);
        if (t.exitI === undefined)
          for (const [p, txt, c] of [[t.tp1I === undefined ? t.stop : t.entry, 'SL', '#c62828'], [t.tp1, 'TP1', '#2e7d32'], [t.tp2, 'TP2', '#00796b']] as const) tag(`${txt} ${fmtP(p)}`, xR, Y(p), c);
        else tag(`${t.how} ${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(2)}R`, x1 + 4, Y(bars[t.exitI].c), t.r! > 0 ? '#2e7d32' : '#c62828');
      }
    g.restore();
    if (!S.status) return;

    const o = res.open;
    const nodes = res.profile?.nodes.length ?? 0;
    const why = note || hvnNotice(res, S, tfMs());
    const rows: Array<[string, string, string]> = [
      ['OF Sniper HVN', nodes >= 2 ? `${nodes} nodes` : 'no profile', '#ff9800'],
      ['Position', o ? `${o.dir === 1 ? 'LONG' : 'SHORT'} ${o.type}` : 'flat', o ? (o.dir === 1 ? '#66bb6a' : '#ef5350') : '#b8bcc8'],
      ['Trade window', res.inWindow ? 'open' : 'closed', res.inWindow ? '#66bb6a' : '#b8bcc8'],
      ['Volume', flow, '#b8bcc8'],
    ];
    g.save();
    g.font = '600 11px system-ui, sans-serif';
    const c0 = Math.max(...rows.map((r) => g.measureText(r[0]).width)) + 14;
    const w = Math.max(c0 + Math.max(...rows.map((r) => g.measureText(r[1]).width)) + 14, why ? g.measureText(why).width + 14 : 0);
    const h = (rows.length + (why ? 1 : 0)) * 17 + 4;
    const { x, y } = panelPos(`${ID}:status`, xR - w - 8, checklistTop(g.canvas, top, h), w, h);
    g.fillStyle = 'rgba(0,0,0,0.8)';
    g.fillRect(x, y, w, h);
    g.strokeStyle = 'rgba(138,143,156,0.35)';
    g.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    rows.forEach(([a, v, c], k) => {
      g.fillStyle = '#ffffff';
      g.fillText(a, x + 7, y + 11 + k * 17);
      g.fillStyle = c;
      g.fillText(v, x + 7 + c0, y + 11 + k * 17);
    });
    if (why) {
      g.fillStyle = '#ffb74d';
      g.fillText(why, x + 7, y + 11 + rows.length * 17);
    }
    g.restore();
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  let onBtn: HTMLButtonElement | null = null;
  const chk = (k: string, label: string, on: boolean) => `<label><input type="checkbox" data-sh="${k}"${on ? ' checked' : ''}> ${label}</label>`;
  const sel = (k: string, label: string, cur: string, opts: Array<[string, string]>) => `<label>${label} <select data-sh="${k}">${opts.map(([v, t]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`;
  const render = () => {
    const html =
      `<div class="sh-win"><div><button data-sh-act="toggle" class="${S.enabled ? 'sh-on' : ''}">${S.enabled ? '● OF Sniper HVN on chart' : '○ OF Sniper HVN off'}</button> <button data-sh-act="reset">Reset to defaults</button></div>` +
      `<div class="sh-note">Orange boxes = the previous day's high-volume nodes, yellow = its POC. ABS: heavy one-sided volume absorbed at a node's edge with a thin gap to the next node. FADE: a weak close outside a node that comes back inside. Part is closed at TP1 and the stop moves to entry; the rest runs to TP2. Needs over ${HVN_MIN_BARS} bars in the previous day (5 minutes or less suits most markets). Spot gold and similar feeds carry no volume: Auto then reads Binance's perpetual, so the history is as long as those candles. Results have no spread or commission in them. Closed bars only; nothing is traded, not advice.</div>` +
      GROUPS.map(
        ([title, fields]) =>
          `<fieldset class="sh-set"><legend>${title}</legend>${fields.map(([k, l, lo, hi, st]) => `<label>${l} <input type="number" data-sh="p.${k}" min="${lo}" max="${hi}" step="${k === 'cushion' ? 'any' : st}" value="${S.p[k]}"></label>`).join('')}` +
          (title === 'Trade plan' ? `${chk('p.useWin', 'Only trade inside the window', S.p.useWin)}<label>Window (New York) <input type="text" data-sh="p.window" value="${S.p.window}" maxlength="9" placeholder="HHMM-HHMM"></label>` : '') +
          '</fieldset>',
      ).join('') +
      `<fieldset class="sh-set"><legend>Data</legend>${sel('src', 'Volume source', S.src, VOLUME_SOURCES)}${S.src === 'custom' ? `<label>Feed and symbol <input type="text" class="sh-wide" data-sh="custom" value="${S.custom}" maxlength="65" placeholder="binance:XAUUSDT"></label>` : ''}${sel('flow', 'Buy / sell volume', S.flow, [['feed', 'From the feed (estimated on candle history)'], ['bar', 'Whole bar to its direction']])}${sel('day', 'Day starts', S.day, [['auto', 'Auto'], ['cme', '18:00 New York'], ['utc', '00:00 UTC']])}</fieldset>` +
      `<fieldset class="sh-set"><legend>Show</legend>${chk('nodes', 'Nodes and POC', S.nodes)}${chk('status', 'Status table', S.status)}${chk('alerts', 'Alert on entries', S.alerts)}<label>Newest trades drawn <input type="number" data-sh="maxTrades" min="1" max="100" step="1" value="${S.maxTrades}"></label></fieldset>${perfPanelSettingsHtml(ID)}</div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const changed = () => {
    save();
    app.dirty = true;
    if (onBtn) {
      onBtn.classList.toggle('sh-on', S.enabled);
      onBtn.setAttribute('aria-pressed', String(S.enabled));
    }
    render();
  };
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    changed();
  };
  const onClick = (e: Event) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-sh-act]')?.dataset.shAct;
    if (act === 'toggle') setEnabled(!S.enabled);
    else if (act === 'reset') {
      S = { ...defaults(), enabled: S.enabled };
      changed();
    }
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.sh;
    if (!k) return;
    const v = Number(el.value);
    if (k === 'p.useWin') S.p.useWin = el.checked;
    // A time that is not HHMM-HHMM, or an empty number, is refused: the field goes back to the last good value.
    else if (k === 'p.window') {
      if (parseHvnWindow(el.value)) S.p.window = el.value.trim();
    } else if (k.startsWith('p.')) {
      if (el.value.trim() && Number.isFinite(v)) S.p[k.slice(2) as NumKey] = clampField(k.slice(2) as NumKey, v);
    } else if (k === 'flow') S.flow = el.value === 'bar' ? 'bar' : 'feed';
    else if (k === 'src') S.src = el.value as HvnUi['src'];
    else if (k === 'custom') {
      if (parseMarketRef(el.value)) S.custom = el.value.trim();
    } else if (k === 'day') S.day = el.value as HvnUi['day'];
    else if (k === 'maxTrades') S.maxTrades = Math.max(1, Math.min(100, Math.round(v) || 5));
    else S[k as 'nodes' | 'status' | 'alerts'] = el.checked;
    changed();
  };
  if (!document.getElementById('sh-style')) {
    const st = document.createElement('style');
    st.id = 'sh-style';
    st.textContent = `.sh-win{display:flex;flex-direction:column;gap:8px;font-size:12px;min-width:320px}.sh-win button{cursor:pointer;padding:4px 10px}
.sh-on{outline:1px solid #ff9800;color:#ff9800}.sh-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.4}
.sh-set{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;border:1px solid rgba(138,143,156,.3);border-radius:6px;margin:0;padding:6px 10px}
.sh-set label{display:flex;gap:6px;align-items:center}.sh-set input[type=number]{width:64px}.sh-set input[type=text]{width:84px}.sh-set input.sh-wide{width:150px}`;
    document.head.append(st);
  }
  registerPerfPanel(ID, { label: 'OF Sniper HVN', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: ID,
        title: '🎯 OF Sniper HVN settings',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onClick);
          body.addEventListener('change', onChange);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onClick);
            body.removeEventListener('change', onChange);
          };
        },
      },
    }),
  );

  // ── Ribbon: Indicators & Strategies → OF Sniper HVN ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: ID } }));
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="ofSniperHvnBtn" title="OF Sniper HVN: absorption and weak-breakout trades at the previous day\'s high-volume nodes, with stop, TP1 and TP2. Right-click: settings."><span>🎯</span>OF Sniper HVN</button>' +
      '<button class="rbig" id="ofSniperHvnSettingsBtn" title="OF Sniper HVN: profile, setups, trade plan, window and alerts"><span>⚙️</span>HVN settings</button></div>' +
      '<div class="rcap">OF Sniper HVN</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#ofSniperHvnBtn');
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    group.querySelector('#ofSniperHvnSettingsBtn')?.addEventListener('click', open);
  }
  changed();
  registerChartLayer(ID, { label: 'OF Sniper HVN', isOn: () => S.enabled, off: () => setEnabled(false) });
}
