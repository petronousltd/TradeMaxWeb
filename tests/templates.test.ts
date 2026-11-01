import { beforeEach, describe, expect, it } from 'vitest';
import { IndicatorManager } from '../src/indicators/manager';
import { INDICATOR_MAP } from '../src/indicators/library';
import { defaultSuiteSettings } from '../src/indicators/orderflowSuite';
import { DEFAULT_MP_SETTINGS } from '../src/ui/marketplaceSuiteMount';
import { DEFAULT_PP_SETTINGS } from '../src/ui/profilePackMount';
import { DEFAULT_FLOWPACK } from '../src/ui/flowPackMount';
import { SUITE_META } from '../src/ui/orderflowSuiteMount';
import { mergeHvnSettings } from '../src/ui/hvnProfileMount';
import { isObj, mergeToggles, registerTemplatePart, templateParts, TemplatePart, unregisterTemplatePart, withOnly } from '../src/ui/templateRegistry';
import {
  applyDefaultTemplate,
  BUILTIN_PARTS,
  BUILTIN_TEMPLATES,
  exportTemplatesJson,
  materializeBuiltin,
  parseTemplatesJson,
  summarize,
  TEMPLATES_KEY,
  TemplateEngine,
  TemplateStore,
  validateBuiltins,
  validateTemplate,
  VIEW_CHECKBOX_IDS,
} from '../src/ui/templates';

class MemStorage {
  data = new Map<string, string>();
  getItem(k: string): string | null {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.data.set(k, v);
  }
}

/** A toggle-style mock part holding its state in memory (like the suite mounts). */
function mockToggles(ids: string[], flag = 'on', extra: Record<string, unknown> = {}): TemplatePart & { state: Record<string, unknown> } {
  const state: Record<string, unknown> = { ...extra };
  for (const id of ids) state[id] = { [flag]: false, len: 10 };
  const part = {
    state,
    label: `mock ${ids[0]}`,
    kind: 'overlays' as const,
    toggles: { ids, flag },
    get: () => JSON.parse(JSON.stringify(part.state)),
    apply: (s: unknown) => {
      part.state = JSON.parse(JSON.stringify(s));
    },
  };
  return part;
}

function indicatorsPart(mgr: IndicatorManager): TemplatePart {
  return {
    label: 'Library indicators',
    kind: 'indicators',
    get: () => mgr.snapshot(),
    apply: (s) => mgr.restore(Array.isArray(s) ? s : []).missing.map((m) => `Missing indicator: ${m}`),
    count: (s) => (Array.isArray(s) ? s.length : 0),
    merge: (c, i) => [...(c as unknown[]), ...(i as unknown[])],
  };
}

const resetRegistry = () => {
  for (const id of [...templateParts().keys()]) unregisterTemplatePart(id);
};

describe('TemplateStore CRUD', () => {
  let st: MemStorage;
  let t = 1000;
  beforeEach(() => {
    st = new MemStorage();
    t = 1000;
  });
  const mk = () => new TemplateStore(st, () => t++);

  it('create / read / rename / overwrite / duplicate / delete, persisted', () => {
    const s = mk();
    const a = s.create('  Test A ', { p: { x: 1 } });
    expect(a.name).toBe('Test A');
    expect(a.version).toBe(1);
    expect(s.list()).toHaveLength(1);
    // Persisted and reloaded.
    expect(JSON.parse(st.getItem(TEMPLATES_KEY)!).templates).toHaveLength(1);
    const s2 = mk();
    expect(s2.get(a.id)?.parts).toEqual({ p: { x: 1 } });

    s.rename(a.id, 'Renamed');
    expect(s.get(a.id)?.name).toBe('Renamed');
    s.overwrite(a.id, { p: { x: 2 } });
    expect(s.get(a.id)?.parts).toEqual({ p: { x: 2 } });
    expect(s.get(a.id)?.updatedAt).toBeGreaterThan(a.createdAt);

    const d = s.duplicate(a.id);
    expect(d.id).not.toBe(a.id);
    expect(d.name).toBe('Renamed copy');
    expect(d.parts).toEqual({ p: { x: 2 } });
    d.parts.p = { x: 99 }; // deep copy
    expect(s.get(a.id)?.parts).toEqual({ p: { x: 2 } });

    s.setDefault(a.id);
    s.bindSymbol('binance:BTCUSDT', a.id);
    s.remove(a.id);
    expect(s.get(a.id)).toBeUndefined();
    expect(s.defaultId).toBeUndefined();
    expect(s.boundTo('binance:BTCUSDT')).toBeUndefined();
    expect(mk().list().map((x) => x.name)).toEqual(['Renamed copy']);
  });

  it('rejects empty names, de-duplicates names, and refuses to edit built-ins', () => {
    const s = mk();
    expect(() => s.create('   ', {})).toThrow(/name/);
    s.create('Setup', {});
    expect(s.create('setup', {}).name).toBe('setup (2)');
    expect(() => s.rename('builtin:clean', 'x')).toThrow(/read-only/);
  });

  it('ignores corrupt storage', () => {
    st.setItem(TEMPLATES_KEY, '{nope');
    expect(mk().list()).toEqual([]);
    st.setItem(TEMPLATES_KEY, JSON.stringify({ templates: [{ version: 1, id: 'a', name: 'ok', createdAt: 1, parts: {} }, { version: 9, id: 'b', name: 'bad', createdAt: 1, parts: {} }] }));
    expect(mk().list().map((x) => x.id)).toEqual(['a']);
  });
});

