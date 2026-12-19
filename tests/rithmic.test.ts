import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { catalogEntry } from '../src/feeds/health';
import { createFeed } from '../src/feeds/registry';
import { QuoteSideInference, VendorConnHandlers, VendorTransport } from '../src/feeds/vendors/common';
import { isVendorKind, VENDOR_KINDS } from '../src/feeds/vendors';
import { pbDecode, pbEncode, PbKind, PbValue } from '../src/feeds/vendors/protobuf';
import { RF, RithmicFeed, rithmicSymbol, rtDecode, rtLastTrade, rtMinuteBar, rtMsg, rtTickBar, RT, testRithmic } from '../src/feeds/vendors/rithmic';
import { feedTradeQuality } from '../src/ui/dataQuality';
import { frontMonth, MONTH_CODES } from '../src/feeds/vendors/vendorSymbols';

const require = createRequire(import.meta.url);
const ROOT = join(__dirname, '..');
const NOW = Date.UTC(2026, 9, 30, 14, 0, 0);
const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
type Fields = ReadonlyArray<readonly [number, PbKind, PbValue | undefined]>;
const msg = (template: number, fields: Fields = []) => pbEncode([[RF.templateId, 'varint', template], ...fields]);

describe('protobuf wire codec', () => {
  it('round-trips varints (incl. negative int32), doubles, strings and repeated fields', () => {
    const b = pbEncode([
      [1, 'varint', 150],
      [2, 'varint', -2],
      [154467, 'varint', 10],
      [3, 'double', 21_234.25],
      [4, 'string', 'NQZ6 ✓'],
      [5, 'string', ['a', 'b']],
      [6, 'varint', [1, 300, 70_000]],
      [7, 'varint', true],
      [8, 'varint', 1_700_000_000_123],
    ]);
    const m = pbDecode(b);
    expect(m.int(1)).toBe(150);
    expect(m.int(2)).toBe(-2);
    expect(m.int(154467)).toBe(10);
    expect(m.double(3)).toBe(21_234.25);
    expect(m.str(4)).toBe('NQZ6 ✓');
    expect(m.strs(5)).toEqual(['a', 'b']);
    expect(m.ints(6)).toEqual([1, 300, 70_000]);
    expect(m.bool(7)).toBe(true);
    expect(m.int(8)).toBe(1_700_000_000_123);
    expect(m.has(99)).toBe(false);
  });

  it('reads packed repeated varints and doubles, and rejects truncated input', () => {
    const packed = Uint8Array.from([0x32, 0x03, 0x03, 0x8e, 0x02]); // field 6, packed varints 3, 270
    expect(pbDecode(packed).ints(6)).toEqual([3, 270]);
    const d = new Uint8Array(16);
    new DataView(d.buffer).setFloat64(0, 1.5, true);
    new DataView(d.buffer).setFloat64(8, 2.25, true);
    expect(pbDecode(Uint8Array.from([0x3a, 16, ...d])).doubles(7)).toEqual([1.5, 2.25]);
    expect(() => pbDecode(Uint8Array.from([0x22, 0x05, 0x41]))).toThrow();
    expect(rtDecode(Uint8Array.from([0x22, 0x05, 0x41]))).toBeUndefined();
  });
});

