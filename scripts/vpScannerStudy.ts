// TM VP Suite scanner — which ENTRY rule on top of the Pattern Callouts holds up out of sample?
// Base = the best previous variant (scripts/vpCalloutVariants.ts): 15m bars, bubbles = 99.9th percentile of orders,
// levels = all (prior day VA/POC + developing POC). Bars, footprints, aggressive orders (50 ms), thresholds and levels
// are built exactly as in that script (and the app).
//
// GRID, FIXED IN ADVANCE (2 × 3 × 2 × 4 = 48 rules — nothing outside it is tried):
//   pattern  : full (setup + take control + exhaustion) | two (setup + take control, ≥ 2 patterns)
//   trend    : none | ema (with the slope of EMA16 over 4 bars = 4 h) | vwap (price on the trade's side of the UTC-day VWAP)
//   location : any | edge (setup level is VAH / VAL / pPOC)
//   exit     : callout (own stop / target) | va (target = opposite prior VA edge, ≥ 1 R) | 1R | 2R
//              (fixed R: stop = callout extreme ± 0.1 ATR); all: max 48 bars, a bar touching both = stop,
//              cost 0.08 % round trip charged in R. Skipped if stop > 3 ATR.
// SPLIT: the 31 available UTC days in research-data/aggtrades (2026-10-02 … 2026-11-02, 10-28 missing):
//   days 1–15 = TRAIN (choose), days 16–31 = TEST (judge only). TEST is also split into two halves.
// Choice = best TRAIN mean R (net) with ≥ 30 TRAIN trades.
//   npx vite-node scripts/vpScannerStudy.ts [SYMBOLS=BTCUSDT,ETHUSDT,SOLUSDT]
// Writes src/indicators/vpScannerStudy.json.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import type { FootprintBar, Trade } from '../src/core/types';
import { PriceGrid } from '../src/core/types';
import { AggOrder, OrderAggregator, OrderSizes } from '../src/indicators/vpSuite';
import { atrOf, bubblesByBar, CBar, computeLevels, DEFAULT_CALLOUTS, detectCallouts } from '../src/indicators/vpCallouts';
import { DEFAULT_SCAN_RULE, emaOf, ruleLabel, scanVpEntries, ScanExit, ScanLocation, ScanPattern, ScanRule, ScanTrend, sessionVwap, simulateScan } from '../src/indicators/vpScanner';

const GRID = {
  pattern: ['full', 'two'] as ScanPattern[],
  trend: ['none', 'ema', 'vwap'] as ScanTrend[],
  location: ['any', 'edge'] as ScanLocation[],
  exit: ['callout', 'va', '1R', '2R'] as ScanExit[],
};
const BASE = { tfMinutes: 15, bubblePct: 0.999, levels: 'all' };
const COST = 0.0008;
const TRAIN_DAYS = 15;
const MIN_TRAIN = 30;

const require = createRequire(import.meta.url);
const { zipEntryStream, parseLine } = require('../electron/tradeArchive.cjs');
const symbols = (process.argv[2] ?? 'BTCUSDT,ETHUSDT,SOLUSDT').split(',');
const cache = path.resolve('research-data/aggtrades');
const datesOf = (sym: string) =>
  fs
    .readdirSync(cache)
    .map((f) => f.match(new RegExp(`^${sym}-(\\d{4}-\\d{2}-\\d{2})\\.zip$`))?.[1])
    .filter((x): x is string => !!x)
    .sort();
const allDates = [...new Set(symbols.flatMap(datesOf))].sort();
const trainDates = allDates.slice(0, TRAIN_DAYS);
const testDates = allDates.slice(TRAIN_DAYS);
const testMid = testDates[Math.floor(testDates.length / 2)];
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const segOf = (t: number): 'train' | 'test1' | 'test2' => (dayOf(t) <= trainDates[trainDates.length - 1] ? 'train' : dayOf(t) < testMid ? 'test1' : 'test2');

const niceRow = (price: number) => {
  const raw = price * 1e-5;
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / e;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e;
};

