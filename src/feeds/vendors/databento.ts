import { BookLevel, BookSnapshot, Trade } from '../../core/types';
import type { MboEvent } from '../../indicators/stopsTracker';
import { BridgeCandle } from '../bridgeProtocol';
import { databentoAvailableEnd, databentoRangePath, parseDatabentoBars, parseDatabentoTrades } from '../history';
import { decodeMboRecord, MboBook } from '../mbo';
import { TickRule } from '../sideRules';
import { VendorConn, VendorFeed, VendorTransport } from './common';
import { rootOfVendorSymbol, rootSpecs, vendorSymbol } from './vendorSymbols';

/**
 * Databento — real CME Group futures data (GLBX.MDP3: CME, CBOT, NYMEX, COMEX) with the user's own Databento API key.
 *
 * Live: Databento Live API over raw TCP (glbx-mdp3.lsg.databento.com:13000). The CRAM login runs in the desktop main
 * process (electron/databentoLive.cjs) — the key is hashed there with the gateway's one-time challenge and never
 * reaches this page. After the login this client writes the subscriptions and `start_session=0`, then decodes the DBN
 * stream:
 *   - `trades`  (rtype 0x00) → Trade with Databento's aggressor side (B = buy aggressor, A = sell aggressor; N → tick rule)
 *   - `mbp-10`  (rtype 0x0A) / `mbp-1` (0x01) → BookSnapshot (10 / 1 levels per side)
 *   - `mbo`     (rtype 0xA0) → raw MBO events (Stops Tracker exact mode), the book rebuilt from the orders and the
 *               trades from the 'T' actions (snapshot=1 starts the session with the resting book)
 *   - symbol mapping (0x16), error (0x15), system / heartbeat (0x17).
 * History: Databento Historical API (`ohlcv-1m` candles + recent `trades`) through the main process (history.ts
 * builds and parses the requests).
 *
 * Costs: Databento bills live and historical data per usage and passes on CME Group's license fees for live CME
 * data — see DATABENTO_SETUP and docs/CONNECT_GUIDE.md (Databento).
 */

export const DATABENTO_SETUP =
  'Databento setup: create an account at databento.com, copy an API key (Portal → API keys) into Tools → Connections → Databento and Save. ' +
  'Dataset GLBX.MDP3 = CME Group futures (CME, CBOT, NYMEX, COMEX). Live CME data needs the CME license in your Databento portal (CME Group charges its own license fees through Databento), ' +
  'and Databento bills live data and historical requests per usage — check your Databento billing page. Symbols: NQ / ES / CL / GC = front month (NQ.v.0, rolled by Databento), NQZ6 = one contract, ES.c.0 / CL.n.0 = other continuous rules. ' +
  'Pick "Databento — MBO" in the Feed menu for order-by-order data (Stops Tracker exact mode; heavier and pricier than MBP-10).';

export type DatabentoSchema = 'trades' | 'mbp-1' | 'mbp-10' | 'mbo';
export type DatabentoStype = 'raw_symbol' | 'continuous' | 'parent';

/** What the user typed → Databento symbol + stype_in + CME root. */
export function databentoSymbol(input: string, now = Date.now()): { symbol: string; stypeIn: DatabentoStype; root?: string } {
  const s = input.trim();
  if (/^[A-Za-z0-9]+\.[cvnCVN]\.\d{1,2}$/.test(s)) {
    const [r, rule, rank] = s.split('.');
    return { symbol: `${r.toUpperCase()}.${rule.toLowerCase()}.${rank}`, stypeIn: 'continuous', root: rootOfVendorSymbol(s) };
  }
  if (/\.(FUT|OPT)$/i.test(s)) return { symbol: s.toUpperCase(), stypeIn: 'parent', root: rootOfVendorSymbol(s.replace(/\.(FUT|OPT)$/i, '')) };
  const v = vendorSymbol('databento', s, now);
  return { symbol: v.symbol, stypeIn: /\.[cvn]\.\d+$/.test(v.symbol) ? 'continuous' : 'raw_symbol', root: v.root };
}

