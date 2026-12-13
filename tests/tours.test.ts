import { describe, expect, it } from 'vitest';
import { APP_TOUR, TOURS, toursDone } from '../src/ide/tours';

describe('app tours', () => {
  it('lists the quick tour first, with unique ids', () => {
    expect(TOURS[0]).toBe(APP_TOUR);
    expect(new Set(TOURS.map((t) => t.id)).size).toBe(TOURS.length);
  });

  it('quick tour opens and closes with centred cards and covers the key areas', () => {
    const s = APP_TOUR.steps;
    expect(s[0].sel).toBeUndefined();
    expect(s[s.length - 1].sel).toBeUndefined();
    expect(s[s.length - 1].title).toMatch(/set/i);
    const all = s.flatMap((x) => (x.sel === undefined ? [] : Array.isArray(x.sel) ? x.sel : [x.sel])).join(' ');
    for (const q of ['.rtabs', '#cxBtn', '#charts', '.domPanel', '#stOpenBtn', '#fgBtn', '#vendorConnections', 'mini-popbtn', 'data-rtab="help"']) expect(all).toContain(q);
  });

  it('keeps step texts short', () => {
    for (const st of APP_TOUR.steps) expect(st.text.length).toBeLessThanOrEqual(130);
  });

  it('reads progress safely without storage', () => {
    expect(toursDone()).toEqual([]);
  });
});
