import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { AddressInfo, createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { BookSnapshot, Trade } from '../src/core/types';
import { databentoAvailableEnd, databentoPx, databentoRangePath, databentoTsMs, parseDatabentoBars, parseDatabentoTrades } from '../src/feeds/history';
import { catalogEntry } from '../src/feeds/health';
import { mboSourceOf } from '../src/feeds/mbo';
import { createFeed } from '../src/feeds/registry';
import { DatabentoFeed, databentoSymbol, DbnStreamDecoder, START_SESSION, subscriptionLine } from '../src/feeds/vendors/databento';
import type { VendorConnHandlers, VendorTransport } from '../src/feeds/vendors/common';
import { vendorPickerSymbols, vendorRowSize } from '../src/feeds/vendors';
import type { MboEvent } from '../src/indicators/stopsTracker';

const require = createRequire(import.meta.url);
const dbl = require('../electron/databentoLive.cjs');

// A made-up key in Databento's format — never a real one.
const FAKE_KEY = 'db-TESTKEY0000000000000000000ABCDE';

// ───────────────────────────── DBN builders (synthetic records) ─────────────────────────────

const NS = (ms: number) => BigInt(Math.round(ms * 1000)) * 1_000n;
const FP = (p: number) => BigInt(Math.round(p * 1e9));
const UNDEF = 9223372036854775807n;

function header(len: number, rtype: number, inst: number, tsMs: number): { b: Uint8Array; dv: DataView } {
  const b = new Uint8Array(len);
  const dv = new DataView(b.buffer);
  b[0] = len / 4;
  b[1] = rtype;
  dv.setUint16(2, 1, true);
  dv.setUint32(4, inst, true);
  dv.setBigUint64(8, NS(tsMs), true);
  return { b, dv };
}

function tradeRec(inst: number, tsMs: number, price: number, size: number, side: 'A' | 'B' | 'N'): Uint8Array {
  const { b, dv } = header(48, 0x00, inst, tsMs);
  dv.setBigInt64(16, FP(price), true);
  dv.setUint32(24, size, true);
  b[28] = 'T'.charCodeAt(0);
  b[29] = side.charCodeAt(0);
  return b;
}

function mbp10Rec(inst: number, tsMs: number, bids: Array<[number, number]>, asks: Array<[number, number]>): Uint8Array {
  const { b, dv } = header(368, 0x0a, inst, tsMs);
  b[28] = 'A'.charCodeAt(0);
  for (let i = 0; i < 10; i++) {
    const o = 48 + i * 32;
    dv.setBigInt64(o, bids[i] ? FP(bids[i][0]) : UNDEF, true);
    dv.setBigInt64(o + 8, asks[i] ? FP(asks[i][0]) : UNDEF, true);
    dv.setUint32(o + 16, bids[i]?.[1] ?? 0, true);
    dv.setUint32(o + 20, asks[i]?.[1] ?? 0, true);
  }
  return b;
}

function mboRec(inst: number, tsMs: number, orderId: bigint, action: string, side: string, price: number, size: number, seq: number): Uint8Array {
  const { b, dv } = header(56, 0xa0, inst, tsMs);
  dv.setBigUint64(16, orderId, true);
  dv.setBigInt64(24, FP(price), true);
  dv.setUint32(32, size, true);
  b[38] = action.charCodeAt(0);
  b[39] = side.charCodeAt(0);
  dv.setUint32(52, seq, true);
  return b;
}

function textRec(rtype: number, len: number, text: string): Uint8Array {
  const { b } = header(len, rtype, 0, 0);
  for (let i = 0; i < text.length; i++) b[16 + i] = text.charCodeAt(i);
  return b;
}

function symbolMapRec(inst: number, inSym: string, outSym: string): Uint8Array {
  const { b } = header(176, 0x16, inst, 0);
  for (let i = 0; i < inSym.length; i++) b[17 + i] = inSym.charCodeAt(i);
  for (let i = 0; i < outSym.length; i++) b[89 + i] = outSym.charCodeAt(i);
  return b;
}

function dbnMeta(version = 3): Uint8Array {
  const body = new Uint8Array(100); // metadata body: content not needed by the live decoder
  const b = new Uint8Array(8 + body.length);
  b.set([0x44, 0x42, 0x4e, version]);
  new DataView(b.buffer).setUint32(4, body.length, true);
  return b;
}

const cat = (...xs: Uint8Array[]) => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of xs) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};

