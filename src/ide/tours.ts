/**
 * App tours: animated, guided walk-throughs of TradeMax itself. A glass backdrop dims the app and a rounded, glowing
 * spotlight glides from control to control (opening the ribbon tab, side-panel tab or ⋯ More menu that holds it),
 * with a glass card beside it: title, a sentence or two, progress, Back / Next / Skip and ← → Esc. Steps whose
 * control is missing (admin-only items, modules not loaded) are skipped. Honours prefers-reduced-motion.
 *
 * APP_TOUR is the quick tour of the whole app (Home → App tour, and offered once on first run via offerTourOnce);
 * the other TOURS are topic tours listed in IDE → App tour. COIN_TOUR walks the Coin ribbon (Coin → Tour, offered once
 * on the first Coin visit via offerCoinTourOnce). Progress is remembered in localStorage.
 * Styles live here (injected <style id="tour-style">), not in glass.css.
 */
export interface TourStep {
  /** CSS selector(s) of the control to spotlight; the first one found wins. None: a centred card. */
  sel?: string | string[];
  title: string;
  text: string;
  /** Wait for the user to click the control before moving on. */
  tryIt?: boolean;
  /** Ribbon tab (data-rtab) to open first, e.g. for a control that sits in that tab's ⋯ More menu. */
  tab?: string;
  /**
   * Fallback: a ribbon group (.rgroup) whose caption (.rcap) starts with this text, in the step's tab pane. For groups
   * added by modules that may not be loaded: the step is skipped when no such group exists.
   */
  cap?: string;
  /** Runs before the control is looked up (e.g. opens the mini window that holds it). */
  before?: () => void;
  /** The control itself (generated tab tours hold the live element instead of a selector). */
  el?: () => HTMLElement | null;
  /** A short list shown under the text: [name, what it does]. */
  list?: [string, string][];
  /** Kind badge beside the title (Button, Dropdown, Switch …). */
  kind?: string;
  /** Section number: steps of one ribbon group share it, so "Skip section" can jump past them. */
  group?: number;
}
export interface Tour {
  id: string;
  title: string;
  desc: string;
  steps: TourStep[];
}
export interface TourOptions {
  /** Shows a "More tours" button on the last step. */
  onMore?: () => void;
  /** Shows a "Next tab" button on the last step. */
  onNext?: { label: string; run: () => void };
}

/** The quick tour of the whole app. */
export const APP_TOUR: Tour = {
  id: 'welcome',
  title: 'Quick tour',
  desc: 'A one-minute look at the main areas of TradeMax.',
  steps: [
    { title: 'Welcome to TradeMax', text: 'A one-minute look around. Use → and ← or the buttons below; Esc ends the tour.' },
    { sel: '.rtabs', tab: 'home', title: 'Ribbon tabs', text: 'Every tool lives in these tabs: Home, Chart, Trade, Stats, Tools and more. Double-click a tab to fold the ribbon.' },
    { sel: ['#cxBtn', '#feed'], tab: 'home', title: 'Connect a feed', text: 'Pick where prices come from (exchange, broker or file) and start streaming.' },
    { sel: '.rpane[data-rpane="chartR"]', tab: 'chartR', title: 'Chart tab', text: 'Chart type, timeframe and display options for the chart below.' },
    { sel: ['#charts', '#chart'], title: 'The chart', text: 'Candles with order flow on top. Scroll to zoom, drag to pan.' },
    { sel: '.domPanel', title: 'DOM', text: 'Live depth of market: the resting orders at each price. 3D surface shows how depth changed over time.' },
    { sel: '.side .tabs', title: 'Side panels', text: 'Strategy signals, order ticket, alerts, journal, backtest and more, one tab each.' },
    { sel: '.rpane[data-rpane="tradeR"]', tab: 'tradeR', title: 'Trade tab', text: 'Orders, positions and accounts. Try ideas on paper first.' },
    { sel: '#stOpenBtn', tab: 'stats', title: 'Stats desk', text: 'The no-chart desk: who is positioned, who is trading, toxicity and regime in one view.' },
    { sel: '#fgBtn', tab: 'stats', title: 'Flow Globe', text: 'A live 3D globe of where orders trade right now: whales, liquidations and market sessions.' },
    { sel: '.rpane[data-rpane="toolsR"]', tab: 'toolsR', title: 'Tools tab', text: 'Notifications, network checks, risk and other utilities.' },
    { sel: '#vendorConnections', title: 'Tools → Connections', text: 'Add your own data vendors and broker accounts here, then choose them in Home → Connect.' },
    { sel: ['.domPanel .mini-popbtn', '.mini-popbtn', '.mini-hpop'], title: 'Mini windows', text: '⧉ opens a panel in its own mini window. Drag any popup by its header to move it.' },
    { sel: '#tabTourBtn', title: 'A tour for every tab', text: 'Open any ribbon tab and press 🧭 Tour this tab: it walks through every group, button and field there.' },
    { sel: '.rtab[data-rtab="help"]', title: 'Help', text: 'Shortcuts, lessons and docs. Replay this tour any time from Home → App tour.' },
    { title: 'You’re set', text: 'That’s the tour. Connect a feed and start exploring.' },
  ],
};

const openMini = (key: string) => () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));

/** The Coin tab: every ribbon group, then the scanner window. Groups of modules that are not loaded are skipped. */
export const COIN_TOUR: Tour = {
  id: 'coin',
  title: 'Coin tab tour',
  desc: 'The meme-coin desk: scanner, safety checks, analysis, paper and real trading.',
  steps: [
    { title: 'The Coin tab', text: 'A quick look at the meme-coin desk. → and ← step, Esc ends. Scores are screens, not financial advice.' },
    { sel: '#cnrFind', cap: 'Find', tab: 'coin', title: 'Find', text: 'Scanner, Trending, New pairs and your Watchlist: DEX tokens on every chain, ranked and safety-checked.' },
    { sel: '#cnrSafety', cap: 'Safety', tab: 'coin', title: 'Safety', text: 'Token check, Sell test, Explorer and Deployer checks, Launch check and Scam autopsy: is it safe to touch?' },
    { sel: '#cnrAnalysis', cap: 'Analysis', tab: 'coin', title: 'Analysis', text: 'Pump analysis, Exit planner, LP monitor, Market, Compare, the live meme-coin Globe / Map, and the Radar: early pumps from live swap flow, P(≥2×) predictions and their out-of-sample accuracy. Estimates, not certainties.' },
    { sel: '#cnrTrade', cap: 'Trade & wallet', tab: 'coin', title: 'Trade & wallet', text: 'Connect a Wallet, Trade, run the auto Pipeline (find → safety → analysis → trade → monitor; dry run and paper by default), set Auto rules and limits, Auto entry, the optional Hot wallet, and the Paper wallet to practise.' },
    { sel: '#cnrTrack', cap: 'Track', tab: 'coin', title: 'Track', text: 'Journal with live P/L, Whale tracker, Alerts and the Trade log.' },
    { sel: '#cnrMore', cap: 'More', tab: 'coin', title: 'More', text: 'Calculator, Recover funds, BTC lookup, Settings and this Tour.' },
    {
      sel: '.mini-win[data-key="coin-scanner"] .cn-results',
      before: openMini('coin-scanner'),
      title: 'Scanner results',
      text: 'The table ranks tokens; badges give the safety verdict; the two lists pick short-term and longer-hold candidates.',
    },
    { title: 'You’re set', text: 'Start with Scanner and check every token before you trade. Replay any time from Coin → Tour.' },
  ],
};

