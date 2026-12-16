/**
 * The Option ribbon tab: US listed stock / ETF / index options (Cboe, Nasdaq, Yahoo delayed; Tradier, Polygon, Alpaca real-time with your keys — src/options/chain.ts, electron/optionsFeeds.cjs).
 * Every tool opens as a mini window (draggable, dockable, phone / tablet friendly — src/ui/miniScreens.ts):
 *  - Chain: expiry chips with DTE and expected move, calls | strike | puts with bid / ask / mid / IV / Δ / Θ /
 *    volume / OI, ITM shading, ATM line, ±1σ band; click a bid to sell or an ask to buy into the Builder.
 *  - Builder: 22 strategy templates by delta / width, editable legs, payoff at expiry and at T+N with an IV shift,
 *    max profit / loss, breakevens, POP, P(max), EV, return on risk, P(touch) of shorts, buying power, Greeks,
 *    a price × date scenario grid, order ticket text, save to paper positions.
 *  - Finder: scans spreads / condors / CSPs / covered calls / strangles across a DTE window with professional
 *    filters (delta band, credit ÷ width, POP, OI, bid-ask %, buying power) ranked by expectancy per $ risk.
 *  - Volatility: IV30, HV10/20/30/60, VRP, IV rank / percentile (own daily history; HV-range proxy until then),
 *    term structure, 25Δ skew, smile, volatility cone, expected moves per expiry.
 *  - Flow & GEX: naive dealer gamma by strike, gamma flip, call / put walls, max pain, put/call ratios,
 *    open interest by strike, unusual activity (volume ≥ OI) ranked by premium.
 *  - Positions: paper positions marked to the chain, P&L, Greeks totals, management alerts (take profit at 50 %,
 *    21 DTE, 2× stop, tested strikes, expiration week).
 *  - Calculator: European (BSM) vs American (Barone-Adesi-Whaley) value, every Greek, IV solver.
 *  - Playbook: the rules professional premium sellers / buyers use, with honest caveats.
 *  - Settings: risk-free rate, dividend yields, expiry window, management rules.
 *  - PDF library: the strategies, rules and models of eleven option books grouped by book, with payoff / Greek /
 *    3-D surface charts, scenario tables, worked-example checks and per-book tools (src/ui/optionsPdfMount.ts).
 * Analysis and paper trading only: nothing here sends orders. Not financial advice.
 * Storage: `trademax.options.v1` (settings, IV history), `trademax.options.pos.v1` (paper positions).
 *
 * Usage (main.ts): mountOptions();
 */
import { computeGex, maxPain } from '../analysis/options';
import { contractAt, dteOf, fetchUsChain, INDEX_SYMBOLS, fetchUsHistory, ofExpiry, OPTIONS_SOURCES, strikesOf, toOptionQuotes, type Bar, type OptionsSource, type UsChain, type UsContract } from '../options/chain';
import { levelLines, matchChart, optionLevels, type LevelMatch, type LevelShow, type OptionLevels } from '../options/chartLevels';
import type { OrderflowApp } from '../app';
import { betasToSpy, checkLimits, DEFAULT_LIMITS, dollarGreeks, historicalVar, maxQtyForRisk, portfolioMargin, scenarioMatrix, STRESS_SCENARIOS, stressPnl, type RiskBook, type RiskLimits } from '../options/risk';
import { kellyFraction } from '../risk/core';
import type { ChartView } from './chart';
import { DEFAULT_FINDER, DEFAULT_RULES, FINDER_KINDS, findTrades, markPosition, putCall, unusualActivity, type Candidate, type FinderCfg, type FinderKind, type MgmtRules, type PaperPosition } from '../options/finder';
import { american, bsm, impliedVol, probTouch, yearsBetween } from '../options/pricing';
import { analyze, buildStrategy, describeLegs, MULT, netDebit, pnlAt, positionGreeks, TEMPLATES, template, type OptLeg } from '../options/strategies';
import { expiryVols, hvClose, hvCone, hvParkinson, hvSeries, ivAtDays, ivInterpolator, ivRank, smile, termShape, type ExpiryVol } from '../options/vol';
import { barChart, lineChart } from './optionsCharts';
import { buildPdfLab } from './optionsPdfMount';
import { mapToChain } from '../options/pdfScanner';

// ── Settings / storage ───────────────────────────────────────────────────────

interface Cfg {
  symbol: string;
  /** Expiration window, calendar days. */
  days: number;
  /** Risk-free rate, percent. */
  ratePct: number;
  /** Dividend yield per symbol, percent. */
  divPct: Record<string, number>;
  strikesAround: number;
  autoSec: number;
  finder: FinderCfg;
  rules: MgmtRules;
  /** Daily IV30 history per symbol: [YYYY-MM-DD, iv]. */
  ivHist: Record<string, Array<[string, number]>>;
  recent: string[];
  /** Options data feed. */
  source: OptionsSource;
  /** Main-chart lines: auto = when the chart shows this underlying or a proxy (ES, SPY…), always = scaled onto any chart. */
  chart: { mode: 'auto' | 'always' | 'off' } & LevelShow;
  /** Risk desk limits and account size. */
  limits: RiskLimits;
  /** Spot-vol rule for historical VaR: IV points added per 1 % fall (0 = sticky strike). */
  volRule: number;
}

const KEY = 'trademax.options.v1';
const POS_KEY = 'trademax.options.pos.v1';
const DIV_DEFAULTS: Record<string, number> = { SPX: 1.2, XSP: 1.2, NDX: 0.6, RUT: 1.1, DJX: 1.6, OEX: 1.2, SPY: 1.2, QQQ: 0.6, IWM: 1.1, DIA: 1.6, AAPL: 0.4, MSFT: 0.7, JPM: 2.1, KO: 2.9, XOM: 3.4, T: 5.8, VZ: 6.4, PFE: 6.0, TLT: 4.0, GLD: 0, SLV: 0, TSLA: 0, NVDA: 0.03, AMZN: 0, META: 0.3, GOOGL: 0.4, AMD: 0 };

function loadCfg(): Cfg {
  const def: Cfg = { symbol: 'SPY', days: 120, ratePct: 4.0, divPct: {}, strikesAround: 18, autoSec: 0, finder: { ...DEFAULT_FINDER }, rules: { ...DEFAULT_RULES }, ivHist: {}, recent: ['SPY', 'QQQ', 'IWM', 'AAPL', 'TSLA', 'NVDA'], source: 'auto', chart: { mode: 'auto', walls: true, flip: true, maxPain: true, em: true }, limits: { ...DEFAULT_LIMITS }, volRule: 0 };
  try {
    const j = JSON.parse(localStorage.getItem(KEY) || '{}') as Partial<Cfg>;
    return { ...def, ...j, finder: { ...def.finder, ...(j.finder ?? {}) }, rules: { ...def.rules, ...(j.rules ?? {}) }, divPct: j.divPct ?? {}, ivHist: j.ivHist ?? {}, recent: Array.isArray(j.recent) && j.recent.length ? j.recent : def.recent, source: OPTIONS_SOURCES.some((s) => s.id === j.source) ? j.source! : def.source, chart: { ...def.chart, ...(j.chart ?? {}) }, limits: { ...def.limits, ...(j.limits ?? {}) }, volRule: Number.isFinite(j.volRule) ? j.volRule! : 0 };
  } catch {
    return def;
  }
}
const cfg = loadCfg();
const saveCfg = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(cfg));
  } catch {
    /* storage full / blocked */
  }
};
const divOf = (sym: string) => (cfg.divPct[sym] ?? DIV_DEFAULTS[sym] ?? 0) / 100;
const rate = () => cfg.ratePct / 100;

/** Optionable US underlyings for the asset dropdown (any other ticker can still be typed). */
const ASSETS: ReadonlyArray<[string, ReadonlyArray<[string, string]>]> = [
  ['Index options (cash-settled, European)', [['SPX', 'S&P 500'], ['XSP', 'Mini S&P 500'], ['NDX', 'Nasdaq-100'], ['RUT', 'Russell 2000'], ['DJX', 'Dow / 100']]],
  ['Index ETFs', [['SPY', 'S&P 500 ETF'], ['QQQ', 'Nasdaq-100 ETF'], ['IWM', 'Russell 2000 ETF'], ['DIA', 'Dow ETF'], ['EEM', 'Emerging mkts'], ['EFA', 'Developed ex-US'], ['FXI', 'China large-cap']]],
  ['Sector ETFs', [['XLF', 'Financials'], ['XLE', 'Energy'], ['XLK', 'Technology'], ['XLV', 'Health care'], ['XLI', 'Industrials'], ['XLU', 'Utilities'], ['SMH', 'Semiconductors'], ['KRE', 'Regional banks'], ['XBI', 'Biotech'], ['ARKK', 'ARK Innovation']]],
  ['Rates, commodities, volatility', [['TLT', '20y+ Treasuries'], ['HYG', 'High yield'], ['GLD', 'Gold'], ['SLV', 'Silver'], ['USO', 'Oil'], ['UNG', 'Nat gas'], ['UVXY', 'VIX short-term futures']]],
  ['Mega caps', [['AAPL', 'Apple'], ['MSFT', 'Microsoft'], ['NVDA', 'Nvidia'], ['AMZN', 'Amazon'], ['GOOGL', 'Alphabet'], ['META', 'Meta'], ['TSLA', 'Tesla'], ['AVGO', 'Broadcom'], ['BRK.B', 'Berkshire B'], ['JPM', 'JPMorgan']]],
  ['Active single stocks', [['AMD', 'AMD'], ['NFLX', 'Netflix'], ['PLTR', 'Palantir'], ['COIN', 'Coinbase'], ['MSTR', 'MicroStrategy'], ['SMCI', 'Super Micro'], ['BA', 'Boeing'], ['UBER', 'Uber'], ['BAC', 'Bank of America'], ['INTC', 'Intel'], ['MU', 'Micron'], ['DIS', 'Disney']]],
];
const ALL_ASSETS = new Set(ASSETS.flatMap(([, xs]) => xs.map(([s]) => s)));

function assetSelect(cls: string): string {
  const cur = cfg.symbol;
  return `<select class="${cls}" aria-label="Underlying asset" title="Pick an optionable underlying">${ALL_ASSETS.has(cur) ? '' : `<option value="${esc(cur)}" selected>${esc(cur)}</option>`}${ASSETS.map(([g, xs]) => `<optgroup label="${esc(g)}">${xs.map(([s, n]) => `<option value="${esc(s)}"${s === cur ? ' selected' : ''}>${esc(s)} — ${esc(n)}</option>`).join('')}</optgroup>`).join('')}</select>`;
}

function sourceSelect(cls: string): string {
  return `<select class="${cls}" aria-label="Options data feed" title="Options data feed">${OPTIONS_SOURCES.map((s) => `<option value="${s.id}" title="${esc(s.note)}"${s.id === cfg.source ? ' selected' : ''}>${esc(s.label)}</option>`).join('')}</select>`;
}

const SOURCE_NAME: Record<string, string> = { cboe: 'Cboe', nasdaq: 'Nasdaq', yahoo: 'Yahoo', tradier: 'Tradier', polygon: 'Polygon', alpaca: 'Alpaca', schwab: 'Schwab', tastytrade: 'tastytrade' };

let positions: PaperPosition[] = (() => {
  try {
    const p = JSON.parse(localStorage.getItem(POS_KEY) || '[]') as PaperPosition[];
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
})();
const savePositions = () => {
  try {
    localStorage.setItem(POS_KEY, JSON.stringify(positions));
  } catch {
    /* ignore */
  }
};

// ── Shared data store ────────────────────────────────────────────────────────

const store: {
  chain?: UsChain;
  bars?: Bar[];
  vols?: ExpiryVol[];
  loading: boolean;
  error?: string;
  exp?: string;
  legs: OptLeg[];
  legsSym?: string;
  builderKey: string;
} = { loading: false, legs: [], builderKey: 'iron_condor' };
const listeners = new Set<() => void>();
const emit = () => {
  for (const f of [...listeners]) {
    try {
      f();
    } catch (e) {
      console.error(e);
    }
  }
};
const on = (f: () => void) => {
  listeners.add(f);
  return () => listeners.delete(f);
};
const env = () => ({ r: rate(), q: divOf(store.chain?.symbol ?? cfg.symbol), now: Math.max(Date.now(), store.chain?.asOf ?? 0) });

let loadSeq = 0;
async function load(sym = cfg.symbol): Promise<void> {
  const s = sym.trim().toUpperCase();
  if (!s) return;
  const seq = ++loadSeq;
  cfg.symbol = s;
  cfg.recent = [s, ...cfg.recent.filter((x) => x !== s)].slice(0, 12);
  saveCfg();
  store.loading = true;
  store.error = undefined;
  emit();
  try {
    const [chain, bars] = await Promise.all([
      fetchUsChain(s, { days: cfg.days, r: rate(), q: divOf(s), source: cfg.source }),
      fetchUsHistory(s, { source: cfg.source }).catch(() => [] as Bar[]),
    ]);
    if (seq !== loadSeq) return;
    store.chain = chain;
    store.bars = bars;
    store.vols = expiryVols(chain, Math.max(Date.now(), chain.asOf));
    if (!store.exp || !chain.expiries.includes(store.exp)) store.exp = defaultExpiry(chain);
    if (store.legsSym !== s) {
      store.legs = [];
      store.legsSym = s;
    }
    noteIv30(s);
    levelsCache = undefined;
    if (chartApp) chartApp.dirty = true;
  } catch (e) {
    if (seq !== loadSeq) return;
    store.error = e instanceof Error ? e.message : String(e);
  } finally {
    if (seq === loadSeq) {
      store.loading = false;
      emit();
    }
  }
}

/** First expiry ≥ 25 DTE (the 30–45 DTE sweet spot), else the last one. */
function defaultExpiry(c: UsChain): string {
  const now = Math.max(Date.now(), c.asOf);
  return c.expiries.find((e) => dteOf(e, now) >= 25) ?? c.expiries[c.expiries.length - 1];
}

function noteIv30(sym: string): void {
  const v = store.vols ? ivAtDays(store.vols, 30) : undefined;
  if (v === undefined) return;
  const day = new Date().toISOString().slice(0, 10);
  const h = (cfg.ivHist[sym] ??= []);
  const last = h[h.length - 1];
  if (last && last[0] === day) last[1] = v;
  else h.push([day, v]);
  if (h.length > 400) h.splice(0, h.length - 400);
  saveCfg();
}

// ── Formatting ───────────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const f2 = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? '—' : x.toFixed(2));
const pct = (x: number | undefined, d = 1) => (x === undefined || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(d)}%`);
const usd = (x: number | undefined, d = 0) => {
  if (x === undefined || Number.isNaN(x)) return '—';
  if (x === Infinity) return 'Unlimited';
  if (x === -Infinity) return '−Unlimited';
  const s = Math.abs(x).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
  return `${x < 0 ? '−' : ''}$${s}`;
};
const big = (x: number) => {
  const a = Math.abs(x);
  const s = a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `${(a / 1e3).toFixed(0)}K` : a.toFixed(0);
  return `${x < 0 ? '−' : ''}${s}`;
};
const kfmt = (k: number) => (Number.isInteger(k) ? String(k) : k.toFixed(2).replace(/0$/, ''));
const expLabel = (e: string) => new Date(`${e}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit', timeZone: 'UTC' });
const nowMs = () => Math.max(Date.now(), store.chain?.asOf ?? 0);

function statusLine(): string {
  const c = store.chain;
  if (store.loading) return `<span class="ox-spin"></span> Loading ${esc(cfg.symbol)} options…`;
  if (store.error) return `<span class="ox-bad">⚠ ${esc(store.error)}</span>`;
  if (!c) return 'Pick an asset (SPX, SPY, AAPL…) or type a ticker, then Load.';
  const age = Math.round((Date.now() - c.fetchedAt) / 60_000);
  return `${esc(c.symbol)} <b>${f2(c.spot)}</b> · ${c.contracts.length.toLocaleString()} contracts · ${c.expiries.length} expiries · quotes as of ${new Date(c.asOf).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} (${esc(SOURCE_NAME[c.source ?? 'nasdaq'] ?? '')}, ${c.realtime ? '<b class="ox-rt">real-time</b>' : c.feedNote ? esc(c.feedNote.replace(/^\w+\s*/, '').replace(/[()]/g, '')) || 'delayed' : 'delayed'}) · loaded ${age < 1 ? 'just now' : `${age} min ago`} · r ${cfg.ratePct}% · q ${(divOf(c.symbol) * 100).toFixed(2)}%`;
}

/** Shared symbol bar for windows. */
function symbolBar(extra = ''): string {
  return `<div class="ox-bar"><input class="ox-sym" value="${esc(cfg.symbol)}" maxlength="6" spellcheck="false" aria-label="Ticker" list="ox-recent"><datalist id="ox-recent">${cfg.recent.map((s) => `<option value="${esc(s)}">`).join('')}</datalist><button class="ox-go" data-act="load">Load</button>${assetSelect('ox-asset')}${sourceSelect('ox-src')}${extra}<span class="ox-status"></span></div>`;
}

function wireSymbolBar(body: HTMLElement): void {
  const inp = body.querySelector<HTMLInputElement>('.ox-sym');
  body.querySelector('[data-act="load"]')?.addEventListener('click', () => void load(inp?.value ?? cfg.symbol));
  inp?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void load(inp.value);
  });
  inp?.addEventListener('input', () => (inp.value = inp.value.toUpperCase().replace(/[^A-Z.]/g, '')));
  body.querySelector<HTMLSelectElement>('.ox-asset')?.addEventListener('change', (e) => void load((e.target as HTMLSelectElement).value));
  body.querySelector<HTMLSelectElement>('.ox-src')?.addEventListener('change', (e) => setSource((e.target as HTMLSelectElement).value as OptionsSource));
}

