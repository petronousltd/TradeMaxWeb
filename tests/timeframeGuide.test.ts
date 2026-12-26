import { describe, expect, it } from 'vitest';
import { ANY_TF, TF_GUIDE, tfFit, tfShort, tfText, tfTooltip, timeframeFor, timeframeForIndicator, timeframeForStyles } from '../src/ui/timeframeGuide';
import { TOOL_SCANS } from '../src/ui/toolkitScansMount';

const M = 60_000, H = 60 * M, D = 24 * H;

describe('timeframe guide', () => {
  it('every entry is a sane range with a reason, and its start lies inside it', () => {
    for (const [k, s] of [...Object.entries(TF_GUIDE.byId), ...Object.entries(TF_GUIDE.byName)]) {
      expect(s.lo <= s.hi, k).toBe(true);
      expect(s.why.length > 10, k).toBe(true);
      if (s.best) expect(s.best >= s.lo && s.best <= s.hi, k).toBe(true);
      expect(tfText(s), k).toMatch(/^(Any TF|\d+[smhDW](–\d+[smhDW])?)$/);
    }
    for (const k of Object.keys(TF_GUIDE.byName)) expect(k).toBe(k.toLowerCase());
  });

  it('agrees with the 40 tool scanners: starts on their timeframe, never suggests one they refuse', () => {
    for (const d of TOOL_SCANS) {
      const s = timeframeFor(d.btn?.[0] ?? `ct-${d.id}`, d.name);
      expect(s, d.id).toBeTruthy();
      expect(s!.best, d.id).toBe(d.tf);
      for (const tf of [s!.lo, s!.best, s!.hi]) expect(d.tfOk(tf), `${d.id} ${tfShort(tf)}`).toBe(true);
    }
  });

  it('tools, scan / settings buttons and unknown items are told apart', () => {
    expect(timeframeFor('nyOrbChartBtn', '9:00 scalp on chart')?.best).toBe(M);
    expect(timeframeFor('', '☁ Trend Cloud')).toBe(TF_GUIDE.byName['trend cloud']);
    expect(timeframeFor('', 'Δ surge')).toBe(TF_GUIDE.byName['δ surge']);
    for (const [id, l] of [['drtScanBtn', 'DRT scan'], ['x-scanBtn', 'X scan'], ['cdxSettingsBtn', 'CDX settings'], ['', 'Position size'], ['', 'TM Confluence scanner'], ['alxSetBtn', '⚙ Settings']]) expect(timeframeFor(id, l), l).toBeNull();
    expect(timeframeFor('', 'brand new tool')).toBeUndefined();
    expect(timeframeFor('constructor', 'toString')).toBeUndefined();
  });

  it('text, fit and tooltip', () => {
    const s = TF_GUIDE.byId.hdChartBtn;
    expect(tfText(s)).toBe('1m–5m');
    expect([tfFit(s, M), tfFit(s, 5 * M), tfFit(s, 15 * M), tfFit(s, 0), tfFit(ANY_TF, D)]).toEqual(['fit', 'fit', 'off', '', 'any']);
    expect(tfTooltip(s, M)).toContain('Use on 1m–5m, start with 1m.');
    expect(tfTooltip(s, M)).toContain('Your 1m chart fits.');
    expect(tfTooltip(s, H)).toContain('Your chart is on 1h.');
    expect(tfTooltip(TF_GUIDE.byId.crmBtn)).toContain('not a tested best');
  });

  it('setup strategies follow their trading style, library indicators the chart', () => {
    expect(tfText(timeframeForStyles(['scalp', 'day']))).toBe('1m–1h');
    expect(tfText(timeframeForStyles(['swing', 'position']))).toBe('4h–1W');
    expect(timeframeForStyles([])).toBe(ANY_TF);
    expect(tfText(timeframeForIndicator('ema', 'EMA'))).toBe('Any TF');
    expect(tfText(timeframeForIndicator('vwap', 'Session VWAP'))).toBe('1m–1h');
    expect(tfText(timeframeForIndicator('x', 'AM Range Sweep', 'range 7:00–9:25 New York'))).toBe('1m–1h');
    expect(tfText(timeframeForIndicator('x', 'Reversal Entry', 'Trade plan, built for 5m with'))).toBe('5m');
  });
});
