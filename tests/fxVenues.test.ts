import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { encodeFix, FixDecoder, FixSession, groupEntries, parseFixTime, SOH } from '../src/feeds/venue/fix';
import { venueComparison, VenueBook, VenueStream } from '../src/feeds/venue/normalize';
import { detectColumns, parseFileTime, parseVenueFile } from '../src/feeds/venue/venueFile';
import { SideCodeCalibrator } from '../src/feeds/venue/normalize';
import { entryTime, FixVenueFeed, parseSnapshot } from '../src/feeds/venue/fixVenueFeed';
import { VENUE_PROFILES, venueInstrument } from '../src/feeds/venue/venueProfiles';
import type { VendorConnHandlers, VendorTransport } from '../src/feeds/vendors/common';
import type { Trade, BookSnapshot } from '../src/core/types';

const lmax = VENUE_PROFILES.find((p) => p.venue === 'lmax')!;
const cboe = VENUE_PROFILES.find((p) => p.venue === 'cboefx')!;

const require = createRequire(import.meta.url);
const { fillFixLogon } = require('../electron/fixLogon.cjs') as { fillFixLogon: (t: string, s: { username?: string; password?: string }) => string | undefined };

const fix = (type: string, fields: Array<[number, string | number]>) => encodeFix('FIX.4.4', type, fields);
const bar = (s: string) => s.split(SOH).join('|');

describe('FIX codec', () => {
  it('encodes BodyLength and CheckSum per the FIX spec', () => {
    const m = fix('0', [[49, 'A'], [56, 'B'], [34, 1], [52, '20000101-00:00:00.000']]);
    const body = `35=0${SOH}49=A${SOH}56=B${SOH}34=1${SOH}52=20000101-00:00:00.000${SOH}`;
    expect(m.startsWith(`8=FIX.4.4${SOH}9=${body.length}${SOH}`)).toBe(true);
    let sum = 0;
    for (const ch of m.slice(0, m.indexOf('10='))) sum = (sum + ch.charCodeAt(0)) % 256;
    expect(m.endsWith(`10=${String(sum).padStart(3, '0')}${SOH}`)).toBe(true);
  });

  it('decodes split chunks, skips garbage and bad checksums', () => {
    const a = fix('0', [[34, 1]]);
    const b = fix('1', [[34, 2], [112, 'X']]);
    const bad = a.replace(/10=\d{3}/, '10=000');
    const d = new FixDecoder();
    const stream = `junk${bad}${a}${b}`;
    const out = [...d.push(stream.slice(0, 17)), ...d.push(stream.slice(17, 40)), ...d.push(stream.slice(40))];
    expect(out.map((m) => m.type)).toEqual(['0', '1']);
    expect(out[1].get(112)).toBe('X');
    expect(d.bad).toBeGreaterThan(0);
  });

  it('splits repeating groups', () => {
    const m = new FixDecoder().push(fix('X', [[262, 'r'], [268, 2], [279, 0], [269, 0], [270, '1.1'], [271, 5], [279, 2], [269, 1], [270, '1.2'], [271, 0], [9999, 'tail']]))[0];
    const g = groupEntries(m, 268, 279, new Set([279, 269, 270, 271]));
    expect(g.length).toBe(2);
    expect(g[0].get(270)).toBe('1.1');
    expect(g[1].get(279)).toBe('2');
  });

  it('parses FIX timestamps with sub-ms precision', () => {
    expect(parseFixTime('20260102-03:04:05.123456')).toBe(Date.UTC(2026, 0, 2, 3, 4, 5, 123));
    expect(parseFixTime('03:04:05', '20260102')).toBe(Date.UTC(2026, 0, 2, 3, 4, 5));
  });
});

