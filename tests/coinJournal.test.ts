import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearCache, setFetch } from '../src/coin/api';
import {
  BUFFER_KEY,
  buildTrips,
  CoinJournal,
  emitCoinTrade,
  equityCurve,
  exitGroup,
  fillsCsv,
  filterTrips,
  groupBy,
  JOURNAL_KEY,
  listen,
  mergeData,
  parseData,
  parseFill,
  scoreBucket,
  snapshotContext,
  stats,
  taxSummary,
  toMainEntry,
  tripsCsv,
  type CoinFill,
  type KV,
  type MainEntry,
} from '../src/coin/coinJournal';

const memKV = (): KV & { m: Map<string, string>; writes: string[] } => {
  const m = new Map<string, string>();
  const writes: string[] = [];
  return { m, writes, get: (k) => m.get(k) ?? null, set: (k, v) => (writes.push(k), void m.set(k, v)), del: (k) => void m.delete(k) };
};

const T0 = Date.UTC(2026, 0, 10, 12);
const H = 3_600_000;
let n = 0;
const fill = (p: Partial<CoinFill> & Pick<CoinFill, 'side' | 'qty' | 'usd'>): CoinFill => ({
  id: `f${++n}`,
  mode: 'paper',
  chainId: 'base',
  address: '0xAbC0000000000000000000000000000000000002',
  symbol: 'TST',
  priceUsd: p.usd / p.qty,
  ts: T0 + n * H,
  ...p,
});

afterEach(() => {
  vi.useRealTimers();
  clearCache();
});

describe('parseFill', () => {
  it('accepts the shared contract and rejects junk', () => {
    expect(parseFill({ id: 'a', mode: 'paper', side: 'buy', chainId: 'base', address: '0x1', symbol: 'X', priceUsd: 1, qty: 2, usd: 2, ts: 5 })?.qty).toBe(2);
    expect(parseFill({ id: 'a', mode: 'x', side: 'buy', chainId: 'base', address: '0x1', qty: 2, usd: 2, ts: 5 })).toBeUndefined();
    expect(parseFill({ id: 'a', mode: 'real', side: 'buy', chainId: 'base', address: '0x1', qty: 0, usd: 2, ts: 5 })).toBeUndefined();
    // txHash only kept for real fills
    expect(parseFill({ id: 'a', mode: 'paper', side: 'buy', chainId: 'base', address: '0x1', qty: 1, usd: 1, ts: 5, txHash: '0xdead' })?.txHash).toBeUndefined();
  });
});

describe('round trips', () => {
  it('FIFO flat-to-flat with partial exits, P/L, hold, R, exit reason', () => {
    const fs = [
      fill({ side: 'buy', qty: 100, usd: 100, stopPrice: 0.8 }),
      fill({ side: 'buy', qty: 100, usd: 200 }),
      fill({ side: 'sell', qty: 150, usd: 300, reason: 'Take profit +50% (at 52.0%)' }),
      fill({ side: 'sell', qty: 50, usd: 50, reason: 'Stop loss −20% (…)' }),
    ];
    const [t] = buildTrips(fs);
    expect(t.status).toBe('closed');
    expect(t.cost).toBe(300);
    expect(t.proceeds).toBe(350);
    expect(t.soldCost).toBe(300); // 100×1 + 50×2 + 50×2
    expect(t.pnlUsd).toBe(50);
    expect(t.pnlPct).toBeCloseTo(16.67, 1);
    expect(t.avgEntry).toBe(1.5);
    expect(t.avgExit).toBe(1.75);
    expect(t.holdMs).toBe(3 * H);
    expect(t.exitReason).toMatch(/^Stop loss/);
    expect(exitGroup(t.exitReason)).toBe('stop loss');
    expect(t.riskUsd).toBeCloseTo((1.5 - 0.8) * 200);
    expect(t.r).toBeCloseTo(50 / 140);
  });

  it('a new buy after flat starts a new trip; modes and positions are kept apart', () => {
    const fs = [
      fill({ side: 'buy', qty: 10, usd: 10 }),
      fill({ side: 'sell', qty: 10, usd: 5 }),
      fill({ side: 'buy', qty: 10, usd: 10 }),
      fill({ side: 'buy', qty: 10, usd: 10, mode: 'real', feesUsd: 1 }),
      fill({ side: 'buy', qty: 10, usd: 10, address: '0xother' }),
    ];
    const ts = buildTrips(fs, {}, T0 + 100 * H);
    expect(ts).toHaveLength(4);
    expect(ts[0].pnlUsd).toBe(-5);
    expect(ts.filter((t) => t.status === 'open')).toHaveLength(3);
  });

  it('uses emitter realized P/L when every sell has it; real subtracts fees otherwise', () => {
    const a = buildTrips([fill({ side: 'buy', qty: 10, usd: 10 }), fill({ side: 'sell', qty: 10, usd: 20, realizedPnlUsd: 9.5 })])[0];
    expect(a.pnlUsd).toBe(9.5);
    const b = buildTrips([fill({ side: 'buy', qty: 10, usd: 10, mode: 'real', feesUsd: 0.5 }), fill({ side: 'sell', qty: 10, usd: 20, mode: 'real', feesUsd: 0.5 })])[0];
    expect(b.pnlUsd).toBe(9);
  });

  it('tax dust closes the trip; oversold marks the cost basis incomplete', () => {
    const a = buildTrips([fill({ side: 'buy', qty: 1000, usd: 10 }), fill({ side: 'sell', qty: 999.5, usd: 12 })])[0];
    expect(a.status).toBe('closed');
    expect(a.unmatched).toBe(false);
    const b = buildTrips([fill({ side: 'sell', qty: 50, usd: 12 })])[0];
    expect(b.status).toBe('closed');
    expect(b.unmatched).toBe(true);
    expect(stats([b]).count).toBe(0);
  });

  it('edited stop gives R', () => {
    const fs = [fill({ side: 'buy', qty: 10, usd: 10 }), fill({ side: 'sell', qty: 10, usd: 15 })];
    const t = buildTrips(fs, { [fs[0].id]: { notes: 'x', tags: [], stopPrice: 0.5, edited: 1 } })[0];
    expect(t.r).toBeCloseTo(1);
  });
});