describe('schema validation and import', () => {
  it('validates a template', () => {
    expect(validateTemplate({ version: 1, name: 'A', createdAt: 5, parts: {} }).ok).toBe(true);
    expect(validateTemplate({ version: 1, name: 'A', createdAt: '2026-01-02T00:00:00Z', parts: {} }).ok).toBe(true);
    const bad: Array<[unknown, RegExp]> = [
      [null, /object/],
      [{ version: 2, name: 'A', createdAt: 1, parts: {} }, /version/],
      [{ version: 1, name: '', createdAt: 1, parts: {} }, /name/],
      [{ version: 1, name: 'x'.repeat(81), createdAt: 1, parts: {} }, /name/],
      [{ version: 1, name: 'A', createdAt: 'never', parts: {} }, /createdAt/],
      [{ version: 1, name: 'A', createdAt: 1, parts: [] }, /parts/],
    ];
    for (const [x, re] of bad) {
      const v = validateTemplate(x);
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.error).toMatch(re);
    }
  });

  it('parses single, bundle and array files; reports errors; drops unknown parts with a note', () => {
    const known = new Set(['views']);
    const one = parseTemplatesJson(JSON.stringify({ version: 1, name: 'One', createdAt: 1, parts: { views: { cvd: true }, future: {} } }), known);
    expect(one.errors).toEqual([]);
    expect(one.templates).toHaveLength(1);
    expect(one.templates[0].parts).toEqual({ views: { cvd: true } });
    expect(one.notes.join()).toMatch(/unknown part "future"/);

    const bundle = parseTemplatesJson(JSON.stringify({ version: 1, templates: [{ version: 1, name: 'A', createdAt: 1, parts: {} }, { name: 'B' }] }));
    expect(bundle.templates.map((t) => t.name)).toEqual(['A']);
    expect(bundle.errors[0]).toMatch(/"B".*version/);

    expect(parseTemplatesJson('not json').errors[0]).toMatch(/JSON/);
    expect(parseTemplatesJson(JSON.stringify({ version: 7, templates: [] })).errors[0]).toMatch(/bundle version/);
    expect(parseTemplatesJson('[]').errors[0]).toMatch(/no templates/);
  });

  it('export → import round trip (one and all)', () => {
    const s = new TemplateStore(new MemStorage(), () => 1);
    const a = s.create('A', { views: { cvd: true } });
    s.create('B', { views: { cvd: false } });
    const single = JSON.parse(exportTemplatesJson([a]));
    expect(single).toMatchObject({ version: 1, name: 'A', parts: { views: { cvd: true } } });
    const all = parseTemplatesJson(exportTemplatesJson(s.list()));
    expect(all.templates.map((t) => t.name)).toEqual(['A', 'B']);
    const added = s.importTemplates(all.templates);
    expect(added.map((t) => t.name)).toEqual(['A (2)', 'B (2)']);
    expect(new Set(s.list().map((t) => t.id)).size).toBe(4);
  });
});

