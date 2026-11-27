import { describe, expect, it } from 'vitest';
import { CRT_SCAN_SHOW, crtScanShowOf, crtScanShows, CrtScanShowRow } from '../src/indicators/crtScanShow';
import { ICC_SCAN_SHOW, iccScanShowOf, iccScanShows, IccScanHit, IccScanStage } from '../src/indicators/iccScan';
import { ENGULF_SCAN_SHOW, engulfScanShowOf, engulfScanShows, EngulfScanHit, EngulfScanStage } from '../src/indicators/engulfingBarScan';
import { SNIPER_SCAN_SHOW, sniperScanShowOf, sniperScanShows, SniperScanHit, SniperScanStage } from '../src/indicators/sniperDemandScan';
import { SWEEPS_SCAN_SHOW, sweepsScanShowOf, sweepsScanShows, SweepsScanHit, SweepsScanStage } from '../src/indicators/sweepsIfvgScan';

/** The keys a filter lists out of a set of named rows. */
const pick = <R, K extends string>(rows: Record<string, R>, f: (r: R, k: K) => boolean, k: K) => Object.keys(rows).filter((n) => f(rows[n], k));

describe('CRT Pro scan Show filter', () => {
  const row = (state: CrtScanShowRow['state'], extra: Partial<CrtScanShowRow> = {}): CrtScanShowRow => ({ state, setup: { dir: 1 }, ...extra });
  const rows: Record<string, CrtScanShowRow> = {
    unc: row('Unconfirmed', { setup: { dir: -1 } }),
    conf: row('Confirmed', { confAgo: 0, zones: [{ e: { model: 'fibo' }, distAtr: 0.5 }] }),
    confOld: row('Confirmed', { confAgo: 3, zones: [{ e: { model: 'ifvg' }, distAtr: 2 }] }),
    entry: row('Entry hit', { setup: { dir: -1 } }),
    tp1: row('TP1'),
    tp3: row('TP3', { zones: [{ e: { model: 'fibo' }, distAtr: 0.1 }] }),
    sl: row('SL'),
    wait: row('Waiting'),
    err: {},
  };
  it('cumulative rule depths', () => {
    expect(pick(rows, crtScanShows, 'any')).toEqual(['unc', 'conf', 'confOld', 'entry', 'tp1', 'tp3', 'sl', 'wait']);
    expect(pick(rows, crtScanShows, 'live')).toEqual(['unc', 'conf', 'confOld', 'entry', 'tp1']);
    expect(pick(rows, crtScanShows, 'confirmed')).toEqual(['conf', 'confOld', 'entry', 'tp1']);
    expect(pick(rows, crtScanShows, 'entry')).toEqual(['entry', 'tp1']);
    expect(pick(rows, crtScanShows, 'tp')).toEqual(['tp1']);
    expect(pick(rows, crtScanShows, 'unconfirmed')).toEqual(['unc']);
    expect(pick(rows, crtScanShows, 'fresh')).toEqual(['conf']);
    expect(pick(rows, crtScanShows, 'near')).toEqual(['conf']);
  });
  it('side and waiting entry model (live only)', () => {
    expect(pick(rows, crtScanShows, 'long')).toEqual(['conf', 'confOld', 'tp1']);
    expect(pick(rows, crtScanShows, 'short')).toEqual(['unc', 'entry']);
    expect(pick(rows, crtScanShows, 'fibo')).toEqual(['conf']);
    expect(pick(rows, crtScanShows, 'ifvg')).toEqual(['confOld']);
    expect(pick(rows, crtScanShows, 'golden')).toEqual([]);
  });
  it('unknown stored choice falls back to Every asset', () => {
    expect(crtScanShowOf('bogus')).toBe('any');
    expect(crtScanShowOf('tp')).toBe('tp');
    expect(CRT_SCAN_SHOW[0]).toEqual(['any', 'Every asset']);
  });
});

describe('ICC scan Show filter', () => {
  const hit = (stage: IccScanStage, dir: 1 | -1 = 1) => ({ stage, setup: stage === 'none' ? undefined : { dir } }) as unknown as IccScanHit;
  const rows: Record<string, IccScanHit | undefined> = { open: hit('open', -1), ready: hit('ready'), corr: hit('correction', -1), ind: hit('indication'), done: hit('done'), none: hit('none'), err: undefined };
  it('cumulative rule depths', () => {
    expect(pick(rows, iccScanShows, 'all')).toEqual(Object.keys(rows));
    expect(pick(rows, iccScanShows, 'live')).toEqual(['open', 'ready', 'corr', 'ind']);
    expect(pick(rows, iccScanShows, 'corr')).toEqual(['open', 'ready', 'corr']);
    expect(pick(rows, iccScanShows, 'actionable')).toEqual(['open', 'ready']);
    expect(pick(rows, iccScanShows, 'open')).toEqual(['open']);
  });
  it('side (live only)', () => {
    expect(pick(rows, iccScanShows, 'long')).toEqual(['ready', 'ind']);
    expect(pick(rows, iccScanShows, 'short')).toEqual(['open', 'corr']);
  });
  it('unknown stored choice falls back to Every asset', () => {
    expect(iccScanShowOf(undefined)).toBe('all');
    expect(iccScanShowOf('corr')).toBe('corr');
    expect(ICC_SCAN_SHOW[0]).toEqual(['all', 'Every asset']);
  });
});

