// Deriv hold-out test of the 75 %+ verified setups (the "High-Probability Portfolio" plan).
// The quant study verified each setup on the newest 5,000 candles of its Deriv market (tuned on the older 70 %,
// confirmed on the newest 30 %). This test fetches the 5,000 Deriv candles BEFORE that window — a period the study
// never saw — and replays every setup with the same detector, backtester, costs (+25 % slippage) and options.
// Filters from the plan are scored too:
//   exp  = candle-expansion gate: skip a signal when the next candle is forecast BIG (pBig ≥ 0.6)
//   liq  = Liquidity stop check: skip when an untaken pool on the stop side sits within 0.3 ATR of the stop
//   both = exp and liq
// Public market data only (Deriv's public candle API); nothing is traded.
//   npx vite-node scripts/derivHoldout.ts [dataDir]
import fs from 'node:fs';
import path from 'node:path';
import { candleExpansion } from '../src/indicators/expansion';
import { LiquidityEngine } from '../src/indicators/liquidityMap';
import { backtestDetector } from '../src/setups/backtest';
import quant from '../src/setups/quantStudy.json';
import { DETECTORS } from '../src/setups/registry';
import type { SBar } from '../src/setups/types';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const cacheDir = 'research-data/derivHoldout';
const HOLDOUT = 5000;
fs.mkdirSync(cacheDir, { recursive: true });

interface Setup {
  id: string;
  name: string;
  symbol: string;
  venue: string;
  tf: string;
  market?: string;
  winRate: number;
  avgR: number;
  oosWinRate: number;
  oosAvgR: number;
  oosTrades: number;
  trades: number;
}

/** Deriv candles strictly before `beforeMs`, paged backwards (the study's own request shape). */
function derivOlder(symbol: string, gran: number, beforeMs: number, count: number): Promise<SBar[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://api.derivws.com/trading/v1/options/ws/public');
    const out = new Map<number, SBar>();
    let pages = 0;
    const done = () => resolve([...out.values()].sort((a, b) => a.t - b.t).slice(-count));
    const t = setTimeout(() => (ws.close(), out.size ? done() : reject(new Error('deriv timeout'))), 180_000);
    const ask = (end: number) => ws.send(JSON.stringify({ ticks_history: symbol, style: 'candles', granularity: gran, count: 5000, end, adjust_start_time: 1 }));
    ws.onopen = () => ask(Math.floor(beforeMs / 1000) - 1);
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.error) return clearTimeout(t), ws.close(), out.size ? done() : reject(new Error(m.error.message));
      const rows: Array<{ epoch: number; open: string; high: string; low: string; close: string }> = m.candles || [];
      const before = out.size;
      for (const k of rows) if (k.epoch * 1000 < beforeMs) out.set(k.epoch, { t: k.epoch * 1000, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: 0 });
      if (out.size >= count || out.size === before || ++pages >= 15 || !rows.length) return clearTimeout(t), ws.close(), done();
      ask(rows[0].epoch - 1);
    };
    ws.onerror = () => (clearTimeout(t), out.size ? done() : reject(new Error('deriv socket error')));
  });
}

type Trade = { signalT: number; fill: number; stop: number; resultR: number };
function stats(ts: Trade[]) {
  const n = ts.length;
  if (!n) return { n: 0, win: NaN, avgR: NaN, t: NaN, sumR: 0, maxDD: 0, beWin: NaN };
  const rs = ts.map((x) => x.resultR);
  const mean = rs.reduce((a, x) => a + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1)) : NaN;
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const r of [...ts].sort((a, b) => a.signalT - b.signalT).map((x) => x.resultR)) {
    eq += r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const aw = wins.length ? wins.reduce((a, x) => a + x, 0) / wins.length : NaN;
  const al = losses.length ? -losses.reduce((a, x) => a + x, 0) / losses.length : NaN;
  return { n, win: wins.length / n, avgR: mean, t: sd > 0 ? (mean / sd) * Math.sqrt(n) : NaN, sumR: mean * n, maxDD: dd, beWin: Number.isFinite(aw) && Number.isFinite(al) && aw + al > 0 ? al / (aw + al) : NaN };
}

const picked: Array<Setup & { cat: string }> = [];
for (const [cat, c] of Object.entries((quant as unknown as { categories: Record<string, { setups: Setup[] }> }).categories))
  for (const s of c.setups) if (s.venue === 'deriv' && s.winRate >= 0.75 && s.oosWinRate >= 0.75 && s.avgR > 0 && s.oosAvgR > 0) picked.push({ ...s, cat });

