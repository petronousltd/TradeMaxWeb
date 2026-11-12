// DRT × CDX study: does combining the DRT Predictor (src/indicators/drtPredictor.ts) and CDX (src/indicators/cdx.ts)
// make money after costs, out of sample? Same method as scripts/drtPredictorStudy.ts: every study market
// (research-data/quantStudy/data; 5m–4h), each market's round-trip cost × 1.25 charged in R, a grid FIXED IN ADVANCE,
// the best FILTERED version per timeframe chosen on the OLDER 70 % of every market (TRAIN) and judged only on the
// NEWEST 30 % (TEST, split in two halves). The unfiltered baselines (CDX alone, DRT alone) are reported on TEST too.
//
//  Family A — CDX leads: CDX trades (its entries, stops and exits) kept only when the DRT read at the entry bar agrees
//   (drtCdx.readDrt on the 700 bars up to the entry — what the live scanner sees; no look-ahead).
//   Versions: CDX mode Signals + OTE / Signals only × DRT filter none / zone agrees / DRT firing (program or OB).
//  Family B — DRT leads: DRT programs kept only when CDX agrees at the signal bar.
//   Versions: DRT target 50 DRT / range extreme × CDX filter none / engine trend agrees / fresh signal or open trade.
//
//  Realised R (not CDX's best-excursion R): stop = −1R (or the open when it gapped through), stall / runner / replaced
//  = that bar's close, void = −1R; DRT programs use their own realised r. Open trades at the end are dropped.
//   npx vite-node scripts/drtCdxStudy.ts [dataDir]                one process (about 100 min)
//   npx vite-node scripts/drtCdxStudy.ts [dataDir] --shard=k/N    files with index % N = k → research-data/drtCdxStudy.part<k>.json
//   npx vite-node scripts/drtCdxStudy.ts --merge                  combines the parts and grades
// Writes research-data/drtCdxStudy.json.
import fs from 'node:fs';
import path from 'node:path';
import { CDX_DEFAULTS, CdxBar, CdxMode, cdxStatus, runCdx } from '../src/indicators/cdx';
import { readCdx, readDrt } from '../src/indicators/drtCdx';
import { DEFAULT_PRED, PredParams, runDrtPredictor } from '../src/indicators/drtPredictor';

const args = process.argv.slice(2);
const dataDir = args.find((a) => !a.startsWith('--')) ?? 'research-data/quantStudy/data';
const shardArg = args.find((a) => a.startsWith('--shard='))?.slice(8);
const [shardK, shardN] = shardArg ? shardArg.split('/').map(Number) : [0, 1];
const merge = args.includes('--merge');
const TFS = ['5m', '15m', '1h', '4h'];
const WINDOW = 700; // bars the live scanner reads
const RECENT = 3; // fresh window (bars)

type Filter = 'none' | 'zone' | 'firing' | 'trend' | 'fresh';
type Ver = { label: string; fam: 'A' | 'B'; filter: Filter; mode?: CdxMode; target?: PredParams['target'] };
const V: Ver[] = [];
for (const mode of ['Signals + OTE', 'Signals only'] as const)
  for (const filter of ['none', 'zone', 'firing'] as const)
    V.push({ fam: 'A', filter, mode, label: `A · CDX ${mode} · ${filter === 'none' ? 'CDX alone' : filter === 'zone' ? 'DRT zone agrees' : 'DRT firing agrees'}` });
for (const target of ['50', 'range'] as const)
  for (const filter of ['none', 'trend', 'fresh'] as const)
    V.push({ fam: 'B', filter, target, label: `B · DRT TP ${target === '50' ? '50 DRT' : 'range extreme'} · ${filter === 'none' ? 'DRT alone' : filter === 'trend' ? 'CDX trend agrees' : 'CDX fresh signal / trade agrees'}` });

