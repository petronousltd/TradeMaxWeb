// Forward paper test of the setups that survived the Deriv hold-out (scripts/derivHoldout.ts).
// Only signals AFTER the fixed start time count — data no study or test has seen. Each run fetches the latest Deriv
// candles (public market data, nothing is traded), merges them into a per-market candle store kept since a fixed
// warm-up point (so every run replays the same history), simulates every survivor with the study's own detector,
// backtester and costs (+25 % slippage), and reports closed paper trades against the study and the hold-out.
// Trades still open at the last candle are left out until they close. Run it at least every ~2 weeks (Deriv serves
// 5,000 candles: ~17 days of 5m); gaps are reported.
//   npx vite-node scripts/forwardPaper.ts            first run fixes the start time (now)
//   npx vite-node scripts/forwardPaper.ts --reset    start again from now
import fs from 'node:fs';
import path from 'node:path';
import { candleExpansion } from '../src/indicators/expansion';
import { backtestDetector } from '../src/setups/backtest';
import { DETECTORS } from '../src/setups/registry';
import type { SBar } from '../src/setups/types';

const dataDir = 'research-data/quantStudy/data';
// --dir=… / --start=ISO: a backdated dry run in a separate folder to check the mechanics (NOT forward evidence).
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const dir = arg('dir') ?? 'research-data/forwardPaper';
const statePath = path.join(dir, 'state.json');
const WARMUP = 400;
const RULES = { promote: { minTrades: 30, minT: 1.5, beMargin: 0.03 }, drop: { minTrades: 15, maxAvgR: -0.1, minWin: 0.6 } };
fs.mkdirSync(dir, { recursive: true });

interface Survivor {
  id: string;
  name: string;
  symbol: string;
  tf: string;
  market: string;
  gate: 'big' | 'quiet' | null;
  file: string;
  study: { oosWin: number; oosAvgR: number };
  holdout: { n: number; win: number; avgR: number };
}
interface State {
  start: number;
  setups: Survivor[];
  bars: Record<string, SBar[]>;
}

/** Latest Deriv candles (one request of up to 5,000). */
function derivLatest(symbol: string, gran: number, count = 5000): Promise<SBar[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://api.derivws.com/trading/v1/options/ws/public');
    const t = setTimeout(() => (ws.close(), reject(new Error('deriv timeout'))), 60_000);
    ws.onopen = () => ws.send(JSON.stringify({ ticks_history: symbol, style: 'candles', granularity: gran, count, end: 'latest', adjust_start_time: 1 }));
    ws.onmessage = (e) => {
      clearTimeout(t);
      ws.close();
      const m = JSON.parse(String(e.data));
      if (m.error) return reject(new Error(m.error.message));
      resolve((m.candles || []).map((k: { epoch: number; open: string; high: string; low: string; close: string }) => ({ t: k.epoch * 1000, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: 0 })));
    };
    ws.onerror = () => (clearTimeout(t), reject(new Error('deriv socket error')));
  });
}

type Trade = { signalT: number; exitT: number; dir: string; fill: number; stop: number; resultR: number; exitReason: string };
function stats(ts: Trade[]) {
  const n = ts.length;
  if (!n) return { n: 0, win: NaN, avgR: NaN, t: NaN, sumR: 0, beWin: NaN };
  const rs = ts.map((x) => x.resultR);
  const mean = rs.reduce((a, x) => a + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1)) : NaN;
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const aw = wins.length ? wins.reduce((a, x) => a + x, 0) / wins.length : NaN;
  const al = losses.length ? -losses.reduce((a, x) => a + x, 0) / losses.length : NaN;
  return { n, win: wins.length / n, avgR: mean, t: sd > 0 ? (mean / sd) * Math.sqrt(n) : NaN, sumR: mean * n, beWin: aw + al > 0 ? al / (aw + al) : NaN };
}

// ── State: survivors are fixed at the first run (from the hold-out result) ──
let state: State | undefined = fs.existsSync(statePath) && !process.argv.includes('--reset') ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : undefined;
if (!state) {
  const ho = JSON.parse(fs.readFileSync('research-data/derivHoldout/result.json', 'utf8')) as { rows: Array<Record<string, any>> };
  const setups: Survivor[] = ho.rows
    .filter((r) => r.all.n >= 20 && r.all.avgR > 0)
    .map((r) => {
      const cat = fs.readdirSync(dataDir).find((f) => f.endsWith(`__deriv__${r.symbol}__${r.tf}.json`))!;
      return { id: r.id, name: r.name, symbol: r.symbol, tf: r.tf, market: r.market, gate: r.gate ?? null, file: cat, study: { oosWin: r.study.oosWin, oosAvgR: r.study.oosAvgR }, holdout: { n: r.all.n, win: r.all.win, avgR: r.all.avgR } };
    });
  state = { start: arg('start') ? Date.parse(arg('start')!) : Date.now(), setups, bars: {} };
  console.log(`Forward paper test started ${new Date(state.start).toISOString()} with ${setups.length} survivors.`);
}

