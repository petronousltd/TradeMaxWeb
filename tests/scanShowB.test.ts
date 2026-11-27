import { describe, expect, it } from 'vitest';
import {
  CE_SCAN_SHOW,
  ceScanShows,
  ceShowIsLe,
  DC_SCAN_SHOW,
  dcScanShows,
  dcShowOfTier,
  LIQ_SCAN_SHOW,
  liqScanShows,
  liqStage,
  MSNR_SCAN_SHOW,
  msnrScanShows,
  MsnrShowRow,
  REV_SCAN_SHOW,
  revScanShows,
  showKey,
  SPIKE_SCAN_SHOW,
  spikeScanShows,
} from '../src/indicators/scanShowFilters';
import type { MarketAnalysis } from '../src/indicators/liquidityBehaviour';
import type { ReversalStatus } from '../src/indicators/reversalPack';

const keys = (l: ReadonlyArray<readonly [string, string]>) => l.map(([k]) => k);

describe('showKey', () => {
  it('keeps a known choice and turns an unknown / missing one into the fallback', () => {
    expect(showKey(MSNR_SCAN_SHOW, 'aplus5', 'every')).toBe('aplus5');
    expect(showKey(MSNR_SCAN_SHOW, 'gone', 'every')).toBe('every');
    expect(showKey(MSNR_SCAN_SHOW, undefined, 'every')).toBe('every');
    expect(showKey(SPIKE_SCAN_SHOW, 42, 'all')).toBe('all');
  });
  it('every list starts with "Every …" and has unique keys and long / short', () => {
    for (const l of [MSNR_SCAN_SHOW, LIQ_SCAN_SHOW, CE_SCAN_SHOW, REV_SCAN_SHOW, SPIKE_SCAN_SHOW, DC_SCAN_SHOW]) {
      expect(l[0][1]).toMatch(/^Every/);
      expect(new Set(keys(l)).size).toBe(l.length);
      expect(keys(l)).toEqual(expect.arrayContaining(['long', 'short']));
    }
  });
});

describe('MSNR scan Show', () => {
  const C = { recent: 3, near: 0.5, type: 'all' as const };
  const sig = (score: number, dir = 1, ago = 1, kind = 'reject'): MsnrShowRow['sig'] => ({ L: { type: 'RBS' }, s: { dir, kind }, ago, plan: { score } });
  it('cumulative A+ score depth', () => {
    const r5: MsnrShowRow = { sig: sig(5) };
    expect(msnrScanShows(r5, 'every', C)).toBe(true);
    expect(msnrScanShows(r5, 'signals', C)).toBe(true);
    expect(msnrScanShows(r5, 'aplus4', C)).toBe(true);
    expect(msnrScanShows(r5, 'aplus5', C)).toBe(true);
    expect(msnrScanShows(r5, 'aplus6', C)).toBe(false);
    expect(msnrScanShows({ sig: sig(6) }, 'aplus6', C)).toBe(true);
    // Outside the fresh window: no longer a fresh signal.
    expect(msnrScanShows({ sig: sig(6, 1, 9) }, 'signals', C)).toBe(false);
    expect(msnrScanShows({}, 'every', C)).toBe(true);
    expect(msnrScanShows({}, 'any', C)).toBe(false);
  });
  it('level type, fresh level and confluence', () => {
    const r: MsnrShowRow = { above: { L: { state: 'fresh', type: 'QML' }, dist: 0.3 }, conf: { types: ['A', 'V'], dist: 0.5 } };
    expect(msnrScanShows(r, 'near', C)).toBe(true);
    expect(msnrScanShows(r, 'near', { ...C, type: 'RBS' })).toBe(false);
    expect(msnrScanShows(r, 'confluence', C)).toBe(true);
    expect(msnrScanShows(r, 'confluence', { ...C, type: 'QML' })).toBe(false);
    expect(msnrScanShows(r, 'any', C)).toBe(true);
  });
  it('QM box stages and the entry-mode trade', () => {
    const r: MsnrShowRow = { qm: [{ stage: 'forming' }] };
    expect(msnrScanShows(r, 'qm', C)).toBe(true);
    expect(msnrScanShows(r, 'qmForming', C)).toBe(true);
    expect(msnrScanShows(r, 'qmNew', C)).toBe(false);
    expect(msnrScanShows({}, 'qmEntry', { ...C, trade: { state: 'waiting', dir: -1 } })).toBe(true);
    expect(msnrScanShows({}, 'qmOpen', { ...C, trade: { state: 'waiting', dir: -1 } })).toBe(false);
    expect(msnrScanShows({}, 'qmOpen', { ...C, trade: { state: 'open', dir: -1 } })).toBe(true);
    expect(msnrScanShows({}, 'qmEntry', { ...C, trade: { state: 'sl', dir: -1 } })).toBe(false);
  });
  it('long / short from a fresh signal (not a BREAK) or a live QM trade', () => {
    expect(msnrScanShows({ sig: sig(2, 1) }, 'long', C)).toBe(true);
    expect(msnrScanShows({ sig: sig(2, 1) }, 'short', C)).toBe(false);
    expect(msnrScanShows({ sig: sig(0, -1, 0, 'break') }, 'short', C)).toBe(false);
    expect(msnrScanShows({}, 'short', { ...C, trade: { state: 'open', dir: -1 } })).toBe(true);
    expect(msnrScanShows({}, 'short', { ...C, trade: { state: 'tp2', dir: -1 } })).toBe(false);
  });
});

