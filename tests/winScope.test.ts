import { describe, expect, it } from 'vitest';
import { scopeStorage, windowIdFrom } from '../src/ui/winScope';
import { EXTRA_PANES, LAYOUTS } from '../src/ui/multiChart';

/** Minimal Storage-like class: the scope patches its prototype, like Storage.prototype in the page. */
class FakeStorage {
  m = new Map<string, string>();
  getItem(k: string): string | null {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, String(v));
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
}

describe('chart windows', () => {
  it('reads the window number from the page address (main window = 1)', () => {
    expect(windowIdFrom('')).toBe(1);
    expect(windowIdFrom('?win=1')).toBe(1);
    expect(windowIdFrom('?win=3&kind=binance')).toBe(3);
    expect(windowIdFrom('?win=abc')).toBe(1);
    expect(windowIdFrom('?win=999')).toBe(1);
  });

  it("a chart window starts from the main window's settings, then keeps its own", () => {
    class Proto extends FakeStorage {}
    const shared = new Proto(); // localStorage of the page
    const other = new Proto(); // e.g. sessionStorage: untouched
    shared.setItem('trademax.layout', '4');
    shared.setItem('trademax.vpSuite.v1', '{"enabled":true}');
    scopeStorage(Proto.prototype, shared, 'w2:');
    expect(shared.getItem('trademax.layout')).toBe('4'); // inherited
    shared.setItem('trademax.layout', '9');
    expect(shared.getItem('trademax.layout')).toBe('9');
    expect(shared.m.get('trademax.layout')).toBe('4'); // the main window keeps its value
    expect(shared.m.get('w2:trademax.layout')).toBe('9');
    shared.removeItem('trademax.vpSuite.v1');
    expect(shared.getItem('trademax.vpSuite.v1')).toBeNull(); // removed here: no fall-back to the main value
    expect(shared.m.get('trademax.vpSuite.v1')).toBe('{"enabled":true}');
    other.setItem('x', '1');
    expect(other.m.get('x')).toBe('1');
    expect(other.getItem('x')).toBe('1');
  });

  it('layouts up to 9 charts', () => {
    expect(LAYOUTS).toEqual(['1', '2h', '2v', '3', '4', '6', '8', '9']);
    expect(LAYOUTS.map((l) => EXTRA_PANES[l] + 1)).toEqual([1, 2, 2, 3, 4, 6, 8, 9]);
  });
});
