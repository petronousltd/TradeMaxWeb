// Pattern Callouts on real trades: does each pattern call the next move better than chance, and does the ENTRY make
// money after costs? Binance USD-M aggTrades (every taker order with its real side) already cached in
// research-data/aggtrades/ by scripts/quantumFlowEval.ts (downloaded when missing). Bars, footprints, aggressive
// orders (50 ms), bubble thresholds (rolling percentile), levels and detections are built exactly as the app does.
//   npx vite-node scripts/vpCalloutStudy.ts [SYMBOLS=BTCUSDT,ETHUSDT,SOLUSDT] [days=30] [barMinutes=5] [bubblePct=0.99]
// Writes src/indicators/vpCalloutStudy.json (shown in the app next to each pattern and entry).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import type { FootprintBar, Trade } from '../src/core/types';
import { PriceGrid } from '../src/core/types';
import { AggOrder, OrderAggregator, OrderSizes } from '../src/indicators/vpSuite';
import { atrOf, bubblesByBar, CBar, Callout, computeLevels, DEFAULT_CALLOUTS, detectCallouts, followThrough, simulateEntry } from '../src/indicators/vpCallouts';

const require = createRequire(import.meta.url);
const { zipEntryStream, parseLine, archiveDates } = require('../electron/tradeArchive.cjs');

const symbols = (process.argv[2] ?? 'BTCUSDT,ETHUSDT,SOLUSDT').split(',');
const days = Number(process.argv[3] ?? 30);
const tfMs = Number(process.argv[4] ?? 5) * 60_000;
const bubblePct = Number(process.argv[5] ?? 0.99);
const COST = 0.0008; // round trip as a fraction of price: fees + slippage
const cache = path.resolve('research-data/aggtrades');
fs.mkdirSync(cache, { recursive: true });

async function file(sym: string, date: string): Promise<string | undefined> {
  const f = path.join(cache, `${sym}-${date}.zip`);
  if (fs.existsSync(f)) return f;
  try {
    const r = await fetch(`https://data.binance.vision/data/futures/um/daily/aggTrades/${sym}/${sym}-aggTrades-${date}.zip`);
    if (!r.ok) return undefined;
    fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
    return f;
  } catch {
    console.log(`  ${sym} ${date}: not downloadable now — skipped`);
    return undefined;
  }
}

/** Row size ≈ 1e-5 of the price, rounded to 1 / 2 / 5 × 10^k (BTC 1, ETH 0.05, SOL 0.002). */
const niceRow = (price: number) => {
  const raw = price * 1e-5;
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / e;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e;
};

async function load(sym: string) {
  const bars: FootprintBar[] = [];
  const orders: AggOrder[] = [];
  const agg = new OrderAggregator(50);
  const sizes = new OrderSizes(20_000);
  const thresholds: number[] = [];
  let grid: PriceGrid | undefined;
  let cur: FootprintBar | undefined;
  const push = (o?: AggOrder) => {
    if (!o) return;
    orders.push(o);
    sizes.push(o.size);
  };
  // One extra day back, so an unpublished / unreachable latest day still leaves `days` days.
  const dates = (archiveDates(days + 1) as string[]).slice(-(days + 1));
  for (const date of dates) {
    const f = await file(sym, date);
    if (!f) continue;
    const rl = readline.createInterface({ input: zipEntryStream(fs.readFileSync(f)), crlfDelay: Infinity });
    for await (const line of rl) {
      const t = parseLine('binance', line) as [number, number, number, number] | undefined;
      if (!t) continue;
      const tr: Trade = { ts: t[0], price: t[1], size: t[2], side: t[3] > 0 ? 'buy' : 'sell' };
      grid ??= new PriceGrid(niceRow(tr.price));
      const start = Math.floor(tr.ts / tfMs) * tfMs;
      if (!cur || start !== cur.start) {
        if (cur) bars.push(cur);
        // Threshold in force for the new bar: orders closed before it.
        thresholds.push(sizes.count >= 2000 ? sizes.threshold(bubblePct) : Infinity);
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
    process.stdout.write(`  ${sym} ${date}: ${bars.length} bars, ${orders.length.toLocaleString()} orders\n`);
  }
  if (cur) bars.push(cur);
  push(agg.flush());
  return { bars, orders, thresholds, rowSize: grid!.rowSize, dates };
}

type Agg = { n: number; win: number; decided: number };
const add = (a: Agg, ok: boolean | undefined) => {
  a.n++;
  if (ok !== undefined) {
    a.decided++;
    if (ok) a.win++;
  }
};
const z = (k: number, n: number, p0: number) => (n ? (k / n - p0) / Math.sqrt((p0 * (1 - p0)) / n) : NaN);

const report: Record<string, unknown> = { generated: new Date().toISOString().slice(0, 10), tfMinutes: tfMs / 60_000, days, bubblePct, cost: COST, symbols, patterns: {}, entries: {} };
const pat: Record<string, { all: Agg; h1: Agg; h2: Agg }> = {};
const base: { all: Agg } = { all: { n: 0, win: 0, decided: 0 } };
const ent: Record<string, { rs: number[]; h1: number[]; h2: number[]; exits: Record<string, number>; rrs: number[] }> = {};

for (const sym of symbols) {
  console.log(`${sym}:`);
  const d = await load(sym);
  const cb: CBar[] = d.bars.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta }));
  const atr = atrOf(cb);
  const lv = computeLevels(d.bars, d.rowSize);
  const bub = bubblesByBar(cb, d.orders, (i) => d.thresholds[i]);
  const mid = cb.length / 2;
  // Baseline: from every 3rd bar, a 1-ATR move in an alternating direction before 1 ATR against.
  for (let i = 30; i < cb.length; i += 3) add(base.all, followThrough(cb, i, i % 2 ? 1 : -1, atr[i]));
  for (const variant of ['full', 'noExhaustion'] as const) {
    const calls: Callout[] = detectCallouts(cb, bub, lv, { ...DEFAULT_CALLOUTS, tick: d.rowSize, requireExhaustion: variant === 'full' });
    for (const c of calls) {
      if (c.kind === 'entry') {
        const t = simulateEntry(cb, c, 48, COST);
        if (!t) continue;
        for (const k of [`${variant}|${c.dir > 0 ? 'long' : 'short'}`, `${variant}|all`, `${variant}|level ${c.level?.name ?? '?'}`]) {
          const e = (ent[k] ??= { rs: [], h1: [], h2: [], exits: {}, rrs: [] });
          e.rs.push(t.r);
          (c.at < mid ? e.h1 : e.h2).push(t.r);
          e.exits[t.exit] = (e.exits[t.exit] ?? 0) + 1;
          e.rrs.push(c.entry!.rr);
        }
        continue;
      }
      if (variant !== 'full') continue;
      const ok = followThrough(cb, c.at, c.dir, atr[c.at]);
      const key = `${c.kind}|${c.dir > 0 ? 'bull' : 'bear'}`;
      const a = (pat[key] ??= { all: { n: 0, win: 0, decided: 0 }, h1: { n: 0, win: 0, decided: 0 }, h2: { n: 0, win: 0, decided: 0 } });
      add(a.all, ok);
      add(c.at < mid ? a.h1 : a.h2, ok);
    }
  }
  const nb = bub.reduce((s, x) => s + x.length, 0);
  console.log(`  ${cb.length} bars · row ${d.rowSize} · ${nb.toLocaleString()} bubbles (${(nb / cb.length).toFixed(1)} per bar)`);
}

