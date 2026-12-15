/**
 * Coin → Chart: a candlestick window for any DEX token (mini window 'coin-chart', title "📊 Coin chart").
 *  - Token picker: name / symbol / address search (DexScreener) with an optional chain, or handed a token by
 *    'trademax:coin-chart' {chainId, address, pairAddress?} (Coin drawer "📊 Chart", ribbon Coin → Chart).
 *  - Candles: GeckoTerminal OHLCV of the token's deepest pool, 1m / 5m / 15m / 1h / 4h / 1d, re-polled every 20 s;
 *    live swaps (src/coin/memeFlow.ts MemeFlowStream, ~8 s) update the forming candle and show as bubbles
 *    (buy green / sell red, sized by USD).
 *  - Overlays (toggleable): EMA 20 / 50, VWAP (daily anchor intraday), volume, RSI 14 pane, swap bubbles, and labelled
 *    levels: your paper / real average entry (paper wallet `trademax.coin.paper.v1`, journal open trips) and the
 *    Pump-analysis exit plan (src/coin/pumpModel.ts exitPlan on hourly candles: stop + take-profit ladder) — anchored
 *    on your entry, or "Plan@now" on the current price when you hold none.
 *  - Key levels (toggle, on by default; src/coin/keyLevels.ts): "Buyers waiting NN" demand bands (green, primary, with
 *    the accumulation read), dimmer red supply bands, POC / VAH / VAL, fair value, equilibrium + discount shading, and
 *    an entry badge (BUY ZONE / WAIT — buyers waiting at a–b / AVOID) whose tooltip gives the reasons and the
 *    walk-forward hold rate vs a random baseline. Estimated supply / demand from history, not an order book.
 *  - Crosshair with an OHLCV tooltip, wheel zoom, drag pan, double-click reset, price + time axes, current price line.
 *    Every canvas label goes through a clip-aware no-overlap placement (src/coin/coinChart.ts placeLabels).
 *  - Toolbar: "Open on main chart" (dispatches 'trademax:main-chart-open' {kind:'dexpool', symbol:'net:pool'}; main.ts
 *    connects it through the Connect button), Sell test, Trade (opens the approve-each Trade window, never an
 *    auto-buy), Explorer.
 * Keyless public APIs (GeckoTerminal ~30 req/min through src/coin/api.ts's queue + cache). Read-only: nothing here
 * trades, signs or touches a wallet. Estimates, not financial advice.
 *
 * Usage (main.ts): mountCoinChart();
 */
import { dexSearch, dexTokenPairs, getJson } from '../coin/api';
import { CHAINS, chainOf, isEvmAddress, isSolanaAddress } from '../coin/chains';
import { BUFFER_KEY, buildTrips, JOURNAL_KEY, mergeData, parseData, type RoundTrip } from '../coin/coinJournal';
import {
  applySwap,
  emaSeries,
  fmtAxisTime,
  fmtFullTime,
  fmtPrice,
  fmtUsd,
  mergeCandles,
  niceTicks,
  placeLabels,
  planLevels,
  positionLevels,
  rsiSeries,
  spreadLabels,
  swapBubbles,
  tfSpec,
  timeStep,
  TIMEFRAMES,
  viewWindow,
  vwapSeries,
  zoneFill,
  zoomAt,
  type Box,
  type Level,
  type TfSpec,
} from '../coin/coinChart';
import { entrySignal, levelText, walkForward, type EntrySignal, type Validation } from '../coin/keyLevels';
import { MemeFlowStream, type MemeTrade } from '../coin/memeFlow';
import { loadWallet, posKey } from '../coin/paperWallet';
import { bestPairs, parseGtOhlcv, type Candle, type TokenPair } from '../coin/parsers';
import { exitPlan } from '../coin/pumpModel';
import { rememberDexPoolPrice } from '../feeds/dexPool';

const GT = 'https://api.geckoterminal.com/api/v2';
const KEY = 'trademax.coin.chart.v1';
const PAPER_KEY = 'trademax.coin.paper.v1';
const CANDLE_POLL_MS = 20_000;
const LEVEL_POLL_MS = 30_000;

type Toggle = 'ema20' | 'ema50' | 'vwap' | 'vol' | 'rsi' | 'swaps' | 'levels' | 'keys';
const TOGGLES: Array<[Toggle, string, string]> = [
  ['ema20', 'EMA20', 'Exponential moving average, 20 bars'],
  ['ema50', 'EMA50', 'Exponential moving average, 50 bars'],
  ['vwap', 'VWAP', 'Volume-weighted average price (re-anchored each day on intraday charts)'],
  ['vol', 'Vol', 'Volume bars (USD)'],
  ['rsi', 'RSI', 'RSI 14 pane'],
  ['swaps', 'Swaps', 'Live swaps as bubbles: buy green, sell red, size by USD'],
  ['levels', 'Levels', 'Your paper / real average entry and the exit plan (stop, take-profit ladder)'],
  ['keys', 'Key levels', 'Buyers waiting (estimated demand) and supply zones, POC / value area, fair value, discount and the entry badge. Estimated from history, not an order book. Not financial advice.'],
];

interface Cfg {
  tf: string;
  show: Record<Toggle, boolean>;
  last?: { chainId: string; address: string; pairAddress?: string };
}
const DEF: Cfg = { tf: '5m', show: { ema20: true, ema50: true, vwap: true, vol: true, rsi: true, swaps: true, levels: true, keys: true } };
function loadCfg(): Cfg {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Cfg> | null;
    return { tf: c?.tf ?? DEF.tf, show: { ...DEF.show, ...(c?.show ?? {}) }, last: c?.last };
  } catch {
    return { ...DEF, show: { ...DEF.show } };
  }
}
const cfg = loadCfg();
const saveCfg = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(cfg));
  } catch {
    /* storage full / unavailable */
  }
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
const openMini = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
const fire = (name: string, detail: unknown) => document.dispatchEvent(new CustomEvent(name, { detail }));
const lsGet = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};

interface Txt {
  lines: string[];
  box: Box;
  clip: Box;
  prio: number;
  color: string;
  bg?: string;
  border?: string;
  font: string;
  pad: number;
  lineH: number;
}

interface View {
  body: HTMLElement;
  stage: HTMLElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  pair?: TokenPair;
  tf: TfSpec;
  candles: Candle[];
  fetchedAt: number;
  swaps: MemeTrade[];
  stream?: MemeFlowStream;
  hourly: Candle[];
  hourlyAt: number;
  levels: Level[];
  levelNote: string;
  count: number;
  offset: number;
  hover?: { x: number; y: number };
  drag?: { x: number; offset: number; moved: boolean };
  gen: number;
  status: string;
  raf: number;
  /** Accepted canvas label boxes of the last frame (CSS px) — the live no-overlap check reads them. */
  labels: Box[];
  /** Key levels + entry signal (recomputed when the candles / swaps change). */
  sig?: EntrySignal;
  sigKey: string;
  val?: Validation;
  valKey: string;
}

const views = new Set<View>();
/** Token handed over before a window existed (or the last one shown). */
let current: TokenPair | undefined;

// ── Data ─────────────────────────────────────────────────────────────────────

const gtNet = (p: TokenPair) => chainOf(p.chainId).gt;

async function fetchCandles(p: TokenPair, tf: TfSpec, limit = 300): Promise<Candle[]> {
  const net = gtNet(p);
  if (!net) throw new Error(`GeckoTerminal has no OHLCV for ${chainOf(p.chainId).label}`);
  const url = `${GT}/networks/${net}/pools/${encodeURIComponent(p.pairAddress)}/ohlcv/${tf.gt}?aggregate=${tf.aggregate}&limit=${limit}&currency=usd`;
  return parseGtOhlcv(await getJson(url, 15_000));
}

