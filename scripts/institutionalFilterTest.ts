// Do the Institutional indicators (Indicators → Institutional) make the setups better as filters?
// Real Binance USD-M taker orders (aggTrades, free daily archive) for BTC / ETH / SOL → 5m bars with the Quantum Flow
// tape statistics; every setup detector is replayed on them with the study's costs (+25 % slippage) and funding.
// For each lane, the trade's lane value at its signal candle is recorded (direction-aware lanes are aligned with the
// trade). A filter rule ("only trade when the lane is low / middle / high", or "skip low / skip high") is CHOSEN on
// the first 70 % of the period and JUDGED on the last 30 % against no filter — so the result is out of sample.
// Not testable from public archives: VAC and BOOK (need order-book history), CASC (needs liquidation history).
//   npx vite-node scripts/institutionalFilterTest.ts [days=30]
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import type { Trade } from '../src/core/types';
import type { ExpBar } from '../src/indicators/expansion';
import { LiquidityEngine } from '../src/indicators/liquidityMap';
import { analyzeTf, resampleBars } from '../src/indicators/mtf';
import { QfBar, QfBarBuilder, qfDerive } from '../src/indicators/quantumFlow';
import { backtestDetector } from '../src/setups/backtest';
import { DETECTORS } from '../src/setups/registry';
import type { SBar } from '../src/setups/types';

const require = createRequire(import.meta.url);
const { zipEntryStream, parseLine, archiveDates } = require('../electron/tradeArchive.cjs');

const DAYS = Number(process.argv[2] ?? 30);
const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
const TF = 300_000;
const cache = path.resolve('research-data/aggtrades');
const outDir = path.resolve('research-data/instFilter');
fs.mkdirSync(cache, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });
const FUNDING_PER_HOUR = 0.0001 / 8;

async function file(sym: string, date: string): Promise<string | undefined> {
  const f = path.join(cache, `${sym}-${date}.zip`);
  if (fs.existsSync(f)) return f;
  // A slow archive request is retried (3 tries, growing pause) instead of ending the whole run.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(`https://data.binance.vision/data/futures/um/daily/aggTrades/${sym}/${sym}-aggTrades-${date}.zip`, { signal: AbortSignal.timeout(180_000) });
      if (r.status === 404) return undefined;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
      return f;
    } catch (e) {
      console.log(`  ${sym} ${date}: download attempt ${attempt} failed (${String((e as Error)?.message ?? e).slice(0, 60)})`);
      await new Promise((res) => setTimeout(res, attempt * 5000));
    }
  }
  return undefined;
}

async function bars(sym: string): Promise<QfBar[]> {
  const out: QfBar[] = [];
  let cur: QfBarBuilder | undefined;
  const dates = (archiveDates(DAYS + 1) as string[]).slice().sort();
  for (const date of dates) {
    const f = await file(sym, date);
    if (!f) {
      console.log(`  ${sym} ${date}: not published — skipped`);
      continue;
    }
    const rl = readline.createInterface({ input: zipEntryStream(fs.readFileSync(f)), crlfDelay: Infinity });
    for await (const line of rl) {
      const t = parseLine('binance', line) as [number, number, number, number] | undefined;
      if (!t) continue;
      const start = Math.floor(t[0] / TF) * TF;
      if (!cur || start !== cur.start) {
        if (cur) out.push(cur.finish());
        cur = new QfBarBuilder(start);
      }
      cur.add({ ts: t[0], price: t[1], size: t[2], side: t[3] > 0 ? 'buy' : 'sell' } as Trade);
    }
  }
  if (cur) out.push(cur.finish());
  return out.sort((a, b) => a.start - b.start);
}