function setSource(s: OptionsSource): void {
  if (!OPTIONS_SOURCES.some((x) => x.id === s)) return;
  cfg.source = s;
  saveCfg();
  void load();
}

/** Keeps every asset / source dropdown in step with the current symbol and feed. */
function syncPickers(root: ParentNode): void {
  for (const sel of root.querySelectorAll<HTMLSelectElement>('.ox-asset, .ox-rasset')) {
    if (document.activeElement === sel) continue;
    if (![...sel.options].some((o) => o.value === cfg.symbol)) sel.insertAdjacentHTML('afterbegin', `<option value="${esc(cfg.symbol)}">${esc(cfg.symbol)}</option>`);
    sel.value = cfg.symbol;
  }
  for (const sel of root.querySelectorAll<HTMLSelectElement>('.ox-src, .ox-rsrc')) if (document.activeElement !== sel) sel.value = cfg.source;
}

function refreshBar(body: HTMLElement): void {
  const st = body.querySelector<HTMLElement>('.ox-status');
  if (st) st.innerHTML = statusLine();
  const inp = body.querySelector<HTMLInputElement>('.ox-sym');
  if (inp && document.activeElement !== inp) inp.value = cfg.symbol;
  syncPickers(body);
}

function expiryChips(exp: string | undefined, cls = 'ox-exp'): string {
  const c = store.chain;
  if (!c) return '';
  const now = nowMs();
  return `<div class="${cls}">${c.expiries
    .map((e) => {
      const v = store.vols?.find((x) => x.expDate === e);
      const d = dteOf(e, now);
      return `<button data-exp="${e}" class="${e === exp ? 'on' : ''}${/^\d{4}-\d{2}-(1[5-9]|2[01])$/.test(e) && new Date(`${e}T12:00:00Z`).getUTCDay() === 5 ? ' mo' : ''}" title="${esc(expLabel(e))} · ${d.toFixed(1)} DTE${v?.emStraddle ? ` · expected move ±${f2(v.emStraddle)}` : ''}">${esc(expLabel(e))}<small>${d < 1 ? '0D' : `${Math.round(d)}d`}${v?.emStraddle ? ` ±${v.emStraddle.toFixed(v.emStraddle < 10 ? 2 : 1)}` : ''}</small></button>`;
    })
    .join('')}</div>`;
}

const openMini = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));

// ── Chain window ─────────────────────────────────────────────────────────────

type ChainCol = 'bid' | 'ask' | 'mark' | 'fair' | 'iv' | 'delta' | 'gamma' | 'theta' | 'vega' | 'volume' | 'oi' | 'pop';
const ALL_COLS: Array<{ k: ChainCol; t: string; title: string }> = [
  { k: 'oi', t: 'OI', title: 'Open interest' },
  { k: 'volume', t: 'Vol', title: 'Volume today' },
  { k: 'vega', t: 'Vega', title: 'Vega per vol point ($/share)' },
  { k: 'theta', t: 'Θ', title: 'Theta per day ($/share)' },
  { k: 'gamma', t: 'Γ', title: 'Gamma' },
  { k: 'delta', t: 'Δ', title: 'Delta' },
  { k: 'pop', t: 'ITM%', title: 'Risk-neutral probability of expiring in the money' },
  { k: 'iv', t: 'IV', title: 'Implied volatility (solved from the mid)' },
  { k: 'fair', t: 'Theo', title: 'Fair value: BSM at the smoothed smile, kept inside bid/ask (what the Builder and Finder price at)' },
  { k: 'mark', t: 'Mid', title: 'Bid/ask mid' },
  { k: 'bid', t: 'Bid', title: 'Bid — click to SELL into the Builder' },
  { k: 'ask', t: 'Ask', title: 'Ask — click to BUY into the Builder' },
];
let chainCols = new Set<ChainCol>(['oi', 'volume', 'theta', 'delta', 'iv', 'bid', 'ask']);

function cellOf(c: UsContract | undefined, k: ChainCol): string {
  if (!c) return '';
  const g = c.greeks;
  switch (k) {
    case 'bid':
      return c.bid !== undefined ? f2(c.bid) : '—';
    case 'ask':
      return c.ask !== undefined ? f2(c.ask) : '—';
    case 'mark':
      return f2(c.mark);
    case 'fair':
      return f2(c.fair);
    case 'iv':
      return c.iv !== undefined ? (c.iv * 100).toFixed(1) : '—';
    case 'delta':
      return g ? g.delta.toFixed(2) : '—';
    case 'gamma':
      return g ? g.gamma.toFixed(3) : '—';
    case 'theta':
      return g ? g.theta.toFixed(2) : '—';
    case 'vega':
      return g ? g.vega.toFixed(2) : '—';
    case 'volume':
      return c.volume ? c.volume.toLocaleString() : '';
    case 'oi':
      return c.oi ? c.oi.toLocaleString() : '';
    case 'pop':
      return g ? `${Math.round(Math.abs(c.right === 'call' ? normD2(g.d2) : 1 - normD2(g.d2)) * 100)}` : '—';
  }
}
const normD2 = (d2: number) => 0.5 * (1 + erfApprox(d2 / Math.SQRT2));
function erfApprox(x: number): number {
  const s = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  return s * (1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a));
}

function buildChain(body: HTMLElement): () => void {
  body.classList.add('ox-root');
  body.innerHTML = `${symbolBar(`<label class="ox-l">Expiries <select class="ox-days"><option value="45">45 days</option><option value="120">4 months</option><option value="400">1 year</option><option value="800">All (LEAPS)</option></select></label><label class="ox-l">Strikes ±<select class="ox-around"><option>8</option><option>12</option><option>18</option><option>30</option><option value="999">All</option></select></label><label class="ox-chk"><input type="checkbox" class="ox-auto" title="Real-time feeds refresh every 15 s, delayed feeds every 60 s"> Auto-refresh</label><button class="ox-colsbtn" title="Choose columns">Columns ▾</button>`)}
    <div class="ox-cols" hidden>${ALL_COLS.map((c) => `<label class="ox-chk"><input type="checkbox" data-col="${c.k}" ${chainCols.has(c.k) ? 'checked' : ''}> ${esc(c.t)} <small>${esc(c.title)}</small></label>`).join('')}</div>
    <div class="ox-stats"></div><div class="ox-expwrap"></div><div class="ox-tablewrap"><div class="ox-empty">Load a ticker to see its option chain.</div></div>
    <div class="ox-note">Click a <b>bid</b> to sell or an <b>ask</b> to buy that contract into the Builder. Shaded = in the money. Quotes are delayed; IVs and Greeks are computed from the mid with r and q (Settings).</div>`;
  wireSymbolBar(body);
  const days = body.querySelector<HTMLSelectElement>('.ox-days')!;
  days.value = String(cfg.days);
  days.addEventListener('change', () => {
    cfg.days = Number(days.value);
    saveCfg();
    void load();
  });
  const around = body.querySelector<HTMLSelectElement>('.ox-around')!;
  around.value = String(cfg.strikesAround);
  if (!around.value) around.value = '18';
  around.addEventListener('change', () => {
    cfg.strikesAround = Number(around.value);
    saveCfg();
    draw();
  });
  const auto = body.querySelector<HTMLInputElement>('.ox-auto')!;
  auto.checked = cfg.autoSec > 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const arm = () => {
    if (timer) clearInterval(timer);
    // Real-time feeds refresh every 15 s, delayed ones every 60 s (their quotes change no faster).
    timer = cfg.autoSec > 0 ? setInterval(() => !store.loading && body.isConnected && (store.chain?.realtime || Date.now() - (store.chain?.fetchedAt ?? 0) >= 58_000) && void load(), 15_000) : undefined;
  };
  auto.addEventListener('change', () => {
    cfg.autoSec = auto.checked ? 60 : 0;
    saveCfg();
    arm();
  });
  arm();
  const colsBox = body.querySelector<HTMLElement>('.ox-cols')!;
  body.querySelector('.ox-colsbtn')!.addEventListener('click', () => (colsBox.hidden = !colsBox.hidden));
  colsBox.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset.col as ChainCol | undefined;
    if (!k) return;
    if (t.checked) chainCols.add(k);
    else chainCols.delete(k);
    chainCols = new Set(chainCols);
    draw();
  });
  body.querySelector('.ox-expwrap')!.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-exp]');
    if (!b) return;
    store.exp = b.dataset.exp;
    emit();
  });
  body.querySelector('.ox-tablewrap')!.addEventListener('click', (e) => {
    const ch = (e.target as HTMLElement).closest<HTMLElement>('[data-chart]');
    if (ch?.dataset.chart) {
      chartContract(ch.dataset.chart);
      return;
    }
    const td = (e.target as HTMLElement).closest<HTMLElement>('td[data-occ]');
    if (!td || !store.chain) return;
    const c = store.chain.contracts.find((x) => x.occ === td.dataset.occ);
    if (!c) return;
    const sell = td.dataset.side === 'bid';
    const px = sell ? c.bid ?? c.mark : c.ask ?? c.mark;
    store.legs.push({ kind: c.right, qty: sell ? -1 : 1, strike: c.strike, expiry: c.expiry, expDate: c.expDate, price: px, iv: c.iv, occ: c.occ });
    store.legsSym = store.chain.symbol;
    td.classList.add('ox-flash');
    setTimeout(() => td.classList.remove('ox-flash'), 400);
    emit();
    openMini('opt-builder');
  });
  let lastSig = '';
  const draw = () => {
    refreshBar(body);
    const c = store.chain;
    const stats = body.querySelector<HTMLElement>('.ox-stats')!;
    const wrap = body.querySelector<HTMLElement>('.ox-tablewrap')!;
    body.querySelector<HTMLElement>('.ox-expwrap')!.innerHTML = expiryChips(store.exp);
    if (!c || !store.exp) {
      stats.innerHTML = '';
      return;
    }
    const v = store.vols?.find((x) => x.expDate === store.exp);
    const iv30 = store.vols ? ivAtDays(store.vols, 30) : undefined;
    const hv20 = store.bars ? hvClose(store.bars, 20) : undefined;
    const pcr = putCall(c, store.exp);
    const mp = maxPain(toOptionQuotes(c, true), ofExpiry(c, store.exp)[0]?.expiry ?? 0);
    const rk = rankNow();
    stats.innerHTML = [
      tile('Spot', f2(c.spot)),
      tile('DTE', dteOf(store.exp, nowMs()).toFixed(1)),
      tile('ATM IV', pct(v?.atmIv)),
      tile('IV30', pct(iv30)),
      tile('HV20', pct(hv20)),
      tile(rk?.own ? 'IV rank' : 'IV rank*', rk ? `${Math.round(rk.rank)}` : '—', rk && !rk.own ? 'Proxy: IV30 vs the 1-year range of 30-day realized vol. Becomes true IV rank once TradeMax has stored IV for a while.' : rk ? `IV percentile ${Math.round(rk.percentile)} · ${rk.days} days of history` : ''),
      tile('Exp. move', v?.emStraddle ? `±${f2(v.emStraddle)}` : '—', 'ATM straddle mid'),
      tile('25Δ RR', v?.rr25 !== undefined ? `${(v.rr25 * 100).toFixed(1)}` : '—', 'Call 25Δ IV − put 25Δ IV (vol points); negative = puts richer'),
      tile('P/C OI', f2(pcr.oi)),
      tile('Max pain', mp ? kfmt(mp.strike) : '—'),
    ].join('');
    const sig = `${c.fetchedAt}|${store.exp}|${cfg.strikesAround}|${[...chainCols].join(',')}`;
    if (sig === lastSig) return;
    lastSig = sig;
    const ks = strikesOf(c, store.exp);
    const atmI = ks.reduce((bi, k, i) => (Math.abs(k - c.spot) < Math.abs(ks[bi] - c.spot) ? i : bi), 0);
    const n = cfg.strikesAround;
    const show = ks.slice(Math.max(0, atmI - n), atmI + n + 1);
    const cols = ALL_COLS.filter((x) => chainCols.has(x.k));
    const em = v?.emStraddle ?? 0;
    const chHead = '<th class="ox-ch" title="Chart one contract on the main chart (Alpaca feed, your free key)">📈</th>';
    const head = `<tr class="ox-side"><th colspan="${cols.length + 1}">CALLS</th><th></th><th colspan="${cols.length + 1}">PUTS</th></tr><tr>${chHead}${cols.map((x) => `<th title="${esc(x.title)}">${esc(x.t)}</th>`).join('')}<th>Strike</th>${[...cols].reverse().map((x) => `<th title="${esc(x.title)}">${esc(x.t)}</th>`).join('')}${chHead}</tr>`;
    const chCell = (x: UsContract | undefined) => (x && !INDEX_SYMBOLS.has(c.symbol) ? `<td class="ox-ch" data-chart="${esc(x.occ)}" title="Chart ${esc(x.occ)} on the main chart (Alpaca)">📈</td>` : '<td class="ox-ch"></td>');
    let atmDone = false;
    const rows = show
      .map((k) => {
        const cc = contractAt(c, store.exp!, 'call', k);
        const pp = contractAt(c, store.exp!, 'put', k);
        const td = (x: UsContract | undefined, col: ChainCol, itm: boolean) => {
          const click = x && (col === 'bid' || col === 'ask') ? ` data-occ="${esc(x.occ)}" data-side="${col}" class="ox-q ox-${col}${itm ? ' itm' : ''}"` : itm ? ' class="itm"' : '';
          return `<td${click}>${cellOf(x, col)}</td>`;
        };
        const line = !atmDone && k >= c.spot ? ((atmDone = true), ' ox-atm') : '';
        const inEm = em > 0 && Math.abs(k - c.spot) <= em ? ' ox-em' : '';
        return `<tr class="${line}${inEm}">${chCell(cc)}${cols.map((x) => td(cc, x.k, k < c.spot)).join('')}<td class="ox-k">${kfmt(k)}</td>${[...cols].reverse().map((x) => td(pp, x.k, k > c.spot)).join('')}${chCell(pp)}</tr>`;
      })
      .join('');
    wrap.innerHTML = `<table class="ox-table ox-chain"><thead>${head}</thead><tbody>${rows}</tbody></table>`;
    const atmRow = wrap.querySelector<HTMLElement>('tr.ox-atm');
    if (atmRow) wrap.scrollTop = Math.max(0, atmRow.offsetTop - wrap.clientHeight / 2);
  };
  const off = on(draw);
  draw();
  if (!store.chain && !store.loading) void load();
  return () => {
    off();
    if (timer) clearInterval(timer);
  };
}

/**
 * One option contract on the main chart: the Alpaca feed takes OCC symbols (src/feeds/alpaca.ts — snapshots every
 * 3 s + option bars). Same switch as a scanner's "view": feed + symbol selects, then restart the chart.
 */
function chartContract(occ: string): void {
  const set = (id: string, v: string) => {
    const e = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
    if (!e) return false;
    if (e instanceof HTMLSelectElement && !Array.from(e.options).some((o) => o.value === v)) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = v;
      e.appendChild(o);
    }
    e.value = v;
    e.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  };
  if (!set('feed', 'alpaca') || !set('symbol', occ)) return;
  const stop = document.getElementById('stop') as HTMLButtonElement | null;
  if (stop && !stop.disabled) stop.click();
  document.getElementById('start')?.click();
}

const tile = (k: string, v: string, title = '') => `<div class="ox-tile"${title ? ` title="${esc(title)}"` : ''}><small>${esc(k)}</small><b>${v}</b></div>`;

/** IV rank: true rank from stored IV30 history (≥ 20 days), else the HV-range proxy. */
function rankNow(): { rank: number; percentile: number; own: boolean; days: number } | undefined {
  const sym = store.chain?.symbol;
  const iv30 = store.vols ? ivAtDays(store.vols, 30) : undefined;
  if (!sym || iv30 === undefined) return undefined;
  const h = (cfg.ivHist[sym] ?? []).map((x) => x[1]);
  if (h.length >= 20) {
    const r = ivRank(h.slice(0, -1), iv30);
    if (r) return { ...r, own: true, days: h.length };
  }
  const hv = store.bars ? hvSeries(store.bars.slice(-260), 30) : [];
  const r = ivRank(hv, iv30);
  return r ? { ...r, own: false, days: h.length } : undefined;
}

