import type { BookSnapshot, PriceGrid, Trade } from '../core/types';
import type { Fill, Position } from '../exec/paper';
import type { MarketFeed } from '../feeds/feed';
import type { StrategyEvent } from '../strategy/creamer';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { AlgoKind, AlgoRunner, AlgoSpec, ChildOrder, simulateAlgo, volumeProfile } from '../quant/arb/execAlgos';
import { ImbSample, imbalanceForwardCorr, leadLag, microprice, midPrice, QueueEstimator, weightedImbalance } from '../quant/arb/micro';
import { DEFAULT_MM, MarketMakerSim, MmConfig, MmEvent } from '../quant/arb/mmSim';
import { streamTrades, TradeVenue } from '../quant/arb/venues';
import { bpsF, button, canvas, field, h, kv, lineChart, note, num, numInput, pct, section, Section, select, signCls, SortTable } from './arbDeskKit';
import { maxOf, minOf } from '../core/arrayStats';

/** The slice of the app the desk needs (structural, so a console stub works). */
export interface ArbApp {
  feed?: Pick<MarketFeed, 'name' | 'symbol' | 'onTrade' | 'onBook'>;
  broker?: ArbBroker;
  /** Per-source order router (PAPER unless the user routed "Exec algos" live in Live trading). */
  router?: { for(source: string): ArbBroker };
  dom?: { book?: BookSnapshot };
  grid?: PriceGrid;
  pushEvent?(e: StrategyEvent): void;
}

export interface ArbBroker {
  marketChild?(side: 'long' | 'short', qty: number, tag: string): boolean;
  onFill(cb: (f: Fill) => void): void;
  position?: Position;
  flatten(reason: string): void;
  readonly isLive?: boolean;
}

/** The exec-algo broker: the router's 'algo' source (paper by default), else the app's paper broker. */
export function algoBroker(app: ArbApp): ArbBroker | undefined {
  return app.router?.for('algo') ?? app.broker;
}

/**
 * Fans the app's live feed and paper-broker fills out to the desk. The feed and broker are replaced on every
 * reconnect, so `poll()` re-subscribes when they change (old subscriptions are ignored via an identity check).
 */
export class LiveTap {
  readonly onTrade = new Set<(t: Trade) => void>();
  readonly onBook = new Set<(b: BookSnapshot) => void>();
  readonly onFill = new Set<(f: Fill) => void>();
  /** Recent events (book + trades) for offline replays (MM sim, algo sim). */
  readonly events: MmEvent[] = [];
  readonly trades: Trade[] = [];
  lastBook?: BookSnapshot;
  private feed?: object;
  private broker?: object;

  constructor(readonly app: ArbApp) {}

  poll(): void {
    const f = this.app.feed;
    if (f && f !== this.feed) {
      this.feed = f;
      this.events.length = 0;
      this.trades.length = 0;
      f.onTrade((t) => {
        if (this.app.feed !== f) return;
        this.trades.push(t);
        if (this.trades.length > 20_000) this.trades.splice(0, 5_000);
        this.push({ kind: 'trade', trade: t });
        for (const cb of this.onTrade) cb(t);
      });
      f.onBook((b) => {
        if (this.app.feed !== f) return;
        this.lastBook = b;
        this.push({ kind: 'book', book: b });
        for (const cb of this.onBook) cb(b);
      });
    }
    const br = algoBroker(this.app);
    if (br && br !== this.broker) {
      this.broker = br;
      br.onFill((x) => {
        if (algoBroker(this.app) !== br) return;
        for (const cb of this.onFill) cb(x);
      });
    }
  }

  private lastBookEvt = 0;
  private push(e: MmEvent): void {
    // Books are throttled to 10/s in the recording to bound memory.
    if (e.kind === 'book') {
      if (e.book.ts - this.lastBookEvt < 100) return;
      this.lastBookEvt = e.book.ts;
    }
    this.events.push(e);
    if (this.events.length > 40_000) this.events.splice(0, 10_000);
  }

  book(): BookSnapshot | undefined {
    return this.lastBook ?? this.app.dom?.book;
  }
}

const feedLabel = (app: ArbApp) => (app.feed ? `${app.feed.name} ${app.feed.symbol}` : 'no live feed');

// ── Execution algos ──────────────────────────────────────────────────────────

