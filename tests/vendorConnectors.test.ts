import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer, Socket } from 'node:net';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { Trade } from '../src/core/types';
import { AtasBridgeFeed } from '../src/feeds/atasBridge';
import { ATAS_PRESETS, atasPreset, createAtasPresetFeed, isAtasPreset } from '../src/feeds/atasPresets';
import { BridgeHello, BridgeHistory } from '../src/feeds/bridgeProtocol';
import { futuresPointValue } from '../src/feeds/futuresSpecs';
import { catalogEntry, FEED_CATALOG } from '../src/feeds/health';
import { autoRowSize, createFeed, normalizeSymbol } from '../src/feeds/registry';
import { fallbackSymbols } from '../src/feeds/symbols';
import { easternToUtc, QuoteSideInference, VendorConnHandlers, VendorTransport } from '../src/feeds/vendors/common';
import { DX_FLAGS, DxFeedFeed, dxMsg, DxSnapshot, dxTimeAndSaleToTrade, parseDxFeedData } from '../src/feeds/vendors/dxlink';
import { ExanteFeed, exanteHistoryTrades, parseExanteLine, parseExanteOhlc } from '../src/feeds/vendors/exante';
import {
  ibApplyDepth,
  ibClassifyHistory,
  ibDecode,
  ibEncode,
  IbFeed,
  IbFrameReader,
  ibHandshake,
  ibReqContractDetails,
  ibReqHistoricalTicks,
  ibReqMktDepth,
  ibReqTickByTick,
  ibStartApi,
  ibUtcTime,
  pickIbFrontMonth,
  IbContractDetails,
} from '../src/feeds/vendors/ib';
import { iqCmd, IqFeedFeed, iqHistTime, iqIsTrade, iqTradeFromUpdate, iqTradeTime, LineReader, parseIqHist, parseIqL1, parseIqL2, parseIqStats } from '../src/feeds/vendors/iqfeed';
import { isVendorKind, VENDOR_KINDS, vendorRowSize } from '../src/feeds/vendors';
import { contractSymbol, frontMonth, parseFuturesInput, rootOfVendorSymbol, vendorSymbol } from '../src/feeds/vendors/vendorSymbols';
import { feedQualityNote, feedTradeQuality, qualityFor } from '../src/ui/dataQuality';

const require = createRequire(import.meta.url);
const ROOT = join(__dirname, '..');
const NOW = Date.UTC(2026, 9, 30, 14, 0, 0); // Fri 30 Oct 2026 10:00 New York (EDT)
const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────────── fake transport ─────────────────────────────

interface FakeConn {
  vendor: string;
  channel: string;
  path?: string;
  h: VendorConnHandlers;
  written: Array<string | Uint8Array>;
  closed: boolean;
}
class FakeTransport implements VendorTransport {
  conns: FakeConn[] = [];
  requests: string[] = [];
  constructor(
    private readonly cfg: Record<string, Record<string, string | number | boolean>> = {},
    private readonly responses: (path: string) => { status: number; body: string } = () => ({ status: 404, body: '' }),
  ) {}
  open(vendor: string, channel: FakeConn['channel'], h: VendorConnHandlers, opts?: { path?: string }) {
    const c: FakeConn = { vendor, channel, path: opts?.path, h, written: [], closed: false };
    this.conns.push(c);
    queueMicrotask(() => h.onState('open'));
    return { write: (d: string | Uint8Array) => c.written.push(d), close: () => (c.closed = true) };
  }
  async request(vendor: string, path: string) {
    this.requests.push(`${vendor} ${path}`);
    return this.responses(path);
  }
  async settings(vendor: string) {
    return this.cfg[vendor] ?? {};
  }
  conn(channel: string, path?: RegExp): FakeConn {
    const c = this.conns.filter((x) => x.channel === channel && (!path || path.test(x.path ?? ''))).pop();
    if (!c) throw new Error(`no ${channel} connection`);
    return c;
  }
}

/** Collects what a vendor feed delivers through its BridgeLink and listeners. */
function collect(feed: { bridge: { onHello(cb: (h: BridgeHello) => void): void; onHistory(cb: (h: BridgeHistory) => void): void }; onTrade(cb: (t: Trade) => void): void; onStatus(cb: (s: string, d?: string) => void): void; onBook(cb: (b: unknown) => void): void }) {
  const out = { hellos: [] as BridgeHello[], histories: [] as BridgeHistory[], trades: [] as Trade[], statuses: [] as string[], books: 0 };
  feed.bridge.onHello((h) => out.hellos.push(h));
  feed.bridge.onHistory((h) => out.histories.push(h));
  feed.onTrade((t) => out.trades.push(t));
  feed.onStatus((s, d) => out.statuses.push(`${s}${d ? `: ${d}` : ''}`));
  feed.onBook(() => out.books++);
  return out;
}

// ───────────────────────────── Interactive Brokers ─────────────────────────────

