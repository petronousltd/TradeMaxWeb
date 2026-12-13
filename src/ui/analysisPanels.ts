import { fmtUsd, OrderflowApp } from '../app';
import {
  buildChain,
  computeGex,
  ExpiryGroup,
  fetchOptionChain,
  GexResult,
  Leg,
  legFromQuote,
  maxPain,
  OptionChainData,
  payoff,
  PayoffPoint,
  priceGrid,
  putCallOiRatio,
} from '../analysis/options';
import { autoFib, detectHarmonics, detectWaves } from '../analysis/patterns';
import { filterRows, scanMarkets, ScanRow, ScanSortKey, sortRows } from '../analysis/scanner';
import { AggregateFeed, VenueDeltaTracker } from '../feeds/aggregate';
import { MarketFeed } from '../feeds/feed';
import { fetchAggregateDerivatives } from '../positioning/aggregateStats';
import { LiqLevelModel } from '../positioning/liqLevels';
import { ChartTransform, ChartView, fmt } from './chart';
import { registerChartLayer } from './chartLayers';
import { LP } from './labelBoard';

/**
 * Phase 4/5 UI: scanner, options/GEX, aggregated derivatives, cross-venue delta, estimated liquidation
 * levels, pattern overlays and drawing tools.
 */
export interface AnalysisContext {
  /** Open a Binance symbol live (scanner click-through). */
  openSymbol(symbol: string): void;
  /** Push a gamma regime into the strategy config. */
  setGamma(regime: 'positive' | 'negative' | 'unknown'): void;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const pct = (x?: number, d = 2) => (x === undefined || !Number.isFinite(x) ? '–' : `<span class="${x >= 0 ? 'pos' : 'neg'}">${x >= 0 ? '+' : ''}${x.toFixed(d)}%</span>`);

export class AnalysisPanels {
  private scanRows: ScanRow[] = [];
  private sortKey: ScanSortKey = 'quoteVolume';
  private sortDir: 'asc' | 'desc' = 'desc';
  private chain?: OptionChainData;
  private gex?: GexResult;
  private venueTracker?: VenueDeltaTracker;
  private aggTimer?: ReturnType<typeof setInterval>;
  private liqTimer?: ReturnType<typeof setInterval>;
  /** Bumped on every connect: a slow response from the previous market is dropped instead of rendered. */
  private gen = 0;
  private patternCache?: { bars: number; draw: (g: CanvasRenderingContext2D, t: ChartTransform) => void };

  constructor(
    private readonly app: OrderflowApp,
    private readonly chart: ChartView,
    private readonly ctx: AnalysisContext,
  ) {
    const prev = chart.extraLines;
    chart.extraLines = () => [...(prev?.() ?? []), ...this.gexLines()];
    // Chain (never replace) so overlays mounted earlier (e.g. Gann) keep drawing.
    const prevOverlay = chart.overlay;
    chart.overlay = (g, t) => {
      prevOverlay?.(g, t);
      this.drawOverlay(g, t);
    };
    this.mountScanner();
    this.mountOptions();
    this.mountPayoff();
    $('liqEst').addEventListener('change', () => this.refreshLiqModel());
    setInterval(() => this.renderVenueDelta(), 1000);
    // Liq levels (est.) and Patterns are template "views" checkboxes; only the GEX lines register here.
    registerChartLayer('gexLines', {
      label: 'Options walls / gamma flip',
      isOn: () => this.gexLines().length > 0,
      off: () => {
        $<HTMLInputElement>('optLines').checked = false;
        this.app.dirty = true;
      },
    });
  }