// ── Builder window ───────────────────────────────────────────────────────────

const bcfg = { delta: '', width: 2, qty: 1, fill: 'mid' as 'mid' | 'natural', days: 0, ivShift: 0, back: '', model: 'market' as 'market' | 'flat' | 'realized' };

/** Distribution options for analyze(): the first expiry's smile (market), flat leg IV, or realized HV20. */
function modelOpts(legs: readonly OptLeg[], model: 'market' | 'flat' | 'realized'): { ivAt?: (K: number) => number; sigma?: number } {
  const c = store.chain;
  const first = legs.filter((l) => l.kind !== 'stock').sort((a, b) => (a.expiry ?? 0) - (b.expiry ?? 0))[0];
  if (!c || !first?.expDate) return {};
  if (model === 'realized') {
    const hv = store.bars ? hvClose(store.bars, 20) : undefined;
    return hv ? { sigma: hv } : {};
  }
  if (model === 'market') return { ivAt: ivInterpolator(c, first.expDate) };
  return {};
}

function buildBuilder(body: HTMLElement): () => void {
  body.classList.add('ox-root');
  const groups = (['bullish', 'bearish', 'neutral', 'volatile', 'income'] as const).map((o) => `<optgroup label="${o[0].toUpperCase()}${o.slice(1)}">${TEMPLATES.filter((t) => t.outlook === o).map((t) => `<option value="${t.key}">${esc(t.name)}${t.defined ? '' : ' (undefined risk)'}</option>`).join('')}</optgroup>`).join('');
  body.innerHTML = `${symbolBar()}
    <div class="ox-form">
      <label>Strategy <select class="ox-tpl">${groups}</select></label>
      <label>Expiry <select class="ox-bexp"></select></label>
      <label class="ox-backl" hidden>Back month <select class="ox-back"></select></label>
      <label title="Target |delta| of the short strike(s); blank = the strategy's default">Δ <input class="ox-delta" type="number" min="0.02" max="0.95" step="0.01" placeholder="auto"></label>
      <label title="Wing width in listed strikes">Width <input class="ox-width" type="number" min="1" max="20" step="1"></label>
      <label>Qty <input class="ox-qty" type="number" min="1" max="500" step="1"></label>
      <label>Fill <select class="ox-fill"><option value="mid">Mid</option><option value="natural">Natural</option></select></label>
      <button class="ox-go" data-act="build">Build</button>
      <label title="How POP, P(max) and EV are computed">Probabilities <select class="ox-model"><option value="market">Market (skew, risk-neutral)</option><option value="flat">Flat IV (legs)</option><option value="realized">Realized vol (HV20)</option></select></label>
    </div>
    <div class="ox-use"></div>
    <div class="ox-legs"></div>
    <div class="ox-addleg"><button data-add="call">+ Call</button><button data-add="put">+ Put</button><button data-add="stock">+ 100 shares</button><button data-act="clear">Clear</button><button data-act="ticket">Order ticket</button><button class="ox-go" data-act="save">Save to paper positions</button></div>
    <div class="ox-sliders"><label>Date <input type="range" class="ox-days-r" min="0" max="60" step="1"><span class="ox-days-v"></span></label><label>IV shift <input type="range" class="ox-iv-r" min="-30" max="30" step="1"><span class="ox-iv-v"></span></label></div>
    <div class="ox-chartbox"><canvas class="ox-payoff"></canvas><div class="ox-hover"></div></div>
    <div class="ox-metrics"></div>
    <div class="ox-pretrade"></div>
    <details class="ox-scen" open><summary>Scenario grid — P&L by price and date</summary><div class="ox-grid"></div></details>
    <pre class="ox-ticket" hidden></pre>`;
  wireSymbolBar(body);
  const $ = <T extends HTMLElement>(s: string) => body.querySelector<T>(s)!;
  const tpl = $<HTMLSelectElement>('.ox-tpl');
  tpl.value = store.builderKey;
  $<HTMLInputElement>('.ox-delta').value = bcfg.delta;
  $<HTMLInputElement>('.ox-width').value = String(bcfg.width);
  $<HTMLInputElement>('.ox-qty').value = String(bcfg.qty);
  $<HTMLSelectElement>('.ox-fill').value = bcfg.fill;
  const modelSel = $<HTMLSelectElement>('.ox-model');
  modelSel.value = bcfg.model;
  modelSel.addEventListener('change', () => {
    bcfg.model = modelSel.value as typeof bcfg.model;
    draw();
  });
  const daysR = $<HTMLInputElement>('.ox-days-r');
  const ivR = $<HTMLInputElement>('.ox-iv-r');
  daysR.value = String(bcfg.days);
  ivR.value = String(bcfg.ivShift);
  let hoverPx: number | undefined;
  let xAt: ((px: number) => number) | undefined;
  const syncTpl = () => {
    const t = template(tpl.value);
    $('.ox-backl').hidden = !t?.twoExpiries;
    $('.ox-use').innerHTML = t ? `<b>${esc(t.name)}</b> · ${esc(t.outlook)} · ${t.defined ? 'defined risk' : '<span class="ox-bad">undefined risk</span>'} — ${esc(t.use)}` : '';
  };
  tpl.addEventListener('change', () => {
    store.builderKey = tpl.value;
    syncTpl();
  });
  syncTpl();
  const doBuild = () => {
    const c = store.chain;
    if (!c) return;
    bcfg.delta = $<HTMLInputElement>('.ox-delta').value;
    bcfg.width = Math.max(1, Number($<HTMLInputElement>('.ox-width').value) || 1);
    bcfg.qty = Math.max(1, Number($<HTMLInputElement>('.ox-qty').value) || 1);
    bcfg.fill = $<HTMLSelectElement>('.ox-fill').value as 'mid' | 'natural';
    bcfg.back = $<HTMLSelectElement>('.ox-back').value;
    try {
      store.legs = buildStrategy(c, tpl.value, { expDate: $<HTMLSelectElement>('.ox-bexp').value || store.exp!, backDate: bcfg.back || undefined, delta: bcfg.delta ? Number(bcfg.delta) : undefined, width: bcfg.width, qty: bcfg.qty, fill: bcfg.fill });
      store.legsSym = c.symbol;
      store.error = undefined;
    } catch (e) {
      $('.ox-use').innerHTML = `<span class="ox-bad">⚠ ${esc(e instanceof Error ? e.message : String(e))}</span>`;
      return;
    }
    emit();
  };
  body.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    const add = t.closest<HTMLElement>('[data-add]')?.dataset.add;
    const rm = t.closest<HTMLElement>('[data-rm]')?.dataset.rm;
    const c = store.chain;
    if (act === 'build') doBuild();
    else if (act === 'clear') {
      store.legs = [];
      emit();
    } else if (act === 'ticket') {
      const pre = $<HTMLElement>('.ox-ticket');
      pre.hidden = !pre.hidden;
      pre.textContent = ticketText();
    } else if (act === 'save') savePosition();
    else if (rm !== undefined) {
      store.legs.splice(Number(rm), 1);
      emit();
    } else if (add && c) {
      if (add === 'stock') store.legs.push({ kind: 'stock', qty: 100, price: c.spot });
      else {
        const e2 = $<HTMLSelectElement>('.ox-bexp').value || store.exp!;
        const k = strikesOf(c, e2).reduce((b, x) => (Math.abs(x - c.spot) < Math.abs(b - c.spot) ? x : b), c.spot);
        const ct = contractAt(c, e2, add as 'call' | 'put', k);
        if (ct) store.legs.push({ kind: ct.right, qty: 1, strike: ct.strike, expiry: ct.expiry, expDate: ct.expDate, price: ct.fair ?? ct.mark, iv: ct.ivs ?? ct.iv, occ: ct.occ });
      }
      store.legsSym = c.symbol;
      emit();
    }
  });
  // Leg edits: qty, strike, expiry, price.
  body.querySelector('.ox-legs')!.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const i = Number(t.closest<HTMLElement>('[data-leg]')?.dataset.leg);
    const l = store.legs[i];
    const c = store.chain;
    if (!l) return;
    const f = t.dataset.f;
    if (f === 'qty') l.qty = Math.round(Number(t.value)) || l.qty;
    else if (f === 'price') l.price = Math.max(0, Number(t.value) || 0);
    else if ((f === 'strike' || f === 'exp') && c && l.kind !== 'stock') {
      const e2 = f === 'exp' ? t.value : l.expDate!;
      const ks = strikesOf(c, e2);
      const k = f === 'strike' ? Number(t.value) : ks.reduce((b, x) => (Math.abs(x - (l.strike ?? c.spot)) < Math.abs(b - (l.strike ?? c.spot)) ? x : b), ks[0]);
      const ct = contractAt(c, e2, l.kind, k);
      if (ct) Object.assign(l, { strike: ct.strike, expiry: ct.expiry, expDate: ct.expDate, price: ct.fair ?? ct.mark, iv: ct.ivs ?? ct.iv, occ: ct.occ });
    } else if (f === 'kind' && l.kind !== 'stock' && c) {
      const ct = contractAt(c, l.expDate!, t.value as 'call' | 'put', l.strike!);
      if (ct) Object.assign(l, { kind: ct.right, price: ct.fair ?? ct.mark, iv: ct.ivs ?? ct.iv, occ: ct.occ });
    }
    emit();
  });
  const onSlide = () => {
    bcfg.days = Number(daysR.value);
    bcfg.ivShift = Number(ivR.value);
    drawChart();
  };
  daysR.addEventListener('input', onSlide);
  ivR.addEventListener('input', onSlide);
  const cv = $<HTMLCanvasElement>('.ox-payoff');
  cv.addEventListener('pointermove', (e) => {
    hoverPx = e.clientX - cv.getBoundingClientRect().left;
    drawChart();
  });
  cv.addEventListener('pointerleave', () => {
    hoverPx = undefined;
    drawChart();
  });
  const ro = new ResizeObserver(() => drawChart());
  ro.observe(cv);

  let lastA: ReturnType<typeof analyze> | undefined;
  const drawChart = () => {
    const c = store.chain;
    const legs = store.legs;
    const box = $('.ox-hover');
    if (!c || !legs.length || !lastA) {
      const p = cv.getContext('2d');
      p?.clearRect(0, 0, cv.width, cv.height);
      box.textContent = '';
      return;
    }
    const e = env();
    const first = lastA.firstExpiry;
    const maxDays = Math.max(0, Math.floor((first - e.now) / 86_400_000));
    daysR.max = String(maxDays);
    if (bcfg.days > maxDays) bcfg.days = maxDays;
    const at = e.now + bcfg.days * 86_400_000;
    $('.ox-days-v').textContent = bcfg.days === 0 ? 'today' : `+${bcfg.days}d (${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })})`;
    $('.ox-iv-v').textContent = `${bcfg.ivShift > 0 ? '+' : ''}${bcfg.ivShift} pts`;
    const sd = lastA.sigma * Math.sqrt(yearsBetween(e.now, first));
    const lo = c.spot * Math.exp(-3 * sd);
    const hi = c.spot * Math.exp(3 * sd);
    const xs = Array.from({ length: 241 }, (_, i) => lo + ((hi - lo) * i) / 240);
    const exp = xs.map((x) => pnlAt(legs, x, first, e));
    const tn = xs.map((x) => pnlAt(legs, x, at, e, bcfg.ivShift / 100));
    const em = c.spot * sd;
    const markers = [{ x: c.spot, color: '#f2b705', label: `Spot ${f2(c.spot)}`, dash: [] as number[] }, ...lastA.breakevens.map((b) => ({ x: b, color: '#9aa0a6', label: `BE ${f2(b)}` }))];
    const r = lineChart(cv, {
      xs,
      series: [
        { ys: exp, color: '#e0e0e0', width: 1.8, pnlFill: true },
        { ys: tn, color: '#4fc3f7', width: 1.6, dash: [5, 3] },
      ],
      markers,
      band: { lo: c.spot - em, hi: c.spot + em, color: 'rgba(79,195,247,.07)' },
      zeroLine: true,
      fmtX: (x) => x.toFixed(x < 50 ? 1 : 0),
      fmtY: (y) => big(y),
      hoverPx,
    });
    xAt = r?.xAt;
    if (hoverPx !== undefined && xAt) {
      const S = xAt(hoverPx);
      box.innerHTML = `Price <b>${f2(S)}</b> (${(((S - c.spot) / c.spot) * 100).toFixed(1)}%) · at expiry <b class="${pnlAt(legs, S, first, e) >= 0 ? 'ox-good' : 'ox-bad'}">${usd(pnlAt(legs, S, first, e))}</b> · ${bcfg.days ? `+${bcfg.days}d` : 'today'} <b class="${pnlAt(legs, S, at, e, bcfg.ivShift / 100) >= 0 ? 'ox-good' : 'ox-bad'}">${usd(pnlAt(legs, S, at, e, bcfg.ivShift / 100))}</b>`;
    } else box.innerHTML = '<span class="ox-key"><i style="background:#e0e0e0"></i>At expiry</span> <span class="ox-key"><i style="background:#4fc3f7"></i>At the chosen date / IV</span> <span class="ox-key"><i style="background:rgba(79,195,247,.35)"></i>±1σ expected move</span>';
  };

  const draw = () => {
    refreshBar(body);
    const c = store.chain;
    const bexp = $<HTMLSelectElement>('.ox-bexp');
    const back = $<HTMLSelectElement>('.ox-back');
    if (c) {
      const opts = c.expiries.map((e) => `<option value="${e}">${esc(expLabel(e))} · ${Math.round(dteOf(e, nowMs()))}d</option>`).join('');
      const keep = bexp.value || store.exp || '';
      if (bexp.dataset.sig !== String(c.fetchedAt)) {
        bexp.innerHTML = opts;
        back.innerHTML = opts;
        bexp.dataset.sig = String(c.fetchedAt);
        bexp.value = c.expiries.includes(keep) ? keep : (store.exp ?? '');
        const later = c.expiries.find((e) => dteOf(e, nowMs()) > dteOf(bexp.value, nowMs()) + 20);
        back.value = bcfg.back && c.expiries.includes(bcfg.back) ? bcfg.back : (later ?? c.expiries[c.expiries.length - 1]);
      }
    }
    const legs = store.legs;
    const legsBox = $('.ox-legs');
    if (!c || !legs.length) {
      legsBox.innerHTML = `<div class="ox-empty">${c ? 'Pick a strategy and press <b>Build</b>, or click bids / asks in the Chain.' : 'Load a ticker first.'}</div>`;
      $('.ox-metrics').innerHTML = '';
      $('.ox-grid').innerHTML = '';
      lastA = undefined;
      drawChart();
      return;
    }
    const e = env();
    const expOpts = (sel?: string) => c.expiries.map((x) => `<option value="${x}"${x === sel ? ' selected' : ''}>${esc(expLabel(x))}</option>`).join('');
    legsBox.innerHTML = `<table class="ox-table ox-legt"><thead><tr><th>Qty</th><th>Type</th><th>Expiry</th><th>Strike</th><th>Price</th><th>IV</th><th>Δ</th><th>Θ/day</th><th>P(touch)</th><th></th></tr></thead><tbody>${legs
      .map((l, i) => {
        if (l.kind === 'stock') return `<tr data-leg="${i}"><td><input data-f="qty" type="number" step="100" value="${l.qty}"></td><td>Stock</td><td>—</td><td>—</td><td><input data-f="price" type="number" step="0.01" value="${l.price.toFixed(2)}"></td><td></td><td>${l.qty}</td><td></td><td></td><td><button data-rm="${i}" title="Remove">✕</button></td></tr>`;
        const T = yearsBetween(e.now, l.expiry ?? e.now);
        const g = bsm({ right: l.kind, S: c.spot, K: l.strike!, T, sigma: l.iv ?? 0.3, r: e.r, q: e.q });
        const ks = strikesOf(c, l.expDate!);
        const ptouch = l.qty < 0 ? pct(probTouch(c.spot, l.strike!, T, l.iv ?? 0.3, e.r, e.q), 0) : '';
        return `<tr data-leg="${i}" class="${l.qty < 0 ? 'ox-short' : 'ox-long'}"><td><input data-f="qty" type="number" step="1" value="${l.qty}"></td><td><select data-f="kind"><option value="call"${l.kind === 'call' ? ' selected' : ''}>Call</option><option value="put"${l.kind === 'put' ? ' selected' : ''}>Put</option></select></td><td><select data-f="exp">${expOpts(l.expDate)}</select></td><td><select data-f="strike">${ks.map((k) => `<option value="${k}"${k === l.strike ? ' selected' : ''}>${kfmt(k)}</option>`).join('')}</select></td><td><input data-f="price" type="number" step="0.01" min="0" value="${l.price.toFixed(2)}"></td><td>${pct(l.iv)}</td><td>${(g.delta * l.qty * MULT).toFixed(0)}</td><td>${(g.theta * l.qty * MULT).toFixed(2)}</td><td>${ptouch}</td><td><button data-rm="${i}" title="Remove">✕</button></td></tr>`;
      })
      .join('')}</tbody></table>`;
    const a = analyze(legs, c.spot, e, modelOpts(legs, bcfg.model));
    lastA = a;
    const net = a.net;
    const g = a.greeks;
    $('.ox-metrics').innerHTML = [
      tile(net <= 0 ? 'Net credit' : 'Net debit', usd(Math.abs(net), 2)),
      tile('Max profit', usd(a.maxProfit)),
      tile('Max loss', usd(a.maxLoss)),
      tile('Breakevens', a.breakevens.length ? a.breakevens.map((b) => f2(b)).join(' / ') : '—'),
      tile('POP', pct(a.pop, 0), 'Probability of any profit at the first expiry (risk-neutral, lognormal at the legs’ IV)'),
      tile('P(max)', pct(a.pMax, 0), 'Probability of keeping ≥ 99 % of max profit'),
      tile('EV', usd(a.ev), 'Expected P&L at expiry under the same risk-neutral distribution. ≈ $0 means fairly priced; edge comes from IV > future realized vol, skew and management, not from the model.'),
      tile('Return on risk', a.ror !== undefined ? pct(a.ror, 0) : '—'),
      tile('Buying power', usd(a.buyingPower), 'Reg-T style estimate: defined risk = max loss; naked short = the 20 % rule; stock at 100 %. Your broker’s numbers rule.'),
      tile('Δ', g.delta.toFixed(1), 'Share-equivalent delta'),
      tile('Γ', g.gamma.toFixed(2)),
      tile('Θ /day', usd(g.theta, 2)),
      tile('Vega /pt', usd(g.vega, 2)),
      tile(bcfg.model === 'realized' ? 'σ (HV20)' : bcfg.model === 'market' ? 'ATM σ (skew model)' : 'σ (legs)', pct(a.sigma)),
    ].join('');
    // Pre-trade risk check against the desk limits (Risk desk → limits).
    {
      const L = cfg.limits;
      const unit = Math.max(1, Math.min(...legs.filter((l) => l.kind !== 'stock').map((l) => Math.abs(l.qty))));
      const lossPerUnit = Number.isFinite(a.maxLoss) ? -a.maxLoss / unit : Infinity;
      const riskPct = Number.isFinite(a.maxLoss) && L.equity > 0 ? (100 * -a.maxLoss) / L.equity : Infinity;
      const pm = portfolioMargin(legs, c.spot, e, c.symbol);
      const win = Number.isFinite(a.maxProfit) && Number.isFinite(a.maxLoss) && a.maxLoss < 0 ? a.maxProfit / -a.maxLoss : 0;
      const kelly = kellyFraction(a.pop, win, 1, 1);
      const okRisk = riskPct <= L.maxTradeRiskPct;
      const maxQ = maxQtyForRisk(lossPerUnit, L);
      $('.ox-pretrade').innerHTML = `<div class="ox-check ${okRisk ? 'ok' : 'bad'}"><b>${okRisk ? '✓ Within limits' : '⚠ Over the per-trade risk limit'}</b>
        · max loss ${Number.isFinite(riskPct) ? `${riskPct.toFixed(2)} %` : '<b>unlimited</b>'} of ${usd(L.equity)} (limit ${L.maxTradeRiskPct} %)
        · size for the limit: <b>${Number.isFinite(lossPerUnit) ? `${maxQ} × ` : 'n/a'}</b>${Number.isFinite(lossPerUnit) ? ' this spread' : ' (undefined risk — size by margin)'}
        · portfolio margin est. <b>${usd(pm.requirement)}</b> (worst ${pct(pm.worstMove, 0)} on FINRA ${pct(pm.range[0], 0)} / +${pct(pm.range[1], 0)}) vs Reg T ${usd(a.buyingPower)}
        · Kelly ${win > 0 ? `${(kelly * 100).toFixed(1)} % (½-Kelly ${(kelly * 50).toFixed(1)} % of equity at risk)` : 'n/a'}${kelly === 0 && win > 0 ? ' — no edge at these odds' : ''}</div>`;
    }
    // Scenario grid: prices ±2σ × dates (today … expiry), IV shift applied.
    const T = yearsBetween(e.now, a.firstExpiry);
    const sd = a.sigma * Math.sqrt(T);
    const prices = [-2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2].map((z) => c.spot * Math.exp(z * sd));
    const span = Math.max(0, a.firstExpiry - e.now);
    const dates = [0, 0.25, 0.5, 0.75, 1].map((f) => e.now + f * span);
    const cells = dates.map((d) => prices.map((S) => pnlAt(legs, S, d, e, bcfg.ivShift / 100)));
    const mx = Math.max(1, ...cells.flat().map(Math.abs));
    $('.ox-grid').innerHTML = `<table class="ox-table ox-heat"><thead><tr><th>Date \\ Price</th>${prices.map((p, i) => `<th>${f2(p)}<small>${['−2σ', '−1.5σ', '−1σ', '−.5σ', 'spot', '+.5σ', '+1σ', '+1.5σ', '+2σ'][i]}</small></th>`).join('')}</tr></thead><tbody>${cells
      .map((row, j) => `<tr><th>${j === 0 ? 'Today' : j === 4 ? 'Expiry' : new Date(dates[j]).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</th>${row.map((v) => `<td style="background:${v >= 0 ? `rgba(38,166,154,${(0.12 + 0.55 * Math.min(1, v / mx)).toFixed(2)})` : `rgba(239,83,80,${(0.12 + 0.55 * Math.min(1, -v / mx)).toFixed(2)})`}">${big(v)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>`;
    if (!$<HTMLElement>('.ox-ticket').hidden) $<HTMLElement>('.ox-ticket').textContent = ticketText();
    drawChart();
  };
  const off = on(draw);
  draw();
  if (!store.chain && !store.loading) void load();
  return () => {
    off();
    ro.disconnect();
  };
}

function ticketText(): string {
  const c = store.chain;
  if (!c || !store.legs.length) return '';
  const lines = store.legs.map((l) => {
    if (l.kind === 'stock') return `${l.qty > 0 ? 'BUY' : 'SELL'} ${Math.abs(l.qty)} ${c.symbol} @ ${l.price.toFixed(2)}`;
    const d = new Date(`${l.expDate}T12:00:00Z`);
    const dd = `${String(d.getUTCDate()).padStart(2, '0')} ${d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toUpperCase()} ${String(d.getUTCFullYear()).slice(2)}`;
    return `${l.qty > 0 ? 'BUY +' : 'SELL '}${l.qty} ${c.symbol} 100 ${dd} ${kfmt(l.strike!)} ${l.kind.toUpperCase()} @ ${l.price.toFixed(2)}   (${l.occ ?? ''})`;
  });
  const net = netDebit(store.legs) / MULT;
  return `${lines.join('\n')}\nNet ${net <= 0 ? 'CREDIT' : 'DEBIT'} ${Math.abs(net).toFixed(2)} per spread · LIMIT order · ${store.legs.some((l) => l.kind !== 'stock') ? 'one multi-leg ticket' : ''}\n(Paper / reference only — TradeMax does not send this order.)`;
}

function savePosition(): void {
  const c = store.chain;
  if (!c || !store.legs.length) return;
  const t = template(store.builderKey);
  positions.unshift({ id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, symbol: c.symbol, name: t?.name ?? 'Custom', opened: Date.now(), legs: store.legs.map((l) => ({ ...l })), spot0: c.spot });
  savePositions();
  emit();
  openMini('opt-positions');
}

// ── Finder window ────────────────────────────────────────────────────────────

let lastFound: Candidate[] = [];

function buildFinder(body: HTMLElement): () => void {
  body.classList.add('ox-root');
  const f = cfg.finder;
  body.innerHTML = `${symbolBar()}
    <div class="ox-form ox-ffilters">
      <div class="ox-kinds">${FINDER_KINDS.map((k) => `<label class="ox-chk"><input type="checkbox" data-kind="${k.key}" ${f.kinds.includes(k.key) ? 'checked' : ''}> ${esc(k.name)}</label>`).join('')}</div>
      <label>DTE <input data-n="minDte" type="number" min="0" max="900" value="${f.minDte}"> – <input data-n="maxDte" type="number" min="0" max="900" value="${f.maxDte}"></label>
      <label title="Short-strike |delta| band">Δ <input data-n="minDelta" type="number" step="0.01" min="0.01" max="0.9" value="${f.minDelta}"> – <input data-n="maxDelta" type="number" step="0.01" min="0.01" max="0.9" value="${f.maxDelta}"></label>
      <label title="Max wing width in listed strikes">Width ≤ <input data-n="maxWidth" type="number" min="1" max="20" value="${f.maxWidth}"></label>
      <label title="Minimum credit as a share of the spread width (1/3 is the classic rule)">Credit/width ≥ <input data-n="minCreditPct" type="number" step="0.01" min="0" max="1" value="${f.minCreditPct}"></label>
      <label>POP ≥ <input data-n="minPop" type="number" step="0.01" min="0" max="0.99" value="${f.minPop}"></label>
      <label>OI ≥ <input data-n="minOi" type="number" min="0" value="${f.minOi}"></label>
      <label title="Max bid-ask spread ÷ mid per leg">Spread ≤ <input data-n="maxSpreadPct" type="number" step="0.01" min="0.01" max="2" value="${f.maxSpreadPct}"></label>
      <label title="Max buying power per trade, $ (0 = any)">BP ≤ <input data-n="maxBp" type="number" min="0" step="100" value="${f.maxBp}"></label>
      <label title="Minimum credit per share ($); skips penny spreads">Credit ≥ $<input data-n="minCredit" type="number" step="0.05" min="0" value="${f.minCredit}"></label>
      <label>Fill <select data-s="fill"><option value="mid">Mid</option><option value="natural">Natural</option></select></label>
      <label title="Market = the expiry's own skew (fair-price baseline, EV ≈ 0 at mid; ranking then favours IV edge, POP and liquidity). Realized = lognormal at HV20: positive EV where options are priced above recent movement.">Model <select data-s="model"><option value="market">Market (skew)</option><option value="realized">Realized vol (HV20)</option></select></label>
      <button class="ox-go" data-act="scan">Find trades</button>
    </div>
    <div class="ox-note">Ranked by <b>expectancy per $ of buying power</b> plus the IV-over-realized-vol edge, minus a liquidity penalty. Professional rules built in: 30–45 DTE, ~0.16–0.30Δ shorts, credit ≥ ⅓ of the width, liquid strikes. Click a row to open it in the Builder.</div>
    <div class="ox-found"></div>`;
  wireSymbolBar(body);
  body.querySelector<HTMLSelectElement>('[data-s="fill"]')!.value = f.fill;
  body.querySelector<HTMLSelectElement>('[data-s="model"]')!.value = f.model;
  const read = () => {
    f.kinds = [...body.querySelectorAll<HTMLInputElement>('[data-kind]')].filter((x) => x.checked).map((x) => x.dataset.kind as FinderKind);
    for (const inp of body.querySelectorAll<HTMLInputElement>('[data-n]')) {
      const v = Number(inp.value);
      if (Number.isFinite(v)) (f as unknown as Record<string, number>)[inp.dataset.n!] = v;
    }
    f.fill = body.querySelector<HTMLSelectElement>('[data-s="fill"]')!.value as 'mid' | 'natural';
    f.model = body.querySelector<HTMLSelectElement>('[data-s="model"]')!.value as 'market' | 'realized';
    saveCfg();
  };
  const run = () => {
    read();
    const c = store.chain;
    if (!c) return;
    const box = body.querySelector<HTMLElement>('.ox-found')!;
    box.innerHTML = '<span class="ox-spin"></span> Scanning…';
    setTimeout(() => {
      const hv = store.bars ? hvClose(store.bars, 20) : undefined;
      lastFound = findTrades(c, { ...f, hv }, env());
      drawFound();
    }, 16);
  };
  const drawFound = () => {
    const box = body.querySelector<HTMLElement>('.ox-found')!;
    if (!lastFound.length) {
      box.innerHTML = '<div class="ox-empty">No trade passed every filter. Widen the DTE / delta band, lower the credit or POP floor, or relax OI / spread.</div>';
      return;
    }
    box.innerHTML = `<table class="ox-table ox-ft"><thead><tr><th>#</th><th>Strategy</th><th>Expiry</th><th>Strikes</th><th>Credit</th><th>Max loss</th><th>POP</th><th>EV</th><th>BP</th><th title="Max profit ÷ buying power, annualized (if kept to expiry)">Ann. max</th><th>Cr/W</th><th>IV−HV</th><th>Liq.</th><th>Score</th></tr></thead><tbody>${lastFound
      .map((x, i) => `<tr data-i="${i}"><td>${i + 1}</td><td>${esc(x.name)}</td><td>${esc(expLabel(x.expDate))} <small>${Math.round(x.dte)}d</small></td><td>${esc(x.desc)}</td><td>${usd(x.credit)}</td><td>${usd(x.risk === Infinity ? Infinity : -x.risk)}</td><td>${pct(x.pop, 0)}</td><td class="${x.ev >= 0 ? 'ox-good' : 'ox-bad'}">${usd(x.ev)}</td><td>${usd(x.bp)}</td><td>${pct(x.annualized, 0)}</td><td>${x.creditPct !== undefined ? pct(x.creditPct, 0) : '—'}</td><td>${x.ivEdge !== undefined ? `${(x.ivEdge * 100).toFixed(1)}` : '—'}</td><td>${pct(x.liq, 0)}</td><td><b>${x.score.toFixed(1)}</b></td></tr>`)
      .join('')}</tbody></table>`;
  };
  body.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-act="scan"]')) return run();
    const tr = (e.target as HTMLElement).closest<HTMLElement>('tr[data-i]');
    if (!tr) return;
    const x = lastFound[Number(tr.dataset.i)];
    if (!x || !store.chain) return;
    store.legs = x.legs.map((l) => ({ ...l }));
    store.legsSym = store.chain.symbol;
    store.builderKey = ({ bull_put: 'bull_put_spread', bear_call: 'bear_call_spread', iron_condor: 'iron_condor', csp: 'cash_secured_put', covered_call: 'covered_call', strangle: 'short_strangle' } as Record<FinderKind, string>)[x.kind];
    store.exp = x.expDate;
    emit();
    openMini('opt-builder');
  });
  let sig = '';
  const draw = () => {
    refreshBar(body);
    const c = store.chain;
    if (c && sig !== String(c.fetchedAt)) {
      sig = String(c.fetchedAt);
      run();
    }
  };
  const off = on(draw);
  draw();
  if (!store.chain && !store.loading) void load();
  return off;
}

