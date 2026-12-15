import { describe, expect, it } from 'vitest';
import { american, bsm, expectedMove, impliedVol, probAbove, probBetween, probTouch } from '../src/options/pricing';
import { contractAt, enrichChain, num, occSymbol, ofExpiry, parseGroupDate, parseLastTrade, parseNasdaqChain, parseNasdaqHistory, spreadPct, toOptionQuotes, type UsChain } from '../src/options/chain';
import { expiryVols, hvClose, hvCone, hvParkinson, ivAtDays, ivInterpolator, ivRank, smile, termShape } from '../src/options/vol';
import { analyze, buildStrategy, netDebit, pnlAt, smileCdf, TEMPLATES, type OptLeg } from '../src/options/strategies';
import { DEFAULT_FINDER, findTrades, markPosition, putCall, unusualActivity } from '../src/options/finder';
import { computeGex, maxPain } from '../src/analysis/options';

/** Cox-Ross-Rubinstein binomial tree (American when `am`), the reference for BAW. */
function crr(right: 'call' | 'put', S: number, K: number, T: number, sigma: number, r: number, q: number, am: boolean, n = 2000): number {
  const dt = T / n;
  const u = Math.exp(sigma * Math.sqrt(dt));
  const d = 1 / u;
  const p = (Math.exp((r - q) * dt) - d) / (u - d);
  const disc = Math.exp(-r * dt);
  const v = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const s = S * u ** (n - i) * d ** i;
    v[i] = Math.max(0, right === 'call' ? s - K : K - s);
  }
  for (let step = n - 1; step >= 0; step--)
    for (let i = 0; i <= step; i++) {
      const cont = disc * (p * v[i] + (1 - p) * v[i + 1]);
      const s = S * u ** (step - i) * d ** i;
      v[i] = am ? Math.max(cont, right === 'call' ? s - K : K - s) : cont;
    }
  return v[0];
}

