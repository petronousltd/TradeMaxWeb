import { describe, expect, it } from 'vitest';
import { AppConfig, Derived, OrderflowApp } from '../src/app';
import { FootprintAggregator } from '../src/core/footprint';
import { FootprintBar, PriceGrid, Trade } from '../src/core/types';
import { DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK } from '../src/strategy/risk';
import {
  BarStore,
  computeDerived,
  DerivedEngine,
  DerivedRequest,
  deserializeBars,
  fromWire,
  makeSessionOf,
  serializeBars,
  toWire,
  wireTransferables,
} from '../src/workers/derivedCompute';
import { DerivedClient } from '../src/workers/derivedClient';

const TF = 60_000;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Random-walk trade stream; `bars` minutes from `t0`, `perBar` trades per minute. */
function trades(t0: number, bars: number, perBar: number, seed = 1, startPrice = 60_000): Trade[] {
  const r = rng(seed);
  const out: Trade[] = [];
  let p = startPrice;
  for (let b = 0; b < bars; b++)
    for (let k = 0; k < perBar; k++) {
      p += (r() - 0.5) * 4;
      out.push({ ts: t0 + b * TF + Math.floor((k / perBar) * TF), price: Math.round(p * 2) / 2, size: Math.round(r() * 300) / 100 + 0.01, side: r() < 0.5 ? 'buy' : 'sell' });
    }
  return out;
}

function makeApp(maxBars = 3000, tz = 'UTC', sessionStart = '00:00'): OrderflowApp {
  const cfg: AppConfig = {
    timeframeMs: TF,
    rowSize: 0.5,
    strategy: { ...DEFAULT_CREAMER, tz, sessionStart },
    risk: DEFAULT_RISK,
    bookAbsorption: {} as AppConfig['bookAbsorption'],
  };
  const app = new OrderflowApp(cfg);
  app.grid = new PriceGrid(0.5);
  app.fp = new FootprintAggregator(app.grid, TF, maxBars);
  return app;
}

/** In-process fake Worker: structured-clones (with transfer) both ways, answers synchronously. */
function fakeWorker(): Worker {
  const engine = new DerivedEngine();
  const w = {
    onmessage: null as ((e: MessageEvent) => void) | null,
    onerror: null,
    onmessageerror: null,
    postMessage(msg: DerivedRequest, transfer: Transferable[]) {
      const req = structuredClone(msg, { transfer });
      const res = engine.handle(req);
      const back = res.ok ? structuredClone(res, { transfer: wireTransferables(res.wire) }) : structuredClone(res);
      w.onmessage?.({ data: back } as MessageEvent);
    },
    terminate() {},
  };
  return w as unknown as Worker;
}

function expectSameDerived(a: Derived, b: Derived): void {
  expect(a.sessionStartIdx).toBe(b.sessionStartIdx);
  expect([...a.profile.rows]).toEqual([...b.profile.rows]);
  expect(a.profile.total).toBe(b.profile.total);
  expect(a.va).toEqual(b.va);
  expect(a.nodes).toEqual(b.nodes);
  expect(a.tpo && { ...a.tpo, tpos: [...a.tpo.tpos] }).toEqual(b.tpo && { ...b.tpo, tpos: [...b.tpo.tpos] });
  expect(a.cvd).toEqual(b.cvd);
  expect(a.divergences).toEqual(b.divergences);
  expect(a.vwap).toEqual(b.vwap);
}

const T0 = Date.UTC(2026, 9, 26, 20, 0);

describe('bar serialisation', () => {
  it('round-trips FootprintBars through flat typed arrays (fields + level order)', () => {
    const app = makeApp();
    for (const t of trades(T0, 30, 50)) app.fp.add(t);
    const bars = app.fp.bars;
    const p = serializeBars(bars, bars);
    expect(p.starts.length).toBe(bars.length);
    expect(p.offsets.length).toBe(bars.length + 1);
    const back = deserializeBars(structuredClone(p));
    back.forEach((b, i) => {
      const { levels, ...rest } = bars[i];
      const { levels: bl, ...brest } = b;
      expect(brest).toEqual(rest);
      expect([...bl]).toEqual([...levels]);
    });
  });

  it('BarStore mirrors by start, applies partial updates and prunes dropped bars', () => {
    const app = makeApp(20);
    const tr = trades(T0, 40, 20);
    for (const t of tr.slice(0, 200)) app.fp.add(t);
    const store = new BarStore();
    store.apply(serializeBars(app.fp.bars, app.fp.bars));
    for (const t of tr.slice(200)) app.fp.add(t);
    // Ship only bars not seen before + the live bar; earlier bars come from the mirror.
    const changed = app.fp.bars.filter((b) => b.start >= app.fp.bars[app.fp.bars.length - 1].start - 25 * TF);
    const mirrored = store.apply(serializeBars(app.fp.bars, changed));
    expect(mirrored.map((b) => b.start)).toEqual(app.fp.bars.map((b) => b.start));
    expect(store.size).toBe(20);
    expect(() => store.apply(serializeBars([...app.fp.bars, { ...app.fp.bars[0], start: 1 } as FootprintBar], []))).toThrow(/missing/);
  });
});

