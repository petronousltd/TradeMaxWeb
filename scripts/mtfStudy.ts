// Top-down MTF study: on every 1h study market (research-data/quantStudy/data, ~200 days each), at every 6th 1h close
// read 1D / 4H / 1H (src/indicators/mtf.ts; 4H and 1D resampled from the 1h candles, closed candles only) and check the
// next 24 hours: when all three are aligned bullish (bearish), how often did price close higher (lower) 24 bars later,
// and by how much (ATR), vs the same market's unconditional share of up moves (the drift).
//   npx vite-node scripts/mtfStudy.ts [dataDir]
import fs from 'node:fs';
import path from 'node:path';
import type { ExpBar } from '../src/indicators/expansion';
import { analyzeTf, resampleBars, topDown } from '../src/indicators/mtf';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const H = 24;
const H4 = 4 * 3_600_000;
const D1 = 24 * 3_600_000;

interface Acc {
  n: number;
  hit: number;
  move: number;
}
const add = (a: Acc, hit: boolean, move: number) => {
  a.n++;
  if (hit) a.hit++;
  a.move += move;
};
const byCat = new Map<string, { aligned: Acc; htfOnly: Acc; base: Acc; alignedTest: Acc; baseTest: Acc }>();
const z = (): Acc => ({ n: 0, hit: 0, move: 0 });

for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('__1h.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; bars: ExpBar[] };
  const b = j.bars;
  if (b.length < 1500) continue;
  const slot = byCat.get(j.cat) ?? { aligned: z(), htfOnly: z(), base: z(), alignedTest: z(), baseTest: z() };
  byCat.set(j.cat, slot);
  const cut = Math.floor(b.length * 0.7);
  for (let i = 1200; i + H < b.length; i += 6) {
    const upto = b.slice(Math.max(0, i - 1199), i + 1);
    // Only completed higher-timeframe candles (the bucket containing bar i is still forming).
    const h4 = resampleBars(upto, H4).filter((x) => x.t + H4 <= b[i].t + 3_600_000);
    const d1 = resampleBars(upto, D1).filter((x) => x.t + D1 <= b[i].t + 3_600_000);
    const reads = [analyzeTf('1D', d1.slice(-120)), analyzeTf('4H', h4.slice(-200)), analyzeTf('1H', upto.slice(-200))];
    if (reads.some((r) => !r)) continue;
    const td = topDown(reads as NonNullable<(typeof reads)[number]>[]);
    const atr = reads[2]!.atr;
    if (!(atr > 0)) continue;
    const fwd = (b[i + H].c - b[i].c) / atr;
    add(slot.base, fwd > 0, fwd);
    if (i >= cut) add(slot.baseTest, fwd > 0, fwd);
    if (td.bias === 'neutral') continue;
    const dir = td.bias === 'bullish' ? 1 : -1;
    add(slot.htfOnly, dir * fwd > 0, dir * fwd);
    if (td.fullyAligned) {
      add(slot.aligned, dir * fwd > 0, dir * fwd);
      if (i >= cut) add(slot.alignedTest, dir * fwd > 0, dir * fwd);
    }
  }
}

const pct = (a: Acc) => (a.n ? ((a.hit / a.n) * 100).toFixed(1) : '—');
const mv = (a: Acc) => (a.n ? (a.move / a.n).toFixed(3) : '—');
const out: Record<string, unknown> = {};
console.log(`Next ${H} hours after a 1D + 4H + 1H read (every 6th 1h close):`);
for (const [cat, s] of [...byCat].sort()) {
  console.log(
    `${cat.padEnd(12)} all ${s.base.n} reads: up ${pct(s.base)} % · HTF bias (1D+4H) ${s.htfOnly.n}: right ${pct(s.htfOnly)} %, ${mv(s.htfOnly)} ATR · fully aligned ${s.aligned.n}: right ${pct(s.aligned)} %, ${mv(s.aligned)} ATR · newest 30 % aligned ${s.alignedTest.n}: right ${pct(s.alignedTest)} %`,
  );
  out[cat] = {
    reads: s.base.n,
    upShare: Number(pct(s.base)),
    htf: { n: s.htfOnly.n, right: Number(pct(s.htfOnly)), moveAtr: Number(mv(s.htfOnly)) },
    aligned: { n: s.aligned.n, right: Number(pct(s.aligned)), moveAtr: Number(mv(s.aligned)) },
    alignedTest: { n: s.alignedTest.n, right: Number(pct(s.alignedTest)) },
  };
}
fs.writeFileSync('src/indicators/mtfStudy.json', JSON.stringify({ generated: new Date().toISOString().slice(0, 10), horizonHours: H, classes: out }, null, 1));
console.log('wrote src/indicators/mtfStudy.json');