/** Best pool for a token (pairAddress match first, else the deepest pool GeckoTerminal can chart). */
async function resolvePair(chainId: string, address: string, pairAddress?: string): Promise<TokenPair | undefined> {
  let pairs: TokenPair[] = [];
  try {
    pairs = await dexTokenPairs(chainId, address);
  } catch {
    /* offline / unlisted */
  }
  const mine = pairs.filter((p) => p.chainId === chainId && (chainId === 'solana' ? p.address === address : p.address.toLowerCase() === address.toLowerCase()));
  const byPool = pairAddress ? (mine.length ? mine : pairs).find((p) => p.pairAddress.toLowerCase() === pairAddress.toLowerCase()) : undefined;
  return byPool ?? [...mine].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0] ?? [...pairs].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
}

function journalTrips(): RoundTrip[] {
  try {
    const data = mergeData(parseData(lsGet(JOURNAL_KEY)), parseData(lsGet(BUFFER_KEY)));
    return buildTrips(data.fills);
  } catch {
    return [];
  }
}

function computeLevels(v: View): void {
  const p = v.pair;
  if (!p) {
    v.levels = [];
    v.levelNote = '';
    return;
  }
  const w = loadWallet(lsGet(PAPER_KEY));
  const pos = w.positions[posKey(p.chainId, p.address)];
  const pl = positionLevels({ chainId: p.chainId, address: p.address, paper: pos ? { qty: pos.qty, cost: pos.cost } : undefined, trips: journalTrips() });
  const last = v.candles[v.candles.length - 1]?.c ?? p.priceUsd;
  const entry = pl.entry ?? (last > 0 ? last : undefined);
  let plan: Level[] = [];
  if (entry && v.hourly.length >= 2) {
    try {
      plan = planLevels(exitPlan({ entry, candles: v.hourly, liquidityUsd: p.liquidityUsd, barsPerDay: 24 }), pl.entry === undefined);
    } catch {
      plan = [];
    }
  }
  v.levels = [...pl.levels, ...plan];
  v.levelNote = pl.entry !== undefined ? `exit plan on your ${pl.entrySource} entry` : plan.length ? 'no position: exit plan priced as if bought now' : '';
}

async function refreshHourly(v: View, gen: number): Promise<void> {
  const p = v.pair;
  if (!p || Date.now() - v.hourlyAt < 5 * 60_000) return;
  try {
    const h = await fetchCandles(p, tfSpec('1h'), 200);
    if (gen !== v.gen) return;
    v.hourly = h;
    v.hourlyAt = Date.now();
    computeLevels(v);
    schedule(v);
  } catch {
    /* plan stays as it was */
  }
}

async function refreshCandles(v: View, gen: number, first = false): Promise<void> {
  const p = v.pair;
  if (!p) return;
  try {
    const fresh = await fetchCandles(p, v.tf);
    if (gen !== v.gen) return;
    v.candles = first ? fresh : mergeCandles(v.candles, fresh);
    v.fetchedAt = Date.now();
    if (!v.candles.length) setStatus(v, 'GeckoTerminal has no candles for this pool yet');
    else setStatus(v, `${v.candles.length} candles · swaps every ~8 s · candles every 20 s`);
    const last = v.candles[v.candles.length - 1];
    if (last) rememberDexPoolPrice(`${gtNet(p)}:${p.pairAddress}`, last.c);
    if (first) computeLevels(v);
    paintHead(v);
    schedule(v);
  } catch (e) {
    if (gen === v.gen) setStatus(v, `Candles: ${e instanceof Error ? e.message : String(e)} — retrying`);
  }
}

function startStream(v: View): void {
  v.stream?.stop();
  v.stream = undefined;
  const p = v.pair;
  if (!p || !gtNet(p)) return;
  const gen = v.gen;
  v.stream = new MemeFlowStream([{ chainId: p.chainId, address: p.address, poolAddress: p.pairAddress, symbol: p.symbol }], {
    max: 600,
    onTrade: (t) => {
      if (gen !== v.gen) return;
      v.swaps.unshift(t);
      if (v.swaps.length > 600) v.swaps.length = 600;
      // Volume only for swaps after the last OHLCV fetch (earlier ones are already inside its candle).
      v.candles = applySwap(v.candles, { ts: t.ts, priceUsd: t.priceUsd, usd: t.ts > v.fetchedAt ? t.usd : 0, kind: t.kind }, v.tf.ms);
      schedule(v);
      paintHeadSoon(v);
    },
  });
  v.stream.start(8_000);
}

function loadPair(v: View, p: TokenPair): void {
  v.gen++;
  v.pair = p;
  v.candles = [];
  v.swaps = [];
  v.hourly = [];
  v.hourlyAt = 0;
  v.levels = [];
  v.sig = undefined;
  v.sigKey = '';
  v.val = undefined;
  v.valKey = '';
  paintSig(v);
  v.offset = 0;
  v.count = 120;
  cfg.last = { chainId: p.chainId, address: p.address, pairAddress: p.pairAddress };
  saveCfg();
  const gen = v.gen;
  paintHead(v);
  if (!gtNet(p)) {
    setStatus(v, `GeckoTerminal does not chart ${chainOf(p.chainId).label} pools`);
    schedule(v);
    return;
  }
  setStatus(v, 'Loading candles…');
  void refreshCandles(v, gen, true);
  void refreshHourly(v, gen);
  startStream(v);
  schedule(v);
}

function setTf(v: View, id: string): void {
  v.tf = tfSpec(id);
  cfg.tf = v.tf.id;
  saveCfg();
  v.body.querySelectorAll<HTMLElement>('[data-tf]').forEach((b) => b.classList.toggle('on', b.dataset.tf === v.tf.id));
  if (!v.pair) return;
  v.gen++;
  v.candles = [];
  v.sig = undefined;
  v.sigKey = '';
  v.val = undefined;
  v.valKey = '';
  paintSig(v);
  v.offset = 0;
  v.count = 120;
  const gen = v.gen;
  setStatus(v, 'Loading candles…');
  void refreshCandles(v, gen, true);
  startStream(v);
  schedule(v);
}

// ── Key levels / entry signal ────────────────────────────────────────────────

const NFA = 'Estimated supply / demand from candle volume, swings and swaps, not an order book. Not financial advice.';

/** Recomputes the key levels + entry signal when the candles or swaps changed (walk-forward only on a new closed bar). */
function ensureSignal(v: View): void {
  const c = v.candles;
  const n = c.length;
  const p = v.pair;
  if (!p || n < 30) {
    if (v.sig) {
      v.sig = undefined;
      paintSig(v);
    }
    return;
  }
  const last = c[n - 1];
  const key = `${n}|${last.t}|${last.c}|${last.v}|${v.swaps.length}`;
  if (key === v.sigKey) return;
  v.sigKey = key;
  try {
    const vk = `${p.pairAddress}|${v.tf.id}|${n}|${c[n - 2].t}`;
    if (vk !== v.valKey) {
      v.valKey = vk;
      v.val = walkForward(c.slice(0, -1), v.swaps);
    }
    v.sig = entrySignal(c, v.swaps, last.c, { validation: v.val }, fmtPrice);
  } catch (e) {
    console.error('[coin chart] key levels failed', e);
    v.sig = undefined;
  }
  paintSig(v);
}

