import { BookLevel, Trade } from '../../core/types';
import { BridgeCandle } from '../bridgeProtocol';
import { easternToUtc, newYorkOffsetMs, QuoteSideInference, VendorConn, VendorFeed, VendorTransport } from './common';
import { rootOfVendorSymbol, rootSpecs, vendorSymbol } from './vendorSymbols';

/**
 * DTN IQFeed — minimal client of the IQConnect text socket protocol (IQConnect.exe running on this PC, logged in
 * with the user's own IQFeed subscription). Written from DTN's IQFeed developer documentation
 * (https://www.iqfeed.net/dev/ — "Level 1 via TCP/IP", "Level 2 via TCP/IP", "Historical via TCP/IP",
 * "Admin system via TCP/IP", "Symbol guidelines"; the API pages need a free DTN developer login):
 *
 *  - Every request and response is one ASCII line (CR LF), comma-separated fields.
 *  - Level 1, port 5009: "S,SET PROTOCOL,6.2", "S,SELECT UPDATE FIELDS,<names>" (answered by
 *    "S,CURRENT UPDATE FIELDNAMES,Symbol,<names>"), "w<symbol>" watch → "Q,<symbol>,…" updates / "P,…" summaries,
 *    "n,<symbol>" = symbol not found. "Message Contents" says what changed: C / E / O = a trade, b / a = quotes.
 *  - Level 2, port 9200: "w<symbol>" → "Z" (summary) / "2" (update) per depth level, futures levels are the
 *    market-maker ids MD01…MD10: 2,<symbol>,<MMID>,<bid>,<ask>,<bidSize>,<askSize>,…
 *  - History, port 9100: HTX,<symbol>,<maxPoints>,<direction>,<requestId>,<pointsPerSend> (ticks: time stamp, last,
 *    last size, total volume, bid, ask, …) and HIX,<symbol>,<interval>,<maxPoints>,<direction>,<requestId>,
 *    <pointsPerSend>,s (interval bars: time stamp, high, low, open, close, total volume, period volume, trades);
 *    each answer line starts with the request id, "!ENDMSG!" ends it, "E,<error>" reports an error.
 *  - Admin, port 9300: "S,REGISTER CLIENT APP,<productId>,<version>", "S,SET LOGINID,…", "S,SET PASSWORD,…",
 *    "S,CONNECT"; IQConnect reports "S,STATS,…,<status: Connected | Not Connected>,…" every second.
 *  - All IQFeed times are US Eastern; they are converted to UTC here.
 *
 * Aggressor side: IQFeed sends the bid / ask current at each print, so trades are classified with the quote rule
 * (tick rule inside the spread). Symbols: '@NQ#' (CME Globex front month), 'QCL#' / 'QGC#' (NYMEX / COMEX).
 */

export const IQFEED_PROTOCOL = '6.2';

export const IQFEED_L1_FIELDS = ['Most Recent Trade', 'Most Recent Trade Size', 'Most Recent Trade Time', 'Most Recent Trade Date', 'Bid', 'Bid Size', 'Ask', 'Ask Size', 'Total Volume', 'Message Contents'];

/** Splits a TCP text stream into complete lines (CR LF or LF). */
export class LineReader {
  private buf = '';
  private readonly dec = new TextDecoder();

  push(chunk: string | Uint8Array): string[] {
    this.buf += typeof chunk === 'string' ? chunk : this.dec.decode(chunk, { stream: true });
    const parts = this.buf.split(/\r?\n/);
    this.buf = parts.pop() ?? '';
    if (this.buf.length > 4_000_000) this.buf = '';
    return parts.filter((l) => l.length > 0);
  }
}

export const iqCmd = {
  protocol: (v = IQFEED_PROTOCOL) => `S,SET PROTOCOL,${v}\r\n`,
  selectFields: (names = IQFEED_L1_FIELDS) => `S,SELECT UPDATE FIELDS,${names.join(',')}\r\n`,
  watch: (sym: string) => `w${sym}\r\n`,
  unwatch: (sym: string) => `r${sym}\r\n`,
  htx: (sym: string, max: number, id: string, perSend = 500) => `HTX,${sym},${max},1,${id},${perSend}\r\n`,
  hix: (sym: string, intervalSec: number, max: number, id: string, perSend = 500) => `HIX,${sym},${intervalSec},${max},1,${id},${perSend},s\r\n`,
  register: (productId: string, version: string) => `S,REGISTER CLIENT APP,${productId},${version}\r\n`,
};

