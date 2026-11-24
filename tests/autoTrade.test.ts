import { describe, expect, it } from 'vitest';
import {
  AtCollected,
  AtDeps,
  AtLive,
  AtOrder,
  AutoTrader,
  checkRisk,
  DAY,
  dayOf,
  equityNow,
  freshEntries,
  missedDays,
  newState,
  nextPollAt,
  nextRunAt,
  paperClose,
  paperMark,
  paperOpen,
  runDue,
} from '../src/report/autoTrade';
import type { BtTrade } from '../src/report/metrics';
import { autoPilot, autoPilotPick, autoPilotPoolSteps, OptInput } from '../src/report/optimizer';

const H = 3_600_000;
const M = 60_000;
const T0 = Date.UTC(2026, 9, 1);
const tr = (strategy: string, tFill: number, r: number, o: Partial<BtTrade> = {}): BtTrade => ({ symbol: 'X', venue: 'Deriv', strategy, dir: 1, entry: 100, sl: 99, tp: 102, r, how: r > 0 ? 'tp' : 'sl', tFill, tExit: tFill + H, ...o });

/** Six strategies, 4 trades a day for 20 days (the Auto-pilot test's pattern): 'steady' is the low-DD, highest-net pick. */
const pat: Record<string, number[]> = { big: [3, -1, -1, 3], mid: [2, -1, 1, 0], steady: [1, 1, -0.5, 0.5], calm: [0.4, 0.4, 0.4, 0.4], flat: [0.2, -0.2, 0.2, -0.2], lose: [-1, -1, -1, -1] };
const history: BtTrade[] = [];
for (const [s, rs] of Object.entries(pat)) for (let d = 0; d < 20; d++) rs.forEach((r, k) => history.push(tr(s, T0 + d * DAY + k * 5 * H + H, r)));

function memKv() {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
}
/** Flat candles on the tf grid from `from`. */
const flatBars = (from: number, n: number, tf: number) => Array.from({ length: n }, (_, i) => ({ t: Math.ceil(from / tf) * tf + i * tf, o: 100, h: 100.2, l: 99.8, c: 100 }));
const histCollect =
  (filter: (t: BtTrade, to: number) => boolean = () => true): AtDeps['collect'] =>
  async (_s, _f, to): Promise<AtCollected> => ({ trades: history.filter((t) => t.tFill < to && filter(t, to)), signals: [], states: {}, bars: new Map(), primaries: Object.keys(pat), secondaries: [], markets: 1, notes: [] });

function rig(o: { now: number; collect?: AtDeps['collect']; live?: AtLive; settings?: object }) {
  const kv = memKv();
  const clock = { now: o.now };
  const calls: Array<{ from: number; to: number; only?: string[] }> = [];
  const inner = o.collect ?? histCollect();
  const at = new AutoTrader({
    now: () => clock.now,
    get: kv.get,
    set: kv.set,
    collect: (s, f, t, only, sig) => {
      calls.push({ from: f, to: t, only });
      return inner(s, f, t, only, sig);
    },
    live: o.live,
  });
  at.start({ lookbackDays: 5, minTrades: 6, maxOpen: 3, balance: 10_000, sizing: 'fixed', risk: 100, ...(o.settings ?? {}) }, true);
  return { at, clock, kv, calls };
}

