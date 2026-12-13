import { describe, expect, it } from 'vitest';
import { BridgeCommand, BridgeLink, OrderCommand } from '../src/feeds/bridgeProtocol';
import { LiveBroker, STOP_MODIFY_REJECTED } from '../src/exec/liveBroker';
import type { OrderIntent } from '../src/exec/liveRisk';
import { Fill, PaperBroker } from '../src/exec/paper';
import { LiveTrading, MANUAL_SOURCE, OrderRouter, memoryKV } from '../src/exec/routing';

// 1.35.2 audit fixes in the LIVE path: stop moves can't loosen risk, R from the approved stop, partial-fill cancel,
// in-flight algo children count toward max position, no stale open P&L in the daily-loss check, Flatten after disarm.

const NOON = Date.UTC(2026, 10, 3, 15, 0);

function liveBroker(last = 20_000) {
  const sent: BridgeCommand[] = [];
  const intents: OrderIntent[] = [];
  const fills: Fill[] = [];
  const lb = new LiveBroker({
    send: (c) => (sent.push(c), true),
    account: 'A',
    symbol: 'NQ',
    approve: (i) => (intents.push(i), { ok: true, riskUsd: 1 }),
    sent: () => undefined,
    pointValue: () => 2,
    lastPrice: () => last,
    tick: () => 0.25,
    algoStopTicks: () => 8,
    now: () => NOON,
  });
  lb.onFill((f) => fills.push(f));
  return { lb, sent, intents, fills };
}
const fill = (side: 'buy' | 'sell', qty: number, price: number, role: 'entry' | 'sl' | 'tp' | 'exit' = 'entry') =>
  ({ t: 'fill', id: 'x', account: 'A', symbol: 'NQ', side, qty, price, ts: NOON, role }) as const;

describe('LiveBroker.moveStop', () => {
  it('tightens; refuses a looser stop, the wrong side of the market and non-finite prices', () => {
    const { lb, sent } = liveBroker();
    lb.enterFor('manual', 'long', 1, 19_990, undefined, 't');
    lb.onExec(fill('buy', 1, 20_000));
    const modifies = () => sent.filter((c) => c.t === 'modify').length;
    lb.moveStop(19_980); // looser than the approved 19 990
    lb.moveStop(20_010); // above the last price: would stop out at once
    lb.moveStop(Infinity);
    expect(modifies()).toBe(0);
    lb.moveStop(19_995);
    expect(modifies()).toBe(1);
    expect(lb.position?.stop).toBe(19_995);
  });

  it('a stop move the broker reports as not applied restores the last confirmed stop and alerts', () => {
    const refused: string[] = [];
    const { lb } = liveBroker();
    (lb as unknown as { d: { refused: (w: string, why: string) => void } }).d.refused = (w, why) => refused.push(`${w}: ${why}`);
    lb.enterFor('manual', 'long', 1, 19_990, undefined, 't');
    const id = (lb as unknown as { entryId: string }).entryId;
    lb.onExec(fill('buy', 1, 20_000));
    lb.moveStop(19_992);
    lb.onExec({ t: 'order-ack', id, status: 'modified' });
    lb.moveStop(19_995);
    lb.moveStop(19_997);
    lb.onExec({ t: 'order-ack', id, status: STOP_MODIFY_REJECTED });
    expect(lb.position?.stop).toBe(19_992);
    expect(refused.at(-1)).toMatch(/did not apply the stop change — the last confirmed stop is 19992/);
  });

  it('R of the exit uses the stop the entry was approved with, not the trailed one', () => {
    const { lb, fills } = liveBroker(20_010);
    lb.enterFor('manual', 'long', 1, 19_990, undefined, 't');
    lb.onExec(fill('buy', 1, 20_000));
    lb.moveStop(20_000); // breakeven
    lb.onExec(fill('sell', 1, 20_020, 'tp'));
    expect(fills.at(-1)?.r).toBeCloseTo(2);
  });
});