// ── Volatility window ────────────────────────────────────────────────────────

function buildVol(body: HTMLElement): () => void {
  body.classList.add('ox-root');
  body.innerHTML = `${symbolBar()}<div class="ox-stats ox-vstats"></div>
    <div class="ox-two"><div><h4>Term structure — ATM IV by days to expiry <small>(dashed: HV20)</small></h4><div class="ox-chartbox sm"><canvas class="ox-term"></canvas></div></div>
    <div><h4>Skew — OTM IV by strike <select class="ox-sexp"></select></h4><div class="ox-chartbox sm"><canvas class="ox-smile"></canvas></div></div></div>
    <h4>Expected moves and skew per expiry</h4><div class="ox-tablewrap ox-vt"></div>
    <h4>Volatility cone — realized vol over the last year</h4><div class="ox-cone"></div>
    <div class="ox-note">IV rank compares today’s IV30 with its own history. TradeMax stores one IV30 reading per day per ticker you load; until it has 20 days it shows a proxy (IV30 vs the 1-year range of 30-day realized vol), marked with *. Sellers favour high IV rank and IV > HV (a positive volatility risk premium); buyers favour low IV rank.</div>`;
  wireSymbolBar(body);
  const sexp = body.querySelector<HTMLSelectElement>('.ox-sexp')!;
  sexp.addEventListener('change', () => {
    store.exp = sexp.value;
    emit();
  });
  const ro = new ResizeObserver(() => draw());
  const draw = () => {
    refreshBar(body);
    const c = store.chain;
    const vols = store.vols;
    if (!c || !vols) return;
    const bars = store.bars ?? [];
    const iv30 = ivAtDays(vols, 30);
    const hv10 = hvClose(bars, 10);
    const hv20 = hvClose(bars, 20);
    const hv60 = hvClose(bars, 60);
    const pk = hvParkinson(bars, 20);
    const rk = rankNow();
    const shape = termShape(vols);
    const front = vols.find((v) => v.dte >= 1);
    body.querySelector<HTMLElement>('.ox-vstats')!.innerHTML = [
      tile('IV30', pct(iv30)),
      tile('HV10', pct(hv10)),
      tile('HV20', pct(hv20)),
      tile('HV60', pct(hv60)),
      tile('Parkinson 20', pct(pk), 'High-low realized vol (uses intraday range)'),
      tile('VRP', iv30 !== undefined && hv20 !== undefined ? `${((iv30 - hv20) * 100).toFixed(1)} pts` : '—', 'Volatility risk premium: IV30 − HV20. Positive = options priced above recent realized movement.'),
      tile(rk?.own ? 'IV rank' : 'IV rank*', rk ? `${Math.round(rk.rank)}` : '—'),
      tile(rk?.own ? 'IV pctile' : 'IV pctile*', rk ? `${Math.round(rk.percentile)}` : '—'),
      tile('Term', shape ? shape : '—', 'Contango (back > front) is normal / calm; backwardation (front > back) signals stress or an event'),
      tile('Front 25Δ RR', front?.rr25 !== undefined ? `${(front.rr25 * 100).toFixed(1)}` : '—'),
    ].join('');
    // Term structure.
    const pts = vols.filter((v) => v.atmIv !== undefined && v.dte > 0.3);
    const tv = body.querySelector<HTMLCanvasElement>('.ox-term')!;
    ro.observe(tv);
    if (pts.length >= 2)
      lineChart(tv, {
        xs: pts.map((p) => p.dte),
        series: [
          { ys: pts.map((p) => p.atmIv! * 100), color: '#f2b705', width: 2 },
          ...(hv20 !== undefined ? [{ ys: pts.map(() => hv20 * 100), color: '#4fc3f7', dash: [5, 4] }] : []),
        ],
        fmtX: (x) => `${Math.round(x)}d`,
        fmtY: (y) => `${y.toFixed(0)}%`,
      });
    // Smile.
    if (!sexp.dataset.sig || sexp.dataset.sig !== String(c.fetchedAt)) {
      sexp.innerHTML = c.expiries.map((e) => `<option value="${e}">${esc(expLabel(e))}</option>`).join('');
      sexp.dataset.sig = String(c.fetchedAt);
    }
    if (store.exp) sexp.value = store.exp;
    const sm = smile(c, sexp.value).filter((p) => Math.abs(p.strike / c.spot - 1) < 0.35);
    const sv = body.querySelector<HTMLCanvasElement>('.ox-smile')!;
    ro.observe(sv);
    if (sm.length >= 3) lineChart(sv, { xs: sm.map((p) => p.strike), series: [{ ys: sm.map((p) => p.iv * 100), color: '#ce93d8', width: 2 }], markers: [{ x: c.spot, color: '#f2b705', label: 'spot', dash: [] }], fmtX: (x) => x.toFixed(0), fmtY: (y) => `${y.toFixed(0)}%` });
    // Table.
    body.querySelector<HTMLElement>('.ox-vt')!.innerHTML = `<table class="ox-table"><thead><tr><th>Expiry</th><th>DTE</th><th>ATM IV</th><th>Straddle (exp. move)</th><th>Range</th><th>±1σ (IV)</th><th>25Δ put</th><th>25Δ call</th><th>RR</th><th>Fly</th><th>P/C vol</th><th>P/C OI</th></tr></thead><tbody>${vols
      .map((v) => `<tr${v.expDate === store.exp ? ' class="ox-sel"' : ''}><td>${esc(expLabel(v.expDate))}</td><td>${v.dte.toFixed(1)}</td><td>${pct(v.atmIv)}</td><td>${v.emStraddle ? `±${f2(v.emStraddle)} (${pct(v.emStraddle / c.spot)})` : '—'}</td><td>${v.emStraddle ? `${f2(c.spot - v.emStraddle)} – ${f2(c.spot + v.emStraddle)}` : '—'}</td><td>${v.emIv ? `±${f2(v.emIv)}` : '—'}</td><td>${pct(v.put25)}</td><td>${pct(v.call25)}</td><td>${v.rr25 !== undefined ? (v.rr25 * 100).toFixed(1) : '—'}</td><td>${v.fly25 !== undefined ? (v.fly25 * 100).toFixed(1) : '—'}</td><td>${v.callVol ? f2(v.putVol / v.callVol) : '—'}</td><td>${v.callOi ? f2(v.putOi / v.callOi) : '—'}</td></tr>`)
      .join('')}</tbody></table>`;
    const cone = hvCone(bars);
    body.querySelector<HTMLElement>('.ox-cone')!.innerHTML = cone.length
      ? `<table class="ox-table"><thead><tr><th>Window</th><th>Min</th><th>Median</th><th>Max</th><th>Now</th><th>IV at same DTE</th><th></th></tr></thead><tbody>${cone
          .map((r) => {
            const iv = ivAtDays(vols, Math.round((r.n * 365) / 252));
            const w = r.max > r.min ? ((r.now - r.min) / (r.max - r.min)) * 100 : 50;
            const wi = iv !== undefined && r.max > r.min ? Math.max(0, Math.min(100, ((iv - r.min) / (r.max - r.min)) * 100)) : undefined;
            return `<tr><td>${r.n} days</td><td>${pct(r.min)}</td><td>${pct(r.med)}</td><td>${pct(r.max)}</td><td>${pct(r.now)}</td><td>${pct(iv)}</td><td class="ox-conebar"><i style="left:${w.toFixed(0)}%" title="realized now"></i>${wi !== undefined ? `<b style="left:${wi.toFixed(0)}%" title="implied"></b>` : ''}</td></tr>`;
          })
          .join('')}</tbody></table>`
      : '<div class="ox-empty">No price history yet.</div>';
  };
  const off = on(draw);
  draw();
  if (!store.chain && !store.loading) void load();
  return () => {
    off();
    ro.disconnect();
  };
}

