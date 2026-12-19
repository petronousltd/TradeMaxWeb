/**
 * Orderflow VP Suite + Pattern Callouts (Indicators → Order-flow suite → VP Suite). Math in src/indicators/vpSuite.ts
 * and src/indicators/vpCallouts.ts; the callouts' track record on real trades in vpCalloutStudy.json
 * (scripts/vpCalloutStudy.ts).
 *  - Bar view (preset strip under the chart): OF-VP = each bar as a thin body line with its per-price volume
 *    histogram to the right (green = aggressive buys, purple = sells, the larger first), POC row brighter, volume and
 *    delta under the low / above the high; OF-B/A = the chart's own bid × ask footprint.
 *  - Bubbles: aggressive orders (same-side prints ≤ 50 ms apart) at or above the size percentile, at their VWAP;
 *    cyan = buy, magenta = sell, the session's largest near-white pink. Hover → tooltip (side, size, avg, range, VWAP).
 *  - Profile: D-VP / W-VP (today / this week, value area beige, outside orange), D-DP / W-DP (net delta per row),
 *    D-VL (levels only); Comp. = every loaded bar; POC (magenta) and VAH / VAL (cyan) across the chart with axis pills.
 *  - Volume pane (chart.lowerPane, chained after Print Pro): one bar per candle coloured by delta / volume.
 *  - Pattern callouts on closed bars (no repainting): prior-day VAH / POC labels, Absorption, Trapped buyers / sellers,
 *    Exhaustion (delta numbers boxed), Buyers / Sellers take control, Entry with stop / target / R:R and its tested
 *    record. Boxes avoid each other, can be dragged and dismissed (×); hover shows the evidence. Optional alerts
 *    (sound, desktop, webhook JSON).
 *  - "Best order-flow settings" layer (src/indicators/deepPrint.ts): Deep ×2 bar view (Deep Print (2) delta profile +
 *    Deep Print (3) bid × ask boxes side by side, with POC / value area / single prints / ratio / volume clusters /
 *    pullback / stats), Big Trades (manual or automatic filter, z-score size and opacity), Deep Stats (V / ΔV / Δ%
 *    table), `%V ΣV ΔV` header. Settings dialog generated from the schema, with Indicator Template (built-in "Best
 *    Orderflow" + your own), Protected, Apply and Save; stored per symbol and timeframe.
 *    Callouts keep their own tested order threshold (`detectPct`), so the display filter never changes what was measured.
 *
 * Usage (main.ts, after mountPrintPro): mountVpSuite({ app, chart });
 */
import { type FootprintAggregator, sameSeries } from '../core/footprint';
import type { OrderflowApp } from '../app';
import { localTime } from '../core/session';
import type { FootprintBar, Trade } from '../core/types';
import { bubblesByBar, CBar, Callout, CalloutKind, computeLevels, DEFAULT_CALLOUTS, detectCallouts } from '../indicators/vpCallouts';
import study from '../indicators/vpCalloutStudy.json';
import variants from '../indicators/vpCalloutVariants.json';
import {
  barStats,
  barValueArea,
  bigTradeStyle,
  DeepConfig,
  DeepPrintCfg,
  extremeRatios,
  groupRows,
  INTENSITY_PCT,
  passFilter,
  proportionRef,
  rowValue,
  sanitizeDeep,
  SCHEMA,
  STATS_COLORS,
  TEMPLATES,
  volClusters,
} from '../indicators/deepPrint';
import { AggOrder, DELTA_COLORS, deltaBucket, fmtK, OrderAggregator, OrderSizes, profileOf, rowOf, sessionKey, sizesInformative, TICKS_ONLY_FEEDS, valueArea, ValueArea, VpProfile } from '../indicators/vpSuite';
import { fmtPrice, sendWebhook } from '../setups/notify';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { tfLabel as coreTfLabel } from '../core/timeframes';

const KEY = 'trademax.vpSuite.v1';
const C = {
  up: '#39ff14',
  upMid: '#2ecc40',
  dn: '#b04dff',
  dnMid: '#8a2be2',
  buyBub: '#29e6d0',
  sellBub: '#ff2bd6',
  topBub: '#ffd9f5',
  prof: '#ff7a1a',
  va: '#f2d7b0',
  poc: '#ff2bd6',
  vaLine: '#29c6e6',
  negDelta: '#ff5a3c',
};
const KIND_COLOR: Record<CalloutKind, (dir: number) => string> = {
  absorption: () => '#29e6d0',
  trapped: (d) => (d < 0 ? '#29e6d0' : '#ff2bd6'),
  exhaustion: () => '#ffa31a',
  control: (d) => (d < 0 ? '#ff2bd6' : '#29e6d0'),
  entry: () => '#ff3355',
};

type BarView = 'OF-VP' | 'OF-B/A' | 'DEEP';
type ProfView = 'D-VP' | 'D-DP' | 'D-VL' | 'W-VP' | 'W-DP' | 'off';
interface Settings {
  enabled: boolean;
  bar: BarView;
  prof: ProfView;
  deltaProfile: boolean;
  composite: boolean;
  bubbles: boolean;
  /** Order-size percentile that makes an order count for the callouts (the tested setting; not the display filter). */
  detectPct: number;
  windowMs: number;
  volPane: boolean;
  callouts: boolean;
  show: Record<CalloutKind | 'levels', boolean>;
  maxCallouts: number;
  fadeBars: number;
  levelTicks: number;
  confirmBars: number;
  followBars: number;
  deltaFadeBars: number;
  alertSound: boolean;
  alertDesktop: boolean;
  webhook: string;
  alertKinds: Record<CalloutKind, boolean>;
  deep: DeepConfig;
  template: string;
  protected: boolean;
}
const DEFAULT_TEMPLATE = 'Best Orderflow (any market)';
const DEFAULTS: Settings = {
  enabled: false,
  bar: 'DEEP',
  prof: 'D-VP',
  deltaProfile: false,
  composite: false,
  bubbles: true,
  detectPct: 0.999,
  windowMs: 50,
  volPane: true,
  callouts: true,
  show: { levels: true, absorption: true, trapped: true, exhaustion: true, control: true, entry: true },
  maxCallouts: 8,
  fadeBars: 150,
  levelTicks: DEFAULT_CALLOUTS.levelTicks,
  confirmBars: DEFAULT_CALLOUTS.confirmBars,
  followBars: DEFAULT_CALLOUTS.followBars,
  deltaFadeBars: DEFAULT_CALLOUTS.fadeBars,
  alertSound: false,
  alertDesktop: false,
  webhook: '',
  alertKinds: { absorption: false, trapped: false, exhaustion: false, control: false, entry: true },
  deep: TEMPLATES[DEFAULT_TEMPLATE],
  template: DEFAULT_TEMPLATE,
  protected: false,
};
const TPL_KEY = 'trademax.vpSuite.templates';
type VariantRow = { variant: string; h1: { n: number; avgR: number; t: number }; h2: { n: number; avgR: number; t: number }; grossR: [number, number] };
const VAR = variants as unknown as { chosen: string; note: string; days: number; variants: VariantRow[] };

/** Settings from storage, every field checked (unknown / broken values fall back to the defaults). */
function cleanSettings(v: Partial<Settings> | undefined): Settings {
  const x = v ?? {};
  const s: Settings = { ...DEFAULTS, ...x, show: { ...DEFAULTS.show, ...(x.show ?? {}) }, alertKinds: { ...DEFAULTS.alertKinds, ...(x.alertKinds ?? {}) }, deep: sanitizeDeep(x.deep, DEFAULTS.deep) };
  if (!['OF-VP', 'OF-B/A', 'DEEP'].includes(s.bar)) s.bar = DEFAULTS.bar;
  if (!['D-VP', 'D-DP', 'D-VL', 'W-VP', 'W-DP', 'off'].includes(s.prof)) s.prof = DEFAULTS.prof;
  s.detectPct = Number.isFinite(s.detectPct) ? Math.min(0.9999, Math.max(0.5, s.detectPct)) : DEFAULTS.detectPct;
  s.windowMs = Number.isFinite(s.windowMs) ? Math.min(1000, Math.max(1, s.windowMs)) : DEFAULTS.windowMs;
  return s;
}

// ── Tested record (scripts/vpCalloutStudy.ts) ──
type PatStat = { n: number; decided: number; rate: number | null; z: number; h1: number | null; h2: number | null };
type EntStat = { n: number; avgR: number | null; win: number | null; t: number | null; h1: { n: number; avgR: number | null }; h2: { n: number; avgR: number | null }; medianRR: number };
const ST = study as unknown as { generated: string; days: number; symbols: string[]; tfMinutes: number; cost: number; baseline?: { rate: number }; patterns: Record<string, PatStat>; entries: Record<string, EntStat> };
const patStat = (kind: CalloutKind, dir: number): PatStat | undefined => ST.patterns?.[`${kind}|${dir > 0 ? 'bull' : 'bear'}`];
const entStat = (key: string): EntStat | undefined => ST.entries?.[key];
/** A+ only when the full-confluence entry made money after costs with t ≥ 2 on ≥ 30 trades and in both halves. */
export function entryGrade(e: EntStat | undefined): { grade: 'A+' | 'B' | 'unproven'; text: string } {
  if (!e || !e.n || e.avgR === null) return { grade: 'unproven', text: 'not tested yet' };
  const base = `${e.n} trades, ${e.avgR >= 0 ? '+' : ''}${e.avgR.toFixed(2)} R each after costs (win ${Math.round((e.win ?? 0) * 100)} %, t ${e.t ?? '—'})`;
  if (e.n >= 30 && (e.t ?? 0) >= 2 && (e.h1.avgR ?? -1) > 0 && (e.h2.avgR ?? -1) > 0) return { grade: 'A+', text: base };
  if (e.n >= 30 && e.avgR > 0 && (e.h1.avgR ?? -1) > 0 && (e.h2.avgR ?? -1) > 0) return { grade: 'B', text: `${base} — positive but not yet significant` };
  return { grade: 'unproven', text: `${base} — no proven edge: paper trade only` };
}