describe('Auto-trade scheduler: 24 h cadence on UTC days', () => {
  it('the next run is the next 00:00 UTC, strictly after now', () => {
    expect(nextRunAt(T0)).toBe(T0 + DAY);
    expect(nextRunAt(T0 + DAY - 1)).toBe(T0 + DAY);
    expect(nextRunAt(T0 + 13 * H)).toBe(T0 + DAY);
    expect(dayOf(T0 + DAY - 1)).toBe(T0);
    expect(dayOf(T0 + DAY)).toBe(T0 + DAY);
  });
  it('a run is due once per UTC day, at the boundary', () => {
    expect(runDue(0, T0 + 5 * H)).toBe(T0);
    expect(runDue(T0, T0 + DAY - 1)).toBeUndefined();
    expect(runDue(T0, T0 + DAY)).toBe(T0 + DAY);
  });
  it('days missed while asleep are listed, today is not', () => {
    expect(missedDays(T0, T0 + DAY + 3 * H)).toEqual([]);
    expect(missedDays(T0, T0 + 3 * DAY + 3 * H)).toEqual([T0 + DAY, T0 + 2 * DAY]);
    expect(missedDays(0, T0)).toEqual([]);
  });
  it('bar polls wait for the bar to close plus a few seconds', () => {
    const tf = 15 * M;
    expect(nextPollAt(T0 + 7 * M, tf)).toBe(T0 + 15 * M + 5000);
    expect(nextPollAt(T0 + 15 * M + 5000, tf)).toBe(T0 + 30 * M + 5000);
  });

  it('re-optimises at 00:00, not again that day, and after sleep runs once for today with the missed days recorded', async () => {
    const { at, clock, calls } = rig({ now: T0 + 10 * DAY + 2 * M });
    const runs = () => calls.filter((c) => !c.only).length;
    await at.tick();
    expect(at.st.lastRunDay).toBe(T0 + 10 * DAY);
    expect(at.st.picks.at(-1)?.kind).toBe('scheduled');
    expect(runs()).toBe(1);
    // Same day: only bar polls, no re-optimisation.
    clock.now = T0 + 10 * DAY + 23 * H;
    await at.tick();
    expect(runs()).toBe(1);
    // Next day at 00:00:30: a new pick.
    clock.now = T0 + 11 * DAY + 30_000;
    await at.tick();
    expect(runs()).toBe(2);
    expect(at.st.lastRunDay).toBe(T0 + 11 * DAY);
    // Asleep for 3 days, wakes at 09:00: one late run for today, two missed days, nothing back-filled.
    clock.now = T0 + 14 * DAY + 9 * H;
    await at.tick();
    expect(runs()).toBe(3);
    const last = at.st.picks.slice(-3);
    expect(last.map((p) => p.kind)).toEqual(['missed', 'missed', 'late']);
    expect(last.map((p) => p.day)).toEqual([T0 + 12 * DAY, T0 + 13 * DAY, T0 + 14 * DAY]);
    expect(at.st.closed).toHaveLength(0);
  });

  it('a failed run goes flat and retries 15 minutes later', async () => {
    let fail = true;
    const ok = histCollect();
    const { at, clock } = rig({
      now: T0 + 10 * DAY + M,
      collect: (s, f, t, only, sig) => (fail ? Promise.reject(new Error('network down')) : ok(s, f, t, only, sig)),
    });
    await at.tick();
    expect(at.st.picks.at(-1)?.kind).toBe('error');
    expect(at.st.pick).toBeUndefined();
    expect(at.st.lastRunDay).toBe(0);
    fail = false;
    clock.now += 5 * M;
    await at.tick();
    expect(at.st.picks).toHaveLength(1);
    clock.now += 11 * M;
    await at.tick();
    expect(at.st.pick?.cand?.primary).toBe('steady');
  });
});

