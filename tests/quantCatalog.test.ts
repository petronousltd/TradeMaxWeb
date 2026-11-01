import { describe, expect, it } from 'vitest';
import { CATALOG, catalogCounts, FAMILIES, REALITY_CHECK, searchCatalog } from '../src/quant/catalog';
import { strategyById } from '../src/quant/strategies';

const KNOWN_TABS = [
  'strategyTab', 'positioningTab', 'tradeTab', 'journalTab', 'alertsTab', 'backtestTab', 'scannerTab', 'optionsTab', 'calendarTab',
  'builderTab', 'onchainTab', 'lessonsTab', 'tapeTab', 'vistaTab', 'toolsTab', 'quantTab', 'arbDeskTab',
];

describe('strategy catalogue', () => {
  it('covers every family', () => {
    expect(FAMILIES.length).toBe(11);
    for (const f of FAMILIES) expect(CATALOG.filter((c) => c.family === f).length).toBeGreaterThanOrEqual(5);
    for (const c of CATALOG) expect(FAMILIES as readonly string[]).toContain(c.family);
  });

  it('has roughly 80 entries and no duplicate ids', () => {
    expect(CATALOG.length).toBeGreaterThanOrEqual(75);
    expect(CATALOG.length).toBeLessThanOrEqual(95);
    expect(new Set(CATALOG.map((c) => c.id)).size).toBe(CATALOG.length);
  });

  it('info entries say what is missing; links point at real tabs / strategies', () => {
    for (const c of CATALOG) {
      if (c.support === 'info') expect(c.needs, c.id).toBeTruthy();
      if (c.where) expect(KNOWN_TABS, c.id).toContain(c.where);
      if (c.strategyId) expect(strategyById(c.strategyId), c.id).toBeDefined();
      expect(c.description.length).toBeGreaterThan(10);
    }
  });

  it('maps existing features and the arb desk', () => {
    const by = (id: string) => CATALOG.find((c) => c.id === id)!;
    expect(by('gex').where).toBe('optionsTab');
    expect(by('onchain').where).toBe('onchainTab');
    expect(by('news').where).toBe('calendarTab');
    expect(by('vwap').where).toBe('arbDeskTab');
    expect(by('fundarb').where).toBe('arbDeskTab');
  });

  it('marks exactly six retail-replicable strategies and has a reality check', () => {
    expect(CATALOG.filter((c) => c.retail).length).toBe(6);
    expect(REALITY_CHECK.length).toBeGreaterThanOrEqual(4);
  });

  it('counts and search', () => {
    const c = catalogCounts();
    expect(c.live + c.backtest + c.scanner + c.info).toBe(CATALOG.length);
    expect(searchCatalog('cointegration').some((x) => x.id === 'pairs')).toBe(true);
    expect(searchCatalog('').length).toBe(CATALOG.length);
  });
});