describe('Interactive Brokers TWS API codec', () => {
  it('frames messages as 4-byte big-endian length + null-terminated fields', () => {
    const b = ibStartApi(17);
    expect([...b.subarray(0, 4)]).toEqual([0, 0, 0, 9]);
    expect(new TextDecoder().decode(b.subarray(4))).toBe('71\x002\x0017\x00\x00');
    expect(new TextDecoder().decode(ibEncode([1, true, false, undefined, 'x']).subarray(4))).toBe('1\x001\x000\x00\x00x\x00');
  });

  it('starts the connection with "API\\0" + length-prefixed version range (no terminator)', () => {
    const b = ibHandshake();
    expect(new TextDecoder().decode(b.subarray(0, 4))).toBe('API\0');
    expect(new DataView(b.buffer, b.byteOffset + 4, 4).getUint32(0)).toBe(9);
    expect(new TextDecoder().decode(b.subarray(8))).toBe('v100..157');
  });

  it('reassembles frames split across TCP chunks', () => {
    const r = new IbFrameReader();
    const all = new Uint8Array([...ibEncode(['157', '20261030 10:00:00 EST']), ...ibEncode(['9', '1', '42'])]);
    expect(r.push(all.subarray(0, 3))).toEqual([]);
    expect(r.push(all.subarray(3, 20))).toEqual([]);
    expect(r.push(all.subarray(20))).toEqual([
      ['157', '20261030 10:00:00 EST'],
      ['9', '1', '42'],
    ]);
  });

  it('encodes requests in the field order of the negotiated server version', () => {
    const c = { conId: 620731015, symbol: 'NQ', secType: 'FUT', lastTradeDateOrContractMonth: '20261218', multiplier: '20', exchange: 'CME', currency: 'USD', localSymbol: 'NQZ6', tradingClass: 'NQ' };
    const fields = (b: Uint8Array) => new IbFrameReader().push(b)[0];
    expect(fields(ibReqTickByTick(3, c, 'AllLast', 157))).toEqual(['97', '3', '620731015', 'NQ', 'FUT', '20261218', '0', '', '20', 'CME', '', 'USD', 'NQZ6', 'NQ', 'AllLast', '0', '0']);
    expect(fields(ibReqTickByTick(3, c, 'AllLast', 137))).toHaveLength(15); // no numberOfTicks/ignoreSize before v140
    expect(fields(ibReqMktDepth(4, c, 10, 157))).toEqual(['10', '5', '4', '620731015', 'NQ', 'FUT', '20261218', '0', '', '20', 'CME', '', 'USD', 'NQZ6', 'NQ', '10', '0', '']);
    expect(fields(ibReqContractDetails(1, { symbol: 'NQ', secType: 'FUT', exchange: 'CME', currency: 'USD' }, 157))).toEqual(['9', '8', '1', '0', 'NQ', 'FUT', '', '0', '', '', 'CME', '', 'USD', '', '', '0', '', '']);
    expect(fields(ibReqHistoricalTicks(100, c, { start: '', end: '20261030-14:00:00', count: 1000, whatToShow: 'TRADES', useRth: false })).slice(14)).toEqual(['0', '', '20261030-14:00:00', '1000', 'TRADES', '0', '0', '']);
    expect(ibUtcTime(NOW)).toBe('20261030-14:00:00');
  });

  it('decodes contract details, tick-by-tick, depth, historical bars and ticks (server v157)', () => {
    const cd = ibDecode(['10', '8', '1', 'NQ', 'FUT', '20261218 08:30 US/Central', '0', '', 'CME', 'USD', 'NQZ6', 'NQ', 'NQ', '620731015', '0.25', '1', '20', 'ACTIVETIM'], 157);
    expect(cd).toMatchObject({ k: 'contract', details: { reqId: 1, minTick: 0.25, lastTradeDate: '20261218', contract: { conId: 620731015, multiplier: '20', localSymbol: 'NQZ6', exchange: 'CME' } } });
    expect(ibDecode(['99', '3', '2', '1761832801', '21005.25', '3', '0', 'CME', ''], 157)).toEqual({ k: 'last', reqId: 3, ts: 1761832801000, price: 21005.25, size: 3 });
    expect(ibDecode(['99', '2', '3', '1761832800', '21005', '21005.25', '10', '12', '0'], 157)).toEqual({ k: 'bidAsk', reqId: 2, ts: 1761832800000, bid: 21005, ask: 21005.25, bidSize: 10, askSize: 12 });
    expect(ibDecode(['13', '1', '4', '0', 'CME', '0', '1', '21005', '10', '0'], 157)).toMatchObject({ k: 'depth', position: 0, operation: 0, side: 1, price: 21005, size: 10 });
    const bars = ibDecode(['17', '5', '20261028 10:00:00', '20261030 10:00:00', '2', '1761832740', '21000', '21010', '20990', '21005', '1500', '21001.5', '300', '1761832800', '21005', '21006', '21004', '21006', '20', '21005', '9'], 157);
    expect(bars).toEqual({ k: 'histBars', reqId: 5, bars: [{ t: 1761832740000, o: 21000, h: 21010, l: 20990, c: 21005, v: 1500 }, { t: 1761832800000, o: 21005, h: 21006, l: 21004, c: 21006, v: 20 }] });
    expect(ibDecode(['98', '100', '2', '1761832700', '0', '21004', '1', 'CME', '', '1761832705', '0', '21004.25', '2', 'CME', '', '1'], 157)).toEqual({
      k: 'histTicksLast',
      reqId: 100,
      ticks: [
        { ts: 1761832700000, price: 21004, size: 1 },
        { ts: 1761832705000, price: 21004.25, size: 2 },
      ],
      done: true,
    });
    expect(ibDecode(['4', '2', '3', '354', 'Requested market data is not subscribed.'], 157)).toEqual({ k: 'error', reqId: 3, code: 354, text: 'Requested market data is not subscribed.' });
  });

  it('picks the front month (nearest unexpired last-trade date) or the typed month', () => {
    const d = (ltd: string, local: string) => ({ reqId: 1, marketName: 'NQ', minTick: 0.25, lastTradeDate: ltd, contract: { conId: Number(ltd), symbol: 'NQ', secType: 'FUT', exchange: 'CME', currency: 'USD', localSymbol: local } }) as IbContractDetails;
    const list = [d('20270319', 'NQH7'), d('20261218', 'NQZ6'), d('20260918', 'NQU6')];
    expect(pickIbFrontMonth(list, NOW)!.contract.localSymbol).toBe('NQZ6');
    expect(pickIbFrontMonth(list, NOW, parseFuturesInput('NQH7', NOW))!.contract.localSymbol).toBe('NQH7');
  });

  it('applies market-depth insert / update / delete', () => {
    const lv: Array<[number, number]> = [];
    ibApplyDepth(lv, 0, 0, 100, 1);
    ibApplyDepth(lv, 0, 0, 101, 2);
    ibApplyDepth(lv, 1, 1, 100, 5);
    expect(lv).toEqual([[101, 2], [100, 5]]);
    ibApplyDepth(lv, 0, 2, 0, 0);
    expect(lv).toEqual([[100, 5]]);
  });

  it('runs a whole session against a fake TWS: contract → hello specs, quote-rule sides, depth, history', async () => {
    const t = new FakeTransport({ ib: { clientId: 17 } });
    const feed = new IbFeed('NQ', 0.25, t, { now: () => NOW });
    const got = collect(feed);
    feed.start();
    await wait();
    await wait();
    const api = t.conn('api');
    const reader = new IbFrameReader();
    let seen = 0;
    const next = () => {
      const out = api.written.slice(seen).flatMap((w) => (typeof w === 'string' ? [] : w[0] === 0x41 ? [['HANDSHAKE']] : reader.push(w)));
      seen = api.written.length;
      return out;
    };
    const push = (...f: string[]) => api.h.onData(ibEncode(f));
    expect(next()).toEqual([['HANDSHAKE']]);
    push('157', '20261030 10:00:00 EST');
    expect(next()).toEqual([['71', '2', '17', '']]);
    push('9', '1', '1');
    expect(next()[0].slice(0, 7)).toEqual(['9', '8', '1', '0', 'NQ', 'FUT', '']);
    push('10', '8', '1', 'NQ', 'FUT', '20261218', '0', '', 'CME', 'USD', 'NQZ6', 'NQ', 'NQ', '620731015', '0.25', '1', '20');
    push('10', '8', '1', 'NQ', 'FUT', '20270319', '0', '', 'CME', 'USD', 'NQH7', 'NQ', 'NQ', '637533450', '0.25', '1', '20');
    push('52', '1', '1');
    expect(got.hellos[0]).toMatchObject({ symbol: 'NQ', tickSize: 0.25, pointValue: 20, src: 'ib', ordersAllowed: false });
    expect(got.hellos[0].exchange).toContain('NQZ6');
    const reqs = next().map((f) => f[0]);
    expect(reqs).toEqual(['97', '97', '10', '20', '96']); // BidAsk, AllLast, depth, bars, ticks
    // Live: quote then prints at ask / bid / inside.
    push('99', '2', '3', '1761832800', '21005', '21005.25', '10', '12', '0');
    push('99', '3', '2', '1761832801', '21005.25', '3', '0', 'CME', '');
    push('99', '3', '2', '1761832802', '21005', '1', '0', 'CME', '');
    expect(got.trades.map((x) => x.side)).toEqual(['buy', 'sell']);
    // History: bars + one page of trades, then BID_ASK for the same span.
    push('17', '5', 'a', 'b', '1', '1761832740', '21000', '21010', '20990', '21005', '1500', '21001.5', '300');
    push('98', '100', '2', '1761832700', '0', '21004', '1', 'CME', '', '1761832705', '0', '21004.25', '2', 'CME', '', '1');
    const bidAskReq = next()[0];
    expect(bidAskReq[0]).toBe('96');
    expect(bidAskReq[1]).toBe('101');
    expect(bidAskReq).toContain('BID_ASK');
    push('97', '101', '1', '1761832600', '0', '21004', '21004.25', '5', '6', '1');
    expect(got.histories).toHaveLength(1);
    expect(got.histories[0].candles).toHaveLength(1);
    expect(got.histories[0].trades.map((x) => [x.price, x.side])).toEqual([
      [21004, 'sell'],
      [21004.25, 'buy'],
    ]);
    feed.stop();
    expect(next().map((f) => f[0])).toEqual(['98', '98', '11']); // cancels on stop
    expect(api.closed).toBe(true);
  });

  it('reconnects with backoff when TWS / IB Gateway drops the socket', async () => {
    const t = new FakeTransport({ ib: { clientId: 3 } });
    const feed = new IbFeed('NQ', 0.25, t, { now: () => NOW });
    const got = collect(feed);
    feed.start();
    await wait();
    await wait();
    t.conn('api').h.onState('closed');
    expect(got.statuses.at(-1)).toMatch(/^reconnecting: IB: TWS \/ IB Gateway closed the connection — retry in 1s/);
    await wait(600);
    expect(t.conns.filter((c) => c.channel === 'api')).toHaveLength(2);
    feed.stop();
    expect(t.conns.every((c) => c.closed)).toBe(true);
  });

  it('reports a missing market-data subscription instead of retrying forever', async () => {
    const t = new FakeTransport({ ib: { clientId: 1 } });
    const feed = new IbFeed('ES', 0.25, t, { now: () => NOW });
    const got = collect(feed);
    feed.start();
    await wait();
    await wait();
    const api = t.conn('api');
    const push = (...f: string[]) => api.h.onData(ibEncode(f));
    push('157', 'x');
    push('9', '1', '1');
    push('10', '8', '1', 'ES', 'FUT', '20261218', '0', '', 'CME', 'USD', 'ESZ6', 'ES', 'ES', '1', '0.25', '1', '50');
    push('52', '1', '1');
    expect(got.hellos[0].pointValue).toBe(50);
    push('4', '2', '3', '10089', 'Requested market data requires additional subscription for API.');
    expect(got.statuses.at(-1)).toMatch(/^error: .*market data subscription/);
    feed.stop();
  });
});

