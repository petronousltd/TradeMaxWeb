import { describe, expect, it } from 'vitest';
import type { DrtStatus } from '../src/indicators/drt';
import type { OrbDay } from '../src/indicators/nyOrbFvg';
import type { CdxStatus } from '../src/indicators/cdx';
import type { RocScanStatus } from '../src/indicators/library';
import type { FactorRow } from '../src/indicators/strategies151';
import type { ToolSummary } from '../src/indicators/toolScan';
import type { ScanIdea } from '../src/ui/tmScannerMount';
import {
  cdxScanShows, cdxStage, DRT_HHLL_SCAN_SHOW, DRT_PRED_SCAN_SHOW, drtScanShows, FACTOR_SCAN_SHOW, orbScanShows, PredShowRow, rocScanShows, ShowDefs,
  showSelectHtml, showsRow, tmScanShows, toolScanStageShows, toolStage, validShow,
} from '../src/ui/scanShowSets';

/** The names of the rows a choice lists. */
const pick = <T,>(defs: ShowDefs<T>, rows: Record<string, T>, key: string) => Object.keys(rows).filter((n) => showsRow(defs, key, rows[n]));

describe('shared helpers', () => {
  const defs: ShowDefs<number> = [['big', 'Big', (x) => x > 5]];
  it('unknown / missing keys fall back to Every asset', () => {
    expect(validShow(defs, 'big')).toBe('big');
    expect(validShow(defs, 'gone')).toBe('all');
    expect(validShow(defs, null)).toBe('all');
    expect(showsRow(defs, 'all', 1)).toBe(true);
    expect(showsRow(defs, 'big', 1)).toBe(false);
    expect(showsRow(defs, 'gone', 1)).toBe(true);
  });
  it('select lists Every asset first and marks the choice', () => {
    const h = showSelectHtml('x', defs, 'big');
    expect(h).toContain('data-x="show"');
    expect(h.indexOf('value="all"')).toBeLessThan(h.indexOf('value="big"'));
    expect(h).toContain('value="big" selected');
    expect(showSelectHtml('x', defs, 'gone')).toContain('value="all" selected');
  });
});

describe('TM scanners', () => {
  const idea = (state: ScanIdea['state'], extra: Partial<ScanIdea> = {}): ScanIdea => ({ state, reasons: [], grade: 'B', tested: '', ...extra });
  it('Confluence: location → trigger, setup / active / watch, long / short', () => {
    const d = tmScanShows('conf');
    const rows = { none: idea('none'), watch: idea('watch'), setup: idea('setup', { dir: 1 }), active: idea('active', { dir: -1 }) };
    expect(pick(d, rows, 'all')).toEqual(['none', 'watch', 'setup', 'active']);
    expect(pick(d, rows, 'loc')).toEqual(['watch', 'setup', 'active']);
    expect(pick(d, rows, 'trig')).toEqual(['setup', 'active']);
    expect(pick(d, rows, 'setup')).toEqual(['setup']);
    expect(pick(d, rows, 'active')).toEqual(['active']);
    expect(pick(d, rows, 'watch')).toEqual(['watch']);
    expect(pick(d, rows, 'long')).toEqual(['setup']);
    expect(pick(d, rows, 'short')).toEqual(['active']);
    expect(validShow(d, 'vah')).toBe('all');
  });
  it('VP Suite: value-area level tags', () => {
    const d = tmScanShows('vp');
    const rows = {
      vah: idea('watch', { level: { name: 'VAH', price: 1 } }),
      val: idea('setup', { dir: 1, level: { name: 'VAL', price: 1 } }),
      ppoc: idea('active', { dir: -1, level: { name: 'pPOC', price: 1 } }),
      none: idea('none', { level: { name: 'VAH', price: 1 } }),
    };
    expect(pick(d, rows, 'vah')).toEqual(['vah']);
    expect(pick(d, rows, 'val')).toEqual(['val']);
    expect(pick(d, rows, 'poc')).toEqual(['ppoc']);
  });
  it('Structure Pro: BOS / CHoCH and TP1 hit', () => {
    const d = tmScanShows('sp');
    const rows = {
      watchBos: idea('watch', { level: { name: 'BOS level', price: 1 } }),
      setupChoch: idea('setup', { dir: 1, reasons: ['CHoCH up through 1.2 with the bullish ribbon'] }),
      activeTp: idea('active', { dir: -1, reasons: ['BOS down through 1.1 with the bearish ribbon', 'TP hits 1/3 (stop at break-even)'] }),
      activeNoTp: idea('active', { dir: -1, reasons: ['BOS down', 'TP hits 0/3'] }),
    };
    expect(pick(d, rows, 'bos')).toEqual(['watchBos', 'activeTp', 'activeNoTp']);
    expect(pick(d, rows, 'choch')).toEqual(['setupChoch']);
    expect(pick(d, rows, 'tp1')).toEqual(['activeTp']);
  });
});