describe('Rithmic messages', () => {
  it('symbols: roots resolve via front month, contracts use one year digit, SYMBOL.EXCHANGE passes through', () => {
    expect(rithmicSymbol('NQ', NOW)).toEqual({ exchange: 'CME', root: 'NQ' });
    expect(rithmicSymbol('cl', NOW)).toEqual({ exchange: 'NYMEX', root: 'CL' });
    expect(rithmicSymbol('GC', NOW)).toMatchObject({ exchange: 'COMEX', root: 'GC' });
    expect(rithmicSymbol('NQZ26', NOW)).toEqual({ symbol: 'NQZ6', exchange: 'CME', root: 'NQ' });
    expect(rithmicSymbol('ESH7', NOW)).toEqual({ symbol: 'ESH7', exchange: 'CME', root: 'ES' });
    expect(rithmicSymbol('ZNZ6.CBOT', NOW)).toMatchObject({ symbol: 'ZNZ6', exchange: 'CBOT' });
  });

  it('login carries placeholders only — never a real credential — plus system, app and plant', () => {
    const m = pbDecode(rtMsg.login(1, 'Rithmic Test', 'TradeMax', '1.0'));
    expect(m.int(RF.templateId)).toBe(RT.LOGIN);
    expect(m.str(RF.templateVersion)).toBe('3.9');
    expect(m.str(RF.user)).toBe('{{user}}');
    expect(m.str(RF.password)).toBe('{{password}}');
    expect(m.str(RF.systemName)).toBe('Rithmic Test');
    expect(m.str(RF.appName)).toBe('TradeMax');
    expect(m.int(RF.infraType)).toBe(1);
    // Aggregated quotes (ATAS / R | Trader default) on the ticker plant only; off when asked.
    expect(m.int(RF.aggregatedQuotes)).toBe(1);
    expect(pbDecode(rtMsg.login(1, 'Rithmic Test', 'TradeMax', '1.0', false)).int(RF.aggregatedQuotes)).toBe(0);
    expect(pbDecode(rtMsg.login(3, 'Rithmic Test', 'TradeMax', '1.0')).int(RF.aggregatedQuotes)).toBeUndefined();
    const md = pbDecode(rtMsg.marketData('NQZ6', 'CME'));
    expect([md.int(RF.templateId), md.str(RF.symbol), md.str(RF.exchange), md.int(RF.request), md.int(RF.updateBits)]).toEqual([100, 'NQZ6', 'CME', 1, 7]);
    const tr = pbDecode(rtMsg.tickReplay('NQZ6', 'CME', 100, 200));
    expect([tr.int(RF.templateId), tr.int(RF.barType), tr.str(RF.barTypeSpecifier), tr.int(RF.startIndex), tr.int(RF.finishIndex)]).toEqual([206, 1, '1', 100, 200]);
  });

  it('LastTrade: exchange aggressor side, exchange timestamp, snapshots skipped, quote rule fallback', () => {
    const inf = new QuoteSideInference();
    const base: Fields = [
      [RF.tradePrice, 'double', 21_000.25],
      [RF.tradeSize, 'varint', 3],
      [RF.presenceBits, 'varint', 1],
      [RF.sourceSsboe, 'varint', 1_793_368_800],
      [RF.sourceUsecs, 'varint', 250_500],
    ];
    expect(rtLastTrade(pbDecode(msg(RT.LAST_TRADE, [...base, [RF.aggressor, 'varint', 1]])), inf, NOW)).toEqual({ ts: 1_793_368_800_250, price: 21_000.25, size: 3, side: 'buy' });
    expect(rtLastTrade(pbDecode(msg(RT.LAST_TRADE, [...base, [RF.aggressor, 'varint', 2]])), inf, NOW)!.side).toBe('sell');
    expect(rtLastTrade(pbDecode(msg(RT.LAST_TRADE, [...base, [RF.isSnapshot, 'varint', true]])), inf, NOW)).toBeUndefined();
    expect(rtLastTrade(pbDecode(msg(RT.LAST_TRADE, [[RF.presenceBits, 'varint', 8]])), inf, NOW)).toBeUndefined();
    inf.quote(21_000, 21_000.25);
    expect(rtLastTrade(pbDecode(msg(RT.LAST_TRADE, base)), inf, NOW)!.side).toBe('buy'); // at the ask
  });

  it('tick replay rows → trades (ask volume = buyer), minute bars stamped at their open', () => {
    const row = (ask: number, bid: number) =>
      pbDecode(msg(RT.TICK_BARS_R, [[RF.close, 'double', 21_000], [RF.tbVolume, 'varint', 2], [RF.tbAskVolume, 'varint', ask], [RF.tbBidVolume, 'varint', bid], [RF.tbSsboe, 'varint', [1000]], [RF.tbUsecs, 'varint', [5000]]]));
    expect(rtTickBar(row(2, 0))).toEqual({ ts: 1_000_005, price: 21_000, size: 2, side: 'buy' });
    expect(rtTickBar(row(0, 2))!.side).toBe('sell');
    const bar = pbDecode(msg(RT.TIME_BARS_R, [[RF.marker, 'varint', 1_000_020], [RF.open, 'double', 1], [RF.high, 'double', 3], [RF.low, 'double', 0.5], [RF.close, 'double', 2], [RF.timeVolume, 'varint', 77]]));
    expect(rtMinuteBar(bar)).toEqual({ t: 1_000_020_000 - 60_000, o: 1, h: 3, l: 0.5, c: 2, v: 77 });
  });
});

