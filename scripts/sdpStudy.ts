// SDP model backtest (RESEARCH ONLY — nothing here is used by the app). scripts/sdpEngine.ts on every study market
// (research-data/quantStudy/data), costs = each market's round-trip cost × 1.25 charged in R, one position at a time.
// Timeframes: 5m, 15m, 30m (15m bars × 2) and the creator's model (5m entries, 15m structure / inefficiencies).
// "As taught" (all confluences, break + retest, TP1 the high + runner) is judged on everything; a fixed grid of 48
// versions is ranked on the OLDER 70 % and the chosen one judged on the NEWEST 30 %. No-look-ahead check included.
//   npx vite-node scripts/sdpStudy.ts
import fs from 'node:fs';
import path from 'node:path';
import { aggregate, Bar, runSdp, SDP_AS_TAUGHT, SDP_FULL, SdpParams } from './sdpEngine';
const NAMED: Array<[string, SdpParams]> = [['FULL rules · break + retest', SDP_FULL], ['FULL rules · limit at 0.88', { ...SDP_FULL, entry: 'limit' }], ['FULL rules · no bias', { ...SDP_FULL, bias: false }]];

const dir = 'research-data/quantStudy/data';
type J = { cat: string; symbol: string; tf: string; cost: number; bars: Array<{ t: number; o: number; h: number; l: number; c: number }> };
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
const load = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as J;

const TFS: Array<{ name: string; src: string; mult: number; structMult: number }> = [
  { name: '5m', src: '5m', mult: 1, structMult: 1 },
  { name: '15m', src: '15m', mult: 1, structMult: 1 },
  { name: '30m', src: '15m', mult: 2, structMult: 1 },
  { name: 'creator (5m entry, 15m structure)', src: '5m', mult: 1, structMult: 3 },
];
const GRID: SdpParams[] = [];
for (const requireDemand of [true, false])
  for (const requireFvg of [true, false])
    for (const bias of [true, false])
      for (const entry of ['retest', 'break'] as const)
        for (const exit of ['partial', 'high', 'ext'] as const) GRID.push({ ...SDP_AS_TAUGHT, requireDemand, requireFvg, bias, entry, exit });
const nm = (p: SdpParams) => `${p.requireDemand ? 'demand' : 'no-demand'} · ${p.requireFvg ? 'FVG' : 'no-FVG'} · ${p.bias ? 'daily bias' : 'no bias'} · ${p.entry} · exit ${p.exit}`;

type T = { r: number; g: number; cat: string; test: boolean; half: 1 | 2 };
const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, avgR: null as number | null, t: null as number | null, grossR: null as number | null };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, win: +(ts.filter((x) => x.r > 0).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null, grossR: +(ts.reduce((a, x) => a + x.g, 0) / n).toFixed(3) };
};
const by = (ts: T[]) => Object.fromEntries([...new Set(ts.map((x) => x.cat))].sort().map((c) => [c, st(ts.filter((x) => x.cat === c))]));

// No-look-ahead check on one market: every prefix must see the same trades (entry bars) as the full run.
{
  const f = files.find((x) => x.includes('frxXAUUSD__5m')) ?? files.find((x) => x.endsWith('__5m.json'))!;
  const b: Bar[] = load(f).bars;
  for (const p of [SDP_AS_TAUGHT, { ...SDP_AS_TAUGHT, structMult: 3 }, SDP_FULL, { ...SDP_FULL, entry: 'limit' as const }]) {
    const full = runSdp(b, p);
    for (const n of [1500, 3000, 4500]) {
      const part = runSdp(b.slice(0, n), p).map((t) => t.i);
      const want = full.filter((t) => t.i < n).map((t) => t.i);
      if (JSON.stringify(part) !== JSON.stringify(want)) throw new Error(`look-ahead: ${f} structMult ${p.structMult} prefix ${n}`);
    }
  }
  console.log('no-look-ahead check passed');
}

const out: Record<string, unknown> = {};
for (const tf of TFS) {
  const CFG = [SDP_AS_TAUGHT, ...GRID, ...NAMED.map((x) => x[1])];
  const all = CFG.map(() => [] as T[]);
  let markets = 0;
  for (const f of files.filter((x) => x.endsWith(`__${tf.src}.json`))) {
    const j = load(f);
    let bars: Bar[] = j.bars;
    if (tf.mult > 1) bars = aggregate(bars, tf.mult).s;
    if (bars.length < 600) continue;
    markets++;
    const cut = Math.floor(bars.length * 0.7);
    const mid = Math.floor(bars.length * 0.85);
    const cost = (j.cost || 0) * 1.25;
    CFG.forEach((p0, g) => {
      const p = { ...p0, structMult: tf.structMult };
      for (const t of runSdp(bars, p)) {
        if (t.how === 'open') continue;
        all[g].push({ r: t.r - cost / Math.abs(t.entry - t.stop), g: t.r, cat: j.cat, test: t.i >= cut, half: t.i < mid ? 1 : 2 });
      }
    });
  }
  const taught = all[0];
  const ranked = GRID.map((p, g) => ({ p, train: st(all[g + 1].filter((x) => !x.test)), test: st(all[g + 1].filter((x) => x.test)), tt: all[g + 1].filter((x) => x.test) }))
    .filter((x) => x.train.n >= 60)
    .sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
  const best = ranked[0];
  const res = {
    markets,
    asTaught: { all: st(taught), test: st(taught.filter((x) => x.test)), byClass: by(taught) },
    best: best ? { version: nm(best.p), train: best.train, test: best.test, halves: [st(best.tt.filter((x) => x.half === 1)), st(best.tt.filter((x) => x.half === 2))], byClass: by(best.tt) } : null,
    positiveOnTest: `${ranked.filter((x) => (x.test.avgR ?? -1) > 0).length} / ${ranked.length}`,
  };
  out[tf.name] = res;
  console.log(`\n== ${tf.name} (${markets} markets)`);
  console.log(`  AS TAUGHT  all: ${JSON.stringify(res.asTaught.all)}`);
  console.log(`             newest 30 %: ${JSON.stringify(res.asTaught.test)}`);
  console.log(`             by class: ${JSON.stringify(res.asTaught.byClass)}`);
  if (res.best) console.log(`  BEST GRID  ${res.best.version} | TRAIN ${JSON.stringify(res.best.train)} | TEST ${JSON.stringify(res.best.test)} | halves ${res.best.halves[0].avgR} / ${res.best.halves[1].avgR}`);
  console.log(`  versions positive on TEST after costs: ${res.positiveOnTest}`);
  NAMED.forEach(([label], q) => {
    const ts = all[1 + GRID.length + q];
    (res as Record<string, unknown>)[label] = { all: st(ts), test: st(ts.filter((x) => x.test)), byClass: by(ts) };
    console.log(`  ${label}: all ${JSON.stringify(st(ts))} | newest 30 % ${JSON.stringify(st(ts.filter((x) => x.test)))} | gold ${JSON.stringify(st(ts.filter((x) => x.cat === 'gold')))} | forex ${JSON.stringify(st(ts.filter((x) => x.cat === 'forex')))}`);
  });
}
fs.writeFileSync('research-data/sdpStudy.json', JSON.stringify({ generated: new Date().toISOString().slice(0, 10), costs: "each market's round-trip cost × 1.25", results: out }, null, 2));
console.log('\nwrote research-data/sdpStudy.json');