// ── Flow & GEX window ────────────────────────────────────────────────────────

function buildFlow(body: HTMLElement): () => void {
  body.classList.add('ox-root');
  body.innerHTML = `${symbolBar(`<label class="ox-l">Expiries <select class="ox-gsel"><option value="all">All loaded</option><option value="front">Front month</option><option value="sel">Selected expiry</option></select></label>`)}
    <div class="ox-stats ox-gstats"></div>
    <div class="ox-two"><div><h4>Net gamma exposure by strike <small>(call → right, put ← left; $ per 1 % move)</small></h4><div class="ox-chartbox tall"><canvas class="ox-gex"></canvas></div></div>
    <div><h4>Open interest by strike <small>(calls → / puts ←)</small></h4><div class="ox-chartbox tall"><canvas class="ox-oi"></canvas></div></div></div>
    <h4>Unusual activity — volume ≥ open interest, by premium</h4><div class="ox-tablewrap ox-ua"></div>
    <div class="ox-note">GEX uses the naive dealer convention (dealers long calls, short puts); real positioning is unknown. Positive total gamma tends to damp moves (dealers sell rallies / buy dips); negative gamma tends to amplify them. Walls are the strikes with the most call / put gamma; max pain is where option holders lose the most at expiry.</div>`;
  wireSymbolBar(body);
  const gsel = body.querySelector<HTMLSelectElement>('.ox-gsel')!;
  gsel.addEventListener('change', () => draw());
  const ro = new ResizeObserver(() => draw());
  let cache: { sig: string; gex: ReturnType<typeof computeGex> } | undefined;
  const draw = () => {
    refreshBar(body);
    const c = store.chain;
    if (!c) return;
    const qs = toOptionQuotes(c);
    const now = nowMs();
    const front = c.expiries.find((e) => dteOf(e, now) >= 1) ?? c.expiries[0];
    const pick = gsel.value === 'front' ? front : gsel.value === 'sel' ? store.exp : undefined;
    const sel = pick ? qs.filter((q) => q.expiry === ofExpiry(c, pick)[0]?.expiry) : qs;
    const sig = `${c.fetchedAt}|${gsel.value}|${pick ?? ''}`;
    if (!cache || cache.sig !== sig) cache = { sig, gex: computeGex(sel, c.spot, { now }) };
    const g = cache.gex;
    const pc = putCall(c);
    const mp = maxPain(toOptionQuotes(c, true), ofExpiry(c, store.exp ?? front)[0]?.expiry ?? 0);
    body.querySelector<HTMLElement>('.ox-gstats')!.innerHTML = [
      tile('Spot', f2(c.spot)),
      tile('Total GEX', `$${big(g.total)}`, '$ change in dealer hedging per 1 % move'),
      tile('Regime', g.total >= 0 ? '<span class="ox-good">+ gamma</span>' : '<span class="ox-bad">− gamma</span>', g.total >= 0 ? 'Dealers long gamma: moves tend to be damped' : 'Dealers short gamma: moves tend to be amplified'),
      tile('Gamma flip', g.gammaFlip ? f2(g.gammaFlip) : '—'),
      tile('Call wall', g.callWall ? kfmt(g.callWall) : '—'),
      tile('Put wall', g.putWall ? kfmt(g.putWall) : '—'),
      tile(`Max pain ${store.exp ? expLabel(store.exp ?? front) : ''}`, mp ? kfmt(mp.strike) : '—'),
      tile('P/C volume', f2(pc.vol)),
      tile('P/C OI', f2(pc.oi)),
      tile('Call $ / put $', `${big(pc.callPrem)} / ${big(pc.putPrem)}`, 'Premium traded today'),
    ].join('');
    const near = g.byStrike.filter((r) => Math.abs(r.strike / c.spot - 1) < 0.12).reverse();
    const nearestK = near.reduce((b, r) => (Math.abs(r.strike - c.spot) < Math.abs(b - c.spot) ? r.strike : b), near[0]?.strike ?? c.spot);
    const gcv = body.querySelector<HTMLCanvasElement>('.ox-gex')!;
    const ocv = body.querySelector<HTMLCanvasElement>('.ox-oi')!;
    ro.observe(gcv);
    ro.observe(ocv);
    barChart(gcv, near.map((r) => ({ label: kfmt(r.strike), pos: r.callGex, neg: r.putGex, highlight: r.strike === nearestK || r.strike === g.callWall || r.strike === g.putWall })), { posColor: 'rgba(38,166,154,.85)', negColor: 'rgba(239,83,80,.85)', fmt: (v) => `$${big(v)}` });
    const oiMap = new Map<number, { c: number; p: number }>();
    const allQ = toOptionQuotes(c, true);
    const oiSel = pick ? allQ.filter((q) => q.expiry === ofExpiry(c, pick)[0]?.expiry) : allQ;
    for (const q of oiSel) {
      if (Math.abs(q.strike / c.spot - 1) >= 0.12) continue;
      const r = oiMap.get(q.strike) ?? { c: 0, p: 0 };
      if (q.type === 'call') r.c += q.oi;
      else r.p += q.oi;
      oiMap.set(q.strike, r);
    }
    const oiRows = [...oiMap.entries()].sort((a, b) => b[0] - a[0]);
    barChart(ocv, oiRows.map(([k, r]) => ({ label: kfmt(k), pos: r.c, neg: r.p, highlight: k === nearestK || k === mp?.strike })), { posColor: 'rgba(79,195,247,.8)', negColor: 'rgba(255,167,38,.8)', fmt: (v) => big(v) });
    const ua = unusualActivity(c, 250, 40);
    body.querySelector<HTMLElement>('.ox-ua')!.innerHTML = ua.length
      ? `<table class="ox-table"><thead><tr><th>Contract</th><th>Expiry</th><th>Strike</th><th>Type</th><th>Volume</th><th>OI</th><th>Vol/OI</th><th>Mid</th><th>Premium</th><th>IV</th><th>Δ</th></tr></thead><tbody>${ua
          .map((x) => `<tr><td>${esc(x.c.occ)}</td><td>${esc(expLabel(x.c.expDate))}</td><td>${kfmt(x.c.strike)}</td><td class="${x.c.right === 'call' ? 'ox-good' : 'ox-bad'}">${x.c.right.toUpperCase()}</td><td>${x.c.volume.toLocaleString()}</td><td>${x.c.oi.toLocaleString()}</td><td>${x.volOi.toFixed(1)}×</td><td>${f2(x.c.mark)}</td><td>$${big(x.premium)}</td><td>${pct(x.c.iv)}</td><td>${x.c.greeks ? x.c.greeks.delta.toFixed(2) : '—'}</td></tr>`)
          .join('')}</tbody></table>`
      : '<div class="ox-empty">No contract has traded more than its open interest today (yet).</div>';
  };
  const off = on(draw);
  draw();
  if (!store.chain && !store.loading) void load();
  return () => {
    off();
    ro.disconnect();
  };
}

// ── Positions window ─────────────────────────────────────────────────────────

function buildPositions(body: HTMLElement): () => void {
  body.classList.add('ox-root');
  body.innerHTML = `<div class="ox-bar"><b>Paper positions</b><span class="ox-status"></span><button data-act="refresh">Re-mark (reload chain)</button></div><div class="ox-stats ox-ptot"></div><div class="ox-plist"></div>
    <div class="ox-note">Paper only — marked to the loaded chain’s mids (other tickers use the model at entry IV until you load them). Alerts follow your Settings rules: take profit at ${Math.round(cfg.rules.takeProfit * 100)} % of max profit, manage at ${cfg.rules.manageDte} DTE, stop at ${cfg.rules.stopMultiple}× credit.</div>`;
  body.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    const id = t.closest<HTMLElement>('[data-id]')?.dataset.id;
    const p = positions.find((x) => x.id === id);
    if (act === 'refresh') void load();
    else if (act === 'close' && p) {
      const m = markPosition(p, store.chain, env(), cfg.rules);
      p.closed = { at: Date.now(), pnl: m.pnl };
      savePositions();
      draw();
    } else if (act === 'del' && p) {
      positions = positions.filter((x) => x !== p);
      savePositions();
      draw();
    } else if (act === 'edit' && p) {
      store.legs = p.legs.map((l) => ({ ...l }));
      store.legsSym = p.symbol;
      if (store.chain?.symbol !== p.symbol) void load(p.symbol);
      emit();
      openMini('opt-builder');
    } else if (act === 'load' && p) void load(p.symbol);
  });
  const draw = () => {
    const st = body.querySelector<HTMLElement>('.ox-status');
    if (st) st.innerHTML = statusLine();
    const e = env();
    let open = 0;
    let tot = 0;
    let realized = 0;
    let wins = 0;
    let closedN = 0;
    const g = { delta: 0, theta: 0, vega: 0 };
    const rows = positions.map((p) => {
      const m = markPosition(p, store.chain, e, cfg.rules);
      const live = store.chain?.symbol === p.symbol;
      if (p.closed) {
        realized += p.closed.pnl;
        closedN++;
        if (p.closed.pnl > 0) wins++;
      } else {
        open++;
        tot += m.pnl;
        if (live) {
          const pg = positionGreeks(p.legs, store.chain!.spot, e);
          g.delta += pg.delta;
          g.theta += pg.theta;
          g.vega += pg.vega;
        }
      }
      return `<div class="ox-pos${p.closed ? ' closed' : ''}" data-id="${p.id}"><div class="ox-poshead"><b>${esc(p.symbol)}</b> ${esc(p.name)} <small>${esc(describeLegs(p.legs))}</small><span class="ox-pnl ${(p.closed?.pnl ?? m.pnl) >= 0 ? 'ox-good' : 'ox-bad'}">${usd(p.closed?.pnl ?? m.pnl)}</span></div>
        <div class="ox-posmeta">Opened ${new Date(p.opened).toLocaleDateString()} at ${f2(p.spot0)} · ${p.closed ? `closed ${new Date(p.closed.at).toLocaleDateString()}` : `${m.dte.toFixed(0)} DTE${m.credit > 0 ? ` · credit ${usd(m.credit)} · ${m.pctMax !== undefined ? `${Math.round(m.pctMax * 100)} % of max` : ''}` : ''}${live ? '' : ' · <span class="ox-bad">not marked live</span>'}`}</div>
        ${p.closed ? '' : m.alerts.map((a) => `<div class="ox-alert ${a.level}">${esc(a.text)}</div>`).join('')}
        <div class="ox-posbtns">${p.closed ? '' : `${live ? '' : '<button data-act="load">Load chain</button>'}<button data-act="edit">Open in Builder</button><button data-act="close">Close at mark</button>`}<button data-act="del">Delete</button></div></div>`;
    });
    body.querySelector<HTMLElement>('.ox-ptot')!.innerHTML = [
      tile('Open', String(open)),
      tile('Open P&L', usd(tot)),
      tile('Realized', usd(realized)),
      tile('Win rate', closedN ? pct(wins / closedN, 0) : '—'),
      tile('Δ (live)', g.delta.toFixed(0)),
      tile('Θ/day (live)', usd(g.theta, 2)),
      tile('Vega (live)', usd(g.vega, 2)),
    ].join('');
    body.querySelector<HTMLElement>('.ox-plist')!.innerHTML = rows.length ? rows.join('') : '<div class="ox-empty">No paper positions. Build one in the Builder and press “Save to paper positions”.</div>';
  };
  const off = on(draw);
  draw();
  return off;
}

// ── Calculator window ────────────────────────────────────────────────────────