// ───────────────────────────── auth framing (main process) ─────────────────────────────

describe('Databento Live gateway handshake (electron/databentoLive.cjs)', () => {
  it('builds the CRAM response like Databento: sha256("<challenge>|<key>") hex + "-" + last 5 key chars', () => {
    const challenge = 'k8Fz2Qx7';
    const sha = createHash('sha256').update(`${challenge}|${FAKE_KEY}`).digest('hex');
    expect(dbl.cramResponse(challenge, FAKE_KEY)).toBe(`${sha}-ABCDE`);
    expect(dbl.cramResponse(challenge, FAKE_KEY)).not.toContain(FAKE_KEY);
    expect(dbl.gatewayHost('GLBX.MDP3')).toBe('glbx-mdp3.lsg.databento.com');
    expect(dbl.DEFAULT_PORT).toBe(13000);
  });

  it('frames the auth line as key=value pairs joined by "|" and ending in a newline', () => {
    const line = dbl.authLine({ challenge: 'abc', key: FAKE_KEY, dataset: 'GLBX.MDP3', client: 'TradeMax' });
    expect(line.endsWith('\n')).toBe(true);
    const f = dbl.parseControlLine(line);
    expect(f).toEqual({ auth: dbl.cramResponse('abc', FAKE_KEY), dataset: 'GLBX.MDP3', encoding: 'dbn', ts_out: '0', client: 'TradeMax' });
    expect(line).not.toContain(FAKE_KEY);
  });

  it('answers the challenge across split chunks and hands back bytes after success', () => {
    const writes: string[] = [];
    const hs = dbl.createHandshake({ key: FAKE_KEY, dataset: 'GLBX.MDP3', write: (l: string) => writes.push(l) });
    expect(hs.push(Buffer.from('lsg_version=0.4'))).toEqual({ state: 'pending' });
    expect(hs.push(Buffer.from('.2\ncram=CHAL'))).toEqual({ state: 'pending' });
    expect(hs.push(Buffer.from('LENGE1\n'))).toEqual({ state: 'pending' });
    expect(writes).toHaveLength(1);
    expect(dbl.parseControlLine(writes[0]).auth).toBe(dbl.cramResponse('CHALLENGE1', FAKE_KEY));
    const r = hs.push(Buffer.concat([Buffer.from('success=1|session_id=42\n'), Buffer.from([0x44, 0x42, 0x4e])]));
    expect(r.state).toBe('authed');
    expect(r.sessionId).toBe('42');
    expect([...r.rest]).toEqual([0x44, 0x42, 0x4e]);
  });

  it('reports a refused login without the key, and refuses without a key', () => {
    const hs = dbl.createHandshake({ key: FAKE_KEY, dataset: 'GLBX.MDP3', write: () => undefined });
    hs.push(Buffer.from('cram=x\n'));
    const r = hs.push(Buffer.from(`success=0|error=Authentication failed for ${FAKE_KEY}\n`));
    expect(r.state).toBe('failed');
    expect(r.error).toMatch(/refused the login/);
    expect(r.error).not.toContain(FAKE_KEY);
    const none = dbl.createHandshake({ key: '', dataset: 'GLBX.MDP3', write: () => undefined });
    expect(none.push(Buffer.from('cram=x\n'))).toMatchObject({ state: 'failed', error: expect.stringMatching(/API key not set/) });
  });

  it('lets the renderer write only subscription and start_session lines', () => {
    const sub = subscriptionLine({ schema: 'trades', stypeIn: 'continuous', symbols: 'NQ.v.0' });
    expect(sub).toBe('schema=trades|stype_in=continuous|symbols=NQ.v.0|snapshot=0|is_last=1\n');
    expect(dbl.validClientLine(sub)).toBe(true);
    expect(dbl.validClientLine(sub + subscriptionLine({ schema: 'mbp-10', stypeIn: 'raw_symbol', symbols: 'ESZ6' }) + START_SESSION)).toBe(true);
    expect(dbl.validClientLine(subscriptionLine({ schema: 'mbo', stypeIn: 'continuous', symbols: 'ES.v.0', snapshot: true }))).toBe(true);
    expect(dbl.validClientLine('auth=abc|dataset=GLBX.MDP3\n')).toBe(false);
    expect(dbl.validClientLine('schema=trades|stype_in=continuous|symbols={{apiKey}}\n')).toBe(false);
    expect(dbl.validClientLine('schema=trades|stype_in=continuous|symbols=NQ.v.0|key=x\n')).toBe(false);
    expect(dbl.validClientLine('schema=evil|stype_in=continuous|symbols=NQ\n')).toBe(false);
    expect(dbl.validClientLine('schema=trades|stype_in=continuous|symbols=NQ')).toBe(false); // no newline
    expect(dbl.validClientLine(new Uint8Array([1, 2]) as unknown as string)).toBe(false);
  });
});

