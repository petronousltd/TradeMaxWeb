// TM Confluence (TM XRay + TM Pulse V2 + TM Print Pro) study: which version of the rule, if any, finds valid trades?
// Every study market WITH volume (research-data/quantStudy/data: crypto, gold, commodities, Kraken forex, indices,
// stocks; 5m–4h, 5000 candles each). Candles are turned into the same approximate footprint bars the app builds from
// candle history (src/feeds/history.ts candleToBar). Costs: each market's round-trip cost × 1.25, charged in R.
// A small grid FIXED IN ADVANCE (64 versions) is ranked on the OLDER 70 % of every market (TRAIN); the chosen version
// is then judged only on the NEWEST 30 % (TEST), never seen while choosing. One trade at a time per market.
//   npx vite-node scripts/tmConfluenceStudy.ts [dataDir]
// Writes src/indicators/tmConfluenceStudy.json (shown by the scanner next to each setup).
import fs from 'node:fs';
import path from 'node:path';
import { PriceGrid } from '../src/core/types';
import type { FootprintBar } from '../src/core/types';
import { candleToBar } from '../src/feeds/history';
import { ConfluenceContext, confluenceContext, ConfluenceParams, confluenceSetup, DEFAULT_CONFLUENCE, simulateConfluence } from '../src/indicators/tmConfluence';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const CTX_EVERY = 2; // zones / profile refreshed every 2 candles (still measured only on closed candles before the signal)
const WARM = 220;

const GRID: ConfluenceParams[] = [];
for (const mode of ['fade', 'break'] as const)
  for (const pulse of ['none', 'hvn', 'slope', 'both'] as const)
    for (const strict of [false, true])
      for (const target of [1, 1.5, 2, 'zone'] as const) GRID.push({ ...DEFAULT_CONFLUENCE, mode, pulse, strict, target });
const name = (p: ConfluenceParams) => `${p.mode} · pulse ${p.pulse} · ${p.strict ? 'strict' : 'loose'} · target ${p.target === 'zone' ? 'next zone' : p.target + 'R'}`;

type T = { r: number; g: number; won: boolean; cat: string; tf: string; dir: 1 | -1; test: boolean; half: 1 | 2; market: string };
const res: T[][] = GRID.map(() => []);

function atrOf(bars: { h: number; l: number; c: number }[]): number {
  const tr: number[] = [];
  for (let i = 1; i < bars.length; i++) tr.push(Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c)));
  tr.sort((a, b) => a - b);
  return tr[tr.length >> 1] ?? 0;
}

let markets = 0;
const files = fs.readdirSync(dataDir).filter((f) => f.endsWith('.json'));
for (const f of files) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; tf: string; tick: number; cost: number; bars: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> };
  const raw = j.bars;
  if (!raw || raw.length < 1000 || raw.filter((b) => b.v > 0).length < 0.9 * raw.length) continue;
  markets++;
  const medAtr = atrOf(raw);
  const grid = new PriceGrid(Math.max(j.tick || 0, medAtr / 16) || 1e-9);
  const bars: FootprintBar[] = raw.map((k) => candleToBar({ t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v }, grid));
  const cut = Math.floor(bars.length * 0.7);
  const mid = Math.floor(bars.length * 0.85);
  const cost = (j.cost || 0) * 1.25;
  const busyUntil = GRID.map(() => -1);
  let ctx: ConfluenceContext | undefined;
  for (let i = WARM; i < bars.length - 1; i++) {
    if (!ctx || (i - WARM) % CTX_EVERY === 0) ctx = confluenceContext(bars, grid, i - 1);
    for (let g = 0; g < GRID.length; g++) {
      if (i <= busyUntil[g]) continue;
      const s = confluenceSetup(bars, i, ctx, GRID[g]);
      if (!s) continue;
      const tr = simulateConfluence(bars, s, GRID[g].maxHold);
      if (!tr) continue;
      busyUntil[g] = tr.exitIdx;
      const risk = Math.abs(s.entry - s.stop);
      res[g].push({ r: tr.r - cost / risk, g: tr.r, won: tr.outcome === 'won' || (tr.outcome === 'timeout' && tr.r > 0), cat: j.cat, tf: j.tf, dir: s.dir, test: i >= cut, half: i < mid ? 1 : 2, market: f.replace(/\.json$/, '') });
    }
  }
  process.stdout.write(`\r${markets} markets`);
}
console.log();

