import { describe, expect, it } from 'vitest';
import { atrOf, vestTicket, vestHedgePlan, VEST_HEDGE_CLAUSE, newVestAcct, parseNewsTimes, rollDay, VEST_PASS_KEY, vestDayKey, vestGuard, vestPassOdds, vestPlan, vestRules, vestSimBlock, vestTwinPlan, type VestAcct } from '../src/exec/vestPass';

const NOW = Date.UTC(2026, 11, 21, 15, 0); // 10:00 New York
const acct = (o: Partial<VestAcct> = {}): VestAcct => ({ ...newVestAcct('a', 'A', NOW), ...o });
const plan = (a: VestAcct, o: Partial<Parameters<typeof vestPlan>[0]> = {}) =>
  vestPlan({ acct: a, price: 4000, atr: 4, stopAtr: 1.5, rr: 2, divisor: 5, step: 0.001, maxLev: 25, feePct: 0, side: 'long', now: NOW, ...o });

describe('Vest Pass rules', () => {
  it('models the $1K 1-Step 5% / 6% account from the Vest builder', () => {
    const r = vestRules(acct());
    expect(r.target).toBe(50);
    expect(r.maxDD).toBe(60);
    expect(r.floor).toBe(940);
    expect(r.goal).toBe(1050);
    const inst = vestRules(acct({ type: 'instant', ddPct: 2 }));
    expect(inst.floor).toBe(980);
    expect(inst.goal).toBe(Infinity);
  });

  it('rolls the Vest day at 6 PM New York', () => {
    const before = Date.UTC(2026, 11, 21, 22, 59); // 17:59 NY
    const after = Date.UTC(2026, 11, 21, 23, 1); // 18:01 NY
    expect(vestDayKey(before)).toBe('2026-12-21');
    expect(vestDayKey(after)).toBe('2026-12-22');
    const a = acct({ balance: 1020, dayStart: 1000, dayKey: '2026-12-21' });
    expect(rollDay(a, after).dayStart).toBe(1020);
    expect(rollDay(a, before).dayStart).toBe(1000);
  });

  it('atr is the mean true range', () => {
    const bars = [{ h: 10, l: 9, c: 9.5 }, { h: 11, l: 10, c: 10.5 }, { h: 10.6, l: 10.4, c: 10.5 }];
    expect(atrOf(bars, 14)).toBeCloseTo((1.5 + 0.2) / 2);
  });
});

describe('vestPlan', () => {
  it('sizes risk from the room ÷ N, capped by what the target needs', () => {
    const p = plan(acct());
    // room 60 ÷ 5 = 12; the target needs 50 / 2 × 1.05 = 26.25 → 12.
    expect(p.risk).toBeCloseTo(12);
    expect(p.stopDist).toBeCloseTo(6);
    expect(p.qty).toBeCloseTo(2);
    expect(p.lossAtStop).toBeCloseTo(12);
    expect(p.winAtTarget).toBeCloseTo(24);
    expect(p.winsToTarget).toBe(3);
    expect(p.stop).toBeCloseTo(3994);
    expect(p.target).toBeCloseTo(4012);
    // Room 60 with 2 units long → the floor is touched 30 lower.
    expect(p.breachPrice).toBeCloseTo(3970);
    expect(p.lossesToFail).toBeGreaterThan(5);
    expect(p.error).toBeUndefined();
  });

  it('marks an open position on the live price (Vest checks equity) and caps leverage', () => {
    const p = plan(acct({ pos: { side: 'short', qty: 1, entry: 3990 } }));
    expect(p.equity).toBeCloseTo(990);
    expect(p.room).toBeCloseTo(50);
    const capped = plan(acct(), { maxLev: 1, atr: 0.01 });
    expect(capped.levCapped).toBe(true);
    expect(capped.notional).toBeLessThanOrEqual(1000 + 1e-9);
  });

  it('uses the soft daily limit and reports breached / passed / too-big steps', () => {
    const p = plan(acct({ softDailyPct: 2, balance: 990, dayStart: 1000, dayKey: vestDayKey(NOW) }));
    // daily room = 20 − 10 = 10 → ÷ 2 = 5 (below 50 ÷ 5 = 10).
    expect(p.risk).toBeCloseTo(5);
    expect(plan(acct({ balance: 940 })).error).toMatch(/breached/);
    expect(plan(acct({ balance: 1050 })).error).toMatch(/Target reached/);
    expect(plan(acct(), { step: 10 }).error).toMatch(/One step/);
    expect(plan(acct(), { price: NaN }).error).toMatch(/price/);
  });
});

