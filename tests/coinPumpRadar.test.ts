import { describe, expect, it } from 'vitest';
import { entryCandidate, phase, phaseStudy, tapeCandles, ingestSnap, ingestTrades, newTape, parsePumpTrade, PumpRadar, RadarAlerter, radarFeatures, radarScore, scoreTape, type RadarTrade } from '../src/coin/pumpRadar';
import type { Candle, TokenPair } from '../src/coin/parsers';

const MIN = 60_000;
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** 60 minutes of steady, two-sided noise flow: ~3 trades/min, $150 each, price wandering ±1%. */
function noise(now: number, seed = 1): RadarTrade[] {
  const r = rng(seed);
  const out: RadarTrade[] = [];
  let p = 1;
  for (let ts = now - 59 * MIN; ts <= now; ts += 20_000) {
    p *= 1 + (r() - 0.5) * 0.004;
    out.push({ ts, kind: r() < 0.5 ? 'buy' : 'sell', usd: 100 + r() * 100, wallet: `w${Math.floor(r() * 25)}`, priceUsd: p, tx: `n${ts}` });
  }
  return out;
}

describe('radar features and score', () => {
  const now = 10_000 * MIN;
  it('does not trigger on noise', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const tape = newTape({ chainId: 'solana', address: 'Tok' }, now - 60 * MIN);
      ingestTrades(tape, noise(now, seed), now);
      const s = scoreTape(tape, now);
      expect(s.features.volAccel).toBeLessThan(1.6);
      expect(s.score).toBeLessThan(25);
    }
  });
  it('triggers on a synthetic spike, with reasons', () => {
    const tape = newTape({ chainId: 'solana', address: 'Tok' }, now - 60 * MIN);
    ingestTrades(tape, noise(now - 5 * MIN, 7).filter((t) => t.ts < now - 5 * MIN), now);
    // Last 5 minutes: 15 buys/min from new wallets, $400 each, price +40% out of the tight range.
    const spike: RadarTrade[] = [];
    for (let k = 0; k < 75; k++) {
      const ts = now - 5 * MIN + k * 4000;
      spike.push({ ts, kind: k % 6 === 0 ? 'sell' : 'buy', usd: 400, wallet: `new${k}`, priceUsd: 1 + (0.4 * k) / 75, tx: `s${k}` });
    }
    ingestTrades(tape, spike, now);
    ingestSnap(tape, { ts: now - 14 * MIN, liquidityUsd: 50_000 }, now);
    ingestSnap(tape, { ts: now, liquidityUsd: 70_000 }, now);
    const f = radarFeatures(tape, now);
    expect(f.volAccel).toBeGreaterThan(4);
    expect(f.newBuyersPerMin).toBeGreaterThan(5);
    expect(f.imbalance).toBeGreaterThan(0.5);
    expect(f.breakoutPct).toBeGreaterThan(20);
    expect(f.liqChangePct).toBeCloseTo(40, 5);
    const s = radarScore(f);
    expect(s.score).toBeGreaterThanOrEqual(70);
    expect(s.gated).toBe(false);
    expect(s.reasons.map((r) => r.label)).toEqual(expect.arrayContaining(['Volume accelerating', 'New buyers', 'Buyers dominate', 'Breakout from range']));
  });
  it('a dump is not a pump; tiny activity is gated', () => {
    const tape = newTape({ chainId: 'solana', address: 'Tok' }, now - 60 * MIN);
    ingestTrades(tape, noise(now - 5 * MIN, 8).filter((t) => t.ts < now - 5 * MIN), now);
    const dump: RadarTrade[] = Array.from({ length: 60 }, (_, k) => ({ ts: now - 5 * MIN + k * 5000, kind: 'sell' as const, usd: 500, wallet: `d${k}`, priceUsd: 1 - k / 100, tx: `d${k}` }));
    ingestTrades(tape, dump, now);
    expect(scoreTape(tape, now).score).toBeLessThan(30);
    const tiny = newTape({ chainId: 'solana', address: 'T2' }, now - 10 * MIN);
    ingestTrades(tiny, [{ ts: now - MIN, kind: 'buy', usd: 30, wallet: 'a', priceUsd: 1 }, { ts: now - 30_000, kind: 'buy', usd: 30, wallet: 'b', priceUsd: 1.5 }], now);
    const s = scoreTape(tiny, now);
    expect(s.gated).toBe(true);
    expect(s.score).toBeLessThan(20);
  });
  it('de-dupes trades by tx and trims old ones', () => {
    const tape = newTape({ chainId: 'base', address: '0xT' }, 0);
    const t: RadarTrade = { ts: now, kind: 'buy', usd: 10, wallet: 'x', priceUsd: 1, tx: 'h1' };
    expect(ingestTrades(tape, [t, t], now)).toBe(1);
    expect(ingestTrades(tape, [t], now)).toBe(0);
    ingestTrades(tape, [{ ...t, tx: 'h2', ts: now - 2 * 60 * MIN }], now);
    expect(tape.trades).toHaveLength(1);
  });
});

