// Liquidity PLAN rule study: which stop / entry rule should the Liquidity Map's PLAN use?
// On every study market (research-data/quantStudy/data: forex, crypto, gold, stocks, indices, commodities, Deriv
// synthetics; 5m–4h, 5000 candles each), this market's sweep / break verdicts are measured on the OLDER 70 % of its
// candles (as the app would know them), and plans are only taken on events in the NEWEST 30 % (out of sample).
// Rules (src/indicators/liquidityPlan.ts): 'tight' (as shipped ≤ 1.32), 'beyondPool', 'sweepConfirm'.
// Costs: each market's round-trip cost × 1.25 (slippage), charged in R per trade.
// Also reported: the same rules on EVERY event with a fixed direction (break → follow, sweep → fade), no verdict.
//   npx vite-node scripts/liquidityPlanStudy.ts [dataDir]
import fs from 'node:fs';
import path from 'node:path';
import type { ExpBar } from '../src/indicators/expansion';
import { measureBehaviour, verdict } from '../src/indicators/liquidityBehaviour';
import { PlanRule, PlanTrade, simulatePlans, Verdict } from '../src/indicators/liquidityPlan';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const RULES: PlanRule[] = ['tight', 'beyondPool', 'sweepConfirm'];
type Bucket = { trades: PlanTrade[]; costs: number[]; markets: Set<string> };
const res = new Map<string, Bucket>();
const add = (key: string, m: string, ts: PlanTrade[], cost: number) => {
  const b = res.get(key) ?? { trades: [], costs: [], markets: new Set<string>() };
  for (const t of ts) {
    b.trades.push(t);
    b.costs.push(cost);
  }
  if (ts.length) b.markets.add(m);
  res.set(key, b);
};
const statsOf = (b: Bucket) => {
  const closed = b.trades.map((t, i) => ({ t, cost: b.costs[i] })).filter((x) => x.t.r !== undefined);
  const rs = closed.map((x) => x.t.r! - x.cost / Math.abs(x.t.entry! - x.t.stop!));
  const n = rs.length;
  const mean = n ? rs.reduce((a, x) => a + x, 0) / n : NaN;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1)) : NaN;
  return {
    plans: b.trades.length,
    trades: n,
    fillRate: b.trades.length ? n / b.trades.length : NaN,
    win: n ? closed.filter((x) => x.t.state === 'won').length / n : NaN,
    meanR: mean,
    grossR: n ? closed.reduce((a, x) => a + x.t.r!, 0) / n : NaN,
    t: sd > 0 ? (mean / sd) * Math.sqrt(n) : NaN,
    markets: b.markets.size,
  };
};

let marketsUsed = 0;
let withVerdict = 0;
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; tf: string; cost: number; bars: ExpBar[] };
  const bars = j.bars;
  if (!bars || bars.length < 1000) continue;
  marketsUsed++;
  const cut = Math.floor(bars.length * 0.7);
  const beh = measureBehaviour(bars.slice(0, cut));
  const v = { sweep: verdict(beh.sweep), break: verdict(beh.break) } as Record<'sweep' | 'break', Verdict>;
  const hasEdge = (['sweep', 'break'] as const).some((k) => v[k] === 'continues' || v[k] === 'reverses');
  if (hasEdge) withVerdict++;
  const cost = (j.cost || 0) * 1.25;
  const name = f.replace(/\.json$/, '');
  for (const rule of RULES) {
    if (hasEdge) {
      const ts = simulatePlans(bars, (how) => v[how], rule, {}, cut);
      add(`verdict|${rule}|all`, name, ts, cost);
      add(`verdict|${rule}|${j.cat}`, name, ts, cost);
      add(`verdict|${rule}|tf ${j.tf}`, name, ts, cost);
    }
    const naive = simulatePlans(bars, (how) => (how === 'break' ? 'continues' : 'reverses'), rule, {}, cut);
    add(`every event|${rule}|all`, name, naive, cost);
    add(`every event|${rule}|${j.cat}`, name, naive, cost);
    add(`every event|${rule}|tf ${j.tf}`, name, naive, cost);
  }
}

const rows: Array<Record<string, unknown>> = [];
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : '—');
const num = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : '—');
console.log(`markets ${marketsUsed} · with a sweep/break verdict on the older 70 %: ${withVerdict}`);
console.log('signal       | rule         | slice        | plans | trades | fill | win  | mean R net | gross R |   t   | mkts');
for (const [k, b] of [...res].sort()) {
  const [sig, rule, slice] = k.split('|');
  const s = statsOf(b);
  rows.push({ signal: sig, rule, slice, ...s });
  console.log(
    `${sig.padEnd(12)} | ${rule.padEnd(12)} | ${slice.padEnd(12)} | ${String(s.plans).padStart(5)} | ${String(s.trades).padStart(6)} | ${pct(s.fillRate).padStart(4)} | ${pct(s.win).padStart(4)} | ${num(s.meanR).padStart(10)} | ${num(s.grossR).padStart(7)} | ${num(s.t, 1).padStart(5)} | ${s.markets}`,
  );
}
fs.mkdirSync('research-data/liquidityPlan', { recursive: true });
const generated = new Date().toISOString();
fs.writeFileSync('research-data/liquidityPlan/study.json', JSON.stringify({ generated, marketsUsed, withVerdict, rows }, null, 1));

// What the app shows next to a PLAN: the shipped rule's out-of-sample result per asset class (verdict signals only).
const SHIPPED: PlanRule = 'sweepConfirm';
const slices: Record<string, { trades: number; win: number; meanR: number; t: number; markets: number }> = {};
for (const r of rows) {
  if (r.signal !== 'verdict' || r.rule !== SHIPPED || String(r.slice).startsWith('tf ')) continue;
  const round = (x: unknown, d: number) => (Number.isFinite(x as number) ? +(x as number).toFixed(d) : null);
  slices[String(r.slice)] = { trades: r.trades as number, win: round(r.win, 3)!, meanR: round(r.meanR, 3)!, t: round(r.t, 1)!, markets: r.markets as number };
}
const tight = rows.find((r) => r.signal === 'verdict' && r.rule === 'tight' && r.slice === 'all');
fs.writeFileSync(
  'src/indicators/liquidityPlanStudy.json',
  JSON.stringify({ generated, rule: SHIPPED, marketsUsed, withVerdict, oldTightMeanR: tight ? +(tight.meanR as number).toFixed(3) : null, slices }, null, 1) + '\n',
);
