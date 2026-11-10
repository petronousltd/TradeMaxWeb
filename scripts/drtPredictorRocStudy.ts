// DRT Predictor + ROC Signals study: does taking the Predictor's SELL / BUY programs ONLY when ROC Signals agrees raise
// the win rate and the result, after costs, out of sample? Same method as scripts/drtPredictorStudy.ts (research-data/
// quantStudy/data, every market and timeframe, round-trip cost × 1.25 in R, choose on the OLDER 70 % of every market,
// judge on the NEWEST 30 %). Filters FIXED IN ADVANCE, each using only bars up to the entry (sell shown; buy mirrors):
//   below0   ROC < 0 at entry                  · falling  ROC lower than on the bar before
//   cross3   ROC crossed below 0 within 3 bars · div10    a bearish ROC divergence confirmed within 10 bars
//   ob5      ROC above its +2σ band within 5 bars (overbought → exhaustion)
// × ROC length 9 / 12 / 25, on two Predictor bases: the app default (swing 10, TP 50 DRT) and the best 4h version of
// the Predictor study (swing 5, TP range extreme). Every filtered version is compared with its own unfiltered base.
//   npx vite-node scripts/drtPredictorRocStudy.ts [dataDir]
// Writes research-data/drtPredictorRocStudy.json.
import fs from 'node:fs';
import path from 'node:path';
import type { DrtBar } from '../src/indicators/drt';
import { DEFAULT_PRED, PredParams, PredSignal, runDrtPredictor } from '../src/indicators/drtPredictor';
import { rocSignals } from '../src/indicators/library';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const TFS = ['5m', '15m', '1h', '4h'];
const BASES: Array<[string, PredParams]> = [
  ['default (swing 10 · TP 50 DRT)', { ...DEFAULT_PRED }],
  ['swing 5 · TP range extreme', { ...DEFAULT_PRED, pivot: 5, target: 'range' }],
];
const LENS = [9, 12, 25];
type Filt = 'none' | 'below0' | 'falling' | 'cross3' | 'div10' | 'ob5';
const FILTS: Filt[] = ['none', 'below0', 'falling', 'cross3', 'div10', 'ob5'];
const FILT_NAME: Record<Filt, string> = { none: 'no ROC filter', below0: 'ROC on the right side of 0', falling: 'ROC turning the trade’s way', cross3: 'fresh ROC zero cross (3 bars)', div10: 'ROC divergence (10 bars)', ob5: 'ROC overbought / oversold (5 bars)' };
const OPTS = { obos: 'Adaptive ±σ' as const, bandLen: 100, bandK: 2, fixed: 5, divLen: 5 };

/** Does ROC agree with a program at its entry bar (only bars ≤ i)? */
function agrees(f: Filt, s: PredSignal, r: ReturnType<typeof rocSignals>): boolean {
  const i = s.i;
  const d = s.dir;
  const v = r.roc[i];
  if (f === 'none') return true;
  if (!Number.isFinite(v)) return false;
  if (f === 'below0') return d === -1 ? v < 0 : v > 0;
  if (f === 'falling') return i > 0 && (d === -1 ? v < r.roc[i - 1] : v > r.roc[i - 1]);
  const back = (n: number, hit: (x: number) => boolean) => {
    for (let x = i; x >= Math.max(0, i - n); x--) if (hit(x)) return true;
    return false;
  };
  if (f === 'cross3') return back(3, (x) => r.signal[x] === d);
  if (f === 'div10') return back(10, (x) => Number.isFinite(d === -1 ? r.bearDiv[x] : r.bullDiv[x]));
  return back(5, (x) => (d === -1 ? Number.isFinite(r.upper[x]) && r.roc[x] >= r.upper[x] : Number.isFinite(r.lower[x]) && r.roc[x] <= r.lower[x]));
}

