// ⚛ Quantum Flow on real trades: does it predict? Downloads Binance USD-M aggTrades (every taker order with its real
// side, free, T+1) for a few days, builds bars, and reports for each indicator its rank correlation (IC) with the
// NEXT bar's return (direction) and with the next bar's absolute return (size of the move), plus Q-Prob's
// out-of-sample hit rate. Files are cached in research-data/aggtrades/ (git-ignored).
//   npx vite-node scripts/quantumFlowEval.ts [SYMBOLS=BTCUSDT,ETHUSDT,SOLUSDT] [days=5] [barMinutes=5]
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { QfBar, QfBarBuilder, qfDerive } from '../src/indicators/quantumFlow';
import type { Trade } from '../src/core/types';

const require = createRequire(import.meta.url);
const { zipEntryStream, parseLine, archiveDates } = require('../electron/tradeArchive.cjs');

const symbols = (process.argv[2] ?? 'BTCUSDT,ETHUSDT,SOLUSDT').split(',');
const days = Number(process.argv[3] ?? 5);
const tfMs = Number(process.argv[4] ?? 5) * 60_000;
const cache = path.resolve('research-data/aggtrades');
fs.mkdirSync(cache, { recursive: true });

async function file(sym: string, date: string): Promise<string | undefined> {
  const f = path.join(cache, `${sym}-${date}.zip`);
  if (fs.existsSync(f)) return f;
  const r = await fetch(`https://data.binance.vision/data/futures/um/daily/aggTrades/${sym}/${sym}-aggTrades-${date}.zip`);
  if (!r.ok) {
    console.log(`  ${sym} ${date}: not published (HTTP ${r.status}) — skipped`);
    return undefined;
  }
  fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  return f;
}

async function bars(sym: string): Promise<QfBar[]> {
  const out: QfBar[] = [];
  let cur: QfBarBuilder | undefined;
  // One extra day back so a missing (unpublished) day still leaves `days` days.
  for (const date of archiveDates(days + 1) as string[]) {
    const f = await file(sym, date);
    if (!f) continue;
    const rl = readline.createInterface({ input: zipEntryStream(fs.readFileSync(f)), crlfDelay: Infinity });
    for await (const line of rl) {
      const t = parseLine('binance', line) as [number, number, number, number] | undefined;
      if (!t) continue;
      const start = Math.floor(t[0] / tfMs) * tfMs;
      if (!cur || start !== cur.start) {
        if (cur) out.push(cur.finish());
        cur = new QfBarBuilder(start);
      }
      cur.add({ ts: t[0], price: t[1], size: t[2], side: t[3] > 0 ? 'buy' : 'sell' } as Trade);
    }
  }
  if (cur) out.push(cur.finish());
  return out;
}

/** Spearman rank correlation of paired finite values. */
function spearman(x: number[], y: number[]): { ic: number; n: number } {
  const p = x.map((v, i) => [v, y[i]] as const).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
  const n = p.length;
  if (n < 30) return { ic: NaN, n };
  const rank = (vals: number[]) => {
    const idx = vals.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
    const r = new Array<number>(n);
    for (let k = 0; k < n; ) {
      let j = k;
      while (j + 1 < n && idx[j + 1][0] === idx[k][0]) j++;
      for (let m = k; m <= j; m++) r[idx[m][1]] = (k + j) / 2;
      k = j + 1;
    }
    return r;
  };
  const rx = rank(p.map((q) => q[0]));
  const ry = rank(p.map((q) => q[1]));
  const mx = (n - 1) / 2;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (rx[i] - mx) * (ry[i] - mx);
    sxx += (rx[i] - mx) ** 2;
    syy += (ry[i] - mx) ** 2;
  }
  return { ic: sxy / Math.sqrt(sxx * syy), n };
}