describe('Auto-trade pick = the Auto-pilot simulation pick', () => {
  const inp: OptInput = { trades: history, primaries: Object.keys(pat), secondaries: [], from: T0, to: T0 + 20 * DAY, windowMs: 4 * H };
  it('autoPilotPick reproduces every simulated day', () => {
    const sim = autoPilot(inp, { lookbackDays: 5, testDays: 10, minTrades: 6 });
    const g = autoPilotPoolSteps(inp);
    let x = g.next();
    while (!x.done) x = g.next();
    for (const d of sim.days) expect(autoPilotPick(x.value, d.day, { lookbackDays: 5, minTrades: 6 }).cand?.key).toBe(d.cand?.key);
  });
  it('the engine picks what the simulation picked for the same day', async () => {
    const sim = autoPilot(inp, { lookbackDays: 5, testDays: 10, minTrades: 6 });
    for (const d of [sim.days[0], sim.days[5], sim.days[9]]) {
      const { at } = rig({ now: d.day + M });
      await at.reoptimize(d.day, 'manual');
      expect(at.st.pick?.cand?.key).toBe(d.cand?.key);
      expect(at.st.pick?.isSumR).toBeCloseTo(d.isSumR, 9);
      expect(at.st.pick?.isMaxDdR).toBeCloseTo(d.isMaxDdR, 9);
    }
  });
  it('with rank and stickiness the engine, re-picking day by day, follows the simulation', async () => {
    const rule = { lookbackDays: 5, testDays: 10, minTrades: 6, rank: 'netDd' as const, stick: 0.25, ddShare: 0.5 };
    const sim = autoPilot(inp, rule);
    const { at, clock } = rig({ now: sim.days[0].day + M, settings: rule });
    for (const d of sim.days) {
      clock.now = d.day + M;
      await at.tick();
      expect(at.st.pick?.cand?.key).toBe(d.cand?.key);
    }
  });
  it('a trade still open at the re-optimisation does not count in the look-back', () => {
    const day = T0 + 10 * DAY;
    const ts = Array.from({ length: 6 }, (_, i) => tr('a', day - 6 * H + i * H, 1, { tExit: day - 6 * H + i * H + 30 * M }));
    // The last one exits after 00:00: its result is not known yet.
    ts[5] = { ...ts[5], tExit: day + H, r: 40 };
    const g = autoPilotPoolSteps({ trades: ts, primaries: ['a'], secondaries: [], from: day - 5 * DAY, to: day, windowMs: H });
    let x = g.next();
    while (!x.done) x = g.next();
    const p = autoPilotPick(x.value, day, { lookbackDays: 5, minTrades: 5 });
    expect(p.isN).toBe(5);
    expect(p.isSumR).toBe(5);
  });
});

