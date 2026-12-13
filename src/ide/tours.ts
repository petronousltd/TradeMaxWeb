/**
 * App tours: interactive lessons on TradeMax's own features. Each step spotlights a real control (opening
 * its ribbon tab or side-panel tab first), says what it does, and — for "try it" steps — waits until the
 * user clicks it. Progress is remembered; tours can be restarted any time from IDE → Learn → App tour.
 */
export interface TourStep {
  /** CSS selector of the control to spotlight. */
  sel: string;
  title: string;
  text: string;
  /** Wait for the user to click the control before moving on. */
  tryIt?: boolean;
}
export interface Tour {
  id: string;
  title: string;
  desc: string;
  steps: TourStep[];
}

export const TOURS: Tour[] = [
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

/** Makes an element reachable: opens the ribbon tab / side tab that contains it. */
function reveal(el: HTMLElement): void {
  const pane = el.closest<HTMLElement>('.rpane');
  if (pane?.hidden && pane.dataset.rpane) document.querySelector<HTMLElement>(`.rtab[data-rtab="${pane.dataset.rpane}"]`)?.click();
  document.getElementById('ribbon')?.classList.remove('collapsed');
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (p.id && p.hidden) document.querySelector<HTMLElement>(`.tab[data-tab="${p.id}"]`)?.click();
  }
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
const visible = (el: HTMLElement | null): el is HTMLElement => {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};

let active: { stop: () => void } | undefined;

/** Runs a tour; `onEnd` gets true when every step was seen. */
export function runTour(tour: Tour, onEnd?: (finished: boolean) => void): void {
  active?.stop();
  let k = 0;
  const root = document.createElement('div');
  root.className = 'tour-root';
  root.innerHTML = '<div class="tour-dim t"></div><div class="tour-dim l"></div><div class="tour-dim r"></div><div class="tour-dim b"></div><div class="tour-ring"></div><div class="tour-bubble"></div>';
  document.body.append(root);
  const bubble = root.querySelector<HTMLElement>('.tour-bubble')!;
  const ring = root.querySelector<HTMLElement>('.tour-ring')!;
  const dims = [...root.querySelectorAll<HTMLElement>('.tour-dim')];
  let target: HTMLElement | null = null;
  let unlisten = () => {};
  const place = () => {
    const r = visible(target) ? target!.getBoundingClientRect() : undefined;
    const W = innerWidth;
    const H = innerHeight;
    if (!r) {
      dims.forEach((d, i) => Object.assign(d.style, i === 0 ? { left: '0', top: '0', width: `${W}px`, height: `${H}px` } : { width: '0', height: '0' }));
      ring.style.display = 'none';
      Object.assign(bubble.style, { left: `${W / 2 - 180}px`, top: `${H / 3}px` });
      return;
    }
    const p = 6;
    const x0 = Math.max(0, r.left - p);
    const y0 = Math.max(0, r.top - p);
    const x1 = Math.min(W, r.right + p);
    const y1 = Math.min(H, r.bottom + p);
    Object.assign(dims[0].style, { left: '0', top: '0', width: `${W}px`, height: `${y0}px` });
    Object.assign(dims[1].style, { left: '0', top: `${y0}px`, width: `${x0}px`, height: `${y1 - y0}px` });
    Object.assign(dims[2].style, { left: `${x1}px`, top: `${y0}px`, width: `${W - x1}px`, height: `${y1 - y0}px` });
    Object.assign(dims[3].style, { left: '0', top: `${y1}px`, width: `${W}px`, height: `${H - y1}px` });
    Object.assign(ring.style, { display: 'block', left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
    const bw = 360;
    const below = y1 + 12 + 190 < H;
    Object.assign(bubble.style, { left: `${Math.max(8, Math.min(W - bw - 8, x0))}px`, top: below ? `${y1 + 12}px` : `${Math.max(8, y0 - 12 - bubble.offsetHeight)}px` });
  };
  // The delayed render below must not outlive the step (Next pressed fast) or the tour (onEnd fired twice).
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  const show = () => {
    unlisten();
    clearTimeout(showTimer);
    const s = tour.steps[k];
    target = document.querySelector<HTMLElement>(s.sel);
    if (target) reveal(target);
    // Re-query after the tab switch (some panes render on open).
    showTimer = setTimeout(() => {
      if (ended) return;
      target = document.querySelector<HTMLElement>(s.sel);
      const ok = visible(target);
      bubble.innerHTML = `<div class="tour-step">${tour.title} · ${k + 1} / ${tour.steps.length}</div><h4>${s.title}</h4><p>${s.text}</p>${!ok ? '<p class="tour-miss">This control is not visible in your current layout — it may be inside a collapsed group or another chart window.</p>' : s.tryIt ? '<p class="tour-try">👉 Try it: click the highlighted control.</p>' : ''}<div class="tour-btns"><button data-t="skip">End tour</button><span></span>${k ? '<button data-t="back">Back</button>' : ''}<button data-t="next" class="tour-go">${k === tour.steps.length - 1 ? 'Finish' : 'Next'}</button></div>`;
      place();
      if (ok && s.tryIt) {
        const el = target!;
        const h = () => setTimeout(() => go(1), 250);
        el.addEventListener('click', h, { once: true });
        unlisten = () => el.removeEventListener('click', h);
      }
    }, 120);
  };
  const end = (finished: boolean) => {
    if (ended) return;
    ended = true;
    clearTimeout(showTimer);
    unlisten();
    removeEventListener('resize', place);
    removeEventListener('keydown', key, true);
    root.remove();
    active = undefined;
    if (finished) markDone(tour.id);
    onEnd?.(finished);
  };
  const go = (d: number) => {
    if (ended) return;
    k += d;
    if (k >= tour.steps.length) return end(true);
    if (k < 0) k = 0;
    show();
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') end(false);
    else if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'ArrowLeft') go(-1);
  };
  bubble.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).dataset.t;
    if (a === 'next') go(1);
    else if (a === 'back') go(-1);
    else if (a === 'skip') end(false);
  });
  addEventListener('resize', place);
  addEventListener('keydown', key, true);
  active = { stop: () => end(false) };
  show();
}

