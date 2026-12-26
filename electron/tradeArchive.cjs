// Free historical trade archives (every trade with its aggressor side) → exact footprint bars for backtests.
//   Binance Data Vision  https://data.binance.vision/data/futures/um/daily/aggTrades/<SYM>/<SYM>-aggTrades-<date>.zip
//     CSV: agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time(ms),is_buyer_maker (true = taker sold)
//   Bybit public data     https://public.bybit.com/trading/<SYM>/<SYM><date>.csv.gz
//     CSV: timestamp(s, decimals),symbol,side(taker Buy/Sell),size,price,…
// Both are free, no key, published the day after (T+1), oldest → newest. Files are big (BTC: ~22 MB zipped / ~83 MB
// gzipped per day), so this runs in the main process: download once into userData/archives (LRU-capped), stream-
// decompress, aggregate trade by trade into footprint bars (bid / ask volume per price row, delta, intrabar max / min
// delta) and hand the renderer only the bars.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');
const { Readable } = require('node:stream');

const VENUES = new Set(['binance', 'bybit']);
const CACHE_LIMIT_BYTES = 4 * 1024 ** 3;

function archiveUrl(venue, symbol, date) {
  if (venue === 'binance') return `https://data.binance.vision/data/futures/um/daily/aggTrades/${symbol}/${symbol}-aggTrades-${date}.zip`;
  if (venue === 'bybit') return `https://public.bybit.com/trading/${symbol}/${symbol}${date}.csv.gz`;
  throw new Error(`no archive for ${venue}`);
}

/** The last `days` complete UTC days, oldest first, ending the day before `now` (archives are published T+1). */
function archiveDates(days, now = Date.now()) {
  const out = [];
  const today = Math.floor(now / 86_400_000) * 86_400_000;
  for (let k = days; k >= 1; k--) out.push(new Date(today - k * 86_400_000).toISOString().slice(0, 10));
  return out;
}

/** One trade from a CSV line: [ts ms, price, qty, side +1 buy / -1 sell] or undefined (header / bad line). */
function parseLine(venue, line) {
  if (!line || line.charCodeAt(0) > 57 /* header starts with a letter */) return undefined;
  const f = line.split(',');
  if (venue === 'binance') {
    const ts = Number(f[5]);
    const price = Number(f[1]);
    const qty = Number(f[2]);
    if (!(ts > 0) || !(price > 0) || !(qty > 0)) return undefined;
    return [ts, price, qty, f[6] === 'true' ? -1 : 1];
  }
  const ts = Math.round(Number(f[0]) * 1000);
  const price = Number(f[4]);
  const qty = Number(f[3]);
  if (!(ts > 0) || !(price > 0) || !(qty > 0)) return undefined;
  return [ts, price, qty, f[2] === 'Sell' ? -1 : 1];
}

const BAR_KINDS = new Set(['tick', 'volume', 'dollar', 'imbalance']);
const CALIBRATE_MS = 3 * 60_000;
const measure = (kind, price, qty, side) => (kind === 'tick' ? 1 : kind === 'volume' ? qty : kind === 'dollar' ? qty * price : side * qty);
const emptyBar = (start, price) => ({ start, open: price, high: price, low: price, close: price, volume: 0, delta: 0, maxDelta: 0, minDelta: 0, trades: 0, levels: new Map() });

/**
 * Trade-by-trade footprint aggregation (trades must arrive oldest → newest, as both archives are). Time bars of
 * tfMs, or non-time bars with `spec` {kind: tick|volume|dollar|imbalance, size, minutes} — the same rules as
 * src/core/footprint.ts (size 0 = calibrated over the first 3 minutes to average `minutes` per bar).
 */