/** Topic tours (IDE → App tour), the quick tour first. */
export const TOURS: Tour[] = [
  APP_TOUR,
  COIN_TOUR,
  {
    id: 'start',
    title: 'Getting started: data on the chart',
    desc: 'Pick a feed, a symbol and a timeframe, then start streaming.',
    steps: [
      { sel: '.rtab[data-rtab="home"]', title: 'The ribbon', text: 'Everything in TradeMax lives in these ribbon tabs. Home holds the market controls. Double-click a tab to collapse the ribbon.', tryIt: true },
      { sel: '#feed', title: 'Feed', text: 'Choose where the data comes from: crypto exchanges, Deriv (forex and synthetic indices), Bitfinex, OKX, files, bridges … Every other tab (News, TradMax, IDE) follows the active feed.' },
      { sel: '#symbol', title: 'Symbol', text: 'Type to search the feed’s symbols (e.g. BTCUSDT, frxEURUSD, BOOM1000). The list is loaded live from the feed.' },
      { sel: '#tf', title: 'Timeframe', text: 'Bar size: from seconds to days. Indicators, strategies and scripts recompute on change.' },
      { sel: '#start', title: 'Start', text: 'Connects and streams trades. History is backfilled first, then the last bar updates live.', tryIt: true },
      { sel: '#stop', title: 'Stop', text: 'Disconnects the feed. Your chart, drawings and settings stay.' },
    ],
  },
  {
    id: 'orderflow',
    title: 'Reading order flow on the chart',
    desc: 'Heatmap, volume nodes, CVD, VWAP and large prints.',
    steps: [
      { sel: '#heatmap', title: 'Liquidity heatmap', text: 'Resting limit orders from the order book drawn behind the candles: bright = large size waiting at that price.', tryIt: true },
      { sel: '#nodes', title: 'Volume nodes', text: 'Prices where most volume traded (high-volume nodes act as magnets, low-volume nodes as fast zones).' },
      { sel: '#cvd', title: 'CVD', text: 'Cumulative volume delta: aggressive buying minus selling. Divergence between price and CVD is a classic warning.' },
      { sel: '#vwap', title: 'VWAP', text: 'Volume-weighted average price of the session — the institutional reference line.' },
      { sel: '#prints', title: 'Large prints', text: 'Marks unusually large trades as they print.' },
    ],
  },
  {
    id: 'side',
    title: 'The side panel: trade, alerts, journal, backtest',
    desc: 'The tools next to the chart.',
    steps: [
      { sel: '.tab[data-tab="tradeTab"]', title: 'Trade', text: 'Order ticket with ATM templates (stop, targets, break-even, trailing). Paper and connected accounts.', tryIt: true },
      { sel: '.tab[data-tab="alertsTab"]', title: 'Alerts', text: 'Price, indicator and order-flow alerts with sound, desktop notification or webhook.', tryIt: true },
      { sel: '.tab[data-tab="journalTab"]', title: 'Journal', text: 'Every trade with grades and notes; export for review.' },
      { sel: '.tab[data-tab="backtestTab"]', title: 'Backtest', text: 'Quick backtest of the active strategy on the chart, with Monte Carlo and walk-forward.' },
      { sel: '.tab[data-tab="scannerTab"]', title: 'Scanner', text: 'Scans many symbols for setups.' },
      { sel: '.tab[data-tab="calendarTab"]', title: 'Calendar', text: 'Economic calendar with the strategy news blackout.' },
      { sel: '.tab[data-tab="lessonsTab"]', title: 'Learn', text: 'Trading lessons (concepts). For coding lessons use IDE → Learn; for app tours, this list.' },
    ],
  },
  {
    id: 'report',
    title: 'Report: backtests across markets',
    desc: 'Run any strategy over many markets and dates with an account.',
    steps: [
      { sel: '.rtab[data-rtab="report"]', title: 'Report tab', text: 'Multi-market backtests with account results, KPIs, comparisons and drill-down.', tryIt: true },
      { sel: '#rpOpen', title: 'Open the report', text: 'Pick strategies, markets, dates, risk and costs; results stay comparable side by side.', tryIt: true },
      { sel: '#rpTop5', title: 'Top 5 tools and assets', text: 'Tests every tool on every market you chose, ranks the best five with their best asset, and checks each pick on time it has not seen.' },
    ],
  },
  {
    id: 'tradmax',
    title: 'TradMax: TradeMax’s own strategies',
    desc: 'Strategies by trading style with rule checkers and honest results.',
    steps: [
      { sel: '.rtab[data-rtab="tradmax"]', title: 'TradMax tab', text: 'Strategies invented for TradeMax, grouped by style (scalping, day, swing, position, trend, range, news, algorithmic).', tryIt: true },
      { sel: '#tmLabBtn', title: 'The lab', text: 'Settings, scanner, performance and the rule checker for every strategy, with their research verdict (edge / weak / none).' },
      { sel: '#tmChartBtn', title: 'On chart', text: 'Draws the selected strategy’s signals, stops and targets on the chart.' },
    ],
  },
  {
    id: 'news',
    title: 'News: the impact desk',
    desc: 'Releases, measured reactions, traps and forecasts for your asset.',
    steps: [
      { sel: '.rtab[data-rtab="news"]', title: 'News tab', text: 'Economic releases measured on the asset’s 1-minute candles: moves in normal-move units, traps, decay, event study, forecasts.', tryIt: true },
      { sel: '#nwDashBtn', title: 'Dashboard', text: 'The full desk: pick the asset from the active feed, a date range and your time zone; every chart is clickable and drills down.', tryIt: true },
      { sel: '#nwZonesBtn', title: 'News zones', text: 'Release lines, caution windows, countdowns and measured reactions right on the chart.' },
    ],
  },
  {
    id: 'ide',
    title: 'IDE: write your own indicators and strategies',
    desc: 'Code, test, debug and put scripts on the chart.',
    steps: [
      { sel: '.rtab[data-rtab="ide"]', title: 'IDE tab', text: 'Write indicators and strategies in TMScript (Pine-like), JavaScript, or paste Pine Script.', tryIt: true },
      { sel: '#ideOpenBtn', title: 'Editor', text: 'Opens the IDE: editor with autocomplete and live error checking, Tester, Debugger, Console, Settings, Scanner, and the Kumo AI assistant.', tryIt: true },
      { sel: '#ideLearnBtn', title: 'Learn', text: '16 coding lessons from your first plot to strategies, debugging and Pine import — each with a task that is checked when you run it.' },
    ],
  },
  {
    id: 'workspace',
    title: 'Workspaces, layout and snapshots',
    desc: 'Save your setup, change the layout, share a picture.',
    steps: [
      { sel: '#wsSave', title: 'Save workspace', text: 'Stores feed, symbol, timeframe, indicators and panels under a name.' },
      { sel: '#wsLoad', title: 'Load workspace', text: 'Brings a saved setup back in one click.' },
      { sel: '#snapshot', title: 'Snapshot', text: 'Saves a picture of the chart.' },
      { sel: '#layout', title: 'Layout', text: 'One or several charts side by side.' },
      { sel: '#toggleSide', title: 'Side panel', text: 'Show or hide the side panel for a bigger chart.' },
      { sel: '#fullscreen', title: 'Full screen', text: 'Chart only, full screen.' },
    ],
  },
  {
    id: 'help',
    title: 'Help and keyboard shortcuts',
    desc: 'Where to find every shortcut.',
    steps: [
      { sel: '.rtab[data-rtab="help"]', title: 'Help tab', text: 'About, keyboard shortcuts and documentation.', tryIt: true },
      { sel: '#helpKeys', title: 'Shortcuts', text: 'Every keyboard shortcut in one list.' },
    ],
  },
];

