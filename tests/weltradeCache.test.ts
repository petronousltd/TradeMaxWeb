import { beforeEach, describe, expect, it } from 'vitest';
import { mergeBars, resetWeltradeCache, weltradeLatest, weltradeOlder, type WeltradeBar } from '../src/feeds/weltrade';

const M5 = 300_000;
const bar = (t: number, c = 1): WeltradeBar => ({ t, o: c, h: c, l: c, c });
/** A fake history API over bars every 5 min up to `end`: `limit` is a time window back from `to`, like Weltrade's. */
const api = (end: number) => {
  const calls: Array<{ to: number; limit: number }> = [];
  const fn = async (_s: string, ms: number, to: number, limit: number) => {
    calls.push({ to, limit });
    const out: WeltradeBar[] = [];
    for (let t = Math.floor(Math.min(to - 1, end) / ms) * ms; t >= to - limit * ms && out.length < limit; t -= ms) out.unshift(bar(t, t / ms));
    return out;
  };
  return { fn: fn as unknown as Parameters<typeof weltradeLatest>[4] & typeof fn, calls };
};

describe('Weltrade history cache', () => {
  beforeEach(() => resetWeltradeCache());

  it('merges runs: sorted, one bar per time, newer copy wins', () => {
    expect(mergeBars([bar(0, 1), bar(M5, 1)], [bar(M5, 2), bar(2 * M5, 3)]).map((b) => [b.t, b.c])).toEqual([
      [0, 1],
      [M5, 2],
      [2 * M5, 3],
    ]);
  });

  it('first load fetches; a repeat within the candle comes from memory; later only the new candles are fetched', async () => {
    const now = 1000 * M5;
    const a = api(now);
    const first = await weltradeLatest('EURUSD_r', M5, 200, undefined, a.fn as never, now);
    expect(first).toHaveLength(200);
    expect(a.calls).toHaveLength(1);
    // Same candle: no request.
    const again = await weltradeLatest('EURUSD_r', M5, 200, undefined, a.fn as never, now + 30_000);
    expect(again).toEqual(first);
    expect(a.calls).toHaveLength(1);
    // 3 candles later: one small request (3 new + 2), merged.
    const later = now + 3 * M5;
    const b = api(later);
    const next = await weltradeLatest('EURUSD_r', M5, 200, undefined, b.fn as never, later);
    expect(b.calls).toEqual([{ to: later + M5, limit: 5 }]);
    expect(next[next.length - 1].t).toBe(later);
    expect(next).toHaveLength(200);
  });

  it('paging back is served from the cache when it holds the candles, else extends the run once', async () => {
    const now = 5000 * M5;
    const a = api(now);
    await weltradeLatest('X', M5, 500, undefined, a.fn as never, now);
    const firstT = now - 499 * M5;
    const inside = await weltradeOlder('X', M5, 100, firstT + 300 * M5, undefined, a.fn as never);
    expect(inside).toHaveLength(100);
    expect(a.calls).toHaveLength(1);
    const older = await weltradeOlder('X', M5, 200, firstT, undefined, a.fn as never);
    expect(a.calls).toHaveLength(2);
    expect(older).toHaveLength(200);
    expect(older[older.length - 1].t).toBe(firstT - M5);
    // The extended run now answers that page from memory.
    await weltradeOlder('X', M5, 200, firstT, undefined, a.fn as never);
    expect(a.calls).toHaveLength(2);
  });

  it('parallel pages asking for the same older page share one request', async () => {
    const now = 5000 * M5;
    const a = api(now);
    await weltradeLatest('P', M5, 500, undefined, a.fn as never, now);
    const firstT = now - 499 * M5;
    // Pages whose tops sit inside the cached run all become the request "older than the oldest cached candle".
    await Promise.all([weltradeOlder('P', M5, 2000, firstT + 10 * M5, undefined, a.fn as never), weltradeOlder('P', M5, 2000, firstT + 20 * M5, undefined, a.fn as never)]);
    expect(a.calls).toHaveLength(2);
  });

  it('an empty page marks the end of the history: not requested again', async () => {
    const now = 3000 * M5;
    // History starts at 2501 × M5 (the first load already holds all of it).
    const calls: number[] = [];
    const fn = async (_s: string, ms: number, to: number, limit: number) => {
      calls.push(to);
      const out: WeltradeBar[] = [];
      for (let t = Math.floor(Math.min(to - 1, now) / ms) * ms; t >= Math.max(2501 * M5, to - limit * ms); t -= ms) out.unshift(bar(t, t / ms));
      return out;
    };
    await weltradeLatest('E', M5, 500, undefined, fn as never, now);
    const firstT = 2501 * M5;
    expect(await weltradeOlder('E', M5, 2000, firstT, undefined, fn as never)).toHaveLength(0);
    expect(await weltradeOlder('E', M5, 2000, firstT, undefined, fn as never)).toHaveLength(0);
    expect(calls).toHaveLength(2);
  });
});
