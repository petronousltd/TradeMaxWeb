import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { FeedStatus } from '../src/feeds/feed';
import { EnergyFeed, HyperliquidFeed, OkxFeed } from '../src/feeds/exchanges';
import { futuresPointValue, futuresRoot, futuresTick } from '../src/feeds/futuresSpecs';
import { hasHistory } from '../src/feeds/history';
import { ApexBridgeFeed, APEX_SYMBOLS } from '../src/feeds/ninjaBridge';
import { autoRowSize, createFeed, DEFAULT_SYMBOL, normalizeSymbol } from '../src/feeds/registry';
import { catalogEntry, FEED_CATALOG } from '../src/feeds/health';
import { fallbackSymbols } from '../src/feeds/symbols';
import {
  alertToPaperOrder,
  pineAlertJsonTemplate,
  pineLevelsScript,
  resolveTradingViewSymbol,
  tickerMatches,
  toTradingViewSymbol,
  tradingViewChartUrl,
  TradingViewNoSourceFeed,
  TradingViewPresetFeed,
  TvAlert,
} from '../src/feeds/tradingview';

const require = createRequire(import.meta.url);
const tv = require('../electron/tvWebhook.cjs') as {
  parseTvAlert(body: string): { ok: true; alert: Omit<TvAlert, 'id' | 'receivedAt'>; passphrase?: string } | { ok: false; error: string };
  checkSecret(expected: string, got: unknown): boolean;
  createTvWebhookServer(o: { port: number; secret?: string; onAlert(a: TvAlert): void }): {
    start(): Promise<number>;
    stop(): Promise<void>;
    status(): { listening: boolean; host: string; port: number; accepted: number; rejected: number };
  };
  postTestAlert(port: number, secret: string): Promise<{ status: number; body: string }>;
};

