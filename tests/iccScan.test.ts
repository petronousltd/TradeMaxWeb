import { describe, expect, it } from 'vitest';
import type { AlcBar } from '../src/indicators/alchemist';
import { iccAlertText, iccScanBars, iccStageAlerts, iccStageKey, parseWatchlist } from '../src/indicators/iccScan';

const H1 = 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 13);
const mk = (rows: Array<[number, number, number, number]>): AlcBar[] => rows.map(([o, h, l, c], i) => ({ t: T0 + i * H1, o, h, l, c }));
// The same textbook long as tests/icc.test.ts: indication bar 11, correction 14, shift 20, entry 21 at 104, target 107 (bar 23).
const ROWS: Array<[number, number, number, number]> = [
  [100, 100.5, 99.5, 100], [100, 100.2, 98.5, 99], [99, 99.2, 97.8, 98], [98, 100, 97.9, 99.8], [99.8, 102, 99.5, 101.8],
  [101.8, 104.5, 101.5, 104], [104, 104.2, 102.5, 102.8], [102.8, 103, 101.6, 101.9], [101.9, 102.2, 101.2, 101.6],
  [101.6, 103.5, 101.5, 103.3], [103.3, 105.5, 103.2, 105.2], [105.2, 106.8, 105, 106.5], [106.5, 107, 106, 106.2],
  [106.2, 106.3, 104.8, 105], [105, 105.1, 103.5, 103.7], [103.7, 103.75, 103.2, 103.4], [103.4, 103.6, 102.8, 103],
  [103, 103.8, 102.9, 103.6], [103.6, 103.7, 102.6, 102.7], [102.7, 102.9, 102.3, 102.5], [102.5, 103.9, 102.4, 103.85],
  [103.85, 104.6, 103.8, 104.4], [104.4, 105.7, 104.3, 105.6], [105.6, 107.2, 105.5, 107],
];
const OPEN = { structMs: H1, align: 'off' as const, london: true, newYork: true, asia: true };
const upTo = (n: number) => mk(ROWS.slice(0, n));

describe('ICC scan — one row per asset', () => {
  it('walks the stages as the bars come in', () => {
    const ind = iccScanBars(upTo(13), OPEN);
    expect(ind.stage).toBe('indication');
    expect(ind.setup?.dir).toBe(1);
    expect(ind.at).toBe(T0 + 11 * H1);
    expect(ind.barsAgo).toBe(1);
    expect(ind.plan).toMatchObject({ entry: 104, target: 107, planned: true });
    expect(ind.plan?.stop).toBeUndefined(); // no correction swing yet

    const corr = iccScanBars(upTo(17), OPEN);
    expect(corr.stage).toBe('correction');
    expect(corr.at).toBe(T0 + 14 * H1);
    expect(corr.plan?.planned).toBe(true);
    expect(corr.plan!.stop!).toBeLessThan(102.8); // below the correction low so far

    const ready = iccScanBars(upTo(21), OPEN);
    expect(ready.stage).toBe('ready');
    expect(ready.at).toBe(T0 + 20 * H1);
    expect(ready.plan!.stop!).toBeLessThan(102.3);
    expect(ready.distLoiAtr).toBeGreaterThan(0);

    const open = iccScanBars(upTo(23), OPEN);
    expect(open.stage).toBe('open');
    expect(open.at).toBe(T0 + 21 * H1);
    expect(open.plan).toMatchObject({ entry: 104, half: 105.5, target: 107, planned: false });

    const done = iccScanBars(upTo(24), OPEN);
    expect(done.stage).toBe('done');
    expect(done.setup?.phase).toBe('win');
    expect(done.plan?.planned).toBe(false);
    expect(done.stats.trades).toBe(1);
  });

  it('reports no setup on a flat series', () => {
    const flat = Array.from({ length: 80 }, (_, i) => ({ t: T0 + i * H1, o: 100, h: 100.1, l: 99.9, c: 100 }));
    const h = iccScanBars(flat, OPEN);
    expect(h.stage).toBe('none');
    expect(h.setup).toBeUndefined();
    expect(h.price).toBe(100);
  });

  it('respects the session filter of the user settings', () => {
    // With every session off there is no continuation entry: the setup stays ready.
    const r = iccScanBars(upTo(23), { ...OPEN, asia: false, london: false, newYork: false });
    expect(r.stage).toBe('ready');
  });
});

describe('ICC scan — watchlist and alerts', () => {
  it('parses a free-text watchlist', () => {
    expect(parseWatchlist(' BTCUSDT, ETHUSDT;frxEURUSD\nR_100  BTCUSDT ')).toEqual(['BTCUSDT', 'ETHUSDT', 'frxEURUSD', 'R_100']);
    expect(parseWatchlist('  ')).toEqual([]);
  });

  it('alerts on stage changes only, never on the first sighting', () => {
    const seen = new Map<string, string>();
    const ind = iccScanBars(upTo(13), OPEN);
    const ready = iccScanBars(upTo(21), OPEN);
    const open = iccScanBars(upTo(23), OPEN);
    expect(iccStageAlerts(seen, [{ symbol: 'A', hit: ind }])).toEqual([]);
    expect(seen.get('A')).toBe(iccStageKey(ind));
    expect(iccStageAlerts(seen, [{ symbol: 'A', hit: ind }])).toEqual([]); // unchanged
    expect(iccStageAlerts(seen, [{ symbol: 'A', hit: ready }]).map((x) => x.hit.stage)).toEqual(['ready']);
    // 'open' level: a move to ready is recorded but not alerted, the fill is.
    const seen2 = new Map([['A', iccStageKey(ind)]]);
    expect(iccStageAlerts(seen2, [{ symbol: 'A', hit: ready }], 'open')).toEqual([]);
    expect(iccStageAlerts(seen2, [{ symbol: 'A', hit: open }], 'open').map((x) => x.symbol)).toEqual(['A']);
  });

  it('writes the alert line with side, stage and levels', () => {
    const txt = iccAlertText('BTCUSDT', '15m', iccScanBars(upTo(23), OPEN));
    expect(txt).toContain('BTCUSDT 15m');
    expect(txt).toContain('LONG');
    expect(txt).toContain('in trade');
    expect(txt).toContain('entry 104.000');
    expect(txt).toContain('target 107.000');
  });
});
