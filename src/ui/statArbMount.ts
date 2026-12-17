/**
 * Stat Arb window: residual-reversion pair trading (`indicators/statArb.ts`) for NQ ~ ES + ZN, Gold ~ DXY,
 * Gold ~ Silver and other pairs. Opened from the Indicators, Option and Coin ribbons (each shows its own pairs).
 *
 * Data: every leg from one source (real candles: the chart's futures feed, Weltrade, Hyperliquid or Binance; never a
 * synthetic series). The pair's history is analysed walk-forward (no look-ahead) and backtested with that source's
 * costs. "Paper" tracks the live signals from the moment it is switched on; nothing is sent to a broker.
 * Settings: `trademax.statArb.v1`.
 */
import type { OrderflowApp } from '../app';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { PriceGrid, type FootprintBar } from '../core/types';
import { futuresRoot } from '../feeds/futuresSpecs';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { autoRowSize, createFeed, normalizeSymbol } from '../feeds/registry';
import { prep } from './optionsCharts';
import { orbit, surfaceChart } from './surface3d';
import {
  SA_DEFAULTS,
  SA_PAIRS,
  alignSeries,
  analyze,
  backtest,
  byHour,
  engleGranger,
  entryAlert,
  halfLife,
  robustness,
  saStats,
  statArbPine,
  swapRoot,
  varianceRatio,
  type SBar,
  type SaPair,
  type SaParams,
  type SaPoint,
  type SaSource,
  type SaStats,
  type SaTrade,
} from '../indicators/statArb';

const KEY = 'trademax.statArb.v1';
type Ctx = 'indicators' | 'option' | 'coin';

// Extra pairs for the Coin and Option tabs (same engine, their own markets).
const COIN_PAIRS: SaPair[] = [
  ['sol-eth-btc', 'SOL ~ ETH + BTC', ['SOL', 'ETH', 'BTC'], 3],
  ['bnb-btc', 'BNB ~ BTC', ['BNB', 'BTC'], 2],
  ['doge-btc', 'DOGE ~ BTC', ['DOGE', 'BTC'], 2],
  ['avax-eth', 'AVAX ~ ETH', ['AVAX', 'ETH'], 2],
  ['ltc-btc', 'LTC ~ BTC', ['LTC', 'BTC'], 2],
  ['link-eth', 'LINK ~ ETH', ['LINK', 'ETH'], 2],
  ['xrp-btc', 'XRP ~ BTC', ['XRP', 'BTC'], 2],
].map(([id, label, names, minLegs]) => ({
  id: id as string,
  label: label as string,
  names: names as string[],
  minLegs: minLegs as number,
  sources: [
    { label: 'Binance USDⓈ-M perps', kind: 'binance', syms: (names as string[]).map((n) => `${n}USDT`), costBps: 5, realDelta: true },
    { label: 'Hyperliquid perps', kind: 'hyperliquid', syms: names as string[], costBps: 4.5 },
  ],
  note: 'Perp pair: both legs short- and long-able. Funding is not in the backtest.',
}));
const pairsFor = (ctx: Ctx): SaPair[] => {
  const by = (ids: string[]) => ids.map((id) => SA_PAIRS.find((p) => p.id === id)).filter((p): p is SaPair => !!p);
  if (ctx === 'coin') return [...by(['eth-btc']), ...COIN_PAIRS];
  // Option underlyings: index, metal and oil pairs (SPX / NDX / DJI options, GLD / SLV, USO), plus crypto (Deribit).
  if (ctx === 'option') return [...by(['es-nq', 'nq-es-zn', 'ym-es', 'gold-silver', 'gold-dxy', 'brent-wti', 'eth-btc'])];
  return [...SA_PAIRS];
};
const CUSTOM_ID = 'custom';

/** TradingView symbols for the Pine export. */
const TV: Record<string, string> = {
  NQ: 'CME_MINI:NQ1!', ES: 'CME_MINI:ES1!', ZN: 'CBOT:ZN1!', XAU: 'OANDA:XAUUSD', XAG: 'OANDA:XAGUSD', DXY: 'TVC:DXY', DJI: 'CBOT_MINI:YM1!',
  SPX: 'CME_MINI:ES1!', BRENT: 'ICEEUR:BRN1!', WTI: 'NYMEX:CL1!', XPT: 'OANDA:XPTUSD', EUR: 'OANDA:EURUSD', GBP: 'OANDA:GBPUSD',
};
const tvOf = (n: string) => TV[n] ?? `BINANCE:${n}USDT.P`;

interface Ui {
  ctx: Ctx;
  pair: string;
  /** -1 = first source that has the data. */
  src: number;
  tf: number;
  bars: number;
  p: SaParams;
  custom: { kind: string; syms: string };
  /** Paper tracking start (ms), 0 = off. */
  paperSince: number;
  /** Draw entries, exits and traps on the main chart. */
  onChart: boolean;
  alerts: boolean;
}
const DEF: Ui = {
  ctx: 'indicators',
  pair: 'nq-es-zn',
  src: -1,
  tf: 300_000,
  bars: 3000,
  p: { ...SA_DEFAULTS, useQ: true, useErr: true, notionalUsd: 100_000, maxLossDay: 0, costBps: 0, slipTicks: 1 },
  custom: { kind: 'binance', syms: 'ETHUSDT, BTCUSDT' },
  paperSince: 0,
  onChart: false,
  alerts: true,
};
function load(): Ui {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Ui>;
    return { ...DEF, ...raw, p: { ...DEF.p, ...(raw.p ?? {}) }, custom: { ...DEF.custom, ...(raw.custom ?? {}) } };
  } catch {
    return { ...DEF, p: { ...DEF.p } };
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const f = (v: number | undefined, d = 2) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const usd = (v: number) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}` : '—');
const pc = (v: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(0)}%` : '—');
const ok = (b: boolean | undefined) => (b === undefined ? '<span class="sa-mut">n/a</span>' : b ? '<span class="sa-up">✓</span>' : '<span class="sa-dn">✗</span>');
const UP = '#26a69a';
const DN = '#ef5350';

interface Loaded {
  key: string;
  pair: SaPair;
  source: SaSource;
  /** Leg names / symbols actually loaded (target first). */
  names: string[];
  syms: string[];
  /** Index of each loaded leg in the source's leg list. */
  legIdx: number[];
  y: SBar[];
  xs: SBar[][];
  sub?: { y: SBar[]; xs: SBar[][] };
  /** Delta came from OHLCV estimates (history backfill), or there is no volume at all. */
  deltaKind: 'exact' | 'estimated' | 'none';
  missing: string[];
  at: number;
}
interface Result {
  pts: SaPoint[];
  trades: SaTrade[];
  st: SaStats;
  rb: ReturnType<typeof robustness>;
  coint: ReturnType<typeof engleGranger>;
  hl: ReturnType<typeof halfLife>;
  vr: ReturnType<typeof varianceRatio>;
  hours: ReturnType<typeof byHour>;
  p: SaParams;
}
interface Variant {
  label: string;
  st: SaStats;
  /** The settings that make this variant (applied by "Apply best settings"). */
  o: Partial<SaParams>;
}
interface Surf {
  pcts: number[];
  holds: number[];
  /** net[iHold][iPct]. */
  net: number[][];
  st: SaStats[][];
}

/**
 * Rotatable 3-D regression cloud: hedge leg 1 (x), hedge leg 2 or time (y), target move (z), the fitted plane
 * z = β·x at the current β, points coloured by the sign of their gap, the current bar in yellow.
 */
