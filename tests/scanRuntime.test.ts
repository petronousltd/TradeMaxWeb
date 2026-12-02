import { describe, expect, it } from 'vitest';
import { alertItemOf, newScanMemory, planRR, planText, scanAlertKey, scanAlertsDue } from '../src/ui/scanRuntime';
import { reversalAlert } from '../src/indicators/scanAlerts';
import { eventOfText, planFromText, SCAN_STAGES, STRATEGY_EVENTS, strategyOfText } from '../src/notify/rules';
import type { ReversalStatus } from '../src/indicators/reversalPack';

const item = (market: string, key: string, live = true) => ({ market, key, live });

describe('scanAlertsDue', () => {
  it('desktop: first sighting is history, then one alert per new key, never repeated', () => {
    const mem = newScanMemory();
    expect(scanAlertsDue(mem, [item('bybit|BTC', 'a|setup')], false)).toEqual([]);
    expect(scanAlertsDue(mem, [item('bybit|BTC', 'a|setup')], false)).toEqual([]);
    expect(scanAlertsDue(mem, [item('bybit|BTC', 'a|open')], false).map((x) => x.key)).toEqual(['a|open']);
    expect(scanAlertsDue(mem, [item('bybit|BTC', 'a|open')], false)).toEqual([]);
    // Back to an earlier key and forward again: never alerted twice.
    expect(scanAlertsDue(mem, [item('bybit|BTC', 'a|setup')], false)).toEqual([]);
    expect(scanAlertsDue(mem, [item('bybit|BTC', 'a|open')], false)).toEqual([]);
  });
  it('web: a live first sighting alerts; non-live and empty keys never do', () => {
    const mem = newScanMemory();
    const out = scanAlertsDue(mem, [item('deriv|R_50', 'x|open'), item('deriv|R_75', 'y|signal', false), item('deriv|R_10', '')], true);
    expect(out.map((x) => x.market)).toEqual(['deriv|R_50']);
  });
  it('markets are separate: the same setup key on two feeds alerts on each', () => {
    const mem = newScanMemory();
    scanAlertsDue(mem, [item('a|X', ''), item('b|X', '')], false);
    expect(scanAlertsDue(mem, [item('a|X', 'k'), item('b|X', 'k')], false)).toHaveLength(2);
  });
  it('server key has no time in it', () => {
    expect(scanAlertKey('Reversal scan', 'bybit|BTCUSDT', 300_000, '170|1|open')).toBe('Reversal scan|bybit|BTCUSDT|300000|170|1|open');
  });
});

describe('plan text', () => {
  it('R:R and the line planFromText reads back', () => {
    expect(planRR(1, 100, 99, 103)).toBeCloseTo(3);
    expect(planRR(-1, 100, 99, 103)).toBeUndefined();
    const line = `Reversal scan · BTCUSDT 5m · ${planText(1, 'in trade', 100, 99, 103)}`;
    expect(line).toBe('Reversal scan · BTCUSDT 5m · LONG in trade · entry 100.000 · SL 99.000 · TP 103.000 · R:R 3.0');
    expect(planFromText(line)).toEqual({ side: 'long', entry: 100, stop: 99, target: 103 });
  });
});