describe('FIX session', () => {
  function pair() {
    let t = 1_000_000;
    const sent: string[] = [];
    const events: string[] = [];
    const s = new FixSession(
      { beginString: 'FIX.4.4', senderCompId: 'ME', targetCompId: 'VENUE', heartBtIntSec: 30, logonFields: [[553, '{{username}}'], [554, '{{password}}']], resetOnLogon: true },
      { send: (x) => sent.push(x), onAppMessage: (m) => events.push(`app:${m.type}`), onLoggedOn: () => events.push('on'), onDown: (r, f) => events.push(`down:${f}:${r}`) },
      () => t,
    );
    let seq = 1;
    const inbound = (type: string, f: Array<[number, string | number]> = []) => s.receive(fix(type, [[49, 'VENUE'], [56, 'ME'], [34, seq++], [52, '20260101-00:00:00.000'], ...f]));
    return { s, sent, events, inbound, adv: (ms: number) => (t += ms), setSeq: (n: number) => (seq = n) };
  }

  it('logs on with placeholders only, answers test requests and heartbeats', () => {
    const p = pair();
    p.s.logon();
    expect(bar(p.sent[0])).toContain('|35=A|');
    expect(bar(p.sent[0])).toContain('|553={{username}}|554={{password}}|');
    expect(bar(p.sent[0])).toContain('|141=Y|');
    p.inbound('A');
    expect(p.events).toEqual(['on']);
    p.inbound('1', [[112, 'ping']]);
    expect(bar(p.sent.at(-1)!)).toContain('|35=0|');
    expect(bar(p.sent.at(-1)!)).toContain('|112=ping|');
    p.adv(31_000);
    p.s.tick();
    expect(p.sent.some((x) => bar(x).includes('|35=0|') && !bar(x).includes('112='))).toBe(true);
    p.s.dispose();
  });

  it('sends a test request on silence and drops a dead session', () => {
    const p = pair();
    p.s.logon();
    p.inbound('A');
    p.adv(37_000);
    p.s.tick();
    expect(p.sent.some((x) => bar(x).includes('|35=1|'))).toBe(true);
    p.adv(40_000);
    p.s.tick();
    expect(p.events.at(-1)).toMatch(/^down:false:no heartbeat/);
  });

  it('reports gaps (to re-request a snapshot) and handles logout', () => {
    const p = pair();
    let gap = false;
    p.s.onGap = () => (gap = true);
    p.s.logon();
    p.inbound('A');
    p.setSeq(5);
    p.inbound('W');
    expect(gap).toBe(true);
    expect(p.sent.some((x) => bar(x).includes('|35=2|') && bar(x).includes('|7=2|'))).toBe(true);
    p.inbound('5', [[58, 'maintenance']]);
    expect(p.events.at(-1)).toBe('down:false:venue logout: maintenance');
  });

  it('answers a ResendRequest with a proper gap fill that does not consume the outbound sequence', () => {
    const p = pair();
    p.s.logon(); // our 34=1
    p.inbound('A');
    p.adv(31_000);
    p.s.tick(); // heartbeat, our 34=2
    p.inbound('2', [[7, 1], [16, 0]]);
    const gf = bar(p.sent.at(-1)!);
    expect(gf).toContain('|35=4|');
    expect(gf).toContain('|34=1|');
    expect(gf).toContain('|43=Y|');
    expect(gf).toContain('|123=Y|');
    expect(gf).toContain('|36=3|');
    expect(gf).toMatch(/\|122=/);
    // The next real message still uses 3.
    p.inbound('1', [[112, 'x']]);
    expect(bar(p.sent.at(-1)!)).toContain('|34=3|');
  });

  it('drops possible duplicates it already processed instead of applying them twice', () => {
    const p = pair();
    p.s.logon();
    p.inbound('A'); // 1
    p.inbound('X'); // 2
    p.setSeq(2);
    p.inbound('X', [[43, 'Y']]); // resent 2
    expect(p.events.filter((e) => e === 'app:X')).toHaveLength(1);
    expect(p.events.some((e) => e.startsWith('down'))).toBe(false);
  });

  it('decodes raw bytes one char per byte (0x80–0x9F kept, checksum intact)', async () => {
    const { bytesToFixText } = await import('../src/feeds/venue/fix');
    const m = fix('X', [[34, 1], [58, '\u0080\u0099é']]);
    const bytes = Uint8Array.from(m, (c) => c.charCodeAt(0));
    expect(bytesToFixText(bytes)).toBe(m);
    expect(new FixDecoder().push(bytesToFixText(bytes.buffer))).toHaveLength(1);
  });

  it('treats a logout before logon as a refused login (no retry)', () => {
    const p = pair();
    p.s.logon();
    p.inbound('5', [[58, 'Invalid credentials']]);
    expect(p.events.at(-1)).toBe('down:true:venue logout: Invalid credentials');
  });
});

