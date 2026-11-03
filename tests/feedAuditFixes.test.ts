import { afterEach, describe, expect, it, vi } from 'vitest';
import { PriceGrid, Trade } from '../src/core/types';
import { ReconnectingSocket } from '../src/feeds/feed';
import { ExchangeFeed } from '../src/feeds/exchanges';
import { parseTradesCsv } from '../src/feeds/replay';

class FakeWS {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeWS[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onerror?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor(readonly url: string) {
    FakeWS.all.push(this);
  }
  send(): void {}
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  recv(m: unknown): void {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}
const live = () => FakeWS.all.filter((w) => w.readyState !== FakeWS.CLOSED);

function useFakes(): void {
  FakeWS.all = [];
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeWS);
  vi.stubGlobal('window', new EventTarget());
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('PriceGrid half-row rounding', () => {
  it('rounds exact half-rows up consistently despite float noise', () => {
    const g = new PriceGrid(0.05);
    expect(g.row(1.025)).toBe(21); // 1.025 / 0.05 = 20.4999… in binary
    expect(g.row(1.125)).toBe(23); // 22.5 exactly
    expect(new PriceGrid(0.1).row(0.35)).toBe(4);
    expect(new PriceGrid(0.1).row(0.45)).toBe(5);
    // Ordinary prices are unaffected.
    expect(g.row(1.02)).toBe(20);
    expect(g.row(1.03)).toBe(21);
    expect(g.price(g.row(1.05))).toBe(1.05);
  });
});

describe('ReconnectingSocket start/stop', () => {
  it('start() twice keeps one socket; frames after stop() never reach the handler', () => {
    useFakes();
    const msgs: unknown[] = [];
    const s = new ReconnectingSocket(() => 'wss://x', { onMessage: (m) => msgs.push(m), onStatus: () => {} });
    s.start();
    s.start();
    expect(live()).toHaveLength(1);
    const ws = live()[0];
    ws.open();
    ws.recv({ a: 1 });
    expect(msgs).toHaveLength(1);
    // Real sockets deliver in-flight frames after close(): simulate one arriving late.
    const late = ws.onmessage!;
    s.stop();
    late({ data: '{"a":2}' });
    expect(msgs).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    expect(FakeWS.all).toHaveLength(2); // no reconnect after stop
  });

  it('retries on the normal backoff when the WebSocket constructor throws', () => {
    useFakes();
    let fail = true;
    class ThrowingWS extends FakeWS {
      constructor(url: string) {
        if (fail) throw new Error('bad url');
        super(url);
      }
    }
    vi.stubGlobal('WebSocket', ThrowingWS);
    const statuses: string[] = [];
    const s = new ReconnectingSocket(() => 'wss://x', { onMessage: () => {}, onStatus: (st) => statuses.push(st) });
    s.start();
    expect(statuses).toContain('error');
    expect(FakeWS.all).toHaveLength(0);
    fail = false;
    vi.advanceTimersByTime(1000); // first backoff ≈ 0.5 s ± 20 %
    expect(FakeWS.all).toHaveLength(1);
    s.stop();
  });
});

describe('ExchangeFeed stop/start while prepare() is pending', () => {
  class SlowFeed extends ExchangeFeed {
    readonly name = 'slow';
    readonly symbol = 'X';
    readonly rowSizeHint = 1;
    readonly prepares: Array<() => void> = [];
    protected url(): string {
      return 'wss://slow';
    }
    protected subscribe(): void {}
    protected handle(): void {}
    protected prepare(): Promise<void> {
      return new Promise((r) => this.prepares.push(r));
    }
  }

  it('opens exactly one socket', async () => {
    useFakes();
    const f = new SlowFeed();
    f.start();
    f.stop();
    f.start();
    expect(f.prepares).toHaveLength(2);
    for (const r of f.prepares) r();
    await vi.runAllTicks();
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeWS.all).toHaveLength(1);
    f.stop();
    expect(live()).toHaveLength(0);
  });
});

describe('parseTradesCsv', () => {
  it('reads headerless rows whose side column has letters', () => {
    const t = parseTradesCsv('1700000000000,100.5,2,buy\n1700000000001,100.25,1,sell\n');
    expect(t).toEqual<Trade[]>([
      { ts: 1700000000000, price: 100.5, size: 2, side: 'buy' },
      { ts: 1700000000001, price: 100.25, size: 1, side: 'sell' },
    ]);
  });

  it('still detects a header with known column names', () => {
    const t = parseTradesCsv('side,price,qty,time\nb,10,1,1700000000\n');
    expect(t).toEqual([{ ts: 1700000000000, price: 10, size: 1, side: 'buy' }]);
  });

  it('treats zone-less ISO timestamps as UTC', () => {
    const t = parseTradesCsv('2024-01-02 09:30:00,1,1,buy\n2024-01-02T09:30:00.250,1,1,sell\n2024-01-02T09:30:01+01:00,1,1,buy');
    expect(t.map((x) => x.ts)).toEqual([Date.UTC(2024, 0, 2, 8, 30, 1), Date.UTC(2024, 0, 2, 9, 30, 0), Date.UTC(2024, 0, 2, 9, 30, 0, 250)]);
  });
});

describe('DerivFeed same-second quotes', () => {
  it('keeps two different quotes in one epoch second, drops a repeated (epoch, price)', async () => {
    useFakes();
    const { DerivFeed } = await import('../src/feeds/deriv');
    const f = new DerivFeed('r_100');
    const prices: number[] = [];
    f.onTrade((t) => prices.push(t.price));
    f.start();
    const ws = FakeWS.all.at(-1)!;
    ws.open();
    ws.recv({ msg_type: 'history', history: { prices: [10, 11], times: [100, 101] } });
    ws.recv({ msg_type: 'tick', tick: { epoch: 101, quote: 11, symbol: 'R_100' } }); // overlap → dup
    ws.recv({ msg_type: 'tick', tick: { epoch: 101, quote: 12, symbol: 'R_100' } }); // 2nd quote same second
    ws.recv({ msg_type: 'tick', tick: { epoch: 100, quote: 9, symbol: 'R_100' } }); // older → dropped
    ws.recv({ msg_type: 'tick', tick: { epoch: 102, quote: 11, symbol: 'R_100' } });
    expect(prices).toEqual([10, 11, 12, 11]);
    f.stop();
  });
});
