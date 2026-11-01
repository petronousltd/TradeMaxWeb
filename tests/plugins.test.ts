import { describe, expect, it } from 'vitest';
import { applyTrade, newBar } from '../src/core/footprint';
import { PriceGrid } from '../src/core/types';
import { PluginAlert, PluginHost } from '../src/plugins/host';

const grid = new PriceGrid(1);
function bar(start: number, delta: number) {
  const b = newBar(start, 100);
  applyTrade(b, { ts: start, price: 100, size: Math.abs(delta) + 10, side: delta >= 0 ? 'buy' : 'sell' }, grid);
  applyTrade(b, { ts: start, price: 100, size: 10, side: delta >= 0 ? 'sell' : 'buy' }, grid);
  return b;
}

describe('plugin host', () => {
  it('loads a JS plugin and collects its markers, lines and alerts', () => {
    const host = new PluginHost();
    const alerts: PluginAlert[] = [];
    host.onAlert((a) => alerts.push(a));
    host.load(
      `return {
        name: 'spike',
        onBar(bar) {
          const avg = Number(api.state.avg || Math.abs(bar.delta));
          if (Math.abs(bar.delta) > 3 * avg) { api.marker(bar.start, bar.close, '#0f0', 'spike'); api.alert('spike!'); }
          api.state.avg = 0.9 * avg + 0.1 * Math.abs(bar.delta);
          api.clearLines(); api.line(bar.close, '#fff', 'last');
        },
      };`,
      'file.js',
    );
    for (let i = 0; i < 10; i++) host.onBar(bar(i, 5));
    host.onBar(bar(10, 100));
    expect(host.plugins[0].name).toBe('spike');
    expect(host.markers).toHaveLength(1);
    expect(host.markers[0]).toMatchObject({ ts: 10, label: 'spike' });
    expect(alerts.map((a) => a.text)).toEqual(['spike!']);
    expect(host.allLines()).toHaveLength(1);
  });

  it('isolates and eventually disables a throwing plugin', () => {
    const host = new PluginHost(100, 3);
    const alerts: PluginAlert[] = [];
    host.onAlert((a) => alerts.push(a));
    host.load(`return { name: 'bad', onBar() { throw new Error('boom'); } };`);
    host.load(`let n = 0; return { name: 'good', onBar() { n++; api.state.n = n; } };`);
    for (let i = 0; i < 5; i++) host.onBar(bar(i, 1));
    expect(host.plugins[0].disabled).toBe(true);
    expect(host.plugins[1].disabled).toBe(false);
    expect(alerts.some((a) => /disabled after 3 errors/.test(a.text))).toBe(true);
  });

  it('reports syntax errors at load time', () => {
    expect(() => new PluginHost().load('return {')).toThrow();
  });
});