describe('fixLogon (main process)', () => {
  const logon = fix('A', [[49, 'ME'], [56, 'V'], [34, 1], [52, '20260101-00:00:00.000'], [98, 0], [108, 30], [553, '{{username}}'], [554, '{{password}}']]);

  it('fills the logon and recomputes length and checksum', () => {
    const out = fillFixLogon(logon, { username: 'alice', password: 's3cr=t' })!;
    expect(bar(out)).toContain('|553=alice|554=s3cr=t|');
    const m = new FixDecoder().push(out);
    expect(m.length).toBe(1);
    expect(m[0].get(554)).toBe('s3cr=t');
  });

  it('refuses placeholders anywhere else, passes other messages unchanged', () => {
    const hb = fix('0', [[34, 2]]);
    expect(fillFixLogon(hb, {})).toBe(hb);
    expect(fillFixLogon(fix('V', [[262, '{{password}}']]), { password: 'p' })).toBeUndefined();
    expect(fillFixLogon(fix('A', [[58, '{{password}}']]), { password: 'p' })).toBeUndefined();
    expect(fillFixLogon(logon + logon, { username: 'a', password: 'b' })).toBeUndefined();
    expect(fillFixLogon(logon, { username: 'a' })).toBeUndefined();
  });
});

describe('normalisation layer', () => {
  const base = { venue: 'lmax' as const, instrument: 'EUR/USD', tsRecv: 1, source: 't' };

  it('keeps level-2 and level-3 books per venue', () => {
    const b = new VenueBook('cboefx');
    const o = { ...base, venue: 'cboefx' as const, kind: 'order' as const };
    b.apply({ ...o, tsVenue: 1, action: 'add', id: 'a', side: 'bid', price: 1.1, size: 1e6 });
    b.apply({ ...o, tsVenue: 2, action: 'add', id: 'b', side: 'bid', price: 1.1, size: 2e6 });
    b.apply({ ...o, tsVenue: 3, action: 'add', id: 'c', side: 'ask', price: 1.1002, size: 1e6 });
    expect(b.bids.get(1.1)).toBe(3e6);
    expect(b.bidOrders.get(1.1)).toBe(2);
    b.apply({ ...o, tsVenue: 4, action: 'change', id: 'a', price: NaN, size: 5e5 });
    expect(b.bids.get(1.1)).toBe(2.5e6);
    b.apply({ ...o, tsVenue: 5, action: 'delete', id: 'b', price: NaN, size: 0 });
    expect(b.bids.get(1.1)).toBe(5e5);
    expect(b.bidOrders.get(1.1)).toBe(1);
    expect(b.snapshot().asks[0]).toEqual([1.1002, 1e6]);
  });

  it('uses the venue aggressor side when given, infers it otherwise and says so', () => {
    const s = new VenueStream('lmax');
    s.push({ ...base, tsVenue: 1, kind: 'snapshot', bids: [[1.1, 1e6]], asks: [[1.1002, 1e6]] });
    const real = s.push({ ...base, tsVenue: 2, kind: 'trade', price: 1.1, size: 1e5, side: 'buy', id: 't1' })!;
    expect(real).toMatchObject({ side: 'buy', sideSource: 'venue', venue: 'lmax' });
    expect(s.push({ ...base, tsVenue: 2, kind: 'trade', price: 1.1, size: 1e5, side: 'buy', id: 't1' })).toBeUndefined();
    const inf = s.push({ ...base, tsVenue: 3, kind: 'trade', price: 1.1002, size: 1e5 })!;
    expect(inf).toMatchObject({ side: 'buy', sideSource: 'inferred' });
    expect(s.venueSideShare()).toBe(0.5);
  });

  it('compares venues side by side without merging their books', () => {
    const a = new VenueBook('lmax');
    const b = new VenueBook('ebs');
    a.apply({ ...base, tsVenue: 1, kind: 'snapshot', bids: [[1.1, 1], [1.0999, 2]], asks: [[1.1001, 3]] });
    b.apply({ ...base, venue: 'ebs', tsVenue: 1, kind: 'snapshot', bids: [[1.10005, 4]], asks: [[1.1001, 1]] });
    const rows = venueComparison([a, b], 0.0002);
    expect(rows.map((r) => r.venue)).toEqual(['lmax', 'ebs']);
    expect(rows[0].bidDepth).toBe(3);
    expect(rows[1].spread).toBeCloseTo(0.00005, 10);
  });
});

