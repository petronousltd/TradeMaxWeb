import { describe, expect, it } from 'vitest';
import type { BridgeCommand } from '../src/feeds/bridgeProtocol';
import { BridgeLink, isBridgeFeed } from '../src/feeds/bridgeProtocol';
import { FeedBase } from '../src/feeds/feed';
import { attachBroker } from '../src/exec/brokers/attach';
import { attachBrokerIfConfigured, BROKER_KINDS, hasCredentials } from '../src/exec/brokers';
import type { BrokerAdapter, BrokerContext, BrokerKind, BrokerTransport } from '../src/exec/brokers/types';
import { LiveTrading, memoryKV, OrderRouter } from '../src/exec/routing';
import { PaperBroker } from '../src/exec/paper';

// Tuesday 2026-10-27 15:00 UTC = 11:00 New York (inside the default allowed hours).
const NOON = Date.UTC(2026, 9, 27, 15, 0);

class FakeFeed extends FeedBase {
  readonly name = 'Fake venue';
  readonly symbol = 'BTCUSDT';
  readonly rowSizeHint = 1;
  readonly hasDepth = false;
  started = 0;
  start(): void {
    this.started++;
  }
  stop(): void {
    this.started--;
  }
  print(price: number): void {
    this.emitTrade({ ts: NOON, price, size: 1, side: 'buy' });
  }
}

/** Broker adapter that records commands and lets the test emit execution messages. */
class FakeAdapter implements BrokerAdapter {
  readonly broker = 'fakebroker';
  readonly label = 'Fake broker';
  ctx?: BrokerContext;
  commands: BridgeCommand[] = [];
  stopped = false;
  start(ctx: BrokerContext): void {
    this.ctx = ctx;
    ctx.emit({ t: 'account', id: 'ACC-1', name: 'ACC-1', balance: 1000, currency: 'USDT', allowOrders: true, demo: true });
  }
  stop(): void {
    this.stopped = true;
  }
  command(cmd: BridgeCommand): boolean {
    this.commands.push(cmd);
    if (cmd.t === 'order') this.ctx!.emit({ t: 'order-ack', id: cmd.id, account: cmd.account, status: 'accepted' });
    return true;
  }
}

const transport = (settings: Record<string, unknown>): BrokerTransport => ({
  request: async () => ({ status: 0, body: 'unused' }),
  open: () => ({ write() {}, close() {} }),
  settings: async () => settings as Record<string, string | number | boolean | undefined>,
});