describe('Auto-trade paper fills', () => {
  it('fills at the live price with the strategy stop / target; stop first when one bar hits both; a gap fills at the open', () => {
    const st = newState({ sizing: 'fixed', risk: 100, balance: 1000 });
    const p = paperOpen(st, tr('a', T0, 0), 'deriv', 100.5, T0 + 1, 'k');
    if (typeof p === 'string') throw new Error(p);
    expect(p.entry).toBe(100.5);
    expect(p.riskUsd).toBe(100);
    // The fill bar itself is not re-checked; the next bar touches both → stop.
    paperMark(st, 'Deriv', 'X', [{ t: T0, o: 100, h: 103, l: 98, c: 100 }, { t: T0 + 15 * M, o: 100.5, h: 102.5, l: 98.9, c: 101 }], T0 + 20 * M);
    expect(st.closed[0].why).toBe('stop');
    expect(st.closed[0].exit).toBe(99);
    expect(st.closed[0].r).toBeCloseTo(-1, 9);
    expect(st.balance).toBeCloseTo(900, 9);
    // Gap through the stop: filled at the open, worse than −1R.
    paperOpen(st, tr('a', T0 + DAY, 0), 'deriv', 100.5, T0 + DAY, 'k');
    paperMark(st, 'Deriv', 'X', [{ t: T0 + DAY + 15 * M, o: 98, h: 98.5, l: 97.5, c: 98 }], T0 + DAY + 20 * M);
    expect(st.closed[1].why).toBe('stop (gap)');
    expect(st.closed[1].r).toBeCloseTo(-2.5 / 1.5, 9);
    // Target only when a bar trades to it; open P&L marks the last close.
    paperOpen(st, tr('a', T0 + 2 * DAY, 0), 'deriv', 100, T0 + 2 * DAY, 'k');
    paperMark(st, 'Deriv', 'X', [{ t: T0 + 2 * DAY + 15 * M, o: 100, h: 101, l: 99.5, c: 100.5 }], T0);
    expect(st.positions).toHaveLength(1);
    expect(equityNow(st) - st.balance).toBeCloseTo(50, 9);
    paperMark(st, 'Deriv', 'X', [{ t: T0 + 2 * DAY + 30 * M, o: 100.5, h: 102.1, l: 100.2, c: 102 }], T0);
    expect(st.closed[2].why).toBe('target');
    expect(st.closed[2].r).toBeCloseTo(2, 9);
  });
  it('refuses entries already through the stop or target, duplicates and a cap breach; costs come off each close', () => {
    const st = newState({ sizing: 'percent', risk: 1, balance: 10_000, maxOpen: 1, cost: 5 });
    expect(paperOpen(st, tr('a', T0, 0), 'deriv', 98.9, T0, 'k')).toMatch(/stop/);
    expect(paperOpen(st, tr('a', T0, 0), 'deriv', 102, T0, 'k')).toMatch(/target/);
    const p = paperOpen(st, tr('a', T0, 0), 'deriv', 100, T0, 'k');
    if (typeof p === 'string') throw new Error(p);
    expect(paperOpen(st, tr('a', T0, 0), 'deriv', 100, T0, 'k')).toMatch(/max open|already/);
    expect(paperOpen(st, tr('a', T0 + H, 0, { symbol: 'Y' }), 'deriv', 100, T0, 'k')).toMatch(/max open/);
    expect(p.riskUsd).toBe(100);
    paperClose(st, p, 101, T0 + H, 'x');
    expect(st.balance).toBeCloseTo(10_000 + 100 - 5, 9);
  });
  it('only entries on the latest closed bar count, and a market seen for the first time back-fills nothing', () => {
    const latest = new Map([['Deriv|X', T0 + 10 * 15 * M]]);
    const ts = [tr('a', T0 + 9 * 15 * M, 0), tr('a', T0 + 10 * 15 * M, 0), tr('a', T0 + 10 * 15 * M, 0, { pending: true })];
    expect(freshEntries(ts, {}, latest)).toHaveLength(0);
    expect(freshEntries(ts, { 'Deriv|X': T0 + 9 * 15 * M }, latest).map((t) => t.tFill)).toEqual([T0 + 10 * 15 * M]);
    expect(freshEntries(ts, { 'Deriv|X': T0 + 10 * 15 * M }, latest)).toHaveLength(0);
  });

  it('the engine opens on a new entry of the pick, mirrors the engine exit, and ignores other strategies', async () => {
    const tf = 15 * M;
    const day = T0 + 10 * DAY;
    let now = day + 2 * M;
    let extra: BtTrade[] = [];
    const collect: AtDeps['collect'] = async (_s, from, to, only): Promise<AtCollected> => ({
      trades: [...(only ? [] : history.filter((t) => t.tFill < to)), ...extra],
      signals: [],
      states: {},
      bars: new Map([['Deriv|X', { kind: 'deriv', bars: flatBars(from, Math.floor((to - from) / tf), tf).filter((x) => x.t + tf <= now) }]]),
      primaries: Object.keys(pat),
      secondaries: [],
      markets: 1,
      notes: [],
    });
    const kv = memKv();
    const at = new AutoTrader({ now: () => now, get: kv.get, set: kv.set, collect });
    at.start({ lookbackDays: 5, minTrades: 6, sizing: 'fixed', risk: 100, tf, maxOpen: 3 }, true);
    await at.tick();
    expect(at.st.pick?.cand?.primary).toBe('steady');
    // First poll: records the latest bar, takes nothing.
    now = day + 30 * M + 6000;
    await at.tick();
    expect(at.st.positions).toHaveLength(0);
    // A new 'steady' entry on the bar that just closed (and a 'big' one, not the pick).
    now = day + 45 * M + 6000;
    const fillT = day + 30 * M;
    extra = [tr('steady', fillT, 0, { open: true, tExit: fillT, tp: 103 }), tr('big', fillT, 0, { open: true })];
    await at.poll();
    expect(at.st.positions).toHaveLength(1);
    expect(at.st.positions[0].cand.startsWith('steady|')).toBe(true);
    // The same entry on the next poll is not taken again.
    now = day + 60 * M + 6000;
    await at.poll();
    expect(at.st.positions).toHaveLength(1);
    // The engine closes it (time stop): the paper position closes too.
    extra = [{ ...extra[0], open: false, how: 'time stop', tExit: day + 45 * M }];
    now = day + 75 * M + 6000;
    await at.poll();
    expect(at.st.positions).toHaveLength(0);
    expect(at.st.closed[0].why).toMatch(/strategy exit \(time stop\)/);
  });
});

