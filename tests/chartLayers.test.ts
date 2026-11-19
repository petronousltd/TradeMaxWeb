import { describe, expect, it } from 'vitest';
import { chartLayers, clearChartLayers, registerChartLayer } from '../src/ui/chartLayers';

describe('chart-layer registry (Clear chart)', () => {
  it('switches every layer that is on off, skips the ones already off, survives a broken layer', () => {
    const st = { a: true, b: false, c: true };
    registerChartLayer('t.a', { label: 'A', isOn: () => st.a, off: () => (st.a = false) });
    registerChartLayer('t.b', { label: 'B', isOn: () => st.b, off: () => (st.b = false) });
    registerChartLayer('t.broken', {
      label: 'Broken',
      isOn: () => true,
      off: () => {
        throw new Error('boom');
      },
    });
    registerChartLayer('t.c', { label: 'C', isOn: () => st.c, off: () => (st.c = false) });
    const done = clearChartLayers().filter((l) => ['A', 'B', 'C', 'Broken'].includes(l));
    expect(done).toEqual(['A', 'C']);
    expect(st).toEqual({ a: false, b: false, c: false });
    // Re-registering an id replaces it.
    registerChartLayer('t.a', { label: 'A2', isOn: () => false, off: () => undefined });
    expect(chartLayers().get('t.a')?.label).toBe('A2');
  });
});
