import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { defaultBenchmark, DAY_MS, orderValueFor, parseRisk, requestRisk, toRiskBars, volRegime, volStop } from '../src/analysis/gsRisk';

const require = createRequire(import.meta.url);
const { createGsquant, findPython, validRisk } = require('../electron/gsquant.cjs');

describe('GS Quant risk — pure parts', () => {
  it('daily bars → one close per day, ascending, positive only', () => {
    const r = toRiskBars([
      { t: 2 * DAY_MS + 5, c: 11 },
      { t: DAY_MS, c: 10 },
      { t: 2 * DAY_MS + 60_000, c: 12 },
      { t: 3 * DAY_MS, c: -1 },
      { t: 4 * DAY_MS, c: NaN },
    ]);
    expect(r).toEqual({ t: [DAY_MS, 2 * DAY_MS], c: [10, 12] });
  });

  it('volatility stop and the order value that loses the $ risk there', () => {
    const m = { last: 100, dailySigma: 0.02 };
    expect(volStop(m, 1.5)!.dist).toBeCloseTo(3, 9);
    expect(volStop(m, 1.5)!.pct).toBeCloseTo(3, 9);
    expect(orderValueFor(300, m, 1.5)).toBeCloseTo(10_000, 6);
    expect(volStop({ last: 100, dailySigma: null }, 1.5)).toBeUndefined();
    expect(orderValueFor(0, m)).toBeUndefined();
  });

  it('regimes and benchmarks', () => {
    expect([volRegime(10), volRegime(50), volRegime(80), volRegime(97), volRegime(null)]).toEqual(['low', 'normal', 'high', 'extreme', undefined]);
    expect(defaultBenchmark('vest', ['GC-PERP'])).toBe('NDX-USD-PERP');
    expect(defaultBenchmark('binance', [])).toBe('BTCUSDT');
    expect(defaultBenchmark('deriv', ['R_100', 'R_50'])).toBe('R_100');
  });

  it('parses an answer and rejects a strange one', () => {
    const r = parseRisk(JSON.stringify({ symbols: { A: { last: 1 } }, engine: 'gs_quant 2.3.4' }));
    expect(r.engine).toBe('gs_quant 2.3.4');
    expect(r.skipped).toEqual({});
    expect(() => parseRisk('{"x":1}')).toThrow(/unexpected/);
  });

  it('without the sidecar: a clear "not running" message', async () => {
    const fetchFail = (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch;
    await expect(requestRisk({ series: { A: { t: [1], c: [1] } } }, { fetch: fetchFail })).rejects.toThrow(/not running/);
  });
});

describe('electron/gsquant.cjs', () => {
  it('checks requests before they reach Python', () => {
    expect(validRisk(null)).toMatch(/missing/);
    expect(validRisk({ series: {} })).toMatch(/between/);
    expect(validRisk({ series: { A: { t: [1, 2], c: [1] } } })).toMatch(/bad series/);
    expect(validRisk({ series: { A: { t: [1], c: [1] } } })).toBe('');
  });

  it('finds Python from the env first', () => {
    const me = process.execPath;
    expect(findPython('', { TRADEMAX_GSQUANT_PYTHON: me }, '')).toBe(me);
    expect(findPython('', {}, path.join(os.tmpdir(), 'no-such-home'))).toBeUndefined();
  });

  it('not installed: rejects with "not running"', async () => {
    const g = createGsquant({ port: 1, fetch: (() => Promise.reject(new Error('down'))) as unknown as typeof fetch });
    await expect(g.risk({ series: { A: { t: [1], c: [1] } } })).rejects.toThrow(/not running/);
    expect((await g.status()).running).toBe(false);
  });
});

// The real sidecar, when this PC has the quant-tools Python with gs-quant (skipped elsewhere).
const py = findPython(path.resolve(__dirname, '..'));
const script = path.resolve(__dirname, '..', 'bridges', 'python', 'gsquant_server.py');
describe.skipIf(!py || !existsSync(script))('GS Quant sidecar (live)', () => {
  it('computes beta / correlation close to the truth on synthetic series', async () => {
    const port = 6923;
    const proc = spawn(py!, ['-I', script, '--port', String(port)], { stdio: 'ignore', windowsHide: true });
    try {
      const g = createGsquant({ baseUrl: `http://127.0.0.1:${port}` });
      for (let i = 0; i < 180 && !(await g.status()).running; i++) await new Promise((r) => setTimeout(r, 500));
      // A benchmark and a stock with beta 0.6 to it plus its own noise (deterministic pseudo-random).
      let seed = 7;
      const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.04;
      const t: number[] = [], a: number[] = [], b: number[] = [];
      let pa = 100, pb = 50;
      for (let i = 0; i < 260; i++) {
        const r = rnd();
        pa *= Math.exp(r);
        pb *= Math.exp(0.6 * r + rnd() * 0.5);
        t.push(Date.UTC(2025, 0, 1) + i * DAY_MS);
        a.push(pa);
        b.push(pb);
      }
      const out = parseRisk(await g.risk({ series: { IDX: { t, c: a }, STK: { t, c: b } }, benchmark: 'IDX', short: 22, long: 66 }));
      expect(out.engine).toMatch(/gs_quant/);
      expect(out.symbols.STK.beta!).toBeGreaterThan(0.35);
      expect(out.symbols.STK.beta!).toBeLessThan(0.85);
      expect(out.symbols.STK.volShort!).toBeGreaterThan(0);
      expect(out.corr!.symbols).toEqual(['IDX', 'STK']);
    } finally {
      proc.kill();
    }
  }, 180_000);
});
