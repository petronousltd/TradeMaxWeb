import { Side } from '../../core/types';
import { easternToUtc } from '../vendors/common';
import { FeedBase } from '../feed';
import { VenueEvent, VenueId, VenueStream } from './normalize';

/**
 * Historical venue data files (e.g. LMAX historical tick / depth files, Cboe DataShop FX order-book history and trade
 * prints, CME DataMine EBS) → normalised VenueEvents → replay with a real per-venue book.
 *
 * Vendors ship CSV with their own column names, so columns are matched by role from a list of common names (case and
 * punctuation ignored); anything the auto-match gets wrong can be fixed with an explicit mapping. One row can carry:
 *   - a trade:          price + size (+ side / aggressor)                                    → TradeEvent
 *   - top of book:      bid + ask (+ bid size / ask size)                                    → SnapshotEvent (1 level)
 *   - one depth level:  side + price + size (+ level / position, + orders)                   → LevelEvent
 *   - one book entry:   order id + side + price + size (+ action add / change / delete)       → OrderEvent
 * A `type` / `event` column (trade, quote, add, modify, delete, …) decides when a row could be several of these.
 */

export type FileRole =
  | 'ts' | 'date' | 'time' | 'type' | 'price' | 'size' | 'side' | 'bid' | 'ask' | 'bidSize' | 'askSize' | 'orderId' | 'action' | 'orders' | 'instrument' | 'tradeId';