describe('Option pricing', () => {
  it('matches textbook Black-Scholes values and put-call parity', () => {
    const c = bsm({ right: 'call', S: 100, K: 100, T: 1, sigma: 0.2, r: 0.05 });
    const p = bsm({ right: 'put', S: 100, K: 100, T: 1, sigma: 0.2, r: 0.05 });
    expect(c.price).toBeCloseTo(10.4506, 3);
    expect(p.price).toBeCloseTo(5.5735, 3);
    const q = 0.02;
    const c2 = bsm({ right: 'call', S: 105, K: 95, T: 0.5, sigma: 0.3, r: 0.04, q }).price;
    const p2 = bsm({ right: 'put', S: 105, K: 95, T: 0.5, sigma: 0.3, r: 0.04, q }).price;
    expect(c2 - p2).toBeCloseTo(105 * Math.exp(-q * 0.5) - 95 * Math.exp(-0.04 * 0.5), 8);
  });

  it('Greeks agree with finite differences (incl. rho, vanna, charm, vomma)', () => {
    const base = { right: 'put' as const, S: 480, K: 470, T: 45 / 365, sigma: 0.22, r: 0.043, q: 0.013 };
    const g = bsm(base);
    const h = 1e-3;
    const px = (o: Partial<typeof base>) => bsm({ ...base, ...o }).price;
    const dl = (o: Partial<typeof base>) => bsm({ ...base, ...o }).delta;
    const vg = (o: Partial<typeof base>) => bsm({ ...base, ...o }).vega;
    expect(g.delta).toBeCloseTo((px({ S: base.S + h }) - px({ S: base.S - h })) / (2 * h), 5);
    expect(g.gamma).toBeCloseTo((dl({ S: base.S + h }) - dl({ S: base.S - h })) / (2 * h), 5);
    expect(g.vega).toBeCloseTo((px({ sigma: base.sigma + h }) - px({ sigma: base.sigma - h })) / (2 * h) / 100, 5);
    expect(g.rho).toBeCloseTo((px({ r: base.r + h }) - px({ r: base.r - h })) / (2 * h) / 100, 5);
    expect(g.theta).toBeCloseTo(-(px({ T: base.T + h / 365 }) - px({ T: base.T - h / 365 })) / (2 * h), 4);
    expect(g.vanna).toBeCloseTo((dl({ sigma: base.sigma + h }) - dl({ sigma: base.sigma - h })) / (2 * h) / 100, 5);
    expect(g.charm).toBeCloseTo(-(dl({ T: base.T + h / 365 }) - dl({ T: base.T - h / 365 })) / (2 * h), 5);
    expect(g.vomma).toBeCloseTo((vg({ sigma: base.sigma + h }) - vg({ sigma: base.sigma - h })) / (2 * h) / 100, 5);
  });

  it('Barone-Adesi-Whaley tracks a 2000-step American binomial tree', () => {
    for (const [right, S, K, T, s, r, q] of [
      ['put', 100, 100, 0.5, 0.25, 0.05, 0],
      ['put', 90, 100, 1, 0.3, 0.08, 0.01],
      ['call', 110, 100, 0.75, 0.25, 0.03, 0.06],
      ['put', 480, 500, 0.2, 0.18, 0.045, 0.013],
    ] as const) {
      const a = american({ right, S, K, T, sigma: s, r, q });
      const ref = crr(right, S, K, T, s, r, q, true);
      expect(Math.abs(a.price - ref) / ref).toBeLessThan(0.01);
      expect(a.price).toBeGreaterThanOrEqual(bsm({ right, S, K, T, sigma: s, r, q }).price - 1e-9);
    }
    expect(american({ right: 'call', S: 100, K: 90, T: 1, sigma: 0.2, r: 0.05 }).earlyPremium).toBe(0);
  });

  it('implied vol round-trips and rejects impossible premiums', () => {
    for (const sigma of [0.08, 0.2, 0.55, 1.4])
      for (const [right, K] of [['call', 90], ['put', 110], ['call', 120]] as const) {
        const o = { right, S: 100, K, T: 30 / 365, r: 0.04, q: 0.01 };
        const px = bsm({ ...o, sigma }).price;
        if (px < 1e-4) continue;
        expect(impliedVol(px, o)!).toBeCloseTo(sigma, 4);
      }
    expect(impliedVol(0.5, { right: 'call', S: 100, K: 90, T: 0.1, r: 0 })).toBeUndefined();
    expect(impliedVol(120, { right: 'call', S: 100, K: 90, T: 0.1 })).toBeUndefined();
  });

  it('probabilities are consistent', () => {
    const p = probAbove(100, 110, 0.25, 0.3);
    expect(p).toBeGreaterThan(0.2);
    expect(p).toBeLessThan(0.35);
    expect(probBetween(100, 90, 110, 0.25, 0.3) + probAbove(100, 110, 0.25, 0.3) + (1 - probAbove(100, 90, 0.25, 0.3))).toBeCloseTo(1, 10);
    expect(probTouch(100, 110, 0.25, 0.3)).toBeCloseTo(2 * p, 10);
    expect(expectedMove(400, 0.2, 1)).toBeCloseTo(80, 10);
  });
});