describe('exit reason groups', () => {
  it('normalises free text', () => {
    expect(exitGroup(undefined)).toBe('manual');
    expect(exitGroup('MANUAL')).toBe('manual');
    expect(exitGroup('Take profit +50% (at 52.0%)')).toBe('take profit');
    expect(exitGroup('take-profit 2x')).toBe('take profit');
    expect(exitGroup('Trailing stop 10% (…)')).toBe('trailing');
    expect(exitGroup('Time stop 60 min')).toBe('time stop');
    expect(exitGroup('rug guard')).toBe('rug guard');
    expect(exitGroup('Auto: stop-loss')).toBe('stop loss');
    expect(exitGroup('liquidity pulled')).toBe('other');
  });
});

describe('stats', () => {
  it('win rate, PF, expectancy, equity, groups, buckets', () => {
    const fs = [
      fill({ side: 'buy', qty: 1, usd: 10, ctx: { at: 0, scanned: true, verdict: 'safe', momentum: 72 } }),
      fill({ side: 'sell', qty: 1, usd: 30, reason: 'take-profit 2x' }),
      fill({ side: 'buy', qty: 1, usd: 10, chainId: 'solana', ctx: { at: 0, scanned: false, verdict: 'danger', momentum: 15 } }),
      fill({ side: 'sell', qty: 1, usd: 5, chainId: 'solana', reason: 'stop-loss' }),
      fill({ side: 'buy', qty: 1, usd: 10 }),
    ];
    const ts = buildTrips(fs);
    const s = stats(ts);
    expect(s.count).toBe(2);
    expect(s.winRate).toBe(0.5);
    expect(s.total).toBe(15);
    expect(s.avgWin).toBe(20);
    expect(s.avgLoss).toBe(-5);
    expect(s.profitFactor).toBe(4);
    expect(s.expectancy).toBe(7.5);
    expect(equityCurve(ts).map((p) => p.eq)).toEqual([20, 15]);
    expect(groupBy(ts, (t) => t.ctx?.verdict).map((g) => [g.key, g.total])).toEqual([
      ['danger', -5],
      ['safe', 20],
    ]);
    expect(scoreBucket(72)).toBe('60–80');
    expect(scoreBucket(100)).toBe('80–100');
    expect(scoreBucket(undefined)).toBe('—');
    expect(filterTrips(ts, { mode: 'paper', result: 'open' })).toHaveLength(1);
    expect(filterTrips(ts, { mode: 'paper', chain: 'solana' })).toHaveLength(1);
    expect(filterTrips(ts, { mode: 'real' })).toHaveLength(0);
  });
});