const KEY = 'trademax.ide.tours.v1';
const OFFER_KEY = 'trademax.tour.offered.v1';
export function toursDone(): string[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}
function markDone(id: string) {
  try {
    localStorage.setItem(KEY, JSON.stringify([...new Set([...toursDone(), id])]));
  } catch {
    /* storage unavailable */
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const sels = (s: TourStep) => (s.sel === undefined ? [] : Array.isArray(s.sel) ? s.sel : [s.sel]);
/** True when a ribbon caption matches a step's `cap` (case-insensitive prefix, so "Trade · armed" matches "Trade"). */
export const capMatches = (caption: string | null | undefined, cap: string) => (caption ?? '').trim().toLowerCase().startsWith(cap.trim().toLowerCase());
/** Steps that point at a control (anything but a centred card). */
const targeted = (s: TourStep) => s.sel !== undefined || s.cap !== undefined || s.el !== undefined;
const visible = (el: Element | null | undefined): el is HTMLElement => {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};
/** First matching element (visible one preferred) of the step's selectors. */
function find(s: TourStep): HTMLElement | null {
  if (s.el) {
    const e = s.el();
    return e?.isConnected ? e : null;
  }
  let any: HTMLElement | null = null;
  for (const q of sels(s)) {
    let els: HTMLElement[] = [];
    try {
      els = [...document.querySelectorAll<HTMLElement>(q)];
    } catch {
      continue;
    }
    const v = els.find(visible);
    if (v) return v;
    any ??= els[0] ?? null;
  }
  if (any || !s.cap) return any;
  // Fallback: the ribbon group with that caption (in the step's tab pane first, then anywhere, e.g. a ⋯ More menu).
  const cap = s.cap;
  const scope = (s.tab && document.querySelector(`.rpane[data-rpane="${s.tab}"]`)) || document;
  const groups = [...scope.querySelectorAll<HTMLElement>('.rgroup'), ...document.querySelectorAll<HTMLElement>('.rfit-menu .rgroup')];
  const hits = groups.filter((g) => capMatches(g.querySelector(':scope > .rcap')?.textContent, cap));
  return hits.find(visible) ?? hits[0] ?? null;
}
const clickRibbonTab = (id: string) => {
  const t = document.querySelector<HTMLElement>(`.rtab[data-rtab="${id}"]`);
  if (t && !t.classList.contains('active')) t.click();
};

/** Makes an element reachable: opens its ribbon tab, side-panel tab or ⋯ More menu. Returns an undo for the menu. */
function reveal(el: HTMLElement, s: TourStep): () => void {
  document.getElementById('ribbon')?.classList.remove('collapsed');
  const menu = el.closest<HTMLElement>('.rfit-menu');
  let pane = el.closest<HTMLElement>('.rpane');
  if (!pane && s.tab) pane = document.querySelector<HTMLElement>(`.rpane[data-rpane="${s.tab}"]`);
  if (!pane && menu) pane = document.querySelectorAll<HTMLElement>('.rpane')[[...document.querySelectorAll('.rfit-menu')].indexOf(menu)] ?? null;
  if (s.tab) clickRibbonTab(s.tab);
  else if (pane?.hidden && pane.dataset.rpane) clickRibbonTab(pane.dataset.rpane);
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (p.id && p.hidden) document.querySelector<HTMLElement>(`.tab[data-tab="${p.id}"]`)?.click();
  }
  let undo = () => {};
  if (menu?.hidden && pane) {
    const btn = pane.querySelector<HTMLElement>('.rfit-btn');
    btn?.click();
    undo = () => {
      if (!menu.hidden) btn?.click();
    };
  }
  try {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
  } catch {
    /* old engines */
  }
  return undo;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
const PAD = 6;
const GLIDE_MS = 460;
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const lerp = (a: Box, b: Box, t: number): Box => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, w: a.w + (b.w - a.w) * t, h: a.h + (b.h - a.h) * t });
const same = (a: Box, b: Box) => Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.w - b.w) < 1 && Math.abs(a.h - b.h) < 1;
/** The spotlight box of an element (padded, clipped to the window), or a zero box in the middle for centred steps. */
function boxOf(el: HTMLElement | null): Box {
  const W = innerWidth;
  const H = innerHeight;
  if (!visible(el)) return { x: W / 2, y: H / 2.4, w: 0, h: 0 };
  const r = el.getBoundingClientRect();
  const x0 = Math.max(2, r.left - PAD);
  const y0 = Math.max(2, r.top - PAD);
  const x1 = Math.min(W - 2, r.right + PAD);
  const y1 = Math.min(H - 2, r.bottom + PAD);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}
/** SVG path of a rounded rectangle. */
function rrect(b: Box, rad: number): string {
  const r = Math.max(0, Math.min(rad, b.w / 2, b.h / 2));
  const { x, y, w, h } = b;
  return `M${x + r},${y}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${y + r}V${y + h - r}A${r},${r} 0 0 1 ${x + w - r},${y + h}H${x + r}A${r},${r} 0 0 1 ${x},${y + h - r}V${y + r}A${r},${r} 0 0 1 ${x + r},${y}Z`;
}

function ensureStyle(): void {
  if (document.getElementById('tour-style')) return;
  const st = document.createElement('style');
  st.id = 'tour-style';
  st.textContent = STYLE;
  document.head.append(st);
}

let active: { stop: () => void } | undefined;
/** True while a tour runs. */
export const tourRunning = () => !!active;

