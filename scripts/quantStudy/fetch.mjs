// Quant study, step 1: download real candle history per category from free public sources (no keys) and save one
// JSON file per market + timeframe: { cat, venue, symbol, label, tf, tfMs, tick, cost, source, bars:[{t,o,h,l,c,v,delta?}] }.
//   Forex   — Kraken spot FX candles (last 720 per timeframe) + Deriv forex candles (5000; quote data, no volume)
//   Crypto  — Binance USD-M candles with taker-buy volume → real delta (2 × takerBuy − volume)
//   Gold    — Hyperliquid xyz:GOLD, Binance PAXGUSDT, Deriv frxXAUUSD
//   Stocks  — Hyperliquid xyz equities (real trades)
//   Indices — Hyperliquid xyz:XYZ100 / SP500 / JP225 + Deriv OTC stock indices
//   Synthetic — Deriv synthetic indices (Volatility, Boom / Crash, Jump, Step, Daily bull / bear)
//   Commodities & metals — Deriv silver / platinum / palladium + Hyperliquid xyz metals, energy and grains
// `cost` = round-trip trading cost in price units at the last price (spread + fees), subtracted in the backtest.
// Usage: node scripts/quantStudy/fetch.mjs <outDir> [venueOrCategoryRegex]   (e.g. "^deriv$" or "^synthetic$")
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ccxt = require('ccxt');
const OUT = process.argv[2];
const ONLY = process.argv[3] ? new RegExp(process.argv[3]) : undefined;
/** The desktop app's Kraken FX candle archive (grows every 6 h while TradeMax runs). */
const FX_ARCHIVE = process.env.FX_ARCHIVE ?? path.join(process.env.APPDATA ?? '', 'TradeMax', 'fx-archive');
if (!OUT) throw new Error('usage: fetch.mjs <outDir>');
fs.mkdirSync(OUT, { recursive: true });

const TFS = { '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000 };
const N = 5000;
const pow10 = (x) => 10 ** Math.floor(Math.log10(x));
const save = (meta, bars) => {
  bars = bars.filter((b) => b.h >= b.l && b.c > 0).sort((a, b) => a.t - b.t);
  const f = path.join(OUT, `${meta.cat}__${meta.venue}__${meta.symbol.replace(/[^\w]/g, '_')}__${meta.tf}.json`);
  fs.writeFileSync(f, JSON.stringify({ ...meta, bars }));
  console.log(meta.cat.padEnd(7), meta.venue.padEnd(11), meta.symbol.padEnd(12), meta.tf.padEnd(4), bars.length, 'bars', bars.length ? new Date(bars[0].t).toISOString().slice(0, 10) : '');
};
const pct = (bars, f) => (bars.length ? bars[bars.length - 1].c * f : 0);

// ── Deriv candles over Deriv's public gateway (the same endpoint the app uses); it returns ~700 per request, so
//    the history is paged backwards with `end` on one socket ──
function derivCandles(symbol, gran, count) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://api.derivws.com/trading/v1/options/ws/public');
    const out = new Map();
    let pages = 0;
    const t = setTimeout(() => (ws.close(), out.size ? done() : reject(new Error('deriv timeout'))), 90_000);
    const ask = (end) => ws.send(JSON.stringify({ ticks_history: symbol, style: 'candles', granularity: gran, count: 5000, end, adjust_start_time: 1 }));
    const done = () => resolve([...out.values()].sort((a, b) => a.t - b.t).slice(-count));
    ws.onopen = () => ask('latest');
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.error) return clearTimeout(t), ws.close(), out.size ? done() : reject(new Error(m.error.message));
      const rows = m.candles || [];
      const before = out.size;
      for (const k of rows) out.set(k.epoch, { t: k.epoch * 1000, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: 0 });
      if (out.size >= count || out.size === before || ++pages >= 12 || !rows.length) return clearTimeout(t), ws.close(), done();
      ask(rows[0].epoch - 1);
    };
    ws.onerror = () => (clearTimeout(t), out.size ? done() : reject(new Error('deriv socket error')));
  });
}

