import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyTrade, newBar } from '../src/core/footprint';
import { PriceGrid } from '../src/core/types';
import { compileCustom, SandboxedDef } from '../src/indicators/custom';
import { IndicatorManager } from '../src/indicators/manager';
import { PluginAlert, PluginHost } from '../src/plugins/host';
import { SANDBOX_BUDGET } from '../src/sandbox/client';
import { usesDynamicImport } from '../src/sandbox/sandboxCore';

/** Expression (worker side) that is true when every privileged global is out of reach, per probe. */
const PROBES = {
  window: `typeof window === 'undefined' && typeof self.window === 'undefined'`,
  document: `typeof document === 'undefined'`,
  bridge: `typeof trademaxDesktop === 'undefined' && typeof globalThis.trademaxDesktop === 'undefined'`,
  network: `[typeof fetch, typeof XMLHttpRequest, typeof WebSocket, typeof EventSource, typeof importScripts, typeof navigator].every((t) => t === 'undefined')`,
  storage: `[typeof localStorage, typeof sessionStorage, typeof indexedDB, typeof caches].every((t) => t === 'undefined')`,
  messaging: `typeof postMessage === 'undefined' && typeof self.postMessage === 'undefined' && typeof BroadcastChannel === 'undefined'`,
  compile: `typeof eval === 'undefined' && typeof Function === 'undefined' && (() => 0).constructor === undefined && (async () => 0).constructor === undefined`,
};

const probeIndicator = `return {
  id: 'probe', name: 'Probe', placement: 'pane',
  outputs: [${Object.keys(PROBES).map((k) => `{ key: '${k}' }`).join(', ')}],
  compute(bars) {
    const one = (ok) => bars.close.map(() => (ok ? 1 : 0));
    return { ${Object.entries(PROBES).map(([k, v]) => `${k}: one(${v})`).join(', ')} };
  },
};`;

const grid = new PriceGrid(1);
function bar(start: number, delta: number) {
  const b = newBar(start, 100);
  applyTrade(b, { ts: start, price: 100, size: Math.abs(delta) + 10, side: delta >= 0 ? 'buy' : 'sell' }, grid);
  return b;
}

function bars(n: number) {
  return Array.from({ length: n }, (_, i) => ({ start: i * 60_000, open: 100, high: 101, low: 99, close: 100 + Math.sin(i), volume: 10, delta: 1 }));
}

// The test process plays the renderer: privileged globals exist here and must not leak into the sandbox.
const g = globalThis as Record<string, unknown>;
beforeEach(() => {
  g.window = { trademaxDesktop: { orders: {} } };
  g.document = { cookie: 'session' };
  g.trademaxDesktop = { orders: {} };
});
afterEach(() => {
  delete g.window;
  delete g.document;
  delete g.trademaxDesktop;
});