export function execSection(parent: HTMLElement, tap: LiveTap): { section: Section; tick: () => void } {
  const app = tap.app;
  const s = section(parent, 'Execution algos (paper)', {
    hint: 'Schedulers that send PAPER child orders to the app\'s paper broker on the live feed (fills at the next trade ± broker slippage). Never routed to a real venue. The paper broker holds one position: children add to a same-side position and are rejected against an opposite one (flatten first).',
  });
  const algo = select([['twap', 'TWAP'], ['vwap', 'VWAP (intraday profile)'], ['pov', 'POV (% of tape)'], ['iceberg', 'Iceberg'], ['is', 'Implementation shortfall']], 'twap');
  const side = select([['buy', 'Buy'], ['sell', 'Sell']], 'buy');
  const qty = numInput(1, 'any', 60);
  const mins = numInput(5, '1', 44);
  const slices = numInput(10, '1', 40);
  const lot = numInput(0.001, 'any', 56);
  const maxChild = numInput(0.25, 'any', 56);
  const pov = numInput(10, '1', 40);
  const show = numInput(0.1, 'any', 56);
  const urg = numInput(2, '0.5', 40);
  const limit = h('input', { type: 'number', step: 'any', placeholder: 'none' });
  limit.style.width = '72px';
  for (const [l, el] of [['Algo', algo], ['Side', side], ['Qty', qty], ['Minutes', mins], ['Slices', slices], ['Lot', lot], ['Max child', maxChild], ['POV %', pov], ['Show', show], ['Urgency κT', urg], ['Limit', limit]] as const) field(s.tools, l, el);
  let profile: number[] = [];
  const profMsg = h('span', { class: 'arbField', text: 'VWAP profile: flat' });
  const startBtn = button('Start (paper)', () => start(), 'primary');
  const stopBtn = button('Stop', () => stop());
  s.tools.append(
    button('Load VWAP profile', () => void loadProfile()),
    profMsg,
    startBtn,
    stopBtn,
    button('Simulate on recorded tape', () => simulate()),
    button('Flatten paper position', () => algoBroker(app)?.flatten('Arb desk flatten'), 'danger'),
  );
  const feedMsg = note(s.body, '');
  const bar = h('div', { class: 'arbProgress' }, h('div'));
  s.body.append(bar);
  const stats = kv(s.body);
  const kids = new SortTable<ChildOrder & { price?: number }>(
    s.body,
    [
      { key: 'ts', label: 'Time', val: (r) => r.ts, fmt: (r) => new Date(r.ts).toLocaleTimeString() },
      { key: 'tag', label: 'Child', val: (r) => r.tag },
      { key: 'qty', label: 'Qty', val: (r) => r.qty, fmt: (r) => num(r.qty, 4) },
      { key: 'px', label: 'Fill', val: (r) => r.price ?? NaN, fmt: (r) => (r.price ? num(r.price, 2) : 'pending') },
    ],
    { sortKey: 'ts', maxRows: 100 },
  );
  const simOut = kv(s.body);

  let runner: AlgoRunner | undefined;
  const fillPx = new Map<string, number>();
  let n = 0;

  const spec = (): AlgoSpec => ({
    algo: algo.value as AlgoKind,
    side: side.value as 'buy' | 'sell',
    qty: Number(qty.value) || 0,
    durationMs: (Number(mins.value) || 1) * 60_000,
    slices: Number(slices.value) || 1,
    lot: Number(lot.value) || undefined,
    maxChild: Number(maxChild.value) || undefined,
    participation: (Number(pov.value) || 10) / 100,
    showSize: Number(show.value) || undefined,
    urgency: Number(urg.value),
    profile: profile.length ? profile : undefined,
    limitPrice: limit.value === '' ? undefined : Number(limit.value),
  });

  async function loadProfile(): Promise<void> {
    const f = app.feed as MarketFeed | undefined;
    if (!f || !app.grid || !hasHistory(f)) {
      profMsg.textContent = 'VWAP profile: no candle history for this feed (flat)';
      return;
    }
    profMsg.textContent = 'VWAP profile: loading…';
    try {
      const bars = await fetchHistoryBars(f, 30 * 60_000, app.grid, 48 * 10);
      profile = volumeProfile(bars.map((b) => ({ t: b.start, v: b.volume })), 30 * 60_000);
      const peak = profile.indexOf(maxOf(profile));
      profMsg.textContent = `VWAP profile: ${bars.length} × 30 min bars, peak ${String(Math.floor(peak / 2)).padStart(2, '0')}:${peak % 2 ? '30' : '00'} UTC`;
    } catch (e) {
      profMsg.textContent = `VWAP profile failed (${e instanceof Error ? e.message : e}); flat`;
    }
  }

  function start(): void {
    const b = algoBroker(app);
    if (!b?.marketChild) {
      feedMsg.textContent = 'No paper broker with child-order support on this app object.';
      return;
    }
    if (runner && !runner.stats().done && !runner.stopped) return;
    const sp = spec();
    if (!(sp.qty > 0)) return;
    const id = `arb-${sp.algo}-${++n}`;
    fillPx.clear();
    runner = new AlgoRunner(sp, (sd, q, tag) => {
      const ok = algoBroker(app)?.marketChild?.(sd === 'buy' ? 'long' : 'short', q, tag) ?? false;
      if (!ok) feedMsg.textContent = `Child ${tag} rejected by the paper broker (opposite position open?)`;
      return ok;
    }, id);
    app.pushEvent?.({ ts: Date.now(), level: 'info', text: `[Arb desk] paper ${sp.algo.toUpperCase()} ${sp.side} ${sp.qty} started` });
    tick();
  }

  function stop(): void {
    if (runner) runner.stopped = true;
  }

  tap.onTrade.add((t) => runner?.onTrade(t));
  tap.onFill.add((f) => {
    const r = runner;
    if (!r || f.kind !== 'entry' || !f.reason?.startsWith(`${r.id}#`)) return;
    fillPx.set(f.reason, f.price);
    r.onFill(f.price, f.qty);
    if (r.stats().done) app.pushEvent?.({ ts: f.ts, level: 'info', text: `[Arb desk] paper ${r.spec.algo.toUpperCase()} done: avg ${r.stats().avgFill?.toFixed(2)}` });
  });

  function simulate(): void {
    const tr = tap.trades;
    if (tr.length < 20) {
      simOut([['Offline sim', `need recorded trades (have ${tr.length}); keep the tab open on a live feed`]]);
      return;
    }
    const sp = spec();
    const span = tr[tr.length - 1].ts - tr[0].ts;
    const r = simulateAlgo(tr, { ...sp, durationMs: Math.min(sp.durationMs, span * 0.8) }, 0);
    const st = r.stats();
    simOut([
      ['Offline sim trades', String(tr.length)],
      ['Children', String(st.children)],
      ['Filled', num(st.filled, 4)],
      ['Avg fill', num(st.avgFill ?? NaN, 2)],
      ['vs arrival', bpsF(st.slipVsArrivalBps ?? NaN, 2), signCls(-(st.slipVsArrivalBps ?? 0))],
      ['vs VWAP', bpsF(st.slipVsVwapBps ?? NaN, 2), signCls(-(st.slipVsVwapBps ?? 0))],
    ]);
  }

  function tick(): void {
    const ab = algoBroker(app);
    const ap = ab?.position;
    feedMsg.textContent = `Live feed: ${feedLabel(app)} · ${ab?.isLive ? 'LIVE' : 'paper'} position: ${ap ? `${ap.side} ${num(ap.qty, 4)} @ ${num(ap.entry, 2)}` : 'flat'}`;
    if (!runner) return;
    const st = runner.stats();
    (bar.firstChild as HTMLDivElement).style.width = `${Math.min(100, st.progress * 100)}%`;
    stats([
      ['Status', runner.stopped ? 'stopped' : st.done ? 'done' : 'working'],
      ['Sent / filled', `${num(st.sent, 4)} / ${num(st.filled, 4)}`],
      ['Remaining', num(st.remaining, 4)],
      ['Children', String(st.children)],
      ['Arrival', num(st.arrival ?? NaN, 2)],
      ['Avg fill', num(st.avgFill ?? NaN, 2)],
      ['Market VWAP', num(st.marketVwap ?? NaN, 2)],
      ['Slip vs arrival', bpsF(st.slipVsArrivalBps ?? NaN, 2), signCls(-(st.slipVsArrivalBps ?? 0))],
      ['Slip vs VWAP', bpsF(st.slipVsVwapBps ?? NaN, 2), signCls(-(st.slipVsVwapBps ?? 0))],
    ]);
    kids.set(runner.children.map((c) => ({ ...c, price: fillPx.get(c.tag) })));
  }
  return { section: s, tick };
}