function paintSig(v: View): void {
  const el = v.body.querySelector<HTMLElement>('.cc-sig');
  if (!el) return;
  const s = v.sig;
  if (!s || !cfg.show.keys) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.className = `cc-sig cc-sig-${s.state}`;
  el.textContent = s.headline;
  const nd = s.nearestDemand;
  const ns = s.nearestSupply;
  el.title = [
    `${s.headline}  (confidence ${s.confidence}/100)`,
    ...s.reasons.map((r) => `• ${r}`),
    nd ? `Buyers waiting: ${fmtPrice(nd.lo)}–${fmtPrice(nd.hi)} · ${levelText(nd)}` : 'No strong buyer zone below price',
    ns ? `Next supply (target): ${fmtPrice(ns.lo)}–${fmtPrice(ns.hi)} · ${ns.label}` : '',
    `Fair ${fmtPrice(s.fair)} · ${Number.isFinite(s.discountPct) ? `${s.discountPct >= 0 ? s.discountPct.toFixed(1) + '% below' : (-s.discountPct).toFixed(1) + '% above'} fair` : '—'} · ${s.fv.zone} · stop / invalidation ${fmtPrice(s.stop)} · R:R ${Number.isFinite(s.rrToSupply) ? s.rrToSupply.toFixed(1) : '—'}`,
    `Walk-forward: ${s.confidenceText}`,
    NFA,
  ]
    .filter(Boolean)
    .join('\n');
}

// ── DOM ──────────────────────────────────────────────────────────────────────

function setStatus(v: View, s: string): void {
  v.status = s;
  const el = v.body.querySelector<HTMLElement>('.cc-status');
  if (el) {
    el.textContent = s;
    el.title = s;
  }
}

const headTimers = new WeakMap<View, ReturnType<typeof setTimeout>>();
function paintHeadSoon(v: View): void {
  if (headTimers.get(v)) return;
  headTimers.set(
    v,
    setTimeout(() => {
      headTimers.delete(v);
      paintHead(v);
    }, 400),
  );
}

function paintHead(v: View): void {
  const el = v.body.querySelector<HTMLElement>('.cc-tok');
  const p = v.pair;
  v.body.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((b) => (b.disabled = !p || (b.dataset.act === 'main' && !gtNet(p))));
  if (!el) return;
  if (!p) {
    el.innerHTML = '<span class="cc-mut">No token — search, or press 📊 Chart in the Coin scanner drawer</span>';
    return;
  }
  const px = v.candles[v.candles.length - 1]?.c ?? p.priceUsd;
  const chg = p.chg.h24;
  el.innerHTML = `<b>${esc(p.symbol)}</b><span class="cc-mut">/${esc(p.quoteSymbol || '?')}</span> <span class="cc-cb">${esc(chainOf(p.chainId).label)}</span> <b class="cc-px">$${esc(fmtPrice(px))}</b> <span class="${chg >= 0 ? 'cc-up' : 'cc-dn'}">${chg >= 0 ? '+' : ''}${Number.isFinite(chg) ? chg.toFixed(1) : '—'}% 24h</span> <span class="cc-mut">liq ${esc(fmtUsd(p.liquidityUsd))}</span>`;
  el.title = `${p.name} · ${p.address} · pool ${p.pairAddress}`;
}

function showResults(v: View, pairs: TokenPair[]): void {
  const box = v.body.querySelector<HTMLElement>('.cc-res');
  if (!box) return;
  if (!pairs.length) {
    box.innerHTML = '<div class="cc-mut cc-pad">No chartable pools found.</div>';
    box.hidden = false;
    return;
  }
  box.innerHTML = pairs
    .slice(0, 10)
    .map(
      (p, i) =>
        `<button class="cc-li" data-i="${i}" title="${esc(p.address)}"><b>${esc(p.symbol)}</b><span class="cc-mut">${esc(p.name)}</span><span class="cc-cb">${esc(chainOf(p.chainId).label)}</span><span class="cc-r">$${esc(fmtPrice(p.priceUsd))} · liq ${esc(fmtUsd(p.liquidityUsd))}</span></button>`,
    )
    .join('');
  box.hidden = false;
  box.onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
    if (!b) return;
    box.hidden = true;
    const p = pairs[Number(b.dataset.i)];
    if (p) {
      current = p;
      loadPair(v, p);
    }
  };
}

