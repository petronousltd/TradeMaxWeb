/**
 * Economic calendar from the free ForexFactory weekly feed (nfs.faireconomy.media/ff_calendar_thisweek.json).
 * The feed sends no CORS header, so the desktop app fetches it in the main process and the dev server proxies
 * it under /ffcal; a plain browser build cannot load it. Fields per event: title, country (currency), date
 * (ISO with offset), impact ('High' | 'Medium' | 'Low' | 'Holiday'), forecast, previous.
 * The feed publishes forecasts/previous only (no actuals) and asks clients not to poll aggressively — cache ≥ 1h.
 *
 * Actual values come from the Nasdaq calendar (api.nasdaq.com calendar/economicevents — the endpoint OpenBB's
 * `economy.calendar(provider='nasdaq')` wraps), fetched by the main process ('nasdaq-calendar-day', electron/
 * openbb.cjs) or the dev proxy /nasdaqcal: 7 days back to 7 days ahead with country, event, consensus, previous,
 * actual. Two quirks, verified against ForexFactory in Nov 2026 (ISM Tue 10:00 came back under Wednesday; Thursday's
 * jobless claims and Friday's payrolls under Friday / Saturday): `date=D` returns the events of day D − 1, so day D
 * is asked as D + 1 (OpenBB keeps Nasdaq's label and skips Saturdays, losing every Friday release — so TradeMax
 * does not use OpenBB's route for this). The "gmt" column is US Eastern wall clock ("All Day" / "Tentative" = no
 * time). Nasdaq has no impact rating, so each Nasdaq row is matched to the ForexFactory event of the same currency
 * at the same minute with the most similar title (plus agreeing previous / consensus values): that event (its id,
 * title and impact) gets the actual. Unmatched Nasdaq rows are added with an impact from their name (keyword rule).
 * ForexFactory alone when Nasdaq is unreachable; Nasdaq alone when the ForexFactory feed fails.
 */
import { easternToUtc } from '../feeds/vendors/common';

export type Impact = 'High' | 'Medium' | 'Low' | 'Holiday';

export interface CalendarEvent {
  ts: number;
  title: string;
  currency: string;
  impact: Impact;
  forecast: string;
  previous: string;
  /** Released value (Nasdaq via OpenBB, or a CSV import); absent before the release or without the sidecar. */
  actual?: string;
  /** Nasdaq gave no time (all day / tentative): `ts` is 00:00 New York. */
  tentative?: boolean;
  /** 'ff' ForexFactory (possibly with a Nasdaq actual), 'nasdaq' Nasdaq only. */
  source?: 'ff' | 'nasdaq';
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
  // A release without a time (Nasdaq "All Day" / "Tentative") would black out midnight New York: left out.
  return events.filter((e) => !e.tentative).map((e) => ({ from: e.ts - beforeMin * 60_000, to: e.ts + afterMin * 60_000, title: `${e.currency} ${e.title}` }));
}

/** Next event at/after `now`. */
export function nextEvent(events: CalendarEvent[], now: number): CalendarEvent | undefined {
  return events.find((e) => e.ts >= now);
}

// ── Nasdaq calendar (OpenBB) ──

/** Nasdaq country names → the currency the event moves (ForexFactory's `country` field). */
export const COUNTRY_CCY: Record<string, string> = {
  'united states': 'USD', 'euro zone': 'EUR', eurozone: 'EUR', 'euro area': 'EUR', germany: 'EUR', france: 'EUR', italy: 'EUR', spain: 'EUR',
  netherlands: 'EUR', belgium: 'EUR', austria: 'EUR', ireland: 'EUR', portugal: 'EUR', finland: 'EUR', greece: 'EUR',
  'united kingdom': 'GBP', japan: 'JPY', australia: 'AUD', 'new zealand': 'NZD', canada: 'CAD', switzerland: 'CHF', china: 'CNY',
  'hong kong': 'HKD', singapore: 'SGD', sweden: 'SEK', norway: 'NOK', denmark: 'DKK', poland: 'PLN', hungary: 'HUF',
  'czech republic': 'CZK', turkey: 'TRY', russia: 'RUB', 'south africa': 'ZAR', mexico: 'MXN', brazil: 'BRL', india: 'INR',
  'south korea': 'KRW', korea: 'KRW', indonesia: 'IDR', israel: 'ILS', chile: 'CLP', colombia: 'COP', argentina: 'ARS', taiwan: 'TWD',
};