  onConnect(feed: MarketFeed): void {
    const gen = ++this.gen;
    this.venueTracker = undefined;
    if (feed instanceof AggregateFeed) {
      const tracker = new VenueDeltaTracker([60_000, 300_000]);
      feed.onVenueTrade((t) => tracker.add(t));
      this.venueTracker = tracker;
    }
    clearInterval(this.aggTimer);
    const binance = this.app.cfg.positioningSymbol;
    if (binance) {
      const coin = binance.replace(/USDT$/, '');
      const load = () =>
        fetchAggregateDerivatives(coin).then(
          (d) => gen === this.gen && this.renderAggregate(d),
          (e) => gen === this.gen && ($('aggDeriv').textContent = String(e)),
        );
      void load();
      this.aggTimer = setInterval(load, 60_000);
    } else $('aggDeriv').textContent = 'Crypto feeds only.';
    this.refreshLiqModel();
  }

  // ── Aggregated derivatives + venue delta (Positioning tab) ──────────────
  private renderAggregate(d: Awaited<ReturnType<typeof fetchAggregateDerivatives>>): void {
    $('aggDeriv').innerHTML = `<table><tr><th>Venue</th><th>OI</th><th>Funding/yr</th></tr>
      ${d.rows.map((r) => `<tr><td>${esc(r.venue)}</td><td>${fmtUsd(r.oiUsd)}</td><td>${pct(r.fundingAnnualPct, 1)}</td></tr>`).join('')}
      <tr><td><b>Total</b></td><td><b>${fmtUsd(d.totalOiUsd)}</b></td><td><b>${pct(d.oiWeightedFundingAnnualPct, 1)}</b> OI-wtd</td></tr></table>
      ${d.errors.length ? `<div class="muted">${esc(d.errors.join('; '))}</div>` : ''}`;
  }

  private renderVenueDelta(): void {
    const el = $('venueCvd');
    if (!this.venueTracker) {
      el.innerHTML = '<span class="muted">Choose the "Multi-exchange BTC" feed to see per-venue flow.</span>';
      return;
    }
    const rows = this.venueTracker.window(300_000);
    el.innerHTML = `<table><tr><th>Venue (5m)</th><th>Delta</th><th>Vol share</th></tr>
      ${rows.map((r) => `<tr><td>${esc(r.venue)}</td><td class="${r.delta >= 0 ? 'pos' : 'neg'}">${r.delta.toFixed(2)}</td><td>${(r.share * 100).toFixed(0)}%</td></tr>`).join('')}</table>`;
  }

  // ── Estimated liquidation levels ────────────────────────────────────────
  private refreshLiqModel(): void {
    clearInterval(this.liqTimer);
    this.chart.liqRows = undefined;
    const sym = this.app.cfg.positioningSymbol;
    if (!$<HTMLInputElement>('liqEst').checked || !sym || !this.app.grid) return;
    const gen = this.gen;
    const build = async () => {
      const B = 'https://fapi.binance.com';
      const [oi, kl] = await Promise.all([
        fetch(`${B}/futures/data/openInterestHist?symbol=${sym}&period=5m&limit=500`).then((r) => r.json()) as Promise<Array<{ sumOpenInterest: string; timestamp: number }>>,
        fetch(`${B}/fapi/v1/klines?symbol=${sym}&interval=5m&limit=500`).then((r) => r.json()) as Promise<Array<Array<string | number>>>,
      ]);
      const byTs = new Map(oi.map((o) => [o.timestamp, Number(o.sumOpenInterest)]));
      // Bucket ≈ 0.1 % of this symbol's price (the chart grid can be another instrument, and a ≥ 5 floor merged every level of a sub-$5 coin).
      const lastPx = Number(kl[kl.length - 1]?.[4]);
      const model = new LiqLevelModel({ rowSize: lastPx > 0 ? lastPx * 0.001 : Math.max(this.app.grid.rowSize, 1) * 5 });
      let prevOi: number | undefined;
      for (const k of kl) {
        // OI history is stamped at the bar end → match with the kline's close time + 1 ms.
        const cur = byTs.get(Number(k[6]) + 1) ?? byTs.get(Number(k[0]));
        if (cur === undefined) continue;
        if (prevOi !== undefined) {
          const vol = Number(k[5]);
          const buy = Number(k[9]);
          model.addBar({ ts: Number(k[0]), price: Number(k[4]), open: Number(k[1]), high: Number(k[2]), low: Number(k[3]), oiChange: cur - prevOi, takerBuy: buy, takerSell: vol - buy });
        }
        prevOi = cur;
      }
      if (gen !== this.gen) return;
      this.chart.liqRows = model.rows();
      this.app.dirty = true;
    };
    void build().catch(() => undefined);
    this.liqTimer = setInterval(() => void build().catch(() => undefined), 300_000);
  }