describe('Tool scan stage', () => {
  const t = (x: Partial<ToolSummary>): ToolSummary => ({ fresh: true, age: 0, dir: 1, head: '', lines: [], ...x });
  const box = { entry: 1, stop: 0.9, target: 1.2, live: false };
  it('ranks fresh → plan priced → open', () => {
    expect(toolStage(undefined)).toBe(0);
    expect(toolStage(t({ fresh: false, box, state: 'open +1R' }))).toBe(0);
    expect(toolStage(t({ state: 'forming' }))).toBe(1);
    expect(toolStage(t({ box, state: 'waiting for the entry' }))).toBe(2);
    expect(toolStage(t({ box: { ...box, live: true }, state: 'open +0.40R' }))).toBe(3);
    expect(toolStage(t({ box, state: 'open' }))).toBe(3);
  });
  it('filters the listed fresh tools', () => {
    const forming = t({ state: 'forming' });
    const waiting = t({ box, state: 'waiting for the entry' });
    const open = t({ box, state: 'open' });
    expect(toolScanStageShows([forming], 'any')).toBe(true);
    expect(toolScanStageShows([], 'any')).toBe(false);
    expect(toolScanStageShows([forming], 'plan')).toBe(false);
    expect(toolScanStageShows([forming, waiting], 'plan')).toBe(true);
    expect(toolScanStageShows([open], 'plan')).toBe(true);
    expect(toolScanStageShows([open], 'pending')).toBe(false);
    expect(toolScanStageShows([waiting], 'pending')).toBe(true);
    expect(toolScanStageShows([waiting], 'open')).toBe(false);
    expect(toolScanStageShows([waiting, open], 'open')).toBe(true);
  });
});

describe('DRT scan', () => {
  const range = (dir: 1 | -1, trigger?: 'raid' | 'rebalance') => ({ dir, trigger }) as unknown as NonNullable<DrtStatus['range']>;
  const rows: Record<string, DrtStatus> = {
    none: { kind: 'none' },
    setupRaid: { kind: 'setup', range: range(1, 'raid'), barsAgo: 2 },
    tradeReb: { kind: 'trade', range: range(-1, 'rebalance'), barsAgo: 1 },
    tp: { kind: 'recent', range: range(1), trade: { how: 'target', dir: 1 } as never, barsAgo: 3 },
    sl: { kind: 'recent', range: range(-1), trade: { how: 'stop', dir: -1 } as never, barsAgo: 3 },
  };
  it('reversal: cumulative depth, triggers, long / short', () => {
    const d = drtScanShows('reversal');
    expect(pick(d, rows, 'setup')).toEqual(['setupRaid', 'tradeReb']);
    expect(pick(d, rows, 'trade')).toEqual(['tradeReb']);
    expect(pick(d, rows, 'waiting')).toEqual(['setupRaid']);
    expect(pick(d, rows, 'recent')).toEqual(['tp', 'sl']);
    expect(pick(d, rows, 'tp')).toEqual(['tp']);
    expect(pick(d, rows, 'sl')).toEqual(['sl']);
    expect(pick(d, rows, 'raid')).toEqual(['setupRaid']);
    expect(pick(d, rows, 'rebalance')).toEqual(['tradeReb']);
    expect(pick(d, rows, 'long')).toEqual(['setupRaid']);
    expect(pick(d, rows, 'short')).toEqual(['tradeReb']);
  });
  it('continuation has no trigger choices (a saved one falls back to Every asset)', () => {
    const d = drtScanShows('continuation');
    expect(validShow(d, 'raid')).toBe('all');
    expect(validShow(d, 'trade')).toBe('trade');
  });
});

describe('DRT HH/LL scan', () => {
  const rg = (dir: 1 | -1, htfAt?: number[]) => ({ dir, hhll: dir === 1 ? 'HH' : 'LL', htfAt }) as unknown as NonNullable<DrtStatus['range']>;
  const rows: Record<string, DrtStatus> = {
    none: { kind: 'none' },
    aligned: { kind: 'setup', range: rg(1, [1, 1]) },
    noHtf: { kind: 'setup', range: rg(-1) },
    blocked: { kind: 'setup', range: rg(1, [1, -1]) },
    trade: { kind: 'trade', range: rg(-1, [-1]) },
    recent: { kind: 'recent', range: rg(1) },
  };
  it('range → HTF aligned → in trade', () => {
    const d = DRT_HHLL_SCAN_SHOW;
    expect(pick(d, rows, 'setup')).toEqual(['aligned', 'noHtf', 'blocked', 'trade']);
    expect(pick(d, rows, 'aligned')).toEqual(['aligned', 'noHtf', 'trade']);
    expect(pick(d, rows, 'trade')).toEqual(['trade']);
    expect(pick(d, rows, 'waiting')).toEqual(['aligned', 'noHtf']);
    expect(pick(d, rows, 'blocked')).toEqual(['blocked']);
    expect(pick(d, rows, 'recent')).toEqual(['recent']);
    expect(pick(d, rows, 'long')).toEqual(['aligned', 'blocked']);
    expect(pick(d, rows, 'short')).toEqual(['noHtf', 'trade']);
  });
});

