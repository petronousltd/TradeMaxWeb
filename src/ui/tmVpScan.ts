/**
 * TM VP Suite scanner — one asset: real recent trades → exact footprint bars, aggressive orders (50 ms) and big-order
 * bubbles (rolling 99.9th percentile), prior-day / developing value-area levels (candle history fills the days before
 * the trades), the Pattern Callouts (src/indicators/vpCallouts.ts) and the tested entry filter
 * (src/indicators/vpScanner.ts, rule + numbers from vpScannerStudy.json). Same construction as scripts/vpScannerStudy.ts.
 */
import { FootprintBar, PriceGrid, Trade } from '../core/types';
import type { MarketFeed } from '../feeds/feed';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchTradeHistory, hasTradeHistory } from '../feeds/tradeHistory';
import { atrOf, bubblesByBar, CBar, computeLevels, DEFAULT_CALLOUTS, detectCallouts } from '../indicators/vpCallouts';
import { emaOf, ScanRule, scanVpEntries, sessionVwap, simulateScan } from '../indicators/vpScanner';
import study from '../indicators/vpScannerStudy.json';
import { AggOrder, OrderAggregator, OrderSizes, TICKS_ONLY_FEEDS } from '../indicators/vpSuite';
import type { ScanIdea } from './tmScannerMount';
import { tfBucketStart } from '../core/timeframes';

type Stat = { n: number; win: number | null; avgR: number | null; t: number | null; grossR?: number | null };
const STUDY = study as unknown as { rule: ScanRule & { label: string; description: string }; test: Stat; grade: string; symbols: string[]; days: number };
const TESTED_TF = 900_000;
const BUBBLE_PCT = 0.999;
const TRADE_WINDOW = 24 * 3_600_000;

const pct = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)} %`);
const rr = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)} R`);

export function vpTestedNote(): string {
  const t = STUDY.test;
  return `${STUDY.symbols.join(', ')}, ${STUDY.days} days of real Binance orders, 15m: ${t.n} unseen trades, win ${pct(t.win)}, ${rr(t.avgR)} per trade after 0.08 % costs (t ${t.t ?? '—'}; before costs ${rr(t.grossR)}) — ${STUDY.rule.label}`;
}

/** Why this feed cannot be scanned (undefined = it can). */
export function vpScannerAvailable(kind: string): string | undefined {
  if (TICKS_ONLY_FEEDS.has(kind)) return 'This feed sends ticks only (no trade sizes): big-order bubbles need real trades. Choose a crypto exchange feed (Binance, Bybit, OKX, Coinbase, Bitfinex, BitMEX …).';
  const probe = createFeed(kind, 'BTCUSDT');
  if (probe && !hasTradeHistory(probe)) return 'This feed has no public trade history to scan. Choose a crypto exchange feed (Binance, Bybit, OKX, Coinbase, Bitfinex, BitMEX …).';
  return undefined;
}

const niceRow = (price: number) => {
  const raw = price * 1e-5;
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / e;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e;
};

/** Exact bars of `tfMs` from trades, the orders at / above the rolling bubble threshold, and that threshold per bar. */
export function barsFromTrades(trades: readonly Trade[], tfMs: number, grid: PriceGrid): { bars: FootprintBar[]; orders: AggOrder[]; th: Map<number, number> } {
  const bars: FootprintBar[] = [];
  const orders: AggOrder[] = [];
  const agg = new OrderAggregator(50);
  const sizes = new OrderSizes(20_000);
  const th = new Map<number, number>();
  let cur: FootprintBar | undefined;
  const push = (o?: AggOrder) => {
    if (!o) return;
    const t = th.get(o.bar);
    if (t !== undefined && o.size >= t) orders.push(o);
    sizes.push(o.size);
  };
  for (const tr of trades) {
    const start = tfBucketStart(tr.ts, tfMs);
    if (!cur || start !== cur.start) {
      if (cur) bars.push(cur);
      th.set(start, sizes.count >= 2000 ? sizes.threshold(BUBBLE_PCT) : Infinity);
      cur = { start, open: tr.price, high: tr.price, low: tr.price, close: tr.price, volume: 0, delta: 0, maxDelta: 0, minDelta: 0, trades: 0, levels: new Map() };
    }
    cur.high = Math.max(cur.high, tr.price);
    cur.low = Math.min(cur.low, tr.price);
    cur.close = tr.price;
    cur.volume += tr.size;
    cur.delta += tr.side === 'buy' ? tr.size : -tr.size;
    cur.trades++;
    const r = grid.row(tr.price);
    const lv = cur.levels.get(r) ?? { bid: 0, ask: 0 };
    if (tr.side === 'buy') lv.ask += tr.size;
    else lv.bid += tr.size;
    cur.levels.set(r, lv);
    push(agg.add(tr, start));
  }
  if (cur) bars.push(cur);
  push(agg.flush());
  return { bars, orders, th };
}

