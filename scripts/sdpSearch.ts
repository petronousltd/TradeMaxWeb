// SDP wide search (RESEARCH ONLY). Every combination below is run on every study market; versions are RANKED ON THE
// OLDER 70 % only and the top ones judged on the NEWEST 30 % (after costs × 1.25). Target asked for: +0.25…+0.40 R per
// trade after costs on unseen data. With hundreds of versions some will look good by luck — the train → test split
// and the "positive on test" share are there to tell real edges from fitted ones.
//   npx vite-node scripts/sdpSearch.ts
import fs from 'node:fs';
import path from 'node:path';
import { aggregate, Bar, runSdp, SDP_FULL, SdpParams } from './sdpEngine';

const dir = 'research-data/quantStudy/data';
type J = { cat: string; tf: string; cost: number; bars: Bar[] };
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
const TFS = [
  { name: '5m', src: '5m', mult: 1, sm: 1 },
  { name: '15m', src: '15m', mult: 1, sm: 1 },
  { name: '30m', src: '15m', mult: 2, sm: 1 },
  { name: 'creator 5m/15m', src: '5m', mult: 1, sm: 3 },
];
const GRID: SdpParams[] = [];
for (const [gpLo, gpHi] of [[0.382, 0.618], [0.5, 0.786], [0.618, 0.886], [0.68, 0.88]])
  for (const entry of ['retest', 'break'] as const)
    for (const exit of ['r1', 'high', 'ext', 'partial'] as const)
      for (const requireSweep of [true, false])
        for (const conf of [true, false])
          for (const bias of [true, false])
            for (const minLegAtr of [2, 3]) GRID.push({ ...SDP_FULL, gpLo, gpHi, entry, exit, requireSweep, requireDemand: conf, requireFvg: conf, bias, minLegAtr });
const nm = (p: SdpParams) => `fib ${p.gpLo}–${p.gpHi} · ${p.entry} · exit ${p.exit} · ${p.requireSweep ? 'sweep' : 'no sweep'} · ${p.requireDemand ? 'demand+FVG' : 'no zones'} · ${p.bias ? 'bias' : 'no bias'} · leg ≥${p.minLegAtr} ATR`;
type T = { r: number; test: boolean; cat: string };
const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: 0, avgR: NaN, t: NaN };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, win: +(ts.filter((x) => x.r > 0).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : NaN };
};
const out: Record<string, unknown> = {};
for (const tf of TFS) {
  const res: T[][] = GRID.map(() => []);
  for (const f of files.filter((x) => x.endsWith(`__${tf.src}.json`))) {
    const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as J;
    const bars = tf.mult > 1 ? aggregate(j.bars, tf.mult).s : j.bars;
    if (bars.length < 600) continue;
    const cut = Math.floor(bars.length * 0.7);
    const cost = (j.cost || 0) * 1.25;
    GRID.forEach((p, g) => {
      for (const t of runSdp(bars, { ...p, structMult: tf.sm })) if (t.how !== 'open') res[g].push({ r: t.r - cost / Math.abs(t.entry - t.stop), test: t.i >= cut, cat: j.cat });
    });
  }
  const rows = GRID.map((p, g) => ({ v: nm(p), train: st(res[g].filter((x) => !x.test)), test: st(res[g].filter((x) => x.test)) })).filter((x) => x.train.n >= 40);
  rows.sort((a, b) => b.train.avgR - a.train.avgR);
  const top = rows.slice(0, 5);
  const posTest = rows.filter((x) => x.test.n >= 20 && x.test.avgR > 0).length;
  const hit = rows.filter((x) => x.test.n >= 30 && x.test.avgR >= 0.25 && x.train.avgR >= 0.1);
  out[tf.name] = { versions: rows.length, top, positiveOnTest: posTest, meetingTargetOnBoth: hit.slice(0, 5) };
  console.log(`\n== ${tf.name}: ${rows.length} versions with ≥40 train trades; positive on unseen data: ${posTest}`);
  for (const x of top) console.log(`  TOP(train) ${x.v}\n     train ${x.train.n}t ${x.train.avgR}R win ${x.train.win} | TEST ${x.test.n}t ${x.test.avgR}R win ${x.test.win} t=${x.test.t}`);
  console.log(`  versions ≥ +0.25R on unseen (≥30 trades) AND ≥ +0.10R on train: ${hit.length}`);
  for (const x of hit.slice(0, 3)) console.log(`     ${x.v} | train ${x.train.avgR}R (${x.train.n}) | test ${x.test.avgR}R (${x.test.n}) win ${x.test.win}`);
}
fs.writeFileSync('research-data/sdpSearch.json', JSON.stringify({ generated: new Date().toISOString().slice(0, 10), versions: GRID.length, results: out }, null, 2));
console.log('\nwrote research-data/sdpSearch.json');
