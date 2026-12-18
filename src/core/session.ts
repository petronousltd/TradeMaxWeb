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

/**
 * The zone's UTC offset (ms) for each 15-minute block, read once from Intl: offsets and DST switches always fall on
 * a 15-minute boundary in UTC, so one lookup covers the block. Intl.formatToParts per call was the main cost of
 * session keys on a 20 000-bar chart.
 */
const OFFSET_BLOCK_MS = 15 * 60_000;
const offsets = new Map<string, Map<number, number>>();

function offsetAt(ts: number, tz: string): number {
  let m = offsets.get(tz);
  if (!m) offsets.set(tz, (m = new Map()));
  const block = Math.floor(ts / OFFSET_BLOCK_MS);
  let off = m.get(block);
  if (off === undefined) {
    const t0 = block * OFFSET_BLOCK_MS;
    const parts: Record<string, string> = {};
    for (const p of fmt(tz).formatToParts(t0)) parts[p.type] = p.value;
    off = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute)) - t0;
    if (m.size > 100_000) m.clear();
    m.set(block, off);
  }
  return off;
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));

export function localTime(ts: number, tz: string): LocalTime {
  const d = new Date(ts + offsetAt(ts, tz));
  const y = d.getUTCFullYear();
  return {
    date: `${y < 1000 ? String(y).padStart(4, '0') : y}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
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
