import { describe, expect, it } from 'vitest';
import { BridgeCommand, BridgeLink, encodeCommand, parseExecEvent } from '../src/feeds/bridgeProtocol';
import { DEFAULT_LIVE_LIMITS, LiveRiskGate, OrderIntent } from '../src/exec/liveRisk';
import { K_LIMITS, K_LOCK, LiveTrading, memoryKV, OrderRouter, PROP_WARNING } from '../src/exec/routing';
import { Fill, PaperBroker } from '../src/exec/paper';

// Tuesday 2026-10-27 15:00 UTC = 11:00 New York (inside the default 09:30–16:00 window).
const NOON = Date.UTC(2026, 9, 27, 15, 0);

const intent = (o: Partial<OrderIntent> = {}): OrderIntent => ({
  source: 'manual',
  symbol: 'NQ 12-26',
  side: 'buy',
  qty: 1,
  stop: 19_990,
  target: 20_020,
  refPrice: 20_000,
  pointValue: 2,
  positionQty: 0,
  ...o,
});

function gate(limits = {}): LiveRiskGate {
  const g = new LiveRiskGate({ ...DEFAULT_LIVE_LIMITS, maxQtyPerOrder: 2, maxPosition: 2, maxRiskPerTrade: 100, ...limits });
  g.chartSymbol = 'NQ 12-26';
  return g;
}

describe('live risk gate: every limit rejects', () => {
  it('accepts a compliant order and reports its $ risk', () => {
    expect(gate().check(intent(), NOON)).toEqual({ ok: true, riskUsd: 20 });
  });
  it('stop-loss required (missing, zero, wrong side)', () => {
    const g = gate();
    expect(g.check(intent({ stop: undefined }), NOON)).toMatchObject({ ok: false, reason: 'stop-loss required on every live order' });
    expect(g.check(intent({ stop: 0 }), NOON).ok).toBe(false);
    expect(g.check(intent({ stop: 20_010 }), NOON)).toMatchObject({ ok: false, reason: expect.stringMatching(/wrong side/) });
  });
  it('max qty per order / max open position', () => {
    const g = gate();
    expect(g.check(intent({ qty: 3 }), NOON)).toMatchObject({ ok: false, reason: 'qty 3 > max per order 2' });
    expect(g.check(intent({ qty: 2, positionQty: 1, stop: 19_999 }), NOON)).toMatchObject({ ok: false, reason: 'position would be 3 > max 2' });
    expect(g.check(intent({ side: 'sell', qty: 1, positionQty: 2, stop: 20_010, target: 19_980 }), NOON).ok).toBe(true); // reduces
  });
  it('max $ risk per trade', () => {
    expect(gate().check(intent({ stop: 19_900 }), NOON)).toMatchObject({ ok: false, reason: '$ risk 200.00 > max 100' });
  });
  it('orders per minute and per day', () => {
    const g = gate({ maxOrdersPerMinute: 2, maxOrdersPerDay: 3 });
    g.recordOrder(NOON);
    g.recordOrder(NOON + 1000);
    expect(g.check(intent(), NOON + 2000)).toMatchObject({ ok: false, reason: 'max 2 orders per minute' });
    expect(g.check(intent(), NOON + 61_000).ok).toBe(true);
    g.recordOrder(NOON + 61_000);
    expect(g.check(intent(), NOON + 200_000)).toMatchObject({ ok: false, reason: 'max 3 orders per day' });
  });
  it('allowed hours and symbol whitelist (defaults to the chart symbol)', () => {
    const g = gate();
    expect(g.check(intent(), Date.UTC(2026, 9, 27, 22, 0))).toMatchObject({ ok: false, reason: expect.stringMatching(/outside allowed hours/) });
    expect(g.check(intent({ symbol: 'ES 12-26' }), NOON)).toMatchObject({ ok: false, reason: expect.stringMatching(/not in the live whitelist \(NQ 12-26\)/) });
    const g2 = gate({ symbols: ['ES 12-26'] });
    expect(g2.check(intent({ symbol: 'ES 12-26' }), NOON).ok).toBe(true);
    expect(g2.check(intent(), NOON).ok).toBe(false);
  });
  it('daily loss (realised + open) locks the day; consecutive losses lock', () => {
    const g = gate({ maxDailyLoss: 100, maxConsecLosses: 2 });
    expect(g.onExit(-40, 1, NOON)).toBeUndefined();
    expect(g.setUnrealized(-70, NOON)).toMatch(/daily loss -110\.00 ≤ −100/);
    expect(g.check(intent(), NOON)).toMatchObject({ ok: false, reason: expect.stringMatching(/^locked for today/) });
    expect(g.check(intent({ reducing: true }), NOON).ok).toBe(true); // flatten always allowed
    expect(g.lockedReason(NOON + 86_400_000)).toBeUndefined(); // next day unlocks
    const c = gate({ maxConsecLosses: 2, maxDailyLoss: 10_000 });
    c.onExit(-1, 1, NOON);
    expect(c.onExit(-1, 1, NOON)).toBe('2 consecutive losses');
  });
  it('prop rules (Setups prop tracker) feed the gate', () => {
    const g = gate({ maxDailyLoss: 10_000 });
    g.prop = { rules: { name: 'p', startBalance: 50_000, dailyLossLimit: 0, trailingDrawdown: 500, trailingMode: 'intraday', trailLockOffset: 100, consistencyPct: 0, maxContracts: 10, profitTarget: 0 }, trades: [] };
    expect(g.check(intent(), NOON).ok).toBe(true);
    g.unrealized = -600;
    expect(g.check(intent(), NOON)).toMatchObject({ ok: false, reason: expect.stringMatching(/^prop rule: trailing drawdown/) });
  });
});

