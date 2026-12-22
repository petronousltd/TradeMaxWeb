import { describe, expect, it } from 'vitest';
import { hedgePlan, markPair, recoveryOdds, safeLots, type BrokerSpec, type HedgeAcct } from '../src/exec/brokerHedge';
import { parseMt5Spec } from '../src/feeds/mt5Data';
import { brokerOfMt5 } from '../src/feeds/brokerQuotes';

const spec = (o: Partial<BrokerSpec> = {}): BrokerSpec => ({
  broker: 'exness', symbol: 'XAUUSDm', bid: 2000, ask: 2000.2, ts: 0, source: 'manual', vpp: 100, contractSize: 100, volMin: 0.01, volStep: 0.01,
  comm: 0, swapLong: -5, swapShort: 1, marginPerLot: 0, leverage: 100, soPct: 50, currency: 'USD', notes: [], ...o,
});
const acct = (id: string, balance = 100, broker: HedgeAcct['broker'] = 'exness'): HedgeAcct => ({ id, name: id, broker, balance });

describe('broker hedge', () => {
  it('the pair nets exactly −costs at any price on one broker', () => {
    const s = spec({ comm: 3.5 });
    const p = hedgePlan({ long: { acct: acct('a', 1000), spec: s }, short: { acct: acct('b', 1000), spec: s }, lots: 0.1, nights: 2, surviveMovePct: 1 });
    expect(p.spreadCost).toBeCloseTo(0.1 * 2 * 0.2 * 100);
    expect(p.commission).toBeCloseTo(0.1 * 2 * 2 * 3.5);
    expect(p.swap).toBeCloseTo(0.1 * 2 * (-5 + 1));
    expect(p.net).toBeLessThan(0);
    for (const mv of [-50, -3, 0, 7, 40]) {
      const q = { bid: s.bid + mv, ask: s.ask + mv };
      expect(markPair(p, q, q).net).toBeCloseTo(-p.spreadCost - p.commission, 6);
    }
  });

  it('stop-out price follows equity = stop-out % × margin', () => {
    const s = spec();
    const p = hedgePlan({ long: { acct: acct('a'), spec: s }, short: { acct: acct('b'), spec: s }, lots: 0.01, nights: 0, surviveMovePct: 1 });
    const [lg] = p.legs;
    const margin = (0.01 * 2000.1 * 100) / 100;
    expect(lg.margin).toBeCloseTo(margin);
    expect(lg.equity0 - 0.01 * 100 * lg.stopMove).toBeCloseTo(0.5 * margin);
    expect(lg.stopPrice).toBeCloseTo(s.bid - lg.stopMove);
  });

  it('safe size survives the move and the next lot does not', () => {
    const s = spec();
    const l = safeLots(100, s, 2);
    expect(l).toBeGreaterThanOrEqual(0.01);
    const survives = (lots: number) => {
      const move = (2000.1 * 2) / 100;
      const eq = 100 - lots * (0.2 * 100) - lots * 100 * move;
      return eq >= (0.5 * (lots * 2000.1 * 100)) / 100;
    };
    expect(survives(l)).toBe(true);
    expect(survives(l + 0.01)).toBe(false);
  });

  it('warns on a cross-broker pair (basis risk) and on a too-small balance', () => {
    const p = hedgePlan({ long: { acct: acct('a', 50, 'deriv'), spec: spec({ broker: 'deriv' }) }, short: { acct: acct('b', 100, 'weltrade'), spec: spec({ broker: 'weltrade', bid: 2000.5, ask: 2000.8 }) }, lots: 0, nights: 0, surviveMovePct: 1 });
    expect(p.basis?.gap).toBeCloseTo(2000.1 - 2000.65);
    expect(p.warnings.join(' ')).toMatch(/basis risk/);
    expect(p.warnings.join(' ')).toMatch(/below \$100/);
  });

  it('martingale: expected value is exactly 0 with no costs and negative with them', () => {
    const fair = recoveryOdds({ balance: 1000, lot0: 0.01, mult: 2, step: 5, spread: 0, vpp: 100, comm: 0 });
    expect(fair.pWin).toBe(0.5);
    expect(fair.levels).toBeGreaterThan(3);
    expect(fair.ev).toBeCloseTo(0, 9);
    expect(fair.ruinPerCycle).toBeCloseTo(0.5 ** fair.levels);
    const real = recoveryOdds({ balance: 1000, lot0: 0.01, mult: 2, step: 5, spread: 0.2, vpp: 100, comm: 3.5 });
    expect(real.pWin).toBeCloseTo((5 - 0.2) / 10);
    expect(real.ev).toBeLessThan(0);
    for (const mult of [1, 1.5, 3]) expect(recoveryOdds({ balance: 500, lot0: 0.01, mult, step: 5, spread: 0.2, vpp: 100, comm: 0 }).ev).toBeLessThan(0);
  });

  it('parses the EA spec and tells brokers apart', () => {
    const s = parseMt5Spec({ symbol: 'XAUUSDm', ts: 1, bid: 2000, ask: 2000.2, tickSize: 0.001, tickValue: 0.1, contractSize: 100, commPerLotSide: null, soMode: 'percent', soStop: 0, company: 'Exness Technologies Ltd', server: 'Exness-MT5Real8', demo: false });
    expect(s?.commPerLotSide).toBeNull();
    expect(s && s.tickValue / s.tickSize).toBeCloseTo(100);
    expect(parseMt5Spec({ symbol: 'X', bid: 0, ask: 1 })).toBeUndefined();
    expect(brokerOfMt5(s!)).toBe('exness');
    expect(brokerOfMt5({ company: 'Deriv.com Limited', server: 'DerivSVG-Server' })).toBe('deriv');
    expect(brokerOfMt5({ company: 'Weltrade', server: 'Weltrade-Real' })).toBe('weltrade');
  });
});
