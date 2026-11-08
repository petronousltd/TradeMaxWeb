// DRT study (Ali Khan, Market Maker Trading): do the DRT models make money after costs, out of sample?
//  - Reversal (Type 2, the 5-step "DRT Model"): relative equal highs/lows at the origin → raid on an old swing (or
//    rebalance into an FVG) → close through the 25DRT → entry at the 25DRT / 50DRT / the CID close, target the origin.
//  - Continuation (Type 1, "DRT Foundation"): the origin sweeps the previous swing, then a close through the opposite
//    swing; entry on the 25 / 50 / 75DRT retrace, target the leg end (or half a range beyond).
// Every study market (research-data/quantStudy/data: forex, crypto, gold, stocks, indices, commodities, Deriv
// synthetics; 5m–4h). Costs: each market's round-trip cost × 1.25, charged in R. Two grids FIXED IN ADVANCE are ranked
// per timeframe on the OLDER 70 % of every market (TRAIN); the chosen versions are judged only on the NEWEST 30 % (TEST).
// The lessons' own settings and each concept on its own (equal highs, rebalance, major swings, HTF bias, SMT) are
// reported on TEST too, so the verdict does not depend on a selection. One position at a time per market and model.
//   npx vite-node scripts/drtStudy.ts [dataDir]
// Writes src/indicators/drtStudy.json (shown with the DRT detector's signals).
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DRT, DEFAULT_DRT_CONT, DRT_CONT_LESSON, DRT_LESSON, DrtBar, DrtContParams, DrtParams, DrtTrade, runDrt, runDrtContinuation,
} from '../src/indicators/drt';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
type V = { label: string; group: 'rev' | 'cont' | 'lesson' | 'concept'; run: (b: DrtBar[]) => DrtTrade[] };
const V: V[] = [];
const revName = (p: DrtParams) =>
  `Reversal ${p.model === 'cid' ? 'CID close' : `${p.model}DRT`} · swing ${p.k} · ${p.step2 === 'either' ? 'raid or rebalance' : 'raid'}${p.htf ? ` · HTF ×${p.htf}` : ''}`;
const contName = (c: DrtContParams) =>
  `Continuation ${c.level}DRT · swing ${c.k} · target ${c.target === 'end' ? 'leg end' : 'beyond'}${c.sweep ? ' · sweep' : ''}${c.htf ? ` · HTF ×${c.htf}` : ''}`;
for (const k of [3, 5])
  for (const model of ['cid', '25', '50'] as const)
    for (const step2 of ['raid', 'either'] as const)
      for (const htf of [0, 4]) {
        const p: DrtParams = { ...DEFAULT_DRT, k, model, step2, htf };
        V.push({ label: revName(p), group: 'rev', run: (b) => runDrt(b, p).trades });
      }
for (const k of [3, 5])
  for (const level of ['50', '75'] as const)
    for (const target of ['end', 'ext'] as const)
      for (const htf of [0, 4])
        for (const sweep of [true, false]) {
          const c: DrtContParams = { ...DEFAULT_DRT_CONT, k, level, target, htf, sweep };
          V.push({ label: contName(c), group: 'cont', run: (b) => runDrtContinuation(b, c).trades });
        }
