/**
 * Stops Tracker on the chart (Indicators & Strategies → Flow & structure, or Indicators → search "stops"):
 *  - detects triggered stop orders and groups them into stop runs — from MBO data (a Databento `mbo` file replayed
 *    through the live path) or, without MBO, ESTIMATED from the trade stream (labelled EST);
 *  - a decaying stop-pressure sub-chart: pink = sell stops, teal = buy stops (exponential half-life by default),
 *    with a crosshair, circle markers and boxed values;
 *  - markers under / over the bars where runs fired (with the run size), a hover tooltip, optional vertical run
 *    lines, stop pools (swing highs / lows marked High / Low, dimmed once swept);
 *  - optional "stop-hunt reversal" signal (off by default) with entry / stop / target, graded out of sample.
 * Logic: src/indicators/stopsTracker.ts. Test: scripts/stopsTrackerStudy.ts, tests/stopsTracker.test.ts.
 *
 * Usage (main.ts): mountStopsTracker({ app, chart, startFeed });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar, Trade } from '../core/types';
import type { MarketFeed } from '../feeds/feed';
import { mboSourceOf, MboReplayFeed, parseMboFile } from '../feeds/mbo';
import { Notifier } from '../setups/notify';
import {
  accumulate,
  AccumMode,
  barIndexOf,
  DEFAULT_EST,
  DEFAULT_HUNT,
  DEFAULT_MBO,
  EstimatedStopDetector,
  fmtStop,
  HuntSignal,
  livePools,
  MboStopClassifier,
  perBar,
  PoolBar,
  poolFired,
  RunFilters,
  stopHuntSignals,
  stopPools,
  StopPool,
  StopRun,
  StopRunGrouper,
  StopTrade,
} from '../indicators/stopsTracker';
import study from '../indicators/stopsTrackerStudy.json';
import type { ChartTransform, ChartView } from './chart';
import { registerIndicatorLauncher } from './indicatorDialog';
import { registerChartLayer } from './chartLayers';
import { perfStats } from '../indicators/perfStats';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';

const KEY = 'trademax.stopsTracker.v1';
const GOLD = '#f2b705';
const LIMITATION = 'A stop run shows that stop orders were triggered. It does not tell you whether those stops were entries or exits.';

type Stat = { n: number; win: number | null; avgR: number | null; t: number | null; grossR: number | null };
type TfStudy = { rule: { needOppositeRise: boolean; targetR: number; k: number }; test: Stat; halves: Stat[]; grade: string; enoughTrain: boolean };
type DetStat = { runs: number; perDay: number; reversed5: number; continued5: number };
const STUDY = study as unknown as { markets: string[]; days: number; split: string; timeframes: Record<string, TfStudy>; detection: Record<string, Record<string, DetStat>> };
const TF_LABEL: Record<number, string> = { 60_000: '1m', 300_000: '5m', 900_000: '15m' };

type Marker = 'spike' | 'triangle' | 'bubble' | 'none';
interface Settings {
  enabled: boolean;
  /** auto = MBO while an MBO file replays, else estimated. */
  source: 'auto' | 'est';
  chainMs: number;
  showRuns: boolean;
  minVolume: number;
  /** Estimated mode's own minimum (0 = any qualifying burst; crypto sizes are coins, not contracts). */
  estMinVolume: number;
  estPrints: number;
  maxWindowMs: number;
  minRangeTicks: number;
  maxRangeTicks: number;
  minStops: number;
  maxStops: number;
  onlyMulti: boolean;
  accum: AccumMode;
  halfLife: number;
  period: number;
  units: 'contracts' | 'stops';
  symmetric: boolean;
  buyColor: string;
  sellColor: string;
  glow: boolean;
  fillOpacity: number;
  marker: Marker;
  markerSize: number;
  labels: boolean;
  vline: boolean;
  pools: boolean;
  pivot: number;
  signal: boolean;
  targetR: number;
  alertRuns: boolean;
  alertHunt: boolean;
}
const DEFAULTS: Settings = {
  enabled: false,
  source: 'auto',
  chainMs: DEFAULT_MBO.chainMs,
  showRuns: true,
  minVolume: 50,
  estMinVolume: 0,
  estPrints: DEFAULT_EST.minPrints,
  maxWindowMs: 250,
  minRangeTicks: 0,
  maxRangeTicks: 20,
  minStops: 2,
  maxStops: 0,
  onlyMulti: false,
  accum: 'EXPONENTIAL',
  halfLife: 3,
  period: 20,
  units: 'contracts',
  symmetric: false,
  buyColor: '#3fe0d0',
  sellColor: '#ff4fa3',
  glow: true,
  fillOpacity: 0.85,
  marker: 'spike',
  markerSize: 1,
  labels: true,
  vline: false,
  pools: true,
  pivot: 5,
  signal: false,
  targetR: DEFAULT_HUNT.targetR,
  alertRuns: true,
  alertHunt: true,
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pct = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)} %`);
const rr = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)} R`);
const GRADE_COL: Record<string, string> = { 'A+': '#26a69a', A: '#8bc34a', B: GOLD, unproven: '#a8957d' };
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const n = m ? parseInt(m[1], 16) : 0xffffff;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const fmtPx = (p: number) => p.toLocaleString(undefined, { maximumFractionDigits: Math.abs(p) >= 1000 ? 2 : 6 });
const fmtTime = (ts: number) => {
  const d = new Date(ts);
  const z = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${z(d.getMilliseconds(), 3)}`;
};

const CSS = `
.stk-leg b{color:#ff4fa3}
.stk-leg .stk-b{display:inline-block;padding:0 4px;border-radius:3px;font-weight:700;font-size:10px;border:1px solid currentColor;margin-left:4px}
.stk-pop{position:absolute;left:8px;top:64px;z-index:30;background:#15100e;border:1px solid ${GOLD};border-radius:6px;padding:10px 12px;color:#eadfce;font:12px system-ui,sans-serif;width:350px;max-height:72vh;overflow:auto;box-shadow:0 6px 24px #000a}
.stk-pop h4{margin:0 0 6px;color:${GOLD};font-size:13px;display:flex;justify-content:space-between}
.stk-pop label{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:4px 0;color:#eadfce}
.stk-pop select,.stk-pop input[type=number]{background:#241914;color:#eadfce;border:1px solid #3a2a20;border-radius:4px;padding:2px 4px;width:110px}
.stk-pop input[type=color]{width:40px;height:20px;border:none;background:none}
.stk-pop .stk-sec{color:#a8957d;font-size:11px;margin:8px 0 2px;text-transform:uppercase;letter-spacing:.4px}
.stk-pop .stk-note{color:#a8957d;font-size:11px;line-height:1.4;margin-top:6px}
.stk-pop button.stk-x{background:none;border:none;color:#a8957d;cursor:pointer;font-size:14px}
.stk-pop button.stk-btn{background:#241914;border:1px solid ${GOLD};color:${GOLD};border-radius:4px;padding:3px 8px;cursor:pointer;margin-top:4px}
.stk-tip{position:fixed;z-index:60;pointer-events:none;background:#15100e;border:1px solid #ff4fa3;border-radius:4px;color:#fff;font:11px ui-monospace,Menlo,Consolas,monospace;padding:4px 7px;white-space:pre;box-shadow:0 4px 14px #000a}
`;

interface Ctx {
  app: OrderflowApp;
  chart: ChartView;
  /** Starts a feed the way the Feed menu does (used for MBO file replay). */
  startFeed?: (feed: MarketFeed) => void;
}

export function mountStopsTracker(ctx: Ctx): { setEnabled(on: boolean): void } {
  const { app, chart } = ctx;
  let S: Settings = { ...DEFAULTS };
  try {
    S = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>) };
  } catch {
    /* defaults */
  }
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  if (!document.getElementById('stk-css')) {
    const st = document.createElement('style');
    st.id = 'stk-css';
    st.textContent = CSS;
    document.head.append(st);
  }
  const notifier = new Notifier({ pushEvent: (e) => app.pushEvent(e) });

  // ── Engine (per feed) ──
  let feedRef: MarketFeed | undefined;
  let mode: 'mbo' | 'est' = 'est';
  let engineKey = '';
  let grouper: StopRunGrouper | undefined;
  let classifier: MboStopClassifier | undefined;
  let est: EstimatedStopDetector | undefined;
  let offMbo: (() => void) | undefined;
  let curReplay = false;
  let poolsKey = '';
  let poolsCache: StopPool[] = [];
  let starts: number[] = [];
  let curBar = -2;

  const tick = () => app.grid?.rowSize || 0.01;
  const filters = (): RunFilters =>
    mode === 'mbo'
      ? { maxWindowMs: S.maxWindowMs, maxRangeTicks: S.maxRangeTicks, minVolume: S.minVolume, minRangeTicks: S.minRangeTicks, minStopsCount: S.minStops, maxStopsCount: S.maxStops, onlyMultiLevel: S.onlyMulti }
      : // Estimated: the tested setup (a burst window, any range, ≥ 2 prints on ≥ 2 levels), plus your volume floor.
        { maxWindowMs: DEFAULT_EST.windowMs, maxRangeTicks: 1e9, minVolume: S.estMinVolume, minRangeTicks: S.minRangeTicks, minStopsCount: 2, maxStopsCount: 0, onlyMultiLevel: true };

  const onStop = (t: StopTrade, level?: number) => {
    if (!grouper) return;
    const { run, passedNow } = grouper.add(t, level);
    if (passedNow && !curReplay && !app.replaying && S.alertRuns && S.showRuns) {
      notifier.custom({
        type: 'triggered',
        title: `Stop Run ${run.side}${run.est ? ' (EST)' : ''} · ${app.feed?.symbol ?? ''}`,
        text: `${fmtStop(run.volume)} ${S.units === 'stops' ? 'size' : 'contracts'} · ${run.stopsCount} ${run.est ? 'prints' : 'stops'} · ${fmtPx(run.priceFrom)} – ${fmtPx(run.priceTo)} · ${fmtTime(run.startTs)}`,
        tag: 'stops-tracker',
        ts: run.startTs,
        source: 'TradeMax Stops Tracker',
      });
    }
    sig = '';
  };

  const ensure = () => {
    const feed = app.feed;
    // Exact mode for any feed that hands out raw MBO events: an MBO file replay or Databento live `mbo`.
    const mboSrc = mboSourceOf(feed);
    const wantMbo = S.source === 'auto' && mboSrc !== undefined;
    const m: 'mbo' | 'est' = wantMbo ? 'mbo' : 'est';
    const key = `${m}|${S.chainMs}|${S.estPrints}|${S.pivot}|${tick()}|${JSON.stringify({ ...S, enabled: 0, labels: 0, vline: 0, marker: 0, markerSize: 0, glow: 0, fillOpacity: 0, buyColor: 0, sellColor: 0, symmetric: 0, accum: 0, halfLife: 0, period: 0, units: 0, signal: 0, targetR: 0, alertRuns: 0, alertHunt: 0, pools: 0 })}`;
    if (feed === feedRef && key === engineKey) return;
    feedRef = feed;
    engineKey = key;
    mode = m;
    offMbo?.();
    offMbo = undefined;
    grouper = new StopRunGrouper(filters(), tick(), mode === 'est');
    classifier = undefined;
    est = undefined;
    poolsKey = '';
    curBar = -2;
    if (mode === 'mbo' && mboSrc && feed) {
      classifier = new MboStopClassifier((t) => onStop(t), { chainMs: S.chainMs, reorderWindow: DEFAULT_MBO.reorderWindow });
      offMbo = mboSrc.onMbo((e) => classifier?.push(e));
      feed.onStatus((st) => {
        if (st === 'done' && feed === feedRef) {
          classifier?.flush();
          grouper?.closeAll();
          sig = '';
        }
      });
    } else {
      est = new EstimatedStopDetector({ ...DEFAULT_EST, minPrints: S.estPrints }, tick(), (t, lvl) => onStop(t, lvl));
    }
    sig = '';
  };

  const poolBars = (bs: readonly FootprintBar[]): PoolBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  /** Stop pools on the closed bars (cached per new bar). */
  const pools = (): StopPool[] => {
    const bs = app.fp?.bars ?? [];
    const k = `${bs.length}|${bs[bs.length - 2]?.start ?? 0}|${bs[0]?.start ?? 0}|${S.pivot}`;
    if (k !== poolsKey) {
      poolsKey = k;
      const closed = bs.slice(0, -1);
      poolsCache = stopPools(poolBars(closed), S.pivot);
      starts = bs.map((b) => b.start);
    }
    return poolsCache;
  };
  /** Prior UTC day's high / low as of bar i. */
  const priorDay = (i: number): { h: number; l: number } | undefined => {
    const bs = app.fp?.bars ?? [];
    const b = bs[i];
    if (!b) return undefined;
    const day = Math.floor(b.start / 86_400_000);
    let h = -Infinity;
    let l = Infinity;
    for (let j = i - 1; j >= 0; j--) {
      const d = Math.floor(bs[j].start / 86_400_000);
      if (d === day) continue;
      if (d < day - 1) break;
      h = Math.max(h, bs[j].high);
      l = Math.min(l, bs[j].low);
    }
    return Number.isFinite(h) ? { h, l } : undefined;
  };

  const tap = (t: Trade, replay: boolean) => {
    if (!S.enabled) return;
    ensure();
    curReplay = replay;
    grouper?.expire(t.ts);
    if (mode !== 'est' || !est) return;
    const ps = pools();
    const i = barIndexOf(starts, app.cfg.timeframeMs, t.ts);
    if (i !== curBar) {
      curBar = i;
      const lp = i >= 0 ? livePools(ps, i) : { highs: [], lows: [] };
      const pd = i >= 0 ? priorDay(i) : undefined;
      est.setLevels(pd ? [...lp.highs, pd.h] : lp.highs, pd ? [...lp.lows, pd.l] : lp.lows);
    }
    est.onTrade({ ts: t.ts, price: t.price, size: t.size, side: t.side });
    // Thin feeds: runs are grouped over the same (wider) window the detector adapted to.
    const w = est.effective.windowMs;
    if (grouper && grouper.filters.maxWindowMs !== w) grouper.setFilters({ ...grouper.filters, maxWindowMs: w });
  };
  app.tradeTaps.add(tap);

  // ── Derived series (recomputed when bars / runs / settings change) ──
  let sig = '';
  let runsAll: StopRun[] = [];
  let acc: { sell: number[]; buy: number[] } = { sell: [], buy: [] };
  let raw: { sell: number[]; buy: number[] } = { sell: [], buy: [] };
  let hunts: HuntSignal[] = [];
  let symSeen = '';
  const alerted = new Set<number>();
  const tested = (): TfStudy | undefined => STUDY.timeframes?.[TF_LABEL[app.cfg.timeframeMs] ?? ''];

  const compute = () => {
    if (!S.enabled) return;
    ensure();
    grouper?.expire(app.lastTrade?.ts ?? 0);
    const bs = app.fp?.bars ?? [];
    const open = grouper?.openRuns() ?? [];
    const k = `${bs.length}|${bs.at(-1)?.start ?? 0}|${bs.at(-1)?.close ?? 0}|${grouper?.runs.length ?? 0}|${open.map((r) => `${r.id}:${r.volume}`).join(',')}|${S.accum}|${S.halfLife}|${S.period}|${S.units}|${S.signal}|${S.targetR}|${S.pivot}`;
    if (k === sig) return;
    sig = k;
    runsAll = [...(grouper?.runs ?? []), ...open];
    const st = bs.map((b) => b.start);
    raw = perBar(runsAll, st, app.cfg.timeframeMs, S.units);
    acc = accumulate(raw.sell, raw.buy, { mode: S.accum, halfLife: S.halfLife, period: S.period });
    const sym = app.feed?.symbol ?? '';
    const first = sym !== symSeen;
    if (first) {
      symSeen = sym;
      alerted.clear();
    }
    hunts = [];
    if (S.signal && bs.length > 30) {
      const closed = poolBars(bs.slice(0, -1));
      const t = tested();
      hunts = stopHuntSignals(closed, runsAll, pools(), { sell: acc.sell.slice(0, -1), buy: acc.buy.slice(0, -1) }, app.cfg.timeframeMs, {
        ...DEFAULT_HUNT,
        needOppositeRise: t?.rule.needOppositeRise ?? false,
        targetR: S.targetR,
      });
      const last = hunts.at(-1);
      if (last && last.i === closed.length - 1 && !alerted.has(closed[last.i].t)) {
        alerted.add(closed[last.i].t);
        if (!first && !app.replaying && S.alertHunt) {
          const json = JSON.stringify({ event: last.dir > 0 ? 'STOP_HUNT_LONG' : 'STOP_HUNT_SHORT', run_volume: +last.runVolume.toFixed(4), swept_level: last.swept, entry: last.entry, stop: +last.stop.toFixed(6), target: +last.target.toFixed(6) });
          notifier.custom({ type: 'triggered', title: `Stop-hunt ${last.dir > 0 ? 'LONG' : 'SHORT'} · ${sym}`, text: `${json} (grade ${gradeNow().toUpperCase()}, paper first)`, tag: 'stops-tracker-hunt', ts: closed[last.i].t, source: 'TradeMax Stops Tracker' });
        }
      }
      for (const h of hunts) alerted.add(closed[h.i]?.t ?? 0);
    }
    renderLegend();
  };
  setInterval(() => {
    if (!S.enabled) return;
    compute();
    app.dirty = true;
  }, 500);
  const gradeNow = () => (S.signal ? (tested()?.grade ?? 'unproven') : 'unproven');

  // ── Chart overlay: markers, run lines, stop pools, the latest signal ──
  type Hit = { x: number; y: number; r: number; runs: StopRun[] };
  let hits: Hit[] = [];
  const prevOverlay = chart.overlay;
  chart.overlay = (g: CanvasRenderingContext2D, tr: ChartTransform) => {
    prevOverlay?.(g, tr);
    hits = [];
    if (!S.enabled || tr.priceBased) return;
    compute();
    const bs = app.fp?.bars ?? [];
    if (!bs.length) return;
    const top = tr.priceTop ?? 0;
    const right = tr.plotRight;
    const half = (tr.barW ?? 8) / 2;
    const xOf = (t: number) => tr.tsToX(t) + half;
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    // Stop pools.
    if (S.pools) {
      const ps = pools();
      const st = bs.map((b) => b.start);
      g.font = 'italic 600 11px system-ui, sans-serif';
      for (const p of ps) {
        const x0 = xOf(bs[p.i]?.start ?? 0);
        const x1 = p.sweptAt !== undefined ? xOf(bs[p.sweptAt]?.start ?? 0) : right;
        if (x1 < 0 || x0 > right) continue;
        // Dim only once the level was swept AND a stop run fired there (pack §5).
        const swept = poolFired(p, runsAll, st);
        const y = Math.round(tr.pToY(p.price)) + 0.5;
        g.globalAlpha = swept ? 0.35 : 0.85;
        g.strokeStyle = '#d9dde6';
        g.lineWidth = 1.5;
        g.setLineDash([2, 3]);
        g.beginPath();
        g.moveTo(x0, y);
        g.lineTo(x1, y);
        g.stroke();
        g.setLineDash([]);
        g.fillStyle = '#ffffff';
        g.textAlign = 'right';
        g.textBaseline = p.kind === 'low' ? 'bottom' : 'top';
        g.fillText(p.kind === 'low' ? 'Low' : 'High', Math.min(right - 4, x1 - 4), y + (p.kind === 'low' ? -2 : 2));
      }
      g.globalAlpha = 1;
    }
    // Run markers: per bar and side, sized by √volume.
    if (S.showRuns && S.marker !== 'none') {
      const per = new Map<string, StopRun[]>();
      const st = bs.map((b) => b.start);
      for (const r of runsAll) {
        const i = barIndexOf(st, app.cfg.timeframeMs, r.startTs);
        if (i < tr.first - 1 || i > tr.last + 1 || i < 0) continue;
        const key = `${i}|${r.side}`;
        const a = per.get(key) ?? [];
        a.push(r);
        per.set(key, a);
      }
      for (const [key, rs] of per) {
        const [is, side] = key.split('|');
        const b = bs[Number(is)];
        const sell = side === 'SELL';
        const col = sell ? S.sellColor : S.buyColor;
        const vol = rs.reduce((a, r) => a + (S.units === 'stops' ? r.stopsCount : r.volume), 0);
        const h = Math.max(6, Math.min(18, Math.sqrt(vol))) * S.markerSize;
        const w = Math.max(6, Math.min(14, h * 0.8));
        const x = xOf(b.start);
        // Optional bold vertical line over the run's price range.
        if (S.vline)
          for (const r of rs) {
            g.strokeStyle = rgba(col, 0.9);
            g.lineWidth = 3;
            g.beginPath();
            g.moveTo(x, tr.pToY(r.high));
            g.lineTo(x, tr.pToY(r.low));
            g.stroke();
          }
        const yb = sell ? tr.pToY(b.low) + 4 : tr.pToY(b.high) - 4; // apex just off the bar
        const ye = sell ? yb + h : yb - h; // base
        g.save();
        if (S.glow) {
          g.shadowColor = col;
          g.shadowBlur = 8;
        }
        const grad = g.createLinearGradient(0, yb, 0, ye);
        grad.addColorStop(0, rgba(col, 0.95));
        grad.addColorStop(1, rgba(col, 0.35));
        g.fillStyle = grad;
        g.beginPath();
        if (S.marker === 'spike') {
          // A thin mountain: steep flanks curving into a wide base.
          g.moveTo(x - w, ye);
          g.quadraticCurveTo(x - w * 0.25, ye, x, yb);
          g.quadraticCurveTo(x + w * 0.25, ye, x + w, ye);
          g.closePath();
        } else if (S.marker === 'triangle') {
          g.moveTo(x, yb);
          g.lineTo(x + w * 0.6, ye);
          g.lineTo(x - w * 0.6, ye);
          g.closePath();
        } else {
          g.arc(x, (yb + ye) / 2, h / 2, 0, Math.PI * 2);
        }
        g.fill();
        g.restore();
        if (S.labels) {
          const txt = fmtStop(vol) + (rs.some((r) => r.est) ? '' : '');
          g.font = '700 9px ui-monospace, Menlo, Consolas, monospace';
          const tw = g.measureText(txt).width + 8;
          const lx = x + w * 0.6 + 3;
          const ly = sell ? ye - 6 : ye - 6;
          g.fillStyle = 'rgba(22,16,20,0.92)';
          g.fillRect(lx, ly, tw, 12);
          g.strokeStyle = col;
          g.lineWidth = 1;
          g.strokeRect(lx + 0.5, ly + 0.5, tw - 1, 11);
          g.fillStyle = '#ffffff';
          g.textAlign = 'left';
          g.textBaseline = 'middle';
          g.fillText(txt, lx + 4, ly + 6.5);
        }
        hits.push({ x, y: (yb + ye) / 2, r: Math.max(10, h), runs: rs });
      }
    }
    // The latest stop-hunt signal: entry / stop / target block (like a position tool).
    if (S.signal && !dirFlipped('stops-tracker')) {
      const s = hunts.at(-1);
      if (s && (s.result?.open || s.i >= bs.length - 30)) {
        const x0 = xOf(bs[s.i]?.start ?? 0);
        const x1 = Math.min(right, x0 + (tr.barW ?? 8) * 16);
        const yE = tr.pToY(s.entry);
        const yS = tr.pToY(s.stop);
        const yT = tr.pToY(s.target);
        g.fillStyle = 'rgba(46,125,50,0.55)';
        g.fillRect(x0, Math.min(yE, yT), x1 - x0, Math.abs(yT - yE));
        g.fillStyle = 'rgba(183,28,28,0.45)';
        g.fillRect(x0, Math.min(yE, yS), x1 - x0, Math.abs(yS - yE));
        g.strokeStyle = GOLD;
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(x0, Math.round(yE) + 0.5);
        g.lineTo(x1, Math.round(yE) + 0.5);
        g.stroke();
        tr.labels?.price({ price: s.entry, text: `Stop-hunt ${s.dir > 0 ? 'LONG' : 'SHORT'} ${tr.fmtPrice?.(s.entry) ?? fmtPx(s.entry)}`, color: GOLD, priority: 95 });
        tr.labels?.price({ price: s.stop, text: `SL ${tr.fmtPrice?.(s.stop) ?? fmtPx(s.stop)}`, color: '#ef5350', priority: 94 });
        tr.labels?.price({ price: s.target, text: `TP ${tr.fmtPrice?.(s.target) ?? fmtPx(s.target)} (${S.targetR}R)`, color: '#26a69a', priority: 94 });
      }
    }
    g.restore();
  };

  // ── Sub-chart: decaying stop pressure ──
  const prevPane = chart.lowerPane;
  const paneOn = () => S.enabled && !!app.fp;
  chart.lowerPane = {
    height: (H) => (paneOn() ? Math.round(Math.min(150, Math.max(80, H * 0.17))) : (prevPane?.height(H) ?? 0)),
    draw: (g, p) => {
      if (!paneOn()) return prevPane?.draw(g, p);
      compute();
      const H = p.bottom - p.top;
      g.fillStyle = '#1c1f26';
      g.fillRect(0, p.top, p.plotR, H);
      // Faint grid.
      g.strokeStyle = '#2a2e38';
      g.lineWidth = 1;
      g.beginPath();
      for (let k = 1; k < 4; k++) {
        const y = Math.round(p.top + (H * k) / 4) + 0.5;
        g.moveTo(0, y);
        g.lineTo(p.plotR, y);
      }
      const stepX = Math.max(60, p.barW * Math.ceil(80 / Math.max(1, p.barW)));
      for (let x = p.plotR - stepX; x > 0; x -= stepX) {
        g.moveTo(Math.round(x) + 0.5, p.top);
        g.lineTo(Math.round(x) + 0.5, p.bottom);
      }
      g.stroke();
      const n = acc.sell.length;
      let max = 0;
      for (let i = p.first; i <= p.last && i < n; i++) max = Math.max(max, acc.sell[i] ?? 0, acc.buy[i] ?? 0);
      const pad = 16;
      const zero = S.symmetric ? p.top + pad + (H - pad - 4) / 2 : p.bottom - 3;
      const span = S.symmetric ? (H - pad - 4) / 2 : H - pad - 6;
      const yOf = (v: number, neg: boolean) => (max > 0 ? zero - ((neg ? -v : v) / max) * span : zero);
      const xc = (i: number) => p.xLeft(i) + p.barW / 2;
      const k = S.accum === 'EXPONENTIAL' ? Math.pow(0.5, 1 / Math.max(1e-9, S.halfLife)) : 1;
      if (S.symmetric) {
        g.strokeStyle = '#3a3f4b';
        g.beginPath();
        g.moveTo(0, Math.round(zero) + 0.5);
        g.lineTo(p.plotR, Math.round(zero) + 0.5);
        g.stroke();
      }
      // Sell first, buy on top (0.85 alpha). Instant vertical jump on a run bar, decay in between.
      const series: Array<[number[], number[], string, boolean, number]> = [
        [acc.sell, raw.sell, S.sellColor, S.symmetric, 1],
        [acc.buy, raw.buy, S.buyColor, false, 0.85],
      ];
      if (max > 0)
        for (const [v, x, col, neg, alpha] of series) {
          const i0 = Math.max(0, p.first);
          const i1 = Math.min(n - 1, p.last);
          if (i1 < i0) continue;
          const path = new Path2D();
          path.moveTo(xc(i0), yOf(v[i0] ?? 0, neg));
          for (let i = i0 + 1; i <= i1; i++) {
            if ((x[i] ?? 0) > 0) path.lineTo(xc(i), yOf((v[i - 1] ?? 0) * k, neg));
            path.lineTo(xc(i), yOf(v[i] ?? 0, neg));
          }
          const area = new Path2D(path);
          area.lineTo(xc(i1), zero);
          area.lineTo(xc(i0), zero);
          area.closePath();
          g.save();
          g.globalAlpha = alpha;
          const peakY = neg ? zero + span : zero - span;
          const grad = g.createLinearGradient(0, peakY, 0, zero);
          grad.addColorStop(0, rgba(col, S.fillOpacity));
          grad.addColorStop(1, rgba(col, 0.05));
          g.fillStyle = grad;
          g.fill(area);
          g.strokeStyle = col;
          g.lineWidth = 2;
          if (S.glow) {
            g.shadowColor = col;
            g.shadowBlur = 6;
          }
          g.stroke(path);
          g.restore();
        }
      // Header: name, source badge, accumulation.
      g.font = '600 10px system-ui, sans-serif';
      g.textAlign = 'left';
      g.textBaseline = 'top';
      g.fillStyle = '#cfd5e1';
      const head = `Stops Tracker · ${S.accum === 'EXPONENTIAL' ? `exp ½-life ${S.halfLife}` : S.accum.toLowerCase().replace('_', ' ')} · ${S.units}`;
      g.fillText(head, 6, p.top + 3);
      const bw = g.measureText(head).width;
      const badge = mode === 'mbo' ? 'MBO' : 'EST';
      g.font = '700 9px system-ui, sans-serif';
      const bwid = g.measureText(badge).width + 8;
      g.strokeStyle = mode === 'mbo' ? '#3fe0d0' : GOLD;
      g.fillStyle = mode === 'mbo' ? '#3fe0d0' : GOLD;
      g.strokeRect(12 + bw + 0.5, p.top + 2.5, bwid, 11);
      g.fillText(badge, 16 + bw, p.top + 4);
      if (!(max > 0)) {
        g.fillStyle = '#8a90a0';
        g.font = '11px system-ui, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(mode === 'est' ? `Waiting for stop runs — estimated from trades: ${estText()}` : 'Waiting for stop runs in the MBO replay…', p.plotR / 2, p.top + H / 2 + 4);
      }
      // Crosshair: dashed line, circles and boxed values.
      const i = p.hover;
      if (i !== undefined && i >= 0 && i < n && max > 0) {
        const x = Math.round(xc(i)) + 0.5;
        g.strokeStyle = 'rgba(255,255,255,0.55)';
        g.setLineDash([3, 3]);
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(x, p.top);
        g.lineTo(x, p.bottom);
        g.stroke();
        g.setLineDash([]);
        const pts = [
          { v: acc.sell[i] ?? 0, col: S.sellColor, neg: S.symmetric },
          { v: acc.buy[i] ?? 0, col: S.buyColor, neg: false },
        ].map((q) => ({ ...q, y: yOf(q.v, q.neg) }));
        // Labels: keep apart vertically.
        const ly = pts.map((q) => q.y);
        if (Math.abs(ly[0] - ly[1]) < 16) {
          const mid = (ly[0] + ly[1]) / 2;
          const up = ly[0] <= ly[1] ? 0 : 1;
          ly[up] = mid - 8;
          ly[1 - up] = mid + 8;
        }
        g.font = '700 11px ui-monospace, Menlo, Consolas, monospace';
        pts.forEach((q, n2) => {
          g.fillStyle = '#1c1f26';
          g.strokeStyle = q.col;
          g.lineWidth = 1.5;
          g.beginPath();
          g.arc(x, q.y, 3.5, 0, Math.PI * 2);
          g.fill();
          g.stroke();
          const txt = fmtStop(q.v);
          const tw = g.measureText(txt).width + 10;
          const bx = x + 8 + tw > p.plotR ? x - 8 - tw : x + 8;
          const by = Math.max(p.top + 1, Math.min(p.bottom - 17, ly[n2] - 8));
          g.fillStyle = 'rgba(16,18,24,0.95)';
          g.fillRect(bx, by, tw, 16);
          g.strokeStyle = q.col;
          g.strokeRect(bx + 0.5, by + 0.5, tw - 1, 15);
          g.fillStyle = '#ffffff';
          g.textAlign = 'left';
          g.textBaseline = 'middle';
          g.fillText(txt, bx + 5, by + 8.5);
        });
      }
    },
  };

  // ── Hover tooltip over run markers ──
  const tip = document.createElement('div');
  tip.className = 'stk-tip';
  tip.hidden = true;
  document.body.append(tip);
  const canvas = chart.element;
  canvas.addEventListener('mousemove', (e) => {
    if (!S.enabled || !hits.length) {
      tip.hidden = true;
      return;
    }
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const h = hits.find((q) => Math.abs(q.x - x) <= q.r && Math.abs(q.y - y) <= q.r);
    if (!h) {
      tip.hidden = true;
      return;
    }
    tip.textContent = h.runs
      .map((run) => `Stop Run ${run.side}${run.est ? ' (EST)' : ''} · ${fmtStop(run.volume)} ${run.est ? 'size' : 'contracts'} · ${run.stopsCount} ${run.est ? 'prints' : 'stops'} · ${fmtPx(run.priceFrom)} – ${fmtPx(run.priceTo)} · ${fmtTime(run.startTs)}`)
      .join('\n');
    tip.style.borderColor = h.runs[0].side === 'SELL' ? S.sellColor : S.buyColor;
    tip.style.left = `${e.clientX + 14}px`;
    tip.style.top = `${e.clientY + 12}px`;
    tip.hidden = false;
  });
  canvas.addEventListener('mouseleave', () => (tip.hidden = true));

  // ── Legend + settings popup ──
  const leg = document.createElement('div');
  leg.className = 'indLegRow stk-leg';
  leg.hidden = true;
  const pop = document.createElement('div');
  pop.className = 'stk-pop';
  pop.hidden = true;
  const file = document.createElement('input');
  file.type = 'file';
  file.accept = '.dbn,.csv,.json,.jsonl,.txt';
  file.hidden = true;
  document.body.append(file);

  function renderLegend(): void {
    leg.hidden = !S.enabled;
    if (!S.enabled) return;
    const n = runsAll.length;
    const last = runsAll.at(-1);
    const badge = mode === 'mbo' ? '<span class="stk-b" style="color:#3fe0d0" title="Exact: stop orders classified from market-by-order data">MBO</span>' : `<span class="stk-b" style="color:${GOLD}" title="Estimated from trades (no MBO data): bursts that break a swing / prior-day level">EST</span>`;
    const g = gradeNow();
    const html = `<b>Stops Tracker</b>${badge}<span>${n} runs</span><span style="opacity:.8">${last ? `last ${last.side} ${fmtStop(last.volume)}` : ''}</span>${S.signal ? `<span class="stk-b" style="color:${GRADE_COL[g] ?? '#a8957d'}" title="Stop-hunt reversal signal, tested out of sample">${g === 'unproven' ? 'UNPROVEN' : esc(g)}</span>` : ''}<span data-stk="gear" title="Settings" style="cursor:pointer">⚙</span><span data-stk="off" title="Remove Stops Tracker" style="cursor:pointer;opacity:.7">×</span>`;
    if (leg.innerHTML !== html) leg.innerHTML = html;
  }

  const sel = (key: keyof Settings, vals: ReadonlyArray<readonly [string | number, string]>) =>
    `<select data-stk-k="${key}">${vals.map(([v, l]) => `<option value="${v}"${String(S[key]) === String(v) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
  const chk = (key: keyof Settings, label: string) => `<label>${label}<input type="checkbox" data-stk-k="${key}"${S[key] ? ' checked' : ''}></label>`;
  const num = (key: keyof Settings, label: string, step = 1, min = 0) => `<label>${label}<input type="number" step="${step}" min="${min}" data-stk-k="${key}" value="${S[key]}"></label>`;
  const col = (key: keyof Settings, label: string) => `<label>${label}<input type="color" data-stk-k="${key}" value="${S[key]}"></label>`;
  const testedText = () => {
    const t = tested();
    const tf = TF_LABEL[app.cfg.timeframeMs];
    if (!t) return `No test for this timeframe (tested: 1m, 5m, 15m on ${STUDY.markets?.join(', ')} over ${STUDY.days} days, estimated mode) — unproven.`;
    return `${tf}: ${t.test.n} out-of-sample trades · win ${pct(t.test.win)} · ${rr(t.test.avgR)} per trade after costs (t ${t.test.t ?? '—'}; before costs ${rr(t.test.grossR)}) · grade ${t.grade.toUpperCase()}`;
  };
  /** The estimated detector's thresholds in use (adapted to this feed's print rate). */
  function estText(): string {
    const e = est?.effective;
    if (!e) return `${S.estPrints} same-side prints in ${DEFAULT_EST.windowMs} ms breaking a swing / prior-day level`;
    if (e.learning) return `learning this feed's print rate (${S.estPrints} prints in ${e.windowMs} ms until then)`;
    return `${e.minPrints}+ same-side prints within ${e.windowMs} ms over 3+ prices, breaking a swing / prior-day level (adapted to this feed: median ${e.medianGapMs} ms between prints)`;
  }
  const detText = () => {
    const tf = TF_LABEL[app.cfg.timeframeMs] ?? '5m';
    const d = STUDY.detection?.[tf];
    if (!d) return '';
    const rows = Object.entries(d).map(([s, x]) => `${s} ${x.perDay}/day (5 min later: ${x.continued5} continued, ${x.reversed5} reversed)`);
    return `Estimated runs on ${tf}: ${rows.join(' · ')}.`;
  };
  const renderPop = () => {
    pop.innerHTML = `<h4>Stops Tracker <button class="stk-x" data-stk="close" title="Close">×</button></h4>
      <div class="stk-sec">Data</div>
      <label>Source ${sel('source', [['auto', 'MBO when replaying a file, else estimated'], ['est', 'Always estimated (trades)']])}</label>
      <div class="stk-note">Now: <b>${mode === 'mbo' ? 'MBO — exact stop classification' : 'EST — estimated from trades'}</b>. Exact stops need market-by-order data (CME MBO via Databento). Load a Databento <code>mbo</code> file (.dbn uncompressed, .csv or .json) to replay it through the chart:</div>
      <button class="stk-btn" data-stk="load">Load MBO file…</button>
      ${num('chainMs', 'Chain window (ms, MBO)', 1, 0)}${num('estPrints', 'EST: max prints needed (busy feeds)', 1, 3)}<div class="stk-note">EST now: ${esc(estText())}</div>
      <div class="stk-sec">Stop runs</div>
      ${chk('showRuns', 'Show stop runs')}${num('minVolume', 'Min volume (MBO, contracts)', 1, 0)}${num('estMinVolume', 'Min volume (EST)', 0.01, 0)}${num('maxWindowMs', 'Max window (ms, MBO)', 10, 1)}${num('minRangeTicks', 'Min range (ticks)', 1, 0)}${num('maxRangeTicks', 'Max range (ticks, MBO)', 1, 1)}${num('minStops', 'Min stops count (MBO)', 1, 1)}${num('maxStops', 'Max stops count (0 = none)', 1, 0)}${chk('onlyMulti', 'Only multi-level runs (MBO)')}
      <div class="stk-sec">Sub-chart</div>
      <label>Accumulate as ${sel('accum', [['EXPONENTIAL', 'Exponential (half-life)'], ['SUM', 'Sum'], ['RESET', 'Reset every N bars'], ['SLIDING', 'Sliding N bars'], ['SAME_SIDE_SUM', 'Same-side sum']])}</label>
      ${num('halfLife', 'Half-life (bars)', 0.5, 0.5)}${num('period', 'N bars (reset / sliding)', 1, 1)}
      <label>Units ${sel('units', [['contracts', 'Contracts (volume)'], ['stops', 'Number of stops']])}</label>
      ${chk('symmetric', 'Symmetric (sell stops below zero)')}${col('sellColor', 'Sell stops colour')}${col('buyColor', 'Buy stops colour')}${chk('glow', 'Glow')}${num('fillOpacity', 'Fill opacity', 0.05, 0.05)}
      <div class="stk-sec">Chart markers</div>
      <label>Highlight ${sel('marker', [['spike', 'Spike'], ['triangle', 'Triangle'], ['bubble', 'Bubble'], ['none', 'None']])}</label>
      ${num('markerSize', 'Size', 0.25, 0.5)}${chk('labels', 'Labels')}${chk('vline', 'Vertical line over the run range')}
      <div class="stk-sec">Stop pools</div>
      ${chk('pools', 'Show swing High / Low (where stops rest)')}<label>Pivot length ${sel('pivot', [[3, '3 bars'], [5, '5 bars'], [8, '8 bars']])}</label>
      <div class="stk-sec">Signal — stop-hunt reversal</div>
      ${chk('signal', 'Show the stop-hunt reversal signal')}<label>Target ${sel('targetR', [[1.5, '1.5 R'], [2, '2 R']])}</label>${perfPanelSettingsHtml('stops-tracker')}
      <div class="stk-note">${esc(testedText())}</div>
      <div class="stk-sec">Alerts</div>
      ${chk('alertRuns', 'New stop run (once per run)')}${chk('alertHunt', 'Stop-hunt reversal')}
      <div class="stk-note">${esc(detText())}</div>
      <div class="stk-note"><b>Note:</b> ${esc(LIMITATION)} EST runs are an estimate from trade bursts at stop levels, not confirmed stop orders. Grades: <b>A+</b> positive after costs, t ≥ 2, ≥ 30 unseen trades, both halves positive · <b>A</b> positive, t ≥ 1 · <b>B</b> positive but weak · <b>UNPROVEN</b> not positive after costs. Paper trade first; not financial advice.</div>`;
  };
  leg.addEventListener('click', (e) => {
    const k = (e.target as HTMLElement).dataset.stk;
    if (k === 'off') setEnabled(false);
    else if (k === 'gear') {
      renderPop();
      pop.hidden = !pop.hidden;
    }
  });
  pop.addEventListener('click', (e) => {
    const k = (e.target as HTMLElement).dataset.stk;
    if (k === 'close') pop.hidden = true;
    else if (k === 'load') file.click();
  });
  pop.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.stkK as keyof Settings | undefined;
    if (!k) return;
    const cur = S[k];
    const v = el.type === 'checkbox' ? el.checked : typeof cur === 'number' ? Number(el.value) : el.value;
    if (typeof v === 'number' && !Number.isFinite(v)) return;
    S = { ...S, [k]: v } as Settings;
    save();
    sig = '';
    compute();
    renderPop();
    app.dirty = true;
  });
  file.addEventListener('change', async () => {
    const f = file.files?.[0];
    file.value = '';
    if (!f) return;
    try {
      const mf = parseMboFile(new Uint8Array(await f.arrayBuffer()));
      const trades = mf.events.filter((e) => e.action === 'T' && e.price > 0);
      if (!trades.length) throw new Error(`no trades in ${f.name} (${mf.events.length} events, ${mf.skipped} skipped)`);
      // Row size: the smallest price step seen.
      let step = Infinity;
      for (let i = 1; i < Math.min(trades.length, 50_000); i++) {
        const d = Math.abs(trades[i].price - trades[i - 1].price);
        if (d > 1e-12) step = Math.min(step, d);
      }
      const row = Number.isFinite(step) ? +step.toPrecision(6) : 0.25;
      const noIds = trades.filter((e) => !e.orderId || e.orderId === '0').length;
      app.pushEvent({ ts: Date.now(), level: 'info', text: `MBO file ${f.name}: ${mf.format.toUpperCase()} · ${mf.instrument || 'one instrument'}${mf.instruments > 1 ? ` (busiest of ${mf.instruments})` : ''} · ${mf.events.length.toLocaleString()} events · ${trades.length.toLocaleString()} trades${noIds ? ` · ${noIds.toLocaleString()} trades without an order id (not classifiable)` : ''}` });
      if (!ctx.startFeed) throw new Error('replay is not available here');
      S.source = 'auto';
      if (!S.enabled) setEnabled(true);
      save();
      ctx.startFeed(new MboReplayFeed(mf.events, mf.instrument || f.name, row, 60));
      pop.hidden = true;
    } catch (err) {
      alert(`Stops Tracker — could not load the MBO file:\n${String((err as Error)?.message ?? err)}`);
    }
  });
  const place = () => {
    const ml = document.querySelector<HTMLElement>('.indMainLegend');
    if (!ml) return;
    if (leg.parentElement !== ml) ml.append(leg);
    const host = ml.parentElement;
    if (host && pop.parentElement !== host) host.append(pop);
  };
  new MutationObserver(place).observe(document.body, { childList: true, subtree: true });
  place();

  // ── Ribbon button (Indicators & Strategies → Flow & structure) + Indicators search entry ──
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.title = 'Stops Tracker — triggered stop orders (MBO, or estimated from trades), decaying stop-pressure sub-chart, run markers, stop pools and an optional stop-hunt reversal signal';
  btn.innerHTML = '<span>🎯</span>Stops Tracker';
  btn.addEventListener('click', () => setEnabled(!S.enabled));
  const gear = document.createElement('button');
  gear.className = 'mps-gear';
  gear.textContent = '⚙';
  gear.title = 'Stops Tracker settings';
  gear.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!S.enabled) setEnabled(true);
    renderPop();
    pop.hidden = false;
  });
  const wrap = document.createElement('span');
  wrap.className = 'mps-item';
  wrap.append(btn, gear);
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Flow & structure');
  (group?.querySelector<HTMLElement>('.rrow') ?? group)?.prepend(wrap);
  registerIndicatorLauncher({
    id: 'stops-tracker',
    name: 'Stops Tracker',
    category: 'Order flow',
    placement: 'pane',
    keywords: 'stops stop run hunt mbo l3 market by order databento bookmap atas icebergs',
    doc: `Triggered stop orders grouped into stop runs, with a decaying pink / teal stop-pressure sub-chart and markers on the chart. ${LIMITATION}`,
    open: () => setEnabled(true),
  });

  function setEnabled(on: boolean): void {
    S.enabled = on;
    btn.classList.toggle('active', on);
    if (!on) {
      pop.hidden = true;
      tip.hidden = true;
    }
    save();
    sig = '';
    if (on) compute();
    renderLegend();
    app.dirty = true;
  }
  btn.classList.toggle('active', S.enabled);
  renderLegend();
  // Performance panel over the stop-hunt reversal signals on this chart (shared; × hides it, the title folds it).
  registerPerfPanel('stops-tracker', { label: 'Stops Tracker', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    if (!S.enabled || !S.signal || tr.priceBased) return;
    const closed = hunts.flatMap((h) => (h.result && !h.result.open ? [{ dir: h.dir, r: h.result.r }] : []));
    drawPerfPanel(g, tr, 'stops-tracker', 'STOP-HUNT SIGNAL', perfStats(closed), { dir: { bars: app.fp?.bars, t: app.fp?.bars ?? [], trades: () => hunts.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.result && !x.result.open ? x.i + x.result.bars : undefined)) }, visible: () => S.enabled && S.signal });
  };
  registerChartLayer('stops-tracker', { label: 'Stops Tracker', isOn: () => S.enabled, off: () => setEnabled(false) });
  return { setEnabled };
}
