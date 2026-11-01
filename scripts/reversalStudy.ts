// Reversal Confirm (gap + retest) optimisation study on every 5m study market (research-data/quantStudy/data,
// forex / crypto / gold / stocks / indices / commodities / Deriv synthetics), costs included (+25 % slippage).
//  1. Baseline = the indicator as shipped: enter next open, stop beyond the retest candle, 2R target, 100 bars.
//  2. Entry × filter × exit variants on the default signals:
//       entry  next (market at next open) · limit (back at the retested level, ≤ 6 bars) · mid (halfway, ≤ 6 bars)
//       filter none · htf (with the EMA-600 ≈ 2-day trend) · counter (against it) · exp (expansion forecast big) ·
//              sweep (the extreme took a liquidity pool) · hours (07–20 UTC)
//       exit   T1 / T1.5 / T2 / T3 (fixed R target) · BE (2R, stop to entry at +1R) · TRAIL (from +1R, 1.5 ATR
//              chandelier) · PART (½ at 1R, rest to BE, 3R) · TIME24 (2R or close after 24 bars)
//  3. Signal parameter grid (look, trendAtr, win, piv) with the best train variant.
// Every choice is made on the older 70 % of each market (train) and reported on the newest 30 % (test).
//   npx vite-node scripts/reversalStudy.ts [dataDir] [tf=5m]
import fs from 'node:fs';
import path from 'node:path';
import { candleExpansion } from '../src/indicators/expansion';
import type { Ohlcv } from '../src/indicators/library';
import { LiquidityEngine } from '../src/indicators/liquidityMap';
import { REVERSAL_DEFAULTS, ReversalParams, reversalConfirm } from '../src/indicators/reversalPack';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const TF = process.argv[3] ?? '5m';

interface Market {
  name: string;
  cat: string;
  d: Ohlcv;
  atr: number[];
  ema600: number[];
  pBig: number[];
  /** Bar index → a pool of the given side was swept within the last 30 bars. */
  sweptBuy: Uint8Array;
  sweptSell: Uint8Array;
  cost: number;
  cut: number;
}

function atrOf(d: Ohlcv): number[] {
  const o: number[] = [];
  let a = NaN;
  for (let i = 0; i < d.close.length; i++) {
    const tr = i ? Math.max(d.high[i] - d.low[i], Math.abs(d.high[i] - d.close[i - 1]), Math.abs(d.low[i] - d.close[i - 1])) : d.high[i] - d.low[i];
    a = Number.isFinite(a) ? a + (tr - a) / 14 : tr;
    o.push(a);
  }
  return o;
}

const markets: Market[] = [];
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith(`__${TF}.json`))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; cost: number; bars: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> };
  const b = j.bars;
  if (b.length < 800) continue;
  const d: Ohlcv = { time: b.map((x) => x.t), open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: b.map((x) => x.v), delta: b.map(() => 0) };
  const ema600: number[] = [];
  let e = d.close[0];
  for (const c of d.close) ema600.push((e += ((c - e) * 2) / 601));
  const eng = new LiquidityEngine();
  const sweptBuy = new Uint8Array(b.length);
  const sweptSell = new Uint8Array(b.length);
  let lastBuy = -1e9;
  let lastSell = -1e9;
  for (let i = 0; i < b.length; i++) {
    const before = eng.sweeps.length;
    eng.push(b[i]);
    for (const s of eng.sweeps.slice(before)) if (s.pool.side === 'buy') lastBuy = i;
    else lastSell = i;
    sweptBuy[i] = i - lastBuy <= 30 ? 1 : 0;
    sweptSell[i] = i - lastSell <= 30 ? 1 : 0;
  }
  markets.push({ name: f.replace(/\.json$/, ''), cat: j.cat, d, atr: atrOf(d), ema600, pBig: candleExpansion(b).pBig, sweptBuy, sweptSell, cost: (j.cost || 0) * 1.25, cut: Math.floor(b.length * 0.7) });
}
console.log(`${markets.length} ${TF} markets`);

