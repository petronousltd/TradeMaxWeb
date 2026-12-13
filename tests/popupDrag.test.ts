import { describe, expect, it } from 'vitest';
import { clampPos, isPopupClass, KEEP_VISIBLE_PX } from '../src/ui/popupDrag';

describe('move any popup', () => {
  it('recognises popup class names, not layout ones', () => {
    for (const c of ['mps-pop', 'rdd-menu', 'mini-menu', 'net-pop open', 'x-modal', 'tm-dialog', 'ce-tzmenu']) expect(isPopupClass(c)).toBe(true);
    for (const c of ['panel', 'ribbon', 'mini-popbtn', 'side', 'chartWrap', 'menubar-item']) expect(isPopupClass(c)).toBe(false);
  });
  it('keeps a dragged popup reachable', () => {
    expect(clampPos(100, 100, 300, 200, 1000, 800)).toEqual({ x: 100, y: 100 });
    expect(clampPos(-900, -50, 300, 200, 1000, 800)).toEqual({ x: KEEP_VISIBLE_PX - 300, y: 0 });
    expect(clampPos(5000, 5000, 300, 200, 1000, 800)).toEqual({ x: 1000 - KEEP_VISIBLE_PX, y: 800 - KEEP_VISIBLE_PX });
  });
});

describe('busy messages get the animated graphic', () => {
  it('matches loading texts only', async () => {
    const { isBusyText } = await import('../src/ui/loadingFx');
    for (const s of ['Loading…', 'Scanning… 12/40', 'Loading symbols…', '⏳ Running backtest…', 'Loading history...']) expect(isBusyText(s)).toBe(true);
    for (const s of ['Loaded 40 symbols', 'Running', 'No depth in this feed', 'Load template']) expect(isBusyText(s)).toBe(false);
  });
});

describe('Users page', () => {
  it('shows last seen briefly', async () => {
    const { ago } = await import('../src/ui/adminUsersMount');
    const now = 1_000_000_000;
    expect(ago(null, now)).toBe('—');
    expect(ago(now - 10_000, now)).toBe('now');
    expect(ago(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(ago(now - 3 * 3600_000, now)).toBe('3 h ago');
    expect(ago(now - 2 * 86400_000, now)).toBe('2 d ago');
  });
});