/** "MM/DD/YYYY" + "HH:MM:SS(.ffffff)" US Eastern → UTC ms. */
export function iqTradeTime(date: string | undefined, time: string | undefined, fallback: number): number {
  const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date ?? '');
  const t = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(time ?? '');
  if (!t) return fallback;
  let y: number, mo: number, dd: number;
  if (d) [y, mo, dd] = [Number(d[3]), Number(d[1]), Number(d[2])];
  else {
    // No date field: today's Eastern date at the fallback instant.
    const et = new Date(fallback + newYorkOffsetMs(fallback));
    [y, mo, dd] = [et.getUTCFullYear(), et.getUTCMonth() + 1, et.getUTCDate()];
  }
  const ms = t[4] ? Math.floor(Number(`0.${t[4]}`) * 1000) : 0;
  return easternToUtc(y, mo, dd, Number(t[1]), Number(t[2]), Number(t[3]), ms);
}

/** "YYYY-MM-DD HH:MM:SS(.ffffff)" US Eastern (history) → UTC ms. */
export function iqHistTime(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) return NaN;
  const ms = m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0;
  return easternToUtc(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), ms);
}

export type IqL1 =
  | { k: 'fields'; names: string[] }
  | { k: 'update'; type: 'Q' | 'P'; symbol: string; values: Record<string, string> }
  | { k: 'notFound'; symbol: string }
  | { k: 'system'; text: string }
  | { k: 'error'; text: string }
  | { k: 'other' };

/** Parses one Level 1 line; `names` is the current update field list ("Symbol" first). */
export function parseIqL1(line: string, names: string[]): IqL1 {
  const f = line.split(',');
  switch (f[0]) {
    case 'S':
      if (f[1] === 'CURRENT UPDATE FIELDNAMES') return { k: 'fields', names: f.slice(2).filter((x) => x !== '') };
      return { k: 'system', text: f.slice(1).join(',') };
    case 'Q':
    case 'P': {
      const values: Record<string, string> = {};
      for (let i = 0; i < names.length; i++) values[names[i]] = f[i + 1] ?? '';
      return { k: 'update', type: f[0], symbol: f[1] ?? '', values };
    }
    case 'n':
      return { k: 'notFound', symbol: f[1] ?? '' };
    case 'E':
      return { k: 'error', text: f.slice(1).join(',') };
    default:
      return { k: 'other' };
  }
}

/** A Level 1 update that reports a trade (Message Contents has C, E or O). */
export function iqIsTrade(values: Record<string, string>): boolean {
  return /[CEO]/.test(values['Message Contents'] ?? '');
}

const num = (s: string | undefined) => (s === undefined || s === '' ? NaN : Number(s));

/** Trade from a Q update, side by the quote rule against the bid/ask in the same message. */
export function iqTradeFromUpdate(values: Record<string, string>, inf: QuoteSideInference, now: number): Trade | undefined {
  const price = num(values['Most Recent Trade']);
  const size = num(values['Most Recent Trade Size']);
  if (!(price > 0) || !(size > 0)) return undefined;
  const bid = num(values.Bid);
  const ask = num(values.Ask);
  inf.quote(bid > 0 ? bid : undefined, ask > 0 ? ask : undefined);
  return { ts: iqTradeTime(values['Most Recent Trade Date'], values['Most Recent Trade Time'], now), price, size, side: inf.side(price) };
}

/** Level 2 (futures MDxx levels): Z / 2 line → level index + bid/ask, or undefined. */
export function parseIqL2(line: string): { symbol: string; level: number; bid: number; ask: number; bidSize: number; askSize: number } | undefined {
  const f = line.split(',');
  if (f[0] !== '2' && f[0] !== 'Z') return undefined;
  const mm = /^MD(\d{2})$/.exec(f[2] ?? '');
  if (!mm) return undefined;
  return { symbol: f[1], level: Number(mm[1]) - 1, bid: num(f[3]), ask: num(f[4]), bidSize: num(f[5]), askSize: num(f[6]) };
}