  // ── Scanner ─────────────────────────────────────────────────────────────
  private mountScanner(): void {
    $('scanRun').addEventListener('click', async () => {
      $('scanStatus').textContent = 'Scanning…';
      try {
        const r = await scanMarkets({ topN: 25, onProgress: (d, t) => ($('scanStatus').textContent = `Scanning ${d}/${t}…`) });
        this.scanRows = r.rows;
        $('scanStatus').textContent = `${r.rows.length} perps · ${new Date(r.at).toLocaleTimeString()}${r.errors.length ? ` · ${r.errors.length} errors` : ''}`;
        this.renderScan();
      } catch (e) {
        $('scanStatus').textContent = String(e);
      }
    });
    $('scanSearch').addEventListener('input', () => this.renderScan());
    $('scanTable').addEventListener('click', (e) => {
      const th = (e.target as HTMLElement).closest('th');
      if (th?.dataset.key) {
        const k = th.dataset.key as ScanSortKey;
        this.sortDir = this.sortKey === k && this.sortDir === 'desc' ? 'asc' : 'desc';
        this.sortKey = k;
        return this.renderScan();
      }
      const tr = (e.target as HTMLElement).closest('tr');
      if (tr?.dataset.symbol) this.ctx.openSymbol(tr.dataset.symbol);
    });
  }

  private renderScan(): void {
    const rows = filterRows(sortRows(this.scanRows, this.sortKey, this.sortDir), { search: $<HTMLInputElement>('scanSearch').value || undefined }).slice(0, 60);
    const th = (k: ScanSortKey, label: string) => `<th data-key="${k}" style="cursor:pointer">${label}${this.sortKey === k ? (this.sortDir === 'desc' ? '▼' : '▲') : ''}</th>`;
    $('scanTable').innerHTML = `<table>
      <tr>${th('symbol', 'Sym')}${th('change24hPct', '24h')}${th('relVolume', 'RVol')}${th('fundingAnnualPct', 'Fund/yr')}${th('oiChange1hPct', 'OI 1h')}${th('vwapDistPct', 'VWAP Δ')}<th>Regime</th></tr>
      ${rows
        .map(
          (r) => `<tr data-symbol="${esc(r.symbol)}" style="cursor:pointer"><td>${esc(r.symbol.replace(/USDT$/, ''))}</td><td>${pct(r.change24hPct, 1)}</td>
          <td>${r.relVolume?.toFixed(2) ?? '–'}</td><td>${pct(r.fundingAnnualPct, 0)}</td><td>${pct(r.oiChange1hPct)}</td><td>${pct(r.vwapDistPct)}</td><td>${r.oiRegime?.replace('-', ' ') ?? '–'}</td></tr>`,
        )
        .join('')}</table>`;
  }

  // ── Options / GEX ───────────────────────────────────────────────────────
  private mountOptions(): void {
    $('optLoad').addEventListener('click', async () => {
      $('optSummary').textContent = 'Loading Deribit options…';
      try {
        this.chain = await fetchOptionChain($<HTMLSelectElement>('optCcy').value as 'BTC' | 'ETH');
        this.gex = computeGex(this.chain.options, this.chain.spot);
        this.renderOptions();
        this.fillExpiries();
        this.legs = [];
        this.renderPayoff();
        this.app.dirty = true;
      } catch (e) {
        $('optSummary').textContent = String(e);
      }
    });
    $('optApply').addEventListener('click', () => {
      if (!this.gex || !this.chain) return;
      const regime = this.gex.gammaFlip === undefined ? (this.gex.total >= 0 ? 'positive' : 'negative') : this.chain.spot >= this.gex.gammaFlip ? 'positive' : 'negative';
      this.ctx.setGamma(regime);
    });
    $('optLines').addEventListener('change', () => (this.app.dirty = true));
  }