// ───────────────────────────── simulated Rithmic gateway (renderer side) ─────────────────────────────

interface Conn {
  channel: string;
  h: VendorConnHandlers;
  written: Uint8Array[];
  closed: boolean;
}

/** Answers like a Rithmic gateway: system list, logins, front month, market data, paged history. */
class FakeRithmic implements VendorTransport {
  conns: Conn[] = [];
  constructor(
    private readonly cfg: Record<string, string | boolean> = { hasUser: true, hasPassword: true, systemName: 'Rithmic Test' },
    private readonly loginCode: string[] = ['0'],
    /** Answer RequestFrontMonthContract with "7 no data", as the Rithmic Test system does. */
    private readonly noFrontMonth = false,
    /** Answer both history replays with "7 no data". */
    private readonly noHistory = false,
  ) {}
  async settings() {
    return this.cfg;
  }
  async request() {
    return { status: 0, body: '' };
  }
  open(_vendor: string, channel: string, h: VendorConnHandlers) {
    const c: Conn = { channel, h, written: [], closed: false };
    this.conns.push(c);
    queueMicrotask(() => h.onState('open'));
    return {
      write: (d: string | Uint8Array) => {
        c.written.push(d as Uint8Array);
        queueMicrotask(() => this.answer(c, pbDecode(d as Uint8Array)));
      },
      close: () => (c.closed = true),
    };
  }
  send(c: Conn, template: number, fields: Fields = []) {
    c.h.onData(msg(template, fields));
  }
  private answer(c: Conn, m: ReturnType<typeof pbDecode>) {
    const um: Fields = [[RF.userMsg, 'string', m.strs(RF.userMsg)]];
    switch (m.int(RF.templateId)) {
      case RT.SYSTEM_INFO:
        return this.send(c, RT.SYSTEM_INFO_R, [...um, [RF.rpCode, 'string', ['0']], [RF.systemName, 'string', ['Rithmic Test', 'Rithmic 01']]]);
      case RT.LOGIN:
        return this.send(c, RT.LOGIN_R, [...um, [RF.rpCode, 'string', this.loginCode], [RF.heartbeatInterval, 'double', 30], [RF.fcmId, 'string', 'AMP']]);
      case RT.FRONT_MONTH:
        if (this.noFrontMonth) return this.send(c, RT.FRONT_MONTH_R, [...um, [RF.rpCode, 'string', ['7', 'no data']]]);
        return this.send(c, RT.FRONT_MONTH_R, [...um, [RF.rpCode, 'string', ['0']], [RF.symbol, 'string', 'NQ'], [RF.tradingSymbol, 'string', 'NQZ6'], [RF.tradingExchange, 'string', 'CME']]);
      case RT.MARKET_DATA:
        this.send(c, RT.MARKET_DATA_R, [...um, [RF.rpCode, 'string', ['0']]]);
        // A live print arrives while history is still loading.
        this.send(c, RT.LAST_TRADE, [[RF.tradePrice, 'double', 21_010], [RF.tradeSize, 'varint', 5], [RF.aggressor, 'varint', 2], [RF.sourceSsboe, 'varint', NOW / 1000 - 1]]);
        this.send(c, RT.ORDER_BOOK, [[RF.bookUpdateType, 'varint', 3], [RF.bookBidPrice, 'double', [21_009.75, 21_009.5]], [RF.bookBidSize, 'varint', [4, 9]], [RF.bookAskPrice, 'double', [21_010]], [RF.bookAskSize, 'varint', [6]]]);
        return;
      case RT.TIME_BARS: {
        if (this.noHistory) return this.send(c, RT.TIME_BARS_R, [...um, [RF.rpCode, 'string', ['7', 'no data']]]);
        const from = m.int(RF.startIndex)!;
        const firstPage = from === NOW / 1000 - 3 * 86_400;
        if (firstPage)
          for (let i = 1; i <= 3; i++)
            this.send(c, RT.TIME_BARS_R, [...um, [RF.rqHandlerRpCode, 'string', ['0']], [RF.marker, 'varint', from + i * 60], [RF.open, 'double', 21_000], [RF.high, 'double', 21_002], [RF.low, 'double', 20_999], [RF.close, 'double', 21_001], [RF.timeVolume, 'varint', 100]]);
        // The page stops short of the window end, so TradeMax asks for the next page, which has no data ('7').
        return this.send(c, RT.TIME_BARS_R, [...um, [RF.rpCode, 'string', firstPage ? ['0'] : ['7']]]);
      }
      case RT.TICK_BARS: {
        if (this.noHistory) return this.send(c, RT.TICK_BARS_R, [...um, [RF.rpCode, 'string', ['7', 'no data']]]);
        const from = m.int(RF.startIndex)!;
        const firstPage = from === NOW / 1000 - 2 * 3600;
        // Page 2 restarts at the last second already seen: its first row repeats the last row of page 1.
        const rows: Array<[number, number]> = firstPage ? [[from + 10, 100], [from + 10, 200], [from + 20, 300]] : [[from, 300], [from + 5, 100]];
        rows.forEach(([s, us], i) =>
          this.send(c, RT.TICK_BARS_R, [
            ...um,
            [RF.rqHandlerRpCode, 'string', ['0']],
            [RF.close, 'double', 21_000 + i],
            [RF.tbVolume, 'varint', 1],
            [RF.tbAskVolume, 'varint', i % 2 ? 0 : 1],
            [RF.tbBidVolume, 'varint', i % 2 ? 1 : 0],
            [RF.tbSsboe, 'varint', [s]],
            [RF.tbUsecs, 'varint', [us]],
          ]),
        );
        return this.send(c, RT.TICK_BARS_R, [...um, [RF.rpCode, 'string', firstPage ? ['0'] : ['7']]]);
      }
      default:
        return;
    }
  }
}

