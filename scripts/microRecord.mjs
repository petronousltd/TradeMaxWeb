// Records Binance USD-M top-of-book (best 5 levels, 100 ms) and trades for a while, for the microprice / book-pressure
// study (scripts/microStudy.mjs). Public streams only. Lines: {t,k:'b',bp,bs,ap,as,bd5,ad5} and {t,k:'t',p,q,s}.
//   node scripts/microRecord.mjs [SYMBOL=btcusdt] [minutes=10]
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { Agent } = createRequire(import.meta.url)('undici');
// Some networks' DNS answers "not found" for exchange domains: fall back to DNS-over-HTTPS (Cloudflare by IP).
function lookup(host, opts, cb) {
  dns.lookup(host, opts, (err, address, family) => {
    if (!err) return cb(null, address, family);
    fetch(`https://1.1.1.1/dns-query?name=${encodeURIComponent(host)}&type=A`, { headers: { accept: 'application/dns-json' } })
      .then((r) => r.json())
      .then((j) => {
        const ips = (j.Answer ?? []).filter((x) => x.type === 1).map((x) => x.data);
        if (!ips.length) return cb(err);
        if (opts.all) cb(null, ips.map((a) => ({ address: a, family: 4 })));
        else cb(null, ips[0], 4);
      }, () => cb(err));
  });
}
const dispatcher = new Agent({ connect: { lookup } });

const sym = (process.argv[2] ?? 'btcusdt').toLowerCase();
const minutes = Number(process.argv[3] ?? 10);
const dir = path.resolve('research-data/micro');
fs.mkdirSync(dir, { recursive: true });
const out = fs.createWriteStream(path.join(dir, `${sym}.jsonl`));
let books = 0;
let trades = 0;
// Binance serves trades on /market and order books on /public.
const onMessage = (e) => {
  const m = JSON.parse(e.data);
  const d = m.data;
  if (m.stream.endsWith('@aggTrade')) {
    trades++;
    out.write(JSON.stringify({ t: d.T, k: 't', p: +d.p, q: +d.q, s: d.m ? -1 : 1 }) + '\n');
  } else {
    books++;
    const sum = (rows) => rows.reduce((acc, r) => acc + +r[1], 0);
    out.write(JSON.stringify({ t: d.T ?? d.E, k: 'b', bp: +d.b[0][0], bs: +d.b[0][1], ap: +d.a[0][0], as: +d.a[0][1], bd5: sum(d.b), ad5: sum(d.a) }) + '\n');
  }
};
const ws = new WebSocket(`wss://fstream.binance.com/public/stream?streams=${sym}@depth5@100ms`, { dispatcher });
const wt = new WebSocket(`wss://fstream.binance.com/market/stream?streams=${sym}@aggTrade`, { dispatcher });
ws.onmessage = onMessage;
wt.onmessage = onMessage;
ws.onerror = wt.onerror = (e) => console.log('socket error', e.message ?? '');
setInterval(() => console.log(`${books} books, ${trades} trades`), 60_000);
setTimeout(() => {
  ws.close();
  wt.close();
  out.end(() => {
    console.log(`done: ${books} books, ${trades} trades`);
    process.exit(0);
  });
}, minutes * 60_000);