type Rec = { sym: string; det: string; group: 'reversion' | 'other'; t: number; r: number; f: Record<string, number> };
const recs: Rec[] = [];
const detectors = DETECTORS.filter((d) => !/coin.?flip/i.test(d.id) && d.risk !== 'account-killer');
const isReversion = (d: (typeof detectors)[number]) => (d as { kind?: string }).kind === 'reversion' || /revers|mean/i.test(d.family) || /revers|fade|exhaust|stretch|rsi\(?2/i.test(d.name);

for (const sym of SYMBOLS) {
  const t0 = Date.now();
  const qb = await bars(sym);
  const { derived } = qfDerive(qb);
  const meta = JSON.parse(fs.readFileSync(`research-data/quantStudy/data/crypto__binance__${sym}__5m.json`, 'utf8')) as { cost: number; tick: number };
  const sb: SBar[] = qb.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta }));
  const eb: ExpBar[] = qb.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
  // Liquidity pools at every candle (for the stop check), and the 1h trend for the MTF lane (closed hours only).
  const e = new LiquidityEngine();
  const pools: Array<{ atr: number; p: Array<{ side: string; price: number }> }> = [];
  for (const b of eb) {
    e.push(b);
    pools.push({ atr: e.atr, p: e.pools.map((x) => ({ side: x.side, price: x.price })) });
  }
  const h1 = resampleBars(eb, 3_600_000);
  const h1Trend = new Map<number, number>();
  for (let k = 50; k < h1.length; k++) {
    const r = analyzeTf('1H', h1.slice(Math.max(0, k - 199), k + 1));
    h1Trend.set(h1[k].t + 3_600_000, r ? (r.trend === 'up' ? 1 : r.trend === 'down' ? -1 : 0) : 0);
  }
  const trendAt = (t: number) => h1Trend.get(Math.floor(t / 3_600_000) * 3_600_000) ?? 0;

  const costTicks = meta.cost / meta.tick;
  for (const d of detectors) {
    if (d.venues && !d.venues.includes('binance')) continue;
    let res;
    try {
      res = backtestDetector(d, sb, { tfMs: TF, tick: meta.tick, venue: 'binance', symbol: sym, costTicks, slippageTicks: costTicks * 0.125, window: 300 });
    } catch {
      continue;
    }
    for (const x of res.trades) {
      if (x.exitReason === 'end of data') continue;
      const i = x.signalIndex;
      if (i < 300) continue;
      const s = x.dir === 'long' ? 1 : -1;
      const b = qb[i];
      const dv = derived[i];
      const risk = Math.abs(x.fill - x.stop);
      const funding = risk > 0 ? (FUNDING_PER_HOUR * ((x.bars * TF) / 3_600_000) * x.fill) / risk : 0;
      const pl = pools[i];
      const band = 0.3 * pl.atr;
      const stopNearPool = pl.p.some((p) => (s > 0 ? p.side === 'sell' && p.price < x.fill : p.side === 'buy' && p.price > x.fill) && Math.abs(p.price - x.stop) <= band);
      recs.push({
        sym,
        det: d.id,
        group: isReversion(d) ? 'reversion' : 'other',
        t: x.signalT,
        r: x.resultR - funding,
        f: {
          'Q-EXP (big-move forecast)': dv.pBig,
          'Q-DIR (aligned with trade)': s * (dv.pUp - 0.5),
          'VPIN percentile': dv.vpinPct,
          'Kyle λ (bp)': b.lambdaBp,
          'ENT flow entropy': b.entropy,
          'META persistence (aligned)': s * b.persistence * Math.sign(b.delta),
          'RUNS clustering z': b.runsZ,
          'BENF Benford anomaly': b.benford,
          'ROUND round-lot share': b.roundShare,
          'BURST trade-burst': b.burst,
          'EFF flow efficiency': dv.efficiency,
          'INFO flow→price (aligned)': s * Math.sign(b.delta) * dv.miSign * dv.mi,
          'Delta of signal bar (aligned)': (s * b.delta) / (b.volume || 1),
          'Liquidity Map: stop clear of pools': stopNearPool ? 0 : 1,
          'Top-down MTF: 1h trend agrees': s * trendAt(x.signalT),
        },
      });
    }
  }
  console.log(`${sym}: ${qb.length} bars (${(qb.length / 288).toFixed(1)} days), ${qb.reduce((a, b) => a + b.trades, 0).toLocaleString()} taker orders, trades so far ${recs.length} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}

// ── Train / test split by time ──
const ts = recs.map((r) => r.t).sort((a, b) => a - b);
const cut = ts[Math.floor(ts.length * 0.7)];
const stat = (rs: number[]) => {
  const n = rs.length;
  if (!n) return { n: 0, avgR: NaN, win: NaN, t: NaN };
  const m = rs.reduce((a, x) => a + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1)) : NaN;
  return { n, avgR: m, win: rs.filter((x) => x > 0).length / n, t: sd > 0 ? (m / sd) * Math.sqrt(n) : NaN };
};
const welch = (a: number[], b: number[]) => {
  const sa = stat(a);
  const sb2 = stat(b);
  const va = a.reduce((s, x) => s + (x - sa.avgR) ** 2, 0) / Math.max(1, a.length - 1);
  const vb = b.reduce((s, x) => s + (x - sb2.avgR) ** 2, 0) / Math.max(1, b.length - 1);
  return (sa.avgR - sb2.avgR) / Math.sqrt(va / Math.max(1, a.length) + vb / Math.max(1, b.length));
};
const q = (xs: number[], p: number) => {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN;
};

type Rule = { name: string; keep: (v: number) => boolean };
const rows: Array<Record<string, unknown>> = [];
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : '—');
const num = (x: number, d = 3) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(d)}` : '—');
console.log(`\n${recs.length} setup trades; train = signals before ${new Date(cut).toISOString()}, test = after (out of sample)\n`);
for (const group of ['all', 'reversion', 'other'] as const) {
  const g = recs.filter((r) => group === 'all' || r.group === group);
  const train = g.filter((r) => r.t < cut);
  const test = g.filter((r) => r.t >= cut);
  const base = stat(test.map((r) => r.r));
  console.log(`── ${group.toUpperCase()} setups: train ${train.length} trades (avg ${num(stat(train.map((r) => r.r)).avgR)}R), test ${base.n} trades: win ${pct(base.win)}, avg ${num(base.avgR)}R per trade (no filter)`);
  for (const lane of Object.keys(g[0]?.f ?? {})) {
    const tv = train.map((r) => r.f[lane]).filter(Number.isFinite);
    if (tv.length < 100) continue;
    const distinct = new Set(tv).size;
    const lo = q(tv, 1 / 3);
    const hi = q(tv, 2 / 3);
    const rules: Rule[] =
      distinct <= 3
        ? [...new Set(tv)].sort((a, b) => a - b).map((v) => ({ name: `= ${v}`, keep: (x: number) => x === v }))
        : [
            { name: 'low third', keep: (x) => x <= lo },
            { name: 'middle third', keep: (x) => x > lo && x <= hi },
            { name: 'high third', keep: (x) => x > hi },
            { name: 'skip low third', keep: (x) => x > lo },
            { name: 'skip high third', keep: (x) => x <= hi },
          ];
    let best: { rule: Rule; avg: number } | undefined;
    for (const rule of rules) {
      const k = train.filter((r) => Number.isFinite(r.f[lane]) && rule.keep(r.f[lane]));
      if (k.length < Math.max(30, train.length * 0.2)) continue;
      const a = stat(k.map((r) => r.r)).avgR;
      if (!best || a > best.avg) best = { rule, avg: a };
    }
    if (!best) continue;
    const kept = test.filter((r) => Number.isFinite(r.f[lane]) && best!.rule.keep(r.f[lane]));
    const dropped = test.filter((r) => !(Number.isFinite(r.f[lane]) && best!.rule.keep(r.f[lane])));
    const ks = stat(kept.map((r) => r.r));
    const diffT = welch(kept.map((r) => r.r), dropped.map((r) => r.r));
    rows.push({ group, lane, rule: best.rule.name, trainAvgR: best.avg, test: ks, keptShare: kept.length / (test.length || 1), baseline: base, diffT });
    console.log(
      `  ${lane.padEnd(36)} rule (chosen on train): ${best.rule.name.padEnd(15)} | test kept ${pct(kept.length / (test.length || 1)).padStart(4)}: win ${pct(ks.win).padStart(4)} avg ${num(ks.avgR)}R (vs ${num(base.avgR)}R)  kept-vs-dropped t ${num(diffT, 1)}`,
    );
  }
  console.log('');
}
fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({ generated: new Date().toISOString(), days: DAYS, symbols: SYMBOLS, cut, trades: recs.length, rows }, null, 1));
process.exit(0);
