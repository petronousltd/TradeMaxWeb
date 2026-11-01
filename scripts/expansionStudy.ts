// Expansion filter study: does the candle expansion forecast (src/indicators/expansion.ts) improve the setups?
//  1. Forecast quality on every study market: hit rate of confident calls vs the naive "big follows big".
//  2. Every trade of every study run (research-data/quantStudy/out) is tagged with the forecast at its signal bar:
//     'big' (pBig ≥ 0.5, a big move expected next) or 'quiet'. Per strategy family: average R in each state.
//  3. Gated setups: a run whose trades in ONE state pass the 70 % rule (same rule as merge.ts, incl. the newest 30 %)
//     AND beat the run's ungated average R, where the ungated run did not already pass → src/setups/quantGated.json.
//     Only in categories where the forecast itself has skill (beats "big follows big" by 3+ points): a filter with
//     no skill (e.g. Deriv's random-number synthetics) can only select trades by luck.
//   npx vite-node scripts/expansionStudy.ts [dataDir] [outDir]
import fs from 'node:fs';
import path from 'node:path';
import { candleExpansion, ExpBar } from '../src/indicators/expansion';
import { DETECTORS } from '../src/setups/registry';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const outDir = process.argv[3] ?? 'research-data/quantStudy/out';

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

const RULE = { minTrades: 30, minWinRate: 0.7, minAvgR: 0.02, minPF: 1.15, minOos: 8, minOosWinRate: 0.65, minGain: 0.03 };
const stats = (rs: number[]) => {
  const n = rs.length;
  const w = rs.filter((r) => r > 0);
  const gl = -rs.filter((r) => r < 0).reduce((a, b) => a + b, 0);
  const gw = w.reduce((a, b) => a + b, 0);
  let eq = 0;
  let pk = 0;
  let dd = 0;
  for (const r of rs) {
    eq += r;
    pk = Math.max(pk, eq);
    dd = Math.max(dd, pk - eq);
  }
  return { n, winRate: n ? w.length / n : 0, avgR: n ? rs.reduce((a, b) => a + b, 0) / n : 0, pf: gl > 0 ? gw / gl : gw > 0 ? 99 : 0, maxDD: dd };
};
type St = ReturnType<typeof stats>;
const passes = (a: St, o: St) => a.n >= RULE.minTrades && a.winRate >= RULE.minWinRate && a.avgR >= RULE.minAvgR && a.pf >= RULE.minPF && o.n >= RULE.minOos && o.winRate >= RULE.minOosWinRate && o.avgR > 0;
const r3 = (x: number) => Number(x.toFixed(3));

// 1. Forecast per series.
const pByKey = new Map<string, Map<number, number>>();
const catHits: Record<string, { calls: number; hits: number; base: number; baseOk: number }> = {};
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const s = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; bars: ExpBar[] };
  if (s.bars.length < 400) continue;
  const r = candleExpansion(s.bars);
  const m = new Map<number, number>();
  s.bars.forEach((b, i) => m.set(b.t, r.pBig[i]));
  pByKey.set(f, m);
  const c = (catHits[s.cat] ??= { calls: 0, hits: 0, base: 0, baseOk: 0 });
  c.calls += r.calls;
  c.hits += r.hits;
  const ar = s.bars.map((b, i) => (i ? Math.abs(b.c / s.bars[i - 1].c - 1) : NaN));
  for (let i = 251; i < s.bars.length - 1; i++) {
    const med = ar.slice(i - 200, i).sort((x, y) => x - y)[100];
    c.base++;
    if (ar[i] > med === ar[i + 1] > med) c.baseOk++;
  }
}
console.log('Candle expansion forecast — confident calls (|p − 0.5| ≥ 0.1) right vs naive "big follows big":');
let tc = 0;
let th = 0;
for (const [cat, c] of Object.entries(catHits)) {
  tc += c.calls;
  th += c.hits;
  console.log(`  ${cat.padEnd(12)} ${((c.hits / c.calls) * 100).toFixed(1)}% of ${c.calls} calls · naive ${((c.baseOk / c.base) * 100).toFixed(1)}%`);
}
console.log(`  ALL          ${((th / tc) * 100).toFixed(1)}% of ${tc} calls`);
const skilled = new Set(Object.entries(catHits).filter(([, c]) => c.calls > 0 && c.hits / c.calls >= c.baseOk / c.base + 0.03).map(([k]) => k));
console.log(`  forecast has skill in: ${[...skilled].join(', ')}`);

