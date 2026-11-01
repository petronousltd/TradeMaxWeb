// Liquidity Map "next draw" study: on every study market (research-data/quantStudy/data: forex, crypto, gold, stocks,
// indices, commodities, Deriv synthetics; 5m–4h), at each bar close take the nearest untaken liquidity pool above and
// below (src/indicators/liquidityMap.ts) and record which one price reaches first within HORIZON bars.
//   Baseline = random walk: P(up first) = dd / (du + dd) (the nearer pool wins by distance alone).
//   Model    = logistic on [distance, pool strength, trend, last sweep side, displacement], fitted per asset class on
//              the older 70 % of each market and scored on its newest 30 % (out of sample).
// Writes src/indicators/liquidityDraw.json with the fitted weights and the out-of-sample scores; the chart shows
// those scores and only marks a class as "beats distance" when the model's log loss and hit rate beat the baseline.
//   npx vite-node scripts/liquidityStudy.ts [dataDir]
import fs from 'node:fs';
import path from 'node:path';
import type { ExpBar } from '../src/indicators/expansion';
import { baselineProbability, DRAW_FEATURE_NAMES, drawProbability, DrawModel, firstTouch, LiquidityEngine } from '../src/indicators/liquidityMap';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const HORIZON = 200;
const STEP = 2; // every 2nd bar (neighbouring bars share the same target pools)

interface Sample {
  x: number[];
  y: 0 | 1;
  base: number;
}
const byCat = new Map<string, { train: Sample[]; test: Sample[]; markets: number }>();
const AFTER = 10;
const sweepStats = new Map<string, { sweep: number[]; break: number[]; any: number[] }>();

for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; bars: ExpBar[] };
  const bars = j.bars;
  if (!bars || bars.length < 600) continue;
  const eng = new LiquidityEngine();
  const cut = Math.floor(bars.length * 0.7);
  const slot = byCat.get(j.cat) ?? { train: [], test: [], markets: 0 };
  slot.markets++;
  byCat.set(j.cat, slot);
  const sw = sweepStats.get(j.cat) ?? { sweep: [] as number[], break: [] as number[], any: [] as number[] };
  sweepStats.set(j.cat, sw);
  for (let i = 0; i < bars.length; i++) {
    const before = eng.sweeps.length;
    eng.push(bars[i]);
    // Sweep / break follow-through: move over the next AFTER bars, signed so + = away from the taken side
    // (sell-side taken → up), in ATR; `any` = the same measure at every bar (signed by a coin flip proxy: +up).
    if (i >= 100 && i + AFTER < bars.length && eng.atr > 0) {
      const fwd = (bars[i + AFTER].c - bars[i].c) / eng.atr;
      if (i % 5 === 0) sw.any.push(Math.abs(fwd));
      for (const s of eng.sweeps.slice(before)) {
        if (s.t !== bars[i].t) continue;
        const dir = s.pool.side === 'sell' ? 1 : -1;
        sw[s.how].push(dir * fwd);
      }
    }
    if (i < 100 || i % STEP) continue;
    const feat = eng.drawFeatures();
    if (!feat) continue;
    const y = firstTouch(bars, i, feat.above.price, feat.below.price, HORIZON);
    if (y === undefined) continue;
    const s = { x: feat.x, y, base: baselineProbability(feat) };
    // Train samples must resolve before the test window (no look-ahead across the cut).
    if (i >= cut) slot.test.push(s);
    else if (i + HORIZON < cut) slot.train.push(s);
  }
}

const prob = (x: number[], m: DrawModel) => 1 / (1 + Math.exp(-(m.b + m.w.reduce((a, w, i) => a + w * x[i], 0))));

function fit(samples: Sample[]): DrawModel {
  const d = DRAW_FEATURE_NAMES.length;
  const w = new Array(d).fill(0);
  w[0] = 1; // start at the random-walk baseline
  let b = 0;
  const l2 = 1e-3;
  for (let epoch = 0; epoch < 300; epoch++) {
    const gw = new Array(d).fill(0);
    let gb = 0;
    for (const s of samples) {
      const e = prob(s.x, { w, b }) - s.y;
      for (let k = 0; k < d; k++) gw[k] += e * s.x[k];
      gb += e;
    }
    const n = samples.length || 1;
    for (let k = 0; k < d; k++) w[k] -= 0.3 * (gw[k] / n + l2 * (k === 0 ? w[k] - 1 : w[k]));
    b -= 0.3 * (gb / n);
  }
  return { w: w.map((x) => Number(x.toFixed(4))), b: Number(b.toFixed(4)) };
}