describe('Derived wire format', () => {
  it('toWire → structuredClone(transfer) → fromWire reproduces computeDerived exactly', () => {
    const app = makeApp();
    for (const t of trades(T0, 600, 40)) app.fp.add(t);
    const d = computeDerived(app.fp.bars, app.grid, app.cfg.strategy, makeSessionOf(app.cfg.strategy));
    const w = toWire(d);
    const back = fromWire(structuredClone(w, { transfer: wireTransferables(w) }));
    expectSameDerived(back, d);
    expect(back.profile.rows.get([...d.profile.rows.keys()][0])).toEqual([...d.profile.rows.values()][0]);
  });
});

describe('worker compute ≡ OrderflowApp.derived() (synchronous path)', () => {
  it('computeDerived matches derived() across sessions (CME 18:00 New York)', () => {
    const app = makeApp(3000, 'America/New_York', '18:00');
    for (const t of trades(T0, 1500, 15, 7)) app.fp.add(t);
    const sync = app.derived(0);
    const pure = computeDerived(app.fp.bars, app.grid, app.cfg.strategy, makeSessionOf(app.cfg.strategy));
    expectSameDerived(pure, sync);
    expect(sync.sessionStartIdx).toBeGreaterThan(0);
  });

  it('incremental worker requests (live bar, late prints, new bars) stay identical to the sync path', () => {
    const app = makeApp();
    const client = new DerivedClient({ workerFactory: fakeWorker });
    expect(client.mode).toBe('worker');
    const tr = trades(T0, 400, 30, 3);
    let i = 0;
    const feed = (n: number) => {
      for (const end = Math.min(tr.length, i + n); i < end; i++) app.fp.add(tr[i]);
    };
    feed(5000);
    client.request(app, 0);
    expect(client.stats.barsSent).toBe(app.fp.bars.length);
    expectSameDerived(client.current(app)!, app.derived(0));

    feed(7); // live bar only
    client.request(app, 0);
    expect(client.stats.barsSent).toBe(1);
    expectSameDerived(client.current(app)!, app.derived(0));

    // Late print into an older bar → that bar is re-sent too.
    const old = app.fp.bars[10];
    app.fp.add({ ts: old.start + 5, price: old.close, size: 3, side: 'buy' });
    feed(3);
    client.request(app, 0);
    expect(client.stats.barsSent).toBe(2);
    expectSameDerived(client.current(app)!, app.derived(0));

    feed(2000); // many new bars
    client.request(app, 0);
    expectSameDerived(client.current(app)!, app.derived(0));

    // Nothing changed → no request at all.
    const before = client.latest;
    client.request(app, 0);
    expect(client.latest).toBe(before);
  });

  it('between results, current() extends CVD/VWAP for new and live bars exactly', () => {
    const app = makeApp();
    const client = new DerivedClient({ workerFactory: fakeWorker });
    const tr = trades(T0, 300, 30, 5);
    let i = 0;
    for (; i < 6000; i++) app.fp.add(tr[i]);
    client.request(app, 0);
    for (; i < 6100; i++) app.fp.add(tr[i]); // live bar grows + 3 new bars, no new request
    const a = client.current(app)!;
    const s = app.derived(0);
    expect(a.cvd).toEqual(s.cvd);
    expect(a.vwap).toEqual(s.vwap);
    expect(a.sessionStartIdx).toBe(s.sessionStartIdx);
    expect(a.divergences).toEqual(s.divergences.filter((d) => d.to < 200 - 3));
  });

  it('follows a ring-buffer shift between results and starts a new session profile', () => {
    const app = makeApp(100);
    const client = new DerivedClient({ workerFactory: fakeWorker });
    // 23:00 UTC start: a new UTC session begins 60 bars in.
    const tr = trades(Date.UTC(2026, 9, 26, 22, 0), 200, 10, 9);
    let i = 0;
    for (; i < 1100; i++) app.fp.add(tr[i]); // 110 bars → ring full
    client.request(app, 0);
    for (; i < 1300; i++) app.fp.add(tr[i]); // shift by 20, crosses midnight
    const a = client.current(app)!;
    const s = app.derived(0);
    expect(a.cvd.length).toBe(s.cvd.length);
    a.cvd.forEach((c, k) => {
      expect(c.close).toBeCloseTo(s.cvd[k].close, 6);
      expect(c.low).toBeCloseTo(s.cvd[k].low, 6);
    });
    expect(a.sessionStartIdx).toBe(s.sessionStartIdx);
    expect([...a.profile.rows]).toEqual([...s.profile.rows]);
    expect(a.va).toEqual(s.va);
    // Rows after the session reset are exact.
    for (let k = s.sessionStartIdx; k < s.vwap.length; k++) expect(a.vwap[k]).toEqual(s.vwap[k]);
    client.request(app, 0);
    expectSameDerived(client.current(app)!, app.derived(0));
  });

  it('falls back to synchronous compute without Workers (node)', () => {
    const app = makeApp();
    for (const t of trades(T0, 120, 20)) app.fp.add(t);
    const client = new DerivedClient();
    expect(client.mode).toBe('sync');
    client.request(app);
    expectSameDerived(client.current(app)!, app.derived(0));
    expectSameDerived(client.latest!, app.derived(0));
  });
});