describe('RithmicFeed (simulated gateway)', () => {
  it('system check → login → front month → history (candles + real trades) → live trades with exchange side', async () => {
    const fake = new FakeRithmic();
    const feed = new RithmicFeed('NQ', 0.25, fake, { now: () => NOW, history: { deadlineMs: 5000, maxPages: 3 } });
    const frames: Array<Record<string, unknown>> = [];
    const orig = feed.bridge.handle.bind(feed.bridge);
    vi.spyOn(feed.bridge, 'handle').mockImplementation((m) => {
      frames.push(m as unknown as Record<string, unknown>);
      return orig(m);
    });
    const trades: number[] = [];
    const books: number[] = [];
    feed.onTrade((t) => trades.push(t.price));
    feed.onBook((b) => books.push(b.bids.length));
    feed.start();
    for (let i = 0; i < 40; i++) await wait(5);

    expect(fake.conns.map((c) => c.channel)).toEqual(['ws', 'ws', 'hist']);
    expect(fake.conns[0].closed).toBe(true); // the system-info connection
    expect(frames.find((f) => f.t === 'hello')).toMatchObject({ symbol: 'NQ', exchange: 'NQZ6.CME', tickSize: 0.25, pointValue: 20, mode: 'trade' });
    const md = fake.conns[1].written.map((w) => pbDecode(w)).find((m) => m.int(RF.templateId) === RT.MARKET_DATA)!;
    expect(md.str(RF.symbol)).toBe('NQZ6');
    const hbars = frames.find((f) => f.t === 'hbars') as { d: number[][]; stamp: string } | undefined;
    expect(hbars?.d.length).toBe(3);
    expect(hbars?.stamp).toBe('open');
    const hticks = frames.filter((f) => f.t === 'hticks').flatMap((f) => (f as { d: number[][] }).d);
    // page 1: 3 rows; page 2: the repeated row is skipped, 1 new row; then the live print that arrived meanwhile.
    expect(hticks.map((t) => t[3])).toEqual([1, -1, 1, -1, -1]);
    expect(hticks.at(-1)).toEqual([NOW - 1000, 21_010, 5, -1]);
    expect(frames.find((f) => f.t === 'history-end')).toMatchObject({ ticks: 5, bars: 3 });
    expect(fake.conns[2].closed).toBe(true); // history plant logged out after the replay

    fake.send(fake.conns[1], RT.LAST_TRADE, [[RF.tradePrice, 'double', 21_011], [RF.tradeSize, 'varint', 1], [RF.aggressor, 'varint', 1], [RF.sourceSsboe, 'varint', NOW / 1000]]);
    await wait(80);
    expect(trades.at(-1)).toBe(21_011);
    expect(books.length).toBeGreaterThan(0);
    feed.stop();
    expect(fake.conns[1].closed).toBe(true);
    expect(pbDecode(fake.conns[1].written.at(-1)!).int(RF.templateId)).toBe(RT.LOGOUT);
  });

  it('a system with no front-month answer (Rithmic Test) gets the calendar front month instead of an error', async () => {
    const fake = new FakeRithmic(undefined, ['0'], true);
    const feed = new RithmicFeed('NQ', 0.25, fake, { now: () => NOW, history: { deadlineMs: 5000, maxPages: 3 } });
    const st: string[] = [];
    feed.onStatus((s, d) => st.push(`${s}:${d ?? ''}`));
    feed.start();
    for (let i = 0; i < 40; i++) await wait(5);
    const c = frontMonth('NQ', NOW);
    const want = `NQ${MONTH_CODES[c.month - 1]}${c.year % 10}`;
    const md = fake.conns[1].written.map((w) => pbDecode(w)).find((m) => m.int(RF.templateId) === RT.MARKET_DATA);
    expect(md?.str(RF.symbol)).toBe(want);
    expect(st.some((x) => x.startsWith('error'))).toBe(false);
    feed.stop();
  });

  it('says so when Rithmic sends no history, and stays live', async () => {
    const fake = new FakeRithmic(undefined, ['0'], false, true);
    const feed = new RithmicFeed('GC', 0.1, fake, { now: () => NOW, history: { deadlineMs: 5000, maxPages: 3 } });
    const st: string[] = [];
    feed.onStatus((s, d) => st.push(`${s}:${d ?? ''}`));
    feed.start();
    for (let i = 0; i < 40; i++) await wait(5);
    expect(st.at(-1)).toMatch(/^live:.*Rithmic sent no history for this contract/);
    feed.stop();
  });

  it('one Rithmic session per page: panels never log in a second time, the chart takes the session over', async () => {
    const statuses = (feed: RithmicFeed) => {
      const st: string[] = [];
      feed.onStatus((s, d) => st.push(`${s}:${d ?? ''}`));
      return st;
    };
    const chartFake = new FakeRithmic();
    const chart = new RithmicFeed('NQ', 0.25, chartFake, { now: () => NOW, primary: true, history: { deadlineMs: 5000, maxPages: 3 } });
    chart.start();
    for (let i = 0; i < 20; i++) await wait(5);
    const panelFake = new FakeRithmic();
    const panel = new RithmicFeed('GC', 0.1, panelFake, { now: () => NOW });
    const pst = statuses(panel);
    panel.start();
    await wait(20);
    expect(pst.at(-1)).toMatch(/^error:Rithmic: one session per login/);
    expect(panelFake.conns.length).toBe(0); // never connected, never logged in
    expect(await testRithmic(new FakeRithmic())).toMatch(/press Disconnect first/);
    expect(chartFake.conns[1].closed).toBe(false); // the chart stays connected
    panel.stop();
    chart.stop();

    // A panel holding the session gives it to the chart.
    const p2 = new RithmicFeed('GC', 0.1, new FakeRithmic(), { now: () => NOW });
    const p2st = statuses(p2);
    p2.start();
    for (let i = 0; i < 10; i++) await wait(5);
    const c2Fake = new FakeRithmic();
    const c2 = new RithmicFeed('NQ', 0.25, c2Fake, { now: () => NOW, primary: true });
    c2.start();
    for (let i = 0; i < 10; i++) await wait(5);
    expect(p2st.at(-1)).toMatch(/^error:Rithmic: the chart took over/);
    expect(c2Fake.conns.length).toBeGreaterThan(0);
    c2.stop();
    p2.stop();
  });

  it('stops with a clear message when credentials are missing, the system is unknown or the login is rejected', async () => {
    const last = async (feed: RithmicFeed) => {
      const st: string[] = [];
      feed.onStatus((s, d) => st.push(`${s}:${d ?? ''}`));
      feed.start();
      await wait(30);
      feed.stop();
      return st.filter((s) => !s.startsWith('stopped')).at(-1) ?? '';
    };
    expect(await last(new RithmicFeed('NQ', 0.25, new FakeRithmic({ hasUser: false }), { now: () => NOW }))).toMatch(/^error:Rithmic: enter your Rithmic user and password/);
    expect(await last(new RithmicFeed('NQ', 0.25, new FakeRithmic({ hasUser: true, hasPassword: true, systemName: 'PropFirmX' }), { now: () => NOW }))).toMatch(
      /no system "PropFirmX".*Rithmic Test, Rithmic 01/,
    );
    expect(await last(new RithmicFeed('NQ', 0.25, new FakeRithmic(undefined, ['13', 'permission denied']), { now: () => NOW }))).toMatch(/^error:Rithmic login rejected: 13 permission denied/);
  });

  it('Test button: lists systems and logs in', async () => {
    expect(await testRithmic(new FakeRithmic())).toBe('OK — logged in to Rithmic Test (FCM AMP)');
    expect(await testRithmic(new FakeRithmic({ systemName: 'Rithmic Test' }))).toMatch(/gateway reached .*enter user \+ password/);
    expect(await testRithmic(new FakeRithmic(undefined, ['3', 'bad password']))).toBe('login rejected: 3 bad password');
  });

  it('is registered as a vendor feed with real aggressor data', () => {
    expect(isVendorKind('rithmic')).toBe(true);
    expect(VENDOR_KINDS.find((v) => v.kind === 'rithmic')).toMatchObject({ vendor: 'rithmic', group: 'broker' });
    expect(createFeed('rithmic', 'NQ')).toBeInstanceOf(RithmicFeed);
    expect(feedTradeQuality('rithmic')).toBe('real');
    expect(catalogEntry('rithmic')).toMatchObject({ group: 'broker' });
    expect(readFileSync(join(ROOT, 'index.html'), 'utf8')).toContain('<option value="rithmic">Rithmic (direct, R | Protocol API)</option>');
  });
});