// 2 + 3. Trades by forecast state.
const byId = new Map(DETECTORS.map((d) => [d.id, d]));
const fam: Record<string, { big: number[]; quiet: number[] }> = {};
const gated: unknown[] = [];
for (const file of fs.readdirSync(outDir).filter((f) => /^shard-\d+\.json$/.test(f))) {
  const runs = JSON.parse(fs.readFileSync(path.join(outDir, file), 'utf8')) as Run[];
  for (const run of runs) {
    const pm = pByKey.get(run.key);
    const d = byId.get(run.detector);
    if (!pm || !d || run.trades.length < RULE.minTrades) continue;
    const cut = run.t0 + 0.7 * (run.t1 - run.t0);
    const base = stats(run.trades.map((t) => t[1]));
    const baseOos = stats(run.trades.filter((t) => t[0] >= cut).map((t) => t[1]));
    const ff = (fam[d.family] ??= { big: [], quiet: [] });
    const part: Record<'big' | 'quiet', Array<[number, number]>> = { big: [], quiet: [] };
    for (const t of run.trades) {
      const p = pm.get(t[0]);
      if (p === undefined || !Number.isFinite(p)) continue;
      const k = p >= 0.5 ? 'big' : 'quiet';
      part[k].push(t);
      ff[k].push(t[1]);
    }
    if (passes(base, baseOos) || !skilled.has(run.cat)) continue; // already a setup / no forecast skill here
    for (const gate of ['big', 'quiet'] as const) {
      const tr = part[gate];
      const a = stats(tr.map((t) => t[1]));
      const o = stats(tr.filter((t) => t[0] >= cut).map((t) => t[1]));
      if (!passes(a, o) || a.avgR < base.avgR + RULE.minGain) continue;
      gated.push({
        cat: run.cat,
        id: run.detector,
        name: d.name,
        family: d.family,
        tf: run.tf,
        scope: 'market',
        venue: run.venue,
        symbol: run.symbol,
        market: run.label,
        gate,
        trades: a.n,
        winRate: r3(a.winRate),
        avgR: r3(a.avgR),
        pf: r3(a.pf),
        maxDD: r3(a.maxDD),
        oosTrades: o.n,
        oosWinRate: r3(o.winRate),
        oosAvgR: r3(o.avgR),
        baseWinRate: r3(base.winRate),
        baseAvgR: r3(base.avgR),
      });
    }
  }
}
console.log('\nAverage R per trade by forecast state at the signal bar (all runs):');
for (const [f, v] of Object.entries(fam).sort()) {
  const b = stats(v.big);
  const q = stats(v.quiet);
  console.log(`  ${f.padEnd(22)} before BIG ${b.avgR.toFixed(3)} R (${b.n}) · before QUIET ${q.avgR.toFixed(3)} R (${q.n}) · win ${(b.winRate * 100).toFixed(1)}% / ${(q.winRate * 100).toFixed(1)}%`);
}
const perCat: Record<string, number> = {};
for (const g of gated as Array<{ cat: string }>) perCat[g.cat] = (perCat[g.cat] ?? 0) + 1;
console.log(`\nGated setups passing the 70 % rule (and beating their ungated version): ${gated.length}`, perCat);
fs.writeFileSync('src/setups/quantGated.json', JSON.stringify({ generated: new Date().toISOString().slice(0, 10), rule: RULE, setups: gated }, null, 1));
process.exit(0);