  // ── Payoff / strategy builder ───────────────────────────────────────────
  private legs: Array<{ leg: Leg; label: string }> = [];

  private mountPayoff(): void {
    $('pfExp').addEventListener('change', () => this.fillStrikes());
    const quote = (strike: number, type: 'call' | 'put') => {
      const g = this.expiryGroup();
      const row = g?.strikes.find((s) => s.strike === strike);
      return type === 'call' ? row?.call : row?.put;
    };
    const add = (strike: number, type: 'call' | 'put', qty: number) => {
      const q = quote(strike, type);
      if (!q) return alert(`No ${type} at ${strike} for this expiry.`);
      this.legs.push({ leg: legFromQuote(q, qty), label: `${qty > 0 ? '+' : ''}${qty} ${q.instrument} @ ${fmt(q.markUsd)}` });
      this.renderPayoff();
    };
    $('pfAdd').addEventListener('click', () =>
      add(Number($<HTMLSelectElement>('pfStrike').value), $<HTMLSelectElement>('pfType').value as 'call' | 'put', Number($<HTMLInputElement>('pfQty').value) || 1),
    );
    $('pfStraddle').addEventListener('click', () => {
      const k = this.atmStrike();
      if (k === undefined) return;
      add(k, 'call', 1);
      add(k, 'put', 1);
    });
    $('pfVert').addEventListener('click', () => {
      const g = this.expiryGroup();
      const k = this.atmStrike();
      if (!g || k === undefined) return;
      const above = g.strikes.map((s) => s.strike).filter((s) => s > k && g.strikes.find((r) => r.strike === s)?.call);
      if (!above.length) return;
      add(k, 'call', 1);
      add(above[Math.min(2, above.length - 1)], 'call', -1);
    });
    $('pfClear').addEventListener('click', () => {
      this.legs = [];
      this.renderPayoff();
    });
    $('pfDays').addEventListener('change', () => this.renderPayoff());
    $('pfLegs').addEventListener('click', (e) => {
      const i = (e.target as HTMLElement).dataset.leg;
      if (i === undefined) return;
      this.legs.splice(Number(i), 1);
      this.renderPayoff();
    });
  }

  private expiryGroup(): ExpiryGroup | undefined {
    if (!this.chain) return undefined;
    const exp = Number($<HTMLSelectElement>('pfExp').value);
    return buildChain(this.chain.options).find((g) => g.expiry === exp);
  }

  private atmStrike(): number | undefined {
    const g = this.expiryGroup();
    if (!g || !g.strikes.length) return undefined;
    return g.strikes.reduce((b, s) => (Math.abs(s.strike - g.underlying) < Math.abs(b.strike - g.underlying) ? s : b)).strike;
  }

  private fillExpiries(): void {
    const groups = buildChain(this.chain!.options);
    $<HTMLSelectElement>('pfExp').innerHTML = groups.map((g) => `<option value="${esc(String(g.expiry))}">${esc(String(g.label))}</option>`).join('');
    // Default to the first expiry at least 5 days out (front weeklies are mostly theta noise).
    const pick = groups.find((g) => g.expiry - Date.now() > 5 * 86_400_000) ?? groups[0];
    if (pick) $<HTMLSelectElement>('pfExp').value = String(pick.expiry);
    this.fillStrikes();
  }