export type IqHist =
  | { k: 'tick'; id: string; ts: number; price: number; size: number; bid: number; ask: number }
  | { k: 'bar'; id: string; bar: BridgeCandle }
  | { k: 'end'; id: string }
  | { k: 'error'; id: string; text: string }
  | { k: 'other' };

/** Parses one history line answering HTX (id prefix "T…") or HIX (id prefix "B…"). */
export function parseIqHist(line: string): IqHist {
  const f = line.split(',');
  const id = f[0];
  let i = 1;
  if (f[i] === '!ENDMSG!') return { k: 'end', id };
  if (f[i] === 'E') return { k: 'error', id, text: f.slice(2).join(',').replace(/,+$/, '') };
  if (f[i] === 'LH') i++; // protocol 6.x data-line marker
  const ts = iqHistTime(f[i] ?? '');
  if (!Number.isFinite(ts)) return { k: 'other' };
  if (id.startsWith('B')) {
    const [h, l, o, c, , pv] = f.slice(i + 1, i + 7).map(num);
    if (![h, l, o, c].every(Number.isFinite)) return { k: 'other' };
    return { k: 'bar', id, bar: { t: ts, o, h, l, c, v: Math.max(0, pv || 0) } };
  }
  const [price, size, , bid, ask] = f.slice(i + 1, i + 6).map(num);
  if (!(price > 0) || !(size > 0)) return { k: 'other' };
  return { k: 'tick', id, ts, price, size, bid, ask };
}

/** "S,STATS,…" → IQConnect's server connection status. */
export function parseIqStats(line: string): { connected: boolean; version?: string } | undefined {
  const f = line.split(',');
  if (f[0] !== 'S' || f[1] !== 'STATS') return undefined;
  const st = f.find((x) => x === 'Connected' || x === 'Not Connected');
  return { connected: st === 'Connected', version: f[13] };
}

export const IQFEED_SETUP =
  'IQFeed setup: install DTN IQFeed (IQConnect) on this PC and start it — log in with your IQFeed login (or enter login + product id in Tools → Connections so TradeMax can ask IQConnect to connect); ' +
  'your subscription needs CME / NYMEX / COMEX real-time exchange fees. TradeMax uses 127.0.0.1 ports 5009 (Level 1), 9200 (Level 2) and 9100 (history).';

/** IQFeed (IQConnect) feed: Level 1 trades + quotes, Level 2 depth, HIX/HTX history. */
export class IqFeedFeed extends VendorFeed {
  private l1?: VendorConn;
  private l2?: VendorConn;
  private hist?: VendorConn;
  private admin?: VendorConn;
  private names: string[] = [];
  private helloSent = false;
  private readonly inf = new QuoteSideInference();
  private levels: Array<{ bid: number; ask: number; bidSize: number; askSize: number } | undefined> = [];
  private bookTimer?: ReturnType<typeof setTimeout>;
  private histTimer?: ReturnType<typeof setTimeout>;
  private readonly iqSymbol: string;
  private readonly root?: string;

  constructor(symbol: string, rowSizeHint: number, transport: VendorTransport | undefined, private readonly opts: { now?: () => number } = {}) {
    super('IQFeed', 'iqfeed', symbol, rowSizeHint, transport);
    const v = vendorSymbol('iqfeed', symbol, opts.now?.());
    this.iqSymbol = v.symbol.toUpperCase();
    this.root = v.root ?? rootOfVendorSymbol(this.iqSymbol);
  }

