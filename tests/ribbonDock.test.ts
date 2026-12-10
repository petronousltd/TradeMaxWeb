import { describe, expect, it } from 'vitest';
import { applyOrder, dockSideAt } from '../src/ui/ribbonDock';

describe('ribbon dock', () => {
  it('a drop near an edge docks there, elsewhere it floats', () => {
    expect(dockSideAt(10, 400, 1600, 900)).toBe('left');
    expect(dockSideAt(1590, 400, 1600, 900)).toBe('right');
    expect(dockSideAt(800, 20, 1600, 900)).toBe('top');
    expect(dockSideAt(800, 880, 1600, 900)).toBe('bottom');
    expect(dockSideAt(800, 450, 1600, 900)).toBe('float');
    // A corner goes to the nearer edge.
    expect(dockSideAt(30, 10, 1600, 900)).toBe('top');
  });

  it('saved order: known items follow it, new ones keep their place', () => {
    expect(applyOrder(['a', 'b', 'c', 'd'], (x) => x, ['c', 'a'])).toEqual(['c', 'b', 'a', 'd']);
    expect(applyOrder(['a', 'b'], (x) => x, [])).toEqual(['a', 'b']);
    expect(applyOrder(['x', 'a', 'b'], (x) => x, ['b', 'a', 'gone'])).toEqual(['x', 'b', 'a']);
  });
});
