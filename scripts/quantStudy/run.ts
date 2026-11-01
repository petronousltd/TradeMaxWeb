// Quant study, step 2: replay every setup detector over every downloaded market (no look-ahead, costs included)
// and write each run's trades as [signal time ms, result R]. Perpetual futures (Binance, Hyperliquid) also pay
// funding while a trade is open: a typical 0.01 % of notional per 8 h is charged for the hours held, either side.
// Shardable so all cores can work (scripts/quantStudy/runAll.mjs starts one shard per core):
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

/** Funding charged per hour held, as a fraction of notional (perpetuals only). */
const FUNDING_PER_HOUR: Record<string, number> = { binance: 0.0001 / 8, hyperliquid: 0.0001 / 8 };

const out: unknown[] = [];
const t0 = Date.now();
for (const f of mine) {
  const s = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as Series;
  if (s.bars.length < 400) continue;
  // Round-trip cost, plus 25 % for slippage and spreads that widen around news (2 × 0.125 × cost in the backtester).
  const costTicks = s.cost / s.tick;
  for (const d of detectors) {
    if (d.venues && !d.venues.includes(s.venue)) continue;
    let trades: Array<[number, number]> = [];
    try {
      const r = backtestDetector(d, s.bars, { tfMs: s.tfMs, tick: s.tick, venue: s.venue, symbol: s.symbol, costTicks, slippageTicks: costTicks * 0.125, window: 300 });
      const fund = FUNDING_PER_HOUR[s.venue] ?? 0;
      trades = r.trades.map((t) => {
        const risk = Math.abs(t.fill - t.stop);
        const funding = fund && risk > 0 ? (fund * ((t.bars * s.tfMs) / 3_600_000) * t.fill) / risk : 0;
        return [t.signalT, Number((t.resultR - funding).toFixed(4))];
      });
    } catch {
      continue;
    }
    out.push({ key: f, cat: s.cat, venue: s.venue, symbol: s.symbol, label: s.label, tf: s.tf, detector: d.id, t0: s.bars[0].t, t1: s.bars[s.bars.length - 1].t, trades });
  }
  console.log(`[${shard}] ${f} done (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}
fs.writeFileSync(path.join(outDir, `shard-${shard}.json`), JSON.stringify(out));
console.log(`[${shard}] finished ${mine.length} series in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
