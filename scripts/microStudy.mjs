// Microprice / book-pressure study on a live recording (scripts/microRecord.mjs): does the top of the book predict
// the next mid-price move? For every book snapshot: microprice offset ((micro − mid) / half-spread, micro =
// (bid·askSize + ask·bidSize) / (bidSize + askSize)), top-1 and top-5 size imbalance. Reported per horizon: rank
// correlation (IC) with the mid change, how often the sign is right when the signal is strong and the mid moves,
// and the average move in bp in the signal's direction (vs a taker's ~8–11 bp round trip).
//   node scripts/microStudy.mjs [SYMBOL=btcusdt]
import fs from 'node:fs';
import path from 'node:path';

const sym = (process.argv[2] ?? 'btcusdt').toLowerCase();
const lines = fs.readFileSync(path.resolve(`research-data/micro/${sym}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const books = lines.filter((x) => x.k === 'b' && x.bp > 0 && x.ap > x.bp).sort((a, b) => a.t - b.t);
console.log(`${sym}: ${books.length} book snapshots over ${((books.at(-1).t - books[0].t) / 60000).toFixed(1)} min, ${lines.filter((x) => x.k === 't').length} trades`);

const mid = (b) => (b.bp + b.ap) / 2;
const feats = {
  'Microprice offset (÷ half-spread)': (b) => ((b.bp * b.as + b.ap * b.bs) / (b.bs + b.as) - mid(b)) / ((b.ap - b.bp) / 2),
  'Top-1 imbalance': (b) => (b.bs - b.as) / (b.bs + b.as),
  'Top-5 imbalance': (b) => (b.bd5 - b.ad5) / (b.bd5 + b.ad5),
};

function spearman(x, y) {
  const n = x.length;
  const rank = (v) => {
    const idx = v.map((a, i) => [a, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(n);
    for (let k = 0; k < n; ) {
      let j = k;
      while (j + 1 < n && idx[j + 1][0] === idx[k][0]) j++;
      for (let m = k; m <= j; m++) r[idx[m][1]] = (k + j) / 2;
      k = j + 1;
    }
    return r;
  };
  const rx = rank(x);
  const ry = rank(y);
  const mx = (n - 1) / 2;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (rx[i] - mx) * (ry[i] - mx);
    sxx += (rx[i] - mx) ** 2;
    syy += (ry[i] - mx) ** 2;
  }
  return sxy / Math.sqrt(sxx * syy);
}

const avgSpreadBp = books.reduce((a, b) => a + ((b.ap - b.bp) / mid(b)) * 1e4, 0) / books.length;
console.log(`average spread ${avgSpreadBp.toFixed(3)} bp\n`);
for (const hMs of [1000, 5000, 10000]) {
  console.log(`Horizon ${hMs / 1000} s:`);
  // Future mid at t + h (first snapshot at or after it).
  const fut = new Array(books.length).fill(NaN);
  let j = 0;
  for (let i = 0; i < books.length; i++) {
    while (j < books.length && books[j].t < books[i].t + hMs) j++;
    if (j < books.length) fut[i] = (mid(books[j]) / mid(books[i]) - 1) * 1e4;
  }
  for (const [name, f] of Object.entries(feats)) {
    const xs = [];
    const ys = [];
    for (let i = 0; i < books.length; i += 1) if (Number.isFinite(fut[i])) {
      xs.push(f(books[i]));
      ys.push(fut[i]);
    }
    const ic = spearman(xs, ys);
    // Strong signal: top 20 % of |x|; count only when the mid actually moved.
    const sorted = xs.map(Math.abs).sort((a, b) => a - b);
    const thr = sorted[Math.floor(sorted.length * 0.8)];
    let n = 0;
    let ok = 0;
    let bp = 0;
    for (let i = 0; i < xs.length; i++) {
      if (Math.abs(xs[i]) < thr || ys[i] === 0) continue;
      n++;
      if (Math.sign(xs[i]) === Math.sign(ys[i])) ok++;
      bp += Math.sign(xs[i]) * ys[i];
    }
    console.log(`  ${name.padEnd(34)} IC ${ic.toFixed(3).padStart(6)} · strong signals ${n}: right ${((ok / Math.max(1, n)) * 100).toFixed(1)}% · avg ${(bp / Math.max(1, n)).toFixed(3)} bp`);
  }
}
