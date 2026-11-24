import { afterEach, describe, expect, it, vi } from 'vitest';

// A fake WebSocket: the first `failFirst` connections error out, later ones answer ticks_history with one candle.
let made = 0;
let failFirst = 0;
class FakeWs {
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onerror?: () => void;
  onclose?: () => void;
  onmessage?: (m: { data: string }) => void;
  constructor() {
    const n = ++made;
    setTimeout(() => {
      if (n <= failFirst) {
        this.onerror?.();
        this.onclose?.();
        return;
      }
      this.readyState = 1;
      this.onopen?.();
    }, 1);
  }
  send(s: string) {
    const q = JSON.parse(s) as { req_id: number; start: number };
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ req_id: q.req_id, candles: [{ epoch: q.start, open: 1, high: 2, low: 0.5, close: 1.5 }] }) }), 1);
  }
  close() {
    this.readyState = 3;
  }
}

describe('Report data: Deriv auto-reconnect', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetModules();
  });

  it('retries a failed connection and still loads the candles over one shared socket', async () => {
    made = 0;
    failFirst = 2;
    vi.stubGlobal('WebSocket', FakeWs);
    vi.useFakeTimers();
    const { loadRange } = await import('../src/report/data');
    const t0 = Date.UTC(2026, 9, 1);
    const p = loadRange('deriv', 'R_100', 15 * 60_000, t0, t0 + 3 * 3_600_000, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(r.bars.length).toBe(1);
    expect(made).toBe(3); // two failed connections, then one that served the request
  });

  it('does not retry a real Deriv error', async () => {
    const { derivRetryable } = await import('../src/report/data');
    expect(derivRetryable(new Error('Deriv connection failed'))).toBe(true);
    expect(derivRetryable(new Error('Deriv timeout'))).toBe(true);
    expect(derivRetryable(new Error('rate limit: Too many requests'))).toBe(true);
    expect(derivRetryable(new Error('Invalid symbol'))).toBe(false);
  });
});
