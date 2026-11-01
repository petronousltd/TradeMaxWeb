import { describe, expect, it } from 'vitest';
import { scanOpportunity } from '../src/setups/opportunity';
import type { Detector, SBar, SetupSignal } from '../src/setups/types';

const bars: SBar[] = Array.from({ length: 200 }, (_, i) => ({ t: i * 300_000, o: 100, h: 101, l: 99, c: 100, v: 1 }));
const sig = (barIdx: number, state: SetupSignal['state'], dir: SetupSignal['dir'] = 'long'): SetupSignal => ({
  id: `x:${dir}:${barIdx}`,
  detector: 'x',
  dir,
  state,
  score: 50,
  entry: { type: 'market', price: 100 },
  stop: 98,
  targets: [104],
  reasons: [],
  how: '',
  invalidation: '',
  management: '',
  barTime: bars[barIdx].t,
});
const det = (out: () => SetupSignal[]): Detector => ({ id: 'x', name: 'X', family: 'test', summary: '', style: [], risk: 'normal' as never, minBars: 50, params: [], detect: out });
const o = { symbol: 'R_100', venue: 'deriv', tfMs: 300_000, tick: 0.01 };

describe('scanOpportunity (Verified strategies scanner)', () => {
  it('reports a signal triggered within the lookback, newest first', () => {
    const r = scanOpportunity(det(() => [sig(190, 'triggered', 'short'), sig(197, 'triggered')]), bars, o);
    expect(r).toMatchObject({ state: 'triggered', dir: 'long', entry: 100, stop: 98, target: 104, barsAgo: 2 });
  });
  it('ignores old signals and falls back to a forming setup', () => {
    expect(scanOpportunity(det(() => [sig(189, 'triggered')]), bars, o).state).toBe('none');
    expect(scanOpportunity(det(() => [sig(189, 'triggered'), sig(199, 'forming', 'short')]), bars, o)).toMatchObject({ state: 'forming', dir: 'short', barsAgo: 0 });
  });
  it('a detector error or too few candles is reported, not thrown', () => {
    expect(scanOpportunity(det(() => { throw new Error('boom'); }), bars, o)).toMatchObject({ state: 'none', error: 'boom' });
    expect(scanOpportunity(det(() => []), bars.slice(0, 20), o).error).toMatch(/needs 50/);
  });
});