// ───────────────────────────── IQFeed ─────────────────────────────

describe('IQFeed text protocol', () => {
  const header = 'S,CURRENT UPDATE FIELDNAMES,Symbol,Most Recent Trade,Most Recent Trade Size,Most Recent Trade Time,Most Recent Trade Date,Bid,Bid Size,Ask,Ask Size,Total Volume,Message Contents';

  it('builds the documented commands', () => {
    expect(iqCmd.protocol()).toBe('S,SET PROTOCOL,6.2\r\n');
    expect(iqCmd.watch('@NQ#')).toBe('w@NQ#\r\n');
    expect(iqCmd.htx('@NQ#', 20000, 'T1')).toBe('HTX,@NQ#,20000,1,T1,500\r\n');
    expect(iqCmd.hix('@NQ#', 60, 2880, 'B1')).toBe('HIX,@NQ#,60,2880,1,B1,500,s\r\n');
    expect(iqCmd.selectFields()).toMatch(/^S,SELECT UPDATE FIELDS,Most Recent Trade,Most Recent Trade Size,.*,Message Contents\r\n$/);
  });

  it('splits CR LF lines across chunks', () => {
    const r = new LineReader();
    expect(r.push('Q,@NQ#,1,')).toEqual([]);
    expect(r.push('2\r\nT,20261030 09:30:00\r\nS,')).toEqual(['Q,@NQ#,1,2', 'T,20261030 09:30:00']);
  });

  it('parses the field list, trades (C/E/O) and quote updates with quote-rule sides', () => {
    const f = parseIqL1(header, []);
    expect(f.k).toBe('fields');
    const names = (f as { names: string[] }).names;
    const q = parseIqL1('Q,@NQ#,21005.25,3,09:30:00.123456,10/30/2026,21005.00,10,21005.25,12,123456,Cbav,', names);
    expect(q).toMatchObject({ k: 'update', type: 'Q', symbol: '@NQ#' });
    const v = (q as { values: Record<string, string> }).values;
    expect(iqIsTrade(v)).toBe(true);
    const inf = new QuoteSideInference();
    expect(iqTradeFromUpdate(v, inf, NOW)).toEqual({ ts: Date.UTC(2026, 9, 30, 13, 30, 0, 123), price: 21005.25, size: 3, side: 'buy' });
    const q2 = (parseIqL1('Q,@NQ#,21005.00,1,09:30:01.000000,10/30/2026,21005.00,9,21005.25,12,123457,Cba,', names) as { values: Record<string, string> }).values;
    expect(iqTradeFromUpdate(q2, inf, NOW)!.side).toBe('sell');
    expect(iqIsTrade((parseIqL1('Q,@NQ#,21005.00,1,09:30:01.000000,10/30/2026,21005.00,9,21005.25,12,123457,ba,', names) as { values: Record<string, string> }).values)).toBe(false);
    expect(parseIqL1('n,@XX#', names)).toEqual({ k: 'notFound', symbol: '@XX#' });
  });

  it('converts US Eastern times to UTC across DST', () => {
    expect(iqTradeTime('10/30/2026', '09:30:00.123456', 0)).toBe(Date.UTC(2026, 9, 30, 13, 30, 0, 123)); // EDT
    expect(iqTradeTime('12/15/2026', '09:30:00', 0)).toBe(Date.UTC(2026, 11, 15, 14, 30)); // EST
    expect(iqHistTime('2026-03-09 18:00:00')).toBe(Date.UTC(2026, 2, 9, 22, 0)); // after the March switch
    expect(easternToUtc(2026, 11, 1, 3, 0, 0)).toBe(Date.UTC(2026, 10, 1, 8, 0)); // first hours after the November switch
  });

  it('parses HTX ticks, HIX bars, end / error markers, Level 2 levels and admin stats', () => {
    expect(parseIqHist('T1,LH,2026-10-30 09:29:59.500000,21004.00,1,123000,21004.00,21004.25,987654,O,43,3D,')).toEqual({
      k: 'tick',
      id: 'T1',
      ts: Date.UTC(2026, 9, 30, 13, 29, 59, 500),
      price: 21004,
      size: 1,
      bid: 21004,
      ask: 21004.25,
    });
    expect(parseIqHist('B1,LH,2026-10-30 09:30:00,21010.00,20990.00,21000.00,21005.00,123000,1500,300,')).toEqual({
      k: 'bar',
      id: 'B1',
      bar: { t: Date.UTC(2026, 9, 30, 13, 30), o: 21000, h: 21010, l: 20990, c: 21005, v: 1500 },
    });
    expect(parseIqHist('B1,!ENDMSG!,')).toEqual({ k: 'end', id: 'B1' });
    expect(parseIqHist('T1,E,!NO_DATA!,')).toEqual({ k: 'error', id: 'T1', text: '!NO_DATA!' });
    expect(parseIqL2('2,@NQ#,MD01,21005.00,21005.25,10,12,09:30:00.000000,2026-10-30,52,09:30:00.000000,T,T,T,')).toEqual({ symbol: '@NQ#', level: 0, bid: 21005, ask: 21005.25, bidSize: 10, askSize: 12 });
    expect(parseIqStats('S,STATS,66.112.156.220,60002,1300,1,1,0,0,0,Oct 30 9:00AM,Oct 30 09:30AM,Connected,6.2.0.25,123456,1,0,0,0,0,0,')).toEqual({ connected: true, version: '6.2.0.25' });
    expect(parseIqStats('S,STATS,,,1300,0,1,0,0,0,,,Not Connected,6.2.0.25,,')!.connected).toBe(false);
  });

  it('runs a session against a fake IQConnect (Level 1 + history; Level 2 depth)', async () => {
    const t = new FakeTransport({ iqfeed: {} });
    const feed = new IqFeedFeed('NQ', 0.25, t, { now: () => NOW });
    const got = collect(feed);
    feed.start();
    await wait();
    await wait();
    const l1 = t.conn('l1');
    expect(l1.written.join('')).toBe('S,SET PROTOCOL,6.2\r\n' + iqCmd.selectFields() + 'w@NQ#\r\n');
    l1.h.onData(`S,CURRENT PROTOCOL,6.2\r\n${header}\r\n`);
    expect(got.hellos[0]).toMatchObject({ symbol: 'NQ', tickSize: 0.25, pointValue: 20, src: 'iqfeed' });
    await wait();
    const hist = t.conn('hist');
    expect(hist.written.join('')).toContain('HTX,@NQ#,20000,1,T1,500');
    hist.h.onData('B1,LH,2026-10-30 09:30:00,21010.00,20990.00,21000.00,21005.00,123000,1500,300,\r\nB1,!ENDMSG!,\r\n');
    hist.h.onData('T1,LH,2026-10-30 09:29:59.500000,21004.00,1,123000,21004.00,21004.25,987654,O,43,3D,\r\nT1,!ENDMSG!,\r\n');
    expect(got.histories[0].candles).toHaveLength(1);
    expect(got.histories[0].trades).toEqual([{ ts: Date.UTC(2026, 9, 30, 13, 29, 59, 500), price: 21004, size: 1, side: 'sell' }]);
    l1.h.onData('Q,@NQ#,21005.25,3,09:30:00.123456,10/30/2026,21005.00,10,21005.25,12,123456,Cbav,\r\n');
    expect(got.trades.map((x) => x.side)).toEqual(['buy']);
    const l2 = t.conn('l2');
    expect(l2.written.join('')).toBe('S,SET PROTOCOL,6.1\r\nw@NQ#\r\n');
    l2.h.onData('2,@NQ#,MD01,21005.00,21005.25,10,12,09:30:00.000000,2026-10-30,52,09:30:00.000000,T,T,T,\r\n');
    await wait(80);
    expect(got.books).toBeGreaterThan(0);
    feed.stop();
  });

  it('asks IQConnect to log in with placeholders only (secrets filled by the main process)', async () => {
    const t = new FakeTransport({ iqfeed: { productId: 'MY_PRODUCT', hasLogin: true, hasPassword: true } });
    const feed = new IqFeedFeed('@ES#', 0.25, t);
    feed.start();
    await wait();
    await wait();
    const admin = t.conn('admin');
    expect(admin.written.join('')).toBe('S,REGISTER CLIENT APP,MY_PRODUCT,1.0\r\nS,SET LOGINID,{{login}}\r\nS,SET PASSWORD,{{password}}\r\nS,SET SAVE LOGIN INFO,On\r\nS,SET AUTOCONNECT,On\r\nS,CONNECT\r\n');
    admin.h.onData('S,STATS,1.2.3.4,60002,1300,0,1,0,0,0,,,Connected,6.2.0.25,,\r\n');
    await wait();
    expect(() => t.conn('l1')).not.toThrow();
    feed.stop();
  });
});