// The lessons' own settings.
for (const model of ['25', '50', 'cid'] as const) V.push({ label: DRT_LESSON[model], group: 'lesson', run: (b) => runDrt(b, { ...DEFAULT_DRT, model }).trades });
for (const level of ['25', '50', '75'] as const) V.push({ label: DRT_CONT_LESSON[level], group: 'lesson', run: (b) => runDrtContinuation(b, { ...DEFAULT_DRT_CONT, level }).trades });
// Each concept on its own, against the lesson's Entry 1 / Continuation 50DRT.
const CONCEPTS: Array<[string, (b: DrtBar[]) => DrtTrade[]]> = [
  ['Entry 1 without the equal-highs rule', (b) => runDrt(b, { ...DEFAULT_DRT, requireEqual: false }).trades],
  ['Entry 1 + rebalance (raid or FVG)', (b) => runDrt(b, { ...DEFAULT_DRT, step2: 'either' }).trades],
  ['Entry 1, rebalance only', (b) => runDrt(b, { ...DEFAULT_DRT, step2: 'rebalance' }).trades],
  ['Entry 1, major swings only (strength 10)', (b) => runDrt(b, { ...DEFAULT_DRT, liqK: 10 }).trades],
  ['Entry 1 + HTF bias (×4)', (b) => runDrt(b, { ...DEFAULT_DRT, htf: 4 }).trades],
  ['Continuation 50DRT + HTF bias (×4)', (b) => runDrtContinuation(b, { ...DEFAULT_DRT_CONT, htf: 4 }).trades],
  ['Continuation 50DRT, target beyond the leg', (b) => runDrtContinuation(b, { ...DEFAULT_DRT_CONT, target: 'ext' }).trades],
  ['Continuation 50DRT without the sweep rule', (b) => runDrtContinuation(b, { ...DEFAULT_DRT_CONT, sweep: false }).trades],
];
for (const [label, run] of CONCEPTS) V.push({ label, group: 'concept', run });

type T = { r: number; g: number; cat: string; tf: string; test: boolean; half: 1 | 2; win: boolean };
const res: T[][] = V.map(() => []);
let markets = 0;
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; tf: string; cost: number; bars: DrtBar[] };
  if (!j.bars || j.bars.length < 1000) continue;
  markets++;
  const bars = j.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  const cut = Math.floor(bars.length * 0.7);
  const mid = Math.floor(bars.length * 0.85);
  const cost = (j.cost || 0) * 1.25;
  V.forEach((v, g) => {
    for (const t of v.run(bars)) {
      if (t.how === 'open') continue;
      const r = t.r - cost / Math.abs(t.entry - t.stop);
      res[g].push({ r, g: t.r, cat: j.cat, tf: j.tf, test: t.i >= cut, half: t.i < mid ? 1 : 2, win: r > 0 });
    }
  });
  process.stdout.write(`\r${markets} markets`);
}
console.log();

const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, avgR: null as number | null, t: null as number | null, grossR: null as number | null };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  return {
    n,
    win: +(ts.filter((x) => x.win).length / n).toFixed(3),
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
  const pick = (group: 'rev' | 'cont') => {
    const ranked = V.map((v, g) => ({ v, g })).filter((x) => x.v.group === group)
      .map((x) => ({ ...x, train: st(res[x.g].filter((t) => !t.test && t.tf === tf)), test: st(res[x.g].filter((t) => t.test && t.tf === tf)) }))
      .filter((x) => x.train.n >= 100)
      .sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
    if (!ranked.length) return undefined;
    const b = ranked[0];
    const tt = res[b.g].filter((t) => t.test && t.tf === tf);
    const h1 = st(tt.filter((t) => t.half === 1));
    const h2 = st(tt.filter((t) => t.half === 2));
    return { version: b.v.label, train: b.train, test: b.test, halves: [h1, h2], byClass: by(tt, (t) => t.cat), grade: gradeOf(b.test, h1, h2), positiveVersionsOnTest: `${ranked.filter((x) => (x.test.avgR ?? -1) > 0).length} / ${ranked.length}` };
  };
  const reversal = pick('rev');
  const continuation = pick('cont');
  const rows = (group: 'lesson' | 'concept') =>
    Object.fromEntries(V.map((v, g) => ({ v, g })).filter((x) => x.v.group === group).map((x) => {
      const ts = res[x.g].filter((t) => t.test && t.tf === tf);
      return [x.v.label, { test: st(ts), byClass: by(ts, (t) => t.cat) }];
    }));
  const published = rows('lesson');
  const concepts = rows('concept');
  timeframes[tf] = { reversal, continuation, published, concepts };
  console.log(`\nTF ${tf}`);
  for (const [name, x] of [['best reversal', reversal], ['best continuation', continuation]] as const)
    if (x) console.log(`  ${name}: ${x.version} | TRAIN ${x.train.avgR} (${x.train.n}) | TEST ${JSON.stringify(x.test)} | halves ${x.halves[0].avgR} / ${x.halves[1].avgR} | ${x.grade} | positive on TEST ${x.positiveVersionsOnTest}`);
  for (const [label, v] of Object.entries(published)) console.log(`  lesson  ${label}: ${JSON.stringify(v.test)}`);
  for (const [label, v] of Object.entries(concepts)) console.log(`  concept ${label}: ${JSON.stringify(v.test)}`);
}

