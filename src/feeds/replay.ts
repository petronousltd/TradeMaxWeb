import { Side, Trade } from '../core/types';
import { FeedBase } from './feed';

/**
 * Replays a trade CSV — the bridge for licensed data you already own
 * (e.g. a Databento/Rithmic/IQFeed export of CME futures).
 *
 * Accepted columns (header optional, any order when a header is present):
 *   ts | time | timestamp | ts_event — epoch s / ms / µs / ns, or ISO-8601
 *   price
 *   size | qty | volume
 *   side | aggressor        — buy/sell, b/s, 1/-1 (aggressor side)
 */
const TS_COLS = ['ts', 'time', 'timestamp', 'ts_event', 'ts_recv'];
const PRICE_COLS = ['price'];
const SIZE_COLS = ['size', 'qty', 'volume', 'quantity'];
const SIDE_COLS = ['side', 'aggressor'];
const HEADER_NAMES = new Set([...TS_COLS, ...PRICE_COLS, ...SIZE_COLS, ...SIDE_COLS]);

export function parseTradesCsv(text: string): Trade[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];

  let idx = { ts: 0, price: 1, size: 2, side: 3 };
  const first = lines[0].toLowerCase().split(',').map((s) => s.trim());
  // Only a known column name marks a header: a headerless row like "1700000000000,100.5,2,buy" has letters too.
  const hasHeader = first.some((c) => HEADER_NAMES.has(c));
  if (hasHeader) {
    const find = (...names: string[]) => first.findIndex((c) => names.includes(c));
    idx = {
      ts: find(...TS_COLS),
      price: find(...PRICE_COLS),
      size: find(...SIZE_COLS),
      side: find(...SIDE_COLS),
    };
    if (Object.values(idx).some((i) => i < 0)) throw new Error('CSV header must include ts/time, price, size/qty, side');
  }

  const out: Trade[] = [];
  for (let i = hasHeader ? 1 : 0; i < lines.length; i++) {
    const c = lines[i].split(',').map((s) => s.trim());
    const side = parseSide(c[idx.side]);
    const price = Number(c[idx.price]);
    const size = Number(c[idx.size]);
    const ts = parseTs(c[idx.ts]);
    if (!side || !Number.isFinite(price) || !Number.isFinite(size) || !Number.isFinite(ts)) continue;
    out.push({ ts, price, size, side });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

function parseSide(s: string | undefined): Side | undefined {
  if (!s) return undefined;
  const v = s.toLowerCase();
  // Databento-style side codes: B = buy aggressor (bid side initiated), A = sell aggressor (ask side initiated).
  if (v === 'buy' || v === 'b' || v === '1') return 'buy';
  if (v === 'sell' || v === 's' || v === '-1' || v === 'a') return 'sell';
  return undefined;
}

/** Epoch seconds, ms, µs or ns (by magnitude), or an ISO-8601 string → epoch ms. */
function parseTs(s: string | undefined): number {
  if (!s) return NaN;
  const n = Number(s);
  if (Number.isFinite(n)) {
    if (n >= 1e17) return Math.floor(n / 1e6); // nanoseconds (Databento ts_event)
    if (n >= 1e14) return Math.floor(n / 1e3); // microseconds
    return n < 1e12 ? n * 1000 : n;
  }
  // Zone-less date-times ("2024-01-02 09:30:00") are exchange/UTC exports, not the viewer's local time.
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/.exec(s);
  if (m) return Date.parse(`${m[1]}T${m[2]}Z`);
  return Date.parse(s);
}

export class ReplayFeed extends FeedBase {
  readonly name: string;
  readonly hasDepth = false;
  private timer?: ReturnType<typeof setInterval>;
  private i = 0;

  constructor(
    private readonly trades: Trade[],
    readonly symbol = 'REPLAY',
    readonly rowSizeHint = 1,
    /** Simulated ms per real ms; Infinity = as fast as possible (chunked so the UI stays responsive). */
    private readonly speed = 60,
  ) {
    super();
    this.name = `CSV replay (${trades.length.toLocaleString()} trades)`;
  }

  start(): void {
    if (this.trades.length === 0) return this.emitStatus('error', 'no trades in file');
    this.emitStatus('live', 'replaying');
    let clock = this.trades[0].ts;
    const tickMs = 30;
    clearInterval(this.timer); // a second start() must not run two replay timers
    this.timer = setInterval(() => {
      if (this.speed === Infinity) {
        const end = Math.min(this.trades.length, this.i + 20_000);
        while (this.i < end) this.emitTrade(this.trades[this.i++]);
      } else {
        clock += tickMs * this.speed;
        while (this.i < this.trades.length && this.trades[this.i].ts <= clock) this.emitTrade(this.trades[this.i++]);
      }
      if (this.i >= this.trades.length) {
        clearInterval(this.timer);
        this.emitStatus('done', 'replay finished');
      }
    }, tickMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.emitStatus('stopped');
  }
}