const CSS = `
.vps-leg b{color:var(--accent);font-weight:600}
.vps-leg .vps-stat{font-variant-numeric:tabular-nums;margin-left:6px}
.vps-strip{position:fixed;z-index:6;display:flex;gap:10px;align-items:center;padding:3px 8px;background:rgba(14,10,9,.82);border:1px solid #2c1d14;border-radius:6px;font:11px system-ui,sans-serif;color:#a8957d}
.vps-strip label{display:flex;gap:3px;align-items:center;cursor:pointer;white-space:nowrap}
.vps-strip input{margin:0;accent-color:var(--accent)}
.vps-strip .sep{width:1px;height:14px;background:#3a2a20}
.vps-pop{position:absolute;left:8px;top:64px;z-index:7;width:640px;max-width:calc(100vw - 40px);height:min(560px,76vh);display:grid;grid-template-columns:150px 1fr;grid-template-rows:auto 1fr auto;background:#15100e;border:1px solid var(--accent);border-radius:8px;font:12px system-ui,sans-serif;color:#eadfce;box-shadow:0 12px 40px rgba(0,0,0,.5)}
.vps-pop .hd{grid-column:1/-1;display:flex;align-items:center;gap:10px;padding:8px 12px;border-bottom:1px solid #3a2a20}
.vps-pop .hd b{font-size:13px}
.vps-pop .hd .sp{flex:1}
.vps-pop .nav{border-right:1px solid #3a2a20;padding:6px 0;overflow:auto}
.vps-pop .nav div{padding:6px 12px;font-size:11px;font-weight:600;letter-spacing:.3px;color:#a8957d;cursor:pointer}
.vps-pop .nav div.on{background:#0e0a09;color:#eadfce;border-left:3px solid var(--accent);padding-left:9px}
.vps-pop .bd{overflow:auto;padding:6px 12px}
.vps-pop details{border-bottom:1px solid #2c1d14;padding:4px 0}
.vps-pop summary{cursor:pointer;font-size:11px;font-weight:700;color:#eadfce;letter-spacing:.3px;list-style:none}
.vps-pop summary::before{content:'⌃ ';color:#a8957d}
.vps-pop details:not([open]) summary::before{content:'⌄ '}
.vps-pop .g{display:grid;grid-template-columns:1fr 150px;gap:5px 10px;align-items:center;padding:6px 0 4px 14px}
.vps-pop input,.vps-pop select{background:#0e0a09;border:1px solid #3a2a20;color:#eadfce;border-radius:5px;padding:3px 5px;font:12px system-ui,sans-serif;width:100%;box-sizing:border-box}
.vps-pop input[type=checkbox]{width:auto;justify-self:start;accent-color:var(--accent)}
.vps-pop input[type=color]{padding:0;height:22px;width:44px}
.vps-pop table{width:100%;border-collapse:collapse;font-size:11px;margin-top:4px}
.vps-pop td{padding:2px 4px;border-bottom:1px solid #2c1d14}
.vps-pop .mu{color:#a8957d}
.vps-pop .ok{color:#39ff14}.vps-pop .bad{color:#ff5a3c}
.vps-pop .ft{grid-column:1/-1;display:flex;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid #3a2a20}
.vps-pop .ft select{width:auto;max-width:190px}
.vps-pop .ft input[type=text]{width:120px}
.vps-pop .btn{background:#0e0a09;border:1px solid #3a2a20;color:#eadfce;border-radius:6px;padding:4px 10px;cursor:pointer}
.vps-pop .apply{border-color:var(--accent);color:var(--accent)}
.vps-pop .save{background:var(--accent);border-color:var(--accent);color:#1a1000;font-weight:700}
.vps-pop fieldset{border:0;margin:0;padding:0;min-width:0}
`;

