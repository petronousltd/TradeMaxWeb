/**
 * ⚛ Quantum Flow in Indicators → Institutional ▾ (math in src/indicators/quantumFlow.ts). Each indicator is a toggle;
 * enabled ones are drawn as thin heat lanes along the top of the price pane (one cell per bar), Q-Expansion and
 * Q-Prob also as markers, and "⚛ Quantum Flow panel" explains the current bar's readings and both models' live
 * hit rates on this market.
 *  - Feeds on every print: wraps app.plugins.onTrade / onBook (the host survives reconnects) and follows app.tradeFp,
 *    so trade-history backfill is measured exactly too; resets when the aggregator is replaced.
 *  - Evidence (scripts/quantumFlowEval.ts, 13.8 M real Binance taker orders, BTC / ETH / SOL, 5m): the tape predicts
 *    the SIZE of the next move (Q-Expansion 63.5 % right vs 57.3 % for "big follows big"), not its direction
 *    (Q-Prob 51 %). Q-Prob markers therefore only appear once it has beaten 55 % live on this market.
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountQuantumFlow({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { type FootprintAggregator, sameSeries } from '../core/footprint';
import type { BookSnapshot, Trade } from '../core/types';
import { BookPressure, QfBar, QfBarBuilder, qfDerive, QfDerived, VacuumMeter } from '../indicators/quantumFlow';
import { candleExpansion } from '../indicators/expansion';
import type { KumoFlowBar } from '../ai/kumoRelational';
import { registerChartLayer } from './chartLayers';

const KEY = 'trademax.quantumFlow.v1';

type Kind = 'pct' | 'pctLow' | 'signed' | 'prob' | 'probSigned';
interface Lane {
  key: string;
  label: string;
  short: string;
  title: string;
  kind: Kind;
  /** Signed lanes: value for full colour. */
  scale?: number;
  value(b: QfBar, d: QfDerived | undefined): number;
}

/** Liquidation-cascade risk per bar start (filled by the mount; read by the 'cascade' lane). */
const cascadeBy = new Map<number, number>();

