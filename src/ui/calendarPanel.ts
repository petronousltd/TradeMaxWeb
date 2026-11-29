import { OrderflowApp } from '../app';
import { blackoutWindows, CalendarEvent, calendarSourceText, fetchCalendar, filterEvents, Impact, nextEvent } from '../analysis/calendar';
import { ChartView } from './chart';

/**
 * Calendar tab: this week's events (local time), countdown to the next one, 5-minute warnings in the log,
 * vertical event markers on the chart, and the strategy news blackout (no new entries around events).
 */
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export class CalendarPanel {
  private events: CalendarEvent[] = [];
  private warned = new Set<string>();
  private error?: string;

  constructor(
    private readonly app: OrderflowApp,
    chart: ChartView,
  ) {
    chart.timeMarkers = () =>
      $<HTMLInputElement>('newsLines').checked
        ? this.selected().map((e) => ({ ts: e.ts, color: e.impact === 'High' ? '#ff8a80' : '#ffd54f', label: `${e.currency} ${e.title}` }))
        : [];
    for (const id of ['calImpact', 'calCcy', 'calBlackout', 'calBefore', 'calAfter']) $(id).addEventListener('change', () => this.update());
    $('calLoad').addEventListener('click', () => void this.load(true));
    void this.load(false);
    // 15 min: Nasdaq actuals land minutes after a release (ForexFactory itself is still fetched at most hourly).
    setInterval(() => void this.load(false), 900_000);
    setInterval(() => this.tick(), 15_000);
  }

  /** Blackout windows for the strategy config (empty when the toggle is off). */
  blackouts(): Array<{ from: number; to: number; title: string }> {
    if (!$<HTMLInputElement>('calBlackout').checked) return [];
    return blackoutWindows(this.selected(), Number($<HTMLInputElement>('calBefore').value) || 0, Number($<HTMLInputElement>('calAfter').value) || 0);
  }

  private selected(): CalendarEvent[] {
    return filterEvents(this.events, $<HTMLSelectElement>('calImpact').value as Impact, $<HTMLSelectElement>('calCcy').value || undefined);
  }

  private async load(force: boolean): Promise<void> {
    try {
      this.events = await fetchCalendar(force);
      this.error = undefined;
    } catch (e) {
      this.error = String(e);
    }
    this.update();
  }

  /** Re-render and push blackouts into the running strategy. */
  private update(): void {
    if (this.app.strategy) this.app.strategy.cfg.newsBlackouts = this.blackouts();
    this.app.dirty = true;
    this.render();
  }

  private render(): void {
    if (this.error && !this.events.length) {
      $('calList').innerHTML = `<span class="neg">${esc(this.error)}</span>`;
      return;
    }
    const now = Date.now();
    const evs = this.selected();
    const days = new Map<string, CalendarEvent[]>();
    for (const e of evs) {
      const d = new Date(e.ts).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
      days.set(d, [...(days.get(d) ?? []), e]);
    }
    $('calList').className = 'crowd cal';
    $('calList').innerHTML = evs.length
      ? [...days]
          .map(
            ([d, list]) =>
              `<div class="day">${d}</div>` +
              list
                .map(
                  (e) => `<div class="ev ${e.impact}${e.ts < now ? ' past' : ''}" title="${esc(e.impact)} impact">
                    <span>${new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span><span>${esc(e.currency)}</span>
                    <span>${esc(e.title)}${e.tentative ? ' <span class="muted" title="Nasdaq gives no release time">(all day)</span>' : ''}</span><span title="forecast">${esc(e.forecast)}</span><span class="muted" title="previous">${esc(e.previous)}</span><span class="act" title="actual (Nasdaq)">${esc(e.actual ?? '')}</span></div>`,
                )
                .join(''),
          )
          .join('') + `<div class="src muted">Forecast · previous · actual — ${esc(calendarSourceText())}</div>`
      : '<span class="muted">No events match the filter this week.</span>';
    this.renderNext();
  }

  private renderNext(): void {
    const n = nextEvent(this.selected(), Date.now());
    if (!n) {
      $('calNext').innerHTML = '<span class="muted">No upcoming events this week.</span>';
      return;
    }
    const mins = Math.round((n.ts - Date.now()) / 60_000);
    const when = mins < 60 ? `${mins} min` : mins < 1440 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${Math.floor(mins / 1440)} d`;
    const active = this.blackouts().find((w) => Date.now() >= w.from && Date.now() < w.to);
    $('calNext').innerHTML =
      `Next: <b class="${n.impact === 'High' ? 'neg' : ''}">${esc(n.currency)} ${esc(n.title)}</b> in ${when}` +
      (active ? `<div class="neg">⛔ Blackout active — strategy will not enter (${esc(active.title)})</div>` : '');
  }

  /** 5-minute warning for upcoming selected events, once each. */
  private tick(): void {
    const now = Date.now();
    for (const e of this.selected()) {
      const key = `${e.ts}|${e.title}`;
      if (e.ts - now > 0 && e.ts - now <= 5 * 60_000 && !this.warned.has(key)) {
        this.warned.add(key);
        this.app.pushEvent({ ts: this.app.lastTrade?.ts ?? now, level: 'warn', text: `📅 ${e.impact} impact in ${Math.ceil((e.ts - now) / 60_000)} min: ${e.currency} ${e.title}` });
      }
    }
    this.renderNext();
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