async function search(v: View): Promise<void> {
  const q = v.body.querySelector<HTMLInputElement>('.cc-q')?.value.trim() ?? '';
  const chain = v.body.querySelector<HTMLSelectElement>('.cc-chain')?.value ?? '';
  if (!q) return;
  setStatus(v, 'Searching…');
  try {
    const addr = isEvmAddress(q) || isSolanaAddress(q);
    let pairs: TokenPair[] = [];
    if (addr && chain) pairs = await dexTokenPairs(chain, q).catch(() => []);
    if (!pairs.length) pairs = await dexSearch(q);
    pairs = pairs.filter((p) => (!chain || p.chainId === chain) && !!gtNet(p));
    const best = bestPairs(pairs).sort((a, b) => b.liquidityUsd - a.liquidityUsd);
    // An exact address (token or pool) with one token behind it: load it straight away.
    const lq = q.toLowerCase();
    const exact = addr ? best.filter((p) => p.address.toLowerCase() === lq || pairs.some((x) => x.address === p.address && x.pairAddress.toLowerCase() === lq)) : [];
    if (exact.length === 1) {
      const byPool = pairs.find((p) => p.pairAddress.toLowerCase() === lq);
      current = byPool ?? exact[0];
      v.body.querySelector<HTMLElement>('.cc-res')!.hidden = true;
      loadPair(v, current);
      return;
    }
    setStatus(v, `${best.length} token${best.length === 1 ? '' : 's'} found`);
    showResults(v, best);
  } catch (e) {
    setStatus(v, `Search failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function act(v: View, kind: string): void {
  const p = v.pair;
  if (!p) return;
  const d = { chainId: p.chainId, address: p.address };
  if (kind === 'main') {
    const net = gtNet(p);
    if (!net) return;
    const symbol = `${net}:${p.pairAddress}`;
    const px = v.candles[v.candles.length - 1]?.c ?? p.priceUsd;
    rememberDexPoolPrice(symbol, px);
    fire('trademax:main-chart-open', { kind: 'dexpool', symbol });
    setStatus(v, `Main chart: Feed "DEX pool · GeckoTerminal", symbol ${symbol}`);
    return;
  }
  if (kind === 'selltest') {
    openMini('coin-selltest');
    return void fire('trademax:coin-action', { action: 'sell-test', ...d });
  }
  // manual: a person asked for the Trade window — never an unattended hot-wallet auto-buy.
  if (kind === 'trade') return void fire('trademax:coin-trade', { ...d, manual: true });
  if (kind === 'explorer') {
    openMini('coin-explorer');
    return void fire('trademax:explorer-prefill', { mode: 'scan', input: p.address, chainId: p.chainId });
  }
}

function build(body: HTMLElement): () => void {
  const chainOpts = CHAINS.filter((c) => c.gt)
    .map((c) => `<option value="${c.id}">${esc(c.label)}</option>`)
    .join('');
  body.innerHTML = `<div class="cc-win"><div class="cc-root">
<div class="cc-bar"><input class="cc-q" placeholder="Token name, symbol or address (token or pool)…" spellcheck="false"><select class="cc-chain" title="Chain (optional)"><option value="">Any chain</option>${chainOpts}</select><button class="cc-go">Load</button><span class="cc-tok"></span></div>
<div class="cc-res" hidden></div>
<div class="cc-tools"><div class="cc-seg">${TIMEFRAMES.map((t) => `<button data-tf="${t.id}" class="${t.id === cfg.tf ? 'on' : ''}">${t.id}</button>`).join('')}</div><div class="cc-seg">${TOGGLES.map(([k, l, tip]) => `<button data-tg="${k}" class="${cfg.show[k] ? 'on' : ''}" title="${esc(tip)}">${l}</button>`).join('')}</div><span class="cc-sig" hidden></span><span class="cc-sp"></span><div class="cc-acts"><button class="cc-mainbtn" data-act="main" aria-label="Open on main chart" title="Load this pool on TradeMax's main chart (Feed: DEX pool · GeckoTerminal) — candles, footprint and live swaps">📈<span class="cc-al"> Open on main chart</span><span class="cc-as"> Main chart</span></button><button data-act="selltest" aria-label="Sell test" title="Can it be bought AND sold? Simulated round trip, no real funds">🧪<span class="cc-al"> Sell test</span></button><button data-act="trade" aria-label="Trade" title="Open the Trade window (every real trade needs your wallet's approval)">💱<span class="cc-al"> Trade</span></button><button data-act="explorer" aria-label="Explorer" title="Explorer scan: verified source, owner, holders">🔎<span class="cc-al"> Explorer</span></button></div></div>
<div class="cc-stage"><canvas class="cc-cv"></canvas></div>
<div class="cc-foot"><span class="cc-status"></span><span class="cc-nfa" title="Candles and swaps: GeckoTerminal; token data: DexScreener. Levels are estimates from the Pump model, not financial advice.">GeckoTerminal · DexScreener · not advice</span></div>
</div></div>`;
  const stage = body.querySelector<HTMLElement>('.cc-stage')!;
  const canvas = body.querySelector<HTMLCanvasElement>('.cc-cv')!;
  const v: View = {
    body,
    stage,
    canvas,
    ctx: canvas.getContext('2d')!,
    w: 0,
    h: 0,
    tf: tfSpec(cfg.tf),
    candles: [],
    fetchedAt: 0,
    swaps: [],
    hourly: [],
    hourlyAt: 0,
    levels: [],
    levelNote: '',
    count: 120,
    offset: 0,
    gen: 0,
    status: '',
    raf: 0,
    labels: [],
    sigKey: '',
    valKey: '',
  };
  views.add(v);
  paintHead(v);

  const q = body.querySelector<HTMLInputElement>('.cc-q')!;
  body.querySelector('.cc-go')!.addEventListener('click', () => void search(v));
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void search(v);
    if (e.key === 'Escape') body.querySelector<HTMLElement>('.cc-res')!.hidden = true;
  });
  body.querySelector('.cc-tools')!.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const tf = t.closest<HTMLElement>('[data-tf]')?.dataset.tf;
    if (tf) return setTf(v, tf);
    const tg = t.closest<HTMLElement>('[data-tg]')?.dataset.tg as Toggle | undefined;
    if (tg) {
      cfg.show[tg] = !cfg.show[tg];
      saveCfg();
      for (const x of views) {
        x.body.querySelectorAll<HTMLElement>(`[data-tg="${tg}"]`).forEach((b) => b.classList.toggle('on', cfg.show[tg]));
        paintSig(x);
        schedule(x);
      }
      return;
    }
    const a = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (a) act(v, a);
  });

  // Canvas interaction: crosshair, wheel zoom, drag pan, double-click reset.
  const pos = (e: MouseEvent) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  canvas.addEventListener('mousemove', (e) => {
    const p = pos(e);
    if (v.drag) {
      const bw = (v.w - axisWidthOf(v)) / Math.max(1, v.count);
      const dx = p.x - v.drag.x;
      if (Math.abs(dx) > 2) v.drag.moved = true;
      v.offset = viewWindow(v.candles.length, v.count, v.drag.offset + dx / Math.max(1, bw)).offset;
    }
    v.hover = p;
    schedule(v);
  });
  canvas.addEventListener('mouseleave', () => {
    v.hover = undefined;
    schedule(v);
  });
  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    v.drag = { x: pos(e).x, offset: v.offset, moved: false };
    canvas.style.cursor = 'grabbing';
  });
  const onUp = () => {
    if (!v.drag) return;
    v.drag = undefined;
    canvas.style.cursor = '';
    schedule(v);
  };
  window.addEventListener('mouseup', onUp);
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const n = v.candles.length;
      const plotW = Math.max(1, v.w - axisWidthOf(v));
      const z = zoomAt(n, v.count, v.offset, Math.max(0, Math.min(1, pos(e).x / plotW)), e.deltaY > 0 ? 1.15 : 1 / 1.15);
      const win = viewWindow(n, z.count, z.offset);
      v.count = win.count;
      v.offset = win.offset;
      schedule(v);
    },
    { passive: false },
  );
  canvas.addEventListener('dblclick', () => {
    v.count = 120;
    v.offset = 0;
    schedule(v);
  });

  const ro = new ResizeObserver(() => resize(v));
  ro.observe(stage);
  resize(v);

  // Polling only while the window is shown (GeckoTerminal allows ~30 calls a minute for everything in the app).
  const candleTimer = setInterval(() => {
    if (v.pair && body.isConnected && !document.hidden) {
      void refreshCandles(v, v.gen);
      void refreshHourly(v, v.gen);
    }
  }, CANDLE_POLL_MS);
  const levelTimer = setInterval(() => {
    if (!v.pair || !body.isConnected) return;
    computeLevels(v);
    schedule(v);
  }, LEVEL_POLL_MS);
  const onStorage = (e: StorageEvent) => {
    if (e.key === PAPER_KEY || e.key === JOURNAL_KEY) {
      computeLevels(v);
      schedule(v);
    }
  };
  const onFill = () =>
    setTimeout(() => {
      computeLevels(v);
      schedule(v);
    }, 300);
  window.addEventListener('storage', onStorage);
  document.addEventListener('trademax:coin-trade-done', onFill);

  if (current) loadPair(v, current);
  else if (cfg.last) {
    const l = cfg.last;
    setStatus(v, 'Loading your last token…');
    void resolvePair(l.chainId, l.address, l.pairAddress).then((p) => {
      if (p && !v.pair) {
        current = p;
        loadPair(v, p);
      } else if (!p) setStatus(v, 'Search a token to chart');
    });
  } else setStatus(v, 'Search a token to chart');

  return () => {
    views.delete(v);
    v.gen++;
    v.stream?.stop();
    clearInterval(candleTimer);
    clearInterval(levelTimer);
    cancelAnimationFrame(v.raf);
    ro.disconnect();
    window.removeEventListener('mouseup', onUp);
    window.removeEventListener('storage', onStorage);
    document.removeEventListener('trademax:coin-trade-done', onFill);
  };
}

// ── Rendering ────────────────────────────────────────────────────────────────

const FONT = '11px system-ui,-apple-system,Segoe UI,sans-serif';
const FONT_B = '600 11px system-ui,-apple-system,Segoe UI,sans-serif';
const FONT_S = '10px system-ui,-apple-system,Segoe UI,sans-serif';
const TIME_H = 18;
const UP = '#26a69a';
const DN = '#ef5350';

const axisW = new WeakMap<View, number>();
const axisWidthOf = (v: View) => axisW.get(v) ?? 60;

function resize(v: View): void {
  // Inner size (the canvas is inset inside the stage border).
  const w = Math.max(0, Math.floor(v.stage.clientWidth));
  const h = Math.max(0, Math.floor(v.stage.clientHeight));
  if (w === v.w && h === v.h) return;
  v.w = w;
  v.h = h;
  const dpr = window.devicePixelRatio || 1;
  v.canvas.width = Math.max(1, Math.round(w * dpr));
  v.canvas.height = Math.max(1, Math.round(h * dpr));
  v.canvas.style.width = `${w}px`;
  v.canvas.style.height = `${h}px`;
  schedule(v);
}

function schedule(v: View): void {
  if (v.raf) return;
  v.raf = requestAnimationFrame(() => {
    v.raf = 0;
    try {
      draw(v);
    } catch (e) {
      console.error('[coin chart] draw failed', e);
    }
  });
}

function fit(ctx: CanvasRenderingContext2D, s: string, maxW: number): string {
  if (ctx.measureText(s).width <= maxW) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? s.slice(0, lo) + '…' : '';
}

function mkText(
  ctx: CanvasRenderingContext2D,
  lines: string[],
  ax: number,
  ay: number,
  o: { align?: 'left' | 'right' | 'center'; valign?: 'top' | 'middle' | 'bottom'; font?: string; color?: string; bg?: string; border?: string; prio: number; clip: Box; pad?: number; lineH?: number },
): Txt | undefined {
  const font = o.font ?? FONT;
  ctx.font = font;
  const pad = o.pad ?? (o.bg ? 3 : 1);
  const lineH = o.lineH ?? 13;
  const kept = lines.filter((l) => l);
  if (!kept.length) return undefined;
  const w = Math.ceil(Math.max(...kept.map((l) => ctx.measureText(l).width))) + 2 * pad;
  const h = kept.length * lineH + 2 * pad;
  const x = o.align === 'right' ? ax - w : o.align === 'center' ? ax - w / 2 : ax;
  const y = o.valign === 'middle' ? ay - h / 2 : o.valign === 'bottom' ? ay - h : ay;
  return { lines: kept, box: { x: Math.round(x), y: Math.round(y), w, h }, clip: o.clip, prio: o.prio, color: o.color ?? '#c9d1d9', bg: o.bg, border: o.border, font, pad, lineH };
}

function draw(v: View): void {
  const { ctx, w, h } = v;
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const texts: Txt[] = [];
  const full: Box = { x: 0, y: 0, w, h };
  if (w < 60 || h < 60) {
    v.labels = [];
    return;
  }
  const c = v.candles;
  const n = c.length;
  if (!v.pair || !n) {
    ctx.font = FONT;
    const msg = v.pair ? v.status || 'Loading…' : 'Search a token (name, symbol or address) or open one from the Coin scanner';
    const t = mkText(ctx, [fit(ctx, msg, w - 20)], w / 2, h / 2, { align: 'center', valign: 'middle', prio: 0, clip: full, color: '#8b949e' });
    if (t) texts.push(t);
    finishText(v, texts);
    return;
  }

  // Visible window and price range.
  const win = viewWindow(n, v.count, v.offset);
  v.count = win.count;
  v.offset = win.offset;
  const i0 = Math.max(0, Math.floor(win.from));
  const i1 = Math.min(n - 1, Math.ceil(win.from + win.count));
  let lo = Infinity;
  let hi = -Infinity;
  let vmax = 0;
  for (let i = i0; i <= i1; i++) {
    lo = Math.min(lo, c[i].l);
    hi = Math.max(hi, c[i].h);
    vmax = Math.max(vmax, c[i].v);
  }
  const last = c[n - 1];
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = last.c * 0.95;
    hi = last.c * 1.05;
  }
  if (hi - lo < hi * 1e-6) {
    hi *= 1.01;
    lo *= 0.99;
  }
  const span = hi - lo;
  hi += span * 0.06;
  lo -= span * 0.06;

  // Price axis width from the widest label it will show.
  ctx.font = FONT_B;
  const probe = niceTicks(lo, hi, 6);
  const wid = Math.max(...[...probe, last.c, hi, lo].map((p) => ctx.measureText(fmtPrice(p)).width));
  const aw = Math.min(Math.max(52, Math.ceil(wid) + 14), Math.floor(w * 0.4));
  axisW.set(v, aw);
  const plotW = w - aw;
  const plotH = h - TIME_H;
  const showRsi = cfg.show.rsi && plotH >= 200;
  const rsiH = showRsi ? Math.max(50, Math.min(110, Math.round(plotH * 0.2))) : 0;
  const gap = showRsi ? 6 : 0;
  const main: Box = { x: 0, y: 0, w: plotW, h: plotH - rsiH - gap };
  const rsiBox: Box = { x: 0, y: main.h + gap, w: plotW, h: rsiH };
  const axisBox: Box = { x: plotW, y: 0, w: aw, h: main.h };
  const timeBox: Box = { x: 0, y: plotH, w: plotW, h: TIME_H };
  const bw = plotW / win.count;
  const xOf = (i: number) => (i - win.from + 0.5) * bw;
  const padY = 6;
  const yOf = (p: number) => main.y + padY + ((hi - p) / (hi - lo)) * (main.h - 2 * padY);
  const pOfY = (y: number) => hi - ((y - main.y - padY) / (main.h - 2 * padY)) * (hi - lo);

  // Background + grid.
  ctx.fillStyle = 'rgba(10,14,20,.55)';
  ctx.fillRect(0, 0, plotW, main.h);
  ctx.strokeStyle = 'rgba(255,255,255,.05)';
  ctx.lineWidth = 1;
  const ticks = niceTicks(lo, hi, Math.max(2, Math.floor(main.h / 46)));
  ctx.beginPath();
  for (const t of ticks) {
    const y = Math.round(yOf(t)) + 0.5;
    if (y < main.y || y > main.y + main.h) continue;
    ctx.moveTo(0, y);
    ctx.lineTo(plotW, y);
  }
  ctx.stroke();

  // Time axis ticks (aligned in local time; one label per step boundary between bars).
  ctx.font = FONT;
  const tz = -new Date(last.t).getTimezoneOffset() * 60_000;
  const labelW = ctx.measureText('30 Dec').width;
  const step = timeStep(bw / v.tf.ms, labelW, v.tf.ms);
  ctx.beginPath();
  for (let i = Math.max(1, i0); i <= i1; i++) {
    const a = Math.floor((c[i].t + tz) / step);
    const b = Math.floor((c[i - 1].t + tz) / step);
    if (a === b) continue;
    const x = Math.round(xOf(i)) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, plotH);
    const t = mkText(ctx, [fmtAxisTime(c[i].t, step)], x, plotH + 3, { align: 'center', prio: 31, clip: timeBox, color: '#8b949e', lineH: 11 });
    if (t) texts.push(t);
  }
  ctx.stroke();

  ctx.save();
  ctx.beginPath();
  ctx.rect(main.x, main.y, main.w, main.h);
  ctx.clip();

  // Volume.
  if (cfg.show.vol && vmax > 0) {
    const vh = main.h * 0.18;
    const vw = Math.max(1, bw * 0.7);
    for (let i = i0; i <= i1; i++) {
      const k = c[i];
      const hh = (k.v / vmax) * vh;
      ctx.fillStyle = k.c >= k.o ? 'rgba(38,166,154,.28)' : 'rgba(239,83,80,.28)';
      ctx.fillRect(xOf(i) - vw / 2, main.y + main.h - hh, vw, hh);
    }
  }

  // Key levels: discount / premium shading, buyer-demand + supply bands, POC / VAH / VAL, fair value, equilibrium.
  if (cfg.show.keys) ensureSignal(v);
  const sig = cfg.show.keys ? v.sig : undefined;
  const keyLines: Array<{ price: number; label: string; color: string; prio: number }> = [];
  if (sig) {
    const fv = sig.fv;
    const yc = (p: number) => Math.max(main.y, Math.min(main.y + main.h, yOf(p)));
    if (fv.swingHi > fv.swingLo) {
      ctx.fillStyle = 'rgba(38,166,154,.035)';
      ctx.fillRect(0, yc(fv.eq), plotW, yc(fv.swingLo) - yc(fv.eq));
      ctx.fillStyle = 'rgba(239,83,80,.025)';
      ctx.fillRect(0, yc(fv.swingHi), plotW, yc(fv.eq) - yc(fv.swingHi));
    }
    // Supply first (dimmer, behind), then buyer zones on top.
    const zones = [...sig.levels].sort((a, b) => (a.kind === b.kind ? a.strength - b.strength : a.kind === 'supply' ? -1 : 1));
    zones.forEach((z) => {
      if (z.hi < lo || z.lo > hi) return;
      const y0 = yc(z.hi);
      const y1 = yc(z.lo);
      ctx.fillStyle = zoneFill(z.kind, z.strength);
      ctx.fillRect(0, y0, plotW, Math.max(1, y1 - y0));
      const target = z === sig.nearestDemand;
      ctx.strokeStyle = z.kind === 'demand' ? `rgba(38,166,154,${target ? 0.9 : 0.45})` : 'rgba(239,83,80,.3)';
      ctx.lineWidth = target ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(y0) + 0.5);
      ctx.lineTo(plotW, Math.round(y0) + 0.5);
      ctx.moveTo(0, Math.round(y1) + 0.5);
      ctx.lineTo(plotW, Math.round(y1) + 0.5);
      ctx.stroke();
      ctx.lineWidth = 1;
    });
    if (Number.isFinite(fv.poc)) keyLines.push({ price: fv.poc, label: 'POC', color: '#ffa726', prio: 0 });
    if (Number.isFinite(fv.vah)) keyLines.push({ price: fv.vah, label: 'VAH', color: 'rgba(255,167,38,.7)', prio: 2 });
    if (Number.isFinite(fv.val)) keyLines.push({ price: fv.val, label: 'VAL', color: 'rgba(255,167,38,.7)', prio: 2 });
    if (Number.isFinite(sig.fair)) keyLines.push({ price: sig.fair, label: 'Fair', color: '#ce93d8', prio: 1 });
    if (Number.isFinite(fv.eq)) keyLines.push({ price: fv.eq, label: 'EQ 50%', color: 'rgba(200,200,200,.55)', prio: 3 });
    for (const L of keyLines) {
      if (L.price < lo || L.price > hi) continue;
      const y = Math.round(yOf(L.price)) + 0.5;
      ctx.strokeStyle = L.color;
      ctx.setLineDash(L.label === 'POC' ? [] : L.label === 'Fair' ? [6, 3] : [2, 4]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // Candles.
  const bodyW = Math.max(1, Math.min(bw * 0.7, 18));
  for (let i = i0; i <= i1; i++) {
    const k = c[i];
    const x = xOf(i);
    const col = k.c >= k.o ? UP : DN;
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, yOf(k.h));
    ctx.lineTo(Math.round(x) + 0.5, yOf(k.l));
    ctx.stroke();
    const yo = yOf(k.o);
    const yc = yOf(k.c);
    ctx.fillRect(x - bodyW / 2, Math.min(yo, yc), bodyW, Math.max(1, Math.abs(yc - yo)));
  }

  // Overlays.
  const closes = c.map((k) => k.c);
  const series: Array<[string, number[], string]> = [];
  if (cfg.show.ema20) series.push(['EMA20', emaSeries(closes, 20), '#ffb74d']);
  if (cfg.show.ema50) series.push(['EMA50', emaSeries(closes, 50), '#ba68c8']);
  if (cfg.show.vwap) series.push(['VWAP', vwapSeries(c, v.tf.ms < 86_400_000 ? 86_400_000 : 0), '#4fc3f7']);
  for (const [, s, col] of series) {
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    let pen = false;
    for (let i = i0; i <= i1; i++) {
      const val = s[i];
      if (!Number.isFinite(val)) {
        pen = false;
        continue;
      }
      if (pen) ctx.lineTo(xOf(i), yOf(val));
      else ctx.moveTo(xOf(i), yOf(val));
      pen = true;
    }
    ctx.stroke();
  }
  ctx.lineWidth = 1;

  // Swap bubbles.
  if (cfg.show.swaps && v.swaps.length) {
    const idx = new Map<number, number>();
    for (let i = i0; i <= i1; i++) idx.set(c[i].t, i);
    for (const b of swapBubbles(v.swaps, c, v.tf.ms)) {
      const i = idx.get(b.t);
      if (i === undefined) continue;
      ctx.beginPath();
      ctx.arc(xOf(i), yOf(b.price), b.r, 0, Math.PI * 2);
      ctx.fillStyle = b.side === 'buy' ? 'rgba(38,166,154,.32)' : 'rgba(239,83,80,.32)';
      ctx.fill();
      ctx.strokeStyle = b.side === 'buy' ? 'rgba(38,166,154,.9)' : 'rgba(239,83,80,.9)';
      ctx.stroke();
    }
  }

  // Levels (lines inside the plot) + current price line.
  const levels = cfg.show.levels ? v.levels : [];
  for (const L of levels) {
    if (L.price < lo || L.price > hi) continue;
    const y = Math.round(yOf(L.price)) + 0.5;
    ctx.strokeStyle = L.color;
    ctx.setLineDash(L.dash ? [5, 4] : []);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(plotW, y);
    ctx.stroke();
  }
  ctx.setLineDash([2, 3]);
  ctx.strokeStyle = last.c >= last.o ? UP : DN;
  const yLast = Math.round(yOf(last.c)) + 0.5;
  ctx.beginPath();
  ctx.moveTo(0, yLast);
  ctx.lineTo(plotW, yLast);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();

  // Axis tags: current price + levels, spread so they never overlap (offscreen levels pinned to the edge with an arrow).
  const tagH = 15;
  const tagItems = [{ y: yOf(last.c), prio: 0 }, ...levels.map((L) => ({ y: Math.max(main.y, Math.min(main.y + main.h, yOf(L.price))), prio: L.prio }))];
  const ys = spreadLabels(tagItems, tagH + 1, main.y, main.y + main.h);
  if (Number.isFinite(ys[0])) {
    const t = mkText(ctx, [fmtPrice(last.c)], plotW + 2, ys[0], { valign: 'middle', prio: 1, clip: axisBox, bg: last.c >= last.o ? UP : DN, color: '#fff', font: FONT_B, lineH: 9, pad: 3 });
    if (t) texts.push(t);
  }
  levels.forEach((L, k) => {
    const y = ys[k + 1];
    if (!Number.isFinite(y)) return;
    const off = L.price > hi ? '↑ ' : L.price < lo ? '↓ ' : '';
    const tag = mkText(ctx, [fmtPrice(L.price)], plotW + 2, y, { valign: 'middle', prio: 4 + L.prio, clip: axisBox, bg: L.color, color: '#0d1117', font: FONT_B, lineH: 9, pad: 3 });
    const name = mkText(ctx, [off + L.label], plotW - 4, y, { align: 'right', valign: 'middle', prio: 10 + L.prio, clip: main, bg: 'rgba(13,17,23,.78)', color: L.color, font: FONT_S, lineH: 9, pad: 3 });
    if (tag) texts.push(tag);
    if (name) texts.push(name);
  });

  // Price tick labels.
  for (const t of ticks) {
    const y = yOf(t);
    if (y < main.y + 6 || y > main.y + main.h - 6) continue;
    const tt = mkText(ctx, [fmtPrice(t)], plotW + 5, y, { valign: 'middle', prio: 30, clip: axisBox, color: '#8b949e', lineH: 11 });
    if (tt) texts.push(tt);
  }

  // Key-level labels: band labels at the left ("Buyers waiting 72 · accumulating"), line labels at the right, footnote.
  if (sig) {
    ctx.font = FONT_S;
    let rank = 0;
    for (const z of sig.levels) {
      if (z.hi < lo || z.lo > hi) continue;
      const y = (yOf(z.hi) + yOf(z.lo)) / 2;
      const st = z.acc && z.acc.state !== 'neutral' ? ` · ${z.acc.state === 'new' ? 'untested' : z.acc.state}` : '';
      const txt = fit(ctx, `${z.label}${st}`, Math.max(40, main.w * 0.5));
      const t = mkText(ctx, [txt], 6, y, { valign: 'middle', prio: 12 + rank++, clip: main, bg: 'rgba(13,17,23,.72)', color: z.kind === 'demand' ? '#4db6ac' : 'rgba(239,154,154,.85)', font: FONT_S, lineH: 9, pad: 3 });
      if (t) texts.push(t);
    }
    for (const L of keyLines) {
      if (L.price < lo || L.price > hi) continue;
      const t = mkText(ctx, [L.label], plotW - 4, yOf(L.price), { align: 'right', valign: 'middle', prio: 22 + L.prio, clip: main, bg: 'rgba(13,17,23,.72)', color: L.color, font: FONT_S, lineH: 9, pad: 2 });
      if (t) texts.push(t);
    }
    const note = fit(ctx, 'Key levels: estimated supply / demand, not an order book · Not financial advice', main.w - 12);
    const nt = mkText(ctx, [note], 6, main.y + main.h - 3, { valign: 'bottom', prio: 40, clip: main, color: 'rgba(139,148,158,.75)', font: FONT_S, lineH: 10, pad: 1 });
    if (nt) texts.push(nt);
  }

  // RSI pane.
  if (showRsi) {
    const rs = rsiSeries(closes, 14);
    const yR = (r: number) => rsiBox.y + 4 + ((100 - r) / 100) * (rsiBox.h - 8);
    ctx.fillStyle = 'rgba(10,14,20,.55)';
    ctx.fillRect(rsiBox.x, rsiBox.y, rsiBox.w, rsiBox.h);
    ctx.fillStyle = 'rgba(126,87,194,.08)';
    ctx.fillRect(0, yR(70), plotW, yR(30) - yR(70));
    ctx.strokeStyle = 'rgba(255,255,255,.12)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    for (const lv of [30, 70]) {
      ctx.moveTo(0, Math.round(yR(lv)) + 0.5);
      ctx.lineTo(plotW, Math.round(yR(lv)) + 0.5);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.save();
    ctx.beginPath();
    ctx.rect(rsiBox.x, rsiBox.y, rsiBox.w, rsiBox.h);
    ctx.clip();
    ctx.strokeStyle = '#b39ddb';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    let pen = false;
    for (let i = i0; i <= i1; i++) {
      const r = rs[i];
      if (!Number.isFinite(r)) {
        pen = false;
        continue;
      }
      if (pen) ctx.lineTo(xOf(i), yR(r));
      else ctx.moveTo(xOf(i), yR(r));
      pen = true;
    }
    ctx.stroke();
    ctx.restore();
    ctx.lineWidth = 1;
    const rsiAxis: Box = { x: plotW, y: rsiBox.y, w: aw, h: rsiBox.h };
    for (const lv of [30, 70]) {
      const t = mkText(ctx, [String(lv)], plotW + 5, yR(lv), { valign: 'middle', prio: 30, clip: rsiAxis, color: '#8b949e', lineH: 11 });
      if (t) texts.push(t);
    }
    ctx.font = FONT_S;
    const rl = rs[Math.min(n - 1, i1)];
    const t = mkText(ctx, [fit(ctx, `RSI 14  ${Number.isFinite(rl) ? rl.toFixed(1) : '—'}`, plotW - 12)], 6, rsiBox.y + 3, { prio: 20, clip: rsiBox, color: '#b39ddb', font: FONT_S, lineH: 11 });
    if (t) texts.push(t);
  }

  // Crosshair.
  const hv = v.hover;
  let hoverIdx = -1;
  if (hv && !v.drag?.moved && hv.x >= 0 && hv.x < plotW && hv.y >= 0 && hv.y < plotH) {
    hoverIdx = Math.max(i0, Math.min(i1, Math.floor(win.from + hv.x / bw)));
    const x = Math.round(xOf(hoverIdx)) + 0.5;
    const inMain = hv.y >= main.y && hv.y <= main.y + main.h;
    ctx.strokeStyle = 'rgba(255,255,255,.35)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, plotH);
    if (inMain) {
      ctx.moveTo(0, Math.round(hv.y) + 0.5);
      ctx.lineTo(plotW, Math.round(hv.y) + 0.5);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    if (inMain) {
      const t = mkText(ctx, [fmtPrice(pOfY(hv.y))], plotW + 2, Math.max(main.y + 8, Math.min(main.y + main.h - 8, hv.y)), { valign: 'middle', prio: 0, clip: axisBox, bg: '#30363d', color: '#fff', font: FONT_B, lineH: 9, pad: 3 });
      if (t) texts.push(t);
    }
    ctx.font = FONT;
    const label = fmtFullTime(c[hoverIdx].t);
    const tw = ctx.measureText(label).width + 6;
    const tt = mkText(ctx, [label], Math.max(tw / 2, Math.min(plotW - tw / 2, x)), plotH + 2, { align: 'center', prio: 0, clip: timeBox, bg: '#30363d', color: '#fff', lineH: 11, pad: 2 });
    if (tt) texts.push(tt);
  }

  // Legend (top-left): token · tf · OHLC of the hovered (else last) bar, then indicator values.
  const li = hoverIdx >= 0 ? hoverIdx : n - 1;
  const k = c[li];
  const chg = k.o > 0 ? ((k.c - k.o) / k.o) * 100 : 0;
  ctx.font = FONT_B;
  const legend1 = fit(ctx, `${v.pair.symbol}/${v.pair.quoteSymbol || '?'} · ${v.tf.id} · O ${fmtPrice(k.o)} H ${fmtPrice(k.h)} L ${fmtPrice(k.l)} C ${fmtPrice(k.c)} (${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%) · Vol ${fmtUsd(k.v)}`, main.w - 14);
  const l1 = mkText(ctx, [legend1], 6, 4, { prio: 2, clip: main, color: '#e6edf3', font: FONT_B, lineH: 12 });
  if (l1) texts.push(l1);
  ctx.font = FONT_S;
  const ind = series.map(([name, s]) => `${name} ${fmtPrice(s[li])}`).join('  ');
  const parts = [ind, v.swaps.length ? `${v.swaps.length} swaps` : '', cfg.show.levels ? v.levelNote : ''].filter(Boolean).join('  · ');
  const l2 = mkText(ctx, [fit(ctx, parts, main.w - 14)], 6, 20, { prio: 3, clip: main, color: '#8b949e', font: FONT_S, lineH: 11 });
  if (l2) texts.push(l2);

  // OHLCV tooltip next to the cursor (flipped to stay inside the plot, kept below the legend).
  if (hoverIdx >= 0 && hv) {
    const lines = [fmtFullTime(k.t), `O ${fmtPrice(k.o)}`, `H ${fmtPrice(k.h)}`, `L ${fmtPrice(k.l)}`, `C ${fmtPrice(k.c)}  ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`, `Vol ${fmtUsd(k.v)}`];
    const tip = mkText(ctx, lines, 0, 0, { prio: 0, clip: main, bg: 'rgba(22,27,34,.94)', border: 'rgba(255,255,255,.18)', font: FONT, lineH: 13, pad: 5 });
    if (tip) {
      const bx = tip.box;
      let x = hv.x + 14;
      if (x + bx.w > main.w - 2) x = hv.x - 14 - bx.w;
      x = Math.max(2, x);
      const y = Math.max(36, Math.min(hv.y + 14, main.y + main.h - bx.h - 2));
      tip.box = { ...bx, x: Math.round(x), y: Math.round(y) };
      texts.push(tip);
    }
  }

  finishText(v, texts);
}

/** Places every label without overlap (priority order, clip-aware) and draws the accepted ones. */
function finishText(v: View, texts: Txt[]): void {
  const ctx = v.ctx;
  const ok = placeLabels(texts.map((t) => ({ box: t.box, clip: t.clip, prio: t.prio })));
  v.labels = ok.map((i) => texts[i].box);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  for (const i of ok) {
    const t = texts[i];
    const b = t.box;
    if (t.bg) {
      ctx.fillStyle = t.bg;
      ctx.beginPath();
      ctx.roundRect(b.x, b.y, b.w, b.h, 3);
      ctx.fill();
      if (t.border) {
        ctx.strokeStyle = t.border;
        ctx.stroke();
      }
    }
    ctx.font = t.font;
    ctx.fillStyle = t.color;
    t.lines.forEach((l, j) => ctx.fillText(l, b.x + t.pad, b.y + t.pad + j * t.lineH + (t.lineH > 11 ? 1 : 0)));
  }
}

// ── Mount ──────────────────────────────────────────────────────────────────

const CSS = `
.cc-root{display:flex;flex-direction:column;gap:6px;height:100%;min-height:0;font:12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:6px;box-sizing:border-box;overflow:auto}
.cc-bar,.cc-tools{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:5px 6px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(10px);flex:none;min-width:0}
.cc-root input,.cc-root select{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:3px 6px;font:inherit;min-width:0}
.cc-q{flex:1 1 180px;min-width:120px}
.cc-chain{max-width:130px}
.cc-go{background:linear-gradient(135deg,#26a69a,#00897b);border:0;color:#fff;border-radius:8px;padding:4px 12px;font-weight:600;cursor:pointer}
.cc-tok{flex:1 1 220px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cc-px{margin-left:4px}.cc-up{color:#26a69a}.cc-dn{color:#ef5350}.cc-mut{opacity:.62}.cc-pad{padding:6px}
.cc-cb{font-size:10px;padding:0 5px;border-radius:6px;background:rgba(66,165,245,.15);color:#90caf9}
.cc-seg{display:flex;flex-wrap:wrap;gap:2px;padding:2px;border-radius:8px;background:rgba(0,0,0,.2)}
.cc-seg button,.cc-acts button{background:transparent;border:1px solid transparent;color:inherit;border-radius:6px;padding:2px 7px;cursor:pointer;font:inherit;font-size:11px;white-space:nowrap;opacity:.75}
.cc-seg button.on{background:rgba(38,166,154,.28);border-color:rgba(38,166,154,.45);opacity:1;font-weight:600}
.cc-seg button:hover,.cc-acts button:hover{background:rgba(255,255,255,.08);opacity:1}
.cc-acts{display:flex;flex-wrap:wrap;gap:4px}
.cc-acts button{background:rgba(255,255,255,.07);border-color:rgba(255,255,255,.12);opacity:1}
.cc-acts button[disabled]{opacity:.4;cursor:default}
.cc-acts .cc-mainbtn{background:linear-gradient(135deg,rgba(66,165,245,.35),rgba(38,166,154,.3));border-color:rgba(66,165,245,.5);font-weight:600}
.cc-sp{flex:1 1 0}
.cc-sig{font-size:11px;font-weight:700;padding:2px 8px;border-radius:7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;min-width:0;cursor:help;border:1px solid transparent}
.cc-sig[hidden]{display:none}
.cc-sig-buy{background:rgba(38,166,154,.25);border-color:rgba(38,166,154,.6);color:#80cbc4}
.cc-sig-wait{background:rgba(255,202,40,.12);border-color:rgba(255,202,40,.4);color:#ffe082}
.cc-sig-avoid{background:rgba(239,83,80,.18);border-color:rgba(239,83,80,.5);color:#ef9a9a}
.cc-res{display:flex;flex-direction:column;gap:2px;max-height:200px;overflow:auto;border-radius:10px;border:1px solid rgba(255,255,255,.07);background:rgba(0,0,0,.25);padding:3px;flex:none}
.cc-res[hidden]{display:none}
.cc-li{display:flex;gap:6px;align-items:center;background:transparent;border:0;color:inherit;text-align:left;padding:4px 6px;border-radius:6px;cursor:pointer;font:inherit;min-width:0;white-space:nowrap}
.cc-li>*{overflow:hidden;text-overflow:ellipsis}.cc-li:hover{background:rgba(255,255,255,.06)}.cc-li .cc-r{margin-left:auto;opacity:.75;flex:none}
.cc-stage{position:relative;flex:1 1 auto;min-height:72px;border-radius:10px;overflow:hidden;border:1px solid rgba(255,255,255,.08);background:linear-gradient(160deg,rgba(30,36,44,.75),rgba(14,18,24,.85))}
.cc-cv{position:absolute;inset:0;display:block;cursor:crosshair}
.cc-foot{display:flex;gap:8px;align-items:center;font-size:11px;flex:none;min-width:0}
.cc-status{flex:1;min-width:0;opacity:.8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cc-nfa{opacity:.55;white-space:nowrap;cursor:help;flex:none}
.cc-win{container-type:inline-size;height:100%;min-height:0}
.cc-as{display:none}
@container (max-width:520px){.cc-nfa{display:none}.cc-sp{display:none}.cc-q{flex-basis:120px}.cc-al{display:none}.cc-as{display:inline}.cc-tools{gap:4px;padding:4px}}
`;

let mounted = false;

/** Opens the chart window on a token ('trademax:coin-chart' {chainId, address, pairAddress?}). */
async function openToken(chainId: string, address: string, pairAddress?: string): Promise<void> {
  openMini('coin-chart');
  for (const v of views) setStatus(v, 'Loading token…');
  const p = await resolvePair(chainId, address, pairAddress);
  if (!p) {
    for (const v of views) setStatus(v, `No DEX pool found for ${address}`);
    return;
  }
  current = p;
  for (const v of views) if (v.body.isConnected) loadPair(v, p);
}

export function mountCoinChart(): void {
  if (mounted) return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'coin-chart', title: '📊 Coin chart', build } }));
  const onOpen = (e: Event) => {
    const d = (e as CustomEvent<{ chainId?: string; address?: string; pairAddress?: string }>).detail;
    if (d?.chainId && d.address) void openToken(String(d.chainId), String(d.address), d.pairAddress ? String(d.pairAddress) : undefined);
  };
  document.addEventListener('trademax:coin-chart', onOpen);
  window.addEventListener('trademax:coin-chart', onOpen);
  // Live-check hook: label boxes of every open chart's last frame (placed without overlap, inside their clip).
  (window as unknown as { __coinChartLabels?: () => Array<{ w: number; h: number; labels: Box[] }> }).__coinChartLabels = () => [...views].map((v) => ({ w: v.w, h: v.h, labels: v.labels }));
  // Live-check hook: the entry signal of every open chart (state, headline, zones, walk-forward).
  (window as unknown as { __coinKeyLevels?: () => unknown[] }).__coinKeyLevels = () =>
    [...views].map((v) => ({
      symbol: v.pair?.symbol,
      tf: v.tf.id,
      state: v.sig?.state,
      headline: v.sig?.headline,
      confidence: v.sig?.confidence,
      reasons: v.sig?.reasons,
      levels: v.sig?.levels.map((z) => ({ kind: z.kind, lo: z.lo, hi: z.hi, strength: z.strength, text: levelText(z) })),
      validation: v.val && { text: v.val.text, demand: v.val.demand, baseline: v.val.baselineDemand, supply: v.val.supply, baselineSupply: v.val.baselineSupply },
    }));
}