/** 5-minute footprint bars, the orders at / above the bubble threshold, threshold per 5m bar (as vpCalloutVariants). */
async function load(sym: string) {
  const tf = 300_000;
  const bars: FootprintBar[] = [];
  const orders: AggOrder[] = [];
  const agg = new OrderAggregator(50);
  const sizes = new OrderSizes(20_000);
  const th: number[] = [];
  let grid: PriceGrid | undefined;
  let cur: FootprintBar | undefined;
  const barIdx = new Map<number, number>();
  const push = (o?: AggOrder) => {
    if (!o) return;
    const i = barIdx.get(o.bar);
    if (i !== undefined && o.size >= th[i]) orders.push(o);
    sizes.push(o.size);
  };
  for (const date of datesOf(sym)) {
    const f = path.join(cache, `${sym}-${date}.zip`);
    const rl = readline.createInterface({ input: zipEntryStream(fs.readFileSync(f)), crlfDelay: Infinity });
    for await (const line of rl) {
      const t = parseLine('binance', line) as [number, number, number, number] | undefined;
      if (!t) continue;
      const tr: Trade = { ts: t[0], price: t[1], size: t[2], side: t[3] > 0 ? 'buy' : 'sell' };
      grid ??= new PriceGrid(niceRow(tr.price));
      const start = Math.floor(tr.ts / tf) * tf;
      if (!cur || start !== cur.start) {
        if (cur) bars.push(cur);
        th.push(sizes.count >= 2000 ? sizes.threshold(BASE.bubblePct) : Infinity);
        barIdx.set(start, th.length - 1);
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
    process.stdout.write(`  ${sym} ${date}: ${bars.length} bars, ${orders.length.toLocaleString()} big orders\n`);
  }
  if (cur) bars.push(cur);
  push(agg.flush());
  return { bars, orders, th, rowSize: grid!.rowSize };
}

/** Merges consecutive bars into `k`-times longer ones (footprint rows summed); `first` = first source bar of each. */
function merge(bars: readonly FootprintBar[], k: number): { bars: FootprintBar[]; first: number[] } {
  const out: FootprintBar[] = [];
  const first: number[] = [];
  const span = 300_000 * k;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const start = Math.floor(b.start / span) * span;
    let m = out[out.length - 1];
    if (!m || m.start !== start) {
      m = { ...b, start, levels: new Map() };
      out.push(m);
      first.push(i);
    } else {
      m.high = Math.max(m.high, b.high);
      m.low = Math.min(m.low, b.low);
      m.close = b.close;
      m.volume += b.volume;
      m.delta += b.delta;
      m.trades += b.trades;
    }
    for (const [r, lv] of b.levels) {
      const x = m.levels.get(r) ?? { bid: 0, ask: 0 };
      x.bid += lv.bid;
      x.ask += lv.ask;
      m.levels.set(r, x);
    }
  }
  return { bars: out, first };
}

type Trade_ = { sym: string; seg: 'train' | 'test1' | 'test2'; dir: 1 | -1; r: number; g: number };
const rules: ScanRule[] = [];
for (const pattern of GRID.pattern) for (const trend of GRID.trend) for (const location of GRID.location) for (const exit of GRID.exit) rules.push({ ...DEFAULT_SCAN_RULE, pattern, trend, location, exit });
const trades = new Map<string, Trade_[]>(rules.map((r) => [ruleLabel(r), []]));

for (const sym of symbols) {
  console.log(`${sym}:`);
  const d = await load(sym);
  const k = BASE.tfMinutes / 5;
  const mb = merge(d.bars, k);
  d.bars.length = 0;
  const cb: CBar[] = mb.bars.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta }));
  const lv = computeLevels(mb.bars, d.rowSize);
  const span = 300_000 * k;
  const ords = d.orders.map((o) => ({ ...o, bar: Math.floor(o.bar / span) * span }));
  const bub = bubblesByBar(cb, ords, (i) => d.th[mb.first[i]]);
  const calls = detectCallouts(cb, bub, lv, { ...DEFAULT_CALLOUTS, tick: d.rowSize, requireExhaustion: false });
  const scanCache = { atr: atrOf(cb), ema: emaOf(cb, DEFAULT_SCAN_RULE.emaLen), vwap: sessionVwap(cb) };
  console.log(`  ${cb.length} 15m bars · ${calls.filter((c) => c.kind === 'entry').length} entry callouts (no-exh superset)`);
  for (const rule of rules) {
    const list = trades.get(ruleLabel(rule))!;
    for (const e of scanVpEntries(cb, calls, lv, rule, scanCache)) {
      const net = simulateScan(cb, e, rule.maxBars, COST);
      if (!net) continue;
      list.push({ sym, seg: segOf(e.t), dir: e.dir, r: net.r, g: net.gross });
    }
  }
}