describe('Auto-trade risk controls', () => {
  it('daily loss stop flattens, halts until the next UTC day, then lifts', () => {
    const st = newState({ sizing: 'fixed', risk: 400, balance: 10_000, dailyLossPct: 3, maxDdPct: 50 });
    checkRisk(st, T0 + H);
    const p = paperOpen(st, tr('a', T0, 0), 'deriv', 100, T0 + H, 'k');
    if (typeof p === 'string') throw new Error(p);
    p.last = 99.2; // −0.8R × $400 = −$320 (−3.2 %)
    expect(checkRisk(st, T0 + 2 * H)).toMatch(/daily loss/);
    expect(st.positions).toHaveLength(0);
    expect(st.halted?.until).toBe(T0 + DAY);
    expect(paperOpen(st, tr('a', T0 + 3 * H, 0), 'deriv', 100, T0 + 3 * H, 'k')).toMatch(/halted/);
    checkRisk(st, T0 + DAY + 1);
    expect(st.halted).toBeUndefined();
    expect(st.dayStart.day).toBe(T0 + DAY);
  });
  it('max drawdown stop halts until resumed, measured from the peak equity', () => {
    const { at } = rig({ now: T0 + H, settings: { dailyLossPct: 0, maxDdPct: 5, risk: 300 } });
    const st = at.st;
    st.balance = 11_000;
    checkRisk(st, T0 + H);
    expect(st.peak).toBe(11_000);
    const p = paperOpen(st, tr('a', T0, 0), 'deriv', 100, T0 + H, 'k');
    if (typeof p === 'string') throw new Error(p);
    p.last = 98; // −2R × $300 = −$600 → 5.45 % below the peak
    expect(checkRisk(st, T0 + 2 * H)).toMatch(/max drawdown/);
    expect(st.halted?.until).toBeUndefined();
    checkRisk(st, T0 + 3 * DAY);
    expect(st.halted).toBeDefined();
    at.resume();
    expect(st.halted).toBeUndefined();
    expect(st.peak).toBeCloseTo(10_400, 9);
  });
  it('kill switch flattens paper and live, disarms and halts', () => {
    const sent: string[] = [];
    const live: AtLive = { enter: () => undefined, flatten: (_k, s) => void sent.push(`flat ${s}`), kill: (w) => void sent.push(`kill ${w}`), status: () => 'test' };
    const { at } = rig({ now: T0 + H, live });
    expect(at.arm(true)).toBeUndefined();
    paperOpen(at.st, tr('a', T0, 0), 'deriv', 100, T0 + H, 'k');
    at.kill();
    expect(at.st.positions).toHaveLength(0);
    expect(at.armed).toBe(false);
    expect(at.st.halted?.reason).toBe('kill switch');
    expect(sent).toContain('kill auto-trade kill switch');
    expect(at.arm(true)).toMatch(/halted/);
  });
  it('flat on pick change closes positions when the daily pick changes, keeps them when it does not', async () => {
    const day = T0 + 10 * DAY;
    const { at, clock } = rig({ now: day + M });
    await at.reoptimize(day, 'scheduled');
    paperOpen(at.st, tr('steady', day + H, 0), 'deriv', 100, day + H, at.st.pick!.cand!.key);
    clock.now = day + DAY + M;
    await at.reoptimize(day + DAY, 'scheduled');
    expect(at.st.pick?.cand?.primary).toBe('steady');
    expect(at.st.positions).toHaveLength(1);
    // A different pick the next day: only 'calm' left in the data.
    const { at: at2, clock: c2 } = rig({ now: day + M, collect: histCollect((t, to) => to < day + DAY || t.strategy === 'calm') });
    await at2.reoptimize(day, 'scheduled');
    paperOpen(at2.st, tr('steady', day + H, 0), 'deriv', 100, day + H, at2.st.pick!.cand!.key);
    c2.now = day + DAY + M;
    await at2.reoptimize(day + DAY, 'scheduled');
    expect(at2.st.pick?.cand?.primary).toBe('calm');
    expect(at2.st.positions).toHaveLength(0);
    expect(at2.st.closed[0].why).toBe('pick changed');
  });
});