describe('Reversal scan alerts', () => {
  const st = (p: Partial<ReversalStatus>): ReversalStatus => ({ kind: 'none', price: 100, ...p });
  it('stable keys: setup → in trade → TP hit', () => {
    const setup = reversalAlert(st({ kind: 'setup', dir: 1, level: 99.5 }))!;
    const open = reversalAlert(st({ kind: 'active', dir: 1, signalT: 1000, entry: 100, stop: 99, target: 103 }))!;
    const tp = reversalAlert(st({ kind: 'recent', dir: 1, signalT: 1000, entry: 100, stop: 99, target: 103, outcome: 'target' }))!;
    expect(setup.key).toBe(reversalAlert(st({ kind: 'setup', dir: 1, level: 99.5, price: 101 }))!.key);
    expect(new Set([setup.key, open.key, tp.key]).size).toBe(3);
    expect([setup.live, open.live, tp.live]).toEqual([true, true, true]);
    // The open trade seen again later as "recent / open" is the same setup and stage: no second alert.
    expect(reversalAlert(st({ kind: 'recent', dir: 1, signalT: 1000, outcome: 'open' }))!.key).toBe(open.key);
    expect(reversalAlert(st({ kind: 'none' }))).toBeUndefined();
  });
  it('alert lines map to the Reversal strategy and its stages', () => {
    const open = alertItemOf('Reversal scan', 'bybit|ETH', 'ETH', 900_000, '15m', reversalAlert(st({ kind: 'active', dir: -1, signalT: 5, entry: 10, stop: 11, target: 8 })));
    expect(open.text).toMatch(/^Reversal scan · ETH 15m · SHORT in trade · entry 10.000 · SL 11.000 · TP 8 · R:R 2.0$/);
    expect(open.marks?.map((m) => m.t)).toEqual([5, 5, 5]);
    expect(strategyOfText(open.text)).toBe('Reversal');
    expect(eventOfText('Reversal', open.text)).toBe('entry');
    const tp = alertItemOf('Reversal scan', 'bybit|ETH', 'ETH', 900_000, '15m', reversalAlert(st({ kind: 'recent', dir: -1, signalT: 5, entry: 10, stop: 11, target: 8, outcome: 'target' })));
    expect(eventOfText('Reversal', tp.text)).toBe('exit');
    const setup = alertItemOf('Reversal scan', 'bybit|ETH', 'ETH', 900_000, '15m', reversalAlert(st({ kind: 'setup', dir: 1, level: 9 })));
    expect(eventOfText('Reversal', setup.text)).toBe('setup');
  });
});

describe('rules: scanner alerts are strategies', () => {
  it.each([
    ['Reversal scan · X 5m · LONG in trade', 'Reversal'],
    ['Conf. entry scan · X 5m · LONG setup', 'Conf. entry'],
    ['Liquidity scan · X 1h · LONG plan', 'Liquidity'],
    ['TM Confluence scan · X 5m · LONG setup', 'TM scanners'],
    ['TM VP Suite scan · X 5m · SHORT setup', 'TM scanners'],
    ['DRT × CDX scan · X 1h · LONG setup', 'DRT × CDX'],
    ['DRT · X · BUY @ 1 · SL 0.9', 'DRT'],
    ['MSNR scan · X 15m · LONG rejection', 'MSNR'],
    ['CRT scan · X 15m · LONG confirmed', 'CRT'],
    ['Key Levels scan · X 15m · LONG break', 'Key Levels'],
    ['VWAP + VP scan · X 5m · LONG setup', 'VWAP + VP'],
    ['AMD Cycle scan · X 5m · LONG setup', 'AMD Cycle'],
    ['Pristine scan · X 5m · LONG setup', 'Option tactics'],
    ['Harmonics scan · X 5m · LONG setup', 'Book patterns'],
    // Existing scanner prefixes keep working.
    ['Sniper scan · X 5m · LONG limit', 'Sniper 50%'],
    ['IFVG scan · X 5m · setup', 'Sweeps & IFVGs'],
    ['POI·CISD scan · X 5m · LONG CISD', 'POI·CISD'],
    ['CRT·IRL scan · X 5m · LONG setup', 'CRT·IRL'],
  ])('%s → %s', (text, name) => {
    expect(strategyOfText(text)).toBe(name);
  });
  it('stages read the stage word only (not "· SL …" later in the line)', () => {
    expect(eventOfText('MSNR', 'MSNR scan · X 15m · LONG rejection · entry 1 · SL 0.9 · TP 1.2')).toBe('setup');
    expect(eventOfText('MSNR', 'MSNR scan · X 15m · LONG SL hit · entry 1 · SL 0.9')).toBe('exit');
    expect(STRATEGY_EVENTS['Reversal']).toBe(SCAN_STAGES);
    // POI·CISD keeps its own stages.
    expect(STRATEGY_EVENTS['POI·CISD'].map((e) => e.id)).toContain('cisd');
  });
});