describe('Liquidity scan Show', () => {
  const A = (kind: 'wait' | 'watch' | 'plan', stage?: 'armed' | 'open', dir?: 1 | -1, htf = 0) => ({ action: { kind, stage, dir, headline: '', steps: [] }, htf }) as Pick<MarketAnalysis, 'action' | 'htf'>;
  it('stages WAIT < WATCH < ARMED < PLAN, cumulative', () => {
    const wait = A('wait'), watch = A('watch'), armed = A('watch', 'armed', 1), plan = A('plan', 'open', -1);
    expect([wait, watch, armed, plan].map(liqStage)).toEqual([0, 1, 2, 3]);
    expect([wait, watch, armed, plan].map((a) => liqScanShows(a, 'every'))).toEqual([true, true, true, true]);
    expect([wait, watch, armed, plan].map((a) => liqScanShows(a, 'watch'))).toEqual([false, true, true, true]);
    expect([wait, watch, armed, plan].map((a) => liqScanShows(a, 'armed'))).toEqual([false, false, true, true]);
    expect([wait, watch, armed, plan].map((a) => liqScanShows(a, 'plan'))).toEqual([false, false, false, true]);
    expect(liqScanShows(undefined, 'every')).toBe(true);
    expect(liqScanShows(undefined, 'watch')).toBe(false);
  });
  it('side and HTF only for ARMED / PLAN', () => {
    expect(liqScanShows(A('watch', 'armed', 1), 'long')).toBe(true);
    expect(liqScanShows(A('plan', 'open', -1), 'long')).toBe(false);
    expect(liqScanShows(A('plan', 'open', -1), 'short')).toBe(true);
    expect(liqScanShows(A('wait', undefined, 1), 'long')).toBe(false);
    expect(liqScanShows(A('plan', 'open', 1, 1), 'withHtf')).toBe(true);
    expect(liqScanShows(A('plan', 'open', 1, -1), 'withHtf')).toBe(false);
    expect(liqScanShows(A('plan', 'open', 1, 0), 'withHtf')).toBe(false);
  });
});

describe('APA (Conf. entry) scan Show', () => {
  const C = { near: 1, recent: 3 };
  const waiting = { ob: { state: 'waiting', dir: 1, module: 'OB' }, dist: 0.5, pos: 0.3, leg: { dir: 1 } };
  const inTrade = { ob: { state: 'entered', dir: -1, module: 'AOL' }, touchedAgo: 2 };
  const closed = { ob: { state: 'entered', dir: 1, outcome: { r: 1 } }, touchedAgo: 9 };
  it('rule depth: zone → valid setup waiting → near → in trade', () => {
    expect(ceScanShows(waiting, 'zone', C)).toBe(true);
    expect(ceScanShows(waiting, 'waiting', C)).toBe(true);
    expect(ceScanShows(waiting, 'near', C)).toBe(true);
    expect(ceScanShows({ ...waiting, dist: 3 }, 'near', C)).toBe(false);
    expect(ceScanShows(waiting, 'inTrade', C)).toBe(false);
    expect(ceScanShows(inTrade, 'inTrade', C)).toBe(true);
    expect(ceScanShows(inTrade, 'touched', C)).toBe(true);
    expect(ceScanShows(closed, 'any', C)).toBe(false);
    expect(ceScanShows(closed, 'every', C)).toBe(true);
    expect(ceScanShows(closed, 'inTrade', C)).toBe(false);
  });
  it('module, side and LE', () => {
    expect(ceScanShows(waiting, 'modOB', C)).toBe(true);
    expect(ceScanShows(inTrade, 'modOB', C)).toBe(false);
    expect(ceScanShows(inTrade, 'modAOL', C)).toBe(true);
    expect(ceScanShows(waiting, 'long', C)).toBe(true);
    expect(ceScanShows(inTrade, 'short', C)).toBe(true);
    expect(ceScanShows(closed, 'long', C)).toBe(false);
    const le = { le: { state: 'waiting', dir: 1, module: 'LE' }, leDist: 0.4, leAgo: 1 };
    expect(ceScanShows(le, 'le', C)).toBe(true);
    expect(ceScanShows(le, 'leNear', C)).toBe(true);
    expect(ceScanShows(le, 'leNew', C)).toBe(true);
    expect(ceScanShows(le, 'waiting', C)).toBe(false); // the APA choices look at the newest APA setup, not the LE one
    expect(ceShowIsLe('le') && ceShowIsLe('leIn') && !ceShowIsLe('long')).toBe(true);
  });
});

