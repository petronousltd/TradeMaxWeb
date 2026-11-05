// Does a Kumo-style forecast give TM Structure Pro an edge? (proxy for the real TM Kumo AI, which needs paid NVIDIA
// calls with the user's key and cannot be replayed over history here.)
//
// Same inputs and question as TM Kumo AI (src/ai/kumoRelational.ts): the four-panel features of every candle
// (kumoFeatures: Liquidity Map, Liquidity scan, Top-down MTF, candle forecast; tape metrics are blank on candles) and
// the label "did price reach ±1 ATR within 24 candles?" (reachLabel). Like KumoRFM's in-context prediction, each
// signal is judged from THIS market's previous ~200 candles whose label was already known at the signal: the 25
// nearest past situations (standardised features) give P(+1 ATR) and P(−1 ATR).
// Filters fixed in advance: none · agree (P(dir) > P(opposite)) · strong (P(dir) − P(opp) ≥ 0.10) · base
// (P(dir) ≥ its base rate in the context + 0.05). For each timeframe, TM Structure Pro uses the version already
// tested for it (tmStructureStudy.json); the filter is chosen on the OLDER 70 % (TRAIN) and judged on the NEWEST 30 %
// (TEST), costs × 1.25.
//   npx vite-node scripts/tmStructureKumoStudy.ts [dataDir]
import fs from 'node:fs';
import path from 'node:path';
import { KUMO_HORIZON, kumoFeatures, KumoFeatures, reachLabel } from '../src/ai/kumoRelational';
import type { ExpBar } from '../src/indicators/expansion';
import draw from '../src/indicators/liquidityDraw.json';
import type { DrawModel } from '../src/indicators/liquidityMap';
import { DEFAULT_SP, runStructurePro, SpParams } from '../src/indicators/tmStructurePro';
import spStudy from '../src/indicators/tmStructureStudy.json';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const MODELS = (draw as unknown as { classes: Record<string, { model: DrawModel }> }).classes;
const TF_PARAMS = (spStudy as unknown as { timeframes: Record<string, { params: SpParams; version: string }> }).timeframes;
const CONTEXT = 200;
const K = 25;
const FILTERS = ['none', 'agree', 'strong', 'base'] as const;
type Filter = (typeof FILTERS)[number];

const STATES = ['taken', 'at-pool', 'between', 'building'] as const;
const vec = (f: KumoFeatures): number[] => [
  Math.min(f.poolUp, 10),
  Math.min(f.poolDn, 10),
  f.strUp,
  f.strDn,
  f.lastSweep,
  f.drawUp,
  ...STATES.map((s) => (f.scanState === s ? 1 : 0)),
  f.scanSide,
  f.mtf1,
  f.mtf3,
  f.mtf12,
  f.mtf48,
  f.mtfAlign,
  f.rsi / 100,
  Math.max(-5, Math.min(5, f.emaDev)),
  f.qfCandleBig ?? 0.5,
];

/** In-context k-NN: P(+1 ATR), P(−1 ATR) and their base rates from the context rows. */
function predict(ctx: Array<{ x: number[]; up: boolean; dn: boolean }>, x: number[]) {
  const d = x.length;
  const mean = new Array<number>(d).fill(0);
  const sd = new Array<number>(d).fill(0);
  for (const r of ctx) for (let k = 0; k < d; k++) mean[k] += r.x[k] / ctx.length;
  for (const r of ctx) for (let k = 0; k < d; k++) sd[k] += (r.x[k] - mean[k]) ** 2 / ctx.length;
  for (let k = 0; k < d; k++) sd[k] = Math.sqrt(sd[k]) || 1;
  const dist = ctx.map((r) => {
    let s = 0;
    for (let k = 0; k < d; k++) s += ((r.x[k] - x[k]) / sd[k]) ** 2;
    return { s, r };
  });
  dist.sort((a, b) => a.s - b.s);
  const nn = dist.slice(0, K);
  return {
    pUp: nn.filter((q) => q.r.up).length / nn.length,
    pDn: nn.filter((q) => q.r.dn).length / nn.length,
    baseUp: ctx.filter((r) => r.up).length / ctx.length,
    baseDn: ctx.filter((r) => r.dn).length / ctx.length,
  };
}

