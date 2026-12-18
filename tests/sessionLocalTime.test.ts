import { describe, expect, it } from 'vitest';
import { localTime, sessionKey } from '../src/core/session';

const intl = new Map<string, Intl.DateTimeFormat>();
function reference(ts: number, tz: string): string {
  let f = intl.get(tz);
  if (!f) intl.set(tz, (f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })));
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(ts)) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day} ${Number(p.hour) * 60 + Number(p.minute)}`;
}

describe('localTime (offset cached per 15-minute block)', () => {
  const zones = ['UTC', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Asia/Kathmandu', 'Australia/Lord_Howe', 'America/St_Johns', 'Pacific/Chatham'];
  it('matches Intl minute by minute across 2026 DST switches', () => {
    const windows = [Date.UTC(2026, 2, 8, 0), Date.UTC(2026, 2, 29, 0), Date.UTC(2026, 3, 5, 0), Date.UTC(2026, 9, 25, 0), Date.UTC(2026, 10, 1, 0), Date.UTC(2026, 8, 27, 0)];
    let n = 0;
    for (const tz of zones)
      for (const w of windows)
        for (let t = w; t < w + 16 * 3_600_000; t += 60_000 + 7_000) {
          const l = localTime(t, tz);
          expect(`${l.date} ${l.minutes}`, `${tz} ${new Date(t).toISOString()}`).toBe(reference(t, tz));
          n++;
        }
    expect(n).toBeGreaterThan(40_000);
  });

  it('session keys are unchanged (CME 18:00 New York trade date)', () => {
    const cfg = { tz: 'America/New_York', sessionStart: '18:00' };
    expect(sessionKey(Date.UTC(2026, 9, 26, 21, 59), cfg)).toBe('2026-10-26'); // 17:59 ET
    expect(sessionKey(Date.UTC(2026, 9, 26, 22, 0), cfg)).toBe('2026-10-27'); // 18:00 ET opens the next trade date
  });
});