describe('alerter: threshold, cooldown, de-dupe', () => {
  it('fires once, waits for cooldown and re-arm', () => {
    const a = new RadarAlerter({ threshold: 60, cooldownMs: 30 * MIN, rearm: 15 });
    expect(a.check('k', 50, 0)).toBe(false);
    expect(a.check('k', 70, 1)).toBe(true);
    expect(a.check('k', 80, 2)).toBe(false); // de-duped while still hot
    expect(a.check('k', 70, 40 * MIN)).toBe(false); // cooldown passed but never re-armed
    expect(a.check('k', 40, 41 * MIN)).toBe(false); // re-arms (≤ 45)
    expect(a.check('k', 75, 42 * MIN)).toBe(true);
    expect(a.check('other', 75, 42 * MIN)).toBe(true); // per token
    // Re-armed but inside the cooldown: no alert.
    expect(a.check('k', 10, 43 * MIN)).toBe(false);
    expect(a.check('k', 90, 44 * MIN)).toBe(false);
  });
});

describe('pump.fun trades and the live driver', () => {
  it('parses PumpPortal trade messages', () => {
    const t = parsePumpTrade({ txType: 'buy', mint: 'Mint1pump', solAmount: 2, traderPublicKey: 'W', marketCapSol: 50, vTokensInBondingCurve: 900_000_000, signature: 'sig' }, 150, 5)!;
    expect(t).toMatchObject({ mint: 'Mint1pump', kind: 'buy', usd: 300, wallet: 'W', tx: 'sig', ts: 5 });
    expect(t.priceUsd).toBeCloseTo((50 * 150) / 1e9, 15);
    expect(t.curve).toBeGreaterThan(0);
    expect(parsePumpTrade({ txType: 'create', mint: 'x' }, 150)).toBeUndefined();
    expect(parsePumpTrade('not json', 150)).toBeUndefined();
  });
  it('alerts once per token through onAlert, caps subscriptions', async () => {
    let clock = 1_000 * MIN;
    const alerts: string[] = [];
    const sent: string[] = [];
    const pair = (addr: string): TokenPair => ({ chainId: 'base', dexId: 'u', pairAddress: `P${addr}`, address: addr, name: addr, symbol: addr, quoteSymbol: 'WETH', priceUsd: 1, liquidityUsd: 40_000, fdv: 1e5, mcap: 1e5, vol: { m5: 0, h1: 0, h6: 0, h24: 0 }, chg: { m5: 0, h1: 0, h6: 0, h24: 0 }, buys: { m5: 5, h1: 10, h6: 0, h24: 0 }, sells: { m5: 1, h1: 2, h6: 0, h24: 0 }, createdAt: 0, websites: [], socials: [], boosts: 0, source: 'geckoterminal' });
    let k = 0;
    const radar = new PumpRadar(
      {
        pools: async () => [pair('0xA')],
        trades: async () => {
          // Each poll returns a fresh burst of buys from new wallets at a rising price.
          const out: RadarTrade[] = [];
          for (let i = 0; i < 40; i++, k++) out.push({ ts: clock - 4 * MIN + i * 6000, kind: 'buy', usd: 500, wallet: `b${k}`, priceUsd: 1 + k / 100, tx: `t${k}` });
          return out;
        },
        pairs: async () => [],
        onAlert: (a) => alerts.push(a.symbol),
        now: () => clock,
      },
      { maxPools: 5, maxMints: 2, pollMs: 1e9, poolsMs: 1e9, snapMs: 1e9, pumpfun: false, alert: { threshold: 50, cooldownMs: 30 * MIN, rearm: 15 } },
    );
    await radar.refreshPools();
    const tape = radar.tapes.get('base:0xa')!;
    tape.firstSeen = clock - 60 * MIN;
    await radar.pollNext();
    radar.evaluate();
    radar.evaluate();
    expect(alerts).toEqual(['0xA']);
    expect(radar.scoreOf('base', '0xA')).toBeGreaterThanOrEqual(50);
    // Socket path: create events subscribe; the cap drops the quietest mint.
    (radar as unknown as { ws: { send: (s: string) => void } }).ws = { send: (s: string) => sent.push(s) } as never;
    for (const m of ['M1', 'M2', 'M3']) radar.handleSocket(JSON.stringify({ txType: 'create', mint: m, symbol: m, solAmount: 1 }));
    expect(radar.status.mints).toBe(2);
    expect(sent.some((s) => s.includes('unsubscribeTokenTrade'))).toBe(true);
    clock += MIN;
    radar.handleSocket({ txType: 'buy', mint: 'M3', solAmount: 1, traderPublicKey: 'z', signature: 'q' });
    expect(radar.tapes.get('solana:m3')?.trades.length).toBeGreaterThan(0);
  });
});

