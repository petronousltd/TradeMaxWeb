// Cross-exchange lead-lag on real trades: Binance USD-M aggTrades vs Bybit linear public trades for the same days
// (both free daily archives, millisecond timestamps). Both are put on a 100 ms clock (last trade price, carried
// forward); the study reports
//  1. cross-correlation of 100 ms returns at lags −2 s … +2 s (who moves first, by how much),
//  2. a catch-up signal: the leader moved ≥ k bp over the last second while the follower moved under half of that →
//     does the follower move the same way over the next 1 / 2 / 5 s, how often, and by how many bp (vs a taker's
//     round-trip cost of ~8–11 bp)?
//   npx vite-node scripts/leadLagStudy.ts [SYMBOL=BTCUSDT] [days=2] [k_bp=5]
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import dns from 'node:dns';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Agent } = require('undici');

// Some networks' DNS answers "not found" for exchange domains: fall back to DNS-over-HTTPS (Cloudflare by IP,
// so the fallback itself needs no DNS). Connections still go directly to the archive host.
function lookup(host: string, opts: dns.LookupOptions, cb: (e: Error | null, a?: string | dns.LookupAddress[], f?: number) => void): void {
  dns.lookup(host, opts, (err, address, family) => {
    if (!err) return cb(null, address as string, family);
    fetch(`https://1.1.1.1/dns-query?name=${encodeURIComponent(host)}&type=A`, { headers: { accept: 'application/dns-json' } })
      .then((r) => r.json() as Promise<{ Answer?: Array<{ type: number; data: string }> }>)
      .then((j) => {
        const ips = (j.Answer ?? []).filter((x) => x.type === 1).map((x) => x.data);
        if (!ips.length) return cb(err);
        if (opts.all) cb(null, ips.map((address) => ({ address, family: 4 })));
        else cb(null, ips[0], 4);
      }, () => cb(err));
  });
}
const dispatcher = new Agent({ connect: { lookup } });
const { zipEntryStream, parseLine, archiveDates } = require('../electron/tradeArchive.cjs');

const sym = process.argv[2] ?? 'BTCUSDT';
const days = Number(process.argv[3] ?? 2);
const kBp = Number(process.argv[4] ?? 5);
const STEP = 100;
const cache = path.resolve('research-data/leadlag');
fs.mkdirSync(cache, { recursive: true });

async function download(url: string, file: string): Promise<string | undefined> {
  if (fs.existsSync(file)) return file;
  const r = await fetch(url, { dispatcher } as RequestInit);
  if (!r.ok) return undefined;
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  return file;
}

/** Last price per 100 ms step for one venue-day, carried forward. */
async function grid(venue: 'binance' | 'bybit', date: string, t0: number): Promise<Float64Array | undefined> {
  const url = venue === 'binance' ? `https://data.binance.vision/data/futures/um/daily/aggTrades/${sym}/${sym}-aggTrades-${date}.zip` : `https://public.bybit.com/trading/${sym}/${sym}${date}.csv.gz`;
  const f = await download(url, path.join(cache, `${venue}-${sym}-${date}${venue === 'binance' ? '.zip' : '.csv.gz'}`));
  if (!f) return undefined;
  const n = 86_400_000 / STEP;
  const px = new Float64Array(n).fill(NaN);
  const input = venue === 'binance' ? zipEntryStream(fs.readFileSync(f)) : fs.createReadStream(f).pipe(zlib.createGunzip());
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    const t = parseLine(venue, line) as [number, number, number, number] | undefined;
    if (!t) continue;
    const k = Math.floor((t[0] - t0) / STEP);
    if (k >= 0 && k < n) px[k] = t[1];
  }
  let last = NaN;
  for (let k = 0; k < n; k++) {
    if (px[k] === px[k]) last = px[k];
    else px[k] = last;
  }
  return px;
}

(async () => {
  const xc = new Map<number, { sxy: number; sxx: number; syy: number }>();
  const LAGS = Array.from({ length: 41 }, (_, i) => i - 20); // −2 s … +2 s
  const sig: Record<string, { n: number; same: number; bp: number[] }> = {};
  for (const date of archiveDates(days + 1) as string[]) {
    const t0 = Date.parse(`${date}T00:00:00Z`);
    const [a, b] = await Promise.all([grid('binance', date, t0), grid('bybit', date, t0)]);
    if (!a || !b) {
      console.log(`${date}: archive missing — skipped`);
      continue;
    }
    const n = a.length;
    const ra = new Float64Array(n);
    const rb = new Float64Array(n);
    for (let k = 1; k < n; k++) {
      ra[k] = a[k] > 0 && a[k - 1] > 0 ? Math.log(a[k] / a[k - 1]) : 0;
      rb[k] = b[k] > 0 && b[k - 1] > 0 ? Math.log(b[k] / b[k - 1]) : 0;
    }
    // Cross-correlation: lag L > 0 means Binance's return at k vs Bybit's at k + L (Binance first).
    for (const L of LAGS) {
      const e = xc.get(L) ?? { sxy: 0, sxx: 0, syy: 0 };
      for (let k = 21; k < n - 21; k++) {
        e.sxy += ra[k] * rb[k + L];
        e.sxx += ra[k] * ra[k];
        e.syy += rb[k + L] * rb[k + L];
      }
      xc.set(L, e);
    }
    // Catch-up signal both ways (each venue as leader).
    for (const [leadName, lead, fol] of [['Binance leads', a, b], ['Bybit leads', b, a]] as const) {
      for (const h of [10, 20, 50]) {
        const key = `${leadName} · next ${h / 10}s`;
        const s = (sig[key] ??= { n: 0, same: 0, bp: [] });
        for (let k = 10; k < n - h; k += 1) {
          const lm = (lead[k] / lead[k - 10] - 1) * 1e4;
          const fm = (fol[k] / fol[k - 10] - 1) * 1e4;
          if (!(Math.abs(lm) >= kBp) || Math.abs(fm) >= Math.abs(lm) / 2) continue;
          const next = (fol[k + h] / fol[k] - 1) * 1e4;
          s.n++;
          if (Math.sign(next) === Math.sign(lm)) s.same++;
          s.bp.push(Math.sign(lm) * next);
          k += h; // no overlapping signals
        }
      }
    }
    console.log(`${date}: done`);
  }
  console.log(`\nCross-correlation of 100 ms returns, ${sym} (lag > 0 = Binance moves first):`);
  let best = { L: 0, c: -1 };
  for (const L of LAGS) {
    const e = xc.get(L)!;
    const c = e.sxy / Math.sqrt(e.sxx * e.syy);
    if (c > best.c) best = { L, c };
    if (L % 2 === 0) console.log(`  ${(L * STEP).toString().padStart(6)} ms  ${c.toFixed(4)}`);
  }
  console.log(`  peak at ${best.L * STEP} ms (${best.L > 0 ? 'Binance leads' : best.L < 0 ? 'Bybit leads' : 'simultaneous'}), r = ${best.c.toFixed(3)}`);
  console.log(`\nCatch-up signal: leader moved ≥ ${kBp} bp in 1 s, follower < half of that:`);
  for (const [k, s] of Object.entries(sig)) {
    const avg = s.bp.reduce((x, y) => x + y, 0) / Math.max(1, s.bp.length);
    console.log(`  ${k.padEnd(24)} ${s.n} signals · follower moved the leader's way ${((s.same / Math.max(1, s.n)) * 100).toFixed(1)}% · avg ${avg.toFixed(2)} bp`);
  }
  process.exit(0);
})();