describe('TemplateEngine', () => {
  let mgr: IndicatorManager;
  let a: ReturnType<typeof mockToggles>;
  let views: ReturnType<typeof mockToggles>;
  let display: { mode: string };
  beforeEach(() => {
    resetRegistry();
    mgr = new IndicatorManager(new MemStorage());
    a = mockToggles(['x', 'y', 'z'], 'on', { bull: '#0f0' });
    views = mockToggles(['cvd', 'vwap'], 'enabled');
    display = { mode: 'candles' };
    registerTemplatePart('indicators', indicatorsPart(mgr));
    registerTemplatePart('suiteA', a);
    registerTemplatePart('views', views);
    registerTemplatePart('chart', { label: 'Chart display', kind: 'display', get: () => ({ ...display }), apply: (s) => {
        display = { ...(s as typeof display) };
      } });
  });
  const engine = () => new TemplateEngine(templateParts);

  it('capture → change → apply restores everything (round trip)', () => {
    mgr.add('ema', { length: 20 });
    mgr.add('rsi');
    a.state.x = { on: true, len: 33 };
    views.state.cvd = { enabled: true, len: 10 };
    display.mode = 'footprint';
    const e = engine();
    const snap = e.capture();
    expect(summarize({ parts: snap }, templateParts()).text).toBe('2 indicators · 2 overlays');

    for (const i of [...mgr.instances]) mgr.remove(i.id);
    a.state.x = { on: false, len: 1 };
    views.state.cvd = { enabled: false, len: 10 };
    display.mode = 'candles';

    const r = e.apply({ parts: snap });
    expect(r.notes).toEqual([]);
    expect(mgr.instances.map((i) => [i.indicatorId, i.inputs.length])).toEqual([
      ['ema', 20],
      ['rsi', 14],
    ]);
    const rsi = mgr.instances[1];
    expect(rsi.paneId).toBe(rsi.id);
    expect(a.state.x).toEqual({ on: true, len: 33 });
    expect(views.state.cvd).toMatchObject({ enabled: true });
    expect(display.mode).toBe('footprint');
  });

  it('merge adds on top; replace replaces', () => {
    mgr.add('ema', { length: 20 });
    a.state.y = { on: true, len: 5 };
    a.state.bull = '#123';
    const tpl = {
      parts: {
        indicators: [{ id: 'k1', indicatorId: 'rsi', inputs: { length: 7 } }],
        suiteA: { bull: '#f00', x: { on: true, len: 77 }, y: { on: false, len: 1 }, z: { on: false, len: 1 } },
        chart: { mode: 'footprint' },
      },
    };
    const e = engine();
    const m = e.apply(tpl, 'merge');
    expect(mgr.instances.map((i) => i.indicatorId)).toEqual(['ema', 'rsi']);
    expect(a.state).toMatchObject({ bull: '#123', x: { on: true, len: 77 }, y: { on: true, len: 5 } });
    expect(display.mode).toBe('candles');
    expect(m.skipped).toEqual(['Chart display']);

    e.apply(tpl, 'replace');
    expect(mgr.instances.map((i) => i.indicatorId)).toEqual(['rsi']);
    expect(a.state).toMatchObject({ bull: '#f00', x: { on: true }, y: { on: false } });
    expect(display.mode).toBe('footprint');
  });

  it('merging the same template twice keeps ids unique and panes separate', () => {
    const tpl = { parts: { indicators: [{ id: 'p', indicatorId: 'rsi', paneId: 'p' }] } };
    const e = engine();
    e.apply(tpl, 'merge');
    e.apply(tpl, 'merge');
    const ids = mgr.instances.map((i) => i.id);
    expect(new Set(ids).size).toBe(2);
    for (const i of mgr.instances) expect(i.paneId).toBe(i.id);
  });

  it('missing custom indicator: applies the rest and reports it', () => {
    const tpl = {
      parts: {
        indicators: [
          { id: 'c1', indicatorId: 'custom:gone', name: 'My oscillator' },
          { id: 'e1', indicatorId: 'ema', inputs: { length: 50 } },
        ],
        suiteA: { x: { on: true, len: 1 } },
        nope: { anything: true },
      },
    };
    const r = engine().apply(tpl);
    expect(mgr.instances.map((i) => i.indicatorId)).toEqual(['ema']);
    expect(a.state.x).toMatchObject({ on: true });
    expect(r.notes.some((n) => /My oscillator \(custom:gone\)/.test(n))).toBe(true);
    expect(r.notes.some((n) => /Unknown part "nope"/.test(n))).toBe(true);
  });

  it('a failing part does not stop the others', () => {
    registerTemplatePart('boom', { label: 'Boom', kind: 'overlays', get: () => ({}), apply: () => {
      throw new Error('kaput');
    } });
    const r = engine().apply({ parts: { boom: {}, suiteA: { x: { on: true } } } });
    expect(r.notes.join()).toMatch(/Boom.*kaput/);
    expect(a.state.x).toMatchObject({ on: true });
  });

  it('undo restores the state captured just before the last apply', () => {
    mgr.add('ema');
    a.state.z = { on: true, len: 3 };
    const e = engine();
    expect(e.canUndo).toBe(false);
    e.apply({ parts: { indicators: [], suiteA: { x: { on: true } } } });
    expect(mgr.instances).toHaveLength(0);
    expect(e.canUndo).toBe(true);
    e.undo();
    expect(mgr.instances.map((i) => i.indicatorId)).toEqual(['ema']);
    expect(a.state.z).toEqual({ on: true, len: 3 });
    expect(a.state.x).toMatchObject({ on: false });
    expect(e.canUndo).toBe(false);
    expect(e.undo()).toBeUndefined();
  });

  it('default template is applied on start (and only when set)', () => {
    const st = new MemStorage();
    const s1 = new TemplateStore(st);
    const e = engine();
    expect(applyDefaultTemplate(s1, e, templateParts())).toBeUndefined();
    const t = s1.create('Start', { indicators: [{ id: 'm', indicatorId: 'macd' }], suiteA: { y: { on: true } } });
    s1.setDefault(t.id);
    // A fresh session: new store from the same storage.
    const s2 = new TemplateStore(st);
    const res = applyDefaultTemplate(s2, e, templateParts());
    expect(res?.template.name).toBe('Start');
    expect(mgr.instances.map((i) => i.indicatorId)).toEqual(['macd']);
    expect(a.state.y).toMatchObject({ on: true });
    // A built-in can be the default too.
    s2.setDefault('builtin:clean');
    expect(applyDefaultTemplate(s2, e, templateParts())?.template.name).toBe('Clean');
  });
});