describe('Reversal scan Show', () => {
  const st = (kind: ReversalStatus['kind'], extra: Partial<ReversalStatus> = {}): ReversalStatus => ({ kind, price: 1, ...extra });
  it('setup → active depth, recent outcomes and side', () => {
    const none = st('none', { dir: 1 }), recent = st('recent', { dir: -1, barsAgo: 4, outcome: 'target' }), setup = st('setup', { dir: 1 }), active = st('active', { dir: -1, barsAgo: 0 });
    const all = [none, recent, setup, active];
    expect(all.map((s) => revScanShows(s, 'every'))).toEqual([true, true, true, true]);
    expect(all.map((s) => revScanShows(s, 'signals'))).toEqual([false, true, true, true]);
    expect(all.map((s) => revScanShows(s, 'setup'))).toEqual([false, false, true, true]);
    expect(all.map((s) => revScanShows(s, 'active'))).toEqual([false, false, false, true]);
    expect(all.map((s) => revScanShows(s, 'now'))).toEqual([false, false, false, true]);
    expect(all.map((s) => revScanShows(s, 'tp'))).toEqual([false, true, false, false]);
    expect(all.map((s) => revScanShows(s, 'sl'))).toEqual([false, false, false, false]);
    expect(all.map((s) => revScanShows(s, 'long'))).toEqual([false, false, true, false]);
    expect(all.map((s) => revScanShows(s, 'short'))).toEqual([false, true, false, true]);
    expect(revScanShows(undefined, 'every')).toBe(true);
    expect(revScanShows(undefined, 'signals')).toBe(false);
  });
});

describe('Spike Sniper scan Show', () => {
  const C = { near: 3 };
  it('zone ahead → near → signal now, side and family verdict', () => {
    const far = { fc: [{ dir: 1 as const, away: 8 }] };
    const near = { fc: [{ dir: -1 as const, away: -1.5 }] };
    const sig = { signal: { dir: 1 as const }, fc: [] };
    const nothing = { fc: [] };
    expect([nothing, far, near, sig].map((h) => spikeScanShows(h, 'all', C))).toEqual([true, true, true, true]);
    expect([nothing, far, near, sig].map((h) => spikeScanShows(h, 'zone', C))).toEqual([false, true, true, true]);
    expect([nothing, far, near, sig].map((h) => spikeScanShows(h, 'action', C))).toEqual([false, false, true, true]);
    expect([nothing, far, near, sig].map((h) => spikeScanShows(h, 'signal', C))).toEqual([false, false, false, true]);
    expect([nothing, far, near, sig].map((h) => spikeScanShows(h, 'long', C))).toEqual([false, false, false, true]);
    expect([nothing, far, near, sig].map((h) => spikeScanShows(h, 'short', C))).toEqual([false, false, true, false]);
    expect(spikeScanShows(undefined, 'edge', { near: 3, verdict: 'edge' })).toBe(true);
    expect(spikeScanShows(sig, 'edge', { near: 3, verdict: 'weak' })).toBe(false);
  });
});

describe('DRT × CDX scan Show', () => {
  const ag = (tier: 0 | 1 | 2 | 3, dir: -1 | 0 | 1, drtKind = 'zone', cdxKind = 'trend', nine = false) => ({ tier, dir, drt: { kind: drtKind, nine }, cdx: { kind: cdxKind } });
  it('tiers are cumulative; firing tags and side need agreement', () => {
    const t = [ag(0, 0), ag(1, 1), ag(2, -1, 'ob', 'ote'), ag(3, 1, 'program', 'trade', true)];
    expect(t.map((a) => dcScanShows(a, 'every'))).toEqual([true, true, true, true]);
    expect(t.map((a) => dcScanShows(a, 'tier1'))).toEqual([false, true, true, true]);
    expect(t.map((a) => dcScanShows(a, 'tier2'))).toEqual([false, false, true, true]);
    expect(t.map((a) => dcScanShows(a, 'tier3'))).toEqual([false, false, false, true]);
    expect(t.map((a) => dcScanShows(a, 'cdxTrade'))).toEqual([false, false, false, true]);
    expect(t.map((a) => dcScanShows(a, 'drtProgram'))).toEqual([false, false, false, true]);
    expect(t.map((a) => dcScanShows(a, 'nine'))).toEqual([false, false, false, true]);
    expect(t.map((a) => dcScanShows(a, 'long'))).toEqual([false, true, false, true]);
    expect(t.map((a) => dcScanShows(a, 'short'))).toEqual([false, false, true, false]);
    expect(dcScanShows(ag(0, 0, 'program', 'trade', true), 'cdxTrade')).toBe(false);
  });
  it('the old "show ★… and up" setting maps to a Show choice', () => {
    expect([1, 2, 3, undefined, 'x'].map(dcShowOfTier)).toEqual(['tier1', 'tier2', 'tier3', 'every', 'every']);
  });
});