// ───────────────────────────── dxFeed dxLink ─────────────────────────────

describe('dxFeed dxLink protocol', () => {
  it('builds the documented control messages (token only as a placeholder)', () => {
    expect(dxMsg.setup()).toEqual({ type: 'SETUP', channel: 0, version: '0.1-TradeMax/1.0', keepaliveTimeout: 60, acceptKeepaliveTimeout: 60 });
    expect(dxMsg.auth()).toEqual({ type: 'AUTH', channel: 0, token: '{{token}}' });
    expect(dxMsg.channelRequest(1)).toEqual({ type: 'CHANNEL_REQUEST', channel: 1, service: 'FEED', parameters: { contract: 'AUTO' } });
    expect(dxMsg.feedSetup(1).acceptDataFormat).toBe('COMPACT');
    expect(dxMsg.subscribe(1, [{ type: 'Quote', symbol: '/NQZ26:XCME' }])).toEqual({ type: 'FEED_SUBSCRIPTION', channel: 1, reset: true, add: [{ type: 'Quote', symbol: '/NQZ26:XCME' }] });
  });

  it('decodes COMPACT and FULL FEED_DATA with the negotiated field lists', () => {
    const fields = { Quote: ['eventType', 'eventSymbol', 'bidPrice', 'askPrice'] };
    const ev = parseDxFeedData(['Quote', ['Quote', '/NQZ26:XCME', 21005, 21005.25, 'Quote', '/NQZ26:XCME', 21005.25, 21005.5]], fields);
    expect(ev).toEqual([
      { eventType: 'Quote', eventSymbol: '/NQZ26:XCME', bidPrice: 21005, askPrice: 21005.25 },
      { eventType: 'Quote', eventSymbol: '/NQZ26:XCME', bidPrice: 21005.25, askPrice: 21005.5 },
    ]);
    expect(parseDxFeedData([{ eventType: 'Trade', price: 1 }], fields)).toEqual([{ eventType: 'Trade', price: 1 }]);
  });

  it('takes the TimeAndSale aggressorSide; UNDEFINED falls back to the quote rule; skips cancels / removals', () => {
    const inf = new QuoteSideInference();
    const ts = (o: Record<string, unknown>) => dxTimeAndSaleToTrade({ eventType: 'TimeAndSale', eventFlags: 0, time: 1761831000123, price: 21005, size: 2, bidPrice: 21005, askPrice: 21005.25, type: 'NEW', validTick: true, ...o }, inf);
    expect(ts({ aggressorSide: 'BUY' })!.side).toBe('buy'); // at the bid but the exchange says BUY
    expect(ts({ aggressorSide: 'SELL', price: 21005.25 })!.side).toBe('sell');
    expect(ts({ aggressorSide: 'UNDEFINED', price: 21005.25 })!.side).toBe('buy');
    expect(ts({ aggressorSide: 'BUY', type: 'CANCEL' })).toBeUndefined();
    expect(ts({ aggressorSide: 'BUY', eventFlags: DX_FLAGS.REMOVE_EVENT })).toBeUndefined();
    expect(ts({ aggressorSide: 'BUY', price: 'NaN' })).toBeUndefined();
  });

  it('tracks time-series snapshots by eventFlags', () => {
    const s = new DxSnapshot();
    expect(s.track(DX_FLAGS.SNAPSHOT_BEGIN)).toBe('history');
    expect(s.track(0)).toBe('history');
    expect(s.track(DX_FLAGS.SNAPSHOT_END)).toBe('history');
    expect(s.track(0)).toBe('live');
    const none = new DxSnapshot();
    expect(none.track(0)).toBe('live');
  });

  it('runs a session against a fake dxLink endpoint: auth, history snapshot, live aggressor trades', async () => {
    const t = new FakeTransport({ 'dxfeed:dfprime': { hasToken: true } });
    const feed = new DxFeedFeed('dxfeed:dfprime', 'DataFeed Prime (dxFeed / dxLink)', 'NQ', 0.25, t, { now: () => NOW });
    const got = collect(feed);
    feed.start();
    await wait();
    await wait();
    const ws = t.conn('ws');
    expect(ws.vendor).toBe('dxfeed:dfprime');
    const sent = () => ws.written.map((w) => JSON.parse(String(w)));
    const push = (o: unknown) => ws.h.onData(JSON.stringify(o));
    expect(sent()[0].type).toBe('SETUP');
    push({ type: 'SETUP', channel: 0, version: '1.0', keepaliveTimeout: 60, acceptKeepaliveTimeout: 60 });
    push({ type: 'AUTH_STATE', channel: 0, state: 'UNAUTHORIZED' });
    expect(sent()[1]).toEqual({ type: 'AUTH', channel: 0, token: '{{token}}' });
    push({ type: 'AUTH_STATE', channel: 0, state: 'AUTHORIZED' });
    expect(sent()[2].type).toBe('CHANNEL_REQUEST');
    push({ type: 'CHANNEL_OPENED', channel: 1, service: 'FEED', parameters: { contract: 'AUTO' } });
    expect(sent()[3].type).toBe('FEED_SETUP');
    push({ type: 'FEED_CONFIG', channel: 1, aggregationPeriod: 0.1, dataFormat: 'COMPACT' });
    expect(got.hellos[0]).toMatchObject({ symbol: 'NQ', tickSize: 0.25, pointValue: 20, exchange: 'dxFeed /NQZ26:XCME' });
    const sub = sent()[4];
    expect(sub.add.map((a: { type: string; symbol: string }) => `${a.type} ${a.symbol}`)).toEqual(['Quote /NQZ26:XCME', 'TimeAndSale /NQZ26:XCME', 'Candle /NQZ26:XCME{=1m}']);
    expect(sub.add[1].fromTime).toBe(NOW - 30 * 60_000);
    const T = (flags: number, time: number, price: number, side: string) => ['TimeAndSale', '/NQZ26:XCME', flags, time, price, 1, 21004, 21004.25, side, 'NEW', true];
    // Snapshot newest-first, as dxLink sends time series.
    push({ type: 'FEED_DATA', channel: 1, data: ['TimeAndSale', [...T(DX_FLAGS.SNAPSHOT_BEGIN, NOW - 1000, 21004.25, 'BUY'), ...T(DX_FLAGS.SNAPSHOT_END, NOW - 2000, 21004, 'SELL')]] });
    push({ type: 'FEED_DATA', channel: 1, data: ['Candle', ['Candle', '/NQZ26:XCME{=1m}', DX_FLAGS.SNAPSHOT_BEGIN | DX_FLAGS.SNAPSHOT_END, NOW - 60_000, 21000, 21010, 20990, 21005, 1500]] });
    expect(got.histories).toHaveLength(1);
    expect(got.histories[0].trades.map((x) => [x.ts, x.side])).toEqual([
      [NOW - 2000, 'sell'],
      [NOW - 1000, 'buy'],
    ]);
    expect(got.histories[0].candles).toEqual([{ t: NOW - 60_000, o: 21000, h: 21010, l: 20990, c: 21005, v: 1500 }]);
    push({ type: 'FEED_DATA', channel: 1, data: ['TimeAndSale', T(0, NOW + 1000, 21004, 'BUY')] });
    expect(got.trades).toEqual([{ ts: NOW + 1000, price: 21004, size: 1, side: 'buy' }]);
    push({ type: 'AUTH_STATE', channel: 0, state: 'UNAUTHORIZED' });
    expect(got.statuses.at(-1)).toMatch(/^error: dxFeed: the endpoint rejected the token/);
    feed.stop();
  });
});