describe('EB Play scan Show filter', () => {
  const hit = (stage: EngulfScanStage, dir: 1 | -1 = 1) => ({ stage, setup: stage === 'none' ? undefined : { dir } }) as unknown as EngulfScanHit;
  const rows: Record<string, EngulfScanHit | undefined> = { open: hit('open', -1), pend: hit('pending'), done: hit('done'), none: hit('none'), err: undefined };
  it('rule depths and side', () => {
    expect(pick(rows, engulfScanShows, 'all')).toEqual(Object.keys(rows));
    expect(pick(rows, engulfScanShows, 'live')).toEqual(['open', 'pend']);
    expect(pick(rows, engulfScanShows, 'open')).toEqual(['open']);
    expect(pick(rows, engulfScanShows, 'long')).toEqual(['pend']);
    expect(pick(rows, engulfScanShows, 'short')).toEqual(['open']);
    expect(engulfScanShowOf('x')).toBe('all');
    expect(ENGULF_SCAN_SHOW[0]).toEqual(['all', 'Every asset']);
  });
});

describe('Sniper 50% scan Show filter', () => {
  const hit = (stage: SniperScanStage, dir: 1 | -1 = 1) => ({ stage, setup: stage === 'none' ? undefined : { dir } }) as unknown as SniperScanHit;
  const rows: Record<string, SniperScanHit | undefined> = { open: hit('open'), pend: hit('pending', -1), done: hit('done', -1), none: hit('none'), err: undefined };
  it('rule depths and side', () => {
    expect(pick(rows, sniperScanShows, 'all')).toEqual(Object.keys(rows));
    expect(pick(rows, sniperScanShows, 'live')).toEqual(['open', 'pend']);
    expect(pick(rows, sniperScanShows, 'open')).toEqual(['open']);
    expect(pick(rows, sniperScanShows, 'long')).toEqual(['open']);
    expect(pick(rows, sniperScanShows, 'short')).toEqual(['pend']);
    expect(sniperScanShowOf(42)).toBe('all');
    expect(SNIPER_SCAN_SHOW[0]).toEqual(['all', 'Every asset']);
  });
});

describe('Sweeps + IFVG scan Show filter', () => {
  const sw = (dir: 1 | -1, mode: 'wick' | 'retest') => ({ dir, mode });
  const hit = (stage: SweepsScanStage, dir: 1 | -1 = 1, mode: 'wick' | 'retest' = 'wick') =>
    (stage === 'armed' ? { stage, sweep: sw(dir, mode) } : stage === 'none' ? { stage } : { stage, signal: { dir, sweep: sw(dir, mode) } }) as unknown as SweepsScanHit;
  const rows: Record<string, SweepsScanHit | undefined> = {
    open: hit('open', -1, 'retest'),
    pend: hit('pending', 1, 'wick'),
    armed: hit('armed', -1, 'wick'),
    done: hit('done', 1, 'retest'),
    none: hit('none'),
    err: undefined,
  };
  it('cumulative rule depths', () => {
    expect(pick(rows, sweepsScanShows, 'all')).toEqual(Object.keys(rows));
    expect(pick(rows, sweepsScanShows, 'live')).toEqual(['open', 'pend', 'armed']);
    expect(pick(rows, sweepsScanShows, 'ifvg')).toEqual(['open', 'pend']);
    expect(pick(rows, sweepsScanShows, 'open')).toEqual(['open']);
  });
  it('sweep type and side (live only)', () => {
    expect(pick(rows, sweepsScanShows, 'wick')).toEqual(['pend', 'armed']);
    expect(pick(rows, sweepsScanShows, 'retest')).toEqual(['open']);
    expect(pick(rows, sweepsScanShows, 'long')).toEqual(['pend']);
    expect(pick(rows, sweepsScanShows, 'short')).toEqual(['open', 'armed']);
    expect(sweepsScanShowOf('live')).toBe('live');
    expect(sweepsScanShowOf('nope')).toBe('all');
    expect(SWEEPS_SCAN_SHOW[0]).toEqual(['all', 'Every asset']);
  });
});