// ───────────────────────────── Electron main process ─────────────────────────────

describe('per-user Rithmic gateway (web server)', () => {
  it('only Rithmic wss:// hosts', async () => {
    const { rithmicGatewayAllowed } = await import('../server/modules');
    expect(rithmicGatewayAllowed('wss://rituz00100.rithmic.com:443')).toBe(true);
    expect(rithmicGatewayAllowed('wss://rprotocol.rithmic.com:443')).toBe(true);
    for (const bad of ['ws://rituz00100.rithmic.com:443', 'wss://127.0.0.1:8080', 'wss://rithmic.com.evil.example', 'wss://evilrithmic.com', 'http://x', '', undefined])
      expect(rithmicGatewayAllowed(bad)).toBe(false);
  });
});

describe('Rithmic credentials in the main process', () => {
  const { fillRithmicLogin } = require('../electron/rithmicLogin.cjs');
  const { createVendorNet } = require('../electron/vendorNet.cjs');
  const { encodeFrame, createFrameParser, GUID } = require('../electron/wsClient.cjs');
  const dir = mkdtempSync(join(tmpdir(), 'tmrithmic-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const SECRET = 'pa$$-SECRET-✓';
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x5a)),
    decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString('utf8'),
  };

  it('fills user / password only into RequestLogin', () => {
    const login = Buffer.from(rtMsg.login(1, 'Rithmic Test', 'TradeMax', '1.0'));
    const out = pbDecode(fillRithmicLogin(login, { user: 'trader1', password: SECRET }));
    expect([out.str(RF.user), out.str(RF.password), out.str(RF.systemName), out.int(RF.infraType)]).toEqual(['trader1', SECRET, 'Rithmic Test', 1]);
    // The same placeholders inside another request are not filled.
    const other = Buffer.from(msg(RT.MARKET_DATA, [[RF.user, 'string', '{{user}}'], [RF.password, 'string', '{{password}}']]));
    expect(Buffer.compare(fillRithmicLogin(other, { user: 'trader1', password: SECRET }), other)).toBe(0);
    expect(fillRithmicLogin(login, { user: 'trader1' })).toBeNull();
    expect(fillRithmicLogin(Buffer.from([0x22, 0x09, 0x41]), { user: 'a', password: 'b' })).toBeNull();
  });

  it('binary WebSocket to the gateway: the login reaches the server filled in, secrets never reach the renderer', async () => {
    const logins: Array<ReturnType<typeof pbDecode>> = [];
    const http = createHttpServer();
    http.on('upgrade', (req, sock) => {
      const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + GUID).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.on(
        'data',
        createFrameParser((op: number, _fin: boolean, payload: Buffer) => {
          if (op !== 2) return;
          const m = pbDecode(payload);
          if (m.int(RF.templateId) !== RT.LOGIN) return;
          logins.push(m);
          sock.write(encodeFrame(2, Buffer.from(msg(RT.LOGIN_R, [[RF.userMsg, 'string', ['login']], [RF.rpCode, 'string', ['0']]])), false));
        }),
      );
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as AddressInfo).port;
    const events: Array<[string, { id: string; data?: unknown; state?: string }]> = [];
    const file = join(dir, 'vc.json');
    const vn = createVendorNet({ file, safeStorage, send: (ch: string, p: { id: string }) => events.push([ch, p]) });
    expect(vn.save('rithmic', { gateway: 'http://evil.example/' }).ok).toBe(false);
    expect(vn.save('rithmic', { systemName: 'bad\nname' }).ok).toBe(false);
    expect(vn.save('rithmic', { gateway: `ws://127.0.0.1:${port}`, systemName: 'Rithmic Test', user: 'trader1', password: SECRET }).ok).toBe(true);
    expect(vn.view().rithmic).toMatchObject({ gateway: `ws://127.0.0.1:${port}`, systemName: 'Rithmic Test', appName: 'TradeMax', hasUser: true, hasPassword: true });
    expect(JSON.stringify(vn.view())).not.toContain(SECRET);
    expect(readFileSync(file, 'utf8')).not.toContain(SECRET);

    expect(vn.open('r1', 'rithmic', 'ws').ok).toBe(true);
    for (let i = 0; i < 50 && !events.some((e) => e[1].state === 'open'); i++) await wait(20);
    expect(vn.write('r1', 'text frames are refused')).toBe(false);
    expect(vn.write('r1', rtMsg.login(1, 'Rithmic Test', 'TradeMax', '1.0'))).toBe(true);
    for (let i = 0; i < 50 && !events.some((e) => e[0] === 'vendor-data'); i++) await wait(20);
    expect(logins).toHaveLength(1);
    expect([logins[0].str(RF.user), logins[0].str(RF.password)]).toEqual(['trader1', SECRET]);
    const reply = events.find((e) => e[0] === 'vendor-data')![1].data as Uint8Array;
    expect(pbDecode(reply).int(RF.templateId)).toBe(RT.LOGIN_R);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(vn.open('r2', 'rithmic', 'hist').ok).toBe(true);
    expect(vn.open('r3', 'rithmic', 'l1').ok).toBe(false);

    // A second window logging in to the same plant is refused here, before Rithmic sees it (it would log r1 out).
    for (let i = 0; i < 50 && events.filter((e) => e[1].state === 'open').length < 2; i++) await wait(20);
    expect(vn.write('r2', rtMsg.login(3, 'Rithmic Test', 'TradeMax', '1.0'))).toBe(true); // history plant: allowed
    expect(vn.open('r4', 'rithmic', 'ws').ok).toBe(true);
    for (let i = 0; i < 50 && events.filter((e) => e[1].state === 'open').length < 3; i++) await wait(20);
    expect(vn.write('r4', rtMsg.login(1, 'Rithmic Test', 'TradeMax', '1.0'))).toBe(false);
    expect(events.find((e) => e[1].id === 'r4' && e[1].state === 'error')?.[1]).toMatchObject({ detail: expect.stringMatching(/already connected in another TradeMax/) });
    await wait(60);
    expect(logins.filter((m) => m.int(RF.infraType) === 1)).toHaveLength(1);
    vn.closeAll();
    http.close();
  });
});
