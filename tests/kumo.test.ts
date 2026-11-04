import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { atrOf, baselineChance, buildKumoPrompt, KUMO_SYSTEM, KumoFlow, KumoRecord, kumoSources, kumoStats, parseKumo, scoreKumo } from '../src/ai/kumo';
import type { ExpBar } from '../src/indicators/expansion';
import { analyzeMarket } from '../src/indicators/liquidityBehaviour';
import { analyzeTf, topDown } from '../src/indicators/mtf';

const bar = (t: number, o: number, h: number, l: number, c: number, v = 10): ExpBar => ({ t, o, h, l, c, v });

/** Deterministic wavy series so the liquidity / MTF analysis has swings to find. */
function series(n: number): ExpBar[] {
  const out: ExpBar[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const next = 100 + 8 * Math.sin(i / 17) + 3 * Math.sin(i / 5) + i * 0.01;
    out.push(bar(i * 60_000, p, Math.max(p, next) + 0.4, Math.min(p, next) - 0.4, next));
    p = next;
  }
  return out;
}

describe('Kumo AI forecast parsing', () => {
  it('accepts a consistent up forecast wrapped in prose / code fences and clamps fields', () => {
    const r = parseKumo('Here you go:\n```json\n{"dir":"UP","target":105,"invalidation":98,"horizonBars":500,"confidence":72,"path":[{"price":103,"label":"pool"}],"reasons":["a","b"],"risks":["c"],"summary":"up"}\n```', 100, 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.forecast).toMatchObject({ dir: 'up', target: 105, invalidation: 98, horizonBars: 200, confidence: 0.72, reasons: ['a', 'b'] });
    expect(r.forecast.path).toEqual([{ price: 103, label: 'pool' }]);
  });

  it('refuses inconsistent or absurd answers instead of drawing them', () => {
    expect(parseKumo('no json here', 100, 1).ok).toBe(false);
    expect(parseKumo('{"dir":"up","target":95,"invalidation":90}', 100, 1).ok).toBe(false); // target below price
    expect(parseKumo('{"dir":"down","target":95,"invalidation":99}', 100, 1).ok).toBe(false); // stop on the same side
    expect(parseKumo('{"dir":"up","target":200,"invalidation":99}', 100, 1).ok).toBe(false); // 100 ATR away
    expect(parseKumo('{"dir":"sideways","target":101,"invalidation":99}', 100, 1).ok).toBe(false);
    expect(parseKumo('{"dir":"range","target":101,"invalidation":99}', 100, 1).ok).toBe(true);
  });
});

describe('Kumo AI scoring', () => {
  const rec = (o: Partial<KumoRecord>): KumoRecord => ({ id: 'x', symbol: 'S', kind: 'k', tfMs: 60_000, at: 0, price: 100, dir: 'up', target: 102, invalidation: 99, horizonBars: 3, confidence: 0.6, model: 'm', ...o });

  it('target first, invalidation first (a candle touching both counts as invalidated), expiry and range', () => {
    expect(scoreKumo(rec({}), [bar(0, 100, 100, 100, 100), bar(1, 100, 102.5, 99.5, 102)])?.outcome).toBe('target');
    expect(scoreKumo(rec({}), [bar(1, 100, 102.5, 98.5, 100)])?.outcome).toBe('invalidated');
    expect(scoreKumo(rec({}), [bar(1, 100, 101, 99.5, 100.5), bar(2, 100.5, 101, 99.5, 100.6), bar(3, 100.6, 101, 99.5, 100.8)])).toMatchObject({ outcome: 'expired', rightSide: true });
    expect(scoreKumo(rec({}), [bar(1, 100, 101, 99.5, 100.5)])).toBeUndefined(); // still open
    expect(scoreKumo(rec({ dir: 'range', horizonBars: 2 }), [bar(1, 100, 101, 99.5, 100), bar(2, 100, 101, 99.5, 100)])?.outcome).toBe('target');
    expect(scoreKumo(rec({ dir: 'range' }), [bar(1, 100, 102.1, 99.5, 100)])?.outcome).toBe('invalidated');
    expect(scoreKumo(rec({ dir: 'down', target: 98, invalidation: 101 }), [bar(1, 100, 100.5, 97.9, 98)])?.outcome).toBe('target');
  });

  it('compares the hit rate with the distance-only chance', () => {
    expect(baselineChance({ dir: 'up', price: 100, target: 102, invalidation: 99 })).toBeCloseTo(1 / 3);
    const recs = [rec({ outcome: 'target' }), rec({ outcome: 'invalidated' }), rec({ outcome: 'target' }), rec({ outcome: 'expired' }), rec({}), rec({ dir: 'range', outcome: 'target' })];
    const s = kumoStats(recs);
    expect(s).toMatchObject({ resolved: 5, open: 1, decided: 3, hits: 2, expired: 1, rangeN: 1, rangeOk: 1 });
    expect(s.hitRate).toBeCloseTo(2 / 3);
    expect(s.baseline).toBeCloseTo(1 / 3);
    expect(s.z).toBeGreaterThan(0);
  });
});

