import { describe, expect, it } from 'vitest';
import { buildKumoRelational, describeShape, FEATURE_PANELS, KumoFlowBar, kumoFeatures, kumoRelationalForecast, parseKumoRelational, reachLabel } from '../src/ai/kumoRelational';
import type { ExpBar } from '../src/indicators/expansion';

function series(n: number): ExpBar[] {
  const out: ExpBar[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const next = 100 + 8 * Math.sin(i / 17) + 3 * Math.sin(i / 5) + i * 0.01;
    out.push({ t: Date.UTC(2026, 9, 1) + i * 300_000, o: p, h: Math.max(p, next) + 0.4, l: Math.min(p, next) - 0.4, c: next, v: 10 });
    p = next;
  }
  return out;
}

describe('Kumo relational request (NVIDIA kumo-relational)', () => {
  const bars = series(900);
  const req = buildKumoRelational(bars)!;

  it('follows the documented binary_classification shape with labelled context and six predict rows', () => {
    expect(req).toBeDefined();
    const p = req.payload as Record<string, any>;
    expect(p.model).toBe('kumo-relational');
    expect(p.task).toMatchObject({ kind: 'binary_classification', target: { column_name: 'label', dtype: 'bool', classes: ['false', 'true'], positive_class: 'true' }, entity_table_names: ['bars'], anchor_time_column: 'anchor_time' });
    expect(p.schema.instance_table.primary_key).toBe('instance_id');
    expect(p.schema.related_tables.bars.primary_key).toEqual(['instance_id', 'market_id']);
    expect(p.schema.relationships[0]).toEqual({ source_columns: ['instance_id', 'market_id'], target_table: 'bars', target_columns: ['instance_id', 'market_id'] });
    const ctx = p.context.instance_table;
    expect(ctx.columns).toEqual(['instance_id', 'anchor_time', 'market_id', 'label']);
    expect(ctx.rows.length).toBeGreaterThan(300);
    expect(ctx.rows.length).toBeLessThanOrEqual(1200);
    expect(ctx.rows[0][1]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(typeof ctx.rows[0][3]).toBe('boolean');
    expect(p.context.related_tables.bars.rows.length).toBe(ctx.rows.length);
    expect(p.predict.instance_table.columns).toEqual(['instance_id', 'anchor_time', 'market_id']);
    expect(p.predict.instance_table.rows).toHaveLength(6);
    expect(req.rows.map((r) => `${r.dir}:${r.k}`)).toEqual(['1:1', '1:2', '1:3', '-1:1', '-1:2', '-1:3']);
    // Context never includes a candle whose label would need future candles beyond the data.
    const lastCtxT = Math.max(...ctx.rows.map((r: unknown[]) => Date.parse(String(r[1]))));
    expect(lastCtxT).toBeLessThan(bars[bars.length - 24].t);
    expect(JSON.stringify(p).length).toBeLessThan(3_000_000);
    expect(Object.keys(req.base)).toHaveLength(6);
  });

  it('labels and features are causal', () => {
    const f = kumoFeatures(bars);
    expect(f[50]).toBeUndefined();
    expect(f[500]).toBeDefined();
    const changed = bars.slice(0, 600).concat(bars.slice(600).map((b) => ({ ...b, c: b.c + 50, h: b.h + 50, l: b.l + 50 })));
    expect(kumoFeatures(changed)[599]).toEqual(f[599]);
    expect(reachLabel(bars, bars.length - 5, 1, 1, 1)).toBeUndefined();
  });

  it('sends only the four panels’ readings (Liquidity Map, Liquidity scan, Top-down MTF, Quantum Flow)', () => {
    const p = req.payload as Record<string, any>;
    const cols: string[] = p.context.related_tables.bars.columns;
    const feats = cols.slice(4);
    expect(cols.slice(0, 4)).toEqual(['instance_id', 'market_id', 'direction', 'level_atr']);
    expect(new Set(feats)).toEqual(new Set(Object.keys(FEATURE_PANELS)));
    expect(new Set(Object.values(FEATURE_PANELS))).toEqual(new Set(['Liquidity Map', 'Liquidity scan', 'Top-down MTF', 'TM Quantum Flow']));
    // No raw price-change / range columns from outside the panels.
    for (const c of ['ret5', 'ret20', 'ret100', 'rangePos', 'atrPct', 'htf']) expect(cols).not.toContain(c);
    expect(p.schema.related_tables.bars.columns.scanState).toEqual({ dtype: 'string', stype: 'categorical' });
    expect(p.schema.related_tables.bars.columns.qfBig).toEqual({ dtype: 'float64', stype: 'numerical' });
    const states = new Set(p.context.related_tables.bars.rows.map((r: unknown[]) => r[cols.indexOf('scanState')]));
    for (const st of states) expect(['taken', 'at-pool', 'between', 'building']).toContain(st);
    // Without Quantum Flow tape the tape columns are blank (the candle forecast is always there).
    const row = p.predict.related_tables.bars.rows[0];
    expect(row[cols.indexOf('qfBig')]).toBeNull();
    expect(typeof row[cols.indexOf('qfCandleBig')]).toBe('number');
    expect(req.sources.map((x) => x.name)).toEqual(['Liquidity Map', 'Liquidity scan', 'Top-down MTF', 'TM Quantum Flow']);
    expect(req.sources[3].note).toBe('candle forecast only — tape on 0 past candles, needs 20 (keep the feed running)');
  });

  it('fills the Quantum Flow columns on candles its tape measured', () => {
    const flow: KumoFlowBar[] = bars.slice(-400).map((b, i) => ({ start: b.t, pBig: 0.6, vpinPct: 0.5, lambdaBp: 0.1, imb: i % 2 ? 0.2 : -0.2, efficiency: 0.3, roundShare: 0.4, burst: 3, persistence: 0.05, entropy: 0.9 }));
    const r = buildKumoRelational(bars, { flow })!;
    const p = r.payload as Record<string, any>;
    const cols: string[] = p.context.related_tables.bars.columns;
    expect(p.predict.related_tables.bars.rows[0][cols.indexOf('qfBig')]).toBe(0.6);
    const filled = p.context.related_tables.bars.rows.filter((x: unknown[]) => x[cols.indexOf('qfVpin')] !== null).length;
    expect(filled).toBeGreaterThan(0);
    expect(filled).toBeLessThan(p.context.related_tables.bars.rows.length);
    expect(r.sources[3].note).toMatch(/^tape on \d+ of \d+ past candles \+ now$/);
  });

  it('leaves the tape columns blank everywhere while too few past candles have them (not only at "now")', () => {
    const flow: KumoFlowBar[] = bars.slice(-30).map((b) => ({ start: b.t, pBig: 0.6, vpinPct: 0.5, lambdaBp: 0.1, imb: 0.2, efficiency: 0.3, roundShare: 0.4, burst: 3, persistence: 0.05, entropy: 0.9 }));
    const r = buildKumoRelational(bars, { flow })!;
    const p = r.payload as Record<string, any>;
    const cols: string[] = p.context.related_tables.bars.columns;
    for (const c of ['qfBig', 'qfVpin', 'qfEntropy']) {
      expect(p.predict.related_tables.bars.rows[0][cols.indexOf(c)]).toBeNull();
      expect(p.context.related_tables.bars.rows.every((x: unknown[]) => x[cols.indexOf(c)] === null)).toBe(true);
    }
    expect(typeof p.predict.related_tables.bars.rows[0][cols.indexOf('qfCandleBig')]).toBe('number');
    expect(r.sources[3].note).toMatch(/^candle forecast only — tape on \d+ past candles, needs 20/);
  });

  it('parses several plausible response shapes and maps rows by id / index', () => {
    const probs = [0.7, 0.55, 0.3, 0.4, 0.2, 0.1];
    const shapes = [
      { predictions: req.rows.map((r, i) => ({ instance_id: r.id, prediction: probs[i] > 0.5, probabilities: { false: 1 - probs[i], true: probs[i] } })) },
      { predictions: req.rows.map((_, i) => ({ row_index: i, probabilities: [1 - probs[i], probs[i]] })) },
      { results: req.rows.map((r, i) => ({ id: r.id, probability_True: probs[i] })) },
      req.rows.map((r, i) => ({ instance_id: r.id, probabilities: [{ class: 'false', probability: 1 - probs[i] }, { class: 'true', probability: probs[i] }] })),
    ];
    for (const s of shapes) {
      const m = parseKumoRelational(s, req);
      expect([...m.values()].map((x) => +x.toFixed(2))).toEqual(probs);
    }
    expect(() => parseKumoRelational({ foo: 1 }, req)).toThrow(/Unexpected Kumo response shape: \{foo: number\}/);
    expect(describeShape({ a: [{ b: 1 }] })).toBe('{a: [{b: number}]}');
  });

  it('turns probabilities into direction, distance and invalidation (or a range)', () => {
    const up = new Map([['up1', 0.72], ['up2', 0.55], ['up3', 0.3], ['down1', 0.41], ['down2', 0.2], ['down3', 0.1]]);
    const f = kumoRelationalForecast(up, { base: { up1: 0.5, up2: 0.3, up3: 0.15, down1: 0.5, down2: 0.3, down3: 0.15 }, price: 100, atr: 2 });
    expect(f).toMatchObject({ dir: 'up', target: 104, invalidation: 98, horizonBars: 24 });
    expect(f.confidence).toBeCloseTo(0.55);
    expect(f.reasons[0]).toMatch(/\+1 ATR .*72 % vs base rate 50 %/);
    const flat = new Map([['up1', 0.5], ['up2', 0.3], ['up3', 0.1], ['down1', 0.52], ['down2', 0.3], ['down3', 0.1]]);
    expect(kumoRelationalForecast(flat, { base: {}, price: 100, atr: 2 })).toMatchObject({ dir: 'range', target: 102, invalidation: 98 });
  });
});

describe('Kumo relational main-process call', () => {
  it('posts only to NVIDIA kumo-relational with the stored key and refuses other payloads', async () => {
    const { createRequire } = await import('node:module');
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { registerAiForecast } = createRequire(import.meta.url)('../electron/aiForecast.cjs') as { registerAiForecast: (d: unknown) => void };
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const calls: Array<{ url: string; auth: string; body: string }> = [];
    registerAiForecast({
      ipcMain: { handle: (ch: string, fn: (...a: unknown[]) => unknown) => handlers.set(ch, fn) },
      net: {
        fetch: (async (url: string, init: RequestInit) => {
          calls.push({ url, auth: String((init.headers as Record<string, string>).Authorization), body: String(init.body) });
          return new Response(JSON.stringify({ predictions: [] }), { status: 200 });
        }) as typeof fetch,
      },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
      userData: fs.mkdtempSync(path.join(os.tmpdir(), 'kumo-rel-')),
    });
    const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a) as Promise<Record<string, unknown>>;
    const key = 'nvapi-' + 'R'.repeat(40);
    expect(await call('ai-kumo', { model: 'kumo-relational' })).toMatchObject({ error: 'Add your NVIDIA API key first.' });
    await call('ai-set-key', key);
    expect(await call('ai-kumo', { model: 'something-else' })).toHaveProperty('error');
    const r = await call('ai-kumo', { model: 'kumo-relational', task: {} });
    expect(r).toEqual({ result: { predictions: [] } });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://ai.api.nvidia.com/v1/structured-data/nvidia/kumo-relational/predictions');
    expect(calls[0].auth).toBe(`Bearer ${key}`);
    expect(calls[0].body).not.toContain(key);
  });
});