const NOW = Date.UTC(2026, 11, 15, 20, 49); // Dec 15 2026 15:49 ET
function fixtureChain(): UsChain {
  const S = 500;
  const exps = [
    { label: 'December 24, 2026', T: (Date.UTC(2026, 11, 24, 21) - NOW) / (365 * 86_400_000) },
    { label: 'January 15, 2027', T: (Date.UTC(2027, 0, 15, 21) - NOW) / (365 * 86_400_000) },
    { label: 'February 19, 2027', T: (Date.UTC(2027, 1, 19, 21) - NOW) / (365 * 86_400_000) },
  ];
  const rows: unknown[] = [];
  for (const e of exps) {
    rows.push({ expirygroup: e.label, strike: null });
    for (let k = 400; k <= 600; k += 5) {
      const sig = 0.2 + 0.25 * Math.max(0, (S - k) / S) + 0.02 * (e.T > 0.1 ? 1 : 0);
      const c = bsm({ right: 'call', S, K: k, T: e.T, sigma: sig, r: 0.04, q: 0.01 }).price;
      const p = bsm({ right: 'put', S, K: k, T: e.T, sigma: sig, r: 0.04, q: 0.01 }).price;
      const q2 = (x: number) => (x < 0.005 ? '--' : (x - 0.01).toFixed(2));
      const a2 = (x: number) => (x + 0.01).toFixed(2);
      rows.push({
        expirygroup: '',
        expiryDate: 'x',
        strike: `${k.toFixed(2)}`,
        c_Bid: q2(c),
        c_Ask: a2(c),
        c_Last: c.toFixed(2),
        c_Volume: k === 550 ? '9,500' : '120',
        c_Openinterest: k === 550 ? '1,200' : '3,400',
        p_Bid: q2(p),
        p_Ask: a2(p),
        p_Last: p.toFixed(2),
        p_Volume: '90',
        p_Openinterest: k < 500 ? '6,000' : '800',
      });
    }
  }
  const text = JSON.stringify({ data: { lastTrade: 'LAST TRADE: $500.00 (AS OF DEC 15, 2026 3:49 PM ET)', table: { rows } }, status: { rCode: 200 } });
  return enrichChain(parseNasdaqChain('SPY', text, 'etf', NOW), 0.04, 0.01, NOW);
}

describe('Nasdaq chain parsing', () => {
  it('parses numbers, dates, last trade and OCC symbols', () => {
    expect(num('9,500')).toBe(9500);
    expect(num('--')).toBeUndefined();
    expect(num('$12.30')).toBe(12.3);
    expect(parseGroupDate('December 18, 2026')).toBe('2026-12-18');
    const lt = parseLastTrade('LAST TRADE: $688.535 (AS OF DEC 15, 2026 3:49 PM ET)');
    expect(lt.spot).toBe(688.535);
    expect(new Date(lt.asOf!).toISOString()).toBe('2026-12-15T20:49:00.000Z');
    expect(occSymbol('SPY', '2026-12-18', 'call', 550)).toBe('SPY261218C00550000');
    expect(() => parseNasdaqChain('XX', JSON.stringify({ data: null, status: { bCodeMessage: [{ errorMessage: 'Symbol not exists.' }] } }))).toThrow(/Symbol not exists/);
  });

  it('builds contracts with solved IVs and Greeks', () => {
    const ch = fixtureChain();
    expect(ch.spot).toBe(500);
    expect(ch.expiries).toEqual(['2026-12-24', '2027-01-15', '2027-02-19']);
    expect(ch.contracts.length).toBeGreaterThan(200);
    const c = contractAt(ch, '2027-01-15', 'call', 500)!;
    expect(c.iv!).toBeCloseTo(0.2, 2);
    expect(c.greeks!.delta).toBeGreaterThan(0.45);
    expect(c.greeks!.delta).toBeLessThan(0.6);
    const p = contractAt(ch, '2027-01-15', 'put', 450)!;
    expect(p.iv!).toBeCloseTo(0.2 + 0.025, 2);
    expect(contractAt(ch, '2027-02-19', 'call', 500)!.iv!).toBeCloseTo(0.22, 2);
    expect(spreadPct(c)).toBeGreaterThan(0);
    expect(toOptionQuotes(ch).length).toBeGreaterThan(200);
    expect(computeGex(toOptionQuotes(ch), ch.spot).total).not.toBeNaN();
    expect(maxPain(toOptionQuotes(ch), ofExpiry(ch, '2027-01-15')[0].expiry)?.strike).toBeGreaterThan(400);
  });

  it('smoothed fair value ignores one bad quote (wide ask) and stays inside bid/ask', () => {
    const ch = fixtureChain();
    const bad = contractAt(ch, '2027-01-15', 'call', 540)!;
    const good = bad.mark;
    // Ask blown out by $0.80: the raw mid jumps, the median-filtered smile does not.
    bad.ask = (bad.ask ?? good) + 0.8;
    bad.mark = (bad.bid! + bad.ask) / 2;
    enrichChain(ch, 0.04, 0.01, NOW);
    const c = contractAt(ch, '2027-01-15', 'call', 540)!;
    expect(c.mark - good).toBeGreaterThan(0.35);
    expect(Math.abs(c.fair! - good)).toBeLessThan(0.05);
    expect(c.fair!).toBeGreaterThanOrEqual(c.bid!);
    expect(c.fair!).toBeLessThanOrEqual(c.ask!);
    // A spread built on it is priced at fair, not at the inflated mid.
    const legs = buildStrategy(ch, 'bear_call_spread', { expDate: '2027-01-15', delta: Math.abs(c.greeks!.delta), width: 1 });
    if (legs[0].strike === 540) expect(legs[0].price).toBeCloseTo(c.fair!, 6);
  });

  it('parses daily history', () => {
    const t = JSON.stringify({ data: { tradesTable: { rows: [{ date: '12/14/2026', close: '$697.43', open: '707.55', high: '711.64', low: '697.33', volume: '51,787,560' }, { date: '12/11/2026', close: '705.29', open: '702.84', high: '711.43', low: '701.79', volume: '1' }] } } });
    const b = parseNasdaqHistory(t);
    expect(b.map((x) => x.close)).toEqual([705.29, 697.43]);
    expect(b[1].volume).toBe(51787560);
  });
});