/** Scans one asset (network: candle history + recent trades). */
export async function vpScanAsset(feed: MarketFeed, tfMs: number, signal: AbortSignal, cat?: string): Promise<ScanIdea> {
  void cat;
  if (!hasTradeHistory(feed)) throw new Error('no trade history on this venue');
  const now = Date.now();
  const testedTf = tfMs === TESTED_TF;
  const grade = testedTf ? STUDY.grade : 'unproven';
  const tested = testedTf ? vpTestedNote() : `Only 15m was tested; on this timeframe the rule is unproven. ${vpTestedNote()}`;
  // Candle history: two days and more, for the prior day's value area and the trend EMA.
  const probe = await fetchHistoryBars(feed, tfMs, new PriceGrid(1), 300, signal);
  if (!probe.length) throw new Error('no candle history');
  const grid = new PriceGrid(niceRow(probe[probe.length - 1].close));
  const candles = await fetchHistoryBars(feed, tfMs, grid, 300, signal);
  const trades = await fetchTradeHistory(feed, now - TRADE_WINDOW, now, { signal, maxTrades: 400_000, deadlineMs: 20_000 });
  if (trades.length < 2000) throw new Error(`only ${trades.length} recent trades — too quiet for big-order bubbles`);
  const exact = barsFromTrades(trades, tfMs, grid);
  // Exact bars replace candle bars from the first complete trade bar on (the first one may be partial).
  const firstFull = exact.bars.length > 1 ? exact.bars[1].start : Infinity;
  const all: FootprintBar[] = [...candles.filter((b) => b.start < firstFull), ...exact.bars.filter((b) => b.start >= firstFull)].filter((b) => b.start + tfMs <= now);
  if (all.length < 120) throw new Error('not enough history');
  const cb: CBar[] = all.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta }));
  const lv = computeLevels(all, grid.rowSize);
  const bub = bubblesByBar(cb, exact.orders, (i) => exact.th.get(cb[i].t) ?? Infinity);
  const calls = detectCallouts(cb, bub, lv, { ...DEFAULT_CALLOUTS, tick: grid.rowSize, requireExhaustion: false });
  const rule: ScanRule = STUDY.rule;
  const entries = scanVpEntries(cb, calls, lv, rule, { atr: atrOf(cb), ema: emaOf(cb, rule.emaLen), vwap: sessionVwap(cb) });
  // This asset's record with the rule over the scanned window (in sample, before costs).
  let n = 0;
  let wins = 0;
  let sum = 0;
  for (const e of entries) {
    const r = simulateScan(cb, e, rule.maxBars, 0);
    if (!r) continue;
    n++;
    sum += r.gross;
    if (r.gross > 0) wins++;
  }
  const own = n ? { n, win: wins / n, avgR: sum / n } : undefined;
  const last = cb.length - 1;
  const hours = ((now - trades[0].ts) / 3_600_000).toFixed(1);
  const base: ScanIdea = { state: 'none', reasons: [`${trades.length.toLocaleString()} real trades over the last ${hours} h`], grade, tested, own, price: cb[last].c };
  for (let k = entries.length - 1; k >= 0; k--) {
    const e = entries[k];
    if (e.at < last - 12) break;
    if (simulateScan(cb, e, rule.maxBars, 0)) continue; // already finished
    return { ...base, state: e.at === last ? 'setup' : 'active', dir: e.dir, entry: e.entry, stop: e.stop, target: e.target, age: last - e.at, t: cb[e.at].t, level: e.level ? { name: e.level.name, price: e.level.price } : undefined, reasons: [...e.reasons, ...base.reasons] };
  }
  // WATCH: at a value-area edge / prior POC with a big order on the last closed candle.
  const L = lv[last];
  const atr = atrOf(cb)[last] ?? 0;
  const c = cb[last].c;
  const near = (['pvah', 'pval', 'ppoc'] as const).find((k) => Number.isFinite(L?.[k]) && Math.abs(c - L[k]) <= 0.3 * atr);
  if (near && (bub[last]?.length ?? 0) > 0) {
    const name = near === 'pvah' ? 'prior VAH' : near === 'pval' ? 'prior VAL' : 'prior POC';
    return { ...base, state: 'watch', t: cb[last].t, level: { name: near === 'pvah' ? 'VAH' : near === 'pval' ? 'VAL' : 'pPOC', price: L[near] }, reasons: [`at the ${name} ${L[near].toPrecision(6)} with ${bub[last].length} big order${bub[last].length === 1 ? '' : 's'} on the last candle — wait for the callout entry`, ...base.reasons] };
  }
  return base;
}
