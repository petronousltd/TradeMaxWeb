// MSNR study: do the MSNR Levels signals (src/indicators/msnr.ts) make money after costs, out of sample?
// Pre-registered, app defaults only (no parameter search). Every study market (research-data/quantStudy/data; 5m–4h).
// Entries: every MSNR signal — rejection at A / V / QML / RBS / SBR / OCL / CE, RBS / SBR retest, trendline 3rd touch,
// and trendline BREAK traded as a breakout — at the signal candle's close. Stop beyond that candle's wick + 0.1 ATR;
// target 2R; else exit at the close 48 bars later; one position at a time per level type per market. Each market's
// round-trip cost × 1.25 charged in R. Reported per timeframe and level type on the OLDER 70 % (TRAIN) and the NEWEST
// 30 % (TEST) of each market.
//   npx vite-node scripts/msnrStudy.ts [dataDir]
// Writes research-data/msnrStudy.json.
import fs from 'node:fs';
import path from 'node:path';
import { MSNR_DEFAULTS, MsnrBar, runMsnr } from '../src/indicators/msnr';

const dataDir = process.argv[2] ?? 'research-data/quantStudy/data';
const TFS = ['5m', '15m', '1h', '4h'];
type T = { r: number; key: string; tf: string; test: boolean };
const trades: T[] = [];
let files = 0;
const t0 = Date.now();
for (const f of fs.readdirSync(dataDir).filter((x) => x.endsWith('.json'))) {
  const j = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')) as { tf: string; cost: number; bars: MsnrBar[] };
  if (!j.bars || j.bars.length < 1000 || !TFS.includes(j.tf)) continue;
  files++;
  const b: MsnrBar[] = j.bars.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c }));
  const n = b.length;
  const cut = Math.floor(n * 0.7);
  const cost = (j.cost || 0) * 1.25;
  const res = runMsnr(b, { ...MSNR_DEFAULTS, lookback: n });
  // Signals by key (level type; trendline 3rd touch and break separately), in time order.
  const byKey = new Map<string, Array<{ i: number; dir: 1 | -1 }>>();
  for (const L of res.levels)
    for (const s of L.signals) {
      const key = L.type === 'TL' ? (s.kind === 'break' ? 'TL break' : 'TL 3rd touch') : L.type;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key)!.push({ i: s.i, dir: s.dir });
    }
  for (const [key, sigs] of byKey) {
    sigs.sort((x, y) => x.i - y.i);
    let freeAt = -1;
    for (const s of sigs) {
      if (s.i <= freeAt || s.i >= n - 1) continue;
      const a = res.atr[s.i];
      if (!(a > 0)) continue;
      const d = s.dir;
      const entry = b[s.i].c;
      const stop = d === 1 ? b[s.i].l - 0.1 * a : b[s.i].h + 0.1 * a;
      const risk = (entry - stop) * d;
      if (!(risk > 0)) continue;
      const tgt = entry + d * 2 * risk;
      let r: number | undefined;
      let k = s.i + 1;
      for (; k < Math.min(n, s.i + 49); k++) {
        const x = b[k];
        if (d === 1 ? x.l <= stop : x.h >= stop) {
          const px = d === 1 ? Math.min(x.o, stop) : Math.max(x.o, stop);
          r = ((px - entry) * d) / risk;
          break;
        }
        if (d === 1 ? x.h >= tgt : x.l <= tgt) {
          r = 2;
          break;
        }
      }
      if (r === undefined) {
        if (s.i + 48 > n - 1) continue; // still open at the end
        k = s.i + 48;
        r = ((b[k].c - entry) * d) / risk;
      }
      trades.push({ r: r - cost / risk, key, tf: j.tf, test: s.i >= cut });
      freeAt = k;
    }
  }
  process.stdout.write(`\r${files} files · ${Math.round((Date.now() - t0) / 1000)}s   `);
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
const keys = [...new Set(trades.map((t) => t.key))].sort();
const out: Record<string, unknown> = { files, keys, timeframes: {} };
for (const tf of TFS) {
  console.log(`\nTF ${tf}`);
  const rows: Record<string, unknown> = {};
  for (const key of [...keys, 'ALL']) {
    const ts = trades.filter((t) => t.tf === tf && (key === 'ALL' || t.key === key));
    const tr = st(ts.filter((t) => !t.test));
    const te = st(ts.filter((t) => t.test));
    rows[key] = { train: tr, test: te };
    console.log(`  ${key.padEnd(13)} TRAIN n=${String(tr.n).padStart(5)} avgR=${String(tr.avgR).padStart(7)} | TEST n=${String(te.n).padStart(5)} avgR=${String(te.avgR).padStart(7)} t=${String(te.t).padStart(5)} win=${te.win} pf=${te.pf}`);
  }
  (out.timeframes as Record<string, unknown>)[tf] = rows;
}
fs.writeFileSync('research-data/msnrStudy.json', JSON.stringify(out, null, 1));
console.log(`\nwritten research-data/msnrStudy.json · ${files} files · ${trades.length} trades · ${Math.round((Date.now() - t0) / 1000)}s`);