interface Sig {
  i: number;
  dir: 1 | -1;
  stop: number;
  level: number;
  /** The reversal's extreme (the high of a top / low of a bottom) before the signal. */
  extreme: number;
}
function signals(m: Market, p: ReversalParams): Sig[] {
  const o = reversalConfirm(m.d, p);
  const out: Sig[] = [];
  for (let i = 0; i < o.signal.length - 1; i++) {
    if (!o.signal[i]) continue;
    const dir = (o.signal[i] > 0 ? 1 : -1) as 1 | -1;
    const a = m.atr[i];
    let extreme = dir < 0 ? -Infinity : Infinity;
    for (let j = Math.max(0, i - p.look - p.win); j <= i; j++) extreme = dir < 0 ? Math.max(extreme, m.d.high[j]) : Math.min(extreme, m.d.low[j]);
    out.push({ i, dir, stop: dir < 0 ? m.d.high[i] + 0.1 * a : m.d.low[i] - 0.1 * a, level: o.level[i], extreme });
  }
  return out;
}

type Entry = 'next' | 'limit' | 'mid';
type Filter = 'none' | 'htf' | 'counter' | 'exp' | 'sweep' | 'hours';
type Stop = 'candle' | 'atr1' | 'atr1.5' | 'extreme';
const STOPS: Stop[] = ['candle', 'atr1', 'atr1.5', 'extreme'];
let GROSS = false;
type Exit = 'T1' | 'T1.5' | 'T2' | 'T3' | 'BE' | 'TRAIL' | 'PART' | 'TIME24';
const ENTRIES: Entry[] = ['next', 'limit', 'mid'];
const FILTERS: Filter[] = ['none', 'htf', 'counter', 'exp', 'sweep', 'hours'];
const EXITS: Exit[] = ['T1', 'T1.5', 'T2', 'T3', 'BE', 'TRAIL', 'PART', 'TIME24'];

function pass(m: Market, s: Sig, f: Filter): boolean {
  const i = s.i;
  switch (f) {
    case 'none':
      return true;
    case 'htf':
      return s.dir * (m.d.close[i] - m.ema600[i]) > 0;
    case 'counter':
      return s.dir * (m.d.close[i] - m.ema600[i]) < 0;
    case 'exp':
      return m.pBig[i] >= 0.5;
    case 'sweep':
      // A reversal down should follow a run on buy-side stops (and vice versa).
      return s.dir < 0 ? m.sweptBuy[i] === 1 : m.sweptSell[i] === 1;
    case 'hours': {
      const h = new Date(m.d.time[i]).getUTCHours();
      return h >= 7 && h < 20;
    }
  }
}

