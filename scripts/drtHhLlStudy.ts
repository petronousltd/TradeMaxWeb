// DRT HH/LL study: does the structure dealing range (src/indicators/drtHhLl.ts) make money after costs, out of sample?
// Same method as scripts/drtStudy.ts: every study market (research-data/quantStudy/data — forex, crypto, gold, stocks,
// indices, commodities, Deriv synthetics; 5m–4h), each market's round-trip cost × 1.25 charged in R. A grid FIXED IN
// ADVANCE is ranked per timeframe on the OLDER 70 % of every market (TRAIN); the chosen version is judged only on the
// NEWEST 30 % (TEST), split in two halves. The app's default (50DRT, TP at the HH / LL, HTF 4h + 1D) and the HTF filter
// on its own are reported on TEST too, so the verdict does not hang on a selection. One position at a time per market.
//   npx vite-node scripts/drtHhLlStudy.ts [dataDir]
// Writes research-data/drtHhLlStudy.json.
import fs from 'node:fs';
import path from 'node:path';
import type { DrtBar, DrtTrade } from '../src/indicators/drt';
import { DEFAULT_HHLL, hhllHtfMults, HhLlParams, runDrtHhLl } from '../src/indicators/drtHhLl';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const TF_MS: Record<string, number> = { '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000 };
type HtfSel = 'off' | '4h' | '1d' | 'both';
type Ver = { label: string; group: 'grid' | 'default' | 'concept'; p: Omit<HhLlParams, 'htf'>; htf: HtfSel };
const V: Ver[] = [];
const name = (p: Omit<HhLlParams, 'htf'>, htf: HtfSel) => `${p.level}DRT · swing ${p.k} · TP ${p.target === 'end' ? 'HH/LL' : '½ beyond'} · HTF ${htf}`;
for (const k of [3, 5])
  for (const level of ['25', '50', '75'] as const)
    for (const target of ['end', 'ext'] as const)
      for (const htf of ['off', '4h', '1d', 'both'] as const) {
        const p = { ...DEFAULT_HHLL, k, level, target };
        V.push({ label: name(p, htf), group: 'grid', p, htf });
      }
V.push({ label: 'App default (50DRT · TP HH/LL · HTF 4h + 1D)', group: 'default', p: { ...DEFAULT_HHLL }, htf: 'both' });
V.push({ label: 'Same, no HTF filter', group: 'concept', p: { ...DEFAULT_HHLL }, htf: 'off' });
V.push({ label: 'Same, HTF 4h only', group: 'concept', p: { ...DEFAULT_HHLL }, htf: '4h' });
V.push({ label: 'Same, HTF 1D only', group: 'concept', p: { ...DEFAULT_HHLL }, htf: '1d' });
// Exit on the opposite structure (a new LL closes a long, a new HH a short) — each fixed version with it switched on.
for (const v of V.filter((x) => x.group !== 'grid').slice())
  V.push({ label: `${v.label} + exit on opposite LL / HH`, group: 'concept', p: { ...v.p, exitOnFlip: true }, htf: v.htf });
for (const level of ['25', '50', '75'] as const)
  for (const target of ['end', 'ext'] as const)
    V.push({ label: `${level}DRT · swing 3 · TP ${target === 'end' ? 'HH/LL' : '½ beyond'} · HTF both + exit on opposite LL / HH`, group: 'concept', p: { ...DEFAULT_HHLL, level, target, exitOnFlip: true }, htf: 'both' });

type T = { r: number; g: number; cat: string; tf: string; test: boolean; half: 1 | 2 };
const res: T[][] = V.map(() => []);
let markets = 0;
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; tf: string; cost: number; bars: DrtBar[] };
  if (!j.bars || j.bars.length < 1000 || !TF_MS[j.tf]) continue;
  markets++;
  const bars = j.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  const cut = Math.floor(bars.length * 0.7);
  const mid = Math.floor(bars.length * 0.85);
  const cost = (j.cost || 0) * 1.25;
  V.forEach((v, g) => {
    const trades: DrtTrade[] = runDrtHhLl(bars, { ...v.p, htf: hhllHtfMults(TF_MS[j.tf], v.htf) }).trades;
    for (const t of trades) {
      if (t.how === 'open') continue;
      const r = t.r - cost / Math.abs(t.entry - t.stop);
      res[g].push({ r, g: t.r, cat: j.cat, tf: j.tf, test: t.i >= cut, half: t.i < mid ? 1 : 2 });
    }
  });
  process.stdout.write(`\r${markets} market files`);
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
for (const tf of Object.keys(TF_MS)) {
  const ranked = V.map((v, g) => ({ v, g })).filter((x) => x.v.group === 'grid')
    .map((x) => ({ ...x, train: st(res[x.g].filter((t) => !t.test && t.tf === tf)), test: st(res[x.g].filter((t) => t.test && t.tf === tf)) }))
    .filter((x) => x.train.n >= 100)
    .sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
  const best = ranked[0];
  let chosen: unknown;
  if (best) {
    const tt = res[best.g].filter((t) => t.test && t.tf === tf);
    const h1 = st(tt.filter((t) => t.half === 1));
    const h2 = st(tt.filter((t) => t.half === 2));
    chosen = { version: best.v.label, train: best.train, test: best.test, halves: [h1, h2], byClass: by(tt), grade: gradeOf(best.test, h1, h2), positiveVersionsOnTest: `${ranked.filter((x) => (x.test.avgR ?? -1) > 0).length} / ${ranked.length}` };
    console.log(`\nTF ${tf}\n  chosen on TRAIN: ${best.v.label} | TRAIN ${best.train.avgR}R (${best.train.n}) | TEST ${JSON.stringify(best.test)} | halves ${h1.avgR} / ${h2.avgR} | ${gradeOf(best.test, h1, h2)} | versions positive on TEST ${ranked.filter((x) => (x.test.avgR ?? -1) > 0).length}/${ranked.length}`);
    console.log(`  TEST by class: ${Object.entries(by(tt)).map(([k, v]) => `${k} ${v.avgR}R (${v.n})`).join(' · ')}`);
  } else console.log(`\nTF ${tf}: not enough trades`);
  const fixed = Object.fromEntries(
    V.map((v, g) => ({ v, g })).filter((x) => x.v.group !== 'grid').map((x) => {
      const tt = res[x.g].filter((t) => t.test && t.tf === tf);
      const all = st(res[x.g].filter((t) => t.tf === tf));
      console.log(`  ${x.v.label}: TEST ${JSON.stringify(st(tt))} | all data ${all.avgR}R (${all.n})`);
      return [x.v.label, { test: st(tt), all, byClass: by(tt) }];
    }),
  );
  timeframes[tf] = { chosen, fixed };
}

const out = { generated: new Date().toISOString().slice(0, 10), marketFiles: markets, split: 'older 70 % = TRAIN (choose), newest 30 % = TEST (judge)', costs: "each market's round-trip cost × 1.25", grid: V.filter((v) => v.group === 'grid').length, timeframes };
fs.writeFileSync('research-data/drtHhLlStudy.json', JSON.stringify(out, null, 2) + '\n');
console.log('\nwrote research-data/drtHhLlStudy.json');