describe('Kumo AI prompt', () => {
  it('carries only the four panels (Top-down MTF, Liquidity Map, Liquidity scan, Quantum Flow) — no raw candles', () => {
    const bars = series(600);
    const a = analyzeMarket(bars, 60_000)!;
    expect(a).toBeDefined();
    const reads = [analyzeTf('1h', bars.filter((_, i) => i % 60 === 0)), analyzeTf('1m', bars)].filter((r): r is NonNullable<typeof r> => !!r);
    const flow: KumoFlow = {
      bars: 180, trades: 2400, pBig: 0.71, bigHits: 70, bigCalls: 110, pUp: 0.52, hits: 55, calls: 110, candlePBig: 0.6, candleHits: 300, candleCalls: 450,
      vpinPct: 0.9, lambdaBp: 0.12, entropy: 0.8, persistence: 0.1, delta: -35, runsZ: -2.1, benford: 0.05, roundShare: 0.3, burst: 4,
      efficiency: -0.2, vacuum: NaN, microOffset: 0.4, imb1: 0.3, imb5: 0.1, cascade: NaN, mi: 0.004, miSign: -1,
    };
    const p = buildKumoPrompt({ symbol: 'BTCUSDT', tfLabel: '1m', tfMs: 60_000, bars, analysis: a, flow, reads, top: topDown(reads) });
    expect(p).toContain('Market: BTCUSDT · chart timeframe 1m');
    expect(p).toContain('1. Top-down MTF');
    expect(p).toContain('Top-down bias');
    expect(p).toContain('2. Liquidity Map');
    expect(p).toMatch(/nearer pool reached first (\d+ % of \d+ cases \(distance alone predicts \d+ %\)|no cases)/);
    expect(p).toContain('after a sweep');
    expect(p).toMatch(/3\. Liquidity scan verdict: (WAIT|WATCH|PLAN) — /);
    expect(p).toContain('4. TM Quantum Flow');
    expect(p).toContain('Q-Expansion: 71 % chance the next bar moves more than usual (live 64 % right of 110 calls)');
    expect(p).toContain('flow selling');
    expect(p).toContain('(reversal)');
    expect(p).toContain('liquidity vacuum n/a');
    // Nothing outside the four panels.
    expect(p).not.toMatch(/closed candles \(open high low close/);
    expect(p).not.toContain('Order-flow delta');
    expect(p).not.toContain('100-candle range');
    expect(p.length).toBeLessThan(12_000);
    expect(atrOf(bars)).toBeGreaterThan(0);
    expect(kumoSources({ analysis: a, flow, reads }).every((s) => s.ok)).toBe(true);
  });

  it('says which panel is missing instead of filling the gap with other data', () => {
    const bars = series(600);
    const p = buildKumoPrompt({ symbol: 'X', tfLabel: '5m', tfMs: 300_000, bars });
    expect(p).toContain('1. Top-down MTF (highest first):\n- not available on this feed');
    expect(p).toContain('3. Liquidity scan verdict: not available');
    expect(p).toContain('4. TM Quantum Flow (last closed bar):\n- not available');
    expect(kumoSources({}).map((s) => s.ok)).toEqual([false, false, false, false]);
    expect(KUMO_SYSTEM).toContain('ONLY on these four panels');
  });
});

describe('Kumo AI main process (NVIDIA key handling)', () => {
  const { registerAiForecast } = createRequire(import.meta.url)('../electron/aiForecast.cjs') as {
    registerAiForecast: (d: { ipcMain: unknown; net: { fetch: typeof fetch }; safeStorage: unknown; userData: string }) => void;
  };
  const fakeKey = 'nvapi-' + 'T'.repeat(40);
  function setup(encrypt = true) {
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const calls: Array<{ url: string; auth: string; body?: string }> = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kumo-'));
    registerAiForecast({
      ipcMain: { handle: (ch: string, fn: (...a: unknown[]) => unknown) => handlers.set(ch, fn) },
      net: {
        fetch: (async (url: string, init: RequestInit) => {
          calls.push({ url, auth: String((init.headers as Record<string, string>).Authorization), body: init.body as string | undefined });
          const body = url.endsWith('/v1/models') ? { data: [{ id: 'meta/llama-3.3-70b-instruct' }, { id: 'bad id' }] } : { model: 'm', choices: [{ message: { content: '{"dir":"up"}' } }] };
          return new Response(JSON.stringify(body), { status: 200 });
        }) as typeof fetch,
      },
      safeStorage: {
        isEncryptionAvailable: () => encrypt,
        encryptString: (s: string) => Buffer.from([...s].reverse().join('')),
        decryptString: (b: Buffer) => [...b.toString()].reverse().join(''),
      },
      userData: dir,
    });
    const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a) as Promise<Record<string, unknown>> | Record<string, unknown>;
    return { call, calls, dir };
  }

  it('stores the key encrypted, never returns it, and sends it only to NVIDIA', async () => {
    const t = setup();
    expect(await t.call('ai-status')).toMatchObject({ hasKey: false });
    expect(await t.call('ai-set-key', 'sk-not-nvidia')).toHaveProperty('error');
    const st = await t.call('ai-set-key', fakeKey);
    expect(st).toEqual({ hasKey: true, model: 'meta/llama-3.3-70b-instruct', stored: 'encrypted' });
    expect(JSON.stringify(st)).not.toContain(fakeKey);
    const onDisk = fs.readFileSync(path.join(t.dir, 'ai.json'), 'utf8');
    expect(onDisk).not.toContain(fakeKey);
    expect((await t.call('ai-models')).models).toEqual(['meta/llama-3.3-70b-instruct']);
    const r = await t.call('ai-forecast', { system: 's', user: 'u' });
    expect(r).toMatchObject({ text: '{"dir":"up"}' });
    expect(t.calls.every((c) => c.url.startsWith('https://integrate.api.nvidia.com/v1/') && c.auth === `Bearer ${fakeKey}`)).toBe(true);
    expect(JSON.parse(t.calls.at(-1)!.body!).messages).toEqual([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }]);
    // Back-to-back forecasts are throttled; removing the key works.
    expect(await t.call('ai-forecast', { system: 's', user: 'u' })).toHaveProperty('error');
    expect(await t.call('ai-set-key', '')).toMatchObject({ hasKey: false, stored: 'none' });
  });

  it('without OS encryption keeps the key for this session only (nothing readable on disk)', async () => {
    const t = setup(false);
    expect(await t.call('ai-set-key', fakeKey)).toMatchObject({ hasKey: true, stored: 'session' });
    expect(fs.readFileSync(path.join(t.dir, 'ai.json'), 'utf8')).not.toContain('TTTT');
  });
});