  private fillStrikes(): void {
    const g = this.expiryGroup();
    if (!g) return;
    const atm = this.atmStrike();
    $<HTMLSelectElement>('pfStrike').innerHTML = g.strikes
      .filter((s) => Math.abs(s.strike / g.underlying - 1) <= 0.35)
      .map((s) => `<option${s.strike === atm ? ' selected' : ''}>${s.strike}</option>`)
      .join('');
  }

  private renderPayoff(): void {
    const legsEl = $('pfLegs');
    if (!this.legs.length) {
      legsEl.innerHTML = '<span class="muted">No legs.</span>';
      this.drawPayoff([]);
      return;
    }
    const cost = this.legs.reduce((s, l) => s + l.leg.qty * l.leg.entry, 0);
    legsEl.innerHTML =
      this.legs.map((l, i) => `<div>${esc(l.label)} <button data-leg="${i}">✕</button></div>`).join('') +
      `<div>Net ${cost >= 0 ? 'debit' : 'credit'}: <b>${fmt(Math.abs(cost))}</b> USD per coin</div>`;
    const spot = this.chain?.spot ?? 0;
    // Include every strike so kinks (max loss/profit) are evaluated exactly.
    const strikes = this.legs.map((l) => l.leg.strike).filter((k): k is number => k !== undefined);
    const grid = [...new Set([...priceGrid(spot * 0.7, spot * 1.3, 161), ...strikes])].sort((a, b) => a - b);
    const pts = payoff(
      this.legs.map((l) => l.leg),
      grid,
      { days: Number($<HTMLInputElement>('pfDays').value) || 0 },
    );
    const exp = pts.map((p) => p.atExpiry);
    // Breakevens: linear interpolation between grid points where expiry P&L changes sign.
    const be: string[] = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (a.atExpiry === 0) be.push(fmt(a.price));
      else if (Math.sign(a.atExpiry) !== Math.sign(b.atExpiry) && b.atExpiry !== 0)
        be.push(fmt(a.price + ((b.price - a.price) * -a.atExpiry) / (b.atExpiry - a.atExpiry)));
    }
    legsEl.innerHTML += `<div>Max profit ${fmt(Math.max(...exp))} · max loss ${fmt(Math.min(...exp))} (in range) · breakevens ${be.join(', ') || '–'}</div>`;
    this.drawPayoff(pts);
  }

  private drawPayoff(pts: PayoffPoint[]): void {
    const c = $<HTMLCanvasElement>('pfChart');
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth;
    const H = c.clientHeight;
    c.width = W * dpr;
    c.height = H * dpr;
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#110c0a';
    g.fillRect(0, 0, W, H);
    if (pts.length < 2) return;
    const vals = pts.flatMap((p) => [p.atExpiry, p.tPlusN]);
    const lo = Math.min(0, ...vals);
    const hi = Math.max(0, ...vals);
    const p0 = pts[0].price;
    const span = pts[pts.length - 1].price - p0;
    const x = (i: number) => ((pts[i].price - p0) / span) * W;
    const y = (v: number) => H - 6 - ((v - lo) / (hi - lo || 1)) * (H - 12);
    g.strokeStyle = '#2a3446';
    g.beginPath();
    g.moveTo(0, y(0));
    g.lineTo(W, y(0));
    g.stroke();
    const spot = this.chain?.spot;
    if (spot) {
      const xs = ((spot - pts[0].price) / (pts[pts.length - 1].price - pts[0].price)) * W;
      g.strokeStyle = '#1e88e5';
      g.beginPath();
      g.moveTo(xs, 0);
      g.lineTo(xs, H);
      g.stroke();
    }
    const plot = (key: 'atExpiry' | 'tPlusN', color: string, dash: number[]) => {
      g.strokeStyle = color;
      g.setLineDash(dash);
      g.beginPath();
      pts.forEach((p, i) => (i ? g.lineTo(x(i), y(p[key])) : g.moveTo(x(i), y(p[key]))));
      g.stroke();
      g.setLineDash([]);
    };
    plot('tPlusN', '#ffd54f', [4, 3]);
    plot('atExpiry', '#2bd99f', []);
    g.fillStyle = '#8b9bb4';
    g.font = '10px system-ui';
    g.fillText(`${fmt(pts[0].price)}`, 2, H - 2);
    g.fillText(`${fmt(pts[pts.length - 1].price)}`, W - 50, H - 2);
    g.fillText('— expiry   - - T+n', W - 110, 11);
  }