/** Bridge link with a recorded command channel and an account that allows orders. */
function bridge(opts: { allowed?: boolean; v?: number } = {}) {
  const sent: BridgeCommand[] = [];
  const link = new BridgeLink('nt8', (line) => {
    sent.push(JSON.parse(line));
    return true;
  });
  link.handle({ t: 'hello', v: opts.v ?? 2, src: 'nt8', symbol: 'NQ 12-26', tickSize: 0.25, pointValue: 2, orders: { allowed: opts.allowed ?? true } });
  link.handle({ t: 'account', id: 'Sim101', name: 'Sim101', balance: 50_000, allowOrders: opts.allowed ?? true, demo: true });
  link.lastDataAt = NOON;
  return { link, sent };
}

function controller(kv = memoryKV()) {
  let now = NOON;
  const live = new LiveTrading(kv, () => now);
  live.setLimits({ maxQtyPerOrder: 2, maxPosition: 2, maxRiskPerTrade: 100, maxDailyLoss: 300 });
  return { live, setNow: (t: number) => (now = t), kv };
}

const armParams = (link: BridgeLink, o: Record<string, unknown> = {}) => ({
  mode: 'live-manual' as const,
  link,
  account: 'Sim101',
  typed: 'Sim101',
  symbol: 'NQ 12-26',
  feedKind: 'ninja',
  pointValue: 2,
  tick: 0.25,
  lastPrice: () => 20_000,
  ...o,
});