const HIGH_RE = /non-?farm|payrolls|unemployment rate|\bcpi\b|consumer price|\bpce\b|\bgdp\b|interest rate decision|rate decision|cash rate|fomc (statement|minutes|press|economic projections)|fed chair|powell|ecb president|lagarde|monetary policy (statement|report)|retail sales|ism (manufacturing|non-manufacturing|services) pmi|employment change|average (hourly|weekly) earnings|jolts/i;
const MED_RE = /\bpmi\b|\bppi\b|producer price|jobless claims|durable goods|trade balance|consumer confidence|sentiment|industrial production|housing starts|building permits|home sales|speaks|speech|\bifo\b|\bzew\b|core inflation|wage|claimant count|current account|manufacturing production|factory orders|business confidence|crude oil inventories/i;

/** Impact from the event name (Nasdaq has no rating): the releases ForexFactory usually rates High / Medium. */
export function impactFromName(name: string): Impact {
  return HIGH_RE.test(name) ? 'High' : MED_RE.test(name) ? 'Medium' : 'Low';
}

const ENTITIES: Record<string, string> = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };
const decode = (v: unknown): string => String(v ?? '').replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/g, (m) => ENTITIES[m] ?? m);

/** Empty markers Nasdaq uses: '', ' ', '&nbsp;', '-', '--', 'N/A'. */
const clean = (v: unknown): string => {
  const s = decode(v).trim();
  return s === '-' || s === '--' || /^n\/?a$/i.test(s) ? '' : s;
};

/** Calendar day after `day` (YYYY-MM-DD) — the `date=` that returns `day`'s events. */
export function nasdaqQueryDate(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/**
 * Nasdaq `calendar/economicevents` rows (`data.rows`) for the events of `day` (YYYY-MM-DD, already corrected for
 * the one-day shift) → events. `gmt` is US Eastern wall clock "HH:MM" ("All Day" / "Tentative" / "24H" = no time:
 * 00:00 New York, flagged tentative); unknown countries are dropped.
 */
export function parseNasdaqDay(day: string, rows: Array<Record<string, unknown>>): CalendarEvent[] {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!dm) return [];
  const [y, mo, d] = dm.slice(1).map(Number);
  const out: CalendarEvent[] = [];
  for (const r of rows) {
    const ccy = COUNTRY_CCY[clean(r.country).toLowerCase()];
    const title = clean(r.eventName ?? r.event).replace(/\s+/g, ' ');
    if (!ccy || !title) continue;
    const tm = /^(\d{1,2}):(\d{2})$/.exec(clean(r.gmt));
    const actual = clean(r.actual);
    out.push({
      ts: easternToUtc(y, mo, d, tm ? Number(tm[1]) : 0, tm ? Number(tm[2]) : 0, 0),
      title,
      currency: ccy,
      impact: impactFromName(title),
      forecast: clean(r.consensus),
      previous: clean(r.previous),
      ...(actual ? { actual } : {}),
      ...(tm ? {} : { tentative: true }),
      source: 'nasdaq' as const,
    });
  }
  return out.sort((p, q) => p.ts - q.ts);
}

/** Response JSON of one `date=` query → its rows (empty when Nasdaq has none). */
export function nasdaqRows(text: string): Array<Record<string, unknown>> {
  const j = JSON.parse(text) as { data?: { rows?: unknown } | null };
  return Array.isArray(j?.data?.rows) ? (j.data!.rows as Array<Record<string, unknown>>) : [];
}

