import { FeedBase } from './feed';
import type { BookSnapshot, Trade } from '../core/types';
import type { MboAction, MboEvent } from '../indicators/stopsTracker';

/**
 * Market-by-order (MBO / L3) files for the Stops Tracker: Databento `mbo` schema as DBN (uncompressed binary), CSV or
 * JSON lines. Every add / modify / cancel / fill / trade keeps its venue order id and sequence number, which is what
 * stop-order classification needs. `MboReplayFeed` replays such a file through the app's normal live path (trades +
 * a book rebuilt from the orders) and hands every raw event to `onMbo` listeners.
 */

export interface MboFile {
  events: MboEvent[];
  /** Instrument replayed (the busiest one in the file). */
  instrument: string;
  instruments: number;
  format: 'dbn' | 'csv' | 'json';
  skipped: number;
}

const ACTIONS = new Set(['A', 'M', 'C', 'R', 'T', 'F', 'N']);
const UNDEF_PRICE = 9223372036854775807n;

/** Databento DBN (v1–v3), MBO records (rtype 0xA0, 56 bytes). Compressed `.dbn.zst` must be decompressed first. */
export function parseDbn(buf: Uint8Array): MboFile {
  if (buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd)
    throw new Error('This is a zstd-compressed DBN file (.dbn.zst). Decompress it first (zstd -d file.dbn.zst) or download it from Databento uncompressed / as CSV.');
  if (buf.length < 8 || buf[0] !== 0x44 || buf[1] !== 0x42 || buf[2] !== 0x4e) throw new Error('Not a DBN file (missing the "DBN" header).');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const metaLen = dv.getUint32(4, true);
  let off = 8 + metaLen;
  const byInst = new Map<number, MboEvent[]>();
  let skipped = 0;
  while (off + 2 <= buf.length) {
    const len = buf[off] * 4;
    if (len <= 0 || off + len > buf.length) break;
    const rtype = buf[off + 1];
    if (rtype !== 0xa0 || len < 56) {
      skipped++;
      off += len;
      continue;
    }
    const e = decodeMboRecord(buf, dv, off);
    if (!e) {
      skipped++;
      off += len;
      continue;
    }
    const inst = dv.getUint32(off + 4, true);
    const a = byInst.get(inst) ?? [];
    a.push(e);
    byInst.set(inst, a);
    off += len;
  }
  return pickBusiest(byInst, 'dbn', skipped, (k) => `instrument ${k}`);
}

/**
 * One DBN MBO record (rtype 0xA0, ≥ 56 bytes) at `off`: header 16 B (length, rtype, publisher, instrument_id,
 * ts_event ns), order_id u64 @16, price i64 1e-9 @24, size u32 @32, flags u8 @36, channel u8 @37, action @38,
 * side @39, ts_recv @40, ts_in_delta @48, sequence u32 @52. Undefined for an unknown action. Used by the DBN file
 * parser and the Databento live feed.
 */
export function decodeMboRecord(buf: Uint8Array, dv: DataView, off: number): MboEvent | undefined {
  const action = String.fromCharCode(buf[off + 38]);
  if (!ACTIONS.has(action)) return undefined;
  const px = dv.getBigInt64(off + 24, true);
  const side = String.fromCharCode(buf[off + 39]);
  return {
    ts: Number(dv.getBigUint64(off + 8, true)) / 1e6,
    seq: dv.getUint32(off + 52, true),
    action: action as MboAction,
    side: side === 'B' || side === 'A' ? side : 'N',
    price: px === UNDEF_PRICE ? 0 : Number(px) / 1e9,
    size: dv.getUint32(off + 32, true),
    orderId: dv.getBigUint64(off + 16, true).toString(),
    flags: buf[off + 36],
  };
}

/** A feed that hands out raw MBO events (file replay, Databento live `mbo`). */
export interface MboSource {
  onMbo(cb: (e: MboEvent) => void): () => void;
}

/** The feed as an MBO source when it currently delivers MBO events (Stops Tracker switches to exact mode). */
export function mboSourceOf(feed: unknown): MboSource | undefined {
  if (feed instanceof MboReplayFeed) return feed;
  const f = feed as { onMbo?: unknown; mboEnabled?: unknown } | undefined;
  return f && typeof f.onMbo === 'function' && f.mboEnabled === true ? (f as unknown as MboSource) : undefined;
}