type T = { r: number; g: number; tf: string; cat: string; test: boolean; half: 1 | 2; pass: Record<Filter, boolean>; dirHit?: boolean };
const rows: T[] = [];
let markets = 0;
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { cat: string; tf: string; cost: number; bars: ExpBar[] };
  const bars = j.bars;
  const tp = TF_PARAMS[j.tf];
  if (!bars || bars.length < 1000 || !tp) continue;
  markets++;
  const feats = kumoFeatures(bars, { model: MODELS[j.cat]?.model });
  const atr: number[] = [];
  let a = NaN;
  for (let i = 0; i < bars.length; i++) {
    const p = bars[i - 1];
    const tr = p ? Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - p.c), Math.abs(bars[i].l - p.c)) : bars[i].h - bars[i].l;
    a = Number.isFinite(a) ? a + (tr - a) / 14 : tr;
    atr.push(a);
  }
  const cut = Math.floor(bars.length * 0.7);
  const mid = Math.floor(bars.length * 0.85);
  const cost = (j.cost || 0) * 1.25;
  const sp = runStructurePro(
    bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c })),
    { ...DEFAULT_SP, ...tp.params },
  );
  for (const s of sp.signals) {
    if (!s.result || s.result.open) continue;
    const fx = feats[s.i];
    if (!fx) continue;
    // Context: the latest CONTEXT candles whose 24-candle label was already known at the signal close.
    const ctx: Array<{ x: number[]; up: boolean; dn: boolean }> = [];
    for (let i = s.i - KUMO_HORIZON - 1; i >= 0 && ctx.length < CONTEXT; i--) {
      const fi = feats[i];
      if (!fi) break;
      const up = reachLabel(bars, i, 1, 1, atr[i]);
      const dn = reachLabel(bars, i, -1, 1, atr[i]);
      if (up === undefined || dn === undefined) continue;
      ctx.push({ x: vec(fi), up, dn });
    }
    if (ctx.length < 100) continue;
    const pr = predict(ctx, vec(fx));
    const pDir = s.dir > 0 ? pr.pUp : pr.pDn;
    const pOpp = s.dir > 0 ? pr.pDn : pr.pUp;
    const base = s.dir > 0 ? pr.baseUp : pr.baseDn;
    // Direction skill of the proxy itself: did the side it rates higher get hit first within 24 candles?
    let dirHit: boolean | undefined;
    if (pr.pUp !== pr.pDn) {
      const want = pr.pUp > pr.pDn ? 1 : -1;
      const lvlU = bars[s.i].c + atr[s.i];
      const lvlD = bars[s.i].c - atr[s.i];
      for (let k = s.i + 1; k <= Math.min(bars.length - 1, s.i + KUMO_HORIZON); k++) {
        const hu = bars[k].h >= lvlU;
        const hd = bars[k].l <= lvlD;
        if (hu && hd) break; // same candle: undecided
        if (hu || hd) {
          dirHit = (hu ? 1 : -1) === want;
          break;
        }
      }
    }
    const risk = Math.abs(s.entry - s.sl);
    rows.push({
      r: s.result.r - cost / risk,
      g: s.result.r,
      tf: j.tf,
      cat: j.cat,
      test: s.i >= cut,
      half: s.i < mid ? 1 : 2,
      pass: { none: true, agree: pDir > pOpp, strong: pDir - pOpp >= 0.1, base: pDir >= base + 0.05 },
      dirHit,
    });
  }
  process.stdout.write(`\r${markets} markets, ${rows.length} signals`);
}
console.log();

const st = (ts: T[]) => {
  const n = ts.length;
  if (!n) return { n: 0, win: null as number | null, avgR: null as number | null, t: null as number | null, grossR: null as number | null };
  const m = ts.reduce((s, x) => s + x.r, 0) / n;
  const sd = Math.sqrt(ts.reduce((s, x) => s + (x.r - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, win: +(ts.filter((x) => x.r > 0).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null, grossR: +(ts.reduce((s, x) => s + x.g, 0) / n).toFixed(3) };
};
const out: Record<string, unknown> = {};
console.log(`markets ${markets}`);
for (const tf of ['5m', '15m', '1h', '4h']) {
  const all = rows.filter((x) => x.tf === tf);
  if (!all.length) continue;
  const byF = FILTERS.map((fl) => ({ fl, train: st(all.filter((x) => !x.test && x.pass[fl])), test: st(all.filter((x) => x.test && x.pass[fl])) }));
  const chosen = byF.filter((x) => x.train.n >= 100).sort((a, b) => (b.train.avgR ?? -9) - (a.train.avgR ?? -9))[0];
  const tt = all.filter((x) => x.test && x.pass[chosen.fl]);
  const halves = [st(tt.filter((x) => x.half === 1)), st(tt.filter((x) => x.half === 2))];
  const dh = all.filter((x) => x.test && x.dirHit !== undefined);
  const dirHit = dh.length ? +(dh.filter((x) => x.dirHit).length / dh.length).toFixed(3) : null;
  out[tf] = { version: TF_PARAMS[tf].version, filters: byF, chosen: chosen.fl, test: chosen.test, halves, directionHit: { n: dh.length, rate: dirHit } };
  console.log(`\nTF ${tf} (${TF_PARAMS[tf].version})`);
  for (const x of byF) console.log(`  ${x.fl.padEnd(6)} TRAIN ${JSON.stringify(x.train)} | TEST ${JSON.stringify(x.test)}`);
  console.log(`  chosen on TRAIN: ${chosen.fl} → TEST ${JSON.stringify(chosen.test)} halves ${halves[0].avgR} / ${halves[1].avgR}`);
  console.log(`  Kumo-style direction call right (which of ±1 ATR first): ${dirHit} over ${dh.length} TEST signals (chance ≈ 0.5)`);
}
fs.mkdirSync('research-data/tmStructureKumo', { recursive: true });
fs.writeFileSync('research-data/tmStructureKumo/study.json', JSON.stringify({ generated: new Date().toISOString().slice(0, 10), markets, context: CONTEXT, k: K, byTf: out }, null, 1));