const NAMES: Record<FileRole, string[]> = {
  ts: ['ts', 'timestamp', 'datetime', 'time_stamp', 'transacttime', 'eventtime', 'utctimestamp', 'sendingtime', 'tradetime', 'timestamputc'],
  date: ['date', 'tradedate', 'mdentrydate'],
  time: ['time', 'mdentrytime', 'timeutc'],
  type: ['type', 'event', 'eventtype', 'msgtype', 'messagetype', 'recordtype', 'mdentrytype', 'entrytype'],
  price: ['price', 'px', 'tradeprice', 'executionprice', 'lastpx', 'mdentrypx', 'rate', 'dealprice'],
  size: ['size', 'qty', 'quantity', 'amount', 'volume', 'tradesize', 'lastqty', 'mdentrysize', 'dealtamount', 'notional'],
  side: ['side', 'aggressor', 'aggressorside', 'takerside', 'initiator', 'buysell', 'direction', 'bidask'],
  bid: ['bid', 'bidprice', 'bestbid', 'bidpx', 'bid1', 'bidprice1'],
  ask: ['ask', 'askprice', 'offer', 'offerprice', 'bestask', 'bestoffer', 'askpx', 'ask1', 'askprice1', 'offerpx'],
  bidSize: ['bidsize', 'bidqty', 'bidquantity', 'bidamount', 'bidvolume', 'bidsize1', 'bidqty1'],
  askSize: ['asksize', 'askqty', 'askquantity', 'askamount', 'askvolume', 'offersize', 'offerqty', 'offeramount', 'asksize1', 'askqty1'],
  orderId: ['orderid', 'id', 'entryid', 'mdentryid', 'orderref', 'ordernumber'],
  action: ['action', 'updateaction', 'mdupdateaction', 'operation'],
  orders: ['orders', 'ordercount', 'numberoforders', 'numorders', 'count'],
  instrument: ['symbol', 'instrument', 'pair', 'ccypair', 'currencypair', 'securityid', 'instrumentid'],
  tradeId: ['tradeid', 'dealid', 'execid', 'matchid', 'transactionid'],
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Splits one CSV line (quoted fields with commas / doubled quotes supported; ; or tab separators detected). */
export function splitCsv(line: string, sep: string): string[] {
  if (!line.includes('"')) return line.split(sep).map((s) => s.trim());
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

export function detectColumns(header: string[]): Partial<Record<FileRole, number>> {
  const h = header.map(norm);
  const out: Partial<Record<FileRole, number>> = {};
  const used = new Set<number>();
  // Specific roles first so e.g. "bid size" is not taken as "bid".
  const order: FileRole[] = ['bidSize', 'askSize', 'tradeId', 'orderId', 'ts', 'date', 'time', 'type', 'action', 'orders', 'instrument', 'bid', 'ask', 'side', 'price', 'size'];
  for (const role of order) {
    const i = h.findIndex((c, k) => !used.has(k) && NAMES[role].includes(c));
    if (i >= 0) {
      out[role] = i;
      used.add(i);
    }
  }
  return out;
}

/** epoch s / ms / µs / ns, ISO-8601, "YYYYMMDD-HH:MM:SS.fff", "YYYY-MM-DD HH:MM:SS.ffffff" (UTC). */
export function parseFileTime(s: string | undefined, date?: string): number {
  if (!s) return NaN;
  const v = s.trim();
  if (/^\d+(\.\d+)?$/.test(v)) {
    const n = Number(v);
    if (n > 1e17) return Math.floor(n / 1e6); // ns
    if (n > 1e14) return Math.floor(n / 1e3); // µs
    if (n > 1e11) return n; // ms
    if (n > 1e8) return n * 1000; // s
  }
  let t = date && !/\d{4}-?\d{2}-?\d{2}/.test(v) ? `${date.trim()} ${v}` : v;
  t = t.replace(/^(\d{4})(\d{2})(\d{2})[-T ]/, '$1-$2-$3T').replace(' ', 'T');
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?$/.exec(t);
  if (m) {
    const base = Date.parse(`${m[1]}${m[3] ?? 'Z'}`);
    return base + (m[2] ? Math.floor(Number(`0.${m[2]}`) * 1000) : 0);
  }
  return Date.parse(t);
}

function sideOf(s: string | undefined): Side | 'bid' | 'ask' | undefined {
  if (!s) return undefined;
  const v = norm(s);
  if (['buy', 'b', '1', 'buyer', 'taker_buy', 'takerbuy', 'lift', 'paid'].includes(v)) return 'buy';
  if (['sell', 's', '2', 'seller', 'takersell', 'hit', 'given'].includes(v) || s.trim() === '-1') return 'sell';
  if (['bid', '0'].includes(v)) return 'bid';
  if (['ask', 'offer', 'o', 'a'].includes(v)) return 'ask';
  return undefined;
}

export interface FileImport {
  events: VenueEvent[];
  rows: number;
  skipped: number;
  columns: Partial<Record<FileRole, number>>;
  kinds: Record<string, number>;
  /** Format the file was read as. */
  preset: FilePreset;
  /** Venue the format belongs to ('file' for generic). */
  venue: VenueId;
  /** Instruments found (multi-pair EBS files are filtered to the requested pair). */
  instruments: string[];
}

/**
 * Vendor file formats read exactly as their published specs describe:
 *  - cboe-itch    Cboe DataShop "Cboe FX ITCH" (tks_…csv): Timestamp (US Eastern), Event ID, Event Type (S snapshot,
 *                 N new, C cancel incl. fills), Bid/Ask (1 bid, 2 ask), Price, Quantity  → order-level (L3) book
 *  - cboe-trades  Cboe DataShop "Cboe FX Trades" (trd_…csv): Timestamp (US Eastern), Aggressor Side (B / S), Price, Qty
 *  - ebs-l2       CME DataMine EBS Level 2 (100 ms slices): Date, Time, Pair, Event Type (Q quote / D deal), Side
 *                 (Q: 0 bid, 1 offer; D: 0 given = seller aggressed, 1 paid = buyer aggressed), Distance (level),
 *                 Price, Amount, Quote Count, Total Amount
 *  - ebs-tick     CME DataMine EBS tick: Date, Time, Pair, Event Type (Q / D), Bid, Offer, Side (G / P), Last Trade
 *                 (deals carry no amount: each counts as size 1, i.e. a deal count)
 *  - generic      any other CSV, columns matched by name (see NAMES)
 * EBS DataMine times are read as UTC (GMT); Cboe DataShop timestamps as US Eastern, as their specs state.
 */
export type FilePreset = 'cboe-itch' | 'cboe-trades' | 'ebs-l2' | 'ebs-tick' | 'generic';

export const FILE_PRESETS: Array<{ id: FilePreset; label: string }> = [
  { id: 'generic', label: 'Auto-detect / generic CSV' },
  { id: 'cboe-itch', label: 'Cboe DataShop · FX ITCH order events (tks_)' },
  { id: 'cboe-trades', label: 'Cboe DataShop · FX trades (trd_)' },
  { id: 'ebs-l2', label: 'CME DataMine · EBS Level 2 (100 ms)' },
  { id: 'ebs-tick', label: 'CME DataMine · EBS tick' },
];

export function detectPreset(header: string[], fileName = ''): FilePreset {
  const h = new Set(header.map(norm));
  const f = fileName.toLowerCase().replace(/^.*[\\/]/, '');
  if (/^tks_(ny|ldn)_/.test(f) || (h.has('eventid') && h.has('eventtype') && h.has('bidask'))) return 'cboe-itch';
  if (/^trd_(ny|ldn)_/.test(f) || (h.size === 4 && h.has('aggressorside') && h.has('qty'))) return 'cboe-trades';
  if (h.has('distance') && h.has('quotecount')) return 'ebs-l2';
  if (h.has('pair') && h.has('eventtype') && h.has('offer') && h.has('lasttrade')) return 'ebs-tick';
  return 'generic';
}

export interface VenueFileOptions {
  mapping?: Partial<Record<FileRole, number>>;
  /** Force a format; default = detect from the header / file name. */
  preset?: FilePreset;
  fileName?: string;
}

/** Parses a venue history CSV into normalised events (sorted by venue time). */
export function parseVenueFile(text: string, venue: VenueId = 'file', instrument = '', opts: VenueFileOptions = {}): FileImport {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return { events: [], rows: 0, skipped: 0, columns: {}, kinds: {}, preset: 'generic', venue, instruments: [] };
  const sep = [',', ';', '\t', '|'].map((c) => [c, lines[0].split(c).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const header = splitCsv(lines[0], sep);
  const preset = opts.preset && opts.preset !== 'generic' ? opts.preset : opts.mapping ? 'generic' : detectPreset(header, opts.fileName);
  if (preset !== 'generic') return parsePreset(preset, lines, sep, instrument);
  const mapping = opts.mapping;
  const col = mapping ?? detectColumns(header);
  const hasHeader = mapping ? !/^\d/.test(header[0] ?? '') : Object.keys(col).length > 0;
  if (!mapping && !hasHeader) throw new Error('the file needs a header row (column names) or an explicit column mapping');
  const get = (c: string[], r: FileRole) => (col[r] !== undefined ? c[col[r]!] : undefined);
  const num = (c: string[], r: FileRole) => {
    const s = get(c, r);
    return s === undefined || s === '' ? NaN : Number(s.replace(/[_\s]/g, ''));
  };
  const events: VenueEvent[] = [];
  const kinds: Record<string, number> = {};
  let skipped = 0;
  for (let i = hasHeader ? 1 : 0; i < lines.length; i++) {
    const c = splitCsv(lines[i], sep);
    const ts = parseFileTime(get(c, 'ts') ?? get(c, 'time'), get(c, 'date'));
    if (!Number.isFinite(ts)) {
      skipped++;
      continue;
    }
    const base = { venue, instrument: get(c, 'instrument') ?? instrument, tsVenue: ts, tsRecv: ts };
    const type = norm(get(c, 'type') ?? '');
    const price = num(c, 'price');
    const size = num(c, 'size');
    const sd = sideOf(get(c, 'side'));
    const id = get(c, 'orderId');
    const act = norm(get(c, 'action') ?? (/(add|new|insert|modify|change|update|delete|cancel|remove)/.exec(type)?.[1] ?? ''));
    const isTrade = /trade|print|deal|exec|fill|match|^2$/.test(type) || (!type && Number.isFinite(price) && col.bid === undefined && !id && (sd === 'buy' || sd === 'sell' || sd === undefined) && col.side !== undefined);
    let ev: VenueEvent | undefined;
    if (isTrade || (!type && Number.isFinite(price) && Number.isFinite(size) && col.bid === undefined && !id && col.orderId === undefined)) {
      if (Number.isFinite(price) && size > 0) ev = { ...base, source: 'CSV:trade', kind: 'trade', price, size, side: sd === 'buy' || sd === 'sell' ? sd : undefined, id: get(c, 'tradeId') || undefined };
    } else if (id && act) {
      const bookSide = sd === 'bid' || sd === 'buy' ? 'bid' : sd === 'ask' || sd === 'sell' ? 'ask' : undefined;
      const action = /delete|cancel|remove/.test(act) || act === '2' ? 'delete' : /modify|change|update/.test(act) || act === '1' ? 'change' : 'add';
      ev = { ...base, source: `CSV:order/${action}`, kind: 'order', action, id, side: bookSide, price, size: action === 'delete' ? 0 : size };
    } else if (Number.isFinite(num(c, 'bid')) || Number.isFinite(num(c, 'ask'))) {
      const b = num(c, 'bid');
      const a = num(c, 'ask');
      const bs = num(c, 'bidSize');
      const as = num(c, 'askSize');
      ev = { ...base, source: 'CSV:quote', kind: 'snapshot', bids: Number.isFinite(b) ? [[b, Number.isFinite(bs) ? bs : 0]] : [], asks: Number.isFinite(a) ? [[a, Number.isFinite(as) ? as : 0]] : [], ...(Number.isFinite(bs) || Number.isFinite(as) ? {} : { sizeUnknown: true }) };
    } else if ((sd === 'bid' || sd === 'ask' || sd === 'buy' || sd === 'sell') && Number.isFinite(price)) {
      const orders = num(c, 'orders');
      ev = { ...base, source: 'CSV:level', kind: 'level', side: sd === 'bid' || sd === 'buy' ? 'bid' : 'ask', price, size: Number.isFinite(size) ? size : 0, orders: Number.isFinite(orders) ? orders : undefined };
    }
    if (!ev) {
      skipped++;
      continue;
    }
    kinds[ev.kind] = (kinds[ev.kind] ?? 0) + 1;
    events.push(ev);
  }
  events.sort((a, b) => a.tsVenue - b.tsVenue);
  const instruments = [...new Set(events.map((e) => e.instrument).filter(Boolean))];
  return { events, rows: lines.length - (hasHeader ? 1 : 0), skipped, columns: col, kinds, preset: 'generic', venue, instruments };
}

/** "yyyy-mm-dd hh:mm:ss.fff" US Eastern wall clock → UTC ms. */
function easternStamp(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/.exec(s.trim());
  if (!m) return NaN;
  return easternToUtc(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0);
}

interface SliceLevel {
  price: number;
  size: number;
  rank: number;
  orders?: number;
}

function parsePreset(preset: Exclude<FilePreset, 'generic'>, lines: string[], sep: string, want: string): FileImport {
  const venue: VenueId = preset.startsWith('cboe') ? 'cboefx' : 'ebs';
  const first = splitCsv(lines[0], sep)[0] ?? '';
  const hasHeader = /[a-z]/i.test(first) && !/^\d{4}-?\d{2}-?\d{2}/.test(first);
  const events: VenueEvent[] = [];
  const kinds: Record<string, number> = {};
  const instruments = new Set<string>();
  const wantPair = want.replace(/[^A-Z]/gi, '').toUpperCase();
  let skipped = 0;
  const push = (e: VenueEvent) => {
    kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
    events.push(e);
  };
  // Cboe ITCH: a run of S (snapshot) rows replaces the book. EBS L2: Q rows sharing one timestamp are one book slice.
  let inSnapshot = false;
  let slice: { ts: number; pair: string; bids: SliceLevel[]; asks: SliceLevel[] } | undefined;
  const flushSlice = () => {
    if (!slice) return;
    const b = slice.bids.sort((x, y) => x.rank - y.rank || y.price - x.price);
    const a = slice.asks.sort((x, y) => x.rank - y.rank || x.price - y.price);
    const counted = [...b, ...a].some((l) => l.orders !== undefined);
    push({
      venue,
      instrument: slice.pair,
      tsVenue: slice.ts,
      tsRecv: slice.ts,
      source: 'DataMine:L2/Q',
      kind: 'snapshot',
      bids: b.map((l) => [l.price, l.size]),
      asks: a.map((l) => [l.price, l.size]),
      bidOrders: counted ? b.map((l) => l.orders ?? 0) : undefined,
      askOrders: counted ? a.map((l) => l.orders ?? 0) : undefined,
    });
    slice = undefined;
  };
  for (let i = hasHeader ? 1 : 0; i < lines.length; i++) {
    const c = splitCsv(lines[i], sep);
    if (preset === 'cboe-itch') {
      const [ts, id, type, bidAsk, px, qty] = c;
      const t = easternStamp(ts ?? '');
      const side = bidAsk === '1' ? 'bid' : bidAsk === '2' ? 'ask' : undefined;
      if (!Number.isFinite(t) || !id || !side) {
        skipped++;
        continue;
      }
      const base = { venue, instrument: want, tsVenue: t, tsRecv: t };
      if (type === 'S') {
        if (!inSnapshot) push({ ...base, source: 'ITCH:S', kind: 'snapshot', bids: [], asks: [] });
        inSnapshot = true;
        push({ ...base, source: 'ITCH:S', kind: 'order', action: 'add', id, side, price: Number(px), size: Number(qty) });
        continue;
      }
      inSnapshot = false;
      if (type === 'N') push({ ...base, source: 'ITCH:N', kind: 'order', action: 'add', id, side, price: Number(px), size: Number(qty) });
      else if (type === 'C') push({ ...base, source: 'ITCH:C', kind: 'order', action: 'delete', id, side, price: NaN, size: 0 });
      else skipped++;
    } else if (preset === 'cboe-trades') {
      const [ts, agg, px, qty] = c;
      const t = easternStamp(ts ?? '');
      const price = Number(px);
      const size = Number(qty);
      if (!Number.isFinite(t) || !(price > 0) || !(size > 0)) {
        skipped++;
        continue;
      }
      const s = agg?.trim().toUpperCase();
      push({ venue, instrument: want, tsVenue: t, tsRecv: t, source: 'DataShop:trade', kind: 'trade', price, size, side: s === 'B' ? 'buy' : s === 'S' ? 'sell' : undefined });
    } else {
      const [date, time, pairRaw, type] = c;
      const pair = (pairRaw ?? '').trim();
      const key = pair.replace(/[^A-Z]/gi, '').toUpperCase();
      if (pair) instruments.add(pair);
      if (wantPair && key && key !== wantPair) continue;
      const t = parseFileTime(time, date);
      if (!Number.isFinite(t)) {
        skipped++;
        continue;
      }
      const base = { venue, instrument: pair, tsVenue: t, tsRecv: t };
      if (preset === 'ebs-l2') {
        const [, , , , sideRaw, dist, px, amt, qc] = c;
        const price = Number(px);
        const amount = Number(amt);
        if (type === 'D') {
          flushSlice();
          if (price > 0 && amount > 0) push({ ...base, source: 'DataMine:L2/D', kind: 'trade', price, size: amount, side: sideRaw === '1' ? 'buy' : sideRaw === '0' ? 'sell' : undefined });
          else skipped++;
        } else if (type === 'Q' && Number.isFinite(price) && (sideRaw === '0' || sideRaw === '1')) {
          if (slice && (slice.ts !== t || slice.pair !== pair)) flushSlice();
          slice ??= { ts: t, pair, bids: [], asks: [] };
          const n = Number(qc);
          (sideRaw === '0' ? slice.bids : slice.asks).push({ price, size: Number.isFinite(amount) ? amount : 0, rank: Number(dist) || 0, orders: qc !== undefined && qc !== '' && Number.isFinite(n) ? n : undefined });
        } else skipped++;
      } else {
        const [, , , , bid, offer, sideRaw, last] = c;
        if (type === 'Q') {
          const b = Number(bid);
          const a = Number(offer);
          push({ ...base, source: 'DataMine:tick/Q', kind: 'snapshot', bids: b > 0 ? [[b, 0]] : [], asks: a > 0 ? [[a, 0]] : [], sizeUnknown: true });
        } else if (type === 'D' && Number(last) > 0) {
          const s = sideRaw?.trim().toUpperCase();
          push({ ...base, source: 'DataMine:tick/D (no amount: counted as 1)', kind: 'trade', price: Number(last), size: 1, side: s === 'P' ? 'buy' : s === 'G' ? 'sell' : undefined });
        } else skipped++;
      }
    }
  }
  flushSlice();
  events.sort((a, b) => a.tsVenue - b.tsVenue);
  return { events, rows: lines.length - (hasHeader ? 1 : 0), skipped, columns: {}, kinds, preset, venue, instruments: [...instruments] };
}

/** Replays normalised venue events with that venue's own book (DOM / heatmap) and its trades (footprint / delta). */
export class VenueReplayFeed extends FeedBase {
  readonly name: string;
  readonly hasDepth: boolean;
  readonly stream: VenueStream;
  private timer?: ReturnType<typeof setInterval>;
  private i = 0;
  private lastBook = 0;

  constructor(
    private readonly events: VenueEvent[],
    readonly symbol: string,
    readonly rowSizeHint: number,
    venue: VenueId,
    /** Simulated ms per real ms; Infinity = as fast as possible. */
    private readonly speed = 60,
  ) {
    super();
    this.stream = new VenueStream(venue);
    this.hasDepth = events.some((e) => e.kind !== 'trade');
    this.name = `Venue file replay (${events.length.toLocaleString()} events)`;
  }

  start(): void {
    if (!this.events.length) return this.emitStatus('error', 'no usable rows in the file');
    this.emitStatus('live', 'replaying venue file');
    let clock = this.events[0].tsVenue;
    const tickMs = 30;
    this.timer = setInterval(() => {
      const until = this.speed === Infinity ? Infinity : (clock += tickMs * this.speed);
      const end = Math.min(this.events.length, this.i + 20_000);
      while (this.i < end && this.events[this.i].tsVenue <= until) {
        const e = this.events[this.i++];
        const t = this.stream.push(e);
        if (t) this.emitTrade(t);
        else if (e.tsVenue - this.lastBook >= 100 || this.speed === Infinity) {
          this.lastBook = e.tsVenue;
          this.emitBook(this.stream.book.snapshot(20));
        }
      }
      if (this.i >= this.events.length) {
        clearInterval(this.timer);
        this.emitBook(this.stream.book.snapshot(20));
        this.emitStatus('done', 'replay finished');
      }
    }, tickMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.emitStatus('stopped');
  }
}