const STOP = new Set(['the', 'of', 'and', 'a', 'mom', 'yoy', 'qoq', 'm', 'y', 'q', 'sa', 'nsa', 'index', 'rate', 'change', 's', 'final', 'prelim', 'preliminary', 'flash']);
const SYN: Array<[RegExp, string]> = [
  [/non[- ]?farm (employment change|payrolls)/g, 'nfp'],
  [/consumer price index|\bcpi\b/g, 'cpi'],
  [/producer price index|\bppi\b/g, 'ppi'],
  [/gross domestic product|\bgdp\b/g, 'gdp'],
  [/purchasing managers'? index|\bpmi\b/g, 'pmi'],
  [/initial jobless claims|unemployment claims|jobless claims/g, 'claims'],
  [/jolts job openings|jolts/g, 'jolts'],
  [/non-?manufacturing/g, 'services'],
  [/\buom\b|university of michigan/g, 'michigan'],
];
function tokens(title: string): Set<string> {
  let t = title.toLowerCase();
  for (const [re, w] of SYN) t = t.replace(re, ` ${w} `);
  return new Set(t.split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w)));
}
/** Jaccard similarity of the normalised title words (0…1). */
export function titleSimilarity(a: string, b: string): number {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / (A.size + B.size - n);
}

/** Same printed number ("7.49M" vs "7.490M", "0.3%" vs "0.30%"); false when either is empty or not numeric. */
export function sameNumber(a: string, b: string): boolean {
  const n = (s: string) => {
    const m = /^\s*([-+]?[\d,]*\.?\d+)\s*([kmbt%]?)/i.exec(s);
    return m ? `${Number(m[1].replace(/,/g, ''))}${m[2].toUpperCase()}` : undefined;
  };
  const x = n(a);
  return x !== undefined && x === n(b);
}

/**
 * ForexFactory events enriched with Nasdaq actuals (and consensus when FF has no forecast), plus the Nasdaq events
 * ForexFactory does not list. A match = same currency, release within `tolMs`, title similarity ≥ `minSim`; the
 * score adds 0.5 when the previous values agree and 0.25 when forecast = consensus (FF lists "CPI m/m" and "CPI
 * y/y" where Nasdaq has two rows named "CPI": the numbers tell them apart). Each event is matched at most once (best
 * pairs first).
 */
export function mergeCalendars(ff: CalendarEvent[], nq: CalendarEvent[], o: { tolMs?: number; minSim?: number } = {}): CalendarEvent[] {
  const tol = o.tolMs ?? 90_000;
  const minSim = o.minSim ?? 0.34;
  const pairs: Array<{ i: number; j: number; s: number }> = [];
  ff.forEach((f, i) =>
    nq.forEach((n, j) => {
      if (f.currency !== n.currency || n.tentative || Math.abs(f.ts - n.ts) > tol) return;
      const t = titleSimilarity(f.title, n.title);
      if (t < minSim) return;
      pairs.push({ i, j, s: t + (sameNumber(f.previous, n.previous) ? 0.5 : 0) + (sameNumber(f.forecast, n.forecast) ? 0.25 : 0) });
    }),
  );
  pairs.sort((a, b) => b.s - a.s);
  const usedF = new Set<number>();
  const usedN = new Set<number>();
  const out: CalendarEvent[] = ff.map((f) => ({ ...f, source: 'ff' as const }));
  for (const p of pairs) {
    if (usedF.has(p.i) || usedN.has(p.j)) continue;
    usedF.add(p.i);
    usedN.add(p.j);
    const n = nq[p.j];
    const f = out[p.i];
    out[p.i] = { ...f, actual: n.actual ?? f.actual, forecast: f.forecast || n.forecast, previous: f.previous || n.previous };
  }
  nq.forEach((n, j) => {
    if (!usedN.has(j)) out.push(n);
  });
  return out.sort((a, b) => a.ts - b.ts);
}

interface DesktopCalendar {
  calendar?: () => Promise<string>;
  nasdaqCalendarDay?: (date: string) => Promise<string>;
}
const desktopApi = () => (globalThis as unknown as { trademaxDesktop?: DesktopCalendar }).trademaxDesktop;

/** Which sources the last load used (for the UI): ForexFactory, Nasdaq, and why one is missing. */
export interface CalendarSources {
  ff: boolean;
  nasdaq: boolean;
  ffError?: string;
  nasdaqError?: string;
  at: number;
}
let sources: CalendarSources = { ff: false, nasdaq: false, at: 0 };
export const calendarSources = (): CalendarSources => sources;

let ffCache: { at: number; events: CalendarEvent[] } | undefined;
let cached: { at: number; events: CalendarEvent[] } | undefined;