describe('venue history files', () => {
  it('maps common vendor column names', () => {
    const c = detectColumns(['Timestamp', 'Bid Price', 'Bid Size', 'Ask Price', 'Ask Size']);
    expect(c).toMatchObject({ ts: 0, bid: 1, bidSize: 2, ask: 3, askSize: 4 });
  });

  it('parses ns / µs / ISO / FIX-style times', () => {
    expect(parseFileTime('1767225600123456789')).toBe(1767225600123);
    expect(parseFileTime('2026-01-01 00:00:00.123456')).toBe(Date.UTC(2026, 0, 1, 0, 0, 0, 123));
    expect(parseFileTime('20260101-00:00:01.5')).toBe(Date.UTC(2026, 0, 1, 0, 0, 1, 500));
  });

  it('turns a mixed quotes / trades / order-event file into venue events', () => {
    const csv = [
      'timestamp,type,order_id,side,price,size,bid,ask,bid_size,ask_size,trade_id',
      '2026-01-01T00:00:00.000Z,quote,,,,,1.1000,1.1002,1000000,2000000,',
      '2026-01-01T00:00:00.100Z,add,o1,bid,1.0999,500000,,,,,',
      '2026-01-01T00:00:00.200Z,trade,,buy,1.1002,250000,,,,,T1',
      '2026-01-01T00:00:00.300Z,delete,o1,bid,,,,,,,',
    ].join('\n');
    const r = parseVenueFile(csv, 'cboefx', 'EUR/USD');
    expect(r.kinds).toEqual({ snapshot: 1, order: 2, trade: 1 });
    const s = new VenueStream('cboefx');
    const trades = r.events.map((e) => s.push(e)).filter(Boolean);
    expect(trades[0]).toMatchObject({ side: 'buy', sideSource: 'venue', price: 1.1002 });
    expect(s.book.bids.has(1.0999)).toBe(false);
  });

  it('reads Cboe DataShop ITCH order events (US Eastern time, S/N/C, 1 bid / 2 ask)', () => {
    const csv = ['Timestamp,Event ID,Event Type,Bid/Ask,Price,Quantity', '2026-01-05 03:00:00.000,1,S,1,1.1000,1000000', '2026-01-05 03:00:00.000,2,S,2,1.1002,2000000', '2026-01-05 03:00:00.250,3,N,1,1.1001,500000', '2026-01-05 03:00:00.500,1,C,1,1.1000,1000000'].join('\n');
    const r = parseVenueFile(csv, 'file', 'EUR/USD', { fileName: 'C:/data/tks_ny_2026-01-05_EURUSD.csv' });
    expect(r.preset).toBe('cboe-itch');
    expect(r.events[0].tsVenue).toBe(Date.UTC(2026, 0, 5, 8, 0, 0)); // 03:00 New York (EST) = 08:00 UTC
    const s = new VenueStream('cboefx');
    for (const e of r.events) s.push(e);
    expect(s.book.bestBid()).toBe(1.1001);
    expect(s.book.bids.has(1.1)).toBe(false);
    expect(s.book.bestAsk()).toBe(1.1002);
  });

  it('reads Cboe DataShop trades with the aggressor side', () => {
    const r = parseVenueFile('Timestamp,Aggressor Side,Price,Qty\n2026-07-01 10:00:00.000,S,1.1,1000000', 'file', 'EUR/USD');
    expect(r.preset).toBe('cboe-trades');
    expect(r.events[0]).toMatchObject({ kind: 'trade', side: 'sell', venue: 'cboefx', tsVenue: Date.UTC(2026, 6, 1, 14, 0, 0) });
  });

  it('reads EBS DataMine Level 2 slices and paid / given deals, filtered to one pair', () => {
    const csv = [
      'Date,Time,Pair,Event Type,Side,Distance,Price,Amount,Quote Count,Total Amount',
      '20260105,08:00:00.100,EUR/USD,Q,0,1,1.1000,5,3,5',
      '20260105,08:00:00.100,EUR/USD,Q,0,2,1.0999,7,2,12',
      '20260105,08:00:00.100,EUR/USD,Q,1,1,1.1001,4,1,4',
      '20260105,08:00:00.100,USD/JPY,Q,0,1,150.00,9,1,9',
      '20260105,08:00:00.150,EUR/USD,D,1,0,1.1001,2,0,0',
      '20260105,08:00:00.200,EUR/USD,Q,0,1,1.1001,1,1,1',
    ].join('\n');
    const r = parseVenueFile(csv, 'file', 'EURUSD');
    expect(r.preset).toBe('ebs-l2');
    expect(r.instruments).toEqual(['EUR/USD', 'USD/JPY']);
    expect(r.kinds).toEqual({ snapshot: 2, trade: 1 });
    const s = new VenueStream('ebs');
    const out = r.events.map((e) => s.push(e)).filter(Boolean);
    expect(out[0]).toMatchObject({ side: 'buy', size: 2, sideSource: 'venue' });
    expect(s.book.snapshot().bids).toEqual([[1.1001, 1]]);
    expect(r.events[0]).toMatchObject({ kind: 'snapshot', bidOrders: [3, 2], askOrders: [1] });
  });

  it('reads EBS DataMine ticks (quotes without size, deals without amount)', () => {
    const r = parseVenueFile('Date,Time,Pair,Event Type,Bid,Offer,Side,Last Trade\n20260105,08:00:00,EUR/USD,Q,1.1000,1.1001,,\n20260105,08:00:01,EUR/USD,D,,,G,1.1000', 'file', '');
    expect(r.preset).toBe('ebs-tick');
    const s = new VenueStream('ebs');
    const out = r.events.map((e) => s.push(e)).filter(Boolean);
    expect(s.book.bestAsk()).toBe(1.1001);
    expect(out[0]).toMatchObject({ side: 'sell', size: 1 });
  });

  it('reads a plain prints file (ts, price, qty, aggressor)', () => {
    const r = parseVenueFile('time,price,qty,aggressor\n1767225600000,1.1,100000,S\n1767225601000,1.1001,200000,B', 'lmax');
    expect(r.events.map((e) => (e.kind === 'trade' ? e.side : '?'))).toEqual(['sell', 'buy']);
  });
});

