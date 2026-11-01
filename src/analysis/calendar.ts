/**
 * Economic calendar from the free ForexFactory weekly feed (nfs.faireconomy.media/ff_calendar_thisweek.json).
 * The feed sends no CORS header, so the desktop app fetches it in the main process and the dev server proxies
 * it under /ffcal; a plain browser build cannot load it. Fields per event: title, country (currency), date
 * (ISO with offset), impact ('High' | 'Medium' | 'Low' | 'Holiday'), forecast, previous.
 * The feed publishes forecasts/previous only (no actuals) and asks clients not to poll aggressively — cache ≥ 1h.
 */

export type Impact = 'High' | 'Medium' | 'Low' | 'Holiday';

export interface CalendarEvent {
  ts: number;
  title: string;
  currency: string;
  impact: Impact;
  forecast: string;
  previous: string;
}

const IMPACT_RANK: Record<Impact, number> = { Holiday: 0, Low: 1, Medium: 2, High: 3 };

export function parseCalendar(rows: Array<Record<string, unknown>>): CalendarEvent[] {
  return rows
    .map((r) => ({
      ts: Date.parse(String(r.date)),
      title: String(r.title ?? ''),
      currency: String(r.country ?? ''),
      impact: (['High', 'Medium', 'Low', 'Holiday'].includes(String(r.impact)) ? r.impact : 'Low') as Impact,
      forecast: String(r.forecast ?? ''),
      previous: String(r.previous ?? ''),
    }))
    .filter((e) => Number.isFinite(e.ts) && e.title)
    .sort((a, b) => a.ts - b.ts);
}

/** Events at or above `minImpact` (holidays excluded), optionally for one currency. */
export function filterEvents(events: CalendarEvent[], minImpact: Impact, currency?: string): CalendarEvent[] {
  return events.filter((e) => e.impact !== 'Holiday' && IMPACT_RANK[e.impact] >= IMPACT_RANK[minImpact] && (!currency || e.currency === currency));
}

/** Strategy blackout windows [ts − before, ts + after) for the given events. */
export function blackoutWindows(events: CalendarEvent[], beforeMin: number, afterMin: number): Array<{ from: number; to: number; title: string }> {
  return events.map((e) => ({ from: e.ts - beforeMin * 60_000, to: e.ts + afterMin * 60_000, title: `${e.currency} ${e.title}` }));
}

/** Next event at/after `now`. */
export function nextEvent(events: CalendarEvent[], now: number): CalendarEvent | undefined {
  return events.find((e) => e.ts >= now);
}

interface DesktopCalendar {
  calendar?: () => Promise<string>;
}

let cached: { at: number; events: CalendarEvent[] } | undefined;

/** Loads this week's calendar (desktop IPC → dev proxy), cached for an hour. */
export async function fetchCalendar(force = false): Promise<CalendarEvent[]> {
  if (!force && cached && Date.now() - cached.at < 3_600_000) return cached.events;
  const desktop = (window as unknown as { trademaxDesktop?: DesktopCalendar }).trademaxDesktop;
  let text: string;
  if (desktop?.calendar) text = await desktop.calendar();
  else {
    const r = await fetch('/ffcal/ff_calendar_thisweek.json');
    if (r.status === 429) throw new Error('calendar provider is rate-limiting this network (HTTP 429) — try Refresh in a few minutes');
    if (!r.ok) throw new Error(`calendar HTTP ${r.status} (needs the desktop app or the dev server)`);
    text = await r.text();
  }
  const events = parseCalendar(JSON.parse(text) as Array<Record<string, unknown>>);
  cached = { at: Date.now(), events };
  return events;
}