describe('TradingView symbol mapping (→ free Hyperliquid sources)', () => {
  const r = (s: string) => {
    const x = resolveTradingViewSymbol(s);
    return `${x.kind} ${x.symbol}`;
  };

  it('maps commodities, indices, FX and stocks to the Hyperliquid xyz dex', () => {
    expect(r('NYMEX:CL1!')).toBe('energy xyz:CL');
    expect(r('NYMEX:CL2!')).toBe('energy xyz:CL');
    expect(r('ICEEUR:BRN1!')).toBe('energy xyz:BRENTOIL');
    expect(r('NYMEX:NG1!')).toBe('energy xyz:NATGAS');
    expect(r('NYMEX:HO1!')).toBe('energy xyz:HO');
    expect(r('TVC:GOLD')).toBe('energy xyz:GOLD');
    expect(r('COMEX:GC1!')).toBe('energy xyz:GOLD');
    expect(r('OANDA:XAUUSD')).toBe('energy xyz:GOLD');
    expect(r('TVC:SILVER')).toBe('energy xyz:SILVER');
    expect(r('COMEX:HG1!')).toBe('energy xyz:COPPER');
    expect(r('SP:SPX')).toBe('energy xyz:SP500');
    expect(r('CME_MINI:ES1!')).toBe('energy xyz:SP500');
    expect(r('CME:ESZ2026')).toBe('energy xyz:SP500');
    expect(r('CME_MINI:NQ1!')).toBe('energy xyz:XYZ100');
    expect(r('TVC:NI225')).toBe('energy xyz:JP225');
    expect(r('OANDA:EURUSD')).toBe('energy xyz:EUR');
    expect(r('FX:USDJPY')).toBe('energy xyz:JPY');
    expect(r('OANDA:GBPUSD')).toBe('energy xyz:GBP');
    expect(r('NASDAQ:AAPL')).toBe('energy xyz:AAPL');
    expect(r('NYSE:ORCL')).toBe('energy xyz:ORCL');
    expect(r('NYSE:GOLD')).toBe('none NYSE:GOLD'); // Barrick Gold the stock, not xyz:GOLD the metal
    expect(r('tsla')).toBe('energy xyz:TSLA');
  });

  it('maps crypto to Hyperliquid perps (OKX when asked) and reports symbols with no free source', () => {
    expect(r('BINANCE:BTCUSDT')).toBe('hyperliquid BTC');
    expect(r('BINANCE:ETHUSDT.P')).toBe('hyperliquid ETH');
    expect(r('COINBASE:SOLUSD')).toBe('hyperliquid SOL');
    expect(r('OKX:BTCUSDT.P')).toBe('okx BTC-USDT-SWAP');
    for (const s of ['TVC:VIX', 'TVC:DXY', 'OANDA:AUDNZD', 'CBOT:ZN1!', 'LSE:VOD']) expect(resolveTradingViewSymbol(s).kind, s).toBe('none');
    expect(resolveTradingViewSymbol('TVC:VIX').note).toBe('no free source for TVC:VIX (xyz:VIX is delisted)');
    expect(resolveTradingViewSymbol('LSE:VOD').note).toBe('no free source for LSE:VOD');
  });

  it('keeps status notes short', () => {
    expect(resolveTradingViewSymbol('nymex:cl1!').note).toBe('TradingView NYMEX:CL1! → Hyperliquid xyz:CL');
    expect(resolveTradingViewSymbol('BINANCE:BTCUSDT').note).toBe('TradingView BINANCE:BTCUSDT → Hyperliquid BTC');
  });

  it('the tradingview feed kind wraps the resolved free feed, with history and short status', () => {
    expect(DEFAULT_SYMBOL.tradingview).toBe('NYMEX:CL1!');
    expect(normalizeSymbol('tradingview', 'nymex:cl1!')).toBe('NYMEX:CL1!');
    const f = createFeed('tradingview', 'nymex:cl1!') as TradingViewPresetFeed;
    expect(f).toBeInstanceOf(TradingViewPresetFeed);
    expect(f.symbol).toBe('NYMEX:CL1!');
    expect(f.inner).toBeInstanceOf(EnergyFeed);
    expect(f.inner.symbol).toBe('xyz:CL');
    expect(f.rowSizeHint).toBe(0.01);
    expect(f.hasDepth).toBe(true);
    expect(f.feedKind).toBe('tradingview');
    expect(hasHistory(f)).toBe(true);
    const st: Array<[FeedStatus, string | undefined]> = [];
    f.onStatus((s, d) => st.push([s, d]));
    (f.inner as unknown as { emitStatus(s: FeedStatus, d?: string): void }).emitStatus('live', 'trades + book');
    (f.inner as unknown as { emitStatus(s: FeedStatus, d?: string): void }).emitStatus('reconnecting', 'retry in 2s');
    expect(st).toEqual([
      ['live', 'TradingView NYMEX:CL1! → Hyperliquid xyz:CL'],
      ['reconnecting', 'TradingView NYMEX:CL1! → Hyperliquid xyz:CL: retry in 2s'],
    ]);

    const b = createFeed('tradingview', 'BINANCE:BTCUSDT') as TradingViewPresetFeed;
    expect(b.inner).toBeInstanceOf(HyperliquidFeed);
    expect(b.inner.symbol).toBe('BTC');
    expect((createFeed('tradingview', 'OKX:ETHUSDT.P') as TradingViewPresetFeed).inner).toBeInstanceOf(OkxFeed);

    expect(autoRowSize('tradingview', 'CME_MINI:ES1!')).toBe(0.25);
    expect(autoRowSize('tradingview', 'OANDA:EURUSD')).toBe(0.00005);
    expect(autoRowSize('tradingview', 'NASDAQ:AAPL')).toBe(0.01);
    expect(autoRowSize('tradingview', 'BINANCE:BTCUSDT')).toBe(5);

    const none = createFeed('tradingview', 'TVC:VIX');
    expect(none).toBeInstanceOf(TradingViewNoSourceFeed);
    const ns: Array<[FeedStatus, string | undefined]> = [];
    none!.onStatus((s, d) => ns.push([s, d]));
    none!.start();
    expect(ns).toEqual([['error', 'no free source for TVC:VIX (xyz:VIX is delisted)']]);
    expect(hasHistory(none!)).toBe(false);
  });

  it('picker list and catalog', () => {
    const list = fallbackSymbols('tradingview');
    expect(list.map((s) => s.symbol)).toContain('NYMEX:CL1!');
    for (const s of list) expect(resolveTradingViewSymbol(s.symbol).kind, s.symbol).not.toBe('none');
    expect(catalogEntry('tradingview')).toMatchObject({ hosts: ['api.hyperliquid.xyz'], checkable: true, depth: true });
    expect(FEED_CATALOG.some((e) => e.kind === 'yahoo')).toBe(false);
    expect(createFeed('yahoo', 'CL=F')).toBeUndefined();
  });

  it('maps app symbols back to TradingView for "Open in TradingView"', () => {
    expect(toTradingViewSymbol('energy', 'xyz:CL')).toBe('NYMEX:CL1!');
    expect(toTradingViewSymbol('energy', 'xyz:SP500')).toBe('CME_MINI:ES1!');
    expect(toTradingViewSymbol('energy', 'xyz:AAPL')).toBe('AAPL');
    expect(toTradingViewSymbol('hyperliquid', 'xyz:GOLD')).toBe('COMEX:GC1!');
    expect(toTradingViewSymbol('hyperliquid', 'BTC')).toBe('BINANCE:BTCUSDT.P');
    expect(toTradingViewSymbol('tradingview', 'nymex:cl1!')).toBe('NYMEX:CL1!');
    expect(toTradingViewSymbol('apex', 'MNQ')).toBe('CME_MINI:MNQ1!');
    expect(toTradingViewSymbol('apex', 'GC')).toBe('COMEX:GC1!');
    expect(toTradingViewSymbol('binance', 'BTCUSDT')).toBe('BINANCE:BTCUSDT.P');
    expect(toTradingViewSymbol('okx', 'ETH-USDT-SWAP')).toBe('OKX:ETHUSDT.P');
    expect(toTradingViewSymbol('deriv', 'frxEURUSD')).toBe('FX:EURUSD');
    expect(toTradingViewSymbol('synthetic', 'X')).toBeUndefined();
    expect(tradingViewChartUrl('NYMEX:CL1!')).toBe('https://www.tradingview.com/chart/?symbol=NYMEX%3ACL1!');
  });

  it('matches alert tickers to the chart symbol loosely', () => {
    expect(tickerMatches('CL1!', 'NYMEX:CL1!')).toBe(true);
    expect(tickerMatches('ESZ2026', 'CME_MINI:ES1!')).toBe(true);
    expect(tickerMatches('BTCUSDT', 'BTC')).toBe(true);
    expect(tickerMatches('CL', 'xyz:CL')).toBe(true);
    expect(tickerMatches(undefined, 'ES1!')).toBe(true);
    expect(tickerMatches('NQ1!', 'ES1!')).toBe(false);
  });
});