describe('pump phase', () => {
  const HR = 3_600_000;
  /** Flat base around 1 with small noise, volume 100. */
  const base = (n: number, seed = 3): Candle[] => {
    const r = rng(seed);
    return Array.from({ length: n }, (_, i) => {
      const o = 1 + (r() - 0.5) * 0.04;
      const c = 1 + (r() - 0.5) * 0.04;
      return { t: i * HR, o, h: Math.max(o, c) * 1.01, l: Math.min(o, c) * 0.99, c, v: 100 * (0.8 + r() * 0.4) };
    });
  };
  const push = (c: Candle[], closes: number[], vol: number[]) => {
    for (let k = 0; k < closes.length; k++) {
      const o = c[c.length - 1].c;
      const cl = closes[k];
      c.push({ t: c.length * HR, o, h: Math.max(o, cl) * 1.01, l: Math.min(o, cl) * 0.99, c: cl, v: vol[k] });
    }
    return c;
  };
  it('flat base with accumulation → pre-pump', () => {
    const c = base(40);
    // Last 6 bars: tight, up-closing, rising volume.
    for (let k = 0; k < 6; k++) {
      const o = 1.0 + k * 0.001;
      c.push({ t: c.length * HR, o, h: o * 1.004, l: o * 0.998, c: o * 1.003, v: 160 + k * 20 });
    }
    const p = phase(c);
    expect(p.phase).toBe('pre-pump');
    expect(p.reasons.join(' ')).toMatch(/base/i);
    // A plain quiet base is no setup.
    expect(phase(base(46, 9)).phase).toBe('none');
  });
  it('fresh breakout with a small move → early', () => {
    const c = push(base(40), [1.1, 1.18], [600, 800]);
    const p = phase(c);
    expect(p.phase).toBe('early');
    expect(p.ignitionAt).toBe(40 * HR);
    expect(p.movedPct).toBeGreaterThan(5);
    expect(p.movedPct).toBeLessThan(30);
  });
  it('a 2× move → late', () => {
    const c = push(base(40), [1.15, 1.35, 1.55, 1.8, 2.05, 2.3], [600, 700, 800, 900, 1000, 1100]);
    const p = phase(c);
    expect(p.phase).toBe('late');
    expect(p.movedPct).toBeGreaterThan(100);
  });
  it('fading after a spike → exhausted', () => {
    const c = push(base(40), [1.3, 1.8, 2.2, 2.0, 1.85, 1.7, 1.6, 1.5], [800, 1200, 1500, 300, 200, 150, 120, 100]);
    expect(phase(c).phase).toBe('exhausted');
  });
  it('mid: a meaningful move that is not yet late', () => {
    const c = push(base(40), [1.12, 1.25, 1.18, 1.4], [600, 700, 500, 800]);
    expect(phase(c).phase).toBe('mid');
  });
  it('uses only bars ≤ now', () => {
    const c = push(base(40), [1.15, 1.35, 1.55, 1.8, 2.05, 2.3], [600, 700, 800, 900, 1000, 1100]);
    expect(phase(c, [], 40 * HR).phase).toBe('early');
  });
  it('entryCandidate gates phase, probability and radar', () => {
    expect(entryCandidate({ phase: 'pre-pump', pump2x: 0.2 }).ok).toBe(true);
    expect(entryCandidate({ phase: 'early', pump2x: 0.2, earlyScore: 70 }).ok).toBe(true);
    expect(entryCandidate({ phase: 'early', pump2x: 0.2, earlyScore: 20 }).ok).toBe(false);
    expect(entryCandidate({ phase: 'early', pump2x: 0.03, earlyScore: 90 }).ok).toBe(false);
    const late = entryCandidate({ phase: 'late', pump2x: 0.5, earlyScore: 90 });
    expect(late.ok).toBe(false);
    expect(late.why.join(' ')).toMatch(/don't chase/);
  });
  it('tape candles and the phase study', () => {
    const tape = newTape({ chainId: 'solana', address: 'X' }, 0);
    ingestTrades(tape, [{ ts: 1000, kind: 'buy', usd: 5, wallet: 'a', priceUsd: 1 }, { ts: 2000, kind: 'sell', usd: 3, wallet: 'b', priceUsd: 1.2 }, { ts: 61_000, kind: 'buy', usd: 2, wallet: 'c', priceUsd: 1.1 }], 70_000);
    expect(tapeCandles(tape)).toEqual([
      { t: 0, o: 1, h: 1.2, l: 1, c: 1.2, v: 8 },
      { t: 60_000, o: 1.2, h: 1.1, l: 1.1, c: 1.1, v: 2 },
    ]);
    const st = phaseStudy([{ id: 'a', candles: push(base(40), [1.1, 1.18, 1.4, 2.5, 2.6, 2.7, 2.8, 2.9, 3, 3, 3, 3], new Array(12).fill(700)) }], { horizonH: 4, step: 1 });
    expect(st.reduce((s, r) => s + r.n, 0)).toBeGreaterThan(0);
    const early = st.find((r) => r.phase === 'early');
    expect(early?.hit2).toBeGreaterThan(0);
  });
});
