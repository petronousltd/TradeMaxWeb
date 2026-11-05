// TM Structure Pro study: do its BUY / SELL signals (with SL and the TP1–TP3 scale-out) make money after costs?
// Every study market (research-data/quantStudy/data: forex, crypto, gold, stocks, indices, commodities, Deriv
// synthetics; 5m–4h, 5000 candles each). Candles only, so every feed counts. Costs: each market's round-trip cost
// × 1.25, charged in R. A grid FIXED IN ADVANCE (36 versions) is ranked per timeframe on the OLDER 70 % of every
// market (TRAIN); the chosen version is judged only on the NEWEST 30 % (TEST). One position at a time.
//   npx vite-node scripts/tmStructureStudy.ts [dataDir]
// Writes src/indicators/tmStructureStudy.json (shown in the indicator legend and its settings).
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SP, runStructurePro, SpBar, SpParams } from '../src/indicators/tmStructurePro';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const GRID: SpParams[] = [];
for (const trigger of ['bos', 'choch', 'any'] as const)
  for (const pivot of [3, 5])
    for (const tpMode of ['traditional', 'minimal', 'hybrid'] as const)
      for (const slMode of ['swing', 'atr'] as const) GRID.push({ ...DEFAULT_SP, trigger, pivot, tpMode, slMode });
const name = (p: SpParams) => `${p.trigger.toUpperCase()} · swing ${p.pivot} · TP ${p.tpMode} · SL ${p.slMode}`;

type T = { r: number; g: number; cat: string; tf: string; dir: 1 | -1; test: boolean; half: 1 | 2; tp1: boolean };
const res: T[][] = GRID.map(() => []);
let markets = 0;
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; tf: string; cost: number; bars: Array<{ t: number; o: number; h: number; l: number; c: number }> };
  if (!j.bars || j.bars.length < 1000) continue;
  markets++;
  const bars: SpBar[] = j.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  const cut = Math.floor(bars.length * 0.7);
  const mid = Math.floor(bars.length * 0.85);
  const cost = (j.cost || 0) * 1.25;
  GRID.forEach((p, g) => {
    for (const s of runStructurePro(bars, p).signals) {
      if (!s.result || s.result.open) continue;
      const risk = Math.abs(s.entry - s.sl);
      res[g].push({ r: s.result.r - cost / risk, g: s.result.r, cat: j.cat, tf: j.tf, dir: s.dir, test: s.i >= cut, half: s.i < mid ? 1 : 2, tp1: s.result.hits >= 1 });
    }
  });
  process.stdout.write(`\r${markets} markets`);
}
console.log();

const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, tp1: null as number | null, avgR: null as number | null, t: null as number | null, grossR: null as number | null };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  return {
    n,
    win: +(ts.filter((x) => x.r > 0).length / n).toFixed(3),
    tp1: +(ts.filter((x) => x.tp1).length / n).toFixed(3),
    avgR: +m.toFixed(3),
    t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null,
    grossR: +(ts.reduce((a, x) => a + x.g, 0) / n).toFixed(3),
  };
};
const by = (ts: T[], key: (t: T) => string) => {
  const o: Record<string, ReturnType<typeof st>> = {};
  for (const k of [...new Set(ts.map(key))].sort()) o[k] = st(ts.filter((t) => key(t) === k));
  return o;
};
const gradeOf = (test: ReturnType<typeof st>, h1: ReturnType<typeof st>, h2: ReturnType<typeof st>) =>
  (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 2 && test.n >= 30 && (h1.avgR ?? 0) > 0 && (h2.avgR ?? 0) > 0 ? 'A+' : (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 1 ? 'A' : (test.avgR ?? 0) > 0 ? 'B' : 'unproven';

console.log(`markets: ${markets}`);
const timeframes: Record<string, unknown> = {};
for (const tf of ['5m', '15m', '1h', '4h']) {
  const ranked = GRID.map((p, g) => ({ p, g, train: st(res[g].filter((t) => !t.test && t.tf === tf)), test: st(res[g].filter((t) => t.test && t.tf === tf)) }))
    .filter((x) => x.train.n >= 100)
    .sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
  if (!ranked.length) continue;
  const b = ranked[0];
  const tt = res[b.g].filter((t) => t.test && t.tf === tf);
  const h1 = st(tt.filter((t) => t.half === 1));
  const h2 = st(tt.filter((t) => t.half === 2));
  const grade = gradeOf(b.test, h1, h2);
  timeframes[tf] = { version: name(b.p), params: b.p, train: b.train, test: b.test, halves: [h1, h2], byClass: by(tt, (t) => t.cat), grade, runnersUp: ranked.slice(1, 4).map((x) => ({ version: name(x.p), train: x.train, test: x.test })) };
  console.log(`TF ${tf}: ${name(b.p)} | TRAIN ${JSON.stringify(b.train)} | TEST ${JSON.stringify(b.test)} | halves ${h1.avgR} / ${h2.avgR} | ${grade}`);
  console.log(`   by class: ${JSON.stringify(by(tt, (t) => t.cat))}`);
  ranked.slice(1, 4).forEach((x) => console.log(`   runner-up ${name(x.p)} | TRAIN ${x.train.avgR} | TEST ${JSON.stringify(x.test)}`));
}
// Default settings (BOS · swing 3 · traditional · swing SL) on every timeframe, for reference.
const d = GRID.findIndex((p) => p.trigger === 'bos' && p.pivot === 3 && p.tpMode === 'traditional' && p.slMode === 'swing');
const defaults = { version: name(GRID[d]), byTf: by(res[d].filter((t) => t.test), (t) => t.tf), byClass: by(res[d].filter((t) => t.test), (t) => t.cat) };
console.log(`defaults TEST by tf: ${JSON.stringify(defaults.byTf)}`);
fs.writeFileSync(
  'src/indicators/tmStructureStudy.json',
  JSON.stringify({ generated: new Date().toISOString().slice(0, 10), markets, split: 'older 70 % = TRAIN (choose), newest 30 % = TEST (judge)', costs: "each market's round-trip cost × 1.25", grid: GRID.length, timeframes, defaults }, null, 1) + '\n',
);