describe('Volatility analytics', () => {
  it('realized vol of a constant-variance series', () => {
    const bars = Array.from({ length: 300 }, (_, i) => {
      const c = 100 * Math.exp(i % 2 ? 0.01 : -0.01);
      return { t: i, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1 };
    });
    // Alternating ±2 % log returns: sample stdev over 20 returns (n − 1 denominator).
    expect(hvClose(bars, 20)!).toBeCloseTo(0.02 * Math.sqrt(252) * Math.sqrt(20 / 19), 3);
    expect(hvParkinson(bars, 20)!).toBeGreaterThan(0);
    expect(hvCone(bars).map((c) => c.n)).toEqual([10, 20, 30, 60, 90]);
  });

  it('term structure, skew, constant-maturity IV and IV rank', () => {
    const ch = fixtureChain();
    const rows = expiryVols(ch, NOW);
    expect(rows).toHaveLength(3);
    expect(rows[1].atmIv!).toBeCloseTo(0.2, 2);
    expect(rows[2].atmIv!).toBeCloseTo(0.22, 2);
    expect(rows[1].rr25!).toBeLessThan(0);
    expect(rows[1].emIv!).toBeGreaterThan(0);
    expect(rows[1].emStraddle!).toBeGreaterThan(0);
    const iv30 = ivAtDays(rows, 30)!;
    expect(iv30).toBeGreaterThan(0.19);
    expect(iv30).toBeLessThan(0.24);
    expect(termShape(rows)).toBe('contango');
    expect(ivRank([0.1, 0.2, 0.3], 0.25)).toMatchObject({ rank: 75, min: 0.1, max: 0.3 });
    expect(smile(ch, '2027-01-15').every((p) => (p.right === 'put' ? p.strike <= 500 : p.strike >= 500))).toBe(true);
  });
});