function buildCalc(body: HTMLElement): () => void {
  body.classList.add('ox-root');
  const c = store.chain;
  const S0 = c?.spot ?? 100;
  body.innerHTML = `<div class="ox-form ox-calc">
      <label>Type <select data-c="right"><option value="call">Call</option><option value="put">Put</option></select></label>
      <label>Stock <input data-c="S" type="number" step="0.01" value="${S0.toFixed(2)}"></label>
      <label>Strike <input data-c="K" type="number" step="0.5" value="${Math.round(S0)}"></label>
      <label>Days <input data-c="days" type="number" step="1" min="0" value="30"></label>
      <label>IV % <input data-c="iv" type="number" step="0.1" min="0.1" value="25"></label>
      <label>Rate % <input data-c="r" type="number" step="0.05" value="${cfg.ratePct}"></label>
      <label>Div % <input data-c="q" type="number" step="0.05" value="${(divOf(cfg.symbol) * 100).toFixed(2)}"></label>
      <label title="Solve IV from a market price instead">Market price <input data-c="mkt" type="number" step="0.01" placeholder="optional"></label>
    </div><div class="ox-stats ox-cout"></div>
    <div class="ox-note">European = Black-Scholes-Merton. American = Barone-Adesi-Whaley approximation (US equity options are American; early exercise matters for deep ITM puts and calls before dividends). Theta per calendar day, vega / rho per 1 point, vanna = Δ change per vol point, charm = Δ change per day, vomma = vega change per vol point.</div>`;
  const calc = () => {
    const v = (k: string) => Number(body.querySelector<HTMLInputElement>(`[data-c="${k}"]`)!.value);
    const right = body.querySelector<HTMLSelectElement>('[data-c="right"]')!.value as 'call' | 'put';
    const S = v('S');
    const K = v('K');
    const T = Math.max(1 / 365 / 24, v('days') / 365);
    const r = v('r') / 100;
    const q = v('q') / 100;
    const mkt = v('mkt');
    let sigma = v('iv') / 100;
    let solved: number | undefined;
    if (mkt > 0) {
      solved = impliedVol(mkt, { right, S, K, T, r, q });
      if (solved !== undefined) sigma = solved;
    }
    const g = bsm({ right, S, K, T, sigma, r, q });
    const am = american({ right, S, K, T, sigma, r, q });
    body.querySelector<HTMLElement>('.ox-cout')!.innerHTML = [
      tile('European', f2(g.price)),
      tile('American', f2(am.price)),
      tile('Early-ex. premium', f2(am.earlyPremium)),
      tile('Exercise boundary', am.boundary ? f2(am.boundary) : '—'),
      ...(mkt > 0 ? [tile('Implied vol', solved !== undefined ? pct(solved, 2) : 'n/a', 'Solved from the market price (European)')] : []),
      tile('Δ', g.delta.toFixed(4)),
      tile('Γ', g.gamma.toFixed(5)),
      tile('Θ /day', g.theta.toFixed(4)),
      tile('Vega', g.vega.toFixed(4)),
      tile('Rho', g.rho.toFixed(4)),
      tile('Vanna', g.vanna.toFixed(5)),
      tile('Charm /day', g.charm.toFixed(5)),
      tile('Vomma', g.vomma.toFixed(5)),
      tile('P(ITM)', pct(right === 'call' ? normD2(g.d2) : 1 - normD2(g.d2))),
      tile('P(touch)', pct(probTouch(S, K, T, sigma, r, q))),
      tile('1σ move', `±${f2(S * sigma * Math.sqrt(T))}`),
    ].join('');
  };
  body.addEventListener('input', calc);
  body.addEventListener('change', calc);
  calc();
  return () => undefined;
}

// ── Playbook window ──────────────────────────────────────────────────────────

const PLAYBOOK = `
<h4>How professional option traders tilt the odds</h4>
<p class="ox-warn">No strategy wins every time and nothing here is financial advice. High-win-rate premium selling trades many small wins for occasional large losses; size it so a max loss is survivable.</p>
<ol>
<li><b>Trade the volatility, not just the direction.</b> Sell premium when IV rank is high (≥ 30–50) and IV is above realized vol (positive VRP, Volatility window). Buy options or debit spreads when IV rank is low.</li>
<li><b>30–45 DTE for premium selling.</b> Theta decay accelerates while gamma risk is still moderate. Open with the Finder’s default DTE window.</li>
<li><b>Short strikes by delta.</b> ~0.16Δ (≈ 1σ, ~84 % chance OTM) for iron condors and strangles, ~0.25–0.30Δ for credit spreads and cash-secured puts.</li>
<li><b>Get paid for the risk.</b> Collect at least ⅓ of the spread width on credit spreads and condors (Finder “Credit/width”).</li>
<li><b>Manage winners at 50 %.</b> Closing at half the max profit raises the win rate and frees capital; holding to expiry adds little extra profit for a lot of gamma risk.</li>
<li><b>Act at 21 DTE.</b> Close or roll out in time. Late in the cycle gamma dominates and small moves create big P&L swings.</li>
<li><b>Cut losers.</b> A stop at 2× the credit received, or roll the untested side and add duration when a short strike is tested (|Δ| ≥ 0.50).</li>
<li><b>Size small and diversify.</b> 1–5 % of the account at risk per trade, 30–50 % of buying power in use overall, spread across uncorrelated tickers and expiries. Watch net portfolio delta and vega.</li>
<li><b>Mind events.</b> Earnings and macro releases inflate IV before and crush it after: sell into the event only with defined risk, buy only when the expected move looks too small.</li>
<li><b>Liquidity first.</b> Tight bid-ask (≤ 10 % of mid on legs), large open interest, and limit orders at the mid. Wide markets are a hidden cost on every round trip.</li>
<li><b>Know the dealer map.</b> Positive gamma regimes damp moves (good for condors); negative gamma amplifies moves (good for long premium, bad for naked shorts). Call / put walls often act as magnets or barriers into expiry.</li>
<li><b>0DTE is a different game.</b> Delta changes up to 10× faster than a 45-DTE spread; use defined risk, tiny size and hard stops.</li>
</ol>
<h4>Which strategy when</h4>
<table class="ox-table"><thead><tr><th>View</th><th>IV high</th><th>IV low</th></tr></thead><tbody>
<tr><td>Bullish</td><td>Bull put spread, cash-secured put, jade lizard</td><td>Long call, bull call debit spread, PMCC</td></tr>
<tr><td>Bearish</td><td>Bear call spread</td><td>Long put, bear put debit spread</td></tr>
<tr><td>Neutral</td><td>Iron condor, iron butterfly, short strangle (small)</td><td>Calendar, butterfly</td></tr>
<tr><td>Big move</td><td>—</td><td>Long straddle / strangle</td></tr>
<tr><td>Own shares</td><td>Covered call (the wheel)</td><td>Protective put, collar</td></tr>
</tbody></table>
<p class="ox-note">The Builder’s POP and EV use the market’s own implied vol (risk-neutral), so a fairly priced trade shows EV ≈ $0. A real edge comes from IV that later proves higher than realized vol, skew, good fills and disciplined management. Measure it on paper first (Positions) before risking money.</p>`;

function buildPlaybook(body: HTMLElement): () => void {
  body.classList.add('ox-root', 'ox-play');
  body.innerHTML = PLAYBOOK;
  return () => undefined;
}

// ── Risk desk window ────────────────────────────────────────────────────────

const RD = { horizon: 86_400_000, beta: false };

function buildRisk(body: HTMLElement): () => void {
  body.classList.add('ox-root');
  const L = cfg.limits;
  body.innerHTML = `<div class="ox-bar"><b>Risk desk</b> · open paper positions, full revaluation<button class="ox-go" data-act="run">Refresh risk</button><span class="ox-status"></span></div>
    <div class="ox-form ox-set">
      <label>Account equity $ <input data-l="equity" type="number" step="1000" min="0" value="${L.equity}"></label>
      <label title="Max loss of one trade">Max trade risk % <input data-l="maxTradeRiskPct" type="number" step="0.25" min="0" value="${L.maxTradeRiskPct}"></label>
      <label title="|β-weighted delta notional| / equity">Max Δ notional % <input data-l="maxDeltaPct" type="number" step="5" min="0" value="${L.maxDeltaPct}"></label>
      <label title="|vega $ per vol point| / equity">Max vega % <input data-l="maxVegaPct" type="number" step="0.05" min="0" value="${L.maxVegaPct}"></label>
      <label>Max VaR99 % <input data-l="maxVarPct" type="number" step="0.25" min="0" value="${L.maxVarPct}"></label>
      <label>Max BP % <input data-l="maxBpPct" type="number" step="5" min="0" value="${L.maxBpPct}"></label>
      <label title="Historical VaR: IV points added per 1 % fall (0 = sticky strike; ≈0.5–1 for index options)">Spot-vol rule <input data-l="volRule" type="number" step="0.1" min="0" max="5" value="${cfg.volRule}"></label>
    </div>
    <div class="ox-rd"><div class="ox-note">Press <b>Refresh risk</b>: each underlying's chain and 2-year daily history are loaded, legs are re-marked at today's IVs and every figure is a full Black-Scholes revaluation.</div></div>`;
  const out = body.querySelector<HTMLElement>('.ox-rd')!;
  const st = body.querySelector<HTMLElement>('.ox-status')!;
  body.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.l;
    if (!k) return;
    const v = Number(el.value);
    if (!Number.isFinite(v) || v < 0) return;
    if (k === 'volRule') cfg.volRule = Math.min(5, v);
    else (cfg.limits as unknown as Record<string, number>)[k] = v;
    saveCfg();
  });
  let busy = false;
  const run = async () => {
    if (busy) return;
    const open = positions.filter((p) => !p.closed);
    if (!open.length) {
      out.innerHTML = '<div class="ox-note">No open paper positions. Build a trade in the Builder and press <b>Save to paper</b>.</div>';
      return;
    }
    busy = true;
    st.innerHTML = '<span class="ox-spin"></span> Loading chains and history…';
    try {
      const syms = [...new Set(open.map((p) => p.symbol))];
      const now = Date.now();
      const maxDays = Math.max(30, ...open.flatMap((p) => p.legs.map((l) => ((l.expiry ?? now) - now) / 86_400_000 + 7)));
      const chains: Record<string, UsChain> = {};
      const bars: Record<string, Bar[]> = {};
      const errs: string[] = [];
      await Promise.all(
        syms.map(async (s) => {
          try {
            chains[s] = store.chain?.symbol === s && store.chain.expiries.length ? store.chain : await fetchUsChain(s, { days: Math.min(800, Math.ceil(maxDays)), r: rate(), q: divOf(s), source: cfg.source });
          } catch (e) {
            errs.push(`${s}: ${e instanceof Error ? e.message : String(e)}`);
          }
          bars[s] = await fetchUsHistory(s, { source: cfg.source }).catch(() => [] as Bar[]);
        }),
      );
      const spy = syms.includes('SPY') ? bars.SPY : await fetchUsHistory('SPY').catch(() => [] as Bar[]);
      const spySpot = chains.SPY?.spot ?? spy[spy.length - 1]?.close;
      const betas = spy.length ? betasToSpy(bars, spy) : {};
      const envOf = (s: string) => ({ r: rate(), q: divOf(s), now: Math.max(now, chains[s]?.asOf ?? 0) });
      const books: RiskBook[] = [];
      for (const p of open) {
        const c = chains[p.symbol];
        if (!c) continue;
        const legs = p.legs.map((l) => {
          if (l.kind === 'stock' || !l.expDate || l.strike === undefined) return l;
          const ct = contractAt(c, l.expDate, l.kind, l.strike);
          return { ...l, iv: ct?.ivs ?? ct?.iv ?? l.iv };
        });
        books.push({ id: p.id, symbol: p.symbol, name: p.name, legs, spot: c.spot, beta: betas[p.symbol] ?? 1 });
      }
      if (!books.length) throw new Error(errs.join(' · ') || 'no chains');
      // Per-book rows.
      let tot = { d1: 0, g1: 0, th: 0, ve: 0, spyD: 0, bp: 0, pm: 0, pnl: 0 };
      const rows = books.map((b) => {
        const e = envOf(b.symbol);
        const g = dollarGreeks(b.legs, b.spot, e, b.beta ?? 1, spySpot);
        const a = analyze(b.legs, b.spot, e, { points: 240, curve: false });
        const pm = portfolioMargin(b.legs, b.spot, e, b.symbol);
        const pnl = pnlAt(b.legs, b.spot, e.now, e);
        tot = { d1: tot.d1 + g.delta1pct, g1: tot.g1 + g.gamma1pct, th: tot.th + g.theta, ve: tot.ve + g.vega, spyD: tot.spyD + (g.spyDelta ?? 0), bp: tot.bp + a.buyingPower, pm: tot.pm + pm.requirement, pnl: tot.pnl + pnl };
        return `<tr><td>${esc(b.name)}</td><td>${esc(b.symbol)}</td><td>${f2(b.spot)}</td><td class="${pnl >= 0 ? 'pos' : 'neg'}">${usd(pnl)}</td><td>${g.delta.toFixed(0)}</td><td>${usd(g.delta1pct)}</td><td>${usd(g.gamma1pct)}</td><td>${usd(g.theta)}</td><td>${usd(g.vega)}</td><td>${(b.beta ?? 1).toFixed(2)}</td><td>${g.spyDelta !== undefined ? g.spyDelta.toFixed(0) : '—'}</td><td>${usd(a.buyingPower)}</td><td>${usd(pm.requirement)}</td></tr>`;
      });
      const hv = historicalVar(books, bars, envOf, cfg.volRule);
      const spyNotional = tot.spyD * (spySpot ?? 0);
      const checks = checkLimits(cfg.limits, { spyDeltaUsd: spyNotional, vega: tot.ve, var99: hv.tail['99'] || 0, bp: tot.bp });
      // Scenario matrix.
      const moves = [-0.2, -0.1, -0.05, -0.03, -0.01, 0, 0.01, 0.03, 0.05, 0.1, 0.2];
      const ivs = [-10, -5, 0, 5, 10, 20];
      const mat = scenarioMatrix(books, moves, ivs, RD.horizon, envOf, RD.beta);
      const mx = Math.max(1, ...mat.flat().map(Math.abs));
      const cell = (v: number) => `<td style="background:${v >= 0 ? `rgba(38,166,154,${(0.1 + 0.55 * Math.min(1, v / mx)).toFixed(2)})` : `rgba(239,83,80,${(0.1 + 0.55 * Math.min(1, -v / mx)).toFixed(2)})`}">${big(v)}</td>`;
      const stress = STRESS_SCENARIOS.map((s) => ({ s, r: stressPnl(books, s, envOf) }));
      const worst = stress.reduce((a, x) => (x.r.total < a.r.total ? x : a), stress[0]);
      out.innerHTML = `
        <div class="ox-stats">${[
          tile('Open P&L', usd(tot.pnl)),
          tile('Δ $ / 1 %', usd(tot.d1), 'P&L from delta for a 1 % move in every underlying'),
          tile('Γ $ / 1 %', usd(tot.g1), '½ Γ (1 % S)²: convexity P&L for a 1 % move (either way)'),
          tile('Θ / day', usd(tot.th)),
          tile('Vega / pt', usd(tot.ve)),
          tile('SPY-β Δ', `${tot.spyD.toFixed(0)} sh`, 'β-weighted delta in SPY shares (β from 1-year daily returns vs SPY)'),
          tile('VaR 95 % 1d', usd(hv.tail['95']), `Historical simulation, ${hv.days} days`),
          tile('VaR 99 % 1d', usd(hv.tail['99'])),
          tile('ES 97.5 % 1d', usd(hv.tail.es975), 'Expected Shortfall: mean loss in the worst 2.5 % of days (Basel FRTB measure)'),
          tile('Reg T BP', usd(tot.bp)),
          tile('PM est.', usd(tot.pm), 'Sum of per-position FINRA 4210(g) worst-case estimates (no cross-margin offsets)'),
          tile('Worst stress', usd(worst.r.total), worst.s.name),
        ].join('')}</div>
        <h4 class="ox-h">Limits</h4>
        <table class="ox-table ox-lim"><tbody>${checks.map((c) => `<tr class="${c.ok ? '' : 'ox-breach'}"><td>${c.ok ? '✓' : '⚠'} ${esc(c.name)}</td><td>${Number.isFinite(c.value) ? c.value.toFixed(2) : '∞'} %</td><td>limit ${c.limit} %</td></tr>`).join('')}</tbody></table>
        <h4 class="ox-h">Positions</h4>
        <div class="ox-tablewrap"><table class="ox-table"><thead><tr><th>Position</th><th>Und.</th><th>Spot</th><th>P&L</th><th>Δ sh</th><th>Δ$/1%</th><th>Γ$/1%</th><th>Θ/day</th><th>Vega</th><th>β</th><th>SPY Δ</th><th>Reg T</th><th>PM est.</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>
        <h4 class="ox-h">Scenario matrix — P&L after <select class="ox-hz"><option value="0">now</option><option value="86400000">1 day</option><option value="604800000">1 week</option></select> <label class="ox-chk"><input type="checkbox" class="ox-beta"> β-scale moves (moves are SPY moves)</label></h4>
        <div class="ox-tablewrap"><table class="ox-table ox-heat"><thead><tr><th>IV \\ Spot</th>${moves.map((m) => `<th>${m > 0 ? '+' : ''}${(m * 100).toFixed(0)}%</th>`).join('')}</tr></thead><tbody>${mat.map((row, i) => `<tr><th>${ivs[i] > 0 ? '+' : ''}${ivs[i]} pts</th>${row.map(cell).join('')}</tr>`).join('')}</tbody></table></div>
        <h4 class="ox-h">Historical stress days (index move × β, IV + VIX change, 1 day)</h4>
        <div class="ox-tablewrap"><table class="ox-table"><thead><tr><th>Scenario</th><th>Date</th><th>S&P</th><th>Vol</th><th>Portfolio P&L</th><th>% equity</th></tr></thead><tbody>${stress.map(({ s, r }) => `<tr title="${esc(s.note)}"><td>${esc(s.name)}</td><td>${s.date}</td><td>${pct(s.spx, 1)}</td><td>${s.volPts > 0 ? '+' : ''}${s.volPts.toFixed(1)}</td><td class="${r.total >= 0 ? 'pos' : 'neg'}">${usd(r.total)}</td><td>${cfg.limits.equity > 0 ? pct(r.total / cfg.limits.equity, 1) : '—'}</td></tr>`).join('')}</tbody></table></div>
        <div class="ox-note">VaR / ES: ${hv.days} common trading days${hv.from ? ` (${new Date(hv.from).toISOString().slice(0, 10)} → ${new Date(hv.to!).toISOString().slice(0, 10)})` : ''}, each day's underlying returns applied to today's book, revalued one day later${cfg.volRule ? `, IV +${cfg.volRule} pt per 1 % fall` : ', sticky-strike IVs'}. Stress days use each underlying's β to SPY. Margin figures are estimates — your broker's (and OCC TIMS) numbers rule.${errs.length ? ` Skipped: ${esc(errs.join('; '))}.` : ''}</div>`;
      const hz = out.querySelector<HTMLSelectElement>('.ox-hz')!;
      hz.value = String(RD.horizon);
      hz.addEventListener('change', () => {
        RD.horizon = Number(hz.value);
        busy = false;
        void run();
      });
      const bt = out.querySelector<HTMLInputElement>('.ox-beta')!;
      bt.checked = RD.beta;
      bt.addEventListener('change', () => {
        RD.beta = bt.checked;
        busy = false;
        void run();
      });
      st.textContent = `Updated ${new Date().toLocaleTimeString()} · ${books.length} positions · ${syms.length} underlyings`;
    } catch (e) {
      st.innerHTML = `<span class="ox-bad">⚠ ${esc(e instanceof Error ? e.message : String(e))}</span>`;
    } finally {
      busy = false;
    }
  };
  body.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-act="run"]')) void run();
  });
  void run();
  return () => undefined;
}