/** One subscription control line. */
export function subscriptionLine(o: { schema: DatabentoSchema; stypeIn: DatabentoStype; symbols: string; snapshot?: boolean }): string {
  return `schema=${o.schema}|stype_in=${o.stypeIn}|symbols=${o.symbols}|snapshot=${o.snapshot ? 1 : 0}|is_last=1\n`;
}

export const START_SESSION = 'start_session=0\n';

// ───────────────────────────── DBN stream decoding ─────────────────────────────

export const RTYPE = { MBP0: 0x00, MBP1: 0x01, MBP10: 0x0a, ERROR: 0x15, SYMBOL_MAPPING: 0x16, SYSTEM: 0x17, MBO: 0xa0 } as const;

const UNDEF_PRICE = 9223372036854775807n;

export type DbnRecord =
  | { k: 'trade'; inst: number; ts: number; price: number; size: number; side: 'B' | 'A' | 'N' }
  | { k: 'book'; inst: number; ts: number; bids: BookLevel[]; asks: BookLevel[] }
  | { k: 'mbo'; inst: number; event: MboEvent }
  | { k: 'symbol'; inst: number; inSymbol: string; outSymbol: string }
  | { k: 'error'; msg: string }
  | { k: 'system'; msg: string };

function cstr(buf: Uint8Array, from: number, to: number): string {
  let end = from;
  while (end < to && buf[end] !== 0) end++;
  let s = '';
  for (let i = from; i < end; i++) s += String.fromCharCode(buf[i]);
  return s;
}

const px = (dv: DataView, off: number) => {
  const v = dv.getBigInt64(off, true);
  return v === UNDEF_PRICE ? 0 : Number(v) / 1e9;
};

/**
 * One DBN record at `off` (length = buf[off] * 4). Layouts (DBN v1–v3, little-endian; header 16 B = length u8, rtype
 * u8, publisher_id u16, instrument_id u32, ts_event u64 ns):
 *   trades / mbp-1 / mbp-10: price i64 @16, size u32 @24, action @28, side @29, flags @30, depth @31, ts_recv @32,
 *     ts_in_delta @40, sequence @44; mbp levels from @48, 32 B each: bid_px i64, ask_px i64, bid_sz u32, ask_sz u32,
 *     bid_ct u32, ask_ct u32.
 *   symbol mapping v2+: stype_in u8 @16, stype_in_symbol char[71] @17, stype_out u8 @88, stype_out_symbol char[71] @89
 *     (176 B); v1: in char[22] @16, out char[22] @38 (80 B).
 *   error / system: text from @16 (NUL-terminated).
 */
export function decodeDbnRecord(buf: Uint8Array, dv: DataView, off: number): DbnRecord | undefined {
  const len = buf[off] * 4;
  const rtype = buf[off + 1];
  const inst = dv.getUint32(off + 4, true);
  const ts = Number(dv.getBigUint64(off + 8, true)) / 1e6;
  switch (rtype) {
    case RTYPE.MBP0: {
      if (len < 48) return undefined;
      const side = String.fromCharCode(buf[off + 29]);
      return { k: 'trade', inst, ts, price: px(dv, off + 16), size: dv.getUint32(off + 24, true), side: side === 'B' || side === 'A' ? side : 'N' };
    }
    case RTYPE.MBP1:
    case RTYPE.MBP10: {
      const levels = Math.min(rtype === RTYPE.MBP1 ? 1 : 10, Math.floor((len - 48) / 32));
      if (levels < 1) return undefined;
      const bids: BookLevel[] = [];
      const asks: BookLevel[] = [];
      for (let i = 0; i < levels; i++) {
        const o = off + 48 + i * 32;
        const bp = px(dv, o);
        const ap = px(dv, o + 8);
        const bs = dv.getUint32(o + 16, true);
        const as = dv.getUint32(o + 20, true);
        if (bp > 0 && bs > 0) bids.push([bp, bs]);
        if (ap > 0 && as > 0) asks.push([ap, as]);
      }
      return { k: 'book', inst, ts, bids, asks };
    }
    case RTYPE.MBO: {
      if (len < 56) return undefined;
      const event = decodeMboRecord(buf, dv, off);
      return event ? { k: 'mbo', inst, event } : undefined;
    }
    case RTYPE.SYMBOL_MAPPING:
      if (len >= 176) return { k: 'symbol', inst, inSymbol: cstr(buf, off + 17, off + 88), outSymbol: cstr(buf, off + 89, off + 160) };
      if (len >= 60) return { k: 'symbol', inst, inSymbol: cstr(buf, off + 16, off + 38), outSymbol: cstr(buf, off + 38, off + 60) };
      return undefined;
    case RTYPE.ERROR:
      return { k: 'error', msg: cstr(buf, off + 16, off + Math.min(len, 16 + 302)) };
    case RTYPE.SYSTEM:
      return { k: 'system', msg: cstr(buf, off + 16, off + Math.min(len, 16 + 303)) };
    default:
      return undefined;
  }
}