describe('Strategies', () => {
  const env = { r: 0.04, q: 0.01, now: NOW };

  it('every template builds from the chain', () => {
    const ch = fixtureChain();
    for (const t of TEMPLATES) {
      const legs = buildStrategy(ch, t.key, { expDate: '2027-01-15', backDate: '2027-02-19', width: 2 });
      expect(legs.length).toBeGreaterThan(0);
      const a = analyze(legs, ch.spot, env);
      expect(a.pop).toBeGreaterThanOrEqual(0);
      expect(a.pop).toBeLessThanOrEqual(1);
      expect(Number.isNaN(a.ev)).toBe(false);
    }
  });

  it('bull put spread: max profit = credit, max loss = width − credit, one breakeven', () => {
    const ch = fixtureChain();
    const legs = buildStrategy(ch, 'bull_put_spread', { expDate: '2027-01-15', delta: 0.3, width: 2 });
    const [sp, lp] = legs;
    expect(sp.qty).toBe(-1);
    expect(lp.strike).toBe(sp.strike! - 10);
    const credit = (sp.price - lp.price) * 100;
    const a = analyze(legs, ch.spot, env);
    expect(a.net).toBeCloseTo(-credit, 6);
    expect(a.maxProfit).toBeCloseTo(credit, 4);
    expect(a.maxLoss).toBeCloseTo(-(1000 - credit), 4);
    expect(a.breakevens).toHaveLength(1);
    expect(a.breakevens[0]).toBeCloseTo(sp.strike! - credit / 100, 2);
    expect(a.buyingPower).toBeCloseTo(1000 - credit, 4);
    expect(a.pop).toBeGreaterThan(0.6);
    // Fairly priced trade: risk-neutral EV ≈ 0 (flat-vol distribution vs a skewed chain leaves a few $).
    expect(Math.abs(a.ev)).toBeLessThan(40);
    expect(a.greeks.delta).toBeGreaterThan(0);
    expect(a.greeks.theta).toBeGreaterThan(0);
  });

  it('iron condor has two breakevens; naked strangle is unlimited risk with Reg-T buying power', () => {
    const ch = fixtureChain();
    const ic = analyze(buildStrategy(ch, 'iron_condor', { expDate: '2027-01-15', width: 2 }), ch.spot, env);
    expect(ic.breakevens).toHaveLength(2);
    expect(ic.unlimitedLoss).toBe(false);
    const ss = analyze(buildStrategy(ch, 'short_strangle', { expDate: '2027-01-15' }), ch.spot, env);
    expect(ss.unlimitedLoss).toBe(true);
    expect(ss.buyingPower).toBeGreaterThan(5000);
    const lc = analyze(buildStrategy(ch, 'long_call', { expDate: '2027-01-15' }), ch.spot, env);
    expect(lc.unlimitedProfit).toBe(true);
    const csp = buildStrategy(ch, 'cash_secured_put', { expDate: '2027-01-15' });
    expect(analyze(csp, ch.spot, env).buyingPower).toBeCloseTo((csp[0].strike! - csp[0].price) * 100, 6);
  });

  it('skew model: risk-neutral density from the smile prices mid trades at EV ≈ 0, even narrow spreads', () => {
    const ch = fixtureChain();
    const ivAt = ivInterpolator(ch, '2027-01-15')!;
    expect(ivAt(450)).toBeGreaterThan(ivAt(550));
    const T = (Date.UTC(2027, 0, 15, 21) - NOW) / (365 * 86_400_000);
    const F = smileCdf(500, T, env, ivAt);
    // A CDF: increasing from ~0 to ~1.
    expect(F(300)).toBeLessThan(0.01);
    expect(F(700)).toBeGreaterThan(0.99);
    expect(F(480)).toBeLessThan(F(520));
    for (const w of [1, 2, 4]) {
      const legs = buildStrategy(ch, 'bull_put_spread', { expDate: '2027-01-15', delta: 0.25, width: w });
      const flat = analyze(legs, ch.spot, env);
      const mkt = analyze(legs, ch.spot, env, { ivAt });
      // Quotes are BSM at each strike's own IV (± 1 cent): the skew density reprices them within a few dollars.
      expect(Math.abs(mkt.ev)).toBeLessThan(Math.max(4, Math.abs(flat.ev)));
      expect(Math.abs(mkt.ev)).toBeLessThan(6);
    }
    // Realized-vol model below IV: selling premium shows positive EV.
    const legs = buildStrategy(ch, 'iron_condor', { expDate: '2027-01-15', width: 2 });
    expect(analyze(legs, ch.spot, env, { sigma: 0.12 }).ev).toBeGreaterThan(0);
  });

  it('iron condor wings are equal in dollars', () => {
    const ch = fixtureChain();
    const [lp, sp, sc, lc] = buildStrategy(ch, 'iron_condor', { expDate: '2027-01-15', width: 2 });
    expect(sp.strike! - lp.strike!).toBe(lc.strike! - sc.strike!);
  });

  it('P&L at a date and with an IV shift', () => {
    const legs: OptLeg[] = [{ kind: 'call', qty: 1, strike: 500, expiry: Date.UTC(2027, 0, 15, 21), price: 10, iv: 0.2 }];
    expect(pnlAt(legs, 520, Date.UTC(2027, 0, 15, 21), env)).toBeCloseTo((20 - 10) * 100, 6);
    expect(pnlAt(legs, 500, NOW, env, 0.05)).toBeGreaterThan(pnlAt(legs, 500, NOW, env));
    expect(netDebit(legs)).toBe(1000);
  });
});