  private renderOptions(): void {
    const c = this.chain!;
    const g = this.gex!;
    const front = buildChain(c.options)[0];
    const mp = front ? maxPain(c.options, front.expiry) : undefined;
    const pc = putCallOiRatio(c.options);
    const regime = g.gammaFlip === undefined ? '–' : c.spot >= g.gammaFlip ? 'POSITIVE (dampened, fade breakouts)' : 'NEGATIVE (amplified, trends/squeezes)';
    $('optSummary').innerHTML = `<table>
      <tr><td>Spot</td><td>${fmt(c.spot)}</td></tr>
      <tr><td>Net GEX (per 1%)</td><td class="${g.total >= 0 ? 'pos' : 'neg'}">${fmtUsd(Math.abs(g.total))}${g.total < 0 ? ' short' : ''}</td></tr>
      <tr><td>Call wall</td><td>${g.callWall ?? '–'}</td></tr>
      <tr><td>Put wall</td><td>${g.putWall ?? '–'}</td></tr>
      <tr><td>Gamma flip</td><td>${g.gammaFlip ? fmt(g.gammaFlip) : '–'}</td></tr>
      <tr><td>Regime at spot</td><td>${regime}</td></tr>
      <tr><td>Max pain (${front?.label ?? '–'})</td><td>${mp?.strike ?? '–'}</td></tr>
      <tr><td>Put/call OI</td><td>${pc?.toFixed(2) ?? '–'}</td></tr>
    </table><div class="muted">Naive GEX: assumes dealers are long calls / short puts (convention, not observed positions). Source: Deribit public data.</div>`;
    this.drawGexBars();
  }

  private drawGexBars(): void {
    const cnv = $<HTMLCanvasElement>('optGex');
    const g = this.gex!;
    const spot = this.chain!.spot;
    const rows = g.byStrike.filter((r) => Math.abs(r.strike / spot - 1) <= 0.2);
    const dpr = window.devicePixelRatio || 1;
    const W = cnv.clientWidth;
    const H = cnv.clientHeight;
    cnv.width = W * dpr;
    cnv.height = H * dpr;
    const x = cnv.getContext('2d')!;
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.fillStyle = '#110c0a';
    x.fillRect(0, 0, W, H);
    if (!rows.length) return;
    const max = Math.max(...rows.map((r) => Math.abs(r.net)));
    const bh = H / rows.length;
    const mid = W / 2;
    rows
      .slice()
      .sort((a, b) => b.strike - a.strike)
      .forEach((r, i) => {
        const w = (Math.abs(r.net) / max) * (mid - 34);
        x.fillStyle = r.net >= 0 ? '#2bd99f' : '#ff5d73';
        x.fillRect(r.net >= 0 ? mid : mid - w, i * bh + 1, w, Math.max(1, bh - 2));
        if (bh >= 9) {
          x.fillStyle = '#8b9bb4';
          x.font = '9px system-ui';
          x.fillText(String(r.strike), 2, i * bh + bh - 2);
        }
      });
  }

  private gexLines(): Array<{ price: number; color: string; label: string }> {
    if (!this.gex || !$<HTMLInputElement>('optLines').checked) return [];
    const out: Array<{ price: number; color: string; label: string }> = [];
    if (this.gex.callWall) out.push({ price: this.gex.callWall, color: '#26c6da', label: `CALL WALL ${this.gex.callWall}` });
    if (this.gex.putWall) out.push({ price: this.gex.putWall, color: '#ff7043', label: `PUT WALL ${this.gex.putWall}` });
    if (this.gex.gammaFlip) out.push({ price: this.gex.gammaFlip, color: '#ffee58', label: `GAMMA FLIP ${fmt(this.gex.gammaFlip)}` });
    return out;
  }