// ───────────────────────────── main process connection (loopback fake gateway) ─────────────────────────────

describe('Databento in the vendor connection store (electron/vendorNet.cjs)', () => {
  const { createVendorNet } = require('../electron/vendorNet.cjs');
  const dir = mkdtempSync(join(tmpdir(), 'tmdatabento-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x5a)),
    decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString('utf8'),
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('validates settings and keeps the key encrypted and out of the renderer view', () => {
    const file = join(dir, 'v1.json');
    const vn = createVendorNet({ file, safeStorage, send: () => undefined });
    expect(vn.save('databento', { apiKey: FAKE_KEY, dataset: 'GLBX.MDP3', depth: 'mbp-10' }).ok).toBe(true);
    expect(vn.save('databento', { depth: 'mbo-everything' }).ok).toBe(false);
    expect(vn.save('databento', { liveHost: 'evil.example.com' }).ok).toBe(false);
    expect(vn.save('databento', { histBase: 'https://evil.example.com' }).ok).toBe(false);
    expect(vn.save('databento', { histBase: 'http://hist.databento.com' }).ok).toBe(false); // https only off loopback
    expect(vn.save('databento', { apiKey: 'has|pipe' }).ok).toBe(false);
    expect(vn.view().databento).toMatchObject({ dataset: 'GLBX.MDP3', depth: 'mbp-10', hasApiKey: true });
    expect(JSON.stringify(vn.view())).not.toContain(FAKE_KEY);
    expect(readFileSync(file, 'utf8')).not.toContain(FAKE_KEY);
  });

  it('logs in with CRAM, opens only after success, then passes DBN through and gates writes', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    let got = '';
    let sock: Socket | undefined;
    let answered = false;
    const srv = createServer((s: Socket) => {
      sock = s;
      s.write('lsg_version=0.4.2\ncram=CH4LL\n');
      s.on('data', (d) => {
        got += d.toString('utf8');
        if (got.includes('auth=') && !answered) {
          answered = true;
          s.write('success=1|session_id=7\n');
        }
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    const events: Array<[string, { id: string; state?: string; detail?: string; data?: Uint8Array }]> = [];
    const vn = createVendorNet({ file: join(dir, 'v2.json'), safeStorage, send: (ch: string, p: never) => events.push([ch, p]) });
    expect(vn.save('databento', { apiKey: FAKE_KEY, liveHost: '127.0.0.1', livePort: port }).ok).toBe(true);
    expect(vn.open('d1', 'databento', 'stream').ok).toBe(true);
    expect(vn.write('d1', START_SESSION)).toBe(false); // not logged in yet
    await wait(150);
    const auth = dbl.parseControlLine(got.split('\n')[0]);
    expect(auth.auth).toBe(dbl.cramResponse('CH4LL', FAKE_KEY));
    expect(auth.dataset).toBe('GLBX.MDP3');
    expect(got).not.toContain(FAKE_KEY);
    expect(events.find((e) => e[0] === 'vendor-state')?.[1]).toMatchObject({ id: 'd1', state: 'open' });
    // Subscriptions + start go through; an auth line or a placeholder does not.
    expect(vn.write('d1', subscriptionLine({ schema: 'trades', stypeIn: 'continuous', symbols: 'ES.v.0' }) + START_SESSION)).toBe(true);
    expect(vn.write('d1', 'auth=x\n')).toBe(false);
    expect(vn.write('d1', 'schema=trades|stype_in=continuous|symbols={{apiKey}}\n')).toBe(false);
    sock!.write(Buffer.from(cat(dbnMeta(), tradeRec(1, 1000, 5000.25, 2, 'B'))));
    await wait(150);
    expect(got).toContain('schema=trades|stype_in=continuous|symbols=ES.v.0');
    expect(got).toContain('start_session=0\n');
    const bytes = events.filter((e) => e[0] === 'vendor-data').map((e) => new Uint8Array(e[1].data!));
    const recs = new DbnStreamDecoder().push(cat(...bytes));
    expect(recs).toEqual([{ k: 'trade', inst: 1, ts: 1000, price: 5000.25, size: 2, side: 'B' }]);
    vn.close('d1');
    vn.closeAll();
    srv.close();
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).not.toContain(FAKE_KEY);
    vi.restoreAllMocks();
  });

  it('reports a refused login as an error that never contains the key', async () => {
    const srv = createServer((s: Socket) => {
      s.write('cram=Z\n');
      s.on('data', () => s.end(`success=0|error=Unknown key ${FAKE_KEY}\n`));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const events: unknown[] = [];
    const vn = createVendorNet({ file: join(dir, 'v3.json'), safeStorage, send: (_c: string, p: unknown) => events.push(p) });
    vn.save('databento', { apiKey: FAKE_KEY, liveHost: '127.0.0.1', livePort: (srv.address() as AddressInfo).port });
    vn.open('d2', 'databento', 'stream');
    await wait(150);
    expect(events).toEqual([expect.objectContaining({ id: 'd2', state: 'error', detail: expect.stringMatching(/refused the login/) })]);
    expect(JSON.stringify(events)).not.toContain(FAKE_KEY);
    srv.close();
  });

  it('sends history requests as POST forms with Basic auth to the configured base only, on allowed routes', async () => {
    const seen: Array<{ method?: string; url?: string; auth?: string; body: string }> = [];
    const srv = createHttpServer((req: IncomingMessage, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        res.end('{"hd":{"ts_event":"1700000000000000000"},"open":"1","high":"2","low":"1","close":"2","volume":3}\n');
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const vn = createVendorNet({ file: join(dir, 'v4.json'), safeStorage, send: () => undefined });
    expect(vn.save('databento', { apiKey: FAKE_KEY, histBase: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` }).ok).toBe(true);
    const p = databentoRangePath({ dataset: 'GLBX.MDP3', symbol: 'ES.v.0', stypeIn: 'continuous', schema: 'ohlcv-1m', startMs: 1_700_000_000_000, endMs: 1_700_000_600_000, limit: 20 });
    const r = await vn.request('databento', p);
    expect(r.status).toBe(200);
    expect(parseDatabentoBars(r.body)).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v0/timeseries.get_range', auth: `Basic ${Buffer.from(`${FAKE_KEY}:`).toString('base64')}` });
    expect(new URLSearchParams(seen[0].body).get('schema')).toBe('ohlcv-1m');
    expect(await vn.request('databento', '/v0/batch.submit_job?x=1')).toEqual({ status: 0, body: 'invalid Databento path' });
    expect(await vn.request('databento', '/v0/timeseries.get_range?schema=trades&encoding=dbn')).toEqual({ status: 0, body: 'JSON encoding required' });
    expect((await vn.request('databento', '/v0/metadata.list_datasets')).status).toBe(200);
    expect(seen[1]).toMatchObject({ method: 'GET', url: '/v0/metadata.list_datasets' });
    srv.close();
  });
});

// ───────────────────────────── DBN parsing ─────────────────────────────

describe('Databento DBN stream decoding', () => {
  it('decodes trades, MBP-10, MBO, symbol mapping, error and system records across arbitrary chunk splits', () => {
    const stream = cat(
      dbnMeta(),
      symbolMapRec(42, 'ES.v.0', 'ESZ6'),
      tradeRec(42, 1000.5, 6000.25, 3, 'A'),
      mbp10Rec(42, 1001, [[6000, 10], [5999.75, 7]], [[6000.25, 4]]),
      mboRec(42, 1002, 123456789012n, 'A', 'B', 6000, 5, 99),
      textRec(0x17, 320, 'Heartbeat'),
      textRec(0x15, 320, 'Unknown symbol XYZ'),
    );
    for (const step of [1, 7, 33, stream.length]) {
      const d = new DbnStreamDecoder();
      const out = [];
      for (let i = 0; i < stream.length; i += step) out.push(...d.push(stream.subarray(i, i + step)));
      expect(d.version).toBe(3);
      expect(out).toEqual([
        { k: 'symbol', inst: 42, inSymbol: 'ES.v.0', outSymbol: 'ESZ6' },
        { k: 'trade', inst: 42, ts: 1000.5, price: 6000.25, size: 3, side: 'A' },
        { k: 'book', inst: 42, ts: 1001, bids: [[6000, 10], [5999.75, 7]], asks: [[6000.25, 4]] },
        { k: 'mbo', inst: 42, event: { ts: 1002, seq: 99, action: 'A', side: 'B', price: 6000, size: 5, orderId: '123456789012', flags: 0 } },
        { k: 'system', msg: 'Heartbeat' },
        { k: 'error', msg: 'Unknown symbol XYZ' },
      ]);
    }
  });

  it('rejects a stream that is not DBN', () => {
    expect(() => new DbnStreamDecoder().push(new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0, 0, 0, 0]))).toThrow(/not DBN/);
  });
});

// ───────────────────────────── historical JSON ─────────────────────────────

describe('Databento Historical API helpers (history.ts)', () => {
  it('builds the get_range form with ns timestamps and JSON encoding', () => {
    const p = databentoRangePath({ dataset: 'GLBX.MDP3', symbol: 'NQ.v.0', stypeIn: 'continuous', schema: 'trades', startMs: 1_700_000_000_000, endMs: 1_700_000_060_000, limit: 5 });
    const [route, form] = p.split('?');
    expect(route).toBe('/v0/timeseries.get_range');
    const q = new URLSearchParams(form);
    expect(Object.fromEntries(q)).toMatchObject({ dataset: 'GLBX.MDP3', symbols: 'NQ.v.0', stype_in: 'continuous', schema: 'trades', start: '1700000000000000000', end: '1700000060000000000', encoding: 'json', limit: '5' });
  });

  it('parses ohlcv-1m and trades JSON lines (pretty or fixed-point prices, ns or ISO times)', () => {
    const bars = parseDatabentoBars(
      [
        '{"hd":{"ts_event":"1700000060000000000","rtype":33},"open":"6001.00","high":"6002.50","low":"6000.75","close":"6002.25","volume":"120"}',
        '{"hd":{"ts_event":"1700000000000000000","rtype":33},"open":"6000000000000","high":"6001250000000","low":"5999750000000","close":"6001000000000","volume":80}',
        'not json',
      ].join('\n'),
    );
    expect(bars).toEqual([
      { t: 1_700_000_000_000, o: 6000, h: 6001.25, l: 5999.75, c: 6001, v: 80 },
      { t: 1_700_000_060_000, o: 6001, h: 6002.5, l: 6000.75, c: 6002.25, v: 120 },
    ]);
    const trades = parseDatabentoTrades(
      [
        '{"hd":{"ts_event":"2023-11-14T22:13:20.500000000Z"},"action":"T","side":"B","price":"6000.25","size":2}',
        '{"ts_event":"1700000000250000000","action":"T","side":"A","price":"6000.00","size":1}',
        '{"hd":{"ts_event":"1700000000300000000"},"action":"T","side":"N","price":"6000.00","size":1}',
      ].join('\n'),
    );
    expect(trades).toEqual([
      { ts: 1_700_000_000_250, price: 6000, size: 1, side: 'sell' },
      { ts: 1_700_000_000_500, price: 6000.25, size: 2, side: 'buy' },
    ]);
    expect(databentoPx('9223372036854775807')).toBe(0);
    expect(databentoTsMs('1700000000123456789')).toBeCloseTo(1_700_000_000_123.456, 2);
  });

  it('reads the available end from a 422 error body', () => {
    const body = '{"detail":"The end 2025-01-02T15:00:00Z is after the available range. Data is available up to 2025-01-02T14:50:00.000000000Z."}';
    expect(databentoAvailableEnd(body)).toBe(Date.parse('2025-01-02T14:50:00Z'));
    expect(databentoAvailableEnd('{"detail":"bad symbol"}')).toBeUndefined();
  });
});

// ───────────────────────────── feed (fake transport, no network) ─────────────────────────────

interface FakeConn {
  vendor: string;
  channel: string;
  h: VendorConnHandlers;
  writes: Array<string | Uint8Array>;
  closed: boolean;
}

function fakeTransport(cfg: Record<string, string | number | boolean | undefined>, hist: (path: string) => { status: number; body: string } = () => ({ status: 200, body: '' })) {
  const conns: FakeConn[] = [];
  const requests: string[] = [];
  const t: VendorTransport = {
    open(vendor, channel, h) {
      const c: FakeConn = { vendor, channel, h, writes: [], closed: false };
      conns.push(c);
      return { write: (d) => c.writes.push(d), close: () => (c.closed = true) };
    },
    request: async (vendor, path) => {
      requests.push(`${vendor} ${path}`);
      return hist(path);
    },
    settings: async () => cfg,
  };
  return { t, conns, requests };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('DatabentoFeed', () => {
  it('maps picker symbols to Databento symbology', () => {
    const now = Date.UTC(2026, 10, 7);
    expect(databentoSymbol('NQ', now)).toEqual({ symbol: 'NQ.v.0', stypeIn: 'continuous', root: 'NQ' });
    expect(databentoSymbol('NQZ26', now)).toEqual({ symbol: 'NQZ6', stypeIn: 'raw_symbol', root: 'NQ' });
    expect(databentoSymbol('es.c.0', now)).toEqual({ symbol: 'ES.c.0', stypeIn: 'continuous', root: 'ES' });
    expect(databentoSymbol('CL.n.1', now).root).toBe('CL');
    expect(databentoSymbol('ES.FUT', now).stypeIn).toBe('parent');
    expect(vendorRowSize('databento', 'GC.n.0')).toBe(0.1);
    expect(vendorPickerSymbols('databento').map((s) => s.symbol)).toEqual(expect.arrayContaining(['NQ', 'ES', 'CL', 'GC', 'ES.c.0']));
  });

  it('is in the feed catalog / menu and the registry builds it', () => {
    for (const kind of ['databento', 'databento:mbo']) {
      expect(catalogEntry(kind)).toMatchObject({ group: 'data-vendor' });
      const f = createFeed(kind, 'ES');
      expect(f).toBeInstanceOf(DatabentoFeed);
      expect(f?.feedKind).toBe(kind);
    }
    expect(catalogEntry('databento')!.notes).toMatch(/per usage/);
    expect(catalogEntry('databento')!.notes).toMatch(/CME license fees/);
  });

  it('subscribes trades + mbp-10, emits trades with the aggressor side and coalesced books, and backfills history', async () => {
    let clock = 1_700_000_000_000;
    const { t, conns, requests } = fakeTransport({ hasApiKey: true, dataset: 'GLBX.MDP3', depth: 'mbp-10', histBars: 10, histTradeMinutes: 5 }, (p) =>
      p.includes('ohlcv-1m')
        ? { status: 200, body: '{"hd":{"ts_event":"1699999940000000000"},"open":"6000","high":"6001","low":"5999","close":"6000.5","volume":"9"}\n' }
        : { status: 200, body: '{"hd":{"ts_event":"1699999990000000000"},"side":"A","price":"6000.25","size":4}\n' },
    );
    const f = new DatabentoFeed('databento', 'ES', 0.25, t, { now: () => clock, bookThrottleMs: 50 });
    const trades: Trade[] = [];
    const books: BookSnapshot[] = [];
    const status: string[] = [];
    let history: { trades: number; candles: number } | undefined;
    f.onTrade((x) => trades.push(x));
    f.onBook((x) => books.push(x));
    f.onStatus((s) => status.push(s));
    f.bridge.onHistory((h) => (history = { trades: h.trades.length, candles: h.candles.length }));
    f.start();
    await flush();
    expect(conns).toHaveLength(1);
    expect(conns[0]).toMatchObject({ vendor: 'databento', channel: 'stream' });
    conns[0].h.onState('open');
    expect(conns[0].writes).toEqual([
      'schema=trades|stype_in=continuous|symbols=ES.v.0|snapshot=0|is_last=1\nschema=mbp-10|stype_in=continuous|symbols=ES.v.0|snapshot=0|is_last=1\nstart_session=0\n',
    ]);
    expect(status).toContain('live');
    conns[0].h.onData(cat(dbnMeta(), mbp10Rec(1, clock, [[6000, 10]], [[6000.25, 3]]), tradeRec(1, clock + 1, 6000.25, 2, 'B'), tradeRec(1, clock + 2, 6000, 1, 'A')));
    conns[0].h.onData(cat(mbp10Rec(1, clock + 3, [[6000, 9]], [[6000.25, 3]]), mbp10Rec(1, clock + 4, [[6000, 8]], [[6000.25, 3]])));
    expect(trades.map((x) => [x.price, x.size, x.side])).toEqual([
      [6000.25, 2, 'buy'],
      [6000, 1, 'sell'],
    ]);
    expect(books).toHaveLength(1); // the later two are coalesced
    clock += 60;
    await new Promise((r) => setTimeout(r, 70));
    expect(books).toHaveLength(2);
    expect(books[1].bids).toEqual([[6000, 8]]);
    await flush();
    await flush();
    expect(requests.map((r) => new URLSearchParams(r.split('?')[1]).get('schema'))).toEqual(['ohlcv-1m', 'trades']);
    expect(history).toEqual({ trades: 1, candles: 1 });
    f.stop();
    expect(conns[0].closed).toBe(true);
  });

  it('fails without a key and ends on a gateway error record', async () => {
    const noKey = fakeTransport({ hasApiKey: false });
    const f = new DatabentoFeed('databento', 'ES', 0.25, noKey.t);
    const st: string[] = [];
    f.onStatus((s, d) => st.push(`${s} ${d ?? ''}`));
    f.start();
    await flush();
    expect(st.at(-1)).toMatch(/^error .*API key not set/);
    expect(noKey.conns).toHaveLength(0);

    const ok = fakeTransport({ hasApiKey: true, histBars: 0, histTradeMinutes: 0 });
    const g = new DatabentoFeed('databento', 'ESZ6', 0.25, ok.t);
    const st2: string[] = [];
    g.onStatus((s, d) => st2.push(`${s} ${d ?? ''}`));
    g.start();
    await flush();
    ok.conns[0].h.onState('open');
    ok.conns[0].h.onData(cat(dbnMeta(), textRec(0x15, 320, 'No CME license for this key')));
    expect(st2.at(-1)).toMatch(/^error Databento: No CME license/);
    expect(ok.conns[0].writes[0]).toContain('stype_in=raw_symbol|symbols=ESZ6');
    g.stop();
  });

  it('MBO mode: subscribes mbo with the snapshot, hands raw events to Stops Tracker, rebuilds the book and emits T trades', async () => {
    const { t, conns } = fakeTransport({ hasApiKey: true, histBars: 0, histTradeMinutes: 0 });
    const f = new DatabentoFeed('databento:mbo', 'NQ', 0.25, t, { bookThrottleMs: 0 });
    expect(mboSourceOf(f)).toBeDefined();
    expect(mboSourceOf(new DatabentoFeed('databento', 'NQ', 0.25, t))).toBeUndefined();
    const events: MboEvent[] = [];
    mboSourceOf(f)!.onMbo((e) => events.push(e));
    const trades: Trade[] = [];
    const books: BookSnapshot[] = [];
    f.onTrade((x) => trades.push(x));
    f.onBook((x) => books.push(x));
    f.start();
    await flush();
    conns[0].h.onState('open');
    expect(conns[0].writes[0]).toBe('schema=mbo|stype_in=continuous|symbols=NQ.v.0|snapshot=1|is_last=1\nstart_session=0\n');
    conns[0].h.onData(
      cat(
        dbnMeta(),
        mboRec(1, 1000, 1n, 'A', 'B', 21000, 5, 1),
        mboRec(1, 1001, 2n, 'A', 'A', 21000.25, 3, 2),
        mboRec(1, 1002, 9n, 'T', 'B', 21000.25, 2, 3),
        mboRec(1, 1002, 2n, 'F', 'A', 21000.25, 2, 4),
      ),
    );
    expect(events.map((e) => e.action)).toEqual(['A', 'A', 'T', 'F']);
    expect(trades).toEqual([{ ts: 1002, price: 21000.25, size: 2, side: 'buy' }]);
    expect(books.at(-1)).toEqual({ ts: 1002, bids: [[21000, 5]], asks: [[21000.25, 1]] });
    f.stop();
  });
});