  protected setupHint(): string {
    return IQFEED_SETUP;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  protected connect(gen: number): void {
    this.names = [];
    this.helloSent = false;
    this.inf.reset();
    this.levels = [];
    const settings = this.transport!.settings?.('iqfeed') ?? Promise.resolve({} as Record<string, unknown>);
    settings.then(
      (s) => {
        if (gen !== this.gen) return;
        if (s.productId) this.registerThenOpen(gen, String(s.productId), !!s.hasLogin, !!s.hasPassword);
        else this.openL1(gen);
      },
      () => this.openL1(gen),
    );
  }

  /** Optional: asks IQConnect (admin port) to log in with the stored login / product id, then opens Level 1. */
  private registerThenOpen(gen: number, productId: string, hasLogin: boolean, hasPassword: boolean): void {
    const reader = new LineReader();
    let opened = false;
    const go = () => {
      if (opened || gen !== this.gen) return;
      opened = true;
      clearTimeout(t);
      this.openL1(gen);
    };
    const t = setTimeout(go, 10_000);
    this.admin = this.transport!.open('iqfeed', 'admin', {
      onState: (st) => {
        if (st === 'open') {
          let cmd = iqCmd.register(productId, '1.0');
          // Placeholders are filled in by the desktop main process from the stored credentials (never seen here).
          if (hasLogin) cmd += 'S,SET LOGINID,{{login}}\r\n';
          if (hasPassword) cmd += 'S,SET PASSWORD,{{password}}\r\n';
          if (hasLogin) cmd += 'S,SET SAVE LOGIN INFO,On\r\nS,SET AUTOCONNECT,On\r\n';
          cmd += 'S,CONNECT\r\n';
          this.admin?.write(cmd);
        } else go();
      },
      onData: (d) => {
        for (const line of reader.push(d)) if (parseIqStats(line)?.connected) go();
      },
    });
  }

  private openL1(gen: number): void {
    const reader = new LineReader();
    this.l1 = this.transport!.open('iqfeed', 'l1', {
      onState: (s, detail) => {
        if (s === 'open') this.l1?.write(iqCmd.protocol() + iqCmd.selectFields() + iqCmd.watch(this.iqSymbol));
        else this.fail(gen, s === 'error' ? `IQFeed: cannot reach IQConnect on 127.0.0.1:5009 (${detail ?? 'error'}) — is IQConnect running and logged in?` : 'IQFeed: IQConnect closed the Level 1 connection');
      },
      onData: (d) => {
        if (gen !== this.gen) return;
        for (const line of reader.push(d)) this.onL1(gen, parseIqL1(line, this.names));
      },
    });
  }

  private onL1(gen: number, m: IqL1): void {
    switch (m.k) {
      case 'fields':
        this.names = m.names;
        if (!this.helloSent) {
          this.helloSent = true;
          const spec = rootSpecs(this.root);
          this.hello(gen, { exchange: `IQFeed ${this.iqSymbol}`, tickSize: spec.tickSize, pointValue: spec.pointValue });
          this.openL2(gen);
          this.openHistory(gen);
        }
        return;
      case 'notFound':
        if (m.symbol.toUpperCase() === this.iqSymbol) this.fatal(gen, `IQFeed: symbol ${this.iqSymbol} not found (or not in your subscription). Use @NQ#, @ES#, QGC#, QCL# or an explicit contract like @NQZ26.`);
        return;
      case 'system':
        if (/SERVER DISCONNECTED/.test(m.text)) this.emitStatus('reconnecting', 'IQFeed: IQConnect lost its server connection — waiting for it to reconnect');
        else if (/SERVER CONNECTED/.test(m.text)) this.emitStatus('live', `${this.name} · ${this.symbol}`);
        return;
      case 'update': {
        if (m.symbol.toUpperCase() !== this.iqSymbol) return;
        const v = m.values;
        const bid = num(v.Bid);
        const ask = num(v.Ask);
        if (m.type === 'Q' && iqIsTrade(v)) {
          const t = iqTradeFromUpdate(v, this.inf, this.now());
          if (t) this.trade(gen, t);
        } else this.inf.quote(bid > 0 ? bid : undefined, ask > 0 ? ask : undefined);
        if (!this.l2Live && bid > 0 && ask > 0) this.book(gen, { ts: this.now(), bids: [[bid, num(v['Bid Size']) || 0]], asks: [[ask, num(v['Ask Size']) || 0]] });
        return;
      }
      default:
        return;
    }
  }

  private l2Live = false;

  private openL2(gen: number): void {
    const reader = new LineReader();
    this.l2Live = false;
    this.l2 = this.transport!.open('iqfeed', 'l2', {
      onState: (s) => {
        if (s === 'open') this.l2?.write(iqCmd.protocol('6.1') + iqCmd.watch(this.iqSymbol));
        else this.l2Live = false; // Level 2 is optional (no depth subscription): Level 1 top of book stays
      },
      onData: (d) => {
        if (gen !== this.gen) return;
        for (const line of reader.push(d)) {
          const u = parseIqL2(line);
          if (!u || u.symbol.toUpperCase() !== this.iqSymbol || u.level < 0 || u.level > 50) continue;
          this.l2Live = true;
          this.levels[u.level] = { bid: u.bid, ask: u.ask, bidSize: u.bidSize, askSize: u.askSize };
          this.bookTimer ??= setTimeout(() => {
            this.bookTimer = undefined;
            const bids: BookLevel[] = [];
            const asks: BookLevel[] = [];
            for (const l of this.levels) {
              if (!l) continue;
              if (l.bid > 0 && l.bidSize > 0) bids.push([l.bid, l.bidSize]);
              if (l.ask > 0 && l.askSize > 0) asks.push([l.ask, l.askSize]);
            }
            bids.sort((a, b) => b[0] - a[0]);
            asks.sort((a, b) => a[0] - b[0]);
            this.book(gen, { ts: this.now(), bids, asks });
          }, 50);
        }
      },
    });
  }

  private openHistory(gen: number): void {
    const reader = new LineReader();
    const bars: BridgeCandle[] = [];
    const prints: Array<{ ts: number; price: number; size: number; bid: number; ask: number }> = [];
    let pending = 2;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(this.histTimer);
      this.hist?.close();
      this.hist = undefined;
      const inf = new QuoteSideInference();
      const ticks: Trade[] = prints.sort((a, b) => a.ts - b.ts).map((p) => ({ ts: p.ts, price: p.price, size: p.size, side: inf.side(p.price, p.bid > 0 ? p.bid : undefined, p.ask > 0 ? p.ask : undefined) }));
      this.history(gen, bars, 60_000, 'close', ticks);
    };
    this.histTimer = setTimeout(finish, 25_000);
    this.hist = this.transport!.open('iqfeed', 'hist', {
      onState: (s) => {
        if (s === 'open') this.hist?.write(iqCmd.protocol() + iqCmd.hix(this.iqSymbol, 60, 2880, 'B1') + iqCmd.htx(this.iqSymbol, 20000, 'T1'));
        else finish();
      },
      onData: (d) => {
        if (gen !== this.gen) return;
        for (const line of reader.push(d)) {
          const m = parseIqHist(line);
          if (m.k === 'bar') bars.push(m.bar);
          else if (m.k === 'tick') prints.push(m);
          else if (m.k === 'end' || m.k === 'error') {
            if (--pending <= 0) finish();
          }
        }
      },
    });
  }