// ── Microstructure ───────────────────────────────────────────────────────────

export function microSection(parent: HTMLElement, tap: LiveTap): { section: Section; tick: () => void } {
  const app = tap.app;
  const s = section(parent, 'Microstructure', {
    hint: 'Live from the app feed\'s book snapshots and trades: top-N weighted imbalance, microprice, and whether imbalance predicts the next mid move. Queue position is for a VIRTUAL resting order (the paper broker has no limit orders). Lead-lag opens one-off public trade sockets on two venues.',
  });
  const levels = numInput(5, '1', 40);
  const decay = numInput(0.7, '0.05', 44);
  field(s.tools, 'Levels', levels);
  field(s.tools, 'Decay', decay);
  const live = kv(s.body);
  const chart = canvas(s.body, 130);
  s.body.append(h('div', { class: 'arbSub', text: 'Predictive check: corr(imbalance_t, mid_{t+h} − mid_t)' }));
  const pred = new SortTable<{ h: number; n: number; corr: number; hit: number }>(s.body, [
    { key: 'h', label: 'Horizon', val: (r) => r.h, fmt: (r) => `${r.h / 1000}s` },
    { key: 'n', label: 'Samples', val: (r) => r.n },
    { key: 'corr', label: 'Corr', val: (r) => r.corr, fmt: (r) => num(r.corr, 3), cls: (r) => (r.corr > 0.1 ? 'hot' : '') },
    { key: 'hit', label: 'Sign hit', val: (r) => r.hit, fmt: (r) => pct(r.hit, 1) },
  ]);

  const samples: ImbSample[] = [];
  let lastSample = 0;
  tap.onBook.add((b) => {
    if (b.ts - lastSample < 100) return;
    lastSample = b.ts;
    const mid = midPrice(b);
    if (!Number.isFinite(mid)) return;
    samples.push({ ts: b.ts, imb: weightedImbalance(b, Number(levels.value) || 5, Number(decay.value) || 0.7), mid });
    if (samples.length > 12_000) samples.splice(0, 2_000);
    queue?.onBook(b);
  });
  tap.onTrade.add((t) => queue?.onTrade(t));

  // Queue estimator
  s.body.append(h('div', { class: 'arbSub', text: 'Queue position (virtual resting order)' }));
  const qt = h('div', { class: 'arbTools' });
  s.body.append(qt);
  const qSide = select([['bid', 'Bid'], ['ask', 'Ask']], 'bid');
  const qLevel = numInput(0, '1', 40);
  const qSize = numInput(0.1, 'any', 56);
  field(qt, 'Side', qSide);
  field(qt, 'Level (0 = best)', qLevel);
  field(qt, 'Size', qSize);
  let queue: QueueEstimator | undefined;
  let queue0 = 0;
  qt.append(
    button('Place virtual order', () => {
      const b = tap.book();
      const lv = b ? (qSide.value === 'bid' ? b.bids : b.asks)[Math.max(0, Number(qLevel.value) || 0)] : undefined;
      if (!b || !lv) return void (qOut([['Queue', 'no book yet']]));
      queue = new QueueEstimator(qSide.value as 'bid' | 'ask', lv[0], Number(qSize.value) || 0.1, b);
      queue0 = queue.ahead;
    }),
    button('Cancel', () => (queue = undefined)),
  );
  const qOut = kv(s.body);

  // Lead-lag
  s.body.append(h('div', { class: 'arbSub', text: 'Cross-venue lead-lag (trade prints, local receive clock)' }));
  const lt = h('div', { class: 'arbTools' });
  s.body.append(lt);
  const venues: Array<[string, string]> = [['Hyperliquid', 'Hyperliquid'], ['OKX', 'OKX'], ['Deribit', 'Deribit'], ['Bitstamp', 'Bitstamp']];
  const llCoin = select([['BTC', 'BTC'], ['ETH', 'ETH']], 'BTC');
  const va = select(venues, 'Hyperliquid');
  const vb = select(venues, 'OKX');
  const dur = numInput(60, '10', 48);
  const bucket = numInput(250, '50', 52);
  const maxLag = numInput(12, '1', 40);
  for (const [l, el] of [['Coin', llCoin], ['A', va], ['B', vb], ['Seconds', dur], ['Bucket ms', bucket], ['Max lag', maxLag]] as const) field(lt, l, el);
  const llMsg = note(s.body, '');
  const llChart = canvas(s.body, 120);
  let llStop: (() => void) | undefined;
  lt.append(
    button('Run', () => {
      llStop?.();
      const A: Array<[number, number]> = [];
      const B: Array<[number, number]> = [];
      const errs: string[] = [];
      const coin = llCoin.value;
      const a = va.value as TradeVenue;
      const b = vb.value as TradeVenue;
      const stopA = streamTrades(a, coin, (t, p) => A.push([t, p]), (m) => errs.push(m));
      const stopB = streamTrades(b, coin, (t, p) => B.push([t, p]), (m) => errs.push(m));
      const end = Date.now() + (Number(dur.value) || 60) * 1000;
      const timer = setInterval(() => {
        llMsg.textContent = `Collecting ${a}: ${A.length} prints, ${b}: ${B.length} prints · ${Math.max(0, Math.round((end - Date.now()) / 1000))}s left ${errs.length ? '· ' + [...new Set(errs)].join('; ') : ''}`;
        if (Date.now() < end) return;
        finish();
      }, 500);
      const finish = () => {
        clearInterval(timer);
        stopA();
        stopB();
        llStop = undefined;
        const r = leadLag(A, B, Number(bucket.value) || 250, Number(maxLag.value) || 12, [a, b]);
        llMsg.textContent = `${a} ${A.length} / ${b} ${B.length} prints → ${r.verdict}${Number.isFinite(r.bestCorr) ? ` (peak corr ${r.bestCorr.toFixed(3)})` : ''}${errs.length ? ' · ' + [...new Set(errs)].join('; ') : ''}`;
        lineChart(llChart, [{ label: `corr(r_${a}(t), r_${b}(t+lag))`, color: '#f2b705', pts: r.curve.map((c) => [c.lagMs, c.corr]), bars: true }], { yFmt: (y) => y.toFixed(2), xFmt: (x) => `${x} ms`, zero: true });
      };
      llStop = () => {
        clearInterval(timer);
        stopA();
        stopB();
      };
    }, 'primary'),
    button('Stop', () => llStop?.()),
  );
  note(s.body, 'Positive lag: A\'s returns are followed by B\'s (A leads). Timestamps are local receive times, so network latency to each venue is part of the measured lag.');

  let lastPred = 0;
  function tick(): void {
    const b = tap.book();
    if (!b) {
      live([['Book', `waiting for depth from ${feedLabel(app)}`]]);
    } else {
      const imb = weightedImbalance(b, Number(levels.value) || 5, Number(decay.value) || 0.7);
      const mid = midPrice(b);
      const mp = microprice(b);
      live([
        ['Feed', feedLabel(app)],
        ['Mid', num(mid, 2)],
        ['Microprice', num(mp, 2)],
        ['Micro − mid', bpsF(((mp - mid) / mid) * 1e4, 2), signCls(mp - mid)],
        ['Spread', bpsF(((b.asks[0][0] - b.bids[0][0]) / mid) * 1e4, 2)],
        ['Imbalance', num(imb, 3), signCls(imb)],
        ['Samples', String(samples.length)],
      ]);
    }
    const recent = samples.slice(-1200);
    if (recent.length > 2) {
      const mids = recent.map((x) => x.mid);
      const lo = minOf(mids);
      const hi = maxOf(mids);
      lineChart(
        chart,
        [
          { label: 'imbalance', color: '#f2b705', pts: recent.map((x) => [x.ts, x.imb]) },
          { label: 'mid (scaled)', color: '#80deea', pts: recent.map((x) => [x.ts, hi > lo ? ((x.mid - lo) / (hi - lo)) * 2 - 1 : 0]) },
        ],
        { yFmt: (y) => y.toFixed(2), xFmt: (x) => new Date(x).toLocaleTimeString(), zero: true },
      );
    }
    if (Date.now() - lastPred > 2000) {
      lastPred = Date.now();
      pred.set([1000, 5000, 10_000, 30_000].map((hz) => {
        const r = imbalanceForwardCorr(samples, hz);
        return { h: hz, n: r.n, corr: r.corr, hit: r.hitRate };
      }));
    }
    if (queue) {
      qOut([
        ['Order', `${queue.side} ${num(queue.size, 4)} @ ${num(queue.price, 2)}`],
        ['Ahead (est.)', num(queue.ahead, 4)],
        ['Queue cleared', pct(queue.progress(queue0), 0)],
        ['Filled (virtual)', num(queue.filled, 4)],
      ]);
    }
  }
  return { section: s, tick };
}