describe('direct broker connections (attachBroker)', () => {
  it('a broker link arms like a bridge and orders reach the adapter with their stop-loss; the kill switch flattens', () => {
    const feed = new FakeFeed();
    feed.feedKind = 'fakevenue';
    const adapter = new FakeAdapter();
    const kind: BrokerKind = { broker: 'fakebroker', label: 'Fake broker', feedKinds: ['fakevenue'], setup: '', create: () => adapter };
    expect(attachBroker(feed, kind, transport({}), { now: () => NOON })).toBe(adapter);
    expect(isBridgeFeed(feed)).toBe(true);
    const link = (feed as unknown as { bridge: import('../src/feeds/bridgeProtocol').BridgeLink }).bridge;
    expect(link.kind).toBe('broker');
    feed.start();
    expect(feed.started).toBe(1);
    expect(link.connected).toBe(true);
    expect(link.accounts.get('ACC-1')).toMatchObject({ name: 'ACC-1', ordersAllowed: true, demo: true });
    feed.print(60_000);
    expect(adapter.ctx!.lastPrice()).toBe(60_000);

    const live = new LiveTrading(memoryKV(), () => NOON);
    live.setLimits({ maxQtyPerOrder: 5, maxPosition: 5, maxRiskPerTrade: 1000, maxDailyLoss: 3000 });
    const arm = { mode: 'live-manual' as const, link, account: 'ACC-1', symbol: 'BTCUSDT', feedKind: 'fakevenue', pointValue: 1, tick: 0.1, lastPrice: () => 60_000 };
    expect(live.arm({ ...arm, typed: 'acc-1' })).toMatchObject({ ok: false }); // the exact account name is required
    expect(live.arm({ ...arm, typed: 'ACC-1' })).toEqual({ ok: true }); // no hello needed for a broker link

    live.confirmFn = () => true;
    const manual = new OrderRouter(new PaperBroker(), live).for('manual');
    expect(manual.enterChecked('long', 1, 59_800, 60_400, 'ATM')).toBeUndefined();
    expect(adapter.commands.find((c) => c.t === 'order')).toMatchObject({ t: 'order', account: 'ACC-1', symbol: 'BTCUSDT', side: 'buy', qty: 1, type: 'market', sl: 59_800, tp: 60_400 });
    const orders = adapter.commands.filter((c) => c.t === 'order').length;
    expect(manual.enterChecked('long', 1, undefined, undefined, 'x')).toBeDefined(); // refused before the broker
    expect(adapter.commands.filter((c) => c.t === 'order')).toHaveLength(orders);

    expect(live.kill('test')).toBe(true);
    expect(adapter.commands.at(-1)).toMatchObject({ t: 'flatten', account: 'ACC-1' });
    expect(live.mode).toBe('paper');

    feed.stop();
    expect(adapter.stopped).toBe(true);
    expect(link.connected).toBe(false);
  });

  it('takes over the command channel of a data-only vendor feed (keeps its link) but never replaces a trading bridge', () => {
    const feed = new FakeFeed();
    const vendorLink = new BridgeLink('vendor', () => false);
    Object.defineProperty(feed, 'bridge', { value: vendorLink, configurable: true });
    const adapter = new FakeAdapter();
    const kind: BrokerKind = { broker: 'fakebroker', label: 'Fake broker', feedKinds: ['oanda'], setup: '', create: () => adapter };
    expect(attachBroker(feed, kind, transport({}))).toBe(adapter);
    expect((feed as unknown as { bridge: BridgeLink }).bridge).toBe(vendorLink);
    feed.start();
    expect(vendorLink.send({ t: 'flatten', account: 'ACC-1' })).toBe(true);
    expect(adapter.commands.at(-1)).toMatchObject({ t: 'flatten' });

    const nt8 = new FakeFeed();
    Object.defineProperty(nt8, 'bridge', { value: new BridgeLink('nt8', () => true), configurable: true });
    expect(attachBroker(nt8, kind, transport({}))).toBeUndefined();
  });

  it('only attaches when the broker for that feed has all its keys saved', async () => {
    expect(hasCredentials({ baseUrl: 'x', hasApiKey: true, hasApiSecret: true })).toBe(true);
    expect(hasCredentials({ baseUrl: 'x', hasApiKey: true, hasApiSecret: false })).toBe(false);
    expect(hasCredentials({ baseUrl: 'x' })).toBe(false);
    const kind: BrokerKind = { broker: 'fakebroker', label: 'Fake broker', feedKinds: ['fakevenue'], setup: '', create: () => new FakeAdapter() };
    BROKER_KINDS.push(kind);
    try {
      const a = new FakeFeed();
      expect(await attachBrokerIfConfigured(a, 'fakevenue', { transport: transport({ hasToken: false }) })).toBeUndefined();
      expect(isBridgeFeed(a)).toBe(false);
      expect(await attachBrokerIfConfigured(a, 'othervenue', { transport: transport({ hasToken: true }) })).toBeUndefined();
      expect(await attachBrokerIfConfigured(a, 'fakevenue', { transport: transport({ hasToken: true }) })).toBe('Fake broker');
      expect(isBridgeFeed(a)).toBe(true);
    } finally {
      BROKER_KINDS.splice(BROKER_KINDS.indexOf(kind), 1);
    }
  });
});