type T = { r: number; cat: string; tf: string; test: boolean; half: 1 | 2 };
const res: T[][] = V.map(() => []);
let markets = 0;
const t0 = Date.now();
const files = merge ? [] : fs.readdirSync(dataDir).filter((x) => x.endsWith('.json')).filter((_, i) => i % shardN === shardK);
for (const f of files) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; tf: string; cost: number; bars: CdxBar[] };
  if (!j.bars || j.bars.length < 1000 || !TFS.includes(j.tf)) continue;
  markets++;
  const bars: CdxBar[] = j.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  const n = bars.length;
  const cut = Math.floor(n * 0.7);
  const mid = Math.floor(n * 0.85);
  const cost = (j.cost || 0) * 1.25;
  const push = (g: number, i: number, r: number) => res[g].push({ r, cat: j.cat, tf: j.tf, test: i >= cut, half: i < mid ? 1 : 2 });

  // DRT read at a bar = the live scanner's view (the WINDOW bars up to it), cached per bar.
  const drtAt = new Map<number, ReturnType<typeof readDrt>>();
  const drtRead = (i: number) => {
    let r = drtAt.get(i);
    if (!r) {
      const w = bars.slice(Math.max(0, i - WINDOW + 1), i + 1);
      r = readDrt(runDrtPredictor(w, DEFAULT_PRED), w.length, RECENT);
      drtAt.set(i, r);
    }
    return r;
  };

  // Family A.
  for (const mode of ['Signals + OTE', 'Signals only'] as const) {
    const cdx = runCdx(bars, { ...CDX_DEFAULTS, mode }, { tfMs: 60_000 });
    for (const t of cdx.trades) {
      if (t.res === undefined || t.exitI === undefined || t.i < 200) continue;
      let px: number;
      if (t.exit === 'void') px = t.stop;
      else if (t.exit === 'stop') {
        const o = bars[t.exitI].o;
        px = (t.dir === 1 ? o < t.stop : o > t.stop) ? o : t.stop;
      } else px = bars[t.exitI].c;
      const gross = t.exit === 'void' ? -1 : ((px - t.entry) * t.dir) / t.risk;
      const r = gross - cost / t.risk;
      const d = V.findIndex((v) => v.fam === 'A' && v.mode === mode && v.filter === 'none');
      push(d, t.i, r);
      const read = drtRead(t.i);
      if (read.dir === t.dir) {
        push(V.findIndex((v) => v.fam === 'A' && v.mode === mode && v.filter === 'zone'), t.i, r);
        if (read.kind === 'program' || read.kind === 'ob') push(V.findIndex((v) => v.fam === 'A' && v.mode === mode && v.filter === 'firing'), t.i, r);
      }
    }
  }

  // Family B: CDX state at each DRT signal bar from a causal CDX run on the bars up to it (status of the prefix).
  const cdxFull = runCdx(bars, CDX_DEFAULTS, { tfMs: 60_000 });
  for (const target of ['50', 'range'] as const) {
    const pred = runDrtPredictor(bars, { ...DEFAULT_PRED, target });
    for (const s of pred.signals) {
      if (s.how === 'open' || s.r === undefined || s.i < 200) continue;
      const r = s.r - cost / Math.abs(s.entry - s.stop);
      push(V.findIndex((v) => v.fam === 'B' && v.target === target && v.filter === 'none'), s.i, r);
      if (cdxFull.dir[s.i] === s.dir) push(V.findIndex((v) => v.fam === 'B' && v.target === target && v.filter === 'trend'), s.i, r);
      // Fresh signal / open trade: CDX status on the bars up to the signal (no look-ahead).
      const pre = bars.slice(Math.max(0, s.i - WINDOW + 1), s.i + 1);
      const rc = readCdx(cdxStatus(runCdx(pre, CDX_DEFAULTS, { tfMs: 60_000 }), pre, RECENT), RECENT);
      if (rc.kind !== 'trend' && rc.dir === s.dir) push(V.findIndex((v) => v.fam === 'B' && v.target === target && v.filter === 'fresh'), s.i, r);
    }
  }
  process.stdout.write(`\r${markets}/${files.length} market files · ${Math.round((Date.now() - t0) / 1000)}s   `);
}
console.log();
if (shardArg) {
  fs.writeFileSync(`research-data/drtCdxStudy.part${shardK}.json`, JSON.stringify({ markets, res }));
  console.log(`shard ${shardK}/${shardN} written · ${markets} files · ${Math.round((Date.now() - t0) / 1000)}s`);
  process.exit(0);
}
if (merge) {
  for (const f of fs.readdirSync('research-data').filter((x) => /^drtCdxStudy\.part\d+\.json$/.test(x))) {
    const p = JSON.parse(fs.readFileSync(path.join('research-data', f), 'utf8')) as { markets: number; res: T[][] };
    markets += p.markets;
    p.res.forEach((ts, g) => res[g].push(...ts));
  }
}