// ── Market-making simulator ──────────────────────────────────────────────────

export function mmSection(parent: HTMLElement, tap: LiveTap): { section: Section; tick: () => void } {
  const s = section(parent, 'Market-making simulator (paper)', {
    hint: 'Quotes around the microprice with an inventory skew on the live (or just-recorded) book and tape of the app feed. Fills are simulated (optimistic queue position scaled by fill share); nothing is sent anywhere.',
  });
  const hs = numInput(DEFAULT_MM.halfSpreadBps, '0.1', 44);
  const sk = numInput(DEFAULT_MM.skewBps, '0.1', 44);
  const qs = numInput(DEFAULT_MM.quoteSize, 'any', 56);
  const mi = numInput(DEFAULT_MM.maxInventory, 'any', 56);
  const tick = numInput(0.1, 'any', 50);
  const fee = numInput(0, '0.1', 44);
  const share = numInput(DEFAULT_MM.fillShare, '0.05', 44);
  const mo = numInput(DEFAULT_MM.markoutMs, '500', 56);
  for (const [l, el] of [['Half-spread bp', hs], ['Skew bp/coin', sk], ['Quote size', qs], ['Max inv', mi], ['Tick', tick], ['Fee bp (−=rebate)', fee], ['Fill share', share], ['Markout ms', mo]] as const) field(s.tools, l, el);
  const cfg = (): MmConfig => ({
    halfSpreadBps: Number(hs.value) || 1,
    skewBps: Number(sk.value) || 0,
    quoteSize: Number(qs.value) || 0.01,
    maxInventory: Number(mi.value) || 0.05,
    tick: Number(tick.value) || 0.1,
    feeBps: Number(fee.value) || 0,
    fillShare: Number(share.value) || 0.5,
    markoutMs: Number(mo.value) || 5000,
  });
  let sim: MarketMakerSim | undefined;
  let liveOn = false;
  const mode = note(s.body, 'Idle.');
  s.tools.append(
    button('Start live', () => {
      sim = new MarketMakerSim(cfg());
      liveOn = true;
      mode.textContent = `Live on ${feedLabel(tap.app)}`;
    }, 'primary'),
    button('Stop', () => {
      liveOn = false;
      mode.textContent = 'Stopped (stats frozen).';
    }),
    button('Run on recorded', () => {
      liveOn = false;
      sim = new MarketMakerSim(cfg());
      for (const e of tap.events) sim.onEvent(e);
      mode.textContent = `Replayed ${tap.events.length} recorded events from ${feedLabel(tap.app)}`;
      render();
    }),
  );
  tap.onBook.add((b) => liveOn && sim?.onBook(b));
  tap.onTrade.add((t) => liveOn && sim?.onTrade(t));
  const out = kv(s.body);
  const ch = canvas(s.body, 130);
  function render(): void {
    if (!sim) return;
    const st = sim.stats();
    out([
      ['Fills', String(st.fills)],
      ['Volume', num(st.volume, 4)],
      ['Inventory', num(st.inventory, 4), signCls(st.inventory)],
      ['Max |inv|', num(st.maxAbsInventory, 4)],
      ['P&L (mark-mid)', num(st.pnl, 2), signCls(st.pnl)],
      ['Fees', num(st.fees, 2)],
      ['Edge at fill', bpsF(st.avgEdgeBps, 2)],
      ['Markout', bpsF(st.avgMarkoutBps, 2), signCls(st.avgMarkoutBps)],
      ['Adverse fills', pct(st.adverseShare, 0)],
      ['Bid / Ask', `${sim.bid ? num(sim.bid.price, 2) : '–'} / ${sim.ask ? num(sim.ask.price, 2) : '–'}`],
    ]);
    const lim = cfg().maxInventory;
    lineChart(
      ch,
      [
        { label: 'inventory / max', color: '#f2b705', pts: sim.series.map(([t, inv]) => [t, inv / lim]) },
        { label: 'P&L (scaled)', color: '#81c784', pts: scaled(sim.series.map(([t, , p]) => [t, p])) },
      ],
      { yFmt: (y) => y.toFixed(2), xFmt: (x) => new Date(x).toLocaleTimeString(), zero: true },
    );
  }
  const scaled = (pts: Array<[number, number]>): Array<[number, number]> => {
    const m = Math.max(1e-9, ...pts.map(([, y]) => Math.abs(y)));
    return pts.map(([x, y]) => [x, y / m]);
  };
  return { section: s, tick: () => liveOn && render() };
}