describe('review fixes: broker links in LIVE', () => {
  it('market data through the feed keeps the link fresh, so LIVE AUTO is not disarmed as stale', () => {
    let now = NOON;
    const feed = new FakeFeed();
    const adapter = new FakeAdapter();
    const kind: BrokerKind = { broker: 'fakebroker', label: 'Fake broker', feedKinds: ['fakevenue'], setup: '', create: () => adapter };
    attachBroker(feed, kind, transport({}), { now: () => now });
    feed.start();
    const link = (feed as unknown as { bridge: import('../src/feeds/bridgeProtocol').BridgeLink }).bridge;
    feed.print(60_000);
    expect(link.lastDataAt).toBe(NOON);
    const live = new LiveTrading(memoryKV(), () => now);
    live.setLimits({ maxQtyPerOrder: 5, maxPosition: 5, maxRiskPerTrade: 1000, maxDailyLoss: 3000 });
    expect(live.arm({ mode: 'live-auto', link, account: 'ACC-1', typed: 'ACC-1', symbol: 'BTCUSDT', feedKind: 'fakevenue', pointValue: 1, tick: 0.1, lastPrice: () => 60_000 })).toEqual({ ok: true });
    now += 2000;
    feed.print(60_010);
    live.tick();
    expect(live.mode).toBe('live-auto');
  });

  it('a stop fill that arrives after the flat position snapshot is booked as the exit, not a phantom entry', () => {
    const feed = new FakeFeed();
    const adapter = new FakeAdapter();
    const kind: BrokerKind = { broker: 'fakebroker', label: 'Fake broker', feedKinds: ['fakevenue'], setup: '', create: () => adapter };
    attachBroker(feed, kind, transport({}), { now: () => NOON });
    feed.start();
    const link = (feed as unknown as { bridge: import('../src/feeds/bridgeProtocol').BridgeLink }).bridge;
    const live = new LiveTrading(memoryKV(), () => NOON);
    live.setLimits({ maxQtyPerOrder: 5, maxPosition: 5, maxRiskPerTrade: 1000, maxDailyLoss: 3000 });
    live.arm({ mode: 'live-manual', link, account: 'ACC-1', typed: 'ACC-1', symbol: 'BTCUSDT', feedKind: 'fakevenue', pointValue: 1, tick: 0.1, lastPrice: () => 60_000 });
    live.confirmFn = () => true;
    const fills: string[] = [];
    live.onLiveFill((e) => fills.push(`${e.fill.kind} ${e.fill.side} ${e.fill.qty}`));
    const manual = new OrderRouter(new PaperBroker(), live).for('manual');
    expect(manual.enterChecked('long', 1, 59_800, 60_400, 'ATM')).toBeUndefined();
    const ctx = adapter.ctx!;
    ctx.emit({ t: 'fill', id: 'x', account: 'ACC-1', symbol: 'BTCUSDT', side: 'buy', qty: 1, price: 60_000, ts: NOON, role: 'entry' });
    ctx.emit({ t: 'position', account: 'ACC-1', symbol: 'BTCUSDT', qty: 1, avg: 60_000 });
    // The broker reports flat before the SL fill shows up in its trade list.
    ctx.emit({ t: 'position', account: 'ACC-1', symbol: 'BTCUSDT', qty: 0, avg: 0 });
    ctx.emit({ t: 'fill', id: 'y', account: 'ACC-1', symbol: 'BTCUSDT', side: 'sell', qty: 1, price: 59_800, ts: NOON + 1000, role: 'sl' });
    expect(fills).toEqual(['entry long 1', 'stop long 1']);
    expect(manual.enterChecked('long', 1, 59_800, 60_400, 'ATM')).toBeUndefined(); // no phantom position blocks a new entry
  });

  it('a multi-lot stop split into several fills after the flat snapshot books every fill (audit fix)', () => {
    const feed = new FakeFeed();
    const adapter = new FakeAdapter();
    const kind: BrokerKind = { broker: 'fakebroker', label: 'Fake broker', feedKinds: ['fakevenue'], setup: '', create: () => adapter };
    attachBroker(feed, kind, transport({}), { now: () => NOON });
    feed.start();
    const link = (feed as unknown as { bridge: import('../src/feeds/bridgeProtocol').BridgeLink }).bridge;
    const live = new LiveTrading(memoryKV(), () => NOON);
    live.setLimits({ maxQtyPerOrder: 5, maxPosition: 5, maxRiskPerTrade: 1000, maxDailyLoss: 3000 });
    live.arm({ mode: 'live-manual', link, account: 'ACC-1', typed: 'ACC-1', symbol: 'BTCUSDT', feedKind: 'fakevenue', pointValue: 1, tick: 0.1, lastPrice: () => 60_000 });
    live.confirmFn = () => true;
    const fills: string[] = [];
    live.onLiveFill((e) => fills.push(`${e.fill.kind} ${e.fill.side} ${e.fill.qty}`));
    const manual = new OrderRouter(new PaperBroker(), live).for('manual');
    expect(manual.enterChecked('long', 3, 59_900, 60_400, 'ATM')).toBeUndefined();
    const ctx = adapter.ctx!;
    ctx.emit({ t: 'fill', id: 'x', account: 'ACC-1', symbol: 'BTCUSDT', side: 'buy', qty: 3, price: 60_000, ts: NOON, role: 'entry' });
    ctx.emit({ t: 'position', account: 'ACC-1', symbol: 'BTCUSDT', qty: 3, avg: 60_000 });
    ctx.emit({ t: 'position', account: 'ACC-1', symbol: 'BTCUSDT', qty: 0, avg: 0 });
    for (let k = 0; k < 3; k++) ctx.emit({ t: 'fill', id: `y${k}`, account: 'ACC-1', symbol: 'BTCUSDT', side: 'sell', qty: 1, price: 59_900, ts: NOON + 1000 + k, role: 'sl' });
    expect(fills).toEqual(['entry long 3', 'stop long 1', 'stop long 1', 'stop long 1']);
    // A 4th stray fill after all 3 lots were booked is dropped (nothing left to close).
    ctx.emit({ t: 'fill', id: 'y9', account: 'ACC-1', symbol: 'BTCUSDT', side: 'sell', qty: 1, price: 59_900, ts: NOON + 2000, role: 'sl' });
    expect(fills.length).toBe(4);
  });
});