describe('vestPassOdds', () => {
  it('a winning edge passes more than it fails; a losing one does not', () => {
    const good = vestPassOdds({ acct: acct(), rs: [], winRate: 0.55, rr: 2, divisor: 5 });
    expect(good.source).toBe('model');
    expect(good.pass).toBeGreaterThan(good.fail);
    expect(good.pass + good.fail + good.unfinished).toBeCloseTo(1);
    const bad = vestPassOdds({ acct: acct(), rs: [], winRate: 0.25, rr: 2, divisor: 5 });
    expect(bad.expectancyR).toBeLessThan(0);
    expect(bad.pass).toBeLessThan(good.pass);
  });

  it('uses Sim trade R results once there are 10 or more', () => {
    const rs = [2, -1, 2, -1, 2, -1, 2, -1, 2, -1];
    const o = vestPassOdds({ acct: acct(), rs, winRate: 0, rr: 2, divisor: 5 });
    expect(o.source).toBe('sim');
    expect(o.n).toBe(10);
    expect(o.expectancyR).toBeCloseTo(0.5);
    expect(o.pass).toBeGreaterThan(0.5);
  });
});

describe('vestGuard', () => {
  const g = (a: VestAcct, o: Partial<Parameters<typeof vestGuard>[0]> = {}) => vestGuard({ acct: a, price: 4000, newRisk: 0, news: [], newsMin: 15, newsBlock: false, now: NOW, ...o });

  it('levels by the room left and blocks a trade that would breach', () => {
    expect(g(acct()).level).toBe('good');
    expect(g(acct({ balance: 965 })).level).toBe('watch');
    expect(g(acct({ balance: 950 })).level).toBe('danger');
    const br = g(acct({ balance: 940 }));
    expect(br.level).toBe('breached');
    expect(br.block).toBe(true);
    expect(g(acct({ balance: 950 }), { newRisk: 10 }).block).toBe(true);
    // Open position marked to market: long 1 @ 4050 at 4000 = −50 → equity 950.
    expect(g(acct({ pos: { side: 'long', qty: 1, entry: 4050 } })).equity).toBeCloseTo(950);
  });

  it('locks on target, soft daily loss and the day goal; news warns or blocks', () => {
    expect(g(acct({ balance: 1050 })).level).toBe('passed');
    const day = vestDayKey(NOW);
    const lossDay = g(acct({ balance: 975, dayStart: 1000, dayKey: day, softDailyPct: 2 }));
    expect(lossDay.level).toBe('locked');
    expect(lossDay.block).toBe(true);
    expect(g(acct({ balance: 1030, dayStart: 1000, dayKey: day, dayGoalPct: 2 })).level).toBe('locked');
    const news = [NOW + 5 * 60_000];
    const warn = g(acct(), { news });
    expect(warn.block).toBe(false);
    expect(warn.messages.join(' ')).toMatch(/News in 5 min/);
    expect(g(acct(), { news, newsBlock: true }).block).toBe(true);
  });

  it('reads news times as New York clock times', () => {
    const ts = parseNewsTimes('08:30, bad, 25:00', NOW);
    expect(ts).toHaveLength(1);
    expect(ts[0]).toBe(Date.UTC(2026, 11, 21, 13, 30)); // EST = UTC−5
  });
});