  protected disconnect(): void {
    clearTimeout(this.bookTimer);
    this.bookTimer = undefined;
    clearTimeout(this.histTimer);
    if (this.l1) this.l1.write(iqCmd.unwatch(this.iqSymbol));
    for (const c of [this.l1, this.l2, this.hist, this.admin]) c?.close();
    this.l1 = this.l2 = this.hist = this.admin = undefined;
  }
}

/** Test button: admin port status line (is IQConnect running / connected to DTN?). */
export function testIqFeed(transport: VendorTransport, timeoutMs = 6000): Promise<string> {
  return new Promise((resolve) => {
    const reader = new LineReader();
    let done = false;
    const finish = (s: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn.close();
      resolve(s);
    };
    const timer = setTimeout(() => finish('IQConnect answered no status — is it running?'), timeoutMs);
    const conn = transport.open('iqfeed', 'admin', {
      onState: (s, d) => {
        if (s !== 'open') finish(`cannot reach IQConnect admin port 9300 (${d ?? s}) — start IQConnect / DTN IQFeed first`);
      },
      onData: (d) => {
        for (const line of reader.push(d)) {
          const st = parseIqStats(line);
          if (st) finish(st.connected ? `OK — IQConnect is connected to DTN${st.version ? ` (IQFeed ${st.version})` : ''}` : 'IQConnect is running but NOT connected to DTN — log in in the IQConnect window');
        }
      },
    });
  });
}