type T = { r: number; cat: string; tf: string; test: boolean; half: 1 | 2 };
type Key = string; // base|len|filter
const res = new Map<Key, T[]>();
const push = (k: Key, t: T) => {
  const a = res.get(k);
  if (a) a.push(t);
  else res.set(k, [t]);
};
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
  const rocs = new Map(LENS.map((n) => [n, rocSignals(bars.map((b) => b.c), bars.map((b) => b.h), bars.map((b) => b.l), n, OPTS)]));
  for (const [bName, bp] of BASES) {
    const sigs = runDrtPredictor(bars, bp).signals.filter((s) => s.how !== 'open' && s.r !== undefined);
    for (const s of sigs) {
      const t: T = { r: s.r! - cost / Math.abs(s.entry - s.stop), cat: j.cat, tf: j.tf, test: s.i >= cut, half: s.i < mid ? 1 : 2 };
      for (const n of LENS) for (const fl of FILTS) if ((fl !== 'none' || n === 12) && agrees(fl, s, rocs.get(n)!)) push(`${bName}|${fl === 'none' ? 0 : n}|${fl}`, t);
    }
  }
  process.stdout.write(`\r${markets} market files · ${Math.round((Date.now() - t0) / 1000)}s`);
}
console.log();

const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, avgR: null as number | null, t: null as number | null };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, win: +(ts.filter((x) => x.r > 0).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null };
};

console.log(`market files: ${markets}`);
const out: Record<string, unknown> = {};
for (const tf of TFS) {
  console.log(`\nTF ${tf}`);
  const tfOut: Record<string, unknown> = {};
  for (const [bName] of BASES) {
    const all = (k: Key) => (res.get(k) ?? []).filter((t) => t.tf === tf);
    const baseK = `${bName}|0|none`;
    const baseTest = st(all(baseK).filter((t) => t.test));
    const rows = LENS.flatMap((n) => FILTS.filter((f) => f !== 'none').map((f) => ({ k: `${bName}|${n}|${f}`, label: `ROC ${n} · ${FILT_NAME[f]}` })))
      .map((x) => ({ ...x, train: st(all(x.k).filter((t) => !t.test)), test: st(all(x.k).filter((t) => t.test)) }))
      .filter((x) => x.train.n >= 50)
      .sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
    const best = rows[0];
    const beatBaseOnTest = rows.filter((x) => (x.test.avgR ?? -9) > (baseTest.avgR ?? -9) && x.test.n >= 20).length;
    console.log(`  ${bName}: NO FILTER TEST ${JSON.stringify(baseTest)}`);
    if (best) {
      const tt = all(best.k).filter((t) => t.test);
      console.log(`    chosen on TRAIN: ${best.label} | TRAIN ${JSON.stringify(best.train)} | TEST ${JSON.stringify(best.test)} | halves ${st(tt.filter((t) => t.half === 1)).avgR} / ${st(tt.filter((t) => t.half === 2)).avgR}`);
    }
    console.log(`    filters beating no-filter on TEST: ${beatBaseOnTest} / ${rows.length}`);
    for (const x of rows.slice(0, 4)) console.log(`      ${x.label}: TEST ${JSON.stringify(x.test)}`);
    tfOut[bName] = { noFilter: baseTest, chosen: best ? { label: best.label, train: best.train, test: best.test } : undefined, beatNoFilterOnTest: `${beatBaseOnTest} / ${rows.length}`, all: rows.map((x) => ({ label: x.label, train: x.train, test: x.test })) };
  }
  out[tf] = tfOut;
}
fs.writeFileSync('research-data/drtPredictorRocStudy.json', JSON.stringify({ generated: new Date().toISOString().slice(0, 10), marketFiles: markets, split: 'older 70 % = TRAIN (choose), newest 30 % = TEST (judge)', costs: "each market's round-trip cost × 1.25", timeframes: out }, null, 2) + '\n');
console.log('\nwrote research-data/drtPredictorRocStudy.json');