describe('vestTwinPlan', () => {
  const common = { divisor: 5, step: 0.001, maxLev: 25, feePct: 0 };
  const guard = { news: [], newsMin: 0, newsBlock: false, now: NOW };
  it('gives every account the same side, each sized to its own room', () => {
    const rows = vestTwinPlan([acct(), acct({ id: 'b', name: 'B', balance: 970 })], { side: 'short', price: 4000, atr: 4, stopAtr: 1.5, rr: 2 }, common, guard);
    expect(rows.map((r) => r.side)).toEqual(['short', 'short']);
    expect(rows[0].qty).toBeGreaterThan(rows[1].qty);
    expect(rows[1].lossAtStop).toBeCloseTo(6);
    const blocked = vestTwinPlan([acct({ balance: 940 })], { side: 'long', price: 4000, atr: 4, stopAtr: 1.5, rr: 2 }, common, guard);
    expect(blocked[0].blocked).toBe(true);
    expect(blocked[0].qty).toBe(0);
  });
});

describe('Sim trades link', () => {
  it('blocks new sims only when linked and the selected account is locked', () => {
    const locked = { linkSim: true, active: 'a', lastPrice: 4000, accts: [acct({ balance: 940 })] };
    expect(VEST_PASS_KEY).toBe('trademax.vestPass.v1');
    expect(vestSimBlock(JSON.stringify(locked), NOW)).toMatch(/Vest Pass guard/);
    expect(vestSimBlock(JSON.stringify({ ...locked, linkSim: false }), NOW)).toBeUndefined();
    expect(vestSimBlock(JSON.stringify({ ...locked, accts: [acct()] }), NOW)).toBeUndefined();
    expect(vestSimBlock('not json', NOW)).toBeUndefined();
    expect(vestSimBlock(null, NOW)).toBeUndefined();
  });
});

describe('vestHedgePlan (the video: two evals, long + short, TP = the other\'s stop)', () => {
  const A = () => acct({ id: 'a', name: 'A' });
  const B = () => acct({ id: 'b', name: 'B' });
  const base = { price: 100_000, leverage: 1, step: 0.0001, maxLev: 50, feePct: 0, buffer: 3 };

  it('$1K 5% target / 6% drawdown at 1×: a 5% move passes one; the other keeps $10 above its floor', () => {
    const h = vestHedgePlan({ long: A(), short: B(), ...base });
    expect(h.ok).toBe(true);
    expect(h.qty).toBeCloseTo(0.01);
    expect(h.longTp).toBeCloseTo(105_000);
    expect(h.shortSl).toBe(h.longTp);
    expect(h.shortTp).toBeCloseTo(95_000);
    expect(h.longSl).toBe(h.shortTp);
    expect(h.up.winnerPasses).toBe(true);
    expect(h.up.winnerEnd).toBeCloseTo(1050);
    expect(h.up.loserEnd).toBeCloseTo(950);
    expect(h.up.loserRoom).toBeCloseTo(10);
    expect(h.down.winner).toBe('B');
    expect(h.warnings.join(' ')).toMatch(/self-matching/);
    expect(VEST_HEDGE_CLAUSE).toMatch(/without more, is not a Prohibited Use/);
  });

  it('fees push the take-profit out and eat the loser\'s room', () => {
    const h = vestHedgePlan({ long: A(), short: B(), ...base, feePct: 0.05 });
    expect(h.longTp).toBeGreaterThan(105_000);
    expect(h.up.winnerEnd).toBeGreaterThanOrEqual(1050 - 1e-6);
    expect(h.up.loserRoom).toBeLessThan(10);
    expect(h.fees).toBeGreaterThan(0);
  });

  it('refuses a pair whose loser breaches first (10% target vs 6% drawdown)', () => {
    const h = vestHedgePlan({ long: acct({ id: 'a', name: 'A', targetPct: 10 }), short: acct({ id: 'b', name: 'B', targetPct: 10 }), ...base });
    expect(h.ok).toBe(false);
    expect(h.errors.join(' ')).toMatch(/hits its floor .* before/);
  });

  it('refuses funded / Instant accounts, the same account twice and open positions', () => {
    expect(vestHedgePlan({ long: acct({ id: 'a', name: 'A', funded: true }), short: B(), ...base }).errors.join(' ')).toMatch(/funded/);
    expect(vestHedgePlan({ long: A(), short: acct({ id: 'b', name: 'B', type: 'instant', ddPct: 2 }), ...base }).errors.join(' ')).toMatch(/Instant/);
    expect(vestHedgePlan({ long: A(), short: A(), ...base }).errors.join(' ')).toMatch(/two different/);
    expect(vestHedgePlan({ long: acct({ id: 'a', name: 'A', pos: { side: 'long', qty: 0.01, entry: 1 } }), short: B(), ...base }).errors.join(' ')).toMatch(/open position/);
    expect(vestHedgePlan({ long: A(), short: B(), ...base, price: NaN }).ok).toBe(false);
  });

  it('higher leverage = a smaller move to the target; capped at Vest\'s limit', () => {
    const h5 = vestHedgePlan({ long: A(), short: B(), ...base, leverage: 5 });
    expect(h5.up.movePct).toBeCloseTo(0.01);
    const capped = vestHedgePlan({ long: A(), short: B(), ...base, leverage: 200 });
    expect(capped.warnings.join(' ')).toMatch(/cap/);
    expect(capped.notional).toBeCloseTo(50_000);
  });
});