describe('toggle helpers', () => {
  it('withOnly / mergeToggles keep item settings; single-flag parts', () => {
    const t = { ids: ['a', 'b'], flag: 'on' };
    const st = { a: { on: true, n: 1 }, b: { on: false, n: 2 }, color: 'red' };
    expect(withOnly(st, t, ['b'])).toEqual({ a: { on: false, n: 1 }, b: { on: true, n: 2 }, color: 'red' });
    expect(mergeToggles(st, { a: { on: false, n: 9 }, b: { on: true, n: 7 }, color: 'blue' }, t)).toEqual({ a: { on: true, n: 1 }, b: { on: true, n: 7 }, color: 'red' });
    const flat = { ids: ['cvd', 'vwap'] };
    expect(withOnly({ cvd: true, vwap: true, profile: 'tpo' }, flat, ['vwap'])).toEqual({ cvd: false, vwap: true, profile: 'tpo' });
    const single = { ids: [], flag: 'enabled', single: true };
    expect(withOnly({ enabled: true, k: 1 }, single, [])).toEqual({ enabled: false, k: 1 });
    expect(mergeToggles({ enabled: false, k: 1 }, { enabled: true, k: 5 }, single)).toEqual({ enabled: true, k: 5 });
    expect(mergeToggles({ enabled: true, k: 1 }, { enabled: false, k: 5 }, single)).toEqual({ enabled: true, k: 1 });
  });
});

