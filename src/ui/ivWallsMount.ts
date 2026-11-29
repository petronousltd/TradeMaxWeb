/**
 * Tools → Options levels: "IV walls", "Ceiling / Floor" and "Wall alerts".
 *
 *  - IV walls: today's expected range (default 90 %) from the session open and the at-the-money implied volatility
 *    of the nearest expiry — Deribit for BTC / ETH symbols, yfinance through the OpenBB sidecar for stocks / ETFs /
 *    the S&P 500 and Nasdaq-100 indices (electron/openbb.cjs) — or, without an options chain, the realised
 *    volatility of the loaded bars (labelled HV, an estimate).
 *  - Ceiling / Floor: dealer gamma call wall / put wall (naive GEX: positioning is assumed) and the open-interest
 *    walls (the strikes with the most calls / puts open, expiries ≤ 7 days). A stock chain is used only when its
 *    underlying price is within 3 % of the chart's price (a CFD / ETF on another scale would put the levels wrong).
 *  - Wall alerts: at every bar close, a rejection of a wall (reach it, close back inside) is announced through the
 *    Setups notifier, with entry / stop / targets; graded "aligned" when the ceiling or floor lines up with the wall.
 *
 * Levels refresh every 5 minutes (chain) and at every new session. Drawing is a chained chart.overlay.
 *
 * Usage (main.ts): mountIvWalls({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { fetchOptionChain, fetchStockOptionChain, OptionChainData } from '../analysis/options';
import { atmIv, containment, dailyHv, dailyWallStats, DayWallStats, expectedRange, fetchDvol, IvWalls, mmLevels, MmLevels, OhlcBar, realizedVol, sessionStart, wallSignal } from '../analysis/ivWalls';
import { PriceGrid } from '../core/types';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { newYorkOffsetMs } from '../feeds/vendors/common';
import { Notifier } from '../setups/notify';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';

/** Status text can carry server error messages (history fetch): never inserted as HTML. */
const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const KEY = 'trademax.ivWalls.v1';

interface Settings {
  walls: boolean;
  mm: boolean;
  alerts: boolean;
  /** Probability inside the walls (0.68 / 0.8 / 0.9 / 0.95). */
  prob: number;
  alignedOnly: boolean;
  /** Options ticker per chart symbol for stock / ETF / index markets (absent = from the symbol). */
  optTickers: Record<string, string>;
}
const DEFAULTS: Settings = { walls: false, mm: false, alerts: false, prob: 0.9, alignedOnly: false, optTickers: {} };

function load(): Settings {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>) };
  } catch {
    return { ...DEFAULTS };
  }
}

/** BTC / ETH symbols have a Deribit options chain. */
export function optionsCurrency(symbol: string): 'BTC' | 'ETH' | undefined {
  const s = symbol.toUpperCase();
  if (/BTC|XBT/.test(s)) return 'BTC';
  if (/ETH/.test(s)) return 'ETH';
  return undefined;
}

/** Cash-index CFD names → the yfinance index whose options share their price scale. */
const INDEX_OPTIONS: Array<[RegExp, string]> = [
  [/^(US500|SPX500|SPX|SP500|S&P500|USA500|US500CASH)\b/, '^SPX'],
  [/^(US100|NAS100|NDX|USTEC|NASDAQ100|USA100|US100CASH)\b/, '^NDX'],
];

/**
 * Where a symbol's options come from: Deribit (BTC / ETH), or yfinance through the OpenBB sidecar — the `override`
 * ticker when set, an S&P 500 / Nasdaq-100 cash-index CFD, or the base ticker of a symbol on a stocks feed
 * ("AAPL", "NASDAQ:AAPL", "AAPL.US", "AAPL-USD-PERP"). Futures and forex have no mapping (their scale differs).
 */
