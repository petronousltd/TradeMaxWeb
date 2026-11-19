/**
 * Indicators → Institutional ▾ → "💧 Liquidity Map" (engine: src/indicators/liquidityMap.ts):
 *  - on the chart: untaken liquidity pools — buy-side (BSL, stops above highs, orange) and sell-side (SSL, below
 *    lows, cyan); thicker = stronger (equal highs / lows, prior day / week levels); recent sweeps as ×;
 *    resting-order walls from the order book (feeds with depth: time-weighted size, persistent walls only) as bands
 *    at the right edge; recent liquidation clusters (crypto) as dots; and the next draw on liquidity: an arrow to
 *    the pool above or below with the probability it is reached first.
 *  - the "💧 Liquidity Map panel" window: the nearest pools each side with distance and probability, and the tested
 *    record for this asset class (scripts/liquidityStudy.ts → liquidityDraw.json).
 *
 * The probability is shown next to the distance-only (random walk) number on purpose: in the study the nearer pool
 * was reached first ~69–71 % of the time, and pool strength / trend / sweeps added < 1 point. Liquidity location
 * tells you where targets and stop runs sit; it does not give a directional edge by itself.
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountLiquidityMap({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ExpBar } from '../indicators/expansion';
import { baselineProbability, bookPools, DEFAULT_LIQ_PARAMS, drawProbability, DrawModel, LiquidityEngine, liquidationClusters, Pool } from '../indicators/liquidityMap';
import study from '../indicators/liquidityDraw.json';
import { categoryOf } from '../setups/quantStudy';
import { AWAY_BARS, Behaviour, EndedPlan, latestExpansion, measureBehaviour, NextAction, planHistory, rate, suggestNextAction, verdict, VsChance } from '../indicators/liquidityBehaviour';
import { DEFAULT_PLAN_OPTS } from '../indicators/liquidityPlan';
import { localTime } from '../core/session';
import { analyzeTf, resampleBars } from '../indicators/mtf';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';

const STORAGE_KEY = 'trademax.liquidityMap.v1';

interface Settings {
  on: boolean;
  pools: boolean;
  book: boolean;
  liq: boolean;
  draw: boolean;
  sweeps: boolean;
  perSide: number;
  swingLen: number;
  bookMinutes: number;
}
const DEFAULTS: Settings = { on: false, pools: true, book: true, liq: true, draw: true, sweeps: true, perSide: 6, swingLen: 3, bookMinutes: 30 };

interface ClassRecord {
  model: DrawModel;
  beatsDistance: boolean;
  test: { samples: number; hit: number; baseHit: number; confCalls: number; confHit: number };
  after?: { bars: number; sweeps: number; sweepReverseShare: number; breaks: number; breakReverseShare: number };
}
const STUDY = study as unknown as { classes: Record<string, ClassRecord>; horizon: number };

/** Short words for why a plan ended (the simulator's reasons). */
function endedWords(p: EndedPlan, fmt: (x: number) => string): { outcome: string; why: string; good: boolean } {
  const opp = p.opp ? `${p.opp.side === 'buy' ? 'BSL' : 'SSL'} ${fmt(p.opp.price)}` : 'the opposing pool';
  const r = p.reason ?? '';
  if (p.state === 'won') return { outcome: 'WON', why: `target ${fmt(p.target)} reached${p.r !== undefined ? ` (+${p.r.toFixed(1)} R)` : ''}`, good: true };
  if (p.state === 'lost') return { outcome: 'LOST', why: 'stop hit (−1 R)', good: false };
  if (p.state === 'timeout') return { outcome: 'CLOSED', why: `still open after ${DEFAULT_PLAN_OPTS.maxHold} candles`, good: (p.r ?? 0) > 0 };
  if (r === 'no opposing sweep in time') return { outcome: 'EXPIRED', why: `no sweep of ${opp} within ${DEFAULT_PLAN_OPTS.armBars} candles`, good: false };
  if (r === 'target reached before the opposing sweep') return { outcome: 'CANCELLED', why: `target ${fmt(p.target)} reached before any sweep — the move came without an entry`, good: false };
  if (r.startsWith('opposing pool broken')) return { outcome: 'CANCELLED', why: `a candle closed ${p.dir > 0 ? 'below' : 'above'} ${opp}: the pool broke`, good: false };
  if (r === 'no room to the target') return { outcome: 'CANCELLED', why: 'the sweep closed beyond the target: no room left', good: false };
  return { outcome: p.state.toUpperCase(), why: r || p.state, good: false };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** This market's behaviour as two small SVG charts: observed vs chance bars, and "back where it came from" over time. */
function behaviourCharts(b: Behaviour): string {
  const rows: Array<[string, VsChance]> = [
    ['Nearer pool first', b.toward],
    ['Sweep → same side next', b.sweep],
    ['Break → same side next', b.break],
  ];
  const W = 340;
  const X0 = 178;
  const x = (v: number) => X0 + (v / 100) * (W - X0 - 6);
  const bars = rows
    .map(([label, v], i) => {
      const r = rate(v);
      const y = 8 + i * 30;
      const vd = verdict(v);
      const tag = vd === 'continues' ? 'above chance' : vd === 'reverses' ? 'below chance' : vd === 'chance' ? '≈ chance' : 'too few';
      const col = vd === 'continues' ? '#26a69a' : vd === 'reverses' ? '#ef5350' : '#90a4ae';
      if (!Number.isFinite(r.obs)) return `<text x="0" y="${y + 12}" fill="#9e9e9e" font-size="11">${label}: no cases yet</text>`;
      return `<text x="0" y="${y + 9}" fill="#eadfce" font-size="10.5">${label}</text>
<text x="0" y="${y + 21}" fill="${col}" font-size="10">${(r.obs * 100).toFixed(0)}% vs ${(r.chance * 100).toFixed(0)}% · n ${v.n} · ${tag}</text>
<rect x="${X0}" y="${y + 2}" width="${x(r.obs * 100) - X0}" height="9" fill="${col}" rx="2"/>
<rect x="${X0}" y="${y + 13}" width="${x(r.chance * 100) - X0}" height="5" fill="#7d6b57" rx="1"/>`;
    })
    .join('');
  const pts = (a: { away: number[]; awayN: number[] }) =>
    AWAY_BARS.map((_, k) => (a.awayN[k] ? (a.away[k] / a.awayN[k]) * 100 : NaN))
      .map((v, k) => (Number.isFinite(v) ? `${30 + k * 95},${8 + (70 - Math.max(30, Math.min(70, v))) * 2.2}` : ''))
      .filter(Boolean)
      .join(' ');
  const y50 = 8 + 20 * 2.2;
  return `<svg viewBox="0 0 ${W} 98" width="100%" style="max-width:${W}px;display:block;margin:2px 0 6px" role="img" aria-label="This market's rates vs chance">
${bars}
<text x="${X0}" y="96" fill="#a8957d" font-size="9">bar = this market · thin = chance</text>
</svg>
<svg viewBox="0 0 340 110" width="100%" style="max-width:340px;display:block;margin:0 0 4px" role="img" aria-label="Share back on the side it came from after 5 to 50 bars">
<line x1="25" x2="320" y1="${y50}" y2="${y50}" stroke="#a8957d" stroke-dasharray="4 3"/>
<text x="322" y="${y50 + 3}" fill="#a8957d" font-size="9">50%</text>
<polyline points="${pts(b.sweep)}" fill="none" stroke="#ffb74d" stroke-width="2"/>
<polyline points="${pts(b.break)}" fill="none" stroke="#4dd0e1" stroke-width="2" stroke-dasharray="2 3"/>
${AWAY_BARS.map((h, k) => `<text x="${30 + k * 95}" y="106" fill="#a8957d" font-size="9" text-anchor="middle">${h} bars</text>`).join('')}
<text x="25" y="8" fill="#ffb74d" font-size="9.5">after sweeps (${b.sweep.n})</text><text x="140" y="8" fill="#4dd0e1" font-size="9.5">after breaks (${b.break.n})</text>
</svg>
<p class="mu" style="margin-top:0">Lines: share back on the side it came from (moved away from the taken level), 30–70 % scale. A rate is called above / below chance only with ≥ 30 cases and ≥ 2 standard errors.</p>`;
}

const KIND: Record<Pool['kind'], string> = { swing: 'swing', equal: 'EQ', pdh: 'PDH', pdl: 'PDL', pwh: 'PWH', pwl: 'PWL' };

export function mountLiquidityMap(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  let s: Settings = { ...DEFAULTS };
  try {
    s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') };
  } catch {
    /* defaults */
  }
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    } catch {
      /* storage unavailable */
    }
  };

  // The engine's defaults (editable in Indicators → Indicator settings) with the window's swing length.
  const newEngine = () => new LiquidityEngine({ ...DEFAULT_LIQ_PARAMS, swingLen: s.swingLen });
  let engine = newEngine();
  let sig = '';
  const cls = () => {
    const f = app.feed;
    const c = f ? categoryOf(f.feedKind ?? '', f.symbol) : undefined;
    return c && STUDY.classes[c] ? { name: c, rec: STUDY.classes[c] } : undefined;
  };

  const rebuild = () => {
    const closed = (app.fp?.bars ?? []).slice(0, -1);
    const last = closed[closed.length - 1];
    const next = `${closed.length}|${last?.start}|${last?.close}|${s.swingLen}`;
    if (next === sig) return;
    sig = next;
    engine = newEngine();
    for (const b of closed.slice(-3000)) engine.push({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume } satisfies ExpBar);
    app.dirty = true;
  };
  const timer = setInterval(() => {
    if (s.on) rebuild();
  }, 500);

  const nextDraw = () => {
    const f = engine.drawFeatures();
    if (!f) return undefined;
    const c = cls();
    return { f, p: drawProbability(f, c?.rec.model), base: baselineProbability(f), cls: c };
  };

  // ── This market's own behaviour (up to ~3000 candles of the chart's market + timeframe) ──
  let beh: { key: string; b: Behaviour; source: string; htf: number; at: number } | undefined;
  let behBusy = false;
  const behKey = () => `${app.feed?.feedKind}|${app.feed?.symbol}|${app.cfg.timeframeMs}`;
  async function loadBehaviour(): Promise<void> {
    const feed = app.feed;
    const key = behKey();
    // Re-measured every 10 minutes so new candles count.
    if (!feed || !app.grid || behBusy || (beh?.key === key && Date.now() - beh.at < 600_000)) return;
    behBusy = true;
    try {
      let bars: ExpBar[] = [];
      let source = 'chart candles';
      if (hasHistory(feed)) {
        try {
          bars = (await fetchHistoryBars(feed, app.cfg.timeframeMs, app.grid, 3000)).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
          source = 'venue history';
        } catch {
          bars = [];
        }
      }
      if (bars.length < engine.bars.length) {
        bars = engine.bars.slice();
        source = 'chart candles';
      }
      const now = Date.now();
      bars = bars.filter((b) => b.t + app.cfg.timeframeMs <= now);
      if (behKey() !== key) return;
      await new Promise((r) => setTimeout(r, 0));
      const b = measureBehaviour(bars);
      const h = analyzeTf('HTF', resampleBars(bars, app.cfg.timeframeMs * 12).slice(-200));
      beh = { key, b, source, htf: h ? (h.trend === 'up' ? 1 : h.trend === 'down' ? -1 : 0) : 0, at: Date.now() };
      render();
    } finally {
      behBusy = false;
    }
  }
  let actionCache: { sig: string; a: NextAction; ended?: EndedPlan } | undefined;
  /** The last plan that ended recently (shown on the chart and the card with why it ended). */
  const lastEnded = (): EndedPlan | undefined => (nextAction(), actionCache?.ended);
  /** HH:MM in the chart's time zone (the time axis clock). */
  const hhmm = (ts: number) => {
    const m = localTime(ts, app.cfg.strategy.tz).minutes;
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  };
  const nextAction = (): NextAction | undefined => {
    const price = app.lastTrade?.price ?? engine.bars[engine.bars.length - 1]?.c;
    if (price === undefined || !(engine.atr > 0)) {
      actionCache = undefined;
      return undefined;
    }
    const sig2 = `${sig}|${beh?.key}|${Math.round(price / (engine.atr * 0.05))}`;
    if (actionCache?.sig === sig2) return actionCache.a;
    const d = nextDraw();
    const dp = Math.min(8, Math.max(2, Math.ceil(-Math.log10(app.grid.rowSize) - 1e-9)));
    const b = beh?.key === behKey() ? beh.b : undefined;
    const f = app.feed;
    const hist = b ? planHistory(engine.bars, b) : {};
    const a = suggestNextAction({
      engine,
      price,
      behaviour: b,
      pUp: d?.p,
      features: d?.f,
      pBig: latestExpansion(engine.bars),
      htf: beh?.htf,
      fmt: (p) => p.toFixed(dp),
      plan: hist.live,
      cat: f ? categoryOf(f.feedKind ?? '', f.symbol) : undefined,
    });
    actionCache = { sig: sig2, a, ended: hist.ended };
    return a;
  };

  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    if (!s.on || !app.grid) return;
    try {
      const top = tr.priceTop ?? 0;
      const bottom = tr.priceBottom;
      const right = tr.plotRight;
      const inView = (p: number) => {
        const y = tr.pToY(p);
        return y >= top && y <= bottom;
      };
      const price = app.lastTrade?.price ?? engine.bars[engine.bars.length - 1]?.c;
      g.save();
      if (s.pools && price !== undefined) {
        const above = engine.pools.filter((p) => p.side === 'buy' && p.price > price).sort((a, b) => a.price - b.price).slice(0, s.perSide);
        const below = engine.pools.filter((p) => p.side === 'sell' && p.price < price).sort((a, b) => b.price - a.price).slice(0, s.perSide);
        for (const p of [...above, ...below]) {
          if (!inView(p.price)) continue;
          const y = Math.round(tr.pToY(p.price)) + 0.5;
          const x0 = Math.max(0, tr.tsToX(p.born));
          const col = p.side === 'buy' ? '255,112,67' : '38,198,218';
          g.strokeStyle = `rgba(${col},${Math.min(0.95, 0.45 + 0.12 * p.strength)})`;
          g.lineWidth = Math.min(4, 1 + 0.5 * (p.strength - 1));
          g.setLineDash(p.kind === 'swing' ? [4, 3] : []);
          g.beginPath();
          g.moveTo(x0, y);
          g.lineTo(right, y);
          g.stroke();
          const label = `${p.side === 'buy' ? 'BSL' : 'SSL'}${p.kind !== 'swing' ? ` ${KIND[p.kind]}` : ''}${p.touches > 1 ? ` ×${p.touches}` : ''}`;
          if (tr.labels) tr.labels.price({ price: p.price, text: label, color: `rgb(${col})`, priority: 40 + p.strength });
          else {
            g.fillStyle = `rgb(${col})`;
            g.font = '10px system-ui, sans-serif';
            g.fillText(label, right - 70, y - 3);
          }
        }
        g.setLineDash([]);
      }
      if (s.sweeps)
        for (const w of engine.sweeps.slice(-15)) {
          if (!inView(w.pool.price)) continue;
          const x = tr.tsToX(w.t);
          const y = tr.pToY(w.pool.price);
          g.strokeStyle = w.how === 'sweep' ? '#ffd54f' : '#9e9e9e';
          g.lineWidth = 1.5;
          g.beginPath();
          g.moveTo(x - 4, y - 4);
          g.lineTo(x + 4, y + 4);
          g.moveTo(x + 4, y - 4);
          g.lineTo(x - 4, y + 4);
          g.stroke();
        }
      if (s.book && app.feed?.hasDepth && app.heatmap) {
        const now = app.heatmap.columns[app.heatmap.columns.length - 1]?.ts ?? 0;
        const rs = app.grid.rowSize;
        for (const z of bookPools(app.heatmap.columns, rs, now - s.bookMinutes * 60_000)) {
          const y0 = tr.pToY(z.hi + rs / 2);
          const y1 = tr.pToY(z.lo - rs / 2);
          if (Math.max(y0, y1) < top || Math.min(y0, y1) > bottom) continue;
          const a = Math.min(0.55, 0.12 + 0.04 * z.score);
          g.fillStyle = z.side === 'bid' ? `rgba(30,136,229,${a})` : `rgba(239,83,80,${a})`;
          const w = Math.min(90, 20 + 6 * z.score);
          g.fillRect(right - w, Math.min(y0, y1), w, Math.max(2, Math.abs(y1 - y0)));
        }
      }
      if (s.liq && app.liquidations.length && engine.atr > 0) {
        const since = (app.lastTrade?.ts ?? Date.now()) - 6 * 3_600_000;
        for (const c of liquidationClusters(app.liquidations, since, engine.atr * 0.25)) {
          if (!inView(c.price)) continue;
          g.fillStyle = c.liquidated === 'longs' ? 'rgba(239,83,80,0.85)' : 'rgba(38,166,154,0.85)';
          g.beginPath();
          g.arc(right - 100, tr.pToY(c.price), Math.min(9, 3 + Math.log10(Math.max(10, c.usd)) - 1), 0, Math.PI * 2);
          g.fill();
        }
      }
      // Next-action plan levels (only when the market's own history supports a trade idea): an armed plan shows the
      // opposing pool whose sweep triggers the entry and the target; an open plan shows entry / stop / target.
      const act = bodies.size ? nextAction() : undefined;
      const side = act?.dir === 1 ? 'long' : 'short';
      const levels: ReadonlyArray<readonly [number | undefined, string, string]> =
        act?.stage === 'armed'
          ? [
              [act.opp, `Armed ${side}: wait for a sweep here`, '#ffb74d'],
              [act.target, 'Plan target', '#26a69a'],
            ]
          : act?.kind === 'plan'
            ? [
                [act.entry, `Plan entry${act.rr ? ` · R:R ${act.rr.toFixed(1)}` : ''}`, '#b0bec5'],
                [act.stop, 'Plan stop', '#ef5350'],
                [act.target, 'Plan target', '#26a69a'],
              ]
            : [];
      const tfMs = app.cfg.timeframeMs;
      const xOf = (t: number) => Math.max(0, Math.min(right, tr.tsToX(t) + (tr.barW ?? 0) / 2));
      if (levels.length)
        for (const [p, label, col] of levels) {
          if (p === undefined || !inView(p)) continue;
          const y = Math.round(tr.pToY(p)) + 0.5;
          // The armed level spans the window it is live for: from the event to its expiry candle.
          const armedLine = act?.stage === 'armed' && p === act.opp && act.armedAt !== undefined;
          const x0 = armedLine ? xOf(act.armedAt!) : right * 0.6;
          const x1 = armedLine ? xOf(act.armedAt! + DEFAULT_PLAN_OPTS.armBars * tfMs) : right;
          g.strokeStyle = col;
          g.lineWidth = 1.5;
          g.setLineDash([2, 3]);
          g.beginPath();
          g.moveTo(x0, y);
          g.lineTo(Math.max(x0 + 4, x1), y);
          g.stroke();
          g.setLineDash([]);
          const text = armedLine && act.left !== undefined ? `${label} · expires in ${act.left} candle${act.left === 1 ? '' : 's'}` : label;
          if (tr.labels) tr.labels.price({ price: p, text, color: col, priority: 95 });
        }
      // The last setup that ended: its level from where it armed to where it ended, with ✕ / ✓ and why.
      const ended = bodies.size ? lastEnded() : undefined;
      const endLevel = ended ? (ended.entry ?? ended.opp?.price) : undefined;
      if (ended && endLevel !== undefined && inView(endLevel)) {
        const dpE = Math.min(8, Math.max(2, Math.ceil(-Math.log10(app.grid.rowSize) - 1e-9)));
        const w = endedWords(ended, (x) => x.toFixed(dpE));
        const y = Math.round(tr.pToY(endLevel)) + 0.5;
        const x0 = xOf(ended.eventT);
        const x1 = xOf(ended.endT);
        const col = w.good ? '#26a69a' : '#9e9e9e';
        g.strokeStyle = col;
        g.lineWidth = 1.5;
        g.setLineDash([2, 3]);
        g.beginPath();
        g.moveTo(x0, y);
        g.lineTo(Math.max(x0 + 4, x1), y);
        g.stroke();
        g.setLineDash([]);
        g.font = '700 12px system-ui, sans-serif';
        g.fillStyle = w.good ? '#26a69a' : '#ef5350';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(w.good ? '✓' : '✕', x1, y);
        const leftward = x1 > right - 300;
        g.font = '600 10px system-ui, sans-serif';
        g.textAlign = leftward ? 'right' : 'left';
        g.fillStyle = '#eadfce';
        const side = ended.dir > 0 ? 'long' : 'short';
        g.fillText(`${ended.entryIdx !== undefined ? 'Plan' : 'Armed'} ${side} ${w.outcome.toLowerCase()} ${hhmm(ended.endT + tfMs)}: ${w.why}`, x1 + (leftward ? -10 : 10), y - 10);
        g.textAlign = 'left';
        g.textBaseline = 'alphabetic';
      }
      const d = s.draw ? nextDraw() : undefined;
      if (d && price !== undefined) {
        const up = d.p >= 0.5;
        const target = up ? d.f.above.price : d.f.below.price;
        const x = right - 40;
        const y0 = tr.pToY(price);
        const y1 = Math.max(top + 4, Math.min(bottom - 4, tr.pToY(target)));
        const color = up ? '#ff7043' : '#26c6da';
        g.strokeStyle = color;
        g.fillStyle = color;
        g.lineWidth = 2;
        g.setLineDash([6, 4]);
        g.beginPath();
        g.moveTo(x, y0);
        g.lineTo(x, y1);
        g.stroke();
        g.setLineDash([]);
        g.beginPath();
        g.moveTo(x, y1);
        g.lineTo(x - 5, y1 + (up ? 9 : -9));
        g.lineTo(x + 5, y1 + (up ? 9 : -9));
        g.closePath();
        g.fill();
        const prob = up ? d.p : 1 - d.p;
        const base = up ? d.base : 1 - d.base;
        const text = `${up ? '↑ BSL' : '↓ SSL'} first ${(prob * 100).toFixed(0)}% (distance alone ${(base * 100).toFixed(0)}%)`;
        if (tr.labels) tr.labels.text({ x: x - 8, y: (y0 + y1) / 2, text, color, align: 'right', baseline: 'middle', bg: true, priority: 90 });
        else {
          g.font = '11px system-ui, sans-serif';
          g.textAlign = 'right';
          g.fillText(text, x - 8, (y0 + y1) / 2);
        }
      }
      g.restore();
    } catch (e) {
      console.error('[liquidity map]', e);
    }
  };

  // ── Panel window ──
  const bodies = new Set<HTMLElement>();
  const html = (): string => {
    if (!s.on) return `<div class="llw"><p class="mu">Liquidity Map is off — tick “💧 Liquidity Map” in Indicators → Institutional.</p></div>`;
    const price = app.lastTrade?.price ?? engine.bars[engine.bars.length - 1]?.c;
    if (price === undefined || !(engine.atr > 0)) return `<div class="llw"><p class="mu">Waiting for bars…</p></div>`;
    const dp = Math.min(8, Math.max(2, Math.ceil(-Math.log10(app.grid.rowSize) - 1e-9)));
    const d = nextDraw();
    const c = cls();
    const row = (p: Pool) =>
      `<tr><td>${p.side === 'buy' ? 'BSL' : 'SSL'} ${KIND[p.kind]}${p.touches > 1 ? ` ×${p.touches}` : ''}</td><td class="v">${p.price.toFixed(dp)}</td><td class="v">${(Math.abs(p.price - price) / engine.atr).toFixed(1)} ATR</td><td class="v">${p.strength}</td></tr>`;
    const above = engine.pools.filter((p) => p.side === 'buy' && p.price > price).sort((a, b) => a.price - b.price).slice(0, 5);
    const below = engine.pools.filter((p) => p.side === 'sell' && p.price < price).sort((a, b) => b.price - a.price).slice(0, 5);
    const rec = c?.rec;
    const lbl: Record<string, string> = { pools: 'Pools', sweeps: 'Sweeps', book: 'Book walls', liq: 'Liquidations', draw: 'Next draw' };
    void loadBehaviour();
    const act = nextAction();
    const B = beh?.key === behKey() ? beh : undefined;
    const tfLabel = (() => {
      const m = app.cfg.timeframeMs / 60_000;
      return m >= 1440 ? `${m / 1440}D` : m >= 60 ? `${m / 60}h` : `${m}m`;
    })();
    const actColor = act?.kind === 'plan' ? '#26a69a' : act?.kind === 'watch' ? '#ffb74d' : '#90a4ae';
    return `<div class="llw">
${
  act
    ? `<div style="border:1px solid ${actColor};border-radius:6px;padding:6px 8px;margin:4px 0 8px">
<div style="font-weight:600;color:${actColor}">${act.kind === 'plan' ? 'PLAN' : act.stage === 'armed' ? 'ARMED' : act.kind === 'watch' ? 'WATCH' : 'WAIT'} · ${esc(act.headline)}</div>
<ul style="margin:4px 0 0 16px;padding:0">${act.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
${act.kind === 'plan' ? `<div class="mu" style="margin-top:4px">Entry ${act.entry !== undefined ? act.entry.toFixed(dp) : '—'} · stop ${act.stop !== undefined ? act.stop.toFixed(dp) : '—'} · target ${act.target !== undefined ? act.target.toFixed(dp) : '—'}${act.rr ? ` · R:R ${act.rr.toFixed(1)}` : ''} (drawn on the chart). Paper first — not financial advice.</div>` : ''}
${act.stage === 'armed' ? `<div class="mu" style="margin-top:4px">Waiting for a sweep of ${act.opp !== undefined ? act.opp.toFixed(dp) : '—'} · target ${act.target !== undefined ? act.target.toFixed(dp) : '—'}${act.left !== undefined && act.armedAt !== undefined ? ` · expires in ${act.left} candle${act.left === 1 ? '' : 's'} (at ${hhmm(act.armedAt + (DEFAULT_PLAN_OPTS.armBars + 1) * app.cfg.timeframeMs)})` : ''} (drawn on the chart). Paper first — not financial advice.</div>` : ''}
</div>`
    : ''
}
${(() => {
  const e = lastEnded();
  if (!e) return '';
  const w = endedWords(e, (x) => x.toFixed(dp));
  const tf = app.cfg.timeframeMs;
  return `<div class="mu" style="margin:0 0 8px;padding:4px 8px;border-left:3px solid ${w.good ? '#26a69a' : '#ef5350'}">Last setup: ${e.entryIdx !== undefined ? 'PLAN' : 'ARMED'} ${e.dir > 0 ? 'LONG' : 'SHORT'} (armed ${hhmm(e.eventT + tf)}) → <b style="color:${w.good ? '#26a69a' : '#ef5350'}">${w.outcome}</b> at ${hhmm(e.endT + tf)} — ${esc(w.why)}.</div>`;
})()}
<p style="margin:0 0 6px"><button data-lmscan="1" title="Run this WAIT / WATCH / PLAN analysis on every asset of the selected feed">🔎 Scan all assets on this feed</button></p>
<h4>This market ·${esc(app.feed?.symbol ?? '')} ${tfLabel}${B ? ` · ${B.b.bars.toLocaleString()} candles (${esc(B.source)})` : ''}</h4>
${B ? behaviourCharts(B.b) : `<p class="mu">${behBusy ? 'Measuring this market’s history…' : 'Loading history…'}</p>`}
<h4>Next draw on liquidity</h4>
${
  d
    ? `<p><b>${d.p >= 0.5 ? '↑ buy-side' : '↓ sell-side'}</b> pool first: <b>${((d.p >= 0.5 ? d.p : 1 - d.p) * 100).toFixed(0)} %</b> · distance alone ${((d.p >= 0.5 ? d.base : 1 - d.base) * 100).toFixed(0)} % · above ${d.f.above.price.toFixed(dp)} (${d.f.du.toFixed(1)} ATR), below ${d.f.below.price.toFixed(dp)} (${d.f.dd.toFixed(1)} ATR)</p>`
    : '<p class="mu">Needs an untaken pool on both sides.</p>'
}
<table><tr><th>Above (buy-side)</th><th class="v">Price</th><th class="v">Away</th><th class="v">Strength</th></tr>${above.map(row).join('') || '<tr><td colspan="4" class="mu">none</td></tr>'}</table>
<table><tr><th>Below (sell-side)</th><th class="v">Price</th><th class="v">Away</th><th class="v">Strength</th></tr>${below.map(row).join('') || '<tr><td colspan="4" class="mu">none</td></tr>'}</table>
<h4>Tested record${c ? ` · ${esc(c.name)}` : ''}</h4>
${
  rec
    ? `<p class="mu">Newest 30 % of the ${esc(c!.name)} study markets (${rec.test.samples.toLocaleString()} calls, within ${STUDY.horizon} bars): the model picked the pool reached first ${rec.test.hit} % of the time vs ${rec.test.baseHit} % for distance alone${rec.beatsDistance ? ' — a small but real improvement' : ' — no improvement over distance'}.${rec.after ? ` After a stop run (wick through a pool, close back inside) price moved away from the swept side over the next ${rec.after.bars} bars ${rec.after.sweepReverseShare} % of the time (${rec.after.sweeps.toLocaleString()} sweeps) — close to a coin flip, so a sweep alone is not a reversal signal.` : ''}</p>`
    : '<p class="mu">No study for this market’s asset class: the arrow uses distance alone (random walk).</p>'
}
<p class="mu">Use pools as targets, stop locations to avoid and places where stop runs happen — not as a direction call on their own.</p>
<h4>Show</h4>
<p>${(['pools', 'sweeps', 'book', 'liq', 'draw'] as const).map((k) => `<label><input type="checkbox" data-lm="${k}"${s[k] ? ' checked' : ''}> ${lbl[k]}</label>`).join(' ')}</p>
</div>`;
  };
  const render = () => {
    for (const b of bodies) b.innerHTML = html();
  };
  let panelTimer: ReturnType<typeof setInterval> | undefined;
  const onToggle = (e: Event) => {
    const t = e.target as HTMLInputElement | null;
    const k = t?.dataset?.lm;
    if (!t || !k || !(k in s)) return;
    (s as unknown as Record<string, boolean>)[k] = t.checked;
    save();
    app.dirty = true;
  };
  document.addEventListener('change', onToggle);
  const onScanClick = (e: Event) => {
    if ((e.target as HTMLElement | null)?.closest?.('[data-lmscan]')) document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'liquidity-scan' } }));
  };
  document.addEventListener('click', onScanClick);
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'liquidity-map',
        title: '💧 Liquidity Map',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.innerHTML = html();
          panelTimer ??= setInterval(render, 1500);
          return () => {
            bodies.delete(body);
            if (!bodies.size) {
              clearInterval(panelTimer);
              panelTimer = undefined;
            }
          };
        },
      },
    }),
  );

  // ── Ribbon: Indicators → Institutional ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  let onBox: HTMLInputElement | undefined;
  if (col) {
    const lab = document.createElement('label');
    lab.title = 'Where liquidity sits: untaken stop pools above highs (BSL) and below lows (SSL), equal highs / lows, prior day / week levels, persistent order-book walls, liquidation clusters — and which pool price is likely to reach first';
    lab.innerHTML = `<input type="checkbox" data-lmon="1"${s.on ? ' checked' : ''}> 💧 Liquidity Map`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      sig = '';
      if (s.on) rebuild();
      app.dirty = true;
    });
    const btn = document.createElement('button');
    btn.textContent = '💧 Liquidity Map panel';
    btn.title = 'Nearest pools each side, the next draw with its probability, and the tested record for this asset class';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'liquidity-map' } })));
    col.append(lab, btn);
  }
  registerChartLayer('liquidity-map', {
    label: 'Liquidity Map',
    isOn: () => s.on,
    off: () => {
      s.on = false;
      save();
      if (onBox) onBox.checked = false;
      app.dirty = true;
      render();
    },
  });

  return {
    destroy: () => {
      clearInterval(timer);
      clearInterval(panelTimer);
      document.removeEventListener('change', onToggle);
      document.removeEventListener('click', onScanClick);
    },
  };
}
