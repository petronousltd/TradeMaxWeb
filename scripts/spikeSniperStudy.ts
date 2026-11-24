// Spike Sniper walk-forward study on real synthetic history (public market data only; nothing is traded).
// Loads closed 1m candles with the app's own Report loader (src/report/data.ts: Deriv's candle API, Weltrade's chart
// history), caches them under research-data/spikeSniper/, tunes each synthetic group with walkForwardTune() (tune the
// oldest 50 %, validate the next 20 %, test the newest 30 % once) and writes src/indicators/spikeSniperStudy.json.
// Only the test segment is the result; a group with no set passing validation is "no edge".
// Also a memorylessness check: the chance of a spike on the next bar by bars since the last spike. Flat = the spike
// timing has no memory, so no model (levels, neural nets, anomaly scores) can time it from price history.
//   npx esbuild scripts/spikeSniperStudy.ts --bundle --platform=node --format=esm --outfile=<tmp>/study.mjs && node <tmp>/study.mjs [derivDays] [weltradeDays]
import fs from 'node:fs';
import path from 'node:path';
import { ensureWeltradeSpecs } from '../src/feeds/weltrade';
import { loadRange } from '../src/report/data';
import { baseSpikeRate, detectSpikes, familyDirs, runSpikeSniper, segStats, SpikeBar, SpikeGroup, spikeGroup, spikePrep, walkForwardTune } from '../src/indicators/spikeSniper';

const TF = 60_000;
const DAYS = Number(process.argv[2] ?? 30);
const WT_DAYS = Number(process.argv[3] ?? 7);
const COST = 0.1;
const cacheDir = 'research-data/spikeSniper';
fs.mkdirSync(cacheDir, { recursive: true });

const MARKETS: Array<[string, string]> = [
  ['deriv', 'BOOM1000'],
  ['deriv', 'BOOM500'],
  ['deriv', 'CRASH1000'],
  ['deriv', 'CRASH500'],
  ['deriv', 'JD25'],
  ['deriv', 'JD75'],
  ['deriv', 'R_75'],
  ['deriv', '1HZ100V'],
  ['deriv', 'stpRNG'],
  ['weltrade', 'GainX-400'],
  ['weltrade', 'GainX-999'],
  ['weltrade', 'PainX-400'],
  ['weltrade', 'PainX-999'],
  ['weltrade', 'SFX-Vol-60'],
  ['weltrade', 'SwitchX-600'],
  ['weltrade', 'FX-Vol-60'],
  ['weltrade', 'FlipX-1'],
];

async function load(kind: string, sym: string): Promise<SpikeBar[]> {
  const days = kind === 'deriv' ? DAYS : WT_DAYS;
  const f = path.join(cacheDir, `${kind}_${sym}_1m_${days}d.json`);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')) as SpikeBar[];
  const to = Math.floor(Date.now() / TF) * TF;
  const r = await loadRange(kind, sym, TF, to - days * 86_400_000, to, new AbortController().signal);
  const out = r.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  if (out.length) fs.writeFileSync(f, JSON.stringify(out));
  return out;
}

/** Spike chance on the next bar by bars since the last spike (buckets), default detector settings. */
function hazard(series: SpikeBar[][], fam: SpikeGroup['family']): Array<{ since: string; bars: number; pct: number }> {
  const edges = [1, 5, 10, 20, 40, 80, 160, Infinity];
  const hit = new Array(edges.length).fill(0);
  const tot = new Array(edges.length).fill(0);
  for (const b of series) {
    const sp = detectSpikes(b, { measure: 'atr', spikeK: 5 }, fam, spikePrep(b, 120));
    const at = new Set(sp.map((s) => s.i));
    let last = -1;
    for (let i = 0; i + 1 < b.length; i++) {
      if (at.has(i)) last = i;
      if (last < 0) continue;
      const since = i - last;
      const k = edges.findIndex((e) => since < e);
      tot[k]++;
      if (at.has(i + 1)) hit[k]++;
    }
  }
  return edges.map((e, k) => ({ since: `${k ? edges[k - 1] : 0}–${Number.isFinite(e) ? e - 1 : '∞'}`, bars: tot[k], pct: tot[k] ? (100 * hit[k]) / tot[k] : 0 }));
}