/** One trade → R after costs (undefined = entry not filled). */
function trade(m: Market, s0: Sig, entry: Entry, exit: Exit, stopMode: Stop = 'candle'): number | undefined {
  const d = m.d;
  const a = m.atr[s0.i];
  const stopAt = (e: number) =>
    stopMode === 'candle' ? s0.stop : stopMode === 'extreme' ? s0.extreme + s0.dir * -0.1 * a : s0.dir < 0 ? Math.max(s0.stop, e + (stopMode === 'atr1' ? 1 : 1.5) * a) : Math.min(s0.stop, e - (stopMode === 'atr1' ? 1 : 1.5) * a);
  let s = s0;
  const n = d.close.length;
  let e: number;
  let start: number;
  if (entry === 'next') {
    if (s.i + 1 >= n) return undefined;
    e = d.open[s.i + 1];
    start = s.i + 1;
  } else {
    const px = entry === 'limit' ? s.level : (s.level + d.close[s.i]) / 2;
    if (!Number.isFinite(px)) return undefined;
    let fill = -1;
    for (let j = s.i + 1; j <= Math.min(n - 1, s.i + 6); j++) {
      if (s.dir < 0 ? d.high[j] >= s.stop : d.low[j] <= s.stop) return undefined; // stopped before the fill
      if (s.dir < 0 ? d.high[j] >= px : d.low[j] <= px) {
        fill = j;
        break;
      }
    }
    if (fill < 0) return undefined;
    e = s.dir < 0 ? Math.max(px, d.open[fill]) : Math.min(px, d.open[fill]);
    start = fill;
  }
  s = { ...s0, stop: stopAt(e) };
  const risk = s.dir * (e - s.stop);
  if (!(risk > 0)) return undefined;
  const costR = GROSS ? 0 : m.cost / risk;
  const target = (k: number) => e + s.dir * k * risk;
  const tR = exit === 'T1' ? 1 : exit === 'T1.5' ? 1.5 : exit === 'T3' || exit === 'PART' ? 3 : exit === 'TRAIL' ? Infinity : 2;
  let stop = s.stop;
  let booked = 0;
  let size = 1;
  let best = e;
  const maxBars = exit === 'TIME24' ? 24 : 100;
  for (let j = start; j < Math.min(n, start + maxBars); j++) {
    // Same-candle stop and target: assume the stop first (conservative).
    if (s.dir < 0 ? d.high[j] >= stop : d.low[j] <= stop) return booked + (size * s.dir * (stop - e)) / risk - costR;
    if (exit === 'PART' && size === 1 && (s.dir < 0 ? d.low[j] <= target(1) : d.high[j] >= target(1))) {
      booked += 0.5;
      size = 0.5;
      stop = e;
    }
    if (Number.isFinite(tR) && (s.dir < 0 ? d.low[j] <= target(tR) : d.high[j] >= target(tR))) return booked + size * tR - costR;
    best = s.dir < 0 ? Math.min(best, d.low[j]) : Math.max(best, d.high[j]);
    if ((exit === 'BE' || exit === 'TRAIL') && s.dir * (best - e) >= risk) stop = s.dir < 0 ? Math.min(stop, e) : Math.max(stop, e);
    if (exit === 'TRAIL' && s.dir * (best - e) >= risk) {
      const ch = best - s.dir * 1.5 * m.atr[j];
      stop = s.dir < 0 ? Math.min(stop, ch) : Math.max(stop, ch);
    }
  }
  const j = Math.min(n - 1, start + maxBars - 1);
  return booked + (size * s.dir * (d.close[j] - e)) / risk - costR;
}

interface Agg {
  rs: number[];
}
const stat = (rs: number[]) => {
  const n = rs.length;
  const sum = rs.reduce((a, b) => a + b, 0);
  const gw = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0);
  const gl = -rs.filter((r) => r < 0).reduce((a, b) => a + b, 0);
  return { n, win: n ? rs.filter((r) => r > 0).length / n : NaN, avgR: n ? sum / n : NaN, pf: gl ? gw / gl : NaN };
};
const fmt = (s: ReturnType<typeof stat>) => `n ${String(s.n).padStart(5)} · win ${(s.win * 100).toFixed(1).padStart(5)} % · avg ${s.avgR >= 0 ? '+' : ''}${s.avgR.toFixed(3)} R · PF ${s.pf.toFixed(2)}`;

function evaluate(p: ReversalParams, combos: Array<[Entry, Filter, Exit, Stop]>, sigCache?: Map<string, Sig[]>) {
  const res = new Map<string, { train: number[]; test: number[]; byCat: Map<string, number[]> }>();
  for (const m of markets) {
    const sig = sigCache?.get(m.name) ?? signals(m, p);
    sigCache?.set(m.name, sig);
    for (const [en, fi, ex, st] of combos) {
      const k = `${en}|${fi}|${ex}|${st}`;
      const slot = res.get(k) ?? { train: [], test: [], byCat: new Map() };
      res.set(k, slot);
      for (const s of sig) {
        if (!pass(m, s, fi)) continue;
        const r = trade(m, s, en, ex, st);
        if (r === undefined) continue;
        (s.i >= m.cut ? slot.test : slot.train).push(r);
        if (s.i >= m.cut) {
          const c = slot.byCat.get(m.cat) ?? [];
          c.push(r);
          slot.byCat.set(m.cat, c);
        }
      }
    }
  }
  return res;
}

