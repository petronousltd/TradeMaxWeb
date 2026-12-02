import { describe, expect, it } from 'vitest';
import type { CeOB } from '../src/indicators/confEntry';
import type { CdxStatus } from '../src/indicators/cdx';
import type { DrtCdxAgreement } from '../src/indicators/drtCdx';
import type { PredSignal } from '../src/indicators/drtPredictor';
import { confEntryAlert, drtCdxAlert } from '../src/indicators/scanAlertsB';
import { eventOfText, strategyOfText } from '../src/notify/rules';
import { alertItemOf, newScanMemory, scanAlertsDue } from '../src/ui/scanRuntime';

const H = 3_600_000;
/** Candle times of a scan; `shift` = how many newer candles closed since (the same setup is further back). */
const times = (n: number, shift = 0) => Array.from({ length: n }, (_, i) => (i + shift) * H);

const st = (over: Partial<CdxStatus> = {}): CdxStatus => ({ trend: 1, hot: true, rank: 0, ...over });
const ag = (over: Partial<DrtCdxAgreement>): DrtCdxAgreement =>
  ({ dir: 1, tier: 3, drt: { dir: 1, kind: 'zone', star: false, nine: false }, cdx: { dir: 1, kind: 'trade', st: st() }, rank: 0, ...over }) as DrtCdxAgreement;

describe('DRT × CDX scan alerts', () => {
  it('a CDX trade keeps its key while newer candles close, and its plan has R:R', () => {
    const a1 = ag({ cdx: { dir: 1, kind: 'trade', st: st({ open: { dir: 1, entry: 100, stop: 98, t1: 104, t2: 106, r: 0.5, barsIn: 2 } }) }, plan: { entry: 100, stop: 98, from: 'CDX trade', targets: [{ name: 'DRT 75', p: 106 }] } });
    const a2 = ag({ ...a1, cdx: { dir: 1, kind: 'trade', st: st({ open: { dir: 1, entry: 100, stop: 98, t1: 104, t2: 106, r: 0.9, barsIn: 5 } }) } });
    const t1 = times(200);
    const t2 = times(200, 3);
    const k1 = drtCdxAlert(a1, (i) => t1[i], t1.length)!;
    const k2 = drtCdxAlert(a2, (i) => t2[i], t2.length)!;
    expect(k1.key).toBe(k2.key);
    expect(k1.stage).toBe('in trade');
    expect(k1.live).toBe(true);
    const it1 = alertItemOf('DRT × CDX scan', 'binance|BTCUSDT', 'BTCUSDT', H, '1H', k1);
    expect(it1.text).toBe('DRT × CDX scan · BTCUSDT 1H · LONG in trade · entry 100.000 · SL 98.000 · TP 106.000 · R:R 3.0');
  });

  it('bias-only agreements are remembered, not alerted; a DRT program walks setup → TP hit', () => {
    expect(drtCdxAlert(ag({ tier: 1, cdx: { dir: 1, kind: 'trend', st: st() }, plan: { entry: 100, from: 'price', targets: [] } }), () => 0, 10)!.live).toBe(false);
    const sig = (how: PredSignal['how']): PredSignal => ({ dir: -1, i: 50, entry: 200, stop: 205, targets: [190], target: 190, at9: false, obI: 40, how });
    const mk = (how: PredSignal['how']) => ag({ dir: -1, tier: 3, drt: { dir: -1, kind: 'program', signal: sig(how), star: false, nine: false }, cdx: { dir: -1, kind: 'signal', st: st({ trend: -1, last: { dir: -1, barsAgo: 1, score: 5 } }) }, plan: { entry: 200, stop: 205, from: 'DRT program', targets: [] } });
    const ts = times(100);
    const open = drtCdxAlert(mk('open'), (i) => ts[i], 100)!;
    const tp = drtCdxAlert(mk('target'), (i) => ts[i], 100)!;
    expect(open.stage).toBe('in trade');
    expect(tp.stage).toBe('TP hit');
    expect(open.key).not.toBe(tp.key);
    expect(open.t).toBe(50 * H);
  });
});