const rows: Array<Record<string, unknown>> = [];
const pools: Record<'tierA' | 'all', Record<string, Trade[]>> = { tierA: { all: [], exp: [], liq: [], both: [] }, all: { all: [], exp: [], liq: [], both: [] } };
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : '—');
const num = (x: number, d = 2) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(d)}` : '—');

for (const s of picked) {
  const file = `${s.cat}__deriv__${s.symbol}__${s.tf}.json`;
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8')) as { tick: number; cost: number; tfMs: number; venue: string; bars: SBar[] };
  const cache = path.join(cacheDir, file);
  let bars: SBar[];
  if (fs.existsSync(cache)) bars = JSON.parse(fs.readFileSync(cache, 'utf8')).bars;
  else {
    bars = await derivOlder(s.symbol, meta.tfMs / 1000, meta.bars[0].t, HOLDOUT);
    fs.writeFileSync(cache, JSON.stringify({ symbol: s.symbol, tf: s.tf, tfMs: meta.tfMs, before: meta.bars[0].t, bars }));
    await new Promise((r) => setTimeout(r, 400));
  }
  const d = DETECTORS.find((x) => x.id === s.id);
  if (!d || bars.length < 600) {
    console.log(`skip ${s.id} ${s.symbol} ${s.tf}: ${!d ? 'detector missing' : `only ${bars.length} older candles`}`);
    continue;
  }
  const costTicks = meta.cost / meta.tick;
  const r = backtestDetector(d, bars, { tfMs: meta.tfMs, tick: meta.tick, venue: meta.venue, symbol: s.symbol, costTicks, slippageTicks: costTicks * 0.125, window: 300 });
  const trades: Trade[] = r.trades.map((x) => ({ signalT: x.signalT, fill: x.fill, stop: x.stop, resultR: x.resultR }));

  // Filters, evaluated at the signal candle (no look-ahead).
  const idx = new Map(bars.map((b, i) => [b.t, i]));
  const pBig = candleExpansion(bars).pBig;
  const need = new Set(trades.map((x) => idx.get(x.signalT)!));
  const snap = new Map<number, { atr: number; pools: Array<{ side: string; price: number }> }>();
  const e = new LiquidityEngine();
  bars.forEach((b, i) => {
    e.push(b);
    if (need.has(i)) snap.set(i, { atr: e.atr, pools: e.pools.map((p) => ({ side: p.side, price: p.price })) });
  });
  const expOk = (x: Trade) => {
    const p = pBig[idx.get(x.signalT)!];
    return !(Number.isFinite(p) && p >= 0.6);
  };
  const liqOk = (x: Trade) => {
    const sn = snap.get(idx.get(x.signalT)!);
    if (!sn || !(sn.atr > 0)) return true;
    const long = x.fill > x.stop;
    const band = 0.3 * sn.atr;
    return !sn.pools.some((p) => (long ? p.side === 'sell' && p.price < x.fill : p.side === 'buy' && p.price > x.fill) && Math.abs(p.price - x.stop) <= band);
  };
  // Expansion-gated setups (src/setups/quantGated.json, merged into the study by src/setups/quantStudy.ts) only count
  // trades taken in their own gate state, as in scripts/expansionStudy.ts: 'big' = pBig ≥ 0.5 at the signal candle.
  const gate = (s as Setup & { gate?: 'big' | 'quiet' }).gate;
  const inGate = (x: Trade) => {
    if (!gate) return true;
    const p = pBig[idx.get(x.signalT)!];
    return Number.isFinite(p) && (p >= 0.5) === (gate === 'big');
  };
  const base = trades.filter(inGate);
  // The plan's "skip when BIG is forecast" filter contradicts a big-gated setup: it does not apply there.
  const expOk2 = (x: Trade) => gate === 'big' || expOk(x);
  const sets = { all: base, exp: base.filter(expOk2), liq: base.filter(liqOk), both: base.filter((x) => expOk2(x) && liqOk(x)) };
  const tierA = s.oosTrades >= 30;
  for (const k of Object.keys(sets) as Array<keyof typeof sets>) {
    pools.all[k].push(...sets[k]);
    if (tierA) pools.tierA[k].push(...sets[k]);
  }
  const st = Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, stats(v)]));
  rows.push({ id: s.id, name: s.name, gate: gate ?? null, market: s.market ?? s.symbol, symbol: s.symbol, tf: s.tf, tierA, study: { win: s.winRate, avgR: s.avgR, oosWin: s.oosWinRate, oosAvgR: s.oosAvgR, oosN: s.oosTrades }, period: [bars[0].t, bars[bars.length - 1].t], ...st });
  const a = st.all;
  console.log(
    `${tierA ? 'A' : 'B'}${gate ? (gate === 'big' ? '⚡' : '~') : ' '} ${(s.market ?? s.symbol).padEnd(26)} ${s.tf.padEnd(3)} ${s.name.padEnd(32)} study ${pct(s.oosWinRate)} ${num(s.oosAvgR)}R | holdout n ${String(a.n).padStart(3)} win ${pct(a.win).padStart(4)} avg ${num(a.avgR)}R t ${num(a.t, 1)} | +exp ${pct(st.exp.win)} ${num(st.exp.avgR)}R (${st.exp.n}) | +liq ${pct(st.liq.win)} ${num(st.liq.avgR)}R (${st.liq.n}) | both ${pct(st.both.win)} ${num(st.both.avgR)}R (${st.both.n})`,
  );
}

const portfolio = Object.fromEntries((['tierA', 'all'] as const).map((g) => [g, Object.fromEntries(Object.entries(pools[g]).map(([k, v]) => [k, stats(v)]))]));
console.log("\nPORTFOLIO (sum of every setup's trades, 1 R each)");
for (const g of ['tierA', 'all'] as const)
  for (const k of ['all', 'exp', 'liq', 'both']) {
    const p = (portfolio[g] as Record<string, ReturnType<typeof stats>>)[k];
    console.log(`${g.padEnd(5)} ${k.padEnd(4)} trades ${String(p.n).padStart(5)} win ${pct(p.win)} avg ${num(p.avgR, 3)}R t ${num(p.t, 1)} total ${num(p.sumR, 1)}R maxDD ${p.maxDD.toFixed(1)}R break-even win ${pct(p.beWin)}`);
  }
const held = rows.filter((r) => (r.all as ReturnType<typeof stats>).n >= 10);
console.log(`\nsetups with ≥10 hold-out trades: ${held.length}; still ≥75 % win: ${held.filter((r) => (r.all as ReturnType<typeof stats>).win >= 0.75).length}; still avg R > 0: ${held.filter((r) => (r.all as ReturnType<typeof stats>).avgR > 0).length}`);
fs.writeFileSync(path.join(cacheDir, 'result.json'), JSON.stringify({ generated: new Date().toISOString(), setups: picked.length, rows, portfolio }, null, 1));
