import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONNECT_TIMEOUT_MS, ERROR_AFTER_ATTEMPTS, ReconnectingSocket } from '../src/feeds/feed';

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
}

function setup() {
  FakeWS.all = [];
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeWS);
  const win = new EventTarget();
  vi.stubGlobal('window', win);
  const statuses: Array<[string, string | undefined]> = [];
  const s = new ReconnectingSocket(() => 'wss://x', { onMessage: () => {}, onStatus: (st, d) => statuses.push([st, d]) });
  return { s, statuses, win };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('ReconnectingSocket stability', () => {
  it('abandons a connect that hangs and retries', () => {
    const { s, statuses } = setup();
    s.start();
    expect(FakeWS.all).toHaveLength(1);
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS + 1);
    expect(statuses.some(([st, d]) => st === 'reconnecting' && /no answer/.test(d ?? ''))).toBe(true);
    vi.advanceTimersByTime(1000); // first backoff ≈ 0.5 s ± 20 %
    expect(FakeWS.all).toHaveLength(2);
    s.stop();
  });

  it('socket errors read as "reconnecting" until several retries have failed', () => {
    const { s, statuses } = setup();
    s.start();
    FakeWS.all[0].onerror?.();
    expect(statuses.at(-1)?.[0]).toBe('reconnecting');
    for (let k = 0; k < ERROR_AFTER_ATTEMPTS + 1; k++) {
      const ws = FakeWS.all.at(-1)!;
      ws.onerror?.();
      ws.close();
      vi.advanceTimersByTime(40_000);
    }
    FakeWS.all.at(-1)!.onerror?.();
    expect(statuses.at(-1)?.[0]).toBe('error');
    s.stop();
  });

  it('reconnects at once when the network comes back, with the backoff reset', () => {
    const { s, win } = setup();
    s.start();
    FakeWS.all[0].open();
    // Several failures push the backoff up …
    for (let k = 0; k < 5; k++) {
      FakeWS.all.at(-1)!.close();
      vi.advanceTimersByTime(40_000);
    }
    const n = FakeWS.all.length;
    FakeWS.all.at(-1)!.open();
    win.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(700); // attempt reset → ≈0.5 s, not 16–30 s
    expect(FakeWS.all.length).toBe(n + 1);
    s.stop();
  });

  it('reconnects after the PC wakes from sleep (long wall-clock gap)', () => {
    const { s } = setup();
    s.start();
    FakeWS.all[0].open();
    vi.advanceTimersByTime(5000);
    vi.setSystemTime(Date.now() + 10 * 60_000); // 10 min asleep: timers did not run
    vi.advanceTimersByTime(5000); // first beat after waking
    vi.advanceTimersByTime(1000);
    expect(FakeWS.all.length).toBe(2);
    s.stop();
  });

  it('stop() ends everything: no retries, no host listeners', () => {
    const { s, win } = setup();
    s.start();
    s.stop();
    win.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(120_000);
    expect(FakeWS.all).toHaveLength(1);
  });
});