const stat = (xs: readonly Trade_[], gross = false) => {
  const r = xs.map((x) => (gross ? x.g : x.r));
  const n = r.length;
  const m = n ? r.reduce((s, x) => s + x, 0) / n : NaN;
  const sd = n > 1 ? Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1)) : NaN;
  const rd = (x: number, k = 3) => (Number.isFinite(x) ? +x.toFixed(k) : null);
  return { n, win: rd(n ? r.filter((x) => x > 0).length / n : NaN), avgR: rd(m), t: rd(n > 1 && sd > 0 ? (m / sd) * Math.sqrt(n) : NaN, 2) };
};
const fmt = (s: ReturnType<typeof stat>) => `n ${String(s.n).padStart(4)} win ${s.win === null ? '  — ' : (s.win * 100).toFixed(0).padStart(3) + '%'} ${s.avgR === null ? '   —  ' : (s.avgR >= 0 ? '+' : '') + s.avgR.toFixed(3)} R t ${s.t === null ? '  — ' : s.t.toFixed(2).padStart(5)}`;
const isTest = (x: Trade_) => x.seg !== 'train';
const detail = (label: string) => {
  const xs = trades.get(label)!;
  const tr = xs.filter((x) => x.seg === 'train');
  const te = xs.filter(isTest);
  const bySymbol: Record<string, unknown> = {};
  for (const s of symbols)
    bySymbol[s] = {
      train: stat(tr.filter((x) => x.sym === s)),
      test1: stat(te.filter((x) => x.sym === s && x.seg === 'test1')),
      test2: stat(te.filter((x) => x.sym === s && x.seg === 'test2')),
      test: stat(te.filter((x) => x.sym === s)),
    };
  return {
    train: { ...stat(tr), grossR: stat(tr, true).avgR },
    test: {
      ...stat(te),
      grossR: stat(te, true).avgR,
      longs: stat(te.filter((x) => x.dir > 0)),
      shorts: stat(te.filter((x) => x.dir < 0)),
      half1: stat(te.filter((x) => x.seg === 'test1')),
      half2: stat(te.filter((x) => x.seg === 'test2')),
      bySymbol,
    },
  };
};

console.log(`\nTRAIN ${trainDates[0]} … ${trainDates[trainDates.length - 1]} (${trainDates.length} d) · TEST ${testDates[0]} … ${testDates[testDates.length - 1]} (${testDates.length} d, halves split at ${testMid})`);
console.log('rule                                          TRAIN (choose)                     TEST (judge)                       gross train / test');
const rows = rules.map((r) => ({ rule: r, label: ruleLabel(r), ...detail(ruleLabel(r)) }));
const ranked = rows.filter((r) => r.train.n >= MIN_TRAIN).sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
for (const r of [...rows].sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9)))
  console.log(`${r.label.padEnd(46)}${fmt(r.train)}   ${fmt(r.test)}   ${r.train.grossR} / ${r.test.grossR}`);