describe('LIVE controller: arming', () => {
  it('every start is PAPER (even with persisted limits / a stored mode)', () => {
    const kv = memoryKV({ [K_LIMITS]: JSON.stringify({ maxQtyPerOrder: 5 }), 'trademax.live.mode': 'live-auto' });
    const live = new LiveTrading(kv, () => NOON);
    expect(live.mode).toBe('paper');
    expect(live.armed).toBe(false);
    expect(live.sources.size).toBe(0);
    expect(live.gate.limits.maxQtyPerOrder).toBe(5);
    expect(live.routesLive('manual')).toBe(false);
  });

  it('LIVE needs the typed account name, a v2 bridge, a reported account with orders allowed', () => {
    const { live } = controller();
    const { link } = bridge();
    expect(live.arm(armParams(link, { typed: 'Sim102' }))).toMatchObject({ ok: false, reason: expect.stringMatching(/type "Sim101" to arm/) });
    expect(live.arm(armParams(link, { typed: '   ' }))).toMatchObject({ ok: false });
    expect(live.arm(armParams(link, { typed: 'Precious' }))).toMatchObject({ ok: false }); // a person's name is not an account
    expect(live.arm(armParams(link, { account: 'Other' }))).toMatchObject({ ok: false, reason: expect.stringMatching(/not reported/) });
    expect(live.arm(armParams(bridge({ allowed: false }).link))).toMatchObject({ ok: false, reason: expect.stringMatching(/does not allow orders/) });
    const v1 = new BridgeLink('nt8', () => true);
    v1.handle({ t: 'trade', ts: 1, p: 1, s: 1, side: 'buy' });
    expect(live.arm(armParams(v1))).toMatchObject({ ok: false, reason: expect.stringMatching(/v1/) });
    expect(live.mode).toBe('paper');
    expect(live.arm(armParams(link))).toEqual({ ok: true });
    expect(live.mode).toBe('live-manual');
    expect(live.audit.entries.some((e) => /ARMED LIVE-MANUAL on Sim101 \(demo\/sim\)/.test(e.text))).toBe(true);
  });

  it('prop-firm guard: LIVE AUTO on apex needs the warning acknowledged', () => {
    const { live } = controller();
    const { link } = bridge();
    const r = live.arm(armParams(link, { mode: 'live-auto', feedKind: 'apex' }));
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.reason).toContain(PROP_WARNING);
    expect(live.arm(armParams(link, { mode: 'live-auto', feedKind: 'apex', propAck: true })).ok).toBe(true);
    live.disarm('test');
    live.setPropAccount('Sim101', true);
    expect(live.arm(armParams(link, { mode: 'live-auto', feedKind: 'ninja' })).ok).toBe(false);
    expect(live.arm(armParams(link, { mode: 'live-manual', feedKind: 'ninja' })).ok).toBe(true); // manual: no auto warning
  });
});

describe('paper fills go to the source that opened the paper position (audit fix)', () => {
  it("a manual paper stop does not reach the strategy's fill listener", () => {
    const { live } = controller();
    const paper = new PaperBroker();
    const router = new OrderRouter(paper, live);
    const manualFills: string[] = [], creamerFills: string[] = [];
    router.for('manual').onFill((f) => manualFills.push(f.kind));
    router.for('creamer').onFill((f) => creamerFills.push(f.kind));
    expect(router.for('manual').enterChecked('long', 1, 99, 105, 'ATM')).toBeUndefined();
    paper.onTrade({ ts: 1, price: 100, size: 1, side: 'buy' });
    paper.onTrade({ ts: 2, price: 98, size: 1, side: 'sell' }); // stop
    expect(manualFills).toEqual(['entry', 'stop']);
    expect(creamerFills).toEqual([]);
    // Next, the strategy trades: only its listener hears it.
    expect(router.for('creamer').enterChecked('short', 1, 101, 95, 'S')).toBeUndefined();
    paper.onTrade({ ts: 3, price: 100, size: 1, side: 'sell' });
    expect(creamerFills).toEqual(['entry']);
    expect(manualFills).toEqual(['entry', 'stop']);
  });
});