// ── Settings window ──────────────────────────────────────────────────────────

function buildSettings(body: HTMLElement): () => void {
  body.classList.add('ox-root');
  const draw = () => {
    const sym = store.chain?.symbol ?? cfg.symbol;
    body.innerHTML = `<div class="ox-form ox-set">
      <label>Risk-free rate % <input data-k="rate" type="number" step="0.05" value="${cfg.ratePct}"></label>
      <label>Dividend yield % for ${esc(sym)} <input data-k="div" type="number" step="0.05" min="0" value="${(divOf(sym) * 100).toFixed(2)}"></label>
      <label>Take profit at % of max <input data-k="tp" type="number" step="5" min="5" max="100" value="${Math.round(cfg.rules.takeProfit * 100)}"></label>
      <label>Manage at DTE <input data-k="dte" type="number" step="1" min="0" value="${cfg.rules.manageDte}"></label>
      <label>Stop at × credit <input data-k="stop" type="number" step="0.25" min="0.5" value="${cfg.rules.stopMultiple}"></label>
      <button class="ox-go" data-act="apply">Apply &amp; reload</button>
      <button data-act="clearhist">Clear stored IV history</button>
    </div>
    <h4 class="ox-h">Data feeds</h4>
    <div class="ox-form ox-set"><label>Feed ${sourceSelect('ox-src')}</label></div>
    <table class="ox-feeds"><thead><tr><th>Feed</th><th>Coverage</th><th>Speed</th><th>Key</th></tr></thead><tbody>
      <tr><td>Cboe</td><td>Stocks, ETFs, SPX / NDX / RUT / XSP</td><td>15-min delayed</td><td>none</td></tr>
      <tr><td>Nasdaq</td><td>Stocks, ETFs</td><td>delayed</td><td>none</td></tr>
      <tr><td>Yahoo</td><td>Stocks, ETFs, indices</td><td>delayed</td><td>none</td></tr>
      <tr><td>Tradier</td><td>Stocks, ETFs, indices</td><td>real-time (brokerage account)</td><td class="ox-k" data-v="tradier">…</td></tr>
      <tr><td>Polygon / Massive</td><td>Stocks, ETFs, indices</td><td>real-time on Options Advanced</td><td class="ox-k" data-v="polygon">…</td></tr>
      <tr><td>Schwab</td><td>Stocks, ETFs, indices</td><td>real-time (Schwab client, free)</td><td class="ox-k" data-v="schwab">…</td></tr>
      <tr><td>tastytrade</td><td>Stocks, ETFs, indices</td><td>real-time (account holder, free)</td><td class="ox-k" data-v="tastytrade">…</td></tr>
      <tr><td>Alpaca</td><td>Stocks, ETFs</td><td>real-time OPRA (Algo Trader Plus), else indicative</td><td class="ox-k" data-v="alpaca">…</td></tr>
    </tbody></table>
    <div class="ox-form ox-set ox-keys">
      <label>Tradier token <input data-key="tradier.token" type="password" autocomplete="off" placeholder="paste to set"></label>
      <label>Tradier account <select data-key="tradier.environment"><option value="live">Live / brokerage (real-time)</option><option value="sandbox">Sandbox (delayed)</option></select></label>
      <label>Polygon API key <input data-key="polygon.apiKey" type="password" autocomplete="off" placeholder="paste to set"></label>
      <label>Alpaca key ID <input data-key="alpaca.keyId" type="password" autocomplete="off" placeholder="paste to set"></label>
      <label>Alpaca secret <input data-key="alpaca.secretKey" type="password" autocomplete="off" placeholder="paste to set"></label>
      <label>Schwab app key <input data-key="schwab.appKey" type="password" autocomplete="off" placeholder="paste to set"></label>
      <label>Schwab app secret <input data-key="schwab.appSecret" type="password" autocomplete="off" placeholder="paste to set"></label>
      <label>Schwab callback URL <input data-key="schwab.callback" data-plain="1" autocomplete="off" placeholder="https://127.0.0.1" style="width:170px"></label>
      <button data-act="schwabauth" title="Opens Schwab's sign-in in your browser (uses the app key typed above)">Sign in to Schwab…</button>
      <label>Schwab redirect URL <input data-key="schwab.authUrl" type="password" autocomplete="off" placeholder="paste https://127.0.0.1/?code=… after signing in"></label>
      <label>tastytrade client secret <input data-key="tastytrade.clientSecret" type="password" autocomplete="off" placeholder="paste to set"></label>
      <label>tastytrade refresh token <input data-key="tastytrade.refreshToken" type="password" autocomplete="off" placeholder="paste to set"></label>
      <button class="ox-go" data-act="savekeys">Save keys</button>
      <button data-act="clearkeys">Remove option-feed keys</button>
      <span class="ox-keymsg"></span>
    </div>
    <div class="ox-note"><b>Schwab:</b> create an app at developer.schwab.com (Market Data product, callback e.g. https://127.0.0.1), paste its key and secret, press <b>Sign in to Schwab…</b>, log in and approve in your browser, then copy the address the browser lands on (it starts with your callback and contains <code>code=</code>) into <b>Schwab redirect URL</b> and save — the next Schwab load finishes the sign-in. Schwab ends the sign-in after 7 days; repeat the browser step then. <b>tastytrade:</b> at my.tastytrade.com → API, create an OAuth application, copy its client secret and generate a personal grant (refresh token).</div>
    <div class="ox-note">Real-time US option quotes are licensed by OPRA, so every real-time feed needs your own account with that vendor; the free feeds are delayed. Keys are stored encrypted by the desktop app / your TradeMax server (the same store as Tools → Connections; Alpaca shares the broker entry there) and are only used from that process — this page never reads them back.</div>
    <h4 class="ox-h">Main chart</h4>
    <div class="ox-form ox-set">
      <label>Option levels on the chart <select data-c="mode"><option value="auto">When the chart shows this underlying or a proxy (ES→SPX, SPY↔SPX…)</option><option value="always">Always (scaled to the chart price)</option><option value="off">Off</option></select></label>
      <label class="ox-chk"><input type="checkbox" data-c="walls"> Call / put walls</label>
      <label class="ox-chk"><input type="checkbox" data-c="flip"> Gamma flip</label>
      <label class="ox-chk"><input type="checkbox" data-c="maxPain"> Max pain</label>
      <label class="ox-chk"><input type="checkbox" data-c="em"> ±1σ expected move</label>
    </div>
    <div class="ox-note ox-chartnote">${esc(chartStatus())}</div>
    <div class="ox-note">The rate and dividend yield feed every IV, Greek and probability (the chain is re-solved on reload). ${Object.keys(cfg.ivHist).length ? `Stored IV history: ${Object.entries(cfg.ivHist).map(([k, v]) => `${esc(k)} ${v.length}d`).join(', ')}.` : ''}</div>`;
  };
  type Vend = { getConfig(): Promise<Record<string, Record<string, unknown> | undefined>>; saveConfig(v: string, p: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> };
  const vend = () => (globalThis as unknown as { trademaxDesktop?: { vendor?: Vend } }).trademaxDesktop?.vendor;
  const showKeys = async () => {
    const v = vend();
    const msg = body.querySelector<HTMLElement>('.ox-keymsg');
    if (!v) {
      for (const td of body.querySelectorAll<HTMLElement>('.ox-k')) td.textContent = 'desktop app / server only';
      if (msg) msg.textContent = 'Keyed feeds run in the desktop app or the TradeMax web server.';
      return;
    }
    try {
      const c = await v.getConfig();
      const has: Record<string, boolean> = { tradier: !!c.tradier?.hasToken, polygon: !!c.polygon?.hasApiKey, alpaca: !!(c.alpaca?.hasKeyId && c.alpaca?.hasSecretKey), schwab: !!(c.schwab?.hasAppKey && c.schwab?.hasAppSecret && (c.schwab?.hasRefreshToken || c.schwab?.hasAuthUrl)), tastytrade: !!(c.tastytrade?.hasClientSecret && c.tastytrade?.hasRefreshToken) };
      for (const td of body.querySelectorAll<HTMLElement>('.ox-k')) td.innerHTML = has[td.dataset.v!] ? '<span class="ox-ok">set ✓</span>' : 'not set';
      const sw = c.schwab;
      const swTd = body.querySelector<HTMLElement>('.ox-k[data-v="schwab"]');
      if (swTd && sw?.hasAppKey && sw?.hasAppSecret) {
        const at = Number(sw.authorizedAt) || 0;
        const left = at ? 7 - (Date.now() - at) / 86_400_000 : 0;
        swTd.innerHTML = sw.hasAuthUrl && !sw.hasRefreshToken ? 'keys set — load a ticker to finish sign-in' : sw.hasRefreshToken && at ? (left > 0 ? `<span class="ox-ok">signed in ✓</span> (${left.toFixed(1)} days left)` : '<span class="ox-bad">sign-in expired — repeat the browser step</span>') : 'keys set — sign in';
      }
      const cb = body.querySelector<HTMLInputElement>('[data-key="schwab.callback"]');
      if (cb && typeof sw?.callback === 'string' && !cb.value) cb.value = sw.callback;
      const env = body.querySelector<HTMLSelectElement>('[data-key="tradier.environment"]');
      const e = c.tradier?.environment;
      if (env && (e === 'sandbox' || e === 'live')) env.value = e;
    } catch {
      /* older build without these vendors */
    }
  };
  body.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    if (el.classList.contains('ox-src')) setSource(el.value as OptionsSource);
    const ck = el.dataset.c as keyof Cfg['chart'] | undefined;
    if (ck) {
      if (ck === 'mode') cfg.chart.mode = el.value as Cfg['chart']['mode'];
      else cfg.chart[ck] = (el as HTMLInputElement).checked;
      saveCfg();
      if (chartApp) chartApp.dirty = true;
      const n = body.querySelector('.ox-chartnote');
      if (n) n.textContent = chartStatus();
    }
  });
  body.addEventListener('click', (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    const v = (k: string) => Number(body.querySelector<HTMLInputElement>(`[data-k="${k}"]`)!.value);
    if (act === 'schwabauth') {
      const key = body.querySelector<HTMLInputElement>('[data-key="schwab.appKey"]')!.value.trim();
      const cb = body.querySelector<HTMLInputElement>('[data-key="schwab.callback"]')!.value.trim() || 'https://127.0.0.1';
      const msg = body.querySelector<HTMLElement>('.ox-keymsg')!;
      if (!key) {
        msg.textContent = 'Type your Schwab app key above first (it is the client_id of the sign-in link).';
        return;
      }
      window.open(`https://api.schwabapi.com/v1/oauth/authorize?client_id=${encodeURIComponent(key)}&redirect_uri=${encodeURIComponent(cb)}`, '_blank', 'noopener');
      msg.textContent = 'After approving, copy the address your browser lands on into "Schwab redirect URL" and press Save keys.';
      return;
    }
    if (act === 'savekeys' || act === 'clearkeys') {
      const vv = vend();
      const msg = body.querySelector<HTMLElement>('.ox-keymsg')!;
      if (!vv) return;
      const patch: Record<string, Record<string, unknown>> = { tradier: {}, polygon: {}, alpaca: {}, schwab: {}, tastytrade: {} };
      for (const el of body.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-key]')) {
        const [vendor, field] = el.dataset.key!.split('.');
        if (act === 'clearkeys') {
          if (el instanceof HTMLInputElement && !el.dataset.plain) patch[vendor][field] = null;
        } else if (el instanceof HTMLSelectElement) patch[vendor][field] = el.value;
        else if (el.value.trim()) patch[vendor][field] = el.value.trim();
      }
      void (async () => {
        const errs: string[] = [];
        for (const [vendor, p] of Object.entries(patch)) {
          if (!Object.keys(p).length) continue;
          const r = await vv.saveConfig(vendor, p).catch((err: unknown) => ({ ok: false, error: String(err) }));
          if (!r.ok) errs.push(`${vendor}: ${r.error ?? 'failed'}`);
        }
        for (const el of body.querySelectorAll<HTMLInputElement>('input[data-key]')) if (!el.dataset.plain) el.value = '';
        msg.textContent = errs.length ? errs.join('; ') : act === 'clearkeys' ? 'Keys removed.' : 'Saved.';
        await showKeys();
      })();
      return;
    }
    if (act === 'apply') {
      const sym = store.chain?.symbol ?? cfg.symbol;
      if (Number.isFinite(v('rate'))) cfg.ratePct = Math.max(-1, Math.min(20, v('rate')));
      if (Number.isFinite(v('div'))) cfg.divPct[sym] = Math.max(0, Math.min(20, v('div')));
      cfg.rules = { takeProfit: Math.max(0.05, Math.min(1, v('tp') / 100)), manageDte: Math.max(0, v('dte')), stopMultiple: Math.max(0.5, v('stop')) };
      saveCfg();
      void load(sym);
      draw();
    } else if (act === 'clearhist') {
      cfg.ivHist = {};
      saveCfg();
      draw();
    }
  });
  const drawAll = () => {
    draw();
    const m = body.querySelector<HTMLSelectElement>('[data-c="mode"]');
    if (m) m.value = cfg.chart.mode;
    for (const k of ['walls', 'flip', 'maxPain', 'em'] as const) {
      const c = body.querySelector<HTMLInputElement>(`[data-c="${k}"]`);
      if (c) c.checked = cfg.chart[k];
    }
    void showKeys();
  };
  drawAll();
  return on(() => {
    syncPickers(body);
    const n = body.querySelector('.ox-chartnote');
    if (n) n.textContent = chartStatus();
  });
}

// ── Main chart levels ───────────────────────────────────────────────────────

let chartApp: OrderflowApp | undefined;
let levelsCache: { at: number; levels: OptionLevels } | undefined;

function currentLevels(): OptionLevels | undefined {
  const c = store.chain;
  if (!c) return undefined;
  if (!levelsCache || levelsCache.at !== c.fetchedAt) levelsCache = { at: c.fetchedAt, levels: optionLevels(c) };
  return levelsCache.levels;
}

