import { afterEach, describe, expect, it } from 'vitest';
import { packBars, setCandleDisk, unpackBars, type CandleDisk, type StoredRun } from '../src/feeds/candleStore';
import { mergeTail, resetWeltradeCache, weltradeLatest, weltradeOlder, type WeltradeBar } from '../src/feeds/weltrade';

const M1 = 60_000;
const bar = (t: number): WeltradeBar => ({ t, o: t / M1, h: t / M1 + 1, l: t / M1 - 1, c: t / M1 + 0.5 });
/** A fake Weltrade API over 1 m candles up to `end`: `limit` is a time window back from `to`, as Weltrade's. */
const api = (end: number) => {
  const calls: Array<{ to: number; limit: number }> = [];
  const fn = async (_s: string, ms: number, to: number, limit: number) => {
    calls.push({ to, limit });
    const out: WeltradeBar[] = [];
    for (let t = Math.floor(Math.min(to - 1, end) / ms) * ms; t >= to - limit * ms && out.length < limit; t -= ms) out.unshift(bar(t));
    return out;
  };
  return { fn: fn as never, calls };
};
/** In-memory "disk", with the writes flushed on demand. */
function memDisk() {
  const rows = new Map<string, StoredRun>();
  const d: CandleDisk = {
    get: async (k) => rows.get(k),
    put: async (k, r) => void rows.set(k, { ...r, bars: r.bars.map((b) => ({ ...b })) }),
  };
  return { d, rows };
}
const flush = () => new Promise((r) => setTimeout(r, 3100));

describe('candles saved on the device (full load once, then the delta)', () => {
  afterEach(() => {
    setCandleDisk(undefined);
    resetWeltradeCache();
  });

  it('pack / unpack keeps every candle exactly', () => {
    const bars = [bar(1_797_000_000_000), { t: 1_797_000_060_000, o: 1.07384, h: 1.07435, l: 1.07353, c: 1.07373 }];
    expect(unpackBars(packBars(bars))).toEqual(bars);
  });

  it('after a reload the saved run comes back from disk and only the new candles are fetched', async () => {
    const { d, rows } = memDisk();
    setCandleDisk(d);
    const t0 = 30_000_000 * M1;
    await weltradeLatest('EURUSD_r', M1, 1000, undefined, api(t0).fn, t0);
    await flush();
    expect(rows.get('weltrade|EURUSD_r|60000')?.bars.length).toBe(1000);
    // "Reload": memory is gone, the disk stays. 30 minutes later.
    resetWeltradeCache();
    const later = t0 + 30 * M1;
    const b = api(later);
    const got = await weltradeLatest('EURUSD_r', M1, 1000, undefined, b.fn, later);
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0].limit).toBe(32); // the 30 missing candles + 2
    expect(got[got.length - 1].t).toBe(later);
    const ts = got.map((x) => x.t);
    expect(ts.every((t, i) => i === 0 || t - ts[i - 1] === M1)).toBe(true);
  });

  it('back after days: the gap is paged in and the saved months stay (no full re-download)', async () => {
    const { d } = memDisk();
    setCandleDisk(d);
    const t0 = 30_000_000 * M1;
    await weltradeLatest('S', M1, 1000, undefined, api(t0).fn, t0);
    await weltradeOlder('S', M1, 2000, t0 - 999 * M1, undefined, api(t0).fn); // 3000 saved
    await flush();
    resetWeltradeCache();
    const later = t0 + 5000 * M1; // ~3.5 days away
    const b = api(later);
    const got = await weltradeLatest('S', M1, 9000, undefined, b.fn, later);
    expect(b.calls.length).toBe(3); // 5000 missing candles, 2000 a page
    expect(got).toHaveLength(8000); // 3000 saved + 5000 new, contiguous
    const ts = got.map((x) => x.t);
    expect(ts.every((t, i) => i === 0 || t - ts[i - 1] === M1)).toBe(true);
  });

  it('paging back after a reload is served from the saved run without requests', async () => {
    const { d } = memDisk();
    setCandleDisk(d);
    const t0 = 30_000_000 * M1;
    await weltradeLatest('S', M1, 1000, undefined, api(t0).fn, t0);
    await weltradeOlder('S', M1, 4000, t0 - 999 * M1, undefined, api(t0).fn);
    await flush();
    resetWeltradeCache();
    const b = api(t0);
    const older = await weltradeOlder('S', M1, 3000, t0 - 1500 * M1, undefined, b.fn);
    expect(older).toHaveLength(3000);
    expect(b.calls).toHaveLength(0);
  });

  it('mergeTail: new candles replace the overlap at the end; earlier ones untouched', () => {
    const run = [0, 1, 2, 3, 4].map((i) => bar(i * M1));
    const fresh = [{ ...bar(3 * M1), c: 99 }, bar(5 * M1)];
    const out = mergeTail(run, fresh);
    expect(out.map((b) => b.t / M1)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(out[3].c).toBe(99);
    expect(out[4]).toEqual(run[4]);
    expect(run).toHaveLength(5); // the input run is not changed
  });
});

describe('older pages sent together (the chart pages several windows back at once)', () => {
  afterEach(() => resetWeltradeCache());
  it('each page joins the run once the page above it has, so all of them are kept', async () => {
    const t0 = 30_000_000 * M1;
    const start = t0 - 999 * M1;
    // A "weekend": no candles in the 300 minutes at the bottom of each page window (Weltrade's pages are windows).
    const gap = (t: number) => { const k = (start - t) / M1; return k > 0 && (k - 1) % 2000 >= 1700; };
    const base = api(t0);
    const a = { fn: (async (s: string, ms: number, to: number, limit: number) => ((await (base.fn as never as (...x: unknown[]) => Promise<WeltradeBar[]>)(s, ms, to, limit))).filter((b) => !gap(b.t))) as never };
    await weltradeLatest('S', M1, 1000, undefined, a.fn, t0);
    // Three pages, tops one page-span apart, asked before any has answered (as pageOlder does); answered in order.
    await Promise.all([0, 1, 2].map((i) => weltradeOlder('S', M1, 2000, start - i * 2000 * M1, undefined, a.fn)));
    const b = api(t0);
    const all = await weltradeOlder('S', M1, 6000 - 3 * 300, start, undefined, b.fn);
    expect(all).toHaveLength(6000 - 3 * 300);
    expect(b.calls).toHaveLength(0); // all three pages were kept in the run (and so saved)
  });
});