/** Runs a tour; `onEnd` gets true when every step was seen. */
export function runTour(tour: Tour, onEnd?: (finished: boolean) => void, opts: TourOptions = {}): void {
  active?.stop();
  ensureStyle();
  // Steps whose control does not exist at all (admin-only, module not loaded) are left out up front; a control
  // that exists but cannot be shown is skipped when reached.
  const steps = tour.steps.filter((s) => !targeted(s) || s.before || find(s));
  if (!steps.length) return onEnd?.(false);
  const restore = !steps.some((s) => s.tryIt);
  const startRibbon = document.querySelector<HTMLElement>('.rtab.active')?.dataset.rtab;
  const startSide = document.querySelector<HTMLElement>('.side .tab.active')?.dataset.tab;
  const focusBack = document.activeElement as HTMLElement | null;

  const root = document.createElement('div');
  root.className = 'tt-root';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', tour.title);
  root.innerHTML =
    '<div class="tt-glass"></div><div class="tt-block"></div><div class="tt-block"></div><div class="tt-block"></div><div class="tt-block"></div><div class="tt-block tt-hole"></div>' +
    '<div class="tt-spot"></div><div class="tt-card" tabindex="-1"></div><div class="tt-live" aria-live="polite"></div>';
  document.body.append(root);
  const glass = root.querySelector<HTMLElement>('.tt-glass')!;
  const blocks = [...root.querySelectorAll<HTMLElement>('.tt-block')];
  const spot = root.querySelector<HTMLElement>('.tt-spot')!;
  const card = root.querySelector<HTMLElement>('.tt-card')!;
  const live = root.querySelector<HTMLElement>('.tt-live')!;

  let k = 0;
  let dir = 1;
  let token = 0;
  let ended = false;
  let target: HTMLElement | null = null;
  let cur: Box | undefined;
  let to: Box = boxOf(null);
  let raf = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let undoReveal = () => {};
  let unlisten = () => {};
  let barW = 0;

  /** Draws the backdrop hole, the click blockers and the glowing ring for box `b`. */
  const draw = (b: Box) => {
    const W = innerWidth;
    const H = innerHeight;
    const hole = b.w >= 1 && b.h >= 1;
    const rad = Math.min(12, b.h / 2);
    glass.style.clipPath = `path(evenodd, 'M0,0H${W}V${H}H0Z${hole ? rrect(b, rad) : ''}')`;
    const set = (el: HTMLElement, x: number, y: number, w: number, h: number) => Object.assign(el.style, { left: `${x}px`, top: `${y}px`, width: `${Math.max(0, w)}px`, height: `${Math.max(0, h)}px` });
    set(blocks[0], 0, 0, W, b.y);
    set(blocks[1], 0, b.y, b.x, b.h);
    set(blocks[2], b.x + b.w, b.y, W - b.x - b.w, b.h);
    set(blocks[3], 0, b.y + b.h, W, H - b.y - b.h);
    set(blocks[4], b.x, b.y, b.w, b.h);
    set(spot, b.x, b.y, b.w, b.h);
    spot.style.borderRadius = `${rad}px`;
    spot.classList.toggle('tt-off', !hole || b.w < 8);
  };
  /** Moves the spotlight to `b`, gliding unless reduced motion or `snap`. */
  const moveTo = (b: Box, snap = false) => {
    to = b;
    cancelAnimationFrame(raf);
    raf = 0;
    if (snap || !cur || reducedMotion()) {
      cur = b;
      draw(b);
      return;
    }
    const from = cur;
    const t0 = performance.now();
    const frame = (now: number) => {
      const p = Math.min(1, (now - t0) / GLIDE_MS);
      cur = lerp(from, b, ease(p));
      draw(cur);
      raf = p < 1 ? requestAnimationFrame(frame) : 0;
    };
    raf = requestAnimationFrame(frame);
  };
  /** Puts the card beside the (final) spotlight box: below, above, right, left, else centred. */
  const placeCard = (glide: boolean) => {
    const W = innerWidth;
    const H = innerHeight;
    const cw = card.offsetWidth || 340;
    const ch = card.offsetHeight || 180;
    const g = 14;
    const b = to;
    let x: number;
    let y: number;
    const clampX = (v: number) => Math.max(12, Math.min(W - cw - 12, v));
    const clampY = (v: number) => Math.max(12, Math.min(H - ch - 12, v));
    if (b.w < 1) {
      x = (W - cw) / 2;
      y = Math.max(12, (H - ch) / 2.4);
    } else if (b.y + b.h + g + ch <= H - 8) {
      x = clampX(b.x + b.w / 2 - cw / 2);
      y = b.y + b.h + g;
    } else if (b.y - g - ch >= 8) {
      x = clampX(b.x + b.w / 2 - cw / 2);
      y = b.y - g - ch;
    } else if (b.x + b.w + g + cw <= W - 8) {
      x = b.x + b.w + g;
      y = clampY(b.y + b.h / 2 - ch / 2);
    } else if (b.x - g - cw >= 8) {
      x = b.x - g - cw;
      y = clampY(b.y + b.h / 2 - ch / 2);
    } else {
      // The target fills the window (e.g. the chart): float the card inside it, bottom right.
      x = W - cw - 24;
      y = H - ch - 24;
    }
    card.classList.toggle('tt-glide', glide && !reducedMotion());
    card.style.left = `${Math.round(x)}px`;
    card.style.top = `${Math.round(y)}px`;
  };

  /** First step of the next section (-1 when the current step has none or it is the last section). */
  const nextSection = () => {
    const g = steps[k]?.group;
    if (g === undefined) return -1;
    for (let j = k + 1; j < steps.length; j++) if (steps[j].group !== g) return j;
    return -1;
  };
  const render = () => {
    const s = steps[k];
    const last = k === steps.length - 1;
    const pct = ((k + 1) / steps.length) * 100;
    const dots =
      steps.length <= 18 ? `<div class="tt-dots">${steps.map((_, i) => `<button data-j="${i}" class="${i === k ? 'on' : i < k ? 'done' : ''}" aria-label="Step ${i + 1}"></button>`).join('')}</div>` : '';
    const check = last && !targeted(s) ? '<svg class="tt-check" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="23"/><path d="M15 27l7 7 15-16"/></svg>' : '';
    card.innerHTML =
      `${check}<div class="tt-top"><span class="tt-kicker">${esc(tour.title)}</span><span class="tt-count">${k + 1} / ${steps.length}</span></div>` +
      `<h4>${esc(s.title)}${s.kind ? `<span class="tt-kind">${esc(s.kind)}</span>` : ''}</h4><p>${esc(s.text)}</p>` +
      (s.list?.length ? `<ul class="tt-list">${s.list.map(([n, d]) => `<li><b>${esc(n)}</b>${d ? ` — ${esc(d)}` : ''}</li>`).join('')}</ul>` : '') +
      `${s.tryIt && visible(target) ? '<p class="tt-try">Try it: click the highlighted control.</p>' : ''}` +
      `<div class="tt-bar"><i style="width:${barW}%"></i></div>${dots}` +
      `<div class="tt-btns">${last ? '' : '<button data-t="skip" class="tt-ghost">End</button>'}${nextSection() > 0 ? '<button data-t="skipg" class="tt-ghost" title="Jump to the next group">Skip section ⏭</button>' : ''}<span></span>${opts.onMore && last ? '<button data-t="more">More tours</button>' : ''}${opts.onNext && last ? `<button data-t="nexttab">${esc(opts.onNext.label)}</button>` : ''}${k ? '<button data-t="back">Back</button>' : ''}<button data-t="next" class="tt-go">${last ? 'Done' : 'Next'}</button></div>`;
    card.classList.remove('tt-in');
    void card.offsetWidth;
    card.classList.add('tt-in');
    const bar = card.querySelector<HTMLElement>('.tt-bar i')!;
    requestAnimationFrame(() => (bar.style.width = `${pct}%`));
    barW = pct;
    live.textContent = `${s.title}. ${s.text}`;
  };

  const show = () => {
    const my = ++token;
    unlisten();
    unlisten = () => {};
    undoReveal();
    undoReveal = () => {};
    clearTimeout(timer);
    const s = steps[k];
    try {
      s.before?.();
    } catch {
      /* module not loaded */
    }
    target = targeted(s) ? find(s) : null;
    if (target) undoReveal = reveal(target, s);
    else if (s.tab) clickRibbonTab(s.tab);
    // Wait for the tab switch / render / scroll, then look again (some panes render on open).
    timer = setTimeout(
      () => {
        if (ended || my !== token) return;
        target = targeted(s) ? find(s) : null;
        if (targeted(s) && !visible(target)) {
          // Cannot be shown here: skip it in the direction of travel.
          const n = k + dir;
          if (n >= steps.length) return end(true);
          if (n < 0) {
            dir = 1;
            return go(1);
          }
          k = n;
          return show();
        }
        render();
        moveTo(boxOf(target));
        placeCard(true);
        card.focus({ preventScroll: true });
        blocks[4].style.pointerEvents = s.tryIt ? 'none' : 'auto';
        if (target && s.tryIt) {
          const el = target;
          const h = () => setTimeout(() => go(1), 250);
          el.addEventListener('click', h, { once: true });
          unlisten = () => el.removeEventListener('click', h);
        }
      },
      s.before ? 280 : targeted(s) || s.tab ? 160 : 0,
    );
  };
  const go = (d: number) => {
    if (ended) return;
    const n = k + d;
    if (n >= steps.length) return end(true);
    if (n < 0) return;
    dir = d >= 0 ? 1 : -1;
    k = n;
    show();
  };
  const jump = (i: number) => {
    if (ended || i === k || i < 0 || i >= steps.length) return;
    dir = i > k ? 1 : -1;
    k = i;
    show();
  };
  const end = (finished: boolean) => {
    if (ended) return;
    ended = true;
    token++;
    clearTimeout(timer);
    clearInterval(watch);
    cancelAnimationFrame(raf);
    unlisten();
    undoReveal();
    removeEventListener('resize', onResize);
    removeEventListener('scroll', onScroll, true);
    removeEventListener('keydown', key, true);
    active = undefined;
    if (restore) {
      if (startRibbon) clickRibbonTab(startRibbon);
      if (startSide) {
        const t = document.querySelector<HTMLElement>(`.side .tab[data-tab="${startSide}"]`);
        if (t && !t.classList.contains('active')) t.click();
      }
    }
    if (finished) markDone(tour.id);
    const done = () => root.remove();
    if (reducedMotion()) done();
    else {
      root.classList.add('tt-out');
      setTimeout(done, 240);
    }
    try {
      focusBack?.focus?.({ preventScroll: true });
    } catch {
      /* element gone */
    }
    onEnd?.(finished);
  };

  /** Modules re-render their controls: when the spotlit element went away, look the step's control up again. */
  const refind = () => {
    const s = steps[k];
    if (targeted(s) && !visible(target)) {
      const t = find(s);
      if (visible(t)) target = t;
    }
    return target;
  };
  const onResize = () => {
    if (ended) return;
    refind();
    moveTo(boxOf(target), true);
    placeCard(false);
  };
  const onScroll = (e: Event) => {
    if (ended || (e.target instanceof Node && root.contains(e.target))) return;
    if (targeted(steps[k]) && !visible(refind())) return;
    const b = boxOf(target);
    if (!raf && !same(b, to)) {
      moveTo(b, true);
      placeCard(false);
    }
  };
  // Layout shifts (a pane that renders late, smooth scrolling): follow the target.
  const watch = setInterval(() => {
    if (ended || raf || !target || !visible(refind())) return;
    const b = boxOf(target);
    if (!same(b, to)) {
      moveTo(b);
      placeCard(true);
    }
  }, 300);
  const key = (e: KeyboardEvent) => {
    const typing = e.target instanceof HTMLElement && !root.contains(e.target) && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
    if (e.key === 'Escape') end(false);
    else if (typing) return;
    else if (e.key === 'ArrowRight' || (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement))) go(1);
    else if (e.key === 'ArrowLeft') go(-1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  card.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('button');
    if (!b) return;
    if (b.dataset.j !== undefined) return jump(Number(b.dataset.j));
    const a = b.dataset.t;
    if (a === 'next') go(1);
    else if (a === 'back') go(-1);
    else if (a === 'skip') end(false);
    else if (a === 'skipg') {
      const j = nextSection();
      if (j > 0) jump(j);
    } else if (a === 'nexttab') {
      end(true);
      opts.onNext?.run();
    }
    else if (a === 'more') {
      end(true);
      opts.onMore?.();
    }
  });
  // A click on the dimmed app nudges the card instead of doing anything.
  root.addEventListener('pointerdown', (e) => {
    if (!(e.target as HTMLElement).classList.contains('tt-block')) return;
    card.classList.remove('tt-nudge');
    void card.offsetWidth;
    card.classList.add('tt-nudge');
  });
  addEventListener('resize', onResize);
  addEventListener('scroll', onScroll, true);
  addEventListener('keydown', key, true);
  active = { stop: () => end(false) };
  cur = boxOf(null);
  draw(cur);
  show();
}

