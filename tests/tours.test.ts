import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { APP_TOUR, SIDE_ALL_TOUR, SIDE_INFO, TAB_INFO, TAB_TOURS, TOURS, toursDone } from '../src/ide/tours';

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

  it('gives every ribbon tab and every side panel in the app its own tour text', () => {
    const html = readFileSync('index.html', 'utf8');
    const tabs = [...html.matchAll(/data-rtab="([A-Za-z]+)"/g)].map((m) => m[1]).filter((t) => t !== 'analysis');
    expect(tabs.length).toBeGreaterThan(10);
    for (const t of tabs) expect(TAB_INFO[t]?.intro, t).toBeTruthy();
    const side = [...html.matchAll(/class="tab[^"]*" data-tab="([A-Za-z]+)"/g)].map((m) => m[1]);
    expect(side.length).toBeGreaterThan(5);
    for (const t of side) expect(SIDE_INFO[t], t).toBeTruthy();
  });

  it('lists one tour per tab plus the side-panel tour, all with unique ids', () => {
    expect(TAB_TOURS.length).toBe(Object.keys(TAB_INFO).length);
    for (const t of [...TAB_TOURS, SIDE_ALL_TOUR]) expect(TOURS).toContain(t);
    expect(new Set(TOURS.map((t) => t.id)).size).toBe(TOURS.length);
    // Steps are built from the live ribbon; without a DOM there are none (and nothing throws).
    expect(TAB_TOURS[0].steps).toEqual([]);
  });

  it('points the quick tour at the per-tab tour button', () => {
    expect(APP_TOUR.steps.some((s) => s.sel === '#tabTourBtn')).toBe(true);
  });
});