  // ── Overlay: patterns + drawings ────────────────────────────────────────
  // Drawings moved to src/ui/drawingTools.ts (mountDrawing); this overlay only draws auto-patterns.
  private drawOverlay(g: CanvasRenderingContext2D, t: ChartTransform): void {
    if ($<HTMLInputElement>('patterns').checked) this.drawPatterns(g, t);
  }

  private drawPatterns(g: CanvasRenderingContext2D, t: ChartTransform): void {
    const bars = this.app.fp?.bars ?? [];
    if (bars.length < 20) return;
    if (!this.patternCache || this.patternCache.bars !== bars.length) {
      const highs = bars.map((b) => b.high);
      const lows = bars.map((b) => b.low);
      const fib = autoFib(highs, lows, 5);
      const harmonics = detectHarmonics(highs, lows, 3).slice(-2);
      const waves = detectWaves(highs, lows, 0.004).slice(-1);
      this.patternCache = {
        bars: bars.length,
        draw: (gg, tt) => {
          gg.font = '10px system-ui, sans-serif';
          if (fib) {
            gg.strokeStyle = gg.fillStyle = 'rgba(128,222,234,0.7)';
            gg.setLineDash([2, 3]);
            const x0 = tt.barIndexToX(Math.min(fib.from.index, fib.to.index));
            for (const lv of fib.levels) {
              const yy = Math.round(tt.pToY(lv.price)) + 0.5;
              line(gg, x0, yy, tt.plotRight, yy);
              if (tt.labels) tt.labels.price({ price: lv.price, text: `auto-fib ${lv.ratio}`, color: 'rgba(128,222,234,0.9)', priority: LP.other });
              else gg.fillText(`auto-fib ${lv.ratio}`, tt.plotRight - 90, tt.pToY(lv.price) - 2);
            }
            gg.setLineDash([]);
          }
          for (const h of harmonics) {
            const pts = [h.points.X, h.points.A, h.points.B, h.points.C, h.points.D];
            gg.strokeStyle = gg.fillStyle = h.direction === 'bullish' ? '#69f0ae' : '#ff8a80';
            gg.beginPath();
            pts.forEach((p, i) => (i ? gg.lineTo(tt.barIndexToX(p.index), tt.pToY(p.price)) : gg.moveTo(tt.barIndexToX(p.index), tt.pToY(p.price))));
            gg.stroke();
            const hl = `${h.name} (${h.direction}, heuristic)`;
            if (tt.labels) tt.labels.text({ x: tt.barIndexToX(h.points.D.index) + 4, y: tt.pToY(h.points.D.price), text: hl, color: String(gg.fillStyle), priority: LP.other });
            else gg.fillText(hl, tt.barIndexToX(h.points.D.index) + 4, tt.pToY(h.points.D.price));
          }
          for (const w of waves) {
            gg.strokeStyle = gg.fillStyle = '#b39ddb';
            gg.beginPath();
            w.points.forEach((p, i) => (i ? gg.lineTo(tt.barIndexToX(p.index), tt.pToY(p.price)) : gg.moveTo(tt.barIndexToX(p.index), tt.pToY(p.price))));
            gg.stroke();
            for (const p of w.points)
              if (tt.labels) tt.labels.text({ x: tt.barIndexToX(p.index) + 3, y: tt.pToY(p.price) - 4, text: p.label, color: '#b39ddb', priority: LP.marker });
              else gg.fillText(p.label, tt.barIndexToX(p.index) + 3, tt.pToY(p.price) - 4);
          }
        },
      };
    }
    this.patternCache.draw(g, t);
  }
}

function line(g: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number): void {
  g.beginPath();
  g.moveTo(x0, y0);
  g.lineTo(x1, y1);
  g.stroke();
}