(async () => {
  const rows: Record<string, { x: number[]; dir: number[]; size: number[] }> = {};
  let calls = 0;
  let hits = 0;
  let bigCalls = 0;
  let bigHits = 0;
  let baseN = 0;
  let baseOk = 0;
  for (const sym of symbols) {
    const b = await bars(sym);
    const { derived, calls: c, hits: h, bigCalls: bc, bigHits: bh } = qfDerive(b);
    calls += c;
    hits += h;
    bigCalls += bc;
    bigHits += bh;
    const next = (i: number) => (i + 1 < b.length ? (b[i + 1].close - b[i].close) / b[i].close : NaN);
    const feats: Record<string, (i: number) => number> = {
      'Flow imbalance (Δ/vol)': (i) => b[i].delta / b[i].volume,
      'Flow entropy': (i) => b[i].entropy,
      'Metaorder persistence × flow sign': (i) => b[i].persistence * Math.sign(b[i].delta),
      'Metaorder persistence (raw)': (i) => b[i].persistence,
      'Runs z (clustering)': (i) => b[i].runsZ,
      'Kyle λ (bp)': (i) => b[i].lambdaBp,
      'Benford anomaly': (i) => b[i].benford,
      'Round-lot share': (i) => b[i].roundShare,
      'Trade burst': (i) => b[i].burst,
      'VPIN percentile': (i) => derived[i].vpinPct,
      'Flow efficiency': (i) => derived[i].efficiency,
      'Q-Prob (pUp − 0.5)': (i) => derived[i].pUp - 0.5,
      'Q-Expansion (pBig)': (i) => derived[i].pBig,
    };
    // Naive baseline for Q-Expansion: "the next bar is big if this bar was big" (volatility clustering alone).
    {
      const ar = b.map((x, i) => (i ? Math.abs(x.close / b[i - 1].close - 1) : NaN));
      let n = 0;
      let ok = 0;
      for (let i = 251; i < b.length - 1; i++) {
        const med = ar.slice(i - 200, i).sort((x, y) => x - y)[100];
        n++;
        if (ar[i] > med === ar[i + 1] > med) ok++;
      }
      baseN += n;
      baseOk += ok;
    }
    for (const [name, f] of Object.entries(feats)) {
      const r = (rows[name] ??= { x: [], dir: [], size: [] });
      for (let i = 300; i < b.length - 1; i++) {
        r.x.push(f(i));
        r.dir.push(next(i));
        r.size.push(Math.abs(next(i)));
      }
    }
    console.log(`${sym}: ${b.length} bars of ${tfMs / 60_000}m, ${b.reduce((a, x) => a + x.trades, 0).toLocaleString()} real taker orders; Q-Prob ${c} calls, ${h} right (${c ? ((h / c) * 100).toFixed(1) : '—'}%); Q-Expansion ${bc} calls, ${bh} right (${bc ? ((bh / bc) * 100).toFixed(1) : '—'}%)`);
  }
  console.log(`\nIC = rank correlation with the NEXT ${tfMs / 60_000}m bar (|IC| ≥ 0.03 over thousands of bars is meaningful; 0.05+ is strong)`);
  console.log('Indicator'.padEnd(36), 'IC direction', ' IC size of move', '   n');
  for (const [name, r] of Object.entries(rows)) {
    const d = spearman(r.x, r.dir);
    const s = spearman(r.x, r.size);
    console.log(name.padEnd(36), d.ic.toFixed(4).padStart(12), s.ic.toFixed(4).padStart(16), String(d.n).padStart(7));
  }
  console.log(`\nQ-Prob (direction) overall: ${calls} calls, ${hits} right = ${calls ? ((hits / calls) * 100).toFixed(1) : '—'}% (50% = no edge)`);
  console.log(`Q-Expansion (big vs small next move) overall: ${bigCalls} calls, ${bigHits} right = ${bigCalls ? ((bigHits / bigCalls) * 100).toFixed(1) : '—'}% (50% = no edge)`);
  console.log(`Naive baseline (this bar big -> next bar big): ${baseN} bars, ${((baseOk / baseN) * 100).toFixed(1)}% right`);
  process.exit(0);
})();