describe('Finder, flow and management', () => {
  const env = { r: 0.04, q: 0.01, now: NOW };

  it('finds credit trades that pass every filter, best score first', () => {
    const ch = fixtureChain();
    const res = findTrades(ch, { ...DEFAULT_FINDER, minOi: 10, maxSpreadPct: 1, minDte: 20, maxDte: 70, hv: 0.15 }, env);
    expect(res.every((c) => c.kind === 'covered_call' || c.credit >= DEFAULT_FINDER.minCredit * 100)).toBe(true);
    // Market model: mid-priced trades sit near EV 0; the realized model (HV 15 % < IV ~22 %) finds positive EV.
    expect(Math.max(...res.map((c) => Math.abs(c.ev)))).toBeLessThan(15);
    const real = findTrades(ch, { ...DEFAULT_FINDER, minOi: 10, maxSpreadPct: 1, minDte: 20, maxDte: 70, hv: 0.15, model: 'realized' }, env);
    expect(real[0].ev).toBeGreaterThan(0);
    expect(res.length).toBeGreaterThan(5);
    for (let i = 1; i < res.length; i++) expect(res[i - 1].score).toBeGreaterThanOrEqual(res[i].score);
    for (const c of res) {
      expect(c.pop).toBeGreaterThanOrEqual(0.6);
      expect(c.dte).toBeGreaterThanOrEqual(20);
      if (c.creditPct !== undefined) expect(c.creditPct).toBeGreaterThanOrEqual(0.25);
      expect(c.ivEdge!).toBeGreaterThan(0);
    }
    expect(new Set(res.map((c) => c.kind)).size).toBeGreaterThan(1);
  });

  it('unusual activity and put/call ratios', () => {
    const ch = fixtureChain();
    const u = unusualActivity(ch, 500);
    expect(u.length).toBeGreaterThan(0);
    expect(u.every((x) => x.c.strike === 550 && x.c.right === 'call')).toBe(true);
    const pc = putCall(ch);
    expect(pc.oi!).toBeGreaterThan(0);
    expect(pc.vol!).toBeGreaterThan(0);
  });

  it('management alerts: take profit, DTE, stop', () => {
    const ch = fixtureChain();
    const legs = buildStrategy(ch, 'bull_put_spread', { expDate: '2027-01-15', width: 2 });
    const pos = { id: '1', symbol: 'SPY', name: 'Bull put', opened: NOW, legs: legs.map((l) => ({ ...l, price: l.qty < 0 ? l.price * 3 : l.price })), spot0: 500 };
    expect(markPosition(pos, ch, env).alerts.some((a) => a.level === 'good' && /Take profit/.test(a.text))).toBe(true);
    expect(markPosition({ ...pos, legs }, ch, { ...env, now: Date.UTC(2027, 0, 1) }).alerts.some((a) => /DTE/.test(a.text))).toBe(true);
    const losing = markPosition({ ...pos, legs: legs.map((l) => ({ ...l, price: l.price * 0.3 })) }, ch, env);
    expect(losing.pnl).toBeLessThan(0);
    expect(losing.alerts.some((a) => a.level === 'bad' && /Stop/.test(a.text))).toBe(true);
  });
});