const p0 = base.all.win / base.all.decided;
report.baseline = { rate: +p0.toFixed(4), decided: base.all.decided };
const rate = (x: Agg) => (x.decided ? +(x.win / x.decided).toFixed(4) : null);
for (const [k, a] of Object.entries(pat))
  (report.patterns as Record<string, unknown>)[k] = { n: a.all.n, decided: a.all.decided, rate: rate(a.all), z: +z(a.all.win, a.all.decided, p0).toFixed(2), h1: rate(a.h1), h2: rate(a.h2) };
const stats = (r: number[]) => {
  const n = r.length;
  const m = n ? r.reduce((s, x) => s + x, 0) / n : NaN;
  const sd = n > 1 ? Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1)) : NaN;
  return { n, avgR: n ? +m.toFixed(3) : null, totalR: n ? +(m * n).toFixed(1) : 0, win: n ? +(r.filter((x) => x > 0).length / n).toFixed(3) : null, t: n > 1 ? +((m / sd) * Math.sqrt(n)).toFixed(2) : null };
};
for (const [k, e] of Object.entries(ent))
  (report.entries as Record<string, unknown>)[k] = { ...stats(e.rs), h1: stats(e.h1), h2: stats(e.h2), exits: e.exits, medianRR: +[...e.rrs].sort((a, b) => a - b)[Math.floor(e.rrs.length / 2)].toFixed(2) };
console.log(`
Baseline (1 ATR either way first): ${(p0 * 100).toFixed(1)} % of ${base.all.decided}`);
for (const [k, v] of Object.entries(report.patterns as Record<string, { n: number; decided: number; rate: number; z: number; h1: number; h2: number }>))
  console.log(`${k.padEnd(22)} n ${String(v.n).padStart(5)}  hit ${((v.rate ?? 0) * 100).toFixed(1)} %  z ${v.z}  halves ${((v.h1 ?? 0) * 100).toFixed(0)} / ${((v.h2 ?? 0) * 100).toFixed(0)} %`);
for (const [k, v] of Object.entries(report.entries as Record<string, { n: number; avgR: number; win: number; t: number; h1: { avgR: number; n: number }; h2: { avgR: number; n: number }; medianRR: number }>))
  console.log(`${k.padEnd(26)} n ${String(v.n).padStart(4)}  avg ${v.avgR} R  win ${((v.win ?? 0) * 100).toFixed(0)} %  t ${v.t}  halves ${v.h1.avgR} (${v.h1.n}) / ${v.h2.avgR} (${v.h2.n})  medRR ${v.medianRR}`);
fs.writeFileSync(path.resolve('src/indicators/vpCalloutStudy.json'), JSON.stringify(report, null, 1) + '\n');