describe('vestTicket (Vest Market order form values)', () => {
  it('hedge leg at 1×: amount, slider, TP / SL in price, $ and %, fee, liq', () => {
    const t = vestTicket({ side: 'long', qty: 0.01, price: 100_000, equity: 1000, tp: 105_000, sl: 95_000, maxLev: 50, mmPct: 1, feePct: 0.01 });
    expect(t.leverage).toBe(1);
    expect(t.amountUsd).toBeCloseTo(1000);
    expect(t.tradingPower).toBeCloseTo(1000);
    expect(t.pctOfPower).toBeCloseTo(1);
    expect(t.tp.pct).toBeCloseTo(0.05);
    expect(t.tp.usd).toBeCloseTo(50 - 0.105);
    expect(t.sl.usd).toBeCloseTo(-50 - 0.095);
    expect(t.fee).toBeCloseTo(0.1);
    // 1× long on cross margin: the liquidation price works out at 0 → no liquidation (Vest shows N/A).
    expect(t.liq).toBeNaN();
    expect(t.overCap).toBe(false);
  });

  it('a gold short above 1×: leverage rounds up, the cap is honoured, liq above entry', () => {
    const t = vestTicket({ side: 'short', qty: 2.762, price: 3657.9, equity: 1000, tp: 3649.2, sl: 3662.24, maxLev: 25, mmPct: 2, feePct: 0.01 });
    expect(t.leverage).toBe(11);
    expect(t.pctOfPower).toBeCloseTo(t.amountUsd / 11_000);
    expect(t.tp.usd).toBeGreaterThan(0);
    expect(t.sl.usd).toBeLessThan(0);
    expect(t.liq).toBeGreaterThan(3657.9);
    const set = vestTicket({ side: 'short', qty: 2.762, price: 3657.9, equity: 1000, tp: 3649.2, sl: 3662.24, maxLev: 25, mmPct: 2, feePct: 0.01, leverage: 25 });
    expect(set.leverage).toBe(25);
    expect(set.pctOfPower).toBeCloseTo(set.amountUsd / 25_000);
    const over = vestTicket({ side: 'long', qty: 10, price: 3657.9, equity: 1000, tp: 1, sl: 1, maxLev: 25, mmPct: 2, feePct: 0 });
    expect(over.overCap).toBe(true);
    expect(over.leverage).toBe(25);
  });
});