function drawCloud3d(cv: HTMLCanvasElement, pts: readonly SaPoint[], names: string[], cam: { yaw: number; pitch: number }, live?: { ry: number; rx: number[]; gap: number }): void {
  const pr = prep(cv);
  if (!pr || pts.length < 3) return;
  const { ctx: g, w, h } = pr;
  const last = pts[pts.length - 1];
  const two = last.rx.length > 1;
  const n = pts.length;
  const ax = Math.max(...pts.map((q) => Math.abs(q.rx[0]))) || 1;
  const ay = two ? Math.max(...pts.map((q) => Math.abs(q.rx[1]))) || 1 : 1;
  const az = Math.max(...pts.map((q) => Math.abs(q.ry))) || 1;
  const P = (x: number, y: number, z: number) => {
    const X = x * Math.cos(cam.yaw) - y * Math.sin(cam.yaw);
    const D = x * Math.sin(cam.yaw) + y * Math.cos(cam.yaw);
    const sc = Math.min(w, h) * 0.34;
    return { x: w / 2 + X * sc, y: h / 2 + 8 - (z * Math.cos(cam.pitch) - D * Math.sin(cam.pitch)) * sc, d: D * Math.cos(cam.pitch) + z * Math.sin(cam.pitch) };
  };
  const nx = (q: SaPoint, i: number) => [q.rx[0] / ax, two ? q.rx[1] / ay : (2 * i) / (n - 1) - 1, q.ry / az] as const;
  // Box and axes.
  g.strokeStyle = 'rgba(138,147,166,.35)';
  g.lineWidth = 1;
  const edge = (a: [number, number, number], b: [number, number, number]) => {
    const p = P(...a);
    const q = P(...b);
    g.beginPath();
    g.moveTo(p.x, p.y);
    g.lineTo(q.x, q.y);
    g.stroke();
  };
  for (const zz of [-1, 1]) {
    edge([-1, -1, zz], [1, -1, zz]);
    edge([1, -1, zz], [1, 1, zz]);
    edge([1, 1, zz], [-1, 1, zz]);
    edge([-1, 1, zz], [-1, -1, zz]);
  }
  for (const [xx, yy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) edge([xx, yy, -1], [xx, yy, 1]);
  // Fitted plane at the current β (flat along the time axis for one hedge leg).
  const b1 = last.beta[0] * (ax / az);
  const b2 = two ? last.beta[1] * (ay / az) : 0;
  g.strokeStyle = 'rgba(100,149,237,.55)';
  for (let k = -1; k <= 1.0001; k += 0.25) {
    const zf = (x: number, y: number) => Math.max(-1, Math.min(1, b1 * x + b2 * y));
    const a1 = P(k, -1, zf(k, -1));
    const a2 = P(k, 1, zf(k, 1));
    g.beginPath();
    g.moveTo(a1.x, a1.y);
    g.lineTo(a2.x, a2.y);
    g.stroke();
    const c1 = P(-1, k, zf(-1, k));
    const c2 = P(1, k, zf(1, k));
    g.beginPath();
    g.moveTo(c1.x, c1.y);
    g.lineTo(c2.x, c2.y);
    g.stroke();
  }
  // Points, back to front.
  const ps = pts.map((q, i) => ({ q, p: P(...nx(q, i)) })).sort((a, b) => a.p.d - b.p.d);
  for (const { q, p } of ps) {
    g.fillStyle = q.gap < 0 ? 'rgba(38,166,154,.6)' : 'rgba(239,83,80,.6)';
    g.fillRect(p.x - 1.5, p.y - 1.5, 3, 3);
    if (q.signal) {
      g.strokeStyle = q.signal > 0 ? UP : DN;
      g.strokeRect(p.x - 3, p.y - 3, 6, 6);
    }
  }
  if (live) {
    const lp = P(Math.max(-1.2, Math.min(1.2, live.rx[0] / ax)), two ? Math.max(-1.2, Math.min(1.2, (live.rx[1] ?? 0) / ay)) : 1, Math.max(-1.2, Math.min(1.2, live.ry / az)));
    g.strokeStyle = live.gap < 0 ? UP : DN;
    g.lineWidth = 2;
    g.beginPath();
    g.arc(lp.x, lp.y, 7, 0, 7);
    g.stroke();
    g.lineWidth = 1;
    g.fillStyle = '#e0e3eb';
    g.fillText(`live ${live.gap.toFixed(2)} bp`, lp.x + 9, lp.y + 3);
  }
  const cp = P(...nx(last, n - 1));
  g.fillStyle = '#f5c542';
  g.beginPath();
  g.arc(cp.x, cp.y, 4.5, 0, 7);
  g.fill();
  g.fillStyle = '#8a93a6';
  g.font = '10px sans-serif';
  const lab = (t: string, at: [number, number, number]) => {
    const p = P(...at);
    g.fillText(t, p.x + 3, p.y);
  };
  lab(`${names[1]} bp`, [1.1, -1, -1]);
  lab(two ? `${names[2]} bp` : 'time →', [-1, 1.1, -1]);
  lab(`${names[0]} bp`, [-1, -1, 1.1]);
  g.fillText(`3-D regression cloud · ${n} bars · plane = fair value at β ${last.beta.map((b) => b.toFixed(3)).join(' / ')} · drag to rotate`, 6, 12);
}

export function mountStatArb(ctx: { app: OrderflowApp; chart?: ChartView }): void {
  const { app, chart } = ctx;
  const S = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const bodies = new Set<HTMLElement>();
  let data: Loaded | undefined;
  let res: Result | undefined;
  let variants: Variant[] | undefined;
  let surf: Surf | undefined;
  const cam3 = { yaw: 0.75, pitch: 0.45 };
  /** The forming bar, polled every 10 s (moves vs the last closed close, priced with the last β). */
  let live: { t: number; ry: number; rx: number[]; fair: number; gap: number; at: number } | undefined;
  let livePolling = false;
  const redraw3d: Array<() => void> = [];
  const camS = { yaw: -0.65, pitch: 0.55 };
  let busy = '';
  let error = '';
  let ac: AbortController | undefined;
  let lastAlerted = 0;

  const pairList = () => pairsFor(S.ctx);
  const customPair = (): SaPair => {
    const syms = S.custom.syms
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 3);
    return { id: CUSTOM_ID, label: 'Custom', names: syms.map((x) => x.replace(/USDT$|_r$|^xyz:/i, '').toUpperCase()), minLegs: 2, sources: [{ label: `Custom (${S.custom.kind})`, kind: S.custom.kind, syms, costBps: 5 }], note: 'Any 2–3 symbols of one feed: target first.' };
  };
  const curPair = (): SaPair => (S.pair === CUSTOM_ID ? customPair() : (pairList().find((x) => x.id === S.pair) ?? pairList()[0]));

  // ── data ──
  const toS = (b: FootprintBar): SBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, delta: b.delta });
  const fetchSym = async (kind: string, sym: string, tf: number, count: number, signal: AbortSignal): Promise<{ bars: SBar[]; approx: boolean; vol: boolean }> => {
    const feed = createFeed(kind, sym);
    if (!feed || !hasHistory(feed)) return { bars: [], approx: false, vol: false };
    const grid = new PriceGrid(autoRowSize(kind, normalizeSymbol(kind, sym)));
    const h = await fetchHistoryBars(feed, tf, grid, count, signal, 20_000).catch(() => [] as FootprintBar[]);
    return { bars: h.map(toS), approx: h.some((b) => b.approx), vol: h.some((b) => b.volume > 0) };
  };
  const chartRoot = () => futuresRoot(app.feed?.symbol ?? '');
  const symsOf = (s: SaSource): string[] | undefined => {
    if (s.kind !== 'chart') return s.syms;
    const root = chartRoot();
    const cs = app.feed?.symbol ?? '';
    return root ? s.syms.map((r) => swapRoot(cs, root, r)) : undefined;
  };
  const kindOf = (s: SaSource) => (s.kind === 'chart' ? (app.feed?.feedKind ?? '') : s.kind);

  const reload = () => {
    ac?.abort();
    const a = new AbortController();
    ac = a;
    const pair = curPair();
    const order = S.src >= 0 && pair.sources[S.src] ? [pair.sources[S.src]] : pair.sources;
    const need = S.p.N + 60;
    busy = 'Loading…';
    error = '';
    render();
    void (async () => {
      const tried: string[] = [];
      try {
        for (const src of order) {
          const syms = symsOf(src);
          const kind = kindOf(src);
          if (!syms || !kind) {
            tried.push(`${src.label}: the chart is not on a futures feed`);
            continue;
          }
          busy = `Loading ${src.label}…`;
          render();
          const legs: Array<{ bars: SBar[]; approx: boolean; vol: boolean } | undefined> = [];
          for (const s of syms) {
            if (a.signal.aborted) return;
            const r = await fetchSym(kind, s, S.tf, S.bars, a.signal);
            legs.push(r.bars.length >= need ? r : undefined);
          }
          if (!legs[0] || !legs[1]) {
            tried.push(`${src.label}: ${syms.filter((_, i) => !legs[i]).join(', ')} not enough history`);
            continue;
          }
          const keep = legs.map((l, i) => (l ? i : -1)).filter((i) => i >= 0);
          if (keep.length < Math.min(pair.minLegs, syms.length) && keep.length < 2) continue;
          // Closed bars only: the venue's newest candle is usually still forming (it is shown live instead).
          const now = Date.now();
          const aligned = alignSeries(keep.map((i) => legs[i]!.bars.filter((b) => b.t + S.tf <= now)));
          if (aligned[0].length < need) {
            tried.push(`${src.label}: only ${aligned[0].length} shared bars`);
            continue;
          }
          const names = keep.map((i) => pair.names[i] ?? syms[i]);
          const missing = syms.map((s, i) => (legs[i] ? '' : (pair.names[i] ?? s))).filter(Boolean);
          // 1-minute sub-bars for the lead-lag path (recent part of the history).
          let sub: Loaded['sub'];
          if (S.tf > 60_000) {
            busy = 'Loading 1-minute bars for the lead-lag path…';
            render();
            const n = Math.min(5000, Math.ceil((S.bars * S.tf) / 60_000));
            const subs: SBar[][] = [];
            for (const i of keep) {
              if (a.signal.aborted) return;
              subs.push((await fetchSym(kind, syms[i], 60_000, n, a.signal)).bars);
            }
            if (subs.every((x) => x.length > 30)) {
              const al = alignSeries(subs);
              sub = { y: al[0], xs: al.slice(1) };
            }
          }
          const l0 = legs[keep[0]]!;
          const l1 = legs[keep[1]]!;
          data = {
            key: `${pair.id}|${src.label}|${S.tf}`,
            pair,
            source: src,
            names,
            syms: keep.map((i) => syms[i]),
            legIdx: keep,
            y: aligned[0],
            xs: aligned.slice(1),
            sub,
            deltaKind: !l0.vol || !l1.vol ? 'none' : src.realDelta || kind === 'binance' || !(l0.approx || l1.approx) ? 'exact' : 'estimated',
            missing,
            at: Date.now(),
          };
          busy = '';
          compute();
          return;
        }
        data = undefined;
        res = undefined;
        error = `No source had the data. ${tried.join(' · ')}`;
      } catch (e) {
        if (!a.signal.aborted) error = e instanceof Error ? e.message : String(e);
      } finally {
        if (!a.signal.aborted) {
          busy = '';
          render();
        }
      }
    })();
  };

  /** Params with the source's costs and contract specs. */
  const effParams = (d: Loaded): SaParams => {
    const p: SaParams = { ...S.p };
    const fut = d.source.fut;
    if (fut) {
      const idx = d.legIdx;
      p.multY = fut.mult[idx[0]];
      p.tickY = fut.tick[idx[0]];
      p.multXs = idx.slice(1).map((i) => fut.mult[i]);
      p.tickXs = idx.slice(1).map((i) => fut.tick[i]);
      p.multX = p.multXs[0];
      p.tickX = p.tickXs[0];
      p.commission = fut.commission;
      p.slipTicks = S.p.slipTicks;
      p.roundHedge = true;
      p.notionalUsd = 0;
    } else {
      p.multY = 1;
      p.multX = 1;
      p.multXs = undefined;
      p.tickXs = undefined;
      p.commission = 0;
      // 0 = this source's own cost.
      p.costBps = S.p.costBps > 0 ? S.p.costBps : (d.source.costBps ?? 5);
      p.roundHedge = false;
      p.notionalUsd = S.p.notionalUsd > 0 ? S.p.notionalUsd : 100_000;
    }
    // The depth idea needs real trade delta: delta estimated from OHLCV candles is not evidence of book pressure.
    if (d.deltaKind !== 'exact') {
      p.useQ = false;
      p.useErr = false;
    }
    return p;
  };

  const run = (d: Loaded, p: SaParams) => {
    const pts = analyze(d.y, d.xs, p, d.sub);
    return { pts, trades: backtest(d.y, d.xs, pts, p) };
  };

  const compute = () => {
    if (!data) return;
    const d = data;
    const p = effParams(d);
    const { pts, trades } = run(d, p);
    const n = Math.min(d.y.length, 3000);
    const ly = d.y.slice(-n).map((b) => Math.log(b.c));
    const lx = d.xs.map((s) => s.slice(-n).map((b) => Math.log(b.c)));
    let cum = 0;
    const cumGap = pts.map((q) => (cum += q.gap));
    variants = undefined;
    surf = undefined;
    res = {
      pts,
      trades,
      st: saStats(trades),
      rb: robustness(trades, 12),
      coint: engleGranger(ly, lx),
      hl: halfLife(cumGap.slice(-1500)),
      vr: varianceRatio(
        pts.slice(-3000).map((q) => q.gap),
        4,
      ),
      hours: byHour(trades),
      p,
    };
    alertNew(d, res);
    app.dirty = true;
    render();
    // Comparisons the spec asks for (threshold, each filter on / off, β model), off the main tick.
    setTimeout(() => {
      if (data !== d) return;
      const base = p;
      const vs: Array<[string, Partial<SaParams>]> = [
        ['As set', {}],
        ['P80', { pct: 0.8 }],
        ['P90', { pct: 0.9 }],
        ['P95', { pct: 0.95 }],
        ['No Q filter', { useQ: false }],
        ['No error check', { useErr: false }],
        ['Size only (no Q, no error)', { useQ: false, useErr: false, useLead: false }],
        ['+ lead-lag filter', { useLead: true }],
        [base.betaModel === 'kalman' ? 'Rolling OLS β' : 'Kalman β', { betaModel: base.betaModel === 'kalman' ? 'ols' : 'kalman' }],
        ['Exit when 80 % closed (max 6)', { exit: 'closed', closeShare: 0.8, maxHold: 6 }],
        ['Regime: R² ≥ 0.3, no news bars', { minR2: 0.3, newsMult: 3 }],
        ['Enter at signal close', { entry: 'close' }],
      ];
      variants = vs.map(([label, o]) => ({ label, o, st: saStats(run(d, { ...base, ...o }).trades) }));
      // Net P&L surface: threshold percentile × hold bars (one analysis per threshold, one backtest per hold).
      const pcts = [0.8, 0.85, 0.9, 0.95, 0.975];
      const holds = [1, 2, 3, 4, 6];
      const net = holds.map(() => new Array<number>(pcts.length).fill(0));
      const sts: SaStats[][] = holds.map(() => []);
      pcts.forEach((pct, ix) => {
        const q = { ...base, pct, exit: 'time' as const };
        const pts = analyze(d.y, d.xs, q, d.sub);
        holds.forEach((hb, iy) => {
          const st = saStats(backtest(d.y, d.xs, pts, { ...q, holdBars: hb }));
          sts[iy][ix] = st;
          net[iy][ix] = st.net;
        });
      });
      surf = { pcts, holds, net, st: sts };
      render();
    }, 30);
  };

  const alertNew = (d: Loaded, r: Result) => {
    const last = r.pts[r.pts.length - 1];
    if (!last?.signal || !S.alerts || last.t <= lastAlerted || Date.now() - last.t > 3 * S.tf) return;
    lastAlerted = last.t;
    const o = orders(d, r, last);
    app.pushEvent({ ts: Date.now(), level: 'signal', text: `Stat Arb · ${d.names[0]} ~ ${d.names.slice(1).join(' + ')} · ${o.text} · gap ${f(last.gap)} bp ≥ P${(r.p.pct * 100).toFixed(0)} ${f(last.thr)}` });
  };

  /** Suggested orders for a signal (the next bar's entry, the hedge from the signal bar's β). */
  const orders = (d: Loaded, r: Result, s: SaPoint) => {
    const p = r.p;
    const pY = d.y[s.i].c;
    const pX = d.xs[0][s.i].c;
    const base = p.notionalUsd > 0 ? p.notionalUsd / (pY * p.multY) : p.yQty;
    const hedge = (s.beta[0] * pY * p.multY) / (pX * (p.multXs?.[0] ?? p.multX));
    const qx = p.roundHedge ? Math.round(hedge * base) : hedge * base;
    const dir = s.gap < 0 ? 1 : -1;
    const qy = dir * base;
    const unit = (q: number) => (p.roundHedge ? Math.abs(q).toFixed(0) : Math.abs(q) < 10 ? Math.abs(q).toFixed(3) : Math.abs(q).toFixed(1));
    const xSide = -dir * Math.sign(qx);
    const text = `${dir > 0 ? 'BUY' : 'SELL'} ${unit(qy)} ${d.names[0]} / ${xSide > 0 ? 'BUY' : 'SELL'} ${unit(qx)} ${d.names[1]}`;
    return { text, hedge, qy, qx: -dir * qx };
  };

  // ── rendering ──
  const kpi = (label: string, value: string, cls = '') => `<div class="sa-k"><div class="sa-kl">${label}</div><div class="sa-kv ${cls}">${value}</div></div>`;
  const stRow = (label: string, s: SaStats) =>
    `<tr><td>${esc(label)}</td><td>${s.n}</td><td>${pc(s.win)}</td><td class="${s.avg >= 0 ? 'sa-up' : 'sa-dn'}">${usd(s.avg)}</td><td>${usd(s.gross)}</td><td>${usd(s.costs)}</td><td class="${s.net >= 0 ? 'sa-up' : 'sa-dn'}">${usd(s.net)}</td><td>${f(s.sharpe)}</td><td>${usd(s.maxDD)}</td><td>${pc(s.closedHalf)}</td></tr>`;
  const ST_HEAD = '<tr><th></th><th>Trades</th><th>Win</th><th>Avg</th><th>Gross</th><th>Costs</th><th>Net</th><th>Sharpe</th><th>Max DD</th><th>Closed ≥50%</th></tr>';

  const html = (): string => {
    const pair = curPair();
    const list = pairList();
    const p = S.p;
    const sel = (name: string, cur: string | number, opts: Array<[string | number, string]>) => `<select data-k="${name}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === String(cur) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const num = (name: string, v: number, step = 'any', w = 64) => `<input type="number" data-k="${name}" value="${v}" step="${step}" style="width:${w}px">`;
    const chk = (name: string, v: boolean, label: string, title = '') => `<label title="${esc(title)}"><input type="checkbox" data-k="${name}"${v ? ' checked' : ''}> ${label}</label>`;
    let h = `<div class="sa-win">`;
    h += `<div class="sa-row">${sel('pair', S.pair, [...list.map((x) => [x.id, x.label] as [string, string]), [CUSTOM_ID, 'Custom pair…']])}
      ${sel('src', S.src, [[-1, 'Source: auto'], ...pair.sources.map((s, i) => [i, s.label] as [number, string])])}
      ${sel('tf', S.tf, [[60_000, '1m'], [300_000, '5m'], [900_000, '15m'], [3_600_000, '1h']])}
      ${sel('bars', S.bars, [[1500, '1,500 bars'], [3000, '3,000 bars'], [5000, '5,000 bars']])}
      <button data-act="reload">↻ Load</button></div>`;
    if (S.pair === CUSTOM_ID) h += `<div class="sa-row">Feed <input type="text" data-k="ckind" value="${esc(S.custom.kind)}" style="width:90px"> Symbols (target first) <input type="text" data-k="csyms" value="${esc(S.custom.syms)}" style="width:220px"></div>`;
    if (pair.note) h += `<div class="sa-note">${esc(pair.note)}</div>`;
    h += `<details class="sa-set"><summary>Model and costs</summary><div class="sa-grid">
      <span>Window N ${num('N', p.N, '1')}</span>
      <span>Threshold ${sel('pct', p.pct, [[0.8, 'P80'], [0.9, 'P90'], [0.95, 'P95'], [0.975, 'P97.5']])}</span>
      <span>β model ${sel('betaModel', p.betaModel, [['ols', 'Rolling OLS (video)'], ['kalman', 'Kalman (time-varying)']])}</span>
      <span>Kalman δ ${num('kalmanDelta', p.kalmanDelta)}</span>
      ${chk('useQ', p.useQ, 'Q depth filter', 'gap × Q > 0. Bars have no order book: Q is a bar-delta proxy.')}
      ${chk('useErr', p.useErr, 'Error check', 'err₁ (with Q) < err₀ (AR(1) only)')}
      ${chk('useLead', p.useLead, 'Lead-lag filter', 'Hedge leg must move first inside the bar (1-minute path).')}
      ${chk('intercept', p.intercept, 'Intercept')}
      <span>Min R² ${num('minR2', p.minR2, '0.05')}</span>
      <span>News-bar × P90 ${num('newsMult', p.newsMult, '0.5')}</span>
      <span>Entry ${sel('entry', p.entry, [['nextOpen', 'Next bar open'], ['close', 'Signal close']])}</span>
      <span>Exit ${sel('exit', p.exit, [['time', 'Time stop'], ['closed', 'Gap closed %']])}</span>
      <span>Hold bars ${num('holdBars', p.holdBars, '1', 48)}</span>
      <span>Close % ${num('closeShare', p.closeShare, '0.05', 56)} max ${num('maxHold', p.maxHold, '1', 44)}</span>
      <span>Stop bp ${num('stopBp', p.stopBp, '0.5', 56)}</span>
      <span>Day loss $ ${num('maxLossDay', p.maxLossDay, '50', 72)}</span>
      <span>Futures qty ${num('yQty', p.yQty, '1', 48)}</span>
      <span>CFD/spot notional $ ${num('notionalUsd', p.notionalUsd, '1000', 84)}</span>
      <span title="0 = the source's own cost">Cost bp/side ${num('costBps', p.costBps, '0.1', 56)}</span>
      <span>Slip ticks ${num('slipTicks', p.slipTicks, '0.5', 48)}</span>
      ${chk('allLegs', p.allLegs, 'Hedge every leg')}
      ${chk('hedgeTradable', p.hedgeTradable, 'Trade the hedge leg')}
      ${chk('alerts', S.alerts, 'Alerts')}
    </div></details>`;
    if (busy) h += `<div class="sa-note">⏳ ${esc(busy)}</div>`;
    if (error) h += `<div class="sa-warn">⚠ ${esc(error)}</div>`;
    if (!data || !res) return h + (busy || error ? '' : '<div class="sa-note">Press Load.</div>') + '</div>';
    const d = data;
    const r = res;
    const last = r.pts[r.pts.length - 1];
    h += `<div class="sa-note">${esc(d.source.label)}: ${d.syms.map((s, i) => `${esc(d.names[i])} = ${esc(s)}`).join(' · ')} · ${d.y.length} bars${d.missing.length ? ` · <span class="sa-warn">missing ${esc(d.missing.join(', '))}</span>` : ''}${d.source.note ? ` · ${esc(d.source.note)}` : ''} · costs ${r.p.commission > 0 ? `$${r.p.commission}/side/contract + ${r.p.slipTicks} tick/leg` : `${r.p.costBps} bp/side/leg`} · Q filter + error check ${d.deltaKind === 'none' ? '<span class="sa-warn">off: no volume on this feed</span>' : d.deltaKind === 'estimated' ? '<span class="sa-warn">off: bar delta here is estimated from candles, not real trades</span>' : 'on: proxy from real trade delta (no order book in bars)'}</div>`;
    if (last) {
      const o = orders(d, r, last);
      const nextClose = d.y[d.y.length - 1].t + 2 * S.tf;
      h += `<div class="sa-kpis">
        ${kpi('β', last.beta.map((b) => f(b, 3)).join(' / '))}
        ${kpi('Fair (bp)', f(last.fair))}
        ${kpi('Gap (bp)', f(last.gap), last.gap < 0 ? 'sa-up' : 'sa-dn')}
        ${kpi(`P${(r.p.pct * 100).toFixed(0)}`, f(last.thr))}
        ${kpi('Larger than', pc(last.share))}
        ${kpi('z', f(last.z))}
        ${kpi('R²', f(last.r2))}
        ${kpi('Lead-lag A', last.area === undefined ? '—' : `${f(last.area)} (${last.lead === 'hedge' ? `${esc(d.names[1])} first` : last.lead === 'target' ? `${esc(d.names[0])} first` : '—'})`)}
        ${kpi('Q (proxy)', f(last.q, 3))}
        ${kpi('err₀ → err₁', `${f(last.err0, 3)} → ${f(last.err1, 3)}`)}
        ${kpi('Hedge', `${f(o.hedge, 2)} ${esc(d.names[1])}/${esc(d.names[0])}`)}
        ${kpi('Bar closes in', `<span data-cd="${nextClose}">…</span>`)}
        ${kpi('Live gap (forming bar)', `<span data-live>${esc(liveText())}</span>`)}
      </div>`;
      h += `<div class="sa-checks">${ok(last.big)} big enough ${f(Math.abs(last.gap))} ≥ ${f(last.thr)} &nbsp; ${r.p.useQ ? ok(last.dir) : ok(undefined)} same direction gap×Q ${f(last.q !== undefined ? last.gap * last.q : undefined, 3)} &nbsp; ${r.p.useErr ? ok(last.err) : ok(undefined)} smaller error &nbsp; ${r.p.useLead ? ok(last.leadOk) : ok(undefined)} lead-lag &nbsp; ${ok(last.regimeOk)} regime
        <div class="sa-sig ${last.signal ? (last.signal > 0 ? 'sa-up' : 'sa-dn') : 'sa-mut'}">${last.signal ? `SIGNAL → ${esc(o.text)} at the next open` : `No signal on the last closed bar · if it fires: ${esc(o.text)}`}</div></div>`;
    }
    h += `<div class="sa-charts"><canvas data-cv="gap" height="150"></canvas><canvas data-cv="hist" height="150"></canvas><canvas data-cv="cloud" height="150"></canvas><canvas data-cv="eq" height="150"></canvas></div>`;
    h += `<div class="sa-h">3-D</div><div class="sa-3d"><canvas data-cv="c3"></canvas>${surf ? '<canvas data-cv="s3"></canvas>' : '<div class="sa-note">P&amp;L surface: computing…</div>'}</div>`;
    h += planCard(d, r);
    // Research panel.
    const c = r.coint;
    h += `<div class="sa-h">PAIR DIAGNOSTICS</div><div class="sa-kpis">
      ${kpi('Cointegration (EG ADF t)', `${f(c.t)} vs ${f(c.crit)} ${c.coint ? '✓' : '✗'}`, c.coint ? 'sa-up' : 'sa-mut')}
      ${kpi('Level hedge β', c.beta.slice(1).map((b) => f(b, 3)).join(' / '))}
      ${kpi('Spread half-life', `${Number.isFinite(c.halfLife) ? f(c.halfLife, 0) : '∞'} bars`)}
      ${kpi('Residual half-life', `${Number.isFinite(r.hl.halfLife) ? f(r.hl.halfLife, 1) : '∞'} bars`)}
      ${kpi('Gap VR(4)', `${f(r.vr.vr)} (z ${f(r.vr.z, 1)})`, r.vr.vr < 1 ? 'sa-up' : 'sa-dn')}
      ${kpi('Gap AR(1)', f(r.hl.phi, 3))}
    </div><div class="sa-note">The video's signal is a one-bar residual (bp move vs fair move): VR &lt; 1 means those residuals reverse. Cointegration of price levels is a separate, slower edge; the window lists both.</div>`;
    const s = r.st;
    const rb = r.rb;
    h += `<div class="sa-h">BACKTEST (walk-forward, costs in)</div><div class="sa-kpis">
      ${kpi('Trades', String(s.n))}${kpi('Win', pc(s.win))}${kpi('Avg / pair', usd(s.avg), s.avg >= 0 ? 'sa-up' : 'sa-dn')}${kpi('Net', usd(s.net), s.net >= 0 ? 'sa-up' : 'sa-dn')}
      ${kpi('Costs', usd(s.costs))}${kpi('Sharpe', f(s.sharpe))}${kpi('Max DD', usd(s.maxDD))}${kpi('Gap closed ≥ 50 %', pc(s.closedHalf))}
      ${kpi('t-stat', f(rb.t))}${kpi('95 % CI avg', `${usd(rb.ci[0])} … ${usd(rb.ci[1])}`)}${kpi('Deflated Sharpe (12 tries)', pc(rb.dsr), rb.dsr > 0.95 ? 'sa-up' : 'sa-mut')}
      ${kpi('1st / 2nd half', `${usd(rb.halves[0])} / ${usd(rb.halves[1])}`)}${kpi('Months up', `${pc(rb.monthsUp)} of ${rb.months}`)}
    </div>`;
    const verdict =
      s.n < 30 ? 'Too few trades to judge.' : rb.ci[0] > 0 && rb.dsr > 0.95 ? 'Edge holds after costs and after allowing for 12 variants tried.' : s.net > 0 ? 'Positive, but not yet significant after costs — trade it on paper first.' : 'Loses after costs on this history.';
    h += `<div class="sa-note"><b>Verdict:</b> ${verdict}</div>`;
    h += `<div class="sa-h">COMPARISONS</div><table class="sa-t">${ST_HEAD}${variants ? variants.map((v) => stRow(v.label, v.st)).join('') : '<tr><td colspan="10">computing…</td></tr>'}</table>`;
    h += `<div class="sa-h">BY HOUR (New York)</div><table class="sa-t"><tr><th>Hour</th><th>Trades</th><th>Net</th><th>Win</th></tr>${r.hours.map((x) => `<tr><td>${String(x.hour).padStart(2, '0')}:00</td><td>${x.n}</td><td class="${x.net >= 0 ? 'sa-up' : 'sa-dn'}">${usd(x.net)}</td><td>${pc(x.win)}</td></tr>`).join('')}</table>`;
    // Paper pair trading (live signals from now on).
    const paper = S.paperSince ? r.trades.filter((t) => t.t >= S.paperSince) : [];
    const pn = paper.reduce((a, t) => a + t.net, 0);
    h += `<div class="sa-h">PAPER PAIR TRADING</div><div class="sa-row"><button data-act="paper">${S.paperSince ? '■ Stop paper' : '▶ Start paper'}</button><span class="sa-note">${S.paperSince ? `since ${new Date(S.paperSince).toLocaleString()} · ${paper.length} pairs · net <b class="${pn >= 0 ? 'sa-up' : 'sa-dn'}">${usd(pn)}</b>` : 'Tracks every live signal with both legs and costs. No orders are sent anywhere.'}</span></div>`;
    const rows = (S.paperSince ? paper : r.trades).slice(-12).reverse();
    h += `<table class="sa-t"><tr><th>Entry</th><th>Side</th><th>Gap</th><th>${esc(d.names[0])}</th><th>${esc(d.names[1])}</th><th>${esc(d.names[0])} P&amp;L</th><th>${esc(d.names[1])} P&amp;L</th><th>Costs</th><th>Net</th><th>Closed</th><th>Exit</th></tr>${rows
      .map(
        (t) =>
          `<tr><td>${new Date(t.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>${t.side > 0 ? `L ${esc(d.names[0])}` : `S ${esc(d.names[0])}`}</td><td>${f(t.gap)}</td><td>${f(t.qtyY, r.p.roundHedge ? 0 : 3)} @ ${f(t.entryY)}→${f(t.exitY)}</td><td>${f(t.qtyX, r.p.roundHedge ? 0 : 3)} @ ${f(t.entryX)}→${f(t.exitX)}</td><td class="${t.pnlY >= 0 ? 'sa-up' : 'sa-dn'}">${usd(t.pnlY)}</td><td class="${t.pnlX >= 0 ? 'sa-up' : 'sa-dn'}">${usd(t.pnlX)}</td><td>${usd(t.cost)}</td><td class="${t.net >= 0 ? 'sa-up' : 'sa-dn'}">${usd(t.net)}</td><td>${pc(t.closed)}</td><td>${t.why}</td></tr>`,
      )
      .join('')}</table>`;
    h += `<div class="sa-h">EXPORT</div><div class="sa-row"><button data-act="chart" class="${S.onChart ? 'sa-on' : ''}">${S.onChart ? '✓ Drawn on chart — hide' : '📈 Draw entries &amp; traps on chart'}</button><button data-act="pine">Copy Pine v6 indicator</button><button data-act="pines">Copy Pine v6 strategy</button><button data-act="json">Copy alert JSON</button><span class="sa-note">Two-leg execution needs your broker: route the alert JSON to one webhook for both legs.</span></div>`;
    return h + '</div>';
  };

  /** Best measured setting (≥ 30 trades) across the comparisons and the threshold × hold surface. */
  const bestSetting = (): Variant | undefined => {
    const cands: Variant[] = [...(variants ?? [])];
    if (surf)
      surf.holds.forEach((hb, iy) =>
        surf!.pcts.forEach((pct, ix) => cands.push({ label: `P${(pct * 100).toFixed(1).replace(/\.0$/, '')} · hold ${hb} bar${hb > 1 ? 's' : ''}`, o: { pct, holdBars: hb, exit: 'time' }, st: surf!.st[iy][ix] })),
      );
    const ok = cands.filter((c) => c.st.n >= 30);
    return ok.sort((a, b) => b.st.net - a.st.net)[0];
  };

  /** The trade plan the findings support (a rule-based readout of the measured results, not advice). */
  const planCard = (d: Loaded, r: Result): string => {
    const last = r.pts[r.pts.length - 1];
    if (!last) return '';
    const s = r.st;
    const rb = r.rb;
    const best = bestSetting();
    const sig = s.n >= 30 && rb.ci[0] > 0 && rb.dsr > 0.95 && rb.halves[0] > 0 && rb.halves[1] > 0;
    const action = sig ? 'TRADE — small size' : s.n >= 30 && s.net > 0 ? 'PAPER TRADE FIRST' : best && best.st.net > 0 ? 'RE-TEST WITH THE BEST SETTING' : 'STAND ASIDE';
    const cls = sig ? 'sa-plan-go' : action === 'STAND ASIDE' ? 'sa-plan-no' : 'sa-plan-wait';
    const o = orders(d, r, last);
    const futures = r.p.commission > 0;
    const perPairCost = s.n ? s.costs / s.n : NaN;
    const perPairGross = s.n ? s.gross / s.n : NaN;
    const breakEven = futures ? `gross ${usd(perPairGross)} vs costs ${usd(perPairCost)} a pair` : s.costs > 0 ? `${f((r.p.costBps * Math.max(0, s.gross)) / s.costs, 2)} bp/side/leg (now ${r.p.costBps})` : '—';
    const checks: Array<[boolean, string]> = [
      [s.n >= 30, `sample ${s.n} trades (≥ 30)`],
      [s.gross > 0, `edge before costs ${usd(s.gross)}`],
      [s.gross > s.costs, `edge covers costs (${usd(s.costs)})`],
      [rb.ci[0] > 0, `95 % CI of avg above 0 (${usd(rb.ci[0])})`],
      [rb.dsr > 0.95, `deflated Sharpe ${pc(rb.dsr)} (> 95 %)`],
      [rb.halves[0] > 0 && rb.halves[1] > 0, 'both halves profitable'],
      [r.vr.vr < 1, `gaps reverse (VR ${f(r.vr.vr)} < 1)`],
      [last.r2 >= 0.5, `legs explain the target (R² ${f(last.r2)})`],
      [r.coint.coint, 'price levels cointegrated (slow edge)'],
    ];
    const stop = r.p.stopBp > 0 ? `${r.p.stopBp} bp residual` : `none set — suggest ${f(2 * last.thr, 1)} bp (2 × threshold)`;
    const dayLoss = r.p.maxLossDay > 0 ? usd(r.p.maxLossDay) : `none set — suggest ${usd(Math.max(3 * Math.abs(s.avg || 0), perPairCost * 3 || 0))}`;
    const why: string[] = [];
    if (s.n < 30) why.push('too few trades for a judgement');
    if (s.gross <= 0) why.push('the gap does not close on this market and timeframe (no edge before costs)');
    else if (s.gross <= s.costs) why.push(`costs eat the edge: break-even cost ${breakEven}`);
    if (!sig && s.net > 0) why.push('profit is not yet significant after allowing for the 12 variants tried');
    if (d.missing.length) why.push(`${d.missing.join(', ')} not on this source — the model runs without it`);
    if (d.deltaKind !== 'exact') why.push('depth filter off (no real trade delta on this feed)');
    const better = best && best.label !== 'As set' && best.st.net > s.net ? best : undefined;
    return `<div class="sa-plan ${cls}">
      <div class="sa-plan-h"><span>TRADE PLAN · ${esc(d.names[0])} ~ ${esc(d.names.slice(1).join(' + '))}</span><b>${action}</b></div>
      <div class="sa-plan-g">
        <div><div class="sa-kl">Now</div>${last.signal ? `<b class="${last.signal > 0 ? 'sa-up' : 'sa-dn'}">${esc(o.text)}</b> at the next open` : `Wait: |gap| ${f(Math.abs(last.gap))} bp, needs ${f(last.thr)} bp. If it fires: ${esc(o.text)}`}</div>
        <div><div class="sa-kl">Entry</div>|gap| ≥ P${(r.p.pct * 100).toFixed(0)}${r.p.useQ ? ', gap × Q > 0' : ''}${r.p.useErr ? ', err₁ < err₀' : ''}${r.p.useLead ? ', hedge leg first' : ''} · ${r.p.entry === 'nextOpen' ? 'next bar open' : 'signal close'}</div>
        <div><div class="sa-kl">Hedge</div>${f(o.hedge, 2)} ${esc(d.names[1])} per ${esc(d.names[0])} (β ${f(last.beta[0], 3)}, ${r.p.betaModel === 'kalman' ? 'Kalman' : `rolling ${r.p.N}-bar OLS`})</div>
        <div><div class="sa-kl">Exit</div>${r.p.exit === 'time' ? `after ${r.p.holdBars} bar${r.p.holdBars > 1 ? 's' : ''}` : `when ${pc(r.p.closeShare)} of the gap has closed, max ${r.p.maxHold} bars`}</div>
        <div><div class="sa-kl">Stop</div>${stop}</div>
        <div><div class="sa-kl">Day loss limit</div>${dayLoss}</div>
        <div><div class="sa-kl">Size</div>${futures ? `${r.p.yQty} ${esc(d.names[0])} contract${r.p.yQty > 1 ? 's' : ''}` : `${usd(r.p.notionalUsd)} on ${esc(d.names[0])}`} · costs ≈ ${usd(perPairCost)} a pair</div>
        <div><div class="sa-kl">Measured</div>${s.n} pairs · avg ${usd(s.avg)} · win ${pc(s.win)} · max DD ${usd(s.maxDD)}</div>
      </div>
      <div class="sa-plan-c">${checks.map(([b, t]) => `<span>${b ? '<span class="sa-up">✓</span>' : '<span class="sa-dn">✗</span>'} ${esc(t)}</span>`).join('')}</div>
      ${why.length ? `<div class="sa-note"><b>Why:</b> ${esc(why.join('; '))}.</div>` : ''}
      ${better ? `<div class="sa-row"><span class="sa-note">Best measured setting: <b>${esc(better.label)}</b> → net ${usd(better.st.net)} (as set ${usd(s.net)}). Re-check it on later data before trusting it.</span><button data-act="best">Apply best settings</button></div>` : ''}
      <div class="sa-note">A readout of this backtest under the rules above, not financial advice. Past results on ${d.y.length} bars do not guarantee future fills or prices.</div>
    </div>`;
  };

  const drawCharts = (body: HTMLElement) => {
    if (!data || !res) return;
    const r = res;
    const pts = r.pts.slice(-160);
    const cv = (k: string) => body.querySelector<HTMLCanvasElement>(`canvas[data-cv="${k}"]`);
    const prep = (c: HTMLCanvasElement | null) => {
      if (!c) return undefined;
      const w = c.clientWidth || 300;
      const hh = 150;
      const dpr = window.devicePixelRatio || 1;
      c.width = w * dpr;
      c.height = hh * dpr;
      const g = c.getContext('2d')!;
      g.scale(dpr, dpr);
      g.font = '10px sans-serif';
      g.fillStyle = '#8a93a6';
      return { g, w, h: hh };
    };
    // Gap columns with ±threshold bands.
    const a = prep(cv('gap'));
    if (a && pts.length) {
      const { g, w, h } = a;
      const m = Math.max(...pts.map((q) => Math.max(Math.abs(q.gap), q.thr))) || 1;
      const y0 = h / 2;
      const sy = (v: number) => y0 - (v / m) * (h / 2 - 12);
      const bw = w / pts.length;
      pts.forEach((q, i) => {
        g.fillStyle = q.signal ? (q.signal > 0 ? UP : DN) : q.gap < 0 ? 'rgba(38,166,154,.45)' : 'rgba(239,83,80,.45)';
        g.fillRect(i * bw, Math.min(y0, sy(q.gap)), Math.max(1, bw - 1), Math.abs(sy(q.gap) - y0));
      });
      g.strokeStyle = '#8a93a6';
      g.setLineDash([3, 3]);
      for (const sgn of [1, -1]) {
        g.beginPath();
        pts.forEach((q, i) => (i ? g.lineTo(i * bw, sy(sgn * q.thr)) : g.moveTo(0, sy(sgn * q.thr))));
        g.stroke();
      }
      g.setLineDash([]);
      g.fillStyle = '#8a93a6';
      g.fillText(`gap bp vs ±P${(r.p.pct * 100).toFixed(0)} (last ${pts.length} bars)`, 4, 10);
    }
    // Histogram of the window's |gap| with the threshold and the current gap.
    const b = prep(cv('hist'));
    const last = r.pts[r.pts.length - 1];
    if (b && last) {
      const { g, w, h } = b;
      const win = r.pts.slice(-r.p.N).map((q) => q.gap);
      const mx = Math.max(...win.map(Math.abs), Math.abs(last.gap)) || 1;
      const nb = 40;
      const cnt = new Array<number>(nb).fill(0);
      for (const v of win) cnt[Math.min(nb - 1, Math.floor(((v + mx) / (2 * mx)) * nb))]++;
      const cm = Math.max(...cnt) || 1;
      const sx = (v: number) => ((v + mx) / (2 * mx)) * w;
      cnt.forEach((c, i) => {
        g.fillStyle = 'rgba(138,147,166,.55)';
        const hh = (c / cm) * (h - 20);
        g.fillRect((i * w) / nb, h - hh, w / nb - 1, hh);
      });
      g.strokeStyle = '#f5c542';
      for (const v of [last.thr, -last.thr]) {
        g.beginPath();
        g.moveTo(sx(v), 12);
        g.lineTo(sx(v), h);
        g.stroke();
      }
      g.strokeStyle = last.gap < 0 ? UP : DN;
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(sx(last.gap), 12);
      g.lineTo(sx(last.gap), h);
      g.stroke();
      g.lineWidth = 1;
      g.fillStyle = '#8a93a6';
      g.fillText(`past ${win.length} gaps · P line · current ${f(last.gap)} bp`, 4, 10);
    }
    // Regression cloud: target move vs fair move, with the 45° line.
    const c = prep(cv('cloud'));
    if (c) {
      const { g, w, h } = c;
      const cl = r.pts.slice(-r.p.N);
      const m = Math.max(...cl.map((q) => Math.max(Math.abs(q.ry), Math.abs(q.fair)))) || 1;
      const sx = (v: number) => w / 2 + (v / m) * (w / 2 - 6);
      const sy = (v: number) => h / 2 - (v / m) * (h / 2 - 12);
      g.fillStyle = 'rgba(100,149,237,.45)';
      for (const q of cl) g.fillRect(sx(q.fair) - 1, sy(q.ry) - 1, 2, 2);
      g.strokeStyle = '#8a93a6';
      g.beginPath();
      g.moveTo(sx(-m), sy(-m));
      g.lineTo(sx(m), sy(m));
      g.stroke();
      if (last) {
        g.fillStyle = '#f5c542';
        g.beginPath();
        g.arc(sx(last.fair), sy(last.ry), 4, 0, 7);
        g.fill();
      }
      g.fillStyle = '#8a93a6';
      g.fillText(`${data.names[0]} move vs fair move (bp) · R² ${f(last?.r2)}`, 4, 10);
    }
    // 3-D views (drag / touch to orbit).
    const c3 = cv('c3');
    if (c3) {
      const draw = () => drawCloud3d(c3, r.pts.slice(-r.p.N), data!.names, cam3, live && live.t > data!.y[data!.y.length - 1].t ? live : undefined);
      draw();
      orbit(c3, cam3, draw);
      redraw3d.push(draw);
    }
    const s3 = cv('s3');
    if (s3 && surf) {
      const sf = surf;
      const draw = () =>
        surfaceChart(s3, {
          xs: sf.pcts.map((x) => x * 100),
          ys: sf.holds,
          z: sf.net,
          yaw: camS.yaw,
          pitch: camS.pitch,
          xLabel: 'threshold P',
          yLabel: 'hold bars',
          zLabel: 'net $ after costs',
          fmtX: (v) => `P${v.toFixed(1).replace(/\.0$/, '')}`,
          fmtY: (v) => v.toFixed(0),
          fmtZ: (v) => usd(v),
          pnl: true,
        });
      draw();
      orbit(s3, camS, draw);
    }
    // Equity of the pair backtest.
    const e = prep(cv('eq'));
    if (e && r.trades.length) {
      const { g, w, h } = e;
      let q = 0;
      const eq = [0, ...r.trades.map((t) => (q += t.net))];
      const lo = Math.min(...eq);
      const hi = Math.max(...eq);
      const sy = (v: number) => h - 4 - ((v - lo) / (hi - lo || 1)) * (h - 18);
      g.strokeStyle = q >= 0 ? UP : DN;
      g.beginPath();
      eq.forEach((v, i) => (i ? g.lineTo((i / (eq.length - 1)) * w, sy(v)) : g.moveTo(0, sy(v))));
      g.stroke();
      g.strokeStyle = 'rgba(138,147,166,.4)';
      g.beginPath();
      g.moveTo(0, sy(0));
      g.lineTo(w, sy(0));
      g.stroke();
      g.fillStyle = '#8a93a6';
      g.fillText(`pair equity after costs · ${usd(q)}`, 4, 10);
    }
  };

  const liveText = () => {
    if (!live || !data || live.t <= data.y[data.y.length - 1].t) return 'waiting…';
    const thr = res?.pts[res.pts.length - 1]?.thr ?? NaN;
    return `${live.gap.toFixed(2)} bp${Math.abs(live.gap) >= thr ? ' ≥ threshold' : ''} · ${Math.round((Date.now() - live.at) / 1000)} s ago`;
  };
  const pollLive = async () => {
    if (livePolling || busy || !data || !res || !bodies.size) return;
    const d = data;
    const kind = kindOf(d.source);
    if (!kind) return;
    livePolling = true;
    try {
      const a = new AbortController();
      const legs = await Promise.all(d.syms.map((sym) => fetchSym(kind, sym, S.tf, 3, a.signal)));
      if (data !== d) return;
      const lastT = d.y[d.y.length - 1].t;
      const form = legs.map((l) => l.bars.find((b) => b.t === lastT + S.tf));
      if (form.some((b) => !b)) return;
      const beta = res.pts[res.pts.length - 1].beta;
      const ry = 1e4 * Math.log(form[0]!.c / d.y[d.y.length - 1].c);
      const rx = d.xs.map((x, c) => 1e4 * Math.log(form[c + 1]!.c / x[x.length - 1].c));
      const fair = rx.reduce((s2, v, c) => s2 + v * (beta[c] ?? 0), 0);
      live = { t: lastT + S.tf, ry, rx, fair, gap: ry - fair, at: Date.now() };
      for (const b of bodies) for (const el of Array.from(b.querySelectorAll<HTMLElement>('[data-live]'))) el.textContent = liveText();
      for (const fn of redraw3d) fn();
      if (S.onChart) app.dirty = true;
    } finally {
      livePolling = false;
    }
  };
  setInterval(() => void pollLive(), 10_000);

  const render = () => {
    redraw3d.length = 0;
    for (const b of bodies) {
      const open = b.querySelector<HTMLDetailsElement>('details.sa-set')?.open;
      const sc = b.scrollTop;
      b.innerHTML = html();
      if (open) b.querySelector<HTMLDetailsElement>('details.sa-set')?.setAttribute('open', '');
      b.scrollTop = sc;
      drawCharts(b);
      tick();
    }
  };
  const tick = () => {
    for (const b of bodies)
      for (const el of Array.from(b.querySelectorAll<HTMLElement>('[data-cd]'))) {
        const ms = Number(el.dataset.cd) - Date.now();
        el.textContent = ms > 0 ? `${Math.floor(ms / 60_000)}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}` : 'now';
      }
  };
  setInterval(() => {
    if (!bodies.size) return;
    tick();
    // Refresh after each bar close (+10 s for the venue to publish the candle).
    if (data && !busy && Date.now() > data.y[data.y.length - 1].t + 2 * S.tf + 10_000 && Date.now() - data.at > 30_000) reload();
  }, 1000);

  const copy = (text: string, what: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => app.pushEvent({ ts: Date.now(), level: 'info', text: `Stat Arb: ${what} copied` }),
      () => app.pushEvent({ ts: Date.now(), level: 'warn', text: `Stat Arb: clipboard not available` }),
    );
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.k;
    if (!k) return;
    const v = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.value;
    let reloadNeeded = false;
    if (k === 'pair') {
      S.pair = String(v);
      S.src = -1;
      reloadNeeded = true;
    } else if (k === 'src' || k === 'tf' || k === 'bars') {
      (S as unknown as Record<string, number>)[k] = Number(v);
      reloadNeeded = true;
    } else if (k === 'ckind') S.custom.kind = String(v).trim();
    else if (k === 'csyms') S.custom.syms = String(v);
    else if (k === 'alerts') S.alerts = Boolean(v);
    else {
      const p = S.p as unknown as Record<string, unknown>;
      p[k] = typeof v === 'boolean' ? v : k === 'betaModel' || k === 'entry' || k === 'exit' ? v : Number(v);
      if (k === 'N') reloadNeeded = true;
    }
    save();
    if (reloadNeeded) reload();
    else if (k !== 'ckind' && k !== 'csyms') compute();
  };
  const onClick = (e: Event) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'reload') return reload();
    if (act === 'best' && res) {
      const b = bestSetting();
      if (b) {
        Object.assign(S.p, b.o);
        save();
        compute();
      }
      return;
    }
    if (act === 'chart') {
      S.onChart = !S.onChart;
      save();
      app.dirty = true;
      return render();
    }
    if (act === 'paper') {
      S.paperSince = S.paperSince ? 0 : Date.now();
      save();
      return render();
    }
    if (!data || !res) return;
    const d = data;
    const tv = d.names.map(tvOf);
    if (act === 'pine' || act === 'pines') copy(statArbPine({ names: d.names, tvSyms: tv, N: res.p.N, pct: res.p.pct, multY: res.p.multY, multX: res.p.multXs?.[0] ?? res.p.multX, strategy: act === 'pines' }), act === 'pine' ? 'Pine indicator' : 'Pine strategy');
    if (act === 'json') {
      const last = [...res.pts].reverse().find((q) => q.signal) ?? res.pts[res.pts.length - 1];
      const o = orders(d, res, { ...last, signal: last.signal || (last.gap < 0 ? 1 : -1) });
      copy(entryAlert({ ...last, signal: last.signal || (last.gap < 0 ? 1 : -1) }, { y: d.names[0], x: d.names[1] }, o.qy, o.qx, o.hedge), 'alert JSON');
    }
  };

  if (!document.getElementById('sa-css')) {
    const st = document.createElement('style');
    st.id = 'sa-css';
    st.textContent = `.sa-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:min(760px,94vw);max-width:980px}
.sa-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.sa-row select,.sa-row input,.sa-grid select,.sa-grid input{font-size:12px}
.sa-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:4px 12px;padding:6px 0}
.sa-set summary{cursor:pointer;color:var(--muted,#8a93a6);font-size:11px}
.sa-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:4px}
.sa-k{background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.06);border-radius:5px;padding:3px 6px}
.sa-kl{font-size:10px;color:var(--muted,#8a93a6);white-space:nowrap}.sa-kv{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums}
.sa-checks{padding:4px 6px;border:1px solid rgba(255,255,255,.08);border-radius:5px}
.sa-sig{font-weight:700;margin-top:3px}
.sa-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:6px}
.sa-charts canvas{width:100%;height:150px;background:rgba(255,255,255,.02);border-radius:4px}
.sa-3d{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:6px}
.sa-3d canvas{width:100%;height:280px;background:rgba(255,255,255,.02);border-radius:4px}
.sa-h{font-weight:700;margin-top:4px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.sa-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}.sa-warn{color:#f5c542;font-size:11px}
.sa-t{border-collapse:collapse;width:100%;font-size:11px;display:block;overflow-x:auto}
.sa-t th,.sa-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.sa-t th:first-child,.sa-t td:first-child{text-align:left}
.sa-plan{border:1px solid rgba(255,255,255,.12);border-left-width:4px;border-radius:6px;padding:6px 8px;display:flex;flex-direction:column;gap:5px}
.sa-plan-go{border-left-color:${UP}}.sa-plan-wait{border-left-color:#f5c542}.sa-plan-no{border-left-color:${DN}}
.sa-plan-h{display:flex;justify-content:space-between;gap:8px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.sa-plan-h b{font-size:13px;color:var(--text,#e0e3eb)}
.sa-plan-go .sa-plan-h b{color:${UP}}.sa-plan-no .sa-plan-h b{color:${DN}}.sa-plan-wait .sa-plan-h b{color:#f5c542}
.sa-plan-g{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:4px 12px}
.sa-plan-c{display:flex;flex-wrap:wrap;gap:2px 14px;font-size:11px}
.sa-on{border-color:${UP}!important;color:${UP}}
.sa-up{color:${UP}}.sa-dn{color:${DN}}.sa-mut{color:var(--muted,#8a93a6)}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'stat-arb',
        title: 'Stat Arb — residual reversion pairs',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onChange);
          body.addEventListener('click', onClick);
          render();
          if (!data && !busy) reload();
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onChange);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );
  const open = (c: Ctx) => {
    if (S.ctx !== c) {
      S.ctx = c;
      if (!pairsFor(c).some((x) => x.id === S.pair) && S.pair !== CUSTOM_ID) {
        S.pair = pairsFor(c)[0].id;
        S.src = -1;
        data = undefined;
        res = undefined;
      }
      save();
    }
    document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'stat-arb' } }));
    render();
    if (!data && !busy) reload();
  };

  // Ribbon buttons: Indicators, Option and Coin (re-added if a tab rebuilds its ribbon).
  const addGroup = (pane: string, c: Ctx, cap: string, coinGroup: boolean) => {
    const ensure = () => {
      const el = document.querySelector<HTMLElement>(`[data-rpane="${pane}"]`);
      // Present anywhere counts: the ribbon fit moves groups that do not fit into its ⋯ More menu, and putting this one
      // back made the two fight forever (a 1 s re-fit every second, freezing the chart's zoom and pan).
      if (!el || document.querySelector(`[data-sa-btn="${c}"]`)) return;
      const g = document.createElement('div');
      g.className = 'rgroup';
      if (coinGroup) g.setAttribute('data-cnr-group', '');
      g.innerHTML = `<div class="rrow"><button class="rbig" data-sa-btn="${c}" title="Statistical arbitrage: residual reversion between related markets (rolling or Kalman β, P90 gap, depth proxy, lead-lag, cointegration, costs, paper trading)."><span>⚖️</span>Stat Arb</button></div><div class="rcap">${cap}</div>`;
      g.querySelector('button')!.addEventListener('click', () => open(c));
      el.append(g);
    };
    ensure();
    const el = document.querySelector<HTMLElement>(`[data-rpane="${pane}"]`);
    if (el) new MutationObserver(ensure).observe(el, { childList: true });
  };
  // ── Main chart: entries, exits, traps and the live signal (real data, redrawn on every bar close and live poll) ──
  if (chart) {
    const prevO = chart.overlay;
    chart.overlay = (g, tr) => {
      prevO?.(g, tr);
      if (S.onChart && !tr.priceBased) drawOnChart(g, tr);
    };
    registerChartLayer('stat-arb', {
      label: 'Stat Arb',
      isOn: () => S.onChart,
      off: () => {
        S.onChart = false;
        save();
        app.dirty = true;
        render();
      },
    });
  }
  /** The chart bar holding time ts (binary search on bar starts). */
  const barAt = (ts: number) => {
    const bars = app.fp?.bars ?? [];
    let lo = 0;
    let hi = bars.length - 1;
    if (hi < 0 || ts < bars[0].start) return undefined;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (bars[m].start <= ts) lo = m;
      else hi = m - 1;
    }
    return bars[lo];
  };
  /** Label box with its left edge at x, vertically centred on y; returns its width. */
  const tag = (g: CanvasRenderingContext2D, x: number, y: number, text: string, bg: string, fg = '#fff') => {
    g.font = 'bold 10px sans-serif';
    const w = g.measureText(text).width + 8;
    x += w / 2;
    const yy = y - 7.5;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x - w / 2, yy, w, 15, 3);
    if (!g.roundRect) g.rect(x - w / 2, yy, w, 15);
    g.fill();
    g.fillStyle = fg;
    g.fillText(text, x - w / 2 + 4, yy + 11);
    return w;
  };
  const drawOnChart = (g: CanvasRenderingContext2D, tr: ChartTransform) => {
    const d = data;
    const r = res;
    if (!d || !r) return;
    const tf = S.tf;
    const half = Math.max(3, (tr.barW ?? 8) / 2);
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const yOfBar = (ts: number, above: boolean) => {
      const b = barAt(ts);
      if (!b) return undefined;
      const y = tr.pToY(above ? b.high : b.low);
      return Math.max(top + 50, Math.min(bottom - 14, above ? y - 4 : y + 4));
    };
    const pair = `${d.names[0]}~${d.names[1]}`;
    g.save();
    g.lineWidth = 1;
    for (const t of r.trades) {
      const entryTs = r.p.entry === 'nextOpen' ? t.t + tf : t.t;
      const exitTs = t.exitT;
      const x0 = tr.tsToX(entryTs);
      const x1 = tr.tsToX(exitTs + tf / 2);
      if (x1 < 0 || x0 > tr.plotRight) continue;
      const long = t.side > 0;
      const trap = t.closed < 0;
      const col = long ? UP : DN;
      const y0 = yOfBar(entryTs, !long);
      if (y0 === undefined) continue;
      // Entry arrow under the bar (long target) or above it (short target).
      g.fillStyle = col;
      g.beginPath();
      if (long) {
        g.moveTo(x0, y0);
        g.lineTo(x0 - half, y0 + 9);
        g.lineTo(x0 + half, y0 + 9);
      } else {
        g.moveTo(x0, y0);
        g.lineTo(x0 - half, y0 - 9);
        g.lineTo(x0 + half, y0 - 9);
      }
      g.fill();
      const lbl = `${long ? 'L' : 'S'} ${d.names[0]} / ${long ? 'S' : 'L'} ${d.names[1]}`;
      const ly = long ? y0 + 5 : y0 - 5;
      const lw = tag(g, x0 + half + 3, ly, lbl, long ? 'rgba(38,166,154,.85)' : 'rgba(239,83,80,.85)');
      // Exit and the path to it.
      const y1 = yOfBar(exitTs, !long) ?? y0;
      g.strokeStyle = t.net >= 0 ? UP : DN;
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
      g.setLineDash([]);
      g.beginPath();
      g.arc(x1, y1, 3.5, 0, 7);
      g.stroke();
      g.font = '10px sans-serif';
      g.fillStyle = t.net >= 0 ? UP : DN;
      g.fillText(`${t.net >= 0 ? '+' : '−'}${Math.abs(t.net).toFixed(0)} · ${(t.closed * 100).toFixed(0)}%`, x1 + 6, y1 + 3);
      // Trap: the gap kept widening after entry.
      if (trap) tag(g, x0 + half + 6 + lw, ly, '⚠ TRAP — gap widened', 'rgba(245,197,66,.92)', '#1a1310');
    }
    // Live signal on the newest closed bar.
    const last = r.pts[r.pts.length - 1];
    if (last?.signal && !r.trades.some((t) => t.t === last.t)) {
      const ts = last.t + tf;
      const x = Math.min(tr.plotRight - 40, tr.tsToX(ts));
      const y = yOfBar(last.t, last.signal < 0) ?? (top + bottom) / 2;
      const pulse = 0.55 + 0.45 * Math.sin(Date.now() / 250);
      g.globalAlpha = pulse;
      tag(g, x - 60, last.signal > 0 ? y + 12 : y - 12, `ENTRY NOW · ${last.signal > 0 ? 'BUY' : 'SELL'} ${d.names[0]} · gap ${last.gap.toFixed(2)} bp`, last.signal > 0 ? UP : DN, '#fff');
      g.globalAlpha = 1;
      app.dirty = true;
    }
    // Legend.
    g.font = '10px sans-serif';
    const txt = `Stat Arb ${pair} (${d.source.label}) · ▲▼ entries · ○ exits with net after costs · ⚠ trap = gap widened`;
    const w = g.measureText(txt).width + 12;
    g.fillStyle = 'rgba(20,23,31,.85)';
    g.fillRect(6, top + 26, w, 17);
    g.fillStyle = '#b2b5be';
    g.fillText(txt, 12, top + 38);
    g.restore();
  };

  addGroup('indicators', 'indicators', 'Pairs', false);
  addGroup('option', 'option', 'Underlying pairs', false);
  addGroup('coin', 'coin', 'Crypto pairs', true);
}
