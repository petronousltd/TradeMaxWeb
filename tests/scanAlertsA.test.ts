import { describe, expect, it } from 'vitest';
import type { CrtSetup } from '../src/indicators/crt';
import { crtScanAlert, msnrScanAlert } from '../src/indicators/scanAlertsA';
import { eventOfText, strategyOfText } from '../src/notify/rules';
import { alertItemOf, newScanMemory, scanAlertsDue } from '../src/ui/scanRuntime';

const setup = (over: Partial<CrtSetup> = {}): CrtSetup => ({
  tf: 3_600_000,
  dir: 1,
  t1: 1_000,
  t2: 2_000,
  tConf: 3_000,
  crh: 110,
  crl: 100,
  tp1: 105,
  tp2: 110,
  tp3: 115,
  sl: 98,
  sweep: 99,
  c2c: 102,
  confirmed: true,
  tracked: true,
  hit: {},
  entries: [{ model: 'fibo', dir: 1, top: 101.5, bot: 101, limit: 101, tShown: 2_500 }],
  ...over,
});

describe('CRT scan alerts', () => {
  it('keys are stable across passes and change with the state', () => {
    const a = crtScanAlert('Confirmed', setup())!;
    expect(crtScanAlert('Confirmed', setup({ sweep: 98.9 }))!.key).toBe(a.key);
    const b = crtScanAlert('Entry hit', setup())!;
    expect(b.key).not.toBe(a.key);
    expect(a.entry).toBe(101);
    expect(a.stop).toBe(98);
    expect(a.target).toBe(110);
    expect(crtScanAlert('Waiting', setup())).toBeUndefined();
  });
  it('alert line: strategy and stage filter', () => {
    const it1 = alertItemOf('CRT scan', 'binance|BTCUSDT', 'BTCUSDT', 900_000, '1H CRT', crtScanAlert('Confirmed', setup()));
    expect(strategyOfText(it1.text)).toBe('CRT');
    expect(eventOfText('CRT', it1.text)).toBe('setup');
    expect(it1.text).toMatch(/R:R/);
    expect(eventOfText('CRT', alertItemOf('CRT scan', 'm|X', 'X', 1, '1H CRT', crtScanAlert('Unconfirmed', setup())).text)).toBe('setup');
    expect(eventOfText('CRT', alertItemOf('CRT scan', 'm|X', 'X', 1, '1H CRT', crtScanAlert('Entry hit', setup())).text)).toBe('entry');
    expect(eventOfText('CRT', alertItemOf('CRT scan', 'm|X', 'X', 1, '1H CRT', crtScanAlert('TP1', setup())).text)).toBe('exit');
    expect(eventOfText('CRT', alertItemOf('CRT scan', 'm|X', 'X', 1, '1H CRT', crtScanAlert('SL', setup())).text)).toBe('exit');
  });
});

describe('MSNR scan alerts', () => {
  const sig = { t: 5_000, dir: -1 as const, kind: 'reject' as const, level: 'QML', price: 50, ago: 0, plan: { entry: 50, stop: 51, tp1: 48, tp2: 46.5, score: 5 } };
  it('fresh A+ signal is live, old or weak is not; key ignores the age', () => {
    const a = msnrScanAlert({ sig, recent: 3 })!;
    expect(a.live).toBe(true);
    expect(msnrScanAlert({ sig: { ...sig, ago: 2 }, recent: 3 })!.key).toBe(a.key);
    expect(msnrScanAlert({ sig: { ...sig, ago: 5 }, recent: 3 })!.live).toBe(false);
    expect(msnrScanAlert({ sig: { ...sig, plan: { ...sig.plan, score: 3 } }, recent: 3 })!.live).toBe(false);
    expect(msnrScanAlert({ sig: { ...sig, kind: 'break', plan: undefined }, recent: 3 })!.live).toBe(false);
  });
  it('QM trade wins over the signal and changes key by state', () => {
    const qm = { t: 4_000, dir: 1 as const, state: 'waiting' as const, avg: 10, stop: 9, tp2: 13.5 };
    const w = msnrScanAlert({ sig, qm, recent: 3 })!;
    const o = msnrScanAlert({ sig, qm: { ...qm, state: 'open' }, recent: 3 })!;
    expect(w.dir).toBe(1);
    expect(o.key).not.toBe(w.key);
    const txt = (c: ReturnType<typeof msnrScanAlert>) => alertItemOf('MSNR scan', 'k|EURUSD', 'EURUSD', 3_600_000, '1H', c).text;
    expect(strategyOfText(txt(w))).toBe('MSNR');
    expect(eventOfText('MSNR', txt(w))).toBe('setup');
    expect(eventOfText('MSNR', txt(o))).toBe('entry');
    expect(eventOfText('MSNR', txt(msnrScanAlert({ qm: { ...qm, state: 'tp2' }, recent: 3 })))).toBe('exit');
    expect(eventOfText('MSNR', txt(msnrScanAlert({ qm: { ...qm, state: 'sl' }, recent: 3 })))).toBe('exit');
    expect(eventOfText('MSNR', txt(msnrScanAlert({ sig, recent: 3 })))).toBe('setup');
    expect(msnrScanAlert({ qm: { ...qm, state: 'missed' }, recent: 3 })).toBeUndefined();
  });
});

describe('scan dedupe', () => {
  it('never repeats a setup stage, also when a market goes back to it', () => {
    const mem = newScanMemory();
    const it = (key: string) => ({ market: 'binance|BTCUSDT', key, live: true });
    expect(scanAlertsDue(mem, [it('a')], false)).toHaveLength(0); // first sighting on desktop: history
    expect(scanAlertsDue(mem, [it('a')], false)).toHaveLength(0);
    expect(scanAlertsDue(mem, [it('b')], false)).toHaveLength(1);
    expect(scanAlertsDue(mem, [it('b')], false)).toHaveLength(0);
    expect(scanAlertsDue(mem, [it('a')], false)).toHaveLength(0);
    expect(scanAlertsDue(mem, [it('b')], false)).toHaveLength(0);
    expect(scanAlertsDue(newScanMemory(), [it('a')], true)).toHaveLength(1); // web: live first sighting alerts
  });
});