describe('LIVE controller: orders, confirmation, routing', () => {
  it('manual live order needs the confirmation dialog (unless skipped for the session)', () => {
    const { live } = controller();
    const { link, sent } = bridge();
    live.arm(armParams(link));
    const router = new OrderRouter(new PaperBroker(), live);
    const manual = router.for('manual');
    let asked = '';
    live.confirmFn = (t) => ((asked = t), false);
    expect(manual.enterChecked('long', 1, 19_990, 20_020, 'ATM')).toBe('not confirmed by the user');
    expect(asked).toMatch(/Symbol: NQ 12-26\nSide: BUY\nQty: 1\nStop-loss: 19990\nTake-profit: 20020\nRisk: \$20\.00/);
    expect(sent.filter((c) => c.t === 'order')).toHaveLength(0);
    live.confirmFn = () => true;
    expect(manual.enterChecked('long', 1, 19_990, 20_020, 'ATM')).toBeUndefined();
    const order = sent.find((c) => c.t === 'order')!;
    expect(order).toMatchObject({ t: 'order', account: 'Sim101', symbol: 'NQ 12-26', side: 'buy', qty: 1, type: 'market', sl: 19_990, tp: 20_020, tif: 'day' });
    live.skipConfirm = true;
    live.confirmFn = () => {
      throw new Error('must not ask');
    };
    // position/pending open → second entry refused locally (like the paper broker)
    expect(manual.enterChecked('long', 1, 19_990, undefined, 'x')).toMatch(/already open/);
  });

  it('SL required: a live entry without a stop is never sent', () => {
    const { live } = controller();
    const { link, sent } = bridge();
    live.arm(armParams(link));
    live.skipConfirm = true;
    const r = new OrderRouter(new PaperBroker(), live).for('manual').enterChecked('short', 1, undefined, undefined, 'x');
    expect(r).toBe('stop-loss required on every live order');
    expect(sent.some((c) => c.t === 'order')).toBe(false);
  });

  it('routing paper vs live per source', () => {
    const { live } = controller();
    const { link, sent } = bridge();
    const paper = new PaperBroker();
    const router = new OrderRouter(paper, live);
    const creamer = router.for('creamer');
    creamer.enter('long', 1, 19_990, undefined, 'c');
    paper.onTrade({ ts: NOON, price: 20_000, size: 1, side: 'buy' });
    expect(paper.position?.tag).toBe('c'); // PAPER: paper broker
    paper.flatten('x');
    paper.onTrade({ ts: NOON, price: 20_000, size: 1, side: 'buy' });
    live.arm(armParams(link, { mode: 'live-auto' }));
    live.skipConfirm = true;
    expect(live.routesLive('manual')).toBe(true);
    expect(live.routesLive('creamer')).toBe(false); // auto source still off
    creamer.enter('long', 1, 19_990, undefined, 'c2');
    expect(sent.some((c) => c.t === 'order')).toBe(false);
    live.setSource('creamer', true);
    expect(router.for('creamer').isLive).toBe(true);
    expect(router.for('tm').isLive).toBe(false);
    expect(router.for('setups:rsiDiv').isLive).toBe(false);
    // Its PAPER order c2 is still pending: going live now would stack a real position on top of it (audit fix).
    expect(creamer.enterChecked('long', 1, 19_990, undefined, 'c3')).toMatch(/PAPER position \/ order of this source is still open/);
    expect(sent.some((c) => c.t === 'order')).toBe(false);
    paper.flatten('switching to live');
    creamer.enter('long', 1, 19_990, undefined, 'c3');
    expect(sent.filter((c) => c.t === 'order')).toHaveLength(1);
    // live-manual: auto sources can't be enabled
    live.disarm('t');
    live.arm(armParams(link));
    live.setSource('tv', true);
    expect(live.sources.has('tv')).toBe(false);
  });

  it('live fills come back to the source broker that opened the position, with P&L', () => {
    const { live } = controller();
    const { link } = bridge();
    live.arm(armParams(link, { mode: 'live-auto' }));
    live.setSource('tm', true);
    const router = new OrderRouter(new PaperBroker(), live);
    const tm = router.for('tm');
    const fills: Fill[] = [];
    tm.onFill((f) => fills.push(f));
    const pnl: Array<number | undefined> = [];
    live.onLiveFill((e) => pnl.push(e.pnl));
    expect(tm.enterChecked('long', 1, 19_990, 20_020, 'tm')).toBeUndefined();
    link.handle({ t: 'fill', id: 'x', account: 'Sim101', symbol: 'NQ 12-26', side: 'buy', qty: 1, price: 20_000, ts: NOON, role: 'entry' });
    expect(tm.position).toMatchObject({ side: 'long', qty: 1, entry: 20_000, stop: 19_990, target: 20_020 });
    link.handle({ t: 'fill', id: 'x', account: 'Sim101', symbol: 'NQ 12-26', side: 'sell', qty: 1, price: 20_020, ts: NOON + 1, role: 'tp' });
    expect(fills.map((f) => f.kind)).toEqual(['entry', 'target']);
    expect(fills[1]).toMatchObject({ points: 20, r: 2 });
    expect(pnl).toEqual([undefined, 40]);
    expect(tm.position).toBeUndefined();
    expect(live.gate.realizedToday).toBe(40);
  });

  it('daily-loss lock flattens, persists the lock and returns to PAPER', () => {
    const kv = memoryKV();
    const { live } = controller(kv);
    const { link, sent } = bridge();
    live.arm(armParams(link));
    link.handle({ t: 'position', account: 'Sim101', symbol: 'NQ 12-26', qty: 2, avg: 20_000, upnl: -350 });
    expect(sent.at(-1)).toEqual({ t: 'flatten', account: 'Sim101' }); // account-wide, like the kill switch
    expect(live.mode).toBe('paper');
    expect(JSON.parse(kv.get(K_LOCK)!).reason).toMatch(/daily loss/);
    // A restart the same day stays locked and cannot be armed.
    const again = new LiveTrading(kv, () => NOON + 1000);
    expect(again.canArm(link, 'Sim101')).toMatch(/locked for today/);
  });
});