/** Starts the quick tour of the app. */
export function runAppTour(onEnd?: (finished: boolean) => void, opts?: TourOptions): void {
  runTour(APP_TOUR, onEnd, opts);
}

/**
 * First run: once the app has booted, offers the quick tour in a small glass card (once per install, remembered in
 * localStorage; never when the tour was already done).
 */
export function offerTourOnce(start: () => void = () => runAppTour()): void {
  try {
    if (localStorage.getItem(OFFER_KEY) || toursDone().includes(APP_TOUR.id)) return;
  } catch {
    return;
  }
  let tries = 0;
  const tick = () => {
    const booting = document.getElementById('tmBoot') || document.documentElement.classList.contains('tm-booting');
    if ((booting || document.querySelector('dialog[open]')) && tries++ < 60) return void setTimeout(tick, 1000);
    if (active || document.querySelector('.tt-offer')) return;
    try {
      localStorage.setItem(OFFER_KEY, String(Date.now()));
    } catch {
      /* storage unavailable */
    }
    showOffer({ title: 'New to TradeMax?', text: 'Take a one-minute tour of the main tools.', label: 'App tour', start });
  };
  setTimeout(tick, 2500);
}

/** The small glass "Start tour / Not now" card (bottom right; closes itself after 30 s). */
function showOffer(o: { title: string; text: string; label: string; icon?: string; start: () => void }): void {
  ensureStyle();
  const box = document.createElement('div');
  box.className = 'tt-offer';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', o.label);
  box.innerHTML =
    `<div class="tt-offer-ic" aria-hidden="true">${esc(o.icon ?? '🧭')}</div><div class="tt-offer-tx"><b>${esc(o.title)}</b><span>${esc(o.text)}</span></div>` +
    '<div class="tt-offer-btns"><button data-o="no" class="tt-ghost">Not now</button><button data-o="go" class="tt-go">Start tour</button></div>';
  document.body.append(box);
  const close = () => {
    box.classList.add('tt-out');
    setTimeout(() => box.remove(), reducedMotion() ? 0 : 240);
  };
  box.addEventListener('click', (e) => {
    const k = (e.target as HTMLElement).closest<HTMLElement>('[data-o]')?.dataset.o;
    if (!k) return;
    close();
    if (k === 'go') o.start();
  });
  setTimeout(() => box.isConnected && close(), 30000);
}

const COIN_OFFER_KEY = 'trademax.coin.tour.offered.v1';
/**
 * First visit to the Coin tab: offers the Coin tour once (remembered in localStorage; never when it was done, while a
 * tour runs or while another offer card is up — then it asks again on the next visit). Returns true when shown.
 */
export function offerCoinTourOnce(start: () => void = () => runTour(COIN_TOUR)): boolean {
  try {
    if (localStorage.getItem(COIN_OFFER_KEY) || toursDone().includes(COIN_TOUR.id)) return false;
  } catch {
    return false;
  }
  if (active || document.querySelector('.tt-offer')) return false;
  try {
    localStorage.setItem(COIN_OFFER_KEY, String(Date.now()));
  } catch {
    /* storage unavailable */
  }
  showOffer({ title: 'New to the Coin tab?', text: 'Take a short animated tour of the scanner, safety checks and trading tools.', label: 'Coin tab tour', icon: '🪙', start });
  return true;
}