describe('Kumo AI retired-model fallback', () => {
  const req = createRequire(import.meta.url)('../electron/aiForecast.cjs') as {
    registerAiForecast: (d: { ipcMain: unknown; net: { fetch: typeof fetch }; safeStorage: unknown; userData: string }) => void;
    pickModel: (ids: string[], avoid?: string) => string | undefined;
  };

  it('picks a current chat model, never an embedding / guard / vision model or the retired one', () => {
    const ids = ['nvidia/nv-embedqa-e5-v5', 'meta/llama-guard-4-12b', 'meta/llama-3.3-70b-instruct', 'qwen/qwen3-235b-a22b', 'meta/llama-4-maverick-17b-128e-instruct'];
    expect(req.pickModel(ids, 'meta/llama-3.3-70b-instruct')).toBe('meta/llama-4-maverick-17b-128e-instruct');
    expect(req.pickModel(['nvidia/nv-embedqa-e5-v5', 'qwen/qwen3-235b-a22b'], 'x/y')).toBe('qwen/qwen3-235b-a22b');
    expect(req.pickModel(['nvidia/nv-embedqa-e5-v5'], 'x/y')).toBeUndefined();
  });

  it('on HTTP 410 "end of life" switches model, saves it, retries once and strips <think> blocks', async () => {
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const asked: string[] = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kumo-410-'));
    req.registerAiForecast({
      ipcMain: { handle: (ch: string, fn: (...a: unknown[]) => unknown) => handlers.set(ch, fn) },
      net: {
        fetch: (async (url: string, init: RequestInit) => {
          if (url.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'nvidia/nv-embedqa-e5-v5' }, { id: 'qwen/qwen3-235b-a22b' }] }), { status: 200 });
          const model = JSON.parse(String(init.body)).model as string;
          asked.push(model);
          if (model === 'meta/llama-3.3-70b-instruct')
            return new Response(JSON.stringify({ status: 410, detail: "The model 'meta/llama-3.3-70b-instruct' has reached its end of life" }), { status: 410 });
          return new Response(JSON.stringify({ model, choices: [{ message: { content: '<think>{maybe}</think>\n{"dir":"up"}' } }] }), { status: 200 });
        }) as typeof fetch,
      },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
      userData: dir,
    });
    const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a) as Promise<Record<string, unknown>>;
    await call('ai-set-key', 'nvapi-' + 'K'.repeat(40));
    const r = await call('ai-forecast', { system: 's', user: 'u' });
    expect(r).toMatchObject({ text: '{"dir":"up"}', switched: { from: 'meta/llama-3.3-70b-instruct', to: 'qwen/qwen3-235b-a22b' } });
    expect(asked).toEqual(['meta/llama-3.3-70b-instruct', 'qwen/qwen3-235b-a22b']);
    expect(await call('ai-status')).toMatchObject({ model: 'qwen/qwen3-235b-a22b' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'ai.json'), 'utf8')).model).toBe('qwen/qwen3-235b-a22b');
  });
});