describe('DRT Predictor scan', () => {
  const row = (kind: PredShowRow['st']['kind'], zone: string, extra: Partial<PredShowRow['st']> = {}, res: Partial<PredShowRow['res']> = {}): PredShowRow =>
    ({ res: { zone: { pct: 50, zone }, ...res }, st: { kind, ...extra } }) as PredShowRow;
  const rows = {
    plain: row('none', 'premium'),
    extreme: row('none', 'extreme discount'),
    watch: row('watch', 'extreme premium', { ob: { kind: 'bear', star: true, status: 'untouched' } }),
    signal: row('signal', 'premium', { signal: { dir: 1, at9: true, how: 'target' } }),
    trade: row('trade', 'extreme discount', { signal: { dir: 1, at9: false, how: 'open' } }),
    turn: row('none', 'discount', {}, { nineTurn: { i: 5, kind: 'low' } }),
  };
  it('extreme zone → OB → program → in trade', () => {
    const d = DRT_PRED_SCAN_SHOW;
    expect(pick(d, rows, 'zone')).toEqual(['extreme', 'watch', 'signal', 'trade']);
    expect(pick(d, rows, 'ob')).toEqual(['watch', 'signal', 'trade']);
    expect(pick(d, rows, 'program')).toEqual(['signal', 'trade']);
    expect(pick(d, rows, 'trade')).toEqual(['trade']);
    expect(pick(d, rows, 'watch')).toEqual(['watch']);
    expect(pick(d, rows, 'star')).toEqual(['watch']);
    expect(pick(d, rows, 'nine')).toEqual(['signal', 'turn']);
    expect(pick(d, rows, 'long')).toEqual(['signal', 'trade']);
    expect(pick(d, rows, 'short')).toEqual(['watch']);
  });
});

describe('9:00 FVG scalp scan', () => {
  const day = (status: OrbDay['status'], extra: Partial<OrbDay> = {}): OrbDay => ({ day: '2026-01-02', r0: 0, r1: 4, hi: 2, lo: 1, status, ...extra });
  const fvg = (dir: 1 | -1) => ({ dir, i: 6, top: 2.2, bot: 2.1 });
  const rows = {
    noTrade: day('no-trade'),
    waiting: day('waiting'),
    fvg: day('fvg', { fvg: fvg(-1) }),
    trade: day('trade', { fvg: fvg(1), trade: { dir: 1 } as never }),
    tp: day('done', { fvg: fvg(1), trade: { dir: 1, how: 'target' } as never }),
    sl: day('done', { fvg: fvg(-1), trade: { dir: -1, how: 'stop' } as never }),
  };
  it('range → FVG → entry → done', () => {
    const d = orbScanShows(true);
    expect(pick(d, rows, 'fvg')).toEqual(['fvg', 'trade', 'tp', 'sl']);
    expect(pick(d, rows, 'traded')).toEqual(['trade', 'tp', 'sl']);
    expect(pick(d, rows, 'trade')).toEqual(['trade']);
    expect(pick(d, rows, 'fvgwait')).toEqual(['fvg']);
    expect(pick(d, rows, 'waiting')).toEqual(['waiting']);
    expect(pick(d, rows, 'done')).toEqual(['tp', 'sl']);
    expect(pick(d, rows, 'tp')).toEqual(['tp']);
    expect(pick(d, rows, 'long')).toEqual(['trade']);
    expect(pick(d, rows, 'short')).toEqual(['fvg']);
    expect(orbScanShows(false).map(([k]) => k)).toEqual(d.map(([k]) => k));
  });
});