const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null, avgR: null, t: null };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, win: +(ts.filter((x) => x.won).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null };
};
const by = (ts: T[], key: (t: T) => string) => {
  const o: Record<string, ReturnType<typeof st>> = {};
  for (const k of [...new Set(ts.map(key))].sort()) o[k] = st(ts.filter((t) => key(t) === k));
  return o;
};

const ranked = GRID.map((p, g) => ({ p, g, train: st(res[g].filter((t) => !t.test)), test: st(res[g].filter((t) => t.test)) }))
  .filter((x) => x.train.n >= 150)
  .sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
console.log(`markets with volume: ${markets}`);
console.log('rank | version | TRAIN n win avgR t | TEST n win avgR t');
ranked.slice(0, 12).forEach((x, k) => console.log(`${k + 1} | ${name(x.p)} | ${x.train.n} ${x.train.win} ${x.train.avgR} ${x.train.t} | ${x.test.n} ${x.test.win} ${x.test.avgR} ${x.test.t}`));

// Diagnostics: per timeframe, gross vs net of every version on TRAIN only (to see whether costs or the rule fail).
for (const tf of ['5m', '15m', '1h', '4h']) {
  const best = GRID.map((p, g) => {
    const tt = res[g].filter((t) => !t.test && t.tf === tf);
    return { p, n: tt.length, net: tt.reduce((a, t) => a + t.r, 0) / Math.max(1, tt.length), gross: tt.reduce((a, t) => a + t.g, 0) / Math.max(1, tt.length) };
  }).filter((x) => x.n >= 40).sort((a, b) => b.net - a.net)[0];
  if (best) console.log(`TRAIN ${tf}: best ${name(best.p)} n ${best.n} gross ${best.gross.toFixed(3)} net ${best.net.toFixed(3)}`);
}
const chosen = ranked[0];
const testT = res[chosen.g].filter((t) => t.test);
const testSt = st(testT);
const halves = [st(testT.filter((t) => t.half === 1)), st(testT.filter((t) => t.half === 2))];
const gross = testT.length ? +(testT.reduce((a, t) => a + t.g, 0) / testT.length).toFixed(3) : null;

// Per asset class: the best version on that class's TRAIN, judged on its TEST (only classes with enough trades).
const classes: Record<string, unknown> = {};
for (const cat of [...new Set(res.flat().map((t) => t.cat))].sort()) {
  const r2 = GRID.map((p, g) => ({ p, g, train: st(res[g].filter((t) => !t.test && t.cat === cat)), test: st(res[g].filter((t) => t.test && t.cat === cat)) }))
    .filter((x) => x.train.n >= 40)
    .sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
  if (!r2.length) continue;
  const b = r2[0];
  const tt = res[b.g].filter((t) => t.test && t.cat === cat);
  const h1 = st(tt.filter((t) => t.half === 1));
  const h2 = st(tt.filter((t) => t.half === 2));
  const ok = (b.test.avgR ?? 0) > 0 && (b.test.t ?? 0) >= 2 && (b.test.n ?? 0) >= 30 && (h1.avgR ?? 0) > 0 && (h2.avgR ?? 0) > 0;
  classes[cat] = {
    version: name(b.p),
    params: b.p,
    train: b.train,
    test: b.test,
    halves: [h1, h2],
    grade: ok ? 'A+' : (b.test.avgR ?? 0) > 0 && (b.test.t ?? 0) >= 1 ? 'A' : (b.test.avgR ?? 0) > 0 ? 'B' : 'unproven',
  };
  console.log(`class ${cat}: ${name(b.p)} | TRAIN ${JSON.stringify(b.train)} | TEST ${JSON.stringify(b.test)} | ${(classes[cat] as { grade: string }).grade}`);
}

