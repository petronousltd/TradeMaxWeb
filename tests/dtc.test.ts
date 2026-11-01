import { createRequire } from 'node:module';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BookSnapshot, Trade } from '../src/core/types';

const require = createRequire(import.meta.url);

type Msg = Record<string, unknown> & { Type: number };
interface DtcServer {
  start(): Promise<number>;
  stop(): Promise<void>;
  setSymbol(symbol: string, info?: { tickSize?: number; description?: string; exchange?: string }): void;
  publishTrade(t: Trade): void;
  publishBook(b: BookSnapshot): void;
  clientCount(): number;
}
const { createDtcServer } = require('../electron/dtcServer.cjs') as {
  createDtcServer: (o: { port: number; host?: string; log?: (m: string) => void }) => DtcServer;
};

/** Raw DTC client: optional binary handshake, then NUL-terminated JSON. */
class TestClient {
  sock = new net.Socket();
  private binary: Buffer | null = null;
  private text = '';
  private queue: Msg[] = [];
  private waiters: Array<() => void> = [];
  constructor(wantBinary: boolean) {
    if (wantBinary) this.binary = Buffer.alloc(0);
    this.sock.on('data', (d: Buffer) => this.onData(d));
  }

  connect(port: number) {
    return new Promise<void>((res, rej) => {
      this.sock.once('error', rej);
      this.sock.connect(port, '127.0.0.1', () => res());
    });
  }

  private onData(d: Buffer) {
    if (this.binary) {
      this.binary = Buffer.concat([this.binary, d]);
      if (this.binary.length < 16) return;
      const head = this.binary.subarray(0, 16);
      this.queue.push({
        Type: head.readUInt16LE(2),
        Size: head.readUInt16LE(0),
        ProtocolVersion: head.readInt32LE(4),
        Encoding: head.readInt32LE(8),
        ProtocolType: head.subarray(12, 16).toString('latin1'),
        binary: true,
      });
      const rest = this.binary.subarray(16);
      this.binary = null;
      this.flush();
      if (rest.length) this.onData(rest);
      return;
    }
    this.text += d.toString('utf8');
    let i;
    while ((i = this.text.indexOf('\0')) >= 0) {
      const raw = this.text.slice(0, i);
      this.text = this.text.slice(i + 1);
      if (raw) this.queue.push(JSON.parse(raw) as Msg);
    }
    this.flush();
  }

  private flush() {
    const w = this.waiters;
    this.waiters = [];
    w.forEach((f) => f());
  }

  sendBinaryEncodingRequest(encoding = 2) {
    const b = Buffer.alloc(16);
    b.writeUInt16LE(16, 0);
    b.writeUInt16LE(6, 2);
    b.writeInt32LE(8, 4);
    b.writeInt32LE(encoding, 8);
    b.write('DTC\0', 12, 'latin1');
    this.sock.write(b);
  }

  send(m: Msg) {
    this.sock.write(JSON.stringify(m) + '\0');
  }

  /** Next message whose Type is not a heartbeat. */
  async next(timeoutMs = 2000): Promise<Msg> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const idx = this.queue.findIndex((m) => m.Type !== 3);
      if (idx >= 0) {
        this.queue.splice(0, idx); // drop heartbeats before it
        return this.queue.shift()!;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timeout waiting for DTC message');
      await new Promise<void>((res) => {
        const t = setTimeout(res, left);
        this.waiters.push(() => {
          clearTimeout(t);
          res();
        });
      });
    }
  }

  async take(n: number) {
    const out: Msg[] = [];
    for (let i = 0; i < n; i++) out.push(await this.next());
    return out;
  }

  /** Resolve with whatever arrives within `ms` (used to assert silence). */
  async drain(ms = 100) {
    await new Promise((r) => setTimeout(r, ms));
    const out = this.queue.filter((m) => m.Type !== 3);
    this.queue = [];
    return out;
  }

  close() {
    this.sock.destroy();
  }
}

const book = (ts: number, bids: [number, number][], asks: [number, number][]): BookSnapshot => ({ ts, bids, asks });