class FootprintAgg {
  constructor(tfMs, rowSize, spec) {
    this.tfMs = tfMs;
    this.rowSize = rowSize;
    this.spec = spec && BAR_KINDS.has(spec.kind) ? spec : undefined;
    this.bars = new Map();
    this.trades = 0;
    this.size = this.spec ? Number(this.spec.size) || 0 : 0;
    this.acc = 0;
    this.full = false;
    this.cur = undefined;
    this.calib = undefined;
    this.minuteDelta = new Map();
  }
  /** Bar for the next trade in non-time mode (opens a new one when the forming bar is full). */
  nonTimeBar(ts, price, m) {
    const sp = this.spec;
    const open = (start) => {
      const prev = this.cur;
      this.cur = emptyBar(prev ? Math.max(start, prev.start + 1) : start, price);
      this.bars.set(this.cur.start, this.cur);
      this.acc = 0;
      this.full = false;
    };
    if (!(this.size > 0)) {
      const tf = sp.minutes * 60_000;
      const c = (this.calib ??= { from: ts, total: 0 });
      const start = Math.floor(ts / tf) * tf;
      if (!this.cur || start > this.cur.start) open(start);
      c.total += Math.abs(m);
      const minute = Math.floor(ts / 60_000);
      this.minuteDelta.set(minute, (this.minuteDelta.get(minute) || 0) + m);
      if (ts - c.from >= CALIBRATE_MS) {
        const mins = (ts - c.from) / 60_000;
        if (sp.kind === 'imbalance') {
          const d = [...this.minuteDelta.values()];
          this.size = (d.reduce((a, x) => a + Math.abs(x), 0) / Math.max(1, d.length)) * Math.sqrt(sp.minutes);
        } else this.size = (c.total / mins) * sp.minutes;
        this.minuteDelta.clear();
        if (!(this.size > 0)) this.calib = undefined;
      }
    } else if (!this.cur || this.full) open(ts);
    this.acc += m;
    return this.cur;
  }
  add(ts, price, qty, side) {
    let b;
    if (this.spec) b = this.nonTimeBar(ts, price, measure(this.spec.kind, price, qty, side));
    else {
      const start = Math.floor(ts / this.tfMs) * this.tfMs;
      b = this.bars.get(start);
      if (!b) {
        b = emptyBar(start, price);
        this.bars.set(start, b);
      }
    }
    if (price > b.high) b.high = price;
    if (price < b.low) b.low = price;
    b.close = price;
    b.volume += qty;
    b.delta += side * qty;
    if (b.delta > b.maxDelta) b.maxDelta = b.delta;
    if (b.delta < b.minDelta) b.minDelta = b.delta;
    b.trades++;
    const row = Math.round(price / this.rowSize);
    let l = b.levels.get(row);
    if (!l) b.levels.set(row, (l = [0, 0]));
    if (side < 0) l[0] += qty; // bid = aggressive sells
    else l[1] += qty; // ask = aggressive buys
    this.trades++;
    if (this.spec && this.size > 0 && (this.spec.kind === 'imbalance' ? Math.abs(this.acc) : this.acc) >= this.size) this.full = true;
  }
  /** Bars oldest → newest with levels as [row, bid, ask][] (structured-clone friendly). */
  result() {
    return [...this.bars.values()]
      .sort((a, b) => a.start - b.start)
      .map((b) => ({ ...b, levels: [...b.levels].map(([row, [bid, ask]]) => [row, bid, ask]) }));
  }
}

/** The (single) entry of a zip as a decompressed stream — located through the central directory. */
function zipEntryStream(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new Error('not a zip file');
  const cd = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('bad zip directory');
  const method = buf.readUInt16LE(cd + 10);
  const compSize = buf.readUInt32LE(cd + 20);
  const local = buf.readUInt32LE(cd + 42);
  const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const body = Readable.from([buf.subarray(dataStart, dataStart + compSize)]);
  if (method === 0) return body;
  if (method !== 8) throw new Error(`zip method ${method} not supported`);
  return body.pipe(zlib.createInflateRaw());
}

async function forEachLine(file, venue, onLine) {
  const stream = venue === 'binance' ? zipEntryStream(await fs.promises.readFile(file)) : fs.createReadStream(file).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) onLine(line);
}

/** Keep the archive cache under CACHE_LIMIT_BYTES by deleting the least recently used files. */
function trimCache(dir) {
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = fs.statSync(p);
        files.push({ p, size: st.size, at: st.atimeMs });
      }
    }
  };
  try {
    walk(dir);
  } catch {
    return;
  }
  let total = files.reduce((a, f) => a + f.size, 0);
  for (const f of files.sort((a, b) => a.at - b.at)) {
    if (total <= CACHE_LIMIT_BYTES) break;
    try {
      fs.unlinkSync(f.p);
      total -= f.size;
    } catch {
      /* in use */
    }
  }
}

