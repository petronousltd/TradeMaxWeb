import { describe, expect, it, vi } from 'vitest';
import { BookSnapshot, Trade } from '../src/core/types';
import { Fill, PaperBroker } from '../src/exec/paper';
import { MarketRecorder, parseNdjson, parseRecording, RecordingFeed } from '../src/workflow/recorder';
import { MemoryJournalStore, TradeJournal } from '../src/workflow/journal';
import { BracketManager, BracketPaperBroker, BracketTemplate, splitQty, validateTemplate } from '../src/workflow/brackets';
import { AlertEngine, AlertRule, renderWebhookBody } from '../src/workflow/alerts';

const tr = (ts: number, price: number, side: Trade['side'] = 'buy', size = 1): Trade => ({ ts, price, size, side });
const book = (ts: number, mid: number, levels = 5): BookSnapshot => ({
  ts,
  bids: Array.from({ length: levels }, (_, i) => [mid - 1 - i, 10 + i]),
  asks: Array.from({ length: levels }, (_, i) => [mid + 1 + i, 20 + i]),
});

describe('market recorder', () => {
  it('records trades, throttles and truncates books, round-trips NDJSON', async () => {
    const rec = new MarketRecorder({ bookIntervalMs: 100, bookDepth: 2, symbol: 'TEST', rowSizeHint: 0.5 });
    rec.onBook(book(0, 100));
    rec.onTrade(tr(10, 100.5, 'buy', 2));
    rec.onBook(book(50, 101)); // throttled
    rec.onTrade(tr(60, 99.5, 'sell', 3));
    rec.onBook(book(120, 102));
    expect(rec.trades).toBe(2);
    expect(rec.books).toBe(2);

    const r = await parseRecording(rec.toNdjson());
    expect(r.header?.symbol).toBe('TEST');
    expect(r.trades).toEqual([tr(10, 100.5, 'buy', 2), tr(60, 99.5, 'sell', 3)]);
    expect(r.books.map((b) => b.ts)).toEqual([0, 120]);
    expect(r.books[0].bids).toEqual([
      [99, 10],
      [98, 11],
    ]);
    expect(r.books[1].asks.length).toBe(2);
  });

  it('gzips via CompressionStream and parses the blob back', async () => {
    const rec = new MarketRecorder({ bookIntervalMs: 0 });
    for (let i = 0; i < 500; i++) rec.onTrade(tr(i, 100 + (i % 7), i % 2 ? 'buy' : 'sell'));
    rec.onBook(book(250, 103));
    const blob = await rec.toBlob();
    expect(blob.type).toBe('application/gzip');
    expect(blob.size).toBeLessThan(rec.toNdjson().length);
    expect(rec.suggestedFileName(blob)).toMatch(/\.ndjson\.gz$/);
    const r = await parseRecording(blob);
    expect(r.trades.length).toBe(500);
    expect(r.books.length).toBe(1);
    const r2 = await parseRecording(await blob.arrayBuffer());
    expect(r2.trades[499]).toEqual(r.trades[499]);
  });

  it('skips malformed lines and pause stops recording', () => {
    const r = parseNdjson('{"t":"T","ts":1,"p":5,"s":1,"d":1}\nnot json\n{"t":"T","ts":2,"p":5,"s":1,"d":0}\n');
    expect(r.trades.length).toBe(1);
    const rec = new MarketRecorder();
    rec.pause();
    rec.onTrade(tr(1, 1));
    expect(rec.trades).toBe(0);
  });

  it('RecordingFeed replays trades and books interleaved by ts (books first on ties)', () => {
    const feed = new RecordingFeed({ trades: [tr(10, 1), tr(20, 2), tr(30, 3)], books: [book(10, 1), book(25, 2)] });
    expect(feed.hasDepth).toBe(true);
    const seq: string[] = [];
    feed.onTrade((t) => seq.push(`T${t.ts}`));
    feed.onBook((b) => seq.push(`B${b.ts}`));
    feed.emitUntil(20);
    expect(seq).toEqual(['B10', 'T10', 'T20']);
    feed.step(100);
    expect(seq).toEqual(['B10', 'T10', 'T20', 'B25', 'T30']);
    expect(feed.done).toBe(true);
    expect(feed.progress).toBe(1);
  });

  it('RecordingFeed timer replay at Infinity speed finishes with status done', async () => {
    vi.useFakeTimers();
    try {
      const trades = Array.from({ length: 50 }, (_, i) => tr(i * 1000, 100 + i));
      const feed = new RecordingFeed({ trades, books: [] }, { speed: Infinity, chunk: 20 });
      const got: Trade[] = [];
      const status: string[] = [];
      feed.onTrade((t) => got.push(t));
      feed.onStatus((s) => status.push(s));
      feed.start();
      vi.advanceTimersByTime(30 * 3);
      expect(got.length).toBe(50);
      expect(status).toEqual(['live', 'done']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('trade journal', () => {
  const entry = (ts: number, side: 'long' | 'short', price: number, qty: number): Fill => ({ kind: 'entry', side, price, qty, ts });
  const exit = (ts: number, side: 'long' | 'short', entryPx: number, price: number, qty: number, risk: number, kind: Fill['kind'] = 'target'): Fill => {
    const dir = side === 'long' ? 1 : -1;
    return { kind, side, price, qty, ts, points: (price - entryPx) * dir * qty, r: ((price - entryPx) * dir) / risk };
  };

  it('builds entries from PaperBroker fills', async () => {
    const b = new PaperBroker(0);
    const fills: Fill[] = [];
    b.onFill((f) => fills.push(f));
    b.enter('long', 2, 95, 110, 't');
    b.onTrade(tr(1, 100));
    b.onTrade(tr(2, 111));
    const j = new TradeJournal(new MemoryJournalStore(), { pointValue: 2 });
    const e = await j.addFromFills(fills[0], fills[1], { symbol: 'MNQ', grade: 'A', tags: ['VA reclaim'] });
    expect(e).toMatchObject({ side: 'long', qty: 2, entry: 100, exit: 110, pnl: 40, r: 2, grade: 'A' });
  });

  it('handles partial exits (weighted exit and R)', async () => {
    const j = new TradeJournal();
    const e = await j.addFromFills(entry(0, 'short', 100, 4), [exit(1, 'short', 100, 96, 2, 2), exit(2, 'short', 100, 102, 2, 2, 'stop')]);
    expect(e.exit).toBe(99);
    expect(e.pnl).toBe(4); // +8 − 4
    expect(e.r).toBe(0.5); // (2 + −1) / 2
  });

  it('stats by grade/tag/mistake, cost of mistakes, CSV', async () => {
    const store = new MemoryJournalStore();
    const j = new TradeJournal(store);
    const base = { symbol: 'ES', side: 'long' as const, qty: 1, entry: 100, exit: 0, notes: '' };
    await j.add({ ...base, ts: 1, pnl: 200, r: 2, tags: ['absorption'], grade: 'A', mistakes: [] });
    await j.add({ ...base, ts: 2, pnl: -100, r: -1, tags: ['absorption'], grade: 'A', mistakes: [] });
    await j.add({ ...base, ts: 3, pnl: -150, r: -1.5, tags: ['breakout'], grade: 'C', mistakes: ['chased', 'oversized'] });
    await j.add({ ...base, ts: 4, pnl: 50, r: 0.5, tags: [], grade: 'C', mistakes: ['early entry'], notes: '=cmd, "quoted"' });

    const g = j.stats('grade');
    expect(g.A).toMatchObject({ count: 2, wins: 1, winRate: 0.5, expectancyR: 0.5, totalPnl: 100 });
    expect(g.C).toMatchObject({ count: 2, totalPnl: -100, expectancyR: -0.5 });
    expect(j.stats('tag')['(none)'].count).toBe(1);
    expect(j.stats('mistake').chased.count).toBe(1);

    const cost = j.costOfMistakes();
    expect(cost).toMatchObject({ count: 2, pnl: -100, r: -1 });
    expect(cost.byMistake.oversized.pnl).toBe(-150);
    expect(j.list({ hasMistake: false }).length).toBe(2);

    const csv = j.exportCsv();
    expect(csv.split('\n')[0]).toMatch(/^id,time,exitTime,symbol/);
    expect(csv).toContain(`"'=cmd, ""quoted"""`);
    expect(csv).toContain('chased|oversized');

    const first = j.list()[0];
    await j.update(first.id, { grade: 'B', notes: 'fine' });
    expect(store.entries.get(first.id)?.grade).toBe('B');
    const reopened = await TradeJournal.open(store);
    expect(reopened.list().length).toBe(4);
    expect(await reopened.remove(first.id)).toBe(true);
    expect(store.entries.size).toBe(3);
  });

  it('session reviews grade execution and summarise the day', async () => {
    const j = new TradeJournal();
    const day = Date.UTC(2026, 9, 29, 14);
    await j.add({ ts: day, symbol: 'ES', side: 'long', qty: 1, entry: 1, exit: 2, pnl: -50, r: -1, tags: [], grade: 'A', notes: '', mistakes: [] });
    await j.reviewSession('2026-10-29', 'A', 'followed plan, took the loss', true, 5);
    const s = j.sessionSummary(j.dayKey(day));
    expect(s.trades.length).toBe(1);
    expect(s.stats.totalPnl).toBe(-50);
    expect(s.review?.grade).toBe('A'); // losing day, A execution
    expect(j.reviews().length).toBe(1);
  });

  it('keeps working when the store fails', async () => {
    const store = new MemoryJournalStore();
    store.saveEntry = () => Promise.reject(new Error('quota'));
    const errs: unknown[] = [];
    const j = new TradeJournal(store, { onError: (e) => errs.push(e) });
    await j.add({ ts: 1, symbol: 'X', side: 'long', qty: 1, entry: 1, exit: 1, pnl: 0, r: 0, tags: [], grade: 'B', notes: '', mistakes: [] });
    expect(j.list().length).toBe(1);
    expect(errs.length).toBe(1);
  });
});

describe('brackets', () => {
  const tpl: BracketTemplate = {
    stopTicks: 4,
    targets: [
      { ticks: 4, qtyFraction: 0.5 },
      { ticks: 8, qtyFraction: 0.25 },
    ],
    breakevenAtTicks: 4,
    breakevenOffsetTicks: 1,
    trail: { startTicks: 10, distanceTicks: 4 },
  };

  it('validates templates and splits qty', () => {
    expect(validateTemplate(tpl)).toEqual([]);
    expect(validateTemplate({ stopTicks: 0, targets: [{ ticks: 1, qtyFraction: 0.8 }, { ticks: 2, qtyFraction: 0.5 }] }).length).toBe(2);
    expect(splitQty(4, [0.5, 0.25])).toEqual({ targets: [2, 1], runner: 1 });
    expect(splitQty(3, [0.5, 0.5])).toEqual({ targets: [1, 2], runner: 0 });
    expect(splitQty(1, [0.5, 0.5])).toEqual({ targets: [1, 0], runner: 0 });
  });

  it('partial targets fill only when traded through; breakeven then trail', () => {
    const b = new BracketPaperBroker(0.25);
    const m = new BracketManager(b);
    const fills: Fill[] = [];
    m.onFill((f) => fills.push(f));
    m.enter('long', 4, tpl);
    m.onTrade(tr(1, 100)); // entry @100: stop 99, T1 101 (2), T2 102 (1), runner 1
    expect(b.position).toMatchObject({ entry: 100, stop: 99, qty: 4 });
    m.onTrade(tr(2, 101)); // touches T1 → no fill; mfe 4 → breakeven to 100.25
    expect(fills.length).toBe(1);
    expect(b.position!.stop).toBe(100.25);
    m.onTrade(tr(3, 101.25)); // through T1
    expect(fills[1]).toMatchObject({ kind: 'target', price: 101, qty: 2, r: 1 });
    m.onTrade(tr(4, 102.5)); // through T2; mfe 10 → trail best−1 = 101.5
    expect(fills[2]).toMatchObject({ kind: 'target', price: 102, qty: 1 });
    expect(b.position!.qty).toBe(1);
    expect(b.position!.stop).toBe(101.5);
    expect(m.state.trailing).toBe(true);
    m.onTrade(tr(5, 103)); // trail → 102
    expect(b.position!.stop).toBe(102);
    m.onTrade(tr(6, 101.5, 'sell')); // gap through 102 → fills at worse (101.5)
    expect(fills[3]).toMatchObject({ kind: 'stop', price: 101.5, qty: 1, r: 1.5 });
    expect(b.position).toBeUndefined();
    expect(fills.reduce((s, f) => s + (f.points ?? 0), 0)).toBe(2 + 2 + 1.5);
  });

  it('short stop-out at worse of stop/trade with slippage; flatten closes remainder', () => {
    const b = new BracketPaperBroker(1, 0.5);
    const fills: Fill[] = [];
    b.onFill((f) => fills.push(f));
    b.enterBracket('short', 2, { stopTicks: 10, targets: [{ ticks: 5, qtyFraction: 1 }] }, 's');
    b.onTrade(tr(1, 200)); // entry 199.5, stop 209.5, target 194.5
    b.onTrade(tr(2, 212));
    expect(fills[1]).toMatchObject({ kind: 'stop', price: 212.5, qty: 2 });

    b.enter('long', 3, 90, undefined, 'manual');
    b.onTrade(tr(3, 100));
    b.flatten('eod');
    b.onTrade(tr(4, 101));
    expect(fills[3]).toMatchObject({ kind: 'flatten', price: 101, qty: 3, reason: 'eod' });
  });

  it('fills feed straight into the journal', async () => {
    const b = new BracketPaperBroker(1);
    const m = new BracketManager(b);
    const fills: Fill[] = [];
    m.onFill((f) => fills.push(f));
    m.enter('long', 2, { stopTicks: 2, targets: [{ ticks: 2, qtyFraction: 0.5 }] });
    m.onTrade(tr(1, 10));
    m.onTrade(tr(2, 13));
    m.onTrade(tr(3, 7));
    const j = new TradeJournal();
    const e = await j.addFromFills(fills[0], fills.slice(1));
    expect(e).toMatchObject({ qty: 2, exit: 9.5, pnl: -1, r: -0.25 });
  });
});

describe('alert engine', () => {
  const rule = (id: string, condition: AlertRule['condition'], extra: Partial<AlertRule> = {}): AlertRule => ({
    id,
    enabled: true,
    cooldownMs: 0,
    condition,
    actions: {},
    ...extra,
  });

  it('price cross (direction) and zone entry, with cooldown in event time', () => {
    const sound = vi.fn();
    const e = new AlertEngine({ sound });
    e.setRule(rule('up', { type: 'price-cross', level: 100, direction: 'up' }, { cooldownMs: 1000, actions: { sound: true } }));
    e.setRule(rule('zone', { type: 'price-zone', low: 90, high: 95 }));
    expect(e.onTrade(tr(0, 99))).toEqual([]);
    expect(e.onTrade(tr(1, 100)).map((a) => a.ruleId)).toEqual(['up']);
    e.onTrade(tr(2, 99));
    expect(e.onTrade(tr(3, 101))).toEqual([]); // cooldown
    e.onTrade(tr(1500, 99));
    expect(e.onTrade(tr(2000, 101)).length).toBe(1);
    expect(sound).toHaveBeenCalledTimes(2);
    expect(e.onTrade(tr(2001, 94)).map((a) => a.ruleId)).toEqual(['zone']);
    expect(e.onTrade(tr(2002, 93))).toEqual([]); // already inside
  });

  it('a rule without actions (old / imported JSON) fires without throwing', () => {
    const e = new AlertEngine();
    const r = rule('na', { type: 'price-cross', level: 100, direction: 'up' }) as Partial<AlertRule>;
    delete r.actions;
    e.setRule(r as AlertRule);
    e.onTrade(tr(0, 99));
    expect(e.onTrade(tr(1, 101)).map((x) => x.ruleId)).toEqual(['na']);
  });

  it('absorption, large print, liquidation, divergence, strategy regex', () => {
    const notify = vi.fn();
    const e = new AlertEngine({ notify });
    e.setRule(rule('abs', { type: 'absorption', bias: 'bullish', minScore: 0.6 }, { actions: { desktop: true } }));
    e.setRule(rule('big', { type: 'large-print', minMultiple: 5, sweepOnly: true }));
    e.setRule(rule('liq', { type: 'liquidation', minUsd: 1e6, liquidated: 'longs' }));
    e.setRule(rule('div', { type: 'delta-divergence', kind: 'bearish' }));
    e.setRule(rule('strat', { type: 'strategy-event', pattern: 'ENTRY\\s+long', level: 'trade' }));
    e.setRule(rule('off', { type: 'delta-divergence' }, { enabled: false }));

    const abs = { kind: 'sell-absorption', bias: 'bullish', ts: 1, row: 10, volume: 500, score: 0.7, source: 'book' } as const;
    expect(e.onAbsorption(abs).length).toBe(1);
    expect(e.onAbsorption({ ...abs, score: 0.5 }).length).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);

    const lp = { ts: 2, side: 'buy', size: 50, price: 100, levels: 3, sweep: true, multiple: 8 } as const;
    expect(e.onLargePrint(lp)[0].message).toMatch(/Sweep buy 50/);
    expect(e.onLargePrint({ ...lp, sweep: false }).length).toBe(0);

    const liq = { ts: 3, symbol: 'BTCUSDT', liquidated: 'longs', price: 60000, qty: 20, usd: 1.2e6 } as const;
    expect(e.onLiquidation(liq).length).toBe(1);
    expect(e.onLiquidation({ ...liq, liquidated: 'shorts' }).length).toBe(0);

    expect(e.onDeltaDivergence('bearish', 4, 101).map((a) => a.ruleId)).toEqual(['div']);
    expect(e.onDeltaDivergence('bullish', 5).length).toBe(0);

    expect(e.onStrategyEvent({ ts: 6, level: 'trade', text: 'entry  LONG 2 @ 100' }).length).toBe(1);
    expect(e.onStrategyEvent({ ts: 7, level: 'info', text: 'ENTRY long' }).length).toBe(0);
    expect(e.history.length).toBe(5);
  });

  it('webhook: templated POST through injected fetch, timeout and errors captured', async () => {
    const calls: Array<{ url: string; body: string; method: string }> = [];
    const okFetch = async (url: string, init: { method: string; body: string }) => {
      calls.push({ url, body: init.body, method: init.method });
      return { ok: true, status: 200 };
    };
    const e = new AlertEngine({ fetch: okFetch });
    e.setRule(
      rule('wh', { type: 'price-cross', level: 10 }, {
        actions: { webhook: { url: 'https://example.test/hook', bodyTemplate: '{"text":"{{message}}","px":{{price}},"x":"{{missing}}"}' } },
      }),
    );
    e.onTrade(tr(0, 9));
    const [a] = e.onTrade(tr(1, 11));
    expect(await a.webhook).toMatchObject({ ok: true, status: 200 });
    expect(calls[0].method).toBe('POST');
    expect(JSON.parse(calls[0].body)).toEqual({ text: a.message, px: 11, x: '' });

    const slow = new AlertEngine({ fetch: () => new Promise(() => {}), webhookTimeoutMs: 20 });
    slow.setRule(rule('s', { type: 'delta-divergence' }, { actions: { webhook: { url: 'http://localhost:9/x' } } }));
    const r1 = await slow.onDeltaDivergence('bullish', 1)[0].webhook;
    expect(r1).toMatchObject({ ok: false });
    expect(r1?.error).toMatch(/timeout/);

    const failing = new AlertEngine({ fetch: () => Promise.reject(new Error('ECONNREFUSED')) });
    failing.setRule(rule('f', { type: 'delta-divergence' }, { actions: { webhook: { url: 'http://localhost:9/x' } } }));
    expect(await failing.onDeltaDivergence('bullish', 1)[0].webhook).toMatchObject({ ok: false, error: 'ECONNREFUSED' });
  });

  it('sends nothing without a user webhook; rejects bad rules; JSON round trip', () => {
    const f = vi.fn();
    const e = new AlertEngine({ fetch: f });
    e.setRule(rule('a', { type: 'price-cross', level: 1 }, { actions: { sound: true, desktop: true } }));
    e.onTrade(tr(0, 0));
    expect(e.onTrade(tr(1, 2))[0].webhook).toBeUndefined();
    expect(f).not.toHaveBeenCalled();

    expect(() => e.setRule(rule('bad', { type: 'price-cross', level: 1 }, { actions: { webhook: { url: 'file:///etc/passwd' } } }))).toThrow(/http/);
    expect(() => e.setRule(rule('re', { type: 'strategy-event', pattern: '(' }))).toThrow(/regex/);

    const e2 = new AlertEngine();
    expect(e2.importRules(e.exportRules())).toEqual([]);
    expect(e2.rules().map((r) => r.id)).toEqual(['a']);
    expect(e2.importRules('nope')[0]).toMatch(/invalid JSON/);
  });

  it('renders default webhook body as JSON', () => {
    const body = renderWebhookBody(undefined, { ruleId: 'r', name: 'n', type: 'liquidation', ts: 0, message: 'm "q"', vars: { usd: 5 } });
    expect(JSON.parse(body)).toMatchObject({ rule: 'r', message: 'm "q"', usd: 5, time: '1970-01-01T00:00:00.000Z' });
  });
});

describe('click-to-trade and drag (bracket broker)', () => {
  const tpl: BracketTemplate = { name: 't', stopTicks: 8, targets: [{ ticks: 8, qtyFraction: 0.5 }, { ticks: 16, qtyFraction: 0.5 }] };

  it('a buy limit waits for a trade at or below its price and fills AT the limit; the bracket is built from it', () => {
    const b = new BracketPaperBroker(0.25, 0.25);
    const m = new BracketManager(b);
    const fills: Fill[] = [];
    m.onFill((f) => fills.push(f));
    m.enterLimit('long', 2, tpl, 99.5);
    expect(m.working).toEqual({ side: 'long', qty: 2, limit: 99.5 });
    m.onTrade(tr(1, 100));
    m.onTrade(tr(2, 99.75));
    expect(b.position).toBeUndefined();
    m.onTrade(tr(3, 99.25)); // trades through the limit → fill at 99.5, no slippage
    expect(fills[0]).toMatchObject({ kind: 'entry', side: 'long', price: 99.5, qty: 2 });
    expect(b.position).toMatchObject({ entry: 99.5, stop: 97.5 });
    expect(b.position!.targets.map((t) => t.price)).toEqual([101.5, 103.5]);
    expect(m.working).toBeUndefined();
  });

  it('a working limit can be cancelled; dragging moves the stop and one target', () => {
    const b = new BracketPaperBroker(0.25);
    const m = new BracketManager(b);
    m.enterLimit('short', 1, tpl, 101);
    expect(m.cancelWorking()).toBe(true);
    expect(m.working).toBeUndefined();
    m.onTrade(tr(1, 102));
    expect(b.position).toBeUndefined();
    m.enter('long', 2, tpl);
    m.onTrade(tr(2, 100));
    m.moveStop(99);
    m.moveTarget(1, 105);
    expect(b.position!.stop).toBe(99);
    expect(b.position!.targets.map((t) => t.price)).toEqual([102, 105]);
  });
});