export function optionsSource(symbol: string, feedGroup = '', override = ''): { kind: 'deribit'; ccy: 'BTC' | 'ETH' } | { kind: 'stock'; ticker: string } | undefined {
  const o = override.trim().toUpperCase();
  if (o) return { kind: 'stock', ticker: o };
  const ccy = optionsCurrency(symbol);
  if (ccy) return { kind: 'deribit', ccy };
  const s = symbol.toUpperCase().replace(/^[A-Z]+:/, '');
  for (const [re, t] of INDEX_OPTIONS) if (re.test(s)) return { kind: 'stock', ticker: t };
  if (!/stock/i.test(feedGroup)) return undefined;
  const base = s.replace(/\.(US|O|N|K)$/, '').split(/[-/_ ]/)[0];
  return /^[A-Z]{1,5}(\.[A-Z])?$/.test(base) ? { kind: 'stock', ticker: base } : undefined;
}
const sourceKey = (src: ReturnType<typeof optionsSource>) => (!src ? '' : src.kind === 'deribit' ? `deribit:${src.ccy}` : `stock:${src.ticker}`);
const sourceName = (src: ReturnType<typeof optionsSource>) => (!src ? '' : src.kind === 'deribit' ? `Deribit ${src.ccy}` : `${src.ticker} options (yfinance via OpenBB)`);