/**
 * Incremental DBN stream decoder: the metadata header ("DBN" + version + u32 length + metadata) once, then
 * length-prefixed records, across arbitrary TCP chunk boundaries.
 */
export class DbnStreamDecoder {
  version = 0;
  private buf = new Uint8Array(0);
  private gotHeader = false;

  push(chunk: Uint8Array): DbnRecord[] {
    if (this.buf.length === 0) this.buf = chunk.slice();
    else {
      const n = new Uint8Array(this.buf.length + chunk.length);
      n.set(this.buf);
      n.set(chunk, this.buf.length);
      this.buf = n;
    }
    const out: DbnRecord[] = [];
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    let off = 0;
    if (!this.gotHeader) {
      if (this.buf.length < 8) return out;
      if (this.buf[0] !== 0x44 || this.buf[1] !== 0x42 || this.buf[2] !== 0x4e) throw new Error('Databento sent data that is not DBN');
      const metaLen = dv.getUint32(4, true);
      if (this.buf.length < 8 + metaLen) return out;
      this.version = this.buf[3];
      this.gotHeader = true;
      off = 8 + metaLen;
    }
    while (off + 16 <= this.buf.length) {
      const len = this.buf[off] * 4;
      if (len < 16) throw new Error('corrupt DBN record');
      if (off + len > this.buf.length) break;
      const r = decodeDbnRecord(this.buf, dv, off);
      if (r) out.push(r);
      off += len;
    }
    this.buf = this.buf.slice(off);
    return out;
  }
}

// ───────────────────────────── Feed ─────────────────────────────

/** Historical backfill limits (bills per byte: keep it modest). */
export const DATABENTO_HISTORY = { bars: 600, tradeMinutes: 30, maxTrades: 300_000 };

const DATASET_DEFAULT = 'GLBX.MDP3';

export class DatabentoFeed extends VendorFeed {
  private conn?: VendorConn;
  private decoder = new DbnStreamDecoder();
  private readonly tick = new TickRule();
  private mboBook = new MboBook();
  private readonly mboCbs = new Set<(e: MboEvent) => void>();
  private lastBookEmit = 0;
  private pendingBook?: () => BookSnapshot;
  /** When the live session started: older trades come from the history. */
  private liveFrom = Infinity;
  private bookTimer?: ReturnType<typeof setTimeout>;
  private historyStarted = false;
  /** True when this feed subscribes to `mbo` (raw MBO events for the Stops Tracker). */
  readonly mboEnabled: boolean;

  constructor(
    kind: string,
    symbol: string,
    rowSizeHint: number,
    transport: VendorTransport | undefined,
    private readonly opts: { now?: () => number; bookThrottleMs?: number } = {},
  ) {
    super(kind === 'databento:mbo' ? 'Databento MBO' : 'Databento', kind, symbol, rowSizeHint, transport);
    this.mboEnabled = kind === 'databento:mbo';
  }

  onMbo(cb: (e: MboEvent) => void): () => void {
    this.mboCbs.add(cb);
    return () => this.mboCbs.delete(cb);
  }