// ── Update candle stores ──
const gaps: string[] = [];
for (const file of [...new Set(state.setups.map((s) => s.file))]) {
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8')) as { symbol: string; tfMs: number };
  const fresh = await derivLatest(meta.symbol, meta.tfMs / 1000);
  const have = state.bars[file] ?? [];
  if (!have.length) {
    // First run: keep WARMUP candles before the start as the fixed warm-up.
    state.bars[file] = fresh.filter((b) => b.t < state.start).slice(-WARMUP).concat(fresh.filter((b) => b.t >= state.start));
  } else {
    const last = have[have.length - 1].t;
    if (fresh.length && fresh[0].t > last + meta.tfMs) gaps.push(`${file}: missing candles between ${new Date(last).toISOString()} and ${new Date(fresh[0].t).toISOString()}`);
    const byT = new Map(have.map((b) => [b.t, b]));
    for (const b of fresh) if (b.t >= have[0].t) byT.set(b.t, b);
    state.bars[file] = [...byT.values()].sort((a, b) => a.t - b.t);
  }
  await new Promise((r) => setTimeout(r, 300));
}
fs.writeFileSync(statePath, JSON.stringify(state));

// ── Simulate and report ──
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : '—');
const num = (x: number, d = 2) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(d)}` : '—');
const rows: Array<Record<string, unknown>> = [];
const all: Trade[] = [];
console.log(`\nForward period: ${new Date(state.start).toISOString()} → now (${((Date.now() - state.start) / 86_400_000).toFixed(1)} days)\n`);
for (const s of state.setups) {
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, s.file), 'utf8')) as { tick: number; cost: number; tfMs: number; venue: string };
  const bars = state.bars[s.file] ?? [];
  const d = DETECTORS.find((x) => x.id === s.id);
  if (!d) continue;
  const costTicks = meta.cost / meta.tick;
  const r = bars.length > 50 ? backtestDetector(d, bars, { tfMs: meta.tfMs, tick: meta.tick, venue: meta.venue, symbol: s.symbol, costTicks, slippageTicks: costTicks * 0.125, window: 300 }) : { trades: [] };
  const pBig = s.gate ? candleExpansion(bars).pBig : [];
  const idx = new Map(bars.map((b, i) => [b.t, i]));
  const trades: Trade[] = r.trades
    .filter((x) => x.signalT >= state!.start && x.exitReason !== 'end of data')
    .filter((x) => {
      if (!s.gate) return true;
      const p = pBig[idx.get(x.signalT)!];
      return Number.isFinite(p) && (p >= 0.5) === (s.gate === 'big');
    })
    .map((x) => ({ signalT: x.signalT, exitT: bars[x.exitIndex]?.t ?? x.signalT, dir: x.dir, fill: x.fill, stop: x.stop, resultR: x.resultR, exitReason: x.exitReason }));
  const openNow = r.trades.some((x) => x.signalT >= state!.start && x.exitReason === 'end of data');
  all.push(...trades);
  const st = stats(trades);
  const verdict =
    st.n >= RULES.drop.minTrades && (st.avgR <= RULES.drop.maxAvgR || st.win < RULES.drop.minWin)
      ? 'DROP'
      : st.n >= RULES.promote.minTrades && st.avgR > 0 && st.t >= RULES.promote.minT && st.win >= st.beWin + RULES.promote.beMargin
        ? 'READY (small live)'
        : st.n >= RULES.promote.minTrades
          ? 'not proven — keep paper'
          : `collecting (${st.n}/${RULES.promote.minTrades})`;
  rows.push({ ...s, forward: st, openNow, verdict, trades });
  console.log(
    `${s.market.padEnd(24)} ${s.tf.padEnd(3)} ${s.name.padEnd(30)}${s.gate ? ` [${s.gate}]` : ''} | study ${pct(s.study.oosWin)} ${num(s.study.oosAvgR)}R | hold-out ${pct(s.holdout.win)} ${num(s.holdout.avgR)}R (${s.holdout.n}) | FORWARD n ${st.n} win ${pct(st.win)} avg ${num(st.avgR)}R${openNow ? ' (+1 open)' : ''} → ${verdict}`,
  );
}
const p = stats(all);
console.log(`\nPORTFOLIO forward: ${p.n} closed trades, win ${pct(p.win)} (break-even ${pct(p.beWin)}), avg ${num(p.avgR, 3)}R, total ${num(p.sumR, 1)}R, t ${num(p.t, 1)}`);
if (gaps.length) console.log(`\n⚠ Gaps (run more often): \n  ${gaps.join('\n  ')}`);
fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ generated: new Date().toISOString(), start: state.start, rules: RULES, rows, portfolio: p, gaps }, null, 1));
