import { describe, expect, it } from 'vitest';
import { closePanel, panelAt, panelFrame, panelPos, panelsHidden, setAllPanelsHidden } from '../src/ui/panelDrag';

describe('movable chart panels: close and hide all', () => {
  it('a closed panel is drawn off-screen and cannot be grabbed; showing all brings it back', () => {
    panelFrame(1000, 600);
    expect(panelPos('t:a', 10, 10, 100, 50)).toEqual({ x: 10, y: 10 });
    expect(panelAt(20, 20)).toBe('t:a');
    closePanel('t:a');
    panelFrame(1000, 600);
    expect(panelPos('t:a', 10, 10, 100, 50).x).toBeLessThan(-1000);
    expect(panelAt(20, 20)).toBeUndefined();
    expect(panelsHidden()).toEqual({ all: false, closed: 1 });
    setAllPanelsHidden(false);
    panelFrame(1000, 600);
    expect(panelPos('t:a', 10, 10, 100, 50)).toEqual({ x: 10, y: 10 });
  });
  it('hide all hides every panel until shown again', () => {
    setAllPanelsHidden(true);
    panelFrame(1000, 600);
    expect(panelPos('t:b', 10, 10, 100, 50).x).toBeLessThan(-1000);
    setAllPanelsHidden(false);
    panelFrame(1000, 600);
    expect(panelPos('t:b', 10, 10, 100, 50).x).toBe(10);
  });
});
