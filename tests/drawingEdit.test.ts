import { describe, expect, it } from 'vitest';
import {
  applyTemplate,
  defaultVisibility,
  deleteTemplate,
  getDefault,
  getTemplate,
  isDefaultVisibility,
  listTemplates,
  restyle,
  saveTemplate,
  setDefault,
  setPoint,
  templateOf,
  tfUnitOf,
  validVisibility,
  visibleOnTf,
} from '../src/drawing/edit';
import { makeObj, parseAnyVersion, serializeV2 } from '../src/drawing/model';

class Mem {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
}

const T0 = Date.UTC(2026, 9, 30, 12);

describe('drawing visibility on timeframes', () => {
  it('maps a timeframe to its unit and count', () => {
    expect(tfUnitOf(5_000)).toEqual({ unit: 'sec', n: 5 });
    expect(tfUnitOf(300_000)).toEqual({ unit: 'min', n: 5 });
    expect(tfUnitOf(3_600_000)).toEqual({ unit: 'hour', n: 1 });
    expect(tfUnitOf(14_400_000)).toEqual({ unit: 'hour', n: 4 });
    expect(tfUnitOf(86_400_000)).toEqual({ unit: 'day', n: 1 });
    expect(tfUnitOf(5_400_000)).toEqual({ unit: 'hour', n: 2 }); // 90m: minutes cap at 59
    const vis = defaultVisibility();
    vis.min = { on: true, from: 1, to: 5 };
    expect(visibleOnTf({ vis }, 5_400_000)).toBe(true);
  });

  it('shows everywhere by default; a range limits it (Minutes 1–15, no hours)', () => {
    const d = makeObj('hline', [{ t: 0, p: 100 }]);
    expect(visibleOnTf(d, 60_000)).toBe(true);
    const vis = defaultVisibility();
    vis.min = { on: true, from: 1, to: 15 };
    vis.hour.on = false;
    const v = { ...d, vis };
    expect(visibleOnTf(v, 300_000)).toBe(true);
    expect(visibleOnTf(v, 1_800_000)).toBe(false); // 30m
    expect(visibleOnTf(v, 3_600_000)).toBe(false); // 1h off
    expect(visibleOnTf(v, 86_400_000)).toBe(true);
  });

  it('validates untrusted ranges and survives save / load; the default range is not stored', () => {
    expect(validVisibility({ min: { on: true, from: 30, to: 5 }, hour: { on: false } })).toMatchObject({ min: { from: 30, to: 30 }, hour: { on: false, from: 1, to: 24 } });
    expect(isDefaultVisibility(defaultVisibility())).toBe(true);
    const vis = defaultVisibility();
    vis.sec.on = false;
    const a = { ...makeObj('rect', [{ t: T0, p: 1 }, { t: T0 + 60_000, p: 2 }]), vis };
    const b = { ...makeObj('rect', [{ t: T0, p: 1 }, { t: T0 + 60_000, p: 2 }]), vis: defaultVisibility() };
    const back = parseAnyVersion(serializeV2('BTC', [a, b])).drawings;
    expect(back[0].vis?.sec.on).toBe(false);
    expect(back[1].vis).toBeUndefined();
  });
});

describe('drawing templates and defaults', () => {
  it('saves, lists, applies and deletes named templates per tool', () => {
    const st = new Mem();
    const src = makeObj('trendline', [{ t: T0, p: 1 }, { t: T0 + 1, p: 2 }], { style: { color: '#ff0000', width: 3, dash: 'dash', bold: true } });
    saveTemplate(st, 'trendline', 'Red dashed', templateOf(src));
    saveTemplate(st, 'trendline', 'A first', templateOf(src));
    expect(listTemplates(st, 'trendline')).toEqual(['A first', 'Red dashed']);
    expect(listTemplates(st, 'rect')).toEqual([]);
    const other = makeObj('trendline', [{ t: T0, p: 5 }, { t: T0 + 9, p: 6 }], { text: 'keep me', name: 'mine' });
    const out = applyTemplate(other, getTemplate(st, 'trendline', 'Red dashed')!);
    expect(out.style).toMatchObject({ color: '#ff0000', width: 3, dash: 'dash', bold: true });
    expect(out.pts).toEqual(other.pts); // geometry, text and name stay
    expect([out.text, out.name]).toEqual(['keep me', 'mine']);
    deleteTemplate(st, 'trendline', 'A first');
    expect(listTemplates(st, 'trendline')).toEqual(['Red dashed']);
  });

  it('a default look per tool is stored and can be reset; fib levels travel with it', () => {
    const st = new Mem();
    const fib = makeObj('fib', [{ t: T0, p: 1 }, { t: T0 + 1, p: 2 }]);
    fib.levels = [0, 0.5, 1];
    fib.style.color = '#00ff00';
    setDefault(st, 'fib', templateOf(fib));
    const fresh = applyTemplate(makeObj('fib', [{ t: T0, p: 3 }, { t: T0 + 1, p: 4 }]), getDefault(st, 'fib')!);
    expect(fresh.levels).toEqual([0, 0.5, 1]);
    expect(fresh.style.color).toBe('#00ff00');
    setDefault(st, 'fib', undefined);
    expect(getDefault(st, 'fib')).toBeUndefined();
  });
});

describe('drawing edits', () => {
  it('sets one anchor exactly (coordinates tab)', () => {
    const d = makeObj('trendline', [{ t: T0, p: 1 }, { t: T0 + 60_000, p: 2 }]);
    const e = setPoint(d, 1, { p: 2.5 });
    expect(e.pts).toEqual([{ t: T0, p: 1 }, { t: T0 + 60_000, p: 2.5 }]);
    expect(setPoint(d, 0, { t: T0 - 1000 }).pts[0]).toEqual({ t: T0 - 1000, p: 1 });
    expect(setPoint(d, 5, { p: 9 })).toBe(d);
    expect(d.pts[1].p).toBe(2); // original untouched
  });

  it('restyles every selected object except locked ones', () => {
    const a = makeObj('hline', [{ t: 0, p: 1 }]);
    const b = { ...makeObj('hline', [{ t: 0, p: 2 }]), locked: true };
    const c = makeObj('hline', [{ t: 0, p: 3 }]);
    const out = restyle([a, b, c], new Set([a.id, b.id]), { color: '#123456', width: 4 });
    expect(out.map((d) => d.style.color)).toEqual(['#123456', b.style.color, c.style.color]);
    expect(out[0].style.width).toBe(4);
  });

  it('bold / italic text survive save / load', () => {
    const t = makeObj('text', [{ t: T0, p: 1 }], { style: { bold: true, italic: true } as never });
    const back = parseAnyVersion(serializeV2('X', [t])).drawings[0];
    expect([back.style.bold, back.style.italic]).toEqual([true, true]);
  });
});