describe('venue dialects', () => {
  const members = new Set([279, 269, 270, 271, 272, 273, 278, 346, 54, 2446, 274]);
  const dec = (s: string) => new FixDecoder().push(s)[0];

  it('names instruments the venue way', () => {
    expect(venueInstrument(lmax, '4001')?.fields).toEqual([[48, '4001'], [22, '8']]);
    expect(venueInstrument(lmax, 'EUR/USD')).toBeUndefined(); // LMAX ids are not guessed
    expect(venueInstrument(cboe, 'eurusd')?.fields).toEqual([[55, 'EUR/USD']]);
  });

  it('LMAX full refresh → one book snapshot; an empty W (suspension) clears it', () => {
    const w = dec(encodeFix('FIX.4.4', 'W', [[34, 2], [52, '20260105-08:00:00.000'], [48, '4001'], [268, 3], [269, 0], [270, '1.1'], [271, 10], [269, 0], [270, '1.0999'], [271, 20], [269, 1], [270, '1.1001'], [271, 5]]));
    const ev = parseSnapshot(w, lmax, members, 0);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: 'snapshot', bids: [[1.1, 10], [1.0999, 20]], asks: [[1.1001, 5]], source: 'FIX:W' });
    const empty = parseSnapshot(dec(encodeFix('FIX.4.4', 'W', [[34, 3], [48, '4001'], [268, 0]])), lmax, members, 0);
    expect(empty[0]).toMatchObject({ kind: 'snapshot', bids: [], asks: [] });
  });

  it('Cboe FX ticker message → trades only (book untouched), New York trade-date time', () => {
    const w = dec(encodeFix('FIX.4.2', 'W', [[34, 9], [55, 'EUR/USD'], [268, 1], [269, 'B'], [270, '1.1'], [271, 1000000], [272, '20260106'], [273, '17:30:00.000'], [274, '0']]));
    const ev = parseSnapshot(w, cboe, members, 0);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: 'trade', sideCode: 'B' });
    // Trade date 2026-01-06 at 17:30 New York = 2026-01-05 17:30 EST = 22:30 UTC
    expect(ev[0].tsVenue).toBe(Date.UTC(2026, 0, 5, 22, 30, 0));
    expect(entryTime(new Map([[272, '20260106'], [273, '09:00:00']]), w, cboe)).toBe(Date.UTC(2026, 0, 6, 14, 0, 0));
  });

  it('learns undocumented bought / sold codes from unambiguous prints only', () => {
    const c = new SideCodeCalibrator();
    for (let i = 0; i < 29; i++) {
      expect(c.side('X', 'buy')).toBeUndefined();
      c.side('Y', 'sell');
    }
    c.side('X', 'buy');
    expect(c.side('Y', 'sell')).toBe('sell');
    expect(c.side('X', undefined)).toBe('buy'); // inside the spread: the venue code decides now
    const noisy = new SideCodeCalibrator();
    for (let i = 0; i < 40; i++) noisy.side('Z', i % 2 ? 'buy' : 'sell');
    expect(noisy.map).toBeUndefined();
  });
});