describe('exports', () => {
  it('CSV escapes and guards formulas; tax summary per year', () => {
    const fs = [fill({ side: 'buy', qty: 1, usd: 10, symbol: '=HACK', mode: 'real' }), fill({ side: 'sell', qty: 1, usd: 12, symbol: '=HACK', mode: 'real', txHash: '0xabc', reason: 'manual, quick' })];
    const ts = buildTrips(fs);
    const csv = tripsCsv(ts);
    expect(csv.split('\n')).toHaveLength(2);
    expect(csv).toContain(`"'=HACK"`);
    expect(fillsCsv(fs)).toContain('"manual, quick"');
    const tax = taxSummary(ts, 'real');
    expect(tax).toContain('2026: 1 disposals');
    expect(tax).toContain('2.00\tshort');
    expect(taxSummary(ts, 'paper')).toContain('No closed trips');
  });

  it('main journal entry: tags, gross/fees convention', () => {
    const fs = [fill({ side: 'buy', qty: 10, usd: 10, mode: 'real', feesUsd: 1 }), fill({ side: 'sell', qty: 10, usd: 20, mode: 'real', feesUsd: 1 })];
    const e = toMainEntry(buildTrips(fs, { [fs[0].id]: { notes: 'n', tags: ['x'], mistake: 'chased', edited: 1 } })[0]);
    expect(e.id).toBe(`coin-${fs[0].id}`);
    expect(e.tags).toEqual(['Coin', 'real', 'base', 'x']);
    expect(e.pnl - e.fees).toBe(8);
    expect(e.mistakes).toEqual(['chased']);
    expect(e.side).toBe('long');
  });
});

describe('CoinJournal', () => {
  it('records via the event, dedupes, buffers then commits to the mirrored key', () => {
    vi.useFakeTimers();
    const kv = memKV();
    const j = new CoinJournal({ kv, commitMs: 1000 });
    const target = new EventTarget();
    const off = listen(j, target);
    const d = { id: 'p1', mode: 'paper', side: 'buy', chainId: 'base', address: '0x1', symbol: 'X', priceUsd: 1, qty: 1, usd: 1, ts: T0 };
    emitCoinTrade(d as CoinFill, target);
    emitCoinTrade(d as CoinFill, target);
    expect(j.fills()).toHaveLength(1);
    expect(kv.m.has(BUFFER_KEY)).toBe(true);
    expect(kv.m.has(JOURNAL_KEY)).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(kv.m.has(JOURNAL_KEY)).toBe(true);
    expect(kv.m.has(BUFFER_KEY)).toBe(false);
    expect(kv.writes.filter((k) => k === JOURNAL_KEY)).toHaveLength(1);
    off();
    // A new instance sees it.
    expect(new CoinJournal({ kv }).fills()).toHaveLength(1);
  });

  it('a buffered fill survives a reload without commit', () => {
    const kv = memKV();
    const j = new CoinJournal({ kv, commitMs: 1e9 });
    j.record({ id: 'p1', mode: 'paper', side: 'buy', chainId: 'base', address: '0x1', symbol: 'X', priceUsd: 1, qty: 1, usd: 1, ts: T0 });
    const k = new CoinJournal({ kv });
    expect(k.fills().map((f) => f.id)).toEqual(['p1']);
  });

  it('edits commit immediately and merge newest-wins', () => {
    const kv = memKV();
    const j = new CoinJournal({ kv, now: () => 100 });
    j.editTrip('t1', { notes: 'a', tags: ['x'] });
    expect(parseData(kv.m.get(JOURNAL_KEY)).notes.t1.notes).toBe('a');
    const a = parseData(kv.m.get(JOURNAL_KEY));
    const b = parseData(kv.m.get(JOURNAL_KEY));
    b.notes.t1 = { ...b.notes.t1, notes: 'b', edited: 200 };
    expect(mergeData(a, b).notes.t1.notes).toBe('b');
    expect(mergeData(b, a).notes.t1.notes).toBe('b');
  });

  it('snapshots context at the first buy only', async () => {
    const kv = memKV();
    const snap = vi.fn(async () => ({ at: 1, scanned: true, verdict: 'safe' as const, momentum: 50 }));
    const j = new CoinJournal({ kv, snapshot: snap, commitMs: 1e9 });
    const base = { mode: 'paper', chainId: 'base', address: '0x1', symbol: 'X', priceUsd: 1, qty: 1, usd: 1 };
    j.record({ ...base, id: 'a', side: 'buy', ts: T0 });
    j.record({ ...base, id: 'b', side: 'buy', ts: T0 + 1 });
    await vi.waitFor(() => expect(j.fills()[0].ctx?.verdict).toBe('safe'));
    expect(snap).toHaveBeenCalledTimes(1);
    expect(j.trips()[0].ctx?.momentum).toBe(50);
  });

  it('adds closed trips to the main journal per setting (real on, paper off by default)', async () => {
    const kv = memKV();
    const added: MainEntry[] = [];
    const j = new CoinJournal({ kv, commitMs: 1e9, addToMain: async (e) => void added.push(e) });
    const base = { chainId: 'base', address: '0x1', symbol: 'X', priceUsd: 1, qty: 1, usd: 1 };
    j.record({ ...base, mode: 'paper', id: 'p1', side: 'buy', ts: T0 });
    j.record({ ...base, mode: 'paper', id: 'p2', side: 'sell', ts: T0 + 1 });
    j.record({ ...base, mode: 'real', id: 'r1', side: 'buy', ts: T0 + 2, txHash: '0x1' });
    j.record({ ...base, mode: 'real', id: 'r2', side: 'sell', ts: T0 + 3, txHash: '0x2' });
    await vi.waitFor(() => expect(added).toHaveLength(1));
    expect(added[0].tags).toContain('real');
    expect(await j.syncMain()).toBe(0); // no duplicates
    j.setSettings({ mainPaper: true }); // since = now: earlier paper trips only via backfill
    expect(j.pendingMain()).toHaveLength(0);
    expect(await j.syncMain(true)).toBe(1);
    expect(added.map((e) => e.tags[1])).toEqual(['real', 'paper']);
  });

  it('deleteFills removes from the stored copy too', () => {
    const kv = memKV();
    const j = new CoinJournal({ kv, commitMs: 1e9 });
    j.record({ id: 'a', mode: 'paper', side: 'buy', chainId: 'base', address: '0x1', symbol: 'X', priceUsd: 1, qty: 1, usd: 1, ts: T0 });
    j.commit();
    expect(j.deleteFills(['a'])).toBe(1);
    expect(new CoinJournal({ kv }).fills()).toHaveLength(0);
  });
});

