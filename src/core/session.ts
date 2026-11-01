/** Timezone-aware session helpers (DST handled by Intl, no external tz library). */

const formatters = new Map<string, Intl.DateTimeFormat>();

function fmt(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

export interface LocalTime {
  /** YYYY-MM-DD in the zone. */
  date: string;
  /** Minutes since local midnight. */
  minutes: number;
}

export function localTime(ts: number, tz: string): LocalTime {
  const parts: Record<string, string> = {};
  for (const p of fmt(tz).formatToParts(ts)) parts[p.type] = p.value;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function parseHHMM(s: string): number {
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}

export interface SessionConfig {
  /** IANA zone, e.g. "America/New_York". */
  tz: string;
  /** Local time the trading day starts ("18:00" for CME Globex, "00:00" for crypto UTC days). */
  sessionStart: string;
}

/**
 * Session id for a timestamp: the local date of (time − sessionStart), so a CME session that
 * opens 18:00 ET belongs to the next calendar day, like the exchange's trade date.
 */
export function sessionKey(ts: number, cfg: SessionConfig): string {
  const lt = localTime(ts, cfg.tz);
  const start = parseHHMM(cfg.sessionStart);
  if (start === 0) return lt.date;
  if (lt.minutes >= start) {
    // After the open: belongs to the next trade date.
    const d = new Date(`${lt.date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }
  return lt.date;
}

/** True when `ts` falls inside [start, start + minutes) local time. */
export function inWindow(ts: number, tz: string, start: string, minutes: number): boolean {
  const m = localTime(ts, tz).minutes;
  const s = parseHHMM(start);
  const e = s + minutes;
  return e <= 1440 ? m >= s && m < e : m >= s || m < e - 1440;
}
