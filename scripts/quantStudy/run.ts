// Quant study, step 2: replay every setup detector over every downloaded market (no look-ahead, costs included)
// and write each run's trades as [signal time ms, result R]. Shardable so all cores can work:
//   npx vite-node scripts/quantStudy/run.ts <dataDir> <outDir> <shard> <shards>
import fs from 'node:fs';
import path from 'node:path';
import { backtestDetector } from '../../src/setups/backtest';
import { DETECTORS } from '../../src/setups/registry';
import type { SBar } from '../../src/setups/types';

interface Series {
  cat: string;
  venue: string;
  symbol: string;
  label: string;
  tf: string;
  tfMs: number;
  tick: number;
  cost: number;
  bars: SBar[];
}

const [dataDir, outDir, shardArg, shardsArg] = process.argv.slice(2);
const shard = Number(shardArg ?? 0);
const shards = Number(shardsArg ?? 1);
fs.mkdirSync(outDir, { recursive: true });

// Every detector except the random baseline and the account-killer class (never offered as a "winning setup").
const detectors = DETECTORS.filter((d) => !/coin.?flip/i.test(d.id) && d.risk !== 'account-killer');
const files = fs
  .readdirSync(dataDir)
  .filter((f) => f.endsWith('.json'))
  .sort();
const mine = files.filter((_, k) => k % shards === shard);

const out: unknown[] = [];
const t0 = Date.now();
for (const f of mine) {
  const s = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as Series;
  if (s.bars.length < 400) continue;
  const costTicks = s.cost / s.tick;
  for (const d of detectors) {
    if (d.venues && !d.venues.includes(s.venue)) continue;
    let trades: Array<[number, number]> = [];
    try {
      const r = backtestDetector(d, s.bars, { tfMs: s.tfMs, tick: s.tick, venue: s.venue, symbol: s.symbol, costTicks, slippageTicks: 0, window: 300 });
      trades = r.trades.map((t) => [t.signalT, Number(t.resultR.toFixed(4))]);
    } catch {
      continue;
    }
    out.push({ key: f, cat: s.cat, venue: s.venue, symbol: s.symbol, label: s.label, tf: s.tf, detector: d.id, t0: s.bars[0].t, t1: s.bars[s.bars.length - 1].t, trades });
  }
  console.log(`[${shard}] ${f} done (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}
fs.writeFileSync(path.join(outDir, `shard-${shard}.json`), JSON.stringify(out));
console.log(`[${shard}] finished ${mine.length} series in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