const STYLE = `
.tt-root{position:fixed;inset:0;z-index:2147483000;pointer-events:none;color:var(--text,#e8eaf0);font:13px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;animation:ttFade .3s ease both}
.tt-root.tt-out{animation:ttFadeOut .24s ease both}
.tt-glass{position:fixed;inset:0;pointer-events:none;background:radial-gradient(1100px 700px at 50% 35%,rgba(12,16,28,.48),rgba(3,5,10,.74));-webkit-backdrop-filter:blur(3px) saturate(120%);backdrop-filter:blur(3px) saturate(120%)}
.tt-block{position:fixed;pointer-events:auto;background:transparent}
.tt-spot{position:fixed;pointer-events:none;box-sizing:border-box;border:1.5px solid var(--accent,#f5b301);box-shadow:0 0 0 4px color-mix(in srgb,var(--accent,#f5b301) 16%,transparent),0 0 28px 4px color-mix(in srgb,var(--accent,#f5b301) 34%,transparent),inset 0 0 18px color-mix(in srgb,var(--accent,#f5b301) 14%,transparent);transition:opacity .25s ease}
.tt-spot::after{content:"";position:absolute;inset:-3px;border-radius:inherit;border:1.5px solid color-mix(in srgb,var(--accent,#f5b301) 60%,transparent);animation:ttPulse 1.9s cubic-bezier(.2,.7,.3,1) infinite}
.tt-spot.tt-off{opacity:0}
.tt-card{position:fixed;left:50%;top:40%;width:340px;max-width:calc(100vw - 24px);box-sizing:border-box;pointer-events:auto;outline:none;padding:14px 16px 12px;border-radius:14px;
  background:linear-gradient(180deg,rgba(255,255,255,.10) 0%,rgba(255,255,255,.03) 38%,rgba(255,255,255,0) 62%),linear-gradient(135deg,color-mix(in srgb,var(--accent,#f5b301) 9%,transparent),transparent 45%),rgba(14,17,26,.80);
  border:1px solid rgba(255,255,255,.12);box-shadow:0 24px 64px rgba(0,0,0,.55),0 2px 10px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.14);-webkit-backdrop-filter:blur(18px) saturate(150%);backdrop-filter:blur(18px) saturate(150%)}
.tt-card.tt-glide{transition:left .46s cubic-bezier(.65,0,.35,1),top .46s cubic-bezier(.65,0,.35,1)}
.tt-card.tt-in>*{animation:ttRise .42s cubic-bezier(.2,.8,.2,1) both}
.tt-card.tt-in>:nth-child(2){animation-delay:.03s}.tt-card.tt-in>:nth-child(3){animation-delay:.06s}.tt-card.tt-in>:nth-child(4){animation-delay:.09s}.tt-card.tt-in>:nth-child(n+5){animation-delay:.12s}
.tt-card.tt-nudge{animation:ttNudge .36s ease}
.tt-top{display:flex;align-items:center;gap:8px;margin-bottom:2px}
.tt-kicker{flex:1;color:var(--accent,#f5b301);font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
.tt-count{color:var(--muted,#8f97a8);font-size:11px;font-variant-numeric:tabular-nums}
.tt-card h4{margin:2px 0 4px;font-size:16px;font-weight:700;letter-spacing:-.01em;color:var(--text,#e8eaf0)}
.tt-card p{margin:0 0 10px;color:color-mix(in srgb,var(--text,#e8eaf0) 82%,var(--muted,#8f97a8))}
.tt-card .tt-try{color:var(--accent,#f5b301);font-weight:600}
.tt-kind{margin-left:8px;padding:1px 7px;border-radius:999px;font-size:10px;font-weight:600;letter-spacing:.04em;vertical-align:2px;color:var(--accent,#f5b301);background:color-mix(in srgb,var(--accent,#f5b301) 14%,transparent);border:1px solid color-mix(in srgb,var(--accent,#f5b301) 35%,transparent)}
.tt-list{margin:-4px 0 10px;padding:0 0 0 16px;max-height:190px;overflow:auto;font-size:12px;color:color-mix(in srgb,var(--text,#e8eaf0) 78%,var(--muted,#8f97a8))}
.tt-list li{margin:2px 0}.tt-list b{color:var(--text,#e8eaf0);font-weight:600}
.tt-card:has(.tt-list){width:380px}
#tabTourBtn{margin-left:auto;margin-right:6px;font:inherit;font-size:12px;padding:3px 10px;border-radius:999px;cursor:pointer;white-space:nowrap;color:var(--accent,#f5b301);background:color-mix(in srgb,var(--accent,#f5b301) 10%,transparent);border:1px solid color-mix(in srgb,var(--accent,#f5b301) 40%,transparent)}
#tabTourBtn:hover{background:color-mix(in srgb,var(--accent,#f5b301) 20%,transparent)}
@media (max-width:900px){#tabTourBtn .ttb-l{display:none}#tabTourBtn{padding:3px 7px}}
.tt-bar{height:3px;border-radius:3px;background:rgba(255,255,255,.08);overflow:hidden;margin:2px 0 8px}
.tt-bar i{display:block;height:100%;border-radius:inherit;background:linear-gradient(90deg,color-mix(in srgb,var(--accent,#f5b301) 55%,#fff0),var(--accent,#f5b301));box-shadow:0 0 10px color-mix(in srgb,var(--accent,#f5b301) 60%,transparent);transition:width .5s cubic-bezier(.65,0,.35,1)}
.tt-dots{display:flex;gap:5px;flex-wrap:wrap;margin:0 0 10px}
.tt-dots button{width:6px;height:6px;padding:0;border:0;border-radius:6px;background:rgba(255,255,255,.18);cursor:pointer;transition:width .3s ease,background .3s ease}
.tt-dots button.done{background:color-mix(in srgb,var(--accent,#f5b301) 45%,transparent)}
.tt-dots button.on{width:18px;background:var(--accent,#f5b301)}
.tt-btns,.tt-offer-btns{display:flex;gap:6px;align-items:center}.tt-btns span{flex:1}
.tt-btns button,.tt-offer button{font:inherit;font-size:12.5px;color:var(--text,#e8eaf0);background:linear-gradient(180deg,rgba(255,255,255,.08),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.12);border-radius:8px;padding:5px 12px;cursor:pointer;transition:background .15s,border-color .15s,transform .1s}
.tt-btns button:hover,.tt-offer button:hover{border-color:rgba(255,255,255,.24);background:rgba(255,255,255,.10)}
.tt-btns button:active,.tt-offer button:active{transform:translateY(1px)}
.tt-root .tt-ghost,.tt-offer .tt-ghost{background:transparent;border-color:transparent;color:var(--muted,#8f97a8)}
.tt-root .tt-go,.tt-offer .tt-go{background:linear-gradient(180deg,color-mix(in srgb,var(--accent,#f5b301) 100%,#fff 18%),var(--accent,#f5b301));color:#1a1205;border-color:transparent;font-weight:700;box-shadow:0 4px 16px color-mix(in srgb,var(--accent,#f5b301) 35%,transparent)}
.tt-root .tt-go:hover,.tt-offer .tt-go:hover{background:var(--accent,#f5b301);filter:brightness(1.08)}
.tt-check{display:block;width:44px;height:44px;margin:2px auto 8px;fill:none;stroke:var(--accent,#f5b301);stroke-width:3;stroke-linecap:round;stroke-linejoin:round;filter:drop-shadow(0 0 8px color-mix(in srgb,var(--accent,#f5b301) 55%,transparent))}
.tt-check circle{stroke-dasharray:145;stroke-dashoffset:145;animation:ttDraw .6s ease-out .1s forwards}
.tt-check path{stroke-dasharray:36;stroke-dashoffset:36;animation:ttDraw .35s ease-out .6s forwards}
.tt-live{position:fixed;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.tt-offer{position:fixed;right:18px;bottom:18px;z-index:2147482000;display:flex;align-items:center;gap:12px;flex-wrap:wrap;max-width:min(440px,calc(100vw - 36px));padding:12px 14px;border-radius:14px;color:var(--text,#e8eaf0);font:13px/1.45 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;
  background:linear-gradient(180deg,rgba(255,255,255,.10),rgba(255,255,255,.02) 45%,rgba(255,255,255,0)),rgba(14,17,26,.82);border:1px solid rgba(255,255,255,.12);box-shadow:0 20px 56px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.14);-webkit-backdrop-filter:blur(18px) saturate(150%);backdrop-filter:blur(18px) saturate(150%);animation:ttOfferIn .5s cubic-bezier(.2,.8,.2,1) both}
.tt-offer.tt-out{animation:ttFadeOut .24s ease both}
.tt-offer-ic{font-size:22px;width:38px;height:38px;display:grid;place-items:center;border-radius:11px;background:color-mix(in srgb,var(--accent,#f5b301) 16%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent,#f5b301) 40%,transparent);animation:ttSpin 2.4s ease-in-out .5s 2}
.tt-offer-tx{flex:1;min-width:170px;display:flex;flex-direction:column}.tt-offer-tx span{color:var(--muted,#8f97a8)}
@keyframes ttFade{from{opacity:0}}
@keyframes ttFadeOut{to{opacity:0}}
@keyframes ttRise{from{opacity:0;transform:translateY(8px);filter:blur(3px)}}
@keyframes ttPulse{0%{inset:-3px;opacity:.95}100%{inset:-14px;opacity:0}}
@keyframes ttNudge{25%{transform:translateX(-5px)}50%{transform:translateX(5px)}75%{transform:translateX(-2px)}}
@keyframes ttDraw{to{stroke-dashoffset:0}}
@keyframes ttOfferIn{from{opacity:0;transform:translateY(18px) scale(.97)}}
@keyframes ttSpin{50%{transform:rotate(-18deg)}}
@media (prefers-reduced-motion:reduce){.tt-root,.tt-root *,.tt-root *::after,.tt-offer,.tt-offer *{animation:none!important;transition:none!important}.tt-check circle,.tt-check path{stroke-dashoffset:0}}
`;

/** Kept for callers that embed tour styles; the tour now injects its own <style id="tour-style">. */
export const TOUR_CSS = '';

// ── Tab tours: one per ribbon tab, generated from the live ribbon so every group, button, dropdown and field is in it ──

