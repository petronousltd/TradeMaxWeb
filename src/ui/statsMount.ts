/**
 * Stats tab — the no-chart trading desk (Microstructure Lab, López de Prado 2011).
 *
 * One page of tables and a decision flow chart that answers, for the chart's asset:
 *   1. Who is positioned (CFTC COT: hedge funds, asset managers, dealers, retail; crypto: top traders vs the crowd)
 *   2. Who is trading right now (the tape split into block / institutional / active / retail prints)
 *   3. Is the flow informed (VPIN, its CDF and alerts on equal-volume buckets)
 *   4. Is the market stable (VAR(1) eigenvalues, crash score, Hurst, ADF, half-life)
 *   5. What the models say, weighted by their own PSR on past data, with the vetoes
 *   6. What to do: side, entry, stop, target, time stop and size, with the reason
 * Plus the toxicity board for a watchlist, the strategy scorecard (PSR, MinTRL, out-of-sample) and a signal log.
 * Signals only: nothing here places an order.
 */
import { fetchCalendar, type CalendarEvent } from '../analysis/calendar';
import { assetCurrencies, isSynthetic, surprise, toNewsEvent } from '../analysis/newsImpact';
import type { OrderflowApp } from '../app';
import { calcFutRoot, FUT_SPECS } from '../exec/sizeCalc';
import { cotHistoryUrl, filterCotText, GROUP_LABEL, parseCot, summarizeCot, unzipFirst, type CotRow, type CotSummary } from '../positioning/cot';
import { publicFetch } from '../feeds/publicRest';
import { fetchCrowd, type CrowdSnapshot } from '../positioning/crowd';
import { fetchSymbols, type SymbolInfo } from '../feeds/symbols';
import { loadRange } from '../report/data';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { enableSectionWindows } from './sectionWindows';
import { popOutTab } from './tabPopout';
import { alertLevel, pairStats, surpriseIndex, ratePath, meetingOdds, FUT_MONTH_CODE, type SurpriseObs, detectTrap, TRAP_LABEL, type Trap, type TrapMode, corrMatrix, volCone, seasonality, dailySigma, tradeSetup, type TradeSetup, type HorizonRow, sessionLevels, type ProfileLevels, fingerprint, HORIZON_LABEL, horizonOutlook, type Evidence, type HorizonId, type MarketState as MkState, flowByTier, fmtNum, MARKET_LABEL, MARKET_PLAY, MODEL_LABEL, ML_DEFAULTS, runLab, TIER_LABEL, type Fingerprint, type LabResult, type MarketState, type MlBar, type MlConfig, type Print, type TierFlow } from '../stats/microlab';

const KEY = 'trademax.stats.v1';
const LOG_KEY = 'trademax.stats.log.v1';
const COT_KEY = 'trademax.stats.cot.v1';
/** Per-market COT rows fetched from cftc.gov (refreshed when older than 1 day). */
const COT_CACHE = 'trademax.stats.cotcache.v1';

interface StatsUi {
  days: number;
  bucketsPerDay: number;
  bvcDist: 'normal' | 't';
  equity: number;
  riskPct: number;
  watch: string[];
  auto: boolean;
  /** Asset analysed ('' = follow the chart). */
  symbol: string;
  /** Draw the Stats layer on the chart. */
  onChart: boolean;
  /** Scanner sort. */
  scanSort: 'tox' | 'now' | 'day' | 'week' | 'month' | 'year';
  /** What the scanner covers: 'one' (the selected asset), 'list' (my list), 'all' (every asset on the feed) or 'm:<market>'. */
  scanScope: string;
  /** Most active N assets for 'all' / market scans. */
  scanTop: number;
  /** Desktop alerts on a new LONG / SHORT, VPIN CDF ≥ 0.90 and a high-impact news window. */
  alerts: boolean;
  /** Traps: off, warn (flag them, stops past nearby swings) or trade (also fade a fresh trap). */
  traps: TrapMode;
  /** Show planned (not yet signalled) setups; off = live signals and trap trades only. */
  plans: boolean;
}
const DEF: StatsUi = { days: 5, bucketsPerDay: 50, bvcDist: 'normal', equity: 100_000, riskPct: 1, watch: [], auto: true, symbol: '', onChart: false, scanSort: 'week', scanScope: 'list', scanTop: 25, alerts: false, traps: 'warn', plans: true };

const loadUi = (): StatsUi => {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<StatsUi>;
    const n = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
    return {
      days: n(raw.days, DEF.days, 1, 30),
      bucketsPerDay: n(raw.bucketsPerDay, DEF.bucketsPerDay, 10, 400),
      bvcDist: raw.bvcDist === 't' ? 't' : 'normal',
      equity: n(raw.equity, DEF.equity, 100, 1e9),
      riskPct: n(raw.riskPct, DEF.riskPct, 0.05, 10),
      watch: Array.isArray(raw.watch) ? raw.watch.filter((s): s is string => typeof s === 'string').slice(0, 12) : [],
      auto: raw.auto !== false,
      symbol: typeof raw.symbol === 'string' ? raw.symbol.trim().slice(0, 40) : '',
      onChart: raw.onChart === true,
      scanScope: typeof raw.scanScope === 'string' && /^(one|list|all|m:.{1,40})$/.test(raw.scanScope) ? raw.scanScope : 'list',
      scanTop: n(raw.scanTop, DEF.scanTop, 5, 200),
      alerts: raw.alerts === true,
      plans: raw.plans !== false,
      traps: raw.traps === 'off' || raw.traps === 'trade' ? raw.traps : 'warn',
      scanSort: (['tox', 'now', 'day', 'week', 'month', 'year'] as const).includes(raw.scanSort as never) ? (raw.scanSort as StatsUi['scanSort']) : 'week',
    };
  } catch {
    return { ...DEF };
  }
};