const rgba = (hex: string, a: number) => `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${Math.max(0, Math.min(1, a))})`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Greedy word wrap for canvas text (at most `max` lines; the last one ends in … when cut). */
function wrap(g: CanvasRenderingContext2D, text: string, w: number, max = 3): string[] {
  const words = text.split(/\s+/);
  const out: string[] = [];
  let line = '';
  let k = 0;
  for (; k < words.length; k++) {
    const t = line ? `${line} ${words[k]}` : words[k];
    if (g.measureText(t).width > w && line) {
      out.push(line);
      line = words[k];
      if (out.length === max) break;
    } else line = t;
  }
  if (out.length < max && line) out.push(line);
  else if (k < words.length) out[max - 1] = `${out[max - 1].replace(/\s*\S{0,3}$/, '')}…`;
  return out;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** Height kept free at the bottom of the price pane for the preset strip. */
const STRIP_H = 34;
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
type CT = Callout & { t: number; tAt: number };

export function mountVpSuite(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  // Stored as { global, by: { 'SYMBOL|tfMs': settings } }; the first release stored one flat object (taken as `global`).
  type Store = { global?: Partial<Settings>; by?: Record<string, Partial<Settings>> };
  const readStore = (): Store => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Store & Partial<Settings>;
      return v.global || v.by ? v : { global: v };
    } catch {
      return {};
    }
  };
  const scopeKey = () => `${app.feed?.symbol ?? ''}|${app.cfg?.timeframeMs ?? 0}`;
  let scope = scopeKey();
  const loadFor = (k: string) => {
    const st = readStore();
    return cleanSettings(st.by?.[k] ?? st.global);
  };
  let S: Settings = loadFor(scope);
  const save = () => {
    try {
      const st = readStore();
      st.global = S; // `enabled` and the newest choices carry over to markets not set yet
      st.by = { ...(st.by ?? {}), [scope]: S };
      localStorage.setItem(KEY, JSON.stringify(st));
    } catch {
      /* storage unavailable */
    }
  };
  let dead = false;
  const rowSize = () => app.grid?.rowSize ?? 0.01;
  const fmt = (p: number) => fmtPrice(p, rowSize());
  const bars = (): FootprintBar[] => (app.fp?.bars ?? []) as FootprintBar[];
  const tf = () => app.cfg?.timeframeMs ?? 60_000;
  /** HH:MM in the chart's time zone (the same clock as the time axis). */
  const hhmm = (ts: number) => {
    const m = localTime(ts, app.cfg.strategy.tz).minutes;
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  };

  // ── Aggressive orders → bubbles (from every print, live and history replay) ──
  let fp: FootprintAggregator | undefined;
  let agg = new OrderAggregator(S.windowMs);
  let sizes = new OrderSizes(20_000);
  type Big = AggOrder & { det: boolean; auto: boolean };
  let bubbles = new Map<number, Big[]>();
  let thrBar = NaN;
  let thrDet = Infinity;
  let thrAuto = Infinity;
  /** Order sizes carry no information (tick-volume data): checked when each bar opens. */
  let flatSizes = false;
  let calloutsKey = '';
  /** Volume traded after the bar's high / low so far (Deep Print PULLBACK), from the live prints. */
  let pull = new Map<number, { hi: number; lo: number; afterHi: number; afterLo: number }>();
  const reset = () => {
    agg = new OrderAggregator(S.windowMs);
    sizes = new OrderSizes(20_000);
    bubbles = new Map();
    pull = new Map();
    thrBar = NaN;
    thrDet = Infinity;
    thrAuto = Infinity;
    flatSizes = false;
    calloutsKey = '';
  };
  /** Ticks-only feed (or sizes without information): no big orders to show, nothing for the callouts to stand on. */
  const ticksOnly = () => TICKS_ONLY_FEEDS.has(app.feed?.feedKind ?? '') || flatSizes;
  const sync = () => {
    const now = app.fp ? app.tradeFp : undefined;
    if (now === fp) return;
    // Older history pages swap in a new aggregator holding the same bars: keep what was measured.
    const same = sameSeries(fp, now);
    fp = now;
    if (same) return;
    reset();
  };
  const take = (o?: AggOrder) => {
    if (!o) return;
    // Thresholds in force when the order's bar opened (from orders closed before it): the callouts' tested
    // percentile and the Big Trades automatic intensity. Manual Big Trades ranges are applied when drawing.
    if (o.bar !== thrBar) {
      thrBar = o.bar;
      flatSizes = !sizesInformative(sizes);
      const ok = sizes.count >= 500 && !flatSizes;
      // A "big" order must also be above the typical one (on uniform sizes the percentile equals the median).
      const med = ok ? sizes.threshold(0.5) : Infinity;
      const above = (x: number) => (x > med ? x : Infinity);
      thrDet = ok ? above(sizes.threshold(S.detectPct)) : Infinity;
      thrAuto = ok ? above(sizes.threshold(INTENSITY_PCT[S.deep.bigTrades.intensity])) : Infinity;
    }
    sizes.push(o.size);
    const bt = S.deep.bigTrades;
    const det = o.size >= thrDet;
    const auto = o.size >= thrAuto;
    const manual = !ticksOnly() && bt.filterMode === 'manual' && o.size >= bt.manualMin && (bt.manualMax <= 0 || o.size <= bt.manualMax);
    if (det || auto || manual) {
      const list = bubbles.get(o.bar) ?? [];
      list.push({ ...o, det, auto });
      // Keep the 300 largest of a bar (a busy bar at a low intensity would otherwise hold thousands).
      if (list.length > 330) list.sort((a, b) => b.size - a.size).splice(300);
      bubbles.set(o.bar, list);
      if (bubbles.size > 4000) bubbles.delete(bubbles.keys().next().value as number);
    }
  };
  const host = app.plugins;
  const origTrade = host.onTrade.bind(host);
  host.onTrade = (t: Trade) => {
    origTrade(t);
    if (!S.enabled || dead) return;
    try {
      sync();
      // The print's own bar (not fp.last: during a history replay older prints fill older bars).
      const start = app.tradeFp?.barStartOf(t.ts);
      if (start === undefined) return;
      take(agg.add(t, start));
      const pb = pull.get(start);
      if (!pb) pull.set(start, { hi: t.price, lo: t.price, afterHi: 0, afterLo: 0 });
      else {
        if (t.price > pb.hi) (pb.hi = t.price), (pb.afterHi = 0);
        else pb.afterHi += t.size;
        if (t.price < pb.lo) (pb.lo = t.price), (pb.afterLo = 0);
        else pb.afterLo += t.size;
      }
      if (pull.size > 4000) pull.delete(pull.keys().next().value as number);
    } catch (e) {
      console.error('[vp suite]', e); // never break the trade pipeline
    }
  };

  // ── Callouts (closed bars only; recomputed when a bar closes) ──
  let callouts: CT[] = [];
  let lastAlerted = '';
  const dismissed = new Set<string>();
  const moved = new Map<string, { dx: number; dy: number }>();
  const idOf = (c: CT) => `${c.kind}${c.dir}@${c.t}:${c.tAt}:${c.price}`;
  const closedBars = () => {
    const bs = bars();
    const now = Date.now();
    let n = bs.length;
    while (n > 0 && bs[n - 1].start + tf() > now) n--;
    return bs.slice(Math.max(0, n - 1500), n);
  };
  const refreshCallouts = () => {
    if (!S.enabled || !S.callouts || !app.grid) return;
    if (ticksOnly()) {
      callouts = [];
      return;
    }
    const bs = closedBars();
    const key = `${bs.length}|${bs[bs.length - 1]?.start}|${bubbles.size}|${S.detectPct}|${S.levelTicks}|${S.confirmBars}|${S.followBars}|${S.deltaFadeBars}`;
    if (key === calloutsKey || bs.length < 30) return;
    calloutsKey = key;
    // Candle-history bars carry estimated deltas: give them none, so patterns only stand on real trades.
    const cb: CBar[] = bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.approx ? 0 : b.delta }));
    const orders: AggOrder[] = [];
    for (const b of bs) for (const o of bubbles.get(b.start) ?? []) if (o.det) orders.push(o);
    const bub = bubblesByBar(cb, orders, () => 0); // already filtered by the tested threshold of their bar
    const levels = computeLevels(bs, rowSize());
    const prev = new Set(callouts.map(idOf));
    callouts = detectCallouts(cb, bub, levels, { ...DEFAULT_CALLOUTS, tick: rowSize(), levelTicks: S.levelTicks, confirmBars: S.confirmBars, followBars: S.followBars, fadeBars: S.deltaFadeBars }, fmt).map(
      (c) => ({ ...c, t: bs[c.bar].start, tAt: bs[c.at].start }),
    );
    // Alerts for callouts confirmed by the newest closed bar (never for history being replayed).
    const last = bs.length - 1;
    const fresh = callouts.filter((c) => c.at === last && S.alertKinds[c.kind] && !prev.has(idOf(c)));
    const tag = `${bs[last].start}`;
    if (fresh.length && tag !== lastAlerted && !app.replaying) {
      lastAlerted = tag;
      for (const c of fresh) alert(c);
    }
  };
  const beep = () => {
    try {
      const a = new AudioContext();
      const o = a.createOscillator();
      const gn = a.createGain();
      o.frequency.value = 880;
      gn.gain.value = 0.08;
      o.connect(gn).connect(a.destination);
      o.start();
      o.stop(a.currentTime + 0.18);
      o.onended = () => void a.close();
    } catch {
      /* no audio */
    }
  };
  const alert = (c: CT) => {
    const sym = app.feed?.symbol ?? '';
    const text = `${sym} ${c.title} @ ${fmt(c.price)}${c.entry ? ` · stop ${fmt(c.entry.stop)} · target ${fmt(c.entry.target)} (R:R ${c.entry.rr.toFixed(1)})` : ''}`;
    app.pushEvent?.({ ts: Date.now(), level: 'signal', text: `TM VP Suite: ${text}` });
    if (S.alertSound) beep();
    if (S.alertDesktop && 'Notification' in window && Notification.permission === 'granted') new Notification('TradeMax — TM VP Suite', { body: text });
    if (S.webhook)
      void sendWebhook(S.webhook, {
        source: 'TM VP Suite',
        symbol: sym,
        pattern: c.kind,
        title: c.title,
        dir: c.dir > 0 ? 'bullish' : 'bearish',
        price: c.price,
        barTime: new Date(c.t).toISOString(),
        confirmedAt: new Date(c.tAt).toISOString(),
        level: c.level ?? null,
        entry: c.entry ?? null,
        evidence: { bubbles: c.evidence.bubbles?.map((b) => ({ side: b.side, size: b.size, vwap: b.vwap })), deltas: c.evidence.deltas?.map((d) => d.delta), refs: c.evidence.refs?.map((r) => r.title) },
      }).catch((e) => console.warn('[vp suite] webhook', e));
  };

  // ── Profiles (throttled: the developing session changes with every print) ──
  let profCache: { key: string; at: number; prof?: VpProfile; va?: ValueArea; delta?: number[] } | undefined;
  const profile = () => {
    const bs = bars();
    if (!bs.length || !app.grid || S.prof === 'off') return undefined;
    const kind = S.prof.startsWith('W') ? 'weekly' : 'daily';
    let from = bs.length - 1;
    if (S.composite) from = 0;
    else {
      const k = sessionKey(bs[bs.length - 1].start, kind);
      while (from > 0 && sessionKey(bs[from - 1].start, kind) === k) from--;
    }
    const key = `${S.prof}|${S.composite}|${from}|${bs.length}|${bs[from].start}`;
    if (profCache && profCache.key === key && Date.now() - profCache.at < 500) return profCache;
    const prof = profileOf(bs, from, bs.length - 1, rowSize(), 240);
    profCache = { key, at: Date.now(), prof, va: prof ? valueArea(prof) : undefined, delta: prof?.ask.map((a, k) => a - prof.bid[k]) };
    return profCache;
  };

  /** The chart switched market or timeframe: take that pair's settings (keeping the suite on). */
  const syncScope = () => {
    const k = scopeKey();
    if (k === scope) return;
    scope = k;
    const on = S.enabled;
    S = { ...loadFor(k), enabled: on };
    calloutsKey = '';
    profCache = undefined;
    renderStrip();
  };

  // ── Drawing ──
  const hoverBubbles: Array<{ x: number; y: number; r: number; o: Big }> = [];
  let boxes: Array<Box & { id: string; c: CT; ax: number; ay: number; close: Box }> = [];
  let mouse: { x: number; y: number } | undefined;
  let hovering = false;
  const barViewActive = () => S.enabled && !dead && !!app.fp && !!app.grid && (chart.transform?.barW ?? 0) >= 14 && !chart.transform?.priceBased;
  chart.claim('footprint', 'vpSuite', barViewActive);

  const drawBarProfiles = (g: CanvasRenderingContext2D, t: ChartTransform, bs: readonly FootprintBar[]) => {
    const barW = t.barW ?? 9;
    const rs = rowSize();
    const rowPx = Math.abs(t.pToY(0) - t.pToY(rs));
    const merge = Math.max(1, Math.ceil(2 / Math.max(1e-9, rowPx))); // rows of at least 2 px
    let maxRow = 0;
    const cache = new Map<number, Map<number, { bid: number; ask: number }>>();
    for (let i = t.first; i <= t.last; i++) {
      const b = bs[i];
      if (!b) continue;
      const m = new Map<number, { bid: number; ask: number }>();
      for (const [r, lv] of b.levels) {
        const k = Math.floor(r / merge);
        const x = m.get(k) ?? { bid: 0, ask: 0 };
        x.bid += lv.bid;
        x.ask += lv.ask;
        m.set(k, x);
      }
      cache.set(i, m);
      for (const v of m.values()) maxRow = Math.max(maxRow, v.bid + v.ask);
    }
    if (!(maxRow > 0)) return;
    const len = barW * 1.15; // may overlap the next bar slightly, as in the reference
    const h = Math.max(1, rowPx * merge - 1);
    g.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
    for (let i = t.first; i <= t.last; i++) {
      const b = bs[i];
      const m = cache.get(i);
      if (!b || !m) continue;
      const x0 = t.barIndexToX(i) - barW / 2 + 2;
      const up = b.close >= b.open;
      g.globalAlpha = b.approx ? 0.45 : 1; // candle-history bars: the per-price split is an estimate
      g.strokeStyle = up ? C.up : C.dn;
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(x0, t.pToY(b.high));
      g.lineTo(x0, t.pToY(b.low));
      g.stroke();
      let pocK = NaN;
      let pocV = -1;
      for (const [k, v] of m) if (v.bid + v.ask > pocV) (pocV = v.bid + v.ask), (pocK = k);
      for (const [k, v] of m) {
        const y = t.pToY((k * merge + (merge - 1) / 2) * rs) - h / 2;
        const la = (v.ask / maxRow) * len;
        const lb = (v.bid / maxRow) * len;
        const isPoc = k === pocK;
        const buyBig = v.ask >= v.bid;
        g.fillStyle = buyBig ? (isPoc ? C.up : C.upMid) : isPoc ? C.dn : C.dnMid;
        g.fillRect(x0 + 1, y, buyBig ? la : lb, h);
        g.fillStyle = rgba(buyBig ? C.dnMid : C.upMid, 0.85);
        g.fillRect(x0 + 1, y, buyBig ? lb : la, h);
        if (isPoc) {
          g.fillStyle = '#ffffff';
          g.fillRect(x0 - 4, y + h / 2 - 0.75, 4, 1.5);
        }
      }
      if (barW >= 22) {
        const y0 = up ? t.pToY(b.low) + 12 : t.pToY(b.high) - 16;
        g.fillStyle = '#ffffff';
        g.fillText(fmtK(b.volume), x0 - 2, y0);
        g.fillStyle = b.delta >= 0 ? C.up : C.negDelta;
        g.fillText(fmtK(b.delta), x0 - 2, y0 + 11);
      }
    }
    g.globalAlpha = 1;
  };

  /** Big Trades: the orders the filter keeps, sized and faded by their z-score among the visible ones. */
  const drawBubbles = (g: CanvasRenderingContext2D, t: ChartTransform, bs: readonly FootprintBar[]) => {
    hoverBubbles.length = 0;
    const bt = S.deep.bigTrades;
    if (!bt.on || ticksOnly()) return;
    const keep = (o: Big) => (bt.filterMode === 'manual' ? o.size >= bt.manualMin && (bt.manualMax <= 0 || o.size <= bt.manualMax) : o.auto);
    const barW = t.barW ?? 9;
    // Zoomed out, bars are narrow: each bar's largest orders only.
    const perBar = barW >= 28 ? Infinity : barW >= 14 ? 3 : 1;
    const list: Array<{ i: number; o: Big }> = [];
    for (let i = t.first; i <= t.last; i++) {
      const os = (bubbles.get(bs[i]?.start ?? -1) ?? []).filter(keep);
      for (const o of perBar === Infinity ? os : os.sort((x, y) => y.size - x.size).slice(0, perBar)) list.push({ i, o });
    }
    if (!list.length) return;
    const sizesV = list.map((x) => x.o.size);
    const mean = sizesV.reduce((s2, x) => s2 + x, 0) / sizesV.length;
    const sd = Math.sqrt(sizesV.reduce((s2, x) => s2 + (x - mean) ** 2, 0) / sizesV.length);
    // Base unit = the row height (as in the reference), kept within 3–24 px (and half a bar) so bubbles stay visible
    // zoomed out and do not swallow the chart zoomed in.
    const rowPx = Math.abs(t.pToY(0) - t.pToY(rowSize()));
    const base = Math.max(3, Math.min(24, rowPx, barW / 2));
    list.sort((x, y) => y.o.size - x.o.size); // big first, small on top
    g.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const { i, o } of list) {
      const st = bigTradeStyle(o.size, mean, sd, bt, base);
      const x = t.barIndexToX(i);
      const y = t.pToY(o.vwap);
      const col = o.side === 'buy' ? bt.askColor : bt.bidColor;
      const shape = () => {
        g.beginPath();
        if (bt.marker === 'square') g.rect(x - st.r, y - st.r, st.r * 2, st.r * 2);
        else g.arc(x, y, st.r, 0, Math.PI * 2);
      };
      // Soft glow ring, fill by opacity (none when hollow), slightly brighter rim.
      g.save();
      g.shadowColor = col;
      g.shadowBlur = 6 + 14 * st.u;
      g.strokeStyle = rgba(col, Math.min(1, st.alpha + 0.15));
      g.lineWidth = 3;
      shape();
      g.stroke();
      g.restore();
      if (!bt.hollow) {
        g.fillStyle = rgba(col, st.alpha);
        shape();
        g.fill();
      }
      g.strokeStyle = rgba(col, Math.min(1, st.alpha + 0.45));
      g.lineWidth = 1.5;
      shape();
      g.stroke();
      if (bt.showText && st.r >= 10) {
        g.fillStyle = 'rgba(255,255,255,.85)';
        g.fillText(fmtK(o.size), x, y);
      }
      hoverBubbles.push({ x, y, r: st.r, o });
    }
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
  };

  /** One Deep Print column of a bar: profile bars or bid × ask boxes, plus its per-bar studies. */
  const drawDeepColumn = (g: CanvasRenderingContext2D, t: ChartTransform, b: FootprintBar, x0: number, w: number, cfg: DeepPrintCfg, visRef: number) => {
    const grp = Math.max(1, Math.round(cfg.tickGroup));
    const rs = rowSize() * grp;
    const h = Math.max(1, Math.abs(t.pToY(0) - t.pToY(rs)) - 1);
    const rows = groupRows(b, grp);
    if (!rows.length) return;
    // Grouped row k covers rows [k·grp, (k+1)·grp − 1]: centred on their middle price.
    const yOf = (k: number) => t.pToY((k * grp + (grp - 1) / 2) * rowSize()) - h / 2;
    const vals = rows.map((r) => rowValue(r, cfg.type));
    const ref = cfg.proportion === 'visible' ? visRef : proportionRef(cfg.type === 'askbid' ? rows.flatMap((r) => [r.ask, r.bid]) : vals, cfg);
    if (!(ref > 0)) return;
    const len = (v: number) => Math.min(1, Math.abs(v) / ref) * w;
    const va = cfg.valueArea || cfg.poc ? barValueArea(rows) : undefined;
    const maxVol = Math.max(...rows.map((r) => r.ask + r.bid));
    const text = cfg.mode === 'box' && h >= 9 && w >= 46;
    g.font = `600 ${Math.min(11, Math.max(8, Math.floor(h - 1)))}px ui-monospace, Menlo, Consolas, monospace`;
    g.textBaseline = 'middle';
    for (let n = 0; n < rows.length; n++) {
      const r = rows[n];
      const v = vals[n];
      const y = yOf(r.k);
      if (y < (t.priceTop ?? 0) - h || y > t.priceBottom) continue;
      const shown = passFilter(cfg.type === 'askbid' ? r.ask + r.bid : v, cfg.filterMin, cfg.filterMax);
      const buy = r.ask >= r.bid;
      if (cfg.mode === 'profile') {
        if (!shown) continue;
        if (cfg.type === 'askbid') {
          g.fillStyle = buy ? C.upMid : C.dnMid;
          g.fillRect(x0, y, len(buy ? r.ask : r.bid), h);
          g.fillStyle = rgba(buy ? C.dnMid : C.upMid, 0.85);
          g.fillRect(x0, y, len(buy ? r.bid : r.ask), h);
        } else {
          g.fillStyle = (cfg.type === 'delta' ? v >= 0 : buy) ? C.upMid : C.dnMid;
          g.fillRect(x0, y, len(v), h);
        }
      } else {
        // Box: width ∝ the row's volume, outlined in the dominant side's colour, the bar's largest row filled.
        const bw = Math.max(2, len(cfg.type === 'delta' ? v : r.ask + r.bid) * (text ? 0.55 : 1));
        const col = buy ? C.up : C.dn;
        if (shown) {
          g.fillStyle = r.ask + r.bid === maxVol ? rgba(col, 0.85) : rgba(col, 0.18);
          g.fillRect(x0, y, bw, h);
          g.strokeStyle = col;
          g.lineWidth = 1;
          g.strokeRect(x0 + 0.5, y + 0.5, bw - 1, Math.max(0.5, h - 1));
        }
        if (text) {
          g.fillStyle = shown ? '#ffffff' : 'rgba(255,255,255,.35)';
          g.textAlign = 'left';
          g.fillText(fmtK(r.bid), x0 + 2, y + h / 2);
          g.textAlign = 'right';
          g.fillText(fmtK(r.ask), x0 + w - 2, y + h / 2);
          g.textAlign = 'left';
        }
      }
      if (cfg.singlePrint && r.ask + r.bid <= cfg.singlePrintMax) {
        g.strokeStyle = '#ffe600';
        g.lineWidth = 1;
        g.strokeRect(x0 + 0.5, y + 0.5, w - 1, Math.max(0.5, h - 1));
      }
    }
    if (va && cfg.poc) {
      g.strokeStyle = '#ffffff';
      g.lineWidth = 1;
      g.strokeRect(x0 - 0.5, yOf(va.poc) - 0.5, w + 1, h + 1);
    }
    if (va && cfg.valueArea) {
      g.strokeStyle = rgba(C.vaLine, 0.9);
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(x0 - 2, yOf(va.vah));
      g.lineTo(x0 - 2, yOf(va.val) + h);
      g.stroke();
    }
    if (cfg.volCluster)
      for (const [k0, k1] of volClusters(rows, cfg.volClusterPct)) {
        g.strokeStyle = '#ffa31a';
        g.lineWidth = 1.5;
        g.strokeRect(x0 - 1, yOf(k1) - 1, w + 2, yOf(k0) - yOf(k1) + h + 2);
      }
    g.font = '600 9px ui-monospace, Menlo, Consolas, monospace';
    g.textBaseline = 'alphabetic';
    if (cfg.ratio) {
      const rt = extremeRatios(rows);
      g.fillStyle = '#eadfce';
      if (rt.high !== undefined) g.fillText(rt.high.toFixed(2), x0, t.pToY(b.high) - 4);
      if (rt.low !== undefined) g.fillText(rt.low.toFixed(2), x0, t.pToY(b.low) + 12);
    }
    const pb = cfg.pullback ? pull.get(b.start) : undefined;
    if (pb) {
      g.fillStyle = '#a8957d';
      g.fillText(`PB ${fmtK(pb.afterHi)}`, x0, t.pToY(b.high) - (cfg.ratio ? 14 : 4));
      g.fillText(`PB ${fmtK(pb.afterLo)}`, x0, t.pToY(b.low) + (cfg.ratio ? 22 : 12));
    }
    if (cfg.stats && w >= 18) {
      // Stats stack under the bar: volume, delta (by sign), trades.
      g.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
      const y0 = t.pToY(b.low) + (pb ? 32 : cfg.ratio ? 24 : 13);
      g.fillStyle = '#ffffff';
      g.fillText(fmtK(b.volume), x0, y0);
      g.fillStyle = b.delta >= 0 ? C.up : C.sellBub;
      g.fillText(fmtK(b.delta), x0, y0 + 11);
      g.fillStyle = '#a8957d';
      g.fillText(fmtK(b.trades), x0, y0 + 22);
    }
  };

  /** Deep ×2 (both Deep Prints side by side) or OF-B/A (one bid × ask box column) for the visible bars. */
  const drawDeep = (g: CanvasRenderingContext2D, t: ChartTransform, bs: readonly FootprintBar[], cols: DeepPrintCfg[]) => {
    const barW = t.barW ?? 9;
    const on = cols.filter((c) => c.on);
    if (!on.length) return;
    const total = on.reduce((s2, c) => s2 + c.width, 0) || 1;
    // Visible-relative proportion: the largest row of the visible bars, per column.
    const visRefs = on.map((c) => {
      if (c.proportion !== 'visible') return 0;
      let m = 0;
      for (let i = t.first; i <= t.last; i++) if (bs[i]) for (const r of groupRows(bs[i], c.tickGroup)) m = Math.max(m, c.type === 'askbid' ? Math.max(r.ask, r.bid) : Math.abs(rowValue(r, c.type)));
      return m;
    });
    for (let i = t.first; i <= t.last; i++) {
      const b = bs[i];
      if (!b) continue;
      const left = t.barIndexToX(i) - barW / 2 + 1;
      g.globalAlpha = b.approx ? 0.45 : 1; // candle-history bars: the per-price split is an estimate
      g.strokeStyle = b.close >= b.open ? C.up : C.dn;
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(left + 1.5, t.pToY(b.high));
      g.lineTo(left + 1.5, t.pToY(b.low));
      g.stroke();
      let x = left + 5;
      const usable = barW - 8;
      on.forEach((c, n) => {
        const w = (usable * c.width) / total;
        drawDeepColumn(g, t, b, x, w - 2, c, visRefs[n]);
        x += w;
      });
    }
    g.globalAlpha = 1;
  };

  const drawBubbleTip = (g: CanvasRenderingContext2D, t: ChartTransform, h: { o: Big; x: number; y: number; r: number }) => {
    const o = h.o;
    const lines = [`Aggr. ${o.side === 'buy' ? 'Buy' : 'Sell'} ${fmtK(o.size)} · Avg. ${+o.avg.toPrecision(3)}`, `Range: ${fmt(o.high)} - ${fmt(o.low)}`, `VWAP: ${fmt(o.vwap)}`, `${o.prints} prints · ${hhmm(o.ts)}:${String(new Date(o.ts).getUTCSeconds()).padStart(2, '0')}`];
    g.font = '600 11px ui-monospace, Menlo, Consolas, monospace';
    const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 14;
    const bh = lines.length * 15 + 8;
    const left = h.x - h.r - 40 - w >= 4;
    const bx = left ? h.x - h.r - 40 - w : h.x + h.r + 40;
    const by = Math.max((t.priceTop ?? 0) + 4, h.y - h.r - bh - 6);
    const col = o.side === 'buy' ? S.deep.bigTrades.askColor : S.deep.bigTrades.bidColor;
    g.strokeStyle = col;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(left ? bx + w : bx, by + bh / 2);
    g.lineTo(h.x + (left ? -h.r : h.r) * 0.7, h.y);
    g.stroke();
    g.fillStyle = col;
    g.beginPath();
    g.roundRect(bx, by, w, bh, 3);
    g.fill();
    g.fillStyle = o.side === 'buy' ? '#04201c' : '#ffffff';
    lines.forEach((l, k) => g.fillText(l, bx + 7, by + 16 + k * 15));
  };

  const drawProfile = (g: CanvasRenderingContext2D, t: ChartTransform) => {
    const pc = profile();
    if (!pc?.prof || !pc.va) return;
    const p = pc.prof;
    const va = pc.va;
    const top = t.priceTop ?? 0;
    const h = Math.max(1, Math.abs(t.pToY(0) - t.pToY(p.step)) - 0.5);
    const maxV = Math.max(...p.vol);
    const width = Math.min(220, t.plotRight * 0.22);
    const showVol = S.prof === 'D-VP' || S.prof === 'W-VP';
    const showDelta = S.prof === 'D-DP' || S.prof === 'W-DP' || (S.deltaProfile && showVol);
    if (showVol)
      for (let k = 0; k < p.vol.length; k++) {
        if (!p.vol[k]) continue;
        const y = t.pToY(rowOf(p, k)) - h / 2;
        if (y < top - h || y > t.priceBottom) continue;
        const inVa = k >= va.valIdx && k <= va.vahIdx;
        g.fillStyle = k === va.pocIdx ? rgba(C.poc, 0.85) : rgba(inVa ? C.va : C.prof, inVa ? 0.55 : 0.6);
        g.fillRect(0, y, (p.vol[k] / maxV) * width, h);
      }
    if (showDelta && pc.delta) {
      const maxD = Math.max(...pc.delta.map(Math.abs)) || 1;
      const cx = showVol ? width + 70 : 70;
      g.strokeStyle = 'rgba(255,255,255,.15)';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(cx, top);
      g.lineTo(cx, t.priceBottom);
      g.stroke();
      for (let k = 0; k < pc.delta.length; k++) {
        const d = pc.delta[k];
        if (!d) continue;
        const y = t.pToY(rowOf(p, k)) - h / 2;
        if (y < top - h || y > t.priceBottom) continue;
        const w = (Math.abs(d) / maxD) * 64;
        g.fillStyle = rgba(d > 0 ? C.up : C.dnMid, 0.7);
        g.fillRect(d > 0 ? cx : cx - w, y, w, h);
      }
    }
    const line = (price: number, col: string, wd: number) => {
      const y = Math.round(t.pToY(price)) + 0.5;
      if (y < top || y > t.priceBottom) return;
      g.strokeStyle = col;
      g.lineWidth = wd;
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(t.plotRight, y);
      g.stroke();
    };
    line(va.vah, rgba(C.vaLine, 0.8), 1);
    line(va.val, rgba(C.vaLine, 0.8), 1);
    line(va.poc, C.poc, 1.5);
  };

  /** Prior-day VAH / VAL and developing POC as labelled yellow lines (the VALUE AREA HIGH / POC callouts). */
  let levCache: { key: string; L?: { pvah: number; pval: number; poc: number } } | undefined;
  const levelsNow = (bs: readonly FootprintBar[]) => {
    const key = `${bs.length}|${bs[0]?.start}|${Math.floor(Date.now() / 1000)}`;
    if (levCache?.key !== key) {
      const L = computeLevels(bs.slice(-1500), rowSize());
      const l = L[L.length - 1];
      levCache = { key, L: l ? { pvah: l.pvah, pval: l.pval, poc: l.poc } : undefined };
    }
    return levCache.L;
  };
  const drawLevels = (g: CanvasRenderingContext2D, t: ChartTransform, bs: readonly FootprintBar[]) => {
    if (!S.callouts || !S.show.levels || !bs.length) return;
    const L = levelsNow(bs);
    if (!L) return;
    const items: Array<[number, string, string]> = [
      [L.pvah, 'VALUE AREA HIGH', "Prior day's top of value"],
      [L.pval, 'VALUE AREA LOW', "Prior day's bottom of value"],
      [L.poc, 'POINT OF CONTROL', "Today's most traded price"],
    ];
    const taken: Box[] = [];
    for (const [p, title, sub] of items) {
      if (!Number.isFinite(p)) continue;
      const y = Math.round(t.pToY(p)) + 0.5;
      if (y < (t.priceTop ?? 0) + 26 || y > t.priceBottom) continue;
      const labelled = y <= t.priceBottom - STRIP_H; // the line still shows behind the preset strip, the label does not
      g.strokeStyle = 'rgba(255,230,0,.75)';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(t.plotRight, y);
      g.stroke();
      if (!labelled) continue;
      g.font = '800 10px system-ui, sans-serif';
      const label = `${title} · ${fmt(p)}`;
      g.font = '800 10px system-ui, sans-serif';
      const w = g.measureText(label).width + 12;
      g.font = '600 9px system-ui, sans-serif';
      const span = w + 8 + g.measureText(sub).width;
      g.font = '800 10px system-ui, sans-serif';
      // Levels close together: the next label goes to the right of the one it would cover.
      let x = Math.max(8, t.plotRight * 0.42);
      while (taken.some((b) => overlaps(b, { x, y: y - 24, w: span, h: 18 })) && x < t.plotRight - span) x += span + 12;
      taken.push({ x, y: y - 24, w: span, h: 18 });
      g.fillStyle = 'rgba(10,10,16,.85)';
      g.strokeStyle = '#ffe600';
      g.beginPath();
      g.roundRect(x, y - 24, w, 18, 4);
      g.fill();
      g.stroke();
      g.fillStyle = '#ffe600';
      g.fillText(label, x + 6, y - 11);
      g.font = '600 9px system-ui, sans-serif';
      g.fillStyle = '#eadfce';
      g.fillText(sub, x + w + 6, y - 11);
    }
  };

  const drawCallouts = (g: CanvasRenderingContext2D, t: ChartTransform, bs: readonly FootprintBar[]) => {
    boxes = [];
    if (!S.callouts) return;
    const idx = new Map(bs.map((b, i) => [b.start, i]));
    const lastClosed = idx.get(closedBars().at(-1)?.start ?? -1) ?? bs.length - 1;
    const visible = callouts
      .filter((c) => S.show[c.kind] && !dismissed.has(idOf(c)) && lastClosed - (idx.get(c.tAt) ?? -1e9) <= S.fadeBars)
      .map((c) => ({ c, i: idx.get(c.t) }))
      .filter((x): x is { c: CT; i: number } => x.i !== undefined && x.i >= t.first && x.i <= t.last)
      .slice(-S.maxCallouts)
      .reverse(); // newest first: they get the free spots, an old one without room is left out
    const placed: Box[] = [];
    const W = 214;
    for (const { c, i } of visible) {
      const off = i - c.bar; // callout bar indexes → chart bar indexes
      const col = KIND_COLOR[c.kind](c.dir);
      const ax = t.barIndexToX(i);
      const ay = t.pToY(c.price);
      // Box text: body + the pattern's tested record.
      g.font = '600 10px system-ui, sans-serif';
      const grade = c.kind === 'entry' ? entryGrade(entStat('full|all')) : undefined;
      const ps = c.kind !== 'entry' ? patStat(c.kind, c.dir) : undefined;
      const body = wrap(g, c.body, W - 14, c.kind === 'entry' ? 4 : 3);
      const foot = grade
        ? `Tested: ${grade.text}`
        : ps?.rate != null
          ? `Tested: 1 ATR its way first ${Math.round(ps.rate * 100)} % vs ${Math.round((ST.baseline?.rate ?? 0.5) * 100)} % for any bar (${ps.decided})`
          : '';
      const footLines = foot ? wrap(g, foot, W - 14, 2) : [];
      const bh = 22 + body.length * 12 + footLines.length * 11 + 6;
      // Placement: the dragged spot, else the first free spot around the anchor.
      const id = idOf(c);
      const mv = moved.get(id);
      const cands: Array<[number, number]> = mv
        ? [[ax + mv.dx, ay + mv.dy]]
        : [40, 110, 190].flatMap((d): Array<[number, number]> => [
            [ax - W - d, ay - bh - d],
            [ax + d, ay - bh - d],
            [ax - W - d, ay + d],
            [ax + d, ay + d],
            [ax - W - d - 40, ay - bh / 2],
            [ax + d + 40, ay - bh / 2],
          ]);
      // Kept above the preset strip (the bottom STRIP_H px of the price pane).
      const fit = ([x, y]: [number, number]): Box => ({ x: Math.max(4, Math.min(t.plotRight - W - 4, x)), y: Math.max((t.priceTop ?? 0) + 4, Math.min(t.priceBottom - STRIP_H - bh - 4, y)), w: W, h: bh });
      let box: Box | undefined = mv ? fit(cands[0]) : undefined;
      for (const cd of mv ? [] : cands) {
        const b = fit(cd);
        if (!placed.some((q) => overlaps(q, b))) {
          box = b;
          break;
        }
      }
      if (!box) continue;
      placed.push(box);
      // Evidence markers: rings round the bubbles, boxed delta numbers.
      g.strokeStyle = col;
      g.lineWidth = 1.5;
      for (const b of c.evidence.bubbles ?? []) {
        g.beginPath();
        g.arc(t.barIndexToX(b.bar + off), t.pToY(b.vwap), 15, 0, Math.PI * 2);
        g.stroke();
      }
      if (c.kind === 'exhaustion')
        for (const d of c.evidence.deltas ?? []) {
          const b = bs[d.bar + off];
          if (!b) continue;
          g.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
          const txt = fmtK(d.delta);
          const tw = g.measureText(txt).width + 6;
          const x = t.barIndexToX(d.bar + off) - tw / 2;
          const y = c.dir < 0 ? t.pToY(b.high) - 22 : t.pToY(b.low) + 8;
          g.fillStyle = 'rgba(10,10,16,.85)';
          g.fillRect(x, y, tw, 14);
          g.strokeStyle = '#ffa31a';
          g.lineWidth = 1.5;
          g.strokeRect(x + 0.5, y + 0.5, tw - 1, 13);
          g.fillStyle = d.delta >= 0 ? C.up : C.negDelta;
          g.fillText(txt, x + 3, y + 11);
        }
      // Leader line with an arrowhead at the exact bar / price.
      const sx = box.x + W / 2 < ax ? box.x + W : box.x;
      const sy = Math.max(box.y, Math.min(box.y + bh, ay));
      g.strokeStyle = col;
      g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(sx, sy);
      g.lineTo(ax, ay);
      g.stroke();
      const ang = Math.atan2(ay - sy, ax - sx);
      g.fillStyle = col;
      g.beginPath();
      g.moveTo(ax, ay);
      g.lineTo(ax - 9 * Math.cos(ang - 0.4), ay - 9 * Math.sin(ang - 0.4));
      g.lineTo(ax - 9 * Math.cos(ang + 0.4), ay - 9 * Math.sin(ang + 0.4));
      g.closePath();
      g.fill();
      g.fillStyle = 'rgba(10,10,16,.88)';
      g.strokeStyle = col;
      g.lineWidth = 2;
      g.beginPath();
      g.roundRect(box.x, box.y, W, bh, 4);
      g.fill();
      g.stroke();
      g.font = '800 11px system-ui, sans-serif';
      g.fillStyle = col;
      g.fillText(grade?.grade === 'A+' ? `${c.title}  ★ A+` : c.title, box.x + 7, box.y + 15);
      g.font = '600 10px system-ui, sans-serif';
      g.fillStyle = '#eadfce';
      body.forEach((l, k) => g.fillText(l, box.x + 7, box.y + 29 + k * 12));
      g.fillStyle = grade ? (grade.grade === 'unproven' ? '#ff8a6a' : '#8fffa0') : '#a8957d';
      footLines.forEach((l, k) => g.fillText(l, box.x + 7, box.y + 29 + body.length * 12 + k * 11));
      g.fillStyle = '#a8957d';
      g.font = '700 12px system-ui, sans-serif';
      g.fillText('×', box.x + W - 13, box.y + 14);
      boxes.push({ ...box, id, c, ax, ay, close: { x: box.x + W - 18, y: box.y, w: 18, h: 18 } });
      // Entry: entry / stop / target over the 48-bar horizon the record was measured on.
      if (c.entry) {
        const x1 = Math.min(t.plotRight, ax + 48 * (t.barW ?? 9));
        const seg = (p: number, cl: string, label: string) => {
          const y = Math.round(t.pToY(p)) + 0.5;
          g.strokeStyle = cl;
          g.setLineDash([4, 3]);
          g.lineWidth = 1;
          g.beginPath();
          g.moveTo(ax, y);
          g.lineTo(x1, y);
          g.stroke();
          g.setLineDash([]);
          g.fillStyle = cl;
          g.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
          g.fillText(label, ax + 6, y - 3);
        };
        seg(c.entry.stop, '#ff3355', `stop ${fmt(c.entry.stop)}`);
        seg(c.entry.target, '#39ff14', `${c.entry.targetName} ${fmt(c.entry.target)}`);
        seg(c.entry.price, '#eadfce', `${c.dir < 0 ? 'SELL' : 'BUY'} ${fmt(c.entry.price)} · RR ${c.entry.rr.toFixed(2)}`);
      }
    }
  };

  const drawEvidence = (g: CanvasRenderingContext2D, t: ChartTransform, c: CT, box: Box) => {
    const time = hhmm;
    const step = tf();
    const at = (barIdx: number) => time(c.t + (barIdx - c.bar) * step);
    const lines: string[] = [`Bar ${time(c.t)} · confirmed at the close of ${time(c.tAt)}`];
    if (c.level) lines.push(`Level: ${c.level.name} ${fmt(c.level.price)}`);
    for (const b of c.evidence.bubbles ?? []) lines.push(`${b.side === 'buy' ? 'Buy' : 'Sell'} order ${fmtK(b.size)} @ ${fmt(b.vwap)} (${at(b.bar)})`);
    if (c.evidence.deltas) lines.push(`Deltas: ${c.evidence.deltas.map((d) => (d.delta > 0 ? '+' : '') + fmtK(d.delta)).join(', ')}`);
    for (const r of c.evidence.refs ?? []) lines.push(`↳ ${r.title} (${at(r.bar)})`);
    if (c.entry) lines.push(`Risk ${fmt(c.entry.risk)} · reward ${fmt(Math.abs(c.entry.target - c.entry.price))} · exit after 48 bars at the latest`);
    g.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
    const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 14;
    const h = lines.length * 13 + 8;
    const x = Math.max(4, Math.min(t.plotRight - w - 4, box.x));
    const y = box.y + box.h + 4 + h > t.priceBottom ? box.y - h - 4 : box.y + box.h + 4;
    g.fillStyle = 'rgba(21,16,14,.97)';
    g.strokeStyle = '#3a2a20';
    g.lineWidth = 1;
    g.beginPath();
    g.roundRect(x, y, w, h, 4);
    g.fill();
    g.stroke();
    g.fillStyle = '#eadfce';
    lines.forEach((l, k) => g.fillText(l, x + 7, y + 15 + k * 13));
  };

  const prevO = chart.overlay;
  chart.overlay = (g, t) => {
    prevO?.(g, t);
    if (!dead) syncScope();
    if (dead || !S.enabled || t.priceBased || !app.grid) {
      placeStrip();
      return;
    }
    const bs = bars();
    if (!bs.length) return placeStrip();
    sync();
    refreshCallouts();
    if (S.prof !== 'off') drawProfile(g, t);
    if (barViewActive()) {
      if (S.bar === 'OF-VP') drawBarProfiles(g, t, bs);
      else if (S.bar === 'OF-B/A') drawDeep(g, t, bs, [{ ...S.deep.dpB, on: true, type: 'askbid', mode: 'box', width: 1 }]);
      else drawDeep(g, t, bs, [S.deep.dpA, S.deep.dpB]);
    }
    if (S.bubbles) drawBubbles(g, t, bs);
    drawLevels(g, t, bs);
    drawCallouts(g, t, bs);
    hovering = false;
    if (mouse) {
      const m = mouse;
      const hb = hoverBubbles.find((h) => Math.hypot(m.x - h.x, m.y - h.y) <= Math.max(5, h.r));
      const bx = hb ? undefined : boxes.find((b) => m.x >= b.x && m.x <= b.x + b.w && m.y >= b.y && m.y <= b.y + b.h);
      if (hb) drawBubbleTip(g, t, hb);
      else if (bx) drawEvidence(g, t, bx.c, bx);
      hovering = !!(hb || bx);
    }
    placeStrip();
  };

  // Axis pills for the shown profile's POC / VAH / VAL.
  const prevA = chart.axisLayer;
  chart.axisLayer = (g, t, axisX, axisW) => {
    prevA?.(g, t, axisX, axisW);
    if (dead || !S.enabled || t.priceBased || S.prof === 'off' || !profCache?.va) return;
    const va = profCache.va;
    g.font = '600 11px ui-monospace, Menlo, Consolas, monospace';
    g.textBaseline = 'middle';
    for (const [p, col, ink] of [
      [va.vah, C.vaLine, '#03141a'],
      [va.val, C.vaLine, '#03141a'],
      [va.poc, C.poc, '#ffffff'],
    ] as Array<[number, string, string]>) {
      const y = t.pToY(p);
      if (y < (t.priceTop ?? 0) || y > t.priceBottom) continue;
      const label = fmt(p);
      g.fillStyle = col;
      g.beginPath();
      g.roundRect(axisX + 1, y - 8, Math.min(g.measureText(label).width + 10, axisW - 2), 16, 3);
      g.fill();
      g.fillStyle = ink;
      g.fillText(label, axisX + 6, y + 0.5);
    }
    g.textBaseline = 'alphabetic';
  };

  // ── Volume pane (chained: the suite's bars while it is on, else the previous owner's pane) ──
  const prevPane = chart.lowerPane;
  const statsOn = () => S.enabled && !dead && !!app.fp && S.deep.deepStats.on;
  const paneOn = () => S.enabled && (S.volPane || S.deep.deepStats.on) && !dead && !!app.fp;
  const statRows = () => (['volume', 'delta', 'deltaPct'] as const).filter((k) => S.deep.deepStats[k]);
  type PaneArgs = Parameters<NonNullable<ChartView['lowerPane']>['draw']>[1];
  /** Deep Stats: one column per bar, rows V / ΔV / Δ% (orange volume; teal / lavender by the delta's sign). */
  const drawStats = (g: CanvasRenderingContext2D, p: PaneArgs) => {
    const bs = bars();
    const rows = statRows();
    const rh = (p.bottom - p.top) / Math.max(1, rows.length);
    g.fillStyle = '#05060a';
    g.fillRect(0, p.top, p.plotR, p.bottom - p.top);
    g.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let i = p.first; i <= p.last; i++) {
      const b = bs[i];
      if (!b) continue;
      const st = barStats(b);
      const x = p.xLeft(i) + 0.5;
      const w = Math.max(1, p.barW - 1);
      const pos = st.d >= 0;
      g.globalAlpha = b.approx ? 0.45 : 1;
      rows.forEach((k, n) => {
        const y = p.top + n * rh;
        g.fillStyle = k === 'volume' ? STATS_COLORS.volume : k === 'delta' ? (pos ? STATS_COLORS.pos : STATS_COLORS.neg) : pos ? STATS_COLORS.posDark : STATS_COLORS.negDark;
        g.fillRect(x, y + 0.5, w, rh - 1);
        if (p.barW >= 26) {
          g.fillStyle = '#ffffff';
          g.fillText(k === 'volume' ? fmtK(st.v) : k === 'delta' ? fmtK(st.d) : `${Math.round(st.pct)}`, x + w / 2, y + rh / 2);
        }
      });
    }
    g.globalAlpha = 1;
    g.textAlign = 'right';
    g.fillStyle = '#eadfce';
    rows.forEach((k, n) => g.fillText(k === 'volume' ? 'V' : k === 'delta' ? 'ΔV' : 'Δ%', p.plotR - 4, p.top + n * rh + rh / 2));
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
  };
  chart.lowerPane = {
    height: (H) => (paneOn() ? (statsOn() ? Math.max(1, statRows().length) * 17 + 2 : Math.round(Math.min(90, Math.max(50, H * 0.1)))) : (prevPane?.height(H) ?? 0)),
    draw: (g, p) => {
      if (!paneOn()) return prevPane?.draw(g, p);
      if (statsOn()) return drawStats(g, p);
      const bs = bars();
      g.fillStyle = '#05060a';
      g.fillRect(0, p.top, p.plotR, p.bottom - p.top);
      let max = 0;
      for (let i = p.first; i <= p.last; i++) max = Math.max(max, bs[i]?.volume ?? 0);
      if (!(max > 0)) return;
      const H = p.bottom - p.top - 4;
      g.font = '9px ui-monospace, Menlo, Consolas, monospace';
      g.textAlign = 'center';
      for (let i = p.first; i <= p.last; i++) {
        const b = bs[i];
        if (!b) continue;
        const h = (b.volume / max) * H;
        const x = p.xLeft(i) + 1;
        const w = Math.max(1, p.barW - 2);
        g.globalAlpha = b.approx ? 0.45 : 1;
        g.fillStyle = DELTA_COLORS[deltaBucket(b.delta, b.volume)];
        g.fillRect(x, p.bottom - h, w, h);
        if (p.barW >= 26 && h > 14) {
          g.fillStyle = 'rgba(14,10,9,.6)';
          g.fillText(fmtK(b.volume), x + w / 2, p.bottom - h + 10);
        }
      }
      g.globalAlpha = 1;
      g.textAlign = 'left';
      const hb = p.hover !== undefined ? bs[p.hover] : undefined;
      if (hb) {
        g.fillStyle = '#eadfce';
        g.fillText(`Vol ${fmtK(hb.volume)} · Δ ${fmtK(hb.delta)} (${hb.volume ? Math.round((hb.delta / hb.volume) * 100) : 0} %)${hb.approx ? ' · estimated' : ''}`, 6, p.top + 12);
      }
    },
  };

  // ── Mouse: hover tooltips, drag and dismiss callouts ──
  const canvas = () => document.getElementById('chart') as HTMLCanvasElement | null;
  let drag: { id: string; sx: number; sy: number; dx: number; dy: number } | undefined;
  const local = (ev: MouseEvent) => {
    const rc = canvas()!.getBoundingClientRect();
    return { x: ev.clientX - rc.left, y: ev.clientY - rc.top };
  };
  const inBox = (m: { x: number; y: number }, b: Box) => m.x >= b.x && m.x <= b.x + b.w && m.y >= b.y && m.y <= b.y + b.h;
  const onMove = (ev: MouseEvent) => {
    if (!S.enabled || dead) return;
    const m = local(ev);
    if (drag) {
      moved.set(drag.id, { dx: drag.dx + m.x - drag.sx, dy: drag.dy + m.y - drag.sy });
      ev.stopImmediatePropagation();
    }
    mouse = m;
    if (drag || hovering || hoverBubbles.some((h) => Math.hypot(m.x - h.x, m.y - h.y) <= Math.max(5, h.r)) || boxes.some((b) => inBox(m, b))) app.dirty = true;
  };
  const onDown = (ev: MouseEvent) => {
    if (!S.enabled || dead || ev.button !== 0) return;
    const m = local(ev);
    const b = boxes.find((x) => inBox(m, x));
    if (!b) return;
    ev.stopImmediatePropagation();
    ev.preventDefault();
    if (inBox(m, b.close)) {
      dismissed.add(b.id);
      app.dirty = true;
      return;
    }
    drag = { id: b.id, sx: m.x, sy: m.y, dx: b.x - b.ax, dy: b.y - b.ay };
  };
  const onUp = () => {
    drag = undefined;
  };
  const onLeave = () => {
    mouse = undefined;
    if (hovering) app.dirty = true;
  };
  const attach = () => {
    const c = canvas();
    if (!c) return void setTimeout(attach, 500);
    c.addEventListener('mousemove', onMove, true);
    c.addEventListener('mousedown', onDown, true);
    c.addEventListener('mouseleave', onLeave);
    window.addEventListener('mouseup', onUp);
  };
  attach();

  // ── Preset strip under the chart ──
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);
  const strip = document.createElement('div');
  strip.className = 'vps-strip';
  strip.hidden = true;
  const renderStrip = () => {
    const r = (name: string, v: string, on: boolean, title: string) => `<label title="${esc(title)}"><input type="radio" name="vps-${name}" data-${name}="${v}"${on ? ' checked' : ''}>${v === 'DEEP' ? 'Deep ×2' : v}</label>`;
    strip.innerHTML = [
      r('bar', 'OF-VP', S.bar === 'OF-VP', 'Per-bar volume profiles'),
      r('bar', 'OF-B/A', S.bar === 'OF-B/A', 'Bid × ask numbers in boxes'),
      r('bar', 'DEEP', S.bar === 'DEEP', 'Deep ×2: delta profile + bid × ask boxes side by side (TM Best Orderflow layout)'),
      '<span class="sep"></span>',
      r('prof', 'D-VP', S.prof === 'D-VP', 'Today’s volume profile (click again to hide)'),
      r('prof', 'D-DP', S.prof === 'D-DP', 'Today’s delta profile'),
      r('prof', 'D-VL', S.prof === 'D-VL', 'Today’s levels only (POC / VAH / VAL)'),
      r('prof', 'W-VP', S.prof === 'W-VP', 'This week’s volume profile'),
      r('prof', 'W-DP', S.prof === 'W-DP', 'This week’s delta profile'),
      '<span class="sep"></span>',
      `<label title="Net delta per row next to the volume profile"><input type="checkbox" data-chk="deltaProfile"${S.deltaProfile ? ' checked' : ''}>Delta Profile</label>`,
      `<label title="Profile of every loaded bar instead of the session"><input type="checkbox" data-chk="composite"${S.composite ? ' checked' : ''}>Comp. Vol. Profile</label>`,
    ].join('');
  };
  let profBefore: ProfView = S.prof;
  strip.addEventListener('pointerdown', () => {
    profBefore = S.prof;
  });
  strip.addEventListener('click', (ev) => {
    const el = ev.target as HTMLInputElement;
    if (el.tagName !== 'INPUT') return;
    if (el.dataset.bar) S.bar = el.dataset.bar as BarView;
    else if (el.dataset.prof) {
      // Clicking the profile that was already on switches the profile off.
      S.prof = profBefore === el.dataset.prof ? 'off' : (el.dataset.prof as ProfView);
      el.checked = S.prof !== 'off';
    } else if (el.dataset.chk === 'deltaProfile') S.deltaProfile = el.checked;
    else if (el.dataset.chk === 'composite') S.composite = el.checked;
    profCache = undefined;
    save();
    app.dirty = true;
  });
  document.body.append(strip);
  const placeStrip = () => {
    const c = canvas();
    const t = chart.transform;
    if (!c || !t || !S.enabled || dead) {
      strip.hidden = true;
      return;
    }
    const rc = c.getBoundingClientRect();
    strip.hidden = false;
    strip.style.left = `${rc.left + 8}px`;
    strip.style.top = `${rc.top + t.priceBottom - 30}px`;
  };

  // ── Legend + settings ──
  const leg = document.createElement('div');
  leg.className = 'indLegRow vps-leg';
  const pop = document.createElement('div');
  pop.className = 'vps-pop';
  pop.hidden = true;
  const renderLegend = () => {
    const bs = bars();
    let net = '—';
    let vol = 0;
    let del = 0;
    if (bs.length) {
      const k = sessionKey(bs[bs.length - 1].start, 'daily');
      let i = bs.length - 1;
      while (i > 0 && sessionKey(bs[i - 1].start, 'daily') === k) i--;
      for (let j = i; j < bs.length; j++) {
        vol += bs[j].volume;
        del += bs[j].approx ? 0 : bs[j].delta;
      }
      const o = bs[i].open;
      net = o ? `${(((bs[bs.length - 1].close - o) / o) * 100).toFixed(2)}%` : '—';
    }
    const g = entryGrade(entStat('full|all'));
    leg.innerHTML = `<b>TM VP Suite</b><span class="vps-stat" style="color:${net.startsWith('-') ? C.negDelta : C.up}">%V: ${net}</span><span class="vps-stat">ΣV: ${fmtK(vol)}</span><span class="vps-stat" style="color:${del >= 0 ? C.up : C.negDelta}">ΔV: ${fmtK(del)}</span>${
      ticksOnly()
        ? '<span class="vps-stat" style="color:#ffa31a" title="Tick-only feed: no real trade sizes. Use a feed with trades.">ticks only — Big Trades and callouts off</span>'
        : `<span class="vps-stat" title="Entry track record on real trades (⚙ for details)" style="color:${g.grade === 'A+' ? C.up : g.grade === 'B' ? '#ffe600' : '#a8957d'}">Entry: ${g.grade}</span>`
    } <span data-vps="gear" title="Settings and tested record" style="cursor:pointer">⚙</span> <span data-vps="off" title="Remove" style="cursor:pointer;opacity:.7">×</span>`;
  };
  leg.addEventListener('click', (ev) => {
    const k = (ev.target as HTMLElement).dataset.vps;
    if (k === 'off') setEnabled(false);
    if (k === 'gear') {
      if (pop.hidden) openPop();
      else pop.hidden = true;
    }
  });
  const pct = (x: number | null | undefined) => (x == null ? '—' : `${Math.round(x * 100)} %`);
  // Settings dialog: edits go to a draft; Apply shows them, Save also stores them for this symbol and timeframe.
  type Page = 'general' | 'dpA' | 'dpB' | 'bigTrades' | 'deepStats' | 'callouts' | 'tested';
  const PAGES: Array<[Page, string]> = [
    ['general', 'GENERAL'],
    ['dpA', 'DEEP PRINT (2)'],
    ['dpB', 'DEEP PRINT (3)'],
    ['bigTrades', 'BIG TRADES (4)'],
    ['deepStats', 'DEEP STATS (5)'],
    ['callouts', 'CALLOUTS'],
    ['tested', 'TESTED'],
  ];
  let page: Page = 'general';
  let draft: Settings = cleanSettings(S);
  const userTemplates = (): Record<string, DeepConfig> => {
    try {
      const v = JSON.parse(localStorage.getItem(TPL_KEY) ?? '{}') as Record<string, unknown>;
      return Object.fromEntries(Object.entries(v).map(([k, c]) => [k, sanitizeDeep(c)]));
    } catch {
      return {};
    }
  };
  const getPath = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown> | undefined)?.[k], o);
  const setPath = (o: Record<string, unknown>, path: string, v: unknown) => {
    const ks = path.split('.');
    let x = o;
    for (const k of ks.slice(0, -1)) x = x[k] = { ...(x[k] as Record<string, unknown>) };
    x[ks[ks.length - 1]] = v;
  };
  type Fld = { path: string; label: string; kind: 'bool' | 'num' | 'select' | 'color' | 'text'; min?: number; max?: number; step?: number; options?: Array<[string, string]>; hint?: string };
  const field = (f: Fld) => {
    const v = getPath(draft, f.path);
    const attrs = `data-path="${f.path}" data-kind="${f.kind}"${f.hint ? ` title="${esc(f.hint)}"` : ''}`;
    const input =
      f.kind === 'bool'
        ? `<input type="checkbox" ${attrs}${v ? ' checked' : ''}>`
        : f.kind === 'select'
          ? `<select ${attrs}>${(f.options ?? []).map(([k, l]) => `<option value="${k}"${k === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`
          : f.kind === 'color'
            ? `<input type="color" ${attrs} value="${esc(String(v))}">`
            : f.kind === 'text'
              ? `<input type="text" ${attrs} value="${esc(String(v ?? ''))}" placeholder="https://…">`
              : `<input type="number" ${attrs} min="${f.min}" max="${f.max}" step="${f.step ?? 1}" value="${Number(v)}">`;
    return `<label>${esc(f.label)}</label>${input}`;
  };
  const section = (title: string, fields: Fld[], open = true) => `<details${open ? ' open' : ''}><summary>${esc(title)}</summary><div class="g">${fields.map(field).join('')}</div></details>`;
  const schemaPage = (part: keyof DeepConfig) => SCHEMA[part].map((sec, n) => section(sec.title, sec.fields.map((f) => ({ ...f, path: `deep.${part}.${f.key}` }) as Fld), n < 4)).join('');
  const testedPage = () => {
    const g = entryGrade(entStat('full|all'));
    const row = (label: string, s2: PatStat | undefined) => `<tr><td>${label}</td><td>${pct(s2?.rate)}</td><td class="mu">${s2?.decided ?? 0}</td><td class="${(s2?.z ?? 0) >= 2 ? 'ok' : 'mu'}">z ${s2?.z ?? '—'}</td></tr>`;
    const er = (label: string, e: EntStat | undefined) =>
      `<tr><td>${label}</td><td class="${(e?.avgR ?? 0) > 0 ? 'ok' : 'bad'}">${e?.avgR == null ? '—' : `${e.avgR >= 0 ? '+' : ''}${e.avgR.toFixed(2)} R`}</td><td class="mu">${e?.n ?? 0}</td><td class="mu">t ${e?.t ?? '—'}</td></tr>`;
    const vr = (v: VariantRow) =>
      `<tr${v.variant === VAR.chosen ? ' style="background:#14261a"' : ''}><td>${esc(v.variant)}</td><td class="${v.h1.avgR > 0 ? 'ok' : 'bad'}">${v.h1.avgR >= 0 ? '+' : ''}${v.h1.avgR.toFixed(2)} (${v.h1.n})</td><td class="${v.h2.avgR > 0 ? 'ok' : 'bad'}">${v.h2.avgR >= 0 ? '+' : ''}${v.h2.avgR.toFixed(2)} (${v.h2.n})</td><td class="mu">${v.grossR.map((x) => (x >= 0 ? '+' : '') + x.toFixed(2)).join(' / ')}</td></tr>`;
    return `<div class="mu" style="margin:4px 0">${(ST.symbols ?? []).join(', ')} · ${ST.days} days · ${ST.tfMinutes}m bars · orders ≥ ${(Number((ST as unknown as { bubblePct?: number }).bubblePct ?? 0) * 100).toFixed(1)}th pct · Binance taker orders · costs ${(ST.cost * 100).toFixed(2)} % round trip · ${ST.generated}</div>
      <table><tr><td class="mu">Pattern → 1 ATR its way first</td><td class="mu">hit</td><td class="mu">n</td><td></td></tr>
      ${row('Absorption ↓', patStat('absorption', -1))}${row('Absorption ↑', patStat('absorption', 1))}
      ${row('Trapped buyers ↓', patStat('trapped', -1))}${row('Trapped sellers ↑', patStat('trapped', 1))}
      ${row('Exhaustion high ↓', patStat('exhaustion', -1))}${row('Exhaustion low ↑', patStat('exhaustion', 1))}
      ${row('Sellers control ↓', patStat('control', -1))}${row('Buyers control ↑', patStat('control', 1))}
      <tr><td class="mu">Any bar (chance)</td><td class="mu">${pct(ST.baseline?.rate)}</td><td></td><td></td></tr></table>
      <table><tr><td class="mu">Entry (stop / target, 48-bar limit)</td><td class="mu">avg</td><td class="mu">n</td><td></td></tr>
      ${er('Full confluence', entStat('full|all'))}${er('… short', entStat('full|short'))}${er('… long', entStat('full|long'))}${er('Without exhaustion', entStat('noExhaustion|all'))}</table>
      <div style="margin-top:6px" class="${g.grade === 'A+' ? 'ok' : 'mu'}">Entry grade: <b>${g.grade}</b> — ${esc(g.text)}</div>
      <h4 style="margin:10px 0 2px;font-size:12px">Variants (${esc(VAR.note)})</h4>
      <table><tr><td class="mu">bars · orders pct · levels · confluence</td><td class="mu">first ${Math.round(VAR.days / 2)} days</td><td class="mu">holdout</td><td class="mu">before costs</td></tr>${VAR.variants.map(vr).join('')}</table>
      <div class="mu" style="margin-top:6px">The default detection (orders ≥ the 99.9th percentile, full confluence) is the variant chosen on the first half; it works best on 15-minute charts. Re-run: <code>npx vite-node scripts/vpCalloutStudy.ts</code> / <code>scripts/vpCalloutVariants.ts</code>.</div>`;
  };
  const renderPop = () => {
    const names: Array<[CalloutKind, string]> = [
      ['absorption', 'Absorption'],
      ['trapped', 'Trapped buyers / sellers'],
      ['exhaustion', 'Exhaustion'],
      ['control', 'Buyers / sellers take control'],
      ['entry', 'Entry'],
    ];
    const body =
      page === 'general'
        ? section('VIEW', [
            { path: 'bar', label: 'Bar view', kind: 'select', options: [['DEEP', 'Deep ×2 (delta profile + bid × ask boxes)'], ['OF-VP', 'OF-VP (volume profile)'], ['OF-B/A', 'OF-B/A (bid × ask boxes)']] },
            { path: 'prof', label: 'Session profile', kind: 'select', options: [['D-VP', 'D-VP — today'], ['D-DP', 'D-DP — today, delta'], ['D-VL', 'D-VL — levels only'], ['W-VP', 'W-VP — this week'], ['W-DP', 'W-DP — this week, delta'], ['off', 'Off']] },
            { path: 'deltaProfile', label: 'Delta Profile next to it', kind: 'bool' },
            { path: 'composite', label: 'Comp. Vol. Profile (all loaded bars)', kind: 'bool' },
            { path: 'bubbles', label: 'Big Trades bubbles', kind: 'bool' },
            { path: 'volPane', label: 'Volume bars pane', kind: 'bool' },
            { path: 'windowMs', label: 'Order window (ms)', kind: 'num', min: 1, max: 1000, hint: 'same-side prints this close together form one aggressive order' },
          ])
        : page === 'callouts'
          ? section('PATTERNS', [
              { path: 'callouts', label: 'Show callouts', kind: 'bool' },
              { path: 'show.levels', label: 'VAH / VAL / POC labels', kind: 'bool' },
              ...names.flatMap(([k, n]): Fld[] => [
                { path: `show.${k}`, label: n, kind: 'bool' },
                { path: `alertKinds.${k}`, label: `🔔 alert: ${n}`, kind: 'bool' },
              ]),
            ]) +
            section('DETECTION', [
              { path: 'detectPct', label: 'Big order = percentile of orders', kind: 'num', min: 0.5, max: 0.9999, step: 0.0005, hint: 'tested: 0.999 (99.9th)' },
              { path: 'levelTicks', label: 'Level distance (ticks, min)', kind: 'num', min: 0, max: 200 },
              { path: 'confirmBars', label: 'Confirm bars (K)', kind: 'num', min: 1, max: 20 },
              { path: 'followBars', label: 'Follow bars (M)', kind: 'num', min: 1, max: 30 },
              { path: 'deltaFadeBars', label: 'Delta fade bars', kind: 'num', min: 3, max: 6 },
              { path: 'maxCallouts', label: 'Max visible', kind: 'num', min: 1, max: 30 },
              { path: 'fadeBars', label: 'Fade after (bars)', kind: 'num', min: 10, max: 2000 },
            ]) +
            section('ALERTS', [
              { path: 'alertSound', label: 'Sound', kind: 'bool' },
              { path: 'alertDesktop', label: 'Desktop notification', kind: 'bool' },
              { path: 'webhook', label: 'Webhook URL (JSON)', kind: 'text' },
            ])
          : page === 'tested'
            ? testedPage()
            : schemaPage(page);
    const ut = userTemplates();
    const tplNames = [...Object.keys(TEMPLATES), ...Object.keys(ut).filter((k) => !TEMPLATES[k])];
    const tplOpts = tplNames.map((n) => `<option value="${esc(n)}"${n === draft.template ? ' selected' : ''}>${esc(TEMPLATES[n] ? `TM ${n}` : n)}</option>`).join('');
    const sym = app.feed?.symbol ?? '—';
    pop.innerHTML = `<div class="hd"><b>TM VP Suite</b><label style="display:flex;gap:4px;align-items:center"><input type="checkbox" data-path="enabled" data-kind="bool"${draft.enabled ? ' checked' : ''}> On</label><span class="mu">${esc(sym)} · ${tfLabel(app.cfg?.timeframeMs ?? 0)} (settings are kept per symbol and timeframe)</span><span class="sp"></span><span data-vps="close" style="cursor:pointer;color:#a8957d" title="Close">✕</span></div>
      <div class="nav">${PAGES.map(([k, l]) => `<div data-page="${k}" class="${k === page ? 'on' : ''}">${l}</div>`).join('')}</div>
      <div class="bd"><fieldset${draft.protected ? ' disabled' : ''}>${body}</fieldset></div>
      <div class="ft"><span class="mu">Indicator Template</span><select data-vps="tpl"${draft.protected ? ' disabled' : ''}>${tplOpts}</select>
        <input type="text" data-vps="tplname" placeholder="Save as…"${draft.protected ? ' disabled' : ''}><button class="btn" data-vps="tplsave"${draft.protected ? ' disabled' : ''}>＋</button>
        <span class="sp" style="flex:1"></span>
        <label style="display:flex;gap:4px;align-items:center" title="Lock these settings against accidental edits"><input type="checkbox" data-path="protected" data-kind="bool"${draft.protected ? ' checked' : ''}> Protected</label>
        <button class="btn apply" data-vps="apply">Apply</button><button class="btn save" data-vps="save">Save</button></div>`;
  };
  const tfLabel = coreTfLabel;
  const openPop = () => {
    draft = cleanSettings(S);
    renderPop();
    pop.hidden = false;
  };
  const apply = (persist: boolean) => {
    const was = { windowMs: S.windowMs, detectPct: S.detectPct, intensity: S.deep.bigTrades.intensity };
    const next = cleanSettings(draft);
    if (next.enabled !== S.enabled) setEnabled(next.enabled);
    S = next;
    // Order building changes apply from the next print (the orders collected so far used the old rule).
    if (was.windowMs !== S.windowMs || was.detectPct !== S.detectPct || was.intensity !== S.deep.bigTrades.intensity) {
      reset();
      fp = app.fp ? app.tradeFp : undefined;
    }
    calloutsKey = '';
    profCache = undefined;
    if (persist) save();
    renderStrip();
    renderLegend();
    app.dirty = true;
  };
  pop.addEventListener('change', (ev) => {
    const el = ev.target as HTMLInputElement;
    if (el.dataset.vps === 'tpl') {
      const c = TEMPLATES[el.value] ?? userTemplates()[el.value];
      if (c) draft = { ...draft, deep: sanitizeDeep(c), template: el.value };
      renderPop();
      return;
    }
    const path = el.dataset.path;
    if (!path) return;
    const kind = el.dataset.kind;
    const v = kind === 'bool' ? el.checked : kind === 'num' ? Number(el.value) : el.value;
    const d = { ...draft } as unknown as Record<string, unknown>;
    setPath(d, path, v);
    draft = d as unknown as Settings;
    if (path === 'protected') {
      // Protecting / unprotecting takes effect at once (it guards the other edits).
      S = { ...S, protected: !!v };
      save();
    }
    if (path === 'protected' || path.startsWith('deep.')) renderPop();
  });
  pop.addEventListener('click', (ev) => {
    const el = ev.target as HTMLElement;
    const k = el.dataset.vps;
    if (el.dataset.page) {
      page = el.dataset.page as Page;
      renderPop();
    } else if (k === 'close') pop.hidden = true;
    else if (k === 'apply') apply(false);
    else if (k === 'save') apply(true);
    else if (k === 'tplsave') {
      const name = (pop.querySelector<HTMLInputElement>('[data-vps="tplname"]')?.value ?? '').trim().slice(0, 40);
      if (!name || TEMPLATES[name]) return;
      try {
        const ut = userTemplates();
        ut[name] = sanitizeDeep(draft.deep);
        localStorage.setItem(TPL_KEY, JSON.stringify(ut));
      } catch {
        /* storage unavailable */
      }
      draft = { ...draft, template: name };
      renderPop();
    }
  });
  const placeLegend = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (!ml) return;
    if (!S.enabled) {
      leg.remove();
      return;
    }
    if (leg.parentElement !== ml) ml.prepend(leg);
    const hostEl = ml.parentElement;
    if (hostEl && pop.parentElement !== hostEl) hostEl.append(pop);
  };
  const mo = new MutationObserver(placeLegend);
  const watch = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (!ml) return void setTimeout(watch, 500);
    mo.observe(ml, { childList: true });
    placeLegend();
  };
  watch();
  const legTimer = setInterval(() => {
    if (S.enabled && !dead) {
      renderLegend();
      placeLegend();
    }
  }, 1000);

  // ── Ribbon item (Order-flow suite) ──
  const item = document.createElement('div');
  item.className = 'ofsItem';
  item.dataset.ofs = 'vpSuite';
  const tog = document.createElement('button');
  tog.className = 'ofsTog';
  tog.textContent = 'TM VP Suite';
  tog.title = 'TM VP Suite — per-bar volume profiles, big-order bubbles, session profile with POC / VAH / VAL, delta volume bars and automatic pattern callouts';
  const gear = document.createElement('button');
  gear.className = 'ofsGear';
  gear.textContent = '⚙';
  gear.title = 'TM VP Suite settings and tested record';
  item.append(tog, gear);
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    item.classList.toggle('on', on);
    if (!on) pop.hidden = true;
    else {
      sync();
      renderStrip();
    }
    save();
    renderLegend();
    placeLegend();
    placeStrip();
    app.dirty = true;
  };
  tog.addEventListener('click', () => setEnabled(!S.enabled));
  gear.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!S.enabled) setEnabled(true);
    openPop();
  });
  item.classList.toggle('on', S.enabled);
  registerChartLayer('vp-suite', { label: 'TM VP Suite', isOn: () => S.enabled && !dead, off: () => setEnabled(false) });
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const ofsGroup = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup.ofsGroup') ?? []).find((g) => g.querySelector(':scope > .rcap')?.textContent?.trim() === 'Order-flow suite');
  const menu = Array.from(document.querySelectorAll<HTMLElement>('.rdd-menu')).find((m) => m.querySelector(':scope > h5')?.textContent?.trim() === 'Order-flow suite');
  (ofsGroup?.querySelector<HTMLElement>('.ofsGrid') ?? menu?.querySelector<HTMLElement>('.ofsGrid') ?? menu ?? pane)?.append(item);
  renderStrip();
  renderLegend();

  return {
    destroy() {
      dead = true;
      host.onTrade = origTrade;
      clearInterval(legTimer);
      mo.disconnect();
      window.removeEventListener('mouseup', onUp);
      const c = canvas();
      c?.removeEventListener('mousemove', onMove, true);
      c?.removeEventListener('mousedown', onDown, true);
      c?.removeEventListener('mouseleave', onLeave);
      for (const el of [leg, pop, strip, item, style]) el.remove();
      app.dirty = true;
    },
  };
}
