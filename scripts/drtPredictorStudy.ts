// DRT Predictor study: do the SELL / BUY programs of src/indicators/drtPredictor.ts make money after costs, out of
// sample? Same method as scripts/drtStudy.ts and scripts/drtHhLlStudy.ts: every study market (research-data/quantStudy/
// data — forex, crypto, gold, stocks, indices, commodities, Deriv synthetics; 5m–4h), each market's round-trip cost
// × 1.25 charged in R. A grid FIXED IN ADVANCE (swing 5 / 10 / 20 × target 50 DRT / 25-75 DRT / range extreme × 9 AM
// filter off / on) is ranked per timeframe on the OLDER 70 % of every market (TRAIN); the chosen version is judged only
// on the NEWEST 30 % (TEST), split in two halves. The app default (swing 10, TP 50 DRT, no 9 AM filter) is reported on
// TEST too. One position at a time per market.
//   npx vite-node scripts/drtPredictorStudy.ts [dataDir]
// Writes research-data/drtPredictorStudy.json.
import fs from 'node:fs';
import path from 'node:path';
import type { DrtBar } from '../src/indicators/drt';
import { DEFAULT_PRED, PredParams, runDrtPredictor } from '../src/indicators/drtPredictor';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const TFS = ['5m', '15m', '1h', '4h'];
type Ver = { label: string; group: 'grid' | 'default'; p: PredParams };
const V: Ver[] = [];
for (const pivot of [5, 10, 20])
  for (const target of ['50', '25', 'range'] as const)
    for (const require9am of [false, true]) {
      const p = { ...DEFAULT_PRED, pivot, target, require9am };
      V.push({ label: `swing ${pivot} · TP ${target === 'range' ? 'range extreme' : target === '25' ? '25/75 DRT' : '50 DRT'}${require9am ? ' · 9 AM only' : ''}`, group: 'grid', p });
    }
V.push({ label: 'App default (swing 10 · TP 50 DRT)', group: 'default', p: { ...DEFAULT_PRED } });

type T = { r: number; g: number; cat: string; tf: string; test: boolean; half: 1 | 2; at9: boolean };
const res: T[][] = V.map(() => []);
let markets = 0;
const t0 = Date.now();
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; tf: string; cost: number; bars: DrtBar[] };
  if (!j.bars || j.bars.length < 1000 || !TFS.includes(j.tf)) continue;
  markets++;
  const bars = j.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  const cut = Math.floor(bars.length * 0.7);
  const mid = Math.floor(bars.length * 0.85);
  const cost = (j.cost || 0) * 1.25;
  V.forEach((v, g) => {
    for (const s of runDrtPredictor(bars, v.p).signals) {
      if (s.how === 'open' || s.r === undefined) continue;
      const r = s.r - cost / Math.abs(s.entry - s.stop);
      res[g].push({ r, g: s.r, cat: j.cat, tf: j.tf, test: s.i >= cut, half: s.i < mid ? 1 : 2, at9: s.at9 });
    }
  });
  process.stdout.write(`\r${markets} market files · ${Math.round((Date.now() - t0) / 1000)}s`);
}
console.log();

const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, avgR: null as number | null, t: null as number | null, grossR: null as number | null };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, win: +(ts.filter((x) => x.r > 0).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null, grossR: +(ts.reduce((a, x) => a + x.g, 0) / n).toFixed(3) };
};
const by = (ts: T[]) => {
  const o: Record<string, ReturnType<typeof st>> = {};
  for (const k of [...new Set(ts.map((t) => t.cat))].sort()) o[k] = st(ts.filter((t) => t.cat === k));
  return o;
};
const gradeOf = (test: ReturnType<typeof st>, h1: ReturnType<typeof st>, h2: ReturnType<typeof st>) =>
  (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 2 && test.n >= 30 && (h1.avgR ?? 0) > 0 && (h2.avgR ?? 0) > 0 ? 'A+' : (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 1 ? 'A' : (test.avgR ?? 0) > 0 ? 'B' : 'unproven';

console.log(`market files: ${markets} · grid ${V.filter((v) => v.group === 'grid').length} versions`);
const timeframes: Record<string, unknown> = {};
for (const tf of TFS) {
  const ranked = V.map((v, g) => ({ v, g })).filter((x) => x.v.group === 'grid')
    .map((x) => ({ ...x, train: st(res[x.g].filter((t) => !t.test && t.tf === tf)), test: st(res[x.g].filter((t) => t.test && t.tf === tf)) }))
    .filter((x) => x.train.n >= 100)
    .sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
  const best = ranked[0];
  let chosen: unknown;
  console.log(`\nTF ${tf}`);
  if (best) {
    const tt = res[best.g].filter((t) => t.test && t.tf === tf);
    const h1 = st(tt.filter((t) => t.half === 1));
    const h2 = st(tt.filter((t) => t.half === 2));
    const grade = gradeOf(best.test, h1, h2);
    chosen = { version: best.v.label, train: best.train, test: best.test, halves: [h1, h2], byClass: by(tt), grade, positiveVersionsOnTest: `${ranked.filter((x) => (x.test.avgR ?? -1) > 0).length} / ${ranked.length}` };
    console.log(`  chosen on TRAIN: ${best.v.label} | TRAIN ${best.train.avgR}R (${best.train.n}) | TEST ${JSON.stringify(best.test)} | halves ${h1.avgR} / ${h2.avgR} | ${grade} | versions positive on TEST ${ranked.filter((x) => (x.test.avgR ?? -1) > 0).length}/${ranked.length}`);
    console.log(`  TEST by class: ${Object.entries(by(tt)).map(([k, v]) => `${k} ${v.avgR}R (${v.n})`).join(' · ')}`);
  } else console.log('  not enough trades to choose');
  const dflt = V.findIndex((v) => v.group === 'default');
  const dt = res[dflt].filter((t) => t.test && t.tf === tf);
  const dAll = st(res[dflt].filter((t) => t.tf === tf));
  console.log(`  App default: TEST ${JSON.stringify(st(dt))} | all data ${dAll.avgR}R (${dAll.n}) | TEST by class: ${Object.entries(by(dt)).map(([k, v]) => `${k} ${v.avgR}R (${v.n})`).join(' · ')}`);
  timeframes[tf] = { chosen, appDefault: { test: st(dt), all: dAll, byClass: by(dt) } };
}

const out = { generated: new Date().toISOString().slice(0, 10), marketFiles: markets, split: 'older 70 % = TRAIN (choose), newest 30 % = TEST (judge)', costs: "each market's round-trip cost × 1.25", grid: V.filter((v) => v.group === 'grid').length, timeframes };
fs.writeFileSync('research-data/drtPredictorStudy.json', JSON.stringify(out, null, 2) + '\n');
console.log('\nwrote research-data/drtPredictorStudy.json');