export const TOUR_CSS = `.tour-root{position:fixed;inset:0;z-index:12000;pointer-events:none}
.tour-dim{position:fixed;background:rgba(5,8,14,.62);pointer-events:auto}
.tour-ring{position:fixed;border:2px solid #f2b705;border-radius:6px;box-shadow:0 0 0 4px rgba(242,183,5,.25),0 0 24px rgba(242,183,5,.5);pointer-events:none;animation:tourPulse 1.6s infinite}
@keyframes tourPulse{50%{box-shadow:0 0 0 7px rgba(242,183,5,.12),0 0 30px rgba(242,183,5,.6)}}
.tour-bubble{position:fixed;width:360px;background:#141a24;color:#e6edf3;border:1px solid #f2b705;border-radius:10px;padding:12px 14px;box-shadow:0 12px 40px #000a;pointer-events:auto;font:13px/1.45 Inter,system-ui,sans-serif}
.tour-bubble h4{margin:2px 0 6px;font-size:15px}.tour-bubble p{margin:0 0 8px}.tour-step{color:#8b98a9;font-size:11px;text-transform:uppercase;letter-spacing:.05em}
.tour-try{color:#f2b705}.tour-miss{color:#ff9e80;font-size:12px}.tour-btns{display:flex;gap:6px;align-items:center}.tour-btns span{flex:1}
.tour-btns button{background:transparent;border:1px solid #344054;color:#e6edf3;border-radius:5px;padding:4px 10px;cursor:pointer}.tour-btns .tour-go{background:#f2b705;color:#1a1205;border:0;font-weight:700}`;