export function mountIvWalls(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  const settings = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(settings));
    } catch {
      /* per-viewer convenience only */
    }
  };
  const notifier = new Notifier({ pushEvent: (e) => app.pushEvent(e) });

  let chain: { ccy: string; data: OptionChainData; at: number } | undefined;
  let chainErr = '';
  let loading = false;
  /** Last failed chain load: no automatic retry for a minute (a missing sidecar would otherwise be asked every second). */
  let failedAt = 0;
  const feedGroup = () => ((feedSel()?.selectedOptions[0]?.parentElement as HTMLOptGroupElement | null)?.label ?? '');
  const tickerFor = (sym: string) => settings.optTickers?.[sym] ?? '';
  const src = () => optionsSource(app.feed?.symbol ?? '', feedGroup(), tickerFor(app.feed?.symbol ?? ''));
  /** The chain of the chart's current market, when it is loaded and on the chart's price scale. */
  const liveChain = () => (chain && chain.ccy === sourceKey(src()) && !scaleError() ? chain : undefined);
  function scaleError(): string {
    if (!chain || !chain.ccy.startsWith('stock:')) return '';
    const last = app.fp?.bars.at(-1)?.close;
    if (!last || !(chain.data.spot > 0)) return '';
    const diff = Math.abs(chain.data.spot / last - 1);
    return diff > 0.03 ? `${chain.ccy.slice(6)} trades at ${fmt(chain.data.spot)}, the chart at ${fmt(last)} (${(diff * 100).toFixed(1)} % apart): its strikes are on another price scale — set the options ticker in ⚙ Levels` : '';
  }
  let walls: IvWalls | undefined;
  let mm: MmLevels = {};
  let sessStart = 0;
  let stats: ReturnType<typeof containment>;
  /** Wall test on ~180 days of daily candles (σ = DVOL at each day's open for BTC / ETH, else 20-day realised vol). */
  let daily: { key: string; stats?: DayWallStats; note: string; prob: number } = { key: '', note: '', prob: 0 };

  async function loadDaily(force = false): Promise<void> {
    const feed = app.feed;
    if (!feed || (!settings.walls && !settings.alerts)) return;
    const key = `${feedSel()?.value ?? ''}|${feed.symbol}`;
    if (!force && daily.key === key && daily.prob === settings.prob) return;
    daily = { key, note: 'Loading daily history…', prob: settings.prob };
    if (!hasHistory(feed)) {
      daily.note = 'This feed has no daily candle history in TradeMax, so the wall test uses the bars loaded on the chart.';
      return renderButtons();
    }
    try {
      const ccy = optionsCurrency(feed.symbol);
      const [bars, dvol] = await Promise.all([
        fetchHistoryBars(feed, 86_400_000, app.grid ?? new PriceGrid(1), 200),
        ccy ? fetchDvol(ccy).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      if (daily.key !== key) return;
      const days: OhlcBar[] = bars.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
      const useIv = !!dvol && dvol.size >= 5;
      // Venues start daily candles at different hours (Deribit 08:00 UTC): use the DVOL of that UTC day (known by its 00:00 open).
      const ivAt = (t: number) => dvol?.get(Math.floor(t / 86_400_000) * 86_400_000);
      const ivDays = useIv ? days.filter((d) => ivAt(d.t) !== undefined).length : 0;
      const iv = ivDays >= 5;
      daily.stats = dailyWallStats(days, (t, i) => (iv ? ivAt(t) : dailyHv(days, i, 20, yearDays())), { prob: settings.prob, yearDays: yearDays(), source: iv ? 'iv' : 'hv' });
      daily.note = daily.stats ? '' : `Only ${days.length} daily candles came back — not enough to test the walls.`;
    } catch (e) {
      daily.note = `Daily history unavailable (${String((e as Error)?.message ?? e)}); using the bars loaded on the chart.`;
    }
    renderButtons();
  }
  let lastBar = 0;
  const alerted = new Set<string>();

  const feedSel = () => document.getElementById('feed') as HTMLSelectElement | null;
  const aroundTheClock = () => {
    const opt = feedSel()?.selectedOptions[0];
    const group = (opt?.parentElement as HTMLOptGroupElement | null)?.label ?? '';
    return /crypto/i.test(group) || !!optionsCurrency(app.feed?.symbol ?? '');
  };
  const sessKind = () => (aroundTheClock() ? 'utc' : 'cme') as 'utc' | 'cme';
  const yearDays = () => (sessKind() === 'utc' ? 365 : 252);
  const closedBars = (): OhlcBar[] => (app.fp?.bars ?? []).slice(0, -1).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  const fmt = (p: number) => (p >= 1000 ? p.toLocaleString(undefined, { maximumFractionDigits: 1 }) : p.toPrecision(6));

  async function refreshChain(force = false): Promise<void> {
    const source = src();
    const key = sourceKey(source);
    if (!source || loading || (!settings.walls && !settings.mm && !settings.alerts)) return;
    // Deribit every 5 min; a stock chain (thousands of contracts, slower provider) every 15 min.
    const maxAge = source.kind === 'deribit' ? 5 * 60_000 : 15 * 60_000;
    if (!force && chain && chain.ccy === key && Date.now() - chain.at < maxAge) return;
    if (!force && Date.now() - failedAt < 60_000) return;
    loading = true;
    if (source.kind === 'stock' && !chain) {
      chainErr = `loading ${source.ticker} options (the OpenBB sidecar can take a minute to start)…`;
      renderButtons();
    }
    try {
      const data = source.kind === 'deribit' ? await fetchOptionChain(source.ccy) : await fetchStockOptionChain(source.ticker);
      if (sourceKey(src()) === key) chain = { ccy: key, data, at: Date.now() };
      chainErr = '';
      failedAt = 0;
    } catch (e) {
      failedAt = Date.now();
      chainErr = `options chain unavailable (${String((e as Error)?.message ?? e)})`;
    } finally {
      loading = false;
      recompute();
    }
  }

  /** Walls for the current session + ceiling / floor + historical containment. */
  function recompute(): void {
    const bars = closedBars();
    const forming = app.fp?.bars.at(-1);
    const now = forming?.start ?? Date.now();
    const kind = sessKind();
    const startOf = (ts: number) => sessionStart(ts, kind, newYorkOffsetMs);
    sessStart = startOf(now);
    const first = (app.fp?.bars ?? []).find((b) => b.start >= sessStart);
    const anchor = first?.open ?? bars.at(-1)?.c;
    walls = undefined;
    const ch = liveChain();
    // The ceiling / floor come from the options chain alone; the walls also need the session open.
    mm = ch ? mmLevels(ch.data.options, ch.data.spot, Date.now()) : {};
    if (anchor) {
      const iv = ch ? atmIv(ch.data.options, Date.now()) : undefined;
      const tf = app.cfg.timeframeMs;
      const hv = realizedVol(bars, tf, { yearDays: yearDays() });
      const sigma = iv?.iv ?? hv;
      if (sigma) walls = expectedRange(anchor, sigma, { prob: settings.prob, yearDays: yearDays(), source: iv ? 'iv' : 'hv' });
      // How often past loaded sessions really stayed inside (realised vol of the bars before each session).
      stats = containment(bars, startOf, (s) => realizedVol(bars.filter((b) => b.t < s), tf, { yearDays: yearDays() }), { prob: settings.prob, yearDays: yearDays() });
    }
    app.dirty = true;
    renderButtons();
  }

  function checkSignal(): void {
    const all = app.fp?.bars;
    if (!all || all.length < 2) return;
    const closed = all[all.length - 2];
    if (closed.start === lastBar) return;
    lastBar = closed.start;
    if (all[all.length - 1].start >= sessStart + 86_400_000 || !walls) recompute();
    if (!settings.alerts || !walls || app.replaying) return;
    const sig = wallSignal(closedBars(), walls, mm, { alignedOnly: settings.alignedOnly });
    if (!sig) return;
    const key = `${sessStart}:${sig.dir}`;
    if (alerted.has(key)) return;
    alerted.add(key);
    const side = sig.dir === 'short' ? 'upper' : 'lower';
    const lvl = sig.aligned ? ` + ${sig.dir === 'short' ? 'ceiling' : 'floor'} ${fmt(sig.level!)}` : '';
    const text =
      `${sig.dir.toUpperCase()} — rejected the ${side} IV wall ${fmt(sig.wall)}${lvl}. Entry ${fmt(sig.entry)}, stop ${fmt(sig.stop)}, ` +
      `targets ${sig.targets.map(fmt).join(' / ') || '—'}. ${walls.source === 'hv' ? 'Walls from realised vol (estimate).' : `IV ${(walls.sigma * 100).toFixed(1)}%.`}`;
    notifier.custom({
      type: 'triggered',
      title: `IV wall${sig.aligned ? ' + MM level' : ''} · ${app.feed?.symbol ?? '—'}`,
      text,
      tag: `ivwall-${sig.dir}`,
      ts: closed.start,
      source: 'TradeMax IV walls',
    });
  }

  // ── Overlay (chained) ──
  const prev = chart.overlay;
  chart.overlay = (g: CanvasRenderingContext2D, tr: ChartTransform) => {
    prev?.(g, tr);
    const showWalls = settings.walls && !!walls;
    const showMm = settings.mm && (mm.ceiling !== undefined || mm.floor !== undefined || mm.callOiWall !== undefined || mm.putOiWall !== undefined);
    if (!showWalls && !showMm) return;
    const top = tr.priceTop ?? 0;
    const x0 = Math.max(0, Math.min(tr.plotRight, tr.tsToX(sessStart)));
    const x1 = tr.plotRight;
    g.save();
    g.beginPath();
    g.rect(0, top, x1, tr.priceBottom - top);
    g.clip();
    const offEdge = { top: 0, bottom: 0 };
    const line = (p: number, color: string, label: string, dash: number[], width = 1.5) => {
      const y = Math.round(tr.pToY(p)) + 0.5;
      if (y < top + 2 || y > tr.priceBottom - 2) {
        // Off-screen: pin the label to the edge with an arrow and the distance from the last price.
        const last = app.fp?.bars.at(-1)?.close;
        const dist = last ? ` (${p > last ? '+' : ''}${(((p - last) / last) * 100).toFixed(2)}%)` : '';
        const text = `${y < top ? '▲' : '▼'} ${label}${dist}`;
        g.font = '600 10px system-ui, sans-serif';
        const w = g.measureText(text).width + 8;
        const ey = y < top ? top + 9 + offEdge.top++ * 16 : tr.priceBottom - 9 - offEdge.bottom++ * 16;
        const lx = Math.max(4, x1 - w - 70);
        g.globalAlpha = 0.85;
        g.fillStyle = color;
        g.fillRect(lx, ey - 7, w, 14);
        g.globalAlpha = 1;
        g.fillStyle = '#111';
        g.textBaseline = 'middle';
        g.textAlign = 'left';
        g.fillText(text, lx + 4, ey);
        return;
      }
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
      g.setLineDash([]);
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(label).width + 8;
      const lx = Math.max(x0 + 4, x1 - w - 70);
      g.fillStyle = color;
      g.fillRect(lx, y - 8, w, 15);
      g.fillStyle = '#111';
      g.textBaseline = 'middle';
      g.textAlign = 'left';
      g.fillText(label, lx + 4, y);
    };
    const near = (a?: number, b?: number) => a !== undefined && b !== undefined && Math.abs(a - b) <= b * 0.004;
    if (showWalls && walls) {
      const src = walls.source === 'iv' ? `IV ${(walls.sigma * 100).toFixed(0)}%` : `HV ${(walls.sigma * 100).toFixed(0)}% ≈`;
      const pct = Math.round(walls.prob * 100);
      // Wall + MM level lined up: a soft band so the confluence stands out.
      for (const [wl, lv] of [[walls.upper, mm.ceiling], [walls.lower, mm.floor]] as Array<[number, number | undefined]>) {
        if (!showMm || !near(lv, wl)) continue;
        const ya = tr.pToY(wl);
        const yb = tr.pToY(lv!);
        g.fillStyle = 'rgba(242,183,5,0.16)';
        g.fillRect(x0, Math.min(ya, yb) - 3, x1 - x0, Math.abs(ya - yb) + 6);
      }
      line(walls.upper, '#f2b705', `IV wall ${pct}% ${fmt(walls.upper)} · ${src}`, [6, 4], 2);
      line(walls.lower, '#f2b705', `IV wall ${pct}% ${fmt(walls.lower)} · ${src}`, [6, 4], 2);
      line(walls.anchor, 'rgba(242,183,5,0.55)', `Session open ${fmt(walls.anchor)}`, [2, 4], 1);
    }
    if (showMm) {
      if (mm.ceiling !== undefined) line(mm.ceiling, '#ef5350', `MM ceiling (call wall) ${fmt(mm.ceiling)}`, [], 1.5);
      if (mm.floor !== undefined) line(mm.floor, '#26a69a', `MM floor (put wall) ${fmt(mm.floor)}`, [], 1.5);
      // Open-interest walls (drawn only where they differ from the gamma walls).
      if (mm.callOiWall !== undefined && mm.callOiWall !== mm.ceiling) line(mm.callOiWall, '#ff8a80', `Call OI wall ${fmt(mm.callOiWall)}`, [3, 3], 1.2);
      if (mm.putOiWall !== undefined && mm.putOiWall !== mm.floor) line(mm.putOiWall, '#80cbc4', `Put OI wall ${fmt(mm.putOiWall)}`, [3, 3], 1.2);
    }
    g.restore();
  };

  // ── Ribbon: Tools → Options levels ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="toolsR"]');
  const group = document.createElement('div');
  group.className = 'rgroup';
  group.innerHTML =
    `<div class="rrow">` +
    `<button class="rbig" id="ivWallsBtn"><span>🧱</span>IV walls</button>` +
    `<button class="rbig" id="mmLevelsBtn"><span>⚖</span>Ceiling / Floor</button>` +
    `<button class="rbig" id="ivAlertsBtn"><span>🔔</span>Wall alerts</button>` +
    `<button class="rbig" id="ivSetBtn" title="IV walls settings and how often price stayed inside"><span>⚙</span>Levels</button>` +
    `</div><div class="rcap">Options levels</div>`;
  pane?.append(group);
  // References kept from creation: the ribbon dropdowns later move these buttons out of `group` into a menu.
  const btns = new Map([...group.querySelectorAll<HTMLButtonElement>('button[id]')].map((b) => [b.id, b]));
  const btn = (id: string) => btns.get(id)!;

  const pop = document.createElement('div');
  pop.className = 'net-pop';
  pop.hidden = true;
  document.body.append(pop);

  function renderButtons(): void {
    const source = src();
    const scale = scaleError();
    const oi = mm.callOiWall !== undefined || mm.putOiWall !== undefined ? ` · OI walls: calls ${mm.callOiWall !== undefined ? fmt(mm.callOiWall) : '—'} / puts ${mm.putOiWall !== undefined ? fmt(mm.putOiWall) : '—'}` : '';
    btn('ivWallsBtn').classList.toggle('active', settings.walls);
    btn('mmLevelsBtn').classList.toggle('active', settings.mm);
    btn('ivAlertsBtn').classList.toggle('active', settings.alerts);
    btn('ivWallsBtn').title = walls
      ? `IV walls ${Math.round(walls.prob * 100)}%: ${fmt(walls.lower)} – ${fmt(walls.upper)} from the session open ${fmt(walls.anchor)} · ${walls.source === 'iv' ? `implied vol ${(walls.sigma * 100).toFixed(1)}% (${sourceName(source)}, ATM)` : `realised vol ${(walls.sigma * 100).toFixed(1)}% of the loaded bars (estimate — no options chain for this market)`}`
      : 'IV walls: the expected range for today from implied (or historical) volatility. Press Start first.';
    btn('mmLevelsBtn').title = !source
      ? 'Ceiling / Floor needs an options chain: BTC and ETH (Deribit), stocks / ETFs / S&P 500 / Nasdaq-100 (yfinance via the OpenBB sidecar). None for this market — set an options ticker in ⚙ Levels.'
      : chainErr
        ? `Ceiling / Floor: ${chainErr}`
        : scale
          ? `Ceiling / Floor: ${scale}`
          : `Market-maker ceiling (call wall) ${mm.ceiling !== undefined ? fmt(mm.ceiling) : '—'} · floor (put wall) ${mm.floor !== undefined ? fmt(mm.floor) : '—'} — naive dealer gamma (${sourceName(source)}, expiries ≤ 7 days); dealer positioning is assumed${oi}.`;
    btn('ivAlertsBtn').title = 'Alert when price rejects an IV wall (reaches it and closes back inside), with entry, stop and targets; stronger when the ceiling / floor lines up.';
    if (!pop.hidden) renderPop();
  }

  function renderPop(): void {
    const source = src();
    const has = !!liveChain();
    const pctTxt = `${Math.round(settings.prob * 100)}%`;
    const d = daily.stats;
    const st = d
      ? `<b>Last ${d.days} days</b> (daily candles, σ = ${d.source === 'iv' ? `Deribit DVOL implied vol at each day's open` : '20-day realised vol before each day'}): price stayed inside the ${pctTxt} walls on <b>${d.inside} days (${Math.round(d.rate * 100)}%)</b>. ` +
        (d.touched ? `On the ${d.touched} days that reached a wall, <b>${d.closedInside} (${Math.round((d.closedInside / d.touched) * 100)}%) closed back inside</b> — the reversal this strategy trades.` : 'No day reached a wall.')
      : daily.note && !stats
        ? daily.note
        : stats
      ? `${daily.note ? `${daily.note} ` : ''}${stats.inside} of ${stats.sessions} loaded sessions (${Math.round(stats.rate * 100)}%) stayed inside their ${pctTxt} walls (realised-vol walls).`
      : 'Press Start: the wall test loads about 180 days of daily candles for this market.';
    pop.innerHTML = `
      <h4>IV walls & Ceiling / Floor</h4>
      <p class="muted">Walls = session open × e<sup>±z·σ·√(1/${yearDays()})</sup>. ${has ? `σ = ${escHtml(sourceName(source))} at-the-money implied vol (nearest expiry); ceiling / floor = call / put gamma walls; OI walls = most open calls / puts.` : `No options chain in use${chainErr || scaleError() ? ` (${escHtml(chainErr || scaleError())})` : ''}: σ = realised volatility of the loaded bars (estimate); ceiling / floor unavailable.`}</p>
      <label title="yfinance ticker of the options to use for this market, e.g. SPY, QQQ, AAPL, ^SPX. Empty = from the chart symbol (stocks feeds, US500 / US100 cash indices).">Options ticker <input id="ivTicker" value="${escHtml(tickerFor(app.feed?.symbol ?? ''))}" placeholder="${escHtml(source?.kind === 'stock' ? source.ticker : 'auto')}" style="width:80px" spellcheck="false"></label>
      <label>Probability inside <select id="ivProb">${[0.68, 0.8, 0.9, 0.95].map((p) => `<option value="${p}"${p === settings.prob ? ' selected' : ''}>${Math.round(p * 100)}%</option>`).join('')}</select></label>
      <label><input type="checkbox" id="ivAligned"${settings.alignedOnly ? ' checked' : ''}> Alert only when the ceiling / floor lines up with the wall</label>
      <p>${escHtml(st)}</p>
      <p class="muted">Reversal rule: a closed bar reaches the wall and closes back inside → entry at the close, stop beyond the bar's extreme, targets halfway to the session open and the open. Not a guarantee — the percentage assumes the volatility estimate is right.</p>
      <button id="ivRefresh">Refresh now</button>`;
    pop.querySelector<HTMLSelectElement>('#ivProb')!.onchange = (e) => {
      settings.prob = Number((e.target as HTMLSelectElement).value);
      save();
      recompute();
    };
    pop.querySelector<HTMLInputElement>('#ivAligned')!.onchange = (e) => {
      settings.alignedOnly = (e.target as HTMLInputElement).checked;
      save();
    };
    pop.querySelector<HTMLInputElement>('#ivTicker')!.onchange = (e) => {
      const v = (e.target as HTMLInputElement).value.trim().toUpperCase();
      const sym = app.feed?.symbol ?? '';
      settings.optTickers = { ...(settings.optTickers ?? {}) };
      if (/^\^?[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(v)) settings.optTickers[sym] = v;
      else delete settings.optTickers[sym];
      save();
      chain = undefined;
      chainErr = '';
      void refreshChain(true);
    };
    pop.querySelector<HTMLButtonElement>('#ivRefresh')!.onclick = () => void refreshChain(true);
  }

  const toggle = (k: 'walls' | 'mm' | 'alerts') => () => {
    settings[k] = !settings[k];
    save();
    void refreshChain();
    recompute();
  };
  btn('ivWallsBtn').addEventListener('click', toggle('walls'));
  btn('mmLevelsBtn').addEventListener('click', toggle('mm'));
  btn('ivAlertsBtn').addEventListener('click', toggle('alerts'));
  // Wall alerts draw nothing on the chart and stay as they are.
  const layerOff = (k: 'walls' | 'mm') => () => {
    settings[k] = false;
    save();
    recompute();
  };
  registerChartLayer('ivWalls', { label: 'IV walls', isOn: () => settings.walls, off: layerOff('walls') });
  registerChartLayer('mmLevels', { label: 'Ceiling / Floor', isOn: () => settings.mm, off: layerOff('mm') });
  btn('ivSetBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
    if (pop.hidden) return;
    renderPop();
    const r = btn('ivSetBtn').getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(innerWidth - 380, r.left))}px`;
    pop.style.top = `${r.bottom + 6}px`;
  });
  const outside = (e: MouseEvent) => {
    if (!pop.hidden && !pop.contains(e.target as Node) && !(e.target as HTMLElement).closest('#ivSetBtn')) pop.hidden = true;
  };
  document.addEventListener('click', outside);

  let lastSymbol = '';
  const timer = setInterval(() => {
    const sym = app.feed?.symbol ?? '';
    if (sym !== lastSymbol) {
      lastSymbol = sym;
      daily = { key: '', note: '', prob: 0 };
      chain = undefined;
      chainErr = '';
      alerted.clear();
      lastBar = 0;
      recompute();
    }
    void refreshChain();
    void loadDaily();
    checkSignal();
  }, 1000);
  renderButtons();
  return {
    destroy() {
      clearInterval(timer);
      document.removeEventListener('click', outside);
      group.remove();
      pop.remove();
    },
  };
}