/** What each ribbon tab is for (the first card of its tour). */
export const TAB_INFO: Record<string, { title: string; intro: string; tip?: string }> = {
  file: { title: 'File', intro: 'Save and restore your whole setup: workspaces (feed, symbol, timeframe, indicators, panels), workspace files to move between devices, and exports.', tip: 'Save a workspace before big changes; Load brings it back in one click.' },
  home: { title: 'Home', intro: 'Where every session starts: connect a market feed, reopen recent ones, auto-connect, and open the journal, browser, webcam, studio and panels.', tip: 'Connect first: every other tab follows the active feed.' },
  chartR: { title: 'Chart', intro: 'How the chart looks and moves: chart type, navigation and zoom, chart settings and snapshots.' },
  indicators: { title: 'Indicators & Strategies', intro: 'Every indicator and strategy: order-flow indicators, analysis tools, trading models, options levels, risk tools and pairs (Stat Arb). Each opens its own window and can draw on the chart.', tip: 'Results shown are measured after costs on real data; past results do not promise future ones.' },
  drawing: { title: 'Drawing', intro: 'Drawing tools for the chart (lines, zones, Fibonacci, text, Gann). Shift snaps to 45°, Esc cancels, right-click a drawing for its menu.' },
  tradeR: { title: 'Trade', intro: 'Orders and positions: paper orders with an ATM bracket (stop and targets), where orders are sent, verified strategies, winning setups, the trade manager and the journal.', tip: 'Paper is the default. Practise there before sending anything to a real account.' },
  simTrades: { title: 'Sim trades', intro: 'Paper scalping: pick the market, set a $ stop and $ target (size, or a $ amount), and B / S enter at market. 📐 Plan buy / sell puts a solid long / short box on the chart: drag the entry (limit / stop order), SL and TP, then ▶ Place. Open sims drag too; break-even, trailing stop and partials run by themselves, with win / loss sounds and voice. Esc flattens. Paper only.' },
  toolsR: { title: 'Tools', intro: 'Utilities: research desks, network checks, notifications, the web browser, streaming tools and GS Quant.' },
  view: { title: 'View', intro: 'Arrange the screen: window options, chart layouts (Ctrl+1…4), mini screens you can drag out, and chart clarity.' },
  report: { title: 'Report', intro: 'Backtest strategies across many markets and dates with a real account model: data, strategy, exits, period and account, then Run, Optimize, Top 5 tools and Export. The strategy lists hold every tool of the Indicators & Strategies tab that candle history can test.', tip: 'Costs are part of every result. A strategy that only wins before costs is not an edge.' },
  tradmax: { title: 'TradMax', intro: "TradeMax's own strategies by trading style, with a lab (settings, scanner, performance, rule checker) and an on-chart view." },
  news: { title: 'News', intro: 'Economic releases measured on real 1-minute candles: reactions, traps, decay and forecasts, with filters and on-chart news zones.' },
  stats: { title: 'Stats', intro: 'The no-chart desk: positioning (COT), who is trading, toxicity (VPIN), regime, statistical functions, risk outputs and the live Flow Globe.' },
  coin: { title: 'Coin', intro: 'The DEX token desk: find tokens, check their safety (honeypots, deployers, launches), analyse them, trade on paper or with your own wallet, and track it all.', tip: 'Scores are screens, not financial advice. Check every token before you trade.' },
  option: { title: 'Option', intro: 'US stock and ETF options: market and chain, trade tickets, analytics (Greeks, volatility, GEX), a strategy library, lessons, the asset and data feed, and underlying pairs.' },
  ide: { title: 'IDE', intro: 'Write, test and debug your own indicators and strategies (TMScript, JavaScript or pasted Pine), learn with checked lessons, and ask the assistant.' },
  help: { title: 'Help', intro: 'Lessons, keyboard shortcuts and About. Every tab also has its own tour: open a tab and press 🧭 Tour this tab.' },
};

const clean = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ').trim();
/** Hidden by itself or by an ancestor below `stop` (the pane / More menu, which the tour opens). */
function shownIn(el: Element, stop: Element | null): boolean {
  for (let x: Element | null = el; x && x !== stop; x = x.parentElement) {
    if (x.classList.contains('rfit-menu')) return true;
    if ((x as HTMLElement).hidden || x.classList.contains('cnr-hidden')) return false;
    if (typeof getComputedStyle === 'function' && getComputedStyle(x).display === 'none') return false;
  }
  return true;
}
/** The name a user sees on a control. */
export function controlName(el: HTMLElement): string {
  const lab = el.closest('label');
  if (el instanceof HTMLButtonElement && lab) {
    const c = lab.cloneNode(true) as HTMLElement;
    c.querySelectorAll('select, input, option, button, textarea').forEach((n) => n.remove());
    const l = clean(c.textContent);
    if (l) return `${l}: ${clean(el.textContent) || '…'}`;
  }
  if (el instanceof HTMLButtonElement) {
    const t = clean(el.textContent).replace(/^[^\p{L}\p{N}$€£%]+/u, '');
    if (t) return t.length > 40 ? `${t.slice(0, 38)}…` : t;
  }
  if (lab) {
    const c = lab.cloneNode(true) as HTMLElement;
    c.querySelectorAll('select, input, option, button, textarea').forEach((n) => n.remove());
    const t = clean(c.textContent);
    if (t) return t;
  }
  const t = clean(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.title);
  if (t) return t.length > 40 ? `${t.slice(0, 38)}…` : t;
  return el.id ? el.id.replace(/^[a-z]+(?=[A-Z])/, '').replace(/([a-z])([A-Z])/g, '$1 $2') : el.tagName.toLowerCase();
}
/** Kind badge of a control. */
export function controlKind(el: HTMLElement): string {
  if (el instanceof HTMLSelectElement) return 'Dropdown';
  if (el instanceof HTMLInputElement) {
    const t = el.type;
    return t === 'checkbox' ? 'Switch' : t === 'radio' ? 'Choice' : t === 'number' ? 'Number' : t === 'date' ? 'Date' : t === 'file' ? 'File' : t === 'range' ? 'Slider' : t === 'color' ? 'Colour' : 'Text';
  }
  if (el instanceof HTMLTextAreaElement) return 'Text';
  return /▾|▼$/.test(el.textContent ?? '') ? 'Menu' : 'Button';
}
/** What a control does: its tooltip (or its label's), else a plain description from its kind, group and options. */
export function controlHelp(el: HTMLElement, group = ''): string {
  const lab = el.closest('label');
  // Its own tooltip, its label's, else the nearest titled wrapper inside the group (e.g. a segmented control).
  const wrap = el.parentElement?.closest<HTMLElement>('[title]');
  const inGroup = wrap && wrap.closest('.rgroup') && !wrap.classList.contains('rgroup') && !wrap.classList.contains('rpane');
  const tip = clean(el.title || el.getAttribute('aria-label') || lab?.title || (inGroup ? wrap.title : ''));
  const name = controlName(el);
  const parts: string[] = [];
  if (tip && tip.toLowerCase() !== name.toLowerCase()) parts.push(tip.endsWith('.') ? tip : `${tip}.`);
  if (el instanceof HTMLSelectElement) {
    const opts = [...el.options].map((o) => clean(o.textContent)).filter(Boolean);
    if (!parts.length) parts.push(`Choose the ${name.toLowerCase()}${group ? ` for ${group}` : ''}.`);
    if (opts.length) parts.push(`Options: ${opts.slice(0, 8).join(', ')}${opts.length > 8 ? ` and ${opts.length - 8} more` : ''}.`);
  } else if (el instanceof HTMLInputElement) {
    if (!parts.length) parts.push(el.type === 'checkbox' ? `Tick to turn ${name.toLowerCase()} on, untick to turn it off.` : el.type === 'radio' ? `Pick ${name}.` : el.type === 'file' ? `Pick a file for ${name.toLowerCase()}.` : `Enter the ${name.toLowerCase()}${group ? ` for ${group}` : ''}.`);
    if (el.type === 'number' && (el.min || el.max)) parts.push(`Range ${el.min || '…'} to ${el.max || '…'}.`);
  } else if (!parts.length) parts.push(`${name}${group ? ` (${group})` : ''}: click to use it.`);
  if (controlKind(el) === 'Menu') parts.push('▾ opens a menu with more choices.');
  return parts.join(' ');
}