const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, avgR: null as number | null, t: null as number | null, pf: null as number | null };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  const gw = ts.filter((x) => x.r > 0).reduce((a, x) => a + x.r, 0);
  const gl = -ts.filter((x) => x.r < 0).reduce((a, x) => a + x.r, 0);
  return { n, win: +(ts.filter((x) => x.r > 0).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null, pf: gl > 0 ? +(gw / gl).toFixed(2) : null };
};
const by = (ts: T[]) => {
  const o: Record<string, ReturnType<typeof st>> = {};
  for (const k of [...new Set(ts.map((t) => t.cat))].sort()) o[k] = st(ts.filter((t) => t.cat === k));
  return o;
};
const gradeOf = (test: ReturnType<typeof st>, h1: ReturnType<typeof st>, h2: ReturnType<typeof st>) =>
  (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 2 && test.n >= 30 && (h1.avgR ?? 0) > 0 && (h2.avgR ?? 0) > 0 ? 'A+' : (test.avgR ?? 0) > 0 && (test.t ?? 0) >= 1 ? 'A' : (test.avgR ?? 0) > 0 ? 'B' : 'unproven';

const out: Record<string, unknown> = { markets, versions: V.map((v) => v.label), timeframes: {} };
console.log(`market files: ${markets} · ${V.length} versions (${V.filter((v) => v.filter !== 'none').length} filtered)`);
for (const tf of TFS) {
  const rows = V.map((v, g) => {
    const tr = res[g].filter((t) => !t.test && t.tf === tf);
    const te = res[g].filter((t) => t.test && t.tf === tf);
    return { v, g, train: st(tr), test: st(te), h1: st(te.filter((t) => t.half === 1)), h2: st(te.filter((t) => t.half === 2)), byClass: by(te) };
  });
  const ranked = rows.filter((x) => x.v.filter !== 'none' && x.train.n >= 100).sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9));
  const best = ranked[0];
  console.log(`\nTF ${tf}`);
  for (const x of rows) console.log(`  ${x.v.label.padEnd(58)} TRAIN n=${String(x.train.n).padStart(5)} avgR=${String(x.train.avgR).padStart(7)} | TEST n=${String(x.test.n).padStart(5)} avgR=${String(x.test.avgR).padStart(7)} t=${String(x.test.t).padStart(5)} win=${x.test.win} pf=${x.test.pf}`);
  if (best) {
    const grade = gradeOf(best.test, best.h1, best.h2);
    console.log(`  → chosen on TRAIN: ${best.v.label} · TEST avgR ${best.test.avgR} (t ${best.test.t}, n ${best.test.n}) · halves ${best.h1.avgR} / ${best.h2.avgR} · grade ${grade} · ${ranked.filter((x) => (x.test.avgR ?? -1) > 0).length}/${ranked.length} filtered versions positive on TEST`);
    (out.timeframes as Record<string, unknown>)[tf] = {
      chosen: { version: best.v.label, train: best.train, test: best.test, halves: [best.h1, best.h2], byClass: best.byClass, grade },
      all: rows.map((x) => ({ version: x.v.label, train: x.train, test: x.test, halves: [x.h1, x.h2] })),
    };
  }
}
fs.writeFileSync('research-data/drtCdxStudy.json', JSON.stringify(out, null, 1));
console.log(`\nwritten research-data/drtCdxStudy.json · ${Math.round((Date.now() - t0) / 1000)}s`);
