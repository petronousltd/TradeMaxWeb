import { describe, expect, it } from 'vitest';
import data from '../src/report/propFirms.json';
import { compareRules, datasetInfo, datasetValid, pageFigures, programFigures, propFirms, propPrograms } from '../src/report/propRules';

describe('prop-firm rules dataset and rule watch', () => {
  it('every researched firm has a domain, a rules page and verified programs with sane rules', () => {
    const firms = propFirms();
    expect(firms.length).toBeGreaterThanOrEqual(15);
    for (const f of firms) {
      expect(f.domain).toMatch(/^[a-z0-9.-]+\.[a-z]+$/);
      expect(f.rulesUrl).toMatch(/^https:\/\//);
      expect(f.verifiedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    const progs = propPrograms();
    expect(progs.length).toBeGreaterThanOrEqual(25);
    for (const p of progs) {
      expect(p.size).toBeGreaterThan(0);
      for (const ph of p.phases) {
        expect(ph.target === null || (ph.target > 0 && ph.target < 0.5)).toBe(true);
        expect(ph.maxLoss === null || (ph.maxLoss > 0 && ph.maxLoss <= 0.2)).toBe(true);
        expect(ph.daily === null || (ph.daily > 0 && ph.daily <= 0.1)).toBe(true);
      }
    }
    const ftmo = progs.find((p) => p.firmId === 'ftmo' && p.phases.length === 2)!;
    expect(ftmo.phases[0]).toMatchObject({ target: 0.1, daily: 0.05, maxLoss: 0.1, maxType: 'static', minDays: 4 });
    expect(progs.find((p) => p.firmId === 'topstep')!.phases[0].maxType).toBe('trailing-eod');
    expect(progs.find((p) => p.firmId === 'apex-trader-funding' && /EOD/.test(p.program))!.phases[0].dailyPause).toBe(true);
  });

  it('instant accounts are simulated from their funded rules up to the first payout', () => {
    const inst = propPrograms().filter((p) => p.instant);
    expect(inst.length).toBeGreaterThanOrEqual(4);
    const ftmo = inst.find((p) => p.firmId === 'ftmo')!;
    expect(ftmo.phases).toHaveLength(1);
    expect(ftmo.phases[0]).toMatchObject({ daily: 0.03, maxLoss: 0.1, maxType: 'trailing', consistency: 0.3 });
    expect(ftmo.phases[0].target).toBeGreaterThan(0);
    expect(datasetInfo()).toMatchObject({ source: 'built-in' });
  });

  it('every program size and legacy program; the file passes the online-update checks', () => {
    const progs = propPrograms();
    expect(progs.length).toBeGreaterThan(400);
    expect(new Set(progs.map((p) => p.key)).size).toBe(progs.length);
    expect(progs.some((p) => p.legacy)).toBe(true);
    expect(progs.some((p) => /prediction market/i.test(p.program))).toBe(false);
    expect(progs.filter((p) => /signature/i.test(p.program) && p.firmId === 'e8-markets').every((p) => p.market === 'futures')).toBe(true);
    expect(datasetValid(data)).toBe(true);
    expect(datasetValid({ updatedOn: '2026-11-27', firms: [] })).toBe(false);
  });

  it('page figures and change detection', () => {
    expect(pageFigures('Target 10 % and 5%, max $3,000 or $ 500.50')).toEqual(['$3000', '$500', '10%', '5%']);
    const p = propPrograms().find((x) => x.firmId === 'ftmo' && x.phases.length === 2)!;
    expect(programFigures(p).sort()).toEqual(['10%', '5%']);
    const first = compareRules('Profit target 10% · daily 5% · max 10%', undefined, [p]);
    expect(first.status).toBe('same');
    expect(compareRules('Profit target 10% · daily 5% · max 10%', first, [p]).status).toBe('same');
    const ch = compareRules('Profit target 8% · daily 5% · max 10%', first, [p]);
    expect(ch.status).toBe('changed');
    expect(ch.added).toEqual(['8%']);
    expect(compareRules('Profit target 8% · daily 4%', undefined, [p]).missing).toEqual({ [p.program]: ['10%', '5%'] });
  });
});