/** The ribbon groups of a tab, including those the window was too narrow for (moved into its ⋯ More menu). */
function tabGroups(id: string): { pane: HTMLElement | null; groups: HTMLElement[] } {
  const pane = document.querySelector<HTMLElement>(`.rpane[data-rpane="${id}"]`);
  if (!pane) return { pane, groups: [] };
  const own = [...pane.querySelectorAll<HTMLElement>(':scope > .rgroup')].filter((g) => !g.classList.contains('rfit-more'));
  const idx = [...document.querySelectorAll('.rpane')].indexOf(pane);
  const menu = document.querySelectorAll<HTMLElement>('.rfit-menu')[idx];
  const moved = menu ? [...menu.querySelectorAll<HTMLElement>(':scope > .rgroup')] : [];
  const groups = [...own, ...moved].filter((g) => shownIn(g, g.closest('.rfit-menu') ?? pane) && g.querySelector('button, select, input, textarea'));
  return { pane, groups };
}
const CONTROLS = 'button, select, input:not([type="hidden"]), textarea';
/** The controls of a group a user can see, one per field (a label holding a field counts once). */
function groupControls(g: HTMLElement): { el: HTMLElement; target: HTMLElement }[] {
  const stop = g.closest('.rfit-menu') ?? g.closest('.rpane');
  const seen = new Set<HTMLElement>();
  const out: { el: HTMLElement; target: HTMLElement }[] = [];
  for (const el of g.querySelectorAll<HTMLElement>(CONTROLS)) {
    if (!shownIn(el, stop)) continue;
    const target = (el.closest('label') as HTMLElement | null) ?? el;
    if (!g.contains(target) || seen.has(target)) continue;
    seen.add(target);
    out.push({ el, target });
  }
  return out;
}
const tabLabel = (id: string) => clean(document.querySelector(`.rtab[data-rtab="${id}"]`)?.textContent) || TAB_INFO[id]?.title || id;

/** Builds the tour of one ribbon tab from the live ribbon: intro, then each group (with its controls listed) and each control. */
export function buildTabTour(id: string): TourStep[] {
  const info = TAB_INFO[id];
  const label = tabLabel(id);
  const { groups } = tabGroups(id);
  const caps = groups.map((g) => clean(g.querySelector(':scope > .rcap')?.textContent) || 'Group');
  const steps: TourStep[] = [
    { tab: id, title: `${label} tab`, text: `${info?.intro ?? `The ${label} tab.`} ${groups.length} groups below; → steps through every control, Skip section jumps a group, Esc ends.`, list: caps.map((c, i) => [c, `${groupControls(groups[i]).length} controls`]) },
  ];
  groups.forEach((g, gi) => {
    const ctl = groupControls(g);
    const cap = caps[gi];
    steps.push({
      el: () => g,
      tab: id,
      group: gi,
      kind: 'Group',
      title: cap,
      text: `${ctl.length} control${ctl.length === 1 ? '' : 's'} in this group.`,
      list: ctl.map(({ el }) => [controlName(el), clean(el.title || el.closest('label')?.title || '')]),
    });
    for (const { el, target } of ctl)
      steps.push({ el: () => target, tab: id, group: gi, kind: controlKind(el), title: controlName(el), text: controlHelp(el, cap) });
  });
  steps.push({ tab: id, title: `That’s the ${label} tab`, text: `${info?.tip ? `${info.tip} ` : ''}Replay it any time with 🧭 Tour this tab, top right.` });
  return steps;
}

/** The ribbon tabs a user can open, in order. */
export const ribbonTabs = () => [...document.querySelectorAll<HTMLElement>('.rtab')].filter((t) => !t.hidden && t.dataset.rtab).map((t) => t.dataset.rtab!);

/** One tour per ribbon tab (steps built when the tour starts, so modules loaded later are included). */
export const TAB_TOURS: Tour[] = Object.keys(TAB_INFO).map((id) => ({
  id: `tab-${id}`,
  title: `${TAB_INFO[id].title} tab: every control`,
  desc: TAB_INFO[id].intro,
  get steps() {
    return typeof document === 'undefined' ? [] : buildTabTour(id);
  },
}));

/** What each side-panel screen is for (used when its tab has no tooltip). */
export const SIDE_INFO: Record<string, string> = {
  strategyTab: 'Live signals of the active strategy on the chart (paper), with its entry, stop and target.',
  positioningTab: 'Crowd vs large traders, and open interest and funding aggregated over 5 venues.',
  tradeTab: 'The order ticket: ATM templates (stop, targets, break-even, trailing) for paper and connected accounts.',
  journalTab: 'Every trade with grades and notes; export it for review.',
  alertsTab: 'Price, indicator and order-flow alerts with sound, desktop notification or webhook.',
  backtestTab: 'Quick backtest of the active strategy on the chart, with Monte Carlo and walk-forward.',
  scannerTab: 'Scans many symbols for setups at once.',
  optionsTab: 'Crypto options gamma exposure (GEX) from Deribit: the levels where dealers hedge.',
  calendarTab: 'Economic calendar, with the strategy news blackout.',
  builderTab: 'Build a strategy from rules without code, then test it.',
  onchainTab: 'Bitcoin on-chain data from mempool.space: fees, blocks and mempool pressure.',
  lessonsTab: 'Trading lessons (concepts). Coding lessons are in IDE → Learn.',
  tapeTab: 'Time & Sales and Depth & Sales: every print and the book around it.',
  vistaTab: 'Auction Vista (5-second slices of the auction) and the Liquidity Tracker.',
  toolsTab: 'Market recorder and other utilities: record live data to replay later.',
  setupsTab: 'Setup monitor: live entry, stop and target alerts for every strategy.',
  quantTab: 'Strategy Lab: multi-asset quant research and backtests.',
  arbDeskTab: 'Arb & Vol desk: funding, options and volatility, and execution algos.',
};

/** Every side-panel tab, opening each so its screen shows behind the card. */
export const SIDE_ALL_TOUR: Tour = {
  id: 'side-all',
  title: 'Side panels: every screen',
  desc: 'Each side-panel tab opened in turn: signals, order ticket, alerts, journal, backtest and the rest.',
  get steps() {
    if (typeof document === 'undefined') return [];
    const tabs = [...document.querySelectorAll<HTMLElement>('.side .tabs .tab')].filter((t) => !t.hidden && t.dataset.tab);
    return [
      { title: 'Side panels', text: `${tabs.length} panels sit beside the chart. Each step opens one so you can see its screen.` },
      ...tabs.map((t): TourStep => {
        const panel = () => document.getElementById(t.dataset.tab!);
        return {
          el: () => (panel() && visible(panel()) ? panel() : t),
          before: () => t.click(),
          kind: 'Panel',
          title: controlName(t),
          text: clean(t.title) || SIDE_INFO[t.dataset.tab!] || `The ${controlName(t)} panel. Hover any of its controls for what it does.`,
        };
      }),
      { title: 'That’s every panel', text: 'Drag a panel tab out to open it as a mini window; drag it back to dock it.' },
    ];
  },
};

/** Starts the tour of a ribbon tab; its last card offers the next tab. */
export function runTabTour(id: string): void {
  const tour = TAB_TOURS.find((t) => t.id === `tab-${id}`) ?? { id: `tab-${id}`, title: `${tabLabel(id)} tab`, desc: '', steps: buildTabTour(id) };
  const order = ribbonTabs();
  const nxt = order[order.indexOf(id) + 1];
  runTour(tour, undefined, nxt ? { onNext: { label: `${tabLabel(nxt)} tab ▸`, run: () => runTabTour(nxt) } } : {});
}

/** Adds "🧭 Tour this tab" beside the ribbon tabs: it tours whichever tab is open. */
export function mountTabTours(): void {
  if (document.getElementById('tabTourBtn')) return;
  ensureStyle();
  const anchor = document.getElementById('ribbonCollapse');
  if (!anchor) return;
  const b = document.createElement('button');
  b.id = 'tabTourBtn';
  b.type = 'button';
  b.title = 'Guided tour of the open ribbon tab: every group, button, dropdown and field, one by one';
  b.innerHTML = '🧭<span class="ttb-l"> Tour this tab</span>';
  b.addEventListener('click', () => {
    const id = document.querySelector<HTMLElement>('.rtab.active')?.dataset.rtab ?? 'home';
    runTabTour(id);
  });
  anchor.before(b);
}

// The IDE → App tour list shows the tab tours and the side-panel tour after the topic tours.
TOURS.push(...TAB_TOURS, SIDE_ALL_TOUR);
