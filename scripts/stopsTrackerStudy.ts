// Stops Tracker — is the ESTIMATED stop-run detector + "stop-hunt reversal" signal valid on real ticks?
// Data: research-data/aggtrades (Binance USD-M aggTrades with the taker side, BTC / ETH / SOL, 31 UTC days).
// No MBO data is available locally, so the MBO classifier is verified by unit tests only (tests/stopsTracker.test.ts).
//
// Detection (fixed, the app's EST defaults): ≥ 15 same-side prints within 300 ms, ≥ 3 price levels, the burst starts
// within 2 ticks of a known unswept swing high / low (pivot 5 on the chart timeframe) or the prior UTC day's high /
// low and trades through it. Runs: same side within 300 ms of the run's first print. Tick = the market's real tick
// (smallest price step seen in the data).
//
// GRID, FIXED IN ADVANCE (3 × 2 × 2 = 12 rules — nothing outside it is tried):
//   tf               : 1m | 5m | 15m
//   needOppositeRise : off | on
//   targetR          : 1.5 | 2
//   (k = 3 bars, stop = run / sweep extreme − 0.1 ATR, max hold 48 bars, a bar touching both = stop)
// Costs: 0.08 % round trip × 1.25 = 0.10 %, charged in R. One trade at a time per market.
// SPLIT: the oldest 70 % of days = TRAIN (choose per timeframe: best TRAIN mean net R with ≥ 30 trades), newest
// 30 % = TEST (judged only); TEST also split in two halves.
// Grades: A+ (avgR > 0, t ≥ 2, ≥ 30 trades, both halves > 0), A (avgR > 0, t ≥ 1), B (avgR > 0), unproven.
//   npx vite-node scripts/stopsTrackerStudy.ts [SYMBOLS=BTCUSDT,ETHUSDT,SOLUSDT]
// Writes src/indicators/stopsTrackerStudy.json.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import {
  accumulate,
  DEFAULT_ACCUM,
  DEFAULT_EST,
  DEFAULT_HUNT,
  EstimatedStopDetector,
  livePools,
  perBar,
  PoolBar,
  RunFilters,
  stopHuntSignals,
  stopPools,
  StopRun,
  StopRunGrouper,
} from '../src/indicators/stopsTracker';

const require = createRequire(import.meta.url);
const { zipEntryStream, parseLine } = require('../electron/tradeArchive.cjs');
const symbols = (process.argv[2] ?? 'BTCUSDT,ETHUSDT,SOLUSDT').split(',');
const cache = path.resolve('research-data/aggtrades');
const COST = 0.0008 * 1.25;
const TFS: Array<[string, number]> = [
  ['1m', 60_000],
  ['5m', 300_000],
  ['15m', 900_000],
];
const EST_FILTERS: RunFilters = { maxWindowMs: 300, maxRangeTicks: 1e9, minVolume: 0, minRangeTicks: 0, minStopsCount: 2, maxStopsCount: 0, onlyMultiLevel: true };

const datesOf = (sym: string) =>
  fs
    .readdirSync(cache)
    .map((f) => f.match(new RegExp(`^${sym}-(\\d{4}-\\d{2}-\\d{2})\\.zip$`))?.[1])
    .filter((x): x is string => !!x)
    .sort();
const allDates = [...new Set(symbols.flatMap(datesOf))].sort();
const nTrain = Math.round(allDates.length * 0.7);
const lastTrain = allDates[nTrain - 1];
const testDates = allDates.slice(nTrain);
const testMid = testDates[Math.floor(testDates.length / 2)];
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const segOf = (t: number) => (dayOf(t) <= lastTrain ? 'train' : dayOf(t) < testMid ? 'test1' : 'test2');

async function* trades(sym: string) {
  for (const date of datesOf(sym)) {
    const rl = readline.createInterface({ input: zipEntryStream(fs.readFileSync(path.join(cache, `${sym}-${date}.zip`))), crlfDelay: Infinity });
    for await (const line of rl) {
      const t = parseLine('binance', line) as [number, number, number, number] | undefined;
      if (t) yield t;
    }
  }
}