// ── Binance USD-M klines with taker-buy volume (paged backwards) ──
async function binance(symbol, tfMs, tf) {
  const out = [];
  let end = Date.now();
  while (out.length < N) {
    const r = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${tf}&limit=1500&endTime=${end}`);
    if (!r.ok) throw new Error(`binance ${symbol} HTTP ${r.status}`);
    const rows = await r.json();
    if (!rows.length) break;
    for (const k of rows) {
      const v = +k[5];
      out.push({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v, delta: 2 * +k[9] - v });
    }
    end = rows[0][0] - 1;
    if (rows.length < 1500) break;
  }
  const seen = new Set();
  return out.filter((b) => !seen.has(b.t) && seen.add(b.t)).sort((a, b) => a.t - b.t).slice(-N);
}

// ── Hyperliquid candleSnapshot (≤ 5000 most recent) ──
async function hyper(coin, tfMs, tf, attempt = 0) {
  const r = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: tf, startTime: Date.now() - N * tfMs, endTime: Date.now() } }),
  });
  if (r.status === 429 && attempt < 6) {
    // Rate limited: back off and retry.
    await new Promise((res) => setTimeout(res, 2000 * 2 ** attempt));
    return hyper(coin, tfMs, tf, attempt + 1);
  }
  if (!r.ok) throw new Error(`hyperliquid ${coin} HTTP ${r.status}`);
  return (await r.json()).map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v }));
}

const jobs = [];
const job = (meta, get) =>
  (!ONLY || ONLY.test(meta.venue) || ONLY.test(meta.cat)) &&
  jobs.push(async () => {
    for (const [tf, tfMs] of Object.entries(TFS)) {
      try {
        const bars = await get(tfMs, tf);
        const cost = typeof meta.cost === 'function' ? meta.cost(bars) : meta.cost;
        const tick = meta.tick ?? pow10(bars[bars.length - 1].c * 1e-5);
        save({ cat: meta.cat, venue: meta.venue, symbol: meta.symbol, label: meta.label, tf, tfMs, tick, cost, source: meta.source }, bars);
      } catch (e) {
        console.log('FAIL', meta.cat, meta.venue, meta.symbol, tf, e.message);
      }
    }
  });

// Forex: Kraken (real trades venue, 720 bars) + Deriv (long history)
const FX = ['EUR/USD', 'GBP/USD', 'USD/JPY', 'USD/CHF', 'USD/CAD', 'AUD/USD', 'EUR/GBP', 'EUR/JPY', 'EUR/CHF', 'EUR/CAD', 'EUR/AUD', 'AUD/JPY'];
const kraken = new ccxt.kraken({ enableRateLimit: true });
for (const p of FX) {
  const pip = p.endsWith('JPY') ? 0.01 : 0.0001;
  job({ cat: 'forex', venue: 'cx-kraken', symbol: p, label: `${p} (Kraken)`, tick: pip / 10, cost: pip, source: 'Kraken spot candles + TradeMax FX archive' }, async (tfMs, tf) => {
    // Kraken serves 720 candles; the desktop app's FX archive (userData/fx-archive; FX_ARCHIVE overrides) holds older ones.
    const rows = new Map();
    try {
      for (const r of JSON.parse(fs.readFileSync(path.join(FX_ARCHIVE, `${p.replace('/', '')}_${tf}.json`), 'utf8')).rows) rows.set(r[0], r);
    } catch {
      /* no archive yet */
    }
    for (const r of await kraken.fetchOHLCV(p, tf, undefined, 720)) rows.set(r[0], r);
    return [...rows.values()].map((k) => ({ t: k[0], o: k[1], h: k[2], l: k[3], c: k[4], v: k[5] }));
  });
  const d = `frx${p.replace('/', '')}`;
  job({ cat: 'forex', venue: 'deriv', symbol: d, label: `${p} (Deriv)`, tick: pip / 10, cost: pip, source: 'Deriv forex candles' }, (tfMs) => derivCandles(d, tfMs / 1000, N));
}
// Crypto: Binance USD-M with real delta
for (const s of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT'])
  job({ cat: 'crypto', venue: 'binance', symbol: s, label: s, cost: (b) => pct(b, 0.0008), source: 'Binance USD-M candles + taker volume' }, (tfMs, tf) => binance(s, tfMs, tf));
// Gold
job({ cat: 'gold', venue: 'hyperliquid', symbol: 'xyz:GOLD', label: 'Gold (Hyperliquid)', cost: (b) => pct(b, 0.001), source: 'Hyperliquid xyz candles' }, (tfMs, tf) => hyper('xyz:GOLD', tfMs, tf));
job({ cat: 'gold', venue: 'binance', symbol: 'PAXGUSDT', label: 'PAXG gold (Binance)', cost: (b) => pct(b, 0.0008), source: 'Binance USD-M candles + taker volume' }, (tfMs, tf) => binance('PAXGUSDT', tfMs, tf));
job({ cat: 'gold', venue: 'deriv', symbol: 'frxXAUUSD', label: 'Gold spot (Deriv)', cost: (b) => pct(b, 0.0004), source: 'Deriv candles' }, (tfMs) => derivCandles('frxXAUUSD', tfMs / 1000, N));
// Stocks (Hyperliquid xyz equities)
for (const s of ['NVDA', 'GOOGL', 'MU', 'INTC', 'TSLA', 'AAPL', 'MSFT', 'AMZN', 'META', 'AMD'])
  job({ cat: 'stocks', venue: 'hyperliquid', symbol: `xyz:${s}`, label: `${s} (Hyperliquid)`, cost: (b) => pct(b, 0.001), source: 'Hyperliquid xyz candles' }, (tfMs, tf) => hyper(`xyz:${s}`, tfMs, tf));
// Indices
for (const [s, l] of [['XYZ100', 'Nasdaq-100'], ['SP500', 'S&P 500'], ['JP225', 'Nikkei 225']])
  job({ cat: 'indices', venue: 'hyperliquid', symbol: `xyz:${s}`, label: `${l} (Hyperliquid)`, cost: (b) => pct(b, 0.001), source: 'Hyperliquid xyz candles' }, (tfMs, tf) => hyper(`xyz:${s}`, tfMs, tf));
for (const [s, l] of [['OTC_NDX', 'US Tech 100'], ['OTC_SPC', 'US 500'], ['OTC_DJI', 'Wall Street 30'], ['OTC_GDAXI', 'Germany 40'], ['OTC_FTSE', 'UK 100'], ['OTC_N225', 'Japan 225']])
  job({ cat: 'indices', venue: 'deriv', symbol: s, label: `${l} (Deriv)`, cost: (b) => pct(b, 0.0004), source: 'Deriv candles' }, (tfMs) => derivCandles(s, tfMs / 1000, N));
// Synthetic indices (Deriv)
for (const [s, l] of [
  ['R_10', 'Volatility 10'], ['R_25', 'Volatility 25'], ['R_50', 'Volatility 50'], ['R_75', 'Volatility 75'], ['R_100', 'Volatility 100'],
  ['1HZ10V', 'Volatility 10 (1s)'], ['1HZ25V', 'Volatility 25 (1s)'], ['1HZ50V', 'Volatility 50 (1s)'], ['1HZ75V', 'Volatility 75 (1s)'], ['1HZ100V', 'Volatility 100 (1s)'],
  ['BOOM500', 'Boom 500'], ['BOOM1000', 'Boom 1000'], ['CRASH500', 'Crash 500'], ['CRASH1000', 'Crash 1000'],
  ['JD10', 'Jump 10'], ['JD50', 'Jump 50'], ['JD100', 'Jump 100'], ['stpRNG', 'Step Index'], ['RDBULL', 'Bull Market'], ['RDBEAR', 'Bear Market'],
])
  job({ cat: 'synthetic', venue: 'deriv', symbol: s, label: l, cost: (b) => pct(b, 0.0003), source: 'Deriv synthetic-index candles' }, (tfMs) => derivCandles(s, tfMs / 1000, N));
// Commodities & metals (gold has its own class)
for (const [s, l] of [['frxXAGUSD', 'Silver (Deriv)'], ['frxXPTUSD', 'Platinum (Deriv)'], ['frxXPDUSD', 'Palladium (Deriv)']])
  job({ cat: 'commodities', venue: 'deriv', symbol: s, label: l, cost: (b) => pct(b, 0.0006), source: 'Deriv candles' }, (tfMs) => derivCandles(s, tfMs / 1000, N));
for (const [s, l] of [['SILVER', 'Silver'], ['PLATINUM', 'Platinum'], ['PALLADIUM', 'Palladium'], ['COPPER', 'Copper'], ['ALUMINIUM', 'Aluminium'], ['CL', 'WTI crude'], ['BRENTOIL', 'Brent crude'], ['NATGAS', 'Natural gas'], ['CORN', 'Corn'], ['WHEAT', 'Wheat'], ['URANIUM', 'Uranium']])
  job({ cat: 'commodities', venue: 'hyperliquid', symbol: `xyz:${s}`, label: `${l} (Hyperliquid)`, cost: (b) => pct(b, 0.001), source: 'Hyperliquid xyz candles' }, (tfMs, tf) => hyper(`xyz:${s}`, tfMs, tf));

let next = 0;
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (next < jobs.length) await jobs[next++]();
  }),
);
console.log('done');
process.exit(0);