describe('CDX scan', () => {
  const st = (x: Partial<CdxStatus>): CdxStatus => ({ trend: 1, hot: false, rank: 1, ...x });
  const rows = {
    quiet: st({ last: { dir: 1, barsAgo: 9, score: 6 } }),
    sig: st({ last: { dir: -1, barsAgo: 1, score: 5 } }),
    weak: st({ last: { dir: 1, barsAgo: 0, score: 3 } }),
    oteFar: st({ ote: { dir: 1, level: 1, stop: 0.9, target: 1.2, distAtr: 3 } }),
    oteNear: st({ trend: -1, ote: { dir: -1, level: 1, stop: 1.1, target: 0.8, distAtr: 0.5 } }),
    oldTrade: st({ open: { dir: 1, entry: 1, stop: 0.9, t1: 1.1, t2: 1.2, r: 0.4, barsIn: 8 } }),
    newTrade: st({ trend: -1, open: { dir: 1, entry: 1, stop: 0.9, t1: 1.1, t2: 1.2, r: 0.1, barsIn: 1 } }),
  };
  it('signal → OTE limit → in trade', () => {
    const d = cdxScanShows(3, false);
    expect(cdxStage(rows.quiet, 3)).toBe(0);
    expect(pick(d, rows, 'sig')).toEqual(['sig', 'weak', 'oteFar', 'oteNear', 'oldTrade', 'newTrade']);
    expect(pick(d, rows, 'ote')).toEqual(['oteFar', 'oteNear', 'oldTrade', 'newTrade']);
    expect(pick(d, rows, 'near')).toEqual(['oteNear']);
    expect(pick(d, rows, 'trade')).toEqual(['oldTrade', 'newTrade']);
    expect(pick(d, rows, 'newtrade')).toEqual(['newTrade']);
    expect(pick(d, rows, 'conf')).toEqual(['sig']);
    expect(pick(d, rows, 'trend')).toEqual(['weak', 'oteFar', 'oteNear', 'oldTrade']);
    expect(pick(d, rows, 'long')).toEqual(['weak', 'oteFar', 'oldTrade', 'newTrade']);
    expect(pick(d, rows, 'short')).toEqual(['sig', 'oteNear']);
    // A wider fresh window makes the old signal fresh.
    expect(pick(cdxScanShows(10, true), rows, 'sig')).toContain('quiet');
  });
});

describe('ROC scan', () => {
  const st = (x: Partial<RocScanStatus>): RocScanStatus => ({ roc: 0, rising: true, zone: 'normal', hot: false, ...x });
  const rows = {
    old: st({ cross: { dir: 1, barsAgo: 8 } }),
    buy: st({ cross: { dir: 1, barsAgo: 1 }, div: { dir: 1, barsAgo: 0 } }),
    sell: st({ cross: { dir: -1, barsAgo: 0 }, div: { dir: 1, barsAgo: 2 } }),
    ob: st({ zone: 'overbought' }),
    os: st({ zone: 'oversold', div: { dir: -1, barsAgo: 1 } }),
  };
  it('cross / divergence / zones / sides', () => {
    const d = rocScanShows(3);
    expect(pick(d, rows, 'cross')).toEqual(['buy', 'sell']);
    expect(pick(d, rows, 'div')).toEqual(['buy', 'sell', 'os']);
    expect(pick(d, rows, 'both')).toEqual(['buy']);
    expect(pick(d, rows, 'ob')).toEqual(['ob']);
    expect(pick(d, rows, 'os')).toEqual(['os']);
    expect(pick(d, rows, 'long')).toEqual(['buy', 'sell', 'os']);
    expect(pick(d, rows, 'short')).toEqual(['sell', 'ob', 'os']);
    expect(pick(rocScanShows(10), rows, 'cross')).toEqual(['old', 'buy', 'sell']);
  });
});

describe('Factor scan', () => {
  const f = (decile: number, score: number, mom: number, maDist: number): FactorRow => ({ symbol: '', price: 1, mom, riskAdjMom: 0, vol: 0, ibs: 0, gap: 0, maDist, volChg: 0, clusterMR: 0, score, decile });
  const rows = { top: f(10, 0.9, 5, 3), hi: f(8, 0.4, -1, 2), mid: f(5, 0, 1, -1), lo: f(3, -0.4, -2, -3), bot: f(1, -0.9, -4, 1), none: f(0, 0, 0, 0) };
  it('deciles, trend and side', () => {
    const d = FACTOR_SCAN_SHOW;
    expect(pick(d, rows, 'd10')).toEqual(['top']);
    expect(pick(d, rows, 'top3')).toEqual(['top', 'hi']);
    expect(pick(d, rows, 'd1')).toEqual(['bot']);
    expect(pick(d, rows, 'bot3')).toEqual(['lo', 'bot']);
    expect(pick(d, rows, 'trendUp')).toEqual(['top']);
    expect(pick(d, rows, 'trendDn')).toEqual(['lo']);
    expect(pick(d, rows, 'long')).toEqual(['top', 'hi']);
    expect(pick(d, rows, 'short')).toEqual(['lo', 'bot']);
  });
});
