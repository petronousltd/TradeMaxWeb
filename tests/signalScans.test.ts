import { describe, expect, it } from 'vitest';
import { scanStageAlerts } from '../src/indicators/poiCisdScan';
import { drsiScanTrades, drtScanTrades, hdScanTrades, oteScanTrades, ScanTrade, sliScanTrades, tradePlanLine, tradesScanHit } from '../src/indicators/tradeScan';
import { eventOfText, planFromText, strategyOfText } from '../src/notify/rules';
import { runDoubleRsi } from '../src/indicators/doubleRsi';
import { runHaDoji } from '../src/indicators/haDoji';
import { runFiveStepOte } from '../src/indicators/fiveStepOte';
import { runSessionIfvg } from '../src/indicators/sessionIfvg';
import { DEFAULT_DRT, runDrt } from '../src/indicators/drt';

const M = 60_000;
const T0 = Date.UTC(2026, 10, 2, 0, 0);
const opts = (lastI: number, price = 100) => ({ lastT: T0 + lastI * M, tfMs: M, price });
const long = (o: Partial<ScanTrade> = {}): ScanTrade => ({ t: T0 + 10 * M, dir: 1, entry: 100, stop: 99, target: 102, filled: true, ...o });

describe('tradesScanHit', () => {
  it('ranks open trade > waiting limit > recent exit > nothing', () => {
    expect(tradesScanHit([long()], opts(50))).toMatchObject({ stage: 'in trade', rank: 7, dir: 1 });
    expect(tradesScanHit([long({ filled: false })], opts(50))).toMatchObject({ stage: 'setup · limit waiting', rank: 5 });
    expect(tradesScanHit([long({ how: 'target', exitT: T0 + 49 * M, r: 2 })], opts(50)).stage).toBe('TP hit +2.00R');
    expect(tradesScanHit([long({ how: 'stop', exitT: T0 + 49 * M })], opts(50)).stage).toBe('SL hit -1.00R');
    const old = tradesScanHit([long({ how: 'target', exitT: T0 + 20 * M, r: 2 })], opts(50));
    expect(old).toMatchObject({ rank: 0, key: '' });
    expect(old.record).toBe('100% win · 1 trades');
    // An open trade beats a newer waiting limit.
    expect(tradesScanHit([long(), long({ t: T0 + 30 * M, filled: false, entry: 101 })], opts(50)).stage).toBe('in trade');
  });

  it('key is stable while the stage holds and changes with the stage', () => {
    const a = tradesScanHit([long({ filled: false })], opts(50)).key;
    expect(tradesScanHit([long({ filled: false })], opts(60)).key).toBe(a);
    const b = tradesScanHit([long()], opts(61)).key;
    expect(b).not.toBe(a);
    expect(tradesScanHit([long()], opts(70)).key).toBe(b);
    const c = tradesScanHit([long({ how: 'target', exitT: T0 + 71 * M })], opts(72)).key;
    expect(c).not.toBe(b);
  });

  it('plan line, R:R and marks anchored at the setup candle', () => {
    const h = tradesScanHit([long()], opts(50));
    expect(h.lines[0]).toBe('entry 100.000 · SL 99.000 · TP 102.000 · R:R 2.0');
    expect(h.marks?.every((m) => m.t === T0 + 10 * M)).toBe(true);
    expect(tradePlanLine({ dir: -1, entry: 1.085, stop: 1.09, target: undefined })).toBe('entry 1.085 · SL 1.09');
  });

  it('alerts once per stage through the scanner memory', () => {
    const seen = new Map<string, string>();
    const pass = (t: ScanTrade[], i: number) => scanStageAlerts(seen, [{ symbol: 'x|EURUSD', hit: tradesScanHit(t, opts(i)) }]).length;
    expect(pass([long({ filled: false })], 50)).toBe(0); // first sighting only recorded
    expect(pass([long()], 51)).toBe(1);
    expect(pass([long()], 52)).toBe(0);
    expect(pass([long()], 53)).toBe(0);
    expect(pass([long({ how: 'target', exitT: T0 + 54 * M, r: 2 })], 55)).toBe(1);
    expect(pass([long({ how: 'target', exitT: T0 + 54 * M, r: 2 })], 56)).toBe(0);
  });
});

describe('alert lines → Notifications', () => {
  const NAMES: Array<[string, string]> = [
    ['DRT scan', 'DRT'],
    ['NY 9AM FVG scan', 'NY 9AM FVG scalp'],
    ['9:30 ORB scan', '9.30 Opening Range'],
    ['5-Step OTE scan', '5-Step OTE'],
    ['Session IFVG scan', 'Session Liquidity IFVG'],
    ['HA Doji scan', '1m HA Doji Scalper'],
    ['Double RSI scan', 'Double RSI'],
    ['Alchemist scan', 'Alchemy'],
    ['Alchemy scan', 'Alchemy'],
  ];
  it.each(NAMES)('%s maps to %s with stages and a plan', (alert, strategy) => {
    const plan = tradePlanLine({ dir: 1, entry: 100, stop: 99, target: 102 });
    const line = (stage: string) => `${alert} · EURUSD 15m · LONG ${stage} · ${plan}`;
    expect(strategyOfText(line('in trade'))).toBe(strategy);
    expect(eventOfText(strategy, line('setup · limit waiting'))).toBe('setup');
    expect(eventOfText(strategy, line('in trade'))).toBe('entry');
    expect(eventOfText(strategy, line('TP hit +2.00R'))).toBe('exit');
    expect(eventOfText(strategy, line('SL hit -1.00R'))).toBe('exit');
    expect(planFromText(line('in trade'))).toEqual({ side: 'long', entry: 100, stop: 99, target: 102 });
  });
  it('short plan parses', () => {
    const line = `DRT scan · NQ 4h · SHORT setup · limit waiting · ${tradePlanLine({ dir: -1, entry: 100, stop: 101, target: 97 })}`;
    expect(planFromText(line)).toEqual({ side: 'short', entry: 100, stop: 101, target: 97 });
  });
});

describe('adapters run on the engines', () => {
  // Synthetic trending / mean-reverting candles (deterministic).
  const bars = Array.from({ length: 1500 }, (_, i) => {
    const c = 100 + 5 * Math.sin(i / 40) + 2 * Math.sin(i / 7) + i * 0.002;
    const o = 100 + 5 * Math.sin((i - 1) / 40) + 2 * Math.sin((i - 1) / 7) + (i - 1) * 0.002;
    return { t: T0 + i * M, o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c };
  });
  const o = { lastT: bars[bars.length - 1].t, tfMs: M, price: bars[bars.length - 1].c };
  const check = (trades: ScanTrade[]) => {
    for (const x of trades) {
      expect(Number.isFinite(x.t)).toBe(true);
      expect([1, -1]).toContain(x.dir);
    }
    const h = tradesScanHit(trades, o);
    expect(typeof h.stage).toBe('string');
    return h;
  };
  it('Double RSI, HA Doji, OTE, Session IFVG, DRT', () => {
    check(drsiScanTrades(runDoubleRsi(bars), bars));
    check(hdScanTrades(runHaDoji(bars), bars));
    check(oteScanTrades(runFiveStepOte(bars), bars));
    check(sliScanTrades(runSessionIfvg(bars), bars));
    const r = runDrt(bars, DEFAULT_DRT);
    check(drtScanTrades({ ...r, expiry: DEFAULT_DRT.expiry }, bars));
  });
});