/** Pass 1: 1-minute bars + the market's tick. */
async function bars1m(sym: string) {
  const bars: PoolBar[] = [];
  let cur: PoolBar | undefined;
  let tick = Infinity;
  let prev = NaN;
  let seen = 0;
  for await (const [ts, p] of trades(sym)) {
    if (seen++ < 300_000 && Number.isFinite(prev) && p !== prev) tick = Math.min(tick, Math.abs(p - prev));
    prev = p;
    const s = Math.floor(ts / 60_000) * 60_000;
    if (!cur || cur.t !== s) {
      if (cur) bars.push(cur);
      cur = { t: s, o: p, h: p, l: p, c: p };
    }
    cur.h = Math.max(cur.h, p);
    cur.l = Math.min(cur.l, p);
    cur.c = p;
  }
  if (cur) bars.push(cur);
  // Round the tick to a clean decimal (0.1, 0.01 …).
  const d = Math.pow(10, Math.round(Math.log10(tick)));
  return { bars, tick: Math.max(d, Math.round(tick / d) * d) };
}

function resample(b1: PoolBar[], tf: number): PoolBar[] {
  const out: PoolBar[] = [];
  for (const b of b1) {
    const s = Math.floor(b.t / tf) * tf;
    const c = out[out.length - 1];
    if (!c || c.t !== s) out.push({ t: s, o: b.o, h: b.h, l: b.l, c: b.c });
    else {
      c.h = Math.max(c.h, b.h);
      c.l = Math.min(c.l, b.l);
      c.c = b.c;
    }
  }
  return out;
}

/** Prior UTC day's high / low, known from the first bar of each day. */
function priorDay(b1: PoolBar[]): Map<string, { h: number; l: number }> {
  const days = new Map<string, { h: number; l: number }>();
  for (const b of b1) {
    const d = dayOf(b.t);
    const x = days.get(d) ?? { h: -Infinity, l: Infinity };
    x.h = Math.max(x.h, b.h);
    x.l = Math.min(x.l, b.l);
    days.set(d, x);
  }
  const keys = [...days.keys()].sort();
  const out = new Map<string, { h: number; l: number }>();
  keys.forEach((k, i) => i > 0 && out.set(k, days.get(keys[i - 1])!));
  return out;
}