describe('snapshotContext', () => {
  it('scores the token from a mocked DexScreener pair', async () => {
    setFetch((async () =>
      new Response(
        JSON.stringify([
          {
            chainId: 'base',
            dexId: 'uniswap',
            pairAddress: '0xpair',
            baseToken: { address: '0x1', name: 'X', symbol: 'X' },
            quoteToken: { symbol: 'WETH' },
            priceUsd: '0.01',
            liquidity: { usd: 150000 },
            fdv: 900000,
            marketCap: 800000,
            volume: { h24: 300000, h6: 80000, h1: 20000, m5: 2000 },
            priceChange: { h24: 12, h6: 4, h1: 1, m5: 0.2 },
            txns: { h24: { buys: 900, sells: 700 }, h6: { buys: 200, sells: 150 }, h1: { buys: 40, sells: 30 }, m5: { buys: 4, sells: 3 } },
            pairCreatedAt: Date.now() - 10 * 86_400_000,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch);
    const { dexTokenPairs } = await import('../src/coin/api');
    const ctx = await snapshotContext({ chainId: 'base', address: '0x1' }, { pairs: dexTokenPairs, scan: () => undefined, regime: async () => ({ read: 'neutral', score: 1 }) });
    expect(ctx?.scanned).toBe(false);
    expect(ctx?.liquidityUsd).toBe(150000);
    expect(ctx?.fdv).toBe(900000);
    expect(ctx?.ageDays).toBeGreaterThan(9);
    expect(typeof ctx?.momentum).toBe('number');
    expect(typeof ctx?.hold).toBe('number');
    expect(typeof ctx?.pump).toBe('number');
    expect(ctx?.regime).toBe('neutral');
  });
});

describe('openPnl: live mark-to-market of an open trip', () => {
  it('adds unrealized P/L on tokens still held to the realized P/L', async () => {
    const { openPnl } = await import('../src/coin/coinJournal');
    const t = { qtyOpen: 10, avgEntry: 1, pnlUsd: 5, pnlPct: 50, cost: 20 } as unknown as Parameters<typeof openPnl>[0];
    const r = openPnl(t, 3);
    expect(r.unrealizedUsd).toBe(20); // (3 − 1) × 10
    expect(r.totalUsd).toBe(25); // 5 realized + 20 unrealized
    expect(r.valueUsd).toBe(30); // 3 × 10
    expect(r.totalPct).toBe(125); // 25 / 20 × 100
  });
  it('echoes realized P/L when there is no price or nothing open', async () => {
    const { openPnl } = await import('../src/coin/coinJournal');
    const t = { qtyOpen: 10, avgEntry: 1, pnlUsd: 5, pnlPct: 50, cost: 20 } as unknown as Parameters<typeof openPnl>[0];
    expect(openPnl(t, undefined).totalUsd).toBe(5);
    expect(openPnl({ ...t, qtyOpen: 0 } as unknown as Parameters<typeof openPnl>[0], 3).totalUsd).toBe(5);
  });
});