function chartMatch(): LevelMatch {
  const c = store.chain;
  if (!c || !chartApp || cfg.chart.mode === 'off') return { mode: 'none' };
  return matchChart(chartApp.feed?.symbol, c, chartApp.lastTrade?.price, cfg.chart.mode === 'always');
}

function chartStatus(): string {
  const c = store.chain;
  if (cfg.chart.mode === 'off') return 'Option levels are off on the main chart.';
  if (!c) return 'Load a chain: its walls, gamma flip, max pain and expected move then appear on the main chart.';
  if (!chartApp) return 'Main chart not available in this window.';
  const m = chartMatch();
  const sym = chartApp.feed?.symbol ?? 'no feed';
  if (m.mode === 'exact') return `Drawing ${c.symbol} levels on the main chart (${sym}).`;
  if (m.mode === 'proxy') return `Drawing ${c.symbol} levels on ${sym}, scaled ×${m.scale.toFixed(4)} by the live price ratio.`;
  return `The main chart shows ${sym}, not ${c.symbol} or a proxy — levels hidden. Open ${c.symbol} on the chart or choose "Always".`;
}

// ── Ribbon / mount ───────────────────────────────────────────────────────────

const RGROUPS: Array<{ cap: string; items: Array<[string, string, string, string]> }> = [
  { cap: 'Market', items: [['opt-chain', '⛓', 'Chain', 'Option chain with Greeks, IV and expected move']] },
  { cap: 'Trade', items: [['opt-builder', '🧩', 'Builder', 'Strategy builder: payoff, POP, EV, Greeks, scenarios'], ['opt-finder', '🎯', 'Finder', 'Scan for high-probability credit trades'], ['opt-positions', '📒', 'Positions', 'Paper positions with management alerts'], ['opt-risk', '🛡', 'Risk desk', 'Portfolio Greeks, VaR / ES, stress tests, scenario matrix, portfolio margin, limits']] },
  { cap: 'Analytics', items: [['opt-vol', '〰', 'Volatility', 'IV rank, term structure, skew, cone, expected moves'], ['opt-flow', '🧲', 'Flow & GEX', 'Dealer gamma, walls, max pain, unusual activity'], ['opt-calc', '🧮', 'Calculator', 'European / American pricing, all Greeks, IV solver']] },
  { cap: 'Strategy library', items: [['opt-pdf', '📚', 'Strategies', 'Strategies from 11 option books: legs, rules, payoff, Greeks, 3-D surfaces, worked examples, GARCH, RBF, Johnson ratios']] },
  { cap: 'Learn', items: [['opt-guide', '📘', 'Playbook', 'Rules professionals use, which strategy when'], ['opt-settings', '⚙', 'Settings', 'Rate, dividends, management rules']] },
];

const RIBBON = `${RGROUPS.map((g) => `<div class="rgroup"><div class="rrow">${g.items.map(([k, ico, label, title]) => `<button class="rbig" data-opt="${k}" title="${esc(title)}"><span>${ico}</span>${esc(label)}</button>`).join('')}</div><div class="rcap">${esc(g.cap)}</div></div>`).join('')}<div class="rgroup"><div class="rrow ox-rsym"><div class="ox-rcol">${assetSelect('ox-rasset')}<input class="ox-rsymin" value="${esc(cfg.symbol)}" maxlength="6" aria-label="Ticker" spellcheck="false" placeholder="Ticker"></div><div class="ox-rcol">${sourceSelect('ox-rsrc')}<button class="ox-go" data-opt="load">⟳ Load</button></div></div><div class="rcap">Asset &amp; data feed</div></div>`;

const CSS = `
.ox-root{display:flex;flex-direction:column;gap:6px;padding:8px;font-size:12px;color:var(--text);min-width:0;overflow:auto}
.ox-root>*{flex-shrink:0}
.ox-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.ox-sym{width:80px;text-transform:uppercase;font-weight:700;letter-spacing:.5px}
.ox-status{flex:1 1 220px;min-width:0;color:var(--muted);font-size:11px}
.ox-go{background:var(--accent);color:#1a1000;border:0;border-radius:4px;padding:4px 12px;font-weight:700;cursor:pointer}
.ox-l,.ox-chk{display:inline-flex;align-items:center;gap:4px;color:var(--muted);font-size:11px}
.ox-chk small{color:var(--muted);opacity:.7}
.ox-cols{display:flex;flex-wrap:wrap;gap:4px 12px;padding:6px;border:1px solid var(--border);border-radius:6px}
.ox-stats{display:flex;flex-wrap:wrap;gap:4px}
.ox-tile{display:flex;flex-direction:column;min-width:74px;padding:4px 8px;border:1px solid var(--border);border-radius:6px;background:rgba(255,255,255,.02)}
.ox-tile small{color:var(--muted);font-size:10px;white-space:nowrap}
.ox-tile b{font-size:13px;font-variant-numeric:tabular-nums;white-space:nowrap}
.ox-exp{display:flex;gap:3px;overflow-x:auto;padding-bottom:2px;scrollbar-width:thin}
.ox-exp button{flex:0 0 auto;display:flex;flex-direction:column;align-items:center;padding:2px 8px;border:1px solid var(--border);border-radius:5px;background:transparent;color:var(--text);font-size:11px;cursor:pointer;line-height:1.2}
.ox-exp button small{color:var(--muted);font-size:9px}
.ox-exp button.mo{border-color:#6b4b2a}
.ox-exp button.on{background:var(--accent);color:#1a1000;border-color:var(--accent)}
.ox-exp button.on small{color:#3a2a00}
.ox-tablewrap{overflow:auto;max-height:62vh;border:1px solid var(--border);border-radius:6px}
.ox-table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;font-size:11px}
.ox-table th{position:sticky;top:0;background:var(--panel);color:var(--muted);font-weight:600;padding:3px 6px;text-align:right;white-space:nowrap;z-index:1;border-bottom:1px solid var(--border)}
.ox-table td{padding:2px 6px;text-align:right;white-space:nowrap;border-bottom:1px solid rgba(255,255,255,.04)}
.ox-table th small{display:block;font-weight:400;font-size:9px}
.ox-chain tr.ox-side th{text-align:center;color:var(--text);letter-spacing:1px}
.ox-chain td.itm{background:rgba(242,183,5,.07)}
.ox-chain tr.ox-em td.ox-k{box-shadow:inset 3px 0 0 rgba(79,195,247,.6)}
.ox-chain td.ox-k{text-align:center;font-weight:700;background:rgba(255,255,255,.04);color:var(--accent)}
.ox-chain tr.ox-atm td{border-top:2px solid var(--accent)}
.ox-q{cursor:pointer}
.ox-ch{width:18px;padding:0 2px!important;text-align:center;font-size:11px;opacity:.55}
td.ox-ch[data-chart]{cursor:pointer}
td.ox-ch[data-chart]:hover{opacity:1;background:rgba(255,193,7,.18)!important}
.ox-q.ox-bid:hover{background:rgba(239,83,80,.3)!important}
.ox-q.ox-ask:hover{background:rgba(38,166,154,.3)!important}
.ox-flash{outline:2px solid var(--accent)}
.ox-empty{padding:14px;color:var(--muted);text-align:center}
.ox-note{color:var(--muted);font-size:10.5px;line-height:1.4}
.ox-warn{color:#ffb74d}
.ox-good{color:#26a69a}
.ox-bad{color:#ef5350}
.ox-form{display:flex;flex-wrap:wrap;align-items:flex-end;gap:6px 10px}
.ox-form label{display:inline-flex;align-items:center;gap:4px;color:var(--muted);font-size:11px}
.ox-form input[type=number]{width:64px}
.ox-kinds{display:flex;flex-wrap:wrap;gap:4px 10px;width:100%}
.ox-use{font-size:11px;color:var(--muted)}
.ox-use b{color:var(--text)}
.ox-legt td{text-align:center}
.ox-legt input{width:64px}
.ox-legt select{max-width:110px}
.ox-legt tr.ox-short td:first-child{box-shadow:inset 3px 0 0 #ef5350}
.ox-legt tr.ox-long td:first-child{box-shadow:inset 3px 0 0 #26a69a}
.ox-addleg{display:flex;flex-wrap:wrap;gap:4px}
.ox-sliders{display:flex;flex-wrap:wrap;gap:4px 16px}
.ox-sliders label{display:inline-flex;align-items:center;gap:6px;color:var(--muted);font-size:11px}
.ox-sliders input{width:160px}
.ox-chartbox{position:relative;height:240px;border:1px solid var(--border);border-radius:6px}
.ox-chartbox.sm{height:190px}
.ox-chartbox.tall{height:380px}
.ox-chartbox canvas{position:absolute;inset:0;width:100%;height:100%}
.ox-hover{font-size:11px;color:var(--muted);min-height:15px}
.ox-key{display:inline-flex;align-items:center;gap:4px;margin-right:10px}
.ox-key i{display:inline-block;width:12px;height:3px;border-radius:2px}
.ox-metrics{display:flex;flex-wrap:wrap;gap:4px}
.ox-scen summary{cursor:pointer;color:var(--muted)}
.ox-heat td{text-align:center;color:#fff}
.ox-ticket{background:rgba(0,0,0,.35);border:1px solid var(--border);border-radius:6px;padding:8px;font-size:11px;white-space:pre-wrap;user-select:text}
.ox-ft tbody tr{cursor:pointer}
.ox-ft tbody tr:hover{background:rgba(242,183,5,.08)}
.ox-two{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.ox-root h4{margin:6px 0 2px;font-size:12px;color:var(--accent)}
.ox-root h4 small{color:var(--muted);font-weight:400}
.ox-sel td{background:rgba(242,183,5,.08)}
.ox-conebar{position:relative;min-width:120px}
.ox-conebar::before{content:'';position:absolute;left:0;right:0;top:50%;height:4px;margin-top:-2px;border-radius:2px;background:linear-gradient(90deg,#26a69a,#f2b705,#ef5350);opacity:.5}
.ox-conebar i,.ox-conebar b{position:absolute;top:50%;width:8px;height:8px;margin:-4px 0 0 -4px;border-radius:50%}
.ox-conebar i{background:#4fc3f7}
.ox-conebar b{background:#fff;border:2px solid var(--accent)}
.ox-pos{border:1px solid var(--border);border-radius:6px;padding:6px 8px;margin-bottom:6px}
.ox-pos.closed{opacity:.6}
.ox-poshead{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px}
.ox-poshead small{color:var(--muted)}
.ox-pnl{margin-left:auto;font-weight:700;font-variant-numeric:tabular-nums}
.ox-posmeta{color:var(--muted);font-size:11px}
.ox-alert{font-size:11px;margin-top:3px;padding:2px 6px;border-radius:4px}
.ox-alert.good{background:rgba(38,166,154,.15);color:#80cbc4}
.ox-alert.warn{background:rgba(255,183,77,.12);color:#ffcc80}
.ox-alert.bad{background:rgba(239,83,80,.15);color:#ef9a9a}
.ox-posbtns{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}
.ox-play{line-height:1.5}
.ox-play ol{padding-left:18px;margin:4px 0}
.ox-play li{margin-bottom:4px}
.ox-spin{display:inline-block;width:10px;height:10px;border:2px solid var(--muted);border-top-color:var(--accent);border-radius:50%;animation:oxspin .8s linear infinite;vertical-align:-1px}
@keyframes oxspin{to{transform:rotate(360deg)}}
.ox-rsym{align-items:center;gap:4px}
.ox-rsymin{width:70px;text-transform:uppercase;font-weight:700}
.ox-rcol{display:flex;flex-direction:column;gap:3px}
.ox-rasset,.ox-rsrc{max-width:190px;font-size:11px}
.ox-asset,.ox-src{max-width:200px;font-size:11px}
.ox-rt{color:#26a69a}
.ox-h{margin:8px 0 2px;font-size:12px}
.ox-feeds{border-collapse:collapse;font-size:11px}
.ox-feeds td,.ox-feeds th{border-bottom:1px solid var(--border);padding:2px 6px;text-align:left}
.ox-ok{color:#26a69a}
.ox-check{border:1px solid var(--border);border-radius:6px;padding:5px 8px;font-size:11px;line-height:1.5}
.ox-check.ok{border-color:rgba(38,166,154,.6)}
.ox-check.bad{border-color:rgba(239,83,80,.8);background:rgba(239,83,80,.08)}
.ox-breach td{color:#ef5350;font-weight:600}
.ox-lim td{padding:2px 8px}
.ox-rd{display:flex;flex-direction:column;gap:6px}
.ox-keymsg{color:var(--muted);font-size:11px}
@media (max-width:760px){
  .ox-two{grid-template-columns:1fr}
  .ox-chartbox{height:210px}
  .ox-chartbox.tall{height:320px}
  .ox-tile{min-width:64px;padding:3px 6px}
  .ox-tablewrap{max-height:55vh}
  .ox-sliders input{width:120px}
}
@media (prefers-reduced-motion:reduce){.ox-spin{animation:none}}`;

/** Map model legs (any strike / expiry) onto the loaded chain and open them in the Builder (src/options/pdfScanner.ts mapToChain). */
function sendPdfLegs(legs: OptLeg[], modelSpot: number): string | undefined {
  const c = store.chain;
  if (!c) return 'Load a ticker in the Option tab first — the legs are mapped onto its listed strikes and expiries.';
  const m = mapToChain(legs, c, modelSpot, Date.now());
  if (!m.legs) return m.error;
  store.legs = m.legs;
  store.legsSym = c.symbol;
  emit();
  openMini('opt-builder');
  return undefined;
}
const pdfCtx = {
  chain: () => store.chain,
  bars: () => store.bars,
  env,
  ivHistory: (sym: string) => (cfg.ivHist[sym] ?? []).map((x) => x[1]),
  sendToBuilder: sendPdfLegs,
  fetchSymbol: async (sym: string) => {
    const s = sym.trim().toUpperCase();
    const [chain, bars] = await Promise.all([fetchUsChain(s, { days: Math.max(cfg.days, 200), r: rate(), q: divOf(s), source: cfg.source }), fetchUsHistory(s, { source: cfg.source }).catch(() => [] as Bar[])]);
    return { chain, bars, ivHist: (cfg.ivHist[s] ?? []).map((x) => x[1]) };
  },
  onChange: (f: () => void) => {
    const off = on(f);
    return () => void off();
  },
};

export function mountOptions(ctx?: { app: OrderflowApp; chart: ChartView }): void {
  if (ctx) {
    chartApp = ctx.app;
    const prev = ctx.chart.extraLines;
    ctx.chart.extraLines = () => {
      const base = prev?.() ?? [];
      const l = currentLevels();
      return l ? [...base, ...levelLines(l, chartMatch(), cfg.chart)] : base;
    };
  }
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const reg = (key: string, title: string, build: (b: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build } }));
  reg('opt-chain', '⛓ Option chain — US stocks, ETFs & indices', buildChain);
  reg('opt-builder', '🧩 Strategy builder — payoff, POP, EV, Greeks', buildBuilder);
  reg('opt-finder', '🎯 Trade finder — high-probability credit trades', buildFinder);
  reg('opt-vol', '〰 Volatility — IV rank, term structure, skew, cone', buildVol);
  reg('opt-flow', '🧲 Flow & GEX — dealer gamma, walls, max pain, unusual activity', buildFlow);
  reg('opt-positions', '📒 Paper option positions', buildPositions);
  reg('opt-risk', '🛡 Option risk desk — Greeks, VaR / ES, stress, margin, limits', buildRisk);
  reg('opt-calc', '🧮 Option calculator — European / American, Greeks, IV', buildCalc);
  reg('opt-guide', '📘 Options playbook', buildPlaybook);
  reg('opt-settings', '⚙ Option settings', buildSettings);
  reg('opt-pdf', '📚 Strategy library — strategies, scanner, trade plans, charts, 3-D surfaces, models', (b) => buildPdfLab(b, pdfCtx));
  const pane = document.querySelector<HTMLElement>('[data-rpane="option"]');
  if (!pane) return;
  pane.innerHTML = RIBBON;
  const rin = pane.querySelector<HTMLInputElement>('.ox-rsymin');
  rin?.addEventListener('input', () => (rin.value = rin.value.toUpperCase().replace(/[^A-Z.]/g, '')));
  rin?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      void load(rin.value);
      openMini('opt-chain');
    }
  });
  on(() => {
    if (rin && document.activeElement !== rin) rin.value = cfg.symbol;
    syncPickers(pane);
  });
  pane.querySelector<HTMLSelectElement>('.ox-rasset')?.addEventListener('change', (e) => {
    void load((e.target as HTMLSelectElement).value);
    openMini('opt-chain');
  });
  pane.querySelector<HTMLSelectElement>('.ox-rsrc')?.addEventListener('change', (e) => setSource((e.target as HTMLSelectElement).value as OptionsSource));
  pane.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-opt]');
    if (!b) return;
    const k = b.dataset.opt!;
    if (k === 'load') {
      void load(rin?.value || cfg.symbol);
      openMini('opt-chain');
      return;
    }
    openMini(k);
  });
}
