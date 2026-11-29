/**
 * The News tab: an economic-calendar impact desk for the chart's asset (or any asset typed in).
 *  - Ribbon (News): open the dashboard, put the news zones on the chart, minimum impact, refresh.
 *  - Dashboard (full window): a calendar range picker (today, this / last week, 30 days, custom, ◀ ▶), KPI cards, five
 *    clickable charts (reaction timeline, event-type ranking, trap rate, weekday × hour heat map, first move vs what
 *    followed) that filter the "News" table, the table itself (sortable, searchable), a drill-down per release (1m candle
 *    chart around it with every mark, all measures, decay curve, velocity / acceleration, event study, traps and how to
 *    trade them, forecast, same-type history), a Prediction & Statistics section (correlations with p-values, the
 *    single-neuron trap model with its leave-one-out validation) and the methodology.
 *  - Chart indicator: news zones (the release line, the caution window, the label with a countdown or the measured
 *    reaction and trap, the forecast band before it), updated live.
 * Engine: src/analysis/newsImpact.ts. Calendar: this week from ForexFactory's free feed with actual values from
 * Nasdaq (last week → next week, src/analysis/calendar.ts), plus every week stored since and CSV imports. Gamma regime and implied-vol move for BTC / ETH from Deribit (naive GEX convention).
 * Settings: localStorage `trademax.news.v1`; event archive `trademax.news.archive.v1`. Nothing trades.
 *
 * Usage (main.ts): mountNews({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { calendarSourceText, fetchCalendar, type Impact } from '../analysis/calendar';
import { atmIv, mmLevels } from '../analysis/ivWalls';
import {
  assetCurrencies,
  corrP,
  eventStudy,
  forecastFor,
  IMPACT_COLOR,
  isSynthetic,
  kinematics,
  looLogit,
  lowerBound,
  measureReaction,
  parseCalendarCsv,
  pearson,
  predictLogit,
  preSigma,
  spearman,
  surprise,
  toNewsEvent,
  trainLogit,
  trapFeatures,
  typeKey,
  typeStats,
  type EventStudy,
  type Forecast,
  type NBar,
  type NewsEvent,
  type Reaction,
  type TypeStats,
} from '../analysis/newsImpact';
import { fetchOptionChain } from '../analysis/options';
import { fetchSymbols, type SymbolInfo } from '../feeds/symbols';
import { loadRange } from '../report/data';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';

const KEY = 'trademax.news.v1';
const ARCH = 'trademax.news.archive.v1';
const M = 60_000;
const H = 60 * M;
const D = 24 * H;
const RANK: Record<Impact, number> = { Holiday: 0, Low: 1, Medium: 2, High: 3 };
type RangeKind = 'today' | 'week' | 'lastweek' | '30d' | 'custom';
interface Ui {
  on: boolean;
  minImpact: Impact;
  horizon: number;
  preMin: number;
  postMin: number;
  range: { kind: RangeKind; from: number; to: number };
  asset: string;
  /** Display time zone: 'local' (this computer), 'UTC' or an IANA zone. */
  tz: string;
}
// ── Time zones: every time shown, the "today" / "week" ranges and the date pickers follow the chosen zone ──
export const NEWS_TZS: Array<[string, string]> = [
  ['local', 'Local (this computer)'],
  ['UTC', 'UTC'],
  ['America/New_York', 'New York'],
  ['Europe/London', 'London'],
  ['Europe/Berlin', 'Frankfurt'],
  ['Africa/Lagos', 'Lagos'],
  ['Africa/Johannesburg', 'Johannesburg'],
  ['Asia/Dubai', 'Dubai'],
  ['Asia/Kolkata', 'Mumbai'],
  ['Asia/Singapore', 'Singapore'],
  ['Asia/Hong_Kong', 'Hong Kong'],
  ['Asia/Tokyo', 'Tokyo'],
  ['Australia/Sydney', 'Sydney'],
];
let TZ = 'local';
const tzFmts = new Map<string, Intl.DateTimeFormat>();
/** The zone's offset at instant t (wall clock − UTC, ms), daylight saving included. */
export function tzOffset(t: number, tz = TZ): number {
  if (tz === 'UTC') return 0;
  if (tz === 'local') return -new Date(t).getTimezoneOffset() * M;
  let f = tzFmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    tzFmts.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(t).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
}
/** Wall-clock fields of t in the zone (read them with the getUTC… methods). */
const wall = (t: number) => new Date(t + tzOffset(t));
/** The instant whose wall clock in the zone is w (w = the wall time written as if it were UTC). */
const fromWall = (w: number) => {
  const t = w - tzOffset(w);
  return w - tzOffset(t);
};
const tzName = () => {
  const off = tzOffset(Date.now()) / M;
  const o = `UTC${off >= 0 ? '+' : '−'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`;
  return TZ === 'UTC' ? 'UTC' : `${NEWS_TZS.find(([k]) => k === TZ)?.[1].replace(' (this computer)', '') ?? TZ}, ${o}`;
};
/** Monday 00:00 (wall clock, as a UTC-field number) of the week containing t. */
const weekStartWall = (t: number) => {
  const d = wall(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * D;
};
const dayKey = (t: number) => {
  const d = wall(t);
  return `${(d.getUTCDay() + 6) % 7}-${d.getUTCHours()}`;
};
const DEF: Ui = { on: false, minImpact: 'Medium', horizon: 15, preMin: 15, postMin: 30, range: { kind: 'week', from: 0, to: 0 }, asset: '', tz: 'local' };
function loadUi(): Ui {
  try {
    return { ...DEF, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Ui>) };
  } catch {
    return { ...DEF };
  }
}
function loadArchive(): NewsEvent[] {
  try {
    return (JSON.parse(localStorage.getItem(ARCH) ?? '[]') as NewsEvent[]).filter((e) => Number.isFinite(e.ts) && e.title);
  } catch {
    return [];
  }
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fP = (v: number | undefined, ref = 1) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(ref) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const fZ = (v: number | undefined, d = 1) => (v === undefined || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}`);
const pct = (v: number | undefined, d = 0) => (v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)} %`);
const when = (t: number) => {
  const d = wall(t);
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()]} ${d.toISOString().slice(5, 10)} ${d.toISOString().slice(11, 16)}`;
};
const wallDate = (t: number) => wall(t).toISOString().slice(0, 10);
const dur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
};
const CLS_COLOR: Record<Reaction['cls'], string> = { trap: '#ef5350', continuation: '#26a69a', reversal: '#ab47bc', none: '#78909c', pending: '#42a5f5' };
const CLS_NAME: Record<Reaction['cls'], string> = { trap: 'Trap', continuation: 'Continuation', reversal: 'Reversal', none: 'No reaction', pending: 'Pending' };
const trapName = (re: Reaction) => (re.traps[0] ? (re.traps[0].kind === 'spike-reverse' ? (re.traps[0].side === 1 ? 'Bull trap' : 'Bear trap') : re.traps[0].kind === 'fake-break' ? 'Fake breakout' : 'Whipsaw') : '');

interface Row {
  ev: NewsEvent;
  re: Reaction;
  es?: EventStudy;
  kin?: { v0: number; vEnd: number; acc: number; fading: boolean };
  fc?: Forecast;
  pTrapModel?: number;
  /** +1 when the event's currency strengthening lifts the asset, −1 when it lowers it. */
  sign: 1 | -1;
}

export function mountNews(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const U = loadUi();
  TZ = U.tz;
  const saveUi = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(U));
    } catch {
      /* storage unavailable */
    }
  };
  let archive = loadArchive();
  const mergeEvents = (evs: NewsEvent[]) => {
    const m = new Map(archive.map((e) => [e.id, e]));
    for (const e of evs) m.set(e.id, { ...m.get(e.id), ...e, actual: e.actual ?? m.get(e.id)?.actual });
    archive = [...m.values()].sort((a, b) => a.ts - b.ts).slice(-5000);
    try {
      localStorage.setItem(ARCH, JSON.stringify(archive));
    } catch {
      /* storage full */
    }
  };

  // ── Data ──
  let rows: Row[] = [];
  let bars: NBar[] = [];
  let asset = { kind: '', symbol: '' };
  let status = '';
  let busy = false;
  let pending = false;
  let gamma: { spot: number; flip?: number; ceiling?: number; floor?: number; iv?: number; move15?: number } | undefined;
  let model: { n: number; acc: number; base: number; brier: number; brierBase: number } | undefined;
  let corrs: Array<{ name: string; n: number; r: number; rho: number; p: number; note: string }> = [];
  let stats: TypeStats[] = [];
  let cache: { key: string; evs: Array<{ ev: NewsEvent; row?: Row }> } | undefined;
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  const chartSym = () => (document.getElementById('symbol') as HTMLInputElement | null)?.value ?? '';
  // ── Asset picker: every symbol of the active feed (searchable), reloaded when the feed changes ──
  const feedList: { kind: string; syms: SymbolInfo[]; loading: boolean; error?: string } = { kind: '', syms: [], loading: false };
  const feedSet = new Set<string>();
  const dl = document.createElement('datalist');
  dl.id = 'nwAssetList';
  document.body.append(dl);
  const feedName = (k: string) => k.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const loadFeedSymbols = async (): Promise<void> => {
    const k = kindNow();
    if (feedList.loading || (feedList.kind === k && feedList.syms.length)) return;
    feedList.loading = true;
    feedList.kind = k;
    try {
      const l = await fetchSymbols(k);
      if (kindNow() !== k) return;
      feedList.syms = l.symbols;
      feedList.error = l.fallback ? l.error || 'live list unavailable' : undefined;
    } catch (e) {
      feedList.syms = [];
      feedList.error = String((e as Error)?.message || e);
    } finally {
      feedList.loading = false;
    }
    feedSet.clear();
    for (const x of feedList.syms) feedSet.add(x.symbol);
    // Grouped by venue category, in the feed's own activity / volume order.
    const groups = new Map<string, SymbolInfo[]>();
    for (const x of feedList.syms) {
      const g = x.market || '';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(x);
    }
    const opt = (x: SymbolInfo) => {
      const label = [x.name || (x.base && x.quote ? `${x.base}/${x.quote}` : ''), x.market ? x.market.replace(/_/g, ' ') : '', assetCurrencies(x.symbol).map((c) => c.cur).join('·')].filter(Boolean).join(' — ');
      return `<option value="${esc(x.symbol)}" label="${esc(label)}">${esc(label)}</option>`;
    };
    dl.innerHTML = [...groups.values()].flat().map(opt).join('');
    if (!view.hidden) render();
  };
  const rangeNow = (): [number, number] => {
    const now = Date.now();
    const r = U.range;
    if (r.kind === 'today') {
      const d = wall(now);
      const d0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      return [fromWall(d0), fromWall(d0 + D)];
    }
    const ws = weekStartWall(now);
    if (r.kind === 'week') return [fromWall(ws), fromWall(ws + 7 * D)];
    if (r.kind === 'lastweek') return [fromWall(ws - 7 * D), fromWall(ws)];
    if (r.kind === '30d') return [now - 30 * D, now + 7 * D];
    return [r.from, r.to];
  };
  function correlations(rs: Row[]) {
    const done = rs.filter((r) => r.re.status === 'done' && r.re.moves[5] && r.re.moves[60]);
    const out: typeof corrs = [];
    const add = (name: string, xs: number[], ys: number[], note: string) => {
      if (xs.length < 5) return;
      const r = pearson(xs, ys);
      out.push({ name, n: xs.length, r, rho: spearman(xs, ys), p: corrP(r, xs.length), note });
    };
    add('First 5-min move → 60-min move (z)', done.map((r) => r.re.moves[5].z), done.map((r) => r.re.moves[60].z), 'Positive: the first move tends to continue; negative: it tends to reverse (traps).');
    add('Pre-release volatility → |15-min reaction| (z)', done.map((r) => Math.log(r.re.sigma!)), done.map((r) => Math.abs(r.re.moves[15]?.z ?? 0)), 'Does a calm market react more, in its own units?');
    add('Impact rating → |15-min reaction| (z)', done.map((r) => RANK[r.ev.impact]), done.map((r) => Math.abs(r.re.moves[15]?.z ?? 0)), 'Do the calendar’s ratings match what this asset actually does?');
    add('Spike size → trap score', done.map((r) => Math.max(r.re.upZ ?? 0, r.re.dnZ ?? 0)), done.map((r) => r.re.trapScore), 'Do bigger spikes reverse more often?');
    const sur = done.map((r) => ({ s: surprise(r.ev), r })).filter((x) => x.s && x.s.sign !== 0);
    add('Surprise (better / worse than forecast) → 15-min move for the currency', sur.map((x) => x.s!.sign), sur.map((x) => (x.r.re.moves[15]?.z ?? 0) * x.r.sign), 'Cause → effect: needs actual values (Nasdaq calendar or a CSV import).');
    return out;
  }
  const loadGamma = async () => {
    const s = asset.symbol.toUpperCase();
    const ccy = /BTC/.test(s) ? 'BTC' : /ETH/.test(s) ? 'ETH' : '';
    gamma = undefined;
    if (!ccy) return;
    try {
      const ch = await fetchOptionChain(ccy);
      const now = Date.now();
      const mm = mmLevels(ch.options, ch.spot, now);
      const iv = atmIv(ch.options, now)?.iv;
      gamma = { spot: ch.spot, flip: mm.gammaFlip, ceiling: mm.ceiling, floor: mm.floor, iv, move15: iv ? ch.spot * iv * Math.sqrt(15 / (365 * 1440)) : undefined };
      render();
    } catch {
      /* options feed unavailable */
    }
  };

  /** The feed that serves a symbol: Deriv for frx… / synthetics, Bitfinex for t…, OKX for …-SWAP, else the chart's. */
  const kindFor = (sym: string) => (feedSet.has(sym) && feedList.kind === kindNow() ? kindNow() : /^(frx|cry|R_|1HZ|BOOM|CRASH|JD|stpRNG)/i.test(sym) ? 'deriv' : /^t[A-Z0-9]{6,}/.test(sym) ? 'bitfinex' : /-SWAP$|-USDT$/i.test(sym) ? 'okx' : kindNow());
  const refresh = async (force = false): Promise<void> => {
    if (busy) {
      pending = true;
      return;
    }
    busy = true;
    status = 'Loading the calendar…';
    render();
    try {
      try {
        mergeEvents((await fetchCalendar(force)).map((e) => toNewsEvent(e)));
      } catch (e) {
        status = `Calendar: ${String((e as Error)?.message ?? e).slice(0, 90)} — using the stored archive`;
      }
      const sym = (U.asset || chartSym()).trim();
      asset = { kind: kindFor(sym), symbol: sym };
      const curs = assetCurrencies(asset.symbol);
      const [from, to] = rangeNow();
      const now = Date.now();
      if (isSynthetic(asset.symbol) || !curs.length) {
        rows = [];
        stats = [];
        corrs = [];
        model = undefined;
        status = isSynthetic(asset.symbol) ? `${asset.symbol} is a synthetic index (random-generated prices): economic news does not move it. Type a real market in Asset (e.g. frxEURUSD, frxXAUUSD, tBTCUSD).` : `No currency mapping for “${asset.symbol}”. Type a forex pair, metal, index or crypto in Asset.`;
        busy = false;
        render();
        if (pending) {
          pending = false;
          void refresh();
        }
        return;
      }
      const sel = archive.filter((e) => e.ts >= from && e.ts < to && e.impact !== 'Holiday' && curs.some((c) => c.cur === e.currency) && RANK[e.impact] >= RANK[U.minImpact]);
      const past = sel.filter((e) => e.ts <= now);
      bars = [];
      if (past.length) {
        const a = Math.min(...past.map((e) => e.ts)) - 12 * D;
        const b = Math.min(now, Math.max(...past.map((e) => e.ts)) + 2 * H);
        status = `Loading 1-minute ${asset.symbol} candles (${Math.max(1, Math.round((b - a) / D))} days)…`;
        render();
        bars = (await loadRange(asset.kind, asset.symbol, M, a, b, new AbortController().signal)).bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c }));
      }
      if (sel.some((e) => e.ts > now)) {
        // Recent candles for the current volatility (the forecast band).
        const recent = (await loadRange(asset.kind, asset.symbol, M, now - 6 * H, now, new AbortController().signal)).bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c }));
        const seen = new Set(bars.map((b) => b.t));
        bars = [...bars, ...recent.filter((b) => !seen.has(b.t))].sort((x, y) => x.t - y.t);
      }
      const allTimes = archive.filter((e) => curs.some((c) => c.cur === e.currency) && RANK[e.impact] >= 2).map((e) => e.ts);
      const built: Row[] = sel.map((ev) => {
        const re = measureReaction(bars, ev.ts, now);
        const row: Row = { ev, re, sign: curs.find((c) => c.cur === ev.currency)?.sign ?? 1 };
        if (re.status === 'done' || re.status === 'live') {
          row.es = eventStudy(bars, ev.ts, U.horizon, allTimes.filter((t) => t !== ev.ts), 10);
          if (re.sigma) row.kin = kinematics(bars, ev.ts, re.sigma, 15);
        }
        return row;
      });
      const done = built.filter((r) => r.re.status === 'done').map((r) => ({ ev: r.ev, re: r.re }));
      const last = bars[bars.length - 1];
      const sigNow = last ? preSigma(bars, last.t + M) : NaN;
      for (const r of built) if (r.re.status === 'upcoming') r.fc = forecastFor(r.ev, done, sigNow, last?.c ?? NaN);
      model = undefined;
      const train = built.filter((r) => r.re.status === 'done' && r.re.sigma);
      if (train.length >= 30) {
        const X = train.map((r) => trapFeatures(r.ev, r.re));
        const y = train.map((r) => (r.re.traps.length ? 1 : 0));
        if (y.some((v) => v) && y.some((v) => !v)) {
          model = { n: train.length, ...looLogit(X, y) };
          const m = trainLogit(X, y);
          for (const r of built) if (r.re.sigma) r.pTrapModel = predictLogit(m, trapFeatures(r.ev, r.re));
        }
      }
      rows = built;
      stats = typeStats(done).sort((x, y) => y.meanAbsZ15 - x.meanAbsZ15);
      corrs = correlations(built);
      status = `${sel.length} releases · ${bars.length.toLocaleString()} 1-minute candles of ${asset.symbol} (${asset.kind}) · ${curs.map((c) => c.cur).join(' / ')} news · ${archive.length} events stored${calendarSourceText() ? ` · calendar: ${calendarSourceText()}` : ''}`;
      void loadGamma();
    } catch (e) {
      status = `Failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
    }
    busy = false;
    cache = undefined;
    app.dirty = true;
    render();
    if (pending) {
      pending = false;
      void refresh();
    }
  };

  // ── Chart indicator: news zones ──
  const zoneEvents = () => {
    const sym = chartSym();
    const key = `${sym}|${U.minImpact}|${archive.length}|${rows.length}|${asset.symbol}`;
    if (cache?.key === key) return cache.evs;
    const curs = assetCurrencies(sym);
    const byId = new Map(rows.map((r) => [r.ev.id, r]));
    const same = asset.symbol === (U.asset || sym);
    const evs = isSynthetic(sym) ? [] : archive.filter((e) => e.impact !== 'Holiday' && RANK[e.impact] >= RANK[U.minImpact] && curs.some((c) => c.cur === e.currency)).map((ev) => ({ ev, row: same ? byId.get(ev.id) : undefined }));
    cache = { key, evs };
    return evs;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!U.on || tr.priceBased) return;
    const evs = zoneEvents();
    if (!evs.length) return;
    const top = tr.priceTop ?? 0;
    const bot = tr.priceBottom;
    const t0 = tr.xToTs(0);
    const t1 = tr.xToTs(tr.plotRight);
    const now = Date.now();
    const lastC = bars[bars.length - 1]?.c;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, bot - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    let lane = 0;
    for (const { ev, row } of evs) {
      if (ev.ts + U.postMin * M < t0 || ev.ts - U.preMin * M > t1) continue;
      const col = IMPACT_COLOR[ev.impact];
      const xa = tr.tsToX(ev.ts - U.preMin * M);
      const xb = tr.tsToX(ev.ts + U.postMin * M);
      const x = tr.tsToX(ev.ts);
      g.fillStyle = `${col}1f`;
      g.fillRect(xa, top, Math.max(1, xb - xa), bot - top);
      g.strokeStyle = col;
      g.setLineDash([4, 3]);
      g.beginPath();
      g.moveTo(Math.round(x) + 0.5, top);
      g.lineTo(Math.round(x) + 0.5, bot);
      g.stroke();
      g.setLineDash([]);
      const fc = row?.fc;
      if (ev.ts > now && fc && Number.isFinite(fc.band15) && lastC) {
        const yA = tr.pToY(lastC + fc.band15);
        const yB = tr.pToY(lastC - fc.band15);
        const w = Math.max(6, tr.tsToX(ev.ts + 15 * M) - x);
        g.fillStyle = 'rgba(66,165,245,0.12)';
        g.strokeStyle = 'rgba(66,165,245,0.7)';
        g.fillRect(x, Math.min(yA, yB), w, Math.abs(yB - yA));
        g.strokeRect(x, Math.min(yA, yB), w, Math.abs(yB - yA));
      }
      for (const t of row?.re.traps.slice(0, 1) ?? []) {
        const xe = tr.tsToX(t.tExt);
        const ye = tr.pToY(t.pExt);
        const xc = tr.tsToX(t.tConf);
        const yc = tr.pToY(t.pConf);
        g.strokeStyle = '#ef5350';
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(xe - 5, ye - 5);
        g.lineTo(xe + 5, ye + 5);
        g.moveTo(xe + 5, ye - 5);
        g.lineTo(xe - 5, ye + 5);
        g.stroke();
        g.setLineDash([3, 3]);
        g.beginPath();
        g.moveTo(xe, ye);
        g.lineTo(xc, yc);
        g.stroke();
        g.setLineDash([]);
        g.fillStyle = '#ef5350';
        g.beginPath();
        g.arc(xc, yc, 3.5, 0, 2 * Math.PI);
        g.fill();
        g.lineWidth = 1;
      }
      const re = row?.re;
      const label =
        ev.ts > now
          ? `${ev.currency} ${ev.title} · in ${dur(ev.ts - now)}${fc && Number.isFinite(fc.band15) ? ` · expected ±${fP(fc.band15, lastC)} · P(trap) ${pct(fc.pTrap.mean)}` : ''}`
          : re && (re.status === 'done' || re.status === 'live')
            ? `${ev.currency} ${ev.title} · ${U.horizon}m ${fZ(re.moves[U.horizon]?.z)}σ · ${re.traps[0] ? trapName(re).toUpperCase() : CLS_NAME[re.cls]}`
            : `${ev.currency} ${ev.title}`;
      const w = g.measureText(label).width + 10;
      const ly = top + 34 + (lane % 4) * 17;
      lane++;
      g.fillStyle = 'rgba(19,23,34,0.9)';
      g.fillRect(x + 3, ly - 11, w, 15);
      g.fillStyle = col;
      g.fillRect(x + 3, ly - 11, 3, 15);
      g.fillStyle = '#e0e3eb';
      g.textBaseline = 'alphabetic';
      g.fillText(label, x + 9, ly);
    }
    g.restore();
  };

  // ── Dashboard ──
  const view = document.createElement('div');
  view.id = 'nwView';
  view.hidden = true;
  document.body.append(view);
  const place = () => {
    const rb = document.getElementById('ribbon')?.getBoundingClientRect();
    view.style.top = `${Math.max(0, rb ? rb.bottom : 0)}px`;
  };
  addEventListener('resize', () => !view.hidden && place());
  let filter: { type?: string; cls?: Reaction['cls'] | 'upcoming'; cell?: string; cur?: string; q: string } = { q: '' };
  let sort: { key: string; dir: 1 | -1 } = { key: 'time', dir: 1 };
  let drill: string | undefined;
  const zH = (r: Row) => r.re.moves[U.horizon]?.z;
  const filtered = () =>
    rows.filter((r) => {
      if (filter.type && typeKey(r.ev) !== filter.type) return false;
      if (filter.cur && r.ev.currency !== filter.cur) return false;
      if (filter.cls === 'upcoming' && r.re.status !== 'upcoming') return false;
      if (filter.cls && filter.cls !== 'upcoming' && r.re.cls !== filter.cls) return false;
      if (filter.cell && dayKey(r.ev.ts) !== filter.cell) return false;
      if (filter.q && !`${r.ev.currency} ${r.ev.title}`.toLowerCase().includes(filter.q.toLowerCase())) return false;
      return true;
    });
  const sortVal = (r: Row): number | string =>
    sort.key === 'cur' ? r.ev.currency : sort.key === 'impact' ? RANK[r.ev.impact] : sort.key === 'event' ? r.ev.title : sort.key === 'z' ? (zH(r) ?? -999) : sort.key === 'trap' ? r.re.trapScore : sort.key === 'p' ? (r.es?.pValue ?? 2) : sort.key === 'cls' ? r.re.cls : r.ev.ts;

  const svgW = 560;
  const chartTimeline = () => {
    const xs = rows.filter((r) => zH(r) !== undefined);
    if (!xs.length) return '<div class="nw-empty">No measured releases in this range yet.</div>';
    const H_ = 170;
    const max = Math.max(1, ...xs.map((r) => Math.abs(zH(r)!)));
    const bw = Math.max(3, Math.min(22, (svgW - 20) / xs.length - 2));
    const bs = xs
      .map((r, i) => {
        const z = zH(r)! * r.sign;
        const h = (Math.abs(z) / max) * (H_ / 2 - 14);
        return `<rect data-row="${esc(r.ev.id)}" class="nw-click" x="${10 + i * (bw + 2)}" y="${z >= 0 ? H_ / 2 - h : H_ / 2}" width="${bw}" height="${Math.max(1, h)}" fill="${CLS_COLOR[r.re.cls]}" opacity="${r.ev.impact === 'High' ? 1 : 0.6}"><title>${esc(`${when(r.ev.ts)} ${r.ev.currency} ${r.ev.title}\n${U.horizon} min: ${fZ(zH(r))}σ on ${asset.symbol} · ${CLS_NAME[r.re.cls]}`)}</title></rect>`;
      })
      .join('');
    return `<svg viewBox="0 0 ${svgW} ${H_}" class="nw-svg"><line x1="0" x2="${svgW}" y1="${H_ / 2}" y2="${H_ / 2}" stroke="currentColor" stroke-opacity=".3"/>${bs}<text x="4" y="11" class="nw-ax">+ = the currency gained · ${max.toFixed(1)}σ</text></svg>`;
  };
  const rankBars = (st: TypeStats[], val: (s: TypeStats) => number, max: number, color: string, label: (s: TypeStats) => string, ci?: (s: TypeStats) => [number, number]) => {
    if (!st.length) return '<div class="nw-empty">Appears once releases are measured.</div>';
    const H_ = st.length * 22 + 14;
    const W = svgW - 290;
    return `<svg viewBox="0 0 ${svgW} ${H_}" class="nw-svg">${st
      .map((s, i) => {
        const w = (val(s) / max) * W;
        const c = ci?.(s);
        return `<g class="nw-click" data-type="${esc(s.key)}"><title>${esc(s.key)}</title><text x="4" y="${i * 22 + 18}" class="nw-lbl">${esc(s.key.slice(0, 34))}</text><rect x="230" y="${i * 22 + 6}" width="${Math.max(2, w)}" height="14" fill="${filter.type === s.key ? '#ffb74d' : color}"/>${c ? `<line x1="${230 + c[0] * W}" x2="${230 + c[1] * W}" y1="${i * 22 + 13}" y2="${i * 22 + 13}" stroke="#fff" stroke-width="1.5"/>` : ''}<text x="${236 + Math.max(w, c ? c[1] * W : 0)}" y="${i * 22 + 18}" class="nw-ax">${label(s)}</text></g>`;
      })
      .join('')}${ci ? `<text x="230" y="${H_ - 1}" class="nw-ax">white line = 95 % confidence interval</text>` : ''}</svg>`;
  };
  const chartHeat = () => {
    const cells = new Map<string, number[]>();
    for (const r of rows) {
      const z = zH(r);
      if (z === undefined) continue;
      const k = dayKey(r.ev.ts);
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k)!.push(Math.abs(z));
    }
    if (!cells.size) return '<div class="nw-empty">Appears once releases are measured.</div>';
    const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
    const max = Math.max(...[...cells.values()].map(mean), 1);
    const cw = (svgW - 40) / 24;
    let s = '';
    for (let d = 0; d < 5; d++)
      for (let h = 0; h < 24; h++) {
        const v = cells.get(`${d}-${h}`);
        const k = `${d}-${h}`;
        s += `<rect class="${v ? 'nw-click' : ''}" data-cell="${k}" x="${36 + h * cw}" y="${8 + d * 22}" width="${cw - 1}" height="20" fill="${filter.cell === k ? '#ffb74d' : '#ef5350'}" opacity="${v ? 0.15 + (0.85 * mean(v)) / max : 0.04}">${v ? `<title>${['Mon', 'Tue', 'Wed', 'Thu', 'Fri'][d]} ${h}:00 (${tzName()}) · ${v.length} releases · mean |z| ${mean(v).toFixed(1)}</title>` : ''}</rect>`;
      }
    return `<svg viewBox="0 0 ${svgW} 132" class="nw-svg">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].map((x, d) => `<text x="2" y="${22 + d * 22}" class="nw-ax">${x}</text>`).join('')}${s}${[0, 4, 8, 12, 16, 20].map((h) => `<text x="${36 + h * cw}" y="128" class="nw-ax">${h}h</text>`).join('')}</svg>`;
  };
  const chartScatter = () => {
    const pts = rows.filter((r) => r.re.status === 'done' && r.re.moves[5] && r.re.moves[60]);
    if (pts.length < 3) return '<div class="nw-empty">Needs a few measured releases.</div>';
    const xs = pts.map((r) => r.re.moves[5].z);
    const ys = pts.map((r) => r.re.moves[60].z);
    const mx = Math.max(1, ...xs.map(Math.abs));
    const my = Math.max(1, ...ys.map(Math.abs));
    const W = 900;
    const H_ = 220;
    const X = (v: number) => W / 2 + (v / mx) * (W / 2 - 20);
    const Y = (v: number) => H_ / 2 - (v / my) * (H_ / 2 - 14);
    const r = pearson(xs, ys);
    return `<svg viewBox="0 0 ${W} ${H_}" class="nw-svg"><line x1="0" x2="${W}" y1="${H_ / 2}" y2="${H_ / 2}" stroke="currentColor" stroke-opacity=".25"/><line y1="0" y2="${H_}" x1="${W / 2}" x2="${W / 2}" stroke="currentColor" stroke-opacity=".25"/>${pts
      .map((p, i) => `<circle class="nw-click" data-row="${esc(p.ev.id)}" cx="${X(xs[i])}" cy="${Y(ys[i])}" r="${p.ev.impact === 'High' ? 5.5 : 3.5}" fill="${CLS_COLOR[p.re.cls]}"><title>${esc(`${p.ev.currency} ${p.ev.title}: 5 min ${fZ(xs[i])}σ → 60 min ${fZ(ys[i])}σ`)}</title></circle>`)
      .join('')}<text x="4" y="12" class="nw-ax">60-min move (z) ↑ · Pearson r = ${Number.isFinite(r) ? r.toFixed(2) : '—'} (p ${fP(corrP(r, xs.length))}) · top-right / bottom-left = continued · top-left / bottom-right = reversed</text><text x="${W - 120}" y="${H_ - 4}" class="nw-ax">first 5-min move (z) →</text></svg>`;
  };

  const drillHtml = (r: Row) => {
    const re = r.re;
    const ev = r.ev;
    const Z = bars.slice(lowerBound(bars, ev.ts - 60 * M), lowerBound(bars, ev.ts + 120 * M));
    let svg = '<div class="nw-empty">No candles for this release (market closed, or still upcoming).</div>';
    if (Z.length > 5) {
      const W = 900;
      const H_ = 300;
      const lo = Math.min(...Z.map((b) => b.l));
      const hi = Math.max(...Z.map((b) => b.h));
      const X = (t: number) => 10 + ((t - (ev.ts - 60 * M)) / (180 * M)) * (W - 100);
      const Y = (p: number) => 10 + ((hi - p) / Math.max(hi - lo, 1e-12)) * (H_ - 34);
      const bw = Math.max(1.5, (W - 100) / 180 - 1);
      let s = Z.map((b) => {
        const col = b.c >= b.o ? '#26a69a' : '#ef5350';
        const xm = X(b.t) + bw / 2;
        return `<line x1="${xm}" x2="${xm}" y1="${Y(b.h)}" y2="${Y(b.l)}" stroke="${col}"/><rect x="${X(b.t)}" y="${Y(Math.max(b.o, b.c))}" width="${bw}" height="${Math.max(1, Math.abs(Y(b.o) - Y(b.c)))}" fill="${col}"/>`;
      }).join('');
      const xr = X(ev.ts);
      if (re.preHi !== undefined && re.preLo !== undefined && Number.isFinite(re.preHi)) s += `<rect x="${X(ev.ts - 30 * M)}" y="${Y(re.preHi)}" width="${xr - X(ev.ts - 30 * M)}" height="${Math.max(1, Y(re.preLo) - Y(re.preHi))}" fill="#90a4ae" opacity=".18"/><text x="${X(ev.ts - 30 * M) + 2}" y="${Y(re.preHi) - 3}" class="nw-ax">pre-news range</text>`;
      s += `<line x1="${xr}" x2="${xr}" y1="0" y2="${H_ - 22}" stroke="${IMPACT_COLOR[ev.impact]}" stroke-dasharray="4 3"/><text x="${xr + 3}" y="12" class="nw-ax">release</text>`;
      if (re.p0) s += `<line x1="${xr}" x2="${W - 90}" y1="${Y(re.p0)}" y2="${Y(re.p0)}" stroke="#fff" stroke-opacity=".55"/><text x="${W - 88}" y="${Y(re.p0) + 3}" class="nw-ax">P0 ${fP(re.p0, re.p0)}</text>`;
      for (const t of re.traps) s += `<line x1="${X(t.tExt)}" x2="${X(t.tConf)}" y1="${Y(t.pExt)}" y2="${Y(t.pConf)}" stroke="#ef5350" stroke-dasharray="3 3"/><text x="${X(t.tExt) - 5}" y="${Y(t.pExt) + 5}" fill="#ef5350" font-size="14" font-weight="700">✕</text><circle cx="${X(t.tConf) + bw / 2}" cy="${Y(t.pConf)}" r="4" fill="#ef5350"/>`;
      for (const h of [5, 15, 60]) if (re.moves[h]) s += `<line x1="${X(ev.ts + h * M)}" x2="${X(ev.ts + h * M)}" y1="${H_ - 26}" y2="${H_ - 18}" stroke="#ffb74d"/><text x="${X(ev.ts + h * M) - 8}" y="${H_ - 6}" class="nw-ax">+${h}m</text>`;
      svg = `<svg viewBox="0 0 ${W} ${H_}" class="nw-svg nw-big">${s}</svg>`;
    }
    const decay = re.decay
      ? (() => {
          const W = 280;
          const H_ = 90;
          const tau = re.decay!.halfLife / Math.LN2;
          let p = '';
          for (let t = 0; t <= 60; t += 2) p += `${t ? 'L' : 'M'}${10 + (t / 60) * (W - 20)},${H_ - 12 - Math.exp(-t / tau) * (H_ - 26)}`;
          return `<svg viewBox="0 0 ${W} ${H_}" class="nw-svg nw-small"><path d="${p}" fill="none" stroke="#ffb74d" stroke-width="2"/><text x="10" y="11" class="nw-ax">excess volatility decay · half-life ${re.decay.halfLife.toFixed(1)} min · R² ${re.decay.r2.toFixed(2)}</text><text x="${W - 40}" y="${H_ - 2}" class="nw-ax">60 min</text></svg>`;
        })()
      : '<p class="nw-m">No measurable decay (no burst, or still live).</p>';
    const mrow = (h: number) => {
      const m = re.moves[h];
      return `<tr><td>+${h} min</td><td>${m ? fP(m.pts, re.p0) : '—'}</td><td>${m ? `${fZ(m.ret * 100, 3)} %` : '—'}</td><td class="${m ? (m.z * r.sign >= 0 ? 'nw-pos' : 'nw-neg') : ''}">${m ? `${fZ(m.z, 2)}σ` : '—'}</td></tr>`;
    };
    const t0 = re.traps[0];
    const how = t0
      ? t0.kind === 'spike-reverse'
        ? `This release trapped ${t0.side === 1 ? 'buyers' : 'sellers'}. The trap trade: wait for the close back through the release price (the red dot), enter ${t0.side === 1 ? 'short' : 'long'} on it, stop beyond the spike extreme (✕), first target the far side of the pre-news range. Never chase the spike itself.`
        : t0.kind === 'fake-break'
          ? 'A fake breakout: price broke the pre-news range and came back inside. The trade: enter on the close back inside, stop beyond the breakout extreme, target the opposite edge of the range.'
          : 'A two-sided stop run: both sides were stopped out. Stand aside until volatility decays (see the half-life), then trade the range that forms.'
      : re.cls === 'continuation'
        ? 'The first move continued: the trade was to join the first pullback after the 5-minute move, stop beyond the pullback, trailing while the velocity stays on the trade’s side.'
        : re.cls === 'reversal'
          ? 'The first move reversed without a clean trap signal: fading it needed confirmation (a close back through the release price).'
          : re.status === 'upcoming'
            ? 'Upcoming: see the forecast. Plan both scenarios before the release — trap entries come after the first spike, never before it.'
            : 'No significant reaction: the release did not move this asset beyond its normal noise.';
    const hist = archive.filter((e) => typeKey(e) === typeKey(ev) && e.ts < ev.ts).slice(-8).reverse();
    const histRows = hist
      .map((e) => {
        const rr = rows.find((x) => x.ev.id === e.id);
        return `<tr class="nw-click" data-row="${esc(e.id)}"><td>${when(e.ts)}</td><td>${esc(e.actual ?? '—')}</td><td>${esc(e.forecast || '—')}</td><td>${rr ? `${fZ(rr.re.moves[15]?.z)}σ` : 'not in range'}</td><td>${rr ? CLS_NAME[rr.re.cls] : ''}</td></tr>`;
      })
      .join('');
    const fc = r.fc;
    const lastC = bars[bars.length - 1]?.c;
    return `<div class="nw-drill"><div class="nw-dhead"><h3><span class="nw-imp" style="background:${IMPACT_COLOR[ev.impact]}"></span>${esc(ev.currency)} · ${esc(ev.title)}</h3><span class="nw-m">${when(ev.ts)} (${tzName()}) · ${ev.impact} impact · forecast ${esc(ev.forecast || '—')} · previous ${esc(ev.previous || '—')}${ev.actual ? ` · actual ${esc(ev.actual)}` : ''} · on ${esc(asset.symbol)}</span><button data-nw="undrill">✕ Close</button></div>
      ${svg}
      <div class="nw-dgrid">
        <div><h4>Reaction</h4><table class="nw-t"><tr><th>Horizon</th><th>Move</th><th>%</th><th>z (σ√t)</th></tr>${[1, 5, 15, 60].map(mrow).join('')}</table><p class="nw-m">σ (normal 1-min volatility before) = ${re.sigma ? `${(re.sigma * 100).toFixed(4)} %` : '—'} · P0 = ${fP(re.p0, re.p0)} · outcome <b style="color:${CLS_COLOR[re.cls]}">${CLS_NAME[re.cls]}</b></p></div>
        <div><h4>Variance, range & calculus</h4><table class="nw-t"><tr><td>Spike up / down (first 15 min)</td><td>${fZ(re.upZ, 2)}σ / ${fZ(re.dnZ, 2)}σ</td></tr><tr><td>Range after ÷ before (30 min)</td><td>${re.rangeRatio !== undefined ? `${re.rangeRatio.toFixed(2)}×` : '—'}</td></tr><tr><td>Volatility after ÷ before (60 min)</td><td>${re.volRatio !== undefined ? `${re.volRatio.toFixed(2)}×` : '—'}</td></tr><tr><td>Velocity at the release → after 15 min</td><td>${r.kin ? `${fZ(r.kin.v0, 2)} → ${fZ(r.kin.vEnd, 2)} σ/min` : '—'}</td></tr><tr><td>Acceleration</td><td>${r.kin ? `${fZ(r.kin.acc, 3)} σ/min²${r.kin.fading ? ' · momentum FADING' : ''}` : '—'}</td></tr></table>${decay}</div>
        <div><h4>Cause & effect (event study)</h4>${
          r.es
            ? `<table class="nw-t"><tr><td>|${U.horizon}-min move| at the release</td><td>${(r.es.observed * 100).toFixed(3)} %</td></tr><tr><td>Same minute on ${r.es.controls.length} quiet days (median)</td><td>${((r.es.observed - r.es.abnormal) * 100).toFixed(3)} %</td></tr><tr><td>Abnormal move (the release’s effect)</td><td>${(r.es.abnormal * 100).toFixed(3)} % · ${fZ(r.es.effectZ, 1)} sd</td></tr><tr><td>p-value (chance it was normal noise)</td><td class="${r.es.pValue < 0.05 ? 'nw-pos' : ''}">${r.es.pValue.toFixed(3)}${r.es.pValue < 0.05 ? ' · significant' : ' · not significant'}</td></tr><tr><td>Share of the variance from the release</td><td>${pct(r.es.varShare)}</td></tr></table>`
            : '<p class="nw-m">Needs at least 5 earlier quiet days with candles at the same minute.</p>'
        }</div>
        <div><h4>Traps</h4>${re.traps.length ? re.traps.map((t) => `<p><b style="color:#ef5350">${t.kind === 'spike-reverse' ? (t.side === 1 ? 'Bull trap' : 'Bear trap') : t.kind === 'fake-break' ? 'Fake breakout' : 'Two-sided stop run'}</b> · score ${t.score}<br><span class="nw-m">${esc(t.text)}</span></p>`).join('') : '<p class="nw-m">No trap measured.</p>'}<h4>How to trade it</h4><p>${esc(how)}</p></div>
        ${
          fc
            ? `<div><h4>Forecast (${fc.n} measured ${fc.basis === 'type' ? 'releases of this type' : fc.basis === 'impact' ? `${ev.impact}-impact releases` : 'releases'})</h4><table class="nw-t"><tr><td>Expected |15-min move|</td><td>${Number.isFinite(fc.absZ15) ? `${fc.absZ15.toFixed(1)}σ ≈ ±${fP(fc.band15, lastC)}` : '—'}</td></tr><tr><td>P(trap) · 90 % interval</td><td>${pct(fc.pTrap.mean)} (${pct(fc.pTrap.lo)}–${pct(fc.pTrap.hi)})</td></tr><tr><td>P(first move continues)</td><td>${pct(fc.pCont.mean)} (${pct(fc.pCont.lo)}–${pct(fc.pCont.hi)})</td></tr><tr><td>Volatility half-life</td><td>${Number.isFinite(fc.halfLife) ? `${fc.halfLife.toFixed(1)} min` : '—'}</td></tr>${r.pTrapModel !== undefined ? `<tr><td>Neural model P(trap)</td><td>${pct(r.pTrapModel)}</td></tr>` : ''}${gamma ? `<tr><td>Options-implied 15-min move</td><td>±${fP(gamma.move15, gamma.spot)}</td></tr><tr><td>Dealer gamma</td><td>${gamma.flip ? (gamma.spot > gamma.flip ? 'POSITIVE — dampening: smaller, mean-reverting moves, more traps' : 'NEGATIVE — amplifying: bigger, trending moves') : '—'}</td></tr>` : ''}</table></div>`
            : ''
        }
        <div><h4>This event’s history</h4>${histRows ? `<table class="nw-t"><tr><th>Date</th><th>Actual</th><th>Forecast</th><th>15m</th><th>Outcome</th></tr>${histRows}</table>` : '<p class="nw-m">No earlier release stored yet — the history grows every week, or import a CSV.</p>'}</div>
      </div></div>`;
  };

  const render = () => {
    syncRibbon();
    if (view.hidden) return;
    const [from, to] = rangeNow();
    const fr = filtered().sort((a, b) => {
      const x = sortVal(a);
      const y = sortVal(b);
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });
    const done = rows.filter((r) => r.re.status === 'done');
    const trapped = done.filter((r) => r.re.traps.length).length;
    const dird = done.filter((r) => r.re.dir !== 0 && r.re.continued !== undefined);
    const cont = dird.filter((r) => r.re.continued).length;
    const absZ = done.map((r) => Math.abs(zH(r) ?? 0));
    const hl = done.map((r) => r.re.decay?.halfLife).filter((v): v is number => v !== undefined).sort((a, b) => a - b);
    const sig = done.filter((r) => r.es && r.es.pValue < 0.05).length;
    const next = rows.filter((r) => r.ev.ts > Date.now()).sort((a, b) => a.ev.ts - b.ev.ts)[0];
    const kpi = (label: string, value: string, sub: string, act = '', cls = '') => `<div class="nw-k ${act ? 'nw-click' : ''} ${cls}" ${act}><small>${label}</small><b>${value}</b><span>${sub}</span></div>`;
    const curs = assetCurrencies(asset.symbol || U.asset || chartSym());
    const active = filter.type || filter.cls || filter.cell || filter.cur;
    const head = `<div class="nw-head"><h2>📰 News</h2>
      <label title="Pick any symbol of the active feed (type to search by symbol or name), or ⌂ for the chart's symbol">Asset <input data-nw="asset" list="nwAssetList" value="${esc(U.asset || chartSym())}" placeholder="search ${esc(feedName(kindNow()))}…" style="width:150px" autocomplete="off"><button data-nw="assetChart" title="Use the chart's symbol (${esc(chartSym())})">⌂</button><span class="nw-m">${feedList.loading ? 'loading symbols…' : feedList.kind === kindNow() && feedList.syms.length ? `${esc(feedName(feedList.kind))} · ${feedList.syms.length} symbols${feedList.error ? ' (built-in list)' : ''}` : feedList.error ? 'symbol list unavailable — type a symbol' : feedList.kind === kindNow() ? 'this feed has no symbol list — type a symbol' : ''}</span></label>
      <span class="nw-seg">${(['today', 'week', 'lastweek', '30d', 'custom'] as RangeKind[]).map((k) => `<button data-nw="range" data-k="${k}" class="${U.range.kind === k ? 'nw-on' : ''}">${{ today: 'Today', week: 'This week', lastweek: 'Last week', '30d': '30 days', custom: 'Custom' }[k]}</button>`).join('')}</span>
      <button data-nw="prev" title="One week back">◀</button><input type="date" data-nw="from" value="${wallDate(from)}"><span>→</span><input type="date" data-nw="to" value="${wallDate(to - 1)}"><button data-nw="next" title="One week forward">▶</button>
      <label title="Every time on this tab, the Today / week ranges and the dates follow this zone">Time zone <select data-nw="tz">${NEWS_TZS.map(([k, l]) => `<option value="${k}" ${TZ === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label>Impact ≥ <select data-nw="imp">${(['Low', 'Medium', 'High'] as Impact[]).map((i) => `<option ${U.minImpact === i ? 'selected' : ''}>${i}</option>`).join('')}</select></label>
      <label>Horizon <select data-nw="hz">${[1, 5, 15, 60].map((h) => `<option value="${h}" ${U.horizon === h ? 'selected' : ''}>${h} min</option>`).join('')}</select></label>
      <button data-nw="refresh" class="nw-go">${busy ? '… working' : '↻ Refresh'}</button><button data-nw="import" title="Import a calendar CSV (date, time, currency, impact, event, actual, forecast, previous) to backfill history">⇪ Import CSV</button><button data-nw="export" title="Export the table with every measure">⇩ Export CSV</button>
      <label><input type="checkbox" data-nw="on" ${U.on ? 'checked' : ''}> News zones on the chart</label>
      <span style="flex:1"></span><button data-nw="close">✕</button></div>
      <div class="nw-status">${esc(status)}${curs.length ? ` · currency: ${curs.map((c) => `<button class="nw-chip ${filter.cur === c.cur ? 'nw-on' : ''}" data-nw="cur" data-k="${c.cur}">${c.cur}</button>`).join('')}` : ''}${active ? ` · <button class="nw-chip" data-nw="clear">clear filters ✕</button>` : ''}</div>`;
    const kpis = `<div class="nw-kpis">
      ${kpi('Releases', String(rows.length), `${done.length} measured · ${rows.filter((r) => r.re.status === 'upcoming').length} upcoming`, 'data-nw="cls" data-k=""')}
      ${kpi('Next release', next ? `<span data-countdown="${next.ev.ts}">${dur(next.ev.ts - Date.now())}</span>` : '—', next ? `${next.ev.currency} ${esc(next.ev.title)}` : 'none in this range', next ? `data-row="${esc(next.ev.id)}"` : '')}
      ${kpi(`Mean |reaction| ${U.horizon}m`, absZ.length ? `${(absZ.reduce((a, b) => a + b, 0) / absZ.length).toFixed(2)}σ` : '—', 'in normal-move units (σ√t)')}
      ${kpi('Significant (event study)', done.length ? `${sig}/${done.length}` : '—', 'p < 0.05 vs quiet days')}
      ${kpi('Trap rate', done.length ? pct(trapped / done.length) : '—', `${trapped}/${done.length} releases`, 'data-nw="cls" data-k="trap"', 'nw-red')}
      ${kpi('First move continues', dird.length ? pct(cont / dird.length) : '—', `${cont}/${dird.length} directional`, 'data-nw="cls" data-k="continuation"', 'nw-green')}
      ${kpi('Volatility half-life', hl.length ? `${hl[hl.length >> 1].toFixed(1)} min` : '—', 'median decay back to normal')}
      ${gamma ? kpi('Dealer gamma', gamma.flip ? (gamma.spot > gamma.flip ? 'POSITIVE' : 'NEGATIVE') : '—', `flip ${fP(gamma.flip, gamma.spot)} · IV ${pct(gamma.iv, 1)} · 15m ±${fP(gamma.move15, gamma.spot)}`) : ''}
      ${kpi('Upcoming', String(rows.filter((r) => r.re.status === 'upcoming').length), 'with forecasts', 'data-nw="cls" data-k="upcoming"')}</div>`;
    const maxZ = Math.max(1, ...stats.map((s) => s.meanAbsZ15));
    const charts = `<div class="nw-charts">
      <div class="nw-card"><h4>Reaction timeline · ${U.horizon} min (click a bar)</h4>${chartTimeline()}<div class="nw-legend">${(['continuation', 'trap', 'reversal', 'none'] as Reaction['cls'][]).map((c) => `<span class="nw-click" data-nw="cls" data-k="${c}"><i style="background:${CLS_COLOR[c]}"></i>${CLS_NAME[c]}</span>`).join('')}</div></div>
      <div class="nw-card"><h4>Event types ranked by impact on ${esc(asset.symbol || '—')} (mean |z15|, click to filter)</h4>${rankBars(stats.slice(0, 12), (s) => s.meanAbsZ15, maxZ, '#42a5f5', (s) => `${s.meanAbsZ15.toFixed(1)}σ · n ${s.n}`)}</div>
      <div class="nw-card"><h4>Trap rate by event type (click to filter)</h4>${rankBars([...stats].sort((a, b) => b.trapRate - a.trapRate).slice(0, 12), (s) => s.trapRate, 1, '#ef5350', (s) => `${pct(s.trapRate)} (${s.traps}/${s.n})`, (s) => s.trapCI)}</div>
      <div class="nw-card"><h4>When it moves: weekday × hour, ${esc(tzName())} (click a cell)</h4>${chartHeat()}</div>
      <div class="nw-card nw-wide"><h4>First move vs what followed (click a point)</h4>${chartScatter()}</div></div>`;
    const th = (k: string, l: string) => `<th class="nw-click" data-nw="sort" data-k="${k}">${l}${sort.key === k ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}</th>`;
    const table = `<div class="nw-card nw-wide"><h4>News <input data-nw="q" placeholder="search events" value="${esc(filter.q)}" style="width:170px;margin-left:8px"> <span class="nw-m">${fr.length} of ${rows.length} · ${wallDate(from)} → ${wallDate(to - 1)} · times in ${esc(tzName())} · click a row for the drill-down</span></h4>
      <div class="nw-tw"><table class="nw-t nw-main"><tr>${th('time', `Time (${esc(tzName())})`)}${th('cur', 'Cur')}${th('impact', 'Impact')}${th('event', 'Event')}<th>Forecast</th><th>Previous</th><th>Actual</th><th>+1m</th><th>+5m</th><th>+15m</th><th>+60m</th>${th('z', `z ${U.horizon}m`)}<th>Spike ↑/↓ σ</th><th>Range×</th>${th('p', 'p (event study)')}${th('cls', 'Outcome')}${th('trap', 'Trap')}<th>Forecast / model</th></tr>${
        fr.length
          ? fr
              .map((r) => {
                const re = r.re;
                const mv = (h: number) => (re.moves[h] ? `<span class="${re.moves[h].z * r.sign >= 0 ? 'nw-pos' : 'nw-neg'}">${fZ(re.moves[h].z)}σ</span>` : '—');
                const sur = surprise(r.ev);
                return `<tr class="nw-click ${drill === r.ev.id ? 'nw-sel' : ''}" data-row="${esc(r.ev.id)}"><td>${when(r.ev.ts)}</td><td><b>${esc(r.ev.currency)}</b></td><td><span class="nw-imp" style="background:${IMPACT_COLOR[r.ev.impact]}"></span>${r.ev.impact}</td><td>${esc(r.ev.title)}</td><td>${esc(r.ev.forecast || '—')}</td><td>${esc(r.ev.previous || '—')}</td><td class="${sur ? (sur.sign > 0 ? 'nw-pos' : sur.sign < 0 ? 'nw-neg' : '') : ''}">${esc(r.ev.actual ?? '—')}</td><td>${mv(1)}</td><td>${mv(5)}</td><td>${mv(15)}</td><td>${mv(60)}</td><td><b>${fZ(zH(r), 2)}</b></td><td>${re.upZ !== undefined ? `${re.upZ.toFixed(1)} / ${re.dnZ!.toFixed(1)}` : '—'}</td><td>${re.rangeRatio !== undefined ? re.rangeRatio.toFixed(1) : '—'}</td><td class="${r.es && r.es.pValue < 0.05 ? 'nw-pos' : ''}">${r.es ? r.es.pValue.toFixed(2) : '—'}</td><td><span class="nw-tag" style="background:${CLS_COLOR[re.cls]}">${re.status === 'upcoming' ? 'Upcoming' : re.status === 'nodata' ? 'No data' : CLS_NAME[re.cls]}</span></td><td>${re.traps[0] ? `<b style="color:#ef5350">${trapName(re)}</b> ${re.trapScore}` : '—'}</td><td>${r.fc && Number.isFinite(r.fc.absZ15) ? `±${r.fc.absZ15.toFixed(1)}σ · P(trap) ${pct(r.fc.pTrap.mean)}` : ''}${r.pTrapModel !== undefined ? ` · NN ${pct(r.pTrapModel)}` : ''}</td></tr>`;
              })
              .join('')
          : `<tr><td colspan="18" class="nw-m">${busy ? 'Loading…' : rows.length ? 'No release matches the filters.' : 'No releases for this asset in the range. Pick another range, lower the impact filter, or import a CSV for older weeks (the free feed only has the current week).'}</td></tr>`
      }</table></div></div>`;
    const statsHtml = `<div class="nw-charts"><div class="nw-card"><h4>Correlation (Pearson r, Spearman ρ, two-sided p)</h4>${
      corrs.length
        ? `<table class="nw-t"><tr><th>Relationship</th><th>n</th><th>r</th><th>ρ</th><th>p</th></tr>${corrs.map((c) => `<tr><td style="white-space:normal">${esc(c.name)}<br><span class="nw-m">${esc(c.note)}</span></td><td>${c.n}</td><td>${fZ(c.r, 2)}</td><td>${fZ(c.rho, 2)}</td><td class="${c.p < 0.05 ? 'nw-pos' : ''}">${Number.isFinite(c.p) ? c.p.toFixed(3) : '—'}</td></tr>`).join('')}</table><p class="nw-m">Correlation is not causation — the event study in each drill-down is the causal test (the release against the same minute on quiet days).</p>`
        : '<p class="nw-m">Needs at least 5 measured releases.</p>'
    }</div>
      <div class="nw-card"><h4>Neural model (single neuron, logistic) — P(trap)</h4>${
        model
          ? `<table class="nw-t"><tr><td>Trained on</td><td>${model.n} measured releases</td></tr><tr><td>Leave-one-out accuracy</td><td class="${model.acc > model.base ? 'nw-pos' : 'nw-neg'}">${pct(model.acc, 1)} vs ${pct(model.base, 1)} always guessing the majority</td></tr><tr><td>Brier score (lower is better)</td><td class="${model.brier < model.brierBase ? 'nw-pos' : 'nw-neg'}">${model.brier.toFixed(3)} vs ${model.brierBase.toFixed(3)} base rate</td></tr></table><p class="nw-m">${model.acc > model.base && model.brier < model.brierBase ? 'It beats the base rate on releases it did not see — its P(trap) column is informative.' : 'It does NOT beat the base rate out of sample yet — treat its P(trap) as noise until more history is stored.'} Features: impact, pre-release volatility, pre-news range, time of day.</p>`
          : `<p class="nw-m">Trains once 30 measured releases (with traps and non-traps) are in the range — now ${rows.filter((r) => r.re.status === 'done').length}. Widen the range or import history. A deep network would memorise a sample this small, so this is a single neuron validated leave-one-out.</p>`
      }</div>
      <div class="nw-card nw-wide"><h4>Methodology</h4><p class="nw-m">σ = standard deviation of 1-minute log returns from 120 to 5 minutes before the release. Move Δh = ln(close at +h ÷ P0), P0 = the open of the release minute; z = Δh ÷ (σ√h). Spike = the largest excursion in the first 15 minutes in σ√15 units. Bull / bear trap = a spike ≥ 2.5 (σ√15) followed within 60 minutes by a close back through P0 by ≥ 50 % of the spike; fake breakout = a close outside the 30-minute pre-news range that is ≥ 2.5 σ√15 from P0, then back inside on the other side of P0; whipsaw = both spikes ≥ 2.5. At 2.5 a pure random walk triggers a spike only ≈ 1.2 % of the time per side, so traps are real events, not noise. Decay: mean |return| ÷ σ in 5-minute buckets, the excess over the normal √(2/π), fitted to A·e^(−t/τ); half-life = τ·ln 2. Calculus: a least-squares quadratic of the move (in σ) over the first 15 minutes gives the velocity and acceleration. Event study: the same clock minute on up to 10 earlier days without a release of these currencies within 90 minutes; p = (1 + #controls ≥ observed) ÷ (1 + n); variance share = 1 − median control² ÷ observed². Forecasts: the median |z15| of the same event type on this asset × the current σ√15; P(trap) and P(continue) as Beta(1 + k, 1 + n − k) posteriors with 90 % intervals. Gamma (BTC / ETH): Deribit options, dealer gamma flip by the naive convention (positioning assumed, not observed). Times are shown in the zone picked at the top (daylight saving handled by the browser’s time-zone data); every measurement runs on exact UTC timestamps. Calendar: ForexFactory’s free weekly feed + actual values from the Nasdaq calendar + every stored week + CSV imports. Measured, not promised.</p></div></div>`;
    const dr = drill ? rows.find((r) => r.ev.id === drill) : undefined;
    const scroll = view.querySelector('.nw-body')?.scrollTop ?? 0;
    if (feedList.kind !== kindNow() && !feedList.loading) void loadFeedSymbols();
    view.innerHTML = `${head}<div class="nw-body">${kpis}${dr ? drillHtml(dr) : ''}${charts}${table}${statsHtml}</div>`;
    const body = view.querySelector('.nw-body');
    if (body && !dr) body.scrollTop = scroll;
  };

  const onView = (e: Event) => {
    const t = e.target as HTMLElement;
    if (e.type === 'change' || e.type === 'input') {
      const a = t.closest<HTMLElement>('[data-nw]')?.dataset.nw;
      const v = (t as HTMLInputElement).value;
      if (a === 'q') {
        filter.q = v;
        if (e.type === 'change') render();
        return;
      }
      if (e.type === 'input') return;
      if (a === 'asset') {
        U.asset = v.trim();
        saveUi();
        void refresh();
      } else if (a === 'imp') {
        U.minImpact = v as Impact;
        saveUi();
        void refresh();
      } else if (a === 'hz') {
        U.horizon = Number(v);
        saveUi();
        void refresh();
      } else if (a === 'tz') {
        U.tz = v;
        TZ = v;
        saveUi();
        if (U.range.kind === 'today' || U.range.kind === 'week' || U.range.kind === 'lastweek') void refresh();
        else render();
      } else if (a === 'from' || a === 'to') {
        const [f0, t0] = rangeNow();
        const d = Date.parse(`${v}T00:00:00Z`);
        if (!Number.isFinite(d)) return;
        U.range = { kind: 'custom', from: a === 'from' ? fromWall(d) : f0, to: a === 'to' ? fromWall(d + D) : t0 };
        saveUi();
        void refresh();
      } else if (a === 'on') setOn((t as HTMLInputElement).checked);
      return;
    }
    const btn = t.closest<HTMLElement>('[data-nw]');
    const a = btn?.dataset.nw;
    if (a && btn!.tagName !== 'INPUT' && btn!.tagName !== 'SELECT') {
      const k = btn!.dataset.k ?? '';
      if (a === 'close') view.hidden = true;
      else if (a === 'undrill') {
        drill = undefined;
        render();
      } else if (a === 'refresh') void refresh(true);
      else if (a === 'range') {
        const [f0, t0] = rangeNow();
        U.range = { kind: k as RangeKind, from: f0, to: t0 };
        saveUi();
        void refresh();
      } else if (a === 'assetChart') {
        U.asset = '';
        saveUi();
        void refresh();
      } else if (a === 'prev' || a === 'next') {
        const [f0, t0] = rangeNow();
        const step = 7 * D * (a === 'prev' ? -1 : 1);
        U.range = { kind: 'custom', from: f0 + step, to: t0 + step };
        saveUi();
        void refresh();
      } else if (a === 'cls') {
        filter.cls = (filter.cls === k || !k ? undefined : k) as typeof filter.cls;
        render();
      } else if (a === 'cur') {
        filter.cur = filter.cur === k ? undefined : k;
        render();
      } else if (a === 'clear') {
        filter = { q: '' };
        render();
      } else if (a === 'sort') {
        sort = sort.key === k ? { key: k, dir: (-sort.dir) as 1 | -1 } : { key: k, dir: k === 'time' || k === 'cur' || k === 'event' ? 1 : -1 };
        render();
      } else if (a === 'import') {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = '.csv,.txt';
        inp.onchange = async () => {
          const f = inp.files?.[0];
          if (!f) return;
          const evs = parseCalendarCsv(await f.text());
          mergeEvents(evs);
          status = `Imported ${evs.length} events from ${f.name} (${archive.length} stored).`;
          void refresh();
        };
        inp.click();
      } else if (a === 'export') {
        const cols = ['time_utc', 'time_shown', 'currency', 'impact', 'event', 'forecast', 'previous', 'actual', 'z1', 'z5', 'z15', 'z60', 'spike_up_z', 'spike_dn_z', 'range_ratio', 'vol_ratio', 'half_life_min', 'velocity0', 'acceleration', 'event_study_p', 'variance_share', 'outcome', 'trap', 'trap_score'];
        const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
        const lines = rows.map((r) =>
          [new Date(r.ev.ts).toISOString(), q(`${when(r.ev.ts)} ${tzName()}`), r.ev.currency, r.ev.impact, q(r.ev.title), q(r.ev.forecast), q(r.ev.previous), q(r.ev.actual ?? ''), ...[1, 5, 15, 60].map((h) => r.re.moves[h]?.z.toFixed(3) ?? ''), r.re.upZ?.toFixed(3) ?? '', r.re.dnZ?.toFixed(3) ?? '', r.re.rangeRatio?.toFixed(3) ?? '', r.re.volRatio?.toFixed(3) ?? '', r.re.decay?.halfLife.toFixed(2) ?? '', r.kin?.v0.toFixed(3) ?? '', r.kin?.acc.toFixed(4) ?? '', r.es?.pValue.toFixed(4) ?? '', r.es?.varShare.toFixed(3) ?? '', r.re.cls, r.re.traps[0]?.kind ?? '', r.re.trapScore].join(','),
        );
        const blob = new Blob([[cols.join(','), ...lines].join('\n')], { type: 'text/csv' });
        const aEl = document.createElement('a');
        aEl.href = URL.createObjectURL(blob);
        aEl.download = `news-impact-${asset.symbol || 'asset'}.csv`;
        aEl.click();
        setTimeout(() => URL.revokeObjectURL(aEl.href), 2000);
      }
      return;
    }
    const rowEl = t.closest<HTMLElement>('[data-row]');
    if (rowEl) {
      drill = rowEl.dataset.row;
      render();
      view.querySelector('.nw-drill')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const typeEl = t.closest<HTMLElement>('[data-type]');
    if (typeEl) {
      filter.type = filter.type === typeEl.dataset.type ? undefined : typeEl.dataset.type;
      render();
      return;
    }
    const cellEl = t.closest<HTMLElement>('[data-cell]');
    if (cellEl && cellEl.classList.contains('nw-click')) {
      filter.cell = filter.cell === cellEl.dataset.cell ? undefined : cellEl.dataset.cell;
      render();
    }
  };
  view.addEventListener('click', onView);
  view.addEventListener('change', onView);
  view.addEventListener('input', onView);
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !view.hidden && !(e.target as HTMLElement).closest?.('input,select,textarea')) {
      if (drill) {
        drill = undefined;
        render();
      } else view.hidden = true;
    }
  });
  const openView = () => {
    place();
    view.hidden = false;
    render();
    if (!rows.length && !busy) void refresh();
  };
  const setOn = (on: boolean) => {
    U.on = on;
    saveUi();
    app.dirty = true;
    syncRibbon();
    if (on && !rows.length && !busy) void refresh();
  };
  registerChartLayer('news', { label: 'News zones', isOn: () => U.on, off: () => setOn(false) });
  setInterval(() => {
    if (U.on) app.dirty = true;
    const el = view.hidden ? null : view.querySelector<HTMLElement>('[data-countdown]');
    if (el) {
      const t = Number(el.dataset.countdown);
      el.textContent = t > Date.now() ? dur(t - Date.now()) : 'now';
    }
  }, 1000);

  if (!document.getElementById('nw-style')) {
    const st = document.createElement('style');
    st.id = 'nw-style';
    st.textContent = `#nwView{position:fixed;left:0;right:0;bottom:0;z-index:9000;background:var(--bg);color:var(--text);display:flex;flex-direction:column;border-top:1px solid var(--border);font-size:12px}
#nwView[hidden]{display:none}
.nw-head{display:flex;align-items:center;gap:8px;padding:8px 14px;border-bottom:1px solid var(--border);background:var(--panel);flex-wrap:wrap}.nw-head h2{margin:0 6px 0 0;font-size:16px}
.nw-head input,.nw-head select{font-size:12px}.nw-seg{display:inline-flex;border:1px solid var(--border);border-radius:6px;overflow:hidden}.nw-seg button{background:transparent;border:0;color:var(--text);padding:4px 9px;cursor:pointer}
.nw-on{background:var(--accent)!important;color:#1a1205!important;font-weight:700}.nw-go{background:var(--accent);color:#1a1205;border:0;border-radius:4px;padding:4px 10px;font-weight:700;cursor:pointer}
.nw-status{padding:5px 14px;color:var(--muted);font-size:11px;border-bottom:1px solid var(--border)}.nw-chip{background:var(--panel);border:1px solid var(--border);color:var(--text);border-radius:999px;padding:1px 8px;margin:0 2px;cursor:pointer;font-size:11px}
.nw-body{flex:1;overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:12px}
.nw-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}.nw-k{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:9px 12px;display:flex;flex-direction:column;gap:2px;min-width:0}
.nw-k small{color:var(--muted);text-transform:uppercase;letter-spacing:.04em;font-size:10px}.nw-k b{font-size:20px}.nw-k span{color:var(--muted);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nw-red b{color:#ef5350}.nw-green b{color:#26a69a}
.nw-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:12px}.nw-card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:10px 12px;min-width:0}.nw-wide{grid-column:1/-1}
.nw-card h4{margin:0 0 6px;font-size:12px}.nw-svg{width:100%;height:auto;display:block;color:var(--text)}.nw-big{max-height:340px}.nw-small{max-width:320px}
.nw-ax{font-size:9px;fill:var(--muted,#999)}.nw-lbl{font-size:10px;fill:var(--text,#ddd)}.nw-click{cursor:pointer}.nw-click:hover{opacity:.85;filter:brightness(1.25)}
.nw-legend{display:flex;gap:12px;flex-wrap:wrap;margin-top:4px;font-size:11px}.nw-legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:-1px}
.nw-tw{overflow:auto;max-height:520px}.nw-t{border-collapse:collapse;width:100%}.nw-t th{position:sticky;top:0;background:var(--panel);text-align:left;color:var(--muted);font-weight:500;border-bottom:1px solid var(--border);padding:4px 6px;white-space:nowrap}
.nw-t td{border-bottom:1px solid var(--border);padding:4px 6px;font-variant-numeric:tabular-nums;white-space:nowrap}.nw-main td:nth-child(4){white-space:normal;min-width:180px}
.nw-main tr.nw-click:hover td{background:rgba(255,255,255,.04)}.nw-sel td{background:rgba(242,183,5,.12)!important}
.nw-imp{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px}.nw-tag{color:#fff;border-radius:4px;padding:1px 6px;font-size:10px}
.nw-pos{color:#26a69a}.nw-neg{color:#ef5350}.nw-m{color:var(--muted);font-size:11px}.nw-empty{color:var(--muted);padding:20px;text-align:center}
.nw-drill{background:var(--panel);border:1px solid var(--accent);border-radius:10px;padding:10px 12px}.nw-dhead{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.nw-dhead h3{margin:0;font-size:14px}.nw-dhead button{margin-left:auto}
.nw-dgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;margin-top:8px}.nw-dgrid h4{margin:6px 0}.nw-dgrid .nw-t td{white-space:normal}.nw-dgrid>div{min-width:0}
.nw-rib-on{outline:1px solid var(--accent)}`;
    document.head.append(st);
  }

  // ── Ribbon tab ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="news"]');
  function syncRibbon() {
    document.getElementById('nwZonesBtn')?.classList.toggle('nw-rib-on', U.on);
    const s = document.getElementById('nwImp') as HTMLSelectElement | null;
    if (s) s.value = U.minImpact;
  }
  if (pane) {
    pane.innerHTML = `<div class="rgroup"><div class="rrow"><button class="rbig" id="nwDashBtn" title="The news impact desk: releases, measured reactions on the asset, traps, forecasts, statistics"><span>📰</span>Dashboard</button><button class="rbig" id="nwZonesBtn" title="News zones on the main chart: release lines, caution windows, countdowns, measured reactions, traps and forecast bands"><span>🗞</span>On chart</button><button class="rbig" id="nwRefBtn" title="Reload the calendar and re-measure"><span>↻</span>Refresh</button></div><div class="rcap">News</div></div>
      <div class="rgroup"><div class="rcol"><label class="rp-in">Impact ≥ <select id="nwImp">${(['Low', 'Medium', 'High'] as Impact[]).map((i) => `<option ${U.minImpact === i ? 'selected' : ''}>${i}</option>`).join('')}</select></label></div><div class="rcap">Filter</div></div>`;
    pane.querySelector('#nwDashBtn')?.addEventListener('click', openView);
    pane.querySelector('#nwZonesBtn')?.addEventListener('click', () => setOn(!U.on));
    pane.querySelector('#nwRefBtn')?.addEventListener('click', () => void refresh(true));
    pane.querySelector('#nwImp')?.addEventListener('change', (e) => {
      U.minImpact = (e.target as HTMLSelectElement).value as Impact;
      saveUi();
      void refresh();
    });
  }
  syncRibbon();
  if (U.on) setTimeout(() => void refresh(), 3000);
}