// Per timeframe (costs weigh far more on short candles): the best version on that timeframe's TRAIN (≥ 40 trades),
// judged on its TEST. The scanner uses the rule of the timeframe you scan.
const gradeOf = (test: ReturnType<typeof st>, h1: ReturnType<typeof st>, h2: ReturnType<typeof st>) =>
  (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 2 && test.n >= 30 && (h1.avgR ?? 0) > 0 && (h2.avgR ?? 0) > 0 ? 'A+' : (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 1 ? 'A' : (test.avgR ?? 0) > 0 ? 'B' : 'unproven';
const timeframes: Record<string, unknown> = {};
for (const tf of ['5m', '15m', '1h', '4h']) {
  const r3 = GRID.map((p, g) => ({ p, g, train: st(res[g].filter((t) => !t.test && t.tf === tf)), test: st(res[g].filter((t) => t.test && t.tf === tf)) }))
    .filter((x) => x.train.n >= 40)
    .sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
  if (!r3.length) continue;
  const b = r3[0];
  const tt = res[b.g].filter((t) => t.test && t.tf === tf);
  const h1 = st(tt.filter((t) => t.half === 1));
  const h2 = st(tt.filter((t) => t.half === 2));
  const grossT = tt.length ? +(tt.reduce((a, t) => a + t.g, 0) / tt.length).toFixed(3) : null;
  timeframes[tf] = { version: name(b.p), params: b.p, train: b.train, test: { ...b.test, grossR: grossT }, halves: [h1, h2], byClass: by(tt, (t) => t.cat), grade: gradeOf(b.test, h1, h2), runnersUp: r3.slice(1, 3).map((x) => ({ version: name(x.p), train: x.train, test: x.test })) };
  console.log(`TF ${tf}: ${name(b.p)} | TRAIN ${JSON.stringify(b.train)} | TEST ${JSON.stringify(b.test)} gross ${grossT} | halves ${JSON.stringify([h1, h2])} | ${gradeOf(b.test, h1, h2)} | byClass ${JSON.stringify(by(tt, (t) => t.cat))}`);
  r3.slice(1, 3).forEach((x) => console.log(`   runner-up ${name(x.p)} | TRAIN ${x.train.avgR} | TEST ${JSON.stringify(x.test)}`));
}

const grade =
  (testSt.avgR ?? 0) > 0 && (testSt.t ?? 0) >= 2 && testSt.n >= 30 && (halves[0].avgR ?? 0) > 0 && (halves[1].avgR ?? 0) > 0 ? 'A+' : (testSt.avgR ?? 0) > 0 && (testSt.t ?? 0) >= 1 ? 'A' : (testSt.avgR ?? 0) > 0 ? 'B' : 'unproven';
const out = {
  generated: new Date().toISOString().slice(0, 10),
  markets,
  split: 'older 70 % of each market = TRAIN (choose), newest 30 % = TEST (judge)',
  costs: "each market's round-trip cost × 1.25",
  grid: GRID.length,
  rule: { version: name(chosen.p), params: chosen.p },
  train: chosen.train,
  test: { ...testSt, grossR: gross, halves, byClass: by(testT, (t) => t.cat), byTf: by(testT, (t) => t.tf), longs: st(testT.filter((t) => t.dir > 0)), shorts: st(testT.filter((t) => t.dir < 0)) },
  grade,
  runnersUp: ranked.slice(1, 4).map((x) => ({ version: name(x.p), train: x.train, test: x.test })),
  classes,
  timeframes,
};
console.log(`CHOSEN ${name(chosen.p)} | TEST ${JSON.stringify(testSt)} gross ${gross} halves ${JSON.stringify(halves)} → ${grade}`);
fs.writeFileSync('src/indicators/tmConfluenceStudy.json', JSON.stringify(out, null, 1) + '\n');