// Weltrade SyntX codes resolve only once its symbol list is known (else FX-Vol-60 would be read as a forex code).
await ensureWeltradeSpecs();

const groups = new Map<string, { g: SpikeGroup; syms: string[]; series: SpikeBar[][] }>();
for (const [kind, sym] of MARKETS) {
  const g = spikeGroup(sym);
  if (!g) continue;
  try {
    const b = await load(kind, sym);
    console.log(`${kind} ${sym}: ${b.length} bars${b.length ? ` ${new Date(b[0].t).toISOString().slice(0, 16)} → ${new Date(b[b.length - 1].t).toISOString().slice(0, 16)}` : ''}`);
    if (b.length < 3000) continue;
    const e = groups.get(g.key) ?? { g, syms: [], series: [] };
    e.syms.push(sym);
    e.series.push(b);
    groups.set(g.key, e);
  } catch (err) {
    console.log(`${kind} ${sym}: failed (${String((err as Error).message ?? err).slice(0, 100)})`);
  }
}

const out: Record<string, unknown> = {};
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '–');
for (const [key, { g, syms, series }] of groups) {
  const t0 = Date.now();
  const res = walkForwardTune(series, g.family, { costScale: COST, rounds: 3, perRound: 12 });
  // The chosen set on the test part without costs, for reference.
  const tr = [];
  const base: number[] = [];
  for (const b of series) {
    const r = runSpikeSniper(b, res.params, g.family);
    const a = Math.floor(b.length * 0.7);
    tr.push(...r.trades.filter((t) => t.iFill >= a && t.iExit !== undefined && (t.status === 'win' || t.status === 'loss' || t.status === 'timeout')));
    base.push(baseSpikeRate(r.spikes, b.length, res.params.maxHold, familyDirs(g.family), a, b.length));
  }
  const gross = segStats(tr, 0, base.reduce((x, y) => x + y, 0) / Math.max(1, base.length));
  const hz = hazard(series, g.family);
  out[key] = { label: g.label, symbols: syms, bars: series.reduce((a, s) => a + s.length, 0), ...res, testGross: gross, hazard: hz };
  const T = res.test;
  console.log(
    `\n${g.label} [${syms.join(', ')}] ${((Date.now() - t0) / 1000).toFixed(0)} s\n  verdict ${res.verdict} · passed validation ${res.passed} · top-down kept ${res.topDownKept} · HTF swings kept ${res.htfKept} (entry ${res.params.htfEntry}, exit ${res.params.htfExit}) · ${res.tried} checked\n` +
      `  TEST (unseen): ${T.trades} trades · win ${f2(T.winRate)} % [${f2(T.winLo)}–${f2(T.winHi)}] · ${f2(T.avgR)} R/trade net · t ${f2(T.t)} · PF ${f2(T.pf)} · spike-hit ${f2(T.predHit)} % vs base ${f2(T.baseHit)} %\n` +
      `  test gross ${f2(gross.avgR)} R/trade · validate ${res.validate.trades} tr ${f2(res.validate.avgR)} R · tune ${res.tune.trades} tr ${f2(res.tune.avgR)} R\n` +
      `  spike next bar by bars since the last: ${hz.map((h) => `${h.since}: ${f2(h.pct)} %`).join(' · ')}\n  ${res.note}`,
  );
}
fs.writeFileSync('src/indicators/spikeSniperStudy.json', JSON.stringify({ generated: new Date().toISOString(), tf: TF, costScale: COST, groups: out }, null, 2) + '\n');
console.log('\nwrote src/indicators/spikeSniperStudy.json');
process.exit(0);