describe('Auto-trade re-pick interval', () => {
  it('holdDays 30 keeps the pick on scheduled days inside the hold; a manual run re-picks', async () => {
    const day = T0 + 10 * DAY;
    const { at, clock } = rig({ now: day + M });
    at.st.settings = { ...at.st.settings, holdDays: 30 };
    await at.reoptimize(day, 'scheduled');
    const first = at.st.pick?.cand?.key;
    expect(first).toBeTruthy();
    clock.now = day + DAY + M;
    await at.reoptimize(day + DAY, 'scheduled');
    expect(at.st.pick?.cand?.key).toBe(first);
    expect(at.st.pick?.heldFrom).toBe(day);
    expect(at.st.pick?.note).toMatch(/held/);
    clock.now = day + 2 * DAY + M;
    await at.reoptimize(day + 2 * DAY, 'manual');
    expect(at.st.pick?.heldFrom).toBeUndefined();
  });
});

describe('Auto-trade live routing', () => {
  it('sends to the live adapter only when armed; a refusal keeps the trade paper', async () => {
    const tf = 15 * M;
    const day = T0 + 10 * DAY;
    let now = day + 2 * M;
    let extra: BtTrade[] = [];
    const orders: AtOrder[] = [];
    let refuse: string | undefined = "live routes only the chart's market";
    const live: AtLive = { enter: (o) => (orders.push(o), refuse), flatten: () => undefined, kill: () => undefined, status: () => 'test' };
    const collect: AtDeps['collect'] = async (_s, from, to, only) => ({
      trades: [...(only ? [] : history.filter((t) => t.tFill < to)), ...extra],
      signals: [],
      states: {},
      bars: new Map([['Deriv|X', { kind: 'deriv', bars: flatBars(from, Math.floor((to - from) / tf), tf).filter((x) => x.t + tf <= now) }]]),
      primaries: Object.keys(pat),
      secondaries: [],
      markets: 1,
      notes: [],
    });
    const kv = memKv();
    const at = new AutoTrader({ now: () => now, get: kv.get, set: kv.set, collect, live });
    at.start({ lookbackDays: 5, minTrades: 6, sizing: 'fixed', risk: 100, tf, maxOpen: 5 }, true);
    await at.tick();
    now = day + 30 * M + 6000;
    await at.poll();
    // Not armed: paper only, nothing sent.
    now = day + 45 * M + 6000;
    extra = [tr('steady', day + 30 * M, 0, { open: true })];
    await at.poll();
    expect(orders).toHaveLength(0);
    expect(at.st.positions[0].live).toBeUndefined();
    // Armed, refused: stays paper with the reason.
    at.arm(true);
    now = day + 60 * M + 6000;
    extra = [tr('steady', day + 45 * M, 0, { open: true, dir: -1, sl: 101, tp: 98 })];
    await at.poll();
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ side: 'short', stop: 101, target: 98, riskUsd: 100 });
    expect(at.st.positions.at(-1)?.live).toBe(false);
    expect(at.st.positions.at(-1)?.liveNote).toMatch(/chart/);
    // Armed, accepted.
    refuse = undefined;
    now = day + 75 * M + 6000;
    extra = [tr('steady', day + 60 * M, 0, { open: true })];
    await at.poll();
    expect(at.st.positions.at(-1)?.live).toBe(true);
  });
  it('the live arm is never persisted', () => {
    const { at, kv } = rig({ now: T0, live: { enter: () => undefined, flatten: () => undefined, kill: () => undefined, status: () => '' } });
    at.arm(true);
    const again = new AutoTrader({ now: () => T0, get: kv.get, set: kv.set, collect: () => Promise.reject(new Error('x')) });
    expect(again.armed).toBe(false);
    expect(again.st.enabled).toBe(true);
  });
});
