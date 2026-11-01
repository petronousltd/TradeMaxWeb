// Quant study, step 3: pool the shard results and keep only setups that pass the 70 % rule, honestly:
//   - win rate ≥ 70 % AND a positive average R after costs AND profit factor ≥ 1.15 (a high win rate that loses
//     money is not a winning setup),
//   - the most recent 30 % of every market (never used to pick anything) must still hold: ≥ 65 % winners, avg R > 0,
//   - category setups must also work broadly: profitable on ≥ 60 % of the category's markets that traded it.
// Two scopes: 'category' (pooled over every market of the category on that timeframe) and 'market' (one market).
//   npx vite-node scripts/quantStudy/merge.ts <shardDir[,shardDir2…]> <out.json>
import fs from 'node:fs';
import path from 'node:path';
import { DETECTORS } from '../../src/setups/registry';

interface Run {
  key: string;
  cat: string;
  venue: string;
  symbol: string;
  label: string;
  tf: string;
  detector: string;
  t0: number;
  t1: number;
  trades: Array<[number, number]>;
}

const RULE = {
  minWinRate: 0.7,
  minAvgR: 0.02,
  minPF: 1.15,
  category: { minTrades: 60, minOos: 15, minOosWinRate: 0.65, minBreadth: 0.6 },
  market: { minTrades: 30, minOos: 8, minOosWinRate: 0.65 },
};
const CATS: Record<string, string> = { forex: 'Forex', crypto: 'Crypto', gold: 'Gold', stocks: 'Stocks', indices: 'Indices', synthetic: 'Synthetics', commodities: 'Commodities & Metals' };

const [shardDir, outFile] = process.argv.slice(2);
const runs: Run[] = shardDir.split(',').flatMap((dir) =>
  fs
    .readdirSync(dir)
    .filter((f) => /^shard-\d+\.json$/.test(f))
    .flatMap((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Run[]),
);
const byId = new Map(DETECTORS.map((d) => [d.id, d]));

function stats(rs: number[]) {
  const n = rs.length;
  const wins = rs.filter((r) => r > 0).length;
  const gw = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0);
  const gl = -rs.filter((r) => r < 0).reduce((a, b) => a + b, 0);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const r of rs) {
    eq += r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return { n, winRate: n ? wins / n : 0, avgR: n ? rs.reduce((a, b) => a + b, 0) / n : 0, pf: gl > 0 ? gw / gl : gw > 0 ? 99 : 0, maxDD: dd };
}
/** Split a run's trades at 70 % of its market's time span: [in-sample, out-of-sample]. */
const split = (r: Run) => {
  const cut = r.t0 + 0.7 * (r.t1 - r.t0);
  return [r.trades.filter((t) => t[0] < cut).map((t) => t[1]), r.trades.filter((t) => t[0] >= cut).map((t) => t[1])];
};
const r3 = (x: number) => Number(x.toFixed(3));
const passes = (all: ReturnType<typeof stats>, oos: ReturnType<typeof stats>, m: { minTrades: number; minOos: number; minOosWinRate: number }) =>
  all.n >= m.minTrades && all.winRate >= RULE.minWinRate && all.avgR >= RULE.minAvgR && all.pf >= RULE.minPF && oos.n >= m.minOos && oos.winRate >= m.minOosWinRate && oos.avgR > 0;

const out: Record<string, { label: string; markets: Array<{ venue: string; symbol: string; label: string }>; setups: unknown[] }> = {};
let tested = 0;
for (const cat of Object.keys(CATS)) {
  const cr = runs.filter((r) => r.cat === cat);
  const markets = [...new Map(cr.map((r) => [`${r.venue}|${r.symbol}`, { venue: r.venue, symbol: r.symbol, label: r.label }])).values()];
  const setups: unknown[] = [];
  const groups = new Map<string, Run[]>();
  for (const r of cr) groups.set(`${r.detector}|${r.tf}`, [...(groups.get(`${r.detector}|${r.tf}`) ?? []), r]);
  for (const [k, g] of groups) {
    tested++;
    const [id, tf] = k.split('|');
    const d = byId.get(id);
    if (!d) continue;
    const base = { id, name: d.name, family: d.family, tf };
    // Category scope: pooled over all markets.
    const all = stats(g.flatMap((r) => r.trades.map((t) => t[1])));
    const oos = stats(g.flatMap((r) => split(r)[1]));
    const traded = g.filter((r) => r.trades.length >= 5);
    const breadth = traded.length ? traded.filter((r) => stats(r.trades.map((t) => t[1])).avgR > 0).length / traded.length : 0;
    let pooled = false;
    if (passes(all, oos, RULE.category) && breadth >= RULE.category.minBreadth) {
      pooled = true;
      setups.push({ ...base, scope: 'category', trades: all.n, winRate: r3(all.winRate), avgR: r3(all.avgR), pf: r3(all.pf), maxDD: r3(all.maxDD), oosTrades: oos.n, oosWinRate: r3(oos.winRate), oosAvgR: r3(oos.avgR), breadth: r3(breadth), marketsTraded: traded.length });
    }
    // Market scope: single markets (skipped where the pooled version already covers it).
    if (pooled) continue;
    for (const r of g) {
      const a = stats(r.trades.map((t) => t[1]));
      const o = stats(split(r)[1]);
      if (passes(a, o, RULE.market))
        setups.push({ ...base, scope: 'market', venue: r.venue, symbol: r.symbol, market: r.label, trades: a.n, winRate: r3(a.winRate), avgR: r3(a.avgR), pf: r3(a.pf), maxDD: r3(a.maxDD), oosTrades: o.n, oosWinRate: r3(o.winRate), oosAvgR: r3(o.avgR) });
    }
  }
  setups.sort((a, b) => (b as { winRate: number }).winRate - (a as { winRate: number }).winRate);
  out[cat] = { label: CATS[cat], markets, setups };
  const nc = setups.filter((s) => (s as { scope: string }).scope === 'category').length;
  console.log(`${CATS[cat].padEnd(8)} ${markets.length} markets · ${groups.size} strategy×TF tested · ${nc} category-wide + ${setups.length - nc} single-market setups pass`);
}
fs.writeFileSync(
  outFile,
  JSON.stringify({ generated: new Date().toISOString().slice(0, 10), rule: RULE, strategiesTested: new Set(runs.map((r) => r.detector)).size, runs: runs.length, categories: out }, null, 1),
);
console.log(`tested ${tested} category×strategy×TF groups over ${runs.length} runs → ${outFile}`);