describe('TradingView webhook payloads', () => {
  it('parses strategy JSON, nested strategy.order.action and flat positions', () => {
    const r = tv.parseTvAlert(JSON.stringify({ passphrase: 's3cret', ticker: 'CL1!', exchange: 'NYMEX', price: '71.25', side: 'buy', qty: 2, interval: '5', message: 'go' }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.passphrase).toBe('s3cret');
    expect(r.alert).toEqual({ format: 'json', ticker: 'CL1!', exchange: 'NYMEX', price: 71.25, side: 'buy', qty: 2, stop: undefined, target: undefined, interval: '5', message: 'go' });
    expect(JSON.stringify(r.alert)).not.toContain('s3cret'); // secret never forwarded

    const n = tv.parseTvAlert(JSON.stringify({ passphrase: 'x', ticker: 'ES1!', side: 'long', strategy: { order: { action: 'sell', contracts: 3 }, market_position: 'short' } }));
    expect(n.ok && n.alert.side).toBe('sell');
    expect(n.ok && n.alert.qty).toBe(3);
    expect(n.ok && n.alert.strategy).toEqual({ action: 'sell', contracts: 3, position: 'short' });

    const flat = tv.parseTvAlert(JSON.stringify({ passphrase: 'x', 'strategy.order.action': 'sell', position: 'flat' }));
    expect(flat.ok && flat.alert.side).toBe('flat');
  });

  it('parses plain text alerts (ticker, qty, price) without echoing the passphrase, and rejects junk', () => {
    const t = tv.parseTvAlert('BUY 2 CME_MINI:ES1! @ 5,012.25 passphrase=abc');
    expect(t.ok).toBe(true);
    if (t.ok) {
      expect(t.alert).toMatchObject({ format: 'text', side: 'buy', ticker: 'ES1!', exchange: 'CME_MINI', qty: 2, price: 5012.25, message: 'BUY 2 CME_MINI:ES1! @ 5,012.25' });
      expect(t.passphrase).toBe('abc');
      expect(t.alert.message).not.toContain('abc');
    }
    const s = tv.parseTvAlert('SELL NQ1! @ 26000 passphrase=pw');
    expect(s.ok && s.alert).toMatchObject({ ticker: 'NQ1!', side: 'sell', price: 26000, message: 'SELL NQ1! @ 26000' });
    const ex = tv.parseTvAlert('ticker=CL1! side=exit price=70.1 passphrase=abc');
    expect(ex.ok && ex.alert).toMatchObject({ ticker: 'CL1!', side: 'flat', price: 70.1 });
    expect(tv.parseTvAlert('')).toEqual({ ok: false, error: 'empty body' });
    expect(tv.parseTvAlert('{bad json')).toEqual({ ok: false, error: 'invalid JSON' });
  });

  it('checks the passphrase in constant time and never accepts an empty secret', () => {
    const k = 'correct-horse-battery';
    expect(tv.checkSecret(k, k)).toBe(true);
    expect(tv.checkSecret(k, k + 'x')).toBe(false);
    expect(tv.checkSecret(k, undefined)).toBe(false);
    expect(tv.checkSecret('', '')).toBe(false);
    // Guessable secrets are refused outright, even when they match.
    expect(tv.checkSecret('abc', 'abc')).toBe(false);
  });

  it('listener on 127.0.0.1 accepts good alerts, rejects bad passphrases, wrong methods and oversize bodies', async () => {
    const got: TvAlert[] = [];
    const pw = 'webhook-passphrase-0123';
    const srv = tv.createTvWebhookServer({ port: 0, secret: pw, onAlert: (a) => got.push(a) });
    const port = await srv.start();
    try {
      expect(srv.status()).toMatchObject({ listening: true, host: '127.0.0.1' });
      expect((await tv.postTestAlert(port, pw)).status).toBe(200);
      expect((await tv.postTestAlert(port, 'nope')).status).toBe(401);
      const url = `http://127.0.0.1:${port}/webhook`;
      expect((await fetch(url, { method: 'PUT', body: 'x' })).status).toBe(405);
      expect((await fetch(url, { method: 'POST', body: 'x'.repeat(70_000) }).catch(() => ({ status: 413 }))).status).toBe(413);
      expect((await fetch(url, { method: 'POST', body: '' })).status).toBe(400);
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({ id: 1, ticker: 'TEST', side: 'buy', price: 100 });
      expect(srv.status()).toMatchObject({ accepted: 1, rejected: 2 });
      // A web page the user visits cannot post alerts (browsers always send an Origin).
      expect((await fetch(url, { method: 'POST', headers: { Origin: 'https://evil.example' }, body: JSON.stringify({ passphrase: pw, ticker: 'X', side: 'buy' }) })).status).toBe(403);
    } finally {
      await srv.stop();
    }
    await expect(tv.createTvWebhookServer({ port: 0, onAlert: () => undefined }).start()).rejects.toThrow(/passphrase/);
  });

  it('turns alerts into PAPER broker decisions', () => {
    const a = (x: Partial<TvAlert>): TvAlert => ({ id: 1, receivedAt: 0, format: 'json', ...x });
    expect(alertToPaperOrder(a({ side: 'buy', price: 100 }), { rowSize: 0.25 })).toEqual({ action: 'enter', side: 'long', qty: 1, stop: 95, target: undefined });
    expect(alertToPaperOrder(a({ side: 'sell', qty: 2, stop: 101, target: 90 }), { rowSize: 0.25, lastPrice: 100, stopRows: 4 })).toEqual({ action: 'enter', side: 'short', qty: 2, stop: 101, target: 90 });
    expect(alertToPaperOrder(a({ side: 'sell', stop: 99 }), { rowSize: 1, lastPrice: 100, stopRows: 3 })).toMatchObject({ stop: 103 }); // stop on wrong side ignored
    expect(alertToPaperOrder(a({ side: 'buy' }), { rowSize: 1, lastPrice: 100, position: 'short' }).action).toBe('reverse');
    expect(alertToPaperOrder(a({ side: 'buy' }), { rowSize: 1, lastPrice: 100, position: 'long' })).toEqual({ action: 'skip', reason: 'already long' });
    expect(alertToPaperOrder(a({ side: 'flat' }), { rowSize: 1, position: 'long' })).toEqual({ action: 'flatten' });
    expect(alertToPaperOrder(a({ side: 'buy' }), { rowSize: 1 }).action).toBe('skip');
    expect(alertToPaperOrder(a({}), { rowSize: 1, lastPrice: 1 }).action).toBe('skip');
  });

  it('templates: alert JSON and Pine levels', () => {
    const j = pineAlertJsonTemplate('my"pw');
    expect(j).toContain('"passphrase": "mypw"');
    expect(j).toContain('{{strategy.order.action}}');
    const pine = pineLevelsScript('Levels', 'CL', [{ label: 'VAH', price: 71.5, color: '#2f81f7' }, { label: 'bad', price: NaN }]);
    expect(pine).toContain('//@version=5');
    expect(pine).toContain('hline(71.5, "VAH", color = color.new(#2f81f7, 0)');
    expect(pine).not.toContain('bad');
  });
});

describe('Apex preset', () => {
  it('is a NinjaTrader bridge preset with CME tick row sizes and feedKind apex', () => {
    // Every Apex product, each with a known CME tick (so the row size is the contract's own tick) and a point value.
    expect(APEX_SYMBOLS.length).toBeGreaterThanOrEqual(40);
    for (const s of ['ES', 'NQ', 'YM', 'RTY', 'EMD', 'NKD', 'MNQ', 'M6A', '6E', '6J', '6N', 'CL', 'QG', 'RB', 'GC', 'PA', 'ZC', 'ZL', 'LE', 'HE', 'MBT', 'MET']) {
      expect(APEX_SYMBOLS, s).toContain(s);
      expect(futuresTick(s), s).toBeGreaterThan(0);
      expect(futuresPointValue(s), s).toBeGreaterThan(0);
    }
    const groups = new Set(fallbackSymbols('apex').map((s) => s.market));
    expect([...groups]).toEqual(['indices', 'micros', 'currencies', 'energy', 'metals', 'grains', 'meats', 'crypto']);
    expect(fallbackSymbols('apex').find((s) => s.symbol === 'LE')?.name).toBe('LE · Live Cattle');
    const rows: Record<string, number> = { NQ: 0.25, ES: 0.25, MNQ: 0.25, MES: 0.25, CL: 0.01, GC: 0.1, YM: 1, RTY: 0.1, MCL: 0.01, MGC: 0.1 };
    for (const [s, r] of Object.entries(rows)) expect(autoRowSize('apex', s), s).toBe(r);
    expect(autoRowSize('apex', 'NQZ6')).toBe(0.25);
    expect(autoRowSize('apex', 'unknown')).toBe(0.25);
    expect(futuresRoot('MNQ 12-26')).toBe('MNQ');
    expect(futuresTick('CME_MINI:ES1!')).toBe(0.25);
    const f = createFeed('apex', 'cl');
    expect(f).toBeInstanceOf(ApexBridgeFeed);
    expect(f!.symbol).toBe('CL');
    expect(f!.rowSizeHint).toBe(0.01);
    expect(f!.hasDepth).toBe(true);
    expect(f!.feedKind).toBe('apex');
    expect(f!.name).toMatch(/^Apex \(via NinjaTrader bridge/);
    expect(catalogEntry('apex')).toMatchObject({ group: 'local', checkable: false });
  });

  it('adds the setup steps to the status while NT8 is not connected', () => {
    const f = new ApexBridgeFeed('NQ', 0.25, 1);
    const st: Array<string | undefined> = [];
    f.onStatus((_s, d) => st.push(d));
    (f as unknown as { emitStatus(s: FeedStatus, d?: string): void }).emitStatus('reconnecting', 'retry in 1s');
    (f as unknown as { emitStatus(s: FeedStatus, d?: string): void }).emitStatus('live');
    expect(st[0]).toMatch(/^retry in 1s — Apex setup: 1\) install the TradeMax bridge indicator .*copy bridges\/ninjatrader\/TradeMaxBridge\.cs into Documents\\NinjaTrader 8\\bin/);
    expect(st[0]).toContain('connect to your Apex account');
    expect(st[1]).toContain('make sure the NT8 chart is NQ');
  });
});