describe('DTC JSON server', () => {
  let server: DtcServer;
  let port: number;
  const clients: TestClient[] = [];

  beforeEach(async () => {
    server = createDtcServer({ port: 0 });
    port = await server.start();
    server.setSymbol('BTCUSDT', { tickSize: 0.1, description: 'BTC perpetual' });
  });

  afterEach(async () => {
    clients.splice(0).forEach((c) => c.close());
    await server.stop();
  });

  async function connect(binary: boolean) {
    const c = new TestClient(binary);
    clients.push(c);
    await c.connect(port);
    return c;
  }

  async function logon(c: TestClient) {
    c.send({ Type: 1, ProtocolVersion: 8, HeartbeatIntervalInSeconds: 10, ClientName: 'test' });
    const r = await c.next();
    expect(r).toMatchObject({ Type: 2, Result: 1, ServerName: 'TradeMax', MarketDataSupported: 1, TradingIsSupported: 0, MarketDepthIsSupported: 1, SecurityDefinitionsSupported: 1 });
  }

  it('binary ENCODING_REQUEST → JSON, logon, market data + depth, trades, bid/ask and depth diffs', async () => {
    // Seed state before the client subscribes so the snapshot carries data.
    server.publishTrade({ ts: 1_700_000_000_000, price: 100, size: 2, side: 'buy' });
    server.publishBook(book(1_700_000_000_100, [[99.9, 5], [99.8, 7]], [[100.1, 3], [100.2, 4]]));

    const c = await connect(true);
    c.sendBinaryEncodingRequest(2);
    const enc = await c.next();
    expect(enc).toMatchObject({ binary: true, Type: 7, Size: 16, ProtocolVersion: 8, Encoding: 2, ProtocolType: 'DTC\0' });

    await logon(c);
    expect(server.clientCount()).toBe(1);

    // Security definition for the streamed symbol.
    c.send({ Type: 506, RequestID: 9, Symbol: 'BTCUSDT', Exchange: '' });
    expect(await c.next()).toMatchObject({ Type: 507, RequestID: 9, Symbol: 'BTCUSDT', Description: 'BTC perpetual', MinPriceIncrement: 0.1, PriceDisplayFormat: 1, IsFinalMessage: 1, HasMarketDepthData: 1 });

    // Market data subscription → snapshot.
    c.send({ Type: 101, RequestAction: 1, SymbolID: 42, Symbol: 'BTCUSDT', Exchange: '' });
    expect(await c.next()).toMatchObject({
      Type: 104,
      SymbolID: 42,
      LastTradePrice: 100,
      LastTradeVolume: 2,
      SessionVolume: 2,
      SessionNumTrades: 1,
      BidPrice: 99.9,
      BidQuantity: 5,
      AskPrice: 100.1,
      AskQuantity: 3,
    });

    // Depth subscription → snapshot levels with first/last flags.
    c.send({ Type: 102, RequestAction: 1, SymbolID: 42, Symbol: 'BTCUSDT', Exchange: '', NumLevels: 10 });
    const snap = await c.take(4);
    expect(snap.map((m) => m.Type)).toEqual([122, 122, 122, 122]);
    expect(snap.map((m) => [m.Side, m.Price, m.Quantity, m.Level])).toEqual([
      [1, 99.9, 5, 1],
      [1, 99.8, 7, 2],
      [2, 100.1, 3, 1],
      [2, 100.2, 4, 2],
    ]);
    expect(snap.map((m) => [m.IsFirstMessageInBatch, m.IsLastMessageInBatch])).toEqual([
      [1, 0],
      [0, 0],
      [0, 0],
      [0, 1],
    ]);

    // Trades: buy aggressor → AT_ASK (2), sell aggressor → AT_BID (1).
    server.publishTrade({ ts: 1_700_000_001_500, price: 100.1, size: 1.5, side: 'buy' });
    server.publishTrade({ ts: 1_700_000_001_600, price: 99.9, size: 0.5, side: 'sell' });
    const [t1, t2] = await c.take(2);
    expect(t1).toEqual({ Type: 107, SymbolID: 42, AtBidOrAsk: 2, Price: 100.1, Volume: 1.5, DateTime: 1_700_000_001.5 });
    expect(t2).toMatchObject({ Type: 107, AtBidOrAsk: 1, Price: 99.9, Volume: 0.5 });

    // Book change: best bid size changes, 99.8 removed, 99.7 added, asks unchanged.
    server.publishBook(book(1_700_000_002_000, [[99.9, 6], [99.7, 1]], [[100.1, 3], [100.2, 4]]));
    const msgs = await c.take(4);
    const ba = msgs.find((m) => m.Type === 108)!;
    expect(ba).toMatchObject({ SymbolID: 42, BidPrice: 99.9, BidQuantity: 6, AskPrice: 100.1, AskQuantity: 3, DateTime: 1_700_000_002 });
    const upd = msgs.filter((m) => m.Type === 106);
    expect(upd.map((m) => [m.Side, m.Price, m.Quantity, m.UpdateType, m.Level])).toEqual([
      [1, 99.8, 0, 2, 2], // delete
      [1, 99.9, 6, 1, 1], // update
      [1, 99.7, 1, 1, 2], // insert
    ]);
    expect(upd.map((m) => m.FinalUpdateInBatch)).toEqual([3, 2, 1]);
    expect(upd.every((m) => m.SymbolID === 42)).toBe(true);

    // Identical book → nothing sent.
    server.publishBook(book(1_700_000_003_000, [[99.9, 6], [99.7, 1]], [[100.1, 3], [100.2, 4]]));
    expect(await c.drain()).toEqual([]);

    // Ask side emptied → deletes + bid/ask with AskPrice 0.
    server.publishBook(book(1_700_000_004_000, [[99.9, 6], [99.7, 1]], []));
    const after = await c.take(3);
    expect(after.filter((m) => m.Type === 106).map((m) => [m.Side, m.Price, m.UpdateType])).toEqual([
      [2, 100.1, 2],
      [2, 100.2, 2],
    ]);
    expect(after.find((m) => m.Type === 108)).toMatchObject({ AskPrice: 0, AskQuantity: 0 });

    // Unsubscribe stops updates.
    c.send({ Type: 101, RequestAction: 2, SymbolID: 42, Symbol: 'BTCUSDT' });
    c.send({ Type: 102, RequestAction: 2, SymbolID: 42, Symbol: 'BTCUSDT' });
    await new Promise((r) => setTimeout(r, 50));
    server.publishTrade({ ts: 1_700_000_005_000, price: 99.9, size: 1, side: 'sell' });
    server.publishBook(book(1_700_000_005_000, [[99.9, 1]], [[100, 1]]));
    expect(await c.drain()).toEqual([]);

    // Client heartbeat is accepted; LOGOFF closes the connection.
    c.send({ Type: 3 });
    c.send({ Type: 5, Reason: 'bye' });
    await new Promise((r) => c.sock.once('close', r));
    await new Promise((r) => setTimeout(r, 20));
    expect(server.clientCount()).toBe(0);
  });

  it('accepts a client that starts directly in JSON (no binary handshake)', async () => {
    const c = await connect(false);
    c.send({ Type: 6, ProtocolVersion: 8, Encoding: 2, ProtocolType: 'DTC' });
    expect(await c.next()).toEqual({ Type: 7, ProtocolVersion: 8, Encoding: 2, ProtocolType: 'DTC' });
    await logon(c);
    c.send({ Type: 101, RequestAction: 1, SymbolID: 1, Symbol: 'btcusdt' });
    expect(await c.next()).toMatchObject({ Type: 104, SymbolID: 1, SessionVolume: 0 });
    server.publishTrade({ ts: 1_700_000_000_000, price: 101, size: 3, side: 'sell' });
    expect(await c.next()).toMatchObject({ Type: 107, SymbolID: 1, AtBidOrAsk: 1, Price: 101, Volume: 3 });
  });

  it('rejects unknown symbols for market data, depth and security definitions', async () => {
    const c = await connect(false);
    await logon(c);
    c.send({ Type: 101, RequestAction: 1, SymbolID: 7, Symbol: 'ESZ6', Exchange: 'CME' });
    const rej = await c.next();
    expect(rej.Type).toBe(103);
    expect(rej.SymbolID).toBe(7);
    expect(String(rej.RejectText)).toContain('ESZ6');
    c.send({ Type: 102, RequestAction: 1, SymbolID: 7, Symbol: 'ESZ6', NumLevels: 10 });
    expect(await c.next()).toMatchObject({ Type: 121, SymbolID: 7 });
    c.send({ Type: 506, RequestID: 3, Symbol: 'ESZ6' });
    expect(await c.next()).toMatchObject({ Type: 509, RequestID: 3 });
    // Rejected subscriptions receive no data.
    server.publishTrade({ ts: 1, price: 1, size: 1, side: 'buy' });
    expect(await c.drain()).toEqual([]);
  });

  it('switching symbol rejects existing subscriptions; empty depth snapshot is a single first+last message', async () => {
    const c = await connect(false);
    await logon(c);
    c.send({ Type: 102, RequestAction: 1, SymbolID: 5, Symbol: 'BTCUSDT', NumLevels: 5 });
    expect(await c.next()).toMatchObject({ Type: 122, SymbolID: 5, IsFirstMessageInBatch: 1, IsLastMessageInBatch: 1, Quantity: 0 });
    c.send({ Type: 101, RequestAction: 1, SymbolID: 5, Symbol: 'BTCUSDT' });
    expect((await c.next()).Type).toBe(104);
    server.setSymbol('ETHUSDT', { tickSize: 0.01 });
    const [a, b] = await c.take(2);
    expect([a.Type, b.Type].sort()).toEqual([103, 121]);
  });

  it('sends server heartbeats at the negotiated interval', async () => {
    const c = await connect(false);
    c.send({ Type: 1, HeartbeatIntervalInSeconds: 1 });
    await c.next();
    await new Promise((r) => setTimeout(r, 2300));
    // `drain` filters heartbeats, so read the raw socket queue via a fresh listener instead.
    const got: Msg[] = [];
    await new Promise<void>((res) => {
      const onData = (d: Buffer) => {
        d.toString('utf8').split('\0').filter(Boolean).forEach((s) => got.push(JSON.parse(s)));
        if (got.some((m) => m.Type === 3)) {
          c.sock.off('data', onData);
          res();
        }
      };
      c.sock.on('data', onData);
    });
    expect(got.find((m) => m.Type === 3)).toMatchObject({ Type: 3, NumDroppedMessages: 0 });
  }, 8000);
});