async function fetchFF(force: boolean): Promise<CalendarEvent[]> {
  // The feed asks for ≤ 1 request an hour, even when the merged calendar refreshes sooner (Refresh: ≥ 5 min).
  if (ffCache && Date.now() - ffCache.at < (force ? 300_000 : 3_600_000)) return ffCache.events;
  const desktop = desktopApi();
  let text: string;
  if (desktop?.calendar) text = await desktop.calendar();
  else {
    const r = await fetch('/ffcal/ff_calendar_thisweek.json');
    if (r.status === 429) throw new Error('calendar provider is rate-limiting this network (HTTP 429) — try Refresh in a few minutes');
    if (!r.ok) throw new Error(`calendar HTTP ${r.status} (needs the desktop app or the dev server)`);
    text = await r.text();
  }
  const events = parseCalendar(JSON.parse(text) as Array<Record<string, unknown>>);
  ffCache = { at: Date.now(), events };
  return events;
}

/** Per-day Nasdaq cache: days that are over keep for 6 h, today and later for 10 min (actuals land after releases). */
const dayCache = new Map<string, { at: number; events: CalendarEvent[] }>();
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function nasdaqDayText(q: string): Promise<string> {
  const desktop = desktopApi();
  if (desktop?.nasdaqCalendarDay) return desktop.nasdaqCalendarDay(q);
  const r = await fetch(`/nasdaqcal/api/calendar/economicevents?date=${q}`);
  if (!r.ok) throw new Error(`Nasdaq calendar HTTP ${r.status} (needs the desktop app or the dev server)`);
  return r.text();
}

/** The Nasdaq calendar from `back` days ago to `ahead` days ahead (UTC days), 3 requests at a time. */
async function fetchNasdaq(now = Date.now(), back = 7, ahead = 7): Promise<CalendarEvent[]> {
  const today = ymd(now);
  const days = Array.from({ length: back + ahead + 1 }, (_, i) => ymd(now + (i - back) * 86_400_000));
  const out: CalendarEvent[] = [];
  let failed = 0;
  let lastErr: unknown;
  for (let i = 0; i < days.length; i += 3) {
    await Promise.all(
      days.slice(i, i + 3).map(async (day) => {
        const hit = dayCache.get(day);
        if (hit && now - hit.at < (day < today ? 6 * 3_600_000 : 600_000)) return void out.push(...hit.events);
        try {
          const events = parseNasdaqDay(day, nasdaqRows(await nasdaqDayText(nasdaqQueryDate(day))));
          dayCache.set(day, { at: now, events });
          out.push(...events);
        } catch (err) {
          failed++;
          lastErr = err;
          if (hit) out.push(...hit.events);
        }
      }),
    );
  }
  if (failed === days.length) throw lastErr;
  return out.sort((x, y) => x.ts - y.ts);
}

const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * Loads the calendar: ForexFactory this week + Nasdaq (last week → next week, with actual values).
 * Cached 15 minutes (actuals land minutes after a release); throws only when both sources fail.
 */
export async function fetchCalendar(force = false): Promise<CalendarEvent[]> {
  if (!force && cached && Date.now() - cached.at < 900_000) return cached.events;
  const [ff, nq] = await Promise.allSettled([fetchFF(force), fetchNasdaq()]);
  sources = {
    ff: ff.status === 'fulfilled',
    nasdaq: nq.status === 'fulfilled',
    ffError: ff.status === 'rejected' ? errText(ff.reason) : undefined,
    nasdaqError: nq.status === 'rejected' ? errText(nq.reason) : undefined,
    at: Date.now(),
  };
  if (ff.status === 'rejected' && nq.status === 'rejected') throw ff.reason;
  const events = mergeCalendars(ff.status === 'fulfilled' ? ff.value : [], nq.status === 'fulfilled' ? nq.value : []);
  cached = { at: Date.now(), events };
  return events;
}

/** One line for the UI: where the calendar came from. */
export function calendarSourceText(s = sources): string {
  if (!s.at) return '';
  if (s.ff && s.nasdaq) return 'ForexFactory + Nasdaq (actual values)';
  if (s.nasdaq) return `Nasdaq (ForexFactory unavailable: ${s.ffError})`;
  return `ForexFactory only — no actual values (Nasdaq: ${s.nasdaqError ?? 'unavailable'})`;
}
