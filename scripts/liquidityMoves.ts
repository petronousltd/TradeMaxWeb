// Does price move toward liquidity or away from it? On every study market (research-data/quantStudy/data):
//  A. Toward: at each bar close, the nearest untaken pool above and below; which is reached first, binned by the
//     distance-only (random walk) probability — observed vs chance (calibration).
//  B. After liquidity is taken (sweep = wick through and close back; break = close beyond): is the NEXT pool hit the
//     next one on the same side (continuation, toward more liquidity) or the nearest one on the other side
//     (reversal, away)? Compared with the distance-only chance for that same pair of pools.
//  C. Away over time: share of sweeps / breaks after which price is back on the side it came from (moved away from
//     the taken liquidity), 5 / 10 / 20 / 50 bars later.
// Writes research-data/liquidityMoves.json for charting.
//   npx vite-node scripts/liquidityMoves.ts [dataDir]
import fs from 'node:fs';
import path from 'node:path';
import type { ExpBar } from '../src/indicators/expansion';
import { firstTouch, LiquidityEngine } from '../src/indicators/liquidityMap';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const HORIZON = 200;
const HS = [5, 10, 20, 50];

const calib = Array.from({ length: 10 }, () => ({ n: 0, up: 0, pSum: 0 }));
interface After {
  n: number;
  cont: number;
  chance: number;
  away: number[];
  awayN: number[];
}
const mk = (): After => ({ n: 0, cont: 0, chance: 0, away: HS.map(() => 0), awayN: HS.map(() => 0) });
const byCat = new Map<string, { sweep: After; break: After; toward: { n: number; nearer: number; chance: number } }>();

for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; bars: ExpBar[] };
  const bars = j.bars;
  if (!bars || bars.length < 600) continue;
  const slot = byCat.get(j.cat) ?? { sweep: mk(), break: mk(), toward: { n: 0, nearer: 0, chance: 0 } };
  byCat.set(j.cat, slot);
  const e = new LiquidityEngine();
  for (let i = 0; i < bars.length; i++) {
    const before = e.sweeps.length;
    e.push(bars[i]);
    if (i < 100 || !(e.atr > 0)) continue;
    for (const s of e.sweeps.slice(before)) {
      if (s.t !== bars[i].t) continue;
      const a = slot[s.how];
      const dir = s.pool.side === 'buy' ? 1 : -1; // the way price went through the pool
      HS.forEach((h, k) => {
        if (i + h >= bars.length) return;
        a.awayN[k]++;
        if (dir * (bars[i + h].c - s.pool.price) < 0) a.away[k]++;
      });
      const { above, below } = e.nearest(bars[i].c);
      const same = dir > 0 ? above : below;
      const opp = dir > 0 ? below : above;
      if (!same || !opp) continue;
      const y = firstTouch(bars, i, dir > 0 ? same.price : opp.price, dir > 0 ? opp.price : same.price, HORIZON);
      if (y === undefined) continue;
      const dSame = Math.abs(same.price - bars[i].c);
      const dOpp = Math.abs(bars[i].c - opp.price);
      a.n++;
      if (dir > 0 ? y === 1 : y === 0) a.cont++;
      a.chance += dOpp / (dSame + dOpp); // random walk: P(reach the same-side pool first)
    }
    if (i % 3) continue;
    const feat = e.drawFeatures();
    if (!feat) continue;
    const y = firstTouch(bars, i, feat.above.price, feat.below.price, HORIZON);
    if (y === undefined) continue;
    const p = feat.dd / (feat.du + feat.dd);
    const b = calib[Math.min(9, Math.floor(p * 10))];
    b.n++;
    b.up += y;
    b.pSum += p;
    slot.toward.n++;
    const nearerUp = feat.du < feat.dd;
    if ((nearerUp && y === 1) || (!nearerUp && y === 0)) slot.toward.nearer++;
    slot.toward.chance += Math.max(p, 1 - p);
  }
}

const r1 = (x: number) => Number((x * 100).toFixed(1));
const side = (a: After) => ({ n: a.n, continued: r1(a.cont / a.n), chance: r1(a.chance / a.n), awayAt: HS.map((h, k) => ({ bars: h, away: r1(a.away[k] / a.awayN[k]) })) });
const out = {
  calibration: calib.filter((b) => b.n > 0).map((b) => ({ chance: r1(b.pSum / b.n), observed: r1(b.up / b.n), n: b.n })),
  classes: Object.fromEntries(
    [...byCat].sort().map(([cat, s]) => [cat, { toward: { n: s.toward.n, nearerFirst: r1(s.toward.nearer / s.toward.n), chance: r1(s.toward.chance / s.toward.n) }, sweep: side(s.sweep), break: side(s.break) }]),
  ),
};
fs.writeFileSync('research-data/liquidityMoves.json', JSON.stringify(out));
console.log(JSON.stringify(out));