// 1 + 2: variants on the default signals.
const all: Array<[Entry, Filter, Exit, Stop]> = [];
for (const en of ENTRIES) for (const fi of FILTERS) for (const ex of EXITS) for (const st of STOPS) all.push([en, fi, ex, st]);
const cache = new Map<string, Sig[]>();
const res = evaluate(REVERSAL_DEFAULTS, all, cache);
const base = res.get('next|none|T2|candle')!;
GROSS = true;
const gross = evaluate(REVERSAL_DEFAULTS, [['next', 'none', 'T2', 'candle'], ['next', 'none', 'T2', 'atr1.5']], cache);
GROSS = false;
console.log(`
Gross of costs: as shipped test ${fmt(stat(gross.get('next|none|T2|candle')!.test))} · 1.5-ATR stop test ${fmt(stat(gross.get('next|none|T2|atr1.5')!.test))}`);
console.log(`\nAs shipped (next open, no filter, 2R):  train ${fmt(stat(base.train))}\n                                       test  ${fmt(stat(base.test))}`);
const ranked = [...res].map(([k, v]) => ({ k, tr: stat(v.train), te: stat(v.test), v })).filter((x) => x.tr.n >= 150).sort((a, b) => b.tr.avgR - a.tr.avgR);
console.log('\nTop 12 variants by TRAIN avg R (≥ 150 train trades), with their TEST result:');
for (const x of ranked.slice(0, 12)) console.log(`  ${x.k.padEnd(20)} train ${fmt(x.tr)}  |  test ${fmt(x.te)}`);
console.log('\nEach dimension alone (vs as shipped), TEST:');
for (const k of ['limit|none|T2|candle', 'mid|none|T2|candle', ...FILTERS.slice(1).map((f) => `next|${f}|T2|candle`), ...EXITS.filter((e) => e !== 'T2').map((e) => `next|none|${e}|candle`), ...STOPS.slice(1).map((st) => `next|none|T2|${st}`)]) {
  const v = res.get(k)!;
  console.log(`  ${k.padEnd(20)} train ${fmt(stat(v.train))}  |  test ${fmt(stat(v.test))}`);
}

// 3: signal grid with the best train variant.
const best = ranked[0];
const [ben, bfi, bex, bst] = best.k.split('|') as [Entry, Filter, Exit, Stop];
console.log(`\nSignal parameter grid with ${best.k}:`);
const grid: Array<{ p: ReversalParams; tr: ReturnType<typeof stat>; te: ReturnType<typeof stat> }> = [];
for (const look of [20, 30, 50])
  for (const trendAtr of [2, 3, 4])
    for (const win of [6, 12, 24])
      for (const piv of [2, 3]) {
        const p = { ...REVERSAL_DEFAULTS, look, trendAtr, win, piv };
        const r = evaluate(p, [[ben, bfi, bex, bst]]).get(best.k)!;
        grid.push({ p, tr: stat(r.train), te: stat(r.test) });
      }
grid.sort((a, b) => (b.tr.n >= 150 ? b.tr.avgR : -9) - (a.tr.n >= 150 ? a.tr.avgR : -9));
for (const g of grid.slice(0, 6)) console.log(`  look ${g.p.look} trendAtr ${g.p.trendAtr} win ${g.p.win} piv ${g.p.piv}  train ${fmt(g.tr)}  |  test ${fmt(g.te)}`);
const def = grid.find((g) => g.p.look === 30 && g.p.trendAtr === 3 && g.p.win === 12 && g.p.piv === 3)!;
console.log(`  (defaults)                       train ${fmt(def.tr)}  |  test ${fmt(def.te)}`);

console.log(`\nBest variant ${best.k} by asset class, TEST:`);
for (const [c, rs] of [...best.v.byCat].sort()) console.log(`  ${c.padEnd(12)} ${fmt(stat(rs))}`);
console.log(`As shipped by asset class, TEST:`);
for (const [c, rs] of [...base.byCat].sort()) console.log(`  ${c.padEnd(12)} ${fmt(stat(rs))}`);

fs.mkdirSync('research-data/reversal', { recursive: true });
fs.writeFileSync(
  'research-data/reversal/study.json',
  JSON.stringify({ tf: TF, markets: markets.length, shipped: { train: stat(base.train), test: stat(base.test) }, ranked: ranked.slice(0, 30).map((x) => ({ k: x.k, train: x.tr, test: x.te, byCat: Object.fromEntries([...x.v.byCat].map(([c, rs]) => [c, stat(rs)])) })), grid: grid.slice(0, 20) }, null, 1),
);
