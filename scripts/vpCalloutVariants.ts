// Pattern Callouts ENTRY variants on real trades, chosen on the first half of the days and judged on the untouched
// second half. The variants are a small grid fixed in advance (no tuning beyond it):
//   bubbles = 99th or 99.9th percentile of orders · levels = all (incl. today's developing POC) or the prior day's
//   only · bars = 5m or 15m · confluence = full (with exhaustion) or without.
// Same cached Binance USD-M aggTrades as scripts/vpCalloutStudy.ts.
//   npx vite-node scripts/vpCalloutVariants.ts [SYMBOLS=BTCUSDT,ETHUSDT,SOLUSDT] [days=30]
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import type { FootprintBar, Trade } from '../src/core/types';
import { PriceGrid } from '../src/core/types';
import { AggOrder, OrderAggregator, OrderSizes } from '../src/indicators/vpSuite';
import { bubblesByBar, CBar, CLevels, computeLevels, DEFAULT_CALLOUTS, detectCallouts, simulateEntry } from '../src/indicators/vpCallouts';

const require = createRequire(import.meta.url);
const { zipEntryStream, parseLine, archiveDates } = require('../electron/tradeArchive.cjs');
const symbols = (process.argv[2] ?? 'BTCUSDT,ETHUSDT,SOLUSDT').split(',');
const days = Number(process.argv[3] ?? 30);
const COST = 0.0008;
const PCTS = [0.99, 0.999];
const cache = path.resolve('research-data/aggtrades');
const niceRow = (price: number) => {
  const raw = price * 1e-5;
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / e;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e;
};

/** 5-minute footprint bars, every aggressive order, and the bubble threshold per bar for each percentile. */
async function load(sym: string) {
  const tf = 300_000;
  const bars: FootprintBar[] = [];
  const orders: AggOrder[] = [];
  const agg = new OrderAggregator(50);
  const sizes = new OrderSizes(20_000);
  const th: Record<number, number[]> = Object.fromEntries(PCTS.map((p) => [p, []]));
  let grid: PriceGrid | undefined;
  let cur: FootprintBar | undefined;
  // Bar start → index, so an order closed after its bar ended is still judged by its own bar's threshold.
  const barIdx = new Map<number, number>();
  const push = (o?: AggOrder) => {
    if (!o) return;
    // Keep only orders that can be a bubble at the lowest percentile (all of them would not fit in memory).
    const i = barIdx.get(o.bar);
    if (i !== undefined && o.size >= th[PCTS[0]][i]) orders.push(o);
    sizes.push(o.size);
  };
  for (const date of (archiveDates(days + 1) as string[]).slice(-(days + 1))) {
    const f = path.join(cache, `${sym}-${date}.zip`);
    if (!fs.existsSync(f)) continue;
    const rl = readline.createInterface({ input: zipEntryStream(fs.readFileSync(f)), crlfDelay: Infinity });
    for await (const line of rl) {
      const t = parseLine('binance', line) as [number, number, number, number] | undefined;
      if (!t) continue;
      const tr: Trade = { ts: t[0], price: t[1], size: t[2], side: t[3] > 0 ? 'buy' : 'sell' };
      grid ??= new PriceGrid(niceRow(tr.price));
      const start = Math.floor(tr.ts / tf) * tf;
      if (!cur || start !== cur.start) {
        if (cur) bars.push(cur);
        for (const p of PCTS) th[p].push(sizes.count >= 2000 ? sizes.threshold(p) : Infinity);
        barIdx.set(start, th[PCTS[0]].length - 1);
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

type Res = { h1: number[]; h2: number[]; g1: number[]; g2: number[] };
const results = new Map<string, Res>();
const stat = (r: number[]) => {
  const n = r.length;
  const m = n ? r.reduce((s, x) => s + x, 0) / n : NaN;
  const sd = n > 1 ? Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1)) : NaN;
  return { n, avg: m, t: n > 1 ? (m / sd) * Math.sqrt(n) : NaN, win: n ? r.filter((x) => x > 0).length / n : NaN };
};

for (const sym of symbols) {
  const d = await load(sym);
  console.log(`${sym}: ${d.bars.length} 5m bars, ${d.orders.length.toLocaleString()} orders`);
  for (const k of [1, 3]) {
    const mb = k === 1 ? { bars: d.bars, first: d.bars.map((_, i) => i) } : merge(d.bars, k);
    const cb: CBar[] = mb.bars.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta }));
    const lvAll = computeLevels(mb.bars, d.rowSize);
    const lvPrior: CLevels[] = lvAll.map((l) => ({ ...l, poc: l.ppoc }));
    const span = 300_000 * k;
    const ords = d.orders.map((o) => ({ ...o, bar: Math.floor(o.bar / span) * span }));
    const mid = cb[Math.floor(cb.length / 2)].t;
    for (const pct of PCTS) {
      const bub = bubblesByBar(cb, ords, (i) => d.th[pct][mb.first[i]]);
      for (const [lname, lv] of [
        ['all', lvAll],
        ['prior', lvPrior],
      ] as const)
        for (const full of [true, false]) {
          const key = `${k * 5}m · ${pct} · levels ${lname} · ${full ? 'full' : 'no-exh'}`;
          const res = results.get(key) ?? { h1: [], h2: [], g1: [], g2: [] };
          results.set(key, res);
          for (const c of detectCallouts(cb, bub, lv, { ...DEFAULT_CALLOUTS, tick: d.rowSize, requireExhaustion: full })) {
            if (c.kind !== 'entry') continue;
            const t = simulateEntry(cb, c, 48, COST);
            const g = simulateEntry(cb, c, 48, 0);
            if (!t || !g) continue;
            (cb[c.at].t < mid ? res.h1 : res.h2).push(t.r);
            (cb[c.at].t < mid ? res.g1 : res.g2).push(g.r);
          }
        }
    }
  }
}

console.log('\nvariant                                   first half (choose)          second half (holdout)        gross (no costs) h1 / h2');
const rows = [...results.entries()].map(([k, r]) => ({ k, a: stat(r.h1), b: stat(r.h2), ga: stat(r.g1), gb: stat(r.g2) }));
const f = (s: ReturnType<typeof stat>) => `n ${String(s.n).padStart(4)} ${Number.isFinite(s.avg) ? (s.avg >= 0 ? '+' : '') + s.avg.toFixed(3) : '   —  '} R t ${Number.isFinite(s.t) ? s.t.toFixed(1).padStart(5) : '   — '}`;
for (const r of rows.sort((x, y) => (y.a.avg || -9) - (x.a.avg || -9))) console.log(`${r.k.padEnd(42)}${f(r.a)}   ${f(r.b)}   ${r.ga.avg?.toFixed(3)} / ${r.gb.avg?.toFixed(3)}`);
const best = rows.filter((r) => r.a.n >= 30).sort((x, y) => y.a.avg - x.a.avg)[0];
console.log(`\nChosen on the first half: ${best.k} → holdout ${f(best.b)} (win ${(best.b.win * 100).toFixed(0)} %)`);