interface LogRow {
  ts: number;
  symbol: string;
  side: string;
  score: number;
  reason: string;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fx = (x: number | undefined, d = 2) => (x === undefined || !Number.isFinite(x) ? '–' : x.toFixed(d));
const pc = (x: number | undefined, d = 0) => (x === undefined || !Number.isFinite(x) ? '–' : `${(x * 100).toFixed(d)}%`);
/** Signed compact number: +1.2K / −350. */
const sg = (x: number) => (Number.isFinite(x) ? `${x > 0 ? '+' : x < 0 ? '−' : ''}${fmtNum(Math.abs(x))}` : '–');
const tm = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const dt = (t: number) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const cls = (x: number) => (x > 0 ? 'stx-pos' : x < 0 ? 'stx-neg' : '');
const ALERT_TXT = ['normal', 'elevated', 'high', 'extreme'];
const ALERT_CLS = ['stx-ok', 'stx-warn', 'stx-hot', 'stx-bad'];

/** COT market names on the CFTC reports for a futures root (TFF = financials, Legacy = commodities). */
const COT_MARKET: Record<string, { q: string; ds: 'tff' | 'legacy' }> = {
  ES: { q: 'E-MINI S&P 500 -', ds: 'tff' },
  NQ: { q: 'NASDAQ MINI', ds: 'tff' },
  YM: { q: 'DJIA x $5', ds: 'tff' },
  RTY: { q: 'RUSSELL E-MINI', ds: 'tff' },
  '6E': { q: 'EURO FX -', ds: 'tff' },
  '6B': { q: 'BRITISH POUND', ds: 'tff' },
  '6J': { q: 'JAPANESE YEN', ds: 'tff' },
  '6A': { q: 'AUSTRALIAN DOLLAR', ds: 'tff' },
  '6C': { q: 'CANADIAN DOLLAR', ds: 'tff' },
  ZN: { q: 'UST 10Y NOTE', ds: 'tff' },
  ZB: { q: 'UST BOND', ds: 'tff' },
  ZF: { q: 'UST 5Y NOTE', ds: 'tff' },
  ZT: { q: 'UST 2Y NOTE', ds: 'tff' },
  BTC: { q: 'BITCOIN - CHICAGO MERCANTILE', ds: 'tff' },
  ETH: { q: 'ETHER CASH SETTLED', ds: 'tff' },
  CL: { q: 'CRUDE OIL, LIGHT SWEET', ds: 'legacy' },
  NG: { q: 'NAT GAS NYME', ds: 'legacy' },
  GC: { q: 'GOLD - COMMODITY EXCHANGE', ds: 'legacy' },
  SI: { q: 'SILVER - COMMODITY EXCHANGE', ds: 'legacy' },
  HG: { q: 'COPPER', ds: 'legacy' },
  ZC: { q: 'CORN - CHICAGO BOARD', ds: 'legacy' },
  ZS: { q: 'SOYBEANS - CHICAGO BOARD', ds: 'legacy' },
  ZW: { q: 'WHEAT-SRW', ds: 'legacy' },
};
/** Spot / CFD names → the futures whose COT describes them. */
const SPOT_TO_ROOT: Array<[RegExp, string]> = [
  [/^(FRX)?EUR\/?USD/i, '6E'],
  [/^(FRX)?GBP\/?USD/i, '6B'],
  [/^(FRX)?USD\/?JPY/i, '6J'],
  [/^(FRX)?AUD\/?USD/i, '6A'],
  [/^(FRX)?USD\/?CAD/i, '6C'],
  [/^((FRX)?XAU|GOLD)/i, 'GC'],
  [/^((FRX)?XAG|SILVER)/i, 'SI'],
  [/^(US500|SPX|SP500|OTC_SPC)/i, 'ES'],
  [/^(NAS100|US100|NDX|OTC_NDX)/i, 'NQ'],
  [/^(US30|DJI|OTC_DJI)/i, 'YM'],
  [/^(CRY)?(BTC|XBT)/i, 'BTC'],
  [/^(CRY)?ETH/i, 'ETH'],
  [/^(USOIL|WTI|XTIUSD)/i, 'CL'],
];
const cotRootOf = (sym: string): string | undefined => {
  const r = calcFutRoot(sym);
  if (r && COT_MARKET[r]) return r;
  const m = r?.replace(/^M/, '');
  if (m && COT_MARKET[m]) return m;
  return SPOT_TO_ROOT.find(([re]) => re.test(sym.replace(/[-_\s]/g, '')))?.[1];
};
const isCrypto = (sym: string) => /^(cry)?(BTC|ETH|SOL|XRP|BNB|DOGE|ADA|AVAX|LINK|LTC|DOT|TON|SUI|PEPE)[-/]?(USDT|USDC|USD|PERP)?/i.test(sym);

export function mountStats(ctx: { app: OrderflowApp; chart?: ChartView }): void {
  const { app, chart } = ctx;
  const U = loadUi();
  const saveUi = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(U));
    } catch {
      /* storage unavailable */
    }
  };
  let log: LogRow[] = [];
  try {
    log = (JSON.parse(localStorage.getItem(LOG_KEY) ?? '[]') as LogRow[]).filter((l) => l && typeof l.ts === 'number').slice(-300);
  } catch {
    log = [];
  }
  let cotRows: CotRow[] = [];
  try {
    const txt = localStorage.getItem(COT_KEY);
    if (txt) cotRows = parseCot(txt);
  } catch {
    cotRows = [];
  }

  // ── State ──
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  const chartSym = () => (document.getElementById('symbol') as HTMLInputElement | null)?.value?.trim() ?? '';
  /** The asset under analysis: the one picked in the Stats header, else the chart's. */
  const target = () => U.symbol || chartSym();
  let sym = '';
  let lab: LabResult | undefined;
  let dailyCloses: number[] = [];
  /** Daily bars with times, per symbol (seasonality). */
  const dailyBars = new Map<string, Array<{ t: number; c: number }>>();
  /** Daily closes of two assets on the UTC days both have a bar, oldest first. */
  const alignDaily = (a: string, b: string): [number[], number[]] | undefined => {
    const A = dailyBars.get(a);
    const B = dailyBars.get(b);
    if (!A?.length || !B?.length) return undefined;
    const mb = new Map(B.map((x) => [Math.floor(x.t / 86_400_000), x.c]));
    const xa: number[] = [];
    const xb: number[] = [];
    for (const x of A) {
      const v = mb.get(Math.floor(x.t / 86_400_000));
      if (v !== undefined) {
        xa.push(x.c);
        xb.push(v);
      }
    }
    return [xa, xb];
  };
  let lastBars: MlBar[] = [];
  let flow: ReturnType<typeof flowByTier>;
  let fprint: Fingerprint | undefined;
  let flowNote = '';
  let srcNote = '';
  let cot: { root?: string; sum?: CotSummary; err?: string; loading?: boolean } = {};
  let crowd: { snap?: CrowdSnapshot; err?: string } = {};
  /** Every asset on the chart's feed (venue list), for the picker and the scanner. */
  let feedSyms: { kind: string; list: SymbolInfo[]; loading?: boolean; err?: string } = { kind: '', list: [] };
  let scan = { running: false, done: 0, total: 0, at: 0 };
  let scanCtl: AbortController | undefined;
  let board: Array<{ symbol: string; r?: LabResult; err?: string; closes?: number[]; bars?: MlBar[] }> = [];
  const loadFeedSyms = async () => {
    const k = kindNow();
    if (feedSyms.loading || (feedSyms.kind === k && feedSyms.list.length)) return;
    feedSyms = { kind: k, list: [], loading: true };
    try {
      const l = await fetchSymbols(k);
      feedSyms = { kind: k, list: l.symbols, err: l.fallback ? l.error || 'live list unavailable: showing the built-in list' : undefined };
    } catch (e) {
      feedSyms = { kind: k, list: [], err: String((e as Error)?.message ?? e) };
    }
    render();
  };
  const symName = (x: string) => {
    const i = feedSyms.list.find((y) => y.symbol === x);
    return i?.name || (i?.base && i?.quote ? `${i.base}/${i.quote}` : '');
  };
  /** The venue's market groups with their sizes (Deriv: forex, indices, synthetic_index, …). */
  const markets = () => {
    const m = new Map<string, number>();
    for (const x of feedSyms.list) m.set(x.market || 'other', (m.get(x.market || 'other') ?? 0) + 1);
    return [...m.entries()];
  };
  /** Assets the scanner covers now (the selected one always first). */
  const scanSymbols = (): string[] => {
    const sc = U.scanScope;
    let out: string[];
    if (sc === 'one') out = [];
    else if (sc === 'list') out = U.watch;
    else {
      const pool = sc === 'all' ? feedSyms.list : feedSyms.list.filter((x) => (x.market || 'other') === sc.slice(2));
      // The venue's own order is by activity / volume; keep the most active N.
      out = [...pool].sort((a, b) => (b.quoteVolume ?? b.activity ?? 0) - (a.quoteVolume ?? a.activity ?? 0)).slice(0, U.scanTop).map((x) => x.symbol);
    }
    return [...new Set([sym, ...out])].filter(Boolean);
  };
  let renderTimer = 0;
  const renderSoon = () => {
    if (renderTimer) return;
    renderTimer = window.setTimeout(() => {
      renderTimer = 0;
      render();
    }, 300);
  };
  /** Runs the engine on every asset in scope, 3 at a time; results stay until the next scan. */
  /** Peers for CORR / RV when the scanner has too few assets: the most active symbols of the same market (else all), plus my list. */
  const peerSymbols = (): string[] => {
    const mine = feedSyms.list.find((x) => x.symbol === sym)?.market || 'other';
    const same = feedSyms.list.filter((x) => (x.market || 'other') === mine && x.symbol !== sym);
    const pool = same.length >= 3 ? same : feedSyms.list.filter((x) => x.symbol !== sym);
    const top = [...pool].sort((a, b) => (b.quoteVolume ?? b.activity ?? 0) - (a.quoteVolume ?? a.activity ?? 0)).slice(0, 12).map((x) => x.symbol);
    return [...new Set([sym, ...U.watch, ...top])].filter(Boolean);
  };
  /** Peers already requested for this symbol (auto-load once per symbol). */
  let peersFor = '';
  const needPeers = () => board.filter((b) => b.symbol !== sym && (b.closes?.length ?? 0) >= 30).length < 2;
  const loadPeers = () => {
    peersFor = sym;
    void runScan(peerSymbols());
  };
  const autoPeers = () => {
    if (peersFor === sym || !needPeers() || !feedSyms.list.length) return;
    // Mark first: a rescan started meanwhile (scope change, refresh) then keeps the peers instead of dropping them.
    peersFor = sym;
    setTimeout(() => void runScan(peerSymbols()), 50);
  };
  const peersMsg = (what: string) =>
    scan.running
      ? `<p class="stx-m">Loading daily history for ${scan.total} peer assets… ${scan.done}/${scan.total}</p>`
      : !feedSyms.list.length
        ? `<p class="stx-m">Waiting for this feed's symbol list to load peers for ${what}…</p>`
        : `<p class="stx-m">${what} needs other assets with daily history. <button type="button" data-st-act="peers">Load peers (same market)</button> or add assets to the scanner.</p>`;
  const runScan = async (override?: string[]) => {
    scanCtl?.abort();
    const ctlS = new AbortController();
    scanCtl = ctlS;
    const own = scanSymbols();
    const list = override ?? (peersFor === sym && own.length < 3 ? peerSymbols() : own);
    const old = new Map(board.map((b) => [b.symbol, b]));
    board = list.map((x) => (x === sym ? { symbol: x, r: lab, closes: dailyCloses, bars: lastBars } : (old.get(x) ?? { symbol: x })));
    const todo = list.filter((x) => x !== sym);
    scan = { running: todo.length > 0, done: 0, total: todo.length, at: scan.at };
    render();
    let next = 0;
    const worker = async () => {
      while (next < todo.length && !ctlS.signal.aborted) {
        const x = todo[next++];
        const row = board.find((b) => b.symbol === x);
        try {
          const now = Date.now();
          const [r, cl] = await Promise.all([loadRange(kindNow(), x, 60_000, now - U.days * 86_400_000, now, ctlS.signal), daily(x, ctlS.signal)]);
          const bs = r.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }));
          if (row) Object.assign(row, { r: runLab(bs, cl, { ...cfg(), pointValue: 1 }), closes: cl, bars: bs, err: undefined });
        } catch (e) {
          if (row && !ctlS.signal.aborted) row.err = String((e as Error)?.message ?? e);
        }
        scan.done++;
        renderSoon();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (!ctlS.signal.aborted) {
      scan.running = false;
      scan.at = Date.now();
      render();
    }
  };
  /** Economic calendar for the asset's currencies: sign = how a beat for that currency moves this asset. */
  interface NewsRow {
    ev: CalendarEvent;
    sign: 1 | -1;
    /** +1 / −1: the release moved this asset up / down by its surprise (actual vs forecast); undefined until released. */
    effect?: 1 | -1 | 0;
  }
  let news: { rows: NewsRow[]; err?: string; none?: string; loading?: boolean } = { rows: [] };
  /** Every released number in the calendar (all currencies), for the surprise index. */
  let surpriseObs: SurpriseObs[] = [];
  /** Upcoming FOMC decision from the calendar (for the next-meeting odds). */
  let fomcNext: number | undefined;
  // ── WIRP: Fed funds futures path (Yahoo spark quotes) + the effective rate (New York Fed) ──
  let rates: { at: number; loading?: boolean; err?: string; effr?: number; effrDate?: string; target?: [number, number]; quotes: Array<{ month: number; price: number; sym: string }> } = { at: 0, quotes: [] };
  const loadRates = async () => {
    if (rates.loading || Date.now() - rates.at < 30 * 60_000) return;
    rates = { ...rates, loading: true };
    try {
      const fr = await fetch('https://markets.newyorkfed.org/api/rates/unsecured/effr/last/1.json', { signal: AbortSignal.timeout(15_000) });
      const fj = (await fr.json()) as { refRates?: Array<{ percentRate: number; effectiveDate: string; targetRateFrom?: number; targetRateTo?: number }> };
      const e = fj.refRates?.[0];
      if (!e) throw new Error('New York Fed: no EFFR');
      const now = new Date();
      const months: Array<{ month: number; sym: string }> = [];
      for (let i = 0; i < 13; i++) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
        months.push({ month: d.getTime(), sym: `ZQ${FUT_MONTH_CODE[d.getUTCMonth()]}${String(d.getUTCFullYear() % 100).padStart(2, '0')}.CBT` });
      }
      const r = await publicFetch(`https://query1.finance.yahoo.com/v8/finance/spark?symbols=${months.map((m) => m.sym).join(',')}&range=1d&interval=1d`, { signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`futures quotes answered ${r.status}`);
      const j = (await r.json()) as Record<string, { close?: Array<number | null>; chartPreviousClose?: number }>;
      const quotes = months
        .map((m) => {
          const q = j[m.sym];
          const px = q?.close?.filter((x): x is number => typeof x === 'number').at(-1) ?? q?.chartPreviousClose;
          return { ...m, price: Number(px) };
        })
        .filter((q) => Number.isFinite(q.price));
      if (!quotes.length) throw new Error('no Fed funds futures quotes');
      rates = { at: Date.now(), effr: e.percentRate, effrDate: e.effectiveDate, target: e.targetRateFrom !== undefined && e.targetRateTo !== undefined ? [e.targetRateFrom, e.targetRateTo] : undefined, quotes };
    } catch (e) {
      rates = { ...rates, at: Date.now() - 25 * 60_000, loading: false, err: String((e as Error)?.message ?? e) };
    }
    render();
  };
  const NEWS_W: Record<string, number> = { High: 3, Medium: 1, Low: 0, Holiday: 0 };
  let newsSym = '';
  const loadNews = async (symbol: string) => {
    if (symbol !== newsSym || !news.rows.length) news = { rows: [], loading: true };
    newsSym = symbol;
    if (isSynthetic(symbol)) return void (news = { rows: [], none: 'synthetic index: no economic news moves it' });
    const curs = assetCurrencies(symbol);
    if (!curs.length) return void (news = { rows: [], none: 'no calendar currency maps to this symbol' });
    try {
      const evs = await fetchCalendar();
      surpriseObs = [];
      for (const ev of evs) {
        if (!ev.actual || !NEWS_W[ev.impact]) continue;
        const sp = surprise(toNewsEvent(ev));
        if (sp) surpriseObs.push({ ts: ev.ts, currency: ev.currency, sign: sp.sign, w: NEWS_W[ev.impact] });
      }
      fomcNext = evs.filter((ev) => ev.currency === 'USD' && /federal funds rate|fomc statement/i.test(ev.title) && ev.ts > Date.now() - 3_600_000).sort((a, b) => a.ts - b.ts)[0]?.ts;
      const rows: NewsRow[] = [];
      for (const ev of evs) {
        const c = curs.find((x) => x.cur === ev.currency);
        if (!c || !NEWS_W[ev.impact]) continue;
        const sp = ev.actual ? surprise(toNewsEvent(ev)) : undefined;
        rows.push({ ev, sign: c.sign, effect: sp ? ((sp.sign * c.sign) as 1 | -1 | 0) : undefined });
      }
      news = { rows: rows.sort((a, b) => a.ev.ts - b.ev.ts) };
    } catch (e) {
      news = { rows: [], err: String((e as Error)?.message ?? e) };
    }
  };
  /** High-impact release for this asset within 30 min ahead / 15 min behind. */
  const newsWindow = () => {
    const now = Date.now();
    return news.rows.find((r) => r.ev.impact === 'High' && !r.ev.tentative && r.ev.ts - now <= 30 * 60_000 && now - r.ev.ts <= 15 * 60_000);
  };
  /** Surprise bias of the last 7 days' released numbers on this asset (−1 … +1, impact-weighted). */
  const newsBias = () => {
    const now = Date.now();
    let num = 0;
    let den = 0;
    for (const r of news.rows)
      if (r.effect !== undefined && r.ev.ts <= now && now - r.ev.ts < 7 * 86_400_000) {
        num += NEWS_W[r.ev.impact] * r.effect;
        den += NEWS_W[r.ev.impact];
      }
    return den ? { v: num / den, n: news.rows.filter((r) => r.effect !== undefined && r.ev.ts <= now && now - r.ev.ts < 7 * 86_400_000).length } : undefined;
  };
  const until = (t: number) => {
    const m = Math.round((t - Date.now()) / 60_000);
    const a = Math.abs(m);
    const txt = a < 60 ? `${a} min` : a < 1440 ? `${(a / 60).toFixed(1)} h` : `${(a / 1440).toFixed(1)} d`;
    return m >= 0 ? `in ${txt}` : `${txt} ago`;
  };
  let busy = false;
  let status = '';
  let updated = 0;

  const cfg = (): MlConfig => {
    const root = calcFutRoot(sym);
    return { ...ML_DEFAULTS, bucketsPerDay: U.bucketsPerDay, bvcDist: U.bvcDist, equity: U.equity, riskPct: U.riskPct / 100, pointValue: (root && FUT_SPECS[root]?.pv) || 1 };
  };

  /** Intraday bars: the chart's own footprint (exact buy / sell) when it is this symbol and long enough, else 1-minute history. */
  const intraday = async (symbol: string, signal: AbortSignal): Promise<{ bars: MlBar[]; src: string }> => {
    const fpBars = app.fp?.bars ?? [];
    if (symbol === chartSym() && fpBars.length >= 400) {
      const exact = fpBars.filter((b) => !b.approx).length;
      if (exact / fpBars.length > 0.8) {
        const bars = fpBars.slice(0, -1).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, buy: b.approx ? undefined : (b.volume + b.delta) / 2 }));
        return { bars, src: `chart footprint (${bars.length} bars, exact aggressor volume)` };
      }
    }
    const now = Date.now();
    const r = await loadRange(kindNow(), symbol, 60_000, now - U.days * 86_400_000, now, signal);
    return { bars: r.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v })), src: `${r.bars.length} one-minute bars, ${U.days} days` };
  };
  const daily = async (symbol: string, signal: AbortSignal): Promise<number[]> => {
    try {
      const now = Date.now();
      const r = await loadRange(kindNow(), symbol, 86_400_000, now - 400 * 86_400_000, now, signal);
      dailyBars.set(symbol, r.bars.map((b) => ({ t: b.t, c: b.c })));
      return r.bars.map((b) => b.c);
    } catch {
      return [];
    }
  };

  const tapeFlow = () => {
    const prints = symOk() ? (app.tape?.prints(0) ?? []) : [];
    const ps: Print[] = prints.map((p) => ({ ts: p.ts, side: p.side, size: p.size, price: p.vwap, levels: p.levels }));
    flow = flowByTier(ps, ML_DEFAULTS);
    fprint = fingerprint(ps);
    flowNote = flow ? `last ${flow.n} prints · ${dt(ps[0].ts)} → ${tm(ps[ps.length - 1].ts)}` : ps.length ? `${ps.length} prints: need 30+` : 'no live prints on the chart feed yet (connect a feed that streams trades)';
  };
  /** The tape belongs to the chart's symbol. */
  const symOk = () => sym === chartSym();

  const loadCot = async () => {
    const root = cotRootOf(sym);
    cot = { root };
    if (!root) return;
    const m = COT_MARKET[root];
    const fromRows = (rows: CotRow[]) => {
      const name = [...new Set(rows.map((r) => r.market))].find((n) => n.toUpperCase().includes(m.q.toUpperCase()));
      return name ? summarizeCot(rows, name) : undefined;
    };
    if (cotRows.length) cot.sum = fromRows(cotRows);
    if (cot.sum && Date.now() - Date.parse(cot.sum.date) < 9 * 86_400_000) return;
    cot.loading = true;
    render();
    // Cached rows for this market (a day old at most).
    let cache: Record<string, { at: number; csv: string }> = {};
    try {
      cache = JSON.parse(localStorage.getItem(COT_CACHE) ?? '{}');
    } catch {
      /* ignore */
    }
    const hit = cache[root];
    if (hit && Date.now() - hit.at < 86_400_000) {
      const s = fromRows(parseCot(hit.csv));
      if (s) {
        cot.sum = s;
        cot.loading = false;
        return;
      }
    }
    const errs: string[] = [];
    try {
      // 1. CFTC's public API (filtered on the server). Some networks get 403 from it.
      let csv = '';
      try {
        const id = m.ds === 'tff' ? 'gpe5-46if' : '6dca-aqww';
        const where = encodeURIComponent(`upper(market_and_exchange_names) like '%${m.q.toUpperCase().replace(/'/g, "''")}%'`);
        const res = await fetch(`https://publicreporting.cftc.gov/resource/${id}.csv?$where=${where}&$order=report_date_as_yyyy_mm_dd%20DESC&$limit=170`, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`API answered ${res.status}`);
        csv = await res.text();
        if (!fromRows(parseCot(csv))) csv = '';
      } catch (e) {
        errs.push(`API: ${(e as Error).message}`);
      }
      // 2. The yearly history files on www.cftc.gov (through the app's proxy), this year and the two before.
      if (!csv) {
        const y = new Date().getUTCFullYear();
        // Three years: the COT index is a 3-year range (cached for a day afterwards).
        const years = [y, y - 1, y - 2];
        const parts: string[] = [];
        for (const yr of years) {
          try {
            const res = await publicFetch(cotHistoryUrl(m.ds, yr), { signal: AbortSignal.timeout(60_000) });
            if (!res.ok) throw new Error(`answered ${res.status}`);
            const txt = filterCotText(await unzipFirst(new Uint8Array(await res.arrayBuffer())), m.q);
            parts.push(parts.length ? txt.slice(txt.indexOf('\n') + 1) : txt);
          } catch (e) {
            errs.push(`${yr} file: ${(e as Error).message}`);
          }
        }
        csv = parts.join('\n');
      }
      const s = csv ? fromRows(parseCot(csv)) : undefined;
      if (s) {
        cot.sum = s;
        cot.err = undefined;
        try {
          cache[root] = { at: Date.now(), csv };
          localStorage.setItem(COT_CACHE, JSON.stringify(cache));
        } catch {
          /* storage full: fetched again next time */
        }
      } else throw new Error(errs.join('; ') || 'no COT rows for this market');
    } catch (e) {
      const msg = (e as Error).message;
      if (!cot.sum) cot.err = `could not load COT (${msg}) — load the COT file below (free: cftc.gov → Commitments of Traders → ${m.ds === 'tff' ? 'Traders in Financial Futures' : 'Legacy'}, futures only)`;
      else cot.err = `showing the saved file; live update failed (${msg})`;
    } finally {
      cot.loading = false;
    }
  };

  /** The engine's decision before the page-level vetoes (news window, big players), so they can be re-applied. */
  let rawDecision: LabResult['decision'];
  const applyLiveVetoes = () => {
    if (!lab) return;
    let d = rawDecision;
    // No new positions into a high-impact release for this asset (30 min before → 15 min after).
    const nw = newsWindow();
    if (nw && d && d.side !== 'FLAT') {
      const v = `news window: ${nw.ev.currency} ${nw.ev.title} ${until(nw.ev.ts)} (high impact): stand aside`;
      d = { ...d, side: 'FLAT', vetoes: [...d.vetoes, v], reason: v, stop: NaN, target: NaN, size: 0 };
    }
    // Follow the big players, never fight them: a signal against a clear large-print imbalance on the live tape is vetoed.
    const imb = bigImbalance();
    if (d && d.side !== 'FLAT' && Number.isFinite(imb) && Math.abs(imb) >= 0.25 && Math.sign(imb) !== (d.side === 'LONG' ? 1 : -1)) {
      const v = `against the big players: large prints net ${imb > 0 ? 'buying' : 'selling'} ${pc(Math.abs(imb))}`;
      d = { ...d, side: 'FLAT', vetoes: [...d.vetoes, v], reason: v, stop: NaN, target: NaN, size: 0 };
    }
    lab.decision = d;
    if (d && lab.states.length) {
      const last = [...log].reverse().find((l) => l.symbol === sym);
      if (!last || last.side !== d.side || Date.now() - last.ts > 3_600_000) {
        log.push({ ts: Date.now(), symbol: sym, side: d.side, score: d.netScore, reason: d.reason });
        log = log.slice(-300);
        try {
          localStorage.setItem(LOG_KEY, JSON.stringify(log));
        } catch {
          /* storage full */
        }
      }
    }
  };

  let ctl: AbortController | undefined;
  const refresh = async () => {
    sym = target();
    void loadFeedSyms();
    void loadRates();
    if (!sym) {
      status = 'Pick a symbol on the chart first.';
      render();
      return;
    }
    ctl?.abort();
    ctl = new AbortController();
    const signal = ctl.signal;
    busy = true;
    status = `Loading ${sym}…`;
    render();
    try {
      tapeFlow();
      const newsP = loadNews(sym);
      const [{ bars, src }, closes] = await Promise.all([intraday(sym, signal), daily(sym, signal)]);
      await Promise.race([newsP, new Promise((r) => setTimeout(r, 4000))]);
      if (signal.aborted) return;
      srcNote = src;
      dailyCloses = closes;
      lastBars = bars;
      lab = runLab(bars, closes, cfg());
      rawDecision = lab.decision;
      applyLiveVetoes();
      // The calendar can arrive after the bars: then re-apply the news veto and redraw.
      void newsP.then(() => {
        if (signal.aborted || !lab) return;
        applyLiveVetoes();
        render();
      });
      status = '';
      // Scanner: small scopes rescan with every refresh; big ones (a market group, the whole feed) only on demand.
      const row0 = board.find((b) => b.symbol === sym);
      if (row0) Object.assign(row0, { r: lab, closes, bars, err: undefined });
      // Peers loaded for CORR / RV stay until the symbol changes (a small-scope rescan would drop them).
      if ((U.scanScope === 'one' || U.scanScope === 'list' || !board.length) && !(peersFor === sym && !needPeers())) void runScan();
      render();
      void loadCot().then(render);
      crowd = {};
      if (isCrypto(sym))
        fetchCrowd(sym).then(
          (s) => ((crowd = { snap: s }), render()),
          (e) => ((crowd = { err: String((e as Error)?.message ?? e) }), render()),
        );
    } catch (e) {
      if (!signal.aborted) status = `Could not load ${sym}: ${String((e as Error)?.message ?? e)}`;
    } finally {
      if (!signal.aborted) {
        busy = false;
        updated = Date.now();
        app.dirty = true;
        checkAlerts();
        render();
      }
    }
  };

  // ── View ──
  const view = document.createElement('div');
  view.id = 'stView';
  view.hidden = true;
  document.body.append(view);
  const place = () => {
    const rb = document.getElementById('ribbon')?.getBoundingClientRect();
    view.style.top = `${Math.max(0, rb ? rb.bottom : 0)}px`;
  };
  addEventListener('resize', () => !view.hidden && place());

  const fmtP = (x: number) => {
    if (!Number.isFinite(x)) return '–';
    const a = Math.abs(x);
    return x.toLocaleString('en-US', { minimumFractionDigits: a >= 1 ? 2 : 5, maximumFractionDigits: a >= 1000 ? 2 : a >= 1 ? 4 : 6 });
  };
  const bigTiers = () => flow?.tiers.filter((t) => t.tier === 'block' || t.tier === 'institutional') ?? [];
  /**
   * Big-player imbalance: block and institutional tiers, each tier's imbalance weighted by √(its print count), so ten
   * whale prints cannot outvote ninety institutional ones (a volume-weighted sum let a handful of prints decide).
   */
  const bigImbalance = () => {
    const b = bigTiers().filter((t) => t.count > 0);
    const w = b.reduce((s, t) => s + Math.sqrt(t.count), 0);
    return w > 0 ? b.reduce((s, t) => s + Math.sqrt(t.count) * t.imbalance, 0) / w : NaN;
  };
  /** Block and institutional prints on opposite sides (each ≥ 20 % imbalance). */
  const bigSplit = () => {
    const bl = flow?.tiers.find((t) => t.tier === 'block');
    const ins = flow?.tiers.find((t) => t.tier === 'institutional');
    return bl && ins && Math.abs(bl.imbalance) >= 0.2 && Math.abs(ins.imbalance) >= 0.2 && Math.sign(bl.imbalance) !== Math.sign(ins.imbalance)
      ? `block prints ${bl.imbalance > 0 ? 'buying' : 'selling'} (${bl.count} prints, ${pc(Math.abs(bl.imbalance))}) but institutional-size prints ${ins.imbalance > 0 ? 'buying' : 'selling'} (${ins.count} prints, ${pc(Math.abs(ins.imbalance))})`
      : '';
  };
  const specGroup = () => cot.sum?.stats.find((s) => s.group === 'levFunds') ?? cot.sum?.stats.find((s) => s.group === 'nonCommercial');

  /** What the big players are doing, in one paragraph. */
  const bigRead = (): string => {
    const parts: string[] = [];
    const imb = bigImbalance();
    const split = bigSplit();
    if (split) parts.push(`the big players disagree: ${split}`);
    if (Number.isFinite(imb)) {
      parts.push(`Large prints on the tape are ${Math.abs(imb) < 0.15 ? 'two-sided' : imb > 0 ? `net BUYING (${pc(imb)} of their volume)` : `net SELLING (${pc(-imb)} of their volume)`}`);
      const ret = flow?.tiers.find((t) => t.tier === 'retail');
      if (ret && Math.abs(imb) >= 0.15 && Math.abs(ret.imbalance) >= 0.1 && Math.sign(ret.imbalance) !== Math.sign(imb)) parts.push(`retail-size prints are on the other side (${ret.imbalance > 0 ? 'buying' : 'selling'})`);
    }
    if (lab?.states.length) {
      const last = lab.states.slice(-10);
      const share = last.reduce((s, x) => s + x.buyShare, 0) / last.length;
      const cdf = lab.states.at(-1)!.cdf;
      parts.push(`the last 10 volume buckets were ${pc(share)} buyer-initiated${cdf >= 0.7 ? `, with informed flow elevated (VPIN CDF ${fx(cdf)})` : ''}`);
    }
    const lf = specGroup();
    const am = cot.sum?.stats.find((s) => s.group === 'assetMgr') ?? cot.sum?.stats.find((s) => s.group === 'commercial');
    const re = cot.sum?.stats.find((s) => s.group === 'nonRept');
    if (lf) parts.push(`${lf.group === 'levFunds' ? 'hedge funds' : 'large speculators'} are net ${lf.net >= 0 ? 'long' : 'short'} ${fmtNum(Math.abs(lf.net))} contracts (COT index ${fx(lf.cotIndex, 0)}; ${lf.weeklyChange >= 0 ? 'added' : 'cut'} ${fmtNum(Math.abs(lf.weeklyChange))} this week)`);
    if (am) parts.push(`${am.group === 'assetMgr' ? 'asset managers' : 'commercial hedgers'} are net ${am.net >= 0 ? 'long' : 'short'} ${fmtNum(Math.abs(am.net))}`);
    if (re) parts.push(`small traders net ${re.net >= 0 ? 'long' : 'short'} ${fmtNum(Math.abs(re.net))}`);
    const inst = fprint?.reads.find(([, t]) => t === 'inst');
    if (inst) parts.push(inst[0].charAt(0).toLowerCase() + inst[0].slice(1));
    const nb = newsBias();
    if (nb && Math.abs(nb.v) > 0.2) parts.push(`this week's economic surprises lean ${nb.v > 0 ? 'bullish' : 'bearish'} for the asset (${fx(nb.v)})`);
    const nw = newsWindow();
    if (nw) parts.push(`a high-impact ${nw.ev.currency} release (${nw.ev.title}) is ${until(nw.ev.ts)}: institutions usually pull liquidity around it`);
    if (crowd.snap?.smartMinusCrowd !== undefined) parts.push(`top traders are ${crowd.snap.smartMinusCrowd >= 0 ? 'more long' : 'more short'} than the crowd by ${fx(Math.abs(crowd.snap.smartMinusCrowd), 1)} pts`);
    const txt = parts.map((p, i) => (i ? p.charAt(0).toLowerCase() + p.slice(1) : p.charAt(0).toUpperCase() + p.slice(1))).join('; ');
    return parts.length ? `${txt}.` : 'No participant data yet.';
  };

  const node = (title: string, value: string, sub: string, state: 'ok' | 'warn' | 'bad' | 'idle') => `<div class="stx-node stx-n-${state}"><small>${esc(title)}</small><b>${value}</b><span>${sub}</span></div>`;

  const flowChart = () => {
    const st = lab?.states.at(-1);
    const d = lab?.decision;
    const lf = specGroup();
    const nodes: string[] = [];
    nodes.push(
      node(
        '1 · Who is positioned',
        lf ? (lf.net >= 0 ? 'Funds net long' : 'Funds net short') : crowd.snap?.topPositionLongPct !== undefined ? `${fx(crowd.snap.topPositionLongPct, 0)}% long` : cot.loading ? '…' : 'n/a',
        lf ? `COT index ${fx(lf.cotIndex, 0)} · Δ ${sg(lf.weeklyChange)}` : crowd.snap ? 'top traders (crypto)' : esc(cot.root ? 'COT not loaded' : 'no COT market'),
        lf || crowd.snap ? (lf && (lf.cotIndex >= 90 || lf.cotIndex <= 10) ? 'warn' : 'ok') : 'idle',
      ),
    );
    const imb = bigImbalance();
    nodes.push(node('2 · Who is trading now', Number.isFinite(imb) ? (imb > 0.15 ? 'Big buyers' : imb < -0.15 ? 'Big sellers' : 'Two-sided') : 'no tape', Number.isFinite(imb) ? `large-print imbalance ${imb >= 0 ? '+' : ''}${pc(imb)}${fprint && fprint.persistence > 0.1 ? ' · metaorder' : ''}${fprint && fprint.entropy < 0.9 ? ' · algo' : ''}` : 'needs live trades', Number.isFinite(imb) ? 'ok' : 'idle'));
    if (st && d && lab) {
      const al = alertLevel(st.cdf);
      const mk = lab.market.medium ?? lab.market.short;
      nodes.push(node('3 · What kind of market?', mk ? MARKET_LABEL[mk.kind] : '–', mk ? `${mk.n} buckets · ${pc(mk.confidence)} sure · held ${mk.age}` : '', mk ? (mk.kind === 'chop' ? 'bad' : mk.kind === 'drift' || mk.kind === 'squeeze' ? 'warn' : 'ok') : 'idle'));
      nodes.push(node('4 · Is the flow informed?', `VPIN ${fx(st.vpin, 3)}`, `CDF ${fx(st.cdf)} · ${ALERT_TXT[al]}`, al >= 3 ? 'bad' : al >= 1 ? 'warn' : 'ok'));
      nodes.push(node('5 · Is the market stable?', st.regime, `crash ${fx(st.crash)} · |λ| ${fx(lab.varSys?.rho, 3)}`, st.regime === 'explosive' || st.crash > 0.8 ? 'bad' : st.regime === 'steady' || st.crash > 0.5 ? 'warn' : 'ok'));
      const nAct = lab.signals.filter((s) => s.signal !== 0).length;
      const nW = lab.models.filter((m) => m.w > 0).length;
      nodes.push(node('6 · What the models say', `net ${d.netScore >= 0 ? '+' : ''}${fx(d.netScore)}`, `${nAct} voting · ${nW} with a track record`, nW ? (Math.abs(d.netScore) >= 0.5 ? 'ok' : 'warn') : 'idle'));
      nodes.push(node('7 · Any veto?', d.vetoes.length ? `${d.vetoes.length} veto${d.vetoes.length > 1 ? 'es' : ''}` : 'none', d.vetoes.length ? esc(d.vetoes[0]) : 'toxicity · crash · bias · news · big players', d.vetoes.length ? 'bad' : 'ok'));
      nodes.push(node('8 · Action', `<span class="stx-side stx-${d.side.toLowerCase()}">${d.side}</span>`, d.side !== 'FLAT' ? `${fmtP(d.entry)} · SL ${fmtP(d.stop)} · TP ${fmtP(d.target)}` : 'stand aside', d.side === 'FLAT' ? 'warn' : 'ok'));
    } else nodes.push(node('3–8 · Market, flow, models', '…', esc(lab?.notes[0] ?? 'loading'), 'idle'));
    return `<div class="stx-card stx-wide"><h4>Decision flow — from who is moving to what to do</h4><div class="stx-flow">${nodes.join('<i class="stx-arrow">➜</i>')}</div>
<p class="stx-read"><b>Big players now:</b> ${esc(bigRead())}</p></div>`;
  };

  /** Follow-the-big-players playbook: situations → meaning → how to trade, the matching rows highlighted. */
  const playbook = () => {
    const st = lab?.states.at(-1);
    const imb = bigImbalance();
    const ret = flow?.tiers.find((t) => t.tier === 'retail')?.imbalance ?? 0;
    const cdf = st?.cdf ?? NaN;
    const lf = specGroup();
    const rows: Array<[boolean, string, string, string]> = [
      [imb > 0.15 && ret <= 0 && cdf > 0.7, 'Large prints buying, retail selling, VPIN CDF > 0.70', 'Informed accumulation: the big side lifts the offer while the crowd supplies', 'Follow LONG on the toxicity-momentum rule · stop 2σ of a bucket · exit when OFI flips for 2 buckets or the CDF drops below 0.50'],
      [imb < -0.15 && ret >= 0 && cdf > 0.7, 'Large prints selling, retail buying, VPIN CDF > 0.70', 'Informed distribution into retail demand', 'Follow SHORT · same stop and exits · no new longs while the crash score is above 0.80'],
      [cdf < 0.3, 'VPIN CDF < 0.30, flow two-sided', 'Benign flow: market makers are safe and prices mean-revert', 'Provide liquidity: fade |z| > 2 back to the mean · exit at once if the CDF rises above 0.70'],
      [cdf > 0.95, 'VPIN CDF > 0.95', 'Extreme toxicity: liquidity providers are being run over (flash-crash conditions)', 'Flatten everything and stand aside · only the crash monitor may short'],
      [st?.regime === 'explosive', 'VAR regime explosive', 'Toxicity is feeding volatility and itself', 'No mean reversion · momentum and toxicity trades at half size'],
      [!!lf && (lf.cotIndex >= 90 || lf.cotIndex <= 10), 'Hedge funds at a 3-year positioning extreme (COT index ≥ 90 or ≤ 10)', 'A crowded trade with little fuel left in its direction', 'Do not chase their side · when their weekly change reverses, trade the unwind'],
      [!!lf && !!cot.sum?.stats.find((s) => s.group === 'nonRept' && Math.sign(s.weeklyChange) !== Math.sign(lf.weeklyChange) && s.weeklyChange !== 0), 'Hedge funds and small traders moved opposite ways this week', 'Smart money vs the crowd', 'Lean with the funds’ weekly change for the daily bias; time entries with the flow rules above'],
      ...(['rally', 'selloff', 'range', 'breakoutUp', 'breakoutDown', 'squeeze', 'chop'] as const).map((k): [boolean, string, string, string] => [lab?.market.medium?.kind === k || lab?.market.short?.kind === k, `Market state: ${MARKET_LABEL[k]}`, k === 'range' ? 'Two-sided auction between known edges' : k === 'rally' || k === 'selloff' ? 'One side is in control and price moves efficiently' : k === 'squeeze' ? 'Volatility is coiled before a move' : k === 'chop' ? 'High volatility without direction' : 'Price has left its range with expanding volatility', MARKET_PLAY[k]]),
      [Number.isFinite(imb) && Math.abs(imb) < 0.15 && cdf >= 0.3 && cdf <= 0.7, 'Large prints two-sided, toxicity normal', 'No clear institutional footprint', 'Trade only models with a track record (weight > 0) · otherwise wait'],
    ];
    return `<div class="stx-card stx-wide"><h4>How to follow the big players — playbook (live rows highlighted)</h4><div class="stx-tw"><table class="stx-t"><thead><tr><th>When you see</th><th>It means</th><th>How to trade it</th></tr></thead><tbody>${rows
      .map(([on, a, b, c]) => `<tr class="${on ? 'stx-live' : ''}"><td>${on ? '● ' : ''}${esc(a)}</td><td>${esc(b)}</td><td>${esc(c)}</td></tr>`)
      .join('')}</tbody></table></div></div>`;
  };

  const tierRow = (t: TierFlow) =>
    `<tr><td><b>${TIER_LABEL[t.tier]}</b></td><td>${t.tier === 'retail' ? `≤ ${fmtNum(flow!.cut.retail)}` : `≥ ${fmtNum(t.minSize)}`}</td><td>${t.count}</td><td class="stx-pos">${fmtNum(t.buy)}</td><td class="stx-neg">${fmtNum(t.sell)}</td><td class="${cls(t.net)}"><b>${sg(t.net)}</b></td><td class="${cls(t.imbalance)}">${t.imbalance >= 0 ? '+' : ''}${pc(t.imbalance)}</td><td>${pc(t.share)}</td><td>${fmtP(t.vwapBuy)}</td><td>${fmtP(t.vwapSell)}</td><td>${t.sweeps}</td><td>${Math.abs(t.imbalance) < 0.1 ? 'two-sided' : t.imbalance > 0 ? 'accumulating' : 'distributing'}</td></tr>`;

  const participants = () => {
    const tape = flow
      ? `<table class="stx-t"><thead><tr><th>Participant (print size)</th><th>Size</th><th>Prints</th><th>Bought</th><th>Sold</th><th>Net</th><th>Imbalance</th><th>Volume share</th><th>Buy VWAP</th><th>Sell VWAP</th><th>Sweeps</th><th>Read</th></tr></thead><tbody>${flow.tiers.map(tierRow).join('')}</tbody></table><p class="stx-m">${esc(flowNote)}. Tiers by print size percentile (block ≥ p99, institutional ≥ p90, retail ≤ median). A proxy: large orders sliced into small prints (icebergs, algos) count in the smaller tiers.</p>`
      : `<p class="stx-m">${esc(flowNote)}</p>`;
    const cotHtml = cot.sum
      ? `<table class="stx-t"><thead><tr><th>Trader group (${cot.sum.report})</th><th>Net contracts</th><th>% of OI</th><th>Weekly change</th><th>COT index (3 y)</th><th>Read</th></tr></thead><tbody>${cot.sum.stats
          .map((s) => `<tr><td><b>${esc(GROUP_LABEL[s.group])}</b></td><td class="${cls(s.net)}">${sg(s.net)}</td><td>${fx(s.netPctOi, 1)}%</td><td class="${cls(s.weeklyChange)}">${sg(s.weeklyChange)}</td><td>${fx(s.cotIndex, 0)}</td><td>${s.cotIndex >= 90 ? 'most long in 3 y' : s.cotIndex <= 10 ? 'most short in 3 y' : s.weeklyChange > 0 ? 'adding longs' : s.weeklyChange < 0 ? 'adding shorts' : 'unchanged'}</td></tr>`)
          .join('')}</tbody></table><p class="stx-m">${esc(cot.sum.market)} · report of ${esc(cot.sum.date)} (positions as of Tuesday, published Friday). ${cot.sum.notes.map(esc).join(' ')}${cot.err ? ` · ${esc(cot.err)}` : ''}</p>`
      : cot.root
        ? `<p class="stx-m">${cot.loading ? 'Loading the CFTC report…' : esc(cot.err ?? '')}</p>`
        : `<p class="stx-m">No CFTC futures market maps to ${esc(sym || 'this symbol')}. COT covers index, FX, rates, metals, energy, grains and CME crypto futures (and the spot / CFD names that track them).</p>`;
    const c = crowd.snap;
    const crowdHtml = c
      ? `<table class="stx-t"><tbody><tr><td>Top traders (by position) long</td><td><b>${fx(c.topPositionLongPct, 1)}%</b></td><td>All accounts (retail) long</td><td><b>${fx(c.crowdLongPct, 1)}%</b></td></tr><tr><td>Big money − crowd</td><td class="${cls(c.smartMinusCrowd ?? 0)}">${fx(c.smartMinusCrowd, 1)} pts</td><td>Funding (annualised)</td><td>${fx(c.fundingAnnualPct, 1)}%</td></tr><tr><td>Open interest 1 h / 4 h</td><td>${fx(c.oiChange1h, 2)}% / ${fx(c.oiChange4h, 2)}%</td><td>Taker buy ÷ sell (5 m)</td><td>${fx(c.takerBuySell5m, 2)}</td></tr></tbody></table><p class="stx-m">${c.notes.map(esc).join(' ')}</p>`
      : crowd.err
        ? `<p class="stx-m">Crowd data: ${esc(crowd.err)}</p>`
        : '';
    const TONE: Record<string, string> = { inst: '🏦', algo: '🤖', retail: '👥', info: 'ℹ' };
    const fpHtml = fprint
      ? `<table class="stx-t"><thead><tr><th>Measure</th><th>Value</th><th>Meaning</th></tr></thead><tbody>
<tr><td>Metaorder persistence</td><td><b>${fx(fprint.persistence)}</b></td><td>&gt; 0.10 = a large order being sliced (institution)</td></tr>
<tr><td>Flow entropy</td><td><b>${fx(fprint.entropy)}</b></td><td>&lt; 0.90 = patterned execution algorithm; 1 = random crowd</td></tr>
<tr><td>Runs clustering z</td><td><b>${fx(fprint.runsZ, 1)}</b></td><td>&lt; −2 = aggression in clusters (sweeps)</td></tr>
<tr><td>Trade-burst clock</td><td><b>${fx(fprint.burst, 1)}×</b></td><td>&gt; 5 = algo / sweep bursts</td></tr>
<tr><td>Round-lot share</td><td><b>${pc(fprint.roundShare)}</b></td><td>high = manual / simple algos · low = fragmented child orders</td></tr>
<tr><td>Benford anomaly</td><td><b>${fx(fprint.benford)}</b></td><td>&gt; 0.10 = fixed-size bots or wash trading</td></tr>
<tr><td>Kyle λ (avg print)</td><td><b>${fx(fprint.lambdaBp)} bp</b></td><td>price impact: high = thin book, moves come cheap</td></tr>
</tbody></table><ul class="stx-reads">${fprint.reads.map(([t, k]) => `<li>${TONE[k]} ${esc(t)}</li>`).join('')}</ul><p class="stx-m">${fprint.n} prints. These measures predict how big the next move is, not its direction (the app's own test on 13.8 M Binance trades); use them to know who is in the market, and the decision table for the side.</p>`
      : `<p class="stx-m">${esc(flowNote)}</p>`;
    return `<div class="stx-card stx-wide"><h4>Who is trading right now — the tape by participant</h4><div class="stx-tw">${tape}</div></div>
<div class="stx-card stx-wide"><h4>Who is behind the flow — algo &amp; institution fingerprint (Quantum Flow)</h4><div class="stx-tw">${fpHtml}</div></div>
<div class="stx-grid"><div class="stx-card"><h4>Who is positioned — CFTC Commitments of Traders${cot.root ? ` (${esc(cot.root)})` : ''}</h4><div class="stx-tw">${cotHtml}</div><div class="stx-row"><label class="stx-file">Load a COT file (CSV) <input type="file" accept=".csv,.txt" data-st="cotFile"></label>${cotRows.length ? `<span class="stx-m">${cotRows.length} rows saved</span> <button type="button" data-st-act="cotClear">Forget file</button>` : ''}</div></div>
${crowdHtml ? `<div class="stx-card"><h4>Crypto: big money vs the crowd</h4><div class="stx-tw">${crowdHtml}</div></div>` : ''}</div>`;
  };

  const decisionTable = () => {
    const d = lab?.decision;
    if (!d || !lab?.states.length) return '';
    const o = lab.oos;
    const kill = o && o.n >= o.minTrl && o.psr < 0.95;
    return `<div class="stx-card stx-wide"><h4>Decision table — ${esc(sym)} · ${dt(d.t)}</h4><div class="stx-tw"><table class="stx-t stx-dec"><thead><tr><th>Action</th><th>Net score</th><th>Entry</th><th>Stop</th><th>Target</th><th>Time stop</th><th>Size</th><th>Vetoes</th><th>Reason</th></tr></thead><tbody><tr>
<td><span class="stx-side stx-${d.side.toLowerCase()}">${d.side}</span></td><td class="${cls(d.netScore)}"><b>${d.netScore >= 0 ? '+' : ''}${fx(d.netScore)}</b></td><td>${fmtP(d.entry)}</td><td>${fmtP(d.stop)}</td><td>${fmtP(d.target)}</td><td>${d.timeStopBuckets} buckets ≈ ${fx(d.timeStopMin, 0)} min</td><td>${d.size ? fmtNum(d.size) : '–'}<div class="stx-m">${esc(d.sizeNote)}</div></td><td>${d.vetoes.length ? d.vetoes.map(esc).join('<br>') : 'none'}</td><td>${esc(d.reason)}</td></tr></tbody></table></div>
<p class="stx-m">Exit on the first of: stop (2σ of a bucket) · target (z back to 0 for mean reversion, 2R otherwise) · time stop (2 × half-life) · the model's own exit · VPIN CDF > 0.95 (flatten) · daily loss limit. ${kill ? '<b class="stx-neg">Kill-switch: PSR < 0.95 after MinTRL observations — the combined strategy has not proven an edge on this market.</b> ' : ''}Signals only — no order is sent.</p></div>`;
  };

  const modelBoard = () => {
    if (!lab?.signals.length) return '';
    return `<div class="stx-card stx-wide"><h4>Model signals — weighted by their own PSR on the first ${pc(ML_DEFAULTS.trainShare)} of the history</h4><div class="stx-tw"><table class="stx-t"><thead><tr><th>Model</th><th>Signal now</th><th>Why</th><th>Past signals</th><th>SR / bucket</th><th>PSR</th><th>Weight</th><th>Hit rate</th></tr></thead><tbody>${lab.signals
      .map((s) => {
        const m = lab!.models.find((x) => x.id === s.id)!;
        return `<tr><td><b>${esc(MODEL_LABEL[s.id])}</b></td><td><span class="stx-side stx-${s.signal > 0 ? 'long' : s.signal < 0 ? 'short' : 'flat'}">${s.signal > 0 ? 'LONG' : s.signal < 0 ? 'SHORT' : 'FLAT'}</span></td><td>${esc(s.reason)}</td><td>${m.n}</td><td>${fx(m.sr, 3)}</td><td>${fx(m.psr)}</td><td>${s.id === 'momentum' ? '<span class="stx-m" title="One daily vote for the whole window: used as the bias veto, never weighted">filter</span>' : m.w ? `<b>${fx(m.w)}</b>` : '0'}</td><td>${pc(m.winRate)}</td></tr>`;
      })
      .join('')}</tbody></table></div><p class="stx-m">A model counts only with 10+ past signals and PSR ≥ 0.50. Net score = Σ wᵢ·sᵢ ÷ Σ wᵢ; LONG at ≥ +0.50, SHORT at ≤ −0.50. Mean-reversion models switch off in an explosive regime or when the VPIN CDF is above 0.90.</p></div>`;
  };

  const regimeCard = () => {
    const st = lab?.states.at(-1);
    if (!st || !lab) return '';
    const v = lab.varSys;
    const m = lab.momentum;
    return `<div class="stx-card"><h4>Regime &amp; filters</h4><table class="stx-t"><tbody>
<tr><td>VAR(1) of |r| and log VPIN</td><td>${v ? `A = [${fx(v.a[0][0], 3)} ${fx(v.a[0][1], 3)}; ${fx(v.a[1][0], 3)} ${fx(v.a[1][1], 3)}]` : '–'}</td></tr>
<tr><td>Eigenvalues · regime</td><td>${v ? `${fx(v.eig[0], 3)}, ${fx(v.eig[1], 3)} · <b class="${v.regime === 'explosive' ? 'stx-neg' : v.regime === 'steady' ? 'stx-warnt' : 'stx-pos'}">${v.regime}</b>` : '–'}</td></tr>
<tr><td>Crash score (Ch. III)</td><td class="${st.crash > 0.8 ? 'stx-neg' : ''}"><b>${fx(st.crash)}</b> · range ${fx(st.rangeX, 1)}× normal</td></tr>
<tr><td>Price z (${ML_DEFAULTS.zWindow} buckets)</td><td>${st.z >= 0 ? '+' : ''}${fx(st.z)} · mean ${fmtP(st.zMean)}</td></tr>
<tr><td>Hurst · ADF p · half-life</td><td>${fx(st.hurst)} (${st.hurst < 0.45 ? 'mean-reverting' : st.hurst > 0.55 ? 'trending' : 'random walk'}) · ${fx(st.adfP, 3)} · ${Number.isFinite(st.halfLife) ? `${fx(st.halfLife, 1)} buckets` : '∞'}</td></tr>
<tr><td>OFI (last ${ML_DEFAULTS.ofiWindow} buckets)</td><td class="${cls(st.ofi)}">${sg(st.ofi)} · ${st.ofiZ >= 0 ? '+' : ''}${fx(st.ofiZ, 1)}σ</td></tr>
<tr><td>Momentum 1 / 3 / 6 / 12 m</td><td>${m.rets.map((r) => (r === undefined ? '–' : `<span class="${cls(r)}">${(r * 100).toFixed(1)}%</span>`)).join(' · ')} → <b>${m.vote >= 0 ? '+' : ''}${m.vote}</b>${m.n < 4 ? ` (${m.n} of 4 available)` : ''}</td></tr>
</tbody></table></div>`;
  };

  const marketCard = () => {
    const m = lab?.market;
    if (!m || (!m.short && !m.medium && !m.daily)) return '';
    const row = (name: string, x?: MarketState) =>
      x
        ? `<tr class="${x === (m.medium ?? m.short) ? 'stx-live' : ''}"><td><b>${name}</b></td><td><span class="stx-mk stx-mk-${x.kind}">${MARKET_LABEL[x.kind]}</span></td><td>${pc(x.confidence)}</td><td>${x.age} bars</td><td>${fx(x.efficiency)}</td><td class="${cls(x.trendT)}">${fx(x.trendT, 1)}</td><td class="${cls(x.movePct)}">${pc(x.movePct, 2)}</td><td>${fx(x.volRatio)}×</td><td>${fmtP(x.lo)} – ${fmtP(x.hi)}</td><td>${pc(x.pos)}</td><td>${esc(x.why)}</td></tr>`
        : `<tr><td><b>${name}</b></td><td colspan="10" class="stx-m">not enough bars</td></tr>`;
    const cur = m.medium ?? m.short;
    return `<div class="stx-card stx-wide"><h4>Market state — range, rally, sell-off, breakout, squeeze or chop</h4><div class="stx-tw"><table class="stx-t"><thead><tr><th>Horizon</th><th>State</th><th>Confidence</th><th>Held</th><th>Efficiency</th><th>Trend t</th><th>Move</th><th>Vol ratio</th><th>Range (lo – hi)</th><th>Position</th><th>Why</th></tr></thead><tbody>${row('Short · 20 buckets', m.short)}${row(`Medium · ${m.medium?.n ?? 100} buckets`, m.medium)}${row('Daily · 20 days', m.daily)}</tbody></table></div>${cur ? `<p class="stx-read"><b>How to trade a ${esc(MARKET_LABEL[cur.kind].toLowerCase())}:</b> ${esc(MARKET_PLAY[cur.kind])}.${m.daily && m.daily.kind !== cur.kind ? ` The daily picture is a ${esc(MARKET_LABEL[m.daily.kind].toLowerCase())}: trade intraday in its direction.` : ''}</p>` : ''}<p class="stx-m">Efficiency = |net move| ÷ path (Kaufman); trend t = log-price slope t-stat with an AR(1) correction (|t| > 2 = real trend); vol ratio = last fifth ÷ whole window (&lt; 0.6 squeeze, &gt; 1.5 expansion). Range edges exclude the last 10 % of bars so a breakout can show.</p></div>`;
  };

  const levelsCard = () => {
    const st = lab?.states.at(-1);
    if (!st || !lastBars.length) return '';
    const { today, prev } = sessionLevels(lastBars);
    if (!today) return '';
    const px = st.close;
    const rows: Array<[string, number, string]> = [
      ['VWAP + 2σ', today.vwap + 2 * today.sd, 'stretched: institutions trim longs / fade here'],
      ['VWAP + 1σ', today.vwap + today.sd, 'upper band: trend-day pullback buyers hold above it'],
      ['Session VWAP', today.vwap, 'the benchmark funds are graded on: above = buyers in control today'],
      ['VWAP − 1σ', today.vwap - today.sd, 'lower band: trend-day sellers hold below it'],
      ['VWAP − 2σ', today.vwap - 2 * today.sd, 'stretched: shorts cover / mean-reversion buyers'],
      ['POC (today)', today.poc, 'most traded price: the fairest price so far, a magnet'],
      ['VAH (today)', today.vah, 'top of value (70 % of volume): acceptance above = bullish'],
      ['VAL (today)', today.val, 'bottom of value: acceptance below = bearish'],
      ['Session high', today.high, 'liquidity above (stops of shorts)'],
      ['Session low', today.low, 'liquidity below (stops of longs)'],
    ];
    if (prev) rows.push(['Prior POC', prev.poc, "yesterday's fair price"], ['Prior VAH', prev.vah, "top of yesterday's value"], ['Prior VAL', prev.val, "bottom of yesterday's value"], ['Prior VWAP', prev.vwap, "yesterday's benchmark"]);
    rows.sort((a, b) => b[1] - a[1]);
    const near = rows.reduce((m, r) => (Math.abs(r[1] - px) < Math.abs(m[1] - px) ? r : m), rows[0]);
    const pipsMult = px < 20 ? 1e4 : px < 500 ? 100 : 1;
    const loc = px > today.vah ? 'above value (buyers accepted higher prices)' : px < today.val ? 'below value (sellers in control)' : 'inside value (balanced)';
    const partial = (l: ProfileLevels) => (l.bars < 600 ? ` · partial: ${l.bars} bars` : '');
    let placed = false;
    const body = rows
      .map((r) => {
        let pre = '';
        if (!placed && px >= r[1]) {
          placed = true;
          pre = `<tr class="stx-live"><td><b>▶ Price now</b></td><td><b>${fmtP(px)}</b></td><td></td><td></td><td>${esc(loc)}</td></tr>`;
        }
        const d = r[1] - px;
        return `${pre}<tr${r === near ? ' style="outline:1px solid var(--accent)"' : ''}><td>${esc(r[0])}</td><td>${fmtP(r[1])}</td><td class="${cls(d)}">${d >= 0 ? '+' : ''}${(d * pipsMult).toFixed(pipsMult === 1 ? 2 : 1)}${pipsMult === 1e4 ? ' pips' : ''}</td><td>${d >= 0 ? 'resistance' : 'support'}</td><td class="stx-m">${esc(r[2])}</td></tr>`;
      })
      .join('');
    const tail = placed ? '' : `<tr class="stx-live"><td><b>▶ Price now</b></td><td><b>${fmtP(px)}</b></td><td></td><td></td><td>${esc(loc)}</td></tr>`;
    return `<div class="stx-card stx-wide"><h4>Institutional levels — VWAP, POC and value area (where the big players benchmark)</h4><div class="stx-tw stx-short"><table class="stx-t"><thead><tr><th>Level</th><th>Price</th><th>Distance</th><th>For price</th><th>Why it matters</th></tr></thead><tbody>${body}${tail}</tbody></table></div><p class="stx-m">Sessions are UTC days${partial(today)}${prev ? `; prior session ${new Date(prev.day).toISOString().slice(0, 10)}${partial(prev)}` : ' (set History to 2 d or more for the prior session)'}. Volume is spread over each bar's high–low range; value area = 70 % of volume grown from the POC. Your chart's profile may use another session or anchor, so levels can differ by a few ticks.</p></div>`;
  };

  const newsCard = () => {
    if (news.none) return `<div class="stx-card stx-wide"><h4>News &amp; fundamentals</h4><p class="stx-m">${esc(news.none)}.</p></div>`;
    if (news.err) return `<div class="stx-card stx-wide"><h4>News &amp; fundamentals</h4><p class="stx-m">Calendar unavailable: ${esc(news.err)}</p></div>`;
    if (!news.rows.length) return news.loading ? `<div class="stx-card stx-wide"><h4>News &amp; fundamentals</h4><p class="stx-m">Loading the economic calendar (ForexFactory + Nasdaq; the first load can take up to 30 s)…</p></div>` : '';
    const now = Date.now();
    const next = news.rows.filter((r) => r.ev.ts >= now - 15 * 60_000).slice(0, 8);
    const past = news.rows.filter((r) => r.ev.ts < now && r.ev.actual).slice(-8).reverse();
    const b = newsBias();
    const w = newsWindow();
    const row = (r: NewsRow) =>
      `<tr class="${r === w ? 'stx-live' : ''}"><td>${dt(r.ev.ts)}${r.ev.tentative ? ' (tentative)' : ''}</td><td>${esc(until(r.ev.ts))}</td><td><b>${esc(r.ev.currency)}</b></td><td><span class="stx-pill ${r.ev.impact === 'High' ? 'stx-bad' : 'stx-warn'}">${r.ev.impact}</span></td><td>${esc(r.ev.title)}</td><td>${esc(r.ev.forecast || '—')}</td><td>${esc(r.ev.previous || '—')}</td><td>${esc(r.ev.actual ?? '—')}</td><td class="${cls(r.effect ?? 0)}">${r.effect === undefined ? (r.ev.ts > now ? `beat → ${r.sign > 0 ? 'up' : 'down'}` : '—') : r.effect > 0 ? '▲ bullish surprise' : r.effect < 0 ? '▼ bearish surprise' : 'in line'}</td></tr>`;
    const head = '<thead><tr><th>Time</th><th>When</th><th>Cur</th><th>Impact</th><th>Event</th><th>Forecast</th><th>Previous</th><th>Actual</th><th>For this asset</th></tr></thead>';
    return `<div class="stx-card stx-wide"><h4>News &amp; fundamentals — what the economy is telling the big players</h4>
<p class="stx-read">${w ? `<b class="stx-neg">News window now:</b> ${esc(w.ev.currency)} ${esc(w.ev.title)} ${esc(until(w.ev.ts))}. New positions are vetoed from 30 min before to 15 min after a high-impact release (spreads widen, stops run both ways). ` : ''}<b>Fundamental bias (7 days of surprises):</b> ${b ? `<span class="${cls(b.v)}">${b.v > 0.2 ? 'BULLISH' : b.v < -0.2 ? 'BEARISH' : 'NEUTRAL'} ${b.v >= 0 ? '+' : ''}${fx(b.v)}</span> from ${b.n} released numbers (impact-weighted actual vs forecast)` : 'no released numbers with actuals yet this week'}.</p>
<div class="stx-tw stx-short"><table class="stx-t">${head}<tbody>${next.length ? next.map(row).join('') : '<tr><td colspan="9" class="stx-m">No medium / high-impact releases ahead in the calendar feed.</td></tr>'}</tbody></table></div>
${past.length ? `<div class="stx-tw stx-short" style="margin-top:8px"><table class="stx-t">${head}<tbody>${past.map(row).join('')}</tbody></table></div>` : ''}
<p class="stx-m">Calendar: ForexFactory this week + Nasdaq actuals (the News tab has the full event study, traps and per-release forecasts). "Beat → up" = a number above forecast pushes this asset up (the asset's quote currency works the other way).</p></div>`;
  };

  /** Evidence per horizon, from everything on this page. Each vote is −1 … +1 with its own note. */
  /** Outlook for any analysed symbol; `live` adds what only the selected asset has (tape, news, COT, crowd). */
  const outlookFor = (L: LabResult | undefined, closes: number[], bars: MlBar[], symbol: string, live: boolean) => {
    const st = L?.states.at(-1);
    if (!L || !st) return undefined;
    const crypto = isCrypto(symbol);
    const days = crypto ? { day: 1, week: 7, month: 30, year: 365 } : { day: 1, week: 5, month: 21, year: 252 };
    const sd = dailySigma(closes);
    const ev: Record<HorizonId, Evidence[]> = { now: [], day: [], week: [], month: [], year: [] };
    const mkVote = (m: MkState | undefined, name: string, w: number): Evidence | undefined => {
      if (!m) return undefined;
      const k = m.kind;
      const v = k === 'rally' || k === 'breakoutUp' ? m.confidence : k === 'selloff' || k === 'breakoutDown' ? -m.confidence : k === 'range' ? (0.5 - m.pos) * 0.6 : 0;
      return { name, vote: v, w, note: `${MARKET_LABEL[k]} (${pc(m.confidence)} sure)${k === 'range' ? ` · price at ${pc(m.pos)} of the range` : ''}` };
    };
    const push = (id: HorizonId, e: Evidence | undefined) => e && ev[id].push(e);
    // Now: the live tape and the last buckets.
    push('now', { name: 'Flow, last bucket', vote: (st.buyShare - 0.5) * 4, w: 1, note: `${pc(st.buyShare)} buyer-initiated` });
    push('now', { name: 'Order-flow imbalance', vote: st.ofiZ / 2, w: 1, note: `OFI ${st.ofiZ >= 0 ? '+' : ''}${fx(st.ofiZ, 1)}σ over ${ML_DEFAULTS.ofiWindow} buckets` });
    const imb = live ? bigImbalance() : NaN;
    if (Number.isFinite(imb)) push('now', { name: 'Big players on the tape', vote: imb * 2, w: 1.5, note: `large prints net ${imb >= 0 ? 'buying' : 'selling'} ${pc(Math.abs(imb))}` });
    push('now', mkVote(L.market.short, 'Market state, 20 buckets', 1));
    if (live && crowd.snap?.takerBuySell5m !== undefined) push('now', { name: 'Taker buy ÷ sell (5 m)', vote: (crowd.snap.takerBuySell5m - 1) * 3, w: 0.5, note: fx(crowd.snap.takerBuySell5m) });
    // Today: the desk's decision, the session's state and flow.
    const d = L.decision;
    if (d && d.side !== 'FLAT') push('day', { name: 'Desk decision', vote: d.netScore, w: 2, note: `${d.side} · net ${fx(d.netScore)}` });
    push('day', mkVote(L.market.medium, `Market state, ${L.market.medium?.n ?? 100} buckets`, 1.5));
    const last10 = L.states.slice(-10);
    const share10 = last10.reduce((a, x) => a + x.buyShare, 0) / last10.length;
    push('day', { name: 'Flow, last 10 buckets', vote: (share10 - 0.5) * 5, w: 1, note: `${pc(share10)} buyer-initiated` });
    if (Number.isFinite(imb)) push('day', { name: 'Big players on the tape', vote: imb * 1.5, w: 1, note: `large prints net ${imb >= 0 ? 'buying' : 'selling'} ${pc(Math.abs(imb))}` });
    const lv = sessionLevels(bars).today;
    if (lv && lv.sd > 0) {
      const z = (st.close - lv.vwap) / lv.sd;
      push('day', { name: 'Price vs session VWAP', vote: z / 1.5, w: 1, note: `${st.close >= lv.vwap ? 'above' : 'below'} VWAP ${fmtP(lv.vwap)} by ${fx(Math.abs(z), 1)}σ` });
      const inVa = st.close <= lv.vah && st.close >= lv.val;
      push('day', { name: 'Value area', vote: st.close > lv.vah ? 0.6 : st.close < lv.val ? -0.6 : ((st.close - lv.val) / Math.max(1e-12, lv.vah - lv.val) - 0.5) * 0.6, w: 1, note: inVa ? `inside ${fmtP(lv.val)} – ${fmtP(lv.vah)} (POC ${fmtP(lv.poc)})` : `${st.close > lv.vah ? 'accepted above VAH' : 'below VAL'} ${fmtP(st.close > lv.vah ? lv.vah : lv.val)}` });
    }
    if (live && crowd.snap?.smartMinusCrowd !== undefined) push('day', { name: 'Top traders vs crowd', vote: crowd.snap.smartMinusCrowd / 10, w: 1, note: `top traders ${fx(crowd.snap.smartMinusCrowd, 1)} pts ${crowd.snap.smartMinusCrowd >= 0 ? 'more long' : 'more short'} than the crowd` });
    // This week: fundamentals, fund flows, the daily picture.
    const nb = live ? newsBias() : undefined;
    if (nb) push('week', { name: 'Economic surprises (7 d)', vote: nb.v, w: 1.5, note: `${nb.n} releases, bias ${fx(nb.v)}` });
    const lf = live ? specGroup() : undefined;
    if (lf) push('week', { name: lf.group === 'levFunds' ? 'Hedge funds, weekly change' : 'Large speculators, weekly change', vote: Math.sign(lf.weeklyChange) * Math.min(1, Math.abs(lf.weeklyChange) / Math.max(1, Math.abs(lf.net)) * 4), w: 1.5, note: `${lf.weeklyChange >= 0 ? 'added' : 'cut'} ${fmtNum(Math.abs(lf.weeklyChange))} contracts (COT)` });
    push('week', mkVote(L.market.daily, 'Daily market state (20 d)', 1));
    const wk = days.week;
    if (closes.length > wk && Number.isFinite(sd)) {
      const r = Math.log(closes.at(-1)! / closes.at(-1 - wk)!);
      push('week', { name: 'Last week’s move', vote: r / (sd * Math.sqrt(wk)), w: 1, note: `${(100 * (Math.exp(r) - 1)).toFixed(2)}% (${fx(r / (sd * Math.sqrt(wk)), 1)}σ)` });
    }
    // This month / year: time-series momentum and where the funds sit.
    const mr = L.momentum.rets;
    const momEv = (r: number | undefined, n: number, name: string): Evidence | undefined =>
      r === undefined || !Number.isFinite(sd) ? undefined : { name, vote: Math.log(1 + r) / (sd * Math.sqrt(n)), w: 1, note: `${(100 * r).toFixed(1)}% (${fx(Math.log(1 + r) / (sd * Math.sqrt(n)), 1)}σ)` };
    push('month', momEv(mr[0], 21, '1-month momentum'));
    push('month', momEv(mr[1], 63, '3-month momentum'));
    push('month', mkVote(L.market.daily, 'Daily market state (20 d)', 1));
    if (lf) push('month', { name: lf.group === 'levFunds' ? 'Hedge funds net position' : 'Large speculators net', vote: lf.cotIndex >= 90 || lf.cotIndex <= 10 ? 0 : Math.sign(lf.net) * 0.6, w: 1, note: `net ${sg(lf.net)} (${fx(lf.netPctOi, 1)}% of OI)${lf.cotIndex >= 90 || lf.cotIndex <= 10 ? ' — at a 3-year extreme: crowded, not counted' : ''}` });
    if (nb) push('month', { name: 'Economic surprises (7 d)', vote: nb.v, w: 0.5, note: `bias ${fx(nb.v)}` });
    push('year', momEv(mr[2], 126, '6-month momentum'));
    push('year', momEv(mr[3], 252, '12-month momentum'));
    if (lf) push('year', { name: 'Fund positioning vs 3 years', vote: lf.cotIndex >= 90 ? -0.4 : lf.cotIndex <= 10 ? 0.4 : (lf.cotIndex - 50) / 80, w: 1, note: `COT index ${fx(lf.cotIndex, 0)}${lf.cotIndex >= 90 ? ': most long in 3 y (reversal risk)' : lf.cotIndex <= 10 ? ': most short in 3 y (squeeze risk)' : ''}` });
    const nowSigma = st.close > 0 && L.avgBucketMin > 0 ? (st.sigma / st.close) * Math.sqrt(60 / L.avgBucketMin) : NaN;
    const rows = horizonOutlook(ev, st.close, sd, nowSigma, days);
    // A high-impact release can reverse any short-term read: halve the near-term confidence and wait it out.
    const nw = live ? newsWindow() : undefined;
    if (nw) for (const r of rows) if (r.id === 'now' || r.id === 'day') {
      r.confidence /= 2;
      r.play = `Stand aside until 15 min after the release; then: ${r.play.charAt(0).toLowerCase()}${r.play.slice(1)}`;
    }
    return rows;
  };

  const outlookRows = () => outlookFor(lab, dailyCloses, lastBars, sym, true);
  const outlookCard = () => {
    const rows = outlookRows();
    if (!rows) return '';
    const nw = newsWindow();
    const bar = (x: number) => `<span class="stx-bar"><i style="left:${x >= 0 ? 50 : 50 + x * 50}%;width:${Math.abs(x) * 50}%;background:${x >= 0 ? '#26a69a' : '#ef5350'}"></i></span>`;
    return `<div class="stx-card stx-wide"><h4>Outlook by horizon — now, today, this week, this month, this year</h4><div class="stx-tw"><table class="stx-t stx-dec"><thead><tr><th>Horizon</th><th>Lean</th><th></th><th>Confidence</th><th>Expected range (68 % · 95 %)</th><th>Evidence (vote)</th><th>How to trade it</th></tr></thead><tbody>${rows
      .map(
        (r) => `<tr><td><b>${HORIZON_LABEL[r.id]}</b></td><td><span class="stx-side stx-${r.side === 'Bullish' ? 'long' : r.side === 'Bearish' ? 'short' : 'flat'}">${r.side}</span></td><td>${bar(r.lean)} ${r.lean >= 0 ? '+' : ''}${fx(r.lean)}</td><td>${pc(r.confidence)}<div class="stx-m">${r.evidence.length} inputs · ${pc(r.agreement)} agree</div></td><td>${r.range ? `${fmtP(r.range.lo1)} – ${fmtP(r.range.hi1)}<div class="stx-m">95 %: ${fmtP(r.range.lo2)} – ${fmtP(r.range.hi2)} · ±${pc(r.range.sigmaPct, 2)}</div>` : '–'}</td><td>${r.evidence.length ? r.evidence.map((e) => `<div><span class="${cls(e.vote)}">${e.vote >= 0 ? '+' : ''}${fx(e.vote)}</span> ${esc(e.name)}: <span class="stx-m">${esc(e.note)}</span></div>`).join('') : '<span class="stx-m">no data for this horizon yet</span>'}</td><td>${esc(r.play)}${(r.id === 'now' || r.id === 'day') && nw ? `<div class="stx-neg">News window: ${esc(nw.ev.currency)} ${esc(nw.ev.title)} ${esc(until(nw.ev.ts))} (confidence halved)</div>` : ''}</td></tr>`,
      )
      .join('')}</tbody></table></div><p class="stx-m">Each horizon combines only the evidence that works on that time scale: tape and order flow for now / today; economic surprises, COT weekly changes and the daily trend for the week; time-series momentum (Moskowitz-Ooi-Pedersen) and fund positioning for months and the year. Lean = weighted vote; confidence also needs agreement and enough inputs (under 2 units of evidence it is capped at 50 %). The range is volatility, not a direction: realised daily σ (last 60 days) × √days. This is what the public footprints of institutions say, not their private plans — no tool can see those. Load the COT file to add hedge-fund positioning.</p></div>`;
  };

  const riskCard = () => {
    const r = lab?.risk;
    const st = lab?.states.at(-1);
    if (!r || !st) return '';
    return `<div class="stx-card"><h4>Risk per bucket</h4><table class="stx-t"><tbody>
<tr><td>σ (one bucket)</td><td>${pc(r.sigma, 3)} · ${fmtP(st.sigma)}</td></tr>
<tr><td>VaR 95 % historical</td><td>${pc(r.var95.hist, 3)} · ${fmtP(r.var95.hist * st.close)}</td></tr>
<tr><td>VaR 95 % parametric / Cornish-Fisher</td><td>${pc(r.var95.param, 3)} / ${pc(r.var95.cf, 3)}</td></tr>
<tr><td>CVaR 95 % (expected shortfall)</td><td>${pc(r.cvar95, 3)}</td></tr>
<tr><td>Kelly f* = μ/σ² · capped</td><td>${fx(r.kelly, 3)} · ${fx(r.kellyCapped, 3)} (cap ${ML_DEFAULTS.kellyCap})</td></tr>
<tr><td>Sizing inputs</td><td>equity ${fmtNum(U.equity)} · ${U.riskPct}% risk · $${cfg().pointValue} per point</td></tr>
</tbody></table></div>`;
  };

  const scorecard = () => {
    const o = lab?.oos;
    if (!lab || !o) return '';
    if (!o.trades) return `<div class="stx-card"><h4>Strategy scorecard — out of sample (last ${pc(1 - ML_DEFAULTS.trainShare)}, ${o.bars} buckets)</h4><p class="stx-m">The combined signal took no trades out of sample (every bucket FLAT), so there is no Sharpe, PSR or MinTRL to report. That is the honest answer: on this history no model earned a weight.</p></div>`;
    const passes = o.n >= o.minTrl && o.psr >= 0.95;
    return `<div class="stx-card"><h4>Strategy scorecard — out of sample (last ${pc(1 - ML_DEFAULTS.trainShare)}, ${o.bars} buckets)</h4><table class="stx-t"><tbody>
<tr><td>Sharpe per bucket · annualised (${fmtNum(lab.bucketsPerYear)} buckets / yr)</td><td>${fx(o.sr, 3)} · <b>${fx(o.srAnn)}</b></td></tr>
<tr><td>95 % band (non-normal SE)</td><td>${fx(o.ciLow, 3)} … ${fx(o.ciHigh, 3)}</td></tr>
<tr><td>Skew · kurtosis</td><td>${fx(o.skew)} · ${fx(o.kurt)}</td></tr>
<tr><td>PSR (SR* = 0)</td><td class="${o.psr >= 0.95 ? 'stx-pos' : 'stx-neg'}"><b>${fx(o.psr, 3)}</b></td></tr>
<tr><td>MinTRL</td><td>${Number.isFinite(o.minTrl) ? `${fmtNum(o.minTrl)} buckets (≈ ${fx((o.minTrl / lab.bucketsPerYear) * 365, 1)} days) — have ${o.n}` : '∞ (no positive Sharpe)'}</td></tr>
<tr><td>Position changes · hit rate · max drawdown</td><td>${o.trades} · ${pc(o.winRate)} · ${pc(o.maxDd, 1)}</td></tr>
<tr><td>Verdict</td><td><b class="${passes ? 'stx-pos' : 'stx-neg'}">${passes ? 'PASSES (PSR ≥ 0.95 after MinTRL)' : o.n < o.minTrl ? 'not enough track record yet' : 'FAILS — kill-switch'}</b></td></tr>
</tbody></table></div>`;
  };

  const bucketTable = () => {
    if (!lab?.states.length) return '';
    const rows = lab.states.slice(-20).reverse();
    return `<div class="stx-card stx-wide"><h4>Last 20 volume buckets (V = ${fmtNum(lab.V)} · ≈ ${fx(lab.avgBucketMin, 1)} min each · ${lab.method === 'exact' ? 'exact aggressor split' : 'BVC split'})</h4><div class="stx-tw"><table class="stx-t"><thead><tr><th>Closed</th><th>Close</th><th>Buy %</th><th>Bought</th><th>Sold</th><th>VPIN</th><th>CDF</th><th>Alert</th><th>z</th><th>OFI σ</th><th>Crash</th></tr></thead><tbody>${rows
      .map((s) => {
        const b = lab!.buckets[s.i];
        const al = Number.isFinite(s.cdf) ? alertLevel(s.cdf) : 0;
        return `<tr><td>${dt(s.t)}</td><td>${fmtP(s.close)}</td><td class="${cls(s.buyShare - 0.5)}">${pc(s.buyShare)}</td><td>${fmtNum(b.vBuy)}</td><td>${fmtNum(b.vSell)}</td><td>${fx(s.vpin, 3)}</td><td>${fx(s.cdf)}</td><td><span class="stx-pill ${ALERT_CLS[al]}">${ALERT_TXT[al]}</span></td><td>${fx(s.z)}</td><td>${fx(s.ofiZ, 1)}</td><td>${fx(s.crash)}</td></tr>`;
      })
      .join('')}</tbody></table></div></div>`;
  };

  const toxicityBoard = () => {
    if (!board.length) return '';
    const H: HorizonId[] = ['now', 'day', 'week', 'month', 'year'];
    const rows = board.map((row) => ({ row, ol: row.r ? outlookFor(row.r, row.closes ?? [], row.bars ?? [], row.symbol, row.symbol === sym) : undefined }));
    const key = (x: (typeof rows)[number]) => {
      if (U.scanSort === 'tox') return x.row.r?.states.at(-1)?.cdf ?? -1;
      const h = x.ol?.find((o) => o.id === U.scanSort);
      return h ? Math.abs(h.lean) * h.confidence : -1;
    };
    rows.sort((p, q) => key(q) - key(p));
    const rmBtn = (x: string) => (x === sym ? '' : U.watch.includes(x) ? `<button type="button" data-st-rm="${esc(x)}" title="Remove from my list">✕</button>` : `<button type="button" data-st-addw="${esc(x)}" title="Add to my list">＋</button>`);
    const cell = (o: HorizonRow | undefined) =>
      o ? `<span class="${o.side === 'Bullish' ? 'stx-pos' : o.side === 'Bearish' ? 'stx-neg' : 'stx-m'}">${o.side === 'Bullish' ? '▲' : o.side === 'Bearish' ? '▼' : '•'} ${pc(o.confidence)}</span>` : '–';
    const sortSel = `<select data-st="scanSort">${(
      [
        ['tox', 'toxicity (VPIN CDF)'],
        ['now', 'strongest now'],
        ['day', 'strongest today'],
        ['week', 'strongest this week'],
        ['month', 'strongest this month'],
        ['year', 'strongest this year'],
      ] as const
    )
      .map(([v, l]) => `<option value="${v}" ${U.scanSort === v ? 'selected' : ''}>${l}</option>`)
      .join('')}</select>`;
    return `<div class="stx-card stx-wide"><h4>Scanner — one asset, your list, a market or every asset on the feed (click one to analyse it)</h4><div class="stx-row" style="margin:0 0 8px">Scan <select data-st="scanScope"><option value="one" ${U.scanScope === 'one' ? 'selected' : ''}>this asset only</option><option value="list" ${U.scanScope === 'list' ? 'selected' : ''}>my list (${U.watch.length})</option>${markets()
      .map(([m, n]) => `<option value="m:${esc(m)}" ${U.scanScope === 'm:' + m ? 'selected' : ''}>market: ${esc(m.replace(/_/g, ' '))} (${n})</option>`)
      .join('')}<option value="all" ${U.scanScope === 'all' ? 'selected' : ''}>all on the feed (${feedSyms.list.length})</option></select>${U.scanScope === 'all' || U.scanScope.startsWith('m:') ? `top <select data-st="scanTop">${[10, 25, 50, 100, 200].map((n) => `<option value="${n}" ${U.scanTop === n ? 'selected' : ''}>${n}</option>`).join('')}</select> most active` : ''}<button type="button" data-st-act="scan" class="stx-go" style="margin-left:0">${scan.running ? `■ Stop (${scan.done}/${scan.total})` : '▶ Scan'}</button>${scan.at && !scan.running ? `<span class="stx-m">scanned ${tm(scan.at)}</span>` : ''} · Sort by ${sortSel}<input type="text" placeholder="Add symbols on this feed, comma-separated (e.g. frxGBPUSD, frxXAUUSD)" data-st="watchAdd" style="width:330px"><button type="button" data-st-act="watchAdd">Add</button></div><div class="stx-tw"><table class="stx-t"><thead><tr><th>Symbol</th><th>Price</th><th>Action</th><th>Market (intraday)</th><th>Daily</th><th>VPIN CDF</th><th>Now</th><th>Today</th><th>Week</th><th>Month</th><th>Year</th><th></th></tr></thead><tbody>${rows
      .map(({ row, ol }) => {
        const st = row.r?.states.at(-1);
        if (!st) return `<tr><td><b>${esc(row.symbol)}</b></td><td colspan="10" class="stx-m">${esc(row.err ?? row.r?.notes[0] ?? 'scanning…')}</td><td>${rmBtn(row.symbol)}</td></tr>`;
        const al = alertLevel(st.cdf);
        const d = row.r!.decision;
        const mk = row.r!.market.medium ?? row.r!.market.short;
        const dk = row.r!.market.daily;
        return `<tr class="${row.symbol === sym ? 'stx-live' : ''}"><td><a href="#" data-st-act="pick" data-sym="${esc(row.symbol)}"><b>${esc(symName(row.symbol) || row.symbol)}</b></a>${symName(row.symbol) && symName(row.symbol) !== row.symbol ? ` <span class="stx-m">${esc(row.symbol)}</span>` : ''}${row.symbol === sym ? ' <span class="stx-m">(selected)</span>' : ''}</td><td>${fmtP(st.close)}</td><td>${d ? `<span class="stx-side stx-${d.side.toLowerCase()}">${d.side}</span>` : '–'}</td><td>${mk ? `<span class="stx-mk stx-mk-${mk.kind}">${MARKET_LABEL[mk.kind]}</span>` : '–'}</td><td>${dk ? `<span class="stx-mk stx-mk-${dk.kind}">${MARKET_LABEL[dk.kind]}</span>` : '–'}</td><td>${fx(st.cdf)} <span class="stx-pill ${ALERT_CLS[al]}">${ALERT_TXT[al]}</span></td>${H.map((h) => `<td>${cell(ol?.find((o) => o.id === h))}</td>`).join('')}<td>${rmBtn(row.symbol)}</td></tr>`;
      })
      .join('')}</tbody></table></div><p class="stx-m">Each row runs the full engine on that asset (bars from the chart's feed, ${U.days} d intraday + 400 d daily). Tape, news, COT and crowd inputs are added only for the selected asset. ▲/▼ = lean, % = confidence. Up to 12 assets; rescans every 60 s while Stats is open.</p></div>`;
  };

  const normalityCard = () => {
    if (!lab?.normality.length) return '';
    return `<div class="stx-card"><h4>Why volume buckets — return normality by bar type</h4><table class="stx-t"><thead><tr><th>Bars</th><th>n</th><th>Skew</th><th>Kurtosis</th><th>Jarque-Bera</th></tr></thead><tbody>${lab.normality.map((r) => `<tr><td>${r.type}</td><td>${r.n}</td><td>${fx(r.skew)}</td><td>${fx(r.kurt, 1)}</td><td>${fmtNum(r.jb)}</td></tr>`).join('')}</tbody></table><p class="stx-m">Skew nearer 0, kurtosis nearer 3 and a smaller JB = closer to IID normal (the volume clock).</p></div>`;
  };

  // ── Terminal-style functions ──
  const pctS = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '–');
  const corrCard = () => {
    // Pairwise on the days both assets traded (a 7-day crypto series against a 5-day stock series must not be paired by position).
    const syms = board.filter((b) => b.closes && b.closes.length >= 12).map((b) => b.symbol);
    let nMin = Infinity;
    const m = syms.map((x, i) =>
      syms.map((y, j) => {
        if (i === j) return 1;
        const al = alignDaily(x, y);
        if (!al || al[0].length < 12) return NaN;
        const c = corrMatrix({ a: al[0], b: al[1] }, 60);
        nMin = Math.min(nMin, c.n);
        return c.m[0][1];
      }),
    );
    const r = { syms, m, n: Number.isFinite(nMin) ? nMin : 0 };
    if (r.syms.length < 2) return `<div class="stx-card stx-wide" data-card="corr"><h4>CORR — correlation matrix</h4>${(autoPeers(), peersMsg('The correlation matrix'))}</div>`;
    const bg = (v: number) => (Number.isFinite(v) ? (v >= 0 ? `rgba(38,166,154,${(Math.abs(v) * 0.55).toFixed(2)})` : `rgba(239,83,80,${(Math.abs(v) * 0.55).toFixed(2)})`) : 'transparent');
    const nm = (x: string) => esc(symName(x) || x);
    // Strongest pairs (hedges and duplicates).
    const pairs: Array<[string, string, number]> = [];
    r.syms.forEach((a, i) => r.syms.forEach((b, j) => j > i && Number.isFinite(r.m[i][j]) && pairs.push([a, b, r.m[i][j]])));
    pairs.sort((p, q) => Math.abs(q[2]) - Math.abs(p[2]));
    return `<div class="stx-card stx-wide" data-card="corr"><h4>CORR — correlation of daily returns (last ${r.n} days)</h4><div class="stx-tw"><table class="stx-t stx-corr"><thead><tr><th></th>${r.syms.map((x) => `<th>${nm(x)}</th>`).join('')}</tr></thead><tbody>${r.syms.map((a, i) => `<tr><th>${nm(a)}</th>${r.m[i].map((v) => `<td style="background:${bg(v)}">${fx(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div><p class="stx-m">Strongest: ${pairs.slice(0, 4).map(([a, b, v]) => `${nm(a)} / ${nm(b)} ${fx(v)}`).join(' · ')}. Above +0.8: the same trade twice (size them together). Below −0.8: a natural hedge.</p></div>`;
  };
  const volCard = () => {
    const ann = isCrypto(sym) ? 365 : 252;
    const rows = volCone(dailyCloses, ann);
    if (!rows.length) return `<div class="stx-card" data-card="hvt"><h4>HVT — volatility cone</h4><p class="stx-m">Needs about 30 daily closes.</p></div>`;
    const read = rows[1] ?? rows[0];
    const word = read.pct >= 0.8 ? 'high: expect wide ranges, cut size' : read.pct <= 0.2 ? 'compressed: a breakout is more likely than usual' : 'normal';
    return `<div class="stx-card" data-card="hvt"><h4>HVT — realised volatility cone (annualised)</h4><table class="stx-t"><thead><tr><th>Window</th><th>Now</th><th>Min</th><th>Median</th><th>Max</th><th>Percentile</th></tr></thead><tbody>${rows.map((v) => `<tr><td>${v.window} d</td><td><b>${pctS(v.now)}</b></td><td>${pctS(v.min)}</td><td>${pctS(v.median)}</td><td>${pctS(v.max)}</td><td class="${v.pct >= 0.8 ? 'stx-neg' : v.pct <= 0.2 ? 'stx-warnt' : ''}">${(v.pct * 100).toFixed(0)} %ile</td></tr>`).join('')}</tbody></table><p class="stx-m">${read.window}-day volatility is ${word} (percentile ${(read.pct * 100).toFixed(0)} of the last ${dailyCloses.length} days).</p></div>`;
  };
  const seasonCard = () => {
    const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const wd = seasonality(dailyBars.get(sym) ?? [], 'weekday');
    // Hourly closes from the intraday bars (UTC hours).
    const hourly: Array<{ t: number; c: number }> = [];
    for (const b of lastBars) {
      const h = Math.floor(b.t / 3_600_000) * 3_600_000;
      if (hourly.length && hourly[hourly.length - 1].t === h) hourly[hourly.length - 1].c = b.c;
      else hourly.push({ t: h, c: b.c });
    }
    const hr = seasonality(hourly, 'hour');
    if (!wd.length && !hr.length) return `<div class="stx-card" data-card="seag"><h4>SEAG — seasonality</h4><p class="stx-m">No history yet.</p></div>`;
    const bar = (r: { mean: number; t: number }, max: number) => `<span class="stx-bar"><i style="${r.mean >= 0 ? 'left:50%' : `right:50%`};width:${Math.min(50, (Math.abs(r.mean) / (max || 1)) * 50).toFixed(0)}%;background:${r.mean >= 0 ? '#26a69a' : '#ef5350'};opacity:${Math.abs(r.t) >= 2 ? 1 : 0.45}"></i></span>`;
    const mw = Math.max(...wd.map((r) => Math.abs(r.mean)), 1e-12);
    const mh = Math.max(...hr.map((r) => Math.abs(r.mean)), 1e-12);
    const now = new Date();
    return `<div class="stx-card" data-card="seag"><h4>SEAG — seasonality (average return by UTC weekday and hour)</h4><table class="stx-t"><thead><tr><th>Day</th><th>Avg</th><th></th><th>Up %</th><th>n</th></tr></thead><tbody>${wd.map((r) => `<tr class="${r.key === now.getUTCDay() ? 'stx-live' : ''}"><td>${DOW[r.key]}</td><td class="${cls(r.mean)}">${(r.mean * 100).toFixed(3)}%</td><td>${bar(r, mw)}</td><td>${pc(r.hit)}</td><td>${r.n}</td></tr>`).join('')}</tbody></table><div class="stx-tw stx-short"><table class="stx-t"><thead><tr><th>Hour (UTC)</th><th>Avg</th><th></th><th>Up %</th><th>n</th></tr></thead><tbody>${hr.map((r) => `<tr class="${r.key === now.getUTCHours() ? 'stx-live' : ''}"><td>${String(r.key).padStart(2, '0')}:00</td><td class="${cls(r.mean)}">${(r.mean * 100).toFixed(3)}%</td><td>${bar(r, mh)}</td><td>${pc(r.hit)}</td><td>${r.n}</td></tr>`).join('')}</tbody></table></div><p class="stx-m">Faded bars are not significant (|t| &lt; 2). The current day and hour are highlighted. ${U.days} days of intraday data for hours, about 400 days for weekdays.</p></div>`;
  };

  // ── Alerts (ALRT), copy, export ──
  let lastAlert = { sym: '', side: '', al: 0, news: false, trap: 0 };
  const notify = (title: string, body: string) => {
    status = `🔔 ${title}: ${body}`;
    try {
      if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body });
    } catch {
      /* notifications not available */
    }
  };
  function checkAlerts() {
    const st = lab?.states.at(-1);
    if (!U.alerts || !lab || !st) return;
    const side = lab.decision?.side ?? 'FLAT';
    const al = alertLevel(st.cdf);
    const nw = !!newsWindow();
    const tp = trapNow();
    if (lastAlert.sym === sym) {
      if (side !== lastAlert.side && side !== 'FLAT') notify(`${sym}: ${side}`, `Stats turned ${side}. ${lab.decision?.reason ?? ''}`.slice(0, 180));
      if (al >= 3 && lastAlert.al < 3) notify(`${sym}: toxic flow`, `VPIN CDF ${fx(st.cdf)}: informed traders active, widen or stand aside.`);
      if (nw && !lastAlert.news) notify(`${sym}: news window`, 'High-impact release within 30 min: new trades are vetoed.');
      if (tp && tp.t !== lastAlert.trap) notify(`${sym}: ${TRAP_LABEL[tp.kind]}`, `Failed break of ${tp.levelName} ${fmtP(tp.level)} (extreme ${fmtP(tp.extreme)}).`);
    }
    lastAlert = { sym, side, al, news: nw, trap: tp?.t ?? 0 };
  }
  const setupText = () => {
    const su = setupNow();
    if (!su) return `${sym}: no setup (stand aside)`;
    return `${sym} ${su.status === 'planned' ? 'PLANNED ' : ''}${su.side}\nEntry ${fmtP(su.entry)} (${su.entryFrom})\nSL ${fmtP(su.stop)}\nTP ${fmtP(su.target)} (${su.targetFrom})\nR:R ${fx(su.rr, 1)}\n${su.note}\nTradeMax Stats ${new Date().toISOString().slice(0, 16)}Z (signals only)`;
  };
  const exportCsv = () => {
    const H: HorizonId[] = ['now', 'day', 'week', 'month', 'year'];
    const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['symbol', 'name', 'price', 'action', 'market', 'daily', 'vpin', 'cdf', 'regime', ...H.flatMap((h) => [`${h}_side`, `${h}_conf`])].join(',')];
    for (const row of board) {
      const st = row.r?.states.at(-1);
      if (!st || !row.r) continue;
      const ol = outlookFor(row.r, row.closes ?? [], row.bars ?? [], row.symbol, row.symbol === sym);
      lines.push([row.symbol, symName(row.symbol), st.close, row.r.decision?.side ?? '', (row.r.market.medium ?? row.r.market.short)?.kind ?? '', row.r.market.daily?.kind ?? '', st.vpin.toFixed(4), st.cdf.toFixed(3), st.regime, ...H.flatMap((h) => { const o = ol?.find((x) => x.id === h); return [o?.side ?? '', o ? o.confidence.toFixed(2) : '']; })].map(q).join(','));
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    a.download = `trademax-stats-${kindNow()}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5_000);
  };

  // ── Economic surprise index (all currencies) ──
  const surpriseCard = () => {
    if (!surpriseObs.length) return '';
    const idx = surpriseIndex(surpriseObs, Date.now());
    const curs = assetCurrencies(sym);
    const diff = curs.reduce((a, c) => a + c.sign * (idx.find((x) => x.currency === c.cur)?.index ?? 0), 0);
    const bar = (v: number) => `<span class="stx-bar" style="width:120px"><i style="${v >= 0 ? 'left:50%' : 'right:50%'};width:${Math.min(50, Math.abs(v) * 50).toFixed(0)}%;background:${v >= 0 ? '#26a69a' : '#ef5350'}"></i></span>`;
    const read = curs.length
      ? `For ${esc(sym)}: ${curs.map((c) => `${c.cur} ${fx(idx.find((x) => x.currency === c.cur)?.index ?? NaN)}`).join(' vs ')} → differential <b class="${cls(diff)}">${diff >= 0 ? '+' : ''}${fx(diff)}</b> (${Math.abs(diff) < 0.2 ? 'no clear edge from data' : diff > 0 ? 'economic data favour this asset going up' : 'economic data favour this asset going down'}).`
      : '';
    return `<div class="stx-card" data-card="esi"><h4>ESI — economic surprise index by currency (30 days, recent weighs more)</h4><table class="stx-t"><thead><tr><th>Currency</th><th>Index</th><th></th><th>Releases</th></tr></thead><tbody>${idx.map((r) => `<tr class="${curs.some((c) => c.cur === r.currency) ? 'stx-live' : ''}"><td><b>${esc(r.currency)}</b></td><td class="${cls(r.index)}">${r.index >= 0 ? '+' : ''}${fx(r.index)}</td><td>${bar(r.index)}</td><td>${r.n}</td></tr>`).join('')}</tbody></table><p class="stx-m">${read} +1 = every number beat forecast, −1 = every number missed (high impact counts 3×, 7-day half-life). Built only from the releases in the loaded calendar.</p></div>`;
  };
  // ── Relative value: the selected asset against every scanned asset ──
  const rvCard = () => {
    // Both legs on the same dates (aligned by day), not by array position.
    const rows = board
      .filter((b) => b.symbol !== sym && (b.closes?.length ?? 0) >= 60)
      .map((b) => {
        const al = alignDaily(sym, b.symbol);
        return { s: b.symbol, p: al && al[0].length >= 60 ? pairStats(al[0], al[1], 120) : undefined };
      })
      .filter((x): x is { s: string; p: NonNullable<ReturnType<typeof pairStats>> } => !!x.p)
      .sort((a, b) => Number(b.p.coint) - Number(a.p.coint) || Math.abs(b.p.z) - Math.abs(a.p.z));
    if (!rows.length) return `<div class="stx-card stx-wide" data-card="rv"><h4>RV — relative value / pairs</h4>${(autoPeers(), peersMsg('Relative value'))}</div>`;
    const nm = (x: string) => esc(symName(x) || x);
    return `<div class="stx-card stx-wide" data-card="rv"><h4>RV — relative value: ${nm(sym)} against each scanned asset (120 days)</h4><div class="stx-tw"><table class="stx-t"><thead><tr><th>Pair</th><th>Corr</th><th>Hedge β</th><th>Spread z</th><th>ADF t</th><th>Cointegrated</th><th>Half-life</th><th>Read</th></tr></thead><tbody>${rows
      .map(({ s: o, p }) => {
        const rich = p.z >= 2;
        const cheap = p.z <= -2;
        const read = !p.coint ? '<span class="stx-m">not cointegrated: no pair trade</span>' : rich ? `spread rich: sell ${nm(sym)} / buy ${fx(p.beta)}× ${nm(o)}` : cheap ? `spread cheap: buy ${nm(sym)} / sell ${fx(p.beta)}× ${nm(o)}` : '<span class="stx-m">inside ±2σ: wait</span>';
        return `<tr class="${p.coint && Math.abs(p.z) >= 2 ? 'stx-live' : ''}"><td><b>${nm(sym)}</b> / ${nm(o)}</td><td>${fx(p.corr)}</td><td>${fx(p.beta)}</td><td class="${Math.abs(p.z) >= 2 ? 'stx-warnt' : ''}"><b>${fx(p.z)}</b></td><td>${fx(p.adfT)}</td><td>${p.coint ? '<span class="stx-pill stx-ok">yes</span>' : '<span class="stx-pill">no</span>'}</td><td>${Number.isFinite(p.halfLife) ? `${p.halfLife.toFixed(1)} d` : '–'}</td><td>${read}</td></tr>`;
      })
      .join('')}</tbody></table></div><p class="stx-m">Spread = log price − β × log price of the other asset. Cointegrated = Engle-Granger t below the 5 % MacKinnon critical value for the sample (≈ −3.39 at 120 days): the spread has tended to come back. Half-life = days to close half the gap. Correlation alone is not enough for a pair trade.</p></div>`;
  };
  // ── WIRP: the policy-rate path priced by Fed funds futures ──
  const wirpCard = () => {
    if (!rates.quotes.length) return `<div class="stx-card" data-card="wirp"><h4>WIRP — Fed rate path (Fed funds futures)</h4><p class="stx-m">${rates.err ? `Could not load: ${esc(rates.err)}` : 'Loading Fed funds futures and the effective rate…'}</p></div>`;
    const effr = rates.effr!;
    const path = ratePath(rates.quotes, effr);
    const mon = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' });
    const last = path.at(-1);
    let meet = '';
    if (fomcNext) {
      const d = new Date(fomcNext);
      const mStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      const row = path.find((p) => p.month === mStart);
      const N = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      // The decision takes effect the day after the announcement.
      const o = row ? meetingOdds(row.rate, effr, d.getUTCDate() + 1, N) : undefined;
      if (o) meet = `<p class="stx-read">Next FOMC <b>${d.toLocaleString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })}</b>: ${o.outcomes.map((x) => `<b class="${x.bp < 0 ? 'stx-pos' : x.bp > 0 ? 'stx-neg' : ''}">${pc(x.p)} ${x.bp === 0 ? 'hold' : x.bp < 0 ? `${-x.bp} bp cut` : `${x.bp} bp hike`}</b>`).join(' · ')} (implied move ${o.moveBp >= 0 ? '+' : ''}${o.moveBp.toFixed(0)} bp).</p>`;
    }
    return `<div class="stx-card" data-card="wirp"><h4>WIRP — Fed rate path priced by Fed funds futures</h4><p class="stx-m" style="margin:0 0 6px">Effective Fed funds ${effr.toFixed(2)} %${rates.target ? ` (target ${rates.target[0].toFixed(2)}–${rates.target[1].toFixed(2)} %)` : ''} · ${esc(rates.effrDate ?? '')}</p>${meet}<div class="stx-tw stx-short"><table class="stx-t"><thead><tr><th>Month</th><th>Implied rate</th><th>vs today</th><th>Moves priced</th></tr></thead><tbody>${path.map((p) => `<tr><td>${mon(p.month)}</td><td>${p.rate.toFixed(3)} %</td><td class="${p.bp < -5 ? 'stx-pos' : p.bp > 5 ? 'stx-neg' : ''}">${p.bp >= 0 ? '+' : ''}${p.bp.toFixed(0)} bp</td><td>${p.moves >= 0 ? '+' : ''}${p.moves.toFixed(2)} × 25 bp</td></tr>`).join('')}</tbody></table></div><p class="stx-m">${last ? `By ${mon(last.month)} the market prices ${Math.abs(last.moves).toFixed(1)} ${last.moves < 0 ? 'cuts' : 'hikes'} of 25 bp (${last.bp >= 0 ? '+' : ''}${last.bp.toFixed(0)} bp). ` : ''}Each future settles on 100 − that month's average rate. Cuts are usually good for stocks and gold and bad for the dollar. Next-meeting odds appear when the FOMC date is in the loaded calendar. Quotes via Yahoo, effective rate from the New York Fed.</p></div>`;
  };

  const logCard = () => {
    const rows = log
      .filter((l) => !sym || l.symbol === sym)
      .slice(-30)
      .reverse();
    return `<div class="stx-card stx-wide"><h4>Signal log${sym ? ` — ${esc(sym)}` : ''}</h4><div class="stx-tw stx-short"><table class="stx-t"><thead><tr><th>Time</th><th>Symbol</th><th>Decision</th><th>Net</th><th>Reason</th></tr></thead><tbody>${rows.length ? rows.map((l) => `<tr><td>${dt(l.ts)}</td><td>${esc(l.symbol)}</td><td><span class="stx-side stx-${esc(l.side.toLowerCase())}">${esc(l.side)}</span></td><td>${fx(l.score)}</td><td>${esc(l.reason)}</td></tr>`).join('') : '<tr><td colspan="5" class="stx-m">No decisions logged yet.</td></tr>'}</tbody></table></div></div>`;
  };

  const kpis = () => {
    const st = lab?.states.at(-1);
    const d = lab?.decision;
    if (!st || !d || !lab) return '';
    const al = alertLevel(st.cdf);
    const k = (t: string, v: string, s: string, c = '') => `<div class="stx-k ${c}"><small>${t}</small><b>${v}</b><span>${s}</span></div>`;
    const mv = lab.momentum.vote;
    return `<div class="stx-kpis">${k('Action', d.side, `net ${d.netScore >= 0 ? '+' : ''}${fx(d.netScore)}`, `stx-k-${d.side.toLowerCase()}`)}${k('VPIN', fx(st.vpin, 3), `CDF ${fx(st.cdf)} · ${ALERT_TXT[al]}`, al >= 2 ? 'stx-k-short' : '')}${k('Flow now', pc(st.buyShare), 'buyer-initiated, last bucket', st.buyShare > 0.55 ? 'stx-k-long' : st.buyShare < 0.45 ? 'stx-k-short' : '')}${k('Market', lab.market.medium ? MARKET_LABEL[lab.market.medium.kind] : lab.market.short ? MARKET_LABEL[lab.market.short.kind] : '–', lab.market.daily ? `daily: ${MARKET_LABEL[lab.market.daily.kind]}` : '100 buckets', lab.market.medium?.kind === 'rally' || lab.market.medium?.kind === 'breakoutUp' ? 'stx-k-long' : lab.market.medium?.kind === 'selloff' || lab.market.medium?.kind === 'breakoutDown' ? 'stx-k-short' : '')}${k('Regime', st.regime, `crash ${fx(st.crash)}`, st.regime === 'explosive' ? 'stx-k-short' : '')}${k('Price z', `${st.z >= 0 ? '+' : ''}${fx(st.z)}`, `H ${fx(st.hurst)} · ADF p ${fx(st.adfP)}`)}${k('Daily bias', `${mv >= 0 ? '+' : ''}${mv}/4`, 'momentum vote', mv >= 3 ? 'stx-k-long' : mv <= -3 ? 'stx-k-short' : '')}${(() => { const nx = news.rows.find((r) => r.ev.impact === 'High' && r.ev.ts >= Date.now() - 15 * 60_000); const nb = newsBias(); return news.rows.length ? k('News', nx ? until(nx.ev.ts) : 'clear', nx ? `${nx.ev.currency} ${nx.ev.title}` : `bias ${nb ? fx(nb.v) : '–'}`, newsWindow() ? 'stx-k-short' : '') : ''; })()}${k('OOS PSR', lab.oos?.trades ? fx(lab.oos.psr) : '–', lab.oos?.trades ? `SR ${fx(lab.oos.srAnn)} / yr` : 'no trades out of sample')}</div>`;
  };

  /** Entry / stop / target from the Stats (live decision, else a pullback plan in the direction of the lean). */
  const setupNow = (): TradeSetup | undefined => {
    const st = lab?.states.at(-1);
    if (!lab || !st) return undefined;
    const ol = outlookRows();
    const h = ol?.find((o) => o.id === 'day' && o.side !== 'Neutral') ?? ol?.find((o) => o.id === 'now');
    const tp = trapNow();
    const b5 = bars5();
    const hidePlan = (x: TradeSetup | undefined) => (x?.status === 'planned' && !U.plans ? undefined : x);
    const sw = b5.slice(-26, -2);
    return hidePlan(tradeSetup({
      decision: lab.decision,
      lean: h?.side ?? 'Neutral',
      close: st.close,
      stopDist: ML_DEFAULTS.stopK * st.sigma,
      levels: sessionLevels(lastBars).today,
      trap: tp,
      trapMode: U.traps,
      swingLow: sw.length ? Math.min(...sw.map((b) => b.l)) : undefined,
      swingHigh: sw.length ? Math.max(...sw.map((b) => b.h)) : undefined,
    }));
  };
  /** Five-minute bars from the one-minute history (traps and swings are read on these). */
  let b5Cache: { src: MlBar[]; out: MlBar[] } = { src: [], out: [] };
  const bars5 = (): MlBar[] => {
    if (b5Cache.src === lastBars) return b5Cache.out;
    const out: MlBar[] = [];
    for (const b of lastBars) {
      const t = Math.floor(b.t / 300_000) * 300_000;
      const c = out[out.length - 1];
      if (c && c.t === t) {
        c.h = Math.max(c.h, b.h);
        c.l = Math.min(c.l, b.l);
        c.c = b.c;
        c.v += b.v;
      } else out.push({ ...b, t });
    }
    b5Cache = { src: lastBars, out };
    return out;
  };
  /** The freshest trap in the last hour (5-minute bars), unless traps are off. */
  const trapNow = (): Trap | undefined => {
    const st = lab?.states.at(-1);
    if (U.traps === 'off' || !st) return undefined;
    const lv = sessionLevels(lastBars);
    return detectTrap(bars5(), { stopDist: ML_DEFAULTS.stopK * st.sigma, today: lv.today, prev: lv.prev });
  };
  const setupCard = () => {
    const su = setupNow();
    if (!lab?.states.length) return '';
    const tp = trapNow();
    const trapLine = tp ? `<p class="stx-trapln">⚠ ${TRAP_LABEL[tp.kind]} at ${esc(tp.levelName)} ${fmtP(tp.level)}: price ran to ${fmtP(tp.extreme)} and closed back ${tp.kind === 'bullTrap' ? 'below' : 'above'} it ${tp.barsAgo * 5} min ago (${tp.kind === 'bullTrap' ? 'late buyers are trapped: bearish' : 'late sellers are trapped: bullish'}).</p>` : '';
    if (!su) return `<div class="stx-card stx-wide"><h4>Trade setup</h4>${trapLine}<p class="stx-m">${U.plans ? 'No setup: no live signal and no lean today. Stand aside.' : 'No live signal. Planned setups are hidden (Plans button off): only signals show.'}</p></div>`;
    const risk = Math.abs(su.entry - su.stop);
    const row = (k: string, v: number, from: string, c = '') => `<tr><td>${k}</td><td class="${c}"><b>${fmtP(v)}</b></td><td class="stx-m">${esc(from)}</td></tr>`;
    const ban = su.status === 'active' ? `<div class="stx-ban stx-ban-sig stx-ban-${su.side.toLowerCase()}">● SIGNAL — ${su.side} NOW${lab.decision?.vetoes.length ? ' (vetoed: do not take it)' : ''}<small>The desk's models agree and it passed the vetoes. Entry at the market.</small></div>` : su.status === 'trap' ? `<div class="stx-ban stx-ban-trap">⚡ TRAP TRADE — ${su.side}<small>A failed break: the trapped side's stops fuel the move back. A pattern trade, not the desk's signal.</small></div>` : `<div class="stx-ban stx-ban-plan">⏳ PLANNED — ${su.side}, wait<small>Not a signal. Only if price reaches the entry and the desk turns ${su.side}.</small></div>`;
    return `<div class="stx-card stx-wide"><h4>Trade setup</h4>${ban}${trapLine}${su.warn ? `<p class="stx-trapln">⚠ Trap risk for this ${su.side}: ${esc(su.warn)}. Wait for a fresh reason before taking it.</p>` : ''}<div class="stx-row" style="margin:0 0 6px"><span class="stx-side stx-${su.side.toLowerCase()}">${su.side}</span><b>${fx(su.rr, 1)} R</b><span class="stx-m">risk ${fmtP(risk)} per unit · size ${lab.decision && su.status === 'active' ? esc(lab.decision.sizeNote) : su.status === 'trap' ? 'your risk ÷ the stop distance (smaller than a signal)' : 'set when it triggers'}</span></div><table class="stx-t"><tbody>${row('Entry', su.entry, su.entryFrom)}${row('Stop-loss', su.stop, su.stopFrom, 'stx-neg')}${row('Take-profit', su.target, su.targetFrom, 'stx-pos')}</tbody></table><p class="stx-m">${esc(su.note)}. Drawn on the chart with S · On chart. Signals only: nothing is placed.</p></div>`;
  };

  /** Dropdown of every asset on the feed, grouped by market; the first entry follows the chart. */
  const symSelect = () => {
    const cur = sym || target();
    const groups = new Map<string, SymbolInfo[]>();
    for (const x of feedSyms.list) {
      const g = x.market || 'other';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(x);
    }
    const lab2 = (x: SymbolInfo) => {
      const nm = x.name || (x.base && x.quote ? `${x.base}/${x.quote}` : '');
      return nm && nm !== x.symbol ? `${nm} · ${x.symbol}` : x.symbol;
    };
    const known = feedSyms.list.some((x) => x.symbol === cur);
    const opts = [
      `<option value="" ${!U.symbol ? 'selected' : ''}>⟲ Follow the chart (${esc(chartSym() || '—')})</option>`,
      ...(U.symbol && !known ? [`<option value="${esc(cur)}" selected>${esc(cur)}</option>`] : []),
      ...[...groups.entries()].map(([g, xs]) => `<optgroup label="${esc(g.replace(/_/g, ' '))} (${xs.length})">${xs.map((x) => `<option value="${esc(x.symbol)}" ${U.symbol && x.symbol === cur ? 'selected' : ''}>${esc(lab2(x))}</option>`).join('')}</optgroup>`),
    ];
    return `<select class="stx-symin" data-st="symbol" title="Asset to analyse: every symbol on the chart's feed (${feedSyms.list.length}${feedSyms.loading ? ', loading…' : ''})">${opts.join('')}</select>${feedSyms.err ? `<span class="stx-m" title="${esc(feedSyms.err)}">⚠ list</span>` : ''}`;
  };

  function render() {
    if (view.hidden) return;
    const head = `<div class="stx-head"><h2>📊 Stats</h2>${symSelect()}${U.symbol ? `<button type="button" data-st-act="follow" title="Follow the chart's symbol again">⟲ Chart (${esc(chartSym() || '—')})</button>` : '<span class="stx-m">following the chart</span>'}<button type="button" data-st-act="onChart" class="${U.onChart ? 'stx-on' : ''}" title="Show Stats on the chart (levels, decision and the outlook panel)">S · on chart</button><span class="stx-m">${esc(kindNow())}</span>
<label>History <select data-st="days">${[1, 2, 3, 5, 10, 20, 30].map((n) => `<option value="${n}" ${U.days === n ? 'selected' : ''}>${n} d</option>`).join('')}</select></label>
<label>Buckets / day <select data-st="bucketsPerDay">${[25, 50, 100, 200].map((n) => `<option value="${n}" ${U.bucketsPerDay === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
<button type="button" data-st-act="plans" class="${U.plans ? 'stx-on' : ''}" title="Show planned setups (not yet a signal). Off: only live signals (and trap trades) are shown.">⏳ Plans ${U.plans ? 'on' : 'off'}</button><label title="Traps: a break of a key level that fails (stop hunt). Warn flags them and keeps planned stops past nearby swings; Trade also fades a fresh trap.">Traps <select data-st="traps"><option value="off" ${U.traps === 'off' ? 'selected' : ''}>Off</option><option value="warn" ${U.traps === 'warn' ? 'selected' : ''}>Warn</option><option value="trade" ${U.traps === 'trade' ? 'selected' : ''}>Warn + trade them</option></select></label><label>BVC <select data-st="bvcDist"><option value="normal" ${U.bvcDist === 'normal' ? 'selected' : ''}>Normal</option><option value="t" ${U.bvcDist === 't' ? 'selected' : ''}>Student-t</option></select></label>
<label>Equity <input type="number" min="100" step="1000" data-st="equity" value="${U.equity}" style="width:90px"></label>
<label>Risk % <input type="number" min="0.05" step="0.25" data-st="riskPct" value="${U.riskPct}" style="width:56px"></label>
<label><input type="checkbox" data-st="auto" ${U.auto ? 'checked' : ''}> Auto 60 s</label>
<button type="button" class="stx-go" data-st-act="refresh" ${busy ? 'disabled' : ''}>${busy ? 'Loading…' : '↻ Refresh'}</button><button type="button" data-st-act="close" title="Close (Esc)">✕</button></div>`;
    const info = `<div class="stx-status">${esc(status || [srcNote, lab ? `${lab.buckets.length} buckets` : '', ...(lab?.notes ?? []), updated ? `updated ${tm(updated)}` : ''].filter(Boolean).join(' · '))}</div>`;
    const ready = !!lab?.states.length;
    const body = ready
      ? `${kpis()}${setupCard().replace('<div class="stx-card stx-wide">', '<div class="stx-card stx-wide" data-card="setup">')}${outlookCard()}${toxicityBoard().replace('class="stx-card stx-wide"', 'class="stx-card stx-wide" data-card="eqs"')}${flowChart()}${marketCard()}${levelsCard()}${decisionTable()}${newsCard()}${participants()}${playbook()}${modelBoard()}${corrCard()}${rvCard()}<div class="stx-grid">${wirpCard()}${surpriseCard()}</div><div class="stx-grid">${volCard()}${seasonCard()}</div><div class="stx-grid">${regimeCard()}${riskCard()}${scorecard()}${normalityCard()}</div>${bucketTable()}${logCard()}`
      : `${flowChart()}${newsCard()}${participants()}${playbook()}${lab ? `<div class="stx-card stx-wide stx-m">${esc(lab.notes.join(' · ') || 'Not enough data.')}</div>` : ''}${logCard()}`;
    const scroll = view.querySelector('.stx-body')?.scrollTop ?? 0;
    const active = document.activeElement as HTMLElement | null;
    const focusKey = active && view.contains(active) ? active.dataset.st : undefined;
    view.innerHTML = `${head}${info}<div class="stx-body">${body}</div>`;
    const b = view.querySelector('.stx-body');
    if (b) {
      b.scrollTop = scroll;
      // forward: a section in its own window sends its clicks / changes to the page handler (called later, on a click).
      enableSectionWindows(b as HTMLElement, { section: '.stx-card', title: ':scope > h4', key: 'stats', forward: (e) => onView(e) });
    }
    if (focusKey) view.querySelector<HTMLElement>(`[data-st="${focusKey}"]`)?.focus();
  }

  const onView = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-st-act]')?.dataset.stAct;
    if (e.type === 'click' && act) {
      e.preventDefault();
      if (act === 'close') view.hidden = true;
      else if (act === 'plans') togglePlans();
      else if (act === 'peers') loadPeers();
      else if (act === 'scan') {
        if (scan.running) {
          scanCtl?.abort();
          scan.running = false;
          render();
        } else void runScan();
      } else if (act === 'follow') {
        U.symbol = '';
        saveUi();
        void refresh();
      } else if (act === 'onChart') setOnChart(!U.onChart);
      else if (act === 'pick') {
        const x = t.closest<HTMLElement>('[data-sym]')?.dataset.sym ?? '';
        U.symbol = x === chartSym() ? '' : x;
        saveUi();
        void refresh();
        view.querySelector('.stx-body')?.scrollTo({ top: 0 });
      }
      else if (act === 'refresh') void refresh();
      else if (act === 'cotClear') {
        cotRows = [];
        try {
          localStorage.removeItem(COT_KEY);
        } catch {
          /* ignore */
        }
        void loadCot().then(render);
      } else if (act === 'watchAdd') {
        // The scanner may be in its own window: read the box next to the button.
        const add = ((t.closest('.stx-card') ?? view).querySelector<HTMLInputElement>('[data-st="watchAdd"]')?.value ?? '')
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        U.watch = [...new Set([...U.watch, ...add])].slice(0, 30);
        U.scanScope = 'list';
        saveUi();
        void runScan();
      }
      return;
    }
    const addw = t.closest<HTMLElement>('[data-st-addw]')?.dataset.stAddw;
    if (e.type === 'click' && addw) {
      U.watch = [...new Set([...U.watch, addw])].slice(0, 30);
      saveUi();
      render();
      return;
    }
    const rm = t.closest<HTMLElement>('[data-st-rm]')?.dataset.stRm;
    if (e.type === 'click' && rm) {
      U.watch = U.watch.filter((s) => s !== rm);
      board = board.filter((r) => r.symbol !== rm);
      saveUi();
      render();
      return;
    }
    const k = t.dataset.st;
    if (e.type !== 'change' || !k) return;
    if (k === 'cotFile') {
      const f = (t as HTMLInputElement).files?.[0];
      if (!f) return;
      void f.text().then((txt) => {
        try {
          cotRows = parseCot(txt);
          try {
            localStorage.setItem(COT_KEY, txt);
          } catch {
            /* too big to keep: used for this session only */
          }
          void loadCot().then(render);
        } catch (err) {
          cot.err = (err as Error).message;
          render();
        }
      });
      return;
    }
    const v = (t as HTMLInputElement).value;
    if (k === 'symbol') {
      const x = v.trim();
      U.symbol = !x || x === chartSym() ? '' : x;
      scanCtl?.abort();
      saveUi();
      void refresh();
      return;
    }
    if (k === 'traps') {
      U.traps = v === 'off' || v === 'trade' ? v : 'warn';
      saveUi();
      app.dirty = true;
      render();
      return;
    }
    if (k === 'scanScope' || k === 'scanTop') {
      if (k === 'scanScope') U.scanScope = v;
      else U.scanTop = Math.max(5, Math.min(200, Number(v) || 25));
      saveUi();
      void runScan();
      return;
    }
    if (k === 'scanSort') {
      U.scanSort = v as StatsUi['scanSort'];
      saveUi();
      render();
      return;
    }
    if (k === 'days' || k === 'bucketsPerDay' || k === 'equity' || k === 'riskPct') {
      const n = Number(v);
      if (!(Number.isFinite(n) && n > 0)) return;
      U[k] = n;
    } else if (k === 'bvcDist') U.bvcDist = v === 't' ? 't' : 'normal';
    else if (k === 'auto') U.auto = (t as HTMLInputElement).checked;
    else return;
    saveUi();
    if (k !== 'auto') void refresh();
  };
  view.addEventListener('click', onView);
  view.addEventListener('change', onView);
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !view.hidden && !(e.target as HTMLElement).closest?.('input,select,textarea')) view.hidden = true;
  });
  const openView = () => {
    void loadFeedSyms();
    place();
    view.hidden = false;
    render();
    if (!busy && (!lab || sym !== target() || Date.now() - updated > 60_000)) void refresh();
  };
  setInterval(() => {
    if (busy) return;
    const open = !view.hidden;
    // On-chart layer: follow the chart's symbol at once, otherwise refresh every 60 s like the page.
    if (U.onChart && !U.symbol && sym !== chartSym() && chartSym()) return void refresh();
    if ((open || U.onChart) && U.auto && Date.now() - updated > 60_000) void refresh();
  }, 5_000);

  // ── On-chart layer ("S"): today's VWAP ±σ, POC / VAH / VAL, the decision's entry / stop / target and a panel with
  // the action, market state, toxicity, big players, news and the outlook for every horizon.
  const togglePlans = () => {
    U.plans = !U.plans;
    saveUi();
    document.getElementById('stPlanBtn')?.classList.toggle('active', U.plans);
    app.dirty = true;
    render();
  };
  const setOnChart = (on: boolean) => {
    U.onChart = on;
    saveUi();
    document.getElementById('stChartBtn')?.classList.toggle('active', on);
    if (on && !busy && (!lab || sym !== target())) void refresh();
    app.dirty = true;
    render();
  };
  registerChartLayer('stats', { label: 'Stats (S)', isOn: () => U.onChart, off: () => setOnChart(false) });
  if (chart) {
    const prev = chart.overlay;
    chart.overlay = (g, tr) => {
      prev?.(g, tr);
      if (!U.onChart || !lab?.states.length) return;
      const st = lab.states.at(-1)!;
      const same = sym === chartSym();
      const top = tr.priceTop ?? 0;
      const bot = tr.priceBottom;
      g.save();
      g.font = '10px Inter, system-ui, sans-serif';
      g.textBaseline = 'middle';
      if (same && !tr.priceBased) {
        g.beginPath();
        g.rect(0, top, tr.plotRight, bot - top);
        g.clip();
        const line = (p: number, col: string, dash: number[], label: string, w = 1) => {
          if (!Number.isFinite(p)) return;
          const y = Math.round(tr.pToY(p)) + 0.5;
          if (y < top || y > bot) return;
          g.strokeStyle = col;
          g.lineWidth = w;
          g.setLineDash(dash);
          g.beginPath();
          g.moveTo(0, y);
          g.lineTo(tr.plotRight, y);
          g.stroke();
          g.setLineDash([]);
          const txt = `${label} ${fmtP(p)}`;
          const tw = g.measureText(txt).width + 8;
          g.fillStyle = 'rgba(14,10,9,0.78)';
          g.fillRect(tr.plotRight - tw - 70, y - 7, tw, 14);
          g.fillStyle = col;
          g.fillText(txt, tr.plotRight - tw - 66, y);
        };
        const lv = sessionLevels(lastBars).today;
        if (lv) {
          line(lv.vwap + lv.sd, 'rgba(255,183,77,0.55)', [2, 4], 'S·VWAP+1σ');
          line(lv.vwap - lv.sd, 'rgba(255,183,77,0.55)', [2, 4], 'S·VWAP−1σ');
          line(lv.vwap, '#ffb74d', [], 'S·VWAP', 1.5);
          line(lv.vah, 'rgba(91,141,239,0.8)', [6, 4], 'S·VAH');
          line(lv.val, 'rgba(91,141,239,0.8)', [6, 4], 'S·VAL');
          line(lv.poc, '#ba68c8', [], 'S·POC', 1.5);
        }
        const su = setupNow();
        if (su) {
          // Position box from the last bar to the right edge: green = entry→target, red = entry→stop.
          const lastT = lastBars.at(-1)?.t ?? Date.now();
          const xa = Math.max(0, Math.min(tr.plotRight - 140, tr.tsToX(lastT)));
          const xb = tr.plotRight - 4;
          const ye = tr.pToY(su.entry);
          const ys = tr.pToY(su.stop);
          const yt = tr.pToY(su.target);
          const planned = su.status === 'planned';
          const live = su.status === 'active';
          g.fillStyle = planned ? 'rgba(38,166,154,0.10)' : 'rgba(38,166,154,0.20)';
          g.fillRect(xa, Math.min(ye, yt), xb - xa, Math.abs(yt - ye));
          g.fillStyle = planned ? 'rgba(239,83,80,0.10)' : 'rgba(239,83,80,0.20)';
          g.fillRect(xa, Math.min(ye, ys), xb - xa, Math.abs(ys - ye));
          const seg = (y: number, col: string, txt: string) => {
            g.strokeStyle = col;
            g.lineWidth = 1.5;
            g.setLineDash(planned ? [5, 4] : []);
            g.beginPath();
            g.moveTo(xa, Math.round(y) + 0.5);
            g.lineTo(xb, Math.round(y) + 0.5);
            g.stroke();
            g.setLineDash([]);
            // Off-screen levels keep their label, pinned to the edge with an arrow.
            const off = y < top + 8 ? '↑ ' : y > bot - 8 ? '↓ ' : '';
            // Top pins start below the chart's own top-right buttons.
            const yl = off === '↑ ' ? top + 34 : Math.min(bot - 8, y);
            const t2 = off + txt;
            const tw = g.measureText(t2).width + 8;
            const xl = off ? tr.plotRight - tw - 4 : xa;
            const yy = off ? yl + (off === '↑ ' ? pinTop++ : -pinBot++) * 17 : yl;
            g.fillStyle = col;
            g.fillRect(xl, yy - 8, tw, 16);
            g.fillStyle = '#0e0a09';
            g.fillText(t2, xl + 4, yy);
          };
          let pinTop = 0;
          let pinBot = 0;
          seg(yt, '#26a69a', `TP ${fmtP(su.target)} (${fx(su.rr, 1)}R)`);
          seg(ys, '#ef5350', `SL ${fmtP(su.stop)}`);
          seg(ye, live ? '#f2b705' : '#eadfce', `${live ? '● SIGNAL ' : su.status === 'trap' ? '⚡ TRAP ' : 'PLAN '}${su.side} ${planned ? 'limit' : 'entry'} ${fmtP(su.entry)}${su.warn ? ' ⚠' : ''}`);
          if (live) {
            g.strokeStyle = '#f2b705';
            g.lineWidth = 2;
            g.strokeRect(xa + 0.5, Math.min(ys, yt) + 0.5, xb - xa - 1, Math.abs(yt - ys) - 1);
          }
        }
        // Trap marker at the sweep's extreme.
        const tp = trapNow();
        if (tp && !tr.priceBased) {
          const x = tr.tsToX(tp.t + 150_000);
          const y = tr.pToY(tp.extreme);
          if (x >= 0 && x <= tr.plotRight && y >= top && y <= bot) {
            const col = tp.kind === 'bullTrap' ? '#ef5350' : '#26a69a';
            g.strokeStyle = col;
            g.lineWidth = 2;
            g.beginPath();
            g.moveTo(x - 5, y - 5);
            g.lineTo(x + 5, y + 5);
            g.moveTo(x + 5, y - 5);
            g.lineTo(x - 5, y + 5);
            g.stroke();
            const txt = `${TRAP_LABEL[tp.kind]} · ${tp.levelName}`;
            const tw = g.measureText(txt).width + 8;
            const yl = tp.kind === 'bullTrap' ? y - 18 : y + 18;
            g.fillStyle = col;
            g.fillRect(x - tw / 2, yl - 8, tw, 16);
            g.fillStyle = '#0e0a09';
            g.fillText(txt, x - tw / 2 + 4, yl);
            g.setLineDash([3, 3]);
            g.beginPath();
            g.moveTo(x, Math.round(tr.pToY(tp.level)) + 0.5);
            g.lineTo(Math.min(tr.plotRight, x + 80), Math.round(tr.pToY(tp.level)) + 0.5);
            g.stroke();
            g.setLineDash([]);
          }
        }
      }
      g.restore();
      // Panel (bottom-left of the price pane).
      const ol = outlookRows();
      const d = lab.decision;
      const mk = lab.market.medium ?? lab.market.short;
      const imb = same ? bigImbalance() : NaN;
      const nx = news.rows.find((r) => r.ev.impact === 'High' && r.ev.ts >= Date.now() - 15 * 60_000);
      const al = alertLevel(st.cdf);
      const lines: Array<Array<[string, string]>> = [
        [['STATS · ', '#9aa3b5'], [sym, '#eadfce'], [same ? '' : `  (chart: ${chartSym()})`, '#9aa3b5']],
        [['Action ', '#9aa3b5'], [d?.side ?? '–', d?.side === 'LONG' ? '#26a69a' : d?.side === 'SHORT' ? '#ef5350' : '#9aa3b5'], [d ? `  net ${d.netScore >= 0 ? '+' : ''}${fx(d.netScore)}${d.vetoes.length ? ' · veto: ' + d.vetoes[0].slice(0, 46) : ''}` : '', '#9aa3b5']],
        [['Market ', '#9aa3b5'], [mk ? MARKET_LABEL[mk.kind] : '–', '#eadfce'], [lab.market.daily ? `  · daily ${MARKET_LABEL[lab.market.daily.kind]}` : '', '#9aa3b5']],
        [['VPIN ', '#9aa3b5'], [`${fx(st.vpin, 3)} · CDF ${fx(st.cdf)} ${ALERT_TXT[al]}`, al >= 2 ? '#ff8a65' : '#eadfce'], [`  · regime ${st.regime} · crash ${fx(st.crash)}`, '#9aa3b5']],
      ];
      if (Number.isFinite(imb)) lines.push([['Big players ', '#9aa3b5'], [Math.abs(imb) < 0.15 ? 'two-sided' : imb > 0 ? `buying ${pc(imb)}` : `selling ${pc(-imb)}`, imb > 0.15 ? '#26a69a' : imb < -0.15 ? '#ef5350' : '#eadfce']]);
      if (ol) {
        const seg: Array<[string, string]> = [['Outlook ', '#9aa3b5']];
        for (const o of ol) seg.push([`${o.id === 'now' ? 'Now' : o.id === 'day' ? 'Day' : o.id === 'week' ? 'Wk' : o.id === 'month' ? 'Mo' : 'Yr'} ${o.side === 'Bullish' ? '▲' : o.side === 'Bearish' ? '▼' : '•'}${pc(o.confidence)}  `, o.side === 'Bullish' ? '#26a69a' : o.side === 'Bearish' ? '#ef5350' : '#9aa3b5']);
        lines.push(seg);
      }
      const su = setupNow();
      lines.push(su ? [['Setup ', '#9aa3b5'], [`${su.status === 'active' ? '● SIGNAL ' : su.status === 'trap' ? '⚡ TRAP ' : 'planned '}${su.side}${su.warn ? ' ⚠ trap risk' : ''}`, su.status === 'active' ? '#f2b705' : su.side === 'LONG' ? '#26a69a' : '#ef5350'], [` entry ${fmtP(su.entry)} · SL ${fmtP(su.stop)} · TP ${fmtP(su.target)} · ${fx(su.rr, 1)}R`, '#eadfce']] : [['Setup ', '#9aa3b5'], ['none: stand aside', '#9aa3b5']]);
      if (nx) lines.push([['News ', '#9aa3b5'], [`${nx.ev.currency} ${nx.ev.title} ${until(nx.ev.ts)}`, newsWindow() ? '#ef5350' : '#eadfce']]);
      g.save();
      g.font = '11px Inter, system-ui, sans-serif';
      g.textBaseline = 'top';
      const lh = 15;
      const w = Math.min(tr.plotRight - 20, Math.max(...lines.map((l) => l.reduce((a, [t]) => a + g.measureText(t).width, 0))) + 16);
      const h = lines.length * lh + 10;
      const x0 = 10;
      const y0 = bot - h - 10;
      g.fillStyle = 'rgba(14,10,9,0.82)';
      g.strokeStyle = 'rgba(242,183,5,0.45)';
      g.fillRect(x0, y0, w, h);
      g.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, h - 1);
      lines.forEach((l, i) => {
        let x = x0 + 8;
        for (const [t, c] of l) {
          g.fillStyle = c;
          g.fillText(t, x, y0 + 6 + i * lh);
          x += g.measureText(t).width;
        }
      });
      g.restore();
    };
  }

  if (!document.getElementById('stx-style')) {
    const st = document.createElement('style');
    st.id = 'stx-style';
    st.textContent = `#stView{position:fixed;left:0;right:0;bottom:0;z-index:9000;background:var(--bg);color:var(--text);display:flex;flex-direction:column;border-top:1px solid var(--border);font-size:12px}
#stView[hidden]{display:none}
.stx-head{display:flex;align-items:center;gap:10px;padding:8px 14px;border-bottom:1px solid var(--border);background:var(--panel);flex-wrap:wrap}.stx-head h2{margin:0;font-size:16px}.stx-head label{display:inline-flex;gap:4px;align-items:center;color:var(--muted)}
.stx-head select,.stx-head input{font-size:12px}.stx-sym{font-weight:700;font-size:14px}.stx-go{background:var(--accent);color:#1a1205;border:0;border-radius:4px;padding:4px 12px;font-weight:700;cursor:pointer;margin-left:auto}
.stx-status{padding:5px 14px;color:var(--muted);font-size:11px;border-bottom:1px solid var(--border)}
.stx-body{flex:1;overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:12px}
.stx-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}.stx-k{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:8px 12px;display:flex;flex-direction:column;gap:2px;min-width:0}
.stx-k small{color:var(--muted);text-transform:uppercase;letter-spacing:.05em;font-size:10px}.stx-k b{font-size:20px;font-variant-numeric:tabular-nums}.stx-k span{color:var(--muted);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stx-k-long b{color:#26a69a}.stx-k-short b{color:#ef5350}.stx-k-flat b{color:var(--muted)}
.stx-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:12px}
.stx-card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:10px 12px;min-width:0}.stx-card h4{margin:0 0 8px;font-size:12px;letter-spacing:.02em}
.stx-tw{overflow:auto;max-height:440px}.stx-short{max-height:260px}
.stx-t{border-collapse:collapse;width:100%}.stx-t th{position:sticky;top:0;background:var(--panel);text-align:left;color:var(--muted);font-weight:500;border-bottom:1px solid var(--border);padding:4px 6px;white-space:nowrap}
.stx-t td{border-bottom:1px solid var(--border);padding:4px 6px;font-variant-numeric:tabular-nums;vertical-align:top}.stx-dec td{white-space:normal}
.stx-t tr.stx-live td{background:rgba(242,183,5,.10)}
.stx-pos{color:#26a69a}.stx-neg{color:#ef5350}.stx-warnt{color:#ffb74d}.stx-m{color:var(--muted);font-size:11px;margin:6px 0 0}
.stx-side{display:inline-block;border-radius:4px;padding:1px 8px;font-weight:700;font-size:11px;letter-spacing:.04em}.stx-long{background:rgba(38,166,154,.18);color:#26a69a}.stx-short{background:rgba(239,83,80,.18);color:#ef5350}.stx-flat{background:rgba(138,147,166,.18);color:var(--muted)}
.stx-pill{border-radius:999px;padding:0 7px;font-size:10px}.stx-ok{background:rgba(38,166,154,.15);color:#26a69a}.stx-warn{background:rgba(255,183,77,.18);color:#ffb74d}.stx-hot{background:rgba(255,138,101,.2);color:#ff8a65}.stx-bad{background:rgba(239,83,80,.2);color:#ef5350}
.stx-flow{display:flex;align-items:stretch;gap:6px;flex-wrap:wrap}.stx-arrow{align-self:center;color:var(--muted);font-style:normal;font-size:14px}
.stx-node{flex:1 1 140px;min-width:130px;border:1px solid var(--border);border-left-width:4px;border-radius:8px;padding:7px 9px;display:flex;flex-direction:column;gap:2px;background:var(--bg)}
.stx-node small{color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.04em}.stx-node b{font-size:15px}.stx-node span{color:var(--muted);font-size:11px}
.stx-n-ok{border-left-color:#26a69a}.stx-n-warn{border-left-color:#ffb74d}.stx-n-bad{border-left-color:#ef5350}.stx-n-idle{border-left-color:var(--border)}
.stx-read{margin:10px 0 0;font-size:12px;line-height:1.5}
.stx-mk{border-radius:4px;padding:1px 7px;font-weight:600;font-size:11px;background:rgba(138,147,166,.18)}.stx-mk-rally,.stx-mk-breakoutUp{background:rgba(38,166,154,.18);color:#26a69a}.stx-mk-selloff,.stx-mk-breakoutDown{background:rgba(239,83,80,.18);color:#ef5350}.stx-mk-range{background:rgba(91,141,239,.18);color:#5b8def}.stx-mk-squeeze{background:rgba(255,183,77,.18);color:#ffb74d}.stx-mk-chop{background:rgba(171,71,188,.18);color:#ba68c8}
.stx-bar{display:inline-block;position:relative;width:60px;height:8px;background:rgba(138,147,166,.18);border-radius:4px;vertical-align:middle}.stx-bar i{position:absolute;top:0;bottom:0;border-radius:4px}.stx-bar::after{content:'';position:absolute;left:50%;top:-2px;bottom:-2px;width:1px;background:var(--muted)}
.stx-corr td{text-align:center}.stx-corr th{font-size:10px}
.stx-ban{border-radius:8px;padding:8px 12px;margin:0 0 8px;font-weight:800;font-size:15px;letter-spacing:.03em;display:flex;flex-direction:column;gap:2px}.stx-ban small{font-weight:400;font-size:11px;letter-spacing:0;opacity:.85}
.stx-ban-sig{border:2px solid #f2b705}.stx-ban-long{background:rgba(38,166,154,.28);color:#4fd1c5}.stx-ban-short{background:rgba(239,83,80,.28);color:#ff7b78}.stx-ban-trap{background:rgba(255,183,77,.2);color:#ffb74d;border:1px solid #ffb74d}.stx-ban-plan{background:rgba(138,147,166,.14);color:var(--muted);border:1px dashed var(--muted)}
.stx-trapln{margin:0 0 8px;padding:6px 10px;border-radius:6px;background:rgba(255,183,77,.12);color:#ffb74d;font-size:12px}
.stx-symin{font-weight:700;font-size:14px;width:150px}.stx-on{background:var(--accent)!important;color:#1a1205!important;font-weight:700}
.stx-reads{margin:8px 0 0;padding-left:4px;list-style:none;display:flex;flex-direction:column;gap:3px}
.stx-row{display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap}.stx-file{display:inline-flex;gap:6px;align-items:center;color:var(--muted)}
.stx-wide{grid-column:1/-1}
@media (max-width:700px){.stx-grid{grid-template-columns:1fr}.stx-node{flex-basis:100%}.stx-arrow{transform:rotate(90deg)}}`;
    document.head.append(st);
  }

  // ── Ribbon tab ──
  const fnBtn = (id: string, icon: string, label: string, tip: string) => `<button class="rbig" data-st-fn="${id}" title="${tip}"><span>${icon}</span>${label}</button>`;
  const goCard = (id: string) => {
    openView();
    requestAnimationFrame(() => view.querySelector(`[data-card="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="stats"]');
  if (pane) {
    pane.innerHTML = `<div class="rgroup"><div class="rrow"><button class="rbig" id="stOpenBtn" title="The no-chart desk: who is positioned, who is trading, toxicity, regime, models and the decision"><span>📊</span>Desk</button><button class="rbig" id="stRefBtn" title="Reload and recompute"><span>↻</span>Refresh</button><button class="rbig" id="stChartBtn" title="S: show Stats on the chart — VWAP ±σ, POC / VAH / VAL, the decision's entry / stop / target and a panel with the action, market state, toxicity, big players, news and the outlook (now → year)"><span style="font-weight:800">S</span>On chart</button></div><div class="rcap">Stats</div></div>
<div class="rgroup"><div class="rrow"><button class="rbig" id="stPlanBtn" title="Plans on / off: show planned setups (not a signal yet) on the chart and page. Off = only live signals (and trap trades)."><span>⏳</span>Plans</button>${fnBtn('range', '📦', 'Range', 'Range Detector: trading ranges on the chart with start / end points, edge zones, fades and breakouts, graded with these Stats tests (Hurst, ADF, half-life, market state)')}${fnBtn('radar', '🎯', 'Radar', 'Reversal Radar: extreme points, reversals and points of interest from these Stats statistics (z-score, VWAP ±2σ, Hurst, daily σ, session levels) and the Pro platforms oscillators')}${fnBtn('stops', '🛑', 'Stops Pro', 'Stop Tracker Pro: estimated resting stop pools, hunts / runs and trailing-stop bands, graded with these Stats volatility measures and the Pro platforms Relative Volume, VIX Fix and Z-Score')}${fnBtn('fairliq', '🏦', 'Fair & Liq', 'Next Liquidity & Fair Price: the institutional fair price (VWAPs, POC, half-life mean + Pro McGinley / LSMA), premium / discount and the next liquidity target')}${fnBtn('eqs', '🔎', 'EQS Scan', 'EQS: scan every asset on the feed (most active first) — action, market state, toxicity and outlook from now to a year')}${fnBtn('setup', '🎯', 'Setup', 'Trade setup: entry, stop-loss and take-profit from the Stats, with where each comes from')}${fnBtn('rv', '⚖', 'RV Pairs', 'RV: relative value — hedge ratio, spread z-score and cointegration of the selected asset against every scanned asset')}${fnBtn('wirp', '🏦', 'WIRP', 'WIRP: the Fed rate path priced by Fed funds futures, and the odds for the next FOMC meeting')}${fnBtn('esi', '📈', 'ESI', 'ESI: economic surprise index by currency — are numbers beating or missing forecasts')}${fnBtn('corr', '🔗', 'CORR', 'CORR: correlation matrix of daily returns across the scanned assets (duplicates and hedges)')}${fnBtn('hvt', '〽', 'HVT Vol', 'HVT: realised volatility cone, 10 to 120 days, with the percentile of today')}${fnBtn('seag', '📅', 'SEAG', 'SEAG: seasonality, average return and hit rate by weekday and by hour')}${fnBtn('eco', '📰', 'ECO', 'ECO: the economic calendar and news impact (News tab)')}</div><div class="rcap">Functions</div></div>
<div class="rgroup"><div class="rrow"><button class="rbig" id="stAlrtBtn" title="ALRT: desktop alert when Stats turns LONG / SHORT, VPIN CDF reaches 0.90 or a high-impact news window opens"><span>🔔</span>ALRT</button><button class="rbig" id="stCopyBtn" title="Copy the trade setup (entry, SL, TP, R:R) to the clipboard"><span>📋</span>Copy setup</button><button class="rbig" id="stCsvBtn" title="Export the scanner (every asset, action, state, toxicity and outlook) as CSV for Excel"><span>⤓</span>Export</button><button class="rbig" id="stPopBtn" title="Open the Stats desk in its own window (move it to another screen)"><span>⧉</span>Pop out</button></div><div class="rcap">Risk &amp; output</div></div>`;
    pane.querySelector('#stOpenBtn')?.addEventListener('click', openView);
    const cb = pane.querySelector<HTMLElement>('#stChartBtn');
    cb?.classList.toggle('active', U.onChart);
    cb?.addEventListener('click', () => setOnChart(!U.onChart));
    pane.querySelectorAll<HTMLElement>('[data-st-fn]').forEach((b) =>
      b.addEventListener('click', () => {
        const id = b.dataset.stFn!;
        if (id === 'eco') {
          document.querySelector<HTMLElement>('.rtab[data-rtab="news"]')?.click();
          document.getElementById('nwDashBtn')?.click();
          return;
        }
        if (id === 'fairliq') {
          document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'fair-liquidity' } }));
          return;
        }
        if (id === 'stops') {
          document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'stop-tracker-pro' } }));
          return;
        }
        if (id === 'radar') {
          document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'reversal-radar' } }));
          return;
        }
        if (id === 'range') {
          document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'range-detector' } }));
          return;
        }
        if (id === 'eqs') {
          U.scanScope = 'all';
          saveUi();
          void loadFeedSyms().then(() => void runScan());
        }
        if ((id === 'corr' || id === 'rv') && needPeers()) loadPeers();
        if (id === 'wirp') void loadRates();
        goCard(id);
      }),
    );
    const pb = pane.querySelector<HTMLElement>('#stPlanBtn');
    pb?.classList.toggle('active', U.plans);
    pb?.addEventListener('click', togglePlans);
    const ab = pane.querySelector<HTMLElement>('#stAlrtBtn');
    ab?.classList.toggle('active', U.alerts);
    ab?.addEventListener('click', () => {
      U.alerts = !U.alerts;
      saveUi();
      ab.classList.toggle('active', U.alerts);
      if (U.alerts && 'Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
      lastAlert = { sym: '', side: '', al: 0, news: false, trap: 0 };
      checkAlerts();
      status = U.alerts ? '🔔 Alerts on: new LONG / SHORT, VPIN CDF ≥ 0.90, news window (while the app is open)' : 'Alerts off';
      render();
    });
    pane.querySelector('#stCopyBtn')?.addEventListener('click', () => {
      const t = setupText();
      void navigator.clipboard?.writeText(t).then(
        () => ((status = 'Setup copied to the clipboard'), render()),
        () => ((status = t.replace(/\n/g, ' · ')), render()),
      );
    });
    pane.querySelector('#stCsvBtn')?.addEventListener('click', exportCsv);
    pane.querySelector('#stPopBtn')?.addEventListener('click', () => {
      openView();
      popOutTab('stats');
    });
    pane.querySelector('#stRefBtn')?.addEventListener('click', () => {
      if (view.hidden) openView();
      else void refresh();
    });
  }
}