// ───────────────────────────── Exante ─────────────────────────────

describe('Exante HTTP API 3.0', () => {
  it('parses the documented stream lines (trade, quote V3, subscription events, heartbeat)', () => {
    expect(parseExanteLine('{"timestamp":1550833075530,"symbolId":"AAPL.NASDAQ","price":"101.02","size":"42"}')).toEqual({ k: 'trade', symbolId: 'AAPL.NASDAQ', ts: 1550833075530, price: 101.02, size: 42 });
    expect(parseExanteLine('{"timestamp":1550833075530,"symbolId":"AAPL.NASDAQ","bid":[{"price":"101.02","size":"100"}],"ask":[{"price":"101.05","size":"200"}]}')).toEqual({
      k: 'quote',
      symbolId: 'AAPL.NASDAQ',
      ts: 1550833075530,
      bids: [[101.02, 100]],
      asks: [[101.05, 200]],
    });
    expect(parseExanteLine('{"timestamp":1550833075530,"symbolId":"AAPL.NASDAQ","event":"subscription_start"}')).toMatchObject({ k: 'event', event: 'subscription_start' });
    expect(parseExanteLine('{"event":"heartbeat"}')).toEqual({ k: 'event', event: 'heartbeat', symbolId: undefined, reason: undefined });
    expect(parseExanteLine('not json')).toEqual({ k: 'other' });
  });

  it('parses OHLC and classifies tick history with the quote rule', () => {
    expect(parseExanteOhlc('[{"timestamp":1550833075530,"open":"112.975","high":"113.105","low":"112.935","close":"112.965","volume":"3475756"}]')).toEqual([{ t: 1550833075530, o: 112.975, h: 113.105, l: 112.935, c: 112.965, v: 3475756 }]);
    const trades = '[{"timestamp":3,"symbolId":"X","price":"101.05","size":"1"},{"timestamp":2,"symbolId":"X","price":"101.02","size":"2"}]';
    const quotes = '[{"timestamp":1,"symbolId":"X","bid":[{"price":"101.02","size":"5"}],"ask":[{"price":"101.05","size":"5"}]}]';
    expect(exanteHistoryTrades(trades, quotes).map((x) => [x.ts, x.side])).toEqual([
      [2, 'sell'],
      [3, 'buy'],
    ]);
  });

  it('runs a session against a fake Exante API (symbol check, streams, history)', async () => {
    const responses = (p: string) => {
      if (p.startsWith('/md/3.0/symbols/')) return { status: 200, body: '{"symbolId":"NQ.CME.Z2026"}' };
      if (p.startsWith('/md/3.0/ohlc/')) return { status: 200, body: '[{"timestamp":1761832740000,"open":"21000","high":"21010","low":"20990","close":"21005","volume":"1500"}]' };
      if (p.includes('type=trades')) return { status: 200, body: '[{"timestamp":1761832700000,"symbolId":"NQ.CME.Z2026","price":"21004","size":"1"}]' };
      if (p.includes('type=quotes')) return { status: 200, body: '[{"timestamp":1761832600000,"symbolId":"NQ.CME.Z2026","bid":[{"price":"21004","size":"5"}],"ask":[{"price":"21004.25","size":"5"}]}]' };
      return { status: 404, body: '' };
    };
    const t = new FakeTransport({}, responses);
    const feed = new ExanteFeed('NQ', 0.25, t, { now: () => NOW });
    const got = collect(feed);
    feed.start();
    await wait(10);
    expect(t.requests[0]).toBe('exante /md/3.0/symbols/NQ.CME.Z2026');
    expect(got.hellos[0]).toMatchObject({ symbol: 'NQ', tickSize: 0.25, pointValue: 20 });
    const quotes = t.conn('stream', /^\/md\/3\.0\/feed\/NQ/);
    const trades = t.conn('stream', /^\/md\/3\.0\/feed\/trades\//);
    expect(quotes.path).toBe('/md/3.0/feed/NQ.CME.Z2026?level=market_depth');
    await wait(10);
    expect(got.histories[0].candles).toHaveLength(1);
    expect(got.histories[0].trades).toEqual([{ ts: 1761832700000, price: 21004, size: 1, side: 'sell' }]);
    quotes.h.onData('{"timestamp":1761832800000,"symbolId":"NQ.CME.Z2026","bid":[{"price":"21005","size":"10"}],"ask":[{"price":"21005.25","size":"12"}]}\n');
    trades.h.onData('{"timestamp":1761832801000,"symbolId":"NQ.CME.Z2026","price":"21005.25","size":"3"}\n{"timestamp":1761832802000,"symbolId":"NQ.CME.Z2026","price":"21005","size":"1"}\n');
    expect(got.trades.map((x) => x.side)).toEqual(['buy', 'sell']);
    expect(got.books).toBe(1);
    // No depth permission → falls back to best_price.
    quotes.h.onState('error', 'HTTP 403');
    expect(t.conn('stream', /level=best_price/).path).toBe('/md/3.0/feed/NQ.CME.Z2026?level=best_price');
    feed.stop();
  });
});

// ───────────────────────────── side inference + specs ─────────────────────────────

describe('side inference', () => {
  it('quote rule: at/above ask = buy, at/below bid = sell, inside = tick rule', () => {
    const inf = new QuoteSideInference();
    inf.quote(100, 100.25);
    expect(inf.side(100.25)).toBe('buy');
    expect(inf.side(100)).toBe('sell');
    expect(inf.side(100.1)).toBe('buy'); // uptick from 100
    expect(inf.side(100.05)).toBe('sell'); // downtick
  });

  it('IB history: prints before the first quote use the tick rule, later ones the quote timeline', () => {
    const t = ibClassifyHistory(
      [
        { ts: 1, price: 10, size: 1 },
        { ts: 2, price: 9, size: 1 },
        { ts: 5, price: 10, size: 1 },
      ],
      [{ ts: 4, bid: 10, ask: 10.25 }],
    );
    expect(t.map((x) => x.side)).toEqual(['buy', 'sell', 'sell']);
  });
});

describe('contract specs and vendor symbols', () => {
  it('maps CME roots to each vendor front month (calendar roll)', () => {
    expect(vendorSymbol('ib', 'NQ', NOW).symbol).toBe('NQ 202612');
    expect(vendorSymbol('iqfeed', 'NQ', NOW).symbol).toBe('@NQ#');
    expect(vendorSymbol('iqfeed', 'GC', NOW).symbol).toBe('QGC#');
    expect(vendorSymbol('iqfeed', 'CL', NOW).symbol).toBe('QCL#');
    expect(vendorSymbol('dxfeed', 'NQ', NOW).symbol).toBe('/NQZ26:XCME');
    expect(vendorSymbol('dxfeed', 'GC', NOW).symbol).toBe('/GCZ26:XCEC');
    expect(vendorSymbol('dxfeed', 'CL', NOW).symbol).toBe('/CLZ26:XNYM');
    expect(vendorSymbol('exante', 'ES', NOW).symbol).toBe('ES.CME.Z2026');
    expect(vendorSymbol('exante', 'GC', NOW).symbol).toBe('GC.COMEX.Z2026');
    // After the December roll (8 days before the 3rd Friday, 18 Dec 2026), NQ is March 2027.
    expect(contractSymbol('dxfeed', frontMonth('NQ', Date.UTC(2026, 11, 11)))).toBe('/NQH27:XCME');
    // CL rolls in the month before delivery: on 20 Nov 2026 the front is January 2027.
    expect(contractSymbol('exante', frontMonth('CL', Date.UTC(2026, 10, 20)))).toBe('CL.NYMEX.F2027');
  });

  it('accepts explicit contracts and passes vendor symbols through', () => {
    expect(vendorSymbol('iqfeed', 'NQH7', NOW).symbol).toBe('@NQH27');
    expect(vendorSymbol('exante', 'NQ 03-27', NOW).symbol).toBe('NQ.CME.H2027');
    expect(vendorSymbol('dxfeed', '/NQ:XCME', NOW)).toEqual({ symbol: '/NQ:XCME', root: 'NQ' });
    expect(vendorSymbol('exante', 'NQ.CME.Z2026', NOW).root).toBe('NQ');
    expect(rootOfVendorSymbol('QGC#')).toBe('GC');
    expect(rootOfVendorSymbol('@MNQZ26')).toBe('MNQ');
    expect(rootOfVendorSymbol('/CLF27:XNYM')).toBe('CL');
  });

  it('tick size / point value from futuresSpecs feed the auto row size and hello', () => {
    expect(futuresPointValue('NQZ6')).toBe(20);
    expect(futuresPointValue('ES')).toBe(50);
    expect(futuresPointValue('GC')).toBe(100);
    expect(futuresPointValue('CL')).toBe(1000);
    expect(vendorRowSize('iqfeed', 'QGC#')).toBe(0.1);
    expect(autoRowSize('dxfeed', '/CLZ26:XNYM')).toBe(0.01);
    expect(autoRowSize('exante', 'NQ')).toBe(0.25);
    expect(normalizeSymbol('ib', '')).toBe('NQ');
  });

  it('registry, catalog, picker and badges know every vendor kind', () => {
    for (const v of VENDOR_KINDS) {
      expect(isVendorKind(v.kind)).toBe(true);
      const f = createFeed(v.kind, 'NQ');
      expect(f?.feedKind).toBe(v.kind);
      expect(f?.hasDepth).toBe(true);
      expect(catalogEntry(v.kind)).toMatchObject({ group: v.group, checkable: false });
      // London Strategic Edge is multi-asset (forex first, side by quote rule, no forex volume); the rest are CME vendors.
      expect(fallbackSymbols(v.kind).map((s) => s.symbol)).toContain(v.kind === 'lse' ? 'EUR_USD' : 'NQ');
      expect(feedTradeQuality(v.kind)).toBe(v.kind === 'lse' ? 'estimated' : 'real');
    }
    expect(feedQualityNote('ib')).toMatch(/quote rule/);
    expect(feedQualityNote('iqfeed')).toMatch(/quote rule/);
    expect(feedQualityNote('dxfeed')).toBeUndefined();
    expect(qualityFor('trades', { kind: 'iqfeed', hasDepth: true, exactBars: 10, totalBars: 10 })).toMatchObject({ level: 'real', why: expect.stringMatching(/quote rule/) });
    expect(qualityFor('trades', { kind: 'dxfeed', hasDepth: true, exactBars: 10, totalBars: 10 }).why).toBe('Real trade-by-trade data with aggressor side.');
    // Without the desktop app the feed explains instead of throwing.
    const f = createFeed('ib', 'NQ')!;
    const st: string[] = [];
    f.onStatus((s, d) => st.push(`${s} ${d}`));
    f.start();
    expect(st[0]).toMatch(/^error .*desktop app/);
    f.stop();
  });
});

// ───────────────────────────── ATAS presets ─────────────────────────────

describe('ATAS-routed presets', () => {
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');

  it('every preset maps to the ATAS bridge feed (port 8768, feedKind atas, real badge)', () => {
    expect(ATAS_PRESETS.map((p) => p.connection)).toEqual(['Rithmic', 'Rithmic (extended)', 'CQG', 'AMP/CQG', 'StoneX-CQG', 'CTS', 'TAI-PAN']);
    for (const p of ATAS_PRESETS) {
      expect(isAtasPreset(p.kind)).toBe(true);
      const f = createFeed(p.kind, '') as AtasBridgeFeed;
      expect(f).toBeInstanceOf(AtasBridgeFeed);
      expect(f.feedKind).toBe('atas');
      expect(f.name).toBe(p.label);
      expect((f as unknown as { url(): string }).url()).toBe('ws://127.0.0.1:8768');
      expect(feedTradeQuality(p.kind)).toBe('real');
      expect(catalogEntry(p.kind)!.notes).toContain(p.connection);
      expect(html).toContain(`<option value="${p.kind}">${p.label}</option>`);
    }
    expect(atasPreset('atas:rithmic')!.label).toBe('Rithmic (via ATAS)');
    const st: string[] = [];
    const f = createAtasPresetFeed('atas:cqg')!;
    (f as unknown as { emitStatus(s: string, d?: string): void }).emitStatus('connecting');
    f.onStatus((s, d) => st.push(`${s} ${d}`));
    (f as unknown as { emitStatus(s: string, d?: string): void }).emitStatus('error', 'x');
    expect(st[0]).toMatch(/connect your "CQG" data connection/);
  });

  it('index.html lists the vendor optgroup and no Plus500 / MOEX / QUIK / Transaq connectors', () => {
    const grp = /<optgroup label="Brokers &amp; data vendors \(your account\)">([\s\S]*?)<\/optgroup>/.exec(html)![1];
    for (const v of VENDOR_KINDS) expect(grp).toContain(`<option value="${v.kind}">`);
    const options = [...html.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
    expect(options.filter((o) => /plus500|moex|quik|transaq/i.test(o))).toEqual([]);
    expect(FEED_CATALOG.filter((e) => /plus500|moex|quik|transaq/i.test(e.kind + e.label))).toEqual([]);
  });
});

// ───────────────────────────── credential store (Electron main) ─────────────────────────────

describe('vendor credential store (electron/vendorNet.cjs)', () => {
  const { createVendorNet } = require('../electron/vendorNet.cjs');
  const { encodeFrame, createFrameParser, GUID } = require('../electron/wsClient.cjs');
  const dir = mkdtempSync(join(tmpdir(), 'tmvendor-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => vi.restoreAllMocks());
  const SECRET = 'hunter2-SECRET-✓';
  const TOKEN = 'tok"en\\-SECRET';
  // Stand-in for Electron safeStorage (DPAPI): reversible, but not plaintext.
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x5a)),
    decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString('utf8'),
  };

  it('stores secrets encrypted, never returns them to the renderer and never logs them', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const events: unknown[] = [];
    const file = join(dir, 'vendor-connections.json');
    const vn = createVendorNet({ file, safeStorage, send: (ch: string, p: unknown) => events.push([ch, p]) });
    // Fake IQConnect admin port that records what TradeMax writes.
    let received = '';
    const srv = createServer((s: Socket) => s.on('data', (d) => (received += d.toString('utf8'))));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;

    expect(vn.save('iqfeed', { productId: 'PROD', login: 'mylogin', password: SECRET, adminPort: port }).ok).toBe(true);
    expect(vn.save('exante', { appId: 'app-SECRET-id', accessKey: SECRET }).ok).toBe(true);
    expect(vn.save('dxfeed:ttp', { endpoint: 'ws://127.0.0.1:1/', token: TOKEN }).ok).toBe(true);
    expect(vn.save('dxfeed', { endpoint: 'http://evil.example/' }).ok).toBe(false); // must be wss:// (or ws:// on loopback)
    expect(vn.save('exante', { baseUrl: 'https://user:pw@api-live.exante.eu' }).ok).toBe(false);
    expect(vn.save('iqfeed', { password: 'a,b' }).ok).toBe(false);

    const view = JSON.stringify(vn.view());
    expect(view).not.toContain(SECRET);
    expect(view).not.toContain('mylogin');
    expect(view).not.toContain('app-SECRET-id');
    expect(vn.view().iqfeed).toMatchObject({ productId: 'PROD', hasLogin: true, hasPassword: true });
    expect(vn.view()['dxfeed:ttp']).toMatchObject({ hasToken: true, endpoint: 'ws://127.0.0.1:1/' });
    const disk = readFileSync(file, 'utf8');
    expect(disk).not.toContain(SECRET);
    expect(disk).not.toContain('mylogin');
    expect(disk).not.toContain(Buffer.from(SECRET).toString('base64'));

    // Placeholders are filled only inside IQFeed's own login lines, on its admin connection; a placeholder anywhere
    // else refuses the whole write (the secret could otherwise be bounced back by an echoing port).
    expect(vn.open('c1', 'iqfeed', 'admin').ok).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(vn.write('c1', 'S,SET LOGINID,{{login}}\r\nS,X,{{password}}\r\n')).toBe(false);
    expect(vn.write('c1', 'S,SET LOGINID,{{login}}\r\nS,SET PASSWORD,{{password}}\r\nS,CONNECT\r\n')).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(received).toBe(`S,SET LOGINID,mylogin\r\nS,SET PASSWORD,${SECRET}\r\nS,CONNECT\r\n`);
    vn.close('c1');

    // Exante path validation and errors carry no secret.
    expect(await vn.request('exante', '/trade/3.0/orders')).toEqual({ status: 0, body: 'invalid Exante path' });
    expect(vn.open('c2', 'exante', 'stream', { path: '/md/3.0/feed/../../trade' }).ok).toBe(false);
    expect(vn.open('c3', 'ib', 'ws').ok).toBe(false);

    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).not.toContain(SECRET);
    // Forget secrets.
    expect(vn.save('iqfeed', { password: null }).ok).toBe(true);
    expect(vn.view().iqfeed.hasPassword).toBe(false);
    srv.close();
    vn.closeAll();
  });

  it('dxLink token goes only inside the AUTH frame (JSON-escaped), not in the URL', async () => {
    let upgradeUrl = '';
    let frames: string[] = [];
    const http = createHttpServer();
    http.on('upgrade', (req, sock) => {
      upgradeUrl = req.url ?? '';
      const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + GUID).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      const parse = createFrameParser((op: number, _fin: boolean, payload: Buffer) => {
        if (op !== 1) return;
        frames.push(payload.toString('utf8'));
        sock.write(encodeFrame(1, Buffer.from(JSON.stringify({ type: 'AUTH_STATE', channel: 0, state: 'AUTHORIZED' })), false));
      });
      sock.on('data', parse);
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as AddressInfo).port;
    const events: Array<[string, { id: string; data?: unknown; state?: string }]> = [];
    const vn = createVendorNet({ file: join(dir, 'ws.json'), safeStorage, send: (ch: string, p: { id: string }) => events.push([ch, p]) });
    expect(vn.save('dxfeed', { endpoint: `ws://127.0.0.1:${port}/dxlink-ws`, token: TOKEN }).ok).toBe(true);
    expect(vn.open('w1', 'dxfeed', 'ws').ok).toBe(true);
    for (let i = 0; i < 50 && !events.some((e) => e[1].state === 'open'); i++) await new Promise((r) => setTimeout(r, 20));
    vn.write('w1', JSON.stringify(dxMsg.auth()));
    for (let i = 0; i < 50 && !events.some((e) => e[0] === 'vendor-data'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(upgradeUrl).toBe('/dxlink-ws');
    expect(JSON.parse(frames[0])).toEqual({ type: 'AUTH', channel: 0, token: TOKEN });
    expect(events.find((e) => e[0] === 'vendor-data')![1].data).toContain('AUTHORIZED');
    vn.closeAll();
    http.close();
    frames = [];
  });
});

describe('vendorNet hardening (audit)', () => {
  it('refuses connections to TradeMax’s own ports, IB internet hosts and non-login secret fills', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createRequire } = await import('node:module');
    const { createVendorNet } = createRequire(import.meta.url)('../electron/vendorNet.cjs') as { createVendorNet: (o: unknown) => any };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-vn-'));
    const vn = createVendorNet({ file: path.join(dir, 'v.json'), send: () => {}, reservedPorts: () => [8766] });
    // IQFeed aimed at the MT5 listener port: refused before any socket opens.
    expect(vn.save('iqfeed', { adminPort: 8766, login: 'me', password: 'pw' }).ok).toBe(true);
    expect(vn.open('a1', 'iqfeed', 'admin')).toMatchObject({ ok: false });
    // IB only on this PC / the local network.
    expect(vn.save('ib', { host: 'example.com' }).ok).toBe(false);
    expect(vn.save('ib', { host: '192.168.1.20' }).ok).toBe(true);
    // A name that only LOOKS private (prefix / suffix) is not an IP literal: refused.
    expect(vn.save('ib', { host: '10.evil.example' }).ok).toBe(false);
    expect(vn.save('ib', { host: '192.168.1.evil.example' }).ok).toBe(false);
    expect(vn.save('ib', { host: 'tws.local' }).ok).toBe(false);
    expect(vn.save('ib', { host: '169.254.169.254' }).ok).toBe(false);
    // Without OS encryption nothing readable reaches the disk.
    expect(fs.readFileSync(path.join(dir, 'v.json'), 'utf8')).not.toMatch(/cHc=|"pw"/);
    vn.closeAll();
  });

  it('isPrivateHost accepts only localhost and private IP literals; raw-socket vendors are listed for the web build', async () => {
    const { createRequire } = await import('node:module');
    const { isPrivateHost, RAW_SOCKET_VENDORS } = createRequire(import.meta.url)('../electron/vendorNet.cjs') as { isPrivateHost: (h: string) => boolean; RAW_SOCKET_VENDORS: string[] };
    for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', '10.1.2.3', '172.16.0.9', '192.168.0.1', '169.254.10.1', 'fd00::1', '::ffff:10.0.0.1']) expect(isPrivateHost(h)).toBe(true);
    for (const h of ['10.evil.example', '172.16.evil.example', 'x.local', 'fc00.evil.com', '8.8.8.8', '172.32.0.1', '169.254.169.254', '::ffff:8.8.8.8', 'example.com']) expect(isPrivateHost(h)).toBe(false);
    expect(RAW_SOCKET_VENDORS).toEqual(expect.arrayContaining(['ib', 'iqfeed', 'lmax', 'cboefx']));
  });
});