const ll = (p: number, y: number) => -(y ? Math.log(Math.max(1e-9, p)) : Math.log(Math.max(1e-9, 1 - p)));
function score(samples: Sample[], m: DrawModel) {
  let llM = 0;
  let llB = 0;
  let hitM = 0;
  let hitB = 0;
  let conf = 0;
  let confHit = 0;
  let confBaseHit = 0;
  for (const s of samples) {
    const p = prob(s.x, m);
    llM += ll(p, s.y);
    llB += ll(s.base, s.y);
    if ((p >= 0.5 ? 1 : 0) === s.y) hitM++;
    if ((s.base >= 0.5 ? 1 : 0) === s.y) hitB++;
    if (Math.abs(p - 0.5) >= 0.15) {
      conf++;
      if ((p >= 0.5 ? 1 : 0) === s.y) confHit++;
      if ((s.base >= 0.5 ? 1 : 0) === s.y) confBaseHit++;
    }
  }
  const n = samples.length || 1;
  return { n: samples.length, hit: hitM / n, baseHit: hitB / n, logLoss: llM / n, baseLogLoss: llB / n, confCalls: conf, confHit: conf ? confHit / conf : NaN, confBaseHit: conf ? confBaseHit / conf : NaN };
}

void drawProbability; // same formula as prob(); kept in sync by tests
const out: Record<string, unknown> = {};
const r = (x: number) => Number((x * 100).toFixed(1));
console.log(`horizon ${HORIZON} bars; train = older 70 % of each market, test = newest 30 %`);
for (const [cat, s] of [...byCat].sort()) {
  const model = fit(s.train);
  const t = score(s.test, model);
  const beats = t.logLoss < t.baseLogLoss - 0.002 && t.hit > t.baseHit + 0.005;
  const sw = sweepStats.get(cat)!;
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
  const pos = (a: number[]) => (a.length ? a.filter((x) => x > 0).length / a.length : NaN);
  const after = {
    bars: AFTER,
    sweeps: sw.sweep.length,
    sweepReverseShare: r(pos(sw.sweep)),
    sweepMeanAtr: Number(mean(sw.sweep).toFixed(3)),
    breaks: sw.break.length,
    breakReverseShare: r(pos(sw.break)),
    breakMeanAtr: Number(mean(sw.break).toFixed(3)),
    // Median: a few markets have near-zero ATR stretches (data gaps) that blow up a mean.
    typicalAbsMoveAtr: Number(([...sw.any].sort((a, b) => a - b)[Math.floor(sw.any.length / 2)] ?? NaN).toFixed(3)),
  };
  console.log(
    `${''.padEnd(12)} after ${AFTER} bars: sweep (${after.sweeps}) moved away from the taken side ${after.sweepReverseShare} % (mean ${after.sweepMeanAtr} ATR) · break (${after.breaks}) ${after.breakReverseShare} % (mean ${after.breakMeanAtr} ATR) · typical |move| ${after.typicalAbsMoveAtr} ATR`,
  );
  out[cat] = {
    after,
    model,
    markets: s.markets,
    trainSamples: s.train.length,
    test: { samples: t.n, hit: r(t.hit), baseHit: r(t.baseHit), logLoss: Number(t.logLoss.toFixed(4)), baseLogLoss: Number(t.baseLogLoss.toFixed(4)), confCalls: t.confCalls, confHit: r(t.confHit), confBaseHit: r(t.confBaseHit) },
    beatsDistance: beats,
  };
  console.log(
    `${cat.padEnd(12)} markets ${String(s.markets).padStart(3)} · test ${String(t.n).padStart(7)} · hit ${r(t.hit)} % vs distance ${r(t.baseHit)} % · logloss ${t.logLoss.toFixed(4)} vs ${t.baseLogLoss.toFixed(4)} · confident ${t.confCalls}: ${r(t.confHit)} % (distance ${r(t.confBaseHit)} %) · w ${model.w.join(', ')} b ${model.b}${beats ? '  ✓ beats distance' : ''}`,
  );
}
const file = 'src/indicators/liquidityDraw.json';
fs.writeFileSync(file, JSON.stringify({ generated: new Date().toISOString().slice(0, 10), horizon: HORIZON, features: DRAW_FEATURE_NAMES, classes: out }, null, 1));
console.log('wrote', file);