describe('LiveBroker entries and fills', () => {
  it('a partly filled limit entry can still be cancelled', () => {
    const { lb, sent } = liveBroker();
    lb.enterFor('manual', 'long', 5, 19_990, undefined, 't', 19_995);
    lb.onExec(fill('buy', 2, 19_995));
    expect(lb.cancelPending()).toBe(true);
    expect(sent.at(-1)).toMatchObject({ t: 'cancel', id: (sent[0] as OrderCommand).id });
    expect(lb.position?.qty).toBe(2);
  });

  it("unfilled algo children count toward the next child's position check", () => {
    const { lb, intents } = liveBroker();
    lb.enterFor('manual', 'long', 1, 19_990, undefined, 't');
    lb.onExec(fill('buy', 1, 20_000));
    expect(lb.marketChildFor('algo', 'long', 1, 'c1')).toBe(true);
    expect(lb.marketChildFor('algo', 'long', 1, 'c2')).toBe(true);
    expect(intents.map((i) => i.positionQty)).toEqual([0, 1, 2]);
    lb.onExec(fill('buy', 1, 20_001));
    lb.marketChildFor('algo', 'long', 1, 'c3');
    expect(intents.at(-1)?.positionQty).toBe(3); // netQty 2 + one child still in flight
  });

  it("one rejected child does not zero the other children's in-flight qty", () => {
    const { lb, intents, sent } = liveBroker();
    lb.enterFor('manual', 'long', 1, 19_990, undefined, 't');
    lb.onExec(fill('buy', 1, 20_000));
    lb.marketChildFor('algo', 'long', 1, 'c1');
    lb.marketChildFor('algo', 'long', 2, 'c2');
    const [c1, c2] = sent.slice(1).map((c) => (c as OrderCommand).id);
    lb.onExec({ t: 'order-reject', id: c1, reason: 'x' });
    lb.marketChildFor('algo', 'long', 1, 'c3');
    expect(intents.at(-1)?.positionQty).toBe(3); // netQty 1 + c2 (2) still working
    lb.onExec({ ...fill('buy', 2, 20_001), id: c2 });
    lb.marketChildFor('algo', 'long', 1, 'c4');
    expect(intents.at(-1)?.positionQty).toBe(4); // netQty 3 + c3 (1)
  });

  it('ignores zero-qty and non-finite fills (no NaN average)', () => {
    const { lb } = liveBroker();
    lb.onExec(fill('buy', 0, 20_000));
    lb.onExec(fill('buy', 1, Number.NaN));
    expect(lb.netQty).toBe(0);
    expect(lb.position).toBeUndefined();
  });
});

function link() {
  const sent: BridgeCommand[] = [];
  const l = new BridgeLink('broker', (line) => (sent.push(JSON.parse(line)), true));
  l.handle({ t: 'account', id: 'A', name: 'A', currency: 'USD', allowOrders: true, demo: true });
  l.lastDataAt = NOON;
  return { l, sent };
}
const arm = (live: LiveTrading, l: BridgeLink) =>
  live.arm({ mode: 'live-manual', link: l, account: 'A', typed: 'A', symbol: 'EUR_USD', feedKind: 'oanda', pointValue: 1, tick: 0.00001, lastPrice: () => 1.08 });

describe('LIVE controller audit fixes', () => {
  it('a closing exit clears the open P&L: the loss is not counted twice', () => {
    const live = new LiveTrading(memoryKV(), () => NOON);
    live.setLimits({ maxDailyLoss: 150, maxQtyPerOrder: 100_000, maxPosition: 100_000 });
    const { l } = link();
    expect(arm(live, l)).toEqual({ ok: true });
    l.handle({ t: 'position', account: 'A', symbol: 'EUR_USD', qty: 1000, avg: 1.1, upnl: -120 });
    expect(live.gate.unrealized).toBe(-120);
    l.handle({ t: 'fill', id: 'y', account: 'A', symbol: 'EUR_USD', side: 'sell', qty: 1000, price: 1.05, ts: NOON, role: 'sl' });
    expect(live.gate.unrealized).toBe(0);
    expect(live.gate.realizedToday).toBeCloseTo(-50);
    expect(live.mode).toBe('live-manual'); // −50, not −170
  });

  it('Flatten after a disarm still reaches the bridge for the live position this source opened', () => {
    const live = new LiveTrading(memoryKV(), () => NOON);
    live.setLimits({ maxQtyPerOrder: 100_000, maxPosition: 100_000 });
    const { l, sent } = link();
    arm(live, l);
    live.confirmFn = () => true;
    const router = new OrderRouter(new PaperBroker(), live);
    const b = router.for(MANUAL_SOURCE);
    expect(b.enterChecked('long', 1000, 1.07, undefined, 't')).toBeUndefined();
    l.handle({ t: 'fill', id: 'z', account: 'A', symbol: 'EUR_USD', side: 'buy', qty: 1000, price: 1.08, ts: NOON, role: 'entry' });
    live.disarm('test');
    b.flatten('user');
    expect(sent.at(-1)).toEqual({ t: 'flatten', account: 'A', symbol: 'EUR_USD' });
  });
});