describe('sandboxed custom indicators', () => {
  it('uploaded code cannot see window, document, trademaxDesktop, network, storage or a code compiler', async () => {
    const r = await compileCustom(probeIndicator, 'js');
    expect(r.errors).toEqual([]);
    expect(r.testError).toBeUndefined();
    const m = new IndicatorManager(undefined, () => 0);
    m.setBars(bars(20));
    const out = await (r.def as SandboxedDef).computeAsync(m.ohlcv, {});
    for (const k of Object.keys(PROBES)) expect(out[k][0], k).toBe(1);
    r.dispose();
  });

  it('the definition itself is evaluated in the sandbox too', async () => {
    const src = `const leaks = [typeof window, typeof document, typeof trademaxDesktop].join(',');
      return { id: 'top', name: leaks, outputs: [{ key: 'x' }], compute: (b) => ({ x: b.close }) };`;
    const r = await compileCustom(src, 'js');
    expect(r.def?.name).toBe('undefined,undefined,undefined');
    r.dispose();
  });

  it('rejects dynamic import()', async () => {
    const r = await compileCustom(`import('https://example.invalid/x.js'); return {};`, 'js');
    expect(r.errors[0]).toMatch(/import\(\)/);
  });

  it('rejects import() / import.meta hidden behind comments, but allows identifiers like `important`', async () => {
    for (const src of ['import/**/("x")', 'import //\n("x")', 'import/* a */ /* b */\n.meta', 'import<!--\n("x")', 'const u = "//"; import/**/("x")', 'import\t(\n"x")'])
      expect(usesDynamicImport(src), src).toBe(true);
    for (const src of ['const important = 1; important(2);', 'reimport(x)', '"import"', 'x.imports.length']) expect(usesDynamicImport(src), src).toBe(false);
    const r = await compileCustom(`import/**/('https://example.invalid/x.js'); return {};`, 'js');
    expect(r.errors[0]).toMatch(/import\(\)/);
  });

  it('an endless loop at load time is stopped and reported', async () => {
    const r = await compileCustom('while (true) {}', 'js', { ...SANDBOX_BUDGET, init: 300 });
    expect(r.def).toBeUndefined();
    expect(r.errors[0]).toMatch(/exceeded the 300 ms time budget/);
  });

  it('an endless compute() is stopped and the instance disabled with the reason', async () => {
    const saved = { ...SANDBOX_BUDGET };
    SANDBOX_BUDGET.compute = 300;
    try {
      const m = new IndicatorManager(undefined, () => 0);
      // Passes the 300-bar test run, loops on real data.
      const src = `return { id: 'spin', name: 'Spin', outputs: [{ key: 'x' }],
        compute(b) { while (b.length > 300) {} return { x: b.close }; } };`;
      expect((await m.custom.save(src, 'js')).errors).toEqual([]);
      const inst = m.add('custom:spin')!;
      m.setBars(bars(400));
      m.result(inst.id);
      await m.idle();
      expect(m.result(inst.id)).toBeUndefined();
      expect(m.get(inst.id)!.visible).toBe(false);
      expect(m.get(inst.id)!.error).toMatch(/Disabled: Spin: compute\(\) exceeded the 300 ms time budget/);
    } finally {
      Object.assign(SANDBOX_BUDGET, saved);
    }
  });
});

describe('sandboxed plugins', () => {
  it('plugin code cannot see window, document or trademaxDesktop', async () => {
    const host = new PluginHost();
    const state = Object.entries(PROBES)
      .map(([k, v]) => `api.state.${k} = ${v};`)
      .join('\n');
    const p = await host.load(`return { name: 'probe', onBar() { ${state} } };`);
    host.onBar(bar(0, 1));
    await host.flush();
    for (const k of Object.keys(PROBES)) expect(p.state[k], k).toBe(true);
  });

  it('batches hooks and proxies api calls back to the host', async () => {
    const host = new PluginHost();
    const alerts: PluginAlert[] = [];
    host.onAlert((a) => alerts.push(a));
    const p = await host.load(
      `let n = 0;
      return {
        name: 'proxy',
        onTrade(t) { n++; api.state.n = n; },
        onBar(b) { api.clearLines(); api.drawLine(b.close, '#fff', 'last'); api.marker(b.start, b.close, '#0f0', 'm'); api.alert('bar ' + b.start, 'info'); },
      };`,
    );
    for (let i = 0; i < 250; i++) host.onTrade({ ts: i, price: 100, size: 1, side: 'buy' });
    host.onBar(bar(1, 5));
    host.onBar(bar(2, 5));
    await host.flush();
    expect(p.state.n).toBe(250);
    expect(host.allLines()).toHaveLength(1);
    expect(host.allLines()[0]).toMatchObject({ price: 100, label: 'last', source: 'proxy' });
    expect(host.markers.map((m) => m.ts)).toEqual([1, 2]);
    expect(alerts.map((a) => [a.text, a.level])).toEqual([
      ['bar 1', 'info'],
      ['bar 2', 'info'],
    ]);
  });

  it('a looping hook is stopped, the plugin disabled and reported; others keep running', async () => {
    const host = new PluginHost(2000, 20, { budget: { init: 1000, events: 300 } });
    const alerts: PluginAlert[] = [];
    host.onAlert((a) => alerts.push(a));
    const bad = await host.load(`return { name: 'spin', onBar() { for (;;) {} } };`);
    const good = await host.load(`let n = 0; return { name: 'count', onBar() { api.state.n = ++n; } };`);
    host.onBar(bar(0, 1));
    await host.flush();
    expect(bad.disabled).toBe(true);
    expect(bad.error).toMatch(/spin: a hook exceeded the 300 ms time budget/);
    expect(alerts.some((a) => a.level === 'warn' && /time budget/.test(a.text))).toBe(true);
    host.onBar(bar(1, 1));
    await host.flush();
    expect(good.disabled).toBe(false);
    expect(good.state.n).toBe(2);
  });
});