type T = { r: number; g: number; seg: string; ts: number };
const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, avgR: null as number | null, t: null as number | null, grossR: null as number | null };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, win: +(ts.filter((x) => x.r > 0).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null, grossR: +(ts.reduce((a, x) => a + x.g, 0) / n).toFixed(3) };
};
const gradeOf = (test: ReturnType<typeof st>, h1: ReturnType<typeof st>, h2: ReturnType<typeof st>) =>
  (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 2 && test.n >= 30 && (h1.avgR ?? 0) > 0 && (h2.avgR ?? 0) > 0 ? 'A+' : (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 1 ? 'A' : (test.avgR ?? 0) > 0 ? 'B' : 'unproven';

const results: Record<string, Record<string, T[]>> = {};
const detection: Record<string, Record<string, { runs: number; perDay: number; sell: number; buy: number; medPrints: number; reversed5: number; continued5: number }>> = {};

for (const sym of symbols) {
  const { bars: b1, tick } = await bars1m(sym);
  const pd = priorDay(b1);
  const days = new Set(b1.map((b) => dayOf(b.t))).size;
  console.log(`${sym}: ${b1.length} 1m bars, tick ${tick}, ${days} days`);
  const per = TFS.map(([name, tf]) => {
    const bars = tf === 60_000 ? b1 : resample(b1, tf);
    const pools = stopPools(bars, 5);
    const grouper = new StopRunGrouper(EST_FILTERS, tick, true);
    const det = new EstimatedStopDetector(DEFAULT_EST, tick, (t, lvl) => grouper.add(t, lvl));
    return { name, tf, bars, pools, grouper, det, bi: -1 };
  });
  // Pass 2: ticks through the estimated detector of every timeframe.
  for await (const [ts, p, q, s] of trades(sym)) {
    for (const x of per) {
      const s0 = Math.floor(ts / x.tf) * x.tf;
      if (x.bi < 0 || x.bars[x.bi].t !== s0) {
        while (x.bi + 1 < x.bars.length && x.bars[x.bi + 1].t <= s0) x.bi++;
        const lp = livePools(x.pools, x.bi);
        const prev = pd.get(dayOf(ts));
        x.det.setLevels(prev ? [...lp.highs, prev.h] : lp.highs, prev ? [...lp.lows, prev.l] : lp.lows);
      }
      x.grouper.expire(ts);
      x.det.onTrade({ ts, price: p, size: q, side: s > 0 ? 'buy' : 'sell' });
    }
  }
  for (const x of per) {
    x.grouper.closeAll();
    const runs: StopRun[] = x.grouper.runs;
    // Detection profile: what does price do in the 5 minutes after a run ends (continue the run's way or reverse)?
    let rev = 0;
    let cont = 0;
    const starts1 = b1.map((b) => b.t);
    for (const r of runs) {
      const i = starts1.findIndex((t) => t > r.endTs + 300_000);
      if (i < 0) continue;
      const move = (b1[i - 1].c - r.vwap) * (r.side === 'SELL' ? -1 : 1);
      if (move > 0) cont++;
      else if (move < 0) rev++;
    }
    const prints = runs.map((r) => r.stopsCount).sort((a, b) => a - b);
    detection[x.name] ??= {};
    detection[x.name][sym] = { runs: runs.length, perDay: +(runs.length / days).toFixed(1), sell: runs.filter((r) => r.side === 'SELL').length, buy: runs.filter((r) => r.side === 'BUY').length, medPrints: prints[Math.floor(prints.length / 2)] ?? 0, reversed5: rev, continued5: cont };
    console.log(`  ${x.name}: ${runs.length} EST runs (${(runs.length / days).toFixed(1)}/day) · 5 min later: ${cont} continued / ${rev} reversed`);
    const pb = perBar(runs, x.bars.map((b) => b.t), x.tf, 'contracts');
    const acc = accumulate(pb.sell, pb.buy, DEFAULT_ACCUM);
    for (const opp of [false, true])
      for (const tr of [1.5, 2]) {
        const key = `${x.name}|${opp ? 'opp' : 'noopp'}|${tr}R`;
        const sigs = stopHuntSignals(x.bars, runs, x.pools, acc, x.tf, { ...DEFAULT_HUNT, needOppositeRise: opp, targetR: tr });
        results[key] ??= {};
        results[key][sym] = sigs
          .filter((g) => g.result && !g.result.open)
          .map((g) => {
            const risk = Math.abs(g.entry - g.stop);
            const costR = (COST * g.entry) / risk;
            return { r: g.result!.r - costR, g: g.result!.r, seg: segOf(x.bars[g.i].t), ts: x.bars[g.i].t };
          });
      }
  }
}

const timeframes: Record<string, unknown> = {};
for (const [name] of TFS) {
  const rules = Object.keys(results).filter((k) => k.startsWith(`${name}|`));
  const rows = rules.map((k) => {
    const all = Object.values(results[k]).flat();
    return { k, train: st(all.filter((t) => t.seg === 'train')), test: st(all.filter((t) => t.seg !== 'train')), h1: st(all.filter((t) => t.seg === 'test1')), h2: st(all.filter((t) => t.seg === 'test2')), bySym: Object.fromEntries(Object.entries(results[k]).map(([s, ts]) => [s, st(ts.filter((t) => t.seg !== 'train'))])) };
  });
  for (const r of rows) console.log(`${r.k}: TRAIN ${JSON.stringify(r.train)} | TEST ${JSON.stringify(r.test)}`);
  const eligible = rows.filter((r) => r.train.n >= 30).sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
  const best = eligible[0] ?? rows.sort((a, b) => b.train.n - a.train.n)[0];
  const grade = eligible[0] ? gradeOf(best.test, best.h1, best.h2) : 'unproven';
  const [, opp, tr] = best.k.split('|');
  timeframes[name] = { rule: { needOppositeRise: opp === 'opp', targetR: Number(tr.replace('R', '')), k: DEFAULT_HUNT.k }, train: best.train, test: best.test, halves: [best.h1, best.h2], bySymbol: best.bySym, grade, enoughTrain: !!eligible[0] };
  console.log(`=> ${name}: ${best.k} · TEST ${JSON.stringify(best.test)} · halves ${best.h1.avgR} / ${best.h2.avgR} · ${grade}`);
}

fs.writeFileSync(
  path.resolve('src/indicators/stopsTrackerStudy.json'),
  JSON.stringify({ markets: symbols, days: allDates.length, trainDays: nTrain, split: `${allDates[0]} … ${lastTrain} train / ${testDates[0]} … ${testDates[testDates.length - 1]} test`, costRoundTrip: COST, detection, timeframes }, null, 2),
);
console.log('wrote src/indicators/stopsTrackerStudy.json');