const LANES: Lane[] = [
  { key: 'qexp', label: 'Q-Expansion (big-move forecast)', short: 'Q-EXP', kind: 'prob', title: 'Self-learning forecast that the NEXT bar moves more than usual. 63.5 % right on real BTC / ETH / SOL tape (5m) vs 57.3 % naive. ⚡ = strong forecast.', value: (_b, d) => d?.pBig ?? NaN },
  { key: 'qprob', label: 'Q-Prob direction (experimental)', short: 'Q-DIR', kind: 'probSigned', title: 'Self-learning next-bar direction probability. No edge found in the study (51 %): arrows only appear after it beats 55 % live on this market.', value: (_b, d) => d?.pUp ?? NaN },
  { key: 'vpin', label: 'VPIN toxicity', short: 'VPIN', kind: 'prob', title: 'Volume-synchronised probability of informed trading (percentile). Strongest single predictor of the next move size in the study.', value: (_b, d) => d?.vpinPct ?? NaN },
  { key: 'lambda', label: 'Kyle λ price impact', short: 'λ', kind: 'pct', title: 'Price impact of an average trade (bp). High = thin liquidity: moves come cheap.', value: (b) => b.lambdaBp },
  { key: 'entropy', label: 'Flow entropy (algo footprint)', short: 'ENT', kind: 'pctLow', title: 'Randomness of the buy/sell bit pattern. Bright = low entropy = machine-like, one-sided program flow.', value: (b) => b.entropy },
  { key: 'persist', label: 'Metaorder persistence', short: 'META', kind: 'signed', scale: 0.15, title: 'Trade-sign autocorrelation × flow direction: green / red = an institution splitting a big buy / sell order.', value: (b) => b.persistence * Math.sign(b.delta) },
  { key: 'runs', label: 'Runs clustering', short: 'RUNS', kind: 'signed', scale: 6, title: 'Runs-test z of the side sequence. Orange = aggression arrives in clusters (sweeps / programs).', value: (b) => -b.runsZ },
  { key: 'benford', label: 'Benford anomaly (bots / wash)', short: 'BENF', kind: 'pct', title: "Trade sizes breaking Benford's law: fixed-size algorithms, bots, wash trading.", value: (b) => b.benford },
  { key: 'round', label: 'Round-lot share (human vs algo)', short: 'ROUND', kind: 'pct', title: 'Share of prints with round sizes (humans / simple algos) vs fragmented child orders.', value: (b) => b.roundShare },
  { key: 'burst', label: 'Trade-burst clock', short: 'BURST', kind: 'pct', title: 'Busiest second vs the bar average: sweeps and algo bursts.', value: (b) => b.burst },
  { key: 'eff', label: 'Flow efficiency / absorption', short: 'EFF', kind: 'signed', scale: 2, title: 'Price move per unit of order-flow imbalance. Red = strong flow that did NOT move price (absorbed).', value: (_b, d) => d?.efficiency ?? NaN },
  { key: 'vacuum', label: 'Liquidity vacuum (book)', short: 'VAC', kind: 'signed', scale: 0.5, title: 'Near-side depth vs its own average: green = asks thinned (room up), red = bids thinned (room down). Needs order-book data.', value: (b) => b.vacuum },
  { key: 'book', label: 'Book pressure (microprice)', short: 'BOOK', kind: 'signed', scale: 0.5, title: 'Average top-5 order-book imbalance during the bar (green = more bid size); the panel shows the live microprice. On a 20-minute Binance BTC recording a strongly lopsided book called the next 1 s / 5 s / 10 s mid move right 93 / 88 / 86 % of the time — but only 0.4–0.8 bp: for timing entries and limit orders, not a trade on its own. Needs order-book data.', value: (b) => b.bookImb },
  { key: 'cascade', label: 'Liquidation-cascade risk', short: 'CASC', kind: 'prob', title: 'Risk gauge (not a tested predictor): forced liquidations in the bar (Binance + Bybit + OKX) × thin liquidity (Kyle λ) × a drained book side. Cascades happen when all three line up.', value: (b) => cascadeBy.get(b.start) ?? NaN },
  { key: 'mi', label: 'Flow → price information', short: 'INFO', kind: 'signed', scale: 0.03, title: 'Mutual information between flow and the next return (bits): green = flow continues, red = flow reverses.', value: (_b, d) => (d ? d.mi * d.miSign : NaN) },
];

const CSS = `
.qf-win{padding:8px;font-size:12px;overflow:auto;height:100%;box-sizing:border-box}
.qf-win h4{margin:6px 0 4px;color:var(--accent);font-size:11px;text-transform:uppercase;letter-spacing:.3px}
.qf-win table{width:100%;border-collapse:collapse}
.qf-win td,.qf-win th{padding:3px 5px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}
.qf-win td.v,.qf-win th.v{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.qf-win .good{color:#26a69a;font-weight:600}.qf-win .bad{color:#ef5350}.qf-win .mu{color:var(--muted)}
.qf-win .big{font-size:20px;font-weight:700}
`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : '—');