describe('built-in templates', () => {
  /** The real toggle ids, as the mounts register them. */
  const realParts = () => {
    resetRegistry();
    const strip = (o: object, ...drop: string[]) => Object.keys(o).filter((k) => !drop.includes(k));
    const reg = (id: string, ids: string[], flag: string | undefined, state: unknown, single = false) =>
      registerTemplatePart(id, { label: id, kind: 'overlays', toggles: { ids, flag, single }, get: () => JSON.parse(JSON.stringify(state)), apply: () => undefined });
    const views: Record<string, unknown> = { profile: 'volume' };
    for (const v of VIEW_CHECKBOX_IDS) views[v] = true;
    reg('views', [...VIEW_CHECKBOX_IDS], undefined, views);
    reg('ofSuite', SUITE_META.map((m) => m.id), 'enabled', defaultSuiteSettings());
    reg('mpSuite', strip(DEFAULT_MP_SETTINGS, 'bull', 'bear', 'panels'), 'on', DEFAULT_MP_SETTINGS);
    reg('profilePack', strip(DEFAULT_PP_SETTINGS, 'bull', 'bear', 'panels'), 'on', DEFAULT_PP_SETTINGS);
    reg('flowPack', strip(DEFAULT_FLOWPACK, 'bull', 'bear'), 'on', DEFAULT_FLOWPACK);
    reg('hvnProfile', [], 'enabled', mergeHvnSettings({}), true);
    registerTemplatePart('indicators', { label: 'Library indicators', kind: 'indicators', get: () => [], apply: () => undefined, count: (s) => (Array.isArray(s) ? s.length : 0) });
    return templateParts();
  };

  it('reference only existing library ids and suite keys', () => {
    const parts = realParts();
    expect(Object.keys(defaultSuiteSettings()).sort()).toEqual(SUITE_META.map((m) => m.id).sort());
    expect(validateBuiltins(parts, (id) => INDICATOR_MAP.has(id))).toEqual([]);
    // And the validator does catch bad references.
    const bad = validateBuiltins(parts, (id) => INDICATOR_MAP.has(id), [{ id: 'x', name: 'X', description: '', indicators: [{ indicatorId: 'nope' }], on: { mpSuite: ['orderBlocks'] } }]);
    expect(bad).toHaveLength(2);
  });

  it('materialise with exactly the listed items on and every overlay part set', () => {
    const parts = realParts();
    const names = BUILTIN_TEMPLATES.map((b) => b.name);
    expect(names).toEqual(['Clean', 'Order flow', 'Levels', 'Trend', 'SMC', 'Scalper']);
    for (const spec of BUILTIN_TEMPLATES) {
      const t = materializeBuiltin(spec, parts);
      expect(t.builtin).toBe(true);
      expect(t.id).toBe(`builtin:${spec.id}`);
      for (const p of BUILTIN_PARTS) expect(t.parts[p]).toBeDefined();
      expect(validateTemplate(t).ok).toBe(true);
    }
    const clean = materializeBuiltin(BUILTIN_TEMPLATES[0], parts);
    expect(summarize(clean, parts).text).toBe('0 indicators · 0 overlays');
    expect((clean.parts.views as Record<string, unknown>).profile).toBe('off');
    const trend = materializeBuiltin(BUILTIN_TEMPLATES.find((b) => b.id === 'trend')!, parts);
    expect(summarize(trend, parts).text).toBe('5 indicators · 0 overlays');
    const of = materializeBuiltin(BUILTIN_TEMPLATES.find((b) => b.id === 'orderflow')!, parts);
    expect(summarize(of, parts).text).toBe('0 indicators · 7 overlays');
    expect((of.parts.hvnProfile as Record<string, unknown>).enabled).toBe(true);
    expect((of.parts.hvnProfile as Record<string, unknown>).timeframe).toBe('session');
    const ofs = of.parts.ofSuite as Record<string, unknown>;
    expect(isObj(ofs.bigPrints) && ofs.bigPrints.enabled).toBe(true);
    expect(isObj(ofs.pulse) && ofs.pulse.enabled).toBe(false);
    // Built-in indicators restore through the real manager with valid inputs.
    const mgr = new IndicatorManager(new MemStorage());
    expect(mgr.restore(trend.parts.indicators as never).missing).toEqual([]);
    expect(mgr.instances.filter((i) => i.indicatorId === 'ema').map((i) => i.inputs.length)).toEqual([20, 50, 200]);
    expect(mgr.instances.find((i) => i.indicatorId === 'adx')?.paneId).not.toBe('main');
  });
});
