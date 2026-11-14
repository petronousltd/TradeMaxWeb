// Stops Tracker — does the ADAPTIVE estimated mode find the same stop runs on a thin feed?
// Real Binance aggTrades (research-data/aggtrades). Four detectors on 5m stop pools (as scripts/stopsTrackerStudy.ts):
//   A  full tape, fixed thresholds (15 prints / 300 ms — the tested setup)      = reference
//   B  full tape, adaptive                                                      (must ≈ A: busy feeds unchanged)
//   C  thinned tape (~1 print in 20 kept, like a quote / thin feed), adaptive
//   D  thinned tape, fixed                                                      (what thin feeds got before)
// A run "matches" a reference run when it has the same side and swept level and starts within 60 s of it.
//   npx vite-node scripts/stopsAdaptiveCheck.ts [SYMBOLS=BTCUSDT,ETHUSDT]
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { DEFAULT_EST, EstimatedStopDetector, livePools, PoolBar, RunFilters, stopPools, StopRun, StopRunGrouper } from '../src/indicators/stopsTracker';

const require = createRequire(import.meta.url);
const { zipEntryStream, parseLine } = require('../electron/tradeArchive.cjs');
const symbols = (process.argv[2] ?? 'BTCUSDT,ETHUSDT').split(',');
const cache = path.resolve('research-data/aggtrades');
const TF = 300_000;
const KEEP = 20;
const files = (sym: string) => fs.readdirSync(cache).filter((f) => f.startsWith(`${sym}-`) && f.endsWith('.zip')).sort();

async function* trades(sym: string) {
  for (const f of files(sym)) {
    const rl = readline.createInterface({ input: zipEntryStream(fs.readFileSync(path.join(cache, f))), crlfDelay: Infinity });
    for await (const line of rl) {
      const t = parseLine('binance', line) as [number, number, number, number] | undefined;
      if (t) yield t;
    }
  }
}

for (const sym of symbols) {
  // Pass 1: 5m bars + tick.
  const bars: PoolBar[] = [];
  let tick = Infinity;
  let prev = NaN;
  let n = 0;
  for await (const [ts, p] of trades(sym)) {
    if (n++ < 300_000 && Number.isFinite(prev) && p !== prev) tick = Math.min(tick, Math.abs(p - prev));
    prev = p;
    const s = Math.floor(ts / TF) * TF;
    const c = bars[bars.length - 1];
    if (!c || c.t !== s) bars.push({ t: s, o: p, h: p, l: p, c: p });
    else {
      c.h = Math.max(c.h, p);
      c.l = Math.min(c.l, p);
      c.c = p;
    }
  }
  const d = Math.pow(10, Math.round(Math.log10(tick)));
  tick = Math.max(d, Math.round(tick / d) * d);
  const pools = stopPools(bars, 5);
  const mk = (adaptive: boolean, burstQuantile = 0.995) => {
    const f: RunFilters = { maxWindowMs: DEFAULT_EST.windowMs, maxRangeTicks: 1e9, minVolume: 0, minRangeTicks: 0, minStopsCount: 2, maxStopsCount: 0, onlyMultiLevel: true };
    const g = new StopRunGrouper(f, tick, true);
    const det = new EstimatedStopDetector({ ...DEFAULT_EST, adaptive, burstQuantile }, tick, (t, lvl) => g.add(t, lvl));
    return { g, det, f };
  };
  const X: Record<string, ReturnType<typeof mk>> = { A: mk(false), B: mk(true), C: mk(true), D: mk(false), B99: mk(true, 0.99), B98: mk(true, 0.98), C99: mk(true, 0.99), C98: mk(true, 0.98) };
  let bi = -1;
  let k = 0;
  // Pass 2.
  for await (const [ts, p, q, s] of trades(sym)) {
    const s0 = Math.floor(ts / TF) * TF;
    if (bi < 0 || bars[bi].t !== s0) {
      while (bi + 1 < bars.length && bars[bi + 1].t <= s0) bi++;
      const lp = livePools(pools, bi);
      for (const x of Object.values(X)) x.det.setLevels(lp.highs, lp.lows);
    }
    const tr = { ts, price: p, size: q, side: (s > 0 ? 'buy' : 'sell') as 'buy' | 'sell' };
    const thin = k++ % KEEP === 0;
    for (const [name, x] of Object.entries(X)) {
      if (name.startsWith('C') || name === 'D' ? !thin : false) continue;
      const w = x.det.effective.windowMs;
      if (w !== x.f.maxWindowMs) {
        x.f.maxWindowMs = w;
        x.g.setFilters(x.f);
      }
      x.g.expire(ts);
      x.det.onTrade(tr);
    }
  }
  const runs: Record<string, StopRun[]> = {};
  for (const [name, x] of Object.entries(X)) {
    x.g.closeAll();
    runs[name] = x.g.runs;
  }
  const match = (a: StopRun, b: StopRun) => a.side === b.side && a.swept === b.swept && Math.abs(a.startTs - b.startTs) <= 60_000;
  const cmp = (name: string) => {
    const r = runs[name];
    const ref = runs.A;
    const prec = r.length ? r.filter((x) => ref.some((y) => match(x, y))).length / r.length : 0;
    const rec = ref.length ? ref.filter((y) => r.some((x) => match(x, y))).length / ref.length : 0;
    return `${String(r.length).padStart(5)} runs · ${Math.round(prec * 100)} % of them match the full-tape runs · finds ${Math.round(rec * 100)} % of the full-tape runs`;
  };
  console.log(`\n${sym} (tick ${tick}, ${bars.length} 5m bars)`);
  console.log(`  A full, fixed     : ${String(runs.A.length).padStart(5)} runs (reference)`);
  console.log(`  B full, adaptive  : ${cmp('B')} · thresholds ${JSON.stringify(X.B.det.effective)}`);
  console.log(`  C thin, adaptive  : ${cmp('C')} · thresholds ${JSON.stringify(X.C.det.effective)}`);
  console.log(`  D thin, fixed     : ${cmp('D')}`);
  for (const q of ['99', '98']) {
    console.log(`  B${q} full, q0.${q}  : ${cmp(`B${q}`)} · ${JSON.stringify(X[`B${q}`].det.effective)}`);
    console.log(`  C${q} thin, q0.${q}  : ${cmp(`C${q}`)} · ${JSON.stringify(X[`C${q}`].det.effective)}`);
  }
}