export function mountQuantumFlow(ctx: { app: OrderflowApp; chart: ChartView }): { history(): KumoFlowBar[]; destroy(): void } {
  const { app, chart } = ctx;
  if (document.getElementById('qfStyle')) return { history: () => [], destroy() {} };
  const style = document.createElement('style');
  style.id = 'qfStyle';
  style.textContent = CSS;
  document.head.append(style);

  let on: Record<string, boolean> = { qexp: true };
  try {
    on = { ...on, ...((JSON.parse(localStorage.getItem(KEY) ?? 'null') as { on?: Record<string, boolean> } | null)?.on ?? {}) };
  } catch {
    /* defaults */
  }
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ on }));
    } catch {
      /* ignore */
    }
  };

  // ── Engine state ──
  let fp: FootprintAggregator | undefined;
  let bars: QfBar[] = [];
  let byStart = new Map<number, number>();
  let cur: QfBarBuilder | undefined;
  let derived: QfDerived[] = [];
  let stats = { calls: 0, hits: 0, bigCalls: 0, bigHits: 0 };
  let panelOpen = false;
  const vac = new VacuumMeter();
  const press = new BookPressure();
  const bodies = new Set<HTMLElement>();
  const anyOn = () => LANES.some((l) => on[l.key]) || panelOpen;
  const reset = () => {
    bars = [];
    byStart = new Map();
    cur = undefined;
    derived = [];
    stats = { calls: 0, hits: 0, bigCalls: 0, bigHits: 0 };
  };
  const sync = () => {
    const now = app.fp ? app.tradeFp : undefined;
    if (now === fp) return;
    // Older history pages swap in a new aggregator holding the same bars: keep what was measured.
    const same = sameSeries(fp, now);
    fp = now;
    if (same) return;
    reset();
    app.dirty = true;
  };
  let lastRecompute = 0;
  const recompute = () => {
    lastRecompute = performance.now();
    const r = qfDerive(bars);
    derived = r.derived;
    stats = { calls: r.calls, hits: r.hits, bigCalls: r.bigCalls, bigHits: r.bigHits };
    // Cascade risk: percentile of liquidated $ in the bar and of Kyle λ, plus how drained one book side is.
    cascadeBy.clear();
    const tf = app.cfg?.timeframeMs ?? 60_000;
    const liqs = app.liquidations ?? [];
    if (!liqs.length || !bars.length) return;
    // Bucket each liquidation into its bar with a binary search (bars are in time order): O((L + B) log B),
    // not bars × liquidations, which stalled the UI on long sessions.
    const usd = new Array<number>(bars.length).fill(0);
    for (const l of liqs) {
      let lo = 0;
      let hi = bars.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (bars[m].start <= l.ts) lo = m + 1;
        else hi = m;
      }
      const i = lo - 1;
      if (i >= 0 && l.ts < bars[i].start + tf) usd[i] += l.usd;
    }
    // Percentile = share of values ≤ x (upper-bound binary search on the sorted values).
    const rank = (arr: number[]) => {
      const s = arr.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
      return (x: number) => {
        if (!Number.isFinite(x) || !s.length) return 0;
        let lo = 0;
        let hi = s.length;
        while (lo < hi) {
          const m = (lo + hi) >> 1;
          if (s[m] <= x) lo = m + 1;
          else hi = m;
        }
        return lo / s.length;
      };
    };
    const ru = rank(usd);
    const rl = rank(bars.map((b) => b.lambdaBp));
    bars.forEach((b, i) => {
      const vac = Number.isFinite(b.vacuum) ? Math.min(1, Math.abs(b.vacuum) / 0.5) : 0;
      cascadeBy.set(b.start, usd[i] > 0 ? 0.45 * ru(usd[i]) + 0.35 * rl(b.lambdaBp) + 0.2 * vac : 0.35 * rl(b.lambdaBp) * 0.5);
    });
  };
  const MAX_BARS = 3000;
  const closeBar = () => {
    if (!cur) return;
    cur.vacuum = vac.value;
    cur.bookImb = press.takeBarAverage();
    bars.push(cur.finish());
    if (bars.length > MAX_BARS) bars.splice(0, bars.length - MAX_BARS);
    byStart = new Map(bars.map((b, i) => [b.start, i]));
    // Recompute at most every 0.75 s, never per bar during a history replay: qfDerive walks every bar, and on
    // second candles (every trade closes a bar) recomputing per bar froze the app for minutes. The lanes / panel
    // recompute when they draw a stale series, so the view stays current.
    if (anyOn() && !app.replaying && performance.now() - lastRecompute > 750) recompute();
    if (!app.replaying) render();
  };

  const host = app.plugins;
  const origTrade = host.onTrade.bind(host);
  host.onTrade = (t: Trade) => {
    origTrade(t);
    try {
      sync();
      // The print's own bar: during a history replay the bars already reach the present (fp.last is the newest bar),
      // so taking fp.last put every replayed print into one bar and the lanes never had a closed bar to draw.
      const start = fp?.barStartOf(t.ts);
      if (start === undefined) return;
      if (cur && start < cur.start) return; // a late print for an already-closed bar
      if (!cur || cur.start !== start) {
        if (cur) closeBar();
        cur = new QfBarBuilder(start);
      }
      cur.add(t);
    } catch (e) {
      console.error('[quantum flow]', e); // never break the trade pipeline
    }
  };
  const origBook = host.onBook.bind(host);
  host.onBook = (b: BookSnapshot) => {
    origBook(b);
    try {
      vac.onBook(b);
      press.onBook(b);
    } catch (e) {
      console.error('[quantum flow]', e);
    }
  };
  let tick = 0;
  const syncTimer = setInterval(() => {
    sync();
    // Keep the open panel's progress line current (every 2 s).
    if (panelOpen && ++tick % 2 === 0) for (const b of bodies) b.innerHTML = panelHtml();
  }, 1000);
  const onReplayed = () => {
    sync();
    if (anyOn()) recompute();
    render();
  };
  window.addEventListener('trademax:history-replayed', onReplayed);

  // ── Chart: heat lanes along the top of the price pane + model markers ──
  const laneColor = (lane: Lane, v: number, rank: number): string | undefined => {
    if (!Number.isFinite(v)) return undefined;
    switch (lane.kind) {
      case 'prob':
        return `rgba(242,183,5,${Math.max(0.05, Math.min(0.95, (v - 0.3) * 1.6))})`;
      case 'probSigned': {
        const e = Math.min(1, Math.abs(v - 0.5) * 5);
        return v >= 0.5 ? `rgba(38,166,154,${0.08 + e * 0.85})` : `rgba(239,83,80,${0.08 + e * 0.85})`;
      }
      case 'pct':
        return `rgba(126,87,194,${0.06 + rank * 0.9})`;
      case 'pctLow':
        return `rgba(126,87,194,${0.06 + (1 - rank) * 0.9})`;
      case 'signed': {
        const sc = lane.scale ?? 1;
        if (lane.key === 'runs') return `rgba(255,152,0,${0.05 + Math.min(1, Math.max(0, v / sc)) * 0.9})`;
        const e = Math.min(1, Math.abs(v) / sc);
        return v >= 0 ? `rgba(38,166,154,${0.05 + e * 0.9})` : `rgba(239,83,80,${0.05 + e * 0.9})`;
      }
    }
  };
  // Destroy marks the layer dead instead of restoring the old chain head: a layer chained after this one
  // would otherwise be silently unhooked.
  let dead = false;
  const prevOverlay = chart.overlay;
  chart.overlay = (g, t) => {
    if (dead) return void prevOverlay?.(g, t);
    prevOverlay?.(g, t);
    try {
      const lanes = LANES.filter((l) => on[l.key]);
      const fb = app.fp?.bars ?? [];
      if (!lanes.length || !bars.length || !fb.length || t.priceBased) return;
      // Catch up after the throttled bar-close recompute (at most every 0.75 s; never mid-replay).
      if (derived.length !== bars.length && !app.replaying && performance.now() - lastRecompute > 750) recompute();
      const iFrom = Math.max(0, t.first);
      const iTo = Math.min(fb.length - 1, t.last);
      const bw = t.barW ?? Math.max(1, t.barIndexToX(t.first + 1) - t.barIndexToX(t.first));
      const laneH = 7;
      const top = (t.priceTop ?? 0) + 20;
      g.save();
      g.font = '9px system-ui, sans-serif';
      lanes.forEach((lane, k) => {
        const y = top + k * (laneH + 1);
        // Magnitude lanes are coloured by percentile within the visible window.
        const vis: number[] = [];
        for (let i = iFrom; i <= iTo; i++) {
          const qi = byStart.get(fb[i].start);
          if (qi !== undefined) vis.push(lane.value(bars[qi], derived[qi]));
        }
        const sorted = vis.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
        const rank = (v: number) => {
          if (!sorted.length) return 0.5;
          let lo = 0;
          let hi = sorted.length;
          while (lo < hi) {
            const m = (lo + hi) >> 1;
            if (sorted[m] < v) lo = m + 1;
            else hi = m;
          }
          return lo / sorted.length;
        };
        g.fillStyle = 'rgba(14,10,9,0.55)';
        g.fillRect(0, y, t.plotRight, laneH);
        for (let i = iFrom; i <= iTo; i++) {
          const qi = byStart.get(fb[i].start);
          if (qi === undefined) continue;
          const v = lane.value(bars[qi], derived[qi]);
          const c = laneColor(lane, v, rank(v));
          if (!c) continue;
          g.fillStyle = c;
          g.fillRect(t.barIndexToX(i) - bw / 2, y, Math.max(1, bw - 0.5), laneH);
        }
        g.fillStyle = '#eadfce';
        g.fillText(lane.short, 3, y + laneH - 1);
      });
      // Markers: a forecast made at bar i − 1's close is drawn on bar i (the bar it is about).
      const proven = stats.calls >= 100 && stats.hits / stats.calls >= 0.55;
      g.font = '12px system-ui, sans-serif';
      for (let i = Math.max(iFrom, 1); i <= iTo; i++) {
        const qi = byStart.get(fb[i - 1].start);
        const d = qi !== undefined ? derived[qi] : undefined;
        if (!d) continue;
        const x = t.barIndexToX(i);
        if (on.qexp && d.pBig >= 0.65) {
          g.fillStyle = '#f2b705';
          g.fillText('⚡', x - 5, t.pToY(fb[i].high) - 6);
        }
        if (on.qprob && proven && Math.abs(d.pUp - 0.5) >= 0.1) {
          const up = d.pUp > 0.5;
          g.fillStyle = up ? '#26a69a' : '#ef5350';
          const y = up ? t.pToY(fb[i].low) + 12 : t.pToY(fb[i].high) - 14;
          g.beginPath();
          g.moveTo(x, y + (up ? -6 : 6));
          g.lineTo(x - 4, y);
          g.lineTo(x + 4, y);
          g.closePath();
          g.fill();
        }
      }
      // Live microprice: a short tick at the right edge of the plot.
      if (on.book && Number.isFinite(press.micro)) {
        const y = Math.round(t.pToY(press.micro)) + 0.5;
        g.strokeStyle = press.offset >= 0 ? '#26a69a' : '#ef5350';
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(t.plotRight - 26, y);
        g.lineTo(t.plotRight - 4, y);
        g.stroke();
        g.fillStyle = g.strokeStyle;
        g.font = '9px system-ui, sans-serif';
        g.fillText('μP', t.plotRight - 40, y + 3);
      }
      g.restore();
    } catch (e) {
      console.error('[quantum flow]', e);
    }
  };

  // ── Panel ──
  const panelHtml = () => {
    const i = bars.length - 1;
    const b = bars[i];
    const d = derived[i];
    const rate = (h: number, c: number) => (c ? `<b class="${h / c >= 0.55 ? 'good' : 'mu'}">${pct(h / c)}</b> <span class="mu">of ${c} calls</span>` : '<span class="mu">learning (needs 100+ bars)</span>');
    const row = (name: string, val: string, what: string) => `<tr><td>${name}</td><td class="v">${val}</td><td class="mu">${what}</td></tr>`;
    // Candle forecast: ready from the chart's history immediately, on any market (tape models need ~100 bars).
    const fb = (app.fp?.bars ?? []).slice(0, -1);
    const ce = fb.length > 150 ? candleExpansion(fb.map((x) => ({ t: x.start, o: x.open, h: x.high, l: x.low, c: x.close, v: x.volume }))) : undefined;
    const ceP = ce ? ce.pBig[ce.pBig.length - 1] : NaN;
    const candleRow = `<tr><td>⚡ Candle forecast</td><td class="v"><span class="big">${pct(ceP)}</span></td><td class="mu">chance the next bar moves more than usual, from ${fb.length} chart candles · ${ce ? rate(ce.hits, ce.calls) : 'needs 150+ candles'}</td></tr>`;
    const tf = app.cfg?.timeframeMs ?? 60_000;
    const collecting = cur ? `${cur.trades.toLocaleString()} prints in the current bar · first tape reading at its close (${new Date(cur.start + tf).toLocaleTimeString()})` : app.feed ? 'no prints yet on this feed' : 'no feed running';
    if (!b)
      return `<div class="qf-win"><h4>Ready now</h4><table>${candleRow}</table><h4>Tape models</h4><p class="mu">Collecting — ${esc(collecting)}. They read every print with its real buy / sell side (crypto, Kraken FX, Hyperliquid…); when the venue offers trade history the backfill fills them at once, otherwise the first reading comes when this bar closes and the self-learning models need about 100 bars.</p></div>`;
    return `<div class="qf-win">
<h4>Next-bar forecasts (self-learning on this market)</h4>
<table>
${row('⚡ Q-Expansion', `<span class="big">${pct(d?.pBig ?? NaN)}</span>`, `chance the next bar moves more than usual · live ${rate(stats.bigHits, stats.bigCalls)}`)}
${row('Q-Prob direction', `<span class="big">${pct(d?.pUp ?? NaN)}</span>`, `chance the next bar closes higher · live ${rate(stats.hits, stats.calls)} — experimental (no edge in the study)`)}
</table>
<table>${candleRow}</table>
<h4>Last closed bar · ${b.trades.toLocaleString()} prints <span class="mu">(${bars.length} bars measured)</span></h4>
<table>
${row('VPIN toxicity', pct(d?.vpinPct ?? NaN), 'percentile of informed-flow pressure')}
${row('Kyle λ', `${f(b.lambdaBp, 3)} bp`, 'price impact of an average trade')}
${row('Flow entropy', f(b.entropy), 'bit-pattern randomness (low = algorithmic program)')}
${row('Metaorder persistence', f(b.persistence, 3), `trade-sign memory; flow is ${b.delta >= 0 ? 'buying' : 'selling'}`)}
${row('Runs z', f(b.runsZ), 'negative = clustered aggression')}
${row('Benford anomaly', f(b.benford, 3), 'size digits vs Benford (high = bots / fixed-size algos)')}
${row('Round-lot share', pct(b.roundShare), 'round sizes (human / simple algos)')}
${row('Trade burst', f(b.burst), 'busiest second vs average')}
${row('Flow efficiency', f(d?.efficiency ?? NaN), '≤ 0 with strong flow = absorption')}
${row('Liquidity vacuum', f(b.vacuum), '+ asks thinned · − bids thinned (needs a book)')}
${row('Microprice (live)', Number.isFinite(press.micro) ? `${press.micro.toPrecision(8)} · ${press.offset >= 0 ? '+' : ''}${f(press.offset)}` : '—', 'mid nudged toward the thinner side · offset in half-spreads (+ = up-tick pressure)')}
${row('Book imbalance top-1 / top-5', Number.isFinite(press.imb1) ? `${f(press.imb1)} / ${f(press.imb5)}` : '—', '+ = more bid size · strongly lopsided books called the next 1–10 s right 86–93 % (≈ 0.4–0.8 bp: timing, not a trade)')}
${row('Liquidation-cascade risk', pct(cascadeBy.get(b.start) ?? NaN), `${(app.liquidations ?? []).length ? 'liquidations × thin liquidity × drained book (risk gauge)' : 'needs the liquidation streams (crypto feeds)'}`)}
${row('Flow → price info', d ? `${f(d.mi * 1000, 1)} mbit${d.miSign > 0 ? ' (continuation)' : d.miSign < 0 ? ' (reversal)' : ''}` : '—', 'is flow predictive right now')}
</table>
<h4>Evidence on real tape (13.8 M Binance taker orders, BTC / ETH / SOL, 5m bars)</h4>
<table>
<tr><th>Measure</th><th class="v">IC next move size</th><th class="v">IC direction</th></tr>
<tr><td>Q-Expansion</td><td class="v good">+0.28</td><td class="v">+0.01</td></tr>
<tr><td>VPIN percentile</td><td class="v good">−0.30</td><td class="v">−0.02</td></tr>
<tr><td>Kyle λ</td><td class="v good">+0.21</td><td class="v">0.00</td></tr>
<tr><td>Round-lot share</td><td class="v good">−0.21</td><td class="v">+0.01</td></tr>
<tr><td>Trade burst</td><td class="v good">−0.18</td><td class="v">0.00</td></tr>
<tr><td>Benford anomaly</td><td class="v good">−0.14</td><td class="v">+0.01</td></tr>
<tr><td>Flow efficiency</td><td class="v good">+0.11</td><td class="v">−0.02</td></tr>
</table>
<p class="mu">Q-Expansion was right 63.5 % of 2,134 out-of-sample calls (naive "big follows big": 57.3 %). Direction stayed a coin flip (Q-Prob 51 %). Use the suite to choose breakout vs range conditions and to size stops — not to call direction. Re-run the study: <code>npx vite-node scripts/quantumFlowEval.ts</code>.</p>
</div>`;
  };
  function render(): void {
    for (const b of bodies) b.innerHTML = panelHtml();
    app.dirty = true;
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'quantum-flow',
        title: '⚛ TM Quantum Flow',
        build: (body: HTMLElement) => {
          bodies.add(body);
          panelOpen = true;
          if (!derived.length && bars.length) recompute();
          body.innerHTML = panelHtml();
          return () => {
            bodies.delete(body);
            panelOpen = bodies.size > 0;
          };
        },
      },
    }),
  );

  // ── Institutional group: the panel button + one toggle per indicator ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  if (col) {
    const btn = document.createElement('button');
    btn.textContent = '⚛ TM Quantum Flow panel';
    btn.title = 'Current readings, both models’ live hit rates and the evidence from real tape';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'quantum-flow' } })));
    col.append(btn);
    for (const l of LANES) {
      const lab = document.createElement('label');
      lab.title = l.title;
      lab.innerHTML = `<input type="checkbox" data-qf="${l.key}"${on[l.key] ? ' checked' : ''}> ⚛ ${esc(l.label)}`;
      lab.querySelector('input')!.addEventListener('change', (e) => {
        on[l.key] = (e.target as HTMLInputElement).checked;
        save();
        if (on[l.key] && !derived.length && bars.length) recompute();
        app.dirty = true;
      });
      col.append(lab);
    }
  }
  registerChartLayer('quantum-flow', {
    label: 'TM Quantum Flow lanes',
    isOn: () => !dead && LANES.some((l) => on[l.key]),
    off: () => {
      for (const l of LANES) on[l.key] = false;
      save();
      for (const el of Array.from(col?.querySelectorAll<HTMLInputElement>('input[data-qf]') ?? [])) el.checked = false;
      app.dirty = true;
    },
  });

  return {
    /** Per-bar tape readings of every bar measured on this feed and timeframe (Kumo AI's Quantum Flow columns). */
    history(): KumoFlowBar[] {
      sync();
      if (!app.feed) return [];
      if (derived.length !== bars.length && bars.length) recompute();
      return bars.map((b, i) => ({
        start: b.start,
        pBig: derived[i]?.pBig ?? NaN,
        vpinPct: derived[i]?.vpinPct ?? NaN,
        lambdaBp: b.lambdaBp,
        imb: b.volume > 0 ? b.delta / b.volume : NaN,
        efficiency: derived[i]?.efficiency ?? NaN,
        roundShare: b.roundShare,
        burst: b.burst,
        persistence: b.persistence,
        entropy: b.entropy,
      }));
    },
    destroy() {
      clearInterval(syncTimer);
      window.removeEventListener('trademax:history-replayed', onReplayed);
      host.onTrade = origTrade;
      host.onBook = origBook;
      dead = true;
      app.dirty = true;
    },
  };
}