function pickBusiest<K>(m: Map<K, MboEvent[]>, format: MboFile['format'], skipped: number, name: (k: K) => string): MboFile {
  let best: K | undefined;
  for (const [k, v] of m) if (best === undefined || v.length > m.get(best)!.length) best = k;
  return { events: best === undefined ? [] : m.get(best)!, instrument: best === undefined ? '' : name(best), instruments: m.size, format, skipped };
}

/** ns integer (string), µs / ms number or ISO time (up to 9 fractional digits) → ms. */
function toMs(v: unknown): number {
  if (typeof v === 'number') return v > 1e17 ? v / 1e6 : v > 1e14 ? v / 1e3 : v;
  const s = String(v ?? '').trim();
  if (/^\d{16,}$/.test(s)) return Number(BigInt(s) / 1000n) / 1000;
  if (/^\d+(\.\d+)?$/.test(s)) return toMs(Number(s));
  const m = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (m) return Date.parse(`${m[1]}${m[3] ?? 'Z'}`) + (m[2] ? Number(`0.${m[2]}`) * 1000 : 0);
  return Date.parse(s);
}

/** Fixed-point (1e-9) integer or decimal price. */
function toPrice(v: unknown): number {
  const s = String(v ?? '').trim();
  if (!s || s === 'null') return 0;
  if (/^-?\d+$/.test(s) && s.replace('-', '').length >= 12) {
    const b = BigInt(s);
    return b === UNDEF_PRICE ? 0 : Number(b) / 1e9;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function toEvent(r: Record<string, unknown>): MboEvent | undefined {
  const action = String(r.action ?? '').trim().toUpperCase();
  if (!ACTIONS.has(action)) return undefined;
  const hd = (r.hd ?? {}) as Record<string, unknown>;
  const ts = toMs(r.ts_event ?? hd.ts_event ?? r.ts_recv ?? r.ts);
  if (!Number.isFinite(ts)) return undefined;
  const side = String(r.side ?? 'N').trim().toUpperCase();
  const stopRaw = r.stop ?? r.is_stop ?? r.stop_flag;
  return {
    ts,
    seq: Number(r.sequence ?? r.seq ?? 0) || 0,
    action: action as MboAction,
    side: side === 'B' || side === 'A' ? side : 'N',
    price: toPrice(r.price),
    size: Number(r.size ?? 0) || 0,
    orderId: String(r.order_id ?? r.orderId ?? '0').trim(),
    flags: Number(r.flags ?? 0) || 0,
    stop: stopRaw === undefined || stopRaw === '' ? undefined : stopRaw === true || stopRaw === 1 || /^(1|true|y|yes)$/i.test(String(stopRaw)),
  };
}

function instOf(r: Record<string, unknown>): string {
  const hd = (r.hd ?? {}) as Record<string, unknown>;
  return String(r.symbol ?? r.instrument_id ?? hd.instrument_id ?? '');
}

/** Databento CSV (header row; ts_event, action, side, price, size, order_id, flags, sequence, …). */
export function parseMboCsv(text: string): MboFile {
  const lines = text.split(/\r?\n/);
  const head = (lines.shift() ?? '').split(',').map((h) => h.trim().toLowerCase());
  if (!head.includes('action') || !head.includes('order_id')) throw new Error('Not an MBO CSV: the header needs at least ts_event, action, side, price, size and order_id columns.');
  const byInst = new Map<string, MboEvent[]>();
  let skipped = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = line.split(',');
    const r: Record<string, unknown> = {};
    head.forEach((h, i) => (r[h] = cells[i]));
    const e = toEvent(r);
    if (!e) {
      skipped++;
      continue;
    }
    const k = instOf(r);
    const a = byInst.get(k) ?? [];
    a.push(e);
    byInst.set(k, a);
  }
  return pickBusiest(byInst, 'csv', skipped, (k) => k);
}

/** Databento JSON lines (one record per line). */
export function parseMboJson(text: string): MboFile {
  const byInst = new Map<string, MboEvent[]>();
  let skipped = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      skipped++;
      continue;
    }
    const e = toEvent(r);
    if (!e) {
      skipped++;
      continue;
    }
    const k = instOf(r);
    const a = byInst.get(k) ?? [];
    a.push(e);
    byInst.set(k, a);
  }
  return pickBusiest(byInst, 'json', skipped, (k) => k);
}