const ob = (over: Partial<CeOB>): CeOB =>
  ({ module: 'OB', dir: 1, i: 30, vI: 33, top: 101, bot: 99, mid: 100, checks: { fvg: true, bos: true, engulf: true, zone: true }, valid: true, state: 'waiting', entry: 101, stop: 98.5, tp2: 108, rr: 2.8, ...over }) as CeOB;

describe('Conf. entry scan alerts', () => {
  const ts = times(120);
  const tOf = (i: number) => ts[i];
  it('one key per stage of the same setup', () => {
    const w = confEntryAlert(ob({}), tOf)!;
    const e = confEntryAlert(ob({ state: 'entered', entryI: 40, fill: 101 }), tOf)!;
    const tp = confEntryAlert(ob({ state: 'entered', entryI: 40, fill: 101, outcome: { r: 2.8, how: 'tp2', exitI: 60 } }), tOf)!;
    const sl = confEntryAlert(ob({ state: 'entered', entryI: 40, fill: 101, outcome: { r: -1, how: 'sl', exitI: 60 } }), tOf)!;
    expect([w.stage, e.stage, tp.stage, sl.stage]).toEqual(['limit waiting', 'in trade', 'TP hit', 'SL hit']);
    expect(new Set([w.key, e.key, tp.key, sl.key]).size).toBe(4);
    expect(confEntryAlert(ob({}), tOf)!.key).toBe(w.key);
    expect(confEntryAlert(ob({ valid: false }), tOf)).toBeUndefined();
    expect(confEntryAlert(ob({ state: 'expired' }), tOf)).toBeUndefined();
  });
});

describe('scan memory and rules', () => {
  it('never repeats an alert, also when a market goes back to an earlier stage', () => {
    const mem = newScanMemory();
    const it = (key: string, live = true) => ({ market: 'binance|ETHUSDT', key, live });
    expect(scanAlertsDue(mem, [it('a|waiting')], false)).toHaveLength(0); // first sight on desktop: history
    expect(scanAlertsDue(mem, [it('a|waiting')], false)).toHaveLength(0);
    expect(scanAlertsDue(mem, [it('a|open')], false)).toHaveLength(1);
    expect(scanAlertsDue(mem, [it('a|waiting')], false)).toHaveLength(0); // already sent before
    expect(scanAlertsDue(mem, [it('a|open')], false)).toHaveLength(0);
    expect(scanAlertsDue(mem, [it('b|watch', false)], false)).toHaveLength(0); // not live
    const web = newScanMemory();
    expect(scanAlertsDue(web, [it('a|open')], true)).toHaveLength(1); // web: live first sighting alerts
  });

  it('scanner alerts are their own strategies with stage ids', () => {
    const dc = 'DRT × CDX scan · BTCUSDT 1H · LONG in trade · entry 100 · SL 98 · TP 106 · R:R 3.0';
    const ce = 'Conf. entry scan · EURUSD 15m · SHORT limit waiting · entry 1.085 · SL 1.087 · TP 1.08 · R:R 2.5';
    expect(strategyOfText(dc)).toBe('DRT × CDX');
    expect(strategyOfText(ce)).toBe('Conf. entry');
    expect(eventOfText('DRT × CDX', dc)).toBe('entry');
    expect(eventOfText('Conf. entry', ce)).toBe('setup');
    expect(eventOfText('Conf. entry', 'Conf. entry scan · EURUSD 15m · SHORT TP hit · entry 1.085 · SL 1.087 · TP 1.08')).toBe('exit');
    expect(eventOfText('Conf. entry', 'Conf. entry scan · EURUSD 15m · LONG SL hit · entry 1.085 · SL 1.08 · TP 1.09')).toBe('exit');
    // A plain DRT chart alert stays DRT.
    expect(strategyOfText('DRT · NQ · BUY @ 100 · SL 98')).toBe('DRT');
  });
});