  protected setupHint(): string {
    return 'Tools → Connections → Databento: API key, CME license in your Databento portal.';
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  protected connect(gen: number): void {
    const t = this.transport!;
    this.decoder = new DbnStreamDecoder();
    this.mboBook = new MboBook();
    this.historyStarted = false;
    this.tick.reset();
    const sym = databentoSymbol(this.symbol, this.now());
    if (sym.stypeIn === 'parent') return this.fatal(gen, `${sym.symbol} is a parent symbol (every contract at once). Pick one contract (NQZ6) or a continuous symbol (NQ.v.0).`);
    void (t.settings ? t.settings('databento') : Promise.resolve({} as Record<string, string | number | boolean | undefined>)).then(
      (cfg) => {
        if (gen !== this.gen) return;
        if (cfg.hasApiKey === false) return this.fatal(gen, 'Databento API key not set — Tools → Connections → Databento.');
        const dataset = typeof cfg.dataset === 'string' && cfg.dataset ? cfg.dataset : DATASET_DEFAULT;
        const depth: DatabentoSchema | 'none' = cfg.depth === 'mbp-1' || cfg.depth === 'none' ? cfg.depth : 'mbp-10';
        this.conn = t.open('databento', 'stream', {
          onState: (s, detail) => {
            if (gen !== this.gen) return;
            if (s === 'open') {
              const lines: string[] = [];
              if (this.mboEnabled) lines.push(subscriptionLine({ schema: 'mbo', stypeIn: sym.stypeIn, symbols: sym.symbol, snapshot: true }));
              else {
                lines.push(subscriptionLine({ schema: 'trades', stypeIn: sym.stypeIn, symbols: sym.symbol }));
                if (depth !== 'none') lines.push(subscriptionLine({ schema: depth, stypeIn: sym.stypeIn, symbols: sym.symbol }));
              }
              this.conn?.write(lines.join('') + START_SESSION);
              this.liveFrom = this.now();
              const specs = rootSpecs(sym.root);
              this.hello(gen, { exchange: `Databento ${dataset}${this.mboEnabled ? ' MBO' : ''} · ${sym.symbol}`, tickSize: specs.tickSize, pointValue: specs.pointValue });
              this.loadHistory(gen, dataset, sym.symbol, sym.stypeIn, cfg);
            } else this.fail(gen, detail ?? (s === 'closed' ? 'Databento connection closed' : 'Databento connection error'));
          },
          onData: (d) => {
            if (gen !== this.gen || typeof d === 'string') return;
            let recs: DbnRecord[];
            try {
              recs = this.decoder.push(d);
            } catch (e) {
              return this.fail(gen, String((e as Error)?.message ?? e));
            }
            for (const r of recs) this.onRecord(gen, r);
          },
        });
      },
      (e) => this.fail(gen, String((e as Error)?.message ?? e)),
    );
  }

  private onRecord(gen: number, r: DbnRecord): void {
    switch (r.k) {
      case 'trade': {
        this.trade(gen, { ts: r.ts, price: r.price, size: r.size, side: this.sideOf(r.side, r.price) });
        return this.flushBook(gen);
      }
      case 'book':
        return this.queueBook(gen, () => ({ ts: r.ts, bids: r.bids, asks: r.asks }));
      case 'mbo': {
        const e = r.event;
        for (const cb of this.mboCbs) cb(e);
        this.mboBook.apply(e);
        if (e.action === 'T') {
          if (e.price > 0 && e.size > 0) this.trade(gen, { ts: e.ts, price: e.price, size: e.size, side: this.sideOf(e.side, e.price) });
        } else if (e.action !== 'N') this.queueBook(gen, () => this.mboBook.snapshot(e.ts)); // built once per shown book, not per event
        return;
      }
      case 'error':
        // Gateway-side errors (bad symbol, no license for the dataset / schema) end the session.
        return this.fatal(gen, `Databento: ${r.msg || 'error'}`);
      case 'symbol':
      case 'system':
        return; // heartbeats, subscription acks, symbol mappings: informational
    }
  }

  /** Databento's aggressor side (B buy / A sell); the tick rule only when CME publishes none ('N'). */
  private sideOf(s: 'B' | 'A' | 'N', price: number): 'buy' | 'sell' {
    const tick = this.tick.classify(price);
    return s === 'B' ? 'buy' : s === 'A' ? 'sell' : tick;
  }

  /** Book updates are coalesced (CME MBP-10 / MBO update hundreds of times a second). */
  private queueBook(gen: number, b: () => BookSnapshot): void {
    const every = this.opts.bookThrottleMs ?? 50;
    this.pendingBook = b;
    if (this.now() - this.lastBookEmit >= every) return this.flushBook(gen);
    if (!this.bookTimer) this.bookTimer = setTimeout(() => this.flushBook(gen), every);
  }

  private flushBook(gen: number): void {
    clearTimeout(this.bookTimer);
    this.bookTimer = undefined;
    const b = this.pendingBook;
    if (!b) return;
    this.pendingBook = undefined;
    this.lastBookEmit = this.now();
    this.book(gen, b());
  }

  /** ohlcv-1m + recent trades from the Historical API (via the main process), then history-end. */
  private loadHistory(gen: number, dataset: string, symbol: string, stypeIn: DatabentoStype, cfg: Record<string, string | number | boolean | undefined>): void {
    if (this.historyStarted) return;
    this.historyStarted = true;
    const nBars = typeof cfg.histBars === 'number' ? cfg.histBars : DATABENTO_HISTORY.bars;
    const tradeMin = typeof cfg.histTradeMinutes === 'number' ? cfg.histTradeMinutes : DATABENTO_HISTORY.tradeMinutes;
    const end = Math.floor(this.now() / 60_000) * 60_000;
    const get = async (schema: 'ohlcv-1m' | 'trades', startMs: number, limit: number, end: number): Promise<string> => {
      const path = (endMs: number) => databentoRangePath({ dataset, symbol, stypeIn, schema, startMs, endMs, limit });
      let r = await this.transport!.request('databento', path(end));
      if (r.status === 422) {
        const avail = databentoAvailableEnd(r.body);
        if (avail && avail > startMs) r = await this.transport!.request('databento', path(avail));
      }
      if (r.status !== 200) throw new Error(`Databento history ${schema}: HTTP ${r.status}${r.body ? ` ${r.body.slice(0, 160)}` : ''}`);
      return r.body;
    };
    const bars = nBars > 0 ? get('ohlcv-1m', end - nBars * 60_000, nBars + 10, end).then(parseDatabentoBars) : Promise.resolve([]);
    const ticks = tradeMin > 0 ? get('trades', end - tradeMin * 60_000, DATABENTO_HISTORY.maxTrades, Math.ceil(this.liveFrom)).then(parseDatabentoTrades) : Promise.resolve([]);
    void Promise.allSettled([bars, ticks]).then(([b, t]) => {
      if (gen !== this.gen) return;
      const candles: BridgeCandle[] = b.status === 'fulfilled' ? b.value : [];
      const trades: Trade[] = t.status === 'fulfilled' ? t.value.filter((x) => x.ts < this.liveFrom) : [];
      this.history(gen, candles, 60_000, 'open', trades);
      const err = [b, t].find((x) => x.status === 'rejected') as PromiseRejectedResult | undefined;
      if (err) this.emitStatus('live', `${this.name} · ${this.symbol} — history incomplete: ${String((err.reason as Error)?.message ?? err.reason)}`);
    });
  }

  protected disconnect(): void {
    clearTimeout(this.bookTimer);
    this.bookTimer = undefined;
    this.pendingBook = undefined;
    this.conn?.close();
    this.conn = undefined;
  }
}

/** Tools → Connections → Databento → Test: checks the key with a free metadata call (no data billed). */
export async function testDatabento(transport: VendorTransport): Promise<string> {
  try {
    const r = await transport.request('databento', '/v0/metadata.list_datasets');
    if (r.status === 200) {
      let n = 0;
      try {
        n = (JSON.parse(r.body) as unknown[]).length;
      } catch {
        /* not a list */
      }
      return `OK — Databento accepted the API key${n ? ` (${n} datasets visible)` : ''}. Live CME data also needs the CME license in your Databento portal.`;
    }
    if (r.status === 401) return 'HTTP 401 — API key rejected';
    if (r.status === 0) return r.body || 'request failed';
    return `HTTP ${r.status}`;
  } catch (e) {
    return `request failed: ${String((e as Error)?.message ?? e)}`;
  }
}