/** Any of the three formats, by content. */
export function parseMboFile(data: Uint8Array): MboFile {
  if (data.length >= 3 && ((data[0] === 0x44 && data[1] === 0x42 && data[2] === 0x4e) || (data[0] === 0x28 && data[1] === 0xb5))) return parseDbn(data);
  const text = new TextDecoder().decode(data);
  return text.trimStart().startsWith('{') ? parseMboJson(text) : parseMboCsv(text);
}

/** Resting-order book rebuilt from MBO events (the replay's depth). */
export class MboBook {
  private readonly orders = new Map<string, { side: 'B' | 'A'; price: number; size: number }>();
  private readonly lv = { B: new Map<number, number>(), A: new Map<number, number>() };

  apply(e: MboEvent): void {
    switch (e.action) {
      case 'A':
      case 'M':
        this.remove(e.orderId);
        if (e.side === 'N') return;
        this.orders.set(e.orderId, { side: e.side, price: e.price, size: e.size });
        this.addLv(e.side, e.price, e.size);
        return;
      case 'C':
        this.remove(e.orderId);
        return;
      case 'F': {
        const o = this.orders.get(e.orderId);
        if (!o) return;
        const q = Math.min(o.size, e.size);
        o.size -= q;
        this.addLv(o.side, o.price, -q);
        if (o.size <= 0) this.orders.delete(e.orderId);
        return;
      }
      case 'R':
        this.orders.clear();
        this.lv.B.clear();
        this.lv.A.clear();
        return;
      default:
        return;
    }
  }

  private remove(id: string): void {
    const o = this.orders.get(id);
    if (!o) return;
    this.orders.delete(id);
    this.addLv(o.side, o.price, -o.size);
  }

  private addLv(side: 'B' | 'A', price: number, d: number): void {
    const m = this.lv[side];
    const v = (m.get(price) ?? 0) + d;
    if (v > 1e-12) m.set(price, v);
    else m.delete(price);
  }

  snapshot(ts: number, depth = 20): BookSnapshot {
    const bids = [...this.lv.B.entries()].sort((a, b) => b[0] - a[0]).slice(0, depth);
    const asks = [...this.lv.A.entries()].sort((a, b) => a[0] - b[0]).slice(0, depth);
    return { ts, bids, asks };
  }
}

/** Replays an MBO file through the live path: trades + book to the app, every raw event to `onMbo` listeners. */
export class MboReplayFeed extends FeedBase {
  readonly name: string;
  readonly hasDepth = true;
  private timer?: ReturnType<typeof setInterval>;
  private i = 0;
  private lastBook = 0;
  private readonly book = new MboBook();
  private readonly mboCbs = new Set<(e: MboEvent) => void>();

  constructor(
    private readonly events: readonly MboEvent[],
    readonly symbol: string,
    readonly rowSizeHint: number,
    /** Simulated ms per real ms; Infinity = as fast as possible. */
    private readonly speed = 60,
  ) {
    super();
    this.name = `MBO replay (${events.length.toLocaleString()} events)`;
  }

  onMbo(cb: (e: MboEvent) => void): () => void {
    this.mboCbs.add(cb);
    return () => this.mboCbs.delete(cb);
  }

  start(): void {
    if (!this.events.length) return this.emitStatus('error', 'no MBO events in the file');
    this.emitStatus('live', 'replaying MBO file');
    let clock = this.events[0].ts;
    const tickMs = 30;
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      const until = this.speed === Infinity ? Infinity : (clock += tickMs * this.speed);
      const end = Math.min(this.events.length, this.i + 50_000);
      while (this.i < end && this.events[this.i].ts <= until) {
        const e = this.events[this.i++];
        for (const cb of this.mboCbs) cb(e);
        this.book.apply(e);
        if (e.action === 'T' && e.side !== 'N' && e.price > 0 && e.size > 0) {
          const t: Trade = { ts: e.ts, price: e.price, size: e.size, side: e.side === 'B' ? 'buy' : 'sell' };
          this.emitTrade(t);
        } else if (e.ts - this.lastBook >= 100) {
          this.lastBook = e.ts;
          this.emitBook(this.book.snapshot(e.ts));
        }
      }
      if (this.i >= this.events.length) {
        clearInterval(this.timer);
        this.emitStatus('done', 'MBO replay finished');
      }
    }, tickMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.emitStatus('stopped');
  }
}