// Step 3 — SMT. Correlated pairs (both directions), the lesson's entries with SMT required vs the SAME markets without.
const PAIRS = [
  ['forex__deriv__frxEURUSD', 'forex__deriv__frxGBPUSD'],
  ['forex__cx-kraken__EUR_USD', 'forex__cx-kraken__GBP_USD'],
  ['crypto__binance__BTCUSDT', 'crypto__binance__ETHUSDT'],
  ['indices__deriv__OTC_NDX', 'indices__deriv__OTC_SPC'],
  ['indices__deriv__OTC_DJI', 'indices__deriv__OTC_SPC'],
  ['indices__hyperliquid__xyz_XYZ100', 'indices__hyperliquid__xyz_SP500'],
];
type J = { cat: string; tf: string; cost: number; bars: DrtBar[] };
const load = (stem: string, tf: string): J | undefined => {
  const f = path.join(dataDir, `${stem}__${tf}.json`);
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as J) : undefined;
};
const smtOut: Record<string, unknown> = {};
console.log('\nStep 3 — SMT vs a correlated market (same markets, lesson entries):');
for (const tf of ['5m', '15m', '1h', '4h']) {
  const rowsSmt: Record<string, unknown> = {};
  for (const model of ['25', '50', 'cid'] as const) {
    const without: T[] = [];
    const withSmt: T[] = [];
    let pairs = 0;
    for (const [a, c] of PAIRS)
      for (const [x, y] of [[a, c], [c, a]]) {
        const m = load(x, tf);
        const pe = load(y, tf);
        if (!m || !pe || m.bars.length < 500) continue;
        pairs++;
        const cut = Math.floor(m.bars.length * 0.7);
        const mid = Math.floor(m.bars.length * 0.85);
        const cost = (m.cost || 0) * 1.25;
        for (const [smt, sink] of [[false, without], [true, withSmt]] as const)
          for (const t of runDrt(m.bars, { ...DEFAULT_DRT, model, smt }, pe.bars).trades) {
            if (t.how === 'open') continue;
            const r = t.r - cost / Math.abs(t.entry - t.stop);
            sink.push({ r, g: t.r, cat: m.cat, tf, test: t.i >= cut, half: t.i < mid ? 1 : 2, win: r > 0 });
          }
      }
    const row = { markets: pairs, without: { all: st(without), test: st(without.filter((t) => t.test)) }, withSmt: { all: st(withSmt), test: st(withSmt.filter((t) => t.test)) } };
    rowsSmt[DRT_LESSON[model]] = row;
    console.log(`  ${tf} ${DRT_LESSON[model]} (${pairs} markets): without SMT ${JSON.stringify(row.without.all)} | WITH SMT ${JSON.stringify(row.withSmt.all)}`);
  }
  smtOut[tf] = rowsSmt;
}

const out = { generated: new Date().toISOString().slice(0, 10), markets, split: 'older 70 % = TRAIN (choose), newest 30 % = TEST (judge)', costs: "each market's round-trip cost × 1.25", grids: { reversal: V.filter((v) => v.group === 'rev').length, continuation: V.filter((v) => v.group === 'cont').length }, timeframes, smt: smtOut };
fs.writeFileSync('src/indicators/drtStudy.json', JSON.stringify(out, null, 2) + '\n');
console.log('\nwrote src/indicators/drtStudy.json');
