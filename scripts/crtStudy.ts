// CRT study: do the four CRT Pro entry models (src/indicators/crt.ts) make money after costs, out of sample?
// Pre-registered, no parameter search: the app DEFAULTS only. Chart / CRT timeframe pairs from the spec: 5m chart with
// 30m and 1H CRTs, 15m with 1H, 1H with 4H (CRT candles resampled from the chart's bars; the last, partial one
// dropped). Every study market (research-data/quantStudy/data), each market's round-trip cost × 1.25 charged in R on
// every filled entry (realised R: −1 at the stop, half at TP1 + break-even, half at TP1 + half at TP2). Reported on the
// OLDER 70 % (TRAIN) and the NEWEST 30 % (TEST, split in two halves) of each market by fill time, per entry model and
// for all four together; plus the share of confirmed CRTs that reached TP1 / TP2 / TP3 before the SL (the vendor's
// table) on TEST.
//   npx vite-node scripts/crtStudy.ts [dataDir]
// Writes research-data/crtStudy.json.
import fs from 'node:fs';
import path from 'node:path';
import { CRT_DEFAULTS, CRT_MODELS, CrtBar, CrtModel, resampleCrt, runCrtTf } from '../src/indicators/crt';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const H = 3_600_000;
const PAIRS: Record<string, number[]> = { '5m': [1_800_000, H], '15m': [H], '1h': [4 * H] };
const tfName = (ms: number) => (ms >= H ? `${ms / H}H` : `${ms / 60_000}m`);

type T = { r: number; model: CrtModel; key: string; cat: string; test: boolean; half: 1 | 2 };
type S = { key: string; tp1: boolean; tp2: boolean; tp3: boolean; test: boolean };
const trades: T[] = [];
const setups: S[] = [];
let files = 0;
const t0 = Date.now();
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; tf: string; cost: number; bars: CrtBar[] };
  const tfs = PAIRS[j.tf];
  if (!tfs || !j.bars || j.bars.length < 1000) continue;
  files++;
  const bars: CrtBar[] = j.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  const tCut = bars[Math.floor(bars.length * 0.7)].t;
  const tMid = bars[Math.floor(bars.length * 0.85)].t;
  const cost = (j.cost || 0) * 1.25;
  for (const tf of tfs) {
    const key = `${j.tf} chart · ${tfName(tf)} CRT`;
    const tfBars = resampleCrt(bars, tf).slice(0, -1);
    const res = runCrtTf(tf, tfBars, bars, CRT_DEFAULTS);
    for (const s of res.setups) {
      if (!s.tracked) continue;
      if (s.tEnd !== undefined) setups.push({ key, tp1: s.hit.tp1 !== undefined, tp2: s.hit.tp2 !== undefined, tp3: s.hit.tp3 !== undefined, test: s.tConf >= tCut });
      for (const e of s.entries) {
        if (e.r === undefined || e.tFill === undefined) continue;
        const risk = Math.abs(e.limit - s.sl);
        trades.push({ r: e.r - cost / risk, model: e.model, key, cat: j.cat, test: e.tFill >= tCut, half: e.tFill < tMid ? 1 : 2 });
      }
    }
  }
  process.stdout.write(`\r${files} market files · ${Math.round((Date.now() - t0) / 1000)}s   `);
}
console.log();

const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, avgR: null as number | null, t: null as number | null, pf: null as number | null };
  const m = ts.reduce((a, x) => a + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((a, x) => a + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  const gw = ts.filter((x) => x.r > 0).reduce((a, x) => a + x.r, 0);
  const gl = -ts.filter((x) => x.r < 0).reduce((a, x) => a + x.r, 0);
  return { n, win: +(ts.filter((x) => x.r > 0).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null, pf: gl > 0 ? +(gw / gl).toFixed(2) : null };
};
const rate = (ss: S[]) => {
  const n = ss.length;
  const p = (k: 'tp1' | 'tp2' | 'tp3') => (n ? Math.round((ss.filter((s) => s[k]).length * 100) / n) : null);
  return { n, tp1: p('tp1'), tp2: p('tp2'), tp3: p('tp3') };
};

const out: Record<string, unknown> = { files, defaults: CRT_DEFAULTS, pairs: {} };
console.log(`market files: ${files} · trades ${trades.length} · closed CRTs ${setups.length}`);
for (const key of [...new Set(trades.map((t) => t.key))].sort()) {
  const ts = trades.filter((t) => t.key === key);
  const rows: Record<string, unknown> = {};
  console.log(`\n${key} · CRTs reaching TP1 / TP2 / TP3 on TEST: ${JSON.stringify(rate(setups.filter((s) => s.key === key && s.test)))}`);
  for (const m of [...CRT_MODELS, 'all'] as const) {
    const mt = m === 'all' ? ts : ts.filter((t) => t.model === m);
    const tr = st(mt.filter((t) => !t.test));
    const te = mt.filter((t) => t.test);
    const test = st(te);
    const h1 = st(te.filter((t) => t.half === 1));
    const h2 = st(te.filter((t) => t.half === 2));
    rows[m] = { train: tr, test, halves: [h1, h2] };
    console.log(`  ${m.padEnd(7)} TRAIN n=${String(tr.n).padStart(5)} avgR=${String(tr.avgR).padStart(7)} | TEST n=${String(test.n).padStart(5)} avgR=${String(test.avgR).padStart(7)} t=${String(test.t).padStart(5)} win=${test.win} pf=${test.pf} · halves ${h1.avgR} / ${h2.avgR}`);
  }
  (out.pairs as Record<string, unknown>)[key] = { rows, tpRatesTest: rate(setups.filter((s) => s.key === key && s.test)), tpRatesTrain: rate(setups.filter((s) => s.key === key && !s.test)) };
}
fs.writeFileSync('research-data/crtStudy.json', JSON.stringify(out, null, 1));
console.log(`\nwritten research-data/crtStudy.json · ${Math.round((Date.now() - t0) / 1000)}s`);