async function ensureFile(cacheDir, venue, symbol, date) {
  const dir = path.join(cacheDir, venue, symbol);
  const file = path.join(dir, `${date}${venue === 'binance' ? '.zip' : '.csv.gz'}`);
  if (fs.existsSync(file)) {
    const t = new Date();
    fs.utimesSync(file, t, fs.statSync(file).mtime); // LRU: touched on use
    return { file, cached: true };
  }
  const r = await fetch(archiveUrl(venue, symbol, date), { signal: AbortSignal.timeout(10 * 60_000) });
  if (r.status === 404) throw new Error('not published (yet)');
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
  trimCache(cacheDir);
  return { file, cached: false };
}

/** Downloads (or reuses) `days` daily files and returns exact footprint bars of `tfMs` / `rowSize`. */
async function loadArchive({ venue, symbol, tfMs, rowSize, days, cacheDir, bars, onProgress = () => undefined, now }) {
  const agg = new FootprintAgg(tfMs, rowSize, bars);
  const report = [];
  const list = archiveDates(days, now);
  for (const [k, date] of list.entries()) {
    try {
      onProgress({ date, step: 'download', k, n: list.length });
      const { file, cached } = await ensureFile(cacheDir, venue, symbol, date);
      onProgress({ date, step: 'read', k, n: list.length, cached });
      const before = agg.trades;
      await forEachLine(file, venue, (line) => {
        const t = parseLine(venue, line);
        if (t) agg.add(t[0], t[1], t[2], t[3]);
      });
      report.push({ date, trades: agg.trades - before, cached });
    } catch (e) {
      report.push({ date, error: e.message });
    }
  }
  return { bars: agg.result(), days: report, trades: agg.trades, barSize: agg.spec ? agg.size : undefined };
}

/** Archive jobs parse millions of trades in this process: one per window (web: per user), two at a time in all. */
const MAX_JOBS = 2;
/** Bars × days a job may build (60 days of 1-minute bars fit; 1-second bars do for a day or two). */
const MAX_JOB_BARS = 200_000;

function registerTradeArchive(ipcMain, { cacheDir, send }) {
  const running = new Set();
  ipcMain.handle('archive-load', async (_e, req) => {
    const venue = String(req && req.venue);
    const symbol = String(req && req.symbol).toUpperCase();
    const tfMs = Number(req && req.tfMs);
    const rowSize = Number(req && req.rowSize);
    const days = Math.round(Number(req && req.days));
    const b = req && req.bars;
    const bars = b && BAR_KINDS.has(b.kind) ? { kind: b.kind, size: Math.max(0, Number(b.size) || 0), minutes: Math.max(1, Number(b.minutes) || 1) } : undefined;
    if (!VENUES.has(venue)) return { error: 'Archives exist for Binance USD-M and Bybit linear only.' };
    if (!/^[A-Z0-9]{2,24}$/.test(symbol)) return { error: 'Bad symbol.' };
    if (!(tfMs >= 1000 && tfMs <= 86_400_000) || !(rowSize > 0) || !(days >= 1 && days <= 60)) return { error: 'Bad timeframe, row size or day count.' };
    if ((days * 86_400_000) / tfMs > MAX_JOB_BARS) return { error: 'Too many bars: choose fewer days or a higher timeframe.' };
    const page = _e && _e.sender;
    const who = page && page.owner !== undefined ? `user:${page.owner}` : page;
    if (running.has(who)) return { error: 'An archive is already loading in one of your windows: wait for it to finish.' };
    // Progress goes to the window that asked (on the web server: never to another user's page).
    const tell = page && typeof page.send === 'function' ? (p) => !(page.isDestroyed && page.isDestroyed()) && page.send('archive-progress', p) : (p) => send('archive-progress', p);
    if (running.size >= MAX_JOBS) return { error: 'The archive loader is busy: try again in a minute.' };
    running.add(who);
    try {
      return await loadArchive({ venue, symbol, tfMs, rowSize, days, cacheDir, bars, onProgress: tell });
    } catch (e) {
      return { error: e.message };
    } finally {
      running.delete(who);
    }
  });
}

module.exports = { registerTradeArchive, loadArchive, parseLine, FootprintAgg, archiveUrl, archiveDates, zipEntryStream };