describe('LIVE controller: disconnect, stale data, kill switch', () => {
  it('bridge disconnect disarms immediately', () => {
    const { live } = controller();
    const { link } = bridge();
    live.arm(armParams(link, { mode: 'live-auto' }));
    live.setSource('creamer', true);
    link.setConnected(false, 'socket closed');
    expect(live.mode).toBe('paper');
    expect(live.sources.size).toBe(0);
    expect(live.audit.entries.some((e) => /DISARMED \(bridge disconnected/.test(e.text))).toBe(true);
  });

  it('stale market data disarms LIVE AUTO (not LIVE MANUAL)', () => {
    const { live, setNow } = controller();
    const { link } = bridge();
    live.arm(armParams(link));
    setNow(NOON + 60_000);
    live.tick();
    expect(live.mode).toBe('live-manual');
    live.disarm('x');
    setNow(NOON);
    live.arm(armParams(link, { mode: 'live-auto' }));
    setNow(NOON + 16_000);
    live.tick();
    expect(live.mode).toBe('paper');
  });

  it('kill switch: flatten everything on the account (no symbol) + PAPER', () => {
    const { live } = controller();
    const { link, sent } = bridge();
    live.arm(armParams(link, { mode: 'live-auto' }));
    expect(live.kill('test')).toBe(true);
    expect(sent.at(-1)).toEqual({ t: 'flatten', account: 'Sim101' });
    expect(live.mode).toBe('paper');
    expect(live.audit.entries.some((e) => e.kind === 'kill' && /FLATTEN ALL/.test(e.text))).toBe(true);
    expect(live.audit.toCsv().split('\n')[0]).toBe('time_utc,kind,text');
  });

  it('after the kill switch, no new live orders — but the resulting exit fills are still audited and ledgered', () => {
    const { live } = controller();
    const { link, sent } = bridge();
    live.arm(armParams(link));
    live.skipConfirm = true;
    const router = new OrderRouter(new PaperBroker(), live);
    router.for('manual').enterChecked('long', 1, 19_990, undefined, 'm');
    link.handle({ t: 'fill', id: 'a', account: 'Sim101', symbol: 'NQ 12-26', side: 'buy', qty: 1, price: 20_000, ts: NOON, role: 'entry' });
    const got: Array<number | undefined> = [];
    live.onLiveFill((e) => got.push(e.pnl));
    live.kill('test');
    expect(router.for('manual').isLive).toBe(false);
    const before = sent.filter((c) => c.t === 'order').length;
    router.for('manual').enterChecked('long', 1, 19_990, undefined, 'm2'); // goes to paper now
    expect(sent.filter((c) => c.t === 'order').length).toBe(before);
    link.handle({ t: 'fill', id: '', account: 'Sim101', symbol: 'NQ 12-26', side: 'sell', qty: 1, price: 19_995, ts: NOON + 5, role: 'exit' });
    expect(got).toEqual([-10]);
    expect(live.audit.entries.some((e) => /FILL sell 1 NQ 12-26 @ 19995 \(exit\)/.test(e.text))).toBe(true);
  });
});

describe('order messages and execution events', () => {
  it('encodes valid commands and rejects invalid ones', () => {
    const o: BridgeCommand = { t: 'order', id: 'TM1', account: 'Sim101', symbol: 'NQ 12-26', side: 'buy', qty: 1, type: 'limit', price: 20_000, sl: 19_990, tp: 20_020, tif: 'gtc', tag: 'x' };
    expect(JSON.parse(encodeCommand(o))).toEqual(o);
    expect(() => encodeCommand({ ...o, qty: 0 })).toThrow(/qty/);
    expect(() => encodeCommand({ ...o, price: undefined })).toThrow(/needs a price/);
    expect(() => encodeCommand({ ...o, side: 'hold' as 'buy' })).toThrow(/side/);
    expect(() => encodeCommand({ ...o, sl: -1 })).toThrow(/sl/);
    expect(JSON.parse(encodeCommand({ t: 'flatten', account: 'A' }))).toEqual({ t: 'flatten', account: 'A' });
    expect(() => encodeCommand({ t: 'modify', id: '', account: 'A' })).toThrow();
  });

  it('parses MT5 / NT8 execution events', () => {
    // MT5 EA (account = login number, brokerId = deal ticket)
    expect(parseExecEvent({ t: 'fill', id: 'TMabc', account: '5123456', symbol: 'EURUSD', side: 'sell', qty: 0.1, price: 1.0832, ts: 5, role: 'sl', brokerId: '77' })).toEqual({
      t: 'fill', id: 'TMabc', account: '5123456', symbol: 'EURUSD', side: 'sell', qty: 0.1, price: 1.0832, ts: 5, role: 'sl',
    });
    expect(parseExecEvent({ t: 'account', id: '5123456', name: '5123456', balance: 1000, equity: 990, upnl: -10, currency: 'USD', allowOrders: false, reason: 'Algo Trading is off in the terminal (toolbar button)', demo: true })).toEqual({
      t: 'account',
      account: { id: '5123456', name: '5123456', balance: 1000, equity: 990, realized: undefined, unrealized: -10, currency: 'USD', ordersAllowed: false, reason: 'Algo Trading is off in the terminal (toolbar button)', demo: true },
    });
    expect(parseExecEvent({ t: 'order-reject', id: 'TM1', account: '5123456', reason: '10027 AutoTrading disabled by client' })).toMatchObject({ reason: '10027 AutoTrading disabled by client' });
    // NT8 indicator
    expect(parseExecEvent({ t: 'order-ack', id: 'TM1', account: 'Sim101', status: 'working' })).toMatchObject({ t: 'order-ack', status: 'working' });
    expect(parseExecEvent({ t: 'position', account: 'Sim101', symbol: 'NQ 12-26', qty: -2, avg: 20_001.25 })).toEqual({ t: 'position', account: 'Sim101', symbol: 'NQ 12-26', qty: -2, avg: 20_001.25, upnl: undefined });
    expect(parseExecEvent({ t: 'fill', id: '', account: 'Sim101', symbol: 'NQ 12-26', side: 'buy', qty: 1, price: 20_000, ts: 9 })).toMatchObject({ role: 'entry' });
    expect(parseExecEvent({ t: 'fill', account: 'Sim101', symbol: 'NQ', side: 'buy', qty: 0, price: 1 })).toBeUndefined();
    expect(parseExecEvent({ t: 'nope' })).toBeUndefined();
  });
});

describe('Trade ribbon → MetaTrader 5', () => {
  it('Buy market / Flatten on an armed MT5 link send real EA commands with the stop-loss; PAPER sends nothing', () => {
    const sent: BridgeCommand[] = [];
    const link = new BridgeLink('mt5', (line) => {
      sent.push(JSON.parse(line));
      return true;
    });
    link.handle({ t: 'hello', v: 2, src: 'mt5', symbol: 'XAUUSD', tickSize: 0.01, pointValue: 100, orders: { allowed: true } });
    link.handle({ t: 'account', id: '5012345', name: '5012345', balance: 10_000, allowOrders: true, demo: true });
    link.lastDataAt = NOON;
    const { live } = controller();
    live.setLimits({ maxRiskPerTrade: 1000 });
    const router = new OrderRouter(new PaperBroker(), live);
    const manual = router.for('manual');
    expect(manual.isLive).toBe(false); // every start is PAPER: the ribbon buttons fill on paper
    expect(live.arm(armParams(link, { account: '5012345', typed: '5012345', symbol: 'XAUUSD', feedKind: 'mt5', pointValue: 100, tick: 0.01, lastPrice: () => 2400 }))).toEqual({ ok: true });
    live.confirmFn = () => true;
    expect(manual.isLive).toBe(true);
    expect(manual.enterChecked('long', 1, 2398, 2404, 'ATM')).toBeUndefined();
    expect(sent.find((c) => c.t === 'order')).toMatchObject({ t: 'order', account: '5012345', symbol: 'XAUUSD', side: 'buy', qty: 1, type: 'market', sl: 2398, tp: 2404 });
    manual.flatten('manual flatten');
    expect(sent.at(-1)).toMatchObject({ t: 'flatten', account: '5012345' });
  });
});

describe('LIVE limit entries (DOM click-to-trade)', () => {
  it('a limit entry is sent as a limit order with SL/TP, risk is checked at the limit, and it can be cancelled', () => {
    const { live } = controller();
    const { link, sent } = bridge();
    live.arm(armParams(link));
    live.confirmFn = () => true;
    const manual = new OrderRouter(new PaperBroker(), live).for('manual');
    expect(manual.enterChecked('long', 1, 19_970, 20_010, 'LMT', 19_980)).toBeUndefined();
    const order = sent.find((c) => c.t === 'order')!;
    expect(order).toMatchObject({ type: 'limit', price: 19_980, sl: 19_970, tp: 20_010, side: 'buy' });
    const lb = live.broker as unknown as { working?: { limit?: number }; cancelPending(): boolean };
    expect(lb.working).toMatchObject({ limit: 19_980 });
    expect(lb.cancelPending()).toBe(true);
    expect(sent.at(-1)).toMatchObject({ t: 'cancel', id: (order as { id: string }).id });
    expect(lb.working).toBeUndefined();
    // Risk at the limit: 30 points × $2 = $60 is fine; a stop 60 points away ($120) breaks the $100 limit.
    expect(manual.enterChecked('long', 1, 19_920, undefined, 'LMT', 19_980)).toMatch(/risk/);
  });
});

describe('arm confirmation ignores outer spaces and invisible characters, never the account or its case', () => {
  it('accepts the exact account with spaces around it or a pasted zero-width character', () => {
    for (const typed of [' Sim101 ', 'Sim101​', '﻿Sim101']) {
      const { live } = controller();
      const { link } = bridge();
      expect(live.arm(armParams(link, { typed })), JSON.stringify(typed)).toEqual({ ok: true });
    }
  });
  it('still rejects another case', () => {
    const { live } = controller();
    expect(live.arm(armParams(bridge().link, { typed: 'sim101' }))).toMatchObject({ ok: false });
  });
});