const best = ranked[0];
const T = best.test;
const grade = T.avgR !== null && T.avgR > 0 && (T.t ?? 0) >= 2 && T.n >= 30 && (T.half1.avgR ?? -1) > 0 && (T.half2.avgR ?? -1) > 0 ? 'A+' : T.avgR !== null && T.avgR > 0 && (T.t ?? 0) >= 1 ? 'A' : (T.grossR ?? -1) > 0 ? 'B' : 'unproven';
console.log(`\nChosen on TRAIN: ${best.label}`);
console.log(`  TRAIN ${fmt(best.train)} gross ${best.train.grossR}`);
console.log(`  TEST  ${fmt(T)} gross ${T.grossR}  · longs ${fmt(T.longs)} · shorts ${fmt(T.shorts)}`);
console.log(`  TEST halves ${fmt(T.half1)} | ${fmt(T.half2)}`);
for (const s of symbols) {
  const b = T.bySymbol[s] as Record<string, ReturnType<typeof stat>>;
  console.log(`  ${s.padEnd(8)} train ${fmt(b.train)} | test1 ${fmt(b.test1)} | test2 ${fmt(b.test2)}`);
}
console.log('Runners-up (next 3 on TRAIN) → TEST:');
for (const r of ranked.slice(1, 4)) console.log(`  ${r.label.padEnd(46)} train ${fmt(r.train)} → test ${fmt(r.test)} gross ${r.test.grossR}`);
console.log(`Grade: ${grade}`);

const describe = (r: ScanRule) =>
  `15m bars, bubbles ≥ 99.9th pct of aggressive orders, levels = prior-day VA/POC + developing POC. Take the Pattern Callout ENTRY ` +
  `${r.pattern === 'full' ? '(absorption / trapped + take control + exhaustion)' : '(absorption / trapped + take control; exhaustion optional)'}` +
  `${r.location === 'edge' ? ' only when the setup level is VAH / VAL / prior POC' : ' at any level'}` +
  `${r.trend === 'ema' ? `, only in the direction of the EMA${r.emaLen} slope over ${r.emaSlopeBars} bars` : r.trend === 'vwap' ? ', only on the trade side of the UTC-day VWAP' : ', no direction filter'}` +
  `; exit ${r.exit === 'callout' ? "at the callout's own stop / target" : r.exit === 'va' ? 'at the opposite prior value-area edge (callout stop; skipped if < 1 R)' : `at a fixed ${r.exit} target, stop beyond the callout extreme + ${r.stopAtr} ATR`}` +
  `, max ${r.maxBars} bars, entry at the signal bar close.`;
const out = {
  generated: new Date().toISOString().slice(0, 10),
  symbols,
  days: allDates.length,
  cost: COST,
  base: BASE,
  split: { train: [trainDates[0], trainDates[trainDates.length - 1]], test: [testDates[0], testDates[testDates.length - 1]], testHalves: `split at ${testMid}`, minTrainTrades: MIN_TRAIN, gridSize: rules.length, grid: GRID },
  rule: { ...best.rule, label: best.label, description: describe(best.rule) },
  train: best.train,
  test: T,
  grade,
  runnersUp: ranked.slice(1, 4).map((r) => ({ label: r.label, rule: r.rule, train: r.train, test: { n: r.test.n, win: r.test.win, avgR: r.test.avgR, t: r.test.t, grossR: r.test.grossR } })),
  note: 'Trades may overlap (each entry counted independently), so t-stats are somewhat optimistic. Grade: A+ = TEST avgR > 0, t ≥ 2, ≥ 30 trades, both TEST halves > 0; A = TEST avgR > 0, t ≥ 1; B = TEST gross > 0 but net ≤ 0.',
  all: rows.map((r) => ({ label: r.label, train: { n: r.train.n, win: r.train.win, avgR: r.train.avgR, t: r.train.t, grossR: r.train.grossR }, test: { n: r.test.n, win: r.test.win, avgR: r.test.avgR, t: r.test.t, grossR: r.test.grossR } })),
};
fs.writeFileSync(path.resolve('src/indicators/vpScannerStudy.json'), JSON.stringify(out, null, 1) + '\n');
console.log('Wrote src/indicators/vpScannerStudy.json');