describe('FixVenueFeed against a simulated venue', () => {
  it('logs on, subscribes, builds the venue book and logs out — without seeing a secret', async () => {
    const sent: string[] = [];
    let h!: VendorConnHandlers;
    const transport: VendorTransport = {
      open: (vendor, channel, handlers) => {
        expect([vendor, channel]).toEqual(['lmax', 'fix']);
        h = handlers;
        queueMicrotask(() => h.onState('open'));
        return { write: (d) => sent.push(String(d)), close: () => {} };
      },
      request: async () => ({ status: 0, body: '' }),
      settings: async () => ({ host: 'fix-marketdata.london-demo.lmax.com', senderCompId: 'me', targetCompId: 'LMXBDM', heartBtInt: 30, depth: 5, hasUsername: true, hasPassword: true }),
    };
    const feed = new FixVenueFeed(lmax, '4001', 0.00001, transport);
    const books: BookSnapshot[] = [];
    const trades: Trade[] = [];
    const statuses: string[] = [];
    feed.onBook((b) => books.push(b));
    feed.onTrade((t) => trades.push(t));
    feed.onStatus((s, d) => statuses.push(`${s}:${d ?? ''}`));
    feed.start();
    await new Promise((r) => setTimeout(r, 10));
    expect(bar(sent[0])).toContain('|35=A|49=me|56=LMXBDM|');
    expect(bar(sent[0])).toContain('|553={{username}}|554={{password}}|');
    let seq = 1;
    const venue = (type: string, f: Array<[number, string | number]>) => h.onData(encodeFix('FIX.4.4', type, [[49, 'LMXBDM'], [56, 'me'], [34, seq++], [52, '20260105-08:00:00.000'], ...f]));
    venue('A', [[98, 0], [108, 30]]);
    const req = bar(sent.find((x) => bar(x).includes('|35=V|'))!);
    expect(req).toContain('|263=1|264=5|265=0|267=2|269=0|269=1|146=1|48=4001|22=8|');
    venue('W', [[48, '4001'], [268, 2], [269, 0], [270, '1.1'], [271, 10], [269, 1], [270, '1.1002'], [271, 3]]);
    await new Promise((r) => setTimeout(r, 150));
    expect(books.at(-1)).toMatchObject({ bids: [[1.1, 10]], asks: [[1.1002, 3]] });
    expect(feed.stream.venue).toBe('lmax');
    venue('Y', [[262, 'x'], [281, 0], [58, 'Unknown symbol']]);
    expect(statuses.at(-1)).toMatch(/^error:.*rejected \(Unknown symbol\)/);
    feed.stop();
    expect(trades).toHaveLength(0);
    expect(sent.join('')).not.toMatch(/password=|554=[^{]/);
  });
});

describe('main-process FIX connection (vendorNet) against a local simulator', () => {
  it('stores secrets encrypted-or-sealed, fills only the Logon, recomputes checksum, refuses other placeholders', async () => {
    const net = await import('node:net');
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createVendorNet } = require('../electron/vendorNet.cjs') as { createVendorNet: (o: unknown) => any };
    const got: string[] = [];
    const server = net.createServer((sock) => {
      sock.setEncoding('latin1');
      sock.on('data', (d: string) => got.push(d));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-fix-'));
    const events: string[] = [];
    const vn = createVendorNet({ file: path.join(dir, 'v.json'), send: (ch: string, p: { state?: string }) => events.push(`${ch}:${p.state ?? ''}`) });
    expect(vn.save('lmax', { host: '127.0.0.1', port, tls: false, senderCompId: 'me', targetCompId: 'LMXBDM', username: 'alice', password: 'pa55' }).ok).toBe(true);
    const view = vn.view().lmax;
    expect(view.hasPassword).toBe(true);
    expect(JSON.stringify(vn.view())).not.toContain('pa55');
    expect(fs.readFileSync(path.join(dir, 'v.json'), 'utf8')).not.toContain('pa55');
    expect(vn.open('c1', 'lmax', 'fix').ok).toBe(true);
    for (let i = 0; i < 50 && !events.includes('vendor-state:open'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(events).toContain('vendor-state:open');
    const logon = encodeFix('FIX.4.4', 'A', [[49, 'me'], [56, 'LMXBDM'], [34, 1], [52, '20260101-00:00:00.000'], [98, 0], [108, 30], [141, 'Y'], [553, '{{username}}'], [554, '{{password}}']]);
    expect(vn.write('c1', logon)).toBe(true);
    expect(vn.write('c1', encodeFix('FIX.4.4', 'V', [[262, '{{password}}']]))).toBe(false);
    for (let i = 0; i < 50 && !got.join('').includes('10='); i++) await new Promise((r) => setTimeout(r, 20));
    const msgs = new FixDecoder().push(got.join(''));
    expect(msgs).toHaveLength(1);
    expect(msgs[0].get(553)).toBe('alice');
    expect(msgs[0].get(554)).toBe('pa55');
    // An internet host needs TLS (the login would otherwise travel in the clear).
    expect(vn.save('lmax', { host: 'evil.example.com' }).ok).toBe(false);
    // Moving the host to a non-LMAX address drops every stored secret not re-entered in the same save — even when
    // one new secret comes with it.
    expect(vn.save('lmax', { host: 'evil.example.com', tls: true, username: 'mallory' }).ok).toBe(true);
    expect(vn.view().lmax.hasPassword).toBe(false);
    expect(vn.view().lmax.hasUsername).toBe(true);
    vn.closeAll();
    server.close();
  });
});

describe('forex price precision on the chart axis', () => {
  it('labels a forex range with enough decimals, keeps 2 for coarse ranges', async () => {
    const { priceScale } = await import('../src/core/chartTypes');
    expect(priceScale({ mode: 'auto', pMin: 1.0985, pMax: 1.1005, top: 0, bottom: 400 }).label(1.09975)).toBe('1.0998');
    expect(priceScale({ mode: 'auto', pMin: 1.1, pMax: 1.1002, top: 0, bottom: 400 }).label(1.10006)).toBe('1.10006');
    expect(priceScale({ mode: 'auto', pMin: 60000, pMax: 61000, top: 0, bottom: 400 }).label(60500)).toBe('60500.00');
  });
});
